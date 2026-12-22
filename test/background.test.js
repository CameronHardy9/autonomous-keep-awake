import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadBackground, MINUTE, START } from './helpers/load.js'

const TAB = 7
const configResponse = (body, status = 200) => async () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const withLimit = (minutes) => configResponse({ keepAwakeTimeoutMinutes: minutes })

// A worker whose config returns `minutes`, counting fetches.
function worker(minutes = 60) {
  const calls = []
  const respond = withLimit(minutes)
  const bg = loadBackground({
    fetch: async (url, options) => {
      calls.push({ url, options })
      return respond()
    },
  })
  return Object.assign(bg, { fetchCalls: calls })
}

const record = (bg, tabId = TAB) => bg.chrome.storage.session.data[`tab:${tabId}`]

describe('reading the time limit from the remote config', () => {
  for (const minutes of [60, 0, 1, 180]) {
    it(`uses ${minutes}`, async () => {
      const bg = loadBackground({ fetch: withLimit(minutes) })
      assert.deepEqual({ ...(await bg.send({ type: 'get-limit' })) }, { minutes, source: 'remote' })
    })
  }

  const invalid = {
    'above 180': { keepAwakeTimeoutMinutes: 181 },
    negative: { keepAwakeTimeoutMinutes: -1 },
    'a fraction': { keepAwakeTimeoutMinutes: 30.5 },
    'a string': { keepAwakeTimeoutMinutes: '60' },
    null: { keepAwakeTimeoutMinutes: null },
    'a boolean': { keepAwakeTimeoutMinutes: true },
    'missing': {},
    'under the old key name': { keepAwakeTimeout: 60 },
    'a JSON null body': null,
    'a JSON array body': [60],
  }
  for (const [name, body] of Object.entries(invalid)) {
    it(`falls back to 30 when the value is ${name}`, async () => {
      const bg = loadBackground({ fetch: configResponse(body) })
      assert.deepEqual({ ...(await bg.send({ type: 'get-limit' })) }, { minutes: 30, source: 'fallback' })
    })
  }

  const failures = {
    'the body isn\'t JSON': configResponse('<html>Not found</html>'),
    'the server returns 404': configResponse({ keepAwakeTimeoutMinutes: 60 }, 404),
    'the server returns 500': configResponse({ keepAwakeTimeoutMinutes: 60 }, 500),
    'the network request fails': async () => {
      throw new TypeError('Failed to fetch')
    },
  }
  for (const [name, fetch] of Object.entries(failures)) {
    it(`falls back to 30 when ${name}`, async () => {
      const bg = loadBackground({ fetch })
      assert.deepEqual({ ...(await bg.send({ type: 'get-limit' })) }, { minutes: 30, source: 'fallback' })
    })
  }

  it('gives up after 5 seconds and falls back to 30', async () => {
    const timeouts = []
    const controller = new AbortController()
    const FakeAbortSignal = {
      timeout(ms) {
        timeouts.push(ms)
        return controller.signal
      },
    }
    const hangingFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'TimeoutError'))))
    const bg = loadBackground({ fetch: hangingFetch, AbortSignal: FakeAbortSignal })
    const pending = bg.send({ type: 'get-limit' })
    controller.abort()
    assert.deepEqual({ ...(await pending) }, { minutes: 30, source: 'fallback' })
    assert.deepEqual(timeouts, [5000])
  })

  it('requests the config URL with no cookies and no cache', async () => {
    const bg = worker()
    await bg.send({ type: 'get-limit' })
    assert.equal(bg.fetchCalls.length, 1)
    const [{ url, options }] = bg.fetchCalls
    assert.equal(url, bg.evaluate('CONFIG_URL'))
    assert.equal(options.credentials, 'omit')
    assert.equal(options.cache, 'no-store')
  })
})

describe('sessions', () => {
  it('starts a new session with a fresh timer from the config limit', async () => {
    const bg = worker(60)
    const started = await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    const expected = {
      sessionId: 'a',
      startedAt: START,
      lastActivityAt: START,
      limitMinutes: 60,
      limitSource: 'remote',
      expiresAt: START + 60 * MINUTE,
      open: true,
      limitReached: false,
      connectionLost: false,
    }
    assert.deepEqual({ ...started }, expected)
    assert.deepEqual(record(bg), expected)
    assert.equal(bg.chrome.alarmsByName.get(`expire:${TAB}`).scheduledTime, START + 60 * MINUTE)
    assert.equal(bg.chrome.alarmsByName.get('tick').periodInMinutes, 1)
  })

  it('records the fallback as the source when the config fails', async () => {
    const bg = loadBackground()
    const started = await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    assert.equal(started.limitMinutes, 30)
    assert.equal(started.limitSource, 'fallback')
  })

  it('resumes the same session after a reconnect, keeping its timer', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    bg.clock.now += 10 * MINUTE
    await bg.send({ type: 'session-end', limitReached: false }, TAB)
    bg.clock.now += 1 * MINUTE
    const resumed = await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    assert.equal(resumed.startedAt, START)
    assert.equal(resumed.expiresAt, START + 60 * MINUTE)
    assert.equal(resumed.open, true)
    assert.equal(bg.fetchCalls.length, 1, 'a resumed session keeps its limit')
  })

  it('starts a fresh timer, with a fresh limit, for a different session ID', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false }, TAB)
    bg.clock.now += 5 * MINUTE
    const next = await bg.send({ type: 'session-start', sessionId: 'b' }, TAB)
    assert.equal(next.sessionId, 'b')
    assert.equal(next.startedAt, START + 5 * MINUTE)
    assert.equal(bg.fetchCalls.length, 2)
  })

  it('never resumes a session without an ID', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: null }, TAB)
    bg.clock.now += 5 * MINUTE
    const next = await bg.send({ type: 'session-start' }, TAB)
    assert.equal(next.startedAt, START + 5 * MINUTE)
  })

  it('moves the expiry forward on activity', async () => {
    const bg = worker(60)
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    bg.clock.now += 20 * MINUTE
    const updated = await bg.send({ type: 'activity' }, TAB)
    assert.equal(updated.lastActivityAt, bg.clock.now)
    assert.equal(updated.expiresAt, bg.clock.now + 60 * MINUTE)
    assert.equal(bg.chrome.alarmsByName.get(`expire:${TAB}`).scheduledTime, bg.clock.now + 60 * MINUTE)
  })

  it('ignores activity when no session is open', async () => {
    const bg = worker()
    assert.equal(await bg.send({ type: 'activity' }, TAB), null)
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false }, TAB)
    bg.clock.now += 5 * MINUTE
    const unchanged = await bg.send({ type: 'activity' }, TAB)
    assert.equal(unchanged.expiresAt, START + 60 * MINUTE)
  })

  it('keeps an ended session (closed) and clears its expiry alarm', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false }, TAB)
    assert.equal(record(bg).open, false)
    assert.equal(record(bg).limitReached, false)
    assert.equal(bg.chrome.alarmsByName.has(`expire:${TAB}`), false)
    assert.equal(bg.chrome.badges.get(TAB).text, '')
  })

  it('marks a session that ended after its limit ran out', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: true }, TAB)
    assert.equal(record(bg).limitReached, true)
    assert.equal(bg.chrome.badges.get(TAB).text, '!')
  })

  it('keeps each tab separate', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, 1)
    bg.clock.now += 5 * MINUTE
    await bg.send({ type: 'session-start', sessionId: 'b' }, 2)
    await bg.send({ type: 'session-end', limitReached: false }, 1)
    assert.equal(record(bg, 1).open, false)
    assert.equal(record(bg, 2).open, true)
    assert.equal(record(bg, 2).startedAt, START + 5 * MINUTE)
    assert.equal(bg.chrome.badges.get(2).text, '60m')
  })

  it('forgets a tab when its page reloads or it closes', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, 1)
    await bg.send({ type: 'session-start', sessionId: 'b' }, 2)
    await bg.send({ type: 'page-loaded' }, 1)
    await bg.chrome.tabs.onRemoved.emit(2)
    assert.equal(record(bg, 1), undefined)
    assert.equal(record(bg, 2), undefined)
    assert.equal(bg.chrome.alarmsByName.has('expire:1'), false)
    assert.equal(bg.chrome.alarmsByName.has('expire:2'), false)
    assert.equal(bg.chrome.badges.get(1).text, '')
  })

  it('keeps a session open when it ends and starts again at once (the app swapping connections)', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    // Make the end's write slow, so it would land after the start's without the queue.
    const set = bg.chrome.storage.session.set
    bg.chrome.storage.session.set = async (items) => {
      if (Object.values(items).some((item) => item?.open === false)) await new Promise((resolve) => setTimeout(resolve, 10))
      return set(items)
    }
    const ending = bg.send({ type: 'session-end', limitReached: false }, TAB)
    const starting = bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await Promise.all([ending, starting])
    assert.equal(record(bg).open, true)
    assert.equal(record(bg).startedAt, START, 'the session keeps its clock')
    assert.equal(bg.chrome.alarmsByName.has(`expire:${TAB}`), true)
    assert.equal(bg.chrome.badges.get(TAB).text, '60m')
  })

  it('keeps handling a tab\'s messages after one fails', async () => {
    const bg = worker()
    const set = bg.chrome.storage.session.set
    bg.chrome.storage.session.set = async () => {
      throw new Error('quota')
    }
    assert.equal(await bg.send({ type: 'session-start', sessionId: 'a' }, TAB), null)
    bg.chrome.storage.session.set = set
    assert.equal((await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)).open, true)
  })

  it('ignores session messages that don\'t come from a tab, and unknown messages', async () => {
    const bg = worker()
    assert.equal(await bg.send({ type: 'session-start', sessionId: 'a' }), undefined)
    assert.equal(await bg.send({ type: 'something-else' }, TAB), undefined)
    assert.deepEqual(bg.chrome.storage.session.data, {})
  })
})

describe('badge', () => {
  const bg = loadBackground()
  const phases = bg.evaluate('BADGE_PHASES')
  const openRecord = (msLeft) => ({ open: true, expiresAt: bg.clock.now + msLeft })
  const badgeFor = (record) => bg.context.badgeFor(record)

  const cases = [
    [60 * MINUTE, '60m', 'plenty'],
    [11 * MINUTE, '11m', 'plenty'],
    [10 * MINUTE + 1, '11m', 'plenty'],
    [10 * MINUTE, '10m', 'warning'],
    [6 * MINUTE, '6m', 'warning'],
    [5 * MINUTE + 1, '6m', 'warning'],
    [5 * MINUTE, '5m', 'critical'],
    [1, '1m', 'critical'],
    [0, '!', 'critical'],
    [-MINUTE, '!', 'critical'],
  ]
  for (const [msLeft, text, phase] of cases) {
    it(`shows ${text} (${phase}) with ${msLeft} ms left`, () => {
      const badge = badgeFor(openRecord(msLeft))
      assert.equal(badge.text, text)
      assert.equal(badge.phase, phases[phase])
    })
  }

  it('shows a red ! after a session ended at its limit', () => {
    const badge = badgeFor({ open: false, limitReached: true, expiresAt: 0 })
    assert.equal(badge.text, '!')
    assert.equal(badge.phase, phases.critical)
  })

  it('shows a red ! after a session lost its connection', () => {
    const badge = badgeFor({ open: false, limitReached: false, connectionLost: true, expiresAt: Infinity })
    assert.equal(badge.text, '!')
    assert.equal(badge.phase, phases.critical)
  })

  it('shows nothing for a closed session or no session', () => {
    assert.equal(badgeFor({ open: false, limitReached: false }), null)
    assert.equal(badgeFor(undefined), null)
  })

  it('sets the colours on the tab: dark text on yellow, white on green and red', async () => {
    const colours = async (minutes) => {
      const worker = loadBackground({ fetch: withLimit(minutes) })
      await worker.send({ type: 'session-start', sessionId: 'a' }, TAB)
      return worker.chrome.badges.get(TAB)
    }
    assert.deepEqual(await colours(60), { text: '60m', background: '#0B6E69', color: '#FFFFFF' })
    assert.deepEqual(await colours(8), { text: '8m', background: '#F4C430', color: '#1F1A00' })
    assert.deepEqual(await colours(3), { text: '3m', background: '#B3261E', color: '#FFFFFF' })
  })
})

describe('alarms', () => {
  it('turns the badge to ! when a session\'s timer expires', async () => {
    const bg = worker(60)
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    bg.clock.now += 60 * MINUTE
    await bg.chrome.alarms.fire(`expire:${TAB}`)
    assert.equal(bg.chrome.badges.get(TAB).text, '!')
  })

  it('refreshes badges each minute and forgets tabs that stopped answering', async () => {
    const bg = worker(60)
    await bg.send({ type: 'session-start', sessionId: 'a' }, 1)
    await bg.send({ type: 'session-start', sessionId: 'b' }, 2)
    bg.chrome.onTabMessage = async (tabId) => {
      if (tabId === 1) return { open: true }
      throw new Error('Receiving end does not exist.')
    }
    bg.clock.now += 15 * MINUTE
    await bg.chrome.alarms.fire('tick')
    assert.equal(bg.chrome.badges.get(1).text, '45m')
    assert.equal(record(bg, 2), undefined)
    assert.equal(bg.chrome.alarmsByName.has('tick'), true)
  })

  it('stops ticking when no tab has anything to show', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, 1)
    await bg.send({ type: 'session-start', sessionId: 'b' }, 2)
    await bg.send({ type: 'session-end', limitReached: false }, 2)
    await bg.chrome.alarms.fire('tick') // tab 1 doesn't answer; tab 2 has nothing to show
    assert.equal(bg.chrome.alarmsByName.has('tick'), false)
    assert.deepEqual(bg.chrome.sentTabMessages.map(({ tabId }) => tabId), [1], 'closed sessions aren\'t pinged')
    assert.equal(record(bg, 2).open, false, 'a closed session is kept for a reconnect')
  })

  it('keeps pinging a tab that shows a connection-lost !', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false, connectionLost: true }, TAB)
    assert.equal(bg.chrome.badges.get(TAB).text, '!')
    bg.chrome.onTabMessage = async () => ({ open: false })
    await bg.chrome.alarms.fire('tick')
    assert.equal(bg.chrome.badges.get(TAB).text, '!')
    assert.equal(bg.chrome.alarmsByName.has('tick'), true)
  })

  it('clears a connection-lost ! when the same session reconnects', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false, connectionLost: true }, TAB)
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    assert.equal(record(bg).connectionLost, false)
    assert.equal(bg.chrome.badges.get(TAB).text, '60m')
  })

  it('doesn\'t bring back the badge when a session ends while the tick is pinging its tab', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    bg.chrome.onTabMessage = async () => {
      await bg.send({ type: 'session-end', limitReached: false }, TAB)
      return { open: true }
    }
    await bg.chrome.alarms.fire('tick')
    assert.equal(bg.chrome.badges.get(TAB).text, '')
  })

  it('doesn\'t bring back the badge when a session ends while the tick is updating it', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    bg.chrome.onTabMessage = async () => ({ open: true })
    // The session ends while the tick's last badge call is still in flight.
    const setText = bg.chrome.action.setBadgeText
    let ending
    bg.chrome.action.setBadgeText = async (details) => {
      if (!ending) {
        ending = bg.send({ type: 'session-end', limitReached: false }, TAB)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await setText(details)
    }
    await bg.chrome.alarms.fire('tick')
    await ending
    assert.equal(bg.chrome.badges.get(TAB).text, '')
  })

  it('keeps pinging a tab that shows a limit-reached !', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: true }, TAB)
    bg.chrome.onTabMessage = async () => ({ open: false })
    await bg.chrome.alarms.fire('tick')
    assert.equal(bg.chrome.badges.get(TAB).text, '!')
    assert.equal(bg.chrome.alarmsByName.has('tick'), true)
  })
})

describe('debug logging', () => {
  const debugKeys = (bg) => Object.keys(bg.chrome.storage.local.data).filter((key) => key.startsWith('debug'))
  const events = (bg) => (bg.chrome.storage.local.data['debug:worker'] ?? []).map((entry) => entry.ev)

  it('writes nothing while it\'s off (the default)', async () => {
    const bg = worker()
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false }, TAB)
    await bg.chrome.alarms.fire('tick')
    assert.deepEqual(debugKeys(bg), [])
  })

  it('logs the worker\'s events once turned on', async () => {
    const bg = worker()
    await bg.chrome.storage.local.set({ debug: true })
    await bg.send({ type: 'session-start', sessionId: 'a' }, TAB)
    await bg.send({ type: 'session-end', limitReached: false, connectionLost: true }, TAB)
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const ev of ['message', 'session-start', 'limit', 'badge', 'session-end']) assert.ok(events(bg).includes(ev), `${ev} in ${events(bg).join(', ')}`)
  })

  it('logs why the limit fell back', async () => {
    const bg = loadBackground({ fetch: configResponse({ keepAwakeTimeoutMinutes: 999 }) })
    await bg.chrome.storage.local.set({ debug: true })
    await bg.send({ type: 'get-limit' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const entry = bg.chrome.storage.local.data['debug:worker'].find((e) => e.ev === 'limit')
    assert.deepEqual({ minutes: entry.minutes, source: entry.source, problem: entry.problem }, { minutes: 30, source: 'fallback', problem: 'invalid value 999' })
  })
})

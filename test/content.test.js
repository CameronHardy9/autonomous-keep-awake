import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { createChrome, flush } from './helpers/chrome.js'
import { loadInWindow, MINUTE } from './helpers/load.js'

const EDITOR_URL = 'https://autonomous.applitools.com/applications/app1/tests/edit/test1'
const TAG = '__autonomousKeepAwake'

let pages = []
afterEach(() => {
  for (const page of pages) page.window.close()
  pages = []
})

// Loads content.js with a fake worker that answers like background.js does. jsdom can't
// create trusted input events, so the page's pointerdown/keydown listeners are captured
// here and `trustedInput()` calls them with an event whose isTrusted is true.
async function loadContent({ url = EDITOR_URL, enabled, debug, limitMinutes = 60, answerSessionStart = true } = {}) {
  const chrome = createChrome()
  if (enabled !== undefined) chrome.storage.local.data.enabled = enabled
  if (debug !== undefined) chrome.storage.local.data.debug = debug
  const inputListeners = []
  // content.js's timers wait here until a test runs them with runTimers().
  const timers = new Map()
  let nextTimer = 1
  const page = loadInWindow(['debug-log.js', 'content.js'], {
    url,
    chrome,
    beforeRun(window) {
      window.setTimeout = (fn, ms) => {
        timers.set(nextTimer, { fn, ms })
        return nextTimer++
      }
      window.clearTimeout = (id) => timers.delete(id)
      const addEventListener = window.addEventListener.bind(window)
      window.addEventListener = (type, listener, options) => {
        if (type === 'pointerdown' || type === 'keydown') inputListeners.push({ type, listener })
        return addEventListener(type, listener, options)
      }
    },
  })
  pages.push(page)
  const { window, clock } = page

  chrome.onRuntimeMessage = async (message) => {
    if (message.type === 'session-start') {
      if (!answerSessionStart) return new Promise(() => {})
      return { sessionId: message.sessionId, limitMinutes, expiresAt: clock.now + limitMinutes * MINUTE }
    }
    if (message.type === 'activity') return { limitMinutes, expiresAt: clock.now + limitMinutes * MINUTE }
    return null
  }

  const clicks = []
  const helpers = {
    ...page,
    chrome,
    clicks,
    inputListeners,
    sent: (type) => chrome.sentRuntimeMessages.filter((message) => message.type === type),
    fromPageHook(type, data = {}, source = window) {
      window.dispatchEvent(new window.MessageEvent('message', { data: { [TAG]: true, type, ...data }, source }))
    },
    async openSession(sessionId) {
      if (sessionId) helpers.fromPageHook('execution', { id: sessionId })
      helpers.fromPageHook('remote-browser-open')
      await flush()
    },
    async closeSession(wasClean = true, remaining = 0) {
      helpers.fromPageHook('remote-browser-close', { wasClean, remaining })
      await flush()
    },
    // This page's debug log entries, by event name.
    debugEvents: () =>
      Object.entries(chrome.storage.local.data)
        .filter(([key]) => key.startsWith('debug:doc:'))
        .flatMap(([, entries]) => entries.map((entry) => entry.ev)),
    async showRemoteBrowser() {
      const element = window.document.createElement('div')
      element.className = 'guacamoleComponent guacamoleBrowser'
      window.document.body.append(element)
      await flush()
      return element
    },
    async showModal() {
      const modal = window.document.createElement('div')
      modal.className = 'interactionTimeoutModal'
      modal.innerHTML = '<button class="confirmButton">Continue</button>'
      modal.querySelector('button').addEventListener('click', () => clicks.push(clock.now))
      window.document.body.append(modal)
      await flush()
      return modal
    },
    async trustedInput(type = 'pointerdown') {
      for (const entry of inputListeners.filter((entry) => entry.type === type)) entry.listener({ type, isTrusted: true })
      await flush()
    },
    state: async () => ({ ...(await chrome.deliver({ type: 'get-state' })) }),
    timers,
    // Moves the clock forward and runs the timers that were waiting.
    async runTimers() {
      const due = [...timers.values()]
      timers.clear()
      clock.now += Math.max(0, ...due.map(({ ms }) => ms))
      for (const { fn } of due) fn()
      await flush()
    },
    async changePage() {
      window.document.body.append(window.document.createElement('span'))
      await flush()
    },
  }
  await flush()
  return helpers
}

describe('which hosts content.js runs on', () => {
  for (const url of ['https://autonomous.applitools.com/', 'https://acmeautonomous.applitools.com/applications']) {
    it(`runs on ${new URL(url).hostname}`, async () => {
      const page = await loadContent({ url })
      assert.equal(page.sent('page-loaded').length, 1)
      assert.equal(page.chrome.runtime.onMessage.listeners.length, 1)
    })
  }

  for (const url of ['https://applitools.com/docs/', 'https://eyes.applitools.com/', 'https://autonomous.applitools.com.example.test/']) {
    it(`does nothing on ${new URL(url).hostname}`, async () => {
      const page = await loadContent({ url })
      assert.deepEqual(page.chrome.sentRuntimeMessages, [])
      assert.equal(page.chrome.runtime.onMessage.listeners.length, 0)
      assert.equal(page.inputListeners.length, 0)
    })
  }
})

describe('custom flow editor detection', () => {
  const paths = {
    '/applications/app1/tests/edit/test1': true,
    '/applications/app1/tests/edit/test1/': true,
    '/applications/app1/tests/new/custom-flow': true,
    '/applications/app1/tests/new/custom-flow/': true,
    '/applications/app1/tests': false,
    '/applications/app1/tests/edit': false,
    '/applications/app1/tests/edit/test1/results': false,
    '/applications/app1/tests/new/other-flow': false,
    '/applications/app1/tests/new/custom-flow/extra': false,
    '/applications/tests/edit/test1': false,
    '/': false,
  }
  for (const [path, onEditor] of Object.entries(paths)) {
    it(`${onEditor ? 'accepts' : 'rejects'} ${path}`, async () => {
      const page = await loadContent()
      page.window.history.pushState({}, '', path) // the app is a single-page app
      assert.equal((await page.state()).onEditor, onEditor)
    })
  }
})

describe('session detection', () => {
  it('starts a session when the remote browser connects, with the session ID', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    assert.deepEqual(page.sent('session-start').map((message) => ({ ...message })), [{ type: 'session-start', sessionId: 'exec-1' }])
    assert.equal((await page.state()).open, true)
  })

  it('ends a session when the remote browser disconnects', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    await page.closeSession()
    assert.deepEqual(page.sent('session-end').map((message) => ({ ...message })), [{ type: 'session-end', limitReached: false, connectionLost: false }])
    assert.equal((await page.state()).open, false)
  })

  it('also detects a session from the remote browser element appearing and disappearing', async () => {
    const page = await loadContent()
    const browser = page.document.createElement('div')
    browser.className = 'guacamoleComponent guacamoleBrowser'
    page.document.body.append(browser)
    await flush()
    assert.equal(page.sent('session-start').length, 1)
    browser.remove()
    await flush()
    assert.equal(page.sent('session-end').length, 1)
  })

  it('reports a session once when both signals fire', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    const browser = page.document.createElement('div')
    browser.className = 'guacamoleComponent guacamoleBrowser'
    page.document.body.append(browser)
    await flush()
    assert.equal(page.sent('session-start').length, 1)
  })

  it('keeps the session open while the app swaps to a new socket', async () => {
    const page = await loadContent()
    await page.showRemoteBrowser()
    await page.openSession('exec-1')
    await page.closeSession(true, 1) // the old socket closes; the new one is still live
    await page.openSession('exec-1')
    assert.equal((await page.state()).open, true)
    assert.equal(page.sent('session-end').length, 0)
    assert.equal(page.sent('session-start').length, 1)
    await page.closeSession(false, 0)
    assert.equal((await page.state()).connectionLost, true)
  })

  it('ignores messages from other windows and untagged messages', async () => {
    const page = await loadContent()
    page.fromPageHook('remote-browser-open', {}, null)
    page.window.dispatchEvent(new page.window.MessageEvent('message', { data: { type: 'remote-browser-open' }, source: page.window }))
    await flush()
    assert.equal(page.sent('session-start').length, 0)
  })

  it('answers the worker\'s ping with whether a session is open', async () => {
    const page = await loadContent()
    assert.deepEqual({ ...(await page.chrome.deliver({ type: 'ping' })) }, { open: false })
    await page.openSession('exec-1')
    assert.deepEqual({ ...(await page.chrome.deliver({ type: 'ping' })) }, { open: true })
  })
})

describe('dismissing the inactivity prompt', () => {
  it('clicks Continue while a session is open and within its limit', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    await page.showModal()
    assert.equal(page.clicks.length, 1)
  })

  it('clicks while the worker is still fetching the limit', async () => {
    const page = await loadContent({ answerSessionStart: false })
    await page.openSession('exec-1')
    await page.showModal()
    assert.equal(page.clicks.length, 1)
  })

  it('doesn\'t click when no session is open', async () => {
    const page = await loadContent()
    await page.showModal()
    assert.equal(page.clicks.length, 0)
  })

  it('doesn\'t click when turned off, and clicks as soon as it\'s turned back on', async () => {
    const page = await loadContent({ enabled: false })
    await page.openSession('exec-1')
    await page.showModal()
    assert.equal(page.clicks.length, 0)
    await page.chrome.storage.local.set({ enabled: true })
    await flush()
    assert.equal(page.clicks.length, 1)
  })

  it('stops clicking once the limit runs out and reports it', async () => {
    const page = await loadContent({ limitMinutes: 30 })
    await page.openSession('exec-1')
    page.clock.now += 30 * MINUTE
    await page.showModal()
    assert.equal(page.clicks.length, 0)
    assert.equal((await page.state()).limitReached, true)
  })

  it('clicks a prompt once while the page keeps changing', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    await page.showModal()
    await page.changePage()
    await page.changePage()
    assert.equal(page.clicks.length, 1)
  })

  it('clicks again if the prompt is still there 5 seconds later, even on a quiet page', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    await page.showModal()
    assert.deepEqual([...page.timers.values()].map(({ ms }) => ms), [5000])
    await page.runTimers()
    assert.equal(page.clicks.length, 2)
    await page.runTimers()
    assert.equal(page.clicks.length, 3)
  })

  it('stops once the prompt is gone, and clicks the next prompt right away', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    const modal = await page.showModal()
    modal.remove()
    await flush()
    await page.runTimers()
    assert.equal(page.clicks.length, 1)
    await page.showModal()
    assert.equal(page.clicks.length, 2)
  })

  it('doesn\'t retry once the limit has run out', async () => {
    const page = await loadContent({ limitMinutes: 30 })
    await page.openSession('exec-1')
    page.clock.now += 30 * MINUTE - 1000
    await page.showModal()
    await page.runTimers()
    assert.equal(page.clicks.length, 1)
    assert.equal((await page.state()).limitReached, true)
  })

  it('never clicks with a limit of 0', async () => {
    const page = await loadContent({ limitMinutes: 0 })
    await page.openSession('exec-1')
    await page.showModal()
    assert.equal(page.clicks.length, 0)
  })

  it('reports the limit as reached after the session ends, until a new one starts', async () => {
    const page = await loadContent({ limitMinutes: 30 })
    await page.openSession('exec-1')
    page.clock.now += 31 * MINUTE
    await page.closeSession()
    assert.deepEqual(page.sent('session-end').map((message) => ({ ...message })), [{ type: 'session-end', limitReached: true, connectionLost: false }])
    assert.equal((await page.state()).limitReached, true)
    await page.openSession('exec-2')
    assert.equal((await page.state()).limitReached, false)
  })
})

describe('connection lost', () => {
  it('reports it when the socket drops while the remote browser is still on the page', async () => {
    const page = await loadContent()
    await page.showRemoteBrowser()
    await page.openSession('exec-1')
    await page.closeSession(false)
    assert.deepEqual(page.sent('session-end').map((message) => ({ ...message })), [{ type: 'session-end', limitReached: false, connectionLost: true }])
    const state = await page.state()
    assert.equal(state.open, false)
    assert.equal(state.connectionLost, true)
  })

  it('keeps reporting it after the app removes the remote browser, until a new session opens', async () => {
    const page = await loadContent()
    const remoteBrowser = await page.showRemoteBrowser()
    await page.openSession('exec-1')
    await page.closeSession(false)
    remoteBrowser.remove()
    await flush()
    assert.equal((await page.state()).connectionLost, true)
    await page.openSession('exec-2')
    assert.equal((await page.state()).connectionLost, false)
  })

  it('isn\'t reported for a clean close', async () => {
    const page = await loadContent()
    await page.showRemoteBrowser()
    await page.openSession('exec-1')
    await page.closeSession(true)
    assert.equal((await page.state()).connectionLost, false)
  })

  it('isn\'t reported when the remote browser left the page first', async () => {
    const page = await loadContent()
    const remoteBrowser = await page.showRemoteBrowser()
    await page.openSession('exec-1')
    remoteBrowser.remove()
    await flush()
    await page.closeSession(false)
    assert.equal((await page.state()).connectionLost, false)
  })

  it('stops clicking the inactivity prompt', async () => {
    const page = await loadContent()
    await page.showRemoteBrowser()
    await page.openSession('exec-1')
    await page.closeSession(false)
    await page.showModal()
    assert.equal(page.clicks.length, 0)
  })
})

describe('user activity', () => {
  it('ignores synthetic input events', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    page.window.dispatchEvent(new page.window.Event('pointerdown'))
    page.window.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'a' }))
    await flush()
    assert.equal(page.sent('activity').length, 0)
  })

  it('listens for pointerdown and keydown only', async () => {
    const page = await loadContent()
    assert.deepEqual(page.inputListeners.map(({ type }) => type).sort(), ['keydown', 'pointerdown'])
  })

  it('reports real input at most every 15 seconds', async () => {
    const page = await loadContent()
    await page.openSession('exec-1')
    await page.trustedInput('pointerdown')
    page.clock.now += 14_000
    await page.trustedInput('keydown')
    assert.equal(page.sent('activity').length, 1)
    page.clock.now += 1_000
    await page.trustedInput('keydown')
    assert.equal(page.sent('activity').length, 2)
  })

  it('ignores input when no session is open', async () => {
    const page = await loadContent()
    await page.trustedInput()
    assert.equal(page.sent('activity').length, 0)
  })

  it('resets an expired timer right away on real input, so Continue is clicked again', async () => {
    const page = await loadContent({ limitMinutes: 30 })
    await page.openSession('exec-1')
    await page.trustedInput()
    page.clock.now += 30 * MINUTE
    assert.equal((await page.state()).limitReached, true)
    await page.trustedInput()
    assert.equal(page.sent('activity').length, 2)
    const state = await page.state()
    assert.equal(state.limitReached, false)
    assert.equal(state.expiresAt, page.clock.now + 30 * MINUTE)
    await page.showModal()
    assert.equal(page.clicks.length, 1)
  })
})

describe('debug logging', () => {
  async function runSession(page) {
    await page.openSession('exec-1')
    await page.showModal()
    await page.closeSession()
    await flush()
  }

  it('writes nothing while it\'s off (the default)', async () => {
    const page = await loadContent()
    await runSession(page)
    assert.deepEqual(Object.keys(page.chrome.storage.local.data).filter((key) => key.startsWith('debug')), [])
  })

  it('logs this page\'s events while it\'s on, including ones from before the setting was read', async () => {
    const page = await loadContent({ debug: true })
    await runSession(page)
    const events = page.debugEvents()
    for (const ev of ['page-start', 'socket-open', 'session-opened', 'modal-shown', 'modal-clicked', 'socket-close', 'session-closed']) {
      assert.ok(events.includes(ev), `${ev} in ${events.join(', ')}`)
    }
  })

  it('turns on and off without reloading the page', async () => {
    const page = await loadContent()
    await page.chrome.storage.local.set({ debug: true })
    await page.openSession('exec-1')
    assert.ok(page.debugEvents().includes('session-opened'))
    await page.chrome.storage.local.set({ debug: false })
    const before = page.debugEvents().length
    await page.closeSession()
    assert.equal(page.debugEvents().length, before)
  })

  it('logs whether a click was a retry', async () => {
    const page = await loadContent({ debug: true })
    await page.openSession('exec-1')
    await page.showModal()
    await page.runTimers()
    const log = Object.entries(page.chrome.storage.local.data).find(([key]) => key.startsWith('debug:doc:'))[1]
    assert.deepEqual(log.filter((entry) => entry.ev === 'modal-clicked').map((entry) => entry.retry), [false, true])
  })
})

// Owns one timer per tab. The timer counts down from the user's last activity in the
// session (reported by content.js), so it only runs while the user is idle. The limit
// comes from a remote config set by Applitools, fetched at the start of each session,
// so users cannot change it.

// Remote config. Keep host_permissions in manifest.json in sync with it. Expected response:
// { "keepAwakeTimeoutMinutes": <minutes> }, where the value is an integer from MIN_MINUTES
// to MAX_MINUTES; anything else gets FALLBACK_MINUTES.
const CONFIG_URL = 'https://applitools.com/docs/config/extension/settings.json'
const FALLBACK_MINUTES = 30
const MIN_MINUTES = 0
const MAX_MINUTES = 180
const CONFIG_TIMEOUT_MS = 5000
const TICK_ALARM = 'tick'

// Debug logging: log() does nothing unless it was turned on from debug.html. See debug-log.js.
importScripts('debug-log.js')
const log = createDebugLog({ src: 'worker', key: `${DEBUG_KEY_PREFIX}worker`, maxEntries: 3000 })
const describeRecord = (record) => record && { ...record, expiresInSec: Math.round((record.expiresAt - Date.now()) / 1000) }

const isValidLimit = (minutes) => Number.isInteger(minutes) && minutes >= MIN_MINUTES && minutes <= MAX_MINUTES

async function fetchLimit() {
  let problem
  try {
    // credentials: 'omit' so no cookies are ever sent with the config request.
    const res = await fetch(CONFIG_URL, {
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
    })
    if (res.ok) {
      const minutes = (await res.json())?.keepAwakeTimeoutMinutes
      if (isValidLimit(minutes)) {
        log('limit', { minutes, source: 'remote' })
        return { minutes, source: 'remote' }
      }
      problem = `invalid value ${JSON.stringify(minutes)}`
    } else problem = `HTTP ${res.status}`
  } catch (error) {
    problem = String(error)
  }
  log('limit', { minutes: FALLBACK_MINUTES, source: 'fallback', problem })
  return { minutes: FALLBACK_MINUTES, source: 'fallback' }
}

// Per-tab records live in session storage: in memory, cleared when the browser closes,
// and not readable by content scripts.
const keyFor = (tabId) => `tab:${tabId}`

async function getRecord(tabId) {
  return (await chrome.storage.session.get(keyFor(tabId)))[keyFor(tabId)]
}

async function getAllRecords() {
  const all = await chrome.storage.session.get(null)
  return Object.entries(all)
    .filter(([key]) => key.startsWith('tab:'))
    .map(([key, record]) => [Number(key.slice(4)), record])
}

// why: what removed it (debug log only).
async function removeRecord(tabId, why) {
  log('remove-record', { tabId, why })
  await chrome.storage.session.remove(keyFor(tabId))
  await chrome.alarms.clear(`expire:${tabId}`)
  await updateBadge(tabId)
}

async function startSession(tabId, sessionId) {
  const previous = await getRecord(tabId)
  let record
  if (previous && sessionId && previous.sessionId === sessionId) {
    // Same session reconnecting (e.g. a dropped socket): keep its clock.
    record = { ...previous, open: true, limitReached: false, connectionLost: false }
    log('session-start', { tabId, sessionId, resumed: true, previous: describeRecord(previous) })
  } else {
    log('session-start', { tabId, sessionId, resumed: false, previous: describeRecord(previous) ?? null })
    const startedAt = Date.now()
    const { minutes, source } = await fetchLimit()
    record = {
      sessionId,
      startedAt,
      lastActivityAt: startedAt,
      limitMinutes: minutes,
      limitSource: source,
      expiresAt: startedAt + minutes * 60_000,
      open: true,
      limitReached: false,
      connectionLost: false,
    }
  }
  return saveOpenRecord(tabId, record)
}

async function recordActivity(tabId) {
  const record = await getRecord(tabId)
  if (!record?.open) {
    log('activity-without-open-record', { tabId, record: describeRecord(record) ?? null })
    return record ?? null
  }
  const now = Date.now()
  return saveOpenRecord(tabId, { ...record, lastActivityAt: now, expiresAt: now + record.limitMinutes * 60_000 })
}

async function saveOpenRecord(tabId, record) {
  await chrome.storage.session.set({ [keyFor(tabId)]: record })
  await chrome.alarms.create(`expire:${tabId}`, { when: Math.max(record.expiresAt, Date.now() + 1000) })
  if (!(await chrome.alarms.get(TICK_ALARM))) await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 })
  await updateBadge(tabId)
  return record
}

// limitReached: the session closed after its limit ran out. connectionLost: the
// connection to the remote browser dropped while the app still showed it. Keep showing
// either until a new session starts or the page reloads.
async function endSession(tabId, { limitReached, connectionLost }) {
  const record = await getRecord(tabId)
  log('session-end', { tabId, limitReached: !!limitReached, connectionLost: !!connectionLost, record: describeRecord(record) ?? null })
  if (!record) return
  // Keep the record so a reconnect of the same session resumes its clock.
  const ended = { ...record, open: false, limitReached: !!limitReached, connectionLost: !!connectionLost }
  await chrome.storage.session.set({ [keyFor(tabId)]: ended })
  await chrome.alarms.clear(`expire:${tabId}`)
  await updateBadge(tabId)
}

// Whether a closed session still has something to show: `!` until a new session or reload.
const needsAttention = (record) => !record?.open && !!(record?.limitReached || record?.connectionLost)

// Badge phases by minutes left (as shown on the badge): green above 10, yellow 6-10,
// red 5 and under and for the `!` limit-reached and connection-lost states. Yellow gets dark text for contrast.
const BADGE_PHASES = {
  plenty: { background: '#0B6E69', text: '#FFFFFF' },
  warning: { background: '#F4C430', text: '#1F1A00' },
  critical: { background: '#B3261E', text: '#FFFFFF' },
}

function badgeFor(record) {
  if (needsAttention(record)) return { text: '!', phase: BADGE_PHASES.critical }
  if (!record?.open) return null
  const remaining = record.expiresAt - Date.now()
  if (remaining <= 0) return { text: '!', phase: BADGE_PHASES.critical }
  const minutes = Math.ceil(remaining / 60_000)
  const phase = minutes > 10 ? BADGE_PHASES.plenty : minutes > 5 ? BADGE_PHASES.warning : BADGE_PHASES.critical
  return { text: `${minutes}m`, phase }
}

// Runs a tab's tasks from one queue one at a time, in order, whether or not earlier ones fail.
function enqueue(queues, tabId, task) {
  const run = (queues.get(tabId) ?? Promise.resolve()).then(task)
  const settled = run.catch(() => {})
  queues.set(tabId, settled)
  settled.then(() => {
    if (queues.get(tabId) === settled) queues.delete(tabId)
  })
  return run
}

// Changes to a tab's record run one at a time. Each reads the record, waits, then writes
// it, so two at once could undo each other. When the app swaps connections, the session
// ends and starts again within milliseconds, and the end's write landing last would leave
// a live session marked closed.
const tabTasks = new Map()
const forTab = (tabId, task) => enqueue(tabTasks, tabId, task)

// Badge updates for a tab run one at a time, and each reads the record as stored when it
// runs. A badge update takes up to three calls, so without this an update showing an
// older record (from the minute tick) could finish after one showing a newer record (a
// session ending) and leave a stale badge behind. Kept apart from forTab, whose tasks
// wait for badge updates.
const badgeUpdates = new Map()
const updateBadge = (tabId) => enqueue(badgeUpdates, tabId, () => showBadge(tabId))

const lastBadgeText = new Map() // debug log only: so only changes get logged
async function showBadge(tabId) {
  try {
    const badge = badgeFor(await getRecord(tabId))
    const text = badge?.text ?? ''
    if (lastBadgeText.get(tabId) !== text) {
      log('badge', { tabId, text, from: lastBadgeText.get(tabId) ?? null })
      lastBadgeText.set(tabId, text)
    }
    if (!badge) {
      await chrome.action.setBadgeText({ tabId, text: '' })
      return
    }
    await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.phase.background })
    await chrome.action.setBadgeTextColor({ tabId, color: badge.phase.text })
    await chrome.action.setBadgeText({ tabId, text: badge.text })
  } catch (error) {
    // The tab is gone.
    log('badge-failed', { tabId, error: String(error) })
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // From the popup: the limit a session started now would get.
  if (message?.type === 'get-limit') {
    fetchLimit().then(sendResponse, () => sendResponse({ minutes: FALLBACK_MINUTES, source: 'fallback' }))
    return true
  }
  const tabId = sender.tab?.id
  if (tabId === undefined) return
  if (message?.type !== 'activity') log('message', { tabId, type: message?.type })
  const handlers = {
    'session-start': () => startSession(tabId, message.sessionId ?? null),
    'session-end': () => endSession(tabId, message),
    activity: () => recordActivity(tabId),
    'page-loaded': () => removeRecord(tabId, 'page-loaded'),
  }
  const handler = handlers[message?.type]
  if (!handler) return
  forTab(tabId, handler).then(sendResponse, () => sendResponse(null))
  return true // respond asynchronously
})

chrome.alarms.onAlarm.addListener(async (alarm) => {
  // lateMs: how long after its scheduled time the alarm ran.
  if (alarm.name !== TICK_ALARM) log('alarm', { name: alarm.name, lateMs: Date.now() - alarm.scheduledTime })
  if (alarm.name.startsWith('expire:')) {
    const tabId = Number(alarm.name.slice(7))
    await updateBadge(tabId)
    return
  }
  if (alarm.name !== TICK_ALARM) return
  let anyShown = false
  for (const [tabId, record] of await getAllRecords()) {
    if (!record.open && !needsAttention(record)) continue
    try {
      const reply = await chrome.tabs.sendMessage(tabId, { type: 'ping' })
      // The page and the worker disagree about whether a session is open.
      if (reply?.open !== record.open) log('ping-mismatch', { tabId, reply: reply ?? null, record: describeRecord(record) })
      anyShown = true
      await updateBadge(tabId)
    } catch (error) {
      // The tab navigated away or closed without telling us.
      log('ping-failed', { tabId, error: String(error) })
      await forTab(tabId, () => removeRecord(tabId, 'ping-failed'))
    }
  }
  if (!anyShown) {
    log('tick-stopped')
    await chrome.alarms.clear(TICK_ALARM)
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  log('tab-removed', { tabId })
  return forTab(tabId, () => Promise.all([chrome.storage.session.remove(keyFor(tabId)), chrome.alarms.clear(`expire:${tabId}`)]))
})

// Debug log only: each worker-start means Chrome started (or restarted) the worker. An
// install or update clears all session records.
log('worker-start', { version: chrome.runtime.getManifest?.().version })
chrome.runtime.onInstalled?.addListener((details) => log('installed', { ...details }))
chrome.runtime.onStartup?.addListener(() => log('browser-startup'))
pruneDebugLogs()

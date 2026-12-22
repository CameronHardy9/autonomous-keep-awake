// Keeps an Autonomous Interactive Browser session alive while the user has been idle
// for less than a time limit set by Applitools. While a session is open in this tab and
// the user's last activity is within the limit, clicks the inactivity modal's confirm
// button as soon as it appears.
//
// A session is detected two ways, and whichever fires first wins:
//   - page-hook.js reports the remote browser's WebSocket opening/closing, plus the session ID
//   - the remote browser element appearing/disappearing in the DOM
//
// User activity matches what the app counts: only a real pointerdown or keydown anywhere
// on the page. Mouse moves and scrolling don't count. Our own button.click() is
// synthetic (isTrusted false), so it never counts as activity.
//
// The background worker owns the timer; this script enforces it at click time.
//
// debug-log.js runs first and provides createDebugLog: log() does nothing unless debug
// logging was turned on from debug.html.

(() => {
  // The manifest matches all of *.applitools.com because Autonomous runs on several hosts
  // whose names end in autonomous.applitools.com. Only run on those.
  if (!location.hostname.endsWith('autonomous.applitools.com')) return

  const TAG = '__autonomousKeepAwake'
  const STORAGE_KEY = 'enabled'
  const MODAL_CONFIRM = '.interactionTimeoutModal button.confirmButton'
  const REMOTE_BROWSER = '.guacamoleComponent.guacamoleBrowser'
  // The custom flow editor: /applications/<appId>/tests/edit/<testId> or /applications/<appId>/tests/new/custom-flow
  const EDITOR_PATH = /^\/applications\/[^/]+\/tests\/(edit\/[^/]+|new\/custom-flow)\/?$/
  const ACTIVITY_REPORT_INTERVAL_MS = 15_000
  // The prompt takes about 2 seconds to leave the page after a click. Click it again only
  // if it's still there after this long, in case the click was lost.
  const CLICK_RETRY_MS = 5000
  const HEARTBEAT_MS = 60_000 // debug log only

  let enabled = true
  let executionId = null // latest session ID reported by page-hook.js
  let open = false // a remote browser session is open in this tab
  let session = null // { sessionId, limitMinutes, expiresAt, ... } from the background worker
  let limitReached = false // the limit ran out; stays true after the session closes, until a new one opens
  // The connection to the remote browser dropped while the app still showed it. The app
  // doesn't notice at first: it keeps showing the last frame as if connected. Stays true
  // until a new session opens.
  let connectionLost = false
  let domPresent = false
  let lastActivityReport = 0
  let clickedButton = null // the prompt button clicked last, until CLICK_RETRY_MS has passed
  let retryTimer = null
  let modalPresent = false // debug log only

  const log = createDebugLog({
    src: 'content',
    key: `${DEBUG_PAGE_KEY_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    maxEntries: 2000,
  })
  const describeSession = (record) =>
    record && {
      sessionId: record.sessionId,
      limitMinutes: record.limitMinutes,
      expiresInSec: Math.round((record.expiresAt - Date.now()) / 1000),
    }
  const snapshot = () => ({
    open,
    domPresent,
    modalPresent,
    enabled,
    limitReached,
    connectionLost,
    executionId,
    session: describeSession(session),
    visibility: document.visibilityState,
  })

  const isExpired = () => !!session && Date.now() >= session.expiresAt

  // trigger: which signal reported the change (debug log only).
  function sessionOpened(trigger) {
    log('session-opened', { trigger, ignored: open, ...snapshot() })
    if (open) return
    open = true
    limitReached = false
    connectionLost = false
    chrome.runtime
      .sendMessage({ type: 'session-start', sessionId: executionId })
      .then((record) => {
        log('session-start-reply', { stillOpen: open, record: describeSession(record) ?? null })
        if (!open || !record) return
        session = record
        dismissTimeoutModal()
      })
      .catch((error) => log('session-start-failed', { error: String(error) }))
  }

  function sessionClosed(trigger, { lost = false } = {}) {
    log('session-closed', { trigger, lost, ignored: !open, ...snapshot() })
    if (!open) return
    open = false
    limitReached = isExpired()
    connectionLost = lost
    session = null
    chrome.runtime
      .sendMessage({ type: 'session-end', limitReached, connectionLost })
      .catch((error) => log('session-end-failed', { error: String(error) }))
  }

  function onUserActivity(event) {
    if (!event.isTrusted || !open) return
    const now = Date.now()
    const wasExpired = isExpired()
    if (session) session.expiresAt = now + session.limitMinutes * 60_000
    if (wasExpired) console.log('[Keep Awake] User activity after the time limit. Timer reset.')
    limitReached = false
    // Throttle reports to the worker, but report right away when the timer had run out.
    if (!wasExpired && now - lastActivityReport < ACTIVITY_REPORT_INTERVAL_MS) return
    lastActivityReport = now
    log('activity-report', { input: event.type, wasExpired, hidden: document.hidden })
    chrome.runtime
      .sendMessage({ type: 'activity' })
      .then((record) => {
        // A reply without an open record means the worker thinks no session is open.
        if (!record?.open) log('activity-reply-no-open-record', { record: describeSession(record) ?? null, ...snapshot() })
        if (open && record) session = record
      })
      .catch((error) => log('activity-report-failed', { error: String(error) }))
  }

  // retry: called by the retry timer (debug log only).
  function dismissTimeoutModal({ retry = false } = {}) {
    if (!enabled || !open) return
    const button = document.querySelector(MODAL_CONFIRM)
    if (!button) return
    // While the worker is still fetching the limit (a few seconds at most), session is null: allow.
    if (isExpired()) {
      if (!limitReached) {
        log('modal-left-for-user', snapshot())
        console.log('[Keep Awake] Time limit reached. Leaving the inactivity prompt for the user.')
        limitReached = true
      }
      return
    }
    // The page can change many times while the prompt closes: don't click it again then.
    if (button === clickedButton) return
    button.click()
    log('modal-clicked', { retry, ...snapshot() })
    console.log('[Keep Awake] Dismissed inactivity prompt at', new Date().toLocaleTimeString())
    clickedButton = button
    // Check again later even if nothing on the page changes.
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => {
      clickedButton = null
      dismissTimeoutModal({ retry: true })
    }, CLICK_RETRY_MS)
  }

  // DOM signal: act only on transitions, so it never overrides the WebSocket signal.
  function onMutations() {
    const present = !!document.querySelector(REMOTE_BROWSER)
    if (present !== domPresent) {
      log('remote-browser-element', { present })
      domPresent = present
      present ? sessionOpened('element') : sessionClosed('element')
    }
    const modal = !!document.querySelector(MODAL_CONFIRM)
    if (modal !== modalPresent) {
      modalPresent = modal
      log(modal ? 'modal-shown' : 'modal-gone', snapshot())
    }
    dismissTimeoutModal()
  }

  // Messages from page-hook.js. Only accept ones posted by this window.
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.[TAG] !== true) return
    const { type, id, n, afterMs, remaining, wasClean, code, openForMs } = event.data
    if (type === 'execution') {
      log('execution-id', { id, previous: executionId })
      executionId = id
    } else if (type === 'remote-browser-open') {
      log('socket-open', { n, afterMs })
      sessionOpened(`socket ${n}`)
    } else if (type === 'remote-browser-close') {
      log('socket-close', { n, remaining, wasClean, code, openForMs })
      // Another remote browser socket is still live: the app is swapping connections.
      if (remaining > 0) return
      // When the user ends a session, the remote browser leaves the page about 100 ms
      // before its socket closes. A socket that drops without a proper close while the
      // remote browser is still on the page means the connection was lost.
      sessionClosed(`socket ${n}`, { lost: wasClean === false && domPresent })
    }
  })

  // Capture phase on window, so the app can't stop these before we see them.
  window.addEventListener('pointerdown', onUserActivity, true)
  window.addEventListener('keydown', onUserActivity, true)

  // Messages from the popup and background worker.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'ping') {
      log('ping', { open, visibility: document.visibilityState })
      sendResponse({ open })
    }
    else if (message?.type === 'get-state') {
      sendResponse({
        onEditor: EDITOR_PATH.test(location.pathname), // the app is a SPA: read the current URL each time
        open,
        expiresAt: session?.expiresAt ?? null,
        limitMinutes: session?.limitMinutes ?? null,
        limitReached: limitReached || (open && isExpired()),
        connectionLost,
      })
    }
  })

  // On by default: only an explicit `false` disables it.
  chrome.storage.local
    .get(STORAGE_KEY)
    .then((r) => {
      enabled = r[STORAGE_KEY] !== false
      log('enabled-loaded', { enabled })
    })
    .catch(() => {})
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEY in changes) {
      enabled = changes[STORAGE_KEY].newValue !== false
      log('enabled-changed', { enabled })
      dismissTimeoutModal() // in case the modal is already open
    }
  })

  // A new document means any earlier session in this tab is gone (a refresh closes it).
  log('page-start', { host: location.host, path: location.pathname, visibility: document.visibilityState })
  chrome.runtime.sendMessage({ type: 'page-loaded' }).catch((error) => log('page-loaded-failed', { error: String(error) }))

  // Debug log only: what the browser does to this tab in the background. Chrome slows
  // timers in hidden tabs and can freeze or discard them; gapMs shows how late each
  // heartbeat ran.
  document.addEventListener('visibilitychange', () => log('visibility', snapshot()))
  document.addEventListener('freeze', () => log('freeze', snapshot()))
  document.addEventListener('resume', () => log('resume', snapshot()))
  window.addEventListener('pagehide', (event) => log('pagehide', { persisted: event.persisted, ...snapshot() }))
  window.addEventListener('online', () => log('online', snapshot()))
  window.addEventListener('offline', () => log('offline', snapshot()))
  let lastHeartbeat = Date.now()
  setInterval(() => {
    const now = Date.now()
    log('heartbeat', { gapMs: now - lastHeartbeat, path: location.pathname, ...snapshot() })
    lastHeartbeat = now
  }, HEARTBEAT_MS)

  new MutationObserver(onMutations).observe(document, { childList: true, subtree: true })
})()

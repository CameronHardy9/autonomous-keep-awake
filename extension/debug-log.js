// Debug logging, shared by the background worker (importScripts) and content.js (listed
// before it in the manifest). Off unless someone turns it on from debug.html, which
// nothing links to: open chrome-extension://<extension ID>/debug.html.
//
// Logs never leave this computer. Each script keeps its own log in chrome.storage.local
// (the worker under debug:worker, each page under debug:doc:<id>), so writing one never
// wakes the worker, and debug.html merges them into one timeline. Logs are capped in
// size, and page logs are deleted after DEBUG_KEEP_PAGE_LOGS_MS or when there are more
// than DEBUG_MAX_PAGE_LOGS of them.

var DEBUG_FLAG = 'debug'
var DEBUG_KEY_PREFIX = 'debug:'
var DEBUG_PAGE_KEY_PREFIX = 'debug:doc:'
var DEBUG_KEEP_PAGE_LOGS_MS = 3 * 24 * 60 * 60_000
var DEBUG_MAX_PAGE_LOGS = 5

// Returns log(event, data). Entries logged before the flag has been read are kept only
// if logging turns out to be on.
function createDebugLog({ src, key, maxEntries }) {
  let enabled = null // unknown until the flag has been read
  let queue = []
  let writing = false

  async function write() {
    writing = true
    try {
      while (queue.length && enabled === true) {
        const batch = queue
        queue = []
        const stored = (await chrome.storage.local.get(key))[key] ?? []
        await chrome.storage.local.set({ [key]: stored.concat(batch).slice(-maxEntries) })
      }
    } catch (error) {
      // The extension was most likely reloaded and this script is orphaned.
      console.debug('[Keep Awake debug] could not store log:', String(error))
      queue = []
    } finally {
      writing = false
    }
  }

  function setEnabled(value) {
    enabled = value === true
    if (!enabled) queue = []
    else if (!writing) write()
  }

  chrome.storage.local
    .get(DEBUG_FLAG)
    .then((stored) => {
      if (enabled === null) setEnabled(stored[DEBUG_FLAG])
    })
    .catch(() => setEnabled(false))
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && DEBUG_FLAG in changes) setEnabled(changes[DEBUG_FLAG].newValue)
  })

  return function log(ev, data = {}) {
    if (enabled === false) return
    if (enabled === true) console.debug('[Keep Awake debug]', ev, data)
    queue.push({ t: Date.now(), src, ev, ...data })
    if (enabled === true && !writing) write()
  }
}

// Deletes page logs whose last entry is older than DEBUG_KEEP_PAGE_LOGS_MS, then all but
// the newest DEBUG_MAX_PAGE_LOGS.
async function pruneDebugLogs() {
  try {
    const all = await chrome.storage.local.get(null)
    const pages = Object.entries(all)
      .filter(([key]) => key.startsWith(DEBUG_PAGE_KEY_PREFIX))
      .map(([key, entries]) => [key, Array.isArray(entries) ? entries.at(-1)?.t ?? 0 : 0])
      .sort(([, a], [, b]) => b - a)
    const stale = pages
      .filter(([, lastAt], i) => i >= DEBUG_MAX_PAGE_LOGS || lastAt < Date.now() - DEBUG_KEEP_PAGE_LOGS_MS)
      .map(([key]) => key)
    if (stale.length) await chrome.storage.local.remove(stale)
  } catch {}
}

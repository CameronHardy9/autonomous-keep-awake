// The debug page: turns debug logging on and off, and merges the worker's log and each
// page's log into one timeline. Pages are labelled p1, p2, ... in the order they started.
// Nothing links here; open chrome-extension://<extension ID>/debug.html.

const logElement = document.getElementById('log')
const stateElement = document.getElementById('state')
const toggleButton = document.getElementById('toggle')
const summary = document.getElementById('summary')

// Events worth spotting at a glance.
const FLAGGED = new Set([
  'session-closed',
  'remove-record',
  'ping-failed',
  'ping-mismatch',
  'activity-reply-no-open-record',
  'activity-without-open-record',
  'modal-left-for-user',
  'socket-close',
  'freeze',
  'resume',
  'worker-start',
  'installed',
])

let enabled = false
let text = ''

const pad = (n, width = 2) => String(n).padStart(width, '0')
function formatTime(t) {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

async function load() {
  const all = await chrome.storage.local.get(null)
  enabled = all[DEBUG_FLAG] === true
  stateElement.textContent = `Logging is ${enabled ? 'on' : 'off'}.`
  toggleButton.textContent = enabled ? 'Turn off' : 'Turn on'

  const pages = Object.entries(all)
    .filter(([key, entries]) => key.startsWith(DEBUG_PAGE_KEY_PREFIX) && Array.isArray(entries) && entries.length)
    .sort(([, a], [, b]) => a[0].t - b[0].t)
  const rows = []
  for (const entry of all[`${DEBUG_KEY_PREFIX}worker`] ?? []) rows.push({ who: 'worker', entry })
  pages.forEach(([, entries], i) => {
    for (const entry of entries) rows.push({ who: `p${i + 1}`, entry })
  })
  rows.sort((a, b) => a.entry.t - b.entry.t)

  const lines = [`Autonomous Keep Awake ${chrome.runtime.getManifest().version}, logging ${enabled ? 'on' : 'off'}`]
  const elements = []
  for (const { who, entry } of rows) {
    const { t, src, ev, ...data } = entry
    const line = `${formatTime(t)}  ${who.padEnd(6)}  ${String(ev).padEnd(30)}  ${JSON.stringify(data)}`
    lines.push(line)
    const div = document.createElement('div')
    div.textContent = line
    if (src === 'worker') div.classList.add('worker')
    if (FLAGGED.has(ev)) div.classList.add('flag')
    elements.push(div)
  }
  logElement.replaceChildren(...elements)
  text = lines.join('\n')
  summary.textContent = `${rows.length} entries, ${pages.length} page log${pages.length === 1 ? '' : 's'}`
}

toggleButton.addEventListener('click', async () => {
  await chrome.storage.local.set({ [DEBUG_FLAG]: !enabled })
  await load()
})
document.getElementById('refresh').addEventListener('click', load)
document.getElementById('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(text)
  summary.textContent = 'Copied.'
})
document.getElementById('clear').addEventListener('click', async () => {
  const keys = Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith(DEBUG_KEY_PREFIX))
  await chrome.storage.local.remove(keys)
  await load()
})

load()

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { createChrome, flush } from './helpers/chrome.js'
import { loadInWindow, MINUTE, popupHtml, START } from './helpers/load.js'

const NAVIGATE = 'Please navigate to the Autonomous custom flow editor to use keep-awake features.'
const OFF = 'Off. The interactive browser will automatically disconnect after inactivity.'
const LIMIT_REACHED = 'Limit reached. Interact with the page or reconnect to the interactive browser to continue.'
const CONNECTION_LOST = 'Connection lost. Reconnect to the interactive browser to continue.'
const on = (minutes) => `On. The interactive browser session will be kept alive for ${minutes} of inactivity on the page.`

let pages = []
afterEach(() => {
  for (const page of pages) page.window.close()
  pages = []
})

const noSession = { onEditor: true, open: false, expiresAt: null, limitMinutes: null, limitReached: false }

// Opens the popup over a tab whose content script answers get-state with `state`
// (or doesn't answer, when state is null), and a worker whose config gives `configMinutes`.
async function openPopup({ state = noSession, configMinutes = 60, enabled } = {}) {
  const chrome = createChrome()
  if (enabled !== undefined) chrome.storage.local.data.enabled = enabled
  chrome.onTabMessage = async (_tabId, message) => {
    if (state === null) throw new Error('Receiving end does not exist.')
    if (message.type === 'get-state') return state
  }
  chrome.onRuntimeMessage = async (message) => {
    if (message.type === 'get-limit') return { minutes: configMinutes, source: 'remote' }
  }
  const intervals = []
  const page = loadInWindow('popup.js', {
    url: 'https://popup.test/popup.html',
    html: popupHtml(),
    chrome,
    beforeRun(window) {
      window.setInterval = (callback, ms) => intervals.push({ callback, ms })
    },
  })
  pages.push(page)
  const $ = (id) => page.document.getElementById(id)
  const initiallyHidden = $('editor-view').hidden && $('elsewhere').hidden
  await flush()
  return {
    ...page,
    chrome,
    intervals,
    initiallyHidden,
    checkbox: $('enabled'),
    editorShown: !$('editor-view').hidden,
    elsewhereShown: !$('elsewhere').hidden,
    elsewhereText: $('elsewhere').textContent,
    session: () => $('session').textContent,
    status: () => $('status').textContent,
    limitRequests: () => chrome.sentRuntimeMessages.filter((message) => message.type === 'get-limit').length,
  }
}

describe('which view the popup shows', () => {
  it('starts with both views hidden', async () => {
    assert.equal((await openPopup()).initiallyHidden, true)
  })

  it('asks the user to go to the editor when the tab has no content script', async () => {
    const popup = await openPopup({ state: null })
    assert.equal(popup.elsewhereShown, true)
    assert.equal(popup.editorShown, false)
    assert.equal(popup.elsewhereText, NAVIGATE)
  })

  it('asks the user to go to the editor on other Autonomous pages', async () => {
    const popup = await openPopup({ state: { ...noSession, onEditor: false } })
    assert.equal(popup.elsewhereShown, true)
    assert.equal(popup.editorShown, false)
  })

  it('shows the controls on the editor', async () => {
    const popup = await openPopup()
    assert.equal(popup.editorShown, true)
    assert.equal(popup.elsewhereShown, false)
  })
})

describe('session line', () => {
  it('says when no session is open', async () => {
    assert.equal((await openPopup()).session(), 'No active session')
  })

  it('says when the timer is starting', async () => {
    const popup = await openPopup({ state: { ...noSession, open: true } })
    assert.equal(popup.session(), 'Starting session timer…')
  })

  it('shows the minutes left, rounded up', async () => {
    const popup = await openPopup({ state: { ...noSession, open: true, limitMinutes: 60, expiresAt: START + 12.5 * MINUTE } })
    assert.equal(popup.session(), '13 min left')
  })

  it('never shows less than 1 minute left while the limit hasn\'t been reached', async () => {
    const popup = await openPopup({ state: { ...noSession, open: true, limitMinutes: 60, expiresAt: START } })
    assert.equal(popup.session(), '1 min left')
  })

  it('says when the limit has been reached', async () => {
    const popup = await openPopup({ state: { ...noSession, limitReached: true, limitMinutes: 30 } })
    assert.equal(popup.session(), LIMIT_REACHED)
  })

  it('says when the connection was lost, even if the limit was also reached', async () => {
    for (const limitReached of [false, true]) {
      const popup = await openPopup({ state: { ...noSession, connectionLost: true, limitReached, limitMinutes: 60 } })
      assert.equal(popup.session(), CONNECTION_LOST)
    }
  })

  it('refreshes every 5 seconds', async () => {
    const popup = await openPopup()
    const state = { ...noSession, open: true, limitMinutes: 60, expiresAt: START + 30 * MINUTE }
    popup.chrome.onTabMessage = async () => state
    assert.deepEqual(popup.intervals.map(({ ms }) => ms), [5000])
    popup.intervals[0].callback()
    await flush()
    assert.equal(popup.session(), '30 min left')
  })
})

describe('status line', () => {
  it('shows the config limit when no session is open', async () => {
    const popup = await openPopup({ configMinutes: 60 })
    assert.equal(popup.status(), on('60 minutes'))
  })

  it('shows the open session\'s own limit, without asking the worker', async () => {
    const popup = await openPopup({ state: { ...noSession, open: true, limitMinutes: 45, expiresAt: START + MINUTE }, configMinutes: 60 })
    assert.equal(popup.status(), on('45 minutes'))
    assert.equal(popup.limitRequests(), 0)
  })

  it('shows a limit of 0 from the config', async () => {
    const popup = await openPopup({ configMinutes: 0 })
    assert.equal(popup.status(), on('0 minutes'))
  })

  it('shows a session limit of 0', async () => {
    const popup = await openPopup({ state: { ...noSession, open: true, limitMinutes: 0, expiresAt: START }, configMinutes: 60 })
    assert.equal(popup.status(), on('0 minutes'))
  })

  it('uses the singular for 1 minute', async () => {
    const popup = await openPopup({ configMinutes: 1 })
    assert.equal(popup.status(), on('1 minute'))
  })
})

describe('on/off toggle', () => {
  it('is on by default', async () => {
    const popup = await openPopup()
    assert.equal(popup.checkbox.checked, true)
  })

  it('shows the Off text when turned off', async () => {
    const popup = await openPopup({ enabled: false })
    assert.equal(popup.checkbox.checked, false)
    assert.equal(popup.status(), OFF)
  })

  it('saves the change and updates the text', async () => {
    const popup = await openPopup()
    popup.checkbox.click()
    await flush()
    assert.equal(popup.chrome.storage.local.data.enabled, false)
    assert.equal(popup.status(), OFF)
    popup.checkbox.click()
    await flush()
    assert.equal(popup.chrome.storage.local.data.enabled, true)
    assert.equal(popup.status(), on('60 minutes'))
  })
})

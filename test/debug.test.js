import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { createChrome, flush } from './helpers/chrome.js'
import { extensionFile, loadBackground, loadInWindow, MINUTE, START } from './helpers/load.js'

let pages = []
afterEach(() => {
  for (const page of pages) page.window.close()
  pages = []
})

async function openDebugPage(stored = {}) {
  const chrome = createChrome()
  Object.assign(chrome.storage.local.data, stored)
  chrome.runtime.getManifest = () => ({ version: '9.9.9' })
  const copied = []
  const page = loadInWindow(['debug-log.js', 'debug.js'], {
    url: 'chrome-extension://test/debug.html',
    html: readFileSync(extensionFile('debug.html'), 'utf8'),
    chrome,
    beforeRun(window) {
      Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (text) => copied.push(text) } })
    },
  })
  pages.push(page)
  await flush()
  const $ = (id) => page.document.getElementById(id)
  return { ...page, chrome, copied, $, click: async (id) => ($(id).click(), flush()) }
}

describe('debug page', () => {
  it('turns logging on and off', async () => {
    const page = await openDebugPage()
    assert.equal(page.$('state').textContent, 'Logging is off.')
    await page.click('toggle')
    assert.equal(page.chrome.storage.local.data.debug, true)
    assert.equal(page.$('state').textContent, 'Logging is on.')
    await page.click('toggle')
    assert.equal(page.chrome.storage.local.data.debug, false)
  })

  it('merges the worker\'s and pages\' logs into one timeline and copies it', async () => {
    const page = await openDebugPage({
      debug: true,
      'debug:worker': [{ t: START + 2, src: 'worker', ev: 'session-start', tabId: 7 }],
      'debug:doc:a': [{ t: START + 1, src: 'content', ev: 'page-start' }, { t: START + 3, src: 'content', ev: 'modal-clicked' }],
    })
    await page.click('copy')
    const lines = page.copied[0].split('\n')
    assert.equal(lines[0], 'Autonomous Keep Awake 9.9.9, logging on')
    assert.deepEqual(lines.slice(1).map((line) => line.split(/\s{2,}/).slice(1, 3)), [
      ['p1', 'page-start'],
      ['worker', 'session-start'],
      ['p1', 'modal-clicked'],
    ])
  })

  it('clears the logs but keeps the settings', async () => {
    const page = await openDebugPage({ debug: true, enabled: false, 'debug:worker': [{ t: START, ev: 'x' }], 'debug:doc:a': [{ t: START, ev: 'y' }] })
    await page.click('clear')
    assert.deepEqual({ ...page.chrome.storage.local.data }, { debug: true, enabled: false })
    assert.equal(page.$('summary').textContent, '0 entries, 0 page logs')
  })
})

describe('debug log cleanup', () => {
  it('deletes page logs older than 3 days and keeps only the 5 newest', async () => {
    const bg = loadBackground()
    const data = bg.chrome.storage.local.data
    data['debug:doc:old'] = [{ t: START - 3 * 24 * 60 * MINUTE - 1 }]
    for (let i = 1; i <= 6; i++) data[`debug:doc:${i}`] = [{ t: START - i * MINUTE }]
    data['debug:worker'] = [{ t: START - 10 * 24 * 60 * MINUTE }]
    data.enabled = true
    await bg.evaluate('pruneDebugLogs()')
    assert.deepEqual(Object.keys(data).sort(), ['debug:doc:1', 'debug:doc:2', 'debug:doc:3', 'debug:doc:4', 'debug:doc:5', 'debug:worker', 'enabled'])
  })
})

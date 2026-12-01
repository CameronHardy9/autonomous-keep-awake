// Loads the extension's scripts into isolated contexts for testing.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { JSDOM, VirtualConsole } from 'jsdom'
import { createChrome } from './chrome.js'

export const EXTENSION_DIR = fileURLToPath(new URL('../../extension/', import.meta.url))
export const extensionFile = (name) => `${EXTENSION_DIR}${name}`
const source = (name) => readFileSync(extensionFile(name), 'utf8')

export const START = Date.UTC(2026, 11, 1, 12, 0, 0)
export const MINUTE = 60_000

// The service worker, in a plain V8 context. Returns handles to its fake chrome API, a
// controllable clock, and evaluate(), which can read its top-level declarations.
export function loadBackground({ fetch = async () => new Response('', { status: 404 }), AbortSignal = globalThis.AbortSignal } = {}) {
  const clock = { now: START }
  const chrome = createChrome({ now: () => clock.now })
  const context = vm.createContext({ chrome, fetch, AbortSignal, Response, console })
  vm.runInContext('Date.now = () => __clock.now', Object.assign(context, { __clock: clock }))
  vm.runInContext(source('background.js'), context, { filename: 'background.js' })
  return {
    chrome,
    clock,
    context,
    evaluate: (expression) => vm.runInContext(expression, context),
    // A message from a content script in the given tab (or from the popup, with no tab).
    send: (message, tabId) => chrome.deliver(message, tabId === undefined ? {} : { tab: { id: tabId } }),
  }
}

// A content script or the popup, in a jsdom window. beforeRun(window) runs first, so a
// test can stub globals the script reads at load time.
export function loadInWindow(file, { url, html = '<!doctype html><html><head></head><body></body></html>', chrome, beforeRun } = {}) {
  // Drop the scripts' console.log output, but keep errors jsdom reports.
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (error) => console.error(error))
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', virtualConsole })
  const { window } = dom
  const clock = { now: START }
  window.Date.now = () => clock.now
  if (chrome) window.chrome = chrome
  beforeRun?.(window)
  window.eval(source(file))
  return { dom, window, document: window.document, clock }
}

export const popupHtml = () => source('popup.html')
export { createChrome }

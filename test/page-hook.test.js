import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { flush } from './helpers/chrome.js'
import { loadInWindow } from './helpers/load.js'

const APP_URL = 'https://autonomous.applitools.com/applications/app1/tests/edit/test1'
const EXECUTE_URL = 'https://autonomous.applitools.com/api/testsuite-executions/preview-execute'
const SOCKET_URL = 'wss://stream.example.test/guacamole?token=abc'
const TAG = '__autonomousKeepAwake'

let pages = []
afterEach(() => {
  for (const page of pages) page.window.close()
  pages = []
})

// Loads page-hook.js over a fake fetch and WebSocket, recording what it posts to content.js.
function loadHook({ url = APP_URL, respond = () => Response.json({ metadata: { id: 'exec-1' } }) } = {}) {
  const fetchCalls = []
  const sockets = []
  const posts = []
  let nativeFetch
  let NativeWebSocket
  const page = loadInWindow('page-hook.js', {
    url,
    beforeRun(window) {
      window.Request = Request
      window.Response = Response
      nativeFetch = window.fetch = async function (...args) {
        fetchCalls.push(args)
        return respond(...args)
      }
      NativeWebSocket = window.WebSocket = class FakeWebSocket extends EventTarget {
        static OPEN = 1
        constructor(socketUrl, protocols) {
          super()
          this.url = socketUrl
          this.protocols = protocols
          sockets.push(this)
        }
      }
      window.postMessage = (data, targetOrigin) => posts.push({ data, targetOrigin })
    },
  })
  pages.push(page)
  return { ...page, fetchCalls, sockets, posts, nativeFetch, NativeWebSocket, types: () => posts.map((post) => post.data.type) }
}

describe('which hosts page-hook.js runs on', () => {
  it('leaves fetch and WebSocket untouched outside Autonomous', () => {
    const page = loadHook({ url: 'https://applitools.com/docs/' })
    assert.equal(page.window.fetch, page.nativeFetch)
    assert.equal(page.window.WebSocket, page.NativeWebSocket)
  })

  it('wraps them on a dedicated Autonomous host', () => {
    const page = loadHook({ url: 'https://acmeautonomous.applitools.com/' })
    assert.notEqual(page.window.fetch, page.nativeFetch)
    assert.notEqual(page.window.WebSocket, page.NativeWebSocket)
  })
})

describe('session ID from the session-start request', () => {
  it('posts the session ID to this window\'s origin only', async () => {
    const page = loadHook()
    await page.window.fetch(EXECUTE_URL, { method: 'POST' })
    await flush()
    assert.equal(page.posts.length, 1)
    assert.deepEqual({ ...page.posts[0].data }, { [TAG]: true, type: 'execution', id: 'exec-1' })
    assert.equal(page.posts[0].targetOrigin, 'https://autonomous.applitools.com')
  })

  it('handles a relative URL and a Request object', async () => {
    const page = loadHook()
    await page.window.fetch('/api/testsuite-executions/preview-execute', { method: 'POST' })
    await page.window.fetch(new Request(EXECUTE_URL, { method: 'POST' }))
    await flush()
    assert.deepEqual(page.types(), ['execution', 'execution'])
  })

  it('posts nothing for a failed response or a response without a string ID', async () => {
    const responses = [
      () => Response.json({ error: 'nope' }, { status: 500 }),
      () => Response.json({ metadata: { id: 42 } }),
      () => Response.json({}),
      () => new Response('not json'),
    ]
    for (const respond of responses) {
      const page = loadHook({ respond })
      await page.window.fetch(EXECUTE_URL, { method: 'POST' })
      await flush()
      assert.deepEqual(page.posts, [])
    }
  })

  it('posts nothing for other requests', async () => {
    const page = loadHook()
    await page.window.fetch('https://autonomous.applitools.com/api/testsuite-executions')
    await page.window.fetch('https://autonomous.applitools.com/api/testsuite-executions/preview-execute/status')
    await flush()
    assert.deepEqual(page.posts, [])
  })

  it('passes requests and responses through unchanged', async () => {
    const page = loadHook()
    const init = { method: 'POST', body: '{}' }
    const response = await page.window.fetch(EXECUTE_URL, init)
    assert.equal(page.fetchCalls[0][0], EXECUTE_URL)
    assert.equal(page.fetchCalls[0][1], init)
    assert.deepEqual(await response.json(), { metadata: { id: 'exec-1' } }, 'the app can still read the body')
  })

  it('passes a failed request\'s error through to the app', async () => {
    const page = loadHook({
      respond: () => {
        throw new TypeError('Failed to fetch')
      },
    })
    await assert.rejects(page.window.fetch(EXECUTE_URL), { name: 'TypeError', message: 'Failed to fetch' })
  })
})

describe('remote browser connection', () => {
  it('posts when the remote browser socket opens and closes', () => {
    const page = loadHook()
    const socket = new page.window.WebSocket(SOCKET_URL)
    socket.dispatchEvent(new Event('open'))
    socket.dispatchEvent(new Event('close'))
    assert.deepEqual(page.types(), ['remote-browser-open', 'remote-browser-close'])
  })

  it('says whether the socket closed cleanly', () => {
    const page = loadHook()
    const closeWith = (wasClean) => {
      const socket = new page.window.WebSocket(SOCKET_URL)
      socket.dispatchEvent(Object.assign(new Event('close'), { wasClean }))
    }
    closeWith(true)
    closeWith(false)
    assert.deepEqual(page.posts.map(({ data }) => data.wasClean), [true, false])
  })

  it('says how many remote browser sockets are still live when one closes (the app swapping sockets)', () => {
    const page = loadHook()
    const first = new page.window.WebSocket(SOCKET_URL)
    first.dispatchEvent(new Event('open'))
    const second = new page.window.WebSocket(SOCKET_URL) // created before the first closes
    first.dispatchEvent(Object.assign(new Event('close'), { wasClean: true }))
    second.dispatchEvent(new Event('open'))
    second.dispatchEvent(Object.assign(new Event('close'), { wasClean: false }))
    const closes = page.posts.filter(({ data }) => data.type === 'remote-browser-close').map(({ data }) => [data.n, data.remaining])
    assert.deepEqual(closes, [[1, 1], [2, 0]])
  })

  it('counts a socket as live from when it\'s created, even if it opens after the old one closes', () => {
    const page = loadHook()
    const first = new page.window.WebSocket(SOCKET_URL)
    first.dispatchEvent(new Event('open'))
    const second = new page.window.WebSocket(SOCKET_URL)
    second.dispatchEvent(new Event('open'))
    first.dispatchEvent(new Event('close'))
    assert.equal(page.posts.at(-1).data.remaining, 1)
  })

  it('adds details for the debug log', () => {
    const page = loadHook()
    const socket = new page.window.WebSocket(SOCKET_URL)
    page.clock.now += 100
    socket.dispatchEvent(new Event('open'))
    page.clock.now += 1800_000
    socket.dispatchEvent(Object.assign(new Event('close'), { wasClean: false, code: 1006 }))
    const [open, close] = page.posts.map(({ data }) => ({ ...data }))
    assert.deepEqual(open, { [TAG]: true, type: 'remote-browser-open', n: 1, afterMs: 100 })
    assert.deepEqual(close, { [TAG]: true, type: 'remote-browser-close', n: 1, remaining: 0, wasClean: false, code: 1006, openForMs: 1800_000 })
  })

  it('reports a close after a socket that never connected', () => {
    const page = loadHook()
    new page.window.WebSocket(SOCKET_URL).dispatchEvent(new Event('close'))
    assert.deepEqual(page.types(), ['remote-browser-close'])
    assert.equal(page.posts[0].data.openForMs, null)
  })

  it('ignores other sockets', () => {
    const page = loadHook()
    const socket = new page.window.WebSocket('wss://stream.example.test/notifications')
    socket.dispatchEvent(new Event('open'))
    socket.dispatchEvent(new Event('close'))
    assert.deepEqual(page.posts, [])
    const remote = new page.window.WebSocket(SOCKET_URL)
    new page.window.WebSocket('wss://stream.example.test/notifications')
    remote.dispatchEvent(new Event('close'))
    assert.equal(page.posts.at(-1).data.remaining, 0, 'other sockets don\'t count as remote browser sockets')
  })

  it('leaves sockets working as the app expects', () => {
    const page = loadHook()
    const socket = new page.window.WebSocket(SOCKET_URL, ['proto'])
    assert.ok(socket instanceof page.window.WebSocket)
    assert.equal(socket.url, SOCKET_URL)
    assert.deepEqual(socket.protocols, ['proto'])
    assert.equal(page.window.WebSocket.OPEN, 1)
    assert.equal(page.sockets.length, 1)
  })
})

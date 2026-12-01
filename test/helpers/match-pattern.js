// Whether a URL matches a Chrome extension match pattern (<scheme>://<host>/<path>),
// following https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns.
// Covers the forms this repo uses; <all_urls> and file:// aren't supported.

const escape = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')

export function matchesPattern(pattern, url) {
  const parts = /^(\*|https?|wss?):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)$/.exec(pattern)
  if (!parts) throw new Error(`Unsupported match pattern: ${pattern}`)
  const [, scheme, host, path] = parts
  const target = new URL(url)

  const schemeOk = scheme === '*' ? ['http:', 'https:'].includes(target.protocol) : target.protocol === `${scheme}:`
  let hostOk
  if (host === '*') hostOk = true
  else if (host.startsWith('*.')) {
    const base = host.slice(2)
    hostOk = target.hostname === base || target.hostname.endsWith(`.${base}`)
  } else hostOk = target.host === host
  const pathOk = new RegExp(`^${path.split('*').map(escape).join('.*')}$`).test(target.pathname + target.search)

  return schemeOk && hostOk && pathOk
}

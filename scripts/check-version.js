// Fails when files in extension/ differ from the base branch but the manifest version
// hasn't been raised. The Chrome Web Store rejects an upload with an unchanged version.
// CI runs this on pull requests with BASE_REF set to the target branch; locally it
// compares the working tree with origin/main.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const base = `origin/${process.env.BASE_REF || 'main'}`
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

const mergeBase = git('merge-base', base, 'HEAD').trim()
const changed = git('diff', '--name-only', mergeBase, '--', 'extension/').trim()
if (!changed) {
  console.log(`No changes in extension/ since ${base}. Version check skipped.`)
  process.exit(0)
}

// Before the extension moved into extension/, the manifest was at the repo root.
function versionAt(ref) {
  for (const path of ['extension/manifest.json', 'manifest.json']) {
    try {
      return JSON.parse(git('show', `${ref}:${path}`)).version
    } catch {}
  }
  return null
}

const before = versionAt(mergeBase)
const after = JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version
const parts = (version) => version.split('.').map(Number)
const compare = (a, b) => {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  }
  return 0
}

if (before && compare(after, before) <= 0) {
  console.error(`extension/ changed but the manifest version is still ${after} (${base} has ${before}).`)
  console.error('Raise "version" in extension/manifest.json.')
  process.exit(1)
}
console.log(`Manifest version ${before ?? '(none)'} -> ${after}.`)

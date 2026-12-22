// Fails when files in src/ differ from the base branch but the manifest version hasn't
// been raised. The Chrome Web Store rejects an upload with an unchanged version. Files
// that were only moved or renamed, unchanged, don't count. CI runs this on pull requests
// with BASE_REF set to the target branch; locally it compares the working tree with
// origin/main.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const DIR = 'src/'
// Where the extension used to live, so a move from there counts as a move.
const OLD_DIRS = ['extension/']

const base = `origin/${process.env.BASE_REF || 'main'}`
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

const mergeBase = git('merge-base', base, 'HEAD').trim()
// -M100%: only files moved without any change show up as renames (status R100).
const changed = git('diff', '--name-status', '-M100%', mergeBase, '--', DIR, ...OLD_DIRS)
  .split('\n')
  .filter((line) => line && !line.startsWith('R100\t'))
if (!changed.length) {
  console.log(`No changes in ${DIR} since ${base} (moves don't count). Version check skipped.`)
  process.exit(0)
}

// The manifest has also been at extension/ and, before that, at the repo root.
function versionAt(ref) {
  for (const path of [`${DIR}manifest.json`, ...OLD_DIRS.map((dir) => `${dir}manifest.json`), 'manifest.json']) {
    try {
      return JSON.parse(git('show', `${ref}:${path}`)).version
    } catch {}
  }
  return null
}

const before = versionAt(mergeBase)
const after = JSON.parse(readFileSync(`${DIR}manifest.json`, 'utf8')).version
const parts = (version) => version.split('.').map(Number)
const compare = (a, b) => {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  }
  return 0
}

if (before && compare(after, before) <= 0) {
  console.error(`${DIR} changed but the manifest version is still ${after} (${base} has ${before}).`)
  console.error(`Raise "version" in ${DIR}manifest.json.`)
  process.exit(1)
}
console.log(`Manifest version ${before ?? '(none)'} -> ${after}.`)

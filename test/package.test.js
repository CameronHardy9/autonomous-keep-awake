// The release zip: what scripts/package.sh builds is what gets published.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, describe, it } from 'node:test'
import { EXTENSION_DIR, extensionFile } from './helpers/load.js'

const ROOT = join(EXTENSION_DIR, '..')
const outDir = mkdtempSync(join(tmpdir(), 'keep-awake-package-'))
const strayFile = extensionFile('.DS_Store')
after(() => {
  rmSync(outDir, { recursive: true, force: true })
  rmSync(strayFile, { force: true })
})

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? listFiles(path) : [path]
  })
}

describe('scripts/package.sh', () => {
  // A stray hidden file (as macOS leaves behind) must not end up in the zip.
  writeFileSync(strayFile, 'stray')
  const zip = execFileSync('bash', [join(ROOT, 'scripts/package.sh')], { env: { ...process.env, OUT_DIR: outDir }, encoding: 'utf8' }).trim()
  const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter((name) => name && !name.endsWith('/'))
  const version = JSON.parse(readFileSync(extensionFile('manifest.json'), 'utf8')).version

  it('names the zip after the manifest version', () => {
    assert.equal(zip, join(outDir, `autonomous-keep-awake-${version}.zip`))
  })

  it('puts manifest.json at the top level of the zip', () => {
    assert.ok(entries.includes('manifest.json'), entries.join(', '))
  })

  it('contains exactly the extension files, without hidden files', () => {
    const expected = listFiles(EXTENSION_DIR)
      .map((path) => relative(EXTENSION_DIR, path))
      .filter((name) => !name.split('/').some((part) => part.startsWith('.')))
    assert.deepEqual([...entries].sort(), expected.sort())
  })
})

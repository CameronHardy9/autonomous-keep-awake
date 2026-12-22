// Checks on the repo itself: the extension folder loads, the manifest is consistent with
// the code, and nothing meant to stay private is published.

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { EXTENSION_DIR, extensionFile, loadBackground } from './helpers/load.js'
import { matchesPattern } from './helpers/match-pattern.js'

const ROOT = join(EXTENSION_DIR, '..')
const manifest = JSON.parse(readFileSync(extensionFile('manifest.json'), 'utf8'))

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? [path, ...walk(path)] : [path]
  })
}
const extensionFiles = walk(EXTENSION_DIR)
const scripts = extensionFiles.filter((path) => path.endsWith('.js'))

describe('extension folder', () => {
  for (const path of scripts) {
    it(`${relative(EXTENSION_DIR, path)} has valid syntax`, () => {
      const result = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
    })
  }

  it('has no names Chrome reserves (starting with "_") and no development files', () => {
    const names = extensionFiles.map((path) => relative(EXTENSION_DIR, path))
    assert.deepEqual(names.filter((name) => name.split('/').some((part) => part.startsWith('_'))), [])
    assert.deepEqual(names.filter((name) => /(^|\/)(node_modules|package(-lock)?\.json|test|\.git)(\/|$)/.test(name)), [])
  })
})

describe('manifest.json', () => {
  it('references only files that exist', () => {
    const referenced = [
      manifest.background.service_worker,
      manifest.action.default_popup,
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
      ...manifest.content_scripts.flatMap((script) => script.js),
    ]
    for (const file of referenced) assert.ok(existsSync(extensionFile(file)), `missing ${file}`)
  })

  it('points the worker\'s importScripts only at files that exist', () => {
    const worker = readFileSync(extensionFile(manifest.background.service_worker), 'utf8')
    const files = [...worker.matchAll(/importScripts\(([^)]*)\)/g)].flatMap((match) => [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]))
    assert.ok(files.length > 0)
    for (const file of files) assert.ok(existsSync(extensionFile(file)), `missing ${file}`)
  })

  it('points popup.html only at scripts that exist', () => {
    const html = readFileSync(extensionFile(manifest.action.default_popup), 'utf8')
    const sources = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1])
    assert.ok(sources.length > 0)
    for (const src of sources) assert.ok(existsSync(extensionFile(src)), `missing ${src}`)
  })

  it('has icon PNGs of the sizes their keys say', () => {
    const icons = [...Object.entries(manifest.icons), ...Object.entries(manifest.action.default_icon)]
    for (const [size, file] of icons) {
      const png = readFileSync(extensionFile(file))
      assert.equal(png.toString('latin1', 1, 4), 'PNG', `${file} isn't a PNG`)
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(size), Number(size)], file)
    }
  })

  it('has a version Chrome accepts (1 to 4 dot-separated integers)', () => {
    assert.match(manifest.version, /^\d+(\.\d+){0,3}$/)
  })

  it('injects both content scripts on every Autonomous host, at document_start', () => {
    const urls = ['https://autonomous.applitools.com/applications', 'https://acmeautonomous.applitools.com/applications']
    for (const script of manifest.content_scripts) {
      for (const url of urls) assert.ok(script.matches.some((pattern) => matchesPattern(pattern, url)), `${script.js} on ${url}`)
      assert.equal(script.run_at, 'document_start')
    }
    const world = Object.fromEntries(manifest.content_scripts.flatMap((script) => script.js.map((js) => [js, script.world])))
    assert.equal(world['page-hook.js'], 'MAIN')
    assert.notEqual(world['content.js'], 'MAIN')
  })
})

describe('remote config settings in background.js', () => {
  const background = loadBackground()
  const CONFIG_URL = background.evaluate('CONFIG_URL')

  it('fetches the config over HTTPS', () => {
    assert.equal(new URL(CONFIG_URL).protocol, 'https:')
  })

  it('has host_permissions covering the config URL', () => {
    assert.ok(manifest.host_permissions.some((pattern) => matchesPattern(pattern, CONFIG_URL)), CONFIG_URL)
  })

  it('asks for no local or plain-HTTP hosts (local testing changes must not ship)', () => {
    for (const pattern of manifest.host_permissions) {
      assert.match(pattern, /^https:\/\//, pattern)
      assert.doesNotMatch(pattern, /localhost|127\.0\.0\.1|\[::1\]/, pattern)
    }
  })

  it('keeps the fallback limit inside the accepted range', () => {
    const [min, max, fallback] = background.evaluate('[MIN_MINUTES, MAX_MINUTES, FALLBACK_MINUTES]')
    assert.ok(Number.isInteger(fallback) && min <= fallback && fallback <= max, `${fallback} not in ${min}-${max}`)
  })
})

// The GitHub repo is public. These words only belong in code that needs them, never in
// comments or docs.
describe('public repo hygiene', () => {
  const BLOCKED = ['staff', 'localhost', 'guacamole', 'preview-execute', 'testsuite-executions', 'internal']

  const commentsIn = (path, text) => {
    if (path.endsWith('.js')) return text.match(/\/\*[\s\S]*?\*\/|(?<![:\\])\/\/.*$/gm) ?? []
    if (/\.(html|svg)$/.test(path)) return text.match(/<!--[\s\S]*?-->/g) ?? []
    return []
  }

  it('keeps CLAUDE.md out of git', () => {
    assert.equal(execFileSync('git', ['ls-files', 'CLAUDE.md'], { cwd: ROOT, encoding: 'utf8' }), '')
  })

  it('keeps blocked words out of extension comments, the README and .gitignore', () => {
    const texts = [
      ...extensionFiles.filter((path) => /\.(js|html|svg)$/.test(path)).map((path) => {
        return [relative(ROOT, path), commentsIn(path, readFileSync(path, 'utf8')).join('\n')]
      }),
      ['README.md', readFileSync(join(ROOT, 'README.md'), 'utf8')],
      ['.gitignore', readFileSync(join(ROOT, '.gitignore'), 'utf8')],
    ]
    const hits = texts.flatMap(([file, text]) => BLOCKED.filter((word) => text.toLowerCase().includes(word)).map((word) => `${file}: ${word}`))
    assert.deepEqual(hits, [])
  })
})

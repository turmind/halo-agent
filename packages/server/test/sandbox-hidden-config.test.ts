import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Mock only the named imports used by the guard so EACCES is reproducible
// under root/CI too; fixtures still use the real filesystem via fs's default.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), realpathSync: vi.fn(actual.realpathSync) }
})
const { lstatSync, realpathSync } = await import('node:fs')
const { assertPathAllowed, isHiddenHostPath, setSandboxHiddenPaths, DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES } = await import('../src/tools/sandbox.js')
const { isMediaPathAllowed } = await import('../src/channels/shared/media.js')

let root: string
let ordinary: string
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-hidden-config-')))
  ordinary = path.join(root, 'ordinary.txt')
  fs.writeFileSync(ordinary, 'ordinary')
})
afterEach(() => {
  vi.mocked(lstatSync).mockImplementation(fs.lstatSync)
  vi.mocked(realpathSync).mockImplementation(fs.realpathSync)
  setSandboxHiddenPaths(DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES)
  fs.rmSync(root, { recursive: true, force: true })
})

describe('hidden configuration normalization', () => {
  it.each(['lstat', 'realpath'] as const)('keeps inaccessible hidden entries lexical when %s fails, without denying unrelated access', (operation) => {
    const hiddenDir = path.join(root, 'private')
    const hiddenFile = path.join(root, 'credentials')
    fs.mkdirSync(hiddenDir)
    fs.writeFileSync(hiddenFile, 'private')
    const blocked = (p: fs.PathLike) => [hiddenDir, hiddenFile].some((hidden) => String(p) === hidden || String(p).startsWith(hidden + path.sep))
    const denied = () => Object.assign(new Error('permission denied'), { code: 'EACCES' })
    if (operation === 'lstat') {
      vi.mocked(lstatSync).mockImplementation((p) => { if (blocked(p)) throw denied(); return fs.lstatSync(p) })
    } else {
      vi.mocked(realpathSync).mockImplementation((p) => { if (blocked(p)) throw denied(); return fs.realpathSync(p) })
    }
    setSandboxHiddenPaths([...DEFAULT_HIDDEN_DIRS, hiddenDir], [...DEFAULT_HIDDEN_FILES, hiddenFile])

    for (const accessLevel of ['readonly', 'workspace'] as const) {
      const opts = { workspaceRoot: root, accessLevel }
      expect(assertPathAllowed(ordinary, opts)).toBe(ordinary)
      expect(isMediaPathAllowed(ordinary, root, accessLevel)).toBe(true)
      // The fallback is configuration-only: an actual inaccessible target
      // must still fail strict resolution, not become a lexical allowance.
      expect(() => assertPathAllowed(hiddenDir, opts)).toThrow(/permission denied/)
      expect(() => assertPathAllowed(hiddenFile, opts, true)).toThrow(/permission denied/)
    }
    expect(isHiddenHostPath(hiddenDir)).toBe(true)
    expect(isHiddenHostPath(path.join(hiddenDir, 'key'))).toBe(true)
    expect(isHiddenHostPath(hiddenFile)).toBe(true)
    const calls = [vi.mocked(lstatSync).mock.calls.length, vi.mocked(realpathSync).mock.calls.length]
    expect(isHiddenHostPath(ordinary)).toBe(false)
    expect(isHiddenHostPath(`${hiddenDir}-other/key`)).toBe(false)
    expect([vi.mocked(lstatSync).mock.calls.length, vi.mocked(realpathSync).mock.calls.length]).toEqual(calls)
  })

  it('keeps missing hidden entries masked without affecting ordinary reads or media', () => {
    const hiddenDir = path.join(root, 'not-created', 'private')
    const hiddenFile = path.join(root, 'not-created', 'credentials')
    setSandboxHiddenPaths([...DEFAULT_HIDDEN_DIRS, hiddenDir], [...DEFAULT_HIDDEN_FILES, hiddenFile])
    const opts = { workspaceRoot: root, accessLevel: 'workspace' as const }
    expect(assertPathAllowed(ordinary, opts)).toBe(ordinary)
    expect(isMediaPathAllowed(ordinary, root, 'readonly')).toBe(true)
    for (const p of [hiddenDir, path.join(hiddenDir, 'key'), hiddenFile]) {
      expect(isHiddenHostPath(p)).toBe(true)
      expect(() => assertPathAllowed(p, opts)).toThrow(/Access denied/)
      expect(() => assertPathAllowed(p, opts, true)).toThrow(/Access denied/)
    }
  })
})

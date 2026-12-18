import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMediaPathAllowed, sendMediaOrReport } from '../src/channels/shared/media.js'
import { setSandboxHiddenPaths, DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES } from '../src/tools/sandbox.js'

let root: string
let ws: string
let tmp: string
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-media-policy-')))
  ws = path.join(root, 'workspace')
  tmp = path.join(root, 'tmp')
  fs.mkdirSync(ws)
  fs.mkdirSync(tmp)
  vi.spyOn(os, 'tmpdir').mockReturnValue(tmp)
})
afterEach(() => {
  vi.restoreAllMocks()
  setSandboxHiddenPaths(DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES)
  fs.rmSync(root, { recursive: true, force: true })
})

function file(p: string): string {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, 'fixture')
  return p
}

describe('outbound media path policy', () => {
  it.each(['readonly', 'workspace', 'observer'] as const)('refuses outside and hidden targets without widening ordinary read access (%s)', async (level) => {
    const outside = file(path.join(root, 'other.png'))
    const host = file(path.join(tmp, 'host-private/key.png'))
    setSandboxHiddenPaths([...DEFAULT_HIDDEN_DIRS, path.dirname(host)], DEFAULT_HIDDEN_FILES)
    const paths = [outside, host]
    for (const rel of ['.halo/sessions/private.png', '.halo/logs/server.log', '.halo/evo/run.json', '.halo/halo.db', '.halo/a2a.db-wal', '.halo/runs.db-shm']) {
      paths.push(file(path.join(ws, rel)))
    }
    for (const [index, target] of [...paths].entries()) {
      const link = path.join(ws, `alias-${index}.png`)
      fs.symlinkSync(target, link)
      paths.push(link)
    }
    const send = vi.fn(async () => {})
    const reply = vi.fn(async () => {})
    for (const p of paths) {
      expect(isMediaPathAllowed(p, ws, level)).toBe(false)
      await sendMediaOrReport({ filePath: p, account: { workspacePath: ws, accessLevel: level }, logTag: 'Test', send, reply })
      expect(isMediaPathAllowed(p, ws, 'full')).toBe(true)
    }
    expect(send).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledTimes(paths.length)
  })

  it('allows ordinary workspace/temp artifacts and canonical workspace/temp directory aliases', () => {
    const target = file(path.join(ws, 'image.png'))
    const link = path.join(ws, 'friendly.png')
    fs.symlinkSync(target, link)
    const workspaceAlias = path.join(root, 'workspace-alias')
    const tempAlias = path.join(root, 'temp-alias')
    fs.symlinkSync(ws, workspaceAlias)
    fs.symlinkSync(tmp, tempAlias)
    vi.mocked(os.tmpdir).mockReturnValue(tempAlias)
    expect(isMediaPathAllowed(link, workspaceAlias, 'readonly')).toBe(false) // lexical containment remains required
    expect(isMediaPathAllowed(path.join(workspaceAlias, 'friendly.png'), workspaceAlias, 'readonly')).toBe(true)
    file(path.join(tmp, 'shot.png'))
    expect(isMediaPathAllowed(path.join(tempAlias, 'shot.png'), ws, 'readonly')).toBe(true)
    expect(isMediaPathAllowed(file(path.join(ws, '.halo/INSTRUCTIONS.md')), ws, 'readonly')).toBe(true)
    // A missing temp directory must not prevent ordinary workspace uploads.
    vi.mocked(os.tmpdir).mockReturnValue(path.join(root, 'missing-temp'))
    expect(isMediaPathAllowed(target, ws, 'readonly')).toBe(true)
  })

  it('fails closed for missing files, dangling links and cycles', () => {
    const missing = path.join(ws, 'missing.png')
    const dangling = path.join(ws, 'dangling.png')
    fs.symlinkSync(missing, dangling)
    const cycle = path.join(ws, 'cycle.png')
    fs.symlinkSync(cycle, cycle)
    for (const p of [missing, dangling, cycle]) expect(isMediaPathAllowed(p, ws, 'readonly')).toBe(false)
  })
})

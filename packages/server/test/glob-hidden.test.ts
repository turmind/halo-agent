import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceTools } from '../src/tools/workspace-tools.js'
import { setSandboxHiddenPaths, DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES } from '../src/tools/sandbox.js'

let ws: string
beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'halo-glob-hidden-')) })
afterEach(() => {
  vi.restoreAllMocks()
  setSandboxHiddenPaths(DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES)
  rmSync(ws, { recursive: true, force: true })
})

async function glob(root: string, level: 'workspace' | 'readonly' | 'full', start?: string): Promise<string> {
  return await createWorkspaceTools(root, level).find((t) => t.name === 'glob')!.callback({ pattern: '**/*', path: start }) as string
}

function file(p: string): void {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, 'fixture')
}

describe('glob hidden path policy', () => {
  it.each(['readonly', 'workspace'] as const)('prunes default host hidden directories before reading them (%s)', async (level) => {
    const home = homedir() // isolated by setup-home.ts
    const hidden = ['.ssh/key', '.aws/credentials', '.halo/secrets/settings.yaml', '.halo/global/internal-sessions/private.json']
    for (const rel of [...hidden, '.git-credentials', '.halo/global/cron.db', 'ordinary.txt']) file(join(home, rel))
    const reads = vi.spyOn(fs, 'readdir')
    const out = await glob(home, level)
    expect(out).toContain('ordinary.txt')
    for (const rel of [...hidden, '.git-credentials', '.halo/global/cron.db']) expect(out).not.toContain(rel)
    for (const rel of ['.ssh', '.aws', '.halo/secrets', '.halo/global/internal-sessions']) {
      expect(reads.mock.calls.some(([p]) => String(p) === join(home, rel))).toBe(false)
    }
  })

  it('uses configured hidden paths and workspace state even when starting from a directory alias', async () => {
    const secret = join(ws, 'private/key')
    const secretFile = join(ws, 'credentials')
    for (const p of [secret, secretFile, join(ws, '.halo/halo.db'), join(ws, '.halo/INSTRUCTIONS.md')]) file(p)
    setSandboxHiddenPaths([...DEFAULT_HIDDEN_DIRS, join(ws, 'private')], [...DEFAULT_HIDDEN_FILES, secretFile])
    const alias = join(ws, 'alias')
    symlinkSync(ws, alias)
    const out = await glob(ws, 'readonly', alias)
    expect(out).toContain('alias/.halo/INSTRUCTIONS.md')
    expect(out).not.toContain('private')
    expect(out).not.toContain('credentials')
    expect(out).not.toContain('halo.db')
    const full = await glob(ws, 'full')
    expect(full).toContain('private/key')
    expect(full).toContain('credentials')
    expect(full).toContain('.halo/halo.db')
  })

  it('keeps ordinary host paths readable outside the workspace', async () => {
    file(join(homedir(), 'ordinary.txt'))
    expect(await glob(ws, 'readonly', homedir())).toContain('ordinary.txt')
  })
})

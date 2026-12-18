import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Force the in-process file-tool branch even on hosts with working bwrap.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error) => void) => {
    cb(Object.assign(new Error('not installed'), { code: 'ENOENT' }))
  } }
})
import { sandboxWriteFile } from '../src/tools/sandbox.js'

let root: string
let ws: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-in-process-write-'))
  ws = path.join(root, 'workspace')
  fs.mkdirSync(ws)
})
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe('in-process dangling-link writes', () => {
  it.each(['leaf', 'ancestor'])('does not create an outside target through a dangling %s', async (kind) => {
    const target = path.join(root, 'not-created')
    const link = path.join(ws, 'link')
    fs.symlinkSync(target, link)
    await expect(sandboxWriteFile(kind === 'leaf' ? link : path.join(link, 'child.txt'), 'content', {
      workspaceRoot: ws, accessLevel: 'workspace',
    })).rejects.toThrow(/outside the allowed sandbox/)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('still creates a permitted target through an inside dangling link', async () => {
    const link = path.join(ws, 'link')
    fs.symlinkSync('new/file.txt', link)
    await sandboxWriteFile(link, 'content', { workspaceRoot: ws, accessLevel: 'workspace' })
    expect(fs.readFileSync(path.join(ws, 'new/file.txt'), 'utf8')).toBe('content')
  })

  it('full retains unrestricted dangling-link writes', async () => {
    const target = path.join(root, 'outside.txt')
    const link = path.join(ws, 'link')
    fs.symlinkSync(target, link)
    await sandboxWriteFile(link, 'content', { workspaceRoot: ws, accessLevel: 'full' })
    expect(fs.readFileSync(target, 'utf8')).toBe('content')
  })
})

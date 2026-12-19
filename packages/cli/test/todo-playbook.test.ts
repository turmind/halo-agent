import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * `halo todo` / `halo playbook`: plain file commands, no server. Runs
 * src/index.ts in a child process (temp HOME, no setup — both skip the setup
 * gate) against a temp workspace; the file format itself is pinned by the
 * server's todo-store / playbook-store tests.
 */

const CLI_ROOT = path.resolve(import.meta.dirname, '..')
let home: string
let ws: string

function runHalo(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const base = { ...process.env, HOME: home, USERPROFILE: home }
    delete base.HALO_WORKSPACE
    delete base.HALO_SESSION_ID
    execFile(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args],
      { cwd: CLI_ROOT, timeout: 20_000, env: { ...base, ...env } },
      (err, stdout, stderr) => resolve({ code: err ? Number((err as { code?: unknown }).code ?? 1) : 0, stdout, stderr }))
  })
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-cli-todo-home-'))
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-cli-todo-ws-'))
  fs.mkdirSync(path.join(ws, '.halo'))
})
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(ws, { recursive: true, force: true })
})

describe('halo todo', () => {
  it('add / list / update / done through env; a sub-session files into its root', async () => {
    const env = { HALO_WORKSPACE: ws, HALO_SESSION_ID: 'root1>sub' }
    const add = await runHalo(['todo', 'add', '--when', 'after the release', '--title', 'clean up', '--note', 'old logs'], env)
    expect(add).toMatchObject({ code: 0, stdout: 'Added #1: clean up\n' })
    expect(fs.existsSync(path.join(ws, '.halo', 'todo', 'root1', '1.yaml'))).toBe(true)

    const list = await runHalo(['todo', 'list', '-w', ws, '-s', 'root1'])
    expect(list.code).toBe(0)
    expect(list.stdout).toContain('#1 clean up\n   when: after the release\n')
    expect(list.stdout).toContain('note: old logs')
    expect(list.stdout).toContain('by root1>sub')

    expect((await runHalo(['todo', 'update', '1', '--note', ''], env)).code).toBe(0)
    expect((await runHalo(['todo', 'list'], env)).stdout).not.toContain('note:')
    expect((await runHalo(['todo', 'done', '1'], env)).stdout).toBe('Done #1 (removed)\n')
    expect((await runHalo(['todo', 'list'], env)).stdout).toBe('No todos.\n')
  }, 60_000)

  it('errors: one line on stderr, exit 1', async () => {
    const env = { HALO_WORKSPACE: ws, HALO_SESSION_ID: 'root2' }
    for (const [args, msg, e] of [
      [['todo', 'list'], /no workspace/, {}],
      [['todo', 'list', '-w', ws], /no session/, {}],
      [['todo', 'add', '--title', 'x'], /add needs --when/, env],
      [['todo', 'done', '7'], /no todo #7/, env],
      [['todo', 'frob'], /usage: halo todo/, env],
      [['todo', 'list', '-w', home, '-s', 'x'], /not a halo workspace/, {}],
      [['playbook', 'list', '-w', home], /not a halo workspace/, {}],
      [['todo', 'add', '--when', 'w', '--title', 't', '--due', '2026-12-20T09:00'], /with its offset/, env],
    ] as const) {
      const r = await runHalo([...args], e)
      expect(r.code).toBe(1)
      expect(r.stderr).toMatch(msg)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
    }
  }, 60_000)
})

describe('halo playbook', () => {
  it('add needs --when to create; show prints plain text for halo notify', async () => {
    const env = { HALO_WORKSPACE: ws }
    const noWhen = await runHalo(['playbook', 'add', 'release', 'check disk'], env)
    expect(noWhen.code).toBe(1)
    expect(noWhen.stderr).toMatch(/needs --when/)

    expect((await runHalo(['playbook', 'add', 'release', 'check disk', '--when', 'before a release'], env)).code).toBe(0)
    expect((await runHalo(['playbook', 'add', 'release', 'tail the log'], env)).code).toBe(0)
    expect((await runHalo(['playbook', 'update', 'release', '2', 'tail the service log'], env)).code).toBe(0)
    const show = await runHalo(['playbook', 'show', 'release'], env)
    expect(show.stdout).toBe('Playbook: release\nWhen: before a release\n1. check disk\n2. tail the service log\n')
    expect((await runHalo(['playbook', 'list'], env)).stdout).toContain('release')
    expect((await runHalo(['playbook', 'remove', 'release', '1'], env)).code).toBe(0)
    expect((await runHalo(['playbook', 'show', 'release'], env)).stdout).toContain('1. tail the service log')
  }, 60_000)

  it('past the size threshold add warns on stderr and still writes', async () => {
    const env = { HALO_WORKSPACE: ws }
    const r = await runHalo(['playbook', 'add', 'big', 'x'.repeat(7000), '--when', 'w'], env)
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/6144/)
    expect(fs.existsSync(path.join(ws, '.halo', 'playbooks', 'big.yaml'))).toBe(true)
  }, 60_000)
})

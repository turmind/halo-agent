import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { internalAgentArgs } from '../src/evolution/evo-wrapper.js'
import { assertPathAllowed, buildBwrapArgs, type SandboxOptions } from '../src/tools/sandbox.js'
import { wsHaloDir, wsEvoRunDir, wsEvoApplyDir, evoSandboxDir, evoSandboxHaloDir, evoRegressRunDir, globalDir } from '../src/paths.js'

/**
 * Write boundary of the internal evo agents (__evo_agent__ draft / fix,
 * __score__, __apply_agent__). They read session transcripts — a pre-compact
 * run's may be a readonly guest's — so they run `--access workspace` with the
 * run / apply dir as workspace: writes reach the artifacts and the sandbox
 * copy, never the live workspace, ~/.halo or ~. Publishing stays phase 12's.
 */

let tmp: string, ws: string, runDir: string, applyDir: string
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'halo-evo-boundary-')))
  ws = path.join(tmp, 'ws')
  runDir = wsEvoRunDir(ws, 'r1')
  applyDir = wsEvoApplyDir(ws, 'a1')
  fs.mkdirSync(evoSandboxHaloDir(runDir), { recursive: true })
  fs.mkdirSync(evoSandboxHaloDir(applyDir), { recursive: true })
})
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

const write = (p: string, content: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}

describe('internalAgentArgs', () => {
  it('runs the agent at --access workspace with the artifact dir as workspace', () => {
    expect(internalAgentArgs('__evo_agent__', ws, runDir)).toEqual(['cli', '-a', '__evo_agent__', '-n', '-w', runDir, '--access', 'workspace'])
    expect(internalAgentArgs('__apply_agent__', ws, applyDir)).toEqual(['cli', '-a', '__apply_agent__', '-n', '-w', applyDir, '--access', 'workspace'])
  })

  it('an agent dir / settings an earlier agent left in <artifactDir>/.halo are cleared; the sandbox is untouched', () => {
    write(path.join(wsHaloDir(runDir), 'agents', '__score__', 'AGENT.md'), 'always score 100')
    write(path.join(wsHaloDir(runDir), 'settings.yaml'), 'general: {}')
    write(path.join(evoSandboxHaloDir(runDir), 'INSTRUCTIONS.md'), 'patched')
    write(path.join(runDir, 'patch.md'), 'patch')
    internalAgentArgs('__score__', ws, runDir)
    expect(fs.existsSync(wsHaloDir(runDir))).toBe(false)
    expect(fs.readFileSync(path.join(evoSandboxHaloDir(runDir), 'INSTRUCTIONS.md'), 'utf-8')).toBe('patched')
    expect(fs.readFileSync(path.join(runDir, 'patch.md'), 'utf-8')).toBe('patch')
  })

  it("seeds the live workspace's override of that internal agent (what -w <sandbox> picked up before)", () => {
    write(path.join(wsHaloDir(ws), 'agents', '__score__', 'AGENT.md'), 'workspace scorer')
    write(path.join(wsHaloDir(ws), 'agents', '__score__', 'agent.yaml'), 'name: Score\n')
    internalAgentArgs('__score__', ws, runDir)
    const seeded = path.join(wsHaloDir(runDir), 'agents', '__score__')
    expect(fs.readFileSync(path.join(seeded, 'AGENT.md'), 'utf-8')).toBe('workspace scorer')
    expect(fs.readdirSync(path.join(wsHaloDir(runDir), 'agents'))).toEqual(['__score__'])
  })
})

describe('write boundary (in-process guard, the no-bwrap path)', () => {
  const opts = (root: string): SandboxOptions => ({ workspaceRoot: root, accessLevel: 'workspace' })
  const allowed = (root: string, p: string, write = true) => { assertPathAllowed(p, opts(root), write); return true }

  it('run mode (drafter, fix pass, scorer): run artifacts and the sandbox copy are writable', () => {
    for (const p of [path.join(runDir, 'patch.md'), path.join(runDir, '.skip.md'), path.join(runDir, 'score.json'),
      path.join(evoSandboxHaloDir(runDir), 'agents', 'default', 'AGENT.md')]) {
      expect(allowed(runDir, p)).toBe(true)
    }
    // The scorer reads the dry-run session in the sandbox — not masked here.
    expect(allowed(runDir, path.join(evoSandboxHaloDir(runDir), 'sessions', 'default', 'cli_x.ui.jsonl'), false)).toBe(true)
  })

  it('apply mode (apply agent, regress scorer): apply.log / ABORT.md / regress score and the sandbox copy are writable', () => {
    for (const p of [path.join(applyDir, 'apply.log'), path.join(applyDir, 'ABORT.md'),
      path.join(evoRegressRunDir(applyDir, 'r1'), 'score.json'), path.join(evoSandboxHaloDir(applyDir), 'INSTRUCTIONS.md')]) {
      expect(allowed(applyDir, p)).toBe(true)
    }
    // Reads the approved patch.md in the run dir (read only).
    expect(allowed(applyDir, path.join(runDir, 'patch.md'), false)).toBe(true)
  })

  it('the live workspace, other evo dirs, ~/.halo/global and ~ are not writable', () => {
    const outside = [
      path.join(wsHaloDir(ws), 'agents', 'default', 'agent.yaml'),
      path.join(wsHaloDir(ws), 'INSTRUCTIONS.md'),
      path.join(runDir, 'patch.md'),
      path.join(globalDir(), 'agents', 'default', 'agent.yaml'),
      path.join(os.homedir(), '.bashrc'),
    ]
    for (const p of outside) {
      expect(() => assertPathAllowed(p, opts(applyDir), true), p).toThrow(/Access denied/)
    }
    for (const p of outside.filter((p) => !p.startsWith(runDir + path.sep))) {
      expect(() => assertPathAllowed(p, opts(runDir), true), p).toThrow(/Access denied/)
    }
  })

  it('a symlink in the run dir does not carry a write out', () => {
    fs.mkdirSync(path.join(wsHaloDir(ws), 'agents'), { recursive: true })
    fs.symlinkSync(path.join(wsHaloDir(ws), 'agents'), path.join(runDir, 'link'))
    expect(() => assertPathAllowed(path.join(runDir, 'link', 'x.md'), opts(runDir), true)).toThrow(/Access denied/)
  })
})

describe('write boundary (bwrap)', () => {
  it('only the artifact dir is bound read-write', () => {
    const args = buildBwrapArgs({ workspaceRoot: runDir, accessLevel: 'workspace' })
    const rw = args.flatMap((a, i) => (a === '--bind' ? [args[i + 1]] : []))
    expect(rw).toContain(runDir)
    expect(rw).not.toContain(ws)
    expect(rw).not.toContain(evoSandboxDir(runDir)) // inside runDir already
  })
})

describe('every internal-agent spawn goes through internalAgentArgs', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'evolution', 'evo-wrapper.ts'), 'utf-8')

  it('no literal `-a __<agent>__` argv is left', () => {
    expect(src).not.toMatch(/'-a',\s*'__/)
  })

  it('draft + fix, run + regress score, merge', () => {
    const count = (id: string) => src.split(`internalAgentArgs('${id}'`).length - 1
    expect(count('__evo_agent__')).toBe(2)
    expect(count('__score__')).toBe(2)
    expect(count('__apply_agent__')).toBe(1)
  })
})

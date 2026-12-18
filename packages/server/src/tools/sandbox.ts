/**
 * OS-level sandbox for tool execution (workspace write isolation).
 * Linux: bubblewrap (bwrap) — filesystem + env isolation.
 * macOS: Seatbelt (`sandbox-exec -p <profile>`) for shell_exec; file tools
 *   run in-process behind assertPathAllowed.
 * Windows: every level is promoted to full (normalizeOptsForPlatform), except
 *   in a STRICT_ACCESS_ENV process (file tools path-checked, no shell_exec).
 */
import { exec, execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { homedir } from 'node:os'
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { NOTIFY_SHELL_ENV, type ExtensionBackendIsolation } from '@turmind/halo-core/protocol'
import { cleanChildEnv, outboundProxyEnv } from '../child-env.js'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)

const HOME = homedir()
const HALO_HOME = path.join(HOME, '.halo')

/**
 * Decode Windows console output bytes. cmd built-ins (echo) honor `chcp 65001`
 * and emit UTF-8, but native Win32 console tools (ipconfig, systeminfo, …)
 * ignore it and emit the system OEM code page (CP936/GBK on zh-CN). We can't
 * know per-command which it'll be, so decode strictly as UTF-8 and fall back
 * to GBK when the bytes aren't valid UTF-8 — GBK's double-byte sequences are
 * almost always invalid UTF-8, so the fallback fires reliably for ipconfig
 * while genuine UTF-8 output passes through untouched. GBK decoder is provided
 * by the runtime's ICU; if absent, best-effort UTF-8.
 */
function decodeWinOutput(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
}

/** Run `inner` under bwrap with the `prefix` options. execFile quotes the
 *  whole argv (mounts, `--setenv` values — the proxy credential among them)
 *  in an exit failure's message, in `cmd` on every error and in a spawn
 *  error's `spawnargs`; all three are rebuilt from `inner` alone, so nothing
 *  from the prefix reaches a tool result or log. */
async function bwrapExec(prefix: string[], inner: string[], opts?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string }> {
  try {
    const r = await execFileAsync('bwrap', [...prefix, '--', ...inner], opts)
    return { stdout: String(r.stdout), stderr: String(r.stderr) }
  } catch (err: unknown) {
    const e = err as Error & { stdout?: string; stderr?: string; code?: number | string; cmd?: string; spawnargs?: string[] }
    const shown = inner.join(' ')
    // execFile's exit failure is exactly `Command failed: <cmd>\n<stderr>`;
    // its other errors (abort, spawn, maxBuffer) carry no argv.
    if (e.message.startsWith('Command failed: ')) e.message = `Command failed: ${shown}\n${e.stderr ?? ''}`
    if (e.cmd !== undefined) e.cmd = shown
    if (e.spawnargs !== undefined) e.spawnargs = inner
    throw e
  }
}

/**
 * Run a command via `spawn(command, { shell: true, detached: true })` so it
 * becomes a process-GROUP leader, then kill the WHOLE group on abort/timeout.
 *
 * Why not `execAsync(command, { signal })`: exec wraps the command in
 * `/bin/sh -c "<command>"` and, on abort, only SIGTERMs that `sh`. For a
 * compound command (`sleep 60 && …`) sh has already forked the real worker
 * (`sleep`), which does NOT receive the signal — it reparents to init and runs
 * to completion as an orphan. The agent turn unwinds (the promise rejects), but
 * the mid-flight command keeps running. `interrupt_session`'s hard-abort then
 * looks like it "didn't really interrupt". detached:true puts the command in
 * its own group (pgid === child.pid); `process.kill(-pid, …)` signals every
 * member, so the worker dies with the shell.
 *
 * Contract mirrors promisify(exec): resolve `{ stdout, stderr }` on exit 0;
 * reject with an Error carrying `.message`/`.stdout`/`.stderr`/`.code` otherwise.
 *
 * KILL ESCALATION (two-layer, both required): a plain SIGTERM to the group is
 * not enough. A command that does `setsid` (or otherwise leaves the group) or
 * ignores SIGTERM keeps the wrapping `sh` blocked in wait(), so `close` never
 * fires and the Promise hangs forever — the 80-minute-stuck-shell_exec bug.
 *   1. After SIGTERM, a short grace timer escalates to SIGKILL on the group.
 *   2. If `close` STILL hasn't fired a moment later (the worker escaped the
 *      group via setsid, so neither signal reached it), force-settle the
 *      Promise anyway so the agent loop unwinds instead of blocking forever.
 *      The escaped grandchild is unreachable from here; reaping it is the OS's
 *      job. We must not let it pin the turn.
 */
const KILL_GRACE_MS = 2000

function spawnGroupExec(
  command: string,
  opts: { cwd: string; timeout?: number; maxBuffer?: number; signal?: AbortSignal; argv?: string[]; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // `argv` (Seatbelt path) spawns a program directly with an explicit env;
    // otherwise `command` runs through the shell. `command` is also the
    // display string in the failure message either way.
    // Full-level path (no bwrap, which --clearenv's): still drop the server's
    // own auth secrets — a shell command never needs to mint admin cookies.
    const child = opts.argv
      ? spawn(opts.argv[0], opts.argv.slice(1), { detached: true, cwd: opts.cwd, env: opts.env ?? cleanChildEnv() })
      : spawn(command, { shell: true, detached: true, cwd: opts.cwd, env: opts.env ?? cleanChildEnv() })
    let stdout = ''
    let stderr = ''
    let killReason: 'timeout' | 'abort' | null = null
    let settled = false
    const maxBuffer = opts.maxBuffer ?? 1024 * 1024

    // Negative pid → signal the whole process group. Guarded: the group is gone
    // once the child exits, so a late kill throws ESRCH which we swallow.
    const killGroup = (sig: NodeJS.Signals): void => {
      try { if (child.pid) process.kill(-child.pid, sig) } catch { /* already dead */ }
    }

    // SIGTERM now; if the group is still alive after the grace window, SIGKILL
    // it and force-settle (in case `close` can't fire — see header comment).
    let escalation: NodeJS.Timeout | null = null
    const escalateKill = (reason: 'timeout' | 'abort'): void => {
      killReason = reason
      killGroup('SIGTERM')
      if (escalation) return
      escalation = setTimeout(() => {
        killGroup('SIGKILL')
        // Give the kernel a tick to deliver SIGKILL and fire `close`; if it
        // doesn't (escaped group), settle ourselves so the turn never hangs.
        setTimeout(() => settleKill(reason), 200)
      }, KILL_GRACE_MS)
    }

    const timer = opts.timeout
      ? setTimeout(() => escalateKill('timeout'), opts.timeout)
      : null
    const onAbort = (): void => escalateKill('abort')
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      if (escalation) clearTimeout(escalation)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    // Force-reject when the process escaped the group and `close` will never
    // fire. Shapes the rejection exactly like the normal close-path kill case.
    const settleKill = (reason: 'timeout' | 'abort'): void => {
      settle(() => {
        if (reason === 'abort') {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', stdout, stderr, code: null }))
        } else {
          reject(Object.assign(new Error(`Command timed out after ${opts.timeout}ms`), { stdout, stderr, killed: true, signal: 'SIGKILL' }))
        }
      })
    }

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf-8')
      if (stdout.length > maxBuffer) { stdout = stdout.slice(0, maxBuffer); escalateKill('timeout') }
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf-8')
      if (stderr.length > maxBuffer) { stderr = stderr.slice(0, maxBuffer); escalateKill('timeout') }
    })

    child.on('error', (err) => {
      settle(() => reject(Object.assign(err, { stdout, stderr })))
    })
    child.on('close', (code, signal) => {
      settle(() => {
        if (killReason === 'abort') {
          // Match execAsync's abort shape so callers detect cancellation.
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', stdout, stderr, code }))
        } else if (killReason === 'timeout') {
          reject(Object.assign(new Error(`Command timed out after ${opts.timeout}ms`), { stdout, stderr, killed: true, signal }))
        } else if (code === 0) {
          resolve({ stdout, stderr })
        } else {
          // `signal`: killed by a signal we didn't send (a server stop SIGTERMs
          // the whole cgroup) — execFile's errors carry it the same way.
          reject(Object.assign(new Error(`Command failed: ${command}`), { stdout, stderr, code, signal }))
        }
      })
    })
  })
}

export type AccessLevel = 'full' | 'workspace' | 'readonly'

export interface SandboxOptions {
  workspaceRoot: string
  accessLevel: AccessLevel
  timeout?: number
  maxBuffer?: number
  signal?: AbortSignal
}

interface SandboxResult {
  stdout: string
  stderr: string
}

/** `'1'` keeps workspace / readonly on Windows instead of promoting them to
 *  full: file tools stay path-checked in-process (assertPathAllowed) and
 *  shell_exec is refused (no OS sandbox). Set only by evo-wrapper on its
 *  internal-agent `halo cli` spawns (evolution/evo-wrapper.ts). */
export const STRICT_ACCESS_ENV = 'HALO_STRICT_ACCESS'

/**
 * Windows has no bwrap and (for now) no equivalent OS-level sandbox we
 * support. Promote every call to `accessLevel: 'full'` so shell_exec /
 * file ops still work — security on Windows falls back to app-level
 * validation only. mac/linux paths are unchanged. A process started with
 * STRICT_ACCESS_ENV keeps its level.
 */
function normalizeOptsForPlatform(opts: SandboxOptions): SandboxOptions {
  if (process.platform === 'win32' && opts.accessLevel !== 'full' && process.env[STRICT_ACCESS_ENV] !== '1') {
    return { ...opts, accessLevel: 'full' }
  }
  return opts
}

let _bwrapAvailable: boolean | null = null

/** Why bwrap can't back non-full sessions — set alongside a cached false. */
export type SandboxUnavailableReason =
  | { kind: 'not-installed' }
  | { kind: 'namespaces-blocked'; detail: string }
let _bwrapUnavailableReason: SandboxUnavailableReason | null = null

async function isBwrapAvailable(): Promise<boolean> {
  // No bwrap on Windows: a non-full call (STRICT_ACCESS_ENV) takes the
  // in-process file checks, and shell_exec the no-sandbox refusal.
  if (process.platform === 'win32') return false
  if (_bwrapAvailable !== null) return _bwrapAvailable
  try {
    // A real sandboxed no-op, not just --version: bwrap can be installed yet
    // unable to create its namespaces — e.g. Ubuntu 24.04's
    // kernel.apparmor_restrict_unprivileged_userns=1 makes every actual run
    // die with "setting up uid map: Permission denied" while --version still
    // exits 0. Probe with the same kind of invocation the sandbox uses so
    // "available" means "actually works".
    await execFileAsync('bwrap', ['--ro-bind', '/', '/', '--die-with-parent', '--', '/bin/true'], { timeout: 5000 })
    _bwrapAvailable = true
    return true
  } catch (err) {
    const e = err as { code?: string | number; stderr?: string }
    // Definitive "can't sandbox" outcomes are cached as false:
    //   - ENOENT: not installed
    //   - non-zero exit with a namespace/permission error on stderr (AppArmor
    //     userns restriction, seccomp, locked-down container, …)
    // Transient spawn failures (EAGAIN under fork pressure, ENOMEM) stay
    // uncached (null) so the next call re-probes instead of freezing the
    // weaker app-level fallback in place silently.
    // No warning here: this runs in every `halo cli` / `tui` process, where a
    // full-access session never needs it — callers report via
    // sandboxUnavailableWarning() only where non-full shell_exec is at stake.
    const stderr = String(e.stderr ?? '')
    if (e.code === 'ENOENT') {
      _bwrapAvailable = false
      _bwrapUnavailableReason = { kind: 'not-installed' }
    } else if (/permission denied|capability|no permission|operation not permitted/i.test(stderr)) {
      _bwrapAvailable = false
      _bwrapUnavailableReason = { kind: 'namespaces-blocked', detail: stderr.trim().split('\n')[0] }
    }
    return false
  }
}

/** The cached reason bwrap is unusable, Linux only: Windows promotes every
 *  level to full, and macOS uses Seatbelt (its probe keeps its own warning),
 *  even though file tools there still probe bwrap and record ENOENT. */
export function getSandboxUnavailableReason(): SandboxUnavailableReason | null {
  return process.platform === 'linux' ? _bwrapUnavailableReason : null
}

/** Human-readable reason + fix for an unusable bwrap; null when none is known
 *  (sandbox works, not probed yet, non-Linux, transient probe failure). */
export function describeSandboxUnavailable(
  reason: SandboxUnavailableReason | null = getSandboxUnavailableReason(),
): { reason: string; fix: string } | null {
  if (!reason) return null
  if (reason.kind === 'not-installed') return { reason: 'bubblewrap not installed', fix: 'sudo apt install bubblewrap' }
  return {
    reason: `bwrap cannot create namespaces: ${reason.detail}`,
    fix: 'AppArmor (Ubuntu 23.10+/24.04) blocks unprivileged user namespaces — allow bwrap: https://github.com/turmind/halo-agent/blob/main/.halo/docs/dev/deploy.md#bubblewrap-on-ubuntu-2310-and-2404-apparmor',
  }
}

/** One-line startup warning (`[<tag>] OS sandbox unavailable (…) … Fix: …`),
 *  or null when there's nothing to fix. Callers print it once per process. */
export function sandboxUnavailableWarning(tag: string, reason?: SandboxUnavailableReason | null): string | null {
  const d = describeSandboxUnavailable(reason)
  return d && `[${tag}] OS sandbox unavailable (${d.reason}) — workspace/readonly sessions get no shell_exec. Fix: ${d.fix}`
}

/** How an extension backend runs here (extensions/backend.ts spawns it under
 *  bwrap only for 'bwrap'; the rest run with Halo's own file access). Shown
 *  in Settings → Extensions and the confirm prompt. Valid after initBwrapCheck(). */
export function backendIsolation(): ExtensionBackendIsolation {
  if (process.platform !== 'linux') return 'unsupported'
  if (_bwrapAvailable === true) return 'bwrap'
  return _bwrapUnavailableReason?.kind === 'namespaces-blocked' ? 'bwrap-unusable' : 'bwrap-missing'
}

export function isBwrapCached(): boolean {
  return _bwrapAvailable === true
}

// macOS Seatbelt. `sandbox-exec` is marked deprecated by Apple but still ships
// on every macOS release and is what other agent CLIs build on.
const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
let _seatbeltAvailable: boolean | null = null

async function isSeatbeltAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  if (_seatbeltAvailable !== null) return _seatbeltAvailable
  try {
    await execFileAsync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { timeout: 5000 })
    _seatbeltAvailable = true
  } catch (err) {
    console.warn(`[Sandbox] sandbox-exec probe failed (${String((err as Error).message).split('\n')[0]}) — non-full shell_exec unavailable`)
    _seatbeltAvailable = false
  }
  return _seatbeltAvailable
}

/** Which OS sandbox backs non-full shell_exec on this host, or null when none
 *  works (then non-full sessions lose shell_exec and the server treats the
 *  access-level selector as full-only). Valid after initBwrapCheck(). */
export function getSandboxBackend(): 'bwrap' | 'seatbelt' | null {
  if (_bwrapAvailable === true) return 'bwrap'
  if (_seatbeltAvailable === true) return 'seatbelt'
  return null
}

// Host git identity, read once at boot. The sandbox hides ~/.gitconfig, so
// without this `git commit` inside a workspace-level session dies with
// "Please tell me who you are". Only name/email are passed through — nothing
// else from the host git config.
let _gitIdentity: { name: string; email: string } = { name: '', email: '' }

async function loadGitIdentity(): Promise<void> {
  const read = async (key: string): Promise<string> => {
    try {
      return String((await execFileAsync('git', ['config', '--global', key], { timeout: 3000 })).stdout).trim()
    } catch {
      return ''
    }
  }
  const [name, email] = await Promise.all([read('user.name'), read('user.email')])
  _gitIdentity = { name, email }
}

function gitIdentityEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  if (_gitIdentity.name) { env.GIT_AUTHOR_NAME = _gitIdentity.name; env.GIT_COMMITTER_NAME = _gitIdentity.name }
  if (_gitIdentity.email) { env.GIT_AUTHOR_EMAIL = _gitIdentity.email; env.GIT_COMMITTER_EMAIL = _gitIdentity.email }
  return env
}

/** Probes the platform's sandbox backend and caches the host git identity.
 *  Name kept for existing callers (server index.ts, cli harness). */
export async function initBwrapCheck(): Promise<boolean> {
  await loadGitIdentity()
  if (process.platform === 'darwin') return isSeatbeltAvailable()
  return isBwrapAvailable()
}

// Hidden files are masked with a bind of this zero-byte file rather than
// /dev/null: reading a /dev/null bind fails with EACCES inside bwrap, and git
// treats an unreadable ~/.gitconfig as fatal. A real empty file reads as "".
const EMPTY_MASK_FILE = path.join(HALO_HOME, '.sandbox-empty')

function ensureEmptyMaskFile(): string {
  try {
    const st = lstatSync(EMPTY_MASK_FILE)
    if (st.isFile() && st.size === 0) return EMPTY_MASK_FILE
    rmSync(EMPTY_MASK_FILE, { recursive: true, force: true })
  } catch { /* missing — create below */ }
  mkdirSync(HALO_HOME, { recursive: true })
  writeFileSync(EMPTY_MASK_FILE, '')
  return EMPTY_MASK_FILE
}

// Built-in hidden lists — the single source. general.sandbox.hidden_dirs /
// hidden_files only ADD entries to these (config.ts merges them), so a default
// entry can never be un-hidden from settings.
export const DEFAULT_HIDDEN_DIRS = [
  '~/.halo/secrets',
  '~/.aws',
  '~/.ssh',
  '~/.gnupg',
  '~/.docker',
  '~/.config/gh',
  // Cross-workspace state under ~/.halo/global — internal-agent session
  // transcripts and server/cron logs would leak other workspaces' activity
  // to a workspace/readonly session (global/ is readable by design for
  // skills/agents/prompts, so the sensitive subtrees are hidden explicitly).
  '~/.halo/global/internal-sessions',
  '~/.halo/global/logs',
  '~/.halo/global/extension-data',
]
export const DEFAULT_HIDDEN_FILES = [
  '~/.npmrc',
  '~/.bash_history',
  '~/.gitconfig',
  // Halo's own git-credential store (git-credentials.ts writes tokens here
  // in plaintext) — must be hidden like ~/.aws & co.
  '~/.git-credentials',
  '~/.netrc',
  // Global evolution / cron databases (plus sqlite WAL/SHM sidecars) carry
  // cross-workspace prompts, run history and channel targets — hidden from
  // workspace/readonly sessions like the dirs above.
  '~/.halo/global/evo.db',
  '~/.halo/global/evo.db-wal',
  '~/.halo/global/evo.db-shm',
  '~/.halo/global/cron.db',
  '~/.halo/global/cron.db-wal',
  '~/.halo/global/cron.db-shm',
  '~/.halo/global/runs.db',
  '~/.halo/global/runs.db-wal',
  '~/.halo/global/runs.db-shm',
  // A2A tasks / push configs carry peers' webhook tokens.
  '~/.halo/global/a2a.db',
  '~/.halo/global/a2a.db-wal',
  '~/.halo/global/a2a.db-shm',
]

// Workspace-relative runtime state hidden from workspace/readonly sessions.
// `<ws>/.halo/sessions` holds every channel/user's transcripts on this
// workspace, halo.db carries the agent_sessions rows (+ WAL/SHM sidecars),
// logs/ is server output, and evo/ run dirs contain full source-session
// snapshots (source-snapshot.json / tool-flow.md dumped by enqueue) — all of
// it would leak other users' conversations to a low-privilege channel
// session. Code constants, not settings: this is a security boundary, and
// the entries are workspace-relative while the settings lists are absolute/~
// paths. Workspace knowledge (INSTRUCTIONS.md / INDEX.md / docs / memory /
// skills / agents / prompts / tmp / canvas / goal / settings.yaml) stays
// readable — agents need it to work.
const WORKSPACE_HIDDEN_DIRS = ['.halo/sessions', '.halo/logs', '.halo/evo']
// a2a.db sits here in AgentCore A2A mode (a2a/agentcore.ts) — push tokens, as in ~/.halo/global.
// So does that mode's run ledger (runs.db) — which sessions are mid-run.
const WORKSPACE_HIDDEN_FILES = ['.halo/halo.db', '.halo/halo.db-wal', '.halo/halo.db-shm', '.halo/a2a.db', '.halo/a2a.db-wal', '.halo/a2a.db-shm', '.halo/runs.db', '.halo/runs.db-wal', '.halo/runs.db-shm']

let _hiddenDirs: string[] = DEFAULT_HIDDEN_DIRS
let _hiddenFiles: string[] = DEFAULT_HIDDEN_FILES
/** Extra dirs bind-mounted read-write inside the sandbox. For external CLIs
 *  the agent legitimately drives that keep local state under $HOME (e.g.
 *  kiro-cli writes ~/.kiro + ~/.local/share/kiro-cli on session start — the
 *  read-only root made it exit silently). Empty by default; configured via
 *  general.sandbox.writable_dirs. */
let _writableDirs: string[] = []

function expandTilde(p: string): string {
  return p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p
}

export function setSandboxHiddenPaths(dirs: string[], files: string[], writableDirs: string[] = []): void {
  _hiddenDirs = dirs
  _hiddenFiles = files
  _writableDirs = writableDirs
  _resolvedLists = null
}

// Absolute forms of the configured lists — both the ~-expanded and the
// realpath'd spelling, so a match works whether the caller's path went through
// realpath (assertPathAllowed) or the OS reports resolved paths (Seatbelt;
// e.g. macOS /var → /private/var). Cached because assertPathAllowed runs per
// file during grep; rebuilt when setSandboxHiddenPaths swaps the lists.
let _resolvedLists: { hiddenDirs: string[]; hiddenFiles: string[]; writableDirs: string[] } | null = null

function resolvedLists(): { hiddenDirs: string[]; hiddenFiles: string[]; writableDirs: string[] } {
  if (_resolvedLists) return _resolvedLists
  const both = (raws: string[], literalOnError = false): string[] =>
    [...new Set(raws.flatMap((raw) => {
      const p = path.resolve(expandTilde(raw))
      try { return [p, realpathBounded(p)] } catch (err) {
        // An inaccessible hidden config entry must still be masked lexically,
        // not break every unrelated check. Targets and write grants stay strict.
        if (!literalOnError) throw err
        return [p]
      }
    }))]
  _resolvedLists = { hiddenDirs: both(_hiddenDirs, true), hiddenFiles: both(_hiddenFiles, true), writableDirs: both(_writableDirs) }
  return _resolvedLists
}

function comparablePath(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p
}

function isUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
}

/**
 * existsSync with one readdir per parent dir instead of one access() per path:
 * the mask lists are re-checked on every bwrap spawn (no caching — a sensitive
 * file created later must still be masked), ~37 metadata round trips per spawn
 * on NFS/EFS. Answers exactly as existsSync (follows symlinks): an unlisted
 * name doesn't exist, a symlink gets its own existsSync (dangling → false), a
 * listed non-symlink exists iff the parent is searchable (listing needs r,
 * lookup needs x — checked once, on the first such hit), a missing / non-dir
 * parent means nothing under it exists. Whatever a listing can't answer — a
 * non-normalized path, an unlistable parent, any other listing error — falls
 * back to existsSync. Use a fresh one per batch: listings are memoized for the
 * batch's lifetime.
 *
 * Assumes a case-sensitive filesystem: on a case-insensitive one (CIFS, vfat,
 * ext4 +F) a configured `~/Secrets` over an on-disk `~/secrets` hits for
 * existsSync but not for the name lookup. On a filesystem that returns no
 * d_type, Node lstats every entry during the listing, which can cost more
 * round trips than the per-path checks it replaces.
 */
function batchedExists(): (p: string) => boolean {
  type Listing = { names: Map<string, boolean>; searchable?: boolean } // name → isSymlink
  // null = nothing under the parent exists; 'stat' = per-path fallback
  const listings = new Map<string, Listing | null | 'stat'>()
  const list = (parent: string): Listing | null | 'stat' => {
    try {
      return { names: new Map(readdirSync(parent, { withFileTypes: true }).map((d) => [d.name, d.isSymbolicLink()] as const)) }
    } catch (err) {
      // Only the parent's own open (scandir) failing means "nothing under it".
      // With d_type DT_UNKNOWN Node lstats each entry, and an entry renamed
      // away in between (the lease's tmp + rename, an editor's temp file)
      // fails the whole listing with ENOENT from lstat — per-path, then.
      const { code, syscall } = err as NodeJS.ErrnoException
      return (code === 'ENOENT' || code === 'ENOTDIR') && syscall === 'scandir' ? null : 'stat'
    }
  }
  const searchable = (dir: string): boolean => {
    try { accessSync(dir, fsConstants.X_OK); return true } catch { return false }
  }
  return (p) => {
    const parent = path.dirname(p)
    if (p !== path.resolve(p) || parent === p) return existsSync(p)
    let listing = listings.get(parent)
    if (listing === undefined) listings.set(parent, listing = list(parent))
    if (listing === 'stat') return existsSync(p)
    const isSymlink = listing?.names.get(path.basename(p))
    if (listing == null || isSymlink === undefined) return false
    if (isSymlink) return existsSync(p)
    return listing.searchable ??= searchable(parent)
  }
}

/** Exported for tests (mount-order assertions) — like the build*ScriptArgs
 *  builders, bwrap can't run in CI, so the argv itself is the testable unit. */
export function buildBwrapArgs(opts: SandboxOptions): string[] {
  const args: string[] = []

  // Entire filesystem — read-only base
  args.push('--ro-bind', '/', '/')

  // /tmp — isolated tmpfs per invocation
  args.push('--tmpfs', '/tmp')

  // Hide sensitive directories with tmpfs overlays
  const dirExists = batchedExists()
  for (const raw of _hiddenDirs) {
    const dir = expandTilde(raw)
    if (dirExists(dir)) args.push('--tmpfs', dir)
  }
  // Hide sensitive files by binding an empty file over them (see EMPTY_MASK_FILE)
  const emptyFile = ensureEmptyMaskFile()
  // Fresh batch: ensureEmptyMaskFile may just have created ~/.halo entries.
  const fileExists = batchedExists()
  for (const raw of _hiddenFiles) {
    const file = expandTilde(raw)
    if (fileExists(file)) args.push('--ro-bind', emptyFile, file)
  }

  // Workspace — workspace level gets rw override; readonly stays ro from the root bind
  const writableDirs: string[] = []
  if (opts.accessLevel !== 'readonly') {
    writableDirs.push(opts.workspaceRoot)
    args.push('--bind', opts.workspaceRoot, opts.workspaceRoot)
  }

  // User-configured rw dirs (external CLI state — see _writableDirs).
  // Not granted to readonly sessions: those shouldn't run state-writing CLIs.
  if (opts.accessLevel !== 'readonly') {
    for (const raw of _writableDirs) {
      const dir = expandTilde(raw)
      if (existsSync(dir)) {
        writableDirs.push(dir)
        args.push('--bind', dir, dir)
      }
    }
  }

  // A workspace can be HOME, or an extra writable mount can contain a hidden
  // path. Those later binds replace earlier masks: re-apply overlapping ones.
  const resolvedWritableDirs = writableDirs.map((dir) => realpathBounded(dir))
  const overlapsWritable = (p: string): boolean => {
    if (resolvedWritableDirs.length === 0) return false
    const resolved = realpathBounded(p)
    return resolvedWritableDirs.some((dir) => isUnder(resolved, dir) || isUnder(dir, resolved))
  }
  for (const raw of _hiddenDirs) {
    const dir = expandTilde(raw)
    if (dirExists(dir) && overlapsWritable(dir)) args.push('--tmpfs', dir)
  }
  for (const raw of _hiddenFiles) {
    const file = expandTilde(raw)
    if (fileExists(file) && overlapsWritable(file)) args.push('--ro-bind', emptyFile, file)
  }

  // Workspace-relative runtime state (sessions, db, logs, evo) — masked for
  // BOTH workspace and readonly levels, after all writable mounts.
  for (const rel of WORKSPACE_HIDDEN_DIRS) {
    const dir = path.join(opts.workspaceRoot, rel)
    if (fileExists(dir)) args.push('--tmpfs', dir)
  }
  for (const rel of WORKSPACE_HIDDEN_FILES) {
    const file = path.join(opts.workspaceRoot, rel)
    if (fileExists(file)) args.push('--ro-bind', emptyFile, file)
  }

  // A private user namespace removes capabilities relative to host processes:
  // ptrace-read checks deny /proc/<host-pid>/{root,environ,fd}. Unlike a PID
  // namespace this leaves nohup jobs alive when the foreground shell exits.
  args.push('--unshare-user', '--unshare-ipc')
  args.push('--proc', '/proc')
  args.push('--dev', '/dev')

  // Read-only binds still permit Unix socket connections. Hide host runtime
  // sockets after writable mounts; retain resolver files, not control buses.
  // Abstract sockets still share the network namespace; blocking those needs
  // connect mediation, not --unshare-net (which breaks SSH and halo notify).
  const runDirs = [...new Set(['/run', '/var/run', process.env.XDG_RUNTIME_DIR]
    .filter((dir): dir is string => !!dir && path.isAbsolute(dir) && existsSync(dir))
    .map((dir) => realpathSync(dir)))]
  for (const dir of runDirs) args.push('--tmpfs', dir)
  const resolv = realpathBounded('/etc/resolv.conf')
  if (existsSync(resolv) && runDirs.some((dir) => isUnder(resolv, dir))) {
    args.push('--ro-bind', resolv, resolv)
  }

  // Clean environment
  args.push('--clearenv')
  // Include ~/.local/bin — where user-level CLIs install (kiro-cli, pipx
  // tools). The agent outside the sandbox sees them; inside should match.
  args.push('--setenv', 'PATH', `${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`)
  args.push('--setenv', 'HOME', HOME)
  args.push('--setenv', 'TERM', 'xterm-256color')
  for (const [k, v] of Object.entries(gitIdentityEnv())) args.push('--setenv', k, v)

  args.push('--die-with-parent')

  return args
}

/** bwrap argv (before `--`) for an extension backend (extensions/backend.ts):
 * write isolation only. The whole filesystem read-only, a private /tmp
 * (TMPDIR points there), `writableDirs` bound read-write (its data dir, the
 * dir its socket lives in) and `cwd` — the extension directory — bound again
 * read-only in case it sits under /tmp. Reads, network and the env stay what
 * an unsandboxed backend gets: no hidden lists, no --clearenv (the server
 * already hands it cleanChildEnv()). Exported for tests, like buildBwrapArgs. */
export function buildBackendBwrapArgs(writableDirs: string[], cwd: string): string[] {
  const args = ['--ro-bind', '/', '/', '--tmpfs', '/tmp', '--ro-bind', cwd, cwd]
  for (const dir of writableDirs) args.push('--bind', dir, dir)
  args.push('--proc', '/proc', '--dev', '/dev', '--setenv', 'TMPDIR', '/tmp', '--chdir', cwd, '--die-with-parent')
  return args
}

/**
 * Resolve a path with symlinks followed, tolerating non-existent leaf
 * components. `path.resolve` is purely lexical — it does NOT follow symlinks,
 * so a symlink *inside* the workspace pointing outside (e.g. `ws/escape ->
 * /etc`) would pass a `startsWith(wsRoot)` check and let cat/readFile read out
 * of bounds. We instead `realpath` the longest existing ancestor (which
 * collapses any symlink in the path) and re-append the not-yet-existing tail
 * (the file being written). The returned path is what the caller should
 * actually operate on, so check-and-use agree.
 */
function realpathBounded(filePath: string, linksLeft = 40): string {
  let prefix = path.resolve(filePath)
  const tail: string[] = []
  // lstat sees dangling links; existsSync follows them and mistakes them for
  // missing leaves, allowing a later writeFile to create an unchecked target.
  while (true) {
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(prefix)
    } catch (err) {
      const parent = path.dirname(prefix)
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === prefix) throw err
      tail.unshift(path.basename(prefix))
      prefix = parent
      continue
    }
    if (stat.isSymbolicLink()) {
      if (linksLeft === 0) throw new Error(`Access denied: cannot resolve symlink "${filePath}"`)
      try { return path.join(realpathSync(prefix), ...tail) } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      const target = path.resolve(realpathSync(path.dirname(prefix)), readlinkSync(prefix))
      return path.join(realpathBounded(target, linksLeft - 1), ...tail)
    }
    // No lexical fallback: an unresolvable existing ancestor is not safe.
    return path.join(realpathSync(prefix), ...tail)
  }
}

/**
 * Validate `filePath` for an in-process file-tool call and return the
 * symlink-resolved absolute path the caller must use for the actual fs call.
 * Used wherever file tools don't run inside bwrap (macOS, Linux without bwrap).
 * Same rules as the OS sandbox:
 *   - read: anywhere except the hidden lists (global + workspace-relative)
 *   - write: workspace (minus hidden) and writable_dirs; readonly never writes
 * Resolving symlinks is what makes the check hold: a workspace symlink into a
 * hidden dir or out to a non-writable location is judged by its target. (A
 * narrow TOCTOU window remains — a component could be swapped for a symlink
 * between this check and the caller's syscall.)
 */
export function assertPathAllowed(filePath: string, opts: SandboxOptions, write = false): string {
  opts = normalizeOptsForPlatform(opts)
  // Windows normalizes to 'full' and returns here, except in a
  // STRICT_ACCESS_ENV process (the internal evo agents).
  if (opts.accessLevel === 'full') return path.resolve(filePath)

  const resolved = realpathBounded(filePath)
  const wsRoot = realpathBounded(opts.workspaceRoot)
  const inWorkspace = isUnder(resolved, wsRoot)

  if (isHiddenWorkspacePath(resolved, wsRoot) || isHiddenHostPath(resolved)) {
    throw new Error(`Access denied: "${filePath}" is outside the allowed sandbox paths`)
  }
  if (!write) return resolved
  if (opts.accessLevel === 'readonly') {
    throw new Error(`Access denied: readonly session cannot write to "${filePath}"`)
  }
  if (inWorkspace || resolvedLists().writableDirs.some((d) => isUnder(resolved, d))) return resolved
  throw new Error(`Access denied: "${filePath}" is outside the allowed sandbox paths`)
}

/** True when a path hits the configured (global) hidden lists — the in-process
 *  counterpart of the bwrap tmpfs / empty-file masks. Also gates the admin's
 *  absolute-path read routes (routes/files.ts /fs/raw · /fs/stat · /fs/browse). */
export function isHiddenHostPath(resolved: string): boolean {
  const { hiddenDirs, hiddenFiles } = resolvedLists()
  const compared = comparablePath(resolved)
  return hiddenFiles.some((f) => comparablePath(f) === compared) || hiddenDirs.some((d) => isUnder(compared, comparablePath(d)))
}

/**
 * Seatbelt (SBPL) profile for macOS shell_exec — same shape as the bwrap
 * mounts: everything readable, writes only to the workspace + writable_dirs
 * (+ temp dirs and /dev), hidden lists denied for read and write. SBPL gives
 * the later matching rule precedence, so the allow list re-opens writes the
 * blanket deny closed, and the final hidden deny overrides both. Paths are
 * realpath'd because Seatbelt matches resolved paths (/tmp is /private/tmp).
 * Exported for tests — sandbox-exec can't run in CI.
 */
export function buildSeatbeltProfile(opts: SandboxOptions): string {
  const q = (p: string): string => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const wsRoot = realpathBounded(opts.workspaceRoot)
  const lists = resolvedLists()

  const writable = ['/private/tmp', '/private/var/folders', '/dev']
  if (opts.accessLevel !== 'readonly') writable.unshift(wsRoot, ...lists.writableDirs)

  const hiddenDirs = [...lists.hiddenDirs, ...WORKSPACE_HIDDEN_DIRS.map((rel) => path.join(wsRoot, rel))]
  const hiddenFiles = [...lists.hiddenFiles, ...WORKSPACE_HIDDEN_FILES.map((rel) => path.join(wsRoot, rel))]

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${writable.map((p) => `(subpath ${q(p)})`).join(' ')})`,
    `(deny file-read* file-write* ${[
      ...hiddenDirs.map((p) => `(subpath ${q(p)})`),
      ...hiddenFiles.map((p) => `(literal ${q(p)})`),
    ].join(' ')})`,
  ].join('\n')
}

/** Minimal env for the Seatbelt child — the macOS counterpart of bwrap's
 *  --clearenv + --setenv. ~/.gitconfig and ~/.npmrc are denied by the
 *  profile; pointing git/npm at /dev/null keeps them from erroring on it.
 *  Exported for tests — sandbox-exec can't run in CI. */
export function seatbeltEnv(proxyEnv: Record<string, string> = outboundProxyEnv()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: `${HOME}/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME,
    TERM: 'xterm-256color',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NPM_CONFIG_USERCONFIG: '/dev/null',
    ...gitIdentityEnv(),
    // Not built from cleanChildEnv(), so the proxy vars are added here. The
    // profile has no network rules, loopback included.
    ...proxyEnv,
  }
  for (const k of ['TMPDIR', 'USER', 'LOGNAME', 'LANG', 'LC_ALL']) {
    if (process.env[k]) env[k] = process.env[k]
  }
  return env
}

/** True when a workspace-internal path hits the workspace-relative hidden
 *  set (WORKSPACE_HIDDEN_DIRS/FILES). Fallback-layer counterpart of the
 *  bwrap masks in buildBwrapArgs — without it, the blanket workspace-prefix
 *  allowance above would leak `.halo/sessions` transcripts / halo.db to
 *  workspace/readonly sessions on platforms without bwrap. `resolved` and
 *  `wsRoot` are both already realpath'd by the caller, so a symlink pointing
 *  into these paths lands here too. Exported for `GET /web/file`, which
 *  serves workspace files to token holders and must honor the same table. */
export function isHiddenWorkspacePath(resolved: string, wsRoot: string): boolean {
  const compared = comparablePath(resolved)
  for (const rel of WORKSPACE_HIDDEN_FILES) {
    if (compared === comparablePath(path.join(wsRoot, rel))) return true
  }
  return WORKSPACE_HIDDEN_DIRS.some((rel) => isUnder(compared, comparablePath(path.join(wsRoot, rel))))
}

// ── Injection-safe `bash -c` argv builders ──────────────────────────
//
// Every place that hands a caller-controlled PATH to a `bash -c` script passes
// it as a POSITIONAL argument ($1, $2…), never interpolated into the script
// text. A path expanded from a parameter is inert — bash does not re-scan it
// for `$(...)` / backtick command substitution — whereas the previous
// `JSON.stringify(path)` produced a *double-quoted* literal, inside which `$()`
// still executes. Centralised here so the three call sites can't drift and so
// the construction is unit-testable without a working bwrap.
//
// argv layout for `bash -c SCRIPT NAME ARG1 ARG2…`: NAME becomes $0, ARG1 → $1.
// We pass 'bash' as the $0 placeholder.

/** `cd <workspaceRoot> && <command>` — workspaceRoot is data ($1), command is
 *  an intentional shell snippet (the shell_exec contract). */
export function buildExecScriptArgs(workspaceRoot: string, command: string): string[] {
  // Keep a trailing `&` inside the command, not on the whole cd/shift AND
  // list: its async subshell would otherwise hold stdout/stderr pipes open.
  return ['bash', '-c', `cd "$1" && shift && {\n${command}\n}`, 'bash', workspaceRoot]
}

/** Write `content` to `filePath`. Path is data ($1); content is single-quote
 *  escaped (the one genuinely injection-safe inline form). */
export function buildWriteScriptArgs(filePath: string, content: string): string[] {
  const escaped = content.replace(/'/g, "'\\''")
  return ['bash', '-c', `mkdir -p "$(dirname "$1")" && printf '%s' '${escaped}' > "$1"`, 'bash', filePath]
}

/** `ls -1ap <dirPath>` — dirPath is data ($1). */
export function buildReaddirScriptArgs(dirPath: string): string[] {
  return ['bash', '-c', 'ls -1ap "$1"', 'bash', dirPath]
}

// ── rm accidental-deletion guard ─────────────────────────────────────
//
// Rejects `rm` / `rmdir` whose target is the filesystem root, $HOME, ~/.halo,
// the workspace root, any parent of those, or a system directory / its direct
// children. Runs at every access level (full included): the OS sandbox only
// limits where writes land, it doesn't stop a mistyped `rm -r` inside the
// writable area. A heuristic for mistakes, not a parser — command
// substitution, eval and scripts aren't followed.

const RM_SYSTEM_DIRS = [
  '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib32', '/lib64', '/libx32', '/media', '/mnt', '/opt',
  '/proc', '/run', '/sbin', '/snap', '/srv', '/sys', '/usr', '/var',
  '/Applications', '/Library', '/System', '/Users', '/Volumes', '/private',
]
// Protected themselves, but their children are ordinary scratch. (/root is
// here rather than above: in containers it's $HOME, whose children are
// normal deletes; $HOME itself is covered separately.)
const RM_EXACT_DIRS = ['/tmp', '/private/tmp', '/root']
// Words that can precede the real command in a simple command.
const RM_WRAPPERS = new Set(['sudo', 'command', 'env', 'xargs', 'nohup', 'time', 'exec', 'nice', 'if', 'then', 'else', 'elif', 'do', 'while', 'until'])

/** Split a command into simple commands (on unquoted ; & | newline) of
 *  quote-stripped words. Heredoc bodies are skipped — they're data (a script
 *  being written to a file), not commands run here. */
function shellSegments(command: string): string[][] {
  const segments: string[][] = []
  let words: string[] = []
  let cur = ''
  let inWord = false
  let quote: string | null = null
  const heredocs: Array<{ delim: string; dash: boolean }> = []
  const endWord = (): void => { if (inWord) words.push(cur); cur = ''; inWord = false }
  const endSegment = (): void => { endWord(); if (words.length) segments.push(words); words = [] }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i]
      else cur += c
      continue
    }
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const m = /^<<(-?)\s*(['"]?)([A-Za-z0-9_.-]+)\2/.exec(command.slice(i))
      if (m) { endWord(); heredocs.push({ delim: m[3], dash: m[1] === '-' }); i += m[0].length - 1; continue }
    }
    if (c === '\n' && heredocs.length) {
      endSegment()
      // Skip each pending body up to its delimiter line.
      let pos = i + 1
      for (const h of heredocs.splice(0)) {
        while (pos < command.length) {
          const eol = command.indexOf('\n', pos)
          const line = command.slice(pos, eol === -1 ? command.length : eol)
          pos = eol === -1 ? command.length : eol + 1
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) break
        }
      }
      i = pos - 1
      continue
    }
    if (c === '"' || c === "'") { quote = c; inWord = true }
    else if (c === '\\' && command[i + 1] === '\n') i++
    else if (c === '\\' && i + 1 < command.length) { cur += command[++i]; inWord = true }
    else if (c === ';' || c === '&' || c === '|' || c === '\n') endSegment()
    else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else { cur += c; inWord = true }
  }
  endSegment()
  return segments
}

/** `~` / $HOME / $PWD expanded; any other variable or substitution becomes
 *  empty — its value when unset, which is how `rm -rf "$DIR/"` goes wrong. */
function expandRmWord(word: string, cwd: string): string {
  // HOME / cwd go in last, through NUL markers and a function replacer: as-is,
  // never read as a `$&` replace pattern nor re-scanned by the unset pass (a
  // dir named `a$Xb`). NUL can't reach a shell, so a marker can't clash.
  return word
    .replace(/^~(?=\/|$)/, '\0H')
    .replace(/\$\{HOME\}|\$HOME\b/g, '\0H')
    .replace(/\$\{PWD\}|\$PWD\b|\$\(pwd\)|`pwd`/g, '\0P')
    .replace(/\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`|\$[A-Za-z_][A-Za-z0-9_]*|\$\d/g, '')
    .replace(/\0([HP])/g, (_m, k: string) => (k === 'H' ? escapeGlob(HOME) : cwd))
}

/** A runtime path's (HOME, the workspace root) glob chars as NUL escapes, so
 *  the everything-glob check only sees globs the command itself wrote —
 *  `/srv/proj [v2]` is a name, not a pattern. unescapeGlob restores them. */
function escapeGlob(p: string): string {
  return p.replace(/[*?[]/g, (c) => '\0' + '*?['.indexOf(c))
}

function unescapeGlob(p: string): string {
  return p.replace(/\0([012])/g, (_m, k: string) => '*?['[Number(k)])
}

/** Drop a subshell's closing `)` glued to the last word (`(rm -rf x)`),
 *  leaving balanced `$(...)` intact. */
function stripSubshellClose(word: string): string {
  let w = word
  while (w.endsWith(')') && (w.match(/\(/g)?.length ?? 0) < (w.match(/\)/g)?.length ?? 0)) w = w.slice(0, -1)
  return w
}

function rmProtectedReason(target: string, wsRoot: string): string | null {
  if (target === '/') return 'the filesystem root'
  if (isUnder(HOME, target)) return 'the home directory or a parent of it'
  if (isUnder(HALO_HOME, target)) return '~/.halo or a parent of it'
  if (isUnder(wsRoot, target)) return 'the workspace root or a parent of it'
  if (RM_EXACT_DIRS.includes(target)) return 'a system directory'
  for (const d of RM_SYSTEM_DIRS) {
    if (target === d || path.dirname(target) === d) return 'a system directory'
  }
  return null
}

/** Throws when an rm/rmdir in `command` targets a protected path (see above).
 *  Relative targets resolve against the workspace root (shell_exec's cwd),
 *  following any `cd` earlier in the same command line. */
export function assertRmSafe(command: string, workspaceRoot: string): void {
  const wsRoot = path.resolve(workspaceRoot)
  // Glob-escaped (escapeGlob); a `cd` keeps the globs its own argument wrote.
  let cwd = escapeGlob(wsRoot)
  for (const words of shellSegments(command)) {
    let i = 0
    let cmd = ''
    for (; i < words.length; i++) {
      cmd = words[i].replace(/^[({!]+/, '')
      if (!cmd || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) continue
      if (RM_WRAPPERS.has(path.basename(cmd))) {
        while (i + 1 < words.length && words[i + 1].startsWith('-')) i++
        continue
      }
      break
    }
    if (i >= words.length) continue

    if (cmd === 'cd') {
      const dest = words[i + 1]
      if (dest === undefined) cwd = escapeGlob(HOME)
      else if (dest !== '-') cwd = path.resolve(cwd, expandRmWord(stripSubshellClose(dest), cwd) || '.')
      continue
    }
    const base = path.basename(cmd)
    if (base !== 'rm' && base !== 'rmdir') continue

    let optionsDone = false
    for (let j = i + 1; j < words.length; j++) {
      const raw = words[j]
      if (!optionsDone && raw === '--') { optionsDone = true; continue }
      if (!optionsDone && raw.startsWith('-')) continue
      // Redirections: `2>/dev/null` is one word; a bare `>` takes the next.
      if (/^(\d*|&)?[<>]/.test(raw)) { if (/^(\d*|&)?[<>]+&?$/.test(raw)) j++; continue }
      const word = expandRmWord(stripSubshellClose(raw), cwd)
      if (!word) continue

      const abs = path.resolve(cwd, word)
      // Two candidates, the first protected one blocks: for an "everything in
      // X" segment (`*`, `.*`, `**` — even after a narrow-looking `proj [v2]/`)
      // X, then the path read literally (a narrow glob like `*.log` is judged
      // by itself; a quoted `cd "/srv/proj [v2]" && rm -rf .` is the workspace
      // root, not a pattern).
      const parts = abs.split('/')
      const allAt = parts.findIndex((p) => /^[.*?]+$/.test(p) && /[*?]/.test(p))
      const candidates = allAt === -1 ? [abs] : [parts.slice(0, allAt).join('/') || '/', abs]
      for (const escaped of candidates) {
        const target = unescapeGlob(escaped)
        const reason = rmProtectedReason(target, wsRoot)
        if (reason) {
          throw new Error(`[Sandbox] rm blocked: "${raw}" resolves to ${target}, which is ${reason}. Name the specific files or subdirectories to delete instead.`)
        }
      }
    }
  }
}

/** Tool error for non-full shell_exec without a sandbox; a blocked-namespaces
 *  bwrap gets its AppArmor fix instead of the (useless there) install hint. */
export function noSandboxMessage(reason: SandboxUnavailableReason | null = getSandboxUnavailableReason()): string {
  const fix = reason?.kind === 'namespaces-blocked'
    ? `on Linux bwrap is installed but cannot create namespaces (${reason.detail}): ${describeSandboxUnavailable(reason)!.fix}`
    : 'on Linux install bubblewrap (apt install bubblewrap)'
  return `Access denied: shell_exec at workspace/readonly access needs an OS sandbox (bubblewrap on Linux, sandbox-exec on macOS) and none works on this host. Switch the session to Full, or ${fix}.`
}

/** `proxyEnv`: the command's outbound proxy vars — shell_exec passes the
 *  snapshot it also masks the output against; default = read now. */
export async function sandboxExec(command: string, opts: SandboxOptions & { proxyEnv?: Record<string, string>; env?: Record<string, string>; secrets?: string[] }): Promise<SandboxResult> {
  // Windows normalizes workspace/readonly to full. That must not turn a
  // non-full caller's optional context into an extension credential grant.
  const shellEnv = opts.accessLevel === 'full' ? opts.env
    : Object.fromEntries(Object.entries(opts.env ?? {}).filter(([key]) => NOTIFY_SHELL_ENV.some((allowed) => allowed === key)))
  opts = normalizeOptsForPlatform(opts)
  const proxyEnv = opts.proxyEnv ?? outboundProxyEnv()
  // cmd syntax differs and Windows has no rm; the guard is POSIX-only.
  if (process.platform !== 'win32') assertRmSafe(command, opts.workspaceRoot)
  if (opts.accessLevel === 'full') {
    if (process.platform === 'win32') {
      // Switch the cmd session to UTF-8 (chcp 65001) so cmd built-ins (echo,
      // …) emit UTF-8. Native Win32 console tools (ipconfig, systeminfo, …)
      // ignore chcp and still emit the OEM code page (GBK on zh-CN), so we
      // capture raw bytes (encoding: 'buffer') and decode with a UTF-8→GBK
      // fallback rather than trusting exec()'s fixed UTF-8 decode. `>nul`
      // hides chcp's own banner.
      const result = await execAsync(`chcp 65001 >nul 2>&1 & ${command}`, {
        cwd: opts.workspaceRoot,
        env: { ...cleanChildEnv(proxyEnv), ...shellEnv },
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        signal: opts.signal,
        encoding: 'buffer',
      })
      return {
        stdout: decodeWinOutput(result.stdout as unknown as Buffer),
        stderr: decodeWinOutput(result.stderr as unknown as Buffer),
      }
    }
    // Non-Windows full access: spawn as a process-group leader so a hard abort
    // (interrupt_session) / timeout kills the whole tree, not just the wrapping
    // `/bin/sh` — otherwise a compound command's real worker orphans and runs on.
    return spawnGroupExec(command, {
      cwd: opts.workspaceRoot,
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer,
      signal: opts.signal,
      env: { ...cleanChildEnv(proxyEnv), ...shellEnv },
    })
  }

  if (process.platform === 'darwin') {
    if (!(await isSeatbeltAvailable())) throw new Error(noSandboxMessage())
    return spawnGroupExec(command, {
      cwd: opts.workspaceRoot,
      timeout: opts.timeout,
      maxBuffer: opts.maxBuffer,
      signal: opts.signal,
      argv: [SANDBOX_EXEC, '-p', buildSeatbeltProfile(opts), ...buildExecScriptArgs(opts.workspaceRoot, command)],
      env: { ...seatbeltEnv(proxyEnv), ...shellEnv },
    })
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) throw new Error(noSandboxMessage())

  // Only the user's command gets proxy + scoped notify vars, after
  // --clearenv. Network isn't unshared: host loopback stays reachable.
  const prefix = [...buildBwrapArgs(opts), ...Object.entries({ ...proxyEnv, ...shellEnv }).flatMap(([k, v]) => ['--setenv', k, v])]
  return bwrapExec(prefix, buildExecScriptArgs(opts.workspaceRoot, command), {
    timeout: opts.timeout,
    maxBuffer: opts.maxBuffer,
    signal: opts.signal,
  })
}

export async function sandboxReadFile(filePath: string, opts: SandboxOptions): Promise<string> {
  opts = normalizeOptsForPlatform(opts)
  if (opts.accessLevel === 'full') {
    const { readFile } = await import('node:fs/promises')
    return readFile(filePath, 'utf-8')
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) {
    const safe = assertPathAllowed(filePath, opts)
    const { readFile } = await import('node:fs/promises')
    return readFile(safe, 'utf-8')
  }

  const result = await bwrapExec(buildBwrapArgs(opts), ['cat', filePath], {
    maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
  })
  return result.stdout
}

/** Read a file as raw bytes. Use for images, archives, etc. — anything where
 *  utf-8 decoding would corrupt the data. */
export async function sandboxReadBinaryFile(filePath: string, opts: SandboxOptions): Promise<Buffer> {
  opts = normalizeOptsForPlatform(opts)
  if (opts.accessLevel === 'full') {
    const { readFile } = await import('node:fs/promises')
    return readFile(filePath)
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) {
    const safe = assertPathAllowed(filePath, opts)
    const { readFile } = await import('node:fs/promises')
    return readFile(safe)
  }

  // bwrapExec returns string stdout via execFileAsync's default encoding —
  // re-spawn raw so we can keep bytes intact. Unlike execFileAsync this hand-
  // rolled spawn must wire up timeout / abort / output cap itself, or a
  // workspace FIFO or /dev/zero would hang it forever with unbounded memory
  // growth (the other read paths get these for free from execFileAsync).
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024
  return new Promise<Buffer>((resolve, reject) => {
    import('node:child_process').then(({ spawn }) => {
      const bwrapArgs = buildBwrapArgs(opts)
      const child = spawn('bwrap', [...bwrapArgs, '--', 'cat', filePath])
      const chunks: Buffer[] = []
      let stderr = ''
      let total = 0
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
        if (!child.killed) child.kill('SIGKILL')
        fn()
      }
      const fail = (msg: string) => finish(() => reject(new Error(msg)))
      const onAbort = () => fail('bwrap cat aborted')

      if (opts.signal) {
        if (opts.signal.aborted) { fail('bwrap cat aborted'); return }
        opts.signal.addEventListener('abort', onAbort)
      }
      if (opts.timeout && opts.timeout > 0) {
        timer = setTimeout(() => fail(`bwrap cat timed out after ${opts.timeout}ms`), opts.timeout)
      }

      child.stdout.on('data', (c: Buffer) => {
        total += c.length
        if (total > maxBuffer) { fail(`bwrap cat output exceeded ${maxBuffer} bytes`); return }
        chunks.push(c)
      })
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
      child.on('error', (err) => fail(err.message))
      child.on('close', (code) => {
        if (settled) return
        if (code !== 0) {
          finish(() => {
            const err = new Error(stderr || `bwrap cat exited ${code}`)
            ;(err as Error & { code?: number }).code = code ?? undefined
            reject(err)
          })
          return
        }
        finish(() => resolve(Buffer.concat(chunks)))
      })
    }).catch(reject)
  })
}

export async function sandboxWriteFile(filePath: string, content: string, opts: SandboxOptions): Promise<void> {
  opts = normalizeOptsForPlatform(opts)
  if (opts.accessLevel === 'full') {
    const fsP = await import('node:fs/promises')
    await fsP.mkdir(path.dirname(filePath), { recursive: true })
    await fsP.writeFile(filePath, content, 'utf-8')
    return
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) {
    const safe = assertPathAllowed(filePath, opts, true)
    const fsP = await import('node:fs/promises')
    await fsP.mkdir(path.dirname(safe), { recursive: true })
    await fsP.writeFile(safe, content, 'utf-8')
    return
  }

  await bwrapExec(buildBwrapArgs(opts), buildWriteScriptArgs(filePath, content), {
    maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
  })
}

export async function sandboxStat(filePath: string, opts: SandboxOptions): Promise<{ isDirectory: boolean; isFile: boolean; size: number }> {
  opts = normalizeOptsForPlatform(opts)
  if (opts.accessLevel === 'full') {
    const { stat } = await import('node:fs/promises')
    const s = await stat(filePath)
    return { isDirectory: s.isDirectory(), isFile: s.isFile(), size: s.size }
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) {
    const safe = assertPathAllowed(filePath, opts)
    const { stat } = await import('node:fs/promises')
    const s = await stat(safe)
    return { isDirectory: s.isDirectory(), isFile: s.isFile(), size: s.size }
  }

  const result = await bwrapExec(buildBwrapArgs(opts), ['stat', '--printf', '%F\\n%s', filePath])
  const lines = result.stdout.split('\n')
  const fileType = lines[0] ?? ''
  const size = parseInt(lines[1] ?? '0', 10)
  return {
    isDirectory: fileType === 'directory',
    isFile: fileType === 'regular file' || fileType === 'regular empty file',
    size,
  }
}

export async function sandboxReaddir(dirPath: string, opts: SandboxOptions): Promise<Array<{ name: string; isDirectory: boolean }>> {
  opts = normalizeOptsForPlatform(opts)
  if (opts.accessLevel === 'full') {
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(dirPath, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
  }

  const bwrapOk = await isBwrapAvailable()
  if (!bwrapOk) {
    const safe = assertPathAllowed(dirPath, opts)
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(safe, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
  }

  // -1ap (no -L): annotate entry types via lstat. Following symlinks would
  // let a workspace-internal symlink resolve to a path outside the bind
  // mount and leak its type into readdir results.
  const result = await bwrapExec(buildBwrapArgs(opts), buildReaddirScriptArgs(dirPath))
  return result.stdout.split('\n').filter(Boolean).filter((n) => n !== './' && n !== '../').map((name) => {
    const isDir = name.endsWith('/')
    return { name: isDir ? name.slice(0, -1) : name, isDirectory: isDir }
  })
}

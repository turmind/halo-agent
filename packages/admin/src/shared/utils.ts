import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { activeWindow } from './host-window'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function generateId(): string {
  return Math.random().toString(36).substring(2, 10) + Date.now().toString(36)
}

/**
 * Cross-platform absolute-path test for workspace inputs. The server runs on
 * the user's own machine, so a path is "absolute" if it's POSIX-absolute
 * (`/Users/…`) OR Windows-absolute (`C:\…`, `C:/…`, or a `\\server\share`
 * UNC path). The browser has no `path` module, so we detect both shapes here
 * — using only `startsWith('/')` rejected every valid Windows path.
 */
export function isAbsolutePath(p: string): boolean {
  if (!p) return false
  if (p.startsWith('/')) return true // POSIX
  if (/^[a-zA-Z]:[\\/]/.test(p)) return true // Windows drive: C:\ or C:/
  if (p.startsWith('\\\\')) return true // Windows UNC \\server\share
  return false
}

/**
 * Text-input prompt that works in both the browser and the Electron desktop
 * shell. Electron disables the native (synchronous) `window.prompt` — it
 * returns null silently — which made "new file / folder / agent / skill"
 * appear to do nothing. The desktop preload injects an async
 * `window.haloPrompt`; we prefer it when present and fall back to the
 * native prompt in a plain browser. Always await this. Resolves to the
 * entered string, or null on cancel.
 */
export function promptInput(message: string, defaultValue?: string): Promise<string | null> {
  const w = window as unknown as { haloPrompt?: (m: string, d?: string) => Promise<string | null> }
  if (typeof w.haloPrompt === 'function') return w.haloPrompt(message, defaultValue)
  return Promise.resolve(window.prompt(message, defaultValue))
}

/**
 * Confirmation dialog that works in both the browser and the Electron desktop
 * shell. Electron can't honor the native (synchronous) `window.confirm` from
 * the renderer — its preload shim returns false immediately, so every
 * confirm-to-delete flow silently no-op'd (clicking OK did nothing). The
 * desktop preload injects an async `window.haloConfirm`; we prefer it when
 * present and fall back to the native confirm in a plain browser. Always
 * await this. Resolves true on confirm, false on cancel.
 */
export function confirmAction(message: string): Promise<boolean> {
  const win = activeWindow()
  const w = win as unknown as { haloConfirm?: (m: string) => Promise<boolean> }
  if (typeof w.haloConfirm === 'function') return w.haloConfirm(message)
  return Promise.resolve(win.confirm(message))
}

/**
 * Relative-time formatter — the single implementation behind every
 * "{n}m ago" label (session lists, git graph, evolution runs…).
 *
 * Pass the i18n `t` (from `useT()`) to render in the active language via the
 * `time.*` keys; without it the English literals are used — kept for callers
 * that render outside a component context. Beyond 30 days an absolute date is
 * shown instead of an ever-growing day count, in `bcp`'s format (the
 * browser's without it).
 */
export function formatRelativeTime(
  date: string | number,
  t?: (key: string, params?: Record<string, string | number>) => string,
  bcp?: string,
): string {
  const ms = typeof date === 'number' ? date : new Date(date).getTime()
  const minutes = Math.floor((Date.now() - ms) / 60_000)
  if (minutes < 1) return t ? t('time.justNow') : 'just now'
  if (minutes < 60) return t ? t('time.minutes', { n: minutes }) : `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t ? t('time.hours', { n: hours }) : `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return t ? t('time.days', { n: days }) : `${days}d ago`
  return new Date(ms).toLocaleDateString(bcp)
}

/** "{n} msgs · {how long ago}" — the stats line of every session list. */
export function formatSessionStats(
  s: { exchangeCount: number; updatedAt: number },
  t: (key: string, params?: Record<string, string | number>) => string,
  bcp: string,
): string {
  const count = t(s.exchangeCount === 1 ? 'chat.sessions.msg' : 'chat.sessions.msgs', { n: s.exchangeCount })
  return `${count} · ${formatRelativeTime(s.updatedAt, t, bcp)}`
}

/** A caught request error as display text: our own deadline (`withDeadline`)
 *  reads in the UI language, a server message stays as sent. */
export function errorText(err: unknown, t: (key: string) => string): string {
  if (err instanceof DOMException && err.name === 'TimeoutError') return t('common.requestTimeout')
  return err instanceof Error ? err.message : String(err)
}

/** Human-readable byte size — B / KB / MB with one decimal. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function getLanguageFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    md: 'markdown',
    css: 'css',
    html: 'html',
    yaml: 'yaml',
    yml: 'yaml',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'shell',
    bash: 'shell',
    sql: 'sql',
    toml: 'toml',
    xml: 'xml',
    svg: 'xml',
    env: 'plaintext',
    gitignore: 'plaintext',
    dockerfile: 'dockerfile',
  }
  return map[ext] ?? 'plaintext'
}

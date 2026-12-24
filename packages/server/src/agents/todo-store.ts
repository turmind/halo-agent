/**
 * Per-session to-do files — `<ws>/.halo/todo/<root session id>/<n>.yaml`, one
 * item per file, the one place that knows the format. Written by the `halo
 * todo` CLI (packages/cli/src/todo.ts), read by SessionManager for the
 * reminder closing a turn that wakes a root whose agent has the `halo` skill
 * — due items only (renderTodoReminder). Plain sync file I/O, no server
 * state: the CLI runs it with no server up.
 *
 * A sub-session's items belong to its root (`<root>><sub>` → `<root>`); `by`
 * keeps the full id of whoever wrote it. The file number is the item's id:
 * a new item takes the highest number + 1, removing one renumbers nothing.
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

export interface TodoFields {
  when: string
  title: string
  note?: string
  due?: string
}

export interface TodoItem extends TodoFields {
  id: number
  created?: string
  by?: string
  updated?: string
}

export interface TodoList {
  items: TodoItem[]
  /** Files skipped: bad YAML, missing `when` / `title`, an unparseable `due`, or a name that isn't `<n>.yaml`. */
  unreadable: Array<{ file: string; reason: string }>
}

const ITEM_FILE_RE = /^(\d+)\.yaml$/
/** Items the turn reminder lists in full; the rest are counted. */
const REMINDER_MAX_ITEMS = 10
/** Of the rest, how many of the longest-untouched it lists to be settled. */
const REMINDER_STALE_ITEMS = 3

/** The root of a session id — the part before the first `>`. */
export function rootSessionId(sessionId: string): string {
  return sessionId.split('>')[0]
}

/** Folder name for a root id. Windows file names can't hold `:` (Slack /
 *  Feishu ids carry one): it becomes `+`, which no session id contains. */
export function todoDirName(rootId: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? rootId.replaceAll(':', '+') : rootId
}

/** `<ws>/.halo/todo/<root>/` for a session (sub-session ids resolve to their root). */
export function todoDir(workspace: string, sessionId: string): string {
  const root = rootSessionId(sessionId)
  // The id becomes a path segment; it comes from env / a CLI flag.
  if (!root || root === '.' || root === '..' || /[/\\\0]/.test(root)) throw new Error(`invalid session id: ${sessionId}`)
  return path.join(workspace, '.halo', 'todo', todoDirName(root))
}

/** Why `raw` is not a valid item, or null. The one check behind read and write. */
function invalidReason(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not a YAML mapping'
  const o = raw as Record<string, unknown>
  for (const key of ['when', 'title'] as const) {
    if (o[key] === undefined || o[key] === null || (typeof o[key] === 'string' && !o[key].trim())) return `missing ${key}`
    if (typeof o[key] !== 'string') return `${key} is not text`
  }
  for (const key of ['note', 'due', 'created', 'by', 'updated'] as const) {
    if (o[key] !== undefined && typeof o[key] !== 'string') return `${key} is not text`
  }
  if (typeof o.due === 'string' && Number.isNaN(Date.parse(o.due))) return `due is not a date / time: ${o.due}`
  return null
}

/** A plain date (read as UTC midnight), or a date-time carrying its offset —
 *  a bare `2026-12-20T09:00` would be read in whatever zone parses it. */
const DUE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/

/** The write-side check on `due` (add / update): hand-edited files are only held to Date.parse. */
function checkDue(due: string | undefined): void {
  if (due === undefined || DUE_RE.test(due)) return
  throw new Error(`due must be a date (2026-12-20) or an ISO time with its offset (2026-12-20T09:00+08:00, …Z): ${due}`)
}

function serialize(item: TodoItem): string {
  const { id: _id, ...fields } = item
  void _id
  // Fixed key order, optional keys dropped — the file is meant to be read by people too.
  const ordered: Record<string, string> = {}
  for (const key of ['when', 'title', 'note', 'due', 'created', 'by', 'updated'] as const) {
    if (fields[key] !== undefined) ordered[key] = fields[key]!
  }
  return YAML.stringify(ordered, { lineWidth: 0 })
}

function itemPath(workspace: string, sessionId: string, id: number): string {
  return path.join(todoDir(workspace, sessionId), `${id}.yaml`)
}

/** Every item of the session's root, by id. A missing folder is an empty list. */
export function readTodos(workspace: string, sessionId: string): TodoList {
  const dir = todoDir(workspace, sessionId)
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return { items: [], unreadable: [] } }
  const list: TodoList = { items: [], unreadable: [] }
  for (const file of names.filter((n) => n.endsWith('.yaml'))) {
    const m = ITEM_FILE_RE.exec(file)
    if (!m) { list.unreadable.push({ file, reason: 'not named <number>.yaml' }); continue }
    let raw: unknown
    try {
      raw = YAML.parse(fs.readFileSync(path.join(dir, file), 'utf-8'))
    } catch (err) {
      list.unreadable.push({ file, reason: err instanceof Error ? err.message.split('\n')[0] : String(err) })
      continue
    }
    const reason = invalidReason(raw)
    if (reason) { list.unreadable.push({ file, reason }); continue }
    list.items.push({ ...(raw as TodoFields), id: Number(m[1]) })
  }
  list.items.sort((a, b) => a.id - b.id)
  list.unreadable.sort((a, b) => a.file.localeCompare(b.file))
  return list
}

/** Write a new item as the highest number + 1. `by` is the writing session's full id. */
export function addTodo(workspace: string, sessionId: string, fields: TodoFields, now = new Date()): TodoItem {
  const dir = todoDir(workspace, sessionId)
  const item: TodoItem = { ...fields, id: 0, created: now.toISOString(), by: sessionId }
  checkDue(fields.due)
  const reason = invalidReason(item)
  if (reason) throw new Error(reason)
  fs.mkdirSync(dir, { recursive: true })
  let next = Math.max(0, ...fs.readdirSync(dir).map((n) => Number(ITEM_FILE_RE.exec(n)?.[1] ?? 0))) + 1
  // `wx`: two concurrent adds can't take the same number.
  for (;;) {
    try {
      fs.writeFileSync(path.join(dir, `${next}.yaml`), serialize({ ...item, id: next }), { flag: 'wx' })
      return { ...item, id: next }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      next++
    }
  }
}

/** Change only the given fields (an empty `note` / `due` drops it); keeps `created`, stamps `updated`. */
export function updateTodo(workspace: string, sessionId: string, id: number, patch: Partial<TodoFields>, now = new Date()): TodoItem {
  const file = itemPath(workspace, sessionId, id)
  let text: string
  try { text = fs.readFileSync(file, 'utf-8') } catch { throw new Error(`no todo #${id}`) }
  const raw = YAML.parse(text) as unknown
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`todo #${id} is not a YAML mapping — fix or delete ${file}`)
  const item = { ...(raw as TodoItem), id }
  for (const key of ['when', 'title', 'note', 'due'] as const) {
    const v = patch[key]
    if (v === undefined) continue
    if (v === '' && (key === 'note' || key === 'due')) delete item[key]
    else item[key] = v
  }
  item.updated = now.toISOString()
  if (patch.due) checkDue(patch.due)
  const reason = invalidReason(item)
  if (reason) throw new Error(reason)
  fs.writeFileSync(file, serialize(item))
  return item
}

/** `halo todo done`: the item's file goes. */
export function removeTodo(workspace: string, sessionId: string, id: number): void {
  try {
    fs.unlinkSync(itemPath(workspace, sessionId, id))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`no todo #${id}`)
    throw err
  }
}

/** A deleted / archived root's whole folder — by path, nothing in memory.
 *  Best-effort: it runs inside session delete / archive, which must not fail on it. */
export function removeTodoDir(workspace: string, rootId: string): void {
  try {
    fs.rmSync(todoDir(workspace, rootId), { recursive: true, force: true })
  } catch (err) {
    console.warn(`[Todo] folder of ${rootId} not removed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
/** A reminder line stays one line, whatever a field holds. */
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * The turn reminder for a list. `full` covers the items that are due (no
 * `due`, or `due` reached — later ones stay out until then): up to 10, the
 * ones with a reached `due` first (earliest first), then the most recently
 * touched; the rest are counted; plus unreadable files. `unchanged` is the
 * one line sent instead while `full` is what the session saw last. `stale`
 * goes after either, at most once a day (todoNote): of the items `full` only
 * counts, the 3 untouched the longest, to be settled; null when it lists them
 * all. Null when there is nothing to show. Both start with `[Todo: ` —
 * session-manager.ts normalizeTurnText strips from there.
 */
export function renderTodoReminder(list: TodoList, now = Date.now()): { full: string; unchanged: string; stale: string | null } | null {
  const due = list.items.filter((it) => it.due === undefined || Date.parse(it.due) <= now)
  if (due.length === 0 && list.unreadable.length === 0) return null
  // A hand-written item may have neither time: it counts as the oldest.
  const touched = (it: TodoItem): number => Date.parse(it.updated ?? it.created ?? '') || 0
  const dueAt = (it: TodoItem): number => (it.due === undefined ? Infinity : Date.parse(it.due))
  const sorted = [...due].sort((a, b) => {
    const [da, db] = [dueAt(a), dueAt(b)]
    return da === db ? touched(b) - touched(a) || b.id - a.id : da - db
  })
  const line = (it: TodoItem): string => `- #${it.id} ${oneLine(it.title)} — when: ${oneLine(it.when)}${it.due ? ` (due ${it.due})` : ''}`
  const rest = sorted.slice(REMINDER_MAX_ITEMS).sort((a, b) => touched(a) - touched(b) || a.id - b.id)
  const lines = [
    `[Todo: ${plural(due.length, 'item')} in this session's list — \`halo todo list\` for notes, \`halo todo done <id>\` once done or no longer relevant]`,
    ...sorted.slice(0, REMINDER_MAX_ITEMS).map(line),
  ]
  if (rest.length > 0) lines.push(`- … ${rest.length} more`)
  const stale = rest.length === 0 ? null : [
    'Also on the list, untouched the longest. First finish what this message asks for — don\'t interrupt it for these. Then settle each: do it if it is small, otherwise move it (`halo todo update <id> --due "<time>"`) or leave it; `halo todo done <id>` if it no longer applies:',
    ...rest.slice(0, REMINDER_STALE_ITEMS).map(line),
  ].join('\n')
  if (list.unreadable.length > 0) {
    lines.push(`${plural(list.unreadable.length, 'file')} unreadable: ${list.unreadable.map((u) => u.file).join(', ')}`)
  }
  return { full: lines.join('\n'), unchanged: `[Todo: ${plural(due.length, 'item')}, unchanged]`, stale }
}

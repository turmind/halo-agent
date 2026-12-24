/**
 * `halo todo add|list|update|done` — a session's to-do list, one YAML file
 * per item under `<workspace>/.halo/todo/<root session id>/` (format and
 * paths: server agents/todo-store.ts, which the server also reads for the
 * reminder on a turn that wakes a root whose agent has the `halo` skill —
 * due items only). Plain file work, no server needed. Target defaults to
 * `$HALO_WORKSPACE` / `$HALO_SESSION_ID` (set in every session's shell_exec);
 * a sub-session's items land in its root's list.
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { NOTIFY_SESSION_ENV, NOTIFY_WORKSPACE_ENV } from '@turmind/halo-core/protocol'
import { addTodo, readTodos, removeTodo, todoDir, updateTodo, type TodoFields } from '@turmind/halo-server/agents/todo-store'

export const HELP_TODO = `Usage: halo todo <add|list|update|done> [options]

The session's to-do list: things said to be done later ("I'll look at that
after the release"). One YAML file per item under
<workspace>/.halo/todo/<session>/ — readable and editable by hand. When a
turn wakes a root session whose agent has the halo skill, the server appends
the items that are due to that turn.

  add --when "<when / on what>" --title "<what>" [--note "<text>"] [--due "<time>"]
                     Add an item; prints its id
  list               Every item, with notes and not-yet-due ones
  update <id> [--when …] [--title …] [--note …] [--due …]
                     Change only the given fields (--note "" / --due "" clears)
  done <id>          Finished or no longer relevant: the item is removed

  -w, --workspace <path>  Workspace (default: $${NOTIFY_WORKSPACE_ENV})
  -s, --session <id>      Session id; a sub-session's <root>><sub> files into
                          its root's list (default: $${NOTIFY_SESSION_ENV})
  -h, --help              Show this help

--due takes a date ("2026-12-20") or an ISO time with its offset
("2026-12-20T09:00+08:00", "…Z"); an item with a due time stays out of the
turn reminder until then.

Exit codes: 0 = done, 1 = error (the reason on stderr).
`

/** Returns the exit code; the reason for a non-zero one is already on stderr. */
export function cmdTodo(argv: string[]): number {
  const fail = (msg: string): number => { process.stderr.write(`halo todo: ${msg}\n`); return 1 }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        workspace: { type: 'string', short: 'w' },
        session: { type: 'string', short: 's' },
        when: { type: 'string' },
        title: { type: 'string' },
        note: { type: 'string' },
        due: { type: 'string' },
      },
    })
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  const { values, positionals } = parsed
  const [verb, idArg] = positionals
  if (!verb || !['add', 'list', 'update', 'done'].includes(verb)) return fail('usage: halo todo <add|list|update|done> — `halo todo --help` for details')
  const workspace = values.workspace ?? process.env[NOTIFY_WORKSPACE_ENV]
  const session = values.session ?? process.env[NOTIFY_SESSION_ENV]
  if (!workspace) return fail(`no workspace — pass --workspace or set $${NOTIFY_WORKSPACE_ENV}`)
  if (!session) return fail(`no session — pass --session or set $${NOTIFY_SESSION_ENV}`)
  const ws = path.resolve(workspace)
  if (!fs.existsSync(ws)) return fail(`workspace not found: ${ws}`)
  if (!fs.existsSync(path.join(ws, '.halo'))) return fail(`not a halo workspace (no .halo/): ${ws}`)
  const id = (): number | null => (idArg && /^\d+$/.test(idArg) ? Number(idArg) : null)
  const fields: Partial<TodoFields> = {}
  for (const key of ['when', 'title', 'note', 'due'] as const) {
    if (values[key] !== undefined) fields[key] = values[key]
  }

  try {
    switch (verb) {
      case 'add': {
        if (!fields.when?.trim() || !fields.title?.trim()) return fail('add needs --when "<when / on what>" and --title "<what>"')
        const item = addTodo(ws, session, fields as TodoFields)
        process.stdout.write(`Added #${item.id}: ${item.title}\n`)
        return 0
      }
      case 'list': {
        const list = readTodos(ws, session)
        if (list.items.length === 0 && list.unreadable.length === 0) process.stdout.write('No todos.\n')
        for (const it of list.items) {
          const lines = [`#${it.id} ${it.title}`, `   when: ${it.when}`]
          if (it.due) lines.push(`   due: ${it.due}`)
          if (it.note) lines.push(`   note: ${it.note.replace(/\n/g, '\n         ')}`)
          lines.push(`   created: ${it.created ?? '?'}${it.by ? ` by ${it.by}` : ''}${it.updated ? ` · updated ${it.updated}` : ''}`)
          process.stdout.write(lines.join('\n') + '\n')
        }
        for (const u of list.unreadable) process.stdout.write(`unreadable: ${u.file} — ${u.reason}\n`)
        return 0
      }
      case 'update': {
        const n = id()
        if (n === null) return fail('usage: halo todo update <id> [--when …] [--title …] [--note …] [--due …]')
        if (Object.keys(fields).length === 0) return fail('nothing to update — give --when, --title, --note or --due')
        const item = updateTodo(ws, session, n, fields)
        process.stdout.write(`Updated #${n}: ${item.title}\n`)
        return 0
      }
      default: {
        const n = id()
        if (n === null) return fail('usage: halo todo done <id>')
        removeTodo(ws, session, n)
        process.stdout.write(`Done #${n} (removed)\n`)
        return 0
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // A readonly session's sandbox mounts the workspace read-only.
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return fail(`cannot write ${todoDir(ws, session)} — this session is read-only (list still works)`)
    return fail(err instanceof Error ? err.message : String(err))
  }
}

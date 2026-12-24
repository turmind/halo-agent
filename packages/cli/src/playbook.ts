/**
 * `halo playbook list|show|add|update|remove` — the workspace's "on this kind
 * of occasion, do this" lists, `<workspace>/.halo/playbooks/<name>.yaml`
 * (format: server agents/playbook-store.ts). Plain file work, no server
 * needed. The server attaches only the names and `when`s to a message
 * (renderPlaybookIndex); an agent shows the one it needs, or a script passes
 * one into `halo notify "…$(halo playbook show <name>)"`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { NOTIFY_MAX_TEXT_BYTES, NOTIFY_WORKSPACE_ENV } from '@turmind/halo-core/protocol'
import {
  PLAYBOOK_WARN_BYTES, addPlaybookItem, formatPlaybook, listPlaybooks, readPlaybook, removePlaybookItem, updatePlaybook,
} from '@turmind/halo-server/agents/playbook-store'

export const HELP_PLAYBOOK = `Usage: halo playbook <list|show|add|update|remove> [options]

What to do on one kind of occasion — pitfalls, tactics, a procedure, the
must-dos of a review — one list per occasion, kept per workspace in
<workspace>/.halo/playbooks/<name>.yaml.

  list                           Each playbook's name and when it applies
  show <name>                    Plain text: name, when, numbered items — fits
                                 halo notify "<what happened>: $(halo playbook show <name>)"
  add <name> "<item>" [--when "<occasion>"]
                                 Append an item; a new playbook needs --when
  update <name> <n> "<text>"     Rewrite item n (fix a wrong item, don't add a contradicting one)
  update <name> --when "<occasion>"
                                 Rewrite when it applies
  remove <name> <n>              Delete item n

  -w, --workspace <path>  Workspace (default: $${NOTIFY_WORKSPACE_ENV})
  -h, --help              Show this help

Names: letters, digits, _ and -. Items are one line each. Past ${PLAYBOOK_WARN_BYTES} bytes add /
update warn on stderr (the file is still written): a notify text is capped at
${NOTIFY_MAX_TEXT_BYTES} bytes.

Exit codes: 0 = done, 1 = error (the reason on stderr).
`

/** Returns the exit code; the reason for a non-zero one is already on stderr. */
export function cmdPlaybook(argv: string[]): number {
  const fail = (msg: string): number => { process.stderr.write(`halo playbook: ${msg}\n`); return 1 }
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        workspace: { type: 'string', short: 'w' },
        when: { type: 'string' },
      },
    })
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  const { values, positionals } = parsed
  const [verb, name, ...rest] = positionals
  if (!verb || !['list', 'show', 'add', 'update', 'remove'].includes(verb)) return fail('usage: halo playbook <list|show|add|update|remove> — `halo playbook --help` for details')
  const workspace = values.workspace ?? process.env[NOTIFY_WORKSPACE_ENV]
  if (!workspace) return fail(`no workspace — pass --workspace or set $${NOTIFY_WORKSPACE_ENV}`)
  const ws = path.resolve(workspace)
  if (!fs.existsSync(ws)) return fail(`workspace not found: ${ws}`)
  if (!fs.existsSync(path.join(ws, '.halo'))) return fail(`not a halo workspace (no .halo/): ${ws}`)
  if (verb !== 'list' && !name) return fail(`usage: halo playbook ${verb} <name> … — \`halo playbook --help\` for details`)
  const index = (s: string | undefined): number | null => (s && /^\d+$/.test(s) ? Number(s) : null)
  const warnIfLarge = (bytes: number): void => {
    if (bytes > PLAYBOOK_WARN_BYTES) {
      process.stderr.write(`halo playbook: ${name}.yaml is ${bytes} bytes, over ${PLAYBOOK_WARN_BYTES} — trim or split it: halo notify caps a text at ${NOTIFY_MAX_TEXT_BYTES} bytes\n`)
    }
  }

  try {
    switch (verb) {
      case 'list': {
        const { playbooks, unreadable } = listPlaybooks(ws)
        if (playbooks.length === 0 && unreadable.length === 0) process.stdout.write('No playbooks.\n')
        for (const pb of playbooks) process.stdout.write(`${pb.name} — ${pb.when} (${pb.items.length} item${pb.items.length === 1 ? '' : 's'})\n`)
        for (const u of unreadable) process.stdout.write(`unreadable: ${u.file} — ${u.reason}\n`)
        return 0
      }
      case 'show':
        process.stdout.write(formatPlaybook(readPlaybook(ws, name!)) + '\n')
        return 0
      case 'add': {
        const item = rest.join(' ')
        if (!item.trim()) return fail('usage: halo playbook add <name> "<item>" [--when "<occasion>"]')
        const r = addPlaybookItem(ws, name!, item, values.when)
        process.stdout.write(`${r.created ? 'Created' : 'Updated'} ${name}: item ${r.count} added\n`)
        warnIfLarge(r.bytes)
        return 0
      }
      case 'update': {
        const n = index(rest[0])
        const text = rest.slice(1).join(' ')
        if (rest.length > 0 && (n === null || !text.trim())) return fail('usage: halo playbook update <name> <n> "<text>" | --when "<occasion>"')
        if (n === null && values.when === undefined) return fail('nothing to update — give <n> "<text>" or --when "<occasion>"')
        const bytes = updatePlaybook(ws, name!, { when: values.when, item: n === null ? undefined : { n, text } })
        process.stdout.write(`Updated ${name}${n === null ? ': when' : `: item ${n}`}${n !== null && values.when !== undefined ? ' and when' : ''}\n`)
        warnIfLarge(bytes)
        return 0
      }
      default: {
        const n = index(rest[0])
        if (n === null) return fail('usage: halo playbook remove <name> <n>')
        removePlaybookItem(ws, name!, n)
        process.stdout.write(`Removed item ${n} from ${name}\n`)
        return 0
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // A readonly session's sandbox mounts the workspace read-only.
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return fail(`cannot write ${path.join(ws, '.halo', 'playbooks')} — this session is read-only (list / show still work)`)
    return fail(err instanceof Error ? err.message : String(err))
  }
}

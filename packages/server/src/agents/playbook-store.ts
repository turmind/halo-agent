/**
 * Workspace playbooks — `<ws>/.halo/playbooks/<name>.yaml`: what to do on one
 * kind of occasion (pitfalls, tactics, a checklist), as `name` / `when` /
 * `items` (one line each) / `updated`. The format's one home, used by the
 * `halo playbook` CLI (packages/cli/src/playbook.ts). A session that can run
 * the CLI gets the list — names and `when`, never the items — attached to a
 * message (renderPlaybookIndex, SessionManager.playbookNote); it reads one
 * with `halo playbook show`, or a script puts it into `halo notify` — which
 * caps a notice at 8192 bytes, hence PLAYBOOK_WARN_BYTES.
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

export interface Playbook {
  name: string
  when: string
  items: string[]
  updated?: string
}

/** Past this a playbook no longer fits comfortably in one `halo notify` (8192 bytes). */
export const PLAYBOOK_WARN_BYTES = 6144

/** The list attached to a message: its size cap, and one `when`'s (characters). */
const INDEX_MAX_BYTES = 4096
const INDEX_MAX_WHEN = 200

/** A name is one file name: letters, digits, `_`, `-`. */
const NAME_RE = /^[\p{L}\p{N}_-]{1,100}$/u

function playbookPath(workspace: string, name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`invalid playbook name "${name}" — use letters, digits, _ and -`)
  return path.join(workspace, '.halo', 'playbooks', `${name}.yaml`)
}

function checkItem(text: string): void {
  if (!text.trim()) throw new Error('an item cannot be empty')
  if (/[\r\n]/.test(text)) throw new Error('an item is one line')
}

/** Why `raw` is not a valid playbook, or null. */
function invalidReason(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not a YAML mapping'
  const o = raw as Record<string, unknown>
  if (typeof o.when !== 'string' || !o.when.trim()) return 'missing when'
  if (!Array.isArray(o.items) || o.items.some((i) => typeof i !== 'string')) return 'items is not a list of text lines'
  return null
}

function parse(name: string, text: string): Playbook {
  const raw = YAML.parse(text) as unknown
  const reason = invalidReason(raw)
  if (reason) throw new Error(reason)
  const o = raw as Playbook
  // The file name is the key; a hand-edited `name` field doesn't rename it.
  return { name, when: o.when, items: o.items, ...(typeof o.updated === 'string' ? { updated: o.updated } : {}) }
}

/** A playbook by name; throws when missing or unreadable. */
export function readPlaybook(workspace: string, name: string): Playbook {
  const file = playbookPath(workspace, name)
  let text: string
  try { text = fs.readFileSync(file, 'utf-8') } catch { throw new Error(`no playbook "${name}"`) }
  try {
    return parse(name, text)
  } catch (err) {
    throw new Error(`${file} is unreadable: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  }
}

/** Every playbook of the workspace by name, plus the files that don't parse. */
export function listPlaybooks(workspace: string): { playbooks: Playbook[]; unreadable: Array<{ file: string; reason: string }> } {
  const dir = path.join(workspace, '.halo', 'playbooks')
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return { playbooks: [], unreadable: [] } }
  const out = { playbooks: [] as Playbook[], unreadable: [] as Array<{ file: string; reason: string }> }
  for (const file of names.filter((n) => n.endsWith('.yaml')).sort()) {
    try {
      out.playbooks.push(parse(file.slice(0, -'.yaml'.length), fs.readFileSync(path.join(dir, file), 'utf-8')))
    } catch (err) {
      out.unreadable.push({ file, reason: err instanceof Error ? err.message.split('\n')[0] : String(err) })
    }
  }
  return out
}

/** Write it with `updated` = now; returns the file's size in bytes. */
function writePlaybook(workspace: string, pb: Playbook, now: Date): number {
  const file = playbookPath(workspace, pb.name)
  const text = YAML.stringify({ name: pb.name, when: pb.when, items: pb.items, updated: now.toISOString() }, { lineWidth: 0 })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return Buffer.byteLength(text)
}

/** Append an item, creating the playbook when it doesn't exist (then `when` is
 *  required). A `when` given for an existing one replaces it. */
export function addPlaybookItem(workspace: string, name: string, item: string, when?: string, now = new Date()): { created: boolean; count: number; bytes: number } {
  checkItem(item)
  const exists = fs.existsSync(playbookPath(workspace, name))
  if (!exists && !when?.trim()) throw new Error(`no playbook "${name}" yet — creating one needs --when "<the occasion it is for>"`)
  const pb = exists ? readPlaybook(workspace, name) : { name, when: when!, items: [] }
  if (when?.trim()) pb.when = when
  pb.items.push(item)
  return { created: !exists, count: pb.items.length, bytes: writePlaybook(workspace, pb, now) }
}

function checkIndex(pb: Playbook, n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > pb.items.length) throw new Error(`no item ${n} in "${pb.name}" (it has ${pb.items.length})`)
}

/** Rewrite item `n` (1-based) and / or the `when` — a wrong item is
 *  corrected in place, not contradicted by a new one. Returns the file's bytes. */
export function updatePlaybook(workspace: string, name: string, patch: { when?: string; item?: { n: number; text: string } }, now = new Date()): number {
  const pb = readPlaybook(workspace, name)
  if (patch.when !== undefined) {
    if (!patch.when.trim()) throw new Error('when cannot be empty')
    pb.when = patch.when
  }
  if (patch.item) {
    checkItem(patch.item.text)
    checkIndex(pb, patch.item.n)
    pb.items[patch.item.n - 1] = patch.item.text
  }
  return writePlaybook(workspace, pb, now)
}

/** Drop item `n` (1-based); the rest move up. */
export function removePlaybookItem(workspace: string, name: string, n: number, now = new Date()): void {
  const pb = readPlaybook(workspace, name)
  checkIndex(pb, n)
  pb.items.splice(n - 1, 1)
  writePlaybook(workspace, pb, now)
}

/** Plain text for `halo playbook show` — fits inside `halo notify "…$(…)"`. */
export function formatPlaybook(pb: Playbook): string {
  return [`Playbook: ${pb.name}`, `When: ${pb.when}`, ...pb.items.map((item, i) => `${i + 1}. ${item}`)].join('\n')
}

/**
 * The workspace's playbooks as the note SessionManager attaches to a message:
 * a header, then `- <name> — when: <when>` each, within INDEX_MAX_BYTES (the
 * rest are counted). Null when there are none. Starts with `[Playbooks: ` —
 * session-manager.ts normalizeTurnText strips from there.
 */
export function renderPlaybookIndex(playbooks: Playbook[]): string | null {
  if (playbooks.length === 0) return null
  const lines = [`[Playbooks: ${playbooks.length} in this workspace, each a checklist for one kind of work. Before you start work that matches a "when" below, run \`halo playbook show <name>\` and follow it. If something goes wrong that a playbook should have prevented, add or fix an item (\`halo playbook add\` / \`update\`).]`]
  let bytes = Buffer.byteLength(lines[0])
  for (const [i, pb] of playbooks.entries()) {
    const when = pb.when.replace(/\s+/g, ' ').trim()
    const line = `- ${pb.name} — when: ${when.length > INDEX_MAX_WHEN ? `${when.slice(0, INDEX_MAX_WHEN)}…` : when}`
    bytes += Buffer.byteLength(line) + 1
    // 50: room for the closing line.
    if (bytes > INDEX_MAX_BYTES - 50) {
      lines.push(`… ${playbooks.length - i} more — \`halo playbook list\``)
      break
    }
    lines.push(line)
  }
  return lines.join('\n')
}

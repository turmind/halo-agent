# `halo todo` / `halo playbook` — Design

Two plain-file lists an agent keeps through the `halo` CLI from `shell_exec`,
each with a different home:

- **`halo todo`** — a session's own follow-ups ("after the release I'll clean up
  the logs"). Per root session. The server reminds the session of them at each
  turn that wakes it.
- **`halo playbook`** — what to do on one kind of occasion (pitfalls, tactics,
  a procedure, a review's must-checks). Per workspace. The server attaches the
  list — names and when each applies, not the items — to a message; the agent
  `show`s the one it needs, or a script puts one into `halo notify`.

Both are file work with no server involved: the CLI writes, so they work with
the server down, from `halo cli` / `halo tui`, and by hand. Agents learn them from
the `halo` skill's `commands.md`; `prompts/root/WORKSPACE_MEMORY.md` names them
next to `INSTRUCTIONS.md` / `INDEX.md` / `memory/` as the only long-term places
(memory narrowed to decisions and their reasons).

**When to add a to-do** is a rule of its own under that table, not a table
cell: whatever a reply says will be done later, or leaves waiting on a person,
a release or a result, goes into `halo todo add` in the same turn, before the
reply. It has to be in the prompt because the turn reminder below only shows
up once the list has an item — nothing reminds a session that never adds one.
It applies only with the `halo` skill (`todoReminderFor` needs it too: without it
an item would never be shown again) and a writable workspace.

Code: `packages/server/src/agents/{todo-store,playbook-store}.ts` (the formats —
the one place each lives, imported by the CLI as
`@turmind/halo-server/agents/*`) · `packages/cli/src/{todo,playbook}.ts` ·
the attached notes in `session-manager.ts` (`todoNote` / `todoReminderFor`,
`playbookNote` / `playbookNoteFor`).

## Storage

```
<ws>/.halo/todo/<root session id>/<n>.yaml     # one item per file
<ws>/.halo/playbooks/<name>.yaml               # one playbook per file
```

**Todo item** — `when` / `title` (required), `note`, `due` (optional), plus
`created`, `by` (the full id of the writing session) and `updated`, keys in
that order. The file number is the id: a new item takes the highest number + 1
(written with `wx`, so two concurrent adds can't share one); `done` deletes the
file and renumbers nothing. A sub-session's items (`<root>><sub>`) land in the
root's folder — a sub-session is short-lived, and its root is what the user
talks to. On Windows a `:` in the id (Slack / Feishu roots) becomes `+` in the
folder name. A file that doesn't parse — bad YAML, missing `when` / `title`, a
non-text field, a `due` `Date.parse` rejects, a `.yaml` not named `<n>.yaml` —
is skipped and reported as unreadable, never fatal. `add` / `update` hold
`due` to more: a plain date (`2026-12-20`, UTC midnight) or an ISO time with
its offset (`2026-12-20T09:00+08:00`, `…Z`); a zone-less time would be read in
whatever zone parses it, so it is refused.

**Playbook** — `name` / `when` / `items` (list of one-line strings) /
`updated`. Names: Unicode letters, digits, `_`, `-`. Creating needs `--when`;
`update <n>` rewrites an item in place (a wrong item is corrected, not
contradicted by a new one). `add` / `update` warn on stderr past 6144 bytes
(`PLAYBOOK_WARN_BYTES`) but still write: `halo notify` caps a text at 8192.

Both commands default to `$HALO_WORKSPACE` / `$HALO_SESSION_ID` (set in every
session's `shell_exec` — server, CLI / TUI, AgentCore), take `-w` / `-s`
otherwise, refuse a directory without `.halo/` ("not a halo workspace"), print
one stderr line + exit 1 on any error. A readonly session's workspace is mounted read-only: writes fail with a
one-line "read-only" error, reads work.

## Turn reminder

**Who qualifies** (`todoReminderFor`, decided when the agent instance is
built): a root session (`parentId === null`) whose build's skill list — the
`activate_skill` list, so a disabled or access-gated `halo` skill is out —
has `halo`, and that isn't a stateless cron fire's one-off session
(`isPerRunSessionId`: `cron-<x>-<base36 ms>` with the suffix within 1h of the
row's `createdAt` — the same rule the admin's `cronRunPrefix` uses; rule
lives in `cron/session-ids.ts`). Stored as `AgentSession.todoReminder`, set in
`ensureSession` / `createSession` and again when an access change rebuilds the
agent. A non-qualifying session never reads the folder.

**When** — only the turn that **wakes** the session:

- `runSession`'s opening turn (`runAgentTurn` `wake: true`), and
- with no opening turn (a report reaching an idle root via `querySession`, the
  drain after `/compact`), the **first** drained batch (`drainQueue(…, wake)`).

Every later batch merged into a running run gets nothing — the session
already has the list from the turn that started the run.

**What** (`renderTodoReminder`) — appended to the end of that turn's text, after
the `[stamp]`ed message and after the sibling-status suffix:

```
[Todo: 2 items in this session's list — `halo todo list` for notes, `halo todo done <id>` once done or no longer relevant]
- #4 rerun the flaky test — when: next wake (due 2026-12-20T09:00+08:00)
- #1 clean up old logs — when: after the release
```

Only due items (no `due`, or `due` reached); each on one line (whitespace
folded), notes left out; at most 10, then `- … N more`; then
`N file(s) unreadable: <names>`. Order: a reached `due` first (earliest
first), then by `updated ?? created`, newest first — what was just written or
touched is what the session is working on. Nothing due and nothing unreadable
→ no note.

**The longest-untouched items.** With that order an old item would never be
seen again once 10 newer ones exist. So of the items the list only counts, the
3 with the oldest `updated ?? created` go after the note, to be settled: do it
if it is small, move it (`update --due`) or leave it, `done` if it no longer
applies — after what the message asks for, never interrupting it. **At most
once per 24 h per session** (`todoStaleAt`), whatever happens to the list or
the history in between; when the 24 h are up and the list is unchanged, they
follow the one-liner below. No age threshold: with 10 items or fewer everything
is in the list and nothing is added.

**Unchanged → one line.** `SessionManager.todoReminders` (root id → the full
text last attached) turns an identical list into `[Todo: N items, unchanged]`.
The entry is dropped whenever the model may no longer see the full one: any
compaction that rebuilds history (LLM, local fallback, context-overflow local
compact), `deleteExchange`, `deleteSession`, and a history re-read after
another process (TUI, `halo cli -s`) wrote the session (`forgetExternalWrite`,
`refreshStaleHistory`) — not a plain release → restore of this process's own
history. The comparison covers the list alone, not the longest-untouched items.
Memory only — a restart just sends the full list (and those items) once more.

The note is part of the turn text, so it lands in history once and is never
rewritten (prompt cache). `normalizeTurnText` strips from the reminder's header
(`\n\n[Todo: <N> item(s)` followed by a space or comma) to the end, so
deleteExchange's text fallback still matches such a turn, while a message that
merely quotes `[Todo: …` keeps its text.

## Playbook list

A playbook nobody opens prevents nothing, and an agent that doesn't know one
exists has no reason to look. So the server tells it which ones there are; the
items stay out until it runs `show`.

**Who** (`playbookNoteFor`, stored as `AgentSession.playbookIndex` at the same
three places as `todoReminder`): any session whose built tool list has
`shell_exec` — roots and sub-sessions, stateless cron fires, with or without
the `halo` skill, at any access level (`show` works read-only). Not the
internal `__…__` agents.

**When** — with a message, whenever the session hasn't seen the current list:
its first message (a sub-session's task included), after the list changed, and
after its history was rebuilt. Not tied to a wake: a batch merged into a
running run carries it too. Unchanged → nothing at all, not even a line.
`SessionManager.playbookNotes` (session id → hash of the text last attached) is
dropped together with the to-do entry (`forgetNotes`), for every session of the
tree where the whole tree is re-read. Memory only: each `halo cli` run is a new
process and gets the list once.

**What** (`renderPlaybookIndex`) — after the message, before a to-do reminder:

```
[Playbooks: 2 in this workspace, each a checklist for one kind of work. Before you start work that matches a "when" below, run `halo playbook show <name>` and follow it. If something goes wrong that a playbook should have prevented, add or fix an item (`halo playbook add` / `update`).]
- db-schema-change — when: changing the database schema (a new table, column or index)
- release — when: cutting a release or bumping the version
```

`when` is folded to one line and cut at 200 characters; the whole note stays
within 4 KB, then `… N more — halo playbook list`. Items are not part of it,
so editing an item doesn't send the list again. No playbook → no note;
unreadable files are left to `halo playbook list`.

It rides on the message rather than the system prompt because the list changes
mid-session: in the prompt every change would invalidate the prompt cache of
the whole history. `normalizeTurnText` strips it by its header
(`\n\n[Playbooks: <N> in this workspace, `), as it does the to-do reminder.

## Cleanup

By path, never from memory:

- **Delete** — `findAndDeleteSessionFile` (session-store.ts) removes a root's
  `todo/<root>/` folder; every delete path (WS `session:delete`, REST, cron
  run prune) goes through it, with or without a live manager. A sub-session
  delete leaves the root's folder.
- **Archive** — doesn't clear it. The only archive path, the `archive_session`
  tool (`archiveSessionTree`), refuses the caller's own root (self-or-ancestor),
  so a sub-tree archive leaves the root's folder; `archiveSessionTree` would
  remove it for a root, but nothing archives one today. A root's to-dos go
  only when it is deleted.

Best-effort (`removeTodoDir` logs `[Todo] …` and carries on): a failure never
blocks the delete. `.halo/todo/` is gitignored (repo `.gitignore` and the
default `.gitignore` `GitManager` writes on init). `.halo/playbooks/` is
workspace content, like `memory/`: that default leaves both tracked, while this
repo's own `.gitignore` leaves both out.

Playbooks are workspace content: nothing removes them but the CLI or a person.

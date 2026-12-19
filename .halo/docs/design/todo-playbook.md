# `halo todo` / `halo playbook` — Design

Two plain-file lists an agent keeps through the `halo` CLI from `shell_exec`,
each with a different home:

- **`halo todo`** — a session's own follow-ups ("after the release I'll clean up
  the logs"). Per root session. The server reminds the session of them at each
  turn that wakes it.
- **`halo playbook`** — what to do on one kind of occasion (pitfalls, tactics,
  a procedure, a review's must-checks). Per workspace. Never injected: an
  agent `show`s one, or a script puts one into `halo notify`.

Both are file work with no server involved: the CLI writes, so they work with
the server down, from `halo cli` / `halo tui`, and by hand. Agents learn them from
the `halo` skill's `commands.md`; `prompts/root/WORKSPACE_MEMORY.md` names them
next to `INSTRUCTIONS.md` / `INDEX.md` / `memory/` as the only long-term places
(memory narrowed to decisions and their reasons).

Code: `packages/server/src/agents/{todo-store,playbook-store}.ts` (the formats —
the one place each lives, imported by the CLI as
`@turmind/halo-server/agents/*`) · `packages/cli/src/{todo,playbook}.ts` ·
reminder in `session-manager.ts` (`todoNote`, `todoReminderFor`).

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
is skipped and reported as unreadable, never fatal.

**Playbook** — `name` / `when` / `items` (list of one-line strings) /
`updated`. Names: Unicode letters, digits, `_`, `-`. Creating needs `--when`;
`update <n>` rewrites an item in place (a wrong item is corrected, not
contradicted by a new one). `add` / `update` warn on stderr past 6144 bytes
(`PLAYBOOK_WARN_BYTES`) but still write: `halo notify` caps a text at 8192.

Both commands default to `$HALO_WORKSPACE` / `$HALO_SESSION_ID` (set in server
`shell_exec`), take `-w` / `-s` otherwise, print one stderr line + exit 1 on any
error. A readonly session's workspace is mounted read-only: writes fail with a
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
[Todo: 2 items in this session's list — `halo todo list` for notes, `halo todo done <id>` once done]
- #1 clean up old logs — when: after the release
- #4 rerun the flaky test — when: next wake (due 2026-12-20T09:00)
```

Only due items (no `due`, or `due` reached); each on one line (whitespace
folded), notes left out; at most 10, then `- … N more`; then
`N file(s) unreadable: <names>`. Nothing due and nothing unreadable → no note.

**Unchanged → one line.** `SessionManager.todoReminders` (root id → the full
text last attached) turns an identical list into `[Todo: N items, unchanged]`.
The entry is dropped whenever the model may no longer see the full one: any
compaction that rebuilds history (LLM, local fallback, context-overflow local
compact), `deleteExchange`, `deleteSession`. Memory only — a restart just sends
the full list once more.

The note is part of the turn text, so it lands in history once and is never
rewritten (prompt cache). `normalizeTurnText` strips `\n\n[Todo: …` to the
end, so deleteExchange's text fallback still matches such a turn.

## Cleanup

By path, never from memory:

- **Delete** — `findAndDeleteSessionFile` (session-store.ts) removes a root's
  `todo/<root>/` folder; every delete path (WS `session:delete`, REST, cron
  run prune) goes through it, with or without a live manager. A sub-session
  delete leaves the root's folder.
- **Archive** — `archiveSessionTree` on a root removes the folder; a sub-tree
  archive leaves it.

Both are best-effort (`removeTodoDir` logs `[Todo] …` and carries on): a
failure never blocks the delete / archive.

Playbooks are workspace content: nothing removes them but the CLI or a person.

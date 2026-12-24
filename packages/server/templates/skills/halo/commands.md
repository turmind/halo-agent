# Halo commands for agents

Three `halo` CLI subcommands an agent runs from `shell_exec`. Inside a server
session `$HALO_WORKSPACE` / `$HALO_SESSION_ID` are set, so no flags are needed;
from anywhere else pass `-w <workspace>` / `-s <session id>`. Each prints one
line on stderr and exits 1 on error; `--help` on each shows every option.

`halo` not found? Windows: `halo.cmd`. macOS desktop app: the app menu's
**Install 'halo' Command in PATH**. npm installs put it on PATH already.

## `halo todo` — things to do later in this session

When you say you'll do something later ("after the release I'll clean up the
logs"), write it down instead of keeping it in mind:

```bash
halo todo add --when "after the release" --title "clean up old logs" [--note "<details>"] [--due "2026-12-20T09:00+08:00"]
halo todo list                 # every item, notes and not-yet-due ones included
halo todo update 3 --note ""   # change only the given fields; "" clears note / due
halo todo done 3               # finished or no longer relevant: the item is removed
```

The list belongs to the root session (a sub-session's items land there). On
each turn that wakes the session, the server appends the due items —
`[Todo: N items …]` — after the incoming message; an unchanged list shows as
one line. It shows up to 10: the ones whose `--due` has passed first, then the
most recently touched. At most once a day it adds the 3 untouched the longest
among the rest: finish what the message asks for first, then settle each — do
it if it is small, otherwise move it with `update --due` or leave it; `done`
if it no longer applies. `--due` takes a date (`2026-12-20`) or an ISO time with its offset
(`2026-12-20T09:00+08:00`, `…Z`) — a time without one is refused; the item
stays out of the reminder until then. When an item is done or no longer
relevant, run `halo todo done <id>`.
Files: `.halo/todo/<session>/<n>.yaml`, plain YAML.

## `halo playbook` — what to do on one kind of occasion

A workspace-wide list per occasion: pitfalls hit, tactics that worked, a
procedure, the must-checks of a review. The server attaches the list —
`[Playbooks: N in this workspace …]`, each name and when it applies — to the
first message of any session with `shell_exec` (sub-sessions too), and again
only when the list changed or a compaction dropped it; the items are never
attached. `show` the matching one before you start that kind of work; add to
it when you learn something it should have told you.

```bash
halo playbook list                                   # names + when each applies
halo playbook show release                           # plain text, numbered items
halo playbook add release "check disk space first" --when "before deploying a release"   # --when only when creating
halo playbook update release 2 "tail the service log, not the app log"   # fix a wrong item in place
halo playbook update release --when "before any deploy"
halo playbook remove release 2
```

Correct a wrong item with `update` rather than adding one that contradicts it.
Items are one line each. Past 6144 bytes `add` / `update` warn: keep a playbook
small enough to fit in one notice (below). Files: `.halo/playbooks/<name>.yaml`.

## `halo notify` — wake a session from a script

```bash
halo notify "<text>"                       # this session
halo notify -s <session id> "<text>"       # another session in this workspace
```

Delivers `[Script notice] <text>`: a new turn when the session is idle, merged
when it's busy. Text is capped at 8192 bytes — put long output in a file and
send the path. Typical use: a background job reporting its end (see the
`shell_exec` description), or a watcher script that stays quiet until
something happens and then sends the matching playbook along:

```bash
halo notify "<what happened>: $(halo playbook show <name>)"
```

`$(…)` is sh / bash; Windows cmd doesn't expand it — run the watcher under a
POSIX shell, or read `halo playbook show` into a variable first.

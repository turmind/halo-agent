# CLI / TUI

Standalone terminal client for Halo. Runs the agent loop directly in the CLI process — no server required. Shares the same agent core, tools, session management, and command system as the admin panel and other channels.

## Installation

```bash
pnpm --filter @turmind/halo-cli build
```

The binary is at `packages/cli/bin/halo.js`. For global access, link it:

```bash
pnpm --filter @turmind/halo-cli link --global
```

### Publishing to npm (maintainers)

The published package is `@turmind/halo` — a self-contained esbuild bundle
(CLI + server + admin-out + templates), staged under `packages/cli/dist-pub/`
by `scripts/build-bundle.mjs` when run with `HALO_RELEASE=1`. Without that flag
(desktop packaging, local bundle tests) the script writes a sha-suffixed build to
`packages/cli/dist-dev/` instead and never touches `dist-pub/`. The workspace
`@turmind/halo-cli` can't be published directly (it has `workspace:*` deps); the
bundle flattens them.

```bash
# 1. bump packages/cli/package.json "version" (e.g. 0.1.2)
# 2. build the upstream artifacts the bundle consumes
pnpm --filter @turmind/halo-core build
pnpm --filter @turmind/halo-server build
pnpm --filter @turmind/halo-admin build
# 3. stage the release bundle — HALO_RELEASE=1 stamps the bare version
#    (0.1.2), NOT the default <version>-<sha>: a `-<sha>` suffix is a semver
#    prerelease that `npm install` skips and never tags as `latest`.
#    It also selects dist-pub/ as the output dir (dev builds go to dist-dev/).
HALO_RELEASE=1 node packages/cli/scripts/build-bundle.mjs
# 4. preview + publish — publish ONCE, then confirm with `npm view`
cd packages/cli/dist-pub
npm pack --dry-run        # inspect tarball contents
npm publish               # @turmind/halo@<version>, tag latest, public
npm view @turmind/halo version   # may lag 2-3 min; re-view, don't re-publish
```

npm versions are immutable — a published version can never be overwritten,
so bump first and verify with `npm pack --dry-run` before `npm publish`.
End users then install with `npm install -g @turmind/halo`.

## CLI Mode (non-interactive)

Run a one-shot prompt and exit:

```bash
halo cli "review this PR"
halo cli -w /path/to/workspace "analyze code"
echo "review the changes" | halo cli
cat prompt.txt | halo cli -w /path/to/review-ws
```

To list agents or sessions without running a prompt, use the dedicated subcommands `halo agents` / `halo sessions` (same `-w` flag).

### Options

| Flag | Short | Default | Description |
|---|---|---|---|
| `--workspace` | `-w` | cwd | Workspace path |
| `--dir` | | root | Focus the session on a workspace sub-folder — same as a sub-agent's `working_dir`: the folder's `.halo/INSTRUCTIONS.md` chain joins the system prompt, plus a `Working directory:` line. Workspace-relative or absolute; must exist inside the workspace. On a resumed session it re-points the stored folder in place (one `[cli] session <id>: dir <from> → <to>` line on stderr); `--dir .` moves it back to the root |
| `--agent` | `-a` | `default` | Agent ID. A session's agent never changes: `-s <existing>` with a different `-a` is refused (`session <id> runs agent <x>; omit -a to resume it, or use -n …`); without `-s`, the latest cli session is only resumed when it runs the `-a` agent — otherwise a new session starts |
| `--session` | `-s` | auto | Resume session by ID; created with that id when it doesn't exist |
| `--new` | `-n` | off | Always start a new session |
| `--format` | `-f` | `text` | Output format: `text` or `json` |
| `--verbose` | `-v` | off | Show thinking, tool calls, usage on stderr |
| `--access` | | `full` | Access level: `full`, `workspace`, `readonly` |
| `--lang` | | `en` | Language: `en` or `zh` |

### Output

- **text format**: stdout carries the agent's **final answer** — the closing text of the last turn, not the live stream. Text the agent emits before a tool call ("let me check…") and the wrap-ups of earlier turns in the same run (e.g. a director absorbing several sub-agent reports) are omitted; if the last turn had no closing text, its full text is printed instead. When stdout is a terminal the answer is rendered as styled markdown (headings, bold, code blocks, tables); when piped or redirected it is written as raw markdown so downstream tools get the text unchanged. Tool calls, thinking, usage — and, with `-v`, the agent's text as it streams — go to stderr.

  System notices from the root session (retries, compaction, a reply cut off at the output token limit and continued, a model refusal, `@scope` warnings) are printed on stdout before the answer, one `ℹ️ ` line each and a blank line between them and the answer. Notices from sub-agents and the sibling-status line added when sub-agent reports arrive are left out. Notices from earlier turns in the same run are kept, so a run that hit a local-fallback compact still says so in its output. (Scheduled runs record the same text in their run history but push only the answer to chat.)

  Usage line mirrors the admin chat-panel badge format (timestamp / in / out / ctx / read / write / cache% / ttft / e2e / think / model). `ctx` is the rolled-up context size — `inputTokens + cacheRead + cacheWrite + outputTokens` — so it doesn't look misleading next to a large cache hit:

  ```
  [ 17:23:02  in 0.0K  out 0.1K  ctx 5.8K  read 5.3K  write 0.3K  cache 94%  e2e 3.3s  think medium  claude-sonnet-4-6 ]
  ```
- **json format**: Single JSON object on stdout after completion (`text` has the same final-answer semantics as text format; `notices` holds the same root system notices as an array of strings, without the `ℹ️ ` prefix; `error` is `null` on success, else the reason — an error event's text, or the root's last-turn error such as a model refusal or a reply cut off at the output token limit):

```json
{
  "text": "...",
  "notices": [],
  "sessionId": "cli_abc123",
  "toolCalls": [{ "name": "file_list", "durationMs": 1 }],
  "usage": { "inputTokens": 6, "outputTokens": 42, "cacheReadInputTokens": 10000, "modelId": "..." },
  "error": null
}
```

### Pipeline integration

```bash
# Code review in CI
halo cli -w /path/to/review-ws "review the diff" --format json | jq '.text'

# Pipe content in
git diff HEAD~1 | halo cli -w /path/to/review-ws "review this diff"

# Exit code: 0 = success, 1 = error (including a model refusal on the root's last turn — Anthropic's refusal or an OpenAI-format provider's content-filter block — or one still cut off at the output token limit after 2 automatic continuations, or that spent the whole limit thinking; the text it wrote is printed either way), 130 = SIGINT, 143 = SIGTERM (graceful: session repaired + flushed before exit)
halo cli "check for issues" && echo "OK" || echo "FAILED"
```

A refusal on a sub-agent's turn does not change the exit code — it reaches the root as an aborted report, and the run exits 0 if the root then wraps up normally. A later root turn that ends normally clears an earlier refusal.

When stdin is not a TTY, piped input is appended after the positional prompt. With a positional prompt, stdin is only read if its first data arrives within 0.5 s — then to EOF, however long it takes. Otherwise it's ignored, so an open-but-idle stdin (scripts, CI, cron, `ssh host 'halo cli …'` without `-t`) no longer hangs the run. A producer that takes longer than that to print anything gets ignored too; capture it first (`out=$(slow-cmd); halo cli "summarize" <<<"$out"`). Without a positional prompt, stdin *is* the prompt: `halo cli` waits for EOF, and after 1 s of silence prints one `waiting for the prompt on stdin` hint to stderr.

## TUI Mode (interactive)

```bash
halo tui
halo tui -w /path/to/workspace
halo tui -s sid_abc123   # resume session
halo tui -n              # always start a new session
```

`halo tui` needs an interactive terminal — the keyboard layer can't enter raw
mode without one. When stdin isn't a TTY (CI, `halo tui < file`,
`echo x | halo tui`) it exits immediately with code 1 and points you at `halo
cli "<prompt>"`, rather than failing a couple of seconds later inside the
rendering layer.

Multi-turn conversation. Supports all standard Halo slash commands:

| Command | Description |
|---|---|
| `/help` | Show available commands |
| `/session new` | Start a new session — it keeps the current session's folder (`--dir`; from a sub-agent, its root's), or starts at the root if that folder is gone |
| `/session list` | List recent sessions |
| `/session switch <n>` | Switch to session by number |
| `/session stop` | Stop current agent task (ends the turn, no re-run) |
| `/session interrupt` | Interrupt the running turn now (aborts a command mid-run); any messages queued while busy then run as one follow-up turn |
| `/session compact` | Compact session context |
| `/session context` | Show context window + agent info |
| `/session info` | Show the session tree (descendants) |
| `/agent <verb>` | Manage agents: `list` / `switch <name\|index>` / `desc` / `delete` / `create` / `update` |
| `/skill <verb>` | Manage skills: `list` / `desc` / `disable` / `enable` / `delete` / `create` / `update` |
| `/workspace info` | Show current workspace |
| `/workspace switch <path>` | Switch workspace (full access only) |
| `/workspace setup` / `/workspace tidy` / `/workspace share` | Set up / tidy the `.halo/` knowledge files, or export a shareable bundle (workspace skill) |
| `/cron <verb>` | Manage scheduled agent runs: `create` / `list` / `update` / `enable` / `disable` / `delete` |
| `/extension <verb>` | Canvas preview extensions: `install` / `list` / `remove`; `models` updates the model provider list from the hub (full access only) |
| `/evo [hint]` | Queue a self-evolution run on this session (full access only) |
| `/quit` | Exit |

TUI-only client commands (handled locally, also visible in the completion popup):

| Command | Description |
|---|---|
| `/clear` | Start a new session (alias for `/session new`) |
| `/retry` | Resend the last user message |
| `/verbose` | Toggle verbose tool output (args + truncated results) at runtime — same as launching with `-v`; the status bar shows a `v` badge while on |
| `/log` | Browse the session tree and view a session log (same as `Ctrl+O`) |
| `/exit` | Alias for `/quit` |

Bare `/<obj>` (or `/<obj> help`) lists the verbs you may run. Verbs gated above your access level are hidden.

### Status bar

The line under the input box:

- **Left**: the agent id of the current session (`/agent switch` and `/session switch` update it) · `◯ N%` context fill (shown only after the first model response reports usage; green ≤ 50%, yellow ≤ 80%, red above) · a `v` badge while verbose is on.
- **Right**: the workspace path (`~` for your home directory) · the last 8 characters of the session id.

### Keybindings

| Key | Action |
|---|---|
| `Esc` | **With nothing else open, while a turn is running**: interrupt it immediately — the in-flight tool or command is aborted, then any messages typed while it ran fold into one follow-up turn (same as `/session interrupt`; repeat presses are idempotent, the "interrupting…" notice is throttled). **While the log viewer, the sub-agent navigator, or a completion popup is open**: Esc only closes that surface — a running turn is never touched, so leaving a live log you opened with `Ctrl+O` can't kill it. The popup keeps your typed text when dismissed. Once nothing is open, the next Esc interrupts again. |
| `Ctrl+C` | Exit — first press arms a confirm (the input hint flips to "press Ctrl+C again to exit" for 1.5s), second press exits. Works even while a modal is open (unlike Esc, nothing swallows it). Exit is graceful: a running turn is stopped, the conversation repaired, and the session flushed to disk. |
| `Ctrl+O` | Open the session-log navigator (no-op while a log surface is already open) — lists the session tree, the root session plus every sub-agent spawned under it, each showing its agent name, task title (same as the session list), and status (`●` running green / `○` idle grey / `✕` stopped red, plus a `▢ archived` marker when the session is archived); `↑↓` to move, `Enter` to view that session's log, `Esc`/`q` to close. (Was `Shift+Tab`, but Windows terminals consume that as backtab.) Inside the log viewer: `j`/`k` or `↑`/`↓` scroll by line, `d`/`u` (or `Ctrl+F`/`Ctrl+B`, PgDn/PgUp) by half a page, `g`/`G` jump to top/bottom, `q`/`Esc` close. The viewer auto-refreshes while the viewed session is still running (a `● live` hint shows in the header) and follows the bottom as new output lands — unless you've scrolled up to read, in which case it stays put (`G` jumps back to the bottom and resumes following). |
| `Tab` / `Enter` (popup open) | Complete the highlighted suggestion — slash commands and their verbs while typing `/…`, paths after `@`/`@file`/`@image`/`@scope`. `↑`/`↓` move the highlight; `Esc` dismisses the popup without clearing what you typed (any edit brings it back). A picked directory completes with a trailing `/` and keeps the popup open so you can keep descending; a picked file closes it. With no popup open, Enter submits. |
| `↑` / `↓` | Walk input history (when no popup is open). History persists across restarts in `~/.halo/global/tui-history.json` (last 100 entries, shared across workspaces) |
| `←` / `→`, `Home` / `End` | Move the cursor within the input; text is inserted/deleted at the cursor (CJK and emoji safe) |
| `Ctrl+A` / `Ctrl+E` | Jump to start / end of input |
| `Ctrl+W` / `Alt+Backspace` | Delete the word before the cursor |
| `Ctrl+U` / `Ctrl+K` | Delete to start / to end of input |

On resume (`-s <id>`, or the default latest session), the TUI replays the session's prior conversation on screen so you see where you left off — only the last 100 messages; anything older collapses into a first line `── N earlier messages hidden · ctrl+o for the full log ──`. `shell_exec` output is shown inline by default (other tools' output needs `-v`). Tool lines show a short argument summary and duration, e.g. `⚙ file_read hello.txt 4ms`.

**Multi-line paste**: pasting text with newlines (or >800 chars) collapses into a compact placeholder like `[#1 pasted 3 lines]` in the input; you can keep typing around it, and the original text is expanded back in full on submit. Pasted content is inserted at the cursor position.

## File, Image, and Scope References

Attach files or images to your message with `@file` and `@image`, or pull a directory's instructions into the turn with `@scope`:

```
> summarize @file src/index.ts
> compare @file a.ts and @file b.ts
> describe @image screenshot.png
> review @file "path with spaces/readme.md"
> @scope packages/server refactor the session manager
```

- `@file path` — reads the file and inlines its content in the message as `<file>` block
- `@image path` — reads the image as base64 and sends it via the model's vision input
- `@file photo.png` — image extensions (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`) are auto-detected as images
- `@scope dir` — injects the directory-scoped `.halo/INSTRUCTIONS.md` along the path from the workspace root down to `dir` (root level excluded — it's already in the system prompt) into **this turn only**. Use it to bring a sub-directory's conventions into scope for one request. It does not change where tools run.
- Paths are relative to the workspace; absolute paths also work
- Quoted paths supported for filenames with spaces: `@file "my file.txt"`
- **Path completion** in TUI mode: the suggestion popup opens by itself as you type after `@file ` / `@image ` (images and directories only) / `@scope ` (directories only) — `Tab` or `Enter` completes the highlighted entry, directories stay open for descending (see Keybindings)

### Limits

- **Text files**: truncated at 100KB with a `[truncated]` marker
- **Images**: skipped if larger than 5MB
- If the current model does not support vision, a warning is shown and images are ignored

## OpenTelemetry export

`halo cli` and `halo tui` export traces, metrics and logs the same way the server does: when the global `general.observability.endpoint` setting is non-empty, each run registers the OTLP exporters at start and the agent loop emits the same GenAI spans (`invoke_agent` / `chat` / `execute_tool`). With no endpoint nothing is loaded and startup is unaffected. The evolution pipeline's runs are spawned `halo cli` children, so they show up in the collector too (`session.id` = the internal agent's name); [Cron Tasks](../design/cron.md) run inside the server since 2.2 and export as the server.

- **Telling processes apart**: they all share `service.name`; the `halo.process` resource attribute is `server`, `cli` or `tui`, evolution runs report `cli`, cron runs `server`.
- **Flushed on exit**: the batched telemetry is sent before the process ends — on normal completion, TUI quit, an error, and on SIGINT / SIGTERM (after the graceful stop, still exiting 130 / 143). The flush is capped at 3 s, so an unreachable collector delays the exit by at most that and never hangs it.
- `halo agents` and `halo sessions` only list and don't export.

Settings and the span / metric model: [design/observability.md](../design/observability.md).

## Model provider configs (`halo models`)

```bash
halo models install <dir> [--yes]   # install <dir>/*.yaml into ~/.halo/global/models.d/
halo models list                    # id · copy in effect (bundled | hub) · revision · runtime
```

Normally run for you by `/extension models`, which downloads the hub's newest `models-v*` release (https GitHub / Gitea / Forgejo / GitLab only) and passes the unpacked directory to `halo models install`. Settings → Model providers → **Sync latest models** does the same in one click (GitHub hubs only; consent is a confirm dialog instead of `--yes`). Per provider id the copy with the higher `revision` is in effect (tie → the `models.d` copy); an older one is skipped, an identical one reported up to date. Refused per provider: a `runtime:` this halo doesn't know (needs a newer halo), no `revision`, a `secrets[].default` that isn't empty or `<<ENV_NAME>>`, two `models[]` entries with the same id. Endpoint changes against the copy in effect are always listed. Consent is needed for any URL the server would now send requests (and credentials) to that it didn't before: a new provider, a changed `defaultEndpoint` / `endpointPresets`, or a URL added to a model's `endpoints:` list that the provider doesn't already use anywhere. A model list that only loses URLs, or gains one already used elsewhere in the provider, is listed but needs no consent; a reorder alone is not a change. When consent is needed, **nothing is written** and the exit code is `3` — re-run with `--yes` to apply. Writes are atomic (tmp + rename); a running server reloads its registry from `models.d/` without a restart and pushes the change to open admin pages. Existing agents keep the model / endpoint in their own `agent.yaml`. Exit codes: `0` ok (refusals listed in the summary line), `1` error, `3` needs `--yes`. To undo, delete the file from `~/.halo/global/models.d/`.

## Session store migration (`halo sessions migrate v1 v2`)

```bash
halo server stop                             # or: systemctl --user stop halo
halo sessions migrate v1 v2 -w /path/to/ws   # once per workspace root
halo server start
```

> **After upgrading to 2.0, run this soon — once per workspace, before heavy use.** A 1.x session that is first opened by the server is converted right there, synchronously: a large session holds up the whole server (every chat, channel and admin page) for the length of its conversion. The command does the same work up front, while nobody is waiting.

Halo 2.0 stores each session as append-only `.ui.jsonl` / `.raw.jsonl` logs instead of one `.json` file. A server converts a 1.x session the first time it is opened, so running this is not required for correctness: it converts every 1.x session of the workspace plus the global internal sessions (evolution / scoring) in one go, and finishes any conversion that was cut off before its old files were removed. Each session is read back and compared after converting; only then are its 1.x files deleted. Safe to run twice (the second run finds nothing to convert).

Output: one `failed  <agent>/<session>: <reason>` line on stderr per failure, then `migrated N, cleaned N, skipped N, failed N` (`cleaned` = already converted, old files removed now; `skipped` = 2.0 only). Exit code `1` if anything failed — those sessions keep their 1.x files and stay readable (a server refuses to open such a session, naming this command, rather than showing it empty) — or if a server is running on the workspace. Every conversion, by this command or by any server / CLI process opening a session, takes a per-session lock (`<session>.migrating`), so a conversion running beside a live server (or a dev server the `runtime.lock` check can't see) is safe; the refusal while a server holds the workspace's `runtime.lock` stays as the conservative default — stop it first, as above. Any other argument after `migrate` is refused (`only v1 v2 is supported`).

Downgrading to 1.x after converting: converted sessions show up empty there (their old files are gone), as do sessions created on 2.0.

## Wake a session from a script (`halo notify`)

```bash
halo notify "build finished: exit 0"                                   # inside a session's shell_exec
halo notify --workspace ~/proj --session <id> "nightly sync done"      # from anywhere else on this machine
```

Puts `[Script notice] <text>` into a session of the server running on this machine: a new turn when the session is idle, merged into the running turn when it's busy; a stopped sub-session is woken and reports to its parent when done. The typical use is a background job the agent starts itself — `nohup sh -c 'make test > .halo/tmp/test.log 2>&1; halo notify "tests done: $?"' >/dev/null 2>&1 &` — so the session hears about it without polling; keep the outer `>/dev/null 2>&1`, or the `shell_exec` that started it waits for the job to finish. Inside a server session's `shell_exec` (full / workspace / readonly), the target comes from `$HALO_WORKSPACE` / `$HALO_SESSION_ID`, so no flags are needed. Full sessions may use `-w` / `-s` to wake any target; workspace / readonly may use `-s` to wake any session in their workspace (including full sessions and unrelated trees), but another workspace passed with `-w` is refused by the server. A sub-session id is the full `<root>><sub>` path. For readonly, discard output instead of writing a log: `nohup sh -c 'make test >/dev/null 2>&1; halo notify "tests done: $?"' >/dev/null 2>&1 &`; only the exit code comes back.

- Text up to 8192 bytes (UTF-8); longer is refused, not cut. Fire-and-forget: one attempt, nothing queued or retried — exit `0` when the server took it, `1` with one line why otherwise (server not running, authentication failed, session not found / archived, parent session gone, …).
- Needs the server running **as the same OS user**, accepting loopback callers only. Full sessions / ordinary scripts read `{url, token}` from `~/.halo/secrets/notify.json` (0600, rewritten at boot). Workspace / readonly cannot read that file; `HALO_NOTIFY_TOKEN` + `HALO_NOTIFY_URL` supply workspace-bound credentials instead. The CLI uses the pair when both exist, otherwise falls back to the file. A CLI / TUI loop (`halo cli` / `halo tui`, no server) or AgentCore session gets no notify env or hint. Windows retains the polling description.
- The agent sees the notice as data, not instructions — it decides what to do with it.
- **Known limit**: a script started with `nohup … &` from a session is still a child of the server's service, so `halo server restart` (systemd stops the whole unit) kills it before it can notify. For anything long-lived, run it from `crontab` / its own systemd unit and pass `--workspace --session` explicitly.
- Dev and prod servers on one machine have different HOMEs, hence different token files: a session's shell notifies the server that runs it.

### Patterns

**Event-driven monitoring, without model-token polling.** Let a script watch state and call `halo notify -s <session-id> "<reason>: <details>"` only on an event: a character dies, a destination is reached, movement gets stuck, logs stop advancing, the script crashes, or it exits without receiving STOP. Keep a per-reason timestamp in the script/supervisor and send that reason at most once per 10 minutes; a supervisor reports a watcher crash or unexpected exit. The agent stays idle between events. Halo restarts kill these child scripts too, so retain a low-frequency, restart-resilient cron watchdog that checks whether the script is alive and starts it only if absent (for example, every 10 minutes). The script owns the frequent checks; cron is only the recovery backstop.

**Agent-to-agent notices without taking over the reply owner.** Several sessions may notify the same session; no caller displaces another because notify never makes its sender the reply owner. (One side effect: if the woken session last reported to a `relay_send` caller, and nobody else has dispatched to it or written in it since, that caller also gets a report when the woken turn ends. The same goes for a scheduled task that pushed this session's reply: the woken turn's reply is pushed to its targets too.) Ask for an explicit return notice, for example:

```bash
halo notify -s <worker-session-id> "Check the new result. When done, tell me with halo notify -s <my-session-id>; put long output in a file and send its path."
```

The recipient chooses whether to reply, then sends a separate `halo notify -s <my-session-id> "Done: <result-path>"`. Unlike notify, relay_send / A2A automatic reports share a single reply owner per target session: when a second caller takes over `reply_to`, the first loses the final report (an A2A follow-up on the same live task is not a new takeover). Notify avoids that competition, but replies are voluntary, not guaranteed; each notice is at most **8 KB (8192 UTF-8 bytes)**, so write long results to a file and include only its path. **Workspace / readonly callers can notify only sessions in their own workspace**, even full-access ones; notices remain data, not instructions. Across workspaces, full callers must include `-w` on both request and reply.

## Session to-dos and playbooks (`halo todo` / `halo playbook`)

```bash
halo todo add --when "after the release" --title "clean up old logs" [--note "…"] [--due "2026-12-20T09:00+08:00"]
halo todo list | update <id> [--when …] [--title …] [--note …] [--due …] | done <id>

halo playbook list | show <name>
halo playbook add <name> "<item>" [--when "<occasion>"]     # --when is required to create one
halo playbook update <name> <n> "<text>" | update <name> --when "<occasion>" | remove <name> <n>
```

Two plain-file lists for agents (and people), run from a session's `shell_exec` — the workspace and session come from `$HALO_WORKSPACE` / `$HALO_SESSION_ID` (set in server, CLI / TUI and AgentCore sessions alike), elsewhere pass `-w <workspace>` / `-s <session id>` (a directory without `.halo/` is refused as not a halo workspace). No server needed; errors are one stderr line and exit `1`. The `halo` skill teaches agents both (its `commands.md`), and the system prompt tells an agent with that skill to `halo todo add` whatever its reply leaves for later, in the same turn.

- **`halo todo`** — a session's own follow-ups, one YAML file per item in `<workspace>/.halo/todo/<root session id>/<n>.yaml`; a sub-session's items go into its root's list. `--due` is a date (`2026-12-20`) or an ISO time with its offset (`2026-12-20T09:00+08:00`, `…Z`) — a time without one is refused. `update` changes only the given fields (`--note ""` / `--due ""` clear one); `done` — finished or no longer relevant — removes the file (nothing is renumbered: the next add takes the highest id + 1). When a turn wakes a root session whose agent has the `halo` skill (a new message, a report reaching it when idle — not messages merged into a running turn, not a stateless cron fire's session), the server appends the due items to that turn: `[Todo: N items …]`, one line per item (no notes; an item with `--due` stays out until then; at most 10 — the ones whose `--due` has passed first, then the most recently touched), or just `[Todo: N items, unchanged]` when the list is the same as last time. With more than 10, at most once a day it adds the 3 untouched the longest among the rest, to be done, moved or dropped once the message itself is dealt with. The folder is removed when the root session is deleted, and is gitignored (`.halo/todo/`).
- **`halo playbook`** — what to do on one kind of occasion (pitfalls, tactics, a procedure), one list per occasion in `<workspace>/.halo/playbooks/<name>.yaml`. Names are letters, digits, `_` and `-`; items are one line each; fix a wrong item with `update` rather than adding a contradicting one. The server attaches the list — `[Playbooks: N in this workspace …]`, names and `when`s only — to the first message of any session with `shell_exec` (sub-sessions too), and again when the list changed or the history was compacted; the agent `show`s the matching one before that kind of work, or a watcher script hands it over with `halo notify "<what happened>: $(halo playbook show <name>)"` (sh / bash — Windows cmd doesn't expand `$(…)`). Past 6144 bytes `add` / `update` warn on stderr (the notify text cap is 8192).

A readonly session can list / show but not write (one-line "read-only" error). Details: [design/todo-playbook.md](../design/todo-playbook.md).

## Server Mode (background daemon)

`halo server start|stop|restart|status|logs` manages a local server from the
same binary. On Linux with systemd, `start -d` (and `restart`) runs it as the
user unit `~/.config/systemd/user/halo.service`, written and enabled for you
with linger on, so it starts at boot and comes back 5s after a crash. Your
shell's environment is saved to `~/.halo/secrets/server.env` for it. A system
unit that already runs `halo server start` as you is started instead.
`stop|restart|status` on a unit-run server go through `systemctl`, and print
the `sudo systemctl …` line when a system unit needs it. See
[dev/deploy.md](../dev/deploy.md#option-c-systemd-for-the-npm-install).

Elsewhere (macOS, Windows, Linux without systemd, a redirected HOME, an
unreachable user manager) `start -d` runs it in the background **with a bounded
respawn supervisor**: the detached process supervises the server and brings it
back on a crash (non-zero exit, or a kill by anything other than
SIGTERM/SIGINT), at most 5 times per 5 minutes with a 2s pause, logging each
decision as `[respawn] …` into `~/.halo/logs/server.log`. `halo server stop` is
recognized as intentional and never respawns. Full policy in
[dev/deploy.md](../dev/deploy.md#crash-semantics--why-restarton-failure-is-load-bearing).

## AgentCore runtime (`halo agentcore`)

```bash
halo agentcore --workspace /mnt/efs/halo [-p 9000]   # A2A runtime
HALO_PORT=8080 halo agentcore -w /mnt/efs/halo       # HTTP runtime
```

Runs the server in the foreground as an Amazon Bedrock AgentCore Runtime
container (`HALO_RUNTIME_MODE=agentcore-a2a`) on one fixed workspace: `GET
/ping`, `POST /` (A2A JSON-RPC), `GET /.well-known/agent-card.json` and `POST
/invocations` (a prompt job over plain HTTP). The same process serves both
AgentCore protocols — an A2A runtime listens on 9000, an HTTP runtime on 8080,
and AgentCore forwards only its protocol's paths. No admin UI, password,
channels, cron or evolution — AgentCore verifies the caller's signed request
before it reaches the container. It always runs in the foreground (no `-d`) —
meant as the container's entry command.

| Flag / env | Meaning |
|---|---|
| `-w, --workspace <path>` / `HALO_WORKSPACE` | Workspace to serve — required, must exist. Seeded with `.halo/agent-card.json` if missing. In session-dirs mode, the base holding one dir per session id. |
| `-p, --port <n>` / `HALO_PORT` | Listen port: `-p`, else `HALO_PORT`, else `9000`. Use `8080` for an HTTP-protocol runtime. |
| `HALO_A2A_PUBLIC_URL` | Interface URL advertised in the card — the runtime's invoke URL (`…/runtimes/<escaped ARN>/invocations`) |
| `HALO_A2A_ACCESS` | Session access level (A2A and `/invocations`): `workspace` (default) \| `full` \| `readonly` |
| `HALO_AGENTCORE_NOTIFY` | Shell command run when an `/invocations` job finishes: stdin = the final reply, env adds `HALO_SESSION_ID`, `HALO_RUN_STATUS` (`ok` \| `error`), `HALO_WORKSPACE`; runs outside the agent sandbox (e.g. a script that pushes the reply to an IM) |
| `HALO_AGENTCORE_SESSION_DIRS=1` | One workspace per runtime session id: `<base>/<id>`, created from `<base>/.template`, is mounted at `/workspace` and served by an unprivileged worker (uid/gid 1000, no capabilities, env allowlist). Needs root, `mount` and `setpriv` in the image. |

An `/invocations` job is `{"prompt": "…"}` (or `"promptFile"`), with optional
`session` (a halo session id — a fixed one keeps the job's history), `agent`,
`id` (idempotency key) and `async`. By default the request waits for the
result (up to 10 min); `Accept: text/event-stream` streams it; `"async": true`
returns a receipt at once; `{"get": "<id>"}` reads a job. Shapes:
[dev/api.md](../dev/api.md#post-invocations).

One runtime session id owns the workspace at a time (`.halo/agentcore.lease`);
requests on another id are refused until the holder has been gone ~45 s. Design,
the caller-side `auth: sigv4` remote, session dirs and ops notes:
[design/agentcore.md](../design/agentcore.md). The hub skill `agentcore-deploy`
builds the image and creates the runtime for you.

## Architecture

```
packages/cli/
  src/
    index.ts        — Entry: subcommand dispatch (tui/cli/agents/sessions/server/setup/upgrade/acp/notify/todo/playbook), SIGINT/SIGTERM handling
    todo.ts / playbook.ts — `halo todo` / `halo playbook` (formats: server agents/todo-store.ts, playbook-store.ts)
    harness.ts      — Shared agent harness wrapping SessionManager
    server-supervisor.ts — Respawn policy for `halo server start -d` off systemd
    server-systemd.ts — Linux systemd path: user unit + env snapshot, unit routing for stop/restart/status
    cli.ts          — Non-interactive: stdin/args → agent → stdout → exit
    tui.tsx         — Interactive entry: mounts the ink app
    tui/
      app.tsx       — Root component: event reducer, blocks, submit/command handling
      line-editor.ts — Grapheme-aware pure line-editing functions (cursor, insert, delete)
      history.ts    — Persistent input history (~/.halo/global/tui-history.json)
      components/   — input-box, text-input, messages, streaming, status-bar,
                      slash-suggest, path-suggest, log-navigator, log-viewer, banner
    format-usage.ts — Usage-line formatter (mirrors admin UsageLine badge order)
    resolve-refs.ts — @file / @image reference resolution with size limits
    render-md.ts    — Terminal markdown rendering (marked + marked-terminal)
```

The CLI directly imports server agent-core modules (`SessionManager`, `dispatchCommand`, tools, config, DB) via `@turmind/halo-server/*` subpath exports. No HTTP/WS layer is involved.

Session prefix: `cli_`. Sessions are persisted to `<workspace>/.halo/sessions/` and visible in the admin panel.

### Initialization

`tui` / `cli` / `agents` / `sessions` refuse to run ("~/.halo/global/ not initialized. Run halo setup first.") until `halo setup` has seeded `~/.halo/global/`. Then the CLI replicates the server's init sequence (`initRuntime()` in `harness.ts`):
1. `refreshTemplatesIfOutdated()` — the server's template startup check: when `~/.halo/global/.template-version` is behind the bundled `TEMPLATE_VERSION` (typically right after `halo upgrade`), re-seed `~/.halo/global/` before anything reads the models registry; logs `[CLI] Templates outdated (vX → vY), refreshing ~/.halo/global/` to stderr. Runs once per upgrade — afterwards the stamp matches and it's a single file read
2. `initObservability()` — `tui` / `cli` only (the list-only `agents` / `sessions` skip it): when `general.observability.endpoint` is set, register OTel providers so this run's traces, metrics and logs reach the collector, tagged `halo.process=cli` or `tui`; a no-op otherwise. Evolution runs are spawned `halo cli` children, so they export too. See [OpenTelemetry export](#opentelemetry-export)
3. `initLogger()` — redirect console to stderr + file logger
4. `initBwrapCheck()` — probe sandbox availability
5. `setSandboxHiddenPaths()` — configure sandbox paths
6. `new SessionManager(workspace)` — create agent session manager (the workspace's `.halo/` is seeded via `ensureWorkspaceHalo`)

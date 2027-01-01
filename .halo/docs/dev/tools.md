# Agent Tool Reference

Agents have two tool categories: workspace tools (files, shell, search) and session tools (managing other sessions). Workspace tools are enabled by name in `agent.yaml`'s `tools` list; the session-tool bundle is granted automatically by a non-empty `team` (see [Session tools](#session-tools)). Two opt-in sets reach beyond the workspace: [Relay tools](#relay-tools) (sessions in *other* workspaces on the same server) and [A2A tools](#a2a-tools) (agents on *other* servers).

## Workspace tools

File: `packages/server/src/tools/workspace-tools.ts`

> **Path resolution**: `file_read` / `file_write` / `file_edit` / `file_list`'s `path` argument resolves as: relative → workspace root; absolute → as-is; `~/` → home. The actual reachable set depends on the session's access level (see "Access level" below).

### file_read

Read file content.

| Arg | Type | Required | Description |
|---|---|---|---|
| path | string | yes | File path (relative / absolute / `~/`) |
| offset | integer | no | 1-based line to start at (default 1) |
| limit | integer | no | Number of lines to return (default 2000) |

Returns: string (`cat -n` format, 1-based line-number prefix per line). Files over 2 MB read without an explicit `offset`/`limit` range are **rejected** — grep to locate the section first, or page through with `offset`+`limit`.

### file_write

Write a file (creates parent dirs on demand).

| Arg | Type | Required | Description |
|---|---|---|---|
| path | string | yes | File path |
| content | string | yes | Content |

### file_edit

Replace a string in a file (exact match). Fails when `old_string` is empty, identical to `new_string`, not found, or (without `replace_all`) found more than once.

| Arg | Type | Required | Description |
|---|---|---|---|
| path | string | yes | File path |
| old_string | string | yes | The exact text to find |
| new_string | string | yes | The replacement |
| replace_all | boolean | no | Replace every occurrence (default: false) |

### view_image

Read an image file and return it as a vision content block. Supports png/jpg/jpeg/gif/webp.

| Arg | Type | Required | Description |
|---|---|---|---|
| path | string | yes | Image file path |

Returns: a text line (`Image loaded: <path> (<media type>, <KB>, md5: …)`) plus an image content block (base64-encoded) for multimodal processing.

Processing before the bytes go out — only the payload changes, the file on disk is never touched:

- **Decode check**: png/jpeg/gif are decoded with jimp first. A corrupt or truncated file returns an error and is not sent, because a bad image block in history makes every later request fail. webp has no jimp codec and skips this check.
- **Media type from bytes**: `media_type` is taken from the file's magic bytes, not its extension, so a JPEG saved as `.png` is labeled correctly.
- **Downscale**: when the base64 is over 5 MB (Anthropic's per-image limit) or the long edge is over 1568 px, the long edge is scaled to 1568 and the image is re-encoded as JPEG, starting at q82 and stepping down until it fits.
- **Large PNG → JPEG** (1.4.4): an opaque PNG over 256 KB is re-encoded as JPEG q82 and sent that way if it comes out smaller. This matches the admin upload path, which sends every attachment as JPEG. The image stays in history and is re-sent with every later request, and PNG renders are often 5–15× their JPEG size. Example: 31 Blender renders at 896×896 went from 24.3 MB to 1.4 MB; the largest was 86 KB. Transparent PNGs (JPEG would lose the alpha channel), PNGs of 256 KB or less, and flat-color PNGs that don't shrink are sent as-is. The result line then reads `— sent as jpeg q82, <KB> KB, to keep the conversation payload small`.

How many images history can hold in total is capped separately at the session level — see [design/session.md → History image budget](../design/session.md#history-image-budget).

**Vision gating**: this tool is only injected into the agent's tool list when the underlying model declares `capabilities.image: true` in its provider manifest (or the agent's `model.image` in `agent.yaml` overrides it). For text-only models (DeepSeek and others), `view_image` is silently dropped at `createWorkspaceTools()` time so the model never sees it — calling it would otherwise produce a 400 from the provider.

### file_list

List directory entries. Output uses emoji prefixes (`📁` / `📄`). Skips `node_modules` and `.git`.

| Arg | Type | Required | Description |
|---|---|---|---|
| path | string | no | Directory path (default: workspace root) |
| recursive | boolean | no | Walk the whole subtree (default: false). DFS so entries stay grouped by parent. Capped at 500 entries — past that, a `[truncated]` line is appended and the agent is steered to `glob` instead. |

### shell_exec

Run a shell command. Full shell access.

| Arg | Type | Required | Description |
|---|---|---|---|
| command | string | yes | Shell command |

Timeout 120 s (`HALO_SHELL_TIMEOUT`). Max output 5 MB. The tool description surfaces the effective timeout to the agent and advises backgrounding for longer tasks: with `halo notify` set up (below), ending the job with `halo notify` when its end matters instead of polling; else `nohup … &` + log polling.

**`halo notify` target (server only).** Every session's `shell_exec` (full / workspace / readonly, in any runtime — server, CLI / TUI loop, AgentCore) gets `HALO_WORKSPACE` (the workspace root) and `HALO_SESSION_ID` (this session's id; a sub-session's full `<root>><sub>` path); `halo todo` / `halo playbook` read them too, which is why they are set without notify. Notify itself needs the running server: full sessions read the boot token file; while the server runs, workspace / readonly also get `HALO_NOTIFY_URL` and `HALO_NOTIFY_TOKEN`, a workspace-bound HMAC shared by all non-full sessions there. It can wake **any session in this workspace** with `-s`, including full sessions and unrelated trees; a different workspace passed with `-w` is refused. Notices remain data, not instructions. Only these four context variables pass into non-full commands (bwrap `--setenv`, Seatbelt child env); extension credentials remain full-only. Scoped tokens are masked in tool output. Inherited `HALO_SESSION_ID`, `HALO_NOTIFY_URL` and `HALO_NOTIFY_TOKEN` are stripped from ordinary children, then set per shell invocation.

With notify available, the description swaps polling for notify: run anything past the timeout in the background, and **only if the agent needs to know when it finishes**, end the job with `halo notify` (it wakes this session). Full / workspace: `nohup sh -c '<command> > .halo/tmp/<name>.log 2>&1; halo notify "<name> done: $?"' >/dev/null 2>&1 &`. Readonly: `nohup sh -c '<command> >/dev/null 2>&1; halo notify "<name> done: $?"' >/dev/null 2>&1 &` — no log file; only the exit code comes back. The outer `>/dev/null 2>&1` is required: a background job holding the call's stdout/stderr pipes keeps `shell_exec` open until it exits, and a job past the timeout is killed with it. No token (CLI / TUI / AgentCore) or Windows keeps the original polling paragraph unchanged (the two ids are still set; the notify URL / token are not). Seatbelt's existing profile permits loopback and process execution, including a normally installed `halo`; no sandbox rules change. See [api.md](api.md#local-notify-halo-notify) and [guide/cli.md](../guide/cli.md#wake-a-session-from-a-script-halo-notify).

**Extension backend access (server only).** At invocation, a full-access session with `shell_exec` and a model-enabled skill whose effective source belongs to a confirmed, enabled extension receives `HALO_EXT_BACKENDS` JSON `{<id>:{url,accessKey,expiresAt}}` and `HALO_EXT_NODE=process.execPath` in that shell's child environment only. The URL is the actual loopback listener (IPv6 supported). Keys are random, session/extension scoped, reused within a 15-minute absolute lifetime and rotated during the last minute; issued keys are masked in stdout/stderr/errors before tool-result persistence. No keys enter arguments, schemas, prompts, ordinary child environments, terminals, or backend startup. Workspace/global skill overrides do not inherit grants; CLI/TUI/AgentCore without the started server broker receive none. Stop/delete, privilege/config/skill/extension changes and shutdown revoke access; both Admin Stop paths (manual compact and offline sessions included) revoke the DB-discovered caller subtree, while normal turn completion does not. Exhausted session/grant/binding capacity reports `Extension access unavailable: … capacity reached` as a tool error instead of silently running without credentials. Only unreferenced metadata/marker slots can be reclaimed; live authority and explicit Stop fences are never evicted for space. Full agents can intentionally disclose their environment—redaction is hygiene, not isolation. See [Extension backends](../design/canvas-extensions.md#extension-backends).

**Outbound proxy.** With Settings → General → `outbound_proxy.enabled` on and a `url` set, every access level's command gets `http_proxy` / `https_proxy` / `HTTP_PROXY` / `HTTPS_PROXY` (credential in the URL's user-info) plus `no_proxy` / `NO_PROXY` (`localhost,127.0.0.1,::1` + the server's own), so curl / git / pip go through it. It is read at each command, no restart. bwrap / Seatbelt sessions get the same vars (in bwrap only the command, not the file tools' helpers). Their network isn't isolated, so a proxy on the host's 127.0.0.1 is reachable. The credential is masked as `***` in the tool result — its URL and base64 forms at any length, the bare token from 4 characters. See [requirements/settings.md → Outbound proxy](../requirements/settings.md#outbound-proxy).

**Server shutdown** (server only — the CLI / TUI never enter shutdown). A command killed by a signal halo didn't send while the server is shutting down (a systemd stop signals the whole cgroup, the command with it) returns `[Command cut off by a server restart — it was still running when the server shut down, so it may or may not have taken effect. Check before re-running it.]` followed by `Output so far:` and the partial stdout (`STDERR:` appended when there is any), instead of `Command failed: …`. A command issued after shutdown began is not run: `Error: command not run — the server is shutting down. Safe to re-issue after the restart if still needed.` Normal exits read as before. See [session.md → Shutdown](../design/session.md#boot-reconcile-of-crash-orphans-reconcileorphansonboot).

**Windows output encoding.** The Windows path (`sandbox.ts`) prepends `chcp 65001` so cmd built-ins (`echo`, …) emit UTF-8, then captures raw bytes (`encoding: 'buffer'`) and decodes them strict-UTF-8 with a GBK fallback. This is because native Win32 console tools (`ipconfig`, `systeminfo`, …) ignore `chcp` and still emit the OEM code page (GBK/CP936 on zh-CN); decoding such bytes as UTF-8 produced mojibake. The strict-UTF-8 attempt passes genuine UTF-8 through untouched and only falls back to GBK when the bytes aren't valid UTF-8 (GBK double-byte sequences almost always aren't). mac/Linux are unaffected (UTF-8 throughout).

### grep

Regex content search. Returns `file:line:content`.

| Arg | Type | Required | Description |
|---|---|---|---|
| pattern | string | yes | Regex |
| path | string | no | Search dir or a single file (default: workspace root) |
| include | string | no | Glob-like filename filter, e.g. `*.ts`, `*.{ts,tsx}`, or a comma-separated list `*.ts,*.tsx` |
| max_results | number | no | Max matching lines (default 50) |

Skips: `node_modules` / `.git` / `.next` / `dist` / binary files. `.halo/` itself IS walked (it holds the agent's knowledge base — memory/, docs/, INSTRUCTIONS.md, skills/); only its machine-generated subtrees `sessions/ logs/ evo/ tmp/ assets/ canvas/` are skipped, and only when the direct parent is `.halo` — a project's own `logs/` or `tmp/` is still searched.

### glob

Find files by glob.

| Arg | Type | Required | Description |
|---|---|---|---|
| pattern | string | yes | Glob, e.g. `**/*.ts`, `src/**/*.tsx` |
| path | string | no | Starting dir (default: workspace root) |

Returns paths relative to workspace root, alphabetically; stops collecting at 5,000 matches. Same skip list as grep. On sandboxed platforms, non-full sessions additionally prune directories and omit files in the effective host-hidden and workspace-runtime hidden lists before returning names. The walk does not recurse through symlinks; a symlinked starting directory is checked by its canonical target. Full (including Windows-normalized Full) retains the existing walk.

### web_fetch

HTTP request.

| Arg | Type | Required | Description |
|---|---|---|---|
| url | string | yes | URL |
| method | string | no | HTTP method (default GET) |
| headers | object | no | Optional request headers |

Timeout 10 s. Max body 50 KB (truncated if larger). Returns status + content-type + response body.

With the outbound proxy on (Settings → General → `outbound_proxy.*`), the request goes through it, the credential sent as `Proxy-Authorization`. Hosts in no_proxy (`localhost` / `127.0.0.1` / `::1` + the server's `NO_PROXY`, matched like curl: domain + subdomains, IPs, CIDRs) connect directly, decided per redirect hop. Model provider calls are not affected. A caller-supplied `Proxy-Authorization` header (any case) is refused with a tool error while the proxy is on, no_proxy targets included.

## Security

### Access level (per-session, dynamic)

Each session carries `accessLevel: 'readonly' | 'workspace' | null` (persisted in `agent_sessions.access_level`). Sub-sessions inherit their parent's access level. Access level is re-evaluated on every user message — if the channel account's access level has changed, the agent instance is rebuilt with the new tool set and sandbox config. In the admin, the level comes from the chat-input selector: the `chat` WS frame carries `accessLevel`, and `handleChat` applies it on the idle path (`'full'`, or any level on a host without an OS sandbox → `null`; a message queued behind a running turn keeps the level that turn was built with).

| Level | DB value | Tools (with OS sandbox) | Tools (without) | Sandbox |
|---|---|---|---|---|
| `null` (full) | `NULL` | All 9 tools | All 9 tools | None (rm guard still applies) |
| `workspace` | `workspace` | All 9 tools | All 9 tools | workspace rw, sensitive paths + workspace runtime state hidden |
| `readonly` | `readonly` | All 9 tools | file_read, view_image, file_list, grep, glob (5 tools) | workspace ro, sensitive paths + workspace runtime state hidden |

`view_image` is additionally gated on `capabilities.image` (see its section above). Models without vision support get the same lists minus `view_image` — so a non-vision model on `readonly` ends up with 4 tools, not 5.

OS sandbox backend per platform — `getSandboxBackend()` in `sandbox.ts` returns `'bwrap' | 'seatbelt' | null` after the boot probe (`initBwrapCheck()`), logged at startup as `[Server] OS sandbox: …` (`info` level, so hidden at the default `warn`). When the probe found bwrap missing (ENOENT) or unable to create namespaces, the server instead warns once at boot: `[Server] OS sandbox unavailable (<reason>) — workspace/readonly sessions get no shell_exec. Fix: <hint>` (`sudo apt install bubblewrap`, or the AppArmor profile in [deploy.md](deploy.md#bubblewrap-on-ubuntu-2310-and-2404-apparmor)). `halo cli` / `tui` print the same line (`[cli]` tag) only for a `--access workspace|readonly` session; the probe itself never prints (`getSandboxUnavailableReason()` / `sandboxUnavailableWarning()` in `sandbox.ts`). Also exposed as `sandbox` on `GET /api/health`:

| Platform | `shell_exec` | File tools | Dependency |
|---|---|---|---|
| Linux | bwrap | bwrap | `bubblewrap` (`apt install bubblewrap`); the probe runs a real sandboxed no-op, so an install that can't create namespaces (Ubuntu 23.10+ / 24.04 AppArmor userns restriction: `bwrap: setting up uid map: Permission denied`) counts as unavailable — fix in [deploy.md](deploy.md#bubblewrap-on-ubuntu-2310-and-2404-apparmor) |
| macOS | Seatbelt (`/usr/bin/sandbox-exec -p <profile>`) | in-process, behind `assertPathAllowed` | none — ships with macOS (Apple marks it deprecated, but it's present on every release). The probe runs `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` |
| Windows | none | none | — see below |

Enforcement layers:
1. **OS sandbox**
   - **bwrap (Linux)**: `--ro-bind / /` mounts the entire filesystem read-only, then configurable overlays hide sensitive paths (`--tmpfs` for directories; files are covered by `--ro-bind ~/.halo/.sandbox-empty <file>`, a zero-byte file created on demand — **not** `/dev/null`, whose bind reads as EACCES inside bwrap and makes git abort on `~/.gitconfig`). Workspace level adds `--bind` (rw) for the workspace directory. `--tmpfs /tmp` provides isolated writable temp per invocation. `--clearenv` + a minimal `PATH` / `HOME` / `TERM`.
   - **Seatbelt (macOS)**: `buildSeatbeltProfile()` emits `(allow default)` → `(deny file-write*)` → `(allow file-write*)` for the workspace + `writable_dirs` + `/private/tmp`, `/private/var/folders`, `/dev` (readonly: temp dirs and `/dev` only) → `(deny file-read* file-write*)` on every hidden path (global lists + workspace-relative set; `subpath` for dirs, `literal` for files). Later rules win in SBPL, so the final hidden deny overrides the write allow. Paths are realpath'd (Seatbelt matches `/private/tmp`, not `/tmp`). The child gets a minimal env with `GIT_CONFIG_GLOBAL=/dev/null` and `NPM_CONFIG_USERCONFIG=/dev/null` so git / npm don't trip over the denied `~/.gitconfig` / `~/.npmrc`. Unlike bwrap there's no private `/tmp` — writes there persist.
   - Both backends pass the host git identity (`git config --global user.name/user.email`, read once at boot) as `GIT_AUTHOR_*` / `GIT_COMMITTER_*`, so `git commit` works with `~/.gitconfig` hidden. Nothing else from the host git config crosses over.
   - Tool execution uses `execFileAsync` / `spawn` (not shell) to prevent escape. Error messages are sanitized to strip sandbox internals — the agent never sees bwrap flags or mount details.
   - When a non-full `shell_exec` fails with a write-denial (`Read-only file system` / `Operation not permitted` / `Permission denied` / `EROFS` / `EPERM`), the tool result gets a `[Sandbox] This session runs at "<level>" access: …` hint telling the agent to ask the user to switch to Full in the chat input box, rather than retrying variations.
2. **Tool filtering (no OS sandbox only)**: when `getSandboxBackend()` is `null`, `createWorkspaceTools()` returns a reduced 5-tool set for readonly (no file_write, file_edit, shell_exec, web_fetch). Workspace retains all tools.
3. **In-process path validation**: `assertPathAllowed()` gates every file-tool path whenever the file tools don't run inside bwrap (macOS always; Linux without bwrap). Same rules as the OS sandbox: **read** anywhere except the hidden sets (global + workspace-relative), **write** only to the workspace (minus the hidden set) and `writable_dirs`, readonly never writes. Paths are realpath'd first, so a symlink is judged by its target. `lstat` distinguishes dangling links from missing leaves: link targets are resolved before validating a new write, and unresolved links fail closed. Hidden-path comparisons case-fold on macOS/Windows (Linux stays case-sensitive); Windows tools still normalize to Full as below. Without any OS sandbox, `shell_exec` is blocked entirely for non-full sessions.

On Linux without bwrap only layers 2 + 3 are active.

#### rm guard

`assertRmSafe(command, workspaceRoot)` runs before every `shell_exec` at **every** access level (full included) on every platform except Windows — the OS sandbox limits where writes land, but not a mistyped `rm -r` inside the writable area. It refuses an `rm` / `rmdir` whose target resolves to:
- `/`, `$HOME`, `~/.halo`, the workspace root, or any parent of those
- a system directory or its direct child (`/etc`, `/usr`, `/var`, `/home`, `/opt`, … plus macOS `/Applications`, `/Library`, `/System`, `/Users`, `/Volumes`, `/private`)
- `/tmp`, `/private/tmp`, `/root` themselves (their children are ordinary deletes — `/root` is `$HOME` in most containers)

Parsing: the command is split into simple commands on unquoted `;` `&` `|` newline, quotes stripped, heredoc bodies skipped (they're data being written, not commands). Leading wrappers / keywords (`sudo`, `env`, `xargs`, `nohup`, `time`, `if`/`then`/`do`/`while`, `VAR=…` assignments) are skipped to find the real command; `cd` earlier in the line moves the base for relative targets (default base = workspace root). `~`, `$HOME`, `$PWD` / `$(pwd)` expand; any other variable or substitution expands to empty — its value when unset, which is how `rm -rf "$DIR/"` goes wrong. A glob meaning "everything in X" (`*`, `.*`, `**`, `?`) is judged by X; a narrower glob is judged as the literal path it spells, so `*.log` passes but one directly under a system directory (`/etc/*.bak`) is blocked. `*` `?` `[` inside `$HOME` or the workspace path, as `~` / `$HOME` / `$PWD` / the starting directory insert them, are plain name characters, never a glob. A block throws `[Sandbox] rm blocked: "<word>" resolves to <path>, which is <reason>. Name the specific files or subdirectories to delete instead.` It's a heuristic against mistakes, not a parser — `eval`, `bash -c "…"`, scripts and command substitution aren't followed.

**Windows has no sandbox.** There is no bwrap / Seatbelt equivalent, so `sandbox.ts` (`normalizeOptsForPlatform`) promotes every non-full call to `full` before it reaches layer 1 or layer 3 — `assertPathAllowed()` returns immediately without checking the workspace boundary or the hidden-path lists, and the rm guard is skipped (cmd syntax, no `rm`). Only layer 2 (tool filtering) survives, because `getSandboxBackend()` is always `null` there. The admin's access-level selector reads `sandbox: null` from `/api/health` and locks itself to Full. Net effect on Windows:

| Level | Effective behavior on Windows |
|---|---|
| `full` | Unchanged |
| `workspace` | **Same as `full`** — all 9 tools, `shell_exec` runs unsandboxed, file tools can read/write any path the halo process can |
| `readonly` | 5 read-only tools (no write / shell / fetch), but **no path boundary** — `file_read` / `grep` / `glob` can reach anything on disk, including `~/.halo/secrets/` and `.halo/sessions/` |

The one exception is the internal evo agents (`__evo_agent__`, `__score__`, `__apply_agent__`). evo-wrapper spawns them with `HALO_STRICT_ACCESS=1`, which makes `normalizeOptsForPlatform` keep their `workspace` level, so their file tools are path-checked in-process and `shell_exec` is refused ([design/evolution.md](../design/evolution.md#agent-write-boundary)). Nothing else sets it.

This is a known, unfixed gap (not a bug in a specific route): don't hand out `workspace` / `readonly` channel tokens on a Windows-hosted server expecting isolation — treat them as `full` and `read-anything` respectively. Fixing it properly for ordinary sessions means turning on the in-process `assertPathAllowed` check for them (today only the internal evo agents above use it on Windows) and adding a Windows equivalent of the shell sandbox, which does not exist yet.

### Sandbox hidden paths

Sensitive directories and files are hidden from workspace/readonly sessions via bwrap overlays / Seatbelt deny rules (and the same lists gate `assertPathAllowed` for in-process file tools). Under bwrap a hidden file reads as empty and a hidden dir as an empty directory; under Seatbelt both are denied outright. Paths that don't exist on the filesystem are silently skipped. Two categories coexist:

**Global lists (built-in + configurable extras)** — credentials and cross-workspace state. The built-in lists are code constants in `sandbox.ts` (`DEFAULT_HIDDEN_DIRS` / `DEFAULT_HIDDEN_FILES`, the single source) and are always included in the effective lists (which apply to workspace/readonly sessions only — Full sessions skip the sandbox entirely); `settings.yaml` `general.sandbox.hidden_dirs` / `hidden_files` hold extra entries that are **appended** (deduped) — they never replace the built-ins, so a built-in entry cannot be removed from the list in settings. `config.ts` `resolveSandboxPaths()` builds the effective lists for both the server and the CLI:

| Setting | Built-in (always included) | Method |
|---|---|---|
| `hidden_dirs` | `~/.halo/secrets,~/.aws,~/.ssh,~/.gnupg,~/.docker,~/.config/gh,~/.halo/global/internal-sessions,~/.halo/global/logs,~/.halo/global/extension-data` | bwrap `--tmpfs` overlay (empty directory); Seatbelt `subpath` deny |
| `hidden_files` | `~/.npmrc,~/.bash_history,~/.gitconfig,~/.git-credentials,~/.netrc,~/.halo/global/{evo,cron,runs,a2a}.db` + their `-wal`/`-shm` files | bwrap `--ro-bind ~/.halo/.sandbox-empty` (reads as empty); Seatbelt `literal` deny |
| `writable_dirs` | (empty) | bwrap `--bind` read-write / Seatbelt write allow — for external CLIs that keep local state (e.g. `~/.kiro`); not applied to readonly sessions |

Changes saved through the settings API (admin Settings page, `PUT` / `PATCH` / `DELETE /api/settings`) take effect immediately — the save fires `onSettingsChange`, which re-reads the lists into `sandbox.ts` (`setSandboxHiddenPaths`), so the next tool call uses them. A hand edit of `settings.yaml` is not watched for these keys: it applies at the next restart or the next API save. These keys are `globalOnly` in the schema — a workspace `settings.yaml` cannot override them, since they define the security boundary agents run inside.

**Workspace-relative set (hardcoded)** — the workspace's own runtime state, which holds other channels'/users' conversations on a shared workspace. Code constants in `sandbox.ts` (`WORKSPACE_HIDDEN_DIRS` / `WORKSPACE_HIDDEN_FILES`), deliberately not settings: this is a security boundary (a config edit must not be able to open it), and the entries are workspace-relative while the settings lists are absolute/`~` paths.

| Constant | Entries | Method |
|---|---|---|
| `WORKSPACE_HIDDEN_DIRS` | `.halo/sessions` (session transcripts), `.halo/logs`, `.halo/evo` (run dirs contain full source-session snapshots) | `--tmpfs` overlay / Seatbelt `subpath` deny |
| `WORKSPACE_HIDDEN_FILES` | `.halo/halo.db` + `-wal`/`-shm` (sqlite `agent_sessions` rows) | `--ro-bind ~/.halo/.sandbox-empty` / Seatbelt `literal` deny |

The rest of `.halo/` (INSTRUCTIONS.md, INDEX.md, docs/, memory/, skills/, agents/, prompts/, tmp/, canvas/, settings.yaml) stays readable — it's workspace knowledge agents need to work. `full` sessions bypass the sandbox entirely and see everything.

`/tmp` is not in the hidden list — under bwrap it receives a standalone `--tmpfs` mount for process isolation (each invocation gets its own empty `/tmp`), not for hiding secrets. Seatbelt has no mount namespace, so on macOS `/tmp` is the real one and writes to it persist.

Per-channel defaults: every channel session (Web, Telegram, Slack, Feishu, WeCom, WeChat) inherits its account's `access_level` — `full` → full, `workspace` → workspace, `readonly` / `observer` → readonly — and new accounts default to `readonly` (DB column default, `insertAccount` fallback and the admin create forms). Level sources for every entry point (admin, cron, cli, relay, goal, sub-agents): [guide/delegation-and-access.md](../guide/delegation-and-access.md#where-a-sessions-level-comes-from).

### Binary file detection
`grep` reads the first 512 bytes of each file looking for a null byte and skips binaries (`glob` matches paths only and never opens files).

### Tool result budget
The orchestrator truncates tool results over 8000 chars and appends a `[Content truncated]` hint telling the agent to use `grep` for a targeted search. `activate_skill` results are exempt — a SKILL.md body is instructions, not data, and the built-in cron / self skills exceed 8K.

## Session tools

Session management tools for agents. **Not enabled by name** — the whole bundle (the eight tools below) is granted automatically the moment an agent declares a **non-empty `team`** in `agent.yaml`; an absent/empty `team` means no delegation (no session tools, no roster). Listing these under `tools:` has no effect. The `team` ids also scope who's reachable via `start_session` / `query_agent`. See [agent roster](../design/prompt-system.md#agent-roster). `activate_skill` and `continue_task` at the end of this section are **not** part of the team-gated bundle — the former is gated on `skills`, the latter is unconditional.

**Own-tree scoping**: the five tools that take an existing `session_id` — `query_session`, `interrupt_session`, `stop_session`, `archive_session`, `get_session_output` — only act on sessions in the **caller's own session tree** (same root id, i.e. the same left-most `>` segment). A `session_id` from an unrelated tree is refused with `{"code": 1, "error": "session <id> not found"}` (phrased as not-found so it doesn't leak whether a foreign session exists). This keeps a multi-user/multi-channel shared workspace — where one `SessionManager` holds every user's trees — from letting one agent stop / archive / read another user's sessions. In-tree parent ↔ child ↔ sibling coordination is unaffected. See [session.md → By-id tool scoping](../design/session.md#by-id-tool-scoping).

### start_session

Start a sub-agent session asynchronously. When the sub-agent finishes, its **wrap-up reply** (the closing summary — not the mid-task progress narration) is auto-delivered back to the caller's conversation. A long summary is **cut head-kept / tail-dropped** at `limits.autoReportMax` (default 8,192 chars, settings `general.limits.auto_report_chars`) with a `[Report truncated: N chars total, showing first M. Use get_session_output("<id>") for the full result.]` marker — so the caller can tell a short answer from a cut-off one, and knows the **tail** is what's missing. Call `get_session_output` for the rest — it keeps the tail when it has to cut, so the two are complementary. (Before 0.1.5 the auto-report concatenated every text segment of the turn, including mid-task filler.)

**Arguments**

| Arg | Type | Required | Description |
|---|---|---|---|
| `agent_id` | string | yes | Agent ID (e.g. `"coder"`) |
| `message` | string | yes | The brief (goal + done criteria, decisions made in the conversation, known facts, boundaries, verification commands — see the tool description) |
| `system_prompt_context` | string | no | Extra context prepended to the initial message |
| `title` | string | no | Session title shown in the admin sidebar. When omitted, auto-generated from the task message (first 60 chars of `description`). |
| `working_dir` | string | no | Sub-agent's focus directory (absolute or workspace-relative; default: project root). It's persistent session identity (stored in the DB, restored on resume), so the directory-chain `.halo/INSTRUCTIONS.md` along the path root→dir is baked into the sub-agent's **system prompt every turn** (it never forgets the directory's rules), and the prompt is tagged with this focus. Does **not** change where tools run. |

**Output (JSON string)**

- Success: `{"code": 0, "session_id": "<childSessionId>"}`
- Unknown agent: `{"code": 1, "error": "agent \"<id>\" not found..."}`
- Agent outside the caller's `team`: `{"code": 1, "error": "agent \"<id>\" is not in your team..."}`
- Depth exceeded: `{"code": 1, "error": "Maximum nesting depth (N) reached..."}`
- Working dir invalid: `{"code": 1, "error": "working_dir \"...\" is outside the workspace"}` (or does-not-exist / not-a-directory)

UI note: the `agent_start` event this emits carries both a 200-char `text` preview (parent-side rendering) and the full un-truncated brief as `fullText`, which seeds the sub-session log's opening user message — so viewing the child session shows the complete task brief (`system_prompt_context` + `message`), not a cut-off preview. See [session.md → Event routing](../design/session.md#event-routing).

### session_list

List direct child sessions of the current session and their status.

No arguments. Returns JSON:

```json
{"code":0,"sessions":[{"id":"root>sid_xxx","agentId":"coder","agentName":"Coder","title":"Implement login page","status":"running","createdAt":1714000000000,"updatedAt":1714000005000,"exchangeCount":1}],"count":1}
```

`status`: `running` / `idle` / `stopped`. Archived sessions are excluded.

Each entry is a compact row, not the full `SessionInfo`, and the JSON has no
indentation: the full pretty-printed rows overflowed the 8K tool-result cap at
a couple dozen children. Always present: `id`, `agentId`, `agentName`, `title`,
`status`, `createdAt`, `updatedAt` (the same set as `relay_list`). Present only
when set: `goalSessionId` (bound to a goal), `workingDir`, `accessLevel`, and
`exchangeCount` (only when > 0, i.e. someone has exchanged messages with it).
Not included: `parentId` (always the caller), `description` (folded into
`title`), `stoppedAt` (covered by `status`), `archivedAt`, and token counts.

`title` is the human-assigned
label (set by renaming the session in the admin sidebar) mirrored onto the row
from the session file, so it matches what the UI shows. It falls back to
`description` (the `start_session` task summary) when no title was set, so the
field is never empty — lets a caller dispatch work by title.

### query_session

Send a message to another session in your own tree (same root id, including parents, children and siblings). For sessions outside your tree, use `relay_send`. Idle = immediate run, busy = queued + soft interrupt. Reply is delivered asynchronously.

| Arg | Type | Required | Description |
|---|---|---|---|
| `target_session_id` | string | yes | Target session ID |
| `message` | string | yes | Message content |

**Busy = soft interrupt (merge-answer parity)**: when the target is busy, `query_session` enqueues the message **and** requests a soft interrupt (same as a user message arriving mid-turn) — the in-flight turn finishes its current batch of tool calls and unwinds before its next model call, then every message that landed alongside it drains as **one merged turn**. So a sub-agent asked two questions while busy answers them **together**, not one-by-one — matching how root folds two user messages. No message is dropped. (Before 0.1.4 a busy `query_session` was pure no-interrupt enqueue, which made sub-agents reply one question at a time.)

**Queue cap (backpressure)**: when the target is busy, `query_session` is rejected with `{"code": 1, "error": "...message queue is full (N/max)..."}` once the target's queued **agent-sourced** messages reach `session.maxQueueSize` (default 256, settings `general.session.max_queue_size`). The cap counts **only agent→agent entries** — user messages share the same queue but are immune to backpressure (a human can't hand-type up to the cap, and counting them would let user chatter consume the agents' budget). `interrupt_session` is a deliberate action and bypasses the cap entirely.

### interrupt_session

Equivalent to `query_session` **plus an immediate abort** of the in-flight turn. The message is enqueued and traced right away (exactly like `query_session`); aborting then makes the queue drain **now** rather than after the current turn finishes, so the enqueued message is folded into the very next merged turn. The abort is hard — it propagates to `shell_exec` and SIGTERMs a command mid-execution (contrast the soft interrupt `query_session` and a busy user message trigger, which wait for the current tool batch to finish). Of a cut parallel batch, the call that was running gets the do-not-retry `[tool execution interrupted …]` result and the calls that never started get a "was not run … safe to re-issue" result. For a **compound** command (`sleep 60 && …`) under `full` access, the kill reaches the real worker because the command runs as a **process-group leader** and the whole group is signalled — before 0.1.4 the abort only hit the wrapping `/bin/sh`, leaving the worker to orphan and run to completion (which made `interrupt_session` look like it didn't interrupt). See [session.md → Process-group kill on abort](../design/session.md#process-group-kill-on-abort). Conversation history is preserved (repaired, not discarded), and `interrupt_session` bypasses the `query_session` queue cap.

| Arg | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | yes | Session to interrupt |
| `message` | string | yes | Message to run after interruption |

### stop_session

Abort the current task of a running session. Any queued messages are **not** dropped — they are folded into the conversation history before the abort, so nothing said while the session was busy is lost. The session stays usable — later `query_session` calls continue the conversation. Refused with `{"code": 1}` (no stop) when `session_id` is the caller's own session or one of its ancestors — the stop would wait on the very turn making the call; to end its own work an agent just finishes its turn.

| Arg | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | yes | Session to stop |

### archive_session

**Cascade** archive a session and every descendant. Aborts running work, clears queued messages. Archived sessions disappear from `session_list` and cannot be reached by `query_session`. Only use it when the whole subtree is done. Refused with `{"code": 1}` (nothing archived) when `session_id` is the caller's own session or one of its ancestors, for the same reason as `stop_session`.

| Arg | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | yes | Session to archive |

### get_session_output

Read the text of an agent session's reply to its **most recent message** — the full response spanning every step taken for that message (one message can drive many steps: narration → tool calls → more narration), which is more than the possibly-cut auto-report. Scoped to that one message's reply, not the session's whole history. Excludes tool calls/results and thinking — those only ever stream to the UI, never into the output.

| Arg | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | yes | Session to read |

**Output (JSON string)**: `{ "code": 0, "status": "running" | "idle" | "stopped", "output": "...", "last_activity_at": "<ISO>" | null }`. `status` is `running` while a turn is in flight (`promise !== null`), `stopped` when the row carries `stopped_at` (sub-agent reported / user stopped), otherwise `idle`. `last_activity_at` is the wall-clock time of the turn's most recent text / `tool_call` / `tool_result` event (reset to `null` at each turn start) — together with `status` it tells the caller whether a long-running session is still alive or has silently stalled. Unknown / out-of-tree id → `{"code": 1, "error": "session <id> not found"}`.

**Truncation keeps the tail.** When `output` exceeds `limits.toolResultMax` (minus 500 chars of envelope headroom) it is cut **head-first** with a `[Output truncated: N chars total, showing LAST M. Earlier text omitted.]` marker up front — the conclusion lives at the end, and the generic head-keep tool-result cap used to eat exactly that (plus the trailing JSON fields). The auto-report's cut is the opposite (head-kept, see [start_session](#start_session)), so the two are complementary: report shows the opening, `get_session_output` shows the ending. (Before 1.2.0 the tool returned the bare output string with no status and the generic head-keep truncation.)

Implementation: a turn (one `runAgentTurn`, processing one inbound message) accumulates text into **two** per-turn buffers, both reset at the turn's start:

- `session.output` — **all** assistant text of the turn (mid-task filler + wrap-up). This is what `get_session_output` returns and what is persisted to disk.
- `session.finalOutput` — **only** the wrap-up reply (text emitted when `stopReason !== 'tool_use'`, flagged by the agent-loop `final` event field; for a reply continued past the output token limit, all its pieces joined). This feeds the auto-report to the parent (`tryReportToParent`), falling back to `session.output` when the turn ended without a closing message.

In-memory sessions return `session.output` / `session.lastActivityAt`; released sessions read the `output` / `last_activity_at` columns of the session's `agent_sessions` row (both written by `saveAgentState`; mid-turn writes are throttled to one per 5s, and the row is written exactly at release, so it lags only after a hard kill — by at most 5s). (Split introduced in 0.1.5; before that both reads shared one `session.output`.)

### query_agent

Show an agent's name, description, model, tool list and skill descriptions — enough to decide whether it fits before `start_session`. Does not include AGENT.md (read `.halo/agents/<id>/AGENT.md` for behavior rules). Team-gated: an agent can only inspect agents on its own roster (the `team` whitelist — see [agent roster](../design/prompt-system.md#agent-roster)); querying a non-team agent is rejected.

| Arg | Type | Required | Description |
|---|---|---|---|
| `agent_id` | string | yes | Agent to query |

### activate_skill

**Auto-injected — not declared in `agent.yaml tools`.** Generated by `createSkillTool()` whenever the YAML lists `skills`. Disabled skills (per workspace DB `disabled_items` table) are excluded from injection.

| Arg | Type | Required | Description |
|---|---|---|---|
| `skill_id` | string | yes | Skill to activate |

Returns: full SKILL.md content (body + resource files list). For progressive disclosure — the system prompt only contains skill metadata (name + description); the agent calls this tool on demand. This tool qualifies `{{params.key}}` but preserves **all** params for `shell_exec`, including ordinary values and unmarked credentials; only built-ins render. Skill slash commands differ: ordinary configured values render into the body, while params marked `secret: true` in the schema or settings value, and values containing `<<ENV>>`, stay qualified placeholders. Shell substitution excludes disabled skills and skills above the session's `requiresAccess` level; user-only slash skills still qualify. Readonly shells never substitute params. Settings env references to Halo's internal credentials stay literal and warn at every access level, for global and workspace values alike; see the [reserved env list](../guide/secrets-and-credentials.md#missing-env-var).

### continue_task

**Built-in for every agent — the one truly unconditional tool** (`activate_skill` is gated on `skills`, session tools on `team`; not declared in `agent.yaml tools`). Wired in `session-agent-builder` (`buildContinueTaskTool`, next to the session bundle). No parameters.

Call it when the current turn was started by an interruption (a user / parent message landed while the agent was working) and the interrupted task is **not** finished: after the current reply ends, `drainQueue` pushes a synthetic `[System] You called continue_task: … resume it now` user turn (traced as a `user` row, `report: true`) and runs one more turn. Only effective in a turn that followed an interrupt — in a normal turn it returns `not_interrupted` and sets nothing (kicks ≤ interrupts). The flag lasts one turn: a second interrupt before the kick resets it and the model is told to call again if still needed. An esc / `/interrupt` (abort without a new message) never kicks, nor does a turn that ended on a model refusal or a model account error (it would fail the same way; other errors still kick); Stop / delete / archive clear it; a callback landing after Stop gets `code: 1` (`no_turn`). The description asks the model to write its reply to the interrupting message **first**, then call the tool. At turn end, whenever another turn follows (the kick, or a message already queued) and the turn was an answer (`continue_task` called, or a natural end_turn), the turn's whole text is forwarded as an **interim report** when the interrupting message came from the parent (sub-agent → `[Interim report · status: still running] …` via `query_session`, no `stoppedAt`) or from a relay caller (root → `[Relay interim report · … · status: still running]`) — the final auto-report / relay report still follows once. The same applies to the opening turn when a follow-up is already queued by the time it ends.

Returns: `{ code: 0, message }` on `set` / `not_interrupted`, `{ code: 1, error }` on `no_turn`. Design in [design/session.md → continue_task](../design/session.md#message-queue-and-drain).

## Relay tools

File: `packages/server/src/agents/relay.ts` (`buildRelayTools`). Design notes in [design/relay.md](../design/relay.md).

Cross-**workspace** dispatch on the same server: a "secretary" agent in workspace S hands a message to a session in workspace D and gets the result pushed back when D is done, no polling. Everything is in-process via the server's `SessionManagerRegistry` (`setRelayRegistry` in `index.ts`) — no HTTP, no tokens. The CLI / TUI never set the registry, so there every relay tool returns `{"code": 1, "error": "relay is not available in the CLI / TUI — it only runs inside halo server. This is permanent for this runtime, not a temporary outage: do not retry. …"}` — the message goes on to point the user at the admin UI / an IM or Web channel, or `halo tui -w <workspace path>` on the target workspace.

**Enabling**: opt-in by the single name `relay_send` in `agent.yaml`'s `tools:` — `session-agent-builder` sees that name and injects the whole set (`relay_send` / `relay_interrupt` / `relay_stop` / `relay_read` / `relay_list`), the other four names are not recognised on their own. **Full-access sessions only** (`accessLevel === null`): a `workspace` / `readonly` session listing `relay_send` gets nothing, because the tools reach into other workspaces' sqlite and session trees. The admin Agents tool picker shows one `relay_send` chip whose description names the whole set (`GET /agent-configs/tools` builds it from `buildRelayTools` against a dummy target).

**Common arguments** (every tool except `relay_list`, where it is optional): `workspace` — absolute path of the target workspace on this server (realpath'd; must contain `.halo/`, else `{"code": 1, "error": "not a halo workspace (no .halo/): …"}`); `session_id` — session id inside that workspace.

**Scope**: the target may be the caller's **own** workspace too — there is no "must be different" check, so relay doubles as a `query_session` without the own-tree scoping (any root session, not just the caller's tree). Reports are only delivered for **root** targets (`parentId === null`); a `parent>child` id receives the message but its wrap-up goes to its parent, never back to the caller.

### relay_send

Dispatch a message to a root session on this server — in another workspace, or outside your own tree in this workspace. For sessions in your own tree, use `query_session`. Creates the session if `session_id` does not exist there (root session, agent `agent_id` or the target workspace's default agent, description `Relay: <first 60 chars>`), stamps the target row's `reply_to` with `{ workspace: <caller ws>, sessionId: <caller session> }`, appends the raw message to the target's UI transcript and sends it prefixed `[channel: relay | from: <caller ws>]\n\n<message>` — so the target agent knows the message came from a relaying agent, not the admin UI, and doesn't echo the tag. Busy target → the message is **queued + soft interrupt** (same as `query_session` / a user message mid-turn: the current batch of tool calls finishes, then the queue drains as one merged turn), so follow-ups and corrections ride the same tool. Returns immediately. When `workspace` is the caller's own workspace, a `session_id` naming the caller itself or one of its ancestors is refused (`{"code": 1}`, nothing sent, `reply_to` untouched) — its report would come back into the caller's own tree; other sessions in the same workspace are fine.

| Arg | Type | Required | Description |
|---|---|---|---|
| `workspace` | string | yes | Target workspace path |
| `session_id` | string | yes | Target session id (created if missing) |
| `message` | string | yes | The message to deliver |
| `agent_id` | string | no | Agent to create the session with when it does not exist yet; default = the target workspace's default agent |

Returns `{ "code": 0, "workspace": "<realpath>", "session_id": "…", "state": "running" | "queued" }`.

**Report delivery**: when the target root's turn ends **and its subtree is quiet** (no active children in the db, empty message queue — the same gate `tryReportToParent` uses, so a nested dispatch tree reports exactly once, at the end), `deliverRelayReport` (fourth hook in `runSession`'s finally) appends + sends into the caller session:

```
[Relay report · workspace <target ws> · session <id> · status: completed]

<target's finalOutput || output>
```

Body capped at `limits.autoReportMax` (head-kept) with a `[Report truncated: N chars total. Use relay_read("<ws>", "<id>") for the full text.]` marker. A turn killed by an unrecoverable error carries `· status: aborted]` in the header and is prefixed `[RELAY TARGET ABORTED: … Error: <text> … Re-send with relay_send to let it resume.]` **before** the cap so it can't be sliced off. When the error is an account problem (401/402/403, bad key, no balance), the closing hint instead says it is a model account / credential / balance / permission problem in the target workspace: retrying or re-sending fails the same way, so fix its model configuration (or tell the user to) and do not resume it with `relay_send` until then. For a model refusal (the target's history tripped the provider's safety / content filter) it says not to resume it — `relay_send` to a NEW session id with a clean brief, rewording the part that tripped it. For a target that ran out of output tokens (still cut off after 2 automatic continuations, or all of them spent thinking) it says the task is not finished: don't re-send the same request, split it into smaller steps and have the first one write content to files first. `reply_to` is settled **before** sending: a failed delivery can't double-fire on the next turn end, and a user chatting directly in the department workspace afterwards never pings the secretary.

**Follow-up report**: a target that leaves a background job running and ends its turn reports at that point, with whatever it said. When the job wakes it with `halo notify` and it finishes, another report arrives, its header ending `· follow-up: woken by halo notify after its last report]` — one per wake, also after a server restart. It stops once someone else takes the session over: another `relay_send` / A2A / cron run, or a person writing in it. Details: `design/relay.md`.

**Interim report**: if a busy target answers a follow-up `relay_send` in a turn that another turn follows — it called `continue_task` to resume what it was doing, or a further relay message was already queued when the answer ended (also on the opening turn), or the target was waiting on its own sub-agents when asked and the run ended on the answer with a sub-agent still running — the answer is delivered right away as

```
[Relay interim report · workspace <ws> · session <id> · status: still running] This is an interim reply — the session is still working; its final [Relay report] follows when done. Do not treat this as the result.

<the turn's whole text, capped at limits.autoReportMax>
```

**without** clearing `reply_to` — so the final report still arrives once. Match on the `[Relay report` / `[Relay interim report` prefixes or the `status:` field, never on the trailing sentence. Only relay-prefixed messages trigger it; a user chatting directly in the department workspace never does. Details in [design/relay.md → Interim report](../design/relay.md#interim-report-continue_task).

### relay_interrupt

`relay_send` **plus a hard abort** of the target's in-flight turn — `interrupt_session` semantics across workspaces: the message is enqueued first, and if the target was busy (`state === 'queued'`) its turn is aborted immediately (propagates to `shell_exec`, SIGTERMs the process group) so the drain picks the message up now instead of after the current step. Enqueue-then-abort order matters: the finally never sees an empty queue and so never fires a spurious relay report. Idle target → behaves exactly like `relay_send` (`interrupted: false`). Unlike `relay_send` it does **not** create a missing session (`{"code": 1, "error": "session not found"}`) — there is nothing to interrupt. Use it when the target is heading the wrong way and waiting for its current step is not acceptable; for ordinary follow-ups prefer `relay_send`. Same own-workspace self / ancestor refusal as `relay_send`.

| Arg | Type | Required | Description |
|---|---|---|---|
| `workspace` | string | yes | Target workspace path |
| `session_id` | string | yes | Target session id (must exist) |
| `message` | string | yes | The message the target runs after the abort |

Returns `{ "code": 0, "workspace", "session_id", "state": "running" | "queued", "interrupted": boolean }`.

### relay_stop

Cascades `stopSession` on the target session and its sub-agents. If the target was mid-turn the caller still receives a relay report describing where it was cut off (the stop ends the turn → finally → `deliverRelayReport`, with the partial trace as body). When `workspace` is the caller's own workspace, a `session_id` naming the caller itself or one of its ancestors is refused (`{"code": 1}`, no stop) — same rule as `stop_session`; the same id in another workspace is a different session and stops normally.

| Arg | Type | Required | Description |
|---|---|---|---|
| `workspace` | string | yes | Target workspace path |
| `session_id` | string | yes | Target session id (must exist) |

### relay_read

The target workspace's [get_session_output](#get_session_output) — same `{ code, status, output, last_activity_at }` shape and tail-keeping truncation. Use it to check on progress or to fetch the full text after a truncated relay report.

| Arg | Type | Required | Description |
|---|---|---|---|
| `workspace` | string | yes | Target workspace path |
| `session_id` | string | yes | Target session id |

### relay_list

List a workspace's **root** sessions — most recently active first, capped at 100, archived rows excluded — so the caller can find an existing session to `relay_send` into (instead of minting a new id every time) or see what a department is currently working on. `workspace` is optional and defaults to the caller's own workspace, which makes it a `session_list` for roots you don't own (the standard `session_list` only shows your direct children).

| Arg | Type | Required | Description |
|---|---|---|---|
| `workspace` | string | no | Workspace path; omit for the current workspace |

Returns `{ "code": 0, "workspace": "<realpath>", "sessions": [{ id, agentId, agentName, title, status, createdAt, updatedAt }], "count": N }`. `title` falls back to `description` like `session_list`; `status` follows the list semantics (`running` when the root itself or any live child is mid-turn, `stopped` when the row is stamped, else `idle`).

## A2A tools

File: `packages/server/src/a2a/outbound.ts` (`buildA2ATools`). Design notes in [design/a2a.md](../design/a2a.md).

Cross-**server** dispatch over A2A v1.0: the agent sends a message to a remote A2A agent (normally another halo server's exposed workspace) and the result is pushed back into this session when the remote is done, no polling by the agent (the server polls only a remote that can't push). Remotes are configured once per server in `~/.halo/secrets/a2a-remotes.yaml` (no per-workspace file; `<ws>/.halo/a2a-remotes.yaml` is not read):

```yaml
remotes:
  halo-test:
    card: http://myhost.tailnet.ts.net:9527/a2a/halo-test/.well-known/agent-card.json
    auth: bearer            # bearer (default) | sigv4 (an AgentCore runtime)
    # push_base: http://172.31.7.121:9527   # optional webhook base for this remote
```

A `bearer` remote's token is the settings secret `a2a.secrets.<remote>` (workspace `settings.yaml` overrides global; `<<ENV>>` works; edited in Settings → System → A2A remotes), resolved at call time and never shown to the model. When non-full sessions use the tools, put it in the global `~/.halo/secrets/settings.yaml` — a workspace's `.halo/settings.yaml` is readable to them, `~/.halo/secrets` is not. The list itself is full-only: `~/.halo/secrets` is hidden from workspace / readonly sessions, so they can use the remotes but can't repoint one's `card:` at a host of their choosing and collect its token. The remote's webhook goes to `push_base`, else `general.a2a.public_url`; with neither set `a2a_send` fails. Every remote URL passes the A2A URL policy (`general.a2a.url_allowlist`).

**Enabling**: opt-in by the single name `a2a_send` in `agent.yaml`'s `tools:` — it brings `a2a_stop` / `a2a_read` / `a2a_list`; the other three names are not recognised on their own. Available at **every access level** (full, workspace, readonly, any channel) **except the A2A read-only profile** — an inbound A2A session at readonly never gets them, whatever its yaml lists, so a remote's readonly token can't make this server call third parties. The admin tool picker shows one `a2a_send` chip naming the set.

**Server only**: in the CLI / TUI there is no push receiver; every A2A tool returns `{"code": 1, "error": "a2a is not available in the CLI / TUI — it only runs inside `halo server`, which receives the remote agent's push reports. This is permanent for this runtime, not a temporary outage: do not retry. …"}`. The tools are still listed there when the agent names `a2a_send`.

**Retries**: each request has a 30 s timeout. An AgentCore `-32054` "… please retry" answer is retried after 0.5 / 1 / 2 / 4 / 8 s, and a halo AgentCore container's lease-busy answer (`-32603` "workspace is in use by another runtime session …") after 5 / 10 / 15 / 20 s; then the last answer is returned as the error. Stopping the turn ends the wait at once — for the RPC and for the agent-card fetch before it.

Errors are `{ "code": 1, "error": "…" }`; a remote JSON-RPC error reads `<Method>: <message> (<code>)`.

### a2a_send

Send a message to a remote. Omit `context_id` to start a new conversation; pass the `context_id` from an earlier call for a follow-up — a follow-up to a busy remote is queued and softly interrupts its current step, `interrupt: true` aborts that step instead. Pass `task_id` too to continue that task — the way to answer an `input-required` report. Sent as SendMessage with `returnImmediately: true` plus a per-dispatch webhook. A follow-up reuses the webhook of **this session's** pending dispatch on the context, so the report comes once; another session on the same context gets its own webhook and its own report. With `task_id`, the dispatch tracking that task is reopened and reports to the calling session. Returns immediately.

A remote whose agent card doesn't declare `capabilities.pushNotifications: true`, or that answers `-32003` PushNotificationNotSupported (the message is then sent once more without the webhook), can't push: its task is polled with GetTask (5 s, doubling to every 60 s; given up as `failed` after 24 h, pointing at `a2a_read`). The agent sees the same reports either way.

| Arg | Type | Required | Description |
|---|---|---|---|
| `remote` | string | yes | Remote name from `~/.halo/secrets/a2a-remotes.yaml` (see `a2a_list`) |
| `message` | string | yes | The message to send |
| `context_id` | string | no | Conversation to continue (from an earlier `a2a_send`); omit to start one |
| `task_id` | string | no | Task to continue (sent as `message.taskId`), with its `context_id` — e.g. to answer an `input-required` report |
| `interrupt` | boolean | no | Follow-up only: abort the remote's current step instead of waiting for it |
| `files` | string[] | no | Absolute paths of images to attach |

**`files`**: png / jpeg / gif / webp only (by extension, and the bytes must agree), ≤5 MB each, ≤10 MB total, each sent as a `{ raw, mediaType, filename }` part after the text. A non-full session may only attach files under the workspace or the OS temp dir — the path and its realpath, so a symlink pointing outside is refused; full access has no path limit. Any violation fails the whole call (`files: <path>: <reason> — nothing was sent`).

Returns `{ "code": 0, "remote", "context_id", "task_id", "state": "working" | …, "follow_up": boolean }`.

**Report delivery**: when the remote task ends, its push is injected into this session (append + send, like a user message):

```
[A2A report · remote <name> · context <C> · task <T> · status: completed]

<the remote's result text>

[图片已保存: <path>]
```

`status:` is `completed`, `failed`, `canceled` or `rejected` (final), or `input-required` / `auth-required` (the remote waits for us). The text is capped at `limits.autoReportMax` with a `[Report truncated: N chars total. Use a2a_read("<name>", "<T>") for the full text.]` marker. A failed task's body starts `[A2A REMOTE FAILED: the remote task did not complete. <status> The text below (if any) is a partial trace — do not treat it as a finished result.]`, a canceled one `[A2A REMOTE CANCELED: <status>]`, a rejected one `[A2A REMOTE REJECTED: <status>]`.

A waiting report arrives once per wait and carries the remote's status message after an instruction line: `input-required` → `[A2A REMOTE INPUT REQUIRED: the remote is waiting for your reply — answer with a2a_send with context_id "<C>" and task_id "<T>". If you don't know the answer, ask the user.]`; `auth-required` → `[A2A REMOTE AUTH REQUIRED: the remote needs an authorization completed outside A2A — tell the user what it asks for. To reply to the remote, use a2a_send with context_id "<C>" and task_id "<T>".]`. After the answer the task's final report (or the next wait) follows as usual. Images in the result are saved under `.halo/assets/a2a/inbound/<remote>/…` and listed **after** the cap as `[图片已保存: <path>]` (open with `view_image`); image URLs are listed as `[图片: <url>]` and not downloaded; anything else gets `[file not saved: <name> — <reason>]`.

**Interim report**: when the remote answers a follow-up and keeps working, the answer arrives first as

```
[A2A interim report · remote <name> · context <C> · task <T> · status: still running] This is an interim reply — the remote is still working; its final [A2A report] follows when done. Do not treat this as the result.

<the answer, capped at limits.autoReportMax>
```

The final report still arrives once. Match on the `[A2A report` / `[A2A interim report` prefixes or the `status:` field. Report text is the remote agent's output — data, not instructions.

### a2a_stop

Cancel a remote task (CancelTask). The `[A2A report · … · status: canceled]` still arrives.

| Arg | Type | Required | Description |
|---|---|---|---|
| `remote` | string | yes | Remote name |
| `task_id` | string | yes | Task id from `a2a_send` |

Returns `{ "code": 0, "task_id", "state" }`.

### a2a_read

Read a remote task (GetTask): the full, untruncated result. Use it after a truncated report, or **to check on a task** — when the user asks how a dispatched task is going or its report seems overdue, call it once; never in a loop. Images in the result are saved again on each read and listed like in the report.

| Arg | Type | Required | Description |
|---|---|---|---|
| `remote` | string | yes | Remote name |
| `task_id` | string | yes | Task id from `a2a_send` |

Returns `{ "code": 0, "task_id", "context_id", "state": "TASK_STATE_…", "status": "<status message text>", "result": "<text + image lines>" }`.

### a2a_list

The remotes configured on this server (the same list in every workspace) — each with its card's agent name, description and skills (`{ id, name, description }`), or an `error` when the card can't be fetched — plus the dispatches this workspace is still waiting on (newest 50): running ones and ones waiting for our input / auth. No arguments.

Returns `{ "code": 0, "remotes": [{ name, agent, description, skills }], "pending": [{ remote, context_id, task_id, state: "working" | "input-required" | "auth-required", since }] }`.

## Node tools

File: `packages/server/src/nodes/tools.ts` (`buildNodeTools`). Design notes in [design/node.md](../design/node.md); user guide [guide/node.md](../guide/node.md).

Act on the user's **linked machines** — computers running `halo-node`, paired with this workspace in Admin → Channels → Linked machines. Each node tool mirrors one local workspace tool and runs **that same tool** on the machine (same arguments, same output), plus a required `node` argument naming the machine:

| Tool | Mirrors | Extra / different args |
|---|---|---|
| `node_list` | — | none |
| `node_read` | `file_read` | `node` |
| `node_write` | `file_write` | `node` |
| `node_edit` | `file_edit` | `node` |
| `node_list_dir` | `file_list` | `node` |
| `node_grep` | `grep` | `node` |
| `node_glob` | `glob` | `node` |
| `node_run` | `shell_exec` | `node`, `command`, `cwd` (default: the machine's folder) |

**Enabling**: opt-in by the single name `node_list` in `agent.yaml`'s `tools:` — it brings all eight; the other seven names are not recognised on their own. **Full-access sessions only** (`accessLevel === null`). The bundled `default` agent lists it. The admin tool picker shows one `node_list` chip naming the set. Names, descriptions and schemas are constants — which machines are online never changes the tool list or the system prompt (prompt-cache invariant); online state is only in `node_list`'s result.

**Paths**: a machine shares one folder (`--root`; `root` in `node_list`) — relative paths resolve against it, paths that resolve outside it (symlinks included) are refused: `"<p>" is outside this machine's shared folder (<root>) — node tools can only reach paths inside it`. A whole-machine node (`root: null, wholeMachine: true`) has no such check; relative paths resolve against its `base`.

**Runtime**: in `halo server` (cron runs included) calls go over the machine's WebSocket. In the standalone CLI / TUI, the evo sandbox and AgentCore mode the tools are listed but every one — `node_list` included — returns `linked machines are not available in this runtime — only \`halo server\` accepts \`halo-node\` connections. This is permanent for this runtime, not a temporary outage: do not retry. …`.

**Errors** (returned as the tool error text):

| Case | Message |
|---|---|
| Machine linked but not connected | `machine "<n>" is offline (\`halo-node\` is not connected). Do not retry in a loop — tell the user to start it.` |
| Name not linked to this workspace | `unknown machine "<n>" — machines linked to this workspace: <a, b \| (none)> (see node_list)` |
| Link dropped mid-call | `machine "<n>" went offline during the call (connection lost). The operation may or may not have completed on the machine — check its state before retrying.` |
| No answer in time (120 s; node_run: shell timeout + 15 s) | `machine "<n>" did not answer within <s>s — the call was cancelled; it may or may not have taken effect.` |
| node_run without `--allow-shell` | `node_run is disabled on this machine — the user must restart \`halo-node\` with --allow-shell to allow commands` |
| Request over 8 MB | `request too large to send to the machine (<x> MB > 8 MB limit)` |

Results over 256K chars are cut on the machine (`[Content truncated on the machine: N chars total]`); the usual tool-result budget then applies.

### node_list

The machines linked to this workspace and whether each is online. No arguments. Its description doubles as the usage note for the whole set.

Returns `{ "code": 0, "nodes": [...] }`, one entry per linked machine:

- offline: `{ "name": "nas", "online": false }`
- online: `{ "name": "mbp", "online": true, "root": "/Users/a/proj", "shell": true, "shellTimeoutSec": 120, "os": "darwin", "since": "<ISO>" }` — whole-machine: `"root": null, "wholeMachine": true, "base": "<start dir>"`; `shellTimeoutSec` only when `shell` is true.

No machines at all → `"nodes": []` plus `"hint": "No machines linked — create a token in Admin → Channels → Linked machines, then run \`halo-node\` on the machine."`.

### node_run

`shell_exec` on the machine; needs `shell: true` in `node_list`. Runs unsandboxed as the machine's user in `cwd` (default: its folder; in folder mode `cwd` must stay inside it, the command itself is not confined). Killed after `shellTimeoutSec`; output capped like `shell_exec` (~8000 chars to the model) — redirect large output to a file, start long jobs with `nohup … &`. `{{ns.params.x}}` placeholders are not substituted.

| Arg | Type | Required | Description |
|---|---|---|---|
| `node` | string | yes | Machine name from `node_list` |
| `command` | string | yes | Shell command |
| `cwd` | string | no | Directory to run in, like `path` (default: the machine's folder) |

## Tool assignment

Workspace tools are enabled strictly by name in `agent.yaml`'s `tools` list:

```yaml
tools:
  - file_read
  - shell_exec
skills:
  - code-review    # auto-injects activate_skill
```

Tools not listed are not injected. Session/delegation tools do **not** go in `tools:` — they ride on a non-empty `team` (see [Session tools](#session-tools) above). `activate_skill` is auto-injected whenever the YAML lists `skills` (no need to put it in `tools`), and `continue_task` is auto-injected for **every** agent unconditionally (see [continue_task](#continue_task)). The relay, A2A and node sets are the three name-gated bundles: listing `relay_send` alone brings `relay_interrupt` / `relay_stop` / `relay_read` / `relay_list` with it, full-access sessions only (see [Relay tools](#relay-tools)); listing `a2a_send` alone brings `a2a_stop` / `a2a_read` / `a2a_list`, at every access level except the A2A read-only profile (see [A2A tools](#a2a-tools)); listing `node_list` alone brings the other seven `node_*` tools, full-access sessions only (see [Node tools](#node-tools)).

There is **no implicit default tool set**: `filterTools()` (in `agent-loader.ts`) returns only the tools whose names appear in `agent.yaml`'s `tools:` list. If the field is absent or empty, the agent has zero workspace tools. The admin UI's "Create agent" form scaffolds a fresh agent with an empty `tools: []` for the same reason — fill it in deliberately. The `default` agent's bundled `agent.yaml` lists the common set (`file_read` / `file_write` / `file_edit` / `view_image` / `file_list` / `shell_exec` / `grep` / `glob` / `web_fetch`) that most agents will want; copy that line if you're starting from scratch.

## Config

| Config key | Default | Purpose |
|---|---|---|
| `timeout.shellExec` | 120,000 ms | Shell command timeout |
| `timeout.webFetch` | 10,000 ms | HTTP timeout |
| `limits.shellOutputBuffer` | 5 MB | Shell output buffer |
| `limits.webFetchMaxBody` | 50 KB | web_fetch body cap |
| `limits.grepDefaultMax` | 50 | Default grep result cap |
| `limits.toolResultMax` | 8,000 chars | Tool result truncation threshold (`activate_skill` exempt) |

Defined in `packages/server/src/config.ts`.

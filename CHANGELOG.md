# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [2.5.9] - 2027-01-02

### Added

- The admin UI is fully in Chinese and English. The file menu, source control, editor, previews, evolution, pickers, session lists and error lines that were still hard-coded English now follow Settings → General → `language`, and the existing Chinese wording was made consistent. The desktop splash, setup window, menus and native dialogs follow the system language. Monaco's own menus and server API errors remain in English.
- System notices follow the same setting: retries, compaction, output limit, model refusals, sub-agent status, `@scope` warnings and the admin's compact / delete / queue replies. So do the slash-command descriptions in the admin; chat channels use the channel account's own language. WeChat QR login messages, previously Chinese only, are available in English. Existing chat history is not converted, and text sent to the model is unchanged.
- New models: GLM-5.4, MiniMax M4, Kimi K3.2 Flash (Moonshot and Bedrock), Gemini 4 Helium, Doubao Seed 2.2 Turbo, Qwen4 35B A3B and MiMo v2.6 Pro UltraSpeed (pay-as-you-go endpoint only). The `anthropic` provider also lists Claude Opus 5.6, Sonnet 5.6, Fable 5.2 and Haiku 5.5; these four follow the official docs and were not tested live.
- Effort levels for MiniMax M3.1 Flash (low to max) and Kimi K3 (low / high / max).
- Image input for Hunyuan Hy4 and Hy4.1 Flash, Doubao Seed 2.0 (pro / lite / mini) and Gemini 3.8 Flash.

### Changed

- Qwen4 and Qwen3.8: the output limit goes from 16K to 64K tokens.
- Bundled guides and references cover the above. Template v149.

### Removed

- Models their vendors have shut down: MiniMax M2.7 and M2.7 Highspeed, Kimi K2.7 Code, K2.7 Code Highspeed and K2.6, Hunyuan Hy4 preview, Doubao Seed 2.0 Code preview. Agents still set to one of these need another model.

### Fixed

- DeepSeek: the maxTokens setting had no effect. Halo sent it as `max_completion_tokens`, which the API silently ignores, so its own defaults applied: 8K without thinking, 64K with, 128K at effort max. It is now sent as `max_tokens`, and the default for both DeepSeek models goes from 64K to 128K so that no mode gets less than before.
- Kimi K3 models always ran at max effort, whatever level was selected. The selected level is now sent, so an agent saved with high now runs at high.
- Gemini 4: effort xhigh was dropped and the model ran at high. It is now sent, so those agents think longer and use more tokens.
- Hunyuan: images were never sent to the model, even for models listed as supporting them.
- The "Compacting context…" line stops spinning when the compaction ends.
- The notice after a failed conversation repair named a command that does not exist (`/new`); it now says `/session new`.
- Evolution filter labels overlapped in English.

## [2.5.8] - 2027-01-01

### Changed

- The automatic continuation added in 2.5.7 is removed. A reply cut off at the model's output token limit now ends the turn after that one model call, and the chat says so: send a message to continue from what was written, or raise maxTokens in the agent's model settings. A response that spent the whole limit on thinking stops the same way, with its own notice, as in 2.5.7. What 2.5.7 changed in reporting stays: the parent agent, relay, goal or A2A caller is told the task is not finished, a scheduled task pushes whatever was written, and `halo cli` exits 1.
- The bundled tools reference covers the above. Template v147.

## [2.5.7] - 2027-01-01

### Added

- A reply cut off at the model's output token limit now continues automatically. Halo goes on in the same turn, up to twice in a row (the count starts over once a tool has run), and delivers the pieces as one reply; the chat shows a line for each continuation. A response that spent the whole limit on thinking is not continued: the turn stops there, and the chat says which settings to change (maxTokens, thinking effort or the model).

### Changed

- `halo cli` exits 1 when a reply ends cut off at the output token limit (still cut off after the continuations, or all thinking). Whatever was written is printed as before.
- OpenTelemetry packages updated to 2.12.2 / 0.223.3. This is a precaution: the release includes upstream fixes for GHSA-773w-m6cf-ww8g and GHSA-qrww-3xmv-qhgm, in features Halo does not use (parsing incoming baggage headers, host resource detection).
- The bundled cron skill and tools reference cover the above and the scheduled-task fix below. Template v146.

### Fixed

- A session cut off at the output token limit was reported as `completed`, often with `(no output)`, so the caller sent the same request again. When it ends cut off, the parent agent, relay, goal or A2A caller is now told that the task is not finished and should be split up. A scheduled task pushes whatever was written and fails only if there was nothing.
- Scheduled tasks: when a run leaves a background job behind and the job wakes the session with `halo notify`, the reply of that turn is now pushed to the task's targets too and added to the same run record. Before, only the first "it's running" message was sent. This also works after a server restart, and ends when someone writes in the session, stops it, or something else takes it over.
- The desktop app now ships exactly the dependency versions in `pnpm-lock.yaml`, transitive ones included. Both bundled runtimes used to re-resolve version ranges at packaging time, so versions depended on the day and the registry mirror, and the lockfile's security floors were not enforced. Packaging now fails if any bundled package is not in the lockfile.

## [2.5.6] - 2027-01-01

### Changed

- Layout and sizes are kept per workspace: stacked or three columns, the canvas / chat split, the sidebar width, the session and terminal lists (width, collapsed) and the chat / terminal split view. They used to be shared by every workspace in the browser. A workspace opened for the first time starts from the latest sizes set anywhere, so existing ones carry over; after that, adjusting one never changes another.
- Three columns (files | chat | canvas) are the default layout. If you never used the layout button, upgrading moves you from the stacked layout to three columns; the button at the top right of the chat / terminal bar switches back.
- The canvas folds away while no tab is open, in both layouts, and the chat takes its place. Opening a file, an extension or the face brings it back at the size it had.
- Bundled guides cover the above. Template v145.

### Fixed

- The sidebar width of Explorer and Sessions went back to the default on every reload. It is now kept.
- A session dispatched with `relay_send` that left a background job running reported "it's running" as its final result, and what it produced after the job's `halo notify` woke it never reached the dispatcher. Each such wake now sends another `[Relay report · …]`, marked follow-up, until someone else dispatches to the session or a person writes in it. Survives a server restart.

## [2.5.5] - 2027-01-01

### Added

- Three-column layout: a button on the chat / terminal bar puts Chat and Terminal between the file tree and the canvas (was: always below it), and back. Each layout keeps its own widths, and switching reloads nothing. In three columns the session list and the terminal list are rows of tabs on top; the session row has "+" and a dropdown with the full list. Desktop layout only; stacked stays the default.
- The canvas can move to a second window, for two screens: Cmd/Ctrl+Enter or the button on the canvas header, and the same (or closing the window) to bring it back. Tabs, split panes and unsaved text move along; the file tree and the chat stay in the main window. Chrome / Edge place it on the other screen (HTTPS or localhost, needs the window-management permission), the desktop app opens it full screen there, Safari / Firefox open a window to drag over. An extension that is recording, busy or has unsaved edits blocks the move.

### Changed

- The recent-workspaces list keeps 20 entries (was 8) and grows to 70% of the window height before it scrolls.
- Bundled guides cover the new layout and the second window. Template v144.

### Fixed

- Esc while the agent is still thinking left no trace in the chat, so the session looked stuck. It now shows "⏸ Interrupted — send a message to continue", or that the queued messages are being processed, in the UI language.

## [2.5.4] - 2026-12-24

### Changed

- The system prompt's `halo todo` rule moves out of the workspace-memory table into a paragraph of its own: whatever a reply says will be done later, or leaves waiting on a person, a release or a result, goes into `halo todo add` in the same turn, before the reply. Template v143.

### Security

- es-toolkit 1.54.0 (used by mermaid in the admin): GHSA-mc5p-3gj7-h877.

## [2.5.3] - 2026-12-24

### Added

- Playbooks are announced to the agents that can use them: any session with `shell_exec` — sub-sessions and stateless cron runs included, whatever its skills — gets the workspace's playbook names and when each applies attached to its first message, and again only when the list changed or its history was compacted. The items stay out until the agent runs `halo playbook show <name>`.

### Changed

- The `halo todo` reminder lists items whose `--due` has passed first, then the most recently touched (was: by number), still up to 10. With more than 10, at most once a day per session it adds the 3 longest-untouched of the rest, to be done, moved or dropped after the current message is dealt with. Its header and the docs say `done` is also for items that are no longer relevant. Template v142.

### Security

- mammoth 1.12.3 (docx preview in the admin): GHSA-fp33-4hh4-xjj5.

## [2.5.2] - 2026-12-22

### Added

- Models: Claude Opus 5.6 / Sonnet 5.6 (`global.anthropic.claude-{opus,sonnet}-5-6`) on the Bedrock Invoke provider — 1M context, adaptive thinking low / medium / high / xhigh / max, image input. Sonnet 5.6 becomes the provider's default model. Opus 5.6 requires the Bedrock data retention mode `aws_review` in the Region you call (`aws bedrock put-account-data-retention --mode aws_review --region <region>`); without it every request fails with `The provided request is not valid`.
- Models: GPT-6.3 Astra on bedrock-runtime and Mantle (specs from the model card, not live-verified), GPT-6.2 Sol / Astra on Mantle (us-east-1 only); Gemini 4 Hydrogen, Hunyuan Hy4 / Hy4 Flash and Qwen4 synced from halo-hub.

### Changed

- Built-in agents (default, executor, goal, deep-executor and the evolution agents) move from Claude Opus / Sonnet 5.5 to 5.6 on fresh installs; an existing install keeps its `model:` block. Template v141.

## [2.5.1] - 2026-12-19

### Added

- `halo todo` and `halo playbook` (CLI): a root session with the `halo` skill keeps its own follow-ups with `halo todo`, and the turn that wakes it ends with its items; `halo playbook` keeps per-occasion know-how for the whole workspace, never injected — an agent `show`s one, or a script passes it into `halo notify`. Both are plain files that work with the server down and are taught by the `halo` skill.

### Changed

- Memory is narrowed to decisions and the reasons for them; pitfalls and procedures go to a playbook. The workspace-memory table in the system prompt now has five rows.
- A desktop exe or CLI bundle built from a clean checkout of the release tag is stamped with the bare `<version>` (no `-<sha>`), so the exe, `halo --version` and the npm package agree.

### Fixed

- After a WebSocket reconnect, a session tree that was still running left the new socket off the workspace file watcher, so session details, the Explorer and git marks stopped refreshing.

## [2.5.0] - 2026-12-19

Security hardening from an AWS Continuum code scan (about 38 findings, fixed in groups):

- Auth: cookie authentication is denied when the live credentials disappear, login attempts share one budget across concurrent requests, cookie-authenticated mutations are checked with Fetch Metadata (CSRF), and the Admin WebSocket upgrade needs a short-lived cookie-bound ticket.
- Paths and files: one path policy for media, `/web/file` and glob; passive git reads in the sandbox no longer run repo-controlled commands.
- Sandbox: bwrap adds `--unshare-user` / `--unshare-ipc` and hides `/run`.
- Channels: web sessions are bound to their owning row (not an id prefix); WeCom session identity is stricter; Slack sends the bot token only to `files.slack.com`.
- A2A: absolute deadlines on direct and proxied egress (DNS included), a 16 MB JSON-RPC body cap enforced while streaming, and `100.100.100.0/24` out of the default tailnet allowlist entry.
- Storage: `cron.db` and `a2a.db` (with their `-wal` / `-shm` files) are owner-only.
- Face / preview: face markers are accepted only from the admin parent frame and loaded full-access sessions.
- Desktop: exact local-origin check, `http` / `https` / `mailto` only for external links, sender check on every IPC bridge.
- halo-node: Windows path checks compare the volume lexically.
- Credentials and self-evolution: slash-skill credentials stay out of model turns; the evo agents' write boundary is enforced, and publish / rollback refuse symlinks.

Upgrade notes:

- Reload any admin tab that is already open once after upgrading; an old page never fetches the new `/ws` ticket and keeps reconnecting.
- `~/.halo/global/cron.db` and `a2a.db` (and their `-wal` / `-shm` files) are tightened to `0600` on the next start; `runs.db` and `evo.db` hold no credentials and are left as they are.
- Remote files from Slack (e.g. Google Drive links) are fetched without the bot token.
- A2A outbound requests now have a total time limit of 15 s or 30 s, DNS included.
- In the desktop app, `irc:` and `xmpp:` links in chat no longer open.
- In slash skills, params marked `secret: true` and `<<ENV>>` references stay placeholders: they never reach the model and are expanded only when `shell_exec` runs. Ordinary params render as before. Halo's own credentials (`HALO_PASSWORD`, `HALO_JWT_SECRET`, `HALO_AGENTCORE_FRONT_TOKEN`, `HALO_NODE_TOKEN`, `HALO_NOTIFY_TOKEN`, `HALO_EXT_BACKENDS`) are never expanded.
- Evo: a symlink on the publish or rollback path is refused (409 `symlink`).

## [2.4.9] - 2026-12-18

- Security: dependencies upgraded to close the open GitHub security alerts — `simple-git` 4.3 (with `@simple-git/argv-parser`), `@hono/node-server` 2.1, `next` 15.5.31, and fixed minimums for `dompurify`, `vite` and `cross-spawn`. The desktop build toolchain moves to `electron-builder` 26 with newer `tar`, `glob`, `minimatch`, `node-gyp` and `@electron/asar`; none of those ship in the npm package.

## [2.4.8] - 2026-12-15

- Desktop: right-click a file in the Explorer and choose "Open with Default App" to open it in the app your system associates with it. Files only; the item does not appear in the browser.

## [2.4.7] - 2026-12-13

- Admin: the Settings sidebar can be dragged wider or narrower; the width is remembered across reloads.
- Admin: the PowerPoint preview now renders every slide of decks whose pictures are SVG-only (as exported by PowerPoint for Mac); before, only the first slide showed.

## [2.4.6] - 2026-12-12

- Admin: code blocks in the editor's Markdown preview get the chat's copy button at their top right (hover with a mouse, always shown on touch; stays put when a long line scrolls sideways).
- Admin: the terminal's scrollbar is the same slim rounded thumb as the rest of the UI, in the theme's scrollbar colour, instead of xterm's 14px grey block.
- Admin (modern / soft, warm theme): the terminal's background matches the chat beside it instead of sitting a shade darker.

## [2.4.5] - 2026-12-11

- Admin (modern / soft): one rule for every selected tab — the selected activity-bar icon, canvas file tab and Chat / Terminal tab join the content they show, like a folder tab; the sidebar is now a card like the canvas and chat.
- Admin: hovering an activity-bar icon or a collapsed session square shows a small tip (name + description, or title + state) instead of the 240px drawer / full-list peek; nothing pops up while a file is dragged over them.
- Admin: session tabs show a dot before the title — amber while working, blue for unread, nothing when idle — instead of a status line under every row.
- Admin (modern / soft): text scrolling under a stuck chat card no longer shows above it, down its sides or through its tint.

## [2.4.4] - 2026-12-04

- Admin: a stateless trigger's runs (one session per fire) fold into one collapsible group in the session list, titled with the trigger's label and run count, on desktop and phone; a trigger with one session, and stateful triggers, still show as a plain row.

## [2.4.3] - 2026-11-26

- `halo notify` from a workspace / readonly session can now wake any session in its own workspace (was: only itself); other workspaces are still refused. Full sessions are unchanged.
- `query_session` / `relay_send` descriptions say which to use: `query_session` for sessions in your own tree, `relay_send` for any root session outside it (another workspace, or outside your tree in this one).
- Docs: `halo notify` patterns — event-driven monitoring (a script notifies only on events, a low-frequency cron restarts it after a server restart) and agent-to-agent notices that don't take over a session's reply owner.

## [2.4.2] - 2026-11-24

- shell_exec: when `halo notify` is available, its description teaches a background recipe (`nohup sh -c '<cmd> > log; halo notify "done: $?"' >/dev/null 2>&1 &`) for jobs whose end matters, instead of polling with follow-up calls (polling kept the session busy). Not shown on Windows yet.
- `halo notify` now works from workspace / readonly sessions too: their shell gets a self-only credential (`HALO_NOTIFY_URL` / `HALO_NOTIFY_TOKEN`) that can wake only that session; full sessions still use the boot token file.
- Sandbox: a command ending in `&` in a workspace / readonly shell no longer holds the call open until the background job finishes.

## [2.4.1] - 2026-11-24

- Cron: a fire with no push targets, or one that finds its session busy, is delivered into the session and the run ends — no waiting, no timeout, no stop; the reply goes to whoever owns the turn. Only a fire with targets on a free session still waits and pushes. Delivered turns skip pre-compact evo.
- Cron: a one-shot job is disabled only when its `runAt` has passed; setting a future `runAt` (PUT / manage-cron update) re-enables it, so a job that re-arms itself mid-run keeps firing. A timer fire during the job's own awaited run is merged into it and every merged reply is pushed; run-now mid-run is still skipped.
- New `halo notify [--workspace] [--session] "<text>"`: a script on this machine wakes a session with a `[Script notice]` message (loopback + per-boot token in `~/.halo/secrets/notify.json`). Full-access `shell_exec` gets `HALO_WORKSPACE` / `HALO_SESSION_ID`, so a background job the agent starts can report back without flags.
- Cron: changing a job's folder while its session is busy no longer moves the running session.

## [2.4.0] - 2026-11-23

- Extensions: a manifest `canvas` block adds a file-less Canvas tab, and an extension backend can raise notices in Admin (open the Canvas, confirm / cancel); full-access sessions whose agent enables a confirmed extension's skill get `HALO_EXT_BACKENDS` / `HALO_EXT_NODE` in `shell_exec`, so the agent can drive that backend. Ships with the new halo-hub `browser` 1.0.0 (co-browsing on the server; needs 2.4.0).
- Extensions: the backend proxy's same-origin check reads `Sec-Fetch-Site`, so it works behind a reverse proxy that rewrites Host (CloudFront); extension WebSockets rely on the SameSite cookie like Admin `/ws`.
- Workspaces: a workspace opened through a symlink resolves to its real path; Admin moves that workspace's saved UI state to the real path.
- Admin: Explorer's Upload Files button shows the same upload progress bar and × cancel as dropping files onto the tree.

## [2.3.6] - 2026-11-21

- Admin: after voice input (or any chat-bar extension) inserts text on desktop, the chat input takes focus with the caret after it, so Enter sends it; the phone layout is unchanged.
- Server: writer baselines and agentId lookups are dropped when their session leaves memory, so three small caches no longer grow for the life of the process.
- Docs: the README lists machine size up front, and swap before installing Node on <1 GB.

## [2.3.5] - 2026-11-16

- Admin: a chat code block's copy button stays at the block's top right when a long line is scrolled sideways, and on touch screens it is always shown (it was hover-only).
- Admin (phone): "Add to Home Screen" on iOS shows the Halo icon instead of a letter "H" (new 180×180 `apple-touch-icon`).
- Build: the cli bundle's export-name probe no longer loses its output on macOS (the child exited before its stdout pipe drained, so `JSON.parse` failed and the dmg build stopped).

## [2.3.4] - 2026-11-16

- Desktop (Windows): upgrading over an older install no longer stops when the old uninstaller fails. The installer first kills every process running from the install dir, including orphaned `node.exe` and `OpenConsole.exe`, not just `node.exe`. If the old uninstaller still fails, the installer removes the old install dir (only when it holds `Halo.exe`) and finishes the upgrade, so you no longer have to delete that folder by hand. If a program outside the install dir is holding a file, the "Halo cannot be closed" box can still appear once; Retry and Cancel now both continue the upgrade.
- Desktop (Windows): smaller installer — 191 → 162 MB, installed size 700 → 544 MB, 18.8k → 9.1k files. The build drops debug symbols, source maps, type declarations, tests, unused drizzle dialects, the duplicate admin copy under `cli-runtime`, and Chromium locales other than en-US / zh-CN / zh-TW. `halo.cmd` points `HALO_FRONTEND_DIR` at the app's own admin.
- Admin (modern / soft): the bottom panel's Chat / Terminal pills are centred in the bar, and in split view the two pills no longer run together.

## [2.3.3] - 2026-11-15

- Admin: on a phone (narrower than 768px, or a phone in landscape) the admin switches to its own single-column layout — chat first, bottom nav (Chat / Files / Sessions / More), list → detail → back, settings in two levels; it remembers the last page and rotating doesn't reload a running canvas viewer.
- Admin (phone): dialogs and context menus open as bottom sheets, long-press = right-click (iOS too), inputs don't zoom the page on iOS, the input bar stays above the keyboard; pages never scroll sideways — forms go single column, long ids / paths / URLs wrap, code blocks and tables scroll inside themselves.
- Canvas extensions can go fullscreen on a phone: the viewer fills the screen with a × at the top right; new `init.immersive` + two-way `immersive` frame in the extension protocol (arcade 2.3.0 / megadrive 2.2.0 use it); an unknown frame type is now ignored with a warning instead of throwing.
- Admin (modern / soft): no edge-to-edge rules between chat turns or under attachments.
- Build: bundling refuses a lockfile resolution without `integrity`.

## [2.3.2] - 2026-11-15

- Admin: a switchable interface style, `general.ui_style` (Settings → General): `modern` (the new default, a compact panelled IDE look), `soft` or `classic`. It changes shape, spacing and type size only, independent of the colour theme, and `classic` is pixel-identical to before; set it back to `classic` to keep the old look.
- Admin: the editor tab bar scrolls with a horizontal trackpad swipe or Shift + wheel, not only with its arrow buttons.
- Admin: with the activity bar collapsed, its icons and the active highlight are centred in the soft and modern styles.

## [2.3.1] - 2026-11-15

- Security: the spreadsheet preview's `xlsx` library moves from 0.18.5 to 0.20.3 (GHSA-4r6h-8v6p-xvw6, GHSA-5pgg-2g8v-p4x9). SheetJS no longer publishes to npm, so the admin now installs it from the SheetJS CDN (`https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`); building the admin needs that URL reachable, the published package is unaffected.
- Security: the desktop app's Electron moves to 44.11.3 (GHSA-jr5w-w6x2-84p9) and the Node it bundles to v22.23.5 (same ABI 127, so the native modules are unchanged).
- Dependencies: the bundled AWS SDK clients move to 3.1169.0 and postcss to 8.5.33 (patch releases within range).
- Release process: the pre-release `pnpm update` step now ends with a frozen-install check, because the refresh drops the integrity of the admin's CDN-installed `xlsx` and breaks `pnpm install --frozen-lockfile` until it is restored (`dev/deploy.md`).

## [2.3.0] - 2026-11-14

- Extensions can ship their own server-side program (manifest `backend`): Halo starts it on first use behind `/api/ext/<id>/*`, stops it after 5 idle minutes, write-isolates it with bwrap on Linux, and runs it only after an admin confirms it in Settings → Extensions (asked right after a zip install or Update; the row shows "Backend not confirmed" until then). update.json may list one zip per platform (`packages`).
- On-device speech-to-text moved out of the server into the voice-input and htrans extensions (1.1.0, each with its own backend): recognition, speaker labels and errors are unchanged, the ~400 MB it uses is freed 5 minutes after the last use instead of staying until restart, and the install no longer carries sherpa-onnx: `npm install -g @turmind/halo` takes about 87 MB of disk instead of 120 MB (48 packages instead of 50, npm cache about 31 MB instead of 43 MB) on our x86 test machine; the download stays about 10.5 MB, and idle memory is unchanged (sherpa-onnx was only loaded on first use). `/api/stt/stream` and the `stt-local` capability are gone.
- **Upgrade note:** voice-input / htrans 1.0.x stop working on 2.3.0 (their manifest declares the removed `stt-local`). They show up in Settings → Extensions as an error with only Remove, so there is no Update button: remove them there and install 1.1.0 again (from a zip, or `/extension install voice-input` / `/extension install htrans`), then press Confirm. The models are downloaded again into each extension's own data dir (~271 MB each); the old `~/.halo/global/stt-models/` can be deleted.

## [2.2.7] - 2026-11-14

- Install: the npm package now carries its JavaScript dependencies inside `dist/`, and only the native modules (better-sqlite3, node-pty, sherpa-onnx-node, @parcel/watcher) plus the xterm terminal emulator are still installed by npm. `npm install -g @turmind/halo` installs 50 packages instead of 355, takes about 120 MB of disk instead of 286 MB (npm cache about 43 MB instead of 445 MB) and peaks at about 260 MB of memory instead of about 600 MB on our x86 test machine. Telegram, WeCom, the WeChat QR code and OpenTelemetry now load on first use, so an idle server uses about 95 MB instead of 133 MB, and `halo --version` starts in 0.03 s instead of 1 s. The download grows from about 8.1 MB to 10.5 MB. License texts of the bundled packages are in `dist/third-party-licenses.txt`. Channels, the CLI / TUI and the server behave as before. After upgrading, run `halo server restart` right away: until it restarts, a server still on the old version can fail with "Cannot find module" when it first sends an image to the model, connects a Telegram / WeCom / Feishu bot or shows a WeChat QR code; `halo upgrade` now says so.

## [2.2.6] - 2026-11-14

- Feishu / Lark: the server no longer loads the Feishu SDK at startup. It loads on the first Feishu bot connect, so a server with no Feishu bot idles about 20 MB lower (about 130 MB instead of 151 MB on our test machine) and its startup peak drops from about 243 MB to about 201 MB. A server with a Feishu bot also uses about 18 MB less, because the npm package now carries the SDK as one small bundled file instead of installing it: `npm install -g @turmind/halo` takes about 33 MB less disk (about 286 MB instead of 319 MB) and no longer pulls in protobufjs, lodash.* and qs. Feishu bots behave as before.
- Triggers: a scheduled or webhook run now pushes only the agent's reply to its chat targets. Internal notices from the run (repeated-tool-call warnings, context compaction, retries, truncated output) are no longer added to the top of the message; they are still kept in the run's output in the run history. A run that ends with notices but no reply is now recorded as failed ("run produced no output") and nothing is pushed, where before it succeeded and pushed only the notices.
- Explorer: select several files / folders (Ctrl/Cmd+click or Shift+click) and right-click → "Download N items" to get them as one zip, with the same estimate + confirm as a folder download. Entries are relative to the selection's nearest common folder (picked from one folder: just their names) and the zip is named `<that folder>-selection.zip` (at the workspace root: `<workspace dir>-selection.zip`). The multi-selection menu ("N items selected", Download / Delete N items) follows the UI language. Same rules as a folder download: `.env` files, secrets and Halo session data are always left out and listed in `_halo-excluded.txt`, the 200,000-file / 10 s limits count the whole selection, and an item inside another selected folder is counted once. A selection too long for one download link asks you to download the parent folder instead. `GET /api/files/download-folder` accepts `path` repeated for this; a single `path` works as before.

## [2.2.5] - 2026-11-10

- Models: Claude Fable 5.2 on Amazon Bedrock (`global.anthropic.claude-fable-5-2`, Claude Invoke provider) joins the bundled model list ahead of Fable 5.1: 1M context, 128K output, image input, adaptive thinking with effort low through max (default XHigh), 5m / 1h prompt caching. Bedrock treats it as a Covered Model, so a Region whose account data-retention mode is `inherit` answers 400 until the mode is set for that Region; the provider's endpoint presets other than us-east-1 may hit this. Claude Mythos 5.2 is not included (approved organisations only).
- Settings: "Sync latest models" button at the bottom of Model Providers — pulls the hub's newest `models-v*` release and installs the provider configs in place, no restart and no chat needed (same rules as `/extension models`: a newer revision installs, an older one is skipped, a provider needing a newer Halo is refused). If the update would send requests to a new endpoint, a dialog lists the changes and nothing is written until you confirm. GitHub hubs only (the extension skill's `hub_repo`, default turmind/halo-hub); for Gitea / Forgejo / GitLab hubs keep using `/extension models`.
- Settings: each model provider's page now lists its models below the API key fields — read-only, from the provider config in effect (bundled or hub-synced). One card per model: name and copyable model id, context window (with the maximum, e.g. 272K (max 1M)), max output, capabilities (image / video / audio input, thinking effort levels or budget, prompt-cache TTLs, verbosity) and where it can be called — AWS endpoints as region chips (us-east-1, us-west-2…), others by host, the default highlighted. The provider's runtime, revision and default model sit on top.

## [2.2.4] - 2026-11-08

- Settings: outbound proxy (General → `outbound_proxy`: on/off switch, proxy address such as `http://127.0.0.1:12334`, optional token). While it's on, `shell_exec` commands (curl, git, pip…), newly opened Terminals, `web_fetch` and A2A requests to remote agents go through the proxy, and switching it off connects directly again — no restart either way. Model provider calls are not affected. localhost / 127.0.0.1 always connect directly. The token is stored as a secret and masked in the UI; a proxy address with `user:pass@` in it is rejected — put the credential in Token. A Terminal that is already open keeps its old setting until reopened.
- Models: when an OpenAI-format provider's content filter blocks a reply, Halo now treats it as a model refusal, like Claude's. This covers OpenAI, DeepSeek, Doubao, Hunyuan and Zhipu on chat/completions (finish_reason `content_filter` / `sensitive`, also from any other OpenAI-compatible endpoint that reports them) and Bedrock Mantle / Bedrock OpenAI on the Responses API. The chat shows "Model declined to respond (content_filter)", the turn counts as failed (parent / relay / cron / A2A see it as aborted), `halo cli` exits 1, and OTel records `refusal`. Before, it looked like an empty reply that finished normally.
- Models: Kimi K3.1 on Amazon Bedrock (`global.moonshotai.kimi-k3.1`, OpenAI-compatible provider) joins the bundled model list ahead of Kimi K3: 1M context, image input, reasoning effort none through max (default XHigh), implicit prompt caching. Bedrock's model card for this id is titled "Kimi K3.1 Pro - Highspeed". It is Bedrock-runtime only, not on Mantle. An account whose Bedrock token-per-minute quota for it is 0 gets a 429 on every call until the quota is raised.
- Linked machines: the `halo node` CLI subcommand (the TypeScript client) is gone; machines connect with the standalone `halo-node` binary (same flags, same tokens, nothing changes on the server or for agents). Linux / macOS: `curl -fsSL https://github.com/turmind/halo-agent/releases/latest/download/install.sh | sh`, then `HALO_NODE_TOKEN=<token> halo-node --server <url> --root <folder>`. Windows: download `halo-node-windows-amd64.exe` from the release and run it. Admin → Channels → Linked machines shows both commands; the npm-based one is removed.
- Linked machines: `halo-node` for macOS — `halo-node-darwin-arm64` (Apple silicon) and `halo-node-darwin-amd64` (Intel) release assets, also picked by `install.sh`. Cross-compiled only, not tested on a Mac; file errors there may read `Unknown system error -<n>` instead of the usual `ENOENT: …` text.
- Linked machines: `halo-node --proxy <url>` sends the connection through an `http://` / `https://` forward proxy (`user:pass@` allowed, never printed). Without `--proxy`, `halo-node` now reads `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`; `--proxy` overrides them.
- **Upgrade note:** linked machines: `halo-node` used to ignore `HTTPS_PROXY` / `HTTP_PROXY` and now honours them. A machine whose environment sets a proxy but reaches the server directly must add the server's host to `NO_PROXY` (or the connection goes through that proxy). Through a proxy, use an `https://` server: an `http://` one passes the token to the proxy in clear text.

## [2.2.3] - 2026-11-07

- Evolution: `evolution.level` and `evolution.auto_apply_threshold` can be set per workspace (`<ws>/.halo/settings.yaml` overrides global; editable in the workspace Settings view); sessions that took cron webhook events are no longer held back from L2 / L3 auto-apply. The other `evolution.*` settings stay global.
- CLI: `halo cli` exits 1 when the root session's last turn ends in a model refusal, and `--format json` puts the reason in `error`. Before, a refusal showed up only as a notice and the run exited 0. A refusal on a sub-agent's turn doesn't change the exit code.
- Cron: a job's prompt is trimmed when saved, so a whitespace-only prompt is rejected on a timed job and a pasted prompt loses stray leading / trailing newlines.
- Admin: `GET /api/sessions/logs/:id` and the archive segment route no longer return `tool_call` / `tool_result` rows, same as the WebSocket snapshot — the chat already shows each tool call inside the reply. `messageCount` still counts the full log.
- Observability: the OTel `chat` span's `gen_ai.response.finish_reasons` is the call's real stop reason (`end_turn`, `tool_use`, `max_tokens`, `stop_sequence`, `refusal`); a truncated or refused call is no longer recorded as `end_turn`.
- On-device speech-to-text: a finished dictation / recording stream hands its voice detector back for the next one instead of leaving its ~4.6 MB of native memory for the garbage collector, which rarely ran. The server's memory no longer climbs by ~150 MB after a hundred or so streams (it levels off ~30 MB above the start).
- Linked machines: `halo-node` grep searches a plain literal pattern directly instead of widening each line to UTF-16, so a very long single line needs far less memory (64 MiB line: peak RSS 327 → 71 MiB).

## [2.2.2] - 2026-11-06

- On-device speech-to-text: speaker labels (`/api/stt/stream?…&speakers=1`), so the htrans meeting recorder can use the on-device SenseVoice engine with "Identify speakers". The shared STT model download grows by ~30 MB (pyannote segmentation + CAM++), for dictation-only installs too.
- Upgrade note: on-device STT (dictation included) needs the two new model files before it works again after the upgrade. Online installs fetch them automatically on boot (~30 MB); installs that placed the model files by hand must add `pyannote-segmentation-3-0/model.int8.onnx` and `campplus-zh-en-advanced/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx` under `~/.halo/global/stt-models/` (sizes / sha256 in design/stt-local.md).
- Linked machines: standalone `halo-node-windows-amd64.exe`, with native Windows path handling, cmd.exe process-tree cleanup, CI coverage and Task Scheduler setup instructions.

## [2.2.1] - 2026-11-06

### Added

- Cron: a webhook job can run in an existing root session picked in the form (`--session` in the cron skill), like a scheduled job. An event that arrives while that session is held by another run, a relay or an A2A task waits and runs once the session is free; one that arrives during a user's turn there joins that turn.
- Cron: a webhook job's prompt is optional. Left empty, each run opens with the events alone; scheduled and one-shot jobs still need one. Run-now on an empty-prompt webhook job is recorded as skipped, since it carries no event.

### Changed

- Admin: the Cron tab is now called Triggers (触发器). Only the name changed — job ids, the API, the database and the `cron` skill stay the same.

- Admin: the panel's hashed scripts and styles (`/_next/static/`) are now sent with `Cache-Control: public, max-age=31536000, immutable`, so the browser (and a CDN in front of the server) keeps them instead of downloading them all again on every page load. `index.html`, the Monaco editor files and unknown paths are not cached this way. A file missing under `/_next/static/` (an open tab asking for another build's chunk) now gets a 404 instead of the panel's `index.html`, so a CDN doesn't keep that page as the chunk.
- Chat: deleting a turn greys it out right away, also in long sessions. The server now sends only the ids of the deleted rows (`exchange:deleted`) instead of the whole session log again, and the panel re-renders only the rows that changed.
- Admin: the WebSocket connection is compressed (permessage-deflate), and opening a session no longer sends its separate tool-call / tool-result rows — the chat already shows each tool call inside the reply. Opening a long session sends far less data. The session files on disk and the other channels are unchanged.
- Admin: when an open chat reconnects (or re-subscribes after a network drop), the rows that didn't change are kept instead of re-drawing the whole conversation. A chat tab already open from before the upgrade needs a reload to grey out deleted turns.

## [2.2.0] - 2026-11-06

### Added

- Cron: webhook-triggered jobs. A job can fire on each incoming `POST /cron-hooks/<jobId>` (GitHub `X-Hub-Signature-256` or `Authorization: Bearer <secret>`) instead of on a schedule; the event payload is handed to the agent as data, deliveries are de-duplicated by delivery id, and events that arrive while a run is going join that run. Pick "Webhook" as the trigger in the Cron tab, or `manage-cron.py --webhook` in the `cron` skill.
- Self-evolution: levels L2 and L3 (Settings → `evolution.level`). At L2 a prompt-only change learned from a full-access session is applied without a reviewer when it passes the gates (average score ≥ `evolution.auto_apply_threshold`, default 80, plus fixed floors on confidence, behaviour, lint and the sandbox checks); L3 also auto-applies capability changes. An auto apply still goes through the regression re-score, posts one line in the source session, and goes back to awaiting review if anything fails. A cron run's own turn never starts a draft on compaction, and a change learned from a session that took webhook events always waits for a reviewer (the payloads came from outside); the auto-apply line is never added to a cron run's dispatched output.
- Self-evolution: one-click rollback of an applied change from the Evolution tab, restoring the files from the pre-apply snapshot; a file edited since the apply is reported as a conflict unless you force it.
- Self-evolution: a draft may end with a "Larger observation" — something bigger than one prompt patch — shown in the run's detail with a link to open it as a GitHub issue.

### Changed

- Cron: runs execute inside the server as a turn in the job's session, instead of spawning a separate `halo cli` process per fire — they show up live in the Sessions tab, and a run cut off by a restart resumes on the next boot. A model refusal on a job that keeps one session now says how to start clean (delete the job's session — or, for a session you picked, pick another or clear the pick — or turn on "new session every run").
- Cron: stopping, deleting or archiving a cron job's session while a run is going ends that run as failed; the partial output is not dispatched.
- Cron: new runs have no log file, so the run's log link is gone; open the run's session instead — it is the record of the run.
- Cron: runs take the observability settings (`general.observability.*`) the server started with; restart the server after changing them.

## [2.1.6] - 2026-11-05

### Added

- Linked machines: a Linux machine can now run the standalone `halo-node` binary (~7 MB, amd64 / arm64 / armv7, attached to each GitHub release) instead of `npm i -g @turmind/halo` — no Node.js, same flags and behaviour as `halo node`. `curl -fsSL …/install.sh | sh` verifies the SHA256, test-runs the binary, installs to `/usr/local/bin` (root) or `~/.local/bin`, and upgrades in place when re-run. The admin's connect command uses it, pinned to the server's version; its second line prefixes `PATH="$HOME/.local/bin:$PATH"`, so a non-root install runs right away (Debian / Ubuntu add that directory to PATH only at the next login). macOS / Windows keep using `halo node`; on Linux, `halo node` prints a one-line tip with the install command.

### Fixed

- Terminal: refreshing the admin page (especially with the Terminal tab or the split view open) no longer starts an extra bash. A new terminal now starts only when the server reports none.
- Shell: the accidental-deletion guard now treats the home and workspace paths purely as literal text. A path containing `$&`, `$NAME`, `[`, `?` or `*` used to be rewritten or read as a glob while the guard worked out the target, so in such a workspace `rm -rf $PWD` or `rm -rf ./*` could get past the workspace-root check, and `rm -rf ~` the home check. Spelling that path out no longer slips through either: `cd "/srv/proj [v2]" && rm -rf *`, `rm -rf "/srv/proj [v2]"/*` and `../*` from a subdirectory are blocked like they are for any other workspace. A narrow pattern is now judged as the literal path it spells, so `*.log` still passes but one right under a system directory, like `rm -rf /etc/*.bak` or `/usr/l*`, is blocked.
- Chat path links: read-only tabs for files outside the workspace now come back after a page refresh, still read-only. "Open as text" on one of them opens it as read-only text; before, clicking it did nothing. An extension viewer such as draw.io no longer shows Save or export there, so you can't hit a save error.
- Sessions: when a sub-agent's model declines to respond (a safety-classifier refusal), the parent now gets an aborted report saying to start a new session with a clean brief, instead of "(no output)" or a half-finished narration it kept resuming. Relay, goal-mode and A2A reports mark it the same way, and so do OpenTelemetry (an ERROR turn span, `halo.turn.duration` `outcome=error`) and AgentCore (`HALO_RUN_STATUS=error`); a pending `continue_task` resume is skipped after a refusal or a model account error, since it would fail the same way. The refusal notice in chat now says `/session new` instead of `/new`, which doesn't exist.

### Changed

- `session_list` returns one compact row per child (no indentation, null fields and the duplicate description dropped), so a few dozen children fit in the tool-result cap instead of the tail being cut off.

## [2.1.5] - 2026-11-05

### Fixed

- Bottom panel: a page refresh keeps the active tab (Chat or Terminal) and the maximized panel, instead of falling back to a docked Chat tab.
- Chat path links: a CSV, Parquet or SQLite file outside the workspace now opens in its read-only tab instead of failing with "Path traversal not allowed".
- Desktop: the `halo` command no longer prints Node's ExperimentalWarning (JSON modules) and punycode DeprecationWarning before its output. On Windows this applies after reinstalling or upgrading; on macOS re-run Install 'halo' Command from the app menu.

## [2.1.4] - 2026-11-05

### Added

- Models: Bedrock Mantle / bedrock-runtime OpenAI agents show the model's reasoning when Thinking is on — GPT-6 Sol / Astra stream their reasoning summaries, Kimi K3 its raw reasoning, into the thinking panel.

## [2.1.3] - 2026-11-04

### Added

- Chat: file paths in a reply (inline code or markdown links) are clickable and open in the canvas — workspace files like a click in the tree (with `:line` jumps), folders located in the tree, files outside the workspace as read-only tabs; Windows paths included.
- Explorer: a Collapse All button next to Refresh folds every folder at once.
- A2A: `a2a_send` now works with non-halo A2A v1.0 remotes. A remote asking for input or authorization (`INPUT_REQUIRED` / `AUTH_REQUIRED`) is reported once and answered with the new `task_id` parameter; `REJECTED` ends the task with a report; a remote without push notifications is polled (5 s backoff up to 60 s, 24 h limit, resumed after a restart).

### Changed

- Explorer: the "N selected" strip above the file tree is gone — the highlight already shows the selection.

### Fixed

- Explorer: after selecting or right-clicking another item, the previously open file no longer stays highlighted as if it were still the selection.
- Desktop build: staging the Windows runtime no longer overwrites the shared pnpm store's Linux better-sqlite3 binary (later installs on the build machine failed with "invalid ELF header").
- A2A: when another session in the same workspace follows up on a context that still has a pending dispatch, its report now comes back to that session instead of the one that started the context.
- Models: the Bedrock Mantle template now lists GPT-6 Astra on us-east-1 as well as us-west-2, and the Mantle / bedrock-runtime OpenAI notes no longer claim reasoning summaries are never returned — they come back when requested (Halo doesn't request them yet).

## [2.1.2] - 2026-11-04

### Added

- Admin: ` ```mermaid ` code blocks are drawn as diagrams — in chat once a reply has finished (while it streams it stays a code block), and in the Markdown preview. Follows the light / dark theme; a block that fails to parse stays a code block with the error below it. The renderer loads on first use, so pages without diagrams don't pay for it.

### Fixed

- Explorer: on a slow or flaky network a folder no longer spins forever. A listing now times out after 20s and is cancelled when the folder is collapsed; a failure shows "Failed to load · Retry" and retries with backoff instead of re-sending at once (one reset link used to fire thousands of requests in seconds), and folders left empty by going offline load again when the connection comes back. A listing stuck on a dead connection is re-sent as soon as the WebSocket reconnects.
- Explorer / Source Control: git status refreshes no longer pile up behind each other on a slow link — at most one is in flight, with at least 3s between runs and none while the tab is hidden — so they stop delaying folder listings while an agent is writing files. The root listing is fetched once instead of twice.
- Explorer: dragging a file or folder onto the workspace root failed with "no such file or directory"; multi-selection drags to the root now move every item.
- Models: the AWS Bedrock Claude (Invoke API) provider description said it calls InvokeModel non-streaming; it streams (InvokeModelWithResponseStream). Behavior is unchanged.

## [2.1.1] - 2026-11-03

### Added

- Terminal: terminals now persist and are shared. Closing the browser, losing the connection or opening the workspace on another device or browser brings back the same terminals with their full screen — scrollback, and vim / htop as they were. Several pages can be attached at once and stay in sync; closing a terminal with ✕ on any page ends it everywhere. A terminal now ends only when you close it, its shell exits or the server restarts.
- Terminal: local echo. What you type appears immediately (dimmed) and turns normal once the server echoes it, so typing doesn't lag on a slow link. Always on; vim / vi / nano / tmux and full-screen programs are not predicted. Ported from VS Code's terminal type-ahead (MIT).
- Admin: split view for the bottom panel — Chat and Terminal side by side (stacked when the panel is narrower than 720px, e.g. floating), with a draggable divider. Remembered across refreshes.

### Changed

- Settings: `timeout.terminal_grace` / `HALO_TERMINAL_GRACE` are gone (terminals no longer expire on disconnect), and `general.limits.terminal_scrollback_bytes` is replaced by `general.limits.terminal_scrollback_lines` (default 5000 lines per terminal). Leftover old keys are ignored.

### Fixed

- Server: the workspace file watcher no longer leaves a zombie `sh` process and an open pipe behind each time it starts on Linux / Windows (`@parcel/watcher` probed for watchman and never closed the probe).

## [2.1.0] - 2026-10-27

### Added

- Models: the bundled provider list now matches the halo-hub release `models-v2026.10.27`, so a new install offers these without `/extension models`: GPT-6.1 Terra (AWS Bedrock OpenAI-compatible, `global.openai.gpt-6.1-terra`; AWS Bedrock Mantle, us-east-1 only), Kimi K3.1 Pro, MiniMax M3.1 Flash (now MiniMax's default model), and Doubao Seed 2.1 Pro / Lite 260915 (Pro 260915 is now Doubao's default) and Seed 2.1 Turbo.
- Admin: the bottom panel's tab bar shows the current session title (Chat) or terminal name (Terminal) in its middle — truncated when it doesn't fit, full text on hover, hidden on a too-narrow bar.
- Linked machines (`halo node`): run `halo node --server <url> --root <folder>` on your own computer (a laptop, a box behind NAT — no inbound port, no `halo setup`, no model keys) and the workspace's full-access agents can read, write, edit and search files there with eight `node_*` tools that mirror the local file tools; `--allow-shell` (off by default) also lets them run commands, unsandboxed, as your user. Without `--root` the whole machine is shared. Tokens are created per workspace in Admin → Channels → Linked machines, which shows each machine's online state live. Opt-in per agent with `node_list` in `tools:` — the bundled default agent has it (workspaces that override the default agent add it themselves); cron jobs can use the tools too. `--header` passes credentials for an auth proxy in front of the server. macOS and Linux supported, Windows best-effort.

## [2.0.8] - 2026-10-27

### Changed

- Extensions: speaker labels in live transcription are now opt-in. The transcribe proxy only asks Amazon Transcribe for them, and only splits / labels finals by speaker, when the stream is opened with `speakers=1`; by default captions come without `speaker`, as before 2.0.4. The meeting recorder htrans 1.0.8 adds an "Identify speakers" checkbox next to the language picker, unticked by default.

## [2.0.7] - 2026-10-21

### Fixed

- Extensions: when an extension reads or writes files (for example the meeting recorder htrans saving audio) and the user's Halo sign-in has expired, the extension is now told so: the fs reply carries `auth: true` with `code: 'io'`. Before, a sign-in proxy in front of Halo (CloudFront / Midway, oauth2-proxy …) redirecting to its login page showed up as a bare `Failed to fetch`. A same-origin login page was worse: the write was treated as successful, so the data was silently lost. Halo's own 401 is reported the same way. Other failures (not found, denied, network, server errors) are reported as before.

## [2.0.6] - 2026-10-20

### Fixed

- Chat (web): files an agent sends with a `MEDIA:` line that live in another workspace, or anywhere else on the server, can now be previewed and downloaded. Before, the chip was clickable but the download failed ("File wasn't available on site"). Markdown previews showing an image by absolute path outside the workspace now load it the same way. Sensitive locations (`~/.halo/secrets`, `~/.ssh`, `.git-credentials`, Halo's global databases …) are still unreadable and show as unavailable, like a missing file.

## [2.0.5] - 2026-10-18

### Fixed

- Self-evolution: on an npm install of Halo, evo runs never started and each one ended as `timeout` after about 36 minutes (three 12-minute heartbeat attempts). This has been the case since 1.6.0. The package was missing `dist/evo-wrapper.js`, the process the server spawns for each run or apply. It now ships, and the bundle build fails if it is missing. When a wrapper fails to start, its error is now written to that run's log in the Evolution tab, and the server logs an `[EvoSpawn]` error.

## [2.0.4] - 2026-10-18

### Added

- Extensions: live transcription now tells speakers apart. Each finished sentence from the transcribe proxy carries a `speaker` label (`"0"`, `"1"`… — a number per stream, not a name), and a sentence spoken by several people arrives as one line per speaker; the meeting recorder extension htrans (1.0.5) shows it as "Speaker N" and writes it into `transcript.md` / `transcript.jsonl`. Captions still being spoken carry no label.

## [2.0.3] - 2026-10-18

### Fixed

- Settings → Extensions: the header now ends "Last checked HH:MM" with what the check found — "· N updates available" or "· all up to date" — so a check that finds nothing new no longer looks as if the button did nothing.
- Settings: **Check for updates** (Halo itself and extensions) no longer stays stuck on "Checking…" with the button disabled when the pushed result arrives before the request's own answer (seen behind a CDN). A status older than the one shown is now ignored.
- Settings: tokens for outbound A2A remotes (`a2a.secrets.<remote>` for each `auth: bearer` remote in `~/.halo/secrets/a2a-remotes.yaml`) are no longer listed under Orphans with a Remove button. They now have their own **A2A remotes** section in the System group. A token whose remote is no longer in the list is still an orphan.
- Tests (contributors): on Windows the server and cli test suites redirected only `HOME`, which `os.homedir()` ignores there, so a test run wrote sample values (`a.secrets.k`, `a.secrets.b`, `a.secrets.k1`, `b.params.k2`, `other.secrets.token`) into the real `%USERPROFILE%\.halo\secrets\settings.yaml`. Tests now stay in their temp home on Windows too. If you ran the tests on Windows, remove those entries in Settings → Orphans.

## [2.0.2] - 2026-10-17

### Added

- AgentCore mode: `halo agentcore` now also serves `POST /invocations`, so the same image can run as an AgentCore runtime with the HTTP protocol (port 8080, set `HALO_PORT=8080`) for callers that can't speak A2A, such as EventBridge Scheduler or a script. A job is `{"prompt": "…"}` or `{"promptFile": "<workspace path>"}`, with an optional `session` (a fixed session keeps the job's history from run to run), `agent` (for a new session) and `id`. By default the request waits up to 10 minutes and answers with the final reply and the files it named on `MEDIA:` lines. With `Accept: text/event-stream` the reply streams as it is written, with a keepalive every 15 s. With `"async": true` you get a receipt at once, and `{"get": "<id>"}` reads a job later. A client that disconnects doesn't stop the run. Sending the same `id` again returns that job instead of running it twice, also after the microVM was replaced, because jobs and their results are kept in the workspace's `a2a.db` on EFS. A new job on a session whose previous job hasn't finished takes it over; the earlier job then reads `superseded`, as it does when an A2A message or a `relay_send` takes the session over. A job cut off by a microVM replacement resumes on the next one, also on a session whose id starts with `cron-` (the hub skill reuses local cron session ids). Sessions run at the `HALO_A2A_ACCESS` level, as A2A tasks do.
- AgentCore mode: `HALO_AGENTCORE_NOTIFY` names a command run when an `/invocations` job finishes. It gets the final reply on stdin and `HALO_SESSION_ID`, `HALO_RUN_STATUS` (`ok` / `error`) and `HALO_WORKSPACE` in its environment, runs outside the agent sandbox and is killed after 5 minutes. This is how a scheduled job pushes its result to Feishu, Slack, Telegram or WeCom (the `notify.py` of the hub skill `agentcore-deploy`) without the channel secrets ever reaching the agent. The microVM reports busy while the command runs, so it isn't reaped halfway.
- AgentCore mode: with `HALO_AGENTCORE_SESSION_DIRS=1` each AgentCore runtime session id gets its own workspace `<base>/<session id>` on the EFS, created from `<base>/.template` on its first call. A root process mounts that folder at `/workspace` and hides the rest of the EFS, then runs Halo there as an unprivileged user (uid/gid 1000, no capabilities) with only an allowlisted environment, so channel secrets stay out of the agent's reach; Halo's own tuning variables (`HALO_SHELL_TIMEOUT`, `HALO_MODEL_TIMEOUT`, `HALO_MAX_CONTEXT_TOKENS` and the like) pass through, model API keys don't — models run on Bedrock with the runtime role, or with a key written into the image's `/home/node/.halo`. If any of that setup fails, the runtime answers 503 instead of serving a half-isolated workspace. This keeps callers on one runtime from seeing each other's files by accident. It is not a hard boundary: the microVM offers no network isolation, so an agent that sets out to can still reach other sessions' folders on the same EFS. Give callers that don't trust each other separate runtimes (the `agentcore-deploy` skill creates its own EFS, access point and role for each deploy). Requests without a valid `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` header are refused with 400.
- Observability: the standard `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` / `false` environment variable now overrides `general.observability.capture_content`, so a container (an AgentCore runtime) can turn prompt and reply text on spans on or off from its environment alone, like the endpoint, headers and service name already could.
- Settings → Extensions: every installed extension now has an on / off switch. An extension switched off behaves as if it were uninstalled: it no longer opens its file types, shows no Open with entry, activity-bar page or chat-bar button, its skills disappear and its settings section is hidden. Its files and settings values are kept, and it comes back exactly as it was when you switch it on again. A tab with unsaved changes stays open on it with a "turned off — save your changes" banner, and the "no built-in preview" page names an extension that is off for that file type. A fresh install starts on, an update keeps the switch, and removing an extension forgets it. The switch is stored in `~/.halo/global/extensions/.state.json`; over the API it is `PATCH /api/extensions/:id { enabled }`.
- Settings → Extensions: **Check for updates** in the header, with the time of the last check, and an **Update** button on every extension a newer version is out for. Each extension's version info comes from one small `update.json` file, read from the hub (Settings → Skills → extension → new `hub_base`, empty = halo-hub on GitHub) or from the address the extension's own manifest names in its new `source` field. One click downloads the new version, checks it against the sha256 in `update.json` and its id and version, and installs it in place; open tabs move to the new version as with any upgrade, and an extension that is off stays off. A version that needs a newer Halo says "needs Halo X — upgrade Halo first" instead of offering the button, and an older version is never offered. A check runs when you open the list and the last one is over a day old, or when you press the button (at most once a minute); results are pushed to every open admin and nothing is checked on a timer. A source that can't be read shows one grey line on that row ("No update info at the source", "Update source unreachable: …"), and offline it stays that way until the next check.
- Settings: the version line at the bottom of the sidebar now has **Check for updates** for Halo itself. When a newer release is on npm it shows "New version X", the command `halo upgrade && halo server restart` with a copy button, a reminder that a systemd system unit needs `sudo`, and a link to the release notes; the desktop app links to the new installer instead. It only notifies — nothing is downloaded or restarted for you. It checks when Settings is opened (at most once a day) or on the button, uses `npm_config_registry` when the server runs with an https npm mirror, and source builds show "Source build — not checked".

### Changed

- `halo agentcore` takes its port from `HALO_PORT` when `-p` isn't given (still 9000 by default).
- `/extension install <id>` now installs the version named by `<hub_base>/<id>/update.json`, the same file the admin's update check reads, instead of picking the newest `<id>-v*` release through the GitHub / Gitea / Forgejo / GitLab release API or a git tag. Downloads are https only, the package must match the sha256, id and version in `update.json`, and a version whose `minHalo` is newer than the installed Halo is refused with "upgrade Halo first: halo upgrade && halo server restart". A mirror (intranet server, S3, CDN) only needs `hub_base` set; a `hub_repo` that isn't on GitHub now needs `hub_base` set to install by id. Installing from a git URL or a local repo by id is gone — install the zip by path instead. `/extension models` still takes the newest `models-v*` release from `hub_repo` as before.

### Fixed

- Cron: creating or editing a job with a timezone that isn't a valid IANA name (e.g. a typo like `Asia/Shangai`) is now refused with `400 invalid timezone: <value>`, and the admin form shows that error when you save. Before, the job was saved, showed as enabled, and never fired; the only trace was one warning in the server log. Jobs written by the cron skill helper (`manage-cron.py --timezone`) are still not checked and fall back to that one warning.
- A dev server started with `HALO_BADGE=DEV` now always prints the startup line saying it leaves workspace `runtime.lock` and boot cleanup to the owning server. At the default `warn` log level that line was swallowed, so the dev journal showed only the listen banner.
- Replacing an extension no longer fails when the old copy can't be deleted right away (Windows reported `EBUSY` and the upload or update answered 500 although the new version was already in place). The removal is retried and, if it still fails, only logged.

## [2.0.1] - 2026-10-17

### Fixed

- Models reached over the OpenAI chat-completions format (DeepSeek, Kimi, GLM, Doubao, Hunyuan, Gemini, generic OpenAI-compatible endpoints): when the model's reply stream stops partway through without an error, the turn is now retried with the usual backoff, as it already was for Claude and the Anthropic API format. Before, it ended as an empty or cut-off reply, which a sub-agent reported as `(no output)`. On the retry the model thinks again from the start, so its thinking streams a second time. A DeepSeek reply the server cut off (`finish_reason: insufficient_system_resource` for lack of resources, or `aborted`) is retried the same way. A self-hosted or third-party OpenAI-compatible endpoint must send a `finish_reason` in its stream: one that never does is now retried up to the limit on every turn before it fails.
- Cron: a one-shot job still running when the schedule was reloaded or edited is no longer marked `missed`; it ends with its real status. After a server restart, a one-shot whose run was cut off shows `failed` and is disabled, instead of staying enabled past its time. A job whose schedule or timezone the scheduler can't parse logs one warning, not one on every check.

## [2.0.0] - 2026-10-16

### Changed

- Sessions are stored in a new format. Each session is now two append-only logs, `<id>.ui.jsonl` (what the chat shows) and `<id>.raw.jsonl` (the model's history), instead of one `<id>.json` that was read, merged and rewritten whole on every save. A save now writes only what changed: on a 31 MB session a save blocked the server for about 400 ms and rewrote 31 MB; it now takes under 1 ms and appends a few KB. Title, turn count, tokens and the latest output now live only in the workspace database (`halo.db`); internal evolution / scoring sessions get a database of their own, `~/.halo/global/internal-sessions/halo.db`.
- Long chat history is archived when a turn ends, once the active log passes 5 MB (was: during a compact, over 3 MB). A compaction summary is never where the archive cuts, so it stays next to the turn it summarises.
- An interrupted reply is saved once, under the same id it streamed with, so after a reload the partial answer appears once instead of being written again under a new id on every save.
- New command `halo sessions migrate v1 v2` converts every 1.x session of a workspace at once. Stop the server first.
- Less file-system work per request and per tool call, which matters most when the workspace or `~/.halo` is on network storage (NFS / EFS, as in AgentCore mode): a workspace's `.halo/` folders are set up once per server process instead of on every request; sandboxed file and shell tools look up the files they hide with one directory listing instead of one check per file (still on every call, so a sensitive file created later is still hidden); session saves no longer check the file before every write, and a save with nothing new no longer touches the disk; the log file's folder is no longer re-created before every line; AgentCore's health check and lease heartbeat each skip one lookup. If another process (a cron run, the TUI, `halo cli -s`) writes a session between this server's turns, the next turn first reads what it wrote instead of overwriting it — both the chat log and the model history keep every turn.

### Fixed

- Deleting an exchange from the chat now finds its turn in the model's history by the message's arrival time instead of its text. Before, with the same short prompt sent more than once ("continue"), it could remove a different turn from the model's history than the one removed on screen. A message merged into one turn with others (sent while the agent was busy), or sent with a skill or an @scope, can now be deleted on its own. A message the model never received (lost to a restart while queued) is refused instead of matched by its text.
- A command an agent was running when the server restarted is now reported to it as cut off by the restart, with the output it had produced so far, instead of as an ordinary failure. Once a restart begins, agents start no new commands, model calls or automatic context compactions, so no tokens are spent on a reply the restart would cut off (a call already under way finishes or is cut off as before). Stopping an agent during that window still works. Their work resumes after the restart as before.
- After a restart, an agent that was idle while only its sub-agents were running is now told exactly that, with the ids of the sessions in its tree that were cut off. Before, it was told its own work had been interrupted mid-step.
- AgentCore mode: the workspace databases (`halo.db`, `a2a.db`, `runs.db` on EFS) now flush every commit to storage. Before, a commit could sit in the microVM's cache for seconds, so a microVM that died could lose its last task updates — a task the caller had just been given unknown to the next microVM, a completed task reported as FAILED, or an interrupted run not resumed. Costs about one storage flush per commit (~10 per turn plus one per tool call). Normal server mode is unchanged.
- Claude on Bedrock, and models reached over the Anthropic API format (Anthropic, MiniMax, Qwen, Anthropic-compatible endpoints): when the model's reply stream stops partway through without an error, the turn is now retried with the usual backoff. Before, it ended as an empty reply, which a sub-agent reported as `(no output)`. On the retry the model thinks again from the start, so its thinking streams a second time.
- Cron: the first scheduled run after a server restart, and a one-time run, no longer get skipped without any trace. About 1 in 10 first runs after a restart used to be skipped: no run, no error, no log line, and a one-time task never ran at all. This happened when the timer woke a fraction of a millisecond early and the scheduling library (croner 10.0.1) then recalculated past the run it was about to start. Halo now runs the timers itself and uses croner only to work out the run times. A timer that wakes early keeps waiting for the same run time. A "schedule invalid" or crashed scheduled run is now logged at warn level, so it shows up with the default log level.

### Upgrade notes

- Session store 2.0: a 1.x session is converted the first time it is opened. After upgrading, stop the server and run `halo sessions migrate v1 v2` once in every workspace root to convert the rest (it also finishes conversions cut off before their old files were removed); it exits non-zero if any session failed, and those sessions keep their old files. Each session's 1.x files are **deleted** once its new files have been read back and checked, so going back to 1.x afterwards shows converted sessions (and sessions created on 2.0) empty.
- Workspace sqlite migration v3 adds `agent_sessions.output` and `last_activity_at`.
- While one process converts a 1.x session (the server, a cron run, the TUI), another opening the same session waits for it, up to 10 s, blocking that process meanwhile. Running `halo sessions migrate v1 v2` right after upgrading keeps this off the live path.
- The test-chat session routes (`/api/agent-configs/:id/sessions`) still read the 1.x `.json` files only, so sessions created on 2.0 don't appear there.

## [1.6.7] - 2026-10-15

### Changed

- Ask an agent about an installed extension and it now reads that extension's own `README.md` (and `DESIGN.md`) from `~/.halo/global/extensions/<id>/` instead of guessing. Extensions add nothing to prompts on their own; agent instructions still come only from an extension skill you enable.

### Fixed

- A model key set to `<<ENV_NAME>>` whose variable isn't set in the server's environment no longer goes out as the literal key and comes back as a 401 that never names the variable. The turn now stops before the request with one error naming the provider, the field and the variable, and saying how to fix it (background servers and the desktop app opened from the Dock don't read `~/.bashrc` / `~/.zshrc`). AWS access keys are checked the same way. The Settings page also warns under any field whose variable is unset.
- Deleting a session over the WebSocket (`session:delete`) now also removes its session files, archive segments and sub-agent sessions from disk, as the REST delete already did. Before, a client that only used the WebSocket left the files behind.

## [1.6.6] - 2026-10-14

### Changed

- Halo City: `/api/show/state` now sends an ETag, so while the server is idle the city's poll every 7 s gets an empty 304 instead of the full snapshot, cutting most of that traffic; a full answer comes back at most once a minute. The extension needs no change: the browser revalidates and hands it the cached snapshot.
- Models: Xiaomi MiMo drops `mimo-v2.5-pro` and `mimo-v2.5` ahead of their official 2026-10-21 retirement; MiMo v2.6 Pro / Flash remain. An agent still pointed at a v2.5 id should be switched to a v2.6 one. The hub's model pack carries the same change.
- Lint now also covers `core`, `acp-adapter` and every package's tests, in CI too.

### Fixed

- A2A: revalidating an agent card now gets a 304 when it hasn't changed. Before, it never did: once the card was gzipped its ETag became `W/"…"`, and the server compared `If-None-Match` exactly instead of weakly. The card's ETag is now always weak, so a 200 (gzipped or not) and its 304 carry the same tag.
- Responses under 1 KiB are no longer gzipped. Small JSON replies such as `/api/health` were compressed anyway, because the 1 KiB threshold only applied to responses that already declared their length. A 304 now also carries `Vary: Accept-Encoding`, like the 200 it stands for.
- Cron: a long report pushed to Slack, Feishu or WeCom is now split into several messages at the same length as a chat reply (35 000 / 4500 / 5000 characters), as Telegram and WeChat already were, instead of going out as one message the channel could reject. If one part fails, the run row says which (`chunk i/n: …`); the parts before it were delivered. Slack and Feishu pushes are also formatted like chat replies now, so `**bold**` no longer shows up literally; on Feishu a `MEDIA:` path keeps its underscores.

## [1.6.5] - 2026-10-13

### Added

- Extensions: a manifest can declare `activity` to get its own activity-bar entry — a full-width page that unloads when you switch away, with an svg / png icon drawn as a mask in the bar's color. An extension with `activity` may list `extensions: []`.
- Extensions: a manifest can declare `chatbar` to add a button to the chat input toolbar. Clicking it opens the extension in a small panel above the input box, and the extension can insert text at the cursor. It can't send the message; you still press Send. The panel stays open when you click elsewhere and unloads when you close it — unless the extension reports it is still busy, in which case it is asked to finish first (`close-request`, up to 35 s; closing again unloads it at once). An extension with `chatbar` may list `extensions: []`.
- On-device speech-to-text for extensions: an extension that declares capability `stt-local` can stream microphone audio to `/api/stt/stream` and get text back. SenseVoice-Small and Silero VAD run in the server through `sherpa-onnx-node`, with no cloud service and no keys. They handle Mandarin, Cantonese, English, Japanese and Korean, with the language detected automatically. The server downloads the ~240 MB of model files to `~/.halo/global/stt-models/` when such an extension is installed or first used. It tries Hugging Face first and falls back to ModelScope, checks each file against a pinned sha256, and resumes interrupted downloads. Progress shows in the extension. One segment decodes at a time, server-wide, on up to 4 cores. The recognizer stays loaded (about 400 MB) once used. The desktop app ships the native library for Windows x64 and Apple-silicon macOS.

### Changed

- Halo City moved to halo-hub as the `halo-city` extension, and the `halo-city/` folder is gone from this repo. Install it and Halo City opens from the activity bar: `/api/show/state` and `/api/show/session` now accept the admin login cookie when no token is sent, treated as `full`. A standalone deployment with a web token keeps working as before.

### Fixed

- Cron: a stateless job's per-run sessions are no longer left behind for good. Deleting a job with the cron skill's `manage-cron.py delete` now leaves its runs to the server, which deletes them together with their sessions on its next pass (also right after boot); a job whose workspace was changed still finds the sessions it ran in the old workspace; and a job deleted while a stateless run is in flight cleans up that run's session once it finishes.

## [1.6.4] - 2026-10-12

### Added

- Explorer: Download works on folders and the whole workspace. A confirm shows the approximate size and file count first, and you get one zip that the server streams as it builds; `node_modules`, `.git` and other build/cache folders are left out unless you tick the checkbox, `.env` files, secrets and Halo session data always are, and `_halo-excluded.txt` in the zip lists what was left out.
- Models: Google Gemini provider (`gemini`, key `GEMINI_API_KEY`) — Gemini 3.8 Flash (default) and 3.5 Flash-Lite over the Gemini API's OpenAI-compatible endpoint, with tool calls, streaming thinking summaries, implicit prompt caching and image input on Flash-Lite. A small `gemini` runtime replays Gemini 3's tool-call thought signatures and fixes its `stop` finish reason on tool-call replies, which plain OpenAI-compatible mode can't do — so the hub copy needs this release.

### Changed

- `halo server` on Linux with systemd: `start -d` and `restart` now run the server as a systemd user service (`~/.config/systemd/user/halo.service`, written and enabled for you, with linger turned on so it starts at boot and comes back 5 s after a crash). Your shell's environment is saved to `~/.halo/secrets/server.env` for it. If a system unit already runs `halo server start` as you, like the `halo.service` in the deploy guide, that unit is started instead. `stop`, `restart` and `status` on a server a systemd unit runs now go through `systemctl` (a system unit may need `sudo`). Before, `restart` started a second server outside the unit, and the unit then kept failing with "another halo server is already running". An existing `-d` server moves under the service on the next `halo server restart`. macOS, Windows and Linux without systemd keep the built-in `-d` supervisor.
- `halo setup`: the model-key step now defaults to **Configure…** instead of Skip, and binding to a provider rebinds every built-in agent, including the internal `/evo` ones, which used to stay on Bedrock.
- `halo setup -y` with `HALO_DEFAULT_PROVIDER=<id>`: when that provider's key variable is set (e.g. `DEEPSEEK_API_KEY`), setup writes its `<<NAME>>` placeholder into `settings.yaml`, so a Docker / CI install needs no hand-written settings file. The key itself is never stored; Bedrock is left to the AWS credential chain.
- `halo --version` prints to stdout, so `$(halo --version)` works. Scripts that used `2>&1` keep working.

### Fixed

- Observability: a changed or cleared `general.observability.endpoint` (and headers / service name) now reaches cron and evolution runs on their next run. Before, they kept the value the server booted with until the server restarted; the server's own export still switches on restart.
- Desktop (Windows): the installer's leftover-process cleanup no longer breaks when the install path contains `'`, and treats `[` `]` in it literally.
- Notebook: the Jupyter server starts in the home folder instead of the Halo server's working directory, so on the desktop app it no longer keeps the install folder open.
- `halo` on Node.js older than 22 exits with the version it found and how to upgrade, instead of crashing with `Invalid regular expression flags`.
- `halo cli "<prompt>"` no longer hangs when stdin is open but idle (ssh without `-t`, CI): with a positional prompt, stdin is read only if data arrives within 0.5 s. With no prompt argument it still waits for stdin, and after 1 s prints a hint saying so.
- Server startup: the server now always prints a line saying it is listening, whatever the log level, so `halo server start` in the foreground no longer looks silent. The line gives the real address. With no host set, the server listens on all network interfaces; the line says so and adds a note on exposure. It used to claim `localhost`. A bundle install no longer prints the "monorepo root not found" warning on every start.
- OS sandbox warning: when bubblewrap is missing, or AppArmor stops it from creating namespaces, the server warns once at boot with the specific fix (`apt install bubblewrap`, or a link to the AppArmor profile). `halo cli` / `tui` print the same warning only for `--access workspace|readonly`, the cases where shell_exec actually stops working. Before, every CLI command repeated a warning that gave no fix.

## [1.6.3] - 2026-10-11

### Fixed

- Skills: the slash-command popup, the Skills page and the agent form's skill picker update live in every open admin tab when a skill is created, deleted, enabled or disabled — from the Skills tab, `/skill disable|enable|delete` in any chat or channel, the REST API, or an agent writing a workspace skill folder (new WS frame `skills:changed`).
- Notebook kernel proxy: the channels socket forwards the client's `session_id` to Jupyter, so a client that reconnects after a page reload gets the output and replies its kernel sent meanwhile (ipynb 2.0.1 rejoins its running kernel after a reload).
- Desktop (Windows): the installer now closes an orphaned bundled `node.exe` (its Halo window already gone) before upgrading. It looked processes up by a path the 32-bit installer can't read, so the orphan was never found and the installer kept prompting "Halo cannot be closed".

### Changed

- Cron: stateless jobs keep their newest 10 runs, and a pruned or deleted run takes its per-run session with it, unless that session is still running or the user continued it. Stateful jobs still keep 100 runs, and their session is never deleted.
- INDEX.md (this repo) slimmed to short per-subsystem entries; the detail lives in the design docs. The workspace skill's tidy mode now flags an INDEX section that has grown past a short paragraph, since INDEX is injected into every agent's prompt on every turn.
- CI: `actions/checkout` / `actions/setup-node` v4 → v7 (Node 24 runtime).

## [1.6.2] - 2026-10-11

### Fixed

- Chat (debug mode): a usage badge stays with its tool call when a message arrives mid-turn. Before, the call moved below the new message while its badge stayed above, attached to the previous call.
- Chat: an error that arrives mid-turn is saved where it showed live, after the tools that had already run. Before, a refresh moved it above them.
- Chat (debug mode): thinking streams live in the same panel as with debug off. Before, a thinking-only bubble stayed on the spinner and then jumped straight to the collapsed header.
- Cron skill (`manage-cron.py`): `update --schedule` / `--run-at` switches the trigger mode like REST PUT. Before, `--run-at` on a recurring job kept both, and the one-shot auto-disable then stopped the schedule too. `create --id` now uses the session-id charset, and bad `--targets` JSON is an `error:` line instead of a traceback.
- Slash commands follow skill changes made in the Skills tab (toggle, add, remove) and extension install / uninstall without reopening the chat.
- Models: thinking off now really turns thinking off on DeepSeek and Qwen. Both think by default, and Halo used to send `enabled` (DeepSeek) or nothing (Qwen).
- Models: DeepSeek sends the chosen effort (`reasoning_effort`). Before, every agent ran at the API default (high).

### Changed

- WS: a sub-agent's thinking and text (`chat:thinking` / `chat:stream` with a `taskId`) are no longer pushed to the admin. No view rendered them; its status, tool and error frames are unchanged, and its log still loads from disk in the Sessions tab.
- Skills: skill frontmatter, settings sections and extension skill manifests are cached by mtime, so `/help` and the skill list stop re-reading every SKILL.md.
- Models (revision 2026101101):
  - DeepSeek effort presets are the API's own low / high / max, default high. An older agent's medium / xhigh still works; the API folds them to high.
  - Qwen 3.8 Max / Flash use `output_config.effort` (low / medium / xhigh). Agents with an explicit `budget_tokens` keep sending it.
  - Hunyuan max output follows the TokenHub model list: Hy3 128K, Hy4 preview 64K.

## [1.6.1] - 2026-10-10

### Added

- Extensions: notebook execution for the ipynb viewer (2.0.0+). Halo starts a local `jupyter server` on demand and proxies a fixed whitelist of it: `/api/jupyter/status`, `kernelspecs`, kernel start / interrupt / restart / shutdown and WS `/api/jupyter/channels`.
  - Kernels are real kernels on the Halo machine (any installed kernelspec), started in the notebook's folder. Jupyter is not bundled (`pip install jupyter_server ipykernel`).
  - Same trust as the terminal: unsandboxed as the service user, admin cookie only, not in AgentCore mode, child env without Halo secrets.
  - Closing the tab shuts the kernel down after a 60 s grace; idle kernels are culled after 1 h; Halo exit stops everything.
  - Settings `general.jupyter.enabled` (default on) and `general.jupyter.path` (empty = PATH), no restart needed. The host signals support with `init.jupyter: { projectId }`.
- Canvas: **Annotate** on image previews (not SVG; main editor only).
  - Tools: pen, rectangle and arrow in red / yellow / green / blue, with undo (also Ctrl/Cmd+Z) and clear.
  - **Send to chat** attaches `<name>-annotated.png` at full resolution (long edge capped at 4096) and closes the board.
  - Zoom and pan stay live (middle-drag pans), a second finger is ignored, and Esc exits.
  - Marks are never saved: exiting, switching tabs or a change on disk discards them.
  - A text-only model gets a notice instead of an attachment; a render failure shows an inline error.
- Extensions can ship skills (`<ext>/skills/<id>/`, id `<ext>` or `<ext>-*`).
  - They are listed read-only under Skills → Extensions and enabled per agent like any skill.
  - A same-id workspace or global skill overrides them (precedence workspace > global > extension).
  - They disappear as soon as the extension is uninstalled.
- CLI: `halo cli` / `halo tui --dir <path>` focuses a session on a workspace sub-folder, whose `.halo/INSTRUCTIONS.md` chain joins the system prompt.
  - It re-points a resumed session in place, and `--dir .` returns to the root.
  - `/new` keeps the folder.
- Cron: a per-job folder, and a "new session every run" (stateless) mode whose per-run sessions stay in the Sessions tab.
- Models: per-model `endpoints:` narrow a provider's endpoint list to the regions that serve the model; the agent form switches endpoint on a model change and warns about off-list ones.
- Models: per-model `maxContextWindow` (the real limit: input clamp and the form's max hint) and `compressAt`. `contextWindow` is now the recommended window (≤ 272K).
- Models: Doubao Seed 2.1 Pro (default, image input), Hunyuan hy3 (default) and hy4-preview, Kimi k2.7-code and k2.7-code-highspeed, and Qwen 3.8 Max (default), 3.7 Plus and 3.8 Flash.
- Models: the generic Anthropic / OpenAI providers list callable Bedrock Mantle models and default to Mantle us-east-1 (Opus 5.5 / Haiku 4.5, GPT-5.5 / 5.4). The legacy Sonnet 4.6 / GPT-4o placeholders are kept at the end of the list.

### Changed

- Editor: open tabs follow the disk. A `change` or `add` (a rename over the file) refreshes every open buffer of that path in all panes, built-in previews remount when the file is newer on disk, and the HTML preview reloads when its `.html` changes.
- Chat: rename and delete moved off the session rows into a right-click menu (long-press on touch), so moving across the list no longer brushes a delete button.
- Models: the registry's recommended context window, compressAt, verbosity, effort and cache TTL are written into an agent only when it is created. An explicitly set global `compact.compress_at` still wins. Existing agents keep their effective settings.
- Models: `halo models install` asks consent only for a new provider or for URLs the provider doesn't already use (a model's `endpoints:` included). It also refuses malformed context fields and non-https endpoint URLs.
- CLI: `-s <id>` with a different `-a` is refused (exit non-zero, session untouched); a fallback resume with a different `-a` starts a new session.
- Cron: a stateful job's agent is fixed once its session exists. A change is refused only when the edit alters agent, session, mode or workspace; enabling and disabling always work.
- Desktop: Electron 33 → 44.7.0 (Chromium 152, macOS 13+). On macOS, Xbox / PlayStation controllers now go through Apple's GameController framework; the obsolete system-audio loopback switches are dropped (built in since Electron 39).

### Fixed

- Models: turning Hunyuan thinking off now sends `reasoning_effort: "none"` (before, hy3 kept thinking).
- Models: Doubao's max output is 131072, and the 2.0 lite / mini context is 229376 (their real limits).
- Cron: a session-lookup read error fails the run without spawning, instead of running it with no access level.
- Skills: a disabled skill's slash command is gone from the popup and `/help` and refuses to run (before, only the model's skill list honoured the disable).
- Workspace share: a skill that lives only in an extension is listed as extension-provided instead of missing, and disabling an extension skill no longer drops a same-id workspace skill from the bundle.

### Upgrade notes

- Cron: a job whose saved session runs a different agent (allowed before 1.6.1, where `-a` was silently ignored) now fails its runs. Disable it, or pick that agent, a new session or stateless.
- Models: agents with no `context:` block shift to the model's real maximum only for the four Doubao 2.0 models (lite / mini 256000 → 229376, pro / code 256000 → 262144) and hy3-preview (256000 → 262144). Windows above a model's maximum are clamped: Haiku 4.5 (invoke) → 200000, kimi-k2.6 → 262144, MiniMax → 204800, gpt-4o → 128000.
- Models: Doubao 2.0 Pro and 2.0 Code Preview retire on 2026-11-24 (kept, marked).
- The halo-hub models zip of this release needs Halo ≥ 1.6.1. On 1.6.0 it moves Mantle agents with no `model.verbosity` from low to medium, gives Haiku 5.5 agents with no `context:` block 100K, drops Doubao images and leaves Hunyuan thinking on.
- Workspace sqlite migration v2 rebuilds `disabled_items` so it accepts extension scope. An older Halo opening the same workspace logs one "newer halo" warning and carries on.
- Desktop (macOS): Electron 42+ shows notifications only for a code-signed app. The ad-hoc signed dmg logs `notification failed` and only bounces the Dock icon.
- Templates v97: the cron skill learns `--dir` / `--stateless` and the agent lock; the model providers move to revision 2026101005.

## [1.6.0] - 2026-10-09

### Breaking

- AgentCore: the HTTP-protocol runtime mode (`HALO_RUNTIME_MODE=agentcore`, `/invocations`, WS `/ws`, per-user workspaces) is removed. Its replacement is `halo agentcore`, which speaks A2A (see Added).
- The `packages/agentcore-demo` and `packages/web-demo` sample packages are removed. Custom frontends use the Web channel's HTTP + SSE API directly.

### Added

- A2A v1.0 between Halo servers (JSON-RPC binding).
  - **Inbound:** any workspace under the base dir with a `.halo/agent-card.json` is served at `/a2a/<path>`, authed by a web-channel token bound to that workspace. A readonly / observer token gets a fixed read-only profile. Results go back by webhook push (persisted outbox), blocking `SendMessage` (≤10 min) or SSE.
  - **Outbound:** `tools: [a2a_send]` brings `a2a_send` / `a2a_stop` / `a2a_read` / `a2a_list` at every access level except that read-only profile. Remotes live in the server-wide, full-only `~/.halo/secrets/a2a-remotes.yaml`; tokens live in `a2a.secrets.<remote>`.
  - **Results:** the remote's result arrives as one `[A2A report · …]` message per dispatch, with `[A2A interim report · …]` for answered follow-ups. An incoming push is only a doorbell: the content is always fetched back with `GetTask`.
  - **Images:** text and image parts, up to 5 MB per image and 10 MB per message or result. `MEDIA:` images in a result come back to the caller.
  - **Egress:** every outbound URL passes `general.a2a.url_allowlist` (default: tailnet only; link-local is always refused).
- AgentCore: `halo agentcore --workspace <path>` runs the server as an Amazon Bedrock AgentCore Runtime container speaking A2A.
  - It serves `GET /ping` (HealthyBusy while work is running), `POST /` (streaming included) and the agent card. One fixed workspace on EFS holds the state.
  - A heartbeat lease lets only one microVM in at a time.
  - A task cut off mid-run resumes on the next invocation.
  - On the caller side, a remote with `auth: sigv4` signs its requests and retries the brief lease-busy window.
- Extensions: an `fs-read` capability (scoped workspace / system read, stat and list) and a host file picker. The admin's `/fs/stat`, `/fs/raw` and `/fs/browse?files=1` routes refuse the sandbox hidden paths.
- Extensions: maximizing a viewer extension (one without `save`) goes immersive: no chrome, real fullscreen, exit with Esc or the top pill, and a "Back to chat" toast when a reply finishes.
- Admin: the activity bar expands on hover to show each view's name and description; a collapsed session list peeks open on hover.
- Chat: streaming thinking shows as a live panel that tails its own text, then folds to a one-line header.
- Observability: `halo cli` / `halo tui`, and so cron and evolution runs, export OTel too. A `halo.process` attribute tells them apart.
- Models: the bundled provider list adds Claude Haiku 5.5, Grok 4.7 and GLM 5.3, synced with halo-hub `models-v2026.10.08` (templates v95).

### Changed

- Chat: the view follows the bottom by intent. Any upward wheel, touch, key or scrollbar grab detaches it at once, and coming back within 80 px of the end re-attaches it, so scrolling up during a fast stream works.
- Editor: cached previews keep a stable order, so switching tabs no longer reloads a running viewer. Explorer New File with a bundle suffix (`x.htrans`) creates and opens the bundle.

### Fixed

- Agents: a provider error that arrives mid-stream is classified by its code, so a transient one (5xx, overload) retries instead of ending the turn.
- Admin: the Sessions tab header shows the sessions icon (it showed the agent icon), and the Agents tab header has its icon.
- A2A: stopping a turn also ends an outbound agent-card fetch that is still retrying; push payloads no longer copy result image bytes into the outbox (receivers fetch them with `GetTask`).

## [1.5.11] - 2026-10-08

### Added

- Chat: a screenshot button (upload · screenshot · screen · camera) — drag-select a region of a frozen screen still and it lands in the input as an image attachment. Desktop uses its own capture; a plain browser uses the screen picker.
- Terminal: copy / paste keys on Windows / Linux (Ctrl+C copies when there is a selection, Ctrl+Shift+C, Ctrl+V / Ctrl+Shift+V) and a right-click menu (copy / paste / select all / clear); line height 1 so box-drawing rows join up.
- ACP: the `halo acp` adapter conforms to ACP protocol v1 (official TCK: CONFORMANT, 21/21 mandatory checks). `session/cancel` stops the session actually running, `session/load` replays history, `session/list` is implemented, a dropped stream reconnects with backoff and settles the tail, tool call ids come from the server, embedded context and resource links are honoured. Needs server 1.5.11+ (tool-use ids, SSE keepalive, idle subscribe, goal-session addressing).

### Changed

- Interrupt: a soft interrupt now takes effect at the tool-batch boundary — the whole parallel batch finishes before the agent sees the new message. On a hard interrupt, calls that never started are reported as "not run, safe to re-issue" (`[not run — interrupted]` in the UI) instead of "interrupted".
- TUI: resuming a session replays only the last 100 messages; the rest fold into one line, with the full log a ctrl+o away.
- Admin: the current-file chip and the agent selector icon use the active colour while they are in effect / still changeable; the locked agent selector has a plain-words, translated hover hint.
- Skills: the built-in outbound `acp` skill (`/acp kiro|claude`, `ask-<label>` bindings) is removed; startup deletes the stale global copy (templates v92). The inbound ACP adapter stays; same-server halo-to-halo is relay.
- Prompts: Windows agents are told to run the CLI as `halo.cmd` (a bare `halo` launches the desktop app).

### Fixed

- Web: `/web/subscribe` during an idle manual compact returns `complete` instead of hanging; an idle subscribe completes immediately; chat / subscribe send an SSE keepalive every 15 s.
- Web: a token may address the goal session bound to its own session (re-attach, history and stop no longer 403).
- Sessions: `stop_session` / `archive_session` refuse the caller's own session or an ancestor; `relay_stop`, `relay_send` and `relay_interrupt` refuse the caller itself or an ancestor in its own workspace.

## [1.5.10] - 2026-10-07

### Added

- Chat: live capture works in a plain browser, not only the desktop app. Screen share uses the browser's picker and is kept live while bound; the camera stream is held while bound. Needs HTTPS or localhost; mobile browsers have no screen button.
- Chat: screen and camera are independent — either can be on alone, or both at once. With both on, the agent asks via `<<<CAPTURE:screen>>>` / `<<<CAPTURE:camera>>>` / `<<<CAPTURE>>>` (both) and the frames come back in one message.
- Extensions: export. A save-capable extension can hand the host bytes that are written next to the open file, with an overwrite confirm and a banner with a Download link (`init.export`, `export` / `exported` / `export-error` frames; protocol still v1). drawio 1.1.0 and excalidraw 1.1.0 use it for PNG / SVG export.

### Changed

- Chat: the input toolbar is one consistent row — access · agent · source chips | usage ring | attach · screen · camera | face · debug · current file. Every icon is the same size; toggles are grey when off and change only the icon colour when on; Debug is icon-only; the access selector looks like the agent selector (level-coloured icon and a dropdown); clicking an active share / camera button turns it off.

## [1.5.9] - 2026-10-06

### Added

- Extensions: a meeting-recorder-class extension can now own a whole directory (`<title>.htrans/`, opened as one file), capture the microphone / screen audio, and stream audio to a server-side transcription proxy (Amazon Transcribe) that returns live captions without AWS keys reaching the browser. Extensions can declare their own settings (Settings → Extension settings), and follow the admin's theme tokens and UI language live. Transcribe `lang` accepts an explicit list (`zh-CN,en-US`); `auto` defaults to Mandarin, Cantonese and English. Desktop: a screen / system-audio picker, and a leave confirmation while a recording tab is open.
- Face: the agent's face talks back — acknowledgements, snap, voice cues, resume after a blocked voice, a nine-grid — follows the admin theme, and opens with "Hi, I'm Halo." (「你好，我是 Halo。」 in Chinese UI). A face toggle with a pinned tab, receipts and snapshots in the admin.
- Cron: recurring jobs get an active window (`activeFrom` / `activeUntil`) — "pause until" / "send until"; the cron skill takes `--active-from` / `--active-until`.
- Evolution: the scorer follows a stricter rubric — a gate (patch not really in the sandbox → all 0), dry-run-used and probe-fairness checks with score caps, anchor-only scores (100/70/50/30/0), and a `checks` object in `score.json`.
- Admin: an image that fails to load in chat, the markdown preview or the media viewer shows a readable "image unavailable" placeholder instead of the browser's broken-image glyph.

### Changed

- Admin: Settings navigation has a General icon and collapsible groups; the activity bar lists Sessions before Source Control and Agents before Skills; the session-list status dot moved to the bottom status bar.
- Evolution: phase time limits widened — draft / fix 60 min, dry-run / score / apply 45 min.

### Fixed

- Cron: a job's default session id is the job id (was `cron-cron-<id>`); existing jobs keep their old session.
- Admin / CLI: internal agents stay out of the cron picker, the CLI agent list and the Agents page (Internal group is back; the goal agent is hidden).
- Evolution: a draft cut off by a timeout, or that never wrote its target file, now fails instead of being scored.
- Extensions: the transcribe WebSocket upgrade is hardened.

## [1.5.8] - 2026-10-05

### Added

- Face: the agent can show an image on its face (`self.show(path, ms)`, and a `show` beat in `self.play()` so a sequence of pictures plays in order). The dots fly in and gather into the picture's outline, the real image fades in over them, holds (default 6 s, or until the next scene / a click), and fades out as the dots dissolve back. Supports png / jpg / webp / gif / svg; for a diagram the agent writes an SVG and shows that. Combines with `self.voice()` for a talking picture book.
- Models: the model provider list can be updated from the hub without a Halo release or restart. `/extension models` (or telling the agent "更新模型列表" / "update the model list") downloads the hub's newest `models-v*` release and installs each provider yaml into `~/.halo/global/models.d/`, which upgrades never touch; the agent editor, the composer and Settings → Providers pick up the new list right away, no page reload. Each provider yaml now carries a `revision` (`YYYYMMDDNN`); per provider the copy with the higher revision is used (a tie goes to the hub copy, a yaml without one counts as 0). If an update adds a provider or changes a provider's default endpoint or endpoint presets, the agent lists the changes and asks before applying them. A provider that needs a newer Halo (unknown `runtime:`), has no revision, or carries a value in a secret's default is refused; model configs come only from an https GitHub / Gitea / Forgejo / GitLab hub with releases. Existing agents keep their own model and endpoint. New CLI commands `halo models install <dir> [--yes]` and `halo models list`; `halo setup` also offers hub-installed providers.

### Changed

- Chat: every user message is now a single row — time plus a one-line preview. A message with line breaks, or too long for the row, gets an expand arrow and is cut by width with `…` (instead of after 20 characters); a message that fits shows a `·` in the arrow's place, so the times line up.

### Fixed

- Chat: an SVG attached in the admin chat (picker, drag or paste) is now converted to an image the model can see, instead of being dropped with a "format not supported" note. An image the browser can't convert either (e.g. HEIC in Chrome) is refused when attached, with a notice to convert it to png or jpg.

## [1.5.7] - 2026-10-04

### Changed

- Models: each provider yaml in `~/.halo/global/models/` names its implementation in a new `runtime:` field (`anthropic-messages`, `openai-chat`, `bedrock-invoke`, `bedrock-mantle`, or the vendor name such as `kimi` / `deepseek`), and Halo picks the implementation from that field instead of from the provider id. A provider of your own for an Anthropic- or OpenAI-compatible gateway is now just a yaml with `runtime: anthropic-messages` or `runtime: openai-chat` (picked up on the next server start), no code change. A provider yaml without `runtime:`, or with a name Halo doesn't know, fails with an error naming the file. The bundled providers get the field automatically on the next server start or `halo cli` / `halo tui` run.
- CLI: `halo cli` / `halo tui` refresh `~/.halo/global/` on start when the installed templates are older than the bundled ones, like the server does. Before, after `halo upgrade` a CLI-only install kept the old templates until `halo setup` or a server restart.

## [1.5.6] - 2026-10-04

### Added

- Skills: the `extension` skill's hub is configurable in Settings → Skills → extension → `hub_repo` (empty = https://github.com/turmind/halo-hub; `owner/repo` means GitHub). `install <id>` reads the newest `<id>-v*` release zip from a GitHub, Gitea / Forgejo (e.g. codeberg.org) or GitLab (gitlab.com or self-hosted) repo; any other git URL or local repo installs from its newest `<id>-v<x.y.z>` tag, and an extension that needs a build step is refused there with a hint to use its release zip. A failed release lookup (rate limit, private repo, wrong URL) stops with a hint and never falls back to git; `GITHUB_TOKEN` / `GITLAB_TOKEN` / `GITEA_TOKEN` in the server environment are sent when set.

### Changed

- Skills: web-search's deep gear now defaults to us-west-2 for luna and us-east-1 for sol (was us-east-2 for both), and both gears' AWS regions are set in Settings → Skills → web-search (`fast_region`, default us-east-1; `deep_region`). Sol set to us-west-2, where it isn't offered, falls back to us-east-1. The skill description and instructions now state that it runs on AWS Bedrock and which permissions each gear needs.
- Setup: `halo setup` asks only for built-in skills' secret params. Plain skill settings (like the extension hub) stay in Settings → Skills.
- Server: a server started with `HALO_BADGE=DEV` never claims or rewrites a workspace's `.halo/runtime.lock` and runs no restart cleanup (stopping orphaned sub-sessions, resuming interrupted runs); the server without the badge that shares those workspaces owns all of it. Before, a dev server restoring a channel's reply route could take the lock of a workspace prod also serves.
- Agents: a new agent copies the default agent's model config (the workspace's default agent when creating in a workspace and it has one, else the global one). The `general.agent.default_provider` setting is removed; a value left in `settings.yaml` is ignored. If there's no default agent with a model block, the agent gets the first-installed provider's defaults as before (aws-bedrock-claude-invoke when present). `halo setup`'s provider switch no longer writes that setting — it already rebinds the default agent, which new agents now follow.
- Settings: on the General page only language and theme stay visible; every other General setting is in an Advanced section, collapsed by default.

### Fixed

- Settings: saving or resetting a setting the server reads only at startup (`agent.max_retries`, `session.max_queue_size` / `max_nesting_depth`, `compact.keep_messages` / `max_summary_input` / `max_message_slice`, `logging.level`, `observability.*`) shows a notice that the Halo server must be restarted. Before, the save looked applied but the running server kept the old value.
- Settings: `general.sandbox.hidden_dirs` / `hidden_files` add to the built-in hidden list instead of replacing it. Before, setting e.g. `hidden_dirs: ~/.kube` stopped hiding `~/.ssh`, `~/.aws` and the rest of the default list. A built-in entry can no longer be removed from the list in settings. As before, the list applies only to workspace / readonly sessions; Full sessions, the admin file explorer and the terminal are not affected. The fields are empty by default, their descriptions list the built-in entries, and the CLI applies the same rule.
- Editor: the "no built-in preview" page links to the hub set in Settings → Skills → extension → `hub_repo`. Before, it always linked to turmind/halo-hub.
- CLI: `halo setup --help` describes the optional-skill step correctly (it no longer lists aws-knowledge, which is built in) and mentions the built-in skills' secret step.
- Editor: opening a second file of the same heavy-preview type (e.g. two `.ipynb` / `.glb` / `.drawio` files) while one is showing now displays the new file. Before, the preview kept showing the previous file until the tab was reopened.
- Skills: the default agent lists the `extension` skill, so `/extension` shows in the command popup and runs the skill. Before, it was sent as a plain chat message and the agent had no install instructions. `/extension install <id|zip|url>` now passes the source to the agent, which installs right away without asking first, and mentions halo-hub only when asked what's available or when an install fails.

## [1.5.5] - 2026-10-03

### Added

- Admin: the pin, finish-bell and connection-light buttons at the bottom of the activity bar are merged into one quick-toggles gear. A thin bar under the gear shows each item's state: network, finish notification, and in the desktop app also pin and keep-awake. The gear turns red when the connection is down. Click it to open a panel where you switch the items; the panel stays open while you switch.
- Desktop: a "Keep screen awake" toggle, per window. While it's on and the window isn't minimized or hidden, the screen won't sleep or lock. It starts off after a restart and in new windows.
- Skills: workspace share bundles the workspace's own `.halo/settings.yaml`, with secret values blanked.

### Changed

- Admin: a session tab's delete button is a trash icon shown on hover, on every row (was ✕, always visible on the active row).
- Settings: the unused `general.limits.ws_event_buffer` key is removed.

### Fixed

- Agents: a tool call with malformed or truncated JSON arguments gets an error result the model can retry on. Before, it failed the whole model call (Anthropic family) or ran the tool on `{}` (OpenAI family). A reply cut off at the output token limit gets an error for each of its tool calls before the turn stops.
- Agents: OpenAI-compatible and Kimi providers read cached prompt tokens from every key the API reports them under, so cache hits show up in usage.
- Telegram: a long reply split into several messages arrives in order. A cron report over 4000 characters is sent as several messages instead of failing. In groups, builtin commands check the sender against the whitelist, and `/cmd@thisbot` skill commands match.
- WeCom: after a restart the account re-attaches to the last active chat; replies go out as active pushes until the user's next message.
- WeChat: PATCHing an account changes only label / workspace / enabled / access level / language; other keys in the body no longer overwrite its config.
- Web channel: a failed media save or send no longer leaks the session listener, and a client that disconnects ends its stream at once (the turn keeps running).
- Admin: the agent form no longer saves an empty config over `agent.yaml` when the file fails to load or parse; it shows an error with a Retry button.
- Admin: the finish bell rings once after a run of queued turns, not after each one.
- Admin: channel pages show the Observer badge for observer accounts and WeChat's "path does not exist"; Slack and Telegram tokens are masked inputs. Missing translations on the agent page and the channel forms are filled in.
- Admin: Explorer sends one file stat per window focus (was two), and the Sessions page's background refresh fetches only the first page.
- Server: agent operations at workspace scope without a `projectId`, or with an unknown scope, are rejected with 400 instead of acting on the global agent — a DELETE could remove the last global agent. Workspace AGENT.md / INSTRUCTIONS.md routes without a `projectId` are rejected too.
- Settings: resetting a key (e.g. a sandbox setting) takes effect without a restart, and deleting a global-only key at workspace scope is rejected like setting it.
- Server: a failed bundled-doc copy at startup is logged instead of silently skipped.

## [1.5.4] - 2026-10-02

First stable release since 1.4.6. It includes everything in 1.5.0-alpha through 1.5.3-alpha, plus the changes below.

### Changed

- Admin: each session tab leads with one fixed-size status dot instead of a spinner and an unread dot. Pulsing amber means the tab's turn is running, blue means new output arrived while the tab was in the background, and green means idle. A session no tab has loaded yet, or one a reconnect released, shows green. A state change no longer shifts the row's width.
- Admin: the finish bell now rings when any loaded tab finishes a turn, not only the session on screen. The notification raised while the window is unfocused names the session that finished.

## [1.5.3-alpha] - 2026-10-02

### Added

- Admin: chat sessions are tabs. Switching sessions no longer wipes the one you were in: each session you open keeps its own content, scroll position and in-progress output, and background sessions keep streaming and show running / new-message badges. After a reload only the active session loads, and the others load when opened. "+ New Session" and `/session new` open a new draft tab.
- Admin: the session list and the terminal list are Chrome-style vertical tabs. The session list is the tab list. Both lists stay on screen, can be dragged wider, and collapse to a narrow rail. The History / New session buttons next to the input are gone. ✕ on a session deletes it, with its sub-sessions, after a confirm in the UI language. The session list has no 300-session cap any more.
- Admin: the Sessions page keeps the last 20 sessions you viewed in memory and shows them instantly when you switch back, then refreshes them in the background.

### Changed

- WS protocol: one connection now carries a set of subscriptions. `subscribe` adds a session to the set, and the new `unsubscribe` releases its listener while the agent keeps running. `session:clear` / `session:cleared` are removed. `session:switched` means "added to your set" and carries `fromSessionId`. `listener:released` is sent once per released session, and its `sessionId` is no longer nullable. Session-scoped frames carry `sessionId`. Session list REST responses include `status`. On reconnect the admin re-subscribes only the active tab.
- Admin: long user messages collapse to a header row (chevron, send time, first 20 characters), and clicking the row toggles the message. The sub-agent report toggles from its title row the same way. Expanded bodies are capped at 40% of the window height and scroll inside the bubble.
- Sessions: a root session's title comes from its first message. It used to be a creation label such as "Explorer chat". Sub-sessions are still titled from their brief.
- Agents: the default context window is 272K and auto-compact fires at 90% (was 80%). Bundled models with a larger native window are pinned to 272K.
- Prompts: the root `DELEGATION.md` keeps "do it yourself" for light work only. Technical unknowns stay with the worker, and a worker's report should carry the context it gathered so the next brief can reuse it.

### Fixed

- Agents: a long-running sub-agent's log grew without limit because only root sessions moved old messages into archive segments on compact. Sub-sessions now archive into their own file too, and the parent's log is untouched.
- Admin: deleting a session tree left sub-session files on disk.
- Admin: in debug mode, a blank strip appeared above the first message.
- CLI: after `/session switch`, image paste followed the old session's model. Non-interactive `halo cli` output now keeps system notices such as compaction, so cron receives them too.

## [1.5.2-alpha] - 2026-10-01

### Changed

- Prompts: the root `DELEGATION.md` adds two rules. If the cause, the files and the pattern to copy are already settled, do the fix yourself instead of delegating, because a complete brief would restate the whole fix. And state what the conversation has already established as facts in the brief instead of leaving open branches ("if you find X, pick the simplest"), which hand the worker an investigation. 1.5.1-alpha carries the rest of this round's changes; this release also ships the Windows installer, which 1.5.1-alpha does not have.

## [1.5.1-alpha] - 2026-10-01

### Changed

- Agents: the per-model-call timeout is now a 10-minute idle timeout (was 30 minutes), and every streaming provider re-arms it on any data the stream delivers — pings, tool-argument fragments, empty reasoning chunks, SSE comment frames — so a long but live stream is never cut off while a dead connection fails three times sooner.
- Agents: auto-compact has no overall time limit any more (the `general.compact.summarize_timeout_sec` setting is removed; only the model idle timeout bounds it) and can't be interrupted — Stop / Esc during it take effect once it finishes. When the LLM summary fails, Halo compacts locally right away instead of retrying and says so (`Auto-compacted N older messages (local fallback — LLM summary failed: …)`).
- Admin: on the user bubble and the sub-agent report callout, Show more / less is an expand / collapse arrow left of Copy (only when the body is clipped), the Copy / Delete icons are always visible, and the send time sits at the bubble's bottom-right.
- CLI: the TUI status bar shows the session's agent id instead of the model name; its first slot used to read a fixed `agent`. The model still shows in verbose mode's per-turn usage line, the Ctrl+O log viewer and `/session context`.

### Fixed

- Agents: a session whose auto-compact kept failing retried it on every model call, minutes each, and looked frozen with Stop and new messages ignored — the local fallback above ends that.
- Agents: stopping a manual `/compact` reported `Compaction failed` instead of `Compact cancelled`, and `POST /api/web/stop` / the channel `/stop` and `/interrupt` couldn't cancel a manual compact at all (they answered "not running").
- Agents: relay interim reports — a local user's reply in a root that still owed a relay report could be forwarded to the caller, and a target waiting on its own sub-agents lost the answer to a follow-up `relay_send`.
- Agents: an account error (401 / 402 / 403, bad key, no balance) in a relay / sub-agent / goal report now says to fix the model configuration instead of suggesting a re-dispatch that fails the same way.
- Admin: a message or notice that arrived while a reply was streaming was laid out differently live than after a reload; the live view now matches the saved log, and `<<<SHOW>>>` / `<<<CAPTURE>>>` markers fire for every reply of the round, not only the last.
- Admin: after an auto-compact fell back to the local compact, the compacting ring stayed on and new messages kept queueing.
- Admin: a sub-session's in-progress content is saved to its own log on the same rules as a root's, so its detail view no longer loses it on reload, and pending UI logs are flushed on shutdown.
- Editor: after a reload, a restored tab for a file only an extension previews (`.glb`) opened as text.
- Server / Desktop: a graceful shutdown releases the workspace `.halo/runtime.lock`; the desktop app's quit waits for the server process to exit (3 s cap), so a stuck server is killed instead of left holding the port.

## [1.5.0-alpha] - 2026-09-30

### Added

- Agents: replies now stream. Every model provider sends text and thinking to the admin, CLI and TUI as it is generated instead of all at once when the call finishes — Bedrock Claude, the Anthropic-Messages providers (`anthropic`, MiMo, MiniMax, Qwen), the OpenAI chat/completions providers (`openai`, DeepSeek, Kimi, Zhipu, Doubao, Hunyuan) and the Responses API providers (`aws-bedrock-mantle`, `aws-bedrock-openai`). Before, a long thinking turn showed a blank bubble for minutes, and on Bedrock the connection could be dropped with `http2 request did not get a response` after ~15 minutes of silence, before Halo's own timeout ever applied. The per-call model timeout (`timeout.modelRequest` / `HALO_MODEL_TIMEOUT`) is now an idle timeout: it restarts on every chunk, so a slow but alive stream is no longer mistaken for a hang, while a stalled one still fails and retries. Each call also records its time to first token, shown in the admin debug badge and the CLI usage line. Errors that arrive mid-stream (throttling, 5xx, `ModelStreamErrorException`) take the normal backoff-and-retry path, which needed `@aws-sdk/client-bedrock-runtime` bumped to `^3.1142` — on the older SDK they were classified as fatal and ended the turn on the first attempt. A failure after some text has already been shown re-streams into the same message on retry.
- Observability: time to first token is exported for every streamed model call — as a `halo.ttft_ms` attribute on the `chat` span and as the semantic-convention `gen_ai.server.time_to_first_token` histogram (seconds, 1 ms…10 s buckets). Calls that were not streamed record nothing, so the histogram counts streamed calls only.
- Editor: canvas preview extensions — installable viewers for file types the editor has no built-in preview for; the first one is `.glb` 3D models (published in [halo-hub](https://github.com/turmind/halo-hub)). An extension is a static HTML bundle in `~/.halo/global/extensions/<id>/` with a `halo-extension.json` manifest, and the directory *is* the install: the server watches it and pushes the list to every open admin, so installing, upgrading or removing takes effect immediately with no restart or reload. Install from Settings → Extensions (zip upload, remove, invalid directories listed in red), with the new full-access `/extension install <id|zip|url>` skill (`list` / `remove` too), or by copying a directory in. Files with more than one viewer get an **Open with** menu in the preview header (extensions marked `default` win over the built-in preview, `option` ones are offered alongside it). An extension that declares the `save` capability can edit the file: the tab shows a dirty marker and a Save button (Ctrl+S too), and a save that finds the file changed on disk asks whether to overwrite instead of clobbering it (new `PUT /api/files/raw` endpoint). Extensions run in a sandboxed iframe with `allow-scripts allow-same-origin`, the same grant as HTML preview — required so a cookie-authenticated reverse proxy in front of Halo sees its cookie on module-script and `fetch` requests (with an opaque origin the proxy bounced them to its login page and the viewer timed out with "extension unresponsive"). The trade-off is that an extension can reach the page around it, so install only extensions you trust, as with skills. Template v69.
- Models: Claude Sonnet 5.5 (`global.anthropic.claude-sonnet-5-5`) on the Bedrock Invoke provider — 1M context, adaptive thinking with effort low / medium / high / xhigh / max, image input; Sonnet 5 stays listed. The bundled `executor` agent moves to it (effort and 200K working context unchanged) on fresh installs; an install that already set its own `model:` keeps it; template v68.
- Models: GPT-6.1 Sol on both Bedrock OpenAI-compatible providers — `global.openai.gpt-6.1-sol` on `aws-bedrock-openai` (answers from all four regions) and `openai.gpt-6.1-sol` on `aws-bedrock-mantle` (us-east-1 only; the other regions 404). Reasoning effort low / medium / high / xhigh / max (unlike GPT-6 Sol there is no "none" — the API rejects it), image input, 1,050,000 context, 128,000 output; template v73.
- Prompts: root agents get a bundled `DELEGATION.md` — when a task fits a sub-session and when to do it yourself, three checks before `start_session`, and a brief checklist (goal and done criteria, decisions already made in the conversation, known facts, boundaries, verification commands, one task per session). Before, this guidance lived only in the default agent's own prompt, so custom root agents in other workspaces got neither the criteria nor the checklist; it is not gated on having a team. The `start_session` `message` description carries the same checklist, so the model sees it at the call site, and the default agent's now-duplicate "Briefing sub-agents" section is dropped. Workspace-specific routing (agent names, size thresholds) stays in each workspace's `INSTRUCTIONS.md`; this repo's own copy now states its delegation rules as plain runtime facts (interruptions only land between tool calls, workers run in parallel and report back, a worker knows only its brief) with a who-does-what table, and defaults to delegating the doing so the orchestrator stays reachable. Template v71.
- Admin: the user message bubble shows its send time (`HH:mm` in the browser's timezone, full date on hover) next to the Copy / Delete actions, on the Chat page and in the Sessions tab. The Chat page also gets the Debug toggle (bug icon) the Sessions tab already had — usage lines with token counts, latency and model, agent start / done markers and thinking blocks; it is remembered separately from the Sessions tab's setting.

### Changed

- Agents: relay and sub-agent interim reports are now sent at the end of the turn that answered the follow-up, not at the moment `continue_task` is called. The old trigger lost the answer in three cases: a second message was already queued when the turn ended, the model wrote its answer and then called `continue_task` in the same response (only the trailing line was forwarded), and a follow-up that arrived during the opening turn. The forwarded text is now the turn's complete answer, and the `continue_task` tool description asks the model to write its reply before calling it. Relay report headers gained a status field — `· status: completed` or `· status: aborted` on the final report, `· status: still running` on interim ones — and an interim report no longer claims the task was "interrupted"; the `[Relay report` / `[Relay interim report` prefixes are unchanged. Pressing Esc after `continue_task` still sends no interim; the final report covers that turn.
- Agents: the opt-in `draft` self-review tool is removed. Every use cost an extra model round (draft → checklist → revise) and the revised answer was rarely better than the first pass plus thinking. Existing `agent.yaml` files that list `- draft` keep working — the unknown name is ignored — but the admin agent form shows the chip as missing; the bundled default and deep-executor agents no longer list it; template v70.
- Channels: an account with full access can send `MEDIA:` attachments from any path — its shell and file tools are already unrestricted, so the workspace-plus-temp-dir rule protected nothing and only forced the agent to copy the file into `/tmp` first. Other access levels (and cron pushes) keep the rule. A blocked path is no longer dropped silently: WeChat shows a `⚠️ WeChat delivery failed` notice in the session, and Slack / Feishu / WeCom / Telegram reply with the usual upload-failed message (Telegram had no failure path at all before). The `send-file` skill describes the per-level rule; template v72.
- Goal mode: its entry points — the `/goal` command, the admin goal banner / 🎯 badge / composer lock, and creation of new goal sessions — are now hidden and disabled by default behind an internal, global-only setting (`general.goal_mode_enabled`, off unless set in `~/.halo/secrets/settings.yaml`; takes effect after a server restart). The runtime mechanism and all existing goal history and data are left untouched, and the current docs no longer describe it.

### Fixed

- Agents: pressing Esc / Stop while a reply was still streaming left the model with no memory of it — the admin showed the partial text, but the conversation history did not contain it, so the next turn the model said it had not written anything. The text already shown is now kept in history with an `[reply interrupted …]` marker.
- Agents: the CLI / TUI relay error is worded as permanent — relay only runs inside `halo server`, do not retry — and points to the admin UI, an IM / Web channel, or `halo tui -w <workspace path>`. The old "unavailable in this runtime" read like a transient outage, so agents retried the call and told users it was a temporary failure.
- Admin: with sub-agents running, a sub-session's usage row could cut the turn in two and leave its tool calls attached to the next model call's text, in a message no usage row matched; each sub-session usage row now stays in its own assistant message. After switching sessions, frames from the previous session's still-running turn kept arriving and landed in the newly opened one; chat frames now carry their session id and the admin drops those that belong to another session.
- Admin: the sibling-status line appended to a root's merged turn showed raw ISO timestamps (`[System @ 2026-09-29T15:51:02.063Z] … (created …, last active …)`); it now reads `[System]` with relative ages (`42s`, `17m`, `1h05m`). The model still receives the full timestamps.
- Channels: a WeChat reply that failed to send was invisible — the session log showed a normal turn while the message never reached the user. Send failures now add a `⚠️ WeChat delivery failed` notice to the session, and the gateway's `ret=-2 "prepare failed"` names all three known causes (payload over 16 KB, no `context_token`, expired `context_token`) with the age of the token that was echoed, e.g. `context_token age 79m`. The token expires server-side with no fixed lifetime and only the user's own message renews it, so nothing Halo can do fixes an expired one — the user has to write to the bot again. Sending behaviour is unchanged.
- Server: opening a large workspace no longer stalls the file watcher — subscribing took ~13 s on this repo (about 26k files) because every path was tested against 52 separate ignore patterns, during which the admin got no live file changes and the next workspace switch logged `unsubscribe still pending`. The patterns are now one, and the same subscribe takes under a second.

## [1.4.6] - 2026-09-28

### Added

- Models: Zhipu AI (GLM) provider `zhipu` — OpenAI-compatible chat completions on `open.bigmodel.cn`, key from `ZHIPU_API_KEY`. Ships `glm-5.3` (default), `glm-5.3-flash`, `glm-5.3-flashx` and `glm-5.2`; all 1M context / 128K output. Image input (attachments and `view_image`) is on for the two Flash models only — `glm-5.3` and `glm-5.2` are text-only and reject image parts, which is now recognised as a multimodal rejection so a session switched onto them from a vision model drops its old images and carries on instead of failing every turn. The glm-5.3 family always thinks (effort low / high / max); glm-5.2 can switch it off. Output is capped with `max_tokens`, since Zhipu silently ignores `max_completion_tokens`.

## [1.4.5] - 2026-09-28

### Fixed

- Agents: a busy relay target or sub-agent that answered a follow-up in a drained turn, then called `continue_task` to resume, dropped that answer from the eventual relay/report — every turn resets its output, and the end-of-run report only reads the last turn. The follow-up answer is now snapshotted and forwarded as an interim report the moment the resume kicks off: a relay root sends a `[Relay interim report · …]` message (the final report still fires exactly once), a sub-agent tells its parent via `querySession` without marking itself done. Local chat, other-session messages, errored/empty answers and goal workers are unaffected.

## [1.4.4] - 2026-09-27

### Fixed

- Agents: a session that had loaded many images with `view_image` could stop working with Bedrock's `Input is too long.` while far under the token limit — every request re-sends the whole history, images included, and past ~32 MB of request body Bedrock rejects it with the same message as a token overflow (the reported session: 31 PNG renders of 896×896, ~34 MB at 113K tokens). Auto-compact only counts tokens, so it never fired, and the message wasn't recognised, so the turn ended on the first failure. Now: (1) before every model call, once the history's images exceed 20 MB of base64 or 100 images, the oldest are replaced with a placeholder (`view_image it again if still needed`) until both are under half, and a system notice says how many were removed; (2) `Input is too long` is treated as a context overflow, so the turn compacts and retries instead of failing; (3) `view_image` sends an opaque PNG over 256 KB as JPEG when that is smaller, as the admin already does for every attached image — a typical 896×896 render goes from ~850 KB to under 100 KB. Transparent PNGs, small PNGs and other formats are sent as before, and the file on disk is never changed.

## [1.4.3] - 2026-09-27

### Fixed

- Agents: on the OpenAI-format runtimes, an image returned by `view_image` never reached the model — the tool result was flattened to the text `[image]`, so the model answered from the file name and whatever else was in context. Affected: GPT / Grok / Kimi K3 on Bedrock (`aws-bedrock-mantle` / `aws-bedrock-openai`, Responses API), Kimi (`kimi-k3`), DeepSeek (`deepseek-flash`) and the generic `openai` provider. The Responses API now gets `input_image` parts inside `function_call_output`; the Chat Completions runtimes, whose `tool` messages are text-only, send the images in a user message right after the tool messages. On the generic `openai` provider, images the user attached were dropped as well — user content was sent as text only; it now carries `image_url` parts. Claude, Qwen, MiniMax and MiMo already passed images through; Doubao and Hunyuan register no image-capable models, so they are not offered `view_image`.

## [1.4.2] - 2026-09-26

### Fixed

- Channels: after a server restart, WeChat / Telegram / Slack / Feishu replies from a session that resumed on its own (the run-ledger restart nudge, a queued turn, a message typed in the admin) were dropped until the user wrote to the bot again — the reply route only existed in memory and was only created by an inbound message. Each account now re-wires, at start, the latest existing session of every conversation it can address from the account row: WeChat users with a stored `context_token`; the `lastActiveChatId` conversation on Telegram (private chats only — a group chat id doesn't say whose session it was), Slack (DM or channel thread) and Feishu (p2p only — a group-thread reply needs the inbound message id, which isn't persisted). Other conversations re-wire on their next inbound message as before. No session is created, and a workspace whose runtime another live server owns is skipped. Failed WeChat / Telegram / Slack reply sends now log at `warn` instead of `info`, so they show up at the default log level.
- Channels: WeChat cron attachments now echo the recipient's `context_token` like the cron text does — an attachment send is also a `sendmessage`, and without the token the gateway intermittently rejected it with `ret=-2 "prepare failed"`.

## [1.4.1] - 2026-09-26

### Added

- Docs: new bundled guide `guide/delegation-and-access.md` — scope override, when config edits take effect, team / roster / `start_session` checks and errors, nesting depth, access levels and where each entry point's level comes from, relay. The halo skill points to it; template v66.

### Fixed

- Docs: `dev/tools.md` said the Web channel defaults to full access (every channel account defaults to readonly) and that hand-edited sandbox `hidden_*` / `writable_dirs` lists apply immediately (only a save through the settings API re-applies them; a hand edit of `settings.yaml` waits for the next restart).

## [1.4.0] - 2026-09-25

### Added

- Cron: a job can run inside an existing root session instead of its own `cron-<jobId>` — pick one in the admin Cron form (recent root sessions, or type an id), send `sessionId` on `POST`/`PUT /api/cron/jobs`, or pass `--session` to the cron skill. The session keeps its own agent and access level; a fire is skipped (recorded as `skipped`) while a turn is running in that session or another job's run is on it, and a message sent into the session while its run is in flight can lose one of the two turns (logged as a warning, not prevented). `cron.db` gains a nullable `session_id` column (migration v2); template v65.
- Sandbox: `workspace` / `readonly` sessions now work on macOS. `shell_exec` runs under `/usr/bin/sandbox-exec` with a profile of the same shape as the Linux bwrap mounts. Before this, those levels lost `shell_exec` on a Mac. `/api/health` reports the backend as `sandbox: "bwrap" | "seatbelt" | null`.
- Chat: an access-level selector (Full / Workspace / Readonly) sits leftmost in the message input toolbar. It applies from the next message and is locked to Full when the host has no sandbox (Windows).
- Sandbox: `rm` / `rmdir` aimed at `/`, `$HOME`, `~/.halo`, the workspace root, one of their parents or a system directory is refused at every access level, Full included (not on Windows). It is a guard against typos, not a shell parser.

### Changed

- Models: the MiMo provider shows as "Xiaomi MiMo" (id `mimo-token-plan-china` unchanged, existing configs keep working) and its endpoint presets now cover the Token Plan Singapore / Europe clusters plus the pay-as-you-go `https://api.xiaomimimo.com/anthropic` — `sk-` keys only work there, `tp-`/`ttp-` keys only on the `token-plan-*` hosts; template v63.

- Default agent templates (default / goal / deep-executor / evolution internals) moved to Claude Opus 5.5 — prompt caching and thinking effort unchanged; template v61 reseeds existing installs, but an install that already set its own `model:` keeps it. The agent skill's model guidance and the new-skill model-override dropdown follow (the dropdown's old Opus entry, `claude-opus-4-6`, wasn't a registry id at all).
- Build: `build-bundle.mjs` writes to `packages/cli/dist-pub/` only with `HALO_RELEASE=1`; every other run — including the desktop `dist:*` stage — writes a sha-suffixed bundle to `packages/cli/dist-dev/`. A desktop build used to overwrite the npm release bundle in place, and a second `npm publish` from it put the stray `1.3.4-<sha>` prerelease on npm.

### Fixed

- Sandbox: `git commit` works in a `workspace` session. Hidden files such as `~/.gitconfig` used to be covered with `/dev/null`, which reads as a permission error inside bwrap and makes git abort; they now read as empty, and the host git name/email are passed in. File tools outside bwrap follow the same rules as the OS sandbox: read anywhere except the hidden paths, write only to the workspace and `writable_dirs`. A write refused by the sandbox adds a `[Sandbox]` hint to the result, telling the agent to ask the user to switch to Full instead of retrying.
- Channels: a `MEDIA:` attachment outside the workspace and the temp dir is now logged at warn, so the block shows up in `server.log`. It used to be dropped at info level with no visible trace. The send-file skill states the rule and says to copy the file in first; template v64.
- Cron form: typing a workspace path no longer creates `.halo/` (plus a `halo.db`) in each real directory passed on the way, e.g. `/home/<user>`. The agent / session lists now load when the field loses focus or on Enter, not on every keystroke, and `GET /api/sessions/logs` / `GET /api/agent-configs` return an empty or global-only list for a path without `.halo/` instead of scaffolding it (or failing with a 500 on a partial path).

## [1.3.4] - 2026-09-24

### Added

- Models: new `aws-bedrock-openai` provider — the `bedrock-runtime` host's OpenAI Responses API (`https://bedrock-runtime.<region>.amazonaws.com/openai/v1`, AWS's recommended endpoint for new apps; Mantle stays for server-side `web_search`). Reuses `MantleAgent`; cross-Region `global.*` profile ids only, no region split (all models answer from us-east-1 / us-west-2 / eu-west-1 / ap-northeast-1). Ships GPT-6 Astra / Sol / Luna, GPT-5.6 Sol / Terra / Luna, xAI Grok 4.6 (500K context, effort low/medium/high/xhigh) and Moonshot Kimi K3 (1M context).
- Models: Claude Opus 5.5 (`global.anthropic.claude-opus-5-5`) on the Bedrock Invoke provider; GPT-6 Sol / Luna on the Mantle provider (default endpoint moves to us-east-1, default model `openai.gpt-6-sol`); MiMo 2.6 Pro / Flash (both vision, 1M context) on the MiMo provider, v2.5 kept until its 2026-10-21 deprecation.
- Agents: `continue_task` — a built-in no-parameter tool every agent gets; calling it after an interrupt makes the session resume its own turn once the new message is answered, so "continuing…" is followed by actual continuation, and sub-agents no longer report a mid-task answer to their parent as the finished result.

### Fixed

- Agents: an interrupt during a parallel tool_use batch dropped every result that had already finished, so the model re-ran side-effecting work; finished results now land and only the tool the abort hit is marked do-not-retry.
- Models: `deepseek-flash` now sees images (DeepSeekAgent used to drop image blocks entirely; `deepseek-v4-pro` stays text-only because it accepts the block but can't read it).

## [1.3.3] - 2026-09-20

### Fixed

- Agents: the LLM history (`rawMessages`) of a session is now written to disk when each tool call is issued and again when its result lands, not only when the turn ends. A server restart or crash in the middle of a long tool-using turn used to lose the whole turn from the model's memory — the user's message and every tool call — while the UI log (written per event) still showed it all, so the agent came back with no recollection of what it had just been asked to do. Saving the call itself before it runs also matters when the tool *is* the restart (`systemctl restart` after a self-upgrade): the agent now wakes up seeing that it already issued the command instead of issuing it again in a loop. Only the result of the single tool call in flight at the moment of death is lost.
- Agents: the `[System] The server restarted …` nudge sent to sessions interrupted by a restart now tells the agent that its history up to the last completed tool call is intact and to continue the task from there; it previously only talked about re-dispatching sub-agents, so a root killed mid tool-loop went looking for stopped children instead of resuming its own work.

## [1.3.2] - 2026-09-20

### Added

- Channels: WeCom (企业微信) 智能机器人 — the sixth IM channel, modelled on Feishu. Long-connect over wss via the official `@wecom/aibot-node-sdk`, no public webhook; replies, proactive cron pushes and media uploads all ride the same socket (WeCom has no HTTP send API). Per user in single chat, one shared session per group; slash commands in single chat only; `allowedUsers` gate on `from.userid`. Inbound text / image / mixed / voice / file / video; outbound `MEDIA:` as image (png/jpg/gif), video (mp4) or file, 20 MB cap. Admin Channels → WeCom tab (botId, write-only secret, agent, access level, allowed users), `/api/wecom/accounts` REST, cron target `wecom:<accountId>:<chatId>` (explicit chatId required, like slack / feishu). Onboarding in `guide/channels/wecom.md`. The bundled send-file / cron skills and RUNTIME.md know about it (TEMPLATE_VERSION 59).
- Server: versioned schema migrations. Every sqlite file (workspace `halo.db`, global `cron.db` / `channels.db` / `evo.db` / `runs.db`) used to evolve by re-running additive `ALTER TABLE … ADD COLUMN` probes on each boot — fine for adding a column, impossible for anything else. `db/migrate.ts` runs an ordered per-db migration list against `PRAGMA user_version`, each slot in its own transaction, stamped after; a database already altered by the old boot path lands on the current version without re-applying anything, and a db stamped by a newer halo is left alone with a warning rather than refused.
- Core: `@turmind/halo-core/protocol` — the session-message shape and every admin WebSocket frame (`WsClientMessage` / `WsServerMessage`, a 43-member discriminated union) as one shared type source. Server and admin each kept their own copy before, and the admin cast every inbound frame to a hand-written local type; now a field added on one side fails `tsc` on the other. No wire field renamed or added.
- Tests: contract tests for the three least-covered spines — `AgentLoop`'s tool cycle (parallel tool_use result ordering, unknown / throwing tools, timeout vs cancel, refusal), the ACP adapter's stdio JSON-RPC framing and SSE parsing (first tests in that package, now in CI), and the evolution wrapper's fs-level phases driven in-process against a tmp workspace. Model-error classification is a pure function (`classifyModelError`) with a 28-case table.
- Repo: `CONTRIBUTING.md` and `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1); private vulnerability reporting enabled on the GitHub repository.

### Fixed

- Web channel: `?sessionId=` / `/api/sessions/logs/:id` accepted any string; an unknown id was created verbatim and its leaf segment became the session file name, so a crafted id could escape the sessions directory. Both now reject unsafe id segments (400) before the ownership check (403).
- Server: the full-access shell and the admin terminal PTY inherited the whole server `process.env`, including `HALO_JWT_SECRET` / `HALO_PASSWORD`; both now spawn with the same scrubbed env cron / evolution children already got.
- Web channel: the `agentId` override bypassed the disabled / internal-agent filter; it is now matched against the same agent scan the admin uses and anything else is rejected.
- Git panel: saving HTTPS credentials ran `git config --global credential.helper store`, rewriting the server user's global git config; the helper is now passed per command.
- Logger: `?token=` query values are scrubbed before any sink (stdout / file / OTel) — web tokens ride in the URL for SSE and `<img src>`, so a logged URL was a live credential.
- Agents: Anthropic `stop_reason: "refusal"` (HTTP 200, safety classifier) was handled like `end_turn` — the empty / partial assistant message was pushed into history and a partial `tool_use` was executed, after which every later turn in the session was refused too, so the user saw an endless run of instant empty replies. The loop now discards the partial output, runs no tool, and emits a system message naming the category and explanation and pointing at `/new`.
- Agents: a real Bedrock `ThrottlingException` ("Too many requests, please wait before trying again.") carries none of the keywords the throttle branch matched on, so genuine throttling fell through to fatal and killed the turn on attempt 1 instead of backing off. Classification now checks the structured error name / HTTP 429 before the message text.
- Sessions: the per-exchange Delete button silently did nothing on any session that had ever compacted. `exchange:delete` now carries the `archiveCount` the client's view was opened against, and the server refuses (`'archived'`) only when it differs from the on-disk count — the one case where the ordinal is actually stale. Reopening re-anchors and the delete goes through.
- Evolution: the sandbox copy of `.halo/` used `fs.cpSync({ dereference: true })`, which Node ≥ 22.17 ignores for symlinks nested below the top level (nodejs/node#59168) — a symlinked file under `.halo/` was copied as a link back into the live workspace, so an evolution edit through it would have written straight into main. Replaced with a hand-rolled walk that copies bytes.

### Changed

- Dependencies: `pnpm audit --prod` 137 → 29 advisories (critical 2 → 0, high 49 → 2) via hono / @hono/node-server / ws / nanoid / next bumps and workspace overrides for transitive highs. Dead `chokidar` and `drizzle-kit` (never wired) dropped.
- Admin: the never-emitted task-plan WS surface (`task:plan` / `task:status` / `plan:complete` / `agent:configs`, `task-store`, `TaskPlan*` types) is removed; `state:snapshot` stops sending its placeholder fields.
- Log prefixes use one casing (`[WeChat]`, `[Telegram]`, `[EvoTicker]`, …) — the prefix is the `halo.module` attribute in OTel, so the split showed up in dashboards.

## [1.3.1] - 2026-09-19

### Changed

- Observability: with `capture_content` on, a `chat` span's `gen_ai.input.messages` now carries only the messages appended since the previous `chat` span of the same turn (the user message on the first call, that cycle's tool results after), and `gen_ai.system_instructions` moves to the `invoke_agent` span, once per turn. Previously every model call replayed the whole history plus the system prompt, so a turn's exported bytes grew quadratically with the conversation — a 4-turn / 9-call session shipped 129 KB of content attributes (~74 KB of it the same system prompt nine times); the same session now ships 44 KB. The full conversation is still the in-order concatenation of the chat spans' input + output; AgentCore Evaluations scores are unchanged.

## [1.3.0] - 2026-09-19

### Added

- Observability: the server now speaks OpenTelemetry. Set `general.observability.endpoint` to an OTLP collector (e.g. `http://localhost:4318`) and traces, metrics and logs leave over OTLP http/protobuf; leave it empty and nothing is loaded — the SDK is a dynamic import behind a single `enabled` gate, so an unconfigured server (and the CLI, which shares `logger.ts`) pays one boolean check per hook. Companion settings: `service_name` (resource `service.name`), `headers` (secret, comma-separated `k=v` for hosted backends), `capture_content` (default off — put prompt / completion / tool argument and result text on spans; off keeps only model, tokens, latency, tool names). All four are global and take effect on restart. `http://` or `https://` by URL scheme (TLS via the standard `OTEL_EXPORTER_OTLP_*CERTIFICATE*` env); no gRPC exporter — point at the collector's OTLP/HTTP port (4318), not 4317.
- Spans follow the OTel GenAI semantic conventions under scope `opentelemetry.instrumentation.halo`, so any semconv-aware backend reads them without a framework adapter: one `invoke_agent <agent>` per turn → `chat <model>` per model call (`gen_ai.usage.*`, `finish_reasons`) → `execute_tool <tool>` as its child, all stamped with `session.id`. With `capture_content`, `gen_ai.input/output.messages` (parts format), `gen_ai.system_instructions`, `gen_ai.tool.call.arguments/result` and `gen_ai.task.input/output`. Metrics: `gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, `halo.tool.duration`, `halo.turn.duration{outcome}`, `halo.model.retries{kind}`. Every `logger.*` call is bridged to an OTel LogRecord with severity + `halo.module`.
- Vendor-neutral by design: the server has no AWS or vendor code — SigV4, backend endpoints and resource enrichment live in the collector. Verified end to end against a local collector → CloudWatch (`aws/spans`, logs, EMF metrics) and Amazon Bedrock AgentCore Evaluations, both the online-config path and the on-demand `evaluate` API fed straight from the collector's file exporter (no CloudWatch in the loop). The reference collector config and the Evaluations contract for custom instrumentation are in `design/observability.md`.

## [1.2.1] - 2026-09-19

### Added

- Relay: `relay_interrupt(workspace, session_id, message)` — the hard twin of `relay_send`. `relay_send` to a busy target is a soft interrupt (the target finishes its current tool, then reads the message); `relay_interrupt` aborts the in-flight turn now — including a command mid-execution — and re-runs the target with the message, same shape as `interrupt_session`. Enqueue-before-abort, so the turn end never sees an empty queue and fires a spurious relay report. Idle target → plain send (`interrupted: false`); missing session → error, it never creates one.

- Relay: `relay_list(workspace?)` — the root sessions of a workspace (id / agent / title / status, newest 100), so a dispatcher can pick up an existing conversation instead of minting a new session id each time, or just see what a department is working on. `workspace` defaults to the caller's own, which makes it the `session_list` for roots outside your own tree.

### Fixed

- Admin: the agent-form tool picker only knew `createWorkspaceTools`, so a hand-written `relay_send` rendered as a red "not available on this server" chip (and a click deleted it from the agent). One `relay_send` chip is now listed, described as the whole relay set — the five tools are switched on by that single name, so listing them separately would suggest they can be picked apart.

## [1.2.0] - 2026-09-18

Two changes to how agents hear back from other sessions, both riding the same `runSession` finally seam that already carries sub-agent reports and goal rounds.

### Added

- Relay: a session in one workspace can dispatch work to a session in another workspace on the same server and have the result pushed back, no polling. `relay_send(workspace, session_id, message, agent_id?)` creates the target session if missing, stamps its row with the caller as `reply_to`, and sends (busy target → queued + soft interrupt, so follow-ups and corrections use the same tool); `relay_stop` cascades a stop on the target tree; `relay_read` returns the target's current status / output. When the target root goes idle with its subtree quiet — the same gate `tryReportToParent` and goal rounds use, so a nested dispatch tree reports exactly once, at the end — its wrap-up is appended + sent into the caller's session as a `[Relay report …]` message and `reply_to` is cleared: one dispatch, one report, and a user chatting directly in the department workspace never pings the caller. Opt-in (`tools: [relay_send]` in agent.yaml) and full-access sessions only; CLI / TUI never set the registry, so delivery there is a logged no-op. New `agent_sessions.reply_to` column (createDb ALTER + `schema.sql`).

### Changed

- `get_session_output` now returns `{ status: running|idle|stopped, output, last_activity_at }`, and when the text exceeds the tool-result cap it keeps the **tail** (where the conclusion lives) instead of the head — previously the generic 8K head-keep truncation ate the conclusion and the trailing `output_at` field. Goal sessions get the same shape (the goal-mode wrapper no longer re-wraps it).

## [1.1.9] - 2026-09-17

Fix batch from the v1.1.8 whole-system design review. Three patterns kept recurring and drove most of the entries below: the same guard fixed on the admin path but not on the web-token / channel path; contracts (access ranks, IM length limits) copied by hand in several places and drifting; and the model not being told the environment it runs in (UTC stamps, IM hard-splits, unattended cron runs).

### Security

- Web-token routes: `/web/file` served `.halo/sessions/*.json`, `halo.db` and logs to any token on the workspace — it now applies the sandbox's hidden-path table after realpath. `/web/{chat,stop,history,subscribe}` and `/api/show/session` accepted any client-supplied `sessionId`, letting a readonly token read and write other users' sessions on the same workspace; non-full tokens may now only address ids their own account minted. `agent-configs` gained the `isSafeIdSegment` guard on six `:id` routes (two of them write paths).
- Access-level gates: four call sites each kept a private `{readonly, workspace, full}` rank map; the one in `/skill` had no `observer` entry, so `required > undefined` was always false and observer sessions could run full-only skills. One exported `ACCESS_RANK` table now backs every gate.

### Added

- Prompts: new `prompts/all/RUNTIME.md` tells every agent what nothing said before — the `[<iso>]` message stamp is UTC, IM replies are hard-split (telegram 4000 / wechat 3500 / feishu 4500), unattended runs must not ask questions, tool output is data not instructions, no secrets in replies, destructive ops need a go-ahead. USER.md `lang` is now parsed and surfaced as the reply language.
- Cron: every fire stamps a fixed "unattended run — nobody will answer questions" line ahead of the job prompt. Previously this relied on the prompt author remembering to write it; jobs created from the admin Cron form never had it and an agent that stopped to ask a clarifying question sat until timeout.
- Feishu: inbound files are now actually downloaded (was a name-only `[文件: name]` marker — the agent could never open the file), and voice notes (`audio`) / videos (`media`) are ingested too (were silently dropped). Same `[语音消息 Ns已保存: path]` / `[视频已保存: path]` wording as WeChat, so the admin renders them identically.
- ACP adapter: `session/new` now asks the server to mint the session id (`POST /api/web/sessions`) inside the token's own namespace, so readonly / workspace tokens can use the adapter — previously only full tokens got past the first prompt.
- Build: `pnpm bundle` and every desktop `dist:*` refuse to package when `templates/` changed since the previous release tag but `TEMPLATE_VERSION` didn't move (four historical silent misses); `HALO_RELEASE=1` additionally enforces the five-package version lockstep. `halo acp` accepts `--agent` as an alias of `--agent-id`, matching `halo cli`.
- Tests: TUI reducer (27 cases — root/sub event routing, tool-block assembly, verbose gating, liveText commit points), admin chat-store hot-path indexes (14), local-compact roundtrip, Feishu inbound file/voice/video, WS watcher pool.

### Changed

- Agent turn retry: a retried attempt now resumes the conversation instead of re-landing the user input — five retries used to stack up to five copies of the input (images included) into `agent.messages`, and after a tool round the copy landed inside the last `tool_result`. Retry classification uses the abort signal and HTTP status (401/402/403 → no retry) instead of substring-matching the error message, which an upstream error body could trip.
- Auto-compact: a failed or empty self-compact now rolls `agent.messages` back — the "Summarize the conversation…" instruction used to stay in context and `maybeAutoCompact` re-appended another copy every turn. Token estimate counts image (flat 1500) and `tool_use` / `tool_result` blocks, so the post-compact context figure is no longer systematically low.
- Tools: `grep` / `glob` no longer skip `.halo` wholesale — the agent can reach its own memory / docs / INSTRUCTIONS from the workspace root (only `sessions/logs/evo/tmp/assets/canvas` directly under `.halo` are skipped). `activate_skill` results are exempt from the 8K result cap (acp / cron / self skills are 8–12K and lost their tail). `file_edit` single replace no longer expands `## [Unreleased]

## [1.1.8] - 2026-09-15` / `` # Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

 `` / `$1` in the replacement text.
- Prompts: the agent roster is a factual statement of the team for both root and sub agents; the hard-coded "Default to delegation…" pep-talk is gone (workspace INSTRUCTIONS was already arguing against it). Template facts fixed: cron skill's stale `manage-cron-jobs/` paths (11×), goal agent told to append to the hash-checked `GOAL_SPEC.md` (steering goes through `goal_decide`), halo skill now says a workspace INSTRUCTIONS.md *replaces* the global one.
- Settings: all `general.*` fields are `globalOnly` — the runtime only ever read the global value, the per-workspace override in the UI was cosmetic.
- WS: one `WorkspaceWatcher` + `GitDirWatcher` per workspace root shared across connections (was one native subscription per browser tab).
- Sessions: descendant collection is one range query on the `parent>child` id encoding (was a per-level select in five places); `/list` reads the mirrored `title` column instead of the whole session file.
- Models: DeepSeek registry entry `deepseek-v4-flash` → the rolling `deepseek-flash` alias DeepSeek now documents.
- Docs: `dev/tools.md` discloses that the Windows sandbox is enforcement-free (every access level is effectively full there); `design/` notes synced with the above.

### Fixed

- Slack / Feishu `/workspace switch` replied "✅ Switched" without persisting the new binding (Telegram / WeChat already did).
- Source Control: a workspace initialised from the panel committed its own session transcripts, sqlite db and logs on the first commit — the generated `.gitignore` gains a `# Halo runtime` block.
- Admin: fenced code blocks' language tag overlapped the first line; remaining hard-coded Chinese / English strings (cron form, screenshot-failure bubble, editor toolbar titles, settings hint) moved into the i18n dictionaries; six unreferenced `Ws*Msg` types and a leftover stack-trace debug log removed; the four version-bus modules share one `createVersionBus` factory.
- `/skill` command's module-level skill cache was shared across workspaces (interleaved awaits could serve one workspace's list to another); `routes/error.ts` (zero callers) removed.

## [1.1.8] - 2026-09-15

### Fixed

- Channels: WeChat cron dispatch now echoes the recipient's `context_token` from their most recent inbound message — the gateway intermittently rejected cron sends with `ret=-2 "prepare failed"` even under the 16 KB cap because the chat-reply path carried the token but cron dispatch sent bare `to_user_id + text`.

## [1.1.7] - 2026-09-13

### Added

- Agent: a durable run ledger (`~/.halo/global/runs.db`) nudges root sessions that were mid-run when the server restarted — previously `reconcileOrphansOnBoot` stamped their cut-off sub-agents stopped but never told the root, which then sat waiting forever and answered "waiting on reports" if asked. `runSession` now inserts/deletes its row on entry/exit, so whatever's left at boot is exactly the runs the prior process died in the middle of; a boot sweep appends and sends each affected root a restart notice telling it sub-agents are stopped but revivable via `query_session`. Transient Bedrock transport retries are now logged at warn instead of debug so a hung h2 stream (15 min per attempt) leaves a trace in the file log.
- Models: added GPT-6 Astra to the Bedrock Mantle template (context 1,050,000 / max output 128,000), served from a new us-west-2 endpoint preset alongside the existing us-east-2 default — the Mantle fleet is region-split (us-east-2 serves GPT-5.6 but 404s on Astra; us-west-2 serves Astra + Terra/Luna but 404s on Sol).

## [1.1.6] - 2026-09-12

### Added

- Agent: every user-role turn that reaches the model now carries its arrival time as a leading `[2026-09-12T15:17:44.153Z] ` stamp (ISO-8601 UTC, same format as the existing `[System @ …]` sibling-status line) — the model previously had no clock and could not tell a reply that came two days later from one that came instantly, or how long a sub-agent report took to land. Sub-agent reports read `[<iso>] (from: session X)`. Only the model-facing history changes; the admin chat still shows the user's raw text. Exchange deletion and the cold-path raw→display fallback strip the stamp before matching, so they keep working.

## [1.1.5] - 2026-09-10

### Fixed

- Channels: WeChat / Telegram / Slack / Feishu replies now carry only the agent's closing text of each turn — the interim "thinking aloud" it emits before tool calls is no longer forwarded to the chat. Under the hood the agent loop's `final` flag on text blocks is now propagated through `AgentSessionEvent`, so channel responders can gate on it.
- Cron → WeChat: reports longer than the ilink gateway's 16 KB per-message ceiling failed outright (`ret=-2 "prepare failed"`) — the stock-report job hit this whenever its run was long enough. Dispatch now splits at 3500 chars (same shared `splitText` the chat responders use) and sends chunks in order; a mid-chunk failure is recorded as `chunk i/n: <error>` so the run row shows how much landed. The `ret=-2` hint in the WeChat API wrapper no longer claims "user never messaged the bot" — the same code also means oversized payload.
- CLI: `halo cli` stdout is now the final answer of the last root turn (fallback: that turn's full text) instead of every streamed text block of the whole run — a multi-turn director session that absorbed a dozen sub-agent reports used to dump ~40 KB of interim wrap-ups into cron output. When stdout is not a TTY the text is written as raw markdown (no terminal styling); `-v` echoes root text to stderr as it streams.
- Channels: WeChat streaming replies are now sent in strict order over a serialized send chain (was fire-and-forget), matching Slack / Feishu; Telegram / Slack / Feishu responders share the one `splitText` chunker instead of three private copies.

## [1.1.4] - 2026-09-02

### Added

- Web search: merged the two web-search skills into one `web-search` skill with a fast/deep gear switch — fast (default, Nova grounding, ~3s) for routine lookups, `--deep` (GPT-5.6 via Bedrock Mantle, ~20-40s) for exhaustive multi-round research with per-claim citations. Auth is automatic in both gears, nothing to configure. The old `nova-web-search` skill is retired; existing installs auto-clean its stale global directory on upgrade.
- Models: added Claude Fable 5.1 to the Bedrock invoke model list.

### Fixed

- Admin: viewing a cron-driven session no longer clobbers messages the cron `halo cli` child appended afterward — WS detach-save now only writes back the session snapshot when it's actually dirty, instead of unconditionally overwriting on disconnect/switch.
- Server: transient Bedrock HTTP/2 hangs (`http2 request did not get a response`) now retry instead of failing the turn outright; sub-agent and goal-mode round reports for turns that end in an unrecoverable error are now prefixed `[SUB-AGENT ABORTED]` / `[WORKER ABORTED]` so the parent agent / goal judge doesn't mistake a partial trace for a finished result.

## [1.1.3] - 2026-09-01

### Added

- Cron: per-job configurable max run time (`timeout_sec`, 60–21600s, default 3600) — replaces the hard-coded one-hour cap for every job; settable via API, admin job form, and the cron skill's `--timeout-sec`.

## [1.1.2] - 2026-08-19

### Added

- Explorer file tree: VSCode-style keyboard navigation — Up/Down move selection, Right expands / steps in, Left collapses / jumps to parent, Enter opens (folders toggle), Home/End jump, Shift+Up/Down range-select, F2 inline rename.
- Editor: files over the 10MB read limit now show a friendly placeholder with the file size and a download action instead of a modal alert.

### Fixed

- Server: built-in agent.yaml files are now written atomically (tmp + rename) during template reseed — closes the read/write race that intermittently produced "Agent \"default\" is missing model config" on desktop relaunch; unreadable/torn agent.yaml now warns with the resolved path instead of failing silently.
- CLI: `halo upgrade` now smoke-tests the new install's native modules (better-sqlite3, node-pty) — npm 12's allowScripts policy can block install scripts while still exiting 0, leaving a broken binding that only crashed on next start; the upgrade passes `--allow-scripts` and fails loudly with fix commands instead.
- Admin: jumping workspaces via the Explorer path input no longer fires the browser's leave-site prompt.

## [1.1.1] - 2026-08-09

### Added

- HTTP responses now gzip-compressed (`hono/compress`) — multi-MB archive-segment JSON drops ~99.7%, static admin JS/CSS ~75%; SSE streaming and WS upgrades are unaffected.
- Sessions tab detail panel now loads archived history on scroll-to-top, mirroring the Chat panel's existing archive-segment walk (previously stopped dead at the compact point).

### Fixed

- Chat panel: windowed the message list to the last 30 turns instead of mounting every exchange as DOM — the main cause of "the longer the chat, the laggier"; scrolling up widens the window before falling through to the archive-segment fetch.
- Chat panel: streaming hot path is now O(1) per event (incremental indexes replace full-array rescans and nested toolUseId dedup scans) — the other half of the same lag; also drops `console.debug` from prod builds and fixes a reconcile bug that defeated row memoization on every refetch.
- Editor: Monaco models are now disposed when the last tab referencing a path closes — previously every file ever opened leaked a full-text-plus-tokenization model until page reload.
- Sessions sidebar: selecting an already-loaded session no longer re-fetches its transcript (double-click and tab-switch both produced duplicate fetches).
- Admin: git status/graph/decoration refreshes no longer fire on sqlite WAL churn (session metadata writes, cron, evolution) — machine state git decorations never display anyway.
- Server: idle session UI state is now evicted after 10 minutes instead of held in memory for the process lifetime — channel/cron-driven sessions no longer accumulate hundreds of MB of retained message logs over weeks.
- Archive-history toggle (Chat and Sessions panels): expands upward, anchored to the newest end, instead of dropping the reader on the oldest archived message; the toggle bar now sits below the expanded content with a correctly-oriented chevron.

## [1.1.0] - 2026-08-08

### Added

- Canvas can preview Parquet and SQLite (.db/.sqlite/.sqlite3) files — a paginated table (SQLite adds a table-selector sidebar with per-table row counts), parsed server-side so large files open instantly.
- CSV/TSV previews now page server-side instead of loading the whole file into the browser (delimiter auto-detected, including semicolon-separated files); XLSX/XLS previews page client-side too, so rows past 500 are reachable instead of being silently cut off.
- Session file archiving: once a session's active log passes 3MB it archives everything but the newest exchange into a gzipped segment, keeping the active file small; the admin loads archived history on scroll-up (segment-by-segment, cached client-side).
- Session-list metadata (title, exchange count, tokens) now served from sqlite columns instead of parsing every session file, cutting a 50-row page from ~1.6s to single-digit ms.

### Fixed

- 30+ findings from the audit-20260806 pass: path traversal in id params, settings prototype-pollution guard, cron shutdown timer leak, WS session-routing key collisions, git-panel ancestor-repo leakage, various cache/timer/listener leaks, and periphery hardening across cli/desktop/web-demo/halo-city.
- CLI TUI: Esc now consistently closes whatever surface is open (log viewer/navigator/completion popup) before reaching the running-turn interrupt handler; corrected display-width math for CJK/emoji/ANSI-escaped text; keybinding docs rewritten to match the implemented semantics.
- CI: TUI tests forced interactive ink so GitHub Actions renders real frames instead of silently passing against empty output.

## [1.0.3] - 2026-08-05

### Security

- workspace/readonly sessions could read `<workspace>/.halo/sessions/` transcripts (other users' full chat history on a shared workspace), `halo.db` (+WAL/SHM), `.halo/logs/` and `.halo/evo/` run dumps by naming absolute paths — both sandbox layers (bwrap masks and the no-bwrap `assertPathAllowed` fallback) now hide the workspace's own runtime state while keeping knowledge files (docs/memory/skills/tmp/assets) readable. Admin (full) sessions unaffected.

### Added

- Settings → Security: change the admin password from the panel (current + new twice, strength rules: ≥8 chars with letters and digits; same scrypt format and `config.yaml` writer as `halo setup`, effective immediately — no restart) and a logout button (the `/api/auth/logout` endpoint existed; the UI entry didn't). When `HALO_PASSWORD` env manages the password, the endpoint refuses instead of silently not applying.
- Session detail timestamps now include the date (`MM-DD HH:mm:ss`) — sessions routinely span days.
- Cron `MEDIA:` attachments dispatched per target — WeChat/Slack targets receive the actual file, Telegram/Feishu (no media support yet) receive the path as visible text instead of silently losing both; marker-only runs no longer send empty messages.
- Default agent templates (default / goal / deep-executor / evolution internals) moved to Claude Opus 5 — prompt caching and thinking effort unchanged; template v49 reseeds existing installs.
- New WS frame `listener:released` (S→C): the server reclaims a session's event listener from an abandoned connection (socket CLOSED, or >3 min of client silence while the browser's network process keeps answering protocol pings) and tells the tab to resubscribe on resume.

### Fixed

- WS listener leak: abandoned admin connections piled up session event listeners (4 on one session observed in prod), buffering events into dead sockets; reclaimed as above, and a chat sent after reclaim re-registers the listener instead of running the agent with no viewer attached.
- All four chat channels dropped messages that arrived during context compaction (the busy hint returned early — the message was never queued); hints are now advisory-only and delivery always proceeds. Hint/upload-failure copy i18n'd; WeChat error/system prefixes now ❌/ℹ️.
- Orphan "Compacting context…" notices with no outcome: compaction is now feasibility-gated before the notice, and an empty LLM summary or a thrown summarize call emits a close-out line (auto and manual `/compact`).
- Git panel leaking an ancestor repo's state into a workspace nested inside it: all six git read endpoints now share the `isRepoRoot()` guard (was: status only) and return `{isRepo:false}` with a well-shaped empty payload.
- Admin refresh storm: session-log writes (`.halo/sessions/`, `.halo/logs/`) no longer trigger git status/graph/decoration refreshes on every streamed event.
- Duplicate system/queued notifications rendering twice in admin chat — adjacent identical notifications collapse; repeats separated by real messages still render.
- `~/.halo/secrets/config.yaml` was read once at startup — runtime credential changes (the new change-password endpoint) needed a restart to take effect; now mtime-watched like `settings.yaml`.

## [1.0.2] - 2026-07-25

### Added

- Claude Opus 5 on Bedrock Invoke (adaptive effort low/medium/high/xhigh/max, 128K output, 1M context); GPT-5.6 xhigh/max reasoning-effort tiers (live-verified: max is honored, not downgraded); chat media-preview download button; session-delete confirmation in both the chat sidebar and the Sessions page (the latter warns about the sub-session cascade).

### Fixed

- Chat media preview showing stale images after a file is overwritten in place (per-open cache-buster); parallel tool calls rendering with cross-matched/swapped outputs in the live view (results now pair by toolUseId, first-pending fallback); duplicated tool rows and streamed text after a mid-turn WS reconnect (reattach replay is now tagged and replaces the client's in-flight turn instead of appending; thinking blocks now survive reconnect; reconnect resubscribe single-owner).

## [1.0.1] - 2026-07-20

### Added

- Admin chat panel: session list moved from a popup dropdown to a fixed, collapsible right sidebar (terminal-list style) — toggled by the History button or the empty-state link, open state persisted in `localStorage`; rows support inline rename (Enter/blur commits, Esc cancels).
- Admin chat panel: sub-agent report and compact-summary callouts now have hover Copy/Delete actions like regular user bubbles — Copy strips the marker line and copies the body only; deleted callouts grey out with a "deleted" badge.

### Changed

- Session switching shows real loading driven by the server's `state:snapshot` (replacing a 2s fake timer), with a per-row spinner and a slow-network notice + Retry after 30s (slow is not treated as failure).

## [1.0.0] - 2026-07-18

### Added

- Model providers: Kimi K3 (1M context, always-on thinking via top-level `reasoning_effort`, base64-only vision), MiniMax M3 (1M context, Anthropic-compatible, adaptive thinking, new default for the minimax provider), GPT-5.6 Sol/Terra/Luna on Bedrock Mantle (272K context; new default `gpt-5.6-sol`).
- Model registry: per-model `contextWindow` field across all 28 models / 11 providers; session context budget now resolves `agent.yaml`'s `context.maxTokens` > registry `contextWindow` > the global 200K default.

### Fixed

- Sessions permanently bricked after a provider 4xx on multimodal content (e.g. "Multimodal data is corrupted"): history images are degraded to text placeholders, state is persisted, and the turn retries once.
- Session abort reasons normalized to `AbortError` — Node 22 let a bare-string abort reason escape as an unhandled rejection, producing spurious "Unrecoverable: interrupt" errors.
- Non-vision image mime types are now filtered at input with a warning instead of reaching the provider.

### Removed

- GPT-5.5 and GPT-5.4 retired from the Mantle provider — the 5.6 family covers both, with Terra matching 5.5-level performance at half price.

## [0.2.6] - 2026-07-12

### Added

- Goal Mode: hand off the two roles a user unconsciously plays in long agent collaborations — the pusher ("continue") and the evaluator ("is it actually done?") — to a dedicated judge agent. `/goal create [description]` starts an intake conversation on the current session (which becomes the worker) and mints a peer judge session that dispatches work orders and re-dispatches until acceptance or a guardrail halts it; `/goal status` reports round/cap, elapsed time, no-progress counter, and delegated decisions; `/goal pause` hands control back to the user for manual takeover; `/goal resume` nudges the judge to re-read the spec and continue; `/goal clear` tears down the binding from any state. All five verbs require full access.
- Admin: a goal banner above the chat composer shows live status (intake / running round N/max / paused / halted / done), a `Worker →` button to jump to the worker session, and a 🎯 badge on sessions bound to an active goal. Terminal states (done/halted) are dismissible.

### Fixed

- Goal Mode: the intake kick, resume nudge, and restart-sweep nudge only fed the LLM context and skipped the UI transcript append, leaving the judge's first turn with an empty assistant bubble and no visible record of the user's initial goal description after a reload.
- Goal Mode: `/goal create` and `/goal resume` switch the chat panel to the judge session, but the admin never re-subscribed to the new session's event stream — its streaming replies kept flowing to the old session.
- Goal Mode: deleting the judge session or the worker session left the other side's binding dangling (stale 🎯 badge, banner still showing a goal with no counterpart); both delete paths now dissolve the binding before the row is removed.
- Admin: dismissing a goal banner no longer comes back after a page refresh.

### Changed

- Goal Mode: default round cap lowered from 50 to 10 — a goal that hasn't converged by round 10 is looping, not progressing.
- `shell_exec` default timeout raised from 120s to 600s for long-running commands (builds, test suites, deploys); the tool description now states the effective timeout live from config.

## [0.2.5] - 2026-07-08

### Added

- `GET /api/health` now reports `gitSha` (short sha, `-dirty` suffix on a modified tree) on source builds, so "which commit is deployed?" is one curl away; published bundles keep carrying the sha inside `version` and report `gitSha: null`.

### Fixed

- Workspace-scoped provider secrets (API keys configured per-workspace in Settings) never reached the model call — only the global secrets file was read on the model-call path; workspace overrides now take effect.
- `pnpm run dev` for admin was broken on a fresh clone — the dev script ran `next build && next start`, but `output: 'export'` makes `next start` refuse to serve; switched to `next dev` (Monaco now stages to `public/` via a `--dev` flag), and documented dev mode in `env.md`.
- Server workspace file watcher hardened for Windows: Explorer live-refresh was silently dead (parcel emits realpath-based events while the workspace root was a symlinked path), and switching workspaces could crash the server child (a native subscribe/unsubscribe race plus an MSVC std::regex overflow on long ignore-glob lists). Native ops are now serialized with an epoch guard, and win32 uses exact-match ignore segments instead of regex.
- Admin Explorer: a folder once observed empty was never refetched, so files added inside it later stayed invisible until a full tree refresh — now refetched on every collapsed→expanded transition.
- Desktop (Windows): an orphaned server child survived every quit path except the normal one, keeping `node.exe` locking the install directory and forcing an uninstall prompt on every reinstall — all quit paths now route through a synchronous `taskkill` cleanup, plus an installer pass and crash-reporter minidumps.
- Admin editor: switching between a rendered markdown preview and a text file blanked the pane for a few frames on every switch (forced remount); the editor now stays mounted and swaps Monaco models instead. Markdown outline entries could visually squash together in a short list.
- Builtin agents' `context.maxTokens`/`compressAt` reset to template defaults after a reseed (e.g. every desktop launch) — the merge now preserves the whole context block instead of just the model block.
- Admin Sessions sidebar: renaming a session title flickered the detail panel while typing, caused by a self-sustaining reload loop (bus-driven tree rebuild blurring the rename input, unchanged-value PATCH re-triggering the loop); reloads are now suspended during an open edit and no-op PATCHes are skipped.

## [0.2.4] - 2026-07-06

### Added

- Desktop: Cmd/Ctrl+W closes the active editor tab (same confirm-unsaved path as Alt+W); with no tab open it closes the window, preserving the platform-standard meaning. Browser behaviour unchanged.

### Fixed

- Markdown links now open in a new tab instead of navigating the current page away — admin chat and md preview (in-document `#anchors` still scroll in place), web demo, and AgentCore demo. In the desktop app, external links (including same-tab navigations) open in the system browser via `will-navigate` interception; `about:blank` is allowed again, un-breaking the docx/media Print popup.
- Admin editor: Alt+W close-tab shortcut never fired on macOS — Option+W types '∑' so the `e.key` check couldn't match; now matches on physical `e.code` KeyW.

## [0.2.3] - 2026-07-05

### Fixed

- Admin explorer: dragging a file over a collapsed folder no longer bursts it open in passing — spring-loaded expand after a ~600ms hover (VSCode/Finder behaviour), cancelled on drag-leave; dropping into a collapsed folder still expands it.

## [0.2.2] - 2026-07-05

### Added

- Amazon Bedrock AgentCore runtime mode (`HALO_RUNTIME_MODE=agentcore`): `/ping` + `/invocations` + streaming WS adapter, per-user EFS-backed workspaces, channels/cron/evolution disabled — plus a full demo package (Dockerfile, chat frontend, CDK stack, auth/presign Lambdas) under `packages/agentcore-demo/`.
- Halo City: gentle procedural background music — a quiet music-box pentatonic line, pure Web Audio with zero assets, 🎵/🔇 HUD toggle with localStorage persistence.
- Halo City: desk-slacking idle activities — citizens can play a falling-blocks mini-game on their own monitor or scroll their phone at their desk.
- Web demo rebuilt on the agentcore-demo visual foundation: markdown rendering with streaming typewriter, collapsible thinking/tool blocks, mobile-first layout, and a direct-connect mode (server URL + web token straight from the browser, no proxy).
- Vitest infrastructure for core, cli, and admin (previously only server had tests) — 106 new tests, 345 total across the four packages, CI now runs all four `test` scripts.
- `start_session` tool gains an optional `title` parameter — sub-sessions can have a meaningful sidebar title from creation instead of waiting for auto-generation.
- `halo setup` auto-bind: when a non-Bedrock provider has keys configured, setup offers to rebind built-in agents (default/executor/deep-executor) to that provider. Non-interactive: `HALO_DEFAULT_PROVIDER=<provider>`.

### Fixed

- Halo City: stable desk assignment — `/api/show/state` orders sessions by `updated_at`, which reshuffled desks every poll; citizens now keep one desk for their whole stay and return to it after breaks.
- Halo City: citizens roam within ±4 floors of their home floor instead of trekking the whole tower; deeply-nested sub-agents spawn on their session tree's root floor instead of the lobby; floor panel lists a citizen on their desk floor even while away on a break.
- Web demo: `GET /file` proxy route was missing auth middleware.
- `validatePath` sibling-directory escape: a bare `startsWith(projectRoot)` prefix check let a sibling like `/x/myapp-secret` pass `/x/myapp`'s guard; now matches on a path-segment boundary.
- `validatePath` now resolves symlinks (realpath) — a symlink pointing outside the workspace is rejected instead of silently followed. Windows-compatible (junctions handled).
- `/api/web/file` symlink traversal: the endpoint followed symlinks pointing outside the workspace; now rejects with 403 (dangling symlinks return 404).
- `verifyPassword` degenerate-digest fail-open: a stored hash with an empty/corrupt digest segment caused `timingSafeEqual(empty, empty)` → true, accepting any password. Now rejects if digest length ≠ 32 bytes.
- `/api/metrics` used `getOrCreate` instead of `peek`, causing disk writes and orphan reconciliation from a read-only endpoint. Aligned with `/api/show` (peek + readonly fallback).
- `~/.git-credentials` / `~/.netrc` / `~/.config/gh` added to sandbox hidden list — previously readable by workspace/readonly sessions despite containing plaintext tokens.
- `~/.halo/global/{evo.db,cron.db,internal-sessions/,logs/}` hidden from non-full sessions — prevents cross-workspace metadata leakage.
- `secret: true` skill params now participate in shell_exec output masking (previously only `<<ENV>>`-injected values were masked).
- Brute-force rate limiter now uses socket address by default; XFF only trusted when `server.trust_proxy: true`.
- `settings.yaml` written via admin UI now gets mode 0600 (previously inherited umask 0644); secrets dir gets 0700.
- `sandbox.hidden_dirs` / `hidden_files` / `writable_dirs` marked `globalOnly` in schema — workspace-level overrides are now rejected.
- Cron/evolution child processes no longer inherit `HALO_PASSWORD` / `HALO_JWT_SECRET` in their environment.
- `getCommitFiles` rename detection: `diff-tree` ran without `-M`, so renames surfaced as delete+add pairs instead of a rename.
- Slack bold rendered as italic (`transformProse` pass ordering); corrupt password hash caused a 500 on login instead of a false-negative.
- `path-suggest` doubled the `@file` marker when completing inside a quoted directory path.
- evo phase timeouts (`PHASE_TIMEOUT_SEC` / `DRY_RUN_TIMEOUT_SEC`) widened from 10min to 30min — slow providers were hitting the per-phase SIGTERM during legitimate multi-turn drafts.
- `evolution.level` / `triggers.pre_compact` setting descriptions still referenced the renamed `/note` command (now `/evo`).

### Changed

- Settings schema now declares `agent.max_retries` and `limits.auto_report_chars`, which the code already read but the schema never exposed.
- New setting: `server.trust_proxy` (boolean, default false, globalOnly) — enables XFF-based client IP for rate limiting behind a reverse proxy.
- README revamped for launch: orchestration-focused hero, "Why Halo" section with real screenshots, onboarding fixes (AWS no longer implied required, setup-key-binding callout, curl/SSE example).

## [0.2.1] - 2026-07-03

### Added

- Multi-theme support — dark, light, midnight, warm — synced server-side.
- TUI input overhaul: rewritten line editor, verbose mode, persistent history across sessions.
- Speaker-notes sidebar for the PPTX preview, with resilient loading.
- Claude Fable 5 model on the AWS Bedrock Invoke provider.
- `--header` flag on the ACP adapter to forward arbitrary headers for upstream auth.

### Fixed

- Interrupted tool calls are now synthesized into a proper `tool_result` and surfaced in the session UI, instead of being stripped or shown as orphaned.
- Sub-session events enriched with `fullText` and `toolName`.
- Workspace runtime lock prevents cross-server orphan reconciliation.
- Read-only workspace peek for `/api/show`.
- `glob`/`grep` no longer follow Windows junctions into infinite recursion.
- CLI bundling now builds workspace deps first so their `dist` can't go stale.
- `setup` honors `HALO_PASSWORD` at the startup gate, uses real env placeholders, exits non-zero on stdin EOF.
- Internal-agent evolution prompts aligned with fresh-session reality + `ABORT.md` protocol.

### Changed

- Halo City: viewport culling, offscreen skyline, memoized palettes — smooth on busy servers.
- Deterministic team roster ordering + tighter self-delegation guidance.
- Agent guidance and workspace-conventions prompt updates.

## [0.2.0] - 2026-07-01

### Added

- Desktop: agent status light, dynamic title, unfocused-finish notification; multi-window support (Cmd/Ctrl+N) sharing one server.
- Admin: finished-notification chime (decoupled from window focus), off-by-default toggle, extended to the web/browser.
- Admin/Explorer: recent-workspaces dropdown, "Reveal in File Manager" action.
- ACP: support an https upstream via `--scheme`.
- Claude Sonnet 5 model; executor default switched to it.

### Fixed

- `halo acp` no longer rejects its own subcommand or boots a redundant server.
- `better-sqlite3` ABI pinned to the bundled Node version on desktop, with a build guard.
- Collapsible chat content re-measures with a `ResizeObserver`; terminal bottom panel renders once and is portaled between slots.

## [0.1.9] - 2026-06-30

### Fixed

- Release bundling excludes local-only docs and hardens bundle filtering.

### Changed

- Packaging docs gain a version-lockstep gate in the build checklist.
- `/evo` command references and login password steps corrected in docs.

## [0.1.8] - 2026-06-29

### Fixed

- Monaco-less admin bundles (missing `copy-monaco.mjs` step) and the template reseed gate.

### Added

- Packaging docs: core-before-server build order requirement, `pnpm --filter ... build` for admin.

## [0.1.7] - 2026-06-29

### Added

- Source Control panel: git backend with credential/SSH management, multiple HTTPS credentials per host, tiered branch badges, infinite-scroll log, SSH key unlock via in-app dialog.
- Session tools scoped to the caller's own session tree (by-id lookups).

### Fixed

- Sandbox force-kills `setsid`-escaped workers so `shell_exec` can't hang forever.
- Delegation roster collapses shadowed agents and hides disabled/overridden agents from the Team picker.

### Changed

- Chat exchange rows memoized so streaming doesn't re-render the whole log.

## [0.1.6] - 2026-06-27

### Added

- Session titles surfaced in `session_list` output; sub-agent sessions can be renamed inline.
- Per-call model request timeout (default 30min, `HALO_MODEL_TIMEOUT` override).

### Fixed

- Self-compact instruction no longer leaks into the kept tail of a session.
- Halo City citizens stay on their home floor instead of drifting downward.

### Changed

- `list_agents` replaced by a team-scoped delegation roster.

## [0.1.5] - 2026-06-22

### Changed

- `session.output` split into full-text and auto-report-summary variants.

## [0.1.4] - 2026-06-21

### Added

- `/session info`, command aliases (`/w`, `/sn`, agent switch/list shortcuts), `/workspace` rename from `/ws`.
- Root prompt surfaces sibling sub-agent running status.
- Admin-only inline session title rename.

### Fixed

- Sub-session logs keyed by `agentId` instead of case-split directories.
- All model providers retry transient 5xx/timeouts.
- Channel-created sessions pick the highest-priority agent instead of a hardcoded default.

### Changed

- Interrupt handling hardened; merge-answer queueing; sibling status and report limits; `max_queue_size` default raised 3 → 256.

## [0.1.3] - 2026-06-17

Interim release; see [0.1.2] and [0.1.4] for the surrounding feature set.

## [0.1.2] - 2026-06-16

### Added

- Prometheus `/api/metrics` endpoint.
- `observer` access level (global read-only).
- `halo upgrade` to bump the npm install in place.
- ESLint baseline for server, extended to cli and admin, wired into CI.

### Fixed

- Model registry loads lazily, fixing a new-provider startup race.
- Repeated-tool-call warning fires once per pattern instead of on every repeat.
- `glob`/`grep` no longer follow symlinks into infinite recursion.
- `view_image` sniffs media type from bytes instead of file extension.
- Disabled agents blocked from delegation, query, and cron.

### Changed

- Live agent roster injected into root prompts, replacing the static `ORCHESTRATION.md`.

## [0.1.1] - 2026-06-13

### Added

- Halo City: isometric pixel-art runtime visualizer + `/api/show/state` (replacing halo-show).
- `self.voice()` — play synthesized speech, with the face riding its live amplitude.
- Object-style command routing (`/agent`, `/skill`, `/session`, `/ws`, `/acp`, `/cron`) with noun-verb verbs and per-verb access control.
- ACP: Claude Code and Kiro binding kinds, direct-ask verbs.
- Desktop: build version stamp (`<version>-<sha>`) injected into the packaged server.

### Fixed

- Cron blocks same-job re-fire while a previous run is in-flight.
- Sub-session log entries lazy-init to stop sub-events leaking into the root file.
- WS/terminal tolerates 2 missed pongs, re-logs in on auth expiry, resyncs bracketed paste.
- Sandbox probes `bwrap` with a real namespaced run instead of `--version`.

## [0.1.0] - 2026-06-07

Initial public release.

### Added

- Multi-agent workspace: primary agent + sub-agent delegation, `.halo/` as the persisted knowledge/skill/session store.
- Channels: Admin (WebSocket), Web (HTTP+SSE), Telegram, Slack, Feishu, WeChat, CLI/TUI, ACP adapter.
- Self-evolution (`/evo`): drafts prompt-file patches, sandbox dry-run, scoring, admin review/apply.
- Cron tasks: scheduled agent runs with channel fan-out.
- Bubblewrap sandbox with `full` / `workspace` / `readonly` access levels.
- "Express Self" particle face driven by runtime `<<<SHOW>>>` markers.

[Unreleased]: https://github.com/turmind/halo-agent/compare/v2.5.9...HEAD
[2.5.9]: https://github.com/turmind/halo-agent/compare/v2.5.8...v2.5.9
[2.5.8]: https://github.com/turmind/halo-agent/compare/v2.5.7...v2.5.8
[2.5.7]: https://github.com/turmind/halo-agent/compare/v2.5.6...v2.5.7
[2.5.6]: https://github.com/turmind/halo-agent/compare/v2.5.5...v2.5.6
[2.5.5]: https://github.com/turmind/halo-agent/compare/v2.5.4...v2.5.5
[2.5.4]: https://github.com/turmind/halo-agent/compare/v2.5.3...v2.5.4
[2.5.3]: https://github.com/turmind/halo-agent/compare/v2.5.2...v2.5.3
[2.5.2]: https://github.com/turmind/halo-agent/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/turmind/halo-agent/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/turmind/halo-agent/compare/v2.4.9...v2.5.0
[2.4.9]: https://github.com/turmind/halo-agent/compare/v2.4.8...v2.4.9
[2.4.8]: https://github.com/turmind/halo-agent/compare/v2.4.7...v2.4.8
[2.4.7]: https://github.com/turmind/halo-agent/compare/v2.4.6...v2.4.7
[2.4.6]: https://github.com/turmind/halo-agent/compare/v2.4.5...v2.4.6
[2.4.5]: https://github.com/turmind/halo-agent/compare/v2.4.4...v2.4.5
[2.4.4]: https://github.com/turmind/halo-agent/compare/v2.4.3...v2.4.4
[2.4.3]: https://github.com/turmind/halo-agent/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/turmind/halo-agent/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/turmind/halo-agent/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/turmind/halo-agent/compare/v2.3.6...v2.4.0
[2.3.6]: https://github.com/turmind/halo-agent/compare/v2.3.5...v2.3.6
[2.3.5]: https://github.com/turmind/halo-agent/compare/v2.3.4...v2.3.5
[2.3.4]: https://github.com/turmind/halo-agent/compare/v2.3.3...v2.3.4
[2.3.3]: https://github.com/turmind/halo-agent/compare/v2.3.2...v2.3.3
[2.3.2]: https://github.com/turmind/halo-agent/compare/v2.3.1...v2.3.2
[2.3.1]: https://github.com/turmind/halo-agent/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/turmind/halo-agent/compare/v2.2.7...v2.3.0
[2.2.7]: https://github.com/turmind/halo-agent/compare/v2.2.6...v2.2.7
[2.2.6]: https://github.com/turmind/halo-agent/compare/v2.2.5...v2.2.6
[2.2.5]: https://github.com/turmind/halo-agent/compare/v2.2.4...v2.2.5
[2.2.4]: https://github.com/turmind/halo-agent/compare/v2.2.3...v2.2.4
[2.2.3]: https://github.com/turmind/halo-agent/compare/v2.2.2...v2.2.3
[2.2.2]: https://github.com/turmind/halo-agent/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/turmind/halo-agent/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/turmind/halo-agent/compare/v2.1.6...v2.2.0
[2.1.6]: https://github.com/turmind/halo-agent/compare/v2.1.5...v2.1.6
[2.1.5]: https://github.com/turmind/halo-agent/compare/v2.1.4...v2.1.5
[2.1.4]: https://github.com/turmind/halo-agent/compare/v2.1.3...v2.1.4
[2.1.3]: https://github.com/turmind/halo-agent/compare/v2.1.2...v2.1.3
[2.1.2]: https://github.com/turmind/halo-agent/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/turmind/halo-agent/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/turmind/halo-agent/compare/v2.0.8...v2.1.0
[2.0.8]: https://github.com/turmind/halo-agent/compare/v2.0.7...v2.0.8
[2.0.7]: https://github.com/turmind/halo-agent/compare/v2.0.6...v2.0.7
[2.0.6]: https://github.com/turmind/halo-agent/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/turmind/halo-agent/compare/v2.0.4...v2.0.5
[2.0.4]: https://github.com/turmind/halo-agent/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/turmind/halo-agent/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/turmind/halo-agent/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/turmind/halo-agent/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/turmind/halo-agent/compare/v1.6.7...v2.0.0
[1.6.7]: https://github.com/turmind/halo-agent/compare/v1.6.6...v1.6.7
[1.6.6]: https://github.com/turmind/halo-agent/compare/v1.6.5...v1.6.6
[1.6.5]: https://github.com/turmind/halo-agent/compare/v1.6.4...v1.6.5
[1.6.4]: https://github.com/turmind/halo-agent/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/turmind/halo-agent/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/turmind/halo-agent/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/turmind/halo-agent/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/turmind/halo-agent/compare/v1.5.11...v1.6.0
[1.5.11]: https://github.com/turmind/halo-agent/compare/v1.5.10...v1.5.11
[1.5.10]: https://github.com/turmind/halo-agent/compare/v1.5.9...v1.5.10
[1.5.9]: https://github.com/turmind/halo-agent/compare/v1.5.8...v1.5.9
[1.5.8]: https://github.com/turmind/halo-agent/compare/v1.5.7...v1.5.8
[1.5.7]: https://github.com/turmind/halo-agent/compare/v1.5.6...v1.5.7
[1.5.6]: https://github.com/turmind/halo-agent/compare/v1.5.5...v1.5.6
[1.5.5]: https://github.com/turmind/halo-agent/compare/v1.5.4...v1.5.5
[1.5.4]: https://github.com/turmind/halo-agent/compare/v1.5.3-alpha...v1.5.4
[1.5.3-alpha]: https://github.com/turmind/halo-agent/compare/v1.5.2-alpha...v1.5.3-alpha
[1.5.2-alpha]: https://github.com/turmind/halo-agent/compare/v1.5.1-alpha...v1.5.2-alpha
[1.5.1-alpha]: https://github.com/turmind/halo-agent/compare/v1.5.0-alpha...v1.5.1-alpha
[1.5.0-alpha]: https://github.com/turmind/halo-agent/compare/v1.4.6...v1.5.0-alpha
[1.4.1]: https://github.com/turmind/halo-agent/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/turmind/halo-agent/compare/v1.3.4...v1.4.0
[1.3.4]: https://github.com/turmind/halo-agent/compare/v1.3.3...v1.3.4
[1.3.3]: https://github.com/turmind/halo-agent/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/turmind/halo-agent/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/turmind/halo-agent/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/turmind/halo-agent/compare/v1.2.1...v1.3.0
[1.2.1]: https://github.com/turmind/halo-agent/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/turmind/halo-agent/compare/v1.1.9...v1.2.0
[1.1.9]: https://github.com/turmind/halo-agent/compare/v1.1.8...v1.1.9
[1.1.8]: https://github.com/turmind/halo-agent/compare/v1.1.7...v1.1.8
[1.1.7]: https://github.com/turmind/halo-agent/compare/v1.1.6...v1.1.7
[1.1.6]: https://github.com/turmind/halo-agent/compare/v1.1.5...v1.1.6
[1.1.5]: https://github.com/turmind/halo-agent/compare/v1.1.4...v1.1.5
[1.1.4]: https://github.com/turmind/halo-agent/compare/v1.1.3...v1.1.4
[1.1.3]: https://github.com/turmind/halo-agent/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/turmind/halo-agent/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/turmind/halo-agent/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/turmind/halo-agent/compare/v1.0.3...v1.1.0
[1.0.3]: https://github.com/turmind/halo-agent/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/turmind/halo-agent/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/turmind/halo-agent/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/turmind/halo-agent/compare/v0.2.6...v1.0.0
[0.2.6]: https://github.com/turmind/halo-agent/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/turmind/halo-agent/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/turmind/halo-agent/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/turmind/halo-agent/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/turmind/halo-agent/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/turmind/halo-agent/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/turmind/halo-agent/compare/v0.1.9...v0.2.0
[0.1.9]: https://github.com/turmind/halo-agent/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/turmind/halo-agent/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/turmind/halo-agent/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/turmind/halo-agent/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/turmind/halo-agent/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/turmind/halo-agent/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/turmind/halo-agent/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/turmind/halo-agent/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/turmind/halo-agent/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/turmind/halo-agent/releases/tag/v0.1.0

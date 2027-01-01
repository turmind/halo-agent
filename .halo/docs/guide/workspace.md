# Workspace — User Guide

Overall interface layout plus the three sidebar features.

## Layout

```
+---+-------------+------------------+---------------------+
| A |  Sidebar    |  Chat | Terminal |  Editor             |
+---+-------------+------------------+---------------------+
```

- **Activity Bar** is the leftmost icon column
- **Sidebar** shows what belongs to the selected icon, e.g. the file tree
- **Chat / Terminal** (the bottom panel): the header switches between the two
- **Editor** (the canvas) appears when you open a file and goes away when you close the last tab, leaving its room to the chat

Drag the lines between them to resize.

**Stacked layout**: the layout button at the top right of the Chat / Terminal bar moves Chat and Terminal below the editor; the same button switches back. Sessions and terminals are then listed on the right instead of as tabs on top.

```
+---+-------------+---------------------------+
| A |  Sidebar     |  Main Content Area        |
| c |              |                           |
| t |  (tab-       |  (editor / agent configs/  |
| i |   dependent) |   …)                       |
| v |              +---------------------------+
| i |              |  Bottom Panel             |
| t |              |  (Chat | Terminal)        |
| y |              |                           |
+---+--------------+---------------------------+
```

Each workspace remembers its own layout and sizes, separately for the two layouts. One you open for the first time starts like the one you last adjusted.

The docked Bottom Panel belongs to the Explorer tab; every other tab fills the whole right side (a floating panel stays visible on any tab).

## Activity Bar tabs

| Icon | Tab | Purpose |
|---|---|---|
| 📄 Files | Explorer | File tree + Monaco editor |
| 📨 Messages | Sessions | Session history + debug viewer |
| 🌿 Branch | Source Control | Changes, commit, push, history (hidden for non-git workspaces) |
| 🤖 Bot | Agents | Agent configuration (Form / Edit) |
| ⚡ Zap | Skills | Skill editing (mini workspace) |
| 💬 Chat bubble | Channels | Web / Telegram / Slack / Feishu / WeCom / WeChat accounts |
| ✨ Sparkles | Evolution | Self-evolution runs and review |
| 🕐 Clock | Cron | Scheduled agent runs |
| 🎚️ Sliders | Settings | Settings form (bottom of the bar) |

Below Settings sits the **quick toggles** gear. The thin bar under it has one segment per item: network (green = connected, amber = probing, red = disconnected; the gear turns red too), finish notification, and in the desktop app also pin-on-top and keep-screen-awake (amber when on). Hover for a summary. Click to open a panel where you switch them; it stays open until you click outside, press Esc, or click the gear again.

## Switching workspace

The Explorer top bar has a path input + 📁🔍 picker button:

- Absolute path + Enter → existence check, then switch (alert on miss)
- Click 📁🔍 → directory picker modal:
  - Breadcrumb input (paste paths here)
  - ⬆ up / 🏠 home
  - Single click to select / double click to enter
  - Open button to confirm

The URL carries `?folder=/abs/path`, persisting the workspace across refreshes. When `folder` is absent, Halo reopens the last workspace you used, or the home directory if there isn't one.

## Explorer (file tree)

VS Code style:
- Click a file: select, then open it after a short delay (300 ms)
- Double click: open the file right away; on a folder, expand / collapse it
- Click a folder: expand / collapse
- Ctrl/Cmd + click: toggle multi-select
- Shift + click: range select
- Drag: move files/folders (multi-select drag supported)

Right-click menu: New File / New Folder / Open in Integrated Terminal / Reveal in File Manager (desktop app only) / Open with Default App (desktop app only, files) / Open to the Side / Download / Rename / Delete / Open as Workspace (folders).

**Download a folder**: right-click a folder (or the empty area for the whole workspace) → Download. A confirm shows the approximate size and file count; `node_modules`, `.git` and other build/cache folders are left out unless you tick the checkbox, and `.env` files, secrets (plus common credential stores: ~/.kube, cloud CLI configs, shell histories) and Halo's session data are always left out. You get one `<folder>.zip`; anything left out is listed in `_halo-excluded.txt` inside it. Folders with more than 200,000 files can't be downloaded in one go — pick a subfolder.

**Quick Open**: `Cmd/Ctrl+P` opens fuzzy file search — server-side, full-project, independent of expansion state.

### Skipped directories
`.git`, `.DS_Store`, `node_modules`, `__pycache__`.

## Editor

Monaco, multi-tab:
- Drag tabs to reorder
- Unsaved tabs show an amber dot
- Closing an unsaved tab prompts for confirmation
- **Auto-refresh**: detects agent-written file changes by mtime and updates contents
- **Tab persistence**: stored in localStorage, survives refreshes

Special-file previews:
- Markdown: Preview toggle in the top-right; code blocks have a copy button at their top right (on hover, like in chat); ` ```mermaid ` blocks show as diagrams (a block with a syntax error shows its source plus an error line)
- PDF / DOCX / XLSX: rendered in-browser
- Images / video / audio: native players

### Preview extensions

File types the editor has no built-in viewer for (e.g. `.glb` 3D models) show a "no built-in preview" page with a link to [halo-hub](https://github.com/turmind/halo-hub), where ready-made viewer extensions live: 3D models (`glb` — `.glb` / `.gltf` / `.obj` / `.stl`), draw.io diagrams (`drawio`, editable), Excalidraw whiteboards (`excalidraw`, editable) and Jupyter notebooks (`ipynb`, read-only). Extensions are installed **server-wide** (`~/.halo/global/extensions/<id>/`) and take effect in every open tab immediately — no restart, no page reload.

Three ways to install:
- **Settings → Extensions**: upload the extension `.zip`; the same panel lists what's installed (version, file types), switches each one on / off (off = acts as uninstalled, files and settings kept), updates it in one click when a newer version is out (**Check for updates**), and removes extensions
- **Ask the agent**: `/extension install glb` installs the version the hub's `glb/update.json` names — halo-hub unless you change **Settings → Skills → extension → `hub_base`** (an https mirror holding `<id>/update.json`; empty = the GitHub raw `extensions/` directory of `hub_repo`); it is checked by sha256 and refused if it needs a newer Halo. `/extension install /path/to/x.zip` or an `https://…zip` URL also work. `/extension list` and `/extension remove <id>` round it out (full-access sessions only)
- **By hand**: drop an unpacked extension directory into `~/.halo/global/extensions/` — the server watches that directory

Once installed, matching files open in the extension's viewer. If more than one viewer can show a file, the preview header gets an **Open with** menu (per tab, not remembered). Extensions that declare the `save` capability can edit the file: the tab shows the usual dirty dot, and the header **Save** button writes it back (Ctrl/Cmd+S doesn't apply to extension tabs). If the file changed on disk in between, you're asked before overwriting.

## Terminal

Bottom-panel Terminal tab:
- xterm.js frontend + node-pty backend
- Multi-instance (each terminal owns its own PTY), listed as a collapsible vertical tab strip on the right — in the three-column layout, as a row of tabs on top
- cwd = current project root
- Terminals are shared by every browser / device that opens the workspace and kept until closed with ✕ (or the shell exits, or the server restarts): reconnecting, refreshing or coming back days later restores the full screen — scrollback, and vim / htop as they were
- Local echo: what you type shows at once (dimmed) and turns normal when the server echoes it back, so a slow link doesn't lag typing; vim / nano / tmux and other full-screen programs are not predicted

## Settings

`⚙️ Settings` tab. Form view:
- Auto-generated controls (text / number / password / toggle) per declared field
- Each row shows source (`workspace` / `inherited from global` / `unset`) + Reset

Scope: Global / Workspace toggle. Same key: workspace overrides global, leaf by leaf.

Sections are grouped by declarer:
- **System** — server-built-in knobs (session limits, compaction, sandbox, logging)
- **Security** — change password, log out
- **Extensions** — installed canvas preview extensions
- **Model Providers** — secrets declared by each `models/<id>.yaml` (AWS, Kimi, DeepSeek, …)
- **Agents** — params/secrets declared by each global agent's `agent-config.yaml`
- **Skills** — params/secrets declared by each `skills/<id>/config.yaml`
- **Orphans** — values in settings.yaml whose namespace isn't currently declared (uninstalled skill leftovers); manual cleanup only

Common settings:
- `general.session.max_queue_size` — per-session message queue cap
- `general.session.max_nesting_depth` — max session nesting depth
- `general.compact.keep_messages` — recent messages kept intact during compaction
- `general.logging.level` — `debug` / `info` / `warn` / `error`
- `general.observability.endpoint` — OTLP collector URL; leave empty to keep observability off. The server (cron runs included) and every `halo cli` / `halo tui` run (evolution runs included) export to it (see [design/observability.md](../design/observability.md))
- `<provider-id>.secrets.api_key` — provider credentials (Kimi / DeepSeek bearer token)
- `<provider-id>.secrets.access_key_id` / `.secret_access_key` — AWS Bedrock
- `<skill-id>.params.<key>` — values an agent can inject into its own `shell_exec` via `{{<skill-id>.params.<key>}}`

See [requirements/settings.md](../requirements/settings.md), [secrets-and-credentials.md](secrets-and-credentials.md), and the [skills.md placeholder section](skills.md#placeholders-template-variables).

## Shortcuts

| Shortcut | Action |
|---|---|
| `Cmd/Ctrl + P` | Quick Open |
| `Cmd/Ctrl + S` | Save file |
| `Cmd/Ctrl + Enter` | Move the canvas to a second window, or bring it back |
| `Alt + W` | Close editor tab (browser; the desktop app uses `Cmd/Ctrl + W`) |
| `Cmd/Ctrl + \`` | Switch the bottom panel between Chat and Terminal (no-op in split view) |
| `Esc` | Leave editor maximize |

## Bottom panel switching

Two tabs in the header: Chat / Terminal, plus layout, split, maximize and float / dock buttons. A refresh keeps the panel as you left it — same tab, split view and maximized state.

**Split view** shows Chat and Terminal at once — side by side, or stacked when the panel is narrow (e.g. floating); drag the divider to resize. It stays on across refreshes; click either tab to go back to a single view.

## Canvas on a second screen

Press `Cmd+Enter` (`Ctrl+Enter` on Windows / Linux), or the screen button at the top right of the canvas, to move the editor with all its tabs to a second window. The file tree and the chat stay in the main one, and files you click there open in the second window. Press it again in either window, or close the second window, to bring the canvas back. Unsaved text comes along both ways, and previews render again in the new window.

- **Chrome / Edge**: open Halo over HTTPS or on localhost and allow window management when asked; the window then fills the other screen. Use its full-screen button for real full screen
- **Safari / Firefox**, or Halo over plain HTTP: drag the window to the other screen yourself
- **Desktop app**: opens full screen on the other display
- The shortcut does nothing while you are typing in the code editor, the terminal or the Git commit box — use the button, or click elsewhere first
- An extension that is recording, busy or has unsaved edits has to finish or be saved first

## Login / logout

The login page runs through `POST /api/auth/login`; the JWT lives in an HTTP-only cookie:
- 14-day expiry
- Auto-refresh after 24 hours of access
- Log out via **Settings → Security** (returns to the login page; this browser only)

**Password**: set initially by `halo setup` (or the `HALO_PASSWORD` env var); change it later in **Settings → Security** (needs the current password). Forgot it? Re-run `halo setup` to reset.

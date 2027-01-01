# Canvas — Requirements

Monaco-based multi-tab code editor + binary file previewer — surfaced in the UI as **Canvas**.

> Naming note: "Canvas" is the user-visible name (header label, this doc). Source code still uses `editor`
> (`packages/admin/src/features/editor/`, `useEditorStore`, `EditorPanel`) — those names are internal.

> Store scoping: `useEditorStore` is the **default singleton** powering the main Explorer Canvas.
> Nested `EditorPanel` instances that need isolated tabs/fileTree/selection (e.g. Skills editor)
> wrap their subtree in `<EditorStoreProvider>`; inside the provider, `useScopedEditorStore()`
> returns a fresh store instance instead of the singleton. Without a provider the hook falls
> back to the default, so regular call sites don't change. `EditorPanel` also accepts
> `showMaximize={false}` for nested contexts where viewport-fullscreen makes no sense.

## Core behaviour

### Multi-tab editing
- Click a file in Explorer (single click = select, then opens after a 300 ms delay; double click opens immediately)
- Each tab independently tracks content, original content, language, mtime
- Unsaved tabs show a small amber dot (the ✕ appears on hover)
- Closing an unsaved tab prompts for confirmation
- The tab bar's **Split right** button opens a second pane (two at most); each pane has its own tabs, Edit/Preview and Diff state
- Tabs that don't fit scroll sideways — a horizontal trackpad swipe / Shift+wheel over the bar, or the ‹ › arrows at its edges (shown only when there is more to that side); no visible scrollbar

### File-less extension Canvas tabs
- An extension with a manifest `canvas` declaration opens a live application tab, alongside file tabs, without creating a backing file. Its icon is the extension's Canvas icon (a puzzle when absent); title uses the Open action's title, then localized Canvas title, then extension name.
- **Settings → Extensions → Open in Canvas** opens the default view in the active workspace. A user-uploaded install opens after any required backend confirmation; watcher/skill installs do not open automatically. Without a workspace, Open is disabled. An unconfirmed backend shows the existing **confirm in Settings** notice, never an iframe.
- A tab is identified by extension, view, canonical workspace path and optional exact session, including child sessions. Reopening focuses that tab; desktop split/move, reorder and close work as for other Canvas tabs. Only this routing metadata and an optional title persist with the pane layout; reload restores the tab without a file read. No Save, Download, Open as text, Diff, Monaco model or file-refresh requests apply, and no fake file path is attached to chat context.
- The iframe runs only while its pane displays the tab and both the pane and Canvas page are visible. Leaving it, including hiding the other desktop pane in immersive mode, unmounts the iframe; returning opens a fresh host. A removed, disabled, broken or platform-excluded extension shows unavailable rather than stale code. Existing file viewers retain their existing keep-alive rules and unsaved state even in an immersive-hidden pane.
- Outside immersive mode, the tab bar supplies the title; there is no duplicate host title row or host **Back to chat** button. Extensions may provide their own return-to-chat control via `focus-chat`. Maximize supports immersive Canvas on desktop and phone; only then does the host show its compact icon/title toolbar with **Back to chat** (for session-bound tabs) and the immersive exit. Back to chat and the iframe's `focus-chat` request exit immersive and focus the host-provided session's chat input; they never send a message or signify confirmation. On phone, Open navigates to Canvas and Back navigates to Chat.
- [Extension notices](chat.md#extension-notices) can open the same tabs. Open exits any maximized Chat/Terminal bottom panel so it cannot obscure the Canvas. Cross-workspace Open uses the workspace-switch unsaved-change guard, including unsaved files in either desktop split pane, before navigating.

### Save
- `Cmd+S` / `Ctrl+S` calls `PUT /api/files`
- Server returns the new `modifiedAt`; the tab updates its mtime

### Auto-refresh (mtime-based)
When agents or scripts write files, the canvas picks it up — push-based, no polling:
1. A WS `file:changed` `change` **or `add`** event (`add` = a file renamed over the open one, e.g. `sed -i` or a tmp-file replace) refreshes every open buffer of that path, in all panes. Tab switch, window focus and WS reconnect re-check only the focused pane's active tab (`GET /api/files/stat`)
2. Only a disk mtime strictly newer than the buffer's counts
3. Text tab: pull fresh content — skipped if the user has unsaved edits (don't overwrite)
4. Built-in preview: remounts with a versioned URL (fresh fetch / parse, no stale browser copy), so its view state (zoom, page, annotation marks) resets. Extension preview: not remounted — its host reloads the file inside the running extension (see *Editable extensions*). Bundle directories are skipped
5. HTML preview: reloads only when the `.html` file itself changes and its text tab has no unsaved edits; changes to linked CSS / JS / images don't trigger it
6. The pinned face (`self.html`) is excluded — a reload would reset it

With no session selected no `file:changed` arrives (the WS subscribes on session select), so only the tab-switch / focus / reconnect checks apply.

### Tab persistence
Open tabs and the active tab live in localStorage; survive refresh. Read-only tabs (below) are restored too, still read-only.

### Read-only tabs (files outside the workspace)
A file outside the workspace opened from a chat path link ([chat.md](chat.md#message-rendering)) opens as a read-only tab: a lock icon and "Read-only — not in the current workspace" tooltip on the tab, Monaco read-only (typing shows the same message), never saved, no `file:changed` auto-refresh. Text is read via `/fs/stat` + `/fs/raw` (10 MB cap, same as `/files`); images and other previews load from `/files/download`'s absolute-path branch, tabular previews (csv / parquet / sqlite) from `/data-preview/*`'s.
- **Reload**: the tab is saved with a `readOnly` flag and reopened through the same `/fs` reads; one that is gone, too large or hidden is dropped, like a deleted workspace file.
- **Extensions**: an extension viewer (draw.io …) gets no `save` capability in a read-only tab — no Save button, no export, edits are never marked unsaved.
- **Open as text** on an outside binary preview reopens it as a read-only text tab via `/fs/raw` (10 MB cap); a file over the cap or unreadable shows the path-link hint ("File too large to open" / "File not found").

### Diff view
- A tab with unsaved edits shows a **Diff** button in its pane's tab bar: last saved content vs. the current buffer, computed in the client (no git involved; `GET /api/git/diff` is the Source Control panel's)
- Monaco left/right compare view

### Binary previews
Non-text files go through `FilePreview`, which looks up a **plugin** in the preview registry by file extension. Built-in plugins:
- **PDF** — browser-native iframe
- **DOCX / DOC** — `mammoth` → HTML (parsed in a Web Worker so the UI stays responsive)
- **XLSX / XLS** — `xlsx` (SheetJS 0.20.3, installed from the SheetJS CDN tarball — npm's `xlsx` stops at 0.18.5 and gets no fixes) → table, parsed whole in a Web Worker (zip can't stream); rendered with client-side paging (500 rows/page over the in-memory parse — no truncation, just paged)
- **CSV / TSV** — server-paginated table: each page (100 rows) is parsed and fetched from the server on demand, so large files open instantly. Delimiter is sniffed from the header line (comma/semicolon/tab; `.tsv` forces tab); total row count is a lazy lower bound ("N+") until the last page is reached
- **Parquet** — server-paginated table (schema + 100-row pages), same pager as CSV/SQLite
- **SQLite / DB (.db / .sqlite / .sqlite3)** — server-paginated table with a table-selector sidebar (name + row count per table); opened read-only, one page (100 rows) per request
- **PPTX / PPT** — `pptx-preview` list mode. Fidelity is approximate — complex animations / SmartArt / embedded fonts may not render perfectly; users can download for the exact source. Flagged `heavy: true` so only the *active* pptx mounts (canvas-based rendering needs the main thread). **Speaker-notes sidebar**: notes are extracted from the pptx zip in presentation (play) order and listed on the left; clicking a note scrolls to the corresponding slide (a domIndex mapping bridges play order to pptx-preview's part-filename render order, so reordered decks still land on the right slide). Collapsible with the state remembered in localStorage (`halo.pptxNotesHidden`); the sidebar doesn't appear at all when no slide has notes. Decks with dangling `[Content_Types].xml` overrides (e.g. some WPS exports) are repaired before rendering, as are SVG-only pictures with no PNG fallback (e.g. Mac PowerPoint exports), which then show as SVG; if zero slides render anyway, a real error UI is shown instead of a silent black wrapper
- **Images / video / audio** — `<img>` (via `SafeImage`: pulsing placeholder while loading, "Image unavailable" box on failure, never the broken-image icon; wheel / toolbar zoom, left- or middle-drag pan, reset; **Annotate** — below) / native `<video>` / `<audio>`, supports HTTP Range for seek-without-full-download. Markdown-preview images use the same placeholder.

All previews share a **standard header** (`PreviewShell`) with filename, Download, Open-as-Text, and an `extraToolbar` slot for plugin-specific buttons (e.g. DOCX Print, XLSX sheet tabs).

Fetched via `GET /api/files/download?inline=1` (supports Range, streams on the server). SVG responses remain images with their original bytes, styles and inline disposition; a response CSP disables scripts even in a new tab or iframe. `<img>` previews, markdown images and media attachments keep rendering normally. SVG responses also carry `X-Content-Type-Options: nosniff`; other MIME types are unchanged to preserve resource loading.

Adding new file types is a plugin concern — see `dev/previews.md` for the extension guide.

### HTML preview trust boundary

HTML preview still runs scripts in a same-origin iframe (`allow-scripts allow-same-origin`), preserves resource loading and versioned live refresh, and shares admin authority. Workspace content is **not necessarily trusted**: a restricted channel session can write it. Do not treat this preview as isolation from such content. The HTML branch of `/files/download?inline=1` remains executable, including in a new tab; the SVG response policy above cannot be applied wholesale to HTML without breaking live pages and the face.

A future isolated preview needs a dedicated non-admin origin with directory-scoped asset credentials in the URL path, relative-resource routing, and CORS for modules/fetch. It also needs a deployment-compatible route through cookie-auth proxies (opaque iframe requests lose those cookies), a canonical server-owned face engine instead of trusting workspace bytes, and browser coverage for scripts, nested relative assets, modules/wasm, voice, and live refresh. Merely removing `allow-same-origin` or reusing extension tokens is not feature-preserving: installed extensions restored that permission for proxy compatibility (see [canvas-extensions.md](../design/canvas-extensions.md#asset-serving-and-the-scoped-token)).

### Image annotation
An image preview's toolbar has **Annotate**: a drawing board over the picture to mark it up and send it to the agent. Offered only once the image has loaded, not for SVG (may have no intrinsic size), and only in the main Canvas — not the Skills / Agents editors, whose chat is hidden.
- Tools: pen / rectangle / arrow; colours red (default) / yellow / green / blue; undo (also Ctrl/Cmd+Z), clear. Lines are drawn 4 px wide at the current zoom. A flat rectangle or zero-length arrow is dropped
- Zoom and pan stay live: wheel / toolbar zoom, middle-drag pans (left / touch drag draws). A second finger or a palm while drawing is ignored — it neither pans nor draws
- **Send to chat** renders the image at full resolution (long edge capped at 4096, marks scaled with it) as `<name>-annotated.png`, attaches it to the chat input like any upload, closes the board and puts the caret in the chat input — un-maximizing Canvas and switching the bottom panel to Chat if needed. On an agent whose model has no image input nothing is attached; the attachment-notice row says so. If rendering fails, an inline error shows and the marks stay
- **Esc**, ✕ or the Annotate button again exits; while maximized the first Esc only exits annotate. Esc and Ctrl/Cmd+Z don't act while typing in an input / Monaco
- Marks are never saved: exiting, switching the pane to another tab, or the file changing on disk discards them

### Preview extensions (installable viewers)
File types without a built-in plugin can be handled by an **installed extension**: a static HTML bundle under `~/.halo/global/extensions/<id>/` (server-wide, not per workspace) that Canvas loads in a sandboxed iframe (scripts + same-origin, like the HTML preview — an extension is trusted like a skill the user chose to install). Design: `design/canvas-extensions.md`.
- **Resolution order** for a file extension: `default`-priority extensions (newest install wins) → built-in plugins → `option`-priority extensions. `.glb` with the `glb` extension installed opens in the viewer directly; an `option` extension only shows up in the header's **Open with** menu
- **Opening and tab restore**: whether a file opens as text or in a viewer is decided when it is clicked, restored after a page reload, or opened to the side. Since an installed extension may claim a type (`.glb`) or even a text suffix (`.json`), a file that would open as text first waits for the page's initial extension list (up to 3 s), so a `.glb` tab survives a reload as a viewer rather than coming back as text. Files that already have a built-in viewer open without waiting. If the list isn't back within 3 s (or failed to load), files open as if no extension were installed — a `.glb` opens as text; a list that arrives later still updates the viewer of tabs that are already previews
- **Open with** (header menu, shown only when there are >2 candidates counting *Open as text*): switches the current tab's viewer; the choice is per tab and not persisted
- **Fallback**: a file with no built-in plugin and no installed extension shows a static page — "no built-in preview for this type; extensions for more file types are on <hub> ↗", where `<hub>` is the extension skill's `hub_repo` (default halo-hub; a local path / ssh remote shows as text) — plus Open as text / Download. No online lookup. If an installed extension for the type is switched off, the page says `"<name>" is turned off — turn it on in Settings → Extensions.`
- **Editable extensions** (manifest `capabilities: ["save"]`): the iframe reports dirty → tab shows the dirty dot → header **Save** button (Ctrl/Cmd+S is *not* wired for extension tabs — Monaco isn't mounted) → `PUT /api/files/raw`. If the file changed on disk since it was loaded the save gets a 409 and the user is asked "changed on disk … Overwrite?". An external change while the tab is clean reloads it; while dirty, local edits are kept silently and the conflict surfaces at the next save
- **Export from an editable extension** (e.g. draw.io *File ▸ Export as*, Excalidraw main menu *Export PNG / SVG*): the extension iframe can't download files, so the exported image is saved **into the workspace, next to the open file** (`flow.drawio` → `flow.png`). If that file already exists the user is asked whether to overwrite it. On success a banner "Exported to <path>" appears above the preview with a **Download** link. Exporting never marks the tab modified and never changes the open file. Only on Halo builds newer than 1.5.9; on older hosts the extension shows no working export (drawio ≥ 1.1.0 / excalidraw ≥ 1.1.0 hide or fall back on their own)
- **Bundle extensions** (manifest `bundle: true`, e.g. the `htrans` meeting recorder): a *directory* named with the extension's suffix (`Standup.htrans/`) is one document. In the Explorer it shows a package icon; clicking the row (or Enter) opens it as a tab, and only its chevron expands it so the files inside stay browsable. Right-click → Open to the Side works on it. **New File** with a bundle suffix (`Standup.htrans`) creates the directory and opens it — from the file tree's inline New File and from the Explorer header's New File button alike. The extension reads and writes only inside that directory. While it reports busy (e.g. recording) the tab shows the dirty dot, asks before closing, and stays mounted when you switch tabs. Ctrl/Cmd+S / Save do nothing on it. A bundle tab survives a reload while the extension is installed and supported here; otherwise the tab is dropped and the directory is an ordinary folder again
- **File access beyond the open file** (manifest capability `fs-read`; Settings → Extensions tags it "Reads files on this machine"): a viewer such as an emulator or model viewer may read other files in the workspace or anywhere on the server machine (never write), and ask the user to choose one. The choice is made in a **file picker** the viewer opens on demand: Workspace and Home shortcuts, an editable path box, a breadcrumb, folders first, only files matching the viewer's suffix filter; arrow keys / Enter / Backspace to navigate, Esc or Cancel to close it. A file inside the workspace is handed back as a workspace-relative path, any other as an absolute one. Halo's own secrets (`~/.halo/secrets`, `~/.ssh`, git credentials, the global databases — the same paths the agent sandbox hides) never show up in the picker and can't be read this way, symlinks included
- **Running notebook cells** (ipynb 2.0.0+ on Halo 1.6.1+): the ipynb viewer edits and saves cells (an editable extension, as above) and runs them on a real kernel on the Halo machine through Halo's Jupyter proxy — any kernelspec the configured Jupyter finds (Python, R, …), started with the notebook's folder as the working directory. Halo starts a local Jupyter server on first use; Jupyter itself is not bundled (`pip install jupyter_server ipykernel`; the viewer shows that hint when it is missing). Same trust as the built-in terminal: the kernel runs as the Halo service user, unsandboxed, and only a logged-in admin can reach it (no web-channel / IM / A2A tokens; not in AgentCore mode). Settings → General: `jupyter.enabled` (allow notebook execution, default on) and `jupyter.path` (full path to `jupyter`, empty = PATH), both applied without a restart. Closing the notebook tab shuts its kernel down after 60 s (a reload within that keeps it); a kernel idle for 1 h is shut down even while the tab is open; stopping Halo stops every kernel. Older hosts don't advertise it: the viewer still edits and saves, without run controls
- **Platforms** (manifest `platforms`: `web` / `desktop-mac` / `desktop-win` / `desktop-linux`; omitted = everywhere): on an excluded platform (the Halo desktop app is detected by its user agent) the extension acts as if it were not installed. The fallback page says `"<name>" only runs on: <platforms>`, and Settings → Extensions shows a platforms badge plus a gray "not supported here" tag. Manifest capability `media` lets the extension use the microphone and screen capture
- **Install sources**: Settings → Extensions zip upload; `/extension install <id|zip|url>` (listed by the built-in `default` agent, full access), where an id installs the version named by `<hub_base>/<id>/update.json` (Settings → Skills → extension → `hub_base`; empty = the GitHub raw `extensions/` directory of `hub_repo`, default halo-hub), checked by sha256 and refused when it needs a newer Halo; or a manual directory drop
- **Live install / upgrade / switch / uninstall** (from Settings → Extensions upload / Update / switch / remove, the `/extension` skill, or a manual directory change): pushed over WS, no reload. An upgraded extension remounts open tabs (or shows a "updated — reload" banner if the tab is dirty); uninstalling or switching off drops clean tabs to the fallback page and keeps dirty tabs alive with a banner ("has been uninstalled" / "has been turned off" — save, then close)
- **Settings → Extensions**: lists installed extensions, on and off, by id (name, version, file types, license/homepage) and manifest errors; upload `.zip` (≤ 100 MB), switch on / off, update and remove. **Off** = the extension acts as uninstalled everywhere (previews, Open with, activity-bar / chat-bar entries, its skills, its settings section) but its files and settings values are kept; the row is dimmed with an "Off" tag; a fresh install starts on and an update keeps the switch. An extension with a server-side program (manifest `backend`) runs it — and loads its pages and previews — only after an admin presses **Confirm** on its row (asked right after a zip install or Update; until then they show a notice with a button to Settings → Extensions) — see [requirements/settings.md](settings.md#extensions-view-and-update-notices). **Check for updates** reads each extension's update.json (its manifest `source`, else the hub's); a newer version gets a blue "Latest X" and an **Update** button that installs it in one click, a version that needs a newer Halo says so instead, and a downgrade is never offered — details in [requirements/settings.md](settings.md#extensions-view-and-update-notices). Any logged-in admin can do all of it — the admin cookie has no access level

### Renderable text formats (Markdown / HTML)
Markdown and HTML open as text in Monaco *and* have a rendered view — Canvas defaults to the **rendered** view since the primary audience is an AI generating reports / pages for humans to read.
- Each pane's tab bar shows an **Edit / Preview** toggle for the active Markdown / HTML tab; the state is per pane, shared by both formats
- **Markdown** → `MarkdownPreview` (react-markdown + GFM; relative image `src` rewritten to the download endpoint so local images work; an absolute `src` may point anywhere on the server except Halo's hidden secrets). A ` ```mermaid ` fence is drawn as a diagram (the shared `MermaidBlock`, same as chat): mermaid is loaded only when a diagram is first shown, renders with `securityLevel: 'strict'` (no scripts or click handlers), follows the app theme (light / warm → mermaid `default`, dark / midnight → `dark`; switching re-renders), and is as wide as the pane at most, with horizontal scroll. A diagram that fails to parse stays as its source code block with one small error line under it. Every code block (a mermaid source shown as fallback included, not a drawn diagram, not inline code) has the same copy button as chat (the shared `CopyablePre`): top right inside the block's border, on hover with a mouse, always shown on touch, fixed while a long line scrolls sideways; it copies the code without its trailing newline and shows a check for 2 s. No separate `.mmd` file preview
- **HTML** → sandboxed iframe (`sandbox="allow-scripts allow-same-origin"`: the page's own JS runs, so a self-contained page renders live; top-navigation, forms and pop-ups stay blocked. Trusted like opening the file in Monaco — it comes from the user's own workspace)
- Toggle to Edit → Monaco source, Cmd+S saves as usual

### Preview caching (MRU)
Recently opened preview tabs stay mounted (up to 5, MRU) so switching between them doesn't re-fetch or re-parse. Plugins flagged `heavy: true` bypass the cache — only the active instance mounts, others unmount; switching between two heavy tabs of the same type (e.g. two `.glb`) remounts the viewer, so it shows the newly active file. An extension tab with unsaved edits stays pinned beyond the 5. Cached previews keep a fixed (path-sorted) order in the DOM rather than moving with recency, so switching tabs never reloads an extension iframe — a running emulator keeps its state. Closing a preview tab removes it from the cache immediately (aborting any in-flight fetch).

### File metadata in header
The Canvas header shows `(size · Created … · Modified …)` for the active tab. Both text tabs and preview tabs populate this — preview tabs fetch `GET /api/files/stat` on open (and on tab restore from localStorage) since they never read content.

### Selection tracking
Canvas tracks current selection and cursor. When `contextEnabled` is on, the selection is auto-injected into chat messages as context.

### Maximize
The header has a maximize button on the far right. Toggling it expands Canvas to fill the entire viewport — activity bar, sidebar, and bottom panel are hidden. The state persists in localStorage so reloads keep the mode. Press `Esc` to exit — except when focus is inside an input, Monaco, or Quick Open, so those can handle `Esc` first.

Canvas (including Monaco instances, file tree, and open tab contents) stays mounted across activity-tab switches and maximize toggles — switching away and back does **not** reload content.

**Immersive mode for viewer extensions.** When the focused pane's active tab is an extension viewer without `save` (a bundle counts), maximize goes further: the viewer fills the whole viewport and the Canvas header, tab bar, other pane and floating chat panel are hidden. A maximize click also enters real fullscreen (a maximize restored after a reload stays in-page). The viewer keeps running — nothing reloads.
- **Exit**: `Esc` (including while focus is inside the viewer), or the **× Exit · Esc** pill at the top — on mouse it appears for a moment on entering and whenever the pointer moves to the top edge; on touch it stays on screen as a small × at the top-left, and a tap near the top widens it. A viewer's own fullscreen (e.g. an emulator's) takes the first `Esc`.
- **Chat replies while immersive**: when an agent finishes a reply the chat can't be seen, so a toast "Agent replied · <session title>" (or "N sessions replied") appears at the top right for ~8 s with **Back to chat**, which leaves immersive, opens that session and puts the caret in the chat input.
- **Phone, and browsers without the Fullscreen API** (iPhone Safari): immersive fills the whole screen in-page on a black backdrop, and a small round **×** (36px) stays at the top right, clear of the notch, in place of the pill. Where the browser allows it (Android), the button that starts it also enters real fullscreen. The phone shell's top bar and bottom nav are hidden while immersive. The viewer keeps its own controls clear of the notch and home bar. On the [phone layout](mobile.md) the canvas top bar has a **Full screen** button, shown only when the open file is such a viewer.
- **The viewer can ask for it.** A viewer extension can also enter or leave immersive by itself (e.g. its own full-screen button on an iPhone, which has no element fullscreen). The request is honoured only while its tab is the focused pane's active tab, and since the request is not a click it never enters real fullscreen.
- Editable extensions (`save`) and ordinary files keep the plain maximize described above.

### Second window
The header button left of maximize, or Cmd/Ctrl + Enter, moves the canvas to a second window and back. There the header has a **Full screen** button (browser only) in place of maximize. Behaviour and limits: [workspace.md](workspace.md#canvas-in-a-second-window).

## Shortcuts

| Shortcut | Action |
|---|---|
| Cmd/Ctrl + P | Quick Open (fuzzy file search) |
| Cmd/Ctrl + S | Save current tab |
| Cmd/Ctrl + Enter | Move the canvas to a second window, or bring it back (not while focus is in Monaco) |
| Alt + W | Close current tab (Cmd+W cannot be overridden in browsers; the desktop app uses Cmd/Ctrl + W, and with no tab open closes the window — or, in the second window, brings the canvas back) |
| Esc | Exit maximized Canvas (when not inside an input / Monaco / Quick Open); also exits the immersive viewer, including from inside it |

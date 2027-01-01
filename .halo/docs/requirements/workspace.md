# Workspace Layout — Requirements

Overall workspace layout: Activity Bar + Sidebar + main content; the Explorer tab adds a resizable bottom panel.

This is the desktop layout. Below 768px wide, or on a phone in landscape, the admin switches to a single-column phone layout instead — see [mobile.md](mobile.md).

## Layout structure

The Explorer tab has three columns by default, with the docked chat / terminal panel (the bottom panel) in the middle:

```
+---+-------------+------------------+---------------------+
| A |  Sidebar    |  Chat | Terminal |  Canvas             |
+---+-------------+------------------+---------------------+
```

A button on the chat / terminal bar switches to the **stacked** layout and back:

```
+---+-------------+---------------------------+
| A |  Sidebar     |  Main Content Area        |
| c |              |                           |
| t |  (tab-       |  (Canvas / agent configs/ |
| i |   dependent) |   …)                       |
| v |              +---------------------------+
| i |              |  Bottom Panel             |
| t |              |  (Chat | Terminal)        |
| y |              |                           |
| B |              |                           |
| a |              |                           |
| r |              |                           |
+---+--------------+---------------------------+
```

- **What moves**: only the docked panel — between the file tree and the canvas, or below the canvas. In three columns the session list and the terminal list are rows of tabs on top ([chat.md](chat.md#session-tabs-right-side), [terminal.md](terminal.md#multi-tab))
- **Nothing reloads**: canvas previews, unsaved text, terminals and the chat draft all stay as they are
- **The button** sits left of split view. It is hidden while the panel is floating or maximized and while the canvas is in its own window. The phone layout ignores the setting
- **Persisted** per workspace (`halo_explorer_layout`: `rows` = stacked / `columns`), see [Resizable panels](#resizable-panels)
- **No tabs, no canvas**: while no tab is open in any pane the canvas folds away, its divider too, and the chat / terminal panel takes its place, in either layout. Opening anything (a file, an extension, the face) unfolds it at the workspace's split; closing the last tab folds it again. The saved split isn't touched
  - Closing the last tab of a maximized canvas leaves maximize
  - With the panel floating the canvas stays, empty: nothing else is there
  - In its own window the canvas stays open when empty; brought back without tabs, it is folded
  - On a reload the tabs to be restored count, so it doesn't fold and unfold. Nothing is drawn until the workspace is known, as layout and widths are its own

Every other tab uses the full height with no docked bottom panel (Skills: SkillsMain = file tree + Canvas).

The Bottom Panel (Chat + Terminal) can also be **floated** into a draggable window that survives activity-tab switching, or **maximized** over the whole viewport — see "Bottom panel" below.

## Activity Bar tabs

| Icon | Tab | Sidebar | Main content | Bottom panel |
|---|---|---|---|---|
| FolderTree | Explorer | File tree + ops | Canvas (Monaco + previews) | Chat + Terminal |
| MessageSquare | Sessions | Session list | Session message viewer | — |
| GitBranch | Source Control | Changes + commit box | Diff / history graph | — |
| Bot | Agents | — | Agent config editor + Test (full width) | — |
| Zap | Skills | Skill list | SkillsMain (full height) | — |
| MessageCircle | Channels | Channel list | Channel config editor | — |
| Sparkles | Evolution | Run list + status / auto / observation filters | Evolution main (run/apply review, auto-apply verdict, rollback, observation → GitHub issue) | — |
| Clock | Triggers (触发器) | Job list | Cron job detail / form + run audit | — |
| Settings2 | Settings | — | Settings panel | — |

The Source Control entry is hidden in workspaces that are not git repos. The Triggers tab is the UI name for cron jobs (schedule, one-shot and webhook); code, API, routes and the `cron` skill keep the `cron` name.

**Extension entries.** An installed [canvas extension](../design/canvas-extensions.md#activity-bar-entries) whose manifest declares `activity` adds one button after Triggers (several sort by the manifest's `order`, then id; the built-in tabs never move). It uses the extension's icon (tinted like the built-in icons; a puzzle piece when it has none) and its title / description in the hover tip, in the admin's language. Clicking it shows the extension's page full-width in the main area with no sidebar, like Agents / Settings; leaving the tab closes the page (anything it was playing or refreshing stops). The last-used page is restored after a reload; if that extension has been removed, or doesn't run on this device, the workspace opens on Explorer instead. With no such extension installed, the bar is unchanged.

**Short windows.** When the window is too short for every view button, the upper group (built-in views + extension entries) scrolls (no visible scrollbar); Settings and the quick-toggles entry stay pinned at the bottom.

Below Settings sits the quick-toggles entry (network status, finish notification, and on desktop pin / keep-screen-awake) — see [explorer.md → Desktop windows](explorer.md#desktop-windows-multi-window).

### Hover tips
The bar is icon-only (48px). Resting the **mouse** on an icon for 300 ms shows a small tip beside it, pointing at the icon: the view's name plus a one-line description. For the quick-toggles entry it shows the title plus every item's current state. The collapsed session list's squares use the same tip ([chat.md](chat.md#session-tabs-right-side)). These icons carry no native title; their `aria-label` keeps the name. All UI styles, classic included.
- **No reflow**: the tip floats above everything (portalled) and takes no pointer events, so nothing moves and it never blocks a click.
- **Mouse only**: touch and pen never open it — a tap still just switches view.
- **Closes** on leaving the icon, pressing it, or **Esc**. The quick-toggles entry shows none while its panel is open.
- **Not while dragging**: a drag passing over the bar (a file from the desktop on its way to the file tree, or a tree row) never opens a tip, and one already open (or about to) closes, so it can't cover the drop target. Hover works again as soon as the drag drops or ends; if it is cancelled outside the window, within about a second.

### Selected tab (modern / soft)
In modern and soft the sidebar is a card of its own, and the selected icon is drawn as a folder tab joined to it: the icon's highlight takes the card's surface and runs across the gap into the card, with concave corners where it meets it. On the first icon the card's top-left corner goes square instead. With no card on its right — sidebar collapsed, an extension page, the editor maximized — the selected icon falls back to a plain highlight. Agents and Settings, which lay out their own list column, join it too. Classic is unchanged.

## Resizable panels
- **Sidebar width**: drag between sidebar and main content. Explorer, Sessions and the other pages each have their own (`halo_sidebar_split_explorer` / `_sessions` / `_pages`, percent; default 22)
- **Canvas / chat split**: drag between the canvas and the docked panel, in either layout. Each layout remembers its own (`halo_explorer_split_rows` / `_columns`, the canvas's share in percent; default 65 stacked, 60 in three columns)
- **Per workspace**: these, the layout, the session and terminal lists' width and collapsed state, and the chat / terminal split view with its ratio. Each workspace keeps its own in `localStorage` under `<key>:<workspace path>`; adjusting one never changes another, in this browser tab or any other. A workspace opened for the first time in a browser copies the latest values set in any workspace (the bare `<key>`, also written on every change) and is marked `halo_layout_seeded:<workspace path>`. What has never been set is the default. Code: admin `shared/workspace-pref.ts`
- **Not per workspace**: the current Chat / Terminal tab, maximized and floating states, whether the sidebar is open, the theme

## Bottom panel

Two tabs:
- **Chat**: the main chat panel
- **Terminal**: xterm multi-tab terminal

Current tab stored in `editorStore.bottomTab`, maximized state in `editorStore.bottomMaximized`; both persist in `localStorage` (`halo_bottom_tab`, `halo_bottom_maximized`), for all workspaces, so a refresh comes back on the same tab and still maximized.

The middle of the tab bar shows the current tab's title — the session title on Chat ("New session" for a draft, "Untitled session" until it has one), the active terminal's name on Terminal. It is truncated with an ellipsis when it doesn't fit (full text on hover) and hidden when the bar is too narrow.

### Split view
A split button (split-square icon, left of maximize) shows Chat and Terminal at once; pressing it again returns to the single view:
- **Layout**: side by side (Chat left, Terminal right) when the panel's content is at least 720px wide; stacked (Chat on top) when it's narrower — e.g. the 480-wide floating window. The direction follows the width live
- **Divider**: drag to resize; each pane keeps at least 20%. The ratio is remembered separately for side-by-side and stacked, per workspace (`halo_bottom_split_ratio_row` / `_column`)
- **Tab bar**: both tabs show as selected; clicking either one leaves the split and shows just that tab. The centred title reads `<chat title> · <terminal name>`, dropping an empty half
- **Terminal** mounts as soon as the split opens (it's otherwise mounted on first visit to the Terminal tab)
- **Persisted** per workspace (`editorStore.bottomSplit`, key `halo_bottom_split`) — survives a refresh. Works docked, maximized and floating
- Switching single ↔ split or flipping the direction never remounts Chat or Terminal — the chat keeps its state and terminals their scroll buffers

### Floating mode
The tab bar has a maximize button and, at the far right, a float button. Toggling the float button detaches the panel into a draggable window:
- **Default position/size**: bottom-right corner, 480×640 with a 24px margin
- **Drag**: grab the tab bar (anywhere except buttons) to reposition
- **Resize**: four edges (N/S/E/W) + four corners (NW/NE/SW/SE), minimum size 320×240
- **Visible from any activity tab** — Explorer's in-layout bottom panel is hidden while floating; Canvas takes full height
- **Only one instance** is mounted; dock / undock / maximize just move it, so terminals and their scroll buffers survive
- **State is in `sessionStorage`** (`halo_bottom_floating` + `halo_bottom_float_rect`) — page refresh reverts to docked mode
- **Agent "Test" button** dispatches `halo:navigate → explorer` to surface Chat; this jump is suppressed while floating since Chat is already globally visible
- **Close (✕) button** on the float window's tab bar docks it back

## Canvas in a second window

For two screens: **Cmd+Enter** (**Ctrl+Enter** on Windows / Linux) or the button on the canvas header moves the whole canvas, tabs and split panes included, to a second window. Desktop layout only.

- **Main window**: the file tree and the chat / terminal stay, in either layout. A file clicked there opens in the second window, and the chat still knows the open file. A floating panel docks until the canvas is back
- **Bring it back**: the shortcut in either window, the button on the canvas header or on the chat / terminal bar, or closing the second window. The layout is as it was, folded if no tab is open. Reloading the main window or switching workspace closes the second one too; the move is not remembered
- **Where the shortcut works**: moving out needs the Explorer tab; bringing back works from any tab. In the chat input it doesn't send the message. Monaco, the terminal and the Git commit box keep the keys for themselves
- **Unsaved text** moves along both ways; previews render again in the new window
- **Blocked** while an extension tab is recording, busy or has unsaved edits, in both directions, with a notice naming the tab. Closing the second window then asks first
- **Which screen**:
  - Chrome / Edge with a second screen attached, over HTTPS or on localhost: asks once for the window-management permission, then fills the other screen. That is not full screen; the **Full screen** button on the canvas header is
  - Safari, Firefox, plain HTTP, or permission denied: an ordinary window to drag over by hand
  - Desktop app: full screen on the first other display, an ordinary window when there is none
  - Pop-up blocked: a notice says so and the canvas stays
- **Known limits**:
  - A file-less extension tab reports no busy state, so it never blocks the move
  - Keyboard focus stays in the second window. **Back to chat** from an extension shows the session and puts the caret in the chat input, but typing goes there only after switching to the main window

How it works: [design/canvas-extensions.md](../design/canvas-extensions.md#canvas-in-a-second-window).

## Shortcuts

| Shortcut | Action |
|---|---|
| Cmd/Ctrl + Enter | Move the canvas to a second window, or bring it back |
| Cmd/Ctrl + P | Quick Open (fuzzy file search) |
| Cmd/Ctrl + S | Save current file |
| Cmd/Ctrl + ` | Toggle the bottom panel between Chat and Terminal (does nothing in split view) |
| Alt + W | Close current tab (Cmd+W cannot be overridden in browsers; the desktop app uses Cmd/Ctrl + W) |

## Auth

Login page sits in front of the Activity Bar:
- Password login via `POST /api/auth/login`
- JWT in an HTTP-only cookie
- Auto-refresh after 24 hours
- Token lifetime up to 14 days

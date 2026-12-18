# Source Control — Requirements

A focused Git panel for **viewing changes, committing, pushing, and managing credentials** — not a full VSCode SCM clone. The guiding principle: this is *your workstation's* git view (what did I change, commit it, push it), not the *project's* full topology sandbox (that lives on GitHub/GitLab). Scope is deliberately trimmed to the "view + commit + credentials" core; branch operations, AI commit messages, clone, conflict resolution, stash and the DAG graph are explicitly out of this round.

Backed by `GET/POST/DELETE /api/git/*` (see [dev/api.md](../dev/api.md#source-control-git)). Core lives in `packages/core/src/workspace/git-manager.ts` (simple-git wrapper); routes in `packages/server/src/routes/git.ts`; panel UI in `packages/admin/src/features/source-control/`.

## Entry visibility (git-gated)

The Source Control **activity-bar entry itself is hidden in non-git workspaces** — a non-developer's notes folder shouldn't carry a panel that doesn't apply to it. Visibility is a three-state signal (`useIsRepo`) derived from the *same* `GET /api/git/status` call that already drives the Explorer decorations (no extra fetch):

- **`'unknown'`** (status not yet resolved) → **show**. Defaulting to visible means no first-paint flicker, and a clean repo (no changes) is never momentarily mis-hidden while its status is in flight.
- **`true`** (confirmed repo, including a clean one) → **show**.
- **`false`** (confirmed non-repo) → **hide**. If `localStorage` had restored the active tab to Source Control, the layout falls back to Explorer — guarded on the confirmed-`false` state so an in-flight check can't kick the user off the tab.

**Auto-surface on `git init`**: creating a repo (panel **Initialize** *or* a terminal `git init` / `git clone`) makes the entry appear on its own, no page refresh. The backend's `GitDirWatcher` runs in a degraded "watch the workspace root for `.git` appearing" mode while the folder is a non-repo; the moment `.git` shows up it fires a `file:changed`, the frontend re-queries status, the repo signal flips `true`, and the entry surfaces. See [Auto-refresh](#auto-refresh-no-polling) for the two-phase watcher.

## Panel states (three-gate onboarding)

Once the entry is shown, the panel resolves to one of these on open, driven by `GET /api/git/status`:

1. **Not a repo** (`{isRepo: false}`) — the folder has no git work-tree at its root (either no repo at all, or it only sits *inside* an ancestor's repo). Shows an **Initialize Repository** empty state. Never a 500/console error — a non-repo folder is a normal state.
2. **Repo, no remote** — `GET /api/git/remotes` is empty. The Changes view shows an **Add Remote** prompt (push/pull buttons hidden) to guide first publish. Adding a remote is a purely local op with **no commit precondition** — a freshly-`init`'d empty repo can set its remote URL right away (not gated behind "must have a commit first", which would be a mis-applied VSCode *Publish* gate).
3. **Repo with remote** — the full panel: CHANGES list, commit box, history graph.

### Ancestor-repo guard
A workspace placed *under* another repo (e.g. a dotfiles `$HOME`, or a monorepo subdirectory) must **not** show that ancestor's git state. `git` resolves `.git` by walking up the tree, so the backend guards with an explicit `isRepoRoot()` check — only the workspace root being a real work-tree root counts. Without this, a workspace would leak the enclosing repo's changes.

## Changes (working tree)

- CHANGES section lists every modified/added/deleted/untracked/renamed file, split into **Staged** and **Changes** groups (mirrors the porcelain X/Y status chars).
- Each row shows a VSCode-style status badge: **M** modified (blue), **A** added / **U** untracked (green), **D** deleted (red), **R** renamed / **C** copied (blue), **U→Conflict** unmerged (red).
- Stage / unstage individual files or all at once (`POST /api/git/stage` · `unstage`).
- Click a file → opens a **Monaco side-by-side diff** (`GET /api/git/diff`); original side is HEAD (or the rename's old path), modified side is the working/staged copy. There is no binary special case: both sides are read as UTF-8 text (`git show` / the working-tree file), so a binary file opens as garbled text rather than a "Binary files differ" notice.
- **Single-file discard is intentionally omitted** — it's an "operation", not a "view". Use the command line (`git checkout`).

## Server-side Git execution boundary

- Passive reads use a separate Git client with fsmonitor, hooks, external diffs, textconv, signature display, pager/editor/askpass and automatic maintenance disabled. This includes the push-triggered status / ignored / log / historical-diff refreshes; overrides are command-local and do not edit repository config or make `.git` read-only.
- Explicit admin mutations retain their existing semantics: commit / push hooks, staging filters, signing, SSH and the fixed `credential.helper=store` remain enabled. A click on Commit or Push is not equivalent to a passive refresh.
- **Remaining limitation:** Git status can invoke named clean/process filters while comparing the worktree to the index. Git has no wildcard disable-filter setting; discovering names and then overriding them has a config-change race. Full isolation requires a dedicated Git runner with an immutable config/metadata view or constrained subprocess execution. Until then, repository-configured filters are still trusted; the fixed overrides are not a complete sandbox.
- `hash` / `commit` inputs accept hashes or named refs with optional `^` / `~` ancestry suffixes, never leading options, revision ranges or `:path` expressions. Invalid inputs return HTTP 400; core validates too, and `show` / `diff-tree` terminate option parsing before revision arguments.

## Commit & sync

- Commit box: type a message, commit staged changes (`POST /api/git/commit`). Blank message is rejected.
- **Push** (`POST /api/git/push`): first push of an untracked branch sets upstream automatically (`-u origin <branch>`).
- **Push failure is surfaced as a friendly red banner**, never a raw leak. A missing-credentials push (`fatal: could not read Username for 'https://...'`) is detected and rephrased into a "configure credentials" guide rather than dumping git's stderr.
- Pull (`POST /api/git/pull`).
- The branch row shows the current branch plus **ahead / behind** counts against its upstream (↑N / ↓N, from `GET /api/git/status`; hidden when both are 0), next to the Pull / Push buttons (shown only once a remote exists).

## Auto-refresh (no polling)

The panel, the history graph, and the Explorer git decorations all refresh on the WebSocket `file:changed` event (debounced ~400ms), never by polling.

- **One request at a time**: each of the three runs at most one refresh in flight; `file:changed` events arriving meanwhile fold into one follow-up run, which starts no sooner than 3s after the previous one ended. Nothing refreshes while the browser tab is hidden (one catch-up when it shows again), and each run has a 30s deadline so a request stuck on a dead connection can't block later ones. Mount, reconnect and explicit actions (refresh button, after stage / commit) skip the 3s wait but still never overlap a run in flight. A stale result (workspace switched meanwhile) is dropped.

- **Panel-driven writes**: every git mutation route (stage/unstage/commit/push/pull/init/remote) re-broadcasts `file:changed` (path `.git`) itself, because the workspace file watcher deliberately ignores `.git`. So after a commit the CHANGES list auto-clears with no manual refresh.
- **Command-line writes**: a lightweight, **non-recursive** watch on the `.git` directory's top-level `HEAD` / `index` files (separate from the recursive workspace watcher, which excludes `.git` to avoid being overwhelmed by object-store inodes) catches terminal `git commit` / `checkout` / `add` / `reset` and broadcasts the same `file:changed`. `.lock` churn is filtered; the operation's events are debounced into a single refresh. So a commit made in the integrated terminal updates the panel without a manual refresh.
- **Reconnect reconciliation**: `file:changed` is a fire-and-forget push, so anything that happened while the socket was down (laptop lid, network drop) is simply lost. Panel, history graph and Explorer decorations therefore also refresh once on WS *re*connect (first connect is skipped — the initial load already fetched), which is the only way a terminal commit made during the outage shows up without a manual refresh.
- **Two-phase watcher**: `GitDirWatcher` adapts to whether the workspace is a repo yet. A real work-tree watches `.git` directly (the steady state above). A **non-git folder** instead watches the workspace *root* (still non-recursive) for one thing only — `.git` appearing — so a terminal `git init` / `git clone` is noticed and upgrades the watcher onto `.git`, firing once so the [entry auto-surfaces](#entry-visibility-git-gated). The root-watch handler compares the event filename before any disk IO (ordinary file churn costs one string compare), and a real repo never enters this degraded mode.

## Explorer git decorations

The file tree colors and badges files by git status (VSCode-style), driven by the same `/api/git/status` + `/api/git/ignored` data (see also [explorer.md](explorer.md)):

- Changed files get a status-colored name + letter badge; a folder bubbles up its subtree's status (a single color, or neutral gray when the subtree mixes kinds).
- **Ignored files/folders are dimmed.** `GET /api/git/ignored` collapses an ignored directory (e.g. `node_modules`) to one entry; the tree dims that node and everything under it (prefix match). Ignored paths run through `core.quotepath=false` so **non-ASCII paths (Chinese, emoji) dim correctly** — without it git octal-escapes them and the prefix match silently fails.
- A real change always wins over ignored (a force-added file that's both ignored and modified shows its change badge, not dimmed).
- A non-repo workspace (`isRepo:false`) carries no decorations — the tree stays clean.

## History graph

- Commit list from `GET /api/git/log`, newest first; each commit expands to its changed files (`GET /api/git/commit-files`), each file drills into the commit's own diff (`GET /api/git/diff?commit=`).
- **Ref badges, tiered coloring**: local branch (e.g. `main`) solid/highlighted; remote branch (`origin/main`) dimmed outline, no fill; tag amber; current `HEAD` blue.
- **Node coloring by push state** (two independent dimensions, mirrors VSCode's graph):
  - *Color* — a **local-only** commit (not yet on any remote) is bright `--primary` blue so it stands out; a **pushed** commit dims to `--muted-foreground` gray (it has "sunk" onto the remote). Driven by the `pushed: boolean` each commit carries from `GET /api/git/log`.
  - *Shape* — the **newest** commit (`HEAD`, list head) is a hollow ring (colored border, background fill); every commit below is a solid dot. So the topmost local-only commit reads as a **blue hollow ring**, older unpushed ones as blue solid dots, pushed ones as gray solid dots.
  - **Pushed判定**: `git-manager` computes unpushed hashes from the *current branch's upstream* when one is set; when the branch has **no upstream but a remote exists**, it falls back to `rev-list HEAD --not --remotes` (commits on HEAD but on no remote branch) — **not** `rev-list HEAD`, which would wrongly paint the entire history local-only and ignore the visible `origin/*` tracking branches.
- **Infinite scroll**: an IntersectionObserver sentinel at the bottom raises `limit` by a page (50) at a time (`log` is capped server-side at 2000). Stops automatically when fewer than `limit` commits come back (reached the root).

## Credentials & SSH

- Managed from a gear (titled **Git Credentials**) on the panel.
- **HTTPS credentials, multiple per setup**: `~/.git-credentials` is the **single source of truth** (one `https://user:token@host` line per host, file mode 0600). No separate encrypted mirror.
  - List shows configured `{host, username}` rows; **the token is never returned to the client / never re-displayed**.
  - Add a new credential without closing the modal (supports adding several in a row).
  - Delete is per-host with an **inline two-step confirm**; deleting actually removes the line from `~/.git-credentials` (idempotent).
- **SSH**: lists private keys in `~/.ssh` (with an `encrypted` flag, never key contents) and ssh-agent reachability + loaded-key count. An encrypted, not-yet-loaded key shows an **Unlock** button → inline passphrase field → on submit, loads the key into the shared ssh-agent (`POST /api/git/ssh/unlock`) and flips it to **Loaded** — no copying an `ssh-add` command into the terminal. The passphrase reaches `ssh-add` only through a throwaway `SSH_ASKPASS` helper (never argv / disk / log), and the helper is **answer-once** so a wrong passphrase fails fast instead of hanging on a retry prompt. "Restart needs re-unlock" note retained (the agent is process-scoped).
- **Remote protocol switch**: rewrite `origin` between HTTPS and scp-style SSH (`GET/POST /api/git/remote/protocol`).
- **Server-process git env vars are ignored.** The panel's git commands (simple-git 4) drop every inherited `GIT_*` variable (`GIT_SSH_COMMAND`, `GIT_CONFIG_GLOBAL`, `GIT_AUTHOR_*`, …) plus `EDITOR` / `PAGER` / `SSH_ASKPASS`, so a key or config pointed to that way in the server's environment no longer applies. Configure it in `~/.ssh/config` (e.g. a `Host` block with `IdentityFile`) or `~/.gitconfig`, or load the key through the SSH list above. `SSH_AUTH_SOCK` still passes through, so ssh-agent keys keep working.

## Out of scope (this round)

Branch create / switch / merge, AI-generated commit messages, clone, merge-conflict resolution UI, stash, worktree, timeline, PR management, the **DAG rail graph** (branch fork/merge visualization), and single-file discard. The DAG graph is deferred to the branch-operations round, where it has live branch actions to feed it — standalone it's decoration, not a viewing need.

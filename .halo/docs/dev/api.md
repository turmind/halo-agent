# API Routes

All REST endpoints are served by Hono on port 9527 at `/api/`.

Auth: most `/api/*` routes require a valid JWT cookie (`halo_token`). Exceptions in `PUBLIC_PATHS` (`middleware/auth.ts`) bypass the cookie: `/api/auth/login|check|logout` (but **not** `/api/auth/change-password`), the web-channel routes (`/api/web/chat|sessions|stop|history|subscribe|file`), `/api/show/state|session`, `/api/metrics`, and `/api/notify` (loopback + a boot or workspace-bound token, see [Local notify](#local-notify-halo-notify)) — these are unauthenticated or use a web-channel `x-token` instead. One more shape bypasses the cookie: `/api/extensions/<id>/<version>/<token>/<asset>` (`EXTENSION_ASSET_PATH`), where the route verifies a scoped asset token carried in the path. The exact `/api/ext/<id>` subtree delegates to its proxy authenticator (Admin cookie or an eligible extension session bearer), not `PUBLIC_PATHS` — see [Canvas Preview Extensions](#canvas-preview-extensions).

**Trust model.** The admin cookie is a single-tenant, all-or-nothing credential: there is one password (`~/.halo/secrets/config.yaml`), one JWT secret, and no roles. A valid `halo_token` equals full control of the server process — every workspace's files (`/api/files/*` project-scoped, `/api/fs/browse` unrestricted), shell via the WS terminal, channel credentials, git credentials, cron jobs, and the ability to mint web-channel tokens at any access level. Routes under the cookie therefore don't re-check "who" beyond the cookie itself; per-user isolation is the job of channel accounts (`x-token` with `readonly` / `workspace` / `full`), not of the admin. Consequences worth knowing when adding routes: (1) never put a cookie-gated route in `PUBLIC_PATHS` to "make it easier for a client" — that's the entire boundary; (2) a route that accepts a path or id from the client still needs traversal / shape checks (`isSafeIdSegment`, `assertPathAllowed`), because the *web-channel* surface reuses the same helpers and is multi-user; (3) if multi-user admin ever lands, the first change is a role claim in the JWT plus per-route checks, and this paragraph becomes the checklist.

Compression: every response negotiates gzip/deflate via `compressResponses` (`middleware/compress.ts`, wrapping `hono/compress`; `threshold: 1024` — bodies under 1 KiB pass through uncompressed). The threshold holds for every compressible body: one without `Content-Length` (`c.json` / `c.text`) is read up to 1 KiB first and, if it ends there, sent with a `Content-Length`. A 304 carries `Vary: Accept-Encoding`, merged into any existing `Vary`. Mounted after CORS so it covers both `/api/*` JSON and the served admin static assets. `text/event-stream` (SSE) is excluded, so `/api/web/chat`'s streamed reply is unaffected; WS upgrades never enter the Hono fetch pipeline either.

## Health

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Health check — returns `{status, timestamp, uptime, engine, version, gitSha, sandbox}` (`gitSha`: short sha on source builds, `-dirty` suffix if tree modified, `null` on published bundles; `sandbox`: OS sandbox backing non-full access levels — `'bwrap'` / `'seatbelt'` / `null`; the admin locks its access-level selector to Full on `null`) |

## Authentication

File: `packages/server/src/middleware/auth.ts`

Admin cookie authentication fails closed if the live config loses its password (empty, missing or invalid YAML) and `HALO_PASSWORD` is unset. The shared validator covers REST, auth/check and cookie-based WS/proxy gates; repairing the config restores validation without restarting. `HALO_PASSWORD` remains a supported credential, not a passwordless mode. Login reserves one of the five per-IP attempts **before** awaiting the request body or scrypt; a successful login clears the budget, and the existing 15-minute lockout remains.

**Browser mutation provenance.** After validating the cookie, `authMiddleware` rejects non-GET/HEAD/OPTIONS requests with 403 `{error:'Cross-origin request denied'}` if `Sec-Fetch-Site` is present and neither `same-origin` nor `none`. This includes multipart extension installs and bodyless backend confirmations, not just JSON. Absent metadata is deliberately allowed: proxies may strip it, and Origin/Host comparisons are unreliable when Host is rewritten. No new content-type restrictions. Public web-token routes, scoped asset routes and the separately authenticated `/api/ext/<id>` proxy retain their own gates. CORS reflects arbitrary origins **without credentials** by default; only an explicit origin allowlist enables credentials. CORS alone does not prevent mutation side effects.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/login` | Password login, returns a JWT cookie |
| POST | `/api/auth/logout` | Clears the auth cookie (Set-Cookie `Max-Age=0`). In `PUBLIC_PATHS`. No server-side token blacklist — a copied JWT stays valid until natural expiry |
| GET | `/api/auth/check` | Validates the current token; refreshes stale tokens. Also returns `badge` (the `HALO_BADGE` env, `null` when unset) on both the 200 and the 401 so the login page can brand its favicon/title too; the 200 additionally carries a boolean `goalModeEnabled` |
| POST | `/api/auth/ws-ticket` | Cookie-gated, bodyless; returns `{ticket}` with `Cache-Control: no-store`. A signed `admin-ws` proof valid for 60 seconds, bound to the cookie after any refresh. Required alongside that cookie on `/ws?ticket=…`; never a standalone credential. See [WS handshake](../design/ws.md#connection) |
| POST | `/api/auth/change-password` | Change the admin password. **Not** in `PUBLIC_PATHS` — requires a valid JWT cookie. Persists the new scrypt hash to `~/.halo/secrets/config.yaml`; takes effect immediately (no restart), does **not** rotate `jwt_secret` so existing sessions stay signed in |

## Files

File: `packages/server/src/routes/files.ts`

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/files/tree?projectId=[&path=]` | List one level (lazy). Every directory carries `hasChildren`. No `path` = project root. |
| GET | `/api/files/search?projectId=&q=[&limit=][&dirsOnly=1]` | Recursive name search. Default limit 200, max 1000. Scans up to 50000 entries then truncates; returns `{matches, truncated}`. `dirsOnly=1` matches directories instead of files (powers the chat `@scope` directory completion). |
| GET | `/api/files?path=&projectId=` | Read file content (max 10 MB) |
| GET | `/api/files/stat?path=&projectId=` | Lightweight mtime + size |
| GET | `/api/files/download?path=&projectId=&inline=` | Download or inline-preview — streams the file (no full read into memory), supports `Range` (206 Partial Content) so `<video>`/`<audio>` can seek + partial-load; aborts the read if the client disconnects. A **relative** `path` is confined to the workspace (`..` out of it → 403). An **absolute** `path` may be any file on the host, under `/api/fs/raw`'s rules: no `..` segment (→ 400), judged by realpath, the sandbox hidden lists answer like a missing file; admin cookie only (this is how chat `MEDIA:` chips load files from other workspaces / temp dirs). `projectId` is still required. Missing or hidden file → 404 `{error:'File not found'}`; a directory → 400 |
| GET | `/api/files/download-folder?path=[&path=…]&projectId=[&include=excluded][&estimate=1]` | Folder → one zip, built by yazl while it streams (zip64, UTF-8 names; already-compressed extensions stored, the rest deflated; one file open at a time, paced by backpressure; never staged on disk or in memory). `path` must be a directory inside the project, `''` = workspace root; it may itself be a folder symlink inside the workspace (resolved, then checked like any target); no `/tmp` exception. `Content-Disposition: attachment` with RFC 5987 `filename*` = `<folder name>.zip` (root → workspace dir name); no `Content-Length`, no Range. **`path` repeated** (Explorer multi-select, `planSelectionZip`; a single `path` behaves exactly as above): each may be a file or a folder and must pass the same in-project check; one failure fails the request (403 traversal / 404 project, plus 403 when the realpath is inside but the given path is not, e.g. an outside link pointing in; a missing item → 404). Duplicates and items under another selected folder are dropped. Entries are relative to the nearest common parent of the remaining items, and the file is `<parent name>-selection.zip` (parent = root → workspace dir name). Every selected item gets the walk's per-entry checks (below): a selected `.env` / blocked file, an unsafe name, a folder link or an outside file link is excluded and counted, not refused. A selected blocked folder is excluded the same way, not a 403. A selected `IGNORED_SEGMENTS` folder is walked, since it was picked explicitly. The 413 limits count the whole selection. The server sets no URL-length cap of its own: the admin dialog refuses a selection whose URL passes 8,000 chars without sending a request. **Excluded by default**: any *folder* whose name is in `IGNORED_SEGMENTS` (`ws/file-watcher.ts`); `include=excluded` brings them back. **Always excluded**: `isHiddenHostPath` / `isHiddenWorkspacePath` (also against a nested `.halo/`), plus common credential stores (~/.kube, cloud CLI configs, shell histories — a zip-only list in `folder-zip.ts`, matched relative to the home dir), `.halo/settings.yaml`, `.env` / `.env.*`. Names a zip can't hold — any containing `\`, or a top-level `X:` prefix — are skipped as `unreadable`. Directory symlinks never followed; file symlinks only when the realpath stays inside the workspace and passes those checks. `estimate=1` → `{files, bytes, excluded: {<reason>: n}, ignoredNames: {<folder>: n}}` with reasons `ignored` / `blocked` / `symlink` / `unreadable`, same rules, no content read. More than 200,000 files or a walk over 10 s → **413** `{error}` (both modes, before any header). A blocked target → 403. Anything left out → `_halo-excluded.txt` at the zip root (grouped by reason, a pruned dir listed once, 1000 paths per reason + a count). Mid-stream (status already sent): a file that fails to open is skipped, a read error partway through truncates that entry — both are listed there. A client disconnect stops the walk and destroys the zip stream |
| PUT | `/api/files` | Save file (body: `{path, content, projectId}`) |
| PUT | `/api/files/raw?path=&projectId=[&expectMtime=][&create=1][&append=1][&root=]` | Replace an **existing** file's bytes with the raw request body (binary-safe; `PUT /api/files` is utf-8 text only). Used by canvas preview extensions' save path. 404 if the file doesn't exist (save never creates) unless `create=1`; 400 for a directory. `expectMtime` is the `modifiedAt` the client loaded from `/api/files/stat` (float ms — compared after `Math.round`): when the on-disk mtime differs → **409** `{error:'conflict', mtime, size}` so the client can offer overwrite (retry without / with the new `expectMtime`). `create=1` creates a missing file (parent dirs `mkdir -p`); `append=1` appends instead of overwriting (`expectMtime` ignored; with `create=1` a missing file is created first) — the bundle extensions' `fs` write / append. `root=<dir>` (workspace-relative; the bundle host always sends its bundle path): `<dir>` must be an existing directory and `path` strictly inside it, else **404** `{error:'Bundle root not found'}` with nothing created. Success → `{ok, path, mtime, size}` |
| POST | `/api/files/new` | Create empty file |
| POST | `/api/files/mkdir` | Create directory |
| POST | `/api/files/rename` | Rename / move |
| POST | `/api/files/upload` | Multipart upload |
| DELETE | `/api/files?path=&projectId=` | Delete file or directory (recursive) |

**Inline Content-Type** for images comes from core's shared extension→MIME table (`imageMimeFromExt`, `packages/core/src/media/mime.ts`) on both `/api/files/download?inline=1` and `/api/web/file`; each route keeps only its own non-image entries (pdf / html / video / audio) and falls back to `application/octet-stream`. That table is why `.bmp` now serves as `image/bmp` on both — the two routes used to carry their own copies and `/api/web/file` returned `application/octet-stream` for it. `.svg` / `.ico` / `.avif` get a real image Content-Type when served, but are deliberately not "photos" (they're outside `IMAGE_EXTS`) so they never reach a vision model or a channel's sendPhoto.

**SVG response headers:** inline `image/svg+xml` from `/api/files/download` (200 and 206) and `/api/web/file` sets `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox allow-same-origin; script-src 'none'`: bytes, MIME and inline disposition are unchanged, `<img>` still renders, but opening it as a document (new tab / iframe) cannot execute script. `allow-same-origin` preserves authenticated subresources without granting scripts. Other MIME responses are unchanged: applying `nosniff` to the fallback octet-stream type breaks existing HTML previews loading classic JavaScript through these URLs (verified in Chromium). `/api/web/file` does **not** map HTML to `text/html`; HTML stays `application/octet-stream`. `/api/files/download?inline=1` **does** serve executable HTML, since the HTML preview and face depend on it; it is not an isolation boundary for workspace-authored pages (see [editor preview trust boundary](../requirements/editor.md#html-preview-trust-boundary)).

All file operations validate the path stays inside the project root (prevents path traversal). The check (`validatePath` in `routes/workspace-path.ts`, shared with `data-preview.ts` and `git.ts`) realpaths both sides — longest existing ancestor plus the re-appended tail — so a symlink inside the workspace pointing outside it is rejected too, not just lexical `../`. Exceptions: `GET /api/files/download` (not `download-folder`) and the read-only `GET /api/data-preview/*` routes (below) also accept an absolute path anywhere on the host, with the same rules and trust boundary as `/api/fs/raw` (below), so chat media chips and path-link tabs can preview / download agent files outside the active workspace.

### Filesystem browse (not project-scoped — for the workspace picker)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/fs/home` | Returns server `homedir()` — fallback when the frontend has no `?folder=` URL param. Returns `{ home }`. |
| GET | `/api/fs/exists?path=/abs` | Validates an absolute path exists and whether it's a directory. Returns `{exists, isDirectory?}`. |
| GET | `/api/fs/browse?path=/abs` | Lists immediate directory children (hidden ones dropped). Returns `{path, parent, entries: [{name, path}]}`. With `files=1` (the extension file picker, capability `fs-read`): files too — `entries: [{name, path, type: 'file'\|'directory', size?}]`, directories first, dot-entries shown, only the file tree's noise (`.git`, `.DS_Store`, `node_modules`, `__pycache__`) skipped, symlinks counted as what they point at; `sizes=1` adds each file's `size`. A directory on the sandbox hidden lists answers 404 like a missing one, and hidden entries are left out of the listing. |
| GET | `/api/fs/stat?path=/abs` | `fs-read` `scope: 'system'` stat. Returns `{path, realPath, size, modifiedAt, isDirectory}` (`realPath` resolves symlinks). 400 `absolute path without .. required`; 404 for a missing path **and** for one on the sandbox hidden lists (same message); 403 on `EACCES` / `EPERM`. |
| GET | `/api/fs/raw?path=/abs` | `fs-read` `scope: 'system'` read: the file's bytes, streamed (`application/octet-stream` + `Content-Length`; the stream is destroyed if the client aborts). Same path rules and error shapes as `/api/fs/stat`; 400 `not a file` for a directory. |
| POST | `/api/fs/workspace/resolve` | Resolve `{path}` to a canonical absolute path (realpath, symlinks included) and run `ensureWorkspaceHalo()`. Returns `{id, path, requestedPath}`: `id` and `path` use that same canonical identity; `requestedPath` is the old lexical `path.resolve` identity before realpath, used only for UI-state migration. Root checks also apply to symlink targets. Used by the workspace-picker on switch. 404 `path not found` when it doesn't exist; 400 `not a directory` for a file; 400 `filesystem root cannot be a workspace` for `/` (or a drive root) — `ensureWorkspaceHalo()` writes a whole `.halo/` scaffold, so those two shapes are refused before the write. Deeper system trees (`/usr`, `/etc`) are deliberately **not** banned. |

Absolute paths only. Purpose: Explorer's workspace picker and switching validation. `/api/fs/browse` is intentionally unrestricted (it's a read-only picker over the server's filesystem — same trust boundary as the admin cookie). Reading/writing files still goes through `/api/files/*` and remains project-sandboxed, except `GET /api/files/download` with an absolute path, which follows the `/api/fs/raw` rules below. The read-only exceptions are that and the `/api/fs/stat` + `/api/fs/raw` + `/api/fs/browse?files=1` trio behind the `fs-read` extension capability: they take absolute paths (no `..` segment) and refuse the sandbox hidden lists (`~/.halo/secrets`, `~/.ssh`, `.git-credentials`, the global dbs … — `isHiddenHostPath` in `tools/sandbox.ts`, the same lists the agent sandbox masks) by **realpath**, so a symlink can't reach them. They are admin-cookie routes, never in `PUBLIC_PATHS`; `fs-read` itself is host-side UX gating (the extension iframe is same-origin and could call them directly), which is why the guard lives on the routes.

## Data Preview

File: `packages/server/src/routes/data-preview.ts`

Tabular file previews (Parquet / SQLite / CSV / TSV) for the Canvas editor — parsed server-side, returned as schema + one page of JSON-safe rows so large files never travel to the browser. `path` is workspace-relative, or absolute for a file outside the workspace (a chat path link's read-only tab) under `/api/fs/raw`'s rules: no `..` (400), realpath'd, hidden or missing → 404.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/data-preview/sqlite/tables?path=&projectId=` | List tables. Returns `{ tables: [{name, rowCount}] }` |
| GET | `/api/data-preview/sqlite/rows?path=&projectId=&table=&offset=&limit=` | One page of rows. Returns `{ table, columns, rows, totalRows, offset, limit }` |
| GET | `/api/data-preview/parquet?path=&projectId=&offset=&limit=` | Schema + one page of rows. Returns `{ columns, rows, totalRows, offset, limit }` |
| GET | `/api/data-preview/csv?path=&projectId=&offset=&limit=` | Header + one page of data rows. Returns `{ columns, rows, totalRows, hasMore, offset, limit }` |

Pagination: `limit` defaults to 100, capped at 1000. Same `(path, projectId)` resolution + traversal guard as `files.ts` (400/403/404 with a readable `{error}` body, never a 500 stack trace).

- **sqlite/tables**, **sqlite/rows** — opens the db `readonly` + `fileMustExist`, closed per request (no lingering lock on a live WAL db). Table names can't be parameterized, so they're gated on `sqlite_master` membership before being quoted into the query.
- **parquet** — reads only the footer + the row groups covering the requested page (hyparquet), never the whole file.
- **csv** — streaming RFC 4180 tokenizer, memory O(page). Delimiter is sniffed from the header line (`,` / `;` / tab, comma wins ties); `.tsv` forces tab. `totalRows` is a lazy lower bound while `hasMore` is true (exact once the scan reaches EOF, to avoid re-reading the whole file on every page turn). A single row over 1MB is rejected with 400 (delimiter-flood / non-CSV guard).
- All four fold cells to JSON scalars: bigints beyond ±2^53 become exact strings, BLOB/binary becomes a `<blob N bytes>` placeholder, `Date` becomes ISO text.

## Canvas Preview Extensions

File: `packages/server/src/routes/extensions.ts` (+ `extensions/{registry,watcher,install,state}.ts`) and `routes/updates.ts` (+ `updates/`). Design: [design/canvas-extensions.md](../design/canvas-extensions.md).

Installed extensions are directories under `~/.halo/global/extensions/<id>/` with a `halo-extension.json` manifest. The server is the only validator; the admin trusts the snapshot it receives (`ExtensionsSnapshot` from `packages/core/src/protocol/extension-types.ts`).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/extensions` | cookie | Current snapshot `{ extensions: ExtensionInfo[], disabled: ExtensionInfo[], errors: ExtensionError[] }` — `extensions` = valid and switched on (the only list the host offers anywhere), `disabled` = valid but switched off (listed only in Settings → Extensions), `errors` = directories the scanner refused (bad / missing manifest) so the admin can show and uninstall them. Both valid lists sorted by id |
| GET | `/api/extensions/token` | cookie | Mint a scoped asset token: `{ token, expiresAt }` (JWT `{scope:'ext'}`, 24 h). The admin caches one per page and embeds it in the iframe URL |
| POST | `/api/extensions/install` | cookie | Multipart `file` = zip (≤ 100 MB, 413 above). Unpacks to a temp dir, validates the manifest (`id` must equal the directory / zip root, `entry` must exist), atomically replaces `~/.halo/global/extensions/<id>/`. Returns the resulting `ExtensionInfo`; 400 `{error}` for a bad zip / manifest |
| PATCH | `/api/extensions/:id` | cookie | Body `{ enabled: boolean }` — switch an installed extension on / off (`~/.halo/global/extensions/.state.json`). Sets the target state, so a repeat is a no-op (no write, no push). Returns `{ok, id, enabled}`; 400 for an invalid id or a missing / non-boolean `enabled`, 404 if not installed or the id is an error row (those can only be removed), 500 if the state file can't be written (e.g. it isn't a JSON object) |
| POST | `/api/extensions/:id/update` | cookie | One-click update, **no body**: the server re-reads the extension's update.json (manifest `source`, else `<hub_base>/<id>/update.json`), re-judges it and installs only on `available` — download (https, ≤ 100 MB), sha256 check, then the manifest id and version must match update.json. Works for on and off extensions; an off one stays off. Returns the new `ExtensionInfo`. 400 invalid id; 404 not installed; 409 `{error}` an update of this id is already running, or `{error, status}` (an `ExtensionUpdateEntry`) when the verdict is `current` / `needs-halo`; 502 `{error[, status]}` when the source or its package is at fault — update.json `not-found` / `invalid` / `refused` / `unreachable` / `no-source`, a failed download or sha256 mismatch, or a package the installer refuses (id / version mismatch, bad manifest); 500 otherwise |
| POST | `/api/extensions/:id/confirm-backend` | cookie | The admin's go-ahead for a manifest `backend` (no body): writes `backendConfirmed` for the id into `.state.json` and pushes `extension:changed`; a fresh confirmation of a switched-on extension also starts the backend once so it can prepare (it idles out as usual). Idempotent — a repeat writes and pushes nothing. Returns `{ok, id}`; 400 invalid id or the extension has no backend, 404 not installed. Kept across updates of the id, dropped on uninstall / fresh install and when a scan finds `<id>/` gone (a `.tmp-<id>-*` / `.old-<id>-*` staging dir younger than 10 min counts as an install in flight and keeps it) |
| * | `/api/ext/<id>/*` | cookie or that extension's session bearer | HTTP and WS forwarded to the extension's own [backend](../design/canvas-extensions.md#extension-backends) process, started on demand, stopped after 5 idle minutes (`routes/ext-backend.ts`; not mounted in AgentCore mode). The backend sees the rest of the path (`/api/ext/voice-input/stream?x` → `/stream?x`) plus `X-Forwarded-Prefix`; all incoming `X-Halo-*`, `Cookie` and `Authorization` are stripped, a backend `Set-Cookie` dropped (WS 101 included). The proxy attaches base64url JSON `X-Halo-Caller` for a session grant or validated Admin view context (`X-Halo-View-Context` header, `_halo_context` query for browser WS; both consumed, never credentials); omitted context preserves legacy cookie clients. Session context is credential-owned and cannot be overridden. The 15-minute session key works only here, never as an Admin/asset/channel token; explicit invalid bearer never falls through to cookies. Expiry/revocation aborts bearer requests and closes their WS; context-bound Admin HTTP/WS also close at their binding's 15-minute absolute deadline, so the extension must reconnect for a fresh caller. Notice retention never extends that connection deadline. A client disconnect also cancels upstream. Cookie-auth HTTP writes with Origin require `Sec-Fetch-Site: same-origin` when present, otherwise Origin must match scheme/Host (forwarded scheme only with `trust_proxy`). HTTP without Origin and ordinary GET/HEAD/OPTIONS are unchanged. WS rejects explicit `Sec-Fetch-Site` values other than `same-origin` (`same-site`, `cross-site`, `none`, empty included), even without Origin; absent fetch metadata skips Origin/Host comparison. Browsers omit Fetch Metadata on WS handshakes, and Host-rewriting proxies such as CloudFront invalidate that comparison. Extension WS therefore still relies on the SameSite=Lax httpOnly admin cookie; cookie auth and view-context validation remain required as before. Unlike Admin `/ws`, these extension clients do not use a cookie-bound WS ticket. 401 for missing/wrong-extension/expired/revoked credentials, 403 for invalid supplied view context, 404 unknown / switched-off / backend-less extension, **403 `{error, code: 'backend-unconfirmed'}`** until an admin confirms it (a WS gets a bare `403 Forbidden`), 502 `{error}` if it can't start (no IPC `ready` within 20 s, crash on start, 3 failures within 60 s — then not restarted until switched off and on / updated / server restart — the extension is being installed / removed from Settings, was switched off / removed while the request waited, or Halo is shutting down). A request that waited (for a stopping child, for `ready`) re-checks the extension first: revoked confirmation → 403, updated → the current version is started. voice-input / htrans: WS `/api/ext/<id>/stream[?speakers=1]`, protocol in [design/stt-local.md](../design/stt-local.md#ws-apiextidstream) |
| DELETE | `/api/extensions/:id` | cookie | Remove the directory and drop its on / off entry. 400 for an invalid id shape, 404 if not installed. Returns `{ok, id}` |
| GET | `/api/extensions/:id/:version/:token/<asset>` | **path token, no cookie** | Static file from the extension directory. 401 unless `verifyScopedToken(token,'ext')`; 404 if `version` ≠ installed version or the asset escapes the directory; **403 `{error, code: 'backend-unconfirmed'}`** for any path but the manifest's `activity.icon` / `chatbar.icon` / `canvas.icon` while the extension declares an unconfirmed `backend` (switched off or on); those icons then also carry `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `X-Content-Type-Options: nosniff` (an SVG opened directly runs no script). Response headers: `Access-Control-Allow-Origin: *`, `Referrer-Policy: no-referrer`, `Cache-Control: public, max-age=31536000, immutable` (the version segment is the cache key) |
| WS | `/api/transcribe/stream?ext=<id>&lang=<auto\|xx-XX\|xx-XX,yy-YY,…>[&speakers=1]` | cookie | Streaming transcription proxy to Amazon Transcribe (`routes/transcribe-ws.ts`; not mounted in AgentCore mode). Handshake 401 without the login cookie, 403 unless `ext` is installed, switched on and declares capability `transcribe`. Client → binary PCM s16le mono 16 kHz, text `{"type":"end"}` (flush, server closes 1000). Server → `{"type":"ready"}` (on connect; stream audio right after it), `{"type":"partial"\|"final",start,end,text,lang}` (seconds from the stream's first audio byte); with `speakers=1` (speaker labels, off by default) a `final` also carries `speaker` (`"0"`, `"1"`… — Transcribe's per-stream label, not a name; absent when Transcribe labelled nothing) and a result spoken by several people arrives as one `final` per speaker, `partial` never has it — without `speakers=1` each result is one `final` without `speaker`; `{"type":"error",code,message}` then close; `code` ∈ `credentials` \| `denied` \| `limit` \| `bad-request` \| `io`. Region / languages / credentials from the extension's `ext-<id>` settings (default chain when no keys) — see [design](../design/canvas-extensions.md#streaming-transcription-proxy) |
| GET | `/api/jupyter/status` | cookie | Notebook kernels (`routes/jupyter.ts`; not mounted in AgentCore mode). `{ enabled, available, version?, error?, hint? }` — never starts the server; disabled → `enabled:false, available:false`; Jupyter missing → `available:false` + `error` + `hint: 'pip install jupyter_server ipykernel'` |
| GET | `/api/jupyter/kernelspecs` | cookie | `{ default, specs: [{ name, displayName, language }] }`. Starts the local jupyter server on demand; 503 `{error, hint?}` when disabled / unavailable / it fails to start |
| POST | `/api/jupyter/kernels` | cookie | Body `{ projectId, path, name }` (`path` = workspace-relative notebook path, as in `init.file.path`). 400 for a missing field, unknown project, path outside the workspace or a missing directory. Starts kernel `name` with cwd = the notebook's directory → `{ id, name }` |
| POST | `/api/jupyter/kernels/:id/interrupt` · `…/restart` | cookie | `{ ok: true }`; 404 unless `:id` is a kernel Halo started (and jupyter still has) |
| DELETE | `/api/jupyter/kernels/:id` | cookie | Shut the kernel down → `{ ok: true }`; 404 for an unknown id |
| WS | `/api/jupyter/channels?kernel=<id>[&session_id=<s>]` | cookie | Kernel channels: frames piped as-is both ways to the upstream `/api/kernels/<id>/channels` — legacy JSON text protocol (`channel` field), no subprotocol. `session_id` (`^[\w-]{1,128}$`, 1.6.3+) is forwarded, so a reconnect with the same one gets what jupyter buffered while the session had no socket. Handshake 401 without the cookie, 404 for an unknown kernel, 400 for a malformed `session_id`. The last socket closing starts a 60 s grace, then the kernel is shut down — see [design](../design/canvas-extensions.md#notebook-kernels-jupyter-proxy) |

Extension capabilities the host understands (`ExtensionCapability`): `save`, `media`, `transcribe`, `fs-read`; an unknown value makes the manifest an error (`stt-local`, the 2.2.x built-in STT, is unknown since 2.3.0). An optional manifest `backend: { entry }` arrives as `ExtensionInfo.backend` = `{ entry, confirmed, isolation, failed? }` (`isolation` = `bwrap` / `bwrap-missing` / `bwrap-unusable` / `unsupported`; `failed` = why it is no longer restarted) and gives the extension a server process behind `/api/ext/<id>/*` (above). An optional manifest `activity` object (`icon`, `title[_zh]`, `description[_zh]`, `order`) arrives as `ExtensionInfo.activity` and gives the extension an admin activity-bar page; an optional `chatbar` object (`icon`, `title[_zh]`, `height`, `order`) arrives as `ExtensionInfo.chatbar` and gives it a chat-input toolbar button whose panel may `insert-text` into the draft and report `busy` to get a `close-request` before a user close unmounts it (no route of its own); an optional `canvas:{title?,title_zh?,icon?}` arrives as `ExtensionInfo.canvas` and declares a file-less main Canvas view with host-supplied `{viewId,projectId,sessionId?}` context. With any of these three declarations, `extensions` may be `[]` (the icon is a normal asset served by the route above, `.svg` as `image/svg+xml`) — rules in [design/canvas-extensions.md](../design/canvas-extensions.md#manifest-halo-extensionjson). `fs-read` adds no extension-specific route: the host serves the extension's scoped `fs` frames and `pick` file picker from the [Filesystem browse](#filesystem-browse-not-project-scoped--for-the-workspace-picker) routes above (`scope: 'system'`) and the ordinary `/api/files/*` routes (`scope: 'workspace'`) — see [design/canvas-extensions.md](../design/canvas-extensions.md#scoped-file-access-and-the-picker-fs-read).

**Session shell access.** The proxy's session bearer is issued lazily only to full-access `shell_exec` callers with an effective model-enabled skill shipped by that enabled, confirmed extension. `HALO_EXT_BACKENDS` is JSON `{[extensionId]:{url,accessKey,expiresAt}}`; `HALO_EXT_NODE` is the server Node executable. Send the key as `Authorization: Bearer …`, not a URL/query/subprotocol. The URL uses the actual listener port and loopback family. No grant in standalone CLI/TUI or AgentCore. Binding IDs are routing references, never credentials. Explicit Stop/delete, entitlement/extension changes and shutdown revoke; normal turn completion does not. Admin `chat:stop` covers manual compact and offline sessions plus the DB-discovered descendant caller tree, aborting both bearer and context-bound Admin connections and withdrawing their pending notices. Accepted Admin chat/skill input rotates keys and updates the exact session's marker before execution, without canceling a pending notice. The 4096-entry slot cache reclaims only sessions without grants, retained bindings or pending lookups; explicit Stop fences are separate and survive eviction until a resumed run/shutdown. Reclaimed markers start afresh (null); no live caller loses its marker. Grant/binding/session capacity exhaustion is an explicit `Extension access unavailable: … capacity reached` tool error or proxy **503 `{error}`** (WS `503 Service Unavailable`), not an empty environment. Chat with no live extension state is never blocked by that capacity.

**Backend notices over Admin `/ws` (admin cookie + WS ticket, never session bearers).** No public notice POST endpoint; notices originate on the private backend IPC channel and are attributed by its generation and proxy-validated caller binding. `notice` = `{id,message,level:'info'|'warning',expiresInMs,action?:{type:'open-canvas',viewId,title?},confirmation?:{confirmLabel,cancelLabel}}`; text only, message ≤2,000 characters, labels/title ≤80, IDs/view IDs ≤128, TTL 1 s–30 min and at most 32 pending per extension/workspace. Canvas actions require manifest `canvas` and identify the file-less view, never a file path/URL. Open and dismiss are not Confirm.

| Direction / type | Payload |
|---|---|
| S→C `extension:notice` | `{extensionId,generation,projectId,sessionId?,notice,expiresAt}` — canonical workspace path and exact session, including children |
| S→C `extension:notice:snapshot` | `{projectId,notices: ExtensionNoticeRecord[]}` — pending records on workspace subscribe/reconnect, with unchanged deadlines |
| C→S `extension:notice:respond` | `{extensionId,generation,id,decision:'confirm'|'cancel'}` — authority from the socket's bound workspace, not payload context |
| S→C `extension:notice:response` | `{extensionId,generation,id,status:'accepted'|'already-resolved'|'expired'|'denied'}` — replying socket only |
| S→C `extension:notice:resolved` | `{extensionId,generation,id,decision:'confirm'|'cancel'|'expired'|'withdrawn'}` — every Admin socket bound to that workspace |

First valid answer consumes once and returns over generation-checked IPC. Revocation, backend exit and shutdown cancel; reconnect does not renew, no connected Admin never auto-approves, and a session bearer cannot answer through `/ws`. Confirmations never append chat or fabricate completion. Server state is pushed, not polled; Admin queue/Canvas rendering is a separate client integration. Full contracts: [design/ws.md](../design/ws.md#extension-backend-notices) and [design/canvas-extensions.md](../design/canvas-extensions.md#backend-notices).

**Why the asset route isn't cookie-authed.** The admin first hosted extensions in `<iframe sandbox="allow-scripts">` without `allow-same-origin` — an opaque origin. The document navigation still carries the cookie, but every subresource it loads (classic/module scripts, img, css, fetch, wasm, dynamic import, Worker) is a cross-site request with **no cookie**, and module/fetch/wasm need `Access-Control-Allow-Origin` too. A `?token=` query would be dropped when the document resolves `./viewer.js`-style relative URLs, so the token is a **path segment** that every relative URL inherits. The host now grants `allow-same-origin` (a cookie-auth proxy in front of halo — CloudFront + midway, oauth2-proxy — needs its *own* cookie on those requests, which only a same-origin iframe sends; see [design/canvas-extensions.md](../design/canvas-extensions.md#asset-serving-and-the-scoped-token)), so the admin cookie does travel again, but the route keeps the path token as its single auth path. `authMiddleware` lets exactly that path shape (`EXTENSION_ASSET_PATH = /^\/api\/extensions\/[^/]+\/[^/]+\/[^/]+\/./`) through without a cookie and the route verifies the token itself. The token is good for nothing else: `validateToken` (admin cookie / WS upgrade) refuses any JWT payload that carries a `scope`, so an asset token replayed as `halo_token` is a 401.

Install / update / switch / uninstall don't broadcast themselves — the resulting rename / rm trips the `fs.watch` on `~/.halo/global/extensions/` (`extensions/watcher.ts`), the single notifier; the routes also call `rescanAndBroadcast()` so their response and the next `GET` already reflect the change. Changes reach every connected admin as the WS frame `extension:changed` (full snapshot — see [design/ws.md](../design/ws.md#other-server--client-messages)). All cookie routes are "any logged-in admin" — the cookie has no access level, so install / update / switch / delete cannot be restricted to full access (the agent-side `extension` skill is `requiresAccess: full`).

**Update checks** (`routes/updates.ts`; cookie, not on the public `/api/health`; not mounted in AgentCore mode). Both answer at once from an in-memory cache; a check they start reports `checking: true`, and its result arrives as the WS frame `updates:changed {scope, status}`. No timer, no polling. Rules: [design/canvas-extensions.md → Updates](../design/canvas-extensions.md#updates-updatejson).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/updates?scope=core\|extensions` | cookie | Cached status; starts a check when there is no result or it is ≥ 24 h old (failures cached the same). `core` → `CoreUpdateStatus {current, latest, state, error?, checkedAt, checking}`, `state` ∈ `unknown` \| `current` \| `available` \| `error` \| `dev` (npm dist-tags `latest`; `npm_config_registry` when https). `extensions` → `ExtensionsUpdateStatus {extensions: [{id, installed, state, latest?, minHalo?, error?}], checkedAt, checking}`, one entry per installed extension (on and off), `state` ∈ `unknown` \| `current` \| `available` \| `needs-halo` \| `not-found` \| `invalid` \| `refused` \| `unreachable` \| `no-source`. 400 `{error: 'scope must be "core" or "extensions"'}` |
| POST | `/api/updates/check` | cookie | Body `{ scope: 'core' \| 'extensions' }` — force a check unless the last one finished < 60 s ago (then the cached status). One check per scope at a time. Same response and 400 as `GET` |

Types: `packages/core/src/protocol/update-types.ts`.

**Model sync** (`routes/updates.ts` + `models/hub-update.ts`; cookie; not mounted in AgentCore mode). Backs Settings → Model providers → Sync latest models. Plans and writes with the same `planModelsInstall` / `applyModelsInstall` as `halo models install` — rules: [design/storage.md → Model registry format](../design/storage.md#model-registry-format). No frame of its own: a write trips the `models.d/` watcher, which pushes `models:changed`.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/models/update` | cookie | Body `{ confirm?: boolean }` — only `true` counts as consent. The hub is `extension.params.hub_repo` (empty = turmind/halo-hub; `owner/repo` or `https://github.com/<owner>/<repo>` only). Lists its releases (`api.github.com/repos/<owner>/<repo>/releases?per_page=100`, anonymous: **60 requests/hour per IP**, no token is sent), takes the newest non-draft, non-prerelease `models-v<digit>…` release with a `.zip` asset, unpacks its `*.yaml` (basename only, flat) into a temp dir and plans it against the copies in effect. 200 `{hub, release, needsConfirm, written: string[], summary: string \| null, entries}`, one entry per yaml `{file, id?, action: 'install' \| 'up-to-date' \| 'skip' \| 'refuse', reason?, revision?, current?: {source: 'bundled' \| 'hub', revision}, endpointChanges: string[], needsConfirm?}`. `needsConfirm: true` = an install adds an endpoint and `confirm` wasn't `true`: **nothing is written**, `written: []`, `summary: null`; re-POST `{ confirm: true }` fetches and plans again (nothing cached between calls), then writes. Otherwise `written` = the ids written to `models.d/` and `summary` = the CLI's summary line. 400 `{error}` `hub_repo` isn't GitHub (use `/extension models`); 409 `{error: 'A model sync is already running'}` (one at a time, in-process); 502 `{error}` the hub / network is at fault — release API non-200 (rate-limited, private or wrong repo), invalid JSON, no matching release, download failure, not a zip, two yamls with one basename, no yaml in it, over the size cap (list 2 MB, zip 10 MB), timeout / network error; 500 otherwise (e.g. `models.d/` not writable) |

## Session Logs (unified)

File: `packages/server/src/routes/sessions.ts`

Unified session log API — list + read session files across all agents.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/sessions/logs?projectId=` | List session metadata, keyset-paginated. Default returns each top-level row + all descendants (sidebar tree); `rootOnly=1` returns roots only (chat-panel session tabs). A `projectId` with no `.halo/` (plain or missing directory) returns `{sessions: [], nextCursor: null}` without scaffolding it — a list never turns a directory into a workspace |
| GET | `/api/sessions/logs/:id?projectId=` | Full session log — the **active** file only, without `tool_call` / `tool_result` rows; archived history is a separate call. `projectId` is required: the row names the session's directory (404 without it) |
| GET | `/api/sessions/logs/:id/archive/:n?projectId=` | One archived UI-log segment — see [detail](#get-apisessionslogsidarchivenprojectidabs) |
| DELETE | `/api/sessions/logs/:id?projectId=` | Permanently delete the session and all its descendants — log files (with archive segments) and `agent_sessions` rows. Returns `{ok, deleted}` |
| PATCH | `/api/sessions/logs/:id?projectId=` | Rename a session (admin-only; body `{title}`) — updates `agent_sessions.title` only (the row is the title's only home; no file is touched — an internal-agent session's title lives in the global internal-sessions row). 400 without `projectId` / `title`, 404 for an unknown id. Accepts any session id (root or sub-agent); the sidebar exposes the rename affordance on every row |
| GET | `/api/sessions/goal?projectId=` | Legacy goal binding of the workspace (`{goal: {goalSessionId, workerSessionId, status, round, maxRounds} \| null}`); refresh seed for the goal banner, which only shows when `general.goal_mode_enabled` is on |

The list endpoint returns flat metadata (id / agentId / agentName / title / timestamps / exchangeCount / parentSessionId / stoppedAt / archivedAt / contextTokens / totalOutputTokens / status / workingDir / goalSessionId — `workingDir` is the persisted workspace-relative folder, `null` = the root; `goalSessionId` is a retained legacy field, non-null only on a goal-bound worker row; existing bindings are unchanged), served from the mirrored `agent_sessions` columns rather than by parsing each session file (rows predating the columns are backfilled from the file on first read). The frontend builds the tree from `parentSessionId`.

The get endpoint returns the full session file. If only `rawMessages` is present (no event-log `messages`), `convertRawMessages()` transforms it into display format on the fly.

## Channel accounts — shared field validation

`workspacePath` and `accessLevel` are validated at the REST boundary on both
POST and PATCH across all six channels (web / wechat / telegram / slack /
feishu / wecom) — one shared pair of checks in `channels/shared/accounts.ts`, so the
six can't drift (they did: four PATCHes never checked `isAbsolute`, and only
wechat's PATCH rejected an unknown `accessLevel`):

| Field | Rule | 400 body |
|---|---|---|
| `accessLevel` | Must be one of the channel's legal levels when present; absent = leave unchanged. **web** allows `full` / `workspace` / `readonly` / `observer` (halo-city / metrics tokens are minted here); the **five chat channels** allow only `full` / `workspace` / `readonly` — `observer` is a dashboard role, not a chat identity | `{error: "accessLevel must be one of: …"}` |
| `workspacePath` | Absolute and existing. Empty string / relative path → 400; PATCH treats *absence* as "leave the binding alone" but validates any value supplied. On success `ensureWorkspaceHalo()` scaffolds `.halo/` | `{error: "workspacePath must be absolute"}` / `{error: "workspace path not found"}` |

POST additionally rejects a missing `workspacePath` with `{error: "workspacePath required"}`. Stored levels are still normalized to `readonly` on read, but the db no longer holds a value no code path agrees with.

## WeChat Channel

File: `packages/server/src/routes/wechat.ts`

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/wechat/login/start` | Start the QR login flow, returns `{qrcodeUrl, sessionKey}` |
| POST | `/api/wechat/login/wait` | Poll QR status. body: `{sessionKey, workspacePath, label?, accessLevel?, language?}`; on success the account is inserted and long-polling starts. `workspacePath` must be absolute — checked **before** the blocking QR wait so a typo is rejected without asking the user to scan; existence + `.halo/` scaffolding are only checked after the scan lands, so an abandoned login never scaffolds a directory |
| GET | `/api/wechat/accounts` | List every bot account |
| PATCH | `/api/wechat/accounts/:id` | Change label / workspacePath / enabled / accessLevel / language |
| DELETE | `/api/wechat/accounts/:id` | Stop long-polling and delete the DB row |

See [design/wechat.md](../design/wechat.md).

## Telegram Channel

File: `packages/server/src/routes/telegram.ts`. Admin cookie auth. Mounted under `/api/`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/telegram/accounts` | List bot accounts. Each row carries `accountId`, `botUsername`, `workspacePath`, `workspaceMissing`, `label`, `enabled`, `accessLevel`, `allowedUsers`, `language`, timestamps |
| POST | `/api/telegram/accounts` | Create / upsert. Body: `{botToken, workspacePath, label?, accessLevel?, allowedUsers?, language?}`. Validates the token via `getMe`; `accountId = botUsername.toLowerCase()`. (Re)starts long-poll. Returns `{accountId, botUsername, workspacePath}` |
| PATCH | `/api/telegram/accounts/:id` | Update `label` / `workspacePath` / `enabled` / `accessLevel` / `allowedUsers` / `language`. Stops then restarts the bot if still enabled |
| DELETE | `/api/telegram/accounts/:id` | Stop long-poll and delete the row |

`workspacePath` / `accessLevel` follow the [shared validation rules](#channel-accounts--shared-field-validation).

## Slack Channel

File: `packages/server/src/routes/slack.ts`. Admin cookie auth. Inbound events use Socket Mode (no webhook).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/slack/accounts` | List accounts. Row: `accountId`, `botUserId`, `teamId`, `workspacePath`, `workspaceMissing`, `label`, `enabled`, `accessLevel`, `language`, timestamps |
| POST | `/api/slack/accounts` | Create / upsert. Body: `{botToken, appToken, workspacePath, label?, accessLevel?, language?}`. `appToken` must start with `xapp-`. Resolves identity via `auth.test`; `accountId = team_id.toLowerCase()`. Returns `{accountId, botUserId, teamId}` |
| PATCH | `/api/slack/accounts/:id` | Update `label` / `workspacePath` / `enabled` / `accessLevel` / `language` / `appToken` |
| DELETE | `/api/slack/accounts/:id` | Stop Socket Mode connection and delete the row |
| GET | `/api/slack/accounts/:id/search?q=` | Search users / channels visible to this bot's token (used by the cron form). Returns `{hits}` (max 20) |

## Feishu Channel

File: `packages/server/src/routes/feishu.ts`. Admin cookie auth. Inbound uses long-connect wss (no webhook).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/feishu/accounts` | List accounts. Row: `accountId`, `appId`, `botOpenId`, `hasEncryptKey`, `workspacePath`, `workspaceMissing`, `label`, `enabled`, `accessLevel`, `language`, timestamps |
| POST | `/api/feishu/accounts` | Create / upsert. Body: `{appId, appSecret, verificationToken?, encryptKey?, workspacePath, label?, accessLevel?, language?}`. Resolves `botOpenId` via `/bot/v3/info`; `accountId = appId.toLowerCase()`. Returns `{accountId, appId, botOpenId}` |
| PATCH | `/api/feishu/accounts/:id` | Update `label` / `workspacePath` / `enabled` / `accessLevel` / `language` / `verificationToken` / `encryptKey`. `botOpenId` is **not** patchable — re-POST to re-resolve |
| DELETE | `/api/feishu/accounts/:id` | Stop the wss stream and delete the row |
| GET | `/api/feishu/accounts/:id/search?q=` | Search chats the bot is a member of (used by the cron form). Returns `{hits}` (max 20) |

## WeCom Channel

File: `packages/server/src/routes/wecom.ts`. Admin cookie auth. Inbound uses the 智能机器人 long-connect wss (no webhook); there is **no HTTP send API**, so replies and cron pushes ride the same socket.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/wecom/accounts` | List accounts. Row: `accountId`, `botId`, `workspacePath`, `workspaceMissing`, `label`, `enabled`, `accessLevel`, `language`, timestamps. `secret` is **never** returned |
| POST | `/api/wecom/accounts` | Create / upsert. Body: `{botId, secret, workspacePath, label?, accessLevel?, language?}`. `accountId = botId` as-is (must match `[A-Za-z0-9_-]` — it becomes a media subpath + URL segment). **No credential probe** — 智能机器人 has no HTTP endpoint to validate a pair against; bad credentials surface as `WS_AUTH_FAILURE_EXHAUSTED` in the `[WeCom]` server log. Stops any live socket, then (re)connects. Returns `{accountId, botId}` |
| PATCH | `/api/wecom/accounts/:id` | Update `label` / `workspacePath` / `enabled` / `accessLevel` / `language`. `botId` / `secret` are **not** patchable — re-POST to rotate. Stops then reconnects if still enabled |
| DELETE | `/api/wecom/accounts/:id` | Close the wss stream and delete the row |

No `/search` endpoint: the cron form takes the WeCom `chatId` verbatim (a `userid` for a single chat, a group `chatid` for a group) — the 智能机器人 API has no contact/chat directory to query. `workspacePath` / `accessLevel` follow the [shared validation rules](#channel-accounts--shared-field-validation). See [design/wecom.md](../design/wecom.md).

## Cron

File: `packages/server/src/routes/cron.ts`. Admin cookie auth. REST CRUD over `cron_jobs` + read-only `cron_runs`. Mutations call `scheduleJob()` / `unscheduleJob()` (`POST /cron/reload` calls `reloadAll()`) so the runner's in-memory schedules — its own fire timers (`armTimer` / `onTimer`), with croner only computing `nextRun` from a paused instance — stay in sync with the db. Each mutation also broadcasts `cron:job_changed`.

### Jobs

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cron/jobs?limit=&before=` | Cursor-paginated newest-first by `createdAt`. Default `limit` 20, max 100; `before` is a `createdAt` cursor. Returns `{jobs, hasMore, nextCursor}`. Each job has `targets` decoded, a live `nextRunAt` (computed from schedule/runAt, inside the active window), `sessionId` (`null` = runs in the job's own session), `effectiveSessionId` (the session the run actually uses: `sessionId`, else the job's own — same id as the job, `cron-<id>` for a custom id without that prefix; older jobs were pinned to their original `cron-cron-…` session by a cron.db migration), `activeFrom` / `activeUntil` (`null` = unbounded), `workingDir` (workspace-relative folder the run focuses on; `null` = the workspace root), `stateless` (boolean; `true` = a fresh session every run), and `sessionAgentId` (the agent of the effective session once it exists — the job's agent is locked to it; `null` for a stateless job, a session not created yet, or a session that can't be read), `webhookSecret` (`null` unless a webhook job) and `webhookPath` (`/cron-hooks/<id>`, relative — prefix the public origin; `null` unless a webhook job) |
| POST | `/api/cron/jobs` | Create a job. Body: `{label?, workspacePath, agentId, userPrompt?, schedule, runAt?, webhook?, timezone?, timeoutSec?, sessionId?, workingDir?, stateless?, targets?, enabled?}`. Exactly one of `schedule` (5-field cron), `runAt` (epoch ms, future) or `webhook: true` is required (none → 400 `schedule, runAt or webhook required`; two → 400 `… mutually exclusive`). `webhook` (boolean, else 400) makes it a webhook-triggered job: the server generates its secret; a webhook job takes no active window. `userPrompt` is required (else 400 `userPrompt required`) except on a webhook job, where omitted / `''` is stored as `''` and each run opens with its events alone. It may pick a `sessionId` like any stateful job: its events wait while that session is owed to another owner (relay / A2A / an invocation / another job's run) and run once it is released. `timeoutSec` must be an integer 60–21600 (else 400); unset = runner default 3600. `timezone` is an IANA name (e.g. `Asia/Shanghai`); unset / `null` / `''` = the host timezone (see `/api/cron/meta`); a non-string → 400 `timezone must be a string`, a zone `Intl.DateTimeFormat` rejects → 400 `invalid timezone: <value>`. `sessionId` picks an existing (or to-be-created) **root** session of `workspacePath` for the runs to use — `[A-Za-z0-9_:-]{1,200}`, no `>` sub-session path (else 400); unset / `null` / `''` = the job's own session (id = the job id). A picked session that already exists keeps its own access level, and its agent must equal `agentId` (agent lock, below); see [design/cron.md](../design/cron.md#execution-runjob) for the shared-session guards. `activeFrom` / `activeUntil` (epoch ms or `null`, recurring only): the schedule fires only inside `[activeFrom, activeUntil)`; with `runAt` → 400; `activeUntil` must be in the future and after `activeFrom` (else 400); `activeFrom` may be in the past. `workingDir` (workspace-relative or absolute; unset / `null` / `''` = the root) must be an existing directory inside `workspacePath` (else 400 `workingDir: …`); stored workspace-relative. `stateless` (boolean, else 400) runs every fire in a fresh session; with `sessionId` → 400 `stateless (new session every run) and sessionId are mutually exclusive`. Agent lock: when the effective session already exists and runs another agent → 400 `session <id> already runs agent <x>; …`; a session db that can't be read → 400 `could not read session <id> from <ws>: …`. Returns `{ok, id}` |
| PUT | `/api/cron/jobs/:id` | Partial update over the same fields. Re-validates `schedule` / `runAt` and enforces trigger-mode exclusivity on the **merged** row: both in one body → 400 `schedule and runAt are mutually exclusive`; supplying one side is a mode switch that implicitly clears the other; a body that clears the active side without supplying a replacement → 400 `schedule, runAt or webhook required`. `webhook: true` switches to webhook mode (an existing secret is kept; with `schedule` / `runAt` in the same body → 400); `webhook: false`, or a `schedule` / `runAt` alone, switches away and drops the secret. Only a webhook job may have an empty `userPrompt`: a body that empties a timed job's prompt, or switches an empty-prompt webhook job to `schedule` / `runAt` without a non-empty `userPrompt`, → 400 `userPrompt required (only a webhook job may leave it empty)`. `runAt` must be a finite future epoch-ms number or `null`; a body that sets `runAt` without `enabled` also sets `enabled=1` (re-arms a fired / missed / disabled one-shot — how a run re-schedules itself), an explicit `enabled:false` wins. `timeoutSec` follows the same partial-body contract: omitted = unchanged, `null` = clear back to the default, a number is range-validated (60–21600) same as create. `timezone` likewise: omitted = unchanged, `null` / `''` = clear back to the host timezone, anything else is validated same as create (same two 400s). `sessionId` likewise: omitted = unchanged, `null` / `''` = back to the job's own session (an older job pinned to `cron-cron-…` then starts a fresh one), a string is validated same as create. `activeFrom` / `activeUntil` likewise (omitted = unchanged, `null` = clear); the window rules are checked on the **merged** row, so switching to `runAt` while a window is stored needs both bounds cleared in the same body, and a newly supplied `activeUntil` must be in the future (a stored past one doesn't block editing other fields). `workingDir` likewise (omitted = unchanged, `null` / `''` = back to the root); a stored folder is re-checked when `workspacePath` changes. `stateless` and the `sessionId` exclusivity are checked on the **merged** row. The agent-lock / read-error 400s (see POST) apply only when the body changes the stored agent, session, `stateless` or `workspacePath` — so an unrelated edit such as `{enabled:false}` always succeeds, even for a job whose session already runs another agent. Flips schedule/unschedule on `enabled`. Returns `{ok}` |
| DELETE | `/api/cron/jobs/:id` | Unschedule, delete each stateless run's own session (except running / user-continued ones) and the job's `cron_runs` rows, then delete the job. A run still in progress keeps its row and session until it finalizes, then both go ([cron.md → Retention](../design/cron.md#retention)). Returns `{ok}` |
| POST | `/api/cron/jobs/:id/run-now` | Fire the job immediately (fire-and-forget; on a webhook job the prompt runs alone, no events — with an empty prompt the run is recorded `skipped`). Same two modes as a timer fire: with targets on a free session (or stateless) it waits for the reply and pushes it; otherwise the prompt is delivered into the session (a new turn, or joined to the running one) and the run is recorded `succeeded` at once with a `delivered into session …` output ([design/cron.md](../design/cron.md#execution-runjob)). Returns `{ok}` |
| POST | `/api/cron/jobs/:id/webhook-secret` | Rotate a webhook job's secret — the old one stops working at once. 404 unknown job, 400 `not a webhook job`. Returns `{ok, webhookSecret}` |
| POST | `/api/cron/reload` | Re-read every job from db and rebuild schedules. Returns `{ok}` |

`targets` is `Array<{channelType, accountId, chatId?}>`. New job ids look like `cron-<base36-ts>-<rand>`.

### Runs

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cron/jobs/:id/runs?limit=&before=` | Cursor-paginated newest-first by `cron_runs.id` (ISO-prefixed; sorts as text). Default `limit` 20, max 100. Returns `{runs, hasMore, nextCursor}`; each row has `dispatchResults` JSON-decoded and `sessionId` (the session the run used — a stateless job's per-run `cron-<id>-<base36 ms>`; `null` on runs from before the column, and on `skipped` rows) and `eventCount` (webhook events the run handled) |
| GET | `/api/cron/runs/:runId/log` | Read the raw log file of a pre-2.2 (cli-child) run. Returns `{log}` (string, or null for an in-process run — those write none, the session is the record — and when the file is missing / past retention) |

### Webhook receiver

`POST /cron-hooks/:jobId` — outside `/api`, no admin cookie (`routes/cron-hooks.ts`; not mounted in AgentCore mode). Auth: GitHub `X-Hub-Signature-256: sha256=<HMAC-SHA256(secret, raw body)>` or `Authorization: Bearer <secret>`. Unknown job, not a webhook job and bad auth are one `404`. Body ≤ 1 MB (else 413), stored as received. GitHub `ping` → 200 `{ok, ping: true}` (even on a disabled job); disabled job → 409; 100 events already pending → 429. Delivery id = `X-GitHub-Delivery` / `Idempotency-Key` / `X-Request-Id`, else the body's sha256 — then the same body is a repeat for 10 minutes only (send a delivery id or `Idempotency-Key` for real dedupe); a repeat → 200 `{ok, duplicate: true, eventId}`, except a repeat of an event whose run failed → processed again, 202 `{ok, eventId, redelivered: true}`. Stored → 202 `{ok, eventId}`; the run starts (or the event joins the running one) without the caller waiting. Semantics: [cron.md → Webhook trigger](../design/cron.md#webhook-trigger).

### Reference data (for the create form)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cron/channel-targets` | List channel accounts available as targets, aggregated from the cron-dispatcher registry. Returns `{targets}` |
| GET | `/api/cron/meta` | Server-side metadata. Returns `{hostTimezone}` — the IANA tz this server resolves an unset `cron_jobs.timezone` to |

## Local notify (`halo notify`)

File: `packages/server/src/routes/notify.ts` (+ `local-notify.ts` for the token). Not mounted in AgentCore mode; the CLI / TUI loop never serves it.

`POST /api/notify` — a script on this machine wakes a session. Outside the admin cookie (`PUBLIC_PATHS`). Auth, both required:

- **Loopback peer** (127.0.0.0/8, `::1`, IPv4-mapped loopback), and none of `X-Forwarded-For` / `Forwarded` / `X-Real-IP` / `X-Forwarded-Host` / `X-Forwarded-Proto` → else **403**. Applies to both token kinds; the header check stops the common case of a same-host reverse proxy relaying remote callers, which would otherwise all look local.
- **`Authorization: Bearer <token>`**, compared with `timingSafeEqual`: first the **boot token**, allowing any target. The server mints a random 32-byte token at boot and writes `{url, token}` to `~/.halo/secrets/notify.json` (0600, temp file + rename; `url` = actual loopback listener, IPv6 as `http://[::1]:<port>`). Full sessions and ordinary local scripts read this file.
- Otherwise a **workspace token**: `HMAC-SHA256(bootToken, realpath(workspace))`, hex. Workspace / readonly shells receive it as `HALO_NOTIFY_TOKEN`, plus `HALO_NOTIFY_URL`; all non-full sessions in that workspace receive the same token, and the CLI uses the pair before trying the file. It can wake any session in that workspace, including full sessions and unrelated trees, but none in another workspace; notices stay labelled data, not instructions. No token table, calculated on demand. Both token kinds expire on server restart.

Body `{workspace, session, text, source?}` (≤ 64 KB request). `source`, when present, is `{workspace}` copied from the CLI's original workspace env, unaffected by `-w`; a legacy `source.session` is ignored. A bare HMAC cannot identify its owner: the server authenticates this source (or the target workspace when source is absent) before checking the requested workspace's HMAC. Invalid/unknown credentials → **401**; an authenticated source with a different workspace → **403** `{error: 'this token can only wake sessions in its own workspace'}`. Changing only the session is allowed. A mismatched bare token without source is **401**, not guessed by scanning sessions. Paths use `realpath` at issuance and validation, so aliases of the same workspace match; changing source cannot broaden a token's scope. Boot tokens ignore source.

`text` ≤ 8192 UTF-8 bytes, refused (not cut) → **413**. Missing / blank field or non-JSON → **400**. Server shutting down → **503**. `workspace` must already be a Halo workspace (`.halo/halo.db`; nothing scaffolded) → else **404**; `session` must exist, be unarchived, and — for a sub-session — have an unarchived parent (its turn end reports there) → else **404** `{error}` naming which.

Delivery goes through `SessionManager.deliverMessage` with `[Script notice] <text>` as both the UI row and the model text (the model sees the usual `[<stamp>]` arrival prefix too; an `@scope <dir>` marker in the text is expanded into that directory's INSTRUCTIONS, as in any message): idle → a new turn, running / compacting → queued with a soft interrupt (joins the running turn), a stopped sub-session → woken, reporting to its parent at turn end. Nothing awaited, no pre-compact evo for that turn. The sender never becomes the reply owner; a session that last reported to a `relay_send` caller owes that caller another report for the woken turn ([design/relay.md](../design/relay.md#follow-up-report-halo-notify)), and one whose last run was a cron job's pushes the woken turn's reply to that job's targets ([design/cron.md](../design/cron.md#follow-up-push-halo-notify)). **200** `{ok: true, state: 'running' | 'queued'}`; a delivery error → **500**. Nothing is stored or retried server-side.

## Source Control (Git)

File: `packages/server/src/routes/git.ts`. Admin cookie auth. Backs the Source Control panel + Explorer git decorations. All project-scoped reads take `projectId=<absPath>`; writes take it in the JSON body. A write (stage/unstage/commit/push/pull/init/remote) broadcasts `file:changed` (path `.git`) so the panel, graph and explorer decorations auto-refresh without polling — the file watcher ignores `.git`, so the route re-broadcasts it itself. The broadcast is **workspace-scoped** (`broadcastToWorkspace`): only clients bound to that workspace get it, so a git write in A no longer makes every tab showing B refetch status + ignored + log. Path params on diff are traversal-checked against the project root.

### Repo state (read)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/git/status?projectId=` | Structured working-tree status. A folder that isn't a git work-tree **root** (no repo, or merely nested inside an ancestor's repo) returns `{isRepo: false}` (200, not 500) so the panel shows its initialize/empty state. Otherwise `{isRepo: true, branch, tracking, ahead, behind, files: [{path, index, workingDir, from?}]}` — `index`/`workingDir` are the two porcelain status chars (X staged / Y working) |
| GET | `/api/git/ignored?projectId=` | `.gitignore`'d paths for graying out in the explorer; ignored directories are collapsed to a single entry (e.g. `node_modules`) rather than expanded. Returns `{ignored: string[]}` (`{isRepo:false, ignored:[]}` when the folder isn't a work-tree root — same guard as `status`, applied to all six read endpoints so a workspace nested inside an ancestor's repo never leaks its state). Runs with `core.quotepath=false` so non-ASCII (e.g. Chinese) paths come back literal, not octal-escaped — the frontend prefix-matches them against tree node paths |
| GET | `/api/git/diff?projectId=&path=[&staged=0\|1][&from=][&commit=]` | Two sides for the Monaco diff editor. With `commit`, shows that commit's own change (parent vs commit); without it, the working-tree (or `staged=1`) diff. `from` carries the old path on a rename. Returns `{path, original, modified, ...}`. 400 if `path` missing, 403 on traversal |
| GET | `/api/git/log?projectId=[&limit=50]` | Recent commits for the graph. `limit` default 50, capped at 2000. Returns `{commits: [{hash, shortHash, message, author, date, refs, pushed}]}` — `pushed: boolean` marks whether the commit is on a remote (graph dims pushed nodes gray, paints local-only ones blue). No-upstream branches compute it via `rev-list HEAD --not --remotes`, not `rev-list HEAD` |
| GET | `/api/git/commit-files?projectId=&hash=` | Files changed by one commit. Returns `{files: [{path, status, from?}]}` (`status` = M/A/D/R/C; `from` set on rename/copy). 400 if `hash` missing |
| GET | `/api/git/remotes?projectId=` | Configured remotes. Returns `{remotes: [{name, url}]}` (`[]` when none) |

### Mutations (write — each broadcasts `file:changed`)

Every write except `/api/git/init` is gated on the project being a git work-tree **root** (`getGitForWrite` → `isRepoRoot()`): a folder that's merely nested inside an ancestor's repo gets **409** `{error: 'Not a git repository root'}` instead of silently mutating the ancestor. Reads keep their 200-with-empty-payload shape for the same state. `/api/git/init` is deliberately ungated — initializing a nested folder's own repo is exactly its purpose.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/git/stage` | Body `{projectId, paths: string[]}`. `git add`. 400 if `paths` empty |
| POST | `/api/git/unstage` | Body `{projectId, paths: string[]}`. 400 if `paths` empty |
| POST | `/api/git/commit` | Body `{projectId, message}`. Returns `{ok, hash}`. 400 if `message` blank |
| POST | `/api/git/push` | Body `{projectId}`. First push of an untracked branch sets upstream (`-u origin <branch>`). Git errors (missing creds, SSH passphrase, rejected) are surfaced verbatim for the panel to display |
| POST | `/api/git/pull` | Body `{projectId}` |
| POST | `/api/git/init` | Body `{projectId}`. `git init` |
| POST | `/api/git/remote` | Body `{projectId, name?, url}`. Adds a remote (`name` defaults to `origin`); drives the "no remote configured" publish flow. 400 if `url` missing |

### Credentials & SSH

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/git/credentials` | List stored HTTPS credentials — `{credentials: [{host, username}]}`. **Never returns the token.** Source of truth is `~/.git-credentials` (one line per host) |
| POST | `/api/git/credentials` | Body `{host, username, token}`. Upserts the `https://user:token@host` line in `~/.git-credentials` (0600). 400 if any field missing |
| DELETE | `/api/git/credentials/:host` | Remove the credential line(s) for one host (idempotent). `:host` is sent `encodeURIComponent`'d; Hono decodes it |
| GET | `/api/git/ssh/keys` | Private keys found in `~/.ssh` + an `encrypted` flag each. Never returns key contents. Returns `{keys: [{name, path, encrypted}]}` |
| GET | `/api/git/ssh/agent` | ssh-agent reachability + loaded keys. Returns `{agentRunning, loadedKeys: string[]}` (`ssh-add -l` lines) |
| POST | `/api/git/ssh/unlock` | Body `{keyPath, passphrase}`. Loads a passphrase-protected key into the shared ssh-agent. `keyPath` must resolve to a file **directly inside `~/.ssh`** (rejects traversal / arbitrary paths, 400). Passphrase is fed to `ssh-add` via a throwaway `SSH_ASKPASS` helper (never argv / disk / log); the helper is answer-once so a wrong passphrase returns immediately. Returns `{ok}` on success, `{ok:false, error}` (normalized — never ssh-add's raw stderr) on failure |
| GET | `/api/git/remote/protocol?projectId=` | Current `origin` url + detected protocol. Returns `{url, protocol}` |
| POST | `/api/git/remote/protocol` | Body `{projectId, to: 'https'\|'ssh'}`. Rewrites `origin` between HTTPS and scp-style SSH. Returns `{ok, url}` |

See [requirements/source-control.md](../requirements/source-control.md).

## Web Channel

File: `packages/server/src/routes/web.ts`

### Admin endpoints (cookie auth)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/web/accounts` | List all web accounts |
| POST | `/api/web/accounts` | Create account (body: `{workspacePath, label?, accessLevel?, language?}`) → `{accountId, token, workspacePath}` |
| PATCH | `/api/web/accounts/:id` | Update account fields (label, workspacePath, enabled, accessLevel, language) |
| DELETE | `/api/web/accounts/:id` | Delete account |

### Public endpoints (token auth via `x-token` header or `?token=` query)

Token auth for the whole public surface — these routes, halo-city's
`/api/show/*`, and `/api/metrics` — runs through one shared core,
`resolveTokenAuth` in `middleware/web-token.ts`: header/query token parsing,
account lookup (must exist **and** be enabled), and the per-IP brute-force
bookkeeping in one place (5 strikes / 15 min lockout, one `web-token` bucket
shared by the three surfaces, independent of admin-login lockouts). A missing
token is a plain 401 and **not** a strike; only an invalid one counts.

Statuses are identical everywhere (`locked_out` 429, `missing_token` /
`invalid_token` 401) — only the **body shape** differs, which is why each surface
maps the failure itself: web + `/api/show/*` share the JSON renderer
(`{error: "token required" | "invalid token" | "too many failed attempts, try again later"}`),
`/api/metrics` answers in Prometheus comment lines (`# …`) so a scraper never
gets JSON, and additionally gates on `accessLevel`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/web/chat` | Send message, receive SSE stream. Body: `{message, images?, workspace?, sessionId?, agentId?}` (overrides also accepted as `?workspace=`/`?sessionId=` query or `x-workspace`/`x-session-id` headers; `workspace` only honored when token has `accessLevel: full`). `sessionId` must be a safe id segment (else 400) and owned by the token unless `accessLevel: full` → otherwise 403 (a `>` sub-session id counts as owned only when its row is the real child of the token's own root). An unknown `>` id is never created as a new root, for any token: the stream carries an `error` event instead. A client that disconnects ends its stream right away; the turn keeps running (reconnect via `/subscribe`, stop via `/stop`). |
| POST | `/api/web/sessions` | Mint a root session in the token's own `web_<accountId>_` namespace → `{sessionId}`. Body / query / header: `workspace?` (full tokens only), `agentId?`. Used by the ACP adapter's `session/new`. |
| GET | `/api/web/sessions?cursor=` | One page (50) of the token's own root sessions (`web_<accountId>_*`, non-archived), newest first → `{workspace, sessions: [{sessionId, title, updatedAt}], nextCursor}`. `title` falls back to the description, else `null`; `nextCursor` is the last row's `updatedAt` (null = last page) — pass it back as `cursor`. `cursor` must be digits only (else 400); empty = first page. A `workspace` with no `.halo/` → empty page, nothing scaffolded. Prefix-scoped for every access level, `full` included; `workspace?` override (query / header) full tokens only → else 403. Used by the ACP adapter's `session/list`. |
| POST | `/api/web/stop` | Stop running task → `{stopped: boolean}` |
| GET | `/api/web/history?since=` | Active session history → `{sessionId, messages[], running}`. With an explicit `sessionId` that doesn't exist in the workspace → 404 `{error: "session not found"}`. Optional `since` (epoch ms, digits only, else 400): only root-log rows (no `taskId`) with `timestamp >= since`, filtered before serialization — the ACP adapter's reconnect settle passes its turn start instead of fetching the whole log |
| GET | `/api/web/subscribe` | Reconnect SSE to running session. Opens with a `session` frame; an idle (not running, not compacting) session gets a single `complete` and the stream closes. |
| GET | `/api/web/file?path=` | Inline-serve a workspace-relative file (image / video / pdf etc.). Path-traversal-checked against the token's bound workspace: the lexical check is re-verified against the realpath'd root, so a symlink inside the workspace pointing outside it returns 403; a dangling symlink (target doesn't exist) returns 404. Workspace runtime state (`.halo/sessions`, `.halo/logs`, `.halo/evo`, `halo.db*`) and the sandbox's host-hidden lists (built-ins plus configured extras, even when the workspace contains the home directory) are hidden for every access level → 403 `{error: "path is not accessible"}`, checked on the realpath so symlinks into those paths are caught too. |

SSE responses (`/api/web/chat`, `/api/web/subscribe`) carry an SSE comment line `: keepalive` every 15 s so idle proxies don't cut a stream during a long tool call; it isn't an event — parsers must skip non-`data:` lines. `tool_call` / `tool_result` frames carry `toolUseId` (may be empty — treat as missing) for pairing a result with its call.

See [design/web.md](../design/web.md).

## Linked machines (`halo-node`)

File: `packages/server/src/nodes/routes.ts` (+ `hub.ts` for the WebSocket). Not mounted in AgentCore mode. Design: [design/node.md](../design/node.md).

### Admin endpoints (cookie auth)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/nodes/accounts` | All machine tokens → `{accounts: [{accountId, name, workspacePath, workspaceMissing, token, createdAt, online: {root \| null, shell, os, since} \| null}]}` (`root: null` = whole-machine mode) |
| POST | `/api/nodes/accounts` | Create. Body `{workspacePath, name}` (`name` = `^[a-z0-9][a-z0-9-]{0,31}$`) → `{accountId, token, name, workspacePath}`. 400 bad name / workspace (must be an absolute path that exists; `.halo/` is created if missing), 409 name already used in that workspace |
| DELETE | `/api/nodes/accounts/:id` | Delete; a connected machine is closed with `4001` and exits → `{ok: true}` |

### Machine connection

`GET /api/nodes/connect` + WebSocket upgrade, headers `authorization: Bearer <token>`, `x-halo-node-protocol: 1`, `x-halo-node-instance: <uuid>`, `x-halo-node-info: <base64url JSON>`. Refusals before the upgrade: 429 locked out (5 bad tokens / 15 min, `node-token` bucket) · 426 protocol · 401 token · 404 workspace gone · 400 info / instance missing · 409 connected from another instance. Frames and close codes: [design/node.md](../design/node.md#protocol-v1).

## A2A (Agent-to-Agent)

Files: `packages/server/src/a2a/routes.ts` (JSON-RPC handler), `exposure.ts` (path resolution, auth, card), `outbound.ts` (push receiver). A2A v1.0, JSON-RPC binding only. Mounted in normal server mode outside `/api/*` (no admin cookie) and before the static frontend; not in the CLI / TUI. AgentCore mode serves the same handler at `/` instead — see [AgentCore runtime container](#agentcore-runtime-container-halo-agentcore-only). Design: [design/a2a.md](../design/a2a.md).

| Method | Path | Purpose |
|---|---|---|
| POST | `/a2a/<rel>` (trailing `/` ok) | JSON-RPC 2.0 for the workspace `<A2A base>/<rel>` |
| GET | `/a2a/<rel>/.well-known/agent-card.json` | The agent card. `Cache-Control: private, max-age=300` + weak `ETag` (`W/"…"`, the same on a 200 gzipped or not and on its 304; 304 on a weak `If-None-Match` match); invalid `.halo/agent-card.json` → 500 |
| POST | `/a2a-push/:pushId` | Webhook receiver for remotes this server dispatched to (`a2a_send`) |

**Exposure**: `<rel>` is the workspace path relative to the base dir (`HALO_A2A_ROOT`, default the user's home), each segment percent-encoded. Only a workspace containing `.halo/agent-card.json` is served; empty / `.` / `..` segments, separators inside a segment, and symlinks leaving the base are refused. The card's interface URL is `general.a2a.public_url` (env `HALO_A2A_PUBLIC_URL`) + `/a2a/<rel>/`, else derived from the request host.

**Auth** (RPC and card alike): a web-channel token in `Authorization: Bearer <t>` or `x-token: <t>` — headers only, `?token=` is ignored. Same `resolveTokenAuth` core and `web-token` lockout bucket as the [Web channel](#public-endpoints-token-auth-via-x-token-header-or-token-query). Missing token → 401 `{error: "token required"}` (before any path lookup); invalid token, unknown / unexposed path, or a token bound to another workspace → the same 404 `{error: "not found"}`; lockout → 429. The token's access level becomes the session's (`readonly` / `observer` → the A2A read-only profile). A token never reaches another workspace. A GET of anything but the card path → 404.

**JSON-RPC**: header `A2A-Version: 1.0` required (missing → treated as 0.3 → `-32009`). Body ≤16 MB (bytes, checked while it streams in: a larger `Content-Length` is answered without reading the body); batches refused. Answered HTTP 200 with a JSON-RPC body — errors included; only the auth failures above use HTTP statuses.

| Method | Params (main) | Result |
|---|---|---|
| `SendMessage` | `message { role: "ROLE_USER", parts, messageId?, contextId?, taskId?, metadata?["halo/interrupt"] }`, `configuration { returnImmediately?, taskPushNotificationConfig? }` | `{ task }`. Blocks until terminal (≤10 min, then the WORKING task) unless `returnImmediately: true` |
| `SendStreamingMessage` | as SendMessage | SSE: `{task}` snapshot → `statusUpdate` (interims) / `artifactUpdate` (`progress` live text) → terminal `{task}`, then close; `: keepalive` every 15 s |
| `GetTask` | `id`, `historyLength?` (ignored) | Task: `{ id, contextId, status { state, message?, timestamp }, artifacts, metadata?["halo/errorKind"] }` |
| `ListTasks` | `contextId?`, `status?`, `statusTimestampAfter?` (ISO-8601), `pageSize?` (1–100, default 50), `pageToken?`, `includeArtifacts?` | `{ tasks, nextPageToken, pageSize, totalSize }`, newest `updated_at` first; `nextPageToken` `""` on the last page; artifacts only with `includeArtifacts`, file bytes never (counted in `metadata["halo/omittedFiles"]`) |
| `CancelTask` | `id` | The CANCELED task (already canceled → returned as is) |
| `SubscribeToTask` | `id` | SSE as above, for a live task |
| `CreateTaskPushNotificationConfig` | `taskId`, `url`, `id?`, `token?`, `authentication? { scheme, credentials }` | The config. URL policy applies |
| `GetTaskPushNotificationConfig` | `taskId`, `id` | The config |
| `ListTaskPushNotificationConfigs` | `taskId` | `{ configs, nextPageToken: "" }` |
| `DeleteTaskPushNotificationConfig` | `taskId`, `id` | `null` (idempotent) |
| `GetExtendedAgentCard` | — | `-32004` |

Parts: `{ text }`, and images `{ raw: <base64>, mediaType, filename? }` / `{ url, mediaType? }` — png / jpeg / gif / webp, ≤5 MB each, ≤10 MB per message. States: `TASK_STATE_WORKING` → `TASK_STATE_COMPLETED` (artifact `result`) / `TASK_STATE_FAILED` / `TASK_STATE_CANCELED` (artifact `partial` when there is output). A `contextId` is always server-minted (`a2a_<accountId>_…`, from an earlier response).

| Code | When |
|---|---|
| `-32700` | Body is not JSON |
| `-32600` | Not a JSON-RPC 2.0 request, a batch array, or a body over 16 MB |
| `-32601` | Unknown method |
| `-32602` | Invalid params: empty message, bad `role`, unknown or foreign `contextId`, `taskId` not in `contextId`, image fetch / limit failure, refused push URL (`push url not allowed: <reason>`), bad `pageSize` / `pageToken` / `status` / timestamp |
| `-32603` | Internal error; the workspace couldn't be opened |
| `-32001` | Task (or push config) not found — includes another account's task |
| `-32002` | CancelTask on a COMPLETED / FAILED task |
| `-32004` | Unsupported: `taskId` of a terminal task, SubscribeToTask / push-config create on a terminal task, `GetExtendedAgentCard` |
| `-32005` | A part that is neither text nor a supported image (incl. `data` parts) |
| `-32009` | `A2A-Version` missing or not `1.0` |

**Push delivery** (to a caller's webhook): `POST <url>` with `Content-Type: application/a2a+json`, `A2A-Version: 1.0`, `X-A2A-Notification-Token: <token>` when the config has one, `Authorization: <scheme> <credentials>` when it has `authentication`. Body `{ task }` on a terminal state, `{ statusUpdate }` for an interim. The pushed task carries no file bytes: text and status stay, file parts are counted in `metadata['halo/omittedFiles']`, and GetTask returns them. Each event is sent once per config; non-2xx retries with backoff (4xx other than 408 / 429 gives up at once). Each attempt has an absolute 15 s deadline (connect through the last body byte); past it the attempt counts as failed and is retried. The URL must pass `general.a2a.url_allowlist` (default `100.64.0.0/10,*.ts.net`; `100.100.100.0/24` only via an entry inside that /24).

**`POST /a2a-push/:pushId`** (receiver): token in `X-A2A-Notification-Token` (or `Authorization: Bearer`), compared constant-time with the dispatch's; unknown id or wrong token → 404 `{error: "not found"}`. Body `{ task }` or `{ statusUpdate }` whose task id must belong to that dispatch (else 404 `{error: "unknown task"}`); invalid JSON → 400.

The push is a doorbell: only the task id is read from the body. The receiver then runs its own authed GetTask on the remote, with a 10 s deadline:
- **GetTask succeeds:** answers `{ ok: true }` and injects the fetched Task into the calling session asynchronously — the report when it is terminal (`REJECTED` included), one waiting report on `INPUT_REQUIRED` / `AUTH_REQUIRED`, an interim when it is WORKING / SUBMITTED with a status message.
- **GetTask fails** (network, timeout, HTTP or JSON-RPC error): answers **503** `{error: "task fetch failed, retry later"}` and delivers nothing, so the sender retries.
- **Dispatch already final:** answers `{ ok: true }` without a fetch (a dispatch waiting for input / auth still fetches).

A remote that can't push (card without `capabilities.pushNotifications: true`, or `-32003` on SendMessage) never calls this endpoint: its dispatch is polled with GetTask instead ([design/a2a.md](../design/a2a.md#polling-remotes-that-cant-push)).

## Show (world snapshot)

File: `packages/server/src/routes/halo-city.ts`. Read-only, cross-workspace
snapshot powering the `halo-city` pixel visualizer — one call returns the whole
runtime so the frontend can render rooms (workspaces) + characters (sessions).

**Auth** — either credential; both paths stay in `PUBLIC_PATHS` and the router authenticates itself:
- **Token** (`x-token` header or `?token=`, same as the Web channel — the shared `resolveTokenAuth` core, same JSON error shape, same brute-force lockout bucket). A request that carries a token is judged by the token alone, even when an admin cookie is also present (bad token + good cookie → 401 `invalid token`, counted as a strike).
- **Admin login cookie** (`halo_token`, the same check as the WS upgrade), used only when no token is sent: treated as `full` — every workspace, any session, `accessLevel: 'full'` in `/show/state`. This is how the halo-city extension page inside the admin calls these routes without a token. An invalid / expired cookie is just "no credential" (401 `token required`) and never counts as a strike.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/show/state` | Admin cookie, `full` or `observer` token → every known workspace; otherwise the account's own. Returns `{ serverTime, uptime, accessLevel, skills[], workspaces[] }`. Sends a weak `ETag` (over `accessLevel` / `skills` / `workspaces` plus `uptime` by the minute — never `serverTime`) and `Cache-Control: private, no-cache`; a weakly-matching `If-None-Match` (list or `*`) gets an empty 304 after auth, so an idle server answers 200 at most once a minute. On a 304 the cached copy's `serverTime` / `uptime` are those of the last 200. |
| GET | `/api/show/session?ws=&id=` | Inspector-panel detail for a single session. Trimmed message log (last 40, content/tool I/O capped) plus `totalMessages` / `contextTokens` / `outputTokens` / `maxContextTokens` / `isRunning`. Tokens other than `full`/`observer` may only read their own workspace, and within it only sessions their own account minted (`web_<accountId>_*`); anything else is 403. The admin cookie reads any workspace. |

`observer` is more than an aggregate-counts role: past `/show/state`, it can also call `/show/session` to read **any workspace's** session transcript (last 40 messages, content truncated to 600 chars, tool input to 200 chars). Mint it knowing it grants cross-workspace transcript read access, not just dashboard counters.

Each `workspace` = `{ path, key, label, counts{running,idle,stopped}, totalSessions, skills[], sessions[] }`; each `session` = `{ id, parentId, depth, agentName, description, status, lastTool, activeSkill, contextTokens, outputTokens, messageCount, updatedAt }`. `messageCount` here is the session file's raw UI-log length (an activity signal for the citizen animation) — deliberately **not** the admin list's lifetime `exchangeCount`; it shrinks when a compact archives history. `lastTool` / `activeSkill` come from the live in-memory UI log (empty when the session isn't loaded). Sessions per room are capped (`totalSessions` reports the true total). Frontend: the halo-hub extension [`halo-city`](https://github.com/turmind/halo-hub/tree/main/extensions/halo-city).

**Read-only by construction — degraded snapshots.** Both endpoints resolve a workspace's runtime via `registry.peek()` — in-memory lookup only, **never** `getOrCreate`: constructing a SessionManager has write side effects (boot orphan-reconciliation batch-stops live sub-session rows; `.halo/` scaffolding), so a pure visualization poll must not trigger it. When no live SessionManager exists in this process, the handler opens that workspace's `.halo/halo.db` **read-only** (cached connection; missing db/tables silently degrade to an empty room) and projects rows / the persisted session file into the same wire shape. Sessions not in memory therefore return a **persisted snapshot**: `status` / token counts / `messageCount` may lag behind the last persistence point, and the live-only signals (`lastTool` / `activeSkill`) are empty by definition. The degraded `/api/show/session` path reports `maxContextTokens: 0` (the real cap needs a live agent config; the city inspector hides the meter when the cap is unknown).

## Agent Configs

File: `packages/server/src/routes/agent-configs.ts`

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/agent-configs?projectId=` | List agents (global + workspace merged). A `projectId` with no `.halo/` yields the global agents only and is not scaffolded |
| GET | `/api/agent-configs/tools` | Available workspace tools |
| GET | `/api/agent-configs/models` | Available model providers and models |
| POST | `/api/agent-configs` | Create a new agent |
| GET | `/api/agent-configs/:id/yaml?scope=&projectId=` | Read agent.yaml. `scope=workspace` without `projectId` → 400; `scope` other than `global` / `workspace` (omitted = `global`) → 400 `Invalid scope` |
| PUT | `/api/agent-configs/:id/yaml?scope=&projectId=` | Write agent.yaml. Same 400s as GET, plus 400 `context.maxTokens <n> exceeds the max context of <model> (<max>)` when the window is above the model's `maxContextWindow` — unless the model and the value are both unchanged from the file on disk (older scaffolds wrote 272000 for every model; those agents stay editable) |
| DELETE | `/api/agent-configs/:id?scope=&projectId=` | Delete agent (global has "last one" protection). Same 400s as GET — never falls back to the same-named global agent or skips the last-one guard |
| PATCH | `/api/agent-configs/:id/toggle?scope=&projectId=` | Toggle disabled in workspace DB. `projectId` required. Returns `{ ok, disabled }`. |
| GET | `/api/agent-configs/:id/md/:fileType` | Read an MD file (AGENT.md / INSTRUCTIONS.md / INDEX.md) |
| PUT | `/api/agent-configs/:id/md/:fileType` | Write an MD file (AGENT.md / INSTRUCTIONS.md). `scope=workspace` without `projectId` → 400 (never writes the global AGENT.md / INSTRUCTIONS.md) |
| GET | `/api/agent-configs/:id/md-all` | Read every MD at once. `scope=workspace` without `projectId` → 400 |
| GET | `/api/agent-configs/:id/sessions?projectId=` | List the agent's session files |
| GET | `/api/agent-configs/:id/sessions/:sessionId` | Read a session |
| POST | `/api/agent-configs/:id/sessions` | Save / update a session |
| DELETE | `/api/agent-configs/:id/sessions/:sessionId` | Delete a session |
| DELETE | `/api/agent-configs/:id/sessions?all=1` | Delete every session for the agent |

Every `:id` / `:sessionId` route param that becomes a path segment (here and in `DELETE /api/skills/:id`) is validated with `isSafeIdSegment()` (`routes/workspace-path.ts`) before it reaches `path.join` — `.` / `..` rejected outright, everything else must match `/^[\w.:>\u4e00-\u9fff-]+$/` (the union of the real id charsets: slug + CJK agent names, `__internal__`, and session ids embedding `_ - : . >`). Hono decodes `%2F` / `%2e` into params, so a raw `..%2F..%2Fetc` would otherwise arrive as a traversal. A rejected param is **400** (`Invalid agent id` / `Invalid skill id` / `Invalid session id`, or `Invalid id` on the session read / delete routes), distinct from the **404** a well-formed-but-missing session file gets.

## Skills

File: `packages/server/src/routes/skills.ts`

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/skills?projectId=` | List skills (global + workspace + extension unmerged — distinct entries). An item shipped by an installed extension has `scope: 'extension'` plus `extId` (the owning extension id). An entry shadowed at runtime by a same-id higher-precedence skill (workspace > global > extension) is marked `overridden: true`. Runtime override happens in `agent-loader.ts`, not in this route. |
| POST | `/api/skills` | Create a skill directory + SKILL.md. `scope: 'extension'` → 403 (extension skills are read-only) |
| DELETE | `/api/skills/:id?scope=&projectId=` | Delete skill directory + settings entry. `scope=extension` → 403 (read-only) |
| PATCH | `/api/skills/:id/toggle?scope=&projectId=` | Toggle disabled in workspace DB. `projectId` required; `scope` is `global` / `workspace` / `extension` (an extension skill's disable key is `extension:<id>` — a workspace setting, nothing written into the extension's folder). Returns `{ ok, disabled }`. |

A successful create / delete / toggle pushes the WS frame `skills:changed` (no payload) — to sockets bound to `projectId` for a workspace skill or a toggle, to every socket for a global skill; a refused call (403 / 404 / 409) pushes nothing. `/skill disable|enable|delete` in any chat or channel does the same, and the workspace watcher sends it when a `.halo/skills/` folder's ids or SKILL.md frontmatter change on disk. See [design/ws.md](../design/ws.md#other-server--client-messages).

## Commands

File: `packages/server/src/routes/commands.ts`

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/commands?projectId=[&sessionId=][&agentId=]` | List registered commands (built-in + skill; excludes hidden) |

Returns `{ commands: CommandDescriptor[] }`. Skill commands are only included with session/agent context: `sessionId+projectId` (or pre-session `agentId+projectId`) filters them by the agent's skill whitelist + access level. Without that context the response is **builtins only** — listing skills unfiltered leaked full-access commands into readonly palettes. Built-in `description` / `verbs[].desc` are in `general.language` (read per request); names, `argHint` and skill commands' text are not translated. See [design/command.md](../design/command.md).

## Settings

File: `packages/server/src/routes/settings.ts`

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/settings/schema?projectId=` | Schema (provider/skill declarations) + resolved values + orphans — drives the new Settings page |
| PUT | `/api/settings` | Replace a scope's full settings |
| PATCH | `/api/settings` | Update a single key |
| DELETE | `/api/settings` | Delete a key |

PATCH / DELETE walk the dotted key layer by layer, so a segment of `__proto__` / `constructor` / `prototype` is rejected with 400 `Invalid key` — the leaf assignment would otherwise land on `Object.prototype` and pollute every object in the process.

### Observability settings

- `general.observability.endpoint` — OTLP collector base URL (e.g. `http://localhost:4318`); empty = off
- `general.observability.service_name` — OTel resource `service.name`, default `halo`
- `general.observability.headers` — extra OTLP request headers, comma-separated `k=v` (secret)
- `general.observability.capture_content` — put prompt/completion/tool text on spans, default `false`

All four are `globalOnly`, take effect on restart. The standard `OTEL_*` env vars override them: `OTEL_EXPORTER_OTLP_ENDPOINT` / `_HEADERS` / `OTEL_SERVICE_NAME` when exported (the settings fill them only if unset), and `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` (`true` / `false` / `1` / `0`) beats `capture_content` either way — so a container can be configured from its env alone, without a settings edit. See [design/observability.md](../design/observability.md).

### Notebook kernel settings

- `general.jupyter.enabled` — allow notebook execution through the `/api/jupyter/*` proxy, default `true`
- `general.jupyter.path` — full path of the `jupyter` executable; empty (default) = `jupyter` on PATH

Both `globalOnly`, read at each server spawn / status probe — no restart. See [design/canvas-extensions.md](../design/canvas-extensions.md#notebook-kernels-jupyter-proxy).

## Metrics

File: `packages/server/src/routes/metrics.ts`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/metrics` | Prometheus text exposition (gauges) of deployment-wide runtime: `halo_uptime_seconds`, `halo_workspaces`, `halo_sessions{status=}`, `halo_sessions_total`, `halo_context_tokens`, `halo_output_tokens` |

In `PUBLIC_PATHS` (no admin cookie). Auth is a web-channel `x-token` (header or `?token=`) resolved through the shared `resolveTokenAuth` core, but rendered as Prometheus comment lines instead of JSON — and it additionally requires a **global** scope: `full` or `observer` (the read-only role minted for dashboards/scrapes); a workspace-scoped token gets `# global-scope token (full or observer) required` with 403. Session counts come from each workspace's `listSessions`; token sums read the in-memory UIState of sessions this process actively drives.

## Self-Evolution

File: `packages/server/src/routes/evolution.ts`. Surfaces the global `evolution_runs` / `evolution_applies` queues to the admin UI's Evolution tab; see [design/evolution.md](../design/evolution.md) for the full design. Unknown run id → 404 `{error: "not found"}`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/evolution/runs?archived=0\|1&limit=20&before=<createdAt>` | List evolution runs across workspaces, newest first, cursor-paginated (`limit` 1–300, `before` = previous page's `nextCursor`; `archived=1` lists archived runs instead). Returns `{runs, hasMore, nextCursor}`; each row carries the latest `applyId`/`applyStatus`/`applyApprovedBy` (`reviewer` \| `auto`) and `hasObservation`. (Score isn't surfaced in the list — it's read from `score.json` on the detail fetch only.) |
| GET | `/api/evolution/runs/:id` | Detail: db row + `patch.md` + `score.json` (parsed as-is — includes the scorer's `checks` object when present, see [design/evolution.md](../design/evolution.md#phase-c--score)) + `.skip.md` (when `status='skipped'`) + wrapper/sub-cli logs + a snapshot summary (first user message + first assistant reply + message count). Row carries `failureReason` (and `applyFailureReason` from the latest apply) — apply-side values include `phase A': apply cli exited <code>`, `phase A': apply agent aborted: <first line of ABORT.md>`, and `phase A': apply agent didn't produce apply.log`, and for auto applies `auto_recheck:<reason>`. Also: `autoApply` (the L2+ verdict `auto-apply.json` — `level`, `threshold`, `sourceAccess`, `category`, `files[{rel, category, reason?}]`, `auto`, `reason`, `score`, `observation`; null below L2), `observation` (the draft's `## Larger observation`, or null), `rollback` (`{available, files[{rel, kind, state}]}` while the latest apply is `applied`, else null; states as in [Rollback](../design/evolution.md#rollback)) and `publishedFiles` (posix rels the latest apply effectively changed, for `applied` / `rolled_back`; else null). |
| POST | `/api/evolution/runs/:id/approve` `{reviewerHint?}` | Move run from `awaiting_review` → `approved` and insert a pending `evolution_applies` row (`approved_by='reviewer'`) in one transaction. Returns `{ok, applyId}`; 409 when the run isn't `awaiting_review` or already has an apply in flight / applied. (At L2/L3 the wrapper queues `approved_by='auto'` applies itself, without this route.) |
| POST | `/api/evolution/runs/:id/reject` | Move run from `awaiting_review` → `rejected`; 409 otherwise. |
| POST | `/api/evolution/runs/:id/retry` `{hint}` | Reset a finished run back to `pending` (retry budget restarted: `attempts_base = attempts`; the `attempts` the list / detail return is `attempts - attempts_base`, this round's count) with the supplied hint (required, else 400) so the wrapper picks it up again. Rejected with 409 when the run is `running` / `pending` / `applied` (roll back first), or `approved` while its latest apply isn't `failed` / `timeout`. |
| POST | `/api/evolution/runs/:id/hint` `{hint}` | Append text to `user_hint` (hint required, else 400) — memo only, doesn't change status. Returns `{ok, userHint}`. |
| DELETE | `/api/evolution/runs/:id` | Delete a finished run: its on-disk artifacts (run dir + archive zip + wrapper log) **and** the DB row, plus every apply that references it (artifacts + row, `evolution:apply_changed` `kind:'deleted'`). Rejected with 409 for in-flight states (`pending` / `running` / `approved`) so a live wrapper / queued apply isn't pulled out from under. Broadcasts `evolution:run_changed` with `kind:'deleted'`. |
| POST | `/api/evolution/applies/:id/rollback` `{force?}` | Undo an `applied` apply from its history snapshot: restore overwritten files, remove new ones and the dirs the publish created (kept, and listed in `keptDirs`, when someone has since put files in them). `200 {ok, restored, removed, removedDirs, keptDirs}`; the apply and its source runs become `rolled_back`, broadcast on both channels. 409 `{error}` for `not_applied` / `apply_in_flight` / `no_snapshot`; `{error:'conflict', conflicts[{rel, reason: modified\|missing\|unverified}]}` unless `force`; `{error:'backup_mismatch', files}` and `{error:'symlink', files}` (symlinks on a path the rollback would write) even with `force`. Files already back at their pre-apply state are skipped. See [design/evolution.md](../design/evolution.md#rollback). |
| GET | `/api/evolution/applies` | List in-flight apply rows (`pending` / `running` / `syncing`, newest 200; used for status badges). Returns `{applies}`. |

## AgentCore runtime container (`halo agentcore` only)

Files: `packages/server/src/a2a/agentcore.ts` (routes), `invocations.ts` (jobs), `agentcore-front.ts` (session-dirs front). Served **only** when `HALO_RUNTIME_MODE=agentcore-a2a` (set by `halo agentcore`; see [design/agentcore.md](../design/agentcore.md)), on port 9000 (A2A runtimes) or 8080 (HTTP runtimes) — every route on either; AgentCore forwards only its protocol's. No cookie / token auth — AgentCore verifies the caller's signed request before forwarding. Not present in normal server mode.

| Method | Path | Purpose |
|---|---|---|
| GET | `/ping` | `{"status":"HealthyBusy"}` while the workspace lease is held and a session is running, a push is pending or a notify hook is in flight, else `{"status":"Healthy"}` |
| POST | `/` | A2A JSON-RPC. Without the workspace lease: error `-32603` "workspace is in use by another runtime session…" |
| GET | `/.well-known/agent-card.json` | The agent card (`<ws>/.halo/agent-card.json`, seeded if missing); interface URL = `HALO_A2A_PUBLIC_URL` + `/`; no `securitySchemes` |
| POST | `/invocations` | Prompt job over plain HTTP (HTTP-protocol runtimes: EventBridge Scheduler, scripts) — [below](#post-invocations) |

Any other path is 404, exact match (`//`, `/invocations/` are 404 too). An earlier HTTP mode (`/invocations` with WS `/ws` and per-user workspaces) was removed 2026-10-09; today's `/invocations` is the job entry below.

**Session-dirs mode** (`HALO_AGENTCORE_SESSION_DIRS=1`, [design](../design/agentcore.md#session-dirs)): a root front answers first. `/ping` is its own until a worker is up. Every other request needs `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` matching `^[A-Za-z0-9][A-Za-z0-9_-]{32,254}$` (33–255 chars: the id is the dir name, so AgentCore's 256-char maximum is a 400 here) — missing / invalid → 400; another id than the one this microVM serves → 409; base not a mount point yet → 503 (retry); session-dir creation failed → 500 (retry); view setup failed or worker not ready within 30 s → 503 for every later request; a front handler failing → 500. Errors are `{"error": "…"}`. Past that, requests are proxied to the worker unchanged.

**503 = not serving right now; the reason is the `error` text.** Only a failed view setup and a worker not ready in 30 s are for good on that microVM; the base not a mount point yet and the lease held by another runtime session clear on their own (retry with the same `id`). Don't decide to give up from the status alone.

### POST `/invocations`

Request body — a JSON object, ≤ 1 MiB; unknown fields are ignored:

| Field | Type | Meaning |
|---|---|---|
| `prompt` | string | The job prompt. Exactly one of `prompt` / `promptFile`. |
| `promptFile` | string | Workspace-relative path of the prompt: a regular file inside the workspace, not a hidden runtime path, non-empty, ≤ 1 MiB. |
| `session` | string | Halo root session id, `^[A-Za-z0-9_:-]{1,200}$`. Existing → resumed with its own agent; new → created. Absent → a fresh `inv_…` session. |
| `agent` | string | Agent for a new session (default: the workspace default). Ignored for an existing one. |
| `id` | string | Caller's idempotency key, ≤ 256 chars. |
| `async` | boolean | `true` → answer the receipt at once. |

Or, alone: `{"get": "<invocation id or caller id>"}` (≤ 256 chars; any other field → 400).

Response mode for a new job: `"async": true` → the receipt; `Accept: text/event-stream` → SSE; otherwise sync — wait up to 10 min for the job to finish, then the job body (still `running` past the cap; `get` it later). A dropped client only stops waiting; the run continues.

```jsonc
// Receipt (async; also SSE's first event)
{ "status": "accepted", "invocation": "<uuid>", "session": "s1", "id": "job-42" }

// Job body (sync, get, SSE's result event)
{
  "status": "ok",                          // running | ok | error | superseded
  "invocation": "<uuid>", "session": "s1", "id": "job-42",   // id null when not given
  "result": "<final reply, MEDIA: lines kept>",              // null while running
  "files": [{ "path": "/workspace/out/a.mp3", "size": 48213 }], // MEDIA: files that existed at finish
  "startedAt": "2026-10-17T14:02:11.000Z",
  "finishedAt": "2026-10-17T14:02:15.500Z", // null while running
  "supersededBy": "<uuid> | a2a:<task id> | relay:<session id>"  // only when superseded
}

// Same id seen before: that job's current body + "duplicate": true, nothing runs
{ "status": "running", "invocation": "<uuid>", …, "duplicate": true }
```

SSE (`text/event-stream`):

```
event: accepted
data: {"status":"accepted","invocation":"<uuid>","session":"s1","id":"job-42"}

event: delta
data: {"text":"…"}            ← root session's live text, any number

: keepalive                    ← every 15 s

event: result
data: {<job body>}
```

`superseded`: something else on the same session took over this one's completion — a new job (`supersededBy` = its invocation id), an A2A SendMessage (`a2a:<task id>`) or a relay dispatch (`relay:<caller session id>`); a sync waiter or SSE stream on the old job answers that at once.

| Status | When |
|---|---|
| 200 | Job body, receipt, duplicate, or the SSE stream |
| 400 | Bad body (not JSON / not an object, field types or formats, both or neither of `prompt` / `promptFile`, `async` not boolean, `get` with other fields, too long), `promptFile` not found / outside the workspace / not a regular file / too large / empty, unknown or internal `agent` |
| 404 | `get` of an unknown key |
| 409 | The session owes an A2A task or a relay report |
| 500 | Dispatch failed (`dispatch failed: …`); the job row is dropped, so a retry with the same `id` runs |
| 503 | Not serving right now, reason in `error`: the workspace lease held by another runtime session (the `-32603` text; `get` included — retry), or in session-dirs mode one of the front's 503s above |

Errors are `{"error": "…"}`. Completion runs `HALO_AGENTCORE_NOTIFY` with the final reply on stdin — see [the notify hook](../design/agentcore.md#completion-and-the-notify-hook).

---

## Request / Response schemas

Bodies and response shapes for the endpoints agents most commonly help users call. Source lines cited — verify against the route file if in doubt.

### POST `/api/auth/login`

Source: [packages/server/src/middleware/auth.ts](../../../packages/server/src/middleware/auth.ts)

```json
// Request
{ "password": "..." }

// 200 OK — sets halo_token cookie
{ "ok": true }

// 401 Invalid password
{ "error": "Invalid password" }
```

### GET `/api/auth/check`

```json
// 200 authenticated
{ "authenticated": true, "badge": "DEV", "goalModeEnabled": false }

// 401 not authenticated
{ "authenticated": false, "badge": "DEV" }
```

`badge` echoes the `HALO_BADGE` env (trimmed; `null` when unset) on **both**
branches — this is the admin's first request, login page included, so the tab
can brand its favicon + title from the very first paint without a second
endpoint or a poll. Corollary: the value is readable **without authenticating**,
so it must stay a label, not a secret. See [env.md](./env.md).

`goalModeEnabled` (boolean) is present on the **200 only** — the 401 body has no such field. It is a snapshot of `config.goalModeEnabled` taken at server start (`general.goal_mode_enabled`, default `false`), so it changes only after a restart; the admin reads it on load. See [requirements/settings.md](../requirements/settings.md).

### POST `/api/auth/change-password`

Source: [packages/server/src/middleware/auth.ts](../../../packages/server/src/middleware/auth.ts). Admin-cookie authed (not in `PUBLIC_PATHS`). Validation order: wrong current password → 401; strength (≥8 chars, at least one letter and one digit) → 400 with the specific reason; new === old → 400. When `HALO_PASSWORD` env is set it overrides the stored hash at login, so a file rewrite would silently not take effect — the endpoint rejects with 400 instead.

```json
// Request
{ "oldPassword": "...", "newPassword": "..." }

// 200 OK — new scrypt hash persisted to ~/.halo/secrets/config.yaml,
// live for the next login without restart; jwt_secret is NOT rotated
// (existing cookies stay valid)
{ "ok": true }

// 401 wrong current password
{ "error": "Incorrect current password" }

// 400 strength / same-as-old / env-managed (message names the reason)
{ "error": "Password must be at least 8 characters" }
```

### GET `/api/files/tree?projectId=<absPath>&path=<relPath>`

Source: [packages/server/src/routes/files.ts](../../../packages/server/src/routes/files.ts). One directory level, lazy.

```json
// 200
{
  "projectId": "<absPath>",
  "root": "<project dir name>",
  "path": "<relPath>",
  "tree": [
    { "name": "packages", "path": "packages", "type": "directory", "hasChildren": true },
    { "name": "README.md", "path": "README.md", "type": "file" }
  ]
}
```

Skipped entries: `.git`, `.DS_Store`, `node_modules`, `__pycache__` (other dotfiles — `.halo`, `.gitignore`, `.env` — are listed).

### GET `/api/files?path=<rel>&projectId=<abs>`

Reads file content. Max 10 MB.

```json
// 200
{ "path": "...", "content": "...", "size": 123, "modifiedAt": 1714000000000, "createdAt": 1714000000000 }

// 413 over 10 MB
{ "error": "File too large (max 10MB)" }

// 404 if path doesn't exist
{ "error": "File not found" }
```

### POST `/api/agent-configs`

Source: [packages/server/src/routes/agent-configs.ts](../../../packages/server/src/routes/agent-configs.ts)

```json
// Request
{
  "name": "Coder",
  "description": "Full-stack coder",
  "scope": "workspace",           // "global" | "workspace"
  "projectId": "/abs/path/to/ws"  // required when scope=workspace
}

// 201 Created — agent + possible cross-scope conflict flag
{
  "agent": {
    "id": "coder",
    "name": "Coder",
    "description": "Full-stack coder",
    "model": "global.anthropic.claude-sonnet-4-6",
    "path": "/abs/path/to/ws/.halo/agents/coder",
    "scope": "workspace",
    "priority": 0
  },
  "conflictScope": null            // or "global" / "workspace" to warn of override
}

// 400 empty id after slugging ("Invalid agent name") or workspace scope without projectId
{ "error": "Invalid agent name" }

// 403 id `goal` while general.goal_mode_enabled is off
{ "error": "Goal mode is disabled." }

// 409 already exists
{ "error": "Agent already exists" }
```

Files created:
- `<agentDir>/agent.yaml` — scaffold whose `model` block is a copy of the default agent's `model:` mapping (workspace scope: `<projectId>/.halo/agents/default/agent.yaml` if it exists, else the global default agent; global scope: the global one). Missing file / no `model` mapping → derived from the provider registry (`aws-bedrock-claude-invoke` if installed, else the first installed provider). Empty tools/skills; the response's `agent.model` is that block's `id`
- `<agentDir>/AGENT.md` — `# <name>\n\n<description>\n`

### PUT `/api/agent-configs/:id/yaml?scope=&projectId=`

```json
// Request
{ "yaml": "name: Coder\nmodel:\n  provider: aws-bedrock-claude-invoke\n...", "scope": "workspace", "projectId": "/abs/ws" }

// 200 OK — returns re-parsed metadata
{ "agent": { "id": "coder", "name": "Coder", "description": "...", "model": "...", "path": "...", "scope": "workspace" } }

// 400 invalid YAML
{ "error": "Invalid YAML: <parser message>" }

// 400 scope=workspace without projectId
{ "error": "projectId required for workspace agents" }

// 400 scope other than global / workspace
{ "error": "Invalid scope" }

// 404
{ "error": "Agent not found" }
```

### POST `/api/skills`

Source: [packages/server/src/routes/skills.ts](../../../packages/server/src/routes/skills.ts)

```json
// Request
{
  "name": "Code Review",
  "description": "Review code for correctness and style",
  "scope": "workspace",
  "projectId": "/abs/ws"
}

// 201
{
  "skill": {
    "id": "code-review",
    "name": "Code Review",
    "description": "Review code for correctness and style",
    "path": "/abs/ws/.halo/skills/code-review/SKILL.md",
    "scope": "workspace"
  }
}

// 409 already exists
{ "error": "Skill already exists" }
```

Also adds the skill's entry to the scope's `settings.yaml`.

### GET `/api/sessions/logs?projectId=<abs>&rootOnly=0|1&includeArchived=0|1&cursor=<ms>&limit=<n>`

Source: [packages/server/src/routes/sessions.ts](../../../packages/server/src/routes/sessions.ts)

Keyset-paginated over `updatedAt` (descending). `limit` defaults to 50 (max 500); the
response's `nextCursor` (epoch ms of the last row's `updatedAt`, or `null` on
the last page) is passed back as `cursor` to fetch the next page.

Two shapes, selected by `rootOnly`:

- **Default (`rootOnly` omitted)** — returns each top-level row (`parent_id IS
  NULL`) *plus all of its descendants*, flattened. The admin **Sessions
  sidebar** consumes this and rebuilds the tree from `parentSessionId` in one
  shot, no per-expand round-trips. `limit` bounds the top-level rows; their
  descendants are appended on top.
- **`rootOnly=1`** — returns root sessions only, no descendants. The chat
  panel's **vertical session tabs** use this for a flat "recent sessions" list. `limit`
  bounds the roots directly, so the page count is exact.

```json
// 200 — rootOnly=1: roots only. Default shape is the same rows + descendants.
{
  "sessions": [
    {
      "id": "sid_abc",
      "agentId": "default",
      "agentName": "Default",
      "title": "First user message...",
      "createdAt": 1777536000000,
      "updatedAt": 1777536300000,
      "exchangeCount": 12,
      "contextTokens": 5975,
      "totalOutputTokens": 6058,
      "stoppedAt": null,
      "archivedAt": null,
      "goalSessionId": null,
      "status": "idle"
    }
  ],
  "nextCursor": 1779890684254
}
```

Archived sessions are excluded by default; pass `?includeArchived=1` to include them.

`status` is `'running' | 'idle' | 'stopped'`. A root counts as `running` while any of its sub-sessions runs. Returned since 1.5.3-alpha; the current admin no longer reads it. `parentSessionId` is present only on sub-sessions (omitted for roots). Timestamps are epoch ms.

Rows are served from the `agent_sessions` metadata columns (`title` / `exchange_count` / `context_tokens` / `total_output_tokens`) — their only home (for an internal-agent session, the global internal-sessions row); no session file is opened. A row whose `exchangeCount` is `null` is from before 2.0: the route probes that session's UI log once, which migrates a 1.x session and back-fills the row from its header, then reads the row again (still `null` when the session has no files). `exchangeCount` counts **main user turns over the session's lifetime** (kept + archived), so unlike `messageCount` it doesn't shrink when archiving moves history out.

### GET `/api/sessions/logs/:id?projectId=<abs>`

The session's `agent_sessions` row (metadata) plus its **active** UI log and model history. Older exchanges that archiving moved out are fetched per-segment via [the archive endpoint](#get-apisessionslogsidarchivenprojectidabs). `messages` leaves out the log's `tool_call` / `tool_result` rows — the same rows as the WS subscribe / reattach snapshot (`adminSnapshotRows`, see [ws.md](../design/ws.md)); each tool call and its output ride on the assistant row's `contentBlocks`. If the UI log is empty and only raw history exists (sub-agent sessions from SessionManager), `convertRawMessages()` transforms it into the display `messages` array on the fly (user / assistant rows only, so nothing to filter). `projectId` is required: the row names the session's directory (404 without it, or with no row / no UI log). Opening a 1.x session here migrates it; the response then carries the back-filled row.

```json
// 200
{
  "id": "sid_abc",
  "agentId": "default",
  "agentName": "Default",
  "title": "...",
  "source": "explorer",              // "delegated" for a sub-session
  "parentSessionId": "sid_root",     // sub-sessions only
  "createdAt": "...", "updatedAt": "...",
  "messageCount": 12,
  "exchangeCount": 30,
  "contextTokens": 5975,
  "totalOutputTokens": 6058,
  "archiveCount": 2,
  "messages": [ /* SessionMessage[] without tool_call / tool_result rows — see design/storage.md */ ],
  "rawMessages": [ /* model history */ ],
  "output": "...",                   // when set
  "lastActivityAt": "..."            // when set
}
```

`messageCount` is the active UI log's full length, `tool_call` / `tool_result` rows included — so it can exceed `messages.length` (shrinks on archive); `exchangeCount` is the row's lifetime count, as in the list endpoint. `archiveCount` = committed segments on disk. The 1.x `version` field is gone.

### GET `/api/sessions/logs/:id/archive/:n?projectId=<abs>`

Source: `packages/server/src/routes/session-archive.ts`

One archived UI-log segment, gunzipped server-side, with the `tool_call` / `tool_result` rows left out (`adminSnapshotRows`, as in the session log above). Works for root and sub-sessions alike: a sub-session's segment is addressed by its full id, URL-encoded (`r1>c1` → `r1%3Ec1`). `n` counts up from 1; the client gets its anchor from `archiveCount` on the `state:snapshot` of subscribe/reattach ([ws.md](../design/ws.md)) and walks **down** from it. Segments are immutable once committed, so a client caches what it pulled and never re-requests. Admin-cookie gated (not in `PUBLIC_PATHS`).

```json
// 200
{ "messages": [ /* SessionMessage[] without tool rows — oldest-first within the segment */ ] }
```

Failure modes, in the order checked:

| Status | Body | When |
|---|---|---|
| 500 | `session manager not initialized` | server not fully booted |
| 400 | `projectId required` | missing query param |
| 400 | `Invalid session id` | `id` fails `isSafeIdSegment` (path-traversal guard) |
| 400 | `Invalid segment number` | `n` not a positive integer |
| 404 | `Session not found` | no such session in this workspace |
| 404 | `Segment not found` | segment `n` isn't committed (crash leftover / nonexistent), or the file can't be read |

The commit check is the point, not a formality: the archive is committed by the active log's rewrite, so a segment whose first id is still the active log's first row exists only because a crash interrupted the two-step write and must never be served. See [design/session.md](../design/session.md#ui-log-archiving).

### GET `/api/settings/schema?projectId=<abs>`

Resolves declared schema (from `models/<id>.yaml` `secrets:`, `skills/<id>/config.yaml`, and global `agents/<id>/agent-config.yaml`) against current settings, returning per-field source/state and a list of orphan keys. Drives the Settings page.

```json
// 200
{
  "scope": "global",                              // or "workspace" when projectId set
  "sections": [
    {
      "namespaceId": "aws-bedrock-claude-invoke", // 'general' | provider id | skill id | agent id
      "source": "provider",                        // 'general' | 'provider' | 'skill' | 'agent'
      "displayName": "AWS Bedrock Claude (Invoke API)",
      "displayName_zh": "AWS Bedrock Claude（Invoke API）",
      "description": "...",
      "description_zh": "...",
      "fields": [
        {
          "key": "access_key_id",
          "kind": "secret",                        // 'param' | 'secret'
          "description": "...",
          "description_zh": "...",
          "default": "...",                        // schema-default placeholder; omitted when the schema declares none
          "placeholder": "...",                    // general.* only: example for an empty input, never a fallback value (e.g. outbound_proxy.url)
          "secret": true,                          // UI masks input + value
          "globalOnly": false,                     // general.* only: workspace overrides ignored, workspace writes 400
          "restartRequired": false,                // general.* only: read once at boot — UI shows a restart notice after saving
          "advanced": false,                       // general.* only: rendered in the collapsed "Advanced" area (all but language / theme)
          "value": "AK****ST",                     // already masked when secret:true; null = unset
          "hasValue": true,                        // any layer has a non-empty value
          "source": "global",                      // 'workspace' | 'global' | 'unset'
          "inheritedFromGlobal": false,            // true when scope=workspace + value came from global
          "envMissing": []                         // names of <<X>> placeholders whose env var is unset or reserved for Halo credentials; names only, never values
        }
      ]
    }
  ],
  "orphans": [
    { "namespaceId": "tavily-old", "kind": "param", "key": "api_key" }
  ]
}
```

`<<ENV_NAME>>` references in stored values are returned **as literals** (the browser never sees the resolved env var). Secret values are masked (`AK****ST`); env-var refs pass through unmasked since they're not real secrets. `envMissing` lists referenced variables that are unset or [reserved for Halo's internal credentials](../guide/secrets-and-credentials.md#missing-env-var), even if a reserved variable is set. It is empty when every reference is set and eligible, or there is no placeholder; the Settings page shows a warning for unresolved references.

### PATCH `/api/settings`

```json
// Request — dotted-path key, single value (no `.value` suffix; values are flat now)
{
  "scope": "workspace",                  // 'global' | 'workspace'
  "projectId": "/abs/ws",                // required when scope=workspace
  "key": "tavily-web-search.params.api_key",
  "value": "<<TAVILY_API_KEY>>"
}

// 200
{ "ok": true }
```

PUT replaces the full scope; PUT / PATCH / DELETE with `scope: "workspace"` reject a `globalOnly` key with 400 (`<key> is global-only and cannot be set per workspace`) and an unresolvable `projectId` with 404 `Project not found`. PUT / PATCH also 400 a value outside a field's `min` / `max`, and a `general.outbound_proxy.url` that isn't `http(s)://` or carries `user:pass@` (`general.outbound_proxy.url: credentials are not allowed in the URL — put them in Token (general.outbound_proxy.token)`; the message never echoes the URL), file untouched. DELETE takes `{scope, projectId, key}` and removes the key. PUT / PATCH / DELETE fire the server's `onSettingsChange` listeners (e.g. the sandbox hidden-paths reload); a DELETE of an already-absent key is a no-op — `{ ok: true }`, no file write, no notify. The Settings page uses DELETE for both Reset (current scope removed → falls back to lower scope / unset) and orphan Remove.

### POST `/api/wechat/login/start`

Source: [packages/server/src/routes/wechat.ts](../../../packages/server/src/routes/wechat.ts)

```json
// Request
{ "sessionKey": "optional-resume-key", "force": false }

// 200
{ "qrcodeUrl": "https://...", "message": "...", "sessionKey": "abc123" }
```

### POST `/api/wechat/login/wait`

```json
// Request
{
  "sessionKey": "abc123",
  "workspacePath": "/abs/path",     // required, must be absolute
  "label": "My Bot",                // optional
  "accessLevel": "readonly",        // "full" | "workspace" | "readonly", default readonly
  "language": "en",                 // "en" | "zh", default "en" — controls system message language
  "timeoutMs": 120000               // optional, how long to wait for scan
}

// 200 waiting for scan (retry polling)
{ "connected": false, "message": "..." }

// 200 connected — account inserted (or updated if it already exists) + long-poll started
{ "connected": true, "accountId": "abc-im-bot", "message": "..." }

// 400 bad input (sessionKey / workspacePath missing, relative path, bad accessLevel;
// after a successful scan also "workspace path not found")
{ "error": "workspacePath required" }
```

---

## WebSocket message envelopes

Full WS protocol in [design/ws.md](../design/ws.md). The four high-traffic client messages:

### `chat` (C→S)

```json
{
  "type": "chat",
  "sessionId": "sid_abc",
  "projectId": "/abs/ws",
  "message": "hello",
  "agentId": "default",                                    // optional override
  "clientMsgId": "abc123",                                 // optional — ack/resend dedup id
  "accessLevel": "workspace",                              // optional — "full" | "workspace" | "readonly", idle session only
  "images": [ { "data": "<base64>", "mimeType": "image/png" } ]  // optional
}
```

Server behaviour (`handleChat` in `ws/handler.ts`; `sessionId`, `projectId` and `message` are all required, else an `error` frame):
- Creates / reuses a session with the specified agent
- Persists pasted images to `<ws>/.halo/assets/web/inbound/web/<date>/`
- If the model does not support image input (`capabilities.image: false`), images are filtered out and a text notice is appended instead of sending to the API
- Queues if busy/compacting (a `chat:queued` frame is sent only for the compacting case); otherwise runs the agent turn. `accessLevel` applies only on the idle path and is forced to `full` when the host has no OS sandbox
- When `clientMsgId` is present, replies `{ "type": "chat:ack", "clientMsgId" }` once the message is appended to the session log; resends with an already-acked id are re-acked without re-appending (dedup — see [design/ws.md](../design/ws.md#chat-delivery-ack--resend--dedup))
- Streams events back via `chat:stream`, `agent:tool_call`, `chat:usage`, etc. (table below)

### `subscribe` (C→S)

Add a session to this connection's subscription set. One connection carries every open admin chat tab, so subscribing a session leaves the others subscribed. The admin sends it when a tab is first shown, on reconnect (the tab on screen only) and on workspace switch.

```json
{
  "type": "subscribe",
  "sessionId": "sid_abc",
  "projectId": "/abs/ws"
}
```

Idempotent per connection: re-subscribing an id already in the set registers nothing and only re-sends its `state:snapshot` — safe to repeat. Without `sessionId` it only pins the workspace (file watcher) and returns a seed snapshot. A `projectId` different from the connection's current workspace drops every existing subscription first. The client must also re-send it on receiving `listener:released` (see below).

### `unsubscribe` (C→S)

Remove a session from this connection's set: its UI state is flushed and its listener released. A running agent keeps running. No reply frame.

```json
{ "type": "unsubscribe", "sessionId": "sid_abc" }
```

The admin doesn't send it today (a chat tab only goes away when its session is deleted); it exists for other WS clients.

### `listener:released` (S→C)

The server reclaimed this connection's event listeners — sent when the connection was silent for >3 min (no inbound frames; e.g. a frozen tab whose network stack still answers protocol pings) or found CLOSED with a listener attached. The socket stays open; only the event streams are detached. One frame per released session.

```json
{ "type": "listener:released", "sessionId": "sid_abc" }
```

On receipt the client re-sends `subscribe` for each session it still wants to receive. This frame is the only recovery signal a frozen-and-resumed tab gets, because the server's `__pong__` replies keep the client's own staleness detection from ever firing. The admin resubscribes only the chat tab on screen; a background tab just drops its store and loads again when opened. Any WS consumer must send `__ping__` periodically (any inbound frame counts) or it will be reclaimed. See [design/ws.md](../design/ws.md#abandoned-listener-reclaim-and-the-__ping__-contract).

`session:clear` (C→S) and its `session:cleared` reply were removed in 1.5.3-alpha. The admin starts a new session by opening a draft tab client-side; the session is created by the draft's first `chat` / `command:*`.

### Addressing a session

`chat`, `chat:stop`, `chat:interrupt`, `command:*`, `session:delete` and `exchange:delete` name their target with `sessionId`. When the field is absent on `chat:stop` / `chat:interrupt` / `command:*` / `session:delete`, the server uses the connection's only subscription. If the connection has several subscriptions, such a frame has no target and is not acted on. `sessionId: null` (a draft tab's stop) is never acted on.

### `session:switched` (S→C)

```json
{ "type": "session:switched", "sessionId": "sid_goal", "fromSessionId": "sid_abc", "clientMsgId": "abc123" }
```

A command result with `switchTo`, or a goal-mode divert of a `chat`, moved the conversation to `sessionId`. The server has already added it to this connection's set. `fromSessionId` is the session the request came from; its tab stays open. `clientMsgId` is set only on a divert: the chat landed in the target session, so the source tab drops its optimistic copy.

### `session:delete` (C→S)

Delete a session through `SessionManager.deleteSession` (stops in-flight runs, deletes the SQLite rows of the whole tree, drops in-memory state), then release this connection's subscription for it. Replies `session:deleted {sessionId}`.

```json
{ "type": "session:delete", "sessionId": "sid_abc", "projectId": "/abs/ws" }
```

It does not remove session files. The full delete (rows + JSON + archive segments, cascading to descendants) is the REST route `DELETE /api/sessions/logs/:id`. Since 1.5.3-alpha the admin calls that route **first** and sends this WS message afterwards. In the old order the WS delete removed the descendant rows first, so the REST pass found no sub-sessions and left their files on disk.

### Server-sent events (S→C, selected)

| Type | Fields | Purpose |
|---|---|---|
| `chat:stream` | `text`, `agentName`, `turnId` | Text chunk from the root agent (a sub-agent's text isn't sent on this wire — see [design/ws.md](../design/ws.md#agent-event--ws-message-mapping)) |
| `chat:thinking` | `text`, `agentName`, `turnId` | Thinking chunk (root only, as above) |
| `agent:tool_call` | `tool`, `toolUseId`, `input`, `agentName`, `turnId`, `taskId?` | Tool invocation card |
| `agent:tool_result` | `result`, `toolUseId`, `agentName`, `durationMs`, `taskId?` | Tool result |
| `chat:usage` | `contextTokens`, `outputTokens`, `usage`, `modelId`, `turnId` | Token accounting per model call (root only) |
| `chat:complete` | `batchBoundary?` | Turn finished |
| `error` | `error`, `sessionId?` | Error message |
| `chat:queued` | `reason: 'compact'`, `message`, `sessionId` | Message queued behind a compact |
| `chat:ack` | `clientMsgId` | Chat appended to the session log (or re-acked on resend) |
| `listener:released` | `sessionId` | Event listener reclaimed — re-send `subscribe` (see above) |
| `exchange:deleted` | `sessionId`, `deletedIds`, `userOrdinal`, `userRows` | An `exchange:delete` this connection sent landed: ids of every soft-deleted row of the active log, the ordinal of the turn just deleted, and the log's user-turn count (without `taskId`) that ordinal runs over (the sender's own reply only — no full `state:snapshot` follows) |
| `skills:changed` | — | A skill was created / deleted / toggled, or a workspace skill folder changed on disk — re-fetch skill lists and `/api/commands`. Workspace-scoped changes reach only that workspace's sockets (see [Skills](#skills)) |
| `nodes:changed` | `online: [{accountId, root \| null, shell, os, since}]` | A `halo-node` connected / disconnected — full snapshot of online machines (global broadcast; `root: null` = whole machine). See [Linked machines](#linked-machines-halo-node) |

Events with `taskId` set belong to sub-agent turns (nested sessions); events without are the root agent's. Session-scoped frames carry `sessionId` (the root session they belong to); the admin routes each one to the tab holding that session, and a frame without one goes to the tab on screen. Full list in [design/ws.md](../design/ws.md).

# Desktop Packaging (Electron / DMG)

## Short path

Read this block and the command for the requested target; the historical Gotchas and detailed steps below are on-demand reference, not required cover-to-cover reading.

1. Keep core/server/admin/cli/desktop versions aligned with the tag; template changes need a `TEMPLATE_VERSION` bump in `packages/server/src/init.ts`. A short CHANGELOG summary is enough.
2. Build the target's required upstream artifacts (core → server → admin), reusing valid results for unchanged inputs. Admin uses `pnpm --filter @turmind/halo-admin build`, never bare `next build`; check `packages/admin/out/monaco/vs/loader.js` before bundling. Don't repeat passed applicable tests.
3. Windows on Linux: `(cd packages/desktop && HALO_STAGE_FULL=1 CI=true pnpm dist:win)`. macOS dmg is the user's step unless requested; use the Mac command below when needed.
4. For a public release, npm publication and the GitHub release must also be done, with the Windows exe uploaded and visible in `gh release view v<ver> --json assets`. For packaging-only work, report the artifact path; don't silently expand into publication or deployment.

No default backups, rollback preparation/scripts/instructions, or extra release plans/checklists/report files. Server installation/restart uses the [short maintenance path](deploy.md#local-maintenance--default-short-path), including root npm `umask 022` and a service-user `halo --version` check.

How to build the desktop app. Two artifact formats are supported: **Windows x64**
(`Halo Setup <ver>.exe`, built on a Linux host) and **macOS arm64**
(`Halo-<ver>-arm64.dmg`, built on Apple Silicon) — see the target matrix
below. The desktop build is a thin Electron shell (`packages/desktop`) that
bundles a self-contained server runtime + a private `node` binary + the admin
static export, then spawns the server as a child process and points a
`BrowserWindow` at it.

See [design](../design/) for the server itself; this doc is only about the
packaging pipeline.

> `desktop-packaging.local.md` (gitignored, per-host), if present, carries
> machine-specific setup such as Linux wine/32-bit dependencies and artifact
> distribution. Consult the relevant target notes when needed; absence means
> none were recorded on this machine.

## Architecture

```
Halo.app
├── Electron main (packages/desktop/src/main.cjs)
│     • picks a free port, seeds ~/.halo, spawns the server, waits /api/health
│     • on quit: SIGTERM the server, SIGKILL fallback after 1.5s
└── resources/ (electron-builder extraResources)
      ├── server-runtime/   ← pnpm-deployed @turmind/halo-server tree (dist + node_modules + templates), node-linker=hoisted (flat, no .pnpm symlink farm)
      ├── admin-out/         ← Next.js static export
      └── node              ← private node v22 binary (server child runs on this, NOT Electron's node)
```

Why a private `node`: the server's native addons (`better-sqlite3`,
`node-pty`) are prebuilt for node 22. Electron's embedded node is a different
ABI, so the server must run on a real node 22 — hence we download and bundle
one.

## One-shot build

```bash
cd packages/halo   # repo root
# 0. VERSION GATE — confirm every package is on the release version BEFORE
#    building or tagging. The five packages must move in lockstep; a single
#    lagging one ships a mismatched build and a wrong `halo --version`.
for f in packages/{core,server,admin,cli,desktop}/package.json; do
  printf "%-32s " "$f:"; grep -m1 '"version"' "$f"
done   # all five must read the same x.y.z, and match the tag you're about to cut

# 1. build the upstream artifacts the stage script consumes, IN ORDER.
#    - core MUST build before server: server imports @turmind/halo-core
#      (e.g. GitManager in routes/git.ts). A stale/missing core/dist makes
#      server's tsc fail with "GitManager has no method X" / type errors.
#    - admin MUST use the full `pnpm build` (next build + copy-monaco.mjs),
#      NOT a bare `next build` — the latter skips Monaco and stage-runtime.mjs
#      now FATAL-aborts on the missing admin-out/monaco/vs/loader.js.
pnpm --filter @turmind/halo-core build
pnpm --filter @turmind/halo-server build
pnpm --filter @turmind/halo-admin build
# NOTE: acp-adapter is NOT listed here on purpose — build-bundle.mjs now
# builds every workspace:* dep (core / server / acp-adapter) itself before
# esbuild inlines them, so its dist can't go stale. This block only covers
# artifacts the stage script consumes directly (server dist, admin-out).

# 2. stage + package (arm64)
cd packages/desktop
CI=true pnpm dist:arm64
```

Output: `packages/desktop/dist/Halo-0.1.5-arm64.dmg` (~143 MB).

`pnpm dist:arm64` runs three steps (see `package.json` scripts):
`gen-icon` → `prepack-dmg` (`scripts/stage-runtime.mjs`) → `electron-builder
--mac --arm64`.

## Release target matrix (current policy)

Two supported targets: the release agent ships Windows by default; the user builds/uploads macOS separately unless explicitly delegated. Each uses its native-ish host:

| Target | Host we build on | Command | Notes |
|--------|------------------|---------|-------|
| **Windows x64** (`Halo Setup <ver>.exe`, nsis) | **Linux x86_64** | `HALO_STAGE_FULL=1 CI=true pnpm dist:win` | host arch == target arch (x64), so native fixups are low-risk. This is now the standard path — *not* cross-staged from mac. |
| **macOS arm64** (`Halo-<ver>-arm64.dmg`) | macOS (Apple Silicon) | `CI=true pnpm dist:arm64` | Apple Silicon only. |

**`pnpm dist:x64` (Intel mac) is retired — we no longer ship an Intel build.**
The `dist:x64` script still exists in `package.json` but is not part of any
release; don't cut one.

### Building the Windows exe on Linux (the standard path)

```bash
# from repo root — build upstream artifacts in order (see step 1 below), then:
cd packages/desktop
HALO_STAGE_FULL=1 CI=true pnpm dist:win
```

`HALO_STAGE_FULL=1` is **mandatory** here: a cross-stage must re-run the
per-target native fixups (`@parcel/watcher-win32-x64` swap, `better-sqlite3` win
prebuild), which the fast path skips. `wine` must be installed (electron-
builder runs the nsis maker through it).

Verified on the v0.1.9 build (Linux x86_64 host → win-x64):
- **No poisoned arm64 dmg to discard.** Unlike a mac host, a Linux `--win` run
  never triggers the yml's mac target — `dist/` contains only `Halo Setup
  <ver>.exe` + `.exe.blockmap` + `win-unpacked/`. The "discard the stray
  arm64 dmg" gotcha below is mac-host-only.
- **Native arch check** — every staged `.node` must be PE32+ x86-64, no ELF:
  `find dist/win-unpacked -path '*watcher-*' -name '*.node' | xargs file` and
  `file dist/win-unpacked/resources/node.exe` (should read `PE32+ ... x86-64`).
- **Two benign warnings**, both expected: `file source doesn't exist
  from=.../resources/node` (win bundles `node.exe`, not the Unix `node` — the
  yml lists both, electron-builder skips the absent one) and `signing is
  skipped` (no Windows code-sign cert). Neither fails the build.

> A `desktop-packaging.local.md` (gitignored, per-host) may carry extra
> machine-specific setup — consult the relevant target section when needed.

## Faster rebuilds

The staging pipeline is split so a code-only change doesn't redo the heavy
dependency work. Three levers, in order of how often they help:

1. **Auto-fast (automatic).** A full `pnpm dist:arm64` now fingerprints the
   dependency inputs (`packages/server/package.json`, `core/package.json`, the
   cli bundle's `dist-dev/package.json`, `pnpm-lock.yaml`, + target/node
   version) and records it in `resources/.stage-meta`. On the next run, if a
   prior full stage exists for the same target **and the fingerprint is
   unchanged**, staging auto-takes the fast path: it re-syncs only the compiled
   outputs (server `dist`, admin `out`, cli bundle) and reuses the existing
   `node_modules` + bundled `node`. Measured: full stage ~29 s → fast ~1.5 s.
   So after the first build, "I only changed TS" rebuilds skip the install
   entirely with no flag to remember.
   - Force a clean re-stage (e.g. you suspect a corrupt tree): `HALO_STAGE_FULL=1 pnpm dist:arm64`.
   - Any dependency edit changes the fingerprint → next build does a real stage automatically.

2. **Explicit fast (`--fast`).** `pnpm dist:arm64:fast` / `prepack-dmg:fast`
   force the fast path and hard-fail if no prior full stage exists. Same effect
   as auto-fast but explicit; auto-fast makes this rarely necessary.

3. **`npmRebuild: false`** (electron-builder.yml). The desktop package has no
   native deps of its own — `better-sqlite3` / `node-pty` / `@parcel/watcher`
   all live in the staged `server-runtime` / `cli-runtime` trees, fixed up for
   the target *by `stage-runtime.mjs`* (not by electron-builder). Skipping
   `@electron/rebuild` removes dead time every pack. Note the staging fixups are
   what actually make these correct per-target — see the cross-stage gotchas.

**What's left (the ~70 s floor):** electron-builder itself — asar packing, dmg
generation, and Gatekeeper scanning the ~350 MB of `extraResources`. Neither
fast-staging nor `npmRebuild:false` touches that; it runs on every build.
`cli-runtime` used to duplicate most of `server-runtime`'s deps (it was
~137 MB); since the cli bundle inlines its pure-JS deps into `dist/` (see
[deploy.md](deploy.md)), its `node_modules` holds only the native / sync-required
externals (better-sqlite3, node-pty, @parcel/watcher, @xterm/*) — not re-measured for the desktop stage. The Feishu SDK sits in
server-runtime's `node_modules`; the cli bundle carries it as `dist/feishu-sdk.cjs`.

## Why `CI=true` is mandatory

`stage-runtime.mjs` runs `pnpm deploy --prod`, which under the hood does a
`pnpm install`. In a non-TTY shell (which is how these builds run) pnpm aborts
with `[ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY]` unless `CI=true` is set.

**Side effect (now auto-handled)**: `pnpm deploy --prod` prunes the *root
workspace*'s `node_modules` to prod-only as a side effect — the devDep symlinks
(`typescript`, `electron-builder`, `sharp`, `png-to-ico`) vanish, which used to
break the next `gen-icon` / `tsc` / build with `command not found` /
`ERR_MODULE_NOT_FOUND`. `stage-runtime.mjs` now runs `pnpm install` right after
the deploy to restore the full workspace, so this no longer bites. If you ever
hit a half-pruned tree manually, recover with (the lockfile-based deploy used
after 2.5.6 wasn't seen pruning anything; the restore step stays as a guard):

```bash
CI=true pnpm install --config.verifyDepsBeforeRun=false
```

Still good practice: build server + admin **before** `pnpm dist:arm64`.

## Build steps in detail (`stage-runtime.mjs`)

0. **Stamp the build version** → write `<package.json version>-<short git sha>`
   (`-dirty` suffix if the tree has uncommitted changes; a clean build whose
   HEAD carries the `v<version>` tag writes the bare `<version>`) to
   `resources/halo-version`, on every path (full / fast / auto-fast — the sha
   changes per commit even when deps don't). Shipped via `extraResources`;
   `main.cjs` reads it and passes it as `HALO_VERSION` to the spawned server, so
   `GET /api/health` reports it and the admin settings sidebar shows `Halo
   v<version>`. Without it the server falls back to `'dev'`. Same scheme as
   the CLI bundle (`halo --version`: `<version>-<sha>` off-tag, bare for an npm
   release), so a release exe and the npm package report the same version. Dev (`electron .`) computes it live from git instead.
1. **`pnpm deploy --prod --config.node-linker=hoisted
   --config.inject-workspace-packages=true`** → flattens
   `@turmind/halo-server` (+ the `@turmind/halo-core` workspace dep) into
   `resources/server-runtime/node_modules` as a flat, real-directory tree (no
   `.pnpm` symlink farm), so the app is self-contained. `hoisted` on **every**
   target — see the dangling-self-symlink gotcha for why macOS can't use the
   default isolated layout. Versions come from `pnpm-lock.yaml`; see the
   lockfile gotcha for why not `--legacy`. The deploy rewrites `package.json`
   (exact versions, a `file://` path on the build host), so the source manifest
   is copied back and pnpm's own metadata files are deleted.
   `cli-runtime` is staged before this: the esbuild bundle plus a `pnpm install
   --frozen-lockfile` of its five externals, from a lockfile generated out of
   the repo's (importer `packages/server` holds their pinned versions).
2. **Copy `templates/`** — `pnpm deploy` doesn't pick these up; copied
   explicitly. This is what carries the built-in skills (incl. `send-file`),
   agents, prompts, models into the dmg.
3. **Native fixup** — re-fetch `better-sqlite3` prebuilds via `prebuild-install
   --target=$NODE_VERSION_BARE` **unconditionally** (pins the ABI to the bundled
   node regardless of the build host's node — see the ABI gotcha below);
   `@parcel/watcher`'s per-platform binary is swapped only when cross-staging.
4. **Trim bloat** — drop non-target `node-pty` prebuilds, `better-sqlite3`'s
   C source, and the server's `src/`/`tests/`. Then `pruneImageSnapshots()`
   (jimp test PNGs, MAX_PATH gotcha below) and `pruneShipBloat()`, both
   runtimes: `*.{js,cjs,mjs,ts,css}.map` + `*.d.{ts,cts,mts}` inside
   `node_modules` (the server's own `dist/*.map` stay), every
   `node_modules/@types`, node-pty's `*.pdb` and its non-target
   `third_party/conpty/<ver>/<arch>` copies (only its post-install script reads
   them; the runtime loads `prebuilds/<plat>/conpty/`), server `test/` +
   `vitest.config.ts`, and every drizzle-orm top-level dir not reachable by
   static import from the `drizzle-orm*` specifiers `server-runtime/dist`
   imports (computed, not a keep-list: `sql/sql.js` already pulls in
   `pg-core`; a reachable file that's gone fails the stage). Both prunes are
   idempotent and run on the fast path too, since fast reuses `node_modules`
   the deps fingerprint doesn't re-check.
5. **Copy `admin-out/`** — the Next.js static export. Windows only: then
   delete `cli-runtime/admin-out` (`pruneCliAdminOut`, also after the fast
   path's resync). The desktop server gets `HALO_FRONTEND_DIR=resources/admin-out`
   from `main.cjs`, and `halo.cmd` sets the same for a terminal `halo server
   start`. macOS keeps the copy: its `/usr/local/bin/halo` launcher sets no
   `HALO_FRONTEND_DIR`. electron-builder also keeps only `locales/{en-US,zh-CN,zh-TW}.pak`
   (`win.electronLanguages`; Chromium falls back to en-US. Win-only because
   on mac the option filters `*.lproj`, which are named `en` / `zh_CN`).
   2.3.3 → this trim on the Windows build: exe 190.9 → 161.7 MB, unpacked
   699.6 → 544.1 MB, 18,828 → 9,090 files, longest relative path 185 → 181.
6. **Download + stage node** — fetch `node-$NODE_VERSION-<platform>-<arch>` from
   the npmmirror mirror (`$HALO_NODE_MIRROR` overrides; same path layout as
   nodejs.org), extract the `node` binary into `resources/`.
7. **codesign (ad-hoc)** — `codesign --force --sign -` on the node binary for
   Gatekeeper. **We deliberately do NOT `strip`** — see gotcha below.
8. **Lockfile check** — `assertDepsLocked()` walks both `node_modules`, nested
   copies and the swapped-in target binaries included, and fails the stage with
   the name, version and path of every package (except `@turmind/*`) that
   `pnpm-lock.yaml` doesn't have. Runs on full and fast paths.
9. **Native-addon smoke test** — load the staged better-sqlite3 with the
   bundled node binary; abort the build if it can't `dlopen` (runs on full and fast paths, skipped when cross-staging). See the
   ABI gotcha below.

## Gotchas (learned the hard way)

- **Both runtimes must install from `pnpm-lock.yaml` — `pnpm deploy --legacy`
  with `node-linker=hoisted` doesn't.** pnpm 11's legacy deploy sets
  `useLockfile: nodeLinker !== "hoisted"`, so it silently re-resolved every
  range against the registry, and the cli's `npm install --no-package-lock` did
  the same. Through 2.5.6 the app shipped whatever versions the registry or
  mirror offered that day: a 2.5.6 stage had 47 of 282 server packages and 5 of
  47 cli packages outside the lockfile. `inject-workspace-packages=true` selects
  the lockfile-based deploy. Keep it on the command line: in
  `pnpm-workspace.yaml` it would change how the dev workspace links its packages.
  - `HALO_STAGE_FULL=1` is needed once in a checkout last staged by the older
    script: the deps fingerprint doesn't cover the script, so auto-fast reuses
    the old tree and the lockfile check stops it.
  - To stage against another registry, set `pnpm_config_registry` and
    `npm_config_registry`, and call `node scripts/stage-runtime.mjs …`
    directly: `pnpm run` drops `npm_config_registry`, so `npm pack` and `npx`
    would still use the default one.
  - Files in a staged `node_modules` are hard links into the pnpm store and every
    other checkout on the machine. Never edit one in place; replace it.

- **Each runtime's `node_modules` is its own `extraResources` entry — don't
  fold them back.** Since electron-builder 26, the copy filter
  (`app-builder-lib` `util/filter.ts`, `relative === "node_modules"`) drops a
  `node_modules` directly under any entry's `from` root, and no pattern
  re-includes it. With only `from: resources/server-runtime`, the build still
  succeeds, but `server-runtime/` and `cli-runtime/` ship without dependencies
  (win-unpacked went from ~9.3k files to 1.6k) and the app dies on first
  launch. Hence the separate `resources/{server,cli}-runtime/node_modules`
  entries in `electron-builder.yml`. Verify after any electron-builder bump:
  `ls dist/win-unpacked/resources/server-runtime/node_modules | wc -l` should
  match `resources/server-runtime/node_modules`.

- **`pnpm deploy` (default isolated linker) leaves a dangling self-symlink that
  escapes the .app — use `node-linker=hoisted` on EVERY target.** The default
  isolated layout creates `server-runtime/node_modules/.pnpm/node_modules/@turmind/halo-server
  -> ../../../../../../../server`, a relative climb whose depth only resolves
  *inside the monorepo* (back to `packages/server`). Once copied into
  `Halo.app/Contents/Resources/`, the same relative path points outside the
  bundle (`Halo.app/server`) and dangles. Symptom: a colleague who installs the
  dmg hits `No such file: /Applications/Halo.app/Contents/Resources/server-runtime/node_modules/.pnpm/node_modules/@turmind/halo-server`
  — even though the build machine runs fine, because there the symlink target
  *does* exist. The build also carried ~1100 symlinks (the whole `.pnpm` farm),
  slowing Gatekeeper's first-launch scan. Windows already used `hoisted` (mac-
  created Unix symlinks don't survive the copy into the .exe); we now use it on
  **all** targets — a flat, real-directory `node_modules` has neither the
  escaping self-symlink nor the farm. Verify: `find Halo.app -type l | wc -l`
  should be ~36 (Electron framework links only), and
  `find Halo.app -path '*@turmind/halo-server'` should be empty.
  *Note this is separate from the "is damaged" Gatekeeper prompt — that's the
  ad-hoc signature + download quarantine (`identity: null` in the yml), fixed
  per-machine with `sudo xattr -dr com.apple.quarantine /Applications/Halo.app`,
  or properly with a Developer ID signature + notarization.*

- **Never `strip` the bundled node binary.** Recent macOS `strip` (Xcode 26
  toolchain) trims the *dynamic* symbol table, not just debug symbols. The
  result: `dlopen()` of native addons (`better-sqlite3`, `node-pty`) crashes
  with SIGSEGV (server exits `code=null` / 139) before any JS runs. The dmg
  looks fine but won't boot. Keep the full ~114 MB binary; the ~30 MB saved
  isn't worth a dead app. (`stage-runtime.mjs` has the strip step removed.)

- **better-sqlite3's ABI must match the BUNDLED node (`NODE_VERSION` in
  `stage-runtime.mjs`, currently v22.23.5 / ABI 127), not
  the build host's node.** `pnpm deploy` hard-links whatever
  `.node` the build host's *active* node produced. If a homebrew/nvm node 23
  (ABI 131) shadows the pinned 22 on the build machine, the staged
  `better_sqlite3.node` is ABI 131 — but the app runs it on the bundled node 22,
  so it dies at launch with `NODE_MODULE_VERSION 131 ... requires 127`
  (`ERR_DLOPEN_FAILED`, server `code=1`). The dmg packages fine and runs on the
  builder's own machine (whose node happens to match), so it ships broken to
  everyone else. Three guards now prevent this, all in `stage-runtime.mjs`:
  1. `fetchTargetArchNatives()` runs `prebuild-install
     --target=$NODE_VERSION_BARE` for better-sqlite3 **unconditionally** (not
     just when cross-staging), so the ABI is always re-pinned to the bundled
     node regardless of the host node.
  2. An early gate aborts if the build host's node major ≠ the bundled major
     (`nvm use 22` then rebuild; override with `HALO_SKIP_NODE_CHECK=1`).
  3. `smokeTestNativeAddons()` loads the staged better-sqlite3 with the bundled
     node binary at the end of every stage (full AND fast) and aborts the build
     if it can't `dlopen` — the final backstop no matter how a bad ABI crept in
     (wrong host node, a fast path reusing a stale tree, a future native dep).
  Verify a built dmg manually: `"<app>/Contents/Resources/node" -e
  "new (require('<app>/Contents/Resources/server-runtime/node_modules/better-sqlite3'))(':memory:')"`
  should exit 0.
  **Bumping the bundled node = editing `NODE_VERSION` only.** Every effective
  use (both `prebuild-install --target=` call sites, the host-major gate, the
  download URL, the log lines) derives from it via `NODE_VERSION_BARE =
  NODE_VERSION.slice(1)`. The version used to be re-typed as a literal
  `22.11.0` in the `--target` args, so a bump silently left the ABI pinned to
  the old node.

- **Desktop port is sequential from 9527 (NOT random), and that's load-bearing
  for persistence.** `main.cjs` `findFreePort()` tries 9527 first, then scans
  upward for the first free one, and passes it to the server child. It used to
  use `listen(0)` (an OS-random ephemeral port) — but the window loads
  `http://127.0.0.1:PORT`, and **localStorage is partitioned by origin**, so a
  changing port gave a brand-new origin every launch and silently wiped *all*
  persisted state (last folder, open session, expanded tree, editor tabs). A
  stable preferred port keeps the origin stable so localStorage survives
  restarts, while still stepping aside if 9527 is genuinely taken. (The
  user-facing `HALO_PORT` still only matters for CLI / web deployments — the
  server reads it from its own env.)

- **macOS GUI PATH is minimal — `spawn('halo')` can't find the launcher.**
  An app launched from Finder/Dock inherits launchd's bare PATH
  (`/usr/bin:/bin:/usr/sbin:/sbin`), which excludes `/usr/local/bin` where the
  "Install 'halo' Command" menu drops the launcher. The server child inherits
  this PATH, so the evo wrapper / cron runner's `spawn('halo', …)`
  (`resolveHaloCli()` returns bare `halo`) hit `spawn halo ENOENT` even
  though the launcher exists. `startServer()` in `main.cjs` therefore prepends
  the standard CLI dirs (`/usr/local/bin`, `/opt/homebrew/bin`, + sbin
  variants — the same set `tools/sandbox.js` assumes) to the child's
  `env.PATH`, **guarded by `process.platform === 'darwin'`** (Windows PATH uses
  `;` and these dirs don't exist there). Note this still requires the user to
  have run the menu action that installs `/usr/local/bin/halo`; a fresh
  install that never did has no `halo` on any PATH.

- **The installed `halo` launcher hard-codes paths inside the .app, so moving
  the app breaks it — the script probes at run time.** `/usr/local/bin/halo` is
  a tiny `sh` script (not a symlink: it must pair the bundled `node` with the
  `cli-runtime` entry, which one symlink can't express), so its inlined
  `Contents/Resources/...` paths go stale the moment the user drags the app
  Downloads → /Applications — the classic post-install move. `buildCliLauncher()`
  in `main.cjs` therefore emits a script that checks `-x $NODE` / `-f $CLI`
  first and, when stale, retries at the standard location
  (`/Applications/<AppName>.app/Contents/Resources/{node,cli-runtime/bin/halo.js}`,
  derived from the *current* bundle's basename). Still missing → print
  "re-run Install 'halo' Command from the app menu" and `exit 127`, instead of
  exec's cryptic "no such file or directory". Dev (`!app.isPackaged`) keeps the
  plain one-line exec — `nodeBin` there may be a bare PATH lookup and
  `resourcesPath` points into electron/dist, so there's no .app to heal against.

- **First-run detection parses `secrets/config.yaml` with a real yaml parser.**
  `configHasPassword()` used to regex `^\s*password:\s*\n\s*value:\s*"([^"]*)"`,
  which only matched a *double-quoted* value. `halo setup` / change-password
  write through the yaml Document API, which emits the scrypt hash unquoted (or
  escape-folded across lines) depending on the prior scalar style — so a real
  password regexed as "not set" and the desktop re-showed first-run setup on
  every launch. It now `require()`s the `yaml` package out of the staged
  server-runtime (always present — the desktop can't boot without it) and reads
  `server.password.value`; the regex survives only as a `catch` fallback,
  widened to accept unquoted scalars.

- **Server child lifecycle.** On `before-quit` the main process sends SIGTERM,
  then force-SIGKILLs after 1.5 s. This is the backstop for a wedged server
  whose main thread is stuck in a syscall and never delivers SIGTERM. Without
  it, a zombie server keeps holding the port / `server.lock`. (The file watcher
  is `@parcel/watcher` — VS Code's engine — using native recursive FSEvents/
  inotify with an ignore list; it replaced chokidar, whose recursive mode
  overflowed the macOS FSEvents queue on large repos and could deadlock on
  close. See `ws/file-watcher.ts`.)

- **Stale `server.lock`.** If a prior server was `kill -9`'d, its PID is left
  in `~/.halo/global/server.lock`. The server now probes whether that PID is
  alive on startup and self-heals (removes the lock + continues) instead of
  exiting 1. See `acquireSingleInstanceLock` in `packages/server/src/index.ts`.

- **Build admin with `pnpm --filter @turmind/halo-admin build`, NOT a bare
  `next build` — Monaco won't ship otherwise.** The editor self-hosts Monaco
  (no CDN at runtime): `scripts/copy-monaco.mjs` stages `monaco-editor/min/vs`
  into `admin/out/monaco/vs`, and the admin `build` script chains it
  (`next build && copy-monaco.mjs`). Both downstream consumers (cli
  `build-bundle.mjs`, desktop `stage-runtime.mjs`) copy `admin/out` wholesale,
  so a missing `out/monaco/` propagates into every artifact. Symptom: editor
  opening *any* file throws `Uncaught SyntaxError: Unexpected token '<'` at
  `loader.js` — the server returned the 404 HTML page because Monaco's loader
  isn't there. This is exactly how a monaco-less 0.1.7 shipped: packaging ran a
  bare `npx next build --no-lint` (skipping copy-monaco), and cli's backstop
  copy silently failed because it resolved `monaco-editor` from cli's
  node_modules (it's *admin's* devDependency). Now hard-gated: both
  `build-bundle.mjs` and `stage-runtime.mjs` `process.exit(1)` if
  `admin-out/monaco/vs/loader.js` is absent, and every doc's build command ends
  with `&& node scripts/copy-monaco.mjs`. If you must run `next build`
  directly, append the copy step yourself.

- **All five package versions must move in lockstep — check before building or
  tagging.** `core` / `server` / `admin` / `cli` / `desktop` each carry their own
  `version` in `package.json`, and nothing auto-syncs them. When cutting 0.1.9,
  `cli` + `desktop` were already bumped by hand but `server` sat at 0.1.8 and
  `core` / `admin` at 0.1.0 — a `git tag` then would have shipped a build whose
  `halo --version` (stamped from `package.json`) disagreed with the tag. The
  step-0 version gate in "One-shot build" (and `build-bundle.mjs` enforces it
  under `HALO_RELEASE=1`, exiting 1 when the five differ) loops over all five
  so a lagging one is caught before the tag is cut. (npm only publishes `cli`
  as `@turmind/halo`, but the others feed `halo --version` / the admin
  sidebar, so they still matter.)

- **Changing anything under `templates/` requires bumping `TEMPLATE_VERSION`
  (`packages/server/src/init.ts`) — otherwise the change never reaches existing
  installs.** Server startup (and `halo cli` / `halo tui` start) only re-runs
  `ensureHaloHome` (the template reseed) when the on-disk
  `~/.halo/global/.template-version` is *strictly less than* the compiled
  `TEMPLATE_VERSION` (`init.ts` `refreshTemplatesIfOutdated`). Equal → the
  whole reseed is skipped, so a template edit with no version bump is invisible
  to every machine that already has the prior version stamped. This bit the
  `team`-delegation rewrite: `default/AGENT.md` gained the "team whitelist"
  paragraph but `TEMPLATE_VERSION` stayed put, so upgraded users' `default`
  agent kept reading the old AGENT.md and didn't know what `team` was. It's an
  integer, not a hash — it must increase monotonically (a git sha would compare
  nonsensically and can decrease). Fresh `halo setup` always reseeds regardless,
  which is why it's easy to miss in dev. Rule: touch `templates/` → `+1` the
  version in the same commit. Since v1.1.9 `build-bundle.mjs` (run by every
  `pnpm bundle` / desktop `dist:*`) enforces it: templates differ from the
  previous release tag + number unchanged → exit 1 with the file list.

- **Crash diagnostics.** Server stdout/stderr is tee'd to
  `~/.halo/logs/desktop.log`; the last 30 lines also surface in the crash
  dialog. Check that file first when a packaged build won't start.

- **No synchronous `window.confirm` / `window.prompt`.** Electron's renderer
  can't block on a native dialog, so the preload (`packages/desktop/src/preload.cjs`)
  shims both: the sync `window.confirm` shows an overlay but always returns
  `false`, and `window.prompt` returns `null`. Admin code that needs the real
  answer **must** use the async helpers in `packages/admin/src/shared/utils.ts`
  — `confirmAction()` (→ `window.haloConfirm`) and `promptInput()` (→
  `window.haloPrompt`) — and `await` them. Calling `window.confirm()` directly
  silently no-ops in the desktop app (the symptom: clicking OK on a delete
  confirm does nothing, because `if (!confirm(...)) return` always returns). In
  a plain browser the helpers fall back to the native sync dialogs.

- **Links, navigation and the IPC bridges: the main window trusts only the
  local origin.** The main window runs `contextIsolation: false`, so its
  preload bridges (`window.haloReveal` / `haloCapture` / `haloNotify` / …) live
  in the page. All three rules below are pure functions in
  `packages/desktop/src/url-policy.cjs`, tested with
  `node --test packages/desktop/test/url-policy.test.cjs` (desktop has no
  vitest).
  - **Local** means `new URL(url).origin` is exactly `http://127.0.0.1:<PORT>`
    or `http://localhost:<PORT>`, with no userinfo. It is never a string
    prefix: `http://127.0.0.1:9527@other.host/` starts with the local prefix,
    but its host is `other.host`. `will-navigate` and `setWindowOpenHandler`
    keep local URLs (and `about:blank` popups, used by print) in-app.
  - **Everything else goes to the OS only for `http:` / `https:` / `mailto:`.**
    Other schemes (`file:`, `smb:`, `search-ms:`, `ms-*:`, app handlers) are
    dropped with a `refused to open externally` line in `desktop.log`. The
    same rule covers Chromium's own external-protocol launch (sub-frames,
    popups) through the session's `openExternal` permission. Every other
    permission is still granted, as Electron does by default. The app's own
    fixed deep links (macOS Settings panes) call `shell.openExternal` directly.
  - **Every `halo:*` IPC handler answers only a local top frame.** Handlers are
    registered through `handleLocal()`, which checks `e.senderFrame`. A refused
    call throws, and logs `ipc <channel> refused`. `halo:display-picked` and
    the `getDisplayMedia` picker apply the same check. `halo:set-password`
    answers only the setup window. A new bridge must use `handleLocal`, not a
    bare `ipcMain.handle`.

- **macOS notifications need a code-signed app (Electron 42+).** Electron moved
  to `UNNotification`, which shows nothing for an unsigned app; our dmg is
  ad-hoc (`identity: null`), so `Notification` emits `failed` (logged as
  `notification failed: …` in `desktop.log`) and only the Dock bounce remains.
  The fix is a Developer ID signature, not code.

- **Media capture for extensions (`media` capability, e.g. htrans) —
  ⚠ not yet verified on a real Mac.** Three pieces, all needed:
  - **Info.plist usage strings** (`electron-builder.yml` → `mac.extendInfo`):
    `NSCameraUsageDescription`, `NSMicrophoneUsageDescription`, and
    `NSAudioCaptureUsageDescription` (system-audio capture; required on macOS
    14.2+). Missing ones make macOS deny / kill the request silently.
  - **No feature switch for system audio** (Electron 39+): loopback capture is
    built in (CoreAudio Tap on macOS 14.2+, ScreenCaptureKit below). The old
    `MacLoopbackAudioForScreenShare` / `MacSckSystemAudioLoopbackOverride`
    switches were removed with the Electron 44 upgrade; the plist string above
    is what still matters.
  - **`getDisplayMedia()` picker**: Electron has no built-in one (the call just
    fails), so `session.setDisplayMediaRequestHandler` (mac / win only; Linux
    keeps Electron's default) lists `desktopCapturer` sources and asks the
    requesting window's preload to render a picker (IPC `halo:display-pick` /
    `halo:display-picked` / `halo:display-pick-cancel`; resolved against the
    top frame, since preload doesn't run in the extension iframe). One answer
    per request: cancel / 120 s timeout / page gone → `callback(null)` (the
    page's promise rejects) — never `callback({})`, which throws when video was
    requested. Audio = `'loopback'` only when requested AND supported (win, or
    macOS 13+).
  - **Unload confirm**: `will-prevent-unload` shows a native Leave / Stay box
    (zh / en by app locale); the admin only blocks the unload while a tab is
    busy (recording) or unsaved, so it doesn't fire on an ordinary close or a
    workspace switch.

- **Chat screenshot button (`window.haloCapture.screenshot` → IPC
  `halo:capture-screenshot`) — ⚠ not yet verified on a real Mac / Windows**
  (only the main-side handler was exercised, under Electron on Linux/Xvfb).
  mac / win only (`CAPTURE_SUPPORTED`; else `null`). Grabs the display the
  requesting window is on (`screen.getDisplayMatching(win.getBounds())`) via
  `desktopCapturer` `types: ['screen']` at `size × scaleFactor`, matched on
  `display_id` (single source → used as is); returns base64 JPEG 92, `{ error:
  'permission' }` on an empty thumbnail (macOS Screen Recording not granted),
  `null` after 3 mostly-black tries (`isMostlyBlack`, so a near-black desktop
  also fails). The crop UI lives in the admin, not the shell. An older shell
  without `screenshot` makes the admin fall back to `getDisplayMedia` (the
  picker above). Worth checking on real hardware: the permission path, Retina
  (`scaleFactor` > 1), multi-monitor.

- **Cross-staging needs a full restage — auto-fast skips the native fixup.**
  After editing `stage-runtime.mjs`, or any time you cross-stage a target whose
  `node_modules` differs from what's on disk, run with `HALO_STAGE_FULL=1`. The
  fast path only re-syncs compiled outputs and **reuses the existing
  `node_modules`**, so it never re-runs the per-target native fixups
  (`@parcel/watcher` swap, `better-sqlite3` prebuild-install).
  Symptom of forgetting: the win/x64 dmg still carries the host's arm64 binaries.

- **`@parcel/watcher` binary doesn't cross-stage via `npm install`.** Its
  per-platform binary package (`@parcel/watcher-win32-x64` etc.) declares
  `os`/`cpu`, so `npm install` on a mac host **silently skips it** — leaving
  only the host's `watcher-darwin-arm64` (dragged in by `pnpm deploy`), and the
  packaged app crashes with *"no prebuild or local build of @parcel/watcher
  found"*. `stage-runtime.mjs` `installParcelWatcherBinary()` fetches the right
  one with `npm pack` (no os/cpu gate) and extracts it into every `@parcel`
  scope it finds under `node_modules` (`findParcelScopesWithWatcher` walks for
  them — one under the flat `hoisted` layout, several if a tree is ever staged
  the default isolated way), removing the host's. Verify after
  a build: `find …/win-unpacked -path '*watcher-*' -name '*.node' | xargs file`
  should show only PE32 (win) / the target's Mach-O — no foreign arch.
  (`better-sqlite3` and `node-pty` don't hit this — they use `prebuild-install`
  and bundled multi-platform prebuilds respectively.)

- **Extension backends with native code bring their own binaries.** Since 2.3.0
  the server ships no sherpa-onnx (on-device STT moved into the voice-input /
  htrans [extension backends](../design/canvas-extensions.md#extension-backends)),
  so the stage has no per-platform swap for it. A backend runs under the bundled
  `node` / `node.exe` (`process.execPath` of the server child), which matters on
  Windows: the win `sherpa-onnx.node` delay-loads `node.exe` for its N-API
  imports and fails inside `Halo.exe` (Electron main / `ELECTRON_RUN_AS_NODE`) —
  never run a backend from the Electron process. The extension's per-platform
  zip (update.json `packages`, `win-x64` / `darwin-arm64` / `darwin-x64`)
  carries the matching addon; the macOS arm64 addon declares minimum OS 14.0.

- **`ENOTEMPTY` / `directory not empty` mid-stage or in electron-builder.** A
  prior stage's `resources/{cli,server}-runtime/node_modules` (or
  `dist/win-unpacked`) can fail to delete cleanly on macOS (open handles, deep
  nesting). Hard-clean before a full restage:
  `rm -rf resources/{cli-runtime,server-runtime,admin-out,node} dist/{win-unpacked,mac,mac-arm64}`
  then rebuild.

- **A `--x64` / `--win` pack also emits a stray `Halo-0.1.5-arm64.dmg` — it's
  poisoned, discard it.** electron-builder honours the yml's `arm64` mac target
  even when you pass `--x64`, so it re-packages the *current* (x64/win-staged)
  `resources/` as an arm64 dmg. That dmg's native binaries are the wrong arch.
  The real per-target artifacts are `Halo-0.1.5.dmg` (x64) and `Halo Setup
  0.1.5.exe` (win); only trust the arm64 dmg from an actual `dist:arm64` run.

- **npm packages can hide ~200-char relative paths that break every Windows
  upgrade (MAX_PATH) — jimp ships its jest snapshots.** `@jimp/*` publishes
  `src/__image_snapshots__/*.png` with ~150-char *file names*; staged under
  `resources/{server,cli}-runtime/node_modules/`, the longest INSTDIR-relative
  path hit 200 chars. Install works (`C:\Users\<u>\AppData\Local\Programs\Halo\`
  + 200 stays under 260), but **upgrade doesn't**: the old uninstaller's
  `atomicRMDir` renames every file into `%TEMP%\ns<x>.tmp\old-install\<relpath>`
  (a *longer* prefix, ≈253 + username), crosses MAX_PATH, aborts → non-zero exit
  → the installer shows the misleading "Halo cannot be closed. Please close it
  manually" prompt (`appCannotBeClosed` is its catch-all for *any* uninstaller
  failure — no process check involved, which is why it fires on a fresh boot)
  then "Failed to uninstall old application files". Users "fixed" it by deleting
  the install dir — that removes `uninstall.exe`, so the installer silently
  skips the uninstall step. Fixed in `stage-runtime.mjs pruneImageSnapshots()`
  (full + fast paths — fast reuses old trees the deps fingerprint doesn't
  re-check): drops all `@jimp/*/src/__image_snapshots__` from both runtimes.
  Rule of thumb: after adding any dependency, check the staged tree with
  `find resources/{server,cli}-runtime -type f | awk '{print length($0)}' |
  sort -rn | head -1` — keep the longest relative path well under ~200.
  Currently **149** (counted from `$INSTDIR`). Duplicate versions in the
  lockfile lengthen it: with three `@opentelemetry` 2.x versions, nested
  `resources` / `sdk-metrics` copies made it 181, then 193, where by the prefix
  above the uninstaller's rename crosses MAX_PATH for user names of about 14
  characters and up. The 0.x exporters pin exact 2.x versions, so bump both
  groups together (0.223.3 goes with 2.12.2) and check that
  `find resources/server-runtime -path '*node_modules/@opentelemetry/*/node_modules'`
  prints nothing.

- **The same "Halo cannot be closed" prompt, second cause: an orphaned bundled
  `node.exe` the installer can't see.** `installer.nsh customCheckAppRunning`
  runs `taskkill /im Halo.exe /T /F` and then kills any `node.exe` whose image
  lives under `$INSTDIR` — the second pass exists for orphans whose Halo.exe
  parent already died (crash, Task Manager, an interrupted `halo.cmd` child),
  which the tree walk can't reach. That pass used `Get-Process node | Where
  Path -like '$INSTDIR\*'` and **never matched anything**: the NSIS installer
  is a 32-bit process, so the `powershell` it spawns is the 32-bit SysWOW64
  one, and there `Get-Process` returns an empty `.Path` for 64-bit processes.
  The orphan kept its image lock on `resources\node.exe`, extraction failed
  five times, and the user got the Retry prompt with no Halo window left to
  close. Fixed by matching `Get-CimInstance Win32_Process` `.ExecutablePath`,
  which is readable from either bitness. Rule: **any PowerShell the installer
  runs is 32-bit** — never filter processes by `Get-Process .Path` /
  `.MainModule` there. The match itself was a second trap: `$INSTDIR` used to
  be spliced into a single-quoted PS literal with `-like`, so a `'` in the
  install path ended the string (parse error, nothing killed) and `[` / `]`
  read as wildcards (could match a sibling dir). The macro now puts `$INSTDIR`
  in env var `HALO_INSTDIR` (`System::Call
  'kernel32::SetEnvironmentVariable(…)'`, inherited by the `nsExec` child) and
  matches `ExecutablePath` with a literal, case-insensitive
  `.StartsWith($env:HALO_INSTDIR + '\')` — rule: never splice a path into the
  PS command line. A live `jupyter server` (ipynb kernels) could hold the
  install dir open too, since it inherited the server's cwd inside it; both
  jupyter spawns now pass `cwd: os.homedir()` (see
  [canvas-extensions.md](../design/canvas-extensions.md#notebook-kernels-jupyter-proxy)).
  To tell the two causes apart on a user's box, list
  what still runs from the install dir (64-bit PowerShell): `Get-CimInstance
  Win32_Process | ? ExecutablePath -like "$env:LOCALAPPDATA\Programs\Halo\*"`
  — non-empty = this cause (append `| % { Stop-Process -Id $_.ProcessId
  -Force }` as the workaround, then Retry); empty = look at the MAX_PATH entry
  above. The fix ships in the new installer, and its check runs before the old
  version's uninstaller, so upgrades from any older build benefit. Since 2.3.4
  the second pass (macro `haloKillInstDirProcesses`) kills **every** process
  whose image is under `$INSTDIR`, not just `node.exe` — node-pty's
  `OpenConsole.exe` orphans the same way — skipping only its own pid (the
  macro also runs inside the uninstaller, which electron-builder may launch in
  place from `$INSTDIR`).

- **Whatever the cause, a failed old uninstaller no longer strands the
  upgrade (installer.nsh `customUnInstallCheck` /
  `customUnInstallCheckCurrentUser`, since 2.3.4).** Stock electron-builder,
  after `uninstallOldVersion` gives up (5 tries, then the "Halo cannot be
  closed" Retry / Cancel box), shows "Failed to uninstall old application
  files" and **quits**: the user stays on the old version until they delete the
  install dir by hand. Defining those two hooks makes `handleUninstallResult`
  skip its own `IfErrors` / `$R0` check, so ours runs instead: on failure it
  kills again, `RMDir /r $INSTDIR` (only when `$INSTDIR\Halo.exe` exists) and
  continues, and extraction writes the new tree. Nothing user-owned lives in
  `$INSTDIR` (data: `~/.halo`, `%APPDATA%\Halo`). The Retry / Cancel box itself
  is inside `uninstallOldVersion`'s loop with no hook, so a lock held by
  something *outside* `$INSTDIR` (antivirus, indexer, an editor with a file
  open) still shows it once in an interactive install; Retry and Cancel both
  continue now, and `/S` takes Cancel silently. The hook is in the *new*
  installer, so it covers upgrades from every older version. Wine repro (2.3.2
  installed, a file in it held open with share mode 0 by a helper outside
  `$INSTDIR`): the 2.3.3 installer exits 1 on "Failed to uninstall old
  application files: 2"; the new one exits 0 with the new version's exact file
  set. Wine has no PowerShell, so the CIM kill pass is untested there (the
  `taskkill` pass and the fallback are).

## Verifying a build

```bash
# staged skills include send-file (and the other 6 built-ins)
ls packages/desktop/resources/server-runtime/templates/skills/

# compiled init carries the current template version + send-file
grep -o "TEMPLATE_VERSION = [0-9]*" packages/desktop/resources/server-runtime/dist/init.js

# build version stamp is clean (bare <version> on the release tag, else <version>-<sha>; never -dirty) — surfaces as
# "Halo v<version>" in the settings sidebar via GET /api/health
cat packages/desktop/dist/win-unpacked/resources/halo-version   # or resources/halo-version pre-pack

# both runtimes shipped their node_modules (counts match the staged trees)
ls packages/desktop/dist/win-unpacked/resources/{server,cli}-runtime/node_modules | wc -l

# the dmg exists
ls -lh packages/desktop/dist/*.dmg
```

Then mount the dmg, drag to /Applications, launch. First run shows the dark
setup window (password prompt); subsequent runs go straight to the workspace.
The splash, the setup window and the shell's own dialogs are in Chinese or English
by the system language; dialogs raised from the admin page follow its `<html lang>`.
On upgrade, the server reseeds `~/.halo/global/skills/` from the bundled
templates because `TEMPLATE_VERSION` bumped — that's how a newly-added built-in
skill like `send-file` reaches existing users without manual steps.

#!/usr/bin/env node
/**
 * Stage server runtime + admin static export into resources/, ready for
 * electron-builder to copy via `extraResources`.
 *
 *   resources/
 *   ├── server-runtime/
 *   │   ├── dist/                ← compiled server JS
 *   │   ├── templates/           ← agent / skill / prompt templates
 *   │   ├── package.json
 *   │   └── node_modules/        ← via pnpm deploy (incl. better-sqlite3, node-pty)
 *   └── admin-out/               ← Next.js static export
 *
 * We use `pnpm deploy` to flatten the server's workspace deps into a
 * portable node_modules, so the dmg is self-contained at runtime
 * (system node is still required — node binary itself is not bundled yet).
 *
 * Both runtimes install exactly what pnpm-lock.yaml pins, transitive deps
 * included; assertDepsLocked() fails the stage otherwise.
 */
import { execSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..')
const RES_DIR = path.join(DESKTOP_ROOT, 'resources')
const SERVER_RT = path.join(RES_DIR, 'server-runtime')
const CLI_RT = path.join(RES_DIR, 'cli-runtime')
const ADMIN_OUT_DST = path.join(RES_DIR, 'admin-out')
const NODE_BIN_DST = path.join(RES_DIR, 'node')
const DIST_DIR = path.join(DESKTOP_ROOT, 'dist')

const CLI_DIR = path.join(REPO_ROOT, 'packages', 'cli')
// build-bundle.mjs without HALO_RELEASE=1 stages into dist-dev/ (sha-suffixed
// version) — deliberately NOT dist-pub/, so desktop packaging can never
// overwrite the npm release bundle (see memory 2026-09-24-release-republish-footgun).
const CLI_PUB = path.join(CLI_DIR, 'dist-dev')

// Pin to the same node major the native modules (better-sqlite3, node-pty)
// were prebuilt against — see packages/server/package.json deps and the
// engines field in repo root.
const NODE_VERSION = 'v22.23.5'
// Bare version for prebuild-install --target etc. — keep every effective
// use of the version derived from NODE_VERSION so a bump can't miss one.
const NODE_VERSION_BARE = NODE_VERSION.slice(1)

// Early gate: the build host's node major must match the bundled node's. The
// staged native modules (better-sqlite3) come from `pnpm deploy` hard-linking
// whatever ABI the *active* node produced; a mismatched major (e.g. a homebrew
// node 23 shadowing the pinned 22) bakes in a wrong-ABI .node that crashes the
// packaged app at dlopen. The unconditional prebuild-install fixup corrects it,
// but failing fast here points at the real problem (`nvm use 22`) instead of
// silently doing extra work. Override with HALO_SKIP_NODE_CHECK=1 if you know
// what you're doing. Skipped when cross-staging only matters for ABI, not major.
const BUNDLED_NODE_MAJOR = NODE_VERSION.match(/^v?(\d+)/)[1]
const HOST_NODE_MAJOR = process.versions.node.split('.')[0]
if (HOST_NODE_MAJOR !== BUNDLED_NODE_MAJOR && process.env.HALO_SKIP_NODE_CHECK !== '1') {
  console.error(`[stage] FATAL: build host runs node v${process.versions.node} but the bundled runtime is node ${NODE_VERSION}.`)
  console.error(`[stage]   Native modules would be built for the wrong ABI. Switch to node ${BUNDLED_NODE_MAJOR}.x (e.g. \`nvm use ${BUNDLED_NODE_MAJOR}\`) and rebuild,`)
  console.error('[stage]   or set HALO_SKIP_NODE_CHECK=1 to override (the post-stage smoke test still gates the result).')
  process.exit(1)
}

// Target arch for the staged runtime. Defaults to host arch; pass
// `--arch=x64` (or set HALO_TARGET_ARCH=x64) to cross-stage for an
// Intel mac when building from Apple Silicon. We can't validate the
// resulting dmg on this host — only x64-on-x64 or rosetta proves it.
const TARGET_ARCH = (() => {
  const argFlag = process.argv.find((a) => a.startsWith('--arch='))
  if (argFlag) return argFlag.slice('--arch='.length)
  if (process.env.HALO_TARGET_ARCH) return process.env.HALO_TARGET_ARCH
  return process.arch === 'arm64' ? 'arm64' : 'x64'
})()
if (TARGET_ARCH !== 'arm64' && TARGET_ARCH !== 'x64') {
  console.error(`[stage] invalid arch ${TARGET_ARCH} (expected arm64 or x64)`)
  process.exit(1)
}

// Target platform — defaults to current OS. Pass `--platform=win32` (or
// HALO_TARGET_PLATFORM=win32) to stage a Windows build from a mac host.
const TARGET_PLATFORM = (() => {
  const argFlag = process.argv.find((a) => a.startsWith('--platform='))
  if (argFlag) return argFlag.slice('--platform='.length)
  if (process.env.HALO_TARGET_PLATFORM) return process.env.HALO_TARGET_PLATFORM
  return process.platform === 'win32' ? 'win32' : 'darwin'
})()
if (TARGET_PLATFORM !== 'darwin' && TARGET_PLATFORM !== 'win32') {
  console.error(`[stage] invalid platform ${TARGET_PLATFORM} (expected darwin or win32)`)
  process.exit(1)
}
console.log(`[stage] target: ${TARGET_PLATFORM}-${TARGET_ARCH}`)

// Absolute path to the bundled node binary in resources/. Defined here (not
// near the download step) because smokeTestNativeAddons() runs it, and the
// fast path calls that before the download step's code is reached.
const NODE_BIN_DST_FILE = TARGET_PLATFORM === 'win32'
  ? path.join(RES_DIR, 'node.exe')
  : NODE_BIN_DST

// Fast mode: re-sync only the build outputs (server dist + templates +
// admin-out) into an already-staged resources/, skipping the network/install
// heavy lifting (cli-runtime install, pnpm deploy of node_modules,
// node binary download, prebuild-install). For the "I only changed server/
// admin TS and want a new build" loop — turns a ~1h stage into seconds.
// Requires a prior full stage for the SAME target (a `.stage-meta` marker
// records it); otherwise it errors out and tells you to run a full stage.
const FAST = process.argv.includes('--fast') || process.env.HALO_STAGE_FAST === '1'
const STAGE_META = path.join(RES_DIR, '.stage-meta')

function run(cmd, cwd = REPO_ROOT) {
  console.log(`$ ${cmd}`)
  execSync(cmd, { stdio: 'inherit', cwd })
}

function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }) }

// Hard gate: the staged admin-out MUST carry Monaco's loader.js. It's produced
// by copy-monaco.mjs during the admin `build` script; a bare `next build` skips
// that step, leaving out/monaco/ empty. Without the loader the editor fetches
// loader.js, gets the 404 HTML fallback, and throws "Unexpected token '<'" —
// the 0.1.7 regression. Fail loudly here rather than ship a monaco-less app.
function assertMonacoStaged(adminOutDir) {
  const loaderJs = path.join(adminOutDir, 'monaco', 'vs', 'loader.js')
  if (!fs.existsSync(loaderJs)) {
    console.error(`[stage] FATAL: ${loaderJs} missing — Monaco editor would 404. Run \`pnpm --filter @turmind/halo-admin build\` (it runs copy-monaco) before staging.`)
    process.exit(1)
  }
  console.log('[stage] verified monaco loader.js present')
}

function readLockfile() {
  // The script has no deps of its own; borrow the server's yaml.
  const YAML = createRequire(path.join(REPO_ROOT, 'packages', 'server', 'package.json'))('yaml')
  return YAML.parse(fs.readFileSync(path.join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf-8'))
}

// Hard gate: every package in both staged node_modules (nested copies and the
// swapped-in target binaries too) MUST be at a version pnpm-lock.yaml pins.
// Up to 2.5.6 both installs re-resolved transitive ranges against the registry,
// so the shipped versions depended on the day and the mirror, and the lockfile's
// security overrides didn't reach the app.
function assertDepsLocked() {
  const locked = new Set(Object.keys(readLockfile().packages))
  let count = 0
  const strays = []
  const walk = (nodeModules) => {
    for (const entry of fs.readdirSync(nodeModules)) {
      if (entry.startsWith('.')) continue
      const dir = path.join(nodeModules, entry)
      for (const pkgDir of entry.startsWith('@') ? fs.readdirSync(dir).map((e) => path.join(dir, e)) : [dir]) {
        const { name, version } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'))
        count++
        if (!name.startsWith('@turmind/') && !locked.has(`${name}@${version}`)) {
          strays.push(`${name}@${version} (${path.relative(RES_DIR, pkgDir)})`)
        }
        const nested = path.join(pkgDir, 'node_modules')
        if (fs.existsSync(nested)) walk(nested)
      }
    }
  }
  for (const rt of [SERVER_RT, CLI_RT]) walk(path.join(rt, 'node_modules'))
  if (strays.length > 0) {
    console.error(`[stage] FATAL: ${strays.length} staged package(s) not in pnpm-lock.yaml — run a full stage (HALO_STAGE_FULL=1):`)
    for (const s of strays) console.error(`[stage]   ${s}`)
    process.exit(1)
  }
  console.log(`[stage] verified ${count} staged packages against pnpm-lock.yaml`)
}

// Sanity: make sure builds are fresh enough.
const serverDist = path.join(REPO_ROOT, 'packages', 'server', 'dist', 'index.js')
const adminOut = path.join(REPO_ROOT, 'packages', 'admin', 'out', 'index.html')
if (!fs.existsSync(serverDist)) {
  console.error('[stage] missing packages/server/dist/index.js — run `pnpm --filter @turmind/halo-server build` first')
  process.exit(1)
}
if (!fs.existsSync(adminOut)) {
  console.error('[stage] missing packages/admin/out/index.html — run `pnpm --filter @turmind/halo-admin build` first (never a bare `next build`: it skips copy-monaco)')
  process.exit(1)
}

// Clear old packaged installers from dist/ (dmg / nsis exe / zip + their
// blockmaps). electron-builder cleans its own work dirs (mac-arm64/,
// win-unpacked/) but leaves prior-version installers behind, so dist/
// accumulates one stale artifact per version bump. Wipe them before each
// build — only the current run's artifact should remain. Note the win nsis
// name has a space ("Halo Setup 0.1.0.exe"), so match on extension.
function cleanOldArtifacts() {
  if (!fs.existsSync(DIST_DIR)) return
  for (const f of fs.readdirSync(DIST_DIR)) {
    if (/\.(dmg|exe|zip|blockmap)$/.test(f)) {
      fs.rmSync(path.join(DIST_DIR, f), { force: true })
      console.log(`[stage] removed old artifact dist/${f}`)
    }
  }
}

cleanOldArtifacts()

// Stamp the build version (base version + short git sha) into resources/ so the
// desktop launcher can pass it through as HALO_VERSION when it spawns the server
// — the server-runtime dist reads process.env.HALO_VERSION for GET /api/health
// and falls back to 'dev' without it. Written on every path (full / fast /
// auto-fast) since the sha changes per commit even when deps don't. Matches the
// CLI bundle's `<version>-<sha>` scheme so the desktop server's /api/health and
// `halo --version` report the same string.
function writeVersionFile() {
  const base = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf-8')).version
  let version = base
  try {
    const sha = execSync('git rev-parse --short HEAD', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    const dirty = execSync('git status --porcelain', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0
    // A clean build of the release tag itself (HEAD = v<base>) is stamped bare: the version is the identifier.
    const tags = execSync('git tag --points-at HEAD', { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n')
    version = !dirty && tags.includes(`v${base}`) ? base : `${base}-${sha}${dirty ? '-dirty' : ''}`
  } catch { /* no git (e.g. building from a tarball) — fall back to bare version */ }
  fs.mkdirSync(RES_DIR, { recursive: true })
  fs.writeFileSync(path.join(RES_DIR, 'halo-version'), version)
  console.log(`[stage] version: ${version}`)
}
writeVersionFile()

// Explicit fast mode (--fast / HALO_STAGE_FAST=1): re-sync outputs, never install.
if (FAST) {
  await fastResync()
  process.exit(0)
}

// Auto-fast: if the last full stage was for THIS target AND the dependency
// fingerprint (server/core/cli manifests + lockfile + target/node) is
// unchanged, the staged node_modules is still correct — skip the heavy
// install/deploy/download and just re-sync compiled outputs. This makes a
// plain `pnpm dist:*` after a code-only change as fast as `--fast`, without
// having to remember the flag. Set HALO_STAGE_FULL=1 to force a clean stage.
if (process.env.HALO_STAGE_FULL !== '1' && canAutoFast()) {
  console.log('[stage] deps unchanged since last full stage — taking fast path (set HALO_STAGE_FULL=1 to force a full re-stage)')
  await fastResync()
  process.exit(0)
}

console.log('[stage] cleaning resources/')
rmrf(SERVER_RT)
rmrf(CLI_RT)
rmrf(ADMIN_OUT_DST)
fs.mkdirSync(RES_DIR, { recursive: true })

// 0. CLI runtime (halo tui / cli / setup / acp). MUST run before the
//    server's `pnpm deploy --prod` below: build-bundle needs esbuild (a cli
//    devDep) and the --prod deploy prunes every workspace devDep.
stageCliRuntime()

// 1. pnpm deploy: produce a self-contained server tree. `--prod` skips
//    devDeps; we rely on @turmind/halo-core being listed as a runtime dep of
//    @turmind/halo-server (workspace:* gets resolved into the deployed tree).
//
//    node-linker=hoisted on EVERY target — a flat, real-directory
//    node_modules (npm-style) with no .pnpm symlink farm. Required, not
//    merely preferred:
//    - Windows can't resolve the mac-created Unix symlinks after the tree is
//      copied into the .exe — `import 'yaml'` fails ERR_MODULE_NOT_FOUND.
//    - macOS *runs* the isolated layout, but `pnpm deploy` leaves a self-
//      referential symlink for the deployed package itself
//      (.pnpm/node_modules/@turmind/halo-server -> ../../../../../../../server)
//      whose relative depth only resolves inside the monorepo; copied into
//      Halo.app it dangles outside the bundle. The ~1100-symlink farm also
//      slows Gatekeeper's first-launch scan. Flat layout has neither problem.
//
//    inject-workspace-packages=true selects pnpm's lockfile-based deploy.
//    `--legacy` silently ignores the lockfile when the linker is hoisted
//    (pnpm 11: `useLockfile: nodeLinker !== "hoisted"`) and re-resolves every
//    range. Command line only: in pnpm-workspace.yaml it would change how the
//    dev workspace links its packages.
console.log('[stage] pnpm deploy server-runtime (node-linker=hoisted)')
run(`pnpm deploy --filter @turmind/halo-server --prod --config.node-linker=hoisted --config.inject-workspace-packages=true "${SERVER_RT}"`)
// That deploy rewrites package.json's ranges to exact versions plus a file://
// path on this machine; ship the source manifest instead.
fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'server', 'package.json'), path.join(SERVER_RT, 'package.json'))
dropPnpmMetadata(SERVER_RT)

// `pnpm deploy --prod` prunes the ROOT workspace's node_modules to prod-only as
// a side effect (the devDep symlinks — electron-builder, sharp, png-to-ico,
// typescript — vanish), which then breaks the very next `gen-icon` / build /
// auto-fast run. Re-install to restore the full workspace so the build can
// continue and subsequent runs aren't left with a half-pruned tree.
console.log('[stage] restoring workspace devDeps after deploy')
run('pnpm install --config.verifyDepsBeforeRun=false --config.confirmModulesPurge=false', REPO_ROOT)

// 2. The deploy command brings package.json + dist/ via "files" field, but
//    not templates/ unless it's listed. Confirm and copy if missing.
const tmplSrc = path.join(REPO_ROOT, 'packages', 'server', 'templates')
const tmplDst = path.join(SERVER_RT, 'templates')
if (!fs.existsSync(tmplDst)) {
  console.log('[stage] copying templates/ (not picked up by pnpm deploy)')
  fs.cpSync(tmplSrc, tmplDst, { recursive: true })
}

// 2b. Cross-arch fixup BEFORE trim — prebuild-install needs the deps/
//     directory to be intact (it's where the .node lands).
fetchTargetArchNatives()

// 2c. Trim native module bloat — these get included by `pnpm deploy`'s
//     hard-link from the global pnpm store, but we don't need them at
//     runtime on the target arch.
trimNativeBloat()

// 2d. Prune jimp's published test snapshots (src/__image_snapshots__/*.png,
//     ~150-char file names → ~200-char INSTDIR-relative paths). During a
//     Windows upgrade the OLD uninstaller's atomicRMDir renames every file
//     into %TEMP%\ns*.tmp\old-install\<relpath>, which crosses MAX_PATH (260)
//     and aborts the whole uninstall — the "halo cannot be closed" installer
//     loop. Never loaded at runtime; drop them from both runtimes.
pruneImageSnapshots()

// 2e. Drop dev-only payload nothing loads at runtime (see pruneShipBloat).
//     The cli-runtime admin-out copy goes later, after step 3 (win32 only).
pruneShipBloat()

// pnpm's own bookkeeping, useless at runtime and carrying build-host paths.
function dropPnpmMetadata(rt) {
  for (const f of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) rmrf(path.join(rt, f))
  for (const f of ['.modules.yaml', '.pnpm-workspace-state-v1.json', '.pnpm/lock.yaml']) rmrf(path.join(rt, 'node_modules', f))
}

// Resolve the real directories of an installed package. We deploy with
// node-linker=hoisted (flat node_modules/<pkg>) on every target; the isolated
// (.pnpm/<pkg>@<ver>/node_modules/<pkg>) branch is kept as a fallback so this
// helper stays correct even if a tree is staged the default way. We must
// operate on the dir node actually loads, so return every match under either.
function resolvePkgDirs(pkgName) {
  const dirs = []
  // hoisted: flat path
  const flat = path.join(SERVER_RT, 'node_modules', pkgName)
  if (fs.existsSync(flat) && !fs.lstatSync(flat).isSymbolicLink()) dirs.push(flat)
  // isolated: under .pnpm/<pkg>@<ver>/node_modules/<pkg>
  const pnpmRoot = path.join(SERVER_RT, 'node_modules', '.pnpm')
  if (fs.existsSync(pnpmRoot)) {
    for (const entry of fs.readdirSync(pnpmRoot)) {
      if (!entry.startsWith(`${pkgName}@`)) continue
      const p = path.join(pnpmRoot, entry, 'node_modules', pkgName)
      if (fs.existsSync(p)) dirs.push(p)
    }
  }
  return dirs
}

function trimNativeBloat() {
  const keepPlat = `${TARGET_PLATFORM}-${TARGET_ARCH}`
  // node-pty: drop everything but the target platform's prebuild.
  for (const ptyDir of resolvePkgDirs('node-pty')) {
    const prebuilds = path.join(ptyDir, 'prebuilds')
    if (!fs.existsSync(prebuilds)) continue
    for (const platDir of fs.readdirSync(prebuilds)) {
      if (platDir === keepPlat) continue
      fs.rmSync(path.join(prebuilds, platDir), { recursive: true, force: true })
    }
    console.log(`[stage] trimmed node-pty prebuilds (kept ${keepPlat})`)
  }
  // better-sqlite3: drop the bundled sqlite3 C source — only used when
  // compiling from source, never at runtime.
  for (const sqlDir of resolvePkgDirs('better-sqlite3')) {
    const deps = path.join(sqlDir, 'deps')
    if (!fs.existsSync(deps)) continue
    fs.rmSync(deps, { recursive: true, force: true })
    console.log(`[stage] trimmed better-sqlite3 sqlite3 source`)
  }
  // Drop server's own src/ + tests/ — pnpm deploy keeps them via the
  // package's "files" field but they're not needed once dist/ is built.
  for (const sub of ['src', 'tests', 'tsconfig.json']) {
    const p = path.join(SERVER_RT, sub)
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true })
      console.log(`[stage] removed server-runtime/${sub}`)
    }
  }
}

// jimp publishes its jest test snapshots to npm — PNGs with ~150-char file
// names under src/__image_snapshots__/. See call site (2d) for why they must
// not ship on Windows. Covers both layouts: flat node_modules/@jimp/<pkg>
// (hoisted server-runtime + cli-runtime) and .pnpm/@jimp+<pkg>@<ver>/…
// (kept as a fallback, same rationale as resolvePkgDirs).
function pruneImageSnapshots() {
  let pruned = 0
  const rmSnap = (pkgDir) => {
    const snap = path.join(pkgDir, 'src', '__image_snapshots__')
    if (fs.existsSync(snap)) { fs.rmSync(snap, { recursive: true, force: true }); pruned++ }
  }
  for (const rt of [SERVER_RT, CLI_RT]) {
    const flat = path.join(rt, 'node_modules', '@jimp')
    if (fs.existsSync(flat)) for (const pkg of fs.readdirSync(flat)) rmSnap(path.join(flat, pkg))
    const pnpmRoot = path.join(rt, 'node_modules', '.pnpm')
    if (fs.existsSync(pnpmRoot)) {
      for (const entry of fs.readdirSync(pnpmRoot)) {
        if (!entry.startsWith('@jimp+')) continue
        const scope = path.join(pnpmRoot, entry, 'node_modules', '@jimp')
        if (fs.existsSync(scope)) for (const pkg of fs.readdirSync(scope)) rmSnap(path.join(scope, pkg))
      }
    }
  }
  console.log(`[stage] pruned ${pruned} @jimp src/__image_snapshots__ dirs (MAX_PATH hazard on Windows upgrade)`)
}

// Dev-only payload that the installs carry into both runtimes
// but nothing loads at runtime: source maps + TypeScript declarations in
// node_modules (the server's own dist/*.map stay — they're outside
// node_modules), @types packages, node-pty's debug symbols (*.pdb) and its
// non-target conpty copies under third_party/ (only its post-install script
// reads those; the runtime loads prebuilds/<plat>/conpty/), the server's own
// test/ + vitest.config.ts, and drizzle-orm dialects the server never imports.
// Idempotent — called on the full and fast paths (fast reuses node_modules the
// deps fingerprint doesn't re-check, same as pruneImageSnapshots).
function pruneShipBloat() {
  let files = 0
  let bytes = 0
  for (const rt of [SERVER_RT, CLI_RT]) {
    const nm = path.join(rt, 'node_modules')
    if (!fs.existsSync(nm)) continue
    for (const rel of fs.readdirSync(nm, { recursive: true })) {
      const p = path.join(nm, rel)
      const base = path.basename(rel)
      if (base === '@types' && path.basename(path.dirname(p)) === 'node_modules') {
        fs.rmSync(p, { recursive: true, force: true })
        continue
      }
      if (!/\.(?:[cm]?[jt]s|css)\.map$|\.d\.[cm]?ts$|\.pdb$/.test(base) || !fs.existsSync(p)) continue
      const st = fs.lstatSync(p)
      if (!st.isFile()) continue
      fs.rmSync(p)
      files++
      bytes += st.size
    }
    const conpty = path.join(nm, 'node-pty', 'third_party', 'conpty')
    if (fs.existsSync(conpty)) {
      const keep = TARGET_PLATFORM === 'win32' ? `win10-${TARGET_ARCH}` : null
      for (const ver of fs.readdirSync(conpty)) {
        for (const arch of fs.readdirSync(path.join(conpty, ver))) {
          if (arch !== keep) fs.rmSync(path.join(conpty, ver, arch), { recursive: true, force: true })
        }
      }
    }
  }
  for (const sub of ['test', 'vitest.config.ts']) rmrf(path.join(SERVER_RT, sub))
  pruneDrizzleDialects()
  console.log(`[stage] pruned ${files} .map/.d.ts/.pdb files (${(bytes / 1048576).toFixed(1)} MiB) + @types, conpty extras, server test/`)
}

// drizzle-orm ships every dialect and ~30 drivers (pg, mysql, gel, singlestore,
// neon, libsql, …); the server only uses the sqlite ones. Keep the top-level
// dirs reachable by static import from the drizzle-orm specifiers server dist
// actually imports, drop the rest. A closure, not a fixed keep-list: sql/sql.js
// already reaches into pg-core, and a drizzle upgrade can add edges like that.
// A reachable file that's missing (fast path after the server started importing
// a newly-needed subpath) fails the stage instead of shipping a broken import.
function pruneDrizzleDialects() {
  const root = path.join(SERVER_RT, 'node_modules', 'drizzle-orm')
  if (!fs.existsSync(root)) return
  const exportsMap = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).exports
  const specRe = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g
  const queue = []
  // Relative specifiers and drizzle-orm self-references (package exports →
  // ESM entry); every other bare import is another package — not ours to walk.
  const enqueue = (spec, fromFile) => {
    if (spec.startsWith('.')) { if (fromFile) queue.push(path.resolve(path.dirname(fromFile), spec)); return }
    if (spec !== 'drizzle-orm' && !spec.startsWith('drizzle-orm/')) return
    const entry = exportsMap['.' + spec.slice('drizzle-orm'.length)]?.import?.default
    if (!entry) { console.error(`[stage] FATAL: drizzle-orm has no ESM export for "${spec}"`); process.exit(1) }
    queue.push(path.join(root, entry))
  }
  const distDir = path.join(SERVER_RT, 'dist')
  for (const rel of fs.readdirSync(distDir, { recursive: true })) {
    if (!rel.endsWith('.js')) continue
    for (const [, spec] of fs.readFileSync(path.join(distDir, rel), 'utf-8').matchAll(specRe)) enqueue(spec, null)
  }
  const seen = new Set()
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file)) continue
    if (!fs.existsSync(file)) {
      console.error(`[stage] FATAL: ${file} is imported but was pruned — run a full stage (HALO_STAGE_FULL=1)`)
      process.exit(1)
    }
    seen.add(file)
    for (const [, spec] of fs.readFileSync(file, 'utf-8').matchAll(specRe)) enqueue(spec, file)
  }
  const keep = new Set([...seen].map((f) => path.relative(root, f).split(path.sep)[0]))
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (ent.isDirectory() && !keep.has(ent.name)) fs.rmSync(path.join(root, ent.name), { recursive: true, force: true })
  }
  console.log(`[stage] drizzle-orm: kept ${[...keep].filter((k) => !k.includes('.')).sort().join(', ')}`)
}

// Windows only: drop cli-runtime's own admin-out copy. The desktop server
// gets HALO_FRONTEND_DIR=resources/admin-out from main.cjs, and halo.cmd sets
// the same for a `halo server start` from a terminal (build/installer.nsh), so
// that copy is never read there. macOS keeps it: the /usr/local/bin/halo
// launcher (main.cjs buildCliLauncher) sets no HALO_FRONTEND_DIR, so a
// terminal-started server resolves <cli dist>/../admin-out.
function pruneCliAdminOut() {
  if (TARGET_PLATFORM !== 'win32') return
  rmrf(path.join(CLI_RT, 'admin-out'))
  console.log('[stage] removed cli-runtime/admin-out (win32: served from resources/admin-out)')
}

// Cross-arch / cross-platform fixup: when staging for an arch or OS that
// differs from the host, pnpm deploy hard-links host-native binaries. Re-
// fetch the right combo via prebuild-install.
function fetchTargetArchNatives() {
  const hostPlatform = process.platform === 'win32' ? 'win32' : 'darwin'
  const crossStaging = TARGET_ARCH !== process.arch || TARGET_PLATFORM !== hostPlatform
  // better-sqlite3's prebuild is NODE_MODULE_VERSION-specific. pnpm deploy
  // hard-links whatever ABI the build host's *active* node produced — e.g. ABI
  // 131 (node 23) on a machine where a homebrew node shadows the pinned 22.
  // The bundled runtime is NODE_VERSION (node 22 = ABI 127), so e.g. a
  // node-23-built .node crashes at dlopen ("NODE_MODULE_VERSION 131 ... requires
  // 127"). Re-fetch the pinned-version prebuild UNCONDITIONALLY — not just when
  // cross-staging — so the ABI always matches the bundled node regardless of
  // the build host's active node.
  // Re-fetch into every copy node might load (flat + .pnpm).
  for (const pkg of resolvePkgDirs('better-sqlite3')) {
    // pnpm deploy hard-links build/Release/better_sqlite3.node from the shared
    // pnpm store, and prebuild-install's extract writes through an existing
    // file — it turned the store's Linux ELF into the target's PE, so every
    // later install linked a binary that can't load. Unlink first so the
    // download lands in a fresh inode and the store copy is untouched.
    fs.rmSync(path.join(pkg, 'build'), { recursive: true, force: true })
    console.log(`[stage] prebuild-install better-sqlite3 (node ${NODE_VERSION_BARE}, ${TARGET_PLATFORM}-${TARGET_ARCH}) in ${pkg}`)
    execSync(
      `npx --yes prebuild-install --runtime=node --target=${NODE_VERSION_BARE} --arch=${TARGET_ARCH} --platform=${TARGET_PLATFORM}`,
      { cwd: pkg, stdio: 'inherit' },
    )
  }
  // @parcel/watcher is NAPI (ABI-stable across node versions); only its
  // per-platform binary package (`@parcel/watcher-<platform>-<arch>`) differs,
  // so it only needs swapping when the target platform/arch differs from the
  // host. node-pty ships multi-platform prebuilds, no fixup needed.
  if (crossStaging) installParcelWatcherBinary()
}

// Ensure the @parcel/watcher native binary for the TARGET platform/arch is
// present in server-runtime. parcel resolves `@parcel/watcher-<plat>-<arch>`
// (linux adds a -glibc/-musl suffix) at runtime via `require(name)`, which
// walks up node_modules from the main @parcel/watcher package — so the binary
// package must sit in an ancestor `node_modules/@parcel/`.
//
// Why not `npm install @parcel/watcher-win32-x64`: that package declares
// os:win32 / cpu:x64, so npm on a mac host SILENTLY SKIPS it (refuses to
// install a foreign-platform package) and the target binary never lands — the
// "no prebuild or local build found" crash on the packaged win/x64 app. We
// instead fetch the version-matched tarball with `npm pack` (which has no
// platform gate) and extract it ourselves. We also delete the host's binary
// package that pnpm deploy hard-linked in, so the tree only carries the target.
function installParcelWatcherBinary() {
  // pnpm's isolated layout scatters @parcel across several spots — the symlink
  // farm (node_modules/@parcel), the virtual store (.pnpm/node_modules/@parcel),
  // and each package's own dir (.pnpm/@parcel+watcher@x/node_modules/@parcel).
  // resolvePkgDirs misses them (symlink + `+`-vs-`@` naming), so we don't rely
  // on it: walk node_modules for every `@parcel` dir that contains the main
  // `watcher` package and fix the binary in each. `require('@parcel/watcher-…')`
  // resolves from the dir holding `watcher`, so that's exactly the set to fix.
  for (const scope of findParcelScopesWithWatcher(path.join(SERVER_RT, 'node_modules'))) {
    fixParcelWatcherIn(scope, path.join(scope, 'watcher'))
  }
  // pnpm also gives the host's binary its own top-level store entry
  // (.pnpm/@parcel+watcher-darwin-arm64@x) that no symlink points at after the
  // fix above — nothing requires it, but drop it so the tree carries no foreign
  // binary at all (dead MBs + misleading).
  const pnpmDir = path.join(SERVER_RT, 'node_modules', '.pnpm')
  const want = `watcher-${TARGET_PLATFORM}-${TARGET_ARCH}`
  if (fs.existsSync(pnpmDir)) {
    for (const entry of fs.readdirSync(pnpmDir)) {
      const m = /^@parcel\+(watcher-(?:darwin|win32|linux)-(?:x64|arm64))@/.exec(entry)
      if (m && m[1] !== want) fs.rmSync(path.join(pnpmDir, entry), { recursive: true, force: true })
    }
  }
}

// Find every `…/@parcel` directory under `root` that contains a `watcher`
// entry (real dir or symlink). Bounded-depth manual walk — node_modules nests,
// but @parcel always sits one level under some node_modules.
function findParcelScopesWithWatcher(root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.name === '@parcel' && e.isDirectory()) {
        if (fs.existsSync(path.join(full, 'watcher'))) out.push(full)
      } else if (e.isDirectory() && (e.name === 'node_modules' || e.name === '.pnpm' || e.name.startsWith('@'))) {
        stack.push(full) // only descend the paths where @parcel can appear
      }
    }
  }
  return out
}

// Put the TARGET's @parcel/watcher binary package into `parcelScope` (a
// `node_modules/@parcel` dir) and remove any other-platform binary that the
// install dragged in. `watcherPkgDir` is the main @parcel/watcher dir, used
// only to read the expected binary version. Shared by server-runtime and
// cli-runtime.
function fixParcelWatcherIn(parcelScope, watcherPkgDir) {
  if (!fs.existsSync(parcelScope)) return
  const want = `watcher-${TARGET_PLATFORM}-${TARGET_ARCH}` // win32/darwin: no libc suffix
  // Version must match the installed @parcel/watcher's binary dep range so we
  // never drift from the lockfile; fall back to a pinned version.
  let version = '2.5.6'
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(watcherPkgDir, 'package.json'), 'utf-8'))
    version = (pkg.optionalDependencies?.[`@parcel/${want}`] || version).replace(/^[^\d]*/, '')
  } catch { /* fall back to pinned version */ }

  // Drop any non-target binary package (e.g. watcher-darwin-arm64 when staging
  // for win32-x64) — dead weight and misleading.
  for (const entry of fs.readdirSync(parcelScope)) {
    if (/^watcher-(darwin|win32|linux)-(x64|arm64)/.test(entry) && entry !== want) {
      fs.rmSync(path.join(parcelScope, entry), { recursive: true, force: true })
    }
  }
  const target = path.join(parcelScope, want)
  if (fs.existsSync(path.join(target, 'package.json'))) return
  console.log(`[stage] fetching @parcel/${want}@${version} into ${parcelScope}`)
  // `npm install @parcel/watcher-win32-x64` is SKIPPED by npm on a foreign host
  // (the package declares os/cpu); `npm pack` has no platform gate, so fetch the
  // tarball and extract it ourselves.
  npmPackExtract(`@parcel/${want}@${version}`, parcelScope, want)
}

// Fetch `spec`'s tarball with `npm pack` (no os/cpu gate, unlike npm install)
// and extract it as `parentDir/dirName`. Used by the @parcel/watcher
// per-platform binary swap.
function npmPackExtract(spec, parentDir, dirName) {
  const tgz = execSync(`npm pack "${spec}" --silent`, { cwd: parentDir }).toString().trim()
  fs.mkdirSync(path.join(parentDir, dirName), { recursive: true })
  execSync(`tar -xzf "${tgz}" -C "${dirName}" --strip-components=1`, { cwd: parentDir, stdio: 'inherit' })
  fs.rmSync(path.join(parentDir, tgz), { force: true })
}

// SECURITY: delete any *.local.md from a staged tree. These hold host-local
// infra details (AWS account id, internal domains, EC2/CloudFront ids) and are
// gitignored — but the cli bundle copies the whole bundled-docs tree, so a
// belt-and-braces sweep here keeps them out of the shipped dmg/exe even if an
// upstream cli bundle ever leaks one (root cause of the 0.1.2–0.1.8 npm leak).
function stripLocalDocs(root) {
  const docsDir = path.join(root, 'bundled-docs')
  if (!fs.existsSync(docsDir)) return
  let removed = 0
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.local.md')) { fs.rmSync(p, { force: true }); removed++ }
    }
  }
  walk(docsDir)
  if (removed > 0) console.log(`[stage] stripped ${removed} *.local.md from ${path.relative(REPO_ROOT, root)}`)
}

// Stage the CLI runtime (halo tui / cli / setup / acp) as a self-contained
// tree under resources/cli-runtime: the esbuild code-split bundle (dist/) + its
// own flat prod node_modules (the natives it keeps external). It's deliberately
// separate from server-runtime — the CLI is an in-process client (imports
// @turmind/halo-server modules, reads ~/.halo directly, never starts the HTTP
// server or grabs server.lock), so it can run alongside the desktop app's
// server. Isolating it costs a second copy of the bundle and the natives but
// keeps zero risk of perturbing the server tree the Electron app boots.
function stageCliRuntime() {
  // 1. Build the esbuild bundle + publishable layout (dist-dev/). build-bundle
  //    needs esbuild (a cli devDep) — this is why stageCliRuntime() runs before
  //    the server's `pnpm deploy --prod` prunes workspace devDeps.
  console.log('[stage] building cli bundle (dist-dev)')
  run('node scripts/build-bundle.mjs', CLI_DIR)

  // 2. Copy the dist-dev skeleton (bundle + templates + bundled-docs + admin-out
  //    + package.json) into cli-runtime. build-bundle leaves no node_modules,
  //    so this is the lean tree; deps are installed next.
  console.log('[stage] copying cli bundle → cli-runtime')
  fs.cpSync(CLI_PUB, CLI_RT, { recursive: true })
  stripLocalDocs(CLI_RT)

  // 3. Install prod deps from the repo lockfile, flat and symlink-free (the same
  //    reason server-runtime uses node-linker=hoisted). dist-dev isn't a
  //    workspace package, so give it a lockfile of its own: its deps (the
  //    bundle's externals, ranges copied from the server's package.json) at the
  //    versions the server importer pins, plus the repo's resolved graph as is.
  //    - minimum-release-age=0: pnpm-workspace.yaml's age excludes aren't visible
  //      under --ignore-workspace, and these versions passed when they were locked.
  //    - --ignore-scripts: step 4 fetches the only binary a script would.
  const lock = readLockfile()
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(CLI_RT, 'package.json'), 'utf-8'))
  const pinned = lock.importers['packages/server'].dependencies
  // JSON is valid YAML.
  fs.writeFileSync(path.join(CLI_RT, 'pnpm-lock.yaml'), JSON.stringify({
    lockfileVersion: lock.lockfileVersion,
    settings: lock.settings,
    importers: {
      '.': {
        dependencies: Object.fromEntries(Object.entries(dependencies).map(
          ([name, specifier]) => [name, { specifier, version: pinned[name].version }],
        )),
      },
    },
    packages: lock.packages,
    snapshots: lock.snapshots,
  }))
  console.log('[stage] pnpm install from pnpm-lock.yaml (cli-runtime)')
  run('pnpm install --ignore-workspace --frozen-lockfile --prod --ignore-scripts --config.node-linker=hoisted --config.minimum-release-age=0', CLI_RT)
  dropPnpmMetadata(CLI_RT)

  // 4. Native fixup for the target. better-sqlite3's prebuild is ABI-specific,
  //    so fetch the one for the pinned NODE_VERSION (see fetchTargetArchNatives).
  //    node-pty ships all platforms' prebuilds; just trim to the target.
  const keepPlat = `${TARGET_PLATFORM}-${TARGET_ARCH}`
  const sqlDir = path.join(CLI_RT, 'node_modules', 'better-sqlite3')
  if (fs.existsSync(sqlDir)) {
    // Hard-linked from the pnpm store like server-runtime's: never write through.
    fs.rmSync(path.join(sqlDir, 'build'), { recursive: true, force: true })
    console.log(`[stage] prebuild-install better-sqlite3 (node ${NODE_VERSION_BARE}, ${keepPlat}) in cli-runtime`)
    execSync(
      `npx --yes prebuild-install --runtime=node --target=${NODE_VERSION_BARE} --arch=${TARGET_ARCH} --platform=${TARGET_PLATFORM}`,
      { cwd: sqlDir, stdio: 'inherit' },
    )
    fs.rmSync(path.join(sqlDir, 'deps'), { recursive: true, force: true })
  }
  const ptyPrebuilds = path.join(CLI_RT, 'node_modules', 'node-pty', 'prebuilds')
  if (fs.existsSync(ptyPrebuilds)) {
    for (const platDir of fs.readdirSync(ptyPrebuilds)) {
      if (platDir !== keepPlat) fs.rmSync(path.join(ptyPrebuilds, platDir), { recursive: true, force: true })
    }
    console.log(`[stage] trimmed cli-runtime node-pty prebuilds (kept ${keepPlat})`)
  }
  // @parcel/watcher binary: same cross-platform trap as server-runtime — the
  // install brought only the host's binary package, so swap in the target's.
  // Flat layout → the @parcel scope is directly under cli-runtime/node_modules.
  const cliWatcher = path.join(CLI_RT, 'node_modules', '@parcel', 'watcher')
  if (fs.existsSync(cliWatcher)) {
    fixParcelWatcherIn(path.join(CLI_RT, 'node_modules', '@parcel'), cliWatcher)
  }
}

// 3. admin out
console.log('[stage] copying admin-out/')
fs.cpSync(path.join(REPO_ROOT, 'packages', 'admin', 'out'), ADMIN_OUT_DST, { recursive: true })
assertMonacoStaged(ADMIN_OUT_DST)
pruneCliAdminOut()

// 4. node binary (for the server child process). We bundle it because
//    Electron's own ELECTRON_RUN_AS_NODE uses the embedded node 24, but
//    the native modules in server-runtime were built for node 22.
//    Always re-stage so a previous arch/platform binary doesn't carry over.
//
// macOS:   tar.gz, contains bin/node (no extension), needs strip+codesign
// Windows: zip,    contains node.exe at root, no strip/codesign step.
const archiveExt = TARGET_PLATFORM === 'win32' ? 'zip' : 'tar.gz'
// Node binary download mirror. nodejs.org is often slow/unreliable from China,
// so default to the npmmirror mirror (same host the repo's ~/.npmrc already
// uses for electron). Override with $HALO_NODE_MIRROR; the path layout
// (`<base>/<version>/node-...`) matches both nodejs.org and the npmmirror.
const NODE_MIRROR = process.env.HALO_NODE_MIRROR ?? 'https://npmmirror.com/mirrors/node'
const archUrl = `${NODE_MIRROR}/${NODE_VERSION}/node-${NODE_VERSION}-${TARGET_PLATFORM === 'win32' ? 'win' : 'darwin'}-${TARGET_ARCH}.${archiveExt}`
// Cache downloaded node archives outside resources/ (which gets wiped on
// every full stage) so re-stages reuse the ~30MB download. One subdir per
// target — win32-x64 / darwin-x64 / darwin-arm64 — so switching build targets
// never clobbers another target's cached archive.
const CACHE_DIR = path.join(DESKTOP_ROOT, '.node-cache', `${TARGET_PLATFORM}-${TARGET_ARCH}`)
const archFile = path.join(CACHE_DIR, `node-${NODE_VERSION}.${archiveExt}`)
const extractRoot = path.join(RES_DIR, `node-${NODE_VERSION}-${TARGET_PLATFORM === 'win32' ? 'win' : 'darwin'}-${TARGET_ARCH}`)

rmrf(NODE_BIN_DST)
rmrf(path.join(RES_DIR, 'node.exe'))
fs.mkdirSync(CACHE_DIR, { recursive: true })
if (fs.existsSync(archFile)) {
  console.log(`[stage] reusing cached node archive ${path.basename(archFile)}`)
} else {
  console.log(`[stage] downloading node ${NODE_VERSION} ${TARGET_PLATFORM}-${TARGET_ARCH}`)
  await downloadFollow(archUrl, archFile)
}
console.log('[stage] extracting node')
if (TARGET_PLATFORM === 'win32') {
  execSync(`unzip -oq "${archFile}" -d "${RES_DIR}"`, { stdio: 'inherit' })
  fs.copyFileSync(path.join(extractRoot, 'node.exe'), NODE_BIN_DST_FILE)
} else {
  execSync(`tar -xzf "${archFile}" -C "${RES_DIR}"`, { stdio: 'inherit' })
  fs.copyFileSync(path.join(extractRoot, 'bin', 'node'), NODE_BIN_DST_FILE)
  fs.chmodSync(NODE_BIN_DST_FILE, 0o755)
}
fs.rmSync(extractRoot, { recursive: true, force: true })
// archFile intentionally kept — cached for the next stage (see CACHE_DIR).

// Ad-hoc resign is macOS-only. We deliberately skip `strip`: recent macOS
// `strip` (Xcode 26 toolchain) removes more than just debug symbols from
// the node binary — it trims the dynamic symbol table to the point where
// `dlopen()` of native addons (better-sqlite3, node-pty) crashes the
// process with SIGSEGV before any JS runs. Saving ~30MB isn't worth a
// dead binary; codesign alone is sufficient for Gatekeeper.
if (TARGET_PLATFORM === 'darwin' && process.platform === 'darwin') {
  console.log('[stage] ad-hoc signing node binary')
  execSync(`codesign --force --sign - "${NODE_BIN_DST_FILE}"`, { stdio: 'inherit' })
}

function downloadFollow(url, dest) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        res.resume()
        downloadFollow(res.headers.location, dest).then(resolve, reject)
        return
      }
      if (res.statusCode !== 200) {
        reject(new Error(`download ${url} → HTTP ${res.statusCode}`))
        res.resume()
        return
      }
      const out = fs.createWriteStream(dest)
      res.pipe(out)
      out.on('finish', () => out.close(() => resolve()))
      out.on('error', reject)
    })
    req.on('error', reject)
  })
}

assertDepsLocked()

// Record what was fully staged so `--fast` can verify it's safe to re-sync
// against this layout (same target, node_modules + node binary present).
writeStageMeta()

smokeTestNativeAddons()

console.log('[stage] done')
console.log(`  ${SERVER_RT}`)
console.log(`  ${ADMIN_OUT_DST}`)
console.log(`  ${NODE_BIN_DST}`)

// Final gate: load the staged better-sqlite3 with the BUNDLED node binary, the
// exact runtime the packaged app uses. This is what catches an ABI mismatch
// (NODE_MODULE_VERSION X requires Y) no matter how it crept in — wrong build-
// host node, a fast-path reusing a stale bad tree, a future native dep. A
// build that loads here cannot ship a "packages fine but crashes on launch"
// dmg. Skipped when cross-staging: the build host can't dlopen a foreign
// platform/arch .node, so there's nothing to test here (the cross-arch
// prebuild-install fixup is what's trusted in that case).
function smokeTestNativeAddons() {
  const hostPlatform = process.platform === 'win32' ? 'win32' : 'darwin'
  if (TARGET_ARCH !== process.arch || TARGET_PLATFORM !== hostPlatform) {
    console.log('[stage] skipping native-addon smoke test (cross-staging — host cannot load target binaries)')
    return
  }
  for (const rt of [SERVER_RT, CLI_RT]) {
    const pkg = path.join(rt, 'node_modules', 'better-sqlite3')
    if (!fs.existsSync(pkg)) continue
    try {
      execSync(
        `"${NODE_BIN_DST_FILE}" -e "const D=require('${pkg}'); new D(':memory:').prepare('select 1').get()"`,
        { stdio: 'pipe' },
      )
      console.log(`[stage] ✓ better-sqlite3 loads on bundled node (${path.basename(rt)})`)
    } catch (err) {
      const detail = (err.stderr?.toString() || err.message).split('\n').find((l) => /NODE_MODULE_VERSION|ERR_DLOPEN|Error:/.test(l)) || err.message
      console.error(`[stage] FATAL: staged better-sqlite3 in ${path.basename(rt)} fails to load on the bundled node — the dmg would crash on launch.`)
      console.error(`[stage]   ${detail.trim()}`)
      console.error(`[stage]   This is an ABI mismatch. Re-run a full stage (HALO_STAGE_FULL=1) so prebuild-install re-fetches the node ${NODE_VERSION_BARE} binary.`)
      process.exit(1)
    }
  }
}

function writeStageMeta() {
  fs.writeFileSync(STAGE_META, JSON.stringify({
    target: `${TARGET_PLATFORM}-${TARGET_ARCH}`,
    nodeVersion: NODE_VERSION,
    depsFingerprint: depsFingerprint(),
  }))
}

function readStageMeta() {
  try { return JSON.parse(fs.readFileSync(STAGE_META, 'utf-8')) } catch { return null }
}

// Decide whether a full stage can be skipped in favour of fastResync():
// a prior full stage for the same target, an unchanged dependency fingerprint,
// and the staged node_modules + node binary still present. Pure predicate —
// returns false (→ fall through to full stage) instead of exiting, unlike the
// explicit `--fast` path which hard-fails when prerequisites are missing.
function canAutoFast() {
  const meta = readStageMeta()
  if (!meta) return false
  if (meta.target !== `${TARGET_PLATFORM}-${TARGET_ARCH}`) return false
  if (!meta.depsFingerprint || meta.depsFingerprint !== depsFingerprint()) return false
  const nodeBin = TARGET_PLATFORM === 'win32' ? path.join(RES_DIR, 'node.exe') : NODE_BIN_DST
  for (const p of [path.join(SERVER_RT, 'node_modules'), path.join(CLI_RT, 'node_modules'), nodeBin]) {
    if (!fs.existsSync(p)) return false
  }
  return true
}

// Fingerprint of everything that decides what lands in node_modules: the
// server + cli manifests, the lockfile, and the target/node version. If this
// is unchanged since the last full stage, the staged node_modules is still
// correct and we can skip the heavy install/deploy and just re-sync the
// compiled outputs (the fast path) — turning "I only changed TS" full stages
// into seconds. Any dependency edit changes the hash and forces a real stage.
function depsFingerprint() {
  const h = crypto.createHash('sha256')
  h.update(`${TARGET_PLATFORM}-${TARGET_ARCH}|${NODE_VERSION}`)
  for (const f of [
    path.join(REPO_ROOT, 'packages', 'server', 'package.json'),
    path.join(REPO_ROOT, 'packages', 'core', 'package.json'),
    path.join(CLI_PUB, 'package.json'),
    path.join(REPO_ROOT, 'pnpm-lock.yaml'),
  ]) {
    try { h.update(fs.readFileSync(f)) } catch { h.update(`missing:${f}`) }
  }
  return h.digest('hex')
}

// Replace a staged subdir with a freshly-built source dir. Used only by fast
// mode — full stages build these in place.
function syncDir(src, dst, label) {
  if (!fs.existsSync(src)) {
    console.error(`[fast] missing source ${src} — build it first`)
    process.exit(1)
  }
  rmrf(dst)
  fs.cpSync(src, dst, { recursive: true })
  console.log(`[fast] synced ${label}`)
}

// Fast re-stage: refresh only the build outputs (server dist + templates, the
// cli esbuild bundle, admin-out) into an already-staged resources/, reusing
// the previously-installed node_modules + node binary. The cli bundle embeds
// server+core, so a server-code change must refresh it too — otherwise the
// spawned `halo cli` children would run stale code (silent correctness bug).
async function fastResync() {
  const target = `${TARGET_PLATFORM}-${TARGET_ARCH}`
  const meta = readStageMeta()
  if (meta?.target !== target) {
    console.error(`[fast] no full stage for ${target} (.stage-meta: ${meta?.target ?? 'none'}).`)
    console.error('[fast] run a full stage once first (prepack-win / prepack-dmg / prepack-dmg:x64).')
    process.exit(1)
  }
  const nodeBin = TARGET_PLATFORM === 'win32' ? path.join(RES_DIR, 'node.exe') : NODE_BIN_DST
  for (const p of [path.join(SERVER_RT, 'node_modules'), path.join(CLI_RT, 'node_modules'), nodeBin]) {
    if (!fs.existsSync(p)) {
      console.error(`[fast] staged artifact missing: ${p} — run a full stage first.`)
      process.exit(1)
    }
  }
  console.log(`[fast] re-syncing build outputs for ${target} (reusing node_modules + node binary)`)

  // 1. server-runtime: compiled dist + templates.
  syncDir(path.join(REPO_ROOT, 'packages', 'server', 'dist'), path.join(SERVER_RT, 'dist'), 'server-runtime/dist')
  syncDir(path.join(REPO_ROOT, 'packages', 'server', 'templates'), path.join(SERVER_RT, 'templates'), 'server-runtime/templates')

  // 2. cli-runtime: rebuild the esbuild bundle (cli+server+core), then refresh
  //    only the changed outputs — node_modules is left untouched.
  console.log('[fast] rebuilding cli bundle (esbuild)')
  run('node scripts/build-bundle.mjs', CLI_DIR)
  syncDir(path.join(CLI_PUB, 'dist'), path.join(CLI_RT, 'dist'), 'cli-runtime/dist')
  syncDir(path.join(CLI_PUB, 'templates'), path.join(CLI_RT, 'templates'), 'cli-runtime/templates')
  for (const sub of ['admin-out', 'bundled-docs']) {
    const src = path.join(CLI_PUB, sub)
    if (fs.existsSync(src)) syncDir(src, path.join(CLI_RT, sub), `cli-runtime/${sub}`)
  }
  stripLocalDocs(CLI_RT)

  // 3. resources/admin-out (served by the desktop server).
  syncDir(path.join(REPO_ROOT, 'packages', 'admin', 'out'), ADMIN_OUT_DST, 'admin-out')
  assertMonacoStaged(ADMIN_OUT_DST)

  // Fast path reuses the prior stage's node_modules untouched — a tree staged
  // before pruneImageSnapshots existed would still carry the MAX_PATH-hazard
  // PNGs (deps fingerprint doesn't cover this script). Idempotent, so re-run.
  pruneImageSnapshots()
  pruneShipBloat()
  // After the admin-out resync above, which just put cli-runtime's copy back.
  pruneCliAdminOut()

  // Same reuse: a tree staged before the installs followed the lockfile would
  // pass the deps fingerprint.
  assertDepsLocked()

  // Fast path reuses the prior stage's node_modules untouched — if that tree
  // carried a wrong-ABI better-sqlite3, fast would silently ship it. Smoke-test
  // it too.
  smokeTestNativeAddons()

  console.log('[fast] done — run electron-builder next (e.g. pnpm dist:win-fast)')
}

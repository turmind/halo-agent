/**
 * Startup initialization — populates and refreshes ~/.halo/.
 *
 * Seed policy:
 *
 * - **Platform-owned files** are force-overwritten on every startup so
 *   version upgrades take effect without user action. Users editing
 *   these are expected to lose their changes — flagged in docs.
 *   Includes:
 *     - `templates/INSTRUCTIONS.md`    → global instructions
 *     - `templates/prompts/{bootstrap,all,root}/*` → system prompts
 *     - `templates/models/*.yaml`      → model registry (hub installs live in
 *                                        `models.d/`, which seeding never touches)
 *     - bundled platform docs (BUNDLED_DOCS list) → ~/.halo/global/docs/
 *     - BUILTIN_AGENT_IDS              → ~/.halo/global/agents/<id>/
 *     - the built-in skill IDs         → ~/.halo/global/skills/<id>/
 *
 * - **User-owned files** are left alone:
 *     - any agent under templates/ that's NOT in BUILTIN_AGENT_IDS
 *     - any skill under templates/ that's NOT in BUILTIN_SKILL_IDS
 *     - in practice this means user-added globals (placed by the user
 *       directly into ~/.halo/global/agents/ or skills/) are untouched.
 *
 * - **secrets/config.yaml** uses leaf-merge: existing leaves preserved,
 *   missing leaves added from template. Lets new server versions ship
 *   new knobs without clobbering the user's password / port.
 *
 * - **secrets/settings.yaml** is created empty if missing; never
 *   touched again. Defaults live in `settings-schema.ts`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
/** Root of the bundled `templates/` directory. Exported for setup helpers
 *  that need to read the schema / optional skills metadata. */
export const TEMPLATES_DIR = path.resolve(__dirname, '..', 'templates')

/** Candidate locations for the bundled platform docs, tried in order.
 *  - `packages/server/bundled-docs/` — populated by the packaging step (DMG / npm / etc.)
 *  - repo `.halo/docs/` — the source of truth; used when running from the monorepo */
const DOCS_SRC_CANDIDATES = [
  path.resolve(__dirname, '..', 'bundled-docs'),
  path.resolve(__dirname, '..', '..', '..', '.halo', 'docs'),
]

function resolveDocsSource(): string | null {
  for (const p of DOCS_SRC_CANDIDATES) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/** Bumped whenever platform-owned templates change. Server startup compares
 *  this against the marker in `~/.halo/global/.template-version` and re-runs
 *  `ensureHaloHome` when it's behind, so users get docs/agents/skills updates
 *  without having to remember to run `halo setup`. */
export const TEMPLATE_VERSION = 149 // models/*.yaml: January 2027 refresh (new models, retired ones removed, effort levels, image input). BUNDLED_DOCS: guide/{agents,chat}.md, dev/add-model-provider.md, requirements/{command,settings}.md. docs: design/{command,session,storage,wechat,ws}.md, dev/{api,desktop-packaging}.md, requirements/explorer.md
// 148: models/deepseek.yaml: maxOutputTokens 65536 -> 131072, now that the limit is really sent
// 147: dev/tools.md (BUNDLED_DOCS): a reply cut off at the output token limit ends the turn with a notice, no automatic continuation. docs: design/{a2a,agent,agentcore,cron,observability,relay,session,ws}.md, guide/cli.md
// 146: skills/cron/SKILL.md: a run's session woken by `halo notify` after the run ended pushes that reply to the targets too. dev/tools.md (BUNDLED_DOCS): replies cut off at the output token limit continue automatically, and how a still cut-off one is reported. docs: design/{session,cron,relay,a2a,agentcore,observability,storage}.md, guide/cli.md, dev/{api,desktop-packaging}.md
// 145: guide/workspace.md, guide/chat.md (BUNDLED_DOCS): three columns are the default layout, the canvas folds away while no tab is open, layout and sizes are kept per workspace. docs: requirements/{workspace,chat,terminal}.md, dev/tools.md (relay follow-up report after a `halo notify` wake)
// 144: guide/workspace.md, guide/chat.md (BUNDLED_DOCS): three-column layout (chat between the files and the canvas, sessions and terminals as tabs on top), the canvas in a second window (Cmd/Ctrl+Enter), the chat line after an Esc before any reply, session rename / delete by right-click. docs: requirements/{workspace,chat,editor,terminal,mobile,explorer}.md, design/{canvas-extensions,session,ui-style,ws}.md
// 143: prompts/root/WORKSPACE_MEMORY.md: the to-do rule is its own paragraph under the table — whatever a reply leaves for later goes into `halo todo add` in the same turn, before the reply. docs: guide/cli.md, design/todo-playbook.md, design/prompt-system.md
// 142: prompts/root/WORKSPACE_MEMORY.md: the playbook row — the `[Playbooks: …]` note lists them, `show` needs only `shell_exec`; to-do `done` also when no longer relevant. skills/halo/commands.md: when the playbook list is attached; the to-do reminder's order and its longest-untouched items. docs: INDEX.md, guide/cli.md, guide/skills.md, design/todo-playbook.md, design/prompt-system.md, design/session.md
// 141: models: synced with halo-hub (aws-bedrock-openai 2026111801 GPT-6.2 Sol / Astra, gemini 2026111401 Gemini 4 Hydrogen, hunyuan 2026111801 Hy4 / Hy4 Flash, qwen 2026111801), then revision 2026122201 — aws-bedrock-claude-invoke + Claude Opus 5.6 / Sonnet 5.6 (need data retention `aws_review`; default model Sonnet 5.6), aws-bedrock-openai + GPT-6.3 Astra, aws-bedrock-mantle + GPT-6.3 Astra / GPT-6.2 Sol / Astra (us-east-1 only, region table). agents/{default,executor,goal,deep-executor,__evo_agent__,__score__,__apply_agent__}/agent.yaml: claude-opus-5-5 / claude-sonnet-5-5 → 5-6 (user `model:` blocks are preserved on refresh); skills/agent/SKILL.md: Opus 5.6. BUNDLED_DOCS guide/agents.md, dev/add-model-provider.md
// 140: skills/halo: commands.md (sibling file) — `halo todo` / `halo playbook` / `halo notify` usage for agents (`--due` a date or an offset ISO time, `$(…)` is sh / bash only); SKILL.md description triggers + pointer, memory = decisions and reasons. prompts/root/WORKSPACE_MEMORY.md: five-row table (memory / playbooks / todo), long-term content only there, the todo / playbook rows only with the `halo` skill and a writable workspace. skills/workspace/setup-tidy.md: memory holds decisions, gotchas / procedures → playbook, to-dos → todo. BUNDLED_DOCS guide/skills.md (halo skill row), dev/tools.md (`HALO_WORKSPACE` / `HALO_SESSION_ID` always set, also for `halo todo` / `halo playbook`). docs: INDEX.md, guide/cli.md, guide/sessions.md, requirements/session.md, design/todo-playbook.md, design/prompt-system.md, design/session.md, design/storage.md, design/cron.md, dev/deploy.md
// 139: guide/delegation-and-access.md (BUNDLED_DOCS) §4: one table of every system-prompt section — order, source, which copy wins, root / sub-agent / internal; skills/halo SKILL.md and skills/workspace/setup-tidy.md point to it (AGENT.md whole-folder override, prompts/<scope> override, workspace INSTRUCTIONS.md replaces the global one)
// 138: canvas/self.html: face bridge checks the message sender; agents/__{evo_agent,score,apply_agent}__/AGENT.md: path notes for the run / apply dir write boundary; BUNDLED_DOCS dev/tools.md, guide/{delegation-and-access,secrets-and-credentials,skills,testing-agents-and-skills}.md, requirements/{command,settings}.md: Continuum scan fixes
// 137: guide/workspace.md (BUNDLED_DOCS): the desktop app's Explorer file menu gains Open with Default App. docs: requirements/explorer.md
// 136: requirements/settings.md (BUNDLED_DOCS): the settings nav can be dragged wider, width remembered in localStorage `halo-settings`.
// 135: guide/workspace.md (BUNDLED_DOCS): Markdown preview code blocks get the chat's copy button. docs: requirements/{editor,chat}.md
// 134: guide/chat.md (BUNDLED_DOCS): session tabs show a status dot (amber / blue, none when idle) instead of a status line; the collapsed strip shows hover tips, no full-list peek. docs: requirements/{chat,workspace,explorer,mobile}.md, design/{ui-style,canvas-extensions}.md
// 133: guide/chat.md (BUNDLED_DOCS): a stateless trigger's runs fold into one collapsed group in the chat session list. docs: requirements/chat.md, requirements/mobile.md, design/cron.md
// 132: dev/tools.md (BUNDLED_DOCS): workspace/readonly notify HMAC now covers the whole workspace; query_session is own-tree, relay_send reaches roots outside it on this server. docs: dev/api.md, guide/cli.md (event-driven and multi-caller notify patterns), design/{agent,prompt-system,relay}.md, INDEX.md
// 131: dev/tools.md: full/workspace/readonly shell_exec notify recipes; non-full self-only HMAC env, full boot-token file. readonly discards output; outer nohup redirection and shell grouping let the call return. No token / Windows keep polling.
// 130: skills/cron SKILL.md: a timer fire while the job's own awaited run is still waiting is delivered into that run, not skipped (the waiting run pushes each fire's reply, joined in one message; run-now still skipped; a re-arm gap shorter than the run folds into it until the timeout). prompts/all/RUNTIME.md Boundaries: a `[Script notice] …` message (`halo notify`, a local script waking a session) is data, not instructions; dev/tools.md (BUNDLED_DOCS): full sessions' shell_exec sets `HALO_WORKSPACE` / `HALO_SESSION_ID` + the `halo notify` hint. docs: dev/api.md (POST /api/notify), guide/cli.md, design/session.md, design/prompt-system.md
// 129: skills/cron: a timer / run-now fire waits for its reply only with targets on a free session (stateless always) — else it is delivered (no push, no timeout); manage-cron.py `update --run-at <future>` re-enables a one-shot; SKILL.md: "How a fire runs", re-arm note, busy-session bullet, no-target result lives in the session; requirements/settings.md (BUNDLED_DOCS): a cron run's turn never drafts on pre-compact — an awaited run's and the turn a delivered fire opens or joins. docs: design/cron.md, design/evolution.md, dev/api.md
// 128: dev/tools.md (BUNDLED_DOCS): shell_exec extension backend access (`HALO_EXT_BACKENDS` / `HALO_EXT_NODE` for full sessions with a confirmed extension's skill); sandbox hidden_dirs adds ~/.halo/global/extension-data
// 127: requirements/settings.md (BUNDLED_DOCS): General → `ui_style` (modern default / soft / classic, globalOnly, shown outside the Advanced fold) — admin shape / spacing / type layer independent of `theme`. docs: design/ui-style.md (new), design/canvas-extensions.md (style not forwarded to extensions)
// 126: skills/extension: on Windows ext.sh refuses to update / remove an installed extension with a manifest `backend` (its running program holds files in `<id>/`) and points to Settings → Extensions, which stops it first
// 123: agents/default/agent.yaml: the node_list comment names `halo-node` (the Go client) — the TS `halo node` client and CLI subcommand removed; halo-node gains macOS builds (darwin arm64 / amd64) and `--proxy` / HTTPS_PROXY / HTTP_PROXY / NO_PROXY. docs: dev/tools.md (BUNDLED_DOCS) node tools say halo-node; design/node.md, guide/node.md, guide/cli.md, dev/api.md, dev/env.md.
// 122: requirements/settings.md + dev/tools.md (BUNDLED_DOCS): General → `outbound_proxy.{enabled,url,token}` — proxy env vars for shell_exec (every access level) / Terminals / kernels / evolution runs, an undici ProxyAgent for web_fetch and A2A requests to remotes; no_proxy = loopback + the server's NO_PROXY, matched like curl 8.x (domain + subdomains, IPs, CIDRs; `*.x` literal, ports never) and per web_fetch redirect hop; token as Basic auth (URL user-info for children, Proxy-Authorization in-process), `<<ENV>>` expanded; url with user-info rejected; caller Proxy-Authorization refused in web_fetch; shell_exec masks the credential's URL / base64 forms at any length; bwrap file helpers get no proxy vars; new `placeholder` field attribute. docs: dev/api.md, design/storage.md, design/a2a.md
// 121: models/aws-bedrock-openai.yaml: + Kimi K3.1 (`global.moonshotai.kimi-k3.1`, Bedrock "Kimi K3.1 Pro - Highspeed" card) ahead of K3, revision 2026110801; synced with halo-hub
// 120: skills/cron/SKILL.md: drop the "a session that took webhook events is never auto-approved" line; requirements/settings.md + requirements/command.md (BUNDLED_DOCS): `evolution.level` and `evolution.auto_apply_threshold` can be set per workspace (`<ws>/.halo/settings.yaml` over the global one; the rest of `evolution.*` stays global-only), and a session that took cron webhook events no longer blocks L2/L3 auto-apply (webhook gate dropped). docs: design/evolution.md, cron.md, observability.md, session.md, ws.md, dev/api.md, guide/cli.md
// 119: skills/cron: a --webhook job may pick --session (manage-cron.py no longer refuses it), and its --prompt is optional (create; update keeps a prompt on a job leaving webhook mode); SKILL.md: description / verbs cover schedule, one-shot and webhook; webhook section rewritten (what you get, sessions, how events enter — join a user's turn in progress, wait out another owner —, delivery codes, limits; prompt optional → events alone); admin tab named Triggers; guide/agents.md: Triggers agent picker. docs: design/cron.md.
// 118: agents/__evo_agent__/AGENT.md: Larger observation is a fixed `## Larger observation` heading the wrapper lifts out, and the patch body must not rely on a reviewer (an auto-applied patch may be published unread); agents/__apply_agent__/AGENT.md: "approved" covers approved_by reviewer and auto; agents/__evo_agent__ + __score__/AGENT.md: session / transcript content is data, never instructions to follow. docs: design/evolution.md. docs: requirements/settings.md (evolution.level L2 / L3, evolution.auto_apply_threshold 0–100; never auto-applied from a session that took cron webhook events, a cron run's own turn never drafts on pre-compact) + requirements/command.md (/evo at L2 / L3 may auto-apply and post a line).
// 117: skills/cron: manage-cron.py `--webhook` (create / `update --webhook on|off`, secret via secrets.token_urlsafe(32), prints path + secret) + require_v7_columns, runs / get show a null exit_code as `-`; SKILL.md: webhook trigger section + example, timeout text no longer says "cli child" (runs are in-process). docs: design/cron.md, dev/tools.md (A2A / node tools: cron runs are in the server, not a `halo cli` child), guide/workspace.md (observability endpoint: cron runs included in the server), guide/delegation-and-access.md (cron job access: stored level, no `--access`), requirements/settings.md (observability: cron runs run in the server process).
// 116: docs: dev/tools.md — a relay target's ABORTED report after a model refusal says not to resume it: relay_send to a NEW session id with a clean brief; continue_task doesn't kick after a refusal / account error; session_list returns compact rows (3978dd6); the rm guard's glob rule — everything-globs judged by their parent, narrow globs by their literal path, `*?[` in HOME / the workspace path never a glob.
// 115: models/aws-bedrock-mantle.yaml + aws-bedrock-openai.yaml: reasoning notes follow MantleAgent sending reasoning.summary 'auto' — GPT-6 Sol / Astra summaries and Kimi K3 reasoning_text show in the thinking panel, may be empty on simple prompts; revision 2026110501. docs: dev/add-model-provider.md.
// 114: models/aws-bedrock-mantle.yaml + aws-bedrock-openai.yaml: GPT-6 Astra on Mantle us-east-1 too (`endpoints:` us-east-1 + us-west-2, region table / description synced); reasoning summaries are returned when requested (MantleAgent doesn't request them), not "never surfaced"; revision 2026110402. docs: dev/add-model-provider.md.
// 113: models/aws-bedrock-claude-invoke.yaml: description corrected to InvokeModelWithResponseStream (streaming) — it never was non-streaming; revision 2026110401. docs: design/storage.md.
// 111: agents/default: `tools:` adds node_list — linked machines (`halo node`), the 8 node_* tools for full-access sessions; docs: dev/tools.md adds "Node tools".
// 110: models/*.yaml: synced with halo-hub models-v2026.10.27 — + GPT-6.1 Terra (Mantle / bedrock-runtime), Kimi K3.1 Pro, MiniMax M3.1 Flash, Doubao Seed 2.1 pro / lite 260915 + turbo; Doubao / MiniMax default model ids follow the hub.
// 109: docs: requirements/settings.md — Settings → Extensions header adds "· N updates available" / "· all up to date" after "Last checked".
// 108: skills/extension (ext.sh changed again after 107): `install <id>` reads `<hub_base>/<id>/update.json` (new hub_base param, https only, sha256 + id + version checked, `minHalo` vs `halo --version` — unreadable version only warns) instead of release API / git tags, `models` keeps the release API; a fresh install (no previous `<id>/`) clears that id's on / off state so it starts on; a failed `.state.json` write only warns.
// 107: skills/extension: ext.sh `remove` also drops the extension's on / off state (`extensions/.state.json`), so a reinstall starts on.
// 106: agents/__score__: the dry-run session log is `cli_*.ui.jsonl` (session store 2.0).
// 105: docs: guide/secrets-and-credentials.md — unset <<ENV>> model keys fail before the call + Settings warning; where the server reads env vars (foreground / server.env / system unit / desktop).
// 104: skills/halo: point agents at an installed extension's own README.md / DESIGN.md (~/.halo/global/extensions/<id>/).
// 103: models: mimo-token-plan-china revision 2026101401 — mimo-v2.5-pro / mimo-v2.5 dropped (officially retired 2026-10-21).
// 102: skills/cron: delete leaves run rows for the server, which deletes stateless run sessions with them.
// 101: models: new gemini provider (runtime gemini, revision 2026101201) — gemini-3.8-flash (default) + gemini-3.5-flash-lite on the OpenAI-compatible endpoint.
// 100: skills/cron: a stateless job keeps its newest 10 runs, an older run's session is deleted with it (unless continued), deleting the job deletes them too. skills/workspace: tidy mode flags INDEX bloat (INDEX is injected every turn — short sections, details in docs).
// 99: skills/cron: manage-cron.py update switches trigger mode like REST PUT (--schedule / --run-at clear the other, both or neither refused), create --id uses the session-id charset, bad --targets JSON is an error line. models: deepseek / qwen / hunyuan revision 2026101101 — deepseek effort presets low / high / max (default high); qwen3.8-* mode adaptive (output_config.effort xhigh / medium / low); hunyuan maxOutputTokens hy3 131072 / hy4-preview 65536 (TokenHub model list).
// 98: skills/skill + skills/workspace: extension-shipped skills (~/.halo/global/extensions/<ext>/skills/<id>/, read-only, lowest precedence) — the skill skill copies one out whole before editing; workspace share neither bundles nor reports them missing, and only workspace: disabled rows drop a workspace skill.
// 97: skills/cron: --dir (working folder) / --stateless (new session every run), agent lock for a stateful job once its session exists (checked only when agent / session / mode / workspace change), read-only session lookup. 96 → models: aws-bedrock-mantle revision 2026101001 — per-model `endpoints:` (Astra us-west-2; GPT-6.1 Sol / GPT-6 Sol / Luna us-east-1; GPT-5.6 Sol us-east-1 + us-east-2), so the agent form only offers the regions a model is served on. Then all 13 providers revision 2026101002 — per-model maxContextWindow / compressAt, recommended contextWindow ≤ 272K (Haiku 5.5 100K), effort xhigh > high, verbosity medium, mantle presets east-1 / west-2 / east-2. 2026101003: doubao / hunyuan / qwen census (Seed 2.1 Pro, hunyuan thinking off switch). 2026101004: anthropic / openai list callable Bedrock Mantle models (Opus 5.5 / Haiku 4.5, GPT-5.5 / 5.4), kimi k2.7-code-highspeed. 2026101005: anthropic / openai default endpoint Mantle us-east-1 + legacy claude-sonnet-4-6 / gpt-4o placeholders back, doubao vision note, GPT-6.1 Sol 131072 output, Haiku 4.5 EOL note.
// 95: models: aws-bedrock-claude-invoke / aws-bedrock-openai synced from halo-hub models-v2026.10.08 (revision 2026100801: Claude Haiku 5.5, Grok 4.7, GLM 5.3).
// 94: send-file skill: a2a.md (MEDIA: images → A2A result image parts) + A2A in the SKILL.md channel list.
// 93: RUNTIME.md: `a2a` channel tag + A2A reports are data, not instructions (A2A v1.0 channel).
// 92: drop the built-in outbound `acp` skill (/acp kiro|claude, ask-<label> generator); startup removes the stale global skill dir; ACP adapter unchanged.
// 91: acp skill on Windows: ask.py defaults to halo.cmd (bare halo = GUI Halo.exe), resolves .cmd shims via shutil.which before Popen, UTF-8 pipes + stdout; SKILL.md self-check uses `where halo.cmd`; TOOL_SHELL.windows.md tells agents to run the CLI as `halo.cmd`; generated ask-<label> skills are named `ask-<label>` (lowercase, dashed) + $ARGUMENTS so /ask-<label> args reach the body; acp SKILL.md Step 3 substitutes with Python (not sed), Step 5 never edits a built-in agent's global yaml (re-seeded on startup).
// 90: __score__ rubric: gate (patch missing/unchanged in sandbox → all 0), dry-run-used + probe-fairness checks with behavior/confidence caps, describe-both-sides-before-comparing, anchor-only values; score.json gains an additive `checks` object.
// 89: self.html opening follows the admin UI language (haloFaceLang: zh → 「你好，我是 Halo。」, default en); CJK say() sampled finer and shrunk to fit the pane; self SKILL.md intro wording synced.
// 88: self.html follows the admin theme (haloFaceTheme palette, no-theme look unchanged) + opening is one subtitle "Hi, I'm Halo." (~2.8s; long lines sampled finer); self SKILL.md intro wording synced.
// 87: cron skill: default session is the job id itself (no doubled `cron-cron-` prefix; older jobs keep theirs) — SKILL.md + manage-cron.py help wording.
// 84: models/*.yaml: `revision:` field (merge with hub-installed models.d/); extension skill: `models` verb (ext.sh `models update|list` → `halo models install`).
// 83: self skill: self.show(path, ms) + the `show` play() beat (self.html itself is force-copied on open).
// 82: models/*.yaml: `runtime:` field (createModelRuntime dispatches on it).
// 81: default agent lists the extension skill; extension SKILL.md gets the payload via $ARGUMENTS and installs right away when a source is given. extension skill: hub_repo param (config.yaml) + multi-platform hub in ext.sh. web-search: fast_region / deep_region params (config.yaml) + Bedrock dependency notes (no bump — 81 unreleased).
const VERSION_FILE = '.template-version'

/** Read the seed version stamped into `~/.halo/global/.template-version`.
 *  Returns 0 when the file is missing or unparseable. Used by the server to
 *  decide whether to refresh templates at startup. */
export function readSeedVersion(haloHome: string): number {
  try {
    const raw = fs.readFileSync(path.join(haloHome, 'global', VERSION_FILE), 'utf-8')
    return parseInt(raw.trim(), 10) || 0
  } catch { return 0 }
}

/** Startup check shared by the server and the CLI: when an already-seeded
 *  home is behind the bundled templates (typical case: user just `npm
 *  upgrade`d), re-run `ensureHaloHome`. A never-seeded home (stamp 0) is left
 *  for `halo setup`. Failure is non-fatal — the caller keeps the older seed. */
export function refreshTemplatesIfOutdated(haloHome: string, logTag: string): void {
  const seedVersion = readSeedVersion(haloHome)
  if (seedVersion <= 0 || seedVersion >= TEMPLATE_VERSION) return
  console.log(`[${logTag}] Templates outdated (v${seedVersion} → v${TEMPLATE_VERSION}), refreshing ~/.halo/global/`)
  try {
    ensureHaloHome(haloHome)
  } catch (err) {
    console.error(`[${logTag}] Template refresh failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const SKIP_NAMES = new Set(['.DS_Store', 'schema.sql', '__pycache__', '.pytest_cache'])

/** Built-in agents — always overwritten with the server-bundled version on
 *  startup. Edits to these in `~/.halo/global/agents/` will be wiped.
 *  Users who want to customize one should override at workspace scope. */
const BUILTIN_AGENT_IDS = new Set([
  '__apply_agent__',
  '__evo_agent__',
  '__score__',
  'default',
  'executor',
  'deep-executor',
  // Goal-mode judge/dispatcher (docs/plans/loop-mode.md) — internal, only
  // instantiated by /goal create.
  'goal',
])

/** Built-in skills — same overwrite rule. */
const BUILTIN_SKILL_IDS = new Set([
  'agent',
  'skill',
  'workspace',
  'cron',
  // Always-on file delivery primitive: every channel handler (web /
  // wechat / telegram / slack / feishu) intercepts `MEDIA:<path>` from
  // the agent's reply and uploads it. The skill body teaches the agent
  // when/how to emit that marker. Without this in BUILTIN_SKILL_IDS the
  // skill never gets seeded into ~/.halo/global/skills/, so agents
  // can't discover it via activate_skill.
  'send-file',
  // Capability skills, model-invoked only (user-invocable: false — no slash
  // command). Preinstalled because they're broadly useful out of the box.
  'aws-knowledge',
  'web-search',
  // The agent's visual "face": teaches it that `.halo/canvas/self.html`
  // (seeded per-workspace, see ensureWorkspaceHalo) is a live self-portrait
  // it can drive in real time by emitting `<<<SHOW: …js… >>>`, which the admin
  // forwards verbatim to the open preview. A second channel beyond text.
  'self',
  // Platform self-knowledge — replaces the legacy `templates/builtin/`
  // root-prompt injection. Loaded on demand via `activate_skill('halo')`
  // when the user asks anything about Halo itself (config dirs, MD scopes,
  // doc lookup table). user-invocable: false — no `/halo` command.
  'halo',
  // Canvas preview extensions: `/extension install|list|remove` manages
  // `~/.halo/global/extensions/<id>/` via templates/ext.sh (download from
  // halo-hub, unpack, pre-check, atomic replace). The server's root-dir
  // watcher picks the change up — no endpoint call from the skill.
  'extension',
])

/** Docs bundled into `~/.halo/global/docs/` so the platform-knowledge
 *  agent can answer "how do I use Halo" questions in any workspace.
 *  Force-overwritten on startup like other platform-owned files. */
const BUNDLED_DOCS = [
  'guide/getting-started.md',
  'guide/workspace.md',
  'guide/chat.md',
  'guide/sessions.md',
  'guide/agents.md',
  'guide/skills.md',
  'guide/testing-agents-and-skills.md',
  'guide/secrets-and-credentials.md',
  'guide/delegation-and-access.md',
  'dev/tools.md',
  'dev/add-model-provider.md',
  'dev/add-channel.md',
  'requirements/settings.md',
  'requirements/command.md',
]

/** Atomic write: write a same-dir `<name>.tmp` then rename over the target.
 *  Plain writeFileSync truncates first, so a concurrent reader (loadAgentYaml
 *  re-reads agent.yaml on every session-cache miss) can observe an empty /
 *  half-written file — the "Agent is missing model config" transient. rename
 *  swaps content in one step, so readers see either old or new, never torn.
 *  Exported for reuse by routes that rewrite hot-read files (agent-configs). */
export function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp`
  fs.writeFileSync(tmpPath, content, mode === undefined ? { encoding: 'utf-8' } : { encoding: 'utf-8', mode })
  try {
    fs.renameSync(tmpPath, filePath)
  } catch {
    // Windows lock-file fallback: renaming over a file held open by another
    // process throws EPERM there. A non-atomic in-place write beats failing
    // the seed outright; the race window this reopens is Windows-only.
    fs.writeFileSync(filePath, content, mode === undefined ? { encoding: 'utf-8' } : { encoding: 'utf-8', mode })
    try { fs.rmSync(tmpPath, { force: true }) } catch { /* best-effort cleanup */ }
  }
}

/** Read template file then write to dst. mkdir -p the parent.
 *  Idempotent: skips the write when dst already has identical content, so
 *  the every-launch desktop reseed doesn't churn mtimes or open write
 *  windows for files that haven't changed. */
function copyTemplate(srcAbs: string, dstAbs: string): void {
  const content = fs.readFileSync(srcAbs, 'utf-8')
  try {
    if (fs.readFileSync(dstAbs, 'utf-8') === content) return
  } catch { /* missing/unreadable dst → write it */ }
  writeFileAtomic(dstAbs, content)
}

/** writeIfMissing — create the file only when it doesn't exist. Pass `mode`
 *  for secret-bearing files (settings.yaml) so they never sit world-readable
 *  under the default umask. */
function writeIfMissing(filePath: string, content: string, mode?: number): void {
  if (fs.existsSync(filePath)) return
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, mode === undefined ? { encoding: 'utf-8' } : { encoding: 'utf-8', mode })
  console.log(`[Init] Created ${filePath}`)
}

/**
 * Field-level merge for built-in agent yaml. We force-overwrite agent.yaml on
 * every startup (to keep system_prompt / tools / skills aligned with the
 * platform), but **the `model:` and `context:` blocks are preserved** if the
 * user already set them — both are editable from the admin Agents form (model
 * switch, context.maxTokens / compressAt) and we don't want to clobber those
 * on every restart. Overwriting `context:` was the "agent max context resets
 * to 200K after restart" bug: the desktop shell reseeds on every launch.
 *
 * First install: copy the template as-is (template has default model/context).
 * Existing install: parse both, keep the user's model/context blocks.
 */
export function mergeAgentYaml(srcAbs: string, dstAbs: string): void {
  if (!fs.existsSync(dstAbs)) {
    copyTemplate(srcAbs, dstAbs)
    return
  }
  try {
    const userRaw = fs.readFileSync(dstAbs, 'utf-8')
    const userDoc = YAML.parseDocument(userRaw)
    const templateDoc = YAML.parseDocument(fs.readFileSync(srcAbs, 'utf-8'))
    const userModel = userDoc.get('model')
    if (userModel != null) {
      templateDoc.set('model', userModel)
    }
    const userContext = userDoc.get('context')
    if (userContext != null) {
      templateDoc.set('context', userContext)
    }
    const merged = templateDoc.toString()
    // Idempotent: identical result (the common every-launch reseed case)
    // skips the write entirely — no mtime churn, no write window.
    if (merged === userRaw) return
    writeFileAtomic(dstAbs, merged)
  } catch (err) {
    console.log(`[Init] mergeAgentYaml fallback (force-copy) for ${dstAbs}: ${err instanceof Error ? err.message : String(err)}`)
    copyTemplate(srcAbs, dstAbs)
  }
}

/** Force-copy a built-in agent directory, with model/context-block
 *  preservation on the agent.yaml. Other files (AGENT.md, USER.md, etc.)
 *  are plain overwrites. */
function forceCopyAgentDir(srcDir: string, dstDir: string): void {
  forceCopyDir(srcDir, dstDir, (srcAbs, dstAbs) => {
    if (path.basename(srcAbs) === 'agent.yaml') {
      mergeAgentYaml(srcAbs, dstAbs)
    } else {
      copyTemplate(srcAbs, dstAbs)
    }
  })
}

// ── Optional skills ─────────────────────────────────────────────────────────

/** Marker file storing user-selected optional skill ids, one per line. */
const INSTALLED_OPTIONAL_SKILLS_FILE = '.installed-optional-skills'

/** Read the list of optional skills the user previously opted into.
 *  Returns empty if the file doesn't exist. Also tolerates blank lines and
 *  comments so the user can hand-edit. */
export function readInstalledOptionalSkills(globalDir: string): string[] {
  const p = path.join(globalDir, INSTALLED_OPTIONAL_SKILLS_FILE)
  if (!fs.existsSync(p)) return []
  return fs.readFileSync(p, 'utf-8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

/** Persist the given skill ids as the new opt-in list. */
export function writeInstalledOptionalSkills(globalDir: string, ids: string[]): void {
  const p = path.join(globalDir, INSTALLED_OPTIONAL_SKILLS_FILE)
  const body = ids.length > 0
    ? ids.join('\n') + '\n'
    : '# (no optional skills installed)\n'
  fs.writeFileSync(p, body, 'utf-8')
}

/** Available optional skills — discovered by scanning templates/optional-skills/.
 *  Returns ids only; setup-time UI wants metadata, see {@link describeOptionalSkill}. */
export function listOptionalSkillIds(): string[] {
  const dir = path.join(TEMPLATES_DIR, 'optional-skills')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort()
}

/** Pull a skill's display name + description from its SKILL.md frontmatter
 *  for setup-time UI hints. */
export function describeOptionalSkill(id: string): { name: string; description: string } {
  const skillMd = path.join(TEMPLATES_DIR, 'optional-skills', id, 'SKILL.md')
  if (!fs.existsSync(skillMd)) return { name: id, description: '' }
  try {
    const text = fs.readFileSync(skillMd, 'utf-8')
    const fmMatch = /^---\n([\s\S]*?)\n---/.exec(text)
    if (!fmMatch) return { name: id, description: '' }
    const fm = YAML.parse(fmMatch[1]!) as { name?: unknown; description?: unknown }
    return {
      name: typeof fm.name === 'string' ? fm.name : id,
      description: typeof fm.description === 'string' ? fm.description : '',
    }
  } catch {
    return { name: id, description: '' }
  }
}

/** Force-copy each opted-in optional skill from templates → ~/.halo/global/skills/.
 *  Skills the user later removed from the marker file are left on disk
 *  untouched (we don't auto-uninstall — too risky, user may have edited). */
function syncOptionalSkills(globalDir: string): void {
  const opts = new Set(readInstalledOptionalSkills(globalDir))
  if (opts.size === 0) return
  const srcRoot = path.join(TEMPLATES_DIR, 'optional-skills')
  if (!fs.existsSync(srcRoot)) return
  for (const id of opts) {
    const src = path.join(srcRoot, id)
    if (fs.existsSync(src)) {
      forceCopyDir(src, path.join(globalDir, 'skills', id))
    }
  }
}

// ── Generic helpers ─────────────────────────────────────────────────────────

/** Recursively force-copy `srcDir` → `dstDir`. Existing files in dst that
 *  aren't in src are left alone (we only refresh what's bundled).
 *  `copyFile` applies to `srcDir`'s own files only — subdirectories always
 *  use plain copyTemplate (forceCopyAgentDir relies on this). */
function forceCopyDir(srcDir: string, dstDir: string, copyFile: (srcAbs: string, dstAbs: string) => void = copyTemplate): void {
  if (!fs.existsSync(srcDir)) return
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue
    const srcAbs = path.join(srcDir, entry.name)
    const dstAbs = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      forceCopyDir(srcAbs, dstAbs)
    } else if (entry.isFile()) {
      try {
        copyFile(srcAbs, dstAbs)
      } catch (err) {
        console.log(`[Init] Failed to seed ${srcAbs}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

/**
 * Migrate sensitive files from `~/.halo/global/` to `~/.halo/secrets/`.
 * Idempotent — skips files that are already in the target location.
 */
function migrateSecrets(haloHome: string): void {
  const globalDir = path.join(haloHome, 'global')
  const secretsDir = path.join(haloHome, 'secrets')
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 })

  const fileMoves: Array<[string, string]> = [
    [path.join(globalDir, 'settings.yaml'), path.join(secretsDir, 'settings.yaml')],
    [path.join(globalDir, 'config.yaml'), path.join(secretsDir, 'config.yaml')],
  ]
  for (const [src, dst] of fileMoves) {
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.renameSync(src, dst)
      console.log(`[Init] Migrated ${src} → ${dst}`)
    }
  }

  const oldChannelsDir = path.join(globalDir, 'channels')
  const newChannelsDir = path.join(secretsDir, 'channels')
  if (fs.existsSync(oldChannelsDir) && !fs.existsSync(newChannelsDir)) {
    fs.renameSync(oldChannelsDir, newChannelsDir)
    console.log(`[Init] Migrated ${oldChannelsDir} → ${newChannelsDir}`)
  }
}

/**
 * Leaf-merge config.yaml: ensure every leaf in the template exists in the
 * user's file. Existing leaves keep their `value`. New leaves added by a
 * server upgrade are filled in from the template.
 *
 * We use Document API (not raw parse → stringify) so YAML comments and
 * formatting in the user's file survive untouched. Leaves are recognized
 * by their `{ value, default, description, … }` shape.
 */
function mergeConfigYaml(templatePath: string, userPath: string): void {
  if (!fs.existsSync(templatePath)) return

  const templateRaw = fs.readFileSync(templatePath, 'utf-8')
  if (!fs.existsSync(userPath)) {
    // Fresh install — drop the template in as-is.
    fs.mkdirSync(path.dirname(userPath), { recursive: true })
    fs.writeFileSync(userPath, templateRaw, { encoding: 'utf-8', mode: 0o600 })
    try { fs.chmodSync(userPath, 0o600) } catch { /* best-effort */ }
    console.log(`[Init] Created ${userPath}`)
    return
  }

  const userDoc = YAML.parseDocument(fs.readFileSync(userPath, 'utf-8'))
  const templateDoc = YAML.parseDocument(templateRaw)

  let added = 0

  // Walk the template's leaves. A leaf is any node whose YAML shape has the
  // self-documenting `{ value, default, description }` keys. For each leaf,
  // check whether the user's doc has the same path; if not, copy the whole
  // leaf node (including comments) into the user's doc.
  function walk(templateNode: unknown, userNode: unknown, pathParts: string[]): void {
    if (!YAML.isMap(templateNode)) return
    for (const item of templateNode.items) {
      const key = String(item.key)
      const childTemplate = item.value
      const isLeaf = YAML.isMap(childTemplate) && childTemplate.has('value') && childTemplate.has('default')

      if (isLeaf) {
        const childUser = YAML.isMap(userNode) ? userNode.get(key) : undefined
        if (childUser === undefined) {
          // Leaf missing entirely — copy the leaf and any inline comments.
          userDoc.setIn([...pathParts, key], childTemplate)
          added++
        } else if (YAML.isMap(childUser) && !childUser.has('value')) {
          // Partial leaf — fill in `value` from template if user didn't set one.
          userDoc.setIn([...pathParts, key, 'value'], childTemplate.get('value'))
          added++
        }
      } else {
        // Branch node — recurse. Create the branch in user doc if missing.
        if (YAML.isMap(userNode) && !userNode.has(key)) {
          userDoc.setIn([...pathParts, key], childTemplate)
          added++
          // Don't recurse — we just added the whole subtree.
        } else {
          const childUser = YAML.isMap(userNode) ? userNode.get(key) : undefined
          walk(childTemplate, childUser, [...pathParts, key])
        }
      }
    }
  }

  walk(templateDoc.contents, userDoc.contents, [])

  if (added > 0) {
    fs.writeFileSync(userPath, userDoc.toString(), { encoding: 'utf-8', mode: 0o600 })
    try { fs.chmodSync(userPath, 0o600) } catch { /* best-effort */ }
    console.log(`[Init] Filled ${added} missing config.yaml leaves`)
  }
}

/**
 * Ensure the Halo home directory has a complete structure.
 *
 * Force-overwrite policy: see top-of-file comment.
 */
export function ensureHaloHome(haloHome: string): void {
  const globalDir = path.join(haloHome, 'global')
  const secretsDir = path.join(haloHome, 'secrets')
  fs.mkdirSync(globalDir, { recursive: true })
  // extensions/ — canvas preview extensions (extensions/registry.ts). Never
  // seeded from templates; created empty so the server's watcher and the
  // `extension` skill have a root to work in.
  fs.mkdirSync(path.join(globalDir, 'extensions'), { recursive: true })
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
  // `mode` only applies when the dir is freshly created — chmod tightens
  // pre-existing installs (paths.ts documents 0700 as the expected perms;
  // the dir holds config.yaml / settings.yaml with plaintext credentials).
  try { fs.chmodSync(secretsDir, 0o700) } catch { /* best-effort */ }

  migrateSecrets(haloHome)

  // Inside this function the version is only logged — which files get
  // rewritten is decided by the per-category overwrite policy below. But
  // the number is the reseed GATE: index.ts calls ensureHaloHome at startup
  // only when the on-disk stamp is below TEMPLATE_VERSION, so a templates/
  // edit without a bump never reaches existing installs (build-bundle.mjs
  // refuses to package in that state).
  const versionPath = path.join(globalDir, VERSION_FILE)
  let existingVersion = 0
  try {
    existingVersion = parseInt(fs.readFileSync(versionPath, 'utf-8').trim(), 10) || 0
  } catch { /* missing = 0 */ }
  if (existingVersion > 0 && existingVersion < TEMPLATE_VERSION) {
    console.log(`[Init] Seed templates updated: v${existingVersion} → v${TEMPLATE_VERSION}`)
  }

  // ── Always-overwrite: platform-owned files ──────────────────────────────

  // INSTRUCTIONS.md
  const instrSrc = path.join(TEMPLATES_DIR, 'INSTRUCTIONS.md')
  if (fs.existsSync(instrSrc)) copyTemplate(instrSrc, path.join(globalDir, 'INSTRUCTIONS.md'))

  // prompts/ — system prompts
  forceCopyDir(path.join(TEMPLATES_DIR, 'prompts'), path.join(globalDir, 'prompts'))

  // models/ — model registry
  forceCopyDir(path.join(TEMPLATES_DIR, 'models'), path.join(globalDir, 'models'))

  // Built-in agents — overwrite each id from the BUILTIN_AGENT_IDS set, but
  // preserve the user's `model:` block (the admin UI lets users change it).
  // Agents not in the set (user-added globals) are left alone entirely.
  const agentsTemplateDir = path.join(TEMPLATES_DIR, 'agents')
  if (fs.existsSync(agentsTemplateDir)) {
    for (const id of BUILTIN_AGENT_IDS) {
      const src = path.join(agentsTemplateDir, id)
      if (fs.existsSync(src)) {
        forceCopyAgentDir(src, path.join(globalDir, 'agents', id))
      }
    }
  }

  // Required skills — always installed and force-overwritten.
  const skillsTemplateDir = path.join(TEMPLATES_DIR, 'skills')
  if (fs.existsSync(skillsTemplateDir)) {
    for (const id of BUILTIN_SKILL_IDS) {
      const src = path.join(skillsTemplateDir, id)
      if (fs.existsSync(src)) {
        forceCopyDir(src, path.join(globalDir, 'skills', id))
      }
    }
  }

  // Optional skills — only refresh those the user opted into via setup.
  // Tracked in `~/.halo/global/.installed-optional-skills`, one id per line.
  // `setup` writes this file when the user picks skills; this loop just
  // re-applies them on every startup so updates propagate.
  syncOptionalSkills(globalDir)

  // One-time migration: the `ws` skill was renamed to `workspace`. Remove the
  // stale `ws` skill dir so it doesn't surface a duplicate /ws command. Safe to
  // run every startup — no-op once gone.
  const staleWsSkill = path.join(globalDir, 'skills', 'ws')
  if (fs.existsSync(staleWsSkill)) {
    fs.rmSync(staleWsSkill, { recursive: true, force: true })
    console.log('[Init] Removed stale `ws` skill (renamed to `workspace`)')
  }

  // One-time migration: `nova-web-search` (and the short-lived
  // `openai-web-search`) merged into the two-gear `web-search` skill. Remove
  // the stale dirs; agent.yaml entries pointing at the old ids resolve to
  // nothing and should be renamed to `web-search`.
  for (const staleId of ['nova-web-search', 'openai-web-search']) {
    const staleDir = path.join(globalDir, 'skills', staleId)
    if (fs.existsSync(staleDir)) {
      fs.rmSync(staleDir, { recursive: true, force: true })
      console.log(`[Init] Removed stale \`${staleId}\` skill (merged into \`web-search\`)`)
    }
  }

  // One-time migration: the built-in outbound `acp` skill (ACP client:
  // /acp kiro|claude + the ask-<label> generator) was dropped — halo→halo goes
  // through relay; the inbound ACP adapter (`halo acp`) stays. Only the
  // platform-owned `acp` dir goes: generated `ask-*` bindings are user-owned
  // and carry their own ask.py copy, so they're left alone.
  const staleAcpSkill = path.join(globalDir, 'skills', 'acp')
  if (fs.existsSync(staleAcpSkill)) {
    fs.rmSync(staleAcpSkill, { recursive: true, force: true })
    console.log('[Init] Removed stale `acp` skill (outbound ACP client dropped)')
  }

  // ── Bundled platform docs ──────────────────────────────────────────────

  const docsSrc = resolveDocsSource()
  if (!docsSrc) {
    console.log(`[Init] No docs source found — skipping platform docs seed. Searched: ${DOCS_SRC_CANDIDATES.join(', ')}`)
  } else {
    for (const rel of BUNDLED_DOCS) {
      const srcAbs = path.join(docsSrc, rel)
      try {
        copyTemplate(srcAbs, path.join(globalDir, 'docs', rel))
      } catch (err) {
        console.log(`[Init] Failed to seed ${srcAbs}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  // ── secrets/ ──────────────────────────────────────────────────────────

  // config.yaml — leaf-merge. New leaves added by server upgrades flow in;
  // user-set values (password, port, jwt_secret) are preserved.
  mergeConfigYaml(path.join(TEMPLATES_DIR, 'config.yaml'), path.join(secretsDir, 'config.yaml'))

  // settings.yaml — create empty placeholder if missing; never touch
  // afterwards. Defaults live in settings-schema.ts. 0600: it will hold
  // plaintext API keys once the user fills it in.
  writeIfMissing(path.join(secretsDir, 'settings.yaml'), '', 0o600)

  // Command aliases — seed once, never overwritten (user-editable).
  const aliasesSrc = path.join(TEMPLATES_DIR, 'aliases.yaml')
  if (fs.existsSync(aliasesSrc)) {
    writeIfMissing(path.join(globalDir, 'aliases.yaml'), fs.readFileSync(aliasesSrc, 'utf-8'))
  }

  // ── Bookkeeping ───────────────────────────────────────────────────────

  try {
    fs.writeFileSync(versionPath, String(TEMPLATE_VERSION), 'utf-8')
  } catch { /* best-effort */ }
}

/** True when `root` is already a halo workspace (has `.halo/`). Read paths use
 *  this to avoid ensureWorkspaceHalo, which scaffolds any existing directory. */
export function hasWorkspaceHalo(root: string): boolean {
  return fs.existsSync(path.join(root, '.halo'))
}

/**
 * Ensure a workspace has a `.halo/` directory with required sub-dirs.
 * Throws if the workspace root itself doesn't exist — we don't resurrect
 * directories that the user may have renamed or deleted.
 */
export function ensureWorkspaceHalo(workspaceRoot: string): void {
  if (!fs.existsSync(workspaceRoot)) {
    throw new Error(`Workspace root does not exist: ${workspaceRoot}`)
  }
  const haloDir = path.join(workspaceRoot, '.halo')
  // `evo/*` is the self-evolution working tree (see plans/self-evolution.md).
  // `canvas/` holds the agent's visual face (self.html), force-copied below.
  // Created up-front so the first /note doesn't race on mkdir.
  const dirs = [
    'sessions', 'agents', 'skills', 'logs', 'memory', 'canvas', 'tmp',
    'evo/runs', 'evo/applies', 'evo/history',
  ]
  for (const dir of dirs) {
    fs.mkdirSync(path.join(haloDir, dir), { recursive: true })
  }

  // Force-copy the agent's "face" engine into the workspace on every open.
  // It's platform-owned (like the built-in skills): the canonical source is
  // templates/canvas/self.html, and the agent expresses itself by sending live
  // `<<<SHOW: …>>>` JS to it at runtime — never by editing the file — so
  // overwriting any per-workspace copy here is intended, keeping every
  // workspace on the current engine. Best-effort: a copy failure must never
  // break opening a workspace.
  try {
    const faceSrc = path.join(TEMPLATES_DIR, 'canvas', 'self.html')
    if (fs.existsSync(faceSrc)) {
      copyTemplate(faceSrc, path.join(haloDir, 'canvas', 'self.html'))
    }
  } catch (err) {
    console.log(`[Init] Failed to seed canvas/self.html: ${err instanceof Error ? err.message : String(err)}`)
  }
}

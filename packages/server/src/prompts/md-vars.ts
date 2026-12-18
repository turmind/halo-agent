/**
 * Template variable injection for AGENT.md and SKILL.md bodies.
 *
 * Syntax: `{{var}}` or `{{x.y.z}}` — dotted paths resolve against the merged
 * settings.yaml (workspace overrides global). Key names may include [\w-].
 *
 * When a leaf is a self-describing entry { value, description, options }, the
 * `.value` is auto-extracted. Values may contain `<<ENV_NAME>>` env placeholders
 * which are replaced with process.env.ENV_NAME (kept literal if unset).
 *
 * Built-in variables (no dots): args / workspace_root / working_dir / now /
 * user_name / ai_name / agent_name.
 *
 * Unknown placeholders are left as-is and logged.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'
import { settingsEnvValue } from '../settings-file.js'

const PATTERN = /\{\{\s*([\w-][\w.-]*)\s*\}\}/g
const ENV_PATTERN = /<<([A-Z_][A-Z0-9_]*)>>/g
/** `$ARGUMENTS` or `$1`..`$9` — the standard (non-Halo) skill arg syntax for
 *  user-supplied command-line args. `\$` escapes to a literal `$`. Kept
 *  separate from `{{...}}` (Halo-internal: params / channel / builtins) so an
 *  externally-authored SKILL.md using `$1` runs unchanged. Other `$` (e.g.
 *  `$PATH`, `$5.00`) is left untouched — only `$ARGUMENTS` / `$<single digit>`
 *  is a placeholder. The digit must not be followed by another digit or `.`
 *  (so `$5.00` and `$12` stay literal — a lone `$1` is a placeholder, a price
 *  is not). */
const ARG_PATTERN = /\\\$|\$ARGUMENTS\b|\$([1-9])(?![\d.])/g

/** Split a raw arg string into positional tokens, respecting double quotes:
 *  `create "my coder"` → ['create', 'my coder']. */
export function splitArgs(raw: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) out.push(m[1] ?? m[2]!)
  return out
}

export interface BuiltinVars {
  args?: string
  workspace_root?: string
  working_dir?: string
  now?: string
  user_name?: string
  ai_name?: string
  agent_name?: string
  /** Channel of origin (telegram / wechat / web / undefined for ws/cli).
   *  Used by skills like cron to default targets to the chat
   *  the user is talking from. */
  'channel.type'?: string
  'channel.account_id'?: string
  'channel.chat_id'?: string
}

export interface RenderContext {
  builtin: BuiltinVars
  settings: Record<string, unknown>   // merged global + workspace, not env-substituted
  /**
   * If set, only `{{<allowedNamespace>.params.<key>}}` placeholders resolve;
   * any other namespace stays literal. Used by AGENT.md so an agent can't
   * borrow a skill's params to escape its own configured surface. Skill
   * activation rewrites the short form to the skill's id and uses that as
   * the allowedNamespace.
   */
  allowedNamespace?: string
  /** Present for slash skill bodies: render ordinary params, but preserve these
   *  schema-declared secrets, self-described secrets and all env references. */
  secretParams?: ReadonlySet<string>
}

/** Deep merge: override wins, per-key recursive. */
function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base }
  for (const key of Object.keys(override)) {
    if (
      typeof override[key] === 'object' && override[key] !== null && !Array.isArray(override[key]) &&
      typeof result[key] === 'object' && result[key] !== null && !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key] as Record<string, unknown>, override[key] as Record<string, unknown>)
    } else {
      result[key] = override[key]
    }
  }
  return result
}

/** Read and parse a yaml file, returning {} on any failure. */
async function readYaml(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8')
    return YAML.parse(raw) ?? {}
  } catch {
    return {}
  }
}

/** Load merged settings: global + workspace overrides. */
export async function loadMergedSettings(workspaceRoot?: string): Promise<Record<string, unknown>> {
  const global = await readYaml(path.join(homedir(), '.halo', 'secrets', 'settings.yaml'))
  if (!workspaceRoot) return global
  const ws = await readYaml(path.join(workspaceRoot, '.halo', 'settings.yaml'))
  return deepMerge(global, ws)
}

/** Resolve a dotted path in an object. */
function resolvePath(obj: Record<string, unknown>, dotted: string): unknown {
  const parts = dotted.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** Extract .value from a self-describing leaf, else return as-is. */
function extractValue(node: unknown): unknown {
  if (node != null && typeof node === 'object' && !Array.isArray(node) && 'value' in (node as Record<string, unknown>)) {
    return (node as Record<string, unknown>).value
  }
  return node
}

/** Replace <<ENV_NAME>> in a value. Missing env → literal + warn. */
function substituteEnv(value: string): string {
  return value.replace(ENV_PATTERN, (match, name: string) => {
    const envVal = settingsEnvValue(name)
    if (envVal === undefined) {
      console.log(`[MdVars] Env var "${name}" not set — keeping ${match} literal`)
      return match
    }
    return envVal
  })
}

/**
 * Render a template body with {{var}} placeholders.
 *
 * Resolution order:
 *   1. Built-in (no dots): args / workspace_root / working_dir / now /
 *      user_name / ai_name / agent_name.
 *   2. Settings path matching `<namespace>.params.<key>` — declared params
 *      from a skill or other declarer, e.g. `tavily-search.params.api_key`.
 *      Anything else (including `<x>.secrets.<y>`) stays literal so MD content
 *      visible to the model never leaks server-side secrets.
 */
const PARAM_PATH = /^([\w-]+)\.params\.[\w-][\w.-]*$/

export function renderMdBody(body: string, ctx: RenderContext): string {
  // One pass over template source only: arguments and resolved values must
  // never become template source themselves (in either placeholder syntax).
  const rawArgs = ctx.builtin.args ?? ''
  const positional = splitArgs(rawArgs)
  return body.replace(new RegExp(`${ARG_PATTERN.source}|${PATTERN.source}`, 'g'), (match, digit: string | undefined, name: string | undefined) => {
    if (name === undefined) {
      if (match === '\\$') return '$'
      if (match === '$ARGUMENTS') return rawArgs
      // $1..$9 — 1-based; missing positional → empty string.
      return positional[Number(digit) - 1] ?? ''
    }
    if (!name.includes('.')) {
      const builtin = (ctx.builtin as Record<string, string | undefined>)[name]
      if (builtin !== undefined) return builtin
    }
    // Dotted built-ins (e.g. `channel.type`, `channel.chat_id`) — looked
    // up directly by full key; keeps these out of the <id>.params.<key>
    // settings-resolution path.
    if (name.startsWith('channel.')) {
      const builtin = (ctx.builtin as Record<string, string | undefined>)[name]
      // Empty string when the channel field is unset (e.g. ws origin has
      // no chat id) — substitute with empty so skill bodies stay clean.
      return builtin ?? ''
    }

    const m = PARAM_PATH.exec(name)
    if (!m) {
      console.log(`[MdVars] Placeholder "${name}" not on the <id>.params.<key> whitelist — leaving as-is`)
      return match
    }
    if (ctx.allowedNamespace && m[1] !== ctx.allowedNamespace) {
      console.log(`[MdVars] Placeholder "${name}" rejected — caller restricted to namespace "${ctx.allowedNamespace}"`)
      return match
    }
    const raw = resolvePath(ctx.settings, name)
    if (raw === undefined) {
      console.log(`[MdVars] Unknown placeholder "${name}" — leaving as-is`)
      return match
    }
    const leaf = extractValue(raw)
    if (leaf == null) {
      console.log(`[MdVars] Placeholder "${name}" resolved to null — leaving as-is`)
      return match
    }
    const str = typeof leaf === 'string' ? leaf : String(leaf)
    if (ctx.secretParams) {
      // Slash skill text needs ordinary params (including readonly/text-only skills),
      // but credentials and env-backed values belong at shell execution time.
      const markedSecret = typeof raw === 'object' && raw !== null && 'secret' in raw && raw.secret === true
      if (ctx.secretParams.has(name) || markedSecret || str.search(ENV_PATTERN) !== -1) return match
      return str
    }
    return substituteEnv(str)
  })
}

/** Parse USER.md frontmatter for user_name / ai_name / lang. Null when the
 *  content has no frontmatter block. Shared with md-loader's composeMdPrompt,
 *  which pins `lang` into the `## User Profile` section. */
export function parseUserMdFrontmatter(raw: string): { user_name?: string; ai_name?: string; lang?: string } | null {
  const fm = raw.match(/^---\s*\n([\s\S]*?)\n---/)
  if (!fm) return null
  const out: { user_name?: string; ai_name?: string; lang?: string } = {}
  for (const line of fm[1].split('\n')) {
    // Strip a trailing CR so a USER.md saved with CRLF (Windows editors)
    // still matches the `$`-anchored pattern below — without this, `\r`
    // sits before end-of-line and the value capture fails silently.
    const m = line.replace(/\r$/, '').match(/^(\w+):\s*(.+)$/)
    if (!m) continue
    if (m[1] === 'user_name') out.user_name = m[2].trim()
    if (m[1] === 'ai_name') out.ai_name = m[2].trim()
    if (m[1] === 'lang') out.lang = m[2].trim()
  }
  return out
}

/** Read USER.md (workspace > global) frontmatter for user_name / ai_name / lang. */
async function readUserMd(workspaceRoot?: string): Promise<{ user_name?: string; ai_name?: string; lang?: string }> {
  const candidates: string[] = []
  if (workspaceRoot) candidates.push(path.join(workspaceRoot, '.halo', 'USER.md'))
  candidates.push(path.join(homedir(), '.halo', 'global', 'USER.md'))
  for (const p of candidates) {
    try {
      const out = parseUserMdFrontmatter(await fs.readFile(p, 'utf-8'))
      if (out) return out
    } catch { /* try next */ }
  }
  return {}
}

/** Build the full render context for a skill/agent md. */
export async function buildRenderContext(opts: {
  args?: string
  workspaceRoot?: string
  workingDir?: string | null
  agentName?: string
  /** Slash skill bodies render only their own non-secret, non-env params. */
  skillId?: string
  /** Channel origin — surfaced to skills as `{{channel.type}}` /
   *  `{{channel.account_id}}` / `{{channel.chat_id}}`. */
  channel?: { type: string; accountId: string; chatId?: string }
}): Promise<RenderContext> {
  const userMd = await readUserMd(opts.workspaceRoot)
  const settings = await loadMergedSettings(opts.workspaceRoot)
  let secretParams: Set<string> | undefined
  if (opts.skillId) {
    // Load only for slash activation, not every AGENT.md render. Schema file
    // parsing is mtime-cached by settings-schema, as for shell-time masking.
    const { loadSettingsSchema } = await import('../settings-schema.js')
    secretParams = new Set(loadSettingsSchema(opts.workspaceRoot)
      .filter((section) => section.namespaceId === opts.skillId)
      .flatMap((section) => section.fields
        .filter((field) => field.kind === 'param' && field.secret === true)
        .map((field) => `${section.namespaceId}.params.${field.key}`)))
  }
  return {
    allowedNamespace: opts.skillId,
    secretParams,
    builtin: {
      args: opts.args ?? '',
      workspace_root: opts.workspaceRoot ?? '',
      working_dir: opts.workingDir ?? opts.workspaceRoot ?? '',
      now: new Date().toISOString(),
      user_name: userMd.user_name,
      ai_name: userMd.ai_name,
      agent_name: opts.agentName,
      'channel.type': opts.channel?.type,
      'channel.account_id': opts.channel?.accountId,
      'channel.chat_id': opts.channel?.chatId,
    },
    settings,
  }
}

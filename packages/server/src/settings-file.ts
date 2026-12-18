/**
 * The global `~/.halo/secrets/settings.yaml`, parsed lazily and cached by
 * mtime. A leaf module so code under tools/sandbox.ts (child-env.ts reads the
 * outbound proxy on every spawn) can share config.ts's cache: config.ts →
 * settings-schema.ts → tools/sandbox.ts → child-env.ts, so child-env importing
 * config.ts would be a load-order cycle. `expandEnv` lives here for the same
 * reason (outbound-proxy.ts expands its token too).
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'

/** Load a YAML file synchronously; missing / unparseable → {}. */
export function loadYamlFile(filePath: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8')
    return YAML.parse(raw) ?? {}
  } catch {
    return {}
  }
}

/** Lazy + mtime-watched settings cache. UI saves rewrite the file; bumping
 *  the mtime triggers a reparse on the next read so the server picks up new
 *  secrets without a restart. One stat per call; the returned object is the
 *  same until the mtime moves (callers only read it). */
const SETTINGS_PATH = path.join(homedir(), '.halo', 'secrets', 'settings.yaml')
let _settingsCache: { mtimeMs: number; data: Record<string, unknown> } | null = null
export function getSettings(): Record<string, unknown> {
  let mtimeMs = 0
  try { mtimeMs = fs.statSync(SETTINGS_PATH).mtimeMs } catch { /* missing → mtime 0 */ }
  if (!_settingsCache || _settingsCache.mtimeMs !== mtimeMs) {
    _settingsCache = { mtimeMs, data: loadYamlFile(SETTINGS_PATH) }
  }
  return _settingsCache.data
}

export const ENV_PATTERN = /<<([A-Z_][A-Z0-9_]*)>>/g

// Settings are not a grant to reuse Halo's own authentication credentials.
// Includes the session credentials stripped by child-env.ts and AgentCore's
// worker-to-front token (a2a/agentcore-notify.ts); direct server reads are unchanged.
const INTERNAL_CREDENTIAL_ENV = new Set([
  'HALO_PASSWORD', 'HALO_JWT_SECRET', 'HALO_AGENTCORE_FRONT_TOKEN',
  'HALO_NODE_TOKEN', 'HALO_NOTIFY_TOKEN', 'HALO_EXT_BACKENDS',
])

/** Settings env lookup shared by MD, shell, server consumers and envMissing. */
export function settingsEnvValue(name: string): string | undefined {
  if (INTERNAL_CREDENTIAL_ENV.has(name)) {
    console.warn(`[SettingsFile] Env var "${name}" is reserved for Halo credentials — keeping <<${name}>> literal`)
    return undefined
  }
  return process.env[name]
}

/**
 * Resolve `<<ENV_NAME>>` placeholders inside a settings.yaml string value.
 *
 * If the env var isn't set or is reserved, **keep the literal placeholder** rather than
 * silently substituting an empty string, so the misconfiguration stays
 * detectable downstream (`missingEnvRefs`). An empty substitution would look
 * like "not configured" and silently fall back (e.g. AWS creds → the SDK
 * credential chain). Don't count on the provider to name the variable: a
 * literal key just gets a generic 401 (MiniMax: "login fail"). Model provider
 * credentials are therefore checked before the call (session-agent-builder),
 * and the Settings page flags fields whose variable is unset.
 */
export function expandEnv(raw: string | undefined): string {
  if (!raw) return ''
  return raw.replace(ENV_PATTERN, (m, name: string) => settingsEnvValue(name) ?? m)
}

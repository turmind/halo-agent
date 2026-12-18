import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandEnv } from '../src/settings-file.js'
import { config, missingEnvRefs } from '../src/config.js'
import { buildRenderContext, renderMdBody } from '../src/prompts/md-vars.js'
import { createWorkspaceTools } from '../src/tools/workspace-tools.js'
import { createSettingsRoutes } from '../src/routes/settings.js'
import * as sandbox from '../src/tools/sandbox.js'

const internalNames = [
  'HALO_PASSWORD', 'HALO_JWT_SECRET', 'HALO_AGENTCORE_FRONT_TOKEN',
  'HALO_NODE_TOKEN', 'HALO_NOTIFY_TOKEN', 'HALO_EXT_BACKENDS',
]
const refs = internalNames.map((name) => `<<${name}>>`).join('|')
const keys = internalNames.map((_, index) => `key${index}`)
const genericName = 'EXAMPLE_SKILL_API_KEY'
let ws: string
const globalSettings = join(homedir(), '.halo', 'secrets', 'settings.yaml')

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-internal-env-'))
  mkdirSync(join(ws, '.halo'), { recursive: true })
  mkdirSync(join(homedir(), '.halo', 'secrets'), { recursive: true })
  for (const name of internalNames) vi.stubEnv(name, `private-test-value-${name}`)
  vi.stubEnv(genericName, 'ordinary-skill-value')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(ws, { recursive: true, force: true })
  rmSync(globalSettings, { force: true })
})

function settings(): string {
  return [
    'probe:', '  params:',
    ...keys.map((key, i) => `    ${key}: <<${internalNames[i]}>>`),
    `    generic: <<${genericName}>>`,
    'minimax:', '  secrets:', `    api_key: "${refs}"`,
  ].join('\n')
}

function expectWarnings(): void {
  for (const name of internalNames) {
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`[SettingsFile] Env var "${name}" is reserved`))
  }
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-test-value')
}

describe('Halo internal credentials cannot be expanded through settings', () => {
  it('keeps denied references literal and reports them as missing, without changing direct auth or generic env', () => {
    expect(expandEnv(refs)).toBe(refs)
    expect(missingEnvRefs(refs)).toEqual(internalNames)
    expect(expandEnv(`<<${genericName}>>`)).toBe('ordinary-skill-value')
    expect(missingEnvRefs(`<<${genericName}>>`)).toEqual([])
    expect(config.server.passwordEnvPlaintext).toBe('private-test-value-HALO_PASSWORD')
    expectWarnings()
  })

  it.each(['global', 'workspace'])('blocks %s settings in AGENT.md, shell input and Settings envMissing', async (scope) => {
    writeFileSync(scope === 'global' ? globalSettings : join(ws, '.halo', 'settings.yaml'), settings())
    const template = [...keys, 'generic'].map((key) => `{{probe.params.${key}}}`).join('|')
    const expected = `${refs}|ordinary-skill-value`
    const ctx = await buildRenderContext({ workspaceRoot: ws })
    ctx.allowedNamespace = 'probe'
    expect(renderMdBody(template, ctx)).toBe(expected)

    const exec = vi.spyOn(sandbox, 'sandboxExec').mockResolvedValue({ stdout: '', stderr: '' })
    for (const accessLevel of ['full', 'workspace'] as const) {
      const shell = createWorkspaceTools(ws, { accessLevel, allowedNamespaces: new Set(['probe']) }).find((tool) => tool.name === 'shell_exec')!
      await shell.callback({ command: `echo '${template}'` })
      expect(exec).toHaveBeenLastCalledWith(`echo '${expected}'`, expect.anything())
    }
    // Readonly shells do not expand any params, including ordinary ones.
    vi.spyOn(sandbox, 'getSandboxBackend').mockReturnValue('bwrap')
    const readonly = createWorkspaceTools(ws, { accessLevel: 'readonly' }).find((tool) => tool.name === 'shell_exec')!
    await readonly.callback({ command: `echo '${template}'` })
    expect(exec).toHaveBeenLastCalledWith(`echo '${template}'`, expect.anything())

    const response = await createSettingsRoutes().request(`/settings/schema?projectId=${encodeURIComponent(ws)}`)
    expect(response.status).toBe(200)
    const body = await response.json() as { sections: Array<{ namespaceId: string; fields: Array<{ key: string; envMissing: string[] }> }> }
    const field = body.sections.find((section) => section.namespaceId === 'minimax')!.fields.find((field) => field.key === 'api_key')!
    expect(field.envMissing).toEqual(internalNames)
    expect(JSON.stringify(body)).not.toContain('private-test-value')
    expectWarnings()
  })
})

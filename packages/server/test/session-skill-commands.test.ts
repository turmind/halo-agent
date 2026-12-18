import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/agents/session-manager.js'
import { agentSessions } from '../src/db/schema.js'
import { execSkillCommand } from '../src/commands/skill-command.js'
import { GLOBAL_SKILLS_DIR } from '../src/agents/skill-sources.js'
import { createSkillTool } from '../src/agents/agent-loader.js'
import { extensionsRoot } from '../src/extensions/registry.js'
import { toggleDisabled } from '../src/db/index.js'

/**
 * INTEGRATION coverage for SessionSkillCommands (fourth knife). The interesting,
 * security-relevant logic is the access gate: a skill's `requiresAccess` (from
 * SKILL.md frontmatter) must be >= the session's access level, or it's hidden —
 * this is what keeps an admin-only skill (e.g. cron management) out of /help on
 * a readonly channel. Plus the `skills:` whitelist intersection. Driven through
 * a REAL SessionManager against a tmpdir with self-contained agent.yaml +
 * SKILL.md files, so the real scan + filter runs.
 */

let ws: string

function writeAgent(agentId: string, skills: string[]): void {
  const dir = join(ws, '.halo', 'agents', agentId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.yaml'), [
    `name: ${agentId}`,
    'model:',
    '  provider: anthropic',
    '  id: claude-opus-4-8',
    '  endpoint: https://api.anthropic.com',
    'tools: [file_read]',
    `skills: [${skills.join(', ')}]`,
  ].join('\n'))
}

/** Write a workspace skill with a slash command + optional access gate
 *  (`parent` = another skills dir: global, or an extension's `skills/`). */
function writeSkill(skillId: string, command: string, requiresAccess?: 'full' | 'workspace' | 'readonly', parent = join(ws, '.halo', 'skills')): void {
  const dir = join(parent, skillId)
  mkdirSync(dir, { recursive: true })
  const fm = [
    '---',
    `name: ${skillId}`,
    `description: test skill ${skillId}`,
    `command: ${command}`,
    ...(requiresAccess ? [`requiresAccess: ${requiresAccess}`] : []),
    '---',
    `# ${skillId}`,
  ].join('\n')
  writeFileSync(join(dir, 'SKILL.md'), fm)
}

function seed(sm: SessionManager, id: string, agentId: string, accessLevel: string | null = null): void {
  sm.getDb().insert(agentSessions).values({
    id, parentId: null, agentId, agentName: agentId,
    description: '', workingDir: null, accessLevel,
    createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
}

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-skillcmd-'))
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

describe('listAvailableSkillCommandsForAgent — whitelist', () => {
  it('returns only skills in the agent yaml whitelist', async () => {
    writeSkill('alpha', '/alpha')
    writeSkill('beta', '/beta')
    writeAgent('a1', ['alpha'])  // only alpha whitelisted
    const sm = new SessionManager(ws)
    const cmds = await sm.listAvailableSkillCommandsForAgent('a1')
    const ids = cmds.map((c) => c.skillId ?? c.name)
    expect(ids).toContain('alpha')
    expect(ids).not.toContain('beta')
  })

  it('returns empty when the agent declares no skills', async () => {
    writeSkill('alpha', '/alpha')
    const dir = join(ws, '.halo', 'agents', 'noskill')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'agent.yaml'), [
      'name: noskill', 'model:', '  provider: anthropic',
      '  id: claude-opus-4-8', '  endpoint: https://api.anthropic.com', 'tools: [file_read]',
    ].join('\n'))
    const sm = new SessionManager(ws)
    expect(await sm.listAvailableSkillCommandsForAgent('noskill')).toEqual([])
  })
})

describe('access gate — requiresAccess vs session access level', () => {
  it('hides a full-only skill from a readonly session', async () => {
    writeSkill('admin_tool', '/admin', 'full')
    writeAgent('gated', ['admin_tool'])
    const sm = new SessionManager(ws)
    const readonly = await sm.listAvailableSkillCommandsForAgent('gated', 'readonly')
    expect(readonly.map((c) => c.skillId ?? c.name)).not.toContain('admin_tool')
    // …but a full-access caller sees it
    const full = await sm.listAvailableSkillCommandsForAgent('gated', 'full')
    expect(full.map((c) => c.skillId ?? c.name)).toContain('admin_tool')
  })

  it('null access level = no gate (CLI / pre-session) sees full-only skills', async () => {
    writeSkill('admin_tool', '/admin', 'full')
    writeAgent('gated', ['admin_tool'])
    const sm = new SessionManager(ws)
    const cmds = await sm.listAvailableSkillCommandsForAgent('gated')  // no accessLevel arg
    expect(cmds.map((c) => c.skillId ?? c.name)).toContain('admin_tool')
  })

  // execSkillCommand's gate used a private {readonly,workspace,full} rank table;
  // an `observer` row indexed to undefined and `x > undefined` is always false,
  // so the gate silently let observer sessions run full-only skills.
  it('execSkillCommand rejects a full-only skill for a persisted observer session', async () => {
    writeSkill('admin_tool', '/admin', 'full')
    writeAgent('gated', ['admin_tool'])
    const sm = new SessionManager(ws)
    seed(sm, 's_obs', 'gated', 'observer')
    const result = await execSkillCommand('/admin', '', sm, 's_obs', ws)
    expect(result).not.toBe('ok')
    expect(result).not.toBe('not_found')
    expect(result).toContain('requires full access')
    expect(result).toContain('observer')
  })
})

// disabled_items rows are keyed `scope:id`; the slash-command gates used to
// test the bare id, so a disabled skill kept its /command in the popup, /help
// and on execution. One case per scope a skill can be disabled in.
describe('disabled skill — slash command hidden and refused', () => {
  const extDir = join(extensionsRoot(), 'toolx')

  beforeEach(() => {
    mkdirSync(extDir, { recursive: true })
    writeFileSync(join(extDir, 'index.html'), '')
    writeFileSync(join(extDir, 'halo-extension.json'), JSON.stringify({ id: 'toolx', name: 'toolx', version: '1.0.0', extensions: ['.tx'], entry: 'index.html' }))
  })

  afterEach(() => {
    rmSync(extDir, { recursive: true, force: true })
    rmSync(join(GLOBAL_SKILLS_DIR, 'g_skill'), { recursive: true, force: true })
  })

  it.each([
    ['workspace', 'w_skill', () => writeSkill('w_skill', '/wcmd')],
    ['global', 'g_skill', () => writeSkill('g_skill', '/gcmd', undefined, GLOBAL_SKILLS_DIR)],
    ['extension', 'toolx', () => writeSkill('toolx', '/xcmd', undefined, join(extDir, 'skills'))],
  ] as const)('%s scope', async (scope, id, write) => {
    write()
    writeAgent('a1', [id])
    const sm = new SessionManager(ws)
    seed(sm, 's1', 'a1')
    const cmd = (await sm.listAvailableSkillCommandsForAgent('a1')).find((c) => c.skillId === id)
    expect(cmd, 'listed while enabled').toBeDefined()

    toggleDisabled(sm.getDb(), 'skill', id, scope)
    expect((await sm.listAvailableSkillCommandsForAgent('a1')).map((c) => c.skillId)).not.toContain(id)
    expect(await execSkillCommand(cmd!.slashName, '', sm, 's1', ws)).toContain('is disabled')
  })
})

describe('skill rendering', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  beforeEach(() => {
    writeSkill('caption', '/caption')
    writeAgent('a1', ['caption'])
    writeFileSync(join(ws, '.halo', 'skills', 'caption', 'SKILL.md'), [
      '---', 'name: Caption', 'command: /caption', '---',
      'Max {{params.max_files}} files per run; language={{params.language}} style={{params.style}}',
      'key={{params.api_key}} env={{params.env_key}} marked={{params.marked}} missing={{params.missing}}',
      'other={{other.params.language}}',
      'args=$ARGUMENTS root={{workspace_root}} channel={{channel.type}}',
    ].join('\n'))
    writeFileSync(join(ws, '.halo', 'skills', 'caption', 'config.yaml'), [
      'params:', '  - key: api_key', '    secret: true',
      '  - key: max_files', '    type: int', '  - key: language', '  - key: style',
    ].join('\n'))
    writeFileSync(join(ws, '.halo', 'settings.yaml'), [
      'caption:', '  params:', '    api_key: literal-private-value',
      '    env_key: prefix-<<HALO_TEST_SKILL_KEY>>',
      '    marked: { value: marked-private-value, secret: true }',
      '    missing: <<HALO_TEST_SKILL_UNSET>>',
      '    max_files: 10', '    language: zh-CN', '    style: { value: concise }',
      'other:', '  params:', '    language: other-language',
    ].join('\n'))
    vi.stubEnv('HALO_TEST_SKILL_KEY', 'env-private-value')
    vi.stubEnv('HALO_TEST_SKILL_UNSET', undefined)
  })

  function expectRendered(message: string): void {
    expect(message).toContain('Max 10 files per run; language=zh-CN style=concise')
    expect(message).toContain('key={{caption.params.api_key}} env={{caption.params.env_key}} marked={{caption.params.marked}} missing={{caption.params.missing}}')
    expect(message).toContain('other={{other.params.language}}')
    expect(message).not.toContain('literal-private-value')
    expect(message).not.toContain('marked-private-value')
    expect(message).not.toContain('env-private-value')
  }

  it.each([null, 'workspace', 'readonly', 'observer'])('renders ordinary slash params, not credentials, at access level %s', async (level) => {
    const sm = new SessionManager(ws)
    seed(sm, 's_render', 'a1', level)
    const send = vi.spyOn(sm, 'sendUserMessage').mockResolvedValue('running')
    const args = '{{caption.params.api_key}} {{caption.params.language}} <<HALO_TEST_SKILL_KEY>> {{workspace_root}}'
    expect(await execSkillCommand('/caption', args, sm, 's_render', ws)).toBe('ok')
    const message = send.mock.calls[0][1]
    expectRendered(message)
    expect(message).toContain(`args=${args} root=${ws} channel=`)
  })

  it('activate_skill preserves every param, including ordinary values and unmarked credentials', async () => {
    // A credential saved as an ordinary string must not become model-visible
    // through model-initiated activation (the 2.4.9 behavior).
    writeFileSync(join(ws, '.halo', 'settings.yaml'), [
      'caption:', '  params:', '    api_key: unmarked-private-value',
      '    max_files: 10', '    language: zh-CN', '    style: { value: concise }',
      '    env_key: <<HALO_TEST_SKILL_KEY>>',
    ].join('\n'))
    writeFileSync(join(ws, '.halo', 'skills', 'caption', 'config.yaml'), 'params: []\n')
    const tool = createSkillTool([{ id: 'caption', name: 'Caption', description: '', path: join(ws, '.halo', 'skills', 'caption', 'SKILL.md') }], { workspaceRoot: ws })
    const message = await tool.callback({ skill_id: 'caption' }) as string
    expect(message).toContain('Max {{caption.params.max_files}} files per run; language={{caption.params.language}} style={{caption.params.style}}')
    expect(message).toContain('key={{caption.params.api_key}} env={{caption.params.env_key}}')
    expect(message).toContain('other={{other.params.language}}')
    expect(message).toContain(`args= root=${ws} channel=`)
    for (const value of ['unmarked-private-value', 'env-private-value', 'zh-CN', 'concise', 'Max 10']) {
      expect(message).not.toContain(value)
    }
  })
})

describe('listAvailableSkillCommands — by session id', () => {
  it('resolves the agent + persisted access level from the session row', async () => {
    writeSkill('admin_tool', '/admin', 'full')
    writeAgent('gated', ['admin_tool'])
    const sm = new SessionManager(ws)
    seed(sm, 's_ro', 'gated', 'readonly')  // persisted readonly → gated out
    const cmds = await sm.listAvailableSkillCommands('s_ro')
    expect(cmds.map((c) => c.skillId ?? c.name)).not.toContain('admin_tool')
  })

  it('unknown session falls back to the default agent with no gate', async () => {
    const sm = new SessionManager(ws)
    // no row, no default workspace agent → empty (default agent has no skills here)
    const cmds = await sm.listAvailableSkillCommands('ghost')
    expect(Array.isArray(cmds)).toBe(true)
  })
})

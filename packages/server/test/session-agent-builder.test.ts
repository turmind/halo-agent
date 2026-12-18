import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/agents/session-manager.js'
import { agentSessions } from '../src/db/schema.js'
import { toggleDisabled } from '../src/db/index.js'
import { setNodeHub } from '../src/nodes/hub.js'
import type { ToolDef } from '../src/agents/bedrock-agent.js'
import * as sandbox from '../src/tools/sandbox.js'

/**
 * INTEGRATION coverage for SessionAgentBuilder, the agent-construction pipeline
 * carved out of SessionManager (third knife). The pipeline loads agent.yaml,
 * filters tools, composes the system prompt, and builds a ModelRuntime — too
 * coupled to mock usefully, so these drive a REAL SessionManager against a
 * tmpdir workspace with a self-contained agent.yaml. The chosen provider
 * ('anthropic') is a known createModelRuntime case whose constructor does NOT
 * hit the network (only .run() would), so the whole build runs offline.
 *
 * The build is triggered via getSessionContext (→ ensureSession →
 * buildAgentInstance), which surfaces exactly the BuiltAgent-derived data the
 * carve-out is responsible for: modelId, the /context tool + md-file metadata.
 */

let ws: string

/** Write a self-contained workspace agent.yaml (+ optional AGENT.md). */
function writeAgent(agentId: string, yamlLines: string[], agentMd?: string): void {
  const dir = join(ws, '.halo', 'agents', agentId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.yaml'), yamlLines.join('\n'))
  if (agentMd !== undefined) writeFileSync(join(dir, 'AGENT.md'), agentMd)
}

function seedSession(sm: SessionManager, id: string, agentId: string, parentId: string | null = null, workingDir: string | null = null): void {
  sm.getDb().insert(agentSessions).values({
    id, parentId, agentId, agentName: agentId,
    description: '', workingDir, accessLevel: null,
    createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
  }).run()
}

const ANTHROPIC_MODEL = [
  'model:',
  '  provider: anthropic',
  '  id: claude-opus-4-8',
  '  endpoint: https://api.anthropic.com',
]

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-builder-'))
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

describe('credential namespaces — skill access gates', () => {
  const globalSettings = () => join(homedir(), '.halo', 'secrets', 'settings.yaml')

  beforeEach(() => {
    writeAgent('credential-agent', ['name: Credentials', ...ANTHROPIC_MODEL, 'tools: [shell_exec]', 'skills: [open-skill, full-skill, user-skill, disabled-skill]'])
    for (const id of ['open-skill', 'full-skill', 'user-skill', 'disabled-skill']) {
      const dir = join(ws, '.halo', 'skills', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), [
        '---', `name: ${id}`, `command: /${id}`,
        ...(id === 'full-skill' ? ['requiresAccess: full'] : []),
        ...(id === 'user-skill' ? ['disable-model-invocation: true'] : []),
        '---', 'Use {{params.key}}',
      ].join('\n'))
    }
    mkdirSync(join(homedir(), '.halo', 'secrets'), { recursive: true })
    writeFileSync(globalSettings(), [
      'open-skill:\n  params:\n    key: global-open',
      'full-skill:\n  params:\n    key: full-private',
      'user-skill:\n  params:\n    key: <<HALO_TEST_CREDENTIAL_KEY>>',
      'disabled-skill:\n  params:\n    key: disabled-private',
    ].join('\n'))
    writeFileSync(join(ws, '.halo', 'settings.yaml'), 'open-skill:\n  params:\n    key: <<HALO_TEST_OVERLAY_KEY>>\n')
    vi.stubEnv('HALO_TEST_CREDENTIAL_KEY', 'global-env-value')
    vi.stubEnv('HALO_TEST_OVERLAY_KEY', 'workspace-env-value')
    vi.spyOn(sandbox, 'getSandboxBackend').mockReturnValue('bwrap')
    vi.spyOn(sandbox, 'sandboxExec').mockResolvedValue({ stdout: '', stderr: '' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(globalSettings(), { force: true })
  })

  it.each([null, 'workspace', 'readonly'] as const)('substitution follows skill access at level %s', async (level) => {
    const sm = new SessionManager(ws)
    sm.getDb().insert(agentSessions).values({
      id: 'credentials', parentId: null, agentId: 'credential-agent', agentName: 'Credentials',
      description: '', workingDir: null, accessLevel: level,
      createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
    }).run()
    toggleDisabled(sm.getDb(), 'skill', 'disabled-skill', 'workspace')
    expect(await sm.getSessionContext('credentials')).not.toBeNull()
    const agent = sm.sessions.get('credentials')!.agent as unknown as { tools: ToolDef[] }
    const shell = agent.tools.find((tool) => tool.name === 'shell_exec')!
    const command = 'echo {{open-skill.params.key}} {{full-skill.params.key}} {{user-skill.params.key}} {{disabled-skill.params.key}}'
    await shell.callback({ command })
    const sent = vi.mocked(sandbox.sandboxExec).mock.calls[0][0]
    if (level === 'readonly') {
      expect(sent).toBe(command)
    } else {
      expect(sent).toContain('workspace-env-value')
      expect(sent).toContain('global-env-value')
      expect(sent).toContain(level === null ? 'full-private' : '{{full-skill.params.key}}')
      expect(sent).toContain('{{disabled-skill.params.key}}')
      if (level === 'workspace') expect(sent).not.toContain('full-private')
    }
    // User-only skills retain shell params without entering the model skill list.
    const prompt = sm.getSessionSystemPrompt('credentials')!
    expect(prompt).not.toContain('<id>user-skill</id>')
    expect(prompt.includes('<id>full-skill</id>')).toBe(level === null)
    expect(prompt).not.toContain('<id>disabled-skill</id>')
  })
})

describe('buildAgentInstance — model config + tool whitelist', () => {
  it('resolves modelId and filters tools to the yaml whitelist', async () => {
    writeAgent('tester', ['name: Tester', ...ANTHROPIC_MODEL, 'tools: [file_read, grep]'], 'test agent')
    const sm = new SessionManager(ws)
    seedSession(sm, 's1', 'tester')

    const ctx = await sm.getSessionContext('s1')
    expect(ctx?.modelId).toBe('claude-opus-4-8')
    // whitelist honoured: declared tools present, undeclared ones absent
    expect(ctx?.meta.toolNames).toContain('file_read')
    expect(ctx?.meta.toolNames).toContain('grep')
    expect(ctx?.meta.toolNames).not.toContain('file_write')
    expect(ctx?.meta.toolNames).not.toContain('shell_exec')
  })

  it('throws (→ getSessionContext returns null) when the model triple is incomplete', async () => {
    // missing model.endpoint → validateAgentModelConfig throws; ensureSession's
    // try/catch in getSessionContext converts that to null.
    writeAgent('broken', ['name: Broken', 'model:', '  provider: anthropic', '  id: claude-opus-4-8'])
    const sm = new SessionManager(ws)
    seedSession(sm, 's_broken', 'broken')
    expect(await sm.getSessionContext('s_broken')).toBeNull()
  })
})

describe('composeSystemPrompt — root vs sub-agent vs metadata', () => {
  it('a root agent surfaces its AGENT.md in /context md-files', async () => {
    writeAgent('rooty', ['name: Rooty', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'I am rooty.')
    const sm = new SessionManager(ws)
    seedSession(sm, 'root1', 'rooty', null)  // parentId null → root
    const ctx = await sm.getSessionContext('root1')
    const labels = ctx?.meta.mdFiles.map((f) => f.label) ?? []
    expect(labels).toContain('AGENT.md')
  })

  it('skillNames in metadata reflect the yaml skills list', async () => {
    writeAgent('skilled', ['name: Skilled', ...ANTHROPIC_MODEL, 'tools: [file_read]', 'skills: [web-search]'], 'x')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_skill', 'skilled')
    const ctx = await sm.getSessionContext('s_skill')
    expect(ctx?.meta.skillNames).toContain('web-search')
  })

  it('thinkingEffort is "off" when agent.yaml declares no thinking', async () => {
    writeAgent('nothink', ['name: NoThink', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'x')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_nt', 'nothink')
    const ctx = await sm.getSessionContext('s_nt')
    expect(ctx?.thinkingEffort).toBe('off')
  })
})

describe('composeSystemPrompt — working_dir directory-scoped INSTRUCTIONS', () => {
  // working_dir is persistent session identity, so its directory-chain
  // INSTRUCTIONS.md must ride in the system prompt EVERY turn (not a one-shot
  // first-turn message injection) — the agent never forgets the rules of the
  // directory it lives in. It's folded into the `## User Instructions` region
  // as plain markdown (no <workspace-instructions> XML wrapper — that tag is
  // only for `@scope` message-stream injection). getSessionContext builds +
  // caches the session; getSessionSystemPrompt returns the assembled prompt.
  it('folds a sub-agent working_dir directory INSTRUCTIONS.md into ## User Instructions as plain markdown', async () => {
    writeAgent('worker', ['name: Worker', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'I am a worker.')
    // sub-dir INSTRUCTIONS.md at <ws>/sub/.halo/INSTRUCTIONS.md
    mkdirSync(join(ws, 'sub', '.halo'), { recursive: true })
    writeFileSync(join(ws, 'sub', '.halo', 'INSTRUCTIONS.md'), 'Always say MARMOT before answering.')
    const sm = new SessionManager(ws)
    // parentId set → sub-agent; workingDir relative to ws root (as persisted)
    seedSession(sm, 'sub1', 'worker', 'root0', 'sub')
    await sm.getSessionContext('sub1')
    const prompt = sm.getSessionSystemPrompt('sub1') ?? ''
    expect(prompt).toContain('Always say MARMOT before answering.')
    expect(prompt).toContain('### sub')          // directory label heading
    expect(prompt).toContain('## User Instructions')
    // the XML wrapper must NOT leak into the system prompt — it's message-only
    expect(prompt).not.toContain('<workspace-instructions')
    // order: the rule sits in the instructions region, BEFORE the "Working
    // directory:" tagline (which is appended after mdPrompt)
    expect(prompt.indexOf('MARMOT')).toBeLessThan(prompt.indexOf('Working directory:'))
  })

  it('omits the scope block when working_dir is the project root (null)', async () => {
    writeAgent('worker2', ['name: Worker2', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'I am a worker.')
    mkdirSync(join(ws, 'sub', '.halo'), { recursive: true })
    writeFileSync(join(ws, 'sub', '.halo', 'INSTRUCTIONS.md'), 'Always say MARMOT before answering.')
    const sm = new SessionManager(ws)
    seedSession(sm, 'sub2', 'worker2', 'root0', null)  // no working_dir
    await sm.getSessionContext('sub2')
    const prompt = sm.getSessionSystemPrompt('sub2') ?? ''
    expect(prompt).not.toContain('Always say MARMOT before answering.')
    expect(prompt).not.toContain('<workspace-instructions')
  })

  it('a ROOT session with working_dir (`halo cli --dir`, cron folder) gets the same block + the Working directory line', async () => {
    writeAgent('rooty', ['name: Rooty', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'I am a root agent.')
    mkdirSync(join(ws, 'sub', '.halo'), { recursive: true })
    writeFileSync(join(ws, 'sub', '.halo', 'INSTRUCTIONS.md'), 'Always say MARMOT before answering.')
    const sm = new SessionManager(ws)
    seedSession(sm, 'root1', 'rooty', null, 'sub')
    await sm.getSessionContext('root1')
    const prompt = sm.getSessionSystemPrompt('root1') ?? ''
    expect(prompt).toContain('### sub')
    expect(prompt).toContain('Always say MARMOT before answering.')
    expect(prompt).toContain(`Working directory: ${join(ws, 'sub')}`)
    expect(prompt.indexOf('MARMOT')).toBeLessThan(prompt.indexOf('Working directory:'))
  })
})

describe('delegation — the session-tool bundle is gated on a non-empty team', () => {
  // The 8 session tools come as one bundle, granted by a non-empty `team` (NOT
  // by hand-listing them under `tools:`). Pairs with canDelegate() in
  // agent-loader so tools + roster never drift.
  const SESSION_TOOLS = [
    'start_session', 'session_list', 'query_session', 'interrupt_session',
    'stop_session', 'archive_session', 'get_session_output', 'query_agent',
  ]

  it('grants all 8 session tools + the roster when team is non-empty', async () => {
    writeAgent('mate', ['name: Mate', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'a teammate')
    writeAgent('boss', ['name: Boss', ...ANTHROPIC_MODEL, 'tools: [file_read]', 'team: [mate]'], 'I delegate.')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_boss', 'boss', null)
    const ctx = await sm.getSessionContext('s_boss')
    for (const name of SESSION_TOOLS) expect(ctx?.meta.toolNames).toContain(name)
    // roster injected into the system prompt, listing the team member
    const prompt = sm.getSessionSystemPrompt('s_boss') ?? ''
    expect(prompt).toContain('Mate')
    expect(prompt).toContain('## Your Team')
    expect(prompt).not.toContain('solo worker')
  })

  it('grants no session tools and no roster when team is absent', async () => {
    writeAgent('solo', ['name: Solo', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'I work alone.')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_solo', 'solo', null)
    const ctx = await sm.getSessionContext('s_solo')
    for (const name of SESSION_TOOLS) expect(ctx?.meta.toolNames).not.toContain(name)
    const prompt = sm.getSessionSystemPrompt('s_solo') ?? ''
    expect(prompt).not.toContain('## Your Team')
  })

  it('treats an empty team [] as no delegation', async () => {
    writeAgent('empty', ['name: Empty', ...ANTHROPIC_MODEL, 'tools: [file_read]', 'team: []'], 'x')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_empty', 'empty', null)
    const ctx = await sm.getSessionContext('s_empty')
    for (const name of SESSION_TOOLS) expect(ctx?.meta.toolNames).not.toContain(name)
  })

  it('ignores session tools hand-listed under tools: when team is absent', async () => {
    // start_session in `tools:` has no effect now — only `team` switches it on.
    writeAgent('legacy', ['name: Legacy', ...ANTHROPIC_MODEL, 'tools: [file_read, start_session, query_agent]'], 'x')
    const sm = new SessionManager(ws)
    seedSession(sm, 's_legacy', 'legacy', null)
    const ctx = await sm.getSessionContext('s_legacy')
    expect(ctx?.meta.toolNames).not.toContain('start_session')
    expect(ctx?.meta.toolNames).not.toContain('query_agent')
    expect(ctx?.meta.toolNames).toContain('file_read')  // real tool still honored
  })

  it('drops a disabled teammate from the roster (matches start_session rejection)', async () => {
    // A disabled agent is unreachable by start_session, so the roster must not
    // list it either — otherwise it's advertised but uncallable.
    writeAgent('mate', ['name: Matey', ...ANTHROPIC_MODEL, 'tools: [file_read]'], 'a teammate')
    writeAgent('boss', ['name: Boss', ...ANTHROPIC_MODEL, 'tools: [file_read]', 'team: [mate]'], 'I delegate.')
    const sm = new SessionManager(ws)
    toggleDisabled(sm.getDb(), 'agent', 'mate', 'workspace')
    seedSession(sm, 's_boss', 'boss', null)
    await sm.getSessionContext('s_boss')
    const prompt = sm.getSessionSystemPrompt('s_boss') ?? ''
    expect(prompt).not.toContain('Matey')
  })
})

describe('delegation — by-id session tools are scoped to the caller\'s own tree', () => {
  // query/interrupt/stop/archive/get_session_output take an arbitrary session_id.
  // Without an ownership gate, an agent on one root could stop/archive/read a
  // foreign user's tree on a shared workspace. The gate is "same root id"
  // (left-most `>` segment); a cross-tree id must be refused as not-found and
  // must NOT reach the SessionManager method underneath.
  function toolByName(sm: SessionManager, callerId: string, name: string) {
    const tool = sm.createSessionTools(callerId).find((t) => t.name === name)
    if (!tool) throw new Error(`tool ${name} not built`)
    return tool
  }

  it('query_session describes the whole own tree and directs tree-external messages to relay_send', () => {
    const sm = new SessionManager(ws)
    expect(toolByName(sm, 'root>child', 'query_session').description).toContain('Send a message to another session in your own tree (same root id, including parents, children and siblings). For sessions outside your tree, use relay_send.')
  })

  it('refuses cross-tree stop/archive/query/get_output without touching the target', async () => {
    const sm = new SessionManager(ws)
    // Caller lives on root A; victim is an unrelated root B with a child.
    seedSession(sm, 'web_a_root', 'agent', null)
    seedSession(sm, 'web_b_root', 'agent', null)
    seedSession(sm, 'web_b_root>child', 'agent', 'web_b_root')

    for (const [name, args] of [
      ['stop_session', { session_id: 'web_b_root' }],
      ['archive_session', { session_id: 'web_b_root' }],
      ['query_session', { target_session_id: 'web_b_root', message: 'hi' }],
      ['get_session_output', { session_id: 'web_b_root>child' }],
      ['interrupt_session', { session_id: 'web_b_root', message: 'stop' }],
    ] as const) {
      const out = await toolByName(sm, 'web_a_root', name).callback(args)
      const parsed = JSON.parse(out as string)
      expect(parsed.code).toBe(1)
      expect(parsed.error).toMatch(/not found/)
    }

    // The victim tree must be untouched: not archived, not stopped.
    const rows = sm.getDb().select().from(agentSessions).all()
    for (const r of rows.filter((x) => x.id.startsWith('web_b_root'))) {
      expect(r.archivedAt).toBeNull()
      expect(r.stoppedAt).toBeNull()
    }
  })

  it('allows operating on a session in the caller\'s own tree (gate lets it through)', async () => {
    const sm = new SessionManager(ws)
    seedSession(sm, 'web_a_root', 'agent', null)
    seedSession(sm, 'web_a_root>kid', 'agent', 'web_a_root')

    // Stopping a same-root (cold, DB-only) session passes the gate and reaches
    // stopSession, which marks stoppedAt by id — no network, no model.
    const out = await toolByName(sm, 'web_a_root', 'stop_session').callback({ session_id: 'web_a_root>kid' })
    expect(JSON.parse(out as string).code).toBe(0)
    const kid = sm.getDb().select().from(agentSessions).all().find((r) => r.id === 'web_a_root>kid')
    expect(kid?.stoppedAt).not.toBeNull()
  })
})

describe('linked machines — node_list grants the fixed node_* set to full-access sessions', () => {
  const NODE_TOOLS = ['node_list', 'node_read', 'node_write', 'node_edit', 'node_list_dir', 'node_grep', 'node_glob', 'node_run']

  function seedAt(sm: SessionManager, id: string, agentId: string, accessLevel: 'workspace' | null): void {
    sm.getDb().insert(agentSessions).values({
      id, parentId: null, agentId, agentName: agentId,
      description: '', workingDir: null, accessLevel,
      createdAt: 1000, updatedAt: 1000, stoppedAt: null, archivedAt: null,
    }).run()
  }

  /** Tool JSON exactly as the provider request serializes it. */
  function toolJson(sm: SessionManager, id: string): string {
    const agent = sm.sessions.get(id)!.agent as unknown as { tools: Array<{ name: string; description: string; inputSchema: unknown }> }
    return JSON.stringify(agent.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })))
  }

  afterEach(() => setNodeHub(null))

  it('full access: all 8 node tools', async () => {
    writeAgent('nodey', ['name: Nodey', ...ANTHROPIC_MODEL, 'tools: [file_read, node_list]'], 'x')
    const sm = new SessionManager(ws)
    seedAt(sm, 's_full', 'nodey', null)
    const ctx = await sm.getSessionContext('s_full')
    for (const name of NODE_TOOLS) expect(ctx?.meta.toolNames).toContain(name)
  })

  it('workspace access: none of them', async () => {
    writeAgent('nodey', ['name: Nodey', ...ANTHROPIC_MODEL, 'tools: [file_read, node_list]'], 'x')
    const sm = new SessionManager(ws)
    seedAt(sm, 's_ws', 'nodey', 'workspace')
    const ctx = await sm.getSessionContext('s_ws')
    expect(ctx?.meta.toolNames).toContain('file_read')
    for (const name of NODE_TOOLS) expect(ctx?.meta.toolNames).not.toContain(name)
  })

  it('prompt-cache invariant: tools + system prompt are byte-identical with 0 and 2 machines online', async () => {
    writeAgent('nodey', ['name: Nodey', ...ANTHROPIC_MODEL, 'tools: [file_read, node_list]'], 'x')
    const sm = new SessionManager(ws)
    seedAt(sm, 's_zero', 'nodey', null)
    seedAt(sm, 's_two', 'nodey', null)

    setNodeHub(null)
    await sm.getSessionContext('s_zero')

    const online = [
      { accountId: 'a1', name: 'marmot-mbp', workspace: ws, root: '/Users/m/proj', shell: true, os: 'darwin', since: 1 },
      { accountId: 'a2', name: 'walrus-nas', workspace: ws, root: null, shell: false, os: 'linux', since: 2 },
    ]
    setNodeHub({
      handleUpgrade: () => {}, online: () => online,
      list: () => JSON.stringify({ code: 0, nodes: online }), call: async () => 'x', disconnect: () => {}, close: () => {},
    })
    await sm.getSessionContext('s_two')

    expect(toolJson(sm, 's_two')).toBe(toolJson(sm, 's_zero'))
    const prompt = sm.getSessionSystemPrompt('s_two') ?? ''
    expect(prompt).toBe(sm.getSessionSystemPrompt('s_zero'))
    expect(prompt).toContain('node_list')
    for (const name of ['marmot-mbp', 'walrus-nas', '/Users/m/proj']) {
      expect(prompt).not.toContain(name)
      expect(toolJson(sm, 's_two')).not.toContain(name)
    }
  })
})

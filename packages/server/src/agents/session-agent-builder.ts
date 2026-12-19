import path from 'node:path'
import type { ToolDef } from './bedrock-agent.js'
import { createModelRuntime, resolveProviderRuntime, type ModelRuntime } from './model-runtime.js'
import { createWorkspaceTools, READ_ONLY_TOOL_NAMES } from '../tools/workspace-tools.js'
import { loadSystemPrompts } from '../prompts/system-prompts.js'
import { loadAllMdContents, composeMdPrompt, resolveMdPaths, loadScopeBody } from '../prompts/md-loader.js'
import { missingEnvRefs, modelSupportsImage, resolveApiKey, resolveAwsCredentials, resolveEffectiveContext, resolveThinkingMode, resolveVerbosity } from '../config.js'
import { MissingEnvCredentialError } from './model-error.js'
import {
  loadAgentYaml, loadSkillMetadata, buildSkillPrompt, createSkillTool, filterTools,
  scanAvailableAgents, isTeamMember, canDelegate, agentSourceDir,
  type AgentYamlConfig, type ScannedAgent, type SkillMeta,
} from './agent-loader.js'
import { getDisabledSet, type HaloDb } from '../db/index.js'
import { GOAL_AGENT_ID } from './goal-mode.js'
import { buildA2ATools } from '../a2a/outbound.js'
import { buildNodeTools } from '../nodes/tools.js'
import { sessionPrefix } from '../channels/shared/session-prefix.js'
import { extensionSessionAccess } from '../extensions/session-access.js'
import { localNotifyToken, localNotifyWorkspaceToken, localNotifyUrl } from '../local-notify.js'
import { NOTIFY_SESSION_ENV, NOTIFY_WORKSPACE_ENV, NOTIFY_TOKEN_ENV, NOTIFY_URL_ENV } from '@turmind/halo-core/protocol'

/** The A2A channel's session-id stem (`a2a_<accountId>_…`, routes.ts). */
const A2A_SESSION_STEM = sessionPrefix('a2a', '').slice(0, -1)

/**
 * A2A read-only profile: an inbound A2A session opened by a readonly /
 * observer token. Derived from the two PERSISTENT facts — the session id
 * (channel prefix) and its stored access level — so it holds on every turn,
 * after a restore and after an access re-build, never from in-memory state.
 * The caller may make the agent read and answer, nothing else: no write /
 * shell / fetch tools even when an OS sandbox exists, no delegation.
 */
export function isA2AReadOnlySession(sessionId: string, accessLevel: 'readonly' | 'workspace' | null): boolean {
  return accessLevel === 'readonly' && sessionId.startsWith(A2A_SESSION_STEM)
}

/** "May this session delegate?" — the ONE predicate behind both the session-
 *  tool bundle (resolveBaseToolSet) and the roster (composeSystemPrompt), so
 *  the two can never drift. */
function sessionMayDelegate(yamlConfig: AgentYamlConfig | null, sessionId: string, accessLevel: 'readonly' | 'workspace' | null): boolean {
  return canDelegate(yamlConfig) && !isA2AReadOnlySession(sessionId, accessLevel)
}

/** Agent metadata snapshot captured at build time — used by /context command. */
export interface AgentMeta {
  toolNames: string[]
  skillNames: string[]
  mdFiles: Array<{ label: string; path: string }>
}

/** Everything a freshly-built agent instance carries back to the manager. */
export interface BuiltAgent {
  agent: ModelRuntime
  yamlConfig: AgentYamlConfig | null
  contextConfig: { maxTokens: number; compressAt: number }
  modelId: string
  systemPrompt: string
  thinkingEffort: string
  meta: AgentMeta
  /** Ids of the skills this build's `activate_skill` offers (disabled,
   *  access-gated and user-only skills already out). */
  skillIds: string[]
}

/**
 * Surface that SessionAgentBuilder needs from SessionManager. The manager
 * exposes all three structurally, so it passes `this`. `createSessionTools`
 * routes back through `buildSessionTools(manager, sessionId)` — the builder
 * doesn't own that wiring, it just consumes the result.
 */
export interface SessionAgentBuilderHost {
  readonly workspaceRoot: string
  getDb(): HaloDb
  createSessionTools(sessionId: string): ToolDef[]
  createContinueTaskTool(sessionId: string): ToolDef
  createGoalTools(sessionId: string): ToolDef[]
  createRelayTools(sessionId: string): ToolDef[]
}

/**
 * SessionAgentBuilder — turns an agentId + agent.yaml into a live ModelRuntime
 * plus the system prompt, tool set, context/thinking config, and /context
 * metadata. Carved out of SessionManager (third cluster); this is the
 * read-heavy "construction pipeline" that `createSession` / `ensureSession`
 * call once per agent build. No mutable state — every call is self-contained.
 */
export class SessionAgentBuilder {
  private db: HaloDb

  constructor(private host: SessionAgentBuilderHost) {
    this.db = host.getDb()
  }

  /**
   * Build a ModelRuntime instance for a given agentId using YAML config.
   * Handles both default agent (with PLATFORM_KNOWLEDGE, USER.md, etc.)
   * and sub-agents (stripped USER.md, simpler prompt).
   */
  async buildAgentInstance(
    agentId: string,
    sessionId: string,
    parentId?: string | null,
    workingDir?: string,
    accessLevel: 'readonly' | 'workspace' | null = null,
  ): Promise<BuiltAgent> {
    const yamlConfig = await loadAgentYaml(agentId, this.host.workspaceRoot)
    const isRoot = !parentId

    // Validate model config up front — better error than a downstream crash.
    const { modelId, endpoint, providerId } = this.validateAgentModelConfig(agentId, yamlConfig)

    // Resolve tools the agent is allowed to use (workspace tools filtered by
    // yaml `tools:` whitelist + matching session tools). Skill tools come
    // later inside `composeSystemPrompt` so the prompt and tool set both
    // pick up the same allowed skill list.
    // Credential namespaces must obey the same disabled/access gates as skills.
    // User-only slash skills still need params even though the model can't auto-activate them.
    const credentialSkills = await loadSkillMetadata(
      yamlConfig?.skills ?? [], this.host.workspaceRoot, getDisabledSet(this.db, 'skill'), accessLevel, true,
    )
    const { workspaceTools, sessionTools, allowedNamespaces } = this.resolveBaseToolSet({
      agentId, sessionId, modelId, accessLevel, yamlConfig,
    }, credentialSkills.map((skill) => skill.id))

    // Compose the system prompt + matching skill tools + the MD-file
    // manifest used by /context. All MD/prompt loading is encapsulated
    // here so the orchestrator just consumes the result.
    const skillMeta = credentialSkills.filter((skill) => !skill.disableModelInvocation)
    const promptResult = await this.composeSystemPrompt({
      agentId, sessionId, isRoot, workingDir, yamlConfig, accessLevel,
      skillMeta,
      workspaceToolNames: workspaceTools.map((t) => t.name),
      sessionToolNames: sessionTools.map((t) => t.name),
    })
    const { systemPrompt, skillTools, mdContents, systemPrompts } = promptResult
    void allowedNamespaces  // namespaces are consumed inside resolveBaseToolSet via createWorkspaceTools

    // Build the actual ModelRuntime with provider-specific config (thinking,
    // prompt-caching, credentials).
    const { agent, thinkingEffort, contextConfig } = this.buildModelRuntime({
      yamlConfig, modelId, endpoint, providerId, sessionId, systemPrompt,
      tools: [...workspaceTools, ...sessionTools, ...skillTools],
    })

    const allToolNames = [
      ...workspaceTools.map((t) => t.name),
      ...sessionTools.map((t) => t.name),
    ]
    const meta = this.collectAgentMeta({
      agentId, isRoot, yamlConfig, mdContents, systemPrompts, allToolNames,
    })

    return { agent, yamlConfig, contextConfig, modelId, systemPrompt, thinkingEffort, meta, skillIds: skillMeta.map((s) => s.id) }
  }

  /** Throw with a clear message if agent.yaml is missing the model triple.
   *  Includes the resolved yaml path and distinguishes "file unreadable"
   *  (yamlConfig null — read/parse failed, see loadAgentYaml) from "config
   *  genuinely incomplete", so the error is self-diagnosing. */
  private validateAgentModelConfig(
    agentId: string,
    yamlConfig: AgentYamlConfig | null,
  ): { modelId: string; endpoint: string; providerId: string } {
    const yamlPath = path.join(agentSourceDir(agentId, this.host.workspaceRoot), 'agent.yaml')
    if (yamlConfig === null) {
      throw new Error(
        `[SessionManager] Agent "${agentId}": agent.yaml missing or unreadable at ${yamlPath}.`,
      )
    }
    const modelId = yamlConfig.model?.id
    const endpoint = yamlConfig.model?.endpoint
    const providerId = yamlConfig.model?.provider
    if (!modelId || !endpoint || !providerId) {
      throw new Error(
        `[SessionManager] Agent "${agentId}" is missing model config in ${yamlPath}. `
        + `agent.yaml must specify model.provider, model.id and model.endpoint.`,
      )
    }
    return { modelId, endpoint, providerId }
  }

  /**
   * Resolve the agent's "base" tools — workspace tools (filtered by the
   * yaml `tools:` whitelist) and session tools (only those explicitly
   * named in `tools:`, no auto-inject).
   *
   * Skill tools are NOT included here — they're produced by
   * `composeSystemPrompt` so the prompt text and tool list pick up the
   * same skill metadata.
   */
  private resolveBaseToolSet(args: {
    agentId: string
    sessionId: string
    modelId: string
    accessLevel: 'readonly' | 'workspace' | null
    yamlConfig: AgentYamlConfig | null
  }, credentialSkills: string[] = []): { workspaceTools: ToolDef[]; sessionTools: ToolDef[]; allowedNamespaces: Set<string> } {
    const { agentId, sessionId, modelId, accessLevel, yamlConfig } = args

    // These skills have passed the disabled and requiresAccess checks above.
    // This is a capability filter, not an admin grant: workspace agent/skill
    // files remain editable, so credential provenance needs a separate policy.
    const allowedNamespaces = new Set<string>([agentId, ...credentialSkills])

    const imageOverride = (yamlConfig?.model as Record<string, unknown> | undefined)?.image as boolean | undefined
    // No token outside a full server boot (CLI/TUI loop, AgentCore): no notify
    // credentials, no hint. The workspace / session ids are always set —
    // `halo todo` / `halo playbook` read them in every runtime.
    const full = accessLevel === null
    const notifyEnv = localNotifyToken() !== null
    const scopedToken = notifyEnv && !full ? localNotifyWorkspaceToken(this.host.workspaceRoot) : null
    const allTools = createWorkspaceTools(this.host.workspaceRoot, {
      accessLevel: accessLevel ?? 'full',
      allowedNamespaces,
      supportsVision: modelSupportsImage(modelId, imageOverride),
      shellContext: async () => {
        const context = full ? await extensionSessionAccess.shellContext(this.host.workspaceRoot, sessionId) : { env: {}, secrets: [] }
        // Non-full shells cannot read notify.json: give only this workspace's
        // HMAC, never the boot token or extension credentials.
        // A boot-recovered session may be built before the listener is ready.
        const url = notifyEnv ? localNotifyUrl() : null
        return {
          env: { ...context.env, [NOTIFY_WORKSPACE_ENV]: this.host.workspaceRoot, [NOTIFY_SESSION_ENV]: sessionId,
            ...(scopedToken && url ? { [NOTIFY_TOKEN_ENV]: scopedToken, [NOTIFY_URL_ENV]: url } : {}) },
          secrets: [...context.secrets, ...(scopedToken ? [scopedToken] : [])],
        }
      },
      // Not on Windows: the desktop bundle's `halo` isn't on PATH and shell_exec
      // runs cmd, so the nohup recipe can't run there (env still set). The
      // real fix belongs in halo notify's Windows support.
      notifyHint: notifyEnv && process.platform !== 'win32',
    })
    // A2A read-only: the side-effect-free set regardless of sandbox backend
    // (a bwrap-contained shell_exec is still a side effect the caller didn't earn).
    const a2aReadOnly = isA2AReadOnlySession(sessionId, accessLevel)
    const workspaceTools = filterTools(a2aReadOnly ? allTools.filter((t) => READ_ONLY_TOOL_NAMES.has(t.name)) : allTools, yamlConfig?.tools)

    // Session tools are an all-or-nothing bundle gated on delegation, NOT the
    // yaml `tools:` list — an agent gets the whole set (start_session,
    // session_list, query_session, interrupt_session, stop_session,
    // archive_session, get_session_output, query_agent) the moment it declares
    // a non-empty `team`, and none otherwise. Wiring delegation to `team`
    // (rather than hand-listing each tool) keeps the capability and its roster
    // prompt in lockstep: you can't half-equip an agent with start_session but
    // no way to inspect or clean up what it spawned. Internal agents
    // (evo/score/apply) never delegate.
    const nameSet = new Set(yamlConfig?.tools ?? [])
    const delegates = sessionMayDelegate(yamlConfig, sessionId, accessLevel)
    // The goal agent (internal, no team → never delegates) gets its own tool
    // set instead: goal_context/attach/decide/finish + a goal-scoped
    // query_session / get_session_output lateral edge. See goal-mode.ts.
    const sessionTools = delegates
      ? this.host.createSessionTools(sessionId)
      : agentId === GOAL_AGENT_ID && !a2aReadOnly ? this.host.createGoalTools(sessionId) : []

    // continue_task is the one truly unconditional tool (`activate_skill` is
    // gated on `skills`, session tools on `team`): it's part of the turn loop
    // (resume after interrupt), not a capability.
    sessionTools.push(this.host.createContinueTaskTool(sessionId))

    // Relay tools are opt-in by name and full-access only: they reach into
    // OTHER workspaces, so a readonly/workspace-scoped token must never get them.
    if (nameSet.has('relay_send') && accessLevel === null) {
      sessionTools.push(...this.host.createRelayTools(sessionId))
    }
    // A2A outbound (a2a_send brings a2a_stop / a2a_read / a2a_list): opt-in by
    // name at every access level (owner, 2026-10-09; `files` is sandboxed by
    // the level) — except the A2A read-only profile, which ignores yaml tools:
    // a remote's readonly token must not make this server call third parties.
    if (nameSet.has('a2a_send') && !a2aReadOnly) {
      sessionTools.push(...buildA2ATools(this.host.workspaceRoot, sessionId, accessLevel))
    }
    // Linked machines: opt-in by `node_list`, full-access only (they write / run
    // on a user's computer). Fixed set — online state never reaches the prompt.
    if (nameSet.has('node_list') && accessLevel === null) {
      sessionTools.push(...buildNodeTools(this.host.workspaceRoot))
    }

    return { workspaceTools, sessionTools, allowedNamespaces }
  }

  /**
   * Compose the agent's system prompt from the MD layer cake +
   * workspace prompts + skill metadata, and produce the matching skill
   * tools. Returns mdContents/systemPrompts so the metadata collector
   * can show the user which files were composed.
   */
  private async composeSystemPrompt(args: {
    agentId: string
    sessionId: string
    isRoot: boolean
    workingDir: string | undefined
    yamlConfig: AgentYamlConfig | null
    accessLevel: 'readonly' | 'workspace' | null
    workspaceToolNames: string[]
    sessionToolNames: string[]
    skillMeta: SkillMeta[]
  }): Promise<{
    systemPrompt: string
    skillTools: ToolDef[]
    mdContents: Awaited<ReturnType<typeof loadAllMdContents>>
    systemPrompts: Awaited<ReturnType<typeof loadSystemPrompts>>
  }> {
    const { agentId, sessionId, isRoot, workingDir, yamlConfig, accessLevel, workspaceToolNames, sessionToolNames } = args

    const [mdContents, systemPrompts] = await Promise.all([
      loadAllMdContents(agentId, this.host.workspaceRoot),
      loadSystemPrompts(this.host.workspaceRoot),
    ])

    if (!isRoot) {
      // Sub-agents don't get USER.md — it's for root agents only
      mdContents.userMd = ''
    }
    // `internal: true` agents (evo, score, apply) are platform tooling, not
    // workspace-resident assistants. They shouldn't inherit any workspace
    // context — INSTRUCTIONS.md, USER.md, INDEX.md, prompts/all|root|bootstrap
    // — all of that is noise for them and pollutes their token budget. Keep
    // only their own AGENT.md (which contains the procedure they need) and
    // null out everything else.
    if (yamlConfig?.internal) {
      mdContents.userMd = ''
      mdContents.globalInstructions = ''
      mdContents.workspaceInstructions = ''
      mdContents.projectIndex = ''
      mdContents.needsBootstrap = false
      systemPrompts.bootstrap = ''
      systemPrompts.all = ''
      systemPrompts.root = ''
    }

    // Render {{placeholders}} in AGENT.md — settings lookup + env injection.
    // AGENT.md is restricted to the agent's own params namespace
    // (`<agent-id>.params.<key>`) so an agent can't grab a skill's secret
    // by writing `{{some-skill.params.api_key}}` in its personality file.
    // Skill params are still injected at `shell_exec` time inside the skill's
    // own body — that's the right boundary, not "any markdown anywhere".
    if (mdContents.agentMd) {
      const { buildRenderContext, renderMdBody } = await import('../prompts/md-vars.js')
      const renderCtx = await buildRenderContext({
        workspaceRoot: this.host.workspaceRoot,
        workingDir: workingDir ?? null,
        agentName: yamlConfig?.name ?? agentId,
      })
      renderCtx.allowedNamespace = agentId
      mdContents.agentMd = renderMdBody(mdContents.agentMd, renderCtx)
    }

    // Live roster of delegatable agents. Gated on `sessionMayDelegate` — a
    // non-empty `team` (internal agents excluded) outside the A2A read-only
    // profile, the same switch that grants the session-tool bundle in
    // resolveBaseToolSet. The two share one predicate so
    // the roster can never appear without the tools or vice versa. The team
    // list also scopes WHO the roster lists (via buildAgentRoster →
    // isTeamMember). Root and sub-agents follow the same rule: a sub-agent with
    // a non-empty team gets a roster too; runaway re-subcontracting is bounded
    // by the team whitelist + maxNestingDepth, not a blanket "root only" ban.
    const roster = sessionMayDelegate(yamlConfig, sessionId, accessLevel) ? await this.buildAgentRoster(agentId, yamlConfig?.team) : ''
    // A sub-agent's working_dir is persistent session identity (stored in the
    // DB, restored on resume), so its directory-chain INSTRUCTIONS.md ride in
    // the system prompt every turn (composeMdPrompt folds them into the
    // `## User Instructions` region right after global/ws-root) — the agent
    // never forgets the rules of the directory it lives in. '' when no
    // working_dir or no sub-dir file.
    const scopeBody = workingDir ? await loadScopeBody(this.host.workspaceRoot, workingDir) : ''
    // composeMdPrompt slots the roster directly behind AGENT.md (see there) and
    // joins it with the same `---` separators as every other MD section.
    const mdPrompt = composeMdPrompt(mdContents, roster, scopeBody)
    let systemPrompt: string

    if (isRoot) {
      // Root: MD layers (incl. roster) + workspace info + root-scope + all-scope prompts.
      // root-scope leads all-scope: root-only orchestrator guidance lands while
      // attention is high, the generic tool layer trails (same rationale as the
      // roster riding behind AGENT.md).
      if (mdPrompt) {
        systemPrompt = mdPrompt + `\n\nThe project workspace is at: ${this.host.workspaceRoot}\n`
        if (workingDir && path.resolve(workingDir) !== path.resolve(this.host.workspaceRoot)) {
          systemPrompt += `Working directory: ${workingDir}\n`
        }
        systemPrompt += '\n' + systemPrompts.root + '\n\n' + systemPrompts.all
      } else {
        // Fallback: no AGENT.md (or a fully custom system_prompt). There's no
        // MD layer for composeMdPrompt to slot the roster behind, so append it
        // at the tail here instead.
        const orphanRoster = roster ? '\n\n' + roster : ''
        systemPrompt = (yamlConfig?.system_prompt ?? `You are a root Agent of Halo, a multi-agent collaboration workspace.\n\nThe project workspace is at: ${this.host.workspaceRoot}\n\n${systemPrompts.root}\n\n${systemPrompts.all}`) + orphanRoster
      }
      if (mdContents.needsBootstrap) {
        systemPrompt = systemPrompts.bootstrap + '\n\n---\n\n' + systemPrompt
      }
    } else {
      // Sub-agent: MD layers + workspace info + all-scope (no USER.md, no root-scope)
      if (mdPrompt) {
        systemPrompt = mdPrompt + `\n\nThe workspace root is: ${this.host.workspaceRoot}\n`
        if (workingDir) systemPrompt += `Working directory: ${workingDir}\n`
        systemPrompt += '\n' + systemPrompts.all
      } else {
        systemPrompt = yamlConfig?.system_prompt ?? `You are an agent working in the Halo workspace.\n\nThe workspace root is: ${this.host.workspaceRoot}\n\n${systemPrompts.all}`
      }
    }

    // Reuse the namespace snapshot so access gates cannot drift between loads.
    const skillTools: ToolDef[] = []
    systemPrompt += buildSkillPrompt(args.skillMeta)
    if (args.skillMeta.length > 0) {
      skillTools.push(createSkillTool(args.skillMeta, {
        workspaceRoot: this.host.workspaceRoot,
        workingDir: workingDir ?? null,
        agentName: yamlConfig?.name ?? agentId,
      }))
    }

    // Tail-append the explicit tool list so the model can see the legal set
    // at a glance.
    const allToolNames = [...workspaceToolNames, ...sessionToolNames]
    if (allToolNames.length > 0) {
      systemPrompt += `\n\nYour available tools: ${allToolNames.join(', ')}. Only use tools in this list.`
    }

    return { systemPrompt, skillTools, mdContents, systemPrompts }
  }

  /**
   * Build the team block injected into a delegating agent's prompt: a live
   * roster of the agents it can spawn. It states facts only (who is
   * reachable, how to reach them) — when and how much to delegate is
   * workspace policy and belongs to INSTRUCTIONS.md, so the builder never
   * hard-codes a stance that could contradict it.
   *
   * Roster membership: drops disabled + internal agents, then narrows to the
   * agent's `team` whitelist (via isTeamMember — the same filter
   * start_session/query_agent enforce, so it never lists an unreachable
   * agent). Self is treated like any other agent: it appears only when the
   * whitelist admits it (the default), tagged `(you)` and pinned first purely
   * as reading order. Remove self from `team` and it drops off and self-spawn
   * is blocked, same as any agent.
   *
   * Injected for any agent holding `start_session` (root or sub-agent alike) —
   * runaway re-subcontracting is bounded by `team` + maxNestingDepth, not by a
   * root-only ban.
   *
   * Returns '' only when the whitelist admits nobody. A solo workspace still
   * gets a roster: a single `(you)` line is meaningful since parallel
   * self-spawn is the point there.
   */
  private async buildAgentRoster(selfAgentId: string, team: string[] | undefined): Promise<string> {
    const agentDisabled = getDisabledSet(this.db, 'agent')
    const agents = await scanAvailableAgents(this.host.workspaceRoot, agentDisabled)
    // Collapse same-id global/workspace pairs to the effective record (workspace
    // shadows global), so a shadowed global never reaches the disabled/team
    // filters — mirroring isAgentDisabled's resolve-then-check. Without this the
    // roster could list a stale global shadow whose effective (workspace) record
    // is disabled, which start_session then rejects: listed but uncallable.
    // Same rule the admin Team picker uses.
    const effective = new Map<string, ScannedAgent>()
    for (const a of agents) {
      if (a.scope === 'workspace' || !effective.has(a.id)) effective.set(a.id, a)
    }
    const visible = [...effective.values()].filter((a) => !a.disabled && !a.internal && isTeamMember(team, a.id))
    const self = visible.find((a) => a.id === selfAgentId)
    // Priority descending, so the preferred workhorse leads and ordering is
    // deterministic (scan order is readdir order, which isn't guaranteed).
    const others = visible.filter((a) => a.id !== selfAgentId).sort((a, b) => b.priority - a.priority)
    if (!self && others.length === 0) return ''

    const selfSuffix = ' (you)'
    const lines: string[] = []
    if (self) lines.push(`- \`${self.id}\` — ${self.name}${selfSuffix}`)
    for (const a of others) lines.push(`- \`${a.id}\` — ${a.name}: ${a.description}`)
    const roster = lines.join('\n')

    return `## Your Team

These agents can take on parts of your task via \`start_session\`
(\`query_agent\` inspects one first). How work is split between you and them
is set by the workspace INSTRUCTIONS.

${roster}`
  }

  /**
   * Build the ModelRuntime + extract context/thinking config from
   * agent.yaml. Encapsulates the awkward provider-specific glue:
   * adaptive vs. manual thinking, prompt-caching cadence, AWS-vs-API-key
   * credentials.
   */
  private buildModelRuntime(args: {
    yamlConfig: AgentYamlConfig | null
    modelId: string
    endpoint: string
    providerId: string
    sessionId: string
    systemPrompt: string
    tools: ToolDef[]
  }): { agent: ModelRuntime; thinkingEffort: string; contextConfig: { maxTokens: number; compressAt: number } } {
    const { yamlConfig, modelId, endpoint, providerId, sessionId, systemPrompt, tools } = args

    // Priority: explicit agent.yaml config > global default (window capped at
    // the model max), clamped to the model's maxContextWindow.
    const { clampedFrom, ...contextConfig } = resolveEffectiveContext(modelId, yamlConfig?.context)
    if (clampedFrom !== undefined) console.warn(`[SessionAgentBuilder] ${sessionId}: context.maxTokens ${clampedFrom} exceeds ${modelId} max ${contextConfig.maxTokens}, clamped`)
    const rawCaching = yamlConfig?.model?.promptCaching
    const promptCaching: boolean | '5m' | '1h' | undefined = rawCaching === '1h' ? '1h' : rawCaching === '5m' ? '5m' : rawCaching ? true : undefined
    const thinkingConfig = yamlConfig?.model?.thinking as {
      enabled?: boolean
      // adaptive-mode field (effort / legacy budget label)
      effort?: string
      budget?: string
      // manual-mode field — explicit token budget for legacy thinking models
      budget_tokens?: number
    } | undefined
    const thinkingMode = resolveThinkingMode(modelId)

    const aws = resolveAwsCredentials(providerId, this.host.workspaceRoot)
    const awsCreds = aws.accessKeyId && aws.secretAccessKey ? aws : undefined
    const apiKey = resolveApiKey(providerId, this.host.workspaceRoot)
    const agent = createModelRuntime(resolveProviderRuntime(providerId), {
      modelId,
      endpoint,
      systemPrompt,
      tools,

      ...(yamlConfig?.model?.maxTokens ? { maxTokens: yamlConfig.model.maxTokens } : {}),
      promptCaching,
      // Pass effort if the model wants adaptive (or wasn't tagged); otherwise
      // leave effort empty and rely on bedrock-agent's effort→budget table.
      // If user supplied an explicit `budget_tokens`, encode it into a
      // synthetic effort tag so the existing config field can carry it
      // through; bedrock-agent inspects thinkingMode and the agent.yaml's
      // raw budget_tokens via this same path.
      thinking: thinkingConfig?.enabled ? {
        enabled: true,
        effort: thinkingConfig.effort ?? thinkingConfig.budget ?? 'medium',
      } : undefined,
      thinkingBudgetTokens: thinkingConfig?.enabled ? thinkingConfig.budget_tokens : undefined,
      thinkingMode,
      // Output length (OpenAI Responses `text.verbosity`): agent.yaml
      // `model.verbosity`, else the agent's own fallback (registry default is
      // scaffold-only). Only the Mantle provider consumes it.
      verbosity: resolveVerbosity(yamlConfig?.model?.verbosity as string | undefined),
      credentials: awsCreds,
      apiKey,
      sessionId,
    })

    // An unset `<<ENV>>` placeholder stays literal (config.ts expandEnv) and
    // would go out as the key — the provider answers a bare 401 that never
    // names the variable. Fail each model call instead, before the request,
    // but keep the build itself working so the session still opens / lists.
    const unresolved = [
      ...(apiKey ? [{ key: 'api_key', value: apiKey }] : []),
      ...(awsCreds ? [{ key: 'access_key_id', value: awsCreds.accessKeyId }, { key: 'secret_access_key', value: awsCreds.secretAccessKey }] : []),
    ].map((f) => ({ key: f.key, names: missingEnvRefs(f.value) })).filter((f) => f.names.length > 0)
    if (unresolved.length > 0) {
      const names = [...new Set(unresolved.flatMap((f) => f.names))]
      const message = `${providerId} ${unresolved.map((f) => `${f.key} uses ${f.names.map((n) => `<<${n}>>`).join(' ')}`).join(', ')}, `
        + `but ${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} not set in the Halo server's environment. `
        + 'Background servers (systemd, `halo server start -d`) and the desktop app opened from the Dock don\'t read ~/.bashrc / ~/.zshrc — '
        + 'enter the key in Settings, or add the variable to the server\'s environment and restart it (from a new terminal: `halo server restart`).'
      // Thrown from the loop's pre-call hook: run() has already landed the
      // turn's input (same history as a failed request), and nothing is sent.
      const run = agent.run.bind(agent)
      agent.run = (input, options) => run(input, { ...options, beforeCallModel: () => Promise.reject(new MissingEnvCredentialError(message)) })
    }

    // Display label for /context, usage line, etc. In manual mode (Haiku 4.5)
    // there's no effort label — show the explicit budget_tokens instead so
    // users see what actually went on the wire.
    const thinkingEffort = thinkingConfig?.enabled
      ? (thinkingConfig.effort
          ?? thinkingConfig.budget
          ?? (thinkingConfig.budget_tokens != null ? `${thinkingConfig.budget_tokens}` : 'medium'))
      : 'off'

    return { agent, thinkingEffort, contextConfig }
  }

  /**
   * Collect the per-context metadata the `/context` command surfaces: a
   * list of every MD/prompt file the agent's system prompt was composed
   * from, plus tool names and skill names. Pure derivation from prior
   * results — no I/O.
   */
  private collectAgentMeta(args: {
    agentId: string
    isRoot: boolean
    yamlConfig: AgentYamlConfig | null
    mdContents: Awaited<ReturnType<typeof loadAllMdContents>>
    systemPrompts: Awaited<ReturnType<typeof loadSystemPrompts>>
    allToolNames: string[]
  }): AgentMeta {
    const { agentId, isRoot, yamlConfig, mdContents, systemPrompts, allToolNames } = args

    const mdPaths = resolveMdPaths(agentId, this.host.workspaceRoot)
    const mdFiles: AgentMeta['mdFiles'] = []
    if (mdContents.agentMd) mdFiles.push({ label: 'AGENT.md', path: mdPaths.agentMd ?? '' })
    if (mdContents.globalInstructions) mdFiles.push({ label: 'INSTRUCTIONS.md (global)', path: mdPaths.globalInstructions })
    if (mdContents.workspaceInstructions && mdPaths.workspaceInstructions) {
      mdFiles.push({ label: 'INSTRUCTIONS.md', path: mdPaths.workspaceInstructions })
    }
    if (mdContents.projectIndex) mdFiles.push({ label: 'INDEX.md', path: mdPaths.projectIndex ?? '' })
    if (mdContents.userMd) mdFiles.push({ label: 'USER.md', path: (mdPaths.workspaceUserMd ?? mdPaths.globalUserMd) })
    const pushPromptScope = (scope: 'all' | 'root' | 'bootstrap') => {
      const loaded = systemPrompts.files[scope]
      if (loaded.length > 0) {
        for (const file of loaded) {
          mdFiles.push({ label: `prompt/${scope}/${path.basename(file)}`, path: file })
        }
      } else {
        mdFiles.push({ label: `prompt/${scope} (built-in fallback)`, path: systemPrompts.dirs[scope] })
      }
    }
    if (isRoot && systemPrompts.files.root.length > 0) pushPromptScope('root')
    if (systemPrompts.all) pushPromptScope('all')
    if (isRoot && mdContents.needsBootstrap && systemPrompts.bootstrap) pushPromptScope('bootstrap')
    return {
      toolNames: allToolNames,
      skillNames: yamlConfig?.skills ?? [],
      mdFiles,
    }
  }
}

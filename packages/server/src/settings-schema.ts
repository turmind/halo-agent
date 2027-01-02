/**
 * Settings schema registry — aggregates declared parameters from these sources:
 *
 *   1. **General** (built-in)            — server's own behavior knobs (compaction,
 *                                            sandbox, session limits…). Hardcoded
 *                                            below since the server itself is the
 *                                            "declarer".
 *   2. **Provider secrets**              — declared in `models/<provider-id>.yaml`
 *                                            (or its `models.d/` hub copy)
 *                                            under `secrets:`. Stored at
 *                                            `<provider-id>.secrets.<key>`.
 *   3. **Skill params/secrets**          — declared in
 *                                            `skills/<skill-id>/config.yaml`.
 *                                            Stored at
 *                                            `<skill-id>.params.<key>` /
 *                                            `<skill-id>.secrets.<key>`.
 *   4. **Extension params/secrets**      — declared in a canvas extension's
 *                                            `halo-extension.json` `settings`.
 *                                            Stored at `ext-<id>.params.<key>` /
 *                                            `ext-<id>.secrets.<key>` (global only).
 *   5. **A2A remote tokens**             — one per `auth: bearer` remote in
 *                                            `secrets/a2a-remotes.yaml`. Stored
 *                                            at `a2a.secrets.<remote>`.
 *
 * Each declared field carries enough metadata for the admin UI to render a
 * proper input (label, help text, secret masking, default placeholder).
 *
 * Storage layout for *values* lives in the user's settings.yaml:
 *
 *   general:                       # the only "namespace" without an id
 *     compact: { keep_messages: 5 }
 *   aws-bedrock-claude-invoke:     # provider id → namespace
 *     secrets:
 *       access_key_id: AKIA…
 *   tavily-search:                 # skill id → namespace
 *     params:
 *       api_key: …
 *
 * The registry is rebuilt on every read (cheap; just reads a few yaml files).
 * Callers that need it many times in one request should call once and reuse.
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'
import { DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES } from './tools/sandbox.js'
import { loadProviders } from './models/registry.js'
import { getSnapshot as getExtensionsSnapshot } from './extensions/registry.js'
import { extensionSkillIds, listSkillDirs } from './agents/skill-sources.js'
import { createMtimeCache } from './routes/mtime-cache.js'
import { loadRemotes } from './a2a/remotes.js'

const GLOBAL_AGENTS_DIR = path.join(homedir(), '.halo', 'global', 'agents')

export type FieldKind = 'param' | 'secret'
/**
 * Value type. Drives the UI control:
 *   - `string` → text input (default)
 *   - `int` / `float` → number input with appropriate step
 *   - `boolean` → toggle
 *   - `enum` → dropdown (requires `options`)
 *
 * Stored as YAML scalar of the matching native type. Server-side reads still
 * coerce defensively (a yaml `"3"` reads fine as int).
 */
export type FieldType = 'string' | 'int' | 'float' | 'boolean' | 'enum'

export interface SchemaField {
  key: string                      // leaf key (no namespace prefix)
  kind: FieldKind
  /** Value type — defaults to `'string'` when omitted. */
  type?: FieldType
  /** For `type: 'enum'` — allowed values. UI renders as dropdown. */
  options?: string[]
  /** For `type: 'enum'` — display labels parallel to `options`. Lets the
   *  UI show user-friendly text (e.g. "中文" for `zh-CN`) while the stored
   *  value stays a stable code. Length must match `options`; fall back to
   *  the option code when missing. */
  optionLabels?: string[]
  description?: string
  description_zh?: string
  /** Default placeholder shown when value is empty. May contain `<<ENV>>`. */
  default?: string
  /** Example shown as the empty input's hint — unlike `default`, not a value
   *  anything falls back to. */
  placeholder?: string
  /** UI hint: render as password input + mask value in API responses. */
  secret?: boolean
  /** True when the field is read from the global settings only — workspace
   *  overrides are ignored at runtime. UI should disable the workspace input
   *  and show a "global only" hint so users don't waste time editing it. */
  globalOnly?: boolean
  /** Read once at server boot (config.ts object literal / boot-time init) —
   *  a saved change only applies after a restart. UI shows a notice on save. */
  restartRequired?: boolean
  /** UI hint: render inside the collapsed "Advanced" area. */
  advanced?: boolean
  /** For `type: 'int' | 'float'` — inclusive bounds; PUT / PATCH reject a
   *  value outside them with 400. */
  min?: number
  max?: number
}

export interface SchemaSection {
  /** Namespace id used in settings.yaml — provider id or skill id. */
  namespaceId: string
  /** Origin: where this section was declared. */
  source: 'general' | 'provider' | 'skill' | 'agent' | 'extension'
  /** Human label for the section header. */
  displayName: string
  displayName_zh?: string
  description?: string
  description_zh?: string
  fields: SchemaField[]
}

/** Built-in hidden files for the hidden_files description — SQLite -wal/-shm
 *  sidecars folded into one "plus sidecars" note to keep the text readable. */
/** A2A egress allowlist default (general.a2a.url_allowlist) — the one copy.
 *  Lives here, not in config.ts: config.ts imports this module (a reverse
 *  import is a load-order cycle); config.ts re-exports it for a2a/url-policy. */
export const DEFAULT_A2A_URL_ALLOWLIST = '100.64.0.0/10,*.ts.net'

const DEFAULT_FILES_SUMMARY = DEFAULT_HIDDEN_FILES.filter((f) => !/-(wal|shm)$/.test(f)).join(', ')

/** General settings — built-in declarations for the server's own knobs. */
function generalSection(): SchemaSection {
  return {
    namespaceId: 'general',
    source: 'general',
    displayName: 'General',
    displayName_zh: '常规',
    description: 'Server behavior parameters (session limits, compaction, sandbox, logging).',
    description_zh: '服务端行为参数（会话限制、压缩、沙箱、日志）。',
    // Every general.* field is globalOnly — config.ts reads them via
    // settingsValue() from the global settings.yaml only; per-workspace
    // layering is for namespaced params/secrets (getServerSecret) — except
    // evolution.level and evolution.auto_apply_threshold: how far evo may act
    // on its own is a property of the workspace (an open one at L0, a private
    // one at L2/L3), read per workspace by evoLevelFor / autoApplyThresholdFor.
    fields: ([
      // system-wide language preference. Read by internal agents (evo, score)
      // that don't load INSTRUCTIONS.md, and available to anything else that
      // wants a language hint without inspecting per-session state.
      { key: 'language', type: 'enum', options: ['en-US', 'zh-CN'], optionLabels: ['English', '中文'], globalOnly: true, description: 'System language (BCP-47). Drives the admin UI language, the system notices in chats, and any internal agents (evo / score) that don\'t load INSTRUCTIONS.md. Single source of truth.', description_zh: '系统语言（BCP-47 区域码）。admin UI、聊天里的系统提示，以及不加载 INSTRUCTIONS.md 的内部 agent（evo / score）共用。单一来源。', default: 'en-US' },
      // admin UI color theme. Consumed only by the admin frontend (shared/theme);
      // stored server-side so the choice follows the user across browsers.
      { key: 'theme', type: 'enum', options: ['dark', 'light', 'midnight', 'warm'], optionLabels: ['Dark', 'Light', 'Midnight', 'Warm'], globalOnly: true, description: 'Admin UI color theme.', description_zh: 'Admin 界面配色主题。', default: 'dark' },
      // admin UI style (shape / spacing / type), orthogonal to `theme` (colors).
      // Same plumbing as theme: consumed only by the admin frontend.
      { key: 'ui_style', type: 'enum', options: ['classic', 'soft', 'modern'], optionLabels: ['Classic', 'Soft', 'Modern'], globalOnly: true, description: 'Admin UI style — shape, spacing and type size, independent of the color theme. Modern (default) is a compact panelled IDE look; Soft uses rounder, roomier floating cards; Classic is the original flat IDE look.', description_zh: 'Admin 界面风格（圆角、间距、字号），与配色主题互相独立。现代（默认）= 紧凑的分块 IDE 外观；柔和 = 更圆润宽松的浮动卡片；经典 = 原来的扁平 IDE 外观。', default: 'modern' },
      { key: 'agent.max_retries', type: 'int', globalOnly: true, restartRequired: true, description: 'Max attempts per model call on transient errors (rate limit, 5xx, network). Backoff grows between attempts.', description_zh: '单次模型调用遇到瞬态错误（限流、5xx、网络）时的最大尝试次数，重试间隔递增。', default: '5' },
      // server — network-facing knobs; global-only since they alter how the
      // server itself authenticates clients.
      { key: 'server.trust_proxy', type: 'boolean', globalOnly: true, description: 'Trust the x-forwarded-for header for client IP resolution (brute-force rate limiting). Enable ONLY when a reverse proxy you control sits in front and rewrites the header — otherwise clients can forge it to bypass lockouts.', description_zh: '信任 x-forwarded-for 请求头解析客户端 IP（暴力破解限速用）。仅当前面有你控制的反向代理并会重写该头时才开启——否则客户端可伪造绕过锁定。', default: 'false' },
      // session
      { key: 'session.max_queue_size', type: 'int', globalOnly: true, restartRequired: true, description: 'Maximum queued messages per session', description_zh: '每个会话最大排队消息数', default: '256' },
      { key: 'session.max_nesting_depth', type: 'int', globalOnly: true, restartRequired: true, description: 'Maximum session nesting depth for agent delegation', description_zh: 'Agent 委派的最大会话嵌套深度', default: '16' },
      // compact
      { key: 'compact.compress_at', type: 'float', globalOnly: true, description: 'Auto-compact threshold as a fraction of max context (e.g. 0.9 = compact when 90% full)', description_zh: '自动压缩阈值，最大上下文的比例（如 0.9 表示用满 90% 时压缩）', default: '0.9' },
      { key: 'compact.keep_messages', type: 'int', globalOnly: true, restartRequired: true, description: 'Recent messages kept intact during compaction', description_zh: '压缩时保留最后多少条消息不动', default: '5' },
      { key: 'compact.max_summary_input', type: 'int', globalOnly: true, restartRequired: true, description: 'Max chars fed into local truncation fallback', description_zh: '本地截断兜底时的总输入字符上限', default: '15000' },
      { key: 'compact.max_message_slice', type: 'int', globalOnly: true, restartRequired: true, description: 'Max chars kept per old message during local truncation', description_zh: '本地截断兜底时每条旧消息保留的最大字符数', default: '800' },
      // sandbox (Linux bwrap / macOS sandbox-exec) — global-only: these define the security
      // boundary agents run inside; a workspace overriding them could lift
      // its own sandbox constraints.
      { key: 'sandbox.hidden_dirs', globalOnly: true, description: `Extra comma-separated dirs to hide from workspace/readonly sessions (Linux bwrap / macOS sandbox-exec). Applies only to those sessions — Full sessions, the admin file explorer and the terminal are not affected. Added to the built-in list, which is always included and can't be removed here: ${DEFAULT_HIDDEN_DIRS.join(', ')}.`, description_zh: `额外要对 workspace/readonly 会话隐藏的目录（逗号分隔，Linux bwrap / macOS sandbox-exec）。只对这两类会话生效，Full 会话、文件浏览器、终端不受影响。会追加到内置列表之后，内置项始终在列表中、不能在这里移除：${DEFAULT_HIDDEN_DIRS.join('、')}。`, default: '' },
      { key: 'sandbox.writable_dirs', globalOnly: true, description: 'Comma-separated dirs writable inside the sandbox besides the workspace (Linux / macOS) — for external CLIs that keep local state, e.g. ~/.kiro,~/.local/share/kiro-cli. Not applied to readonly sessions.', description_zh: '除 workspace 外在沙箱内可写的目录（逗号分隔，Linux / macOS）——给需要本地状态的外部 CLI 用，如 ~/.kiro,~/.local/share/kiro-cli。readonly 会话不生效。', default: '' },
      { key: 'sandbox.hidden_files', globalOnly: true, description: `Extra comma-separated files to hide from workspace/readonly sessions — read as empty (Linux / macOS). Applies only to those sessions — Full sessions, the admin file explorer and the terminal are not affected. Added to the built-in list, which is always included and can't be removed here: ${DEFAULT_FILES_SUMMARY} (plus their -wal / -shm sidecars).`, description_zh: `额外要对 workspace/readonly 会话隐藏的文件，读到的是空文件（逗号分隔，Linux / macOS）。只对这两类会话生效，Full 会话、文件浏览器、终端不受影响。会追加到内置列表之后，内置项始终在列表中、不能在这里移除：${DEFAULT_FILES_SUMMARY}（及其 -wal / -shm 附属文件）。`, default: '' },
      // logging
      { key: 'logging.level', type: 'enum', options: ['debug', 'info', 'warn', 'error'], globalOnly: true, restartRequired: true, description: 'Log level', description_zh: '日志级别', default: 'warn' },
      // observability (OpenTelemetry). Read once at boot by observability/otel.ts
      // and mapped onto the standard OTEL_* env vars — hence "takes effect on
      // restart" everywhere below. Children don't inherit those settings-derived
      // vars (child-env.ts), so each evo cli run re-reads settings; cron runs in
      // the server process and follows its boot-time values.
      { key: 'observability.endpoint', type: 'string', globalOnly: true, restartRequired: true, description: 'OTLP base URL of an OpenTelemetry collector (e.g. http://localhost:4318). Traces, metrics and logs are all exported there over OTLP http/protobuf — http:// or https://, on the collector\'s OTLP/HTTP port (4318 by default); gRPC (4317) is not supported. Empty = observability off. Takes effect on server restart (cron runs included — they run in the server); evolution runs use the new value on their next run.', description_zh: 'OpenTelemetry collector 的 OTLP 基础地址（如 http://localhost:4318），trace / metrics / 日志三类信号都以 OTLP http/protobuf 发到这里。http:// 或 https:// 均可，端口须是 collector 的 OTLP/HTTP 端口（默认 4318），不支持 gRPC（4317）。留空 = 关闭。重启服务后生效（cron 任务在服务进程内运行，同样需重启）；evolution 任务下次运行即用新值。', default: '' },
      { key: 'observability.service_name', type: 'string', globalOnly: true, restartRequired: true, description: 'OTel resource service.name reported for this server. Takes effect on server restart (cron runs included — they run in the server); evolution runs use the new value on their next run.', description_zh: '本服务在 OTel 中上报的 service.name。重启服务后生效（cron 任务在服务进程内运行，同样需重启）；evolution 任务下次运行即用新值。', default: 'halo' },
      { key: 'observability.headers', type: 'string', secret: true, globalOnly: true, restartRequired: true, description: 'Extra headers for every OTLP request, comma-separated k=v (e.g. authorization=Bearer …). Takes effect on server restart (cron runs included — they run in the server); evolution runs use the new value on their next run.', description_zh: '附加到每个 OTLP 请求的 header，逗号分隔的 k=v（如 authorization=Bearer …）。重启服务后生效（cron 任务在服务进程内运行，同样需重启）；evolution 任务下次运行即用新值。', default: '' },
      { key: 'observability.capture_content', type: 'boolean', globalOnly: true, restartRequired: true, description: 'Put prompt / completion / tool argument and result text on spans (gen_ai.*.messages etc.). Off = only metadata (model, tokens, latency, tool names). Env OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT (true / false) overrides. Takes effect on server restart (cron runs included — they run in the server); evolution runs use the new value on their next run.', description_zh: '是否把提示词 / 模型输出 / 工具参数与结果正文写到 span 上（gen_ai.*.messages 等）。关 = 只上报元数据（模型、token、耗时、工具名）。环境变量 OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT（true / false）优先。重启服务后生效（cron 任务在服务进程内运行，同样需重启）；evolution 任务下次运行即用新值。', default: 'false' },
      // Notebook kernels (jupyter/manager.ts). Global-only: kernels run
      // unsandboxed as the service user, like the terminal. Read per spawn.
      { key: 'jupyter.enabled', type: 'boolean', globalOnly: true, description: 'Allow notebook execution: the ipynb viewer can start kernels through a local Jupyter server (runs as the Halo service user, unsandboxed, like the terminal).', description_zh: '允许运行 notebook：ipynb 查看器可通过本机 Jupyter server 启动内核（以 Halo 服务用户身份运行、不进沙箱，与终端相同）。', default: 'true' },
      { key: 'jupyter.path', type: 'string', globalOnly: true, description: 'Full path to the `jupyter` executable (e.g. /home/me/.venvs/jupyter/bin/jupyter). Empty = find `jupyter` on PATH. Needs jupyter_server + ipykernel (pip install jupyter_server ipykernel). Applies the next time the Jupyter server starts.', description_zh: '`jupyter` 可执行文件的完整路径（如 /home/me/.venvs/jupyter/bin/jupyter）。留空 = 在 PATH 上查找 `jupyter`。需要 jupyter_server + ipykernel（pip install jupyter_server ipykernel）。下次启动 Jupyter server 时生效。', default: '' },
      // A2A (plans/a2a.md). Global-only: the URL allowlist is an egress boundary
      // a workspace must not widen; public_url names this server to peers.
      { key: 'a2a.public_url', type: 'string', globalOnly: true, description: 'Origin peers use to reach this server for A2A (e.g. http://myhost.tailnet.ts.net:9527): the agent card\'s interface URL and the webhook URL given to remotes. Empty = derived from the request Host. Env HALO_A2A_PUBLIC_URL overrides.', description_zh: '对端访问本服务的 A2A 源地址（如 http://myhost.tailnet.ts.net:9527）：用于 agent card 的接口 URL 和交给远端的 webhook URL。留空则按请求 Host 推导。环境变量 HALO_A2A_PUBLIC_URL 优先。', default: '' },
      { key: 'a2a.url_allowlist', type: 'string', globalOnly: true, description: 'Comma-separated CIDRs / host patterns A2A may reach besides public https (push webhooks, remote cards and RPC). Private / loopback ranges are refused unless listed; plain http is allowed only to listed hosts / ranges. Link-local (169.254.0.0/16, fe80::/10) is always refused.', description_zh: 'A2A 除公网 https 之外允许访问的 CIDR / 主机模式（逗号分隔，用于 push webhook、远端 card 和 RPC）。私网 / 回环地址必须列出才允许；明文 http 只允许列出的主机 / 网段。链路本地地址（169.254.0.0/16、fe80::/10）始终拒绝。', default: DEFAULT_A2A_URL_ALLOWLIST },
      // Outbound proxy (outbound-proxy.ts). Global-only: a machine's way out,
      // not a workspace's. Read per spawn / request — no restart.
      { key: 'outbound_proxy.enabled', type: 'boolean', globalOnly: true, description: 'Route outbound traffic through the proxy below: shell_exec, newly opened Terminals, notebook kernels and evolution runs get http_proxy / https_proxy (and the upper-case forms) in their env, and web_fetch and A2A requests to remotes go through it. localhost / 127.0.0.1 / ::1 always connect directly. Off = Halo sets no proxy vars (any the server inherited still pass). Applies on the next command / request; a Terminal already open keeps its env.', description_zh: '让出站流量走下面的代理：shell_exec、新开的 Terminal、notebook 内核和 evolution 运行的环境变量里会设上 http_proxy / https_proxy（大写形式也一起设），web_fetch 和发往 A2A 远端的请求也走代理。localhost / 127.0.0.1 / ::1 始终直连。关闭后 Halo 不设任何代理变量（服务进程本身继承的照常传下去）。下一条命令 / 请求即生效；已经打开的 Terminal 保持原来的环境。', default: 'false' },
      { key: 'outbound_proxy.url', type: 'string', globalOnly: true, description: 'Proxy address, http:// or https:// (e.g. http://127.0.0.1:12334 for a local Hiddify / Clash). No user:pass@ in the URL — put credentials in Token. Empty = proxy off even when enabled.', description_zh: '代理地址，http:// 或 https://（如本地 Hiddify / Clash 的 http://127.0.0.1:12334）。URL 里不能带 user:pass@，凭证填到 Token。留空时即使打开开关也不走代理。', default: '', placeholder: 'http://127.0.0.1:12334' },
      { key: 'outbound_proxy.token', type: 'string', secret: true, globalOnly: true, description: 'Optional proxy credential: user:password, or a bare token (sent as the user name, empty password). Sent as Basic auth — in the proxy URL\'s user-info for child processes (the form curl / git / pip read), as Proxy-Authorization for web_fetch and A2A. Leave empty for a proxy without auth.', description_zh: '可选的代理凭证：user:password，或单独一个 token（作为用户名，密码为空）。以 Basic 认证发送——子进程放在代理 URL 的 user-info 里（curl / git / pip 都认这种写法），web_fetch 和 A2A 用 Proxy-Authorization 头。代理不需要鉴权就留空。', default: '' },
      // self-evolution (see plans/self-evolution.md). The level and the
      // auto-apply threshold are per workspace (read where a run's workspace is
      // known: the pre-compact trigger, the wrapper's auto-apply verdict and
      // recheck). The rest stays global-only: the ticker's slots, timeouts and
      // retries are server-wide, and pre-compact snapshots are a server switch.
      { key: 'evolution.level', type: 'enum', options: ['L0', 'L1', 'L2', 'L3'], description: 'Self-evolution capability ladder. L0: manual only — drafts via /evo, manual approve/reject. L1: L0 plus automatic drafting on pre-compact. L2: L1 plus auto-applying prompt-only changes that score above evolution.auto_apply_threshold. L3: L2 plus auto-applying capability changes (agent.yaml tools / model, skill invocation). Auto-applied changes still pass the regression check and can be rolled back from the Evolution tab. Queued runs always execute regardless of level.', description_zh: '自我进化等级。L0：仅手动——通过 /evo 起草，手动 approve/reject。L1：在 L0 基础上，压缩前（pre-compact）自动起草。L2：在 L1 基础上，对评分超过 evolution.auto_apply_threshold 的纯提示词改动自动应用。L3：在 L2 基础上，对能力类改动（agent.yaml 的工具/模型、skill 调用方式）也自动应用。自动应用照样过回归检查，可在 Evolution 页回滚。已排队的 run 不受等级影响，始终执行。', default: 'L0' },
      { key: 'evolution.auto_apply_threshold', type: 'int', min: 0, max: 100, description: 'Minimum average score (0–100) for auto-apply at L2/L3. Also required: confidence high, behavior ≥ 70, lint 100, all sandbox checks passed. Ignored at L0/L1.', description_zh: 'L2/L3 自动应用要求的最低平均分（0–100）。另需同时满足：confidence 为 high、behavior ≥ 70、lint 为 100、沙箱检查全部通过。L0/L1 下忽略。', default: '80' },
      { key: 'evolution.max_concurrent_run', type: 'int', globalOnly: true, description: 'Max concurrent evo run wrappers (drafting patches).', description_zh: '同时运行的 evo run wrapper 上限（起草 patch）。', default: '1' },
      { key: 'evolution.max_concurrent_apply', type: 'int', globalOnly: true, description: 'Max concurrent evo apply wrappers (merging patches).', description_zh: '同时运行的 evo apply wrapper 上限（合并 patch）。', default: '1' },
      { key: 'evolution.run_timeout_minutes', type: 'int', globalOnly: true, description: 'Heartbeat timeout for run wrappers. The wrapper writes a heartbeat every 60s for as long as it lives, so exceeding this means the wrapper process died — the row is requeued (or marked timeout past max_attempts). This is dead-wrapper detection latency, NOT a budget for slow models; the per-phase model budget is the wrapper-internal cap (draft 60min, other phases 45min).', description_zh: 'run wrapper 心跳超时（分钟）。wrapper 存活期间每 60 秒写一次心跳，超时即视为 wrapper 进程已死，任务重排（超过 max_attempts 则标 timeout）。这是死 wrapper 的检测延迟，不是慢模型的运行预算——单阶段模型预算是 wrapper 内部的上限（起草 60 分钟，其余阶段 45 分钟）。', default: '12' },
      { key: 'evolution.apply_timeout_minutes', type: 'int', globalOnly: true, description: 'Heartbeat timeout for apply wrappers.', description_zh: 'apply wrapper 心跳超时（分钟）。', default: '5' },
      { key: 'evolution.max_attempts', type: 'int', globalOnly: true, description: 'How many times the ticker may try to spawn a wrapper for a single row before giving up. Stops infinite retry loops on permanently broken tasks.', description_zh: 'ticker 为单条任务尝试拉起 wrapper 的最大次数，超过后放弃。避免坏任务无限重试。', default: '3' },
      { key: 'evolution.triggers.pre_compact', type: 'boolean', globalOnly: true, description: 'Snapshot the session right before compaction so evo can analyze it. /evo is always available regardless of this setting.', description_zh: '在 compact 前快照会话供 evo 分析。/evo 总是可用，与此开关无关。', default: 'true' },
      // limits — runtime caps that protect against runaway tool output / UI
      // freezes. All read live from settings.yaml so changes take effect on
      // the next tool call without a server restart.
      { key: 'limits.shell_output_bytes', type: 'int', globalOnly: true, description: 'Max bytes captured from a single shell_exec call (stdout+stderr combined). Output past this is truncated; the agent sees a "[truncated]" marker.', description_zh: '单次 shell_exec 最多保留的输出字节数（stdout+stderr 合计）。超出部分截断，agent 会看到 [truncated] 标记。', default: String(5 * 1024 * 1024) },
      { key: 'limits.web_fetch_bytes', type: 'int', globalOnly: true, description: 'Max bytes downloaded by a single web_fetch call.', description_zh: '单次 web_fetch 最多下载的字节数。', default: String(50 * 1024) },
      { key: 'limits.grep_default_matches', type: 'int', globalOnly: true, description: 'Default match cap for the grep tool when the call site does not pass an explicit `max`.', description_zh: 'grep 工具未显式传 `max` 参数时的默认匹配上限。', default: '50' },
      { key: 'limits.tool_result_render_chars', type: 'int', globalOnly: true, description: 'Per-tool-result cap on the content fed back to the LLM. Larger results are truncated (with a "[Content truncated]" marker telling the model to re-run with narrower scope) to protect the context window and prompt cache. The UI/admin chat panel shows a far larger slice — see tool_result_ui_chars.', description_zh: '每条 tool result 回传给 LLM 的内容长度上限。超出部分会被截断（并附 [Content truncated] 标记提示模型缩小范围重查），以保护上下文窗口和提示词缓存。UI/admin 聊天面板展示的内容上限要大得多，见 tool_result_ui_chars。', default: '8000' },
      { key: 'limits.tool_result_ui_chars', type: 'int', globalOnly: true, description: 'Per-tool-result cap on the content stored for UI display (admin/web chat panel). Far larger than the LLM cap so the full output of a normal command stays visible, but bounded so a multi-MB `cat` does not bloat the session file, the WS payload, or the browser render. Output past this is truncated with a marker pointing at file_read for the complete content.', description_zh: '每条 tool result 存给 UI 展示（admin/web 聊天面板）的内容长度上限。远大于 LLM 上限，保证普通命令的完整输出都能看到；但仍有界，避免 cat 个几 MB 的文件撑爆会话文件、WS 传输和浏览器渲染。超出部分截断并附标记，提示用 file_read 看完整内容。', default: String(64 * 1024) },
      { key: 'limits.auto_report_chars', type: 'int', globalOnly: true, description: 'Cap on the auto-report a finished sub-agent delivers to its parent. Longer reports are truncated with a pointer to get_session_output for the full text.', description_zh: '子会话完成后自动上报给父会话的内容长度上限。超出截断，并提示用 get_session_output 取全文。', default: '8192' },
      { key: 'limits.terminal_scrollback_lines', type: 'int', globalOnly: true, description: 'Scrollback lines the server keeps per terminal, restored to every page that attaches (reconnect, another browser or device). Applies to terminals opened after the change.', description_zh: '服务端为每个终端保留的回滚行数，任何页面接入（重连、换浏览器或设备）时恢复。修改后对新开的终端生效。', default: '5000' },
    ] as Array<Omit<SchemaField, 'kind'>>).map((f) => ({
      ...f,
      kind: 'param' as const,
      // Only language + theme + ui_style stay in the open; everything else is
      // folded under the UI's collapsed "Advanced" area.
      advanced: f.key !== 'language' && f.key !== 'theme' && f.key !== 'ui_style',
    })),
  }
}

// loadSettingsSchema runs once per `{{params}}` render in shell_exec, so the
// per-skill config.yaml / SKILL.md reads are cached by file mtime (one stat
// per file when warm). Cached objects are shared — callers only read them.
const _yamlCache = createMtimeCache<Record<string, unknown> | null>()
const _skillNameCache = createMtimeCache<string | null>()

function readYamlFile(p: string): Record<string, unknown> | null {
  try {
    const { mtimeMs } = fs.statSync(p)
    const hit = _yamlCache.get(p, mtimeMs)
    if (hit !== undefined) return hit
    const parsed = YAML.parse(fs.readFileSync(p, 'utf-8'))
    return _yamlCache.set(p, mtimeMs, parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null)
  } catch {
    return null
  }
}

const VALID_TYPES = new Set<FieldType>(['string', 'int', 'float', 'boolean', 'enum'])

function normalizeFieldList(raw: unknown, kind: FieldKind): SchemaField[] {
  if (!Array.isArray(raw)) return []
  const out: SchemaField[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.key !== 'string' || !r.key) continue
    const type = typeof r.type === 'string' && VALID_TYPES.has(r.type as FieldType) ? r.type as FieldType : undefined
    const options = Array.isArray(r.options) ? r.options.filter((v) => typeof v === 'string') as string[] : undefined
    const optionLabels = Array.isArray(r.optionLabels) && options && r.optionLabels.length === options.length
      ? r.optionLabels.filter((v) => typeof v === 'string') as string[]
      : undefined
    // YAML lets `default: 0.8` come through as a number — coerce to string
    // since our SchemaField stores defaults as the canonical string form.
    const defaultRaw = r.default
    const defaultStr = defaultRaw == null
      ? undefined
      : typeof defaultRaw === 'string'
        ? defaultRaw
        : String(defaultRaw)
    out.push({
      key: r.key,
      kind,
      type,
      options,
      optionLabels,
      description: typeof r.description === 'string' ? r.description : undefined,
      description_zh: typeof r.description_zh === 'string' ? r.description_zh : undefined,
      default: defaultStr,
      secret: r.secret === true,
    })
  }
  return out
}

/** Collect each effective provider's `secrets:` declaration — the merged
 *  `models/` + `models.d/` view, so a hub-only provider gets its form too. */
function providerSections(): SchemaSection[] {
  const sections: SchemaSection[] = []
  for (const { id, data: parsed } of loadProviders().effective) {
    const fields = normalizeFieldList(parsed.secrets, 'secret')
    if (fields.length === 0) continue
    sections.push({
      namespaceId: id,
      source: 'provider',
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : id,
      displayName_zh: typeof parsed.displayName_zh === 'string' ? parsed.displayName_zh : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      description_zh: typeof parsed.description_zh === 'string' ? parsed.description_zh : undefined,
      fields,
    })
  }
  return sections
}

/** Read one skill directory and turn its config.yaml + SKILL.md
 *  frontmatter into a SchemaSection. Returns null if the skill has no
 *  declarations to surface. Pulled out so it can be called from both
 *  the global and the workspace skills walk. */
function buildSkillSection(skillsDir: string, skillId: string): SchemaSection | null {
  const configPath = path.join(skillsDir, skillId, 'config.yaml')
  if (!fs.existsSync(configPath)) return null
  const parsed = readYamlFile(configPath)
  if (!parsed) return null
  const params = normalizeFieldList(parsed.params, 'param')
  const secrets = normalizeFieldList(parsed.secrets, 'secret')
  if (params.length === 0 && secrets.length === 0) return null
  // Display name comes from SKILL.md frontmatter (`name`); descriptions
  // come from config.yaml. zh fallbacks honour the same {field, field_zh}
  // convention as everywhere else.
  let displayName = skillId
  try {
    const mdPath = path.join(skillsDir, skillId, 'SKILL.md')
    const { mtimeMs } = fs.statSync(mdPath)
    let name = _skillNameCache.get(mdPath, mtimeMs)
    if (name === undefined) {
      const m = fs.readFileSync(mdPath, 'utf-8').match(/^---\s*\n([\s\S]*?)\n---/)
      const nameMatch = m?.[1].match(/^name:\s*(.+)$/m)
      name = _skillNameCache.set(mdPath, mtimeMs, nameMatch ? nameMatch[1].trim() : null)
    }
    if (name) displayName = name
  } catch { /* skill without SKILL.md still ok */ }
  return {
    namespaceId: skillId,
    source: 'skill',
    displayName,
    displayName_zh: typeof parsed.displayName_zh === 'string' ? parsed.displayName_zh : undefined,
    description: typeof parsed.description === 'string' ? parsed.description : undefined,
    description_zh: typeof parsed.description_zh === 'string' ? parsed.description_zh : undefined,
    fields: [...params, ...secrets],
  }
}

/**
 * Walk `skills/<id>/config.yaml` and collect declarations. When
 * `workspaceRoot` is supplied, *also* scans
 * `<workspaceRoot>/.halo/skills/<id>/config.yaml` and merges — workspace
 * skills with the same id as a global one win (same precedence
 * convention as `agent-loader.resolveSkillPath`). This is what makes a
 * workspace-private skill's params show up under Settings → Skills, so
 * users can configure host/port/token in the admin UI rather than
 * hand-editing settings.yaml. Without this merge, only globally-deployed
 * skills surfaced their declarations and workspace skills were
 * config-invisible. Skills shipped by installed extensions are walked too
 * (lowest precedence) — same `<skill-id>.params.*` namespace.
 */
function skillSections(workspaceRoot?: string): SchemaSection[] {
  const byId = new Map<string, SchemaSection>()
  // Lowest precedence first so higher sources overlay: extension skills
  // (skill-sources.ts), then global, then workspace.
  for (const { id, dir } of listSkillDirs(workspaceRoot).reverse()) {
    const section = buildSkillSection(path.dirname(dir), id)
    if (section) byId.set(section.namespaceId, section)
  }
  return [...byId.values()]
}

/**
 * Walk `agents/<id>/agent-config.yaml` and collect declarations.
 *
 * Mirrors `skillSections` — agents that need their own params/secrets put
 * them here. Settings UI then groups them under the agent's display name.
 * Note: `agent.yaml` is the agent's own immutable identity (model id, tools,
 * system prompt). `agent-config.yaml` is the per-user-tunable surface.
 */
function agentSections(): SchemaSection[] {
  const sections: SchemaSection[] = []
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(GLOBAL_AGENTS_DIR, { withFileTypes: true }) } catch { return sections }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const agentId = entry.name
    const configPath = path.join(GLOBAL_AGENTS_DIR, agentId, 'agent-config.yaml')
    if (!fs.existsSync(configPath)) continue
    const parsed = readYamlFile(configPath)
    if (!parsed) continue
    const params = normalizeFieldList(parsed.params, 'param')
    const secrets = normalizeFieldList(parsed.secrets, 'secret')
    if (params.length === 0 && secrets.length === 0) continue
    // Display name comes from agent.yaml; falls back to the directory id.
    let displayName = agentId
    try {
      const ay = readYamlFile(path.join(GLOBAL_AGENTS_DIR, agentId, 'agent.yaml'))
      if (ay && typeof ay.name === 'string') displayName = ay.name
    } catch { /* agent without yaml still ok */ }
    sections.push({
      namespaceId: agentId,
      source: 'agent',
      displayName,
      displayName_zh: typeof parsed.displayName_zh === 'string' ? parsed.displayName_zh : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      description_zh: typeof parsed.description_zh === 'string' ? parsed.description_zh : undefined,
      fields: [...params, ...secrets],
    })
  }
  return sections
}

/**
 * Build the full settings schema by aggregating all declared sections.
 * General first, then providers, skills, agents — admin UI re-groups under
 * navigation headings.
 *
 * Pass `workspaceRoot` to additionally surface any workspace-scoped
 * skill declarations (under `<workspaceRoot>/.halo/skills/<id>/config.yaml`).
 * Without it the schema only covers globally-deployed skills.
 */
export function loadSettingsSchema(workspaceRoot?: string): SchemaSection[] {
  return [generalSection(), ...a2aSections(), ...providerSections(), ...skillSections(workspaceRoot), ...agentSections(), ...extensionSections()]
}

/** Outbound A2A bearer tokens — one `a2a.secrets.<remote>` field per
 *  `auth: bearer` remote in a2a-remotes.yaml (sigv4 remotes sign with AWS
 *  creds, no token). Not globalOnly: outbound.ts reads it via getServerSecret,
 *  so a workspace value overrides global. No bearer remote → no section. */
function a2aSections(): SchemaSection[] {
  const fields: SchemaField[] = Object.values(loadRemotes()).filter((r) => r.auth === 'bearer').map((r) => ({
    key: r.name,
    kind: 'secret',
    secret: true,
    description: `Bearer token for the A2A remote "${r.name}" (card: ${r.card}).`,
    description_zh: `A2A 远程 "${r.name}" 的 bearer token（card：${r.card}）。`,
  }))
  if (fields.length === 0) return []
  return [{
    namespaceId: 'a2a',
    source: 'general',
    displayName: 'A2A remotes',
    displayName_zh: 'A2A 远程',
    description: 'Tokens for the bearer remotes in ~/.halo/secrets/a2a-remotes.yaml. Prefer global: non-full sessions can read the workspace settings.yaml.',
    description_zh: '~/.halo/secrets/a2a-remotes.yaml 中 bearer 远程的 token。建议设在全局：非 full 会话可以读取工作区的 settings.yaml。',
    fields,
  }]
}

/** One section per installed extension that declares manifest `settings`,
 *  namespace `ext-<id>` (prefixed so an extension id can't collide with a
 *  skill / provider namespace). Read from the registry's cached snapshot —
 *  the manifest was already strictly validated there. Global-only: only
 *  server code (e.g. the transcribe proxy) reads these, never per workspace.
 *  A switched-off extension gets no section, like an uninstalled one; its
 *  stored values stay in settings.yaml (see extensionOffNamespaces). */
function extensionSections(): SchemaSection[] {
  const sections: SchemaSection[] = []
  for (const ext of getExtensionsSnapshot().extensions) {
    if (!ext.settings) continue
    const fields: SchemaField[] = []
    for (const kind of ['param', 'secret'] as const) {
      for (const f of ext.settings[`${kind}s`] ?? []) {
        fields.push({ ...f, kind, globalOnly: true, ...(kind === 'secret' ? { secret: true } : {}) })
      }
    }
    sections.push({
      namespaceId: `ext-${ext.id}`,
      source: 'extension',
      displayName: ext.name,
      ...(ext.description !== undefined ? { description: ext.description } : {}),
      fields,
    })
  }
  return sections
}

/** Namespaces of switched-off extensions — their `ext-<id>` plus the ids of
 *  the skills they ship (skill-sources stops listing those while off): no
 *  section while off, but their values are kept, not orphans —
 *  routes/settings.ts leaves them out of the Orphans list so nobody removes
 *  them as leftovers. They come back untouched when the extension is
 *  switched on. */
export function extensionOffNamespaces(): Set<string> {
  const off = getExtensionsSnapshot().disabled.map((e) => e.id)
  return new Set([...off.map((id) => `ext-${id}`), ...extensionSkillIds(off)])
}

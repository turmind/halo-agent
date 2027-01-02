export type Lang = 'en' | 'zh'

const messages: Record<string, Record<Lang, string>> = {
  // ── /help ──
  'help.title': { zh: '可用命令：', en: 'Available commands:' },

  // Builtin command descriptions (keyed by descriptor.name; skills fall back
  // to their SKILL.md description). execHelp looks these up by `cmd.<name>`.
  'cmd.help':    { zh: '显示此帮助', en: 'Show available commands' },
  'cmd.clear':   { zh: '清空聊天（/session new 的别名）', en: 'Clear chat (alias for /session new)' },
  'cmd.session': { zh: '管理会话', en: 'Manage sessions' },
  'cmd.workspace':      { zh: '管理工作区', en: 'Manage the workspace' },

  // ── /workspace builtin verbs ──
  'verb.workspace.info':   { zh: '显示当前工作区', en: 'Show the current workspace' },
  'verb.workspace.switch': { zh: '切换工作区（绝对路径 / $HOME 下的名字 / ~/）', en: 'Switch workspace (absolute path / a name under $HOME / ~/)' },
  'verb.workspace.setup':  { zh: '初始化 .halo 知识库', en: 'Set up the .halo knowledge files' },
  'verb.workspace.tidy':   { zh: '整理 / 精简 .halo 知识库', en: 'Tidy/prune the .halo knowledge files' },
  'verb.workspace.share':  { zh: '把工作区配置打包成可分享的 zip', en: 'Package the workspace config as a shareable zip' },
  'workspace.switch_usage': { zh: '用法：/workspace switch <路径>（绝对路径，或相对 $HOME 的名字 / ~/）', en: 'Usage: /workspace switch <path> (absolute, or a name / ~/ relative to $HOME)' },
  'cmd.evo':     { zh: '触发自我进化：分析当前会话、起草改进建议', en: 'Trigger self-evolution: analyze current session and draft improvement suggestions' },
  'cmd.agent':   { zh: '管理 Agent', en: 'Manage agents' },
  'cmd.skill':   { zh: '管理技能', en: 'Manage skills' },
  'cmd.goal':    { zh: '用目标模式推进任务（派发 + 检查，直到完成）', en: 'Run a goal loop (judge + dispatch until done)' },

  // ── /session builtin verbs ──
  'verb.session.new':       { zh: '开始新会话', en: 'Start a new session' },
  'verb.session.list':      { zh: '列出最近会话', en: 'List recent sessions' },
  'verb.session.switch':    { zh: '按编号切换会话', en: 'Switch to a session by index' },
  'verb.session.stop':      { zh: '中断当前任务', en: 'Stop the running agent task' },
  'verb.session.interrupt': { zh: '打断当前任务（排队消息会在下一轮处理）', en: 'Interrupt the running task (queued messages run next)' },
  'verb.session.compact':   { zh: '压缩上下文', en: 'Compress conversation context' },
  'verb.session.context':   { zh: '查看上下文窗口与 Agent 信息', en: 'Show context window + agent info' },
  'verb.session.info':      { zh: '查看完整会话树（主会话 + 所有子 Agent）', en: 'Show the full session tree (root + all sub-agents)' },

  // ── /agent builtin verb descriptions (shown in `/agent help`) ──
  'verb.agent.list':   { zh: '列出可用的 Agent', en: 'List usable agents' },
  'verb.agent.switch': { zh: '用指定 Agent 开始一个会话', en: 'Start a session with an agent' },
  'verb.agent.desc':   { zh: '查看某个 Agent 的模型 / 工具 / 技能', en: "Show an agent's model / tools / skills" },
  'verb.agent.delete': { zh: '删除一个 Agent（工作区或全局）', en: 'Delete an agent (workspace or global)' },
  'verb.agent.create': { zh: '创建新 Agent', en: 'Create a new agent' },
  'verb.agent.update': { zh: '修改已有 Agent', en: 'Modify an existing agent' },
  'verb.none':   { zh: '{cmd} 没有你可用的操作', en: 'No actions available to you for {cmd}' },

  // ── /skill builtin verbs ──
  'verb.skill.list':    { zh: '列出全部技能（含停用 / 覆盖状态）', en: 'List all skills (with disabled/overridden flags)' },
  'verb.skill.desc':    { zh: '查看某个技能的描述与状态', en: "Show a skill's description and status" },
  'verb.skill.disable': { zh: '停用某个技能（本工作区）', en: 'Disable a skill (this workspace)' },
  'verb.skill.enable':  { zh: '启用某个技能（本工作区）', en: 'Enable a skill (this workspace)' },
  'verb.skill.delete':  { zh: '删除一个技能（工作区或全局）', en: 'Delete a skill (workspace or global)' },
  'verb.skill.create':  { zh: '创建新技能', en: 'Create a new skill' },
  'verb.skill.update':  { zh: '修改已有技能', en: 'Modify an existing skill' },
  'skills.empty': { zh: '没有任何技能', en: 'No skills found' },
  'skills.title': { zh: '可用技能：', en: 'Skills:' },
  'skill.usage_desc': { zh: '用法：/skill desc <名称或编号>', en: 'Usage: /skill desc <name or number>' },
  'skill.usage_disable': { zh: '用法：/skill disable <名称或编号>', en: 'Usage: /skill disable <name or number>' },
  'skill.usage_enable': { zh: '用法：/skill enable <名称或编号>', en: 'Usage: /skill enable <name or number>' },
  'skill.already_disabled': { zh: '技能 "{name}" 已经是停用状态', en: 'Skill "{name}" is already disabled' },
  'skill.already_enabled': { zh: '技能 "{name}" 已经是启用状态', en: 'Skill "{name}" is already enabled' },
  'skill.usage_delete': { zh: '用法：/skill delete <名称或编号>', en: 'Usage: /skill delete <name or number>' },
  'skill.not_found': { zh: '找不到技能: {name}', en: 'Skill not found: {name}' },
  'skill.disabled_done': { zh: '⏸ 已停用技能 "{name}"（本工作区）', en: '⏸ Skill "{name}" disabled (this workspace)' },
  'skill.enabled_done': { zh: '▶ 已启用技能 "{name}"（本工作区）', en: '▶ Skill "{name}" enabled (this workspace)' },
  'skill.delete_done': { zh: '🗑 已删除技能 "{name}"（{scope}）', en: '🗑 Deleted skill "{name}" ({scope})' },
  'skill.delete_failed': { zh: '删除失败: {error}', en: 'Delete failed: {error}' },
  'skill.delete_extension': { zh: '技能 "{name}" 来自扩展 {ext}，只读，卸载扩展时一并移除；可用 /skill disable 在本工作区停用', en: 'Skill "{name}" comes from extension {ext} and is read-only — it goes away when the extension is uninstalled; use /skill disable to turn it off here' },

  // Channel-specific (currently WeChat-only)
  'cmd.qr':      { zh: '生成邀请二维码（仅管理员）', en: 'Generate invite QR (admin only)' },
  'cmd.model':   { zh: '切换当前会话的模型（仅 WS）', en: 'Switch model for this session (WS only)' },
  'cmd.retry':   { zh: '重新发送上一条消息', en: 'Resend the last user message' },

  // ── /stop ──
  'stop.no_session': { zh: '没有活跃会话', en: 'No active session' },
  'stop.already_idle': { zh: '会话已经空闲', en: 'Session is already idle' },
  'stop.done': { zh: '✅ 已中断当前任务', en: '✅ Task stopped' },

  // ── /interrupt ──
  'interrupt.no_session': { zh: '没有活跃会话', en: 'No active session' },
  'interrupt.already_idle': { zh: '会话已经空闲', en: 'Session is already idle' },
  'interrupt.done': { zh: '⏸ 已打断，将处理排队的消息', en: '⏸ Interrupted; processing any queued messages' },
  'interrupt.no_reply': { zh: '⏸ 已打断，发消息可继续', en: '⏸ Interrupted — send a message to continue' },

  // ── /compact ──
  'compact.no_session': { zh: '没有活跃会话可压缩', en: 'No active session to compact' },
  'compact.running': { zh: '当前任务还在跑，等它结束再 /session compact', en: 'Task is still running, wait for it to finish before /session compact' },
  'compact.already': { zh: '已经在压缩中', en: 'Already compacting' },
  'compact.started': { zh: '⏳ 开始压缩上下文…', en: '⏳ Compacting context…' },

  // ── /new ──
  'new.done': { zh: '✅ 已开始新会话。/session list 查看历史，/session switch <编号> 切回', en: '✅ New session started. /session list to see history, /session switch <number> to go back' },
  'new.failed': { zh: '创建失败: {error}', en: 'Failed to create: {error}' },

  // ── /list ──
  'list.empty': { zh: '没有会话。发任何消息即可开始新会话', en: 'No sessions. Send any message to start one' },
  'list.title': { zh: '会话列表（最新在前）：', en: 'Sessions (newest first):' },
  'list.switch_full': { zh: '/session switch <编号> 切换（可切到任何会话）', en: '/session switch <number> to switch (can switch to any session)' },
  'list.switch_readonly': { zh: '/session switch <编号> 切换（只读权限仅能切到自己的 [我] 会话）', en: '/session switch <number> to switch (readonly: own sessions only)' },

  // ── /switch ──
  'switch.empty': { zh: '没有会话可切换', en: 'No sessions to switch to' },
  'switch.usage': { zh: '用法：/session switch <编号>  （1-{max}）', en: 'Usage: /session switch <number>  (1-{max})' },
  'switch.readonly': { zh: '⚠️ 只读权限不允许切换到别人的会话', en: "⚠️ Readonly mode can't switch to others' sessions" },
  'switch.done': { zh: '✅ 已切换到会话 {idx}（{time}）\n{desc}', en: '✅ Switched to session {idx} ({time})\n{desc}' },

  // ── /workspace ──
  'workspace.current': { zh: '当前工作区:\n{path}', en: 'Current workspace:\n{path}' },
  'workspace.readonly': { zh: '⚠️ 只读权限不允许切换工作区', en: '⚠️ Readonly mode cannot switch workspace' },
  'workspace.not_found': { zh: '路径不存在：{path}', en: 'Path does not exist: {path}' },
  'workspace.same': { zh: '已经在这个工作区了', en: 'Already in this workspace' },
  'workspace.done': { zh: '✅ 已切换到：\n{path}', en: '✅ Switched to:\n{path}' },
  'workspace.failed': { zh: '切换失败：{error}', en: 'Failed to switch: {error}' },

  // ── Unknown command ──
  'cmd.unknown': { zh: '未知命令: {cmd}\n发 /help 查看可用命令', en: 'Unknown command: {cmd}\nSend /help to see available commands' },

  // ── Channel handler messages ──
  'handler.workspace_missing': { zh: '⚠️ 这个 bot 绑定的工作区已不存在：\n{path}\n\n请到网页端的「渠道」页更新绑定目录。', en: '⚠️ The workspace bound to this bot no longer exists:\n{path}\n\nPlease update the binding in web Channels settings.' },
  // Both hints must read as "received, will be answered" — the message IS
  // queued (sendUserMessage queues compacting/busy sessions). Telling the user
  // to re-send would make them duplicate a message that was never lost.
  'handler.compacting': { zh: '⏳ 正在整理上下文，消息已收到，整理完成后立即处理（通常 30 秒内）', en: '⏳ Compacting context — got your message, will process as soon as it finishes (usually under 30s)' },
  'handler.queued': { zh: '🔄 刚才那条还在处理中，消息已排队，请稍候', en: '🔄 Previous message still processing, queued' },
  // Outbound media upload failed — tells the user why no attachment showed up.
  // Plain text (no backticks): slack/feishu render markdown differently, and the
  // filename is already delimited by the surrounding punctuation.
  'handler.upload_failed': { zh: '⚠️ 文件上传失败：{name} — {error}', en: '⚠️ Failed to upload {name}: {error}' },
  'handler.workspace_gone': { zh: '⚠️ 工作区不存在，请到网页端更新绑定', en: '⚠️ Workspace does not exist, please update binding in web' },
  // Telegram Bot API's getFile caps downloads at 20MB — larger files can't be
  // pulled into the workspace, so tell the user instead of failing silently.
  'handler.file_too_big': { zh: '⚠️ 文件超过 20MB（Telegram Bot API 下载上限），无法接收。请改用其他方式传输，比如放到工作区里', en: '⚠️ File exceeds 20MB (Telegram Bot API download limit) and cannot be received. Please transfer it another way, e.g. put it in the workspace' },
  'handler.not_allowed': { zh: '⚠️ 你不在这个 bot 的允许列表中', en: '⚠️ You are not in this bot\'s allowed list' },
  'handler.start_greeting': { zh: '👋 Halo bot 已就绪。直接发消息开始对话。发 /help 查看可用命令。', en: '👋 Halo bot ready. Send a message to start. /help for commands.' },

  // ── /context ──
  'context.no_session': { zh: '没有活跃会话', en: 'No active session' },
  'context.not_loaded': { zh: '会话未加载', en: 'Session not loaded' },

  // ── /evo (self-evolution) ──
  'evo.full_only': { zh: '只有完全权限可以触发 /evo。', en: 'Only full access can trigger /evo.' },
  'evo.no_session': { zh: '当前没有可分析的会话。', en: 'No active root session to analyze.' },
  'evo.queued': { zh: '📝 已加入评估队列。完成后可在网页端的「自我进化」页查看。', en: '📝 Queued for evaluation. Results will appear under the admin Evolution tab.' },
  'evo.snapshot_failed': { zh: '快照失败,请查 server 日志。', en: 'Snapshot failed — check server logs.' },
  'evo.queue_failed': { zh: '入队失败,请查 server 日志。', en: 'Failed to enqueue — check server logs.' },
  // Auto-apply notice in the source session (evolution/notify.ts).
  'evo.auto_applied': { zh: '✨ 自我进化已自动应用对 {files} 的修改（评分 {avg}，{confidence}）。可在「自我进化」页查看或回滚。', en: '✨ Self-evolution auto-applied a change to {files} (score {avg}, {confidence}). Review or roll back under Evolution.' },
  'evo.auto_applied_files_more': { zh: '{files} 等 {count} 个文件', en: '{files} and {count} files in total' },
  'evo.auto_applied_observation': { zh: '另附一条结构性建议：{preview}（详见「自我进化」页）', en: 'It also left a structural suggestion: {preview} (see the Evolution tab).' },

  // ── /agent verbs (list / switch / desc / delete) ──
  'agents.empty': { zh: '没有可用的 Agent', en: 'No agents available' },
  'agents.title': { zh: '可用 Agent：', en: 'Available agents:' },
  'agent.usage': { zh: '用法：/agent switch <名称或编号>', en: 'Usage: /agent switch <name or number>' },
  'agent.not_found': { zh: '找不到 Agent: {name}', en: 'Agent not found: {name}' },
  'agent.done': { zh: '✅ 已用 Agent "{name}" 开始新会话', en: '✅ Started new session with agent "{name}"' },
  'agent.failed': { zh: '操作失败: {error}', en: 'Operation failed: {error}' },
  'agent.delete_usage': { zh: '用法：/agent delete <名称或编号>', en: 'Usage: /agent delete <name or number>' },
  'agent.delete_done': { zh: '🗑 已删除 Agent "{name}"（{scope}）', en: '🗑 Deleted agent "{name}" ({scope})' },

  // ── /goal verbs (goal mode) ──
  'goal.disabled': { zh: '目标模式已下线。', en: 'Goal mode is disabled.' },
  'verb.goal.create': { zh: '为当前会话创建目标（先对话确认内容）', en: 'Start goal intake on the current session' },
  'verb.goal.status': { zh: '查看当前目标的轮次 / 上限 / 状态', en: "Show the current goal's round / caps / state" },
  'verb.goal.pause':  { zh: '暂停目标（停止工作会话和目标会话）', en: 'Pause the goal (stops worker + goal session)' },
  'verb.goal.resume': { zh: '恢复已暂停的目标', en: 'Resume a paused goal' },
  'verb.goal.clear':  { zh: '解除目标绑定', en: 'Tear down the goal binding' },
  'goal.already_active': { zh: '⚠️ 已有进行中的目标（每个工作区同时只跑一个）：', en: '⚠️ A goal is already active (one per workspace at a time):' },
  'goal.no_session': { zh: '当前没有可绑定的主会话。', en: 'No active root session to bind.' },
  'goal.cannot_bind_goal': { zh: '不能在目标会话上再创建目标。', en: 'Cannot create a goal on a goal session.' },
  'goal.create_failed': { zh: '创建目标失败：{error}', en: 'Failed to create goal: {error}' },
  'goal.created': { zh: '🎯 目标会话已创建：{goal}\n（工作会话: {worker}）接下来在目标会话里对话，确认目标后它会开始派发任务。', en: '🎯 Goal session created: {goal}\n(worker: {worker}) Talk to the goal session to define the contract; it dispatches once you confirm.' },
  'goal.none': { zh: '这个工作区还没有目标。', en: 'No goal in this workspace yet.' },
  'goal.none_active': { zh: '没有进行中的目标。', en: 'No active goal.' },
  'goal.not_running': { zh: '没有正在运行的目标。', en: 'No running goal.' },
  'goal.not_paused': { zh: '没有已暂停的目标。', en: 'No paused goal.' },
  'goal.paused': { zh: '⏸ 目标已暂停（工作会话和目标会话都已停止）。/goal resume 恢复。', en: '⏸ Goal paused (worker + goal session stopped). /goal resume to continue.' },
  'goal.resumed': { zh: '▶️ 目标已恢复，目标会话将重新派发当前任务。', en: '▶️ Goal resumed — the goal session will re-dispatch the current work order.' },
  'goal.cleared': { zh: '🗑 目标绑定已解除，会话回到 {worker}。', en: '🗑 Goal binding cleared — the surface returns to {worker}.' },
  'goal.status_head': { zh: '状态: {status} · 轮次 {round}/{cap}', en: 'status: {status} · round {round}/{cap}' },
  'goal.status_meta': { zh: '已运行 {elapsed} · 无进展 {noProgress}/3 · 代答 {decisions}/5', en: 'elapsed {elapsed} · no-progress {noProgress}/3 · delegated decisions {decisions}/5' },
  'goal.status_worker': { zh: '工作会话: {id}', en: 'worker: {id}' },
  'goal.status_session': { zh: '目标会话: {id}', en: 'goal session: {id}' },
  'goal.status_halt': { zh: '停机原因: {reason}', en: 'halt reason: {reason}' },

  // ── Skill activation ──
  'skill.activated': { zh: '已激活技能 {cmd}', en: 'Skill {cmd} activated' },
  'skill.no_session': { zh: '无法解析会话 {session} 以做权限检查。', en: 'Cannot resolve session {session} for permission check.' },
  'skill.not_allowed': { zh: '技能 {cmd} 对 Agent「{agent}」不可用。把「{id}」加入该 Agent 的技能列表即可启用。', en: 'Skill {cmd} is not available to agent "{agent}". Add "{id}" to the agent\'s skills list to enable.' },
  'skill.disabled': { zh: '技能 {cmd} 在此工作区已停用。', en: 'Skill {cmd} is disabled for this workspace.' },
  'skill.load_failed': { zh: '加载技能失败：{error}', en: 'Failed to load skill: {error}' },
  'skill.access_required': { zh: '技能 {cmd} 需要 {required} 访问权限；当前会话为 {current}。', en: 'Skill {cmd} requires {required} access; this session has {current}.' },

  // ── WeChat-specific ──
  'wechat.ws_suffix': { zh: '\n（接下来的消息会进入这个工作区的会话）', en: '\n(Future messages will go to this workspace)' },
  'wechat.qr_admin_only': { zh: '仅管理员可生成邀请二维码', en: 'Only full-access users can generate invite QR' },
  'wechat.qr_usage': { zh: '用法: /qr [readonly|workspace|full]', en: 'Usage: /qr [readonly|workspace|full]' },
  'wechat.qr_sent': { zh: '二维码已发送，对方扫码后将获得 {level} 权限，工作区: {path}', en: 'QR sent. The new user will get {level} access to workspace: {path}' },
  'wechat.qr_login_failed': { zh: '扫码未完成: {message}', en: 'QR login failed: {message}' },
  'wechat.qr_account_connected': { zh: '新账号已连接: {accountId}', en: 'New account connected: {accountId}' },
  'wechat.qr_failed': { zh: '扫码失败: {error}', en: 'QR failed: {error}' },

  // ── /session context · /agent desc (the object / verb names stay as typed) ──
  'context.info_head': {
    zh: '**工作区:** {workspace}\n**Agent:** {agent}\n**模型:** {model}\n**思考强度:** {thinking}\n**上下文:** ~{used}K / {max}K ({pct}%)\n**消息数:** {messages}',
    en: '**Workspace:** {workspace}\n**Agent:** {agent}\n**Model:** {model}\n**Thinking:** {thinking}\n**Context:** ~{used}K / {max}K ({pct}%)\n**Messages:** {messages}',
  },
  'info.model': { zh: '**模型:** {value}', en: '**Model:** {value}' },
  'info.tools': { zh: '**工具:** {value}', en: '**Tools:** {value}' },
  'info.skills': { zh: '**技能:** {value}', en: '**Skills:** {value}' },
  'help.object_title': { zh: '{cmd} 可用操作：', en: '{cmd} actions:' },

  // ── System notices in a session's chat (session-manager.ts) ──
  // UI only: written in `config.language` when emitted, never rewritten later,
  // and never part of what the model reads. Code must not recognize a notice by
  // its wording — use a field on the event (`compactStart`, `compactEnd`, …).
  'notice.tool_repeat': { zh: '⚠️ 工具“{tool}”用同样的参数反复调用，可以换个思路试试。', en: '⚠️ Tool "{tool}" called repeatedly with identical input. Consider a different approach.' },
  'notice.output_limit_thinking': { zh: '⚠️ [{agent}] 思考用完了输出上限，没有写出回复。请在 Agent 的模型设置里调大 maxTokens；如果已经是模型的最大值，就降低思考强度或换个模型。', en: "⚠️ [{agent}] Thinking used up the output token limit — no reply was written. Raise maxTokens in the agent's model settings; if it is already at the model's maximum, lower the thinking effort or switch models." },
  'notice.output_limit': { zh: '⚠️ [{agent}] 达到输出上限，回复被截断。发条消息可以继续，或在 Agent 的模型设置里调大 maxTokens。', en: "⚠️ [{agent}] Output token limit reached — the response was cut off. Send a message to continue, or raise maxTokens in the agent's model settings." },
  'notice.refusal': { zh: '⚠️ [{agent}] 模型拒绝回答{category}：{reason}。对话内容触发了服务商的安全 / 内容过滤，继续聊很可能还会被拒；用 /session new 开个新会话。', en: "⚠️ [{agent}] Model declined to respond{category}: {reason}. The conversation content tripped the provider's safety / content filter — later turns on this history will likely be declined too; use /session new to start clean." },
  'notice.refusal_no_reason': { zh: '没有给出原因', en: 'no explanation given' },
  'notice.overflow_compacting': { zh: '{agent} 的上下文超出上限，正在本地压缩…', en: 'Session {agent} context overflow, compacting locally...' },
  'notice.overflow_compacted': { zh: '{agent} 的上下文已在本地压缩，剩 {count} 条消息', en: 'Session {agent} context compacted ({count} messages remaining, local fallback)' },
  'notice.retry_throttle': { zh: '{agent} 被限流，{seconds} 秒后重试…', en: 'Session {agent} rate limited, retrying in {seconds}s...' },
  'notice.retry_server_error': { zh: '{agent} 遇到模型服务的临时错误，{seconds} 秒后重试…', en: 'Session {agent} hit a transient server error, retrying in {seconds}s...' },
  'notice.retry_network': { zh: '网络波动，{seconds} 秒后重试…', en: 'Network hiccup, retrying in {seconds}s...' },
  'notice.repairing': { zh: '正在修复对话记录…', en: 'Repairing conversation state...' },
  'notice.repair_failed': { zh: '对话记录修复失败。用 /session new 开个新会话。', en: 'Conversation repair failed. Use /session new to start a fresh session.' },
  'notice.images_rejected': { zh: '模型不接受图片，已从历史里移除 {count} 张，正在重试…', en: 'Model rejected image data — removed {count} image(s) from history, retrying...' },
  'notice.images_trimmed': { zh: '已从上下文移除 {count} 张较早的图片，避免请求超过大小上限', en: 'Removed {count} older image(s) from context to keep the request under the size limit' },
  // Root's sub-agent status line; the model gets its own English copy (siblingStatusSuffix).
  'notice.subs_done': { zh: '[系统] 派出的子 Agent 都完成了，这是最后一份报告，可以汇总收尾。', en: '[System] All sub-agents you dispatched have completed. This is the final report — you may now consolidate and wrap up.' },
  'notice.subs_running': { zh: '[系统] 先别收尾：还有 {running} 个子 Agent 在运行，{queued} 份报告在排队。\n运行中：', en: '[System] Do NOT wrap up yet — {running} sub-agent(s) still running, {queued} report(s) still queued.\nStill running:' },
  'notice.subs_row': { zh: '  - {agent}（{created} 前启动，{active} 前活跃）：{desc}', en: '  - {agent} (started {created} ago, last active {active} ago): {desc}' },
  // `@scope <dir>` warnings. scope_<reason> keys follow WorkingDirError.reason.
  'notice.scope_outside': { zh: '⚠ @scope “{dir}”：目录不在工作区内', en: '⚠ working_dir "{dir}" is outside the workspace' },
  'notice.scope_not_dir': { zh: '⚠ @scope “{dir}”：不是目录', en: '⚠ working_dir "{dir}" is not a directory' },
  'notice.scope_missing': { zh: '⚠ @scope “{dir}”：目录不存在', en: '⚠ working_dir "{dir}" does not exist' },
  'notice.scope_no_instructions': { zh: '⚠ @scope “{dir}”：这个路径上没有 INSTRUCTIONS.md', en: '⚠ @scope "{dir}": no INSTRUCTIONS.md found along that path' },
  // Keep `{tokens}K` in both: the admin swaps a stale `0K` for its own count.
  'notice.compact_start': { zh: '正在压缩上下文（{tokens}K tokens）…', en: 'Compacting context ({tokens}K tokens)…' },
  'notice.compact_auto_done': { zh: '已自动压缩 {count} 条较早的消息', en: 'Auto-compacted {count} older messages' },
  'notice.compact_auto_local': { zh: '已自动压缩 {count} 条较早的消息（模型没能生成摘要，改用本地压缩：{reason}）', en: 'Auto-compacted {count} older messages (local fallback — LLM summary failed: {reason})' },
  'notice.compact_no_summary': { zh: '没有生成摘要', en: 'no summary produced' },
  'notice.compact_done': { zh: '上下文已压缩：{count} 条较早的消息已整理成摘要', en: 'Context compacted: {count} older messages summarized' },
  'notice.compact_skipped': { zh: '没有压缩：模型没有生成摘要', en: 'Compaction skipped — no summary produced' },
  'notice.compact_cancelled': { zh: '已取消压缩', en: 'Compact cancelled' },
  'notice.compact_failed': { zh: '压缩失败，上下文没有变化', en: 'Compaction failed — context unchanged' },
  'notice.wechat_delivery_failed': { zh: '⚠️ 微信消息发送失败：{error}', en: '⚠️ WeChat delivery failed: {error}' },

  // ── Admin WebSocket replies (ws/handler.ts, ws/event-processor.ts) ──
  'ws.compacted': { zh: '上下文已压缩', en: 'Context compacted' },
  'ws.compact_nothing': { zh: '没有可压缩的内容', en: 'Nothing to compact' },
  'ws.compact_no_session': { zh: '没有可压缩的会话', en: 'No active session to compact' },
  'ws.compact_running': { zh: 'Agent 正在运行，暂时不能压缩', en: 'Cannot compact while agent is running' },
  'ws.compact_already': { zh: '已经在压缩了', en: 'Compact already in progress' },
  'ws.compact_failed': { zh: '压缩失败：{error}', en: 'Compact failed: {error}' },
  'ws.no_session': { zh: '没有活跃会话', en: 'No active session' },
  'ws.unknown_command': { zh: '未知命令：{cmd}', en: 'Unknown command: {cmd}' },
  'ws.queued_compact': { zh: '正在压缩上下文，消息已排队，压缩完成后处理。', en: 'Context compacting, message queued — will process after compact completes.' },
  'ws.queued_compact_turn': { zh: '正在压缩上下文，消息已排队，压缩和当前这一步完成后处理。', en: 'Context compacting, message queued — will process after the compact and the current step finish.' },
  'ws.delete_running': { zh: 'Agent 正在运行，暂时不能删除', en: 'Cannot delete while the agent is running' },
  'ws.delete_compacting': { zh: '正在压缩上下文，暂时不能删除', en: 'Cannot delete while compacting' },
  'ws.delete_archived': { zh: '这个会话打开后又归档了一部分历史，重新打开后才能删除单轮对话。', en: 'This session archived history since it was opened — reopen it to delete individual turns.' },
  'ws.delete_raw_unmatched': { zh: '这一轮不能单独删除：它是压缩摘要，或者模型那边的记录已和其他消息合并、找不到对应内容。没有删除任何内容。', en: "This turn can't be deleted on its own: it is a compaction summary, or the model's copy of it was merged with other messages or can't be located. Nothing was deleted." },
  'ws.delete_not_found': { zh: '找不到这一轮对话', en: 'Exchange not found' },

  // ── WeChat QR login (channels/wechat/login.ts) ──
  'wechat.login_qr_ready': { zh: '二维码已就绪', en: 'QR code is ready' },
  'wechat.login_scan': { zh: '使用微信扫描二维码以完成连接', en: 'Scan the QR code with WeChat to connect' },
  'wechat.login_qr_failed': { zh: '生成二维码失败: {error}', en: 'Failed to generate the QR code: {error}' },
  'wechat.login_none': { zh: '没有进行中的登录，请先生成二维码', en: 'No login in progress — generate a QR code first' },
  'wechat.login_qr_expired': { zh: '二维码已过期，请重新生成', en: 'The QR code has expired — generate a new one' },
  'wechat.login_expired_repeatedly': { zh: '登录超时：二维码多次过期', en: 'Login timed out: the QR code expired too many times' },
  'wechat.login_refresh_failed': { zh: '刷新二维码失败: {error}', en: 'Failed to refresh the QR code: {error}' },
  'wechat.login_no_bot_id': { zh: '登录失败：服务器未返回 ilink_bot_id', en: 'Login failed: the server returned no ilink_bot_id' },
  'wechat.login_connected': { zh: '连接成功', en: 'Connected' },
  'wechat.login_failed': { zh: '登录失败: {error}', en: 'Login failed: {error}' },
  'wechat.login_timeout': { zh: '登录超时，请重试', en: 'Login timed out — please try again' },
}

export function getLang(account: { language?: string | null }): Lang {
  const v = account.language
  return (v === 'en' || v === 'zh') ? v : 'en'
}

export function t(key: string, lang: Lang, params?: Record<string, string | number>): string {
  const entry = messages[key]
  if (!entry) return key
  let text = entry[lang] ?? entry.en
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      // Function form: a string replacement would expand `$&` inside raw error text.
      text = text.replaceAll(`{${k}}`, () => String(v))
    }
  }
  return text
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandRegistry } from '../src/commands/index.js'
import { createCommandRoutes } from '../src/routes/commands.js'
import { config } from '../src/config.js'
import { t, type Lang } from '../src/channels/shared/i18n.js'
import { SessionManager } from '../src/agents/session-manager.js'
import { dispatchCommand, type CommandContext } from '../src/channels/shared/commands.js'
import type { CommandDescriptor } from '../src/commands/types.js'

/**
 * Builtin command and verb descriptions come in Chinese and English: the admin
 * palette follows `general.language`, a channel its account's language. Names,
 * argHint and a skill's own text (SKILL.md) are never translated.
 */

const HAN = /[\u4e00-\u9fff]/
const builtins = commandRegistry.listDescriptors({ includeHidden: true })

describe('every builtin command and verb has both languages', () => {
  const keys = builtins.flatMap((d) => [`cmd.${d.name}`, ...(d.verbs ?? []).map((v) => `verb.${d.name}.${v.name}`)])

  it('covers the hidden ones too', () => {
    expect(keys).toEqual(expect.arrayContaining(['cmd.help', 'cmd.goal', 'verb.goal.create', 'verb.skill.update']))
  })

  it.each(keys)('%s', (key) => {
    expect(t(key, 'zh')).toMatch(HAN)
    expect(t(key, 'en')).not.toBe(key)
    expect(t(key, 'en')).not.toMatch(HAN)
  })
})

let ws: string
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'halo-cmdi18n-'))
  const skill = join(ws, '.halo', 'skills', 'agent')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), [
    '---', 'name: agent', 'description: Manage agents from the skill', 'command: /agent',
    'verbs:',
    '  - { name: create, desc: Create from SKILL.md }',
    '  - { name: audit, desc: Audit from SKILL.md }',
    '---', '# body',
  ].join('\n'))
  const notes = join(ws, '.halo', 'skills', 'notes')
  mkdirSync(notes, { recursive: true })
  writeFileSync(join(notes, 'SKILL.md'), ['---', 'name: notes', 'description: Take notes', 'command: /notes', '---', '# body'].join('\n'))
  const agent = join(ws, '.halo', 'agents', 'default')
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(agent, 'agent.yaml'), [
    'name: default', 'model:', '  provider: anthropic', '  id: claude-opus-4-8', '  endpoint: https://api.anthropic.com',
    'tools: [file_read]', 'skills: [agent, notes]',
  ].join('\n'))
})
afterEach(() => { vi.restoreAllMocks(); rmSync(ws, { recursive: true, force: true }) })

describe('GET /commands follows general.language', () => {
  const list = async (lang: Lang, query = ''): Promise<CommandDescriptor[]> => {
    vi.spyOn(config, 'language', 'get').mockReturnValue(lang)
    const app = createCommandRoutes(commandRegistry, { getOrCreate: () => new SessionManager(ws) } as never)
    return ((await (await app.request(`/commands${query}`)).json()) as { commands: CommandDescriptor[] }).commands
  }

  it('en: the registry as is', async () => {
    expect(await list('en')).toEqual(JSON.parse(JSON.stringify(commandRegistry.listDescriptors())))
  })

  it.each(['', '?projectId=p&agentId=default', '?projectId=p&sessionId=s1'])('zh: only the descriptions change (%s)', async (query) => {
    const zh = (await list('zh', query)).filter((d) => d.source === 'builtin')
    for (const d of zh) {
      expect(d.description).toBe(t(`cmd.${d.name}`, 'zh'))
      for (const v of d.verbs ?? []) expect(v.desc).toBe(t(`verb.${d.name}.${v.name}`, 'zh'))
    }
    const bare = (ds: CommandDescriptor[]) => ds.map((d) => ({ ...d, description: '', verbs: d.verbs?.map((v) => ({ ...v, desc: '' })) }))
    expect(bare(zh)).toEqual(bare(commandRegistry.listDescriptors()))
  })

  it('zh: a skill command keeps its SKILL.md description, and the registry stays English', async () => {
    const notes = (await list('zh', '?projectId=p&agentId=default')).find((d) => d.slashName === '/notes')
    expect(notes?.description).toBe('Take notes')
    expect(commandRegistry.listDescriptors().every((d) => !HAN.test(JSON.stringify(d)))).toBe(true)
  })

  it('a switch shows on the next request', async () => {
    expect((await list('en')).find((d) => d.name === 'skill')?.description).toBe('Manage skills')
    expect((await list('zh')).find((d) => d.name === 'skill')?.description).toBe('管理技能')
  })
})

describe('channel help follows the account language', () => {
  const help = async (lang: Lang, command: string, arg = '') => {
    const ctx: CommandContext = {
      sm: new SessionManager(ws), userId: 'u1', sessionPrefix: 'web_', accessLevel: 'full',
      channelLabel: 'web', activeOverrides: new Map(), workspacePath: ws, lang,
    }
    return (await dispatchCommand(ctx, command, arg))!.text!
  }

  it('/agent help: declared verbs translated, a verb only the skill has keeps SKILL.md', async () => {
    const zh = await help('zh', '/agent', 'help')
    expect(zh).toMatch(/\/agent list +列出可用的 Agent/)
    expect(zh).toMatch(/\/agent create +创建新 Agent/)
    expect(zh).toMatch(/\/agent audit +Audit from SKILL\.md/)
    const en = await help('en', '/agent', 'help')
    expect(en).toMatch(/\/agent create +Create from SKILL\.md/)
    expect(en).not.toMatch(HAN)
  })

  it('/help', async () => {
    const zh = await help('zh', '/help')
    expect(zh).toMatch(/\/workspace <verb> +管理工作区/)
    expect(zh).toMatch(/\/notes +Take notes/)
    expect(await help('en', '/help')).not.toMatch(HAN)
  })
})

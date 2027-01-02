import { describe, it, expect } from 'vitest'
import { inferMessageType, isCompactStartNotice, type SessionMessage } from '../src/protocol/index.js'

/**
 * `inferMessageType` moved here from packages/server/src/sessions/session-types.ts
 * (the admin had a byte-identical copy). Pins the legacy-inference order so the
 * shared helper keeps classifying pre-`type` session files the same way.
 */
const base = { id: 'm1', content: '', timestamp: 0 } as const

function msg(extra: Partial<SessionMessage> & Pick<SessionMessage, 'role'>): SessionMessage {
  return { ...base, ...extra }
}

describe('inferMessageType', () => {
  it('prefers an explicit type', () => {
    expect(inferMessageType(msg({ role: 'system', type: 'agent_start', toolName: 'x' }))).toBe('agent_start')
  })

  it('maps user / assistant roles directly', () => {
    expect(inferMessageType(msg({ role: 'user' }))).toBe('user')
    expect(inferMessageType(msg({ role: 'assistant', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadInputTokens: 0 } }))).toBe('assistant')
  })

  it('classifies legacy system messages by payload', () => {
    expect(inferMessageType(msg({ role: 'system', toolName: 'file_read' }))).toBe('tool_call')
    expect(inferMessageType(msg({ role: 'system', toolOutput: 'ok' }))).toBe('tool_result')
    expect(inferMessageType(msg({ role: 'system', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadInputTokens: 0 } }))).toBe('usage')
    expect(inferMessageType(msg({ role: 'system', systemPrompt: 'You are…' }))).toBe('context')
    expect(inferMessageType(msg({ role: 'system' }))).toBe('notification')
  })
})

describe('isCompactStartNotice', () => {
  it('reads the field, whatever the language', () => {
    expect(isCompactStartNotice({ content: '正在压缩上下文（32K tokens）…', compactStart: true })).toBe(true)
    expect(isCompactStartNotice({ content: 'Compacting context (32K tokens)…', compactStart: true })).toBe(true)
  })

  it('still recognizes the English rows written before the field existed', () => {
    expect(isCompactStartNotice({ content: 'Compacting context (32K tokens)…' })).toBe(true)
    expect(isCompactStartNotice({ content: 'Compacting context (~32K tokens)…' })).toBe(true)
  })

  it('no other notice matches', () => {
    expect(isCompactStartNotice({ content: 'Auto-compacted 12 older messages' })).toBe(false)
    expect(isCompactStartNotice({ content: '已自动压缩 12 条较早的消息' })).toBe(false)
  })
})

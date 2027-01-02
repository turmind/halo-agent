import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { registerChatHandlers } from '../src/shared/ws-handlers/chat-handlers'
import { useChatStore } from '../src/features/chat/chat-store'
import type { WsClient } from '../src/shared/ws-client-types'

/**
 * The compact preflight lights the compacting state by its `compactStart`
 * field, in any language; a server from before the field is recognized by the
 * English wording. A stale `0K` shows the tab's own token count.
 */

type Handler = (data: Record<string, unknown>) => void
let emit: (type: string, data: Record<string, unknown>) => void
let off: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  const handlers = new Map<string, Handler>()
  const client = { on: (type: string, h: Handler) => { handlers.set(type, h); return () => handlers.delete(type) }, send: () => {} } as unknown as WsClient
  emit = (type, data) => handlers.get(type)?.(data)
  useChatStore.getState().clear()
  useChatStore.getState().setCompacting(false)
  const unsubs = registerChatHandlers(client) as unknown
  off = typeof unsubs === 'function' ? unsubs as () => void : () => (unsubs as Array<() => void>).forEach((u) => u())
})
afterEach(() => {
  off?.()
  useChatStore.getState().setCompacting(false)
  vi.useRealTimers()
})

const last = () => useChatStore.getState().messages.at(-1)!

describe('chat:system compact preflight', () => {
  it.each([
    ['zh', { text: '正在压缩上下文（0K tokens）…', compactStart: true }, '正在压缩上下文（~42K tokens）…'],
    ['en', { text: 'Compacting context (0K tokens)…', compactStart: true }, 'Compacting context (~42K tokens)…'],
    ['old server', { text: 'Compacting context (0K tokens)…' }, 'Compacting context (~42K tokens)…'],
    ['a real count', { text: '正在压缩上下文（160K tokens）…', compactStart: true }, '正在压缩上下文（160K tokens）…'],
  ])('%s', (_name, frame, shown) => {
    useChatStore.getState().setTokenUsage(42_000, 0)
    emit('chat:system', frame)
    expect(useChatStore.getState().isCompacting).toBe(true)
    expect(last().content).toBe(shown)
  })

  it("a sub-agent's preflight and other notices leave the state alone", () => {
    emit('chat:system', { text: '正在压缩上下文（9K tokens）…', compactStart: true, taskId: 'r>c' })
    emit('chat:system', { text: '已自动压缩 12 条较早的消息' })
    expect(useChatStore.getState().isCompacting).toBe(false)
  })
})

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { MessageList } from '../src/shared/components/message-list'
import { useChatStore } from '../src/features/chat/chat-store'
import { registerChatHandlers } from '../src/shared/ws-handlers/chat-handlers'
import type { WsClient } from '../src/shared/ws-client-types'
import type { ChatMessage } from '../src/shared/types'

/**
 * The "Compacting context…" row spins only while its compact is in flight, in
 * either language and for rows written before `compactStart` existed. Any way
 * the compact ends logs another notification row, and that stops it.
 */

vi.mock('@/shared/ws-client', () => ({ wsClient: { send: vi.fn(), on: () => () => {} } }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const user = (id: string): ChatMessage => ({ id, type: 'user', role: 'user', content: `q-${id}`, timestamp: 1 })
const notice = (id: string, content: string, compactStart?: boolean): ChatMessage =>
  ({ id, type: 'notification', role: 'system', content, timestamp: 2, agentName: 'System', ...(compactStart ? { compactStart } : {}) })
const emptyBubble: ChatMessage = { id: 'live', role: 'assistant', content: '', timestamp: 3, streaming: true }

function mount() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    show: (messages: ChatMessage[], readOnly?: boolean) => act(() => root.render(createElement(MessageList, { messages, readOnly }))),
    /** The spinning row's text, or null. The bubble's own spinner has none of it. */
    spinning: () => [...container.querySelectorAll('svg.animate-spin')]
      .map((el) => el.parentElement?.textContent ?? '').find((s) => /压缩|Compacting/.test(s)) ?? null,
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
  useChatStore.getState().clear()
})

const STARTS: Array<[string, ChatMessage]> = [
  ['zh', notice('s', '正在压缩上下文（160K tokens）…', true)],
  ['en', notice('s', 'Compacting context (160K tokens)…', true)],
  ['en row without the field', notice('s', 'Compacting context (160K tokens)…')],
]

describe.each(STARTS)('compact notice spinner: %s', (_name, start) => {
  it('spins while in flight, also above a queued message and the empty bubble', () => {
    const v = mount()
    v.show([user('1'), start])
    expect(v.spinning()).toBe(start.content)
    v.show([user('1'), start, emptyBubble])
    expect(v.spinning()).toBe(start.content)
    v.show([user('1'), start, user('2')])
    expect(v.spinning()).toBe(start.content)
  })

  it.each([
    ['done', '已自动压缩 12 条较早的消息'],
    ['cancelled', 'Compact cancelled'],
    ['failed', '压缩失败，上下文没有变化'],
  ])('stops on the closing notice: %s', (_end, text) => {
    const v = mount()
    v.show([user('1'), start])
    v.show([user('1'), start, notice('e', text), emptyBubble])
    expect(v.spinning()).toBeNull()
  })

  it('stops when the closing notice lands in a later exchange', () => {
    const v = mount()
    v.show([user('1'), start, user('2')])
    v.show([user('1'), start, user('2'), notice('e', '已自动压缩 12 条较早的消息')])
    expect(v.spinning()).toBeNull()
  })

  it('never spins in an archived block', () => {
    const v = mount()
    v.show([user('1'), start], true)
    expect(v.spinning()).toBeNull()
  })

  it('keeps spinning under the "message queued" notice, stops on the closing one', () => {
    const handlers = new Map<string, (data: Record<string, unknown>) => void>()
    registerChatHandlers({ on: (type: string, h: (data: Record<string, unknown>) => void) => { handlers.set(type, h); return () => {} }, send: () => {} } as unknown as WsClient)
    const store = useChatStore.getState()
    store.addMessage(start)
    store.addMessage(user('2'))
    handlers.get('chat:queued')!({ message: '正在压缩上下文，消息已排队，压缩完成后处理。' })
    const v = mount()
    expect(useChatStore.getState().messages).toHaveLength(3)
    v.show(useChatStore.getState().messages)
    expect(v.spinning()).toBe(start.content)
    store.addMessage(notice('e', '已自动压缩 12 条较早的消息'))
    v.show(useChatStore.getState().messages)
    expect(v.spinning()).toBeNull()
  })

  it('survives the live store', () => {
    useChatStore.getState().addMessage(start)
    const v = mount()
    v.show(useChatStore.getState().messages)
    expect(v.spinning()).toBe(start.content)
  })
})

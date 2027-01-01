import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SessionTabStrip } from '../src/features/chat/session-tab-strip'
import { listedSessionTitle, useSessionGroupsOpen } from '../src/features/chat/session-list'
import { useChatTabs } from '../src/features/chat/chat-tabs'
import { createChatStore, disposeChatStore } from '../src/features/chat/chat-store'
import type { SessionMeta } from '../src/shared/components/session-list-dropdown'
import { api } from '../src/shared/api-client'

/**
 * Contract: in the three-column layout the session list is a row of tabs on
 * top of the chat, with the sidebar's status dots and row menu. The full list
 * (rename, groups, paging) is a dropdown behind the last button; a run group
 * is one tab that opens it expanded at that group.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id, agentId: 'default', agentName: 'Default', title: `Title ${id}`, createdAt: 1, updatedAt: 1, exchangeCount: 3, status: 'idle', ...patch,
})
const JOB = 'cron-59f4ba16-6zbsz8'
const AT = Date.UTC(2026, 0, 2)
const run = (n: number) => meta(`${JOB}-${(AT + n).toString(36)}`, { title: `Run ${n}`, createdAt: AT + n, updatedAt: AT + n })

let container: HTMLDivElement
let root: Root
const onSelect = vi.fn()
const onDelete = vi.fn()
const onNew = vi.fn()

function render(sessions: SessionMeta[], currentSessionId: string | null): void {
  act(() => root.render(createElement(SessionTabStrip, { sessions, currentSessionId, onSelect, onDelete, onNew })))
}
const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')]
const dropdown = () => container.querySelector<HTMLElement>('[data-ui="session-tabs"] > [data-ui="menu"]:not([role="menu"])')
const allButton = () => container.querySelector<HTMLElement>('button[aria-expanded]')!

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(api.cron, 'listJobs').mockReturnValue(new Promise(() => {}))
  Element.prototype.scrollIntoView = vi.fn()
  useSessionGroupsOpen.setState({ open: new Set() })
  for (const fn of [onSelect, onDelete, onNew]) fn.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('session tab strip', () => {
  it('a tab opens its session; the buttons start a new one and open the full list', () => {
    render([meta('a'), meta('b')], 'a')
    expect(tabs().map((el) => el.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    act(() => tabs()[1].click())
    expect(onSelect).toHaveBeenCalledWith('b')
    act(() => container.querySelector<HTMLElement>('button[aria-label="chat.sessions.new"]')!.click())
    expect(onNew).toHaveBeenCalledTimes(1)
    expect(dropdown()).toBeNull()
    act(() => allButton().click())
    expect(dropdown()!.textContent).toContain('Title b')
  })

  it('picking in the dropdown opens the session and closes it; so does a press outside and Escape', () => {
    render([meta('a'), meta('b')], 'a')
    act(() => allButton().click())
    act(() => dropdown()!.querySelectorAll<HTMLElement>('[aria-selected]')[1].click())
    expect(onSelect).toHaveBeenCalledWith('b')
    expect(dropdown()).toBeNull()
    act(() => allButton().click())
    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(dropdown()).toBeNull()
    act(() => allButton().click())
    act(() => { dropdown()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(dropdown()).toBeNull()
  })

  it('a run group is one tab, selected when it holds the session, and opens the list at that group', () => {
    const runs = [run(3), run(2), run(1)]
    render([...runs, meta('a')], runs[1].id)
    expect(tabs()).toHaveLength(2)
    expect(tabs()[0].textContent).toBe(`${JOB} (3)`)
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true')
    act(() => tabs()[0].click())
    expect(onSelect).not.toHaveBeenCalled()
    expect(useSessionGroupsOpen.getState().open.has(JOB)).toBe(true)
    expect(dropdown()!.textContent).toContain('Run 2')
    // Already expanded: opening it again must not fold it.
    act(() => allButton().click())
    act(() => tabs()[0].click())
    expect(useSessionGroupsOpen.getState().open.has(JOB)).toBe(true)
  })

  it('a draft leads the strip, and a streaming tab shows the busy dot', () => {
    const store = createChatStore()
    store.getState().setSessionId('b')
    act(() => useChatTabs.setState((s) => ({ tabs: [...s.tabs, { tabId: 'tab_b', sessionId: 'b', store }] })))
    render([meta('a'), meta('b')], null)
    expect(tabs()[0].textContent).toBe('chat.tabs.newSession')
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true')
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    expect(tabs()[2].querySelector<HTMLElement>('[data-status]')!.dataset.status).toBe('busy')
    act(() => useChatTabs.setState((s) => ({ tabs: s.tabs.filter((x) => x.tabId !== 'tab_b') })))
    disposeChatStore(store)
  })

  it('keeps the titles the finish notification names sessions by', () => {
    render([meta('a')], 'a')
    expect(listedSessionTitle('a')).toBe('Title a')
  })
})

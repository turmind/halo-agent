import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SessionSidebar } from '../src/features/chat/session-list'
import { useChatTabs, type ChatTab } from '../src/features/chat/chat-tabs'
import { createChatStore, disposeChatStore, type ChatStoreApi } from '../src/features/chat/chat-store'
import type { SessionMeta } from '../src/shared/components/session-list-dropdown'
import { api } from '../src/shared/api-client'
import { useSessionGroupsOpen } from '../src/features/chat/session-list'

/**
 * Contract: the Explorer session list is the tab list. A row click selects
 * (opens) the session (rename / delete: the row menu), a draft on screen gets
 * a highlighted "New session" row on top. Every row leads with a fixed 7px
 * status cell (no spinner, no reflow): an amber breathing dot while a loaded
 * tab's store streams, a blue dot when a loaded background tab has unread
 * frames, nothing otherwise — including sessions no tab has loaded, whatever
 * the server's list status says. A collapsed square carries the same dot in
 * its top-right corner. The state text rides the tooltip; the dot itself is
 * aria-hidden.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const meta = (id: string, status: SessionMeta['status']): SessionMeta => ({
  id, agentId: 'default', agentName: 'Default', title: `Title ${id}`, createdAt: 1, updatedAt: 1, exchangeCount: 3, status,
})

let container: HTMLDivElement
let root: Root
const onSelect = vi.fn()
const onDelete = vi.fn()

function render(sessions: SessionMeta[], currentSessionId: string | null): void {
  act(() => root.render(createElement(SessionSidebar, { sessions, currentSessionId, onSelect, onDelete, onNew: () => {} })))
}
const rowOf = (id: string) => [...container.querySelectorAll<HTMLElement>('[aria-selected]')].find((r) => r.textContent?.includes(`Title ${id}`))!
/** The row / square's status dot: 'busy' | 'unread', or null when idle (none drawn). */
const dotOf = (root: Element) => root.querySelector<HTMLElement>('[data-status]')?.dataset.status ?? null
const squareOf = (id: string) => container.querySelector<HTMLElement>(`button[aria-label^="Title ${id}"]`)!

const stores: ChatStoreApi[] = []
/** A loaded tab for `sessionId` (store + flags), the way chat-tabs holds it. */
function loadTab(sessionId: string, patch: Partial<ChatTab> = {}): ChatStoreApi {
  const store = createChatStore()
  stores.push(store)
  store.getState().setSessionId(sessionId)
  act(() => useChatTabs.setState((s) => ({ tabs: [...s.tabs, { tabId: `tab_${sessionId}`, sessionId, store, ...patch }] })))
  return store
}

beforeEach(() => {
  localStorage.clear()
  // Pending: the job labels only matter to the group cases, which resolve it.
  vi.spyOn(api.cron, 'listJobs').mockReturnValue(new Promise(() => {}))
  useSessionGroupsOpen.setState({ open: new Set() })
  onSelect.mockReset()
  onDelete.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useChatTabs.setState((s) => ({ tabs: s.tabs.filter((t) => !t.tabId.startsWith('tab_')) }))
  for (const st of stores.splice(0)) disposeChatStore(st)
})

describe('Explorer session list as vertical tabs', () => {
  it('a click opens the session (delete lives in the row menu — session-row-menu.test)', () => {
    render([meta('a', 'idle'), meta('b', 'idle')], 'a')
    expect(rowOf('a').getAttribute('aria-selected')).toBe('true')
    expect(rowOf('a').title).toContain('chat.sessions.msgs')

    act(() => rowOf('b').click())
    expect(onSelect).toHaveBeenCalledWith('b')
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('shows a highlighted "New session" row on top while a draft is on screen', () => {
    render([meta('a', 'idle')], null)
    const rows = container.querySelectorAll<HTMLElement>('[aria-selected]')
    expect(rows[0].textContent).toBe('chat.tabs.newSession')
    expect(rows[0].getAttribute('aria-selected')).toBe('true')
  })

  it('an unloaded session draws no dot whatever the list status says', () => {
    render([meta('a', 'idle'), meta('b', 'running')], 'a')
    expect(dotOf(rowOf('b'))).toBeNull()
    expect(rowOf('b').title.split('\n')[1]).toMatch(/ · status\.idle$/)
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('a loaded store that streams leads with an amber breathing dot, gone when it settles', () => {
    const store = loadTab('b')
    render([meta('a', 'idle'), meta('b', 'idle')], 'a')
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    const dot = rowOf('b').querySelector<HTMLElement>('[data-status]')!
    expect(dotOf(rowOf('b'))).toBe('busy')
    expect(dot.classList.contains('bg-amber-400')).toBe(true)
    expect(dot.classList.contains('animate-pulse')).toBe(true)
    expect(rowOf('b').title.split('\n')[1]).toMatch(/ · status\.busy$/)

    act(() => store.getState().completeAgentStreaming())
    expect(dotOf(rowOf('b'))).toBeNull()
  })

  it('a loaded idle background tab with unread frames gets a blue dot; busy wins over unread', () => {
    const store = loadTab('b', { unread: true })
    render([meta('a', 'idle'), meta('b', 'idle')], 'a')
    expect(dotOf(rowOf('b'))).toBe('unread')
    const dot = rowOf('b').querySelector<HTMLElement>('[data-status]')!
    expect(dot.classList.contains('bg-blue-500')).toBe(true)
    expect(dot.classList.contains('animate-pulse')).toBe(false)
    expect(rowOf('b').title.split('\n')[1]).toMatch(/ · chat\.tabs\.unread$/)

    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    expect(dotOf(rowOf('b'))).toBe('busy')
  })

  it('a released tab (header, no store) drops its unread dot', () => {
    act(() => useChatTabs.setState((s) => ({ tabs: [...s.tabs, { tabId: 'tab_b', sessionId: 'b', unread: true }] })))
    render([meta('a', 'idle'), meta('b', 'idle')], 'a')
    expect(dotOf(rowOf('b'))).toBeNull()
  })

  it('the session on screen never shows unread', () => {
    loadTab('a', { unread: true })
    render([meta('a', 'idle')], 'a')
    expect(dotOf(rowOf('a'))).toBeNull()
  })

  it('the dot sits in a fixed 7px lead cell, kept when idle, so titles line up', () => {
    const store = loadTab('b')
    render([meta('a', 'idle'), meta('b', 'idle')], 'a')
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    const [idleLead, busyLead] = [rowOf('a'), rowOf('b')].map((r) => r.firstElementChild as HTMLElement)
    expect(idleLead.className).toContain('w-[7px]')
    expect(idleLead.childElementCount).toBe(0)
    expect(busyLead.className).toContain('w-[7px]')
    expect(busyLead.querySelector('[data-status="busy"]')!.getAttribute('aria-hidden')).toBe('true')
    expect((rowOf('b').children[1] as HTMLElement).textContent).toContain('Title b')
  })

  it('collapsed squares carry the same dot in the top-right corner, nothing when idle', () => {
    localStorage.setItem('halo_session_sidebar_open', 'false')
    const store = loadTab('b', { unread: true })
    render([meta('a', 'idle'), meta('b', 'idle'), meta('c', 'running')], 'a')
    expect(dotOf(squareOf('b'))).toBe('unread')
    expect(squareOf('b').querySelector('[data-status]')!.className).toContain('absolute right-px top-px')
    expect(dotOf(squareOf('c'))).toBeNull()
    expect(squareOf('c').getAttribute('aria-label')).toMatch(/ · chat\.sessions\.msgs · .+ · status\.idle$/)
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    expect(dotOf(squareOf('b'))).toBe('busy')
    expect(container.querySelector('.animate-spin')).toBeNull()
  })
})

describe('stateless cron runs fold into one group', () => {
  const T0 = 1796344200000
  const runId = (at: number) => `cron-59f4ba16-6zbsz8-${at.toString(36)}`
  const run = (at: number): SessionMeta => ({ ...meta(runId(at), 'idle'), createdAt: at + 2, updatedAt: at + 90_000 })
  const runs = [run(T0 + 86_400_000), run(T0)]
  const list = [meta('a', 'idle'), ...runs].sort((x, y) => y.updatedAt - x.updatedAt)
  const groupRow = () => [...container.querySelectorAll<HTMLElement>('[aria-selected]')].find((r) => r.textContent?.startsWith('08:30美股补拉'))!

  beforeEach(() => {
    vi.spyOn(api.cron, 'listJobs').mockResolvedValue({ jobs: [{ id: 'cron-59f4ba16-6zbsz8', label: '08:30美股补拉' }], hasMore: false, nextCursor: null } as never)
  })

  async function renderGroups(currentSessionId: string | null): Promise<void> {
    render(list, currentSessionId)
    await act(async () => {}) // the cron job labels land
  }

  it('is collapsed by default, titled "<label> (n)", where its newest run sits', async () => {
    await renderGroups('a')
    const rows = [...container.querySelectorAll<HTMLElement>('[aria-selected]')].map((r) => r.textContent)
    expect(rows).toEqual(['08:30美股补拉 (2)', 'Title a'])
    expect(groupRow().title).toMatch(/^chat\.sessions\.cronGroup · status\.idle$/)
  })

  it('a click opens it (runs newest first, kept in localStorage) and closes it again', async () => {
    await renderGroups('a')
    act(() => groupRow().click())
    expect(onSelect).not.toHaveBeenCalled()
    const rows = [...container.querySelectorAll<HTMLElement>('[aria-selected]')].map((r) => r.textContent)
    expect(rows).toEqual(['08:30美股补拉 (2)', `Title ${runs[0]!.id}`, `Title ${runs[1]!.id}`, 'Title a'])
    expect(JSON.parse(localStorage.getItem('halo_session_groups_open')!)).toEqual(['cron-59f4ba16-6zbsz8'])
    act(() => rowOf(runs[1]!.id).click())
    expect(onSelect).toHaveBeenCalledWith(runs[1]!.id)
    act(() => groupRow().click())
    expect(container.querySelectorAll('[aria-selected]')).toHaveLength(2)
  })

  it('a closed group holding the session on screen is highlighted', async () => {
    await renderGroups(runs[1]!.id)
    expect(groupRow().getAttribute('aria-selected')).toBe('true')
    act(() => groupRow().click())
    expect(groupRow().getAttribute('aria-selected')).toBe('false')
    expect(rowOf(runs[1]!.id).getAttribute('aria-selected')).toBe('true')
  })

  it('shows the busy dot while any of its runs streams', async () => {
    const store = loadTab(runs[1]!.id)
    await renderGroups('a')
    expect(dotOf(groupRow())).toBeNull()
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    expect(dotOf(groupRow())).toBe('busy')
    expect(groupRow().title).toMatch(/ · status\.busy$/)
    act(() => store.getState().completeAgentStreaming())
    expect(dotOf(groupRow())).toBeNull()
  })

  it('on the collapsed rail: the label\'s initial + the run count bottom-right, the dot top-right', async () => {
    localStorage.setItem('halo_session_sidebar_open', 'false')
    const store = loadTab(runs[1]!.id)
    await renderGroups('a')
    const square = container.querySelector<HTMLElement>('button[aria-label^="chat.sessions.cronGroup"]')!
    expect(square.textContent).toBe('02')
    expect(square.querySelector('span.text-\\[8px\\]')!.className).toContain('bottom-0.5 right-0.5')
    act(() => store.getState().addMessage({ role: 'assistant', content: '', streaming: true }))
    expect(dotOf(square)).toBe('busy')
    act(() => square.click())
    expect(squareOf(runs[0]!.id)).toBeTruthy()
  })
})

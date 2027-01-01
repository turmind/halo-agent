'use client'

import { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { ChevronRight, Loader2, MessageSquare } from 'lucide-react'
import { useProjectStore } from '@/shared/stores/project-store'
import { useSessionList } from '@/shared/use-session-list'
import type { SessionMeta } from '@/shared/components/session-list-dropdown'
import { ResizableSidebar } from '@/shared/components/resizable-sidebar'
import { VerticalTabAdd, VerticalTabRow, VerticalTabSquare } from '@/shared/components/vertical-tab-list'
import { api } from '@/shared/api-client'
import { wsClient } from '@/shared/ws-client'
import { onWsReconnect } from '@/shared/ws-reconnect'
import { bumpSessionBus } from '@/shared/session-bus'
import { cn, formatRelativeTime } from '@/shared/utils'
import { useT } from '@/shared/i18n'
import { HoverTip } from '@/shared/components/hover-tip'
import { useGoalStore } from './goal-store'
import { useChatTabs } from './chat-tabs'
import type { ChatStoreApi } from './chat-store'
import { SessionContextMenu, useContextMenuGesture, type OpenMenu } from './session-context-menu'
import { groupCronRuns, sessionStatus, type CronJobLabel, type SessionGroup, type SessionStatus } from './session-groups'

/**
 * Hook: manages explorer session list for the main chat.
 */
export function useExplorerSessions() {
  const activeProject = useProjectStore((s) => s.activeProject)
  return useSessionList(activeProject?.path)
}

/** Cron job labels for the run groups: one fetch shared by every list on
 *  screen (desktop sidebar, phone sheet), refetched on a job's created /
 *  updated / deleted push (frames with a `kind`; a run's finish has none)
 *  and on reconnect. One page of 100 (the endpoint's cap): a job past it
 *  just titles its group by id. */
let cronJobs: CronJobLabel[] = []
const cronListeners = new Set<() => void>()
let cronOff: (() => void) | null = null

function loadCronJobs(): void {
  api.cron.listJobs({ limit: 100 }).then((res) => {
    cronJobs = res.jobs.map((j) => ({ id: j.id, label: j.label }))
    for (const l of cronListeners) l()
  }).catch((err) => console.error('[SessionList] Cron jobs load failed:', err))
}

function subscribeCronJobs(cb: () => void): () => void {
  cronListeners.add(cb)
  if (!cronOff) {
    loadCronJobs()
    const offChanged = wsClient.on('cron:job_changed', (data) => { if (data.kind) loadCronJobs() })
    const offReconnect = onWsReconnect(wsClient, loadCronJobs)
    cronOff = () => { offChanged(); offReconnect() }
  }
  return () => {
    cronListeners.delete(cb)
    if (cronListeners.size === 0 && cronOff) { cronOff(); cronOff = null }
  }
}

const getCronJobs = () => cronJobs

/** The list's rows with a stateless cron job's runs folded into a group (2+). */
export function useSessionItems(sessions: SessionMeta[]) {
  const jobs = useSyncExternalStore(subscribeCronJobs, getCronJobs, getCronJobs)
  return useMemo(() => groupCronRuns(sessions, jobs), [sessions, jobs])
}

/** Open run groups (keyed by the job prefix — job ids are server-wide unique),
 *  a global preference like the list's own open flag. Collapsed by default. */
const GROUPS_OPEN_KEY = 'halo_session_groups_open'

function readGroupsOpen(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(GROUPS_OPEN_KEY) ?? '[]')
    return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [])
  } catch { return new Set() }
}

export const useSessionGroupsOpen = create<{ open: Set<string>; toggle: (key: string) => void }>((set, get) => ({
  open: typeof window === 'undefined' ? new Set() : readGroupsOpen(),
  toggle: (key) => {
    const open = new Set(get().open)
    if (!open.delete(key)) open.add(key)
    set({ open })
    try { localStorage.setItem(GROUPS_OPEN_KEY, JSON.stringify([...open])) } catch { /* storage unavailable — not kept past a reload */ }
  },
}))

export interface SessionSidebarProps {
  sessions: SessionMeta[]
  /** null = a draft tab is on screen → "New session" row on top. */
  currentSessionId: string | null
  onSelect: (id: string) => void
  onDelete: (id: string, e: React.MouseEvent) => void | Promise<void>
  onNew?: () => void
  onLoadMore?: () => void
  hasMore?: boolean
  loadingMore?: boolean
}

/** Titles of the sessions the list holds right now — the finish
 *  notification (workspace-layout) names the session from here instead of
 *  keeping a list of its own. Mirrored by useSessionListView. */
const listedTitles = new Map<string, string>()

export function listedSessionTitle(sessionId: string): string | undefined {
  return listedTitles.get(sessionId)
}

/** Collapsed flag + width of the list — global preferences, not per project. */
const SIDEBAR_OPEN_KEY = 'halo_session_sidebar_open'
const SIDEBAR_WIDTH_KEY = 'halo_session_sidebar_width'

/** State and pieces shared by the two places the list shows up: the right
 *  sidebar (SessionSidebar) and the tabs above the chat (SessionTabStrip). */
export function useSessionListView({
  sessions,
  currentSessionId,
  onSelect,
  onDelete,
  onLoadMore,
  hasMore = false,
  loadingMore = false,
}: SessionSidebarProps) {
  const t = useT()
  const goalModeEnabled = useGoalStore((s) => s.enabled)
  const activeProject = useProjectStore((s) => s.activeProject)

  // Inline title rename. `editingId` is the session whose title is being
  // edited; `editingTitle` holds the in-progress text. The ref mirror is the
  // double-commit guard: Enter also fires the input's unmount blur — one
  // commit per edit.
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const editingIdRef = useRef<string | null>(null)
  const editingOriginalRef = useRef('')

  const startRename = (e: React.MouseEvent, s: SessionMeta) => {
    e.stopPropagation()
    editingIdRef.current = s.id
    editingOriginalRef.current = s.title || ''
    setEditingId(s.id)
    setEditingTitle(s.title || '')
  }

  const cancelRename = () => {
    editingIdRef.current = null
    setEditingId(null)
    setEditingTitle('')
  }

  const commitRename = async (sid: string) => {
    // Already committed/cancelled (Enter then the input's unmount blur).
    if (editingIdRef.current !== sid) return
    const title = editingTitle.trim()
    // Empty or unchanged title → plain cancel. Skipping the no-op PATCH avoids
    // a pointless session:changed broadcast — blur commits fire on every focus loss.
    if (!title || title === editingOriginalRef.current || !activeProject?.path) {
      cancelRename()
      return
    }
    editingIdRef.current = null
    setEditingId(null)
    try {
      await api.sessionLogs.rename(sid, title, activeProject.path)
    } catch (err) {
      console.error('[SessionSidebar] Rename failed:', err)
    }
    // Success or failure, re-sync every list consumer with the server truth
    // (useSessionList refetches on the bus bump; the server's own
    // session:changed push covers other clients).
    bumpSessionBus()
  }

  // Row menu (right-click / long-press): the session it acts on + where it opened.
  const [menu, setMenu] = useState<{ session: SessionMeta; x: number; y: number; returnFocus: HTMLElement | null } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])

  useEffect(() => {
    listedTitles.clear()
    for (const s of sessions) if (s.title) listedTitles.set(s.id, s.title)
  }, [sessions])

  // Infinite scroll: observe a sentinel at the list's bottom; when it enters
  // the scroll viewport, pull the next page. Dep on sessions.length re-attaches
  // the observer to the fresh sentinel position after each appended page. A
  // callback ref, not an effect: the list mounts later than this component
  // (expanding a collapsed list), and an effect wouldn't re-run.
  const sentinelRef = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) onLoadMore?.()
    }, { rootMargin: '48px' })
    io.observe(el)
    return () => io.disconnect()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sessions.length is the re-attach trigger
  }, [onLoadMore, sessions.length])

  // The chat tab holding each session (loaded tabs carry a store + unread).
  const tabs = useChatTabs((st) => st.tabs)
  const tabBySession = useMemo(() => new Map(tabs.flatMap((tab) => (tab.sessionId ? [[tab.sessionId, tab] as const] : []))), [tabs])

  const isDraft = currentSessionId === null
  // Only a loaded tab knows it has unseen frames; a session no tab has
  // loaded (or one a reconnect released) shows plain idle.
  const unreadOf = (s: SessionMeta) => {
    const tab = tabBySession.get(s.id)
    return s.id !== currentSessionId && !!tab?.store && !!tab.unread
  }
  const titleOf = (s: SessionMeta) => s.title || t('chat.tabs.untitled')

  const items = useSessionItems(sessions)
  const openGroups = useSessionGroupsOpen((st) => st.open)
  const toggleGroup = useSessionGroupsOpen((st) => st.toggle)
  // Per group, its sessions' loaded stores — stable across renders, so a
  // group's store subscription only changes with the list or the tabs.
  const groupStores = useMemo(() => new Map(items.flatMap((item) => item.kind === 'group'
    ? [[item.group.key, item.group.sessions.flatMap((s) => tabBySession.get(s.id)?.store ?? [])] as const]
    : [])), [items, tabBySession])
  // A closed group holding the session on screen is highlighted instead.
  const groupProps = (g: SessionGroup): GroupProps => {
    const open = openGroups.has(g.key)
    return {
      group: g,
      open,
      active: !open && g.sessions.some((s) => s.id === currentSessionId),
      stores: groupStores.get(g.key) ?? [],
      unread: g.sessions.some(unreadOf),
      onToggle: () => toggleGroup(g.key),
    }
  }

  // "<n> msgs · <how long ago>" — the row tooltip's second line and the
  // collapsed square's tip detail; the state text is appended by each.
  const statsOf = (s: SessionMeta) => `${t('chat.sessions.msgs', { n: s.exchangeCount })} · ${formatRelativeTime(s.updatedAt, t)}`

  const tooltipOf = (s: SessionMeta) => {
    const model = typeof s.agentSnapshot?.model === 'string' ? ` · ${s.agentSnapshot.model.split('.').pop()}` : ''
    return `${titleOf(s)}\n${statsOf(s)}${model}`
  }

  const renameInput = (id: string) => (
    <input
      autoFocus
      value={editingTitle}
      onChange={(e) => setEditingTitle(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); void commitRename(id) }
        else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
      }}
      onBlur={() => commitRename(id)}
      className="w-full rounded border border-[var(--border)] bg-[var(--background)] px-1 py-0.5 text-[11px] text-[var(--foreground)] outline-none focus:border-blue-500"
    />
  )

  const labelOf = (s: SessionMeta) => (
    <>
      {goalModeEnabled && s.goalSessionId && <span title="Goal-bound worker session" className="mr-1">🎯</span>}
      {titleOf(s)}
    </>
  )

  const openMenu = (session: SessionMeta): OpenMenu => (x, y, returnFocus) => setMenu({ session, x, y, returnFocus })

  const renderRow = (s: SessionMeta) => {
    const editing = editingId === s.id
    return (
      <SessionRow
        key={s.id}
        store={tabBySession.get(s.id)?.store}
        unread={unreadOf(s)}
        tooltip={tooltipOf(s)}
        active={currentSessionId === s.id}
        onActivate={() => onSelect(s.id)}
        // None while editing: right-click in the input keeps its native edit menu.
        onMenu={editing ? undefined : openMenu(s)}
        label={editing ? renameInput(s.id) : labelOf(s)}
      />
    )
  }

  const list = (
    <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto py-1">
      {isDraft && (
        <VerticalTabRow
          lead={null}
          label={t('chat.tabs.newSession')}
          active
          onActivate={() => {}}
        />
      )}
      {sessions.length === 0 ? (
        <div className="px-3 py-4 text-center text-[10px] text-[var(--muted-foreground)]">
          No sessions yet
        </div>
      ) : (
        items.map((item) => {
          if (item.kind === 'session') return renderRow(item.session)
          const g = groupProps(item.group)
          return (
            <div key={g.group.key} data-group={g.group.key} className="flex flex-col gap-0.5">
              <GroupRow {...g} />
              {/* Indented by the header's chevron cell + gap, so the run titles line up with its label. */}
              {g.open && <div className="flex flex-col gap-0.5 pl-[22px]">{g.group.sessions.map(renderRow)}</div>}
            </div>
          )
        })
      )}
      {hasMore && (
        <div ref={sentinelRef} className="flex items-center justify-center py-2 text-[9px] text-[var(--muted-foreground)]">
          {loadingMore ? (
            <><Loader2 className="h-2.5 w-2.5 animate-spin mr-1" /> Loading…</>
          ) : (
            <span className="opacity-50">scroll for more</span>
          )}
        </div>
      )}
    </div>
  )

  const menuNode = menu && (
    <SessionContextMenu
      x={menu.x}
      y={menu.y}
      returnFocus={menu.returnFocus}
      onRename={(e) => startRename(e, menu.session)}
      onDelete={(e) => { void onDelete(menu.session.id, e) }}
      onClose={closeMenu}
    />
  )

  return { items, isDraft, list, menu: menuNode, editingId, renameInput, labelOf, tooltipOf, openMenu, groupProps, groupStores, openGroups, toggleGroup, sentinelRef, tabBySession, unreadOf, titleOf, statsOf }
}

/**
 * Right sidebar of the explorer chat panel: the workspace's root sessions as
 * Chrome-style vertical tabs — every session is open, a click shows it, and
 * a right-click (long-press on touch) opens Rename / Delete; rows carry no
 * hover buttons (there is no close). One line per row (🎯 + title; count / time /
 * model in the tooltip), a "New session" row on top while a draft is on
 * screen, and a column of initials when collapsed. Collapse / resize via
 * ResizableSidebar (shared with the terminal list). Inline rename interaction
 * mirrors agent-sessions-sidebar.
 */
export function SessionSidebar(props: SessionSidebarProps) {
  const t = useT()
  const { onNew, onSelect, currentSessionId } = props
  const { items, isDraft, list, menu, groupProps, tabBySession, unreadOf, titleOf, statsOf } = useSessionListView(props)

  const renderSquare = (s: SessionMeta) => (
    <SessionSquare
      key={s.id}
      title={s.title}
      tooltip={titleOf(s)}
      stats={statsOf(s)}
      active={currentSessionId === s.id}
      store={tabBySession.get(s.id)?.store}
      unread={unreadOf(s)}
      onActivate={() => onSelect(s.id)}
    />
  )

  const collapsed = (
    <>
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto py-1">
        {isDraft && (
          <VerticalTabSquare
            icon={<MessageSquare className="h-3.5 w-3.5" />}
            tooltip={t('chat.tabs.newSession')}
            active
            onActivate={() => {}}
          />
        )}
        {items.map((item) => {
          if (item.kind === 'session') return renderSquare(item.session)
          const g = groupProps(item.group)
          return [
            <GroupSquare key={g.group.key} {...g} />,
            ...(g.open ? g.group.sessions.map(renderSquare) : []),
          ]
        })}
      </div>
      {onNew && <VerticalTabAdd collapsed onClick={onNew} label={t('chat.sessions.new')} />}
    </>
  )

  return (
    <ResizableSidebar
      openKey={SIDEBAR_OPEN_KEY}
      widthKey={SIDEBAR_WIDTH_KEY}
      defaultWidth={200}
      title={t('chat.sessions.title')}
      collapsedContent={collapsed}
    >
      {list}
      {onNew && <VerticalTabAdd onClick={onNew} label={t('chat.sessions.new')} />}
      {menu}
    </ResizableSidebar>
  )
}

/** Busy = a loaded tab's own store streams. A session no tab has loaded
 *  has no live state here, so it reads idle. */
function useSessionBusy(store: ChatStoreApi | undefined): boolean {
  const subscribe = useCallback((cb: () => void) => (store ? store.subscribe(cb) : () => {}), [store])
  const getStreaming = () => store?.getState().isStreaming ?? false
  return useSyncExternalStore(subscribe, getStreaming, getStreaming)
}

/** busy (a loaded tab streams) wins over unread, unread over idle. */
export function useSessionStatus(store: ChatStoreApi | undefined, unread: boolean): SessionStatus {
  const busy = useSessionBusy(store)
  return sessionStatus([{ busy, unread }])
}

/** A run group's status: its sessions' loaded tabs, the same rule as a row —
 *  busy while any of them streams, else unread when any has unseen output. */
export function useGroupStatus(stores: ChatStoreApi[], unread: boolean): SessionStatus {
  const subscribe = useCallback((cb: () => void) => {
    const offs = stores.map((s) => s.subscribe(cb))
    return () => { for (const off of offs) off() }
  }, [stores])
  const getBusy = () => stores.some((s) => s.getState().isStreaming)
  const busy = useSyncExternalStore(subscribe, getBusy, getBusy)
  return sessionStatus([{ busy, unread }])
}

interface GroupProps {
  group: SessionGroup
  open: boolean
  /** Closed and holding the session on screen. */
  active: boolean
  /** Loaded tabs of its sessions (memoized per group by the list). */
  stores: ChatStoreApi[]
  unread: boolean
  onToggle: () => void
}

export function groupTooltip(t: ReturnType<typeof useT>, group: SessionGroup, status: SessionStatus): string {
  return `${t('chat.sessions.cronGroup', { label: group.label, count: group.sessions.length })} · ${t(STATUS_LABEL_KEY[status])}`
}

/** A run group's header row: chevron + the job label + run count, led by
 *  the status dot over all its sessions. A click opens / closes it. */
function GroupRow({ group, open, active, stores, unread, onToggle }: GroupProps) {
  const t = useT()
  const status = useGroupStatus(stores, unread)
  return (
    <VerticalTabRow
      lead={<SessionStatusDot status={status} />}
      icon={<ChevronRight className={cn('h-3 w-3 transition-transform', open && 'rotate-90')} />}
      label={`${group.label} (${group.sessions.length})`}
      tooltip={groupTooltip(t, group, status)}
      active={active}
      onActivate={onToggle}
    />
  )
}

/** A run group on the collapsed rail: the label's first letter, the run
 *  count bottom-right, the status dot top-right; a click opens / closes it
 *  (its squares follow). */
function GroupSquare({ group, active, stores, unread, onToggle }: GroupProps) {
  const t = useT()
  const status = useGroupStatus(stores, unread)
  const initial = Array.from(group.label.replace(/^cron-/, '').trim())[0]
  const tooltip = groupTooltip(t, group, status)
  return (
    <HoverTip side="left" title={group.label} detail={tooltip}>
      {(tip) => (
        <VerticalTabSquare
          icon={initial ? initial.toUpperCase() : <MessageSquare className="h-3.5 w-3.5" />}
          tooltip={tooltip}
          tip={tip}
          active={active}
          onActivate={onToggle}
          badge={
            <>
              <span aria-hidden className="pointer-events-none absolute bottom-0.5 right-0.5 text-[8px] leading-none opacity-70">{group.sessions.length}</span>
              <SessionStatusDot status={status} corner />
            </>
          }
        />
      )}
    </HoverTip>
  )
}

export const STATUS_LABEL_KEY = { busy: 'status.busy', unread: 'chat.tabs.unread', idle: 'status.idle' } as const

/** A 7px dot: busy (amber, breathing) / unread (blue); idle draws nothing —
 *  it is the norm. In a row it fills the fixed lead cell, so a state change
 *  never reflows the label; `corner` pins it to a collapsed square's top-right
 *  with a ring of the list's own colour. Decorative: the state text lives in
 *  the tooltip / tip. */
export function SessionStatusDot({ status, corner = false }: { status: SessionStatus; corner?: boolean }) {
  if (status === 'idle') return null
  return (
    <span
      aria-hidden
      data-status={status}
      className={cn(
        'pointer-events-none h-[7px] w-[7px] shrink-0 rounded-full',
        status === 'busy' ? 'animate-pulse bg-amber-400' : 'bg-blue-500',
        corner && 'absolute right-px top-px shadow-[0_0_0_1.5px_var(--ui-side,var(--card))]',
      )}
    />
  )
}

/** A session row: VerticalTabRow led by the status dot, with the state text
 *  appended to the tooltip's second line. A component of its own because
 *  each row subscribes to its own tab's store. */
function SessionRow({ store, unread, tooltip, onMenu, ...row }: Omit<React.ComponentProps<typeof VerticalTabRow>, 'lead' | 'menuGestures'> & {
  store?: ChatStoreApi
  unread: boolean
  /** Right-click / long-press opens the row menu at the pointer; omit for none. */
  onMenu?: OpenMenu
}) {
  const t = useT()
  const status = useSessionStatus(store, unread)
  const menuGestures = useContextMenuGesture((x, y, returnFocus) => onMenu?.(x, y, returnFocus))
  return (
    <VerticalTabRow
      {...row}
      lead={<SessionStatusDot status={status} />}
      menuGestures={onMenu && menuGestures}
      tooltip={`${tooltip} · ${t(STATUS_LABEL_KEY[status])}`}
    />
  )
}

/** Collapsed tab: the title's first letter, the status dot in its corner; the
 *  hover tip carries title + "<n> msgs · <age> · <state>". */
function SessionSquare({ title, tooltip, stats, active, store, unread, onActivate }: {
  title: string
  tooltip: string
  stats: string
  active: boolean
  store?: ChatStoreApi
  unread: boolean
  onActivate: () => void
}) {
  const t = useT()
  const status = useSessionStatus(store, unread)
  const initial = Array.from(title.trim())[0]
  const detail = `${stats} · ${t(STATUS_LABEL_KEY[status])}`
  return (
    <HoverTip side="left" title={tooltip} detail={detail}>
      {(tip) => (
        <VerticalTabSquare
          icon={initial ? initial.toUpperCase() : <MessageSquare className="h-3.5 w-3.5" />}
          tooltip={`${tooltip} · ${detail}`}
          tip={tip}
          active={active}
          onActivate={onActivate}
          badge={<SessionStatusDot status={status} corner />}
        />
      )}
    </HoverTip>
  )
}

'use client'

import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Plus, Zap } from 'lucide-react'
import { useT } from '@/shared/i18n'
import { StripButton, StripTab, TabScroller, TabStrip, type StripTabProps } from '@/shared/components/tab-strip'
import type { ChatStoreApi } from './chat-store'
import { useContextMenuGesture, type OpenMenu } from './session-context-menu'
import type { SessionGroup } from './session-groups'
import {
  groupTooltip, SessionStatusDot, STATUS_LABEL_KEY, useGroupStatus, useSessionListView, useSessionStatus,
  type SessionSidebarProps,
} from './session-list'

/**
 * The session list of the three-column layout: one row of tabs above the
 * chat, in the sidebar's order and with its status dots and row menu, then
 * two fixed buttons — new session, and the full list as a dropdown (rename,
 * delete, run groups, paging). A trigger's run group is a single tab here: it
 * opens the dropdown with that group expanded.
 */
export function SessionTabStrip(props: SessionSidebarProps) {
  const t = useT()
  const { currentSessionId, onSelect, onNew } = props
  const [listOpen, setListOpen] = useState(false)
  const { list, menu, sentinelRef, ...view } = useSessionListView({ ...props, onSelect: (id) => { setListOpen(false); onSelect(id) } })
  const { items, isDraft } = view
  const rootRef = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  /** Run group the dropdown was opened for, scrolled to once it is on screen. */
  const focusGroupRef = useRef<string | null>(null)

  const activeIndex = items.findIndex((item) => item.kind === 'session'
    ? item.session.id === currentSessionId
    : item.group.sessions.some((s) => s.id === currentSessionId))

  useEffect(() => {
    const dropdown = dropdownRef.current
    if (!listOpen || !dropdown) return
    dropdown.focus()
    const group = focusGroupRef.current
    focusGroupRef.current = null
    if (group) [...dropdown.querySelectorAll<HTMLElement>('[data-group]')].find((el) => el.dataset.group === group)?.scrollIntoView({ block: 'start' })
    const doc = dropdown.ownerDocument
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return
      // A rename in progress commits on blur, which the unmount would skip.
      if (dropdown.contains(doc.activeElement)) (doc.activeElement as HTMLElement).blur()
      setListOpen(false)
    }
    // A press inside a canvas iframe never reaches the document; it takes the
    // window's focus instead.
    const onBlur = () => setListOpen(false)
    doc.addEventListener('pointerdown', onPointerDown)
    doc.defaultView?.addEventListener('blur', onBlur)
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown)
      doc.defaultView?.removeEventListener('blur', onBlur)
    }
  }, [listOpen])

  const openGroup = (key: string) => {
    if (!view.openGroups.has(key)) view.toggleGroup(key)
    focusGroupRef.current = key
    setListOpen(true)
  }

  return (
    <TabStrip
      ref={rootRef}
      data-ui="session-tabs"
      onKeyDown={(e) => {
        // An Escape the rename input or the row menu took is theirs.
        if (e.key !== 'Escape' || !listOpen || e.defaultPrevented || menu) return
        e.stopPropagation()
        setListOpen(false)
      }}
    >
      <TabScroller label={t('chat.sessions.title')} activeId={currentSessionId} activeIndex={activeIndex}>
        {isDraft && <StripTab label={t('chat.tabs.newSession')} active onActivate={() => {}} />}
        {items.map((item) => {
          if (item.kind === 'group') {
            return (
              <GroupTab
                key={item.group.key}
                group={item.group}
                active={item.group.sessions.some((s) => s.id === currentSessionId)}
                stores={view.groupStores.get(item.group.key) ?? []}
                unread={item.group.sessions.some(view.unreadOf)}
                onActivate={() => openGroup(item.group.key)}
              />
            )
          }
          const s = item.session
          // With the dropdown open the rename input belongs to its row.
          const editing = view.editingId === s.id && !listOpen
          return (
            <SessionTab
              key={s.id}
              label={editing ? view.renameInput(s.id) : view.labelOf(s)}
              tooltip={view.tooltipOf(s)}
              active={s.id === currentSessionId}
              store={view.tabBySession.get(s.id)?.store}
              unread={view.unreadOf(s)}
              onActivate={() => { setListOpen(false); onSelect(s.id) }}
              onMenu={editing ? undefined : view.openMenu(s)}
            />
          )
        })}
        {props.hasMore && <div ref={sentinelRef} className="h-px w-px shrink-0" />}
      </TabScroller>
      {onNew && (
        <StripButton onClick={() => { setListOpen(false); onNew() }} label={t('chat.sessions.new')}>
          <Plus className="h-3.5 w-3.5" />
        </StripButton>
      )}
      <StripButton onClick={() => setListOpen(!listOpen)} label={t('chat.sessions.all')} aria-expanded={listOpen} pressed={listOpen}>
        <ChevronDown className="h-3.5 w-3.5" />
      </StripButton>
      {listOpen && (
        <div
          ref={dropdownRef}
          data-ui="menu"
          tabIndex={-1}
          className="absolute right-1.5 top-full z-50 mt-1 flex max-h-[min(480px,60vh)] w-72 max-w-[calc(100%-12px)] flex-col overflow-hidden rounded-md border border-[var(--border)] bg-[var(--card)] shadow-lg outline-none"
        >
          {list}
        </div>
      )}
      {menu}
    </TabStrip>
  )
}

/** Components of their own because each subscribes to its tab's store(s). */
function SessionTab({ store, unread, tooltip, onMenu, ...tab }: Omit<StripTabProps, 'lead' | 'menuGestures'> & {
  store?: ChatStoreApi
  unread: boolean
  onMenu?: OpenMenu
}) {
  const t = useT()
  const status = useSessionStatus(store, unread)
  const menuGestures = useContextMenuGesture((x, y, returnFocus) => onMenu?.(x, y, returnFocus))
  return <StripTab {...tab} lead={<SessionStatusDot status={status} />} menuGestures={onMenu && menuGestures} tooltip={`${tooltip} · ${t(STATUS_LABEL_KEY[status])}`} />
}

function GroupTab({ group, active, stores, unread, onActivate }: {
  group: SessionGroup
  active: boolean
  stores: ChatStoreApi[]
  unread: boolean
  onActivate: () => void
}) {
  const t = useT()
  const status = useGroupStatus(stores, unread)
  return (
    <StripTab
      label={`${group.label} (${group.sessions.length})`}
      icon={<Zap className="h-3 w-3 shrink-0" />}
      tooltip={groupTooltip(t, group, status)}
      lead={<SessionStatusDot status={status} />}
      active={active}
      onActivate={onActivate}
    />
  )
}

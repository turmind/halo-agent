'use client'

import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/shared/utils'
import type { RowMenuGestures } from './vertical-tab-list'

/**
 * Horizontal tab strip pieces of the three-column layout, where the
 * right-hand lists (chat sessions, terminals) move on top of their panel: the
 * strip, its scrolling row of tabs, a tab, and the fixed buttons at its end.
 * Content comes from the caller; these only own the shape, the active / hover
 * states and the scrolling.
 */

export function TabStrip(props: ComponentProps<'div'>) {
  return <div {...props} className="relative flex h-9 shrink-0 items-center gap-1 border-b border-[var(--border)] px-1.5" />
}

interface TabScrollerProps {
  label: string
  activeId: string | null
  /** The active tab's place in the row: it is brought back into view when the list moves it. */
  activeIndex: number
  children: ReactNode
}

export function TabScroller({ label, activeId, activeIndex, children }: TabScrollerProps) {
  const scrollerRef = useRef<HTMLDivElement>(null)

  // Keep the active tab in view: on a switch, when the list moves it, and when
  // the strip itself resizes (the observer also fires on attach, and when a
  // hidden pane comes back on screen).
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const tab = scroller.querySelector('[aria-selected="true"]')
      if (!tab) return
      const box = scroller.getBoundingClientRect()
      const rect = tab.getBoundingClientRect()
      if (rect.left < box.left) scroller.scrollLeft -= box.left - rect.left
      else if (rect.right > box.right) scroller.scrollLeft += rect.right - box.right
    })
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [activeId, activeIndex])

  return (
    <div
      ref={scrollerRef}
      role="tablist"
      aria-label={label}
      // A plain mouse wheel has no sideways axis.
      onWheel={(e) => { if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY }}
      className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {children}
    </div>
  )
}

export interface StripTabProps {
  /** Before everything else (a status dot). */
  lead?: ReactNode
  icon?: ReactNode
  label: ReactNode
  tooltip?: string
  active: boolean
  onActivate: () => void
  /** ✕ — shown on hover (always on a touch screen). Omit for none. */
  onClose?: () => void
  closeLabel?: string
  menuGestures?: RowMenuGestures
}

export function StripTab({ lead, icon, label, tooltip, active, onActivate, onClose, closeLabel, menuGestures }: StripTabProps) {
  return (
    <div
      {...menuGestures}
      role="tab"
      onClick={onActivate}
      title={tooltip}
      aria-selected={active}
      className={cn(
        'group flex h-7 max-w-[160px] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-2 text-[11px] transition-colors',
        active
          ? 'bg-[var(--secondary)] text-[var(--foreground)]'
          : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)]/50 hover:text-[var(--foreground)]',
      )}
    >
      {lead}
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      {onClose && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onClose() }}
          title={closeLabel}
          aria-label={closeLabel}
          className="-mr-1 shrink-0 rounded p-0.5 opacity-0 hover:bg-[var(--accent)] group-hover:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}

/** Fixed icon button after the tabs; `pressed` = what it opens is on screen. */
export function StripButton({ label, pressed, ...props }: Omit<ComponentProps<'button'>, 'className'> & { label: string; pressed?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      title={label}
      aria-label={label}
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
        pressed && 'bg-[var(--secondary)] text-[var(--foreground)]',
      )}
    />
  )
}

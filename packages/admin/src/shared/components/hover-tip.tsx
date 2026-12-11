'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/shared/utils'
import { useHoverIntent } from '@/shared/use-hover-intent'

/** Gap between the target's edge and the tip's (the arrow sits in it). */
const OFFSET = 10
/** Keeps a tip next to a target near the top / bottom edge on screen. */
const MARGIN = 4

export interface HoverTipBind {
  onPointerEnter: (e: React.PointerEvent<HTMLElement>) => void
  onPointerLeave: (e: React.PointerEvent<HTMLElement>) => void
  onPointerDown: () => void
}

/**
 * A small floating label beside a target (activity-bar icons, collapsed
 * session squares): title + optional detail line, card surface, an arrow
 * pointing at the target. Opens after the mouse rests HOVER_OPEN_DELAY on the
 * target (mouse only, never during a drag — see useHoverIntent); closes on
 * leave, a press on the target, or Esc. Portalled to body at a fixed position,
 * so a scrolling / clipping ancestor never cuts it off; pointer-events-none, so
 * it never takes the hover from what is under it. The target keeps its
 * aria-label and drops its native title (two tooltips otherwise).
 */
export function HoverTip({ side = 'right', title, detail, disabled = false, children }: {
  /** Which side of the target it opens on. */
  side?: 'left' | 'right'
  title: ReactNode
  detail?: ReactNode
  /** Never opens (the target's own popover is up). */
  disabled?: boolean
  /** The target, with the handlers spread on it. */
  children: (bind: HoverTipBind) => ReactNode
}) {
  const { open, close, bind } = useHoverIntent()
  // State, not a ref: the handlers below are built during render. Re-entering
  // the same target sets the same element — React skips that render.
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, close])

  const targetBind: HoverTipBind = {
    onPointerEnter: (e) => {
      setAnchor(e.currentTarget)
      bind.onPointerEnter(e)
    },
    onPointerLeave: bind.onPointerLeave,
    onPointerDown: close,
  }

  // Placed once on mount from the target's rect: it closes on leave, so the
  // target can't move under an open tip short of a scroll under a still mouse.
  const place = (el: HTMLDivElement | null) => {
    if (!el || !anchor) return
    const r = anchor.getBoundingClientRect()
    const mid = r.top + r.height / 2
    const top = Math.max(MARGIN, Math.min(mid - el.offsetHeight / 2, window.innerHeight - el.offsetHeight - MARGIN))
    el.style.top = `${top}px`
    if (side === 'right') el.style.left = `${r.right + OFFSET}px`
    else el.style.right = `${window.innerWidth - r.left + OFFSET}px`
    el.style.setProperty('--tip-arrow', `${mid - top}px`)
  }

  return (
    <>
      {children(targetBind)}
      {open && !disabled && createPortal(
        <div
          ref={place}
          role="tooltip"
          className="pointer-events-none fixed z-[70] max-w-[320px] rounded-lg border border-[var(--border)] bg-[var(--ui-surface,var(--card))] px-2.5 py-1.5 text-xs shadow-[0_4px_14px_rgba(0,0,0,0.14)] transition-opacity duration-100 ease-out starting:opacity-0 motion-reduce:transition-none"
        >
          <span
            aria-hidden
            className={cn(
              'absolute top-[var(--tip-arrow)] h-2.5 w-2.5 -translate-y-1/2 rotate-45 border-[var(--border)] bg-inherit',
              side === 'right' ? '-left-[6px] border-b border-l' : '-right-[6px] border-r border-t',
            )}
          />
          <span className="block truncate text-[13px] font-semibold leading-5 text-[var(--foreground)]">{title}</span>
          {detail && <span className="block truncate leading-4 text-[var(--muted-foreground)]">{detail}</span>}
        </div>,
        document.body,
      )}
    </>
  )
}

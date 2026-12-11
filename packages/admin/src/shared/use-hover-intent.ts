'use client'

import { useEffect, useMemo, useState } from 'react'

/** Rest this long on the target before it opens — a quick sweep never opens it. */
export const HOVER_OPEN_DELAY = 300
/** A drag counts as over once no drag event arrived for this long — a drag
 *  cancelled outside the window never sends drop / dragend here. Chromium
 *  repeats dragover about every 350 ms while the drag rests. */
export const DRAG_IDLE = 1000

export interface HoverIntent {
  /** Pointer entered the target. */
  enter(): void
  /** Pointer left the target, or a press / Esc on it: close now and drop a
   *  pending open. A pointer still inside reopens it only after a fresh enter. */
  leave(): void
  /** A drag is over the page: close now and ignore enters until it ends — an
   *  overlay opening under a drag covers its drop target. */
  setDragging(dragging: boolean): void
  dispose(): void
}

/**
 * Hover-intent state machine, React-free so it can be tested with fake
 * timers.
 */
export function createHoverIntent(
  onChange: (open: boolean) => void,
  { openDelay = HOVER_OPEN_DELAY } = {},
): HoverIntent {
  let open = false
  let dragging = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const set = (next: boolean) => {
    clearTimeout(timer)
    timer = undefined
    if (open === next) return
    open = next
    onChange(next)
  }

  return {
    enter() {
      if (dragging || open) return
      clearTimeout(timer)
      timer = setTimeout(() => set(true), openDelay)
    },
    leave() {
      set(false)
    },
    setDragging(next) {
      dragging = next
      if (next) set(false)
    },
    dispose() {
      clearTimeout(timer)
    },
  }
}

export interface DragTracker {
  /** Every dragenter / dragover on the page. */
  drag(): void
  /** drop / dragend on the page. */
  dragEnd(): void
}

/** Page-level "is a drag over the page" from its drag events: reports only the
 *  start and the end (drop / dragend, or DRAG_IDLE without a drag event). */
export function createDragTracker(onChange: (dragging: boolean) => void): DragTracker {
  let dragging = false
  let idle: ReturnType<typeof setTimeout> | undefined
  const end = () => {
    clearTimeout(idle)
    if (!dragging) return
    dragging = false
    onChange(false)
  }
  return {
    drag() {
      clearTimeout(idle)
      idle = setTimeout(end, DRAG_IDLE)
      if (dragging) return
      dragging = true
      onChange(true)
    },
    dragEnd: end,
  }
}

let hoverQuery: MediaQueryList | undefined

/** Mouse only: touch / pen, and touch-primary devices, keep their tap flow. */
function isMouseHover(e: React.PointerEvent): boolean {
  if (e.pointerType !== 'mouse' || typeof window.matchMedia !== 'function') return false
  hoverQuery ??= window.matchMedia('(hover: hover) and (pointer: fine)')
  return hoverQuery.matches
}

// One drag tracker + listener set for every hover target on the page (dozens
// of session squares), not one per target; it tells the live intents only when
// a drag starts or ends. Capture phase on window: file-tree rows and the chat
// composer stopPropagation their drag events.
const live = new Set<HoverIntent>()
let pageDragging = false
let tracker: DragTracker | undefined
function trackDrags(): void {
  if (tracker) return
  tracker = createDragTracker((dragging) => {
    pageDragging = dragging
    for (const intent of live) intent.setDragging(dragging)
  })
  const { drag, dragEnd } = tracker
  window.addEventListener('dragenter', drag, true) // a drag starts on the page or comes in from the OS
  window.addEventListener('dragover', drag, true) // repeats while it moves / rests, keeps the guard alive
  window.addEventListener('drop', dragEnd, true) // dropped on the page
  window.addEventListener('dragend', dragEnd, true) // a drag started on the page ended (dropped elsewhere, Esc)
}

export interface HoverIntentHandle {
  open: boolean
  /** Close now (a press on the target, Esc). */
  close: () => void
  /** Spread on the hover target. */
  bind: {
    onPointerEnter: (e: React.PointerEvent) => void
    onPointerLeave: (e: React.PointerEvent) => void
  }
}

/** Hover-to-open for an overlay (HoverTip). */
export function useHoverIntent(): HoverIntentHandle {
  const [open, setOpen] = useState(false)
  const [intent] = useState(() => createHoverIntent(setOpen))
  useEffect(() => {
    trackDrags()
    live.add(intent)
    intent.setDragging(pageDragging)
    return () => {
      live.delete(intent)
      intent.dispose()
    }
  }, [intent])
  const bind = useMemo(() => ({
    onPointerEnter: (e: React.PointerEvent) => { if (isMouseHover(e)) intent.enter() },
    onPointerLeave: (e: React.PointerEvent) => { if (e.pointerType === 'mouse') intent.leave() },
  }), [intent])
  return { open, close: intent.leave, bind }
}

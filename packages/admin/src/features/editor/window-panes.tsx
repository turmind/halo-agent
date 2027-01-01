'use client'

import type { PointerEvent } from 'react'
import type { PanelGroupProps, PanelProps } from 'react-resizable-panels'

/**
 * The canvas panes in the second window. react-resizable-panels only works in
 * the main one: it finds its elements with `instanceof HTMLElement` (false for
 * another window's nodes, and it throws), and its dividers hit-test page-wide
 * by coordinates, so one over there would also grab the main window's.
 */

const MIN_SHARE = 20

/** The docked panes' sizes, to start from the same split. */
let docked: number[] = []
export function rememberPaneSizes(sizes: number[]): void { docked = sizes }

function setLeftShare(handle: HTMLElement, left: number): void {
  const [before, after] = [handle.previousElementSibling, handle.nextElementSibling] as HTMLElement[]
  before.style.flexGrow = String(left)
  after.style.flexGrow = String(100 - left)
}
const startAsDocked = (handle: HTMLElement | null) => {
  if (handle && docked.length === 2) setLeftShare(handle, docked[0])
}

export function WindowPaneGroup({ children }: PanelGroupProps) {
  return <div className="flex h-full w-full">{children}</div>
}

export function WindowPane({ defaultSize, children }: PanelProps) {
  return <div className="h-full min-w-0 basis-0 overflow-hidden" style={{ flexGrow: defaultSize }}>{children}</div>
}

export function WindowPaneHandle() {
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const box = e.currentTarget.parentElement!.getBoundingClientRect()
    setLeftShare(e.currentTarget, Math.min(100 - MIN_SHARE, Math.max(MIN_SHARE, ((e.clientX - box.left) / box.width) * 100)))
  }
  return (
    <div
      ref={startAsDocked}
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }}
      onPointerMove={onPointerMove}
      className="relative z-10 w-px shrink-0 cursor-col-resize touch-none bg-[var(--border)] transition-colors before:absolute before:-inset-x-1 before:inset-y-0 hover:bg-[var(--primary)]"
    />
  )
}

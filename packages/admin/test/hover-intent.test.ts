import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createDragTracker, createHoverIntent, HOVER_OPEN_DELAY, DRAG_IDLE, type HoverIntent } from '../src/shared/use-hover-intent'

/**
 * Contract: the hover-intent behind HoverTip (activity-bar icons, collapsed
 * session squares). Opens only after the pointer rests 300 ms; closes at once
 * on leave / press / Esc; never opens while a drag is over the page — the
 * page-level drag tracker reports a drag's start and its end (drop / dragend,
 * or DRAG_IDLE without a drag event: a drag cancelled outside the window).
 */

let changes: boolean[]
let intent: HoverIntent

beforeEach(() => {
  vi.useFakeTimers()
  changes = []
  intent = createHoverIntent((open) => changes.push(open))
})

afterEach(() => {
  intent.dispose()
  vi.useRealTimers()
})

const open = () => {
  intent.enter()
  vi.advanceTimersByTime(HOVER_OPEN_DELAY)
}

describe('hover intent', () => {
  it('opens after the pointer rests the full open delay, not before', () => {
    intent.enter()
    vi.advanceTimersByTime(HOVER_OPEN_DELAY - 1)
    expect(changes).toEqual([])
    vi.advanceTimersByTime(1)
    expect(changes).toEqual([true])
  })

  it('a quick sweep (leave before the delay) never opens', () => {
    intent.enter()
    vi.advanceTimersByTime(HOVER_OPEN_DELAY - 50)
    intent.leave()
    vi.advanceTimersByTime(1000)
    expect(changes).toEqual([])
  })

  it('closes at once on leave; a fresh enter waits the full delay again', () => {
    open()
    intent.leave()
    expect(changes).toEqual([true, false])
    intent.enter()
    vi.advanceTimersByTime(HOVER_OPEN_DELAY - 1)
    expect(changes).toEqual([true, false])
    vi.advanceTimersByTime(1)
    expect(changes).toEqual([true, false, true])
  })

  it('a repeated enter while open changes nothing', () => {
    open()
    intent.enter()
    vi.advanceTimersByTime(1000)
    expect(changes).toEqual([true])
  })
})

describe('hover intent during a drag', () => {
  it('a drag arriving cancels a pending open', () => {
    intent.enter()
    vi.advanceTimersByTime(HOVER_OPEN_DELAY - 100)
    intent.setDragging(true)
    vi.advanceTimersByTime(1000)
    expect(changes).toEqual([])
  })

  it('a drag arriving closes an open tip at once', () => {
    open()
    intent.setDragging(true)
    expect(changes).toEqual([true, false])
  })

  it('enters during a drag never open it; hover works again once it ends', () => {
    intent.setDragging(true)
    open()
    expect(changes).toEqual([])
    intent.setDragging(false)
    open()
    expect(changes).toEqual([true])
  })
})

describe('page drag tracker', () => {
  let states: boolean[]
  beforeEach(() => { states = [] })

  it('reports the start once, however many drag events follow', () => {
    const tracker = createDragTracker((d) => states.push(d))
    tracker.drag()
    tracker.drag()
    vi.advanceTimersByTime(DRAG_IDLE - 1)
    tracker.drag()
    expect(states).toEqual([true])
  })

  it('drop / dragend end it at once', () => {
    const tracker = createDragTracker((d) => states.push(d))
    tracker.drag()
    tracker.dragEnd()
    expect(states).toEqual([true, false])
    tracker.dragEnd()
    expect(states).toEqual([true, false])
  })

  it('a drag that just stops (cancelled outside the window) ends after DRAG_IDLE', () => {
    const tracker = createDragTracker((d) => states.push(d))
    tracker.drag()
    vi.advanceTimersByTime(DRAG_IDLE - 1)
    expect(states).toEqual([true])
    vi.advanceTimersByTime(1)
    expect(states).toEqual([true, false])
  })
})

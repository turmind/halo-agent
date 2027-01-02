import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { FileContextMenu, type ContextMenuAction } from '../src/features/explorer/file-context-menu'

/**
 * Contract: the Explorer's single-item menu offers "Open with Default App"
 * only for a file, only in the desktop shell whose bridge has `open`
 * (`window.haloReveal.open`) — never for a folder or the workspace root, never
 * in a plain browser, never with an older shell's reveal-only bridge. It sits
 * right after Reveal in File Manager, which closes the group with the
 * separator; picking it hands the action over and closes the menu.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPEN = 'explorer.menu.openDefault'
const REVEAL = 'explorer.menu.reveal'

let container: HTMLDivElement
let root: Root
const onAction = vi.fn<(a: ContextMenuAction) => void>()
const onClose = vi.fn()
const w = window as unknown as { haloReveal?: unknown }

function render(path: string, isDir: boolean): void {
  act(() => root.render(createElement(FileContextMenu, { x: 0, y: 0, path, name: path.split('/').pop() || 'ws', isDir, onAction, onClose })))
}
const labels = () => [...container.querySelectorAll('button')].map((b) => b.textContent)
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!
/** Whether the separator line follows this item. */
const separatedAfter = (label: string) => !!button(label).nextElementSibling?.classList.contains('border-t')

beforeEach(() => {
  onAction.mockReset()
  onClose.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete w.haloReveal
})

describe('FileContextMenu — Open with Default App', () => {
  it('shows for a file in the desktop shell, right after Reveal, and closes the group', () => {
    w.haloReveal = { reveal: () => {}, open: () => Promise.resolve('') }
    render('docs/deck.pptx', false)
    const l = labels()
    expect(l.indexOf(OPEN)).toBe(l.indexOf(REVEAL) + 1)
    expect(separatedAfter(REVEAL)).toBe(false)
    expect(separatedAfter(OPEN)).toBe(true)

    act(() => button(OPEN).click())
    expect(onAction).toHaveBeenCalledWith({ type: 'open-with-default-app', path: 'docs/deck.pptx', isDir: false })
    expect(onClose).toHaveBeenCalled()
  })

  it('is hidden for a folder and the workspace root (Reveal opens those itself)', () => {
    w.haloReveal = { reveal: () => {}, open: () => Promise.resolve('') }
    render('docs', true)
    expect(labels()).toContain(REVEAL)
    expect(labels()).not.toContain(OPEN)
    expect(separatedAfter(REVEAL)).toBe(true)

    render('', true)
    expect(labels()).toContain(REVEAL)
    expect(labels()).not.toContain(OPEN)
  })

  it('is hidden in a plain browser and with an older reveal-only bridge', () => {
    render('a.txt', false)
    expect(labels()).not.toContain(OPEN)
    expect(labels()).not.toContain(REVEAL)

    w.haloReveal = { reveal: () => {} }
    render('a.txt', false)
    expect(labels()).toContain(REVEAL)
    expect(labels()).not.toContain(OPEN)
    expect(separatedAfter(REVEAL)).toBe(true)
  })
})

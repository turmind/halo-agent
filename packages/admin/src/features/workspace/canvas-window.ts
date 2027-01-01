'use client'

import { flushSync } from 'react-dom'
import { create } from 'zustand'
import { setSecondWindow } from '@/shared/host-window'
import { useEditorStore } from '@/shared/stores/editor-store'
import { moveBlocker, otherScreen } from './canvas-window-logic'

/**
 * The canvas in a second window. Same JS realm: a blank window is opened and
 * EditorPanel portals its DOM into `host` there, so tabs, panes, unsaved text
 * and every store stay where they are; only the DOM (iframes, Monaco views) is
 * built anew. Not persisted — the window closes with the page.
 * Design: .halo/docs/design/canvas-extensions.md ("Canvas in a second window")
 */

/** Also matched by the desktop shell (packages/desktop/src/canvas-window.cjs). */
const WINDOW_NAME = 'halo-canvas'
const NOTICE_MS = 5000

interface Notice { key: 'canvasWindow.busy' | 'canvasWindow.blocked'; name: string; win: Window }

interface CanvasWindowState {
  win: Window | null
  /** Where EditorPanel portals to while the canvas is moved. */
  host: HTMLElement | null
  /** One-line refusal, shown in the window the move was asked from. */
  notice: Notice | null
}

export const useCanvasWindow = create<CanvasWindowState>(() => ({ win: null, host: null, notice: null }))

let noticeTimer: ReturnType<typeof setTimeout> | undefined
function notify(notice: Notice): void {
  clearTimeout(noticeTimer)
  useCanvasWindow.setState({ notice })
  noticeTimer = setTimeout(() => useCanvasWindow.setState({ notice: null }), NOTICE_MS)
}

/** Keeps `doc` looking like the main document: <html> / <body> attributes
 *  (theme, UI style) and every stylesheet, Monaco's runtime ones included.
 *  `ready` resolves once the linked sheets have loaded. */
function mirrorLook(doc: Document): { ready: Promise<unknown>; stop: () => void } {
  const copyAttributes = () => {
    for (const [from, to] of [[document.documentElement, doc.documentElement], [document.body, doc.body]]) {
      for (const name of to.getAttributeNames()) if (!from.hasAttribute(name)) to.removeAttribute(name)
      for (const name of from.getAttributeNames()) to.setAttribute(name, from.getAttribute(name)!)
    }
  }
  const copies = new Map<Element, Element>()
  // Rules added through the CSSOM leave the element's text empty.
  const cssOf = (el: HTMLStyleElement) => el.textContent || [...(el.sheet?.cssRules ?? [])].map((r) => r.cssText).join('\n')
  const copyStyles = () => {
    const sources = [...document.querySelectorAll<HTMLStyleElement | HTMLLinkElement>('style, link[rel="stylesheet"]')]
    for (const [source, copy] of copies) if (!source.isConnected) { copy.remove(); copies.delete(source) }
    for (const source of sources) {
      let copy = copies.get(source)
      if (!copy) {
        copy = doc.importNode(source, true)
        copies.set(source, copy)
        doc.head.append(copy)
      }
      if (source instanceof HTMLStyleElement) {
        const css = cssOf(source)
        if (copy.textContent !== css) copy.textContent = css
      }
    }
  }
  copyAttributes()
  copyStyles()
  const attributes = new MutationObserver(copyAttributes)
  attributes.observe(document.documentElement, { attributes: true })
  const styles = new MutationObserver(copyStyles)
  styles.observe(document.head, { childList: true, subtree: true, characterData: true })
  const ready = Promise.all([...copies.values()].filter((el) => el instanceof (doc.defaultView as Window & typeof globalThis).HTMLLinkElement)
    .map((el) => new Promise((resolve) => { el.addEventListener('load', resolve); el.addEventListener('error', resolve) })))
  return { ready, stop: () => { attributes.disconnect(); styles.disconnect() } }
}

/** Monaco looks for the focused editor in the windows registered with it, and
 *  its standalone build has no way to register one: commands acting on "the
 *  focused editor" (cursor moves, delete word…) would do nothing over there.
 *  It falls back to the main document, so that one answers for both. */
function shareFocus(doc: Document): () => void {
  const own = Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement')!.get!
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => (doc.hasFocus() ? doc.activeElement : own.call(document)),
  })
  return () => { Reflect.deleteProperty(document, 'activeElement') }
}

interface ScreenDetails { screens: Array<{ availLeft: number; availTop: number; availWidth: number; availHeight: number }>; currentScreen: ScreenDetails['screens'][number] }

/** Window Management API (Chromium, secure context) — only with a second
 *  screen attached, so a single-screen user is never asked for permission. */
function requestScreens(): Promise<ScreenDetails> | null {
  const w = window as unknown as { getScreenDetails?: () => Promise<ScreenDetails>; screen: { isExtended?: boolean } }
  return w.getScreenDetails && w.screen.isExtended ? w.getScreenDetails() : null
}

let teardown: (() => void) | null = null
let opening = false

function moveOut(): void {
  if (opening) return
  const busy = moveBlocker(useEditorStore.getState().buffers)
  if (busy) { notify({ key: 'canvasWindow.busy', name: busy, win: window }); return }
  // Before open(): that spends the user activation the permission prompt needs.
  // The window still opens in the same task, so the prompt can't get it blocked.
  const screens = requestScreens()
  const win = window.open('', WINDOW_NAME, 'popup,width=1280,height=840')
  if (!win) { notify({ key: 'canvasWindow.blocked', name: '', win: window }); return }
  screens?.then(({ screens: all, currentScreen }) => {
    const to = otherScreen(all, currentScreen)
    if (!to || win.closed) return
    win.moveTo(to.availLeft, to.availTop)
    win.resizeTo(to.availWidth, to.availHeight)
  }).catch((err) => console.warn('[CanvasWindow] No access to the other screens:', err))

  opening = true
  const doc = win.document
  doc.head.replaceChildren()
  doc.body.replaceChildren()
  doc.title = document.title.replace(/^● /, '')
  const look = mirrorLook(doc)
  const unshareFocus = shareFocus(doc)
  const host = doc.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;background:var(--background)'
  doc.body.append(host)

  const wasMaximized = useEditorStore.getState().maximized
  const onBeforeUnload = (e: BeforeUnloadEvent) => { if (moveBlocker(useEditorStore.getState().buffers)) e.preventDefault() }
  // The user closed it (or reloaded it, which leaves a blank page: close that too).
  const onClosed = () => { teardown?.(); win.close() }
  win.addEventListener('beforeunload', onBeforeUnload)
  win.addEventListener('pagehide', onClosed)
  window.addEventListener('pagehide', onClosed)
  teardown = () => {
    teardown = null
    opening = false
    look.stop()
    unshareFocus()
    win.removeEventListener('beforeunload', onBeforeUnload)
    win.removeEventListener('pagehide', onClosed)
    window.removeEventListener('pagehide', onClosed)
    setSecondWindow(null)
    if (useCanvasWindow.getState().win !== win) return
    // Sync: the canvas leaves that document while it is still alive.
    flushSync(() => {
      useEditorStore.getState().setMaximized(wasMaximized)
      useCanvasWindow.setState({ win: null, host: null })
    })
  }
  void look.ready.then(() => {
    opening = false
    if (!teardown || win.closed) return
    if (wasMaximized) useEditorStore.getState().setMaximized(false)
    setSecondWindow(win)
    useCanvasWindow.setState({ win, host })
  })
}

/** Move the canvas to a second window, or bring it back. `from` = the window
 *  the user asked in. Must run inside the click / key event (popup blocking). */
export function toggleCanvasWindow(from: Window): void {
  const { win } = useCanvasWindow.getState()
  if (!win) { moveOut(); return }
  const busy = moveBlocker(useEditorStore.getState().buffers)
  if (busy) { notify({ key: 'canvasWindow.busy', name: busy, win: from }); return }
  teardown?.()
  win.close()
}

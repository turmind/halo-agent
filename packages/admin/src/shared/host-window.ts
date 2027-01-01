'use client'

import { createContext, useContext } from 'react'

/**
 * The canvas can be portaled into a second browser window (features/workspace/
 * canvas-window.ts). Its components still run in the main window's JS realm,
 * so the globals `window` / `document` are the wrong ones for anything tied to
 * where they are drawn: listeners, overlays, focus, dialogs, frame messages.
 */

/** The window a subtree is drawn in; null = the main one. */
export const HostWindow = createContext<Window | null>(null)

/** For effects and handlers (undefined during the static export's render). */
export function useHostWindow(): Window & typeof globalThis {
  const host = useContext(HostWindow)
  return (host ?? (typeof window === 'undefined' ? undefined : window)) as Window & typeof globalThis
}

let second: Window | null = null
export function setSecondWindow(win: Window | null): void { second = win }

/** The window the user is in — where a dialog belongs, and the one whose user
 *  activation `open()` needs. */
export function activeWindow(): Window {
  return second && !second.closed && second.document.hasFocus() ? second : window
}

type Post = (target: Window, data: unknown, transfer?: Transferable[]) => void
const posters = new WeakMap<Window, Post>()

/** postMessage to an iframe with its own parent as `event.source`. Pages check
 *  `e.source === parent`, and the source is the realm the calling function
 *  belongs to — so a frame in the second window needs a function from there. */
export function postToFrame(frame: HTMLIFrameElement | null, data: unknown, transfer?: Transferable[]): void {
  const target = frame?.contentWindow
  if (!frame || !target) return
  const parent = frame.ownerDocument?.defaultView
  if (!parent || parent === window) {
    if (transfer) target.postMessage(data, '*', transfer)
    else target.postMessage(data, '*')
    return
  }
  let post = posters.get(parent)
  if (!post) {
    post = new parent.Function('target', 'data', 'transfer', 'target.postMessage(data, "*", transfer)') as Post
    posters.set(parent, post)
  }
  post(target, data, transfer ?? [])
}

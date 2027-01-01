import type { EditorBuffer } from '@/shared/stores/editor-store'

/** Decisions behind the second-window canvas (canvas-window.ts), kept pure. */

type ShortcutEvent = Pick<KeyboardEvent, 'key' | 'repeat' | 'isComposing' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey' | 'target'>

/** Cmd+Enter (Ctrl+Enter off macOS), except where that combination or plain
 *  typing belongs to the focused widget: Monaco, the terminal, a field marked
 *  `data-own-mod-enter` (the commit box). */
export function isCanvasShortcut(e: ShortcutEvent, isMac: boolean): boolean {
  if (e.key !== 'Enter' || e.repeat || e.isComposing || e.shiftKey || e.altKey) return false
  if (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return false
  return !(e.target as Element | null)?.closest?.('.monaco-editor, .xterm, [data-own-mod-enter]')
}

/** The tab a move would lose something in: an extension that is recording /
 *  busy or holds unsaved edits (both are its `modified`) lives in an iframe,
 *  and an iframe reloads when it changes document. Unsaved text is safe — it
 *  lives in the editor store. */
export function moveBlocker(buffers: Record<string, EditorBuffer>): string | null {
  const tab = Object.values(buffers).find((b) => b.modified && b.preview)
  return tab ? tab.path.split('/').pop()! : null
}

/** The first screen other than the one the main window is on. */
export function otherScreen<T>(screens: readonly T[], current: T): T | undefined {
  return screens.find((s) => s !== current)
}

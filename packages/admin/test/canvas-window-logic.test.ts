import { describe, expect, it } from 'vitest'
import { isCanvasShortcut, moveBlocker, otherScreen } from '@/features/workspace/canvas-window-logic'
import type { EditorBuffer } from '@/shared/stores/editor-store'

const press = (over: Record<string, unknown> = {}) => ({
  key: 'Enter', repeat: false, isComposing: false, shiftKey: false, altKey: false, metaKey: false, ctrlKey: true, target: null, ...over,
}) as unknown as KeyboardEvent
/** A focused element whose ancestors match the given selector parts. */
const inside = (selector: string) => ({ closest: (list: string) => (list.split(', ').includes(selector) ? {} : null) })

describe('isCanvasShortcut', () => {
  it('is Ctrl+Enter off macOS and Cmd+Enter on it', () => {
    expect(isCanvasShortcut(press(), false)).toBe(true)
    expect(isCanvasShortcut(press(), true)).toBe(false)
    expect(isCanvasShortcut(press({ ctrlKey: false, metaKey: true }), true)).toBe(true)
    expect(isCanvasShortcut(press({ ctrlKey: false, metaKey: true }), false)).toBe(false)
    expect(isCanvasShortcut(press({ ctrlKey: false }), false)).toBe(false)
  })

  it('ignores other modifiers, auto-repeat and IME composition', () => {
    for (const over of [{ shiftKey: true }, { altKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }, { key: 'a' }]) {
      expect(isCanvasShortcut(press(over), false)).toBe(false)
    }
  })

  it('leaves Monaco, the terminal and the commit box alone, not the chat input', () => {
    for (const s of ['.monaco-editor', '.xterm', '[data-own-mod-enter]']) {
      expect(isCanvasShortcut(press({ target: inside(s) }), false)).toBe(false)
    }
    expect(isCanvasShortcut(press({ target: inside('textarea') }), false)).toBe(true)
  })
})

describe('moveBlocker', () => {
  const buffers = (list: Array<Partial<EditorBuffer>>) => Object.fromEntries(list.map((b) => [b.path!, b])) as Record<string, EditorBuffer>

  it('names a busy extension tab; unsaved text does not block', () => {
    expect(moveBlocker(buffers([{ path: 'a/b.md', modified: true }]))).toBeNull()
    expect(moveBlocker(buffers([{ path: 'a/x.drawio', modified: false, preview: 'ext:drawio' as never }]))).toBeNull()
    expect(moveBlocker(buffers([{ path: 'a/b.md', modified: true }, { path: 'a/x.drawio', modified: true, preview: 'ext:drawio' as never }]))).toBe('x.drawio')
  })
})

describe('otherScreen', () => {
  it('is the first one the main window is not on', () => {
    expect(otherScreen(['a', 'b', 'c'], 'a')).toBe('b')
    expect(otherScreen(['a', 'b', 'c'], 'b')).toBe('a')
    expect(otherScreen(['a'], 'a')).toBeUndefined()
  })
})

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readExplorerSplit, saveExplorerSplit } from '../src/features/workspace/explorer-split'

/**
 * Contract: the explorer layout is a global localStorage preference (stacked
 * by default), and each layout keeps its own canvas / chat split. A hidden or
 * dragged-shut panel (a side at 0) is never saved as a size.
 */
beforeEach(() => localStorage.clear())

describe('explorer layout', () => {
  it('defaults to rows and persists', async () => {
    vi.resetModules()
    const { createEditorStore } = await import('../src/shared/stores/editor-store')
    const store = createEditorStore()
    expect(store.getState().explorerLayout).toBe('rows')
    store.getState().setExplorerLayout('columns')
    expect(localStorage.getItem('halo_explorer_layout')).toBe('columns')
    expect(createEditorStore().getState().explorerLayout).toBe('columns')
    store.getState().setExplorerLayout('rows')
    expect(createEditorStore().getState().explorerLayout).toBe('rows')
  })

  it('keeps one split per layout', () => {
    expect(readExplorerSplit('rows')).toEqual([65, 35])
    expect(readExplorerSplit('columns')).toEqual([60, 40])
    saveExplorerSplit('rows', [70, 30])
    saveExplorerSplit('columns', [45, 55])
    expect(readExplorerSplit('rows')).toEqual([70, 30])
    expect(readExplorerSplit('columns')).toEqual([45, 55])
  })

  it('never saves a side at 0', () => {
    saveExplorerSplit('columns', [50, 50])
    saveExplorerSplit('columns', [100, 0])
    saveExplorerSplit('columns', [0, 100])
    expect(readExplorerSplit('columns')).toEqual([50, 50])
  })

  it('takes over the split the panel library saved before, for rows only', () => {
    localStorage.setItem('react-resizable-panels:halo-v-editor', JSON.stringify({ 'a:1,b:2': { expandToSizes: {}, layout: [72, 28] } }))
    expect(readExplorerSplit('rows')).toEqual([72, 28])
    expect(readExplorerSplit('columns')).toEqual([60, 40])
    localStorage.setItem('react-resizable-panels:halo-v-editor', JSON.stringify({ 'a:1,b:2': { layout: [100, 0] } }))
    expect(readExplorerSplit('rows')).toEqual([65, 35])
    localStorage.setItem('react-resizable-panels:halo-v-editor', 'nonsense')
    expect(readExplorerSplit('rows')).toEqual([65, 35])
  })
})

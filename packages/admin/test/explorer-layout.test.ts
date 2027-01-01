import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readSplit, saveSplit } from '../src/features/workspace/panel-split'
import { canvasHasTabs, hasSavedTabs } from '../src/features/workspace/canvas-tabs'
import { createEditorStore } from '../src/shared/stores/editor-store'
import { useProjectStore } from '../src/shared/stores/project-store'
import { seedPrefs } from '../src/shared/workspace-pref'

/**
 * Contract: the explorer layout (three columns by default) and every split are
 * kept per workspace, a new one starting from the latest values, and sizes the
 * panel library saved before still count. A hidden or dragged-shut
 * panel (a side at 0) is never saved as a size. The canvas folds only when no
 * pane has a tab and none is on its way.
 */
const LIB = 'react-resizable-panels:'
const EXPLORER = '{"collapsible":true,"defaultSize":22,"maxSize":40,"minSize":0},{"defaultSize":78,"minSize":40}'
const PAGES = '{"defaultSize":22,"maxSize":40,"minSize":15},{"defaultSize":78,"minSize":40}'
const open = (id: string) => { seedPrefs(id); useProjectStore.getState().openFolder(id) }

beforeEach(() => { localStorage.clear(); useProjectStore.setState({ activeProject: null }) })

describe('explorer layout', () => {
  it('defaults to three columns; a stored choice wins', () => {
    expect(createEditorStore().getState().explorerLayout).toBe('columns')
    localStorage.setItem('halo_explorer_layout', 'rows')
    expect(createEditorStore().getState().explorerLayout).toBe('rows')
  })

  it('loads the layout and the chat / terminal split of the workspace just opened', () => {
    open('/a')
    const store = createEditorStore()
    store.getState().setExplorerLayout('rows')
    store.getState().setBottomSplit(true)
    open('/b')
    store.getState().setExplorerLayout('columns')
    store.getState().setBottomSplit(false)
    open('/a')
    store.getState().loadLayoutPrefs()
    expect(store.getState()).toMatchObject({ explorerLayout: 'rows', bottomSplit: true })
    open('/new')
    store.getState().loadLayoutPrefs()
    expect(store.getState()).toMatchObject({ explorerLayout: 'columns', bottomSplit: false })
  })
})

describe('panel splits', () => {
  it('keeps one per layout and workspace', () => {
    expect(readSplit('rows')).toEqual([65, 35])
    expect(readSplit('columns')).toEqual([60, 40])
    expect(readSplit('explorer')).toEqual([22, 78])
    open('/a')
    saveSplit('rows', [70, 30])
    saveSplit('columns', [45, 55])
    open('/b')
    expect(readSplit('columns')).toEqual([45, 55])
    saveSplit('columns', [50, 50])
    open('/a')
    expect(readSplit('rows')).toEqual([70, 30])
    expect(readSplit('columns')).toEqual([45, 55])
  })

  it('never saves a side at 0, nor a split that did not change', () => {
    open('/a')
    const set = vi.spyOn(Storage.prototype, 'setItem')
    saveSplit('columns', [60, 40])
    expect(set).not.toHaveBeenCalled()
    set.mockRestore()
    saveSplit('columns', [50, 50])
    saveSplit('columns', [100, 0])
    saveSplit('columns', [0, 100])
    expect(readSplit('columns')).toEqual([50, 50])
  })

  it('takes over what the panel library saved before', () => {
    localStorage.setItem(LIB + 'halo-v-editor', JSON.stringify({ 'a:1,b:2': { expandToSizes: {}, layout: [72, 28] } }))
    localStorage.setItem(LIB + 'halo-h-sidebar', JSON.stringify({ [PAGES]: { layout: [18, 82] }, [EXPLORER]: { layout: [32, 68] } }))
    localStorage.setItem(LIB + 'halo-h-sessions', JSON.stringify({ [EXPLORER]: { layout: [27, 73] } }))
    open('/a')
    expect(readSplit('rows')).toEqual([72, 28])
    expect(readSplit('columns')).toEqual([60, 40])
    expect(readSplit('explorer')).toEqual([32, 68])
    expect(readSplit('pages')).toEqual([18, 82])
    expect(readSplit('sessions')).toEqual([27, 73])
    saveSplit('explorer', [25, 75])
    expect(readSplit('explorer')).toEqual([25, 75])
  })

  it('ignores a hidden side or nonsense there', () => {
    localStorage.setItem(LIB + 'halo-v-editor', JSON.stringify({ 'a:1,b:2': { layout: [100, 0] } }))
    localStorage.setItem(LIB + 'halo-h-sidebar', JSON.stringify({ [EXPLORER]: { layout: [0, 100] } }))
    expect(readSplit('rows')).toEqual([65, 35])
    expect(readSplit('explorer')).toEqual([22, 78])
    localStorage.setItem(LIB + 'halo-v-editor', 'nonsense')
    expect(readSplit('rows')).toEqual([65, 35])
  })
})

describe('whether the canvas has tabs', () => {
  const group = (...tabs: string[]) => ({ id: tabs.join() || 'empty', tabs, activeTab: tabs[0] ?? null })
  const none = { groups: [group()], restored: true, savedTabs: false, faceOn: false }

  it('counts every pane', () => {
    expect(canvasHasTabs(none)).toBe(false)
    expect(canvasHasTabs({ ...none, groups: [group(), group('a.ts')] })).toBe(true)
  })

  it('counts saved tabs until they are restored, and the face before its tab is in', () => {
    expect(canvasHasTabs({ ...none, restored: false, savedTabs: true })).toBe(true)
    expect(canvasHasTabs({ ...none, restored: false })).toBe(false)
    expect(canvasHasTabs({ ...none, savedTabs: true })).toBe(false)
    expect(canvasHasTabs({ ...none, faceOn: true })).toBe(true)
  })

  it('reads the saved tabs in both shapes', () => {
    const saved = (value: unknown) => { localStorage.setItem('halo_tabs:/a', typeof value === 'string' ? value : JSON.stringify(value)); return hasSavedTabs('/a') }
    expect(hasSavedTabs('/a')).toBe(false)
    expect(hasSavedTabs(null)).toBe(false)
    expect(saved({ groups: [{ tabs: [], activeTab: null }], activeGroupIdx: 0 })).toBe(false)
    expect(saved({ groups: [{ tabs: [] }, { tabs: [{ path: 'a.ts' }] }] })).toBe(true)
    expect(saved({ tabs: [{ path: 'a.ts' }], activeTab: 'a.ts' })).toBe(true)
    expect(saved('nonsense')).toBe(false)
  })
})

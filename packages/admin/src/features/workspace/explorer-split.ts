import type { ExplorerLayout } from '@/shared/stores/editor-store'

/** Canvas / chat shares of the explorer's main area, in percent. */
export type ExplorerSplit = [number, number]

const DEFAULT_SPLIT: Record<ExplorerLayout, ExplorerSplit> = { rows: [65, 35], columns: [60, 40] }
const splitKey = (layout: ExplorerLayout) => `halo_explorer_split_${layout}`

/** The split saved for `layout` (each layout keeps its own), else its default. */
export function readExplorerSplit(layout: ExplorerLayout): ExplorerSplit {
  if (typeof window === 'undefined') return DEFAULT_SPLIT[layout]
  const canvas = Number(localStorage.getItem(splitKey(layout)))
  if (canvas > 0 && canvas < 100) return [canvas, 100 - canvas]
  return (layout === 'rows' && readLegacySplit()) || DEFAULT_SPLIT[layout]
}

/** Before there were two layouts react-resizable-panels saved the split itself
 *  (`{ <panel key>: { layout: [canvas, chat] } }`): keep the user's size. */
function readLegacySplit(): ExplorerSplit | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem('react-resizable-panels:halo-v-editor') ?? '{}') as Record<string, { layout?: number[] }>
    const layout = Object.values(saved)[0]?.layout
    return layout?.length === 2 && layout[0] > 0 && layout[1] > 0 ? [layout[0], layout[1]] : undefined
  } catch { return undefined }
}

/** Keeps a split the user can come back to: one with a side at 0 is a hidden
 *  or dragged-shut panel, not a size. */
export function saveExplorerSplit(layout: ExplorerLayout, [canvas, chat]: number[]): void {
  if (!(canvas > 0 && chat > 0)) return
  const value = String(canvas)
  if (localStorage.getItem(splitKey(layout)) !== value) localStorage.setItem(splitKey(layout), value)
}

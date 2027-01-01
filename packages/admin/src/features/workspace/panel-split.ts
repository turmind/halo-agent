import { readPref, writePref, type WorkspacePref } from '@/shared/workspace-pref'

/** Shares of a two-panel group in percent: canvas / chat, or sidebar / main. */
export type PanelSplit = [number, number]

/** `rows` / `columns` = canvas / chat in that explorer layout; the others =
 *  the sidebar of Explorer, Sessions and the remaining activity pages. */
export type SplitId = 'rows' | 'columns' | 'explorer' | 'sessions' | 'pages'

// `legacy`: where react-resizable-panels itself saved the split before.
// Explorer and the other pages shared one entry, told apart by constraints.
const SPLITS: Record<SplitId, { pref: WorkspacePref; initial: number; legacy?: { id: string; collapsible?: boolean } }> = {
  rows: { pref: 'halo_explorer_split_rows', initial: 65, legacy: { id: 'halo-v-editor' } },
  columns: { pref: 'halo_explorer_split_columns', initial: 60 },
  explorer: { pref: 'halo_sidebar_split_explorer', initial: 22, legacy: { id: 'halo-h-sidebar', collapsible: true } },
  sessions: { pref: 'halo_sidebar_split_sessions', initial: 22, legacy: { id: 'halo-h-sessions' } },
  pages: { pref: 'halo_sidebar_split_pages', initial: 22, legacy: { id: 'halo-h-sidebar', collapsible: false } },
}

const usable = (share: number | undefined): share is number => share !== undefined && share > 0 && share < 100

export function readSplit(id: SplitId): PanelSplit {
  const { pref, initial, legacy } = SPLITS[id]
  const saved = Number(readPref(pref))
  const share = usable(saved) ? saved : (legacy && readLegacyShare(legacy)) ?? initial
  return [share, 100 - share]
}

/** `{ <panel constraints>: { layout: [first, second] } }` */
function readLegacyShare({ id, collapsible }: { id: string; collapsible?: boolean }): number | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const saved = JSON.parse(localStorage.getItem(`react-resizable-panels:${id}`) ?? '{}') as Record<string, { layout?: number[] }>
    const entry = Object.entries(saved).find(([key]) => collapsible === undefined || key.includes('"collapsible":true') === collapsible)
    const layout = entry?.[1].layout
    return layout?.length === 2 && usable(layout[0]) ? layout[0] : undefined
  } catch { return undefined }
}

/** Keeps a split the user can come back to: one with a side at 0 is a hidden
 *  or dragged-shut panel, not a size. */
export function saveSplit(id: SplitId, [share]: number[]): void {
  if (usable(share) && share !== readSplit(id)[0]) writePref(SPLITS[id].pref, String(share))
}

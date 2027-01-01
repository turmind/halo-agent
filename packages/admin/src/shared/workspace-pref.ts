import { useProjectStore } from '@/shared/stores/project-store'

/** Layout preferences each workspace keeps for itself. */
export const WORKSPACE_PREFS = [
  'halo_explorer_layout', 'halo_explorer_split_rows', 'halo_explorer_split_columns',
  'halo_sidebar_split_explorer', 'halo_sidebar_split_sessions', 'halo_sidebar_split_pages',
  'halo_session_sidebar_open', 'halo_session_sidebar_width',
  'halo_terminal_sidebar_open', 'halo_terminal_sidebar_width',
  'halo_bottom_split', 'halo_bottom_split_ratio_row', 'halo_bottom_split_ratio_column',
] as const
export type WorkspacePref = typeof WORKSPACE_PREFS[number]

/** `<prefix><projectId>`: this workspace has had its copy (seedPrefs). */
export const PREFS_SEEDED_PREFIX = 'halo_layout_seeded:'

/** The open workspace's own key, or the bare one while none is open. */
const activeKey = (pref: WorkspacePref) => {
  const projectId = useProjectStore.getState().activeProject?.id
  return projectId ? `${pref}:${projectId}` : pref
}

/** A workspace opened for the first time starts from the latest values set in
 *  any workspace (the bare keys). Once only: after that it never looks at them
 *  again, so a change elsewhere can't reach it. Run before it becomes active. */
export function seedPrefs(projectId: string): void {
  try {
    if (localStorage.getItem(PREFS_SEEDED_PREFIX + projectId) !== null) return
    for (const pref of WORKSPACE_PREFS) {
      const latest = localStorage.getItem(pref)
      const own = `${pref}:${projectId}`
      if (latest !== null && localStorage.getItem(own) === null) localStorage.setItem(own, latest)
    }
    localStorage.setItem(PREFS_SEEDED_PREFIX + projectId, '1')
  } catch { /* Storage full / unavailable — it opens with the defaults. */ }
}

/** The open workspace's value; null = never set, use the default. */
export function readPref(pref: WorkspacePref): string | null {
  return typeof window === 'undefined' ? null : localStorage.getItem(activeKey(pref))
}

/** Also sets the bare key, which the next new workspace starts from. */
export function writePref(pref: WorkspacePref, value: string): void {
  if (typeof window === 'undefined') return
  try {
    for (const key of new Set([activeKey(pref), pref])) {
      if (localStorage.getItem(key) !== value) localStorage.setItem(key, value)
    }
  } catch { /* Storage full / unavailable — it just won't survive a reload. */ }
}

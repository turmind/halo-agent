import type { EditorGroup } from '@/shared/stores/editor-store'

/** Whether the tabs saved for the workspace (editor-panel's `halo_tabs:*`)
 *  are any — known before they are restored. */
export function hasSavedTabs(projectId: string | null): boolean {
  if (!projectId) return false
  try {
    const saved = JSON.parse(localStorage.getItem(`halo_tabs:${projectId}`) ?? '{}') as { groups?: Array<{ tabs: unknown[] }>; tabs?: unknown[] }
    return (saved.groups ?? [{ tabs: saved.tabs ?? [] }]).some((g) => g.tabs.length > 0)
  } catch { return false }
}

/** The canvas folds away while nothing is open in any pane. Tabs on their way
 *  count, so a reload doesn't fold it and open it again: the saved ones until
 *  they are restored, and the face, whose tab follows a request. */
export function canvasHasTabs({ groups, restored, savedTabs, faceOn }: {
  groups: EditorGroup[]; restored: boolean; savedTabs: boolean; faceOn: boolean
}): boolean {
  return groups.some((g) => g.tabs.length > 0) || faceOn || (!restored && savedTabs)
}

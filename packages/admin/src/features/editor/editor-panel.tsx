'use client'

import { useState, useCallback, useEffect, useRef } from 'react'
import { useScopedEditorStore, useEditorStore as useGlobalEditorStore, canvasBuffer, disposeMonacoModels, monacoModelPath, type EditorBuffer } from '@/shared/stores/editor-store'
import { ExtensionCanvasPanel } from '@/features/extensions/canvas-panel'
import { canvasKey, isCanvasKey, isCanvasView, PENDING_CANVAS_KEY, type CanvasView } from '@/features/extensions/canvas-logic'
import { useFileTree, loadFileTree } from '@/features/explorer/use-file-tree'
import { FileTree, setPathExpanded, isPathExpanded, collectVisiblePaths, type FileContextInfo } from '@/features/explorer/file-tree'
import { FileContextMenu, type ContextMenuAction } from '@/features/explorer/file-context-menu'
import { DownloadFolderDialog } from '@/features/explorer/download-folder-dialog'
import { CodeEditor } from './code-editor'
import { MarkdownPreview } from './markdown-preview'
import { HtmlPreview } from './html-preview'
import { FACE_PATH } from './face-bridge'
import { useFaceOn, consumeFaceFocus } from './face-store'
import { DiffViewer } from './diff-viewer'
import { TabBar } from './tab-bar'
import { FilePreview, canPreview, isBundleName, isHeavyPreview, loadExtensions, useRegistryVersion } from './previews/FilePreview'
import { getExtensionHost } from './previews/extension-host-logic'
import { isContentChange, tabRefresh, versionedUrl } from './file-refresh'
import { ImmersivePane, ImmersiveScope, armImmersiveFullscreen, useImmersive } from './immersive'
import { useFileUpload } from './use-file-upload'
import { createPortal } from 'react-dom'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { activeWindow, HostWindow } from '@/shared/host-window'
import { toggleCanvasWindow } from '@/features/workspace/canvas-window'
import { IS_MAC } from '@/features/terminal/terminal-clipboard'
import { currentPlatform } from './previews/registry'
import { rememberPaneSizes, WindowPane, WindowPaneGroup, WindowPaneHandle } from './window-panes'
import { api } from '@/shared/api-client'
import { wsClient } from '@/shared/ws-client'
import { onWsReconnect } from '@/shared/ws-reconnect'
import { useProjectStore } from '@/shared/stores/project-store'
import { getLanguageFromPath, cn, confirmAction, formatFileSize } from '@/shared/utils'
import { homeDir, resolvePathRef, setPathOpener } from '@/shared/path-link'
import {
  Code2,
  X,
  PanelLeftClose,
  PanelLeftOpen,
  Maximize2,
  Minimize2, MonitorDown, MonitorUp } from 'lucide-react'
import { useI18n } from '@/shared/i18n'

/** Locate a node in the file tree by its workspace-relative path and report
 *  whether it's a directory. Used by the context-menu "create" actions when
 *  the user right-clicks the empty area: we need to inspect the currently-
 *  selected entry to resolve where to anchor the new file/folder. */
function isPathDir(tree: import('@turmind/halo-core').FileTreeNode | null, relPath: string): boolean {
  if (!tree || !relPath) return true
  const parts = relPath.split('/').filter(Boolean)
  let cur: import('@turmind/halo-core').FileTreeNode | undefined = tree
  for (const part of parts) {
    cur = cur?.children?.find((c) => c.name === part)
    if (!cur) return false
  }
  return cur.type === 'directory'
}

function formatDate(ms: number, bcp: string): string {
  return new Date(ms).toLocaleString(bcp, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  })
}

/**
 * Extensions that should NOT open in the Monaco text editor. Union of:
 *   - All registered preview plugins (auto: add a plugin → editor routes to it)
 *   - Other non-text binaries with no preview (archives, fonts, compiled bin).
 *     These fall through to the "unsupported" preview view with Download/Open-as-text.
 */
const NON_TEXT_FALLBACKS = new Set<string>([
  // Images without preview (rare — most handled by media plugin)
  'tiff', 'tif',
  // Archives
  'zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar',
  // Fonts
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  // Compiled/Binary
  'exe', 'dll', 'so', 'dylib', 'o', 'a', 'class', 'pyc', 'wasm',
])
/** Live read of the registry (not a module-level snapshot) so plugins that
 *  register after this module loaded still route to preview. A one-shot
 *  decision (click / tab restore / open-to-side). A preview verdict needs no
 *  extension list: extensions only add viewers ahead of text (`resolve()`
 *  keeps text last), and FilePreview re-picks the viewer when the list lands.
 *  A text verdict waits for the initial list (capped — see loadExtensions):
 *  an extension may claim an extension-only type (`.glb`) or a text suffix
 *  (`.json`), and a wrong text verdict opens — and, on restore, persists —
 *  the file as text. */
async function isBinaryExtension(ext: string): Promise<boolean> {
  if (NON_TEXT_FALLBACKS.has(ext) || canPreview(ext)) return true
  await loadExtensions()
  return canPreview(ext)
}

/** Preview-buffer urls. A bundle is a DIRECTORY: nothing to download or view
 *  (its extension reads inside it via `fs` frames), so both stay empty. */
function previewMeta(path: string, projectId: string, bundle: boolean): { downloadUrl: string; viewUrl: string; bundle?: boolean } {
  if (bundle) return { downloadUrl: '', viewUrl: '', bundle: true }
  return { downloadUrl: api.files.downloadUrl(path, projectId), viewUrl: api.files.viewUrl(path, projectId) }
}

function baseName(path: string): string {
  return path.split('/').pop() ?? ''
}

/** Same cap as GET /files. */
const MAX_TEXT_BYTES = 10 * 1024 * 1024

/** The read-only buffer for a file outside the workspace (chat path link,
 *  restore, Open as text), read through the absolute-path routes: text via
 *  `/fs/raw`, previews from `/files/download`'s absolute branch. Sandbox-hidden
 *  paths 404 server-side like a missing file. `asText` = Open as text on a
 *  binary. 'missing' / 'tooLarge' = no tab. */
async function externalBuffer(abs: string, projectId: string, stat: { size: number; modifiedAt: number }, asText = false): Promise<EditorBuffer | 'missing' | 'tooLarge'> {
  const base = { path: abs, size: stat.size, mtime: stat.modifiedAt, readOnly: true }
  if (!asText && await isBinaryExtension(abs.split('.').pop()?.toLowerCase() ?? '')) {
    return { ...base, content: '', originalContent: '', language: '', preview: previewMeta(abs, projectId, false) }
  }
  if (stat.size > MAX_TEXT_BYTES) return 'tooLarge'
  try {
    const content = await api.fs.readText(abs)
    return { ...base, content, originalContent: content, language: getLanguageFromPath(abs) }
  } catch { return 'missing' }
}

interface EditorPanelProps {
  projectId: string | null
  mode?: 'full' | 'tree-only' | 'editor-only'
  /** Show the maximize button in the header. Defaults true. Skills pass false
   *  since it's a nested editor where fullscreen makes no sense. */
  showMaximize?: boolean
  /** Main canvas only: the element in the second window it is drawn in, null
   *  while docked. Omitted = this panel can't be moved. */
  host?: HTMLElement | null
}

export function EditorPanel({ projectId, mode = 'full', showMaximize = true, host }: EditorPanelProps) {
  const { t, bcp } = useI18n()
  const useEditorStore = useScopedEditorStore()
  const tabs = useEditorStore((s) => s.tabs)
  const activeTab = useEditorStore((s) => s.groups[s.activeGroupIdx]?.activeTab ?? null)
  const buffers = useEditorStore((s) => s.buffers)
  const groups = useEditorStore((s) => s.groups)
  const activeGroupIdx = useEditorStore((s) => s.activeGroupIdx)
  const pinnedTab = useEditorStore((s) => s.pinnedTab)
  const maximized = useEditorStore((s) => s.maximized)
  // Immersive maximize (immersive.ts): the focused pane's save-less extension
  // viewer covers the viewport; this panel's chrome is class-hidden under it.
  // Gated on showMaximize — nested editors never offer maximize.
  const immersive = useImmersive() && showMaximize && maximized
  const hostWin = host?.ownerDocument.defaultView ?? null
  const PaneGroup = hostWin ? WindowPaneGroup : PanelGroup
  const Pane = hostWin ? WindowPane : Panel
  const splitEnabled = mode === 'editor-only'
  const [showSidebar, setShowSidebar] = useState(true)
  // Per-pane Diff + Edit/Preview state — keyed by group.id so each pane has
  // its own toggle. Without this, splitting a markdown file forces both
  // panes into the same render mode (one preview + one edit isn't possible).
  const [diffByGroup, setDiffByGroup] = useState<Record<string, { original: string; modified: string; path: string } | null>>({})
  const [renderModeByGroup, setRenderModeByGroup] = useState<Record<string, boolean>>({})
  function getRenderMode(groupId: string): boolean {
    // Default to rendered (true) — same as the previous panel-wide default.
    return renderModeByGroup[groupId] ?? true
  }
  const [ctxMenu, setCtxMenu] = useState<FileContextInfo | null>(null)
  /** Folder ('' = workspace root) or multi-selection whose Download confirm is open. */
  const [downloadFolder, setDownloadFolder] = useState<string[] | null>(null)
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [lastAnchor, setLastAnchor] = useState<string | null>(null)
  // VSCode-style inline create/rename. When set, FileTree renders an input
  // row at the right place; Enter commits via the api, Escape / empty / blur
  // cancels with no side effect (matches "didn't type anything → cancelled"
  // behavior in code-server).
  const [pendingEdit, setPendingEdit] = useState<{
    mode: 'create-file' | 'create-folder' | 'rename'
    parentDir: string
    /** Only set for rename — the original node path being edited. */
    originalPath?: string
    originalName?: string
  } | null>(null)
  const { upload: handleDropFiles, uploadBar } = useFileUpload(projectId)
  // Scroll container around this instance's <FileTree> — scopes the keyboard
  // handler (multiple EditorPanels can be mounted — main Explorer, Skills,
  // Agents — a global DOM marker can't tell them apart) and is the query
  // root for scroll-into-view.
  const treeContainerRef = useRef<HTMLDivElement>(null)

  // Only the panel that renders the tree loads it (C1): the main Explorer's
  // editor-only panel shares the default store with the tree-only one beside
  // it, and both fetching meant two root listings per mount and per reconnect.
  // Skills / Agents mount `full` panels on their own scoped store — they still own theirs.
  const { tree, loading } = useFileTree(mode === 'editor-only' ? null : projectId)
  const [tabsRestored, setTabsRestored] = useState(false)
  const prevProjectRef = useRef<string | null>(null)

  // MRU cache of mounted preview tabs. Plugins flagged `heavy` (e.g. pptx) skip the
  // cache — they parse/render on the main thread and only the active one mounts.
  const PREVIEW_CACHE_SIZE = 5
  // `isHeavyPath` reads the live registry; `registryVersion` is the signal
  // that its answer may have changed, so the MRU effect re-runs on it.
  const registryVersion = useRegistryVersion()
  const isHeavyPath = useCallback((path: string) => {
    const ext = path.split('.').pop()?.toLowerCase() ?? ''
    return isHeavyPreview(ext, !!useEditorStore.getState().buffers[path]?.preview?.bundle)
  }, [useEditorStore])
  const [mountedPreviews, setMountedPreviews] = useState<string[]>([])
  // Panel-level MRU cache: mount every pane's currently-active preview, not
  // just the focused pane's. Without this a PDF in the right pane would
  // unmount the moment the left pane gained focus (cache is keyed off the
  // panel as a whole, not per-pane).
  useEffect(() => {
    const activeRequired: string[] = []
    for (const g of groups) {
      const path = g.activeTab
      if (!path) continue
      const buf = buffers[path]
      if (!buf?.preview) continue
      if (path === pinnedTab) continue   // the pinned face has its own always-mounted slot
      if (isHeavyPath(path)) continue   // heavy previews render only when actively shown
      activeRequired.push(path)
    }
    if (activeRequired.length === 0) return
    setMountedPreviews((prev) => {
      // Promote each active-in-some-pane preview to the front of the MRU.
      // Use reverse iteration so the active pane's preview lands at index 0.
      let next = prev.slice()
      for (let i = activeRequired.length - 1; i >= 0; i--) {
        const p = activeRequired[i]
        next = [p, ...next.filter((q) => q !== p)]
      }
      // A modified preview is an extension tab whose unsaved edits live only
      // inside its iframe — evicting it would drop them, so it stays pinned.
      next = [...next.slice(0, PREVIEW_CACHE_SIZE), ...next.slice(PREVIEW_CACHE_SIZE).filter((p) => buffers[p]?.modified)]
      // Reference equality short-circuit so we don't trigger an extra render
      // when nothing actually moved.
      if (prev.length === next.length && prev.every((p, i) => p === next[i])) return prev
      return next
    })
  }, [groups, buffers, isHeavyPath, registryVersion, pinnedTab])

  // Drop entries when no pane references the path anymore. Use ALL panes
  // (not the active one) so a preview kept open in the right pane while the
  // user works in the left doesn't get evicted.
  useEffect(() => {
    setMountedPreviews((prev) => {
      const open = new Set<string>()
      for (const g of groups) for (const p of g.tabs) open.add(p)
      const next = prev.filter((p) => open.has(p))
      return next.length === prev.length ? prev : next
    })
  }, [groups])

  // Keep the store's model-path prefix in sync so buffer-drop points can
  // dispose the Monaco model built from the same `${projectId}/${path}` URI.
  useEffect(() => {
    useEditorStore.getState().setModelPathPrefix(projectId ?? null)
  }, [projectId, useEditorStore])

  // The editor owns restore; its tree-only sibling shares the store but must
  // not race a second async restore against a newly opened Canvas tab.
  useEffect(() => {
    if (!projectId || mode === 'tree-only') return
    if (useEditorStore.getState().restoredProjectId === projectId) {
      prevProjectRef.current = projectId
      setTabsRestored(true)
      return
    }
    const restored = () => {
      useEditorStore.setState({ restoredProjectId: projectId })
      setTabsRestored(true)
    }

    // On project switch, clear editor state first
    prevProjectRef.current ??= useEditorStore.getState().restoredProjectId
    if (prevProjectRef.current && prevProjectRef.current !== projectId) {
      // Models were created under the old project's prefix — release them
      // before the wholesale buffer reset below orphans them.
      disposeMonacoModels(prevProjectRef.current, Object.keys(useEditorStore.getState().buffers))
      useEditorStore.setState((s) => {
        const id = s.groups[0]?.id ?? 'g0'
        return {
          buffers: {},
          groups: [{ id, tabs: [], activeTab: null }],
          activeGroupIdx: 0,
          tabs: [],
          activeTab: null,
          modifiedPaths: new Set(),
          pinnedTab: null,
        }
      })
      setTabsRestored(false)
    }
    prevProjectRef.current = projectId

    const key = `halo_tabs:${projectId}`
    const saved = localStorage.getItem(key)
    if (!saved) {
      restored()
      return
    }

    let cancelled = false
    async function restore() {
      try {
        const parsed = JSON.parse(saved!) as {
          // New shape (multi-pane): { groups: [{ tabs: [{path, ...}], activeTab }], activeGroupIdx }
          groups?: Array<{ tabs: Array<{ path: string; kind?: 'extension'; extensionView?: CanvasView; isPreview?: boolean; bundle?: boolean; readOnly?: boolean; language?: string }>; activeTab: string | null }>
          activeGroupIdx?: number
          // Legacy shape: { tabs: [{path, ...}], activeTab }
          tabs?: Array<{ path: string; isPreview?: boolean; language?: string }>
          activeTab?: string | null
        }
        // Normalize to the multi-pane shape so the rest of the function only
        // deals with one path. Old single-pane state becomes a 1-group restore.
        const groupsToRestore: Array<{ tabs: Array<{ path: string; kind?: 'extension'; extensionView?: CanvasView; isPreview?: boolean; bundle?: boolean; readOnly?: boolean; language?: string }>; activeTab: string | null }> =
          parsed.groups ?? (parsed.tabs ? [{ tabs: parsed.tabs, activeTab: parsed.activeTab ?? null }] : [])
        const restoredActiveGroupIdx = parsed.activeGroupIdx ?? 0
        if (groupsToRestore.length === 0) { restored(); return }

        // Collect every distinct path across groups and fetch each buffer
        // exactly once — same file in two panes shares a single buffer.
        const allPaths = Array.from(new Set(groupsToRestore.flatMap((g) => g.tabs.map((t) => t.path))))
        const langByPath = new Map<string, string | undefined>()
        const bundlePaths = new Set<string>()
        const readOnlyPaths = new Set<string>()
        const canvasTabs = new Map<string, CanvasView | undefined>()
        for (const g of groupsToRestore) for (const t of g.tabs) {
          if (t.kind === 'extension' || isCanvasKey(t.path)) canvasTabs.set(t.path, t.extensionView)
          if (!langByPath.has(t.path)) langByPath.set(t.path, t.language)
          if (t.bundle) bundlePaths.add(t.path)
          if (t.readOnly) readOnlyPaths.add(t.path)
        }

        const fetched = await Promise.all(
          allPaths.map(async (path) => {
            if (canvasTabs.has(path)) {
              const view = canvasTabs.get(path)
              return isCanvasView(view, projectId!) && canvasKey(view) === path ? canvasBuffer(view) : null
            }
            // Outside the workspace: reopen the way the path link opened it.
            if (readOnlyPaths.has(path)) {
              try {
                const stat = await api.fs.stat(path)
                if (stat.isDirectory) return null
                const buf = await externalBuffer(path, projectId!, stat)
                return typeof buf === 'string' ? null : buf
              } catch { return null }
            }
            const ext = path.split('.').pop()?.toLowerCase() ?? ''
            // A bundle tab is a directory: reopen it only while a bundle
            // extension that runs here still claims it, else drop the tab (the
            // directory is a plain folder again — never read it as text).
            let bundle = false
            if (bundlePaths.has(path)) {
              await loadExtensions()
              if (!isBundleName(baseName(path))) return null
              bundle = true
            }
            const isPreview = bundle || await isBinaryExtension(ext)
            if (isPreview) {
              try {
                const stat = await api.files.stat(path, projectId!)
                return {
                  path,
                  content: '',
                  originalContent: '',
                  language: '',
                  size: stat.size,
                  mtime: stat.modifiedAt,
                  createdAt: stat.createdAt,
                  preview: previewMeta(path, projectId!, bundle),
                }
              } catch { return null }
            }
            try {
              const data = await api.files.read(path, projectId!)
              return {
                path,
                content: data.content,
                originalContent: data.content,
                language: langByPath.get(path) || getLanguageFromPath(path),
                mtime: data.modifiedAt,
                size: data.size,
                createdAt: data.createdAt,
              }
            } catch { return null }
          }),
        )
        if (cancelled) return

        // Build buffers map.
        const buffers: Record<string, import('@/shared/stores/editor-store').EditorBuffer> = {}
        for (const buf of fetched) if (buf) buffers[buf.path] = buf

        // Build groups, dropping references to files that failed to fetch.
        const restoredGroups = groupsToRestore.map((g, _i) => {
          const tabs = g.tabs.map((t) => t.path).filter((p) => buffers[p])
          const activeTab = g.activeTab && tabs.includes(g.activeTab) ? g.activeTab : (tabs[0] ?? null)
          return { id: `g_restored_${_i}_${Date.now().toString(36)}`, tabs, activeTab }
        }).filter((g) => g.tabs.length > 0)

        if (restoredGroups.length === 0) {
          // Every file was deleted — fall through to a clean single empty pane.
          useEditorStore.setState((s) => ({
            buffers: {},
            groups: [{ id: s.groups[0]?.id ?? 'g0', tabs: [], activeTab: null }],
            activeGroupIdx: 0,
            tabs: [],
            activeTab: null,
          }))
        } else {
          const activeGroupIdx = Math.max(0, Math.min(restoredActiveGroupIdx, restoredGroups.length - 1))
          const activeGroup = restoredGroups[activeGroupIdx]
          const derivedTabs = activeGroup.tabs.map((p) => buffers[p]).filter((b): b is NonNullable<typeof b> => !!b)
          useEditorStore.setState({
            buffers,
            groups: restoredGroups,
            activeGroupIdx,
            tabs: derivedTabs,
            activeTab: activeGroup.activeTab && buffers[activeGroup.activeTab]?.kind === 'extension' ? null : activeGroup.activeTab,
          })
        }
      } catch { /* stale tab state → start clean */ }
      if (!cancelled) restored()
    }

    restore()
    return () => { cancelled = true }
  }, [projectId, mode])

  // Persist groups (multi-pane tab layout) to localStorage. Older saves
  // used `{ tabs, activeTab }`; restore() understands both shapes.
  // The pinned face tab is left out: the face toggle (face-store) restores it.
  // Read-only tabs (outside the workspace) carry `readOnly`: restore reopens
  // them through the absolute-path routes (externalBuffer), not /files.
  useEffect(() => {
    if (!projectId || !tabsRestored) return
    const persistedGroups = groups.map((g) => ({
      tabs: g.tabs.filter((p) => p !== pinnedTab).map((p) => {
        const buf = buffers[p]
        if (buf?.kind === 'extension') return { path: p, kind: 'extension', extensionView: buf.extensionView }
        return { path: p, isPreview: !!buf?.preview, ...(buf?.preview?.bundle ? { bundle: true } : {}), ...(buf?.readOnly ? { readOnly: true } : {}), language: buf?.language }
      }),
      activeTab: g.activeTab === pinnedTab ? null : g.activeTab,
    }))
    localStorage.setItem(`halo_tabs:${projectId}`, JSON.stringify({ groups: persistedGroups, activeGroupIdx }))
  }, [groups, activeGroupIdx, buffers, projectId, tabsRestored, pinnedTab])

  // Open only after restore, otherwise a slow file fetch could replace the new tab.
  const pendingCanvas = useRef<CanvasView | null>(null)
  useEffect(() => {
    if (mode === 'tree-only' || useEditorStore !== useGlobalEditorStore) return
    const receive = (event: Event) => {
      const view = (event as CustomEvent).detail
      if (!projectId || !isCanvasView(view, projectId)) return
      if (tabsRestored) useEditorStore.getState().openExtension(view)
      else pendingCanvas.current = view
    }
    window.addEventListener('halo:canvas-ready-open', receive)
    if (tabsRestored && pendingCanvas.current) {
      useEditorStore.getState().openExtension(pendingCanvas.current)
      pendingCanvas.current = null
    }
    if (tabsRestored && projectId) {
      const raw = sessionStorage.getItem(PENDING_CANVAS_KEY)
      if (raw) {
        sessionStorage.removeItem(PENDING_CANVAS_KEY)
        try {
          const pending = JSON.parse(raw)
          if (isCanvasView(pending.view, projectId)) window.dispatchEvent(new CustomEvent(pending.chat ? 'halo:extension-chat' : 'halo:extension-canvas', { detail: pending.view }))
        } catch { /* corrupt navigation metadata */ }
      }
    }
    return () => window.removeEventListener('halo:canvas-ready-open', receive)
  }, [projectId, mode, tabsRestored, useEditorStore])

  // Face toggle → the pinned face tab (main editor only; scoped Skills /
  // Agents editors never host it). Runs after the tab restore so the restore's
  // wholesale state replace can't drop it; a toggle-on (not a refresh-restore)
  // also focuses it. Presence is checked on the groups + buffer, not on
  // `pinnedTab` alone: a restore that lands late replaces the groups (and may
  // bring back an old saved layout's plain self.html text tab) under it.
  const faceOn = useFaceOn(projectId)
  useEffect(() => {
    if (mode !== 'editor-only' || !projectId || !tabsRestored) return
    const store = useEditorStore.getState()
    if (!faceOn) { store.unpinTab(); return }
    const focus = consumeFaceFocus()
    if (store.pinnedTab === FACE_PATH && store.buffers[FACE_PATH]?.preview && store.groups.some((g) => g.tabs.includes(FACE_PATH))) {
      if (focus) store.setActiveTab(FACE_PATH)
      return
    }
    let cancelled = false
    api.files.stat(FACE_PATH, projectId).then((stat) => {
      if (cancelled) return
      useEditorStore.getState().pinTab({
        path: FACE_PATH, content: '', originalContent: '', language: '',
        size: stat.size, mtime: stat.modifiedAt, createdAt: stat.createdAt,
        preview: previewMeta(FACE_PATH, projectId, false),
      }, focus)
    }).catch((err) => console.warn('[EditorPanel] Face page missing:', err))
    return () => { cancelled = true }
  }, [faceOn, projectId, tabsRestored, mode, useEditorStore])

  const activeFile = tabs.find((t) => t.path === activeTab)

  // Bring one open tab up to date with disk: stat, then refetch (text) or
  // remount (built-in preview) only if the disk mtime is newer. `event` = a
  // `file:changed` for this path; only then is an extension host told, and it
  // stats and decides for itself (it ignores its own saves and dirty state).
  const refreshTab = useCallback((path: string, event: boolean) => {
    if (!projectId) return
    const store = useEditorStore.getState()
    const host = getExtensionHost(projectId, path)
    const kind = tabRefresh(store.buffers[path], { pinned: path === store.pinnedTab, hasHost: !!host })
    if (kind === 'none') return
    if (kind === 'host') { if (event) host!.fileChanged(); return }
    api.files.stat(path, projectId).then((stat) => {
      const s = useEditorStore.getState()
      if (kind === 'preview') s.refreshPreview(path, stat.modifiedAt, stat.size)
      else s.checkAndRefresh(path, stat.modifiedAt, () => api.files.read(path, projectId))
    }).catch(() => {})
  }, [projectId, useEditorStore])

  // Auto-refresh: stat mtime when switching tabs or window regains focus, only fetch content if changed
  const refreshActiveTab = useCallback(() => {
    const current = useEditorStore.getState().activeTab
    if (current) refreshTab(current, false)
  }, [refreshTab, useEditorStore])

  useEffect(() => { if (tabsRestored) refreshActiveTab() }, [activeTab, refreshActiveTab, tabsRestored])

  // Auto-refresh open tabs when their underlying file changes on disk (agent
  // file tools, shell commands, scripts). Server emits `file:changed` with paths relative
  // to the workspace root. We translate that into this EditorPanel's own relative
  // path by subtracting the panel's `projectId` (absolute) from the absolute file
  // path, and match against the open buffers (every pane). Works for both the main Explorer (workspace
  // root == projectId) and nested EditorPanels like Skills (projectId is a subdir).
  // Tree-only skips it: it shares the store of the editor-only panel beside it,
  // which already listens — two listeners meant two stats per event.
  const workspaceRoot = useProjectStore((s) => s.activeProject?.path)
  useEffect(() => {
    if (!projectId || !workspaceRoot || mode === 'tree-only') return
    const unsub = wsClient.on('file:changed', (data) => {
      const msg = data as { path: string; action: string }
      if (!isContentChange(msg.action)) return
      const absPath = `${workspaceRoot}/${msg.path}`
      const panelPrefix = projectId.endsWith('/') ? projectId : `${projectId}/`
      if (!absPath.startsWith(panelPrefix)) return
      const relForTab = absPath.slice(panelPrefix.length)
      if (!useEditorStore.getState().buffers[relForTab]) return
      refreshTab(relForTab, true)
    })
    return unsub
  }, [projectId, workspaceRoot, mode, refreshTab, useEditorStore])

  // Skipped in tree-only: Explorer mounts it beside an editor-only panel on the
  // same store, which already refreshes — two listeners meant two stats.
  useEffect(() => {
    if (mode === 'tree-only') return
    const onFocus = () => refreshActiveTab()
    const windows = [window, ...(hostWin ? [hostWin] : [])]
    for (const w of windows) w.addEventListener('focus', onFocus)
    return () => { for (const w of windows) w.removeEventListener('focus', onFocus) }
  }, [refreshActiveTab, mode, hostWin])

  // Reconnect reconciliation — a `change` event lost while the socket was down
  // leaves an open tab stale (see shared/ws-reconnect). Active tab only: the
  // effect on [activeTab] above re-checks a background tab the moment it's
  // switched to, so refreshing every open tab here would be wasted round-trips.
  // Tree-only skips it for the same reason as the focus listener.
  useEffect(() => {
    if (mode === 'tree-only') return
    return onWsReconnect(wsClient, refreshActiveTab)
  }, [refreshActiveTab, mode])

  const handleFileSelect = useCallback(
    async (path: string, opts?: { bundle?: boolean }) => {
      if (!projectId) return
      // The pinned face tab is the one copy of its file — jump to it.
      if (path === useEditorStore.getState().pinnedTab) {
        useEditorStore.getState().setActiveTab(path)
        return
      }

      const ext = path.split('.').pop()?.toLowerCase() ?? ''
      // `bundle` = the tree says this is a bundle DIRECTORY (`foo.htrans/`).
      const bundle = !!opts?.bundle
      if (bundle || await isBinaryExtension(ext)) {
        // Known binary/media file (or bundle directory) → open as preview tab
        const { downloadUrl, viewUrl } = previewMeta(path, projectId, bundle)
        let meta: { size?: number; mtime?: number; createdAt?: number } | undefined
        try {
          const stat = await api.files.stat(path, projectId)
          meta = { size: stat.size, mtime: stat.modifiedAt, createdAt: stat.createdAt }
        } catch { /* meta is optional */ }
        useEditorStore.getState().openPreview(path, downloadUrl, viewUrl, { ...meta, bundle })
        return
      }

      const existing = useEditorStore.getState().tabs.find((t) => t.path === path)
      if (existing) {
        useEditorStore.getState().setActiveTab(path)
        return
      }

      try {
        const data = await api.files.read(path, projectId)
        const language = getLanguageFromPath(path)
        useEditorStore.getState().openFile(path, data.content, language, data.modifiedAt, { size: data.size, createdAt: data.createdAt })
      } catch (err) {
        console.error('[EditorPanel] Failed to read file:', err)
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('413') || msg.includes('too large')) {
          // VSCode-style: open a placeholder preview tab instead of an alert.
          // stat still works (only content reads are capped at 10MB).
          let meta: { size?: number; mtime?: number; createdAt?: number } | undefined
          try {
            const stat = await api.files.stat(path, projectId)
            meta = { size: stat.size, mtime: stat.modifiedAt, createdAt: stat.createdAt }
          } catch { /* meta is optional */ }
          useEditorStore.getState().openPreview(
            path,
            api.files.downloadUrl(path, projectId),
            api.files.viewUrl(path, projectId),
            { ...meta, tooLarge: true },
          )
        }
      }
    },
    [projectId],
  )

  // Close a tab in a *specific pane*. The buffer survives if the same path
  // is still open in another pane (so "split → close right" doesn't lose
  // unsaved edits in the left pane). The unsaved-confirmation only fires
  // when this is the last view of a modified file — except previews: each
  // pane runs its own extension iframe, so the edits / busy work of THIS
  // pane's iframe die with it regardless of the other pane.
  const handleCloseTabInGroup = useCallback(async (groupIdx: number, path: string) => {
    const state = useEditorStore.getState()
    const buf = state.buffers[path]
    const otherPaneHasIt = state.groups.some((g, i) => i !== groupIdx && g.tabs.includes(path))
    if (buf?.modified && (!otherPaneHasIt || buf.preview)) {
      if (!(await confirmAction(t('editor.confirmCloseDirty', { name: path.split('/').pop() ?? '' })))) return
    }
    useEditorStore.getState().closeTabIn(groupIdx, path)
  }, [t])

  // Delete / rename / move of a busy bundle tab's directory (or an ancestor):
  // confirm like a tab close, then close those tabs BEFORE the file op so the
  // unmounted extension stops writing into the old path. false = cancelled.
  const closeBusyBundleTabs = useCallback(async (paths: string[]): Promise<boolean> => {
    const busy = Object.values(useEditorStore.getState().buffers)
      .filter((b) => b.modified && b.preview?.bundle && paths.some((p) => b.path === p || b.path.startsWith(`${p}/`)))
      .map((b) => b.path)
    for (const p of busy) {
      if (!(await confirmAction(t('editor.confirmCloseDirty', { name: baseName(p) })))) return false
    }
    for (const p of busy) useEditorStore.getState().closeTab(p)
    return true
  }, [useEditorStore, t])

  const handleOpenAsText = useCallback(async (filePath: string) => {
    if (!projectId || isCanvasKey(filePath)) return
    // A file outside the workspace: the workspace-only GET /files would 403, so
    // read it like a path-link open (absolute routes) — and say why when it can't.
    if (useEditorStore.getState().buffers[filePath]?.readOnly) {
      let buf: Awaited<ReturnType<typeof externalBuffer>>
      try {
        buf = await externalBuffer(filePath, projectId, await api.fs.stat(filePath), true)
      } catch { buf = 'missing' }
      if (typeof buf === 'string') { activeWindow().alert(t(`pathLink.${buf}`)); return }
      useEditorStore.getState().closeTab(filePath)
      useEditorStore.getState().openFile(filePath, buf.content, buf.language, buf.mtime, { size: buf.size, readOnly: true })
      return
    }
    try {
      const data = await api.files.read(filePath, projectId)
      const language = getLanguageFromPath(filePath)
      // Close the preview tab and open as text
      useEditorStore.getState().closeTab(filePath)
      useEditorStore.getState().openFile(filePath, data.content, language, data.modifiedAt, { size: data.size, createdAt: data.createdAt })
    } catch (err) {
      console.error('[EditorPanel] Failed to open as text:', err)
    }
  }, [projectId, t, useEditorStore])

  const handleContentChange = useCallback((path: string, content: string) => {
    useEditorStore.getState().updateContent(path, content)
  }, [])

  const handleSave = useCallback(
    async (path?: string) => {
      const savePath = path ?? activeTab
      if (!savePath || !projectId) return
      const tab = useEditorStore.getState().tabs.find((t) => t.path === savePath)
      if (!tab || tab.kind === 'extension' || !tab.modified || tab.readOnly) return
      // A bundle tab's "modified" is its extension's busy flag — nothing to save.
      if (tab.preview?.bundle) return
      // Extension preview tabs keep their content inside the iframe; the host
      // asks the extension to serialize and PUTs the bytes itself.
      const host = getExtensionHost(projectId, savePath)
      if (host) { host.requestSave(); return }
      try {
        const res = await api.files.save(savePath, tab.content, projectId)
        useEditorStore.getState().markSaved(savePath, res.modifiedAt)
      } catch (err) {
        console.error('[EditorPanel] Failed to save file:', err)
      }
    },
    [projectId, activeTab],
  )

  const handleViewDiff = useCallback(
    (groupId: string, path: string) => {
      const buf = useEditorStore.getState().buffers[path]
      if (!buf || buf.kind === 'extension') return
      setDiffByGroup((prev) => ({ ...prev, [groupId]: { original: buf.originalContent, modified: buf.content, path } }))
    },
    [],
  )
  const handleCloseDiff = useCallback((groupId: string) => {
    setDiffByGroup((prev) => ({ ...prev, [groupId]: null }))
  }, [])

  const handleMoveFile = useCallback(
    async (oldPath: string, newDir: string) => {
      if (!projectId) return
      const fileName = oldPath.split('/').pop() ?? ''
      const newPath = newDir ? `${newDir}/${fileName}` : fileName
      if (oldPath === newPath) return
      if (!(await closeBusyBundleTabs([oldPath]))) return
      try {
        await api.files.rename(oldPath, newPath, projectId)
        // Update tab path if the moved file was open
        const store = useEditorStore.getState()
        const openTab = store.tabs.find((t) => t.path === oldPath)
        if (openTab) {
          store.closeTab(oldPath)
        }
        loadFileTree(projectId, useEditorStore)
      } catch (err) {
        console.error('[EditorPanel] Move failed:', err)
        window.alert(err instanceof Error ? err.message : t('explorer.moveFailed'))
      }
    },
    [projectId, closeBusyBundleTabs, t],
  )

  const handleSelectionChange = useCallback((paths: Set<string>, anchor: string) => {
    setSelectedPaths(paths)
    if (anchor) setLastAnchor(anchor)
  }, [])

  const handleContextMenu = useCallback((info: FileContextInfo) => {
    setCtxMenu(info)
  }, [])

  const handleContextAction = useCallback(
    async (action: ContextMenuAction) => {
      if (!projectId) return

      // Resolve the parent dir for new-file / new-folder / open-terminal.
      // Mirrors VSCode's openExplorerAndCreate logic:
      //   1. Right-click on a folder        → that folder.
      //   2. Right-click on a file          → its parent dir.
      //   3. Right-click empty (root) area  → first selected entry's
      //      effective parent (folder itself, or file's parent dir);
      //      fall back to workspace root if nothing is selected.
      const isRootClick = action.path === '' && action.isDir
      const target: { path: string; isDir: boolean } = (() => {
        if (!isRootClick) return { path: action.path, isDir: action.isDir }
        if (selectedPaths.size === 0) return { path: '', isDir: true }
        const first = selectedPaths.values().next().value as string
        return { path: first, isDir: isPathDir(tree, first) }
      })()
      const parentDir = target.isDir
        ? target.path
        : (target.path.includes('/') ? target.path.substring(0, target.path.lastIndexOf('/')) : '')

      if (action.type === 'new-file' || action.type === 'new-folder') {
        // Auto-expand the parent so the inline input is visible. Empty parent
        // dir = workspace root, which is always "expanded".
        if (parentDir) setPathExpanded(parentDir, true)
        setPendingEdit({
          mode: action.type === 'new-file' ? 'create-file' : 'create-folder',
          parentDir,
        })
        return
      }

      if (action.type === 'open-to-side') {
        // Load the file (read or stat-for-preview), open it in the right
        // pane, splitting the editor if it's still a single-pane layout.
        // Mirrors VSCode "Open to the Side": if a right pane already exists,
        // we just open the file there; otherwise splitToRight first.
        const bundle = action.isDir && isBundleName(baseName(action.path))
        if (action.isDir && !bundle) return
        try {
          const ext = action.path.split('.').pop()?.toLowerCase() ?? ''
          const isPreview = bundle || await isBinaryExtension(ext)
          const state = useEditorStore.getState()
          const onlyOnePane = state.groups.length === 1
          if (onlyOnePane) state.splitToRight(state.groups[0].activeTab ?? action.path)
          // Re-read state — splitToRight may have created group 1.
          const after = useEditorStore.getState()
          const targetGroup = after.groups.length > 1 ? 1 : 0
          if (isPreview) {
            const stat = await api.files.stat(action.path, projectId)
            useEditorStore.getState().openFileInGroup(targetGroup, action.path, '', '', stat.modifiedAt, { size: stat.size, createdAt: stat.createdAt })
            // Patch the buffer with preview metadata since openFileInGroup
            // assumes a text buffer. Use openPreview semantics by setting it
            // directly on the buffer.
            useEditorStore.setState((s) => ({
              buffers: { ...s.buffers, [action.path]: {
                ...s.buffers[action.path],
                preview: previewMeta(action.path, projectId, bundle),
              } },
            }))
          } else {
            const data = await api.files.read(action.path, projectId)
            const language = getLanguageFromPath(action.path)
            useEditorStore.getState().openFileInGroup(targetGroup, action.path, data.content, language, data.modifiedAt, { size: data.size, createdAt: data.createdAt })
          }
        } catch (err) {
          console.error('[EditorPanel] Open to the side failed:', err)
          window.alert(err instanceof Error ? err.message : t('editor.openToSideFailed'))
        }
        return
      }

      if (action.type === 'open-terminal') {
        // Spawn a terminal at <projectRoot>/<dir>. If the user right-clicked
        // a file, open in its parent dir; if a folder, open in that folder.
        // Use the global singleton (the bottom panel + TerminalPanel both
        // bind there); the scoped store would route the request to a side
        // panel like Skills editor, which has no terminal of its own.
        if (!workspaceRoot) return
        const cwd = parentDir ? `${workspaceRoot}/${parentDir}` : workspaceRoot
        useGlobalEditorStore.getState().requestTerminalSpawn(cwd)
        useGlobalEditorStore.getState().setBottomTab('terminal')
        return
      }

      if (action.type === 'open-as-workspace') {
        // Switch the active workspace to the right-clicked folder. Delegate to
        // workspace-layout's openFolderPath (validate → persist → reload) via a
        // CustomEvent so the switch logic lives in one place. Needs the absolute
        // path: action.path is workspace-relative.
        if (!action.isDir || !workspaceRoot) return
        const absPath = action.path ? `${workspaceRoot}/${action.path}` : workspaceRoot
        window.dispatchEvent(new CustomEvent('halo:open-workspace', { detail: { path: absPath } }))
        return
      }

      if (action.type === 'reveal-in-file-manager') {
        // Desktop-shell only: open the OS file manager at the target. action.path
        // is workspace-relative; the native shell needs an absolute path, so join
        // it onto the absolute workspace root (same as open-as-workspace above).
        // The menu item only renders when window.haloReveal exists, but guard here
        // too since the browser build has no bridge.
        if (!workspaceRoot) return
        const reveal = (window as unknown as { haloReveal?: { reveal: (p: string, isDir: boolean) => void } }).haloReveal
        if (!reveal) return
        const absPath = action.path ? `${workspaceRoot}/${action.path}` : workspaceRoot
        reveal.reveal(absPath, action.isDir)
        return
      }

      if (action.type === 'open-with-default-app') {
        // Desktop-shell only, files only: hand the file to the OS default app
        // for its type, like a double-click in the file manager. Same absolute
        // join as reveal above. open() resolves to '' or the OS error (e.g.
        // macOS with no app for the type) — shown, since nothing else opens.
        if (!workspaceRoot || action.isDir) return
        const bridge = (window as unknown as { haloReveal?: { open?: (p: string) => Promise<string> } }).haloReveal
        if (!bridge?.open) return
        const err = await bridge.open(`${workspaceRoot}/${action.path}`)
        if (err) window.alert(err)
        return
      }

      if (action.type === 'download') {
        // A folder (incl. the workspace root) or a multi-selection (same rule
        // as bulk delete below) goes through the estimate + confirm dialog,
        // which then starts the zip download itself.
        if (selectedPaths.size > 1 && selectedPaths.has(action.path)) {
          setDownloadFolder(Array.from(selectedPaths))
          return
        }
        if (action.isDir) {
          setDownloadFolder([action.path])
          return
        }
        const url = api.files.downloadUrl(action.path, projectId)
        const a = document.createElement('a')
        a.href = url
        a.download = action.path.split('/').pop() ?? 'file'
        document.body.appendChild(a)
        a.click()
        a.remove()
        return
      }

      if (action.type === 'rename') {
        const originalName = action.path.split('/').pop() ?? ''
        const renameParent = action.path.includes('/') ? action.path.substring(0, action.path.lastIndexOf('/')) : ''
        setPendingEdit({
          mode: 'rename',
          parentDir: renameParent,
          originalPath: action.path,
          originalName,
        })
        return
      }

      if (action.type === 'delete') {
        // Bulk delete if multiple items selected
        const pathsToDelete = selectedPaths.size > 1 && selectedPaths.has(action.path)
          ? Array.from(selectedPaths)
          : [action.path]

        if (pathsToDelete.length > 1) {
          if (!(await confirmAction(t('explorer.confirmDeleteItems', { n: pathsToDelete.length })))) return
        } else {
          const name = action.path.split('/').pop() ?? ''
          if (!(await confirmAction(t(action.isDir ? 'explorer.confirmDeleteFolder' : 'explorer.confirmDeleteFile', { name })))) return
        }
        if (!(await closeBusyBundleTabs(pathsToDelete))) return

        try {
          for (const p of pathsToDelete) {
            await api.files.remove(p, projectId)
            useEditorStore.getState().closeTab(p)
          }
          setSelectedPaths(new Set())
          loadFileTree(projectId, useEditorStore)
        } catch (err) {
          console.error('[EditorPanel] Delete failed:', err)
          window.alert(err instanceof Error ? err.message : t('explorer.deleteFailed'))
          loadFileTree(projectId, useEditorStore)
        }
      }
    },
    [projectId, selectedPaths, closeBusyBundleTabs, t],
  )

  const cancelPendingEdit = useCallback(() => {
    setPendingEdit(null)
  }, [])

  const commitPendingEdit = useCallback(
    async (typedName: string) => {
      if (!projectId || !pendingEdit) return
      const trimmed = typedName.trim()
      // Empty input → cancel (matches code-server behavior).
      if (trimmed === '') {
        setPendingEdit(null)
        return
      }
      const { mode, parentDir, originalPath, originalName } = pendingEdit

      if (mode === 'rename') {
        if (!originalPath) { setPendingEdit(null); return }
        if (trimmed === originalName) { setPendingEdit(null); return }
        const newPath = parentDir ? `${parentDir}/${trimmed}` : trimmed
        if (!(await closeBusyBundleTabs([originalPath]))) { setPendingEdit(null); return }
        try {
          await api.files.rename(originalPath, newPath, projectId)
          useEditorStore.getState().closeTab(originalPath)
          loadFileTree(projectId, useEditorStore)
        } catch (err) {
          console.error('[EditorPanel] Rename failed:', err)
          window.alert(err instanceof Error ? err.message : t('explorer.renameFailed'))
        }
        setPendingEdit(null)
        return
      }

      const fullPath = parentDir ? `${parentDir}/${trimmed}` : trimmed
      // "New File" named after a bundle suffix (`Standup.htrans`) makes the
      // bundle DIRECTORY and opens it in its extension.
      const bundle = mode === 'create-file' && isBundleName(trimmed)
      try {
        if (mode === 'create-file' && !bundle) {
          await api.files.create(fullPath, projectId)
        } else {
          await api.files.mkdir(fullPath, projectId)
        }
        loadFileTree(projectId, useEditorStore)
        if (bundle) void handleFileSelect(fullPath, { bundle: true })
      } catch (err) {
        console.error('[EditorPanel] Create failed:', err)
        window.alert(err instanceof Error ? err.message : t('explorer.createFailed'))
      }
      setPendingEdit(null)
    },
    [projectId, pendingEdit, useEditorStore, handleFileSelect, closeBusyBundleTabs, t],
  )

  // Chat path links (shared/path-link). The main Explorer's tree panel is the
  // opener: it owns the tree a folder is located in, and its store is the
  // canvas. Existence is one /fs/stat per click — it also tells file from dir.
  useEffect(() => {
    if (mode !== 'tree-only' || !projectId || !workspaceRoot) return
    const showCanvas = (sidebar: boolean) => {
      useGlobalEditorStore.getState().setBottomMaximized(false)
      window.dispatchEvent(new CustomEvent('halo:navigate', { detail: { tab: 'explorer', force: true, sidebar } }))
    }
    // Expand down to `rel`, select it, scroll it in. Rows mount as each
    // ancestor's lazy listing lands, so the scroll waits (bounded) for its row.
    const locate = (rel: string) => {
      const parts = rel.split('/')
      for (let i = 1; i <= parts.length; i++) setPathExpanded(parts.slice(0, i).join('/'), true)
      handleSelectionChange(new Set([rel]), rel)
      let tries = 0
      const tick = () => {
        const row = treeContainerRef.current?.querySelector<HTMLElement>(`button[data-path="${CSS.escape(rel)}"]`)
        if (row) row.scrollIntoView({ block: 'nearest' })
        else if (++tries < 50) setTimeout(tick, 100)
      }
      tick()
    }
    return setPathOpener(async (ref) => {
      const target = resolvePathRef(ref.path, workspaceRoot, ref.path.startsWith('~') ? await homeDir() : null)
      if (!target) return 'missing'
      let stat: Awaited<ReturnType<typeof api.fs.stat>>
      try {
        stat = await api.fs.stat(target.kind === 'workspace' ? target.abs : target.path)
      } catch { return 'missing' }
      const store = useEditorStore.getState()

      if (target.kind === 'workspace') {
        const rel = target.path
        if (stat.isDirectory && !(rel && isBundleName(baseName(rel)))) {
          showCanvas(true)
          if (rel) locate(rel)
          return 'ok'
        }
        await handleFileSelect(rel, stat.isDirectory ? { bundle: true } : undefined)
        const buf = useEditorStore.getState().buffers[rel]
        if (!buf) return 'missing'
        if (ref.line && !buf.preview) store.requestReveal(rel, ref.line, ref.column)
        showCanvas(false)
        return 'ok'
      }

      // Outside the workspace: a read-only tab keyed by the server-normalized
      // absolute path — viewed through /fs/*, never saved or live-refreshed.
      if (stat.isDirectory) return 'outside'
      const abs = stat.path
      if (!store.buffers[abs]) {
        const buf = await externalBuffer(abs, projectId, stat)
        if (typeof buf === 'string') return buf
        if (buf.preview) store.openPreview(abs, buf.preview.downloadUrl, buf.preview.viewUrl, { size: buf.size, mtime: buf.mtime, readOnly: true })
        else store.openFile(abs, buf.content, buf.language, buf.mtime, { size: buf.size, readOnly: true })
      } else store.setActiveTab(abs)
      if (ref.line && !useEditorStore.getState().buffers[abs]?.preview) store.requestReveal(abs, ref.line, ref.column)
      showCanvas(false)
      return 'ok'
    })
  }, [mode, projectId, workspaceRoot, useEditorStore, handleFileSelect, handleSelectionChange])

  // A line reveal (chat `a.md:12`) needs the source view: flip a pane showing
  // that md / html file out of rendered mode — CodeEditor only reveals visible.
  const pendingReveal = useEditorStore((s) => s.pendingReveal)
  useEffect(() => {
    if (!pendingReveal) return
    const lang = buffers[pendingReveal.path]?.language
    if (lang !== 'markdown' && lang !== 'html') return
    const ids = groups.filter((g) => g.activeTab === pendingReveal.path).map((g) => g.id)
    setRenderModeByGroup((prev) => ids.every((id) => prev[id] === false) ? prev : { ...prev, ...Object.fromEntries(ids.map((id) => [id, false])) })
  }, [pendingReveal, groups, buffers])
  const clearReveal = useCallback(() => useEditorStore.getState().clearReveal(), [useEditorStore])

  // ── File-tree keyboard navigation (VSCode-style) ────────────────────
  // Window-level listener gated to *this instance's* tree container via ref
  // (scoped panels like the Skills editor render their own tree and must not
  // cross-fire). We only fire when keyboard focus is inside the tree —
  // Monaco, chat input, dialogs
  // all want these keys for their own purposes. The inline-edit input stops
  // propagation on every key, so an open create/rename row never reaches
  // this handler (pendingEdit guard as belt-and-braces).
  //
  //   ArrowDown/Up        move selection through the flat visible list
  //   Shift+ArrowDown/Up  extend range selection from the anchor
  //   ArrowRight          collapsed dir: expand; expanded dir: first child
  //   ArrowLeft           expanded dir: collapse; else: jump to parent
  //   Enter               file: open (immediate); dir: toggle expand
  //   Home / End          first / last visible node
  //   F2                  rename (single selection; Enter is taken by "open")
  useEffect(() => {
    function revealNode(path: string) {
      const btn = treeContainerRef.current?.querySelector<HTMLButtonElement>(
        `button[data-path="${CSS.escape(path)}"]`,
      )
      if (!btn) return
      btn.focus({ preventScroll: true })
      btn.scrollIntoView({ block: 'nearest' })
    }

    function onKey(e: KeyboardEvent) {
      if (pendingEdit) return
      const rootEl = treeContainerRef.current
      if (!rootEl || !tree) return
      const target = e.target as HTMLElement | null
      if (!target || !rootEl.contains(target)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return

      const visible = collectVisiblePaths(tree)
      if (visible.length === 0) return

      // Current keyboard position ("focus" in VSCode terms) = the selection
      // boundary farthest from the anchor. Reproduces the anchor/focus pair
      // for ranges built by shift-click / shift+arrow without tracking a
      // separate focus state.
      const selIdxs = [...selectedPaths]
        .map((p) => visible.indexOf(p))
        .filter((i) => i >= 0)
      const lo = selIdxs.length ? Math.min(...selIdxs) : -1
      const hi = selIdxs.length ? Math.max(...selIdxs) : -1
      const rawAnchorIdx = lastAnchor ? visible.indexOf(lastAnchor) : -1
      const focusIdx = selIdxs.length === 0 ? -1 : rawAnchorIdx >= 0 && lo < rawAnchorIdx ? lo : hi
      const anchorIdx = rawAnchorIdx >= 0 ? rawAnchorIdx : focusIdx

      const selectSingle = (idx: number) => {
        const p = visible[idx]
        handleSelectionChange(new Set([p]), p)
        revealNode(p)
      }

      switch (e.key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          e.preventDefault()
          const delta = e.key === 'ArrowDown' ? 1 : -1
          if (e.shiftKey && anchorIdx >= 0 && focusIdx >= 0) {
            const nf = Math.max(0, Math.min(visible.length - 1, focusIdx + delta))
            const start = Math.min(anchorIdx, nf)
            const end = Math.max(anchorIdx, nf)
            handleSelectionChange(new Set(visible.slice(start, end + 1)), visible[anchorIdx])
            revealNode(visible[nf])
            return
          }
          // No selection yet: ArrowDown enters the list at the top, ArrowUp at the bottom.
          if (focusIdx < 0) {
            selectSingle(delta === 1 ? 0 : visible.length - 1)
            return
          }
          selectSingle(Math.max(0, Math.min(visible.length - 1, focusIdx + delta)))
          return
        }
        case 'ArrowRight': {
          if (e.shiftKey || focusIdx < 0) return
          e.preventDefault()
          const p = visible[focusIdx]
          if (!isPathDir(tree, p)) return
          if (!isPathExpanded(p)) {
            setPathExpanded(p, true)
            return
          }
          const next = visible[focusIdx + 1]
          if (next && next.startsWith(`${p}/`)) selectSingle(focusIdx + 1)
          return
        }
        case 'ArrowLeft': {
          if (e.shiftKey || focusIdx < 0) return
          e.preventDefault()
          const p = visible[focusIdx]
          if (isPathDir(tree, p) && isPathExpanded(p)) {
            setPathExpanded(p, false)
            return
          }
          if (!p.includes('/')) return
          const parentIdx = visible.indexOf(p.slice(0, p.lastIndexOf('/')))
          if (parentIdx >= 0) selectSingle(parentIdx)
          return
        }
        case 'Enter': {
          if (e.shiftKey || focusIdx < 0) return
          e.preventDefault()
          const p = visible[focusIdx]
          const dir = isPathDir(tree, p)
          // A bundle directory opens like a file (same as a click on its row).
          if (dir && isBundleName(baseName(p))) handleFileSelect(p, { bundle: true })
          else if (dir) setPathExpanded(p, !isPathExpanded(p))
          else handleFileSelect(p) // keyboard open is immediate — no double-click delay
          return
        }
        case 'Home':
        case 'End': {
          if (e.shiftKey) return
          e.preventDefault()
          selectSingle(e.key === 'Home' ? 0 : visible.length - 1)
          return
        }
        case 'F2': {
          if (selectedPaths.size !== 1) return
          e.preventDefault()
          const path = selectedPaths.values().next().value as string
          const originalName = path.split('/').pop() ?? ''
          const renameParent = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : ''
          setPendingEdit({ mode: 'rename', parentDir: renameParent, originalPath: path, originalName })
          return
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tree, selectedPaths, lastAnchor, pendingEdit, handleFileSelect, handleSelectionChange])

  // Tree-only mode: render just the file tree (used in Explorer sidebar)
  if (mode === 'tree-only') {
    return (
      <div className="flex h-full flex-col">
        {uploadBar}
        <div ref={treeContainerRef} tabIndex={0} className="flex-1 overflow-y-auto outline-none">
          {loading ? (
            <div className="p-3 text-xs text-[var(--muted-foreground)]">{t('common.loading')}</div>
          ) : tree ? (
            <FileTree node={tree} projectId={projectId!} onSelect={handleFileSelect} onContextMenu={handleContextMenu} onDropFiles={handleDropFiles} onMoveFile={handleMoveFile} selectedPaths={selectedPaths} onSelectionChange={handleSelectionChange} lastAnchor={lastAnchor} depth={0} pendingEdit={pendingEdit} onCommitEdit={commitPendingEdit} onCancelEdit={cancelPendingEdit} />
          ) : (
            <div className="p-3 text-xs text-[var(--muted-foreground)]">{t('explorer.noFiles')}</div>
          )}
        </div>
        {ctxMenu && (
          <FileContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            path={ctxMenu.path}
            name={ctxMenu.name}
            isDir={ctxMenu.isDir}
            selectedCount={selectedPaths.size > 1 && selectedPaths.has(ctxMenu.path) ? selectedPaths.size : undefined}
            onAction={handleContextAction}
            onClose={() => setCtxMenu(null)}
          />
        )}
        {downloadFolder !== null && projectId && (
          <DownloadFolderDialog paths={downloadFolder} projectId={projectId} onClose={() => setDownloadFolder(null)} />
        )}
      </div>
    )
  }

  const showTreeSidebar = mode === 'full' && showSidebar

  const panel = (
    <div data-ui="editor" className="flex h-full flex-col bg-[var(--background)]">
      {/* Panel header */}
      <div data-ui="bar" className={cn('flex h-10 shrink-0 items-center justify-between border-b border-[var(--border)] px-3', immersive && 'hidden')}>
        <div className="flex items-center gap-2">
          {mode === 'full' && (
            <button
              onClick={() => setShowSidebar(!showSidebar)}
              className="rounded p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              {showSidebar ? (
                <PanelLeftClose className="h-4 w-4" />
              ) : (
                <PanelLeftOpen className="h-4 w-4" />
              )}
            </button>
          )}
          <Code2 className="h-4 w-4 text-[var(--muted-foreground)]" />
          <span className="text-sm font-medium text-[var(--foreground)]">{t('nav.canvas')}</span>
          {activeFile && (activeFile.size != null || activeFile.mtime != null) && (
            <span className="text-[10px] text-[var(--muted-foreground)]">
              ({[
                activeFile.size != null ? formatFileSize(activeFile.size) : '',
                activeFile.createdAt != null ? t('editor.created', { time: formatDate(activeFile.createdAt, bcp) }) : '',
                activeFile.mtime != null ? t('editor.modified', { time: formatDate(activeFile.mtime, bcp) }) : '',
              ].filter(Boolean).join(' · ')})
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {/* Edit/Preview + Diff toggles live in each pane's TabBar so split
              panes can independently flip between rendered + raw views. The
              Maximize button stays here — it operates on the whole panel. */}
          {host !== undefined && (
            <button
              onClick={(e) => toggleCanvasWindow(e.currentTarget.ownerDocument.defaultView!)}
              title={t(host ? 'canvasWindow.return' : 'canvasWindow.open', { key: IS_MAC ? '⌘↵' : 'Ctrl+Enter' })}
              className="rounded p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              {host ? <MonitorDown className="h-4 w-4" /> : <MonitorUp className="h-4 w-4" />}
            </button>
          )}
          {/* A browser opens a window full screen only from a click in it; the
              desktop shell does it itself (or leaves the OS window controls). */}
          {hostWin && currentPlatform() === 'web' && (
            <button
              onClick={() => {
                const doc = hostWin.document
                void (doc.fullscreenElement ? doc.exitFullscreen() : doc.documentElement.requestFullscreen()).catch(() => { /* refused */ })
              }}
              title={t('mobile.fullscreen')}
              className="rounded p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          )}
          {showMaximize && !host && (
          <button
            onClick={() => {
              const s = useEditorStore.getState()
              // Entering from this click may go immersive → real fullscreen (needs the click's activation).
              if (!s.maximized) armImmersiveFullscreen()
              s.toggleMaximized()
            }}
            title={t(maximized ? 'editor.restore' : 'editor.maximize')}
            className="rounded p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            {maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
          )}
        </div>
      </div>

      {/* Content area */}
      <PaneGroup direction="horizontal" autoSaveId={showTreeSidebar ? 'halo-editor-tree' : undefined}>
        {showTreeSidebar && (
          <>
          <Panel defaultSize={20} minSize={10} maxSize={40}>
            <div data-ui="tree" className="flex h-full flex-col bg-[var(--card)]">
              {uploadBar}
              <div ref={treeContainerRef} tabIndex={0} className="flex-1 overflow-y-auto outline-none">
              {!projectId ? (
                <div className="p-3 text-xs text-[var(--muted-foreground)]">
                  {t('explorer.openFolderHint')}
                </div>
              ) : loading ? (
                <div className="p-3 text-xs text-[var(--muted-foreground)]">
                  {t('common.loading')}
                </div>
              ) : tree ? (
                <FileTree node={tree} projectId={projectId!} onSelect={handleFileSelect} onContextMenu={handleContextMenu} onDropFiles={handleDropFiles} onMoveFile={handleMoveFile} selectedPaths={selectedPaths} onSelectionChange={handleSelectionChange} lastAnchor={lastAnchor} depth={0} pendingEdit={pendingEdit} onCommitEdit={commitPendingEdit} onCancelEdit={cancelPendingEdit} />
              ) : (
                <div className="p-3 text-xs text-[var(--muted-foreground)]">
                  {t('explorer.noFiles')}
                </div>
              )}
              </div>
            </div>
          </Panel>
          <PanelResizeHandle className="w-px bg-[var(--border)] hover:w-1 hover:bg-[var(--primary)] transition-colors" />
          </>
        )}

        {/* Editor main area — 1 or 2 panes (groups). When `splitEnabled` is
            false (e.g. scoped Skills editor) we still render via this same
            structure but groups.length is always 1. */}
        <Pane defaultSize={80} minSize={40}>
          <PaneGroup direction="horizontal" autoSaveId="halo-editor-panes" onLayout={rememberPaneSizes} key={groups.length}>
            {groups.map((group, gi) => {
              const paneTabs = group.tabs
                .map((p) => buffers[p])
                .filter((b): b is NonNullable<typeof b> => !!b)
              const paneActive = group.activeTab
              const paneFile = paneTabs.find((t) => t.path === paneActive)
              const isFocused = gi === activeGroupIdx
              return (
                <Pane key={group.id} defaultSize={100 / groups.length} minSize={20}>
                  <div
                    className={cn('flex h-full flex-col overflow-hidden', isFocused && groups.length > 1 && 'ring-1 ring-inset ring-[var(--primary)]/30', immersive && !isFocused && 'hidden')}
                    onMouseDown={() => useEditorStore.getState().setActiveGroup(gi)}
                  >
                    {paneTabs.length > 0 && (() => {
                      const paneRender = getRenderMode(group.id)
                      const paneDiff = diffByGroup[group.id]
                      const showDiffBtn = !!paneFile?.modified && !paneFile.preview
                      return (
                        <div className={immersive ? 'hidden' : 'contents'}>
                        <TabBar
                          tabs={paneTabs}
                          activeTab={paneActive}
                          groupIdx={gi}
                          canSplit={splitEnabled && groups.length === 1}
                          onCloseTab={(p) => handleCloseTabInGroup(gi, p)}
                          renderMode={paneRender}
                          onToggleRenderMode={() => setRenderModeByGroup((prev) => ({ ...prev, [group.id]: !paneRender }))}
                          showDiffButton={showDiffBtn}
                          onToggleDiff={() => {
                            if (paneDiff) handleCloseDiff(group.id)
                            else if (paneFile) handleViewDiff(group.id, paneFile.path)
                          }}
                        />
                        </div>
                      )
                    })()}
                    {/* The pane's active tab while maximized: the extension host showing it
                        decides whether that is immersive (immersive.ts). */}
                    <ImmersiveScope.Provider value={showMaximize ? (isFocused ? paneActive ?? '' : '') : null}>
                    <ImmersivePane.Provider value={maximized && showMaximize && isFocused ? paneActive : null}>
                    <div className="flex-1 overflow-hidden">
                      {/* The pinned face stays mounted while its pane shows another tab —
                          hidden, not unmounted, so its audio / animation keep running and
                          <<<SHOW>>> still lands. */}
                      {pinnedTab && group.tabs.includes(pinnedTab) && buffers[pinnedTab]?.preview && (
                        <div className={cn('h-full', paneActive !== pinnedTab && 'hidden')}>
                          <HtmlPreview url={buffers[pinnedTab].preview!.viewUrl} name={baseName(pinnedTab)} face />
                        </div>
                      )}
                      {/* Stable (path-sorted) render order, NOT the MRU order: promoting a
                          tab reorders the MRU, React then moves the keyed nodes with
                          insertBefore, and moving an iframe in the DOM reloads it — a
                          running emulator / editor in it starts over. Insertions and
                          removals never move the siblings. */}
                      {[...mountedPreviews].sort()
                        .map((p) => paneTabs.find((t) => t.path === p && t.preview))
                        .filter((t): t is NonNullable<typeof t> => !!t)
                        .map((t) => (
                          <div key={t.path} className={cn('h-full', paneFile?.path !== t.path && 'hidden')}>
                            <FilePreview
                              path={t.path}
                              name={t.path.split('/').pop() ?? ''}
                              projectId={projectId ?? undefined}
                              downloadUrl={t.preview!.downloadUrl}
                              viewUrl={t.preview!.viewUrl}
                              tooLarge={t.preview!.tooLarge}
                              bundle={t.preview!.bundle}
                              size={t.size}
                              mtime={t.mtime}
                              readOnly={t.readOnly}
                              onOpenAsText={() => handleOpenAsText(t.path)}
                            />
                          </div>
                        ))}
                      {/* A path already in the MRU cache keeps that one mount even if it
                          turned heavy under the open tab (registry changed): mounting it here
                          too would double it, and moving it would drop a dirty extension
                          that FilePreview keeps alive after uninstall. It ages out of the cache. */}
                      {paneFile?.preview && paneFile.path !== pinnedTab && isHeavyPath(paneFile.path) && !mountedPreviews.includes(paneFile.path) && (
                        // Keyed by path: two heavy tabs of the same file type would otherwise
                        // reuse one FilePreview (its Dispatch key is only the extension) and keep
                        // showing the previous file — an extension host loads bytes once per mount.
                        <div key={paneFile.path} className="h-full">
                          <FilePreview
                            path={paneFile.path}
                            name={paneFile.path.split('/').pop() ?? ''}
                            projectId={projectId ?? undefined}
                            downloadUrl={paneFile.preview.downloadUrl}
                            viewUrl={paneFile.preview.viewUrl}
                            tooLarge={paneFile.preview.tooLarge}
                            bundle={paneFile.preview.bundle}
                            size={paneFile.size}
                            mtime={paneFile.mtime}
                            readOnly={paneFile.readOnly}
                            onOpenAsText={() => handleOpenAsText(paneFile.path)}
                          />
                        </div>
                      )}
                      {(() => {
                        const paneDiff = diffByGroup[group.id]
                        const paneRender = getRenderMode(group.id)
                        // Immersive CSS hides the other pane; only live Canvas apps unmount.
                        if (paneFile?.kind === 'extension') return immersive && !isFocused ? null : <ExtensionCanvasPanel key={paneFile.path} view={paneFile.extensionView} />
                        if (paneFile?.preview) return null
                        if (paneDiff) return (
                          <div className="h-full flex flex-col">
                            <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--card)] px-3 py-1.5">
                              <span className="text-xs text-[var(--muted-foreground)]">
                                {t('editor.diffOf', { path: paneDiff.path })}
                              </span>
                              <button
                                onClick={() => handleCloseDiff(group.id)}
                                className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <div className="flex-1">
                              <DiffViewer
                                original={paneDiff.original}
                                modified={paneDiff.modified}
                                path={paneDiff.path}
                              />
                            </div>
                          </div>
                        )
                        if (paneFile) {
                          // Rendered md/html previews overlay the editor rather than
                          // replace it: CodeEditor stays mounted (hidden) so switching
                          // preview → text file is a Monaco model swap on the live
                          // editor instead of a full remount — no "Loading editor..."
                          // blank-pane flash, no layout jump.
                          const mdPreview = paneRender && paneFile.language === 'markdown'
                          const htmlPreview = paneRender && paneFile.language === 'html' && !!projectId
                          return (
                            <>
                              {mdPreview && (
                                <MarkdownPreview content={paneFile.content} filePath={paneFile.path} projectId={projectId} />
                              )}
                              {htmlPreview && (
                                // Versioned by the buffer mtime so a disk change reloads the page —
                                // except the face, whose live state a reload would reset.
                                <HtmlPreview url={paneFile.path === FACE_PATH ? api.files.viewUrl(paneFile.path, projectId!) : versionedUrl(api.files.viewUrl(paneFile.path, projectId!), paneFile.mtime)} name={paneFile.path.split('/').pop() ?? ''} face={paneFile.path === FACE_PATH} />
                              )}
                              <div className={cn('h-full', (mdPreview || htmlPreview) && 'hidden')}>
                                <CodeEditor
                                  path={monacoModelPath(projectId, paneFile.path)}
                                  content={paneFile.content}
                                  language={paneFile.language}
                                  onChange={(value) => handleContentChange(paneFile.path, value)}
                                  onSave={() => handleSave(paneFile.path)}
                                  onClose={() => handleCloseTabInGroup(gi, paneFile.path)}
                                  readOnly={paneFile.readOnly}
                                  reveal={!mdPreview && !htmlPreview && pendingReveal?.path === paneFile.path ? pendingReveal : null}
                                  onRevealed={clearReveal}
                                />
                              </div>
                            </>
                          )
                        }
                        return (
                          <div className="flex h-full items-center justify-center">
                            <div className="text-center">
                              <Code2 className="mx-auto h-8 w-8 text-[var(--muted-foreground)]" />
                              <p className="mt-2 text-sm text-[var(--muted-foreground)]">
                                {t('editor.empty')}
                              </p>
                            </div>
                          </div>
                        )
                      })()}
                    </div>
                    </ImmersivePane.Provider>
                    </ImmersiveScope.Provider>
                  </div>
                </Pane>
              )
            }).flatMap((node, i, arr) => i < arr.length - 1
              ? [node, hostWin ? <WindowPaneHandle key={`rh-${i}`} /> : <PanelResizeHandle key={`rh-${i}`} className="w-px bg-[var(--border)] hover:w-1 hover:bg-[var(--primary)] transition-colors" />]
              : [node],
            )}
          </PaneGroup>
        </Pane>
      </PaneGroup>

      {/* Context menu (for full mode with sidebar tree) */}
      {ctxMenu && (
        <FileContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          path={ctxMenu.path}
          name={ctxMenu.name}
          isDir={ctxMenu.isDir}
          selectedCount={selectedPaths.size > 1 && selectedPaths.has(ctxMenu.path) ? selectedPaths.size : undefined}
          onAction={handleContextAction}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {downloadFolder !== null && projectId && (
        <DownloadFolderDialog paths={downloadFolder} projectId={projectId} onClose={() => setDownloadFolder(null)} />
      )}
    </div>
  )
  // This component stays mounted in the main tree (view modes, listeners, the
  // path opener); only the DOM below is rebuilt in the other window.
  return host ? createPortal(<HostWindow.Provider value={hostWin}>{panel}</HostWindow.Provider>, host) : panel
}

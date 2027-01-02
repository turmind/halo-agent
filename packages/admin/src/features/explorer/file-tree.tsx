'use client'

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import type { FileTreeNode } from '@/shared/stores/editor-store'
import { useScopedEditorStore } from '@/shared/stores/editor-store'
import { loadDirChildren } from './use-file-tree'
import { useGitDecorations, MIXED, isPathIgnored } from './git-decorations'
import { statusMeta, MIXED_STATUS_COLOR } from '@/features/source-control/status-meta'
import { cn, errorText } from '@/shared/utils'
import { wsClient } from '@/shared/ws-client'
import { useT } from '@/shared/i18n'
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  Circle,
  CircleAlert,
  Loader2,
  Package,
} from 'lucide-react'
import { getFileIcon } from '@/shared/file-icons'
import { isBundleName, useRegistryVersion } from '@/features/editor/previews/registry'

// Failed directory listing: backed-off auto-retries (2s, 4s, 8s, 16s, 30s),
// then only the row's Retry button or a WS reconnect tries again.
const LOAD_RETRY_BASE_MS = 2_000
const LOAD_RETRY_MAX_MS = 30_000
const LOAD_MAX_AUTO_RETRIES = 5

// ── Expanded state persistence ──────────────────────────────────
// Module-level Set is the source of truth; mounted FileTree nodes subscribe so
// external callers (e.g. context-menu "New File" auto-expand) can flip a path
// to expanded and have the matching node re-render without remounting.
const STORAGE_KEY = 'halo:file-tree:expanded'

let expandedPaths: Set<string> | null = null
const subscribers = new Map<string, Set<(expanded: boolean) => void>>()

function getExpandedPaths(): Set<string> {
  if (expandedPaths) return expandedPaths
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    expandedPaths = raw ? new Set(JSON.parse(raw) as string[]) : new Set()
  } catch {
    expandedPaths = new Set()
  }
  return expandedPaths
}

let saveTimer: ReturnType<typeof setTimeout> | null = null

function persistExpanded(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      const paths = getExpandedPaths()
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...paths]))
    } catch { /* quota exceeded, ignore */ }
  }, 300)
}

export function setPathExpanded(path: string, expanded: boolean): void {
  const paths = getExpandedPaths()
  const had = paths.has(path)
  if (expanded) paths.add(path)
  else paths.delete(path)
  persistExpanded()
  if (had !== expanded) {
    const subs = subscribers.get(path)
    if (subs) for (const fn of subs) fn(expanded)
  }
}

function subscribePathExpanded(path: string, fn: (expanded: boolean) => void): () => void {
  let subs = subscribers.get(path)
  if (!subs) { subs = new Set(); subscribers.set(path, subs) }
  subs.add(fn)
  return () => {
    const s = subscribers.get(path)
    if (!s) return
    s.delete(fn)
    if (s.size === 0) subscribers.delete(path)
  }
}

/** Collapse every folder at once (Explorer header "Collapse All"). */
export function collapseAllPaths(): void {
  const paths = getExpandedPaths()
  if (paths.size === 0) return
  const was = [...paths]
  paths.clear()
  persistExpanded()
  for (const p of was) {
    const subs = subscribers.get(p)
    if (subs) for (const fn of subs) fn(false)
  }
}

export function isPathExpanded(path: string): boolean {
  return getExpandedPaths().has(path)
}

export interface FileContextInfo {
  x: number
  y: number
  path: string
  name: string
  isDir: boolean
}

/** Paths carried by an in-tree drag: `handleDragStart` writes a JSON array;
 *  a bare string is a legacy single path. */
export function parseDragPaths(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed as string[]
  } catch {
    // legacy single path
  }
  return [raw]
}

/** Inline pending edit (create / rename) state surfaced from the parent so
 *  FileTree knows where to render an editable input row. */
export interface PendingEdit {
  mode: 'create-file' | 'create-folder' | 'rename'
  /** Workspace-relative parent directory ('' = workspace root). */
  parentDir: string
  /** Only set for rename — the existing node's full path. */
  originalPath?: string
  /** Only set for rename — pre-fill the input with this value. */
  originalName?: string
}

interface FileTreeProps {
  node: FileTreeNode
  projectId: string
  /** Called on double-click (open file); `bundle` = a bundle directory row */
  onSelect: (path: string, opts?: { bundle?: boolean }) => void
  onContextMenu?: (info: FileContextInfo) => void
  onDropFiles?: (files: File[], targetDir: string) => void
  onMoveFile?: (oldPath: string, newDir: string) => void
  selectedPaths?: Set<string>
  onSelectionChange?: (paths: Set<string>, anchor: string) => void
  lastAnchor?: string | null
  /** Flat ordered list of all visible paths (for shift-click range) */
  visiblePaths?: string[]
  depth: number
  /** Inline-edit state. When set, FileTree renders an input row in place of
   *  (or below) the matching node. */
  pendingEdit?: PendingEdit | null
  onCommitEdit?: (typedName: string) => void
  onCancelEdit?: () => void
}

const DRAG_TYPE = 'application/x-halo-path'

/** Inline input row used for both create (new file/folder) and rename.
 *  Enter commits, Escape / blur cancels, autoFocus + selectionRange picks
 *  the basename so the user can immediately type a replacement. */
function EditInputRow({
  depth,
  initialValue,
  iconKind,
  onCommit,
  onCancel,
}: {
  depth: number
  initialValue: string
  iconKind: 'file' | 'folder'
  onCommit: (value: string) => void
  onCancel: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState(initialValue)
  // committedRef ensures we don't fire both onCommit and onCancel from the
  // same key: blur runs after Enter's onKeyDown, and we want Enter to win.
  const committedRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    // Select the basename without the extension so renames feel right (in
    // VSCode this is the default for files; for folders it selects all).
    const dot = initialValue.lastIndexOf('.')
    if (iconKind === 'file' && dot > 0) el.setSelectionRange(0, dot)
    else el.select()
  }, [initialValue, iconKind])

  const Icon = iconKind === 'folder' ? Folder : Circle

  return (
    <div
      className="flex w-full items-center gap-1 py-1 text-xs"
      style={{ paddingLeft: `${depth * 12 + 8}px` }}
    >
      <span className="w-3.5 shrink-0" />
      <Icon className={cn('h-3.5 w-3.5 shrink-0', iconKind === 'folder' ? 'text-blue-400' : 'fill-[var(--muted-foreground)] text-[var(--muted-foreground)]')} />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            committedRef.current = true
            onCommit(value)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            committedRef.current = true
            onCancel()
          }
          // Stop propagation so the tree keyboard handler (arrows / Enter /
          // F2 in editor-panel) doesn't act on keys typed into the input.
          e.stopPropagation()
        }}
        onBlur={() => {
          if (committedRef.current) return
          // Empty input on blur counts as "didn't type anything" → cancel.
          // Non-empty blur commits, matching code-server.
          if (value.trim() === '') onCancel()
          else onCommit(value)
        }}
        className="min-w-0 flex-1 rounded border border-[var(--primary)] bg-[var(--background)] px-1 py-0 text-xs text-[var(--foreground)] outline-none"
      />
    </div>
  )
}

/** Collect files from a DataTransfer, supporting folder drops via webkitGetAsEntry */
async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = dataTransfer.items
  if (items && items.length > 0) {
    const entries: FileSystemEntry[] = []
    for (let i = 0; i < items.length; i++) {
      const entry = items[i].webkitGetAsEntry?.()
      if (entry) entries.push(entry)
    }

    if (entries.some((e) => e.isDirectory)) {
      const files: File[] = []

      function readFile(entry: FileSystemFileEntry): Promise<File> {
        return new Promise((resolve, reject) => entry.file(resolve, reject))
      }

      function readDir(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
        return new Promise((resolve, reject) => reader.readEntries(resolve, reject))
      }

      async function traverse(entry: FileSystemEntry, basePath: string): Promise<void> {
        if (entry.isFile) {
          const file = await readFile(entry as FileSystemFileEntry)
          const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name
          // Create File with relative path as name so server preserves directory structure
          files.push(new File([file], relativePath, { type: file.type, lastModified: file.lastModified }))
        } else if (entry.isDirectory) {
          const reader = (entry as FileSystemDirectoryEntry).createReader()
          const dirPath = basePath ? `${basePath}/${entry.name}` : entry.name
          // readEntries may return partial results — call until empty
          let batch: FileSystemEntry[]
          do {
            batch = await readDir(reader)
            for (const child of batch) {
              await traverse(child, dirPath)
            }
          } while (batch.length > 0)
        }
      }

      for (const entry of entries) {
        await traverse(entry, '')
      }
      return files
    }
  }

  // Fallback: regular file drop
  return Array.from(dataTransfer.files)
}

/** Tree order: directories first, then by name. */
function compareTreeNodes(a: FileTreeNode, b: FileTreeNode): number {
  if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
  return a.name.localeCompare(b.name)
}

/** Collect visible (expanded) paths in tree order. Exported so the host's
 *  keyboard navigation walks the exact same flat order the tree renders. */
export function collectVisiblePaths(node: FileTreeNode): string[] {
  const result: string[] = []
  if (node.path) result.push(node.path)
  if (node.type === 'directory' && node.children && (node.path ? isPathExpanded(node.path) : true)) {
    const sorted = [...(node.children ?? [])].sort(compareTreeNodes)
    for (const child of sorted) {
      result.push(...collectVisiblePaths(child))
    }
  }
  return result
}

export function FileTree({ node, projectId, onSelect, onContextMenu, onDropFiles, onMoveFile, selectedPaths, onSelectionChange, lastAnchor, visiblePaths, depth, pendingEdit, onCommitEdit, onCancelEdit }: FileTreeProps) {
  const useEditorStore = useScopedEditorStore()
  const t = useT()
  const [expanded, setExpandedRaw] = useState(() => node.path ? isPathExpanded(node.path) : false)
  const [dragOver, setDragOver] = useState(false)
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [loadError, setLoadError] = useState<unknown>(null)
  // The in-flight listing (aborted on collapse / unmount / supersede), the
  // pending auto-retry, and consecutive failures (drives the backoff).
  const loadAbortRef = useRef<AbortController | null>(null)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const failuresRef = useRef(0)
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dragExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const isDir = node.type === 'directory'
  // Bundle directory (`foo.htrans/`) with a bundle extension that runs here:
  // the row opens it like a file; only the chevron expands it. Re-judged on
  // every registry change (install / uninstall turns it back into a folder).
  useRegistryVersion()
  const isBundle = isDir && isBundleName(node.name)
  const needsLoad = isDir && node.hasChildren !== false && node.children === undefined
  // Previous `expanded` value, to detect the collapsed→expanded transition in
  // the load effect below without refetching on unrelated re-renders.
  const prevExpandedRef = useRef(expanded)

  const setExpanded = useCallback((val: boolean) => {
    setExpandedRaw(val)
    if (node.path) setPathExpanded(node.path, val)
  }, [node.path])

  // Subscribe to external setPathExpanded calls so e.g. the context-menu
  // "New File" auto-expand reaches an already-mounted collapsed folder.
  useEffect(() => {
    if (!node.path) return
    return subscribePathExpanded(node.path, (val) => setExpandedRaw(val))
  }, [node.path])

  /** Drop the in-flight listing and any pending retry, without touching state. */
  const abortLoad = useCallback(() => {
    const ctrl = loadAbortRef.current
    loadAbortRef.current = null
    ctrl?.abort()
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    retryTimerRef.current = null
  }, [])

  // One listing attempt. A failure (incl. the 20s timeout in loadDirChildren)
  // parks the row in 'error' and schedules a backed-off retry. It never refires
  // from the effect below: the old `.finally(() => setLoading(false))` flipped
  // the effect's own dep back with needsLoad still true, so a failing request
  // re-sent itself at once — 3172 requests in 10s on a reset connection.
  const loadChildren = useCallback(function run() {
    if (!node.path) return
    abortLoad()
    const ctrl = new AbortController()
    loadAbortRef.current = ctrl
    setLoadState('loading')
    loadDirChildren(projectId, node.path, useEditorStore, ctrl.signal).then(
      () => {
        if (loadAbortRef.current !== ctrl) return
        loadAbortRef.current = null
        failuresRef.current = 0
        setLoadError(null)
        setLoadState('idle')
      },
      (err: unknown) => {
        // Aborted by collapse / unmount / a newer attempt — not a failure.
        if (loadAbortRef.current !== ctrl) return
        loadAbortRef.current = null
        const failures = ++failuresRef.current
        console.error('[Explorer] Failed to load directory:', node.path, err)
        setLoadError(err)
        setLoadState('error')
        if (failures <= LOAD_MAX_AUTO_RETRIES) {
          retryTimerRef.current = setTimeout(run, Math.min(LOAD_RETRY_BASE_MS * 2 ** (failures - 1), LOAD_RETRY_MAX_MS))
        }
      },
    )
  }, [node.path, projectId, useEditorStore, abortLoad])

  const retryLoad = useCallback(() => {
    failuresRef.current = 0
    loadChildren()
  }, [loadChildren])

  // Auto-load children when a directory is expanded. Two triggers:
  // - needsLoad: never fetched (children === undefined) — the original lazy load.
  //   Only from 'idle': a failed row waits for its backoff timer, the Retry
  //   button or a WS reconnect (below), never an immediate refire.
  // - collapsed→expanded transition with cached children: refetch anyway. The
  //   cache is only kept fresh by file:changed events, so a missed watcher
  //   event (watcher failed to start, WS drop) used to freeze a stale
  //   `children: []` / `hasChildren: false` FOREVER — the folder showed empty
  //   no matter how often the user re-expanded it. Re-expanding is the natural
  //   "look again" gesture; one level per click keeps the cost trivial.
  // Collapsing cancels the listing and any pending retry.
  useEffect(() => {
    const wasExpanded = prevExpandedRef.current
    prevExpandedRef.current = expanded
    if (!node.path) return
    if (!expanded) {
      abortLoad()
      failuresRef.current = 0
      setLoadState('idle')
      return
    }
    if (wasExpanded && !(needsLoad && loadState === 'idle')) return
    loadChildren()
  }, [expanded, needsLoad, loadState, node.path, abortLoad, loadChildren])

  // Unmount (parent collapsed / root replaced / node deleted): drop the request.
  useEffect(() => abortLoad, [abortLoad])

  // WS reconnect — the usual end of the outage behind a failed or stuck listing:
  // - error: retry. Subscribed only while failed, so any `_connected` from here
  //   on is a reconnect (onWsReconnect's first-connect gate would swallow it
  //   when the failure happened while the socket was already down).
  // - loading: the request may sit on the dead connection until its 20s
  //   deadline, again per backoff retry (measured: back online 69s, folder 77s
  //   after the drop) — abort it and re-send now. The superseded attempt finds
  //   loadAbortRef moved on, so it neither shows the error row nor schedules a
  //   retry. A listing started before the socket ever opened is skipped for
  //   that first connect: the page's initial connect proves no outage.
  // retryLoad resets the backoff in both: failures before the reconnect were
  // the outage's, not the folder's.
  useEffect(() => {
    if (loadState === 'idle') return
    let skipInitialConnect = loadState === 'loading' && wsClient.lastReceiveAgeMs === Infinity
    return wsClient.on('_connected', () => {
      if (skipInitialConnect) { skipInitialConnect = false; return }
      retryLoad()
    })
  }, [loadState, retryLoad])

  const modifiedPaths = useEditorStore((s) => s.modifiedPaths)
  const activeTab = useEditorStore((s) => s.activeTab)
  const gitDecorations = useGitDecorations(projectId)

  const isRoot = depth === 0 && !node.path
  const vPaths = useMemo(() => (isRoot ? collectVisiblePaths(node) : undefined), [isRoot, node])

  // Optional create-row + sorted child nodes at `childDepth` — shared by the
  // root and expanded-directory branches below.
  const renderChildren = (showCreate: boolean, childDepth: number, childVisiblePaths: string[] | undefined) => (
    <>
      {showCreate && pendingEdit && (
        <EditInputRow
          depth={childDepth}
          initialValue=""
          iconKind={pendingEdit.mode === 'create-folder' ? 'folder' : 'file'}
          onCommit={(v) => onCommitEdit?.(v)}
          onCancel={() => onCancelEdit?.()}
        />
      )}
      {(node.children ?? [])
        .sort(compareTreeNodes)
        .map((child) => (
          <FileTree
            key={child.path}
            node={child}
            projectId={projectId}
            onSelect={onSelect}
            onContextMenu={onContextMenu}
            onDropFiles={onDropFiles}
            onMoveFile={onMoveFile}
            selectedPaths={selectedPaths}
            onSelectionChange={onSelectionChange}
            lastAnchor={lastAnchor}
            visiblePaths={childVisiblePaths}
            depth={childDepth}
            pendingEdit={pendingEdit}
            onCommitEdit={onCommitEdit}
            onCancelEdit={onCancelEdit}
          />
        ))}
    </>
  )

  // Root: compute visiblePaths once, render children
  if (isRoot) {
    const handleRootDragOver = (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(DRAG_TYPE)) {
        e.preventDefault()
        e.stopPropagation()
        setDragOver(true)
      }
    }
    const handleRootDragLeave = (e: React.DragEvent) => {
      if (e.currentTarget === e.target) setDragOver(false)
    }
    const handleRootDrop = async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setDragOver(false)
      const raw = e.dataTransfer.getData(DRAG_TYPE)
      if (raw) {
        for (const sourcePath of parseDragPaths(raw)) onMoveFile?.(sourcePath, '')
        return
      }
      const files = await collectDroppedFiles(e.dataTransfer)
      if (files.length > 0) onDropFiles?.(files, '')
    }
    // Click on empty area → deselect
    const handleRootClick = (e: React.MouseEvent) => {
      if (e.target === e.currentTarget && onSelectionChange) {
        onSelectionChange(new Set(), '')
      }
    }
    // Right-click on empty area → context menu rooted at the workspace root.
    // We surface this as `path: ''` + `isDir: true` so the editor-panel
    // handler treats the parent dir as the workspace root.
    const handleRootContextMenu = (e: React.MouseEvent) => {
      if (e.target !== e.currentTarget) return
      e.preventDefault()
      onContextMenu?.({ x: e.clientX, y: e.clientY, path: '', name: '/', isDir: true })
    }

    const showRootCreateRow = pendingEdit && pendingEdit.parentDir === '' && pendingEdit.mode !== 'rename'

    return (
      <div
        onClick={handleRootClick}
        onContextMenu={handleRootContextMenu}
        onDragOver={handleRootDragOver}
        onDragLeave={handleRootDragLeave}
        onDrop={handleRootDrop}
        className={cn('min-h-full', dragOver && 'bg-[var(--accent)]/30')}
      >
        {renderChildren(!!showRootCreateRow, 0, vPaths)}
      </div>
    )
  }

  const isModified = modifiedPaths.has(node.path)
  const isActive = activeTab === node.path
  const isSelected = selectedPaths?.has(node.path) ?? false
  // The open tab's highlight only stands in when nothing is selected: after a
  // right-click elsewhere it outshone the new selection, so the old file still
  // looked like the one the menu acts on.
  const showActive = isActive && !selectedPaths?.size
  const { Icon: FileIcon, color: fileColor } = getFileIcon(node.path)

  // Git status decoration: leaf files get a colored name + letter badge;
  // folders get a colored name + a dot (status color, or gray when the subtree
  // mixes change kinds). Both come from the precomputed status maps so collapsed
  // folders still light up.
  const gitChar = isDir ? gitDecorations.dirs.get(node.path) : gitDecorations.files.get(node.path)
  const gitMeta = gitChar && gitChar !== MIXED ? statusMeta(gitChar) : null
  const gitColor = gitChar === MIXED ? MIXED_STATUS_COLOR : gitMeta?.color
  // Gitignored nodes are dimmed (VSCode-style) — but a change always wins (a
  // force-added file can be both ignored and modified), so only dim when there's
  // no status decoration on this node.
  const gitIgnored = !gitChar && isPathIgnored(gitDecorations.ignored, node.path)

  // Single click = select; double click = open/expand
  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()

    // Directory chevron area: always toggle expand, no selection.
    // A bundle row is a file for clicks: falls through to the delayed open.
    if (isDir && !isBundle && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      // Single click on dir → select it + toggle expand
      if (onSelectionChange) {
        onSelectionChange(new Set([node.path]), node.path)
      }
      setExpanded(!expanded)
      return
    }

    // Shift+click → range select
    if (e.shiftKey && onSelectionChange && visiblePaths && lastAnchor) {
      const anchorIdx = visiblePaths.indexOf(lastAnchor)
      const currentIdx = visiblePaths.indexOf(node.path)
      if (anchorIdx >= 0 && currentIdx >= 0) {
        const start = Math.min(anchorIdx, currentIdx)
        const end = Math.max(anchorIdx, currentIdx)
        const range = new Set(visiblePaths.slice(start, end + 1))
        onSelectionChange(range, lastAnchor)
      }
      return
    }

    // Ctrl/Cmd+click → toggle in selection
    if ((e.ctrlKey || e.metaKey) && onSelectionChange) {
      const next = new Set(selectedPaths)
      if (next.has(node.path)) next.delete(node.path)
      else next.add(node.path)
      onSelectionChange(next, node.path)
      return
    }

    // Normal single click on file → select + delayed open (cancelled by double-click)
    if (!isDir || isBundle) {
      if (onSelectionChange) {
        onSelectionChange(new Set([node.path]), node.path)
      }
      // Delay open so double-click can cancel it
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current)
      clickTimerRef.current = setTimeout(() => {
        clickTimerRef.current = null
        onSelect(node.path, isBundle ? { bundle: true } : undefined)
      }, 300)
    }
  }

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    // Cancel the delayed single-click open
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    if (isDir && !isBundle) {
      setExpanded(!expanded)
    } else {
      onSelect(node.path, isBundle ? { bundle: true } : undefined)
    }
  }

  // Bundle row's chevron: the only way to browse into the bundle.
  const handleChevronClick = (e: React.MouseEvent) => {
    if (!isBundle) return // plain folder: the row click already toggles
    e.stopPropagation()
    setExpanded(!expanded)
  }

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // If right-clicking an unselected item, select only that item
    if (!isSelected && onSelectionChange) {
      onSelectionChange(new Set([node.path]), node.path)
    }
    onContextMenu?.({ x: e.clientX, y: e.clientY, path: node.path, name: node.name, isDir })
  }

  // Drag — carry all selected items
  const handleDragStart = (e: React.DragEvent) => {
    if (selectedPaths && selectedPaths.size > 1 && selectedPaths.has(node.path)) {
      // Encode all selected paths
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify([...selectedPaths]))
    } else {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify([node.path]))
    }
    e.dataTransfer.effectAllowed = 'move'
  }

  const handleDragOver = (e: React.DragEvent) => {
    if (isDir && (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(DRAG_TYPE))) {
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      setDragOver(true)
      // Spring-loaded expand (VSCode/Finder style): only unfold after the
      // drag lingers here — expanding instantly on dragover meant every
      // folder the drag merely passed through burst open.
      if (!expanded && !dragExpandTimerRef.current) {
        dragExpandTimerRef.current = setTimeout(() => {
          dragExpandTimerRef.current = null
          setExpanded(true)
        }, 600)
      }
    }
  }
  const cancelDragExpand = () => {
    if (dragExpandTimerRef.current) {
      clearTimeout(dragExpandTimerRef.current)
      dragExpandTimerRef.current = null
    }
  }
  const handleDragLeave = () => {
    setDragOver(false)
    cancelDragExpand()
  }
  const handleDrop = async (e: React.DragEvent) => {
    if (!isDir) return
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    cancelDragExpand()
    // Dropping INTO this folder is an explicit action — unfold to show the result
    if (!expanded) setExpanded(true)
    const raw = e.dataTransfer.getData(DRAG_TYPE)
    if (raw) {
      for (const sourcePath of parseDragPaths(raw)) {
        if (sourcePath !== node.path && !sourcePath.startsWith(node.path + '/')) {
          onMoveFile?.(sourcePath, node.path)
        }
      }
      return
    }
    const files = await collectDroppedFiles(e.dataTransfer)
    if (files.length > 0) onDropFiles?.(files, node.path)
  }

  const hasModifiedChild = isDir && node.children?.some((child) => {
    const checkModified = (n: FileTreeNode): boolean => {
      if (modifiedPaths.has(n.path)) return true
      return n.children?.some(checkModified) ?? false
    }
    return checkModified(child)
  })

  // Rename mode: replace the button with an input row (in the same slot).
  const isRenamingHere = pendingEdit && pendingEdit.mode === 'rename' && pendingEdit.originalPath === node.path
  // Create mode under this folder: a fresh input row goes at the top of
  // children. Show only when this is the matching folder AND it's expanded.
  const showCreateRow = pendingEdit && pendingEdit.mode !== 'rename' && pendingEdit.parentDir === node.path && isDir

  if (isRenamingHere && pendingEdit) {
    return (
      <EditInputRow
        depth={depth}
        initialValue={pendingEdit.originalName ?? node.name}
        iconKind={isDir ? 'folder' : 'file'}
        onCommit={(v) => onCommitEdit?.(v)}
        onCancel={() => onCancelEdit?.()}
      />
    )
  }

  return (
    <div>
      <button data-ui="row" data-active={(!isSelected && showActive) || undefined}
        draggable
        data-path={node.path}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        onDragStart={handleDragStart}
        onContextMenu={handleContextMenu}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          'flex w-full items-center gap-1 py-1 text-left text-xs transition-colors',
          isSelected && 'bg-[var(--primary)]/20 text-[var(--foreground)]',
          !isSelected && 'hover:bg-[var(--secondary)]',
          !isSelected && showActive && 'bg-[var(--accent)] text-[var(--accent-foreground)]',
          !isSelected && !showActive && 'text-[var(--foreground)]',
          dragOver && isDir && 'bg-[var(--accent)] ring-1 ring-[var(--primary)]',
        )}
        style={{ paddingLeft: `${depth * 12 + 8}px` }}
      >
        {isDir && (
          <span
            className={cn('shrink-0 text-[var(--muted-foreground)]', isBundle && 'rounded hover:bg-[var(--accent)] hover:text-[var(--foreground)]')}
            onClick={handleChevronClick}
            onDoubleClick={isBundle ? (e) => e.stopPropagation() : undefined}
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        )}
        {!isDir && <span className="w-3.5 shrink-0" />}

        {isBundle ? (
          <Package className={cn('h-3.5 w-3.5 shrink-0 text-violet-400', gitIgnored && 'opacity-60')} />
        ) : isDir ? (
          expanded ? (
            <FolderOpen className={cn('h-3.5 w-3.5 shrink-0 text-blue-400', gitIgnored && 'opacity-60')} />
          ) : (
            <Folder className={cn('h-3.5 w-3.5 shrink-0 text-blue-400', gitIgnored && 'opacity-60')} />
          )
        ) : (
          <FileIcon className={cn('h-3.5 w-3.5 shrink-0', fileColor, gitIgnored && 'opacity-60')} />
        )}
        <span className={cn('truncate', gitIgnored && 'text-[var(--muted-foreground)] opacity-60')} style={gitColor ? { color: gitColor } : undefined}>{node.name}</span>

        <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 pr-2">
          {(isModified || hasModifiedChild) && (
            <Circle className="h-1.5 w-1.5 shrink-0 fill-amber-400 text-amber-400" />
          )}
          {isDir
            ? gitColor && <Circle className="h-1.5 w-1.5 shrink-0" style={{ fill: gitColor, color: gitColor }} />
            : gitMeta && (
                <span
                  className="w-3 text-center font-mono text-[11px] font-semibold"
                  style={{ color: gitMeta.color }}
                  title={t(gitMeta.labelKey)}
                >
                  {gitMeta.letter}
                </span>
              )}
        </span>
      </button>

      {isDir && expanded && loadState === 'loading' && !node.children && (
        <div
          className="flex items-center gap-1.5 py-1 text-[10px] text-[var(--muted-foreground)]"
          style={{ paddingLeft: `${(depth + 1) * 12 + 8}px` }}
        >
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>{t('common.loading')}</span>
        </div>
      )}

      {isDir && expanded && loadState === 'error' && (
        <div
          className="flex items-center gap-1.5 py-1 text-[10px] text-[var(--muted-foreground)]"
          style={{ paddingLeft: `${(depth + 1) * 12 + 8}px` }}
          title={loadError != null ? errorText(loadError, t) : undefined}
        >
          <CircleAlert className="h-3 w-3 shrink-0 text-red-400" />
          <span>{t('explorer.tree.loadFailed')}</span>
          <span>·</span>
          <button
            onClick={(e) => { e.stopPropagation(); retryLoad() }}
            className="text-[var(--primary)] hover:underline"
          >
            {t('explorer.tree.retry')}
          </button>
        </div>
      )}

      {isDir && expanded && (node.children || showCreateRow) && (
        <div>
          {renderChildren(!!showCreateRow, depth + 1, visiblePaths)}
        </div>
      )}
    </div>
  )
}

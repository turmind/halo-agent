'use client'

import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from 'react'
import { create } from 'zustand'
import { loader } from '@monaco-editor/react'
import type { FileTreeNode } from '@turmind/halo-core'
import { canvasKey, isCanvasKey, type CanvasView } from '@/features/extensions/canvas-logic'
import { readPref, writePref } from '@/shared/workspace-pref'

export function canvasBuffer(view: CanvasView): EditorBuffer {
  return { kind: 'extension', extensionView: view, path: canvasKey(view), content: '', originalContent: '', language: '' }
}

export type { FileTreeNode }

/** Monaco model path for a buffer — mirrors the `path` prop EditorPanel
 *  mounts CodeEditor with, so store-side disposal targets the exact same
 *  model URI the editor created. Keep the two in sync via this helper. */
export function monacoModelPath(projectId: string | null | undefined, path: string): string {
  return `${projectId ?? ''}/${path}`
}

/** Dispose the Monaco models backing `paths`. Monaco models are global to
 *  the page while buffers are per-store — without this, every file ever
 *  opened kept its full text + tokenization state until reload (audit P1-3).
 *  Safe to call while a pane still renders the closing tab: Monaco editors
 *  detach on model dispose (onWillDispose → setModel(null)), and the next
 *  render swaps the surviving editor to its new active tab's model. No-op
 *  for paths without a model (preview buffers) or before Monaco loads. */
export function disposeMonacoModels(projectId: string | null | undefined, paths: string[]): void {
  const monaco = loader.__getMonacoInstance()
  if (!monaco) return
  for (const p of paths) {
    if (isCanvasKey(p)) continue
    monaco.editor.getModel(monaco.Uri.parse(monacoModelPath(projectId, p)))?.dispose()
  }
}

/** A file's editable content (or preview metadata). One per path —
 *  shared by every pane that shows the same file, so editing in one pane
 *  reflects in the other. */
export type EditorBuffer = FileBuffer | (Omit<FileBuffer, 'kind' | 'extensionView'> & { kind: 'extension'; extensionView: CanvasView })

interface FileBuffer {
  kind?: 'file'
  extensionView?: never
  path: string
  content: string
  originalContent: string
  language: string
  modified?: boolean
  mtime?: number
  createdAt?: number
  size?: number
  /** `bundle` = the path is a bundle DIRECTORY opened by a bundle extension. */
  preview?: { downloadUrl: string; viewUrl: string; tooLarge?: boolean; bundle?: boolean }
  /** A file outside the workspace (chat path link): viewable, never saved — `PUT /files` is workspace-only. */
  readOnly?: boolean
}

/** Legacy alias kept for selectors that read `s.tabs`. Same shape as
 *  EditorBuffer; the value comes from the active group's tab list joined
 *  against `buffers`. */
export type EditorTab = EditorBuffer

/** Explorer layout: `rows` = chat / terminal below the canvas, `columns` = between the
 *  file tree and the canvas. */
export type ExplorerLayout = 'rows' | 'columns'

const readLayoutPrefs = (): { bottomSplit: boolean; explorerLayout: ExplorerLayout } => ({
  bottomSplit: readPref('halo_bottom_split') === 'true',
  explorerLayout: readPref('halo_explorer_layout') === 'rows' ? 'rows' : 'columns',
})

/** A pane (editor group). Holds the ordered list of tabs (paths) it shows
 *  and which one is currently active in that pane. */
export interface EditorGroup {
  /** Stable identifier — used as React key when rendering panes. */
  id: string
  tabs: string[]
  activeTab: string | null
}

let nextGroupId = 1
function newGroupId(): string { return `g${nextGroupId++}` }

/** Derive the legacy active-pane view (`tabs`, `activeTab`) from buffers +
 *  groups. Called after every mutation so existing selectors keep
 *  reflecting the active pane without a full rewrite at every call site. */
function deriveActiveView(state: { buffers: Record<string, EditorBuffer>; groups: EditorGroup[]; activeGroupIdx: number }): { tabs: EditorTab[]; activeTab: string | null } {
  const grp = state.groups[state.activeGroupIdx]
  if (!grp) return { tabs: [], activeTab: null }
  const tabs: EditorTab[] = []
  for (const path of grp.tabs) {
    const buf = state.buffers[path]
    if (buf) tabs.push(buf)
  }
  // Legacy consumers (chat context / file tree) see only a real file path.
  // Canvas selection is the pane's activeTab, not a pretend current file.
  return { tabs, activeTab: grp.activeTab && state.buffers[grp.activeTab]?.kind === 'extension' ? null : grp.activeTab }
}

/** Open `path` in group `idx`: seed its buffer via `makeBuffer` when none
 *  exists yet, append it to the group's tabs if absent, and make it that
 *  group's active tab. Shared by openFile / openPreview / openFileInGroup. */
function showInGroup(
  state: { buffers: Record<string, EditorBuffer>; groups: EditorGroup[] },
  idx: number,
  path: string,
  makeBuffer: () => EditorBuffer,
): { buffers: Record<string, EditorBuffer>; groups: EditorGroup[] } {
  const buffers = state.buffers[path] ? state.buffers : { ...state.buffers, [path]: makeBuffer() }
  const cur = state.groups[idx]
  const tabs = cur.tabs.includes(path) ? cur.tabs : [...cur.tabs, path]
  const groups = state.groups.map((g, i) => i === idx ? { ...g, tabs, activeTab: path } : g)
  return { buffers, groups }
}

/** `g` without `path`; its active tab moves to the neighbour when it was `path`. */
function withoutTab(g: EditorGroup, path: string): EditorGroup {
  if (!g.tabs.includes(path)) return g
  const tabs = g.tabs.filter((p) => p !== path)
  const activeTab = g.activeTab === path ? (tabs[Math.min(g.tabs.indexOf(path), tabs.length - 1)] ?? null) : g.activeTab
  return { ...g, tabs, activeTab }
}

interface EditorStore {
  // ── New pane-aware shape ──────────────────────────────────────────
  buffers: Record<string, EditorBuffer>
  groups: EditorGroup[]                  // length 1 or 2
  activeGroupIdx: number                 // 0 or 1

  /** The projectId this store's Monaco models are mounted under (see
   *  monacoModelPath). Synced by EditorPanel; buffer-drop points read it to
   *  dispose the matching model. */
  modelPathPrefix: string | null
  /** A phone/desktop layout remount must reuse live buffers, including unsaved edits. */
  restoredProjectId: string | null
  setModelPathPrefix(prefix: string | null): void

  // ── Legacy convenience fields (derived from active group) ─────────
  tabs: EditorTab[]
  activeTab: string | null

  fileTree: FileTreeNode | null
  modifiedPaths: Set<string>
  rejectedFile: string | null
  /** Persisted in localStorage (`halo_bottom_tab`), like `bottomMaximized`
   *  (`halo_bottom_maximized`) — a refresh keeps the panel as it was. */
  bottomTab: 'chat' | 'terminal'
  pendingTerminalCwd: string | null
  requestTerminalSpawn(cwd: string): void
  consumeTerminalSpawn(): string | null
  maximized: boolean
  toggleMaximized(): void
  setMaximized(value: boolean): void
  bottomFloating: boolean
  bottomMaximized: boolean
  /** Chat and Terminal shown side by side (or stacked when narrow) instead of
   *  one tab at a time. Persisted per workspace (`halo_bottom_split`). */
  bottomSplit: boolean
  /** Where the docked chat / terminal panel sits. Persisted per workspace
   *  (`halo_explorer_layout`). */
  explorerLayout: ExplorerLayout
  /** Takes the two above from the workspace just opened: this store is created
   *  before it is known. */
  loadLayoutPrefs(): void
  bottomFloatRect: { x: number; y: number; w: number; h: number }
  setBottomFloating(value: boolean): void
  setBottomMaximized(value: boolean): void
  /** Line a chat path link (`a.ts:12`) asked for; the CodeEditor showing `path` scrolls there, then clears it. */
  pendingReveal: { path: string; line: number; column?: number } | null
  requestReveal(path: string, line: number, column?: number): void
  clearReveal(): void
  setBottomSplit(value: boolean): void
  setExplorerLayout(value: ExplorerLayout): void
  setBottomFloatRect(rect: { x: number; y: number; w: number; h: number }): void
  selectedText: string | null
  selectedRange: { startLine: number; endLine: number } | null
  contextEnabled: boolean
  setSelectedText(text: string | null, range?: { startLine: number; endLine: number } | null): void
  setContextEnabled(enabled: boolean): void

  openExtension(view: CanvasView): void

  // ── File ops (default to active group) ────────────────────────────
  openFile(path: string, content: string, language: string, mtime?: number, meta?: { size?: number; createdAt?: number; readOnly?: boolean }): void
  openPreview(path: string, downloadUrl: string, viewUrl: string, meta?: { size?: number; mtime?: number; createdAt?: number; tooLarge?: boolean; bundle?: boolean; readOnly?: boolean }): void
  /** Close `path` in every group it appears in, then drop the buffer if no
   *  group still references it. Used by destructive flows (rename, delete)
   *  where the path is gone from disk and shouldn't linger anywhere. */
  closeTab(path: string): void
  /** Close a tab in a specific pane only. The buffer survives if other panes
   *  still show it (so split→close-right doesn't lose your edits in left). */
  closeTabIn(groupIdx: number, path: string): void
  /** Make `path` the active tab. If `groupIdx` is provided it's authoritative;
   *  otherwise we find a group that already has the path and use that, falling
   *  back to the active group. */
  setActiveTab(path: string, groupIdx?: number): void
  updateContent(path: string, content: string): void

  // ── Pane management ───────────────────────────────────────────────
  setActiveGroup(groupIdx: number): void
  /** Open a fresh right pane (groups[1]) with `path`, switching focus to it.
   *  No-op when right pane already exists; when `path` is omitted the active
   *  pane's current tab is duplicated. */
  splitToRight(path?: string): void
  /** Drop a pane and re-flow remaining buffers; called when a user explicitly
   *  closes a pane or when its last tab is closed. */
  closeGroup(groupIdx: number): void
  /** Move a tab from one pane to another (drag-and-drop across panes). */
  moveTabToGroup(srcGroupIdx: number, path: string, dstGroupIdx: number, insertAt?: number): void
  /** Open `path` directly in a specific pane (used for "Open to the Side"
   *  and for spawning the right pane via splitToRight). */
  openFileInGroup(groupIdx: number, path: string, content: string, language: string, mtime?: number, meta?: { size?: number; createdAt?: number }): void

  // ── Pinned tab (the face toggle) ──────────────────────────────────
  /** A tab no close path removes and every open path re-uses: it lives in
   *  exactly one pane, is never persisted with `halo_tabs:*`, and only
   *  `unpinTab` drops it. Used for the assistant's face (face-store). */
  pinnedTab: string | null
  /** Pin `buffer` as the first tab of the active pane, replacing any plain
   *  tab of the same path. `activate` = make it that pane's active tab. */
  pinTab(buffer: EditorBuffer, activate: boolean): void
  unpinTab(): void

  setFileTree(tree: FileTreeNode): void
  setDirChildren(dirPath: string, children: FileTreeNode[]): void
  markModified(path: string): void
  clearModified(path: string): void
  markSaved(path: string, mtime?: number): void
  setRejectedFile(path: string | null): void
  setBottomTab(tab: 'chat' | 'terminal'): void
  insertFileNode(relativePath: string, nodeType?: 'file' | 'directory'): void
  removeFileNode(relativePath: string): void
  checkAndRefresh(path: string, diskMtime: number, fetchContent: () => Promise<{ content: string; modifiedAt: number }>): Promise<boolean>
  /** Preview buffers carry no content. When the disk copy is newer, bump
   *  mtime / size; the built-in preview remounts on the new mtime. */
  refreshPreview(path: string, diskMtime: number, size: number): void
}

/** Reorder helper for tab drag (within a single pane). */
function spliceMove<T>(arr: T[], from: number, to: number): T[] {
  const next = [...arr]
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

/** Structural-sharing helper for the file-tree mutators: shallow-clone the
 *  root plus the directory chain named by `dirParts` (as deep as it exists
 *  and is loaded), returning the new root, the deepest cloned node, and how
 *  many segments were entered. Callers write into the cloned spine; every
 *  subtree off the spine keeps its object identity. These mutators run per
 *  `file:changed` WS event (agent builds emit hundreds) — the previous
 *  whole-tree JSON deep clone per event was a main-thread hog on large
 *  workspaces (audit C-M2). */
function cloneDirPath(root: FileTreeNode, dirParts: string[]): { root: FileTreeNode; node: FileTreeNode; depth: number } {
  const newRoot: FileTreeNode = { ...root, children: root.children && [...root.children] }
  let node = newRoot
  let depth = 0
  for (const part of dirParts) {
    if (!node.children) break
    const idx = node.children.findIndex((c) => c.name === part && c.type === 'directory')
    if (idx === -1) break
    const cloned: FileTreeNode = { ...node.children[idx] }
    if (cloned.children) cloned.children = [...cloned.children]
    node.children[idx] = cloned
    node = cloned
    depth++
  }
  return { root: newRoot, node, depth }
}

export function createEditorStore() {
  return create<EditorStore>((set, get) => {
    const initialGroup: EditorGroup = { id: newGroupId(), tabs: [], activeTab: null }
    return {
      buffers: {},
      groups: [initialGroup],
      activeGroupIdx: 0,
      tabs: [],
      activeTab: null,
      modelPathPrefix: null,
      restoredProjectId: null,

      setModelPathPrefix(prefix) {
        if (get().modelPathPrefix !== prefix) set({ modelPathPrefix: prefix })
      },

      pinnedTab: null,

      pinTab(buffer, activate) {
        const path = buffer.path
        const prev = get().buffers[path]
        set((state) => {
          // Re-pinning keeps the pane it already lives in; a first pin takes the active pane.
          const home = state.groups.findIndex((g) => g.tabs.includes(path))
          const idx = state.pinnedTab === path && home >= 0 ? home : state.activeGroupIdx
          const placed = state.groups.map((g, i) => {
            if (i !== idx) return withoutTab(g, path)
            const tabs = [path, ...g.tabs.filter((p) => p !== path)]
            return { ...g, tabs, activeTab: activate ? path : (g.activeTab ?? path) }
          })
          // Pulling a plain copy out of the other pane may empty it → collapse.
          const groups = placed.length > 1 ? placed.filter((g) => g.tabs.length > 0) : placed
          const at = groups.indexOf(placed[idx])
          const activeGroupIdx = activate || groups.length !== placed.length ? at : state.activeGroupIdx
          const buffers = { ...state.buffers, [path]: buffer }
          const modifiedPaths = state.modifiedPaths.has(path)
            ? (() => { const next = new Set(state.modifiedPaths); next.delete(path); return next })()
            : state.modifiedPaths
          const next = { ...state, buffers, groups, activeGroupIdx, modifiedPaths }
          return { buffers, groups, activeGroupIdx, modifiedPaths, pinnedTab: path, ...deriveActiveView(next) }
        })
        // It replaced a plain text tab of the same file → that Monaco model is orphaned.
        if (prev && !prev.preview) disposeMonacoModels(get().modelPathPrefix, [path])
      },

      unpinTab() {
        const path = get().pinnedTab
        if (!path) return
        set({ pinnedTab: null })
        get().closeTab(path)
      },

      fileTree: null,
      modifiedPaths: new Set(),
      rejectedFile: null,
      bottomTab: typeof window !== 'undefined' && localStorage.getItem('halo_bottom_tab') === 'terminal' ? 'terminal' : 'chat',
      maximized: typeof window !== 'undefined' && localStorage.getItem('halo_editor_maximized') === 'true',
      bottomFloating: typeof window !== 'undefined' && sessionStorage.getItem('halo_bottom_floating') === 'true',
      bottomMaximized: typeof window !== 'undefined' && localStorage.getItem('halo_bottom_maximized') === 'true',
      pendingReveal: null,
      ...readLayoutPrefs(),
      bottomFloatRect: (() => {
        if (typeof window === 'undefined') return { x: 0, y: 0, w: 480, h: 640 }
        const raw = sessionStorage.getItem('halo_bottom_float_rect')
        if (raw) {
          try { return JSON.parse(raw) } catch { /* corrupt sessionStorage → default */ }
        }
        const w = 480
        const h = 640
        const x = Math.max(0, window.innerWidth - w - 24)
        const y = Math.max(0, window.innerHeight - h - 24)
        return { x, y, w, h }
      })(),
      selectedText: null,
      selectedRange: null,
      contextEnabled: typeof window !== 'undefined'
        ? localStorage.getItem('halo_context_enabled') !== 'false'
        : true,

      setSelectedText(text, range) {
        set({ selectedText: text || null, selectedRange: range ?? null })
      },

      setContextEnabled(enabled) {
        set({ contextEnabled: enabled })
        if (typeof window !== 'undefined') {
          localStorage.setItem('halo_context_enabled', String(enabled))
        }
      },

      openFile(path, content, language, mtime, meta) {
        if (path === get().pinnedTab) { get().setActiveTab(path); return }
        set((state) => {
          const { buffers, groups } = showInGroup(state, state.activeGroupIdx, path,
            () => ({ path, content, originalContent: content, language, mtime, size: meta?.size, createdAt: meta?.createdAt, ...(meta?.readOnly ? { readOnly: true } : {}) }))
          const next = { ...state, buffers, groups }
          return { buffers, groups, ...deriveActiveView(next) }
        })
      },

      openPreview(path, downloadUrl, viewUrl, meta) {
        if (path === get().pinnedTab) { get().setActiveTab(path); return }
        set((state) => {
          const { buffers, groups } = showInGroup(state, state.activeGroupIdx, path,
            () => ({ path, content: '', originalContent: '', language: '', preview: { downloadUrl, viewUrl, tooLarge: meta?.tooLarge, ...(meta?.bundle ? { bundle: true } : {}) }, size: meta?.size, mtime: meta?.mtime, createdAt: meta?.createdAt, ...(meta?.readOnly ? { readOnly: true } : {}) }))
          const next = { ...state, buffers, groups }
          return { buffers, groups, ...deriveActiveView(next) }
        })
      },

      openExtension(view) {
        const path = canvasKey(view)
        set((state) => {
          const home = state.groups.findIndex((g) => g.tabs.includes(path))
          const activeGroupIdx = home < 0 ? state.activeGroupIdx : home
          const { buffers, groups } = showInGroup(state, activeGroupIdx, path, () => canvasBuffer(view))
          const next = { ...state, buffers, groups, activeGroupIdx }
          return { buffers, groups, activeGroupIdx, selectedText: null, selectedRange: null, ...deriveActiveView(next) }
        })
      },

      openFileInGroup(groupIdx, path, content, language, mtime, meta) {
        if (path === get().pinnedTab) { get().setActiveTab(path); return }
        set((state) => {
          if (groupIdx < 0 || groupIdx >= state.groups.length) return state
          const { buffers, groups } = showInGroup(state, groupIdx, path,
            () => ({ path, content, originalContent: content, language, mtime, size: meta?.size, createdAt: meta?.createdAt }))
          const activeGroupIdx = groupIdx
          const next = { ...state, buffers, groups, activeGroupIdx }
          return { buffers, groups, activeGroupIdx, ...deriveActiveView(next) }
        })
      },

      closeTab(path) {
        if (path === get().pinnedTab) return
        set((state) => {
          const groups = state.groups
            .map((g) => {
              if (!g.tabs.includes(path)) return g
              const tabs = g.tabs.filter((p) => p !== path)
              let activeTab = g.activeTab
              if (activeTab === path) {
                const oldIdx = g.tabs.indexOf(path)
                activeTab = tabs[Math.min(oldIdx, tabs.length - 1)] ?? null
              }
              return { ...g, tabs, activeTab }
            })
          const stillReferenced = groups.some((g) => g.tabs.includes(path))
          const buffers = stillReferenced ? state.buffers : (() => { const { [path]: _drop, ...rest } = state.buffers; return rest })()
          const modifiedPaths = stillReferenced ? state.modifiedPaths : (() => {
            if (!state.modifiedPaths.has(path)) return state.modifiedPaths
            const next = new Set(state.modifiedPaths); next.delete(path); return next
          })()
          // Collapse an empty right pane back into single-pane mode.
          const collapsed = groups.length > 1 && groups[1].tabs.length === 0
            ? { groups: [groups[0]], activeGroupIdx: 0 }
            : { groups, activeGroupIdx: Math.min(state.activeGroupIdx, groups.length - 1) }
          const next = { ...state, buffers, modifiedPaths, ...collapsed }
          return { buffers, modifiedPaths, ...collapsed, ...deriveActiveView(next) }
        })
        // Buffer gone (or never existed) ⇒ no pane references the path ⇒
        // release the Monaco model too.
        const s = get()
        if (!s.buffers[path]) disposeMonacoModels(s.modelPathPrefix, [path])
      },

      closeTabIn(groupIdx, path) {
        if (path === get().pinnedTab) return
        set((state) => {
          if (groupIdx < 0 || groupIdx >= state.groups.length) return state
          const tgt = state.groups[groupIdx]
          if (!tgt.tabs.includes(path)) return state
          const tabs = tgt.tabs.filter((p) => p !== path)
          let activeTab = tgt.activeTab
          if (activeTab === path) {
            const oldIdx = tgt.tabs.indexOf(path)
            activeTab = tabs[Math.min(oldIdx, tabs.length - 1)] ?? null
          }
          let groups = state.groups.map((g, i) => i === groupIdx ? { ...g, tabs, activeTab } : g)
          let activeGroupIdx = state.activeGroupIdx
          // Empty right pane → collapse.
          if (groups.length > 1 && groups[1].tabs.length === 0) {
            groups = [groups[0]]
            activeGroupIdx = 0
          }
          const stillReferenced = groups.some((g) => g.tabs.includes(path))
          const buffers = stillReferenced ? state.buffers : (() => { const { [path]: _drop, ...rest } = state.buffers; return rest })()
          const modifiedPaths = stillReferenced ? state.modifiedPaths : (() => {
            if (!state.modifiedPaths.has(path)) return state.modifiedPaths
            const next = new Set(state.modifiedPaths); next.delete(path); return next
          })()
          const next = { ...state, groups, activeGroupIdx, buffers, modifiedPaths }
          return { groups, activeGroupIdx, buffers, modifiedPaths, ...deriveActiveView(next) }
        })
        // As in closeTab: buffer dropped ⇒ last reference closed ⇒ dispose model.
        const s = get()
        if (!s.buffers[path]) disposeMonacoModels(s.modelPathPrefix, [path])
      },

      setActiveTab(path, groupIdx) {
        set((state) => {
          let targetIdx = groupIdx ?? -1
          if (targetIdx < 0) {
            // Prefer active group if it has the path; else the first group that does.
            const cur = state.groups[state.activeGroupIdx]
            if (cur?.tabs.includes(path)) targetIdx = state.activeGroupIdx
            else targetIdx = state.groups.findIndex((g) => g.tabs.includes(path))
          }
          if (targetIdx < 0) return state
          if (!state.groups[targetIdx].tabs.includes(path)) return state
          const groups = state.groups.map((g, i) => i === targetIdx ? { ...g, activeTab: path } : g)
          const activeGroupIdx = targetIdx
          const next = { ...state, groups, activeGroupIdx }
          return { groups, activeGroupIdx, ...deriveActiveView(next) }
        })
      },

      updateContent(path, content) {
        set((state) => {
          const buf = state.buffers[path]
          if (!buf || buf.kind === 'extension') return state
          const modified = content !== buf.originalContent
          const buffers = { ...state.buffers, [path]: { ...buf, content, modified } }
          const modifiedPaths = new Set(state.modifiedPaths)
          if (modified) modifiedPaths.add(path)
          else modifiedPaths.delete(path)
          const next = { ...state, buffers, modifiedPaths }
          return { buffers, modifiedPaths, ...deriveActiveView(next) }
        })
      },

      setActiveGroup(groupIdx) {
        set((state) => {
          if (groupIdx < 0 || groupIdx >= state.groups.length) return state
          if (groupIdx === state.activeGroupIdx) return state
          const next = { ...state, activeGroupIdx: groupIdx }
          return { activeGroupIdx: groupIdx, ...deriveActiveView(next) }
        })
      },

      splitToRight(path) {
        set((state) => {
          if (state.groups.length >= 2) return state
          let sourcePath = path ?? state.groups[state.activeGroupIdx]?.activeTab ?? null
          // The pinned tab lives in one pane only — seed the new pane with
          // another tab of this one instead (none → no split).
          if (sourcePath && sourcePath === state.pinnedTab) {
            sourcePath = state.groups[state.activeGroupIdx]?.tabs.find((p) => p !== state.pinnedTab) ?? null
          }
          if (!sourcePath) return state
          if (!state.buffers[sourcePath]) return state
          const right: EditorGroup = { id: newGroupId(), tabs: [sourcePath], activeTab: sourcePath }
          const groups = [state.groups[0], right]
          const activeGroupIdx = 1
          const next = { ...state, groups, activeGroupIdx }
          return { groups, activeGroupIdx, ...deriveActiveView(next) }
        })
      },

      closeGroup(groupIdx) {
        const dropped: string[] = []
        set((state) => {
          if (state.groups.length <= 1) return state
          if (groupIdx < 0 || groupIdx >= state.groups.length) return state
          const groups = state.groups.filter((_, i) => i !== groupIdx)
          // Drop buffers that were only kept alive by the removed pane.
          const remainingPaths = new Set<string>()
          for (const g of groups) for (const p of g.tabs) remainingPaths.add(p)
          const buffers: Record<string, EditorBuffer> = {}
          for (const [p, b] of Object.entries(state.buffers)) {
            if (remainingPaths.has(p)) buffers[p] = b
            else dropped.push(p)
          }
          const modifiedPaths = new Set<string>()
          for (const p of state.modifiedPaths) if (remainingPaths.has(p)) modifiedPaths.add(p)
          const activeGroupIdx = Math.max(0, Math.min(state.activeGroupIdx, groups.length - 1))
          const next = { ...state, groups, activeGroupIdx, buffers, modifiedPaths }
          return { groups, activeGroupIdx, buffers, modifiedPaths, ...deriveActiveView(next) }
        })
        if (dropped.length > 0) disposeMonacoModels(get().modelPathPrefix, dropped)
      },

      moveTabToGroup(srcGroupIdx, path, dstGroupIdx, insertAt) {
        set((state) => {
          if (srcGroupIdx === dstGroupIdx) {
            // Same-pane reorder.
            if (srcGroupIdx < 0 || srcGroupIdx >= state.groups.length) return state
            const cur = state.groups[srcGroupIdx]
            const fromIdx = cur.tabs.indexOf(path)
            if (fromIdx < 0) return state
            const toIdx = insertAt == null
              ? cur.tabs.length - 1
              : Math.max(0, Math.min(insertAt, cur.tabs.length - 1))
            if (fromIdx === toIdx) return state
            const tabs = spliceMove(cur.tabs, fromIdx, toIdx)
            const groups = state.groups.map((g, i) => i === srcGroupIdx ? { ...g, tabs, activeTab: path } : g)
            const next = { ...state, groups }
            return { groups, ...deriveActiveView(next) }
          }
          if (srcGroupIdx < 0 || srcGroupIdx >= state.groups.length) return state
          if (dstGroupIdx < 0 || dstGroupIdx > state.groups.length) return state
          const src = state.groups[srcGroupIdx]
          if (!src.tabs.includes(path)) return state
          // Build src after removing path.
          const srcTabs = src.tabs.filter((p) => p !== path)
          let srcActive = src.activeTab
          if (srcActive === path) {
            const oldIdx = src.tabs.indexOf(path)
            srcActive = srcTabs[Math.min(oldIdx, srcTabs.length - 1)] ?? null
          }
          // Build/extend dst.
          let groups = state.groups.slice()
          if (dstGroupIdx === state.groups.length) {
            // Drop into a new pane (only allowed when current count is 1).
            if (state.groups.length >= 2) return state
            groups[srcGroupIdx] = { ...src, tabs: srcTabs, activeTab: srcActive }
            groups.push({ id: newGroupId(), tabs: [path], activeTab: path })
          } else {
            const dst = groups[dstGroupIdx]
            const dstTabs = dst.tabs.includes(path)
              ? dst.tabs   // path already there — just activate.
              : (() => {
                  const arr = [...dst.tabs]
                  if (insertAt == null || insertAt >= arr.length) arr.push(path)
                  else arr.splice(Math.max(0, insertAt), 0, path)
                  return arr
                })()
            groups[srcGroupIdx] = { ...src, tabs: srcTabs, activeTab: srcActive }
            groups[dstGroupIdx] = { ...dst, tabs: dstTabs, activeTab: path }
          }
          let activeGroupIdx = dstGroupIdx
          // Collapse if src ended up empty.
          if (groups[srcGroupIdx].tabs.length === 0 && groups.length > 1) {
            // Drop the src pane.
            const newDst = dstGroupIdx > srcGroupIdx ? dstGroupIdx - 1 : dstGroupIdx
            groups = groups.filter((_, i) => i !== srcGroupIdx)
            activeGroupIdx = Math.max(0, Math.min(newDst, groups.length - 1))
          }
          const next = { ...state, groups, activeGroupIdx }
          return { groups, activeGroupIdx, ...deriveActiveView(next) }
        })
      },

      setFileTree(tree) {
        set({ fileTree: tree })
      },

      setDirChildren(dirPath, children) {
        set((state) => {
          if (!state.fileTree) return state
          const parts = dirPath.split('/').filter(Boolean)
          const { root, node, depth } = cloneDirPath(state.fileTree, parts)
          // Target dir (or an ancestor) missing or not loaded — nothing to update.
          if (depth < parts.length) return state
          const sorted = [...children].sort((a, b) => {
            if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
            return a.name.localeCompare(b.name)
          })
          node.children = sorted
          node.hasChildren = sorted.length > 0
          return { fileTree: root }
        })
      },

      markModified(path) {
        set((state) => {
          const buf = state.buffers[path]
          if (!buf || buf.kind === 'extension') return state
          const modifiedPaths = new Set(state.modifiedPaths)
          modifiedPaths.add(path)
          const buffers = { ...state.buffers, [path]: { ...buf, modified: true } }
          const next = { ...state, buffers, modifiedPaths }
          return { buffers, modifiedPaths, ...deriveActiveView(next) }
        })
      },

      clearModified(path) {
        set((state) => {
          const buf = state.buffers[path]
          if (!buf) return state
          const modifiedPaths = new Set(state.modifiedPaths)
          modifiedPaths.delete(path)
          const buffers = { ...state.buffers, [path]: { ...buf, modified: false } }
          const next = { ...state, buffers, modifiedPaths }
          return { buffers, modifiedPaths, ...deriveActiveView(next) }
        })
      },

      markSaved(path, mtime) {
        set((state) => {
          const buf = state.buffers[path]
          if (!buf) return state
          const modifiedPaths = new Set(state.modifiedPaths)
          modifiedPaths.delete(path)
          const buffers = { ...state.buffers, [path]: { ...buf, originalContent: buf.content, modified: false, mtime: mtime ?? buf.mtime } }
          const next = { ...state, buffers, modifiedPaths }
          return { buffers, modifiedPaths, ...deriveActiveView(next) }
        })
      },

      setRejectedFile(path) {
        set({ rejectedFile: path })
      },

      setBottomTab(tab) {
        if (typeof window !== 'undefined') {
          localStorage.setItem('halo_bottom_tab', tab)
        }
        set({ bottomTab: tab })
      },

      pendingTerminalCwd: null,
      requestTerminalSpawn(cwd) {
        set({ pendingTerminalCwd: cwd })
      },
      consumeTerminalSpawn() {
        const cur = get().pendingTerminalCwd
        if (cur != null) set({ pendingTerminalCwd: null })
        return cur
      },

      toggleMaximized() {
        set((state) => {
          const next = !state.maximized
          if (typeof window !== 'undefined') {
            localStorage.setItem('halo_editor_maximized', String(next))
          }
          return { maximized: next }
        })
      },

      setMaximized(value) {
        if (typeof window !== 'undefined') {
          localStorage.setItem('halo_editor_maximized', String(value))
        }
        set({ maximized: value })
      },

      setBottomFloating(value) {
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('halo_bottom_floating', String(value))
        }
        set({ bottomFloating: value })
      },

      setBottomMaximized(value) {
        if (typeof window !== 'undefined') {
          localStorage.setItem('halo_bottom_maximized', String(value))
        }
        set({ bottomMaximized: value })
      },

      requestReveal(path, line, column) {
        set({ pendingReveal: { path, line, column } })
      },

      clearReveal() {
        if (get().pendingReveal) set({ pendingReveal: null })
      },

      setBottomSplit(value) {
        writePref('halo_bottom_split', String(value))
        set({ bottomSplit: value })
      },

      setExplorerLayout(value) {
        writePref('halo_explorer_layout', value)
        set({ explorerLayout: value })
      },

      loadLayoutPrefs() {
        set(readLayoutPrefs())
      },

      setBottomFloatRect(rect) {
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('halo_bottom_float_rect', JSON.stringify(rect))
        }
        set({ bottomFloatRect: rect })
      },

      insertFileNode(relativePath, nodeType = 'file') {
        set((state) => {
          if (!state.fileTree) return state
          const parts = relativePath.split('/').filter(Boolean)
          if (parts.length === 0) return state
          const parentParts = parts.slice(0, -1)
          const { root, node, depth } = cloneDirPath(state.fileTree, parentParts)
          // Walk stopped before the parent: either an unloaded dir (children
          // never fetched — flip hasChildren so the expand chevron appears) or
          // a genuinely missing path (no-op; return state so subscribers skip).
          if (depth < parentParts.length || node.children === undefined) {
            if (node.children === undefined && node.hasChildren !== true) {
              node.hasChildren = true
              return { fileTree: root }
            }
            return state
          }
          const name = parts[parts.length - 1]
          if (node.children.some((c) => c.name === name)) return state
          const newNode: FileTreeNode = nodeType === 'directory'
            ? { name, path: relativePath, type: 'directory', hasChildren: false, children: [] }
            : { name, path: relativePath, type: 'file' }
          node.children.push(newNode)
          node.children.sort((a, b) => {
            if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
            return a.name.localeCompare(b.name)
          })
          return { fileTree: root }
        })
      },

      removeFileNode(relativePath) {
        set((state) => {
          if (!state.fileTree) return state
          const parts = relativePath.split('/').filter(Boolean)
          if (parts.length === 0) return state
          const parentParts = parts.slice(0, -1)
          const { root, node, depth } = cloneDirPath(state.fileTree, parentParts)
          if (depth < parentParts.length || !node.children) return state
          const targetName = parts[parts.length - 1]
          const idx = node.children.findIndex((c) => c.name === targetName)
          if (idx === -1) return state
          node.children.splice(idx, 1)
          return { fileTree: root }
        })
      },

      async checkAndRefresh(path, diskMtime, fetchContent) {
        const buf = get().buffers[path]
        if (!buf || buf.preview) return false
        if (buf.mtime && diskMtime <= buf.mtime) return false
        if (buf.modified) return false
        const data = (await fetchContent()) as { content: string; modifiedAt: number; size?: number; createdAt?: number }
        set((state) => {
          const cur = state.buffers[path]
          if (!cur) return state
          // Re-check after the await: the user may have started typing during
          // the fetch window — overwriting now would silently drop their edit.
          if (cur.modified) return state
          const buffers = { ...state.buffers, [path]: { ...cur, content: data.content, originalContent: data.content, mtime: data.modifiedAt, size: data.size ?? cur.size, createdAt: data.createdAt ?? cur.createdAt } }
          const next = { ...state, buffers }
          return { buffers, ...deriveActiveView(next) }
        })
        return true
      },

      refreshPreview(path, diskMtime, size) {
        set((state) => {
          const cur = state.buffers[path]
          if (!cur?.preview || (cur.mtime && diskMtime <= cur.mtime)) return state
          const buffers = { ...state.buffers, [path]: { ...cur, mtime: diskMtime, size } }
          return { buffers, ...deriveActiveView({ ...state, buffers }) }
        })
      },
    }
  })
}

export type EditorStoreApi = ReturnType<typeof createEditorStore>

/** Default singleton — backs the main Explorer workspace. */
export const useEditorStore: EditorStoreApi = createEditorStore()

const EditorStoreContext = createContext<EditorStoreApi | null>(null)

export function EditorStoreProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<EditorStoreApi | null>(null)
  // Lazy one-time ref init (React's documented "avoid recreating ref contents"
  // pattern). The render-time read/write is safe: written once when null, then
  // idempotent. react-hooks/refs flags it conservatively.
  // eslint-disable-next-line react-hooks/refs
  if (!storeRef.current) storeRef.current = createEditorStore()
  // A scoped store dies with its provider (skill/agent switch remounts via
  // `key`), but Monaco models are page-global — release the ones its buffers
  // were holding, or every skill ever opened keeps its models until reload.
  useEffect(() => {
    const store = storeRef.current!
    return () => {
      const s = store.getState()
      disposeMonacoModels(s.modelPathPrefix, Object.keys(s.buffers))
    }
  }, [])
  // eslint-disable-next-line react-hooks/refs
  return createElement(EditorStoreContext.Provider, { value: storeRef.current }, children)
}

export function useScopedEditorStore(): EditorStoreApi {
  const ctx = useContext(EditorStoreContext)
  return ctx ?? useEditorStore
}

'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Download, Pencil, Trash2, FilePlus, FolderPlus, Terminal, SplitSquareHorizontal, FolderOpen, FolderSearch, ExternalLink } from 'lucide-react'
import { isBundleName } from '@/features/editor/previews/registry'
import { useT } from '@/shared/i18n'

export interface ContextMenuAction {
  type: 'download' | 'rename' | 'delete' | 'new-file' | 'new-folder' | 'open-terminal' | 'open-to-side' | 'open-as-workspace' | 'reveal-in-file-manager' | 'open-with-default-app'
  path: string
  isDir: boolean
  /** For bulk operations — all selected paths */
  paths?: string[]
}

interface FileContextMenuProps {
  x: number
  y: number
  path: string
  name: string
  isDir: boolean
  /** Number of selected items (for bulk operations) */
  selectedCount?: number
  onAction: (action: ContextMenuAction) => void
  onClose: () => void
}

export function FileContextMenu({ x, y, path, name, isDir, selectedCount, onAction, onClose }: FileContextMenuProps) {
  const t = useT()
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [onClose])

  // Clamp into viewport after measuring rendered size — without this the
  // bottom items (Rename / Delete) get clipped when right-clicking near the
  // window edge.
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 4
    const vw = window.innerWidth
    const vh = window.innerHeight
    const nx = x + rect.width + margin > vw ? Math.max(margin, vw - rect.width - margin) : x
    const ny = y + rect.height + margin > vh ? Math.max(margin, vh - rect.height - margin) : y
    if (nx !== pos.x || ny !== pos.y) setPos({ x: nx, y: ny })
  }, [x, y, pos.x, pos.y])

  const style: React.CSSProperties = {
    position: 'fixed',
    left: pos.x,
    top: pos.y,
    zIndex: 9999,
  }

  const isBulk = selectedCount !== undefined && selectedCount > 1

  // Bulk mode: download (one zip of the selection) and delete
  if (isBulk) {
    return (
      <div data-ui="menu" ref={menuRef} style={style} className="min-w-[140px] rounded-md border border-[var(--border)] bg-[var(--card)] py-1 shadow-lg">
        <div className="truncate border-b border-[var(--border)] px-3 py-1.5 text-[10px] text-[var(--muted-foreground)]">
          {t('explorer.menu.selectedItems', { n: selectedCount })}
        </div>
        <button
          onClick={() => {
            onAction({ type: 'download', path, isDir })
            onClose()
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-xs text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
        >
          <Download className="h-3.5 w-3.5" />
          {t('explorer.menu.downloadItems', { n: selectedCount })}
        </button>
        <button
          onClick={() => {
            onAction({ type: 'delete', path, isDir })
            onClose()
          }}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-xs text-red-400 transition-colors hover:bg-[var(--secondary)] hover:text-red-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t('explorer.menu.deleteItems', { n: selectedCount })}
        </button>
      </div>
    )
  }

  // Single-item mode. Workspace root (path === '' + isDir) gets the "create"
  // actions plus Download (the whole workspace as a zip) — rename / delete
  // don't apply at that scope.
  const isRoot = path === '' && isDir
  // Desktop-shell only: the reveal-in-file-manager item needs the native shell,
  // exposed by preload as `window.haloReveal`. Undefined in a plain browser →
  // item hidden (same gating pattern as the pin button / capture bridge).
  const bridge = typeof window !== 'undefined' ? (window as unknown as { haloReveal?: { open?: unknown } }).haloReveal : undefined
  const showReveal = !!bridge
  // Open with Default App: files only (Reveal already opens a folder itself),
  // gated on `open` — an older desktop shell's bridge has only `reveal`.
  const showOpenDefault = !isDir && !!bridge?.open
  const items: Array<{ icon: typeof Download; label: string; type: ContextMenuAction['type']; danger?: boolean; separatorAfter?: boolean }> = isRoot
    ? [
        { icon: FilePlus, label: t('explorer.menu.newFile'), type: 'new-file' },
        { icon: FolderPlus, label: t('explorer.menu.newFolder'), type: 'new-folder' },
        { icon: Terminal, label: t('explorer.menu.openTerminal'), type: 'open-terminal' },
        ...(showReveal ? [{ icon: FolderSearch, label: t('explorer.menu.reveal'), type: 'reveal-in-file-manager' as const }] : []),
        { icon: Download, label: t('editor.download'), type: 'download' },
      ]
    : [
        { icon: FilePlus, label: t('explorer.menu.newFile'), type: 'new-file', separatorAfter: false },
        { icon: FolderPlus, label: t('explorer.menu.newFolder'), type: 'new-folder', separatorAfter: false },
        { icon: Terminal, label: t('explorer.menu.openTerminal'), type: 'open-terminal', separatorAfter: !showReveal },
        ...(showReveal ? [{ icon: FolderSearch, label: t('explorer.menu.reveal'), type: 'reveal-in-file-manager' as const, separatorAfter: !showOpenDefault }] : []),
        ...(showOpenDefault ? [{ icon: ExternalLink, label: t('explorer.menu.openDefault'), type: 'open-with-default-app' as const, separatorAfter: true }] : []),
        ...(!isDir
          ? [
              { icon: SplitSquareHorizontal, label: t('explorer.menu.openToSide'), type: 'open-to-side' as const, separatorAfter: false },
              { icon: Download, label: t('editor.download'), type: 'download' as const },
            ]
          // A bundle directory opens like a file, so it can open to the side too.
          // Every folder downloads as a zip (estimate + confirm first).
          : [
              ...(isBundleName(name) ? [{ icon: SplitSquareHorizontal, label: t('explorer.menu.openToSide'), type: 'open-to-side' as const }] : []),
              { icon: Download, label: t('editor.download'), type: 'download' as const },
            ]),
        { icon: Pencil, label: t('explorer.menu.rename'), type: 'rename' },
        { icon: Trash2, label: t('explorer.menu.delete'), type: 'delete', danger: true, separatorAfter: isDir },
        ...(isDir
          ? [{ icon: FolderOpen, label: t('explorer.menu.openAsWorkspace'), type: 'open-as-workspace' as const }]
          : []),
      ]

  return (
    <div data-ui="menu" ref={menuRef} style={style} className="min-w-[140px] rounded-md border border-[var(--border)] bg-[var(--card)] py-1 shadow-lg">
      <div className="truncate border-b border-[var(--border)] px-3 py-1.5 text-[10px] text-[var(--muted-foreground)]">
        {name}
      </div>
      {items.map((item) => {
        const Icon = item.icon
        return (
          <div key={item.type}>
            <button
              onClick={() => {
                onAction({ type: item.type, path, isDir })
                onClose()
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors hover:bg-[var(--secondary)] ${
                item.danger ? 'text-red-400 hover:text-red-300' : 'text-[var(--foreground)]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
            {item.separatorAfter && <div className="my-1 border-t border-[var(--border)]" />}
          </div>
        )
      })}
    </div>
  )
}

'use client'

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelGroupHandle, type PanelResizeHandleProps } from 'react-resizable-panels'
import { EditorPanel } from '@/features/editor/editor-panel'
import { activityEntries, currentPlatform, loadExtensions, useRegistryVersion } from '@/features/editor/previews/registry'
import { ExtensionActivityIcon, ExtensionActivityPanel } from '@/features/workspace/extension-activity-panel'
import { activityDescription, activityTabId, activityTitle, isActivityTabId, type ActivityTabId } from '@/features/workspace/extension-activity-logic'
import { BottomPanel } from '@/features/workspace/bottom-panel'
import { FloatingBottomPanel } from '@/features/workspace/floating-bottom-panel'
import { QuickOpen } from '@/features/explorer/quick-open'
import { ExplorerSidebar } from '@/features/explorer/explorer-sidebar'
import { AgentSessionsSidebar } from '@/features/agents/agent-sessions-sidebar'
import { AgentManagementMain } from '@/features/agents/agent-management-main'
import { SkillsSidebar } from '@/features/skills/skills-sidebar'
import { SkillsMain } from '@/features/skills/skills-main'
import { SessionChatPanel } from '@/features/agents/session-chat-panel'
import { useProjectStore } from '@/shared/stores/project-store'
import { useChatStore, onTurnSettled } from '@/features/chat/chat-store'
import { openTab, restoreTabs } from '@/features/chat/chat-tabs'
import { CanvasVisible } from '@/features/extensions/canvas-panel'
import { ExtensionNoticeQueue } from '@/features/extensions/notice-queue'
import { isCanvasView, PENDING_CANVAS_KEY, type CanvasView } from '@/features/extensions/canvas-logic'
import { useFaceOn } from '@/features/editor/face-store'
import { exitImmersive, isImmersive, useImmersive } from '@/features/editor/immersive'
import { listedSessionTitle } from '@/features/chat/session-list'
import { useEditorStore } from '@/shared/stores/editor-store'
import { seedPrefs } from '@/shared/workspace-pref'
import { loadFileTree } from '@/features/explorer/use-file-tree'
import { addRecentWorkspace } from '@/features/explorer/use-recent-workspaces'
import { migrateWorkspaceUiState } from './workspace-storage'
import { canvasHasTabs, hasSavedTabs } from './canvas-tabs'
import { readSplit, saveSplit, type SplitId } from './panel-split'
import { toggleCanvasWindow, useCanvasWindow } from './canvas-window'
import { isCanvasShortcut } from './canvas-window-logic'
import { HostWindow } from '@/shared/host-window'
import { IS_MAC } from '@/features/terminal/terminal-clipboard'
import { useGitDecorationsSync, useIsRepo } from '@/features/explorer/git-decorations'
import { api } from '@/shared/api-client'
import { getLanguageFromPath, cn, confirmAction } from '@/shared/utils'
import { SettingsMain } from '@/features/settings/settings-main'
import { ChannelsSidebar } from '@/features/channels/channels-sidebar'
import { ChannelsMain } from '@/features/channels/channels-main'
import { EvolutionMain } from '@/features/evolution/evolution-main'
import { EvolutionSidebar } from '@/features/evolution/evolution-sidebar'
import { CronMain } from '@/features/cron/cron-main'
import { CronSidebar } from '@/features/cron/cron-sidebar'
import { SourceControlSidebar } from '@/features/source-control/source-control-sidebar'
import { SourceControlMain } from '@/features/source-control/source-control-main'
import { QuickToggles, useQuickToggleItems } from '@/features/workspace/quick-toggles'
import { MobileShell, type MobileEntry } from '@/features/workspace/mobile-shell'
import { isMobileViewport, useIsMobile } from '@/shared/use-is-mobile'
import { HoverTip } from '@/shared/components/hover-tip'
import { FolderTree, Bot, MessageSquare, Settings2, Zap, MessageCircle, Sparkles, Clock, GitBranch, SquareTerminal } from 'lucide-react'
import { useI18n } from '@/shared/i18n'
import { envBadgeTitlePrefix } from '@/shared/env-badge'
import type { LinkState } from '@/shared/use-websocket'

/** Built-in tabs, plus `ext:<id>` = an extension's activity-bar page (no sidebar). */
type SidebarTab = 'explorer' | 'source-control' | 'sessions' | 'management' | 'skills' | 'channels' | 'evolution' | 'cron' | 'settings' | ActivityTabId

const TABS_WITH_SIDEBAR: SidebarTab[] = ['explorer', 'source-control', 'sessions', 'skills', 'channels', 'evolution', 'cron']

// Short two-note "ding-dong" chime synthesized on the fly, so there's no audio
// file to bundle/serve. Reuses one lazily-created AudioContext (browsers cap the
// number of live contexts). No-op if WebAudio is unavailable or blocked.
let chimeCtx: AudioContext | null = null
function playChime() {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return
    if (!chimeCtx) chimeCtx = new Ctor()
    const ctx = chimeCtx
    // Autoplay policy can leave the context suspended until a gesture; the notify
    // toggle click already unlocked it, but resume() is harmless if already running.
    void ctx.resume()
    const now = ctx.currentTime
    ;[[880, 0], [1174.66, 0.15]].forEach(([freq, at]) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      // Quick attack, gentle decay — a soft bell, not a beep.
      gain.gain.setValueAtTime(0.0001, now + at)
      gain.gain.exponentialRampToValueAtTime(0.2, now + at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.35)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now + at)
      osc.stop(now + at + 0.4)
    })
  } catch { /* WebAudio unavailable/blocked — no sound, no crash */ }
}

interface WorkspaceLayoutProps {
  linkState: LinkState
}

export function WorkspaceLayout({ linkState }: WorkspaceLayoutProps) {
  const { t, lang } = useI18n()
  const activeProject = useProjectStore((s) => s.activeProject)
  const openFolder = useProjectStore((s) => s.openFolder)
  // Busy/idle of the chat tab on screen, for the dynamic window title below.
  const isStreaming = useChatStore((s) => s.isStreaming)
  const [activeTab, setActiveTab] = useState<SidebarTab>(() => {
    if (typeof window === 'undefined') return 'explorer'
    return (localStorage.getItem('halo_sidebar_tab') as SidebarTab) || 'explorer'
  })
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window === 'undefined') return true
    return localStorage.getItem('halo_sidebar_open') !== 'false'
  })
  // Sessions mounts on first open, then stays (CSS-hidden like Explorer) so
  // its viewed-session cache and reading positions survive tab switches.
  const [sessionsMounted, setSessionsMounted] = useState(activeTab === 'sessions')
  if (activeTab === 'sessions' && !sessionsMounted) setSessionsMounted(true)
  const [pathInput, setPathInput] = useState('')
  const [quickOpenIn, setQuickOpenIn] = useState<Window | null>(null)

  // Quick toggles (network / notify-on-finish / pin / keep-awake) — one list
  // drives the activity-bar entry's status segments, panel rows and tooltip.
  const { items: quickToggleItems, notifyOnFinish } = useQuickToggleItems(linkState)

  // Dynamic window title, driven by the busy state of the chat tab on screen.
  // Runs in every environment — document.title is harmless in a plain browser
  // (the tab label just tracks agent state too).
  useEffect(() => {
    const name = activeProject?.name
    // No workspace open → bare "Halo"; otherwise prefix a solid dot while busy.
    // em dash (U+2014) matches the desktop window/title style. The env-badge
    // prefix ("[DEV] ") must be re-stamped here — this rewrite would
    // otherwise clobber what applyEnvBadge put on the initial title.
    document.title = envBadgeTitlePrefix() + (name ? `${isStreaming ? '● ' : ''}Halo — ${name}` : 'Halo')
  }, [isStreaming, activeProject?.name])

  // "Agent replied" toast over an immersive viewer (filled by the effect
  // below). Newest session first; `title` belongs to sessionIds[0]. Gone
  // with immersive, and ~8s after the latest reply.
  const canvasWindow = useCanvasWindow((s) => s.win)
  const canvasNotice = useCanvasWindow((s) => s.notice)
  const immersive = useImmersive() && !canvasWindow
  const [replyToast, setReplyToast] = useState<{ sessionIds: string[]; title?: string } | null>(null)
  if (!immersive && replyToast) setReplyToast(null)
  useEffect(() => {
    if (!replyToast) return
    const timer = setTimeout(() => setReplyToast(null), 8000)
    return () => clearTimeout(timer)
  }, [replyToast])
  const backToChat = (sessionId: string) => {
    setReplyToast(null)
    exitImmersive({ refocus: false })
    if (useCanvasWindow.getState().win) window.focus()
    openTab(sessionId)
    useEditorStore.getState().setBottomTab('chat')
    // The exact chat must be visible, including the phone's separate Chat tab.
    window.dispatchEvent(new CustomEvent('halo:navigate', { detail: { tab: 'explorer' } }))
    // After the un-maximized layout has painted the docked / floating chat.
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('halo:focus-chat-input')))
  }

  // Finished-notification: any loaded chat tab's root turn settling — on
  // screen or in the background. onTurnSettled only reports a completion
  // action's busy→idle edge on a live store, so tab switches, snapshot
  // replays and released / disposed tabs never ring. The notification fires
  // through the desktop bridge or the Web Notification API, whichever exists.
  useEffect(() => {
    if (!notifyOnFinish) return
    return onTurnSettled((store) => {
      // Sound plays regardless of focus — the whole point is an audible cue even
      // when you're looking at the tab (a native banner would be noise there, so
      // that still waits for blur below). Self-synthesized so there's no audio
      // asset to bundle; browsers/Electron gate WebAudio behind a prior user
      // gesture, which the notify toggle click already satisfied.
      playChime()
      const sid = store.getState().sessionId
      const sessionTitle = sid ? listedSessionTitle(sid) : undefined
      // Immersive viewer covers the chat — say so in-page (the native banner
      // below waits for blur, and the title dot is off-screen too).
      if (sid && isImmersive()) {
        setReplyToast((prev) => ({ sessionIds: [sid, ...(prev?.sessionIds ?? []).filter((s) => s !== sid)], title: sessionTitle }))
      }
      if (document.hasFocus()) return
      const name = activeProject?.name
      const title = name ? `Halo — ${name}` : 'Halo'
      const body = sessionTitle ? t('status.notifyBodySession', { title: sessionTitle }) : t('status.notifyBody')
      const notify = (window as unknown as {
        haloNotify?: { notify: (p: { title: string; body: string }) => void }
      }).haloNotify
      if (notify) {
        // Desktop: native banner + Dock/taskbar attention via the main process.
        notify.notify({ title, body })
      } else if ('Notification' in window && Notification.permission === 'granted') {
        // Browser: raise a Web Notification; clicking it refocuses this tab.
        const n = new Notification(title, { body })
        n.onclick = () => { window.focus(); n.close() }
      }
    })
  }, [notifyOnFinish, activeProject?.name, t])

  // Nothing is drawn until the workspace is known (or none could be opened):
  // layout and widths are its own, and would jump if drawn before.
  const [openFailed, setOpenFailed] = useState(false)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const folder = params.get('folder')

    const resolveAndOpen = async (target: string, writeUrl: boolean) => {
      try {
        const ws = await api.fs.resolveWorkspace(target)
        migrateWorkspaceUiState(ws.requestedPath ?? target, ws.path)
        seedPrefs(ws.path)
        openFolder(ws.path, ws.id)
        useEditorStore.getState().loadLayoutPrefs()
        setPathInput(ws.path)
        loadFileTree(ws.path)
        // Remember the opened folder so a launch without ?folder (the desktop
        // app's normal case) reopens here instead of bouncing to home.
        try { localStorage.setItem('halo_last_folder', ws.path) } catch { /* ignore */ }
        // Record in the recent-workspaces MRU list (dropdown in the Explorer path
        // input). Written here — the single point every successful switch funnels
        // through (URL ?folder, restored last-folder, and openFolderPath's post-reload
        // resolve) — so only validated paths land, in canonical (resolved) form.
        addRecentWorkspace(ws.path)
        if (writeUrl || ws.path !== target) {
          const url = new URL(window.location.href)
          url.searchParams.set('folder', ws.path)
          window.history.replaceState({}, '', url.toString())
        }
      } catch (err) {
        console.error('[Workspace] Failed to resolve workspace:', err)
        return false
      }
      return true
    }

    if (folder) {
      resolveAndOpen(folder, false).then((ok) => { if (!ok) setOpenFailed(true) })
    } else {
      // No folder in URL — reopen the last folder, falling back to home if
      // there's none stored or it no longer resolves (e.g. the dir was moved).
      const last = (() => { try { return localStorage.getItem('halo_last_folder') } catch { return null } })()
      const openHome = () => api.fs.home().then(({ home }) => resolveAndOpen(home, true)).catch((err) => {
        console.error('[Workspace] Failed to resolve home dir:', err)
        return false
      }).then((ok) => { if (!ok) setOpenFailed(true) })
      if (last) {
        resolveAndOpen(last, true).then((ok) => { if (!ok) openHome() })
      } else {
        openHome()
      }
    }
  }, [])

  // Seed the preview registry with the installed canvas extensions once per
  // page (server-global, not per workspace); `extension:changed` frames keep
  // it current from here on (ws-handlers/state-handlers). Kicked off here so
  // it runs alongside the workspace resolve — the editor's preview/text
  // routing awaits the same request. `extensionsLoaded` gates the
  // extension-tab fallback below (a restored `ext:<id>` must not be dropped
  // while the list is still in flight).
  const [extensionsLoaded, setExtensionsLoaded] = useState(false)
  useEffect(() => {
    void loadExtensions().then(() => setExtensionsLoaded(true))
  }, [])

  // Warn before closing/refreshing the page — but not for deliberate
  // workspace jumps: openFolderPath confirms unsaved edits itself (and only
  // when there are any), so the generic leave-site dialog on top of that
  // would be a second, redundant prompt on every switch.
  const suppressUnloadWarning = useRef(false)
  useEffect(() => {
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      if (suppressUnloadWarning.current) return
      // The desktop shell answers every blocked unload with a native confirm,
      // so block there only when something would be lost (unsaved / busy
      // tab); browsers keep the always-on generic leave-site prompt.
      if (currentPlatform() !== 'web' && useEditorStore.getState().modifiedPaths.size === 0) return
      e.preventDefault()
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [])

  // Close the active editor tab (confirming unsaved changes); returns false
  // when there was no tab to close. Shared by Alt+W (browser) and the desktop
  // shell's Cmd/Ctrl+W bridge.
  const closeActiveTab = useCallback((): boolean => {
    const store = useEditorStore.getState()
    const activeTab = store.groups[store.activeGroupIdx]?.activeTab
    if (!activeTab) return false
    const tab = store.tabs.find((t) => t.path === activeTab)
    // confirmAction is async (Electron can't block on a native dialog);
    // callers run in a sync keyboard path, so defer confirm + close into a
    // microtask.
    void (async () => {
      if (tab?.modified) {
        if (!(await confirmAction(t('editor.confirmCloseDirty', { name: tab.path.split('/').pop() ?? '' })))) return
      }
      store.closeTab(activeTab)
    })()
    return true
  }, [t])

  // Global keyboard shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const from = e.view ?? window
      // Ctrl/Cmd + Enter → canvas to a second window; back from either one
      if (isCanvasShortcut(e, IS_MAC) && (canvasWindow || (activeTab === 'explorer' && !isMobileViewport()))) {
        e.preventDefault()
        e.stopPropagation()
        // After this event: while one with Ctrl / Cmd held is being handled,
        // Chromium turns window.open() into a background tab.
        setTimeout(() => toggleCanvasWindow(from), 0)
        return
      }
      // Ctrl/Cmd + P → Quick Open
      if ((e.metaKey || e.ctrlKey) && e.key === 'p') {
        e.preventDefault()
        setQuickOpenIn((v) => (v ? null : from))
      }
      // Ctrl/Cmd + ` → Switch to terminal tab (no-op in split view: both show)
      if ((e.metaKey || e.ctrlKey) && e.key === '`') {
        e.preventDefault()
        const store = useEditorStore.getState()
        if (!store.bottomSplit) store.setBottomTab(store.bottomTab === 'terminal' ? 'chat' : 'terminal')
      }
      // Alt/Option + W → Close active editor tab (Cmd+W can't be overridden
      // in browsers). Match on e.code (physical key): on macOS Option+W types
      // '∑', so an e.key === 'w' check never fires there.
      if (e.altKey && e.code === 'KeyW' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        closeActiveTab()
      }
    }
    // Use capture phase to intercept Cmd+W before Monaco or browser handles it
    const windows = [window, ...(canvasWindow ? [canvasWindow] : [])]
    for (const w of windows) w.addEventListener('keydown', handleKeyDown, true)
    return () => { for (const w of windows) w.removeEventListener('keydown', handleKeyDown, true) }
  }, [closeActiveTab, canvasWindow, activeTab])

  // A Quick Open left open in the second window goes away with it.
  useEffect(() => {
    if (!canvasWindow) setQuickOpenIn((v) => (v === window ? v : null))
  }, [canvasWindow])

  // Desktop shell Cmd/Ctrl+W: main.cjs swallows the native accelerator in
  // before-input-event and forwards over IPC (window.haloCloseShortcut,
  // preload-injected). Close the active editor tab; with none open, restore
  // the platform-standard meaning and close the window. Undefined in a plain
  // browser — there Alt+W applies (browsers reserve Cmd+W for the tab).
  useEffect(() => {
    const bridge = (window as unknown as {
      haloCloseShortcut?: { onTrigger: (fn: (fromCanvas?: boolean) => void) => void; closeWindow: () => void }
    }).haloCloseShortcut
    if (!bridge) return
    bridge.onTrigger((fromCanvas) => {
      if (closeActiveTab()) return
      const { win } = useCanvasWindow.getState()
      if (fromCanvas && win) toggleCanvasWindow(win)
      else bridge.closeWindow()
    })
  }, [closeActiveTab])

  // ESC exits editor maximize — skip when focus is in Monaco / inputs / QuickOpen so they can handle ESC first
  useEffect(() => {
    const win = canvasWindow ?? window
    function handleEsc(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      if (!useEditorStore.getState().maximized) return
      const el = win.document.activeElement as HTMLElement | null
      if (el) {
        const tag = el.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable) return
        if (el.closest('.monaco-editor')) return
      }
      if (quickOpenIn) return
      useEditorStore.getState().setMaximized(false)
    }
    win.addEventListener('keydown', handleEsc)
    return () => win.removeEventListener('keydown', handleEsc)
  }, [quickOpenIn, canvasWindow])

  // Listen for cross-component navigation events (e.g. "Test" button in agent management)
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail?.tab) return
      // When bottom panel is floating, Chat is already globally visible — skip the auto-jump to explorer.
      // `force`: the canvas itself must show (chat path link opened a file).
      const { bottomFloating } = useEditorStore.getState()
      if (bottomFloating && detail.tab === 'explorer' && !detail.force) return
      setActiveTab(detail.tab as SidebarTab)
      // `sidebar: false` (path link opened a file) leaves a closed sidebar closed.
      if (detail.sidebar !== false) setSidebarOpen(true)
    }
    window.addEventListener('halo:navigate', handler)
    return () => window.removeEventListener('halo:navigate', handler)
  }, [])

  // "Open as Workspace" from the file-tree context menu — switch the active
  // workspace to the right-clicked folder. openFolderPath has no state deps
  // (validate → persist → reload), so binding once with [] is safe.
  useEffect(() => {
    const handler = (e: Event) => {
      const path = (e as CustomEvent).detail?.path
      if (path) openFolderPath(path)
    }
    window.addEventListener('halo:open-workspace', handler)
    return () => window.removeEventListener('halo:open-workspace', handler)
  }, [])

  // Notice attribution and Canvas context, never the currently focused chat.
  useEffect(() => {
    const navigate = (event: Event) => {
      const view = (event as CustomEvent<CanvasView>).detail
      if (!view || !isCanvasView(view, view.projectId)) return
      const chat = event.type === 'halo:extension-chat'
      if (useProjectStore.getState().activeProject?.id !== view.projectId) {
        void openFolderPath(view.projectId, { view, chat })
        return
      }
      exitImmersive({ refocus: false })
      useEditorStore.getState().setMaximized(false)
      restoreTabs(view.projectId)
      if (view.sessionId) openTab(view.sessionId)
      if (chat) {
        if (view.sessionId) backToChat(view.sessionId)
      } else {
        useEditorStore.getState().setBottomMaximized(false)
        window.dispatchEvent(new CustomEvent('halo:canvas-ready-open', { detail: view }))
        window.dispatchEvent(new CustomEvent('halo:navigate', { detail: { tab: 'explorer', force: true, sidebar: false } }))
      }
    }
    window.addEventListener('halo:extension-canvas', navigate)
    window.addEventListener('halo:extension-chat', navigate)
    return () => {
      window.removeEventListener('halo:extension-canvas', navigate)
      window.removeEventListener('halo:extension-chat', navigate)
    }
  }, [])

  // Persist sidebar state to localStorage
  useEffect(() => {
    localStorage.setItem('halo_sidebar_tab', activeTab)
    localStorage.setItem('halo_sidebar_open', String(sidebarOpen))
  }, [activeTab, sidebarOpen])

  function handleTabClick(tab: SidebarTab) {
    // Switching activity tab always exits editor maximize (the maximize button lives in Explorer only)
    if (useEditorStore.getState().maximized) useEditorStore.getState().setMaximized(false)
    if (activeTab === tab && sidebarOpen) {
      setSidebarOpen(false)
    } else {
      setActiveTab(tab)
      setSidebarOpen(true)
    }
  }

  // One jump at a time: a second call (Enter auto-repeat / double-fire,
  // double-click on a recent entry) while the first is validating or already
  // navigating would run the whole confirm→reload sequence again, stacking
  // dialogs. Never reset on the success path — the page is about to unload.
  const workspaceJumpInFlight = useRef(false)
  async function openFolderPath(target: string, canvas?: { view: CanvasView; chat: boolean }) {
    const path = target.trim()
    if (!path) return
    if (workspaceJumpInFlight.current) return
    workspaceJumpInFlight.current = true
    try {
      const res = await api.fs.exists(path)
      if (!res.exists || !res.isDirectory) {
        window.alert(t('workspace.notFound', { path }))
        workspaceJumpInFlight.current = false
        return
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : t('workspace.checkFailed'))
      workspaceJumpInFlight.current = false
      return
    }
    // Deliberate navigation: confirm unsaved edits explicitly (only when any
    // exist), then suppress the generic leave-site warning — without this the
    // browser's beforeunload dialog fires on every switch, unsaved or not.
    const dirty = Object.values(useEditorStore.getState().buffers).filter((t) => t.modified)
    if (dirty.length > 0) {
      const names = dirty.map((t) => t.path.split('/').pop()).join(', ')
      if (!(await confirmAction(t('workspace.confirmSwitchDirty', { names })))) {
        workspaceJumpInFlight.current = false
        return
      }
    }
    if (canvas) sessionStorage.setItem(PENDING_CANVAS_KEY, JSON.stringify(canvas))
    suppressUnloadWarning.current = true
    // Remember this as the last folder BEFORE the reload, so a later launch
    // without ?folder (the desktop app's normal case) reopens here. Without
    // this, switching workspaces via this path never updated halo_last_folder
    // (only the startup resolveAndOpen did), so the app always bounced back to
    // the previously-recorded dir / home on restart.
    try { localStorage.setItem('halo_last_folder', path) } catch { /* ignore */ }
    // Update URL and full-reload so all state (editor tabs, WS, terminal, chat)
    // starts fresh for the new workspace. Persistent data (DB, .halo/*) is
    // keyed by stable workspace id, so switching back later restores it.
    const url = new URL(window.location.href)
    url.searchParams.set('folder', path)
    window.location.href = url.toString()
  }

  function handleOpenFolder() {
    openFolderPath(pathInput)
  }

  const handleQuickOpenSelect = useCallback(
    async (filePath: string) => {
      const projectId = activeProject?.id
      if (!projectId) return
      const existing = useEditorStore.getState().tabs.find((t) => t.path === filePath)
      if (existing) {
        useEditorStore.getState().setActiveTab(filePath)
        return
      }
      try {
        const data = await api.files.read(filePath, projectId)
        const language = getLanguageFromPath(filePath)
        useEditorStore.getState().openFile(filePath, data.content, language)
      } catch (err) {
        console.error('[QuickOpen] Failed to read file:', err)
      }
    },
    [activeProject],
  )

  const tabs: { id: SidebarTab; icon: ReactNode; label: string; desc: string; position?: 'bottom' }[] = ([
    { id: 'explorer', icon: FolderTree, label: t('nav.explorer') },
    { id: 'sessions', icon: MessageSquare, label: t('nav.sessions') },
    { id: 'source-control', icon: GitBranch, label: t('nav.sourceControl') },
    { id: 'management', icon: Bot, label: t('agent.agents') },
    { id: 'skills', icon: Zap, label: t('skill.skills') },
    { id: 'channels', icon: MessageCircle, label: t('nav.channels') },
    { id: 'evolution', icon: Sparkles, label: t('evolution.title') },
    { id: 'cron', icon: Clock, label: t('nav.cron') },
    { id: 'settings', icon: Settings2, label: t('nav.settings'), position: 'bottom' },
  ] as const).map(({ icon: Icon, ...tab }) => ({ ...tab, icon: <Icon className="h-5 w-5" />, desc: t(`nav.desc.${tab.id}`) }))

  // Extension pages (manifest `activity`): after the built-in top tabs, in
  // `activityEntries` order. Re-derived on every `extension:changed` push
  // (useRegistryVersion), never polled.
  const registryVersion = useRegistryVersion()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- registryVersion is the snapshot-change signal
  const extensionPages = useMemo(() => activityEntries(), [registryVersion])
  const extensionTabs = extensionPages.map((info) => ({
    id: activityTabId(info.id), icon: <ExtensionActivityIcon info={info} />, label: activityTitle(info, lang), desc: activityDescription(info, lang),
  }))
  const activeExtension = isActivityTabId(activeTab)
    ? extensionPages.find((e) => activityTabId(e.id) === activeTab)
    : undefined

  const projectId = activeProject?.id ?? null
  // Keep the Explorer's git status decorations in sync for the active workspace.
  useGitDecorationsSync(projectId)
  // Hide the Source Control entry for non-git workspaces (spares non-developer
  // users a panel that doesn't apply). Three-state: show while 'unknown' (no
  // first-paint flicker) and when true (incl. a clean repo with no changes);
  // hide only on a confirmed non-repo. Reuses useGitDecorationsSync's status
  // call — no extra fetch.
  const isRepo = useIsRepo(projectId)

  const topTabs = tabs
    .filter((t) => t.position !== 'bottom')
    .filter((t) => t.id !== 'source-control' || isRepo !== false)
  const bottomTabs = tabs.filter((t) => t.position === 'bottom')
  // With the canvas in its own window, `maximized` is that window's business and
  // the chat stays docked: it is all there is beside the file tree.
  const maximized = useEditorStore((s) => s.maximized) && !canvasWindow
  const bottomFloating = useEditorStore((s) => s.bottomFloating) && !canvasWindow
  const bottomMaximized = useEditorStore((s) => s.bottomMaximized)
  // Explorer's sidebar follows sidebarOpen; non-Explorer tabs use sidebarOpen + their own tab-has-sidebar flag
  const explorerSidebarVisible = sidebarOpen && !maximized
  const nonExplorerHasSidebar = TABS_WITH_SIDEBAR.includes(activeTab) && sidebarOpen && activeTab !== 'explorer'
  const isExplorer = activeTab === 'explorer'

  // localStorage can restore activeTab='source-control' into a non-git
  // workspace, where the entry is now hidden — leaving the main area on the SC
  // panel with no matching activity-bar icon. Fall back to Explorer, but only
  // on a confirmed non-repo (never 'unknown', so an in-flight status check
  // can't kick the user off the tab).
  useEffect(() => {
    if (isRepo === false && activeTab === 'source-control') setActiveTab('explorer')
  }, [isRepo, activeTab])

  // Same for an extension page: a restored `ext:<id>` whose extension isn't
  // (or is no longer) listed for this platform — uninstalled while open, or
  // excluded here — falls back to Explorer. Only once the initial list is in
  // (loadExtensions, 3 s cap), so a restore never bounces the user off it.
  useEffect(() => {
    if (extensionsLoaded && isActivityTabId(activeTab) && !activeExtension) setActiveTab('explorer')
  }, [extensionsLoaded, activeTab, activeExtension])

  // Bottom panel single-render: docked / maximized / floating used to each
  // render their own <BottomPanel> at a different React-tree position, so
  // switching mode unmounted one and mounted another. TerminalPanel keeps its
  // xterm instances in a component-local ref, so every remount re-ran reattach
  // (with a 2s create-fresh fallback) and spawned duplicate PTY sessions. Fix:
  // render BottomPanel exactly ONCE into a stable detached host via a portal,
  // then physically move that host between the three slots. The portal's React
  // parent never changes, so BottomPanel/TerminalPanel mount once and persist.
  const [bottomHost] = useState(() => {
    if (typeof document === 'undefined') return null
    const el = document.createElement('div')
    el.className = 'h-full'
    return el
  })
  const bottomDragHandleRef = useRef<HTMLDivElement | null>(null)
  const pagesGroupRef = useRef<ImperativePanelGroupHandle | null>(null)
  const [dockedBottomSlot, setDockedBottomSlot] = useState<HTMLDivElement | null>(null)
  const [overlayBottomSlot, setOverlayBottomSlot] = useState<HTMLDivElement | null>(null)
  const [floatingBottomSlot, setFloatingBottomSlot] = useState<HTMLDivElement | null>(null)
  // Phone layout (< 768px): MobileShell replaces everything below; the one
  // BottomPanel moves into its slot like into any other.
  const isMobile = useIsMobile() && !canvasWindow
  const [mobileBottomSlot, setMobileBottomSlot] = useState<HTMLDivElement | null>(null)
  const activeBottomSlot = isMobile ? mobileBottomSlot : bottomFloating ? floatingBottomSlot : bottomMaximized ? overlayBottomSlot : dockedBottomSlot
  useLayoutEffect(() => {
    if (bottomHost && activeBottomSlot && bottomHost.parentElement !== activeBottomSlot) {
      activeBottomSlot.appendChild(bottomHost)
    }
  }, [bottomHost, activeBottomSlot])

  const renderTabButton = (tab: typeof tabs[number]) => {
    const isActive = activeTab === tab.id
    return (
      <HoverTip key={tab.id} title={tab.label} detail={tab.desc}>
        {(tip) => (
          <button
            {...tip}
            onClick={() => handleTabClick(tab.id)}
            aria-label={tab.label}
            data-active={isActive || undefined}
            className={cn(
              'relative flex h-12 w-full shrink-0 items-center transition-colors hover:text-[var(--foreground)]',
              isActive ? 'text-[var(--foreground)]' : 'text-[var(--muted-foreground)]',
            )}
          >
            {isActive && (
              <div className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r bg-[var(--primary)]" />
            )}
            <span data-ui="icon" className="flex w-12 shrink-0 justify-center">{tab.icon}</span>
          </button>
        )}
      </HoverTip>
    )
  }
  // modern / soft draw the selected icon as a tab joined to the sidebar card
  // on its right — only while there is one on screen (globals.css, shell
  // `data-joined`; "top" = the first icon, flush with the card's top edge).
  const navOnScreen = !maximized && (TABS_WITH_SIDEBAR.includes(activeTab) ? sidebarOpen : activeTab === 'management' || activeTab === 'settings')
  const joined = navOnScreen ? (activeTab === topTabs[0]?.id ? 'top' : 'mid') : undefined

  const bottomPortal = bottomHost && createPortal(
    <BottomPanel floating={bottomFloating} dragHandleRef={bottomDragHandleRef} />,
    bottomHost,
  )

  if (!activeProject && !openFailed) {
    // Same as the sign-in check's in app/page.tsx, which it follows.
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-sm text-[var(--muted-foreground)]">{t('common.loading')}</div>
      </div>
    )
  }

  if (isMobile) {
    const mobileEntries: MobileEntry[] = [
      ...topTabs.filter((tab) => tab.id !== 'explorer' && tab.id !== 'sessions'),
      ...extensionTabs,
      { id: 'terminal', icon: <SquareTerminal className="h-5 w-5" />, label: t('nav.terminal'), desc: t('nav.desc.terminal') },
      ...bottomTabs,
    ].map(({ id, icon, label, desc }) => ({ id, icon, label, desc }))
    return (
      <>
        <ExtensionNoticeQueue />
        <MobileShell
          entries={mobileEntries}
          extensions={extensionPages}
          quickToggles={quickToggleItems}
          projectId={projectId}
          bottomSlotRef={setMobileBottomSlot}
          explorer={<ExplorerSidebar projectId={projectId} pathInput={pathInput} onPathInputChange={setPathInput} onOpenFolder={handleOpenFolder} onOpenPath={openFolderPath} activeProject={activeProject} />}
        />
        {immersive && replyToast && (
          <div role="status" className="fixed inset-x-3 top-[max(12px,env(safe-area-inset-top))] z-[80] flex items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-sm text-[var(--foreground)] shadow-lg">
            <span className="min-w-0 flex-1 truncate">
              {replyToast.sessionIds.length > 1
                ? t('editor.immersive.repliedMany', { count: replyToast.sessionIds.length })
                : t('editor.immersive.replied', { title: replyToast.title ?? t('chat.tabs.untitled') })}
            </span>
            <button type="button" onClick={() => backToChat(replyToast.sessionIds[0])} className="shrink-0 py-1 font-medium text-[var(--primary)]">
              {t('editor.immersive.backToChat')}
            </button>
          </div>
        )}
        {bottomPortal}
      </>
    )
  }

  return (
    <div data-ui="shell" data-joined={joined} className="flex h-full">
      <ExtensionNoticeQueue />
      {/* Activity Bar — hidden when maximized. Each icon's name + description
          is its HoverTip (portalled, so the scroller below never clips it).
          The top group (built-ins + extension pages) is the one part that
          scrolls, scrollbar hidden, so a short viewport never pushes Settings
          / quick toggles off-screen; the quick-toggles popover lives in the
          bottom group, outside it (overflow would clip it). */}
      <div data-ui="activity" className={cn('flex w-12 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--card)] py-2', maximized && 'hidden')}>
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {topTabs.map(renderTabButton)}
          {extensionTabs.map(renderTabButton)}
        </div>
        {bottomTabs.map(renderTabButton)}
        {/* Network segment = the tri-state link light. Green used to mean only
            "last known state was open" — a zombie socket kept it green while
            sends vanished (see .halo/tmp/idle-reconnect-msg-loss.md). Now:
            green = inbound traffic is fresh, amber = OPEN but silent past the
            stale window (probing), red = down/reconnecting. */}
        <QuickToggles items={quickToggleItems} />
      </div>

      {/* Explorer — always mounted so CanvasPanel/Monaco/file tree survive activity-tab switches and maximize.
          Visibility controlled by CSS (hidden when not active). Maximized = covers the viewport.
          The PanelGroup stays mounted; sidebar Panel collapses to 0 when hidden to avoid remounts. */}
      <div data-ui="main" className={cn(
        'flex min-w-0 flex-1',
        !isExplorer && 'hidden',
        maximized && 'fixed inset-0 z-40 bg-[var(--background)]',
      )}>
        <ExplorerRootPanelGroup
          splitId="explorer"
          showSidebar={explorerSidebarVisible}
          sidebar={
            <ExplorerSidebar projectId={projectId} pathInput={pathInput} onPathInputChange={setPathInput} onOpenFolder={handleOpenFolder} onOpenPath={openFolderPath} activeProject={activeProject} />
          }
          main={<CanvasVisible.Provider value={isExplorer || !!canvasWindow}><ExplorerMainArea projectId={projectId} floating={bottomFloating} maximized={maximized} bottomSlotRef={setDockedBottomSlot} /></CanvasVisible.Provider>}
        />
      </div>

      {/* Sessions — kept mounted after first open, same CSS-hide scheme as Explorer. */}
      {sessionsMounted && (
        <div data-ui="main" className={cn('flex min-w-0 flex-1', (activeTab !== 'sessions' || maximized) && 'hidden')}>
          <ExplorerRootPanelGroup
            splitId="sessions"
            showSidebar={sidebarOpen}
            sidebar={<AgentSessionsSidebar />}
            main={<SessionChatPanel visible={activeTab === 'sessions' && !maximized} />}
          />
        </div>
      )}

      {/* Other tabs — keep the original conditional-render behavior (they get destroyed/rebuilt on switch) */}
      {!isExplorer && activeTab !== 'sessions' && !maximized && (
        nonExplorerHasSidebar ? (
          <PanelGroup ref={pagesGroupRef} direction="horizontal" className="flex-1" data-ui="main">
            <Panel defaultSize={readSplit('pages')[0]} minSize={15} maxSize={40}>
              <div data-ui="nav" className="h-full overflow-hidden">
                {activeTab === 'source-control' && <SourceControlSidebar />}
                {activeTab === 'skills' && <SkillsSidebar />}
                {activeTab === 'channels' && <ChannelsSidebar />}
                {activeTab === 'evolution' && <EvolutionSidebar />}
                {activeTab === 'cron' && <CronSidebar />}
              </div>
            </Panel>
            <SplitHandle splitId="pages" groupRef={pagesGroupRef} className="w-px bg-[var(--border)] hover:w-1 hover:bg-[var(--primary)] transition-colors" />
            <Panel defaultSize={readSplit('pages')[1]} minSize={40} data-ui="card">
              <NonExplorerMainArea activeTab={activeTab} />
            </Panel>
          </PanelGroup>
        ) : (
          <div data-ui="main card" className="flex-1 min-w-0 overflow-hidden">
            {activeExtension
              ? <ExtensionActivityPanel key={`${activeExtension.id}@${activeExtension.version}`} info={activeExtension} />
              : <NonExplorerMainArea activeTab={activeTab} />}
          </div>
        )
      )}

      {/* Quick Open (Ctrl+P) */}
      {quickOpenIn && createPortal(
        <HostWindow.Provider value={quickOpenIn}>
          <QuickOpen onSelect={handleQuickOpenSelect} onClose={() => setQuickOpenIn(null)} />
        </HostWindow.Provider>,
        quickOpenIn.document.body,
      )}

      {canvasNotice && createPortal(
        <div role="status" className="fixed bottom-6 left-1/2 z-[80] max-w-[min(480px,90vw)] -translate-x-1/2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-xs text-[var(--foreground)] shadow-lg">
          {t(canvasNotice.key, { name: canvasNotice.name })}
        </div>,
        canvasNotice.win.document.body,
      )}

      {/* Floating Chat + Terminal panel — the panel itself is portaled into
          this frame's slot (see bottomHost above), so floating is just another
          slot rather than a separate BottomPanel mount. */}
      {bottomFloating && (
        // Class-hidden under an immersive viewer — never unmounted (it hosts the one BottomPanel).
        <div className={immersive ? 'hidden' : 'contents'}>
          <FloatingBottomPanel slotRef={setFloatingBottomSlot} dragHandleRef={bottomDragHandleRef} />
        </div>
      )}

      {immersive && replyToast && (
        // Above the immersive overlay (explorer layer z-40), below the exit band;
        // mousedown never moves focus out of the viewer.
        <div
          role="status"
          onMouseDown={(e) => e.preventDefault()}
          className="fixed right-4 top-14 z-[80] flex max-w-[360px] items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-xs text-[var(--foreground)] shadow-lg"
        >
          <span className="min-w-0 flex-1 truncate">
            {replyToast.sessionIds.length > 1
              ? t('editor.immersive.repliedMany', { count: replyToast.sessionIds.length })
              : t('editor.immersive.replied', { title: replyToast.title ?? t('chat.tabs.untitled') })}
          </span>
          <button
            type="button"
            onClick={() => backToChat(replyToast.sessionIds[0])}
            className="shrink-0 font-medium text-[var(--primary)] hover:underline"
          >
            {t('editor.immersive.backToChat')}
          </button>
        </div>
      )}

      {/* Maximized bottom panel — full viewport like editor maximize. Empty
          slot; the single BottomPanel host is moved here while maximized. */}
      {bottomMaximized && !bottomFloating && (
        <div ref={setOverlayBottomSlot} data-ui="main" className="fixed inset-0 z-50 bg-[var(--background)]" />
      )}

      {/* The one and only BottomPanel. Rendered once into a stable detached
          host that's relocated between the docked / maximized / floating slots
          — never unmounted on mode switch, so the terminal's xterm instances
          (and PTY sessions) survive. */}
      {bottomPortal}
    </div>
  )
}

/** Resize handle that saves the split, and only on the user's own resize:
 *  hiding a side reports sizes too. In place of the library's `autoSaveId`,
 *  which would save those as well, and knows nothing of workspaces. */
function SplitHandle({ splitId, groupRef, ...props }: { splitId: SplitId; groupRef: RefObject<ImperativePanelGroupHandle | null> } & PanelResizeHandleProps) {
  const save = () => { if (groupRef.current) saveSplit(splitId, groupRef.current.getLayout()) }
  return <PanelResizeHandle data-ui="gap" onDragging={(on) => { if (!on) save() }} onKeyUp={save} {...props} />
}

/** Horizontal PanelGroup that always renders — sidebar Panel collapses to 0 when hidden.
 *  Keeps the main area (and its CanvasPanel) stable across sidebar toggles / maximize. */
function ExplorerRootPanelGroup({ splitId, showSidebar, sidebar, main }: { splitId: SplitId; showSidebar: boolean; sidebar: React.ReactNode; main: React.ReactNode }) {
  const groupRef = useRef<ImperativePanelGroupHandle | null>(null)
  const [initialSplit] = useState(() => readSplit(splitId))
  const lastSplitRef = useRef<[number, number]>(initialSplit)

  useLayoutEffect(() => {
    const group = groupRef.current
    if (!group) return
    if (showSidebar) {
      group.setLayout(lastSplitRef.current)
    } else {
      const current = group.getLayout() as [number, number]
      if (current[0] > 0) lastSplitRef.current = current
      group.setLayout([0, 100])
    }
  }, [showSidebar])

  return (
    <PanelGroup ref={groupRef} direction="horizontal" className="flex-1">
      <Panel defaultSize={initialSplit[0]} minSize={0} maxSize={40} collapsible>
        <div data-ui="nav" className={cn('h-full overflow-hidden', !showSidebar && 'hidden')}>{sidebar}</div>
      </Panel>
      <SplitHandle splitId={splitId} groupRef={groupRef} className={cn(
        'w-px bg-[var(--border)] hover:w-1 hover:bg-[var(--primary)] transition-colors',
        !showSidebar && 'pointer-events-none opacity-0',
      )} />
      <Panel defaultSize={initialSplit[1]} minSize={40}>
        {main}
      </Panel>
    </PanelGroup>
  )
}

/** Explorer's canvas + bottom panel. CanvasPanel stays mounted across tab switches and maximize
 *  toggles. The PanelGroup always renders; a side that isn't shown has its Panel at 0 and the
 *  other takes all of it: the bottom panel while floating or under a maximized canvas, the canvas
 *  while it is in its own window or has no tabs. */
function ExplorerMainArea({ projectId, floating, maximized, bottomSlotRef }: { projectId: string | null; floating: boolean; maximized: boolean; bottomSlotRef: (el: HTMLDivElement | null) => void }) {
  const groupRef = useRef<ImperativePanelGroupHandle | null>(null)
  const layout = useEditorStore((s) => s.explorerLayout)
  const columns = layout === 'columns'
  const canvasHost = useCanvasWindow((s) => s.host)
  const moved = canvasHost !== null
  const [initialSplit] = useState(() => readSplit(layout))
  const showBottom = !floating && !maximized

  const savedTabs = useMemo(() => hasSavedTabs(projectId), [projectId])
  const faceOn = useFaceOn(projectId)
  const hasTabs = useEditorStore((s) => canvasHasTabs({ groups: s.groups, restored: s.restoredProjectId === projectId, savedTabs, faceOn }))
  // Beside a docked chat only: with the chat floating it is all there is here.
  const folded = moved || (showBottom && !hasTabs)
  // The last tab closed: no empty full screen. Not on `maximized` itself, so
  // the button still works on an empty canvas behind a floating chat.
  useLayoutEffect(() => {
    const store = useEditorStore.getState()
    if (!hasTabs && !moved && store.maximized) store.setMaximized(false)
  }, [hasTabs, moved, floating])

  // One PanelGroup for both layouts — only its direction flips, so the canvas
  // and the chat / terminal slot never remount. Each
  // layout has its own split, applied here.
  // Three columns read file tree | chat | canvas with the DOM order unchanged
  // (moving an iframe's node reloads it): the group runs right-to-left, which
  // the library also applies to dragging and arrow keys, and each panel's
  // content is set back to left-to-right.
  useLayoutEffect(() => {
    groupRef.current?.setLayout(folded ? [0, 100] : showBottom ? readSplit(layout) : [100, 0])
  }, [showBottom, layout, folded])

  return (
    <PanelGroup
      ref={groupRef}
      direction={columns ? 'horizontal' : 'vertical'}
      style={{ direction: columns ? 'rtl' : 'ltr' }}
      className="h-full"
    >
      <Panel defaultSize={initialSplit[0]} minSize={folded ? 0 : 20} style={{ direction: 'ltr' }} data-ui="dock" className={cn(folded && 'hidden')}>
        <EditorPanel projectId={projectId} mode="editor-only" host={canvasHost} />
      </Panel>
      {/* Keyed: the handle reads the group's text direction only as it mounts. */}
      <SplitHandle key={layout} splitId={layout} groupRef={groupRef} disabled={folded} className={cn(
        'bg-[var(--border)] hover:bg-[var(--primary)] transition-colors',
        columns ? 'w-px hover:w-1' : 'h-px hover:h-1',
        !showBottom && 'pointer-events-none opacity-0',
        folded && 'hidden',
      )} />
      <Panel defaultSize={initialSplit[1]} minSize={0} collapsible style={{ direction: 'ltr' }} data-ui="dock">
        <div ref={bottomSlotRef} className={cn('h-full', !showBottom && 'hidden')} />
      </Panel>
    </PanelGroup>
  )
}

/** Non-explorer tabs keep their original conditional-render behavior — destroyed/rebuilt each switch. */
function NonExplorerMainArea({ activeTab }: { activeTab: SidebarTab }) {
  if (activeTab === 'source-control') return <SourceControlMain />
  if (activeTab === 'management') return <AgentManagementMain />
  if (activeTab === 'skills') return <SkillsMain />
  if (activeTab === 'channels') return <ChannelsMain />
  if (activeTab === 'evolution') return <EvolutionMain />
  if (activeTab === 'cron') return <CronMain />
  if (activeTab === 'settings') return <SettingsMain />
  return null
}



'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExtensionClientFrame, ExtensionHostFrame, ExtensionInfo } from '@turmind/halo-core/protocol'
import { Puzzle } from 'lucide-react'
import { postToFrame, useHostWindow } from '@/shared/host-window'
import { cn } from '@/shared/utils'
import { useTheme } from '@/shared/theme'
import { readHostTheme } from '@/shared/theme/palette'
import { useI18n } from '@/shared/i18n'
import { Banner, MEDIA_ALLOW } from '@/features/editor/previews/extension-host'
import { BackendPendingNotice, backendPending } from '@/features/editor/previews/extension-backend-gate'
import { ExtensionMaskIcon } from '@/features/editor/previews/extension-icon'
import { isClientFrame } from '@/features/editor/previews/extension-host-logic'
import { extensionEntryUrl, getExtensionToken } from '@/features/editor/previews/extension-token'
import { currentPlatform } from '@/features/editor/previews/registry'
import {
  activityCapabilities, activityTitle, initialActivityState, onActivityFrame, onActivityLangChange, onActivityThemeChange,
  type ActivityContext, type ActivityState, type PageStep,
} from './extension-activity-logic'

const READY_TIMEOUT_MS = 10_000

/** Activity-bar icon of an extension page: manifest `activity.icon` as a
 *  mask (ExtensionMaskIcon), puzzle without one. */
export function ExtensionActivityIcon({ info }: { info: ExtensionInfo }) {
  return <ExtensionMaskIcon info={info} icon={info.activity?.icon} fallback={Puzzle} className="h-5 w-5" />
}

/**
 * An extension's activity-bar page (manifest `activity`): its `entry` in a
 * full-width iframe (ExtensionPageFrame). No file, so only `ready` / `error`
 * are answered; decisions live in extension-activity-logic.ts. Mounted only
 * while its tab is active — leaving the tab unmounts the iframe (its timers,
 * audio and polling stop with it). The caller keys this by `id@version`, so
 * an upgrade remounts from scratch.
 */
export function ExtensionActivityPanel({ info }: { info: ExtensionInfo }) {
  const { lang } = useI18n()
  return <ExtensionPageFrame info={info} title={activityTitle(info, lang)} onFrame={onActivityFrame} logTag="ExtensionActivity" />
}

/**
 * A file-less extension view — the activity-bar page and the chat-bar panel
 * (features/chat/extension-chatbar-control.tsx): `entry` in an iframe with
 * the file host's sandbox / allow / referrer grant (extension-host.tsx — see
 * its header for why `allow-same-origin`), `ready` → init, theme / lang
 * forwarded after ready, Retry after 10 s without `ready`. `onFrame` is the
 * view's frame policy (onActivityFrame / onChatbarFrame); `insert` / `busy`
 * effects go to `onInsert` / `onBusy`, and `closeRequested` turning true posts
 * `close-request` (chat-bar panel only). Fills its parent; `compact` = the
 * small chat-bar panel. An unconfirmed manifest `backend` loads nothing:
 * the host's notice instead (extension-backend-gate.tsx); confirming it
 * mounts the frame fresh.
 */
export function ExtensionPageFrame(props: PageFrameProps) {
  if (backendPending(props.info)) return <div className="flex h-full flex-col"><BackendPendingNotice info={props.info} compact={props.compact} /></div>
  return <PageFrame {...props} />
}

interface PageFrameProps {
  info: ExtensionInfo
  /** iframe title. */
  title: string
  onFrame: (state: ActivityState, frame: ExtensionClientFrame, ctx: ActivityContext) => PageStep
  onInsert?: (text: string) => void
  onBusy?: (busy: boolean) => void
  onFocusChat?: () => void
  onImmersive?: (on: boolean) => void
  immersive?: boolean
  closeRequested?: boolean
  /** Console prefix: `[<logTag>] <id>: …`. */
  logTag: string
  compact?: boolean
}

function PageFrame({ info, title, onFrame, onInsert, onBusy, onFocusChat, onImmersive, immersive, closeRequested = false, logTag, compact = false }: PageFrameProps) {
  const { t, lang } = useI18n()
  const { theme } = useTheme()
  // Same DOM-change signal as extension-host.tsx: `theme` is when the palette
  // repaints, readHostTheme reads it.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `theme` is the DOM-change signal, not an input
  const hostTheme = useMemo(() => readHostTheme(), [theme])
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const hostWin = useHostWindow()
  const stateRef = useRef(initialActivityState())
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Bumped by Retry: re-runs the mount effect (src went null meanwhile, so
  // the iframe is a fresh element).
  const [attempt, setAttempt] = useState(0)
  const [src, setSrc] = useState<string | null>(null)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [message, setMessage] = useState<string | null>(null)

  const ctx: ActivityContext = {
    capabilities: activityCapabilities(info.capabilities),
    theme: hostTheme.theme,
    themeVars: hostTheme.themeVars,
    platform: currentPlatform(),
    lang,
  }
  const ctxRef = useRef(ctx)
  const onFrameRef = useRef(onFrame)
  const onInsertRef = useRef(onInsert)
  const onBusyRef = useRef(onBusy)
  const canvasRef = useRef({ onFocusChat, onImmersive, immersive })
  useEffect(() => { ctxRef.current = ctx; onFrameRef.current = onFrame; onInsertRef.current = onInsert; onBusyRef.current = onBusy; canvasRef.current = { onFocusChat, onImmersive, immersive } })

  const run = useCallback((step: PageStep) => {
    stateRef.current = step.state
    for (const eff of step.effects) {
      switch (eff.type) {
        case 'post':
          postToFrame(iframeRef.current, eff.frame)
          break
        case 'ready':
          if (readyTimerRef.current) { clearTimeout(readyTimerRef.current); readyTimerRef.current = null }
          setPhase('ready')
          break
        case 'error':
          setMessage(eff.message)
          break
        case 'warn':
          console.warn(`[${logTag}] ${info.id}: ${eff.message}`)
          break
        case 'insert':
          onInsertRef.current?.(eff.text)
          break
        case 'busy':
          onBusyRef.current?.(eff.busy)
          break
        case 'focus-chat':
          canvasRef.current.onFocusChat?.()
          break
        case 'immersive':
          canvasRef.current.onImmersive?.(eff.on)
          break
      }
    }
  }, [info.id, logTag])

  // Mount / retry: mint (or reuse) the asset token, then navigate the iframe.
  useEffect(() => {
    let cancelled = false
    stateRef.current = initialActivityState()
    getExtensionToken().then((token) => {
      if (cancelled) return
      setSrc(extensionEntryUrl(info.id, info.version, token, info.entry))
      readyTimerRef.current = setTimeout(() => {
        if (!stateRef.current.ready) setPhase('failed')
      }, READY_TIMEOUT_MS)
    }).catch((err) => {
      if (cancelled) return
      setMessage(err instanceof Error ? err.message : String(err))
      setPhase('failed')
    })
    return () => {
      cancelled = true
      if (readyTimerRef.current) { clearTimeout(readyTimerRef.current); readyTimerRef.current = null }
    }
  }, [attempt, info.id, info.version, info.entry])

  // Inbound frames: `e.source` is the only reliable sender check (every
  // extension iframe shares the admin's origin).
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return
      if (!isClientFrame(e.data)) return
      run(onFrameRef.current(stateRef.current, e.data, ctxRef.current))
      if (e.data.type === 'ready' && canvasRef.current.immersive !== undefined) {
        postToFrame(iframeRef.current, { haloExt: 1, type: 'immersive', on: canvasRef.current.immersive })
      }
    }
    hostWin.addEventListener('message', onMessage)
    return () => hostWin.removeEventListener('message', onMessage)
  }, [run, hostWin])

  useEffect(() => {
    run(onActivityThemeChange(stateRef.current, hostTheme.theme, hostTheme.themeVars))
  }, [hostTheme, run])

  useEffect(() => {
    run(onActivityLangChange(stateRef.current, lang))
  }, [lang, run])

  useEffect(() => {
    if (immersive === undefined || !stateRef.current.ready) return
    postToFrame(iframeRef.current, { haloExt: 1, type: 'immersive', on: immersive })
  }, [immersive])

  useEffect(() => {
    if (!closeRequested) return
    const frame: ExtensionHostFrame = { haloExt: 1, type: 'close-request' }
    postToFrame(iframeRef.current, frame)
  }, [closeRequested])

  const retry = () => {
    setPhase('loading')
    setMessage(null)
    setSrc(null)
    setAttempt((n) => n + 1)
  }

  return (
    <div className="flex h-full flex-col">
      {message && phase !== 'failed' && <Banner onClose={() => setMessage(null)}>{message}</Banner>}
      {phase === 'failed' ? (
        <div className={cn('flex flex-1 flex-col items-center justify-center overflow-auto text-center', compact ? 'gap-2 p-2' : 'gap-3 p-8')}>
          <p className="text-sm text-[var(--foreground)]">{t('editor.extension.unresponsive', { name: info.name })}</p>
          {message && <p className="text-xs text-[var(--muted-foreground)]">{message}</p>}
          <button
            onClick={retry}
            className="inline-flex items-center rounded-md bg-[var(--primary)] px-4 py-2 text-xs font-medium text-[var(--primary-foreground)] hover:opacity-90"
          >
            {t('editor.extension.retry')}
          </button>
        </div>
      ) : (
        <div className="relative min-h-0 flex-1">
          {src && (
            <iframe
              key={`${info.id}@${info.version}`}
              ref={iframeRef}
              src={src}
              sandbox="allow-scripts allow-same-origin"
              allow={info.capabilities.includes('media') ? MEDIA_ALLOW : ''}
              referrerPolicy="no-referrer"
              title={title}
              className="h-full w-full border-0 bg-[var(--background)]"
            />
          )}
          {phase !== 'ready' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--background)]/80 text-sm text-[var(--muted-foreground)]">
              {t('common.loading')}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

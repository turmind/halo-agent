'use client'

/**
 * Cron tab — right detail pane. Renders either the form (create/edit) or
 * the detail of the currently selected job. Selection state lives in
 * `cron-store`; the sidebar (cron-sidebar.tsx) writes it.
 *
 * The list, header buttons (New / Refresh), and selection live in the
 * sidebar — splitting along that line lets the workspace shell host them
 * in a resizable PanelGroup like every other sidebar tab, instead of the
 * old hard-coded `w-[420px]` left rail that couldn't be resized or
 * collapsed.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Clock, Copy, Edit3, MessageSquare, Play, RefreshCw, Trash2 } from 'lucide-react'
import { api } from '@/shared/api-client'
import { wsClient } from '@/shared/ws-client'
import { cn, confirmAction } from '@/shared/utils'
import { useProjectStore } from '@/shared/stores/project-store'
import { useI18n, useT } from '@/shared/i18n'
import { useInfiniteScroll } from '@/shared/use-infinite-scroll'
import { Combobox } from '@/shared/components/combobox'
import { openTab } from '@/features/chat/chat-tabs'
import { useCronStore } from './cron-store'

type Job = Awaited<ReturnType<typeof api.cron.listJobs>>['jobs'][number]
type Run = Awaited<ReturnType<typeof api.cron.listRuns>>['runs'][number]

/** Translate well-known dispatch errors into friendly text. The server
 *  attaches structured markers (e.g. `ret=-2` for "no prior inbound") to
 *  raw error strings; we pattern-match on them so the user sees an
 *  actionable hint instead of `gateway error ret=-2 errcode=undefined`. */
function friendlyDispatchError(raw: string | undefined, t: (k: string, v?: Record<string, string | number>) => string): string {
  if (!raw) return '?'
  if (raw.includes('ret=-2')) return t('cron.err.wechat.noInbound')
  return raw
}

export function CronMain() {
  const t = useT()
  const selectedId = useCronStore((s) => s.selectedId)
  const setSelectedId = useCronStore((s) => s.setSelectedId)
  const formMode = useCronStore((s) => s.formMode)
  const closeForm = useCronStore((s) => s.closeForm)
  const [job, setJob] = useState<Job | null>(null)

  // Re-fetch the selected job's data whenever the id changes or the
  // server pushes a job-changed event. Caching the full job list here
  // would duplicate the sidebar's state; one extra GET per selection is
  // cheap and keeps the two panes loosely coupled.
  const refreshJob = useCallback(async () => {
    if (!selectedId) { setJob(null); return }
    try {
      const { jobs } = await api.cron.listJobs()
      setJob(jobs.find((j) => j.id === selectedId) ?? null)
    } catch (err) {
      console.error('cron.listJobs', err)
    }
  }, [selectedId])

  useEffect(() => { void refreshJob() }, [refreshJob])

  useEffect(() => {
    const off = wsClient.on('cron:job_changed', () => { void refreshJob() })
    return off
  }, [refreshJob])

  const onDelete = useCallback(async (id: string) => {
    if (!(await confirmAction(t('cron.confirmDelete')))) return
    try {
      await api.cron.deleteJob(id)
      if (selectedId === id) setSelectedId(null)
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err))
    }
  }, [selectedId, setSelectedId, t])

  const onRunNow = useCallback(async (id: string) => {
    try { await api.cron.runNow(id) }
    catch (err) { alert(err instanceof Error ? err.message : String(err)) }
  }, [])

  if (formMode === 'create') {
    return <CronForm onClose={closeForm} onSaved={closeForm} />
  }
  if (formMode === 'edit' && job) {
    return <CronForm initial={job} onClose={closeForm} onSaved={closeForm} />
  }
  if (job) {
    return (
      <CronDetail
        key={job.id}
        job={job}
        // Refetch before opening the form: `sessionAgentId` (the agent lock)
        // can go stale when the session is deleted in the Sessions tab — no push for that.
        onEdit={() => { void refreshJob().then(() => useCronStore.getState().openEdit()) }}
        onDelete={() => onDelete(job.id)}
        onRunNow={() => onRunNow(job.id)}
      />
    )
  }
  return (
    <div className="flex h-full items-center justify-center text-xs text-[var(--muted-foreground)]">
      {t('cron.pickJob')}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────
// Detail
// ─────────────────────────────────────────────────────────────────────────

function CronDetail({ job, onEdit, onDelete, onRunNow }: {
  job: Job
  onEdit: () => void
  onDelete: () => void
  onRunNow: () => void
}) {
  const { t, bcp } = useI18n()
  const [runs, setRuns] = useState<Run[]>([])
  const [logRunId, setLogRunId] = useState<string | null>(null)
  const [logBody, setLogBody] = useState<string | null>(null)
  const [logLoading, setLogLoading] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const PAGE_SIZE = 20

  // Initial / refresh load — replaces the list, drops any old cursor.
  const refresh = useCallback(async () => {
    try {
      const res = await api.cron.listRuns(job.id, { limit: PAGE_SIZE })
      setRuns(res.runs)
      setNextCursor(res.hasMore ? res.nextCursor : null)
    } catch (err) {
      console.error('listRuns', err)
    }
  }, [job.id])

  // Append next page using the cursor.
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const res = await api.cron.listRuns(job.id, { limit: PAGE_SIZE, before: nextCursor })
      setRuns((prev) => [...prev, ...res.runs])
      setNextCursor(res.hasMore ? res.nextCursor : null)
    } catch (err) {
      console.error('listRuns more', err)
    } finally {
      setLoadingMore(false)
    }
  }, [job.id, nextCursor, loadingMore])

  useEffect(() => { void refresh() }, [refresh])

  // Infinite scroll for run history.
  const sentinelRef = useInfiniteScroll<HTMLLIElement>(loadMore, runs.length)

  // Re-fetch run history whenever this job's runs change server-side.
  // Only refreshes the head — older pages stay where they were.
  useEffect(() => {
    const off = wsClient.on('cron:run_changed', (data) => {
      if (data.jobId === job.id) void refresh()
    })
    return off
  }, [job.id, refresh])

  const activeProject = useProjectStore((s) => s.activeProject)
  const onOpenSession = useCallback((sessionId: string) => {
    openTab(sessionId)
    window.dispatchEvent(new CustomEvent('halo:navigate', { detail: { tab: 'explorer' } }))
  }, [])

  const onShowLog = useCallback(async (runId: string) => {
    setLogRunId(runId)
    setLogBody(null)
    setLogLoading(true)
    try {
      const { log } = await api.cron.getRunLog(runId)
      setLogBody(log ?? t('cron.log.missing'))
    } catch (err) {
      setLogBody(t('cron.error', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setLogLoading(false)
    }
  }, [])

  return (
    <div className="flex h-full flex-col">
      <div data-ui="strip" className="border-b border-[var(--border)] px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-1 items-center gap-2 text-sm font-medium text-[var(--foreground)]">
            <Clock className="h-4 w-4" />
            <span>{job.label || job.id}</span>
            {job.enabled === 0 && <span className="rounded bg-[var(--accent)] px-1.5 py-0.5 text-[10px] uppercase">{t('cron.disabled')}</span>}
          </div>
          <div className="flex items-center gap-1">
            <button onClick={onRunNow} className="flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-xs text-white hover:opacity-90" title={t('cron.runNow')}>
              <Play className="h-3 w-3" /> {t('cron.runNow')}
            </button>
            <button onClick={onEdit} className="flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-1 text-xs text-[var(--foreground)] hover:opacity-90" title={t('cron.edit')}>
              <Edit3 className="h-3 w-3" /> {t('cron.edit')}
            </button>
            <button onClick={onDelete} className="flex items-center gap-1 rounded bg-red-700/80 px-2 py-1 text-xs text-white hover:opacity-90" title={t('cron.delete')}>
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-[var(--muted-foreground)]">
          {job.webhookPath
            ? <div className="col-span-2 truncate"><span className="text-[var(--foreground)]">{t('cron.field.webhook')}</span> <span className="font-mono">{location.origin + job.webhookPath}</span></div>
            : job.runAt
            ? <div><span className="text-[var(--foreground)]">{t('cron.field.runAt')}</span> <span className="font-mono">{new Date(job.runAt).toLocaleString(bcp)}{job.timezone ? ` (${job.timezone})` : ''}</span></div>
            : <div><span className="text-[var(--foreground)]">{t('cron.field.schedule')}</span> <span className="font-mono">{job.schedule}{job.timezone ? ` (${job.timezone})` : ''}</span></div>}
          <div><span className="text-[var(--foreground)]">{t('cron.field.agent')}</span> {job.agentId}</div>
          <div><span className="text-[var(--foreground)]">{t('cron.field.timeoutSec')}</span> {job.timeoutSec != null ? `${job.timeoutSec}s` : t('cron.field.timeoutSecDefault')}</div>
          {job.activeFrom != null && <div><span className="text-[var(--foreground)]">{t('cron.field.activeFrom')}</span> <span className="font-mono">{new Date(job.activeFrom).toLocaleString(bcp)}</span></div>}
          {job.activeUntil != null && <div><span className="text-[var(--foreground)]">{t('cron.field.activeUntil')}</span> <span className="font-mono">{new Date(job.activeUntil).toLocaleString(bcp)}</span></div>}
          <div className="col-span-2 truncate"><span className="text-[var(--foreground)]">{t('cron.field.workspace')}</span> {job.workspacePath}</div>
          <div className="col-span-2 truncate"><span className="text-[var(--foreground)]">{t('cron.field.folder')}</span> <span className="font-mono">{job.workingDir ?? t('cron.field.folderRoot')}</span></div>
          <div className="col-span-2 truncate"><span className="text-[var(--foreground)]">{t('cron.field.session')}</span> <span className="font-mono">{job.stateless ? t('cron.field.sessionStateless') : (job.sessionId ?? t('cron.field.sessionDefault', { id: job.effectiveSessionId }))}</span></div>
          <div className="col-span-2"><span className="text-[var(--foreground)]">{t('cron.field.targets')}</span> {job.targets.length === 0
            ? t('cron.field.targetsLogOnly')
            : job.targets.map((tg) => `${tg.channelType}:${tg.accountId}${tg.chatId ? '/' + tg.chatId : ''}`).join(', ')}</div>
        </div>
        <div className="mt-2">
          <div className="text-xs font-medium text-[var(--foreground)]">{t('cron.field.prompt')}</div>
          <pre className="mt-1 whitespace-pre-wrap rounded bg-[var(--accent)] p-2 text-xs">{job.userPrompt || t('cron.field.promptEmpty')}</pre>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        <div className="mb-2 text-xs font-medium text-[var(--foreground)]">{t('cron.runHistory')}</div>
        {runs.length === 0 ? (
          <div className="text-xs italic text-[var(--muted-foreground)]">{t('cron.noRuns')}</div>
        ) : (
          <>
            <ul className="divide-y divide-[var(--border)] text-xs">
              {runs.map((r) => (
                <li key={r.id} className="py-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className={cn(
                        'rounded px-1.5 py-0.5 text-[10px] uppercase',
                        r.status === 'succeeded' ? 'bg-emerald-700 text-emerald-50' :
                        r.status === 'running' ? 'bg-amber-700 text-amber-50' :
                        r.status === 'skipped' ? 'bg-[var(--accent)] text-[var(--foreground)]' :
                        'bg-red-700 text-red-50',
                      )}>{t(`cron.run.status.${r.status}`)}</span>
                      <span className="text-[var(--muted-foreground)]">{new Date(r.startedAt).toLocaleString(bcp)}</span>
                      <span className="text-[var(--muted-foreground)]">·</span>
                      <span className="text-[var(--muted-foreground)]">{t(`cron.run.trigger.${r.triggerKind}`)}</span>
                      {r.eventCount > 0 && <span className="text-[var(--muted-foreground)]">{t('cron.run.events', { n: r.eventCount })}</span>}
                      {r.sessionId && <span className="truncate font-mono text-[10px] text-[var(--muted-foreground)]" title={t('cron.run.session')}>{r.sessionId}</span>}
                    </div>
                    {/* Pre-in-process runs have a log file; newer ones ran in a session (live in chat).
                        Chat tabs belong to the open workspace, so only its sessions can be opened here. */}
                    {r.logPath
                      ? <button onClick={() => { void onShowLog(r.id) }} className="rounded bg-[var(--accent)] px-2 py-0.5 text-[10px] hover:opacity-90">{t('cron.run.log')}</button>
                      : r.sessionId && (r.workspacePath ?? job.workspacePath) === activeProject?.path && (
                        <button onClick={() => onOpenSession(r.sessionId!)} className="flex shrink-0 items-center gap-1 rounded bg-[var(--accent)] px-2 py-0.5 text-[10px] hover:opacity-90">
                          <MessageSquare className="h-3 w-3" /> {t('cron.run.openSession')}
                        </button>
                      )}
                  </div>
                  {r.failureReason && <div className="mt-1 text-red-400">{friendlyDispatchError(r.failureReason, t)}</div>}
                  {r.dispatchResults && r.dispatchResults.length > 0 && (
                    <div className="mt-1 text-[var(--muted-foreground)]">
                      {t('cron.dispatch')} {r.dispatchResults.map((d) => {
                        const who = d.chatId ? `${d.channelType}:${d.accountId}/${d.chatId}` : `${d.channelType}:${d.accountId}`
                        return `${who} ${d.ok ? '✓' : `✗ (${friendlyDispatchError(d.error, t)})`}`
                      }).join(' · ')}
                    </div>
                  )}
                  {r.output && (
                    <pre className="mt-1 line-clamp-3 whitespace-pre-wrap rounded bg-[var(--accent)] p-2 text-[11px]">{r.output}</pre>
                  )}
                </li>
              ))}
              {nextCursor && (
                <li ref={sentinelRef} className="py-3 text-center text-[10px] text-[var(--muted-foreground)]">
                  {loadingMore ? t('cron.loading') : t('cron.loadOlder')}
                </li>
              )}
            </ul>
          </>
        )}
      </div>

      {logRunId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setLogRunId(null)}>
          <div data-ui="dialog" className="flex h-[80vh] w-[800px] max-w-full flex-col overflow-hidden rounded border border-[var(--border)] bg-[var(--background)]" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-[var(--border)] px-3 py-2 text-xs">
              <span>{t('cron.log.title', { id: logRunId })}</span>
              <button onClick={() => setLogRunId(null)} className="rounded px-2 py-0.5 text-[var(--muted-foreground)] hover:bg-[var(--accent)]">{t('cron.log.close')}</button>
            </div>
            <pre className="flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-[11px] leading-relaxed">
              {logLoading ? t('cron.loading') : (logBody ?? '')}
            </pre>
          </div>
        </div>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────
// Form (create + edit share the same component)
// ─────────────────────────────────────────────────────────────────────────

/** All IANA timezones the runtime knows about. Falls back to a small
 *  curated list when the runtime predates `supportedValuesOf` (Node <18 /
 *  old browsers) — host TZ is always present so the fallback isn't lossy. */
function listTimezones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  if (typeof intl.supportedValuesOf === 'function') {
    try { return intl.supportedValuesOf('timeZone') } catch { /* fall through */ }
  }
  return ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Paris', 'America/New_York', 'America/Los_Angeles']
}

function getHostTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

/** Format a Date as `YYYY-MM-DDTHH:mm` for the datetime-local input. */
function toDatetimeLocalValue(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Same `YYYY-MM-DDTHH:mm` shape as `toDatetimeLocalValue`, but the wall
 *  clock of `tz` instead of the browser's — the inverse of the form's
 *  `computeRunAtMs`, so a stored active-window bound shows in the job's tz. */
function toDatetimeLocalInTz(ms: number, tz: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms)).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]))
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`
}

function CronForm({ initial, onClose, onSaved }: {
  initial?: Job
  onClose: () => void
  onSaved: () => void
}) {
  const t = useT()
  const activeProject = useProjectStore((s) => s.activeProject)
  const [label, setLabel] = useState(initial?.label ?? '')
  const [workspacePath, setWorkspacePath] = useState(initial?.workspacePath ?? activeProject?.path ?? '')
  // Path the option lists are loaded for — updated on blur / Enter, not per
  // keystroke: both list endpoints open the path as a workspace (500 on a
  // partial path, and scaffold `.halo/` into any real intermediate directory).
  const [committedPath, setCommittedPath] = useState(workspacePath)
  const [agentId, setAgentId] = useState(initial?.agentId ?? 'default')
  const [agentOptions, setAgentOptions] = useState<Array<{ id: string; name: string }>>([])
  // Empty string = the job's own session (server stores null).
  const [sessionId, setSessionId] = useState(initial?.sessionId ?? '')
  const [sessionOptions, setSessionOptions] = useState<Array<{ id: string; label: string; agentId: string; workingDir: string | null }>>([])
  // Empty string = the workspace root (server stores null).
  const [workingDir, setWorkingDir] = useState(initial?.workingDir ?? '')
  const [stateless, setStateless] = useState(initial?.stateless ?? false)
  // A stateful job's agent is fixed once its session exists (the write points
  // enforce it; this only mirrors it). The saved session's agent comes from
  // the server (`sessionAgentId`, refetched when the form opens); a newly
  // picked one from the session list (applied in the picker's onCommit).
  // Stale until refetch is acceptable.
  const savedSessionId = initial ? (initial.sessionId ?? '') : null
  const lockedAgent = stateless ? null
    : sessionId === savedSessionId && !initial?.stateless && committedPath === initial?.workspacePath ? (initial?.sessionAgentId ?? null)
    : sessionId ? (sessionOptions.find((o) => o.id === sessionId)?.agentId ?? null)
    : null
  const lockedSessionId = sessionId || initial?.effectiveSessionId || ''
  // A job saved before the rule can hold a session on another agent: never
  // switch the field silently — say so, the user picks the fix.
  const agentMismatch = lockedAgent !== null && lockedAgent !== agentId
  // Trigger mode: cron expression vs. one-shot (at-mode) vs. webhook. For an
  // existing job, infer from its secret / runAt; new jobs default to recurring.
  const [mode, setMode] = useState<'recurring' | 'oneShot' | 'webhook'>(initial?.webhookSecret ? 'webhook' : initial?.runAt ? 'oneShot' : 'recurring')
  // Shown + rotated in webhook mode; a saved webhook job's only (a new one's
  // is generated by the server on save).
  const [webhookSecret, setWebhookSecret] = useState(initial?.webhookSecret ?? null)
  const [rotating, setRotating] = useState(false)
  const [schedule, setSchedule] = useState(initial?.schedule || '0 9 * * *')
  // datetime-local always emits/accepts `YYYY-MM-DDTHH:mm`. Default to one
  // hour from now in the host TZ so the input is editable from the start.
  const [runAtLocal, setRunAtLocal] = useState(() => {
    if (initial?.runAt) return toDatetimeLocalValue(new Date(initial.runAt))
    return toDatetimeLocalValue(new Date(Date.now() + 60 * 60_000))
  })
  // Server-side host timezone — the tz the cron daemon will use when a
  // job's `timezone` column is null. Without fetching it, the form would
  // mis-label "Default" as the *browser's* tz (e.g. Asia/Shanghai on a
  // Mac while the EC2 server is UTC), silently shifting every "default"
  // job by hours. Fetched once on mount; falls back to the browser tz
  // if the call fails (better than blank).
  const [hostTz, setHostTz] = useState<string>(() => getHostTimezone())
  useEffect(() => {
    let alive = true
    api.cron.meta()
      .then(({ hostTimezone }) => { if (alive && hostTimezone) setHostTz(hostTimezone) })
      .catch((err) => console.error('cron.meta', err))
    return () => { alive = false }
  }, [])
  // Combobox preset list. Pin the host tz to the top with a "(default)"
  // hint so users picking "the obvious choice" don't have to scroll
  // through 600 entries to find it.
  const tzPresets = useMemo(() => {
    const tzs = listTimezones()
    const pinned = tzs.includes(hostTz) ? hostTz : tzs[0]
    return [
      { id: pinned, label: t('cron.field.sessionDefault', { id: pinned }) },
      ...tzs.filter((tz) => tz !== pinned).map((tz) => ({ id: tz, label: tz })),
    ]
  }, [hostTz, t])
  // Empty string = "use host TZ" sentinel (server stores null). The UI
  // shows a labelled default option for clarity.
  const [timezone, setTimezone] = useState(initial?.timezone ?? '')
  // Empty string = "use server default (3600s)" sentinel (server stores
  // null). Kept as raw text so partial typing isn't clamped mid-edit.
  const [timeoutSecInput, setTimeoutSecInput] = useState(initial?.timeoutSec != null ? String(initial.timeoutSec) : '')
  // Active window inputs (recurring only). null = untouched: the input shows
  // the stored bound in the job's tz and submit keeps the stored ms as-is
  // (no tz round-trip drift, and an already-past activeUntil doesn't block
  // editing other fields). '' = cleared.
  const [activeFromLocal, setActiveFromLocal] = useState<string | null>(null)
  const [activeUntilLocal, setActiveUntilLocal] = useState<string | null>(null)
  const [userPrompt, setUserPrompt] = useState(initial?.userPrompt ?? '')
  const [enabled, setEnabled] = useState(initial?.enabled !== 0)
  const [channelTargets, setChannelTargets] = useState<Awaited<ReturnType<typeof api.cron.listChannelTargets>>['targets']>([])
  const [pickedTargets, setPickedTargets] = useState<Set<string>>(() => {
    const s = new Set<string>()
    for (const tg of initial?.targets ?? []) s.add(`${tg.channelType}:${tg.accountId}`)
    return s
  })
  // Per-target chatId field. Telegram/Slack/Feishu cron pushes require
  // an explicit chatId — without it the dispatcher has no idea where
  // to send. Comma-separated to support multiple recipients on the
  // same account (e.g. "fan out to two slack DMs"). WeChat's chatId
  // is optional (falls back to the QR-bound owner). Map key = target
  // key (`channelType:accountId`), value = raw user input.
  const [chatIdInputs, setChatIdInputs] = useState<Record<string, string>>(() => {
    const m: Record<string, string> = {}
    for (const tg of initial?.targets ?? []) {
      const k = `${tg.channelType}:${tg.accountId}`
      if (tg.chatId) m[k] = m[k] ? `${m[k]}, ${tg.chatId}` : tg.chatId
    }
    return m
  })
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // Load agent options when workspacePath changes. The /agent-configs API
  // returns the full set (global ∪ workspace) with workspace entries
  // marked `overridden=false` and shadowed globals marked `overridden=true`.
  // For the cron picker we want the *effective* set for this workspace:
  //   - keep workspace agents (always preferred)
  //   - drop globals that have a workspace override
  // Without this filter the dropdown showed each shadowed agent twice
  // (the workspace copy + the dimmed global copy), which let the user
  // accidentally schedule against the wrong scope.
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const { agents } = await api.agentConfigs.list(committedPath || undefined)
        if (!alive) return
        const effective = agents.filter((a) => !a.internal && !a.overridden && !a.disabled)
        const opts = effective.map((a) => ({ id: a.id, name: a.name || a.id }))
        setAgentOptions(opts)
        // Reset the picker when the previously-selected agent no longer
        // exists in the new workspace. Without this the <select>
        // VISUALLY shows the first option (browser default for an
        // unmatched value) but `agentId` state still holds the stale
        // value — saving persists an agent the new workspace can't
        // resolve, and the cron run later crashes with "missing model
        // config" because agent.yaml isn't there.
        // Functional update so the effect needn't depend on agentId (it used
        // to, which refetched the list after every pick).
        if (opts.length > 0) setAgentId((cur) => (opts.some((o) => o.id === cur) ? cur : opts[0].id))
      } catch (err) {
        console.error('agentConfigs.list', err)
      }
    }
    if (committedPath) void load()
    return () => { alive = false }
  }, [committedPath])

  // Root sessions of the picked workspace for the session combobox (newest
  // 50 — older ids can still be typed in). Presets are an aid only.
  useEffect(() => {
    let alive = true
    if (!committedPath) return
    api.sessionLogs.list(committedPath, { rootOnly: true, limit: 50 })
      .then(({ sessions }) => {
        if (!alive) return
        setSessionOptions(sessions.map((s) => ({ id: s.id, label: `${s.title || s.id} · ${s.agentName || s.agentId}`, agentId: s.agentId, workingDir: s.workingDir ?? null })))
      })
      .catch((err) => { if (alive) setSessionOptions([]); console.error('sessionLogs.list', err) })
    return () => { alive = false }
  }, [committedPath])

  // Load channel targets once.
  useEffect(() => {
    let alive = true
    api.cron.listChannelTargets()
      .then(({ targets }) => { if (alive) setChannelTargets(targets) })
      .catch((err) => console.error('listChannelTargets', err))
    return () => { alive = false }
  }, [])

  const onToggleTarget = useCallback((key: string) => {
    setPickedTargets((s) => {
      const next = new Set(s)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  /** Convert the datetime-local string back to epoch ms, interpreting it
   *  in the chosen timezone (or host TZ if blank). datetime-local always
   *  emits values without offset, so we can't just `new Date(str)`: that
   *  treats the string as host-local even when the user picked a different
   *  tz. Instead, ask Intl how the same wall-clock time would be rendered
   *  in the chosen tz, then back out the offset. */
  const computeRunAtMs = useCallback((local: string, tz: string): number => {
    // Parse "YYYY-MM-DDTHH:mm" into UTC components first (treat as UTC),
    // then ask Intl what offset the chosen tz had at that instant.
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
    if (!m) return Date.parse(local)  // best effort; server will reject if invalid
    const [, y, mo, d, h, mi] = m
    const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi)
    // dtf in the target tz for that UTC instant gives us the wall-clock
    // it would render — comparing against the parts the user typed yields
    // the offset we need to subtract.
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    })
    const parts = Object.fromEntries(dtf.formatToParts(new Date(asUtc)).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]))
    const tzWall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour === 24 ? 0 : +parts.hour, +parts.minute, +parts.second)
    const offset = tzWall - asUtc
    return asUtc - offset
  }, [])

  const onRotate = useCallback(async () => {
    if (!initial || !(await confirmAction(t('cron.form.webhook.rotateConfirm')))) return
    setRotating(true)
    try {
      setWebhookSecret((await api.cron.rotateWebhookSecret(initial.id)).webhookSecret)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setRotating(false)
    }
  }, [initial, t])

  const onSubmit = useCallback(async () => {
    setFormError(null)
    if (!workspacePath.trim()) { setFormError(t('cron.form.err.workspace')); return }
    if (!agentId.trim()) { setFormError(t('cron.form.err.agent')); return }
    if (mode === 'recurring' && !schedule.trim()) { setFormError(t('cron.form.err.schedule')); return }
    if (mode === 'oneShot' && !runAtLocal) { setFormError(t('cron.form.err.runAt')); return }
    if (mode !== 'webhook' && !userPrompt.trim()) { setFormError(t('cron.form.err.prompt')); return }
    const tzForRunAt = timezone || hostTz
    const runAtMs = mode === 'oneShot' ? computeRunAtMs(runAtLocal, tzForRunAt) : undefined
    if (mode === 'oneShot' && runAtMs !== undefined && runAtMs <= Date.now()) {
      setFormError(t('cron.form.err.runAtPast'))
      return
    }
    // Optional per-job timeout. Empty = server default (3600s). Mirror the
    // server's range check (60–21600) so the user gets inline feedback
    // instead of a 400 round-trip.
    const timeoutRaw = timeoutSecInput.trim()
    const timeoutSec = timeoutRaw ? Number(timeoutRaw) : undefined
    if (timeoutSec !== undefined && (!Number.isInteger(timeoutSec) || timeoutSec < 60 || timeoutSec > 21600)) {
      setFormError(t('cron.form.err.timeoutSec'))
      return
    }
    // Active window: touched inputs convert in the job tz; untouched keep
    // the stored value. Mirrors the server rules (recurring only, until in
    // the future when changed, until after from).
    const boundMs = (local: string | null, stored: number | null | undefined): number | null =>
      local === null ? (stored ?? null) : (local ? computeRunAtMs(local, tzForRunAt) : null)
    const activeFrom = mode === 'recurring' ? boundMs(activeFromLocal, initial?.activeFrom) : null
    const activeUntil = mode === 'recurring' ? boundMs(activeUntilLocal, initial?.activeUntil) : null
    if (activeUntilLocal && activeUntil !== null && activeUntil <= Date.now()) {
      setFormError(t('cron.form.err.activeUntilPast'))
      return
    }
    if (activeFrom !== null && activeUntil !== null && activeUntil <= activeFrom) {
      setFormError(t('cron.form.err.activeOrder'))
      return
    }
    // Build the targets payload. Each picked (channelType, accountId)
    // expands to one row per chatId entered by the user. WeChat ignores
    // the chatId field (its dispatcher falls back to the QR-bound
    // owner), so we keep a single row with no chatId there. For other
    // channels we split the comma-separated input — empty input
    // yields one row with chatId undefined, and the dispatcher will
    // reject it on fire if a chatId is required.
    const targets: Array<{ channelType: string; accountId: string; chatId?: string }> = []
    for (const k of pickedTargets) {
      const [channelType, accountId] = k.split(':')
      const raw = (chatIdInputs[k] ?? '').trim()
      const ids = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []
      // Sanity-check IDs so the user can't accidentally save a stray
      // search-query string ("jdh") as a chatId. Each channel has a
      // recognizable ID prefix; anything that doesn't match is almost
      // certainly a partial query the user forgot to commit by clicking
      // a search suggestion.
      const validate = (chatId: string): string | null => {
        if (channelType === 'slack' && !/^[DCG][A-Z0-9]+(:[\d.]+)?$/.test(chatId)) {
          return t('cron.form.err.chatId.slack', { chatId })
        }
        if (channelType === 'feishu' && !/^oc_[a-zA-Z0-9]+(:[a-zA-Z0-9_-]+)?$/.test(chatId)) {
          return t('cron.form.err.chatId.feishu', { chatId })
        }
        if (channelType === 'wecom' && !/^[\w@.-]+$/.test(chatId)) {
          return t('cron.form.err.chatId.wecom', { chatId })
        }
        if (channelType === 'telegram' && !/^-?\d+$/.test(chatId)) {
          return t('cron.form.err.chatId.telegram', { chatId })
        }
        return null
      }
      for (const chatId of ids) {
        const err = validate(chatId)
        if (err) { setFormError(err); return }
      }
      if (ids.length === 0) {
        targets.push({ channelType, accountId })
      } else {
        for (const chatId of ids) targets.push({ channelType, accountId, chatId })
      }
    }
    setSubmitting(true)
    try {
      // Empty `timezone` means "use server default". We send undefined
      // so the server stores NULL and croner falls back to the server's
      // host tz at run time — guaranteeing UI label and runtime
      // behaviour agree (the form fetches the same server tz from
      // /api/cron/meta and shows it as the "default" preset).
      const common = {
        label: label || undefined,
        workspacePath, agentId, userPrompt,
        // Webhook mode hides the field (no timer to place): not sent.
        timezone: mode === 'webhook' ? undefined : timezone || undefined,
        targets, enabled,
      }
      if (initial) {
        await api.cron.updateJob(initial.id, {
          ...common,
          schedule: mode === 'recurring' ? schedule : '',
          runAt: mode === 'oneShot' ? runAtMs : null,
          // true keeps an existing secret; false drops it (server-side).
          webhook: mode === 'webhook',
          // null explicitly clears a previously-set timeout back to default.
          timeoutSec: timeoutSec ?? null,
          // '' = default session; null clears a previously-picked one.
          // Stateless excludes a picked session (server rejects both).
          sessionId: stateless ? null : (sessionId || null),
          workingDir: workingDir.trim() || null,
          stateless,
          // Untouched bounds are left out (server keeps them); one-shot /
          // webhook mode always clears them (server rejects a window there).
          ...(mode !== 'recurring' || activeFromLocal !== null ? { activeFrom } : {}),
          ...(mode !== 'recurring' || activeUntilLocal !== null ? { activeUntil } : {}),
        })
      } else {
        await api.cron.createJob({
          ...common,
          schedule: mode === 'recurring' ? schedule : '',
          runAt: mode === 'oneShot' ? runAtMs : undefined,
          webhook: mode === 'webhook' || undefined,
          timeoutSec,
          sessionId: stateless ? undefined : (sessionId || undefined),
          workingDir: workingDir.trim() || undefined,
          stateless,
          activeFrom: activeFrom ?? undefined,
          activeUntil: activeUntil ?? undefined,
        })
      }
      onSaved()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }, [initial, label, workspacePath, agentId, sessionId, workingDir, stateless, userPrompt, mode, schedule, runAtLocal, timezone, hostTz, computeRunAtMs, timeoutSecInput, activeFromLocal, activeUntilLocal, pickedTargets, chatIdInputs, enabled, onSaved, t])

  return (
    <div className="flex h-full flex-col">
      <div data-ui="strip" className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
        <div className="text-sm font-medium">{initial ? t('cron.form.edit') : t('cron.form.create')}</div>
        <button onClick={onClose} className="rounded px-2 py-1 text-xs text-[var(--muted-foreground)] hover:bg-[var(--accent)]">{t('cron.form.cancel')}</button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
        <Field label={t('cron.form.label')}>
          <input value={label} onChange={(e) => setLabel(e.target.value)} className="input-base" placeholder={t('cron.form.label.placeholder')} />
        </Field>

        <Field label={t('cron.form.workspace')}>
          <input value={workspacePath} onChange={(e) => setWorkspacePath(e.target.value)} onBlur={() => setCommittedPath(workspacePath)} onKeyDown={(e) => { if (e.key === 'Enter') setCommittedPath(workspacePath) }} className="input-base font-mono" placeholder={t('cron.form.workspace.placeholder')} />
        </Field>

        <Field label={t('cron.form.agent')}>
          {/* A mismatch stays editable so the session's agent can be picked. */}
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={lockedAgent !== null && !agentMismatch} className="input-base disabled:opacity-60">
            {agentOptions.length === 0 && <option value="default">default</option>}
            {lockedAgent && !agentOptions.some((a) => a.id === lockedAgent) && <option value={lockedAgent}>{lockedAgent}</option>}
            {agentOptions.map((a) => (
              <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
            ))}
          </select>
          {agentMismatch
            ? <div className="mt-1 text-[10px] text-amber-600">{t('cron.form.agent.mismatch', { id: lockedSessionId, agent: lockedAgent })}</div>
            : lockedAgent && <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.agent.locked', { id: lockedSessionId, agent: lockedAgent })}</div>}
        </Field>

        <Field label={t('cron.form.stateless')}>
          <label className="flex cursor-pointer items-center gap-1">
            <input type="checkbox" checked={stateless} onChange={(e) => setStateless(e.target.checked)} />
            <span>{t('cron.form.stateless.label')}</span>
          </label>
          <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.stateless.hint')}</div>
        </Field>

        <Field label={t('cron.form.session')}>
          <Combobox
            value={stateless ? '' : sessionId}
            disabled={stateless}
            placeholder={stateless ? t('cron.form.session.stateless') : t('cron.form.session.placeholder')}
            presets={committedPath ? sessionOptions : []}
            onCommit={(next) => {
              const id = next.trim()
              setSessionId(id)
              // Picking an existing session takes its agent (then locked) and
              // prefills its folder (editable — the job's folder is applied
              // to the session on every run).
              const picked = sessionOptions.find((o) => o.id === id)
              if (picked) { setAgentId(picked.agentId); setWorkingDir(picked.workingDir ?? '') }
            }}
            minWidth={280}
          />
          {!stateless && <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.session.hint')}</div>}
        </Field>

        <Field label={t('cron.form.folder')}>
          <input value={workingDir} onChange={(e) => setWorkingDir(e.target.value)} className="input-base font-mono" placeholder={t('cron.form.folder.placeholder')} />
          <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.folder.hint')}</div>
        </Field>

        <Field label={t('cron.form.mode')}>
          <div className="flex gap-3">
            <label className="flex cursor-pointer items-center gap-1">
              <input type="radio" name="cron-mode" value="recurring" checked={mode === 'recurring'} onChange={() => setMode('recurring')} />
              <span>{t('cron.form.mode.recurring')}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1">
              <input type="radio" name="cron-mode" value="oneShot" checked={mode === 'oneShot'} onChange={() => setMode('oneShot')} />
              <span>{t('cron.form.mode.oneShot')}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1">
              <input type="radio" name="cron-mode" value="webhook" checked={mode === 'webhook'} onChange={() => setMode('webhook')} />
              <span>{t('cron.form.mode.webhook')}</span>
            </label>
          </div>
        </Field>

        {mode === 'webhook' ? (
          <Field label={t('cron.form.webhook')}>
            {initial?.webhookPath && webhookSecret ? (
              <div className="space-y-1">
                {([
                  ['cron.form.webhook.url', location.origin + initial.webhookPath],
                  ['cron.form.webhook.secret', webhookSecret],
                ] as const).map(([labelKey, value]) => (
                  <div key={labelKey} className="flex items-center gap-2">
                    <span className="w-14 shrink-0 text-[var(--muted-foreground)]">{t(labelKey)}</span>
                    <code className="flex-1 break-all rounded bg-[var(--accent)] px-2 py-1 font-mono">{value}</code>
                    <button type="button" onClick={() => { void navigator.clipboard.writeText(value) }} className="rounded p-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]" title={t('cron.form.webhook.copy')}>
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button type="button" onClick={() => { void onRotate() }} disabled={rotating} className="flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-1 hover:opacity-90 disabled:opacity-50">
                  <RefreshCw className="h-3 w-3" /> {t('cron.form.webhook.rotate')}
                </button>
              </div>
            ) : (
              <div className="text-[var(--muted-foreground)]">{t('cron.form.webhook.onSave')}</div>
            )}
            <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.webhook.hint')}</div>
          </Field>
        ) : mode === 'recurring' ? (
          <Field label={t('cron.form.schedule')}>
            <input value={schedule} onChange={(e) => setSchedule(e.target.value)} className="input-base font-mono" placeholder={t('cron.form.schedule.placeholder')} />
            <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.schedule.hint')}</div>
          </Field>
        ) : (
          <Field label={t('cron.form.runAt')}>
            <input
              type="datetime-local"
              value={runAtLocal}
              onChange={(e) => setRunAtLocal(e.target.value)}
              className="input-base font-mono"
            />
            <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.runAt.hint')}</div>
          </Field>
        )}

        {mode !== 'webhook' && <Field label={t('cron.form.timezone')}>
          {/*
            ~600 IANA timezones — a flat <select> is unusable. Reuse the
            shared Combobox (same component the agent picker uses): users
            type to filter, hit Enter or click to commit. Empty `value`
            represents "Default" — we render it as the host tz (resolved
            on submit) so the user always sees their effective timezone.
          */}
          <Combobox
            value={timezone || hostTz}
            placeholder={t('cron.form.timezone.hostDefault', { tz: hostTz })}
            presets={tzPresets}
            onCommit={(next) => {
              // Treat the "default" sentinel and the resolved hostTz as
              // synonyms — both mean "use the browser's local tz". We
              // store empty internally and resolve again on submit.
              setTimezone(next === hostTz ? '' : next)
            }}
            minWidth={280}
          />
        </Field>}

        {mode === 'recurring' && (
          <div>
            <div className="grid grid-cols-2 gap-2">
              {([
                ['cron.form.activeFrom', activeFromLocal, initial?.activeFrom, setActiveFromLocal],
                ['cron.form.activeUntil', activeUntilLocal, initial?.activeUntil, setActiveUntilLocal],
              ] as const).map(([labelKey, local, stored, setLocal]) => {
                const value = local ?? (stored != null ? toDatetimeLocalInTz(stored, timezone || hostTz) : '')
                return (
                  <Field key={labelKey} label={t(labelKey)}>
                    <div className="flex items-center gap-1">
                      <input
                        type="datetime-local"
                        value={value}
                        onChange={(e) => setLocal(e.target.value)}
                        className="input-base font-mono"
                      />
                      {value && (
                        <button type="button" onClick={() => setLocal('')} className="shrink-0 rounded px-2 py-1 text-[var(--muted-foreground)] hover:bg-[var(--accent)]">
                          {t('cron.form.activeClear')}
                        </button>
                      )}
                    </div>
                  </Field>
                )
              })}
            </div>
            <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.active.hint')}</div>
          </div>
        )}

        <Field label={t('cron.form.timeoutSec')}>
          <input
            type="number"
            min={60}
            max={21600}
            step={1}
            value={timeoutSecInput}
            onChange={(e) => setTimeoutSecInput(e.target.value)}
            className="input-base font-mono"
            placeholder={t('cron.form.timeoutSec.placeholder')}
          />
          <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.timeoutSec.hint')}</div>
        </Field>

        <Field label={t(mode === 'webhook' ? 'cron.form.userPrompt.optional' : 'cron.form.userPrompt')}>
          <textarea value={userPrompt} onChange={(e) => setUserPrompt(e.target.value)} rows={5} className="input-base" placeholder={t('cron.form.userPrompt.placeholder')} />
          {mode === 'webhook' && <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.userPrompt.webhookHint')}</div>}
        </Field>

        <Field label={t('cron.form.targets')}>
          <div className="space-y-1 rounded border border-[var(--border)] p-2">
            {channelTargets.length === 0 ? (
              <div className="text-[var(--muted-foreground)]">{t('cron.form.targets.empty')}</div>
            ) : (
              channelTargets.map((tg) => {
                const key = `${tg.channelType}:${tg.accountId}`
                const picked = pickedTargets.has(key)
                // Per-channel chatId hint: explains the expected shape so
                // the user knows what to paste. WeChat is a no-op channel
                // (its dispatcher uses the QR-bound owner) so we hide
                // the input there.
                const needsChatId = tg.channelType !== 'wechat'
                const chatIdHint = tg.channelType === 'slack' ? t('cron.form.chatIdHint.slack')
                  : tg.channelType === 'telegram' ? t('cron.form.chatIdHint.telegram')
                  : tg.channelType === 'feishu' ? t('cron.form.chatIdHint.feishu')
                  : tg.channelType === 'wecom' ? t('cron.form.chatIdHint.wecom')
                  : ''
                return (
                  <div key={key} className={cn('rounded px-1 py-0.5', picked && 'bg-[var(--accent)]')}>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input type="checkbox" checked={picked} onChange={() => onToggleTarget(key)} disabled={!tg.enabled} />
                      <span className="font-medium">{tg.channelType}</span>
                      <span>{tg.label}</span>
                      {!tg.enabled && <span className="text-[10px] text-[var(--muted-foreground)]">{t('cron.form.targets.disabled')}</span>}
                      {!tg.hasActiveChat && <span className="text-[10px] text-amber-400" title={t('cron.form.targets.noActiveChat')}>{t('cron.form.targets.noActiveChatLabel')}</span>}
                    </label>
                    {picked && needsChatId && (
                      <div className="mt-1 ml-6">
                        <ChatIdField
                          channelType={tg.channelType}
                          accountId={tg.accountId}
                          value={chatIdInputs[key] ?? ''}
                          onChange={(v) => setChatIdInputs((m) => ({ ...m, [key]: v }))}
                          placeholder={chatIdHint}
                        />
                        <div className="mt-0.5 text-[10px] text-[var(--muted-foreground)]">
                          {t('cron.form.chatIdHelp')}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
            <div className="mt-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.targets.hint')}</div>
          </div>
        </Field>

        <label className="flex items-center gap-2">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>{t('cron.form.enabled')}</span>
        </label>

        {formError && <div className="rounded border border-red-500/50 bg-red-950/40 p-2 text-red-300">{formError}</div>}
      </div>

      <div data-ui="strip" className="flex justify-end gap-2 border-t border-[var(--border)] px-4 py-3">
        <button onClick={onClose} className="rounded bg-[var(--accent)] px-3 py-1 text-xs">{t('cron.form.cancel')}</button>
        <button onClick={() => { void onSubmit() }} disabled={submitting} className="rounded bg-[var(--primary)] px-3 py-1 text-xs text-[var(--primary-foreground)] disabled:opacity-50">
          {submitting ? t('cron.form.saving') : initial ? t('cron.form.save') : t('cron.form.create.btn')}
        </button>
      </div>

      <style jsx>{`
        :global(.input-base) {
          width: 100%;
          background: var(--background);
          color: var(--foreground);
          border: 1px solid var(--border);
          border-radius: 0.25rem;
          padding: 0.375rem 0.5rem;
          font-size: 0.75rem;
        }
      `}</style>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-[var(--foreground)]">{label}</label>
      {children}
    </div>
  )
}

/**
 * chatId input with optional name-based search dropdown.
 *
 * Slack and Feishu accounts expose a `/search?q=` endpoint backed by
 * the bot's own listing APIs (users.list / users.conversations for
 * Slack; im/v1/chats for Feishu). When the user types a non-id-looking
 * query (e.g. starts with `@`/`#`, or doesn't look like `D…`/`C…`/
 * `oc_…`), we debounce and show suggestions; clicking a suggestion
 * appends the resolved chatId. For telegram (and any unknown channel)
 * the field is plain text — Telegram's API doesn't expose a name
 * search and the user has to know the numeric id anyway.
 */
function ChatIdField({ channelType, accountId, value, onChange, placeholder }: {
  channelType: string
  accountId: string
  value: string
  onChange: (next: string) => void
  placeholder: string
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Array<{ id: string; name: string; chatId: string; kind: string; subtitle?: string }>>([])
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const supportsSearch = channelType === 'slack' || channelType === 'feishu'

  // Debounced search. Triggers when the trailing token after the last
  // comma starts with a search-looking string (`@`, `#`, or any letter).
  // We only search the *last* token so the user can type
  // "D123, @jdh" and search the second part without losing the first.
  useEffect(() => {
    if (!supportsSearch || !query.trim()) { setHits([]); return }
    let cancelled = false
    setLoading(true)
    const timer = setTimeout(async () => {
      try {
        const res = channelType === 'slack'
          ? await api.slack.searchTargets(accountId, query)
          : await api.feishu.searchTargets(accountId, query)
        if (cancelled) return
        const mapped = res.hits.map((h) => {
          const sub = (h as { realName?: string; email?: string }).realName
            ?? (h as { realName?: string; email?: string }).email
            ?? ''
          return { id: h.id, name: h.name, chatId: h.chatId, kind: h.kind, subtitle: sub }
        })
        setHits(mapped)
      } catch (err) {
        if (!cancelled) setHits([])
        console.error('[cron-form] target search failed:', err)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [query, channelType, accountId, supportsSearch])

  // Pick a suggestion: replace whatever's in the trailing token (the
  // partial query the user was typing) with the chosen chatId. Other
  // already-committed comma-separated entries are kept intact.
  function pickHit(chatId: string) {
    const parts = value.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 0) parts[parts.length - 1] = chatId
    else parts.push(chatId)
    onChange(parts.join(', '))
    setQuery('')
    setHits([])
    setOpen(false)
  }

  function onInputChange(next: string) {
    onChange(next)
    if (!supportsSearch) return
    // Search the last comma-segment.
    const last = next.split(',').pop()?.trim() ?? ''
    setQuery(last)
    setOpen(last.length > 0)
  }

  return (
    <div className="relative">
      <input
        value={value}
        onChange={(e) => onInputChange(e.target.value)}
        onFocus={() => { if (query) setOpen(true) }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        placeholder={placeholder}
        className="input-base font-mono text-[11px]"
      />
      {supportsSearch && open && (loading || hits.length > 0) && (
        <div data-ui="menu" className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded border border-[var(--border)] bg-[var(--background)] shadow-lg">
          {loading && <div className="px-2 py-1 text-[10px] text-[var(--muted-foreground)]">{t('cron.form.searching')}</div>}
          {!loading && hits.map((h) => (
            <button
              key={h.kind + ':' + h.id}
              type="button"
              onMouseDown={(e) => e.preventDefault()}  // prevent input blur swallowing the click
              onClick={() => pickHit(h.chatId)}
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-[11px] hover:bg-[var(--accent)]"
            >
              <span className="text-[var(--muted-foreground)]">{kindIcon(h.kind)}</span>
              <span className="flex-1 truncate">
                {h.name}
                {h.subtitle && <span className="ml-1 text-[10px] text-[var(--muted-foreground)]">{h.subtitle}</span>}
              </span>
              <span className="font-mono text-[10px] text-[var(--muted-foreground)]">{h.chatId}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function kindIcon(kind: string): string {
  switch (kind) {
    case 'user': return '@'
    case 'channel': return '#'
    case 'group': return '🔒'
    case 'mpim': return '👥'
    case 'im': return '💬'
    case 'p2p': return '💬'
    case 'chat': return '#'
    default: return '·'
  }
}

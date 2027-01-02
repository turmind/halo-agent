'use client'

import { useState } from 'react'
import { cn } from '@/shared/utils'
import { useI18n, useT } from '@/shared/i18n'
import { Combobox } from '@/shared/components/combobox'
import { resolveModelEndpoints } from './model-endpoints'

const DEFAULT_CAPABILITIES: ModelEntry['capabilities'] = {
  // image/video/audio are intentionally undefined here (not false). The
  // form treats `undefined` as "user gets to pick" (renders editable
  // checkboxes); a manifest with image:false treats it as "locked off".
  promptCaching: { ttlPresets: [{ value: '5m', label: '5min' }, { value: '1h', label: '1hour' }] },
  thinking: { effortPresets: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'max', label: 'Max' }] },
  // Custom / unlisted models get the full set of knobs (same philosophy as the
  // modality toggles below — custom = user's responsibility, maximum
  // flexibility). No `default` so an untouched control stays unset and writes
  // nothing; the user opts in. Listed models instead use their own yaml
  // `capabilities.verbosity` (with its verified default).
  verbosity: { presets: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] },
}

/**
 * Compute thinking + promptCaching values for a model, given the previous
 * model config. Three rules:
 *   - Drop fields the new model doesn't declare (e.g. switching to a provider
 *     without ttlPresets clears any stale promptCaching).
 *   - Carry over the user's previous value when it's still valid for the new
 *     model (so flipping models doesn't reset their choice).
 *   - Otherwise apply the new model's yaml-declared default
 *     (`promptCaching.default`, `thinking.default`, `thinking.defaultEnabled`,
 *     `thinking.defaultBudgetTokens`), falling back to the first preset.
 *
 * Used by both the provider switch and the model id switch — the migration
 * rules don't depend on which axis the user changed.
 */
function buildCapabilityDefaults(
  newModel: ModelEntry | undefined,
  prev: Record<string, unknown>,
): { thinking?: Record<string, unknown>; promptCaching?: string | boolean; verbosity?: string } {
  const caps = newModel?.capabilities
  const result: { thinking?: Record<string, unknown>; promptCaching?: string | boolean; verbosity?: string } = {}

  // Thinking
  //   - User had it on → keep it on, migrate effort/budget to new model's vocabulary
  //   - User had it off → respect that, even if new model declares `defaultEnabled: true`
  //     (defaultEnabled is for *new* agents, not for switching an existing one)
  //   - Field absent (never touched) → use new model's defaultEnabled
  const thinkingCap = caps?.thinking
  const prevThinking = prev.thinking as Record<string, unknown> | undefined
  if (thinkingCap || prevThinking) {
    const mode = thinkingCap?.mode ?? 'adaptive'
    const enabled = prevThinking
      ? !!prevThinking.enabled
      : !!thinkingCap?.defaultEnabled
    if (enabled) {
      if (mode === 'manual') {
        const oldBudget = prevThinking?.budget_tokens as number | undefined
        const budget = oldBudget ?? thinkingCap?.defaultBudgetTokens ?? 8192
        result.thinking = { enabled: true, budget_tokens: budget }
      } else {
        const presets = thinkingCap?.effortPresets
        const oldEffort = (prevThinking?.effort ?? prevThinking?.budget) as string | undefined
        const stillValid = oldEffort && presets?.some((p) => p.value === oldEffort)
        const defaultEffort = thinkingCap?.default ?? presets?.[0]?.value ?? 'medium'
        result.thinking = { enabled: true, effort: stillValid ? oldEffort : defaultEffort }
      }
    } else {
      result.thinking = undefined
    }
  }

  // Prompt caching
  //   - Provider doesn't expose it (no ttlPresets) → clear (DeepSeek/Kimi).
  //   - User had a value valid on the new model → keep it.
  //   - User had a value the new model doesn't support → user wants caching,
  //     migrate to the new model's default ttl.
  //   - User had nothing → respect new model's `defaultEnabled` (default true,
  //     since caching is almost always a win for agent runs).
  const cachingCap = caps?.promptCaching
  const ttlPresets = cachingCap?.ttlPresets
  if (!ttlPresets?.length) {
    result.promptCaching = undefined
  } else {
    const prevCaching = prev.promptCaching
    const oldVal = typeof prevCaching === 'string' ? prevCaching : undefined
    const stillValid = oldVal && ttlPresets.some((p) => p.value === oldVal)
    if (stillValid) {
      result.promptCaching = oldVal
    } else if (oldVal) {
      // User had it on, just on an unsupported ttl — migrate to new default.
      result.promptCaching = cachingCap?.default ?? ttlPresets[0].value
    } else {
      const enabled = cachingCap?.defaultEnabled ?? true
      result.promptCaching = enabled ? (cachingCap?.default ?? ttlPresets[0].value) : undefined
    }
  }

  // Verbosity (OpenAI Responses output length).
  //   - Model doesn't declare verbosity → clear (control hidden).
  //   - Model declares it: default-CHECKED reflects whether the model "has" the
  //     param — i.e. the registry provides a `default`. Keep the user's prior
  //     value if still valid; else seed the registry default; if the registry
  //     has presets but no default, leave unset (custom models — user opts in).
  const verbosityCap = caps?.verbosity
  const vPresets = verbosityCap?.presets
  const oldV = typeof prev.verbosity === 'string' ? prev.verbosity : undefined
  if (!vPresets?.length) {
    result.verbosity = undefined
  } else if (oldV && vPresets.some((p) => p.value === oldV)) {
    result.verbosity = oldV
  } else {
    result.verbosity = verbosityCap?.default ?? undefined
  }

  return result
}

/** A model's true context limit: `maxContextWindow`, else `contextWindow`. */
function modelMaxContext(m: ModelEntry | undefined): number | undefined {
  return m?.maxContextWindow ?? m?.contextWindow
}

/**
 * `context` after a model switch. maxTokens moves to the new model's
 * recommended `contextWindow` when the old value was the old model's
 * recommendation (untouched) or exceeds the new model's max; a hand-set value
 * that still fits is kept. compressAt follows the same untouched rule.
 * Returns undefined when nothing changes (no write).
 */
function migrateContext(
  prevModel: ModelEntry | undefined,
  nextModel: ModelEntry | undefined,
  context: Record<string, string | number>,
): Record<string, string | number> | undefined {
  if (!nextModel || Object.keys(context).length === 0) return undefined
  const next = { ...context }
  const oldTokens = typeof context.maxTokens === 'number' ? context.maxTokens : undefined
  const max = modelMaxContext(nextModel)
  if (nextModel.contextWindow !== undefined && (oldTokens === undefined || oldTokens === prevModel?.contextWindow || (max !== undefined && oldTokens > max))) {
    next.maxTokens = Math.min(nextModel.contextWindow, max ?? nextModel.contextWindow)
  }
  const oldRatio = typeof context.compressAt === 'number' ? context.compressAt : undefined
  if (nextModel.compressAt !== undefined && (oldRatio === undefined || oldRatio === prevModel?.compressAt)) {
    next.compressAt = nextModel.compressAt
  }
  return next.maxTokens === context.maxTokens && next.compressAt === context.compressAt ? undefined : next
}

/** context.maxTokens input: shows the model max and only commits positive
 *  integers within it — an over-max draft stays local with an error, an empty
 *  one silently, so autosave never sees it (the server would 400 an over-max). */
function ContextTokensInput({ value, max, onCommit }: { value: number; max?: number; onCommit: (v: number) => void }) {
  const { t, bcp } = useI18n()
  const [draft, setDraft] = useState(String(value))
  const [prevValue, setPrevValue] = useState(value)
  if (value !== prevValue) { setPrevValue(value); setDraft(String(value)) }
  const over = max !== undefined && Number(draft) > max
  return (
    <>
      <input
        type="number"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value)
          const n = Number(e.target.value)
          // An empty / non-positive draft isn't a window — keep the saved value.
          if (Number.isInteger(n) && n > 0 && (max === undefined || n <= max)) onCommit(n)
        }}
        className={cn(INPUT_CLS, 'mt-1', over && 'border-red-500 focus:border-red-500')}
      />
      {max !== undefined && (
        <p className={cn(DESC_CLS, 'mt-0.5', over && 'text-red-500')}>
          {t(over ? 'agent.contextOverMax' : 'agent.contextMax', { max: max.toLocaleString(bcp) })}
        </p>
      )}
    </>
  )
}

const INPUT_CLS = 'h-7 w-full rounded border border-[var(--border)] bg-[var(--card)] px-2 text-xs text-[var(--foreground)] outline-none focus:border-[var(--primary)]'
const SELECT_CLS = 'h-7 w-full rounded border border-[var(--border)] bg-[var(--card)] px-2 text-xs text-[var(--foreground)] outline-none focus:border-[var(--primary)] appearance-none cursor-pointer'
const LABEL_CLS = 'text-[11px] font-medium text-[var(--foreground)]'
const DESC_CLS = 'text-[10px] text-[var(--muted-foreground)]'

/** Preset labels come from the provider yaml ("High", "5min"); known ones are
 *  shown in the UI language, anything else as written. */
function presetOptions(presets: Array<{ value: string; label: string }>, t: ReturnType<typeof useT>) {
  return presets.map((p) => {
    const key = `agent.preset.${p.label.toLowerCase()}`
    const label = t(key)
    return { id: p.value, label: label === key ? p.label : label }
  })
}

/**
 * One capability row: a checkbox that enables/disables the capability, plus an
 * editable dropdown (Combobox) for its value when enabled. Unchecking calls
 * `onChange(undefined)` — the caller removes the field from agent.yaml, so an
 * unchecked capability is simply not sent. Used for prompt caching / verbosity /
 * thinking-effort so they all behave identically.
 *
 * `enabled` = whether the field is present (checkbox state).
 * `value`   = current value shown in the dropdown (caller resolves the default).
 * `onChange(v)` — `v=string` writes that value; `v=undefined` removes the field.
 */
function CapabilityControl({
  label, enabled, value, defaultValue, presets, onChange,
}: {
  label: string
  enabled: boolean
  value: string
  defaultValue: string
  presets: Array<{ value: string; label: string }>
  onChange: (next: string | undefined) => void
}) {
  const t = useT()
  return (
    <div className="flex items-center gap-2">
      <label className="flex items-center gap-1.5 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onChange(e.target.checked ? (value || defaultValue) : undefined)}
          className="rounded border-[var(--border)] bg-[var(--card)] text-[var(--primary)] focus:ring-[var(--primary)] h-3.5 w-3.5 cursor-pointer"
        />
        <span className={LABEL_CLS}>{label}</span>
      </label>
      {enabled && (
        <Combobox
          value={value || defaultValue}
          presets={presetOptions(presets, t)}
          onCommit={(next) => onChange(next || undefined)}
          minWidth={110}
          className="h-7"
        />
      )}
    </div>
  )
}

type ModelEntry = {
  id: string
  displayName?: string
  maxOutputTokens?: number
  /** Endpoints this model is served on — when non-empty, replaces the
   *  provider's `endpointPresets` for it (see model-endpoints.ts). */
  endpoints?: string[]
  /** Recommended context for new agents (≤ maxContextWindow). */
  contextWindow?: number
  /** The model's true context limit; absent → contextWindow. */
  maxContextWindow?: number
  /** Model's compaction ratio; absent → global default. */
  compressAt?: number
  capabilities?: {
    image?: boolean
    video?: boolean
    audio?: boolean
    promptCaching?: {
      /** Whether prompt caching is auto-on for new agents on this model. Default: true. */
      defaultEnabled?: boolean
      /** Auto-on ttl value (must match a preset). Falls back to first preset. */
      default?: string
      ttlPresets?: Array<{ value: string; label: string }>
    }
    thinking?: {
      /** 'adaptive' = effort dropdown; 'manual' = budget number input.
       *  Missing → defaults to 'adaptive' (Sonnet/Opus 4.6+ behaviour). */
      mode?: 'adaptive' | 'manual'
      /** Whether thinking is auto-on for new agents on this model. Default: false (thinking is paid). */
      defaultEnabled?: boolean
      /** Effort selected when user toggles thinking on (adaptive mode). Falls back to first preset. */
      default?: string
      /** Budget tokens used when thinking is toggled on (manual mode). Defaults to 8192. */
      defaultBudgetTokens?: number
      effortPresets?: Array<{ value: string; label: string }>
    }
    /** Output length for the final answer (OpenAI Responses `text.verbosity`).
     *  Distinct from thinking effort. Only declared by the Mantle provider. */
    verbosity?: {
      /** Selected when none set on the agent. Falls back to first preset. */
      default?: string
      presets?: Array<{ value: string; label: string }>
    }
  }
}
type ProviderEntry = {
  id: string
  displayName?: string
  description?: string
  defaultEndpoint?: string
  endpointPresets?: string[]
  /** Default model id for this provider — used when the user switches to it.
   *  Falls back to `models[0].id` if absent. */
  defaultModelId?: string
  models: ModelEntry[]
}
type ModelsRegistry = { providers: ProviderEntry[] } | null

/** Data-driven form: renders from parsed YAML object */
export function AgentForm({
  data, availableSkills, availableTools, allAgents, selfId, modelsRegistry, onUpdate, onUpdateNested, onToggleArrayItem,
}: {
  data: Record<string, unknown>
  availableSkills: Array<{ id: string; name: string; description: string; scope: string; disabled?: boolean; overridden?: boolean }>
  availableTools: Array<{ name: string; description: string }>
  /** All delegatable agents in the workspace — feeds the Team whitelist picker.
   *  Excludes internal agents (they're never delegation targets). */
  allAgents: Array<{ id: string; name: string }>
  /** This agent's own id — shown in the Team picker like any other agent,
   *  tagged `(you)`. Self follows the same whitelist: uncheck it and parallel
   *  self-spawn is blocked too. */
  selfId: string
  modelsRegistry: ModelsRegistry
  onUpdate: (key: string, value: unknown) => void
  onUpdateNested: (parentKey: string, childKey: string, value: unknown) => void
  onToggleArrayItem: (key: string, item: string) => void
}) {
  const { t, bcp } = useI18n()
  const model = (data.model ?? {}) as Record<string, unknown>
  const context = (data.context ?? {}) as Record<string, string | number>
  const skills = Array.isArray(data.skills) ? (data.skills as string[]) : []
  const tools = Array.isArray(data.tools) ? (data.tools as string[]) : []
  // `team` is the delegation switch: a non-empty list grants the session-tool
  // bundle + roster and scopes who's reachable; absent/empty = no delegation.
  // The picker checks only the ids present in the list (nothing checked when
  // absent); toggling to empty drops the field.
  const team = Array.isArray(data.team) ? (data.team as string[]) : undefined

  // Flatten all models from registry for lookup
  const allModels: ModelEntry[] = modelsRegistry?.providers?.flatMap((p) => p.models) ?? []
  const selectedModelId = String(model.id ?? '')
  const selectedModel = allModels.find((m) => m.id === selectedModelId)
  // Shown under the endpoint after a model switch moved it off an endpoint the
  // new model isn't served on; cleared by the next model / endpoint edit.
  const [endpointNote, setEndpointNote] = useState<string | null>(null)

  return (
    <div className="h-full overflow-y-auto p-5 space-y-5">
      {/* Basic */}
      <section className="space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('agent.basic')}</h3>
        <div className="grid grid-cols-[1fr_1fr_80px] gap-4">
          <div>
            <label className={LABEL_CLS}>{t('agent.name')}</label>
            <input value={String(data.name ?? '')} onChange={(e) => onUpdate('name', e.target.value)} className={cn(INPUT_CLS, 'mt-1')} />
          </div>
          <div>
            <label className={LABEL_CLS}>{t('agent.description')}</label>
            <input value={String(data.description ?? '')} onChange={(e) => onUpdate('description', e.target.value)} className={cn(INPUT_CLS, 'mt-1')} />
          </div>
          <div>
            <label className={LABEL_CLS}>{t('agent.priority')}</label>
            <input
              type="number"
              value={data.priority != null ? String(data.priority) : ''}
              onChange={(e) => onUpdate('priority', e.target.value ? Number(e.target.value) : undefined)}
              className={cn(INPUT_CLS, 'mt-1')}
              placeholder="0"
            />
          </div>
        </div>
      </section>

      {/* Model */}
      <section className="space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('agent.model')}</h3>
        <div className="grid grid-cols-4 gap-4">
          {/* Provider — dropdown scoped by models registry */}
          <div>
            <label className={LABEL_CLS}>{t('agent.provider')}</label>
            {modelsRegistry && modelsRegistry.providers.length > 0 ? (
              <select
                value={String(model.provider ?? (modelsRegistry.providers[0]?.id ?? ''))}
                onChange={(e) => {
                  const newProvider = modelsRegistry.providers.find((p) => p.id === e.target.value)
                  // Pick the model to land on:
                  //   yaml `defaultModelId` > existing-id-still-valid > first model
                  // The "still valid" path lets you flip back and forth between
                  // providers without losing your model choice (when both have
                  // the same id, e.g. moving from a forked provider config).
                  const oldId = String(model.id ?? '')
                  const idStillValid = newProvider?.models.some((m) => m.id === oldId)
                  const newModel = newProvider?.models.find((m) => m.id === newProvider.defaultModelId)
                    ?? (idStillValid ? newProvider!.models.find((m) => m.id === oldId) : undefined)
                    ?? newProvider?.models[0]

                  setEndpointNote(null)
                  onUpdate('model', {
                    ...model,
                    provider: e.target.value,
                    id: newModel?.id ?? '',
                    endpoint: resolveModelEndpoints(newProvider, newModel).defaultEndpoint,
                    ...buildCapabilityDefaults(newModel, model),
                  })
                  const nextContext = migrateContext(selectedModel, newModel, context)
                  if (nextContext) onUpdate('context', nextContext)
                }}
                className={cn(SELECT_CLS, 'mt-1')}
              >
                {modelsRegistry.providers.map((p) => (
                  <option key={p.id} value={p.id} title={p.description}>
                    {p.displayName ?? p.id}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={String(model.provider ?? '')}
                onChange={(e) => onUpdateNested('model', 'provider', e.target.value)}
                className={cn(INPUT_CLS, 'mt-1')}
              />
            )}
          </div>
          {/* Model ID — combobox (input + datalist) */}
          <div>
            <label className={LABEL_CLS}>{t('agent.modelId')}</label>
            {(() => {
              const selectedProviderId = String(model.provider ?? (modelsRegistry?.providers[0]?.id ?? ''))
              const provider = modelsRegistry?.providers.find((p) => p.id === selectedProviderId)
              const providerModels = provider?.models ?? []
              // When switching models within the same provider, run the same
              // capability migration as the provider switch — keeps the
              // thinking effort / caching ttl valid for the new model and
              // applies the new model's yaml defaults if previous values
              // don't fit.
              // A model with its own `endpoints:` also moves the endpoint when
              // the current one (or, left empty, the provider default) isn't
              // on its list; a model without one leaves the endpoint alone.
              function changeModelId(nextId: string) {
                const nextEntry = providerModels.find((m) => m.id === nextId)
                const ep = resolveModelEndpoints(provider, nextEntry)
                const current = String(model.endpoint ?? '') || (provider?.defaultEndpoint ?? '')
                const switchTo = ep.modelScoped && !ep.presets.includes(current) ? ep.defaultEndpoint : undefined
                setEndpointNote(switchTo
                  ? t('agent.endpointSwitched', { endpoint: switchTo, model: nextEntry?.displayName ?? nextId })
                  : null)
                onUpdate('model', {
                  ...model,
                  id: nextId,
                  ...(switchTo ? { endpoint: switchTo } : {}),
                  ...buildCapabilityDefaults(nextEntry, model),
                })
                const nextContext = migrateContext(selectedModel, nextEntry, context)
                if (nextContext) onUpdate('context', nextContext)
              }
              return (
                <Combobox
                  value={selectedModelId}
                  presets={providerModels.map((m) => ({ id: m.id, label: m.displayName ?? m.id }))}
                  placeholder={t('agent.modelId.placeholder')}
                  onCommit={(next) => changeModelId(next)}
                  className="mt-1"
                />
              )
            })()}
          </div>
          {/* Endpoint — combobox (input + datalist) */}
          {(() => {
            const selectedProviderId2 = String(model.provider ?? (modelsRegistry?.providers[0]?.id ?? ''))
            const selectedProvider = modelsRegistry?.providers.find((p) => p.id === selectedProviderId2)
            const entry = selectedProvider?.models.find((m) => m.id === selectedModelId)
            const { presets: epPresets, defaultEndpoint: defaultEp, modelScoped } = resolveModelEndpoints(selectedProvider, entry)
            const endpoint = String(model.endpoint ?? '')
            // Free text stays allowed — only a hint when the model's own list
            // doesn't include what's typed / saved.
            const offList = modelScoped && endpoint !== '' && !epPresets.includes(endpoint)
            return (
              <div>
                <label className={LABEL_CLS}>{t('agent.endpoint')}</label>
                <Combobox
                  value={endpoint}
                  presets={epPresets.map((ep) => ({ id: ep, label: ep }))}
                  placeholder={defaultEp || 'https://...'}
                  onCommit={(next) => { setEndpointNote(null); onUpdateNested('model', 'endpoint', next) }}
                  className="mt-1"
                />
                {defaultEp && !model.endpoint && (
                  <p className={cn(DESC_CLS, 'mt-0.5')}>{t('agent.endpointDefault', { endpoint: defaultEp })}</p>
                )}
                {endpointNote && (
                  <p className={cn(DESC_CLS, 'mt-0.5')}>{endpointNote}</p>
                )}
                {offList && (
                  <p className={cn(DESC_CLS, 'mt-0.5 text-amber-500')}>
                    {t('agent.endpointOffList', { model: entry?.displayName ?? selectedModelId })}
                  </p>
                )}
              </div>
            )
          })()}
          <div>
            <label className={LABEL_CLS}>{t('agent.maxTokens')}</label>
            <input
              type="number"
              value={model.maxTokens != null ? String(model.maxTokens) : ''}
              onChange={(e) => onUpdateNested('model', 'maxTokens', e.target.value ? Number(e.target.value) : undefined)}
              className={cn(INPUT_CLS, 'mt-1')}
              placeholder={selectedModel?.maxOutputTokens ? String(selectedModel.maxOutputTokens) : t('agent.maxTokensAutoPlaceholder')}
            />
            <p className={cn(DESC_CLS, 'mt-0.5')}>
              {selectedModel?.maxOutputTokens
                ? t('agent.maxTokensDefault', { max: selectedModel.maxOutputTokens.toLocaleString(bcp) })
                : t('agent.maxTokensAuto')}
            </p>
          </div>
        </div>

        {/* Capabilities — from registry match, or fallback defaults for unknown models */}
        {(() => {
          const caps = selectedModel?.capabilities ?? (selectedModelId ? DEFAULT_CAPABILITIES : null)
          if (!caps) return null
          const ttlPresets = caps.promptCaching?.ttlPresets
          const effortPresets = caps.thinking?.effortPresets
          return (
            <div className="flex flex-wrap gap-6 pt-1">
              {/* Prompt Caching — checkbox + editable dropdown. Unchecking removes
                  the field (not sent). Default value from registry. */}
              {ttlPresets && (
                <CapabilityControl
                  label={t('agent.promptCaching')}
                  enabled={!!model.promptCaching}
                  value={typeof model.promptCaching === 'string' ? model.promptCaching : ''}
                  defaultValue={caps.promptCaching?.default ?? ttlPresets[0].value}
                  presets={ttlPresets}
                  onChange={(v) => onUpdateNested('model', 'promptCaching', v)}
                />
              )}
              {/* Verbosity — final-answer length (OpenAI Responses `text.verbosity`),
                  distinct from thinking effort. Shown when the model declares it
                  (registry) or for custom models (DEFAULT_CAPABILITIES). Unchecking
                  removes the field so nothing is sent (server falls back to default). */}
              {caps.verbosity?.presets?.length && (
                <CapabilityControl
                  label={t('agent.verbosity')}
                  enabled={typeof model.verbosity === 'string'}
                  value={typeof model.verbosity === 'string' ? model.verbosity : ''}
                  defaultValue={caps.verbosity.default ?? caps.verbosity.presets[0].value}
                  presets={caps.verbosity.presets}
                  onChange={(v) => onUpdateNested('model', 'verbosity', v)}
                />
              )}
              {/* Modality flags. For manifest-listed models the registry
                  decides — render as read-only badges. For custom model
                  ids (no manifest entry) the user picks — render as
                  checkboxes that write `model.image/video/audio` into
                  agent.yaml so the runtime can override registry. */}
              {(() => {
                const isCustomModel = !selectedModel && selectedModelId !== ''
                const userImage = (model.image as boolean | undefined)
                const userVideo = (model.video as boolean | undefined)
                const userAudio = (model.audio as boolean | undefined)
                if (isCustomModel) {
                  // Click-to-toggle pills (highlighted when on) — same visual
                  // language as the read-only preset badges below, just interactive.
                  const Toggle = ({ field, label, value }: { field: 'image'|'video'|'audio'; label: string; value: boolean | undefined }) => (
                    <button
                      type="button"
                      onClick={() => onUpdateNested('model', field, !value || undefined)}
                      className={cn(
                        'rounded px-2 py-0.5 text-[10px] font-medium transition-colors cursor-pointer',
                        value
                          ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                          : 'bg-[var(--secondary)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
                      )}
                    >
                      {label}
                    </button>
                  )
                  return (
                    <div className="flex items-center gap-1">
                      <Toggle field="image" label={t('media.image')} value={userImage} />
                      <Toggle field="video" label={t('media.video')} value={userVideo} />
                      <Toggle field="audio" label={t('settings.models.cap.audio')} value={userAudio} />
                    </div>
                  )
                }
                if (caps.image === undefined && caps.video === undefined && caps.audio === undefined) return null
                return (
                  <div className="flex items-center gap-1">
                    {caps.image !== undefined && (
                      <span className={cn('rounded px-2 py-0.5 text-[10px] font-medium', caps.image ? 'bg-emerald-500/15 text-emerald-600' : 'bg-[var(--secondary)] text-[var(--muted-foreground)]')}>
                        {t('media.image')}
                      </span>
                    )}
                    {caps.video !== undefined && (
                      <span className={cn('rounded px-2 py-0.5 text-[10px] font-medium', caps.video ? 'bg-emerald-500/15 text-emerald-600' : 'bg-[var(--secondary)] text-[var(--muted-foreground)]')}>
                        {t('media.video')}
                      </span>
                    )}
                    {caps.audio !== undefined && (
                      <span className={cn('rounded px-2 py-0.5 text-[10px] font-medium', caps.audio ? 'bg-emerald-500/15 text-emerald-600' : 'bg-[var(--secondary)] text-[var(--muted-foreground)]')}>
                        {t('settings.models.cap.audio')}
                      </span>
                    )}
                  </div>
                )
              })()}
              {(effortPresets || caps.thinking) && (() => {
                const thinkingObj = model.thinking as Record<string, unknown> | undefined
                const enabled = !!thinkingObj?.enabled
                const isCustomModel = !selectedModel && selectedModelId !== ''
                // For known models, the manifest's `mode` decides effort vs budget UI.
                // For custom models, infer from current value: if budget_tokens is set,
                // show budget input; otherwise show effort buttons. User can flip via
                // the "use budget instead" / "use effort instead" link.
                const declaredMode = caps.thinking?.mode ?? 'adaptive'
                const effectiveMode: 'adaptive' | 'manual' = isCustomModel
                  ? (thinkingObj?.budget_tokens != null ? 'manual' : 'adaptive')
                  : declaredMode
                const defaultEffort = caps.thinking?.default ?? effortPresets?.[0]?.value ?? 'medium'
                const turnOnPayload: Record<string, unknown> = effectiveMode === 'manual'
                  ? { enabled: true, budget_tokens: 8192 }
                  : { enabled: true, effort: defaultEffort }
                return (
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => {
                          onUpdateNested('model', 'thinking', e.target.checked ? turnOnPayload : undefined)
                        }}
                        className="rounded border-[var(--border)] bg-[var(--card)] text-[var(--primary)] focus:ring-[var(--primary)] h-3.5 w-3.5 cursor-pointer"
                      />
                      <span className={LABEL_CLS}>{t('settings.models.cap.thinking')}</span>
                    </label>
                    {enabled && effectiveMode === 'adaptive' && effortPresets && (
                      <Combobox
                        value={((thinkingObj?.effort ?? thinkingObj?.budget) as string | undefined) ?? defaultEffort}
                        presets={presetOptions(effortPresets, t)}
                        onCommit={(next) => onUpdateNested('model', 'thinking', { enabled: true, effort: next })}
                        minWidth={110}
                        className="h-7"
                      />
                    )}
                    {enabled && effectiveMode === 'manual' && (
                      <div className="flex items-center gap-1.5">
                        <span className={DESC_CLS}>{t('agent.thinkingBudget')}</span>
                        <input
                          type="number"
                          min={1024}
                          step={1024}
                          value={(thinkingObj?.budget_tokens as number | undefined) ?? 8192}
                          onChange={(e) => {
                            const n = parseInt(e.target.value, 10)
                            if (Number.isFinite(n) && n > 0) {
                              onUpdateNested('model', 'thinking', { enabled: true, budget_tokens: n })
                            }
                          }}
                          className="h-6 w-24 rounded border border-[var(--border)] bg-[var(--card)] px-2 text-[10px] text-[var(--foreground)] outline-none focus:border-[var(--primary)]"
                        />
                        <span className={DESC_CLS}>{t('agent.thinkingTokens')}</span>
                      </div>
                    )}
                    {/* Custom-model only: let user flip between effort label and explicit budget. */}
                    {enabled && isCustomModel && (
                      <button
                        type="button"
                        onClick={() => {
                          if (effectiveMode === 'adaptive') {
                            onUpdateNested('model', 'thinking', { enabled: true, budget_tokens: 8192 })
                          } else {
                            onUpdateNested('model', 'thinking', { enabled: true, effort: defaultEffort })
                          }
                        }}
                        className="text-[10px] text-[var(--muted-foreground)] hover:text-[var(--foreground)] underline cursor-pointer"
                      >
                        {t(effectiveMode === 'adaptive' ? 'agent.useBudget' : 'agent.useEffort')}
                      </button>
                    )}
                  </div>
                )
              })()}
            </div>
          )
        })()}

        {/* Context — lives under Model since maxTokens/compressAt scale with the model */}
        {Object.keys(context).length > 0 && (
          <div className="grid grid-cols-2 gap-4 pt-1">
            {Object.entries(context).map(([key, val]) => (
              <div key={key}>
                <label className={LABEL_CLS}>{`context.${key}`}</label>
                {key === 'maxTokens' && typeof val === 'number' ? (
                  <ContextTokensInput value={val} max={modelMaxContext(selectedModel)} onCommit={(n) => onUpdateNested('context', key, n)} />
                ) : (
                  <input
                    type={typeof val === 'number' ? 'number' : 'text'}
                    step={typeof val === 'number' && val < 1 ? '0.1' : undefined}
                    value={String(val ?? '')}
                    onChange={(e) => onUpdateNested('context', key, typeof val === 'number' ? Number(e.target.value) : e.target.value)}
                    className={cn(INPUT_CLS, 'mt-1')}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* System Prompt (YAML fallback — AGENT.md is preferred) */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('agent.systemPrompt')}</h3>
          <span className="text-[9px] text-[var(--muted-foreground)] opacity-60">{t('agent.systemPromptHint')}</span>
        </div>
        <textarea
          value={String(data.system_prompt ?? '')}
          onChange={(e) => onUpdate('system_prompt', e.target.value)}
          rows={8}
          className="w-full rounded border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-xs leading-relaxed text-[var(--foreground)] outline-none focus:border-[var(--primary)] resize-y font-mono"
          placeholder={t('agent.systemPromptPlaceholder')}
        />
      </section>

      {/* Team / delegation — picking any agent here is what grants this one the
          whole session-tool bundle (start_session … archive_session +
          query_agent) plus the roster. Empty selection = no delegation, no
          session tools. The chosen ids also scope who's reachable. There's no
          separate "session tools" checklist anymore — the capability rides on
          this list. Self can be picked too (parallel self-spawn). */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('agent.team')}</h3>
          <span className="text-[9px] text-[var(--muted-foreground)] opacity-60">{t('agent.teamHint')}</span>
        </div>
        <div className="flex flex-wrap gap-2">
            {allAgents.map((a) => {
              const checked = team !== undefined && team.includes(a.id)
              return (
                <button
                  key={a.id}
                  type="button"
                  title={a.id}
                  onClick={() => {
                    // Toggle this id in the explicit list. Empty result drops the
                    // field entirely (undefined = no delegation), mirroring the
                    // server's canDelegate(team non-empty) switch.
                    const current = team ?? []
                    const next = current.includes(a.id) ? current.filter((id) => id !== a.id) : [...current, a.id]
                    onUpdate('team', next.length === 0 ? undefined : next)
                  }}
                  className={cn(
                    'rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                    checked
                      ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                      : 'bg-[var(--secondary)] text-[var(--muted-foreground)] hover:bg-[var(--secondary)]/80 hover:text-[var(--foreground)]',
                  )}
                >
                  {a.name}{a.id === selfId ? t('agent.teamSelf') : ''}
                </button>
              )
            })}
        </div>
      </section>

      {/* Tools */}
      <section className="space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('agent.tools')}</h3>
        {availableTools.length === 0 ? (
          <p className={DESC_CLS}>{t('agent.loadingTools')}</p>
        ) : (() => {
          const availableNames = new Set(availableTools.map((t) => t.name))
          const SESSION_TOOL_NAMES = new Set([
            'query_agent', 'start_session', 'session_list',
            'get_session_output', 'query_session', 'interrupt_session',
            'stop_session', 'archive_session',
          ])
          const missingTools = tools.filter((name) => !availableNames.has(name) && !SESSION_TOOL_NAMES.has(name))
          // view_image is silently dropped at session-create time when the
          // model can't ingest vision blocks (capabilities.image !== true).
          // Surface that here: keep the toggle clickable (the user may still
          // be in the middle of switching models, and intent ≠ runtime), but
          // dim it and explain in the tooltip.
          // For custom model ids (no manifest entry) the user picks
          // image support via the form's image checkbox, written to
          // `model.image` in agent.yaml. That override wins over the
          // manifest. Without this override path, view_image would
          // always show as gated for any custom model id, regardless
          // of what the user just clicked.
          const userImageOverride = (model.image as boolean | undefined)
          const modelImageCap = userImageOverride ?? selectedModel?.capabilities?.image
          const visionGated = (name: string): boolean =>
            name === 'view_image' && selectedModelId !== '' && modelImageCap !== true
          const visionNote = t('agent.visionGatedNote')
          return (
            <div className="flex flex-wrap gap-2">
              {availableTools.map((t) => {
                const active = tools.includes(t.name)
                const dimmed = visionGated(t.name)
                const tip = dimmed
                  ? `${t.description}\n\n${visionNote}`
                  : t.description
                return (
                  <button
                    key={t.name}
                    type="button"
                    title={tip}
                    onClick={() => onToggleArrayItem('tools', t.name)}
                    className={cn(
                      'rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                      active
                        ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                        : 'bg-[var(--secondary)] text-[var(--muted-foreground)] hover:bg-[var(--secondary)]/80 hover:text-[var(--foreground)]',
                      dimmed && 'opacity-50',
                    )}
                  >
                    {t.name}{dimmed && <span className="ml-1">⊘</span>}
                  </button>
                )
              })}
              {missingTools.map((name) => (
                <button
                  key={`missing-${name}`}
                  type="button"
                  title={t('agent.missingTool', { name })}
                  onClick={() => onToggleArrayItem('tools', name)}
                  className="rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border border-[var(--destructive)] bg-[var(--destructive)]/10 text-[var(--destructive)] hover:bg-[var(--destructive)]/20"
                >
                  ⚠ {name}
                </button>
              ))}
            </div>
          )
        })()}
      </section>

      {/* Skills */}
      <section className="space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">{t('skill.skills')}</h3>
        {(() => {
          // Shadowed copies (same id, lower precedence) are not separate skills.
          const enabledSkills = availableSkills.filter((s) => !s.disabled && !s.overridden)
          const availableIds = new Set(enabledSkills.map((s) => s.id))
          const missingSkills = skills.filter((id) => !availableIds.has(id))
          if (enabledSkills.length === 0 && missingSkills.length === 0) {
            return <p className={DESC_CLS}>{t('agent.noSkills')}</p>
          }
          return (
            <div className="flex flex-wrap gap-2">
              {enabledSkills.map((skill) => {
                const active = skills.includes(skill.id)
                return (
                  <button
                    key={skill.id}
                    type="button"
                    title={[skill.description, `(${t(`common.${skill.scope}`)})`].filter(Boolean).join(' ')}
                    onClick={() => onToggleArrayItem('skills', skill.id)}
                    className={cn(
                      'rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                      active
                        ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                        : 'bg-[var(--secondary)] text-[var(--muted-foreground)] hover:bg-[var(--secondary)]/80 hover:text-[var(--foreground)]',
                    )}
                  >
                    {skill.name}
                  </button>
                )
              })}
              {missingSkills.map((id) => (
                <button
                  key={`missing-${id}`}
                  type="button"
                  title={t('agent.missingSkill', { id })}
                  onClick={() => onToggleArrayItem('skills', id)}
                  className="rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border border-[var(--destructive)] bg-[var(--destructive)]/10 text-[var(--destructive)] hover:bg-[var(--destructive)]/20"
                >
                  ⚠ {id}
                </button>
              ))}
            </div>
          )
        })()}
      </section>

    </div>
  )
}

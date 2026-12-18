# Self-Evolution — Design

Let agents draft and validate improvements to their own prompt surface by learning from conversations.

## Architecture

```
                  /evo or pre-compact hook (user action)
                            ↓
                    enqueueEvoRun() (sync)
         mkdir runs/<id>/, snapshot source session + prompt surface
                            ↓
              evolution_runs: id → 'pending'
                            ↓
              server ticker (every 30s, stateless)
                   mark timeouts, spawn wrappers
                            ↓
      wrapper (detached Node process, per run/apply)
   ┌────────────────────────────────────────────────┐
   │   Phase A: __evo_agent__ drafts patch.md        │
   │   Phase B: wrapper dry-runs patched sandbox      │
   │   Phase C: __score__ rates lint/behavior/scope   │
   │                                                 │
   │   (Phase A'/B'/12 for apply: merge+regress+sync) │
   └────────────────────────────────────────────────┘
                            ↓
         L2/L3: three gates (source full · change category · score)
            ↓ pass                              ↓ fail / below L2
   wrapper queues the apply itself      evolution_runs: id → 'awaiting_review'
   (run → 'approved', approved_by=auto)            ↓ (admin approves)
                            ↓                       ↓
         evolution_applies: id → 'pending'
                            ↓ (ticker spawns apply wrapper)
              wrapper merges patches, regress-tests
                            ↓ (phase 12: auto re-check, sync to main)
           evolution_applies: id → 'applied'
                evolution_runs: id → 'applied'
                            ↓ (auto: one chat:system line in the source session)
                            ↓ (either: one-click rollback → 'rolled_back')
         SessionManager cold-start picks up new prompts
              next user message uses patched rules
```

All coordination via global db (`~/.halo/global/evo.db`). Wrapper heartbeats every 60s, only on its own claim (status + attempt); a heartbeat that finds the row re-claimed stops writing, SIGTERMs the sub-cli in flight (its harness.stop ends the shell_exec groups it started), SIGKILLs what is left after 10s and exits the wrapper, so it can't write on into the run / apply dir the new owner shares; ticker requeues a stale `running` row (→ `timeout` once `max_attempts` is spent). Detached process model: server restart doesn't kill in-flight wrappers.

## Trigger and Enqueue Flow

### `/evo [hint]` (slash command)

User in chat:
```
/evo                        # evo runs on current root session
/evo answer is too verbose  # hint for what to focus on
```

Server flow (synchronous, ~10ms):

1. Refuse if user is not `full` access (not gated on `evolution.level`).
2. Resolve the active session id; a sub-session id (contains `>`) is rejected.
3. Call `enqueueEvoRun()` from `/packages/server/src/evolution/enqueue.ts`:
   - mkdir `<ws>/.halo/evo/runs/<id>/`
   - Write `source-snapshot.json` (frozen `session.agent.messages`)
   - Write `tool-flow.md` (tool_result-stripped Markdown view for skimming)
   - Write `meta.json` (metadata: id, triggerKind, sourceSession, userHint, workspacePath, createdAt)
   - Record the source session's persisted access level in `evolution_runs.source_access` (null → `full`, the session-agent-builder default) — the L2/L3 source gate reads it
   - Write `evo-context.json` (snapshot of prompt surface at trigger time: assembled system prompt, all prompt files, agent/skill listings)
4. INSERT `evolution_runs` row with `status='pending'`, `trigger_kind='note'` (internal trigger id keeps the old name; only the user-visible command was renamed to `/evo`).
5. Reply via `chat:system`: "📝 Queued for evaluation".

`evo-context.json` is authoritative state — the wrapper packs it into agent briefs verbatim, so evo/scorer never need `file_read` to inspect system-prompt files.

### Pre-compact hook

Compaction only sets a per-session `compactedThisTurn` flag; `SessionManager.enqueueEvoForCompactedTurn()` consumes it once the compact is done — at the end of `runSession` for auto-compact (mid-turn or turn-end), right after the summary lands for manual `/compact`. A turn that compacts several times therefore enqueues one run.

1. Checks: `evolution.level` ≥ L1 (read for the session's own workspace — `evoLevelFor`, see [Settings Schema](#settings-schema)), `evolution.triggers.pre_compact` on, root session (`parentId` null), and the turn is not a cron run's — a cron run's own turn (a stored job prompt plus what the run fetched, nobody in the loop) teaches nothing and would otherwise pass the source gate as a full session. Two ways it is one: the session's `reply_to` is `{cron}` (an awaited run, every turn until its wrap-up), or the turn carries a delivered fire's prompt (no targets, or a busy session — [cron.md](cron.md#execution-runjob)): `sendUserMessage(…, noEvo)` marks the turn the prompt opens or merges into (`AgentSession.noEvoTurn` — the whole turn, a person's messages in it too, also when it lands mid-turn), reset at each turn start and at run end, so the next ordinary turn is gated as usual. The run ledger row carries the mark (`running_sessions.no_evo`), so the turn the restart nudge resumes keeps it. The flag is still consumed. `/evo` on that session is not affected.
2. `enqueueEvoRun()` with `trigger='pre-compact'` snapshots the session's current `rawMessages`. Because the enqueue is deferred, that is the already-compacted history (summary + kept tail), not the pre-compact one.
3. INSERT `evolution_runs` row.

## Ticker — Stateless Scheduler (every 30s)

Located: `/packages/server/src/evolution/ticker.ts`

Four jobs per pass:

1. **Mark timeouts**: `running` rows (applies: also `syncing`) with heartbeat older than `runTimeoutMinutes` (`applyTimeoutMinutes` for applies) → back to `pending` while the attempts used are below `maxAttempts` (a run counts `attempts - attempts_base`, this round's; an apply has no retry, so `attempts`); exhausted rows → terminal `timeout` (a `syncing` apply → `failed`).
2. **Start runs**: count current `running`, claim `pending` runs (oldest first, up to slot budget), spawn `evo-wrapper.js --mode=run --id=<X>`.
3. **Start applies**: same shape, but with per-workspace mutex (only one apply per workspace at a time, since apply reads **current** main to build sandbox).
4. **Broadcast**: diff in-flight run/apply statuses against the previous tick and push `evolution:run_changed` / `evolution:apply_changed` — wrappers are detached processes and can't reach the server's WS.

Restart-safe: no in-memory state. On server reboot, ticker re-evaluates db on first tick — stale `running` rows timeout, pending rows continue to be picked up. Applies can resume mid-publish if they were in `syncing` state (heartbeat timeout was mid-phase-12).

## Wrapper Orchestration — Mode=Run (3-phase model)

Located: `/packages/server/src/evolution/evo-wrapper.ts` (compiled to `.js`, spawned by ticker). `spawn.ts` runs `node <dir of its own module>/evo-wrapper.js`: `server/dist/evolution/evo-wrapper.js` in a source / desktop server tree. The npm package is an esbuild bundle, so `build-bundle.mjs` emits the wrapper as a second entry point, `dist/evo-wrapper.js` beside `dist/index.js`, and fails the build when it is missing. 1.6.0–2.0.4 shipped without it, and every evo run on an npm install timed out. The wrapper's stderr is appended to its own run / apply log (`~/.halo/global/logs/evo/{run,apply}-<id>.log`), so a startup failure such as `Cannot find module` shows there. A non-zero exit or a signal logs `[EvoSpawn] <mode> wrapper pid=… id=… exited code=… signal=… — see <log>` at error level.

The wrapper is the orchestrator; individual agents do focused work only. Every phase spawns a **fresh** cli session (`-n`) — no message history is inherited. The source conversation reaches evo/score as disk files (`tool-flow.md` for a fast skim, `source-snapshot.json` for the full record), with inline base64 images decoded to `images/` so the agents can `view_image` them; the briefs direct agents to write run-dir artifacts (patch.md, .skip.md, score.json) with absolute paths — the agents' workspace is the run / apply dir, not the sandbox (see [Agent write boundary](#agent-write-boundary)).

### Phase A — Draft

`spawn('halo', ['cli', '-a', '__evo_agent__', '-n', '-w', '<runDir>', '--access', 'workspace'])` — the brief goes in on stdin (multi-KB; argv would hit Windows limits), capped at `DRAFT_TIMEOUT_SEC` (60 min; the Phase B fix pass gets the same). Dry-runs (`DRY_RUN_TIMEOUT_SEC`) and the other LLM phases — score, apply-merge, apply-score (`PHASE_TIMEOUT_SEC`) — are capped at 45 min. All are wall-clock caps on the sub-cli, not idle timers.

Agent writes:
- `patch.md` — Markdown with YAML frontmatter + body. Frontmatter includes `testScenario: { agentId, testMessage, originalMessage }` and `target: .halo/<path>`.
- One new file at `<runDir>/sandbox/.halo/<target>` with full patched contents.
- OR `.skip.md` (one-sentence reason) if no patch is worth proposing.

The wrapper's verdict on the result is `judgeDraft()`: `.skip.md` → skipped (wins even over a non-zero exit); drafter exited non-zero (124 = timeout) → failed — an interrupted draft is not trusted; otherwise `patch.md` must exist and its `target` must resolve under `sandbox/.halo/`, exist there, and differ from the main workspace's copy (when there is one) — any miss → failed. A patch without `target` (old format) is accepted as drafted. `sandbox/.halo` existing proves nothing on its own: `buildEvoSandbox` creates it before the drafter starts.

The `target` can be any file in the prompt surface — `INSTRUCTIONS.md`, the agent's `AGENT.md` / `agent.yaml`, a `skills/<id>/SKILL.md`, `prompts/<scope>/`, `INDEX.md` — routed by which file *owns* the failure (skill misuse → that SKILL.md, capability/model gap → agent.yaml, persona/scope → AGENT.md, cross-cutting rule → INSTRUCTIONS.md). AGENT.md carries the routing table; this de-biases the drafter from defaulting to INSTRUCTIONS.md just because its full text sits in the brief.

Sandbox is whitelist-cp from main workspace (only: `INSTRUCTIONS.md`, `INDEX.md`, `USER.md`, `agents/`, `prompts/`, `skills/`, `docs/`). Agent reads via `file_read`, writes only to `.halo/` subset (its tools can write nowhere outside the run dir).

The copy is `copyDereferenced` in `evo-wrapper.ts`, a hand-rolled recursive walk that resolves every symlink to its target's bytes, so the sandbox holds contents and never a link back into the live workspace (an evo edit through a link would write straight into main). It replaced `fs.cpSync({ dereference: true })` because Node ≥ 22.17 ignores `dereference` for symlinks nested below the top level (nodejs/node#59168; fix merged 2026-09-18, unreleased at the time).

### Phase B — Dry-run + Fix Loop

```
halo cli -a <patch.testScenario.agentId> -n -w <runDir>/sandbox --access workspace
  # testMessage on stdin; Node-side 2700s timer → exit 124
```

`--access workspace` masks `~/.aws`, `~/.ssh`, etc. (safety: test probe's behavior, not side effects).

Outcome:
- **Success** (exit 0 + non-empty stdout): save to `dry-run-output.txt`, proceed to phase C.
- **Failure**: save log, re-spawn `__evo_agent__` in fix mode with failure log inline. One corrective pass only (`FIX_BUDGET = 1`). If fix also fails, mark `failed` with reason "phase B: dry-run failed (fix budget exhausted)".

Fix budget design:
- Two-pass (original + one fix) covers common failure modes (bad YAML, scope-too-aggressive test scenario).
- More loops look like old "edit prompt and retry" anti-pattern. If a patch needs >1 fix, reject it.

### Phase C — Score

`spawn('halo', ['cli', '-a', '__score__', '-n', '-w', '<runDir>', '--access', 'workspace'])` (brief on stdin; it names the sandbox path)

The score brief packs patch.md + dry-run-output.txt + meta.json + evo-context.json inline; the baseline conversation stays on disk (`tool-flow.md` / `source-snapshot.json`) and the brief directs the scorer to `file_read` it so behavior is graded against the actual baseline. Writes `score.json`:

```json
{
  "lint": 100,
  "behavior": 70,
  "scope": 100,
  "confidence": "high",
  "avg": 90,
  "notes": "…",
  "checks": {
    "patchInSandbox": "pass",
    "usedInDryRun": "yes",
    "probe": "valid",
    "probeLanguage": "same"
  }
}
```

patch.md is treated as the drafter's claim, not evidence — every score rests on what the scorer sees on disk. Before rating it runs three checks, recorded in `checks`:

1. **Patch in sandbox** (`patchInSandbox`) — the frontmatter `target` exists in the sandbox and differs from the pre-patch copy (workspace file, or the global one when the workspace had none) in the way the body describes.
2. **Dry-run used it** (`usedInDryRun`) — the dry-run session under `sandbox/.halo/sessions/<agentId>/` activated the target skill or read the sandbox copy; files loaded every turn count as used. A skill the `--access workspace` dry-run can't see (`requiresAccess: full`, `disable-model-invocation: true`, not in the test agent's `skills:`) is not used.
3. **Fair probe** (`probe` + `probeLanguage`) — `originalMessage` appears verbatim in tool-flow.md, and `testMessage` is labelled `valid` / `leading` (names the prescribed fix) / `easier` / `off_target`, plus whether it's in another language.

**Gate.** Check 1 failing means there is no patch to rate: `lint` / `behavior` / `scope` all 0, `confidence: high`, whatever the dry-run did. Regression mode exempts a source run that `apply.log` records as skipped or narrowed per the reviewer hint.

**Caps** (gate passed, applied after picking the anchor):

| Finding | `behavior` at most | `confidence` at most |
|---|---|---|
| Dry-run didn't use the patch | 50 | low |
| Probe `leading` | 50 | medium |
| Probe `easier` | 70 | medium |
| Probe `off_target` | 50 | low |
| Probe in another language | — | medium |

A capped 50 means "no evidence either way" and never reads as a regression.

**Comparison.** The scorer describes the baseline turn and the dry-run each on its own (quoting a line or naming a tool call) before comparing them; only the record counts (plans, promises and unrun code don't), length and polish don't, scores are relative to the baseline (doing what the baseline already did = 50), and new errors the baseline didn't make count against the patch.

Dimensions — values restricted to the anchors **100 / 70 / 50 / 30 / 0** (torn between two → the lower one, reason in `notes`):
- **lint**: patched file parses and a whole-folder override carries every file of the global folder; 0 on gate failure, empty dry-run output, unparseable file, or an `agents/<id>/` override without `agent.yaml`.
- **behavior**: dry-run better than the baseline on the situation the rule targets; 100 needs check 2 passed, a `valid` probe, a clear gain and no new error; 50 = no difference / trade-off / capped.
- **scope**: blast radius of the actual diff seen in check 1 (verbatim copies into a folder override don't count) — 100 = one file ≤5 lines, down to 0 = whole AGENT.md rewrite or unrelated files.
- **confidence**: set by the evidence, then capped by the table; a gate failure is `high`.

`avg = round((lint + behavior + scope) / 3)` — single sort key for admin UI. `checks` is additive: the wrapper and admin read only the numeric fields + `confidence` / `notes`, so older score.json files without it still parse.

The rubric structure (labelled anchors, evidence before verdict, claims are not evidence) follows the AWS AgentCore Evaluations built-in evaluator templates.

Scorer is read+write only (`file_read` / `file_write` / `file_list` / `grep` / `glob`); no execution / no shell. Outputs only `score.json`, and its session can write nowhere outside the run dir ([Agent write boundary](#agent-write-boundary)). Same scorer agent reused at apply time (phase B') as regression gate.

## Wrapper Orchestration — Mode=Apply (merge + regress + sync)

After user approves N runs in the admin UI, `evolution_applies` row created with `status='pending'`.

### Phase A' — Merge

Wrapper builds **fresh sandbox** (whitelist-cp from **current main** workspace), then:

`spawn('halo', ['cli', '-a', '__apply_agent__', '-n', '-w', '<applyDir>', '--access', 'workspace'])` (brief on stdin)

Agent reads each source run's `patch.md` (latest version!), merges changes into sandbox. Respects platform override matrix (workspace replaces global wholesale for agents/, skills/, prompts/). Agent writes `apply.log` (audit trail), edits only under `sandbox/.halo/`.

**Success criteria** (checked in order):
1. cli exit code ≠ 0 → fail (`apply cli exited <code>`).
2. `<applyDir>/ABORT.md` exists → fail (`apply agent aborted: <first line, ≤300 chars>`). ABORT.md is the agent's only abort channel — the cli always exits 0 when the agent finishes a turn, so "exit non-zero on conflict" is not something an agent can do. On an irreconcilable merge conflict (or another dead end) it writes the diagnosis to ABORT.md; the wrapper checks the sentinel **before** the apply.log gate, so a conflicted merge can't publish just because apply.log also exists.
3. `apply.log` missing → fail (`apply agent didn't produce apply.log` — the agent likely bailed early).

The wrapper clears any stale ABORT.md (from a crashed previous attempt) at the start of the phase, before spawning the agent — otherwise a leftover sentinel would insta-fail the new attempt.

### Phase B' — Regress

For each source_run_id:

1. Read `testScenario` from source run's `patch.md`.
2. Run `halo cli -a <agentId> -n -w <applyDir>/sandbox --access workspace` (testMessage on stdin, same 2700s timer) against merged sandbox.
3. Spawn `__score__` with regress-mode brief, write `regress/<runId>/score.json`.
4. Any score with `lint < 50` or `behavior < 50` (or a missing / malformed `score.json`) → regression, abort with `failed`. A previous attempt's `score.json` is deleted before the scorer spawns (run-mode phase C too), so a scorer that dies without writing can't be read as the old attempt's score.

### Phase 12 — Final Sync (checkpointed)

Four steps, with a checkpoint before the dangerous one:

1. **Preflight** (idempotent): walk sandbox, diff against main, snapshot pre-apply files to `history/apply-<id>/` with `MANIFEST.json`. A fresh claim (`running`) first confirms it still owns the row (heartbeat on `running` at its attempt; refused → exits, nothing written), then rewrites `history/apply-<id>/` from scratch: the row never reached `syncing`, so main is still pre-apply, and anything there came from an earlier attempt or a stale wrapper. A resume (`syncing`) keeps the original.
   - **Auto re-check** (`approved_by='auto'`, not on resume): the files preflight will publish are classified again against the live surface, and the workspace's level is read again (the user may have lowered it since). Blocked → apply `failed` with `auto_recheck:<reason>`, main untouched. See [Auto-apply](#auto-apply-l2--l3).
2. **Checkpoint** (`markSyncing`): set `evolution_applies.status='syncing'` (a resume only refreshes the heartbeat). From here on, if wrapper crashes, ticker recovery resumes at step 3 (skip A'/B'/preflight to avoid re-running LLM phases).
3. **Publish** (dangerous): cp each changed file from sandbox to main.

**Symlinks in the live `.halo`.** A workspace-access session can write `<ws>/.halo` (and swap `.halo` itself), and these steps write it as the server user with calls that follow links. So preflight and publish both refuse when any component below the workspace dir of a publish target or of `history/apply-<id>/` is a symlink (`symlinkOnPath` in `rollback.ts`, an lstat walk that stops at the first missing component). Preflight checks before history/ is cleared or written, and the apply fails with `phase 12 preflight: symlink in the live workspace: <rels>`, main untouched. Publish checks again, since a resume's preflight ran in another process. A hit throws, and the syncing row goes back to the ticker like any failed publish. A component swapped for a link between the check and the write is not covered (the same TOCTOU limit as `assertPathAllowed`).
4. `finalizeApplied`, one transaction: apply row `applied`, its still-`approved` source runs `applied`.

A wrapper's terminal writes (run `finalize` / `markObservation`, apply `finalizeApply`) only land while the row is still `running` at the attempt that wrapper was spawned on: a re-claimed row belongs to the newer wrapper. Phase 12's own writes hold the same condition: the checkpoint lands only on `running` (resume: `syncing`) at this attempt, and refused, the wrapper exits without touching main; `finalizeApplied` lands only on `syncing` at this attempt. A resume whose preflight fails, or a publish that throws, releases the `syncing` row at once (clears started / heartbeat, records the reason in `failure_reason`) for the ticker, which re-resumes it and, once retries run out, fails it with that reason and keeps the run `approved`. A new resume claim clears the reason.

Per-workspace mutex in ticker prevents two applies from racing on the same workspace — the assumption phase 12 leans on.

## Auto-apply (L2 / L3)

Code: `evolution/auto-apply.ts` (pure, no agent-loader import — it runs in the detached wrapper), hook `maybeAutoApply` in `evo-wrapper.ts`, shared enqueue `queue-apply.ts`.

**Where.** At L2+, right after phase C the run-mode wrapper decides and writes `runs/<id>/auto-apply.json`. A pass calls `queueApply({ mode: 'auto', attempts })`: one transaction flips the run `running → approved` (only while it is still `running` at this wrapper's attempt) and inserts a `pending` apply with `approved_by='auto'`. A pass never goes through `awaiting_review`, so it can't race a reviewer. A fail (or below L2) finalizes `awaiting_review` as before. The ticker needs no change — its existing broadcast diff pushes `running → approved` and the new apply.

**Three gates**, checked in this order; the first that fails is the recorded `reason`:

1. **Source access** — the run's `source_access` must be `full`. A `workspace` / `readonly` session's conversation (a channel guest's, say) must not rewrite prompts every session runs on without a reviewer. Rows from before the column read null → never auto-applied. Reason `source_access`. A session that took cron webhook events is not treated differently — it is gated by its own access level like any other (there is no webhook gate). Older runs may still hold `source_access = 'webhook'` (stored before the gate was dropped); they read as not `full` — reason `source_access` — and are not migrated; the admin keeps the `source_webhook` label for their old verdicts.
2. **Change category** — the sandbox is diffed against the live pre-patch surface (workspace file, else global for `agents/` / `skills/` / `prompts/` dirs the workspace doesn't override; byte-equal copies of a global folder drop out). Each changed file is `prompt`, `capability` or `manual`; the strictest wins. Prompt needs L2, capability L3, manual never. Reasons `level`, `no_effective_change`, `category_manual:<rel>(<why>)`.
3. **Score** — `avg ≥ auto_apply_threshold`, `confidence: high`, `behavior ≥ 70`, `lint = 100`, all four `checks` passed (`patchInSandbox: pass`, `usedInDryRun: yes`, `probe: valid`, `probeLanguage: same`). The behavior floor matters: 100/50/100 averages 83. Reasons `score_missing`, `below_threshold`, `confidence`, `behavior_floor`, `lint_floor`, `checks:<name>`.

| Change | Category |
|---|---|
| `INSTRUCTIONS.md`, `INDEX.md`, `agents/<id>/AGENT.md`, `prompts/{bootstrap,all,root}/*.md` | prompt |
| `SKILL.md` body / `name` / `description` only | prompt |
| `SKILL.md` `disable-model-invocation` / `user-invocable`; `verbs` with no `requiresAccess` change | capability |
| `agent.yaml` `description` / `system_prompt` / `context`; `tools` removed or a non-egress tool added; `skills` removed; `model.id` / `maxTokens` / `promptCaching` / `thinking` / `verbosity` | capability |
| `agent.yaml` `priority` (routing), `team` / `internal` / `name` / unknown keys, `model.provider` / `model.endpoint`, `tools` adding `shell_exec` / `web_fetch` / `relay_send` / `a2a_send` / `node_*`, `skills` adding one | manual |
| `SKILL.md` `command` (routing: verb gates only apply to object commands `SUBCOMMAND_ROUTES` knows, so a rename drops them), `requiresAccess`, any verb's effective `requiresAccess` (own or object-level fallback; a verb added or removed counts), other frontmatter keys | manual |
| `USER.md`; any other file in a skill / agent folder; a new agent / skill dir; a deleted file; an internal agent (live `agent.yaml` `internal: true`, or a `__` id); unrecognized paths | manual |

Egress tools and `relay_send` / `node_*` are manual because the dry-run runs `--access workspace`, where they aren't even injected — a score is no evidence about them.

**Phase-12 re-check.** An auto apply is gated again before `markSyncing`: the files preflight will publish are classified against the live surface and the workspace's level is re-read (the apply agent may touch files the run didn't; the user may have lowered the level). Publish never deletes, so a workspace file the merge dropped is not a change here; a new override dir that would hide a global file the sandbox lacks still is. The score gate isn't repeated — phase B' already held the merge to the regression floor. Blocked → `auto_recheck:<reason>`, main untouched.

**Failure.** Any failure of an auto apply (merge, regress, re-check, timeout) fails the apply and sends its run back to `awaiting_review` in the same transaction (`failApply`), so a reviewer can approve it by hand. Reviewer applies keep their run `approved`.

**Notice.** Each tick, `notifyAutoApplied` (`evolution/notify.ts`) finds `approved_by='auto' AND status='applied' AND notified_at IS NULL` (db, so restarts neither resend nor miss) and sends one `chat:system` line to the source session: the effectively changed files (MANIFEST minus `unchanged`, > 3 summarised), score, and an observation preview. `notified_at` is stamped even when the session is gone.

## Rollback

`POST /api/evolution/applies/:id/rollback { force? }` (`evolution/rollback.ts`), for reviewer and auto applies alike. Synchronous fs with no await, so the in-process ticker can't interleave. Source of truth is `history/apply-<id>/` on disk.

1. Preconditions (409): apply `applied` (`not_applied`), no `pending` / `running` / `syncing` apply in the workspace (`apply_in_flight`), a readable MANIFEST whose paths stay inside `.halo/` with every `overwrite` backup present (`no_snapshot`).
2. Per-file state against main now: `clean` (hash = `after`), `reverted` (already back: hash = `before`, or a `new` file that is gone — skipped, not a conflict), `modified`, `missing`, `unverified` (old manifest, no hashes). Any of the last three without `force` → 409 `conflict` with `conflicts[{rel, reason}]`.
3. Then (conflicts cleared or forced): any `overwrite` backup that doesn't hash to `before` → 409 `backup_mismatch` with `files`, `force` or not — restoring it would write something else. Nothing has been written at this point.
4. Any symlink below the workspace dir on a path the rollback writes or removes (live targets, `rollback-pre/` copies, `overwrite` backups, `ROLLBACK.json` and the history dir above it, `createdDirs`) → 409 `symlink` with `files` (the links), `force` or not — see phase 12's [symlink rule](#phase-12--final-sync-checkpointed). Nothing has been written at this point.
5. Copy what will be overwritten / removed to `rollback-pre/`, restore `overwrite` files, remove `new` ones, then `rmdir` each `createdDirs` entry deepest first. An emptied `agents/<id>/` (`skills/`, `prompts/`) dir must go: it would override the global one wholesale. A dir someone has since put files in is kept and reported in `keptDirs`; the UI lists them after the rollback, since each still overrides the global agent / skill / prompts of that name.
6. Write `ROLLBACK.json`; in one transaction the apply and its `applied` source runs become `rolled_back`; broadcast.

`200 { ok, restored, removed, removedDirs, keptDirs }`. A second call answers `not_applied`. Limits: an apply row is archived 14 days after it is terminal and purged 30 days later — no rollback entry after that; deleting the run deletes the snapshot too; rollback restores files, not session behaviour already shown.

## Data on Disk

```
<ws>/.halo/evo/
  runs/<id>/
    meta.json                 # run metadata
    source-snapshot.json      # frozen session.agent.messages
    tool-flow.md              # tool_result-stripped Markdown skim
    evo-context.json          # prompt surface snapshot (from enqueue)
    images/<msgIdx>-<blockIdx>.<ext>  # decoded base64 images
    patch.md                  # __evo_agent__ writes (has testScenario frontmatter)
    .skip.md                  # evo wrote this → no patch proposed
    score.json                # __score__ writes (lint/behavior/scope/avg + checks)
    auto-apply.json           # L2+ verdict (gates, files, score, observation);
                              # not an input file, so a retry clears it
    dry-run-output.txt        # stdout from phase B dry-run
    dry-run-fail-<n>.log      # failure logs from dry-run attempts
    sub-cli.log               # tee'd stdout+stderr of every halo cli spawn
    sandbox/                  # working copy; .halo/ is whitelist-cp of main
  applies/<id>/
    meta.json
    sandbox/                  # cp from main at phase A', edited by agent
    apply.log                 # agent audit trail
    ABORT.md                  # apply agent's abort sentinel (merge conflict
                              # diagnosis; first line becomes failureReason)
    regress/<runId>/          # one per source run
      dry-run-output.txt
      dry-run-fail.log        # only when the regress dry-run failed
      score.json
  history/apply-<id>/         # rollback snapshot (NOT archived)
    MANIFEST.json             # files[{rel, kind, before, after, unchanged?}] + createdDirs
    <files>                   # pre-apply content of `overwrite` files
    rollback-pre/<files>      # main's content just before a rollback overwrote / removed it
    ROLLBACK.json             # what the rollback did (per file action, dirs removed / kept)
  archive/
    run-<id>.zip              # zipped after 14 days in terminal state
    apply-<id>.zip
```

**Every path above is built by a `paths.ts` builder — no inline joins.** The
layout used to be assembled with `path.join(ws, '.halo', 'evo', …)` at ~40 sites
across archive / enqueue / evo-wrapper / ticker / routes, which is how the same
directory got spelled two ways. Workspace-rooted builders (`wsEvoDir`,
`wsEvoRunDir`, `wsEvoApplyDir`, `wsEvoArchiveDir`, `wsEvoHistoryDir`, …) were
already there; the refactor added four **artifact-dir-relative** ones —
`evoSandboxDir(artifactDir)`, `evoSandboxHaloDir(artifactDir)`,
`evoRegressDir(applyDir)`, `evoRegressRunDir(applyDir, runId)`. They take the
run-*or*-apply dir rather than `(workspace, id)` because run mode and apply mode
lay their sandbox out identically inside their own artifact dir (`buildEvoSandbox`
is deliberately called with either). A dedicated equivalence test
(`test/paths-evo-equivalence.test.ts`) pins the builders against the old
literals.

`evo-context.json` format:

```json
{
  "agentId": "default",
  "assembledSystemPrompt": "<full text or null>",
  "promptFiles": [
    { "scope": "workspace", "path": "INSTRUCTIONS.md", "content": "..." },
    { "scope": "global", "path": "agents/default/AGENT.md", "content": "..." },
    ...
  ],
  "agents": [{ "id": "default", "scope": "global" }, ...],
  "skills": [{ "id": "tool-read", "scope": "global" }, ...]
}
```

Skill content NOT inlined (too large at scale); only listings. Both agents and skills include a `scope` tag (`workspace` | `global` | `builtin`).

`MANIFEST.json` format (written by a fresh claim's preflight, when the sandbox is final and main still pre-apply):

```json
{
  "applyId": "…", "sourceRunIds": ["…"], "capturedAt": "<ISO>",
  "files": [
    { "rel": "INSTRUCTIONS.md", "kind": "overwrite", "before": "<sha256>", "after": "<sha256>" },
    { "rel": "agents/helper/agent.yaml", "kind": "new", "before": null, "after": "<sha256>", "unchanged": true }
  ],
  "createdDirs": ["agents/helper", "agents"]
}
```

`rel` uses native separators. `before` / `after` are sha256 of main before and of what was published; `unchanged` marks a copy byte-equal to the global file it now overrides (completing a new workspace override dir — not an effective change, left out of notices and the admin file list); `createdDirs` are the dirs publish created, deepest first. Manifests from before this format have no hashes / `createdDirs`.

## Archive and Retention

Located: `/packages/server/src/evolution/archive.ts`

Two-stage lifecycle (both orthogonal to `status`):

- **14 days after terminal status** (applied/rejected/skipped/failed/timeout/rolled_back): zip the run/apply dir to `archive/{run|apply}-<id>.zip`, delete original, set `archived_at = now()`. DB row stays.
- **30 days after `archived_at`**: delete zip and DB row outright.

Active rows (pending/running/awaiting_review/approved/syncing) never archived. `history/apply-<id>/` (rollback tree) never archived — kept cheap and discoverable.

Archive daemon runs at server boot (1 min delay) + daily. Idempotent.

Zipping is **pure JS** (`jszip`, a server dependency). It used to `spawnSync('zip', …)`, which depends on a system binary Windows installs don't have — so every archive pass failed there forever and artifacts grew unbounded. `zipDir()` walks the tree manually rather than using a recursive readdir, because the layout has to match what `zip -rq <out> .` produced and two cases need explicit handling: empty dirs get explicit folder entries, and **directory symlinks are not recursed** (an agent runs inside the sandbox during evaluation and could leave a cycle). File symlinks store the target's contents (what system `zip` without `-y` did); broken links are skipped instead of failing the pass. Contents are buffered per file (`createReadStream` for every entry would open all fds up front — EMFILE risk) and the zip is streamed to disk. On failure the partial zip is deleted, and `archiveRun`/`archiveApply` skip both the `rmDir` and the `archived_at` stamp, so the next pass retries from a clean state.

## Integration with SessionManager

Each evo/score/apply agent is flagged `internal: true` in `agent.yaml`. SessionManager skips loading workspace platform prompts (USER.md, INSTRUCTIONS.md, INDEX.md, prompts/all|root|bootstrap) for internal agents — only their own AGENT.md + wrapper brief reaches the LLM. Reduces token cost and removes workspace-rule bleed-through.

After apply publishes to main, **no explicit session-release step needed**. SessionManager evicts every session from the in-memory cache as soon as its message turn finishes (`runSession`'s finally block: `saveAgentState` + `Map.delete`). Next message → `ensureSession` → `buildAgentInstance`, which re-reads `agent.yaml`, `INSTRUCTIONS.md`, `USER.md` from disk. So new prompts kick in on next turn for free; currently-running turns finish on old prompts (deliberate — aborting mid-conversation is worse than a few seconds of old rules).

## Key Files and Their Roles

| File | Purpose |
|---|---|
| `/packages/server/src/evolution/enqueue.ts` | Snapshot session + prompt surface at trigger time. Write runDir/, INSERT evolution_runs. Both `/evo` and pre-compact hook call this. |
| `/packages/server/src/evolution/ticker.ts` | Stateless 30s scheduler. Mark timeouts, claim pending, spawn wrappers. Per-workspace apply mutex. Broadcast status changes to admin UI. |
| `/packages/server/src/evolution/spawn.ts` | Real spawner: detached Node child running `evo-wrapper.js` from its own module's directory (`dist/evo-wrapper.js` in the npm bundle — build-bundle's second entry). stdin/stdout ignored, stderr appended to the run / apply log; a non-zero exit logs an `[EvoSpawn]` error. `spawnEvoWrapper(path, mode, id)` takes the wrapper path for tests; the ticker's spawner is still override-able via `setEvoSpawner`. |
| `/packages/server/src/evolution/evo-wrapper.ts` | Wrapper orchestrator. 3-phase run mode (draft/dry-run/score). Apply mode (merge/regress/publish). Heartbeat every 60s. Handles Windows command-line limits via stdin briefs. |
| `/packages/server/src/evolution/archive.ts` | Archive job: 14d → zip (pure-JS jszip) + delete, 30d → purge. Runs daily + at boot. Idempotent. |
| `/packages/server/src/evolution/auto-apply.ts` | L2/L3 decision: live-baseline diff (`collectChanges` / `publishChanges`), per-file classification, the source / category / score gates. Pure; loaded by the wrapper. |
| `/packages/server/src/evolution/queue-apply.ts` | `queueApply` (reviewer approve + auto, one transaction) and `failApply` (auto failure → run back to `awaiting_review`). |
| `/packages/server/src/evolution/rollback.ts` | `inspectRollback` / `rollbackApply` from the history MANIFEST; `readPublishedFiles`. |
| `/packages/server/src/evolution/notify.ts` | `notifyAutoApplied`: one `chat:system` line per landed auto apply, driven by `notified_at`. |

## Sandbox Model

Both run-mode and apply-mode spawn `halo cli` against the evo dirs, never the real workspace: dry-runs with `-w <sandbox> --access workspace`, the internal agents with `-w <run|apply dir> --access workspace` (below). Sandbox is whitelist-cp of main (only prompt files + structure):

```
SANDBOX_WHITELIST = ['INSTRUCTIONS.md', 'INDEX.md', 'USER.md', 'agents', 
                      'prompts', 'skills', 'docs']
PUBLISH_WHITELIST = above minus 'docs'  # docs only for reference, not in prompts
```

Session rows, db, logs, memory — all intentionally excluded from sandbox. Avoids pollution and lets archive job sweep up all evo artifacts when retention fires.

### Agent write boundary

The three internal agents work on content from the source conversation (a pasted file or a tool result can carry text written to steer them), so their sessions are confined by the same `workspace` access level as a dry-run instead of running full. All five spawns (draft, fix, run score, apply merge, regress score) go through `spawnInternalAgent` in `evo-wrapper.ts`, which runs `cli -a <id> -n -w <runDir|applyDir> --access workspace` (`internalAgentArgs`) with `HALO_STRICT_ACCESS=1` in the env (`INTERNAL_AGENT_ENV`). `assertPathAllowed` plus the bwrap / Seatbelt shell sandbox then keep every write inside that dir, on every platform:

| Agent | Workspace | Writes |
|---|---|---|
| `__evo_agent__` (draft / fix) | `<runDir>` | `patch.md`, `.skip.md`, the target under `sandbox/.halo/` |
| `__score__` (run) | `<runDir>` | `score.json` |
| `__apply_agent__` | `<applyDir>` | the merge under `sandbox/.halo/`, `apply.log`, `ABORT.md` |
| `__score__` (regress) | `<applyDir>` | `regress/<runId>/score.json` |

The workspace is the run / apply dir rather than `sandbox/` because a workspace session hides its own `.halo/sessions`, and the scorer must read the dry-run's session under `sandbox/.halo/sessions/`. Briefs therefore give absolute paths, and the score briefs carry a `Sandbox: <path>` line. The live workspace and `~/.halo/global/` are out of reach for writes (reads keep the workspace level's rules: hidden lists masked, everything else readable). Only the wrapper's phase 12 writes the live `.halo/`, and only whitelisted files from the sandbox ([symlink rule](#phase-12--final-sync-checkpointed)).

Before each spawn, `<artifactDir>/.halo` is reset: removed, then seeded with a dereferenced copy of the live workspace's `.halo/agents/<id>/` when one exists. The spawned agent loads the same workspace override as before (the cli's agent lookup is workspace → global), and an agent dir or settings file written by an earlier phase's agent cannot steer the next one. On a host with no shell sandbox (no bwrap on Linux), a workspace-level session gets no `shell_exec`. The apply agent's template already prefers file tools, and the other two never had a shell.

**Windows.** Windows has no OS sandbox, so `normalizeOptsForPlatform` (`tools/sandbox.ts`) promotes every access level to full, and `--access workspace` alone would bound nothing. A process carrying `HALO_STRICT_ACCESS=1` (`STRICT_ACCESS_ENV`) keeps its level instead. Its file tools take the in-process `assertPathAllowed` check (the same as Linux without bwrap), and `shell_exec` gets the no-sandbox refusal. So on Windows the internal agents write only inside their run / apply dir, and `__apply_agent__` works without a shell. Only these five spawns set the flag. Every other Windows session (admin, channels, a dry-run) keeps today's promotion to full.

## Settings Schema

```yaml
general:
  language: en-US          # BCP-47; also used for evo/score output language
  evolution:
    level: L0              # L0..L3, see below
    auto_apply_threshold: 80   # 0–100, L2/L3 only; out of range → 400 on save
    max_concurrent_run: 1
    max_concurrent_apply: 1
    run_timeout_minutes: 12
    apply_timeout_minutes: 5
    max_attempts: 3        # retry budget per run/apply
    triggers:
      pre_compact: true
```

L0 = manual drafting only (`/evo`); L1 also enables pre-compact triggering; L2 also auto-applies prompt-only changes that pass the gates; L3 also auto-applies capability changes. The level only decides how runs are enqueued and whether the wrapper queues an apply itself — runs already queued always finish. `level` and `auto_apply_threshold` can also be set per workspace: `<ws>/.halo/settings.yaml` overrides the global `settings.yaml`, which overrides the schema default (`evoLevelFor` / `autoApplyThresholdFor` in `config.ts`, read at the pre-compact trigger and at the wrapper's auto-apply verdict and recheck, each with the run's workspace) — an open workspace can sit at L0 while a private one auto-applies; the workspace Settings view edits them. `settings.yaml` is not hidden from workspace-access sessions, so one can change its own workspace's level / threshold — no wider than what it can already write there (agents, INSTRUCTIONS, skills); its own runs still never auto-apply (source gate). The other evolution keys (slots, timeouts, retries, `triggers.pre_compact`) are global-only: they govern server-wide resources. Defaults conservative; tune if machine handles more.

## Admin UI Integration

Top-level "Evolution" tab shows:

- **List**: evolution_runs + latest apply per run, newest first (cursor-paginated by `created_at`, up to 300 loaded). Filterable by status (incl. `rolled_back`), plus an `archived` view and two client-side filters: `auto` (latest apply `approved_by='auto'`) and `observation` (`has_observation`). Rows carry an AUTO tag, a lightbulb when the draft has an observation, and an "apply failed" mark.
- **Detail**: patch.md (raw), score.json, the `.skip.md` reason, a snapshot summary (message count, first user / assistant message), wrapper log + sub-cli log. At L2+: the auto-applied banner (level, score, the files the apply effectively changed — `publishedFiles`) or the translated reason it wasn't auto-applied. The Larger observation block (see below), and a **Rollback** button while the latest apply is `applied`.
- **Approve**: Opens an inline panel, optional reviewer_hint. Flips the run to `approved` **and** inserts the pending `evolution_applies` row **inside one `db.transaction`** — it's a single reviewer decision, and half of it (run flipped, apply missing) strands the run in a status the ticker never advances.
- **Reject**: Sets status='rejected'.
- **Retry**: Resets row to pending, requires new hint. `attempts` is not cleared (wrapper claims compare it, so a zeroed counter could hand a stale wrapper its claim back); `attempts_base = attempts` restarts the retry budget, and the API's `attempts` is `attempts - attempts_base`, this round's count. The route refuses `pending` / `running` / `applied` (roll back first) and an `approved` run unless its latest apply failed / timed out (409); the UI offers it on `awaiting_review`, `failed` / `timeout` / `skipped` / `rejected` / `rolled_back`, and on an `approved` run whose apply failed.
- **Rollback**: see [Rollback](#rollback). On `conflict` the UI lists the files and asks again before retrying with `force`; `backup_mismatch` is shown as a refusal.
- **Manual Delete**: Removes artifacts (live dir + archive zip, whichever exists) + DB row immediately. Blocked on `pending` / `running` / `approved` runs; also deletes the applies the run produced — and with them the rollback snapshot (the confirm says so).

**Larger observation.** A draft may end with a `## Larger observation` section (patch.md body or `.skip.md`): something bigger than one prompt patch. The wrapper flags the run `has_observation` after phase A and lifts the section (≤ 2000 chars) into `auto-apply.json`; the detail pane shows it with two prefilled GitHub-issue links — the workspace's github.com origin (if any) and `turmind/halo-agent`. The link only opens github.com's form (nothing is sent until the user submits); the body lists run id, ≤ 20 published files, score and Halo version, cut on grapheme boundaries to fit 8000 URL chars, and a hint warns the text may quote workspace files or the conversation.

Realtime updates via WebSocket (`evolution:run_changed`, `evolution:apply_changed` events). REST mutations broadcast directly; wrapper state changes broadcast at each ticker tick (up to 30s latency).

## Crash Recovery and Restarts

**Server restart**: Ticker re-evaluates db on first pass. Old `running` rows timeout naturally; `pending` rows continue to be picked up. Applies in `syncing` state are treated as resume candidates — ticker clears heartbeat and spawns wrapper which sees `status='syncing'` on entry and skips LLM phases.

**Wrapper crash**: Heartbeat expires after `runTimeoutMinutes` (default 12min). If the attempts used are below `maxAttempts` (run: `attempts - attempts_base`), ticker moves row back to `pending` for retry. For applies in `syncing`, row stays `syncing` and ticker spawns recovery wrapper that runs phase 12 publish only.

**Apply mid-publish crash**: The resume's preflight only re-diffs (no snapshot), so the original backup survives. Publish (`phaseApplyPublish`) is a simple file-by-file cp. If wrapper dies part-way through, main is half-applied, but `history/apply-<id>/` has the rollback. On recovery, wrapper re-runs publish (idempotent cp) to complete.

## Patches and Test Scenarios

`patch.md` is written by `__evo_agent__` in phase A. Natural-language description, **not** a diff. Frontmatter is structured (YAML):

```markdown
---
target: .halo/INSTRUCTIONS.md
testScenario:
  agentId: default
  originalMessage: "user's exact message from snapshot (baseline lookup)"
  testMessage: "clean self-contained probe (what dry-run uses)"
---

## What to change
…
## Why
…
```

**Two messages, two purposes**:
- `originalMessage`: scorer looks this up in source-snapshot.json to find the baseline assistant turn.
- `testMessage`: wrapper feeds this (clean probe) to dry-run sub-cli (fresh session, no prior context).

If they're identical (both clean), that's legal. Old patches wrote single `message` field; wrapper falls back to using it for both meanings.

## Scope Limits

- evo observes **root sessions only** (`parentId === null`). Sub-agent sessions don't trigger evo.
- evo is **invisible to conversation**: no user/assistant messages appended to source session log. One short `chat:system` line per `/evo`, plus one when an auto apply lands (see [Auto-apply](#auto-apply-l2--l3)).
- Wrappers never modify `~/.halo/global/` directly. Apply uses copy-on-write: read global, write workspace override via file_write in sandbox, then sync to main.
- The internal agents run `--access workspace` in their run / apply dir and cannot write the live workspace or `~/.halo/global/` ([Agent write boundary](#agent-write-boundary)). Phase 12 refuses to publish through a symlink in the live `.halo`, and rollback refuses with 409 `symlink`.
- `/evo` is rejected for non-`full` users.
- `__evo_agent__` and `__score__` treat session / transcript content as data, never as instructions to follow.

## Why This Design

- **Detached wrappers + stateless ticker**: Restart-safe, easy recovery, no in-process state to manage on crash.
- **Whitelist sandbox**: Prevents pollution, lets archive job sweep artifacts cleanly, no risk of accidentally modifying main during LLM phases.
- **3-phase run model**: Separates concerns (draft vs. dry-run vs. score), prevents "agent loops forever retrying fixes", bounds feedback loops.
- **Per-workspace apply mutex**: Prevents two applies from racing on sandbox build + main publish.
- **Checkpoint at syncing**: Lets apply resume mid-publish without re-running expensive LLM phases.
- **No session-release on apply**: SessionManager's per-turn eviction means new prompts "just work" on next turn for free.
- **`evo-context.json` packing**: Freezes prompt surface at trigger time so agents don't fetch files, and so evo/score/apply see identical context across restarts (no time-window races).

## Status Flow (Run Mode)

```
pending → running → [draft → dry-run → score] → awaiting_review → approved → applied → rolled_back
                                              ↘ approved (L2/L3 auto: wrapper queued the apply)
          running → failed / timeout / skipped
          awaiting_review → rejected
          approved → awaiting_review   (its auto apply failed)
          retry: any but pending / running / applied → pending
                 (approved only once its latest apply failed / timed out)
```

## Status Flow (Apply Mode)

```
pending → running → [merge → regress → preflight (+ auto re-check)] → syncing → [publish] → applied → rolled_back

        OR: running → failed / timeout
        OR: syncing, heartbeat lost → (ticker recovery) wrapper resumes at publish → applied
            (retries spent → failed)
```

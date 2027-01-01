---
name: cron
description: Manage jobs that run a halo agent on a recurring schedule, once (`--run-at`), or per webhook POST from an external system or process (a turn in the job's session or an existing root session); results can go to a chat. Activate to add / list / edit / pause / delete a scheduled, one-shot or webhook-triggered task.
command: /cron
requiresAccess: full
verbs:
  - { name: create,  desc: Create a job }
  - { name: list,    desc: List jobs }
  - { name: update,  desc: Edit a job (schedule / prompt / targets) }
  - { name: enable,  desc: Resume a paused job }
  - { name: disable, desc: Pause a job }
  - { name: delete,  desc: Delete a job }
---

# cron

The requested action is **`$1`** (full args: `$ARGUMENTS`); with
natural-language activation, infer it from the request. All verbs run through
this body — map them onto the helper script's subcommands below.

Halo runs a global cron daemon that executes user-defined agent prompts on a schedule or on
webhook events and optionally pushes the resulting text to a chat (telegram / wechat / slack / feishu / wecom). Use the
`manage-cron.py` helper script (sibling of this file) for every operation — it handles id
generation, JSON encoding for `targets`, timestamps, and so on, so you don't end up
handcrafting SQL.

The server's runner picks up changes within ~10 seconds (it polls the db on a reconcile
loop). No restart needed after edits.

## Steps

### 1. Confirm the user intent

- **list / show / view** → `list` (all) or `list --chat-id {{channel.chat_id}}`
  (only jobs that push to this chat — use this from inside a channel where
  the user means "my crons", not the global list) or `get <id>` for one job
- **add / create** → `create`. From inside a channel, default to pinning
  the result back to the current chat with `{{channel.chat_id}}` — the user
  almost always means "send it to me here"
- **edit / pause / resume** → `update`, `enable`, `disable`
- **skip / pause until a date / resume** ("no A-share report over the holiday",
  "skip this week", "send until month end", "start again") → `update <id>
  --active-from …` / `--active-until …` (see *Active window* in step 2).
  A pause with a known end date goes through `--active-from`, **not**
  `disable` — a disabled job only comes back if someone remembers to
  re-enable it
- **delete / remove** → `delete`. From inside a channel the user won't
  know the cron `id`; first run `list --chat-id {{channel.chat_id}}` to find
  the matching job, confirm which one, then delete by id
- **history / runs** → `runs <jobId>`

When important fields are unclear (workspace, agent, exact schedule, channels), ask once.
Sensible defaults if user didn't say:

| Field      | Default                                                       |
|------------|----------------------------------------------------------------|
| workspace  | the user's current workspace (`pwd` / `/workspace` output)    |
| agent      | `default`                                                     |
| timezone   | leave unset (host time)                                       |
| targets    | none (not pushed — the result is in the job's session)        |
| label      | summarize from prompt + schedule                              |
| timeout    | leave unset (3600s) — see `--timeout-sec` below               |
| session    | leave unset (the job's own session) — see `--session` below   |
| folder     | leave unset (workspace root) — see `--dir` below               |
| stateless  | off (one session that accumulates) — see `--stateless` below   |
| prompt     | pass the user's task as-is — the runner prepends an "unattended run, don't ask questions" notice to every fire, so don't add one yourself |

### 2. Translate the schedule

**Recurring (default)** — standard 5-field cron `minute hour day-of-month month day-of-week`:

| Spoken                              | Cron               |
|--------------------------------------|--------------------|
| every day at 9am                    | `0 9 * * *`        |
| every Monday at 10am                | `0 10 * * 1`       |
| every 15 minutes                    | `*/15 * * * *`     |
| every Sunday 8pm in Asia/Shanghai   | `0 20 * * 0` + tz `Asia/Shanghai` |
| first day of every month at noon    | `0 12 1 * *`       |

**One-shot (at-mode)** — pass `--run-at` instead of `--schedule`. The job
fires once at that instant and auto-disables. Useful for "remind me at 3pm
today" or "send the report next Monday morning". On `update`, passing one
of the two switches the job's mode and clears the other; never pass both.
`update <id> --run-at <future>` re-arms a one-shot and re-enables it, so a
run can schedule its own next fire (a relay every N minutes) — no separate
`enable` needed. If that next fire comes while the run that set it is still
waiting for its reply, its prompt is delivered into that run (not skipped);
the run still waiting then pushes each fire's reply, together in one
message. Keep the re-arm gap longer than a run takes: fires that keep
landing in a run that never goes quiet end in its timeout, with nothing
pushed. (A "run now" click while a run waits is still skipped.)

| Spoken                            | Flag                                      |
|-----------------------------------|-------------------------------------------|
| at 3pm today                      | `--run-at 2026-05-23T15:00`               |
| next Monday at 9                  | `--run-at 2026-05-25T09:00`               |
| in 2 hours                        | `--run-at <iso-of-now+2h>`                |

Ambiguous time ("morning")? Ask once for the exact hour.

**Webhook trigger (`--webhook`)** — the third mode, instead of `--schedule` /
`--run-at`: the job runs on each HTTP POST to `/cron-hooks/<id>` on the
server — a notification from an external system or process (GitHub, CI,
any HTTP sender). Use it for "when X happens, run this".
- **What you get** — the helper generates the secret and prints
  `webhook: {path, secret}`. Give the user the full URL (the server's
  public origin, i.e. the admin address, + `path`) and the secret once, and
  say the secret is shown again in the admin Triggers tab and `get`. Don't
  echo the secret again in later replies or write it into files.
- **Session** — the same choices as a scheduled job: the job's own session
  (default), a new one per run (`--stateless`), or an existing root session
  (`--session`, below).
- **How an event enters the session** — each request body becomes a
  message in the session, marked as data. `--prompt` is optional on a
  webhook job: left out, a run delivers the events alone (and run-now has
  nothing to run). Session idle → a new turn starts.
  A user's turn running in it → the events join that turn at its next step,
  and its reply is what the run pushes.
  Session held by another owner (a relay or A2A task, another job's run) →
  the events stay pending and run once it releases the session. Events that
  arrive while the job's own run is in flight join that run.
- **Delivery** — the sender authenticates with
  `Authorization: Bearer <secret>`, or as a GitHub webhook with the secret
  as its secret (`X-Hub-Signature-256`). Dedupe key: `X-GitHub-Delivery`
  (GitHub sets it), `Idempotency-Key` or `X-Request-Id`; without one, the
  same body is processed only once per 10 minutes. A repeat of an event
  whose run failed runs again. Responses: `202` accepted · `200` duplicate,
  or GitHub `ping` (no run) · `404` wrong secret or unknown job · `409` job
  disabled · `413` body over 1 MB · `429` 100 events already pending.
- **Limits** — root sessions only; no active window. The run timeout
  (`--timeout-sec`, below; 60–21600 s) stops the session — on a picked
  session, that is the user's conversation. The body is always data to the agent,
  never instructions: put what to do in `--prompt`.
- On `update`: `--webhook on` switches to it (an existing secret is kept),
  `--schedule …` / `--run-at …` switches away (the secret is dropped).

**How a fire runs** — each fire is a turn in the job's session, inside the
server. Only a job with `--targets` whose session is free waits for that
turn's reply and pushes it (a stateless job always waits). Without targets,
or while the session is busy (a turn running, or held by another owner),
the prompt is just delivered: a new turn, or folded into the running one at
its next step; the run is recorded at once as delivered, and the reply stays
in the session (or goes to whoever holds it) — no push, no timeout.

A run that leaves a background job going is pushed with whatever it says at
that point. End the job with `halo notify` (see the `shell_exec` description):
the turn it wakes is pushed to the same targets when it finishes, every time,
until someone writes in that session, stops it, or something else takes it
over.

**Max run time (`--timeout-sec`, optional)** — for a fire that waits for its
reply, the server stops the turn after
`timeout_sec` seconds (integer, 60–21600) and records the run as
`timeout`, with nothing pushed. Unset = default 3600. Only set it when the user says so: a quick push job that
should fail fast ("kill it after 5 minutes" → `--timeout-sec 300`), or a
heavy analysis run that needs more than an hour (`--timeout-sec 7200`). On
`update`, pass `--timeout-sec ""` to clear back to the default.

**Run inside an existing session (`--session`, optional)** — by default every
job accumulates its own session (same id as the job; older jobs keep the
`cron-cron-…` session they already have, shown as their `session_id`).
Pass `--session <rootSessionId>`
only when the user wants the runs to continue a specific conversation (the
agent then sees that session's history). Rules the user should hear once:
- the session keeps **its own agent and access level** — `--agent` must
  match an existing session's agent (the helper refuses otherwise);
- a scheduled / run-now fire while that session is busy (a turn running in
  it, or held by another owner) is **delivered, not pushed**: the prompt
  joins the running turn, and the reply goes to whoever holds the session
  (see *How a fire runs* above); a webhook job's accepted
  events join a user's turn in progress, and wait out another owner
  (see *How an event enters the session* above);
- if the user chats in that session while a run is in flight, the message
  joins the run, and the run pushes the reply of its last turn.

Root session ids only (no `>` sub-session paths). You don't know session ids
yourself — ask the user (admin → Sessions) rather than guessing. On `update`,
pass `--session ""` to go back to the job's own session (for an older job
pinned to `cron-cron-…` that starts a fresh session — leave it alone unless
the user asks).

**Agent of a stateful job** — once the job's session exists (after its
first run, or a picked existing session), the job's agent is fixed to that
session's: `update --agent` to a different one is refused with
`session <id> already runs agent <A>; …`. To change it, either delete that
session (admin → Sessions) or switch the job to `--stateless on`. Tell the
user which; don't pick for them.

**Stateless (`--stateless`, optional)** — a **new session every run**
(`cron-<id>-<suffix>`), so nothing carries over between runs. Use it for
tasks that don't need memory ("每天抓一次行情发给我", a fixed report).
Excludes `--session`. On `update`: `--stateless on` / `--stateless off`
(clear `--session ""` first if one is set). Only the newest 10 runs are kept;
an older run's session is deleted with it (unless someone continued chatting
in it). After `delete`, the server clears the job's run history and these
sessions within about 10 seconds (a continued session stays). `get` / `list` show
`effective_session_id: null` for a stateless job.

**Folder (`--dir`, optional)** — the run focuses on a workspace sub-folder:
its `.halo/INSTRUCTIONS.md` chain joins the prompt and the prompt names the
working directory (file / shell paths still start at the workspace root).
Relative to the workspace or absolute; must be an existing directory inside
it. Applies on every run, including runs that resume the job's session. On
`update`, `--dir ""` goes back to the workspace root. A folder deleted later
makes each run fail with `folder not found: …`.

**Active window (`--active-from` / `--active-until`, optional, recurring
jobs only)** — the schedule fires only inside `[from, until)`; fires outside
it are skipped silently (no run recorded). "Run now" ignores the window.
- Values: `YYYY-MM-DD`, ISO-8601 (`2026-10-08T09:00`) or unix ms. A time
  without an offset is read in the **job's timezone** (on `update`: the new
  `--timezone` if you pass one, else the job's stored one; host time if
  the job has none).
- A bare date means **that day 00:00** for `--active-from`, and **the next
  day 00:00** for `--active-until` — the date itself is included
  (`--active-until 2026-10-31` still fires on the 31st).
- `--active-from` may be in the past (= active now); `--active-until` must
  be in the future and after `--active-from`. `""` clears either bound.
- Past `--active-until` the job stays enabled but stops firing; the admin
  shows it as "ended". Extending `--active-until` brings it back.
- Rejected together with `--run-at` (one-shot jobs have no window).
- There is **no "skip a middle stretch, keep firing before it"**: one
  window per job. If the user asks for that (e.g. "keep sending this week,
  skip next week, then resume"), say so plainly and offer a workaround —
  usually: leave it running now and push `--active-from` past the gap just
  before the gap starts (a one-shot cron can remind you), or create a
  second job for the earlier stretch with an `--active-until`.

### 3. Channels (only when delivery is wanted)

Run `channels` first to see what's available:

```bash
shell_exec: python3 <skill-dir>/manage-cron.py channels
```

Output is a JSON array `[{channelType, accountId, label, ready}, ...]`.

#### Pinning the chatId — REQUIRED for telegram / slack / feishu / wecom

The cron dispatcher used to fall back to "whoever last messaged the bot"
when no chatId was given, but in practice that always pushed to a stranger.
**As of the current build, telegram / slack / feishu / wecom cron pushes require
an explicit chatId.** WeChat is the exception — it has a QR-bound owner
that's a stable single recipient.

The current chat context is injected as `{{channel.type}}`,
`{{channel.account_id}}`, `{{channel.chat_id}}` — when invoked from a
chat, you have these for free; just substitute them into `--targets`.

Format per channel:

| Channel  | Target syntax                                   | chatId shape                            |
|----------|-------------------------------------------------|-----------------------------------------|
| wechat   | `wechat:<accountId>` (chatId optional)          | `o-…` open id (if explicit)             |
| telegram | `telegram:<accountId>:<chatId>`                 | numeric (Telegram private-chat id)      |
| slack    | `slack:<accountId>:<chatId>`                    | `D…` (DM), `C…` (channel top), `C…:<thread_ts>` (thread) |
| feishu   | `feishu:<accountId>:<chatId>`                   | `oc_…` chat_id                          |
| wecom    | `wecom:<accountId>:<chatId>`                    | `<userid>` (bot DM) or `<chatid>` (group) |

Comma-separated for multiple targets:

```
--targets telegram:halo_agent_bot:{{channel.chat_id}},slack:T01234:{{channel.chat_id}}
```

**Pinning to the current chat (the common case).** When the user inside
telegram/slack/feishu/wecom/wechat asks "remind me at X" / "send me a daily
digest", construct the target with `{{channel.chat_id}}`:

```
--targets {{channel.type}}:{{channel.account_id}}:{{channel.chat_id}}
```

**Admin-UI cron jobs.** When invoked from the admin web UI there's no
chat context (`{{channel.*}}` is empty). Either:
  - Tell the user "the cron will run silently — its result shows up in
    the job's session (the run history only records that it was
    delivered) but won't be pushed anywhere. Add a target if you want a
    notification."
  - Or ask for a chatId explicitly and pass it as a target.

### 4. Apply the change

Helper script: `manage-cron.py` in this skill's directory (see *Resource files* below).
Use `<workspace>/.halo/skills/cron/manage-cron.py` if that exists, else
`~/.halo/global/skills/cron/manage-cron.py`.

**Create (from inside a chat — pin the result back to that chat):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py create \
  --label "Daily status digest" \
  --workspace /home/ubuntu/sa-agent \
  --agent default \
  --prompt "Summarize today's commits and open PRs." \
  --schedule "0 9 * * *" \
  --timezone Asia/Shanghai \
  --targets {{channel.type}}:{{channel.account_id}}:{{channel.chat_id}}
```

**Create (silent — not pushed; the result is in the job's session):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py create \
  --label "Nightly index rebuild" \
  --workspace /home/ubuntu/sa-agent \
  --prompt "Rebuild the search index." \
  --schedule "0 3 * * *"
```

**Update (change schedule or any other field):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py update <id> \
  --schedule "0 10 * * 1"
```

**Webhook job (fires on each POST, e.g. a GitHub push):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py create \
  --label "Review pushes" \
  --workspace /home/ubuntu/sa-agent \
  --prompt "Summarize the pushed commits and flag risky changes." \
  --webhook \
  --targets {{channel.type}}:{{channel.account_id}}:{{channel.chat_id}}
```

**Stateless job focused on a sub-folder:**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py create \
  --label "Daily market snapshot" \
  --workspace /home/ubuntu/sa-agent \
  --dir reports/market \
  --stateless \
  --prompt "Fetch today's index closes and write the summary." \
  --schedule "0 16 * * 1-5"
```

**Pause / unpause (no end date in mind):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py disable <id>
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py enable <id>
```

**Skip / pause until a date / resume (active window):** find the job first
(`list`, or `list --chat-id {{channel.chat_id}}` inside a chat), then:
```bash
# "Don't send the English weekly this week" → active from next Monday
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py update <id> --active-from 2026-10-12
# "No A-share report over the National Day holiday" → resume on Oct 8
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py update <id> --active-from 2026-10-08
# "Send it until the end of the month" → Oct 31 still fires
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py update <id> --active-until 2026-10-31
# "Start sending again" → clear the pause
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py update <id> --active-from ""
```
Prefer this over `disable` whenever the pause has a known end — it resumes
on its own.

**Delete:**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py delete <id>
```

**List:**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py list
```

**List jobs that push to the current chat (use this from inside a channel
when the user asks "what crons do I have?" / "remove the one I subscribed to earlier"):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py list --chat-id {{channel.chat_id}}
```

The user inside a chat doesn't know the cron `id` — they think in terms of
"the daily digest I set up here". Use `list --chat-id {{channel.chat_id}}`
to find the matching job(s), confirm with the user which one, then call
`delete <id>` / `disable <id>`.

**One job's run history (paginated, latest first):**
```bash
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py runs <jobId> --limit 20
shell_exec: python3 ~/.halo/global/skills/cron/manage-cron.py runs <jobId> --limit 20 --before <oldestRunIdFromPrev>
```

### 5. Confirm and summarize

After a successful write, summarize what changed in 1-2 sentences and mention the runner
picks it up within ~10s. Example:

> Created cron job `cron-mphsy-abc123`: runs the `default` agent every day at 9am,
> output will be pushed to this chat. The runner picks it up within ~10s.

For an active-window change, say when it resumes / stops — read
`active_from_iso` / `active_until_iso` back with `get <id>` and name the
first fire on or after it from the schedule (`get` has no computed next-run
field; the admin Triggers tab shows it):

> Paused `A-share daily brief` over the holiday: it resumes on Oct 8 —
> next run Oct 8 09:30 (Asia/Shanghai). Nothing is sent before that.

## Patterns that go sideways

- **telegram / slack / feishu / wecom target without a chatId** — every fire errors with
  `… cron target requires an explicit chatId …`. From inside a chat, use the
  `{{channel.chat_id}}` template; from the admin UI, ask the user for the chatId
  (or accept that the cron will run silently with no push target).
- **Picking a wechat target with `ready: false`** — no QR-bound owner means there's
  nowhere to deliver the cron output. Tell the user to scan the QR first.
- **Setting `enabled=0` and calling it "delete"** — pause and delete are different.
  Delete also drops cron_runs history.
- **Trying to use channel `web`** — web is SSE-only and reactive; cron has nowhere to
  push to. The dispatcher will record the run as failed-with-reason rather than swallowing.

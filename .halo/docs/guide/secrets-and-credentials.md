# Secrets and Credentials

How to give a skill or agent an API key / token / password without committing it to a repo or hard-coding it in a skill body.

## The model: schema vs. value

Halo's settings system mirrors VSCode's `contributes.configuration` pattern:

| Side | What lives there | Where |
|---|---|---|
| **Schema** (declaration) | "This provider/skill needs a key called X, here's its description, and here's whether it's a secret" | Inside the package: `models/<provider-id>.yaml` `secrets:` section · `skills/<skill-id>/config.yaml` `params:` / `secrets:` sections |
| **Value** | The user's actual key | `~/.halo/secrets/settings.yaml` (global) or `<workspace>/.halo/settings.yaml` (workspace overlay) |

Removing or disabling a package only takes its **schema** out of the registry; values stay in `settings.yaml` and re-attach automatically if the same id comes back. The Settings page surfaces leftover values in an "Unclaimed" list so the user can prune them on their own schedule.

## Two kinds of declared fields

| Kind | Reachable from agent? | Storage path | Render |
|---|---|---|---|
| **`secrets`** | Never. Server-side only — model providers, OAuth app credentials, signing keys. | `<id>.secrets.<key>` | UI masks the value; the placeholder renderer rejects `{{<id>.secrets.…}}` so nothing leaks into prompts. |
| **`params`** | Yes, via `{{<id>.params.<key>}}`. Use this for keys a skill needs to inject into its own `shell_exec` (e.g. Tavily search). | `<id>.params.<key>` | Substituted at `shell_exec` time inside the skill's command. |

The boundary is enforced by:
- [packages/server/src/prompts/md-vars.ts](../../../packages/server/src/prompts/md-vars.ts) — `renderMdBody` only replaces `{{<id>.params.<key>}}`; anything else stays literal.
- [packages/server/src/tools/workspace-tools.ts](../../../packages/server/src/tools/workspace-tools.ts) — `substituteSecrets` does the same on every `shell_exec` call.

A malicious agent that tries `curl -H "Bearer {{aws-bedrock-claude-invoke.secrets.secret_access_key}}"` gets the literal placeholder, not the value.

## Worked example: a skill that needs an API key

Goal: a skill called `caption-image` that calls `api.example.com` with an API key.

### Step 1 — declare in the skill's `config.yaml`

Beside `SKILL.md`:

```yaml
# skills/caption-image/config.yaml
params:
  - key: api_key
    description: API key for api.example.com
    description_zh: api.example.com 的 API Key
    default: <<EXAMPLE_KEY>>      # placeholder shown in UI when value is unset
    secret: true                  # UI masks the input + API response
  - key: base_url
    description: Endpoint base URL
    default: https://api.example.com
```

The schema is what the package ships. The Settings page reads it and renders inputs.

### Step 2 — set the value

Two options:

- **From the Settings page** — open the `caption-image` section, type the key, save. The value is written to `~/.halo/secrets/settings.yaml` at `caption-image.params.api_key`.
- **Via env var** — leave the value as `<<EXAMPLE_KEY>>` (the default) and `export EXAMPLE_KEY=...` on the host. Both work; env vars are friendlier for ops automation, settings are friendlier for one-off keys.

In either case the rendered value travels through the normal `<<ENV_NAME>>` → `process.env.ENV_NAME` resolution.

### Step 3 — reference from `SKILL.md`

Inside the skill's body you can write the **short form** — Halo auto-qualifies it with the skill id when `activate_skill` fires:

```markdown
---
name: Caption Image
description: Generate a caption for an image using the Example API
---

# Caption Image

Call the endpoint `{{params.base_url}}/caption`:

- Method: POST
- Header: `Authorization: Bearer {{params.api_key}}`
```

Both activation paths qualify the short forms. A slash command renders ordinary values such as `base_url` into the body but keeps the secret-marked `api_key` as `{{caption-image.params.api_key}}`. Model-initiated `activate_skill` keeps all params as placeholders, including `base_url`. `workspace-tools` substitutes preserved params only when an eligible `shell_exec` runs the curl.

You can also write the long form `{{caption-image.params.api_key}}` directly if you prefer it explicit (e.g. when one skill references another's params).

## Workspace overlay

`<workspace>/.halo/settings.yaml` deep-merges on top of the global file, key by key. So a project-specific Tavily key would live at:

```yaml
# /home/me/myproject/.halo/settings.yaml
tavily-search:
  params:
    api_key: tvly-project-specific-…
```

…and overrides whatever sits at `tavily-search.params.api_key` in `~/.halo/secrets/settings.yaml`. The Settings UI shows source badges (`workspace` / `inherited from global` / `unset`) and an explicit Reset button to drop a workspace override.

## Precedence

```
env vars (process.env.X) > workspace settings.yaml > global settings.yaml > schema default
```

`<<ENV_NAME>>` substitution happens at AGENT.md render time for the agent's own params, and at `shell_exec` time inside values from a `{{<id>.params.<key>}}` lookup. Slash commands render ordinary params (e.g. language/style/file limits) into the body, even for readonly/text-only skills, but preserve schema/value `secret: true` params and values containing `<<ENV>>`. Mark literal credentials as secret for slash use; unmarked strings remain ordinary text there. Model-initiated `activate_skill` preserves **all** params, including ordinary values and unmarked credentials, for shell-time substitution. Arguments and resolved values are data, never rescanned as template source.

**Resolution boundary**: `<<ENV>>` is only honored inside settings-resolved values. Cmd text the agent writes directly is not scanned — `shell_exec "echo <<HOME>>"` keeps the literal. This is **not an authorship boundary**: workspace settings and agent/skill files are writable by workspace sessions. Do not treat the namespace list or output masking as an admin-only credential grant. Masking hides accidental plaintext output, not a credential deliberately transformed or used by a shell. A skill above the session's `requiresAccess` level is excluded from shell param substitution as well as activation; readonly shells get no param substitution.

## Missing env var

Halo's own credentials are never expanded through settings references, from either global or workspace settings: `HALO_PASSWORD`, `HALO_JWT_SECRET`, `HALO_AGENTCORE_FRONT_TOKEN`, `HALO_NODE_TOKEN`, `HALO_NOTIFY_TOKEN`, and `HALO_EXT_BACKENDS`. They behave like unset variables even when present and emit a `[SettingsFile]` warning naming only the variable. This applies to AGENT.md, shell params, and server-side settings consumers; direct authentication and per-session credential injection are unchanged. Generic skill/provider env references still work, so the broader workspace-authorship gap described above remains.

An unset or reserved variable is never replaced with an empty string. The `<<NAME>>` literal is kept, and Halo reports it where it can:

- **Model provider credentials** (`<provider>.secrets.api_key`, `access_key_id` / `secret_access_key`): the request is never sent. Each turn ends at once with one error in the chat (and on channels), with no retries. The error names the provider, the field and the variable, e.g. `minimax api_key uses <<MINIMAX_API_KEY>>, but MINIMAX_API_KEY is not set in the Halo server's environment. …`, and says how to fix it. You can still open the session, list it and read its history. Only calling the model fails.
- **Settings page**: a field whose value names an unset or reserved variable shows an amber warning under the input naming the variable. The check runs against the server process's environment, not your shell's.
- **AGENT.md placeholders** (own namespace): an unset env reference stays `<<EXAMPLE_KEY>>` in the rendered body and logs `[MdVars] Env var "EXAMPLE_KEY" not set — keeping <<EXAMPLE_KEY>> literal`.
- **Skill placeholders**: activation keeps `{{caption-image.params.api_key}}` literal regardless of whether the env variable exists. At shell substitution time an unset env reference stays `<<EXAMPLE_KEY>>`; a request made with it generally fails remotely, often with only a generic 401.

## Where the server reads environment variables

`<<NAME>>` resolves against the **Halo server process's** environment, not your login shell's. An `export` in `~/.bashrc` / `~/.zshrc` only reaches a server started from a shell that read it:

| How the server runs | Where its environment comes from | After adding a variable |
|---|---|---|
| Foreground `halo server start` | The terminal you started it in | Restart it from a terminal that has the variable |
| `halo server start -d` on Linux (systemd user unit) | `~/.halo/secrets/server.env`, a snapshot of your shell's environment written by `start -d` / `halo server restart`. Run inside the server (an agent's shell, the admin terminal), `restart` keeps the existing snapshot | Open a new terminal (so it has the variable) and run `halo server restart`. Or edit `server.env` and restart |
| System unit (`/etc/systemd/system/*.service`) | Only the unit's `Environment=` / `EnvironmentFile=` lines; `~/.bashrc` is never read | Add the variable there, `sudo systemctl daemon-reload`, then restart the unit |
| Desktop app (macOS) opened from the Dock / Finder | launchd's environment; `~/.zshrc` is never read | Enter the key in Settings, or start the app binary from a terminal that has the variable (`/Applications/Halo.app/Contents/MacOS/Halo`) |

If in doubt, put the key itself in Settings: it works the same under every launcher.

## Placeholder rules

In an MD body, `{{xxx}}` is resolved as:

1. **No dots** → built-in (`args`, `workspace_root`, `working_dir`, `now`, `user_name`, `ai_name`, `agent_name`)
2. **Matches `<id>.params.<key>`** → AGENT.md resolves only its own namespace; slash SKILL.md renders ordinary own-skill params but preserves secret-marked/env-backed placeholders. `activate_skill` keeps all params as placeholders for shell substitution
3. **Anything else** → kept literal + warning logged

| In MD body | Result |
|---|---|
| `{{caption-image.params.api_key}}` | Literal in SKILL.md; resolved only in the `caption-image` agent's AGENT.md |
| `{{params.api_key}}` inside a SKILL.md | Auto-rewritten to `{{<this-skill-id>.params.api_key}}` at tool or slash activation |
| `{{aws-bedrock-claude-invoke.secrets.access_key_id}}` | Kept as literal — the renderer hard-rejects `secrets.*` paths |
| `{{general.compact.keep_messages}}` | Same — kept literal |
| `{{args}}`, `{{workspace_root}}`, etc. | Built-ins, replaced |

This whitelist rejects direct server-side `secrets.*` lookups; it does not establish who authored a settings value or granted a namespace.

## What NOT to do

| Anti-pattern | Why it's bad | Right fix |
|---|---|---|
| Paste the key directly into `SKILL.md` | The SKILL is usually git-tracked or shared; the key leaks | Use `{{params.api_key}}` |
| Paste the key into `settings.yaml` and commit it | The file holds real secrets | Set the value to `<<KEY>>` + `export KEY=...` |
| Store the key in `AGENT.md` | Same reason | Use a `params:` declaration on the agent or a skill it depends on |
| Put a model-provider key under a skill's `params:` | Any agent could borrow it via `shell_exec` | Declare it as `secrets:` in the model provider yaml |
| Reference `{{<id>.secrets.x}}` from a skill body | Hard-rejected — kept as literal | If a skill genuinely needs server-side credentials, that's a sign it should be a server tool, not a `shell_exec` skill |

## Rotating a credential

1. Generate the new value
2. Either edit it in the Settings page (writes `settings.yaml` immediately), or update the env var and restart the server
3. Secret-marked/env-backed skill params keep placeholders: the next `shell_exec` reads the current settings value, without reactivation. Ordinary slash params refresh on the next slash activation; `activate_skill` keeps even ordinary params as placeholders for the next shell lookup. A running AGENT.md prompt keeps its rendered own-namespace params until the agent is rebuilt.

No code change. No yaml schema change.

## Env var naming conventions

Free-form, but consistency helps. Common patterns in Halo:

| Env var | Purpose |
|---|---|
| `HALO_PASSWORD` | Server login password |
| `HALO_MAX_CONTEXT_TOKENS` | Server default context window (272000) |
| `AWS_REGION` / `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | AWS / Bedrock |

For your own skills, `UPPER_SNAKE` prefixed by the product is idiomatic (`NANO_BANANA_KEY`, `EXAMPLE_API_TOKEN`). The placeholder is case-sensitive — `<<example_key>>` won't match `EXAMPLE_KEY`.

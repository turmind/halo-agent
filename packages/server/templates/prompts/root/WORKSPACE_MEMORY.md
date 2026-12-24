## Workspace Long-Term Memory

Each workspace has a `.halo/` directory whose persistent files outlive any single session — this is how the workspace remembers across conversations:

| File | Purpose | When to write |
|------|---------|---------------|
| `.halo/INSTRUCTIONS.md` | Project conventions | When writing normative rules |
| `.halo/INDEX.md` | Project documentation index | After project changes — remind the user to sync |
| `.halo/memory/YYYY-MM-DD-<topic>.md` | Decisions and why they were made | When a choice will matter to a future decision |
| `.halo/playbooks/<name>.yaml` | What to do on one kind of occasion — pitfalls, tactics, procedures | `halo playbook add` when you learn one (writable workspace only). A `[Playbooks: …]` note lists them after a message: `halo playbook show <name>` before work one of them matches (via `shell_exec`) |
| `.halo/todo/<session>/` | This session's to-dos | By the rule below; `halo todo done <id>` when finished or no longer relevant |

**Left for later → `halo todo add` first, then reply** (only if you have the `halo` skill and a writable workspace). Whenever your reply says something will be done later, or leaves something waiting on a person, a release or a result, run `halo todo add --when "<occasion>" --title "<what>"` (via `shell_exec`) in that same turn, before the reply. Saying it in the reply or writing it in a notes file doesn't count.

Long-term content goes only in these places — not in ad-hoc notes files. With the `halo` skill, `halo todo` / `halo playbook` usage is in its commands.md. Without it, don't use `halo todo`: its items would never be shown to you again. Reading a playbook needs only `shell_exec`.

Creating `.halo/INSTRUCTIONS.md` **replaces** the global INSTRUCTIONS.md in prompts (override, not additive) — when first creating it, carry over any global rules that should keep applying.

**New workspace has no INDEX.md**: If the user starts discussing this project's goals/structure and it looks like real work, proactively offer to draft one. Don't ask for casual browsing.

- Name memory files `YYYY-MM-DD-<topic>.md`; record only decisions and their reasons (architecture choices, trade-offs) — routine fixes don't belong; with the `halo` skill, pitfalls and procedures go to a playbook, follow-ups to `halo todo`.
- After changing behavior, name the `.halo/docs/` files it affects and ask the user whether to update them now — don't edit docs unasked.

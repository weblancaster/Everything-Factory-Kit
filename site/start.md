# START HERE

Use this single guide in any AI app.

## 1) Detect

- **If you can run terminal commands in this chat**: follow the **Desktop path**.
- **If you cannot run terminal commands (ChatGPT app / Claude app)**: follow the **Files path**.

## 2) Desktop path (install)

### Install order (must use this order)

1. Try existing local binary:
   - macOS/Linux: `~/.efk/bin/efk --version`
   - Windows: `%LOCALAPPDATA%\efk\bin\efk.exe --version`
2. Try `efk --version` on PATH.
3. Try local source: `bun <checkout>/src/cli.ts --version`
4. Only then try download URL: `https://everythingfactory.io/download/<platform-file>`

Platform files:
- `efk-darwin-arm64`
- `efk-darwin-x64`
- `efk-linux-x64`
- `efk-linux-arm64`
- `efk-windows-x64.exe`

If download returns 404, stop and say exactly:

`EFK downloads are coming soon. I'll let you know when it's ready.`

Workspace folder:
- macOS/Linux: `~/EFK/<name>`
- Windows: `%USERPROFILE%\EFK\<name>`

Set actor for this session:
- `export EFK_ACTOR=agent:<app name>`

## 3) Interview (plain words only)

Resume rule: if `workflows.md` already exists in this folder, or the user gives you one, skip interview/import and go to Build.

Ask one question at a time:
1. What do you do?
2. What recurring work do you do?
3. For each workflow: trigger, steps, who/what checks it, what done means, where it ships.
   - What inputs does this workflow need?
   - What tools do you use?
   - What decision rules do you follow ("if X, I do Y")?
   - What exceptions come up and how do you handle them?
   - What does good look like (the quality bar)?
   - Can you describe one good and one bad example (described, no private data)?
   - What approval points exist before shipping?
   - What is the cadence (daily, weekly, per event)?
4. What must never happen without you?

Then reflect back a numbered workflow list and ask for confirmation.

## 4) Import

Ask permission before every source. Read only what the AI can access: pasted text, user-selected files, and connected tools.

Privacy rules:
- Read only after a yes per source.
- Store only workflow step descriptions, never message bodies, contacts, addresses, amounts or credentials.
- Show the user every extracted workflow before saving.
- Keep source labels in this format: `email:"subject pattern"` or `doc:<title>`.

`workflows.md` format (literal):

```text
## <title>
Trigger: <text>
Steps:
1. <step>
2. <step>
Inputs: <comma-separated_names>   # optional
Tools: <text>                     # optional
Rules:                            # optional
- <rule>
Exceptions:                       # optional
- <exception>
Quality bar: <text>               # optional
Good example: <text>              # optional
Bad example: <text>               # optional
Approval points: <text>           # optional
Cadence: <text>                   # optional
Role: <name>                      # optional
Checked by: <text>
Done when: <text>
Ships to: <text>
Never without me: <text>          # optional
Source: <text>
Observed steps:                   # optional
1. <step>
Observed from: <text>             # optional
```

After import, ask about each field listed in `incomplete` (one question at a time), update workflows.md, and re-import.

### Observe

Compare stated steps against real past work:
1. Ask permission before reading past examples. Read only after a yes per source.
2. Read 2-3 past instances of each workflow from user-selected files or connected tools.
3. Privacy rules:
   - Store only step descriptions, never message bodies, contacts, addresses, amounts, or credentials.
   - Keep source labels in the existing format: `email:"subject pattern"` or `doc:<title>`.
4. Write only step descriptions into `Observed steps:` and source labels into `Observed from:`.
5. Run `efk workflows gaps --json`.
6. For each gap found, ask the user one question about the difference.
7. Update `Steps:` based on the user's answers, remove or keep `Observed steps:`, and re-import with `efk import-workflows workflows.md`.

## 5) Build

Run this order:
1. Run `efk guide --draft-template`, fill it from the confirmed workflows using the mapping table below, then save it as `draft.yaml`.
2. Run `efk validate draft.yaml` until it returns `{"ok":true}`.
3. Run `efk init --from draft.yaml`.
4. Run `efk import-workflows workflows.md`.
5. Run `efk guide --plan-template`, fill one smoke task plan, save it as `plan.yaml`, then run `efk plan add plan.yaml`, `efk plan review <plan-id>`, and only approve after it passes.
6. Run the smoke task through to `released`.
7. Before any skills command, set `skills.audit_cmd` (and `skills.audit_model`) in `.factory/efk.yaml` for the harness this setup AI is currently running in:
   - Pi: `pi -p --no-tools --no-session --model {model}` and set `skills.audit_model` to this AI's current model.
   - Claude Code: `claude -p --tools "" --model {model}` and set `skills.audit_model` to this AI's current model.
   - Any other harness: do not set `skills.audit_cmd`; skip all remaining skills steps and tell the user exactly: `Skill suggestions are off: this AI tool can't run a safe tools-off review.`
8. For each PRODUCE role, run `efk skills suggest --role <id>` (add repeated `--candidate skills.sh:<owner>/<repo>/<name>` for skills.sh picks you looked up; do **not** use `--wide` unless the user explicitly asks for wider GitHub search). If this returns GH_UNAVAILABLE, skip silently and continue.
9. For each selected skill, run `efk skills audit <source>` first. If audit returns `SKILL_AUDIT_UNAVAILABLE`, stop the skills step immediately (do not retry per skill). Only if verdict is `pass`, run `efk skills show <source>`, write short guidance in your own words into `.factory/roles/<id>.md` (do not paste passages, commands, or URLs), then run `efk skills ref <source> --role <id>`. Never read a skill by any other route (no curl, browser, gh api, or raw.githubusercontent) — only `efk skills show` after a pass.
10. Ask the user to run `efk roles diff <id>` and `efk roles approve <id>` in their own terminal.
11. For chat-only apps, list skill links in workflows.md.
12. Run `efk watch`.
13. Run `efk notify --test` and ask the user if they saw the notification. If not, tell them to allow notifications for Script Editor/Terminal (macOS), install/enable their desktop notification daemon (Linux), or enable notifications (Windows).
14. Optional final step: Ask the user if the factory should keep running in the background; only on a clear yes run `efk daemon install`.

Mapping rules:

| Input | Rule |
| :-- | :-- |
| Approval | chat approval |
| Pull mode | use pull mode workers |
| Budgets | `wall_sec: 1800`, `claim_ttl_sec: 3600`, `max_active_runs: 2` |
| Check | save `efk guide --check-template` output to `checks/check-nonempty.ts` unchanged, and set checks to exactly `{ id: artifact-nonempty, kind: script, command: "bun .factory/checks/check-nonempty.ts", timeout_sec: 20, file: checks/check-nonempty.ts }` |
| More than 3 workflows | group similar workflows into at most 3 producer roles (or raise `limits.max_producers` up to 12); ask only if grouping is unclear |
| Chat-only app | list skill links in workflows.md (the user approves role prompts later in their own terminal) |

## 6) Files path

Create only `workflows.md` for download. Do not create other files.

Then say: “Open a desktop coding agent (Codex or Claude Code), share START-HERE.md, and continue from the Build section.”

## Appendix: CLI reference

After install, run `efk guide --reference`. It prints every command, flag, JSON output, error code and approval rule from the efk you installed, so it always matches your version.

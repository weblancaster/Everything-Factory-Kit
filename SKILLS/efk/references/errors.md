# EFK errors an operator hits most

Errors are JSON on stderr: `{"error_code","message","remediation"}`.

| Code | What to do |
|---|---|
| `NOT_INITIALIZED` | Nothing to remove: no factory dir here. Pass --dir if it lives elsewhere. |
| `INTENT_REQUIRED` | Run `efk interview start` with the human and finish it with `efk interview done`, run `efk discover` and get the human's accept or decline on each recommendation, then `efk init`. |
| `INTENT_UNRECORDED` | Run the interview with the human (`efk interview start` … `efk interview done`), then `efk discover` and `efk init`. Never hand-write intent.yaml. After `efk reset`, run the interview again. |
| `DISCOVER_REQUIRED` | Run `efk discover` (it reads .factory/intent.yaml) and ask the human to accept or decline each recommendation, then rerun `efk init --from-intent .factory/intent.yaml`. |
| `KIT_UNDECIDED` | The human has not decided these yet. Ask them about each one, one at a time (`efk discover` shows its ask): on a yes run its install command, on a no `efk kit decline <id>`. Never decide for them; then rerun `efk init`. |
| `MODE_REQUIRED` | Ask the human which mode: code (a git repo; each change ships as a pull request) or folder (plain files, no git; they approve each output). Then rerun `efk init --mode code` or `efk init --mode folder`. Never choose for them. |
| `OUTPUT_CHANGED` | The output's run folder changed after its gates checked it. At approval: undo the edit and approve again, or `efk reject output:<task>` to have it redone. During verify: make the gates only read the output. |
| `NOT_A_GIT_REPO` | --mode code needs a git repo: run `efk init --mode code` inside a git checkout, or `efk init --mode folder` to keep plain files without git. |
| `FACTORY_EXISTS` | This repo already has a factory; edit .factory/efk.yaml and run `efk apply` (or remove .factory/ to start over). |
| `CONFIG_NOT_APPLIED` | Run `efk apply` to review and apply .factory/efk.yaml first. |
| `APPROVAL_STALE` | The item changed since it was shown. Re-run `efk pending`, show the human the new item, and ask again. |
| `TEARDOWN_DIRTY` | Push, merge or copy it, or rerun the preview with --force to discard it. |
| `TEARDOWN_STALE` | Run `efk reset` / `efk uninstall` again for a fresh preview and code. |
| `DAEMON_RUNNING` | One daemon per factory: stop the other (`efk daemon uninstall` or kill it) or run `efk daemon status`. |
| `WORKER_FORBIDDEN` | Ask the supervisor or a human to run this verb. |
| `HARNESS_UNKNOWN` | Set roles.<id>.harness to one of: antigravity, claude-code, codex, hermes, pi. |
| `SKILL_AUDIT_FAILED` | Fix or drop the flagged files; this code covers blockers only, which --accept-warnings cannot override. |
| `SKILL_AUDIT_WARNINGS` | Review the listed warnings and scripts (sha256 shown), then rerun with --accept-warnings to install. |
| `SKILL_INSTALL_FAILED` | Check the named directory is writable and not a skill you own, then rerun efk skills install --harness <id>. |
| `WAIT_TIMEOUT` | The task is still moving and stdout holds its status now. Run `efk wait` again (a longer --timeout, at most 24h), or check `efk daemon status` when nothing moves. |
| `WAIT_UNREACHABLE` | The task is released or cancelled and stdout holds its status; neither ever changes, so stop waiting on it. `efk task show <task>` says why (last_error). |
| `WAIT_NEEDS_HUMAN` | The task waits for a human and stdout holds its status and the waiting item. Show the human `efk pending` and `efk task show <task>`: they approve the listed item, or `efk unblock <task>` a blocked or blocked_human task (`efk requeue <task>` also retries a blocked one). Then run `efk wait` again. |

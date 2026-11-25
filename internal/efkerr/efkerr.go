// Package efkerr is EFK's error contract: one JSON object on stderr and a stable exit code.
package efkerr

import (
	"encoding/json"
	"errors"
	"io"
)

type Error struct {
	Code        string `json:"error_code"`
	Message     string `json:"message"`
	Remediation string `json:"remediation"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func New(code, msg string) *Error {
	return &Error{Code: code, Message: msg, Remediation: remediations[code]}
}

var exitCodes = map[string]int{"BOARD_LOCKED": 75, "UNKNOWN_VERB": 2, "USAGE": 2}

var remediations = map[string]string{
	"BOARD_LOCKED":                   "Wait and retry; the lock is released automatically when the holder exits.",
	"UNKNOWN_VERB":                   "Run `efk --help` for the list of verbs.",
	"USAGE":                          "Run `efk <verb> --help`.",
	"EVENT_LOG_CORRUPT":              "Restore .factory/events.jsonl from backup; mutations are refused until it verifies.",
	"EVENT_LOG_TAMPERED":             "The hash chain is broken. Run `efk verify-log` to find the first bad seq; restore from backup.",
	"FORMAT_NEWER":                   "This factory was written by a newer efk. Install a newer efk (`efk install-self`); nothing was changed.",
	"UPGRADE_BLOCKED":                "Run `efk upgrade check` to see which factory refuses this binary; install a newer efk for FORMAT_NEWER, or fix the unreadable config/log. Nothing was installed.",
	"STATE_VERSION_CONFLICT":         "Re-read the board and retry.",
	"POLICY_DENIED":                  "The effect broke a policy limit. Read the reasons; change the proposal, not the policy.",
	"EFFECT_UNKNOWN":                 "Use an effect kind registered by an enabled pack (`efk effects`).",
	"EFFECT_INVALID":                 "Fix the effect params to match the kind's schema.",
	"APPROVAL_REQUIRED":              "Run `efk pending` and approve the item.",
	"SELF_APPROVE_DISABLED":          "Ask a human to approve it (`efk pending`, then `efk approve effect:<id> --confirm <token>`), have a human enable self-approval for this kind with `efk apply`, or turn on auto-approve for this task with `efk task auto-approve <task> on`.",
	"JUSTIFICATION_TOO_SHORT":        "Write a longer --justify: what the effect does, why it is needed now, and why it is safe.",
	"JUSTIFICATION_REUSED":           "Write a justification specific to this effect; reusing one across effects in a run is refused.",
	"WORKER_ENV_MISSING":             "Add PATH and HOME to roles.<role>.env_allow (harness CLIs need them to start and find their login), then efk apply.",
	"HARNESS_FLAG_UNVERIFIED":        "Unset that roles.<role> setting; the harness flag for it has not been verified against the real CLI.",
	"APPROVAL_FROM_WORKER":           "Run approval from a human terminal or chat, not from a worker run.",
	"EFFECT_IN_FLIGHT":               "Another process is executing this effect; wait, or restart the daemon so Recover reconciles it.",
	"SECRET_NOT_FOUND":               "Store it with `security add-generic-password -s efk -a <name> -w` (macOS) or `secret-tool store --label efk service efk name <name>` (Linux), or set it in the daemon's env.",
	"CONFIG_NOT_FOUND":               "Create .factory/efk.yaml (see docs/reference-config.md) or pass --config <path>.",
	"CONFIG_INVALID":                 "Fix every listed file:line problem in the config, then run `efk config check`.",
	"CONFIG_CHECKER_NOT_INDEPENDENT": "Give the checker role a model from a different family than the role it checks, then `efk apply`.",
	"CONFIG_MODEL_IN_COMMAND":        "Remove the model from roles.<id>.command and set roles.<id>.model instead.",
	"EFFECT_SECRET_IN_WORKER_ENV":    "Remove the effect secret from roles.<id>.env_allow; only the kernel executor reads it.",
	"CONFIG_CHECK_FALLBACK_INVALID":  "Map each check in sdlc.check_fallbacks to a different check that is not itself a key, then `efk apply`.",
	"CONFIG_OVERRIDE_FORBIDDEN":      "Only operational keys can be overridden; change safety keys in efk.yaml and run `efk apply`.",
	"CONFIG_BASELINE_TAMPERED":       "The applied config blob no longer matches its hash. Restore .factory/blobs from backup, or re-run `efk apply` as a human.",
	"APPROVAL_QUOTE_REQUIRED":        "Not at a terminal: pass --quote \"<the human's exact words>\" along with --confirm <token>.",
	"APPROVAL_CONFIRM_REQUIRED":      "Run `efk pending`, show the human the item, and pass its --confirm <token>.",
	"APPROVAL_STALE":                 "The item changed since it was shown. Re-run `efk pending`, show the human the new item, and ask again.",
	"KILLSWITCH_NOT_ENGAGED":         "Nothing to release; `efk killswitch on` engages it.",
	"RUN_NOT_FOUND":                  "Check the run id; only runs claimed with a config record (M4+) can be shown.",
	"SANDBOX_UNAVAILABLE":            "Install bubblewrap (for example `sudo apt install bubblewrap` on Ubuntu/Debian) and check that `bwrap --bind / / --dev /dev --proc /proc -- true` runs as this user, or set sandbox.mask_credentials: false and run efk apply.",
	"HARNESS_UNKNOWN":                "Set roles.<id>.harness to one of: antigravity, claude-code, codex, hermes, pi.",
	"HARNESS_MODEL_UNKNOWN":          "Pick a model this harness can run (e.g. claude-* for claude-code, gpt-*/o* for codex, provider/model for pi and hermes).",
	"HARNESS_MCP_UNSUPPORTED":        "This harness has no per-run MCP flag; use claude-code, codex or pi for roles that need MCP servers.",
	"ROLE_NOT_FOUND":                 "Use a role id from roles: in .factory/efk.yaml (`efk config show --effective`).",
	"WORKER_TOKEN_REQUIRED":          "Run efk submit from inside the worker run (EFK_WORKER_TOKEN is set by efk next).",
	"STATUS_CHANGED":                 "Re-read the board (`efk board`), check the task's new status, and retry only if the action is still right.",
	"TASK_NOT_CLAIMED":               "The run's claim is gone (expired, requeued or already submitted); stop and let efk next start a fresh run.",
	"RESULT_INVALID":                 "Write $EFK_RESULT_PATH ($EFK_RUN_DIR/result.json) as {\"summary\": ...} plus only the optional fields the capsule names (artifacts, branch, title, effects), no unknown fields; the task was requeued.",
	"NO_RESULT":                      "The worker exited without writing $EFK_RESULT_PATH. EFK retries it once automatically; after a second NO_RESULT the task is blocked: check `efk task log <task>`, fix the cause (e.g. harness credentials), then `efk unblock <task>`.",
	"VERIFY_FROM_WORKER":             "Run efk verify from the supervisor or a human terminal, not from a worker run.",
	"WORKER_FORBIDDEN":               "Ask the supervisor or a human to run this verb.",
	"AUTO_APPROVE_HUMAN_ONLY":        "Only a human can set a task's auto-approve flag; ask the human to run it from a terminal.",
	"TASK_CLOSED":                    "The task is released or cancelled and can no longer change; queue a new task instead.",
	"TASK_NOT_FOUND":                 "Use a task id from `efk board`.",
	"ILLEGAL_TRANSITION":             "Check the task's status with `efk board`; the verb does not apply from that status.",
	"BASELINE_RED":                   "The gates fail on the base branch already. Fix main first, then `efk unblock <task>`; or have a human set gates.baseline_red: allow via efk apply.",
	"RECONCILE_MISMATCH":             "The PR was merged at another head or closed; inspect it on GitHub, then requeue or cancel the task.",
	"BASE_NOT_ALLOWED":               "Retarget the PR to an allowed base, or add the branch to sdlc.base_branches via efk apply.",
	"CHECKS_NOT_GREEN":               "Wait for the PR's CI checks to pass (gh pr checks), then run efk release again.",
	"DEPENDENCY_PENDING":             "The task waits for its depends_on tasks to be released (merged); the daemon claims it on a later tick once they are.",
	"DEPENDENCY_CANCELLED":           "A task this one depends on was cancelled. efk cancel this task and re-plan it under a new id without that dependency.",
	"DEPENDENCY_BASE_MISMATCH":       "The dependencies merged into different base branches, so there is no one base to build on. efk cancel this task and re-plan it depending on tasks that share a base.",
	"DEPENDENCY_BASE_UNKNOWN":        "A dependency was released before EFK recorded its base and several sdlc.base_branches are applied, so EFK will not guess. efk cancel this task and re-plan it without that dependency.",
	"FETCH_FAILED":                   "git fetch of the dependency's base from origin failed; the daemon retries on the next tick. Check the origin remote and network.",
	"CHECKS_PENDING":                 "The PR's CI checks are still running; wait for them to finish, then the daemon or efk release retries on its own.",
	"BASE_CONFLICT_UNRESOLVED":       "Merge origin/<base> into the task branch and resolve the conflicts (never rebase or force-push), commit, then resubmit.",
	"PR_CONFLICT":                    "Rebase/redo the branch (then efk unblock <task>), or efk cancel <task> and re-add it.",
	"PR_SUPERSEDED":                  "the change is already on base; efk cancel <task> and close the PR",
	"PR_CLOSED":                      "Reopen the PR and efk unblock <task>, or efk cancel <task>.",
	"PR_MERGED_OUTSIDE":              "The PR was merged outside EFK; efk cancel <task> (re-add it if more work is needed).",
	"PR_AMBIGUOUS":                   "More than one open PR has this task's branch as head; close the duplicates on GitHub, then run efk release again.",
	"PR_HEAD_NOT_EFK":                "EFK only pushes and opens PRs for efk/ branches; have the worker commit on its efk/<task> branch and efk requeue <task>.",
	"REPO_NOT_ALLOWED":               "Add the repo (owner/name) to sdlc.repos in .factory/efk.yaml and have a human run efk apply.",
	"GATES_EMPTY":                    "Add gates.commands (at least one that is green on the base) via efk apply; verify never passes with nothing run.",
	"GATE_FAILED":                    "Read the gate output with `efk task log <task>` (gate_log), fix the change, and resubmit (efk requeue).",
	"RECEIPT_WRITE_FAILED":           "Free disk space or fix permissions on .factory/blobs; the daemon retries verify on its next tick.",
	"DISK_LOW":                       "Free disk space (old runs/ and artifacts/ dirs, build caches) or lower limits.min_free_disk_mb.",
	"WORKER_GONE":                    "The worker process died without submitting; the task was requeued.",
	"FACTORY_EXISTS":                 "This repo already has a factory; edit .factory/efk.yaml and run `efk apply` (or remove .factory/ to start over).",
	"CONFIG_CONFLICT":                "efk.yaml changed since you loaded it. Reload (`efk config schema --json` for the new file_sha256), re-make the edit and retry; nothing was written.",
	"CONFIG_UNKNOWN_KEY":             "Use a key listed by `efk config docs` (docs/reference-config.md).",
	"CONFIG_KEY_READ_ONLY":           "This key (a map, or gates/effects/policies/release) is not set by `efk config set`; edit .factory/efk.yaml by hand or use `--yaml -`, then `efk apply`.",
	"CONFIG_UNSUPPORTED_YAML":        "The target uses flow style, an anchor/alias or a multi-line value; edit the file by hand or save the whole file with `efk config set --yaml -`. Nothing was written.",
	"CONFIG_APPLY_PENDING":           "Safety changes already wait for approval. Approve them (`efk apply`, then `efk apply --confirm <token>`) or revert them (git checkout .factory/efk.yaml) first; operational keys can still be set.",
	"CONFIG_NOT_APPLIED":             "Run `efk apply` to review and apply .factory/efk.yaml first.",
	"PLAN_INVALID":                   "Fix the plan file: one `## [id:] title` heading per task (or YAML {id, tasks: [{id, role, description}]}); roles must exist in the applied config.",
	"PLAN_NOT_BLOCKED":               "Only a draft or reviewed plan whose review is BLOCK can be revised; check `efk plan show <id>`. Approved or rejected plans are final.",
	"PLAN_EXISTS":                    "Plan ids are unique; a draft or reviewed plan is revised by `efk plan add` with the same id, an approved or rejected one needs another id (`id:` line or file name).",
	"PLAN_RESPONSES_INCOMPLETE":      "Answer every blocker of the previous review, and only those, with a line before the first task: `- <blocker id>: FIX|CONTEST <note>` (YAML: responses: [{id, action, note}]). See `efk plan show <id>` prior_review.",
	"PLAN_NOT_FOUND":                 "List plans with `efk board`.",
	"DAEMON_RUNNING":                 "One daemon per factory: stop the other (`efk daemon uninstall` or kill it) or run `efk daemon status`.",
	"WORKSPACE_FAILED":               "Check `git worktree list`; remove a stale .worktrees/<task> with `git worktree remove --force` and retry.",
	"SERVICE_FAILED":                 "Check launchctl/systemctl output; run `efk daemon` in a terminal to see the error directly.",
	"TEARDOWN_DIRTY":                 "Push, merge or copy it, or rerun the preview with --force to discard it.",
	"TEARDOWN_FAILED":                "Teardown stopped partway; fix the named step and rerun the same command (finished steps are skipped).",
	"TEARDOWN_STALE":                 "Run `efk reset` / `efk uninstall` again for a fresh preview and code.",
	"TEARDOWN_NOT_ROOT":              "Run from the repository root (where .factory/ and .worktrees/ live).",
	"NOT_INITIALIZED":                "Nothing to remove: no factory dir here. Pass --dir if it lives elsewhere.",
	"SERVICE_UNSUPPORTED":            "Run `efk daemon` under your own supervisor (tmux, a service manager).",
	"KIT_UNKNOWN":                    "Run `efk kit list` for catalogue ids, or use `skill:<owner>/<repo>/<skillId>` or `mcp:<slug>` from `efk discover`.",
	"KIT_NOT_OFFICIAL":               "Only skills.sh official owners and mcpservers.org official servers can be installed; run `efk discover`.",
	"KIT_FETCH_FAILED":               "Check network access to skills.sh/github.com and that the repo is public, then retry.",
	"KIT_MCP_COMMAND_REQUIRED":       "Read the server's install instructions at its url and rerun with `--command <bin> [--arg a]...`.",
	"KIT_NOT_SUGGESTED":              "Decline only an id `efk discover` listed for this factory; run `efk discover` to see them.",
	"KIT_INSTALLED":                  "It is already in the kit (accepted). To take it out, run `efk kit remove <id>`; that also counts as a decline.",
	"SKILL_AUDIT_FAILED":             "Fix or drop the flagged files; this code covers blockers only, which --accept-warnings cannot override.",
	"SKILL_AUDIT_WARNINGS":           "Review the listed warnings and scripts (sha256 shown), then rerun with --accept-warnings to install.",
	"SKILL_INSTALL_FAILED":           "Check the named directory is writable and not a skill you own, then rerun efk skills install --harness <id>.",
	"MCP_CONNECT_FAILED":             "Check the kit entry's kernel_mcp command is installed and on PATH, and its OAuth secret is set.",
	"MCP_CALL_FAILED":                "The MCP server dropped or rejected the call; rerun with the server's own logs.",
	"MCP_TOOL_ERROR":                 "The tool reported an error; read its message and fix the arguments or account state.",
	"GH_AUTH_MISSING":                "Run `gh auth login` as the user EFK runs as (the daemon uses the same login); EFK never takes GitHub tokens.",
	"HEAD_MOVED":                     "The PR or workspace head changed after verification (or the tree was dirty): commit everything, requeue the task so the new head is verified, then release again.",
	"RESULT_NO_PR":                   "The worker must push its branch, open the PR and record pr {repo, number, head_sha} in result.json; requeue the task.",
	"IMPORT_SOURCE_INVALID":          "Point --from at a v2 .factory dir whose events.jsonl parses with strictly increasing seq (run the v2 `efk doctor` first).",
	"IMPORT_TARGET_NOT_EMPTY":        "Pass --to a new or empty dir; import-v2 never writes into an existing factory (re-running the same import is a no-op).",
	"IMPORT_MAPPING_FAILED":          "A v2 event has no legal v3 move; report the seq and event with `--dry-run` output so the mapping can be extended.",
	"WORKER_NO_COMMAND":              "Set exactly one of roles.<id>.harness or roles.<id>.command, then `efk apply`.",
	"INTERVIEW_EXISTS":               "An interview is already in progress: continue with `efk interview next`, or delete .factory/interview/ to start over.",
	"INTERVIEW_NOT_STARTED":          "Run `efk interview start` first.",
	"INTERVIEW_QUESTION_UNKNOWN":     "Answer the id `efk interview next --json` returned.",
	"INTERVIEW_ANSWER_INVALID":       "Ask the human again; required questions need an answer and choices must match.",
	"INTERVIEW_INCOMPLETE":           "Keep asking: `efk interview next --json`, then `efk interview answer <id> \"<words>\"`.",
	"INTERVIEW_CLARIFY_INVALID":      "The ambiguity pass may only return {\"questions\":[{\"text\":\"...?\",\"why\":\"...\"}]}; re-run the planner with `efk interview clarify --prompt`.",
	"ASK_INVALID":                    "The request is read with --file <path|->: at most 64 KB of UTF-8 text. Shorten it or fix the encoding, then `efk ask --file <path>`.",
	"GRANT_INVALID":                  "Request grants were written only by an older efk's `efk ask --autonomous --confirm`; they are folded for history and never honoured, and this plan_added grant has another shape. Restore .factory/events.jsonl from backup if it was edited. To run a plan autonomously, approve it with `efk plan approve <id> --autonomous`.",
	"ASK_AUTONOMY_MOVED":             "A request's plan always waits for your approval, so `efk ask` takes no --autonomous. Send the request without it; when its plan is in `efk pending`, run `efk plan approve <id> --autonomous [--up-to reversible|irreversible|financial]` for the token, then the same command with `--confirm <token>`.",
	"AUTONOMY_TIER_HUMAN":            "The planner marked this plan tier HUMAN: a step in it must not run without you. Approve it without --autonomous (`efk plan approve <id> --confirm <token>`); each step that needs you then waits in `efk pending`.",
	"PLAN_APPROVAL_HUMAN_ONLY":       "A plan the planner wrote for a request is approved only by a human: run `efk pending`, then `efk plan approve <id> --confirm <token>`. If the event log carries such an approval, restore .factory/events.jsonl from backup.",
	"PLAN_ROLE_MISSING":              "Add a role with stage: PLAN (efk init adds `planner`), then `efk apply`.",
	"PLAN_MISSING":                   "The planner must write plan.md in its artifacts dir; `efk requeue <task>` to try again.",
	"PLAN_REVIEW_MISSING":            "The plan reviewer must write review.json (exactly that name) in its artifacts dir (the absolute path is in the capsule; runs/<run>/artifacts/ and runs/<run>/ are also checked); the message lists any other files it wrote. The task is retried, or `efk requeue <task>`.",
	"PLAN_REVIEW_INVALID":            "review.json is {verdict: PASS|BLOCK, findings: [{id, severity: blocker|note, text}]} (verdict/severity case, missing ids, and {blockers,notes:[{title,detail}]} are normalized); ids unique, BLOCK needs a blocker, PASS none; every blocker needs \"line\": a non-blank plan line number from the capsule (a verbatim quote of >=12 chars is still accepted without line). Check a file before finishing with `efk plan check-review <review.json> --plan <id>`.",
	"REVIEW_NOT_PASSED":              "A plan is approvable only when its review is PASS at the current plan text. Revise a BLOCK plan with `efk plan add <id>` (queues a fresh review; `--responses` answers blockers), or wait for a running review.",
	"PLAN_REVIEW_STALE":              "The plan was decided or changed while its review ran; the review task was cancelled. Nothing to do.",
	"PLAN_TOUCHED_REPO":              "The planner changed the main checkout; revert it (git status), fix the planner to only write its artifacts dir, then `efk requeue <task>`.",
	"IMPROVE_SPEC_INVALID":           "A candidate is JSON with only role, prompt and skills; it can never set models, harnesses, effects, gates or approvals.",
	"IMPROVE_CANDIDATE_EXISTS":       "The same spec was already proposed; see `efk improve list`.",
	"IMPROVE_CANDIDATE_UNKNOWN":      "Check the id with `efk improve list`.",
	"IMPROVE_NOT_READY":              "Run `efk improve run` until it has improve.min_wins wins, then check `efk pending`.",
	"IMPROVE_NOT_PROMOTED":           "Only a promoted candidate can be reverted; see `efk improve list`.",
	"IMPROVE_NO_REVIEWER":            "Add a role with `checks: <role>` (efk init adds `reviewer`) so shadow runs can be judged blind.",
	"IMPROVE_SHADOW_FAILED":          "Shadow runs need a git repo with a HEAD commit; check `git worktree list` and retry.",
	"PACK_NOT_AVAILABLE":             "That pack is not built yet; the message names the milestone. Interview again with an installed pack (efk effects lists them).",
	"DISCOVER_NO_INTENT":             "Run `efk interview start` and finish it with `efk interview done` first; discover reads .factory/intent.yaml.",
	"DISCOVER_REQUIRED":              "Run `efk discover` (it reads .factory/intent.yaml) and ask the human to accept or decline each recommendation, then rerun `efk init --from-intent .factory/intent.yaml`.",
	"KIT_UNDECIDED":                  "The human has not decided these yet. Ask them about each one, one at a time (`efk discover` shows its ask): on a yes run its install command, on a no `efk kit decline <id>`. Never decide for them; then rerun `efk init`.",
	"INTENT_INVALID":                 "Fix intent.yaml: known keys only (packs, goals, constraints, never_without_me, success_metrics, cadence, harnesses, pack, clarifications, workflows) and at least one pack.",
	"REGISTRY_CORRUPT":               "Fix or remove the factory registry file named in the message (~/.config/efk/factories.json by default), then retry.",
	"FACTORY_UNKNOWN":                "Run `efk factories --json` to list registered factories.",
	"DAEMON_INSTALLED":               "Run `efk daemon uninstall` in that factory first.",
	"PORT_IN_USE":                    "Close some local listeners and retry.",
	"WORKFLOW_INVALID":               "Fix the workflow: id (lowercase, digits, dashes), name, trigger, done_when and 1–20 steps each with `do` are required. See docs/reference.md#workflows.",
	"INTERVIEW_WORKFLOW_UNPROBED":    "Run the follow-up pass for each workflow: `efk interview clarify --workflow <id> --prompt`, ask your model, then `efk interview clarify --workflow <id> <file>` (an empty `{\"questions\":[]}` counts).",
	"INTENT_UNRECORDED":              "Run the interview with the human (`efk interview start` … `efk interview done`), then `efk discover` and `efk init`. Never hand-write intent.yaml. After `efk reset`, run the interview again.",
	"INTERVIEW_NO_WORKFLOW":          "Record at least one workflow with `efk interview workflow <file>` before `efk interview done`.",
	"INTENT_REQUIRED":                "Run `efk interview start` with the human and finish it with `efk interview done`, run `efk discover` and get the human's accept or decline on each recommendation, then `efk init`.",
	"NOT_A_FACTORY":                  "Run from a factory root or pass --dir; create one with `efk interview start`, then `efk init`.",
	"MODE_REQUIRED":                  "Ask the human which mode: code (a git repo; each change ships as a pull request) or folder (plain files, no git; they approve each output). Then rerun `efk init --mode code` or `efk init --mode folder`. Never choose for them.",
	"NOT_A_GIT_REPO":                 "--mode code needs a git repo: run `efk init --mode code` inside a git checkout, or `efk init --mode folder` to keep plain files without git.",
	"ROUTINE_INVALID":                "Fix the routine file: id, schedule, tier, and tasks whose roles are PRODUCE roles of the applied config; depends_on may name only tasks of the same routine.",
	"ROUTINE_EXISTS":                 "Routine ids are unique; change a routine with `efk routine edit <id> <file>`, or pick another id.",
	"ROUTINE_NOT_FOUND":              "Run `efk routine list` for the routine ids.",
	"SCHEDULE_INVALID":               "Use 5 cron fields (minute hour day-of-month month day-of-week, Sunday = 0), evaluated in the routine's IANA timezone (UTC elsewhere), with numbers, lists, ranges and steps; the schedule must fire within 5 years. A timezone is an IANA name such as America/Los_Angeles, never Local.",
	"UI_BUNDLE_INVALID":              "Rebuild the bundle with `make desktop-ui-bundle` and install the resulting dist/ui-<version>.tar.",
	"EFFECT_FAILED":                  "The executor reported an error; read the effect_failed reasons and propose a new effect.",
}

// Write prints err as JSON to w and returns the process exit code.
func Write(w io.Writer, err error) int {
	var e *Error
	if !errors.As(err, &e) {
		e = &Error{Code: "INTERNAL", Message: err.Error(), Remediation: "Re-run with EFK_DEBUG=1 and file an issue."}
	}
	b, _ := json.Marshal(e)
	_, _ = w.Write(append(b, '\n'))
	if c, ok := exitCodes[e.Code]; ok {
		return c
	}
	return 1
}

# EFK worker rules

You were started by EFK with a capsule (task, role, workspace, where to write results). Follow it.

- Work only in the capsule's workspace.
- Write artifacts under the capsule's artifacts dir.
- If the capsule names a branch, commit your work on that branch in the workspace. Do not push and do not run `gh`: EFK pushes the branch and opens the PR after its own gates pass. Add `"branch": "<branch>"` to result.json.
- Write result.json at the path the capsule gives:

  ```json
  {"title": "<type(scope): description>", "summary": "<what changed and why, 1-5 lines>", "artifacts": ["<paths relative to the workspace>"], "effects": [{"kind": "<effect kind>", "params": {}}], "branch": "<branch>"}
  ```

- `effects` are proposals only. You never merge, post, trade or call those tools yourself: EFK validates each effect, runs its policy checks, asks the human when required, and executes it. Omit `effects` when there are none.
- If your tool shows usage, add `"usage": {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0, "source": "self"}`; otherwise omit it.
- `title` is the PR title: Conventional Commits (`feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert`, optional scope, optional `!`), one line, at most 72 characters. `summary` briefly says what changed and why.
- Notes go in progress.md (never shown to the verifier).
- EFK runs the gates (`gates.commands`), not you. Running tests yourself to check your work is fine; passing is decided by EFK.
- If the task conflicts with the capsule's Intent or Lessons, say so in the result.json summary; do not silently pick one.
- Never run `efk daemon`, `efk apply`, `efk reset`, `efk uninstall` or any approval verb from a worker run; EFK refuses with `WORKER_FORBIDDEN`.

## PLAN_REVIEW runs
You review a plan; you never change code or approve it. Write `review.json` to the artifacts dir and list it in result.json `artifacts`: `{"verdict":"PASS"|"BLOCK","findings":[{"id":"f1","severity":"blocker"|"note","text":"..."}]}`. Ids unique, text non-empty; BLOCK needs at least one blocker, PASS none. Every blocker carries `"quote"`: at least 12 characters copied verbatim from the plan text in your capsule (whitespace may differ); a blocker quoting text that is not in the plan makes the review invalid (PLAN_REVIEW_INVALID). Notes need no quote.

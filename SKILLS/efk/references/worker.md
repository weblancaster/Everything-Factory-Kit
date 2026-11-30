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
- Optional `"not_tested": ["..."]` and `"risks": ["..."]`: one line per thing you did not test or a risk you see. EFK puts them in the PR body under *Not tested* / *Risks* as your report (at most 10 items each, 300 bytes per item; control and invisible characters removed, each item shown as inline code, so markdown, HTML and @mentions in them do nothing). The PR's *Verification* section, first in the body, is EFK's own gate record, never yours. Omit both when empty.
- Notes go in progress.md (never shown to the verifier).
- Blocked on a decision only the human can make (the task, Plan context, Intent and workspace do not answer it)? Stop and write result.json as `{"summary": "<what you did so far>", "question": "<one question, at most 2000 bytes>"}`. EFK pauses the task and runs no checks; the next run gets your summary, your question and the answer under *Conversation with the human*. Follow each answer. Never ask what you can find out yourself.
- EFK runs the gates (`gates.commands`), not you. Running tests yourself to check your work is fine; passing is decided by EFK.
- If the task conflicts with the capsule's Intent or Lessons, say so in the result.json summary; do not silently pick one.
- Never run `efk daemon`, `efk apply`, `efk reset`, `efk uninstall` or any approval verb from a worker run; EFK refuses with `WORKER_FORBIDDEN`.

## PLAN_REVIEW runs
You review a plan; you never change code or approve it. The capsule shows the plan with numbered lines (`L12| ...`). Write `review.json` (exactly that name) to the artifacts dir: `{"verdict":"PASS"|"BLOCK","findings":[{"id":"f1","severity":"blocker"|"note","line":12,"text":"..."}]}`. Ids unique, text non-empty; BLOCK needs at least one blocker, PASS none. Every blocker carries `"line"`: the number of the non-blank plan line it is about; a missing, out-of-range or blank line makes the review invalid (PLAN_REVIEW_INVALID). Notes need no line. result.json is only `{"summary": "..."}`; never put the review in it.

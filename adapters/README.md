# Adapter presets

A preset is an `adapters:` block you merge into your draft. `roles[].adapter: <name>` selects it for a role.
`efk run-loop --role <id>` then runs the preset's `worker_cmd` once per claimed task:

- `{capsule_path}` and `{run_dir}` are shell-quoted and substituted.
- stdin is `/dev/null`; the worker runs in its own process group; `budgets.wall_sec` expiry sends SIGTERM to the group, then SIGKILL after 5 s, and ends the attempt as `CLAIM_EXPIRED`.
- The worker's environment is **only** that role's `env_allow` names (plus `EFK_RUN_ID`, `EFK_RUN_DIR`). Put the harness's auth variable names there; values are read from your shell at run time and never written to `efk.yaml`.

**Pull mode** (no adapter, or `mode: pull`) uses the host harness's own environment: `env_allow` does not apply. `efk doctor` prints `WARN PULL_MODE_ENV_UNFILTERED` for every such role.

## Discovery evidence (2026-11-06)

Each harness's own `--help` was run first; presets use only flags that appear in it.

### Pi — `mode: run`

Package `@mariozechner/pi-coding-agent` 0.73.1, run as `npx -y @mariozechner/pi-coding-agent --help` (not installed globally on the capture machine; install it so `pi` is on PATH).

Command: `pi -p --no-session @{capsule_path} "<prompt>"`

```
  --print, -p                    Non-interactive mode: process prompt and exit
  --no-session                   Don't save session (ephemeral)
  --no-context-files, -nc        Disable AGENTS.md and CLAUDE.md discovery and loading
  # Non-interactive mode (process and exit)
  pi -p "List all .ts files in src/"
  pi @prompt.md @image.png "What color is the sky?"
```

#### Pi harness adapter evidence (env-only detection)

Source: `docs/environment-variables.md` from Pi's own docs.

```
- `AI_AGENT=pi` is a generic marker that lets tooling identify Pi as the agent that launched the process.
- `PI_CODING_AGENT=true` is Pi-specific and lets child processes detect that they run inside Pi.
| `PI_MODEL` | Currently selected model ID |
```

The Pi harness adapter in EFK uses only these documented env markers for detection and exposes `model_env` capability only. It does not install hooks, files, or durable/board integrations.

### Antigravity — `mode: run`

Binary `agy` (`/Users/michaellancaster/.local/bin/agy`). `antigravity` is not a binary name on PATH; the preset calls `agy`.

Command: `agy -p "<prompt>" --dangerously-skip-permissions`

```
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively and print the response
  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting
  --print-timeout                 Optional time limit for print mode; 0 waits until the turn completes (default 0s)
  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)
  --sandbox                       Run in a sandbox with terminal restrictions enabled
```

### Claude Code — `mode: run`

Package `@anthropic-ai/claude-code` 2.1.319 (run as `npx -y @anthropic-ai/claude-code --version`, help via `npx -y @anthropic-ai/claude-code --help`).

Command: `claude -p "<prompt>" --dangerously-skip-permissions`

```
  -p, --print                           Print response and exit (useful for pipes). Note: The workspace trust dialog
  --dangerously-skip-permissions        Bypass all permission checks.
                                        Recommended only for sandboxes with no internet access.
```

### Claude Code harness evidence (VERIFY)

Evidence captured from Claude Code's own help/docs for every adapter input we use:

- Detection env var (`https://code.claude.com/docs/en/env-vars.md`):

```
| `CLAUDECODE` | Set to `1` in subprocesses Claude Code spawns ... Use to detect when a script is running inside a subprocess spawned by Claude Code.
```

- Shared settings file path (`https://code.claude.com/docs/en/settings.md`):

```
| Shared project | `.claude/settings.json` | ... Team permissions, hooks, plugins ...
```

- Hook event names + blocking behavior (`https://code.claude.com/docs/en/hooks.md`):

```
| `PreToolUse` | Before a tool call executes. Can block it |
| `Notification` | When Claude Code sends a notification |
```

- Role-skill/subagent path + format (`https://code.claude.com/docs/en/sub-agents.md`):

```
| `.claude/agents/` | Current project | ... |
Subagents are Markdown files with YAML frontmatter.
```

- CLI flags used by the adapter integrations: none (this adapter only writes `.claude` config files).

### Codex — `mode: run`

Package `@openai/codex` (`codex-cli`) 0.167.0 (run as `npx -y @openai/codex --version`, help via `npx -y @openai/codex exec --help`).

Command: `codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check "<prompt>"`

```
      --dangerously-bypass-approvals-and-sandbox
          Skip all confirmation prompts and execute commands without sandboxing. EXTREMELY
          DANGEROUS. Intended solely for running in environments that are externally sandboxed
      --skip-git-repo-check
          Allow running Codex outside a Git repository
```

### Hermes — `mode: run` + repo-local skills

Binary `hermes` (`/Users/michaellancaster/.local/bin/hermes`), help via `hermes --help` and `hermes skills --help`.

Preset command: `hermes -z "<prompt>"`

```
  -z, --oneshot PROMPT  One-shot mode: send a single prompt and print ONLY the
                        final response text to stdout.
```

Hermes launcher env detection evidence (`/Users/michaellancaster/.hermes/hermes-agent/.hermes/bin/hermes`):

```
if not os.environ.get('HERMES_HOME'):
    from hermes_constants import get_default_hermes_root
    os.environ['HERMES_HOME'] = str(get_default_hermes_root())
```

Repo-local skills path evidence (`hermes skills --help`):

```
    trust               Trust a project so its repo-local skills
                        (./.hermes/skills, ./.agents/skills) load
```

Other env/flag evidence used by integrations:

```
  --skills, -s SKILLS   Preload one or more skills for the session
  -m, --model MODEL     ... Also settable via HERMES_INFERENCE_MODEL env var.
```

Hermes integrations shipped in code use only the evidenced env/paths above (`HERMES_HOME`, `HERMES_INFERENCE_MODEL`, and repo-local `./.hermes/skills/...`). No Hermes hook/board/durable integration is installed automatically; notify/durable are docs-only recipes (`efk pending --json` polling) until Hermes-native evidence is added.

Why the skip/bypass flags: with stdin closed, a permission prompt cannot be answered. These flags auto-approve privileged actions; use only in throwaway repos and keep `env_allow` minimal.

## Not yet verified

None of these presets has been run end to end by an agent on this capture machine (needs harness credentials and binaries on PATH). Run `efk doctor --canary` on your machine and save the output to:

- `docs/evidence/canary-pi.txt`
- `docs/evidence/canary-antigravity.txt`
- `docs/evidence/canary-claude-code.txt`
- `docs/evidence/canary-codex.txt`
- `docs/evidence/canary-hermes.txt`

## Pi with a worktree wrapper and per-role models (dogfood 2b)

`.factory/config/factory.yaml` runs Pi for both PRODUCE and VERIFY, each through `factory/workers/worktree.sh`:

- `build`: `git fetch`, then a fresh worktree `<root>/.worktrees/$EFK_RUN_ID` on branch `efk/run-$EFK_RUN_ID` off `origin/main`.
- `review`: a detached worktree of `origin/<branch>`, with `branch` read from `<artifacts_dir>/pr.json`.
- The wrapper runs the command there, exits with its exit code, and removes the worktree on any exit.

Pi's `--model` is set per adapter, so builder and checker come from different model families:

| Role | Adapter | `--model` |
| :-- | :-- | :-- |
| engineer | `pi-build` | `github-copilot/gpt-5.3-codex` |
| reviewer | `pi-review` | `github-copilot/claude-sonnet-5.5` |

Pi reads auth from `$HOME/.pi/agent/auth.json`, so `env_allow` is `[PATH, HOME, USER, GH_TOKEN]` (names only). Pi has no permission prompts: the builder has full tool access inside the throwaway worktree.

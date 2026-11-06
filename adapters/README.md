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

Why the skip-permissions flag: with stdin closed, a permission prompt cannot be answered. Whether `--mode accept-edits` or `--sandbox` alone suffices for shell tools is untested; try them in the founder canary before widening trust.

## Not yet verified

Neither preset has been run end to end by an agent (needs the harness's credentials). Run `efk doctor --canary` on your machine and save the output to `docs/evidence/canary-pi.txt` / `canary-antigravity.txt`.

# Getting started

This guide installs `efk` from a local clone with `bun link`, then runs one pass and one fail task in `examples/software`.

## Prereqs

- Bun >= 1.3 (`bun --version`)
- git
- `gh` is optional (only needed if you want real PR flow in the software example)
- A harness such as Pi is optional (pull mode also works by hand)
- macOS/Linux only (Windows unsupported)

## Install

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
bun install
bun link
efk --version
```

Expected version output from this repo right now:

```text
efk 0.1.0
```

If you get `efk: command not found`, add `~/.bun/bin` to your PATH.

## Walkthrough (pass run -> released)

Run this from a scratch dir, with `EFK=<path to your clone>`:

```sh
S=$(mktemp -d) && cd "$S" && git init -q
cp -r "$EFK/examples/software" ./software
efk validate software/factory.yaml
efk init --from software/factory.yaml
# from now on, edit .factory/config/factory.yaml and run efk apply
efk doctor
efk plan add software/plan.yaml
efk approve p1
efk next --role engineer
RUN=p1.build-a1
cp software/fixtures/pass/* .factory/artifacts/$RUN/
cat > .factory/runs/$RUN/result.json <<EOF
{"summary":"greet takes a name","artifacts":[".factory/artifacts/$RUN/patch.diff",".factory/artifacts/$RUN/test-report.json"]}
EOF
efk submit $RUN
efk next --role reviewer
cat > .factory/runs/$RUN/review.json <<'EOF'
{"criteria":[{"id":"R1","score":1,"citation":"patch.diff:1"}]}
EOF
efk verify $RUN --verdict .factory/runs/$RUN/review.json
efk release $RUN
efk board
```

Real output from one run:

```text
$ efk validate software/factory.yaml
{"ok":true}
$ efk init --from software/factory.yaml
{"ok":true}
$ efk doctor
OK CONFIG_VALID software: 4 roles, 1 checks
WARN PULL_MODE_ENV_UNFILTERED role engineer runs in pull mode: the host harness's full environment (including secrets) is visible to it; env_allow applies to run-loop only
WARN PULL_MODE_ENV_UNFILTERED role reviewer runs in pull mode: the host harness's full environment (including secrets) is visible to it; env_allow applies to run-loop only
$ efk plan add software/plan.yaml
{"plan_id":"p1"}
$ efk approve p1
Approve plan p1?
Type this phrase to confirm: nectar flint garnet anchor orchid orchid
> nectar flint garnet anchor orchid orchid
{"ok":true}
$ efk next --role engineer
{"task":"p1.build","run_id":"p1.build-a1","attempt":1,"state_version":4,"capsule":".factory/runs/p1.build-a1/capsule.md","rubric":".factory/runs/p1.build-a1/rubric.json","artifacts_dir":".factory/artifacts/p1.build-a1"}
$ efk submit p1.build-a1
{"ok":true}
$ efk next --role reviewer
{"task":"p1.build","run_id":"p1.build-a1","capsule":".factory/runs/p1.build-a1/verifier-capsule.md","state_version":5}
$ efk verify p1.build-a1 --verdict .factory/runs/p1.build-a1/review.json
{"pass":true}
$ efk release p1.build-a1
{"ok":true}
$ efk board
{
  "plans": {
    "p1": {
      "approved_at": "2026-11-07T09:03:18.284Z"
    }
  },
  "state_version": 7,
  "tasks": {
    "p1.build": {
      "artifacts_sha256": "e488fe2b9cb7b2a04873de11e985720c6148106df7e6ed39a7adc51b43e9e2dd",
      "attempt": 1,
      "claimed_at": "2026-11-07T09:03:18.381Z",
      "contract_sha256": "058b66278cf2713479c6702f9074900d5629a3efecd9c1f984432c52e8d1ab5b",
      "last_error": null,
      "lineage_id": "p1.build",
      "plan_id": "p1",
      "queued_seq": 3,
      "role": "engineer",
      "run_id": "p1.build-a1",
      "status": "released",
      "task_id": "p1.build",
      "tier": "AUTO"
    }
  }
}
```

## Walkthrough (fail run -> queued)

Use a fresh scratch dir. Repeat from `git init` through `efk verify`, but copy fail fixtures. Stop after verify (do not run release):

```sh
S2=$(mktemp -d) && cd "$S2" && git init -q
cp -r "$EFK/examples/software" ./software
efk validate software/factory.yaml
efk init --from software/factory.yaml
# from now on, edit .factory/config/factory.yaml and run efk apply
efk doctor
efk plan add software/plan.yaml
efk approve p1
efk next --role engineer
RUN=p1.build-a1
cp software/fixtures/fail/* .factory/artifacts/$RUN/
cat > .factory/runs/$RUN/result.json <<EOF
{"summary":"greet takes a name","artifacts":[".factory/artifacts/$RUN/patch.diff",".factory/artifacts/$RUN/test-report.json"]}
EOF
efk submit $RUN
efk next --role reviewer
cat > .factory/runs/$RUN/review.json <<'EOF'
{"criteria":[{"id":"R1","score":1,"citation":"patch.diff:1"}]}
EOF
efk verify $RUN --verdict .factory/runs/$RUN/review.json
cat .factory/runs/$RUN/verdict.json
efk board
```

Real output from one run:

```text
$ efk validate software/factory.yaml
{"ok":true}
$ efk init --from software/factory.yaml
{"ok":true}
$ efk doctor
OK CONFIG_VALID software: 4 roles, 1 checks
WARN PULL_MODE_ENV_UNFILTERED role engineer runs in pull mode: the host harness's full environment (including secrets) is visible to it; env_allow applies to run-loop only
WARN PULL_MODE_ENV_UNFILTERED role reviewer runs in pull mode: the host harness's full environment (including secrets) is visible to it; env_allow applies to run-loop only
$ efk plan add software/plan.yaml
{"plan_id":"p1"}
$ efk approve p1
Approve plan p1?
Type this phrase to confirm: pepper garnet maple cobalt indigo yarrow
> pepper garnet maple cobalt indigo yarrow
{"ok":true}
$ efk next --role engineer
{"task":"p1.build","run_id":"p1.build-a1","attempt":1,"state_version":4,"capsule":".factory/runs/p1.build-a1/capsule.md","rubric":".factory/runs/p1.build-a1/rubric.json","artifacts_dir":".factory/artifacts/p1.build-a1"}
$ efk submit p1.build-a1
{"ok":true}
$ efk next --role reviewer
{"task":"p1.build","run_id":"p1.build-a1","capsule":".factory/runs/p1.build-a1/verifier-capsule.md","state_version":5}
$ efk verify p1.build-a1 --verdict .factory/runs/p1.build-a1/review.json
{"pass":false}
$ cat .factory/runs/p1.build-a1/verdict.json
{
  "pass": false,
  "l1": [
    {
      "id": "tests-pass",
      "code": 1,
      "timedOut": false
    }
  ],
  "l2": [
    {
      "id": "R1",
      "score": 1,
      "citation": "patch.diff:1"
    }
  ]
}
$ efk board
{
  "plans": {
    "p1": {
      "approved_at": "2026-11-07T09:03:19.507Z"
    }
  },
  "state_version": 7,
  "tasks": {
    "p1.build": {
      "artifacts_sha256": "98c31e5adc1aa88654e8600a8b3ddda99da799bb9ceb9478550c6dc1df8aa541",
      "attempt": 1,
      "claimed_at": "2026-11-07T09:03:19.604Z",
      "contract_sha256": "d8e6823a2b2b421c6af0cec1f5dfd2062805246316a0acf6c0edc1723c54cd0d",
      "last_error": null,
      "lineage_id": "p1.build",
      "plan_id": "p1",
      "queued_seq": 7,
      "role": "engineer",
      "run_id": "p1.build-a1",
      "status": "queued",
      "task_id": "p1.build",
      "tier": "AUTO"
    }
  }
}
```

## Troubleshooting

| Code | Typical cause -> fix |
|---|---|
| `USAGE` | Bad verb or flag, or a missing arg -> `efk --help` |
| `NOT_INITIALIZED` | Not in an initialised dir -> `efk init --from ...` |
| `YAML_INVALID` / `PLAN_INVALID` | Bad draft or plan -> read `remediation`, then fix the file |
| `PLAN_NOT_APPROVED` | `next` ran before approval -> `efk approve <plan>` |
| `APPROVAL_REQUIRES_TTY` / `APPROVAL_CHALLENGE_FAILED` | Approval was scripted, or the phrase was mistyped -> run it yourself in a real terminal |
| `RESULT_INVALID` | `result.json` is missing or malformed -> write it as shown, then `efk next` again |
| `ROLE_UNKNOWN` / `ROLE_NOT_PULLABLE` | Wrong role id, or a PLAN/RELEASE role -> check `.factory/efk.yaml` |
| `BOARD_LOCKED` (exit 75) | Another efk process holds the lock -> retry |
| `efk: command not found` | `~/.bun/bin` is not on PATH |

All known error codes in source:

```sh
grep -rhoE 'new EfkError\("[A-Z_]+"' src | cut -d'"' -f2 | sort -u
```

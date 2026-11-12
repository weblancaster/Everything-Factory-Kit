# Everything Factory Kit (EFK)
[![CI](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml/badge.svg)](https://github.com/weblancaster/Everything-Factory-Kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

An agent team that plans, builds, checks, and ships, with you approving the plan.
Website: https://everythingfactory.io

## Why

- Plan approval and high-risk (tier FOUNDER) releases use typed terminal approval by default; chat approval is allowed only where a factory opts in (`approval: chat`).
  [Known limit: approval gate](docs/reference.md#known-limit-the-approval-gate-is-not-adversary-proof)
- Every result is checked by deterministic checks, then by a separate reviewer role that never sees the builder's notes.
- Every step is appended to one event log you can replay.

## How it works

| Stage | Who | What is recorded |
| :-- | :-- | :-- |
| PLAN | Tech lead | Plan, checks, and rubric contract |
| PRODUCE | Engineer | Artifacts plus `result.json` |
| VERIFY | Reviewer | Rubric verdict and citations |
| RELEASE | Releaser | Release log and final task outcome |

Human approval happens before work starts (`efk approve`) and again for tier FOUNDER releases (`efk release`). In chat-opt-in factories, either command can use `--by-chat --quote "..."`.

## Quick start

```text
Read https://everythingfactory.io/start and follow it to set up Everything Factory Kit for me.
```

```sh
git clone https://github.com/weblancaster/Everything-Factory-Kit.git
cd Everything-Factory-Kit
bun install && bun link
```

Shortest pass run (software example):

```sh
cp -r examples/software ./software
efk validate software/factory.yaml
efk init --from software/factory.yaml
# edit .factory/config/factory.yaml, then apply when ready
# efk apply
efk plan add software/plan.yaml
efk approve p1
```

For the full walkthrough (including submit, verify, and release), see [docs/getting-started.md](docs/getting-started.md).

## Bring your own agents

| Preset | Adapter |
| :-- | :-- |
| Pi | [adapters/pi.yaml](adapters/pi.yaml) |
| Antigravity | [adapters/antigravity.yaml](adapters/antigravity.yaml) |
| Claude Code | [adapters/claude-code.yaml](adapters/claude-code.yaml) |
| Codex | [adapters/codex.yaml](adapters/codex.yaml) |

## Examples

Runnable references in `examples/<dir>/` (factory.yaml, plan.yaml, checks, pass/fail fixtures). Release is `{}` in all of them: draft-only.

| Dir | Who it is for | Check |
| :-- | :-- | :-- |
| `software` | Teams shipping code | tests pass, no `.env` added in the patch |
| `content-marketing` | Teams publishing researched posts | 300-1500 words, cites resolve, no banned phrase |
| `customer-support` | Support teams with refund tickets | reply short, names customer, no unapproved `$`, only `support@` |
| `sales-outreach` | Sales teams sending first-touch emails | 120 words max, unsubscribe line, company named, no `{{` |
| `research-report` | Analysts who must show sources | every claim has a URL and a quote found in the report |
| `data-analytics` | Analytics teams publishing readouts | header matches, no empty cells, key numbers in the CSV |

## Watch it run

Run `efk watch` to open a read-only local view of the PLAN -> PRODUCE -> VERIFY -> RELEASE pipeline.

Cost telemetry is available in `efk stats` as `.cost` (tokens and USD by role/model, plus cost per released task). `efk stats` also reports `.scorers` (sampled/flagged rates from cross-run scorer judgments).

Use `efk score plan [--since ISO]` to get a deterministic work list, then `efk score record <scorer_id> <run_id> <score.json>` to save a binary flagged/pass judgment with a short citation hash in the event log.

Example cost query:

```sh
efk stats | jq .cost
```

The watch UI is localhost-only (`127.0.0.1` bind).

## Built by itself

EFK builds itself through its own factory.
See [docs/dogfood.md](docs/dogfood.md).

## Reference

Command verbs (`init`, `apply`, `approve`, `release`, etc.), error codes, retries, `requires_pr`, release outcomes, env warnings, and known limits are in [docs/reference.md](docs/reference.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

See [SECURITY.md](SECURITY.md).

## License

MIT — see [LICENSE](LICENSE).

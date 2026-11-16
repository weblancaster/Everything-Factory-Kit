# Contributing

## Prerequisites

- Go 1.27+
- git, python3 (for `scripts/efk-tty.py` in the e2e script)
- macOS or Linux

## Development gates

Run before opening or updating a PR:

```sh
make lint test build docs-check
make e2e
```

## Pull request rules

- One change per PR. Include tests with every behavior change (red first, then green).
- New dependencies need a justification in the PR; the allowed set is in go.mod.
- Keep CI green before requesting review.

## How EFK builds itself

See [docs/dogfood.md](docs/dogfood.md).

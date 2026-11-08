# Contributing

## Prerequisites

- Bun >= 1.3
- git
- macOS or Linux

## Development gates

Run before opening or updating a PR:

```sh
bun run lint && bun run typecheck && bun test && bun run build
```

## Pull request rules

- One change per PR.
- Include tests with every behavior change.
- Keep CI green before requesting review.

## How EFK builds itself

EFK builds itself through its own factory. See [docs/dogfood.md](docs/dogfood.md).

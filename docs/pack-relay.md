# Pack relay

`POST https://everythingfactory.io/api/packs` lets anyone share a pack without a GitHub account.
Source: `site/api/packs.mjs` (Vercel Function, Node.js runtime, no dependencies). Tests: `site/test/packs.test.mjs`, `make site-test`.

## Contract
- Request: `{"pack": <schema 2 pack>, "edit_key": "<64 lowercase hex>"}`, at most 96 KB. `efk pack publish` sends it.
- `200 {"pr_url","id","updated"}`: the pull request on `weblancaster/efk-packs` (branch `pack/<id>`).
- `400 MARKET_PACK_INVALID` (schema 2 structure as `check-pack.sh`, author, key, or a file over 64 KB), `403 MARKET_KEY_MISMATCH` (another key shared this id),
  `405`, `413` (over 96 KB), `503` (50 of the relay's own PRs open, or the relay is not configured), `502` (GitHub failed).
- State: an open in-repo PR from `pack/<id>` gets a commit; without one, `pack/<id>` is reset to main and a new PR opens. Closing a PR frees the id.
- The relay stores nothing. It writes `edit_key_sha256 = sha256(edit_key)` into the pack file; only that key's holder can update the pack.
- It never logs a body, a key or a token.

## Setup (owner)
1. GitHub App `efk-packs-relay`: Contents and Pull requests read and write, webhook off, installed only on `efk-packs`.
2. Vercel env (Production and Preview): `EFK_PACKS_APP_ID`, `EFK_PACKS_INSTALLATION_ID`, `EFK_PACKS_APP_KEY` (the App's private key PEM).
3. Vercel Firewall: rate-limit `/api/packs` to 5 requests per 10 minutes per IP.
4. `efk-packs`: "Automatically delete head branches" on.

## Rotate the key
GitHub App → Generate a private key → replace `EFK_PACKS_APP_KEY` in Vercel → redeploy → delete the old key in the App settings.

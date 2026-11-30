.PHONY: lint test build
lint:  ; go vet ./... && test -z "$$(gofmt -l cmd internal)"
test:  ; go test -race ./... && sh scripts/hooks/post-merge_test.sh >/dev/null && sh scripts/local-ci_test.sh >/dev/null
.PHONY: hook-test
hook-test: ; sh scripts/hooks/post-merge_test.sh
build: ; rm -f dist/cli.js && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o dist/efk ./cmd/efk
.PHONY: docs-check
docs-check: ; go run ./cmd/efk config docs | diff -u docs/reference-config.md -
.PHONY: e2e soak desktop-check desktop-ui-bundle
e2e: build ; scripts/e2e-fresh.sh && sh scripts/gitenv_test.sh
soak: build ; scripts/soak.sh $${SOAK_MIN:-5}
desktop-check: ; GOOS= GOARCH= go build -o dist/efk-$$(go env GOOS)-$$(go env GOARCH) ./cmd/efk && cd desktop && bun install --frozen-lockfile && bun run prepare:sidecar && bun run build && bun run typecheck && bun test && cd src-tauri && cargo test
desktop-ui-bundle: ; cd desktop && bun install --frozen-lockfile && bun run build && bun scripts/build-ui-bundle.ts
.PHONY: site-test
site-test: ; node --test site/test/

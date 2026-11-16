.PHONY: lint test build
lint:  ; go vet ./... && test -z "$$(gofmt -l cmd internal)"
test:  ; go test -race ./...
build: ; rm -f dist/cli.js && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o dist/efk ./cmd/efk
.PHONY: docs-check
docs-check: ; go run ./cmd/efk config docs | diff -u docs/reference-config.md -
.PHONY: e2e soak
e2e: build ; scripts/e2e-fresh.sh
soak: build ; scripts/soak.sh $${SOAK_MIN:-5}

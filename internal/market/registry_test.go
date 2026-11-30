package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

// fakeSrc serves fixtures by exact URL; fail simulates no network.
type fakeSrc struct {
	pages map[string]string
	fail  bool
}

func (f fakeSrc) Get(_ context.Context, url string) (int, []byte, error) {
	if f.fail {
		return 0, nil, errors.New("offline")
	}
	if p, ok := f.pages[url]; ok {
		return 200, []byte(p), nil
	}
	return 404, nil, nil
}

func index(t *testing.T, packs map[string]string) map[string]string {
	t.Helper()
	ix := Index{Schema: 2}
	pages := map[string]string{}
	for id, body := range packs {
		sum := sha256.Sum256([]byte(body))
		ix.Packs = append(ix.Packs, Entry{ID: id, Name: id, Summary: "s", Author: Contact{Kind: "github", Value: "alice"}, Workflows: 1, SHA256: hex.EncodeToString(sum[:])})
		pages[PackURL(id)] = body
	}
	pages[IndexURL] = mustJSON(t, ix)
	return pages
}

func TestListAndGet(t *testing.T) {
	body := mustJSON(t, samplePack())
	src := fakeSrc{pages: index(t, map[string]string{"weekly-newsletter": body})}
	ix, err := List(context.Background(), src)
	if err != nil || len(ix.Packs) != 1 || ix.Packs[0].Author.Value != "alice" {
		t.Fatalf("List = %+v, %v", ix, err)
	}
	e, p, err := Get(context.Background(), src, "weekly-newsletter")
	if err != nil || e.ID != "weekly-newsletter" || p.Name != "Weekly newsletter" {
		t.Fatalf("Get = %+v %+v %v", e, p, err)
	}
}

func TestGetErrors(t *testing.T) {
	body := mustJSON(t, samplePack())
	pages := index(t, map[string]string{"weekly-newsletter": body})
	ctx := context.Background()
	if _, _, err := Get(ctx, fakeSrc{fail: true}, "weekly-newsletter"); code(err) != "MARKET_UNREACHABLE" {
		t.Errorf("offline: %v", err)
	}
	if _, _, err := Get(ctx, fakeSrc{pages: pages}, "missing-pack"); code(err) != "MARKET_PACK_NOT_FOUND" {
		t.Errorf("missing: %v", err)
	}
	if _, _, err := Get(ctx, fakeSrc{pages: pages}, "../etc"); code(err) != "MARKET_PACK_INVALID" {
		t.Errorf("bad id: %v", err)
	}
	changed := map[string]string{}
	for k, v := range pages {
		changed[k] = v
	}
	changed[PackURL("weekly-newsletter")] = strings.Replace(body, "Weekly newsletter", "Weekly letter", 1)
	if _, _, err := Get(ctx, fakeSrc{pages: changed}, "weekly-newsletter"); code(err) != "MARKET_PACK_CHANGED" {
		t.Errorf("changed: %v", err)
	}
	if _, err := List(ctx, fakeSrc{pages: map[string]string{IndexURL: `{"schema":1,"packs":[]}`}}); code(err) != "MARKET_UNREACHABLE" {
		t.Errorf("schema 1 index: %v", err)
	}
}

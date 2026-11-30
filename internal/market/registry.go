package market

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"github.com/weblancaster/Everything-Factory-Kit/internal/discover"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

const (
	// RegistryOwner/RegistryRepo is the public registry. Owner-reviewed PRs add packs/<id>/pack.json;
	// the registry's CI rebuilds index.json on every push to main.
	RegistryOwner = "weblancaster"
	RegistryName  = "efk-packs"
	RegistryRepo  = RegistryOwner + "/" + RegistryName
	rawBase       = "https://raw.githubusercontent.com/" + RegistryRepo + "/main/"
	// IndexURL lists every published pack.
	IndexURL      = rawBase + "index.json"
	maxIndexBytes = 1 << 20
)

// PackURL is the raw URL of one pack file.
func PackURL(id string) string { return rawBase + "packs/" + id + "/pack.json" }

// Index is the registry's index.json (written by the registry's CI, never by efk).
type Index struct {
	Schema int     `json:"schema"`
	Packs  []Entry `json:"packs"`
}

// Entry is one index row.
type Entry struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Summary   string  `json:"summary"`
	Author    Contact `json:"author"`
	Workflows int     `json:"workflows"`
	SHA256    string  `json:"sha256"`
}

func get(ctx context.Context, src discover.Source, url string, max int) ([]byte, error) {
	code, b, err := src.Get(ctx, url)
	if err != nil {
		return nil, efkerr.New("MARKET_UNREACHABLE", url+": "+err.Error())
	}
	if code != 200 {
		return nil, efkerr.New("MARKET_UNREACHABLE", fmt.Sprintf("%s: HTTP %d", url, code))
	}
	if len(b) > max {
		return nil, efkerr.New("MARKET_UNREACHABLE", url+": response is too large")
	}
	return b, nil
}

// List fetches and decodes the registry index.
func List(ctx context.Context, src discover.Source) (Index, error) {
	var ix Index
	b, err := get(ctx, src, IndexURL, maxIndexBytes)
	if err != nil {
		return ix, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(&ix); err != nil || ix.Schema != Schema {
		return Index{}, efkerr.New("MARKET_UNREACHABLE", fmt.Sprintf("%s: not a schema %d index", IndexURL, Schema))
	}
	if ix.Packs == nil {
		ix.Packs = []Entry{}
	}
	return ix, nil
}

// Get fetches pack id: its index entry, then the pack file, whose sha256 must equal the entry's.
func Get(ctx context.Context, src discover.Source, id string) (Entry, Pack, error) {
	if !idRe.MatchString(id) {
		return Entry{}, Pack{}, invalid("id must match %s", idRe.String())
	}
	ix, err := List(ctx, src)
	if err != nil {
		return Entry{}, Pack{}, err
	}
	var e *Entry
	for i := range ix.Packs {
		if ix.Packs[i].ID == id {
			e = &ix.Packs[i]
			break
		}
	}
	if e == nil {
		return Entry{}, Pack{}, efkerr.New("MARKET_PACK_NOT_FOUND", "no pack "+id+" in "+RegistryRepo)
	}
	b, err := get(ctx, src, PackURL(id), MaxPackBytes)
	if err != nil {
		return *e, Pack{}, err
	}
	sum := sha256.Sum256(b)
	if hex.EncodeToString(sum[:]) != e.SHA256 {
		return *e, Pack{}, efkerr.New("MARKET_PACK_CHANGED", id+": the pack file does not match the index")
	}
	p, err := Parse(b)
	if err != nil {
		return *e, Pack{}, err
	}
	if p.ID != id {
		return *e, Pack{}, invalid("pack file id %q is not %q", p.ID, id)
	}
	return *e, p, nil
}

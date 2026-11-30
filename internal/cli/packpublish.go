package cli

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/market"
	"github.com/weblancaster/Everything-Factory-Kit/internal/registry"
)

// RelayURL receives shared packs. The relay (site/api/packs.mjs, everythingfactory.io) opens the
// pull request on the registry with its own GitHub App, so sharing needs no GitHub account.
const RelayURL = "https://everythingfactory.io/api/packs"

// packPost sends one JSON body to the relay; tests swap it. It returns the HTTP status and at
// most 64 KB of the response body.
var packPost = func(ctx context.Context, url string, body []byte) (int, []byte, error) {
	c, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(c, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "efk-pack-publish")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	return resp.StatusCode, b, err
}

// packKeysPath is pack-keys.json beside the per-user factory registry
// ($EFK_FACTORIES's dir, else $EFK_USER_CONFIG's dir, else $XDG_CONFIG_HOME/efk, else ~/.config/efk).
func packKeysPath() string { return filepath.Join(filepath.Dir(registry.Path()), "pack-keys.json") }

type packKeyFile struct {
	Version int               `json:"version"`
	Keys    map[string]string `json:"keys"` // pack id → 64 hex characters
}

var packKeyRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// readPackKeys loads pack-keys.json (an empty set when it does not exist). Every key must be 64
// lowercase hex characters: a hand-edited file is refused, never silently rewritten.
func readPackKeys(path string) (packKeyFile, error) {
	f := packKeyFile{Version: 1, Keys: map[string]string{}}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return f, nil
	} else if err != nil {
		return f, err
	}
	if err := json.Unmarshal(b, &f); err != nil || f.Keys == nil {
		return f, fmt.Errorf("%s is not a pack key file: fix or move it", path)
	}
	for id, k := range f.Keys {
		if !packKeyRe.MatchString(k) {
			return f, fmt.Errorf("%s is not a pack key file: the key for %s is not 64 lowercase hex characters", path, id)
		}
	}
	return f, nil
}

func writePackKeys(path string, f packKeyFile) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	out, _ := json.MarshalIndent(f, "", "  ")
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(out, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// packKey returns this machine's edit key for pack id and whether this call created it. A new
// key is saved (0600) before any network call, so a lost response never loses it.
func packKey(id string) (key, path string, created bool, err error) {
	path = packKeysPath()
	f, err := readPackKeys(path)
	if err != nil {
		return "", path, false, err
	}
	if k, ok := f.Keys[id]; ok {
		return k, path, false, nil
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", path, false, err
	}
	f.Keys[id] = hex.EncodeToString(raw)
	if err := writePackKeys(path, f); err != nil {
		return "", path, false, err
	}
	return f.Keys[id], path, true, nil
}

// forgetPackKey drops a key this call created when the relay refused the pack outright, so a
// taken or invalid id leaves no dead key behind. Best effort: the publish error is what matters.
func forgetPackKey(path, id string) {
	if f, err := readPackKeys(path); err == nil {
		delete(f.Keys, id)
		_ = writePackKeys(path, f)
	}
}

// packPublish sends the pack and this machine's edit key to the relay. contact ("github:alice")
// sets the author; without it the pack file's own author is used.
func packPublish(ctx context.Context, p market.Pack, contact string, out io.Writer) error {
	if contact != "" {
		c, err := market.ParseContact(contact)
		if err != nil {
			return err
		}
		p.Author = &c
	}
	if p.Author == nil {
		return efkerr.New("MARKET_PACK_INVALID", "author: required; pass --contact github:<login>, x:<handle>, website:<https://address> or email:<address> (it is public)")
	}
	p.EditKeySHA256 = "" // the relay writes it from the key
	if err := market.Validate(p); err != nil {
		return err
	}
	key, keyFile, created, err := packKey(p.ID)
	if err != nil {
		return efkerr.New("MARKET_PUBLISH_FAILED", "edit key: "+err.Error())
	}
	body, _ := json.Marshal(map[string]any{"pack": p, "edit_key": key})
	status, resp, err := packPost(ctx, RelayURL, body)
	if err != nil {
		return efkerr.New("MARKET_UNREACHABLE", RelayURL+": "+err.Error())
	}
	var r struct {
		PRURL     string `json:"pr_url"`
		Updated   bool   `json:"updated"`
		ErrorCode string `json:"error_code"`
		Message   string `json:"message"`
	}
	_ = json.Unmarshal(resp, &r)
	switch {
	case status == http.StatusOK && r.PRURL != "":
		return writeJSON(out, map[string]any{"pr_url": r.PRURL, "id": p.ID, "updated": r.Updated, "author": p.Author, "key_file": keyFile})
	case status == http.StatusForbidden && r.ErrorCode == "MARKET_KEY_MISMATCH":
		if created {
			forgetPackKey(keyFile, p.ID)
		}
		return efkerr.New("MARKET_KEY_MISMATCH", r.Message)
	case status == http.StatusBadRequest:
		if created {
			forgetPackKey(keyFile, p.ID)
		}
		return efkerr.New("MARKET_PACK_INVALID", "relay: "+r.Message)
	}
	msg := r.Message
	if msg == "" {
		msg = http.StatusText(status)
	}
	return efkerr.New("MARKET_PUBLISH_FAILED", fmt.Sprintf("relay HTTP %d: %s", status, msg))
}

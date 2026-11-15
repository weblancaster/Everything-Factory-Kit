package eventlog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

// Seal sets Prev and Hash. Hash covers every field except Hash.
// Data MUST come from json.Marshal of a typed payload so its bytes are stable.
func Seal(e *Event, prevHash string) error {
	e.Prev, e.Hash = prevHash, ""
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(b)
	e.Hash = hex.EncodeToString(sum[:])
	return nil
}

// VerifyLink reports whether e is sealed correctly after prevHash.
func VerifyLink(e Event, prevHash string) bool {
	want := e.Hash
	if e.Prev != prevHash || Seal(&e, prevHash) != nil {
		return false
	}
	return e.Hash == want
}

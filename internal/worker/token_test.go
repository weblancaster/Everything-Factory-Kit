package worker

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestMintToken(t *testing.T) {
	a, sa, err := MintToken()
	if err != nil {
		t.Fatal(err)
	}
	b, _, _ := MintToken()
	s := sha256.Sum256([]byte(a))
	if len(a) != 64 || a == b || sa != hex.EncodeToString(s[:]) || TokenSHA(a) != sa {
		t.Fatal(a, b, sa)
	}
}

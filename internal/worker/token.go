package worker

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
)

// MintToken returns a fresh per-run worker credential (32 random bytes, hex) and its sha256.
// Only the sha is recorded (claimed.worker_token_sha256); the token goes to the worker as
// EFK_WORKER_TOKEN and marks every CLI call it makes as an agent (never approves).
func MintToken() (token, sha string, err error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", "", err
	}
	token = hex.EncodeToString(b)
	return token, TokenSHA(token), nil
}

// TokenSHA is the hex sha256 of a worker token.
func TokenSHA(token string) string {
	s := sha256.Sum256([]byte(token))
	return hex.EncodeToString(s[:])
}

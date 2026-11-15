// Package eventlog is EFK's v3 append-only, hash-chained event log.
package eventlog

import (
	"encoding/json"
	"time"
)

type Actor struct {
	Kind    string `json:"kind"` // "human" | "agent" | "system"
	ID      string `json:"id"`
	Session string `json:"session"`
	// Model / Harness identify what is behind the caller (EFK_ACTOR_MODEL / EFK_ACTOR_HARNESS, M4b).
	Model   string `json:"model,omitempty"`
	Harness string `json:"harness,omitempty"`
}

type Event struct {
	V            int             `json:"v"` // 3
	Seq          uint64          `json:"seq"`
	TS           time.Time       `json:"ts"`
	Type         string          `json:"event"`
	StateVersion uint64          `json:"state_version"`
	Actor        Actor           `json:"actor"`
	OpID         string          `json:"op_id,omitempty"`
	Data         json.RawMessage `json:"data,omitempty"`
	Prev         string          `json:"prev"`
	Hash         string          `json:"hash"`
}

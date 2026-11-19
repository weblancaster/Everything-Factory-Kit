// Package pricing holds the embedded model price table and the cost function.
package pricing

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
)

//go:embed prices.json
var pricesJSON []byte

// Price is USD per 1M tokens.
type Price struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cache_read"`
	CacheWrite float64 `json:"cache_write"`
}

// Table is a dated price table.
type Table struct {
	ID     string           `json:"table"`
	Models map[string]Price `json:"models"`
}

// Usage is a token count for one run.
type Usage struct {
	InputTokens      int64
	OutputTokens     int64
	CacheReadTokens  int64
	CacheWriteTokens int64
}

var embedded = mustLoad(pricesJSON)

func mustLoad(b []byte) Table {
	t, err := Parse(b)
	if err != nil {
		panic(err)
	}
	return t
}

// Parse decodes and validates a price table.
func Parse(b []byte) (Table, error) {
	var t Table
	if err := json.Unmarshal(b, &t); err != nil {
		return Table{}, fmt.Errorf("pricing: parse table: %w", err)
	}
	if t.ID == "" {
		return Table{}, fmt.Errorf("pricing: table id is empty")
	}
	return t, nil
}

// Default returns the embedded table.
func Default() Table { return embedded }

// TableID is the id of the embedded table.
func TableID() string { return embedded.ID }

// Cost prices u with the embedded table. Unknown model returns nil (unpriced);
// a known model with zero tokens returns a pointer to 0.
func Cost(model string, u Usage) *float64 { return embedded.Cost(model, u) }

// Cost prices u with this table.
func (t Table) Cost(model string, u Usage) *float64 {
	p, ok := t.Models[model]
	if !ok {
		return nil
	}
	sum := float64(u.InputTokens)*p.Input +
		float64(u.OutputTokens)*p.Output +
		float64(u.CacheReadTokens)*p.CacheRead +
		float64(u.CacheWriteTokens)*p.CacheWrite
	c := math.Round(sum/1e6*1e6) / 1e6
	return &c
}

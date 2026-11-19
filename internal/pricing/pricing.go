// Package pricing estimates run cost from token counts using an embedded
// price table. Costs are estimates; unknown models yield nil, never 0.
package pricing

import (
	_ "embed"
	"encoding/json"
	"math"
)

//go:embed prices.json
var raw []byte

// Usage holds token counts for one run. Only counts, never content.
type Usage struct {
	In         int64 `json:"tokens_in"`
	Out        int64 `json:"tokens_out"`
	CacheRead  int64 `json:"cache_read"`
	CacheWrite int64 `json:"cache_write"`
}

// Price is USD per 1M tokens.
type Price struct {
	In         float64 `json:"in"`
	Out        float64 `json:"out"`
	CacheRead  float64 `json:"cache_read"`
	CacheWrite float64 `json:"cache_write"`
}

type table struct {
	ID     string           `json:"id"`
	Models map[string]Price `json:"models"`
}

var tbl = mustLoad()

func mustLoad() table {
	var t table
	if err := json.Unmarshal(raw, &t); err != nil || t.ID == "" {
		panic("pricing: invalid embedded prices.json")
	}
	return t
}

// TableID is the id of the embedded price table; show it next to any cost.
func TableID() string { return tbl.ID }

// Cost returns the estimated USD cost rounded to 6 decimals, or nil when the
// model is not in the table.
func Cost(model string, u Usage) *float64 {
	p, ok := tbl.Models[model]
	if !ok {
		return nil
	}
	v := float64(u.In)*p.In/1e6 + float64(u.Out)*p.Out/1e6 +
		float64(u.CacheRead)*p.CacheRead/1e6 + float64(u.CacheWrite)*p.CacheWrite/1e6
	v = math.Round(v*1e6) / 1e6
	return &v
}

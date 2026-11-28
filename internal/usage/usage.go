// Package usage reads a run's token usage from the harness usage file or the worker's result.json,
// and a Hermes run's tool and skill names from its session export, and normalizes them. Only
// counts, the model id and validated tool/skill names are kept; no text.
package usage

import (
	"encoding/json"
	"fmt"
	"regexp"
)

// Sources of a usage record.
const (
	SourceHarness = "harness"
	SourceResult  = "result"
	SourceNone    = "none"
)

// Record is the unified, validated usage of one run.
type Record struct {
	Model                                                        string
	InputTokens, OutputTokens, CacheReadTokens, CacheWriteTokens int64
	Source                                                       string
}

var modelRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$`)

func (r Record) validate() (Record, error) {
	for _, n := range []int64{r.InputTokens, r.OutputTokens, r.CacheReadTokens, r.CacheWriteTokens} {
		if n < 0 {
			return Record{}, fmt.Errorf("usage: negative token count")
		}
	}
	if r.Model != "" && !modelRE.MatchString(r.Model) {
		r.Model = "" // never persist free text from a usage source
	}
	return r, nil
}

type counters struct {
	Input      int64 `json:"input_tokens"`
	Output     int64 `json:"output_tokens"`
	CacheRead  int64 `json:"cache_read_tokens"`
	CacheWrite int64 `json:"cache_write_tokens"`
	Reasoning  int64 `json:"reasoning_tokens"`
}

// ParseHermes parses a `hermes -z --usage-file` report. Unknown fields are ignored. Counters come
// from total_including_auxiliary when it carries them; otherwise top-level counters plus the
// auxiliary block's counters (the grand total). estimated_cost_usd is ignored.
func ParseHermes(b []byte) (Record, error) {
	var d struct {
		counters
		Model string `json:"model"`
		Aux   *struct {
			counters
		} `json:"auxiliary"`
		Total *struct {
			counters
		} `json:"total_including_auxiliary"`
	}
	if err := json.Unmarshal(b, &d); err != nil {
		return Record{}, fmt.Errorf("usage: hermes file: %w", err)
	}
	c := d.counters
	switch {
	case d.Total != nil && (d.Total.Input != 0 || d.Total.Output != 0 || d.Total.CacheRead != 0 || d.Total.CacheWrite != 0 || d.Total.Reasoning != 0):
		c = d.Total.counters
	case d.Aux != nil:
		c.Input += d.Aux.Input
		c.Output += d.Aux.Output
		c.CacheRead += d.Aux.CacheRead
		c.CacheWrite += d.Aux.CacheWrite
		c.Reasoning += d.Aux.Reasoning
	}
	return Record{Model: d.Model, InputTokens: c.Input, OutputTokens: c.Output + c.Reasoning,
		CacheReadTokens: c.CacheRead, CacheWriteTokens: c.CacheWrite, Source: SourceHarness}.validate()
}

// ParseResult parses the result.json `usage` object ({input_tokens, output_tokens, cost_usd,
// source:"self"}). Its cost_usd is ignored (EFK reprices); the source is recorded as "result".
func ParseResult(raw json.RawMessage) (Record, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return Record{}, fmt.Errorf("usage: no result usage")
	}
	var d struct {
		counters
		Model string `json:"model"`
	}
	if err := json.Unmarshal(raw, &d); err != nil {
		return Record{}, fmt.Errorf("usage: result usage: %w", err)
	}
	return Record{Model: d.Model, InputTokens: d.Input, OutputTokens: d.Output + d.Reasoning,
		CacheReadTokens: d.CacheRead, CacheWriteTokens: d.CacheWrite, Source: SourceResult}.validate()
}

// Pick applies the precedence harness file > result.json usage > none. A source that is absent or
// invalid falls through to the next.
func Pick(harnessFile []byte, resultUsage json.RawMessage) Record {
	if len(harnessFile) > 0 {
		if r, err := ParseHermes(harnessFile); err == nil {
			return r
		}
	}
	if r, err := ParseResult(resultUsage); err == nil {
		return r
	}
	return Record{Source: SourceNone}
}

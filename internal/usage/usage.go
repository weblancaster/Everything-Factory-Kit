// Package usage reads a run's token usage from the harness usage file or the worker's result.json,
// and a Hermes run's tool and skill names from its session export, and normalizes them. Only
// counts, the model id and validated tool/skill names are kept; no text.
package usage

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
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

// ParseStreamUsage reads the usage of a run from the NDJSON stdout of a verified streaming harness
// (the redacted stream.ndjson, one event per LF-terminated line). Only counts and the model id are
// kept; the self-reported cost is ignored. A stream with no usable usage is an error, never a guess.
//
//   - antigravity: the last `result` event's result.usage only (input_tokens, output_tokens plus
//     thinking_tokens, cache_read_tokens). step_update usage is per step and is ignored.
//   - pi: the sum of message.usage over every message_end whose message.role is "assistant"
//     (input, output, cacheRead, cacheWrite); the model is the last assistant message's. Usage of
//     message_update (cumulative snapshots), turn_end and agent_end (repeated messages), nested
//     tool results, reasoning, totalTokens and cost is ignored.
func ParseStreamUsage(harnessID string, r io.Reader) (Record, error) {
	switch harnessID {
	case "antigravity":
		return parseAgyStream(r)
	case "pi":
		return parsePiStream(r)
	}
	return Record{}, fmt.Errorf("usage: no stream usage for harness %q", harnessID)
}

// eachLine calls f with every non-blank LF-terminated line of r (a CR is not a separator).
func eachLine(r io.Reader, f func([]byte) error) error {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		b, err := br.ReadBytes('\n')
		if t := bytes.TrimSpace(b); len(t) > 0 {
			if ferr := f(t); ferr != nil {
				return ferr
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func parseAgyStream(r io.Reader) (Record, error) {
	var last *Record
	err := eachLine(r, func(line []byte) error {
		var ev struct {
			Type   string          `json:"type"`
			Model  string          `json:"model"`
			Usage  json.RawMessage `json:"usage"`
			Result json.RawMessage `json:"result"`
		}
		if json.Unmarshal(line, &ev) != nil || ev.Type != "result" {
			return nil
		}
		usage, model := ev.Usage, ev.Model
		var res struct {
			Model string          `json:"model"`
			Usage json.RawMessage `json:"usage"`
		}
		if len(ev.Result) > 0 && json.Unmarshal(ev.Result, &res) == nil && len(res.Usage) > 0 {
			usage = res.Usage
			if res.Model != "" {
				model = res.Model
			}
		}
		if len(usage) == 0 || string(usage) == "null" {
			return nil
		}
		var u struct {
			Input      int64 `json:"input_tokens"`
			Output     int64 `json:"output_tokens"`
			Thinking   int64 `json:"thinking_tokens"`
			CacheRead  int64 `json:"cache_read_tokens"`
			CacheWrite int64 `json:"cache_write_tokens"`
		}
		if err := json.Unmarshal(usage, &u); err != nil {
			return fmt.Errorf("usage: agy result usage: %w", err)
		}
		rec, err := Record{Model: model, InputTokens: u.Input, OutputTokens: u.Output + u.Thinking,
			CacheReadTokens: u.CacheRead, CacheWriteTokens: u.CacheWrite, Source: SourceHarness}.validate()
		if err != nil {
			return err
		}
		last = &rec
		return nil
	})
	if err != nil {
		return Record{}, err
	}
	if last == nil {
		return Record{}, fmt.Errorf("usage: agy stream has no result usage")
	}
	return *last, nil
}

func parsePiStream(r io.Reader) (Record, error) {
	var sum Record
	n := 0
	err := eachLine(r, func(line []byte) error {
		var ev struct {
			Type    string `json:"type"`
			Message struct {
				Role  string          `json:"role"`
				Model string          `json:"model"`
				Usage json.RawMessage `json:"usage"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &ev) != nil || ev.Type != "message_end" || ev.Message.Role != "assistant" {
			return nil
		}
		if len(ev.Message.Usage) == 0 || string(ev.Message.Usage) == "null" {
			return nil
		}
		var u struct {
			Input      int64 `json:"input"`
			Output     int64 `json:"output"`
			CacheRead  int64 `json:"cacheRead"`
			CacheWrite int64 `json:"cacheWrite"`
		}
		if err := json.Unmarshal(ev.Message.Usage, &u); err != nil {
			return fmt.Errorf("usage: pi message usage: %w", err)
		}
		sum.InputTokens += u.Input
		sum.OutputTokens += u.Output
		sum.CacheReadTokens += u.CacheRead
		sum.CacheWriteTokens += u.CacheWrite
		if ev.Message.Model != "" {
			sum.Model = ev.Message.Model
		}
		n++
		return nil
	})
	if err != nil {
		return Record{}, err
	}
	if n == 0 {
		return Record{}, fmt.Errorf("usage: pi stream has no assistant message usage")
	}
	sum.Source = SourceHarness
	return sum.validate()
}

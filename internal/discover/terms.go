package discover

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"

	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
)

const (
	maxTerms      = 12
	maxIntentWord = 8
)

var packTerms = map[string][]string{
	"sdlc":      {"code review", "testing", "git"},
	"trading":   {"trading", "market data", "backtest"},
	"marketing": {"content", "social media", "seo"},
}

var stopwords = func() map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(`a an and are as at be by for from has have in into is it its of on or our that the their this to was we will with without you your all any can do does not no should must only than then them they very more most also each every per via`) {
		m[w] = true
	}
	return m
}()

// Terms derives the search terms: toolchain words from repoRoot, then pack words, then the most
// frequent intent words; deduped (first occurrence wins) and capped at 12.
func Terms(in interview.Intent, repoRoot string) []string {
	var all []string
	all = append(all, toolchainTerms(repoRoot)...)
	for _, p := range in.Packs {
		all = append(all, packTerms[p]...)
	}
	all = append(all, intentWords(in)...)
	seen := map[string]bool{}
	out := []string{}
	for _, t := range all {
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	if len(out) > maxTerms {
		out = out[:maxTerms]
	}
	return out
}

func toolchainTerms(root string) []string {
	exists := func(n string) bool { _, err := os.Stat(filepath.Join(root, n)); return err == nil }
	var out []string
	if exists("go.mod") {
		out = append(out, "go", "golang")
	}
	if b, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil {
		out = append(out, "javascript", "typescript")
		var pkg struct {
			Dependencies map[string]json.RawMessage `json:"dependencies"`
		}
		if json.Unmarshal(b, &pkg) == nil {
			for _, d := range []string{"react", "next"} {
				if _, ok := pkg.Dependencies[d]; ok {
					out = append(out, d)
				}
			}
		}
	}
	if exists("Cargo.toml") {
		out = append(out, "rust")
	}
	if exists("pyproject.toml") || exists("requirements.txt") {
		out = append(out, "python")
	}
	if exists("Dockerfile") {
		out = append(out, "docker")
	}
	if fi, err := os.Stat(filepath.Join(root, ".github", "workflows")); err == nil && fi.IsDir() {
		out = append(out, "github", "actions")
	}
	return out
}

// intentWords: goals + constraints, lowercased, split on non-letters, stopwords and words under
// 3 chars dropped; top 8 by frequency (ties by first appearance), emitted in first-appearance order.
func intentWords(in interview.Intent) []string {
	count := map[string]int{}
	first := map[string]int{}
	var order []string
	for _, s := range append(append([]string{}, in.Goals...), in.Constraints...) {
		for _, w := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) }) {
			if len([]rune(w)) < 3 || stopwords[w] {
				continue
			}
			if _, ok := first[w]; !ok {
				first[w] = len(order)
				order = append(order, w)
			}
			count[w]++
		}
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if count[a] != count[b] {
			return count[a] > count[b]
		}
		return first[a] < first[b]
	})
	if len(order) > maxIntentWord {
		order = order[:maxIntentWord]
	}
	sort.Slice(order, func(i, j int) bool { return first[order[i]] < first[order[j]] })
	return order
}

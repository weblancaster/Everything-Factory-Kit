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

// Term is one search term and where it came from: Class is toolchain, pack or intent.
type Term struct {
	Text  string
	Class string
}

const (
	classToolchain = "toolchain"
	classPack      = "pack"
	classIntent    = "intent"
)

var classWeight = map[string]int{classToolchain: 3, classPack: 2, classIntent: 1}

// ambiguousTerms are common English words; as toolchain terms they match only in a name.
var ambiguousTerms = map[string]bool{"go": true, "next": true, "actions": true}

// DomainsFor is the pack domains discover recommends for: the intent's packs (an older intent),
// else sdlc when root is in a git checkout (the same rule efk init --mode code applies), else none.
func DomainsFor(in interview.Intent, root string) []string {
	if len(in.Packs) > 0 {
		return in.Packs
	}
	for d := filepath.Clean(root); ; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, ".git")); err == nil {
			return []string{"sdlc"}
		}
		if filepath.Dir(d) == d {
			return nil
		}
	}
}

// Classified derives the search terms: toolchain words from repoRoot, then the words of the
// DomainsFor packs, then the most frequent intent words; deduped (first occurrence wins, keeping
// its class) and capped at 12.
func Classified(in interview.Intent, repoRoot string) []Term {
	var all []Term
	for _, t := range toolchainTerms(repoRoot) {
		all = append(all, Term{t, classToolchain})
	}
	for _, p := range DomainsFor(in, repoRoot) {
		for _, t := range packTerms[p] {
			all = append(all, Term{t, classPack})
		}
	}
	for _, t := range intentWords(in) {
		all = append(all, Term{t, classIntent})
	}
	seen := map[string]bool{}
	out := []Term{}
	for _, t := range all {
		if !seen[t.Text] {
			seen[t.Text] = true
			out = append(out, t)
		}
	}
	if len(out) > maxTerms {
		out = out[:maxTerms]
	}
	return out
}

// Terms is the texts of Classified.
func Terms(in interview.Intent, repoRoot string) []string {
	out := []string{}
	for _, t := range Classified(in, repoRoot) {
		out = append(out, t.Text)
	}
	return out
}

func termTexts(terms []Term) []string {
	out := make([]string, len(terms))
	for i, t := range terms {
		out[i] = t.Text
	}
	return out
}

// score returns the terms found as whole words in text (term order), their summed weights
// (toolchain 3, pack 2, intent 1) and whether the match is anchored: it has a toolchain term, or,
// when terms has no toolchain term at all, a pack term.
func score(terms []Term, text string) (matched []string, hits int, anchored bool) {
	return scoreFields(terms, text, "")
}

// scoreFields is score over a name and a description. Ambiguous toolchain words (go, next,
// actions) count only in name.
func scoreFields(terms []Term, name, desc string) (matched []string, hits int, anchored bool) {
	inName := map[string]bool{}
	for _, h := range termHits(termTexts(terms), name) {
		inName[h] = true
	}
	inDesc := map[string]bool{}
	if desc != "" {
		var ok []string
		for _, t := range terms {
			if !(t.Class == classToolchain && ambiguousTerms[t.Text]) {
				ok = append(ok, t.Text)
			}
		}
		for _, h := range termHits(ok, desc) {
			inDesc[h] = true
		}
	}
	hasToolchain := false
	for _, t := range terms {
		if t.Class == classToolchain {
			hasToolchain = true
		}
		if !inName[t.Text] && !inDesc[t.Text] {
			continue
		}
		matched = append(matched, t.Text)
		hits += classWeight[t.Class]
		if t.Class == classToolchain || t.Class == classPack {
			if t.Class == classToolchain {
				anchored = true
			}
		}
	}
	if !hasToolchain {
		for _, t := range terms {
			if t.Class == classPack && (inName[t.Text] || inDesc[t.Text]) {
				anchored = true
			}
		}
	}
	return matched, hits, anchored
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

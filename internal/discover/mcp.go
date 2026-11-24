package discover

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

const (
	mcpREADME   = "https://raw.githubusercontent.com/wong2/awesome-mcp-servers/main/README.md"
	mcpCache    = "mcp-official.md"
	mcpSection  = "## Official Servers"
	mcpSourceID = "mcpservers.org"
)

var (
	mcpBullet = regexp.MustCompile(`^- \*\*\[(?P<name>[^\]]+)\]\((?P<url>[^)]+)\)\*\*(?P<rest>.*)$`)
	mdImage   = regexp.MustCompile(`^!\[[^\]]*\]\([^)]*\)`)
	htmlTag   = regexp.MustCompile(`^<[^>]*>`)
	nonSlug   = regexp.MustCompile(`[^a-z0-9]+`)
)

type server struct{ name, url, desc string }

// parseOfficial reads the official-servers section of the awesome-mcp-servers README.
func parseOfficial(md string) (servers []server, found bool) {
	in := false
	for _, line := range strings.Split(md, "\n") {
		line = strings.TrimRight(line, "\r")
		switch {
		case strings.TrimSpace(line) == mcpSection:
			in, found = true, true
			continue
		case in && strings.HasPrefix(line, "## "):
			return servers, found
		case !in:
			continue
		}
		m := mcpBullet.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		servers = append(servers, server{name: m[1], url: m[2], desc: cleanDesc(m[3])})
	}
	return servers, found
}

// cleanDesc trims leading whitespace, badges/emoji and the first separator.
func cleanDesc(s string) string {
	for {
		t := strings.TrimLeftFunc(s, unicode.IsSpace)
		switch {
		case mdImage.MatchString(t):
			t = mdImage.ReplaceAllString(t, "")
		case htmlTag.MatchString(t):
			t = htmlTag.ReplaceAllString(t, "")
		default:
			if r := []rune(t); len(r) > 0 && r[0] > 127 && r[0] != '–' && r[0] != '—' && !unicode.IsLetter(r[0]) && !unicode.IsDigit(r[0]) {
				t = string(r[1:])
			} else if len(r) > 0 && r[0] > 127 && unicode.IsMark(r[0]) {
				t = string(r[1:])
			} else {
				s = t
				goto done
			}
		}
		s = t
	}
done:
	for _, sep := range []string{"-", "–", "—"} {
		if strings.HasPrefix(s, sep) {
			s = s[len(sep):]
			break
		}
	}
	return strings.TrimSpace(s)
}

func slug(s string) string {
	return strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(s), "-"), "-")
}

var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)

// wordsOf lowercases s and turns every run of characters other than a-z and 0-9 into one space.
func wordsOf(s string) string { return nonAlnum.ReplaceAllString(strings.ToLower(s), " ") }

// termHits returns the terms that occur as whole words in text. Both are lowercased and every run
// of characters other than a-z and 0-9 becomes one space first, so "code-review", "code_review"
// and "Code Review" all match the term "code review".
func termHits(terms []string, text string) []string {
	text = wordsOf(text)
	var hit []string
	for _, t := range terms {
		w := strings.TrimSpace(wordsOf(t))
		if w == "" {
			continue
		}
		if regexp.MustCompile(`(^|[^a-z0-9])` + regexp.QuoteMeta(w) + `($|[^a-z0-9])`).MatchString(text) {
			hit = append(hit, t)
		}
	}
	return hit
}

// officialServers loads the official-servers section (24 h cache, then network).
func officialServers(ctx context.Context, env Env) ([]server, error) {
	body, ok := env.cached(mcpCache)
	if !ok {
		b, err := env.fetch(ctx, mcpREADME)
		if err != nil {
			return nil, err
		}
		if _, found := parseOfficial(string(b)); !found {
			return nil, fmt.Errorf("parse: no official servers section")
		}
		env.store(mcpCache, b)
		body = b
	}
	servers, found := parseOfficial(string(body))
	if !found {
		return nil, fmt.Errorf("parse: no official servers section")
	}
	return servers, nil
}

// OfficialMCP returns the first official server whose slug(name) equals s (README order).
func OfficialMCP(ctx context.Context, env Env, s string) (name, url string, ok bool, err error) {
	servers, err := officialServers(ctx, env)
	if err != nil {
		return "", "", false, err
	}
	for _, sv := range servers {
		if slug(sv.name) == s {
			return sv.name, sv.url, true, nil
		}
	}
	return "", "", false, nil
}

// MCP returns the official MCP servers whose name or description is anchored on the toolchain
// (or a pack when no toolchain is detected).
func MCP(ctx context.Context, terms []Term, env Env) ([]Rec, []Skip) {
	servers, err := officialServers(ctx, env)
	if err != nil {
		return nil, []Skip{{mcpSourceID, err.Error()}}
	}
	var out []Rec
	for _, s := range servers {
		hit, hits, anchored := scoreFields(terms, s.name, s.desc)
		if !anchored {
			continue
		}
		why := s.desc
		if why == "" {
			why = "official MCP server"
		}
		out = append(out, Rec{
			ID: "mcp:" + slug(s.name), Kind: "mcp", Name: s.name, Source: mcpSourceID + ":" + s.url,
			Install: strp("efk kit add mcp:" + slug(s.name) + " --command <bin>"),
			Why:     fmt.Sprintf("%s (matches: %s)", why, strings.Join(hit, ", ")),
			Hits:    hits, Type: "mcp", Trust: "official",
		})
	}
	return out, nil
}

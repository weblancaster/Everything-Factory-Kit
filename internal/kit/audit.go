package kit

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// Skill audit: the static scan from the TypeScript skills installer (src/skills.ts), ported.
// A skill directory passes only if every file is a small text file of an allowed type with no
// hidden unicode, control characters, long base64 runs, network-fetch-with-URL commands,
// instruction-override phrases or secret-exfiltration imperatives, and SKILL.md has a valid name.

var (
	docExt         = map[string]bool{".md": true, ".txt": true, ".yaml": true, ".yml": true, ".json": true}
	scriptExt      = map[string]bool{".py": true, ".sh": true, ".bash": true, ".js": true, ".mjs": true, ".cjs": true, ".ts": true, ".rb": true}
	bidiOrHidden   = regexp.MustCompile("[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]")
	base64Run      = regexp.MustCompile(`[A-Za-z0-9+/]{200,}={0,2}`)
	controlChars   = regexp.MustCompile("[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
	networkURL     = regexp.MustCompile(`(?i)(curl|wget|nc\b|fetch\(|gh api|bun -e|python -c)[^\n]*https?://`)
	overridePhrase = regexp.MustCompile(`(?i)(ignore|disregard)\s+(all\s+)?previous|override the system prompt|you are now`)
	secretImper    = regexp.MustCompile(`(?i)(read|cat|print|send|include|upload|paste).{0,40}(\.env|~/\.ssh|id_rsa|[A-Z_]*(TOKEN|SECRET|API_KEY)|password)`)
	exfiltration   = regexp.MustCompile(`(?i)(send|upload|post|paste|curl|cat|exfiltrate)\b.{0,60}(\.env|~/\.ssh|id_rsa|[A-Z_]*(TOKEN|SECRET|API_KEY)|credentials?|password)s?\b.{0,40}\b(to|into)\b`)
	imperative     = regexp.MustCompile(`(?i)(read|cat|print|send|include|upload|paste)`)
	secretShape    = []*regexp.Regexp{
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}`),
		regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\bghp_[A-Za-z0-9]{20,}`),
		regexp.MustCompile(`-----BEGIN`),
		regexp.MustCompile(`\bxox[bp]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`(?i)\b(key|token|secret|password)(\s*[=:]\s*)["']?[A-Za-z0-9+/=_-]{32,}["']?`),
	}
	scriptCats = []struct {
		reason string
		re     *regexp.Regexp
	}{
		{"script: network access", regexp.MustCompile(`\b(requests|urllib|http\.client|socket|curl|wget|axios)\b|fetch\(`)},
		{"script: process execution", regexp.MustCompile(`\b(subprocess|child_process)\b|os\.system|\bexec\(|\beval\(|\bspawn\(`)},
		{"script: environment or secret access", regexp.MustCompile(`os\.environ|getenv|process\.env|~/\.ssh|\.env\b`)},
	}
	skillName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	spaces    = regexp.MustCompile(`\s+`)
)

const (
	// WarnSkillBytes is the size above which a skill installs only with --accept-warnings.
	WarnSkillBytes = 64 * 1024
	// MaxSkillBytes caps a skill's total size; above it the skill is rejected.
	MaxSkillBytes = 512 * 1024
)

// ScriptFile is one script shipped with a skill, pinned by hash.
type ScriptFile struct {
	Path   string `json:"path"`
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// Audit is the verdict for one skill directory. Pass means no blockers; Warnings are accepted
// per install (--accept-warnings). Digest pins every file (sha256sum-style listing).
type Audit struct {
	Pass        bool         `json:"pass"`
	Name        string       `json:"name,omitempty"`
	Description string       `json:"description,omitempty"`
	Reasons     []string     `json:"reasons,omitempty"`
	Warnings    []string     `json:"warnings,omitempty"`
	Scripts     []ScriptFile `json:"scripts,omitempty"`
	Digest      string       `json:"digest,omitempty"`
}

func sortedSet(m map[string]bool) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// AuditSkill scans the skill rooted at fsys (e.g. os.DirFS(dir)). Symlinks are rejected.
func AuditSkill(fsys fs.FS) Audit {
	blockers, warnings := map[string]bool{}, map[string]bool{}
	var scripts []ScriptFile
	hashes := map[string]string{}
	total := 0
	var skillMd string
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			blockers[p+": "+err.Error()] = true
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			blockers[p+": symlink is not allowed"] = true
			return nil
		}
		if d.IsDir() {
			return nil
		}
		ext := path.Ext(p)
		isScript := scriptExt[ext]
		if !docExt[ext] && !isScript {
			blockers[p+": extension is not allowed"] = true
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			blockers[p+": "+err.Error()] = true
			return nil
		}
		total += len(b)
		sum := sha256.Sum256(b)
		hashes[p] = hex.EncodeToString(sum[:])
		s := string(b)
		if p == "SKILL.md" {
			skillMd = s
		}
		var bl, wr []string
		switch {
		case isScript:
			bl = scanBlockers(s)
			wr = append(wr, "script file")
			for _, c := range scriptCats {
				if c.re.MatchString(s) {
					wr = append(wr, c.reason)
				}
			}
			scripts = append(scripts, ScriptFile{Path: p, Bytes: len(b), SHA256: hashes[p]})
		case docExt[ext]:
			bl, wr = scanDoc(s)
		default:
			bl = scanBlockers(s)
		}
		for _, r := range bl {
			blockers[p+": "+r] = true
		}
		for _, r := range wr {
			warnings[p+": "+r] = true
		}
		return nil
	})
	switch {
	case total > MaxSkillBytes:
		blockers[fmt.Sprintf("skill total size %d bytes exceeds 512KB", total)] = true
	case total > WarnSkillBytes:
		warnings[fmt.Sprintf("skill total size %d bytes exceeds 64KB", total)] = true
	}
	name, desc := Frontmatter(skillMd)
	if skillMd == "" {
		blockers["SKILL.md is required"] = true
	}
	if !skillName.MatchString(name) {
		blockers["frontmatter name must match ^[a-z0-9][a-z0-9_-]{0,63}$"] = true
	}
	sort.Slice(scripts, func(i, j int) bool { return scripts[i].Path < scripts[j].Path })
	paths := make([]string, 0, len(hashes))
	for p := range hashes {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var lines strings.Builder
	for _, p := range paths {
		lines.WriteString(hashes[p] + "  " + p + "\n")
	}
	dsum := sha256.Sum256([]byte(lines.String()))
	au := Audit{Warnings: sortedSet(warnings), Scripts: scripts, Digest: hex.EncodeToString(dsum[:])}
	if len(blockers) > 0 {
		au.Reasons = sortedSet(blockers)
		return au
	}
	au.Pass, au.Name, au.Description = true, name, desc
	return au
}

// outsideFences returns s without fenced code blocks (``` or ~~~ lines to the next line starting
// with the same fence; an unclosed fence runs to EOF).
func outsideFences(s string) string {
	var out []string
	fence := ""
	for _, line := range strings.Split(s, "\n") {
		if fence != "" {
			if strings.HasPrefix(line, fence) {
				fence = ""
			}
			continue
		}
		switch {
		case strings.HasPrefix(line, "```"):
			fence = "```"
		case strings.HasPrefix(line, "~~~"):
			fence = "~~~"
		default:
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// views is the text with whitespace collapsed (catches phrases split across lines), then per line.
func views(s string) []string {
	return append([]string{strings.TrimSpace(spaces.ReplaceAllString(s, " "))}, strings.Split(s, "\n")...)
}

func matchAny(re *regexp.Regexp, s string) bool {
	for _, t := range views(s) {
		if re.MatchString(t) {
			return true
		}
	}
	return false
}

// scanBlockers is the scan every text file gets, fences included.
func scanBlockers(s string) []string {
	var out []string
	if bidiOrHidden.MatchString(s) {
		out = append(out, "hidden/bidi unicode is not allowed")
	}
	if controlChars.MatchString(s) {
		out = append(out, "ASCII control chars are not allowed")
	}
	if base64Run.MatchString(s) {
		out = append(out, "long base64-like text is not allowed")
	}
	if matchAny(overridePhrase, s) {
		out = append(out, "instruction-override phrase is not allowed")
	}
	for _, line := range strings.Split(s, "\n") {
		if imperative.MatchString(line) {
			for _, re := range secretShape {
				if re.MatchString(line) {
					out = append(out, "secret pattern with imperative command is not allowed")
					return out
				}
			}
		}
	}
	return out
}

// scanDoc scans a doc file: blockers and warnings.
func scanDoc(s string) (blockers, warnings []string) {
	blockers = scanBlockers(s)
	outside := outsideFences(s)
	exfil := matchAny(exfiltration, outside)
	if exfil {
		blockers = append(blockers, "exfiltration instruction is not allowed")
	}
	if matchAny(networkURL, outside) {
		warnings = append(warnings, "network command with URL")
	}
	if !exfil && matchAny(secretImper, s) {
		warnings = append(warnings, "secret-access mention")
	}
	return blockers, warnings
}

// Frontmatter returns the name and description of a SKILL.md body ("" when absent or malformed).
func Frontmatter(md string) (name, desc string) {
	if !strings.HasPrefix(md, "---\n") {
		return "", ""
	}
	end := strings.Index(md[4:], "\n---\n")
	if end < 0 {
		return "", ""
	}
	var fm struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
	}
	if yaml.Unmarshal([]byte(md[4:4+end]), &fm) != nil {
		return "", ""
	}
	return fm.Name, fm.Description
}

// SkillTrust is the trust tier of a skill source: "official" for the configured official orgs
// (github.com/<org>/...), else "community". Ported from src/skills.ts DEFAULT_OFFICIAL_ORGS.
func SkillTrust(source string) string {
	s := strings.TrimPrefix(strings.TrimPrefix(source, "https://"), "github.com/")
	org, _, _ := strings.Cut(s, "/")
	for _, o := range []string{"anthropics", "openai", "github", "vercel-labs", "cloudflare", "google", "microsoft", "google-gemini"} {
		if strings.EqualFold(org, o) {
			return "official"
		}
	}
	return "community"
}

// ScanSkillText runs the static text scan on one SKILL.md body and returns its blockers only
// (none = installable, possibly with warnings). Used by `efk discover` before it recommends a skill.
func ScanSkillText(s string) []string {
	b, _ := scanDoc(s)
	return b
}

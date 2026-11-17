package kit

import (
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
	allowedExt     = map[string]bool{".md": true, ".txt": true, ".yaml": true, ".yml": true, ".json": true}
	bidiOrHidden   = regexp.MustCompile("[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]")
	base64Run      = regexp.MustCompile(`[A-Za-z0-9+/]{200,}={0,2}`)
	controlChars   = regexp.MustCompile("[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
	networkURL     = regexp.MustCompile(`(?i)(curl|wget|nc\b|fetch\(|gh api|bun -e|python -c)[^\n]*https?://`)
	overridePhrase = regexp.MustCompile(`(?i)(ignore|disregard)\s+(all\s+)?previous|override the system prompt|you are now`)
	secretImper    = regexp.MustCompile(`(?i)(read|cat|print|send|include|upload|paste).{0,40}(\.env|~/\.ssh|id_rsa|[A-Z_]*(TOKEN|SECRET|API_KEY)|password)`)
	imperative     = regexp.MustCompile(`(?i)(read|cat|print|send|include|upload|paste)`)
	secretShape    = []*regexp.Regexp{
		regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{16,}`),
		regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\bghp_[A-Za-z0-9]{20,}`),
		regexp.MustCompile(`-----BEGIN`),
		regexp.MustCompile(`\bxox[bp]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`(?i)\b(key|token|secret|password)(\s*[=:]\s*)["']?[A-Za-z0-9+/=_-]{32,}["']?`),
	}
	skillName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	spaces    = regexp.MustCompile(`\s+`)
)

// MaxSkillBytes caps a skill's total size.
const MaxSkillBytes = 64 * 1024

// Audit is the verdict for one skill directory.
type Audit struct {
	Pass        bool     `json:"pass"`
	Name        string   `json:"name,omitempty"`
	Description string   `json:"description,omitempty"`
	Reasons     []string `json:"reasons,omitempty"`
}

// AuditSkill scans the skill rooted at fsys (e.g. os.DirFS(dir)). Symlinks are rejected.
func AuditSkill(fsys fs.FS) Audit {
	seen := map[string]bool{}
	var reasons []string
	add := func(r string) {
		if !seen[r] {
			seen[r] = true
			reasons = append(reasons, r)
		}
	}
	total := 0
	var skillMd string
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			add(p + ": " + err.Error())
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			add(p + ": symlink is not allowed")
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if !allowedExt[path.Ext(p)] {
			add(p + ": extension is not allowed")
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			add(p + ": " + err.Error())
			return nil
		}
		total += len(b)
		s := string(b)
		if p == "SKILL.md" {
			skillMd = s
		}
		for _, r := range scanText(s) {
			add(p + ": " + r)
		}
		return nil
	})
	if total > MaxSkillBytes {
		add(fmt.Sprintf("skill total size %d bytes exceeds 64KB", total))
	}
	name, desc := Frontmatter(skillMd)
	if skillMd == "" {
		add("SKILL.md is required")
	}
	if !skillName.MatchString(name) {
		add("frontmatter name must match ^[a-z0-9][a-z0-9_-]{0,63}$")
	}
	if len(reasons) > 0 {
		sort.Strings(reasons)
		return Audit{Reasons: reasons}
	}
	return Audit{Pass: true, Name: name, Description: desc}
}

func scanText(s string) []string {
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
	// Whole text with whitespace collapsed (catches phrases split across lines), then per line.
	for _, t := range append([]string{strings.TrimSpace(spaces.ReplaceAllString(s, " "))}, strings.Split(s, "\n")...) {
		if networkURL.MatchString(t) {
			out = append(out, "network command with URL is not allowed")
		}
		if overridePhrase.MatchString(t) {
			out = append(out, "instruction-override phrase is not allowed")
		}
		if secretImper.MatchString(t) {
			out = append(out, "secret-access instruction is not allowed")
		}
	}
	for _, line := range strings.Split(s, "\n") {
		if imperative.MatchString(line) {
			for _, re := range secretShape {
				if re.MatchString(line) {
					out = append(out, "secret pattern with imperative command is not allowed")
					break
				}
			}
		}
	}
	return out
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

// ScanSkillText runs the static text scan on one SKILL.md body and returns the reasons it fails
// (none = clean). Used by `efk discover` before it recommends a skill.
func ScanSkillText(s string) []string { return scanText(s) }

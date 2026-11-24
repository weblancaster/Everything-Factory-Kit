package discover

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
)

func TestResolveSkill(t *testing.T) {
	md := func(n string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte("---\nname: " + n + "\ndescription: d\n---\n")}
	}
	cases := []struct {
		name  string
		id    string // "" = pdf
		files fstest.MapFS
		want  string
		err   error
	}{
		{"root", "", fstest.MapFS{"SKILL.md": md("pdf")}, ".", nil},
		{"skills dir first", "", fstest.MapFS{"skills/pdf/SKILL.md": md("pdf"), "pdf/SKILL.md": md("pdf")}, "skills/pdf", nil},
		{"id dir before the root", "", fstest.MapFS{"SKILL.md": md("pdf"), "pdf/SKILL.md": md("pdf")}, "pdf", nil},
		{"depth scan by name", "", fstest.MapFS{"other/pdf/SKILL.md": md("notpdf"), "docs/x/SKILL.md": md("pdf")}, "docs/x", nil},
		{"folder name alone never wins", "", fstest.MapFS{"skills/pdf/SKILL.md": md("other")}, "", errSkillMissing},
		{"any depth", "", fstest.MapFS{"a/b/c/d/SKILL.md": md("pdf")}, "a/b/c/d", nil},
		{"plugins layout", "", fstest.MapFS{"plugins/p/skills/pdf/SKILL.md": md("pdf")}, "plugins/p/skills/pdf", nil},
		{"renamed directory", "", fstest.MapFS{"skills/x/SKILL.md": md("pdf")}, "skills/x", nil},
		{"skills/<id> beside a nested copy", "", fstest.MapFS{"skills/pdf/SKILL.md": md("pdf"), "packaging/mcp/skills/pdf/SKILL.md": md("pdf")}, "skills/pdf", nil},
		{"fewest segments first", "", fstest.MapFS{"x/y/pdf/SKILL.md": md("pdf"), "a/b/c/pdf/SKILL.md": md("pdf")}, "x/y/pdf", nil},
		{"byte order among equals", "", fstest.MapFS{"b/x/SKILL.md": md("pdf"), "a/y/SKILL.md": md("pdf")}, "a/y", nil},
		{"only deprecated", "", fstest.MapFS{"deprecated/pdf/SKILL.md": md("pdf")}, "", errSkillDeprecated},
		{"deprecated in any case", "", fstest.MapFS{"Deprecated/pdf/SKILL.md": md("pdf")}, "", errSkillDeprecated},
		{"deprecated higher up", "", fstest.MapFS{"skills/deprecated/old/pdf/SKILL.md": md("pdf")}, "", errSkillDeprecated},
		{"deprecated beside another", "", fstest.MapFS{"deprecated/pdf/SKILL.md": md("pdf"), "other/pdf/SKILL.md": md("pdf")}, "other/pdf", nil},
		{"deprecated and a name mismatch", "", fstest.MapFS{"deprecated/pdf/SKILL.md": md("pdf"), "skills/pdf/SKILL.md": md("other")}, "", errSkillDeprecated},
		{"directory named deprecated", "deprecated", fstest.MapFS{"skills/deprecated/SKILL.md": md("deprecated")}, "skills/deprecated", nil},
		{"no match", "", fstest.MapFS{"skills/other/SKILL.md": md("other"), "README.md": &fstest.MapFile{Data: []byte("x")}}, "", errSkillMissing},
		{"empty", "", fstest.MapFS{}, "", errSkillMissing},
	}
	for _, c := range cases {
		id := c.id
		if id == "" {
			id = "pdf"
		}
		got, err := ResolveSkill(c.files, id)
		if got != c.want || !errors.Is(err, c.err) {
			t.Errorf("%s: got %q, %v; want %q, %v", c.name, got, err, c.want, c.err)
		}
	}
}

type tarEnt struct {
	name, body string
	typ        byte
	link       string
}

func mkTar(t *testing.T, ents []tarEnt) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range ents {
		typ := e.typ
		if typ == 0 {
			typ = tar.TypeReg
		}
		h := &tar.Header{Name: e.name, Typeflag: typ, Mode: 0o644, Linkname: e.link}
		if typ == tar.TypeReg {
			h.Size = int64(len(e.body))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if typ == tar.TypeReg {
			_, _ = tw.Write([]byte(e.body))
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

func fetchEnv(arc []byte) Env {
	return Env{
		LsRemote: func(context.Context, string) (string, error) { return strings.Repeat("a", 40) + "\tHEAD\n", nil },
		Archive:  func(context.Context, string) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(arc)), nil },
	}
}

const okMD = "---\nname: pdf\ndescription: Work with PDFs.\n---\n# pdf\n"

func TestFetchSkillOK(t *testing.T) {
	p := "skills-" + strings.Repeat("a", 40) + "/"
	arc := mkTar(t, []tarEnt{{name: p, typ: tar.TypeDir}, {name: p + "skills/pdf/", typ: tar.TypeDir},
		{name: p + "skills/pdf/SKILL.md", body: okMD}, {name: p + "skills/pdf/references/", typ: tar.TypeDir},
		{name: p + "skills/pdf/references/x.md", body: "x"}, {name: p + "README.md", body: "r"}})
	b, err := FetchSkill(context.Background(), fetchEnv(arc), "anthropics", "skills", "pdf")
	if err != nil || !b.Audit.Pass || b.Dir != "skills/pdf" || len(b.Files) != 2 {
		t.Fatalf("%v %+v", err, b)
	}
	if b.Source != "anthropics/skills@"+strings.Repeat("a", 40)+":skills/pdf" {
		t.Fatal(b.Source)
	}
}

func TestFetchSkillTarSafety(t *testing.T) {
	p := "r-x/"
	arc := mkTar(t, []tarEnt{{name: p + "skills/pdf/SKILL.md", body: okMD}, {name: p + "../../evil.md", body: "e"},
		{name: "/abs.md", body: "e"}, {name: p + "skills/pdf/../../../e.md", body: "e"}})
	b, err := FetchSkill(context.Background(), fetchEnv(arc), "o", "r", "pdf")
	if err != nil || b.Audit.Pass || len(b.Files) != 1 {
		t.Fatalf("%v %+v", err, b)
	}
	arc = mkTar(t, []tarEnt{{name: p + "skills/pdf/SKILL.md", body: okMD}, {name: p + "skills/pdf/l", typ: tar.TypeLink, link: "x"}})
	b, err = FetchSkill(context.Background(), fetchEnv(arc), "o", "r", "pdf")
	if err != nil || b.Audit.Pass {
		t.Fatalf("hardlink passed: %v %+v", err, b)
	}
}

func TestFetchSkillFailures(t *testing.T) {
	code := func(err error) string {
		var e *efkerr.Error
		if err != nil && errors.As(err, &e) {
			return e.Code
		}
		return ""
	}
	good := mkTar(t, []tarEnt{{name: "r/skills/pdf/SKILL.md", body: okMD}})
	env := fetchEnv(good)
	env.LsRemote = func(context.Context, string) (string, error) { return "nothex\tHEAD", nil }
	if _, err := FetchSkill(context.Background(), env, "o", "r", "pdf"); code(err) != "KIT_FETCH_FAILED" {
		t.Fatal(err)
	}
	if _, err := FetchSkill(context.Background(), fetchEnv(good), "o", "r", "other"); code(err) != "KIT_FETCH_FAILED" || !strings.Contains(err.Error(), "aaaaaaa") {
		t.Fatal(err)
	}
	dep := mkTar(t, []tarEnt{{name: "r/deprecated/pdf/SKILL.md", body: okMD}})
	if _, err := FetchSkill(context.Background(), fetchEnv(dep), "o", "r", "pdf"); code(err) != "KIT_FETCH_FAILED" || !strings.Contains(err.Error(), "skill pdf is only under deprecated/ in r@aaaaaaa") {
		t.Fatal(err)
	}
	var many []tarEnt
	for i := 0; i < 5001; i++ {
		many = append(many, tarEnt{name: "r/f" + strconv.Itoa(i)})
	}
	if _, err := FetchSkill(context.Background(), fetchEnv(mkTar(t, many)), "o", "r", "pdf"); code(err) != "KIT_FETCH_FAILED" || !strings.Contains(err.Error(), "too large") {
		t.Fatal(err)
	}
	big := fetchEnv(nil)
	big.Archive = func(context.Context, string) (io.ReadCloser, error) {
		return io.NopCloser(io.LimitReader(zeros{}, maxArchiveGz+10)), nil
	}
	if _, err := FetchSkill(context.Background(), big, "o", "r", "pdf"); code(err) != "KIT_FETCH_FAILED" {
		t.Fatal(err)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// bigTar is a valid tar.gz (a few hundred KB) whose single file is over the tar byte cap.
func bigTar(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz, err := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(gz)
	size := int64(maxArchiveTar + 1024)
	if err := tw.WriteHeader(&tar.Header{Name: "r/big.md", Typeflag: tar.TypeReg, Mode: 0o644, Size: size}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.CopyN(tw, zeros{}, size); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// Every size-cap failure of readArchive is the one errArchiveTooLarge (KIT_FETCH_FAILED, "archive
// too large"), so a caller can tell it from a download or format failure.
func TestReadArchiveTooLarge(t *testing.T) {
	var dirs, files []tarEnt
	for i := 0; i <= maxEntries; i++ {
		dirs = append(dirs, tarEnt{name: "r/d" + strconv.Itoa(i) + "/", typ: tar.TypeDir})
	}
	for i := 0; i <= maxRegular; i++ {
		files = append(files, tarEnt{name: "r/f" + strconv.Itoa(i)})
	}
	cases := []struct {
		name string
		body func() io.Reader
		slow bool
	}{
		{"gzip bytes", func() io.Reader { return io.LimitReader(zeros{}, maxArchiveGz+10) }, false},
		{"entries", func() io.Reader { return bytes.NewReader(mkTar(t, dirs)) }, false},
		{"files", func() io.Reader { return bytes.NewReader(mkTar(t, files)) }, false},
		{"tar bytes", func() io.Reader { return bytes.NewReader(bigTar(t)) }, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if c.slow && testing.Short() {
				t.Skip("builds a 100 MB tar stream")
			}
			_, err := readArchive(c.body())
			var e *efkerr.Error
			if !errors.Is(err, errArchiveTooLarge) || !errors.As(err, &e) || e.Code != "KIT_FETCH_FAILED" || e.Message != "archive too large" {
				t.Fatalf("%v", err)
			}
		})
	}
	good := mkTar(t, []tarEnt{{name: "r/skills/pdf/SKILL.md", body: okMD}})
	for name, body := range map[string][]byte{"not gzip": []byte("plain text"), "truncated": good[:len(good)/2]} {
		if _, err := readArchive(bytes.NewReader(body)); err == nil || errors.Is(err, errArchiveTooLarge) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

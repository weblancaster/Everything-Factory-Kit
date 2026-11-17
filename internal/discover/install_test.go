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
		files fstest.MapFS
		want  string
		ok    bool
	}{
		{"root", fstest.MapFS{"SKILL.md": md("pdf")}, ".", true},
		{"skills dir first", fstest.MapFS{"skills/pdf/SKILL.md": md("pdf"), "pdf/SKILL.md": md("pdf")}, "skills/pdf", true},
		{"depth scan by name", fstest.MapFS{"other/pdf/SKILL.md": md("notpdf"), "docs/x/SKILL.md": md("pdf")}, "docs/x", true},
		{"folder name alone never wins", fstest.MapFS{"skills/pdf/SKILL.md": md("other")}, "", false},
		{"too deep", fstest.MapFS{"a/b/c/d/SKILL.md": md("pdf")}, "", false},
	}
	for _, c := range cases {
		got, ok := ResolveSkill(c.files, "pdf")
		if got != c.want || ok != c.ok {
			t.Errorf("%s: got %q %v", c.name, got, ok)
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

package discover

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// repoCacheFile is the cache file of a repo's SKILL.md files: skills-repo- and the first 16 hex
// digits of the sha256 of the lowercase "<owner>/<repo>".
func repoCacheFile(repo string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(repo)))
	return "skills-repo-" + hex.EncodeToString(sum[:])[:16] + ".json"
}

// A repo's archive is requested at most once per run and cached for 24 h. Only a repo over a size
// cap is cached as such (it stays over the cap); a failed download is tried again on the next run.
func TestSkillRepoCache(t *testing.T) {
	ctx := context.Background()
	const repo = "anthropics/skills"
	md := func(id string) string { return skillMD(id, "Code review for changes.") }
	good := map[string]string{
		"skills/code-review/SKILL.md":      md("code-review"),
		"skills/code-review-lite/SKILL.md": md("code-review-lite"),
		"README.md":                        "# skills\n",
	}
	// Two candidates in one repo; the second names it in another case.
	two := searchJSON(hit(repo, "code-review", 900), hit("Anthropics/Skills", "code-review-lite", 100))
	one := searchJSON(hit(repo, "code-review", 900))
	setup := func(t *testing.T, search string, body []byte) (*fakeArchives, Env) {
		t.Helper()
		src := &fakeSrc{pages: map[string]string{
			skillsOfficialURL:               fixture(t, "official.html"),
			skillsSearchURL + "code+review": search,
		}}
		arcs := &fakeArchives{pages: map[string][]byte{headURL(repo): body}}
		return arcs, skillEnv(t, src, arcs)
	}
	cacheFile := func(t *testing.T, env Env) (tooLarge bool, skillMD map[string]string, found bool) {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(env.CacheDir, repoCacheFile(repo)))
		if errors.Is(err, os.ErrNotExist) {
			return false, nil, false
		} else if err != nil {
			t.Fatal(err)
		}
		var f struct {
			TooLarge bool              `json:"too_large"`
			SkillMD  map[string]string `json:"skill_md"`
		}
		if err := json.Unmarshal(b, &f); err != nil {
			t.Fatal(err)
		}
		return f.TooLarge, f.SkillMD, true
	}

	t.Run("once per run", func(t *testing.T) {
		arcs, env := setup(t, two, repoTar(t, good))
		res := Skills(ctx, pk("code review"), env) // CacheDir "": only the run's memo avoids a second request
		if len(res.Recs) != 2 || res.Failed != 0 || res.Unresolved != 0 || arcs.calls[headURL(repo)] != 1 || arcs.total() != 1 {
			t.Fatalf("%+v %v", res, arcs.calls)
		}
	})

	t.Run("cached for 24 h", func(t *testing.T) {
		arcs, env := setup(t, two, repoTar(t, good))
		env.CacheDir = t.TempDir()
		for run := 1; run <= 2; run++ {
			if res := Skills(ctx, pk("code review"), env); len(res.Recs) != 2 || res.Unresolved != 0 {
				t.Fatalf("run %d: %+v", run, res)
			}
		}
		if arcs.total() != 1 {
			t.Fatalf("the second run asked again: %v", arcs.calls)
		}
		tooLarge, md, found := cacheFile(t, env)
		if !found || tooLarge || len(md) != 2 || md["skills/code-review/SKILL.md"] == "" || md["skills/code-review-lite/SKILL.md"] == "" {
			t.Fatalf("cache file: found=%v too_large=%v skill_md=%v", found, tooLarge, md)
		}
		env.Now = func() time.Time { return time.Now().Add(25 * time.Hour) }
		if res := Skills(ctx, pk("code review"), env); len(res.Recs) != 2 || arcs.total() != 2 {
			t.Fatalf("an expired cache was not refetched: %+v %v", res, arcs.calls)
		}
	})

	t.Run("over the cap", func(t *testing.T) {
		arcs, env := setup(t, one, make([]byte, maxArchiveGz+10))
		env.CacheDir = t.TempDir()
		for run := 1; run <= 2; run++ {
			if res := Skills(ctx, pk("code review"), env); len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 1 {
				t.Fatalf("run %d: %+v", run, res)
			}
		}
		if arcs.total() != 1 {
			t.Fatalf("a repo over the cap was requested again: %v", arcs.calls)
		}
		if tooLarge, _, found := cacheFile(t, env); !found || !tooLarge {
			t.Fatalf("cache file: found=%v too_large=%v", found, tooLarge)
		}
	})

	t.Run("damaged cache file", func(t *testing.T) {
		arcs, env := setup(t, one, repoTar(t, good))
		env.CacheDir = t.TempDir()
		file := filepath.Join(env.CacheDir, repoCacheFile(repo))
		// Keys that are not valid paths are ignored (an fs.FS walk over them never ends); the rest
		// of the file is used and no archive is requested. The skill sits where only the directory
		// scan finds it, so ResolveSkill walks the files.
		body, err := json.Marshal(map[string]any{"too_large": false, "skill_md": map[string]string{
			"/abs/SKILL.md": md("code-review"), "../up/SKILL.md": md("code-review"), "a//b/SKILL.md": md("code-review"),
			"./a/SKILL.md": md("code-review"), "a/../b/SKILL.md": md("code-review"),
			"plugins/p/skills/review/SKILL.md": md("code-review"),
		}})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, body, 0o644); err != nil {
			t.Fatal(err)
		}
		res := Skills(ctx, pk("code review"), env)
		if len(res.Recs) != 1 || res.Recs[0].dir != "plugins/p/skills/review" || res.Unresolved != 0 || arcs.total() != 0 {
			t.Fatalf("%+v %v", res, arcs.calls)
		}
		// A file that is not JSON is replaced from the archive.
		if err := os.WriteFile(file, []byte("{not json"), 0o644); err != nil {
			t.Fatal(err)
		}
		res = Skills(ctx, pk("code review"), env)
		if _, md, found := cacheFile(t, env); len(res.Recs) != 1 || arcs.total() != 1 || !found || len(md) != 2 {
			t.Fatalf("%+v %v %v", res, arcs.calls, md)
		}
	})

	for _, c := range []struct {
		name string
		fail func(*fakeArchives)
	}{
		{"HTTP 500", func(a *fakeArchives) { a.errs = map[string]error{headURL(repo): errors.New("HTTP 500")} }},
		{"corrupt gzip", func(a *fakeArchives) { a.pages[headURL(repo)] = []byte("not a gzip stream") }},
	} {
		t.Run("failed download "+c.name, func(t *testing.T) {
			arcs, env := setup(t, two, repoTar(t, good))
			c.fail(arcs)
			env.CacheDir = t.TempDir()
			for run := 1; run <= 2; run++ {
				if res := Skills(ctx, pk("code review"), env); len(res.Recs) != 0 || res.Failed != 0 || res.Unresolved != 2 {
					t.Fatalf("run %d: %+v", run, res)
				}
			}
			if arcs.total() != 2 { // one request per run, not one per candidate, and none skipped by the cache
				t.Fatalf("%v", arcs.calls)
			}
			if _, _, found := cacheFile(t, env); found {
				t.Fatal("a failed download was cached")
			}
		})
	}
}

// A skills.sh source that is not a plain <owner>/<repo> is never put into a codeload URL, and
// `efk kit add` could not install it either; it counts as unresolved without a request.
func TestSkillsMalformedSource(t *testing.T) {
	var hs []string
	for i, src := range []string{"anthropics/skills/extra", "anthropics/skills?ref=x", "anthropics/sk ills", "anthropics", "anthropics/", "anthropics/../x"} {
		hs = append(hs, hit(src, "code-review", 100-i))
	}
	f := &fakeSrc{pages: map[string]string{
		skillsOfficialURL:               fixture(t, "official.html"),
		skillsSearchURL + "code+review": searchJSON(hs...),
	}}
	arcs := &fakeArchives{}
	res := Skills(context.Background(), pk("code review"), skillEnv(t, f, arcs))
	if len(res.Recs) != 0 || res.Unresolved != len(hs) || arcs.total() != 0 {
		t.Fatalf("%+v %v", res, arcs.calls)
	}
}

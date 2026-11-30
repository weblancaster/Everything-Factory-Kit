package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// efk apply refuses a reserved name in env_allow and records nothing (AC-W7-5).
func TestApplyRefusesReservedEnv(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("apply", Apply(reg))
	_ = os.MkdirAll(".factory", 0o755)
	_ = os.WriteFile(".factory/efk.yaml", []byte("roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, LD_PRELOAD]}\n"), 0o644)
	c, _, e := run(t, nil, "apply")
	if c == 0 || !strings.Contains(e, `"error_code":"ENV_ALLOW_RESERVED"`) || !strings.Contains(e, "LD_PRELOAD is reserved (LD_*: ") {
		t.Fatalf("%d %s", c, e)
	}
	if b, _ := store.Open(".factory", store.Options{}).Board(context.Background()); b.ConfigSHA256 != "" {
		t.Fatalf("applied %s", b.ConfigSHA256)
	}
}

// efk config check refuses a reserved name (AC-W7-5).
func TestConfigCheckRefusesReservedEnv(t *testing.T) {
	setup(t, strings.Replace(cfgV1, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, GIT_SSH_COMMAND]\n", 1))
	c, _, e := run(t, nil, "config", "check")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "GIT_SSH_COMMAND is reserved (GIT_SSH_COMMAND: ") {
		t.Fatalf("%d %s", c, e)
	}
}

// efk config schema --json is strict like config set: it still exits 0 (the form shows the error),
// but valid is false and error carries ENV_ALLOW_RESERVED with the entry's reason (AC-W7-5).
func TestConfigSchemaRefusesReservedEnv(t *testing.T) {
	setup(t, strings.Replace(cfgV1, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, NODE_OPTIONS]\n", 1))
	c, out, e := run(t, nil, "config", "schema", "--json")
	var r struct {
		Valid bool   `json:"valid"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil || c != 0 || r.Valid ||
		!strings.Contains(r.Error, "ENV_ALLOW_RESERVED") || !strings.Contains(r.Error, "NODE_OPTIONS is reserved (NODE_OPTIONS: ") {
		t.Fatalf("%d %s %s (%v)", c, out, e, err)
	}
}

// efk config set refuses a new reserved name, and refuses an edit of an unrelated key while
// efk.yaml still lists one; efk.yaml is untouched both times (AC-W7-5).
func TestConfigSetRefusesReservedEnv(t *testing.T) {
	setup(t, cfgSet)
	old := configStdin
	defer func() { configStdin = old }()
	withReserved := strings.Replace(cfgSet, "    model: openai/gpt-5.3-codex\n", "    model: openai/gpt-5.3-codex\n    env_allow: [PATH, NODE_OPTIONS]\n", 1)
	configStdin = strings.NewReader(withReserved)
	before := readCfg(t)
	c, _, e := run(t, nil, "config", "set", "--yaml", "-")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "NODE_OPTIONS is reserved (NODE_OPTIONS: ") || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
	writeCfg(t, withReserved)
	before = readCfg(t)
	c, _, e = run(t, nil, "config", "set", "limits.max_workers", "2")
	if c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" || !strings.Contains(e, "in efk.yaml first (efk config set refuses any edit while one is listed)") || !bytes.Equal(before, readCfg(t)) {
		t.Fatalf("%d %s", c, e)
	}
}

// softLoadFactory builds a factory an older efk applied: file is written as .factory/efk.yaml and
// applied is recorded as the applied baseline, the way `efk apply` did before ENV_ALLOW_RESERVED
// existed. The two differ after the names left efk.yaml and before efk apply recorded that.
func softLoadFactory(t *testing.T, file, applied string) {
	t.Helper()
	_ = os.MkdirAll(".factory", 0o755)
	if err := os.WriteFile(".factory/efk.yaml", []byte(file), 0o644); err != nil {
		t.Fatal(err)
	}
	old, err := config.Parse("efk.yaml", []byte(applied), config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	sha, err := eventlog.Blobs{Dir: filepath.Join(".factory", "blobs", "sha256")}.Put(config.SafetyBlob(old))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "t"}}, func(tx *store.Tx) error {
		_, err := tx.Emit("config_applied", eventlog.ConfigData{ConfigSHA256: sha, Changes: 1})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	_ = s.Close(ctx)
}

// A factory an older efk applied lists reserved names in both .factory/efk.yaml and the applied
// baseline. It keeps working (owner decision D-1): efk next drops the names and warns once per
// normalized name, only when it spawns a worker; overview, diagnostics and upgrade check succeed
// (upgrade check warns); efk apply and efk config check refuse (AC-W7-4, AC-W7-6).
func TestReservedEnvSoftLoad(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	for v, f := range map[string]VerbFunc{"next": Next(reg), "overview": Overview(reg), "apply": Apply(reg), "config": Config(reg)} {
		Register(v, f)
	}
	rec := fakeHarness(t, "pi")
	cfg := "roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, GH_TOKEN, EFK_FAKE, gh_token]}\n"
	softLoadFactory(t, cfg, cfg)
	t.Setenv("GH_TOKEN", "ghp-secret")
	t.Setenv("EFK_FAKE", "spoof")
	if c, out, e := run(t, nil, "next", "--role", "engineer"); c != 0 || e != "" {
		t.Fatalf("empty poll: %d %s %s", c, out, e)
	}
	queue(t, "t1")
	c, out, e := run(t, nil, "next", "--role", "engineer")
	if c != 0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if n := strings.Count(e, "ENV_ALLOW_RESERVED: "); n != 2 ||
		!strings.Contains(e, "ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN not passed to the worker (GH_*: ") ||
		!strings.Contains(e, "ENV_ALLOW_RESERVED: roles.engineer.env_allow: EFK_FAKE not passed to the worker (EFK_*: ") ||
		!strings.Contains(e, "; make sure efk.yaml no longer lists it, then run efk apply\n") {
		t.Fatalf("stderr: %s", e)
	}
	env, _ := os.ReadFile(rec + ".env")
	if strings.Contains(string(env), "ghp-secret") || strings.Contains(string(env), "EFK_FAKE") || !strings.Contains(string(env), "EFK_RUN_ID=") {
		t.Fatalf("env %s", env)
	}
	if c, out, e := run(t, nil, "overview", "--json"); c != 0 {
		t.Fatalf("overview: %d %s %s", c, out, e)
	}
	want(t, RunDiagnostics(".factory", reg), "config", diagOK)
	root, _ := os.Getwd()
	c, r, raw := runUpgrade(t, writeReg(t, root))
	if c != 0 || r.Status != "warn" || r.Factories[0].Verdict != "warn" ||
		r.Factories[0].Detail != "ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN, roles.engineer.env_allow: EFK_FAKE, roles.engineer.env_allow: gh_token; remove them from efk.yaml, then efk apply" {
		t.Fatalf("upgrade check: %d %s", c, raw)
	}
	for _, args := range [][]string{{"apply"}, {"config", "check"}} {
		if c, _, e := run(t, nil, args...); c == 0 || errCode(e) != "ENV_ALLOW_RESERVED" {
			t.Fatalf("%v: %d %s", args, c, e)
		}
	}
}

// Two roles allowlist reserved names, GH_TOKEN in both and in two spellings in the first: the
// daemon says each (role, upper-cased name) once, roles in id order, names in allowlist order,
// spelled as first written.
const daemonSoftCfg = "roles:\n" +
	"  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, GH_TOKEN, EFK_FAKE, gh_token]}\n" +
	"  qa: {harness: pi, model: a/b, env_allow: [PATH, HOME, ld_preload, GH_TOKEN]}\n"

var daemonWarned = []string{
	"ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN not passed to the worker (GH_*: ",
	"ENV_ALLOW_RESERVED: roles.engineer.env_allow: EFK_FAKE not passed to the worker (EFK_*: ",
	"ENV_ALLOW_RESERVED: roles.qa.env_allow: ld_preload not passed to the worker (LD_*: ",
	"ENV_ALLOW_RESERVED: roles.qa.env_allow: GH_TOKEN not passed to the worker (GH_*: ",
}

// warnedLines fails unless s is exactly one line per prefix, in order, each starting with its prefix
// (the text up to the table's reason) and ending with the contract's remediation. s == "" is no lines.
func warnedLines(t *testing.T, s string, prefixes ...string) {
	t.Helper()
	var lines []string
	if s != "" {
		lines = strings.Split(strings.TrimSuffix(s, "\n"), "\n")
	}
	ok := len(lines) == len(prefixes)
	for i := 0; ok && i < len(lines); i++ {
		ok = strings.HasPrefix(lines[i], prefixes[i]) && strings.HasSuffix(lines[i], "); make sure efk.yaml no longer lists it, then run efk apply")
	}
	if !ok {
		t.Fatalf("want %d ENV_ALLOW_RESERVED lines starting %q, got %d:\n%s", len(prefixes), prefixes, len(lines), s)
	}
}

// A daemon runs `efk next` in process and drops its stderr, so before this a daemon-run factory
// printed no ENV_ALLOW_RESERVED line at all, though owner decision D-1 promises "one warning line
// per name". The daemon now writes the line itself, on its own stderr (a service appends that to
// .factory/daemon.log): once per role and upper-cased name per daemon process, on the first tick
// that loads the applied config, never again on the ticks after it, and again after a restart.
// `efk daemon --once` on the soft-load factory (names in efk.yaml and the applied baseline) also
// pins that the daemon loads it tolerantly: a strict load fails the first tick with ENV_ALLOW_RESERVED.
func TestDaemonWarnsReservedEnvOncePerName(t *testing.T) {
	t.Chdir(t.TempDir())
	reg := effect.NewRegistry()
	Register("daemon", Daemon(reg))
	softLoadFactory(t, daemonSoftCfg, daemonSoftCfg)
	c, out, e := run(t, nil, "daemon", "--once")
	if c != 0 {
		t.Fatalf("daemon --once: %d %s %s", c, out, e)
	}
	warnedLines(t, e, daemonWarned...)
	if strings.Contains(out, "ENV_ALLOW_RESERVED") {
		t.Fatalf("the warning belongs on stderr; the JSON log on stdout has it: %s", out)
	}

	// One daemon value: tick 1 says it, ticks 2 and 3 stay quiet.
	var logs, errs bytes.Buffer
	d := floorDaemon(t, reg, &logs)
	d.errw = &errs
	for i := 1; i <= 3; i++ {
		errs.Reset()
		if err := d.tick(context.Background()); err != nil {
			t.Fatalf("tick %d: %v", i, err)
		}
		if i == 1 {
			warnedLines(t, errs.String(), daemonWarned...)
		} else if errs.Len() != 0 {
			t.Fatalf("tick %d repeated the warning: %s", i, errs.String())
		}
	}
	if strings.Contains(logs.String(), "ENV_ALLOW_RESERVED") {
		t.Fatalf("the warning belongs on stderr; the JSON log has it: %s", logs.String())
	}

	// A restarted daemon is a new process: it says it once more.
	d = floorDaemon(t, reg, &logs)
	d.errw = &errs
	errs.Reset()
	if err := d.tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	warnedLines(t, errs.String(), daemonWarned...)
}

// env_allow is a safety key: the runtime value, and so the set of names worker.Env drops, is the
// applied baseline's. The daemon therefore warns from the applied config, not from efk.yaml: names
// left in the applied baseline are still dropped after efk.yaml was cleaned and before efk apply
// ran, and names only in efk.yaml are passed to no worker (efk config check reports those).
func TestDaemonReservedEnvWarningReadsTheAppliedBaseline(t *testing.T) {
	clean := "roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME]}\n"
	dirty := "roles:\n  engineer: {harness: pi, model: a/b, env_allow: [PATH, HOME, GH_TOKEN]}\n"
	for _, tc := range []struct {
		name, file, applied string
		want                []string
	}{
		{"only the applied baseline lists a name", clean, dirty, []string{"ENV_ALLOW_RESERVED: roles.engineer.env_allow: GH_TOKEN not passed to the worker (GH_*: "}},
		{"only efk.yaml lists a name", dirty, clean, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			Register("daemon", Daemon(effect.NewRegistry()))
			softLoadFactory(t, tc.file, tc.applied)
			c, out, e := run(t, nil, "daemon", "--once")
			if c != 0 {
				t.Fatalf("daemon --once: %d %s %s", c, out, e)
			}
			warnedLines(t, e, tc.want...)
		})
	}
}

// Roles are warned about in id order, whatever order the map yields. Ten roles added in reverse
// order, so an unsorted loop essentially never comes out sorted (a rotation of them never does, a
// shuffle one time in 3.6 million).
func TestDaemonReservedEnvWarningRolesGoInIDOrder(t *testing.T) {
	applied := &config.Config{Roles: map[string]config.Role{}}
	var want []string
	for _, id := range []string{"j", "i", "h", "g", "f", "e", "d", "c", "b", "a"} {
		applied.Roles[id] = config.Role{EnvAllow: []string{"LD_X"}}
	}
	for _, id := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"} {
		want = append(want, "ENV_ALLOW_RESERVED: roles."+id+".env_allow: LD_X not passed to the worker (LD_*: ")
	}
	var logs, errs bytes.Buffer
	d := floorDaemon(t, effect.NewRegistry(), &logs)
	d.errw = &errs
	d.warnReservedEnv(applied)
	warnedLines(t, errs.String(), want...)
}

// The dedupe set is guarded by the daemon's mutex, which also keeps each line whole in the
// writer: with limits.max_workers above 1 the daemon runs worker goroutines beside its tick. Run
// with -race, which `make test` does. A daemon value built without an errw (the unit tests' struct
// literals) writes nothing and does not panic.
func TestDaemonReservedEnvWarningIsSafeAcrossGoroutines(t *testing.T) {
	applied, err := config.Parse("efk.yaml", []byte(daemonSoftCfg), config.Options{})
	if err != nil {
		t.Fatal(err)
	}
	var logs, errs bytes.Buffer
	floorDaemon(t, effect.NewRegistry(), &logs).warnReservedEnv(applied) // no errw: nothing to write to, no panic
	d := floorDaemon(t, effect.NewRegistry(), &logs)
	d.errw = &errs
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d.warnReservedEnv(applied)
		}()
	}
	wg.Wait()
	warnedLines(t, errs.String(), daemonWarned...)
}

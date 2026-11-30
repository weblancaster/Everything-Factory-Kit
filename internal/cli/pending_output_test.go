package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

// humanCLI is a caller with no worker credential at all.
var humanCLI = map[string]string{"EFK_RUN_ID": unset, "EFK_WORKER_TOKEN": unset, "EFK_MODEL": ""}

// outputVerbs registers the verbs the output tests use besides folderFactory's.
func outputVerbs(reg *effect.Registry) {
	Register("reject", Reject(reg))
	Register("task", TaskAdd(reg))
}

// heldTask plans <planID>.s1 of workflow wf in the current folder factory and runs the daemon
// until its output is held (verified_pass).
func heldTask(t *testing.T, planID, wf string) board.Task {
	t.Helper()
	id := addWorkflowTask(t, planID, wf)
	for i := 0; i < 4 && task(t, id).Status != board.StatusVerifiedPass; i++ {
		daemonOnce(t)
	}
	tk := task(t, id)
	if tk.Status != board.StatusVerifiedPass {
		t.Fatalf("not held: %+v", tk)
	}
	return tk
}

// pendingList is `efk pending` as id → item.
func pendingList(t *testing.T) map[string]map[string]any {
	t.Helper()
	c, out, e := run(t, humanCLI, "pending")
	if c != 0 {
		t.Fatal(e)
	}
	items := map[string]map[string]any{}
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		var it map[string]any
		if json.Unmarshal([]byte(line), &it) == nil {
			items[it["id"].(string)] = it
		}
	}
	return items
}

func jsonMap(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("%v: %q", err, s)
	}
	return m
}

// AC-1: a folder factory's verified_pass is listed as output:<task>, with what it approves and a
// token binding the task, its attempt, its run folder and the verified hash.
func TestPendingListsHeldOutput(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	rel := "outputs/scan/" + filepath.Base(tk.Workspace)
	items := pendingList(t)
	it := items["output:"+tk.TaskID]
	want := "approve output " + rel + " (verified " + tk.VerifiedSHA[:7] + ")"
	if len(items) != 1 || it == nil || it["what"] != want || it["task_id"] != tk.TaskID {
		t.Fatalf("%v", items)
	}
	if c := fmt.Sprintf("output:%s:%d:%s:%s", tk.TaskID, tk.Attempt, rel, tk.VerifiedSHA); it["token"] != approve.Token([]byte(c)) {
		t.Fatalf("token %v does not bind %q", it["token"], c)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// Only a folder factory's verified PRODUCE tasks are outputs; an output's approval effect is never
// an effect: item, even when an interrupted approval left it proposed.
func TestOutputItemsFolderOnly(t *testing.T) {
	b := board.New()
	sha := strings.Repeat("a", 64)
	b.Tasks["p.a"] = &board.Task{TaskID: "p.a", Status: board.StatusVerifiedPass, Attempt: 1, VerifiedSHA: sha, Workspace: "/f/outputs/misc/20261125T150405Z-p.a"}
	b.Tasks["p.plan-review"] = &board.Task{TaskID: "p.plan-review", Stage: "PLAN_REVIEW", Status: board.StatusVerifiedPass}
	b.Tasks["ask-x.plan"] = &board.Task{TaskID: "ask-x.plan", Stage: "PLAN", Status: board.StatusVerifiedPass}
	b.Tasks["p.b"] = &board.Task{TaskID: "p.b", Status: board.StatusQueued}
	b.Tasks["p.c"] = &board.Task{TaskID: "p.c", Status: board.StatusReleased}
	ids := func(items []pendingItem) []string {
		var out []string
		for _, it := range items {
			out = append(out, it.ID)
		}
		return out
	}
	folder := &config.Config{Mode: config.ModeFolder}
	if got := ids(pendingItems(b, nil, folder, nil, eventlog.Blobs{})); !slices.Equal(got, []string{"output:p.a"}) {
		t.Fatalf("%v", got)
	}
	for _, applied := range []*config.Config{nil, {}, {Mode: config.ModeCode}} {
		if got := ids(pendingItems(b, nil, applied, nil, eventlog.Blobs{})); len(got) != 0 {
			t.Fatalf("mode %+v: %v", applied, got)
		}
	}
	b.Effects["output-p.a-a1"] = &board.Effect{EffectID: "output-p.a-a1", Kind: OutputKind, TaskID: "p.a", Status: board.EffectProposed, NeedsYes: true, RequiresHuman: true}
	if got := ids(pendingItems(b, nil, folder, nil, eventlog.Blobs{})); !slices.Equal(got, []string{"output:p.a"}) {
		t.Fatalf("%v", got)
	}
}

// AC-2: approving an output needs the human's valid token, exactly like an effect approval: the
// same refusals for a missing or stale token, a worker, an agent's --justify and a non-terminal
// caller without --quote. Nothing is recorded until a valid yes.
func TestApproveOutputRefusals(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	o := "output:" + tk.TaskID
	tok := token(t, o)
	for _, c := range []struct {
		name string
		env  map[string]string
		args []string
		tty  bool
		code string
		msg  string
	}{
		{"no token", humanCLI, nil, true, "APPROVAL_CONFIRM_REQUIRED", ""},
		{"wrong token", humanCLI, []string{"--confirm", "deadbeef"}, true, "APPROVAL_STALE", ""},
		{"worker run id", workerEnv, []string{"--confirm", tok, "--quote", "yes"}, true, "APPROVAL_FROM_WORKER", ""},
		{"worker token", map[string]string{"EFK_RUN_ID": unset, "EFK_WORKER_TOKEN": "w"}, []string{"--confirm", tok, "--via", "app"}, true, "APPROVAL_FROM_WORKER", ""},
		{"agent justify", workerEnv, []string{"--justify", why}, true, "APPROVAL_FROM_WORKER", "never with --justify"},
		{"human justify", humanCLI, []string{"--justify", why}, true, "USAGE", ""},
		{"no terminal, no quote", humanCLI, []string{"--confirm", tok}, false, "APPROVAL_QUOTE_REQUIRED", ""},
		{"app and quote", humanCLI, []string{"--confirm", tok, "--via", "app", "--quote", "y"}, true, "USAGE", ""},
	} {
		withTTY(t, c.tty)
		if code, out, e := run(t, c.env, append([]string{"approve", o}, c.args...)...); code == 0 || !strings.Contains(e, `"error_code":"`+c.code+`"`) || !strings.Contains(e, c.msg) {
			t.Errorf("%s: %d %s %s", c.name, code, out, e)
		}
	}
	if c, _, e := run(t, humanCLI, "approve", "effect:output-"+tk.TaskID+"-a1", "--confirm", tok); c == 0 || !strings.Contains(e, "EFFECT_UNKNOWN") {
		t.Errorf("effect path: %d %s", c, e)
	}
	if c, _, e := run(t, humanCLI, "approve", "output:"); c != 2 || !strings.Contains(e, "USAGE") {
		t.Errorf("bare output: %d %s", c, e)
	}
	if got := task(t, tk.TaskID); got.Status != board.StatusVerifiedPass || len(boardOf(t).Effects) != 0 || exists(filepath.Join("outputs", "scan", "latest")) {
		t.Fatalf("recorded without a yes: %+v %v", got, boardOf(t).Effects)
	}
	// A yes relayed from chat carries the human's words.
	withTTY(t, false)
	c, out, e := run(t, humanCLI, "approve", o, "--confirm", tok, "--quote", "ship it")
	if c != 0 || jsonMap(t, out)["approved_via"] != "chat" {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if a := lastApproval(t, "effect_approved"); a.ApprovedVia != "chat" || a.Quote != "ship it" || a.Confirm != tok {
		t.Fatalf("%+v", a)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// AC-3: a run folder edited after verify (a changed file, or a new one) is OUTPUT_CHANGED and not
// released; put back as verify saw it, by content not time, it approves.
func TestApproveOutputChangedAfterVerify(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	o := "output:" + tk.TaskID
	tok := token(t, o)
	out := filepath.Join(tk.Workspace, "out.txt")
	extra := filepath.Join(tk.Workspace, "extra.txt")
	for name, edit := range map[string]func(){
		"edited file": func() { _ = os.WriteFile(out, []byte("edited\n"), 0o644) },
		"new file":    func() { _ = os.WriteFile(out, []byte("done\n"), 0o644); _ = os.WriteFile(extra, nil, 0o644) },
	} {
		edit()
		c, _, e := run(t, humanCLI, "approve", o, "--confirm", tok)
		if c == 0 || !strings.Contains(e, `"error_code":"OUTPUT_CHANGED"`) {
			t.Fatalf("%s: %d %s", name, c, e)
		}
		if got := task(t, tk.TaskID); got.Status != board.StatusVerifiedPass || len(boardOf(t).Effects) != 0 || exists(filepath.Join("outputs", "scan", "latest")) {
			t.Fatalf("%s: released anyway: %+v", name, got)
		}
		if token(t, o) != tok {
			t.Fatalf("%s: the item changed", name)
		}
		_ = os.Remove(extra)
	}
	_ = os.WriteFile(out, []byte("done\n"), 0o644)
	future := time.Now().Add(time.Hour)
	_ = os.Chtimes(out, future, future)
	if c, res, e := run(t, humanCLI, "approve", o, "--confirm", tok); c != 0 || jsonMap(t, res)["status"] != board.StatusReleased {
		t.Fatalf("%d %s %s", c, res, e)
	}
}

// A run folder, or the workflow folder above it, swapped for a link, even to the same files, is no
// run folder: RUN_FOLDER_INVALID, and nothing is recorded.
func TestApproveOutputRunFolderSwapped(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	for _, swap := range []string{"run folder", "workflow folder"} {
		tk := heldTask(t, strings.ReplaceAll(swap, " ", "-"), "scan")
		o := "output:" + tk.TaskID
		tok := token(t, o)
		dir := tk.Workspace
		if swap == "workflow folder" {
			dir = filepath.Dir(tk.Workspace)
		}
		moved := dir + ".moved"
		if err := os.Rename(dir, moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(moved, dir); err != nil {
			t.Fatal(err)
		}
		if c, _, e := run(t, humanCLI, "approve", o, "--confirm", tok); c == 0 || !strings.Contains(e, `"error_code":"RUN_FOLDER_INVALID"`) {
			t.Fatalf("%s: %d %s", swap, c, e)
		}
		if got := task(t, tk.TaskID); got.Status != board.StatusVerifiedPass || len(boardOf(t).Effects) != 0 || exists(filepath.Join(moved, "latest")) {
			t.Fatalf("%s: %+v %v", swap, got, boardOf(t).Effects)
		}
		_ = os.Remove(dir)
		if err := os.Rename(moved, dir); err != nil {
			t.Fatal(err)
		}
	}
}

// A rejection carries the applied retries.max_attempts: with 1, the first rejection leaves the
// task blocked_human.
func TestRejectOutputHonoursMaxAttempts(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "retries:\n  max_attempts: 1\n")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	if c, out, e := run(t, humanCLI, "reject", "output:"+tk.TaskID); c != 0 || jsonMap(t, out)["status"] != board.StatusBlockedHuman {
		t.Fatalf("%d %s %s", c, out, e)
	}
	if got := task(t, tk.TaskID); got.Status != board.StatusBlockedHuman || got.LastError != board.OutputRejected {
		t.Fatalf("%+v", got)
	}
}

// An approval releases the task through the existing effect events (no new event type), points
// outputs/<workflow>/latest at the run folder, and leaves nothing to approve; `efk task show`
// reports the output, that it is latest, and when it was released. No git runs.
func TestApproveOutputReleases(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	id, o, dir := tk.TaskID, "output:"+tk.TaskID, filepath.Base(tk.Workspace)
	rel := "outputs/scan/" + dir
	c, out, e := run(t, humanCLI, "approve", o, "--confirm", token(t, o))
	if c != 0 {
		t.Fatal(c, e)
	}
	res := jsonMap(t, out)
	if res["approved"] != o || res["task_id"] != id || res["status"] != board.StatusReleased || res["output"] != rel ||
		res["latest"] != "outputs/scan/latest" || res["latest_form"] != "link" || res["approved_via"] != "tty" {
		t.Fatalf("%v", res)
	}
	b := boardOf(t)
	ef := b.Effects["output-"+id+"-a1"]
	if b.Tasks[id].Status != board.StatusReleased || ef == nil || ef.Kind != OutputKind || ef.Status != board.EffectExecuted ||
		ef.TaskID != id || ef.Output != rel || !ef.NeedsYes || !ef.RequiresHuman || ef.ApprovedVia != "tty" || len(b.Effects) != 1 {
		t.Fatalf("%+v %+v", b.Tasks[id], b.Effects)
	}
	var types []string
	for _, ev := range events(t) {
		if !eventlog.IsKnown(ev.Type) {
			t.Fatalf("unknown event type %s", ev.Type)
		}
		if strings.HasPrefix(ev.Type, "effect_") {
			types = append(types, ev.Type)
			var d eventlog.EffectData
			_ = json.Unmarshal(ev.Data, &d)
			if ev.Type != "effect_approved" && d.Output != rel {
				t.Errorf("%s output %q", ev.Type, d.Output)
			}
		}
	}
	if !slices.Equal(types, []string{"effect_proposed", "effect_approved", "effect_executed"}) {
		t.Fatalf("%v", types)
	}
	if l, err := os.Readlink(filepath.Join("outputs", "scan", "latest")); err != nil || l != dir {
		t.Fatalf("latest %q %v", l, err)
	}
	if got, err := os.ReadFile(filepath.Join("outputs", "scan", "latest", "out.txt")); err != nil || string(got) != "done\n" {
		t.Fatalf("%q %v", got, err)
	}
	if items := pendingList(t); len(items) != 0 {
		t.Fatalf("still pending: %v", items)
	}
	if c, _, e := run(t, humanCLI, "approve", o, "--confirm", "deadbeef"); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") {
		t.Fatalf("second approval: %d %s", c, e)
	}
	c, out, e = run(t, nil, "task", "show", id)
	show := jsonMap(t, out)
	if c != 0 || show["status"] != board.StatusReleased || show["output"] != rel || show["latest"] != true || show["released_at"] == nil {
		t.Fatalf("%d %s %s", c, out, e)
	}
	daemonOnce(t)
	if task(t, id).Status != board.StatusReleased || git.n() != 0 {
		t.Fatalf("%+v %v", task(t, id), git.list())
	}
}

var feedbackBlockRe = regexp.MustCompile(`(?s)<efk-data source="human-feedback" nonce="([0-9a-f]{12})">\n(.*)\n</efk-data nonce="([0-9a-f]{12})">`)

// AC-5: `efk reject output:<task>` fails the task with OUTPUT_REJECTED; the daemon redoes it in
// the same run folder (a new attempt, held and listed again with a new token), and the next
// rejection at retries.max_attempts (2) leaves it blocked_human. Workers cannot reject.
func TestRejectOutputRetries(t *testing.T) {
	reg, git := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	id := addWorkflowTask(t, "w", "scan")
	var logs bytes.Buffer
	d := &daemon{e: &cfgEnv{dir: ".factory", reg: reg}, reg: reg, out: &logs, timeout: time.Minute,
		skip: map[string]string{}, busy: map[string]int{}, waiting: map[string]bool{}}
	until := func(status string, attempt int) board.Task {
		t.Helper()
		for i := 0; i < 6; i++ {
			if tk := task(t, id); tk.Status == status && tk.Attempt == attempt {
				break
			}
			tickWait(t, d)
		}
		tk := task(t, id)
		if tk.Status != status || tk.Attempt != attempt {
			t.Fatalf("want %s attempt %d: %+v\n%s", status, attempt, tk, logs.String())
		}
		return tk
	}
	first := until(board.StatusVerifiedPass, 1)
	tickWait(t, d) // the tick that holds it
	o := "output:" + id
	tok := token(t, o)
	if c, _, e := run(t, workerEnv, "reject", o); c == 0 || !strings.Contains(e, "WORKER_FORBIDDEN") {
		t.Fatalf("worker: %d %s", c, e)
	}
	c, out, e := run(t, humanCLI, "reject", o, "--reason", "wrong movers\x1b[31m!\x1b[0m\x07")
	res := jsonMap(t, out)
	if c != 0 || res["rejected"] != o || res["status"] != board.StatusVerifiedFail || res["error_code"] != "OUTPUT_REJECTED" || res["attempt"] != 1.0 {
		t.Fatalf("%d %s %s", c, out, e)
	}
	rej := task(t, id)
	if rej.LastError != "OUTPUT_REJECTED" || rej.VerifiedSHA != "" || !strings.Contains(rej.LastMessage, "wrong movers") ||
		!strings.Contains(rej.LastMessage, "outputs/scan/"+filepath.Base(first.Workspace)) {
		t.Fatalf("%+v", rej)
	}
	if items := pendingList(t); len(items) != 0 {
		t.Fatalf("%v", items)
	}
	second := until(board.StatusVerifiedPass, 2)
	tickWait(t, d)
	if second.Workspace != first.Workspace || count(&logs, `"step":"held"`) != 2 || count(&logs, `"step":"requeue"`) != 1 {
		t.Fatalf("%+v\n%s", second, logs.String())
	}
	if capsule, err := os.ReadFile(filepath.Join(".factory", "runs", second.RunID, "capsule.md")); err != nil || !strings.Contains(string(capsule), "files from a previous attempt") {
		t.Fatalf("retry capsule: %v\n%s", err, capsule)
	} else if m := feedbackBlockRe.FindStringSubmatch(string(capsule)); m == nil || m[1] != m[3] ||
		!strings.Contains(m[2], "wrong movers!") || strings.ContainsAny(m[2], "\x1b\x07") ||
		!strings.Contains(string(capsule), "## Previous attempt") {
		t.Fatalf("retry capsule lacks the framed, sanitized human feedback: %q\n%s", m, capsule)
	}
	if token(t, o) == tok {
		t.Fatal("a new attempt kept the old token")
	}
	if c, out, e := run(t, humanCLI, "reject", o); c != 0 || jsonMap(t, out)["status"] != board.StatusBlockedHuman {
		t.Fatalf("%d %s %s", c, out, e)
	}
	items := pendingList(t)
	if it := items["task:"+id]; len(items) != 1 || it == nil || it["error_code"] != "OUTPUT_REJECTED" {
		t.Fatalf("%v", items)
	}
	if c, _, e := run(t, humanCLI, "reject", o); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") {
		t.Fatalf("blocked: %d %s", c, e)
	}
	for _, args := range [][]string{{"reject", "output:"}, {"reject", "effect:e1"}, {"reject"}, {"reject", o, "--reason", strings.Repeat("x", 501)}} {
		if c, _, e := run(t, humanCLI, args...); c != 2 || !strings.Contains(e, "USAGE") {
			t.Errorf("%v: %d %s", args, c, e)
		}
	}
	if c, _, e := run(t, humanCLI, "reject", "output:nope"); c == 0 || !strings.Contains(e, "TASK_NOT_FOUND") {
		t.Errorf("unknown: %d %s", c, e)
	}
	if git.n() != 0 {
		t.Fatal(git.list())
	}
}

// emitHuman appends evs in one write as the human (the reducer holds output approval effects to
// a human), standing in for an approve that stopped between its events.
func emitHuman(t *testing.T, evs ...func(tx *store.Tx) error) {
	t.Helper()
	ctx := context.Background()
	s := store.Open(".factory", store.Options{})
	defer func() { _ = s.Close(ctx) }()
	if err := s.Mutate(ctx, store.Meta{Actor: eventlog.Actor{Kind: "human", ID: "u"}}, func(tx *store.Tx) error {
		for _, f := range evs {
			if err := f(tx); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// A rejection denies an output effect an interrupted approval left open, so nothing stale stays
// approvable.
func TestRejectDeniesInterruptedApproval(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	tk := heldTask(t, "w", "scan")
	eid := "output-" + tk.TaskID + "-a1"
	emitHuman(t, em("effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: tk.TaskID}, EffectID: eid, Kind: OutputKind, NeedsYes: true, RequiresHuman: true}))
	if c, out, e := run(t, humanCLI, "reject", "output:"+tk.TaskID); c != 0 {
		t.Fatal(out, e)
	}
	if ef := boardOf(t).Effects[eid]; ef.Status != board.EffectDenied {
		t.Fatalf("%+v", ef)
	}
}

// An approval an interrupted approve left proposed or approved is completed, never repeated.
func TestApproveOutputResumesInterruptedApproval(t *testing.T) {
	reg, _ := folderFactory(t, folderWorker, "test -s out.txt", "")
	outputVerbs(reg)
	for _, approved := range []bool{false, true} {
		tk := heldTask(t, fmt.Sprintf("p%v", approved), "scan")
		eid := "output-" + tk.TaskID + "-a1"
		evs := []func(tx *store.Tx) error{em("effect_proposed", eventlog.EffectData{TaskRef: eventlog.TaskRef{TaskID: tk.TaskID}, EffectID: eid, Kind: OutputKind, NeedsYes: true, RequiresHuman: true})}
		if approved {
			evs = append(evs, em("effect_approved", eventlog.EffectData{EffectID: eid, Approval: eventlog.Approval{ApprovedVia: "tty", Confirm: "x"}}))
		}
		emitHuman(t, evs...)
		o := "output:" + tk.TaskID
		if c, out, e := run(t, humanCLI, "approve", o, "--confirm", token(t, o)); c != 0 {
			t.Fatal(approved, out, e)
		}
		var types []string
		for _, ev := range events(t) {
			if strings.HasPrefix(ev.Type, "effect_") && strings.Contains(string(ev.Data), eid) {
				types = append(types, ev.Type)
			}
		}
		if tkr := task(t, tk.TaskID); tkr.Status != board.StatusReleased || boardOf(t).Effects[eid].Status != board.EffectExecuted ||
			!slices.Equal(types, []string{"effect_proposed", "effect_approved", "effect_executed"}) {
			t.Fatalf("%v: %+v %v", approved, tkr, types)
		}
	}
}

// A code factory holds no outputs: approve and reject output:<task> refuse its tasks.
func TestOutputVerbsRefuseCodeFactory(t *testing.T) {
	workSetup(t, "gates:\n  commands:\n    test: \"true\"\n")
	reg := effect.NewRegistry()
	Register("approve", Approve(reg))
	Register("reject", Reject(reg))
	ref := eventlog.TaskRef{TaskID: "p.a", RunID: "r1"}
	emitT(t, em("task_queued", eventlog.TaskRef{TaskID: "p.a", Role: "engineer"}), em("claimed", eventlog.RunData{TaskRef: ref}),
		em("submitted", eventlog.RunData{TaskRef: ref}), em("verified_pass", eventlog.RunData{TaskRef: ref, VerifiedSHA: "abc"}))
	for _, args := range [][]string{{"approve", "output:p.a", "--confirm", "deadbeef"}, {"reject", "output:p.a"}} {
		if c, _, e := run(t, humanCLI, args...); c == 0 || !strings.Contains(e, "ILLEGAL_TRANSITION") || !strings.Contains(e, "code factory") {
			t.Errorf("%v: %d %s", args, c, e)
		}
	}
	if task(t, "p.a").Status != board.StatusVerifiedPass {
		t.Fatal(task(t, "p.a"))
	}
}

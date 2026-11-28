package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/interview"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
)

const interviewUsage = "efk interview start | next [--json] | answer <id> (\"<text>\" | --stdin) | workflow <file|-> | show | clarify [--workflow ID] (--prompt | <file|->) | clarify [--workflow ID] --run | done  [--dir D]"

// maxAnswerBytes caps an answer read with --stdin.
const maxAnswerBytes = 64 << 10

// Interview implements `efk interview …`. The human's own harness drives it: `next --json`
// returns the next question, `answer` records the human's words, `done` writes
// <dir>/intent.yaml and records intent_recorded. Deterministic; no model is called here.
// `clarify` ingests a planner-LLM ambiguity pass, which may only add questions. Every verb reads
// the state with the packs registered in reg, the set init compiles against: `answer packs`
// accepts only those (PACK_NOT_AVAILABLE), `next` offers only those and asks packs again while the
// stored answer names another (an older efk accepted any), and `done` refuses that answer.
func Interview(reg *effect.Registry) VerbFunc {
	return func(args []string, out, errw io.Writer) error { return interviewVerb(reg, args, out, errw) }
}

func interviewVerb(reg *effect.Registry, args []string, out, errw io.Writer) error {
	usage := efkerr.New("USAGE", interviewUsage)
	if len(args) == 0 {
		return usage
	}
	sub, rest := args[0], args[1:]
	var pos []string
	for len(rest) > 0 && !strings.HasPrefix(rest[0], "--") {
		pos, rest = append(pos, rest[0]), rest[1:]
	}
	fs := flag.NewFlagSet("interview", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	_ = fs.Bool("json", true, "JSON output (always on)")
	prompt := fs.Bool("prompt", false, "clarify: print the prompt for the planner role")
	wf := fs.String("workflow", "", "clarify: follow-up pass for one recorded workflow")
	fromStdin := fs.Bool("stdin", false, "answer: read the answer text from stdin (at most 64 KB)")
	runIt := fs.Bool("run", false, "clarify [--workflow ID]: run your agent CLI once to write the follow-up questions (the workflow's, or the intent-level pass)")
	if err := fs.Parse(rest); err != nil {
		return usage
	}
	pos = append(pos, fs.Args()...) // a file after the flags: clarify --workflow ID file
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "workers cannot drive the interview")
	}
	// Non-nil even when nothing is installed: nil would skip the check.
	iv := ivFiles{dir: filepath.Clean(*dir), installed: append([]string{}, installedPacks(reg)...)}
	switch {
	case sub == "start" && len(pos) == 0:
		if _, err := os.Stat(iv.state()); err == nil {
			return efkerr.New("INTERVIEW_EXISTS", iv.state()+" exists")
		}
		if err := iv.save(interview.NewState()); err != nil {
			return err
		}
		return iv.next(out)
	case sub == "next" && len(pos) == 0:
		return iv.next(out)
	case sub == "answer" && ((len(pos) == 2 && !*fromStdin) || (len(pos) == 1 && *fromStdin)):
		text := ""
		if *fromStdin {
			b, err := io.ReadAll(io.LimitReader(os.Stdin, maxAnswerBytes+1))
			if err != nil {
				return err
			}
			if len(b) > maxAnswerBytes {
				return efkerr.New("INTERVIEW_ANSWER_INVALID", pos[0]+": answer is over 64 KB")
			}
			text = string(b)
		} else {
			text = pos[1]
		}
		s, err := iv.load()
		if err != nil {
			return err
		}
		if err := s.Answer(pos[0], text); err != nil {
			return err
		}
		if err := iv.save(s); err != nil {
			return err
		}
		return iv.next(out)
	case sub == "workflow" && len(pos) == 1:
		return iv.workflow(pos[0], out)
	case sub == "show" && len(pos) == 0:
		s, err := iv.load()
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"done": s.Done(), "answers": s.Answers, "intent": s.Intent()})
	case sub == "clarify" && *runIt && !*prompt && len(pos) == 0:
		return iv.clarifyRun(*wf, out)
	case sub == "clarify" && *wf != "" && *prompt && len(pos) == 0:
		w, err := iv.probeTarget(*wf)
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"prompt": workflowClarifyPrompt(w)})
	case sub == "clarify" && *wf != "" && len(pos) == 1:
		return iv.clarifyWorkflow(*wf, pos[0], out)
	case sub == "clarify" && *prompt && len(pos) == 0:
		s, err := iv.load()
		if err != nil {
			return err
		}
		return writeJSON(out, map[string]any{"prompt": clarifyPrompt(s.Intent())})
	case sub == "clarify" && len(pos) == 1:
		return iv.clarify(pos[0], out)
	case sub == "done" && len(pos) == 0:
		return iv.done(out)
	}
	return usage
}

type ivFiles struct {
	dir string
	// installed is the set of packs this efk can compile, the one init checks. load hands it to
	// every state it reads, so each verb sees an uninstalled pack the same way. Nil: no check.
	installed []string
}

func (f ivFiles) state() string  { return filepath.Join(f.dir, "interview", "state.json") }
func (f ivFiles) intent() string { return filepath.Join(f.dir, "intent.yaml") }

func (f ivFiles) load() (*interview.State, error) {
	b, err := os.ReadFile(f.state())
	if errors.Is(err, os.ErrNotExist) {
		return nil, efkerr.New("INTERVIEW_NOT_STARTED", "no "+f.state())
	} else if err != nil {
		return nil, err
	}
	s := interview.NewState()
	if err := json.Unmarshal(b, s); err != nil {
		return nil, efkerr.New("INTERVIEW_NOT_STARTED", f.state()+": "+err.Error())
	}
	if s.Answers == nil {
		s.Answers = map[string]string{}
	}
	s.Installed = f.installed
	return s, nil
}

func (f ivFiles) save(s *interview.State) error {
	if err := os.MkdirAll(filepath.Dir(f.state()), 0o755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	tmp := f.state() + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, f.state())
}

func (f ivFiles) next(out io.Writer) error {
	s, err := f.load()
	if err != nil {
		return err
	}
	q := s.Next()
	if q == nil {
		// done:true means "no questions left" (the harness loop stops on it); next and step say what remains.
		next, step, wf := "efk interview workflow <file>", "workflow", ""
		if id := s.Unprobed(); len(s.Workflows) > 0 && id != "" {
			next, step, wf = "efk interview clarify --workflow "+id+" --prompt", "clarify", id
		} else if len(s.Workflows) > 0 {
			next, step = "efk interview done", "done"
		}
		res := map[string]any{"done": true, "next": next, "step": step, "intent_probed": s.IntentProbed}
		if wf != "" {
			res["workflow"] = wf
		}
		return writeJSON(out, res)
	}
	res := map[string]any{"done": false, "question": q,
		"answer_with": fmt.Sprintf("efk interview answer %s \"<the human's words>\"", q.ID)}
	if h := callerHarness(); h != "" {
		res["detected_harness"] = h
		if q.ID == "harness" {
			res["hint"] = "You are running in " + h + ". Tell the human: if they leave this empty, efk init uses " + h + "."
		}
	}
	return writeJSON(out, res)
}

func (f ivFiles) clarify(src string, out io.Writer) error {
	s, err := f.load()
	if err != nil {
		return err
	}
	var b []byte
	if src == "-" {
		b, err = io.ReadAll(io.LimitReader(os.Stdin, 1<<20))
	} else {
		b, err = os.ReadFile(src)
	}
	if err != nil {
		return efkerr.New("INTERVIEW_CLARIFY_INVALID", err.Error())
	}
	qs, err := interview.ParseClarify(b, s)
	if err != nil {
		return err
	}
	n := s.AddExtra(qs)
	s.IntentProbed = true
	if err := f.save(s); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"added": n})
}

func (f ivFiles) clarifyWorkflow(id, src string, out io.Writer) error {
	if _, err := f.probeTarget(id); err != nil {
		return err
	}
	var b []byte
	var err error
	if src == "-" {
		b, err = io.ReadAll(io.LimitReader(os.Stdin, 1<<20))
	} else {
		b, err = os.ReadFile(src)
	}
	if err != nil {
		return efkerr.New("INTERVIEW_CLARIFY_INVALID", err.Error())
	}
	n, err := f.ingestWorkflowClarify(id, b)
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"added": n, "workflow": id})
}

// probeTarget returns recorded workflow id (folded with its gap answers) once its gap questions
// are answered: INTERVIEW_CLARIFY_INVALID for an unknown id, INTERVIEW_INCOMPLETE for an open gap.
func (f ivFiles) probeTarget(id string) (interview.Workflow, error) {
	s, err := f.load()
	if err != nil {
		return interview.Workflow{}, err
	}
	for _, w := range s.Intent().Workflows {
		if w.ID == id {
			if gap := interview.OpenGap(s, id); gap != "" {
				return w, efkerr.New("INTERVIEW_INCOMPLETE", "unanswered: "+gap)
			}
			return w, nil
		}
	}
	return interview.Workflow{}, efkerr.New("INTERVIEW_CLARIFY_INVALID", "no recorded workflow "+id)
}

// ingestWorkflowClarify adds a follow-up reply's questions for workflow id and marks it probed.
func (f ivFiles) ingestWorkflowClarify(id string, b []byte) (int, error) {
	s, err := f.load()
	if err != nil {
		return 0, err
	}
	qs, err := interview.ParseWorkflowClarify(b, s, id)
	if err != nil {
		return 0, err
	}
	n := s.AddExtra(qs)
	s.MarkProbed(id)
	return n, f.save(s)
}

func (f ivFiles) done(out io.Writer) error {
	s, err := f.load()
	if err != nil {
		return err
	}
	// A pack init cannot compile (an older efk took it at question 1) is not a finished interview,
	// and no intent is written for it.
	if err := s.CheckPacks(); err != nil {
		return err
	}
	if q := s.Next(); q != nil {
		return efkerr.New("INTERVIEW_INCOMPLETE", "unanswered: "+q.ID)
	}
	if len(s.Workflows) == 0 {
		return efkerr.New("INTERVIEW_NO_WORKFLOW", "no workflow recorded")
	}
	if id := s.Unprobed(); id != "" {
		return efkerr.New("INTERVIEW_WORKFLOW_UNPROBED", "no follow-up pass for workflow "+id)
	}
	body, err := yaml.Marshal(s.Intent())
	if err != nil {
		return err
	}
	body = append([]byte("# Recorded by `efk interview done`. Compile with `efk init --from-intent "+f.intent()+"`.\n"), body...)
	sha, err := recordIntent(f.dir, body)
	if err != nil {
		return err
	}
	if err := os.WriteFile(f.intent(), body, 0o644); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"intent": f.intent(), "intent_sha256": sha, "packs": s.Intent().Packs,
		"planning": interview.PlanningHintFor(s.Intent()), "next": "efk discover"})
}

// recordIntent stores body as a blob and appends intent_recorded.
func recordIntent(dir string, body []byte) (string, error) {
	ctx := context.Background()
	sha, err := (eventlog.Blobs{Dir: filepath.Join(dir, "blobs", "sha256")}).Put(body)
	if err != nil {
		return "", err
	}
	in, err := interview.ParseIntent(body)
	if err != nil {
		return "", err
	}
	s := store.Open(dir, store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err = s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		_, err := tx.Emit("intent_recorded", eventlog.IntentData{IntentSHA256: sha, Packs: in.Packs})
		return err
	})
	return sha, err
}

func workflowClarifyPrompt(w interview.Workflow) string {
	b, _ := yaml.Marshal(w)
	return "You are interviewing the user about ONE of their workflows so a factory can run it. Read it and ask what is still unclear: " +
		"exceptions and failure cases, volumes and timing, tools and accounts used, what the user checks by eye, what would make the result wrong. " +
		"Reply with ONLY this JSON, at most 5 questions, each ending in '?':" +
		`{"questions":[{"text":"<question for the human>","why":"<what is unclear>"}]}` +
		" If nothing important is unclear, reply {\"questions\":[]}. Do not propose answers, config or roles; EFK rejects anything but questions.\n\n" + string(b)
}

func clarifyPrompt(in interview.Intent) string {
	b, _ := yaml.Marshal(in)
	return "You are the planner. Read this draft factory intent and list what is ambiguous or missing.\n" +
		"Reply with ONLY this JSON, at most " + fmt.Sprint(interview.MaxClarify) + " questions, each ending in '?':\n" +
		`{"questions":[{"text":"<question for the human>","why":"<what is unclear>"}]}` + "\n" +
		"Do not propose config, roles or answers; EFK rejects anything but questions.\n\n" + string(b)
}

// workflow ingests one workflow the harness wrote from the conversation (YAML or JSON; JSON is
// valid YAML). Strict: unknown keys refused. Same id replaces.
func (f ivFiles) workflow(src string, out io.Writer) error {
	s, err := f.load()
	if err != nil {
		return err
	}
	var b []byte
	if src == "-" {
		b, err = io.ReadAll(io.LimitReader(os.Stdin, 1<<20))
	} else {
		b, err = os.ReadFile(src)
	}
	if err != nil {
		return efkerr.New("WORKFLOW_INVALID", "cannot read workflow file: "+err.Error())
	}
	var w interview.Workflow
	dec := yaml.NewDecoder(bytes.NewReader(b))
	dec.KnownFields(true)
	if err := dec.Decode(&w); err != nil {
		return efkerr.New("WORKFLOW_INVALID", "expected ONE workflow object (top-level id, name, trigger, steps, done_when; not wrapped in workflows:): "+err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return efkerr.New("WORKFLOW_INVALID", "file must contain exactly one workflow; run efk interview workflow once per workflow")
	}
	if len(w.Clarifications) > 0 {
		return efkerr.New("WORKFLOW_INVALID", "clarifications cannot be set in a workflow file; they come from efk interview clarify --workflow")
	}
	if err := s.PutWorkflow(w); err != nil {
		return err
	}
	if err := f.save(s); err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"id": w.ID, "workflows": len(s.Workflows)})
}

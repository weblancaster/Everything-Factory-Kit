package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/board"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// replyStdin is where `efk reply --stdin` reads the answer; tests replace it.
var replyStdin io.Reader = os.Stdin

// replyReadMax caps what `efk reply --stdin` reads before sanitizing and trimming; an answer still
// over it is refused, never cut.
const replyReadMax = 64 << 10

// Reply implements `efk reply <task> ("<answer>" | --stdin)`: the human answers the question a
// worker stopped on (blocked_human with board.QuestionCode). It records `unblocked` carrying the
// answer as its message; the task is queued again and its next capsule shows the exchange.
func Reply(args []string, out, errw io.Writer) error {
	fs := flag.NewFlagSet("reply", flag.ContinueOnError)
	fs.SetOutput(errw)
	dir := dirFlag(fs)
	stdin := fs.Bool("stdin", false, "read the answer from stdin")
	usage := efkerr.New("USAGE", `efk reply <task_id> ("<answer>" | --stdin) [--dir D]`)
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return usage
	}
	id := args[0]
	if err := fs.Parse(args[1:]); err != nil {
		return usage
	}
	var answer string
	switch {
	case *stdin && fs.NArg() == 0:
		b, err := io.ReadAll(io.LimitReader(replyStdin, replyReadMax+1))
		if err != nil {
			return err
		}
		if len(b) > replyReadMax {
			return efkerr.New("REPLY_INVALID", fmt.Sprintf("the answer is over %d bytes", worker.MaxAnswerBytes))
		}
		answer = string(b)
	case !*stdin && fs.NArg() == 1:
		answer = fs.Arg(0)
	default:
		return usage
	}
	answer = strings.TrimSpace(worker.SanitizeOutput(answer, 0, 0))
	if answer == "" {
		return usage
	}
	if len(answer) > worker.MaxAnswerBytes {
		return efkerr.New("REPLY_INVALID", fmt.Sprintf("the answer is over %d bytes", worker.MaxAnswerBytes))
	}
	if isWorker() {
		return efkerr.New("WORKER_FORBIDDEN", "efk reply is not available to workers")
	}
	ctx := context.Background()
	s := store.Open(filepath.Clean(*dir), store.Options{})
	defer func() { _ = s.Close(ctx) }()
	err := s.Mutate(ctx, store.Meta{Actor: actor(ctx, s)}, func(tx *store.Tx) error {
		t := tx.Board.Tasks[id]
		if t == nil {
			return efkerr.New("TASK_NOT_FOUND", "no task "+id)
		}
		if t.Status != board.StatusBlockedHuman || t.LastError != board.QuestionCode {
			return efkerr.New("NO_QUESTION", fmt.Sprintf("task %s is %s and is not waiting on a question", id, t.Status))
		}
		if dep := cancelledDep(tx.Board, t); dep != "" {
			return efkerr.New("DEPENDENCY_CANCELLED", fmt.Sprintf("task %s depends on cancelled task %s; efk cancel %s and re-plan it under a new id", id, dep, id))
		}
		_, err := tx.Emit("unblocked", eventlog.RunData{TaskRef: eventlog.TaskRef{TaskID: id, RunID: t.RunID}, Message: answer})
		return err
	})
	if err != nil {
		return err
	}
	return writeJSON(out, map[string]any{"task_id": id, "event": "unblocked", "answered": true})
}

// taskConversation is every question task id's runs asked since it was last queued, with the
// human's answers, oldest first. An `unblocked` that follows a question answers it: its message
// is the `efk reply` answer, "" for a plain `efk unblock`. The asking run's result.json summary
// comes from the blob its blocked_human event names ("" when the blob is unreadable).
func taskConversation(ctx context.Context, s store.Store, blobs eventlog.Blobs, id string) ([]worker.Exchange, error) {
	var ex []worker.Exchange
	err := s.Tail(ctx, 0, func(ev eventlog.Event) error {
		switch ev.Type {
		case "task_queued", "blocked_human", "unblocked":
		default:
			return nil
		}
		var d eventlog.RunData
		if json.Unmarshal(ev.Data, &d) != nil || d.TaskID != id {
			return nil
		}
		switch {
		case ev.Type == "task_queued":
			ex = nil
		case ev.Type == "blocked_human" && d.ErrorCode == board.QuestionCode:
			e := worker.Exchange{Question: d.Message}
			if d.ArtifactsSHA256 != "" {
				if r, err := SubmittedResult(blobs, d.ArtifactsSHA256); err == nil {
					e.Summary = r.Summary
				}
			}
			ex = append(ex, e)
		case ev.Type == "unblocked" && len(ex) > 0 && !ex[len(ex)-1].Answered:
			ex[len(ex)-1].Answer, ex[len(ex)-1].Answered = d.Message, true
		}
		return nil
	})
	return ex, err
}

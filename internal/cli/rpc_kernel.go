package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	"github.com/weblancaster/Everything-Factory-Kit/internal/approve"
	"github.com/weblancaster/Everything-Factory-Kit/internal/config"
	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/eventlog"
	"github.com/weblancaster/Everything-Factory-Kit/internal/store"
	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// kernelHandlers are the two verbs `efk next` serves its worker over EFK_KERNEL_SOCK: submit and
// self-approval (approve --justify). e is the factory's cfgEnv (an absolute dir); tok is the run's
// worker token. The kernel process is no worker, so each verb records its events as the agent that
// holds tok (the run), tagged with the role's model and harness, exactly as the worker's own
// process would have.
func kernelHandlers(e *cfgEnv, tok string, r config.Role) worker.RPCHandlers {
	who := func(ctx context.Context, s store.Store) eventlog.Actor {
		a := agentActor(ctx, s, tok)
		a.Model, a.Harness = r.Model, r.Harness
		return a
	}
	return worker.RPCHandlers{
		Submit: func(context.Context) (json.RawMessage, error) {
			var buf bytes.Buffer
			if err := submitWith(e.dir, tok, who, &buf); err != nil {
				return nil, err
			}
			return buf.Bytes(), nil
		},
		Approve: func(ctx context.Context, effectID, justify string) (json.RawMessage, error) {
			if !strings.HasPrefix(effectID, "effect:") || strings.TrimSpace(justify) == "" {
				return nil, efkerr.New("USAGE", "efk approve effect:<id> --justify \"<why>\" (agents)")
			}
			s := e.store()
			defer func() { _ = s.Close(ctx) }()
			var buf bytes.Buffer
			if err := recordEffectApproval(ctx, e, s, e.reg, who(ctx, s), effectID, approve.Input{}, justify, true, &buf); err != nil {
				return nil, err
			}
			return buf.Bytes(), nil
		},
	}
}

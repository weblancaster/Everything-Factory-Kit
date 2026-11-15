package main

import (
	"os"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cli"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
)

func main() {
	effects := effect.NewRegistry() // packs register kinds here (M5+)
	cli.Register("verify-log", cli.VerifyLog)
	cli.Register("effects", cli.Effects(effects))
	cli.Register("killswitch", cli.Killswitch)
	cli.Register("config", cli.Config(effects))
	cli.Register("apply", cli.Apply(effects))
	cli.Register("pending", cli.Pending(effects))
	cli.Register("approve", cli.Approve(effects))
	cli.Register("approvals", cli.Approvals)
	cli.Register("next", cli.Next(effects))
	cli.Register("runs", cli.Runs)
	cli.Register("submit", cli.Submit)
	cli.Register("verify", cli.Verify(effects))
	cli.Register("requeue", cli.TaskVerb("requeue"))
	cli.Register("unblock", cli.TaskVerb("unblock"))
	cli.Register("cancel", cli.TaskVerb("cancel"))
	cli.Register("board", cli.Board)
	cli.Register("sweep", cli.Sweep)
	os.Exit(cli.Run(os.Args, os.Stdout, os.Stderr))
}

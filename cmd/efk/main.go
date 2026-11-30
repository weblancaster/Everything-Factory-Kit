package main

import (
	"os"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cli"
	"github.com/weblancaster/Everything-Factory-Kit/internal/effect"
	"github.com/weblancaster/Everything-Factory-Kit/internal/packs/sdlc"
)

func main() {
	effects := effect.NewRegistry() // packs register kinds here
	if err := sdlc.Register(effects, cli.AppliedExitCodes(".factory")); err != nil {
		panic(err)
	}
	cli.Register("verify-log", cli.VerifyLog)
	cli.Register("effects", cli.Effects(effects))
	cli.Register("killswitch", cli.Killswitch)
	cli.Register("config", cli.Config(effects))
	cli.Register("apply", cli.Apply(effects))
	cli.Register("pending", cli.Pending(effects))
	cli.Register("approve", cli.Approve(effects))
	cli.Register("reject", cli.Reject(effects))
	cli.Register("approvals", cli.Approvals)
	cli.Register("routine", cli.Routine(effects))
	cli.Register("next", cli.Next(effects))
	cli.Register("runs", cli.Runs)
	cli.Register("submit", cli.Submit)
	cli.Register("verify", cli.Verify(effects))
	cli.Register("requeue", cli.TaskVerb("requeue"))
	cli.Register("unblock", cli.TaskVerb("unblock"))
	cli.Register("reply", cli.Reply)
	cli.Register("cancel", cli.TaskVerb("cancel"))
	cli.Register("board", cli.Board)
	cli.Register("wait", cli.Wait(effects))
	cli.Register("overview", cli.Overview(effects))
	cli.Register("cost", cli.Cost)
	cli.Register("import-v2", cli.ImportV2)
	cli.Register("sweep", cli.Sweep)
	cli.Register("diagnostics", cli.Diagnostics(effects))
	cli.Register("gates", cli.Gates)
	cli.Register("init", cli.Init(effects))
	cli.Register("reset", cli.Teardown("reset"))
	cli.Register("uninstall", cli.Teardown("uninstall"))
	cli.Register("interview", cli.Interview(effects))
	cli.Register("discover", cli.Discover)
	cli.Register("install-self", cli.InstallSelf)
	cli.Register("ui", cli.UI)
	cli.Register("upgrade", cli.Upgrade)
	cli.Register("factories", cli.Factories)
	cli.Register("skills", cli.Skills)
	cli.Register("plan", cli.Plan(effects))
	cli.Register("ask", cli.Ask(effects))
	cli.Register("improve", cli.Improve(effects))
	cli.Register("task", cli.TaskAdd(effects))
	cli.Register("kit", cli.Kit(effects))
	cli.Register("daemon", cli.Daemon(effects, sdlc.PRGates{}))
	cli.Register("release", cli.Release(effects, sdlc.PRGates{}))
	cli.Register("git", cli.Git)
	cli.Register("serve", cli.Serve)
	cli.Register("pack", cli.Pack)
	os.Exit(cli.Run(os.Args, os.Stdout, os.Stderr))
}

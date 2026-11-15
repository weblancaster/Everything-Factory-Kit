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
	os.Exit(cli.Run(os.Args, os.Stdout, os.Stderr))
}

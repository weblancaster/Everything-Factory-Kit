package main

import (
	"os"

	"github.com/weblancaster/Everything-Factory-Kit/internal/cli"
)

func main() {
	cli.Register("verify-log", cli.VerifyLog)
	os.Exit(cli.Run(os.Args, os.Stdout, os.Stderr))
}

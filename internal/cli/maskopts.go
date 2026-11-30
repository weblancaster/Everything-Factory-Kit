package cli

import (
	"context"

	"github.com/weblancaster/Everything-Factory-Kit/internal/worker"
)

// maskOptsFor is the worker.MaskOpts for a masked run in the checkout at root: a code factory
// passes its `git rev-parse --git-common-dir` so the mask binds the hooks and config read-only; a
// folder factory (folder) has no git control plane and leaves GitCommonDir empty. A checkout git
// cannot resolve also leaves it empty: there is no common dir to protect.
func maskOptsFor(ctx context.Context, folder bool, root string) worker.MaskOpts {
	if folder {
		return worker.MaskOpts{}
	}
	d, err := gitCommonDir(ctx, root)
	if err != nil {
		return worker.MaskOpts{}
	}
	return worker.MaskOpts{GitCommonDir: d}
}

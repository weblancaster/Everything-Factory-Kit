package cli

import "os"

// isWorker reports whether this process runs inside a worker (a spawned harness): the mere
// presence of EFK_WORKER_TOKEN or EFK_RUN_ID, even empty, marks it. Every human-only verb
// refuses with WORKER_FORBIDDEN (or its own code) when this is true. A human shell has neither.
func isWorker() bool {
	for _, k := range []string{"EFK_WORKER_TOKEN", "EFK_RUN_ID"} {
		if _, ok := os.LookupEnv(k); ok {
			return true
		}
	}
	return false
}

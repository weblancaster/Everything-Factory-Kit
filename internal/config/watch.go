package config

import (
	"context"
	"os"
	"time"
)

// Watch polls path (mtime + size) every `every` (1s if 0) and calls onChange after each change,
// including creation and deletion. Stdlib only. Returns ctx.Err() when ctx is done.
// The daemon (M6) reloads on change and emits config_reloaded / config_reload_failed.
func Watch(ctx context.Context, path string, every time.Duration, onChange func()) error {
	if every <= 0 {
		every = time.Second
	}
	type sig struct {
		mod  time.Time
		size int64
		ok   bool
	}
	stat := func() sig {
		st, err := os.Stat(path)
		if err != nil {
			return sig{}
		}
		return sig{st.ModTime(), st.Size(), true}
	}
	last := stat()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			if cur := stat(); cur != last {
				last = cur
				onChange()
			}
		}
	}
}

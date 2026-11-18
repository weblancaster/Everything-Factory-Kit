//go:build windows

package cli

import "os"

func ownedByMe(os.FileInfo) bool { return true }

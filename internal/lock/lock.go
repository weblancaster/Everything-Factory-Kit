// Package lock is an OS advisory file lock; the OS releases it if the holder dies.
package lock

import "github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"

var ErrLocked = efkerr.New("BOARD_LOCKED", "board is locked by another efk process")

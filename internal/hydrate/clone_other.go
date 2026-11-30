//go:build !linux && !darwin

package hydrate

import (
	"errors"
	"io/fs"
)

func platformClone(string, string, fs.FileMode) error {
	return errors.New("no reflink on this platform")
}

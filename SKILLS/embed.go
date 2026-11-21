// Package skills embeds the agent skills shipped with EFK (one directory per skill).
package skills

import "embed"

// FS holds every shipped skill; each is a top-level directory.
//
//go:embed all:efk all:efk-plan
var FS embed.FS

// Names lists the shipped skills; each is a top-level directory of FS.
var Names = []string{"efk", "efk-plan"}

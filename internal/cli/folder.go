package cli

// Folder factories (efk.yaml `mode: folder`) keep their work in plain files and never run git.
// Each task's worker writes into its own run folder <root>/outputs/<workflow>/<UTC stamp>-<task>/,
// which is the task's workspace; verify runs the gates there, and earlier run folders are kept as
// versions. Every folder-mode branch in this package keys on the applied config's mode only.

// folderOutputs is the folder, next to the factory dir, that holds every run folder.
const folderOutputs = "outputs"

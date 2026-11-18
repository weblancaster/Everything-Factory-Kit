# EFK errors an operator hits most

Errors are JSON on stderr: `{"error_code","message","remediation"}`.

| Code | What to do |
|---|---|
| `NOT_INITIALIZED` | Nothing to remove: no factory dir here. Pass --dir if it lives elsewhere. |
| `FACTORY_EXISTS` | This repo already has a factory; edit .factory/efk.yaml and run `efk apply` (or remove .factory/ to start over). |
| `CONFIG_NOT_APPLIED` | Run `efk apply` to review and apply .factory/efk.yaml first. |
| `APPROVAL_STALE` | The item changed since it was shown. Re-run `efk pending`, show the human the new item, and ask again. |
| `TEARDOWN_DIRTY` | Push, merge or copy it, or rerun the preview with --force to discard it. |
| `TEARDOWN_STALE` | Run `efk reset` / `efk uninstall` again for a fresh preview and code. |
| `DAEMON_RUNNING` | One daemon per factory: stop the other (`efk daemon uninstall` or kill it) or run `efk daemon status`. |
| `WORKER_FORBIDDEN` | Ask the supervisor or a human to run this verb. |
| `HARNESS_UNKNOWN` | Set roles.<id>.harness to one of: antigravity, claude-code, codex, hermes, pi. |
| `SKILL_AUDIT_FAILED` | Fix or drop the flagged files; this code covers blockers only, which --accept-warnings cannot override. |
| `SKILL_AUDIT_WARNINGS` | Review the listed warnings and scripts (sha256 shown), then rerun with --accept-warnings to install. |
| `SKILL_INSTALL_FAILED` | Check the named directory is writable and not a skill you own, then rerun efk skills install --harness <id>. |

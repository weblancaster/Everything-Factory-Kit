# Software

Who it is for: a team shipping code changes that need tests and review.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  tech-lead / engineer / reviewer / releaser

What the check proves (exit 0 = pass):
  tests-pass: test-report.json has failed == 0 and passed >= 1, and patch.diff
  adds no file whose `+++ b/` path matches .env.

What needs FOUNDER:
  Any artifact matching **/migration*.sql (for example a migration.sql in the run's
  artifacts). Rules match artifact paths, not diff contents.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

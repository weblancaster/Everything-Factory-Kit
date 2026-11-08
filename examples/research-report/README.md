# Research report

Who it is for: an analyst team that must show where every claim came from.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  research-lead / analyst / fact-checker / publisher

What the check proves (exit 0 = pass):
  claims-grounded: every claim in claims.json has a source_url and a quote that
  appears verbatim in report.md; report.md has ## Summary and ## Sources.

What needs FOUNDER:
  Nothing. Add a FOUNDER tier rule on the publisher if reports go to clients.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

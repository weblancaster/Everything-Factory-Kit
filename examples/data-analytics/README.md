# Data analytics

Who it is for: an analytics team publishing a readout whose numbers must trace to the data.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  analytics-lead / analyst / reviewer / publisher

What the check proves (exit 0 = pass):
  metrics-valid: metrics.csv header equals expected_columns.json; no empty cells;
  every number under `## Key numbers` in report.md appears in metrics.csv.
  expected_columns.json is an artifact, not a file the check owns.

What needs FOUNDER:
  Nothing. Add a FOUNDER tier rule on the publisher if the readout is external.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

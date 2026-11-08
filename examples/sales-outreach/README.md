# Sales outreach

Who it is for: a sales team sending short, personalised, compliant first-touch emails.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  sales-lead / prospect-researcher, copywriter / compliance-reviewer / sequencer

What the check proves (exit 0 = pass):
  email-rules: email.md is at most 120 words; has an unsubscribe line; contains
  prospect.json company; has no unresolved {{ template token.

What needs FOUNDER:
  Nothing is FOUNDER by default. Tasks by role `copywriter` are floored at REVIEWED.
  Make the sequencer FOUNDER before wiring a real send.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

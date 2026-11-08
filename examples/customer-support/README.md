# Customer support

Who it is for: a support team answering tickets, including refund tickets, with a human gate on refunds.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  triage-lead / support-agent, refund-agent / qa-reviewer / sender

What the check proves (exit 0 = pass):
  reply-rules: reply.md is at most 200 words; contains ticket.json customer_name;
  has no $<digit> amount unless ticket.json refund_approved is true; mentions no
  email address other than support@.

What needs FOUNDER:
  Every task by role `refund-agent` (triage routes refund tickets to that role).
  Content-based rules are not expressible, so the role is the gate.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

# Content marketing

Who it is for: a small team publishing researched posts under brand rules.

Roles (PLAN / PRODUCE / VERIFY / RELEASE):
  editor / researcher, writer / brand-reviewer / publisher

What the check proves (exit 0 = pass):
  post-rules: post.md is 300-1500 words; sources.json has at least one source URL;
  every [n] cite resolves to a source with a URL; no banned phrase (game-changer,
  revolutionary, guaranteed results, act now).

What needs FOUNDER:
  Nothing is FOUNDER by default. Tasks by role `writer` are floored at REVIEWED.
  Raise the floor to FOUNDER on the publisher once release is a real publish.

Release is empty (`release: {}`; draft-only): replace it with a real publish/send command only after
you have reviewed the factory with the founder.

Run it:
  efk validate examples/<dir>/factory.yaml
  efk init --from examples/<dir>/factory.yaml && efk plan add examples/<dir>/plan.yaml

Fixtures: fixtures/pass passes the check; fixtures/fail breaks only the check.

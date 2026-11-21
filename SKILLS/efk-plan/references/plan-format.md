# Plan format: a complete example

A three-role pipeline: collect inputs, draft from them, check the draft. `draft` waits for
`collect`; `check` waits for `draft`. The Plan context carries the facts every task shares.

```markdown
id: weekly-summary
# Weekly summary report
tier: REVIEWED

Readers: the factory owner. Output lives in reports/weekly/. Week = Monday 00:00 to Sunday 23:59 in the factory's timezone.

## collect: Collect last week's inputs
role: researcher

Goal: one file of last week's source items.
Inputs: the sources listed in Plan context.
Done when: reports/weekly/inputs.md exists and lists at least one item with its source.

## draft: Draft the summary
role: writer
depends_on: collect

Goal: a 300-word summary of inputs.md.
Done when: reports/weekly/summary.md exists, 250-350 words, every claim cites an item in inputs.md.

## check: Check the draft
role: reviewer
depends_on: draft

Goal: confirm every citation resolves to inputs.md.
Done when: reports/weekly/check.md lists each citation as OK or MISSING, zero MISSING.
```

## A revision

After a review blocks, the revised plan answers each blocker before the first task:

```markdown
id: weekly-summary
# Weekly summary report
tier: REVIEWED

- B1: FIX check now names the exact file it writes
- B2: CONTEST collect and draft must stay separate; they use different roles

Readers: the factory owner. ...

## collect: Collect last week's inputs
role: researcher
...
```

## Rules this example shows

- `role:` and `depends_on:` sit directly under the heading.
- Each Done when is checkable by reading a file.
- Shared facts (readers, folder, week boundary) appear once, in the Plan context.

---
name: efk-plan
description: Use when writing or reviewing an EFK plan (PLAN / PLAN_REVIEW). Plans that parse, schedule, and pass review.
---

# Planning an EFK factory

A factory is a pipeline. Work enters as a request, becomes a plan, and every task in the plan
flows through roles by stage: PLAN → PLAN_REVIEW → PRODUCE → VERIFY → RELEASE. Gates check
each output; effects that need approval wait for a human. Your plan is the program this
pipeline runs. Workers that pick up your tasks cannot ask you questions, so the plan must
carry every decision they need.

This skill works for any kind of factory. What the factory is *for* comes from its intent,
not from this skill.

## 1. Read first

In this order:

1. The capsule's `## Intent` section (goals, constraints, never-without-me, success metrics,
   cadence, pack answers). If it is absent, the factory has no recorded intent: plan from the
   request and say so in the Plan context.
2. `.factory/efk.yaml`: the roles (ids, stages, descriptions), `gates.commands`, and which
   effects need approval. Only these roles exist. Only these checks run automatically.
3. The workspace: its layout, its readme, existing outputs and checks. Reuse what is there.
4. On a revision: the `Prior review` blockers in the capsule.

## 2. Plan contract

The parser is strict. A plan that breaks these rules is rejected before review.

- Before the first task, optional lines: `id: <id>`, `# Title`, `tier: AUTO|REVIEWED|HUMAN`.
- All other text before the first task is the **Plan context**. Every task receives it.
  Put shared facts there once.
- Each `## <task-id>: <title>` heading starts a task. Its description is the text up to the
  next `## ` heading.
- `role: <role>` and `depends_on: a, b` go on the lines directly under the heading, in
  either order. Nowhere else.
- Ids match `[A-Za-z0-9_-]+`.
- In `depends_on`, a bare id is a task of this plan; `<plan>.<task>` is a task of another
  plan. No task depends on itself. No cycles.
- On a revision, answer every prior blocker with a line before the first task:
  `- <blocker-id>: FIX <what changed>` or `- <blocker-id>: CONTEST <why it stands>`.
- Write `plan.md` to the artifacts directory named in the capsule. Nothing else.

See `references/plan-format.md` for a complete example.

## 3. Shape the pipeline

- One task = one worker run = one output someone can check.
- Assign each task to the role whose stage fits the work. Never invent a role.
- Tasks run in parallel by default. Add `depends_on` only when a task consumes another
  task's output.
- Every action that needs approval, and every action the intent lists under
  never-without-me, is its own task. Never bury it inside a larger task.
- Smallest plan that meets the request. Anything else goes under Out of scope.

See `references/task-sizing.md` for split and merge rules.

## 4. Task body

Every task description has these parts:

- **Goal**: one sentence, the output this task produces.
- **Inputs**: files, artifacts, or upstream task ids it reads.
- **Steps**: concrete actions, with exact paths and names.
- **Done when**: checks a machine or a reviewer can run, with expected results. Prefer the
  factory's `gates.commands`.
- **Out of scope**: what this task must not touch.

No TODO, TBD, or "decide later". If you cannot decide, decide the reversible option and
state it as an assumption in the Plan context.

## 5. Tier

- `AUTO`: no approval-gated effects, and the gates fully check the outputs.
- `REVIEWED`: use it unless AUTO or HUMAN fits. Always write the `tier:` line: a plan without one is AUTO. Merges also follow the applied `effects.git.merge_pr.tier`, which a plan cannot lower.
- `HUMAN`: a never-without-me action or an irreversible effect is in scope.

## 6. Before you submit

Run every check in `references/review-checklist.md` against your plan. Fix what fails.

## 7. When you are the reviewer

Use the same checklist. BLOCK only for a failed check, citing the numbered plan line and the
check id (R1–R10). Otherwise PASS. Style preferences are not blockers.

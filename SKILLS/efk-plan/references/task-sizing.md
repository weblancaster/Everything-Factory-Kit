# Task sizing and dependencies

## Split a task when

- Two parts need different roles.
- Two parts are checked by different checks.
- One part's output is useful on its own and others can start from it.
- One part is an approval-gated or never-without-me action.

## Merge tasks when

- They change the same files, run under the same role, and pass the same check.
- One of them has no output of its own.

## Dependency shapes

- **Chain**: a → b → c. Each step consumes the previous output.
- **Fan-out**: one task produces inputs; several independent tasks consume them in parallel.
- **Fan-in**: several independent outputs feed one task that combines them.
- **Produce → verify**: an independent check task depends on the task it checks.

Every edge must name a real input. The scheduler holds a task until its dependencies are
released, so each unnecessary edge slows the whole pipeline.

## Anti-patterns

- **Layer tasks**: "do all the data", then "do all the output". Slice by finished result,
  not by layer.
- **Mega-task**: a task with several outputs and several checks. Split it.
- **Buried effect**: an approval-gated action hidden inside a larger task. Give it its own
  task so the approval is visible.
- **Safety edges**: `depends_on` added "just in case". Remove it.
- **Invented roles**: a role not in `.factory/efk.yaml`. The plan will not schedule.

# Plan review checklist

The planner runs this before submitting. The plan reviewer uses it to decide PASS or BLOCK.
A reviewer blocks only for a failed check and cites the check id and the plan line.

| Id | Check |
| :--- | :--- |
| R1 | The plan parses: header lines, task headings, `role:` and `depends_on:` placement, valid ids. |
| R2 | Every role exists in the factory config, and its stage fits the work given to it. |
| R3 | Every `depends_on` names a real input. No self-dependency. No cycle. |
| R4 | Every task has a Done when that can be checked, with expected results. |
| R5 | The plan honours every constraint in the intent. |
| R6 | Each approval-gated or never-without-me action is its own task. |
| R7 | The tier follows the tier rules: AUTO, REVIEWED, or HUMAN. |
| R8 | No TODO, TBD, or "decide later". Assumptions are stated in the Plan context. |
| R9 | Shared facts are stated once, in the Plan context, not repeated per task. |
| R10 | On a revision, every prior blocker has a FIX or CONTEST line. |

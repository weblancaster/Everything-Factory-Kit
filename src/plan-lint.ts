import type { Plan } from "./plan";

const OBSERVABLE = /(exit|returns?|match(?:es)?|covers?|outputs?|contains?|writes?|emits?|equals?|shows?|logs?|fails?|passes?|status|=)/i;
const MIN_AC_LEN = 25;
const MIN_STEPS = 3;
const FILE_PATH = /[\w.-]+\/[\w./-]+|[\w-]+\.[A-Za-z]{1,5}\b/;
const COMMAND_OR_CODE = /`[^`]+`|\b(?:bun|git|gh|efk|npm|node|curl)\s+\S+|\$\s*\S+|expect\(/;

/** Returns one `AC_UNTESTABLE <id>` line per acceptance criterion that is too short or has no observable verb. */
export function lintAcceptanceCriteria(acs: { id: string; criterion: string }[]): string[] {
  return acs
    .filter((a) => a.criterion.trim().length < MIN_AC_LEN || !OBSERVABLE.test(a.criterion))
    .map((a) => `AC_UNTESTABLE ${a.id}`);
}

/** Returns one `TASK_NOT_STEPPED <task_id>` line per task with <3 steps, or a step with no file path or no command/code. */
export function lintSteps(tasks: Plan["tasks"]): string[] {
  return tasks
    .filter((t) => {
      const steps = t.steps ?? [];
      return steps.length < MIN_STEPS || steps.some((s) => !FILE_PATH.test(s) || !COMMAND_OR_CODE.test(s));
    })
    .map((t) => `TASK_NOT_STEPPED ${t.id}`);
}

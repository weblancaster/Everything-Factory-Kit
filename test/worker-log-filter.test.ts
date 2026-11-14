import { expect, test } from "bun:test";
import { createWorkerLogFilter } from "../src/worker-log-filter";

test("drops tool_execution_update lines, keeps everything else, handles chunk splits", () => {
  const f = createWorkerLogFilter();
  const a = '{"type":"tool_execution_start","toolName":"bash"}\n{"type":"tool_exec';
  const b = 'ution_update","partial":"' + "x".repeat(1000) + '"}\nplain text\n{"type":"message_end"}\n';
  const out = f.push(a) + f.push(b) + f.flush();
  expect(out).toBe('{"type":"tool_execution_start","toolName":"bash"}\nplain text\n{"type":"message_end"}\n');
});

test("flush keeps an unterminated non-update tail and drops an unterminated update", () => {
  const f = createWorkerLogFilter();
  expect(f.push("tail") + f.flush()).toBe("tail");
  const g = createWorkerLogFilter();
  expect(g.push('{"type":"tool_execution_update"}') + g.flush()).toBe("");
});

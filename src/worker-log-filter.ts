// pi --mode json streams a tool_execution_update per output chunk (136MB of a 151MB log).
// Nothing reads them (tail.ts, usage.ts use _start/message_end/turn_end), so drop at write time.
const DROP = '"type":"tool_execution_update"';

export function createWorkerLogFilter() {
  let buf = "";
  const keep = (line: string) => !line.includes(DROP);
  return {
    push(chunk: string): string {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      return lines.filter(keep).map((l) => `${l}\n`).join("");
    },
    flush(): string {
      const rest = buf;
      buf = "";
      return rest && keep(rest) ? rest : "";
    },
  };
}

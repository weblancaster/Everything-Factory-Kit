import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { watch } from "node:fs";
import { scrubValue } from "../scrub";

export type ActivityKind = "tool" | "text" | "gate";
export type Activity = { kind: ActivityKind; line: string };

const clampLine = (line: string) => {
  const trimmed = line.trim();
  const scrubbed = String(scrubValue(trimmed));
  return scrubbed.length <= 200 ? scrubbed : scrubbed.slice(0, 200);
};

export function parseActivityLine(input: string): Activity {
  const line = input.trim();
  if (line === "") return { kind: "text", line: "" };
  try {
    const parsed = JSON.parse(line) as { type?: unknown; toolName?: unknown; args?: Record<string, unknown> };
    const type = typeof parsed.type === "string" ? parsed.type : null;
    if (type === "tool_execution_start") {
      const tool = typeof parsed.toolName === "string" ? parsed.toolName : "tool";
      const path = typeof parsed.args?.path === "string" ? ` ${parsed.args.path}` : "";
      return { kind: "tool", line: clampLine(`${tool}${path}`) };
    }
    if (type) return { kind: "text", line: clampLine(type) };
  } catch {
    // pass through
  }
  return { kind: "text", line: clampLine(line) };
}

export function followFile(path: string, onLine: (line: string) => void): () => void {
  let offset = 0;
  let carry = "";

  const readNew = () => {
    if (!existsSync(path)) return;
    const st = statSync(path);
    if (st.size < offset) {
      offset = 0;
      carry = "";
    }
    if (st.size === offset) return;

    const toRead = st.size - offset;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(toRead);
      const n = readSync(fd, buf, 0, toRead, offset);
      offset += n;
      const text = carry + buf.subarray(0, n).toString("utf8");
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) onLine(part);
    } finally {
      closeSync(fd);
    }
  };

  const timer = setInterval(readNew, 50);
  const watcher = watch(dirname(path), { persistent: false }, () => readNew());
  readNew();

  return () => {
    clearInterval(timer);
    watcher.close();
  };
}

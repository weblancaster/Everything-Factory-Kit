import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { basename } from "node:path";
import { scrubValue } from "../scrub";

export type ActivityKind = "tool" | "text" | "gate";
export type ActivityLine = { kind: ActivityKind; line: string };

export type Follower = { stop: () => void };

const asObj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const trim200 = (s: string): string => s.slice(0, 200);

export function parseActivityLine(fileName: string, rawLine: string): ActivityLine {
  const gate = basename(fileName) === "pr-gates.log";
  const textKind: ActivityKind = gate ? "gate" : "text";
  const cleaned = trim200(String(scrubValue(rawLine.trim())));
  if (cleaned === "") return { kind: textKind, line: "" };

  try {
    const parsed = JSON.parse(rawLine) as unknown;
    const obj = asObj(parsed);
    if (!obj) return { kind: textKind, line: cleaned };

    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "tool_execution_start") {
      const tool = typeof obj.toolName === "string" ? obj.toolName : "tool";
      const args = asObj(obj.args);
      const path = typeof args?.path === "string" ? ` ${args.path}` : "";
      return { kind: "tool", line: trim200(String(scrubValue(`${tool}${path}`))) };
    }

    if (type === "assistant_message") {
      const msg = typeof obj.text === "string" ? obj.text : "assistant_message";
      return { kind: textKind, line: trim200(String(scrubValue(msg))) };
    }

    if (type === "tool_execution_end") {
      const tool = typeof obj.toolName === "string" ? obj.toolName : "tool";
      const status = typeof obj.status === "string" ? ` ${obj.status}` : "";
      return { kind: "tool", line: trim200(String(scrubValue(`${tool}${status}`))) };
    }

    if (type !== "") return { kind: textKind, line: trim200(String(scrubValue(type))) };
    return { kind: textKind, line: cleaned };
  } catch {
    return { kind: textKind, line: cleaned };
  }
}

export function followFile(path: string, onLine: (line: string) => void): Follower {
  let stopped = false;
  let offset = 0;
  let remainder = "";

  const readNew = () => {
    if (!existsSync(path)) return;
    const st = statSync(path);
    if (st.size < offset) {
      offset = 0;
      remainder = "";
    }
    if (st.size === offset) return;

    const fd = openSync(path, "r");
    try {
      const size = st.size - offset;
      const buf = Buffer.alloc(size);
      readSync(fd, buf, 0, size, offset);
      offset = st.size;
      const lines = (remainder + buf.toString("utf8")).split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    } finally {
      closeSync(fd);
    }
  };

  const timer = setInterval(() => {
    if (stopped) return;
    readNew();
  }, 100);

  readNew();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

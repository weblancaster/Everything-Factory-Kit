import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterConnectionChange, connectionLabel, connectRemote, disconnectRemote, loadConnection, newFactoryRemoteNote, validateConnection, INVALID_PASTE } from "./remote";

const a64 = "a".repeat(64);
const b64 = "b".repeat(64);

test("afterConnectionChange refetches mounted queries and moves to #factories", async () => {
  const qc = new QueryClient();
  let calls = 0;
  const obs = new QueryObserver(qc, { queryKey: ["factories"], queryFn: async () => ++calls });
  const unsub = obs.subscribe(() => undefined);
  await qc.fetchQuery({ queryKey: ["factories"], queryFn: async () => ++calls });
  const before = calls;
  const loc = { hash: "#f/a/inbox" };
  await afterConnectionChange(qc, loc);
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toBeGreaterThan(before);
  expect(loc.hash).toBe("#factories");
  unsub();
});

test("afterConnectionChange drops cached data of queries nobody observes", async () => {
  const qc = new QueryClient();
  await qc.fetchQuery({ queryKey: ["overview", "a"], queryFn: async () => "old computer" });
  await afterConnectionChange(qc, { hash: "" });
  expect(qc.getQueryData(["overview", "a"])).toBeUndefined();
});

test("validateConnection: shape check in either query order", () => {
  const rows: [string, string | null][] = [
    ["", null],
    ["   ", null],
    [`efk://h:7643?fp=${a64}&token=${b64}`, null],
    [`  efk://h:7643?fp=${a64}&token=${b64}\n`, null],
    [`efk://h:7643?token=${b64}&fp=${a64}`, null],
    [`efk://[::1]:7643?fp=${a64}&token=${b64}`, null],
    [`https://h:7643?fp=${a64}&token=${b64}`, INVALID_PASTE],
    [`efk://h:7643?fp=${"A".repeat(64)}&token=${b64}`, INVALID_PASTE],
    [`efk://h?fp=${a64}&token=${b64}`, INVALID_PASTE],
    [`efk://h:7643?fp=${a64}`, INVALID_PASTE],
  ];
  for (const [input, want] of rows) expect([input, validateConnection(input)]).toEqual([input, want]);
});

test("connectionLabel: This computer in local mode, the hostname in remote mode", () => {
  expect(connectionLabel(undefined)).toBe("This computer");
  expect(connectionLabel({ mode: "local" })).toBe("This computer");
  expect(connectionLabel({ mode: "remote", hostname: "ms-a2", address: "ms-a2:7643", version: "1", build: "b" })).toBe("ms-a2");
});

test("newFactoryRemoteNote: where factories are set up, and the two ways forward", () => {
  expect(newFactoryRemoteNote("ms-a2")).toBe("New factories are set up on the computer that runs them. Disconnect to set one up on this computer, or open EFK on ms-a2 to set one up there.");
});

test("bridge calls: command names and the trimmed connection argument", async () => {
  const seen: [string, unknown][] = [];
  const call = async (cmd: string, args?: Record<string, unknown>) => { seen.push([cmd, args]); return { mode: "local" }; };
  await loadConnection(call);
  await connectRemote(`  efk://h:7643?fp=${a64}&token=${b64} \n`, call);
  await disconnectRemote(call);
  expect(seen).toEqual([["remote_status", undefined], ["remote_connect", { connection: `efk://h:7643?fp=${a64}&token=${b64}` }], ["remote_disconnect", undefined]]);
});

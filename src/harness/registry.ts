import { PI_CAPABILITIES, detectPi, piInstallFiles } from "./adapters/pi";

export type HarnessId = "pi" | "none";
export type HarnessSource = "override" | "env" | "none";

export type HarnessStatus = {
  id: HarnessId;
  source: HarnessSource;
  signals: string[];
  capabilities: string[];
  install: {
    files: Array<{ path: string; content: string }>;
  };
};

function normalizeOverride(v: string | undefined): string {
  return (v ?? "").trim().toLowerCase();
}

export function detectHarness(env: Record<string, string | undefined>): HarnessStatus {
  const override = normalizeOverride(env.EFK_HARNESS_ADAPTER);

  if (override === "none") {
    return {
      id: "none",
      source: "override",
      signals: ["EFK_HARNESS_ADAPTER=none"],
      capabilities: [],
      install: { files: [] },
    };
  }

  if (override === "pi") {
    return {
      id: "pi",
      source: "override",
      signals: ["EFK_HARNESS_ADAPTER=pi"],
      capabilities: [...PI_CAPABILITIES],
      install: { files: piInstallFiles() },
    };
  }

  const pi = detectPi(env);
  if (pi) {
    return {
      id: pi.id,
      source: pi.source,
      signals: pi.signals,
      capabilities: [...PI_CAPABILITIES],
      install: { files: piInstallFiles() },
    };
  }

  return {
    id: "none",
    source: "none",
    signals: [],
    capabilities: [],
    install: { files: [] },
  };
}

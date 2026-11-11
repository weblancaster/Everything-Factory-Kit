export type PiDetection = {
  id: "pi";
  source: "env";
  signals: string[];
};

const PI_ENV_SIGNALS = [
  "PI_MODEL",
] as const;

export const PI_CAPABILITIES = ["model_env"] as const;

export function detectPi(env: Record<string, string | undefined>): PiDetection | null {
  const signals: string[] = [];

  for (const name of PI_ENV_SIGNALS) {
    const value = env[name]?.trim();
    if (value) signals.push(name);
  }

  if ((env.PI_CODING_AGENT ?? "").trim().toLowerCase() === "true") {
    signals.push("PI_CODING_AGENT=true");
  }

  if ((env.AI_AGENT ?? "").trim().toLowerCase() === "pi") {
    signals.push("AI_AGENT=pi");
  }

  if (signals.length === 0) return null;
  return { id: "pi", source: "env", signals };
}

export function piInstallFiles(): Array<{ path: string; content: string }> {
  return [];
}

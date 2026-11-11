import type { Finding } from "../commands/doctor";

export type Capability = "guard" | "role_skill" | "subagent" | "durable" | "board" | "ask" | "notify" | "model_env";

export type Detection = {
  signals: string[];
};

export type IntegrationFile = {
  path: string;
  content: string;
};

export type Integration = {
  id: string;
  capability: Capability;
  files: (root: string) => IntegrationFile[];
  doctor: (root: string) => Finding[];
};

export type HarnessFs = {
  root: string;
  exists: (path: string) => boolean;
};

export type HarnessAdapter = {
  id: string;
  detect: (env: NodeJS.ProcessEnv, fs: HarnessFs) => Detection | null;
  capabilities: () => Capability[];
  integrations: readonly Integration[];
};

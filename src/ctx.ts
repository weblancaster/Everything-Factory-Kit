import { join } from "node:path";
import type { Prompter } from "./prompter";
import type { Actor } from "./events";

export type Ctx = {
  root: string;
  now: () => Date;
  prompter: Prompter;
  /** If set, a mutation fails with STATE_VERSION_CONFLICT when the board has moved. */
  expectVersion: number | null;
  harness: string | null;
  model: string | null;
  actor: Actor;
  opId: string;
  /** Test seams for worker timing. */
  graceMs?: number;
  canaryTimeoutMs?: number;
  checkEnv?: Record<string, string>;
};

export const factoryDir = (ctx: Ctx) => join(ctx.root, ".factory");
export const configDir = (ctx: Ctx) => join(ctx.root, ".factory", "config");
export const configFile = (ctx: Ctx) => join(configDir(ctx), "factory.yaml");
export const fpath = (ctx: Ctx, ...p: string[]) => join(ctx.root, ".factory", ...p);

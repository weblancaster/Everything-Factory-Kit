import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { EfkError } from "../errors";

function isSourceCli(): boolean {
  const arg1 = process.argv[1] ?? "";
  return /\.[cm]?[jt]s$/i.test(arg1);
}

/** Run a .ts/.js file with efk's own runtime and pass through stdio and exit code. */
export async function execWithRuntime(file: string, args: string[]): Promise<number> {
  const target = resolve(file);
  if (!/\.[cm]?[jt]s$/i.test(target))
    throw new EfkError("USAGE", "efk exec expects a .ts/.js file", "Usage: efk exec <file.ts|file.js> [args]");

  const env = { ...process.env };
  if (!isSourceCli()) env.BUN_BE_BUN = "1";

  return await new Promise((done) => {
    const child = spawn(process.execPath, [target, ...args], { env, stdio: "inherit" });
    child.on("error", () => done(127));
    child.on("close", (code, signal) => {
      if (typeof code === "number") return done(code);
      if (signal) return done(1);
      return done(1);
    });
  });
}

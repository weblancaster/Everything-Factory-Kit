import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { EfkError } from "../errors";

const isSourceRun = (): boolean => {
  const self = process.argv[1] ?? "";
  return self.endsWith(".ts") || self.endsWith(".js") || self.endsWith(".mjs") || self.endsWith(".cjs");
};

const BOOTSTRAP = [
  "import { resolve } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
  "const [file, ...args] = Bun.argv.slice(1);",
  "if (!file) process.exit(2);",
  "delete process.env.BUN_BE_BUN;",
  "process.argv = [process.execPath, resolve(file), ...args];",
  "await import(pathToFileURL(resolve(file)).href);",
].join(" ");

/** Run a local .ts/.js script with efk's runtime and pass through stdio + exit status. */
export function execScript(file: string, args: string[]): Promise<number> {
  const target = resolve(file);
  const env = { ...process.env };
  if (!isSourceRun()) env.BUN_BE_BUN = "1";

  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ["-e", BOOTSTRAP, "--", target, ...args], {
      stdio: "inherit",
      env,
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        reject(new EfkError("EXEC_FAILED", `Script exited by signal ${signal}.`, "Check the script and try again."));
        return;
      }
      done(code ?? 1);
    });
  });
}

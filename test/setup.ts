import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.EFK_NOTIFY = "off";
delete process.env.EFK_USER_CONFIG;
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "efk-test-xdg-"));

for (const key of Object.keys(process.env)) {
  if (key.startsWith("HERMES_") || key.startsWith("PI_")) delete process.env[key];
}
delete process.env.CLAUDECODE;
delete process.env.AI_AGENT;

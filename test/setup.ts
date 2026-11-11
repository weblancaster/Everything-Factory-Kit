process.env.EFK_NOTIFY = "off";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("HERMES_") || key.startsWith("PI_")) delete process.env[key];
}
delete process.env.CLAUDECODE;
delete process.env.AI_AGENT;

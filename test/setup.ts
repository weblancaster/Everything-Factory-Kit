process.env.EFK_NOTIFY = "off";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("HERMES_")) delete process.env[key];
}

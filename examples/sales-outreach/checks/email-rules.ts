// L1: email <= 120 words, has an unsubscribe line, names prospect.json company, no unresolved {{ token.
import { readFileSync } from "node:fs";

const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const email = readFileSync(`${dir}/email.md`, "utf8");
  const prospect = JSON.parse(readFileSync(`${dir}/prospect.json`, "utf8")) as { company: string };
  const words = email.split(/\s+/).filter(Boolean).length;
  const unsub = /unsubscribe/i.test(email);
  const personalised = prospect.company !== "" && email.includes(prospect.company);
  process.exit(words <= 120 && unsub && personalised && !email.includes("{{") ? 0 : 1);
} catch {
  process.exit(1);
}

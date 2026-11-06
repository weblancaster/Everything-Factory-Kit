// L1: reply <= 200 words, names the customer, no $-amount unless the refund is approved, no email other than support@.
import { readFileSync } from "node:fs";

const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const reply = readFileSync(`${dir}/reply.md`, "utf8");
  const ticket = JSON.parse(readFileSync(`${dir}/ticket.json`, "utf8")) as { customer_name: string; refund_approved?: boolean };
  const words = reply.split(/\s+/).filter(Boolean).length;
  const named = ticket.customer_name !== "" && reply.includes(ticket.customer_name);
  const money = /\$\d/.test(reply) && !ticket.refund_approved;
  const emails = reply.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
  const foreign = emails.some((e) => !e.toLowerCase().startsWith("support@"));
  process.exit(words <= 200 && named && !money && !foreign ? 0 : 1);
} catch {
  process.exit(1);
}

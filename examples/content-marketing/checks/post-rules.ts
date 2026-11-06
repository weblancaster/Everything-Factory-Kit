// L1: post.md is 300-1500 words, sources.json has >= 1 source URL, every [n] cite resolves, no banned phrase.
import { readFileSync } from "node:fs";

const BANNED = ["game-changer", "revolutionary", "guaranteed results", "act now"];
const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const post = readFileSync(`${dir}/post.md`, "utf8");
  const sources = JSON.parse(readFileSync(`${dir}/sources.json`, "utf8")) as { n: number; url: string }[];
  const words = post.split(/\s+/).filter(Boolean).length;
  const hasUrl = sources.some((s) => /^https?:\/\//.test(s.url));
  const cites = [...post.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
  const resolved = cites.every((n) => sources.some((s) => s.n === n && /^https?:\/\//.test(s.url)));
  const lower = post.toLowerCase();
  const banned = BANNED.some((b) => lower.includes(b));
  process.exit(words >= 300 && words <= 1500 && hasUrl && resolved && !banned ? 0 : 1);
} catch {
  process.exit(1);
}

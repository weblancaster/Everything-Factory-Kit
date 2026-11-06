// L1 check: post.txt must be <=280 chars, contain >=1 link, and contain no banned phrase.
import { readFileSync } from "node:fs";
const BANNED = ["guaranteed returns", "act now", "click here", "100% free", "get rich"];
const dir = process.env.EFK_ARTIFACTS_DIR ?? ".";
try {
  const post = readFileSync(`${dir}/post.txt`, "utf8").trim();
  const ok = post.length <= 280 && /https?:\/\/\S+/.test(post) && !BANNED.some((b) => post.toLowerCase().includes(b));
  process.exit(ok ? 0 : 1);
} catch {
  process.exit(1);
}

// Exit 0 if the target file exists and is non-empty; otherwise exit 1.
import { statSync } from "node:fs";

const target = process.argv[2];
if (!target) process.exit(1);

try {
  const st = statSync(target);
  process.exit(st.isFile() && st.size > 0 ? 0 : 1);
} catch {
  process.exit(1);
}

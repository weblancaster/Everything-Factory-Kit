// Exit 0 iff EFK_ARTIFACTS_DIR exists and contains at least one non-empty regular file.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const artifactsDir = process.env.EFK_ARTIFACTS_DIR;
if (!artifactsDir) {
  console.error("missing EFK_ARTIFACTS_DIR");
  process.exit(1);
}

let root;
try {
  root = statSync(artifactsDir);
} catch {
  console.error("missing artifacts dir");
  process.exit(1);
}
if (!root.isDirectory()) {
  console.error("missing artifacts dir");
  process.exit(1);
}

const hasNonEmptyFile = (dir: string): boolean => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (hasNonEmptyFile(full)) return true;
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      if (statSync(full).size > 0) return true;
    } catch {
      // Ignore races/permission issues and continue scanning.
    }
  }
  return false;
};

if (!hasNonEmptyFile(artifactsDir)) {
  console.error("all artifacts are empty");
  process.exit(1);
}
process.exit(0);

import { upsertFactory } from "../../src/factories";

const root = process.argv[2];
if (!root) {
  process.stderr.write("missing root\n");
  process.exit(2);
}

upsertFactory(root);
process.stdout.write("ok\n");

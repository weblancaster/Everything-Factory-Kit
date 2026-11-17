// Compile Tailwind with our real styles.css (test-only tooling; not bundled).
import { compile } from "tailwindcss";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { UI_SRC } from "./css";

const DESKTOP = join(UI_SRC, "../..");

function pkgStyle(id: string): string {
  const dir = join(DESKTOP, "node_modules", id);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const style = pkg.exports?.["."]?.style ?? pkg.style ?? "index.css";
  return join(dir, style);
}

export async function compileCss(candidates: string[]): Promise<string> {
  const entry = join(UI_SRC, "styles.css");
  const compiler = await compile(readFileSync(entry, "utf8"), {
    base: UI_SRC,
    async loadStylesheet(id: string, base: string) {
      const path = id.startsWith(".") ? resolve(base, id) : pkgStyle(id);
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
    async loadModule() {
      throw new Error("plugins not supported in test compile");
    },
  });
  return compiler.build(candidates);
}

import { expect, test } from "bun:test";
import { tauriDeps } from "./useNotifier";

const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const LINUX_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("AC-3: tauriDeps registers no click listener on macOS and one on Windows and Linux", () => {
  expect(tauriDeps(MAC_UA).onAction).toBeUndefined();
  expect(typeof tauriDeps(WIN_UA).onAction).toBe("function");
  expect(typeof tauriDeps(LINUX_UA).onAction).toBe("function");
});

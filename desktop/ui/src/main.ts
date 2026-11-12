import { createController } from "./controller";
import { tauriApi } from "./api";

const app = document.querySelector<HTMLElement>("#app");
if (!app) throw new Error("#app not found");

const clock = {
  now: () => Date.now(),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (id: unknown) => clearInterval(id as number),
};

const controller = createController(tauriApi, clock, app);
void controller.start();

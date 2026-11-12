import { initialState, transition, type FactoryRow } from "./state";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("#app not found");

const now = Date.now();
const state = initialState(now);
const demoFactories: FactoryRow[] = [];
const next = transition(state, now, demoFactories, null, null);

app.innerHTML = `
  <div class="panel">
    <h1>EFK Desktop</h1>
    <p data-flow="${next.flow}">State: ${next.flow}</p>
  </div>
`;

import { createInterface } from "node:readline";

export interface Prompter {
  isInteractive(): boolean;
  /** Prints `prompt` and returns the line the human typed. */
  ask(prompt: string): Promise<string>;
}

export const ttyPrompter: Prompter = {
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: (prompt) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(prompt, (answer) => {
        rl.close();
        resolve(answer);
      });
    }),
};

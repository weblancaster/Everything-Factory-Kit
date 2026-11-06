import { randomInt } from "node:crypto";
import { EfkError } from "./errors";
import { sha256 } from "./hash";
import type { Ctx } from "./ctx";

const WORDS = [
  "amber", "anchor", "basil", "birch", "cobalt", "comet", "delta", "ember", "fennel", "flint", "garnet", "harbor",
  "indigo", "juniper", "kettle", "lantern", "maple", "nectar", "onyx", "pepper", "quartz", "raven", "saffron",
  "tundra", "umber", "velvet", "willow", "yarrow", "zephyr", "meadow", "copper", "orchid",
];

/** Founder gate: TTY required, then a random 6-word phrase must be typed back. Returns sha256 of the phrase. */
export async function founderChallenge(ctx: Ctx, what: string): Promise<string> {
  if (!ctx.prompter.isInteractive())
    throw new EfkError("APPROVAL_REQUIRES_TTY", `${what} needs a human at a terminal (stdin and stdout must be TTYs).`, "Run this command yourself in an interactive terminal.");
  const phrase = Array.from({ length: 6 }, () => WORDS[randomInt(WORDS.length)]).join(" ");
  const typed = await ctx.prompter.ask(`${what}\nType this phrase to confirm: ${phrase}\n> `);
  if (typed.trim().toLowerCase() !== phrase)
    throw new EfkError("APPROVAL_CHALLENGE_FAILED", "The phrase did not match.", "Run the command again and type the new phrase exactly.");
  return sha256(phrase);
}

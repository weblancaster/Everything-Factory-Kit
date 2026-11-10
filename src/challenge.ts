import { randomInt } from "node:crypto";
import { EfkError } from "./errors";
import { sha256 } from "./hash";
import type { Ctx } from "./ctx";
import type { Config } from "./config";

const WORDS = [
  "amber", "anchor", "basil", "birch", "cobalt", "comet", "delta", "ember", "fennel", "flint", "garnet", "harbor",
  "indigo", "juniper", "kettle", "lantern", "maple", "nectar", "onyx", "pepper", "quartz", "raven", "saffron",
  "tundra", "umber", "velvet", "willow", "yarrow", "zephyr", "meadow", "copper", "orchid",
];

export type ApprovalProof = {
  approved_via: "chat" | "tty";
  quote: string;
  quote_sha256: string;
  challenge_sha256: string | null;
};

/** Human gate: TTY required, then a random 6-word phrase must be typed back. Returns sha256 of the phrase. */
export async function humanChallenge(ctx: Ctx, what: string): Promise<string> {
  if (!ctx.prompter.isInteractive())
    throw new EfkError("APPROVAL_REQUIRES_TTY", `${what} needs a human at a terminal (stdin and stdout must be TTYs).`, "Run this command yourself in an interactive terminal.");
  const phrase = Array.from({ length: 6 }, () => WORDS[randomInt(WORDS.length)]).join(" ");
  const typed = await ctx.prompter.ask(`${what}\nType this phrase to confirm: ${phrase}\n> `);
  if (typed.trim().toLowerCase() !== phrase)
    throw new EfkError("APPROVAL_CHALLENGE_FAILED", "The phrase did not match.", "Run the command again and type the new phrase exactly.");
  return sha256(phrase);
}

export function assertRolePromptApprovalAllowed(): void {
  if ((process.env.EFK_ACTOR ?? "").startsWith("agent:"))
    throw new EfkError("APPROVAL_REFUSED", "Role prompt approval is refused for agent actors.", "Run this in your own terminal. In an IDE terminal set EFK_ACTOR=human:<you>.");
  if (process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH)
    throw new EfkError("APPROVAL_REFUSED", "Role prompt approval is refused from worker/check environments.", "Run this in your own terminal. In an IDE terminal set EFK_ACTOR=human:<you>.");
}

export async function humanApprovalProof(
  ctx: Ctx,
  cfg: Config,
  what: string,
  opts: { byChat: boolean; quote?: string },
): Promise<ApprovalProof> {
  if (opts.byChat) {
    if (cfg.approval !== "chat")
      throw new EfkError("APPROVAL_CHAT_DISABLED", "This factory uses terminal-only approvals.", "Use terminal approval, or set `approval: chat` in efk.yaml.");
    if (process.env.EFK_RUN_ID || process.env.EFK_CAPSULE_PATH)
      throw new EfkError("APPROVAL_FROM_WORKER", "Chat approval is refused from worker/check environments.", "Run this command from a human terminal session.");
    const quote = opts.quote?.trim() ?? "";
    if (quote === "")
      throw new EfkError("APPROVAL_QUOTE_REQUIRED", "Chat approval needs a non-empty human quote.", "Pass `--quote \"<human words>\"`.");
    return { approved_via: "chat", quote, quote_sha256: sha256(quote), challenge_sha256: null };
  }

  const challenge_sha256 = await humanChallenge(ctx, what);
  return { approved_via: "tty", quote: "typed terminal challenge", quote_sha256: challenge_sha256, challenge_sha256 };
}

// Backward-compatible aliases
export const founderChallenge = humanChallenge;
export const founderApprovalProof = humanApprovalProof;

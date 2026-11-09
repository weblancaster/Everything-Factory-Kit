import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { addSkill, approveSkill, listSkills, removeSkill, suggestSkills } from "../skills";

export async function skills(ctx: Ctx, args: string[], flags: { role?: string; query?: string; json?: boolean; byChat?: boolean }): Promise<unknown> {
  const [sub, sourceOrName] = args;
  switch (sub) {
    case "suggest":
      return suggestSkills(ctx, { role: flags.role, query: flags.query, json: flags.json });
    case "add":
      if (!sourceOrName) throw new EfkError("USAGE", "usage: efk skills add <source> --role <id>", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills add requires --role", "Run `efk --help`.");
      return addSkill(ctx, sourceOrName, flags.role);
    case "approve":
      if (!sourceOrName) throw new EfkError("USAGE", "usage: efk skills approve <name> --role <id>", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills approve requires --role", "Run `efk --help`.");
      if (flags.byChat) throw new EfkError("USAGE", "skills approve does not support --by-chat", "Run this command in your own terminal.");
      return await approveSkill(ctx, sourceOrName, flags.role);
    case "remove":
      if (!sourceOrName) throw new EfkError("USAGE", "usage: efk skills remove <name> [--role <id>]", "Run `efk --help`.");
      return removeSkill(ctx, sourceOrName, flags.role);
    case "list":
      return listSkills(ctx);
    default:
      throw new EfkError("USAGE", "usage: efk skills suggest|add|approve|remove|list", "Run `efk --help`.");
  }
}

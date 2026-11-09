import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { listSkills, refSkill, showSkill, suggestSkills, unrefSkill } from "../skills";

export async function skills(ctx: Ctx, args: string[], flags: { role?: string; query?: string; json?: boolean; note?: string }): Promise<unknown> {
  const [sub, source] = args;
  switch (sub) {
    case "suggest":
      return suggestSkills(ctx, { role: flags.role, query: flags.query, json: flags.json });
    case "show":
      if (!source) throw new EfkError("USAGE", "usage: efk skills show <source>", "Run `efk --help`.");
      return showSkill(ctx, source);
    case "ref":
      if (!source) throw new EfkError("USAGE", "usage: efk skills ref <source> --role <id> [--note <text>]", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills ref requires --role", "Run `efk --help`.");
      if (flags.note !== undefined && flags.note.length > 200) throw new EfkError("USAGE", "skills ref --note must be 200 characters or fewer", "Shorten --note and retry.");
      return refSkill(ctx, source, flags.role, flags.note);
    case "unref":
      if (!source) throw new EfkError("USAGE", "usage: efk skills unref <source> --role <id>", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills unref requires --role", "Run `efk --help`.");
      return unrefSkill(ctx, source, flags.role);
    case "list":
      return listSkills(ctx);
    case "add":
    case "approve":
    case "remove":
      throw new EfkError("USAGE", "usage: efk skills suggest|show|ref|unref|list", "Run `efk --help`.");
    default:
      throw new EfkError("USAGE", "usage: efk skills suggest|show|ref|unref|list", "Run `efk --help`.");
  }
}

import { EfkError } from "../errors";
import type { Ctx } from "../ctx";
import { auditSkill, listSkills, refSkill, showSkill, suggestSkills, unrefSkill } from "../skills";

export async function skills(ctx: Ctx, args: string[], flags: { role?: string; query?: string; json?: boolean; byChat?: boolean; note?: string; wide?: boolean; candidate?: string[] }): Promise<unknown> {
  const [sub, source] = args;
  switch (sub) {
    case "suggest":
      return suggestSkills(ctx, { role: flags.role, query: flags.query, json: flags.json, wide: flags.wide, candidates: flags.candidate });
    case "show":
      if (!source) throw new EfkError("USAGE", "usage: efk skills show <source>", "Run `efk --help`.");
      return showSkill(ctx, source);
    case "audit":
      if (!source) throw new EfkError("USAGE", "usage: efk skills audit <source>", "Run `efk --help`.");
      return auditSkill(ctx, source);
    case "ref":
      if (!source) throw new EfkError("USAGE", "usage: efk skills ref <source> --role <id> [--note <text>]", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills ref requires --role", "Run `efk --help`.");
      return refSkill(ctx, source, flags.role, flags.note);
    case "unref":
      if (!source) throw new EfkError("USAGE", "usage: efk skills unref <source> --role <id>", "Run `efk --help`.");
      if (!flags.role) throw new EfkError("USAGE", "skills unref requires --role", "Run `efk --help`.");
      return unrefSkill(ctx, source, flags.role);
    case "list":
      return listSkills(ctx);
    default:
      throw new EfkError("USAGE", "usage: efk skills suggest|audit|show|ref|unref|list", "Run `efk --help`.");
  }
}

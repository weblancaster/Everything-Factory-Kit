import { CEILINGS, normalizeError, runAction, type ActionError, type Call, type Ceiling } from "@/actions";

/** Same cap as Go `MaxAskBytes` and Rust `MAX_ROUTINE_BYTES`. */
export const MAX_REQUEST_BYTES = 64 << 10;

/** The only argv the composer sends: the text goes on stdin, never as argv; never an approval verb. */
export const askArgv = (id?: string): string[] => {
  const v = id?.trim();
  return v ? ["ask", "--file", "-", "--id", v] : ["ask", "--file", "-"];
};

/** Autonomous ask: preview (no token) or confirm (token). Rust adds `--via app`; the app never sends it. */
export const askAutonomousArgv = (id: string | undefined, ceiling: Ceiling, token?: string): string[] => {
  const v = id?.trim();
  const base = ["ask", "--autonomous", "--file", "-", ...(v ? ["--id", v] : []), "--up-to", ceiling];
  return token ? [...base, "--confirm", token] : base;
};

/** Read-only: what the applied config already self-approves (no token, no write). */
export const AUTONOMY_PROBE_ARGV = ["ask", "--autonomous", "--probe"];

export type AutonomyProbe = { self_approve_applied?: Partial<Record<Ceiling, boolean>>; kinds_forced_false?: string[]; review_role?: boolean };

/** The "Run autonomously" option is hidden only when every level already self-approves and no kind is pinned off. */
export const autonomyVisible = (p: AutonomyProbe | null | undefined): boolean => {
  if (!p) return false;
  const all = CEILINGS.every((k) => p.self_approve_applied?.[k] === true);
  return !(all && (p.kinds_forced_false ?? []).length === 0);
};

/** The desktop app always sends autonomous requests at this ceiling; there is no picker. */
export const AUTONOMOUS_CEILING: Ceiling = "reversible";

export const autonomousNote = (): string =>
  `It will run without approvals up to ${AUTONOMOUS_CEILING} effects: the plan review approves the plan and agents self-approve its effects.`;

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export function validateRequest(text: string): string | null {
  if (text.trim() === "") return "Describe what you want built.";
  if (utf8Bytes(text.trim()) > MAX_REQUEST_BYTES) return "Too long (max 64 KB).";
  return null;
}

/** Optional plan id: Go `idRe` (`^[A-Za-z0-9_-]+$`), and not flag-like (Rust). */
export function validatePlanId(id: string): string | null {
  const v = id.trim();
  if (v === "") return null;
  if (!/^[A-Za-z0-9_-]+$/.test(v) || v.startsWith("-")) return "Use letters, digits, - and _ (not starting with -).";
  return null;
}

/** Client mirror of `plan.Slug` for the placeholder only; the CLI decides the id. */
export function suggestedId(text: string): string {
  if (text.trim() === "") return "";
  let s = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length > 40) s = s.slice(0, 40).replace(/-+$/, "");
  return s || "request-…";
}

/** Cap of `requestTitle`, including the trailing "…" (Go `plan.RequestTitleRunes`). */
export const REQUEST_TITLE_RUNES = 60;

/**
 * Mirror of Go `plan.RequestTitle`: the first sentence (up to ". ", "? ", "! " or a newline; a
 * trailing "." dropped), at most 60 code points, cut at a word boundary with "…". Both sides run
 * the case table in internal/plan/testdata/request_titles.json.
 */
export function requestTitle(req: string): string {
  let s = req.trim();
  const nl = s.search(/[\r\n]/);
  if (nl >= 0) s = s.slice(0, nl);
  const end = s.search(/[.?!][ \t]/);
  if (end >= 0) s = s.slice(0, end + 1);
  s = s.trim().replace(/\.$/, "").trim();
  const r = Array.from(s);
  if (r.length <= REQUEST_TITLE_RUNES) return s;
  let cut = r.slice(0, REQUEST_TITLE_RUNES - 1);
  if (r[REQUEST_TITLE_RUNES - 1] !== " ") {
    const sp = cut.lastIndexOf(" ");
    if (sp > 0) cut = cut.slice(0, sp);
  }
  return cut.join("").replace(/ +$/, "") + "…";
}

/** Whether the applied config has a PLAN role; null while unknown (config show failed or loading). */
export function planRoleOf(roles: Record<string, { stage?: string }> | null | undefined): boolean | null {
  if (!roles) return null;
  return Object.values(roles).some((r) => r?.stage === "PLAN");
}

const COPY: Record<string, string> = {
  CONFIG_NOT_APPLIED: "This factory has no applied config. Run `efk apply` in the repo, then try again.",
  PLAN_ROLE_MISSING: "No planner role. Add a role with `stage: PLAN` to efk.yaml, run `efk apply`, then try again.",
  PLAN_EXISTS: "A plan with this id already exists. Pick another plan id or change the request.",
  ASK_INVALID: "The request must be UTF-8 text up to 64 KB.",
  WORKER_FORBIDDEN: "Workers can't send requests.",
  BOARD_LOCKED: "The factory is busy. Try again in a moment.",
  ACTION_REJECTED: "The app refused this request. Check the plan id and length.",
  AUTONOMY_NEEDS_REVIEW: "Autonomous requests need a plan reviewer role (stage: PLAN_REVIEW). Add one and run `efk apply`, or send without Run autonomously.",
  APPROVAL_STALE: "The request changed since you confirmed it. Send again to review the new confirmation.",
  USAGE: "The CLI refused the request. Check the plan id (letters, digits, - and _). If the installed efk is older than this app, update efk, then try again.",
};

export const requestErrorCopy = (e: ActionError): string => COPY[e.code] ?? e.remediation ?? e.message;

export type SendResult = { ok: true; planId: string } | { ok: false; error: ActionError };

export type AutonomousPreview = { ok: true; what: string; token: string; planId: string } | { ok: false; error: ActionError };

/** Step 1 of an autonomous send: preview (emits nothing) and return what the human approves plus its token. */
export async function previewAutonomous(call: Call, factory: string, text: string, id: string, ceiling: Ceiling): Promise<AutonomousPreview> {
  const invalid = validateRequest(text) ?? validatePlanId(id);
  if (invalid) return { ok: false, error: { code: "INVALID", message: invalid } };
  try {
    const out = (await runAction(call, factory, askAutonomousArgv(id, ceiling), text.trim())) as { what?: string; token?: string; plan_id?: string } | null;
    if (!out?.token || !out.what) return { ok: false, error: { code: "USAGE", message: "efk returned no confirmation token" } };
    return { ok: true, what: out.what, token: out.token, planId: out.plan_id ?? id.trim() };
  } catch (e) {
    return { ok: false, error: normalizeError(e) };
  }
}

/**
 * Validates, then sends `ask --file -` with the trimmed text on stdin. Returns the target plan id.
 * With `autonomous` (step 2, after previewAutonomous) it confirms the grant with the preview's token.
 */
export async function sendRequest(call: Call, factory: string, text: string, id: string, autonomous?: { ceiling: Ceiling; token: string }): Promise<SendResult> {
  const invalid = validateRequest(text) ?? validatePlanId(id);
  if (invalid) return { ok: false, error: { code: "INVALID", message: invalid } };
  try {
    const argv = autonomous ? askAutonomousArgv(id, autonomous.ceiling, autonomous.token) : askArgv(id);
    const out = (await runAction(call, factory, argv, text.trim())) as { plan_id?: string } | null;
    const pid = typeof out?.plan_id === "string" ? out.plan_id.replace(/^ask-/, "") : id.trim();
    return { ok: true, planId: pid };
  } catch (e) {
    return { ok: false, error: normalizeError(e) };
  }
}

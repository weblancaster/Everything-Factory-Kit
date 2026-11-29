// Pack relay: POST /api/packs on everythingfactory.io (Vercel Function, Node.js runtime).
// It lets anyone share a pack without a GitHub account: it opens (or updates) the pull request on
// the registry repo with the efk-packs GitHub App. It stores nothing; GitHub is the only registry.
//
// Request:  {"pack": <schema 2 pack, no edit_key_sha256>, "edit_key": "<64 lowercase hex>"}  (≤ 96 KB)
// Response: 200 {"pr_url", "id", "updated"} | 4xx/5xx {"error_code", "message"}
// Env: EFK_PACKS_APP_ID, EFK_PACKS_APP_KEY (PEM; literal \n allowed), EFK_PACKS_INSTALLATION_ID.
// Never log a request body, the edit key or a token.
import { createHash, createSign } from "node:crypto";

export const REPO = "weblancaster/efk-packs";
const API = "https://api.github.com";
const MAX_BODY = 96 * 1024;
const MAX_FILE = 64 * 1024; // efk's market.MaxPackBytes and check-pack.sh: a bigger file can never be installed
export const MAX_OPEN_PRS = 50;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/;
const WF_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const PACK_KEYS = ["schema", "id", "name", "summary", "author", "edit_key_sha256", "goals", "constraints", "never_without_me", "workflows"];
const WF_KEYS = ["id", "name", "trigger", "schedule", "steps", "checked_by", "done_when", "ships_to"];
const STEP_KEYS = ["do", "inputs", "outputs", "tool", "human_decides"];
const KEY_RE = /^[0-9a-f]{64}$/;
// Same rules as Go internal/market contactRe and the registry's scripts/check-pack.sh.
const CONTACT_RE = {
  github: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/,
  x: /^[A-Za-z0-9_]{1,15}$/,
  website: /^https:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$/,
  email: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/,
};

export class RelayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message) => new RelayError(400, "MARKET_PACK_INVALID", message);
const upstream = (what, status) => new RelayError(502, "MARKET_PUBLISH_FAILED", `GitHub ${what}: HTTP ${status}`);

export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
const only = (o, keys) => isObj(o) && Object.keys(o).every((k) => keys.includes(k));
const line = (v, max) => typeof v === "string" && v.trim() !== "" && [...v].length <= max && !/[\r\n]/.test(v);
const lines = (v, max, n) => Array.isArray(v) && v.length <= n && v.every((x) => line(x, max));
const optLines = (v, max, n) => v === undefined || lines(v, max, n);
const optLine = (v, max) => v === undefined || line(v, max);

/** The schema 2 structure, the same rules as the registry's scripts/check-pack.sh; returns the first
 *  problem or "". efk validates more (limits, the audit scan); the owner's review runs that. */
export function structureProblem(p) {
  if (!only(p, PACK_KEYS)) return "pack: unknown key";
  if (!line(p.name, 80)) return "name: 1-80 characters, one line";
  if (!line(p.summary, 280)) return "summary: 1-280 characters, one line";
  if (!lines(p.goals, 300, 20) || p.goals.length === 0) return "goals: 1-20 items, each 1-300 characters, one line";
  if (!optLines(p.constraints, 300, 20)) return "constraints: at most 20 items, each 1-300 characters, one line";
  if (!optLines(p.never_without_me, 300, 20)) return "never_without_me: at most 20 items, each 1-300 characters, one line";
  if (!Array.isArray(p.workflows) || p.workflows.length === 0 || p.workflows.length > 10) return "workflows: 1-10 workflows";
  const ids = new Set();
  for (const w of p.workflows) {
    if (!only(w, WF_KEYS) || typeof w.id !== "string" || !WF_ID_RE.test(w.id) || ids.has(w.id)) return "workflows: bad or duplicate id, or unknown key";
    ids.add(w.id);
    if (!line(w.name, 120) || !line(w.trigger, 200) || !line(w.done_when, 300)) return `workflow ${w.id}: name, trigger and done_when are required, one line`;
    if (!optLine(w.schedule, 200) || !optLine(w.checked_by, 120) || !optLine(w.ships_to, 120)) return `workflow ${w.id}: schedule, checked_by and ships_to are one line`;
    if (!Array.isArray(w.steps) || w.steps.length === 0 || w.steps.length > 20) return `workflow ${w.id}: 1-20 steps`;
    for (const st of w.steps) {
      if (!only(st, STEP_KEYS) || !line(st.do, 200)) return `workflow ${w.id}: each step needs do (one line) and only known keys`;
      if (!optLines(st.inputs, 200, 20) || !optLines(st.outputs, 200, 20) || !optLine(st.tool, 120)) return `workflow ${w.id}: step inputs, outputs and tool are one line each`;
      if (st.human_decides !== undefined && typeof st.human_decides !== "boolean") return `workflow ${w.id}: human_decides is true or false`;
    }
  }
  return "";
}

/** The registry file: the pack plus the key hash, 2-space JSON and a final newline. */
const packFile = (pack, hash) => JSON.stringify({ ...pack, edit_key_sha256: hash }, null, 2) + "\n";

/** Guards everything the relay writes: path id, schema 2 structure, author contact, edit key, size. */
export function checkSubmission(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw bad("body is not JSON");
  }
  const pack = body?.pack;
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) throw bad("pack: required object");
  if (pack.schema !== 2) throw bad("schema must be 2; update efk");
  if (typeof pack.id !== "string" || !ID_RE.test(pack.id)) throw bad(`id must match ${ID_RE.source}`);
  const a = pack.author;
  const re = a && typeof a === "object" ? CONTACT_RE[a.kind] : undefined;
  if (!re || typeof a.value !== "string" || a.value.length > 200 || !re.test(a.value)) {
    throw bad("author: kind is github, x, website or email, with a valid value");
  }
  if (typeof body.edit_key !== "string" || !KEY_RE.test(body.edit_key)) throw bad("edit_key must be 64 lowercase hex characters");
  const problem = structureProblem(pack);
  if (problem) throw bad(problem);
  const { edit_key_sha256: _ignored, ...clean } = pack;
  if (Buffer.byteLength(packFile(clean, "0".repeat(64)), "utf8") > MAX_FILE) {
    throw bad("pack is over 64 KB once written; remove a workflow or shorten the text");
  }
  return { pack: clean, key: body.edit_key };
}

export function appJWT(appId, pem, nowSec) {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(pem).toString("base64url")}`;
}

const HEADERS = { accept: "application/vnd.github+json", "user-agent": "efk-packs-relay", "x-github-api-version": "2022-11-28" };

export async function installationToken(env, fetchImpl, nowSec) {
  const jwt = appJWT(env.EFK_PACKS_APP_ID, env.EFK_PACKS_APP_KEY.replace(/\\n/g, "\n"), nowSec);
  const r = await fetchImpl(`${API}/app/installations/${env.EFK_PACKS_INSTALLATION_ID}/access_tokens`, {
    method: "POST",
    headers: { ...HEADERS, authorization: `Bearer ${jwt}` },
  });
  if (r.status !== 201) throw upstream("installation token", r.status);
  return (await r.json()).token;
}

export function githubClient(token, fetchImpl) {
  return async (method, path, body) => {
    const r = await fetchImpl(API + path, {
      method,
      headers: { ...HEADERS, authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  };
}

/** Opens or updates the pack's pull request. State comes from the open PR, never from a leftover branch:
 *  - an open in-repo PR from pack/<id>: the pending version is on that branch; add a commit to it;
 *  - no open PR: main is the truth. pack/<id> is (re)set to main's head (a branch left by a closed PR
 *    or a failed call is discarded), the file is written there, and a new PR is opened. */
export async function submit({ pack, key }, gh) {
  const hash = sha256hex(key);
  const branch = `pack/${pack.id}`;
  const path = `packs/${pack.id}/pack.json`;
  const file = packFile(pack, hash);
  const open = await gh("GET", `/repos/${REPO}/pulls?state=open&per_page=100`);
  if (open.status !== 200) throw upstream("open pull requests", open.status);
  // Fork PRs (anyone's, on a public repo) neither count against the queue nor stand in for ours.
  const own = open.json.filter((p) => p.head?.repo?.full_name === REPO);
  let pr = own.find((p) => p.head.ref === branch);
  if (!pr && own.length >= MAX_OPEN_PRS) {
    throw new RelayError(503, "MARKET_PUBLISH_FAILED", "The review queue is full; try again tomorrow.");
  }
  const base = pr ? branch : "main";
  const cur = await gh("GET", `/repos/${REPO}/contents/${path}?ref=${encodeURIComponent(base)}`);
  if (cur.status !== 200 && cur.status !== 404) throw upstream("pack file", cur.status);
  const updated = cur.status === 200;
  let current = "";
  if (updated) {
    current = Buffer.from(cur.json.content ?? "", "base64").toString("utf8");
    let existing = {};
    try {
      existing = JSON.parse(current);
    } catch {
      existing = {};
    }
    if (existing.edit_key_sha256 !== hash) {
      throw new RelayError(403, "MARKET_KEY_MISMATCH", `pack id ${pack.id} was shared with another edit key`);
    }
  }
  if (pr && current === file) return { pr_url: pr.html_url, id: pack.id, updated: false }; // nothing changed
  if (!pr) {
    const main = await gh("GET", `/repos/${REPO}/git/ref/heads/main`);
    if (main.status !== 200) throw upstream("main", main.status);
    const sha = main.json.object.sha;
    const ref = await gh("GET", `/repos/${REPO}/git/ref/heads/${branch}`);
    if (ref.status === 200) {
      const reset = await gh("PATCH", `/repos/${REPO}/git/refs/heads/${branch}`, { sha, force: true });
      if (reset.status !== 200) throw upstream("reset branch", reset.status);
    } else if (ref.status === 404) {
      const made = await gh("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${branch}`, sha });
      if (made.status !== 201) throw upstream("create branch", made.status);
    } else {
      throw upstream("branch", ref.status);
    }
  }
  const put = await gh("PUT", `/repos/${REPO}/contents/${path}`, {
    message: `pack: ${pack.id}`,
    content: Buffer.from(file, "utf8").toString("base64"),
    branch,
    // Without an open PR the branch was just set to main, so main's blob sha is the branch's.
    ...(updated ? { sha: cur.json.sha } : {}),
  });
  if (put.status !== 200 && put.status !== 201) throw upstream("write pack file", put.status);
  if (!pr) {
    const made = await gh("POST", `/repos/${REPO}/pulls`, {
      title: `pack: ${pack.id}`,
      head: branch,
      base: "main",
      body: [
        "Shared with efk through the pack relay.",
        "",
        `- id: \`${pack.id}\``,
        `- author: ${pack.author.kind} \`${pack.author.value}\``,
        `- update of a listed pack: ${updated ? "yes" : "no"}`,
        "",
        "Review: `gh pr checkout <n> --repo " + REPO + "`, then `efk pack validate " + path + "`.",
      ].join("\n"),
    });
    if (made.status !== 201) throw upstream("open pull request", made.status);
    pr = made.json;
  }
  return { pr_url: pr.html_url, id: pack.id, updated };
}

const reply = (status, body) => Response.json(body, { status });

export async function handle(request, { env, fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) }) {
  try {
    if (request.method !== "POST") throw new RelayError(405, "MARKET_PUBLISH_FAILED", "POST a pack");
    if (Number(request.headers.get("content-length") || 0) > MAX_BODY) throw new RelayError(413, "MARKET_PACK_INVALID", "body is over 96 KB");
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_BODY) throw new RelayError(413, "MARKET_PACK_INVALID", "body is over 96 KB");
    const sub = checkSubmission(text);
    if (!env.EFK_PACKS_APP_ID || !env.EFK_PACKS_APP_KEY || !env.EFK_PACKS_INSTALLATION_ID) {
      throw new RelayError(503, "MARKET_PUBLISH_FAILED", "The pack relay is not configured yet.");
    }
    const token = await installationToken(env, fetchImpl, nowSec());
    return reply(200, await submit(sub, githubClient(token, fetchImpl)));
  } catch (e) {
    if (e instanceof RelayError) return reply(e.status, { error_code: e.code, message: e.message });
    console.error("pack relay: unexpected error:", e instanceof Error ? e.name : typeof e);
    return reply(502, { error_code: "MARKET_PUBLISH_FAILED", message: "The pack relay failed; try again later." });
  }
}

export function POST(request) {
  return handle(request, { env: process.env });
}

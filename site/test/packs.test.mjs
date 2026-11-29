// Tests for the pack relay: `node --test site/test/` (make site-test). No network: fetch is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { appJWT, checkSubmission, handle, MAX_OPEN_PRS, REPO, sha256hex } from "../api/packs.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });
const ENV = { EFK_PACKS_APP_ID: "123", EFK_PACKS_APP_KEY: PEM.replace(/\n/g, "\\n"), EFK_PACKS_INSTALLATION_ID: "456" };
const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);

const pack = (over = {}) => ({
  schema: 2, id: "weekly-newsletter", name: "Weekly newsletter", summary: "Drafts a newsletter.",
  author: { kind: "github", value: "alice" }, goals: ["Send one newsletter a week"],
  workflows: [{ id: "newsletter", name: "Newsletter", trigger: "Mondays", done_when: "A draft exists", steps: [{ do: "Draft it" }] }],
  ...over,
});
const req = (body, method = "POST") =>
  new Request("https://everythingfactory.io/api/packs", { method, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

/** A fake GitHub: routes "METHOD path" to [status, json]; records every call. */
function fakeGitHub(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const key = `${init.method} ${url.replace("https://api.github.com", "")}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization });
    const hit = routes[key] ?? (key.startsWith("POST /app/installations/456/access_tokens") ? [201, { token: "ghs_test" }] : [404, { message: "Not Found" }]);
    return new Response(JSON.stringify(hit[1]), { status: hit[0] });
  };
  return { calls, fetchImpl, keys: () => calls.map((c) => c.key) };
}

const P = `/repos/${REPO}`;
const own = (ref, url) => ({ head: { ref, repo: { full_name: REPO } }, html_url: url });
const fork = (ref) => ({ head: { ref, repo: { full_name: "mallory/efk-packs" } }, html_url: "https://github.com/weblancaster/efk-packs/pull/666" });
const FILE = `${P}/contents/packs/weekly-newsletter/pack.json`;
const NOW = 1_800_000_000;
const run = (body, gh, env = ENV) => handle(req(body), { env, fetchImpl: gh.fetchImpl, nowSec: () => NOW });

test("a new pack: branch from main, file with the key hash, one pull request", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base1" } }],
    [`POST ${P}/git/refs`]: [201, {}],
    [`PUT ${FILE}`]: [201, {}],
    [`POST ${P}/pulls`]: [201, { html_url: "https://github.com/weblancaster/efk-packs/pull/1" }],
  });
  const r = await run({ pack: pack({ edit_key_sha256: "f".repeat(64) }), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { pr_url: "https://github.com/weblancaster/efk-packs/pull/1", id: "weekly-newsletter", updated: false });
  assert.deepEqual(gh.keys(), [
    "POST /app/installations/456/access_tokens",
    `GET ${P}/pulls?state=open&per_page=100`,
    `GET ${FILE}?ref=main`,
    `GET ${P}/git/ref/heads/main`,
    `GET ${P}/git/ref/heads/pack/weekly-newsletter`,
    `POST ${P}/git/refs`,
    `PUT ${FILE}`,
    `POST ${P}/pulls`,
  ]);
  assert.match(gh.calls[0].auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(gh.calls[1].auth, "Bearer ghs_test");
  assert.deepEqual(gh.calls[5].body, { ref: "refs/heads/pack/weekly-newsletter", sha: "base1" });
  const put = gh.calls[6].body;
  assert.equal(put.branch, "pack/weekly-newsletter");
  assert.equal(put.sha, undefined);
  const file = JSON.parse(Buffer.from(put.content, "base64").toString("utf8"));
  assert.equal(file.edit_key_sha256, sha256hex(KEY), "the client's edit_key_sha256 is replaced by the hash of its key");
  assert.deepEqual(file.author, { kind: "github", value: "alice" });
  assert.ok(!JSON.stringify(gh.calls).includes(KEY), "the key itself never leaves the relay");
  const prBody = gh.calls[7].body;
  assert.equal(prBody.head, "pack/weekly-newsletter");
  assert.equal(prBody.base, "main");
  assert.match(prBody.body, /- author: github `alice`/);
});

test("an update while the pull request is open: same branch, same key, no second pull request", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, [own("pack/weekly-newsletter", "https://github.com/weblancaster/efk-packs/pull/1")]],
    [`GET ${FILE}?ref=pack%2Fweekly-newsletter`]: [200, { sha: "blob1", content: b64({ edit_key_sha256: sha256hex(KEY) }) }],
    [`PUT ${FILE}`]: [200, {}],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { pr_url: "https://github.com/weblancaster/efk-packs/pull/1", id: "weekly-newsletter", updated: true });
  assert.equal(gh.calls.find((c) => c.key === `PUT ${FILE}`).body.sha, "blob1");
  assert.ok(!gh.keys().includes(`POST ${P}/pulls`));
  assert.ok(!gh.keys().some((k) => k.includes("/git/ref")), "an open PR's branch is used as it is");
});

test("sharing the same pack again while its PR is open writes nothing", async () => {
  const same = JSON.stringify({ ...pack(), edit_key_sha256: sha256hex(KEY) }, null, 2) + "\n";
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, [own("pack/weekly-newsletter", "https://github.com/weblancaster/efk-packs/pull/1")]],
    [`GET ${FILE}?ref=pack%2Fweekly-newsletter`]: [200, { sha: "blob1", content: Buffer.from(same).toString("base64") }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { pr_url: "https://github.com/weblancaster/efk-packs/pull/1", id: "weekly-newsletter", updated: false });
  assert.ok(!gh.keys().some((k) => k.startsWith("PUT") || k.startsWith("POST /repos")));
});

test("a branch left by a closed PR or a failed call is reset to main, so a squatter's key cannot lock the id", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base9" } }],
    [`GET ${P}/git/ref/heads/pack/weekly-newsletter`]: [200, { object: { sha: "squat1" } }],
    [`PATCH ${P}/git/refs/heads/pack/weekly-newsletter`]: [200, {}],
    [`PUT ${FILE}`]: [201, {}],
    [`POST ${P}/pulls`]: [201, { html_url: "https://github.com/weblancaster/efk-packs/pull/3" }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { pr_url: "https://github.com/weblancaster/efk-packs/pull/3", id: "weekly-newsletter", updated: false });
  assert.deepEqual(gh.calls.find((c) => c.key.startsWith("PATCH")).body, { sha: "base9", force: true });
  assert.ok(!gh.keys().some((k) => k.includes("?ref=pack")), "the leftover branch's file is never read");
  assert.equal(gh.calls.find((c) => c.key === `PUT ${FILE}`).body.sha, undefined);
  const bad = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base9" } }],
    [`GET ${P}/git/ref/heads/pack/weekly-newsletter`]: [200, {}],
    [`PATCH ${P}/git/refs/heads/pack/weekly-newsletter`]: [422, {}],
  });
  const r2 = await run({ pack: pack(), edit_key: KEY }, bad);
  assert.equal(r2.status, 502);
  assert.equal((await r2.json()).message, "GitHub reset branch: HTTP 422");
});

test("fork PRs neither fill the queue nor stand in for the pack's PR", async () => {
  const forks = [...Array.from({ length: MAX_OPEN_PRS }, (_, i) => fork(`pack/p${i}`)), fork("pack/weekly-newsletter")];
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, forks],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base1" } }],
    [`POST ${P}/git/refs`]: [201, {}],
    [`PUT ${FILE}`]: [201, {}],
    [`POST ${P}/pulls`]: [201, { html_url: "https://github.com/weblancaster/efk-packs/pull/4" }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).pr_url, "https://github.com/weblancaster/efk-packs/pull/4");
});

test("an update of a listed pack: new branch from main, file sha from main, a new pull request", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${FILE}?ref=main`]: [200, { sha: "blobmain", content: b64({ edit_key_sha256: sha256hex(KEY) }) }],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base1" } }],
    [`POST ${P}/git/refs`]: [201, {}],
    [`PUT ${FILE}`]: [200, {}],
    [`POST ${P}/pulls`]: [201, { html_url: "https://github.com/weblancaster/efk-packs/pull/2" }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).updated, true);
  assert.equal(gh.calls.find((c) => c.key === `PUT ${FILE}`).body.sha, "blobmain");
  assert.match(gh.calls.find((c) => c.key === `POST ${P}/pulls`).body.body, /update of a listed pack: yes/);
});

test("another key cannot update a pack, and nothing is written", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${FILE}?ref=main`]: [200, { sha: "blobmain", content: b64({ edit_key_sha256: sha256hex(OTHER) }) }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { error_code: "MARKET_KEY_MISMATCH", message: "pack id weekly-newsletter was shared with another edit key" });
  assert.ok(!gh.keys().some((k) => k.startsWith("PUT") || k.startsWith(`POST ${P}`)));
});

test("a full review queue refuses new packs but still takes updates to an open one", async () => {
  const full = Array.from({ length: MAX_OPEN_PRS }, (_, i) => own(`pack/p${i}`, `u${i}`));
  const gh = fakeGitHub({ [`GET ${P}/pulls?state=open&per_page=100`]: [200, full] });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).message, "The review queue is full; try again tomorrow.");
  const mine = [...full.slice(1), own("pack/weekly-newsletter", "https://github.com/weblancaster/efk-packs/pull/9")];
  const gh2 = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, mine],
    [`GET ${FILE}?ref=pack%2Fweekly-newsletter`]: [200, { sha: "blob1", content: b64({ edit_key_sha256: sha256hex(KEY) }) }],
    [`PUT ${FILE}`]: [200, {}],
  });
  const r2 = await run({ pack: pack(), edit_key: KEY }, gh2);
  assert.equal(r2.status, 200);
});

test("bad submissions are refused before any GitHub call", async () => {
  const cases = [
    ["not json", "{", "body is not JSON"],
    ["no pack", { edit_key: KEY }, "pack: required object"],
    ["schema 1", { pack: pack({ schema: 1 }), edit_key: KEY }, "schema must be 2; update efk"],
    ["path id", { pack: pack({ id: "../x" }), edit_key: KEY }, "id must match"],
    ["no author", { pack: pack({ author: undefined }), edit_key: KEY }, "author: kind is"],
    ["bad kind", { pack: pack({ author: { kind: "mastodon", value: "a" } }), edit_key: KEY }, "author: kind is"],
    ["backtick", { pack: pack({ author: { kind: "x", value: "a`b" } }), edit_key: KEY }, "author: kind is"],
    ["http site", { pack: pack({ author: { kind: "website", value: "http://a.dev" } }), edit_key: KEY }, "author: kind is"],
    ["short key", { pack: pack(), edit_key: "abc" }, "edit_key must be 64"],
    ["github dash", { pack: pack({ author: { kind: "github", value: "alice-" } }), edit_key: KEY }, "author: kind is"],
    ["unknown key", { pack: pack({ gates: ["make"] }), edit_key: KEY }, "pack: unknown key"],
    ["no goals", { pack: pack({ goals: [] }), edit_key: KEY }, "goals: 1-20 items"],
    ["newline", { pack: pack({ name: "a\nb" }), edit_key: KEY }, "name: 1-80 characters"],
    ["no done_when", { pack: pack({ workflows: [{ id: "w", name: "W", trigger: "t", steps: [{ do: "s" }] }] }), edit_key: KEY }, "workflow w: name, trigger and done_when"],
    ["examples", { pack: pack({ workflows: [{ id: "w", name: "W", trigger: "t", done_when: "d", examples: ["x"], steps: [{ do: "s" }] }] }), edit_key: KEY }, "workflows: bad or duplicate id, or unknown key"],
    ["dup wf", { pack: pack({ workflows: [pack().workflows[0], pack().workflows[0]] }), edit_key: KEY }, "workflows: bad or duplicate id"],
    ["step key", { pack: pack({ workflows: [{ id: "w", name: "W", trigger: "t", done_when: "d", steps: [{ do: "s", run: "rm -rf /" }] }] }), edit_key: KEY }, "workflow w: each step needs do"],
    ["human_decides", { pack: pack({ workflows: [{ id: "w", name: "W", trigger: "t", done_when: "d", steps: [{ do: "s", human_decides: "yes" }] }] }), edit_key: KEY }, "workflow w: human_decides"],
  ];
  for (const [name, body, msg] of cases) {
    const gh = fakeGitHub({});
    const r = await run(body, gh);
    assert.equal(r.status, 400, name);
    const j = await r.json();
    assert.equal(j.error_code, "MARKET_PACK_INVALID", name);
    assert.ok(j.message.startsWith(msg), `${name}: ${j.message}`);
    assert.equal(gh.calls.length, 0, name);
  }
});

test("size, method and missing configuration", async () => {
  const gh = fakeGitHub({});
  // Under the 96 KB body cap, but over 64 KB once pretty-printed: refused before any GitHub call.
  const step = { do: "s", inputs: Array.from({ length: 20 }, () => "i".repeat(150)) };
  const wide = pack({ workflows: Array.from({ length: 2 }, (_, i) => ({ id: `w${i}`, name: "W", trigger: "t", done_when: "d", steps: Array.from({ length: 12 }, () => step) })) });
  const body = JSON.stringify({ pack: wide, edit_key: KEY });
  assert.ok(Buffer.byteLength(body) < 96 * 1024 && Buffer.byteLength(JSON.stringify(wide, null, 2)) > 64 * 1024, "fixture sits between the caps");
  const over = await run(body, gh);
  assert.equal(over.status, 400);
  assert.match((await over.json()).message, /^pack is over 64 KB once written/);
  const big = await run(JSON.stringify({ pack: pack({ summary: "x".repeat(100 * 1024) }), edit_key: KEY }), gh);
  assert.equal(big.status, 413);
  const get = await handle(req(null, "GET"), { env: ENV, fetchImpl: gh.fetchImpl });
  assert.equal(get.status, 405);
  const unconfigured = await run({ pack: pack(), edit_key: KEY }, gh, {});
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).message, "The pack relay is not configured yet.");
  assert.equal(gh.calls.length, 0);
});

test("GitHub failures are 502 and never echo the key", async () => {
  const gh = fakeGitHub({
    [`GET ${P}/pulls?state=open&per_page=100`]: [200, []],
    [`GET ${P}/git/ref/heads/main`]: [200, { object: { sha: "base1" } }],
    [`POST ${P}/git/refs`]: [201, {}],
    [`PUT ${FILE}`]: [500, { message: "boom" }],
  });
  const r = await run({ pack: pack(), edit_key: KEY }, gh);
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.deepEqual(JSON.parse(text), { error_code: "MARKET_PUBLISH_FAILED", message: "GitHub write pack file: HTTP 500" });
  assert.ok(!text.includes(KEY));
  const tok = fakeGitHub({ "POST /app/installations/456/access_tokens": [401, {}] });
  const r2 = await run({ pack: pack(), edit_key: KEY }, tok);
  assert.equal(r2.status, 502);
  assert.equal((await r2.json()).message, "GitHub installation token: HTTP 401");
});

test("the app JWT is RS256, signed by the key, valid for 9 minutes from a minute ago", () => {
  const jwt = appJWT("123", PEM, NOW);
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url")), { iat: NOW - 60, exp: NOW + 540, iss: "123" });
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url")));
});

test("checkSubmission drops a client-sent edit_key_sha256", () => {
  const { pack: p } = checkSubmission(JSON.stringify({ pack: pack({ edit_key_sha256: "0".repeat(64) }), edit_key: KEY }));
  assert.equal(p.edit_key_sha256, undefined);
});

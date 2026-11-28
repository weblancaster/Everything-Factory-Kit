import { expect, test } from "bun:test";
import { renderToStaticMarkup as html } from "react-dom/server";
import { ConnectionView, type ConnectionState } from "./Connection";

const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
const noop = () => undefined;
const view = (state: ConnectionState) => html(<ConnectionView state={state} onChange={noop} onConnect={noop} onDisconnect={noop} onRetry={noop} onClose={noop} />);
const a64 = "a".repeat(64);
const b64 = "b".repeat(64);
const good = `efk://ms-a2:7643?fp=${a64}&token=${b64}`;
const remote = { mode: "remote" as const, hostname: "ms-a2", address: "ms-a2:7643", version: "0.9.0", build: "abc1234" };
const unreachable = { code: "REMOTE_UNREACHABLE", message: "Cannot reach the EFK server at ms-a2:7643: connection refused", remediation: "Check that efk serve runs on that computer." };
const connectBtn = /<button[^>]*>(<span[^>]*>)?Connect(<\/span>)?<\/button>/;
const disabledConnect = /<button[^>]*disabled=""[^>]*>(<span[^>]*>)?Connect<\/span><\/button>/;

test("modal title is Connection", () => {
  expect(view({ status: "loading" })).toContain('<h2 id="modal-title" class="m-0 text-body font-semibold">Connection</h2>');
});

test("loading: role=status Loading", () => {
  const out = view({ status: "loading" });
  expect(out).toMatch(/<p role="status"[^>]*>[\s\S]*Loading<\/p>/);
});

test("load error: alert copy and Retry", () => {
  const out = view({ status: "error" });
  expect(out).toMatch(/role="alert"[^>]*>Could not read the connection</);
  expect(text(out)).toContain("Retry");
});

test("local, empty: copy, textarea attributes, help with code, Connect disabled", () => {
  const out = view({ status: "local", value: "", busy: false });
  const t = text(out);
  expect(t).toContain("This app controls the factories on this computer.");
  expect(out).toMatch(/<label[^>]*for="connection-string"[^>]*>Connect to another computer<\/label>/);
  const ta = out.match(/<textarea[^>]*>/)![0];
  expect(ta).toContain('id="connection-string"');
  expect(ta).toContain('rows="3"');
  expect(ta).toContain('placeholder="efk://host:7643?fp=…&amp;token=…"');
  expect(ta).toContain('spellCheck="false"');
  expect(ta).toContain('autoComplete="off"');
  expect(ta).not.toContain("readOnly");
  expect(t).toContain("On the EFK computer run efk serve --listen <its VPN or LAN address>:7643 , then efk serve pair --name <this computer> --address <that address>:7643 , and paste the line it prints. Use a VPN such as Tailscale to connect from outside your network.".replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  expect(out).toContain("<code");
  expect(out).toMatch(disabledConnect);
  expect(out).not.toContain('role="alert"');
});

test("local, invalid paste: inline alert and Connect disabled", () => {
  const out = view({ status: "local", value: "https://nope", busy: false });
  expect(out).toMatch(/role="alert"[^>]*>Paste the whole line efk serve pair printed\.</);
  expect(out).toMatch(disabledConnect);
});

test("local, valid paste: Connect enabled, no alert", () => {
  const out = view({ status: "local", value: good, busy: false });
  expect(out).toMatch(connectBtn);
  expect(out).not.toMatch(disabledConnect);
  expect(out).not.toContain('role="alert"');
});

test("connecting: Connecting… disabled, textarea readOnly", () => {
  const out = view({ status: "local", value: good, busy: true });
  expect(out).toMatch(/<button[^>]*disabled=""[^>]*>(<span[^>]*>)?Connecting…/);
  expect(out.match(/<textarea[^>]*>/)![0]).toContain("readOnly");
});

test("connect error: message and remediation on their own lines, form stays filled", () => {
  const out = view({ status: "local", value: good, busy: false, error: { code: "REMOTE_UNAUTHORIZED", message: "missing or unknown token", remediation: "Pair this computer again." } });
  const alert = out.slice(out.indexOf('role="alert"'), out.indexOf("</div>", out.indexOf('role="alert"')));
  expect(alert).toContain(">missing or unknown token<");
  expect(alert).toContain(">Pair this computer again.<");
  expect(out).toContain(`${good}</textarea>`.replace(/&/g, "&amp;"));
  expect(out).toMatch(connectBtn);
});

test("connect error without remediation shows the message only", () => {
  const out = view({ status: "local", value: good, busy: false, error: { code: "CONNECTION_INVALID", message: "Paste the whole line" } });
  expect(text(out)).toContain("Paste the whole line");
});

test("remote, reachable: title, caption, paragraph, Disconnect; never the token", () => {
  const out = view({ status: "remote", conn: { ...remote, reachable: true }, busy: false });
  const t = text(out);
  expect(t).toContain("Connected to ms-a2");
  expect(out).toMatch(/class="[^"]*text-ink-2[^"]*">ms-a2:7643 · efk 0\.9\.0 \(abc1234\)</);
  expect(t).toContain("Every screen and action now runs on ms-a2. Approvals you give here count as your yes on that computer.");
  expect(t).toContain("Disconnect");
  expect(out).not.toContain(b64);
  expect(out).not.toContain("<textarea");
  expect(out).not.toContain("Retry");
});

test("remote, unreachable: title, alert with message and remediation, Retry and Disconnect", () => {
  const out = view({ status: "remote", conn: { ...remote, reachable: false, error: unreachable }, busy: false });
  const t = text(out);
  expect(t).toContain("Cannot reach ms-a2");
  expect(t).not.toContain("Connected to ms-a2");
  const alert = out.slice(out.indexOf('role="alert"'), out.indexOf("</div>", out.indexOf('role="alert"')));
  expect(alert).toContain(unreachable.message);
  expect(alert).toContain(unreachable.remediation);
  expect(t).toContain("Retry");
  expect(t).toContain("Disconnect");
});

test("disconnecting: Disconnecting… disabled", () => {
  const out = view({ status: "remote", conn: { ...remote, reachable: true }, busy: true });
  expect(out).toMatch(/<button[^>]*disabled=""[^>]*>(<span[^>]*>)?Disconnecting…/);
});

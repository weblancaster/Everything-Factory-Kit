import { expect, test } from "bun:test";
import { render } from "./screens";
import { withUpdateBanner, type View } from "./screens";

test("AC-7: install-not-installed screen copy", () => {
  const html = render({ name: "install-not-installed" });
  expect(html).toContain("Install EFK");
  expect(html).toContain("Install");
});

test("AC-7: install-installing screen copy", () => {
  expect(render({ name: "install-installing" })).toContain("Installing EFK…");
});

test("AC-7: install-installed screen copy", () => {
  const html = render({ name: "install-installed", version: "1.0.0", path: "/x" });
  expect(html).toContain("EFK 1.0.0 installed at /x");
  expect(html).toContain("Continue");
});

test("AC-7: install-failed screen copy", () => {
  const html = render({ name: "install-failed", error: "oops" });
  expect(html).toContain("Install failed: oops");
  expect(html).toContain("Retry");
  expect(html).toContain("Copy diagnostics");
});

test("AC-7: install-quarantined screen copy", () => {
  expect(render({ name: "install-quarantined", path: "/x" })).toContain("Installed, but macOS quarantine could not be removed. Run: xattr -d com.apple.quarantine /x");
});

test("AC-7: connect-pick screen copy", () => {
  const html = render({ name: "connect-pick" });
  expect(html).toContain("Which agent will set up your factory?");
  expect(html).toContain("Hermes");
  expect(html).toContain("Claude Code");
  expect(html).toContain("Other");
});

test("AC-7: connect-prompt screen copy", () => {
  const html = render({ name: "connect-prompt", prompt: "abc" });
  expect(html).toContain("Paste this into your agent.");
  expect(html).toContain("Copy");
});

test("AC-7: connect-copied screen copy", () => {
  expect(render({ name: "connect-copied" })).toContain("Copied. Waiting for your factory…");
});

test("AC-7: waiting screen copy", () => {
  expect(render({ name: "waiting", elapsed: "00:10" })).toContain("Waiting for a factory (00:10)");
});

test("AC-7: waiting-timeout screen copy", () => {
  const html = render({ name: "waiting-timeout", prompt: "p", folderHint: "Open folder", doctor: "efk doctor" });
  expect(html).toContain("No factory yet.");
  expect(html).toContain("Open folder");
  expect(html).toContain("Run efk doctor");
  expect(html).toContain("Copy prompt again");
});

test("AC-7: factory-not-running screen copy", () => {
  const html = render({ name: "factory-not-running", root: "/tmp/f" });
  expect(html).toContain("Start the daemon for /tmp/f?");
  expect(html).toContain("Start daemon");
});

test("AC-7: factories-empty screen copy", () => {
  const html = render({ name: "factories-empty" });
  expect(html).toContain("No factories yet.");
  expect(html).toContain("Set up a factory");
});

test("AC-7: factories-list screen copy", () => {
  const html = render({ name: "factories-list", rows: [{ id: "a", name: "n", root: "/r", pill: "Running", openDisabled: false }] });
  expect(html).toContain("Running");
  expect(html).toContain("Open");
});

test("AC-7: dashboard-loading screen copy", () => {
  expect(render({ name: "dashboard-loading" })).toContain("Opening dashboard…");
});

test("AC-7: dashboard-live screen copy", () => {
  const html = render({ name: "dashboard-live", nameText: "demo" });
  expect(html).toContain("Dashboard open for demo.");
  expect(html).toContain("Close dashboard");
});

test("AC-7: dashboard-port-conflict screen copy", () => {
  const html = render({ name: "dashboard-port-conflict", port: 4444 });
  expect(html).toContain("Port 4444 is used by another app.");
  expect(html).toContain("Use another port");
});

test("AC-7: dashboard-watch-failed screen copy", () => {
  const html = render({ name: "dashboard-watch-failed", error: "bad" });
  expect(html).toContain("Dashboard failed to start: bad");
  expect(html).toContain("Retry");
});

test("AC-7: dashboard-daemon-down screen copy", () => {
  const html = render({ name: "dashboard-daemon-down" });
  expect(html).toContain("Daemon is not running. Builds are paused.");
  expect(html).toContain("Start daemon");
});

test("AC-7: header copy", () => {
  const html = render({ name: "noop" });
  expect(html).toContain("EFK");
  expect(html).toContain("Factories");
});

test("AC-8: dynamic values are HTML escaped", () => {
  const payload = '<img src=x onerror=1>';
  const html = render({ name: "dashboard-watch-failed", error: payload });
  expect(html).not.toContain(payload);
  expect(html).toContain("&lt;img src=x onerror=1&gt;");
});

test("AC-7: update banner copy for available, applying, failed, and escaped error", () => {
  const base = render({ name: "connect-pick" });
  const available = withUpdateBanner(base, { state: "available", buildNum: 42 });
  expect(available).toContain("Update available (build 42).");
  expect(available).toContain("Update now");

  const applying = withUpdateBanner(base, { state: "applying", buildNum: 42 });
  expect(applying).toContain("Updating…");
  expect(applying).toContain("disabled");

  const failed = withUpdateBanner(base, { state: "failed", message: '<img src=x onerror=1>', buildNum: 42 });
  expect(failed).toContain("Update failed: &lt;img src=x onerror=1&gt;");
  expect(failed).toContain("Retry");
});

test("AC-7: restart pending row copy appears", () => {
  const html = render({
    name: "factories-list",
    rows: [{ id: "a", name: "n", root: "/r", pill: "Running", openDisabled: false, restartPending: true }],
  });
  expect(html).toContain("Restart pending: a build is running.");
});

test("AC-7: withUpdateBanner wraps all 19 screen states", () => {
  const states: View[] = [
    { name: "install-not-installed" },
    { name: "install-installing" },
    { name: "install-installed", version: "1", path: "/p" },
    { name: "install-failed", error: "e" },
    { name: "install-quarantined", path: "/p" },
    { name: "connect-pick" },
    { name: "connect-prompt", prompt: "p" },
    { name: "connect-copied" },
    { name: "waiting", elapsed: "00:01" },
    { name: "waiting-timeout", prompt: "p", folderHint: "Open folder", doctor: "efk doctor" },
    { name: "factory-not-running", root: "/r" },
    { name: "factories-empty" },
    { name: "factories-list", rows: [{ id: "a", name: "n", root: "/r", pill: "Running", openDisabled: false }] },
    { name: "dashboard-loading" },
    { name: "dashboard-live", nameText: "n" },
    { name: "dashboard-port-conflict", port: 1 },
    { name: "dashboard-watch-failed", error: "e" },
    { name: "dashboard-daemon-down" },
    { name: "noop" },
  ];

  for (const state of states) {
    const wrapped = withUpdateBanner(render(state), { state: "available", buildNum: 42 });
    expect(wrapped).toContain("Update available (build 42).");
  }
});

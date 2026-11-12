import { expect, test } from "bun:test";
import { render, withUpdateBanner, type View } from "./screens";

test("AC-7: update banner copy for available, applying, failed and escaped message", () => {
  const available = withUpdateBanner({ name: "noop" }, { availableBuild: 42, applying: false, error: null });
  expect(available).toContain("Update available (build 42).");
  expect(available).toContain("Update now");

  const applying = withUpdateBanner({ name: "noop" }, { availableBuild: 42, applying: true, error: null });
  expect(applying).toContain("Updating…");
  expect(applying).toContain("disabled");

  const payload = '<img src=x onerror=1>';
  const failed = withUpdateBanner({ name: "noop" }, { availableBuild: 42, applying: false, error: payload });
  expect(failed).toContain("Retry");
  expect(failed).toContain("Update failed:");
  expect(failed).toContain("&lt;img src=x onerror=1&gt;");
  expect(failed).not.toContain(payload);
});

test("AC-7: restart pending row copy", () => {
  const html = render({
    name: "factories-list",
    rows: [{ id: "a", name: "n", root: "/r", pill: "Running", openDisabled: false, restartPending: true }],
  });
  expect(html).toContain("Restart pending: a build is running.");
});

test("AC-7: all self-94 screen states include update banner via wrapper", () => {
  const views: View[] = [
    { name: "install-not-installed" },
    { name: "install-installing" },
    { name: "install-installed", version: "1.0.0", path: "/x" },
    { name: "install-failed", error: "oops" },
    { name: "install-quarantined", path: "/x" },
    { name: "connect-pick" },
    { name: "connect-prompt", prompt: "abc" },
    { name: "connect-copied" },
    { name: "waiting", elapsed: "00:10" },
    { name: "waiting-timeout", prompt: "p", folderHint: "Open folder", doctor: "efk doctor" },
    { name: "factory-not-running", root: "/tmp/f" },
    { name: "factories-empty" },
    { name: "factories-list", rows: [{ id: "a", name: "n", root: "/r", pill: "Running", openDisabled: false }] },
    { name: "dashboard-loading" },
    { name: "dashboard-live", nameText: "demo" },
    { name: "dashboard-port-conflict", port: 4444 },
    { name: "dashboard-watch-failed", error: "bad" },
    { name: "dashboard-daemon-down" },
    { name: "noop" },
  ];

  for (const view of views) {
    const html = withUpdateBanner(view, { availableBuild: 42, applying: false, error: null });
    expect(html).toContain("Update available (build 42).");
  }
});

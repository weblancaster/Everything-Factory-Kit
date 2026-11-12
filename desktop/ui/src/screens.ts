export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export type UpdateBanner =
  | { state: "none" }
  | { state: "available"; buildNum: number }
  | { state: "applying"; buildNum: number }
  | { state: "failed"; message: string; buildNum: number | null };

export type View =
  | { name: "install-not-installed" }
  | { name: "install-installing" }
  | { name: "install-installed"; version: string; path: string }
  | { name: "install-failed"; error: string }
  | { name: "install-quarantined"; path: string }
  | { name: "connect-pick" }
  | { name: "connect-prompt"; prompt: string }
  | { name: "connect-copied" }
  | { name: "waiting"; elapsed: string }
  | { name: "waiting-timeout"; prompt: string; folderHint: string; doctor: string }
  | { name: "factory-not-running"; root: string }
  | { name: "factories-empty" }
  | { name: "factories-list"; rows: Array<{ name: string; root: string; pill: string; openDisabled: boolean; id: string; restartPending?: boolean }> }
  | { name: "dashboard-loading" }
  | { name: "dashboard-live"; nameText: string }
  | { name: "dashboard-port-conflict"; port: number }
  | { name: "dashboard-watch-failed"; error: string }
  | { name: "dashboard-daemon-down" }
  | { name: "noop" };

const header = `<header class="header"><strong>EFK</strong> · <button class="btn" data-action="show-factories">Factories</button></header>`;

function updateBannerHtml(update: UpdateBanner): string {
  if (update.state === "none") return "";
  if (update.state === "available") {
    return `<section class="panel banner-update"><p>Update available (build ${update.buildNum}).</p><button class="btn btn-primary" data-action="update-now">Update now</button></section>`;
  }
  if (update.state === "applying") {
    return `<section class="panel banner-update"><p>Updating…</p><button class="btn btn-primary" data-action="update-now" disabled>Update now</button></section>`;
  }
  return `<section class="panel banner-error"><p>Update failed: ${escapeHtml(update.message)}</p><button class="btn" data-action="update-now">Retry</button></section>`;
}

export function withUpdateBanner(viewHtml: string, update: UpdateBanner): string {
  const banner = updateBannerHtml(update);
  if (!banner) return viewHtml;
  return `${banner}${viewHtml}`;
}

export function render(view: View): string {
  switch (view.name) {
    case "install-not-installed":
      return `${header}<section class="panel"><h1>Install EFK</h1><button class="btn btn-primary" data-action="install">Install</button></section>`;
    case "install-installing":
      return `${header}<section class="panel"><h1>Installing EFK…</h1><div class="spinner" aria-hidden="true"></div></section>`;
    case "install-installed":
      return `${header}<section class="panel"><p>EFK ${escapeHtml(view.version)} installed at ${escapeHtml(view.path)}</p><button class="btn btn-primary" data-action="continue">Continue</button></section>`;
    case "install-failed":
      return `${header}<section class="panel"><p>Install failed: ${escapeHtml(view.error)}</p><button class="btn" data-action="retry-install">Retry</button><button class="btn" data-action="copy-diagnostics">Copy diagnostics</button></section>`;
    case "install-quarantined":
      return `${header}<section class="panel"><p>Installed, but macOS quarantine could not be removed. Run: xattr -d com.apple.quarantine ${escapeHtml(view.path)}</p></section>`;
    case "connect-pick":
      return `${header}<section class="panel"><h1>Which agent will set up your factory?</h1><div class="stepper"><button class="btn" data-action="pick-hermes">Hermes</button><button class="btn" data-action="pick-claude">Claude Code</button><button class="btn" data-action="pick-generic">Other</button></div></section>`;
    case "connect-prompt":
      return `${header}<section class="panel"><p>Paste this into your agent.</p><pre class="code">${escapeHtml(view.prompt)}</pre><button class="btn" data-action="copy-prompt">Copy</button></section>`;
    case "connect-copied":
      return `${header}<section class="panel"><p>Copied. Waiting for your factory…</p></section>`;
    case "waiting":
      return `${header}<section class="panel"><p>Waiting for a factory (${escapeHtml(view.elapsed)})</p></section>`;
    case "waiting-timeout":
      return `${header}<section class="panel"><p>No factory yet.</p><p class="code">${escapeHtml(view.folderHint)}</p><button class="btn" data-action="copy-folder">Open folder</button><p class="code">${escapeHtml(view.doctor)}</p><button class="btn" data-action="copy-doctor">Run efk doctor</button><button class="btn" data-action="copy-prompt-again">Copy prompt again</button></section>`;
    case "factory-not-running":
      return `${header}<section class="panel"><p>Start the daemon for ${escapeHtml(view.root)}?</p><button class="btn btn-primary" data-action="start-daemon">Start daemon</button></section>`;
    case "factories-empty":
      return `${header}<section class="panel empty"><p>No factories yet.</p><button class="btn" data-action="setup-factory">Set up a factory</button></section>`;
    case "factories-list":
      return `${header}<section class="panel">${view.rows
        .map((row) => {
          const pending = row.restartPending ? `<div class="text-muted">Restart pending: a build is running.</div>` : "";
          return `<div class="row"><strong>${escapeHtml(row.name)}</strong><div>${escapeHtml(row.root)}</div><span class="pill">${escapeHtml(row.pill)}</span>${pending}<button class="btn" data-action="open-${escapeHtml(row.id)}" ${row.openDisabled ? "disabled" : ""}>Open</button></div>`;
        })
        .join("")}</section>`;
    case "dashboard-loading":
      return `${header}<section class="panel"><p>Opening dashboard…</p></section>`;
    case "dashboard-live":
      return `${header}<section class="panel"><p>Dashboard open for ${escapeHtml(view.nameText)}.</p><button class="btn" data-action="close-dashboard">Close dashboard</button></section>`;
    case "dashboard-port-conflict":
      return `${header}<section class="panel banner-error"><p>Port ${view.port} is used by another app.</p><button class="btn" data-action="use-another-port">Use another port</button></section>`;
    case "dashboard-watch-failed":
      return `${header}<section class="panel banner-error"><p>Dashboard failed to start: ${escapeHtml(view.error)}</p><button class="btn" data-action="retry-watch">Retry</button></section>`;
    case "dashboard-daemon-down":
      return `${header}<section class="panel"><p class="banner-error">Daemon is not running. Builds are paused.</p><button class="btn" data-action="start-daemon">Start daemon</button></section>`;
    case "noop":
      return `${header}<section class="panel"></section>`;
  }
}

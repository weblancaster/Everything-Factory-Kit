import { Button } from "@/components/ds/Button";
import { Panel } from "@/components/ds/Panel";
import type { UiStatus } from "@/uiStatus";

export const COPY = {
  title: "App settings",
  panel: "Interface",
  panelSub: "Which version of the app and its screens you are running",
  shell: "App version",
  ui: "Screens version",
  source: "Screens source",
  sources: { bundled: "Bundled with the app", installed: "Installed update" },
  reload: "Reload UI",
  reloading: "Reloading…",
  loading: "Reading versions…",
  error: "Couldn't read the app versions.",
  browser: "Version details are only available in the desktop app.",
  back: "All factories",
} as const;

export type SettingsViewProps = {
  status?: UiStatus | null;
  loading?: boolean;
  error?: boolean;
  /** Browser preview: no shell to ask. */
  browser?: boolean;
  reloading?: boolean;
  onReload?: () => void;
};

/** Pure settings view: every state is a function of these props. */
export function SettingsView({ status, loading, error, browser, reloading, onReload }: SettingsViewProps) {
  let body;
  if (browser) body = <p className="m-0 text-label text-ink-2">{COPY.browser}</p>;
  else if (error) body = <p role="alert" className="m-0 text-label text-bad-ink">{COPY.error}</p>;
  else if (loading || !status) body = <p aria-busy="true" className="m-0 text-label text-ink-2">{COPY.loading}</p>;
  else
    body = (
      <div className="flex flex-col gap-4">
        <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-body">
          <dt className="text-ink-2">{COPY.shell}</dt>
          <dd className="m-0" data-testid="shell-version">{status.shell_version}</dd>
          <dt className="text-ink-2">{COPY.ui}</dt>
          <dd className="m-0" data-testid="ui-version">{status.ui_version}</dd>
          <dt className="text-ink-2">{COPY.source}</dt>
          <dd className="m-0" data-testid="ui-source">{COPY.sources[status.source]}</dd>
        </dl>
        <div>
          <Button size="sm" onClick={onReload} disabled={reloading || !onReload}>{reloading ? COPY.reloading : COPY.reload}</Button>
        </div>
      </div>
    );
  return (
    <main className="flex min-h-screen min-w-0 flex-col gap-6 bg-canvas p-6 text-ink">
      <header className="flex min-w-0 flex-col gap-1">
        <a href="#factories" className="w-fit rounded-sm text-label text-ink-2 underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">{COPY.back}</a>
        <h1 className="m-0 truncate text-title leading-tight font-semibold tracking-tight text-ink">{COPY.title}</h1>
      </header>
      <Panel title={COPY.panel} subtitle={COPY.panelSub}>{body}</Panel>
    </main>
  );
}

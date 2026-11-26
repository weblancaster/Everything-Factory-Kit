import { Button } from "@/components/ds/Button";
import { SlideOver } from "@/components/shell/SlideOver";
import { LIST_POLL_MS } from "@/factories";

/** CLI steps that turn a repo into a registered factory (until the guided flow ships). */
export const NEW_FACTORY_STEPS = [
  { title: "Answer the setup interview", command: "efk interview start" },
  { title: "Decide on recommended tools and skills", command: "efk discover --json" },
  { title: "Create the factory", command: "efk init" },
  { title: "Register it in this app", command: "efk daemon install" },
] as const;

/** New factory sheet: the CLI recipe with a Copy button per step. Pure apart from the clipboard write. */
export function NewFactorySheet({ onClose }: { onClose: () => void }) {
  return (
    <SlideOver labelId="new-factory-title" title="New factory" subtitle="Run these in a terminal, in the repo folder." onClose={onClose}>
      <ol className="m-0 flex flex-col gap-3 p-0">
        {NEW_FACTORY_STEPS.map((s, i) => (
          <li key={s.command} className="flex list-none flex-col gap-2 rounded-lg bg-panel p-3">
            <p className="m-0 text-label font-medium text-ink">{i + 1}. {s.title}</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate font-mono text-label text-ink">{s.command}</code>
              <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(s.command)}>Copy</Button>
            </div>
          </li>
        ))}
      </ol>
      <p className="m-0 text-label text-ink-2">The factory appears here within {LIST_POLL_MS / 1000} seconds.</p>
    </SlideOver>
  );
}

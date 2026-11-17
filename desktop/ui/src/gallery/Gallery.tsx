import { Text } from "@/components/ds/Text";
import { GALLERY } from "./manifest";

/** #gallery: one cell per GALLERY entry. */
export function Gallery() {
  return (
    <main className="min-h-screen bg-canvas p-8 text-ink">
      <Text role="display">Design system</Text>
      <Text tone="muted">{GALLERY.length} entries · variant × size × state</Text>
      <ul className="m-0 mt-6 grid list-none grid-cols-1 gap-4 p-0 md:grid-cols-2 xl:grid-cols-3">
        {GALLERY.map((e) => (
          <li key={e.id} data-gallery-entry={e.id} className="flex min-w-0 flex-col gap-3 rounded-lg bg-panel p-4">
            <span className="truncate font-mono text-caption text-ink-2" title={e.id}>{e.id}</span>
            <div className="min-w-0">{e.render()}</div>
          </li>
        ))}
      </ul>
    </main>
  );
}

// AI Elements "Terminal" pattern: a log that streams. Stays pinned to the bottom while live unless
// the reader scrolled up; Copy copies the whole text.
import { useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ds/Button";
import { Spinner } from "@/components/ds/Spinner";

export function LiveLog({ label, text, live = false, truncated = false, empty }: { label: string; text: string; live?: boolean; truncated?: boolean; empty: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && live && pinned.current) el.scrollTop = el.scrollHeight;
  }, [text, live]);
  if (text === "") return <p className="m-0 text-label text-ink-2">{empty}</p>;
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-line bg-panel">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-ink-2">
          {live && <Spinner size="sm" decorative />}
          <span className="truncate">{[label, live ? "live" : "", truncated ? "last 256 KB" : ""].filter(Boolean).join(" · ")}</span>
        </span>
        <Button size="sm" variant="ghost" onClick={() => void navigator.clipboard?.writeText(text)}>Copy</Button>
      </div>
      <pre
        ref={ref}
        tabIndex={0}
        aria-label={`${label} output`}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="m-0 max-h-80 overflow-auto p-3 font-mono text-caption whitespace-pre-wrap break-words text-ink"
      >
        {text}
      </pre>
    </div>
  );
}

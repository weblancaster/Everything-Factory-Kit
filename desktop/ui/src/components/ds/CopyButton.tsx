import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Copy } from "lucide-react";
import { Button } from "@/components/ds/Button";
import { copyText, type CopyOutcome } from "@/clipboard";
import { cn } from "@/lib/utils";

/** How long "Copied" / "Couldn't copy" stays on the button before it reads "Copy" again. */
export const COPY_RESET_MS = 2000;

type CopyState = "idle" | CopyOutcome;

/** What the hidden status says per outcome; failure keeps the recovery hint the button has no room for. */
const ANNOUNCE: Record<CopyOutcome, string> = { copied: "Copied", failed: "Couldn't copy. Select the text and copy it." };

/** A repeated outcome must change the live region's text to be announced again: toggle a trailing no-break space. */
export function nextAnnouncement(prev: string, outcome: CopyOutcome): string {
  const msg = ANNOUNCE[outcome];
  return prev === msg ? `${msg}\u00a0` : msg;
}

const VIEW = {
  idle: { label: "Copy", Icon: Copy, tone: "" },
  copied: { label: "Copied", Icon: Check, tone: "border-transparent bg-ok-fill text-ok-ink hover:bg-ok-fill" },
  failed: { label: "Couldn't copy", Icon: CircleAlert, tone: "border-transparent bg-bad-fill text-bad-ink hover:bg-bad-fill" },
} as const;

/**
 * Copy to clipboard with feedback on the button itself: "Copy" → "Copied" (or "Couldn't copy") → "Copy" after
 * COPY_RESET_MS. `what` completes the accessible name while idle ("Copy request"); a hidden status announces
 * every outcome, including repeats. `initialState` is for the gallery and static tests.
 */
export function CopyButton({ text, what, initialState = "idle" }: { text: string; what?: string; initialState?: CopyState }) {
  const [state, setState] = useState<CopyState>(initialState);
  const [announce, setAnnounce] = useState(initialState === "idle" ? "" : ANNOUNCE[initialState]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (timer.current) clearTimeout(timer.current); };
  }, []);
  const onClick = () => {
    const mine = ++seq.current;
    void copyText(text).then((outcome) => {
      // Only the latest click counts, and nothing runs after unmount.
      if (mine !== seq.current || !mounted.current) return;
      setState(outcome);
      setAnnounce((prev) => nextAnnouncement(prev, outcome));
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setState("idle"), COPY_RESET_MS);
    });
  };
  const { label, Icon, tone } = VIEW[state];
  return (
    <>
      <Button size="sm" variant="secondary" onClick={onClick} className={cn(tone)}>
        <Icon aria-hidden="true" className="stroke-icon" />
        {label}
        {state === "idle" && what ? <span className="sr-only">{` ${what}`}</span> : null}
      </Button>
      <span role="status" className="sr-only">{announce}</span>
    </>
  );
}

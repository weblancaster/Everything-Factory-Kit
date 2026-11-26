import { useEffect, useRef } from "react";
import { pagerKey } from "@/detailNav";
import { isTypingTarget } from "@/inbox";

/** j / k / Esc on a detail page (rules in `pagerKey`). Handlers return false when the move is not possible. */
export function useDetailKeys(h: { onPrev: () => boolean; onNext: () => boolean; onBack: () => boolean }) {
  const ref = useRef(h);
  ref.current = h;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const move = pagerKey(e.key, { typing: isTypingTarget(document.activeElement as HTMLElement | null), dialogOpen: !!document.querySelector("dialog[open]"), mod: e.metaKey || e.ctrlKey || e.altKey });
      if (!move) return;
      const done = move === "prev" ? ref.current.onPrev() : move === "next" ? ref.current.onNext() : ref.current.onBack();
      if (done) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

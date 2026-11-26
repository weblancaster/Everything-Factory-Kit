import { useEffect } from "react";

let pending: string | null = null;
/** Remember the list row to focus when its list comes back (Board Details button id, or Inbox `decision-<id>` row). */
export const setReturnFocus = (id: string | null) => { pending = id; };
/** On a list screen: once its rows are rendered (`ready`), focus the remembered row (focus scrolls it into view) and forget it. */
export function useReturnFocus(active: boolean, ready: boolean) {
  useEffect(() => {
    if (!active || !ready || !pending) return;
    document.getElementById(pending)?.focus();
    pending = null;
  }, [active, ready]);
}

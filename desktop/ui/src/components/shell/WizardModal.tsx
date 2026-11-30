import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ds/IconButton";
import { restoreFocus } from "./SlideOver";

/**
 * The browser closed the dialog by itself: Chromium makes a second Escape with no click in between close it, without a
 * cancelable `cancel` event. Reopen it modal and say so, so the caller is asked again: it only ever closes through onClose.
 */
export function reopenIfClosed(dialog: { isConnected: boolean; open: boolean; showModal(): void } | null, leaving: boolean): boolean {
  if (leaving || !dialog || !dialog.isConnected || dialog.open) return false;
  dialog.showModal();
  return true;
}

/**
 * The New factory modal: a native modal <dialog> (inert page, focus trap, Escape), centred with a 24 px
 * gutter and at most max-w-6xl wide, a header, an optional stage rail on the left and a scrolling body.
 * Focus goes to [data-default-focus] or Close, and returns to the opener on unmount (as SlideOver does).
 * `open:flex`, not `flex`: a bare display would override the browser's `display: none` for a closed dialog.
 */
export function WizardModal({ title, subtitle, rail, onClose, children, labelId = "wizard-title" }: {
  title: ReactNode;
  subtitle?: ReactNode;
  rail?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  labelId?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const leaving = useRef(false);
  const [opener] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)));
  useEffect(() => {
    const d = ref.current;
    leaving.current = false;
    if (d && !d.open) d.showModal();
    (d?.querySelector<HTMLElement>("[data-default-focus]") ?? d?.querySelector<HTMLElement>('header button[aria-label="Close"]'))?.focus();
    return () => { leaving.current = true; restoreFocus(d, opener); };
  }, [opener]);
  // Escape goes through onClose; the caller ignores it while busy and confirms when dirty (D4b). The backdrop never closes.
  return (
    <dialog
      ref={ref}
      data-wizard-modal=""
      aria-labelledby={labelId}
      onCancel={(e) => { e.preventDefault(); close.current(); }}
      onClose={() => { if (reopenIfClosed(ref.current, leaving.current)) close.current(); }}
      className="fixed inset-6 m-auto open:flex h-auto max-h-none w-auto max-w-6xl flex-col overflow-hidden rounded-md border border-line bg-card p-0 text-ink shadow-2 backdrop:bg-ink/40"
    >
      <header className="flex items-center gap-3 border-b border-line px-6 py-4">
        <h2 id={labelId} className="m-0 text-heading font-semibold leading-tight tracking-tight text-ink">{title}</h2>
        {subtitle ? <div className="min-w-0 flex-1 text-label text-ink-2">{subtitle}</div> : <span className="flex-1" />}
        <IconButton size="sm" variant="ghost" label="Close" icon={<X aria-hidden="true" />} onClick={() => close.current()} />
      </header>
      <div className="flex min-h-0 flex-1">
        {rail && <nav aria-label="Setup steps" className="flex w-60 shrink-0 flex-col gap-1 border-r border-line bg-panel p-4 max-xl:w-16 max-xl:p-2">{rail}</nav>}
        <div data-wizard-body className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-8 pt-7">{children}</div>
      </div>
    </dialog>
  );
}

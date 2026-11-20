import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ds/IconButton";

/** Close wiring, pure so tests can drive it with plain objects: Esc (`cancel`) and a backdrop click. */
export function slideOverHandlers(onClose: () => void, dialog: () => unknown) {
  return {
    onCancel(e: { preventDefault: () => void }) { e.preventDefault(); onClose(); },
    onClick(e: { target: unknown }) { if (e.target === dialog()) onClose(); },
  };
}

/** Close the modal first: while it is open the page is inert and opener.focus() is silently dropped. */
export function restoreFocus(dialog: { open: boolean; close(): void } | null, opener: { isConnected: boolean; focus(): void } | null) {
  if (dialog?.open) dialog.close();
  if (opener?.isConnected) opener.focus();
}

/**
 * The one right-edge panel: native modal <dialog> (inert page, focus trap, Esc), 480 px, own scroll,
 * optional sticky footer. Focus goes to [data-default-focus] or Close and returns to the opener on unmount.
 * Slides with --motion-move-slow / --ease-out (0s under reduced motion; see styles.css).
 */
export function SlideOver({ title, subtitle, footer, onClose, children, labelId = "slideover-title" }: {
  title: ReactNode;
  subtitle?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  labelId?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Captured at first render, before the dialog exists: a StrictMode effect re-run would otherwise see Close as the opener.
  const [opener] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)));
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    (d?.querySelector<HTMLElement>("[data-default-focus]") ?? d?.querySelector<HTMLElement>('header button[aria-label="Close"]'))?.focus();
    return () => restoreFocus(d, opener);
  }, [opener]);
  const h = slideOverHandlers(() => close.current(), () => ref.current);
  return (
    <dialog
      ref={ref}
      role="dialog"
      data-sheet=""
      data-slideover=""
      aria-labelledby={labelId}
      onCancel={h.onCancel}
      onClick={h.onClick}
      className="m-0 ml-auto flex h-dvh max-h-none w-120 max-w-full flex-col rounded-none border-0 border-l border-line bg-card p-0 text-ink shadow-2 backdrop:bg-ink/20"
    >
      <header className="flex items-start gap-3 border-b border-line px-6 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 id={labelId} className="m-0 break-words text-heading font-semibold leading-tight tracking-tight text-ink">{title}</h2>
          {subtitle}
        </div>
        <IconButton size="sm" variant="ghost" label="Close" icon={<X aria-hidden="true" />} onClick={() => close.current()} />
      </header>
      <div data-sheet-body className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-6">{children}</div>
      {footer && <footer className="flex flex-col gap-2 border-t border-line px-6 py-4">{footer}</footer>}
    </dialog>
  );
}

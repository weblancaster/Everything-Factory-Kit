import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Info, LayoutGrid } from "lucide-react";
import { cn } from "@/lib/utils";

export type SwitcherOption = { id: string; name: string; disabledReason?: string };

export type FactorySwitcherProps = {
  current: { id: string; name: string };
  options: SwitcherOption[];
  onSelect: (id: string) => void;
  onAll: () => void;
  /** Shows "About this app" before "All factories" when provided. */
  onAbout?: () => void;
  defaultOpen?: boolean;
  className?: string;
};

export const ALL_FACTORIES = "All factories";

/**
 * Menu button (WAI-ARIA APG): Enter/Space/ArrowDown opens and focuses the first item,
 * ArrowUp/Down/Home/End move, Enter/Space picks, Escape/Tab close (Escape returns focus).
 * Hand-rolled instead of Radix DropdownMenu to keep popper/portal out of the bundle.
 */
export function FactorySwitcher({ current, options, onSelect, onAll, onAbout, defaultOpen = false, className }: FactorySwitcherProps) {
  const [open, setOpen] = useState(defaultOpen);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"])') ?? [])];
  const focusAt = (i: number) => {
    const all = items();
    if (all.length) all[(i + all.length) % all.length].focus();
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const openAndFocus = (last = false) => {
    setOpen(true);
    requestAnimationFrame(() => focusAt(last ? -1 : 0));
  };

  const onButtonKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openAndFocus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openAndFocus(true);
    }
  };

  const onMenuKey = (e: KeyboardEvent) => {
    const all = items();
    const i = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); focusAt(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(i - 1); }
    else if (e.key === "Home") { e.preventDefault(); focusAt(0); }
    else if (e.key === "End") { e.preventDefault(); focusAt(-1); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "Tab") setOpen(false);
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); (document.activeElement as HTMLElement | null)?.click(); }
  };

  const pick = (fn: () => void) => () => { close(true); fn(); };
  const itemCls = "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-left text-label text-ink outline-none hover:bg-panel focus-visible:bg-panel";

  return (
    <div ref={root} className={cn("relative min-w-0", className)}>
      <button
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Switch factory, current: ${current.name}`}
        onClick={() => (open ? setOpen(false) : openAndFocus())}
        onKeyDown={onButtonKey}
        className="inline-flex h-8 max-w-full min-w-0 items-center gap-1.5 rounded-pill border border-line-strong bg-card px-3 text-label font-medium text-ink hover:bg-panel focus-visible:outline-2 focus-visible:outline-focus"
      >
        <span title={current.name} className="truncate">{current.name}</span>
        <ChevronDown aria-hidden="true" className="stroke-icon size-3.5 shrink-0" />
      </button>
      {open && (
        <ul
          ref={menu}
          id={menuId}
          role="menu"
          aria-label="Factories"
          onKeyDown={onMenuKey}
          className="absolute top-full left-0 z-10 mt-1 flex max-h-80 w-72 max-w-screen list-none flex-col gap-0.5 overflow-y-auto rounded-lg border border-line bg-card p-1 shadow-1"
        >
          {options.map((o) => {
            const sel = o.id === current.id;
            const disabled = !!o.disabledReason;
            return (
              <li key={o.id} role="none" className="min-w-0">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={sel}
                  aria-disabled={disabled || undefined}
                  tabIndex={-1}
                  onClick={disabled ? undefined : pick(() => onSelect(o.id))}
                  className={cn(itemCls, disabled && "cursor-not-allowed text-ink-2 hover:bg-transparent")}
                >
                  <span className="inline-flex size-4 shrink-0 items-center justify-center">{sel && <Check aria-hidden="true" className="stroke-icon size-3.5" />}</span>
                  <span className="flex min-w-0 flex-col">
                    <span title={o.name} className="truncate">{o.name}</span>
                    {disabled && <span className="truncate text-caption text-ink-2">{o.disabledReason}</span>}
                  </span>
                </button>
              </li>
            );
          })}
          <li role="separator" className="my-1 h-px list-none bg-line" />
          {onAbout && (
            <li role="none">
              <button type="button" role="menuitem" tabIndex={-1} onClick={pick(onAbout)} className={itemCls}>
                <Info aria-hidden="true" className="stroke-icon size-3.5 shrink-0" />
                <span>About this app</span>
              </button>
            </li>
          )}
          <li role="none">
            <button type="button" role="menuitem" tabIndex={-1} onClick={pick(onAll)} className={itemCls}>
              <LayoutGrid aria-hidden="true" className="stroke-icon size-3.5 shrink-0" />
              <span>{ALL_FACTORIES}</span>
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

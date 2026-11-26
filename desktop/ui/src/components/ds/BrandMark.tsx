/** Everything Factory brand: the factory mark from site/index.html (#i-logo) + the wordmark. The visible text is the accessible name. */
export function BrandMark() {
  return (
    <span className="flex min-w-0 items-center gap-2 text-ink">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.1" strokeLinecap="square" aria-hidden="true" className="shrink-0">
        <path d="M3 21V10l5 3V10l5 3V6l8 4v11z" />
        <path d="M3 21h18" />
      </svg>
      <span className="whitespace-nowrap text-caption uppercase tracking-brand">Everything Factory</span>
    </span>
  );
}

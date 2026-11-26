type Clipboard = { writeText: (text: string) => Promise<void> } | undefined;
export type CopyOutcome = "copied" | "failed";

/** Clipboard write that never throws: a missing API or a rejected write is "failed". */
export async function copyText(text: string, clipboard: Clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard): Promise<CopyOutcome> {
  if (!clipboard) return "failed";
  try {
    await clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}

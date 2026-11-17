import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// EFK type scale and radius names are custom; without this, twMerge treats
// `text-display` as a colour and drops it next to `text-ink`.
const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ["caption", "label", "body", "heading", "title", "display", "metric"], radius: ["pill"] },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

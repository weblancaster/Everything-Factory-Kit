import type { Snapshot } from "./notify";
import type { Overview } from "./overview";
import { isUsable, type FactoryRow } from "./factories";
import { parseRoute, resolveRoute } from "./routes";

// Dock badge and attention chime: pure helpers, no React, no Tauri.

/** Off-path buckets that mean "a human has to look": the badge counts them, the chime fires on entry. */
const ATTENTION_BUCKETS = ["needs_you", "blocked"] as const;

function attention(o: Overview): { ids: Set<string>; count: number } {
  const ids = new Set<string>();
  let count = 0;
  for (const b of o.off_path) {
    if (!(ATTENTION_BUCKETS as readonly string[]).includes(b.id)) continue;
    count += b.count;
    for (const i of b.items) ids.add(i.id);
  }
  return { ids, count };
}

/** App-wide badge number: the server counts of needs_you plus blocked, summed over every factory. */
export function attentionTotal(snap: Snapshot): number {
  let n = 0;
  for (const { overview } of snap.values()) n += attention(overview).count;
  return n;
}

/**
 * Factory ids (snapshot order) where something newly needs a human: a visible item id that was in
 * neither needs_you nor blocked before, or a higher combined count (items hidden by the server cap).
 * No previous snapshot, or a factory absent from it, is silent.
 */
export function enteredFactories(prev: Snapshot | undefined, next: Snapshot): string[] {
  if (!prev) return [];
  const out: string[] = [];
  for (const [id, cur] of next) {
    const before = prev.get(id);
    if (!before) continue;
    const a = attention(before.overview);
    const b = attention(cur.overview);
    if (b.count > a.count || [...b.ids].some((x) => !a.ids.has(x))) out.push(id);
  }
  return out;
}

/** The factory the window is showing, or null (All factories, gallery, unknown id). */
export function selectedFactory(hash: string, rows: FactoryRow[], last: string | null): string | null {
  const route = parseRoute(hash);
  if (route.kind === "gallery") return null;
  const r = resolveRoute(route, rows.filter(isUsable), last);
  return r.kind === "factories" ? null : r.id;
}

export type AttentionDeps = {
  /** Dock/taskbar badge; `undefined` removes it. */
  setBadge(count?: number): Promise<void>;
  chime(): void;
  hasFocus(): boolean;
  selected(): string | null;
};
export type Attention = { push(next: Snapshot, sound: boolean): Promise<void>; dispose(): Promise<void> };

export function createAttention(deps: AttentionDeps): Attention {
  let prev: Snapshot | undefined;
  let want = 0;
  /** What the OS badge shows; undefined = unknown (startup, dispose), so the next write always happens. */
  let shown: number | undefined;
  let writing: Promise<void> | undefined;
  // One setBadge IPC at a time; after each settles, write again if the wanted count moved on.
  const sync = (): Promise<void> => {
    if (writing) return writing;
    if (shown === want) return Promise.resolve();
    writing = (async () => {
      while (shown !== want) {
        const n = want;
        try {
          // The wrapper turns a synchronous throw into a rejection, so this await always yields and `writing` is
          // assigned before the loop can end (a loop that ended inside this call would leave `writing` set for good).
          await (async () => deps.setBadge(n === 0 ? undefined : n))();
        } catch {
          // older shell without the permission, or no dock: no badge, no error
        }
        shown = n;
      }
      writing = undefined;
    })();
    return writing;
  };
  return {
    async push(next, sound) {
      const entered = enteredFactories(prev, next);
      prev = next;
      const watching = deps.hasFocus() ? deps.selected() : null;
      if (sound && entered.some((id) => id !== watching)) deps.chime();
      want = attentionTotal(next);
      return sync();
    },
    dispose() {
      prev = undefined;
      want = 0;
      shown = undefined;
      return sync();
    },
  };
}

export type ChimeAudio = Pick<AudioContext, "state" | "currentTime" | "destination" | "resume" | "createOscillator" | "createGain">;

/** How long a chime waits for a suspended context to resume: resume() stays pending while the webview blocks autoplay. */
export const CHIME_RESUME_GRACE_MS = 1000;
/** Audio-clock time at which the last tone scheduled on a context ends: one tone at a time per context. */
const soundingUntil = new WeakMap<object, number>();

/**
 * One short sine tone (880 Hz, 0.3 s) made with WebAudio: no sound file to ship. A suspended context
 * is resumed first; if it is not running within `graceMs`, or another tone is still sounding on it, the tone
 * is dropped, never queued (a resume() that settles after the grace period plays nothing). True if scheduled.
 */
export async function playChime(audio: ChimeAudio, graceMs = CHIME_RESUME_GRACE_MS): Promise<boolean> {
  if (audio.state === "suspended") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const resumed = await Promise.race([
        audio.resume().then(() => true),
        new Promise<boolean>((expired) => {
          timer = setTimeout(() => expired(false), graceMs);
        }),
      ]);
      if (!resumed) return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  if (audio.state !== "running") return false;
  const t = audio.currentTime;
  if (t < (soundingUntil.get(audio) ?? 0)) return false;
  soundingUntil.set(audio, t + 0.3);
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(880, t);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.2, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + 0.3);
  return true;
}

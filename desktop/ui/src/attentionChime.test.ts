import { expect, mock, test } from "bun:test";
import { CHIME_RESUME_GRACE_MS, playChime, type ChimeAudio } from "./attention";

// A chime must never wait on a context that cannot start, and never sound on top of another one. In Chromium (and
// Safari, per reports) a suspended context's resume() stays PENDING while autoplay is blocked: every chime asked for
// meanwhile would pile up and all of them would sound at once on the first click, or long after the event.

/** Fake context: `tones` collects the start time of every scheduled tone. */
function fakeCtx(state: AudioContextState) {
  const tones: number[] = [];
  const param = { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined };
  const gain = { gain: param, connect: (n: unknown) => n };
  const osc = { type: "", frequency: param, connect: () => gain, start: (t: number) => void tones.push(t), stop: () => undefined };
  const ctx = {
    state,
    currentTime: 10,
    destination: {},
    resume: mock(async () => undefined),
    createOscillator: () => osc,
    createGain: () => gain,
  };
  return { ctx, tones, audio: ctx as unknown as ChimeAudio };
}

/** A resume() that stays pending until `release()` (the user's first click), then runs the context. */
function pendingResume(f: ReturnType<typeof fakeCtx>) {
  let release = () => {};
  f.ctx.resume.mockImplementation(
    () =>
      new Promise<undefined>((resolve) => {
        release = () => {
          f.ctx.state = "running";
          resolve(undefined);
        };
      }),
  );
  return () => release();
}

/** `p`, or a rejection after `ms`: a chime that waits forever fails the test instead of hanging it. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const settled = () => new Promise((r) => setTimeout(r, 5));

test("a resume() that stays pending drops the chime after the grace period, and a late resume plays nothing", async () => {
  const f = fakeCtx("suspended");
  const click = pendingResume(f);
  expect(await within(500, playChime(f.audio, 20))).toBe(false);
  expect(f.ctx.resume).toHaveBeenCalledTimes(1);
  click();
  await settled();
  expect(f.tones).toEqual([]);
  expect(await playChime(f.audio)).toBe(true);
  expect(f.tones).toEqual([10]);
});

test("chimes waiting on one pending resume() are all dropped; nothing sounds when it resolves", async () => {
  const f = fakeCtx("suspended");
  const click = pendingResume(f);
  const asked = [playChime(f.audio, 20), playChime(f.audio, 20), playChime(f.audio, 20)];
  expect(await within(500, Promise.all(asked))).toEqual([false, false, false]);
  click();
  await settled();
  expect(f.tones).toEqual([]);
});

test("a tone that is still sounding drops the next chime; once it has ended the next one plays", async () => {
  const f = fakeCtx("running");
  expect(await playChime(f.audio)).toBe(true);
  f.ctx.currentTime = 10 + 0.3 - 0.001;
  expect(await playChime(f.audio)).toBe(false);
  f.ctx.currentTime = 10 + 0.3;
  expect(await playChime(f.audio)).toBe(true);
  expect(f.tones).toEqual([10, 10 + 0.3]);
});

test("chimes asked for at once on a context that resumes in time make one tone", async () => {
  const f = fakeCtx("suspended");
  f.ctx.resume.mockImplementation(async () => {
    f.ctx.state = "running";
    return undefined;
  });
  const results = await Promise.all([playChime(f.audio), playChime(f.audio), playChime(f.audio)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(f.tones).toEqual([10]);
});

test("each context keeps its own clock: a tone on one does not silence another", async () => {
  const a = fakeCtx("running");
  const b = fakeCtx("running");
  expect(await playChime(a.audio)).toBe(true);
  expect(await playChime(b.audio)).toBe(true);
  expect(a.tones).toEqual([10]);
  expect(b.tones).toEqual([10]);
});

test("a resume() that takes a moment is waited for: the tone starts at the resumed time", async () => {
  const f = fakeCtx("suspended");
  f.ctx.resume.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 5));
    f.ctx.state = "running";
    f.ctx.currentTime = 12;
    return undefined;
  });
  expect(await playChime(f.audio)).toBe(true);
  expect(f.tones).toEqual([12]);
});

test("the default grace is one second: a resume() that stays pending is dropped after about that long", async () => {
  const f = fakeCtx("suspended");
  pendingResume(f);
  const t0 = performance.now();
  expect(await within(2500, playChime(f.audio))).toBe(false);
  const waited = performance.now() - t0;
  expect(CHIME_RESUME_GRACE_MS).toBe(1000);
  expect(waited).toBeGreaterThanOrEqual(900);
  expect(waited).toBeLessThan(2000);
});

test("the grace timer is cleared once resume() has settled, so none is left running", async () => {
  const live = new Set<unknown>();
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = real.set(fn, ms);
    live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    live.delete(id);
    real.clear(id);
  }) as typeof clearTimeout;
  try {
    const ok = fakeCtx("suspended");
    ok.ctx.resume.mockImplementation(async () => {
      ok.ctx.state = "running";
      return undefined;
    });
    expect(await playChime(ok.audio)).toBe(true);
    expect([...live]).toEqual([]);
    const denied = fakeCtx("suspended");
    denied.ctx.resume.mockImplementation(async () => {
      throw new Error("no output device");
    });
    expect(await playChime(denied.audio)).toBe(false);
    expect([...live]).toEqual([]);
  } finally {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

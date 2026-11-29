import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveCaptionStabilizer, LiveTranslationPump, type LiveSegment } from '../src/content/live-caption.ts';

const text = (segments: LiveSegment[]) => segments.map((s) => s.text);

describe('LiveCaptionStabilizer', () => {
  it('commits only words two partials agree on, at a punctuation boundary', () => {
    const c = new LiveCaptionStabilizer();
    expect(text(c.ingest('A few countries', false, 0))).toEqual([]);
    expect(text(c.ingest('A few countries rise to the top,', false, 100))).toEqual([]);
    expect(text(c.ingest('A few countries rise to the top, and that', false, 200))).toEqual(['A few countries rise to the top,']);
    expect(text(c.ingest('A few countries rise to the top, and that is', false, 300))).toEqual([]);
  });

  it('does not stall without punctuation: commits after maxWords', () => {
    const c = new LiveCaptionStabilizer({ maxWords: 4 });
    const line = 'we started with the UK and Japan and Saudi Arabia next';
    c.ingest(line, false, 0);
    expect(text(c.ingest(line, false, 100))).toEqual(['we started with the', 'UK and Japan and']);
  });

  it('commits a short stable tail after maxWaitMs', () => {
    const c = new LiveCaptionStabilizer({ maxWaitMs: 1000 });
    c.ingest('I think there are many', false, 0);
    expect(text(c.ingest('I think there are many', false, 500))).toEqual([]);
    expect(text(c.ingest('I think there are many', false, 1100))).toEqual(['I think there']);
  });

  it('flushes the remainder on final and starts the next sentence fresh', () => {
    const c = new LiveCaptionStabilizer();
    expect(text(c.ingest('I would recommend Tokyo', true, 0))).toEqual(['I would recommend Tokyo']);
    expect(text(c.ingest('Next one', true, 10))).toEqual(['Next one']);
  });

  it('reports when the segment\'s last word first appeared, for the lag display', () => {
    const c = new LiveCaptionStabilizer();
    c.ingest('Markets fell', false, 1000);
    c.ingest('Markets fell sharply today,', false, 1400);
    const [segment] = c.ingest('Markets fell sharply today, as investors', false, 1800);
    expect(segment).toEqual({ text: 'Markets fell sharply today,', seenAt: 1400 });
  });
});

describe('LiveTranslationPump', () => {
  it('never queues more than one request behind the one in flight, keeping the newest timing', async () => {
    const calls: string[] = [];
    const shown: number[] = [];
    let release: () => void = () => {};
    const pump = new LiveTranslationPump<number>(
      (source) => { calls.push(source); return new Promise((r) => { release = () => r(source.toUpperCase()); }); },
      (_t, _s, meta) => shown.push(meta),
    );
    pump.push('one', 1);
    pump.push('two', 2);
    pump.push('three', 3);
    release();
    await new Promise((r) => setTimeout(r, 0));
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(['one', 'two three']);
    expect(shown).toEqual([1, 3]);
  });

  it('hands back the exact source each translation was produced from', async () => {
    const pairs: Array<[string | undefined, string]> = [];
    let release: () => void = () => {};
    const pump = new LiveTranslationPump<number>(
      (source) => new Promise((r) => { release = () => r(source.toUpperCase()); }),
      (translation, source) => { pairs.push([translation, source]); },
    );
    // 'two' and 'three' arrive while 'one' is still in flight, so they translate as one batch --
    // the source handed back must be that whole batch, not just its last segment.
    pump.push('one', 1);
    pump.push('two', 2);
    pump.push('three', 3);
    release();
    await new Promise((r) => setTimeout(r, 0));
    release();
    await new Promise((r) => setTimeout(r, 0));

    // Pairing the newest English with whatever translation last came back shows unrelated lines.
    expect(pairs).toEqual([['ONE', 'one'], ['TWO THREE', 'two three']]);
  });

  it('reports a failed translation so the caller can keep the source on screen', async () => {
    const pairs: Array<[string | undefined, string]> = [];
    const pump = new LiveTranslationPump<number>(
      async (source) => { if (source === 'bad') throw new Error('offline'); return source.toUpperCase(); },
      (translation, source) => { pairs.push([translation, source]); },
    );
    pump.push('bad', 1);
    await new Promise((r) => setTimeout(r, 0));
    pump.push('good', 2);
    await new Promise((r) => setTimeout(r, 0));

    expect(pairs).toEqual([[undefined, 'bad'], ['GOOD', 'good']]);
  });
});

describe('LiveTranslationPump timeout', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows the source when a translation never settles, and keeps going', async () => {
    const shown: Array<{ translation?: string; source: string }> = [];
    // A request that neither resolves nor rejects: awaiting it alone never reaches a `finally`,
    // so `inFlight` stayed true and no caption was drawn for the rest of the broadcast
    // (2026-11-27: five segments committed, none queued).
    const pump = new LiveTranslationPump<undefined>(
      (text) => (text === 'first' ? new Promise<string>(() => {}) : Promise.resolve(`[${text}]`)),
      (translation, source) => shown.push({ translation, source }),
    );

    pump.push('first', undefined);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(shown).toEqual([{ translation: undefined, source: 'first' }]);

    // The pump is not wedged: the next segment is translated normally.
    pump.push('second', undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown.at(-1)).toEqual({ translation: '[second]', source: 'second' });
  });

  it('does not cut a translation that answers in time', async () => {
    const shown: string[] = [];
    const pump = new LiveTranslationPump<undefined>(
      async (text) => { await new Promise((resolve) => setTimeout(resolve, 1_000)); return `[${text}]`; },
      (translation) => shown.push(translation ?? 'none'),
    );

    pump.push('hello', undefined);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(shown).toEqual(['[hello]']);
  });
});

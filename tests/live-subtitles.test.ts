import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveSubtitles, type AsrResult } from '../src/content/live-subtitles.ts';

const PLAYLIST_URL = 'https://cdn.example.net/ch/live.m3u8';
const FIRST_START = Date.parse('2026-11-26T08:38:25.000Z');

/** Two 10s segments, dated like a real live playlist. Only the newest (101, 08:38:35) is taken. */
const PLAYLIST = `#EXTM3U
#EXT-X-TARGETDURATION:15
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:10.000,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:25.000Z
100.ts
#EXTINF:10.000,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:35.000Z
101.ts
`;

/** The same window one segment later: 102 starts at 08:38:45. */
const NEXT_PLAYLIST = `${PLAYLIST}#EXTINF:10.000,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:45.000Z
102.ts
`;

/**
 * The clock: the newest segment of PLAYLIST ends at 08:38:45 and the player has buffered to 20s,
 * so media time t is broadcast time 08:38:25 + t. Audio starts with segment 101 at 08:38:35.
 */
function harness(overrides: { failSegments?: boolean; playlists?: string[] } = {}) {
  const shown: Array<{ source: string; translation?: string } | null> = [];
  const errors: string[] = [];
  let emit: ((result: AsrResult) => void) | undefined;
  let fail: ((code: string) => void) | undefined;
  const sent: number[] = [];
  const reports: string[] = [];
  const playlists = overrides.playlists ?? [PLAYLIST];
  let poll = 0;
  /** The playhead sits well behind the live edge, as a real player's does. */
  const video = { currentTime: 0, buffered: { length: 1, end: () => 20 }, addEventListener() {}, removeEventListener() {} };
  let current: unknown = video;

  const live = new LiveSubtitles(PLAYLIST_URL, {
    video: () => current as HTMLVideoElement,
    openAsr: async (handlers) => {
      emit = handlers.onResult;
      fail = handlers.onError;
      return { send: (pcm) => sent.push(pcm.length), close: () => {} };
    },
    translate: async (text) => `[${text}]`,
    show: (source, translation) => shown.push({ source, translation }),
    clear: () => shown.push(null),
    onError: (code) => errors.push(code),
    report: (line) => reports.push(line),
    // 10 seconds of 16 kHz audio per segment, matching the playlist's EXTINF.
    decode: async () => new Int16Array(160_000),
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('.m3u8')) return new Response(playlists[Math.min(poll++, playlists.length - 1)]);
      if (overrides.failSegments) return new Response('', { status: 403 });
      return new Response(new Uint8Array([1]));
    }) as typeof fetch,
  });

  return {
    live, shown, errors, sent, video, reports,
    emit: (result: AsrResult) => emit?.(result),
    fail: (code: string) => fail?.(code),
    swapVideo: (next: unknown) => { current = next; },
    sentSamples: () => sent.reduce((total, n) => total + n, 0),
    /** Lets the feed's awaits settle without letting its poll timer fire. */
    settle: () => vi.advanceTimersByTimeAsync(0),
    lastShown: () => shown.filter((s) => s !== null).at(-1),
  };
}

describe('LiveSubtitles', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('feeds the recognizer at the rate the audio was spoken, not a segment at a time', async () => {
    const h = harness();
    await h.live.start();
    await vi.advanceTimersByTimeAsync(1_000);

    // A whole segment handed over at once -- or the ~48s window at startup -- left the streaming
    // recognizer with a few seconds recognized and nothing after (doc/29 §4.15).
    expect(h.sentSamples()).toBeGreaterThanOrEqual(15_000);
    expect(h.sentSamples()).toBeLessThanOrEqual(17_600);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sentSamples()).toBe(160_000); // the one segment, all of it, and nothing invented
    h.live.stop();
  });

  it('holds a caption until the playhead reaches the moment it was spoken', async () => {
    const h = harness();
    await h.live.start();
    await vi.advanceTimersByTimeAsync(200);

    // 2s into the audio sent, which began with segment 101 at 08:38:35: spoken at 08:38:37.
    h.emit({ text: 'markets are open today and', final: true, endTimeMs: 2_000 });
    await h.settle();

    h.video.currentTime = 11; // 08:38:36 -- a second short
    await vi.advanceTimersByTimeAsync(250);
    expect(h.lastShown()).toBeUndefined();

    h.video.currentTime = 13; // 08:38:38
    await vi.advanceTimersByTimeAsync(250);
    expect(h.lastShown()).toEqual({ source: 'markets are open today and', translation: '[markets are open today and]' });
    h.live.stop();
  });

  it('dates captions by the segment they came from, not by when recognition finished', async () => {
    const h = harness({ playlists: [PLAYLIST, NEXT_PLAYLIST] });
    await h.live.start();
    // Segment 102 arrives on the next poll and starts going out once 101 is finished.
    await vi.advanceTimersByTimeAsync(10_500);

    // 12s into the audio sent is 2s into 102, which starts at 08:38:45: spoken at 08:38:47.
    h.emit({ text: 'that is the story this hour', final: true, endTimeMs: 12_000 });
    await h.settle();

    h.video.currentTime = 20; // 08:38:45 -- not yet
    await vi.advanceTimersByTimeAsync(250);
    expect(h.lastShown()).toBeUndefined();

    h.video.currentTime = 23; // 08:38:48
    await vi.advanceTimersByTimeAsync(250);
    expect(h.lastShown()?.source).toBe('that is the story this hour');
    h.live.stop();
  });

  it('clears the overlay when the playhead runs past the last caption', async () => {
    const h = harness();
    await h.live.start();
    await vi.advanceTimersByTimeAsync(200);
    h.emit({ text: 'one last line', final: true, endTimeMs: 1_000 }); // 08:38:36
    await h.settle();
    h.video.currentTime = 12;
    await vi.advanceTimersByTimeAsync(250);
    expect(h.lastShown()?.source).toBe('one last line');

    // Nothing new recognized and the playhead moves well on: the overlay must empty rather than
    // leave a stale line sitting under live video (doc/29 §4.5).
    h.video.currentTime = 25;
    await vi.advanceTimersByTimeAsync(250);

    expect(h.shown.at(-1)).toBeNull();
    h.live.stop();
  });

  it('recalibrates when the page swaps the player element', async () => {
    const h = harness();
    await h.live.start();
    await vi.advanceTimersByTimeAsync(250);

    // A different element has its own media timeline; the old offset means nothing on it. Carried
    // over, it put the picture -1.9s behind live, which cannot happen (doc/29 §4.15).
    h.swapVideo({ ...h.video, currentTime: 500, buffered: { length: 0, end: () => 0 } });
    await vi.advanceTimersByTimeAsync(250);

    expect(h.reports.some((line) => line.includes('时钟重新标定'))).toBe(true);
    h.live.stop();
  });

  it('stops and reports the reason when the recognizer refuses the account', async () => {
    const h = harness();
    await h.live.start();

    h.fail('PRO_REQUIRED');

    expect(h.errors).toEqual(['PRO_REQUIRED']);
    // Stopped, so the next tick cannot draw anything.
    h.video.currentTime = 30;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.shown.filter((s) => s !== null)).toHaveLength(0);
  });

  it('counts the segments it could not fetch, instead of discarding them silently', async () => {
    const h = harness({ failSegments: true });
    await h.live.start();
    await vi.advanceTimersByTimeAsync(10_000);

    // The first real run sent 63s of audio across 232s of broadcast and nothing on either side
    // could say why: the server proved recognition worked, while here every failed segment went
    // into an empty `onError`. A hole must be tellable from the stream not arriving at all.
    const line = h.reports.find((l) => l.includes('分片'));
    expect(line).toContain('成功=0 失败=1');
    expect(line).toContain('403');
    h.live.stop();
  });

  it('names the rendition it followed, which may not be the one on screen', async () => {
    const h = harness();
    await h.live.start();

    // A page carrying several channels at once (Bloomberg carries four) could have us captioning
    // a stream the viewer is not watching, and nothing else would reveal it.
    expect(h.reports[0]).toContain(PLAYLIST_URL);
    h.live.stop();
  });

  it('draws nothing at all before the clock has been calibrated', async () => {
    const h = harness();
    // A player with nothing buffered yet gives the feed no observation to work from.
    h.video.buffered = { length: 0, end: () => 0 } as unknown as typeof h.video.buffered;
    await h.live.start();
    await vi.advanceTimersByTimeAsync(200);
    h.emit({ text: 'too early', final: true, endTimeMs: 1_000 });
    await h.settle();
    h.video.currentTime = 11;
    await vi.advanceTimersByTimeAsync(500);

    // Guessing a position would put the caption on the wrong frame; showing nothing is correct.
    expect(h.shown.filter((s) => s !== null)).toHaveLength(0);
    h.live.stop();
  });
});

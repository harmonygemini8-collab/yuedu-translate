import { describe, expect, it } from 'vitest';
import { AudioTimeline, CaptionTimeline, PlaybackClock } from '../src/content/hls-sync.ts';

const AT = (iso: string) => Date.parse(iso);

describe('PlaybackClock', () => {
  it('dates the frame on screen once it has seen the playlist edge', () => {
    const clock = new PlaybackClock();
    expect(clock.calibrated).toBe(false);
    expect(clock.at(100)).toBeUndefined();

    // The newest segment ends at 08:39:05; the player has buffered up to media time 126.4s.
    clock.observe(AT('2026-11-26T08:39:05.000Z'), 126.4);

    expect(clock.calibrated).toBe(true);
    // The playhead is 40s behind that edge, so it is showing 08:38:25.
    expect(clock.at(86.4)).toBe(AT('2026-11-26T08:38:25.000Z'));
  });

  it('keeps the smallest offset seen, since a bigger one means the player lagged the playlist', () => {
    const clock = new PlaybackClock();
    // Looked while the player had not yet fetched the newest segment: edge runs 10s ahead of it.
    clock.observe(AT('2026-11-26T08:39:05.000Z'), 116.4);
    const stale = clock.at(86.4);
    // Looked again just after the player caught up.
    clock.observe(AT('2026-11-26T08:39:05.000Z'), 126.4);

    expect(stale).toBe(AT('2026-11-26T08:38:35.000Z')); // 10s wrong, in the expected direction
    expect(clock.at(86.4)).toBe(AT('2026-11-26T08:38:25.000Z'));
  });

  it('lets a bad observation age out instead of pinning the clock wrong for good', () => {
    const clock = new PlaybackClock(3);
    // Sampled across the race the ordering rule guards against: the player had appended a segment
    // the playlist in hand did not list yet, so this one comes out ~10s too small.
    clock.observe(AT('2026-11-26T08:39:05.000Z'), 136.4);
    expect(clock.at(86.4)).toBe(AT('2026-11-26T08:38:15.000Z')); // 10s early

    for (let i = 0; i < 3; i++) clock.observe(AT('2026-11-26T08:39:05.000Z'), 126.4);

    expect(clock.at(86.4)).toBe(AT('2026-11-26T08:38:25.000Z'));
  });

  it('forgets its estimate when told to, so a seek cannot leave it stale', () => {
    const clock = new PlaybackClock();
    clock.observe(AT('2026-11-26T08:39:05.000Z'), 126.4);
    clock.reset();

    expect(clock.calibrated).toBe(false);
    expect(clock.at(86.4)).toBeUndefined();
  });
});

describe('AudioTimeline', () => {
  const second = 16_000;

  it('turns a recognizer position into the moment it was spoken', () => {
    const timeline = new AudioTimeline();
    timeline.push({ startsAt: AT('2026-11-26T08:38:25.000Z'), durationMs: 10_000 }, 10 * second);
    timeline.push({ startsAt: AT('2026-11-26T08:38:35.000Z'), durationMs: 10_000 }, 10 * second);

    expect(timeline.at(0)).toBe(AT('2026-11-26T08:38:25.000Z'));
    expect(timeline.at(4_000)).toBe(AT('2026-11-26T08:38:29.000Z'));
    expect(timeline.at(12_000)).toBe(AT('2026-11-26T08:38:37.000Z'));
  });

  it('does not shift later captions when a segment was skipped', () => {
    const timeline = new AudioTimeline();
    timeline.push({ startsAt: AT('2026-11-26T08:38:25.000Z'), durationMs: 10_000 }, 10 * second);
    // The 08:38:35 segment failed to download; the next one sent is the one after it.
    timeline.push({ startsAt: AT('2026-11-26T08:38:45.000Z'), durationMs: 10_000 }, 10 * second);

    // Recognizer position 12s is 2s into the second segment sent -- 08:38:47, not 08:38:37.
    expect(timeline.at(12_000)).toBe(AT('2026-11-26T08:38:47.000Z'));
  });

  it('reports where each segment lands in the audio stream', () => {
    const timeline = new AudioTimeline();

    expect(timeline.push({ startsAt: 0, durationMs: 10_000 }, 10 * second)).toBe(0);
    expect(timeline.push({ startsAt: 10_000, durationMs: 9_720 }, 9.72 * second)).toBe(10_000);
  });

  it('has nothing to say before any audio was sent', () => {
    expect(new AudioTimeline().at(0)).toBeUndefined();
  });

  it('prunes marks the playhead has long passed but keeps the current one', () => {
    const timeline = new AudioTimeline(60_000);
    for (let i = 0; i < 20; i++) timeline.push({ startsAt: i * 10_000, durationMs: 10_000 }, 10 * second);

    timeline.prune(150_000);

    expect(timeline.at(195_000)).toBe(195_000); // still maps the live end correctly
  });

  it('keeps marks for audio the playhead has passed, because recognition lags it', () => {
    // The whole window goes to the recognizer at once at startup, so the playhead already sits in
    // the middle of audio that was only just sent; results for the part behind it arrive seconds
    // later. Pruning on the playhead alone discarded exactly those marks, and every caption of
    // the 2026-11-27 run came back undatable (`无法定位=2` out of `收到=2`).
    const timeline = new AudioTimeline();
    for (let i = 0; i < 5; i++) timeline.push({ startsAt: i * 10_000, durationMs: 10_000 }, 10 * second);

    timeline.prune(30_000); // playhead two segments into the backfilled window

    expect(timeline.at(5_000)).toBe(5_000);
  });

  it('still forgets marks old enough that nothing can refer to them', () => {
    const timeline = new AudioTimeline(60_000);
    for (let i = 0; i < 100; i++) timeline.push({ startsAt: i * 10_000, durationMs: 10_000 }, 10 * second);

    timeline.prune(900_000);

    // A session running for hours must not keep every segment it ever sent.
    expect(timeline.at(5_000)).toBeUndefined();
    expect(timeline.at(895_000)).toBe(895_000);
  });
});

describe('CaptionTimeline', () => {
  const caption = (startsAt: number, source: string) => ({ startsAt, source, translation: source.toUpperCase() });

  it('holds a caption back until the playhead reaches it', () => {
    const timeline = new CaptionTimeline();
    timeline.add(caption(10_000, 'later'));

    expect(timeline.at(5_000)).toBeUndefined(); // ready, but the picture has not got there yet
    expect(timeline.at(10_000)?.source).toBe('later');
  });

  it('shows the newest caption the playhead has passed', () => {
    const timeline = new CaptionTimeline();
    timeline.add(caption(10_000, 'first'));
    timeline.add(caption(13_000, 'second'));

    expect(timeline.at(12_000)?.source).toBe('first');
    expect(timeline.at(14_000)?.source).toBe('second');
  });

  it('orders captions by their moment, not by when recognition finished them', () => {
    const timeline = new CaptionTimeline();
    timeline.add(caption(13_000, 'second'));
    timeline.add(caption(10_000, 'first'));

    expect(timeline.at(11_000)?.source).toBe('first');
  });

  it('clears instead of freezing the last line when recognition stops', () => {
    const timeline = new CaptionTimeline(8_000);
    timeline.add(caption(10_000, 'last words'));

    expect(timeline.at(17_000)?.source).toBe('last words');
    // Eight seconds on with nothing new: the overlay empties rather than sitting under live video,
    // which is how doc/29 §4.5's frozen caption presented.
    expect(timeline.at(19_000)).toBeUndefined();
  });

  it('prunes what the playhead has passed and keeps what is on screen', () => {
    const timeline = new CaptionTimeline(8_000);
    timeline.add(caption(10_000, 'gone'));
    timeline.add(caption(30_000, 'showing'));

    timeline.prune(32_000);

    expect(timeline.size).toBe(1);
    expect(timeline.at(32_000)?.source).toBe('showing');
  });
});

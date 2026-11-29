import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HlsAudioFeed, isLivePlaylist, parseMasterPlaylist, parseMediaPlaylist } from '../src/content/hls-stream.ts';

const MASTER_URL = 'https://news.example.com/streams/asia.m3u8';

// Shaped after the real bloomberg.com/live/asia master: four muxed A/V variants, no audio-only one.
const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
https://cdn.example.net/ch/hd-4_live.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=480x272,CODECS="avc1.640015,mp4a.40.2"
https://cdn.example.net/ch/hd-7_live.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=960x540,CODECS="avc1.64001f,mp4a.40.2"
https://cdn.example.net/ch/hd-5_live.m3u8
`;

/** The real playlists put EXTINF before EXT-X-PROGRAM-DATE-TIME, so these do too. */
function mediaPlaylist(firstSequence: number, count: number, firstStart = '2026-11-26T08:38:25.000Z'): string {
  let body = `#EXTM3U\n#EXT-X-TARGETDURATION:15\n#EXT-X-MEDIA-SEQUENCE:${firstSequence}\n#EXT-X-VERSION:3\n\n`;
  for (let i = 0; i < count; i++) {
    const startsAt = new Date(Date.parse(firstStart) + i * 9_720).toISOString();
    body += `#EXTINF:9.720,\n#EXT-X-PROGRAM-DATE-TIME:${startsAt}\n${firstSequence + i}.ts\n`;
  }
  return body;
}

describe('HLS playlist parsing', () => {
  it('orders master variants cheapest first, since the video is thrown away', () => {
    const variants = parseMasterPlaylist(MASTER, MASTER_URL);

    expect(variants.map((v) => v.bandwidth)).toEqual([400_000, 800_000, 1_200_000]);
    expect(variants[0]!.url).toBe('https://cdn.example.net/ch/hd-7_live.m3u8');
  });

  it('dates every segment and resolves relative URLs', () => {
    const { targetDurationMs, segments } = parseMediaPlaylist(
      mediaPlaylist(21_820_215, 3),
      'https://cdn.example.net/ch/hd-7_live.m3u8',
    );

    expect(targetDurationMs).toBe(15_000);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({
      url: 'https://cdn.example.net/ch/21820215.ts',
      durationMs: 9_720,
      sequence: 21_820_215,
      startsAt: Date.parse('2026-11-26T08:38:25.000Z'),
    });
    expect(segments[2]!.sequence).toBe(21_820_217);
  });

  it('dates a segment from the one before it when the playlist carries only one date', () => {
    const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:15
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:9.720,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:25.000Z
100.ts
#EXTINF:9.720,
101.ts
#EXTINF:4.000,
102.ts
`;
    const { segments } = parseMediaPlaylist(playlist, 'https://cdn.example.net/ch/x.m3u8');

    const base = Date.parse('2026-11-26T08:38:25.000Z');
    expect(segments.map((s) => s.startsAt)).toEqual([base, base + 9_720, base + 19_440]);
  });

  it('trusts each segment\'s own date over one derived from the segment before', () => {
    // A real bloomberg.com window held a 108ms segment among 10s ones, so a date carried forward
    // from the previous segment's duration would put everything after it in the wrong place.
    const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:15
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:0.108,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:25.000Z
100.ts
#EXTINF:9.903,
#EXT-X-PROGRAM-DATE-TIME:2026-11-26T08:38:35.000Z
101.ts
`;
    const { segments } = parseMediaPlaylist(playlist, 'https://cdn.example.net/ch/x.m3u8');

    expect(segments.map((s) => s.durationMs)).toEqual([108, 9_903]);
    expect(segments[1]!.startsAt).toBe(Date.parse('2026-11-26T08:38:35.000Z'));
  });
});

describe('HlsAudioFeed', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Serves the master, then each playlist in turn on successive polls, and 1-byte segments. */
  function server(playlists: string[]) {
    const requested: string[] = [];
    let poll = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url === MASTER_URL) return new Response(MASTER);
      if (url.endsWith('.m3u8')) return new Response(playlists[Math.min(poll++, playlists.length - 1)]);
      return new Response(new Uint8Array([1]));
    }) as typeof fetch;
    return { fetchImpl, requested };
  }

  const decode = async (bytes: Uint8Array) => new Int16Array(bytes.length ? 4 : 0);

  it('starts at the newest segment rather than taking the whole window', async () => {
    const { fetchImpl } = server([mediaPlaylist(100, 5)]);
    const seen: number[] = [];
    const feed = new HlsAudioFeed(MASTER_URL, { onAudio: (_pcm, s) => seen.push(s.sequence), fetch: fetchImpl, decode });

    await feed.start();
    feed.stop();

    // The window could only be recognized in time by sending it faster than realtime, and a
    // streaming recognizer handed ~48s at once recognized a few seconds and went quiet
    // (doc/29 §4.15).
    expect(seen).toEqual([104]);
  });

  it('uses the cheapest variant, not the first one listed', async () => {
    const { fetchImpl, requested } = server([mediaPlaylist(100, 1)]);
    const feed = new HlsAudioFeed(MASTER_URL, { onAudio: () => {}, fetch: fetchImpl, decode });

    await feed.start();
    feed.stop();

    expect(requested).toContain('https://cdn.example.net/ch/hd-7_live.m3u8');
    expect(requested).not.toContain('https://cdn.example.net/ch/hd-4_live.m3u8');
  });

  it('takes each segment once as the window slides', async () => {
    const { fetchImpl } = server([mediaPlaylist(100, 5), mediaPlaylist(102, 5)]);
    const seen: number[] = [];
    const feed = new HlsAudioFeed(MASTER_URL, { onAudio: (_pcm, s) => seen.push(s.sequence), fetch: fetchImpl, decode });

    await feed.start();
    await vi.advanceTimersByTimeAsync(7_500);
    feed.stop();

    // 104 is in both polls and must not be recognized, or paid for, twice.
    expect(seen).toEqual([104, 105, 106]);
  });

  it('skips a segment it cannot fetch and keeps going', async () => {
    let poll = 0;
    const failing = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === MASTER_URL) return new Response(MASTER);
      if (url.endsWith('.m3u8')) return new Response(poll++ === 0 ? mediaPlaylist(100, 1) : mediaPlaylist(100, 4));
      if (url.endsWith('101.ts')) return new Response('nope', { status: 503 });
      return new Response(new Uint8Array([1]));
    }) as typeof fetch;
    const seen: number[] = [];
    const errors: string[] = [];
    const feed = new HlsAudioFeed(MASTER_URL, {
      onAudio: (_pcm, s) => seen.push(s.sequence),
      onError: (error) => errors.push(error.message),
      fetch: failing,
      decode,
    });

    await feed.start();
    await vi.advanceTimersByTimeAsync(7_500);
    feed.stop();

    expect(seen).toEqual([100, 102, 103]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('503');
  });

  it('stops polling once stopped', async () => {
    const { fetchImpl, requested } = server([mediaPlaylist(100, 1)]);
    const feed = new HlsAudioFeed(MASTER_URL, { onAudio: () => {}, fetch: fetchImpl, decode });

    await feed.start();
    feed.stop();
    const after = requested.length;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(requested).toHaveLength(after);
  });
});

describe('HlsAudioFeed playlist resolution and calibration', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('follows a media playlist handed to it directly, with no master in sight', async () => {
    // Discovery reports whichever playlist the page asked for first, which can be the variant.
    const MEDIA_URL = 'https://cdn.example.net/ch/hd-7_live.m3u8';
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === MEDIA_URL) return new Response(mediaPlaylist(100, 2));
      return new Response(new Uint8Array([1]));
    }) as typeof fetch;
    const seen: number[] = [];
    const feed = new HlsAudioFeed(MEDIA_URL, {
      onAudio: (_pcm, s) => seen.push(s.sequence),
      fetch: fetchImpl,
      decode: async () => new Int16Array(4),
    });

    await feed.start();
    feed.stop();

    expect(seen).toEqual([101]);
  });

  it('samples the buffered end before fetching the playlist, not after', async () => {
    const order: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === MASTER_URL) return new Response(MASTER);
      if (url.endsWith('.m3u8')) { order.push('fetch playlist'); return new Response(mediaPlaylist(100, 2)); }
      return new Response(new Uint8Array([1]));
    }) as typeof fetch;
    const polls: Array<[number, number]> = [];
    const feed = new HlsAudioFeed(MASTER_URL, {
      onAudio: () => {},
      bufferedEnd: () => { order.push('sample buffered'); return 126.4; },
      onPoll: (liveEdgeAt, bufferedEnd) => polls.push([liveEdgeAt, bufferedEnd]),
      fetch: fetchImpl,
      decode: async () => new Int16Array(4),
    });

    await feed.start();
    feed.stop();

    // Reversed, the player can be ahead of the playlist in hand and PlaybackClock's offset comes
    // out too small -- the one direction a minimum cannot recover from.
    expect(order).toEqual(['sample buffered', 'fetch playlist']);
    // The live edge is the end of the newest segment: 100 starts at 08:38:25, 101 runs to +19.44s.
    expect(polls).toEqual([[Date.parse('2026-11-26T08:38:25.000Z') + 19_440, 126.4]]);
  });

  it('says nothing about the clock when the caller is not tracking a player', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === MASTER_URL) return new Response(MASTER);
      if (url.endsWith('.m3u8')) return new Response(mediaPlaylist(100, 1));
      return new Response(new Uint8Array([1]));
    }) as typeof fetch;
    const polls: unknown[] = [];
    const feed = new HlsAudioFeed(MASTER_URL, {
      onAudio: () => {},
      onPoll: (...args) => polls.push(args),
      fetch: fetchImpl,
      decode: async () => new Int16Array(4),
    });

    await feed.start();
    feed.stop();

    expect(polls).toHaveLength(0);
  });
});

describe('isLivePlaylist', () => {
  const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n';
  const MEDIA = (tail: string) => `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:9
#EXTINF:10.000,
#EXT-X-PROGRAM-DATE-TIME:2026-11-27T09:00:00.000Z
9.ts
${tail}`;
  const serve = (pages: Record<string, string>): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const body = pages[String(input)];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    }) as typeof fetch;

  it('follows a master playlist to a variant before deciding', async () => {
    // A master carries no segments and never an ENDLIST, so answering from it would call every
    // stream -- video on demand included -- live.
    const get = serve({ 'https://cdn.test/m.m3u8': MASTER, 'https://cdn.test/low.m3u8': MEDIA('#EXT-X-ENDLIST\n') });
    expect(await isLivePlaylist('https://cdn.test/m.m3u8', get)).toBe(false);
  });

  it('calls a playlist still being written to live, whatever the player reports', async () => {
    // The check this replaced read `video.duration` and treated a finite value as on demand;
    // Bloomberg's player reports its DVR window (184.68s), so live subtitles never appeared on
    // exactly the stream they were built for.
    const get = serve({ 'https://cdn.test/m.m3u8': MASTER, 'https://cdn.test/low.m3u8': MEDIA('') });
    expect(await isLivePlaylist('https://cdn.test/m.m3u8', get)).toBe(true);
  });

  it('accepts a variant URL on its own, which is what discovery may report first', async () => {
    expect(await isLivePlaylist('https://cdn.test/low.m3u8', serve({ 'https://cdn.test/low.m3u8': MEDIA('') }))).toBe(true);
  });

  it('says no rather than throwing when the playlist cannot be read', async () => {
    // Offering a row that cannot work is worse than not offering it.
    expect(await isLivePlaylist('https://cdn.test/gone.m3u8', serve({}))).toBe(false);
  });

  it('says no for a playlist carrying no datable segments', async () => {
    // Without EXT-X-PROGRAM-DATE-TIME there is no shared clock, so nothing could be synced.
    const undated = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.000,\n9.ts\n';
    expect(await isLivePlaylist('https://cdn.test/low.m3u8', serve({ 'https://cdn.test/low.m3u8': undated }))).toBe(false);
  });
});

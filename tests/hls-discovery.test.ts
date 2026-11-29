import { describe, expect, it, vi } from 'vitest';
import { isPlaylistUrl, watchForPlaylist } from '../src/content/hls-discovery.ts';

describe('isPlaylistUrl', () => {
  it('accepts a playlist however it is dressed up', () => {
    expect(isPlaylistUrl('https://www.bloomberg.com/media-manifest/streams/asia.m3u8')).toBe(true);
    expect(isPlaylistUrl('https://cdn.example.net/ch/hd-7_live.m3u8?token=abc&cdn=1')).toBe(true);
    expect(isPlaylistUrl('https://cdn.example.net/ch/HD-7_LIVE.M3U8')).toBe(true);
  });

  it('rejects anything else, including the segments of the same stream', () => {
    expect(isPlaylistUrl('https://cdn.example.net/ch/21820215.ts')).toBe(false);
    expect(isPlaylistUrl('https://www.bloomberg.com/live/asia')).toBe(false);
    expect(isPlaylistUrl('not a url at all')).toBe(false);
    expect(isPlaylistUrl('https://cdn.example.net/m3u8/player.js')).toBe(false);
  });
});

describe('watchForPlaylist', () => {
  /** Stands in for PerformanceObserver, which jsdom does not implement. */
  function fakeObserver() {
    const instances: Array<{ handler: (list: { getEntries: () => { name: string }[] }) => void; options?: unknown; disconnected: boolean }> = [];
    class FakePerformanceObserver {
      private readonly self: (typeof instances)[number];
      constructor(handler: (list: { getEntries: () => { name: string }[] }) => void) {
        this.self = { handler, disconnected: false };
        instances.push(this.self);
      }
      observe(options: unknown) { this.self.options = options; }
      disconnect() { this.self.disconnected = true; }
    }
    vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);
    const deliver = (...names: string[]) =>
      instances.forEach((i) => i.handler({ getEntries: () => names.map((name) => ({ name })) }));
    return { instances, deliver };
  }

  it('reports playlists the page fetched before it started watching', () => {
    const { instances } = fakeObserver();
    watchForPlaylist(() => {});

    // `buffered: true` is what picks up the player's request, which happens before we are running.
    expect(instances[0]?.options).toEqual({ type: 'resource', buffered: true });
    vi.unstubAllGlobals();
  });

  it('passes on playlist URLs and ignores the segments alongside them', () => {
    const { deliver } = fakeObserver();
    const found: string[] = [];
    watchForPlaylist((url) => found.push(url));

    deliver('https://cdn.example.net/ch/a.m3u8', 'https://cdn.example.net/ch/1.ts', 'https://x.test/b.m3u8');

    expect(found).toEqual(['https://cdn.example.net/ch/a.m3u8', 'https://x.test/b.m3u8']);
    vi.unstubAllGlobals();
  });

  it('reports each playlist once, however often the page refetches it', () => {
    const { deliver } = fakeObserver();
    const found: string[] = [];
    watchForPlaylist((url) => found.push(url));

    // A live player refetches its playlist every few seconds for the whole broadcast.
    deliver('https://cdn.example.net/ch/a.m3u8');
    deliver('https://cdn.example.net/ch/a.m3u8');

    expect(found).toEqual(['https://cdn.example.net/ch/a.m3u8']);
    vi.unstubAllGlobals();
  });

  it('stops watching when told to', () => {
    const { instances } = fakeObserver();
    const stop = watchForPlaylist(() => {});

    stop();

    expect(instances[0]?.disconnected).toBe(true);
    vi.unstubAllGlobals();
  });

  it('does nothing where Resource Timing is unavailable instead of throwing', () => {
    vi.stubGlobal('PerformanceObserver', undefined);
    expect(() => watchForPlaylist(() => {})()).not.toThrow();
    vi.unstubAllGlobals();
  });
});

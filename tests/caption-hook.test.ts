import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The page-world hook that hands caption downloads to the content script. Two things are pinned
 * here, both from the same site (doc/12 §36.5, §36.6): which addresses get their body read, and
 * that a file downloaded *before* the hook was injected is still picked up.
 */
const messages: unknown[] = [];

/** Runs the hook over a stubbed world, the way the browser runs it in the page. */
const install = async (answers: Record<string, string>, entries: string[] = []) => {
  messages.length = 0;
  const asked: { url: string; init?: RequestInit }[] = [];
  const answer = (url: string) => ({ ok: true, text: async () => answers[url] ?? '', clone: () => ({ text: async () => answers[url] ?? '' }) });
  window.fetch = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    return answer(url);
  }) as unknown as typeof fetch;
  vi.spyOn(window, 'postMessage').mockImplementation((data) => void messages.push(data));
  class Observer {
    constructor(private readonly run: (list: { getEntries: () => { name: string }[] }) => void) {}
    observe() {
      this.run({ getEntries: () => entries.map((name) => ({ name })) });
    }
    disconnect() {}
  }
  (window as unknown as Record<string, unknown>).PerformanceObserver = Observer;
  delete (window as unknown as Record<string, unknown>).__yilinCaptionHook;
  vi.resetModules();
  const { wanted } = await import('../src/content/caption-hook');
  const settle = () => new Promise((r) => setTimeout(r, 0));
  await settle();
  return { wanted, asked, settle };
};

afterEach(() => vi.restoreAllMocks());

const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFirst line\n';
const MSN = 'https://example.test/tenant/amp/entityid/AA1YWBy3?blobrefkey=closedcaptionen-us&$blob=1&vtt=true';

describe('the caption hook', () => {
  it('reads a caption file whose address has no file extension at all', async () => {
    // MSN's address carries `vtt=true` only as a query parameter, and while the filter wanted a
    // file extension this file was never read at all.
    const { wanted, settle } = await install({ [MSN]: VTT });
    expect(wanted(MSN)).toBe(true);
    await window.fetch(MSN);
    await settle();
    expect(messages).toEqual([
      expect.objectContaining({ source: 'yilin-captions', kind: 'vtt', body: expect.stringContaining('First line') }),
    ]);
  });

  it('picks up a file the page downloaded before the hook was installed', async () => {
    // The page prefetches its captions while it loads, so wrapping fetch catches nothing: by the
    // time the extension injects this script the files have already arrived. Resource timing
    // remembers them, so each is asked for again and comes back from the cache.
    const { asked } = await install({ [MSN]: VTT }, [MSN, 'https://example.test/feed/me']);
    // Without cookies: the CDN sends `Access-Control-Allow-Origin: *`, and the browser blocks a
    // credentialed request against that -- which is how every one of these re-reads first failed.
    expect(asked).toEqual([{ url: MSN, init: { credentials: 'omit' } }]);
    expect(messages).toEqual([expect.objectContaining({ source: 'yilin-captions', body: expect.stringContaining('First line') })]);
  });

  it('reports nothing for an address that only sounds like captions', async () => {
    // The filter is wide on purpose; the body is what decides, so a JSON answer is not reported.
    const url = 'https://example.test/captions/list?v=1';
    const { settle } = await install({ [url]: '{"captions":[]}' });
    await window.fetch(url);
    await settle();
    expect(messages).toEqual([]);
  });

  it('leaves the page\'s other requests unread', async () => {
    const url = 'https://example.test/feed/me';
    const { wanted, asked, settle } = await install({ [url]: VTT });
    expect(wanted(url)).toBe(false);
    await window.fetch(url);
    await settle();
    expect(asked.map((call) => call.url)).toEqual([url]);
    expect(messages).toEqual([]);
  });
});

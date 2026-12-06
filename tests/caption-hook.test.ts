import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The page-world hook that hands caption downloads to the content script. What is pinned here is
 * which addresses get their body read: MSN's player asks for a WebVTT file whose address carries
 * `vtt=true` only as a query parameter, and while the filter wanted a file extension that file was
 * never read -- so the whole translate-ahead path was never reached on that site (doc/12 §36.5).
 */
describe('the caption hook', () => {
  let body = '';
  let wanted: (url: string) => boolean;
  const messages: unknown[] = [];

  beforeAll(async () => {
    // The hook wraps whatever fetch it finds, so the stub goes in before the script runs -- which
    // is why the module is pulled in here rather than imported at the top of the file.
    window.fetch = (async () => ({ clone: () => ({ text: async () => body }) })) as unknown as typeof fetch;
    vi.spyOn(window, 'postMessage').mockImplementation((data) => void messages.push(data));
    wanted = (await import('../src/content/caption-hook')).wanted;
  });

  const get = async (url: string, answer: string) => {
    body = answer;
    messages.length = 0;
    await window.fetch(url);
    await new Promise((r) => setTimeout(r, 0));
    return messages;
  };

  it('reads a caption file whose address has no file extension at all', async () => {
    const url = 'https://example.test/tenant/amp/entityid/AA1YWBy3?blobrefkey=closedcaptionen-us&$blob=1&vtt=true';
    expect(wanted(url)).toBe(true);
    expect(await get(url, 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFirst line\n')).toEqual([
      expect.objectContaining({ source: 'yilin-captions', kind: 'vtt', body: expect.stringContaining('First line') }),
    ]);
  });

  it('reports nothing for an address that only sounds like captions', async () => {
    // The filter is wide on purpose; the body is what decides, so a JSON answer is not reported.
    expect(await get('https://example.test/captions/list?v=1', '{"captions":[]}')).toEqual([]);
  });

  it('leaves the page\'s other requests unread', async () => {
    expect(wanted('https://example.test/feed/me')).toBe(false);
    expect(await get('https://example.test/feed/me', 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nNot ours\n')).toEqual([]);
  });
});

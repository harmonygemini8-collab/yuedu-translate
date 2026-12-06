/**
 * Runs in the page's own JavaScript world, where the player's network calls can be seen; the
 * extension's content script cannot see them from its isolated one. It does one thing: when the
 * player downloads a caption file, it hands a copy of the response to the content script with
 * `postMessage`. Nothing is sent anywhere and no other request is looked at.
 */

/**
 * Which responses are worth reading as text. Not a promise that they ARE captions: the body is what
 * decides (`^WEBVTT` below). The filter only has to be wide enough to catch the request and narrow
 * enough not to read every response the page makes.
 *
 * A file extension is not enough. MSN's player asks for
 * `/tenant/amp/entityid/AA1YWBy3?blobrefkey=closedcaptionen-us&$blob=1&vtt=true` -- a perfectly
 * ordinary WebVTT file whose address has no `.vtt` in it at all, so the old extension test missed
 * it and the whole file-based path (translate the clip up front, show each line exactly on time)
 * was never reached on that site. Any address that says "caption" in some form now gets its body
 * looked at.
 */
export const wanted = (url: string) => /timedtext|caption|subtitle|\bvtt\b|\.vtt|ttml|\.srt/i.test(url);

(() => {
  const win = window as unknown as Record<string, unknown>;
  if (win.__yilinCaptionHook) return;
  win.__yilinCaptionHook = true;

  const report = (url: string, body: string) => {
    try {
      const target = new URL(url, location.href);
      if (target.pathname === '/api/timedtext') {
        const param = (name: string) => target.searchParams.get(name) ?? '';
        window.postMessage(
          { source: 'yilin-captions', kind: param('kind'), lang: param('lang'), tlang: param('tlang'), videoId: param('v'), body },
          location.origin,
        );
        return;
      }
      // A WebVTT file: how players outside YouTube ship their captions (HLS streams name it
      // .webvtt, progressive players .vtt). The body is checked rather than trusted from the
      // address, so a .vtt URL answering with something else is not reported as captions.
      if (/^﻿?WEBVTT/.test(body)) {
        window.postMessage({ source: 'yilin-captions', kind: 'vtt', lang: '', tlang: '', videoId: '', body }, location.origin);
      }
    } catch {
      // A malformed address is not ours to report.
    }
  };
  const originalFetch = window.fetch;

  /**
   * Wrapping `fetch` only catches what the player asks for *after* we are installed, and that is
   * too late on a page that prefetches: MSN's front page downloads a caption file per video card
   * while it loads, so by the time the extension injects this script the files have all arrived and
   * nothing is ever seen again (measured 2026-12-06 -- `installed` in the log with no `body` after
   * it). The browser remembers them in resource timing, buffered from before we ran, so each one is
   * asked for a second time: it comes from the cache, and the body is then read as usual.
   */
  const fetched = new Set<string>();
  const reread = (url: string) => {
    if (fetched.has(url)) return;
    fetched.add(url);
    // No credentials: the CDN answers `Access-Control-Allow-Origin: *`, which the browser refuses
    // to accept for a request that carries cookies -- asking with `credentials: 'include'` got
    // every one of these files blocked (measured 2026-12-06). The file is public anyway.
    originalFetch
      .call(window, url, { credentials: 'omit' })
      .then((response) => (response.ok ? response.text() : ''))
      .then((body) => body && report(url, body))
      .catch(() => {
        // Not readable from here (no CORS headers for us): nothing lost, the wrapped calls remain.
      });
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (wanted(entry.name)) reread(entry.name);
    }).observe({ type: 'resource', buffered: true });
  } catch {
    // No resource timing: the wrapped calls below are then the only source.
  }

  window.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    const promise = originalFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (wanted(url)) {
        // Read from this very answer, and tell reread() not to ask for it a second time.
        fetched.add(url);
        promise.then((response) => response.clone().text()).then((body) => report(url, body)).catch(() => {});
      }
    } catch {
      // The page's request is never held up by this.
    }
    return promise;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const urls = new WeakMap<XMLHttpRequest, string>();
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    urls.set(this, String(url));
    return (originalOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const url = urls.get(this);
    if (url && wanted(url)) {
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') report(url, this.responseText);
        } catch {
          // Not readable as text: not a caption file we can use.
        }
      });
    }
    return originalSend.call(this, body);
  };
})();

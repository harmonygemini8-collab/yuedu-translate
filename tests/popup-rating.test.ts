// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHROME_STORE_URL, FIREFOX_STORE_URL, RATING_PROMPT_THRESHOLD } from '../src/shared/links';

/**
 * The store-rating prompt (doc/03 FR-38 §rating): the real popup.html and popup.ts, with
 * `chrome.*` stubbed and the backend left unconfigured (`hasBackend()` false), so the parts of
 * init() that talk to a server return immediately instead of needing a fake one.
 */

const event = () => ({ addListener: vi.fn() });

async function openPopup(stored: Record<string, unknown>) {
  const html = readFileSync(join(__dirname, '..', 'src', 'popup', 'popup.html'), 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;

  const store: Record<string, unknown> = { uiLang: 'zh-CN', privacyAcknowledged: true, ...stored };
  const tabsCreate = vi.fn(async () => {});
  // jsdom has no matchMedia of its own; popup.ts's unrelated "offer the all-sites permission on a
  // touch screen" branch calls it unconditionally, so it needs a stub answering "not touch" here
  // regardless of what this test is about.
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('__YILIN_API_BASE__', '');
  vi.stubGlobal('__YILIN_PUBLIC__', true);
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'ext-id',
      getManifest: () => ({ version: '9.9.9' }),
      getURL: (p: string) => p,
      onMessage: event(),
      openOptionsPage: vi.fn(),
    },
    storage: {
      local: {
        get: vi.fn(async (key: string | string[] | null) => {
          if (key === null) return { ...store };
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(store, values)),
        remove: vi.fn(async (key: string) => void delete store[key]),
      },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 1, url: 'https://example.com/' }]),
      sendMessage: vi.fn(async () => ({ ok: true, state: { status: 'idle', total: 0, translated: 0, failed: 0, pending: 0 } })),
      create: tabsCreate,
    },
    scripting: { executeScript: vi.fn(async () => {}) },
    permissions: { contains: vi.fn(async () => false), request: vi.fn(async () => false) },
  });

  vi.resetModules();
  await import('../src/popup/popup');
  // init() is only `void`-called at module load; let its one microtask-only await (loadSettings) settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { store, tabsCreate };
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;

describe('store-rating prompt', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('stays hidden below the threshold', async () => {
    await openPopup({ pagesTranslated: RATING_PROMPT_THRESHOLD - 1, ratingPromptDismissed: false });
    expect($('rating').hidden).toBe(true);
  });

  it('stays hidden once already answered, however high the count climbs', async () => {
    await openPopup({ pagesTranslated: RATING_PROMPT_THRESHOLD + 50, ratingPromptDismissed: true });
    expect($('rating').hidden).toBe(true);
  });

  it('shows at the threshold, quotes the count, and opens the Chrome listing', async () => {
    const { store, tabsCreate } = await openPopup({ pagesTranslated: RATING_PROMPT_THRESHOLD, ratingPromptDismissed: false });
    expect($('rating').hidden).toBe(false);
    expect($('rating-body').textContent).toContain(String(RATING_PROMPT_THRESHOLD));
    $('rating-rate').dispatchEvent(new Event('click', { bubbles: true }));
    expect(tabsCreate).toHaveBeenCalledWith({ url: CHROME_STORE_URL });
    expect($('rating').hidden).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.ratingPromptDismissed).toBe(true);
  });

  it('dismissing records the answer without opening a tab', async () => {
    const { store, tabsCreate } = await openPopup({ pagesTranslated: RATING_PROMPT_THRESHOLD, ratingPromptDismissed: false });
    $('rating-dismiss').dispatchEvent(new Event('click', { bubbles: true }));
    expect(tabsCreate).not.toHaveBeenCalled();
    expect($('rating').hidden).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.ratingPromptDismissed).toBe(true);
  });

  it('sends a Firefox reader to AMO instead of the Chrome Web Store', async () => {
    vi.stubGlobal('navigator', { ...navigator, userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' });
    const { tabsCreate } = await openPopup({ pagesTranslated: RATING_PROMPT_THRESHOLD, ratingPromptDismissed: false });
    $('rating-rate').dispatchEvent(new Event('click', { bubbles: true }));
    expect(tabsCreate).toHaveBeenCalledWith({ url: FIREFOX_STORE_URL });
  });
});

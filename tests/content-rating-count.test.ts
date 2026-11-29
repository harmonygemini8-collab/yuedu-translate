import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The store-rating prompt's other half (doc/03 FR-38 §rating, `src/popup/popup.ts` has the prompt
 * itself): the content script's job is only to count a page once it actually finishes translating.
 * Same minimal `chrome.*` stand-in as tests/content-reinject.test.ts, extended with a storage that
 * actually persists (so the count survives a `get`/`set` round trip) and a `TRANSLATE_BATCH` answer
 * (so a page can reach `status: 'done'` at all -- the default "nobody answered" response used
 * elsewhere never gets there).
 */
function fakeChrome(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const listeners: ((msg: unknown, sender: unknown, respond: (r: unknown) => void) => unknown)[] = [];
  const runtime = {
    id: 'ext-1' as string | undefined,
    sendMessage: vi.fn(async (message: { type?: string; segments?: { id: string; text: string }[] }) => {
      if (message?.type === 'TRANSLATE_BATCH') {
        return { ok: true, results: (message.segments ?? []).map((s) => ({ id: s.id, ok: true as const, text: `译文:${s.text}` })) };
      }
      return undefined; // STATE_CHANGED and others: nobody is listening, same as the real popup closed.
    }),
    onMessage: { addListener: (fn: (typeof listeners)[number]) => listeners.push(fn) },
  };
  const local = {
    get: vi.fn(async (key: string | string[] | null) => {
      if (key === null) return { ...store };
      const keys = Array.isArray(key) ? key : [key];
      return Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]));
    }),
    set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(store, values)),
  };
  const api = { runtime, storage: { local, onChanged: { addListener: () => {} } } };
  return { api, runtime, listeners, store };
}

async function inject() {
  vi.resetModules();
  await import('../src/content/index');
}

describe('counting a page for the store-rating prompt', () => {
  beforeEach(() => {
    delete window.__yilin;
    document.documentElement.removeAttribute('lang');
    document.body.innerHTML = '<p>Hello world</p>';
  });

  afterEach(() => {
    window.__yilin?.dispose();
    delete window.__yilin;
  });

  it('counts the page once it finishes translating with something to show', async () => {
    const chromeApi = fakeChrome({ autoTranslateSites: ['localhost'] });
    vi.stubGlobal('chrome', chromeApi.api);
    await inject();

    await vi.waitFor(() => expect(chromeApi.store.pagesTranslated).toBe(1));
    // Settling (more state-change ticks as the page's own observers fire) must not count it twice.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chromeApi.store.pagesTranslated).toBe(1);
  });

  it('does not count a page that never had anything to translate', async () => {
    const chromeApi = fakeChrome({ autoTranslateSites: ['localhost'], targetLang: 'zh-CN' });
    document.documentElement.lang = 'zh-CN';
    vi.stubGlobal('chrome', chromeApi.api);
    await inject();

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chromeApi.store.pagesTranslated).toBeUndefined();
  });

  it('adds to a count already on the device rather than starting over from it', async () => {
    const chromeApi = fakeChrome({ autoTranslateSites: ['localhost'], pagesTranslated: 19 });
    vi.stubGlobal('chrome', chromeApi.api);
    await inject();

    await vi.waitFor(() => expect(chromeApi.store.pagesTranslated).toBe(20));
  });
});

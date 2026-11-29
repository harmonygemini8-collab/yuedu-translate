// @vitest-environment jsdom
/**
 * The website → extension "installed?" ping (doc/10 ADR-38): the manifest side, the shared sender
 * check, and the background listener that answers it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE_ORIGINS, SITE_PING, isSitePingResponse, senderAllowed } from '../src/shared/site-ping';
import { firefoxManifest } from '../scripts/manifest.mjs';

const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'public', 'manifest.json'), 'utf8')) as Record<string, any>;
const MATCHES: string[] = manifest.externally_connectable.matches;

describe('manifest: externally_connectable', () => {
  it('lets exactly our website origin connect, nothing wider, and no other extension', () => {
    expect(MATCHES).toEqual(SITE_ORIGINS.map((o) => `${o}/*`));
    expect(MATCHES).toEqual(['https://getyuedu.com/*']);
    // No `ids`: with the key present and ids absent, Chrome lets no other extension connect.
    expect(manifest.externally_connectable.ids).toBeUndefined();
    for (const m of MATCHES) {
      expect(m).toMatch(/^https:\/\//);
      expect(m).not.toContain('*.');
      expect(m).not.toMatch(/^\*:/);
    }
  });

  it('asks for no permission beyond the four the extension runs on', () => {
    expect(manifest.permissions).toEqual(['activeTab', 'scripting', 'storage', 'contextMenus']);
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toEqual(['*://*/*']);
    expect(manifest.content_scripts).toBeUndefined();
  });

  it('is left out of the Firefox manifest, which does not implement it', () => {
    const firefox = firefoxManifest(manifest) as Record<string, any>;
    expect(firefox.externally_connectable).toBeUndefined();
    expect(manifest.externally_connectable).toBeDefined(); // the Chrome one is not touched
  });

  it('only development builds add the local preview origins', () => {
    const build = readFileSync(join(__dirname, '..', 'scripts', 'build.mjs'), 'utf8');
    expect(build).toMatch(/if \(!isPublic && manifest\.externally_connectable\)/);
  });
});

describe('senderAllowed', () => {
  it('accepts a page on the listed origin, by origin or by URL', () => {
    expect(senderAllowed({ origin: 'https://getyuedu.com', url: 'https://getyuedu.com/files.html' }, MATCHES)).toBe(true);
    expect(senderAllowed({ url: 'https://getyuedu.com/files?lang=en' }, MATCHES)).toBe(true);
  });

  it('refuses everything else', () => {
    for (const sender of [
      { origin: 'https://www.getyuedu.com' },
      { origin: 'http://getyuedu.com' },
      { origin: 'https://getyuedu.com.evil.example' },
      { origin: 'https://evil.example', url: 'https://getyuedu.com/' }, // origin wins over a spoofable-looking url
      { url: 'moz-extension://0d9b7e7a/background.html' }, // another add-on (Firefox delivers these)
      { url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/x.html' },
      { origin: 'null' },
      {},
    ]) {
      expect(senderAllowed(sender, MATCHES), JSON.stringify(sender)).toBe(false);
    }
  });

  it('fails closed without a match list (the Firefox manifest has none) or with a wildcard host', () => {
    expect(senderAllowed({ origin: 'https://getyuedu.com' }, undefined)).toBe(false);
    expect(senderAllowed({ origin: 'https://getyuedu.com' }, [])).toBe(false);
    expect(senderAllowed({ origin: 'https://a.getyuedu.com' }, ['https://*.getyuedu.com/*'])).toBe(false);
  });

  it('treats a pattern without a port as any port, like Chrome', () => {
    expect(senderAllowed({ origin: 'http://localhost:4174' }, ['http://localhost/*'])).toBe(true);
    expect(senderAllowed({ origin: 'http://localhost:4174' }, ['http://localhost:8080/*'])).toBe(false);
  });
});

describe('background: runtime.onMessageExternal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const event = () => ({ addListener: vi.fn() });

  async function loadBackground(manifestJson: Record<string, unknown>) {
    let external: ((m: unknown, s: unknown, r: (x: unknown) => void) => unknown) | undefined;
    const onMessage = { addListener: vi.fn() };
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'x',
        onMessage,
        onMessageExternal: { addListener: (fn: typeof external) => { external = fn; } },
        onInstalled: event(),
        onStartup: event(),
        getURL: (p: string) => p,
        getManifest: () => manifestJson,
        openOptionsPage: vi.fn(),
      },
      storage: { onChanged: event(), local: { get: vi.fn(async () => ({})), set: vi.fn() } },
      permissions: { onAdded: event(), onRemoved: event(), contains: vi.fn(async () => false), remove: vi.fn(async () => true) },
      tabs: { create: vi.fn() },
      scripting: { getRegisteredContentScripts: vi.fn(async () => []), registerContentScripts: vi.fn(async () => {}), unregisterContentScripts: vi.fn(async () => {}), updateContentScripts: vi.fn(async () => {}) },
    });
    await import('../src/background/index');
    expect(external).toBeTypeOf('function');
    const send = (message: unknown, sender: unknown) => {
      const sendResponse = vi.fn();
      const keepOpen = external!(message, sender, sendResponse);
      return { sendResponse, keepOpen };
    };
    return { send, onMessage };
  }

  const site = { origin: 'https://getyuedu.com', url: 'https://getyuedu.com/files.html', tab: { id: 3 } };

  it('answers the ping from our website with the version and nothing else', async () => {
    const { send } = await loadBackground({ ...manifest, version: '0.4.21' });
    const { sendResponse } = send({ type: SITE_PING }, site);
    expect(sendResponse).toHaveBeenCalledTimes(1);
    const answer = sendResponse.mock.calls[0]![0];
    expect(answer).toEqual({ ok: true, version: '0.4.21' });
    expect(isSitePingResponse(answer)).toBe(true);
  });

  it('ignores any other message, and the ping from any other page or add-on', async () => {
    const { send } = await loadBackground({ ...manifest, version: '0.4.21' });
    expect(send({ type: 'TRANSLATE_BATCH', targetLang: 'zh-CN', segments: [] }, site).sendResponse).not.toHaveBeenCalled();
    expect(send({ type: 'LOOKUP', text: 'x' }, site).sendResponse).not.toHaveBeenCalled();
    expect(send(null, site).sendResponse).not.toHaveBeenCalled();
    expect(send({ type: SITE_PING }, { origin: 'https://evil.example', url: 'https://evil.example/' }).sendResponse).not.toHaveBeenCalled();
    expect(send({ type: SITE_PING }, { id: 'other-addon@example', url: 'moz-extension://1234/bg.html' }).sendResponse).not.toHaveBeenCalled();
  });

  it('answers nobody when the manifest has no externally_connectable (the Firefox build)', async () => {
    const { send } = await loadBackground({ ...(firefoxManifest(manifest) as Record<string, unknown>), version: '0.4.21' });
    expect(send({ type: SITE_PING }, site).sendResponse).not.toHaveBeenCalled();
  });

  it('keeps the external ping off the internal message channel', async () => {
    const { onMessage } = await loadBackground(manifest);
    // Every internal listener still checks sender.id itself; none was added for the ping.
    for (const [listener] of onMessage.addListener.mock.calls as [(m: unknown, s: unknown, r: (x: unknown) => void) => unknown][]) {
      const sendResponse = vi.fn();
      listener({ type: SITE_PING }, { id: 'x', tab: { id: 1 } }, sendResponse);
      expect(sendResponse).not.toHaveBeenCalled();
    }
  });
});

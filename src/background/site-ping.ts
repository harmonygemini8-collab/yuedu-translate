import { isSitePing, senderAllowed, type SitePingResponse } from '../shared/site-ping';

/**
 * `runtime.onMessageExternal` listener for the website's "is the extension installed?" ping
 * (doc/10 ADR-38). It answers with the version and nothing else: no settings, no sign-in state,
 * no access to anything the extension holds. Every other external message is ignored.
 */
export function handleSitePing(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: SitePingResponse) => void): void {
  if (!isSitePing(message)) return;
  const manifest = chrome.runtime.getManifest() as chrome.runtime.Manifest & { externally_connectable?: { matches?: string[] } };
  if (!senderAllowed(sender, manifest.externally_connectable?.matches)) return;
  sendResponse({ ok: true, version: manifest.version });
}

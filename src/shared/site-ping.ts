/**
 * The one message our website may send the extension (doc/10 ADR-38, doc/24 §7.4.44): "are you
 * installed?". The files.html PDF translation page asks it before letting a visitor start a new
 * translation; the answer says nothing but "yes" and the extension's version number.
 *
 * Which pages can ask is decided by the manifest's `externally_connectable.matches` (Chrome enforces
 * it before a message ever reaches us); `senderAllowed` repeats the same check on the receiving end,
 * so a browser that delivers external messages without that key -- Firefox, which does not support
 * it and lets any other add-on message us -- gets no answer at all.
 */

export const SITE_PING = 'YUEDU_PING';

/** The website origins written into `public/manifest.json`'s `externally_connectable.matches` (as `<origin>/*`). */
export const SITE_ORIGINS = ['https://getyuedu.com'] as const;

export interface SitePingRequest {
  type: typeof SITE_PING;
}

export interface SitePingResponse {
  ok: true;
  version: string;
}

export function isSitePing(message: unknown): message is SitePingRequest {
  return (message as { type?: unknown } | null)?.type === SITE_PING;
}

export function isSitePingResponse(response: unknown): response is SitePingResponse {
  const r = response as Partial<SitePingResponse> | null | undefined;
  return !!r && r.ok === true && typeof r.version === 'string';
}

/**
 * Whether a sender's page is one the manifest's `externally_connectable.matches` lists. Only the
 * plain `scheme://host[:port]/...` form is understood -- the only form we write -- and anything with
 * a wildcard host is refused rather than interpreted, so the check fails closed. A pattern without
 * a port matches every port, as Chrome's own match patterns do.
 */
export function senderAllowed(sender: { origin?: string; url?: string }, matches: readonly string[] | undefined): boolean {
  if (!matches?.length) return false;
  let origin: URL;
  try {
    origin = new URL(sender.origin && sender.origin !== 'null' ? sender.origin : (sender.url ?? ''));
  } catch {
    return false;
  }
  return matches.some((pattern) => {
    const m = /^(https?):\/\/([^/:*]+)(?::(\d+))?\//.exec(pattern);
    if (!m) return false;
    const [, scheme, host, port] = m;
    if (origin.protocol !== `${scheme}:` || origin.hostname !== host) return false;
    return port === undefined || origin.port === port;
  });
}

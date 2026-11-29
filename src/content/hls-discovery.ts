/**
 * Finds the live playlist the page is already playing, without a per-site rule (doc/29 §4.8).
 *
 * Resource Timing records the document's own fetches, so the player's request for its playlist is
 * visible to a content script with its URL intact -- verified for both `fetch` and
 * `XMLHttpRequest`. That is enough to follow the same stream the viewer is watching, on any site
 * serving HLS, instead of hardcoding where each one keeps its manifest.
 *
 * Two cases it cannot see, which is why the caller needs a fallback: a player that fetches from a
 * Worker (which keeps its own Resource Timing timeline, invisible to the document), and entries
 * dropped once the buffer fills -- so this subscribes with `buffered: true` rather than reading
 * the list once, and takes what is already recorded along with whatever arrives next.
 */

/** True for a URL naming an HLS playlist, ignoring any query string. */
export function isPlaylistUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

/**
 * Reports playlist URLs the page fetches, starting with any it fetched before this was called.
 * Returns a function that stops watching.
 *
 * The player asks for the master playlist before the variant it picks, so the first URL reported
 * is normally the master -- the one that lets us choose the cheapest rendition rather than
 * inheriting whichever one the player chose for the picture. A variant arriving first is still
 * usable; `HlsAudioFeed` accepts either.
 */
export function watchForPlaylist(onFound: (url: string) => void): () => void {
  if (typeof PerformanceObserver === 'undefined') return () => {};
  const seen = new Set<string>();
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (!isPlaylistUrl(entry.name) || seen.has(entry.name)) continue;
      seen.add(entry.name);
      onFound(entry.name);
    }
  });
  try {
    observer.observe({ type: 'resource', buffered: true });
  } catch {
    return () => {};
  }
  return () => observer.disconnect();
}

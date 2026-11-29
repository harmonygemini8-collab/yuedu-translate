/**
 * Follows a live HLS playlist and hands each new segment's audio over as PCM (doc/29 §4.8 step 2).
 *
 * Only the lowest-bandwidth variant is fetched: the video in it is thrown away, so the cheapest
 * rendition that still carries the audio track is the right one. On a real Bloomberg segment the
 * audio is about 6% of the bytes, which is the price of a master playlist with no audio-only
 * rendition.
 */

import { segmentToPcm16k } from './hls-audio';

export interface MediaSegment {
  url: string;
  durationMs: number;
  /** Wall-clock time the segment's first sample was spoken, from `EXT-X-PROGRAM-DATE-TIME`. */
  startsAt: number;
  /** Position in the stream, so a segment seen in two polls is only taken once. */
  sequence: number;
}

export interface Variant {
  url: string;
  bandwidth: number;
}

const attribute = (line: string, name: string): string | undefined =>
  new RegExp(`[,:]${name}=([^,]+)`).exec(line)?.[1]?.replace(/"/g, '');

/** Variants of a master playlist, cheapest first. */
export function parseMasterPlaylist(text: string, baseUrl: string): Variant[] {
  const variants: Variant[] = [];
  const lines = text.split('\n').map((line) => line.trim());
  lines.forEach((line, index) => {
    if (!line.startsWith('#EXT-X-STREAM-INF')) return;
    const url = lines.slice(index + 1).find((next) => next && !next.startsWith('#'));
    if (!url) return;
    variants.push({ url: new URL(url, baseUrl).toString(), bandwidth: Number(attribute(line, 'BANDWIDTH') ?? 0) });
  });
  return variants.sort((a, b) => a.bandwidth - b.bandwidth);
}

export interface MediaPlaylist {
  targetDurationMs: number;
  segments: MediaSegment[];
  /** `#EXT-X-ENDLIST`: the stream is complete, so this is video on demand and not a broadcast. */
  endList: boolean;
}

/**
 * Segments of a media playlist, each with the wall-clock time it starts at. A playlist need only
 * carry one `EXT-X-PROGRAM-DATE-TIME` for the rest to follow from the durations, so segments
 * without one are dated from the segment before.
 */
export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist {
  const segments: MediaSegment[] = [];
  let targetDurationMs = 0;
  let endList = false;
  let sequence = 0;
  let pendingDurationMs = 0;
  let pendingStartsAt: number | undefined;
  let nextStartsAt: number | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDurationMs = Number(line.slice(22)) * 1000;
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number(line.slice(22));
    } else if (line.startsWith('#EXTINF:')) {
      pendingDurationMs = Number.parseFloat(line.slice(8)) * 1000;
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pendingStartsAt = Date.parse(line.slice(25));
    } else if (!line.startsWith('#')) {
      const startsAt = pendingStartsAt ?? nextStartsAt;
      if (startsAt !== undefined && Number.isFinite(startsAt)) {
        segments.push({ url: new URL(line, baseUrl).toString(), durationMs: pendingDurationMs, startsAt, sequence });
        nextStartsAt = startsAt + pendingDurationMs;
      }
      sequence++;
      pendingStartsAt = undefined;
      pendingDurationMs = 0;
    }
  }
  return { targetDurationMs, segments, endList };
}

/**
 * Whether a playlist URL names a live broadcast, which is what decides if live subtitles are on
 * offer at all.
 *
 * This asks the playlist rather than the player. The first attempt read `video.duration` and
 * treated a finite value as video on demand, on the assumption that a live stream reports
 * `Infinity`; Bloomberg's player reports its DVR window instead (184.68s observed on 2026-11-27),
 * so the entry never appeared on exactly the stream it was built for. A media playlist without
 * `#EXT-X-ENDLIST` is still being written to, which is the definition of live and is not a matter
 * of which player the site happens to use.
 */
export async function isLivePlaylist(playlistUrl: string, get: typeof fetch = fetch): Promise<boolean> {
  try {
    const text = await get(playlistUrl).then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))));
    // A master playlist carries no segments and never an ENDLIST, so answering from it would call
    // every stream live; follow it to a variant first.
    const variant = parseMasterPlaylist(text, playlistUrl)[0];
    const media = variant
      ? parseMediaPlaylist(await get(variant.url).then((response) => response.text()), variant.url)
      : parseMediaPlaylist(text, playlistUrl);
    // Segments are required too: a playlist this cannot date carries no clock to sync against.
    return !media.endList && media.segments.length > 0;
  } catch {
    return false;
  }
}

export interface HlsAudioFeedOptions {
  /** Each segment's audio, in stream order. */
  onAudio: (pcm: Int16Array, segment: MediaSegment) => void;
  /** A segment that could not be fetched or decoded; the feed skips it and carries on. */
  onError?: (error: Error, segment?: MediaSegment) => void;
  /**
   * Reads the end of the player's buffered range, in seconds. The feed calls this immediately
   * before each playlist fetch and reports the pair to `onPoll`, because that order is what makes
   * the offset in `PlaybackClock` correct -- sampling after the fetch lets the player be ahead of
   * the playlist in hand, which biases the estimate the one way it cannot recover from. Keeping
   * the two calls together here is the only way a caller cannot get that order wrong.
   */
  bufferedEnd?: () => number | undefined;
  /** The playlist's live edge against the buffered end sampled just before it was fetched. */
  onPoll?: (liveEdgeAt: number, bufferedEndSeconds: number) => void;
  fetch?: typeof fetch;
  decode?: (segment: Uint8Array) => Promise<Int16Array>;
}

/**
 * Polls the live playlist and feeds every new segment through the decoder.
 *
 * Starts at the newest segment, not the whole window. Taking the window was meant to give the
 * viewer captions for the tens of seconds they are about to watch, but it can only be recognized
 * in time by sending it faster than realtime, and a streaming recognizer fed ~48s at once
 * recognized a few seconds of it and went quiet (doc/29 §4.15). Starting at the edge costs one
 * wait for the picture to reach that point; after that recognition runs at 1x, well ahead of it.
 */
export class HlsAudioFeed {
  private readonly get: typeof fetch;
  private readonly decode: (segment: Uint8Array) => Promise<Int16Array>;
  private mediaUrl?: string;
  private lastSequence = -1;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly playlistUrl: string, private readonly options: HlsAudioFeedOptions) {
    this.get = options.fetch ?? ((...args) => fetch(...args));
    this.decode = options.decode ?? segmentToPcm16k;
  }

  /**
   * Resolves the playlist it was given and starts following it.
   *
   * Either kind of playlist is accepted, because discovery reports whichever the page asked for
   * first. A master is preferred when offered one -- it is what lets the cheapest rendition be
   * picked rather than inheriting the one the player chose for the picture -- but a variant URL on
   * its own is followed directly.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const playlist = await this.text(this.playlistUrl);
    const cheapest = parseMasterPlaylist(playlist, this.playlistUrl)[0];
    this.mediaUrl = cheapest?.url ?? this.playlistUrl;
    await this.poll();
  }

  /** The variant actually being followed, once `start` has resolved it. */
  get followingUrl(): string | undefined {
    return this.mediaUrl;
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async text(url: string): Promise<string> {
    const response = await this.get(url);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return await response.text();
  }

  private async poll(): Promise<void> {
    if (!this.running || !this.mediaUrl) return;
    let targetDurationMs = 0;
    try {
      // Sampled before the fetch, never after -- see `bufferedEnd` for why the order is load-bearing.
      const bufferedEndSeconds = this.options.bufferedEnd?.();
      const playlist = parseMediaPlaylist(await this.text(this.mediaUrl), this.mediaUrl);
      targetDurationMs = playlist.targetDurationMs;
      const newest = playlist.segments[playlist.segments.length - 1];
      if (newest && bufferedEndSeconds !== undefined) {
        this.options.onPoll?.(newest.startsAt + newest.durationMs, bufferedEndSeconds);
      }
      // First poll: everything before the newest segment is treated as already seen.
      if (this.lastSequence < 0 && newest) this.lastSequence = newest.sequence - 1;
      for (const segment of playlist.segments) {
        if (!this.running) return;
        if (segment.sequence <= this.lastSequence) continue;
        // Advance first: a segment that fails is skipped, never retried. The live window is only
        // about five segments long, so retrying one would just fall out of the window anyway.
        this.lastSequence = segment.sequence;
        try {
          const response = await this.get(segment.url);
          if (!response.ok) throw new Error(`HTTP ${response.status} for ${segment.url}`);
          const pcm = await this.decode(new Uint8Array(await response.arrayBuffer()));
          if (pcm.length > 0) this.options.onAudio(pcm, segment);
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)), segment);
        }
      }
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
    if (!this.running) return;
    // Half the target duration: often enough that a new segment is picked up promptly, far short
    // of the window length, so nothing can age out between polls.
    this.timer = setTimeout(() => void this.poll(), Math.max(1_000, (targetDurationMs || 6_000) / 2));
  }
}

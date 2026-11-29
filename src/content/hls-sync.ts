/**
 * Puts captions and the picture on one clock (doc/29 §4.8 step 3).
 *
 * Every segment of a live playlist carries `EXT-X-PROGRAM-DATE-TIME`, so the audio we recognize is
 * dated in broadcast time rather than guessed at. What is left is to date the frame on screen the
 * same way, and then hold each caption until the playhead reaches the moment it belongs to. That
 * waiting is the whole trick: we read from the front of the player's buffer and the viewer watches
 * from the back of it, tens of seconds later, which is the margin recognition runs in.
 */

/**
 * Maps the player's media timeline onto broadcast time.
 *
 * `currentTime` counts from the start of whatever the player has buffered, so only the offset
 * between the two is unknown -- both run at 1x, so once it is known it does not drift.
 */
export class PlaybackClock {
  private readonly candidates: number[] = [];

  /** @param window how many recent observations the estimate is taken from. */
  constructor(private readonly window = 8) {}

  /**
   * Records what the playlist's newest segment ends at against the end of the player's own buffer.
   *
   * The player appends from the same playlist, so it is either level with the playlist's edge or a
   * segment short of it: each observation is an upper bound on the offset and the smallest is the
   * answer. **Sample `bufferedEndSeconds` before fetching the playlist**, never after. Taken the
   * other way round, the player can append a segment the playlist we are holding does not mention
   * yet, and the observation comes out about one segment too small instead of too large -- the one
   * direction the estimate cannot recover from on its own.
   *
   * The estimate is the smallest of the last `window` observations rather than of all of them, so
   * a sample taken across that race, or one left over from before a seek, ages out instead of
   * pinning the clock wrong for the rest of the session.
   */
  observe(liveEdgeAt: number, bufferedEndSeconds: number): void {
    this.candidates.push(liveEdgeAt - bufferedEndSeconds * 1_000);
    if (this.candidates.length > this.window) this.candidates.shift();
  }

  /** Forget the estimate, for when a seek or a stream change invalidates it. */
  reset(): void {
    this.candidates.length = 0;
  }

  get calibrated(): boolean {
    return this.candidates.length > 0;
  }

  /** Broadcast time of the frame on screen, or undefined until the first observation. */
  at(currentTimeSeconds: number): number | undefined {
    if (this.candidates.length === 0) return undefined;
    return currentTimeSeconds * 1_000 + Math.min(...this.candidates);
  }
}

interface AudioMark {
  /** Offset of this segment within the audio handed to the recognizer. */
  audioMs: number;
  startsAt: number;
  durationMs: number;
}

/**
 * Maps a position the recognizer reports back to broadcast time.
 *
 * The recognizer counts milliseconds of the audio it has been given, which only matches broadcast
 * time while that audio is unbroken. A segment that failed to download leaves a hole, and from
 * there on every later caption would be dated early by its duration -- so each segment's place in
 * the audio stream is recorded as it is handed over, and lookups walk those marks.
 */
export class AudioTimeline {
  private readonly marks: AudioMark[] = [];
  private sentMs = 0;

  /**
   * @param retainMs how far behind the playhead a mark is kept.
   *
   * Recognition lags the audio it was given, so a mark is still needed long after the viewer has
   * watched past it -- most sharply at startup, where the whole window is handed over at once and
   * the playhead already sits in the middle of it. Pruning on the playhead alone dropped exactly
   * the marks the first results referred to, and every caption of the 2026-11-27 run was discarded
   * undatable (`无法定位=2` out of `收到=2`). A mark is a few numbers, so keeping ten minutes of
   * them costs nothing next to getting this wrong.
   */
  constructor(private readonly retainMs = 600_000) {}

  /** Records a segment as it goes to the recognizer. Returns where it starts in the audio stream. */
  push(segment: { startsAt: number; durationMs: number }, audioSamples: number, sampleRate = 16_000): number {
    const audioMs = this.sentMs;
    this.marks.push({ audioMs, startsAt: segment.startsAt, durationMs: segment.durationMs });
    this.sentMs += audioSamples / sampleRate * 1_000;
    return audioMs;
  }

  /** Broadcast time for a recognizer position, or undefined if nothing has been sent yet. */
  at(audioMs: number): number | undefined {
    let found: AudioMark | undefined;
    for (const mark of this.marks) {
      if (mark.audioMs > audioMs) break;
      found = mark;
    }
    return found ? found.startsAt + (audioMs - found.audioMs) : undefined;
  }

  /** Drops marks no result can still refer to, so a long session does not grow without end. */
  prune(playheadAt: number): void {
    const cutoff = playheadAt - this.retainMs;
    while (this.marks.length > 1 && (this.marks[1]?.startsAt ?? Infinity) < cutoff) this.marks.shift();
  }
}

export interface TimedCaption {
  /** Broadcast time of the moment these words were spoken. */
  startsAt: number;
  source: string;
  translation?: string;
}

/**
 * Holds finished captions until the playhead reaches them, then hands back the one that belongs on
 * screen.
 *
 * A caption is dropped once the playhead is `holdMs` past it, so the overlay empties when
 * recognition stops instead of leaving the last line frozen under live video -- the symptom that
 * doc/29 §4.5 chased for two rounds.
 */
export class CaptionTimeline {
  private captions: TimedCaption[] = [];

  constructor(private readonly holdMs = 8_000) {}

  add(caption: TimedCaption): void {
    this.captions.push(caption);
    this.captions.sort((a, b) => a.startsAt - b.startsAt);
  }

  /** The caption for this moment of broadcast time, if one is due and not yet stale. */
  at(broadcastTime: number): TimedCaption | undefined {
    let due: TimedCaption | undefined;
    for (const caption of this.captions) {
      if (caption.startsAt > broadcastTime) break;
      due = caption;
    }
    return due && broadcastTime - due.startsAt <= this.holdMs ? due : undefined;
  }

  /** Forgets captions the playhead has passed, keeping the one still on screen. */
  prune(broadcastTime: number): void {
    this.captions = this.captions.filter((caption) => caption.startsAt > broadcastTime - this.holdMs);
  }

  get size(): number {
    return this.captions.length;
  }
}

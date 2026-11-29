const words = (text: string) => text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
const BOUNDARY = /[.!?。！？,，;；:：]$/;

export interface LiveCaptionOptions {
  /** Newest words still being revised by the recognizer; never committed before `final`. */
  holdback?: number;
  /** Commit once this many stable words are waiting, even without punctuation. */
  maxWords?: number;
  /** Commit whatever is stable after this long without a commit. */
  maxWaitMs?: number;
}

/**
 * Turns Qwen's word-by-word partials into short stable segments (local agreement): a word is
 * stable once two consecutive partials agree on it and it is not among the newest `holdback`
 * words. Stable words are committed at a punctuation boundary, after `maxWords`, or after
 * `maxWaitMs`, so a sentence without punctuation never stalls until the recognizer's `final`.
 */
export interface LiveSegment {
  text: string;
  /** When the segment's last word first appeared in a partial (ms, same clock as `now`). */
  seenAt: number;
}

export class LiveCaptionStabilizer {
  private previous: string[] = [];
  /** When each word of the current sentence first appeared; reset where the recognizer rewrites. */
  private firstSeen: number[] = [];
  private committed = 0;
  private lastCommitAt: number | undefined;
  private readonly holdback: number;
  private readonly maxWords: number;
  private readonly maxWaitMs: number;

  constructor(options: LiveCaptionOptions = {}) {
    this.holdback = options.holdback ?? 2;
    this.maxWords = options.maxWords ?? 7;
    this.maxWaitMs = options.maxWaitMs ?? 1200;
  }

  ingest(text: string, final: boolean, now = Date.now()): LiveSegment[] {
    const current = words(text);
    this.lastCommitAt ??= now;
    let agreed = 0;
    while (agreed < current.length && agreed < this.previous.length && bare(current[agreed]!) === bare(this.previous[agreed]!)) agreed++;
    // The recognizer started a new sentence (or rewrote the committed part): start over.
    if (agreed < this.committed && current.length < this.committed) this.committed = 0;
    this.firstSeen.length = Math.min(this.firstSeen.length, agreed);
    while (this.firstSeen.length < current.length) this.firstSeen.push(now);
    this.previous = current;
    const stable = final ? current.length : Math.min(agreed, current.length - this.holdback);
    const output: LiveSegment[] = [];
    while (this.committed < stable) {
      const pending = current.slice(this.committed, stable);
      let take = 0;
      for (let i = 0; i < pending.length; i++) if (BOUNDARY.test(pending[i]!)) take = i + 1;
      if (take === 0 && (final || pending.length >= this.maxWords || now - this.lastCommitAt >= this.maxWaitMs)) {
        take = Math.min(pending.length, this.maxWords);
      }
      if (take === 0) break;
      output.push({ text: pending.slice(0, take).join(' '), seenAt: this.firstSeen[this.committed + take - 1] ?? now });
      this.committed += take;
      this.lastCommitAt = now;
    }
    if (final) {
      this.previous = [];
      this.firstSeen = [];
      this.committed = 0;
    }
    return output;
  }
}

/**
 * Translates segments without ever building a backlog: while one request is in flight, newer
 * segments are merged into a single pending request and older unsent text is dropped once it is
 * too far behind, so the translation can lag by at most one request.
 */
export class LiveTranslationPump<T = undefined> {
  private inFlight = false;
  private pending: { text: string; meta: T }[] = [];

  constructor(
    private readonly translate: (text: string) => Promise<string | undefined>,
    /** Always called once per request, with the exact source that was translated. `translation` is
     *  undefined when the request failed, so the caller can keep showing the source on its own. */
    private readonly show: (translation: string | undefined, source: string, meta: T) => void,
    private readonly maxPendingWords = 24,
    /**
     * How long one translation may take before the English is shown on its own.
     *
     * Without it a single request that never settles wedges `inFlight` for the rest of the
     * broadcast and no caption is ever drawn again -- observed on 2026-11-27, five segments
     * committed and none queued. For live captions the trade is not close: the source now beats
     * the translation never.
     */
    private readonly timeoutMs = 5_000,
  ) {}

  push(segment: string, meta: T): void {
    this.pending.push({ text: segment, meta });
    while (this.pending.length > 1 && words(this.pending.map((p) => p.text).join(' ')).length > this.maxPendingWords) this.pending.shift();
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.inFlight || this.pending.length === 0) return;
    this.inFlight = true;
    const batch = this.pending;
    this.pending = [];
    const source = batch.map((p) => p.text).join(' ');
    const meta = batch[batch.length - 1]!.meta;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let translation: string | undefined;
    try {
      // Raced, not wrapped: a request that never settles would never reach a `finally` either, so
      // awaiting it alone is what let one hung translation stop every later caption.
      translation = await Promise.race([
        this.translate(source),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.timeoutMs); }),
      ]);
    } catch {
      // Report the failure rather than swallowing it, so the caller can keep the English on screen
      // (doc/29 §6.2 条件 5); the next segment tries again.
      translation = undefined;
    }
    clearTimeout(timer);
    this.show(translation, source, meta);
    this.inFlight = false;
    void this.pump();
  }
}

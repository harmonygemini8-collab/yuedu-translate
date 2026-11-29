/**
 * Live subtitles for a stream with no caption track (doc/29 §4.8).
 *
 * Audio is read from the playlist's live edge, which the player will not reach for tens of
 * seconds, and released to the recognizer at the rate it was spoken, so every caption is finished
 * well before the frame it belongs to arrives and is simply held until the playhead gets there.
 * Nothing here races the picture.
 */

import { LiveCaptionStabilizer, LiveTranslationPump } from './live-caption';
import { HlsAudioFeed, type MediaSegment } from './hls-stream';
import { AudioTimeline, CaptionTimeline, PlaybackClock } from './hls-sync';

/** The recognizer, as this needs it. `endTimeMs` counts the audio sent, on one timeline. */
export interface AsrSession {
  send(pcm: Int16Array): void;
  close(): void;
}

export interface AsrResult {
  text: string;
  final: boolean;
  endTimeMs?: number;
}

export interface LiveSubtitlesDeps {
  /** The player being captioned; read every tick, because a site may swap the element. */
  video: () => HTMLVideoElement | undefined;
  openAsr: (handlers: { onResult: (result: AsrResult) => void; onError: (code: string) => void }) => Promise<AsrSession>;
  translate: (text: string) => Promise<string | undefined>;
  show: (source: string, translation: string | undefined) => void;
  clear: () => void;
  /** A reason to stop and tell the viewer about, such as `PRO_REQUIRED`. */
  onError: (code: string) => void;
  decode?: (segment: Uint8Array) => Promise<Int16Array>;
  fetch?: typeof fetch;
  /**
   * Where the periodic diagnostic line goes. The first real run (2026-11-27) recognized only 63s
   * of audio in 232s of broadcast and showed nothing, and neither end could say why: the server
   * log proved recognition worked, while on this side `onError` discarded every failed segment
   * silently -- deliberately, because one dropped segment is a hole and not a reason to stop, but
   * it left no way to tell one hole from three quarters of the stream missing.
   */
  report?: (line: string) => void;
}

/** How often the playhead is checked against the captions waiting for it. */
const TICK_MS = 250;
const SAMPLE_RATE = 16_000;
/** How often the diagnostic line is printed. Long enough not to bury the page's own console. */
const REPORT_MS = 10_000;
/** How often queued audio is released to the recognizer. */
const PACE_MS = 100;
/** Queued audio beyond which it is released slightly faster than realtime, to make up a late fetch. */
const CATCH_UP_SAMPLES = 15 * SAMPLE_RATE;
/** Queued audio beyond which whole segments are dropped: something upstream stalled. */
const MAX_QUEUED_SAMPLES = 60 * SAMPLE_RATE;

interface QueuedAudio {
  pcm: Int16Array;
  segment: MediaSegment;
  /** Samples of `pcm` already sent. */
  offset: number;
}

export class LiveSubtitles {
  private readonly clock = new PlaybackClock();
  private readonly audio = new AudioTimeline();
  private readonly captions = new CaptionTimeline();
  private readonly stabilizer = new LiveCaptionStabilizer();
  private feed: HlsAudioFeed | undefined;
  private session: AsrSession | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private pump: LiveTranslationPump<number> | undefined;
  private video: HTMLVideoElement | undefined;
  private readonly onSeeked = () => this.clock.reset();
  private running = false;
  private reportTimer: ReturnType<typeof setInterval> | undefined;
  private readonly counts = { ok: 0, failed: 0, audioMs: 0, heard: 0, undated: 0, drawn: 0, late: 0, dropped: 0 };
  /**
   * Audio waiting to go to the recognizer. Segments arrive ~10s at a time; a streaming recognizer
   * is built for a microphone, and handed whole segments (or the ~48s startup window at once) it
   * recognized a few seconds and went quiet (doc/29 §4.15). So audio is released at the rate it
   * was spoken.
   */
  private outgoing: QueuedAudio[] = [];
  private pacer: ReturnType<typeof setInterval> | undefined;
  private lastPaceAt = 0;
  /** The newest segment's end, as the playlist dates it: the real live edge, not the wall clock. */
  private liveEdgeAt: number | undefined;
  private lastFailure: string | undefined;

  constructor(private readonly playlistUrl: string, private readonly deps: LiveSubtitlesDeps) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.pump = new LiveTranslationPump<number>(
      (text) => this.translateReporting(text),
      // The caption is filed under the moment it was spoken, not the moment it was translated.
      (translation, source, spokenAt) => this.enqueue(source, translation, spokenAt),
    );
    this.session = await this.deps.openAsr({
      onResult: (result) => this.ingest(result),
      onError: (code) => { this.stop(); this.deps.onError(code); },
    });
    if (!this.running) { this.session.close(); return; }
    this.feed = new HlsAudioFeed(this.playlistUrl, {
      onAudio: (pcm, segment) => this.push(pcm, segment),
      // A dropped segment is a hole in the audio, not a reason to stop -- but it is counted and
      // its reason kept, so a hole can be told apart from the stream not arriving at all.
      onError: (error) => { this.counts.failed++; this.lastFailure = error.message; },
      // The feed samples this immediately before each playlist fetch; that order is what keeps the
      // offset honest, which is why it is the feed's job and not this class's.
      bufferedEnd: () => {
        const buffered = this.deps.video()?.buffered;
        // Nothing buffered is no observation at all, not "buffered to 0s": the latter would pin
        // the clock to the live edge itself.
        return buffered?.length ? buffered.end(buffered.length - 1) : undefined;
      },
      onPoll: (liveEdgeAt, bufferedEnd) => { this.liveEdgeAt = liveEdgeAt; this.clock.observe(liveEdgeAt, bufferedEnd); },
      decode: this.deps.decode,
      fetch: this.deps.fetch,
    });
    this.watchSeeks();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
    this.reportTimer = setInterval(() => this.report(), REPORT_MS);
    this.lastPaceAt = Date.now();
    this.pacer = setInterval(() => this.pace(), PACE_MS);
    await this.feed.start();
    // Which rendition we ended up on, so it can be checked against the one the viewer is watching:
    // a page offering several channels at once (Bloomberg carries four) could have us captioning
    // a stream that is not on screen, and nothing else would reveal that.
    this.deps.report?.(`[直播字幕] 跟随 ${this.feed.followingUrl ?? this.playlistUrl}`);
  }

  stop(): void {
    if (this.running) this.report();
    this.running = false;
    clearInterval(this.ticker);
    this.ticker = undefined;
    clearInterval(this.reportTimer);
    this.reportTimer = undefined;
    clearInterval(this.pacer);
    this.pacer = undefined;
    this.outgoing = [];
    this.feed?.stop();
    this.feed = undefined;
    this.session?.close();
    this.session = undefined;
    this.video?.removeEventListener('seeked', this.onSeeked);
    this.video = undefined;
    this.deps.clear();
  }

  private push(pcm: Int16Array, segment: MediaSegment): void {
    this.counts.ok++;
    this.outgoing.push({ pcm, segment, offset: 0 });
    // Only segments not yet started are dropped, so what the recognizer received stays one
    // unbroken run per segment and `AudioTimeline` still dates it correctly.
    while (this.queuedSamples() > MAX_QUEUED_SAMPLES && this.outgoing.length > 1 && this.outgoing[0]!.offset === 0) {
      this.outgoing.shift();
      this.counts.dropped++;
    }
  }

  private queuedSamples(): number {
    return this.outgoing.reduce((total, item) => total + item.pcm.length - item.offset, 0);
  }

  /**
   * Releases audio at the rate it was spoken. The budget is the time actually elapsed, not one
   * fixed slice per call, because a background tab runs timers once a second at best.
   */
  private pace(): void {
    const now = Date.now();
    const elapsed = Math.min(1_000, now - this.lastPaceAt);
    this.lastPaceAt = now;
    if (!this.session || this.outgoing.length === 0) return;
    const rate = this.queuedSamples() > CATCH_UP_SAMPLES ? 1.25 : 1;
    let budget = Math.floor(elapsed * SAMPLE_RATE / 1_000 * rate);
    const parts: Int16Array[] = [];
    while (budget > 0 && this.outgoing.length > 0) {
      const head = this.outgoing[0]!;
      // A segment's place in the recognizer's audio is fixed when its first sample goes out.
      if (head.offset === 0) this.audio.push(head.segment, head.pcm.length, SAMPLE_RATE);
      const take = Math.min(budget, head.pcm.length - head.offset);
      parts.push(head.pcm.subarray(head.offset, head.offset + take));
      head.offset += take;
      budget -= take;
      if (head.offset >= head.pcm.length) this.outgoing.shift();
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    if (total === 0) return;
    const chunk = new Int16Array(total);
    let at = 0;
    for (const part of parts) { chunk.set(part, at); at += part.length; }
    this.counts.audioMs += total / SAMPLE_RATE * 1_000;
    this.session.send(chunk);
  }

  /**
   * Files a finished caption and says where it landed relative to the picture.
   *
   * Ahead of the playhead it waits; more than `holdMs` behind it, it is dropped on the next tick
   * as stale and never drawn. Those two outcomes are indistinguishable from the queue size alone,
   * which is how captions could be translated successfully and still never appear.
   */
  private enqueue(source: string, translation: string | undefined, spokenAt: number): void {
    const video = this.deps.video();
    const showing = video ? this.clock.at(video.currentTime) : undefined;
    if (showing !== undefined) {
      const ahead = (spokenAt - showing) / 1_000;
      if (ahead < 0) {
        this.counts.late++;
        this.deps.report?.(`[直播字幕] 入列时已过去 ${(-ahead).toFixed(1)}s「${source.slice(0, 50)}」`);
      }
    }
    this.captions.add({ startsAt: spokenAt, source, translation });
  }

  /** Times each translation, which is where captions stopped between the stabilizer and the queue. */
  private async translateReporting(text: string): Promise<string | undefined> {
    const startedAt = Date.now();
    try {
      const translation = await this.deps.translate(text);
      this.deps.report?.(`[直播字幕] 翻译 ${Date.now() - startedAt}ms ${translation === undefined ? '无结果' : `「${translation.slice(0, 60)}」`}`);
      return translation;
    } catch (error) {
      this.deps.report?.(`[直播字幕] 翻译失败 ${Date.now() - startedAt}ms：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  /** One line answering, in order, each place the chain can break between stream and screen. */
  private report(): void {
    const video = this.deps.video();
    // How far the picture runs behind the broadcast edge: the margin the whole design spends
    // (doc/29 §4.8), and the number §9 step 7 asks to measure at runtime.
    const showing = video ? this.clock.at(video.currentTime) : undefined;
    // Measured against the playlist's own newest segment, not `Date.now()`. The live edge is
    // itself seconds behind the wall clock (encoding and packaging), so the wall clock overstates
    // the margin -- and the margin is exactly what decides whether a backfilled caption is still
    // ahead of the viewer or already behind them.
    const behind = showing === undefined || this.liveEdgeAt === undefined ? undefined : (this.liveEdgeAt - showing) / 1_000;
    this.deps.report?.([
      `[直播字幕] 分片 成功=${this.counts.ok} 失败=${this.counts.failed}`,
      this.lastFailure ? `（最近失败：${this.lastFailure}）` : '',
      ` | 已送音频=${(this.counts.audioMs / 1_000).toFixed(1)}s 排队=${(this.queuedSamples() / SAMPLE_RATE).toFixed(1)}s`,
      this.counts.dropped ? ` 丢弃=${this.counts.dropped}` : '',
      ` | 识别 收到=${this.counts.heard} 无法定位=${this.counts.undated}`,
      ` | 画面落后直播=${behind === undefined ? '未标定' : `${behind.toFixed(1)}s`}`,
      ` 播放头=${video ? video.currentTime.toFixed(1) : '无 video'}`,
      ` | 字幕 待放=${this.captions.size} 已画=${this.counts.drawn} 入列已过期=${this.counts.late}`,
    ].join(''));
  }

  /**
   * Feeds the recognizer's text to the stabilizer on the AUDIO timeline rather than the wall
   * clock. The stabilizer stamps each word with the `now` it is given, so passing the recognizer's
   * own position makes those stamps audio positions, which `AudioTimeline` turns into the moment
   * the words were spoken. Wall-clock stamps would say when recognition happened to finish, which
   * is a different thing entirely and not what the playhead can be matched against.
   */
  private ingest(result: AsrResult): void {
    if (result.endTimeMs === undefined) return;
    this.counts.heard++;
    const parts = this.stabilizer.ingest(result.text, result.final, result.endTimeMs);
    // The recognized text itself, because nothing downstream can tell a recognizer that heard
    // nothing from one fed unusable audio. Finals only: partials now arrive several a second.
    if (result.final) {
      this.deps.report?.(`[直播字幕] 识别 @${(result.endTimeMs / 1_000).toFixed(1)}s「${result.text.slice(0, 100)}」`);
    }
    for (const part of parts) {
      const spokenAt = this.audio.at(part.seenAt);
      if (spokenAt === undefined) { this.counts.undated++; continue; }
      this.pump?.push(part.text, spokenAt);
    }
  }

  private watchSeeks(): void {
    const video = this.deps.video();
    if (!video || video === this.video) return;
    this.video?.removeEventListener('seeked', this.onSeeked);
    // The clock's offset belongs to one player's timeline. Carrying it to another element is how
    // "picture behind live" read -1.9s, which is physically impossible (doc/29 §4.15).
    if (this.video) {
      this.clock.reset();
      this.deps.report?.('[直播字幕] 播放器元素已更换，时钟重新标定');
    }
    this.video = video;
    // A seek moves the playhead without moving the clock the offset was measured against.
    video.addEventListener('seeked', this.onSeeked);
  }

  private tick(): void {
    this.watchSeeks();
    const video = this.deps.video();
    if (!video) return;
    const showing = this.clock.at(video.currentTime);
    if (showing === undefined) return;
    const due = this.captions.at(showing);
    if (due) { this.counts.drawn++; this.deps.show(due.source, due.translation); }
    else this.deps.clear();
    this.captions.prune(showing);
    this.audio.prune(showing);
  }
}

import { IS_PUBLIC } from '../shared/api';
import { MAX_BATCH_CHARS, MAX_BATCH_SEGMENTS, MAX_SEGMENT_CHARS } from '../shared/messages';
import type { Settings } from '../shared/settings';
import type { Translate } from './controller';
import { allVideos, collectShadowRoots } from './extractor';
import { timedFeed, type TimedFeed } from './timed-feed';
import { parseTimedText, type Cue } from './timedtext';

/**
 * Video subtitles (FR-19).
 *
 * Two kinds of player, one pipeline. Some expose real text tracks, so the browser parses the VTT
 * and hands us every cue up front; others paint their captions into the page as ordinary elements
 * and tell us nothing. Both are read through the same small feed below, so the translating,
 * caching and drawing happen once.
 *
 * Nothing is fetched here: a track is switched to `hidden`, which makes the browser load its cues
 * without drawing them, and we draw both languages ourselves. That keeps us clear of the players'
 * own caption styling and of cross-origin subtitle files.
 */

export const SUBTITLE_ATTR_VALUE = 'subtitle';
const STYLE_ID = 'yilin-subtitle-style';
const COLOUR_STYLE_ID = 'yilin-subtitle-colour';

/** A source of subtitle lines, whether the player keeps them as cues or as elements. */
export interface CueFeed {
  /** Every line the source knows about, for translating ahead of time. Empty when it only reveals the current one. */
  all(): string[];
  /** The lines showing right now. */
  active(): string[];
  /** Calls back whenever the showing lines change; returns a function that stops listening. */
  onChange(listener: () => void): () => void;
  /** Stops using the source and puts the player back the way it was. */
  release(): void;
  /**
   * True when the source rewrites the current line as it goes — automatic captions grow word by
   * word. Those have to be left to settle before they are worth translating.
   */
  live?: boolean;
  /** The player's own caption element, when there is one: players rebuild it, and the new one has to be hidden too. */
  host?: Element;
}

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Players that draw their own captions. The value is the element holding the current line. */
export const CAPTION_SELECTORS = [
  '.ytp-caption-window-container', // YouTube
  '.caption-window', // YouTube, older markup and embeds
  '.vjs-text-track-display', // video.js: many news sites
  '.jw-captions', // JW Player
  '.shaka-text-container', // Shaka
  '.plyr__captions', // Plyr
  '[class*="captionsContainer" i]',
  '[class*="subtitleContainer" i]',
  '[class*="captionWindow" i]',
  '[class*="textTrackDisplay" i]',
];

/**
 * Reads a real text track. For a video of known length the whole file is loaded up front and
 * every cue is final, so the whole thing is worth translating ahead of time (the `all()`-based
 * path in `draw()`). A live broadcast is different even though it is still a real `<track>`: its
 * element, a hidden `kind="subtitles"` track Bloomberg (and similar live-news players) keep
 * permanently attached and feed cues into in real time from their own live captioning/ASR service,
 * independent of whatever on/off "CC" toggle the player's own UI shows -- `findFeeds` below picks
 * up any track whose kind matches, regardless of that toggle, which is why translated captions can
 * appear on a stream whose visible CC button looks off (real report, 2026-11-23: no speech
 * recognition of our own exists, so this was never anything we generated). Those cues are rewritten
 * and briefly blanked the same way the DOM-captured kind is, which `live: true` already has a
 * "wait for it to hold still" path for (`settle()`) -- a track feed never set the flag, so a live
 * one went through the "translate every line once, from a file assumed already complete" path
 * instead, re-requesting a translation for every micro-revision and blanking the overlay the moment
 * `activeCues` had a brief gap between them. `video.duration` is `Infinity` (or unknown, `NaN`) for
 * exactly this kind of stream per the HTML spec, which is the signal used here rather than guessing
 * from the track's own content.
 */
export function trackFeed(track: TextTrack, video?: HTMLVideoElement): CueFeed {
  const previousMode = track.mode;
  // `hidden` loads the cues without the browser drawing them; `disabled` would leave cues empty.
  track.mode = 'hidden';
  const cueTexts = (list: TextTrackCueList | ArrayLike<TextTrackCue> | null) => {
    const out: string[] = [];
    for (let i = 0; i < (list?.length ?? 0); i++) {
      const cue = list![i] as TextTrackCue & { text?: string };
      const text = clean(cue?.text ?? '');
      if (text) out.push(text);
    }
    return out;
  };
  return {
    all: () => cueTexts(track.cues),
    active: () => cueTexts(track.activeCues),
    onChange(listener) {
      track.addEventListener('cuechange', listener);
      return () => track.removeEventListener('cuechange', listener);
    },
    release() {
      track.mode = previousMode;
    },
    live: video ? !Number.isFinite(video.duration) : false,
  };
}

/**
 * Reads captions a player draws itself. Only the current line is ever available, so each line is
 * translated as it appears — which is why the cache matters more here than for tracks.
 */
export const CAPTIONS_OFF_ATTR = 'data-yilin-captions-off';
/** On the root element, never on the one the rule `[CAPTIONS_OFF_ATTR] { visibility: hidden }` applies to: that hides the whole page. */
const PAGE_HIDES_CAPTIONS_ATTR = 'data-yilin-hide-captions';

export function domFeed(host: Element): CueFeed {
  const view = host.ownerDocument.defaultView;
  let observer: MutationObserver | undefined;
  // We draw the original ourselves, right above the translation and movable with it. Leaving the
  // player's own caption visible would show the same sentence twice, in two places.
  ensureHiddenInShadow(host);
  host.setAttribute(CAPTIONS_OFF_ATTR, '');
  const read = () => {
    // Players put each caption line in its own element; plain textContent glues the last word of
    // one line to the first of the next ("differentcapabilities").
    const parts: string[] = [];
    const walker = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) parts.push(walker.currentNode.textContent ?? '');
    const text = clean(parts.join(' '));
    return text ? [text] : [];
  };
  return {
    host,
    live: true,
    all: () => [],
    active: read,
    onChange(listener) {
      observer = new (view?.MutationObserver ?? MutationObserver)(() => listener());
      observer.observe(host, { childList: true, subtree: true, characterData: true });
      return () => observer?.disconnect();
    },
    release() {
      observer?.disconnect();
      host.removeAttribute(CAPTIONS_OFF_ATTR);
    },
  };
}

interface Attachment {
  feed: CueFeed;
  stop: () => void;
  overlay: HTMLElement;
  /** The player's whole caption file with its times, once it has been seen; it takes over from `feed`. */
  timed?: TimedFeed;
  stopTimed?: () => void;
  /** What the player was playing when that file arrived, so cues are dropped once it moves on. */
  timedSrc?: string;
  /** That file's whole text, and whether a line the player itself drew has been found in it. */
  timedText?: string;
  timedMatched?: boolean;
  /** Live captions only: the last text that stopped changing, and the pair (original, translation) on screen for it. */
  settleTimer?: ReturnType<typeof setTimeout>;
  settled?: string;
  /** When the current wait for quiet began, so a caption that never goes quiet is still translated. */
  waitingSince?: number;
  shownSource?: string;
  shown?: string;
  /** The caption text last seen, to tell a line growing word by word from a whole new cue (see settle()). */
  lastSeen?: string;
  /**
   * Live captions only: how many translations are on the wire, and the newest sentence waiting for
   * a slot. At most MAX_LIVE_INFLIGHT at a time (see translateLatest()).
   */
  inFlight?: number;
  queued?: string;
}

export interface SubtitleOptions {
  translate: Translate;
  settings: Settings;
  /** Overridden in tests; the default reads the page's own players. */
  feeds?: (doc: Document, skip?: ReadonlyMap<HTMLVideoElement, unknown>) => { video: HTMLVideoElement; feed: CueFeed }[];
  /** How long a live caption must hold still before it is worth translating. */
  settleMs?: number;
  /** Where the viewer dragged the subtitles last time, as an offset from the default spot. */
  offset?: { x: number; y: number };
  onOffsetChange?: (offset: { x: number; y: number }) => void;
  /** Puts the caption hook into the page's own JavaScript world, where the player's downloads are visible. */
  injectHook?: () => void;
  /** How often the playhead is compared with the caption times. */
  pollMs?: number;
  /** Called after subtitle translation starts or stops, for a switch that shows which it is. */
  onActiveChange?: () => void;
}

/** The video a page is showing, from its address (YouTube watch, embed and shorts pages). */
function pageVideoId(doc: Document): string {
  try {
    const url = new URL(doc.location.href);
    return url.searchParams.get('v') ?? url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{6,})/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/**
 * YouTube keeps no event for the CC switch; its button says whether captions are on. An advertisement
 * plays in the same <video>, on its own clock, so the film's captions must not be drawn over it.
 */
function captionsEnabled(doc: Document): boolean {
  if (doc.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting')) return false;
  // The desktop player's button, or the one in the phone site's own bar.
  const button = doc.querySelector('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton');
  return !button || button.getAttribute('aria-pressed') !== 'false';
}

/** How long after the hook goes in to wait for a caption file before asking the player for it again. */
const NUDGE_AFTER_MS = 1000;

/** How long an automatic caption must stop growing before it is worth translating. */
const SETTLE_MS = 300;

/**
 * Continuous speech barely pauses, so waiting for quiet alone would leave the subtitles seconds
 * behind the picture: whatever is showing is translated at least this often.
 */
const MAX_WAIT_MS = 800;

/**
 * The seat kept for a live sentence's translation while it is still being fetched: one
 * non-breaking space, so the row is exactly as tall as a line of translation but shows nothing.
 * Without it the original appears alone, then the whole block jumps up and resizes when the
 * translation lands a round trip later, which is far more distracting than a blank line.
 */
const RESERVED_ROW = ' ';

/**
 * How many live-sentence translations one player may have on the wire at once.
 *
 * One was too few, and the reading that proved it is worth keeping: the engine round trip here is
 * 0.6-1.5s, while a new sentence settles every MAX_WAIT_MS at the latest. With a single slot, a
 * sentence had to wait for the previous answer BEFORE its own request could even start, so its
 * translation could land two round trips after it was spoken -- worse than the unbounded version
 * it replaced, which is exactly what was reported. Unbounded is wrong too (the browser opens only
 * a handful of connections per host, so stale requests nobody needs crowd out the newest one).
 * A small limit keeps both: the newest sentence starts immediately, and the queue cannot grow.
 */
const MAX_LIVE_INFLIGHT = 3;

/** A page with more video cards than this is keeping older caption files for nothing. */
const MAX_CAPTION_FILES = 16;

/** Smaller than this is a thumbnail preview or a hover autoplay, not something anyone is reading. */
const MIN_VIDEO_WIDTH = 240;
/** How long a burst of unrelated document mutations is allowed to settle before the next rescan. */
const LOOK_DEBOUNCE_MS = 150;

export class SubtitleTranslator {
  private settings: Settings;
  private attached = new Map<HTMLVideoElement, Attachment>();
  /** Videos whose player has shown caption text, which an empty caption element never does. */
  private showedCaptions = new WeakSet<HTMLVideoElement>();
  private translations = new Map<string, string>();
  private pending = new Set<string>();
  /** Lines we have already asked about, including ones that came back as failures. */
  private attempted = new Set<string>();
  private active = false;
  private scan: MutationObserver | undefined;
  /** Shadow roots `scan` already watches, so a re-scan does not re-register the same one every tick. */
  private watchedRoots = new WeakSet<ShadowRoot>();
  private lookScheduled: ReturnType<typeof setTimeout> | undefined;
  /** Shadow roots that have already gotten their own copy of the subtitle stylesheet (see place()). */
  private styledRoots = new Set<ShadowRoot>();
  /** The fullscreen element the overlay's top-layer entry was opened against (see openTopLayer()). */
  private topLayerFor: Element | null = null;
  /** Undoes the window-level drag listeners of every overlay (see makeDraggable()). */
  private dragListeners: Array<() => void> = [];
  /** When the first live sentence was sent, so the development log can show lag against clip time. */
  private firstRequestAt: number | undefined;
  /** The caption file the player last downloaded, parsed; undefined until one is seen. */
  private captions: { videoId: string; cues: Cue[] } | undefined;
  /** Every caption file the page has downloaded, newest last: one per video card (see onCaptionMessage()). */
  private captionFiles: { videoId: string; cues: Cue[] }[] = [];
  /** Which of them is in use, or -1 before the first one arrives. */
  private captionIndex = -1;
  private nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  private offset: { x: number; y: number };
  private drag: { pointerId: number; startX: number; startY: number; fromX: number; fromY: number } | undefined;
  private externalVideo: HTMLVideoElement | undefined;
  private externalOverlay: HTMLElement | undefined;

  constructor(private doc: Document, private options: SubtitleOptions) {
    this.settings = options.settings;
    // The offset is a fraction of the picture (see place()). Anything saved before that change was
    // a pixel count, so it falls outside the fraction range and the captions start where they
    // should instead of somewhere off the picture.
    const saved = options.offset ?? { x: 0, y: 0 };
    const fraction = (value: number) => (Number.isFinite(value) && Math.abs(value) <= 0.45 ? value : 0);
    this.offset = { x: fraction(saved.x), y: fraction(saved.y) };
  }

  /** Moves the subtitles back under the picture after a drag put them somewhere unhelpful. */
  resetPosition(): void {
    this.offset = { x: 0, y: 0 };
    this.options.onOffsetChange?.(this.offset);
    for (const video of this.attached.keys()) this.draw(video);
  }

  updateSettings(settings: Settings): void {
    const languageChanged = settings.targetLang !== this.settings.targetLang;
    this.settings = settings;
    if (languageChanged) {
      // Lines already translated are in the old language; they have to go, and the ones that
      // failed deserve another chance in the new language.
      this.translations.clear();
      this.attempted.clear();
      for (const video of this.attached.keys()) void this.prefetch(video);
    }
    this.applyColours();
    for (const video of this.attached.keys()) this.draw(video);
  }

  private follow = () => {
    for (const video of this.attached.keys()) {
      const attachment = this.attached.get(video);
      // `isConnected`, not `parentElement`: in fullscreen the overlay's parent is a ShadowRoot (see
      // place()), whose `parentElement` is null, and this quietly stopped following it around --
      // no reposition on scroll, resize, timeupdate, or on the way back out of fullscreen.
      if (attachment?.overlay.isConnected) this.place(video, attachment.overlay);
    }
    if (this.externalVideo && this.externalOverlay?.isConnected) this.place(this.externalVideo, this.externalOverlay);
  };

  /**
   * Entering fullscreen fires the event before the picture has been resized, so measuring then
   * reads the window's old geometry and the captions keep the size they had. Measuring again on
   * the next frames costs nothing and is what makes the change take effect on the first sentence.
   */
  private followSoon = () => {
    this.follow();
    const view = this.doc.defaultView;
    view?.requestAnimationFrame?.(() => {
      this.follow();
      view.requestAnimationFrame?.(this.follow);
    });
  };

  /**
   * Whether this video has subtitles we can read: a text track, or a known player's caption element
   * that has shown text. An empty caption element proves nothing — a player keeps one whether or not
   * the video has any captions (a news site's video had the element, no captions at all, and a badge
   * that could translate nothing).
   */
  hasSource(video: HTMLVideoElement): boolean {
    const tracks = video.textTracks;
    for (let i = 0; i < (tracks?.length ?? 0); i++) {
      const kind = tracks[i]?.kind;
      if (kind === 'subtitles' || kind === 'captions') return true;
    }
    if (this.showedCaptions.has(video)) return true;
    const host = CAPTION_SELECTORS.map((selector) => captionHost(video, selector)).find(Boolean);
    if (host && (host.textContent ?? '').trim() !== '') this.showedCaptions.add(video);
    return this.showedCaptions.has(video);
  }

  /** Whether subtitle translation is running. */
  get running(): boolean {
    return this.active;
  }

  /** Draws a caption supplied by the no-CC audio recognizer over the main video. */
  showExternalCaption(source: string, translation?: string, note?: string): void {
    const trimCaption = (text: string) => {
      const clean = text.replace(/\s+/g, ' ').trim();
      return clean.length > 320 ? `…${clean.slice(-319)}` : clean;
    };
    const sourceCaption = trimCaption(source);
    const translationCaption = translation ? trimCaption(translation) : undefined;
    const video = this.mainVideo() ?? this.doc.querySelector<HTMLVideoElement>('video');
    if (!video || !sourceCaption) return;
    this.ensureStyle();
    if (!this.externalOverlay) {
      this.doc.querySelectorAll<HTMLElement>('.yilin-live-asr').forEach((old) => old.remove());
      this.externalOverlay = this.doc.createElement('div');
      this.externalOverlay.setAttribute('data-yilin', SUBTITLE_ATTR_VALUE);
      this.externalOverlay.className = 'yilin-subtitle yilin-live-asr';
      this.makeDraggable(video, this.externalOverlay);
      this.doc.documentElement.append(this.externalOverlay);
    }
    this.externalVideo = video;
    this.externalOverlay.replaceChildren();
    if (this.settings.displayMode !== 'translation') this.externalOverlay.append(this.row(sourceCaption, 'source'));
    if (translationCaption) this.externalOverlay.append(this.row(translationCaption, 'translation'));
    if (note) this.externalOverlay.append(this.row(note, 'note'));
    this.place(video, this.externalOverlay);
  }

  clearExternalCaption(): void {
    this.externalOverlay?.remove();
    this.externalOverlay = undefined;
    this.externalVideo = undefined;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.ensureStyle();
    // Players are mounted late and swapped between clips, so one look at start is not enough. Created
    // before the first look() so that call's own watchShadowRoots() has somewhere to register the
    // shadow roots already on the page, not just the ones a later mutation happens to reveal.
    this.scan = new MutationObserver(() => this.scheduleLook());
    this.scan.observe(this.doc.documentElement, { childList: true, subtree: true });
    this.look();
    // The overlay is placed against the video's box, so anything that moves the box moves it too.
    const view = this.doc.defaultView;
    view?.addEventListener('scroll', this.follow, { passive: true, capture: true });
    view?.addEventListener('resize', this.follow, { passive: true });
    this.doc.addEventListener('fullscreenchange', this.followSoon);
    // Safari and players still on the prefixed API fire only this one; without it the overlay keeps
    // the size and position it had in the window after the picture has gone full-screen.
    this.doc.addEventListener('webkitfullscreenchange', this.followSoon);
    // The player's own caption file has every line with its time, which beats reading each line
    // off the screen after it appeared. It is only downloaded when the viewer turns captions on,
    // so if they already were, switching them off and on makes the player fetch it again.
    view?.addEventListener('message', this.onCaptionMessage);
    if (this.options.injectHook) {
      this.options.injectHook();
      this.nudgeTimer = setTimeout(() => this.nudge(), NUDGE_AFTER_MS);
    }
    this.options.onActiveChange?.();
  }

  private nudge(): void {
    if (!this.active || this.captions) return;
    const button = this.doc.querySelector<HTMLElement>('.ytp-subtitles-button, .ytmClosedCaptioningButtonButton');
    if (button?.getAttribute('aria-pressed') !== 'true') return;
    button.click();
    setTimeout(() => button.click(), 80);
  }

  /** The hook's report of a caption file the player just downloaded. */
  private onCaptionMessage = (event: MessageEvent): void => {
    const data = event.data as { source?: unknown; kind?: unknown; videoId?: unknown; body?: unknown } | null;
    if (event.source !== this.doc.defaultView || data?.source !== 'yilin-captions' || typeof data.body !== 'string') return;
    const here = pageVideoId(this.doc);
    const videoId = typeof data.videoId === 'string' && data.videoId ? data.videoId : here;
    // A late answer for the video the viewer has already left.
    if (here && videoId && here !== videoId) return;
    const cues = parseTimedText(data.body, typeof data.kind === 'string' ? data.kind : '');
    if (!IS_PUBLIC) console.info('[yuedu:captions] file', { videoId, cues: cues.length, kept: this.captionFiles.length, first: cues[0]?.text?.slice(0, 40) });
    if (cues.length === 0) return;
    // Every file is kept, not just the last one. A news page downloads one per video card (MSN's
    // front page fetched eleven at once), and a single slot meant the clip being watched was
    // overwritten by a card further down the page, after which there was nothing to match against
    // and the captions fell back to mirroring the player -- the slow path this is here to avoid.
    if (this.captionFiles.some((file) => file.cues.length === cues.length && file.cues[0]?.text === cues[0]?.text)) return;
    this.captionFiles.push({ videoId, cues });
    if (this.captionFiles.length > MAX_CAPTION_FILES) this.captionFiles.shift();
    if (this.captionIndex < 0) this.useCaptionFile(0);
  };

  /** Puts one of the downloaded files to work; which one is settled by matching (see feedOf()). */
  private useCaptionFile(index: number): void {
    const file = this.captionFiles[index];
    if (!file) return;
    this.captionIndex = index;
    this.captions = file;
    this.followCaptions();
  }

  /** The page's main player: the largest one, since thumbnails and previews are never the ones read. */
  private mainVideo(): HTMLVideoElement | undefined {
    let best: HTMLVideoElement | undefined;
    let bestWidth = -1;
    for (const video of this.attached.keys()) {
      const width = video.getBoundingClientRect?.().width ?? 0;
      if (width > bestWidth) [best, bestWidth] = [video, width];
    }
    return best;
  }

  private followCaptions(): void {
    const video = this.mainVideo();
    const attachment = video && this.attached.get(video);
    if (!video || !attachment || !this.captions) return;
    attachment.stopTimed?.();
    const timed = timedFeed(video, this.captions.cues, {
      videoId: this.captions.videoId,
      enabled: () => captionsEnabled(this.doc),
      pollMs: this.options.pollMs,
    });
    attachment.timed = timed;
    attachment.timedSrc = video.currentSrc;
    attachment.timedText = clean(timed.all().join(' ')).toLowerCase();
    attachment.timedMatched = undefined;
    attachment.stopTimed = timed.onChange(() => this.draw(video));
    void this.prefetch(video);
    this.draw(video);
  }

  /**
   * The caption file, but only while we can show it belongs to what this player is playing;
   * otherwise whatever the player itself draws, which is always about the right video even though
   * its timing is the player's (doc/12 §23).
   */
  private feedOf(video: HTMLVideoElement, attachment: Attachment): CueFeed {
    const { timed } = attachment;
    if (!timed) return attachment.feed;
    // A dedicated video page names its video, so the file can be checked against it.
    const here = pageVideoId(this.doc);
    if (here) return timed.videoId && timed.videoId !== here ? attachment.feed : timed;
    // The player moved on to the next clip in its list, so the file is about something else now.
    if (attachment.timedSrc && video.currentSrc && attachment.timedSrc !== video.currentSrc) return attachment.feed;
    // Nothing names the video, and a news homepage runs several players, so the file has to earn
    // this one: it is used once a line the player itself drew is found in it. Binding them by text
    // is what works here -- an id needs the page to provide one, and counting the players on the
    // page only ever guessed, which showed one clip's captions over another's picture. Until a line
    // matches, the player's own captions are shown: their timing is the player's (doc/12 §23), but
    // they are at least about the video on screen.
    if (attachment.timedMatched === undefined) {
      const shown = clean(attachment.feed.active().join(' ')).toLowerCase();
      // Long enough to mean something: a player draws its captions a few words at a time, and a
      // short fragment would match almost any file.
      if (shown.length >= 12) {
        attachment.timedMatched = attachment.timedText?.includes(shown.slice(0, 24)) ?? false;
        if (!IS_PUBLIC) console.info('[yuedu:captions] match', { matched: attachment.timedMatched, index: this.captionIndex, files: this.captionFiles.length, shown: shown.slice(0, 24) });
      }
    }
    // Only a line that contradicts the file rejects it. A player that has drawn nothing — its
    // captions off, or none of its own to draw — proves nothing either way, and there the file is
    // the only source there is: refusing it would mean showing no captions at all.
    if (attachment.timedMatched !== false) return timed;
    // This file belongs to another video card on the page: try the next one that was downloaded.
    // Mirroring the player meanwhile, as before, so something is always on screen.
    if (this.captionIndex + 1 < this.captionFiles.length) this.useCaptionFile(this.captionIndex + 1);
    return attachment.feed;
  }

  stop(): void {
    this.active = false;
    clearTimeout(this.nudgeTimer);
    clearTimeout(this.lookScheduled);
    this.lookScheduled = undefined;
    this.captions = undefined;
    this.doc.defaultView?.removeEventListener('message', this.onCaptionMessage);
    this.scan?.disconnect();
    this.scan = undefined;
    const view = this.doc.defaultView;
    view?.removeEventListener('scroll', this.follow, { capture: true });
    view?.removeEventListener('resize', this.follow);
    this.doc.removeEventListener('fullscreenchange', this.followSoon);
    this.doc.removeEventListener('webkitfullscreenchange', this.followSoon);
    for (const undo of this.dragListeners.splice(0)) undo();
    for (const [video, attachment] of this.attached) {
      clearTimeout(attachment.settleTimer);
      video.removeEventListener('timeupdate', this.follow);
      attachment.stopTimed?.();
      attachment.stop();
      attachment.feed.release();
      attachment.overlay.remove();
      this.attached.delete(video);
    }
    this.doc.documentElement.removeAttribute(PAGE_HIDES_CAPTIONS_ATTR);
    this.clearExternalCaption();
    this.doc.getElementById(STYLE_ID)?.remove();
    this.doc.getElementById(COLOUR_STYLE_ID)?.remove();
    this.options.onActiveChange?.();
  }

  /** What was found on the page and how far it got; development builds report it. */
  inspect(): {
    active: boolean;
    videos: number;
    lines: number;
    players: { width: number; source: 'track' | 'captions' | 'none'; attached: boolean }[];
  } {
    const players = allVideos(this.doc).map((video) => {
      const tracks = video.textTracks;
      let hasTrack = false;
      for (let i = 0; i < (tracks?.length ?? 0); i++) {
        const kind = tracks[i]?.kind;
        if (kind === 'subtitles' || kind === 'captions') hasTrack = true;
      }
      const host = CAPTION_SELECTORS.map((selector) => captionHost(video, selector)).find(Boolean);
      return {
        width: Math.round(video.getBoundingClientRect?.().width ?? 0),
        source: hasTrack ? ('track' as const) : host ? ('captions' as const) : ('none' as const),
        attached: this.attached.has(video),
      };
    });
    return { active: this.active, videos: this.attached.size, lines: this.translations.size, players };
  }

  /**
   * `this.scan` only sees mutations in the tree it was told to observe -- shadow DOM does not
   * forward its own childList changes to an observer sitting outside it, no matter the `subtree`
   * flag. MSN's vertical video feed swaps the whole player (new `<video>`, new caption container)
   * entirely inside a shadow root as the viewer scrolls between clips; none of that reached `scan`,
   * so `look()` never ran again after the first clip and the next one translated only if some
   * unrelated light-DOM mutation happened to trigger a rescan -- "sometimes it works, sometimes it
   * doesn't" was this race, not a dropped translation. Each shadow root already found is watched the
   * same way the document is, so a swap inside it schedules a rescan too.
   */
  private watchShadowRoots(): void {
    if (!this.scan) return;
    for (const root of collectShadowRoots(this.doc.body)) {
      if (this.watchedRoots.has(root)) continue;
      this.watchedRoots.add(root);
      this.scan.observe(root, { childList: true, subtree: true });
    }
  }

  /**
   * `watchShadowRoots()` walks the whole light DOM looking for shadow roots, which is not cheap on a
   * page built mostly of custom elements (MSN runs this over hundreds of them). A live page mutates
   * constantly on its own -- a ticking clock, a live chat counter -- and `scan` fires `look()` on every
   * one of those; doing the full shadow-root walk on each one visibly slowed live subtitle translation
   * on Bloomberg down to "sometimes updates, sometimes doesn't" (real regression, caught right after
   * the fix above shipped). `look()`'s job is discovery, not drawing -- the caption text itself reaches
   * the screen through each feed's own listener (`onChange` / `cuechange`), never through `scan` -- so
   * a burst of unrelated mutations only needs to run it once after things settle, not once per mutation.
   */
  private scheduleLook(): void {
    if (this.lookScheduled) return;
    this.lookScheduled = setTimeout(() => {
      this.lookScheduled = undefined;
      this.look();
    }, LOOK_DEBOUNCE_MS);
  }

  private look(): void {
    if (!this.active) return;
    this.watchShadowRoots();
    // Building a feed changes the player (hides its captions, switches a track to hidden), so the
    // ones already held are skipped before that happens, not after.
    for (const { video, feed } of (this.options.feeds ?? findFeeds)(this.doc, this.attached)) {
      if (this.attached.has(video)) continue;
      const overlay = this.doc.createElement('div');
      overlay.setAttribute('data-yilin', SUBTITLE_ATTR_VALUE);
      overlay.className = 'yilin-subtitle';
      this.makeDraggable(video, overlay);
      const stop = feed.onChange(() => this.draw(video));
      // Playing moves the player on some sites (sticky miniplayers), and it is a cheap tick.
      video.addEventListener('timeupdate', this.follow);
      this.attached.set(video, { feed, stop, overlay });
      this.doc.documentElement.setAttribute(PAGE_HIDES_CAPTIONS_ATTR, '');
      void this.prefetch(video);
      this.draw(video);
    }
    this.rehost();
    // A caption file seen before this player was found (or before it was swapped) still applies.
    if (this.captions) {
      const main = this.mainVideo();
      if (main && !this.attached.get(main)?.timed) this.followCaptions();
    }
  }

  /**
   * Players rebuild their caption element (YouTube does after every advertisement). The one we hid is
   * then gone and the new one shows the player's own caption again, a second copy of the original
   * above ours; so a feed whose element left the page is replaced by one for the new element.
   */
  private rehost(): void {
    for (const [video, attachment] of this.attached) {
      const host = attachment.feed.host;
      if (!host || host.isConnected) continue;
      const others = new Map(this.attached);
      others.delete(video);
      const fresh = (this.options.feeds ?? findFeeds)(this.doc, others).find((found) => found.video === video);
      attachment.stop();
      attachment.feed.release();
      if (!fresh) {
        attachment.stopTimed?.();
        attachment.overlay.remove();
        this.attached.delete(video);
        video.removeEventListener('timeupdate', this.follow);
        continue;
      }
      attachment.feed = fresh.feed;
      attachment.stop = fresh.feed.onChange(() => this.draw(video));
      this.draw(video);
    }
  }

  /** Translates the whole file at once where the player gives us one, so playback never waits. */
  private async prefetch(video: HTMLVideoElement): Promise<void> {
    const attachment = this.attached.get(video);
    const lines = attachment ? this.feedOf(video, attachment).all() : [];
    if (lines.length > 0) await this.request(lines);
    this.draw(video);
  }

  private async request(lines: string[]): Promise<void> {
    const wanted = [...new Set(lines)].filter((line) => !this.attempted.has(line) && !this.pending.has(line));
    if (wanted.length === 0) return;
    for (const line of wanted) this.pending.add(line);
    let done = 0;
    try {
      while (done < wanted.length) {
        // The service takes a few short segments at a time; a whole caption file goes in pieces.
        const batch: string[] = [];
        let chars = 0;
        while (done + batch.length < wanted.length && batch.length < MAX_BATCH_SEGMENTS) {
          const next = wanted[done + batch.length]!.slice(0, MAX_SEGMENT_CHARS);
          if (batch.length > 0 && chars + next.length > MAX_BATCH_CHARS) break;
          batch.push(next);
          chars += next.length;
        }
        const results = await this.options.translate(
          batch.map((text, n) => ({ id: `sub-${n}`, text })),
          this.settings.targetLang,
        );
        results.forEach((result, n) => {
          const source = wanted[done + n];
          if (source && result.ok && result.text) this.translations.set(source, result.text);
        });
        done += batch.length;
        // Lines near the playhead come first, so they are on screen before the rest has been asked for.
        for (const video of this.attached.keys()) this.draw(video);
      }
    } finally {
      for (const [i, line] of wanted.entries()) {
        this.pending.delete(line);
        // Marked even when the service failed: a line that cannot be translated keeps its original
        // on screen, and asking again on every redraw would spin for as long as the clip plays.
        // Lines never reached (the request threw) stay open for a later try.
        if (i < done) this.attempted.add(line);
      }
    }
  }

  private draw(video: HTMLVideoElement): void {
    const attachment = this.attached.get(video);
    if (!attachment) return;
    const feed = this.feedOf(video, attachment);
    const lines = feed.active();
    const { overlay } = attachment;
    if (lines.length === 0) {
      // The captions went away: the pair on screen belongs to a sentence that is over.
      clearTimeout(attachment.settleTimer);
      attachment.settled = attachment.shownSource = attachment.shown = undefined;
      overlay.remove();
      return;
    }
    overlay.replaceChildren();
    if (feed.live) {
      // Automatic captions are rewritten on every word, so a sentence is translated once it stops
      // moving, and the pair stays put until the next sentence settles -- otherwise the translation
      // flashes once per word. The original goes up as soon as its sentence settles, never waiting
      // for the translation: the original is the line being spoken right now, and holding it back
      // puts BOTH languages behind the voice (which is what waiting for the pair did). The
      // translation drops into a seat that is already reserved for it below, so nothing moves when
      // it lands.
      if (attachment.shownSource !== undefined) {
        const both = this.settings.displayMode !== 'translation';
        if (both) overlay.append(this.row(attachment.shownSource, 'source'));
        if (attachment.shown) overlay.append(this.row(attachment.shown, 'translation'));
        else if (both) {
          const seat = this.row(RESERVED_ROW, 'translation');
          // Hidden rather than merely blank: the row still takes its space, but nothing of it shows
          // -- not its colour, and not the background a theme may give a caption line.
          seat.classList.add('yilin-subtitle-pending');
          overlay.append(seat);
        }
      }
      this.settle(video);
      if (!overlay.hasChildNodes()) {
        overlay.remove();
        return;
      }
    } else {
      // A file we already translated: every line has its own translation under it.
      const missing = lines.filter((line) => !this.attempted.has(line) && !this.pending.has(line));
      if (missing.length > 0) void this.request(missing).then(() => this.draw(video));
      for (const line of lines) {
        const translated = this.translations.get(line);
        if (this.settings.displayMode !== 'translation') overlay.append(this.row(line, 'source'));
        if (translated) overlay.append(this.row(translated, 'translation'));
      }
    }
    this.place(video, overlay);
  }

  /** Waits for a live caption to hold still, then translates that sentence once. */
  private settle(video: HTMLVideoElement): void {
    const attachment = this.attached.get(video);
    if (!attachment) return;
    clearTimeout(attachment.settleTimer);
    const now = Date.now();
    // Not every "live" player writes its captions word by word. Some replace the whole line at each
    // cue, and for those the line is final the moment it appears: waiting for it to stop growing
    // costs up to MAX_WAIT_MS of pure lag for nothing, on top of the engine's own round trip. The
    // two are told apart by the text itself -- growth extends what was there, a new cue replaces it.
    const seen = attachment.feed.active().join(' ');
    const grew = !!attachment.lastSeen && seen.startsWith(attachment.lastSeen) && seen !== attachment.lastSeen;
    attachment.lastSeen = seen;
    if (!grew) attachment.waitingSince = undefined;
    attachment.waitingSince ??= now;
    const settleMs = grew ? (this.options.settleMs ?? SETTLE_MS) : 0;
    const wait = Math.max(0, Math.min(settleMs, attachment.waitingSince + MAX_WAIT_MS - now));
    attachment.settleTimer = setTimeout(() => {
      const current = this.attached.get(video);
      if (!current) return;
      current.waitingSince = undefined;
      const text = current.feed.active().join(' ');
      if (!text || text === current.settled) return;
      current.settled = text;
      const show = (at: Attachment) => {
        at.shownSource = text;
        at.shown = this.translations.get(text);
        this.draw(video);
      };
      // The original goes up now, with the translation's seat reserved under it (see draw()). An
      // earlier version held the pair back until the translation came in so the two would appear
      // in the same frame: that made the appearance even, but it put the original a whole round
      // trip behind the voice as well, and it ate so much of a short sentence's time on screen
      // that the pair could flash past before it could be read. Nothing is gained by delaying a
      // line that is already in hand.
      show(current);
      this.translateLatest(video, text);
    }, wait);
  }

  /**
   * Translates live sentences one at a time per player, newest first. A long clip settles a new
   * sentence every MAX_WAIT_MS at the latest, so firing a request per sentence put dozens of them
   * on the wire: the browser only opens a handful of connections to one host, so each new sentence
   * queued behind every stale one still in flight, and the lateness grew the longer the video ran
   * (synchronised for the first minute or two, a visible lag by the third -- exactly what was
   * reported). Keeping one request in flight per player bounds that queue at one, so a sentence is
   * never waiting on answers nobody needs any more: the sentence that settled while a request was
   * out replaces whatever was waiting, and anything older than that is dropped unasked, since it is
   * already off screen by the time its answer could arrive.
   */
  private translateLatest(video: HTMLVideoElement, text: string): void {
    const attachment = this.attached.get(video);
    if (!attachment) return;
    if ((attachment.inFlight ?? 0) >= MAX_LIVE_INFLIGHT) {
      attachment.queued = text;
      return;
    }
    attachment.inFlight = (attachment.inFlight ?? 0) + 1;
    const started = Date.now();
    void this.request([text]).finally(() => {
      const after = this.attached.get(video);
      this.logRoundTrip(text, started, !!this.translations.get(text), !!after?.queued);
      if (!after) return;
      after.inFlight = Math.max(0, (after.inFlight ?? 1) - 1);
      // The newest sentence wins: an answer to one that has already been replaced on screen is
      // kept in the cache but changes nothing.
      if (after.settled === text) {
        after.shownSource = text;
        after.shown = this.translations.get(text);
        this.draw(video);
      }
      const next = after.queued;
      after.queued = undefined;
      if (next && next === after.settled && !this.translations.has(next)) this.translateLatest(video, next);
    });
  }

  /**
   * Development builds only: one line per live sentence, so the lag can be measured instead of
   * guessed at. Three rounds of timing changes were argued from symptoms alone and two of them were
   * wrong, which is what this is here to stop happening again. `ms` is the round trip the viewer
   * actually waits for the translation; `since` is how long the clip has been translating, so a lag
   * that grows with time is visible in the numbers rather than inferred; `backlog` says a newer
   * sentence was already waiting when this answer came back (the queue this was meant to bound);
   * `ok` says whether a translation came back at all, separating a slow engine from a failing one.
   */
  private logRoundTrip(text: string, started: number, ok: boolean, backlog: boolean): void {
    if (IS_PUBLIC) return;
    this.firstRequestAt ??= started;
    console.info('[yuedu:subtitle]', {
      ms: Date.now() - started,
      engine: this.settings.engine,
      since: Math.round((started - this.firstRequestAt) / 1000),
      chars: text.length,
      ok,
      backlog,
      cached: this.translations.size,
    });
  }

  /**
   * One row per line, always stacked: the original above its translation. An earlier version let
   * the boxes flow inline, so two short lines ended up side by side and the pair read as one
   * sentence.
   */
  private row(text: string, kind: 'source' | 'translation' | 'note'): HTMLElement {
    const p = this.doc.createElement('p');
    p.className = `yilin-subtitle-line yilin-subtitle-${kind}`;
    // Translation output is untrusted: only ever written as text.
    p.textContent = text;
    return p;
  }

  /**
   * The whole block moves as one, so the original stays with its translation. Players put their
   * own captions, logos and controls in different places, and no fixed spot suits every site.
   */
  private makeDraggable(video: HTMLVideoElement, overlay: HTMLElement): void {
    // On `window`, in the capture phase, rather than on the overlay itself: a video player listens
    // for presses of its own (play/pause, show the controls) and a fullscreen player that registers
    // a capture-phase listener on `document` runs before anything bound to the overlay and can
    // stopPropagation() the press away from it, so the captions could not be dragged in fullscreen.
    // Window capture is the one place that always runs first. The path has to be the composed one:
    // the overlay can be inside a player's shadow tree (see place()), and `event.target` is then
    // retargeted to the shadow host.
    const root: EventTarget = this.doc.defaultView ?? this.doc;
    const mine = (event: Event) => {
      if (event.composedPath?.().includes(overlay) ?? event.target === overlay) return true;
      // In the top layer the overlay is drawn over the fullscreen video but takes no pointer events
      // at all: confirmed live on MSN, a press in the middle of its box reports the <video> under
      // it as the target and the overlay is nowhere in the composed path, whether the overlay sits
      // in <body> or inside the fullscreen element's own subtree. Chrome scopes hit testing in
      // fullscreen to that subtree, and the top layer hoists an element out of it again -- for this
      // player, being painted above the video and being hit-testable are mutually exclusive.
      // So in the top layer, and only there, the press is matched by geometry instead: the overlay
      // is exactly where it is drawn, and the box it draws in is the one the viewer aims at.
      if (!overlay.isConnected || !this.inTopLayer(overlay)) return false;
      const pointer = event as PointerEvent;
      const box = overlay.getBoundingClientRect?.();
      if (!box?.width) return false;
      return pointer.clientX >= box.left && pointer.clientX <= box.right && pointer.clientY >= box.top && pointer.clientY <= box.bottom;
    };
    const onDown = (event: Event) => {
      const pointer = event as PointerEvent;
      if (!mine(event)) return;
      // Taking the press keeps it away from the player, which would treat it as play/pause.
      pointer.preventDefault();
      pointer.stopPropagation();
      this.drag = { pointerId: pointer.pointerId, startX: pointer.clientX, startY: pointer.clientY, fromX: this.offset.x, fromY: this.offset.y };
      overlay.setPointerCapture?.(pointer.pointerId);
    };
    const onMove = (event: Event) => {
      const pointer = event as PointerEvent;
      if (this.drag?.pointerId !== pointer.pointerId) return;
      // Stored as a fraction of the picture so the spot survives going fullscreen (see place()),
      // and clamped so a stray drag can never park the captions outside the picture entirely.
      const pic = this.picture(video);
      const clamp = (value: number) => Math.max(-0.45, Math.min(0.45, value));
      this.offset = {
        x: clamp(this.drag.fromX + (pointer.clientX - this.drag.startX) / (pic?.width || 1)),
        y: clamp(this.drag.fromY + (pointer.clientY - this.drag.startY) / (pic?.height || 1)),
      };
      this.draw(video);
    };
    const onEnd = (event: Event) => {
      const pointer = event as PointerEvent;
      if (this.drag?.pointerId !== pointer.pointerId) return;
      this.drag = undefined;
      overlay.releasePointerCapture?.(pointer.pointerId);
      this.options.onOffsetChange?.(this.offset);
    };
    for (const [type, handler] of [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onEnd], ['pointercancel', onEnd]] as const) {
      root.addEventListener(type, handler, true);
      // These sit on `window`, not on the overlay, so removing the overlay no longer takes them
      // with it: every translator cleans up its own in stop().
      this.dragListeners.push(() => root.removeEventListener(type, handler, true));
    }
  }

  /**
   * The picture the viewer is looking at, which is not the same thing as the <video> element's box.
   * A player that fullscreens a container leaves that box at its windowed size -- Bloomberg's still
   * measures about 300px with the video filling the screen -- and a film whose shape differs from
   * its box is letterboxed inside it. Everything about the overlay follows the picture, so the
   * captions neither stay small full-screen nor sit on a black bar.
   */
  private picture(video: HTMLVideoElement): { left: number; top: number; width: number; height: number } | null {
    const rect = video.getBoundingClientRect?.();
    if (!rect) return null;
    const doc = this.doc as Document & { webkitFullscreenElement?: Element | null };
    const full = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    // Only for the video that is actually in there: every other player on the page would otherwise
    // be handed the screen's geometry and draw its captions in the same spot. `.contains()` cannot
    // tell that for a video nested in the fullscreen element's own shadow tree (see place()), so a
    // shadow-DOM player (MSN) fell through to the stale windowed <video> box here too.
    const outer = full && containsAcrossShadow(full, video) ? full.getBoundingClientRect?.() : undefined;
    const box = outer && outer.width > rect.width ? outer : rect;
    const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 0;
    if (!ratio || !box.width || !box.height) return { left: box.left, top: box.top, width: box.width, height: box.height };
    const width = Math.min(box.width, box.height * ratio);
    const height = Math.min(box.height, box.width / ratio);
    return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
  }

  /**
   * The overlay is positioned against the picture rather than put inside the player, so no player's
   * layout has to cooperate. In fullscreen only the fullscreen element's subtree is drawn, so the
   * overlay moves in there.
   */
  private place(video: HTMLVideoElement, overlay: HTMLElement): void {
    const full = this.doc.fullscreenElement;
    // A news page runs several players at once. While one of them is fullscreen it is the only
    // picture on screen, so the others' captions have no place to be: left drawn, they are moved
    // into the fullscreen element along with everything else and stack on top of its own captions.
    // `Element.contains()` only walks the DOM tree it is called on -- it does NOT cross into a
    // shadow root, even one hosted by `this` itself (confirmed live: a host does not "contain" its
    // own shadow-root children). MSN nests the video two shadow levels under the fullscreen element,
    // so the plain `.contains()` this used to be always read false there and removed the overlay
    // before place() got anywhere near drawing it.
    if (full && !containsAcrossShadow(full, video)) {
      overlay.remove();
      return;
    }
    // Fullscreen needs BOTH of these, and neither one alone is enough:
    //  - The top layer, for PAINTING. Inside the player's subtree every DOM-side fact about the
    //    overlay was already right (own shadow root, right box, z-index 2147483000) and the
    //    hardware-decoded <video> still painted over it, which no z-index or compositor-layer trick
    //    within the same stacking context can fix. The top layer is drawn above the fullscreen
    //    element and is not in that contest at all.
    //  - Staying a descendant of the fullscreen element, for HIT TESTING. Confirmed live on MSN: an
    //    open popover parked in <body> painted correctly over the fullscreen video and still got no
    //    pointer events at all -- a press in the middle of its box hit the <video> underneath and
    //    the player took it as play/pause. Chrome scopes hit testing to the fullscreen element's
    //    subtree, so the captions could be seen but not dragged.
    // A top-layer element's containing block is the viewport however deep its DOM parent sits, so
    // it is still positioned in plain viewport coordinates (see `fixed` below).
    const top = !!full && typeof overlay.showPopover === 'function';
    const host = full ?? this.doc.body;
    // MSN's fullscreen element is itself a shadow host (a custom element two levels up from the
    // video); it only paints its own shadow tree, so a plain light-DOM append() here is never drawn
    // -- contains() still reports it as a descendant, but its rendered size is 0x0. Draw inside that
    // shadow tree instead, with its own copy of the stylesheet (shadow roots do not see <head> either).
    let target: Element | ShadowRoot = host.shadowRoot ?? host;
    // Some players fullscreen the <video> element directly. A <video> has no slot of its own and
    // cannot render arbitrary children either, so the overlay goes beside it instead of inside it.
    if (target instanceof HTMLVideoElement) target = (target.parentNode as Element | ShadowRoot | null) ?? target;
    if (target instanceof ShadowRoot) this.ensureStyleInRoot(target);
    if (overlay.parentNode !== target) target.append(overlay);
    // After the append: moving an open popover closes it again.
    if (top && full) this.openTopLayer(overlay, full);
    else this.closeTopLayer(overlay);
    const pic = this.picture(video);
    // A feed thumbnail autoplaying under the pointer is this small. Drawing there once produced a
    // column one word wide across the page, with the real player's captions untouched.
    if (!pic || pic.width < MIN_VIDEO_WIDTH) {
      overlay.remove();
      return;
    }
    // In the top layer the containing block is the viewport, not the fullscreen element it now
    // hangs under, so the picture's own viewport coordinates are used unchanged.
    const fixed = top || host === this.doc.body;
    const hostRect = fixed ? null : (host as Element).getBoundingClientRect?.();
    overlay.style.position = fixed ? 'fixed' : 'absolute';
    // The viewer's drag is a fraction of the picture, not a pixel count: a spot chosen over a
    // 350px article embed would otherwise be a few pixels from the top-left corner full-screen.
    overlay.style.left = `${pic.left - (hostRect?.left ?? 0) + pic.width * this.offset.x}px`;
    overlay.style.width = `${pic.width}px`;
    // Sits just above the player's own control bar, until the viewer drags it elsewhere.
    overlay.style.top = `${pic.top - (hostRect?.top ?? 0) + pic.height * (0.74 + this.offset.y)}px`;
    // Captions do not scale with the picture, because going fullscreen enlarges the picture and not
    // the viewer's distance from it. No single percentage can serve both ends: 3% of a 350px
    // article embed is 10px, unreadable, while 3% of a 1200px fullscreen picture filled the width
    // and wrapped. So the size is a line through two measured points instead -- 15px over a 350px
    // embed, 26px over a 1200px picture -- which puts a 1920px screen at 36px, about 1.9% of its
    // width, where broadcast captions sit. The ceiling is only for screens wider than that.
    const cap = Math.max(15, Math.min(15 + (pic.width - 350) * 0.0131, 40));
    overlay.style.setProperty('--yilin-cap', `${cap}px`);
    // The original reads as the quieter of the pair, and never below the size it stops being legible.
    overlay.style.setProperty('--yilin-cap-src', `${Math.max(13, cap * 0.8)}px`);
  }

  /**
   * Puts the overlay in the top layer, above the fullscreen element, as a `manual` popover -- manual
   * because the auto kind is light-dismissed by the next click and the viewer clicks the picture to
   * pause. Entries are stacked in the order they were opened, so an overlay still open from an
   * earlier fullscreen session would sit UNDER the new fullscreen element: it is re-opened whenever
   * the fullscreen element changes. `[popover]` is `display:none` until shown, so a failed
   * showPopover() has to take the attribute back off or the captions vanish entirely.
   */
  private openTopLayer(overlay: HTMLElement, full: Element): void {
    const stale = this.topLayerFor !== full;
    this.topLayerFor = full;
    try {
      const open = overlay.matches(':popover-open');
      if (open && !stale) return;
      if (open) overlay.hidePopover();
      overlay.setAttribute('popover', 'manual');
      overlay.showPopover();
    } catch {
      overlay.removeAttribute('popover');
    }
  }

  /** Whether the overlay is currently an open popover, i.e. drawn in the top layer. */
  private inTopLayer(overlay: HTMLElement): boolean {
    if (!overlay.hasAttribute('popover')) return false;
    try {
      return overlay.matches(':popover-open');
    } catch {
      return false;
    }
  }

  private closeTopLayer(overlay: HTMLElement): void {
    this.topLayerFor = null;
    if (!overlay.hasAttribute('popover')) return;
    try {
      if (overlay.matches(':popover-open')) overlay.hidePopover();
    } catch {
      /* already closed, or the browser has no popover support to close it with */
    }
    overlay.removeAttribute('popover');
  }

  private ensureStyle(): void {
    if (!this.doc.getElementById(STYLE_ID)) {
      const style = this.doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = baseSubtitleCss();
      (this.doc.head ?? this.doc.documentElement).append(style);
    }
    this.applyColours();
  }

  /**
   * A fullscreen element that is itself a shadow host (see place()) needs its own copy of both
   * sheets -- a shadow root sees neither <head>'s styles nor the ones in another shadow root.
   */
  private ensureStyleInRoot(root: ShadowRoot): void {
    if (this.styledRoots.has(root)) return;
    this.styledRoots.add(root);
    const style = this.doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = baseSubtitleCss();
    root.append(style);
    const sheet = this.doc.createElement('style');
    sheet.id = COLOUR_STYLE_ID;
    sheet.textContent = colourCss(this.settings);
    root.append(sheet);
  }

  /** The translation's own colours (doc/03 FR-19), kept in a second sheet so they can change alone. */
  private applyColours(): void {
    if (!this.doc.getElementById(STYLE_ID)) return;
    let sheet = this.doc.getElementById(COLOUR_STYLE_ID);
    if (!sheet) {
      sheet = this.doc.createElement('style');
      sheet.id = COLOUR_STYLE_ID;
      (this.doc.head ?? this.doc.documentElement).append(sheet);
    }
    sheet.textContent = colourCss(this.settings);
    for (const root of this.styledRoots) {
      const s = root.querySelector(`#${COLOUR_STYLE_ID}`);
      if (s) s.textContent = colourCss(this.settings);
    }
  }
}

/**
 * `ancestor.contains(node)` stops at a shadow boundary -- it is false even for a node inside
 * `ancestor`'s own shadow root (confirmed live in Chrome, not just jsdom). Walking up through
 * `parentNode`, and through a `ShadowRoot`'s `.host` where `parentNode` runs out, crosses those
 * boundaries the way the composed (rendered) tree actually nests them.
 */
function containsAcrossShadow(ancestor: Node, node: Node): boolean {
  let n: Node | null = node;
  while (n) {
    if (n === ancestor) return true;
    n = n.parentNode ?? (n instanceof ShadowRoot ? n.host : null);
  }
  return false;
}

function baseSubtitleCss(): string {
  return `
.yilin-subtitle {
  position: fixed;
  z-index: 2147483000 !important;
  margin: 0 !important;
  padding: 0 2% !important;
  box-sizing: border-box !important;
  text-align: center !important;
  /* In fullscreen the overlay is shown as a popover, to get into the top layer (see openTopLayer()).
     The UA stylesheet then gives [popover] a border, a padding, an opaque background and inset:0.
     inset here is deliberately NOT !important: it only has to outrank the UA sheet, and !important
     here would beat place()'s own inline left/top and park the captions in the corner. */
  inset: auto;
  border: 0 !important;
  background: none !important;
  color: inherit !important;
  overflow: visible !important;
  /* A hardware-decoded <video> (confirmed live: MSN's video.js .vjs-tech) can paint above a sibling
     with a higher z-index regardless of document stacking order -- a known Chrome compositing quirk,
     not something CSS alone resolves. Forcing this onto its own compositor layer is the standard fix:
     once it is a layer of its own, it is ordered by z-index against the video's layer like anything
     else, instead of being painted underneath by the video's own hardware fast path. */
  transform: translateZ(0) !important;
  will-change: transform !important;
  /* The overlay's width is set to the video's own width (see place()), so making it a query
     container lets the caption font scale with the PICTURE, not the viewport. A vw-based size was
     nearly constant between windowed and fullscreen on a maximised browser, so the text looked too
     big over a small embed and too small at fullscreen; cqw tracks the video box in both states. */
  container-type: inline-size;
  /* The box itself takes the press, so dragging it never reaches the player underneath. */
  cursor: move;
  touch-action: none;
  user-select: none;
}
/* Two classes deep, and every declaration !important, because in fullscreen the overlay has to live
   INSIDE the player (only the fullscreen element's subtree is drawn) and the player's own stylesheet
   then applies to it. Bloomberg's video.js has a descendant rule that beat a single-class selector
   and rendered the captions at 12px while our variable correctly said 35.67px -- the size was never
   the problem, the cascade was. Anything here that decides how the caption reads has to outrank it. */
.yilin-subtitle .yilin-subtitle-line {
  display: block !important;
  width: fit-content !important;
  max-width: 100% !important;
  margin: 3px auto 0 !important;
  padding: 2px 10px !important;
  border-radius: 4px !important;
  font-family: system-ui, sans-serif !important;
  /* place() measures the picture and sets these variables on the overlay, whose own width is the
     picture's; the cqw fallback only applies before the first place(). The JS value stays
     authoritative because a container query can only read the box we gave the overlay, and the
     thing worth measuring — the picture — is not always the <video> box that box comes from. */
  font-size: var(--yilin-cap, clamp(18px, 3cqw, 60px)) !important;
  line-height: 1.35 !important;
  text-align: center !important;
}
.yilin-subtitle .yilin-subtitle-source {
  color: #fff !important;
  font-size: var(--yilin-cap-src, clamp(15px, 2.4cqw, 48px)) !important;
}
/* The seat kept for a translation still in flight: it holds the line's height so the block does not
   jump when the text lands, and shows nothing at all in the meantime. */
.yilin-subtitle .yilin-subtitle-pending {
  visibility: hidden !important;
}
/* Development builds only: how far the live speech captions trail the audio. */
.yilin-subtitle .yilin-subtitle-note {
  color: #ffd166 !important;
  background: rgba(0, 0, 0, 0.6) !important;
  font-size: 13px !important;
  font-variant-numeric: tabular-nums !important;
}
/* Players we draw for ourselves keep their own captions hidden, or the original shows twice. */
[${CAPTIONS_OFF_ATTR}] { visibility: hidden !important; }
/* By selector as well: some players build a new caption element for every line, and a rule on the one we
   marked would let each new one show for a moment, the original appearing word by word. */
:root[${PAGE_HIDES_CAPTIONS_ATTR}] :is(${CAPTION_SELECTORS.join(', ')}) { visibility: hidden !important; }
`;
}

// The original sits on the same background as its translation, so the pair reads as one block.
// Two classes deep for the same reason the base sheet is (see baseSubtitleCss): inside a player's
// own subtree, a single-class selector loses to the player's descendant rules even when the
// declaration is !important.
function colourCss(settings: Settings): string {
  return `
.yilin-subtitle .yilin-subtitle-source,
.yilin-subtitle .yilin-subtitle-translation {
  background: ${settings.subtitleBackground} !important;
}
.yilin-subtitle .yilin-subtitle-translation {
  color: ${settings.subtitleColor} !important;
}
`;
}

/** Finds the players on the page: real text tracks first, then the ones that draw captions themselves. */
function findFeeds(doc: Document, skip?: ReadonlyMap<HTMLVideoElement, unknown>): { video: HTMLVideoElement; feed: CueFeed }[] {
  const found: { video: HTMLVideoElement; feed: CueFeed }[] = [];
  for (const video of allVideos(doc)) {
    if (skip?.has(video)) continue;
    // Reading a thumbnail preview would hide a real player's captions somewhere off screen.
    if ((video.getBoundingClientRect?.().width ?? 0) < MIN_VIDEO_WIDTH) continue;
    const tracks = video.textTracks;
    let chosen: TextTrack | undefined;
    for (let i = 0; i < (tracks?.length ?? 0); i++) {
      const track = tracks[i]!;
      if (track.kind !== 'subtitles' && track.kind !== 'captions') continue;
      // A track the player is already showing is the one the viewer picked.
      if (!chosen || track.mode === 'showing') chosen = track;
    }
    const host = CAPTION_SELECTORS.map((selector) => captionHost(video, selector)).find(Boolean);
    if (chosen) {
      // A player with its own caption renderer (video.js and friends) draws the cues itself even
      // though the track is hidden, so its container is hidden along with the track.
      found.push({ video, feed: host ? hidingCaptions(trackFeed(chosen, video), host) : trackFeed(chosen, video) });
      continue;
    }
    if (host) found.push({ video, feed: domFeed(host) });
  }
  return found;
}

const SHADOW_HIDE_STYLE_ID = 'yilin-subtitle-hide-style';

/**
 * The `[CAPTIONS_OFF_ATTR]` rule lives in a `<style>` appended to the document's own `<head>`
 * (`ensureStyle()`), which a shadow root's style encapsulation does not let in -- MSN's video.js
 * embeds put both the video and its caption container inside a shadow root, so without this the
 * attribute gets set but the player's own English captions keep showing right under ours. Mirrors
 * the same fix `renderer.ts` already has for the translation overlay's own styling.
 */
function ensureHiddenInShadow(host: Element): void {
  const root = host.getRootNode();
  if (root === host.ownerDocument) return;
  const sr = root as ShadowRoot;
  if (sr.querySelector(`#${SHADOW_HIDE_STYLE_ID}`)) return;
  const style = host.ownerDocument.createElement('style');
  style.id = SHADOW_HIDE_STYLE_ID;
  style.textContent = `[${CAPTIONS_OFF_ATTR}] { visibility: hidden !important; }`;
  sr.append(style);
}

/** Keeps a player's own caption container out of sight for as long as we are drawing. */
function hidingCaptions(feed: CueFeed, host: Element): CueFeed {
  ensureHiddenInShadow(host);
  host.setAttribute(CAPTIONS_OFF_ATTR, '');
  return {
    ...feed,
    host,
    release() {
      host.removeAttribute(CAPTIONS_OFF_ATTR);
      feed.release();
    },
  };
}

/** The caption element belonging to this player, not to another one further up the page. */
function captionHost(video: HTMLVideoElement, selector: string): Element | null {
  for (let node: Element | null = video.parentElement; node; node = node.parentElement) {
    const match = node.querySelector(selector);
    if (match) return match;
  }
  return null;
}

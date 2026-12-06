import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings';
import { CAPTIONS_OFF_ATTR, SubtitleTranslator, domFeed, trackFeed, type CueFeed } from '../src/content/subtitles';

const settings = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, ...over });

/** A player we drive by hand: `all` is what a real text track gives up front. */
function fakeFeed(all: string[], options: { live?: boolean; host?: Element } = {}) {
  const listeners = new Set<() => void>();
  let showing: string[] = [];
  let released = false;
  return {
    live: options.live,
    host: options.host,
    all: () => all,
    active: () => showing,
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    release() {
      released = true;
    },
    show(...lines: string[]) {
      showing = lines;
      listeners.forEach((l) => l());
    },
    get released() {
      return released;
    },
  };
}

/** jsdom has no layout, so the player is given a box; without one it would look like a thumbnail. */
const RECT = { left: 100, top: 50, width: 640, height: 360, right: 740, bottom: 410, x: 100, y: 50, toJSON: () => ({}) } as DOMRect;
const video = () => document.querySelector('video') as HTMLVideoElement;
const overlayText = () => [...document.querySelectorAll('[data-yilin="subtitle"] p')].map((p) => ({ cls: p.className, text: p.textContent }));
const translationShown = () => document.querySelector('.yilin-subtitle-translation')?.textContent;
const flush = () => new Promise((r) => setTimeout(r, 0));

/**
 * jsdom has no popover support at all, so the top-layer path is unreachable without this: it stands
 * in for showPopover/hidePopover and the `:popover-open` selector, and records the calls.
 */
function fakePopover() {
  const open = new WeakSet<Element>();
  const reopens: string[] = [];
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const realMatches = Element.prototype.matches;
  proto.showPopover = function (this: HTMLElement) {
    if (open.has(this)) throw new Error('InvalidStateError');
    open.add(this);
    reopens.push('show');
  };
  proto.hidePopover = function (this: HTMLElement) {
    open.delete(this);
    reopens.push('hide');
  };
  Element.prototype.matches = function (this: Element, selector: string) {
    return selector === ':popover-open' ? open.has(this) : realMatches.call(this, selector);
  };
  return {
    reopens,
    isOpen: (el: Element) => open.has(el),
    restore() {
      delete proto.showPopover;
      delete proto.hidePopover;
      Element.prototype.matches = realMatches;
    },
  };
}

const live: SubtitleTranslator[] = [];
/** Every translator is stopped afterwards: a running one keeps observing the document. */
function translator(options: ConstructorParameters<typeof SubtitleTranslator>[1]) {
  const subs = new SubtitleTranslator(document, options);
  live.push(subs);
  subs.start();
  return subs;
}

const echo = (prefix: string) => async (segments: { id: string; text: string }[]) =>
  segments.map((s) => ({ id: s.id, ok: true as const, text: `${prefix}${s.text}` }));

describe('subtitle translation (FR-19)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<video></video>';
    video().getBoundingClientRect = () => RECT;
  });
  afterEach(() => {
    while (live.length) live.pop()!.stop();
  });

  it('translates the whole file up front and draws both languages as cues come and go', async () => {
    const feed = fakeFeed(['Good evening.', 'This is how you spot a deepfake.']);
    const translate = vi.fn(echo('['));
    const subs = translator({ translate, settings: settings(), feeds: () => [{ video: video(), feed }] });

    await flush();
    // One request for the file, not one per line.
    expect(translate).toHaveBeenCalledTimes(1);
    expect(subs.inspect()).toMatchObject({ active: true, videos: 1, lines: 2 });

    feed.show('Good evening.');
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'Good evening.' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation', text: '[Good evening.' },
    ]);

    // Nothing showing: the overlay leaves the page rather than lingering over the picture.
    feed.show();
    expect(document.querySelector('[data-yilin="subtitle"]')).toBeNull();
  });

  describe('with the player\'s own caption file', () => {
    const body = JSON.stringify({
      events: [
        { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'First line' }] },
        { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'Second line' }] },
      ],
    });
    let clock = 0;
    const play = (seconds: number) => {
      clock = seconds;
    };
    const send = (payload: Record<string, unknown>) => {
      window.dispatchEvent(new MessageEvent('message', { data: { source: 'yilin-captions', kind: '', videoId: '', body, ...payload }, source: window }));
    };

    beforeEach(() => {
      clock = 0;
      Object.defineProperty(video(), 'currentTime', { get: () => clock, configurable: true });
    });

    it('translates every line before it is due and shows the pair at its own time, not after', async () => {
      const feed = fakeFeed([], { live: true });
      const translate = vi.fn(echo('译：'));
      translator({ translate, settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed }] });
      await flush();
      send({});
      await flush();
      // The whole file is translated while nothing is on screen yet.
      expect(translate).toHaveBeenCalledTimes(1);
      expect(translate.mock.calls[0]![0].map((s: { text: string }) => s.text)).toEqual(['First line', 'Second line']);
      expect(overlayText()).toEqual([]);

      play(1.2);
      await new Promise((r) => setTimeout(r, 30));
      expect(overlayText()).toEqual([
        { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'First line' },
        { cls: 'yilin-subtitle-line yilin-subtitle-translation', text: '译：First line' },
      ]);

      play(4.5);
      await new Promise((r) => setTimeout(r, 30));
      expect(translationShown()).toBe('译：Second line');
      // No further requests: everything was already translated.
      expect(translate).toHaveBeenCalledTimes(1);
    });

    it('shows the newest caption when the file overlaps its cues, not all of them stacked', async () => {
      // Files converted from broadcast captions overlap their cues, each repeating the growing
      // text. Drawing every cue whose span covers the moment stacked the same sentence several
      // times over, oldest first -- a block of text where there should be one line.
      const body = [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:05.000',
        'Caught my eye',
        '',
        '00:00:02.000 --> 00:00:05.000',
        'Caught my eye I know it caught yours',
        '',
      ].join('\n');
      const feed = fakeFeed([]);
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed }] });
      await flush();
      send({ body });
      await flush();
      play(3);
      await new Promise((r) => setTimeout(r, 30));
      expect(overlayText().map((line) => line.text)).toEqual([
        'Caught my eye I know it caught yours',
        '译：Caught my eye I know it caught yours',
      ]);
    });

    it('drops the player\'s own timing once a line it drew is found in the file', async () => {
      // Bloomberg's player draws its captions about 10s early (doc/12 §23), so matching a line it
      // drew is only evidence that the file is this video's -- the times still come from the file.
      const body = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nA long enough line to match on\n\n00:00:04.000 --> 00:00:08.000\nAnother long enough line here\n';
      const mine = fakeFeed(['A long enough line to match on']);
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed: mine }] });
      await flush();
      send({ body });
      await flush();
      mine.show('A long enough line to match on');
      play(4.5);
      await new Promise((r) => setTimeout(r, 30));
      // What the file says belongs at 4.5s, not the line the player is still showing.
      expect(translationShown()).toBe('译：Another long enough line here');
    });

    it('will not put one clip\'s caption file over another player on the same page', async () => {
      // A news homepage runs several players and plays through a list, and the file the hook
      // catches names no video. Showing it anyway put one clip's captions over another clip's
      // picture -- text belonging to neither what was on screen nor what was being said. A less
      // precise caption that is about the right clip beats a precise one about the wrong clip.
      document.body.insertAdjacentHTML('beforeend', '<video id="second"></video>');
      const second = document.getElementById('second') as HTMLVideoElement;
      second.getBoundingClientRect = () => RECT;
      const mine = fakeFeed(['On screen now.']);
      const theirs = fakeFeed([]);
      translator({
        translate: echo('译：'),
        settings: settings(),
        pollMs: 10,
        feeds: () => [{ video: video(), feed: mine }, { video: second, feed: theirs }],
      });
      await flush();
      send({});
      await flush();
      play(1.2);
      mine.show('On screen now.');
      await new Promise((r) => setTimeout(r, 30));
      const shown = overlayText().map((line) => line.text);
      expect(shown).toContain('On screen now.');
      expect(shown).not.toContain('First line');
    });

    it('keeps every file the page downloads and uses the one about this clip', async () => {
      // MSN's front page fetches one caption file per video card -- eleven at once. A single slot
      // meant the clip being watched was overwritten by a card further down, leaving nothing to
      // match against, and the captions fell back to mirroring the player: the lag this path
      // exists to avoid (doc/12 §36.5).
      const other = 'WEBVTT\n\n00:00:00.000 --> 00:00:09.000\nSomething from another card\n';
      const ours = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nOn screen right now please\n\n00:00:04.000 --> 00:00:08.000\nAnd what comes after it\n';
      const mine = fakeFeed(['On screen right now please']);
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed: mine }] });
      await flush();
      send({ body: ours });
      send({ body: other });
      await flush();
      mine.show('On screen right now please');
      play(4.5);
      await new Promise((r) => setTimeout(r, 40));
      // The card that arrived afterwards does not displace the clip being watched.
      expect(translationShown()).toBe('译：And what comes after it');
    });

    it('moves on to the next downloaded file when the first one is about another card', async () => {
      const other = 'WEBVTT\n\n00:00:00.000 --> 00:00:09.000\nSomething from another card\n';
      const ours = 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nOn screen right now please\n\n00:00:04.000 --> 00:00:08.000\nAnd what comes after it\n';
      const mine = fakeFeed(['On screen right now please']);
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed: mine }] });
      await flush();
      send({ body: other });
      send({ body: ours });
      await flush();
      mine.show('On screen right now please');
      play(4.5);
      await new Promise((r) => setTimeout(r, 60));
      expect(translationShown()).toBe('译：And what comes after it');
    });

    it('translates from where the viewer is, not from the start of the file', async () => {
      play(4.5);
      const feed = fakeFeed([], { live: true });
      const translate = vi.fn(echo('译：'));
      translator({ translate, settings: settings(), feeds: () => [{ video: video(), feed }] });
      await flush();
      send({});
      await flush();
      expect(translate.mock.calls[0]![0].map((s: { text: string }) => s.text)).toEqual(['Second line', 'First line']);
    });

    it('ignores a caption file that belongs to another video', async () => {
      const feed = fakeFeed([], { live: true });
      const translate = vi.fn(echo('译：'));
      window.history.pushState({}, '', '/watch?v=current0001');
      translator({ translate, settings: settings(), feeds: () => [{ video: video(), feed }] });
      await flush();
      send({ videoId: 'someoneelse' });
      await flush();
      expect(translate).not.toHaveBeenCalled();
      window.history.pushState({}, '', '/');
    });

    it('shows nothing while an advertisement plays in the same video, and again when it is over', async () => {
      document.body.insertAdjacentHTML('beforeend', '<div class="html5-video-player"></div>');
      const player = document.querySelector('.html5-video-player')!;
      const feed = fakeFeed([], { live: true });
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed }] });
      await flush();
      send({});
      await flush();
      play(1.2);
      await new Promise((r) => setTimeout(r, 30));
      expect(translationShown()).toBe('译：First line');

      player.classList.add('ad-showing');
      await new Promise((r) => setTimeout(r, 30));
      expect(overlayText()).toEqual([]);

      player.classList.remove('ad-showing');
      await new Promise((r) => setTimeout(r, 30));
      expect(translationShown()).toBe('译：First line');
    });

    it('on the phone site, shows nothing until its captions button is on, and follows it', async () => {
      document.body.insertAdjacentHTML('beforeend', '<button class="ytmClosedCaptioningButtonButton" aria-pressed="false"></button>');
      const cc = document.querySelector('.ytmClosedCaptioningButtonButton')!;
      const feed = fakeFeed([], { live: true });
      translator({ translate: echo('译：'), settings: settings(), pollMs: 10, feeds: () => [{ video: video(), feed }] });
      await flush();
      send({});
      await flush();
      play(1.2);
      await new Promise((r) => setTimeout(r, 30));
      expect(overlayText()).toEqual([]);

      cc.setAttribute('aria-pressed', 'true');
      await new Promise((r) => setTimeout(r, 30));
      expect(translationShown()).toBe('译：First line');
    });

    it('hides the caption windows of the player by selector, so one built anew never shows', async () => {
      const feed = fakeFeed([], { live: true });
      translator({ translate: echo('译：'), settings: settings(), feeds: () => [{ video: video(), feed }] });
      await flush();
      const css = document.getElementById('yilin-subtitle-style')!.textContent!;
      expect(css).toMatch(/:root\[data-yilin-hide-captions\]\s+:is\([^)]*\.ytp-caption-window-container[^)]*\)\s*{\s*visibility:\s*hidden/);
      expect(document.documentElement.hasAttribute('data-yilin-hide-captions')).toBe(true);
      // The page itself must never carry the attribute that hides what it is on, or everything goes black.
      expect(document.documentElement.hasAttribute('data-yilin-captions-off')).toBe(false);
    });

    it('asks for the hook, and for the file again when captions were already on', async () => {
      document.body.insertAdjacentHTML('beforeend', '<button class="ytp-subtitles-button" aria-pressed="true"></button>');
      const button = document.querySelector<HTMLButtonElement>('.ytp-subtitles-button')!;
      const clicks = vi.fn();
      button.addEventListener('click', clicks);
      const injectHook = vi.fn();
      vi.useFakeTimers();
      try {
        translator({ translate: echo('译：'), settings: settings(), injectHook, feeds: () => [{ video: video(), feed: fakeFeed([], { live: true }) }] });
        expect(injectHook).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1200);
        expect(clicks).toHaveBeenCalledTimes(2); // off, then on
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('hides the caption element the player builds anew, instead of showing its own caption next to ours', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div class="captions-a"></div>');
    const first = document.querySelector('.captions-a')!;
    const feeds = [fakeFeed([], { live: true, host: first })];
    const release = vi.fn();
    feeds[0]!.release = release;
    let call = 0;
    translator({ translate: echo('译：'), settings: settings(), settleMs: 20, feeds: () => (call++ === 0 ? [{ video: video(), feed: feeds[0]! }] : feeds.slice(1).map((feed) => ({ video: video(), feed }))) });
    await flush();

    // The player swaps its caption element, as YouTube does after an advertisement.
    first.remove();
    document.body.insertAdjacentHTML('beforeend', '<div class="captions-b"></div>');
    const second = fakeFeed([], { live: true, host: document.querySelector('.captions-b')! });
    feeds.push(second);
    await new Promise((r) => setTimeout(r, 200));
    expect(release).toHaveBeenCalledTimes(1);

    // The new feed is the one followed now.
    second.show('after the ad');
    await new Promise((r) => setTimeout(r, 40));
    expect(document.querySelector('[data-yilin="subtitle"]')).not.toBeNull();
  });

  it('knows whether a video has subtitles to read, before any translating starts', () => {
    const subs = new SubtitleTranslator(document, { translate: echo('译：'), settings: settings() });
    expect(subs.hasSource(video())).toBe(false);

    // A player keeps a caption element whether or not the video has captions: empty proves nothing.
    document.body.innerHTML = '<div class="player"><video></video><div class="vjs-text-track-display"></div></div>';
    expect(subs.hasSource(video())).toBe(false);

    // Once it has shown text, it is a source, and stays one while the line is between captions.
    document.querySelector('.vjs-text-track-display')!.textContent = 'A line of caption';
    expect(subs.hasSource(video())).toBe(true);
    document.querySelector('.vjs-text-track-display')!.textContent = '';
    expect(subs.hasSource(video())).toBe(true);
  });

  it('waits for an automatic caption to stop growing, then translates that sentence once', async () => {
    // YouTube rewrites the line on every word. Translating each rewrite would spend the quota on
    // fragments and flash a new translation per word.
    const feed = fakeFeed([], { live: true });
    const translate = vi.fn(echo('译：'));
    translator({ translate, settings: settings(), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('that were');
    feed.show('that were pretty much');
    feed.show('that were pretty much like our age');
    // The original is held back until its translation is ready, so the two appear together.
    expect(overlayText()).toEqual([]);
    expect(translate).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 40));
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0]![0]).toEqual([{ id: 'sub-0', text: 'that were pretty much like our age' }]);
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'that were pretty much like our age' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation', text: '译：that were pretty much like our age' },
    ]);
  });

  it('keeps the last translation on screen while the next sentence is still being spoken', async () => {
    const feed = fakeFeed([], { live: true });
    translator({ translate: echo('译：'), settings: settings(), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('first sentence');
    await new Promise((r) => setTimeout(r, 40));
    expect(translationShown()).toBe('译：first sentence');

    // A new sentence starts: its translation is not ready, and the previous one stays rather than
    // leaving the viewer with a blank line that flickers back.
    feed.show('second');
    expect(translationShown()).toBe('译：first sentence');
    await new Promise((r) => setTimeout(r, 40));
    expect(translationShown()).toBe('译：second');
  });

  it('does not wait for a player that writes a whole cue at a time', async () => {
    // Waiting for the line to stop growing is only right for captions written word by word. A
    // player that replaces the whole line at each cue hands over a finished sentence, and waiting
    // on it adds up to MAX_WAIT_MS of lag before the engine's own round trip even starts.
    const feed = fakeFeed([], { live: true });
    const translate = vi.fn(echo('译：'));
    translator({ translate, settings: settings(), settleMs: 500, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('a whole sentence at once');
    await flush();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translationShown()).toBe('译：a whole sentence at once');

    // The next cue replaces it, again without waiting.
    feed.show('and the next one');
    await flush();
    expect(translationShown()).toBe('译：and the next one');

    // But a line that GROWS is still left to settle: this is the word-by-word case, where
    // translating each revision would spend the quota on fragments and flash once per word.
    feed.show('and the next one plus');
    await flush();
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('bounds how many live requests are on the wire, and sends only the newest once one frees up', async () => {
    // Unbounded, a long clip piled stale requests on the wire and the newest queued behind them.
    // Serialised to one, a sentence had to wait for the previous ANSWER before its own request even
    // started, which is worse -- its translation landed two round trips after it was spoken. A small
    // limit keeps the newest sentence starting at once while still bounding the queue.
    const feed = fakeFeed([], { live: true });
    const asked: string[] = [];
    const slow = async (segments: { id: string; text: string }[]) => {
      asked.push(segments.map((s) => s.text).join('|'));
      await new Promise((r) => setTimeout(r, 300));
      return segments.map((s) => ({ id: s.id, ok: true as const, text: `译：${s.text}` }));
    };
    translator({ translate: slow, settings: settings(), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    // The first three settle in quick succession: each goes out at once, none waits on the others.
    for (const line of ['one', 'two', 'three']) {
      feed.show(line);
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(asked).toEqual(['one', 'two', 'three']);

    // The fourth and fifth find every slot taken, so they wait -- and the fourth is dropped rather
    // than queued behind, since it is off screen before its answer could arrive.
    feed.show('four');
    await new Promise((r) => setTimeout(r, 40));
    feed.show('five');
    await new Promise((r) => setTimeout(r, 40));
    expect(asked).toEqual(['one', 'two', 'three']);

    await new Promise((r) => setTimeout(r, 250));
    expect(asked).toEqual(['one', 'two', 'three', 'five']);
    await new Promise((r) => setTimeout(r, 350));
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'five' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation', text: '译：five' },
    ]);
  });

  it('puts a live sentence up as it is spoken, with the seat for its translation already reserved', async () => {
    // Holding the original back until the translation arrived made the two appear together, but it
    // put BOTH languages a round trip behind the voice and ate the time a short sentence had on
    // screen. The original goes up at once instead, and the row the translation will fill is
    // already there, so nothing jumps or resizes when it lands a moment later.
    const feed = fakeFeed([], { live: true });
    const slow = async (segments: { id: string; text: string }[]) => {
      await new Promise((r) => setTimeout(r, 150));
      return segments.map((s) => ({ id: s.id, ok: true as const, text: `译：${s.text}` }));
    };
    translator({ translate: slow, settings: settings(), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('they never told us');
    await new Promise((r) => setTimeout(r, 60));
    // The original is up with the voice; the translation's row is there but blank (one nbsp), so
    // the block is already its final height.
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'they never told us' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation yilin-subtitle-pending', text: ' ' },
    ]);

    await new Promise((r) => setTimeout(r, 150));
    // Same two rows, the reserved one now filled: no row appeared or disappeared.
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'they never told us' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation', text: '译：they never told us' },
    ]);
  });

  it('keeps the reserved row blank rather than empty when the translation never arrives', async () => {
    // A failed or hanging request must not move the subtitles around either: the original stays
    // where it was drawn, with the blank row still under it.
    const feed = fakeFeed([], { live: true });
    const never = () => new Promise<never>(() => {});
    translator({ translate: never, settings: settings(), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('they never told us');
    await new Promise((r) => setTimeout(r, 60));
    expect(overlayText()).toEqual([
      { cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'they never told us' },
      { cls: 'yilin-subtitle-line yilin-subtitle-translation yilin-subtitle-pending', text: ' ' },
    ]);
  });

  it('reserves nothing when only the translation is shown, so no blank bar hangs over the picture', async () => {
    const feed = fakeFeed([], { live: true });
    const never = () => new Promise<never>(() => {});
    translator({ translate: never, settings: settings({ displayMode: 'translation' }), settleMs: 20, feeds: () => [{ video: video(), feed }] });
    await flush();

    feed.show('they never told us');
    await new Promise((r) => setTimeout(r, 60));
    expect(document.querySelector('[data-yilin="subtitle"]')).toBeNull();
  });

  it('translates a line as it appears when the player reveals only the current one', async () => {
    const feed = fakeFeed([]);
    const translate = vi.fn(echo('译：'));
    translator({ translate, settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    expect(translate).not.toHaveBeenCalled();

    feed.show('They never told us.');
    await flush();
    expect(translationShown()).toBe('译：They never told us.');

    // The same line again (a repeated name, a loop) is drawn from the cache.
    feed.show('Hello');
    await flush();
    feed.show('They never told us.');
    await flush();
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('ignores a player too small to be watched, such as a thumbnail playing under the pointer', async () => {
    const feed = fakeFeed(['A line.']);
    video().getBoundingClientRect = () => ({ ...RECT, width: 180 }) as DOMRect;
    translator({ translate: echo('x'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('A line.');
    // Drawing against a 180 px box once produced a column one word wide down the side of the page.
    expect(document.querySelector('[data-yilin="subtitle"]')).toBeNull();
  });

  it('shows only the translation in translation-only mode, and drops stale text when the language changes', async () => {
    const feed = fakeFeed(['One line.']);
    let mark = 'zh';
    const subs = translator({
      translate: async (segments) => segments.map((s) => ({ id: s.id, ok: true as const, text: `${mark}:${s.text}` })),
      settings: settings({ displayMode: 'translation' }),
      feeds: () => [{ video: video(), feed }],
    });

    await flush();
    feed.show('One line.');
    expect(overlayText()).toEqual([{ cls: 'yilin-subtitle-line yilin-subtitle-translation', text: 'zh:One line.' }]);

    mark = 'ja';
    subs.updateSettings(settings({ displayMode: 'translation', targetLang: 'ja' }));
    await flush();
    feed.show('One line.');
    expect(overlayText()).toEqual([{ cls: 'yilin-subtitle-line yilin-subtitle-translation', text: 'ja:One line.' }]);
  });

  it('a failed line leaves the original on screen instead of a gap', async () => {
    const feed = fakeFeed(['Untranslatable.']);
    translator({
      translate: async (segments) => segments.map((s) => ({ id: s.id, ok: false as const, error: 'NETWORK' as const })),
      settings: settings(),
      feeds: () => [{ video: video(), feed }],
    });
    await flush();
    feed.show('Untranslatable.');
    await flush();
    expect(overlayText()).toEqual([{ cls: 'yilin-subtitle-line yilin-subtitle-source', text: 'Untranslatable.' }]);
  });

  it('stacks the original above its translation instead of letting them sit side by side', async () => {
    const feed = fakeFeed(['Short one.']);
    translator({ translate: echo('短'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Short one.');
    expect(document.querySelectorAll('[data-yilin="subtitle"] p')).toHaveLength(2);
    const css = document.getElementById('yilin-subtitle-style')!.textContent!;
    expect(css).toMatch(/\.yilin-subtitle-line\s*{[^}]*display:\s*block/);
    expect(css).toMatch(/\.yilin-subtitle-line\s*{[^}]*margin:\s*3px auto 0/);
  });

  it('paints the original on the same background as the translation', async () => {
    const feed = fakeFeed(['A line.']);
    translator({ translate: echo('一行'), settings: settings({ subtitleBackground: '#1f8a70' }), feeds: () => [{ video: video(), feed }] });
    await flush();
    expect(document.getElementById('yilin-subtitle-colour')!.textContent).toMatch(
      /\.yilin-subtitle \.yilin-subtitle-source,\s*\.yilin-subtitle \.yilin-subtitle-translation\s*{[^}]*background: #1f8a70/,
    );
  });

  it('paints the translation in the chosen colours and repaints when they change', async () => {
    const feed = fakeFeed(['A line.']);
    const subs = translator({
      translate: echo('一行'),
      settings: settings({ subtitleColor: '#ffffff', subtitleBackground: '#1f8a70' }),
      feeds: () => [{ video: video(), feed }],
    });
    await flush();
    const colours = () => document.getElementById('yilin-subtitle-colour')!.textContent!;
    expect(colours()).toContain('background: #1f8a70');
    expect(colours()).toContain('color: #ffffff');

    subs.updateSettings(settings({ subtitleColor: '#101010', subtitleBackground: '#ffd400' }));
    expect(colours()).toContain('background: #ffd400');
    expect(colours()).toContain('color: #101010');
    subs.stop();
    expect(document.getElementById('yilin-subtitle-colour')).toBeNull();
  });

  it('moves the whole block when dragged, and remembers where it was put', async () => {
    const feed = fakeFeed(['Drag me.']);
    const saved: { x: number; y: number }[] = [];
    const subs = translator({
      translate: echo('拖我'),
      settings: settings(),
      feeds: () => [{ video: video(), feed }],
      // A fraction of the picture, not a pixel count: the same spot has to mean the same thing
      // over a 350px article embed and full-screen.
      offset: { x: 0.1, y: -0.05 },
      onOffsetChange: (offset) => saved.push(offset),
    });
    await flush();
    feed.show('Drag me.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;
    // Starts at the saved offset, not at the default spot.
    expect(overlay.style.left).toBe(`${100 + 640 * 0.1}px`);
    expect(overlay.style.top).toBe(`${50 + 360 * (0.74 - 0.05)}px`);

    const press = (type: string, x: number, y: number) =>
      overlay.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId: 1, clientX: x, clientY: y }));
    press('pointerdown', 200, 200);
    press('pointermove', 230, 180);
    const movedX = 0.1 + 30 / 640;
    const movedY = -0.05 - 20 / 360;
    expect(overlay.style.left).toBe(`${100 + 640 * movedX}px`);
    expect(overlay.style.top).toBe(`${50 + 360 * (0.74 + movedY)}px`);
    press('pointerup', 230, 180);
    expect(saved).toEqual([{ x: movedX, y: movedY }]);

    subs.resetPosition();
    expect(overlay.style.left).toBe('100px');
    expect(saved.at(-1)).toEqual({ x: 0, y: 0 });
  });

  it('stays draggable under a player that swallows the press in the capture phase', async () => {
    // Real bug (MSN, fullscreen, 2026-12-05): the captions showed but could not be dragged. A video
    // player watches for presses of its own -- play/pause, show the controls -- and one that
    // registers a capture-phase listener on `document` runs before anything bound to the overlay,
    // so a stopPropagation() there left the drag handlers never called. Window capture runs first.
    const swallowed: string[] = [];
    const swallow = (event: Event) => {
      swallowed.push(event.type);
      event.stopPropagation();
    };
    document.addEventListener('pointerdown', swallow, true);
    document.addEventListener('pointermove', swallow, true);
    try {
      const feed = fakeFeed(['Drag me.']);
      translator({ translate: echo('拖我'), settings: settings(), feeds: () => [{ video: video(), feed }] });
      await flush();
      feed.show('Drag me.');
      const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;
      const press = (type: string, x: number, y: number) =>
        overlay.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId: 1, clientX: x, clientY: y }));
      press('pointerdown', 200, 200);
      press('pointermove', 230, 180);
      // The player's listener really is in the path -- without that this test would pass either
      // way. It sees only the move: our own handler takes the press away from it on purpose, so
      // the player cannot also read the drag as a play/pause tap.
      expect(swallowed).toEqual(['pointermove']);
      expect(overlay.style.left).toBe(`${100 + 640 * (30 / 640)}px`);
      expect(overlay.style.top).toBe(`${50 + 360 * (0.74 - 20 / 360)}px`);
    } finally {
      document.removeEventListener('pointerdown', swallow, true);
      document.removeEventListener('pointermove', swallow, true);
    }
  });

  it('drags from where the captions are drawn when the top layer takes no pointer events', async () => {
    // Real bug (MSN, fullscreen, 2026-12-05). In the top layer the captions are drawn over the
    // fullscreen video and take no pointer events at all: measured live, a press in the middle of
    // the overlay's own box reported the <video> underneath as the target, with the overlay nowhere
    // in the composed path -- true both with the overlay in <body> and with it inside the
    // fullscreen element's subtree. For this player, painted-above and hit-testable are mutually
    // exclusive, so in the top layer the press is matched against the overlay's box instead.
    const popover = fakePopover();
    const feed = fakeFeed(['Drag me.']);
    translator({ translate: echo('拖我'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Drag me.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;

    const v = video();
    const shell = document.createElement('div');
    shell.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
    document.body.append(shell);
    shell.attachShadow({ mode: 'open' }).append(v);
    // Where place() draws it: the full picture width, just above the player's control bar.
    overlay.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 1080 * 0.74, width: 1920, height: 80, right: 1920, bottom: 1080 * 0.74 + 80 }) as DOMRect;

    try {
      Object.defineProperty(document, 'fullscreenElement', { value: shell, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(popover.isOpen(overlay)).toBe(true);

      // Dispatched on the <video>, exactly as the browser reports it: the overlay is not in the
      // path at all, only the coordinates say the press landed on the captions.
      const press = (type: string, x: number, y: number) =>
        v.dispatchEvent(Object.assign(new Event(type, { bubbles: true, composed: true, cancelable: true }), { pointerId: 7, clientX: x, clientY: y }));
      press('pointerdown', 900, 1080 * 0.74 + 40);
      press('pointermove', 960, 1080 * 0.74 + 90);
      expect(overlay.style.left).toBe(`${1920 * (60 / 1920)}px`);
      expect(overlay.style.top).toBe(`${1080 * (0.74 + 50 / 1080)}px`);

      // Outside the box it is the player's press, not ours: the viewer is clicking the picture.
      press('pointerup', 960, 1080 * 0.74 + 90);
      const before = overlay.style.left;
      press('pointerdown', 900, 100);
      press('pointermove', 400, 100);
      expect(overlay.style.left).toBe(before);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      popover.restore();
    }
  });

  it('sizes and places the captions from the picture when the player goes fullscreen', async () => {
    // The regression this pins: players fullscreen a container and leave the <video> box at its
    // windowed size (Bloomberg's reads ~300px with the video filling the screen). Measuring that
    // box gave article-embed sizes on a 1920px picture, so fullscreen captions stayed tiny.
    const feed = fakeFeed(['Full screen.']);
    translator({ translate: echo('全屏'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Full screen.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;
    expect(overlay.style.getPropertyValue('--yilin-cap')).toBe(`${15 + (640 - 350) * 0.0131}px`);

    const shell = document.createElement('div');
    shell.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
    document.body.append(shell);
    // The player fullscreens its container with the <video> inside it, and leaves that box at its
    // windowed size -- which is exactly why the container has to be what gets measured.
    shell.append(video());
    Object.defineProperty(document, 'fullscreenElement', { value: shell, configurable: true });
    document.dispatchEvent(new Event('fullscreenchange'));
    try {
      // 3% of the picture, not of the stale <video> box -- and the ceiling leaves room to get there.
      expect(overlay.style.getPropertyValue('--yilin-cap')).toBe(`${15 + (1920 - 350) * 0.0131}px`);
      expect(overlay.style.width).toBe('1920px');
      // Only the fullscreen element's subtree is drawn, so the overlay has to move in there.
      expect(overlay.parentElement).toBe(shell);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });

  it('outranks the player\'s own CSS, which in fullscreen applies to our overlay', async () => {
    // The bug this pins: fullscreen forces the overlay inside the player (only the fullscreen
    // element's subtree is drawn), so the player's stylesheet starts matching it. Bloomberg's
    // video.js has a descendant rule that beat a single-class selector and rendered the captions at
    // 12px while --yilin-cap correctly read 35.67px. A computed size is worth nothing if the
    // cascade throws it away, so the selector is two classes deep and the declaration !important.
    const feed = fakeFeed(['Cascade.']);
    translator({ translate: echo('层叠'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Cascade.');
    const sheet = document.getElementById('yilin-subtitle-style')!.textContent!;
    expect(sheet).toMatch(/\.yilin-subtitle \.yilin-subtitle-line\s*\{[^}]*font-size:[^;]*!important/);
    expect(sheet).toMatch(/\.yilin-subtitle \.yilin-subtitle-source\s*\{[^}]*font-size:[^;]*!important/);
    // Everything that decides how the caption reads, not only its size: a player rule for any one
    // of these would distort the block just as effectively.
    for (const property of ['display', 'max-width', 'padding', 'line-height', 'font-family']) {
      expect(sheet, property).toMatch(new RegExp(`${property}:[^;]*!important`));
    }
    // The cascade itself is not checked here: jsdom resolves neither var() nor !important ordering
    // in getComputedStyle, so a live assertion would pass against the broken sheet too.
  });

  it('forces its own compositor layer, which a hardware-decoded <video> otherwise paints over (real bug: MSN, 2026-12-04)', async () => {
    // Confirmed live with elementFromPoint() at the caption's own on-screen coordinates: MSN's
    // video.js <video class="vjs-tech"> painted on top of the overlay despite its z-index being
    // astronomically higher -- a known Chrome quirk where a hardware-decoded <video> can bypass
    // normal document paint order unless the sibling drawing over it has a compositor layer of its
    // own. jsdom cannot exercise real compositing, so this only pins the rule existing, not the pixels.
    const feed = fakeFeed(['Layered.']);
    translator({ translate: echo('分层'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Layered.');
    const sheet = document.getElementById('yilin-subtitle-style')!.textContent!;
    expect(sheet).toMatch(/\.yilin-subtitle\s*\{[^}]*transform:\s*translateZ\(0\)[^;]*!important/);
  });

  it('draws only the fullscreen player, not every player on the page', async () => {
    // A news page runs several players at once. Fullscreen moves every drawn overlay into the
    // fullscreen element, and each one measures that same element, so they all land in one spot --
    // two sets of captions on top of each other, from different videos.
    document.body.insertAdjacentHTML('beforeend', '<video id="other"></video>');
    const other = document.getElementById('other') as HTMLVideoElement;
    other.getBoundingClientRect = () => ({ ...RECT, top: 900 }) as DOMRect;
    const mine = fakeFeed(['Mine.']);
    const theirs = fakeFeed(['Theirs.']);
    translator({ translate: echo('译'), settings: settings(), feeds: () => [{ video: video(), feed: mine }, { video: other, feed: theirs }] });
    await flush();
    mine.show('Mine.');
    theirs.show('Theirs.');
    expect(document.querySelectorAll('[data-yilin="subtitle"]')).toHaveLength(2);

    const shell = document.createElement('div');
    shell.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
    document.body.append(shell);
    shell.append(video());
    Object.defineProperty(document, 'fullscreenElement', { value: shell, configurable: true });
    document.dispatchEvent(new Event('fullscreenchange'));
    try {
      expect(document.querySelectorAll('[data-yilin="subtitle"]')).toHaveLength(1);
      expect(document.querySelector('[data-yilin="subtitle"]')!.parentElement).toBe(shell);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });

  it('draws the overlay inside a shadow-host fullscreen element instead of losing it (real bug: MSN, 2026-12-04)', async () => {
    // MSN's player fullscreens a custom element (<VIDEO-CARD>) two shadow levels above the <video>
    // (<VIDEO-CARD> -> its shadow root -> <CONTENT-VIDEO-PLAYER> -> its own shadow root -> <video>).
    // Confirmed live against MSN's own devtools console, this broke two separate things at once:
    // (1) `Element.contains()` does not cross into a shadow root at all, even one level -- a host
    // does not "contain" its own shadow-root children by this check, let alone a grandchild two
    // shadow boundaries down -- so the existing `fullscreenElement.contains(video)` guard always
    // read false here and removed the overlay before place() drew anything; (2) even past that, the
    // fullscreen element only paints its own shadow tree, so a plain light-DOM append() to it is
    // never drawn (present in the DOM, 0x0 on screen).
    const feed = fakeFeed(['Shadow fullscreen.']);
    translator({ translate: echo('影子全屏'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Shadow fullscreen.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;

    const outerHost = document.createElement('div');
    outerHost.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
    document.body.append(outerHost);
    const outerRoot = outerHost.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('div');
    outerRoot.append(innerHost);
    const innerRoot = innerHost.attachShadow({ mode: 'open' });
    innerRoot.append(video());

    Object.defineProperty(document, 'fullscreenElement', { value: outerHost, configurable: true });
    document.dispatchEvent(new Event('fullscreenchange'));
    try {
      expect(overlay.getRootNode()).toBe(outerRoot);
      expect(overlay.parentNode).toBe(outerRoot);
      // picture() has the exact same containment check (and the exact same bug, separately) to decide
      // whether to measure the fullscreen element's own box instead of the <video>'s stale windowed
      // one (640px, see RECT) -- without it this reads 15px (sized off 640px), not the 1920px picture.
      expect(overlay.style.getPropertyValue('--yilin-cap')).toBe(`${15 + (1920 - 350) * 0.0131}px`);
      // The sheet must follow it in -- a shadow root sees neither <head>'s styles nor another root's.
      expect(outerRoot.querySelector('#yilin-subtitle-style')).not.toBeNull();
      expect(outerRoot.querySelector('#yilin-subtitle-colour')).not.toBeNull();
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });

  it('draws the overlay beside the video, not inside it, when the player fullscreens the <video> itself', async () => {
    // A <video> element cannot render arbitrary children (no slot of its own) any more than an
    // un-slotted shadow host can -- a player whose fullscreen target is the <video> tag itself would
    // otherwise swallow the overlay the same way the shadow-host case above does.
    const feed = fakeFeed(['Video is fullscreen.']);
    translator({ translate: echo('视频全屏'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Video is fullscreen.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;

    // A wrapper distinct from <body>, so the assertion below cannot pass by the overlay simply
    // staying where it already was.
    const wrapper = document.createElement('div');
    document.body.append(wrapper);
    wrapper.append(video());
    Object.defineProperty(document, 'fullscreenElement', { value: video(), configurable: true });
    document.dispatchEvent(new Event('fullscreenchange'));
    try {
      expect(overlay.parentNode).toBe(wrapper);
      expect(overlay.parentNode).not.toBe(video());
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });

  it('puts the overlay in the top layer in fullscreen, where a hardware-decoded video cannot paint over it', async () => {
    // The MSN bug that none of the fixes above reached: inside the player's subtree every DOM-side
    // fact about the overlay was already correct (right shadow root, right box, z-index 2147483000)
    // and the hardware-decoded <video> still painted on top of it -- a Chrome compositing behaviour
    // that no z-index or own-compositor-layer trick within the same stacking context resolves
    // (translateZ(0) on the overlay and a filter on the <video> were both tried live, neither
    // worked). The top layer is drawn above the fullscreen element and is not in that contest, so
    // the overlay stays in <body> and gets there as a manual popover instead.
    const popover = fakePopover();
    const feed = fakeFeed(['Top layer.']);
    translator({ translate: echo('顶层'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('Top layer.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;

    const v = video();
    const shell = document.createElement('div');
    shell.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
    document.body.append(shell);
    const shellRoot = shell.attachShadow({ mode: 'open' });
    shellRoot.append(v);

    try {
      Object.defineProperty(document, 'fullscreenElement', { value: shell, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      // Both halves, and neither alone is enough: the top layer gets it PAINTED above the video,
      // and staying under the fullscreen element gets it HIT-TESTED (Chrome scopes hit testing to
      // that subtree -- parked in <body> it painted fine and took no pointer events at all).
      expect(overlay.parentNode).toBe(shellRoot);
      expect(overlay.getAttribute('popover')).toBe('manual');
      expect(popover.isOpen(overlay)).toBe(true);
      // A top-layer element's containing block is the viewport however deep its parent sits, so it
      // keeps plain viewport coordinates instead of being offset against the fullscreen element.
      expect(overlay.style.position).toBe('fixed');
      // The picture starts at the viewport origin, so an overlay offset against the fullscreen
      // element's own box would be the same here -- `top` is what it must not be subtracting.
      expect(overlay.style.top).toBe(`${1080 * 0.74}px`);
      expect(overlay.style.getPropertyValue('--yilin-cap')).toBe(`${15 + (1920 - 350) * 0.0131}px`);

      // Top-layer entries stack in the order they were opened, so an entry left over from an earlier
      // fullscreen session would sit UNDER the new fullscreen element: it has to be re-opened.
      const second = document.createElement('div');
      second.getBoundingClientRect = () => ({ ...RECT, left: 0, top: 0, width: 1920, height: 1080 }) as DOMRect;
      document.body.append(second);
      second.attachShadow({ mode: 'open' }).append(v);
      popover.reopens.length = 0;
      Object.defineProperty(document, 'fullscreenElement', { value: second, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(popover.reopens).toEqual(['hide', 'show']);

      // Leaving fullscreen takes it back out, so it is not drawn above the rest of the page.
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(overlay.hasAttribute('popover')).toBe(false);
      expect(popover.isOpen(overlay)).toBe(false);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
      popover.restore();
    }
  });

  it('ignores a drag position saved as pixels by an older version', async () => {
    const feed = fakeFeed(['Old save.']);
    // 10 and -20 were pixels; read as fractions they would put the captions off the picture.
    translator({ translate: echo('旧'), settings: settings(), feeds: () => [{ video: video(), feed }], offset: { x: 10, y: -20 } });
    await flush();
    feed.show('Old save.');
    const overlay = document.querySelector('[data-yilin="subtitle"]') as HTMLElement;
    expect(overlay.style.left).toBe('100px');
    expect(overlay.style.top).toBe(`${50 + 360 * 0.74}px`);
  });

  it('stopping removes the overlay, the style and the hold on the player', async () => {
    const feed = fakeFeed(['A line.']);
    const subs = translator({ translate: echo('x'), settings: settings(), feeds: () => [{ video: video(), feed }] });
    await flush();
    feed.show('A line.');
    expect(document.getElementById('yilin-subtitle-style')).not.toBeNull();

    subs.stop();
    expect(document.querySelector('[data-yilin="subtitle"]')).toBeNull();
    expect(document.getElementById('yilin-subtitle-style')).toBeNull();
    expect(feed.released).toBe(true);
    expect(subs.inspect().videos).toBe(0);
  });

  it('finds a player and hides its own captions when both live inside a shadow root (real bug: MSN video.js embeds, 2026-12-04)', async () => {
    // Real failure: a video.js embed's <video> and its ".vjs-text-track-display" caption container
    // were both inside an open shadow root. `document.querySelectorAll('video')` alone never sees
    // them -- findFeeds() found no player at all, so the video was never translated.
    const host = document.createElement('div');
    document.body.append(host);
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<div class="player"><video></video><div class="vjs-text-track-display">Hello there</div></div>';
    const shadowVideo = sr.querySelector('video') as HTMLVideoElement;
    shadowVideo.getBoundingClientRect = () => RECT;

    const subs = translator({ translate: echo('译：'), settings: settings() });
    await flush();

    expect(subs.inspect()).toMatchObject({ videos: 1 });
    const capHost = sr.querySelector('.vjs-text-track-display')!;
    expect(capHost.hasAttribute(CAPTIONS_OFF_ATTR)).toBe(true);
    // The hiding rule lives in a document <head> stylesheet, which shadow encapsulation keeps out of
    // the shadow root; without a copy inside it, the attribute above does nothing and the player's
    // own English captions keep showing next to ours.
    const shadowStyle = sr.querySelector('style');
    expect(shadowStyle?.textContent).toContain(CAPTIONS_OFF_ATTR);
  });

  it('rescans when a player is swapped in entirely inside a shadow root, not only when the light DOM changes (real bug: MSN vertical video feed, 2026-12-04)', async () => {
    // Real failure: "sometimes it translates, sometimes it doesn't" scrolling between clips in MSN's
    // vertical video feed. The rescan that finds newly-mounted players is a MutationObserver on the
    // document; shadow DOM does not forward its own childList changes to an observer outside it, so a
    // clip swapped in entirely inside a shadow root (new <video>, new caption container) never
    // triggered a rescan at all -- it only worked when some unrelated light-DOM mutation happened to.
    const host = document.createElement('div');
    document.body.append(host);
    const sr = host.attachShadow({ mode: 'open' });
    // Empty at first: the only shadow root look() can see when the translator starts.
    sr.innerHTML = '<div class="player"></div>';

    const subs = translator({ translate: echo('译：'), settings: settings() });
    await flush();
    expect(subs.inspect().videos).toBe(0);

    // The clip is swapped in without ever touching anything outside the shadow root.
    sr.querySelector('.player')!.innerHTML = '<video></video><div class="vjs-text-track-display">Hello there</div>';
    const shadowVideo = sr.querySelector('video') as HTMLVideoElement;
    shadowVideo.getBoundingClientRect = () => RECT;
    await new Promise((r) => setTimeout(r, 200));

    expect(subs.inspect()).toMatchObject({ videos: 1 });
  });

  it('coalesces a burst of unrelated document mutations into one rescan instead of one per mutation (real regression, 2026-12-04)', async () => {
    // Real regression: the shadow-root fix above makes every rescan walk the whole light DOM looking
    // for shadow roots. A live page (Bloomberg) mutates constantly on its own (a ticking clock, a live
    // counter) with nothing to do with the player, and doing that walk on every single one of those
    // visibly slowed live subtitle translation down -- caught right after the fix above shipped.
    const feeds = vi.fn(() => []);
    translator({ translate: echo('译：'), settings: settings(), feeds });
    feeds.mockClear(); // only the mutation storm below should be counted

    for (let i = 0; i < 20; i++) document.body.insertAdjacentHTML('beforeend', `<span>tick ${i}</span>`);
    await new Promise((r) => setTimeout(r, 20));
    expect(feeds).not.toHaveBeenCalled(); // still settling

    await new Promise((r) => setTimeout(r, 200));
    expect(feeds).toHaveBeenCalledTimes(1);
  });
});

describe('reading a player', () => {
  it('loads a text track without letting the browser draw it, and restores it afterwards', () => {
    const track = {
      mode: 'showing',
      kind: 'subtitles',
      cues: [{ text: 'First line' }, { text: '  Second   line\n' }],
      activeCues: [{ text: 'First line' }],
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as TextTrack;

    const feed = trackFeed(track);
    expect(track.mode).toBe('hidden');
    // Line breaks inside a cue are joined: the translator gets one sentence, not two fragments.
    expect(feed.all()).toEqual(['First line', 'Second line']);
    expect(feed.active()).toEqual(['First line']);
    // A VOD's whole caption file is known up front and every cue is final -- never treated as one
    // that needs to settle before it is worth translating.
    expect(feed.live).toBe(false);
    feed.release();
    expect(track.mode).toBe('showing');
  });

  it('treats a real text track on a live stream the same as captions a player draws itself (real report, 2026-11-23)', () => {
    // Bloomberg (and other live-news players) keep a hidden kind="subtitles" track permanently
    // attached to a live video and feed it cues from their own live captioning/ASR, independent of
    // whatever the player's own "CC" button shows -- the report was translated captions showing up
    // on a stream whose visible CC toggle looked off, with no speech recognition of our own to have
    // produced them. Without `live: true` those cues went through the "translate once, from an
    // already-complete file" path, re-requesting a translation for every ASR micro-revision and
    // blanking the overlay on every brief gap between cues.
    const track = {
      mode: 'disabled', kind: 'subtitles', cues: [{ text: 'partial wor' }], activeCues: [{ text: 'partial wor' }],
      addEventListener: () => {}, removeEventListener: () => {},
    } as unknown as TextTrack;
    const liveVideo = { duration: Infinity } as HTMLVideoElement;
    expect(trackFeed(track, liveVideo).live).toBe(true);
    // Infinity is the common case, but the HTML spec also leaves duration NaN before metadata loads.
    expect(trackFeed(track, { duration: NaN } as HTMLVideoElement).live).toBe(true);
    // A VOD with a known length is unaffected even when `video` is passed through.
    expect(trackFeed(track, { duration: 600 } as HTMLVideoElement).live).toBe(false);
  });

  it('reads captions a player draws itself, hides its own line, and reacts when it changes', async () => {
    document.body.innerHTML = '<div class="player"><div class="vjs-text-track-display"><div>Hello there</div></div></div>';
    const host = document.querySelector('.vjs-text-track-display')!;
    const feed = domFeed(host);
    const seen: string[][] = [];
    const off = feed.onChange(() => seen.push(feed.active()));
    expect(feed.active()).toEqual(['Hello there']);
    // The player's own caption is hidden, or the viewer sees the original twice.
    expect(host.hasAttribute(CAPTIONS_OFF_ATTR)).toBe(true);
    // Automatic captions rewrite themselves, so this source is marked as one to let settle.
    expect(feed.live).toBe(true);

    host.textContent = 'A second line';
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.at(-1)).toEqual(['A second line']);
    off();
    feed.release();
    expect(host.hasAttribute(CAPTIONS_OFF_ATTR)).toBe(false);
  });

  it('keeps a space between caption lines that the player puts in separate elements', () => {
    document.body.innerHTML =
      '<div class="player"><div class="ytp-caption-window-container"><span>together several very different</span><span>capabilities,</span></div></div>';
    const feed = domFeed(document.querySelector('.ytp-caption-window-container')!);
    expect(feed.active()).toEqual(['together several very different capabilities,']);
    feed.release();
  });
});

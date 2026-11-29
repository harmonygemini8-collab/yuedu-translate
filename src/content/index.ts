import {
  isContentRequest,
  type ContentRequest,
  type ContentResponse,
  type PageState,
  type SpeakRequest,
  type SpeakResponse,
  type StateChangedMessage,
  type LookupRequest,
  type LookupResponse,
  type SegmentInput,
  type SegmentResult,
  type CaptionHookRequest,
  type DiagnosticMessage,
  type TranslateBatchRequest,
  type TranslateBatchResponse,
} from '../shared/messages';
import { IS_PUBLIC } from '../shared/api';
import { createTranslator, resolveUiLang } from '../shared/i18n';
import { FILES_URL } from '../shared/links';
import { isAutoTranslateSite, isSiteDisabled, loadSettings, pageIsInTargetLanguage, sanitizeSettings, saveSettings, type Settings, type TargetLang } from '../shared/settings';
import { TranslationController } from './controller';
import { hasWord, pageOf, saveWord } from '../shared/vocab';
import { createInputTranslate } from './input-translate';
import { openAsrSocket } from './asr-socket';
import { watchForPlaylist } from './hls-discovery';
import { isLivePlaylist } from './hls-stream';
import { LiveSubtitles } from './live-subtitles';
import { createFloatingButton, type FloatingState } from './floating';
import { ArticleReader } from './tts';
import { createSelectionLookup } from './selection';
import { SubtitleTranslator } from './subtitles';
import { createYoutubeMenu, isYoutubeHost, type YoutubeMenu } from './youtube-menu';
import { createVideoBadge, type VideoBadge } from './video-badge';

interface YilinInstance {
  /** False once the extension was reloaded/updated and this script lost its connection. */
  alive(): boolean;
  /** Remove everything this instance added to the page and stop all work. */
  dispose(): void;
  /** Development builds only: per-paragraph state, for diagnosing a page that will not translate. */
  inspect?(): unknown;
}

declare global {
  interface Window {
    __yilin?: YilinInstance;
  }
}

/** Below this, on either side, a frame is a tracking pixel or a widget rather than something to read. */
const MIN_FRAME_SIDE = 200;
const isTopFrame = window.self === window.top;

/**
 * An embedded document viewer renders its text in a child frame, so running only in the top
 * document leaves exactly the part the reader came for untranslated. Running in every frame
 * instead would start up inside ad and tracking frames too, so a sub-frame has to be large
 * enough to hold prose before it counts.
 */
function frameIsWorthTranslating(): boolean {
  return isTopFrame || (window.innerWidth >= MIN_FRAME_SIDE && window.innerHeight >= MIN_FRAME_SIDE);
}

function init(): YilinInstance {
  // Keep a reference to this instance's runtime: after an extension reload its `id`
  // becomes undefined, which is how an orphaned content script can recognise itself.
  const runtime = chrome.runtime;
  const alive = () => {
    try {
      return !!runtime?.id;
    } catch {
      return false;
    }
  };
  // Development builds only: a store build says nothing about the pages it runs on.
  const diag = (event: string, extra: Record<string, string | number | boolean> = {}) => {
    if (IS_PUBLIC || !alive()) return;
    const message: DiagnosticMessage = { type: 'DIAG', detail: { event, host: location.hostname, top: isTopFrame, ...extra } };
    runtime.sendMessage(message).catch(() => {});
  };
  diag('started');
  let controller: TranslationController | undefined;
  let selection: ReturnType<typeof createSelectionLookup> | undefined;
  let subtitles: SubtitleTranslator | undefined;
  let youtube: YoutubeMenu | undefined;
  let videoBadge: VideoBadge | undefined;

  let floating: ReturnType<typeof createFloatingButton> | undefined;
  let inputTranslate: ReturnType<typeof createInputTranslate> | undefined;
  let latestSettings: Settings | undefined;
  let translateLive: ((segments: SegmentInput[], targetLang: TargetLang) => Promise<SegmentResult[]>) | undefined;
  /**
   * Live subtitles (doc/29 §4.8). The playlist is whatever the page's own player asked for, so
   * the row only appears where there is something to caption; recognition costs money by the
   * minute and never starts on its own.
   */
  let livePlaylistUrl: string | undefined;
  let liveSubtitles: LiveSubtitles | undefined;
  // Whether the page is playing a broadcast is decided by the playlist, not by the player; see
  // `isLivePlaylist`, which replaced a `video.duration` check that Bloomberg's own player failed.
  //
  // The player being watched, not the first <video> in the document: Bloomberg's page carries a
  // row of live preview tiles under the main player, and reading the wrong one sent the clock
  // between -1.9s and 55.9s behind live (doc/29 §4.15). Playing beats paused, then larger wins.
  const liveVideo = (): HTMLVideoElement | undefined => {
    let best: HTMLVideoElement | undefined;
    let bestScore = 0;
    for (const video of document.querySelectorAll('video')) {
      const { width, height } = video.getBoundingClientRect();
      const score = width * height * (video.paused || video.readyState < 2 ? 1 : 1_000);
      if (score > bestScore) { best = video; bestScore = score; }
    }
    return best;
  };
  // Developer builds only (doc/29 §4.16): on a real broadcast the captions were not good enough to
  // put in front of users, so the public build never shows the row or probes for playlists.
  const liveState = (): 'hidden' | 'off' | 'on' =>
    IS_PUBLIC || !livePlaylistUrl || !liveVideo() ? 'hidden' : liveSubtitles ? 'on' : 'off';

  const FLOATING_TOP_KEY = 'floatingTop';
  const SUBTITLE_OFFSET_KEY = 'subtitleOffset';

  const floatingState = (state: PageState): FloatingState => ({
    status: state.status,
    translated: state.translated,
    speaking: reader.active,
    displayMode: latestSettings?.displayMode ?? 'bilingual',
    autoTranslateHere: latestSettings ? isAutoTranslateSite(latestSettings, location.hostname) : false,
    liveSubtitles: liveState(),
  });

  /**
   * Shows the one-line notice under the captions -- why recognition stopped, or what it needs.
   * Reasons come from the server, which is where entitlement is decided; the page only explains.
   */
  function liveMessage(code: string): string {
    const t = createTranslator(resolveUiLang(latestSettings?.uiLang ?? 'auto'));
    if (code === 'PRO_REQUIRED') return t('liveSubtitles.proOnly');
    return t('liveSubtitles.unavailable');
  }

  function stopLive(notice?: string): void {
    liveSubtitles?.stop();
    liveSubtitles = undefined;
    // `stop()` clears the overlay, so a reason has to be drawn after it -- and drawn where the
    // captions were, which is where the viewer is already looking. Clearing and saying nothing
    // would read as the feature silently breaking.
    if (notice) subtitles?.showExternalCaption(notice);
    if (controller) floating?.update(floatingState(controller.getState()));
  }

  function toggleLive(): void {
    if (liveSubtitles) return stopLive();
    const playlist = livePlaylistUrl;
    if (!playlist) return;
    const live = new LiveSubtitles(playlist, {
      video: liveVideo,
      openAsr: (handlers) => openAsrSocket(handlers),
      translate: async (text) => {
        const [result] = await translateLive?.([{ id: 'live-asr', text }], latestSettings?.targetLang ?? 'zh-CN') ?? [];
        return result?.ok ? result.text : undefined;
      },
      show: (source, translation) => subtitles?.showExternalCaption(source, translation),
      clear: () => subtitles?.clearExternalCaption(),
      onError: (code) => stopLive(liveMessage(code)),
      // Printed to the page console while live subtitles are a Pro-only, hand-started feature:
      // the first real run could not be diagnosed from either end (doc/29 §4.11).
      report: (line) => console.info(line),
    });
    liveSubtitles = live;
    if (controller) floating?.update(floatingState(controller.getState()));
    void live.start().catch(() => stopLive(liveMessage('UNAVAILABLE')));
  }

  /** Top frame only; `auto` means touch devices, which have no shortcut, right-click menu or hover. */
  const wantsFloating = (s: Settings) =>
    isTopFrame
    && !isSiteDisabled(s, location.hostname)
    && (s.floatingButton === 'on' || (s.floatingButton === 'auto' && window.matchMedia?.('(pointer: coarse)').matches === true));

  async function syncFloating(settings: Settings) {
    latestSettings = settings;
    diag('floating', {
      setting: settings.floatingButton,
      coarse: window.matchMedia?.('(pointer: coarse)').matches === true,
      disabled: isSiteDisabled(settings, location.hostname),
      wants: wantsFloating(settings),
    });
    if (!wantsFloating(settings)) {
      floating?.dispose();
      floating = undefined;
      return;
    }
    if (floating) {
      floating.updateSettings(settings);
      if (controller) floating.update(floatingState(controller.getState()));
      return;
    }
    const saved = (await chrome.storage.local.get(FLOATING_TOP_KEY))[FLOATING_TOP_KEY];
    if (floating || !alive()) return;
    floating = createFloatingButton(document, {
      settings,
      top: typeof saved === 'number' ? saved : null,
      saveTop: (top) => void chrome.storage.local.set({ [FLOATING_TOP_KEY]: top }),
      actions: {
        toggle: () => void handle({ type: 'TOGGLE' }),
        toggleRead: () => (reader.active ? reader.stop('floating button') : reader.start()),
        toggleMode: () => void saveSettings({ displayMode: latestSettings?.displayMode === 'translation' ? 'bilingual' : 'translation' }),
        toggleSelectionLookup: () => void saveSettings({ selectionLookup: !latestSettings?.selectionLookup }),
        setEngine: (choice) => void saveSettings({ engine: choice }),
        // Turning it off never needs a fresh permission prompt, so it can happen right here;
        // turning it on does, and a content script's click is not a gesture Chrome will honour
        // for that, even relayed through the background — so that direction opens the options
        // page instead, with this host already filled in (doc/04 §4.3).
        toggleAutoTranslateSite: () => {
          const host = location.hostname;
          const wasOn = latestSettings ? isAutoTranslateSite(latestSettings, host) : false;
          void (async () => {
            const result = (await runtime.sendMessage({ type: 'SET_AUTO_SITE', host, on: !wasOn }).catch(() => undefined)) as
              | { ok: boolean }
              | undefined;
            // Turning it off always succeeds here. Turning it on only does when "run on all
            // sites" already covers this host; otherwise the options page gets the one click
            // that is still unavoidable, with the host already filled in (doc/04 §4.3).
            if (!wasOn && !result?.ok) await runtime.sendMessage({ type: 'OPEN_AUTO_SITE', host }).catch(() => {});
          })();
        },
        toggleLiveSubtitles: () => toggleLive(),
        openDocTranslate: () => window.open(FILES_URL, '_blank', 'noopener'),
      },
    });
    if (controller) floating.update(floatingState(controller.getState()));
    diag('floating created', { attached: document.getElementById('yilin-floating') !== null });
  }

  // One count per page, the first time it finishes with something actually translated -- not every
  // time `status` revisits 'done' as more content loads in on scroll, and not for a page that turned
  // out to have nothing to translate. The popup decides whether this is enough to offer the store
  // rating prompt (doc/03 FR-38 §rating); counting lives here because this runs once per page view
  // regardless of whether the popup was ever open to see it happen.
  let countedThisPage = false;
  function countPageIfDone(state: PageState) {
    if (!isTopFrame || countedThisPage || state.status !== 'done' || state.translated === 0) return;
    countedThisPage = true;
    // Read fresh rather than trust `latestSettings`: that is only set once `syncFloating` runs,
    // which this can race (the first 'done' can arrive before it, on an auto-translate site), and
    // the number saved here has to be the true current count, not 0 plus one. Two tabs finishing
    // at the same moment can still both read the same count and overwrite each other's +1 -- a
    // milestone counter losing the occasional increment is fine; it only ever delays the prompt.
    void loadSettings()
      .then((current) => saveSettings({ pagesTranslated: current.pagesTranslated + 1 }))
      .then((s) => (latestSettings = s));
  }

  function pushState(state: PageState) {
    floating?.update(floatingState(state));
    countPageIfDone(state);
    if (!alive()) return;
    const message: StateChangedMessage = { type: 'STATE_CHANGED', state: { ...state, speaking: reader.active } };
    // The popup may be closed; nobody listening is fine.
    runtime.sendMessage(message).catch(() => {});
  }
  let remoteError = '';
  const reader = new ArticleReader(document, {
    // The settings switch is for development builds; a store build ignores it (the console switch still works).
    debug: () => !IS_PUBLIC && latestSettings?.debugReading === true,
    prepare: (root) => controller?.translateWithin(root),
    remoteError: () => remoteError,
    // The platform's neural voice, for browsers with no good voice of their own. Null means "use the local one".
    speakRemote: async (text, lang) => {
      if (!alive()) {
        remoteError = 'extension reloaded';
        return null;
      }
      const request: SpeakRequest = { type: 'SPEAK', lang: lang as TargetLang, text };
      const response = (await runtime.sendMessage(request).catch(() => undefined)) as SpeakResponse | undefined;
      if (!response?.ok) {
        remoteError = response ? response.error : 'no answer from the extension';
        return null;
      }
      remoteError = '';
      const binary = atob(response.audio);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes.buffer;
    },
    isTranslating: () => controller?.getState().status === 'translating',
    onChange: () => controller && pushState(controller.getState()),
  });

  const ready = loadSettings().then(async (settings) => {
    selection = createSelectionLookup(document, {
      settings,
      save: (entry, context) =>
        saveWord({ text: entry.text, translation: entry.translation, phonetic: entry.phonetic, senses: entry.senses, context, sourceLang: entry.sourceLang, page: pageOf(location.href) }),
      isSaved: hasWord,
      lookup: async (text, context, targetLang) => {
        if (!alive()) throw new Error('Extension context invalidated');
        const request: LookupRequest = { type: 'LOOKUP', targetLang, text, context };
        const response = (await runtime.sendMessage(request)) as LookupResponse | undefined;
        if (!response) throw new Error('NETWORK');
        if (!response.ok) throw new Error(response.error);
        return response.entry;
      },
    });
    const translate = async (segments: SegmentInput[], targetLang: TargetLang) => {
      if (!alive()) throw new Error('Extension context invalidated');
      const request: TranslateBatchRequest = { type: 'TRANSLATE_BATCH', targetLang, segments };
      const response = (await runtime.sendMessage(request)) as TranslateBatchResponse | undefined;
      if (!response) throw new Error('No response');
      return response.ok ? response.results : segments.map((s) => ({ id: s.id, ok: false as const, error: response.error }));
    };
    translateLive = translate;
    inputTranslate = createInputTranslate(document, { settings, translate });
    controller = new TranslationController(document, { settings, translate, onState: pushState });
    // Watch for the playlist the page's own player fetches, which is what makes the live-subtitles
    // row appear. Watching costs nothing and starts nothing: recognition waits for the viewer.
    if (!IS_PUBLIC) watchForPlaylist((url) => {
      if (livePlaylistUrl) return;
      void isLivePlaylist(url).then((live) => {
        if (!live || livePlaylistUrl) return;
        livePlaylistUrl = url;
        if (controller) floating?.update(floatingState(controller.getState()));
      });
    });
    // Subtitles ride along with the page: a video is read through the same translation service
    // and stops when the reader asks for the original back (FR-19). Where the viewer dragged the
    // block is remembered the same way the floating button's position is.
    const stored = (await chrome.storage.local.get(SUBTITLE_OFFSET_KEY).catch(() => ({}))) as Record<string, unknown>;
    const savedOffset = stored[SUBTITLE_OFFSET_KEY] as { x?: unknown; y?: unknown } | undefined;
    subtitles = new SubtitleTranslator(document, {
      translate,
      settings,
      offset: typeof savedOffset?.x === 'number' && typeof savedOffset?.y === 'number' ? { x: savedOffset.x, y: savedOffset.y } : undefined,
      onOffsetChange: (offset) => void chrome.storage.local.set({ [SUBTITLE_OFFSET_KEY]: offset }),
      onActiveChange: () => {
        youtube?.refresh();
        videoBadge?.refresh();
      },
      injectHook: () => {
        if (!alive()) return;
        const request: CaptionHookRequest = { type: 'CAPTION_HOOK' };
        void runtime.sendMessage(request).catch(() => {});
      },
    });
    // Sites on the auto-translate list start on their own unless the page already is in the target
    // language. Starting a page with nothing to translate costs nothing: the extractor skips text
    // already in the target language, and the controller then just watches for content arriving later.
    if (
      isAutoTranslateSite(settings, location.hostname)
      && !isSiteDisabled(settings, location.hostname)
      && !pageIsInTargetLanguage(document.documentElement.lang, settings.targetLang)
    ) {
      controller.start();
      subtitles.start();
    }
    void syncFloating(settings);
    // YouTube: our own button in the player's control bar, to start subtitle translation in one click.
    if (isYoutubeHost(location.hostname) && !isSiteDisabled(settings, location.hostname)) {
      youtube = createYoutubeMenu({
        doc: document,
        getSettings: () => latestSettings ?? settings,
        isActive: () => subtitles?.running ?? false,
        setActive: (on) => (on ? subtitles?.start() : subtitles?.stop()),
        setSettings: (patch) => void saveSettings(patch),
        resetPosition: () => subtitles?.resetPosition(),
      });
    }
    // Everywhere else the player's controls are its own, so a badge floats over a video that has subtitles.
    if (!isYoutubeHost(location.hostname) && !isSiteDisabled(settings, location.hostname)) {
      videoBadge = createVideoBadge({
        doc: document,
        getSettings: () => latestSettings ?? settings,
        isActive: () => subtitles?.running ?? false,
        setActive: (on) => (on ? subtitles?.start() : subtitles?.stop()),
        setSettings: (patch) => void saveSettings(patch),
        resetPosition: () => subtitles?.resetPosition(),
        hasSource: (video) => subtitles?.hasSource(video) ?? false,
      });
    }
    return controller;
  });

  chrome.storage.onChanged.addListener(async (_changes, area) => {
    if (area !== 'local' || !alive()) return;
    const [ctrl, values] = await Promise.all([ready, chrome.storage.local.get(null)]);
    const next = sanitizeSettings(values);
    ctrl.updateSettings(next);
    selection?.updateSettings(next);
    inputTranslate?.updateSettings(next);
    subtitles?.updateSettings(next);
    void syncFloating(next);
    youtube?.refresh();
    videoBadge?.refresh();
  });

  async function handle({ type }: ContentRequest): Promise<ContentResponse> {
    const ctrl = await ready;
    const settings = sanitizeSettings(await chrome.storage.local.get(null));
    const disabled = isSiteDisabled(settings, location.hostname);
    const wantsStart = type === 'START' || (type === 'TOGGLE' && ctrl.getState().status === 'idle');
    if (wantsStart && disabled) return { ok: false, error: 'SITE_DISABLED' };

    if (type === 'START' || (type === 'TOGGLE' && wantsStart)) {
      ctrl.start();
      subtitles?.start();
    } else if (type === 'TOGGLE' || type === 'RESTORE') {
      reader.stop(`command ${type}`);
      subtitles?.stop();
      ctrl.restore();
    } else if (type === 'STOP') {
      subtitles?.stop();
      ctrl.stop();
    }
    else if (type === 'RETRY_FAILED') ctrl.retryFailed();
    else if (type === 'TTS_START') reader.start();
    else if (type === 'TTS_STOP') reader.stop('popup button');
    return { ok: true, state: { ...ctrl.getState(), speaking: reader.active } };
  }

  // Development builds: the page console cannot reach this isolated world, so an event in the page
  // asks for the per-paragraph state and the answer is left on the document for it to read.
  if (!IS_PUBLIC) {
    document.addEventListener('yilin-inspect', () => {
      const report = { paragraphs: controller?.inspect() ?? 'not started', subtitles: subtitles?.inspect() ?? 'not started' };
      document.documentElement.setAttribute('data-yilin-debug', JSON.stringify(report));
    });
  }

  runtime.onMessage.addListener((message: unknown, sender, sendResponse: (r: ContentResponse) => void) => {
    if (sender.id !== runtime.id || sender.tab || !isContentRequest(message)) return;
    // Every frame acts on the command, so an embedded document translates along with the page
    // around it, but only the top frame answers: the popup needs one state, and a second frame
    // calling sendResponse would race it.
    void handle(message).then((response) => {
      if (isTopFrame) sendResponse(response);
    });
    return isTopFrame;
  });

  // A frame that appears after the page was translated (a chart or document viewer loaded lazily) missed the
  // command; the background tells it to join if the page around it is being translated.
  if (!isTopFrame) void ready.then(() => runtime.sendMessage({ type: 'FRAME_READY' }).catch(() => {}));

  return {
    alive,
    dispose: () => {
      reader.stop('dispose');
      subtitles?.stop();
      youtube?.destroy();
      videoBadge?.destroy();
      floating?.dispose();
      selection?.dispose();
      inputTranslate?.dispose();
      controller?.restore();
    },
    ...(IS_PUBLIC ? {} : { inspect: () => ({ paragraphs: controller?.inspect() ?? 'not started', subtitles: subtitles?.inspect() ?? 'not started' }) }),
  };
}

// The background and popup inject this file on demand, possibly many times.
// Reuse a live instance; replace one orphaned by an extension reload or update.
const existing = window.__yilin;
if (frameIsWorthTranslating() && !existing?.alive()) {
  try {
    existing?.dispose();
  } catch {
    // The old instance is already broken; its DOM nodes are cleaned up by the new one below.
  }
  document.querySelectorAll('[data-yilin="translation"], [data-yilin="selection"], [data-yilin="floating"], [data-yilin="subtitle"], #yilin-translate-style, #yilin-subtitle-style').forEach((n) => n.remove());
  document.querySelectorAll('[data-yilin-id]').forEach((n) => n.removeAttribute('data-yilin-id'));
  window.__yilin = init();
}

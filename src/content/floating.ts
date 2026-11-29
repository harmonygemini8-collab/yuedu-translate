/**
 * Floating button for touch devices (doc/04 §4.3). A phone has no shortcut key, no right-click menu and
 * no hover, and the toolbar popup is awkward to reach, so the page carries its own entry point: tap the
 * logo to translate or show the original. A small gear sits under it for read-aloud, the display switch
 * and selection lookup — on a mouse it only appears on hover (with a light scale/fade), since there is
 * room to spare; on a touch screen, which has no hover, it stays visible the way it always has. Like the
 * lookup bubble it lives in a shadow root and writes all text with textContent.
 */

import { RTL_LANGUAGES, createTranslator, resolveUiLang, type Translator } from '../shared/i18n';
import { ENGINE_OPTIONS, ENGINE_TIERS, type DisplayMode, type EngineChoice, type Settings } from '../shared/settings';
import { groupOf, hasBackend, needsBackend, IS_PUBLIC } from '../shared/api';
import { brandIcon } from './subtitle-panel';
import { UI_HOST_ATTR } from './extractor';

export interface FloatingState {
  status: 'idle' | 'translating' | 'done' | 'stopped';
  /** Paragraphs translated so far; reading aloud is offered once there is something to read. */
  translated: number;
  speaking: boolean;
  displayMode: DisplayMode;
  /** Whether this site is on the auto-translate list right now. */
  autoTranslateHere: boolean;
  /**
   * Live subtitles for a stream with no caption track (doc/29 §4.8). 'hidden' where there is no
   * live video to caption, which is almost every page -- the row only appears where it can act.
   */
  liveSubtitles: 'hidden' | 'off' | 'on';
}

export interface FloatingActions {
  /** Translate when nothing is translated, otherwise show the original. */
  toggle(): void;
  toggleRead(): void;
  toggleMode(): void;
  toggleSelectionLookup(): void;
  toggleAutoTranslateSite(): void;
  /** Starts or stops recognizing the live stream's audio. Never starts on its own: recognition
   *  costs real money per minute, so a page the viewer is only passing through must not spend it. */
  toggleLiveSubtitles(): void;
  /** Opens the website's document (PDF) translation page in a new tab — the extension has no in-page upload of its own. */
  openDocTranslate(): void;
  /** Switches the translation engine (doc/04 §4.3's gear panel, extended 2026-11-19). Re-translates
   *  whatever is currently on screen the same way changing it in the popup/options page already does
   *  (`TranslationController.updateSettings`'s own outdated-engine check) -- nothing special here. */
  setEngine(choice: EngineChoice): void;
}

export interface FloatingDeps {
  settings: Settings;
  actions: FloatingActions;
  /** Where the button was left last time, as a fraction of the viewport height. */
  top?: number | null;
  saveTop?(top: number): void;
}

const HOST_ID = 'yilin-floating';
const DRAG_THRESHOLD_PX = 8;
const MIN_TOP = 0.12;
const MAX_TOP = 0.82;
const DEFAULT_TOP = 0.62;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A plain gear, for the settings button — distinct from the brand mark on the main button. */
function gearIcon(doc: Document, size = 18): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const circle = doc.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '3');
  svg.append(circle);
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    'M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-1.7-1l-.4-2.6H9.1l-.4 2.6a7.5 7.5 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 1.7 1l.4 2.6h4.8l.4-2.6a7.5 7.5 0 0 0 1.7-1l2.4 1 2-3.4z',
  );
  svg.append(path);
  return svg;
}

/** Marks the logo as "translated" — the icon itself never changes (doc/04 §4.3), only this badge. */
function checkIcon(doc: Document, size = 11): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M5 13l4 4L19 7');
  svg.append(path);
  return svg;
}

/** A PDF page, for the document-translation shortcut — same mark as the popup's own doc-translate link. */
/** A simplified version of the popup's doc-translate card icon (white page + red "PDF" tag),
 *  without that icon's ribbon swoosh — too fine a detail to read at this row's ~15px size. Colored,
 *  not a stroked outline, since a plain white line reads as a generic document on this dark menu
 *  (reported 2026-11-04: looked nothing like a PDF). Original shapes, not Adobe Acrobat's own
 *  trademarked icon (reported 2026-11-04 that an earlier draft looked too close to it). */
function pdfIcon(doc: Document, size = 16): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  const page = doc.createElementNS(SVG_NS, 'rect');
  page.setAttribute('x', '5');
  page.setAttribute('y', '3');
  page.setAttribute('width', '20');
  page.setAttribute('height', '26');
  page.setAttribute('rx', '2');
  page.setAttribute('fill', '#fff');
  svg.append(page);
  const tag = doc.createElementNS(SVG_NS, 'g');
  tag.setAttribute('transform', 'rotate(-6 21 7.5)');
  const tagRect = doc.createElementNS(SVG_NS, 'rect');
  tagRect.setAttribute('x', '14');
  tagRect.setAttribute('y', '4');
  tagRect.setAttribute('width', '14');
  tagRect.setAttribute('height', '7');
  tagRect.setAttribute('rx', '1.2');
  tagRect.setAttribute('fill', '#e8463f');
  tag.append(tagRect);
  svg.append(tag);
  return svg;
}

/** A speaker, for the read-aloud shortcut; a second mark crossing it out while reading (stop). */
function speakerIcon(doc: Document, speaking: boolean, size = 16): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const cone = doc.createElementNS(SVG_NS, 'path');
  cone.setAttribute('d', 'M4 9v6h4l5 5V4L8 9H4z');
  cone.setAttribute('fill', 'currentColor');
  cone.setAttribute('stroke', 'none');
  svg.append(cone);
  if (speaking) {
    const stop = doc.createElementNS(SVG_NS, 'path');
    stop.setAttribute('d', 'M15.5 9.5l5 5m0-5l-5 5');
    svg.append(stop);
  } else {
    const wave = doc.createElementNS(SVG_NS, 'path');
    wave.setAttribute('d', 'M16.5 8.5a5 5 0 0 1 0 7');
    svg.append(wave);
  }
  return svg;
}

const STYLE = `
:host { all: initial; }
.fab {
  --accent: #2f6f5e; --accent-hover: #285f50;
  position: fixed; z-index: 2147483645; right: 8px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
  font: 14px/1.4 system-ui, "Microsoft YaHei", sans-serif; touch-action: none;
}
.fab[dir="rtl"] { right: auto; left: 8px; align-items: flex-start; }
/* The panel floats beside the ball, not above it in the same column -- it used to be a flex child
   there, so opening it pushed the ball (and the reader's thumb, mid-drag) down by the panel's own
   height. Out of flow and pinned to the ball's own top edge, it can grow or switch screens without
   moving anything else. It opens toward the middle of the page, away from the screen edge the ball
   hugs, so it has somewhere to open into instead of overflowing off-screen. */
button { font: inherit; cursor: pointer; border: 0; -webkit-tap-highlight-color: transparent; }
.ball {
  position: relative; width: 48px; height: 48px; border-radius: 50%; display: grid; place-items: center; padding: 0;
  background: var(--accent); color: #fff; box-shadow: 0 4px 14px rgb(0 0 0 / 28%); opacity: 0.9; touch-action: none;
  transition: opacity 0.15s ease;
}
.ball:active { background: var(--accent-hover); }
.fab:hover .ball, .fab:focus-within .ball { opacity: 1; animation: logoPop 0.45s ease; }
@keyframes logoPop {
  0% { transform: scale(1) rotate(0deg); }
  45% { transform: scale(1.16) rotate(-8deg); }
  75% { transform: scale(1.02) rotate(4deg); }
  100% { transform: scale(1.07) rotate(0deg); }
}
.fab[data-status="done"] .ball { opacity: 1; }
.fab[data-status="translating"] .ball svg { display: none; }
.fab[data-status="translating"] .ball::after {
  content: ""; width: 22px; height: 22px; border-radius: 50%; border: 3px solid rgb(255 255 255 / 40%); border-top-color: #fff;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
/* Translated vs. original is otherwise invisible — the logo itself never changes (doc/04 §4.3) —
   so a small checkmark sits on the ball once there is something to show the original of. */
.check {
  position: absolute; bottom: -2px; inset-inline-end: -2px; width: 18px; height: 18px; border-radius: 50%;
  display: grid; place-items: center; background: #fff; color: var(--accent); box-shadow: 0 1px 4px rgb(0 0 0 / 30%);
  transform: scale(0); transition: transform 0.15s ease;
}
.fab[data-translated="true"] .check { transform: scale(1); }
.fab[data-status="translating"] .check { transform: scale(0); }
/* One pill holding both buttons, not two separate circles — a thin divider is the only seam. */
.tools {
  display: flex; flex-direction: column; width: 36px; border-radius: 18px; overflow: hidden;
  background: #fff; box-shadow: 0 2px 8px rgb(0 0 0 / 22%);
  opacity: 0; transform: scale(0.7); pointer-events: none; transition: opacity 0.15s ease, transform 0.15s ease;
}
/* A mouse reveals it on hover; a touch screen has no hover, so it stays as it always was: visible. */
.fab:hover .tools, .fab:focus-within .tools, .fab[data-open="true"] .tools, .fab[data-coarse="true"] .tools {
  opacity: 0.9; transform: scale(1); pointer-events: auto;
}
.tools:hover, .tools:focus-within { opacity: 1 !important; }
.gear, .quick-read {
  width: 36px; height: 36px; display: grid; place-items: center; padding: 0; background: none; color: #1f2937;
}
.gear:hover, .gear:active, .quick-read:hover, .quick-read:active { background: rgb(0 0 0 / 6%); }
.quick-read { border-top: 1px solid rgb(0 0 0 / 10%); }
.quick-read[data-speaking="true"] { background: var(--accent); color: #fff; }
.quick-read[data-speaking="true"]:hover, .quick-read[data-speaking="true"]:active { background: var(--accent-hover); }
.panel {
  position: absolute; top: 0; right: 100%; margin-right: 10px;
  box-sizing: border-box; width: 240px; padding: 6px 0; border-radius: 12px;
  background: #fff; color: #1f2937; border: 1px solid rgb(0 0 0 / 8%); box-shadow: 0 10px 30px rgb(0 0 0 / 18%);
}
.fab[dir="rtl"] .panel { right: auto; left: 100%; margin-right: 0; margin-left: 10px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 40px; padding: 0 16px; width: 100%; box-sizing: border-box; background: none; color: inherit; text-align: start; }
.row:hover { background: rgb(0 0 0 / 6%); }
/* flex: none + nowrap, not min-width: 0 -- the label is the row's fixed caption ("翻译服务") and must
   never wrap or shrink; a long model name is what has to give, so .row-value is the one that
   truncates (it already does, with its own ellipsis) while the label keeps its natural width. */
.row .row-label { display: flex; align-items: center; gap: 8px; flex: none; white-space: nowrap; }
.row .row-label svg { flex: none; }
.beta-tag { flex: none; padding: 1px 6px; border-radius: 999px; background: rgb(0 0 0 / 8%); color: rgb(0 0 0 / 65%); font-size: 10.5px; }
.switch { position: relative; width: 36px; height: 20px; flex: none; border-radius: 10px; background: rgb(0 0 0 / 15%); }
.switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 0.15s; }
[aria-checked="true"] > .switch { background: var(--accent); }
[aria-checked="true"] > .switch::after { transform: translateX(16px); }
[dir="rtl"] [aria-checked="true"] > .switch::after { transform: translateX(-16px); }
/* Engine picker: a second screen in the same panel (not an inline accordion -- the full grouped
   list would push a short phone viewport off-screen if expanded in place), reached from a row
   showing the current choice and left with a back row at the top of its own list. */
.row-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: end; color: rgb(0 0 0 / 50%); font-size: 13px; }
.chevron { flex: none; width: 7px; height: 7px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; opacity: 0.55; transform: rotate(-45deg); }
[dir="rtl"] .chevron { transform: rotate(135deg); }
.chevron-back { transform: rotate(135deg); margin-inline-end: 10px; }
[dir="rtl"] .chevron-back { transform: rotate(-45deg); }
.engine-back { font-weight: 600; }
.engine-list { max-height: 272px; overflow-y: auto; padding-bottom: 4px; }
.group-header { padding: 10px 16px 4px; font-size: 11px; color: rgb(0 0 0 / 45%); }
.engine-row .row-label { flex: 1 1 auto; min-width: 0; }
.engine-row .row-label span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.engine-check { flex: none; width: 16px; height: 16px; display: grid; place-items: center; color: var(--accent); visibility: hidden; }
.engine-row[aria-checked="true"] { background: rgb(0 0 0 / 5%); }
.engine-row[aria-checked="true"] .engine-check { visibility: visible; }
[hidden] { display: none !important; }
`;

const clampTop = (top: number) => Math.min(MAX_TOP, Math.max(MIN_TOP, top));

export function createFloatingButton(doc: Document, deps: FloatingDeps) {
  let settings = deps.settings;
  let uiLang = resolveUiLang(settings.uiLang);
  let t: Translator = createTranslator(uiLang);
  let top = clampTop(deps.top ?? DEFAULT_TOP);
  let state: FloatingState = { status: 'idle', translated: 0, speaking: false, displayMode: settings.displayMode, autoTranslateHere: false, liveSubtitles: 'hidden' };
  let open = false;

  const host = doc.createElement('div');
  host.id = HOST_ID;
  // Not `data-yilin` (2026-11-19 bug): that attribute is what removeAllTranslations() sweeps on
  // every restore()/stop(), so this host -- a persistent control, not a piece of translated output
  // -- would be deleted outright every time translation is turned off, never to return without a
  // page reload. UI_HOST_ATTR gets the SAME exclude-me-from-extraction treatment without that side
  // effect; see its own doc comment in extractor.ts for how this was actually found.
  host.setAttribute(UI_HOST_ATTR, 'floating');
  const shadow = host.attachShadow({ mode: 'open' });
  const style = doc.createElement('style');
  style.textContent = STYLE;

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) => {
    const node = doc.createElement(tag);
    node.className = className;
    return node;
  };
  const button = (className: string) => {
    const b = el('button', className);
    b.type = 'button';
    return b;
  };
  /** A row in the panel: a label, a switch knob if it toggles something, and the click handler. */
  const row = (onClick: () => void, withSwitch: boolean) => {
    const r = button('row');
    r.setAttribute('role', withSwitch ? 'menuitemcheckbox' : 'menuitem');
    const label = doc.createElement('span');
    r.append(label);
    let knob: HTMLElement | undefined;
    if (withSwitch) {
      knob = el('span', 'switch');
      r.append(knob);
    }
    r.addEventListener('click', onClick);
    return { r, label, knob };
  };

  const fab = el('div', 'fab');
  const panel = el('div', 'panel');
  panel.setAttribute('role', 'menu');
  const read = row(() => {
    deps.actions.toggleRead();
  }, true);
  const mode = row(() => {
    deps.actions.toggleMode();
  }, true);
  const lookup = row(() => {
    deps.actions.toggleSelectionLookup();
  }, true);
  const autoSite = row(() => {
    deps.actions.toggleAutoTranslateSite();
  }, true);
  const liveSubtitles = row(() => {
    deps.actions.toggleLiveSubtitles();
  }, true);
  const docTranslate = button('row');
  docTranslate.setAttribute('role', 'menuitem');
  const docTranslateLabel = el('span', 'row-label');
  docTranslateLabel.append(pdfIcon(doc, 15), doc.createElement('span'));
  const docTranslateBeta = el('span', 'beta-tag');
  docTranslate.append(docTranslateLabel, docTranslateBeta);
  docTranslate.addEventListener('click', () => {
    setOpen(false);
    deps.actions.openDocTranslate();
  });
  const hide = row(() => dispose(), false);

  // Engine picker: drills into a second screen of the same panel rather than expanding in place
  // (2026-11-19) -- the full grouped list (free / free-account / VIP, ~10 engines) would push a
  // short phone viewport off-screen if it had to fit inline, on top of everything else in the menu.
  const engineNav = button('row');
  engineNav.setAttribute('role', 'menuitem');
  const engineNavLabel = el('span', 'row-label');
  const engineNavLabelText = doc.createElement('span');
  engineNavLabel.append(engineNavLabelText);
  const engineNavValue = el('span', 'row-value');
  engineNav.append(engineNavLabel, engineNavValue, el('span', 'chevron'));
  engineNav.addEventListener('click', () => setView('engines'));

  const engineBack = button('row engine-back');
  engineBack.setAttribute('role', 'menuitem');
  const engineBackLabel = doc.createElement('span');
  engineBack.append(el('span', 'chevron chevron-back'), engineBackLabel);
  engineBack.addEventListener('click', () => setView('main'));

  interface EngineRow { r: HTMLButtonElement; text: HTMLElement; choice: EngineChoice }
  const engineList = el('div', 'engine-list');
  const engineHeaders: { el: HTMLElement; key: ReturnType<typeof groupOf> }[] = [];
  const engineRows: EngineRow[] = [];
  {
    let lastGroup = '';
    for (const value of Object.keys(ENGINE_OPTIONS) as EngineChoice[]) {
      // Same exclusion fillEngineSelect() (src/shared/api.ts) already applies: a public build with
      // no backend configured offers only the one engine that needs none (free Google).
      if (IS_PUBLIC && needsBackend(value) && !hasBackend()) continue;
      const key = groupOf(value);
      if (key !== lastGroup) {
        const header = el('div', 'group-header');
        engineList.append(header);
        engineHeaders.push({ el: header, key });
        lastGroup = key;
      }
      const r = button('row engine-row');
      r.setAttribute('role', 'menuitemradio');
      const label = el('span', 'row-label');
      const text = doc.createElement('span');
      label.append(text);
      const mark = el('span', 'engine-check');
      mark.append(checkIcon(doc, 11));
      r.append(label, mark);
      r.addEventListener('click', () => {
        deps.actions.setEngine(value);
        setView('main');
      });
      engineList.append(r);
      engineRows.push({ r, text, choice: value });
    }
  }
  const panelMain = el('div', 'panel-view panel-main');
  const panelEngines = el('div', 'panel-view panel-engines');
  panelMain.append(read.r, mode.r, lookup.r, autoSite.r, liveSubtitles.r, engineNav, docTranslate, hide.r);
  panelEngines.append(engineBack, engineList);
  panel.append(panelMain, panelEngines);
  panel.hidden = true;

  function setView(next: 'main' | 'engines') {
    panelMain.hidden = next !== 'main';
    panelEngines.hidden = next !== 'engines';
  }
  setView('main');

  const ball = button('ball');
  ball.append(brandIcon(doc, 26));
  const check = el('span', 'check');
  check.append(checkIcon(doc));
  ball.append(check);
  const gear = button('gear');
  gear.append(gearIcon(doc));
  // Read-aloud is used often enough to deserve its own shortcut, under the gear, instead of
  // always needing the panel open first. One pill holds both — not two separate circles.
  const quickRead = button('quick-read');
  const tools = el('div', 'tools');
  tools.append(gear, quickRead);
  fab.append(ball, tools, panel);
  shadow.append(style, fab);

  // On a mouse the gear only appears on hover; on a touch screen there is no hover, so it must
  // stay visible the way the old "more" button always was, or it would be unreachable.
  fab.dataset['coarse'] = String(doc.defaultView?.matchMedia?.('(pointer: coarse)').matches === true);

  function place() {
    fab.style.top = `${Math.round(top * 100)}vh`;
  }

  function setOpen(next: boolean) {
    open = next;
    // Always reopens on the main screen, never stuck mid-drill-down from last time.
    if (!next) setView('main');
    render();
  }

  function render() {
    fab.dataset['status'] = state.status;
    fab.dataset['open'] = String(open);
    fab.dir = RTL_LANGUAGES.has(uiLang) ? 'rtl' : 'ltr';
    const translated = state.status === 'done' || state.status === 'translating' || state.translated > 0;
    fab.dataset['translated'] = String(translated);
    const label = translated ? t('action.restore') : t('action.translate');
    ball.setAttribute('aria-label', label);
    ball.title = label;
    gear.setAttribute('aria-label', t('float.more'));
    gear.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    read.r.hidden = state.translated === 0;
    read.label.textContent = t('tts.read');
    read.r.setAttribute('aria-checked', String(state.speaking));
    quickRead.hidden = state.translated === 0;
    quickRead.replaceChildren(speakerIcon(doc, state.speaking));
    quickRead.dataset['speaking'] = String(state.speaking);
    const readLabel = state.speaking ? t('tts.stop') : t('tts.read');
    quickRead.setAttribute('aria-label', readLabel);
    quickRead.title = readLabel;
    mode.label.textContent = t('display.translation');
    mode.r.setAttribute('aria-checked', String(state.displayMode === 'translation'));
    lookup.label.textContent = t('section.selection');
    lookup.r.setAttribute('aria-checked', String(settings.selectionLookup));
    autoSite.label.textContent = t('float.autoSite');
    autoSite.r.setAttribute('aria-checked', String(state.autoTranslateHere));
    liveSubtitles.r.hidden = state.liveSubtitles === 'hidden';
    liveSubtitles.label.textContent = t('float.liveSubtitles');
    liveSubtitles.r.setAttribute('aria-checked', String(state.liveSubtitles === 'on'));
    (docTranslateLabel.lastElementChild as HTMLSpanElement).textContent = t('float.docTranslate');
    docTranslateBeta.textContent = t('popup.beta');
    hide.label.textContent = t('float.hide');
    engineNavLabelText.textContent = t('float.engine');
    engineNavValue.textContent = t(`engine.${settings.engine}`);
    engineBackLabel.textContent = t('float.engine');
    for (const h of engineHeaders) h.el.textContent = t(`tier.${h.key}`);
    for (const er of engineRows) {
      er.text.textContent = t(`engine.${er.choice}`);
      er.r.setAttribute('aria-checked', String(er.choice === settings.engine));
    }
  }

  // Dragging moves the button up and down along the edge so it can be put out of the way of the page.
  let dragFrom: { y: number; top: number } | null = null;
  let dragged = false;
  ball.addEventListener('pointerdown', (e) => {
    dragFrom = { y: e.clientY, top };
    dragged = false;
    ball.setPointerCapture?.(e.pointerId);
  });
  ball.addEventListener('pointermove', (e) => {
    if (!dragFrom) return;
    const dy = e.clientY - dragFrom.y;
    if (!dragged && Math.abs(dy) > DRAG_THRESHOLD_PX) dragged = true;
    if (dragged) {
      top = clampTop(dragFrom.top + dy / (doc.defaultView?.innerHeight || 800));
      place();
    }
  });
  const endDrag = () => {
    if (dragged) deps.saveTop?.(top);
    dragFrom = null;
  };
  ball.addEventListener('pointerup', endDrag);
  ball.addEventListener('pointercancel', endDrag);
  ball.addEventListener('click', () => {
    // The click that ends a drag is not a tap.
    if (dragged) {
      dragged = false;
      return;
    }
    setOpen(false);
    deps.actions.toggle();
    // Otherwise the button keeps browser focus after the click, :focus-within stays true, and the
    // gear it reveals is stuck showing until something else on the page is clicked — reported after
    // tapping the logo and then moving the mouse away, which should have hidden it right away.
    ball.blur();
  });

  gear.addEventListener('click', () => setOpen(!open));
  quickRead.addEventListener('click', () => {
    deps.actions.toggleRead();
    quickRead.blur();
  });

  // Tapping anywhere else folds the panel away.
  const onOutside = (event: Event) => {
    if (open && !event.composedPath().includes(host)) setOpen(false);
  };
  doc.addEventListener('pointerdown', onOutside, true);

  function dispose() {
    doc.removeEventListener('pointerdown', onOutside, true);
    host.remove();
  }

  place();
  render();
  doc.documentElement.append(host);

  return {
    update(next: FloatingState) {
      state = next;
      render();
    },
    updateSettings(next: Settings) {
      settings = next;
      uiLang = resolveUiLang(settings.uiLang);
      t = createTranslator(uiLang);
      render();
    },
    dispose,
    /** Tests drive the flow through these rather than through real pointer gestures. */
    _internals: { shadow, host },
  };
}

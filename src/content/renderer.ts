import { RTL_LANGUAGES } from '../shared/i18n';
import type { DisplayMode, Settings } from '../shared/settings';
import { LINE_ATTR, MATH_TOKEN, SEGMENT_ATTR, YILIN_ATTR, collectShadowRoots, insertionPoint } from './extractor';

export const RETRY_ATTR = 'data-yilin-retry';
/** Marks a paragraph whose translation is on screen; "translation only" collapses the original text of these. */
const HOST_ATTR = 'data-yilin-host';
/** On a paragraph whose translation the audit withdrew: do not render one there again. */
const SKIP_ATTR = 'data-yilin-skip';
const MODE_ATTR = 'data-yilin-mode';
const STYLE_ID = 'yilin-translate-style';
// Cached so translationNode can inject into shadow roots without an getElementById lookup.
let _latestCss = '';

/** `lang` is the language of the text shown: the target language for translations, the UI language for status text. */
export type RenderState =
  | { kind: 'loading'; label: string; lang: string }
  | { kind: 'done'; text: string; lang: string; /** The formulas the text's `[[n]]` placeholders stand for. */ math?: Element[] }
  | { kind: 'error'; message: string; retryLabel: string; lang: string };

const hasText = (node: Node) => (node.textContent ?? '').trim() !== '';

/**
 * The innermost element holding all of `el`'s text, e.g. the <span> in `<a><svg/><span>Home</span></a>`.
 * Compact translations go there, inline after the text, instead of becoming an extra item in a
 * flex row (where browsers squeeze them to one character per line).
 */
function textHost(el: Element): Element {
  let host = el;
  for (;;) {
    if ([...host.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && hasText(n))) return host;
    const withText = [...host.children].filter((c) => !c.hasAttribute(YILIN_ATTR) && hasText(c));
    if (withText.length !== 1) return host;
    const next = withText[0]!;
    // A custom element (always hyphenated per the HTML spec) is a black box: whatever it does with
    // its light-DOM children is its own template's business, often a single <slot> that was never
    // meant to receive a second node. Appending our translation inside one is appending into code
    // we cannot see and did not write (MSN's "skip to content" link, a <fluent-button>, 2026-11-29
    // -- the component's own rendering of its light-DOM children did something unpredictable with
    // it). The translation goes after the custom element instead, as this container's own child,
    // same place a plain element with no text of its own would have put it.
    if (next.tagName.includes('-')) return host;
    host = next;
  }
}

const ownTranslation = (parent: Element) =>
  ([...parent.children].find((c) => c.getAttribute(YILIN_ATTR) === 'translation') as HTMLElement | undefined) ?? null;

/**
 * Where each paragraph's translation actually ended up. The node is normally inside the paragraph,
 * but `rescue()` may move it out of a box that was hiding it, and then no subtree search would find
 * it again. This map is the authoritative answer; the DOM search below stays as the fallback for
 * nodes this page load did not place itself.
 */
const placed = new WeakMap<Element, HTMLElement>();
/** The paragraph each translation node belongs to, for the audit that may have to withdraw it. */
const hostOf = new WeakMap<HTMLElement, Element>();

/**
 * Searches `el`'s own subtree for the translation it previously rendered, without relying on
 * `textHost(el)` landing on the same element it did at creation time. A paragraph whose content
 * reflows — a "show more" toggle appears once the text grows past one line — can shift where
 * `textHost` resolves to, and the old translation, appended under the old host, is then missed and
 * left behind while a new one is created elsewhere (seen on a listing site's dynamic text).
 * Stops at a nested element that is its own segment (`SEGMENT_ATTR`): its translation is its own.
 */
function findOwnTranslation(el: Element): HTMLElement | null {
  const known = placed.get(el);
  if (known?.isConnected) return known;
  const direct = ownTranslation(el);
  if (direct) return direct;
  for (const child of el.children) {
    if (child.hasAttribute(YILIN_ATTR) || child.hasAttribute(SEGMENT_ATTR)) continue;
    const found = findOwnTranslation(child);
    if (found) return found;
  }
  return null;
}

/** Find (or create) the translation node that belongs to `el`. */
function translationNode(el: Element, create: boolean, compact = false): HTMLElement | null {
  const existing = findOwnTranslation(el);
  if (existing || !create) return existing;
  const node = el.ownerDocument.createElement('span');
  node.setAttribute(YILIN_ATTR, 'translation');
  node.className = 'yilin-translation';

  // Shadow DOM has style encapsulation: a <style> in document.head does not reach elements
  // inside a shadow root. Inject a copy into the shadow root on first use.
  // `instanceof ShadowRoot` is unreliable in MV3 isolated worlds; use duck-typing instead.
  const root = el.getRootNode();
  if (root !== el.ownerDocument && _latestCss) {
    const sr = root as ShadowRoot;
    if (!sr.querySelector(`#${STYLE_ID}`)) {
      const styleEl = el.ownerDocument.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.setAttribute(YILIN_ATTR, 'style');
      styleEl.textContent = _latestCss;
      sr.append(styleEl);
    }
  }

  if (compact) textHost(el).append(node);
  else {
    const before = insertionPoint(el);
    if (before) before.parentNode!.insertBefore(node, before);
    else el.append(node);
  }
  placed.set(el, node);
  hostOf.set(node, el);
  return node;
}

/* ------------------------------------------------------------------ *
 * Rescuing translations the page's own layout hides
 * ------------------------------------------------------------------ */

/** Checked once per translation; set as soon as it has been measured, whether or not it moved. */
const CHECKED = Symbol('yilin-checked');
type Checkable = HTMLElement & { [CHECKED]?: true };

/**
 * Whether `node` is painting where the reader can see it.
 *
 * Height alone is not enough: a `-webkit-line-clamp` box gives the overflowing line a real height
 * and simply does not paint it, so the rect has to be compared against whatever clips it.
 */
function isVisible(node: HTMLElement): boolean {
  const rect = node.getBoundingClientRect();
  if (rect.height < 1 || rect.width < 1) return false;
  const view = node.ownerDocument.defaultView;
  if (!view?.getComputedStyle) return true;
  for (let box = node.parentElement; box; box = box.parentElement) {
    const style = view.getComputedStyle(box);
    const clamped = (style.webkitLineClamp || style.getPropertyValue('-webkit-line-clamp') || 'none') !== 'none';
    const clips = clamped || (style.overflow !== 'visible' && style.overflow !== '');
    if (!clips) {
      if (box.tagName === 'BODY') break;
      continue;
    }
    const limit = box.getBoundingClientRect();
    // A scrollable box is fine: the reader can reach the text. Only what is cut off for good counts.
    const reachable = style.overflowY === 'auto' || style.overflowY === 'scroll';
    if (!reachable && (rect.top >= limit.bottom - 1 || rect.bottom <= limit.top + 1)) return false;
    if (!reachable && (rect.left >= limit.right - 1 || rect.right <= limit.left + 1)) return false;
    if (box.tagName === 'BODY') break;
  }
  return true;
}

/**
 * Whether this translation is being rendered as a sliver: a column a few characters wide and many
 * lines tall, which is what happens when a block of text lands in a box that was never meant to
 * hold it (a responsive layout's hidden duplicate that gets shown, a flex item allowed to shrink
 * below its content, a narrow rail). MSN's footer did this: one row of legal links is a single
 * segment, and its translation stacked into a column one character wide beside the real footer.
 *
 * There is nowhere to move such a translation to — the box is the page's own, and every ancestor
 * is just as narrow — so the honest answer is to take it back out. The reader loses one line of
 * translation and keeps a page that looks the way its author built it.
 *
 * Deliberately measured rather than guessed at from CSS: the same shape arrives from flex, grid,
 * `writing-mode`, tables and absolute positioning, and no list of properties would cover them.
 */
function stacksIntoSliver(node: HTMLElement): boolean {
  if (node.dataset.compact !== undefined) return false;
  const text = (node.textContent ?? '').trim();
  if (text.length < 4) return false;
  const rect = node.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const view = node.ownerDocument.defaultView;
  const line = Number.parseFloat(view?.getComputedStyle(node).lineHeight ?? '') || 16;
  // Three lines or more of text in a box too narrow for a few characters: nothing reads like that.
  return rect.width < 80 && rect.height > line * 2.5;
}

/**
 * Whether this translation has pushed its own control past its edges — a button, tab or menu item
 * with a fixed width that now cuts off its label ("Make MSN my homepage" reading "MSN my homepage
 * 将 MSN 设"). Unlike a clamped paragraph there is nowhere better to put the text: a control's label
 * belongs inside the control. So this is the one case where the right answer is to give up and
 * leave the page as it was, rather than trade the original's legibility for the translation's.
 *
 * Only ever asked about compact (inline) translations, and only about horizontal overflow, which is
 * what a one-line label runs out of; a paragraph growing taller is normal and must not be touched.
 */
function crowdsOut(node: HTMLElement): boolean {
  if (node.dataset.compact === undefined) return false;
  const view = node.ownerDocument.defaultView;
  if (!view?.getComputedStyle) return false;
  for (let box = node.parentElement; box && box.tagName !== 'BODY'; box = box.parentElement) {
    const style = view.getComputedStyle(box);
    if (style.overflowX === 'visible' || style.overflowX === '') continue;
    if (style.overflowX === 'auto' || style.overflowX === 'scroll') return false; // Reachable by scrolling.
    return box.scrollWidth > box.clientWidth + 1;
  }
  return false;
}

/**
 * The nearest ancestor that clips, i.e. the box to step outside of. Stops before `body` and before
 * anything that holds more than this paragraph, so a rescued translation lands beside the text it
 * belongs to and never gets hoisted into page furniture.
 */
function clippingAncestor(node: HTMLElement, host: Element): Element | null {
  const view = node.ownerDocument.defaultView;
  if (!view?.getComputedStyle) return null;
  for (let box: Element | null = node.parentElement; box && box.tagName !== 'BODY'; box = box.parentElement) {
    const style = view.getComputedStyle(box);
    const clamped = (style.webkitLineClamp || style.getPropertyValue('-webkit-line-clamp') || 'none') !== 'none';
    if (clamped || (style.overflow !== 'visible' && style.overflow !== '')) return box;
    // Past the paragraph itself, only keep climbing through wrappers that hold nothing else.
    if (box !== host && box.children.length > 1) return null;
  }
  return null;
}

/**
 * Pages hide our translations in ways no list of CSS properties will ever cover: a headline clamped
 * to three lines, a card with a fixed height, a cell that only ever shows one row. Rather than
 * learn each site's trick, every freshly rendered translation is measured once on the next frame,
 * and one that is not actually on screen is moved just outside the box that was hiding it.
 *
 * This is what makes a site we have never seen work without a patch (MSN's feed, 2026-11-29: every
 * card headline is `-webkit-line-clamp: 3`, so every translation was fetched, inserted and never
 * painted — it read as "half the page didn't translate").
 *
 * Measuring forces layout, so the whole batch is read in one frame rather than per paragraph, and
 * each translation is checked exactly once: if it is still hidden where it was moved to, that is
 * the page's own doing and shoving it further out would only separate it from its text.
 */
const toCheck = new Set<Checkable>();
let frame = 0;

function runChecks(): void {
  frame = 0;
  const batch = [...toCheck];
  toCheck.clear();
  // Every read happens before every write, so the browser lays out once instead of once per node.
  const live = batch.filter((node) => node.isConnected && !node[CHECKED]);
  const verdicts = live.map((node) => ({ node, hidden: !isVisible(node), crowded: crowdsOut(node) || stacksIntoSliver(node) }));
  for (const { node, hidden, crowded } of verdicts) {
    node[CHECKED] = true;
    // A label that no longer fits its control, or a block stacked into a sliver: take the
    // translation back out. The page then looks exactly as it did before we touched it, which
    // beats a button reading "MSN my homepage 将 MSN 设" or a column one character wide.
    if (crowded) {
      const host = hostOf.get(node);
      if (host) {
        host.setAttribute(SKIP_ATTR, '');
        placed.delete(host);
      }
      node.remove();
      continue;
    }
    if (!hidden) continue;
    const host = node.closest(`[${SEGMENT_ATTR}]`) ?? node.parentElement;
    if (!host) continue;
    const box = clippingAncestor(node, host);
    if (box?.parentNode) box.after(node);
  }
  for (const node of batch) node[CHECKED] = true;
}

function checkSoon(node: HTMLElement, view: Window | null): void {
  if ((node as Checkable)[CHECKED]) return;
  // Marked by renderTranslation when the original was already a sliver before we touched it: this
  // translation is in accessibility-only content, and is left exactly where it was put.
  if (node.dataset.hiddenOriginal !== undefined) return;
  toCheck.add(node);
  if (frame || !view?.requestAnimationFrame) return;
  frame = view.requestAnimationFrame(runChecks);
}

/** Test seam: run the pending visibility checks now instead of waiting for the next frame. */
export function flushVisibilityChecks(): void {
  runChecks();
}

/** Whether our translation node is still attached to this paragraph (pages re-render and wipe it). */
export const hasTranslation = (el: Element) => translationNode(el, false) !== null;

/** `compact`: interface text in whole-page mode (menu item, button, label), shown inline after the text. */
/** Text, with each `[[n]]` replaced by a copy of the page's own formula; formulas the translation lost go at the end. */
function writeWithMath(node: HTMLElement, text: string, math: Element[] = []): void {
  if (math.length === 0) {
    node.textContent = text;
    return;
  }
  const used = new Set<number>();
  const copy = (formula: Element) => {
    const clone = formula.cloneNode(true) as Element;
    clone.removeAttribute('id');
    clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    return clone;
  };
  let last = 0;
  for (const match of text.matchAll(MATH_TOKEN)) {
    node.append(text.slice(last, match.index));
    last = match.index + match[0].length;
    const n = Number(match[1] ?? match[2]);
    if (n >= 1 && n <= math.length && !used.has(n)) {
      used.add(n);
      node.append(copy(math[n - 1]!));
    }
  }
  node.append(text.slice(last));
  math.forEach((formula, i) => {
    if (!used.has(i + 1)) node.append(' ', copy(formula));
  });
}

export function renderTranslation(el: Element, state: RenderState, segmentId: string, compact = false): void {
  // Withdrawn once, stays withdrawn. The controller puts our node back whenever it finds one
  // missing (a page that re-renders its own paragraphs would otherwise lose the translation), and
  // that rule and `runChecks`'s "take it back out" rule fought each other every time the page
  // mutated: removed, restored, removed again, with the button flickering between translating and
  // done (MSN, 2026-11-29). Whichever reason the audit had for withdrawing it still holds.
  if (el.hasAttribute(SKIP_ATTR)) return;
  // A paragraph whose actual text comes from something the page took out of normal flow --
  // position: fixed/absolute/sticky -- has nowhere safe for `append()` to put a translation.
  // Appending is a flow operation: the translation becomes a plain in-flow sibling, landing
  // wherever document flow puts it, while the real text renders at whatever fixed/absolute
  // coordinate the page gave it. Those are not the same place. MSN's "skip to content" link is a
  // `<fluent-button style="position: fixed; top: 36px">` several layers inside a plain `<div>`
  // that textHost()/insertionPoint() resolve the append to (a custom element, which we no longer
  // descend into); our translation landed 36px lower, in normal flow, instead of next to the real
  // text -- which read as "the English disappeared" (it never moved; the Chinese appeared
  // somewhere else on screen entirely). Checked on the element itself and one layer of children,
  // which is where `textHost()` can still land even after that fix -- not a deep walk, because
  // nothing past that is where an append would actually go. There is no general fix for appending
  // into an arbitrary out-of-flow context, so this is left untranslated rather than guessed at:
  // these are almost always navigational chrome (skip links, floating toggles), where a missing
  // translation costs nothing and a misplaced one costs a broken-looking page.
  const view = el.ownerDocument.defaultView;
  const outOfFlow = (e: Element) => {
    // getComputedStyle throws for some non-HTML elements jsdom's CSSOM does not fully support
    // (MathML's <math> among this file's own test fixtures) -- never a real page's own styling
    // question, so the honest answer there is "don't know", not "crash the whole render".
    try {
      const p = view?.getComputedStyle(e).position;
      return p === 'fixed' || p === 'absolute' || p === 'sticky';
    } catch {
      return false;
    }
  };
  if (view && (outOfFlow(el) || [...el.children].some(outOfFlow))) {
    el.setAttribute(SKIP_ATTR, '');
    return;
  }
  // A paragraph already pinned to a sliver before we touch it — typically one or two pixels on a
  // side — is the standard "visually hidden, screen readers only" technique (a skip-to-content
  // link is the usual example): not display:none or visibility:hidden, which isHidden() already
  // excludes, just clipped to nothing for sighted readers on purpose. The audit cannot tell that
  // apart from a paragraph a careless layout clipped by accident, and rescuing the first kind
  // means putting Chinese text where English was never meant to be seen either (MSN, 2026-11-29:
  // a skip-nav row, invisible in the original, had its translation pulled out into plain view).
  // Measured before anything is inserted, because a compact translation appended inside a 1px box
  // would otherwise be measured as part of a (still tiny) box that already contains it.
  const beforeRect = el.getBoundingClientRect?.();
  const visuallyHidden = !!beforeRect && beforeRect.width <= 2 && beforeRect.height <= 2 && beforeRect.width + beforeRect.height > 0;
  const node = translationNode(el, true, compact)!;
  if (visuallyHidden) node.dataset.hiddenOriginal = '';
  else delete node.dataset.hiddenOriginal;
  // Translation-only mode shrinks the original to nothing, so the size the translation should take over
  // is read now, from the paragraph as the page styles it.
  if (!node.style.getPropertyValue('--yilin-fs')) {
    el.removeAttribute(HOST_ATTR);
    const computed = el.ownerDocument.defaultView?.getComputedStyle(el);
    if (computed?.fontSize && computed.fontSize !== '0px') {
      node.style.setProperty('--yilin-fs', computed.fontSize);
      node.style.setProperty('--yilin-lh', computed.lineHeight || 'normal');
      // Margins written in em would shrink with the font, so the paragraph's spacing is carried over in pixels.
      node.style.setProperty('--yilin-mt', computed.marginTop || '0px');
      node.style.setProperty('--yilin-mb', computed.marginBottom || '0px');
    }
  }
  if (state.kind === 'done') el.setAttribute(HOST_ATTR, 'done');
  else el.removeAttribute(HOST_ATTR);
  node.dataset.state = state.kind;
  if (compact) node.dataset.compact = '';
  else delete node.dataset.compact;
  node.lang = state.lang;
  // Arabic reads right-to-left even inside a left-to-right page (and vice versa).
  node.dir = RTL_LANGUAGES.has(state.lang) ? 'rtl' : 'ltr';
  node.replaceChildren();
  if (state.kind === 'loading') {
    // A full "translating…" note would widen every menu item; an ellipsis is enough inline.
    node.textContent = compact ? '…' : state.label;
  } else if (state.kind === 'done') {
    // Translation output is untrusted: only ever written as text, never parsed as HTML.
    writeWithMath(node, state.text, state.math);
    // Only finished text is worth measuring: the loading ellipsis is about to be replaced anyway.
    checkSoon(node, el.ownerDocument.defaultView);
  } else {
    const retry = el.ownerDocument.createElement('button');
    retry.type = 'button';
    retry.setAttribute(RETRY_ATTR, segmentId);
    retry.textContent = state.retryLabel;
    // Interface text gets the retry button without the sentence explaining the failure. A menu
    // item, byline or tab is sized for its own label, so a full message reads as garbage in the
    // page ("Fluctus - Video 请先在设置中登录阅渡账号。" on MSN, 2026-11-29) — and the reader is
    // told what went wrong by the popup and the page banner regardless. Same reasoning as the
    // compact loading state above, which is an ellipsis rather than "translating…".
    if (compact) node.append(retry);
    else node.append(`${state.message} `, retry);
  }
}

export function removeTranslation(el: Element): void {
  translationNode(el, false)?.remove();
  placed.delete(el);
  el.removeAttribute(HOST_ATTR);
  el.removeAttribute(SKIP_ATTR);
}

export function removeAllTranslations(doc: Document): void {
  // A site like MSN keeps its whole feed inside shadow roots (159 of them on one load), and every
  // query below was scoped to `doc` alone -- `querySelectorAll` never crosses a shadow boundary, so
  // "显示原文" found nothing to undo in any of them. The translations stayed forever; only a page
  // with no shadow DOM at all (nothing to miss) ever actually got restored. Each root is walked the
  // same way the extractor itself does (`collectShadowRoots`), not just `doc`.
  const roots: (Document | ShadowRoot)[] = [doc, ...collectShadowRoots(doc.body)];
  for (const root of roots) {
    root.querySelectorAll(`[${YILIN_ATTR}]`).forEach((n) => n.remove());
    root.querySelectorAll(`[${HOST_ATTR}]`).forEach((n) => n.removeAttribute(HOST_ATTR));
    root.querySelectorAll(`[${SKIP_ATTR}]`).forEach((n) => n.removeAttribute(SKIP_ATTR));
    // Unwrap the paragraphs we wrapped, leaving the page exactly as it was found.
    root.querySelectorAll(`[${LINE_ATTR}]`).forEach((n) => n.replaceWith(...n.childNodes));
    (root === doc ? doc : (root as ShadowRoot)).querySelector(`#${STYLE_ID}`)?.remove();
  }
  doc.documentElement.removeAttribute(MODE_ATTR);
}

export function buildStyle(settings: Settings): string {
  // Values are sanitized in sanitizeSettings; color is a strict #rrggbb or empty.
  // By default the translation looks exactly like its original paragraph: it inherits
  // font family, size, weight, style, colour and line height from the element it sits in.
  const color = settings.color ? `color: ${settings.color} !important;` : 'color: inherit !important;';
  const size = settings.fontScale === 1 ? 'font-size: inherit !important;' : `font-size: ${settings.fontScale}em !important;`;
  // Logical properties put the marker on the reading-start side: left for LTR, right for Arabic.
  const border = settings.showBorder
    ? 'border: 0 !important; border-inline-start: 2px solid currentColor !important; padding-inline-start: 0.6em !important;'
    : 'border: 0 !important; padding-inline-start: 0 !important;';
  return `
span.yilin-translation[${YILIN_ATTR}="translation"] {
  display: block !important;
  margin: ${settings.gap}px 0 0 !important;
  font: inherit !important;
  ${size}
  letter-spacing: inherit !important;
  text-transform: none !important;
  text-align: inherit !important;
  white-space: normal !important;
  opacity: 1 !important;
  ${color}
  ${border}
}
/* A translation whose direction differs from the page (Arabic on an English page, or the reverse)
   aligns to its own reading start, so the text stays next to its marker line even when the page
   sets an explicit left/right alignment. */
:where([dir="ltr"], :root:not([dir="rtl"])) span.yilin-translation[${YILIN_ATTR}="translation"][dir="rtl"],
[dir="rtl"] span.yilin-translation[${YILIN_ATTR}="translation"][dir="ltr"] {
  text-align: start !important;
}
/* Whole-page mode: menus, buttons and labels get the translation on the same line ("Home 首页"),
   never wrapped character by character, so rows keep their height and alignment. */
span.yilin-translation[${YILIN_ATTR}="translation"][data-compact] {
  display: inline !important;
  margin: 0 !important;
  margin-inline-start: 0.4em !important;
  font-size: 0.9em !important;
  font-weight: normal !important;
  line-height: inherit !important;
  white-space: nowrap !important;
  flex-shrink: 0 !important;
  border: 0 !important;
  padding: 0 !important;
}
span.yilin-translation[${YILIN_ATTR}="translation"][data-state="loading"],
span.yilin-translation[${YILIN_ATTR}="translation"][data-state="error"] {
  font-size: 0.8em !important;
  opacity: 0.6;
}
span.yilin-translation[${YILIN_ATTR}="translation"] button[${RETRY_ATTR}] {
  all: revert;
  font-size: inherit;
  cursor: pointer;
}
/* Translation only: a paragraph with its translation on screen gives up its own text (font size 0 keeps
   its images and layout) and the translation takes over its size. Loading and failed paragraphs keep
   their original, so nothing blanks out while waiting. */
html[${MODE_ATTR}="translation"] [${HOST_ATTR}="done"] {
  font-size: 0 !important;
  line-height: 0 !important;
  letter-spacing: 0 !important;
}
html[${MODE_ATTR}="translation"] [${HOST_ATTR}="done"] span.yilin-translation[${YILIN_ATTR}="translation"] {
  font-size: calc(var(--yilin-fs, 1rem) * ${settings.fontScale}) !important;
  line-height: var(--yilin-lh, normal) !important;
  letter-spacing: normal !important;
  margin: var(--yilin-mt, 0px) 0 var(--yilin-mb, 0px) !important;
  padding: 0 !important;
  border: 0 !important;
}
html[${MODE_ATTR}="translation"] [${HOST_ATTR}="done"] span.yilin-translation[${YILIN_ATTR}="translation"][data-compact] {
  margin: 0 !important;
}`;
}

export function applyStyle(doc: Document, settings: Settings): void {
  _latestCss = buildStyle(settings);
  let style = doc.getElementById(STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STYLE_ID;
    style.setAttribute(YILIN_ATTR, 'style');
    (doc.head ?? doc.documentElement).append(style);
  }
  style.textContent = _latestCss;
  // Keep any shadow-root copies in sync when settings change (colour, font size, display mode…).
  // Use duck-typing: getRootNode() returns ShadowRoot or Document; not-document = shadow root.
  doc.querySelectorAll(`[${YILIN_ATTR}="translation"]`).forEach((el) => {
    const sr = el.getRootNode();
    if (sr !== doc) {
      const shadowStyle = (sr as ShadowRoot).querySelector(`#${STYLE_ID}`);
      if (shadowStyle) shadowStyle.textContent = _latestCss;
    }
  });
  const mode: DisplayMode = settings.displayMode;
  if (mode === 'translation') doc.documentElement.setAttribute(MODE_ATTR, 'translation');
  else doc.documentElement.removeAttribute(MODE_ATTR);
}

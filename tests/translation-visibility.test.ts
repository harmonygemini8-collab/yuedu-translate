// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushVisibilityChecks, removeAllTranslations, removeTranslation, renderTranslation } from '../src/content/renderer';

/**
 * Translations the page's own layout hides (doc/12 §27). jsdom does no layout, so the two things
 * the check reads — the rects and the computed overflow — are stubbed per test to describe the
 * situation under test. What is actually being tested is the decision made from those readings:
 * leave it, move it out of the box that hides it, or take it back out of a control it broke.
 */

const done = (text: string) => ({ kind: 'done' as const, text, lang: 'zh-CN' });
const rect = (top: number, bottom: number, left = 0, right = 200): DOMRect =>
  ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

/** Lays out the page for the stubbed reader: each element gets a rect, overflow and scroll size. */
function layout(spec: Map<Element, { rect: DOMRect; overflow?: string; clamp?: string; scrollWidth?: number; clientWidth?: number }>) {
  for (const [el, box] of spec) {
    el.getBoundingClientRect = () => box.rect;
    Object.defineProperty(el, 'scrollWidth', { value: box.scrollWidth ?? 0, configurable: true });
    Object.defineProperty(el, 'clientWidth', { value: box.clientWidth ?? 0, configurable: true });
  }
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
    const box = spec.get(el);
    const overflow = box?.overflow ?? 'visible';
    return {
      overflow,
      overflowX: overflow,
      overflowY: overflow,
      webkitLineClamp: box?.clamp ?? 'none',
      getPropertyValue: (name: string) => (name === '-webkit-line-clamp' ? (box?.clamp ?? 'none') : ''),
      fontSize: '16px',
      lineHeight: '20px',
      marginTop: '0px',
      marginBottom: '0px',
    } as unknown as CSSStyleDeclaration;
  });
}

const translationIn = (el: Element) => el.querySelector('[data-yilin="translation"]');

afterEach(() => vi.restoreAllMocks());

describe('a translation the page would hide', () => {
  it('moves out of a clamped headline, which never paints the line it was on', () => {
    // The MSN feed, 2026-11-29: every card headline is `-webkit-line-clamp: 3` and already uses
    // all three lines, so the translation was fetched, inserted and never shown. It read to the
    // reader as "this card didn't get translated".
    document.body.innerHTML = '<div id="card"><p id="title">A headline that already fills its three lines</p></div>';
    const card = document.getElementById('card')!;
    const title = document.getElementById('title')!;
    renderTranslation(title, done('一条已经占满三行的标题'), 's1');
    const node = translationIn(title)!;
    layout(new Map([
      [card, { rect: rect(0, 150) }],
      // The clamp gives the overflowing line a real height and simply does not paint it: the
      // translation's rect sits past the headline's own bottom edge.
      [title, { rect: rect(0, 60), overflow: 'hidden', clamp: '3' }],
      [node, { rect: rect(60, 80) }],
    ]));

    flushVisibilityChecks();
    expect(translationIn(title)).toBeNull();
    expect(title.nextElementSibling).toBe(node);
    expect(card.contains(node)).toBe(true); // Beside its headline, still inside the card.
  });

  it('leaves a translation alone when the page does show it', () => {
    document.body.innerHTML = '<div id="card"><p id="title">A short headline</p></div>';
    const card = document.getElementById('card')!;
    const title = document.getElementById('title')!;
    renderTranslation(title, done('一条短标题'), 's1');
    const node = translationIn(title)!;
    layout(new Map([
      [card, { rect: rect(0, 150) }],
      [title, { rect: rect(0, 80), overflow: 'hidden', clamp: '3' }],
      [node, { rect: rect(40, 60) }], // Inside the headline's box: painted.
    ]));

    flushVisibilityChecks();
    expect(translationIn(title)).toBe(node);
  });

  it('leaves it where it is when the box scrolls, because the reader can still reach it', () => {
    document.body.innerHTML = '<div id="card"><p id="title">A headline in a scrolling card</p></div>';
    const card = document.getElementById('card')!;
    const title = document.getElementById('title')!;
    renderTranslation(title, done('可滚动卡片里的标题'), 's1');
    const node = translationIn(title)!;
    layout(new Map([
      [card, { rect: rect(0, 150) }],
      [title, { rect: rect(0, 60), overflow: 'auto' }],
      [node, { rect: rect(60, 80) }],
    ]));

    flushVisibilityChecks();
    expect(translationIn(title)).toBe(node);
  });

  it('takes a compact label back out of a control it no longer fits', () => {
    // "Make MSN my homepage" became "MSN my homepage 将 MSN 设" -- the control cuts off its own
    // label. A button's label belongs in the button, so there is nowhere better to move it to;
    // the page is left exactly as it was found instead.
    document.body.innerHTML = '<button id="b">Make MSN my homepage</button>';
    const button = document.getElementById('b')!;
    renderTranslation(button, done('将 MSN 设为首页'), 's1', true);
    const node = translationIn(button)!;
    layout(new Map([
      [button, { rect: rect(0, 34), overflow: 'hidden', scrollWidth: 320, clientWidth: 190 }],
      [node, { rect: rect(0, 34, 100, 300) }],
    ]));

    flushVisibilityChecks();
    expect(translationIn(button)).toBeNull();
    expect(button.textContent).toBe('Make MSN my homepage');
  });

  it('keeps a compact label that still fits', () => {
    document.body.innerHTML = '<button id="b">Personalize</button>';
    const button = document.getElementById('b')!;
    renderTranslation(button, done('个性化设置'), 's1', true);
    const node = translationIn(button)!;
    layout(new Map([
      [button, { rect: rect(0, 34), overflow: 'hidden', scrollWidth: 180, clientWidth: 190 }],
      [node, { rect: rect(0, 34, 80, 170) }],
    ]));

    flushVisibilityChecks();
    expect(translationIn(button)).toBe(node);
  });

  it('never touches a translation whose original was already a sliver before we rendered it', () => {
    // The standard "visually hidden, screen readers only" technique (a skip-to-content link is the
    // usual example): not display:none, which isHidden() already excludes from translation
    // entirely, just clipped to a pixel or two inside an overflow:hidden box on purpose. Without
    // this guard the clipped box reads exactly like a clamped headline (doc/12 §27) and the
    // translation gets hoisted out of it -- showing Chinese text where English was never meant to
    // be seen either (MSN's skip-nav, 2026-11-29).
    document.body.innerHTML = '<div id="box"><a id="skip" href="#main">Skip to content</a></div>';
    const box = document.getElementById('box')!;
    const skip = document.getElementById('skip')!;
    // Already a sliver before any translation is rendered -- this is what the guard reads.
    skip.getBoundingClientRect = () => rect(0, 1, 0, 1);
    renderTranslation(skip, done('跳到内容'), 's1', true);
    const node = translationIn(skip)!;
    // A box the guard would otherwise have to be rescued out of, were it not skipped outright.
    layout(new Map([
      [box, { rect: rect(0, 1, 0, 1), overflow: 'hidden' }],
      [skip, { rect: rect(0, 1, 0, 1), overflow: 'hidden' }],
      [node, { rect: rect(0, 1, 0, 1) }],
    ]));
    flushVisibilityChecks();
    expect(translationIn(skip)).toBe(node);
    expect(skip.contains(node)).toBe(true);
  });

  it('takes a block translation back out when it stacks into a sliver', () => {
    // MSN's footer, 2026-11-29: one row of legal links is a single segment, and its translation
    // landed in a box a few characters wide, stacking into a column beside the real footer. Every
    // ancestor is just as narrow, so there is nowhere to move it to -- the page is left alone.
    document.body.innerHTML = '<div id="rail">Your Privacy Choices Consumer Health Privacy Terms of Use</div>';
    const rail = document.getElementById('rail')!;
    renderTranslation(rail, done('您的隐私选择 消费者健康隐私 使用条款'), 's1');
    const node = translationIn(rail)!;
    layout(new Map([
      [rail, { rect: rect(0, 74, 0, 138) }],
      [node, { rect: rect(0, 74, 0, 20) }], // 20px wide, 74px tall: one character per line.
    ]));

    flushVisibilityChecks();
    expect(translationIn(rail)).toBeNull();
    expect(rail.textContent).toBe('Your Privacy Choices Consumer Health Privacy Terms of Use');
  });

  it('stays withdrawn when the page is re-rendered, instead of fighting over it every scan', () => {
    // The controller puts our node back whenever it finds one missing, so a page that rebuilds its
    // own paragraphs keeps its translation. Against the audit's "take it back out" that became a
    // loop: removed, restored, removed, with the floating button flickering between translating
    // and done on every mutation MSN made (2026-11-29).
    document.body.innerHTML = '<div id="rail">Your Privacy Choices Consumer Health Privacy</div>';
    const rail = document.getElementById('rail')!;
    renderTranslation(rail, done('您的隐私选择 消费者健康隐私'), 's1');
    const node = translationIn(rail)!;
    layout(new Map([
      [rail, { rect: rect(0, 74, 0, 138) }],
      [node, { rect: rect(0, 74, 0, 20) }],
    ]));
    flushVisibilityChecks();
    expect(translationIn(rail)).toBeNull();

    // What the controller does on its next scan: sees no translation, renders one again.
    renderTranslation(rail, done('您的隐私选择 消费者健康隐私'), 's1');
    expect(translationIn(rail)).toBeNull();

    // Turning translation off and on is a fresh start, and leaves no trace of ours on the page.
    removeTranslation(rail);
    expect(rail.hasAttribute('data-yilin-skip')).toBe(false);
    renderTranslation(rail, done('您的隐私选择 消费者健康隐私'), 's1');
    expect(translationIn(rail)).not.toBeNull();
  });

  it('keeps a block translation in a column that is merely narrow, not a sliver', () => {
    document.body.innerHTML = '<div id="side">A sidebar note</div>';
    const side = document.getElementById('side')!;
    renderTranslation(side, done('侧栏说明'), 's1');
    const node = translationIn(side)!;
    layout(new Map([
      [side, { rect: rect(0, 60, 0, 160) }],
      [node, { rect: rect(20, 40, 0, 160) }], // 160px wide, one line: ordinary.
    ]));

    flushVisibilityChecks();
    expect(translationIn(side)).toBe(node);
  });

  it('restores a page whose paragraphs live inside shadow roots, not just document.body', () => {
    // MSN keeps its whole feed inside shadow roots -- 159 of them on one load. removeAllTranslations
    // queried `doc.querySelectorAll` alone, which never crosses a shadow boundary, so "显示原文"
    // found nothing to undo in any of them: the Chinese stayed forever, and only a page with no
    // shadow DOM at all (CNN, say) ever actually got restored. Reported by the reader as "restoring
    // the original doesn't work, just on this one site" -- it was every shadow-DOM site, not MSN
    // specifically; MSN is simply the one built entirely out of them.
    document.body.innerHTML = '<div id="host"></div>';
    const sr = document.getElementById('host')!.attachShadow({ mode: 'open' });
    sr.innerHTML = '<p id="card">A headline inside a shadow root.</p>';
    const card = sr.getElementById('card')!;
    renderTranslation(card, done('在影子根里的一条标题。'), 's1');
    expect(translationIn(card)).not.toBeNull();

    removeAllTranslations(document);
    expect(translationIn(card)).toBeNull();
    expect(card.hasAttribute('data-yilin-host')).toBe(false);
    expect(card.textContent).toBe('A headline inside a shadow root.');
  });

  it('leaves a paragraph untranslated when its text comes from something position: fixed', () => {
    // MSN's "skip to content" link, 2026-11-29, traced down to the exact mechanism with the
    // reader's own diagnostics: a <fluent-button style="position: fixed; top: 36px"> nested inside
    // a plain <div> (the segment, because the custom element's text otherwise merges into it).
    // Appending the translation to the div put it in normal document flow -- 36px further down,
    // wherever flow happened to place it -- while the real text kept rendering at its own fixed
    // viewport coordinate. Two different places on screen; the reader saw only the Chinese one and
    // reasonably concluded the English had vanished. It never moved.
    if (!customElements.get('fluent-button')) customElements.define('fluent-button', class extends HTMLElement {});
    document.body.innerHTML = '<div id="wrap"><fluent-button id="btn" style="position: fixed; top: 36px;">Skip to content</fluent-button></div>';
    const wrap = document.getElementById('wrap')!;
    const btn = document.getElementById('btn')!;
    renderTranslation(wrap, done('跳到内容'), 's1', true);
    expect(translationIn(wrap)).toBeNull();
    expect(wrap.hasAttribute('data-yilin-skip')).toBe(true);
    expect(btn.textContent).toBe('Skip to content');
  });

  it('never inserts a translation inside an unknown custom element', () => {
    // MSN's "skip to content" link is a <fluent-button class="skip-to-link stealth">Skip to
    // content</fluent-button> -- a custom element, always hyphenated per the HTML spec, wrapped in
    // a plain <div> that becomes the segment because nothing else in it carries words of its own.
    // textHost() used to walk all the way down into the custom element looking for its innermost
    // text-bearing node, and append our translation as a NEW light-DOM child of it -- a black box
    // whose own template does whatever it does with its children, often a single <slot> never
    // meant to receive a second node. The translation belongs in the wrapper we control, after the
    // custom element, not inside code we cannot see and did not write.
    if (!customElements.get('fluent-button')) customElements.define('fluent-button', class extends HTMLElement {});
    document.body.innerHTML = '<div id="wrap"><fluent-button id="btn" class="skip-to-link stealth">Skip to content</fluent-button></div>';
    const wrap = document.getElementById('wrap')!;
    const btn = document.getElementById('btn')!;
    renderTranslation(wrap, done('跳到内容'), 's1', true);
    const node = translationIn(wrap)!;
    expect(btn.contains(node)).toBe(false);
    expect(wrap.contains(node)).toBe(true);
    expect(btn.textContent).toBe('Skip to content');
  });

  it('puts a retry button, but never a sentence, into interface text that failed', () => {
    // MSN, 2026-11-29: a card byline read "Fluctus - Video 请先在设置中登录阅渡账号。" -- our
    // failure note written into the page as if it were content. The reader already learns what
    // went wrong from the popup; the label only needs a way to try again.
    document.body.innerHTML = '<span id="by">Fluctus - Video</span><p id="para">A whole sentence that failed.</p>';
    const byline = document.getElementById('by')!;
    const para = document.getElementById('para')!;
    const error = { kind: 'error' as const, message: '请先在设置中登录阅渡账号。', retryLabel: '重试', lang: 'zh-CN' };

    renderTranslation(byline, error, 's1', true);
    const label = translationIn(byline)!;
    expect(label.textContent).toBe('重试');
    expect(label.querySelector(`[data-yilin-retry]`)).not.toBeNull();

    // A paragraph has the room, so it still says what went wrong.
    renderTranslation(para, error, 's2');
    expect(translationIn(para)!.textContent).toBe('请先在设置中登录阅渡账号。 重试');
  });

  it('checks each translation once, so a page it cannot help is not fought over', () => {
    document.body.innerHTML = '<div id="card"><p id="title">A headline</p></div>';
    const card = document.getElementById('card')!;
    const title = document.getElementById('title')!;
    renderTranslation(title, done('一条标题'), 's1');
    const node = translationIn(title)!;
    layout(new Map([
      [card, { rect: rect(0, 150) }],
      [title, { rect: rect(0, 60), overflow: 'hidden', clamp: '3' }],
      [node, { rect: rect(60, 80) }],
    ]));

    flushVisibilityChecks();
    expect(title.nextElementSibling).toBe(node);
    // Still measured as hidden where it now sits; it must not be hoisted again.
    const parent = node.parentElement;
    flushVisibilityChecks();
    expect(node.parentElement).toBe(parent);
  });
});

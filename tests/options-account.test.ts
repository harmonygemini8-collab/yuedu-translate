// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planState, type Account } from '../src/shared/api';
import { CATALOGS, UI_LANGUAGES, createTranslator, type UiLang } from '../src/shared/i18n';
import { SUPPORT_EMAIL } from '../src/shared/links';
import { PAYMENT_ERROR_CODES } from '../src/shared/messages';

/**
 * The options page's account section (doc/27 §18.2, §22.1 item 11, §27.11): the real options.html
 * and options.ts, with `chrome.*`, `fetch`, `confirm` and `window.open` stubbed. The backend is a
 * fake answering `GET /v1/me` and `POST /v1/billing/cancel` -- nothing leaves the test.
 */

const API = 'https://api.test';
const LANG: UiLang = 'zh-CN';
const t = createTranslator(LANG);
const END = '2027-11-10T09:12:00.000Z';
const date = new Date(END).toLocaleDateString(LANG);

type Plan = Account['plan'];
const PLANS: Record<string, Plan> = {
  free: { id: 'free', status: 'free', periodEnd: null, renews: false, cancelAtPeriodEnd: false },
  yearly: { id: 'pro_yearly', status: 'active', periodEnd: END, renews: false, cancelAtPeriodEnd: false },
  renewing: { id: 'pro_monthly', status: 'active', periodEnd: END, renews: true, cancelAtPeriodEnd: false },
  canceling: { id: 'pro_monthly', status: 'canceling', periodEnd: END, renews: true, cancelAtPeriodEnd: true },
  granted: { id: 'pro_monthly', status: 'active', periodEnd: END, renews: false, cancelAtPeriodEnd: false },
};

interface Backend {
  plan: Plan;
  /** What `POST /v1/billing/cancel` answers; `null` = success. */
  cancelError: string | null;
  calls: { method: string; path: string; auth: string | null }[];
  /** Resolves the pending cancel request (lets a test look at the page while it is in flight). */
  hold?: Promise<void>;
}

function account(plan: Plan) {
  // Same shape as the real server's snapshot() (server/plans.ts): a Pro plan also carries the Pro
  // pools, matching every real `/v1/me` response -- not just free_daily, which was the only pool
  // this fixture had before doc/15 §4.7 needed a Pro quota list to test hiding free_daily from.
  const isFreePlan = plan.id === 'free' || plan.status === 'free';
  return {
    ok: true,
    user: { id: 'u_1', email: 'reader@example.com' },
    plan,
    quotas: {
      free_daily: { used: 0, limit: 20_000, resetAt: '2026-11-12T00:00:00.000Z' },
      ...(isFreePlan ? {} : { pro_standard: { used: 8_000, limit: 5_000_000, resetAt: '2026-12-17T00:00:00.000Z' } }),
    },
    engines: {},
  };
}

const event = () => ({ addListener: vi.fn() });

async function openOptions(plan: Plan, options: { confirm?: boolean[] } = {}) {
  const html = readFileSync(join(__dirname, '..', 'src', 'options', 'options.html'), 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;

  const backend: Backend = { plan, cancelError: null, calls: [] };
  const store: Record<string, unknown> = { sessionToken: 'tok_1', uiLang: LANG, privacyAcknowledged: true };
  vi.stubGlobal('__YILIN_API_BASE__', API);
  vi.stubGlobal('__YILIN_PUBLIC__', true);
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ version: '9.9.9' }), getURL: (p: string) => p },
    storage: {
      onChanged: event(),
      local: {
        get: vi.fn(async (key: string | string[] | null) => {
          if (key === null) return { ...store };
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(store, values)),
        remove: vi.fn(async (key: string) => void delete store[key]),
        clear: vi.fn(async () => {}),
      },
    },
    permissions: { onAdded: event(), onRemoved: event(), contains: vi.fn(async () => false), request: vi.fn(async () => false), remove: vi.fn(async () => true) },
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = url.replace(API, '');
    const method = init.method ?? 'GET';
    backend.calls.push({ method, path, auth: (init.headers as Record<string, string> | undefined)?.Authorization ?? null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (method === 'GET' && path === '/v1/me') return json(200, account(backend.plan));
    if (method === 'POST' && path === '/v1/auth/link-state') return json(200, { ok: true });
    if (method === 'POST' && path === '/v1/billing/cancel') {
      if (backend.hold) await backend.hold;
      if (backend.cancelError) return json(backend.cancelError === 'BILLING_UNAVAILABLE' ? 503 : 400, { ok: false, error: backend.cancelError });
      backend.plan = PLANS.canceling!;
      return json(200, { ok: true, status: 'canceling', periodEnd: END });
    }
    return json(404, { ok: false, error: 'NOT_FOUND' });
  }));
  const answers = [...(options.confirm ?? [])];
  const confirm = vi.fn(() => answers.shift() ?? false);
  vi.stubGlobal('confirm', confirm);
  const open = vi.fn();
  vi.stubGlobal('open', open);
  window.open = open;

  vi.resetModules();
  await import('../src/options/options');
  await until(() => !$('signed-in').hidden);
  return { backend, confirm, open };
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;
/** Visible within the account card (the section itself stays hidden until its menu item is clicked). */
const shown = (id: string) => {
  for (let el: HTMLElement | null = $(id); el && el.id !== 'account'; el = el.parentElement) if (el.hidden) return false;
  return true;
};

async function until(check: () => boolean, ms = 2_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for the page');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Which of the three buttons are on screen. */
const buttons = () => ['acc-upgrade', 'acc-buy-again', 'acc-cancel'].filter(shown);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = '';
});

describe('planState: which of the five states GET /v1/me describes', () => {
  it('maps every combination the server writes', () => {
    expect(planState(PLANS.free!)).toBe('free');
    expect(planState(PLANS.yearly!)).toBe('yearly');
    expect(planState(PLANS.renewing!)).toBe('renewing');
    expect(planState(PLANS.canceling!)).toBe('canceling');
    expect(planState(PLANS.granted!)).toBe('granted');
    // A monthly restored after a won dispute: `canceling`, no longer renewing (doc/27 §27.7).
    expect(planState({ id: 'pro_monthly', status: 'canceling', periodEnd: END, renews: false, cancelAtPeriodEnd: false })).toBe('canceling');
    // A server older than these fields: no button is safer than a wrong one.
    expect(planState({ id: 'pro_monthly', status: 'active', periodEnd: END })).toBe('granted');
    expect(planState({ id: 'pro_yearly', status: 'active', periodEnd: END })).toBe('yearly');
  });
});

describe('options page account section (doc/27 §22.1 item 11)', () => {
  it('free: "免费" and an "升级 VIP" button that opens the website pricing section in a new tab; the old trial line is gone', async () => {
    const { open, backend } = await openOptions(PLANS.free!);
    expect($('acc-plan').textContent).toBe(t('account.planFree'));
    expect(buttons()).toEqual(['acc-upgrade']);
    expect($('acc-upgrade').textContent).toBe('升级 VIP');
    expect($('acc-upgrade').classList.contains('primary')).toBe(true);
    $('acc-upgrade').click();
    // Opens only after the handoff attempt settles (doc/15 §5.4: a link-state POST first); the
    // resulting URL carries a one-time `handoff` param on top of the plain pricing link.
    await until(() => open.mock.calls.length > 0);
    const [freeUrl, freeTarget, freeFeatures] = open.mock.calls[0]!;
    const freeU = new URL(freeUrl as string);
    expect(`${freeU.origin}${freeU.pathname}${freeU.hash}`).toBe('https://getyuedu.com/#pricing');
    expect(freeU.searchParams.get('lang')).toBe('zh-CN');
    expect(freeU.searchParams.get('handoff')).toMatch(/^[0-9a-f-]{36}$/);
    expect([freeTarget, freeFeatures]).toEqual(['_blank', 'noopener']);
    // Nothing is bought inside the extension: no billing call at all.
    expect(backend.calls.filter((c) => c.path.startsWith('/v1/billing'))).toEqual([]);
    expect(document.getElementById('acc-trial')).toBeNull();
    expect(document.body.textContent).not.toMatch(/试用|邀请试用/);
  });

  it('lists a Pro account\'s own pool before free_daily -- still shown, since a task-shaped job falls back to it once pro_standard runs out (doc/15 §4.7/§2.4)', async () => {
    await openOptions(PLANS.yearly!);
    const names = [...$('acc-quotas').querySelectorAll('.quota-head span')].map((el) => el.textContent ?? '');
    const standardIndex = names.findIndex((n) => n.includes(t('account.pool.pro_standard')));
    const freeIndex = names.findIndex((n) => n.includes(t('account.pool.free_daily')));
    expect(standardIndex).toBeGreaterThanOrEqual(0);
    expect(freeIndex).toBeGreaterThanOrEqual(0);
    expect(standardIndex).toBeLessThan(freeIndex);
  });

  it('a free account still shows free_daily -- it is the only pool it has', async () => {
    await openOptions(PLANS.free!);
    const names = [...$('acc-quotas').querySelectorAll('.quota-head span')].map((el) => el.textContent);
    expect(names.some((n) => n?.includes(t('account.pool.free_daily')))).toBe(true);
  });

  it('yearly: the end date, "不自动续费", and "续购一年" to the yearly confirmation page; no cancel button', async () => {
    const { open } = await openOptions(PLANS.yearly!);
    expect($('acc-plan').textContent).toBe(`VIP 有效期至 ${date}（不自动续费）`);
    expect(buttons()).toEqual(['acc-buy-again']);
    $('acc-buy-again').click();
    await until(() => open.mock.calls.length > 0);
    const [url] = open.mock.calls[0]!;
    const u = new URL(url as string);
    expect(u.pathname).toBe('/billing/confirm.html');
    expect(u.searchParams.get('plan')).toBe('pro_yearly');
    expect(u.searchParams.get('lang')).toBe('zh-CN');
  });

  it('续购一年 hands the extension\'s own session off to the website (doc/15 §5.4), so a stale website login cannot buy onto the wrong account', async () => {
    const { open, backend } = await openOptions(PLANS.yearly!);
    $('acc-buy-again').click();
    await until(() => open.mock.calls.length > 0);
    const [url] = open.mock.calls[0]!;
    const u = new URL(url as string);
    expect(u.pathname).toBe('/billing/confirm.html');
    expect(u.searchParams.get('handoff')).toMatch(/^[0-9a-f-]{36}$/); // a crypto.randomUUID()
    const linkStateCall = backend.calls.find((c) => c.path === '/v1/auth/link-state');
    expect(linkStateCall).toMatchObject({ method: 'POST' });
  });

  it('monthly, renewing: "到期自动续费" and a "取消订阅" button only', async () => {
    await openOptions(PLANS.renewing!);
    expect($('acc-plan').textContent).toBe(`VIP 本期至 ${date}，到期自动续费`);
    expect(buttons()).toEqual(['acc-cancel']);
    expect($('acc-cancel').textContent).toBe('取消订阅');
  });

  it('monthly, already cancelled: "到期后不再续费" and no button at all -- nothing offers a second cancel', async () => {
    await openOptions(PLANS.canceling!);
    expect($('acc-plan').textContent).toBe(`VIP 本期至 ${date}，到期后不再续费`);
    expect(buttons()).toEqual([]);
    expect($('acc-billing').hidden).toBe(true);
  });

  it('manual grant: just the end date -- nothing to cancel and nothing to "buy again"', async () => {
    await openOptions(PLANS.granted!);
    expect($('acc-plan').textContent).toBe(`VIP 有效期至 ${date}`);
    expect(buttons()).toEqual([]);
    expect($('acc-billing').hidden).toBe(true);
  });

  it('cancel takes two clicks: the button, then OK in the confirm; "Cancel" in the confirm sends nothing', async () => {
    const { backend, confirm } = await openOptions(PLANS.renewing!, { confirm: [false, true] });

    $('acc-cancel').click();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]).toEqual([`取消后不再自动续费，VIP 可用到 ${date}。确定取消订阅吗？`]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(backend.calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(buttons()).toEqual(['acc-cancel']);

    let release!: () => void;
    backend.hold = new Promise<void>((resolve) => (release = resolve));
    $('acc-cancel').click();
    expect(confirm).toHaveBeenCalledTimes(2);
    await until(() => backend.calls.some((c) => c.method === 'POST'));
    // In flight: the button cannot be pressed again.
    expect(($('acc-cancel') as HTMLButtonElement).disabled).toBe(true);
    release();

    await until(() => !shown('acc-cancel'));
    expect(backend.calls.filter((c) => c.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/billing/cancel', auth: 'Bearer tok_1' }]);
    expect($('acc-plan').textContent).toBe(`VIP 本期至 ${date}，到期后不再续费`);
    expect(buttons()).toEqual([]);
    expect($('acc-status').textContent).toBe('');
    // ... and the account is read again behind the immediate update.
    const mes = () => backend.calls.filter((c) => c.path === '/v1/me').length;
    await until(() => mes() >= 2);
    expect($('acc-plan').textContent).toBe(`VIP 本期至 ${date}，到期后不再续费`);
  });

  it('cancel failure (Stripe down): the shared message, the state and the button stay as they were', async () => {
    const { backend } = await openOptions(PLANS.renewing!, { confirm: [true] });
    backend.cancelError = 'BILLING_UNAVAILABLE';
    $('acc-cancel').click();
    await until(() => $('acc-status').textContent !== '');
    expect($('acc-status').textContent).toBe('支付服务暂时不可用，请稍后再试。');
    expect($('acc-plan').textContent).toBe(`VIP 本期至 ${date}，到期自动续费`);
    expect(buttons()).toEqual(['acc-cancel']);
    expect(($('acc-cancel') as HTMLButtonElement).disabled).toBe(false);
  });

  it('NOT_APPLICABLE (it had already ended elsewhere): says so and shows what is true now', async () => {
    const { backend } = await openOptions(PLANS.renewing!, { confirm: [true] });
    backend.cancelError = 'NOT_APPLICABLE';
    backend.plan = PLANS.free!; // what GET /v1/me now answers
    $('acc-cancel').click();
    await until(() => shown('acc-upgrade'));
    expect($('acc-status').textContent).toBe(t('paymentError.NOT_APPLICABLE'));
    expect($('acc-plan').textContent).toBe(t('account.planFree'));
  });

  it('every payment error code reaches the reader as its own catalog text, ACCOUNT_BLOCKED with the support address', async () => {
    const { backend } = await openOptions(PLANS.renewing!, { confirm: PAYMENT_ERROR_CODES.map(() => true) });
    for (const code of PAYMENT_ERROR_CODES) {
      if (code === 'NOT_APPLICABLE') continue; // re-reads the account; covered above
      backend.cancelError = code;
      $('acc-status').textContent = '';
      $('acc-cancel').click();
      await until(() => $('acc-status').textContent !== '');
      expect($('acc-status').textContent, code).toBe(t(`paymentError.${code}`, { email: SUPPORT_EMAIL }));
    }
    expect($('acc-status').textContent).toContain(SUPPORT_EMAIL);
  });
});

describe('payment error wording (doc/27 §15.1)', () => {
  it('every code has text in all seven languages; ACCOUNT_BLOCKED asks to write to us and never says "try again later"', () => {
    for (const lang of Object.keys(UI_LANGUAGES) as UiLang[]) {
      for (const code of PAYMENT_ERROR_CODES) {
        const text = CATALOGS[lang][`paymentError.${code}`];
        expect(text, `${lang} ${code}`).toBeTruthy();
        // Actually translated, not the Chinese source copied across.
        if (lang !== 'zh-CN') expect(text, `${lang} ${code}`).not.toBe(CATALOGS['zh-CN'][`paymentError.${code}`]);
      }
      const blocked = CATALOGS[lang]['paymentError.ACCOUNT_BLOCKED'];
      expect(blocked, lang).toContain('{email}');
      // Internal mechanics stay internal.
      expect(blocked, lang).not.toMatch(/payment_blocked|fingerprint|HMAC|指纹|指紋/i);
    }
    expect(CATALOGS.en['paymentError.ACCOUNT_BLOCKED']).not.toMatch(/try again/i);
  });

  it('no catalog still offers or implies a VIP trial', () => {
    for (const lang of Object.keys(UI_LANGUAGES) as UiLang[]) {
      expect(Object.keys(CATALOGS[lang]), lang).not.toContain('account.vipTrial');
      expect(JSON.stringify(CATALOGS[lang]), lang).not.toMatch(/试用|試用|trial|dùng thử|percubaan|التجريبية/i);
    }
  });
});

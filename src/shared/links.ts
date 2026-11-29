/**
 * Public addresses shown in the extension UI. Keep them in sync with
 * `website/src/config.ts` and the store listing in `release/store/listing.md`.
 */

/** Promotional website (see doc/13 §4 for the domain). */
export const HOMEPAGE_URL = 'https://getyuedu.com/';

/** Privacy policy page on the website; the same text also lives in the options page. */
export const PRIVACY_URL = 'https://getyuedu.com/privacy.html';

/** Document (PDF) translation page on the website — "PDF Pro" and the native pipeline both live here (doc/24 §7.4.6/§7.4.33); the extension itself has no in-page document upload, so this just opens a new tab. */
export const FILES_URL = 'https://getyuedu.com/files.html';

/**
 * Where "Upgrade to VIP" goes: the pricing section of the homepage, in the reader's language
 * (the site honours `?lang=`). Buying always happens on the website, never inside the extension
 * (doc/27 §4.1 ①, §18.2): the confirmation page with its two required tick boxes is the legal
 * record of what the buyer agreed to.
 */
export const pricingUrl = (lang: string) => `${HOMEPAGE_URL}?lang=${encodeURIComponent(lang)}#pricing`;

/**
 * "Buy another year" for a yearly buyer: straight to the yearly confirmation page, the same address
 * the expiry-reminder e-mails use (server/mailer.ts `renewUrl`). A repurchase goes through exactly
 * the same flow as the first purchase (doc/27 §4.1 ⑨).
 */
export const renewYearlyUrl = (lang: string) => `${HOMEPAGE_URL}billing/confirm.html?plan=pro_yearly&lang=${encodeURIComponent(lang)}`;

/** Address for support and privacy questions, identical to the website's CONTACT_EMAIL. */
export const SUPPORT_EMAIL = 'support@getyuedu.com';

/** Chrome Web Store listing — same id as `website/src/config.ts` `STORE_URL`. */
export const CHROME_STORE_URL = 'https://chromewebstore.google.com/detail/kkljbeemilljlhcaegenbfldkkgemobe';

/** AMO listing — same address as `website/src/config.ts` `FIREFOX_URL`. */
export const FIREFOX_STORE_URL = 'https://addons.mozilla.org/en-US/firefox/addon/%E9%98%85%E6%B8%A1-%E5%8F%8C%E8%AF%AD%E5%AF%B9%E7%85%A7%E7%BF%BB%E8%AF%91-yuedu-translate/';

/**
 * Which store listing to send the reader to for a rating. There is no Firefox-only global at
 * build time to branch on here (see `scripts/manifest.mjs`'s comment on why not), so this reads
 * the one thing that already tells the two apart at runtime: Firefox's own UA token, the same
 * signal `src/shared/api.ts` already uses for "Edg/" (Edge vs Chrome) in the sign-in device name.
 */
export const storeUrlFor = (userAgent: string): string => (userAgent.includes('Firefox/') ? FIREFOX_STORE_URL : CHROME_STORE_URL);

/**
 * How many top-level pages the reader has had translated before the store-rating prompt offers
 * itself (doc/03 FR-38 §rating). Picked, not measured: low enough that most active readers reach
 * it within their first week, high enough that the prompt means "this person actually uses it"
 * rather than "installed it five minutes ago."
 */
export const RATING_PROMPT_THRESHOLD = 20;

/** Version from the manifest; falls back to an empty string outside the extension (tests, demo page). */
export const extensionVersion = (): string => globalThis.chrome?.runtime?.getManifest?.().version ?? '';

declare const __YILIN_BUILD__: string;
/** Which build this is: the commit and the time it was made. */
export const buildStamp = (): string => (typeof __YILIN_BUILD__ === 'string' ? __YILIN_BUILD__ : 'dev');

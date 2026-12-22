// The product's own marks: name, owner, logo and donate link. Fixed in the code on purpose (not a
// setting), so they read the same on every server. They change only with a new HSE - BEnd version.
export { PRODUCT_NAME } from './kit';

/** Shown as "© <year> <owner> · Open source (Apache-2.0)". */
export const COPYRIGHT_OWNER = 'HSE - BEnd';
export const COPYRIGHT_FROM = 2026;
/** The logo file in client/public (e.g. '/logo.svg'); empty = the drawn mark. */
export const LOGO_URL = '/logo.svg';
/** Shown next to the version number; empty once it is a final release. */
export const RELEASE_STAGE = 'beta';
/** Where the Donate buttons go; empty = "coming soon". */
export const DONATE_URL = 'https://opencollective.com/hselganayeni';

/** The product's privacy policy (the app stores ask for it inside the app too). */
export const PRIVACY_URL = 'https://bend.hselganayeni.com/privacy';

export const copyrightLine = (now = new Date().getFullYear()) =>
  `© ${COPYRIGHT_FROM}${now > COPYRIGHT_FROM ? `–${now}` : ''} ${COPYRIGHT_OWNER} · Open source (Apache-2.0)`;

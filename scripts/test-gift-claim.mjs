import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [page, script, vercelSource, sitemap, home, join, legalApi] = await Promise.all([
  read('gift-claim.html'), read('assets/gift-claim.v5.js'), read('vercel.json'),
  read('sitemap.xml'), read('index.html'), read('join.html'), read('api/legal-versions.js'),
]);

const sandbox = { window: {}, Intl, Date, Number };
vm.runInNewContext(script, sandbox);
const claim = sandbox.window.DPC_GIFT_CLAIM;
const plain = (value) => JSON.parse(JSON.stringify(value));

// ─── Backend routing ────────────────────────────────────────────────────────
assert.equal(claim.backendForHost('www.downtownpourcollective.com').url, 'https://ebiuspbgzggrdiaswpcc.supabase.co');
assert.equal(claim.backendForHost('downtownpourcollective.com').url, 'https://ebiuspbgzggrdiaswpcc.supabase.co');
assert.equal(claim.backendForHost('localhost').url, 'https://hohbsqkmrlhkstojfdgx.supabase.co');
assert.equal(claim.backendForHost('dpc-web-git-x-brandis-projects-65a11cb6.vercel.app').url,
  'https://hohbsqkmrlhkstojfdgx.supabase.co');
for (const host of ['evil.example', 'downtownpourcollective.com.evil.example', 'other-brandis-projects-65a11cb6.vercel.app']) {
  assert.equal(claim.backendForHost(host), null, `${host} must not reach a backend`);
}
for (const [host, ref] of [['www.downtownpourcollective.com', 'ebiuspbgzggrdiaswpcc'], ['localhost', 'hohbsqkmrlhkstojfdgx']]) {
  const payload = JSON.parse(Buffer.from(claim.backendForHost(host).anonKey.split('.')[1], 'base64url').toString());
  assert.equal(payload.role, 'anon', 'only a browser-safe anon key ships in the page');
  assert.equal(payload.ref, ref, 'each host carries its own project key');
}
console.log('PASS: gift claim sends production hosts to production and previews to staging only, with anon keys');

// ─── Token ──────────────────────────────────────────────────────────────────
const token = 'A'.repeat(42) + '_';
assert.equal(claim.readToken(`#${token}`), token);
for (const hash of ['', '#', `#${token}x`, `#${'A'.repeat(42)}=`, `#invite=${token}`]) {
  assert.equal(claim.readToken(hash), '', `${hash} must be refused`);
}
console.log('PASS: the claim token is read from the fragment only in the gift token shape');

// ─── Preview ────────────────────────────────────────────────────────────────
const legal = { tos: '3.2', privacy: '4.11', member_terms: 'mt-1', auto_renewal: 'ar-1' };
const unclaimed = { success: true, data: { state: 'paid_unclaimed', circle: 'cellar', term_months: 3,
  giver_name: ' Pat ', personal_message: ' Cheers! ', legal_versions: legal } };
assert.deepEqual(plain(claim.readPreview(unclaimed)), { state: 'paid_unclaimed', circle: 'cellar', termMonths: 3,
  giverName: 'Pat', personalMessage: 'Cheers!', legalVersions: legal });
assert.deepEqual(plain(claim.readPreview({ success: true, data: { state: 'claimed', circle: 'tap', term_months: 1 } })),
  { state: 'claimed', circle: 'tap', termMonths: 1 });
for (const body of [null, {}, { success: false, error: { code: 'GIFT_CLAIM_NOT_ENABLED' } },
  { success: true, data: { ...unclaimed.data, circle: 'gold' } },
  { success: true, data: { ...unclaimed.data, term_months: 2 } },
  { success: true, data: { ...unclaimed.data, state: 'voided' } },
  { success: true, data: { ...unclaimed.data, legal_versions: { ...legal, auto_renewal: undefined } } },
  { success: true, data: { ...unclaimed.data, legal_versions: { ...legal, tos: 'v 1' } } },
  { success: true, data: { ...unclaimed.data, giver_name: null } }]) {
  assert.equal(claim.readPreview(body), null, `must fail closed for ${JSON.stringify(body)}`);
}
assert.equal(claim.legalMatchesPublished(legal), true);
assert.equal(claim.legalMatchesPublished({ ...legal, tos: '3.1' }), false, 'a superseded Terms version is never accepted');
assert.equal(claim.legalMatchesPublished({ ...legal, privacy: '4.10' }), false, 'a superseded Privacy version is never accepted');
assert.equal(claim.PUBLISHED_TOS_VERSION, /PUBLISHED_TOS_VERSION = '([^']+)'/.exec(legalApi)[1],
  'gift claim pins the same Terms version as api/legal-versions.js');
assert.equal(claim.PUBLISHED_PRIVACY_VERSION, /PUBLISHED_PRIVACY_VERSION = '([^']+)'/.exec(legalApi)[1],
  'gift claim pins the same Privacy version as api/legal-versions.js');
console.log('PASS: gift preview fails closed on malformed data or unpublished legal versions');

// ─── Claim body and result ──────────────────────────────────────────────────
const body = claim.buildClaimBody(token, { firstName: ' Sam ', lastName: ' Lee ', over21: true }, legal);
assert.deepEqual(Object.keys(body).sort(), ['action', 'first_name', 'last_name', 'legal_versions', 'over_21', 'token'],
  'the claim body has exactly the fields gift-claim accepts');
assert.deepEqual(Object.keys(body.legal_versions).sort(), ['auto_renewal', 'member_terms', 'privacy', 'tos']);
assert.equal(body.action, 'claim');
assert.equal(body.first_name, 'Sam');
assert.equal(body.over_21, true);
assert.deepEqual(plain(body.legal_versions), legal, 'the exact previewed tuple is sent back');
assert.deepEqual(plain(claim.readClaimResult({ success: true, data: { status: 'ready', circle: 'cellar', term_months: 3,
  term_ends_at: '2027-04-04T18:00:00.000Z', message: 'Ready.' } })),
  { status: 'ready', circle: 'cellar', termMonths: 3, termEndsAt: '2027-04-04T18:00:00.000Z', message: 'Ready.' });
for (const result of [null, { success: false }, { success: true, data: { status: 'provisioned' } }]) {
  assert.equal(claim.readClaimResult(result), null);
}
assert.equal(claim.pacificDate('2027-04-05T06:30:00.000Z'), 'April 4, 2027', 'term end is shown as a Pacific date');
assert.equal(claim.giftLabel('reserve', 1), '1-month Reserve Circle membership');
assert.match(script, /action: 'resume'/, 'the original claimant can resume after a lost session');
assert.match(script, /'request-gift-code'/);
assert.match(script, /'verify-gift-code'/);
assert.doesNotMatch(script, /localStorage|sessionStorage|document\.cookie/, 'the verified session is never persisted');
console.log('PASS: gift claim sends the contract body and supports resume');

// ─── Page structure and language ────────────────────────────────────────────
const visible = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
for (const id of ['gift-preview', 'identity-form', 'code-form', 'claim-form', 'claim-done']) {
  assert.match(page, new RegExp(`id="${id}" hidden`), `${id} starts hidden until the preview loads`);
}
assert.match(page, /<p id="gift-unavailable" hidden>Gift memberships aren't available yet/);
assert.match(page, /href="\/terms"/);
assert.match(page, /href="\/privacy"/);
assert.match(page, /photo ID/);
assert.match(page, /21 or older/);
assert.match(page, /href="https:\/\/apps\.apple\.com\/us\/app\/downtown-pour-collective\/id6785630399"/, 'success links the App Store');
assert.match(page, /href="https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.brandilu\.dpc"/, 'success links Google Play');
const storeLinks = page.match(/<a class="store-link"[^>]*>/g) || [];
assert.equal(storeLinks.length, 2, 'one App Store and one Google Play link');
for (const store of storeLinks) {
  assert.match(store, /rel="noopener noreferrer"/, 'store links never carry a referrer from the private claim page');
}
assert.match(page, /<script src="\/assets\/gift-claim\.v5\.js" defer><\/script>/,
  'the page loads the claim script under a new name, so a cached copy of the old script cannot be used');
assert.doesNotMatch(page, /gift-claim\.v[1234]\.js/);
// Recipient checkbox wording per counsel (December 16, 2026): no automatic renewal terms; every document is linked.
assert.match(page, /I agree to the <a href="\/terms" target="_blank" rel="noopener noreferrer">Terms of Service<\/a>, <a href="\/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy<\/a>, <a href="\/member-terms" target="_blank" rel="noopener noreferrer">Member Terms and Redemption Policy<\/a>, and <a href="\/gift-terms" target="_blank" rel="noopener noreferrer">Gift Membership Purchase Terms<\/a>\./);
assert.doesNotMatch(page, /automatic renewal terms/);
// Same benefit wording before and after claim as the purchase page (Decision #64).
assert.match(page, /you're a regular member with 5 Membership Pours each month/);
assert.doesNotMatch(page, /up to (five|5)/i, 'the claim page never says "up to five"');
assert.doesNotMatch(page, /independent (partner|restaurants|venues)/i, 'say locally-owned: "independent" reads as the local paper');
assert.match(page, /Members visit locally-owned partner venues each month/);
assert.match(page, /<p id="gift-about" class="note" hidden>Downtown Pour Collective is a local membership community/);
assert.match(script, /\$\('gift-about'\)\.hidden = !\(mode === 'claim'/, 'the about note shows only with an unclaimed gift');
assert.match(script, /\$\('done-welcome'\)\.hidden = result\.status === 'support'/, 'no welcome or app links when support must step in');
const welcome = visible(page.slice(page.indexOf('<div id="done-welcome">'), page.indexOf('<button id="check-again"')));
assert.match(welcome, /5 Membership Pours each month/);
assert.match(welcome, /downtown Livermore/);
assert.match(welcome, /ends on its own/);
assert.match(welcome, /live screen and your photo ID/);
assert.match(welcome, /Choose Email me a code/, 'the sign-in instructions stay with the app links');
for (const circle of ['tap', 'cellar', 'reserve']) {
  assert.match(page, new RegExp(`<div class="done-circle__item" data-circle="${circle}" hidden>`), `the welcome can name the ${circle} Circle`);
}
assert.match(script, /item\.hidden = item\.getAttribute\('data-circle'\) !== result\.circle/, 'only the recipient’s own Circle is shown');
assert.match(page, /<link rel="stylesheet" href="\/assets\/glass-fonts\.v1\.css">\n<link rel="stylesheet" href="\/assets\/gift-brand\.v3\.css">/,
  'the claim page uses the homepage brand fonts and styles');
assert.match(page, /<svg class="brand__logo"/, 'the claim page carries the DPC lockup');
assert.doesNotMatch(page, /style="/, 'no inline styles, which the page CSP refuses');
assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML/, 'buyer-supplied text is rendered as text only');
const forbidden = /gift card|voucher|coupon|discount|stored value|cash value|worth|valued at|credit balance|drink credit|\$\s?\d|per[- ]Pour|reimburse|Schedule A|price/i;
for (const [name, text] of [['gift-claim.html', visible(page)], ['gift-claim.v5.js', script.replace(/\/\*[\s\S]*?\*\//g, '')]]) {
  assert.doesNotMatch(text, forbidden, `${name} uses forbidden pricing or stored-value language`);
}
console.log('PASS: gift claim page keeps to Decision #20 member-facing language');

const vercel = JSON.parse(vercelSource);
for (const source of ['/gift-claim', '/gift-claim.html']) {
  const entry = vercel.headers.find((h) => h.source === source);
  assert(entry, `${source} needs security headers`);
  const header = (key) => entry.headers.find((h) => h.key === key)?.value;
  assert.equal(header('Cache-Control'), 'no-store');
  assert.equal(header('Referrer-Policy'), 'no-referrer');
  assert.equal(header('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  const csp = header('Content-Security-Policy');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /connect-src https:\/\/ebiuspbgzggrdiaswpcc\.supabase\.co https:\/\/hohbsqkmrlhkstojfdgx\.supabase\.co;/);
}
assert.match(page, /noindex,nofollow,noarchive/);
for (const [name, html] of [['sitemap.xml', sitemap], ['index.html', home], ['join.html', join]]) {
  assert.doesNotMatch(html, /\/gift-claim/, `${name} must not link the private claim page`);
}
console.log('PASS: gift claim page is unlisted, uncached and framed by no one');

const welcomeText = visible(page.slice(page.indexOf('<div id="done-welcome"'), page.indexOf('<button id="check-again"')));
for (const fact of [/The Coaster Passport/, /Livermore artist Annette Frei/, /Three new coasters come out each month/,
  /Sunday through Thursday, redeem any time the venue is open\. On Friday and Saturday, redeem before 4:00 PM\./,
  /What’s next\./, /Nick, our founder, will send you a welcome email with an invite to our next weekly gathering/]) {
  assert.match(welcomeText, fact, `the welcome covers ${fact}`);
}
assert.match(page, /<div id="done-gift" hidden><p id="done-giver"><\/p><blockquote id="done-gift-message" hidden><\/blockquote><\/div>\n<p id="done-message"><\/p>/,
  'the giver sits at the top of the welcome');
assert.match(script, /\$\('done-giver'\)\.textContent = giver \? 'A gift from ' \+ giver : ''/);
assert.match(script, /\$\('done-message'\)\.hidden = !!giver;/, 'the giver replaces the line that repeats the heading');
assert.doesNotMatch(script, /innerHTML/, 'giver name and message are set as text, never as HTML');
console.log('PASS: the welcome names the giver, the redemption windows, the Coaster Passport and the next step');

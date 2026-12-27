import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const [page, confirmation, script, vercelSource, sitemap, home, join] = await Promise.all([
  read('gift.html'), read('gift-confirmation.html'), read('assets/gift.v3.js'), read('vercel.json'),
  read('sitemap.xml'), read('index.html'), read('join.html'),
]);

const sandbox = { window: {} };
vm.runInNewContext(script, sandbox);
const gift = sandbox.window.DPC_GIFT;

assert.equal(gift.endpointForHost('www.downtownpourcollective.com'),
  'https://ebiuspbgzggrdiaswpcc.supabase.co/functions/v1/gift-checkout');
assert.equal(gift.endpointForHost('localhost'), 'https://hohbsqkmrlhkstojfdgx.supabase.co/functions/v1/gift-checkout');
assert.equal(gift.endpointForHost('dpc-web-git-x-brandis-projects-65a11cb6.vercel.app'),
  'https://hohbsqkmrlhkstojfdgx.supabase.co/functions/v1/gift-checkout');
for (const host of ['evil.example', 'downtownpourcollective.com.evil.example', 'other-brandis-projects-65a11cb6.vercel.app']) {
  assert.equal(gift.endpointForHost(host), '', `${host} must not reach a backend`);
}
assert.equal(gift.turnstileSiteKeyForHost('www.downtownpourcollective.com'), '0x4AAAAAAECO2A5oKsePqsOg');
assert.equal(gift.turnstileSiteKeyForHost('localhost'), '1x00000000000000000000AA');
console.log('PASS: gift page sends production hosts to production and previews to staging only');

for (const body of [null, {}, { success: false }, { success: true, data: { buyer_terms: null } },
  { success: true, data: { buyer_terms: { version: 'v1', url: null } } },
  { success: true, data: { buyer_terms: { version: 'v1', url: 'http://x.example/terms' } } },
  { success: true, data: { buyer_terms: { version: 'v 1', url: 'https://x.example/terms' } } }]) {
  assert.equal(gift.readBuyerTerms(body), null, `must fail closed for ${JSON.stringify(body)}`);
}
assert.deepEqual({ ...gift.readBuyerTerms({ success: true, data: { buyer_terms: { version: '2027-01', url: 'https://www.downtownpourcollective.com/terms' } } }) },
  { version: '2027-01', url: 'https://www.downtownpourcollective.com/terms' });
assert.match(page, /<form id="gift-form" hidden/, 'the form starts hidden until terms load');
assert.match(page, /id="gift-submit" class="button" type="submit" disabled/, 'submit starts disabled');
assert.match(page, /id="buyer-terms-link"(?![^>]*href)/, 'no terms URL is hard-coded');
console.log('PASS: gift purchase fails closed without a configured buyer terms version');

const requestBody = gift.buildRequestBody({ circle: 'cellar', term: '3', buyerName: ' Pat ', buyerEmail: ' pat@example.com ',
  personalMessage: '  ', buyerTermsVersion: 'v1', acceptedAt: '2027-01-01T00:00:00.000Z', buyerOver21: true, challengeToken: 't' });
assert.deepEqual(Object.keys(requestBody).sort(),
  ['acceptedAt', 'buyerEmail', 'buyerName', 'buyerOver21', 'buyerTermsVersion', 'challengeToken', 'circle', 'personalMessage', 'termMonths']);
assert.equal(requestBody.buyerOver21, true);
for (const unticked of [false, undefined, 'true', 1]) {
  assert.equal(gift.buildRequestBody({ circle: 'tap', term: '1', buyerName: 'P', buyerEmail: 'p@example.com', personalMessage: '',
    buyerTermsVersion: 'v1', acceptedAt: 'x', buyerOver21: unticked, challengeToken: 't' }).buyerOver21, false,
    `only a ticked box sends true (${String(unticked)})`);
}
assert.match(page, /<input id="buyer-over-21" type="checkbox" required><span>I'm 21 or older\.<\/span>/,
  'the buyer confirms 21+ with the same words as the claim page');
assert.ok(page.indexOf('id="buyer-over-21"') < page.indexOf('id="gift-submit"'), 'the age box comes before Continue');
assert.match(page, /<script src="\/assets\/gift\.v3\.js" defer><\/script>/,
  'the page loads the age-check script under a new name, so a cached copy of the old script cannot be used');
assert.doesNotMatch(page, /gift\.v[12]\.js/, 'the page no longer loads the old gift script');
assert.match(script, /!ageBox\.checked/, 'Continue stays disabled until the age box is ticked');
assert.equal(requestBody.termMonths, 3);
assert.equal(requestBody.personalMessage, null);
assert.doesNotMatch(script.replace(/\/\*[\s\S]*?\*\//g, ''), /price|amount|coupon|discount|founding|welcome/i, 'the page never chooses pricing');
assert.equal(gift.isStripeCheckoutUrl('https://checkout.stripe.com/c/pay/cs_test_1'), true);
assert.equal(gift.isStripeCheckoutUrl('https://evil.example/checkout.stripe.com'), false);
assert.match(script, /action: 'gift_checkout'/);
console.log('PASS: gift request carries no client pricing and redirects only to Stripe Checkout');

/* The buyer sees the gift price (Brandi, Dec 13): only in the price table and
   on the Circle cards, which the language check below skips. Everything else
   stays under the firewall, and the recipient's pages are checked in full. */
const priceBlock = /<table class="gift-prices">[\s\S]*?<\/table>/;
const withoutBuyerPrices = (html) => html.replace(priceBlock, '').replace(/<span class="option-card__price">\$\d+ a month<\/span>/g, '');
const visible = (html) => withoutBuyerPrices(html).replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
const forbidden = /gift card|voucher|coupon|discount|stored value|cash value|worth|valued at|credit balance|drink credit|\$\s?\d|per[- ]Pour|reimburse|Schedule A/i;
for (const [name, text] of [['gift.html', visible(page)], ['gift-confirmation.html', visible(confirmation)], ['gift.v3.js', script.replace(/\/\*[\s\S]*?\*\//g, '')]]) {
  assert.doesNotMatch(text, forbidden, `${name} uses forbidden pricing or stored-value language`);
}
assert.match(page, /Whoever claims it first receives the membership/);
assert.match(page, priceBlock, 'the buyer sees prices before the form');
{
  /* Gift price = standard monthly price × months, no tax or fees (gift-checkout).
     Keep it equal to /join's standard table so the page never quotes a stale price. */
  const standard = join.match(/standard: \{\s*tap: \{ monthly: (\d+)[^}]*\},\s*cellar: \{ monthly: (\d+)[^}]*\},\s*reserve: \{ monthly: (\d+)/);
  assert.ok(standard, 'join.html still carries the standard price table');
  const monthly = { tap: Number(standard[1]), cellar: Number(standard[2]), reserve: Number(standard[3]) };
  for (const [circle, amount] of Object.entries(monthly)) {
    for (const months of [1, 3]) {
      assert.match(page, new RegExp(`<td data-gift-price="${circle}-${months}">\\$${amount * months}</td>`), `${circle} ${months}-month gift price`);
    }
    assert.match(page, new RegExp(`value="${circle}"[\\s\\S]*?<span class="option-card__price">\\$${amount} a month</span>`), `${circle} card price`);
  }
  assert.match(page, /they never see what you paid/, 'the buyer is told the recipient never sees the price');
  assert.doesNotMatch(confirmation, /\$\s?\d/, 'the confirmation page shows no amount');
  console.log('PASS: the buyer sees gift prices that match /join; nothing else shows an amount');
}
const intro = visible(page.slice(page.indexOf('<section class="gift-hero"'), page.indexOf('<div id="status"')));
for (const fact of [/local membership community/, /downtown Livermore/, /21 and older/, /5 Membership Pours each month/,
  /A Pour is a drink at one of our partner restaurants and bars in downtown Livermore/, /one at each of the five venues assigned to them every month/, /locally-owned restaurants, bars and makers/,
  /The Coaster Passport/, /Livermore artist Annette Frei/, /Three new coasters come out each month/, /Tap for beer\. Cellar for wine or beer\. Reserve for cocktails, spirits, wine or beer/,
  /DPC app/, /photo ID/, /1 or 3 months/, /starts when they accept/, /ends on its own/, /no charge to them/, /works only once/]) {
  assert.match(intro, fact, `the gift page explains DPC and the gift: ${fact}`);
}
assert.doesNotMatch(intro, /renew/i, 'the buyer explainer never describes renewal');
assert.doesNotMatch(page, /up to (five|5)/i, 'as firm as the homepage: 5 Membership Pours each month (Brandi, Dec 13)');
assert.doesNotMatch(page, /independent restaurants/i, 'say locally-owned: "independent" reads as the local paper');
assert.match(page, /<img src="\/assets\/homepage\/passport-art\.webp" alt="[^"]+"/, 'the Coaster Passport section shows the artwork');
assert.ok(page.indexOf('class="gift-about') < page.indexOf('id="gift-form"'), 'the explainer comes before the form');
for (const [value, req] of [['tap', ' required'], ['cellar', ''], ['reserve', '']]) {
  assert.match(page, new RegExp(`<input type="radio" name="circle" value="${value}"${req}>`), `the ${value} Circle stays a plain radio input`);
}
for (const [value, req] of [['1', ' required'], ['3', '']]) {
  assert.match(page, new RegExp(`<input type="radio" name="term" value="${value}"${req}>`), `the ${value}-month length stays a plain radio input`);
}
for (const [name, html] of [['gift.html', page], ['gift-confirmation.html', confirmation]]) {
  assert.match(html, /<link rel="stylesheet" href="\/assets\/glass-fonts\.v1\.css">\n<link rel="stylesheet" href="\/assets\/gift-brand\.v3\.css">/,
    `${name} uses the homepage brand fonts and styles`);
  assert.match(html, /<svg class="brand__logo"/, `${name} carries the DPC lockup`);
  assert.doesNotMatch(html, /style="|pour-partner-invitation/, `${name} has no inline styles and no old shell styles`);
}
console.log('PASS: gift page explains what DPC is and how the gift works');
assert.match(confirmation, /Whoever claims it first receives the membership/);
// Codex P2 on #85: the page is reachable without a paid session (direct visits,
// abandoned returns), so it may not promise an email unconditionally.
assert.match(confirmation, /If your payment went through, we'll email you/);
assert.doesNotMatch(confirmation, /We're emailing you/);
console.log('PASS: gift pages keep to Decision #20 member-facing language');

const vercel = JSON.parse(vercelSource);
// /gift went public on Dec 17 2026 (homepage banner, then search). The
// purchase page is indexable at its clean URL; /gift.html stays a noindexed
// duplicate and the confirmation page stays private.
for (const source of ['/gift', '/gift.html', '/gift-confirmation', '/gift-confirmation.html']) {
  const entry = vercel.headers.find((h) => h.source === source);
  assert(entry, `${source} needs security headers`);
  const header = (key) => entry.headers.find((h) => h.key === key)?.value;
  assert.equal(header('Cache-Control'), 'no-store');
  if (source === '/gift') assert.equal(header('X-Robots-Tag'), undefined, '/gift must be indexable');
  else assert.equal(header('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  assert.match(header('Content-Security-Policy'), /frame-ancestors 'none'/);
}
assert.doesNotMatch(page, /noindex/, 'gift.html must be indexable');
assert.match(page, /<link rel="canonical" href="https:\/\/www\.downtownpourcollective\.com\/gift">/);
assert.match(page, /<meta name="description" content="[^"]+">/);
assert.match(page, /<meta property="og:url" content="https:\/\/www\.downtownpourcollective\.com\/gift">/);
for (const meta of page.match(/<meta (?:name|property)="(?:description|og:[a-z:]+|twitter:[a-z]+)" content="[^"]*">/g)) {
  assert.doesNotMatch(meta, /gift card|voucher|coupon|discount|credit|worth|value|\$\d/i, `share metadata breaks the language firewall: ${meta}`);
}
assert.match(confirmation, /noindex,nofollow,noarchive/);
assert.deepEqual(sitemap.match(/<loc>[^<]*\/gift[^<]*<\/loc>/g), ['<loc>https://www.downtownpourcollective.com/gift</loc>'],
  'sitemap lists /gift and no other gift page');
assert.doesNotMatch(join, /\/gift/, 'join.html must not link the gift page');
// Gifts launched Dec 2026: the homepage announcement banner is the one link in,
// because the newsletter sends readers to the homepage. Nothing else there.
assert.deepEqual(home.match(/\/gift[\w.#?-]*/g), ['/gift'], 'index.html links /gift only from the announcement banner');
console.log('PASS: /gift is discoverable; confirmation stays unlisted; all uncached and unframed');

// Suggested personal message: real, editable text, counted on load.
{
  const msg = "Cheers! I'm giving you a membership to Downtown Pour Collective. Enjoy your Pours around town, and save me a seat.";
  const area = page.match(/<textarea id="personal-message"[^>]*>([^<]*)<\/textarea>/);
  assert.ok(area, 'the personal message textarea is present');
  assert.equal(area[1].replace(/&#39;/g, "'"), msg, 'the textarea is prefilled with the suggested message');
  assert.ok(Array.from(msg).length <= 300, 'the suggestion fits the 300-character limit');
  assert.match(page, new RegExp('<span id="message-count">' + Array.from(msg).length + '</span>'), 'the counter starts at the suggestion length');
  assert.doesNotMatch(area[1], /placeholder/i);
  assert.doesNotMatch(page, /id="personal-message"[^>]*placeholder/, 'prefilled text, not a placeholder');
  assert.doesNotMatch(msg, /gift card|voucher|coupon|credit|worth|value|discount|\$|price|paid/i, 'the suggestion passes the language firewall');
  assert.match(script, /updateMessageCount\(\);/, 'the counter is set on load as well as on input');
  assert.doesNotMatch(page, /gift\.v[12]\.js/, 'the page loads the renamed script');
}

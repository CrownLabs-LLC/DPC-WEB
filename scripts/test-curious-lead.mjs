// Offline tests for the "Curious about DPC?" form endpoint and homepage section.
// Supabase and Resend are mocked at global fetch; nothing leaves this process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import handler from '../api/curious-lead.js';
import { buildNotification, curiousLeadConfiguration, curiousRateKey, validateCuriousLead, CURIOUS_FORM_VERSION } from '../api/lib/curious-lead.js';
import { pickupRateKey } from '../api/lib/glass-campaign.js';

const original = { ...process.env }, realFetch = global.fetch;
const env = {
  CURIOUS_LEAD_ENABLED: 'true',
  SUPABASE_URL: 'https://hohbsqkmrlhkstojfdgx.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-only',
  RESEND_API_KEY: 're_test_only',
  VERCEL_ENV: 'preview',
};
Object.assign(process.env, env);
delete process.env.CURIOUS_LEAD_NOTIFY_TO;
delete process.env.CURIOUS_LEAD_NOTIFY_FROM;

const valid = () => ({
  requestId: randomUUID(),
  firstName: '  Jamie ',
  lastName: 'Rivera',
  email: ' Jamie.Rivera+dpc@Example.com ',
  phone: '(925) 555-0142',
  usuallyOrders: 'depends',
  bestDays: ['thu', 'tue'],
  heardAbout: 'A friend at Swirl',
  ageConfirmed: true,
  website: '',
});

// The entry as the database saved it (what register_curious_lead returns).
const snapshot = (change = {}) => ({
  firstName: 'Jamie', lastName: 'Rivera', email: 'jamie.rivera+dpc@example.com', phone: '(925) 555-0142',
  usuallyOrders: 'depends', bestDays: ['tue', 'thu'], heardAbout: 'A friend at Swirl', createdAt: '2026-12-29T01:30:00.123456+00:00', ...change,
});
const savedEntry = (change = {}) => ({ status: 'saved', leadId: 'lead-1', notify: true, lead: snapshot(), ...change });

let calls = [];
// register: what register_curious_lead returns; claim: whether this request wins the send;
// resend: response for the email call.
const claimed = { status: 'claimed', claimId: 'claim-1' };
function upstream({ register = savedEntry(), registerOk = true, claim = claimed, claimOk = true, resend = { status: 200, body: { id: 'email-1' } }, markOk = true, releaseOk = true } = {}) {
  calls = [];
  global.fetch = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, options, body: options.body ? JSON.parse(options.body) : null });
    const json = (value, ok = true) => new Response(JSON.stringify(value), { status: ok ? 200 : 500, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/rest/v1/rpc/register_curious_lead')) return json(register, registerOk);
    if (u.endsWith('/rest/v1/rpc/claim_curious_lead_notification')) return json(typeof claim === 'function' ? claim() : claim, claimOk);
    if (u.endsWith('/rest/v1/rpc/release_curious_lead_notification')) return json(true, releaseOk);
    if (u.endsWith('/rest/v1/rpc/mark_curious_lead_notified')) return json(true, markOk);
    if (u.includes('api.resend.com')) {
      return new Response(JSON.stringify(resend.body), { status: resend.status, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch: ' + u);
  };
}
async function invoke(body = valid(), method = 'POST', headers = {}) {
  const result = { headers: {} };
  await handler({ method, body, query: {}, headers: { host: 'www.example.test', origin: 'https://www.example.test', 'content-type': 'application/json', 'x-vercel-forwarded-for': '192.0.2.10', ...headers } }, {
    setHeader(key, value) { result.headers[key] = value; },
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  });
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(result.headers['X-Content-Type-Options'], 'nosniff');
  return result;
}
const rpcCalls = name => calls.filter(c => c.url.endsWith('/rpc/' + name));
const emailCalls = () => calls.filter(c => c.url.includes('api.resend.com'));
const idempotencyKey = call => new Headers(call.options.headers).get('Idempotency-Key');

try {
  // Happy path: saved, Nick emailed once, marked notified.
  upstream();
  const entry = valid();
  const ok = await invoke(entry);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { success: true });
  const [register] = rpcCalls('register_curious_lead');
  assert.equal(register.url, env.SUPABASE_URL + '/rest/v1/rpc/register_curious_lead');
  assert.equal(register.options.headers.apikey, 'test-service-only');
  assert.deepEqual(Object.keys(register.body).sort(), ['p_age_confirmed', 'p_best_days', 'p_email', 'p_first_name', 'p_form_version', 'p_heard_about',
    'p_last_name', 'p_phone', 'p_rate_key', 'p_request_id', 'p_usually_orders']);
  assert.equal(register.body.p_request_id, entry.requestId);
  assert.equal(register.body.p_first_name, 'Jamie');
  assert.equal(register.body.p_email, 'jamie.rivera+dpc@example.com');
  assert.deepEqual(register.body.p_best_days, ['tue', 'thu'], 'Days are stored in week order');
  assert.equal(register.body.p_form_version, CURIOUS_FORM_VERSION);
  assert.equal(register.body.p_age_confirmed, true);
  assert.match(register.body.p_rate_key, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(register.options.body, /192\.0\.2\.10/, 'The visitor address is never sent to the database');
  const req = { headers: { 'x-vercel-forwarded-for': '192.0.2.10' } };
  assert.equal(register.body.p_rate_key, curiousRateKey(req, 'test-service-only'));
  assert.notEqual(register.body.p_rate_key, pickupRateKey(req, 'test-service-only'), 'Separate network bucket from the glass campaign');
  const [email] = emailCalls();
  assert.ok(email.url.includes('api.resend.com/emails'));
  assert.deepEqual([email.body.to].flat(), ['nick@downtownpourcollective.com']);
  assert.equal(email.body.reply_to ?? email.body.replyTo, 'jamie.rivera+dpc@example.com');
  assert.equal(email.body.subject, 'New website lead: Jamie Rivera');
  assert.match(email.body.text, /Source: Website \(Curious about DPC\? form\)/);
  assert.match(email.body.text, /Usually orders: Depends on the night/);
  assert.match(email.body.text, /Best days: Tuesday, Thursday/);
  assert.match(email.body.text, /Phone: \(925\) 555-0142/);
  assert.match(email.body.text, /Submitted: Mon, Dec 28, 2026, 5:30 PM PST/, 'Submission time comes from the saved entry');
  assert.equal(idempotencyKey(email), 'curious-lead-notify/lead-1', 'One Resend idempotency key per saved entry');
  assert.deepEqual(rpcCalls('claim_curious_lead_notification').map(c => c.body), [{ p_lead_id: 'lead-1' }]);
  assert.ok(calls.indexOf(rpcCalls('claim_curious_lead_notification')[0]) < calls.indexOf(email), 'Claim before sending');
  assert.equal(rpcCalls('mark_curious_lead_notified').length, 1);
  assert.deepEqual(rpcCalls('mark_curious_lead_notified')[0].body, { p_lead_id: 'lead-1' });
  assert.equal(rpcCalls('release_curious_lead_notification').length, 0);
  const firstEmail = email;

  // The claim reports Nick was already emailed: thanked, nothing sent.
  upstream({ claim: { status: 'done' } });
  assert.equal((await invoke(entry)).status, 200);
  assert.equal(emailCalls().length, 0);

  // First attempt over 23 hours old and never confirmed: saved, visitor thanked,
  // no blind resend outside Resend's 24-hour de-duplication window.
  upstream({ claim: { status: 'reconcile' } });
  assert.equal((await invoke(entry)).status, 200);
  assert.equal(emailCalls().length, 0);
  assert.equal(rpcCalls('mark_curious_lead_notified').length + rpcCalls('release_curious_lead_notification').length, 0);

  // An unexpected claim answer never sends.
  for (const odd of [true, null, { status: 'claimed' }, { status: 'mystery' }]) {
    upstream({ claim: odd });
    assert.equal((await invoke(entry)).status, 503, JSON.stringify(odd));
    assert.equal(emailCalls().length, 0);
  }

  // Retry of an entry Nick already got: nothing is emailed again.
  upstream({ register: savedEntry({ notify: false }) });
  assert.equal((await invoke(entry)).status, 200);
  assert.equal(emailCalls().length, 0);
  assert.equal(rpcCalls('claim_curious_lead_notification').length, 0);

  // A retry with edited answers emails the first saved answers, not the edits.
  upstream();
  assert.equal((await invoke({ ...entry, firstName: 'Jay', heardAbout: 'Edited answer', bestDays: ['sun'] })).status, 200);
  assert.deepEqual(emailCalls()[0].body, firstEmail.body, 'Same message as the first attempt');
  assert.doesNotMatch(emailCalls()[0].body.text, /Edited answer|Jay|Sunday/);

  // Another request holds the claim: no email, the visitor is asked to retry shortly.
  upstream({ claim: { status: 'busy' } });
  const busy = await invoke(entry);
  assert.equal(busy.status, 409);
  assert.match(busy.body.message, /try again/);
  assert.equal(emailCalls().length, 0);
  assert.equal(rpcCalls('mark_curious_lead_notified').length, 0);
  upstream({ claimOk: false });
  assert.equal((await invoke(entry)).status, 503);
  assert.equal(emailCalls().length, 0);

  // Overlapping retries for one entry: only the claim winner sends.
  let claims = 0;
  upstream({ claim: () => (++claims === 1 ? claimed : { status: 'busy' }) });
  const overlapping = await Promise.all([invoke(entry), invoke(entry), invoke(entry)]);
  assert.deepEqual(overlapping.map(r => r.status).sort(), [200, 409, 409]);
  assert.equal(emailCalls().length, 1, 'Overlapping retries send one email');

  // A malformed saved entry is never emailed.
  for (const bad of [savedEntry({ lead: undefined }), savedEntry({ lead: snapshot({ createdAt: 'never' }) }), savedEntry({ lead: snapshot({ bestDays: 'mon' }) })]) {
    upstream({ register: bad });
    assert.equal((await invoke(entry)).status, 503);
    assert.equal(emailCalls().length + rpcCalls('claim_curious_lead_notification').length, 0);
  }

  // Email failure (Resend resolves with an error body) -> claim released, visitor sees an error; retry resends.
  upstream({ resend: { status: 401, body: { statusCode: 401, name: 'validation_error', message: 'API key is invalid' } } });
  const failed = await invoke(entry);
  assert.equal(failed.status, 502);
  assert.match(failed.body.message, /try again/);
  assert.equal(rpcCalls('mark_curious_lead_notified').length, 0, 'A failed email leaves the entry marked as not yet sent');
  assert.deepEqual(rpcCalls('release_curious_lead_notification').map(c => c.body), [{ p_lead_id: 'lead-1', p_claim_id: 'claim-1' }],
    'Only the claim that sent is released');
  upstream({ resend: { status: 500, body: { message: 'boom' } }, releaseOk: false });
  assert.equal((await invoke(entry)).status, 502, 'A failed release still reports the failed email');
  upstream();
  assert.equal((await invoke(entry)).status, 200);
  assert.equal(emailCalls().length, 1);

  // Email sent but the notified mark failed: the visitor is thanked, and a later retry
  // repeats the identical send under the same idempotency key, which Resend delivers once.
  upstream({ markOk: false });
  assert.equal((await invoke(entry)).status, 200);
  const beforeLostMark = emailCalls()[0];
  upstream({ resend: { status: 200, body: { id: 'email-1' } } });
  assert.equal((await invoke(entry)).status, 200);
  assert.deepEqual(emailCalls()[0].body, beforeLostMark.body);
  assert.equal(idempotencyKey(emailCalls()[0]), idempotencyKey(beforeLostMark));

  // Database down / rate limited.
  upstream({ registerOk: false });
  assert.equal((await invoke()).status, 503);
  assert.equal(emailCalls().length, 0);
  upstream({ register: { status: 'limited' } });
  const limited = await invoke();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '3600');
  assert.equal(emailCalls().length, 0);
  upstream({ register: { status: 'mystery' } });
  assert.equal((await invoke()).status, 503);

  // Honeypot: quiet success, nothing saved or sent.
  upstream();
  const bot = await invoke({ ...valid(), website: 'https://spam.example' });
  assert.equal(bot.status, 200);
  assert.equal(calls.length, 0);

  // Validation.
  const rejects = [
    [{ firstName: '' }, /first and last name/],
    [{ lastName: '   ' }, /first and last name/],
    [{ email: 'not-an-email' }, /email/],
    [{ phone: 'call me maybe' }, /phone/],
    [{ usuallyOrders: 'water' }, /usually order/],
    [{ bestDays: [] }, /at least one day/],
    [{ bestDays: ['mon', 'mon'] }, /at least one day/],
    [{ bestDays: ['someday'] }, /at least one day/],
    [{ heardAbout: '' }, /how you heard/],
    [{ heardAbout: 'x'.repeat(201) }, /short/],
    [{ ageConfirmed: false }, /21 or older/],
    [{ ageConfirmed: 'true' }, /21 or older/],
    [{ requestId: 'abc' }, /reload/],
    [{ extra: 'field' }, /reload/],
    [{ firstName: 'Bad\u0007' }, /long/],
  ];
  for (const [change, message] of rejects) {
    upstream();
    const result = await invoke({ ...valid(), ...change });
    assert.equal(result.status, 400, JSON.stringify(change));
    assert.match(result.body.message, message, JSON.stringify(change));
    assert.equal(calls.length, 0, 'Invalid entries never reach the database or Resend');
  }
  upstream({ register: savedEntry({ lead: snapshot({ phone: null }) }) });
  const noPhone = await invoke({ ...valid(), phone: '' });
  assert.equal(noPhone.status, 200, 'Phone is optional');
  assert.equal(rpcCalls('register_curious_lead')[0].body.p_phone, null);
  assert.match(emailCalls()[0].body.text, /Phone: Not given/);

  // Request shape guards.
  upstream();
  assert.equal((await invoke(valid(), 'PUT')).status, 405);
  assert.equal((await invoke(valid(), 'POST', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await invoke(valid(), 'POST', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await invoke({ ...valid(), heardAbout: 'x'.repeat(5000) })).status, 413);
  assert.equal((await invoke('{not json')).status, 400);
  assert.equal(calls.length, 0);

  // Switched off (the default until go-live): GET says disabled, POST is closed.
  for (const off of [{ CURIOUS_LEAD_ENABLED: 'false' }, { CURIOUS_LEAD_ENABLED: undefined }, { RESEND_API_KEY: undefined }, { SUPABASE_URL: 'https://ebiuspbgzggrdiaswpcc.supabase.co' }]) {
    const saved = { ...process.env };
    for (const [key, value] of Object.entries(off)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    upstream();
    assert.deepEqual((await invoke(undefined, 'GET')).body, { enabled: false }, JSON.stringify(off));
    assert.equal((await invoke()).status, 503, JSON.stringify(off));
    assert.equal(calls.length, 0);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  assert.deepEqual((await invoke(undefined, 'GET')).body, { enabled: true });

  // Configuration: production must point at the production project; notify list is overridable for testing.
  assert.equal(curiousLeadConfiguration({ ...env, VERCEL_ENV: 'production' }), null);
  assert.ok(curiousLeadConfiguration({ ...env, VERCEL_ENV: 'production', SUPABASE_URL: 'https://ebiuspbgzggrdiaswpcc.supabase.co' }));
  assert.deepEqual(curiousLeadConfiguration({ ...env, CURIOUS_LEAD_NOTIFY_TO: 'tester@example.com' }).notifyTo, ['tester@example.com']);
  assert.equal(curiousLeadConfiguration({ ...env, CURIOUS_LEAD_NOTIFY_TO: 'nope' }), null);
  assert.equal(curiousLeadConfiguration({ ...env, SUPABASE_URL: 'http://hohbsqkmrlhkstojfdgx.supabase.co' }), null);

  // Notification escapes HTML from visitors.
  const lead = validateCuriousLead({ ...valid(), firstName: '<b>Al</b>', heardAbout: '<script>x</script>' }).lead;
  const note = buildNotification(lead, new Date('2026-12-29T01:30:00Z'));
  assert.doesNotMatch(note.html, /<script>|<b>Al/);
  assert.match(note.html, /&lt;script&gt;/);
  assert.match(note.text, /Submitted: Mon, Dec 28, 2026, 5:30 PM PST/);

  // Homepage section: Nick's copy, placement, fields, hidden until switched on, no free-drink wording.
  const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const start = home.indexOf('<section class="curious');
  const section = home.slice(start, home.indexOf('</section>', start) + 10);
  assert.ok(start > home.indexOf('id="circles"') && start < home.indexOf('id="faq"'), 'Below Circles and pricing, above the FAQ');
  assert.ok(home.indexOf('</section>', home.indexOf('id="circles"')) < start && home.indexOf('<section', home.indexOf('id="circles"') + 1) === start,
    'Directly after the Circles section');
  assert.match(section, /data-curious-section hidden/);
  for (const copy of ['CURIOUS ABOUT DPC?', 'Meet Nick for a drink downtown.',
    'Some things are easier to explain across a table. Leave your details and Nick Martinez, our founder, will reach out personally to set a time at one of our downtown venues. Bring your questions. There is no commitment.',
    '>Meet Nick</button>', 'We only use your details to contact you about DPC. <a href="/privacy">Privacy Policy</a>', 'I am 21 or older.',
    'Wine', 'Beer', 'Cocktails', 'Depends on the night', 'Best days for you', 'How you heard about us', 'Phone <em>(optional)</em>']) {
    assert.ok(section.includes(copy), copy);
  }
  for (const name of ['firstName', 'lastName', 'email', 'phone', 'usuallyOrders', 'bestDays', 'heardAbout', 'ageConfirmed', 'website']) {
    assert.ok(section.includes(`name="${name}"`), name);
  }
  assert.doesNotMatch(section.replace(/<[^>]+>/g, ' '), /\bfree\b|complimentary|on the house|on us\b/i, 'No free drink wording in this section');
  const script = readFileSync(new URL('../assets/curious-lead.v1.js', import.meta.url), 'utf8');
  assert.ok(script.includes('Nick will be in touch by email soon to set a time.'));
  assert.ok(home.includes('<script src="/assets/curious-lead.v1.js" defer></script>'));

  // The database and API agree on the form version and choices.
  const migration = readFileSync(new URL('../db/20261212_curious_leads.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes(`'${CURIOUS_FORM_VERSION}'::text`));
  assert.ok(migration.includes("interval '24 months'"), 'Retention matches the Privacy Policy notice');
  assert.ok(migration.includes("usually_orders in ('wine', 'beer', 'cocktails', 'depends')"));
  assert.ok(migration.includes("array['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']"));

  console.log('curious-lead: all checks passed');
} finally {
  global.fetch = realFetch;
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
}

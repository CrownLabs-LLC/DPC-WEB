// Real transactions in a disposable network-isolated PostgreSQL; never hosted data.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { CURIOUS_FORM_VERSION } from '../api/lib/curious-lead.js';

const container = 'dpc-curious-test-' + randomUUID();
const image = 'public.ecr.aws/supabase/postgres:17.6.1.167';
const args = ['exec', '-i', container, 'psql', '-X', '-At', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
function docker(dockerArgs, input) {
  const result = spawnSync('docker', dockerArgs, { input, encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr); return result.stdout.trim();
}
const sql = input => docker(args, input);
function fails(input, pattern) {
  const result = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(result.status, 0); assert.match(result.stderr, pattern);
}
function concurrent(input) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args); let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject); child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(error)));
    child.stdin.end(input);
  });
}
const quote = value => value === null ? 'null' : "'" + String(value).replaceAll("'", "''") + "'";
const network = () => randomUUID().replaceAll('-', '').repeat(2);
const lead = (overrides = {}) => ({
  id: randomUUID(), first: 'Jamie', last: 'Rivera', email: 'jamie@example.com', phone: '(925) 555-0142',
  orders: 'wine', days: ['tue', 'thu'], heard: 'A friend', age: true, version: CURIOUS_FORM_VERSION, key: network(), ...overrides,
});
const call = l => `select public.register_curious_lead(${quote(l.id)},${quote(l.first)},${quote(l.last)},${quote(l.email)},${quote(l.phone)},`
  + `${quote(l.orders)},array[${l.days.map(quote).join(',')}]::text[],${quote(l.heard)},${l.age === null ? 'null' : l.age},${quote(l.version)},${quote(l.key)});`;
const asService = statement => 'set role service_role;' + statement;
const result = statement => JSON.parse(sql(asService(statement)).split('\n').at(-1));
const count = () => sql('select count(*) from public.curious_leads');

try {
  docker(['run', '--detach', '--rm', '--network', 'none', '--name', container, '-e', 'POSTGRES_PASSWORD=local-curious-tests-only', image]);
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { timeout: 1000 }).status === 0) { ready = true; break; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(ready);
  sql(readFileSync(new URL('../db/20261212_curious_leads.sql', import.meta.url), 'utf8'));
  assert.equal(sql('select public.curious_lead_form_version();'), CURIOUS_FORM_VERSION, 'Database and API agree on the form version');

  // A new entry is saved once and asks for Nick's email.
  const first = lead({ email: ' Jamie@Example.COM ', first: ' Jamie ', phone: '  ' });
  const saved = result(call(first));
  assert.equal(saved.status, 'saved'); assert.equal(saved.notify, true);
  const { createdAt, ...savedFields } = saved.lead;
  assert.deepEqual(savedFields, { firstName: 'Jamie', lastName: 'Rivera', email: 'jamie@example.com', phone: null,
    usuallyOrders: 'wine', bestDays: ['tue', 'thu'], heardAbout: 'A friend' }, 'Register returns the saved entry');
  assert.ok(!Number.isNaN(new Date(createdAt).getTime()));
  assert.equal(sql(`select email || '|' || first_name || '|' || coalesce(phone, 'null') || '|' || source || '|' || array_to_string(best_days, ',') from curious_leads where id = ${quote(saved.leadId)}`),
    'jamie@example.com|Jamie|null|website|tue,thu');

  // Retry with the same request id: same entry, still needs the email until marked.
  const retry = result(call(first));
  assert.deepEqual(retry, saved); assert.equal(count(), '1');
  // A retry with edited answers still gets the first saved answers.
  assert.deepEqual(result(call({ ...first, first: 'Jay', heard: 'Edited', days: ['sun'] })), saved);

  // Only one request at a time may send Nick's email for an entry.
  const one = statement => sql(asService(statement)).split('\n').at(-1);
  const claim = id => result(`select public.claim_curious_lead_notification(${quote(id)});`);
  const release = (id, claimId) => one(`select public.release_curious_lead_notification(${quote(id)}, ${quote(claimId)});`);
  const firstClaim = claim(saved.leadId);
  assert.equal(firstClaim.status, 'claimed'); assert.match(firstClaim.claimId, /^[0-9a-f-]{36}$/);
  const firstAttempt = sql(`select notify_first_attempt_at from curious_leads where id = ${quote(saved.leadId)}`);
  assert.ok(firstAttempt, 'The first send attempt is recorded');
  assert.deepEqual(claim(saved.leadId), { status: 'busy' }, 'A held claim blocks a second sender');
  assert.equal(release(saved.leadId, randomUUID()), 'f', 'Another claim cannot release this one');
  assert.equal(release(saved.leadId, firstClaim.claimId), 't');
  const secondClaim = claim(saved.leadId);
  assert.equal(secondClaim.status, 'claimed', 'After a failed send the retry can claim again');
  assert.equal(release(saved.leadId, firstClaim.claimId), 'f', 'A late failure from the first claim cannot clear the newer one');
  assert.deepEqual(claim(saved.leadId), { status: 'busy' });
  sql(`update curious_leads set notify_claimed_until = clock_timestamp() - interval '1 second' where id = ${quote(saved.leadId)};`);
  assert.equal(claim(saved.leadId).status, 'claimed', 'An abandoned claim expires');
  assert.equal(sql(`select notify_first_attempt_at from curious_leads where id = ${quote(saved.leadId)}`), firstAttempt, 'Later attempts keep the first attempt time');
  assert.equal(result(call(first)).notify, true, 'Still needs the email until marked');
  assert.equal(sql(asService(`select public.mark_curious_lead_notified(${quote(saved.leadId)});`)).split('\n').at(-1), 't');
  assert.equal(sql(`select notify_claimed_until is null from curious_leads where id = ${quote(saved.leadId)}`), 't', 'Marking clears the claim');
  assert.deepEqual(claim(saved.leadId), { status: 'done' }, 'Nothing to claim once notified');
  assert.equal(release(saved.leadId, secondClaim.claimId), 'f');

  // An unconfirmed send more than 23 hours old is left for reconciliation, never retried.
  const stale = result(call(lead({ email: 'stale@example.com' })));
  assert.equal(claim(stale.leadId).status, 'claimed');
  sql(`update curious_leads set notify_claimed_until = null, notify_first_attempt_at = clock_timestamp() - interval '22 hours 59 minutes' where id = ${quote(stale.leadId)};`);
  assert.equal(claim(stale.leadId).status, 'claimed', 'Still inside the window');
  sql(`update curious_leads set notify_claimed_until = null, notify_first_attempt_at = clock_timestamp() - interval '23 hours' where id = ${quote(stale.leadId)};`);
  assert.deepEqual(claim(stale.leadId), { status: 'reconcile' });
  assert.equal(one(`select public.mark_curious_lead_notified(${quote(stale.leadId)});`), 't', 'A person can mark it once reconciled');
  assert.deepEqual(claim(stale.leadId), { status: 'done' });
  assert.equal(one(`select public.delete_curious_leads_for_email('stale@example.com');`), '1');
  assert.equal(sql(asService(`select public.mark_curious_lead_notified(${quote(saved.leadId)});`)).split('\n').at(-1), 'f', 'Marking twice changes nothing');
  assert.equal(result(call(first)).notify, false, 'Nick is not emailed again once notified');
  // Same request id with a different email is refused.
  fails(asService(call({ ...first, email: 'someone@example.com' })), /Request intent mismatch/);

  // Invalid entries are refused by the function or the table.
  for (const [change, pattern] of [
    [{ age: false }, /Invalid curious lead/], [{ age: null }, /Invalid curious lead/],
    [{ version: 'old-form' }, /Invalid curious lead/], [{ key: 'short' }, /Invalid curious lead/],
    [{ orders: 'water' }, /check constraint/], [{ days: [] }, /check constraint/], [{ days: ['someday'] }, /check constraint/],
    [{ first: '' }, /check constraint/], [{ email: 'not-an-email' }, /check constraint/],
    [{ heard: 'x'.repeat(201) }, /check constraint/], [{ phone: 'x'.repeat(41) }, /check constraint/],
  ]) fails(asService(call(lead(change))), pattern);
  assert.equal(count(), '1', 'Refused entries leave nothing behind');

  // Five new entries per network per hour; the sixth is limited and saves nothing.
  const key = network();
  for (let i = 0; i < 5; i++) assert.equal(result(call(lead({ key, email: `n${i}@example.com` }))).status, 'saved');
  assert.equal(result(call(lead({ key, email: 'six@example.com' }))).status, 'limited');
  assert.equal(count(), '6');
  // A retry of an already-saved request still works while the network is limited.
  const limitedRetry = lead({ key: network() });
  const limitedSaved = result(call(limitedRetry));
  assert.equal(result(call({ ...limitedRetry, key })).leadId, limitedSaved.leadId);
  // The window resets after an hour.
  sql(`update curious_lead_rate_limits set window_started_at = clock_timestamp() - interval '61 minutes' where rate_key = ${quote(key)};`);
  assert.equal(result(call(lead({ key, email: 'later@example.com' }))).status, 'saved');

  // Concurrent retries of one request create exactly one entry.
  const racing = lead({ email: 'race@example.com' });
  const before = Number(count());
  const outcomes = await Promise.all(Array.from({ length: 6 }, () => concurrent(asService(call(racing)))));
  assert.equal(new Set(outcomes.map(o => JSON.parse(o.split('\n').at(-1)).leadId)).size, 1);
  assert.equal(Number(count()), before + 1);
  // Concurrent claims for one entry: exactly one wins.
  const racingId = JSON.parse(outcomes[0].split('\n').at(-1)).leadId;
  const claims = await Promise.all(Array.from({ length: 6 }, () => concurrent(asService(`select public.claim_curious_lead_notification(${quote(racingId)});`))));
  assert.deepEqual(claims.map(c => JSON.parse(c.split('\n').at(-1)).status).sort(), ['busy', 'busy', 'busy', 'busy', 'busy', 'claimed']);

  // Retention: entries older than 24 months are purged; a person's entries can be deleted on request.
  const old = result(call(lead({ email: 'old@example.com' })));
  const recent = result(call(lead({ email: 'recent@example.com' })));
  sql(`update curious_leads set created_at = clock_timestamp() - interval '24 months 1 day' where id = ${quote(old.leadId)};`);
  sql(`update curious_leads set created_at = clock_timestamp() - interval '23 months' where id = ${quote(recent.leadId)};`);
  const total = Number(count());
  assert.equal(one('select public.purge_expired_curious_leads();'), '1');
  assert.equal(Number(count()), total - 1);
  assert.equal(sql(`select count(*) from curious_leads where id = ${quote(old.leadId)}`), '0');
  assert.equal(one('select public.purge_expired_curious_leads();'), '0');
  result(call(lead({ email: 'recent@example.com' })));
  assert.equal(one(`select public.delete_curious_leads_for_email(' Recent@Example.com ');`), '2');
  assert.equal(sql("select count(*) from curious_leads where email = 'recent@example.com'"), '0');

  // Locked down: anon and authenticated can't read, write or call anything.
  for (const role of ['anon', 'authenticated']) {
    fails(`set role ${role}; select count(*) from public.curious_leads;`, /permission denied/);
    fails(`set role ${role}; insert into public.curious_lead_rate_limits values (repeat('a', 64), now(), 1);`, /permission denied/);
    fails(`set role ${role}; ${call(lead())}`, /permission denied/);
    for (const fn of [`mark_curious_lead_notified(${quote(saved.leadId)})`, `claim_curious_lead_notification(${quote(saved.leadId)})`,
      `release_curious_lead_notification(${quote(saved.leadId)}, ${quote(randomUUID())})`, 'purge_expired_curious_leads()', `delete_curious_leads_for_email('jamie@example.com')`]) {
      fails(`set role ${role}; select public.${fn};`, /permission denied/);
    }
  }
  // The service role can only change the notification columns directly; deletes go through the retention functions.
  fails(asService(`update public.curious_leads set email = 'x@example.com';`), /permission denied/);
  fails(asService(`delete from public.curious_leads;`), /permission denied/);
  fails(asService(`update public.curious_leads set created_at = now();`), /permission denied/);
  assert.equal(sql("select relrowsecurity from pg_class where relname = 'curious_leads'"), 't');
  assert.equal(sql("select relrowsecurity from pg_class where relname = 'curious_lead_rate_limits'"), 't');

  console.log('PASS: curious lead migration, idempotent retries, saved-entry snapshot, single-sender claim scoped release and 23-hour reconcile stop, notify marking, retention, validation, 5-per-hour limit and reset, concurrency and RLS/grants.');
} finally { spawnSync('docker', ['rm', '--force', container], { encoding: 'utf8', timeout: 10000 }); }

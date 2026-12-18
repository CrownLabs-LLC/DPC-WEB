#!/usr/bin/env node
/**
 * Offline tests for /api/health-check — no credentials or network.
 * Stripe mocked at node:https; Resend/Supabase at global fetch.
 * Usage: node scripts/test-health-check.mjs   (also part of: npm test)
 */
import https from 'node:https';
import { PassThrough } from 'node:stream';

const OPS_TO = 'ops-owner@example.com';
const OPS_FROM = 'DPC Operations <ops-sender@example.com>';
const OPS_REPLY_TO = 'ops-reply@example.com';
const SENTRY_CRON_URL =
  'https://o123.ingest.sentry.io/api/456/cron/dpc-web-health/' +
  'abc123abc123abc123abc123abc123ab/';

function mockRes() {
  const out = { status: null, body: null };
  const res = {
    setHeader() { return res; },
    status(c) { out.status = c; return res; },
    json(b) { out.body = b; return res; },
  };
  return { res, out };
}

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`PASS: ${name}`);
  else { failures++; console.error(`FAIL: ${name}`, extra ?? ''); }
}

let importCount = 0;
async function fresh() {
  const { default: handler } = await import(`../api/health-check.js?v=${++importCount}`);
  return handler;
}

function setHealthyEnv() {
  process.env.STRIPE_SECRET_KEY = 'sk_live_dummy';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
  process.env.RESEND_API_KEY = 're_dummy';
  process.env.RESEND_FOUNDING_AUDIENCE_ID = 'aud_dummy';
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'anon_dummy';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_dummy';
  process.env.CRON_SECRET = 'cron-secret';
  process.env.ALERT_TO = OPS_TO;
  process.env.ALERT_FROM = OPS_FROM;
  process.env.ALERT_REPLY_TO = OPS_REPLY_TO;
  process.env.SENTRY_CRON_CHECKIN_URL = SENTRY_CRON_URL;
  process.env.VERCEL_ENV = 'production';
  delete process.env.DASHBOARD_TOKEN;
  delete process.env.NOTIFY_DEPOSIT_TO;
  delete process.env.NOTIFY_DEPOSIT_FROM;
  delete process.env.NOTIFY_TO;
  delete process.env.NOTIFY_FROM;
  delete process.env.AUTOACK_FROM;
  delete process.env.AUTOACK_REPLY_TO;
  delete process.env.WELCOME_FROM;
  delete process.env.WELCOME_REPLY_TO;
}

// Stripe https mock: healthy or auth-rejected list endpoints, empty/stale events.
function mockStripeHttps({
  keyOk = true,
  staleEvent = false,
  staleEventType = 'checkout.session.completed',
  hangStripe = false,
  stripeAttempts = null,
} = {}) {
  return (options) => {
    const req = new PassThrough();
    req.abort = () => {};
    if (stripeAttempts) stripeAttempts.push(String(options.path || ''));
    if (hangStripe) {
      // Never respond, but honour the SDK's per-attempt timeout so its real
      // retry loop runs: this is the ~13s gather the wall clock must bound.
      req.setTimeout = (ms, onTimeout) => {
        const timer = setTimeout(onTimeout, ms);
        if (timer.unref) timer.unref();
        return req;
      };
      return req;
    }
    req.setTimeout = () => req;
    const path = String(options.path || '').split('?')[0];
    process.nextTick(() => {
      const res = new PassThrough();
      res.headers = { 'content-type': 'application/json', 'request-id': 'req_mock' };
      let body;
      if (!keyOk) {
        res.statusCode = 401;
        body = { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } };
      } else if (path.startsWith('/v1/events')) {
        res.statusCode = 200;
        body = {
          object: 'list', has_more: false,
          data: staleEvent
            ? [{
              id: 'evt_stale',
              type: staleEventType,
              created: Math.floor(Date.now() / 1000) - 7200,
              pending_webhooks: 1,
            }]
            : [],
        };
      } else if (path.startsWith('/v1/checkout/sessions') || path.startsWith('/v1/subscriptions')) {
        res.statusCode = 200;
        body = { object: 'list', has_more: false, data: [] };
      } else {
        res.statusCode = 404;
        body = { error: { message: 'not found' } };
      }
      req.emit('response', res);
      res.end(JSON.stringify(body));
    });
    return req;
  };
}

// fetch mock for Resend + Supabase; records sent alert emails + throttle reads.
function mockFetch({
  priorAlertFingerprint = null,
  priorAlertMinutesAgo = 60,
  recentWebhookErrors = false,
  webhookQueryFails = false,
  observationInsertFails = false,
  observationInsertDelayMs = 0,
  gapInsertDelayMs = 0,
  throttleReadDelayMs = 0,
  sentryFinishDelayMs = 0,
  gapInsertFails = false,
  rejectAllWebhookInserts = false,
  latestObservationMinutesAgo = 5,
  noObservationRows = false,
  observationFreshnessQueryFails = false,
  supabaseDown = false,
  hangEmail = false,
  hangResendDomains = false,
  resendDomainErrorName = '',
  joinCanaryBroken = false,
  legalVersionsStatus = 200,
  legalVersionsBody = null,
  optionsStatus = 204,
  invalidStatus = 400,
  stalledHandoff = false,
  stalledHandoffCount = 1,
  fallbackHandoff = false,
  canaryDelayMs = 0,
  // Delay only the first N circle-checkout calls by 3100ms (one-off slow
  // answers, as seen in production), leaving later calls fast.
  slowCheckoutCalls = 0,
  sentryInProgressDelayMs = 0,
  failSentryInProgress = false,
  failSentryFinish = false,
} = {}, sentEmails, stats) {
  let checkoutCalls = 0;
  return async (url, opts) => {
    const u = String(url);
    if (u === SENTRY_CRON_URL) {
      const body = JSON.parse(opts?.body || '{}');
      stats.sentryCheckIns.push(body);
      stats.events.push(`sentry:${body.status}:started`);
      if (body.status === 'in_progress' && sentryInProgressDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, sentryInProgressDelayMs));
      }
      if (body.status !== 'in_progress' && sentryFinishDelayMs) {
        await abortableDelay(sentryFinishDelayMs, opts?.signal);
      }
      stats.events.push(`sentry:${body.status}:finished`);
      if (
        (body.status === 'in_progress' && failSentryInProgress) ||
        (body.status !== 'in_progress' && failSentryFinish)
      ) {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 202 });
    }
    if (u === 'https://www.downtownpourcollective.com/join') {
      stats.events.push('gather:join-started');
      if (canaryDelayMs) await new Promise((resolve) => setTimeout(resolve, canaryDelayMs));
      const body = joinCanaryBroken
        ? '<html><h1>Join</h1></html>'
        : '<a id="checkout-fallback">Open Secure Checkout</a><style>.btn[hidden]{display:none!important}</style>join_checkout_stalled window.location.assign';
      return new Response(body, { status: 200 });
    }
    if (u.startsWith('https://www.downtownpourcollective.com/api/legal-versions')) {
      if (canaryDelayMs) await new Promise((resolve) => setTimeout(resolve, canaryDelayMs));
      stats.legalVersionsUrls.push(u);
      const body = legalVersionsBody ?? { tos: '3.0', privacy: '4.2', memberTerms: '3.0', autoRenewalTerms: '3.0' };
      return new Response(JSON.stringify(body), { status: legalVersionsStatus, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/functions/v1/circle-checkout')) {
      stats.checkoutCalls = (stats.checkoutCalls || 0) + 1;
      if (++checkoutCalls <= slowCheckoutCalls) await new Promise((resolve) => setTimeout(resolve, 3100));
      if (canaryDelayMs) await new Promise((resolve) => setTimeout(resolve, canaryDelayMs));
      const headers = { 'sb-request-id': 'a0000000-0000-4000-8000-000000000001', 'x-deno-execution-id': 'b0000000-0000-4000-8000-000000000001' };
      if (opts?.method === 'OPTIONS') return new Response(null, { status: optionsStatus, headers: { ...headers, 'access-control-allow-methods': 'POST, OPTIONS' } });
      return new Response(JSON.stringify({ success: false, error: { code: invalidStatus === 503 ? 'BOOT_ERROR' : 'INVALID_REQUEST', message: 'secret provider diagnostic' } }), { status: invalidStatus, headers: { ...headers, 'content-type': 'application/json' } });
    }
    if (u.includes('api.resend.com/domains')) {
      if (hangResendDomains) return new Promise(() => {});
      if (resendDomainErrorName) {
        const status = resendDomainErrorName === 'restricted_api_key'
          ? 401
          : resendDomainErrorName === 'invalid_api_Key' ? 403 : 500;
        return new Response(JSON.stringify({ name: resendDomainErrorName, message: 'Resend probe failed' }), { status, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ data: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.resend.com/emails')) {
      stats.emailAttempts += 1;
      if (hangEmail) return new Promise(() => {}); // stalled Resend: never settles
      sentEmails.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ id: 'email_mock' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/rest/v1/')) {
      if (supabaseDown) return new Response('unavailable', { status: 503 });
      if (u.includes('/rest/v1/webhook_logs')) {
        if (opts?.method === 'POST') {
          const row = JSON.parse(opts.body);
          stats.webhookInserts.push(row);
          stats.events.push(`supabase:${row.source}:insert`);
          if (rejectAllWebhookInserts) {
            return new Response('writes unavailable', { status: 503 });
          }
          if (
            row.source === 'health-check-observation' &&
            observationInsertDelayMs
          ) {
            await abortableDelay(observationInsertDelayMs, opts?.signal);
          }
          if (row.source === 'health-check-observation-gap' && gapInsertDelayMs) {
            await abortableDelay(gapInsertDelayMs, opts?.signal);
          }
          if (
            row.source === 'health-check-observation' &&
            observationInsertFails
          ) {
            return new Response('insert failed', { status: 503 });
          }
          if (row.source === 'health-check-observation-gap' && gapInsertFails) {
            return new Response('gap insert failed', { status: 503 });
          }
          return new Response(null, { status: 201 });
        }
        if (u.includes(
          'source=in.(health-check-observation,health-check-observation-gap)',
        )) {
          stats.observationFreshnessQueries.push(u);
          if (observationFreshnessQueryFails) {
            return new Response('freshness query failed', { status: 503 });
          }
          const rows = noObservationRows
            ? []
            : [{
              ts: new Date(
                Date.now() - latestObservationMinutesAgo * 60000,
              ).toISOString(),
            }];
          return new Response(JSON.stringify(rows), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.includes('source=eq.health-check&')) {
          stats.throttleReads += 1;
          if (throttleReadDelayMs) {
            await abortableDelay(throttleReadDelayMs, opts?.signal);
          }
          const requested = u.match(/fingerprint=eq\.([0-9a-f]+)/)?.[1];
          const sinceText = u.match(/ts=gte\.([^&]+)/)?.[1];
          const since = sinceText
            ? new Date(decodeURIComponent(sinceText)).getTime()
            : 0;
          const priorAlertAt = Date.now() - priorAlertMinutesAgo * 60000;
          const rows = requested && requested === priorAlertFingerprint &&
            priorAlertAt >= since
            ? [{ ts: new Date(priorAlertAt).toISOString() }]
            : [];
          return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        stats.webhookErrorQueries.push(u);
        if (webhookQueryFails) {
          return new Response('query failed', { status: 503 });
        }
        return new Response(JSON.stringify(
          recentWebhookErrors ? [{ ts: new Date().toISOString(), message: 'handler failed: boom' }] : []
        ), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('/rest/v1/site_events')) {
        const rows = [];
        if (stalledHandoff) {
          for (let i = 0; i < stalledHandoffCount; i += 1) {
            rows.push({
              event: 'join_checkout_stalled',
              flow_id: '00000000-0000-4000-8000-' +
                String(i + 1).padStart(12, '0'),
            });
          }
        }
        if (fallbackHandoff) rows.push({ event: 'join_checkout_fallback_clicked', flow_id: '00000000-0000-4000-8000-000000000002' });
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch: ' + u);
  };
}

async function run(
  mockOpts = {},
  envTweaks = null,
  reqHeaders = { authorization: 'Bearer cron-secret' },
  postImportEnvTweaks = null,
) {
  setHealthyEnv();
  if (envTweaks) envTweaks();
  const sentEmails = [];
  const stats = {
    throttleReads: 0,
    emailAttempts: 0,
    stripeAttempts: [],
    legalVersionsUrls: [],
    webhookInserts: [],
    webhookErrorQueries: [],
    observationFreshnessQueries: [],
    sentryCheckIns: [],
    events: [],
  };
  const origFetch = globalThis.fetch;
  const origHttps = https.request;
  const origAllSettled = Promise.allSettled;
  globalThis.fetch = mockFetch(mockOpts, sentEmails, stats);
  https.request = mockStripeHttps({
    ...mockOpts,
    stripeAttempts: stats.stripeAttempts,
  });
  const handler = await fresh();
  if (postImportEnvTweaks) postImportEnvTweaks();
  if (mockOpts.gatherFails) {
    Promise.allSettled = async () => {
      throw new Error('forced gather failure');
    };
  }
  const { res, out } = mockRes();
  // withTimeout/AbortSignal timers are unref'ed; socketless mocks would let
  // the event loop drain before they fire, so hold the loop open.
  const keepAlive = setTimeout(() => {}, 40000);
  const startedAt = Date.now();
  try {
    await handler({ method: 'GET', headers: reqHeaders }, res);
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = origFetch;
    https.request = origHttps;
    Promise.allSettled = origAllSettled;
  }
  const elapsed = Date.now() - startedAt;
  return { out, sentEmails, stats, elapsed };
}

// Mock writes must observe opts.signal, or a budget change would be untestable:
// supabaseInsert bounds itself with AbortSignal.timeout, and a mock that
// ignored it would resolve however long the budget was.
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function insertsFrom(stats, source) {
  return stats.webhookInserts.filter((row) => row.source === source);
}

// Case 1: CRON_SECRET missing -> fail closed with 503
{
  const { out, stats } = await run({}, () => {
    delete process.env.CRON_SECRET;
  });
  check('no CRON_SECRET -> 503 (fails closed)', out.status === 503, out);
  check('no CRON_SECRET sends no Sentry check-in',
    stats.sentryCheckIns.length === 0,
    stats.sentryCheckIns);
}

// Case 2: wrong bearer -> 401
{
  const { out, stats } = await run(
    {},
    null,
    { authorization: 'Bearer wrong' },
  );
  check('wrong bearer -> 401', out.status === 401, out);
  check('wrong bearer sends no Sentry check-in',
    stats.sentryCheckIns.length === 0,
    stats.sentryCheckIns);
}

// Case 3: dashboard token accepted for manual runs
{
  const { out, stats } = await run(
    {},
    () => { process.env.DASHBOARD_TOKEN = 'dash-token'; },
    { authorization: 'Bearer dash-token' },
  );
  check('dashboard token accepted -> 200', out.status === 200, out);
  check('manual dashboard run sends no Sentry check-in',
    stats.sentryCheckIns.length === 0,
    stats.sentryCheckIns);
}

// Case 4: all healthy -> ok:true, no email
{
  const { out, sentEmails, stats } = await run({});
  check('healthy -> ok:true', out.status === 200 && out.body.ok === true, out.body);
  check('healthy -> no alert email', sentEmails.length === 0, sentEmails);
  const [started, completed] = stats.sentryCheckIns;
  check('healthy cron sends paired in-progress and OK check-ins',
    stats.sentryCheckIns.length === 2 &&
      started?.status === 'in_progress' &&
      completed?.status === 'ok' &&
      started?.check_in_id === completed?.check_in_id,
    stats.sentryCheckIns);
  check('Cron check-in IDs and payloads are allowlisted',
    /^[a-f0-9]{32}$/.test(started?.check_in_id || '') &&
      JSON.stringify(Object.keys(started || {}).sort()) ===
        JSON.stringify([
          'check_in_id',
          'environment',
          'monitor_config',
          'status',
        ]) &&
      JSON.stringify(Object.keys(completed || {}).sort()) ===
        JSON.stringify(['check_in_id', 'duration', 'environment', 'status']),
    stats.sentryCheckIns);
  check('OK check-in follows the evidence append attempt',
    stats.events.indexOf('supabase:health-check-observation:insert') <
      stats.events.indexOf('sentry:ok:started'),
    stats.events);
  check('Sentry monitor config pins liveness and recovery policy',
    started?.environment === 'production' &&
      started?.monitor_config?.schedule?.type === 'crontab' &&
      started?.monitor_config?.schedule?.value === '*/5 * * * *' &&
      started?.monitor_config?.checkin_margin === 10 &&
      started?.monitor_config?.max_runtime === 1 &&
      started?.monitor_config?.failure_issue_threshold === 1 &&
      started?.monitor_config?.recovery_threshold === 1 &&
      Number.isFinite(completed?.duration),
    stats.sentryCheckIns);
}

// Case 5: production join markup loses its native handoff recovery -> alert
let brokenJoinFingerprint = null;
{
  const { out, sentEmails, stats } = await run({ joinCanaryBroken: true });
  brokenJoinFingerprint = out.body.fingerprint;
  check('broken checkout canary is flagged', out.body.problems.some((p) => p.includes('checkout canary')), out.body.problems);
  check('broken checkout canary sends an alert', out.body.alerted === true && sentEmails.length === 1, out.body);
  check('business incident still completes the Cron check-in as OK',
    stats.sentryCheckIns.at(-1)?.status === 'ok',
    stats.sentryCheckIns);
}

// Case 6: one stalled browser handoff is visible without paging operators.
{
  const { out, sentEmails } = await run({ stalledHandoff: true });
  check(
    'stalled checkout handoff is visible',
    out.body.warnings.some((warning) =>
      warning.includes('stalled checkout handoff')),
    out.body.warnings,
  );
  check(
    'one stalled checkout handoff sends no alert',
    out.body.alerted === false && sentEmails.length === 0,
    out.body,
  );
}

// Case 7: recovery-link use is dashboard context, not a paging incident
{
  const { out, sentEmails } = await run({ fallbackHandoff: true });
  check('fallback use alone remains healthy', out.body.ok === true, out.body);
  check('fallback use alone sends no alert', sentEmails.length === 0, sentEmails);
}

// Case 8: the four bounded canary probes run concurrently
{
  const { out, elapsed } = await run({ canaryDelayMs: 300 });
  check('parallel canary remains healthy', out.body.ok === true, out.body);
  check('parallel canary completes within one probe window', elapsed < 700, `took ${elapsed}ms`);
}

// A monitor deadline is not proof of an endpoint outage. Late responses must
// not rewrite the evidence snapshot after the observation row was assembled.
{
  const { out, stats } = await run({ canaryDelayMs: 3100 });
  const probes = insertsFrom(stats, 'health-check-observation')[0]?.detail?.probe_diagnostics;
  // Legal versions is probed once; each checkout canary probe is tried twice.
  check('probe timeouts persist one timing record per try', probes?.length === 7 && probes.every((p) => p.failure_kind === 'timeout' && p.elapsed_ms >= 2900), probes);
  check('a canary that stays down is retried exactly once per probe',
    probes?.filter((p) => p.attempt === 2).length === 3 && probes.filter((p) => p.attempt === 1).length === 3, probes);
  check('probe timeouts never invent response status or request identity', probes.every((p) => p.http_status === undefined && p.request_id === undefined && p.provider_request_id === undefined), probes);
  check('timed-out contract check is unknown rather than broken', out.body.observations.some((o) => o.key === 'checkout-canary:validation' && o.state === 'unknown'), out.body.observations);
}

// Case 9: preview failures are visible but never page production operators
{
  const { out, sentEmails } = await run({ joinCanaryBroken: true }, () => { process.env.VERCEL_ENV = 'preview'; });
  check('preview canary failure remains visible', out.body.ok === false, out.body);
  check('preview canary failure suppresses alert email', out.body.alert_suppressed === true && sentEmails.length === 0, out.body);
}

// Case 10: broken Stripe key -> capability problems + alert email sent
let brokenKeyFingerprint = null;
{
  const { out, sentEmails } = await run({ keyOk: false }, () => {
    process.env.NOTIFY_DEPOSIT_TO = 'nick@downtownpourcollective.com,hello@downtownpourcollective.com';
    process.env.NOTIFY_DEPOSIT_FROM = 'Downtown Pour Collective <hello@downtownpourcollective.com>';
    process.env.NOTIFY_TO = 'nick@downtownpourcollective.com,partners@downtownpourcollective.com';
    process.env.NOTIFY_FROM = 'DPC Partners <partners@downtownpourcollective.com>';
    process.env.AUTOACK_FROM = 'Downtown Pour Collective <partners@downtownpourcollective.com>';
    process.env.AUTOACK_REPLY_TO = 'nick@downtownpourcollective.com';
    process.env.WELCOME_FROM = 'Downtown Pour Collective <hello@downtownpourcollective.com>';
    process.env.WELCOME_REPLY_TO = 'hello@downtownpourcollective.com';
  });
  brokenKeyFingerprint = out.body.fingerprint;
  check('broken key -> ok:false', out.body.ok === false, out.body);
  check('capability probe named', out.body.problems.some((p) => p.includes('Stripe key can read')), out.body.problems);
  check('alert email sent', out.body.alerted === true && sentEmails.length === 1, out.body);
  check(
    'alert email uses reviewed policy text',
    JSON.stringify(sentEmails[0])
      .includes('Stripe checkout access is rejected') &&
      !JSON.stringify(sentEmails[0]).includes('Invalid API Key'),
    sentEmails[0],
  );
  check('alert email uses only the ops recipient', JSON.stringify(sentEmails[0]?.to) === JSON.stringify([OPS_TO]), sentEmails[0]);
  check('alert email uses the ops sender', sentEmails[0]?.from === OPS_FROM, sentEmails[0]);
  check('alert email uses the ops reply-to', sentEmails[0]?.reply_to === OPS_REPLY_TO, sentEmails[0]);
  check('fingerprint returned', typeof brokenKeyFingerprint === 'string' && brokenKeyFingerprint.length > 0, out.body);
}

// Case 11: a transient Resend management-endpoint timeout remains visible in
// logs but does not page operators when the actual email path is still usable.
{
  const { out, sentEmails } = await run({ hangResendDomains: true });
  check('Resend probe timeout marks health JSON unhealthy', out.body.ok === false, out.body);
  check('Resend probe timeout is returned as a warning', out.body.warnings.some((warning) => warning.includes('timed out')), out.body);
  check('Resend probe timeout leaves paging problems empty', out.body.problems.length === 0, out.body);
  check('Resend probe timeout alone sends no alert', out.body.alerted === false && sentEmails.length === 0, out.body);
}

// Case 12: a transient Resend API failure is also non-paging.
{
  const { out, sentEmails } = await run({ resendDomainErrorName: 'application_error' });
  check('transient Resend API failure marks health JSON unhealthy', out.body.ok === false, out.body);
  check('transient Resend API failure is returned as a warning', out.body.warnings.some((warning) => warning.includes('Resend probe failed')), out.body);
  check('transient Resend API failure leaves paging problems empty', out.body.problems.length === 0, out.body);
  check('transient Resend API failure sends no alert', out.body.alerted === false && sentEmails.length === 0, out.body);
}

// Case 13: an explicit Resend credential rejection remains a paging problem.
{
  const { out, sentEmails } = await run({ resendDomainErrorName: 'invalid_api_Key' });
  check('invalid Resend key is flagged', out.body.problems.some((p) => p.includes('Resend key accepted')), out.body.problems);
  check('invalid Resend key attempts an alert', out.body.alerted === true && sentEmails.length === 1, out.body);
}

// Case 14: a restricted Resend key is a persistent permission mismatch.
{
  const { out, sentEmails } = await run({ resendDomainErrorName: 'restricted_api_key' });
  check('restricted Resend key is flagged', out.body.problems.some((p) => p.includes('Resend key accepted')), out.body.problems);
  check('restricted Resend key attempts an alert', out.body.alerted === true && sentEmails.length === 1, out.body);
}

// Case 15: stale undelivered event -> flagged
{
  const { out } = await run({ staleEvent: true });
  check('stale undelivered event flagged', out.body.problems.some((p) => p.includes('undelivered')), out.body.problems);
}

// Case 16: recent webhook errors -> flagged
{
  const { out } = await run({ recentWebhookErrors: true });
  check('recent webhook errors flagged', out.body.problems.some((p) => p.includes('webhook error')), out.body.problems);
}

// Case 17: SEV-1 retains the six-hour suppression window.
{
  const { out, sentEmails } = await run({
    joinCanaryBroken: true,
    priorAlertFingerprint: brokenJoinFingerprint,
  });
  check('same fingerprint throttled', out.body.throttled === true && out.body.alerted === false, out.body);
  check('throttled -> no email sent', sentEmails.length === 0, sentEmails);
}

// Case 18: a DIFFERENT prior incident does not suppress a new one
{
  const { out, sentEmails } = await run({ keyOk: false, priorAlertFingerprint: 'deadbeef00000000' });
  check('new incident alerts despite recent unrelated alert', out.body.alerted === true && sentEmails.length === 1, out.body);
}

// Case 19: Resend hangs on the alert send -> handler still returns before the
// function deadline with alert_error populated (bounded by ALERT_SEND timeout)
{
  const { out, elapsed } = await run({ keyOk: false, hangEmail: true });
  check('hanging alert send -> handler still returns 200', out.status === 200, out);
  check('hanging alert send -> alert_error populated', /timed out/.test(out.body.alert_error || ''), out.body);
  check('hanging alert send -> within time budget', elapsed < 10000, `took ${elapsed}ms`);
}

// Case 20: Supabase down -> throttle I/O skipped entirely, alert still sends
{
  const { out, sentEmails, stats } = await run({ supabaseDown: true });
  check('supabase down flagged', out.body.problems.some((p) => p.includes('Supabase reachable')), out.body.problems);
  check('supabase down -> alert still sent', out.body.alerted === true && sentEmails.length === 1, out.body);
  check('supabase down -> throttle read skipped', stats.throttleReads === 0, stats);
}

// Case 21: /api/legal-versions is down -> both checkout pages block, so page.
{
  const { out, sentEmails } = await run({ legalVersionsStatus: 503 });
  check('legal-versions outage flagged', out.body.problems.some((p) => p.includes('/api/legal-versions is unhealthy')), out.body.problems);
  check('legal-versions outage names the consequence', out.body.problems.some((p) => p.includes('checkout are blocked')), out.body.problems);
  check('legal-versions outage -> alert sent', out.body.alerted === true && sentEmails.length === 1, out.body);
}

// Case 22: a structurally incomplete 200 breaks checkout exactly as hard as a
// 503 does — this is what future schema drift looks like — so it must page too.
{
  const { out } = await run({ legalVersionsBody: { tos: '3.0', privacy: '4.2', memberTerms: '3.0' } });
  check('incomplete legal-versions tuple flagged', out.body.problems.some((p) => p.includes('incomplete tuple')), out.body.problems);
  check('incomplete legal-versions names the missing key', out.body.problems.some((p) => p.includes('autoRenewalTerms')), out.body.problems);
}

// Case 23: the probe must bypass the CDN. A cached 200 would keep reporting
// healthy straight through a grant regression or a missing singleton row.
{
  const { out, stats } = await run({});
  check('legal-versions probed exactly once', stats.legalVersionsUrls.length === 1, stats.legalVersionsUrls);
  check('legal-versions probe uses ?fresh=1', stats.legalVersionsUrls.every((u) => u.includes('fresh=1')), stats.legalVersionsUrls);
  check('healthy legal-versions raises nothing', !out.body.problems.some((p) => p.includes('legal-versions')), out.body.problems);
}

// Case 24: business-notification variables cannot activate the operational
// route when its own required settings are absent.
{
  const { out, sentEmails } = await run({}, () => {
    delete process.env.ALERT_TO;
    delete process.env.ALERT_FROM;
    delete process.env.ALERT_REPLY_TO;
    process.env.NOTIFY_DEPOSIT_TO = 'nick@downtownpourcollective.com,hello@downtownpourcollective.com';
    process.env.NOTIFY_DEPOSIT_FROM = 'Downtown Pour Collective <hello@downtownpourcollective.com>';
    process.env.NOTIFY_TO = 'nick@downtownpourcollective.com,partners@downtownpourcollective.com';
    process.env.NOTIFY_FROM = 'DPC Partners <partners@downtownpourcollective.com>';
    process.env.AUTOACK_FROM = 'Downtown Pour Collective <partners@downtownpourcollective.com>';
    process.env.AUTOACK_REPLY_TO = 'nick@downtownpourcollective.com';
    process.env.WELCOME_FROM = 'Downtown Pour Collective <hello@downtownpourcollective.com>';
    process.env.WELCOME_REPLY_TO = 'hello@downtownpourcollective.com';
  });
  check('business-only config sends no ops email', sentEmails.length === 0, sentEmails);
  check('missing ops config makes the health check unhealthy', out.body.ok === false, out.body);
  check(
    'missing ops config is present in health problems',
    ['ALERT_TO', 'ALERT_FROM', 'ALERT_REPLY_TO'].every((name) =>
      out.body.problems.some((problem) => problem.includes(name))),
    out.body,
  );
  check(
    'business-only config reports the blocking ops recipient',
    String(out.body.alert_error).includes('ALERT_TO') &&
      !String(out.body.alert_error).includes('ALERT_FROM') &&
      !String(out.body.alert_error).includes('ALERT_REPLY_TO'),
    out.body,
  );
}

// Case 25: missing optional reply-to remains visible but cannot silence the
// operational route.
{
  const { out, sentEmails } = await run({}, () => {
    delete process.env.ALERT_REPLY_TO;
  });
  check(
    'missing reply-to still sends an ops email',
    out.body.alerted === true && sentEmails.length === 1,
    out.body,
  );
  check(
    'missing reply-to makes the health check unhealthy',
    out.body.ok === false,
    out.body,
  );
  check(
    'missing reply-to is present in health problems',
    out.body.problems.some((problem) => problem.includes('ALERT_REPLY_TO')),
    out.body,
  );
  check(
    'missing reply-to does not set alert_error',
    !out.body.alert_error,
    out.body,
  );
  check(
    'missing reply-to is omitted from Resend',
    sentEmails.length === 1 && !Object.hasOwn(sentEmails[0], 'reply_to'),
    sentEmails[0],
  );
}

// Case 26: a future Vercel edit cannot restore Nick or hello@ to any
// operational delivery identity.
for (const [label, name, value] of [
  ['ALERT_TO', 'ALERT_TO', 'hello@downtownpourcollective.com'],
  ['ALERT_TO plus alias', 'ALERT_TO', 'hello+ops@downtownpourcollective.com'],
  ['ALERT_TO dotted alias', 'ALERT_TO', 'h.e.l.l.o@downtownpourcollective.com'],
]) {
  const { out, sentEmails } = await run({}, () => {
    process.env[name] = value;
  });
  check(
    `${label} rejects a prohibited ops identity`,
    sentEmails.length === 0,
    sentEmails,
  );
  check(
    `${label} makes the health check unhealthy`,
    out.body.ok === false,
    out.body,
  );
  check(
    `${label} is present in health problems`,
    out.body.problems.some((problem) => problem.includes(name)),
    out.body,
  );
  check(
    `${label} reports its prohibited ops identity`,
    String(out.body.alert_error).includes(name),
    out.body,
  );
}

// Case 27: missing sender configuration remains visible but falls back to a
// safe operations-only identity instead of silencing the alert.
{
  const { out, sentEmails } = await run({}, () => {
    delete process.env.ALERT_FROM;
  });
  check(
    'missing sender still sends an ops email',
    out.body.alerted === true && sentEmails.length === 1,
    out.body,
  );
  check(
    'missing sender makes the health check unhealthy',
    out.body.ok === false,
    out.body,
  );
  check(
    'missing sender is present in health problems',
    out.body.problems.some((problem) => problem.includes('ALERT_FROM')),
    out.body,
  );
  check(
    'missing sender does not set alert_error',
    !out.body.alert_error,
    out.body,
  );
  check(
    'missing sender uses the safe operations fallback',
    sentEmails[0]?.from ===
      'Downtown Pour Collective Operations <support@downtownpourcollective.com>',
    sentEmails[0],
  );
}

// Case 28: prohibited optional identities are reported, sanitized, and never
// allowed to block the required recipient route.
for (const [name, value] of [
  ['ALERT_FROM', 'DPC Operations <nick@downtownpourcollective.com>'],
  ['ALERT_REPLY_TO', 'hello@downtownpourcollective.com'],
]) {
  const { out, sentEmails } = await run({}, () => {
    process.env[name] = value;
  });
  check(
    `${name} remains visible as unhealthy`,
    out.body.ok === false,
    out.body,
  );
  check(
    `${name} still sends an ops email`,
    out.body.alerted === true && sentEmails.length === 1,
    out.body,
  );
  check(`${name} does not set alert_error`, !out.body.alert_error, out.body);
  check(
    `${name} is absent from the outbound message`,
    !JSON.stringify(sentEmails[0]).includes(value),
    sentEmails[0],
  );
}

// Case 29: configuration is read for each invocation so an authenticated
// post-deploy check proves which recipient the running function sees.
{
  const rotatedRecipient = 'rotated-ops@example.com';
  const { out, sentEmails } = await run(
    { keyOk: false },
    null,
    { authorization: 'Bearer cron-secret' },
    () => { process.env.ALERT_TO = rotatedRecipient; },
  );
  check(
    'runtime recipient change still sends',
    out.body.alerted === true,
    out.body,
  );
  check(
    'runtime recipient change reaches the current value',
    sentEmails[0]?.to?.length === 1 && sentEmails[0].to[0] === rotatedRecipient,
    sentEmails[0],
  );
}

// Case 30: malformed identities cannot reach Resend and turn a configuration
// defect into a silent provider rejection.
for (const [name, expected] of [
  ['ALERT_TO', 'blocked'],
  ['ALERT_FROM', 'fallback'],
  ['ALERT_REPLY_TO', 'omitted'],
]) {
  const { out, sentEmails } = await run({}, () => {
    process.env[name] = 'not-an-email';
  });
  check(
    `${name} malformed value is reported`,
    out.body.problems.some((problem) => problem.includes(`${name} is invalid`)),
    out.body,
  );
  if (expected === 'blocked') {
    check(
      `${name} malformed value blocks delivery`,
      sentEmails.length === 0,
      out.body,
    );
  } else {
    check(
      `${name} malformed value preserves delivery`,
      sentEmails.length === 1,
      out.body,
    );
    check(
      `${name} malformed value is absent from the message`,
      sentEmails[0] && !JSON.stringify(sentEmails[0]).includes('not-an-email'),
      sentEmails[0],
    );
  }
}

// Case 31: a terminal dot on the DPC domain cannot evade the prohibited
// mailbox check.
{
  const { out, sentEmails } = await run({}, () => {
    process.env.ALERT_TO = 'hello@downtownpourcollective.com.';
  });
  check(
    'terminal-dot alias blocks delivery',
    sentEmails.length === 0,
    out.body,
  );
  check(
    'terminal-dot alias is reported as prohibited',
    out.body.problems.some((problem) =>
      problem.includes('ALERT_TO contains a prohibited operational identity')),
    out.body,
  );
}

// Case 32: every authenticated healthy Production run leaves one atomic,
// allowlisted observation row independently of notification delivery.
{
  const { out, stats } = await run({});
  const rows = insertsFrom(stats, 'health-check-observation');
  check(
    'healthy production run writes one observation row',
    rows.length === 1,
    stats,
  );
  const row = rows[0];
  check(
    'observation row uses pinned bookkeeping identity',
    row?.level === 'info' && row?.message === 'health check observations',
    row,
  );
  check(
    'observation detail has only allowlisted top-level fields',
    JSON.stringify(Object.keys(row?.detail || {}).sort()) ===
      JSON.stringify(['checked_at', 'environment', 'observations', 'probe_diagnostics', 'timings']),
    row,
  );
  check(
    'observation items have only key, severity, and state',
    row?.detail?.observations?.length > 0 &&
      row.detail.observations.every((item) =>
        JSON.stringify(Object.keys(item).sort()) ===
          JSON.stringify(['key', 'severity', 'state'])),
    row,
  );
  check(
    'healthy observations are explicit',
    row?.detail?.observations?.every((item) => item.state === 'healthy'),
    row,
  );
  check(
    'observation timings are integer milliseconds',
    Object.values(row?.detail?.timings || {}).length > 0 &&
      Object.values(row.detail.timings).every(Number.isInteger),
    row,
  );
  check(
    'observation evidence includes comparable total runtime',
    Number.isInteger(row?.detail?.timings?.total_ms),
    row,
  );
  check(
    'healthy response exposes explicit observations',
    out.body.observations?.length > 0,
    out.body,
  );
}

// Case 33: Preview and Development do not create Production evidence.
{
  const { stats } = await run({}, () => {
    process.env.VERCEL_ENV = 'preview';
  });
  check(
    'preview writes no production observation row',
    insertsFrom(stats, 'health-check-observation').length === 0,
    stats,
  );
}

// Case 34: bookkeeping can never feed the production webhook-error signal.
{
  const { stats } = await run({});
  check(
    'webhook error probe is source allowlisted',
    stats.webhookErrorQueries.length === 1 &&
      stats.webhookErrorQueries[0].includes('source=eq.stripe-webhook'),
    stats.webhookErrorQueries,
  );
}

// Case 35: a failed diagnostic query is unknown, never implicitly healthy.
{
  const { out } = await run({ webhookQueryFails: true });
  const observation = out.body.observations?.find((item) =>
    item.key === 'webhook_errors');
  check(
    'failed webhook query records unknown',
    observation?.state === 'unknown' && observation?.severity === 'SEV-2',
    out.body,
  );
}

// Case 36: a failed evidence append is visible and uses a distinct info-level
// coverage-gap source if the second write succeeds.
{
  const { out, sentEmails, stats } = await run({
    observationInsertFails: true,
  });
  const gaps = insertsFrom(stats, 'health-check-observation-gap');
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-append');
  check(
    'failed observation append records a coverage gap',
    gaps.length === 1,
    stats,
  );
  check('coverage gap stays info-level', gaps[0]?.level === 'info', gaps[0]);
  check(
    'failed observation append is explicit unknown',
    observation?.state === 'unknown',
    out.body,
  );
  check(
    'healthy run with failed evidence sends one stateless alert',
    sentEmails.length === 1,
    sentEmails,
  );
}

// Case 37: outbound notifications use policy text, not arbitrary provider
// details, and the old generic subject is unreachable.
{
  const { sentEmails } = await run({ keyOk: false });
  const payload = JSON.stringify(sentEmails[0]);
  check(
    'alert subject contains severity, environment, and capability',
    /^\[SEV-0\]\[PROD\]\[[A-Z-]+\]/.test(sentEmails[0]?.subject || ''),
    sentEmails[0],
  );
  check(
    'alert excludes raw provider errors',
    !payload.includes('Invalid API Key'),
    sentEmails[0],
  );
  check(
    'old generic alert subject is absent',
    !payload.includes('DPC ops alert:'),
    sentEmails[0],
  );
}

// Case 38: mixed severities lead with the highest and disclose additional
// findings without leaking webhook log messages.
{
  const { sentEmails } = await run({
    legalVersionsBody: { tos: '3.0', privacy: '4.2', memberTerms: '3.0' },
    recentWebhookErrors: true,
  });
  const payload = JSON.stringify(sentEmails[0]);
  check(
    'mixed alert leads with SEV-0',
    sentEmails[0]?.subject?.startsWith('[SEV-0]'),
    sentEmails[0],
  );
  check(
    'mixed alert states additional findings exist',
    /additional finding/.test(sentEmails[0]?.subject || ''),
    sentEmails[0],
  );
  check(
    'mixed alert excludes webhook free text',
    !payload.includes('handler failed: boom'),
    sentEmails[0],
  );
}

// Case 39: an isolated handoff stall with healthy canaries is informational
// and never claims checkout is unavailable.
{
  const { out, sentEmails } = await run({ stalledHandoff: true });
  const observation = out.body.observations?.find((item) =>
    item.key === 'checkout_handoff_stalled');
  check(
    'isolated handoff stall is SEV-2',
    observation?.state === 'unhealthy' && observation?.severity === 'SEV-2',
    out.body,
  );
  check(
    'isolated handoff stall sends no immediate email',
    sentEmails.length === 0,
    sentEmails,
  );
}

// Case 40: an undelivered event outside the reviewed sensitive allowlist is
// dashboard-only during the immediate tranche.
{
  const { out, sentEmails } = await run({
    staleEvent: true,
    staleEventType: 'product.updated',
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'undelivered_events');
  check(
    'non-sensitive undelivered event is SEV-2',
    observation?.severity === 'SEV-2',
    out.body,
  );
  check(
    'non-sensitive undelivered event sends no email',
    sentEmails.length === 0,
    sentEmails,
  );
}

// Case 41: SEV-0 reminders use a 30-minute window rather than the legacy
// six-hour silence.
{
  const incident = { legalVersionsBody: { tos: '3.0' } };
  const first = await run(incident);
  const recent = await run({
    ...incident,
    priorAlertFingerprint: first.out.body.fingerprint,
    priorAlertMinutesAgo: 25,
  });
  const due = await run({
    ...incident,
    priorAlertFingerprint: first.out.body.fingerprint,
    priorAlertMinutesAgo: 31,
  });
  check(
    'SEV-0 remains quiet before 30 minutes',
    recent.out.body.throttled === true,
    recent.out.body,
  );
  check(
    'SEV-0 reminds after 30 minutes',
    due.out.body.alerted === true,
    due.out.body,
  );
}

// Case 42: Claude round-two polish — compact display-name syntax is accepted
// instead of mysteriously selecting the fallback sender.
{
  const compactSender = 'DPC Operations<ops-sender@example.com>';
  const { sentEmails } = await run({ keyOk: false }, () => {
    process.env.ALERT_FROM = compactSender;
  });
  check(
    'compact sender display syntax is accepted',
    sentEmails[0]?.from === compactSender,
    sentEmails[0],
  );
}

// Case 43: throttling controls notification delivery, never evidence capture.
{
  const first = await run({ joinCanaryBroken: true });
  const repeated = await run({
    joinCanaryBroken: true,
    priorAlertFingerprint: first.out.body.fingerprint,
  });
  check('throttled run still writes one observation row',
    repeated.out.body.throttled === true &&
      insertsFrom(
        repeated.stats,
        'health-check-observation',
      ).length === 1,
    repeated.stats);
  const evidence = insertsFrom(
    repeated.stats,
    'health-check-observation',
  )[0];
  check('throttled runtime includes its throttle phase',
    Number.isInteger(evidence?.detail?.timings?.throttle_read_ms) &&
      Number.isInteger(evidence?.detail?.timings?.total_ms),
    evidence);
}

// Case 44: a notification-provider failure also cannot erase run evidence.
{
  const failed = await run({ keyOk: false, hangEmail: true });
  check('alert-failed run still writes one observation row',
    /timed out/.test(failed.out.body.alert_error || '') &&
      insertsFrom(
        failed.stats,
        'health-check-observation',
      ).length === 1,
    failed.stats);
  const evidence = insertsFrom(
    failed.stats,
    'health-check-observation',
  )[0];
  // Allow small timer/clock jitter (CI recorded 3999ms for the 4000ms timeout),
  // while still requiring the persisted total to include the failed send.
  check('alert-failed runtime includes the failed send',
    evidence?.detail?.timings?.alert_send_ms >= 3900 &&
      evidence?.detail?.timings?.total_ms >= evidence.detail.timings.alert_send_ms,
    evidence);
}

// Case 45: repeated stalls cross the interim threshold and become SEV-1.
{
  const { out, sentEmails } = await run({
    stalledHandoff: true,
    stalledHandoffCount: 2,
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'checkout_handoff_stalled');
  check('repeated checkout stalls are SEV-1',
    observation?.state === 'unhealthy' &&
      observation?.severity === 'SEV-1',
    out.body);
  check('repeated checkout stalls send an alert',
    out.body.alerted === true && sentEmails.length === 1,
    out.body);
}

// Case 46: the reviewed Stripe event allowlist promotes money/access events.
{
  const { out, sentEmails } = await run({ staleEvent: true });
  const observation = out.body.observations?.find((item) =>
    item.key === 'undelivered_events');
  check('sensitive undelivered event is SEV-0',
    observation?.state === 'unhealthy' &&
      observation?.severity === 'SEV-0',
    out.body);
  check('sensitive undelivered event sends an alert',
    out.body.alerted === true && sentEmails.length === 1,
    out.body);
}

// Case 47: durable evidence contains policy data, never provider diagnostics.
{
  const { stats } = await run({ keyOk: false });
  const evidence = insertsFrom(stats, 'health-check-observation')[0];
  check('observation evidence excludes arbitrary provider text',
    !JSON.stringify(evidence).includes('Invalid API Key'),
    evidence);
}

// Provider outages must not masquerade as broken application contracts.
for (const fixture of [{ optionsStatus: 503 }, { invalidStatus: 503 }, { invalidStatus: 429 }]) {
  const { out, stats } = await run(fixture);
  const state = (key) => out.body.observations.find((item) => item.key === 'checkout-canary:' + key);
  check('provider outage is an availability incident with existing SEV-0 urgency', state('availability')?.state === 'unhealthy' && state('availability')?.severity === 'SEV-0', out.body);
  check('unavailable probe does not assert a broken contract', state(fixture.optionsStatus ? 'cors' : 'validation')?.state === 'unknown', out.body);
  const evidence = insertsFrom(stats, 'health-check-observation')[0];
  const probes = evidence?.detail?.probe_diagnostics;
  const probe = probes?.find((item) => item.stage === (fixture.optionsStatus ? 'options' : 'validation'));
  check('durable probe evidence carries status, timing and correlation', probes?.length === 4 && probe?.http_status === (fixture.optionsStatus || fixture.invalidStatus) && Number.isInteger(probe.elapsed_ms) && probe.provider_request_id === 'a0000000-0000-4000-8000-000000000001', probes);
  check('durable probe evidence omits raw provider messages', !JSON.stringify(evidence).includes('secret provider diagnostic'), evidence);
  if (fixture.invalidStatus === 503) check('durable probe evidence includes bounded body code', probe.body_code === 'BOOT_ERROR', probe);
}
{
  const { out } = await run({ invalidStatus: 200 });
  check('invalid-request contract regression remains SEV-0', out.body.observations.some((item) => item.key === 'checkout-canary:validation' && item.state === 'unhealthy' && item.severity === 'SEV-0'), out.body);
}

// Case 48: missing audience sync configuration is dashboard-only SEV-2.
{
  const { out, sentEmails } = await run({}, () => {
    delete process.env.RESEND_FOUNDING_AUDIENCE_ID;
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'check:Resend founding audience ID set');
  check('missing audience configuration is SEV-2',
    observation?.state === 'unhealthy' &&
      observation?.severity === 'SEV-2',
    out.body);
  check('missing audience configuration sends no email',
    out.body.problems.length === 0 &&
      out.body.warnings.length === 1 &&
      sentEmails.length === 0,
    out.body);
}

// Case 49: Preview and Development suppress Production evidence. An unknown
// environment fails noisy without contaminating the Production dataset.
for (const environment of ['preview', 'development']) {
  const { stats } = await run({}, () => {
    process.env.VERCEL_ENV = environment;
  });
  check(`${environment || 'unset'} writes no production evidence`,
    insertsFrom(stats, 'health-check-observation').length === 0 &&
      stats.observationFreshnessQueries.length === 0 &&
      stats.sentryCheckIns.length === 0,
    stats);
}
{
  const { out, sentEmails, stats } = await run({}, () => {
    delete process.env.VERCEL_ENV;
  });
  check('unset environment sends a monitoring alert',
    out.body.problems.some((problem) => problem.includes('VERCEL_ENV')) &&
      sentEmails.length === 1 &&
      sentEmails[0]?.subject?.includes('[UNKNOWN]'),
    out.body);
  check('unset environment writes no mislabeled Production evidence',
    insertsFrom(stats, 'health-check-observation').length === 0 &&
      stats.observationFreshnessQueries.length === 0 &&
      stats.sentryCheckIns.length === 0,
    stats);
}

// Case 50: a write-only Supabase fault cannot emit both the main incident and
// a second evidence-failure email on the same invocation.
{
  const { out, sentEmails, stats } = await run({
    keyOk: false,
    rejectAllWebhookInserts: true,
    latestObservationMinutesAgo: 20,
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-append');
  check('write-only fault leaves evidence state unknown',
    observation?.state === 'unknown',
    out.body);
  check('write-only fault sends at most one email per invocation',
    out.body.alerted === true &&
      sentEmails.length === 1 &&
      JSON.stringify(sentEmails[0]).includes('Health evidence is stale'),
    sentEmails);
  check('write-only fault attempts distinct coverage-gap bookkeeping',
    insertsFrom(stats, 'health-check-observation-gap').length === 1,
    stats);
}

// Case 51: a delayed prior observation is a SEV-1 coverage problem before the
// current invocation attempts its own append.
{
  const { out, sentEmails, stats } = await run({
    latestObservationMinutesAgo: 16,
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-stale');
  check('stale observation history is SEV-1',
    observation?.state === 'unhealthy' &&
      observation?.severity === 'SEV-1',
    out.body);
  check('stale observation history sends one fixed-policy email',
    sentEmails.length === 1 &&
      JSON.stringify(sentEmails[0]).includes('Health evidence is stale'),
    sentEmails);
  check('freshness probe is source scoped',
    stats.observationFreshnessQueries.length === 1 &&
      stats.observationFreshnessQueries[0].includes(
        'source=in.(health-check-observation,health-check-observation-gap)',
      ) &&
      stats.observationFreshnessQueries[0].includes('level=eq.info'),
    stats.observationFreshnessQueries);
  check('freshness probe counts coverage gaps as evidence',
    stats.observationFreshnessQueries[0]
      .includes('health-check-observation-gap'),
    stats.observationFreshnessQueries);
}

// Case 52: two missed five-minute writes are tolerated inside the 15-minute
// freshness window.
{
  const { out, sentEmails } = await run({
    latestObservationMinutesAgo: 14,
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-stale');
  check('recent observation history remains healthy',
    observation?.state === 'healthy',
    out.body);
  check('recent observation history sends no email',
    sentEmails.length === 0,
    sentEmails);
}

// Case 53: a freshness-query failure is unknown, not stale or healthy.
{
  const { out, sentEmails } = await run({
    observationFreshnessQueryFails: true,
  });
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-stale');
  check('failed freshness query records SEV-2 unknown',
    observation?.state === 'unknown' &&
      observation?.severity === 'SEV-2',
    out.body);
  check('failed freshness query is dashboard-only',
    out.body.warnings.some((warning) =>
      warning.includes('Observation freshness is unknown')) &&
      sentEmails.length === 0,
    out.body);
}

// Case 54: no prior evidence is bootstrap-unknown; this successful invocation
// creates the baseline without a false stale alert.
{
  const { out, sentEmails, stats } = await run({ noObservationRows: true });
  const observation = out.body.observations?.find((item) =>
    item.key === 'monitoring:observation-stale');
  check('missing observation history is bootstrap unknown',
    observation?.state === 'unknown' &&
      observation?.severity === 'SEV-2',
    out.body);
  check('bootstrap unknown writes a baseline without email',
    insertsFrom(stats, 'health-check-observation').length === 1 &&
      sentEmails.length === 0,
    stats);
  const evidence = insertsFrom(stats, 'health-check-observation')[0];
  check('bootstrap evidence records freshness as unknown',
    evidence?.detail?.observations?.some((item) =>
      item.key === 'monitoring:observation-stale' &&
        item.state === 'unknown' &&
        item.severity === 'SEV-2'),
    evidence);
}

// Case 55: an unexpected gather failure closes the paired check-in as error.
{
  const { out, stats } = await run({ gatherFails: true });
  const [started, completed] = stats.sentryCheckIns;
  check('gather failure returns a controlled server error',
    out.status === 500 && out.body?.error === 'Health check could not complete',
    out);
  check('gather failure sends a paired error check-in',
    stats.sentryCheckIns.length === 2 &&
      started?.status === 'in_progress' &&
      completed?.status === 'error' &&
      started?.check_in_id === completed?.check_in_id,
    stats.sentryCheckIns);
}

// Case 56: the in-progress request starts before gather but is never awaited on
// the gather path. Its failure cannot turn a successful invocation into error.
{
  const { out, stats, elapsed } = await run({
    sentryInProgressDelayMs: 300,
    failSentryInProgress: true,
  });
  check('slow in-progress check-in does not delay gather',
    stats.events.indexOf('gather:join-started') <
      stats.events.indexOf('sentry:in_progress:finished'),
    stats.events);
  check('failed in-progress check-in does not fail the run',
    out.status === 200 &&
      out.body.ok === true &&
      stats.sentryCheckIns.at(-1)?.status === 'ok' &&
      elapsed < 1600,
    { out, elapsed, checkIns: stats.sentryCheckIns });
}

// Case 57: final check-in delivery is best-effort. The missing OK will be
// detected by Sentry's independent schedule, not reported as business failure.
{
  const { out, stats } = await run({ failSentryFinish: true });
  check('failed final check-in does not invert business health',
    out.status === 200 &&
      out.body.ok === true &&
      stats.sentryCheckIns.at(-1)?.status === 'ok',
    { out, checkIns: stats.sentryCheckIns });
}

// Case 58: missing, off-domain, or legacy ingestion configuration is visible
// through direct email and can never turn the check into an SSRF primitive.
for (const [label, value] of [
  ['missing', null],
  [
    'off-domain',
    'https://example.com/api/456/cron/dpc-web-health/' +
      'abc123abc123abc123abc123abc123ab/',
  ],
  [
    'hyphenated-lookalike',
    'https://evil-ingest.sentry.io/api/456/cron/dpc-web-health/' +
      'abc123abc123abc123abc123abc123ab/',
  ],
  [
    'suffix-extended-host',
    'https://o123.ingest.sentry.io.attacker.com/api/456/cron/' +
      'dpc-web-health/abc123abc123abc123abc123abc123ab/',
  ],
  [
    'legacy',
    'https://sentry.io/api/0/organizations/dpc/monitors/' +
      'dpc-web-production-health/checkins/',
  ],
]) {
  const { out, sentEmails, stats } = await run({}, () => {
    if (value) process.env.SENTRY_CRON_CHECKIN_URL = value;
    else delete process.env.SENTRY_CRON_CHECKIN_URL;
  });
  check(`${label} Sentry Cron URL is a visible monitoring problem`,
    out.body.problems.some((problem) =>
      problem.includes('SENTRY_CRON_CHECKIN_URL')) &&
      sentEmails.length === 1,
    out.body);
  check(`${label} Sentry Cron URL sends no check-in`,
    stats.sentryCheckIns.length === 0,
    stats.sentryCheckIns);
}

// Case 59: the evidence append has its own budget, wider than the 2s throttle
// bound it used to borrow. A tail-latency write that still commits must not be
// reported as a coverage gap or emailed as a SEV-1.
{
  const { out, sentEmails, stats } = await run({
    observationInsertDelayMs: 2200,
  });
  check('slow evidence append still records one observation row',
    insertsFrom(stats, 'health-check-observation').length === 1 &&
      insertsFrom(stats, 'health-check-observation-gap').length === 0,
    stats.webhookInserts);
  check('slow evidence append stays healthy',
    out.body.observations?.find((item) =>
      item.key === 'monitoring:observation-append')?.state === 'healthy',
    out.body);
  check('slow evidence append sends no alert',
    sentEmails.length === 0,
    sentEmails);
  check('slow evidence append is timed above the old 2s bound',
    out.body.timings?.observation_write_ms >= 2000,
    out.body.timings);
}

// Case 60: the review scenario for the wider write budgets — every dependency
// stalls at once. Stripe hangs through the SDK's own retry loop, the throttle
// read and both evidence writes time out, Resend never answers, and the
// terminal Sentry check-in is slow. The invocation must still reach that
// check-in well inside the 30s maxDuration, with one email attempt, not two.
{
  const { out, stats, elapsed } = await run({
    hangStripe: true,
    throttleReadDelayMs: 30000,
    observationInsertDelayMs: 30000,
    gapInsertDelayMs: 30000,
    hangEmail: true,
    sentryFinishDelayMs: 30000,
  });
  check('combined failure finishes inside the function deadline',
    out.status === 200 && elapsed < 25000,
    { elapsed, timings: out.body.timings });
  check('combined failure bounds gather despite Stripe SDK retries',
    out.body.timings?.gather_ms < 6000,
    out.body.timings);
  check('combined failure reports every Stripe probe as timed out',
    out.body.problems.filter((text) => /Stripe key can read/.test(text))
      .length === 3 &&
      out.body.problems.some((text) => /timed out/.test(text)),
    out.body.problems);
  check('combined failure attempts exactly one email',
    stats.emailAttempts === 1 &&
      /timed out/.test(out.body.alert_error || ''),
    { emailAttempts: stats.emailAttempts, alert_error: out.body.alert_error });
  check('combined failure records the append failure',
    out.body.observations?.find((item) =>
      item.key === 'monitoring:observation-append')?.state === 'unknown' &&
      insertsFrom(stats, 'health-check-observation-gap').length === 1,
    out.body.observations);
  check('combined failure still starts the terminal Sentry check-in',
    stats.sentryCheckIns.some((body) => body.status === 'ok'),
    stats.sentryCheckIns);
}

// One-off slow checkout answer: the invalid-request probe misses its first 3s
// window but answers on the immediate retry. That is not an outage, so the run
// stays healthy and sends nothing, while the evidence keeps both tries.
{
  const { out, sentEmails, stats, elapsed } = await run({ slowCheckoutCalls: 1 });
  const probes = insertsFrom(stats, 'health-check-observation')[0]?.detail?.probe_diagnostics || [];
  check('one slow checkout answer is retried and stays healthy', out.body.ok === true, out.body);
  check('one slow checkout answer sends no alert', sentEmails.length === 0, sentEmails);
  check('one slow checkout answer leaves the canary reachable',
    out.body.observations.some((o) => o.key === 'checkout-canary:unreachable' && o.state === 'healthy'), out.body.observations);
  check('retry evidence keeps the timed-out first try and the answered second try',
    probes.some((p) => p.attempt === 1 && p.failure_kind === 'timeout') &&
      probes.some((p) => p.attempt === 2 && p.http_status !== undefined && p.failure_kind === undefined),
    probes);
  check('only the timed-out probe is retried', stats.checkoutCalls === 3, stats.checkoutCalls);
  check('one retry stays inside the gather budget', elapsed < 6500, `took ${elapsed}ms`);
}

// Both tries time out: the canary still reports unreachable and alerts.
{
  const { out, sentEmails } = await run({ slowCheckoutCalls: 4 });
  check('checkout that misses both tries is still unreachable',
    out.body.observations.some((o) => o.key === 'checkout-canary:unreachable' && o.state === 'unknown'), out.body.observations);
  check('checkout that misses both tries still alerts', out.body.alerted === true && sentEmails.length === 1, out.body);
}

// A wrong HTTP answer is judged as-is and never retried.
{
  const { out, stats } = await run({ invalidStatus: 500 });
  check('wrong HTTP answer is not retried', stats.checkoutCalls === 2, stats.checkoutCalls);
  check('wrong HTTP answer still flags availability',
    out.body.observations.some((o) => o.key === 'checkout-canary:availability' && o.state === 'unhealthy'), out.body.observations);
}

process.exit(failures ? 1 : 0);

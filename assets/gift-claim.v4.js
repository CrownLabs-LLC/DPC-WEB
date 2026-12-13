/* Gift membership claim (DPC Decision #62, slice 4 contract, DPC #670).
   The private link is /gift-claim#<token>; the token stays in the fragment so
   it never reaches server logs. The flow is: preview the gift, verify the
   recipient's email with a six-digit code, collect the name on their photo ID,
   21+ and acceptance of the current Terms/Privacy tuple, then claim. The
   original claimant can return later (lost session, other browser): the
   preview then says the gift was accepted, and after verifying the same email
   the page sends `resume`, which continues provisioning.

   Fails closed: while the backend gift gate is off, or for any unknown host,
   or when the backend's Terms/Privacy versions are not the documents this site
   publishes, the page shows "not available" and never offers the claim form.
   The verified session lives in memory only and is cleared on pagehide. */
(function () {
  'use strict';

  var PRODUCTION_HOSTS = ['www.downtownpourcollective.com', 'downtownpourcollective.com'];
  var PREVIEW_HOST = /^(?:dpc|dpc-web)-[a-z0-9-]+-brandis-projects-65a11cb6\.vercel\.app$/;
  /* Browser-safe legacy anon JWTs: the gift functions run with verify_jwt = true. */
  var BACKENDS = {
    production: {
      url: 'https://ebiuspbgzggrdiaswpcc.supabase.co',
      anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImViaXVzcGJnemdncmRpYXN3cGNjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU3ODE0MzQsImV4cCI6MjA5MTM1NzQzNH0.ixz2G0HNSp1OWoE20BXJTpOiBsuIDYjoROt_2bvYr4Y',
    },
    staging: {
      url: 'https://hohbsqkmrlhkstojfdgx.supabase.co',
      anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhvaGJzcWttcmxoa3N0b2pmZGd4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYxMzk0MDgsImV4cCI6MjA5MTcxNTQwOH0.yMt2lBjEgsAyMihP-Sio2-LuOyrn9-1_jIybtoradaU',
    },
  };
  /* The Terms and Privacy versions /terms and /privacy publish. Keep in step
     with api/legal-versions.js (scripts/test-gift-claim.mjs checks this). */
  var PUBLISHED_TOS_VERSION = '3.1';
  var PUBLISHED_PRIVACY_VERSION = '4.10';
  var TOKEN = /^[A-Za-z0-9_-]{43}$/;
  var VERSION = /^[A-Za-z0-9._-]{1,64}$/;
  var CIRCLE_NAMES = { tap: 'Tap Circle', cellar: 'Cellar Circle', reserve: 'Reserve Circle' };

  function backendForHost(hostname) {
    if (PRODUCTION_HOSTS.indexOf(hostname) !== -1) return BACKENDS.production;
    if (hostname === 'localhost' || hostname === '127.0.0.1' || PREVIEW_HOST.test(hostname)) return BACKENDS.staging;
    return null;
  }

  function readToken(hash) {
    var token = String(hash || '').replace(/^#/, '');
    return TOKEN.test(token) ? token : '';
  }

  function giftLabel(circle, termMonths) {
    return (termMonths === 1 ? '1-month' : '3-month') + ' ' + CIRCLE_NAMES[circle] + ' membership';
  }

  /* Only a well-formed preview opens the flow; anything else fails closed. */
  function readPreview(body) {
    var data = body && body.success === true ? body.data : null;
    if (!data || !CIRCLE_NAMES.hasOwnProperty(data.circle) || (data.term_months !== 1 && data.term_months !== 3)) return null;
    if (data.state === 'claimed') return { state: 'claimed', circle: data.circle, termMonths: data.term_months };
    if (data.state !== 'paid_unclaimed') return null;
    var legal = data.legal_versions;
    if (!legal || !['tos', 'privacy', 'member_terms', 'auto_renewal'].every(function (key) {
      return typeof legal[key] === 'string' && VERSION.test(legal[key]);
    })) return null;
    if (typeof data.giver_name !== 'string') return null;
    if (data.personal_message !== null && typeof data.personal_message !== 'string') return null;
    return {
      state: 'paid_unclaimed',
      circle: data.circle,
      termMonths: data.term_months,
      giverName: data.giver_name.trim(),
      personalMessage: data.personal_message ? data.personal_message.trim() : '',
      legalVersions: { tos: legal.tos, privacy: legal.privacy, member_terms: legal.member_terms, auto_renewal: legal.auto_renewal },
    };
  }

  /* The recorded consent must name the documents this site actually shows. */
  function legalMatchesPublished(versions) {
    return !!versions && versions.tos === PUBLISHED_TOS_VERSION && versions.privacy === PUBLISHED_PRIVACY_VERSION;
  }

  function buildClaimBody(token, fields, legalVersions) {
    return {
      action: 'claim',
      token: token,
      first_name: fields.firstName.trim(),
      last_name: fields.lastName.trim(),
      over_21: fields.over21 === true,
      legal_versions: {
        tos: legalVersions.tos,
        privacy: legalVersions.privacy,
        member_terms: legalVersions.member_terms,
        auto_renewal: legalVersions.auto_renewal,
      },
    };
  }

  function readClaimResult(body) {
    var data = body && body.success === true ? body.data : null;
    if (!data || ['ready', 'finishing', 'support'].indexOf(data.status) === -1) return null;
    var endsAt = typeof data.term_ends_at === 'string' && Number.isFinite(Date.parse(data.term_ends_at)) ? data.term_ends_at : null;
    return { status: data.status, circle: data.circle, termMonths: data.term_months, termEndsAt: endsAt,
      message: typeof data.message === 'string' ? data.message : '' };
  }

  function pacificDate(iso) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'long', day: 'numeric', year: 'numeric' })
      .format(new Date(iso));
  }

  var api = { backendForHost: backendForHost, readToken: readToken, readPreview: readPreview,
    legalMatchesPublished: legalMatchesPublished, buildClaimBody: buildClaimBody, readClaimResult: readClaimResult,
    giftLabel: giftLabel, pacificDate: pacificDate,
    PUBLISHED_TOS_VERSION: PUBLISHED_TOS_VERSION, PUBLISHED_PRIVACY_VERSION: PUBLISHED_PRIVACY_VERSION };
  if (typeof window !== 'undefined') window.DPC_GIFT_CLAIM = api;
  if (typeof document === 'undefined' || !document.getElementById('claim-form')) return;

  var $ = function (id) { return document.getElementById(id); };
  var backend = backendForHost(window.location.hostname);
  var token = readToken(window.location.hash);
  var preview = null;
  var mode = '';            // 'claim' (unclaimed gift) or 'resume' (already accepted)
  var email = '';
  var session = null;       // access token from verify-gift-code; memory only
  var claimBody = null;     // fixed after the first claim attempt so a retry replays it
  var busy = false;
  var generation = 0;
  var SECTIONS = ['gift-preview', 'identity-form', 'code-form', 'claim-form', 'claim-done'];

  function status(text, isError) {
    $('status').textContent = text;
    $('status').dataset.error = String(!!isError);
  }

  function show(ids) {
    SECTIONS.forEach(function (id) { $(id).hidden = ids.indexOf(id) === -1; });
    /* The short "what DPC is" note sits with the preview of an unclaimed gift only. */
    $('gift-about').hidden = !(mode === 'claim' && ids.indexOf('gift-preview') !== -1);
    $('retry-resume').hidden = true;
  }

  function showUnavailable() {
    show([]);
    status('');
    $('gift-unavailable').hidden = false;
  }

  function stop(text) {
    show([]);
    status(text, true);
  }

  function setBusy(value) {
    busy = value;
    document.querySelectorAll('main button').forEach(function (b) { b.disabled = value; });
  }

  function call(name, body, accessToken) {
    var current = generation;
    var init = {
      method: 'POST', cache: 'no-store', credentials: 'omit',
      headers: { 'content-type': 'application/json', apikey: backend.anonKey,
        authorization: 'Bearer ' + (accessToken || backend.anonKey) },
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(20000);
    return fetch(backend.url + '/functions/v1/' + name, init).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (current !== generation) { var stale = new Error('stale'); stale.stale = true; throw stale; }
        return { status: res.status, body: data };
      });
    });
  }

  function run(task) {
    if (busy) return;
    setBusy(true);
    var current = generation;
    Promise.resolve().then(task).catch(function (error) {
      if (error && error.stale) return;
      status("Something didn't go through. Check your connection and try again.", true);
    }).then(function () { if (current === generation) setBusy(false); });
  }

  function notEnabled(result) {
    var code = result.body && result.body.error;
    return result.status === 503 && (code === 'not_enabled' || (code && code.code === 'GIFT_CLAIM_NOT_ENABLED'));
  }

  function resetIdentity() {
    generation++;
    setBusy(false);
    session = null;
    email = '';
    $('code').value = '';
    $('code-destination').textContent = '';
  }

  function renderPreview() {
    $('page-title').textContent = mode === 'resume' ? 'Finish setting up your gift' : 'You have a gift membership';
    var label = giftLabel(preview.circle, preview.termMonths);
    if (mode === 'resume') {
      $('gift-summary').textContent = 'This ' + label + ' has already been accepted. If you accepted it, confirm the same email to pick up where you left off.';
      $('gift-message').hidden = true;
    } else {
      $('gift-summary').textContent = (preview.giverName || 'Someone') + ' gave you a ' + label + ' to Downtown Pour Collective.';
      $('gift-message').textContent = preview.personalMessage;
      $('gift-message').hidden = !preview.personalMessage;
    }
    show(['gift-preview', 'identity-form']);
    status(mode === 'resume' ? '' : 'Confirm your email to accept your gift.');
  }

  function loadPreview() {
    return call('gift-claim', { action: 'preview', token: token }).then(function (result) {
      if (notEnabled(result)) { showUnavailable(); return false; }
      var code = result.body && result.body.error ? result.body.error.code : '';
      if (code === 'GIFT_UNAVAILABLE') {
        stop('This gift link is no longer available. Please check with the person who gave it to you.');
        return false;
      }
      if (code === 'GIFT_CLAIM_UNAVAILABLE') { stop('This gift could not be loaded. Please try again in a few minutes.'); return false; }
      if (code === 'INVALID_REQUEST') { stop('This gift link doesn\'t work. Please check with the person who gave it to you.'); return false; }
      var next = readPreview(result.body);
      /* Anything else (no gift function deployed, gateway errors): fail closed. */
      if (!next) { showUnavailable(); return false; }
      if (next.state === 'paid_unclaimed' && !legalMatchesPublished(next.legalVersions)) {
        stop('This gift isn\'t ready to accept yet. Please try again a little later.');
        return false;
      }
      preview = next;
      mode = next.state === 'claimed' ? 'resume' : 'claim';
      return true;
    });
  }

  function sendCode() {
    status('Emailing your code…');
    return call('request-gift-code', { email: email, token: token }).then(function (result) {
      if (notEnabled(result)) { showUnavailable(); return; }
      if (result.status === 400) { show(['gift-preview', 'identity-form']); status('Enter a valid email address.', true); $('email').focus(); return; }
      if (result.status !== 202) { status('We couldn\'t send a code right now. Please try again in a few minutes.', true); return; }
      show(['gift-preview', 'code-form']);
      $('code-destination').textContent = 'Email: ' + email;
      status('Check your inbox for a six-digit code. If it isn\'t there in a couple of minutes, check spam or send a new one.');
      $('code').focus();
    });
  }

  function showDone(result) {
    var heading = result.status === 'ready' ? 'Your gift membership is ready' : 'Your gift is accepted';
    $('page-title').textContent = heading;
    /* Who it's from, in place of a line that repeats the heading. Only when
       this visit loaded the gift preview; a resumed claim keeps the message. */
    var giver = result.status === 'ready' && preview && preview.giverName ? preview.giverName : '';
    $('done-gift').hidden = !giver;
    $('done-giver').textContent = giver ? 'A gift from ' + giver : '';
    $('done-gift-message').textContent = giver ? preview.personalMessage : '';
    $('done-gift-message').hidden = !(giver && preview.personalMessage);
    $('done-message').hidden = !!giver;
    $('done-message').textContent = result.message || (result.status === 'ready'
      ? 'Sign in to the DPC app with this email to see your Pours.'
      : 'We\'re finishing setup. Check back in a few minutes.');
    $('done-term').hidden = !(result.termEndsAt && result.status === 'ready');
    if (result.termEndsAt) $('done-term').textContent = 'Your ' + giftLabel(result.circle, result.termMonths) + ' runs through ' + pacificDate(result.termEndsAt) + '.';
    $('done-email').textContent = email;
    /* What's included, the app and how Pours work: not while support has to step in. */
    $('done-welcome').hidden = result.status === 'support';
    /* Name the recipient's own Circle; an unknown value shows none. */
    var circleKnown = CIRCLE_NAMES.hasOwnProperty(result.circle);
    document.querySelectorAll('#done-circle [data-circle]').forEach(function (item) {
      item.hidden = item.getAttribute('data-circle') !== result.circle;
    });
    $('done-circle').hidden = !circleKnown;
    $('check-again').hidden = result.status !== 'finishing';
    show(['claim-done']);
    status('');
    $('page-title').focus();
  }

  function handleClaimResponse(result) {
    var outcome = readClaimResult(result.body);
    if (outcome) { claimBody = null; showDone(outcome); return; }
    if (notEnabled(result)) { showUnavailable(); return; }
    var error = result.body && result.body.error ? result.body.error : {};
    var message = typeof error.message === 'string' ? error.message : '';
    if (error.code === 'VERIFY_EMAIL') {
      session = null;
      claimBody = null;
      lockClaimFields(false);
      show(['gift-preview', 'identity-form']);
      status('Please confirm your email again, then accept your gift.', true);
      $('email').focus();
      return;
    }
    if (error.code === 'LEGAL_NOT_CURRENT') {
      claimBody = null;
      lockClaimFields(false);
      $('legal').checked = false;
      return loadPreview().then(function (ok) {
        if (!ok) return;
        show(['gift-preview', 'claim-form']);
        status('Our Terms or Privacy Policy changed. Please review them and accept again.', true);
      });
    }
    if (error.code === 'NAME_REQUIRED' || error.code === 'AGE_CONFIRMATION_REQUIRED' || error.code === 'INVALID_REQUEST') {
      claimBody = null;
      lockClaimFields(false);
      status(message || 'Check your details and try again.', true);
      return;
    }
    if (['GIFT_UNAVAILABLE', 'GIFT_ALREADY_CLAIMED', 'CIRCLE_ALREADY_HELD', 'ACCOUNT_SUPPORT_REQUIRED'].indexOf(error.code) !== -1) {
      claimBody = null;
      stop(message || 'This gift can\'t be accepted. Please contact support.');
      return;
    }
    ambiguous();
  }

  /* 5xx, unknown or a lost response: the claim may have committed. Keep the
     same request so a retry replays it; a replay by the claimant is idempotent. */
  function ambiguous(error) {
    if (error && error.stale) throw error;
    status('We couldn\'t confirm your gift yet. Keep this page open and try again. It\'s safe to retry.', true);
    /* Resuming happens right after the code is verified, with no form of its
       own: offer a retry that reuses the still-valid session. */
    if (mode === 'resume' && session && $('claim-done').hidden) {
      show(['gift-preview']);
      $('retry-resume').hidden = false;
      $('retry-resume').focus();
    }
  }

  function lockClaimFields(locked) {
    $('claim-form').querySelectorAll('input').forEach(function (input) { input.disabled = locked; });
  }

  function resume() {
    status('Picking up where you left off…');
    return call('gift-claim', { action: 'resume', token: token }, session).then(handleClaimResponse, ambiguous);
  }

  $('identity-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var next = $('email').value.trim().toLowerCase();
    if (!next || !$('email').checkValidity()) { status('Enter a valid email address.', true); $('email').focus(); return; }
    run(function () { email = next; return sendCode(); });
  });

  $('code-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var code = $('code').value.trim();
    if (!/^\d{6}$/.test(code)) { status('Enter the six-digit code from your email.', true); $('code').focus(); return; }
    run(function () {
      status('Checking your code…');
      return call('verify-gift-code', { email: email, code: code }).then(function (result) {
        if (notEnabled(result)) { showUnavailable(); return; }
        var body = result.body || {};
        if (result.status !== 200 || typeof body.accessToken !== 'string' || !body.accessToken || body.email !== email) {
          status(result.status === 401
            ? 'That code didn\'t work. Check it and try again, or send a new one.'
            : 'We couldn\'t check your code right now. Please try again in a few minutes.', true);
          $('code').focus();
          return;
        }
        session = body.accessToken;
        $('code').value = '';
        if (mode === 'resume') return resume();
        $('verified-email').textContent = email;
        show(['gift-preview', 'claim-form']);
        status('You\'re confirmed. Add your name to accept your gift.');
        $('first-name').focus();
      });
    });
  });

  $('resend').addEventListener('click', function () { run(sendCode); });

  $('change-email').addEventListener('click', function () {
    resetIdentity();
    claimBody = null;
    lockClaimFields(false);
    $('email').value = '';
    show(['gift-preview', 'identity-form']);
    status('Confirm your email to accept your gift.');
    $('email').focus();
  });

  $('claim-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!session) { show(['gift-preview', 'identity-form']); status('Please confirm your email first.', true); return; }
    if (!claimBody) {
      var firstName = $('first-name').value.trim();
      var lastName = $('last-name').value.trim();
      if (!firstName || !lastName) { status('Enter your first and last name as they appear on your photo ID.', true); return; }
      if (!$('over-21').checked) { status('Please confirm you are 21 or older.', true); return; }
      if (!$('legal').checked) { status('Please agree to the Terms of Service and Privacy Policy to accept your gift.', true); return; }
      claimBody = buildClaimBody(token, { firstName: firstName, lastName: lastName, over21: true }, preview.legalVersions);
    }
    run(function () {
      lockClaimFields(true);
      status('Accepting your gift…');
      return call('gift-claim', claimBody, session).then(handleClaimResponse, ambiguous);
    });
  });

  $('check-again').addEventListener('click', function () {
    if (!session) { mode = 'resume'; show(['gift-preview', 'identity-form']); status('Confirm your email to check on your gift.'); return; }
    run(resume);
  });

  $('retry-resume').addEventListener('click', function () { run(resume); });

  /* Back-forward cache restores the page after pagehide cleared the session,
     and a changed fragment names a different gift: start over from the link. */
  window.addEventListener('pageshow', function (event) { if (event.persisted) window.location.reload(); });
  window.addEventListener('hashchange', function () { window.location.reload(); });

  window.addEventListener('pagehide', function () {
    resetIdentity();
    claimBody = null;
  });

  if (!backend) { showUnavailable(); return; }
  if (!token) { stop('This gift link doesn\'t work. Please check with the person who gave it to you.'); return; }
  run(function () {
    /* A network failure (including a CORS preflight refused because no gift
       function is deployed) never opens the flow. */
    return loadPreview().then(function (ok) { if (ok) renderPreview(); }, function (error) {
      if (error && error.stale) return;
      stop('This gift could not be loaded. Check your connection, then reload this page.');
    });
  });
})();

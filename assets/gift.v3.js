/* Gift membership purchase (DPC Decision #62, slice 2).
   The backend source gate is off in every environment; while it is off, or
   while no counsel-authored buyer terms version is configured, this page
   fails closed and never shows the purchase form. Pricing is chosen by the
   server; this page never sends an amount or price id. */
(function () {
  'use strict';

  var PRODUCTION_HOSTS = ['www.downtownpourcollective.com', 'downtownpourcollective.com'];
  var PREVIEW_HOST = /^(?:dpc|dpc-web)-[a-z0-9-]+-brandis-projects-65a11cb6\.vercel\.app$/;

  function endpointForHost(hostname) {
    if (PRODUCTION_HOSTS.indexOf(hostname) !== -1) {
      return 'https://ebiuspbgzggrdiaswpcc.supabase.co/functions/v1/gift-checkout';
    }
    if (hostname === 'localhost' || hostname === '127.0.0.1' || PREVIEW_HOST.test(hostname)) {
      return 'https://hohbsqkmrlhkstojfdgx.supabase.co/functions/v1/gift-checkout';
    }
    return '';
  }

  function turnstileSiteKeyForHost(hostname) {
    return PRODUCTION_HOSTS.indexOf(hostname) !== -1 ? '0x4AAAAAAECO2A5oKsePqsOg' : '1x00000000000000000000AA';
  }

  /* Only a configured, well-formed terms version and https URL opens the form. */
  function readBuyerTerms(body) {
    var terms = body && body.success === true && body.data ? body.data.buyer_terms : null;
    if (!terms || typeof terms.version !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(terms.version)) return null;
    if (typeof terms.url !== 'string' || !/^https:\/\/[^\s]+$/.test(terms.url)) return null;
    return { version: terms.version, url: terms.url };
  }

  function buildRequestBody(fields) {
    return {
      circle: fields.circle,
      termMonths: Number(fields.term),
      buyerName: fields.buyerName.trim(),
      buyerEmail: fields.buyerEmail.trim(),
      personalMessage: fields.personalMessage.trim() || null,
      buyerTermsVersion: fields.buyerTermsVersion,
      acceptedAt: fields.acceptedAt,
      // Counsel asked that the buyer confirm 21+ before purchase; only a ticked box sends true.
      buyerOver21: fields.buyerOver21 === true,
      challengeToken: fields.challengeToken,
    };
  }

  function isStripeCheckoutUrl(value) {
    return typeof value === 'string' && /^https:\/\/checkout\.stripe\.com\/[^\s]+$/.test(value);
  }

  var api = { endpointForHost: endpointForHost, turnstileSiteKeyForHost: turnstileSiteKeyForHost,
    readBuyerTerms: readBuyerTerms, buildRequestBody: buildRequestBody, isStripeCheckoutUrl: isStripeCheckoutUrl };
  if (typeof window !== 'undefined') window.DPC_GIFT = api;
  if (typeof document === 'undefined' || !document.getElementById('gift-form')) return;

  var statusEl = document.getElementById('status');
  var unavailable = document.getElementById('gift-unavailable');
  var form = document.getElementById('gift-form');
  var submit = document.getElementById('gift-submit');
  var termsBox = document.getElementById('buyer-terms');
  var ageBox = document.getElementById('buyer-over-21');
  var termsLink = document.getElementById('buyer-terms-link');
  var message = document.getElementById('personal-message');
  var messageCount = document.getElementById('message-count');
  var formError = document.getElementById('form-error');
  var endpoint = endpointForHost(window.location.hostname);
  var buyerTerms = null;
  var challengeToken = '';
  var widgetId = null;
  var submitting = false;

  function showUnavailable() {
    buyerTerms = null;
    statusEl.textContent = '';
    form.hidden = true;
    unavailable.hidden = false;
  }

  function selected(name) {
    var input = form.querySelector('input[name="' + name + '"]:checked');
    return input ? input.value : '';
  }

  function refreshSubmit() {
    submit.disabled = submitting || !buyerTerms || !ageBox.checked || !termsBox.checked || !challengeToken
      || !selected('circle') || !selected('term') || !form.checkValidity();
  }

  function showError(text) {
    formError.textContent = text;
    formError.hidden = false;
  }

  function resetChallenge() {
    challengeToken = '';
    if (widgetId !== null && window.turnstile) { try { window.turnstile.reset(widgetId); } catch (e) {} }
    refreshSubmit();
  }

  function renderChallenge(attempt) {
    if (!window.turnstile || typeof window.turnstile.render !== 'function') {
      if (attempt < 40) { setTimeout(function () { renderChallenge(attempt + 1); }, 250); return; }
      showError('The security check could not load. Disable content blocking, then reload this page.');
      return;
    }
    widgetId = window.turnstile.render('#turnstile-slot', {
      sitekey: turnstileSiteKeyForHost(window.location.hostname),
      action: 'gift_checkout',
      callback: function (token) { challengeToken = token; refreshSubmit(); },
      'expired-callback': function () { challengeToken = ''; refreshSubmit(); },
      'error-callback': function () { challengeToken = ''; refreshSubmit(); },
    });
  }

  function loadTerms() {
    if (!endpoint) { showUnavailable(); return Promise.resolve(); }
    return fetch(endpoint, { method: 'GET', headers: { accept: 'application/json' } })
      .then(function (res) { return res.json().catch(function () { return null; }); })
      .then(function (body) {
        buyerTerms = readBuyerTerms(body);
        if (!buyerTerms) { showUnavailable(); return; }
        termsLink.href = buyerTerms.url;
        termsBox.checked = false;
        statusEl.textContent = '';
        unavailable.hidden = true;
        form.hidden = false;
        if (widgetId === null) renderChallenge(0);
        refreshSubmit();
      })
      .catch(showUnavailable);
  }

  function updateMessageCount() {
    messageCount.textContent = String(Array.from(message.value).length);
  }
  message.addEventListener('input', updateMessageCount);
  updateMessageCount();
  form.addEventListener('input', refreshSubmit);
  form.addEventListener('change', refreshSubmit);
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    refreshSubmit();
    if (submit.disabled) return;
    formError.hidden = true;
    submitting = true;
    refreshSubmit();
    var body = buildRequestBody({
      circle: selected('circle'), term: selected('term'),
      buyerName: document.getElementById('buyer-name').value,
      buyerEmail: document.getElementById('buyer-email').value,
      personalMessage: message.value,
      buyerTermsVersion: buyerTerms.version,
      acceptedAt: new Date().toISOString(),
      buyerOver21: ageBox.checked,
      challengeToken: challengeToken,
    });
    fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (res) { return res.json().catch(function () { return null; }); })
      .then(function (result) {
        var url = result && result.success === true && result.data ? result.data.checkout_url : null;
        if (isStripeCheckoutUrl(url)) { window.location.assign(url); return; }
        var code = result && result.error ? result.error.code : '';
        submitting = false;
        resetChallenge();
        if (code === 'GIFT_CHECKOUT_NOT_ENABLED' || code === 'GIFT_TERMS_NOT_CONFIGURED') { showUnavailable(); return; }
        if (code === 'GIFT_TERMS_NOT_CURRENT') {
          showError('The gift purchase terms were updated. Please review and accept them again.');
          loadTerms();
          return;
        }
        if (code === 'AGE_CONFIRMATION_REQUIRED') { showError('Please confirm you are 21 or older.'); return; }
        if (code === 'RATE_LIMITED') { showError('Too many attempts. Please try again in a little while.'); return; }
        showError((result && result.error && result.error.message) || 'Checkout could not be started. Please try again.');
      })
      .catch(function () {
        submitting = false;
        resetChallenge();
        showError('Checkout could not be started. Check your connection and try again.');
      });
  });

  loadTerms();
})();

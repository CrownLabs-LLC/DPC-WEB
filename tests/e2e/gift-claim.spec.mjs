import { test, expect } from '@playwright/test';

const host = 'https://hohbsqkmrlhkstojfdgx.supabase.co';
const token = 'Gq'.repeat(21) + '_';
const legal = { tos: '3.2', privacy: '4.11', member_terms: 'member-terms-v1', auto_renewal: 'auto-renewal-v1' };
const ready = { success: true, data: { status: 'ready', circle: 'cellar', term_months: 3, term_ends_at: '2027-03-04T20:00:00.000Z',
  message: 'Your gift membership is ready. Sign in to the DPC app with this email to see your Pours.' } };

async function setup(page, { preview, claimResponses = [ready], resumeResponses = [ready] } = {}) {
  const calls = [];
  await page.route(`${host}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204 });
    const url = request.url();
    const body = request.postDataJSON();
    calls.push({ url, body, auth: request.headers().authorization });
    if (url.endsWith('/functions/v1/gift-claim') && body.action === 'preview') {
      const p = preview ?? { status: 200, json: { success: true, data: { state: 'paid_unclaimed', circle: 'cellar', term_months: 3,
        giver_name: 'Pat', personal_message: 'Happy birthday!\nSee you downtown.', legal_versions: legal } } };
      return route.fulfill(p);
    }
    if (url.endsWith('/functions/v1/request-gift-code')) return route.fulfill({ status: 202, json: { status: 'accepted' } });
    if (url.endsWith('/functions/v1/verify-gift-code')) {
      return route.fulfill({ status: 200, json: { accessToken: 'synthetic.session.jwt', expiresAt: 9999999999, email: body.email } });
    }
    if (url.endsWith('/functions/v1/gift-claim') && (body.action === 'claim' || body.action === 'resume')) {
      const next = (body.action === 'claim' ? claimResponses : resumeResponses).shift();
      if (next === 'abort') return route.abort('failed');
      if (next && next.status) return route.fulfill(next);
      return route.fulfill({ status: 200, json: next ?? ready });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  return calls;
}

async function verify(page, email = 'sam@example.test') {
  await page.getByLabel('Your email').fill(email);
  await page.getByRole('button', { name: 'Email me a code', exact: true }).click();
  await page.getByLabel('Six-digit code').fill('123456');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

async function fillClaim(page) {
  await page.getByLabel('First name (as it appears on your photo ID)').fill('Sam');
  await page.getByLabel('Last name (as it appears on your photo ID)').fill('Lee');
  await page.locator('#over-21').check();
  await page.locator('#legal').check();
}

test('recipient previews, verifies, claims through a lost response, and is pointed to the app', async ({ page }, info) => {
  const calls = await setup(page, { claimResponses: ['abort', ready] });
  await page.goto(`/gift-claim#${token}`);
  await expect(page.locator('#gift-summary')).toHaveText('Pat gave you a 3-month Cellar Circle membership to Downtown Pour Collective.');
  await expect(page.locator('#gift-message')).toHaveText('Happy birthday!\nSee you downtown.');
  await expect(page.locator('#gift-about')).toContainText('local membership community in downtown Livermore');
  await page.screenshot({ path: info.outputPath('preview.png'), fullPage: true });
  await verify(page);
  await expect(page.locator('#verified-email')).toHaveText('sam@example.test');
  await fillClaim(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('claim.png'), fullPage: true });
  await page.getByRole('button', { name: 'Accept my gift' }).click();
  await expect(page.locator('#status')).toContainText('safe to retry');
  await expect(page.locator('#first-name')).toBeDisabled();
  await page.getByRole('button', { name: 'Accept my gift' }).click();
  await expect(page.locator('#page-title')).toHaveText('Your gift membership is ready');
  await expect(page.locator('#done-term')).toHaveText('Your 3-month Cellar Circle membership runs through March 4, 2027.');
  await expect(page.getByRole('link', { name: /App Store/ })).toHaveAttribute('href', 'https://apps.apple.com/us/app/downtown-pour-collective/id6785630399');
  await expect(page.getByRole('link', { name: /Google Play/ })).toHaveAttribute('href', 'https://play.google.com/store/apps/details?id=com.brandilu.dpc');
  await expect(page.locator('#done-welcome')).toContainText('5 Membership Pours each month');
  await expect(page.locator('#done-giver')).toHaveText('A gift from Pat');
  await expect(page.locator('#done-gift-message')).toHaveText('Happy birthday!\nSee you downtown.');
  await expect(page.locator('#done-message')).toBeHidden();
  await expect(page.locator('#done-welcome')).toContainText('On Friday and Saturday, redeem before 4:00 PM.');
  await expect(page.locator('#done-next')).toContainText('welcome email with an invite to our next weekly gathering');
  await expect(page.locator('#done-circle [data-circle="cellar"]')).toBeVisible();
  await expect(page.locator('#done-circle [data-circle="tap"]')).toBeHidden();
  expect(await page.evaluate(() => document.fonts.check('700 30px "Playfair Display"'))).toBe(true);
  await expect(page.locator('#gift-about')).toBeHidden();
  await expect(page.locator('#done-email')).toHaveText('sam@example.test');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('done.png'), fullPage: true });

  const claims = calls.filter((c) => c.body?.action === 'claim');
  expect(claims).toHaveLength(2);
  expect(claims[0].body).toEqual(claims[1].body);
  expect(claims[0].body).toEqual({ action: 'claim', token, first_name: 'Sam', last_name: 'Lee', over_21: true, legal_versions: legal });
  expect(claims[0].auth).toBe('Bearer synthetic.session.jwt');
  expect(calls.find((c) => c.url.endsWith('/request-gift-code')).body).toEqual({ email: 'sam@example.test', token });
  expect(calls.some((c) => c.url.includes(token))).toBe(false);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, '']);
});

test('original claimant resumes an accepted gift after verifying the same email', async ({ page }) => {
  const finishing = { success: true, data: { ...ready.data, status: 'finishing', message: 'Your gift is accepted. We’re finishing setup.' } };
  const calls = await setup(page, {
    preview: { status: 200, json: { success: true, data: { state: 'claimed', circle: 'tap', term_months: 1 } } },
    resumeResponses: [finishing, { success: true, data: { ...ready.data, circle: 'tap', term_months: 1 } }],
  });
  await page.goto(`/gift-claim#${token}`);
  await expect(page.locator('#gift-summary')).toContainText('already been accepted');
  await expect(page.locator('#gift-about')).toBeHidden();
  await verify(page);
  await expect(page.locator('#page-title')).toHaveText('Your gift is accepted');
  await expect(page.locator('#claim-form')).toBeHidden();
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.locator('#page-title')).toHaveText('Your gift membership is ready');
  await expect(page.getByRole('button', { name: 'Check again' })).toBeHidden();
  expect(calls.filter((c) => c.body?.action === 'resume').map((c) => c.body)).toEqual([{ action: 'resume', token }, { action: 'resume', token }]);
  expect(calls.some((c) => c.body?.action === 'claim')).toBe(false);
});

for (const [name, preview] of [
  ['gift gate is off', { status: 503, json: { success: false, error: { code: 'GIFT_CLAIM_NOT_ENABLED', message: 'Gift memberships are not available yet.' } } }],
  ['gift function is not deployed', { status: 404, json: { code: 'NOT_FOUND', message: 'Requested function was not found' } }],
]) {
  test(`fails closed when the ${name}`, async ({ page }) => {
    const calls = await setup(page, { preview });
    await page.goto(`/gift-claim#${token}`);
    await expect(page.locator('#gift-unavailable')).toBeVisible();
    await expect(page.locator('#identity-form')).toBeHidden();
    expect(calls).toHaveLength(1);
  });
}

test('a network failure on load never opens the flow', async ({ page }) => {
  await page.route(`${host}/**`, (route) => route.abort('failed'));
  await page.goto(`/gift-claim#${token}`);
  await expect(page.locator('#status')).toContainText('could not be loaded');
  await expect(page.locator('#identity-form')).toBeHidden();
});

test('refuses to record consent to Terms this site does not publish', async ({ page }) => {
  await setup(page, { preview: { status: 200, json: { success: true, data: { state: 'paid_unclaimed', circle: 'reserve', term_months: 1,
    giver_name: 'Pat', personal_message: null, legal_versions: { ...legal, tos: '9.9' } } } } });
  await page.goto(`/gift-claim#${token}`);
  await expect(page.locator('#status')).toContainText("isn't ready to accept yet");
  await expect(page.locator('#identity-form')).toBeHidden();
});

test('a malformed link never contacts the backend', async ({ page }) => {
  const calls = await setup(page);
  await page.goto('/gift-claim#not-a-token');
  await expect(page.locator('#status')).toContainText("doesn't work");
  expect(calls).toHaveLength(0);
});

test('shows the reviewed refusal when the recipient already holds the Circle', async ({ page }) => {
  const message = 'You already belong to this Circle, so this gift can’t be added. Please contact support and we’ll help sort it out with the person who gave it.';
  await setup(page, { claimResponses: [{ status: 409, json: { success: false, error: { code: 'CIRCLE_ALREADY_HELD', message } } }] });
  await page.goto(`/gift-claim#${token}`);
  await verify(page);
  await fillClaim(page);
  await page.getByRole('button', { name: 'Accept my gift' }).click();
  await expect(page.locator('#status')).toHaveText(message);
  await expect(page.locator('#claim-form')).toBeHidden();
});

test('resume offers a retry with the same session after a lost response', async ({ page }) => {
  const calls = await setup(page, {
    preview: { status: 200, json: { success: true, data: { state: 'claimed', circle: 'tap', term_months: 1 } } },
    resumeResponses: ['abort', { success: true, data: { ...ready.data, circle: 'tap', term_months: 1 } }],
  });
  await page.goto(`/gift-claim#${token}`);
  await verify(page);
  await expect(page.locator('#status')).toContainText('safe to retry');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('#page-title')).toHaveText('Your gift membership is ready');
  const resumes = calls.filter((c) => c.body?.action === 'resume');
  expect(resumes).toHaveLength(2);
  expect(resumes.every((c) => c.auth === 'Bearer synthetic.session.jwt')).toBe(true);
  expect(calls.filter((c) => c.url.endsWith('/verify-gift-code'))).toHaveLength(1);
});

test('returning with Back starts the flow over instead of a stale code form', async ({ page }) => {
  const calls = await setup(page);
  await page.route('**/app', (route) => route.fulfill({ contentType: 'text/html', body: '<p>app</p>' }));
  await page.goto(`/gift-claim#${token}`);
  await page.getByLabel('Your email').fill('sam@example.test');
  await page.getByRole('button', { name: 'Email me a code', exact: true }).click();
  await expect(page.getByLabel('Six-digit code')).toBeVisible();
  await page.goto('/app');
  await page.goBack();
  await expect(page.locator('#identity-form')).toBeVisible();
  await expect(page.locator('#code-form')).toBeHidden();
  expect(calls.filter((c) => c.body?.action === 'preview').length).toBeGreaterThanOrEqual(2);
});

test('a changed gift fragment reloads the matching preview', async ({ page }) => {
  const calls = await setup(page);
  await page.goto(`/gift-claim#${token}`);
  await expect(page.locator('#identity-form')).toBeVisible();
  const other = 'Zz'.repeat(21) + '-';
  await page.evaluate((next) => { location.hash = next; }, other);
  await expect.poll(() => calls.filter((c) => c.body?.action === 'preview').map((c) => c.body.token)).toContain(other);
});

test('a claim that needs support shows its message without the welcome or app links', async ({ page }) => {
  const message = 'Your gift is accepted, but we need to finish setup by hand. Please contact support.';
  await setup(page, { claimResponses: [{ success: true, data: { status: 'support', circle: 'cellar', term_months: 3, message } }] });
  await page.goto(`/gift-claim#${token}`);
  await verify(page);
  await fillClaim(page);
  await page.getByRole('button', { name: 'Accept my gift' }).click();
  await expect(page.locator('#done-message')).toHaveText(message);
  await expect(page.locator('#done-welcome')).toBeHidden();
  await expect(page.getByRole('link', { name: /App Store/ })).toBeHidden();
});

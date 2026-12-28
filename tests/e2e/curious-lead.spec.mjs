import { test, expect } from '@playwright/test';

async function isolate(context, baseURL, { enabled, posts = [], responses = [] }) {
  const origin = new URL(baseURL).origin;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/track') return route.fulfill({ status: 202, body: '{}' });
    if (url.pathname === '/api/curious-lead') {
      if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled }) });
      posts.push(route.request().postDataJSON());
      const next = responses.shift() || { status: 200, body: { success: true } };
      return route.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) });
    }
    return url.origin === origin ? route.continue() : route.abort();
  });
}

test('Curious about DPC? stays hidden until the form is switched on', async ({ context, page, baseURL }) => {
  await isolate(context, baseURL, { enabled: false });
  await page.goto('/');
  await expect(page.locator('#faq')).toBeAttached();
  await expect(page.locator('#curious')).toBeHidden();
});

test('Curious about DPC? checks answers, retries with the same entry and thanks the visitor', async ({ context, page, baseURL }) => {
  const posts = [];
  await isolate(context, baseURL, {
    enabled: true, posts,
    responses: [{ status: 502, body: { success: false, message: 'Something stuck on our end. Please try again, or email hello@downtownpourcollective.com.' } }],
  });
  await page.goto('/');
  const section = page.locator('#curious');
  await expect(section).toBeVisible();
  await expect(section.getByRole('heading', { name: 'Meet Nick for a drink downtown.' })).toBeVisible();
  // Keyboard only, so the cookie banner or mobile Join bar can never block a click.
  const send = section.getByRole('button', { name: 'Meet Nick' });
  await send.press('Enter');
  await expect(section.getByRole('alert')).toHaveText('Please add your first and last name.');
  await section.getByLabel('First name').fill('Jamie');
  await section.getByLabel('Last name').fill('Rivera');
  await section.getByLabel('Email').fill('jamie@example.com');
  await section.getByLabel('Cocktails').press('Space');
  await section.getByLabel('Wed').press('Space');
  await section.getByLabel('How you heard about us').fill('Instagram');
  await send.press('Enter');
  await expect(section.getByRole('alert')).toHaveText('Please confirm you are 21 or older.');
  expect(posts).toHaveLength(0);
  await section.getByLabel('I am 21 or older.').press('Space');
  await send.press('Enter');
  await expect(section.getByRole('alert')).toContainText('Something stuck on our end.');
  await send.press('Enter');
  await expect(section.getByText('Thanks, Jamie. Nick will be in touch by email soon to set a time.')).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1].requestId).toBe(posts[0].requestId);
  expect(posts[1]).toMatchObject({ firstName: 'Jamie', lastName: 'Rivera', email: 'jamie@example.com', phone: '', usuallyOrders: 'cocktails', bestDays: ['wed'], heardAbout: 'Instagram', ageConfirmed: true, website: '' });
});

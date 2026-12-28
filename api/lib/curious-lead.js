import { createHmac } from 'node:crypto';
import { pickupRateKey } from './glass-campaign.js';

// Must match public.curious_lead_form_version() in db/20261212_curious_leads.sql.
export const CURIOUS_FORM_VERSION = 'curious-2026-12-v1';

export const ORDER_CHOICES = Object.freeze({
  wine: 'Wine',
  beer: 'Beer',
  cocktails: 'Cocktails',
  depends: 'Depends on the night',
});

export const DAY_CHOICES = Object.freeze({
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
});

const EMAIL = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL = /[\x00-\x1f\x7f]/;
const FIELDS = ['requestId', 'firstName', 'lastName', 'email', 'phone', 'usuallyOrders', 'bestDays', 'heardAbout', 'ageConfirmed', 'website'];

// The form stays off (section hidden, API closed) until CURIOUS_LEAD_ENABLED
// is set. Nick's privacy notice has to be live for 14 days first.
export function curiousLeadConfiguration(env = process.env) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = env.RESEND_API_KEY;
  if (env.CURIOUS_LEAD_ENABLED !== 'true' || !url || !key || !resendKey) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    // A preview must never fall through to the production database.
    const expected = env.VERCEL_ENV === 'production' ? 'ebiuspbgzggrdiaswpcc.supabase.co'
      : env.VERCEL_ENV === 'preview' ? 'hohbsqkmrlhkstojfdgx.supabase.co' : null;
    if (expected && parsed.hostname !== expected) return null;
    const notifyTo = (env.CURIOUS_LEAD_NOTIFY_TO || 'nick@downtownpourcollective.com')
      .split(',').map(s => s.trim()).filter(Boolean);
    if (!notifyTo.length || notifyTo.some(address => !EMAIL.test(address))) return null;
    return {
      url: parsed.origin,
      key,
      resendKey,
      notifyTo,
      notifyFrom: env.CURIOUS_LEAD_NOTIFY_FROM || 'DPC Website <partners@downtownpourcollective.com>',
    };
  } catch { return null; }
}

export function curiousRateKey(req, secret) {
  const networkKey = pickupRateKey(req, secret);
  return networkKey ? createHmac('sha256', secret).update('curious-lead:' + networkKey).digest('hex') : null;
}

function text(value, max, { required = true } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') return { error: true };
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (CONTROL.test(trimmed) || trimmed.length > max) return { error: true };
  if (required && !trimmed) return { missing: true };
  return { value: trimmed };
}

// Returns { lead } or { message } (a visitor-facing sentence) or { bot: true }.
export function validateCuriousLead(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { message: 'Please reload the page and try again.' };
  if (Object.keys(body).some(key => !FIELDS.includes(key))) return { message: 'Please reload the page and try again.' };
  // Hidden field that people never see. Bots that fill it get a quiet "thanks".
  if (typeof body.website === 'string' && body.website.trim()) return { bot: true };
  if (typeof body.requestId !== 'string' || !UUID.test(body.requestId)) return { message: 'Please reload the page and try again.' };
  const first = text(body.firstName, 80), last = text(body.lastName, 80);
  if (first.error || last.error) return { message: 'One of your names is unusually long. Please shorten it and try again.' };
  if (first.missing || last.missing) return { message: 'Please add your first and last name.' };
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email)) return { message: 'That email doesn’t look right. Please check it and try again.' };
  const phone = text(body.phone, 40, { required: false });
  if (phone.error || (phone.value && !/^[0-9+().\-\s]{7,40}$/.test(phone.value))) return { message: 'That phone number doesn’t look right. You can also leave it blank.' };
  if (!Object.hasOwn(ORDER_CHOICES, body.usuallyOrders)) return { message: 'Please choose what you usually order.' };
  if (!Array.isArray(body.bestDays) || !body.bestDays.length || body.bestDays.length > 7
    || body.bestDays.some(day => !Object.hasOwn(DAY_CHOICES, day)) || new Set(body.bestDays).size !== body.bestDays.length) {
    return { message: 'Please choose at least one day that works for you.' };
  }
  const heard = text(body.heardAbout, 200);
  if (heard.error) return { message: 'Please keep “how you heard about us” short.' };
  if (heard.missing) return { message: 'Please tell us how you heard about us.' };
  if (body.ageConfirmed !== true) return { message: 'Please confirm you are 21 or older.' };
  const order = Object.keys(DAY_CHOICES);
  return {
    lead: {
      requestId: body.requestId.toLowerCase(),
      firstName: first.value,
      lastName: last.value,
      email,
      phone: phone.value || null,
      usuallyOrders: body.usuallyOrders,
      bestDays: [...body.bestDays].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
      heardAbout: heard.value,
      ageConfirmed: true,
    },
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function pacificTime(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(date);
}

// The email Nick gets for each new entry. Reply goes straight to the person.
export function buildNotification(lead, submittedAt = new Date()) {
  const rows = [
    ['Source', 'Website (Curious about DPC? form)'],
    ['Name', `${lead.firstName} ${lead.lastName}`],
    ['Email', lead.email],
    ['Phone', lead.phone || 'Not given'],
    ['Usually orders', ORDER_CHOICES[lead.usuallyOrders]],
    ['Best days', lead.bestDays.map(day => DAY_CHOICES[day]).join(', ')],
    ['Heard about us', lead.heardAbout],
    ['21 or older', 'Confirmed by the visitor'],
    ['Submitted', pacificTime(submittedAt)],
  ];
  const subject = `New website lead: ${lead.firstName} ${lead.lastName}`;
  const text = `New "Curious about DPC?" entry from the website. Reply to this email to reach ${lead.firstName} directly.\n\n`
    + rows.map(([label, value]) => `${label}: ${value}`).join('\n') + '\n';
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#FFFFFF;font-family:Barlow,'Helvetica Neue',Arial,sans-serif;color:#0D1B2A;">
<p style="margin:0 0 16px 0;font-size:16px;">New &ldquo;Curious about DPC?&rdquo; entry from the website. Reply to this email to reach ${escapeHtml(lead.firstName)} directly.</p>
<table role="presentation" cellpadding="6" cellspacing="0" border="0" style="font-size:15px;line-height:1.5;">
${rows.map(([label, value]) => `<tr><td style="font-weight:600;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td><td>${escapeHtml(value)}</td></tr>`).join('\n')}
</table>
</body></html>`;
  return { subject, text, html };
}

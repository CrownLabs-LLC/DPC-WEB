// "Curious about DPC?" homepage form.
// GET  -> { enabled } so the homepage only shows the section once it is switched on.
// POST -> saves the entry in Supabase, then emails Nick through Resend.
//
// If the email to Nick fails, the entry is already saved and the visitor sees
// an error; their retry carries the same requestId, saves nothing new and
// sends the email again. The email is always rendered from the saved entry
// (never the retry's body), only the request holding the database claim sends
// it, and Resend gets one idempotency key per entry, so overlapping retries or
// a retry after a lost response cannot email Nick twice. Resend keeps a key for
// 24 hours, so once the first attempt is 23 hours old an unconfirmed entry is
// no longer retried; it is left for a person to reconcile (DEPLOY.md 2h).
import { Resend } from 'resend';
import { buildNotification, CURIOUS_FORM_VERSION, curiousLeadConfiguration, curiousRateKey, validateCuriousLead } from './lib/curious-lead.js';

const UNAVAILABLE = 'Something stuck on our end. Please try again, or email hello@downtownpourcollective.com.';

// The saved entry, as returned by register_curious_lead, in the shape the
// email template uses.
function savedLead(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const { firstName, lastName, email, phone, usuallyOrders, bestDays, heardAbout, createdAt } = snapshot;
  const submittedAt = new Date(createdAt);
  if (![firstName, lastName, email, usuallyOrders, heardAbout].every(v => typeof v === 'string' && v)
    || !(phone === null || typeof phone === 'string') || !Array.isArray(bestDays) || !bestDays.every(d => typeof d === 'string')
    || Number.isNaN(submittedAt.getTime())) return null;
  return { lead: { firstName, lastName, email, phone, usuallyOrders, bestDays, heardAbout }, submittedAt };
}

async function rpc(config, name, payload) {
  const response = await fetch(`${config.url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: config.key, Authorization: 'Bearer ' + config.key },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`${name} failed with ${response.status}`);
  return response.json();
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const fail = (status, message) => res.status(status).json({ success: false, message });
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST');
    return fail(405, 'Please use the form on our homepage.');
  }
  const config = curiousLeadConfiguration();
  if (req.method === 'GET') return res.status(200).json({ enabled: Boolean(config) });
  if (!config) return fail(503, UNAVAILABLE);

  if (req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host !== req.headers.host) return fail(403, 'Please reload the page and try again.');
    } catch { return fail(403, 'Please reload the page and try again.'); }
  }
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return fail(415, 'Please use the form on our homepage.');
  let body = req.body;
  try {
    if (Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body ?? {})) > 4096) return fail(413, 'One of those answers is unusually long. Please shorten it and try again.');
    if (typeof body === 'string') body = JSON.parse(body);
  } catch { return fail(400, 'Please reload the page and try again.'); }

  const checked = validateCuriousLead(body);
  if (checked.bot) return res.status(200).json({ success: true });
  if (!checked.lead) return fail(400, checked.message);
  const lead = checked.lead;

  const rateKey = curiousRateKey(req, config.key);
  if (!rateKey) return fail(503, UNAVAILABLE);

  let saved;
  try {
    saved = await rpc(config, 'register_curious_lead', {
      p_request_id: lead.requestId,
      p_first_name: lead.firstName,
      p_last_name: lead.lastName,
      p_email: lead.email,
      p_phone: lead.phone,
      p_usually_orders: lead.usuallyOrders,
      p_best_days: lead.bestDays,
      p_heard_about: lead.heardAbout,
      p_age_confirmed: lead.ageConfirmed,
      p_form_version: CURIOUS_FORM_VERSION,
      p_rate_key: rateKey,
    });
  } catch (err) {
    console.error('curious-lead: save failed', err?.message);
    return fail(503, UNAVAILABLE);
  }
  if (saved?.status === 'limited') {
    res.setHeader('Retry-After', '3600');
    return fail(429, 'We’ve had several requests from your network. Please try again later, or email hello@downtownpourcollective.com.');
  }
  if (saved?.status !== 'saved' || typeof saved.leadId !== 'string') return fail(503, UNAVAILABLE);
  if (saved.notify !== true) return res.status(200).json({ success: true });
  const entry = savedLead(saved.lead);
  if (!entry) return fail(503, UNAVAILABLE);

  let claim;
  try {
    claim = await rpc(config, 'claim_curious_lead_notification', { p_lead_id: saved.leadId });
  } catch (err) {
    console.error('curious-lead: claim failed', err?.message);
    return fail(503, UNAVAILABLE);
  }
  if (claim?.status === 'done') return res.status(200).json({ success: true });
  if (claim?.status === 'reconcile') {
    // The entry is saved; whether Nick got the first email is unknown and
    // Resend can no longer de-duplicate it, so a person checks instead.
    console.error('curious-lead: unconfirmed notification needs reconciliation', saved.leadId);
    return res.status(200).json({ success: true });
  }
  // Another request for this entry is sending right now (or did within the
  // last two minutes). Ask the visitor to retry rather than risk two emails.
  if (claim?.status === 'busy') return fail(409, 'We’re still sending your details to Nick. Please wait a minute and try again.');
  if (claim?.status !== 'claimed' || typeof claim.claimId !== 'string') return fail(503, UNAVAILABLE);

  const message = buildNotification(entry.lead, entry.submittedAt);
  try {
    const result = await new Resend(config.resendKey).emails.send({
      from: config.notifyFrom,
      to: config.notifyTo,
      replyTo: entry.lead.email,
      subject: message.subject,
      text: message.text,
      html: message.html,
    }, { idempotencyKey: `curious-lead-notify/${saved.leadId}` });
    // Resend v4 resolves with { data, error } instead of throwing.
    if (result?.error) throw new Error(result.error.message || 'Resend error');
  } catch (err) {
    console.error('curious-lead: notify failed', err?.message);
    try {
      await rpc(config, 'release_curious_lead_notification', { p_lead_id: saved.leadId, p_claim_id: claim.claimId });
    } catch (releaseErr) {
      // The claim expires on its own after two minutes.
      console.error('curious-lead: release failed', releaseErr?.message);
    }
    return fail(502, UNAVAILABLE);
  }
  try {
    await rpc(config, 'mark_curious_lead_notified', { p_lead_id: saved.leadId });
  } catch (err) {
    // Nick has the email; the entry just still reads as not notified.
    console.error('curious-lead: mark notified failed', err?.message);
  }
  return res.status(200).json({ success: true });
}

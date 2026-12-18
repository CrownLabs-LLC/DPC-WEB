-- "Curious about DPC?" homepage interest form (Nick, Dec 10 2026, item 5).
-- Prospect contact details only. No membership, ledger, arrival or finance writes.
-- The website API calls these functions with the service role; anon and
-- authenticated clients have no access to the table or the functions.
begin;

create function public.curious_lead_form_version() returns text
language sql immutable security invoker set search_path = pg_catalog as $$
  select 'curious-2026-12-v1'::text;
$$;

create table public.curious_leads (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  first_name text not null check (char_length(first_name) between 1 and 80 and first_name = btrim(first_name)),
  last_name text not null check (char_length(last_name) between 1 and 80 and last_name = btrim(last_name)),
  email text not null check (char_length(email) between 3 and 254 and email = lower(btrim(email))
    and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  phone text check (phone is null or (char_length(phone) between 1 and 40 and phone = btrim(phone))),
  usually_orders text not null check (usually_orders in ('wine', 'beer', 'cocktails', 'depends')),
  best_days text[] not null check (cardinality(best_days) between 1 and 7
    and best_days <@ array['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  heard_about text not null check (char_length(heard_about) between 1 and 200 and heard_about = btrim(heard_about)),
  age_confirmed boolean not null check (age_confirmed),
  form_version text not null,
  source text not null default 'website' check (source = 'website'),
  created_at timestamptz not null default clock_timestamp(),
  notified_at timestamptz,
  -- Set while one request is sending Nick's email, so overlapping retries
  -- cannot both send it. Expires on its own if that request dies.
  notify_claim_id uuid,
  notify_claimed_until timestamptz,
  -- First time any request tried to email Nick. Resend only de-duplicates an
  -- idempotency key for 24 hours, so after 23 hours an unconfirmed send is left
  -- for a person to reconcile instead of being retried blindly.
  notify_first_attempt_at timestamptz
);
create index curious_leads_created_at_idx on public.curious_leads (created_at);
alter table public.curious_leads enable row level security;
revoke all on public.curious_leads from public, anon, authenticated, service_role;
grant select, insert on public.curious_leads to service_role;
grant update (notified_at, notify_claim_id, notify_claimed_until, notify_first_attempt_at) on public.curious_leads to service_role;
comment on table public.curious_leads is
  'Homepage "Curious about DPC?" entries. Used only to contact the person about DPC. Nick is emailed each new entry.';

create table public.curious_lead_rate_limits (
  rate_key text primary key check (rate_key ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null,
  submissions integer not null check (submissions > 0)
);
alter table public.curious_lead_rate_limits enable row level security;
revoke all on public.curious_lead_rate_limits from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.curious_lead_rate_limits to service_role;

-- The saved entry as the API renders Nick's email from it. A retry always
-- gets the first saved answers, never the answers in the retry's own body.
create function public.curious_lead_snapshot(p_lead public.curious_leads)
returns jsonb language sql stable security invoker set search_path = pg_catalog as $$
  select jsonb_build_object('firstName', p_lead.first_name, 'lastName', p_lead.last_name,
    'email', p_lead.email, 'phone', p_lead.phone, 'usuallyOrders', p_lead.usually_orders,
    'bestDays', to_jsonb(p_lead.best_days), 'heardAbout', p_lead.heard_about,
    'createdAt', p_lead.created_at);
$$;

-- Saves one entry per browser request id. A retry with the same request id
-- (for example after the notification email failed) saves nothing new and
-- says whether Nick still needs to be emailed.
create function public.register_curious_lead(p_request_id uuid, p_first_name text, p_last_name text,
  p_email text, p_phone text, p_usually_orders text, p_best_days text[], p_heard_about text,
  p_age_confirmed boolean, p_form_version text, p_rate_key text)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_email text := lower(btrim(p_email));
  v_prior public.curious_leads%rowtype;
begin
  if p_request_id is null or p_email is null or p_age_confirmed is not true
    or p_form_version is distinct from public.curious_lead_form_version()
    or p_rate_key is null or p_rate_key !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid curious lead submission' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('curious-lead:' || p_request_id::text, 0));
  select * into v_prior from public.curious_leads where request_id = p_request_id;
  if found then
    if v_prior.email is distinct from v_email then
      raise exception 'Request intent mismatch' using errcode = '22023';
    end if;
    return jsonb_build_object('status', 'saved', 'leadId', v_prior.id, 'notify', v_prior.notified_at is null,
      'lead', public.curious_lead_snapshot(v_prior));
  end if;

  -- Five new entries per network per hour is plenty for a household.
  insert into public.curious_lead_rate_limits as rate(rate_key, window_started_at, submissions)
    values(p_rate_key, clock_timestamp(), 1)
    on conflict(rate_key) do update set
      window_started_at = case when rate.window_started_at <= clock_timestamp() - interval '1 hour' then clock_timestamp() else rate.window_started_at end,
      submissions = case when rate.window_started_at <= clock_timestamp() - interval '1 hour' then 1 else rate.submissions + 1 end
    where rate.window_started_at <= clock_timestamp() - interval '1 hour' or rate.submissions < 5;
  if not found then return jsonb_build_object('status', 'limited'); end if;
  delete from public.curious_lead_rate_limits where rate_key in (
    select rate_key from public.curious_lead_rate_limits
    where window_started_at < clock_timestamp() - interval '2 days'
    order by window_started_at limit 100 for update skip locked
  );

  insert into public.curious_leads(request_id, first_name, last_name, email, phone, usually_orders,
    best_days, heard_about, age_confirmed, form_version)
  values(p_request_id, btrim(p_first_name), btrim(p_last_name), v_email, nullif(btrim(p_phone), ''),
    p_usually_orders, p_best_days, btrim(p_heard_about), p_age_confirmed, p_form_version)
  returning * into v_prior;
  return jsonb_build_object('status', 'saved', 'leadId', v_prior.id, 'notify', true,
    'lead', public.curious_lead_snapshot(v_prior));
end;
$$;

-- Only the request that wins this claim sends Nick's email. Returns
--   {status:'claimed', claimId}  send now, then mark or release with claimId
--   {status:'busy'}              another request holds the claim (2 minutes)
--   {status:'done'}              Nick was already emailed
--   {status:'reconcile'}         first attempt is over 23 hours old and was
--                                never confirmed; a person checks it (DEPLOY.md 2h)
-- The API also sends with a Resend idempotency key per entry, so a retry
-- within Resend's 24-hour window after a lost response cannot deliver twice.
create function public.claim_curious_lead_notification(p_lead_id uuid)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_lead public.curious_leads%rowtype;
  v_claim uuid := gen_random_uuid();
begin
  select * into v_lead from public.curious_leads where id = p_lead_id for update;
  if not found then raise exception 'Unknown curious lead' using errcode = '22023'; end if;
  if v_lead.notified_at is not null then return jsonb_build_object('status', 'done'); end if;
  if v_lead.notify_first_attempt_at is not null
    and v_lead.notify_first_attempt_at <= clock_timestamp() - interval '23 hours' then
    return jsonb_build_object('status', 'reconcile');
  end if;
  if v_lead.notify_claimed_until is not null and v_lead.notify_claimed_until > clock_timestamp() then
    return jsonb_build_object('status', 'busy');
  end if;
  update public.curious_leads set notify_claim_id = v_claim,
    notify_claimed_until = clock_timestamp() + interval '2 minutes',
    notify_first_attempt_at = coalesce(notify_first_attempt_at, clock_timestamp())
  where id = p_lead_id;
  return jsonb_build_object('status', 'claimed', 'claimId', v_claim);
end;
$$;

-- After a failed send, lets the visitor's retry try again straight away.
-- Only the claim that sent can release itself, so a late failure never clears
-- a newer request's claim.
create function public.release_curious_lead_notification(p_lead_id uuid, p_claim_id uuid)
returns boolean language sql security invoker set search_path = pg_catalog, public as $$
  with released as (
    update public.curious_leads set notify_claim_id = null, notify_claimed_until = null
    where id = p_lead_id and notified_at is null and notify_claim_id = p_claim_id returning 1
  )
  select exists (select 1 from released);
$$;

create function public.mark_curious_lead_notified(p_lead_id uuid)
returns boolean language sql security invoker set search_path = pg_catalog, public as $$
  with updated as (
    update public.curious_leads set notified_at = clock_timestamp(), notify_claim_id = null, notify_claimed_until = null
    where id = p_lead_id and notified_at is null returning 1
  )
  select exists (select 1 from updated);
$$;

-- Retention (Privacy Policy §10): entries are kept 24 months, or less on
-- request. See DEPLOY.md §2h for who runs these and when. These two run as the
-- table owner so the API role itself never gets a general delete grant.
create function public.purge_expired_curious_leads()
returns integer language sql security definer set search_path = pg_catalog, public as $$
  with gone as (
    delete from public.curious_leads where created_at < clock_timestamp() - interval '24 months' returning 1
  )
  select count(*)::integer from gone;
$$;

create function public.delete_curious_leads_for_email(p_email text)
returns integer language sql security definer set search_path = pg_catalog, public as $$
  with gone as (
    delete from public.curious_leads where email = lower(btrim(p_email)) returning 1
  )
  select count(*)::integer from gone;
$$;

revoke all on function public.curious_lead_form_version(), public.curious_lead_snapshot(public.curious_leads),
  public.register_curious_lead(uuid,text,text,text,text,text,text[],text,boolean,text,text),
  public.claim_curious_lead_notification(uuid), public.release_curious_lead_notification(uuid,uuid),
  public.mark_curious_lead_notified(uuid), public.purge_expired_curious_leads(),
  public.delete_curious_leads_for_email(text) from public, anon, authenticated;
grant execute on function public.curious_lead_form_version(), public.curious_lead_snapshot(public.curious_leads),
  public.register_curious_lead(uuid,text,text,text,text,text,text[],text,boolean,text,text),
  public.claim_curious_lead_notification(uuid), public.release_curious_lead_notification(uuid,uuid),
  public.mark_curious_lead_notified(uuid), public.purge_expired_curious_leads(),
  public.delete_curious_leads_for_email(text) to service_role;

commit;

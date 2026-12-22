-- =====================================================================
-- DRAFT - NOT EXECUTED ANYWHERE - DO NOT RUN WITHOUT EXPLICIT APPROVAL
-- =====================================================================
-- Phase 1 payment integrity: event idempotency, new-ledger entitlements
-- (shadow mode) and subscription state.
--
-- Requires 20261223_01_order_uniqueness_and_payment_reviews.sql first.
-- Lives in supabase/migrations_draft/ (not supabase/migrations/) so no
-- tooling picks it up automatically. Run order, once approved:
--   1. isolated PREVIEW project only (docs/PREVIEW_DATABASE.md), after the
--      read-only preflight below; run the real-database tests there;
--   2. production only after a separate, explicit approval.
--
-- Additive only: no existing column, row, policy or access rule changes.
-- Nothing in the application reads the new tables to decide access.
-- Untested against a real Postgres: syntax and behaviour must be verified
-- on the preview project before anything else.

-- ---------------------------------------------------------------------
-- 0. Read-only preflight (run first; review the output; changes nothing)
-- ---------------------------------------------------------------------
-- select column_name, data_type, is_nullable
--   from information_schema.columns
--  where table_schema = 'public' and table_name = 'archeloop_orders'
--  order by ordinal_position;
--
-- (Duplicate-session audit and the unique index: see 20261223_01.)

begin;

-- ---------------------------------------------------------------------
-- 1. Environment marker (defence in depth; set once per project by hand)
-- ---------------------------------------------------------------------
create table if not exists public.app_environment (
  id boolean primary key default true check (id),
  environment text not null check (environment in ('production', 'preview'))
);
-- On the preview project only:
--   insert into public.app_environment (environment) values ('preview');

-- ---------------------------------------------------------------------
-- 2. Stripe event log (idempotency + crash recovery)
-- ---------------------------------------------------------------------
create table if not exists public.stripe_events (
  id text primary key,
  type text not null,
  livemode boolean not null,
  stripe_created timestamptz not null,
  status text not null check (status in ('processing', 'processed', 'failed', 'ignored')),
  attempts int not null default 1,
  locked_until timestamptz,
  note text,
  last_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- ---------------------------------------------------------------------
-- 3. Orders: additive columns only
-- ---------------------------------------------------------------------
alter table public.archeloop_orders
  add column if not exists livemode boolean,
  add column if not exists stripe_event_id text,
  add column if not exists stripe_payment_intent_id text;

create index if not exists archeloop_orders_payment_intent_idx
  on public.archeloop_orders (stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;
create index if not exists archeloop_orders_subscription_idx
  on public.archeloop_orders (stripe_subscription_id)
  where stripe_subscription_id is not null;

-- (Unique index on stripe_session_id: created by 20261223_01.)

-- ---------------------------------------------------------------------
-- 4. Entitlements (written in shadow mode; not read for access yet)
-- ---------------------------------------------------------------------
create table if not exists public.entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('report_licence', 'report_online', 'integration',
                                     'legacy_report', 'legacy_integration')),
  report_id uuid,
  source text not null check (source in ('stripe', 'apple', 'google', 'promo', 'admin', 'legacy', 'owner')),
  source_ref text not null,
  status text not null check (status in ('pending_delivery', 'active', 'grace', 'expired',
                                         'revoked', 'refunded', 'suspended')),
  starts_at timestamptz not null default now(),
  ends_at timestamptz,              -- null = no scheduled end
  grace_until timestamptz,
  revoke_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, source_ref, kind)
);
create index if not exists entitlements_user_idx on public.entitlements (user_id);

-- ---------------------------------------------------------------------
-- 5. Provider subscriptions
-- ---------------------------------------------------------------------
create table if not exists public.billing_subscriptions (
  provider text not null check (provider in ('stripe', 'apple', 'google')),
  provider_subscription_id text not null,
  user_id uuid references auth.users (id) on delete set null,
  status text not null,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  grace_until timestamptz,
  grace_used_for_period_end timestamptz,   -- one grace window per unpaid period
  last_synced_at timestamptz not null default now(),
  primary key (provider, provider_subscription_id)
);

-- ---------------------------------------------------------------------
-- 6. No client access to any new table (service role only)
-- ---------------------------------------------------------------------
alter table public.app_environment enable row level security;
alter table public.stripe_events enable row level security;
alter table public.entitlements enable row level security;
alter table public.billing_subscriptions enable row level security;
revoke all on public.app_environment, public.stripe_events,
              public.entitlements, public.billing_subscriptions
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- 7. Functions
-- ---------------------------------------------------------------------
create or replace function public.claim_stripe_event(
  p_id text, p_type text, p_livemode boolean, p_created timestamptz)
returns text language plpgsql security definer set search_path = public as $$
declare r public.stripe_events;
begin
  insert into stripe_events (id, type, livemode, stripe_created, status, locked_until)
  values (p_id, p_type, p_livemode, p_created, 'processing', now() + interval '5 minutes')
  on conflict (id) do nothing;
  if found then return 'claimed'; end if;

  select * into r from stripe_events where id = p_id for update;
  if r.status in ('processed', 'ignored') then return 'done'; end if;
  if r.status = 'failed' or (r.status = 'processing' and r.locked_until < now()) then
    update stripe_events
       set status = 'processing', attempts = attempts + 1,
           locked_until = now() + interval '5 minutes', last_error = null
     where id = p_id;
    return 'claimed';
  end if;
  return 'busy';
end $$;

create or replace function public.finish_stripe_event(p_id text, p_status text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_status not in ('processed', 'ignored') then
    raise exception 'invalid status %', p_status;
  end if;
  update stripe_events
     set status = p_status, note = left(p_note, 200), locked_until = null, processed_at = now()
   where id = p_id;
end $$;

create or replace function public.fail_stripe_event(p_id text, p_error text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update stripe_events
     set status = 'failed', last_error = left(p_error, 500), locked_until = null
   where id = p_id;
end $$;

-- One transaction: legacy order row (read by today's access checks) +
-- the entitlements it grants. Idempotent per checkout session; the
-- advisory lock serialises concurrent deliveries of the same session; the
-- unique index from 20261223_01 is the final guarantee.
create or replace function public.apply_checkout_payment(
  p_event_id text, p_session_id text, p_user_id uuid, p_product text,
  p_amount_minor int, p_currency text, p_email text, p_customer_id text,
  p_subscription_id text, p_payment_intent_id text, p_livemode boolean)
returns text language plpgsql security definer set search_path = public as $$
declare v_conflict boolean := false; o record;
begin
  if p_product not in ('report', 'integration', 'bundle') then
    raise exception 'unknown product %', p_product;
  end if;

  perform pg_advisory_xact_lock(hashtext('checkout:' || p_session_id));

  select status, user_id, product, amount_due into o
    from archeloop_orders where stripe_session_id = p_session_id;
  if found then
    -- A duplicate only if it records the same payment; otherwise the caller
    -- quarantines the payment for review.
    if o.status = 'paid' and o.user_id::text = p_user_id::text and o.product = p_product
       and round(o.amount_due * 100) = p_amount_minor then
      return 'exists';
    end if;
    return 'conflict';
  end if;

  if p_customer_id is not null then
    select exists (
      select 1 from archeloop_orders
       where stripe_customer_id = p_customer_id
         and user_id is not null and user_id::text <> p_user_id::text
    ) into v_conflict;
  end if;

  insert into archeloop_orders (user_id, product, email, amount_due, status,
                                stripe_session_id, stripe_customer_id, stripe_subscription_id,
                                paid_at, livemode, stripe_event_id, stripe_payment_intent_id)
  values (p_user_id, p_product, p_email, p_amount_minor / 100.0, 'paid',
          p_session_id, p_customer_id, p_subscription_id,
          now(), p_livemode, p_event_id, p_payment_intent_id);

  if p_product in ('report', 'bundle') then
    insert into entitlements (user_id, kind, source, source_ref, status)
    values (p_user_id, 'report_online', 'stripe', p_session_id, 'active')
    on conflict (source, source_ref, kind) do nothing;
  end if;
  if p_product = 'bundle' then
    -- Current behaviour (no end date) preserved until the bundle duration
    -- decision is made and approved.
    insert into entitlements (user_id, kind, source, source_ref, status)
    values (p_user_id, 'integration', 'stripe', p_session_id, 'active')
    on conflict (source, source_ref, kind) do nothing;
  end if;
  if p_product = 'integration' then
    if p_subscription_id is null then raise exception 'subscription id required'; end if;
    insert into entitlements (user_id, kind, source, source_ref, status)
    values (p_user_id, 'integration', 'stripe', p_subscription_id, 'active')
    on conflict (source, source_ref, kind) do nothing;
  end if;

  return case when v_conflict then 'created_customer_conflict' else 'created' end;
end $$;

create or replace function public.apply_subscription_state(
  p_observed_at timestamptz,
  p_subscription_id text, p_user_id uuid, p_stripe_status text,
  p_cancel_at_period_end boolean, p_period_end timestamptz,
  p_access_status text, p_ends_at timestamptz, p_grace_until timestamptz,
  p_grace_used_for_period_end timestamptz, p_reason text)
returns text language plpgsql security definer set search_path = public as $
declare v_last timestamptz;
begin
  if p_access_status not in ('active', 'grace', 'expired') then
    raise exception 'invalid access status %', p_access_status;
  end if;

  -- Serialise syncs of one subscription and refuse stale reads: a worker
  -- that read Stripe before the last applied read must not overwrite (or
  -- restore) newer state.
  perform pg_advisory_xact_lock(hashtext('subscription:' || p_subscription_id));
  select last_synced_at into v_last from billing_subscriptions
   where provider = 'stripe' and provider_subscription_id = p_subscription_id;
  if found and v_last > p_observed_at then
    return 'stale';
  end if;

  insert into billing_subscriptions (provider, provider_subscription_id, user_id, status,
                                     current_period_end, cancel_at_period_end,
                                     grace_until, grace_used_for_period_end, last_synced_at)
  values ('stripe', p_subscription_id, p_user_id, p_stripe_status, p_period_end,
          p_cancel_at_period_end, p_grace_until, p_grace_used_for_period_end, p_observed_at)
  on conflict (provider, provider_subscription_id) do update
     set user_id = coalesce(excluded.user_id, billing_subscriptions.user_id),
         status = excluded.status,
         current_period_end = excluded.current_period_end,
         cancel_at_period_end = excluded.cancel_at_period_end,
         grace_until = excluded.grace_until,
         grace_used_for_period_end = excluded.grace_used_for_period_end,
         last_synced_at = p_observed_at;

  if p_user_id is null then return 'applied'; end if;

  insert into entitlements (user_id, kind, source, source_ref, status, ends_at, grace_until)
  values (p_user_id, 'integration', 'stripe', p_subscription_id, p_access_status, p_ends_at, p_grace_until)
  on conflict (source, source_ref, kind) do update
     set status = excluded.status, ends_at = excluded.ends_at,
         grace_until = excluded.grace_until, updated_at = now(),
         revoke_reason = case when excluded.status = 'expired' then left(p_reason, 100) else null end
   -- A dispute suspension, revocation or refund is never lifted by a sync.
   where entitlements.status not in ('suspended', 'revoked', 'refunded');
  return 'applied';
end $;

revoke all on function public.claim_stripe_event(text, text, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public.finish_stripe_event(text, text, text) from public, anon, authenticated;
revoke all on function public.fail_stripe_event(text, text) from public, anon, authenticated;
revoke all on function public.apply_checkout_payment(text, text, uuid, text, int, text, text, text, text, text, boolean) from public, anon, authenticated;
revoke all on function public.apply_subscription_state(timestamptz, text, uuid, text, boolean, timestamptz, text, timestamptz, timestamptz, timestamptz, text) from public, anon, authenticated;
grant execute on function public.claim_stripe_event(text, text, boolean, timestamptz) to service_role;
grant execute on function public.finish_stripe_event(text, text, text) to service_role;
grant execute on function public.fail_stripe_event(text, text) to service_role;
grant execute on function public.apply_checkout_payment(text, text, uuid, text, int, text, text, text, text, text, boolean) to service_role;
grant execute on function public.apply_subscription_state(timestamptz, text, uuid, text, boolean, timestamptz, text, timestamptz, timestamptz, timestamptz, text) to service_role;

commit;

-- ---------------------------------------------------------------------
-- Rollback (preview): set PAYMENTS_LEDGER back to unset/legacy first, then
--   drop function public.apply_subscription_state(timestamptz, text, uuid, text, boolean, timestamptz, text, timestamptz, timestamptz, timestamptz, text);
--   drop function public.apply_checkout_payment(text, text, uuid, text, int, text, text, text, text, text, boolean);
--   drop function public.fail_stripe_event(text, text);
--   drop function public.finish_stripe_event(text, text, text);
--   drop function public.claim_stripe_event(text, text, boolean, timestamptz);
--   drop table public.billing_subscriptions, public.entitlements,
--              public.stripe_events, public.app_environment;
-- The three added order columns are harmless if left; drop them only if
-- no row has been written in shadow mode.
-- ---------------------------------------------------------------------

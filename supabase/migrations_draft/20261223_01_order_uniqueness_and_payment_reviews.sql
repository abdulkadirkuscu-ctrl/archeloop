-- =====================================================================
-- DRAFT - NOT EXECUTED ANYWHERE - DO NOT RUN WITHOUT EXPLICIT APPROVAL
-- =====================================================================
-- Prerequisite for releasing payment integrity (legacy mode):
--   1. unique index on archeloop_orders.stripe_session_id (database-enforced
--      duplicate prevention, also for concurrent deliveries);
--   2. payment_reviews - quarantine for paid sessions that fail
--      verification, so a genuine payment is never silently lost;
--   3. admin_audit_log - append-only record of review resolutions;
--   4. record_payment_review / resolve_payment_review functions.
--
-- Order: isolated PREVIEW project first (docs/PREVIEW_DATABASE.md), real
-- database tests there, then production only with separate approval and
-- BEFORE the release that uses it is deployed (the webhook returns 500 for
-- quarantined payments until payment_reviews exists - retryable, not lost).
--
-- Additive only. No existing row, column, policy or access rule changes.
-- Untested against a real Postgres.

-- =====================================================================
-- PART A - READ-ONLY PRE-MIGRATION AUDIT (run first, review, change nothing)
-- =====================================================================
-- A1. Column types, nullability, defaults
-- select column_name, data_type, is_nullable, column_default
--   from information_schema.columns
--  where table_schema = 'public' and table_name = 'archeloop_orders'
--  order by ordinal_position;
--
-- A2. Existing constraints and indexes (a CHECK on status, existing unique
--     indexes, foreign keys)
-- select conname, contype, pg_get_constraintdef(oid)
--   from pg_constraint where conrelid = 'public.archeloop_orders'::regclass;
-- select indexname, indexdef from pg_indexes
--  where schemaname = 'public' and tablename = 'archeloop_orders';
--
-- A3. Duplicate session IDs - MUST be empty before Part B step 1.
--     If not empty: stop. Prepare a reconciliation proposal; never delete
--     or merge rows automatically.
-- select stripe_session_id, count(*), array_agg(status), array_agg(product)
--   from public.archeloop_orders
--  where stripe_session_id is not null
--  group by 1 having count(*) > 1;
--
-- A4. Rows without a session ID (expected: code-based / founding /
--     historical rows). The partial index ignores them; they stay untouched.
-- select status, product, count(*) from public.archeloop_orders
--  where stripe_session_id is null group by 1, 2 order by 1, 2;
--
-- A5. Historical complimentary and founding-member rows (preserved as is)
-- select status, product, coalesce(access_code, '(none)'), count(*),
--        count(distinct user_id)
--   from public.archeloop_orders
--  where status in ('private_access', 'founding_access')
--  group by 1, 2, 3 order by 1, 2, 3;
--
-- A6. Inconsistent payment records (for review, not for automatic repair)
-- select stripe_session_id, user_id, product, amount_due, status
--   from public.archeloop_orders
--  where status = 'paid'
--    and (user_id is null or stripe_session_id is null
--         or product not in ('report', 'integration', 'bundle')
--         or amount_due is null
--         or (product = 'report' and amount_due <> 19)
--         or (product = 'bundle' and amount_due <> 29)
--         or (product = 'integration' and amount_due <> 15));
--
-- A7. Table size (locking estimate)
-- select count(*), pg_size_pretty(pg_total_relation_size('public.archeloop_orders'))
--   from public.archeloop_orders;
--
-- Locking: CREATE UNIQUE INDEX CONCURRENTLY does not block reads or writes
-- (it cannot run inside a transaction block, so Part B step 1 is a separate
-- statement). On a small table it takes well under a second. If it fails
-- (e.g. a duplicate appears meanwhile) it leaves an INVALID index: drop it
-- (step R1), resolve the duplicate, retry. The tables and functions in
-- step 2 are new objects: no lock on existing tables.

-- =====================================================================
-- PART B - MIGRATION
-- =====================================================================

-- Step 1 (alone, outside a transaction):
create unique index concurrently if not exists archeloop_orders_session_uq
  on public.archeloop_orders (stripe_session_id)
  where stripe_session_id is not null;

-- Step 2:
begin;

create table if not exists public.payment_reviews (
  stripe_session_id text primary key,             -- one review per session
  first_event_id text not null,
  stripe_payment_intent_id text,
  stripe_customer_id text,
  livemode boolean not null,
  claimed_user_id uuid,                           -- only a well-formed UUID from metadata
  claimed_product text check (char_length(claimed_product) <= 40),
  amount_total int,                               -- minor units, as charged
  currency text check (char_length(currency) <= 3),
  reason text not null check (reason in ('verification_failed', 'existing_order_mismatch')),
  detail text not null check (char_length(detail) <= 60),
  status text not null default 'open'
    check (status in ('open', 'resolved_granted', 'resolved_refunded', 'dismissed')),
  dismiss_basis text check (dismiss_basis in ('not_paid', 'already_recorded')),
  occurrences int not null default 1,
  detected_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid,
  check ((status = 'open') = (resolved_at is null)),
  check ((status = 'dismissed') = (dismiss_basis is not null))
);
-- No email, name, address or event payload is stored: Stripe holds them.
create index if not exists payment_reviews_open_idx
  on public.payment_reviews (claimed_user_id) where status = 'open';

create table if not exists public.admin_audit_log (
  id bigserial primary key,
  actor_user_id uuid not null,
  action text not null,
  target text not null,
  reason text not null,
  created_at timestamptz not null default now()
);

-- Terminal states are final; only open -> resolved_* / dismissed.
create or replace function public.payment_reviews_guard()
returns trigger language plpgsql as $$
begin
  if old.status <> 'open' and (new.status is distinct from old.status
       or new.resolved_at is distinct from old.resolved_at) then
    raise exception 'payment review % is already %', old.stripe_session_id, old.status;
  end if;
  return new;
end $$;
drop trigger if exists payment_reviews_guard on public.payment_reviews;
create trigger payment_reviews_guard before update on public.payment_reviews
  for each row execute function public.payment_reviews_guard();

-- Append-only audit log.
create or replace function public.admin_audit_log_append_only()
returns trigger language plpgsql as $$
begin
  raise exception 'admin_audit_log is append-only';
end $$;
drop trigger if exists admin_audit_log_append_only on public.admin_audit_log;
create trigger admin_audit_log_append_only before update or delete on public.admin_audit_log
  for each row execute function public.admin_audit_log_append_only();

alter table public.payment_reviews enable row level security;
alter table public.admin_audit_log enable row level security;
revoke all on public.payment_reviews, public.admin_audit_log from anon, authenticated;

create or replace function public.record_payment_review(
  p_session_id text, p_event_id text, p_payment_intent_id text, p_customer_id text,
  p_livemode boolean, p_claimed_user_id uuid, p_claimed_product text,
  p_amount_total int, p_currency text, p_reason text, p_detail text)
returns text language plpgsql security definer set search_path = public as $$
begin
  insert into payment_reviews (stripe_session_id, first_event_id, stripe_payment_intent_id,
                               stripe_customer_id, livemode, claimed_user_id, claimed_product,
                               amount_total, currency, reason, detail)
  values (p_session_id, p_event_id, p_payment_intent_id, p_customer_id, p_livemode,
          p_claimed_user_id, left(p_claimed_product, 40), p_amount_total, left(p_currency, 3),
          p_reason, left(p_detail, 60))
  on conflict (stripe_session_id) do nothing;
  if found then return 'created'; end if;
  update payment_reviews
     set occurrences = occurrences + 1, last_seen_at = now()
   where stripe_session_id = p_session_id and status = 'open';
  return 'exists';
end $$;

-- Stripe checks happen in the application (lib/payments/review.ts) before
-- this is called; this function makes the state change atomic and audited.
create or replace function public.resolve_payment_review(
  p_session_id text, p_action text, p_basis text, p_actor uuid, p_note text,
  p_user_id uuid, p_product text, p_amount_minor int, p_email text,
  p_customer_id text, p_subscription_id text)
returns text language plpgsql security definer set search_path = public as $$
declare r public.payment_reviews; o record;
begin
  if p_action not in ('grant', 'refunded', 'dismiss') then
    raise exception 'invalid action %', p_action;
  end if;
  if p_note is null or char_length(trim(p_note)) < 5 then
    raise exception 'a resolution note is required';
  end if;

  select * into r from payment_reviews where stripe_session_id = p_session_id for update;
  if not found or r.status <> 'open' then return 'not_open'; end if;

  if p_action = 'grant' then
    if p_user_id is null or p_product not in ('report', 'integration', 'bundle')
       or p_amount_minor is null then
      raise exception 'grant needs a verified order';
    end if;
    select status, user_id, product, amount_due into o
      from archeloop_orders where stripe_session_id = p_session_id;
    if found then
      if not (o.status = 'paid' and o.user_id::text = p_user_id::text and o.product = p_product
              and round(o.amount_due * 100) = p_amount_minor) then
        return 'order_conflict';
      end if;
    else
      insert into archeloop_orders (user_id, product, email, amount_due, status,
                                    stripe_session_id, stripe_customer_id,
                                    stripe_subscription_id, paid_at)
      values (p_user_id, p_product, p_email, p_amount_minor / 100.0, 'paid',
              p_session_id, p_customer_id, p_subscription_id, now());
    end if;
    update payment_reviews set status = 'resolved_granted', resolved_at = now(), resolved_by = p_actor
     where stripe_session_id = p_session_id;
  elsif p_action = 'refunded' then
    update payment_reviews set status = 'resolved_refunded', resolved_at = now(), resolved_by = p_actor
     where stripe_session_id = p_session_id;
  else
    if p_basis not in ('not_paid', 'already_recorded') then
      raise exception 'invalid dismiss basis %', p_basis;
    end if;
    update payment_reviews set status = 'dismissed', dismiss_basis = p_basis,
           resolved_at = now(), resolved_by = p_actor
     where stripe_session_id = p_session_id;
  end if;

  insert into admin_audit_log (actor_user_id, action, target, reason)
  values (p_actor, 'payment_review_' || p_action, p_session_id, left(trim(p_note), 500));
  return 'resolved';
end $$;

revoke all on function public.record_payment_review(text, text, text, text, boolean, uuid, text, int, text, text, text) from public, anon, authenticated;
revoke all on function public.resolve_payment_review(text, text, text, uuid, text, uuid, text, int, text, text, text) from public, anon, authenticated;
grant execute on function public.record_payment_review(text, text, text, text, boolean, uuid, text, int, text, text, text) to service_role;
grant execute on function public.resolve_payment_review(text, text, text, uuid, text, uuid, text, int, text, text, text) to service_role;

commit;

-- =====================================================================
-- ROLLBACK (preview first; production only with approval)
-- =====================================================================
-- Deploy the previous release first (it does not use these objects), then:
-- R1. drop index concurrently if exists public.archeloop_orders_session_uq;
-- R2. drop function public.resolve_payment_review(text, text, text, uuid, text, uuid, text, int, text, text, text);
--     drop function public.record_payment_review(text, text, text, text, boolean, uuid, text, int, text, text, text);
-- R3. payment_reviews / admin_audit_log: export open reviews and the audit
--     log first (they may record unresolved customer payments); drop only
--     when empty or exported:
--     drop table public.payment_reviews; drop table public.admin_audit_log;
--     drop function public.payment_reviews_guard(); drop function public.admin_audit_log_append_only();

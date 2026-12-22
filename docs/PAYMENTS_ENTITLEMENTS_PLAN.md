# Payments, entitlements and report delivery - technical plan

Status: **PLAN ONLY - nothing here is implemented or approved for
execution.** Database migrations wait for the separate Supabase preview
project and explicit approval; access enforcement waits for a shadow-mode
review and explicit approval. Draft SQL in Appendix A is untested.

Related: [LAUNCH_READINESS.md](LAUNCH_READINESS.md) (master plan and
gates), [CUSTOMER_POLICY_PLAN.md](CUSTOMER_POLICY_PLAN.md) (access policy,
account management, retention, legal review), `docs/GOOGLE_TRACKING.md` and
`docs/PREVIEW_DATABASE.md` (on the tracking branch).

Last revised: 22 Dec 2026 - commercial model amendment (no mandatory 90-day
report expiry, no expiry reminders, no automatic 120-day deletion).

---

## 0. Launch scope (minimum safe commercial launch)

| Area | At launch (essential) | After launch |
| --- | --- | --- |
| Webhook + entitlements | Sections 3, 5, 6 in full (integrity is non-negotiable) | - |
| Promotional codes | None (all retired by the hotfix) | Promo system (Appendix A tables 5, `redeem_promo`) |
| Billing / cancellation | Stripe Customer Portal (configuration) | - |
| Report delivery | Section 4 in full | Bulk regeneration tooling |
| Account recovery | Self-service reset and email change; lost-email recovery by documented, audit-logged runbook via the Supabase dashboard | Automated recovery workflow |
| Privacy requests / deletion | In-app request; owner executes via tested runbook within one month; billing cancelled first | Fully automated self-service deletion and export |
| Admin | Protected routes: resend delivery email, re-run generation; audit log | Comprehensive admin dashboard |
| Monitoring | Email alerts; daily reconciliation report | Dashboards |
| Mobile | API designed platform-neutral | App and store billing |

The master plan with statuses, acceptance criteria and timeline is
[LAUNCH_READINESS.md](LAUNCH_READINESS.md).

## 1. Commercial model this plan implements

| Product | Price | Grants | Renewal |
| --- | --- | --- | --- |
| Personal Report | £19 one-off | One specific report (one assessment): a fixed, version-stamped PDF licensed for personal use, plus online viewing and re-download in the account | none |
| Report + Integration | £29 one-off | Everything in Personal Report + one month of Integration | none; optional £15/month membership afterwards only with explicit agreement |
| Integration Membership | £15/month | Membership features during the paid entitlement period | monthly until cancelled |

- No mandatory online-access expiry for reports; no lifetime-hosting
  promise either. Online access follows the access policy in
  [CUSTOMER_POLICY_PLAN.md](CUSTOMER_POLICY_PLAN.md) section 1 (approved
  for planning: at least 12 months guaranteed with no routine operational
  removal, no automatic expiry afterwards, 60 days' notice before eligible
  operational removal; subject to legal review). `min_guaranteed_until` =
  delivery + 12 months is recorded on `report_online`.
- Cancelling membership never removes separately purchased reports.
- "One report per purchase" is **subject to final review** of the purchase
  model ([DECIDE] in section 10).
- **All existing entitlements and previously agreed benefits are
  preserved** (section 6).

## 2. Audit summary (current production code, `main` @ `1bab45b`)

| Area | Finding |
| --- | --- |
| Access model | Access = any order row with status `paid` / `private_access` / `founding_access`; **no dates, no revocation**. Checked in ~9 duplicated places. **Per user, not per report**: one report purchase unlocks every report the user has or will create. |
| Bundle | One-off £29, described everywhere as "Report + First Month Integration"; code grants **permanent** Integration access. |
| Codes | `FOUNDING50` (public repository since 30 May 2026) grants free `private_access` for any product, unlimited. `FOUNDINGFREE` (6-30 June 2026) wrote `founding_access` rows, still honoured. Retired by hotfix `008719a` (pending approval). |
| Webhook | Only `checkout.session.completed`; no `payment_status` check (delayed methods marked paid early); **insert errors ignored and 200 returned** (lost orders, no Stripe retry); no idempotency (duplicate rows on retry); no renewal / cancellation / failed payment / refund / dispute handling; no test-mode gate in production (gate exists on the tracking branch, `11e9a61`). |
| Subscriptions | No metadata on the Stripe subscription; mapping only via `stripe_subscription_id` on the order. |
| Reports | Generated in the browser before payment; only derived scores are stored (`scoringVersion` 2.0, no raw per-question answers); narrative text is rendered from current site content at view time, so the online wording can change. |
| PDF | Only browser print ("Save as PDF" = `window.print()`). Local test: hangs in headless Chrome while the fixed cookie banner is present; without it 34 A4 pages / 1.6 MB but with near-invisible headings, unreadable wheel labels and printed screen controls. **Not suitable as the purchased deliverable.** |
| Email | No email provider; only Supabase Auth emails (custom templates). |
| Account | Registration, verification, password reset exist (Supabase Auth). No order history, billing management, cancellation, email change, data export or deletion. |
| Preview | Every write uses the service-role client from environment variables; no runtime isolation check. Browser writes only to Supabase Auth. |

## 3. Architecture

### 3.1 Ledger vs state

- **`archeloop_orders`** stays the purchase ledger (history; financial).
- **`entitlements`** is the single source of truth for access; every
  source writes into it: `stripe`, `apple`, `google`, `promo`, `admin`,
  `legacy`.
- **`billing_subscriptions`** mirrors provider subscription state.
- **`stripe_events`** is the idempotency and audit log.
- **`report_deliveries`** tracks generation and delivery of each purchased
  report's PDF.

### 3.2 Entitlement kinds

| Kind | Scope | Start | End |
| --- | --- | --- | --- |
| `report_licence` | one `report_id` | delivery available | none (personal-use licence to the delivered PDF) |
| `report_online` | one `report_id` | delivery available | none by default; ends only on account deletion, report removal under the access policy (with notice), refund or revocation; `min_guaranteed_until` records the contractual minimum if adopted |
| `integration` | user | payment / grant | paid period end (+ grace per section 5), or bundle month end |
| `legacy_report`, `legacy_integration` | user | historical order | none until reviewed (section 6) |

Rule: membership (`integration`) never ends `report_*` entitlements.
Integration members can view their reports through `report_online`;
membership adds no extra report rights beyond those purchased.

### 3.3 One access function

`getEntitlements(userId)` (server-only) replaces the duplicated checks and
backs `GET /api/me/entitlements` for the website and the future mobile app.
The user is always derived from the verified Supabase session / bearer
token, **never** from a caller-supplied ID.

### 3.4 Verification before granting

Before any grant the server verifies against Stripe's own object:
`payment_status = 'paid'` (delayed methods only via
`checkout.session.async_payment_succeeded`), known product and mode, GBP
and expected amount (or a recorded promo redemption explaining it), owner
(`metadata.user_id` matches an existing user; `report_id` belongs to that
user), and environment (livemode gate + environment marker, section 8).

### 3.5 Webhook processing (idempotent, recoverable)

1. Verify signature, then livemode / environment gate.
2. `claim_stripe_event(id, type, livemode, created)`:
   - new -> row `processing`, `locked_until = now() + 5 min`, attempts 1;
   - `processed` / `ignored` -> acknowledge 200, do nothing;
   - `processing` with `locked_until` in the past (crashed / interrupted
     worker) or `failed` -> reclaim, attempts + 1;
   - `processing` and still locked -> 409 so Stripe retries later.
3. Apply the effect in **one transaction** (`record_checkout_payment`,
   `sync_subscription`, ...): order insert `ON CONFLICT DO NOTHING`
   (unique `stripe_session_id`), entitlement upsert (unique
   `source, source_ref, kind`), delivery job insert (unique).
4. Mark `processed`. Any error -> `failed` + error text and **HTTP 500** so
   Stripe retries (it retries for up to ~3 days).
5. Subscription events never trust ordering: the handler fetches the
   subscription from Stripe and writes its current state (current period end
   is on subscription items in recent API versions).

Events handled: `checkout.session.completed`,
`checkout.session.async_payment_succeeded` / `_failed`,
`checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`,
`customer.subscription.updated` / `.deleted`, `charge.refunded`,
`charge.dispute.created` / `.closed`. (The live endpoint's event list must
be extended in Stripe at launch.)

## 4. Report delivery (revised - no expiry)

### 4.1 Flow

1. Payment verified -> `report_licence` + `report_online` (status
   `pending_delivery`) + `report_deliveries` row (`pending`), atomically.
2. Delivery worker claims the job (`FOR UPDATE SKIP LOCKED`,
   `locked_until`), renders the PDF, stores it in a private bucket,
   records hash / size / pages / template version.
3. When the PDF is stored **and** the online report renders, the delivery
   is `ready`; `delivered_at` is set; entitlements become active.
4. Delivery email: "Your ArcheLoop Report is ready" with a link to the
   report library (login required) and encouragement to download and keep
   a copy. No results, loop names or attachments.
5. Retries with back-off (e.g. 1, 5, 15, 30, 60 min); after the last
   attempt -> `failed`, operator alert, customer sees "We're preparing your
   report" with a support route. A failed or late delivery never shortens
   anything, because nothing expires.

Scheduled backstop (one job, every few minutes): retry due deliveries,
release expired promo reservations, reconcile missed Stripe notifications
(section 9). **No reminder or purge jobs at launch.**

### 4.2 The PDF

- Standalone, professionally formatted, readable offline without an
  account: no links required for comprehension, fonts embedded, images
  embedded, tagged for accessibility, A4.
- Built from a dedicated print document (light theme, cover, contents,
  page numbers, static ArcheLoop Wheel with legend, no screen controls)
  reusing the report components and the stored snapshot; rendered by
  headless Chromium **from HTML passed in-process** (no session cookie, no
  public URL). New dependencies (`puppeteer-core` + a serverless Chromium
  build) need approval. Third-party HTML-to-PDF services are not
  recommended (sensitive content to another processor).
- Version stamp on every page footer / metadata: report ID (short),
  delivery date, `scoring_version`, `content_version`, `template_version`.
- The purchased PDF never changes after delivery. The online view of a
  purchased report renders the same versioned snapshot; methodology changes
  are offered as an optional retake, not silently applied.
- "Personal use" licence notice on the PDF (wording in the policy plan).

### 4.3 Report library and downloads

- `/account/reports`: each purchased report with date, status
  (preparing / ready / problem), "View online", "Download PDF", and a
  standing note recommending a downloaded copy.
- `GET /api/reports/{id}/pdf`: verified session or bearer token -> check
  `report_licence` for that user and report -> 60-second signed storage
  URL, `Cache-Control: no-store`, `Content-Disposition: attachment`.
  Storage paths use random IDs; bucket private; tests assert user A cannot
  fetch user B's report by ID, path or replayed URL.
- Download events: minimal (delivery, user, time) for support and abuse
  detection, retained per the retention schedule.

### 4.4 What the amendment removed (simplification)

| Removed from the earlier proposal | Effect |
| --- | --- |
| 90-day `access_expires_at`, `available_at`-based expiry, extension fields | Fewer columns; no expiry logic in access checks; no expiry UI states |
| 14-day / 3-day reminder emails and their scheduled job | Two email templates, one daily job and ~2/3 of email volume removed |
| Automatic 120-day PDF purge job | No purge job or purge-state handling at launch |
| "Missed the download window" support | Category disappears |
| Report access tied to a clock start | Failed delivery cannot shorten access; simpler fairness rules |

Added instead (from the amendment): report library, self-service account
features, deletion workflow, data export, lost-email recovery, admin tools
with audit log (section 7). Storage now grows without automatic purge
(cost in section 11); retention is governed by the approved schedule and a
future inactivity review rather than an access clock.

## 5. Subscription lifecycle (approved in principle)

| Event | Behaviour |
| --- | --- |
| Creation | `integration` until current period end, only after confirmed payment |
| Renewal (`invoice.paid`) | Extend to the new period end (synced from Stripe) |
| Cancellation | Access until the end of the paid period |
| Failed renewal | 7 days' grace after the paid period ends; grace is granted once per unpaid period - repeated failures do not extend it; then access ends |
| Full refund of a report | Revoke that report's `report_*` entitlements (subject to statutory rights) |
| Subscription refund | Reconcile the refunded period: refunded period removed, remaining paid access kept; no unrelated entitlements touched |
| Partial refund | Normally no change |
| Dispute | Suspend the affected entitlement pending resolution; manual review; restore if won, revoke if lost |
| Delayed payment | Grant only after `async_payment_succeeded` |
| Account deletion | Cancel subscription so no future billing (section 7.4) |

Enforcement runs in **shadow mode first**: entitlements are computed and
compared with today's access; a report lists every user who would gain or
lose access; enforcement needs explicit approval.

## 6. Existing customers (legacy)

- Every existing `paid`, `private_access` and `founding_access` order is
  backfilled (insert-only) as a `legacy_*` entitlement preserving today's
  effective access. Nothing is revoked.
- Historical Integration subscriptions are **not** converted into
  unconditional lifetime access: they get a `legacy_integration`
  entitlement for the transition **and** a reconciled
  `billing_subscriptions` row from Stripe; the shadow report shows where the
  two disagree (e.g. cancelled subscriptions still with access) for your
  decision.
- Existing report and bundle buyers keep viewing all their reports as
  today until reviewed. Offering them a PDF of their existing reports is
  recommended ([DECIDE]).
- Bundle buyers' current permanent Integration access is preserved pending
  your review (promise audit: "first month" everywhere).
- `FOUNDING50` / `FOUNDINGFREE` holders keep access pending your review of
  the read-only audit.

## 7. Self-service account management

| Feature | Approach |
| --- | --- |
| Registration + email verification | Existing Supabase Auth; keep "Confirm email" on |
| Password recovery | Existing; rate-limited |
| Email change | Supabase secure email change (confirmation on **both** old and new address); notify old address |
| Order history | From `archeloop_orders` (+ Stripe receipt links) |
| Report library | Section 4.3 |
| Membership status | From `entitlements` / `billing_subscriptions` |
| Billing management + cancellation | **Stripe Customer Portal** (hosted: payment methods, invoices, cancel at period end) - configuration, not custom code; the portal session is created server-side for the verified user's Stripe customer |
| Privacy requests | Self-service data export (JSON of account, reports, progress, orders) + request form for other rights |
| Account deletion | Section 7.4 |

### 7.1 Stripe customer per user

Create / reuse one Stripe Customer per ArcheLoop user (`stripe_customer_id`
on a profile row) so the portal, order history and deletion can find all
billing objects. Today payment-mode sessions may have no customer.

### 7.2 Lost access to the registered email

Self-service first (password reset, secure email change). If the customer
can no longer receive email at the registered address:

1. Request form from the new address (no account change yet).
2. Verification proportionate to what the account holds: for accounts with
   purchases, match Stripe details (date, amount, card brand + last 4,
   checkout email) - never ask for full card numbers; for free accounts
   with no purchases, no manual recovery (create a new account).
3. Admin tool performs the change with a **72-hour hold**, notice to the
   old address with a cancel link, audit log entry, and two-person review
   for accounts with active memberships [DECIDE].
4. Reports are never moved between accounts except this verified change of
   the owning account's email; no merging of accounts.

### 7.3 Admin tools (exceptional cases)

Server-side, `ADMIN_EMAILS` + re-authentication; actions: view delivery
status, re-run generation, resend delivery email, verified email change,
grant / revoke with reason, start deletion. Every action is written to an
append-only `admin_audit_log` (actor, action, target, reason, time). No
direct table editing for support.

### 7.4 Account deletion (technical)

1. Account settings -> "Delete account": consequences explained (purchased
   reports, online access, assessment results, Integration progress,
   membership), with **optional** download of reports and data export
   (never a condition of deletion).
2. Re-authentication (password or email one-time code) and typed
   confirmation.
3. Active membership: cancelled in Stripe immediately so no future billing
   occurs ([DECIDE] immediate end vs end of paid period; refund of unused
   period per policy).
4. Request enters `pending_deletion` for a short cancellable period
   ([DECIDE], e.g. 7 days), then hard deletion: reports, PDFs (storage),
   deliveries, entitlements, progress, visions, feedback links, auth user.
   Orders and payment records are retained as required (user link replaced
   by a pseudonymous reference); Stripe customer redacted / deleted subject
   to Stripe's own retention.
5. Completed within one month of the request (UK GDPR); confirmation sent.
   Backups expire on their normal cycle; restores replay the deletion log so
   deleted accounts are not resurrected.
6. No restoration promise after hard deletion.

## 8. Preview isolation (unchanged requirements)

- Separate Supabase project and credentials for Preview (primary control).
- `app_environment` marker row per database, readable and writable only by
  the service role; server writes refuse on mismatch or missing marker
  (defence in depth, not a substitute for separate databases).
- Stripe key mode must match the deployment (live only in production).
- On an unverified preview, auth pages and write APIs return 503; client
  sign-up is the browser's only direct write, so the preview's
  `NEXT_PUBLIC_SUPABASE_*` values must point at the preview project.
- Webhook test-mode orders only where the marker says `preview`.

## 9. Monitoring and reconciliation

- Daily: compare Stripe (sessions, invoices, subscriptions, refunds,
  disputes of the last N days) with orders / entitlements; report
  discrepancies; never auto-revoke.
- Alerts: webhook failures / stuck `processing`, Stripe endpoint failure
  emails, delivery failures, unusual promo or download activity.
- Subscription state re-sync for active members.

## 10. Decisions still needed

| Topic | Options |
| --- | --- |
| Purchase model | one report per purchase (recommended) vs per-user report access |
| Retakes | paid report covers one assessment; retake priced / free / bundled? |
| Legacy reports | offer PDFs of existing purchased reports? |
| Deletion with active membership | immediate end vs end of paid period; refund of unused period |
| Pending-deletion window | e.g. 7 days |
| Recovery review | two-person review for memberships? |
| Bundle legacy access | keep permanent vs convert (after promise audit) |
| Minimum online-access period | 12 months approved for planning; legal review pending |

## 11. Effort and running costs (estimates, verify prices)

| Work | Estimate |
| --- | --- |
| Migrations, environment guard, webhook rebuild, legacy backfill, shadow report | 8-12 days |
| Subscription lifecycle + reconciliation | 4-6 days |
| Central entitlements + API, page migration | 3-5 days |
| Promo system + admin (after launch) | 5-7 days |
| Print document design (DESIGN_BIBLE review) | 5-8 days |
| PDF pipeline, queue, retries, storage | 4-6 days |
| Delivery email (provider, template) | 1-2 days (reminders removed) |
| Report library, checkout linked to a report | 3-5 days |
| Self-service: portal, order history, email change, export, deletion | 6-9 days |
| Recovery workflow + admin tools + audit log | 3-5 days |
| Testing (12 loops PDF visual checks, cross-user access, concurrency, lifecycle with Stripe Test Clocks) | 5-8 days |

Versus the 90-day proposal: about 4-7 days fewer in report delivery
(no expiry, reminders, extensions or purge), offset by about 9-14 days of
account self-service that the amendment adds.

Running costs: PDF generation a fraction of a penny each (about 1.5 GB for
about 10 s); storage about 1-3 MB per PDF with no automatic purge (10,000
reports about 20 GB, within Supabase Pro's included storage); one email per
purchase plus account emails; Stripe Customer Portal has no separate fee.
Each new provider needs a data processing agreement and a privacy-notice
entry.

## 12. Mobile app compatibility

- Same entitlements API and report library endpoints; identity from the
  verified token only; the app downloads the same PDF and may keep it on
  the device.
- Store purchases (App Store / Google Play) verified server-side and
  written as `source = apple / google` entitlements; account linking via
  the ArcheLoop user ID (`appAccountToken` / obfuscated account ID).
- In-app digital purchases will likely need store billing; whether web
  purchases can be honoured or linked to in-app depends on current store
  rules per region - confirm before mobile launch.
- Cancelling or managing a store subscription happens in the store; the app
  links to it.

## 13. Test plan

- Unit: entitlement rules, lifecycle transitions (grace once per period),
  promo eligibility, environment checks.
- Database (preview project): 50 concurrent redemptions vs limit 10 -> 10;
  the same Stripe event 5x concurrently -> one order; a `processing` event
  whose worker died is reclaimed after `locked_until`; duplicate delivery
  jobs impossible.
- Route tests (extend `scripts/stripe-webhook-e2e.mjs`): delayed payments,
  refunds, disputes, expired sessions, DB failure -> 500 -> retry succeeds.
- Stripe test mode with Test Clocks: renewal, failed renewal + grace,
  cancellation at period end, refund reconciliation.
- PDF: all 12 primary loops x representative profiles; text contrast,
  wheel legibility, page breaks, embedded fonts, tagged PDF, offline
  opening; no screen controls.
- Security: cross-user report / PDF / signed-URL access; mobile API ignores
  supplied user IDs; admin actions require re-authentication and are
  logged.
- Deletion: subscription cancelled, storage objects gone, orders retained
  pseudonymously, auth user removed, export not required.
- Regression: tracking suites, scoring, conversion, privacy, webhook tests.

---

## Appendix A - draft migrations (UNTESTED, do not run)

```sql
-- 0. Environment marker (defence in depth)
create table public.app_environment (
  id boolean primary key default true check (id),
  environment text not null check (environment in ('production','preview'))
);
alter table public.app_environment enable row level security;
revoke all on public.app_environment from anon, authenticated;

-- 1. Stripe event log
create table public.stripe_events (
  id text primary key,                       -- Stripe event id
  type text not null,
  livemode boolean not null,
  stripe_created timestamptz not null,
  status text not null check (status in ('processing','processed','failed','ignored')),
  attempts int not null default 1,
  locked_until timestamptz,
  last_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- 2. Entitlements
create table public.entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('report_licence','report_online','integration',
                                     'legacy_report','legacy_integration')),
  report_id uuid references public.archeloop_reports(id) on delete cascade,
  source text not null check (source in ('stripe','apple','google','promo','admin','legacy')),
  source_ref text not null,
  status text not null check (status in ('pending_delivery','active','grace','expired',
                                         'revoked','refunded','suspended')),
  starts_at timestamptz,
  ends_at timestamptz,                       -- null = no scheduled end
  grace_until timestamptz,
  min_guaranteed_until timestamptz,          -- contractual minimum, if adopted
  revoke_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, source_ref, kind)
);
create index on public.entitlements (user_id);

-- 3. Provider subscriptions
create table public.billing_subscriptions (
  provider text not null check (provider in ('stripe','apple','google')),
  provider_subscription_id text not null,
  user_id uuid references auth.users(id) on delete set null,
  status text not null,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  grace_used_for_period_end timestamptz,     -- grace granted once per unpaid period
  last_synced_at timestamptz not null default now(),
  primary key (provider, provider_subscription_id)
);

-- 4. Report deliveries (no expiry fields)
create table public.report_deliveries (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.archeloop_reports(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  entitlement_id uuid not null references public.entitlements(id) on delete cascade,
  status text not null check (status in ('pending','generating','ready','failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,
  last_error text,
  template_version text, scoring_version text, content_version text,
  pdf_path text, pdf_sha256 text, pdf_bytes int, page_count int,
  generated_at timestamptz, delivered_at timestamptz,
  delivery_email_sent_at timestamptz,
  download_count int not null default 0, last_downloaded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (report_id, entitlement_id)
);

-- 5. Promotional codes (keyed hash: HMAC-SHA256 with a server secret)
create table public.promo_codes (
  id uuid primary key default gen_random_uuid(),
  code_hmac text not null unique,
  label text not null,                       -- internal name, never the code
  kind text not null check (kind in ('percent','fixed','complimentary')),
  percent_off numeric check (percent_off > 0 and percent_off <= 100),
  amount_off_minor int check (amount_off_minor > 0),
  currency text default 'gbp',
  eligible_products text[] not null,
  starts_at timestamptz, expires_at timestamptz,
  max_redemptions int, per_user_limit int not null default 1,
  enabled boolean not null default false,
  stripe_coupon_id text,
  complimentary_duration interval,
  created_at timestamptz not null default now()
);
create table public.promo_redemptions (
  id uuid primary key default gen_random_uuid(),
  promo_code_id uuid not null references public.promo_codes(id),
  user_id uuid references auth.users(id) on delete set null,
  product text not null,
  status text not null check (status in ('reserved','completed','released')),
  checkout_session_id text unique,
  reserved_until timestamptz,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- 6. Orders: additive columns; unique index only after duplicates are resolved
alter table public.archeloop_orders
  add column if not exists livemode boolean,
  add column if not exists stripe_event_id text,
  add column if not exists promo_redemption_id uuid,
  add column if not exists report_id uuid;
-- create unique index concurrently archeloop_orders_session_uq
--   on public.archeloop_orders (stripe_session_id) where stripe_session_id is not null;

-- 7. Reports: version stamps
alter table public.archeloop_reports
  add column if not exists content_version text,
  add column if not exists report_data_sha256 text;

-- 8. Admin audit log (append-only)
create table public.admin_audit_log (
  id bigserial primary key,
  actor_user_id uuid not null,
  action text not null,
  target text not null,
  reason text not null,
  created_at timestamptz not null default now()
);

-- RLS on and no client access for every new table:
--   alter table ... enable row level security;
--   revoke all on ... from anon, authenticated;

-- Event claim with recovery of crashed processing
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
  if r.status in ('processed','ignored') then return 'done'; end if;
  if r.status = 'failed' or (r.status = 'processing' and r.locked_until < now()) then
    update stripe_events set status = 'processing', attempts = attempts + 1,
           locked_until = now() + interval '5 minutes', last_error = null
     where id = p_id;
    return 'claimed';
  end if;
  return 'busy';                               -- caller returns 409; Stripe retries
end $$;

-- Promo redemption: row lock prevents concurrent over-redemption
create or replace function public.redeem_promo(
  p_code_hmac text, p_user uuid, p_product text, p_hold interval default interval '35 minutes')
returns uuid language plpgsql security definer set search_path = public as $$
declare c public.promo_codes; v_total int; v_user int; v_id uuid;
begin
  select * into c from promo_codes where code_hmac = p_code_hmac for update;
  if not found or not c.enabled
     or (c.starts_at is not null and now() < c.starts_at)
     or (c.expires_at is not null and now() >= c.expires_at)
     or not (p_product = any (c.eligible_products)) then
    return null;                               -- caller shows a generic message
  end if;
  select count(*) into v_total from promo_redemptions
   where promo_code_id = c.id
     and (status = 'completed' or (status = 'reserved' and reserved_until > now()));
  select count(*) into v_user from promo_redemptions
   where promo_code_id = c.id and user_id = p_user
     and (status = 'completed' or (status = 'reserved' and reserved_until > now()));
  if (c.max_redemptions is not null and v_total >= c.max_redemptions)
     or v_user >= c.per_user_limit then
    return null;
  end if;
  insert into promo_redemptions (promo_code_id, user_id, product, status, reserved_until)
  values (c.id, p_user, p_product,
          case when c.kind = 'complimentary' then 'completed' else 'reserved' end,
          case when c.kind = 'complimentary' then null else now() + p_hold end)
  returning id into v_id;
  -- complimentary: the entitlement insert happens in this same transaction
  -- (separate function call inside the same transaction in the final version)
  return v_id;
end $$;

-- Expired reservations are ignored by the counts above even if Stripe's
-- checkout.session.expired never arrives; a backstop job marks them released.

revoke all on function public.claim_stripe_event(text,text,boolean,timestamptz) from public, anon, authenticated;
revoke all on function public.redeem_promo(text,uuid,text,interval) from public, anon, authenticated;
grant execute on function public.claim_stripe_event(text,text,boolean,timestamptz) to service_role;
grant execute on function public.redeem_promo(text,uuid,text,interval) to service_role;
```

Notes: checkout sessions with a reserved promo are created with
`expires_at` = 30 minutes, shorter than the reservation; promo codes are
looked up by HMAC (secret in a server-only environment variable), rate
limited per user and IP, and every failure returns the same generic
message.

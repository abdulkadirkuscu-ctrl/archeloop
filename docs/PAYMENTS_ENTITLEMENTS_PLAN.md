# Payments, entitlements and report delivery - technical plan

Status: **mostly plan.** Phase 1 payment integrity is **implemented
locally and mock-tested only** on branch `phase1/payment-integrity`
(section 3.6) - not merged, not deployed, no real-database test. Database
migrations wait for the separate Supabase preview project and explicit
approval; access enforcement waits for a shadow-mode review and explicit
approval. Owner, complimentary and promotional access (section 14) are
**design only**. Draft SQL in Appendix A and in
`supabase/migrations_draft/` is untested and unexecuted.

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
| Promotional codes | None (all retired by the hotfix) | Paid discounts as Stripe promotion codes; complimentary access as audited Supabase grants / invitations (section 14) |
| Owner access | Server-side `owner` entitlement for the owner's verified user ID (section 14.1) | - |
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
  `legacy`, `owner`. Only `stripe` / `apple` / `google` rows correspond to
  revenue (section 14.6).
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

### 3.6 Phase 1 implementation status (branch `phase1/payment-integrity`)

Based on `feature/google-ads-conversion-tracking` @ `11e9a61` (it contains
the test-mode gate). The checkout route is **not** touched, so PR #1 merges
independently.

| Item | Where | Evidence level |
| --- | --- | --- |
| Verification before any order: session `complete` + `paid`, catalogue product, mode, GBP, exact amount, UUID user, livemode agrees with the event | `lib/payments/verify.ts`, `catalog.ts` | Mock-tested (unit + route) |
| Delayed payments: `completed` + `unpaid` grants nothing; `async_payment_succeeded` grants once; `_failed` never | `processor.ts` | Mock-tested |
| No duplicate orders on redelivery or a second event for the same session | `processor.ts` (legacy lookup), `apply_checkout_payment` (advisory lock) | Mock-tested; SQL **unexecuted** |
| Database error -> HTTP 500 so Stripe retries (today: silently 200, order lost) | `processor.ts` | Mock-tested (route) |
| Event claim / reclaim / 409 busy / failed -> retry | `processor.ts`, `claim_stripe_event` | Mock-tested against an in-memory model; SQL unexecuted |
| Atomic order + entitlements | `apply_checkout_payment` | Modelled in memory only; needs a real-database test |
| Lifecycle: renewal, cancellation at period end, failed payment with one 7-day grace per unpaid period, out-of-order events (state re-read from Stripe), refunds (full revokes, partial retains), disputes (suspend / restore / revoke; a sync never lifts a suspension) | `lifecycle.ts`, `processor.ts`, `apply_subscription_state` | Mock-tested; **shadow mode only** |
| Stripe customer mapping: customer already linked to another user is alerted; subscription without a known user is alerted, not guessed | `processor.ts`, SQL | Mock-tested |
| Alerts with a fixed `[payments-alert]` log prefix | `store.ts` | Mock-tested; no delivery channel yet (needs alerting set-up) |
| Shadow comparison (legacy vs ledger; `would_lose` flags) and reconciliation (paid without order, orphan, duplicate, mismatch) | `shadow.ts`, `reconcile.ts` | Pure functions, synthetic tests; no runner yet (needs a restricted Stripe key and approval) |
| Draft migration | `supabase/migrations_draft/20261222_phase1_payment_integrity.sql` | **Unexecuted**, untested SQL |

Modes, set by `PAYMENTS_LEDGER`:

- unset / anything else = **legacy** (default): only today's
  `archeloop_orders` row, same columns and values as now; lifecycle,
  refund and dispute events change nothing (existing access preserved).
  Needs no schema change.
- `shadow`: additionally the event log, ledger entitlements and
  subscription state. Requires the migration; if it is missing every event
  fails loudly (500), never silently. **No page reads the ledger.**
- Enforcement (pages reading `entitlements`): **not implemented**; needs
  the shadow review and separate approval.

Not in Phase 1: the report-specific commercial model, PDF, promotions,
owner / complimentary grants, Customer Portal, checkout disclosures,
`checkout.session.expired` (nothing to release until promotions exist).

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

#### 4.2.1 Proof of concept plan (no dependencies until approved)

PDFs are **not advertised or promised** until this passes and the
production pipeline is reliable.

1. **Print document, locally, no new packages**: a server-rendered print
   view for one report built from a stored snapshot, light theme, no cookie
   banner or other fixed elements (the earlier hang), no screen controls.
   Render it with the locally installed Chrome over the DevTools protocol
   (as the existing test harnesses do) using synthetic report data only.
2. **Measure** for 3-4 different primary loops: page count, file size,
   render time, text selectable, fonts embedded, headings and wheel labels
   legible, page breaks clean, contrast.
3. **Choose the production renderer** (needs dependency approval):
   `puppeteer-core` + a serverless Chromium build on a Vercel function
   (recommended; check function size and memory limits [VERIFY]) vs a
   non-browser renderer (`@react-pdf/renderer`: no Chromium, but the layout
   is rebuilt separately) vs an external service (another processor of
   sensitive content - not recommended).
4. **Owner review** of sample PDFs against DESIGN_BIBLE / COPY_GUIDE.

Acceptance: all 12 primary loops render; under about 3 MB and 15 s each;
tagged PDF with embedded fonts; opens offline; owner sign-off. Effort:
steps 1-2 about 3-4 days (most of it the print design), step 3 about 1
day.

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

### 6.1 Production database audit results (read-only, run by the owner, 23 Dec)

Aggregates only; nothing was modified. Production is PostgreSQL 17.6.

**Extensions (P1)**: `pg_stat_statements` 1.11, `pgcrypto` 1.3,
`uuid-ossp` 1.1 (all in `extensions`), `plpgsql` 1.0, `supabase_vault`
0.3.1. **Triggers (P2)**: no `auth` triggers; 11 Supabase-managed storage
triggers (13 trigger-event entries) - compare with the preview, do not
recreate by hand. **Storage (P3)**: no buckets, no storage policies.

**`archeloop_orders` (A1, A2)**: `id` uuid PK default `gen_random_uuid()`;
`product` text not null; `email`, `access_code` text; `amount_due` numeric
default `0` (pounds, not pence); `status` text default `founding_access`;
`created_at` timestamptz default `now()`; `user_id` uuid FK `auth.users(id)`
`ON DELETE SET NULL`; `stripe_session_id`, `stripe_customer_id`,
`stripe_subscription_id` text; `paid_at` timestamptz. Indexes: primary key,
non-unique `user_id`, non-unique `stripe_session_id`. No unique session
index; no `product` / `status` check constraints.

**Duplicates (A3)**: 0 duplicate session groups. Repeat immediately before
any approved production migration.

**Historical access (A4, A5)**: 22 rows, all with NULL `stripe_session_id`.

| Status | Product | Code | Rows | Linked | Unlinked |
| --- | --- | --- | --- | --- | --- |
| founding_access | bundle | FOUNDING50 | 11 | 1 | 10 |
| founding_access | bundle | FOUNDINGFREE | 1 | 0 | 1 |
| founding_access | integration | FOUNDING50 | 3 | 0 | 3 |
| founding_access | report | FOUNDING50 | 1 | 0 | 1 |
| private_access | bundle | FOUNDING50 | 5 | 5 (4 users) | 0 |
| private_access | integration | FOUNDING50 | 1 | 1 | 0 |

Totals: 16 founding, 6 private; 7 linked, 15 unlinked (row counts, not
distinct customers). From the code history: the June 2026 flow (`2c600ee`)
inserted `founding_access` rows with an email **typed into the form and
never verified** and no `user_id`; the later flow required sign-in and
inserted `private_access` rows with `user_id`. Today's access checks match
on `user_id`, so the 15 unlinked rows currently give no one access.

**Paid orders (A6)**: 1 paid order, consistent (user, session, product,
amount present) except a non-standard price: bundle at **£39** vs £29
today. **Historical pricing explanation, not a verified payment**: the
bundle was £39 in checkout until commit `708a48f` (13 Jul 2026), which
plausibly explains the amount. Independent Stripe reconciliation (6.3) is
outstanding. Its amount, status, ownership and associated access are not
changed.

All 23 historical rows (22 founding / private access, 1 paid bundle) are
preserved as they are.

**Size (A7)**: 23 rows, 64 kB (the concurrent index build is trivial).

**Implications for the draft migrations (reviewed against this schema)**:

- `_01`: the partial unique index (`where stripe_session_id is not null`)
  leaves the 22 historical NULL rows untouched and supported. The existing
  non-unique session index stays (not dropped). Column names and types in
  `resolve_payment_review` match A1; amounts are written as pounds
  (`minor / 100.0`) and compared with `round(amount_due * 100)`. Every new
  order explicitly sets `status = 'paid'` and the amount, so the legacy
  defaults are never relied on.
- `_02`: adds new columns with `add column if not exists`; inserts set
  every value explicitly. The legacy backfill must skip rows without
  `user_id` (reported, never linked by email).
- Comparisons treat the historical £39 order as a valid order: reconciliation
  compares an order with **its own** Stripe session, never with today's
  catalogue price.

### 6.2 Legacy defaults and future order validation (design, no SQL executed)

The defaults `status = 'founding_access'` and `amount_due = 0` mean an
insert that omits them silently creates a free access row. Dropping the
defaults alone is **not** enough: both columns are nullable, so an
incomplete insert would then store NULLs instead of failing.

**Every order-writing path (reviewed 23 Dec)**:

| Branch | Path | Writes |
| --- | --- | --- |
| `main` (production) | `app/api/stripe-webhook/route.ts` | `status 'paid'`, amount from Stripe |
| `release/payment-integrity` | `lib/payments/supabaseStore.ts` `insertPaidOrder` | same, all columns explicit |
| `release/payment-integrity` | `_01` `resolve_payment_review` (grant) | same, all columns explicit |
| `release/payment-integrity` | `_02` `apply_checkout_payment` (shadow) | same + ledger columns |
| `feature/google-ads-conversion-tracking` | `app/api/checkout/route.ts` | **pre-hotfix code: inserts `private_access` rows for codes** - must never be merged over main's checkout |
| any | Supabase dashboard / SQL editor | manual, unconstrained today |
| docs | `docs/PREVIEW_DATABASE.md` seed step | suggests a £0 `paid` row on the preview - to be replaced by entitlements / test-mode checkout |

No path updates or deletes order rows; the only update is the foreign key's
`ON DELETE SET NULL` on `user_id`.

**Proposed design (later, separately approved migration)**:

1. **New orders are Stripe payments only.** A `BEFORE INSERT` trigger
   rejects any new row unless `status = 'paid'` and `user_id`,
   `stripe_session_id`, `product`, `amount_due > 0` and `paid_at` are all
   present and `product in ('report', 'bundle', 'integration')`. The legacy
   statuses (`founding_access`, `private_access`) cannot be inserted any
   more - complimentary, owner and legacy access are **entitlements**
   (plan 14.3), never order rows, so no £0 or fake paid orders.
2. **Historical rows are immutable.** A `BEFORE UPDATE` trigger rejects
   changes to `status`, `product`, `amount_due`, `stripe_session_id`,
   `access_code` and `email`, and allows `user_id` to change only to NULL
   (the account-deletion foreign key action). `DELETE` is refused except by
   an explicitly approved, audited procedure.
3. **Defaults removed** (`status`, `amount_due`) so that, together with the
   insert trigger, an incomplete insert fails rather than storing NULLs.
4. **Why triggers rather than `NOT VALID` checks**: a `NOT VALID` check is
   still enforced on every later insert **and update** of every row, so a
   check strict enough for new rows would also block legitimate updates of
   historical rows (including the `SET NULL` on account deletion) and could
   never be validated. Triggers apply the strict rule to inserts only and a
   preservation rule to updates.
5. **Existing NULLs**: rows are not changed. Owner's read-only aggregate
   (23 Dec): 0 NULL `status`, 0 NULL `amount_due`; statuses
   `founding_access`, `paid`, `private_access`; products `bundle`,
   `integration`, `report`. Repeat immediately before the migration.
6. **Application validation**: the insert helper validates the same rules
   before writing (fail closed with an alert); tests cover each rejected
   case and the deletion path.

**Retention note**: `ON DELETE SET NULL` keeps an order (and its `email`)
after account deletion. Keep for financial records, but decide the
retention period and whether `email` is minimised then (policy plan 7)
[DECIDE with adviser].

### 6.3 Unlinked legacy records - recovery process (design)

Approved in principle (23 Dec); no entitlement is granted yet. Requirements:
verified account identity; independent evidence; no automatic email
matching; atomic single-claim protection per historical order (unique
`source_ref`); audited approvals **and** refusals; minimum personal data in
the claim record (account ID, order ID, decision, reason category); no
change to historical orders; no fake paid orders or advertising
conversions; no reactivation of `FOUNDING50` / `FOUNDINGFREE`.

For the 15 unlinked rows: no automatic linking, and never on email alone
(the stored email was unverified). On a customer request:

1. The customer signs in to a verified account.
2. The owner checks independent evidence (e.g. original correspondence,
   the date and code used, payment or sign-up records) and records the
   decision and reason.
3. Access is granted by an audited, idempotent server function as a
   `legacy` entitlement whose `source_ref` is the historical order `id`;
   the historical row itself is not edited. One historical row can be
   claimed once.
4. Neither retired code is reactivated; refused claims are logged too.

**Read-only Stripe check of the £39 bundle (owner, dashboard only)**: in the
**live** Stripe dashboard search the order's `stripe_session_id` and record:
mode (live/test), payment status, amount and currency charged, line item
(product name and price), any promotion or discount, date, refunds,
disputes, and the customer ID (compare with the order's
`stripe_customer_id`). No change in Stripe or the database; the outcome
(matches / does not match) is recorded here.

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

### 8.1 Creating the preview Supabase project (owner, dashboard steps)

Nothing below touches production except **reading** its schema. No
production data, auth users or secrets are copied; keys are pasted only
into the Supabase and Vercel dashboards, never into chat, files or the
repository.

1. **Create the project** - supabase.com/dashboard -> New project. Same
   organisation; name `archeloop-preview`; same region as production
   (Project Settings -> General shows it); generate a strong database
   password and keep it in a password manager. The Free plan is enough for
   testing (free projects pause after about a week of inactivity - resume
   from the dashboard) [VERIFY current plan limits].
2. **Copy the schema only** - the dashboard cannot clone a schema, so one
   local command is needed: `pg_dump --schema-only --schema=public` (or
   `supabase db dump`) against production's connection string
   (Project Settings -> Database -> Connection string), exactly as in
   `docs/PREVIEW_DATABASE.md` section 2 (password entered at a masked
   prompt, nothing saved). Open the preview project's **SQL Editor**, paste
   the file and run it. **Schema only - no `--data`.**
3. **Check tables and row-level security** - in the preview SQL Editor run
   the queries in `PREVIEW_DATABASE.md` sections 3 and 4; every table must
   show `rowsecurity = true` and the same policies as production.
4. **Auth settings** (Authentication):
   - Sign In / Providers -> Email: confirm email on; secure email change on.
   - URL Configuration -> Site URL = the branch preview alias; Redirect URLs
     add `https://archeloop-git-<branch>-abdulkadirkuscu-ctrls-projects.vercel.app/**`
     and `http://localhost:3000/**`.
   - Emails -> Templates: copy the production templates (they use
     `token_hash` links to `/auth/confirm`).
   - Built-in email sending is rate limited and meant for testing only; for
     preview that is acceptable [VERIFY current limit].
5. **Test users** - Authentication -> Users -> Add user, with addresses you
   control (for example plus-addressing). Never production users.
6. **Keys** - Project Settings -> API: the project URL, the anon /
   publishable key and the service-role / secret key. Paste them only into
   Vercel (step 7).
7. **Vercel** - Project -> Settings -> Environment Variables -> add, with
   environment **Preview** and the branch set (never "Production"):
   `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY` (preview project), `STRIPE_SECRET_KEY`
   (**test** key), `STRIPE_WEBHOOK_SECRET` (test endpoint, step 9),
   `STRIPE_TEST_ORDERS_SUPABASE_URL` (= the preview project URL),
   `NEXT_PUBLIC_SITE_URL` (the branch alias). `PAYMENTS_LEDGER=shadow`
   **only after** the approved migration has been run on the preview
   project. Redeploy the branch. Vercel Authentication stays on.
8. **Migration (after approval only)** - preview SQL Editor: run the
   preflight block of the draft migration, review, then the migration; then
   `insert into app_environment (environment) values ('preview');`.
9. **Webhooks** - Vercel Authentication blocks Stripe's calls to a
   protected preview. Recommended: Stripe CLI (`stripe listen
   --forward-to localhost:3000/api/stripe-webhook`) with a local server
   using the preview project's values from an untracked `.env.local`.
   A test-mode endpoint on the preview URL would need Vercel's automation
   bypass secret in the endpoint URL (stored in Stripe) - only with
   approval.
10. **Isolation check** - make one test-mode purchase on preview; confirm
    the order appears in the **preview** project and that production's
    order count is unchanged (Table Editor, read only).

### 8.2 Preview project verification (owner, read-only, 23 Dec)

`archeloop-preview` (`xnfbujsinkdresbrlete`). Earlier identical results
came from selecting the wrong project; these are from the real preview.

| | Production | Preview |
| --- | --- | --- |
| PostgreSQL | 17.6, aarch64 | 17.12, x86_64 |
| `supabase_vault` | 0.3.1 | 0.3.2 |
| `pg_stat_statements` / `pgcrypto` / `plpgsql` / `uuid-ossp` | 1.11 / 1.3 / 1.0 / 1.1 | same |
| Storage triggers (entries / distinct) | 13 / 11 | 13 / 11 (definitions not yet compared) |
| Auth triggers | 0 | 0 |
| Public tables / auth users / buckets / objects | - | 0 / 0 / 0 / 0 |

Neither environment is upgraded or downgraded. The application does not
use Vault (no references in `main` or the release branch) and the export
excludes the `vault` schema, so the Vault version difference does not
affect the transfer.

**Preview default privileges (`pg_default_acl`, `public` schema)**:
postgres-owned tables give `anon`, `authenticated` and `service_role`
only `Dxtm` (TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) - the "automatic API
grants disabled" setting; supabase_admin-owned objects keep full defaults.
Findings for review (no change made):

- **TRUNCATE is not subject to RLS.** The browser never queries tables
  (server uses the service role), so `anon` and `authenticated` need **no**
  table privileges at all; leftover `Dxtm` should be revoked on
  application tables after import (separate approval).
- `service_role` gets **no** `SELECT/INSERT/UPDATE/DELETE` by default here,
  so the app needs explicit, minimal grants on its 7 tables.
- `pg_default_acl` is not the effective picture: effective rights also come
  from `PUBLIC` grants, role membership and object ownership; verify with
  `has_table_privilege` / `has_function_privilege` after import.
- A dump **with** privileges would replay production's grants (Supabase
  default: likely full rights for `anon` / `authenticated`) and its
  `ALTER DEFAULT PRIVILEGES`, which could undo the preview's safer default.

**Event triggers**: seven enabled, including `ensure_rls`
(`ddl_command_end`; `CREATE TABLE`, `CREATE TABLE AS`, `SELECT INTO`;
function `public.rls_auto_enable`). Tables created by the import get RLS
automatically; the dump also enables it explicitly. `public.rls_auto_enable`
is a preview object in `public`: if the production dump also contains a
function of that name, the import stops (single transaction) and that
definition is removed from the import file - the preview's function and
trigger are never overwritten or disabled.

### 8.3 Schema transfer procedure (completed 23 Dec; each step was approved separately)

Steps 0-3 below are the procedure as approved. Steps 4-6 are the original
sketches; the executed versions were stricter and are summarised in
"Executed import and results" at the end of this section.

Files stay in `C:\Users\abkus\archeloop-schema` (outside the repository and
OneDrive). Client: PostgreSQL 17.12 in
`%LOCALAPPDATA%\Programs\PostgreSQLClient\17.12`. Local checks on 23 Dec:
no `PG*` environment variables, no `pgpass.conf`, no `pg_service.conf`.

**Step 0 - certificates.** Download each project's CA certificate
(Database Settings -> SSL Configuration) into the folder above as
`prod-ca.crt` and `preview-ca.crt`. Endpoint: the **session pooler**
(IPv4; the direct host is IPv6-only); whether it presents a chain that
verifies against the downloaded certificate is established in step 1. If it
does not, stop - no fallback to `require`; the alternative is the direct
endpoint over IPv6, decided separately.

**Common settings** (parameters in the connection string, not the
environment, so nothing else can supply a password or TLS mode):

```powershell
$bin = "$env:LOCALAPPDATA\Programs\PostgreSQLClient\17.12"
$dir = "C:/Users/abkus/archeloop-schema"   # forward slashes: libpq treats a backslash in a connection string as an escape
$noPass = "$dir/no-such-passfile"          # guarantees no password file is read
function New-ConnString($pgHost, $pgUser, $ca) {
  "host=$pgHost port=5432 dbname=postgres user=$pgUser sslmode=verify-full sslrootcert=$ca passfile=$noPass connect_timeout=10"
}
```

**Step 1 - credential-free TLS check (approval required; one per project).**

```powershell
Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$emptyFile = "$dir/empty.sql"; Set-Content -Path $emptyFile -Value "" -NoNewline
& "$bin\psql.exe" -w --no-psqlrc -d (New-ConnString "aws-1-eu-west-1.pooler.supabase.com" "postgres.xnfbujsinkdresbrlete" "$dir/preview-ca.crt") -f $emptyFile   # empty file: no SQL is sent even if a connection unexpectedly succeeds
```

Expected: `fe_sendauth: no password supplied` (TLS verified, then no
password offered). Any certificate or hostname error: stop. This proves
the TLS chain only - **not** isolation, and it does not authorise export.

**Result (23 Dec, run with approval)**: both certificate files are the
same self-signed CA (`Supabase Root 2021 CA`, CA:TRUE, valid 2021-04-28 to
2031-04-26, SHA-256 `80:70:25:AD:…:E6:CA:FA`). With `verify-full`, no
`PG*` variables, a nonexistent `passfile`, `-w`, `--no-psqlrc`, an empty
input file and a 10 s timeout, **production**
(`aws-0-eu-west-1.pooler.supabase.com`, 34.241.16.247) and **preview**
(`aws-1-eu-west-1.pooler.supabase.com`, 54.247.26.119) both returned
`fe_sendauth: no password supplied` in about 1 s: certificate chain and
host name verified, then authentication required; no session opened, no
SQL sent. **This establishes only that each pooler presents a valid
certificate for its host name. It does not establish authenticated
database identity (which project a login reaches) or environment
isolation**; those are checked separately after login (identity checks
before export, empty-target guard before import, isolation checklist). A first attempt failed locally before any TLS handshake because
backslashes in the certificate path were treated as escapes (fixed above).

**Step 2 - production export, read-only (approval required).** Two
schema-only dumps: one **with** privileges, for review only; one **without**
privileges or ownership, for import.

```powershell
$cs = New-ConnString "aws-0-eu-west-1.pooler.supabase.com" "postgres.dkuizvfxrmjrrnyrragh" "$dir/prod-ca.crt"
$env:PGPASSWORD = Read-Host -MaskInput "PRODUCTION database password"
try {
  & "$bin\pg_dump.exe" -d $cs --schema-only --schema=public --no-owner --no-publications --no-subscriptions --file "$dir/prod-schema-review.sql"
  & "$bin\pg_dump.exe" -d $cs --schema-only --schema=public --no-owner --no-privileges --no-publications --no-subscriptions --file "$dir/prod-schema-import.sql"
} finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
```

`--schema-only` and `--schema=public` exclude all rows, `auth.users`,
storage objects and the `vault` schema. The password is read by a masked
prompt (not stored in history) and removed even on failure.

**Step 3 - review (local, no connection).** Line-number-only scan of both
files for: `COPY`, `INSERT`, `postgres(ql)?://`, `password`, `secret`,
`sk_live`, `sk_test`, `whsec_`, `eyJ`, `supabase\.co`, `https?://`,
`pg_net`, `net\.http`, `dblink`, `lo_import`, `PROGRAM`, email addresses,
hardcoded UUIDs, `SECURITY DEFINER`, functions without `search_path`,
`ALTER DEFAULT PRIVILEGES`, `CREATE SCHEMA`, `rls_auto_enable`, and every
`GRANT`/`REVOKE` (review file). Each hit is inspected locally; findings are
reported by line type, never by content. Production grants and policies are
reviewed as findings, not copied on trust.

**Step 4 - minimal grants file (written after step 3, reviewed by owner).**
`preview-grants.sql`: `SELECT, INSERT, UPDATE, DELETE` (and sequence
`USAGE, SELECT` if any) on the 7 application tables to `service_role`
only; revoke the leftover `Dxtm` from `anon` / `authenticated` on those
tables; `EXECUTE` on application functions to `service_role` only.

**Step 5 - import into the preview (approval required).** The guard aborts
unless the target has no public tables and no auth users; production has
both, so it can never pass there.

```sql
-- import-guard.sql
select (select count(*) from information_schema.tables where table_schema = 'public') = 0
   and (select count(*) from auth.users) = 0 as is_empty_preview \gset
\if :is_empty_preview
  \i prod-schema-import.sql
  \i preview-grants.sql
\else
  \echo 'ABORT: target is not the empty preview project'
  \quit
\endif
```

```powershell
$cs = New-ConnString "aws-1-eu-west-1.pooler.supabase.com" "postgres.xnfbujsinkdresbrlete" "$dir/preview-ca.crt"
$env:PGPASSWORD = Read-Host -MaskInput "PREVIEW database password"
try {
  Push-Location $dir
  & "$bin\psql.exe" -d $cs --set ON_ERROR_STOP=1 --single-transaction --file import-guard.sql
} finally { Pop-Location; Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
```

**Step 6 - verify (preview SQL editor, read-only).** RLS on every
application table; policies as reviewed; for each application table
`has_table_privilege('anon' | 'authenticated', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`
all false and `service_role` true for the four DML rights; function
`EXECUTE` limited as intended; Data API with the anon key returns nothing
for the application tables; storage trigger definitions compared with
production; then a schema-only dump of the preview compared with
`prod-schema-import.sql`. Cross-account isolation is tested through the
app with two synthetic users. Files are deleted after verification.

**Executed import and results (23 Dec, run by the owner in their own
terminal; SQL, runner and snapshot files kept outside the repository,
integrity-pinned by SHA-256).**

- Import file: the production schema-only dump without privileges, minus
  `CREATE SCHEMA public`, its comment and the production
  `rls_auto_enable` function (the preview keeps its own). Grants file:
  `REVOKE ALL` on the 7 tables from `PUBLIC`, `anon`, `authenticated`,
  `service_role`, then only the `service_role` privileges the code uses
  (LAUNCH_READINESS, "Preview least-privilege architecture"). This replaces
  the broader step 4 sketch (no DELETE, no UPDATE except
  `integrated_visions`).
- Runner: preview endpoint and `verify-full` enforced, production
  identifiers refused, hidden password prompt, credential cleared in
  `finally`, 180 s watchdog. One transaction: a fail-closed guard (exact
  server version, architecture, extensions, empty `public` schema, no
  users / buckets / files / payment objects, `ensure_rls` bound to the
  preview's `rls_auto_enable`), then import, grants and assertions; COMMIT
  only with an explicit `-Commit` switch, otherwise ROLLBACK. Independent
  read-only snapshots before and after every run.
- **Rehearsals**: first attempt failed safely in the guard
  (`text || "char"` ambiguity; fixed with explicit casts; nothing
  created). **Two rollback-only rehearsals passed**; each pair of
  snapshots byte-identical.
- **Permanent import committed**: guard and every assertion passed, then
  COMMIT. Post-commit snapshot: server version, extensions, preview RLS
  function, event triggers, default privileges, users, buckets and files
  unchanged; changes limited to 19 relations (7 tables, 12 indexes), their
  14 automatic row and array types, and 10 policies. **Post-commit
  verification passed in a new read-only session**: 7 tables with the
  audited column counts, all empty, RLS on; 12 indexes; 4 foreign keys to
  `auth.users` with the production delete rules (activations and visions
  cascade, orders set null, reports no action); 10 policies, all
  `authenticated`; `anon` / `authenticated` / `PUBLIC` hold none of the 8
  table privileges (inherited included); `service_role` holds exactly the
  approved set; no API role is a member of `service_role` or `postgres`;
  no other `public` functions; no payment-integrity tables.
- **No production rows, users, storage objects or secrets were copied.**
  Production was not modified.
- **Outstanding**: preview default privileges still grant API roles
  TRUNCATE / REFERENCES / TRIGGER / MAINTAIN on future `postgres`-owned
  tables; every new table needs explicit `REVOKE` plus minimal `GRANT`.
  Step 6 items not covered above are in 8.4.

### 8.4 Remaining preview verification (A-F passed 23 Dec; G-H outstanding; each check needs approval)

Scripts are in `C:\Users\abkus\archeloop-schema` (outside the repository),
use the same endpoint, TLS and credential rules as the import runner, and
are integrity-pinned. None writes anything that persists.

| Check | How | Needs |
| --- | --- | --- |
| A. Catalog verification (repeatable) | `run-preview-readonly-checks.ps1 -Check Verify`: the post-commit assertions again, READ ONLY transaction | Preview DB password |
| B. Effective privileges | `-Check Probe`: as `anon`, `authenticated` and `service_role`, plans and executes SELECT / INSERT / UPDATE / DELETE on each table with `WHERE false` (zero rows; 84 checks); aborts first if any table has rows; TRUNCATE checked by catalog only; transaction always rolled back. Not READ ONLY, because that would reject writes before the privilege check | Preview DB password |
| C. Schema export | `-Check Export`: `pg_dump --schema-only --schema=public --no-owner` (with privileges) of the preview; pg_dump uses its own read-only snapshot | Preview DB password |
| D. Structural comparison | `compare-preview-schema.ps1` (offline): application statements must equal `preview-import.sql` exactly; table grants must equal the approved matrix; expected differences classified and listed, not failed (pg_dump metadata, ownership, `CREATE SCHEMA` / comment, the preview's own `rls_auto_enable` and its grants, schema grants, default privileges). Tested offline: production's grants are detected as differences | Nothing (local files) |
| E. Data API, anonymous | `check-preview-data-api.ps1`: one GET per table to the preview REST endpoint with the publishable key (`limit=1`); every table must be refused (no 2xx); secret or service-role keys and other projects refused; key read hidden, never printed | Preview publishable key (no DB password) |
| F. Authenticated role (later) | Two synthetic accounts (reserved `example.com` addresses, created in the preview dashboard with auto-confirm, no email sent); sign in to obtain a user token; GET each table through the Data API - expected refusal (`authenticated` has no table privileges, so policies are never reached); then cross-account checks through the app. Afterwards `auth.users` is no longer 0, so check A's "no users" assertion must be updated deliberately; accounts deleted after testing | Approval to create synthetic users; publishable key; synthetic passwords (hidden prompt) |
| G. Vercel isolation | Preview environment variables point only to the preview project (URL, publishable key, service-role key) and Stripe test keys (`sk_test_`, `pk_test_`, test `whsec_`); production variables unchanged; no production values scoped to Preview; Vercel Authentication stays on; preview deployments not linked to the production domain; no tracking IDs or GTM in Preview | Owner (Vercel dashboard); changes need approval |
| H. Stripe test-mode isolation | Test-mode products / prices only; test webhook endpoint targets only the preview deployment; live endpoint unchanged; test-mode gate rejects test events in production; Stripe CLI stays unauthenticated until approved (then restricted to test mode); no live keys anywhere in the preview | Owner (Stripe dashboard); CLI login needs approval |

Order: A, B, C+D (one connection each, then offline), E; then G and H
before any Stripe test transaction; F when synthetic users are approved.
Effective `service_role` privileges are tested by B inside the database;
the service-role key itself is not used for verification.

**Results (23 Dec, run by the owner):**

- **A passed** (independent read-only verification).
- **B passed**: all 84 effective-privilege tests as expected; rolled back,
  zero rows touched.
- **C done**: `preview-schema-export-20261223-152612.sql`, 16,051 bytes,
  SHA-256 `D435CDF0…F875D24F` (kept outside the repository).
- **D passed**: all 40 application statements identical to the import
  file; table grants exactly the approved `service_role` matrix.
- **E first run, not verified**: all 7 tables returned HTTP 401. The
  script at that time treated any error status as a refusal and did not
  check the error code, so it did not distinguish PostgreSQL permission
  denied from a rejected key. (An earlier attempt with a wrongly formatted
  key was refused locally before any request.) The script now passes a
  table only on SQLSTATE `42501` with message `permission denied for table
  <name>` and HTTP 401 (PostgREST's status for the anonymous role);
  reaching PostgreSQL also proves the key was accepted. A bare 401, a
  missing table or any other error is reported as inconclusive and fails.
- **E strict re-run: INCONCLUSIVE** (23 Dec, run by the owner): all 7
  tables returned HTTP 401 **without** code `42501`; the check stopped as
  designed. Offline investigation: request construction correct (exact
  preview URL; publishable key only in the `apikey` header, never as a
  Bearer token; legacy anon JWTs handled separately). Response parsing
  ruled out: PowerShell 7.7.1 reads 401 bodies correctly, tested against a
  local mock server. Most likely cause: the API gateway rejected the key
  before PostgreSQL (e.g. a publishable key of another project, which
  cannot be detected offline because publishable keys are opaque, or an
  incomplete paste) - not confirmed. Script revised: logic moved to a
  pinned library; sanitised per-table diagnostics (status, body received,
  valid JSON, media type, validated error code, `Proxy-Status` code,
  `WWW-Authenticate` error token, fixed category: permission denied /
  invalid API key / invalid JWT / missing table / network failure / not
  refused / empty / malformed / unknown); pass rule unchanged and strict.
  43 offline tests pass (synthetic keys, mocked responses, local mock
  server only). **E stays inconclusive until a diagnostic re-run with a
  key copied from the preview dashboard shows `42501` for all 7 tables.**
- **E PASSED (23 Dec, run by the owner)** with the diagnostic script
  (SHA-256 `3290914A…958C71F9`, verified by the owner) and a publishable
  key copied from the preview dashboard: all 7 application tables returned
  HTTP 401 with PostgreSQL code `42501`, `Proxy-Status` `42501` and the
  table-specific permission-denied message. The anonymous role is refused
  by the database itself on every application table; the earlier
  inconclusive result is closed and not investigated further.

**Check F - PASSED (23 Dec, run by the owner with approval).** Final
script `check-preview-auth-data-api.ps1` (SHA-256 `897B1305…B86C979D1`,
verified by the owner), pinned libraries `data-api-lib.ps1`
(`BA527F0D…712E5488`, unchanged from check E) and `data-api-auth-lib.ps1`
(`9BBA7575…1EEB888A`); offline tests 55/55 (synthetic credentials, mocked
HTTP, no network). All outside the repository.

1. *Accounts*: created by the owner in the preview dashboard only, auto
   confirmed, no email sent: `archeloop-synthetic-a@example.com`,
   `archeloop-synthetic-b@example.com` (fixed in the script, never typed).
2. *Procedure as executed*: hidden prompts for the publishable key and both
   passwords. Per account: sign in (key in `apikey` only); the token is
   validated before any use (role and audience `authenticated`, preview
   issuer, expected synthetic email, user id, not expired - otherwise never
   sent anywhere); identity lookup must return only its own id; GET
   (`limit=1`) and zero-row POST (`[]` with `columns=id`, so never a
   default-values row) on each table must return HTTP 403 + `42501` +
   `permission denied for table <name>` (a `42501` with HTTP 401 would mean
   the request ran as anonymous and fails); sign out (this session only).
   Then the two ids must differ. Sanitised output only.
3. *Result*: both sign-ins HTTP 200; each identity lookup returned its own
   id; ids distinct; **14/14 table tests per account, 28/28 in total**
   (HTTP 403, `42501`, table-specific message); both sign-outs HTTP 204;
   key, passwords and tokens cleared.
4. *Cleanup*: both accounts deleted in the preview dashboard (user list
   empty); **check A re-run passed** (read-only; asserts zero users and
   empty tables) - independent cleanup proof.
5. *Limitations*: covers the **Data API only** - direct access with the
   publishable key and a user token is refused by the database itself.
   It does **not** test application-level cross-account isolation (server
   routes use the service role, which bypasses RLS; isolation there depends
   on each route's own `user.id` checks) - check G. Token signatures were
   not verified locally (the server verifies them); response formats in the
   offline tests follow the documented Supabase formats.

**Preview permission totals (preview only - production is unchanged and
still has the broad grants recorded in LAUNCH_READINESS):** direct SQL
effective-privilege tests 84/84 (B); anonymous Data API 7/7 (E);
authenticated Data API 28/28 (F); **combined 119/119**. Preview
verification progress: **6 of 8 checks (A-F) passed; G (Vercel) and H
(Stripe) outstanding.**

### 8.5 Check G - Vercel environment isolation (prepared, NOT executed)

Offline review of `release/payment-integrity` (`428c6c0`) on 23 Dec. Every
step below needs separate approval; dashboard steps are done by the owner.
Environment variables are necessary but **not sufficient**: isolation is
only accepted after the database evidence in G5.

**What the code reads** (release branch): `NEXT_PUBLIC_SUPABASE_URL`,
`NEXT_PUBLIC_SUPABASE_ANON_KEY` (accepts the publishable key),
`SUPABASE_SERVICE_ROLE_KEY` (server only), `NEXT_PUBLIC_SITE_URL`
(checkout return URLs, webhook gate), `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_TEST_ORDERS_SUPABASE_URL`,
`PAYMENTS_LEDGER`, `ADMIN_EMAILS`, `VERCEL_ENV` (set by Vercel).
`NEXT_PUBLIC_*` values are compiled into the browser bundle at build time:
a changed value needs a new deployment.

**Findings to address before deploying the release branch to Preview:**

1. **Existing preview deployments**: `release/payment-integrity`,
   `phase1/payment-integrity` and `feature/google-ads-conversion-tracking`
   are on GitHub. If Vercel builds every branch, preview deployments of
   them may already exist with the current Preview-scoped values -
   possibly **production** Supabase and Stripe credentials. G1 audits this
   first; any such deployment is treated as connected to production and
   not used.
2. **Google Analytics is hard-coded** (`app/components/CookieConsent.tsx`,
   property `G-D3WC89FT4W`): after consent it loads on every host,
   including previews. No variable disables it. Until a separately
   approved code change limits it to production hosts, testers must
   **decline** the cookie banner and G5 confirms no requests to Google.
3. **Test-order gate gap** (`lib/stripeWebhookMode.ts`): test-mode events
   are processed when `VERCEL_ENV` is not production, the site is not a
   production host and `STRIPE_TEST_ORDERS_SUPABASE_URL` equals
   `NEXT_PUBLIC_SUPABASE_URL` - it does **not** refuse the production
   Supabase project. If Preview inherited the production URL and someone
   set the opt-in to it, test payments would write to production.
   Recommended (code change, needs approval) before check H: refuse the
   production project reference explicitly. Until then the opt-in stays
   **unset** in G.
4. **Admin access by email allowlist** (`ADMIN_EMAILS`): on a preview
   project anyone able to create an account with a listed address would be
   admin there. Keep `ADMIN_EMAILS` **unset** in Preview (admin page
   unavailable); owner access design (plan 14.1) is separate work.
5. **Preview sign-ups are open**: the publishable key is in the preview
   bundle, so anyone with it can call preview Auth directly. Recommended
   (Supabase setting, needs approval): disable new sign-ups on the preview
   project; synthetic accounts are created in the dashboard. Sign-up UI
   and confirmation emails are tested later with a test mail setup.
6. **Payment tables absent on preview**: migration `_01` is not applied
   (and needs the grant and `search_path` fixes first), so payment
   processing must stay off in G: no Stripe variables, opt-in unset,
   `PAYMENTS_LEDGER` unset (legacy mode). Checkout then fails cleanly and
   creates nothing.

The three mandatory payment blockers do not prevent a non-payment preview
deployment for G, but they block check H's payment scenarios, any merge and
production.

**G1 - audit (owner, read-only, Vercel dashboard).** Project -> Settings ->
Environment Variables: for every variable record its scopes (Production /
Preview / Development, and any branch-specific Preview value) without
revealing values. Any variable enabled for Preview that holds a production
value is a finding. Deployments: list existing preview deployments per
branch and note which environment values they were built with. Confirm
Deployment Protection: **Vercel Authentication on** for previews. Nothing
changed.

**G1 results (23 Dec, owner, read-only; no changes; no values revealed).**

- *Variables*: shared by Production and Preview (one entry, both scopes):
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` (2 Jul), `STRIPE_WEBHOOK_SECRET`,
  `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY` (30 Jun),
  `NEXT_PUBLIC_SITE_URL` (23 Jun). Separate entries:
  `NEXT_PUBLIC_SUPABASE_URL` (Production, Preview, Development) and
  `SUPABASE_SERVICE_ROLE_KEY` (Production, Preview), all 30 May. Not
  observed: `STRIPE_TEST_ORDERS_SUPABASE_URL`, `PAYMENTS_LEDGER`,
  `ADMIN_EMAILS`, a Google tracking variable (not proven absent from every
  branch-specific or inherited configuration).
- *Interpretation (inferred, not proven)*: the Preview Supabase entries
  predate the preview project (created 23 Dec), so they cannot point to
  it; previews share the production anon key, which only works with the
  production project, so previews most likely use the **production
  database** with a production service key, the **production Stripe
  secret key** and production webhook secret, and the production site URL
  for checkout returns. Separate entries do not prove separate projects.
- *Deployments (supplied list of 20, not necessarily complete history)*:
  18 Ready + 1 Error Preview, 1 Ready Production (`main` `3c5a2c6`).
  `plan/payments-entitlements` 11 Ready + 1 Error (`c712c8d`);
  `release/payment-integrity` 1 (`428c6c0`); `phase1/payment-integrity` 2
  (`9041591`, `9a79978`); `hotfix/retire-founding50` 2;
  `feature/google-ads-conversion-tracking` 2 (`11e9a61`, `cc7f418`) - its
  checkout predates the hotfix (still accepts the retired codes and inserts
  `private_access` orders). **Every push, including documentation-only
  pushes, builds an application preview.**
- *Protection*: Vercel Authentication on, Standard Protection; no
  shareable links, automation bypass secrets, protection exceptions or
  OPTIONS allowlist paths; trusted sources = this project, matching
  environments, development tokens allowed for previews; protected source
  maps not established. Historical protection has not been independently
  tested. Protection limits who can open a preview; it does **not** remove
  the production credentials the previews hold.
- No misuse, unauthorised access or live payment through a preview has
  been established.

**Facts that shape the remediation.** Vercel fixes a deployment's
environment values when it is built: changing or removing a variable
affects only **future** deployments. Existing previews keep their values
until they are deleted (or the credentials are rotated, which would also
affect Production). Removing the Preview scope from a shared variable
leaves its Production value and scope unchanged; the running Production
deployment is unaffected and needs no redeploy.

**Staged remediation (each stage needs approval; owner dashboard steps).**

- **R0 - freeze (now)**: no pushes to any branch and no redeploys until R1
  is in place. Documentation updates are committed locally only.
- **R1 - stop automatic preview builds**: Vercel -> Settings -> Build and
  Deployment -> Ignored Build Step -> built-in option **"Only build
  production"** (preferred over a custom command; per Vercel's project
  settings documentation). Verify with one documentation push: the new
  Preview deployment shows as canceled / skipped, not built. Production
  deploys from `main` still build (checked at the next approved `main`
  change). For R7 the setting is changed deliberately for the single
  approved release-branch preview, then set back. Offline inspection (23
  Dec): no `vercel.json`, `vercel.ts`, `now.json` or `.vercelignore` exists
  in any branch tip, in the previewed commits `cc7f418`, `9a79978`,
  `c712c8d`, or anywhere in the repository history; no `ignoreCommand`,
  `git.deploymentEnabled` or build-command override in code or
  `package.json` - so nothing in the repository overrides the dashboard
  setting. A `vercel.json` / `vercel.ts` with `ignoreCommand` or
  `git.deploymentEnabled` added later would take precedence for the
  commits containing it; any such file needs review before it is merged.
- **R2 - retire obsolete previews**: delete Preview deployments only, in
  this order: tracking branch (pre-hotfix checkout), `phase1`, `release`,
  `hotfix/retire-founding50`, then `plan/payments-entitlements` (including
  the Error deployment). Before each deletion confirm the environment label
  is **Preview**. Never delete the Production deployment `3c5a2c6`; keep
  earlier Production deployments for Instant Rollback (rollback policy:
  fix forward; never roll back to `1bab45b`). The deployment list is
  re-checked afterwards for previews outside the supplied 20.
- **R3 - remove production values from Preview**: for the five shared
  variables, remove only the **Preview** scope (do not delete the entry,
  do not edit the Production value). Remove the 30 May Preview entries of
  `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Review the
  Development entry separately (local `vercel env pull`). Result: Preview
  has no values until G2 adds branch-specific preview values. Credential
  rotation is a separate owner decision (no compromise established;
  rotation would affect Production).
- **R4 - code safeguards (approval for code changes; on
  `release/payment-integrity`, local build, no deploy)**: (a) load Google
  Analytics only on the production hosts (reuse `isProductionHost`); (b)
  `testOrdersEnabled` refuses the production Supabase project reference
  explicitly, with unit tests; (c) no change to scoring, pricing, routes or
  auth. Pushed only after R1, so the push builds nothing.
- **R5 - preview Supabase (approval)**: disable new sign-ups; Site URL and
  redirect URL set to the release branch alias (G3). `ADMIN_EMAILS` stays
  unset in Preview.
- **R6 - prepare G5 and G7 scripts (offline)**: guarded read-only row check
  for synthetic data (preview endpoint only) and a guarded cleanup limited
  to the synthetic user ids, in one transaction, with before/after
  snapshots; offline tests.
- **R7 - then G2-G7** as below, building only the single approved
  release-branch preview deployment (R1 setting changed deliberately for
  it, then restored).

Release blockers are unchanged by this plan: email-only reassignment,
pending-payment screen, migration readiness and scheduled reconciliation,
payment-table grants, `SECURITY DEFINER` search paths, order-safety
constraints, the £39 reconciliation, application security and legal
requirements.

**G2 - Preview variables (approval; owner, dashboard).** Branch-specific
Preview values for `release/payment-integrity` only:

| Variable | Preview value (release branch) | Production |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://xnfbujsinkdresbrlete.supabase.co` | unchanged |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | preview publishable key | unchanged |
| `SUPABASE_SERVICE_ROLE_KEY` | preview secret / service-role key, marked Sensitive | unchanged |
| `NEXT_PUBLIC_SITE_URL` | the branch's stable alias, `https://<project>-git-release-payment-integrity-<team>.vercel.app` (exact value read from the deployment page) | unchanged |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | **unset** in G (test-mode values only in H) | unchanged |
| `STRIPE_TEST_ORDERS_SUPABASE_URL` | **unset** in G; in H only the exact preview URL, after the gate fix | **never set** |
| `PAYMENTS_LEDGER` | **unset** | unset |
| `ADMIN_EMAILS` | **unset** | unchanged |

Production-scoped variables are not edited. A variable shared between
Production and Preview is split by removing the Preview scope from the
shared entry (Production value and scope untouched) and adding the
branch-specific Preview value. Generic (all-branch) Preview values must not
contain production credentials either; remove them from Preview or replace
them with preview values. No tracking variables, no GTM, no Google Ads.

**G3 - preview Auth URLs (approval; owner, preview dashboard).**
Authentication -> URL Configuration: Site URL = the stable alias; Redirect
URLs = `https://<alias>/auth/confirm**` only (sign-up and password-reset
links are built from the page origin). Production Auth settings untouched.
With G2 finding 5, disable new sign-ups.

**G4 - deploy (approval).** Trigger a preview deployment of
`release/payment-integrity` (redeploy without build cache after the
variable change). Never promote it to Production. Build passes.

**G5 - isolation evidence (owner, approval).** Browser: with DevTools, all
Supabase requests go to `xnfbujsinkdresbrlete.supabase.co`, none to the
production reference; the production reference does not occur in the
loaded scripts; no requests to Google after declining cookies. Server:
sign in with a dashboard-created synthetic account (exists only in the
preview, so a successful sign-in proves preview Auth); save one synthetic
report through the app, then a read-only preview query (variant of check A,
to be prepared) shows exactly that row for that synthetic user id - this
proves the server writes to the preview with the preview service key
(a production key would be rejected by the preview project). Production is
not queried.

**G6 - application-level cross-account isolation (approval; synthetic data
only, no orders).** Accounts A and B (dashboard-created): A saves a report;
A opens `/report/<id>`; B gets "not found" for A's id; signed out ->
redirect to login; B's `/account` lists none of A's reports; A and B save
integrated visions for the same journey and each sees only its own;
pages gated on paid access (monthly review, progress, trigger history,
integration) show no access for both (no orders); `/api/checkout` fails
cleanly with no Stripe session and no order. Paid-path isolation needs
Stripe test orders (check H). Each route's ownership check comes from the
session user id (reviewed: reports, report page, integrated vision,
activations); a known finding remains that integrated vision has no paid
check.

**G7 - cleanup and rollback.** Delete synthetic rows first (reports have
no delete cascade) with a guarded, prepared statement limited to the
synthetic user ids (approval), then delete the users in the dashboard, then
re-run check A (zero users, empty tables). Events / feedback rows created
during G are preview test data; the cleanup statement covers them by time
window. Rollback: remove the branch-specific Preview values and the preview
deployment; Production variables and deployments are never touched, so
production needs no rollback.

**Order**: G1 -> decisions on findings 2-5 -> G2 -> G3 -> G4 -> G5 ->
G6 -> G7; check H (Stripe test mode, plan 8.4 row H) only after the gate
fix, migration `_01` with its fixes on the preview, and webhook delivery
through Vercel's protection bypass for automation.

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
| Interim owner access before enforcement | marked £0 legacy row (14.1) vs wait for enforcement |
| Promotions at Stage 1 | none (recommended) vs Stripe promotion codes |
| Stripe Prices | move from inline `price_data` before promotions (recommended, 14.5) |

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
- Owner / complimentary / promotions (section 14.9).

## 14. Owner access, complimentary access and promotions (DESIGN ONLY)

Approved for planning and design only. Implementation needs separate
approval; no production grant, code or Stripe object is created by this
plan.

### 14.1 Owner access

- **What it is**: an `entitlements` row with `source = 'owner'`, kinds
  `report_online` (per-user, current model) and `integration`, no end
  date, for **one Supabase auth user ID** - the owner's, with a confirmed
  email and (recommended) MFA enabled.
- **How it is verified**: the server reads the user from the verified
  Supabase session (`auth.getUser()`), then looks up entitlements by that
  user ID with the service-role client. Nothing comes from the client: no
  code, no flag, no `user_metadata` (user-editable), no email match at
  request time, no hard-coded ID or credential in the repository, no
  public environment variable.
- **How it is granted**: once, by an audited SQL runbook in the Supabase
  dashboard (insert entitlement + `admin_audit_log` row with reason), or
  later by the minimal admin action (14.10). The user ID is looked up in the
  dashboard at grant time and never written into code or docs.
- **What it does not do**: it is a **product** entitlement only. It does
  not make the owner an admin, does not bypass row-level security and does
  not unlock other customers' reports - every report query still filters by
  `report.user_id = verified user`.
- **Before enforcement** (pages still read `archeloop_orders`): owner
  access needs a legacy row the pages recognise. Option [DECIDE]: one
  `private_access` / `bundle` row with `amount_due = 0` and a non-secret
  marker in `access_code` (e.g. `owner-grant`), inserted by the same audited
  runbook and converted to the `owner` entitlement at backfill. **Not
  granted until approved.**

### 14.2 Admin permission (separate from owner access)

- Admin pages today check `ADMIN_EMAILS` against the verified session
  email (`lib/adminAuth.ts`). Proposal: move to an allowlist of **user
  IDs** in a server-only variable or an `admin_users` table, require a
  recent sign-in (re-authentication) and Supabase MFA (`aal2`) for any
  write action, and log every admin action in `admin_audit_log`.
- Owner product access and admin permission are independent: losing one
  never grants or removes the other.

### 14.3 Complimentary access

Two mechanisms, both outside Stripe, both audited, neither creates an order,
revenue or conversion:

1. **Direct grant to an existing account** (admin action): select the user
   by ID (lookup by email in the admin view, confirmed by a person), choose
   product(s), optional end date, mandatory reason. Writes
   `entitlements (source = 'admin', source_ref = grant id)` + audit row.
   Revocable by the same route (status `revoked`, reason recorded).
2. **Invitation for someone without an account yet**:
   - `access_invitations` table: recipient email (normalised), products,
     optional entitlement end date, `token_hmac` (HMAC-SHA256 with a
     server-only secret; the token itself is never stored), `expires_at`
     (e.g. 14 days), `redeemed_at`, `redeemed_by`, `revoked_at`, creator,
     reason.
   - The token (at least 128 random bits) is sent once by email to the
     recipient. Redemption requires a signed-in user whose **confirmed**
     email equals the invitation email; the redemption function locks the
     row (`FOR UPDATE`), checks unexpired / unredeemed / unrevoked, writes
     the entitlement and marks it redeemed in one transaction.
   - Generic error for every failure; rate limited per user and IP.
   - Invitations replace the planned "complimentary" promo kind
     (Appendix A `promo_codes.kind = 'complimentary'` is dropped).
- Historical `FOUNDING50` / `FOUNDINGFREE` access is backfilled as
  `legacy` entitlements, **never** revoked automatically.

### 14.4 Paid promotions - Stripe promotion codes

- Discounts on paid purchases use **Stripe Coupons + Promotion Codes**
  (created in the Stripe dashboard, with approval). Stripe enforces
  validity window, total redemption limit, first-time-customer restriction
  and per-product scope; codes live only in Stripe, never in the
  repository.
- Checkout either sets `allow_promotion_codes: true` (Stripe's own code
  field) or validates a typed code server-side
  (`promotionCodes.list({ code, active: true })`) and passes
  `discounts: [{ promotion_code }]`. Recommended: Stripe's own field
  (least code; Stripe shows errors). The hotfix's "code no longer
  available" message stays for the old site field until it is removed or
  replaced.
- **Verification changes** (`lib/payments/verify.ts`): accept
  `amount_total = catalogue amount - total_details.amount_discount` only
  when `amount_subtotal` equals the catalogue amount and the applied
  promotion code / coupon is on a server-side allowlist (by Stripe ID).
- **No 100 % codes through Stripe**: a `no_payment_required` session is
  refused by verification; free access is a complimentary grant (14.3).
- Per-user limits beyond Stripe's options (e.g. one code per account rather
  than per Stripe customer) need the Supabase `promo_redemptions`
  reservation (Appendix A) - deferrable.

### 14.5 Inline pricing (question for a future phase)

Recommendation: **yes, move from inline `price_data` to Stripe Products and
Prices** (looked up by `lookup_key`) before promotions launch.

- Coupons can be limited to products only when checkout uses real Products
  (inline `price_data` creates an anonymous product each time).
- The Customer Portal's plan switching and clearer invoices / reporting use
  Products and Prices.
- Verification can check the Price ID instead of the amount.
- Price changes become a dashboard action with an audit trail (still an
  approval item).

Cost: about 1-1.5 days plus owner dashboard time; changes live Stripe
objects and checkout (both need approval). Not needed for Stage 1.

**Test-mode catalogue (prepared 23 Dec, test mode only, nothing created
live)**:

| Offer | Product | Price | Lookup key |
| --- | --- | --- | --- |
| Report | ArcheLoop Report | £19.00 one-off | `report_gbp_1900_v1` |
| Bundle | ArcheLoop Bundle | £29.00 one-off | `bundle_gbp_2900_v1` |
| Integration | ArcheLoop Integration | £15.00 per month | `integration_gbp_1500_month_v1` |

- A price change creates a new Price with a new version (`_v2`); the
  lookup key is transferred only by an approved change. Old Prices stay
  for history.
- Switch by a server-side flag (`STRIPE_CATALOG_MODE` = `inline` default,
  or `prices`). **No silent fallback**: in `prices` mode a missing,
  inactive or mismatched Price (currency, amount, interval, product)
  refuses checkout with an error and an alert; it never falls back to
  inline `price_data` or a different offer.
- Verification then checks the expected Price ID as well as the amount, so
  a catalogue error cannot produce a quarantined real payment.
- Stripe's native promotion restrictions (product applicability,
  `max_redemptions`, `first_time_transaction`, customer restriction,
  minimum amount, expiry) are per Stripe customer, not per ArcheLoop
  account; per-account limits use the `promo_redemptions` reservation.
- Categories stay separate in data and reports: paid, discounted (paid
  with a Stripe promotion), owner, complimentary, founding (legacy).

**Payment quarantine (built on `release/payment-integrity`, unexecuted
migration `20261223_01`)**: a real, paid payment that fails verification
or conflicts with an existing order is stored in `payment_reviews` (Stripe
IDs only, no email or payload) before the event is acknowledged; a storage
failure returns 500 so Stripe retries. No entitlement is granted until an
audited resolution that re-checks Stripe: grant (still paid, not refunded,
passes verification), refunded (full refund in Stripe) or dismissed (unpaid
in Stripe or a matching order exists). Terminal states are final; every
resolution is written to an append-only audit log.

### 14.6 Financial and analytics integrity

- Revenue = Stripe-verified orders only (`source = stripe`, amount from
  Stripe). Owner, admin, invitation and legacy grants create **no**
  `archeloop_orders` row with an amount (the interim owner row in 14.1 is
  £0 and marked), so revenue and order counts are unaffected.
- The Google purchase conversion already requires a live, `complete`,
  `paid` session with amount > 0 and reports the amount actually charged
  (`lib/checkoutConversion.ts`): discounted purchases report the
  discounted value; complimentary access never reaches Stripe, so it never
  produces a conversion. No artificial orders, revenue or conversion
  events.
- Reports (admin stats, reconciliation) exclude `owner` / `admin` / promo
  sources from revenue and label them separately.

### 14.7 Essential vs deferrable

| Essential when the feature is first offered | Deferrable |
| --- | --- |
| Owner entitlement + audited grant runbook | Admin UI for owner grants |
| Direct complimentary grant to an existing account (admin route or runbook) + audit log + revoke | Invitations for people without accounts |
| Stripe promotion codes with expiry, redemption limit, product scope; verification of the discount; conversion value = amount paid | Per-account limits in Supabase; referral / affiliate codes; campaign reporting |
| Generic error messages, no code in the repository | Custom promo entry UI |

### 14.8 Effort (estimates)

| Work | Days |
| --- | --- |
| Owner entitlement + runbook + tests (after ledger migration) | 0.5-1 |
| Admin permission hardening (user-ID allowlist, re-auth, MFA check, audit log) | 1-1.5 |
| Direct complimentary grants + revoke (admin route) | 1-1.5 |
| Invitations (table, HMAC tokens, email, redemption page, rate limit) | 2-3 |
| Stripe Prices migration | 1-1.5 |
| Stripe promotion codes in checkout + verification + tests | 1.5-2 |

### 14.9 Tests required before release

- Owner: access granted only for the owner's user ID; another account with
  the same email before confirmation, edited `user_metadata`, a forged
  client flag or a supplied user ID get nothing; owner cannot open another
  customer's report.
- Admin: non-admin and stale sessions refused for every admin action; every
  action audit-logged; owner product access does not confer admin.
- Complimentary: grant appears and is revocable; no order / revenue /
  conversion written; invitation single-use under concurrency (two
  simultaneous redemptions -> one), expired / revoked / wrong-recipient /
  unconfirmed-email refused with the same generic message.
- Promotions: valid code applies the discount; expired / exhausted /
  out-of-scope codes refused by Stripe; verification accepts only
  allowlisted discounts; 100 % codes refused; conversion value equals the
  amount charged.
- Regression: existing access (paid, `private_access`, `founding_access`)
  unchanged; no-code checkout unchanged.

### 14.10 Minimal admin (launch scope)

Protected server routes (admin check from 14.2, re-authentication,
audit log, confirmation step), read-only by default:

- look up a customer by email -> user ID, orders, entitlements, deliveries;
- grant / revoke complimentary access (reason required);
- resend the confirmation / report-ready email; re-run PDF generation.

Everything else uses provider dashboards: Stripe (refunds, disputes,
subscriptions, Customer Portal), Supabase (auth users, email change).

---

## Appendix A - draft migrations (UNTESTED, do not run)

The Phase 1 subset (event log, order columns, entitlements, subscriptions,
`claim` / `finish` / `fail_stripe_event`, `apply_checkout_payment`,
`apply_subscription_state`) is now a runnable draft file:
`supabase/migrations_draft/20261222_phase1_payment_integrity.sql` on
branch `phase1/payment-integrity` - still unexecuted. Section 14 supersedes
the promo design below: paid discounts live in Stripe; complimentary access
uses `access_invitations` and admin grants, so `promo_codes.kind =
'complimentary'` and `complimentary_duration` are dropped.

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

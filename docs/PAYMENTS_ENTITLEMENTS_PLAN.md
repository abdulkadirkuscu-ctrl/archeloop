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

# Launch readiness - master plan

Status as of 23 Dec 2026. Production runs `main` @ `3c5a2c6` (promotional
code hotfix, deployed 22 Dec 2026 18:20 UTC). **Nothing below is merged,
deployed or published without the owner's explicit approval.** Evidence
levels used: *mock-tested* (local mocks, synthetic data), *real
integration* (isolated preview project + Stripe test mode),
*production-verified* (checked live after release).

Branches: `release/payment-integrity` (payment changes only, on top of
main - the candidate for the payment release), `phase1/payment-integrity`
(development history, on the tracking branch),
`feature/google-ads-conversion-tracking` (unfinished; not to be shipped
with payments).

Objective: a **minimum safe commercial launch (MSCL)** of the approved
commercial model, then controlled improvement. Provider dashboards (Stripe,
Supabase, Vercel, the email provider) are used wherever they safely replace
custom development.

Planning documents:

- [PAYMENTS_ENTITLEMENTS_PLAN.md](PAYMENTS_ENTITLEMENTS_PLAN.md) - technical
  design (payments, entitlements, report delivery, account features).
- [CUSTOMER_POLICY_PLAN.md](CUSTOMER_POLICY_PLAN.md) - statutory
  requirements vs proposed policies, consent and disclosure design,
  retention schedule, draft wording.
- `docs/GOOGLE_TRACKING.md`, `docs/PREVIEW_DATABASE.md` - on branch
  `feature/google-ads-conversion-tracking`.

## 1. Standing safeguards

- No merge to `main`, production deployment, production environment
  variable or setting change, production data change, entitlement change,
  live charge, policy publication, advertising activation, database
  migration or new dependency without explicit approval.
- Preview testing: Stripe test mode, separate Supabase project, Vercel
  Authentication on.
- Google tracking privacy safeguards stay intact; the `control-loop` test
  failure stays documented as **unresolved**; privacy protections are never
  described as guaranteed.
- Existing customer entitlements and previously agreed benefits preserved.
- Statutory consumer and privacy rights are never limited by any policy.

### Integration review safeguards (recorded 23 Dec)

Checked before `release/payment-integrity` can be proposed for merge:

1. **Ownership transfer**: payment recovery must not rely solely on a
   matching email to move a purchase to another account. Verified
   ownership, appropriate authorisation and an audited recovery process are
   required. *Gap*: `lib/payments/review.ts` currently allows a grant to a
   different account when its confirmed email equals the Stripe customer
   email; this path must be removed or replaced (grant to the claimed
   account only; transfers through a separate audited recovery runbook)
   before release.
2. **Unique index**: confirm the exact `CREATE UNIQUE INDEX CONCURRENTLY`
   procedure (outside a transaction block, one statement), its locking,
   recovery from an `INVALID` index (drop concurrently, resolve, retry) and
   rollback on the preview before production.
3. **Pending-payment screen**: verify the real customer-facing screen in
   integration tests. *Gap*: only the backend check
   (`hasOpenReviewForUser`) exists; no customer-facing pending screen is
   built yet. Backend logic and working customer-facing functionality are
   reported separately.
4. **Tracking integration later**: preserve the payment integrity changes
   and the deployed promotional-code hotfix; keep the verified Stripe
   `session_id` in the success URL needed for purchase conversions.
5. **No deployment without migrations**: the release must not be
   deployable without migration `_01`, and must not silently lose
   quarantined payments. *Gap*: today a missing `payment_reviews` table
   gives a retryable 500 and an `event_processing_failed` alert, but there
   is no deployment gate and reconciliation is not scheduled; Stripe stops
   retrying after about 3 days. A pre-deployment check (migration objects
   present) and a reconciliation run are required.
6. **Stripe CLI** stays unauthenticated until the isolated test
   environment is ready; check the available distribution authenticity
   checks before using it with credentials.
7. **New-subscription pause** stays a prepared option, not activated,
   pending legal review and the owner's explicit approval.
8. **Existing entitlements** preserved; no interim £0 order for the owner
   account.

**Unresolved release requirements (status 23 Dec, after the preview schema
import)** - none implemented or applied yet:

- Mandatory blockers: (1) remove email-only payment reassignment
  (safeguard 1); (2) customer-facing pending-payment screen, implemented
  and tested (safeguard 3); (3) migration readiness checks and scheduled
  reconciliation (safeguard 5).
- Explicit least-privilege grants for every new payment table (Supabase
  section, "Migrations").
- Safe `SECURITY DEFINER` search paths and schema-qualified references
  (Supabase section).
- Order-safety constraints (payments plan 6.2).
- Historical £39 payment reconciliation in Stripe (payments plan 6.1/6.3).
- Separate application security findings remain open: production
  privileges and policies, client-computed reports, integrated-vision paid
  check, unthrottled public endpoints (Supabase section).
- Found in the check G review (23 Dec; payments plan 8.5), before the
  release branch is used on a preview: existing preview deployments
  probably built with production values (G1 audit, 23 Dec: 5 variables
  shared by Production and Preview, including the Stripe secret key;
  staged remediation in payments plan 8.5); Google Analytics
  hard-coded in the cookie banner (loads on previews after consent); the
  Stripe test-order gate does not refuse the production Supabase project
  (fix before check H); `ADMIN_EMAILS` email allowlist (keep unset in
  Preview); open sign-ups on the preview project.
- Legal requirements (policies, checkout disclosures) remain outstanding.

## 2. Approved commercial direction (planning; subject to legal and operational review)

| Product | Terms |
| --- | --- |
| Personal Report £19 one-off | One personalised report; standalone professionally formatted PDF licensed for personal use; online viewing and re-download in the account |
| Report + Integration £29 one-off | Report as above + first month of Integration; no automatic renewal; optional £15/month membership only with explicit agreement |
| Integration Membership £15/month | Membership features during the paid period; clear renewal and cancellation; cancelling never removes purchased reports |

Online report access (proposed policy, [LEGAL REVIEW]): guaranteed for at
least 12 months from delivery, with no routine operational removal in that
period and no automatic expiry after it; continued access while the
account, the report and the relevant service remain available; at least 60
days' notice before any eligible operational removal, with a download
opportunity. No lifetime hosting guarantee; no guaranteed restoration of
permanently deleted accounts or reports; no unlimited manual replacement or
recreation.

## 3. Customer journey (target state at MSCL)

| Step | What the customer does | What makes it work | Workstream |
| --- | --- | --- | --- |
| 1. Discover | Finds ArcheLoop via search or ads | SEO, Search Console, consented Google tracking | 11, 12, 13 |
| 2. Assess | Completes Find My Loop on any device | Existing assessment; mobile usability | 14 |
| 3. Account | Registers, verifies email | Supabase Auth, custom email templates | 5 |
| 4. Choose | Sees price, what is included, access policy, renewal terms | Pricing copy, pre-contract information | 10 |
| 5. Pay | Gives digital-content / service consents, pays on Stripe Checkout | Checkout disclosures, Stripe | 2, 10 |
| 6. Confirmation | Receives confirmation on a durable medium (email) | Transactional email | 4 |
| 7. Delivery | Report PDF generated; "report ready" email with account link | PDF pipeline, storage | 7 |
| 8. Use | Views report online, downloads PDF; members use Integration | Report library, entitlements | 6, 7 |
| 9. Manage | Order history, membership status, billing, cancellation | Stripe Customer Portal, account page | 2, 5 |
| 10. Help | Password reset, email change, lost-email recovery, faulty-report remedy | Supabase, documented runbooks | 5, 8 |
| 11. Privacy | Data export / other rights, account deletion | Request flow + runbook within one month | 9 |

## 4. Workstreams and essential launch requirements

Legend - **Status**: Done / Built (not deployed) / Planned / Not started.
**Approval**: owner approval needed before execution or release.
Effort in working days (engineering) unless marked as owner dashboard
time.

### 1. Security hotfix - promotional codes

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Retire all access codes (`FOUNDING50`, `FOUNDINGFREE`, any code) | **Deployed** 22 Dec 2026 (`3c5a2c6`, PR #1) | 51/51 route checks before merge. **Production-verified, unauthenticated**: every code (incl. case / whitespace variants, `FOUNDINGFREE`) refused with HTTP 400 before login and before any order or Stripe session; no-code checkout and webhook responses unchanged; site pages load | - | done | Production refuses any code; no order or Stripe session created; no-code checkout unchanged | done |
| Authenticated production checks (existing access still works; no-code checkout reaches Stripe at £19 / £29 / £15 per month without paying; code refused while signed in with no new `private_access` row; no new errors in Vercel production logs) | **Outstanding - owner** | - | - | owner 0.5 h | All pass | - |
| Recovery if a problem appears | Policy | - | - | - | **Fix forward** from main; never roll back to `1bab45b` (re-opens the codes) | Yes |
| Historical redemption audit | **Run by the owner (23 Dec), read-only**: 0 duplicate sessions; 22 historical rows (16 founding, 6 private; 7 linked, 15 unlinked), all without session IDs; 1 paid order (bundle at historical £39); details payments plan 6.1 | - | - | owner | Recovery process for the 15 unlinked rows approved in principle (plan 6.3; no grants yet); £39 order = historical pricing explanation (`708a48f`), **Stripe reconciliation outstanding**; all 23 rows preserved; nothing revoked automatically | Yes (decision) |
| Preview project `archeloop-preview` | Created; PG 17.12 (production 17.6); extensions match except Vault 0.3.2 vs 0.3.1 (unused); auto RLS on; default grants reduced to `Dxtm` (review: TRUNCATE) - payments plan 8.2. **Production schema imported permanently (23 Dec)**, schema only, least-privilege grants, verified - see Supabase section | - | TLS certificates | owner | Remaining read-only verification (plan 8.4) and isolation checklist passed | **Yes** |
| Order-table safety (unsafe legacy defaults) | Design only (payments plan 6.2): insert trigger for Stripe-paid rows only, historical rows immutable, defaults removed | - | Review of all write paths (done) | 1 | Separately approved migration; tests | Yes |

### 2. Stripe

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Test-mode webhook gate | Built (tracking branch `11e9a61`) | 16 unit + 38 route checks | - | done | Test events never write in production | Yes (release) |
| Idempotent, recoverable webhook; 500 on failure; `payment_status` and delayed payments; amount / currency / product / user verification | **Built, mock-tested** on `release/payment-integrity` (`428c6c0`) | 88 unit + 86 route + 16 gate checks | Preview DB; migration 01 run there | 1-2 (real-DB tests, fixes) | Duplicate / concurrent / crashed events produce exactly one order; DB failure retried; unpaid sessions grant nothing | Yes (release; migration) |
| Payment quarantine (paid but unverifiable sessions stored in `payment_reviews`; audited, Stripe-checked resolution; no manual grant override) | **Built, mock-tested** (same branch) | Unit + route checks incl. persistence failure -> 500, redelivery, concurrent resolution | Migration 01; admin hardening for a resolution UI | 1-2 (UI later) | No paid session is acknowledged without an order or a review | Yes |
| Database-enforced duplicate prevention (unique `stripe_session_id`) | Draft migration 01, **unexecuted**; concurrency safety **not yet verified on a real database** | Mock: simultaneous deliveries -> one order with the index, duplicates without it | Pre-migration audit (no duplicates) | owner + 0.5 | 5 concurrent deliveries on preview -> one order | **Yes** |
| Live endpoint event subscriptions extended | Not started | - | Webhook rebuild | owner 0.5 h | Endpoint lists the handled events | Yes |
| One Stripe Customer per user | Planned | - | Migrations | 1 | Every new purchase has a customer | - |
| Customer Portal (billing, invoices, cancel at period end) | Not started | - | Customer per user | owner 1 h + 1 | Portal opens for the signed-in user only; cancellation ends at period end | Yes (portal settings) |
| Subscription lifecycle (renewal, failed payment + 7-day grace once, refunds, disputes) | **Built in shadow mode, mock-tested** (writes only the new ledger; access unchanged) | Unit tests incl. out-of-order events and grace-once | Migration on preview | 2-3 (Test Clock tests, enforcement later) | Stripe Test Clock scenarios pass | Yes (enforcement) |
| Daily reconciliation report | Logic built (pure function, synthetic tests); no runner | `lib/payments/reconcile.ts` | Restricted read-only Stripe key | 1 | Discrepancy report produced; never auto-revokes | Yes (key) |

### 3. Supabase

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Separate preview project | Created (`archeloop-preview`); production schema exported read-only (23 Dec); offline review done. **Two rollback-only rehearsals passed** (23 Dec, run by the owner; the second with the final runner): before/after snapshots byte-identical each time. First attempt failed safely on a type ambiguity in the guard (fixed; no objects created). **Permanent schema import committed (23 Dec, run by the owner, with approval)**: in one transaction the fail-closed empty-preview guard, schema import, least-privilege grants and all assertions passed, then COMMIT. Result: **7 application tables, 12 indexes (7 primary keys + 5), 4 foreign keys to `auth.users` (as in production), 10 policies (all `authenticated`), RLS on all tables**. Post-commit snapshot: server version, extensions, preview RLS function, event triggers, default privileges, users, buckets and files unchanged; the only changes are the 19 relations, their 14 automatic row/array types and the 10 policies. **Post-commit verification passed in a new read-only session** (structure, privileges, all tables empty, no payment-integrity objects). **No production data, users or files copied.** **Follow-up checks (23 Dec, run by the owner): A catalog verification passed; B 84 effective-privilege tests passed (rolled back, zero rows); C schema export done; D all 40 application statements identical to the import file, table grants exactly the approved matrix. E (anonymous Data API): PASSED** - after two inconclusive runs (an HTTP 401 that did not prove a database refusal; then a key rejected before the database), the diagnostic script (43 offline tests) with a key copied from the preview dashboard showed HTTP 401, PostgreSQL code 42501 and Proxy-Status 42501 with the table-specific message on all 7 tables. **F (signed-in synthetic users): PASSED** - two dashboard-created synthetic accounts (`@example.com`, preview only): each signed in, saw only its own identity, distinct ids, 14/14 table tests each (28/28: HTTP 403, 42501, table-specific message), both signed out; **both accounts deleted and check A re-run passed** (zero users, empty tables). **Preview permission totals: SQL 84/84, anonymous Data API 7/7, authenticated Data API 28/28 - 119/119. Progress: 6 of 8 checks (A-F) passed.** These prove **direct database / Data API protection on the preview only**; application-level cross-account isolation through server routes (service role) is **not yet verified** (check G), and **production is unchanged** (still the broad grants under "Production database hardening"). G (Vercel isolation, prepared: payments plan 8.5) and H (Stripe test mode) outstanding | Payments plan 8.2-8.5; scripts and snapshot files kept outside the repository | Approval of G-H | owner 2-3 h | G-H pass; preview writes land only in the preview project | **Yes** |
| Vercel preview isolation (check G) | **G1 read-only audit done by the owner (23 Dec; no changes).** Variables: `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_SITE_URL` **shared by Production and Preview**; `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` have separate Preview entries dated 30 May, **before the preview project existed** (23 Dec), so they cannot point to it - with the shared production anon key, the previews most likely use the production database (inferred, not proven). `STRIPE_TEST_ORDERS_SUPABASE_URL`, `PAYMENTS_LEDGER`, `ADMIN_EMAILS`, a tracking variable: not observed (not proven absent). Deployments in the list: 18 Ready + 1 Error Preview (`plan/payments-entitlements` 11 + 1 Error at `c712c8d`; `release/payment-integrity` 1 at `428c6c0`; `phase1` 2; `hotfix/retire-founding50` 2; tracking branch 2 at `11e9a61` / `cc7f418`, whose checkout predates the hotfix), 1 Ready Production (`3c5a2c6`). **Documentation pushes trigger application preview builds.** Protection: Vercel Authentication on (Standard Protection); no shareable links, automation bypass secrets, exceptions or OPTIONS allowlist paths; protected source maps not established; historical protection not independently tested. No misuse, unauthorised access or live payment through a preview established | Owner audit (dashboard) | - | 1-2 + owner | Staged remediation (payments plan 8.5): no automatic previews; obsolete previews retired; no production values in Preview; code safeguards; then G2-G7 | **Yes** |
| Migrations | Drafts on `release/payment-integrity`, **unexecuted**: `20261223_01` (unique index, `payment_reviews`, audit log - release prerequisite), `20261223_02` (shadow ledger); rest in Appendix A. **Gap (23 Dec)**: both rely on production's broad default privileges - the code reads `payment_reviews`, `entitlements` and `billing_subscriptions` with the service role, but the drafts grant it nothing, and they leave service_role's default `ALL` in production. Each new table needs explicit `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role` plus the minimal `GRANT`; review `search_path = public` on the security-definer functions | - | Preview project, pre-migration audit | 1-2 | Applied to preview; RLS on; functions executable by service role only; explicit least-privilege grants per table | **Yes** |
| Production database hardening (security, separate work) | **Finding, unchanged** (export of 23 Dec): `anon` / `authenticated` hold `ALL` (incl. TRUNCATE) on all 7 tables plus default `ALL` on future tables; 10 RLS policies let a signed-in user insert/update their **own** reports, activations and integrated visions directly through the Supabase API, bypassing route checks (e.g. the paid-access check on activations); they cannot touch other users' rows or create orders. App never uses these (all table access is server-side). `archeloop_reports.user_id` has no delete rule, so deleting an account with reports fails (no automatic cascade without a retention and report-delivery decision). Risk not yet classified - investigation of effects on report integrity, scoring, paid features, entitlements and progress records pending | Offline schema review | Route ownership review | 1-2 | Least-privilege grants in production; policy review; every server route enforces auth, ownership and entitlement (service role bypasses RLS); deletion behaviour decided with retention policy | **Yes** |
| Application integrity findings (separate work, unchanged) | **Findings (23 Dec)**: report content and scores are computed in the browser and stored by `POST /api/reports` without server-side verification; `POST /api/integrated-vision` checks sign-in but **apparently no paid access** (the integration pages do check orders); `POST /api/events` and `POST /api/feedback` are unauthenticated with no rate limiting (feedback also stores an unverified email) | Code review of routes | - | 1-3 | Decide server-side report generation or validation; paid check where intended; rate limiting / abuse protection on public endpoints | **Yes** |
| Preview least-privilege architecture | **Applied and verified on the preview (23 Dec; catalog checks)**: `anon` / `authenticated` / `PUBLIC` have no table privileges, including inherited ones; `service_role` has only what the code uses (activations SELECT/INSERT; events INSERT; feedback SELECT/INSERT; integrated_visions SELECT/INSERT/UPDATE; orders SELECT/INSERT; reports SELECT/INSERT - the only insert that returns rows; waitlist SELECT); no DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN; no API role is a member of `service_role` or `postgres`. **Effective privileges verified (23 Dec)**: 84 zero-row statements executed as each role behaved exactly as granted. **Anonymous Data API refusal verified (check E, 42501 on all 7 tables).** **Signed-in Data API refusal verified (check F, 28/28).** Preview only - not applied to production. **Outstanding concern**: preview default privileges still grant `anon` / `authenticated` / `service_role` TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on future tables created by `postgres`, so every new table (including the payment migrations) needs explicit `REVOKE` plus minimal `GRANT`; changing the default privileges themselves is a separate decision | Payments plan 8.3-8.4 | - | - | Plan 8.4 checks pass | **Yes** |
| Security-definer functions in payment migrations (review) | **Finding**: 7 functions (`_01`: 2, `_02`: 5) use `SET search_path = public` with mostly unqualified table names (26 of 34 references). `pg_temp` is searched first for relations when not listed, so a caller able to create temp tables could shadow tables; execution is limited to `service_role` (revoked from `PUBLIC`, `anon`, `authenticated`), which lowers but does not remove the concern. Fix before execution: `SET search_path = ''` (or `pg_catalog, public, pg_temp`) and schema-qualify every object; confirm function owner | Migration review | - | 0.5 | Fixed search path, qualified names, execute for `service_role` only | **Yes** |
| Backups | Unknown plan | - | - | owner | Daily backups confirmed (Pro plan); restore procedure documented | Yes (plan cost) |
| Private storage bucket for PDFs | Not started | - | - | owner 0.5 h | No public access; signed URLs only | - |
| Auth settings (confirm email, secure email change, rate limits, redirect URLs) | Partly | Existing templates | - | owner 1 h | Settings match the checklist | - |

### 4. Transactional email

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Provider chosen, data processing agreement, domain authentication (SPF, DKIM, DMARC) | Not started | - | - | owner 2-3 h | Test emails pass authentication; not in spam | **Yes** (provider = new processor; SDK or HTTP API) |
| Purchase confirmation on a durable medium (incl. consents given) | Planned | - | Checkout disclosures | 1 | Email received with required content | Yes (wording) |
| "Report ready" email (no results, account link) | Planned | - | PDF pipeline | 0.5 | No sensitive content; link requires login | Yes (wording) |
| Interim: Stripe's own payment receipts | Not enabled [CONFIRM] | - | - | owner 0.25 h | Receipt arrives for a test-mode payment | Yes ([LEGAL REVIEW] whether it suffices with the account page until our own confirmation exists) |

**Provider evaluation - Resend** (no account, DNS change or email without
approval; prices and terms [VERIFY] on the provider's site):

| Criterion | Resend | Notes |
| --- | --- | --- |
| Integration | HTTP API callable with `fetch` - **no new package needed** | SDK optional |
| Supabase auth emails | SMTP credentials usable as Supabase custom SMTP | Replaces Supabase's built-in sender, which is rate limited and not meant for production |
| Cost | Free tier (about 3,000 / month, daily cap) then about $20 / month | Launch volume fits the free tier |
| Deliverability | Domain verification with SPF, DKIM, DMARC | Use a sending subdomain (e.g. `send.archeloop.com`) so Google Workspace mail on the root domain is unaffected |
| Data protection | DPA available; US provider; sending region choice [VERIFY] | New processor: privacy-notice entry and transfer mechanism [CONFIRM - not assumed] |
| Alternatives | Postmark (transactional focus), Amazon SES (cheapest, more set-up), an EU-based provider (simpler transfers) | Compare DPA / region before choosing |

Recommendation: Resend or Postmark via plain HTTP calls; decide after the
DPA / transfer review. Emails never contain report results.

### 5. Authentication and account management

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Registration, verification, password reset | Done (existing) | Supabase Auth | - | - | Works on preview and production | - |
| Secure email change | Not started | - | Auth settings | 1 | Confirmation on old and new address | - |
| Order history + membership status | Not started | - | Entitlements | 1-2 | Shows only the user's own orders | - |
| Lost-email recovery | Not started | - | - | 0.5 (runbook) | Documented, verified, audit-logged manual process via Supabase dashboard | Yes (runbook) |
| Report library (view, download) | Not started | - | PDF pipeline | 2 | Section 7 | - |

### 6. Payment and entitlement architecture

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Central entitlements + legacy backfill (insert-only) | Ledger writes for new payments built (shadow, mock-tested); comparison logic built; backfill not started | `lib/payments/shadow.ts` | Migrations | 2-3 | Shadow report: zero unexplained `would_lose` differences for existing customers | **Yes** (before enforcement) |
| One report per purchase (checkout carries `report_id`) | Planned | - | Entitlements | 2-3 | Buying one report never unlocks another | Yes ([DECIDE] purchase model) |
| Pages use `getEntitlements` | Planned | - | Above | 2-3 | All 9 access checks replaced; regression tests pass | Yes (enforcement) |

### 7. PDF report delivery

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Proof of concept (print view rendered by local Chrome, synthetic data, no new packages) | Planned (payments plan 4.2.1) | - | - | 3-4 | Measured size / time / legibility for 3-4 loops | - |
| Print document design | Not started | Browser print audit: unsuitable (hang with cookie banner; invisible headings; unreadable wheel labels) | DESIGN_BIBLE review | 5-7 | Owner signs off sample PDFs for several loops | **Yes** (design) |
| Generation pipeline (headless Chromium, queue, retries, private storage, version stamp) | Not started | - | Storage bucket, dependency approval | 4-6 | 12 loops render; retries recover; tagged PDF opens offline | **Yes** (dependencies) |
| Secure downloads | Not started | - | Pipeline | 1 | Cross-user tests: no access to another customer's PDF | - |

### 8. Customer support

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Support contact route + response process | Partly (info@ address) | - | - | owner | Published contact; owner monitors | - |
| Runbooks: failed delivery, faulty PDF, refund, recovery, privacy request, deletion | Not started | - | Above features | 1-2 | Each runbook tested once on preview | Yes |
| Minimal admin actions (resend email, re-run generation) as protected server routes with audit log | Not started | - | Pipeline | 1-2 | Admin-only, re-authenticated, logged | - |

### 9. Privacy and consumer protection

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Checkout pre-contract information + digital-content / service consents + durable-medium confirmation | Designed (policy plan section 3.2) | - | Legal review | 2-3 | Unticked consents recorded with timestamp and wording version | **Yes** |
| Terms, privacy notice, cookie policy | Drafts with [CONFIRM] items | Tracking branch + policy plan | Owner facts, legal review | external | Professionally reviewed | **Yes** (publication) |
| Subscription-regime compliance (from 1 Jan 2027) | Designed | SI 2026/1365, SI 2026/1275 | Legal review | included above | Pre-contract key information, reminders, cooling-off, easy cancellation, durable-medium notices | **Yes** |
| Privacy requests + deletion (request flow; executed by runbook within one month) | Not started | - | Account page | 2-3 | Test request completed end to end on preview | Yes |
| Reference price claims | Flagged | Pricing audit | - | owner | Substantiated or removed | **Yes** |
| DPIA, lawful basis for report content, processor list | Not started | - | Legal adviser | external | Documented | Yes |

### 10. Google Analytics and Google Ads

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Consent-first tracking, verified purchases | Built (tracking branch) | 125 + 16 + 20 + 5 browser checks; residual uncertainty documented | - | done | Tag Assistant checks in production after release | **Yes** (release) |
| GA4 / Ads clean-up (`ads_conversion_Checkout_1`, user-provided data, automatic events, Ads link) | Owner in progress | - | - | owner | Only Purchase is Primary; no checkout-visit key event | - |
| Campaign activation | Paused | - | MSCL | owner | After launch gates | **Yes** |

### 11. SEO and Search Console

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Search Console domain verification, sitemap submitted | Unknown | `next-sitemap` generates sitemap / robots | - | owner 0.5 h | Sitemap processed; no coverage errors on key pages | - |
| Metadata audit (titles, descriptions, canonical, private pages `noindex`) | Not started | - | - | 1 | Account / report / API pages not indexable | - |

### 12. Mobile usability and accessibility

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Key journey at 400 px width (assessment, checkout, account, report library) | Not started | - | - | 1-2 + fixes | No horizontal scroll; tap targets usable | - |
| Accessibility basics (contrast, labels, keyboard, PDF tagging) | Not started | Print audit found contrast problems | - | 1-2 + fixes | Automated checks clean on key pages | - |

### 13. Monitoring, backups and costs

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Alerts: webhook failures, delivery failures, reconciliation discrepancies (email to owner) | Not started | - | Pipeline | 1-2 | Simulated failure produces an alert | - |
| Vercel plan suitable for commercial use; Supabase plan with backups | [CONFIRM] | - | - | owner | Plans confirmed | **Yes** (cost) |

### 14. End-to-end testing

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Full journey on isolated preview with Stripe test mode and Test Clocks | Not started | Existing suites: tracking, webhook, checkout | Preview project | 4-5 | Journey steps 1-11 pass; regression suites pass | - |
| Production smoke test after release (no live charge unless approved) | Not started | - | Release | 0.5 | Checklist complete | Yes |

### 15. Commercial launch and marketing

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Pricing and product copy for the new model | Draft wording | Policy plan section 9 | Legal review | 1-2 | COPY_GUIDE compliant; consistent everywhere | **Yes** |
| Existing-customer communication (legacy access preserved) | Not started | - | Legacy decisions | owner | Sent before switch | **Yes** |
| Advertising activation | Paused | - | All gates | owner | - | **Yes** |

### 16. Owner, complimentary and promotional access (design only)

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Owner product access (server-side entitlement for the verified owner user ID; not admin; no RLS bypass) | Designed (payments plan 14.1) | - | Ledger migration, or interim marked £0 legacy row | 0.5-1 | Tests in 14.9 | **Yes** (implementation; production grant) |
| Admin permission hardening (user-ID allowlist, re-auth, MFA, audit log) | Designed (14.2) | - | Audit log table | 1-1.5 | Non-admins refused; actions logged | Yes |
| Complimentary grants to existing accounts; revoke | Designed (14.3) | - | Admin hardening | 1-1.5 | No order / revenue / conversion created | **Yes** |
| Invitations (single-use, expiring, recipient-bound) | Designed (14.3) | - | Email provider | 2-3 | Concurrency and wrong-recipient tests | Yes |
| Paid promotions via Stripe promotion codes; Stripe Prices | Designed (14.4-14.5) | - | Stripe Prices migration | 2.5-3.5 | Discount verified; conversion = amount paid | **Yes** (live Stripe objects) |

## 5. Two-stage launch

### Stage 1 - controlled launch of the current products (proposal [DECIDE])

Sells what exists today (Report £19, Report + First Month Integration £29)
with the integrity, privacy and consumer-law basics in place. No PDF
promise, no promotions, no new commercial model.

| Go / no-go criterion | Evidence required |
| --- | --- |
| Hotfix live; `FOUNDING50` refused in production | Production check after deployment |
| Phase 1 in **legacy mode** released after real integration tests on the isolated preview (paid -> one order; redelivery -> one; unpaid / wrong amount -> none; DB failure -> 500 -> retry) | Preview test log; production smoke test without a live charge unless approved |
| Live Stripe endpoint subscribed to `checkout.session.async_payment_succeeded` / `_failed` | Stripe dashboard |
| Consent-first tracking released; Tag Assistant shows default-denied consent | Production check |
| Terms (incl. withdrawal / refund wording), privacy notice, cookie policy reviewed and published; checkout pre-contract information and digital-content consent live | Legal review sign-off |
| Monthly Integration subscription **either** compliant with the subscription-contract regime in force from 1 Jan 2027 (SI 2026/1365; regulations SI 2026/1275; applies to contracts made on or after that date, not to existing members) **or** new sign-ups paused until it is (pause option prepared, not active: policy plan 11) | Legal review [LEGAL REVIEW]; approval for any change to what is on sale |
| Confirmation on a durable medium (Stripe receipts as interim, if legal review accepts) | Test-mode receipt |
| Support contact and refund runbook; daily check of `[payments-alert]` logs | Runbook; log search saved |
| No-go if: any test-mode event writes to production, any unexplained order discrepancy, or open legal items on checkout wording | - |

### Stage 2 - minimum safe commercial launch (MSCL) of the new model

Go / no-go: shadow comparison with zero unexplained `would_lose`
differences; enforcement approved; PDF acceptance (4.2.1) and owner
sign-off; Stripe Test Clock lifecycle scenarios pass; cross-user security
tests pass; Customer Portal configured; subscription-regime notices live;
existing-customer communication sent.

### MSCL scope

**Essential for launch**: workstreams 1-16 rows above, with these
simplifications: Stripe Customer Portal for billing and cancellation;
Supabase dashboard for auth administration; lost-email recovery,
data-export and deletion **executed by documented runbooks** (customer
requests in-app; owner completes within one month); minimal protected
admin routes only for delivery problems; alerts by email.

**After launch (not prerequisites)**:

- Comprehensive custom admin dashboard.
- Fully automated exceptional account recovery.
- Fully automated self-service deletion and data export (manual runbooks
  first).
- Promotions (Stripe promotion codes) and invitations, unless needed
  earlier (workstream 16); owner access and direct complimentary grants may
  come sooner if approved.
- Inactivity review automation; retention clean-up jobs.
- Advanced marketing automation; newsletters.
- Mobile app and App Store / Google Play billing.
- Report replacement tooling beyond the runbook.

## 6. Critical path (estimate, one engineer + owner tasks)

| Week | Engineering (local / preview) | Owner (dashboards, decisions) | Parallel |
| --- | --- | --- | --- |
| 0 | Phase 1 code done locally (mock-tested); release branch and quarantine built (done 23 Dec) | Hotfix deployed (done); authenticated hotfix checks; run audit SQL; create preview Supabase project (payments plan 8.1) | Legal review of policy plan and checkout wording starts |
| 1 | Phase 1 real integration tests on preview; checkout disclosures (draft wording); PDF proof of concept | Approve Phase 1 legacy-mode release; Stripe endpoint events; Stripe receipts | Google clean-up |
| 2-3 | **Stage 1 release** (tracking + Phase 1 legacy mode + disclosures) once legal texts are ready; migration on preview, shadow mode there; legacy backfill | Publish reviewed legal texts; subscription-regime decision; email provider + DNS; confirm plans and backups | Advertising decision for Stage 1 |
| 3-4 | Per-report purchase; subscription lifecycle; Customer Portal; order history; checkout disclosures (draft wording) | Configure Customer Portal; approve dependencies for PDF | Legal review continues |
| 5-7 | Print document + PDF pipeline + report library + emails | Approve PDF samples | SEO / mobile / accessibility audit |
| 8 | Privacy request + deletion flow and runbooks; alerts; reconciliation | Approve runbooks and final wording | - |
| 9-10 | End-to-end testing on preview; fixes; shadow report review | Approve enforcement; approve legal texts | Existing-customer communication |
| 11 | Release (staged: hotfix and payment integrity already live earlier) | Production approvals; smoke test | Advertising decision |

Earliest safe Stage 1: about **2-3 weeks**, paced mainly by legal review
and the preview project, not engineering. MSCL (Stage 2): about **9-10
weeks** if decisions, preview project and legal review do not block; the
largest single item is PDF delivery (about 2.5 weeks). Blocking dependencies: preview Supabase project
(blocks all migrations), dependency approval (blocks PDF pipeline), legal
review (blocks publishing terms and checkout wording), email provider
(blocks confirmations).

The earlier "earlier advertising" option is now Stage 1 (section 5).

## 7. Estimated monthly operating costs (verify current prices)

| Item | Estimate |
| --- | --- |
| Vercel Pro (commercial use requires a paid plan) | about $20 per member |
| Supabase Pro (daily backups, storage, auth) | about $25 base |
| Transactional email | free tier to about $20 |
| PDF generation | fractions of a penny per report (within included compute at launch volumes) |
| Storage | about 1-3 MB per report; within included quota for the first tens of thousands |
| Stripe | per-transaction card fees, plus Billing fees on subscription revenue |
| Domain, Google Workspace, legal review | existing / one-off |

Fixed platform cost roughly **£60-90 per month** before transaction fees.

## 8. Recommended first implementation phase after the hotfix

**Phase 1 - payment integrity foundation**: idempotent and recoverable
webhook (event log, 500 on failure, `payment_status` and delayed
payments, test-mode gate), entitlements table with insert-only legacy
backfill in shadow mode, one Stripe Customer per user, daily
reconciliation report. It fixes live risks (lost and duplicate orders)
under every commercial model, and everything else builds on it.

**Status (22 Dec)**: implemented locally and mock-tested on
`phase1/payment-integrity` (payments plan 3.6), **not committed, merged
or deployed**. Next: real integration tests on the preview project; the
migration and shadow mode only after approval. Stripe customer per user is
not yet built (mapping alerts only).

## 9. Decisions log

| Date | Decision |
| --- | --- |
| Dec 2026 | Consent-first Google tracking; no remarketing / enhanced conversions; no GTM container |
| 22 Dec | Stripe webhook test-mode safeguard approved and built (tracking branch) |
| 22 Dec | Retire `FOUNDING50` completely; preserve existing access; PR for review approved |
| 22 Dec | Architecture (orders / entitlements / subscriptions / events / promo redemptions) approved in principle |
| 22 Dec | Lifecycle policies approved in principle (end of paid period; 7-day grace once; refund and dispute rules; shadow mode first) |
| 22 Dec | Bundle duration unchanged pending promise audit |
| 22 Dec | Commercial model amendment: no mandatory 90-day expiry, reminders or 120-day deletion; standalone PDF; report library; self-service |
| 22 Dec | Commercial direction approved for planning: 12-month minimum online access, 60-day notice, no lifetime guarantee, reports independent of membership (all subject to legal review) |
| 22 Dec | Phase 1 payment integrity approved for local implementation with mock tests; owner, complimentary and promotional access approved for design only |
| 22 Dec | Hotfix PR #1 merged (`3c5a2c6`) and deployed to Production; unauthenticated checks passed; authenticated checks outstanding; recovery is fix-forward only |
| 23 Dec | `release/payment-integrity` created from main with payment files only (no tracking); payment quarantine and draft migrations built (unexecuted); Stripe CLI installed (test mode only, not logged in); Resend chosen for planning |

## 10. Remaining decisions [DECIDE]

1. One report per purchase; pricing of retakes.
2. Legacy: PDFs for existing report buyers; bundle buyers' permanent
   Integration; `FOUNDING50` / `FOUNDINGFREE` holders after the audit.
3. Deletion with an active membership (immediate vs end of period; refund).
4. Retention periods and inactivity review (accounting and legal review).
5. Reference price claims.
6. Earlier advertising option (section 6).
7. Email provider; approval of PDF rendering dependencies.
8. Stage 1 go-ahead and whether to activate the prepared pause on new
   monthly sign-ups from 1 Jan 2027 until the compliance items in policy
   plan 11 are live (existing members unaffected).
9. Interim owner access before enforcement (payments plan 14.1).
10. Promotions at Stage 1 (recommended: none) and the move to Stripe
    Prices (14.5).

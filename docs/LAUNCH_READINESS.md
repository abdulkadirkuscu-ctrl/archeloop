# Launch readiness - master plan

Status as of 22 Dec 2026. Production runs `main` @ `1bab45b` (deployed
18 Jul 2026). **Nothing below is merged, deployed or published without the
owner's explicit approval.**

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
| Retire all access codes | Built; [PR #1](https://github.com/abdulkadirkuscu-ctrl/archeloop/pull/1) open for review (`008719a` + test `3522292`) | 51/51 route checks (`scripts/checkout-promo-e2e.mjs` on the hotfix branch); control run shows production grants free `private_access` | - | done | Production refuses any code with the message; no order or Stripe session created; no-code checkout unchanged | **Yes** (merge + deploy) |
| Historical redemption audit | Planned | Read-only SQL in PR description | Hotfix deployed | owner 1 h | Counts reviewed; decision on legacy access recorded | Yes (decision) |

### 2. Stripe

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Test-mode webhook gate | Built (tracking branch `11e9a61`) | 16 unit + 38 route checks | - | done | Test events never write in production | Yes (release) |
| Idempotent, recoverable webhook; 500 on failure; `payment_status` and delayed payments | Planned | - | Preview DB, migrations | 5-6 | Duplicate / concurrent / crashed events produce exactly one order; DB failure retried | Yes (migration) |
| Live endpoint event subscriptions extended | Not started | - | Webhook rebuild | owner 0.5 h | Endpoint lists the handled events | Yes |
| One Stripe Customer per user | Planned | - | Migrations | 1 | Every new purchase has a customer | - |
| Customer Portal (billing, invoices, cancel at period end) | Not started | - | Customer per user | owner 1 h + 1 | Portal opens for the signed-in user only; cancellation ends at period end | Yes (portal settings) |
| Subscription lifecycle (renewal, failed payment + 7-day grace once, refunds, disputes) | Planned | - | Entitlements | 4-5 | Stripe Test Clock scenarios pass | Yes (enforcement) |
| Daily reconciliation report | Planned | - | Entitlements | 1-2 | Discrepancy report produced; never auto-revokes | - |

### 3. Supabase

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Separate preview project | Not started | Guide on tracking branch | - | owner 1-2 h | Preview writes land only in the preview project | - |
| Migrations (event log, entitlements, subscriptions, deliveries, order columns, environment marker, audit log) | Draft SQL | Payments plan Appendix A | Preview project, duplicate audit | 2-3 | Applied to preview; RLS on; functions executable by service role only | **Yes** |
| Backups | Unknown plan | - | - | owner | Daily backups confirmed (Pro plan); restore procedure documented | Yes (plan cost) |
| Private storage bucket for PDFs | Not started | - | - | owner 0.5 h | No public access; signed URLs only | - |
| Auth settings (confirm email, secure email change, rate limits, redirect URLs) | Partly | Existing templates | - | owner 1 h | Settings match the checklist | - |

### 4. Transactional email

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
| Provider chosen, data processing agreement, domain authentication (SPF, DKIM, DMARC) | Not started | - | - | owner 2-3 h | Test emails pass authentication; not in spam | **Yes** (provider = new processor; SDK or HTTP API) |
| Purchase confirmation on a durable medium (incl. consents given) | Planned | - | Checkout disclosures | 1 | Email received with required content | Yes (wording) |
| "Report ready" email (no results, account link) | Planned | - | PDF pipeline | 0.5 | No sensitive content; link requires login | Yes (wording) |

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
| Central entitlements + legacy backfill (insert-only) | Planned | - | Migrations | 3-4 | Shadow report: zero unexplained differences for existing customers | **Yes** (before enforcement) |
| One report per purchase (checkout carries `report_id`) | Planned | - | Entitlements | 2-3 | Buying one report never unlocks another | Yes ([DECIDE] purchase model) |
| Pages use `getEntitlements` | Planned | - | Above | 2-3 | All 9 access checks replaced; regression tests pass | Yes (enforcement) |

### 7. PDF report delivery

| Requirement | Status | Evidence | Depends on | Effort | Acceptance | Approval |
| --- | --- | --- | --- | --- | --- | --- |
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

## 5. MSCL scope

**Essential for launch**: workstreams 1-15 rows above, with these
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
- Promotional code system (no codes exist after the hotfix).
- Inactivity review automation; retention clean-up jobs.
- Advanced marketing automation; newsletters.
- Mobile app and App Store / Google Play billing.
- Report replacement tooling beyond the runbook.

## 6. Critical path (estimate, one engineer + owner tasks)

| Week | Engineering (local / preview) | Owner (dashboards, decisions) | Parallel |
| --- | --- | --- | --- |
| 0 | - | Approve and deploy hotfix; run audit SQL | Legal review of policy plan starts |
| 1-2 | Phase 1: webhook rebuild, event log, entitlements + legacy backfill (shadow), Stripe customer per user | Create preview Supabase project; private bucket; email provider + DNS; confirm plans and backups | Google clean-up; print document design brief |
| 3-4 | Per-report purchase; subscription lifecycle; Customer Portal; order history; checkout disclosures (draft wording) | Configure Customer Portal; approve dependencies for PDF | Legal review continues |
| 5-7 | Print document + PDF pipeline + report library + emails | Approve PDF samples | SEO / mobile / accessibility audit |
| 8 | Privacy request + deletion flow and runbooks; alerts; reconciliation | Approve runbooks and final wording | - |
| 9-10 | End-to-end testing on preview; fixes; shadow report review | Approve enforcement; approve legal texts | Existing-customer communication |
| 11 | Release (staged: hotfix and payment integrity already live earlier) | Production approvals; smoke test | Advertising decision |

Total: about **10-11 weeks** to MSCL if decisions, preview project and
legal review do not block; the largest single item is PDF delivery
(about 2.5 weeks). Blocking dependencies: preview Supabase project
(blocks all migrations), dependency approval (blocks PDF pipeline), legal
review (blocks publishing terms and checkout wording), email provider
(blocks confirmations).

Option for earlier advertising [DECIDE]: release the tracking branch plus
payment integrity (Phase 1) and checkout disclosures for the **current**
products in about 3-4 weeks, then switch to the new model at MSCL.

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
Code and mock-based tests can start locally now; migrations and database
tests need the preview Supabase project and approval.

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

## 10. Remaining decisions [DECIDE]

1. One report per purchase; pricing of retakes.
2. Legacy: PDFs for existing report buyers; bundle buyers' permanent
   Integration; `FOUNDING50` / `FOUNDINGFREE` holders after the audit.
3. Deletion with an active membership (immediate vs end of period; refund).
4. Retention periods and inactivity review (accounting and legal review).
5. Reference price claims.
6. Earlier advertising option (section 6).
7. Email provider; approval of PDF rendering dependencies.

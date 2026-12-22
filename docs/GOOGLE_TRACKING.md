# Google Analytics & Google Ads tracking

Status: On branch `feature/google-ads-conversion-tracking`, pending preview
verification. Not live; not merged.
Owner: ArcheLoop

This document describes how ArcheLoop measures website usage and advertising
conversions while protecting visitor privacy. Read it before changing anything
in the files listed below.

The implementation uses the Google tag (gtag.js) directly. Google Tag Manager
is **not** used; do not add a GTM container (e.g. `GTM-WV8MPQDV`) alongside it.

---

## IDs

| Purpose | ID |
| --- | --- |
| Google Analytics 4 | `G-D3WC89FT4W` |
| Google Ads tag | `AW-18648675457` |
| Purchase conversion | `AW-18648675457/J1btCJakwtEdEIHpsLxF` |

---

## Website-level switch (fail-closed)

All Google tracking is controlled by one build-time environment variable:

| `NEXT_PUBLIC_GOOGLE_TRACKING` | Behaviour |
| --- | --- |
| `on` | Cookie banner, footer "Cookie Settings" and Google tags run as described below. |
| unset / anything else | **Off.** No banner, no footer link, no Google script, no events, no purchase verification calls, and any leftover `_ga*` / `_gcl_*` / `_gac_*` cookies are removed on the next page view. |

It defaults to **off**, so merging this code changes nothing until the
variable is set in the hosting environment. It is inlined at build time:
changing it requires a redeploy (no code change).

### Host safeguard (live measurement only in production)

Even with `NEXT_PUBLIC_GOOGLE_TRACKING=on`, Google measurement runs only when
the page is served from a production host: `www.archeloop.com` or
`archeloop.com` (`lib/analyticsPrivacy.ts` → `isProductionHost`,
`lib/consent.ts` → `measurementMode`).

| Host | Measurement |
| --- | --- |
| `www.archeloop.com`, `archeloop.com` (exact match, case-insensitive) | **live** |
| Vercel previews, `*.vercel.app` aliases (including of production deployments), `staging.archeloop.com`, `www.archeloop.com.evil.example`, a trailing-dot `www.archeloop.com.`, any other host | **blocked**, no override: the banner and consent choices still work (so they can be tested), but no Google script loads and nothing is sent |
| `localhost` / `127.0.0.1` without the harness opt-in | **blocked** |
| `localhost` / `127.0.0.1` with the harness opt-in browser flag **and** an answered probe (`archeloop-harness.invalid`, only an intercepting harness can answer) | **harness**: runs; the harness intercepts and blocks every Google request; GA4 config also carries `traffic_type: internal`. Flag without an answered probe → blocked. |

The hostname check is an exact set lookup on `window.location.hostname`
(no suffix or substring matching) and every unlisted host fails closed.
The harness opt-in is a `localStorage` flag set only by the harness and
honoured **only on localhost**: it cannot switch on measurement on any
deployed host (preview or production), and on production hosts it is
ignored (they are live regardless). It does not relax consent, URL
sanitising, the Ads safe-context check or the navigation pin.

### Stripe test mode

The verification endpoint refuses any Checkout Session whose Stripe
`livemode` flag is not `true` (checked server-side from Stripe's own object,
not from the deployment's name). Test-mode purchases therefore never produce
a GA4 `purchase` or Google Ads `conversion`, on any host. Purchase event
generation is still tested end to end by the harness, which mocks the
verification response, and by `lib/checkoutConversion.test.ts`.

**Order creation (webhook test-mode safeguard).** Two code paths write
orders that grant access. The Stripe one is now gated:

- `app/api/stripe-webhook/route.ts` asks `lib/stripeWebhookMode.ts` before
  handling any signature-verified event:

  | Event | Normal deployment (production, or a preview without the opt-in) | Isolated test deployment |
  | --- | --- | --- |
  | `livemode: true` | processed exactly as before | ignored (200, no write) |
  | `livemode: false` (test mode) | ignored (200, no write) | processed |
  | `livemode` missing or not a boolean on the signed event, event and object flags disagree, or (for `checkout.session.completed`, the only type that writes) missing on the object | rejected (400, no write) | rejected (400, no write) |

  Events of types the webhook does not handle are not rejected merely
  because their object type has no `livemode` field (they write nothing,
  and failing them could make Stripe disable the live endpoint). New
  handlers that write must be added to `WRITING_EVENT_TYPES`.

  "Isolated test deployment" requires **all** of: `VERCEL_ENV` is not
  `production`; `NEXT_PUBLIC_SITE_URL` is a valid URL whose host is not
  `www.archeloop.com` / `archeloop.com`; and the server-only variable
  `STRIPE_TEST_ORDERS_SUPABASE_URL` equals that deployment's
  `NEXT_PUBLIC_SUPABASE_URL`. Anything missing or malformed fails closed.
  The code **cannot itself prove** that the named database is separate from
  production - setting the variable is a deliberate declaration that it is.
  Set it only on a Preview environment whose Supabase variables point to a
  separate project (see [PREVIEW_DATABASE.md](PREVIEW_DATABASE.md)); never
  in Production (where it is ignored anyway).

  What a processed event writes is unchanged. Ignored events return 200 so
  Stripe does not retry them; rejected ones return 400 and appear as failed
  deliveries in the Stripe dashboard. Ignored / rejected events are logged
  with the event type and ID only. Events that pass the gate go to
  `lib/payments/processor.ts` (Phase 1 payment integrity, branch
  `phase1/payment-integrity`, **not deployed**): a checkout only creates
  an order when the session is complete and paid at the catalogue price,
  currency and mode for a known user; a redelivered event or session never
  creates a second order; a database error returns 500 so Stripe retries.
  Renewal, cancellation, refund and dispute events change nothing in the
  default mode (existing access is preserved); with `PAYMENTS_LEDGER=shadow`
  they update the new entitlement ledger, which nothing reads for access
  yet. Every type the processor acts on is listed in `WRITING_EVENT_TYPES`.

- `app/api/checkout/route.ts` on this branch still inserts a
  `private_access` order for the `FOUNDING50` code without Stripe.
  **A fix is prepared, not deployed:** PR #1 (`hotfix/retire-founding50`)
  refuses every promotional code before any order or Stripe session is
  created. Until it is merged and deployed, the code works in production
  and on any preview that shares the production database, creating **real
  production entitlements** - as do sign-ups, reports, activations and
  feedback, which are ordinary production writes. Do not use it (or log in
  at all) on a preview that shares the production database. See also
  "Pre-existing technical debt".

Tests: `node --experimental-strip-types lib/stripeWebhookMode.test.ts`
(decision rules) and `scripts/stripe-webhook-e2e.mjs` (signed events sent to
the built route, every database write recorded by a loopback mock; usage in
the script header). Run against the unpatched route, the end-to-end test
fails 11 checks (test-mode and unverifiable events wrote paid orders),
confirming it detects the gap.

---

## Files

| File | Role |
| --- | --- |
| `app/layout.tsx` | Consent Mode v2 defaults (all denied) before anything else runs |
| `app/components/GoogleTag.tsx` | Loads gtag.js after consent, configures destinations, sanitised pageviews, Ads navigation pin, verified purchases |
| `app/components/CookieConsent.tsx` | Banner + settings (Accept all / Reject all / Cookie settings) |
| `app/components/CookieSettingsButton.tsx` | Footer "Cookie Settings" link |
| `lib/consent.ts` | Kill switch, stored consent, Consent Mode mapping, withdrawal, cookie removal |
| `lib/analytics.ts` | The only API for sending events to Google |
| `lib/conversionStore.ts` | Local, 48-hour record of purchases pending / already sent per destination |
| `lib/analyticsPrivacy.ts` | URL / referrer / title sanitising, raw-URL safety checks, event parameter allowlist |
| `lib/checkoutConversion.ts` | Rules for a verifiable paid purchase |
| `app/api/checkout/conversion/route.ts` | Authenticated, read-only Stripe verification |
| `lib/stripeWebhookMode.ts` | Webhook test-mode safeguard (which events may write orders) |
| `app/api/stripe-webhook/route.ts` | Existing webhook; now gated by `lib/stripeWebhookMode.ts` |
| `scripts/tracking-e2e.mjs` | Automated browser harness (intercepts and blocks all Google requests) |
| `scripts/stripe-webhook-e2e.mjs` | Route-level webhook test with a loopback mock database |

Unit tests: `node --experimental-strip-types lib/analyticsPrivacy.test.ts`,
`node --experimental-strip-types lib/checkoutConversion.test.ts` and
`node --experimental-strip-types lib/stripeWebhookMode.test.ts`. Browser
harness: see "Automated tracking harness".

---

## Consent model (Consent Mode v2, basic)

| Visitor choice | Scripts loaded | Destinations configured | Consent Mode |
| --- | --- | --- | --- |
| No choice yet | None | None | all denied |
| Reject all | None | None | all denied |
| Analytics only | gtag.js (GA4) | GA4 | analytics_storage granted |
| Advertising only | gtag.js (Ads) | Ads, on demand only (see below) | ad_storage + ad_user_data granted |
| Accept all | gtag.js (GA4) | GA4; Ads on demand only | analytics_storage, ad_storage, ad_user_data granted |

`ad_personalization` is never granted. Google Signals and ad personalisation
signals are disabled in the tag configuration. Enhanced conversions are not
enabled in code (see "Required configuration" for the matching Google-side
settings).

Withdrawing a purpose (footer → Cookie Settings) updates Consent Mode to
denied, sets the `ga-disable-<ID>` flag, removes `_ga*` / `_gcl_*` / `_gac_*`
cookies on all parent domains and reloads the page so no Google script
remains running. Purchases still waiting to be sent are dropped once no
measurement purpose remains (see "Local purchase records").

Visitors who accepted the old analytics-only banner keep GA4, but are asked
again because advertising measurement is a new purpose. Visitors who rejected
it are not asked again.

---

## Google Ads destination: on demand, fail-closed

Testing showed the Google Ads tag reports the **raw browser URL** and its
own record of the **previous in-app URL** in some requests (`ccm/collect`
pings, the conversion `top=` field), ignoring the sanitised `page_location`
/ `page_referrer`. Protection therefore does not rely on Google's settings:

1. **On demand only.** `AW-18648675457` is configured only on an ad landing
   page (URL has `gclid` / `gbraid` / `wbraid`, so the conversion linker can
   store the click) or immediately before sending a verified purchase.
2. **Safe context only.** Even then, only if the raw URL equals its
   sanitised form, there has been no in-app navigation since the page
   loaded, and `document.referrer` is external or itself clean. Otherwise a
   purchase stays queued for a later page load (normally `/account` straight
   after the Stripe redirect qualifies).
3. **Navigation pin.** Once configured, the page's address is pinned: any
   in-app navigation to another path or query (Next.js links, `router.push`,
   `history.pushState/replaceState`) becomes a full page load, and back /
   forward to another address reloads. The new document starts without the
   Ads destination, so the Ads tag only ever observes the clean address it
   was configured on - including on page exit. Same-address updates (history
   state, site-authored `#anchors`) are allowed.
4. **Defence in depth only:** undocumented `ae_block_*` config keys asking
   the Ads tag not to run automatic in-page events. Testing confirmed all
   privacy checks pass with these keys removed; they are not relied on.

### User experience impact of the navigation pin

The pin only applies to the single page view in which the Ads destination
was configured, i.e. at most:

- the **ad landing page view** (advertising consent + `gclid` / `gbraid` /
  `wbraid` in a clean URL), and
- the **`/account` page view straight after a Stripe purchase** (advertising
  consent).

In that page view, clicking an in-app link (navigation bar, footer, in-page
`<Link>`s) performs a full page load instead of a client-side transition.
The next page is a normal document without the Ads destination, so the site
behaves normally from then on. It never applies with tracking switched off,
advertising declined, or on any other page view.

Checked against the current code:

| Area | Impact |
| --- | --- |
| Assessment progress | None. Answers are held in page state and the URL never changes while answering; the assessment's exits (to checkout, to login) were already full page loads. Leaving the assessment via a nav link loses in-progress answers with or without the pin. |
| Form state | None in practice. Public pages have no forms (contact uses `mailto:`); login / signup / password forms are on private pages, where the Ads destination is never configured. |
| Checkout | None. Checkout already uses plain links and `window.location.href` (to Stripe, to login); the `FOUNDING50` path shows its confirmation without navigating. |
| `/account` after purchase | Links from that page view (e.g. to the report or Integration Hub) are full page loads: slightly slower, no data lost (session is cookie-based). |
| Speed / feel | A full load is slower than a client transition and resets scroll to the top; Next.js may briefly render the next page before the reload. Back / forward use the browser cache where possible. |
| `#anchors` | Unaffected (same-address updates are allowed). |

### Residual uncertainty (read before relying on these protections)

These protections are layered and tested, but they are **not guaranteed**.

**Unexplained test failure (21 Dec 2026).** In one full harness run, the
check "the string `control-loop` appears in no Google request" failed in the
navigation-pin scenario, while the global raw-URL check in the same run
passed. That run's raw requests were not recorded (the harness only logged
pass / fail then), so the request, destination and field could not be
identified afterwards. It is treated as a **potential genuine leak** until
shown otherwise.

What was done:

- Reviewed the Next.js 16 router source: its navigations call the current
  `window.history.pushState`, i.e. the pin's wrapper, so they cannot bypass
  the pin. Found a real timing window: Next.js renders the new route before
  calling `pushState`, so the old document briefly shows the new page's
  content while the full reload is pending (longer on slow connections).
- Found a gap in the harness: the global raw-URL check decoded values only
  once, so a raw URL double-encoded inside a Google parameter would have
  been missed by it but caught by the substring check - consistent with the
  observed result. All leak checks now decode repeatedly.
- Found that several earlier pin checks used script-created `<a>` elements,
  which always do full page loads and so did not exercise the pin for link
  clicks (the `pushState` checks did). Real Next.js `<Link>` checks, with a
  client-side control case, were added.
- Added Google-host-only request classification, a per-request log
  (`TRACKING_E2E_LOG`) and exact failure locations, and a stress suite:
  slow network, gtag.js delayed by 4 s, both together, rapid chained
  navigation, `pushState` to sensitive addresses, rapid back / forward,
  withdrawing advertising during navigation, page exit during a pending
  navigation, and the post-purchase page.
- Result: not reproduced. See "Test record" below for the run counts.

Found on 22 Dec 2026: **test runs had been overlapping in the same browser.**
A harness batch from the previous evening was still running its main suite
the next morning alongside a new run, and earlier on 21 Dec a crashed run
(before tab clean-up existed) left its tab open. Concurrent runs share the
browser's storage and cookies (so they overwrite each other's consent and
test state), and a tab whose harness has disconnected is **no longer
intercepted**. This is a concrete candidate explanation for the original
failure - another run's or an orphaned tab's state leaking into the checked
run - but it was not proven for that specific run.

Possible test traffic in live GA4: an orphaned test tab with consent and the
(then flag-only) harness opt-in could have sent real requests to the live
GA4 / Google Ads destinations from `localhost` on 21-22 Dec 2026. Such GA4
hits carry `traffic_type=internal` and page addresses cleaned to
`www.archeloop.com`; purchase conversions could not have been sent (they
need the mocked verification response). To check: in GA4, filter by the
"Traffic type" / internal traffic dimension for those dates.

Safeguards added in response:

- Harness mode now also requires a live probe on every page load:
  `https://archeloop-harness.invalid/probe` must be answered by an
  intercepting harness. `.invalid` never resolves, so without the harness the
  request fails locally, contacts no one, and measurement stays blocked
  (tested: "orphan simulation").
- The harness refuses to start while another tab on the target site is open,
  closes its own tab on every exit path, and the verification runs are now
  executed strictly one at a time from a single script.

Root cause of the 21 Dec failure: **not established.** Plausible
explanations are the overlapping / orphaned test runs above, another
harness attribution or timing artefact, or a genuine leak path that only
occurs under conditions not reproduced. Known limits of the testing:

- Chrome only (headless). Safari and Firefox differ in back/forward cache,
  referrer handling and timing.
- Google responses are blocked in tests, so behaviour after successful
  Google responses (cookies, redirects, follow-up requests) is not observed.
- Google changes gtag.js / tag containers server-side at any time; the
  container flags observed (e.g. automatic event detection) were still on
  during testing.
- The pin intercepts the History API. If a future Next.js version navigates
  with the Navigation API instead (its source has a TODO for this), the pin
  would need updating; the Ads safe-context check would still apply at
  configuration time.
- Browser extensions and unusual navigation (e.g. middle-click, prerender)
  were not tested.

**Test record (final, 22 Dec 2026).** Built and served from a copy of the
working tree outside OneDrive; each suite run alone in a fresh browser; the
served build verified before testing:

| Suite | Result | Google requests inspected |
| --- | --- | --- |
| `main` (incl. host block, orphan-tab simulation, real `<Link>` pin) | 125 / 125 | 300 |
| `stress` (normal, slow network, delayed gtag.js, both) | 16 / 16 | 234 |
| `preview` (blocked host, banner, regressions) | 20 / 20 | 0 - nothing sent |
| `killswitch` | 5 / 5 | 0 - nothing sent |

An independent, fully decoded scan of all 534 logged requests found no
sensitive marker, only origin-only Referer headers, and raw page addresses
only for clean landing / purchase pages (`/?gclid=…`, `/`, `/account`,
`/assessment`). Since the original failure, the `control-loop` check has not
failed again in any valid run (6 full `main` runs, 5 `stress` runs and 11
targeted pin repeats). This lowers, but does not remove, the uncertainty
described above.

Mitigations in place regardless: the Ads destination only runs on ad
landing pages and the post-purchase page, private pages never configure
it, and the website kill switch can turn all tracking off.

Testing-environment caveat: twice during testing the local `.next` build
output was damaged on disk (most likely by OneDrive syncing inside the
project folder), which made pages load without their scripts. One such run
"passed" the stress checks with zero Google requests. The harness now
refuses to run on an incomplete build (sanity check) and fails any stress
condition that produced no Google traffic, so a broken build can no longer
pass vacuously. This affects local testing only, not Vercel builds.

### Attribution limitations caused by these safeguards

- **Restricted landing pages.** The click is only stored when the landing
  page is a public, non-generalised page whose URL carries only allowlisted
  parameters (e.g. `/`, `/assessment`, `/what-is-archeloop`, `/checkout`).
  Landing on `/loops/<slug>`, `/archetypes/<name>`, a private page, or with
  any other URL parameter (e.g. `utm_term`, `utm_content`, `fbclid`) means
  no Ads tag runs and that visit's purchase cannot be attributed. Set ad
  final URLs and tracking templates accordingly, and restrict Performance
  Max **Final URL expansion** to eligible pages (or turn it off).
- **Delayed consent.** If a visitor accepts advertising on a later page
  rather than the landing page, the click ID is no longer in the URL and is
  not stored. Their purchase can still be sent as a conversion, but Google
  Ads will usually be unable to attribute it to the ad.
- **Advertising declined.** No Ads data at all (by design). With analytics
  consent the purchase is still measured in GA4.
- **Ad blockers / browser protections** may block Google requests entirely;
  these purchases are not recorded.
- **Basic consent mode** sends nothing before consent, so Google cannot model
  unconsented conversions. Expect reported conversions below actual sales.

---

## What is sent to Google

Events (anything else is blocked by the allowlist):

| Event | Destination | Consent needed | Parameters |
| --- | --- | --- | --- |
| `page_view` | GA4 | analytics | page fields only (public pages only) |
| `assessment_start` | GA4 | analytics | none |
| `assessment_complete` | GA4 | analytics | none |
| `begin_checkout` | GA4 | analytics | `items: [{ item_id: report / integration / bundle }]` |
| `purchase` | GA4 | analytics | `transaction_id`, `value`, `currency`, `items: [{ item_id }]` |
| `conversion` | Google Ads | advertising | `send_to`, `transaction_id`, `value`, `currency` |

GA4 `purchase` and the Google Ads `conversion` are independent: analytics
consent alone gives GA4 only, advertising consent alone gives Google Ads
only, both give both. Each is sent at most once per purchase.

Page fields (set via `gtag('set')` and in each `config` call, so GA4's own
automatic events use them too):

- `page_location`: rebuilt from an allowlist. Fragments removed. Query string
  removed except `gclid`, `gbraid`, `wbraid` (Google click IDs, letters,
  digits, `_`, `-` only) and `utm_source`, `utm_medium`, `utm_campaign`,
  `utm_id` (letters, digits, `.`, `_`, `-`, max 64 chars, no run of 7+
  digits). `utm_term` and `utm_content` are always removed because they can
  carry free text such as search keywords. Use short slug-style labels in
  ArcheLoop's own campaign links (e.g. `utm_campaign=pmax_uk_launch`).
- Private pages (`/account`, `/admin`, `/auth/*`, `/report/<id>`,
  `/integration-home`, `/integration/<slug>`, `/monthly-review`,
  `/progress-dashboard`, `/trigger-history`, `/triggered-intelligence`): no
  pageviews; any event fired there uses a generalised path and no query.
- `/report/<id>`, `/loops/<slug>`, `/archetypes/<name>`, `/integration/<slug>`
  are generalised to template paths, so a page visit cannot reveal a result.
- `page_referrer`: external referrers reduced to origin (e.g.
  `https://checkout.stripe.com/`); internal referrers sanitised.
- `page_title`: generic "ArcheLoop" on private / generalised pages.

Assessment answers, Shadow Loops, archetypes, elements, nervous system
patterns, reflections, report IDs, emails and auth tokens are never sent.
The Stripe Checkout Session ID is sent only as the purchase
`transaction_id`, never in addresses or referrers.

Context note: `assessment_start` / `assessment_complete` reveal only that a
visitor used the free assessment, which is the site's main public activity.
They carry no answers, scores or results.

---

## Purchase measurement

1. Stripe redirects to `/account?checkout=success&session_id={CHECKOUT_SESSION_ID}`.
2. Before any Google command runs:
   - analytics **or** advertising consent granted: the session ID is queued
     in the local purchase record and `session_id` / `checkout=success` are
     removed from the address bar;
   - both declined: removed from the address bar and discarded;
   - no choice yet: left in place (no Google script is loaded) until the
     visitor chooses.
3. Once gtag.js has loaded, the browser calls `POST /api/checkout/conversion`.
   The server:
   - requires a signed-in Supabase user (401 → retried);
   - retrieves the session from Stripe (failures → 503, retried);
   - requires `status = complete`, `payment_status = paid`;
   - requires Stripe `livemode = true` (test-mode sessions → 422, never sent);
   - requires `metadata.user_id` to equal the signed-in user (else 404);
   - requires a known product with the correct mode (report/bundle:
     payment; integration: subscription);
   - requires `amount_total > 0` and a valid currency;
   - requires the session to be under 24 hours old;
   - returns only `transactionId`, `value`, `currency`, `product`, with
     `Cache-Control: private, no-store`.
4. The browser sends the GA4 `purchase` (analytics consent) and/or the
   Google Ads `conversion` (advertising consent, safe context - otherwise
   deferred to a later page load without delaying GA4), each with
   `transaction_id` = Stripe Checkout Session ID.
5. Each destination is recorded as "dispatched" only in gtag's
   `event_callback`, and only after gtag.js has loaded. This is **not**
   confirmation that Google received or recorded the event: gtag also
   fires `event_callback` when `event_timeout` (3 s) expires, e.g. if the
   request is blocked or the network drops. Google Ads / GA4 reporting is
   the only source of truth.
6. Permanent failures (not paid, not owner, unknown product, zero value,
   expired) drop the pending entry. Temporary failures keep it and retry
   (3 attempts per page view, again on later page views, max 48 hours).

Duplicate protection: in-flight guard, per-destination "sent" records,
session ID removed from the URL, and Google de-duplicates by
`transaction_id`.

Not counted:
- Subscription renewals (Stripe invoices; they never reach the success URL).
- `FOUNDING50` / private access orders (no Stripe session).
- Cancelled checkouts (cancel URL has no session ID).
- Unpaid, failed or zero-value sessions.

Expected values: report £19, bundle £29, initial Integration membership £15.

### Local purchase records (`archeloop-pending-conversions`)

Browser `localStorage`, this site only, never sent anywhere except the
session ID to ArcheLoop's own verification endpoint.

| Part | Content | Created when | Removed when |
| --- | --- | --- | --- |
| `pending` | Stripe Checkout Session ID + time | Return from Stripe with analytics or advertising consent | Sent to every consented destination, verification fails permanently, all consent withdrawn, or 48 hours |
| `sent.analytics` / `sent.ads` | Stripe Checkout Session ID + time | Purchase dispatched to that destination | 48 hours (also kept after withdrawal) |

Why "sent" records survive withdrawal: they can only **prevent** a purchase
from being sent again (e.g. if a customer withdraws and re-grants consent
and returns to the same success URL); nothing is ever sent because of them.
Why 48 hours: the verification endpoint refuses sessions older than 24
hours, so after that a duplicate is impossible anyway; 48 hours covers clock
differences. The key is removed entirely when empty. It is disclosed in the
cookie policy draft below.

---

## Required configuration outside the code

### Google Analytics 4 (property for `G-D3WC89FT4W`)

Reported done by ArcheLoop (December 2026):

- Enhanced measurement: disabled.
- Google signals data collection: disabled.
- User-provided data collection: disabled.
- Granular location and device data collection: disabled.
- Ads personalisation: disabled.
- Email redaction: enabled; 11 sensitive URL query parameters configured for
  redaction.
- Event data retention: 2 months. User data retention: 14 months. Reset on
  new activity: off.

Still to check:

0. **Remove the `ads_conversion_Checkout_1` key event (before launch).** It
   is not sent by ArcheLoop's code. It is a rule inside the GA4 Google tag
   (found in the live `G-D3WC89FT4W` container on 22 Dec 2026): *"when a
   `page_view` has `page_path` starting with `/checkout`, create event
   `ads_conversion_Checkout_1`"*, marked as a key event - the pattern GA4
   creates when a "Checkout" conversion is set up from a page URL. It counts
   **visits to the checkout page, not purchases** (hence £0 value) and would
   fire on every checkout visit after launch. Delete it (Admin → Events →
   Create events), un-mark it (Admin → Key events), and in Google Ads remove
   or set to Secondary any "Checkout" conversion action. Only the Purchase
   action `J1btCJakwtEdEIHpsLxF` should be Primary. (`close_convert_lead`
   and `qualify_lead` are also marked as key events - GA4 defaults the site
   never sends.)
1. Data streams → Web → Configure tag settings → **Include user-provided
   data from your website: off.** This is a Google tag setting, separate
   from the Admin "User-provided data collection" switch. On 21 Dec 2026
   the live GA4 tag still had automatic email/phone/address detection flags
   set, and GA4 hits carried `ec_mode=a`.
2. Admin → Events → mark `purchase` as a key event (optionally
   `begin_checkout`, `assessment_complete`).
3. Optional: link GA4 to Google Ads with personalised advertising off.
4. **GA4 advertising-feature pings.** With advertising consent granted (Consent
   Mode is page-wide, so GA4 sees `ad_storage` granted), GA4 itself sends
   requests to `stats.g.doubleclick.net/g/collect` and
   `www.google.co.uk/ads/ga-audiences` (observed on 21-22 Dec 2026, after
   Google signals was switched off). They carry the GA client ID and consent
   flags (`npa=1` non-personalised, `ngs=1`), but no page address, referrer,
   title or event data. With analytics-only consent they are not sent (the
   harness checks this). They are not caused by the site's code
   (`allow_google_signals` and `allow_ad_personalization_signals` are
   `false`); they come from GA4's advertising features. To stop them,
   review: Admin → Data collection (Google signals off, and confirm it has
   propagated), Admin → Product links → Google Ads links (remove, or turn
   personalised advertising off), and any audience definitions shared with
   Google Ads. Re-check with the harness afterwards (main suite INFO line).

### Google Ads (`AW-18648675457`) - in progress

1. Goals → Conversions → the purchase action (`J1btCJakwtEdEIHpsLxF`):
   Category Purchase; "Use different values for each conversion" (GBP);
   Count "Every" (transaction IDs prevent duplicates); Primary action.
2. Auto-tagging: on (needed for `gclid`).
3. **Before launch:** Enhanced conversions off, and Google tag → Configure tag
   settings → **Include user-provided data from your website: off.** The
   live tag currently has automatic email/phone/address detection on.
4. **Before launch:** Google tag → Configure tag settings → Manage automatic
   event detection: all off. (The code does not rely on this - see the
   navigation pin - but it should match.)
5. No Customer Match or remarketing audiences without a separate decision.
   Do not combine `G-D3WC89FT4W` and `AW-18648675457` as destinations of one
   Google tag.
6. Performance Max: Purchase conversion as the only goal; GA4 funnel events,
   if imported, Secondary. Final URLs / URL expansion: see "Attribution
   limitations".

---

## Verification

### Preview environment (Vercel)

Preview deployments are created for every push to a non-production branch
and are protected by Vercel Authentication. Preview-only environment
variables (Vercel → Settings → Environment Variables, environment
"Preview", ideally scoped to the branch):

| Variable | Preview value |
| --- | --- |
| `NEXT_PUBLIC_GOOGLE_TRACKING` | `on` to show the banner / consent UI on the preview. Google measurement stays blocked by the host safeguard; only the harness can exercise it. |
| `NEXT_PUBLIC_SITE_URL` | the branch's stable preview URL (Stripe success / cancel URLs use it) |
| `STRIPE_SECRET_KEY` | a **test-mode** key (`sk_test_…`), never the live key |
| `STRIPE_WEBHOOK_SECRET` | leave unset unless the preview has its own database; test-mode events are ignored without the opt-in below, but there is no reason to send them |
| `STRIPE_TEST_ORDERS_SUPABASE_URL` | unset, unless the preview has its own Supabase project: then the same value as the preview's `NEXT_PUBLIC_SUPABASE_URL` |
| Supabase variables | shared with production unless a separate project exists - signing up / in on the preview touches live auth records (see [PREVIEW_DATABASE.md](PREVIEW_DATABASE.md)) |

`NEXT_PUBLIC_*` values are inlined at build time: redeploy after changing
them.

**Environment variable matrix** (every variable the code reads; no values
shown):

| Variable | Used by | Production | Preview |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_GOOGLE_TRACKING` | consent banner / Google tags | unset until launch is approved, then `on` | `on` (banner only; measurement blocked by host) |
| `NEXT_PUBLIC_SITE_URL` | Stripe success / cancel URLs | `https://www.archeloop.com` | the branch preview URL |
| `STRIPE_SECRET_KEY` | checkout, purchase verification | live key | **test-mode** key, separate Preview entry |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook | live endpoint secret | unset, or the test endpoint's secret once the preview has its own database |
| `STRIPE_TEST_ORDERS_SUPABASE_URL` | webhook test-mode safeguard | **never set** (ignored in production anyway) | unset, or the preview project's Supabase URL (opt-in for isolated test orders) |
| `PAYMENTS_LEDGER` | webhook: new entitlement ledger | **unset** (legacy) until the ledger migration is approved and run | unset, or `shadow` only on a preview with its own database **after** the draft migration has been run there |
| `VERCEL_ENV` | webhook test-mode safeguard | set by Vercel (`production`) | set by Vercel (`preview`) |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | auth, data | production project | a separate preview project (recommended) |
| `SUPABASE_SERVICE_ROLE_KEY` | server-side database writes | production project | a separate preview project's key (a production service-role key on a preview bypasses row-level security on live data) |
| `ADMIN_EMAILS` | admin page access | as now | as needed |

If a variable is defined once for "Production, Preview" in Vercel, the
preview uses the production value: split it into separate entries.

**Stripe test mode.** The code defines products inline (`price_data`:
amounts in pence, GBP, monthly `recurring` for Integration) and has no
hardcoded product, price, coupon, account or live-key references, so test
mode needs **no Stripe objects** - only a test-mode secret key. `FOUNDING50`
is an app-level code (not a Stripe coupon) and writes a `private_access`
order directly. Purchase verification reads the session from Stripe and does
not need a webhook. Test cards: Stripe's standard test cards (e.g. 4242…).

**Supabase on the preview.** Safest: a separate Supabase project for
Preview (same schema, no customer data), set through the Preview variables
above - setup steps in [PREVIEW_DATABASE.md](PREVIEW_DATABASE.md). Until
that exists: test only logged-out flows on the preview, do not
sign up / log in, do not use `FOUNDING50`, do not configure a Stripe test
webhook for the preview, and use the harness `preview` suite (it mocks the
site's `/api/*` calls and blocks Supabase requests).

**Live reporting is protected by design.** On the preview the host
safeguard blocks all Google measurement, and the `livemode` check means a
Stripe test-mode purchase is never reported anywhere. Manual testers can use
the banner, Accept / Reject / settings and withdrawal freely. Google requests
and purchase events can only be exercised with the automated harness, which
intercepts and blocks them. Keep Vercel Authentication enabled; the harness
uses a bypass token instead (see below).

### Automated tracking harness (`scripts/tracking-e2e.mjs`)

Drives headless Chrome over the DevTools protocol. Every Google collection
request is intercepted, recorded and **blocked**; the purchase verification
endpoint is mocked (no Stripe call); on a remote target every other
`/api/*` call is mocked and Supabase requests are blocked, so no live data is
written. It refuses to run against `www.archeloop.com` / `archeloop.com`.
Leak checks decode values repeatedly (catching double-encoded URLs) and
report the exact host / destination / event / field of any finding.

| Suite (`TRACKING_E2E_SUITE`) | Target | What it checks |
| --- | --- | --- |
| `main` (default) | local build, tracking on | consent, independent destinations, withdrawal, URL / referrer / title sanitising, purchases, deduplication, navigation pin (incl. real Next.js `<Link>`), raw-URL leaks |
| `stress` | local build, tracking on | sensitive navigation under slow network, delayed gtag.js, rapid chained navigation, back/forward, withdrawal during navigation, page exit, post-purchase page |
| `preview` | Vercel preview (or local without opt-in) | measurement blocked (zero Google requests), banner and consent choices, withdrawal reload, client-side navigation, assessment progress, checkout, checkout return URL, logged-out report redirect, login form |
| `killswitch` | local build **without** tracking | no banner, no Google requests, leftover cookies removed |

`TRACKING_E2E_LOG=<file>` appends every intercepted Google request (URL,
body, headers, page URL, time) as JSON lines for later analysis.

1. Start Chrome with remote debugging (separate, throwaway profile):

   ```powershell
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new `
     --remote-debugging-port=9333 --user-data-dir="$env:TEMP\archeloop-e2e-chrome" about:blank
   ```

2. Local build: `NEXT_PUBLIC_GOOGLE_TRACKING=on npm run build`, `npx next start -p 3123`,
   then `node --experimental-strip-types scripts/tracking-e2e.mjs` (and
   again with `TRACKING_E2E_SUITE=stress`). Kill-switch suite: build
   **without** the variable, then run with `TRACKING_E2E_SUITE=killswitch`.
   The `main` and `stress` suites only run locally: on deployed hosts
   measurement is always blocked, so there is nothing to intercept.

3. Preview (protected by Vercel Authentication) - `preview` suite only:
   - Vercel → Project → Settings → Deployment Protection → **Protection
     Bypass for Automation** → create a secret. Treat it as a password.
   - Put it in the **current shell only**, without echoing it or saving it
     to history, then run the harness:

     ```powershell
     $env:VERCEL_AUTOMATION_BYPASS_SECRET = Read-Host "Vercel bypass secret" -MaskInput
     $env:TRACKING_E2E_BASE = "https://<branch-preview-url>"
     $env:TRACKING_E2E_SUITE = "preview"
     node --experimental-strip-types scripts/tracking-e2e.mjs
     Remove-Item Env:VERCEL_AUTOMATION_BYPASS_SECRET
     ```

     (bash: `read -rs VERCEL_AUTOMATION_BYPASS_SECRET && export VERCEL_AUTOMATION_BYPASS_SECRET`.)
   - If an assistant session needs to run it, the variable must exist in
     that session's environment before it starts, e.g. set it for your
     Windows user with
     `[Environment]::SetEnvironmentVariable("VERCEL_AUTOMATION_BYPASS_SECRET", (Read-Host -MaskInput), "User")`,
     restart the editor, and afterwards remove it with
     `[Environment]::SetEnvironmentVariable("VERCEL_AUTOMATION_BYPASS_SECRET", $null, "User")`.
   - Never paste the secret into chat, files, commits, docs or URLs. The
     harness sends it only as the `x-vercel-protection-bypass` header to the
     target origin and never prints it. Revoke / regenerate it in Vercel when
     testing is finished.

### Manual verification with Google Tag Assistant (production only)

Because the host safeguard blocks measurement outside production, Tag
Assistant can only show Google tags on `www.archeloop.com`, i.e. after a
production release with `NEXT_PUBLIC_GOOGLE_TRACKING=on` has been approved.
Until then, rely on the harness.

Steps (production, only once live measurement testing is authorised):

1. Open <https://tagassistant.google.com>, Add domain, enter
   `https://www.archeloop.com`, Connect.
2. Before clicking the banner: no Google tag hits; DevTools → Network
   filtered to `google` shows no requests.
3. Click **Accept all**: only `G-D3WC89FT4W` (Ads is not configured on
   ordinary pages by design). Consent tab: analytics_storage, ad_storage,
   ad_user_data granted; ad_personalization denied.
4. Navigate a few public pages: each `page_view` has a clean `page_location`
   (no `?loop=`, no report ID, no `#`). `/loops/<any>` reads `/loops/[slug]`.
5. Start the assessment: `assessment_start` (no parameters).
6. Simulate an ad click on `<site>/?gclid=TagAssistantTest`: `AW-18648675457`
   appears and a `_gcl_aw` cookie is set. Click any link: the page does a
   full reload (navigation pin) and no further Ads requests are sent.
7. Footer → Cookie Settings → untick Advertising → Save: reload, only GA4,
   `_gcl_*` cookies gone. Then Reject all: no Google requests, no `_ga` /
   `_gcl` cookies.
8. Purchase test (real card, smallest product, refund afterwards - see
   "Refunds"):
   - Accept all → buy → `/account`: GA4 `purchase` and Ads `conversion`,
     value 19 / 15 / 29, GBP, `transaction_id` `cs_…`; address bar reads
     `/account`; refresh sends nothing more.
   - Analytics only → buy: GA4 `purchase` only, no Ads requests.
9. DevTools → Network, filter `collect`: no request contains `em=tv.1~em.`
   (a hashed email).
10. Google Ads → Goals → Conversions → Diagnostics: "Recording conversions"
    within about 24-48 hours of the first consented ad click / purchase.

---

## Rollback and switching tracking off

Pausing or removing the conversion action in Google Ads does **not** stop the
website's Google tag from loading or sending data. To stop tracking at the
website:

1. **Switch off (no code change):** remove `NEXT_PUBLIC_GOOGLE_TRACKING` (or
   set it to anything other than `on`) for the affected environment and
   redeploy. Result: no banner, no Google script, no events, leftover Google
   cookies removed on the next visit. Verified by automated test.
2. **Full rollback:** revert to the previous deployment in the hosting
   dashboard, or `git revert` the commit and redeploy. No database or
   schema change to undo. Note: the previous production version still loads
   GA4 after its own banner's Accept; use option 1 if all Google tracking
   must stop.
3. After either: Stripe continues to work; returning customers simply see
   the success URL without tracking.

---

## Refunds

Refunded purchases are not handled in code (no webhook or Stripe changes).
Handle them in Google Ads with **conversion adjustments**:

1. Find the Stripe Checkout Session ID of the refunded payment (Stripe
   Dashboard → Payments → the payment → Checkout session `cs_…`; also stored
   as `stripe_session_id` in `archeloop_orders`). That is the conversion's
   `transaction_id` (order ID).
2. Google Ads → Goals → Conversions → Uploads → conversion adjustments file:
   conversion action name, order ID, **Retract** (full refund) or **Restate**
   with the new value (partial refund), adjustment time.
3. Adjustments only apply to conversions Google Ads actually recorded and
   must be made within Google's adjustment window - check the current limit
   in Google Ads help.
4. A monthly manual upload is enough at current volumes. Automating it would
   be a separate, approved change.

GA4 `purchase` events are not adjusted; treat GA4 revenue as gross.

---

## Proposed privacy and cookie policy wording (DRAFT - not published)

Items marked **[CONFIRM]** need ArcheLoop's confirmation before publishing.
No controller identity, address, Google contracting entity or transfer
mechanism has been assumed.

### Cookies and similar technologies

ArcheLoop uses a small number of cookies and similar technologies, including
your browser's local storage.

**Strictly necessary.** These keep you signed in, secure checkout and payment
(processed by Stripe), and remember your cookie choices. They are always on
because the website cannot work without them.

**Analytics (optional).** With your permission we use Google Analytics to
understand how the website is used, for example which public pages are
visited, whether the free assessment was started or completed, and whether
a purchase was made (the product and amount, not your details). Google
Analytics sets cookies such as `_ga`. We configure it so that page addresses
are cleaned before sending, private areas of your account are not reported,
and Google Signals, granular location and device data, and ad
personalisation are switched off.

**Advertising measurement (optional).** With your permission we use Google
Ads conversion measurement to find out whether someone who clicked one of our
adverts went on to make a purchase, and the amount paid. When you arrive
from one of our adverts, Google Ads may set cookies such as `_gcl_au` and
`_gcl_aw` to remember the advert click. We use this only to measure and
improve our advertising. We do not use it for remarketing or personalised
advertising, and we do not share your email address or other contact
details with Google for this purpose. **[CONFIRM: only once automatic
user-provided data collection is switched off in the Google Ads and Google
Analytics tag settings - see "Required configuration".]**

Analytics and advertising measurement are separate choices. Nothing in these
categories loads unless you allow it.

**Purchase record in your browser.** If you allow analytics or advertising
measurement and complete a purchase, your browser stores a reference to
your Stripe checkout session (`archeloop-pending-conversions`, local
storage) so that the purchase is measured once and only once. It is deleted
automatically within 48 hours. If you withdraw consent, purchases waiting
to be measured are deleted; a short record of purchases already measured
is kept until it expires (within 48 hours) only to make sure they are never
counted twice.

### What we never share with Google

We never send your assessment answers, Shadow Loop or archetype results,
nervous system patterns, reflections, report content or other personal
development information to Google.

### Changing your mind

You can change or withdraw your consent at any time by selecting **Cookie
Settings** at the bottom of any page. When you withdraw consent, we stop
loading the relevant Google services and remove the related cookies from
our website domain.

### Google as a third party

**[CONFIRM: the Google entity or entities ArcheLoop contracts with for
Google Analytics and Google Ads, as shown in your Google account terms.]**
Google processes this data under its own terms and privacy policy:
<https://policies.google.com/privacy>. Information may be transferred
outside the UK **[CONFIRM: the transfer mechanism ArcheLoop relies on.]**

### Retention

- Google Analytics **event data** (individual events such as page views and
  purchases) is kept for **2 months** and then deleted.
- Google Analytics **user data** (data associated with the Google Analytics
  cookie identifier) is kept for **14 months**. This period is not extended
  by new activity.
- Aggregated, anonymous reports in Google Analytics are not affected by these
  periods.
- Cookie lifetimes are set by Google **[CONFIRM whether to list them]**.
- Google Ads conversion data is kept according to Google's policies
  **[CONFIRM wording]**.

### Lawful basis

We use these optional cookies only with your consent (UK GDPR Article
6(1)(a) and PECR regulation 6). **[CONFIRM with your adviser.]**

### Who we are

**[CONFIRM: the controller's legal name, registered address and contact
details.]** For privacy enquiries: info@archeloop.com **[CONFIRM]**.

### Suggested changes to existing pages

- `app/privacy-policy/page.tsx` section 2: replace "Basic website analytics
  and usage information" with "Website analytics and advertising measurement
  information, only if you consent (see Cookies)".
- Section 6: name Google Analytics, Google Ads and Stripe explicitly and
  link to the Cookies section above.
- `app/terms-and-conditions/page.tsx` refers to "optional analytics cookies";
  update to "optional analytics and advertising measurement cookies".

---

## Pre-existing technical debt (baseline, not caused by this work)

Measured on unchanged commit `1bab45b` before the tracking changes:

- `app/data/reportSynthesis.test.ts`: 198 passed, **2 failed** -
  "Chapter Five must render the Integration Timeline" and "Integration
  Timeline must include the non-linear disclaimer" (`components/FullReport.tsx`
  has no Integration Timeline). Unchanged by this work.
- `npx eslint app lib components proxy.ts`: **117 errors, 4 warnings** in 25
  files. By rule: `react-hooks/static-components` 41,
  `@typescript-eslint/no-explicit-any` 33, `@next/next/no-html-link-for-pages`
  18, `react/no-unescaped-entities` 9, `react-hooks/set-state-in-effect` 5,
  `react-hooks/immutability` 4, `react-hooks/purity` 4, `react-hooks/refs` 3;
  warnings: `@typescript-eslint/no-unused-vars` 3,
  `@typescript-eslint/no-unused-expressions` 1. After this work: 116 errors,
  4 warnings in 24 files (the old `CookieConsent.tsx` error is gone; no new
  problems). Not fixed here, as they are unrelated to tracking.
- `npm run build` needs the production environment variables (Supabase,
  Stripe) to collect page data; there is no `.env` in the repository.

Found while auditing entitlement paths (22 Dec 2026; reported, **not
changed** - each needs a business decision):

- **`FOUNDING50` is readable in this public repository**
  (`app/api/checkout/route.ts`). Any logged-in user who knows it can create
  a free `private_access` order for any product, including the Integration
  subscription, with no usage limit, expiry or per-user check, in production
  as on any preview. *Status: fix prepared in PR #1, not merged or deployed;
  production is still affected until it is.*
- **Subscriptions are never revoked.** The webhook records a `paid` order on
  the first `checkout.session.completed` only. Cancellation, failed renewal
  and refunds are not handled, so Integration access continues after a
  subscription ends or a payment is refunded. *Status: handled in shadow
  mode on `phase1/payment-integrity` (not deployed); enforcement needs a
  separate approval after the migration is reviewed.*
- **No idempotency.** A Stripe retry of the same event inserts a second
  identical order row (access is unaffected; reporting may double-count
  orders). *Status: fixed on `phase1/payment-integrity` (not deployed);
  mock-tested only.*
- **The checkout route will create live charges on any deployment holding a
  live `STRIPE_SECRET_KEY`.** Keep the Preview key test-mode.
- The repository has **no database migrations**: the schema, row-level
  security policies and auth settings exist only in the production Supabase
  project (see [PREVIEW_DATABASE.md](PREVIEW_DATABASE.md)).

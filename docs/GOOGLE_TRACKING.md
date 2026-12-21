# Google Analytics & Google Ads tracking

Status: Implemented on branch, pending preview verification. Not live.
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

Tests: `node --experimental-strip-types lib/analyticsPrivacy.test.ts` and
`node --experimental-strip-types lib/checkoutConversion.test.ts`.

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

1. Data streams → Web → Configure tag settings → **Include user-provided
   data from your website: off.** This is a Google tag setting, separate
   from the Admin "User-provided data collection" switch. On 21 Dec 2026
   the live GA4 tag still had automatic email/phone/address detection flags
   set, and GA4 hits carried `ec_mode=a`.
2. Admin → Events → mark `purchase` as a key event (optionally
   `begin_checkout`, `assessment_complete`).
3. Optional: link GA4 to Google Ads with personalised advertising off.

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

## Verifying with Google Tag Assistant (preview first, then production)

### Preview environment (Vercel)

Preview deployments are created for every push to a non-production branch
and are protected by Vercel Authentication. Preview-only environment
variables (Vercel → Settings → Environment Variables, environment
"Preview", ideally scoped to the branch):

| Variable | Preview value |
| --- | --- |
| `NEXT_PUBLIC_GOOGLE_TRACKING` | `on` (only when tracking is being tested; unset = off) |
| `NEXT_PUBLIC_SITE_URL` | the branch's stable preview URL (Stripe success / cancel URLs use it) |
| `STRIPE_SECRET_KEY` | a **test-mode** key (`sk_test_…`), never the live key |
| `STRIPE_WEBHOOK_SECRET` | the signing secret of a **test-mode** webhook endpoint, if one exists |
| Supabase variables | shared with production unless a separate project exists - signing up / in on the preview touches live auth records |

`NEXT_PUBLIC_*` values are inlined at build time: redeploy after changing
them.

**Preventing contamination of live reporting.** The sanitiser reports page
addresses as `https://www.archeloop.com/...` even on the preview domain, so
anything a preview sends to Google looks like production traffic, and a
test-mode purchase with advertising consent would be sent to Google Ads as
a real conversion. Until live measurement testing is authorised:

- verify the preview with the automated harness that intercepts and blocks
  every Google collection request (needs a Vercel *Protection Bypass for
  Automation* token), not with manual browsing;
- manual testers should choose **Reject all** on the preview (or block
  `google-analytics.com`, `googleadservices.com`, `google.com/ccm`,
  `doubleclick.net` in the browser);
- optionally add a GA4 internal-traffic rule for testers' IP addresses with
  the "Internal traffic" data filter active.

### Steps

1. Open <https://tagassistant.google.com>, Add domain, enter the site URL,
   Connect.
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

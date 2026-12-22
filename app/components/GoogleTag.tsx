"use client";

// Google tag (gtag.js) for GA4 + Google Ads, Consent Mode v2 "basic":
// - Website-level kill switch: nothing runs unless the build has
//   NEXT_PUBLIC_GOOGLE_TRACKING=on (lib/consent.ts).
// - Host safeguard: live measurement only on www.archeloop.com /
//   archeloop.com; blocked on previews and any other host.
// - Consent defaults (all denied) are set in app/layout.tsx before anything.
// - gtag.js is only requested after the visitor grants analytics or
//   advertising consent, and only consented destinations are configured.
// - Automatic pageviews are disabled; GA4 pageviews are sent manually with
//   sanitised page_location / page_referrer / page_title, which are also
//   applied globally via gtag('set') and in each config call.
// - The Google Ads destination reports the raw browser URL in some requests,
//   so it is configured only on demand (ad landing page with a click ID, or
//   a verified purchase), only where the raw URL and referrer are already
//   clean, and once configured the page address is pinned: any navigation
//   to another path/query becomes a full page load (fail-closed).
// - Purchases are verified server-side, then sent to GA4 (analytics consent)
//   and/or Google Ads (advertising consent) independently.

import Script from "next/script";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  GA_MEASUREMENT_ID,
  GOOGLE_ADS_ID,
  GOOGLE_TRACKING_ENABLED,
  HARNESS_PROBE_ANSWER,
  HARNESS_PROBE_URL,
  getServerConsent,
  gtag,
  measurementMode,
  readConsent,
  type MeasurementMode,
  removeGoogleCookies,
  subscribeConsent,
  toConsentMode,
} from "../../lib/consent";
import {
  hasAdClickId,
  isCheckoutSessionId,
  isPrivatePath,
  isRawUrlSafe,
  isReferrerRawSafe,
  sanitizePageLocation,
  sanitizePageTitle,
  sanitizeReferrer,
} from "../../lib/analyticsPrivacy";
import {
  canSend,
  markDestinationConfigured,
  sendAdsConversion,
  sendGa4Purchase,
  type VerifiedPurchase,
} from "../../lib/analytics";
import {
  isDispatched,
  pendingIds,
  pruneConversionStore,
  queuePending,
  settlePending,
} from "../../lib/conversionStore";

const PRIVACY_CONFIG = {
  send_page_view: false,
  allow_google_signals: false,
  allow_ad_personalization_signals: false,
};

// GA4 config when running under the intercepting test harness.
const GA_HARNESS_CONFIG = { ...PRIVACY_CONFIG, traffic_type: "internal" };

// Google Ads destination only. Asks the Ads tag not to run its automatic
// in-page events (history changes, scrolls, clicks, downloads, forms,
// video). These keys are undocumented, so they are defence in depth only:
// the primary protections are the safe-context check before configuring
// and the navigation pin after (installAdsNavigationPin). GA4 does not
// recognise them (it would send them as event parameters), so not used there.
const ADS_CONFIG = {
  ...PRIVACY_CONFIG,
  ae_block_history: true,
  ae_block_scroll: true,
  ae_block_outbound_click: true,
  ae_block_downloads: true,
  ae_block_form: true,
  ae_block_video: true,
};

const RETRY_DELAYS_MS = [2000, 6000, 15000];

/**
 * Handles ?session_id= on the Stripe success redirect. Runs before any gtag
 * command is queued, so the ID is never in the address bar while a Google
 * script is running.
 * - Analytics or advertising consent granted: queue it for verification
 *   (stored until verified/rejected, max 48h), remove it from the URL.
 * - No consent given yet: leave it in place (no Google script is loaded),
 *   so it can still be used if the visitor grants consent.
 * - Both declined: remove it and keep nothing.
 */
function captureCheckoutSession(consent: { analytics: boolean; ads: boolean; decided: boolean }) {
  const url = new URL(window.location.href);
  const sessionId = url.searchParams.get("session_id");
  if (sessionId === null) return;

  if (consent.analytics || consent.ads) {
    if (isCheckoutSessionId(sessionId)) queuePending(sessionId);
  } else if (!consent.decided) {
    return;
  }

  url.searchParams.delete("session_id");
  // Redirect marker from the same Stripe success URL; nothing reads it.
  if (url.searchParams.get("checkout") === "success") url.searchParams.delete("checkout");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

let navigationPinned = false;

/**
 * Fail-closed guard installed when the Google Ads destination is configured.
 * From then on this document never changes its path or query: in-app
 * navigation (Next.js links, router.push/replace, history API) becomes a
 * full page load, and back/forward to another address reloads. The new
 * document starts without the Ads destination, so the Ads tag only ever
 * observes the clean address it was configured on - including at page exit.
 * Same-address updates (state, or a site-authored #anchor) are allowed.
 */
function installAdsNavigationPin() {
  if (navigationPinned) return;
  navigationPinned = true;

  const pinned = new URL(window.location.href);
  const keepsAddress = (target: URL) =>
    target.origin === pinned.origin &&
    target.pathname === pinned.pathname &&
    target.search === pinned.search;

  for (const method of ["pushState", "replaceState"] as const) {
    const original = window.history[method];
    window.history[method] = function (
      this: History,
      data: unknown,
      unused: string,
      url?: string | URL | null
    ) {
      if (url === undefined || url === null) return original.call(this, data, unused, url);
      const target = new URL(String(url), window.location.href);
      if (keepsAddress(target)) return original.call(this, data, unused, url);
      window.location.assign(target.href);
    };
  }

  window.addEventListener(
    "popstate",
    (event) => {
      if (keepsAddress(new URL(window.location.href))) return;
      event.stopImmediatePropagation();
      window.location.reload();
    },
    true
  );
}

function subscribeNothing() {
  return () => {};
}

export default function GoogleTag() {
  return GOOGLE_TRACKING_ENABLED ? <GoogleTagForHost /> : <GoogleTagDisabled />;
}

/**
 * Host safeguard: live measurement only on the production hosts. Anywhere
 * else nothing is loaded or sent unless the intercepting test harness has
 * opted in (see measurementMode in lib/consent.ts).
 */
function GoogleTagForHost() {
  const mode = useSyncExternalStore(subscribeNothing, measurementMode, () => "blocked" as MeasurementMode);
  const [probe, setProbe] = useState<"pending" | "confirmed" | "failed">("pending");

  useEffect(() => {
    if (mode !== "harness") return;
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3000);
    fetch(HARNESS_PROBE_URL, { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? res.text() : ""))
      .then((text) => {
        if (active) setProbe(text === HARNESS_PROBE_ANSWER ? "confirmed" : "failed");
      })
      .catch(() => {
        // No intercepting harness: stay blocked.
        if (active) setProbe("failed");
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      active = false;
      controller.abort();
    };
  }, [mode]);

  if (mode === "live") return <GoogleTagEnabled mode="live" />;
  if (mode === "harness") {
    if (probe === "confirmed") return <GoogleTagEnabled mode="harness" />;
    if (probe === "pending") return null; // nothing loaded or sent while checking
  }
  return <GoogleTagDisabled />;
}

/** Tracking switched off or blocked: no Google cookies are left behind. */
function GoogleTagDisabled() {
  useEffect(() => {
    removeGoogleCookies({ analytics: false, ads: false });
  }, []);
  return null;
}

function GoogleTagEnabled({ mode }: { mode: Exclude<MeasurementMode, "blocked"> }) {
  // Harness traffic (non-production host, requests intercepted) is also
  // marked as internal so it could never be mistaken for real visitors.
  const gaConfig = mode === "harness" ? GA_HARNESS_CONFIG : PRIVACY_CONFIG;
  const consent = useSyncExternalStore(subscribeConsent, readConsent, getServerConsent);
  const pathname = usePathname();

  const [tagLoaded, setTagLoaded] = useState(false);

  const configuredRef = useRef({ analytics: false, ads: false, js: false });
  const documentHrefRef = useRef<string | null>(null);
  const softNavigatedRef = useRef(false);
  const previousLocationRef = useRef<string | null>(null);
  const lastPageViewRef = useRef<string | null>(null);
  const inFlightRef = useRef(new Set<string>());
  const attemptsRef = useRef(new Map<string, number>());
  const retryTimerRef = useRef<number | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  // 1. Consent: capture checkout session, update Consent Mode, configure
  //    newly consented destinations.
  useEffect(() => {
    // Track the URL this document was loaded with. Our own removal of
    // session_id below is not a navigation, so it updates the record.
    const hrefBefore = window.location.href;
    if (documentHrefRef.current === null) documentHrefRef.current = hrefBefore;
    pruneConversionStore();
    captureCheckoutSession(consent);
    if (documentHrefRef.current === hrefBefore) {
      documentHrefRef.current = window.location.href;
    }

    if (!consent.analytics || !consent.ads) {
      removeGoogleCookies(consent);
    }

    if (!consent.analytics && !consent.ads) return;

    gtag("consent", "update", toConsentMode(consent));

    const configured = configuredRef.current;

    if (!configured.js) {
      gtag("js", new Date());
      configured.js = true;
    }

    // Sanitised page fields go both in gtag('set') and in each config call.
    const pageFields = applyPageFields(window.location.pathname);

    if (consent.analytics && !configured.analytics) {
      gtag("config", GA_MEASUREMENT_ID, { ...gaConfig, ...pageFields });
      configured.analytics = true;
      markDestinationConfigured("analytics");
    }

    // Ad landing page: configure Ads so the conversion linker can store the
    // click - only where raw URLs are safe to report.
    if (consent.ads && hasAdClickId(window.location.search) && isAdsContextSafe()) {
      configureAds(pageFields);
    }
  }, [consent, gaConfig]);

  /**
   * The Google Ads tag reports the raw page URL and its own record of the
   * previous URL (ignoring page_location / page_referrer). Only allow it to
   * be configured when both are already clean: the raw URL equals its
   * sanitised form, there has been no in-app navigation since this document
   * loaded, and document.referrer is external or clean.
   */
  function isAdsContextSafe(): boolean {
    return (
      !softNavigatedRef.current &&
      window.location.href === documentHrefRef.current &&
      isRawUrlSafe(window.location.href) &&
      isReferrerRawSafe(document.referrer, window.location.origin)
    );
  }

  function configureAds(pageFields: Record<string, string>) {
    const configured = configuredRef.current;
    if (configured.ads) return;
    installAdsNavigationPin();
    gtag("config", GOOGLE_ADS_ID, { ...ADS_CONFIG, ...pageFields });
    configured.ads = true;
    markDestinationConfigured("ads");
  }

  function applyPageFields(path: string) {
    const fields = {
      page_location: sanitizePageLocation(window.location.href),
      page_referrer:
        previousLocationRef.current ??
        sanitizeReferrer(document.referrer, window.location.origin),
      page_title: sanitizePageTitle(path, document.title),
    };

    gtag("set", fields);

    return fields;
  }

  // 2. Route changes: record in-app navigation; GA4 pageviews (public pages).
  useEffect(() => {
    if (documentHrefRef.current !== null && window.location.href !== documentHrefRef.current) {
      softNavigatedRef.current = true;
    }

    if (!consent.analytics && !consent.ads) return;

    const fields = applyPageFields(pathname);
    const location = fields.page_location;
    const key = `${location}|${consent.analytics}`;

    // GA4 only. The Google Ads destination needs no pageviews for
    // conversion measurement (its config sets the conversion linker).
    if (!isPrivatePath(pathname) && lastPageViewRef.current !== key && canSend("analytics")) {
      lastPageViewRef.current = key;
      gtag("event", "page_view", { send_to: GA_MEASUREMENT_ID, ...fields });
    }

    // Next page's referrer is this page's sanitised address.
    previousLocationRef.current = location;
  }, [pathname, consent]);

  // 3. Verified purchases: GA4 with analytics consent, Google Ads with
  //    advertising consent, each independently and at most once.
  useEffect(() => {
    if ((!consent.analytics && !consent.ads) || !tagLoaded) return;

    let cancelled = false;

    function stillNeeded(sessionId: string) {
      const c = readConsent();
      return {
        ga: c.analytics && !isDispatched(sessionId, "analytics"),
        ads: c.ads && !isDispatched(sessionId, "ads"),
        // Keep waiting while the visitor has not yet made a choice that
        // could add a destination (e.g. legacy analytics-only consent).
        undecided: !c.decided,
      };
    }

    async function processPending() {
      for (const sessionId of pendingIds()) {
        if (cancelled || inFlightRef.current.has(sessionId)) continue;

        const need = stillNeeded(sessionId);
        if (!need.ga && !need.ads) {
          if (!need.undecided) settlePending(sessionId);
          continue;
        }

        // Ads may only be configured where raw URLs are safe; if it is not
        // configured yet and this page is not safe, Ads waits for a later
        // page load. GA4 is unaffected.
        const adsReady = need.ads && (configuredRef.current.ads || isAdsContextSafe());
        if (!need.ga && !adsReady) continue;

        inFlightRef.current.add(sessionId);

        try {
          const res = await fetch("/api/checkout/conversion", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            cache: "no-store",
            credentials: "same-origin",
            body: JSON.stringify({ sessionId }),
          });

          if (res.ok) {
            const purchase = (await res.json()) as VerifiedPurchase;
            if (purchase.transactionId !== sessionId || !(purchase.value > 0)) {
              settlePending(sessionId);
              continue;
            }

            // Consent may have changed while verifying: re-check per send.
            if (stillNeeded(sessionId).ga) await sendGa4Purchase(purchase);

            if (adsReady && stillNeeded(sessionId).ads) {
              configureAds(applyPageFields(window.location.pathname));
              await sendAdsConversion(purchase);
            }

            const after = stillNeeded(sessionId);
            if (!after.ga && !after.ads && !after.undecided) settlePending(sessionId);
          } else if (res.status === 401 || res.status === 429 || res.status >= 500) {
            scheduleRetry(sessionId);
          } else {
            // 400/404/409/410/422: not a verifiable paid purchase.
            settlePending(sessionId);
          }
        } catch {
          scheduleRetry(sessionId);
        } finally {
          inFlightRef.current.delete(sessionId);
        }
      }
    }

    function scheduleRetry(sessionId: string) {
      const attempts = attemptsRef.current.get(sessionId) ?? 0;
      if (attempts >= RETRY_DELAYS_MS.length || retryTimerRef.current !== null) return;

      attemptsRef.current.set(sessionId, attempts + 1);
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        setRetryTick((tick) => tick + 1);
      }, RETRY_DELAYS_MS[attempts]);
    }

    void processPending();

    return () => {
      cancelled = true;
    };
    // Re-run on navigation too, e.g. after logging in.
  }, [consent, tagLoaded, retryTick, pathname]);

  // Script URL uses a consented destination; gtag.js loads any further
  // configured destination itself. next/script de-duplicates by id, so a
  // later change of scriptId never loads gtag.js a second time.
  const scriptId = consent.analytics
    ? GA_MEASUREMENT_ID
    : consent.ads
      ? GOOGLE_ADS_ID
      : null;

  if (!scriptId) return null;

  return (
    <Script
      id="google-tag"
      src={`https://www.googletagmanager.com/gtag/js?id=${scriptId}`}
      strategy="afterInteractive"
      onReady={() => setTagLoaded(true)}
    />
  );
}

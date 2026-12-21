"use client";

// The only way ArcheLoop code sends events to Google. Every event is:
//   1. sent only if the matching consent purpose is granted and the
//      destination has been configured (app/components/GoogleTag.tsx);
//   2. filtered through the parameter allowlist in lib/analyticsPrivacy.ts.

import {
  filterEventParams,
  type KnownProductId,
} from "./analyticsPrivacy";
import {
  GA_MEASUREMENT_ID,
  GOOGLE_ADS_ID,
  gtag,
  readConsent,
} from "./consent";
import { markDispatched, type Destination } from "./conversionStore";

export const PURCHASE_CONVERSION_SEND_TO = "AW-18648675457/J1btCJakwtEdEIHpsLxF";

const configured: Record<Destination, boolean> = { analytics: false, ads: false };

export function markDestinationConfigured(destination: Destination) {
  configured[destination] = true;
}

export function canSend(destination: Destination): boolean {
  if (typeof window === "undefined") return false;
  return configured[destination] && readConsent()[destination] === true;
}

function sendEvent(destination: Destination, name: string, params: Record<string, unknown> = {}) {
  if (!canSend(destination)) return false;

  const clean = filterEventParams(name, {
    ...params,
    send_to: destination === "analytics" ? GA_MEASUREMENT_ID : params.send_to ?? GOOGLE_ADS_ID,
  });

  if (!clean) return false;

  gtag("event", name, clean);
  return true;
}

// ---------------------------------------------------------------------------
// Funnel events (GA4 only, no parameters)
// ---------------------------------------------------------------------------

export function trackAssessmentStart() {
  sendEvent("analytics", "assessment_start");
}

export function trackAssessmentComplete() {
  sendEvent("analytics", "assessment_complete");
}

/**
 * Sends begin_checkout and resolves once GA has handled it (or after a short
 * timeout) so the redirect to Stripe does not cut the request off.
 */
export function trackBeginCheckout(product: KnownProductId): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };

    const sent = sendEvent("analytics", "begin_checkout", {
      items: [{ item_id: product }],
      event_callback: finish,
      event_timeout: 800,
    });

    if (!sent) finish();
    else window.setTimeout(finish, 1000);
  });
}

// ---------------------------------------------------------------------------
// Purchases (each destination independently)
// ---------------------------------------------------------------------------

export type VerifiedPurchase = {
  transactionId: string;
  value: number;
  currency: string;
  product: KnownProductId;
};

/**
 * Sends one purchase to one destination and records it as dispatched for
 * that destination only from gtag's event_callback.
 *
 * event_callback is NOT confirmation that Google received or recorded the
 * event: gtag also calls it when event_timeout expires (e.g. request blocked
 * or offline). It only means the loaded Google tag has taken the event off
 * the queue and attempted to send it. Only call this once gtag.js has
 * loaded, otherwise the callback never runs and the purchase simply stays
 * pending.
 *
 * Resolves false, recording nothing, if that destination's consent is not
 * granted or it is not configured.
 */
function dispatchPurchase(
  destination: Destination,
  name: "purchase" | "conversion",
  purchase: VerifiedPurchase,
  extra: Record<string, unknown>
): Promise<boolean> {
  return new Promise((resolve) => {
    if (!canSend(destination) || purchase.value <= 0) {
      resolve(false);
      return;
    }

    let settled = false;
    const onDispatched = () => {
      if (settled) return;
      settled = true;
      markDispatched(purchase.transactionId, destination);
      resolve(true);
    };

    const sent = sendEvent(destination, name, {
      ...extra,
      transaction_id: purchase.transactionId,
      value: purchase.value,
      currency: purchase.currency,
      event_callback: onDispatched,
      event_timeout: 3000,
    });

    if (!sent) resolve(false);
  });
}

/** GA4 `purchase` - requires analytics consent only. */
export function sendGa4Purchase(purchase: VerifiedPurchase) {
  return dispatchPurchase("analytics", "purchase", purchase, {
    items: [{ item_id: purchase.product }],
  });
}

/** Google Ads purchase `conversion` - requires advertising consent only. */
export function sendAdsConversion(purchase: VerifiedPurchase) {
  return dispatchPurchase("ads", "conversion", purchase, {
    send_to: PURCHASE_CONVERSION_SEND_TO,
  });
}

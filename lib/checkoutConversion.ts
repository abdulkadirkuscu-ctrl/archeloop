// Decides whether a Stripe Checkout Session is a genuine, paid ArcheLoop
// purchase that may be reported to Google Ads as a conversion.
//
// Pure function over the fields we read from Stripe, so it can be unit tested
// with `node --experimental-strip-types lib/checkoutConversion.test.ts`.
//
// It does not change checkout, pricing, the webhook or any order records.

import { isKnownProductId, type KnownProductId } from "./analyticsPrivacy.ts";

// Product IDs and the Stripe Checkout mode each one is sold with
// (mirrors app/api/checkout/route.ts - prices are NOT duplicated here; the
// value always comes from what Stripe actually charged).
const PRODUCT_MODES: Record<KnownProductId, "payment" | "subscription"> = {
  report: "payment",
  integration: "subscription",
  bundle: "payment",
};

// Conversions are only reported for recent sessions, limiting replay of old
// session IDs. Google Ads also de-duplicates by transaction_id.
export const CONVERSION_MAX_AGE_SECONDS = 24 * 60 * 60;

// ISO 4217 currencies Stripe treats as zero-decimal (amounts are not in
// minor units). ArcheLoop currently only charges GBP.
const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg",
  "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

export type CheckoutSessionFields = {
  id: string;
  status: string | null;
  payment_status: string | null;
  mode: string | null;
  amount_total: number | null;
  currency: string | null;
  created: number;
  metadata: Record<string, string> | null;
  /** Stripe's own flag: true only for live-mode (real money) objects. */
  livemode: boolean;
};

export type ConversionPayload = {
  transactionId: string;
  value: number;
  currency: string;
  product: KnownProductId;
};

export type ConversionDecision =
  | { ok: true; payload: ConversionPayload }
  | { ok: false; status: 404 | 409 | 410 | 422; reason: string };

export function minorUnitsToAmount(amount: number, currency: string): number {
  if (ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase())) return amount;
  return Math.round(amount) / 100;
}

export function evaluateCheckoutSession(
  session: CheckoutSessionFields,
  userId: string,
  nowSeconds: number
): ConversionDecision {
  // Ownership first; a session belonging to someone else is reported as
  // "not found" so the endpoint does not confirm that it exists.
  if (!userId || session.metadata?.user_id !== userId) {
    return { ok: false, status: 404, reason: "not_found" };
  }

  if (session.status !== "complete" || session.payment_status !== "paid") {
    return { ok: false, status: 409, reason: "not_paid" };
  }

  // Stripe test-mode purchases (test keys, test cards) are never real
  // revenue and must never reach live GA4 / Google Ads reporting. Uses
  // Stripe's own livemode flag, not the deployment environment's name.
  if (session.livemode !== true) {
    return { ok: false, status: 422, reason: "test_mode" };
  }

  const product = session.metadata?.product;

  if (!isKnownProductId(product) || PRODUCT_MODES[product] !== session.mode) {
    return { ok: false, status: 422, reason: "unknown_product" };
  }

  if (
    typeof session.amount_total !== "number" ||
    !Number.isInteger(session.amount_total) ||
    session.amount_total <= 0 ||
    !session.currency ||
    !/^[a-z]{3}$/i.test(session.currency)
  ) {
    return { ok: false, status: 422, reason: "no_amount" };
  }

  if (nowSeconds - session.created > CONVERSION_MAX_AGE_SECONDS) {
    return { ok: false, status: 410, reason: "expired" };
  }

  return {
    ok: true,
    payload: {
      transactionId: session.id,
      value: minorUnitsToAmount(session.amount_total, session.currency),
      currency: session.currency.toUpperCase(),
      product,
    },
  };
}

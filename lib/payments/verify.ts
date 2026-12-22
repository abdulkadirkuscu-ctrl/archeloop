// Verification of a Stripe Checkout Session before it may create an order.
//
// A redirect to the success page is never proof of payment. Only a signed
// webhook whose session is complete AND paid, for a known product at the
// catalogue price and currency, in the expected mode, for a known user,
// produces a "paid" verdict.

import { CATALOG, CURRENCY, isProductKey, type ProductKey } from "./catalog.ts";

export type CheckoutSessionLike = {
  id: string;
  status?: string | null;
  payment_status?: string | null;
  mode?: string | null;
  amount_total?: number | null;
  currency?: string | null;
  customer?: string | { id: string } | null;
  customer_email?: string | null;
  subscription?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  metadata?: Record<string, string> | null;
  livemode?: boolean;
};

export type VerifiedOrder = {
  sessionId: string;
  userId: string;
  product: ProductKey;
  amount: number; // minor units
  currency: string;
  email: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  paymentIntentId: string | null;
  livemode: boolean;
};

export type SessionVerdict =
  | { kind: "paid"; order: VerifiedOrder }
  // Completed checkout whose payment has not cleared yet (delayed payment
  // methods). No access; checkout.session.async_payment_succeeded follows.
  | { kind: "awaiting_payment"; sessionId: string }
  // Permanently unacceptable: retrying will not change it. Acknowledged,
  // alerted, never granted.
  | { kind: "invalid"; sessionId: string; reason: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value.id === "string") return value.id;
  return null;
}

export function verifyCheckoutSession(session: CheckoutSessionLike): SessionVerdict {
  const sessionId = typeof session?.id === "string" ? session.id : "";
  const invalid = (reason: string): SessionVerdict => ({ kind: "invalid", sessionId, reason });

  if (!sessionId) return invalid("missing_session_id");

  const product = session.metadata?.product;
  if (!isProductKey(product)) return invalid("unknown_product");
  const entry = CATALOG[product];

  const userId = session.metadata?.user_id;
  if (typeof userId !== "string" || !UUID.test(userId)) return invalid("missing_or_malformed_user");

  if (session.mode !== entry.mode) return invalid("mode_mismatch");
  if ((session.currency || "").toLowerCase() !== CURRENCY) return invalid("currency_mismatch");
  if (session.amount_total !== entry.amount) return invalid("amount_mismatch");
  if (typeof session.livemode !== "boolean") return invalid("livemode_unverifiable");

  const subscriptionId = idOf(session.subscription);
  if (entry.mode === "subscription" && !subscriptionId) return invalid("missing_subscription");

  if (session.status !== "complete") return invalid("session_not_complete");
  if (session.payment_status === "unpaid") return { kind: "awaiting_payment", sessionId };
  // "no_payment_required" is refused: nothing is free through Stripe in
  // Phase 1 (complimentary access is granted outside Stripe).
  if (session.payment_status !== "paid") return invalid("payment_not_confirmed");

  return {
    kind: "paid",
    order: {
      sessionId,
      userId: userId.toLowerCase(),
      product,
      amount: entry.amount,
      currency: CURRENCY,
      email: typeof session.customer_email === "string" ? session.customer_email : null,
      customerId: idOf(session.customer),
      subscriptionId,
      paymentIntentId: idOf(session.payment_intent),
      livemode: session.livemode,
    },
  };
}

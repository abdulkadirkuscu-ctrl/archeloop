// Storage interfaces used by the payment processor.
//
// LegacyOrderStore works against today's archeloop_orders table exactly as
// the existing webhook does (same columns, same values). It is what
// production access checks read.
//
// PaymentReviewStore is the quarantine for paid sessions that fail
// verification (supabase/migrations_draft/20261223_01_...). Required in every
// mode: a paid session is never acknowledged without an order or a review.
//
// LedgerStore is the new ledger (stripe_events, entitlements,
// billing_subscriptions; draft 20261223_02_...). It is written in shadow
// mode only: no page or API reads it to decide access.

import type { CheckoutSessionLike, VerifiedOrder } from "./verify.ts";
import type { IntegrationDecision, PriorSubscriptionState, SubscriptionLike } from "./lifecycle.ts";

export type ExistingOrder = {
  status: string;
  user_id: string | null;
  product: string | null;
  amount_due: number | null;
};

export type LegacyOrderStore = {
  findOrderBySession(sessionId: string): Promise<ExistingOrder | null>;
  /**
   * Must throw on any database error so the webhook returns 500 and Stripe
   * retries. Returns "duplicate" when the unique index on stripe_session_id
   * rejects the row (a concurrent delivery won); the caller then re-reads
   * the existing row and checks that it matches.
   */
  insertPaidOrder(order: VerifiedOrder, paidAt: string): Promise<"created" | "duplicate">;
  /** Best effort analytics row; failures are logged, never retried. */
  logEvent(name: string, value: string): Promise<void>;
};

export type ClaimResult = "claimed" | "done" | "busy";

export type ApplyCheckoutResult = "created" | "exists" | "created_customer_conflict" | "conflict";

// ---- Payment reviews (quarantine) -----------------------------------------

export type PaymentReviewReason =
  | "verification_failed" // paid, but product / amount / currency / mode / user did not verify
  | "existing_order_mismatch"; // an order for this session exists but differs

export type PaymentReviewInput = {
  sessionId: string;
  eventId: string;
  paymentIntentId: string | null;
  customerId: string | null;
  livemode: boolean;
  claimedUserId: string | null; // only a well-formed UUID, otherwise null
  claimedProduct: string | null; // truncated metadata value
  amountTotal: number | null;
  currency: string | null;
  reason: PaymentReviewReason;
  detail: string; // machine-readable verification reason, no personal data
};

export type ReviewStatus = "open" | "resolved_granted" | "resolved_refunded" | "dismissed";

export type PaymentReview = PaymentReviewInput & { status: ReviewStatus };

export type ReviewResolution =
  | { action: "grant"; order: VerifiedOrder }
  | { action: "refunded" }
  | { action: "dismiss"; basis: "not_paid" | "already_recorded" };

export type PaymentReviewStore = {
  /** Idempotent per session; throws on any database error (webhook -> 500). */
  recordReview(input: PaymentReviewInput): Promise<"created" | "exists">;
  getReview(sessionId: string): Promise<PaymentReview | null>;
  hasOpenReviewForUser(userId: string): Promise<boolean>;
  /**
   * One transaction: lock the review, require status 'open', apply the
   * resolution (for "grant": insert the verified order unless one exists),
   * write the audit row. Returns "not_open" if it was already resolved.
   */
  resolve(sessionId: string, resolution: ReviewResolution, actorUserId: string, note: string): Promise<"resolved" | "not_open" | "order_conflict">;
};

export type EntitlementStatus = "active" | "grace" | "expired" | "revoked" | "refunded" | "suspended";

export type LedgerStore = {
  claimEvent(e: { id: string; type: string; livemode: boolean; created: string }): Promise<ClaimResult>;
  finishEvent(id: string, status: "processed" | "ignored", note: string): Promise<void>;
  failEvent(id: string, error: string): Promise<void>;

  /**
   * One transaction: the legacy order row (so today's access checks keep
   * working), the new-ledger order columns and the entitlements it grants.
   * Idempotent per checkout session.
   */
  applyCheckoutPayment(order: VerifiedOrder, eventId: string): Promise<ApplyCheckoutResult>;

  findUserForSubscription(subscriptionId: string): Promise<string | null>;
  getSubscriptionState(subscriptionId: string): Promise<PriorSubscriptionState>;
  /**
   * One transaction: billing_subscriptions row + the subscription's
   * integration entitlement. `observedAt` is when the state was read from
   * Stripe; a write observed earlier than the stored one is skipped, so a
   * slow, stale worker cannot overwrite (or restore) newer state.
   */
  applySubscriptionState(sub: SubscriptionLike, userId: string | null, decision: IntegrationDecision, observedAt: string): Promise<"applied" | "stale">;

  findOrderByPaymentIntent(paymentIntentId: string): Promise<{ sessionId: string; userId: string; product: string } | null>;
  /** Changes the entitlements created by that checkout session (only those currently in `onlyFrom`, when given). */
  setSessionEntitlements(sessionId: string, status: EntitlementStatus, reason: string, onlyFrom?: EntitlementStatus[]): Promise<number>;
};

export type StripeReader = {
  retrieveSubscription(id: string): Promise<SubscriptionLike>;
};

/** What review resolution needs from Stripe (read-only). */
export type StripeReviewReader = {
  retrieveCheckoutSession(id: string): Promise<CheckoutSessionLike & { customer_details?: { email?: string | null } | null }>;
  /** Total charged and total refunded for a payment intent, in minor units. */
  paymentRefundState(paymentIntentId: string): Promise<{ amount: number; amountRefunded: number }>;
};

export type PaymentLog = {
  info(message: string, details?: Record<string, unknown>): void;
  /** Needs a human: surfaced in Vercel logs with a fixed, searchable prefix. */
  alert(code: string, details?: Record<string, unknown>): void;
};

export const consoleLog: PaymentLog = {
  info(message, details) {
    console.log(`[payments] ${message}${details ? ` ${JSON.stringify(details)}` : ""}`);
  },
  alert(code, details) {
    console.error(`[payments-alert] ${code}${details ? ` ${JSON.stringify(details)}` : ""}`);
  },
};

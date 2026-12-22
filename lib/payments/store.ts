// Storage interfaces used by the payment processor.
//
// LegacyOrderStore works against today's archeloop_orders table exactly as
// the existing webhook does (same columns, same values). It needs no schema
// change and is what production access checks read.
//
// LedgerStore is the new ledger (stripe_events, entitlements,
// billing_subscriptions). It exists only once the DRAFT migration in
// supabase/migrations_draft/ has been reviewed and run on an isolated
// preview database. In Phase 1 it is written in shadow mode only: no page or
// API reads it to decide access.

import type { VerifiedOrder } from "./verify.ts";
import type { IntegrationDecision, PriorSubscriptionState, SubscriptionLike } from "./lifecycle.ts";

export type LegacyOrderStore = {
  findOrderBySession(sessionId: string): Promise<{ status: string } | null>;
  /**
   * Must throw on any database error so the webhook returns 500 and Stripe
   * retries. Returns "exists" when a unique index on stripe_session_id
   * (draft migration step 3b) rejects a concurrent duplicate.
   */
  insertPaidOrder(order: VerifiedOrder, paidAt: string): Promise<"created" | "exists">;
  /** Best effort analytics row; failures are logged, never retried. */
  logEvent(name: string, value: string): Promise<void>;
};

export type ClaimResult = "claimed" | "done" | "busy";

export type ApplyCheckoutResult = "created" | "exists" | "created_customer_conflict";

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
  /** One transaction: billing_subscriptions row + the subscription's integration entitlement. */
  applySubscriptionState(sub: SubscriptionLike, userId: string | null, decision: IntegrationDecision): Promise<void>;

  findOrderByPaymentIntent(paymentIntentId: string): Promise<{ sessionId: string; userId: string; product: string } | null>;
  /** Changes the entitlements created by that checkout session (only those currently in `onlyFrom`, when given). */
  setSessionEntitlements(sessionId: string, status: EntitlementStatus, reason: string, onlyFrom?: EntitlementStatus[]): Promise<number>;
};

export type StripeReader = {
  retrieveSubscription(id: string): Promise<SubscriptionLike>;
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

// Stripe webhook event processing (Phase 1 payment integrity).
//
// Called only AFTER the signature has been verified and the livemode gate
// (lib/stripeWebhookMode.ts) has said "process".
//
// Two ways of running, chosen by PAYMENTS_LEDGER (see ledgerModeFromProcess):
//  - "legacy" (default): only today's archeloop_orders row is written, now
//    verified, de-duplicated and with database errors surfaced (HTTP 500,
//    Stripe retries) instead of silently dropped. Lifecycle, refund and
//    dispute events are acknowledged without writes, exactly as today.
//  - "shadow": additionally claims every event (idempotency), writes orders
//    and entitlements atomically through database functions and keeps the
//    new ledger in sync with subscriptions, refunds and disputes. Nothing
//    reads the new ledger to decide access yet ("Do not enforce the new
//    entitlement model until migration accuracy has been reviewed").

import { verifyCheckoutSession, type CheckoutSessionLike, type VerifiedOrder } from "./verify.ts";
import {
  decideIntegrationAccess,
  disputeEffect,
  refundEffect,
  type ChargeLike,
  type DisputeLike,
} from "./lifecycle.ts";
import type { LedgerStore, LegacyOrderStore, PaymentLog, StripeReader } from "./store.ts";

export type StripeEventLike = {
  id: string;
  type: string;
  livemode: boolean;
  created?: number;
  data: { object: unknown };
};

export type ProcessorDeps = {
  legacy: LegacyOrderStore;
  ledger: LedgerStore | null; // null = legacy mode
  stripe: StripeReader | null; // required in shadow mode
  now: () => Date;
  log: PaymentLog;
};

export type ProcessResult = { status: number; body: Record<string, unknown> };

type Outcome = { result: "processed" | "ignored"; detail: string };

export type LedgerMode = "legacy" | "shadow";

/** Anything but an explicit "shadow" is legacy: the safe default. */
export function ledgerModeFromProcess(env: Record<string, string | undefined> = process.env): LedgerMode {
  return env.PAYMENTS_LEDGER === "shadow" ? "shadow" : "legacy";
}

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);

function idOf(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") {
    return (value as { id: string }).id;
  }
  return null;
}

function subscriptionIdFromEvent(type: string, object: Record<string, unknown>): string | null {
  if (type.startsWith("customer.subscription.")) return idOf(object.id);
  // Invoices: older API versions use `subscription`, newer ones nest it.
  const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
  return idOf(object.subscription) ?? idOf(parent?.subscription_details?.subscription);
}

export async function processStripeEvent(event: StripeEventLike, deps: ProcessorDeps): Promise<ProcessResult> {
  const { ledger, log } = deps;

  if (ledger) {
    const claim = await ledger
      .claimEvent({
        id: event.id,
        type: event.type,
        livemode: event.livemode,
        created: new Date((event.created ?? Math.floor(deps.now().getTime() / 1000)) * 1000).toISOString(),
      })
      .catch((err: unknown) => {
        log.alert("event_claim_failed", { eventId: event.id, type: event.type, error: String(err) });
        return null;
      });
    if (claim === null) return { status: 500, body: { error: "Processing failed" } };
    if (claim === "done") return { status: 200, body: { received: true, duplicate: true } };
    // Another delivery of this event is being processed right now. A 409
    // makes Stripe retry later instead of processing it twice.
    if (claim === "busy") return { status: 409, body: { error: "Event is already being processed" } };
  }

  try {
    const outcome = await handle(event, deps);
    if (ledger) await ledger.finishEvent(event.id, outcome.result, outcome.detail);
    return { status: 200, body: { received: true, outcome: outcome.detail } };
  } catch (err) {
    log.alert("event_processing_failed", { eventId: event.id, type: event.type, error: String(err) });
    if (ledger) await ledger.failEvent(event.id, String(err)).catch(() => undefined);
    return { status: 500, body: { error: "Processing failed" } };
  }
}

async function handle(event: StripeEventLike, deps: ProcessorDeps): Promise<Outcome> {
  const object = (event.data?.object ?? {}) as Record<string, unknown>;

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return handleCheckout(event, object as unknown as CheckoutSessionLike, deps);

    case "checkout.session.async_payment_failed":
      deps.log.info("delayed payment failed; no access granted", { eventId: event.id, sessionId: idOf(object.id) });
      return { result: "processed", detail: "async_payment_failed" };

    case "charge.refunded":
      return handleRefund(event, object as unknown as ChargeLike, deps);

    case "charge.dispute.created":
    case "charge.dispute.closed":
      return handleDispute(event, object as unknown as DisputeLike, deps);
  }

  if (SUBSCRIPTION_EVENTS.has(event.type)) return handleSubscription(event, object, deps);

  return { result: "ignored", detail: "unhandled_type" };
}

async function recordLegacy(order: VerifiedOrder, deps: ProcessorDeps): Promise<"created" | "exists"> {
  // Without the draft unique index two simultaneous deliveries could both
  // pass this check; shadow mode closes that race inside a transaction.
  const existing = await deps.legacy.findOrderBySession(order.sessionId);
  if (existing) return "exists";
  return deps.legacy.insertPaidOrder(order, deps.now().toISOString());
}

async function handleCheckout(event: StripeEventLike, session: CheckoutSessionLike, deps: ProcessorDeps): Promise<Outcome> {
  const verdict = verifyCheckoutSession(session);

  if (verdict.kind === "invalid") {
    deps.log.alert("checkout_rejected", { eventId: event.id, sessionId: verdict.sessionId, reason: verdict.reason });
    return { result: "ignored", detail: `rejected:${verdict.reason}` };
  }
  if (verdict.kind === "awaiting_payment") {
    deps.log.info("checkout complete, payment not yet confirmed; no access granted", { eventId: event.id, sessionId: verdict.sessionId });
    return { result: "processed", detail: "awaiting_payment" };
  }

  const order = verdict.order;
  if (order.livemode !== event.livemode) {
    deps.log.alert("checkout_rejected", { eventId: event.id, sessionId: order.sessionId, reason: "livemode_mismatch" });
    return { result: "ignored", detail: "rejected:livemode_mismatch" };
  }

  const result = deps.ledger ? await deps.ledger.applyCheckoutPayment(order, event.id) : await recordLegacy(order, deps);

  if (result === "created_customer_conflict") {
    deps.log.alert("stripe_customer_linked_to_other_user", { eventId: event.id, sessionId: order.sessionId, customerId: order.customerId });
  }
  if (result !== "exists") {
    await deps.legacy.logEvent("stripe_checkout_completed", order.product).catch((err: unknown) => {
      deps.log.info("analytics event not recorded", { eventId: event.id, error: String(err) });
    });
    return { result: "processed", detail: "order_created" };
  }
  return { result: "processed", detail: "order_exists" };
}

async function handleSubscription(event: StripeEventLike, object: Record<string, unknown>, deps: ProcessorDeps): Promise<Outcome> {
  if (!deps.ledger) return { result: "ignored", detail: "ledger_disabled" };
  if (!deps.stripe) throw new Error("Stripe reader is required in shadow mode");

  const subscriptionId = subscriptionIdFromEvent(event.type, object);
  if (!subscriptionId) return { result: "ignored", detail: "no_subscription" };

  // Always re-read the subscription: events can arrive late, twice or out
  // of order, so the payload is never trusted as the current state.
  const sub = await deps.stripe.retrieveSubscription(subscriptionId);
  if (typeof sub.livemode === "boolean" && sub.livemode !== event.livemode) {
    deps.log.alert("subscription_livemode_mismatch", { eventId: event.id, subscriptionId });
    return { result: "ignored", detail: "rejected:livemode_mismatch" };
  }

  const [prior, userId] = await Promise.all([
    deps.ledger.getSubscriptionState(subscriptionId),
    deps.ledger.findUserForSubscription(subscriptionId),
  ]);
  if (!userId) deps.log.alert("subscription_without_user", { eventId: event.id, subscriptionId });

  const decision = decideIntegrationAccess(sub, prior, deps.now());
  await deps.ledger.applySubscriptionState(sub, userId, decision);
  return { result: "processed", detail: `subscription:${decision.status}` };
}

async function handleRefund(event: StripeEventLike, charge: ChargeLike, deps: ProcessorDeps): Promise<Outcome> {
  if (!deps.ledger) return { result: "ignored", detail: "ledger_disabled" };
  const effect = refundEffect(charge);
  if (effect === "none") return { result: "ignored", detail: "no_refund" };

  const paymentIntent = idOf(charge.payment_intent);
  const order = paymentIntent ? await deps.ledger.findOrderByPaymentIntent(paymentIntent) : null;
  if (!order) {
    // Subscription invoices and unknown charges: a person reconciles them.
    deps.log.alert("refund_needs_manual_review", { eventId: event.id, chargeId: charge.id, effect });
    return { result: "ignored", detail: "refund_unmatched" };
  }
  if (effect === "retain") return { result: "processed", detail: "partial_refund_retained" };
  await deps.ledger.setSessionEntitlements(order.sessionId, "refunded", "full_refund");
  return { result: "processed", detail: "refunded" };
}

async function handleDispute(event: StripeEventLike, dispute: DisputeLike, deps: ProcessorDeps): Promise<Outcome> {
  if (!deps.ledger) return { result: "ignored", detail: "ledger_disabled" };
  const effect = disputeEffect(event.type, dispute);
  if (effect === "none") return { result: "ignored", detail: "dispute_no_change" };

  const paymentIntent = idOf(dispute.payment_intent);
  const order = paymentIntent ? await deps.ledger.findOrderByPaymentIntent(paymentIntent) : null;
  if (!order) {
    deps.log.alert("dispute_needs_manual_review", { eventId: event.id, disputeId: dispute.id, effect });
    return { result: "ignored", detail: "dispute_unmatched" };
  }
  const status = effect === "suspend" ? "suspended" : effect === "restore" ? "active" : "revoked";
  // A won dispute only lifts the suspension; it never re-activates access
  // that was refunded or revoked for another reason.
  const onlyFrom = effect === "restore" ? (["suspended"] as const) : effect === "suspend" ? (["active", "grace"] as const) : undefined;
  await deps.ledger.setSessionEntitlements(order.sessionId, status, `dispute_${effect}`, onlyFrom ? [...onlyFrom] : undefined);
  deps.log.alert(`dispute_${effect}`, { eventId: event.id, disputeId: dispute.id, sessionId: order.sessionId });
  return { result: "processed", detail: `dispute:${effect}` };
}

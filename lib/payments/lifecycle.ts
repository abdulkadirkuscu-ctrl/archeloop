// Pure lifecycle rules for the new entitlement ledger (shadow mode only in
// Phase 1: nothing here changes what a customer can access today).
//
// Approved policy:
//  - cancellation keeps access to the end of the paid period;
//  - a failed renewal gets ONE 7-day grace window, never extended by
//    further failures, retries or by Stripe moving an unpaid subscription
//    into its next period; only a successful payment makes the customer
//    eligible for grace again;
//  - a full refund of a one-off purchase ends what it bought; a partial
//    refund retains access;
//  - a dispute suspends; won restores; lost revokes.

export const GRACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SubscriptionLike = {
  id: string;
  status: string;
  customer?: string | { id: string } | null;
  cancel_at_period_end?: boolean | null;
  current_period_end?: number | null; // older API versions
  items?: { data?: Array<{ current_period_end?: number | null }> } | null; // newer API versions
  livemode?: boolean;
};

export type PriorSubscriptionState = {
  graceUntil: string | null;
  graceUsedForPeriodEnd: string | null;
} | null;

export type IntegrationDecision = {
  status: "active" | "grace" | "expired";
  periodEnd: string | null;
  endsAt: string | null; // when access stops if nothing changes (null = rolling)
  graceUntil: string | null;
  graceUsedForPeriodEnd: string | null;
  reason: string;
};

export function subscriptionPeriodEnd(sub: SubscriptionLike): string | null {
  const fromItems = sub.items?.data
    ?.map((i) => i?.current_period_end)
    .filter((v): v is number => typeof v === "number");
  const seconds =
    typeof sub.current_period_end === "number"
      ? sub.current_period_end
      : fromItems && fromItems.length
        ? Math.max(...fromItems)
        : null;
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

export function decideIntegrationAccess(
  sub: SubscriptionLike,
  prior: PriorSubscriptionState,
  now: Date
): IntegrationDecision {
  const periodEnd = subscriptionPeriodEnd(sub);
  const keep = {
    graceUntil: prior?.graceUntil ?? null,
    graceUsedForPeriodEnd: prior?.graceUsedForPeriodEnd ?? null,
  };

  switch (sub.status) {
    case "active":
    case "trialing":
      return {
        status: "active",
        periodEnd,
        endsAt: sub.cancel_at_period_end ? periodEnd : null,
        graceUntil: null, // a successful payment clears any grace...
        graceUsedForPeriodEnd: null, // ...and restores eligibility for a future one
        reason: sub.cancel_at_period_end ? "cancelled_at_period_end" : "paid",
      };

    case "past_due": {
      // Grace is granted once between successful payments. Repeated
      // failures, and an unpaid subscription rolling into its next period,
      // keep the original window; they never extend it or start a new one.
      const alreadyGranted = keep.graceUsedForPeriodEnd !== null;
      const graceUntil = alreadyGranted
        ? keep.graceUntil
        : new Date(now.getTime() + GRACE_DAYS * DAY_MS).toISOString();
      const inGrace = graceUntil !== null && now.getTime() < Date.parse(graceUntil);
      return {
        status: inGrace ? "grace" : "expired",
        periodEnd,
        endsAt: graceUntil,
        graceUntil,
        graceUsedForPeriodEnd: alreadyGranted ? keep.graceUsedForPeriodEnd : periodEnd,
        reason: inGrace ? "payment_failed_grace" : "payment_failed_grace_ended",
      };
    }

    default:
      // canceled, unpaid, incomplete, incomplete_expired, paused, unknown
      return {
        status: "expired",
        periodEnd,
        endsAt: null,
        graceUntil: null,
        graceUsedForPeriodEnd: keep.graceUsedForPeriodEnd,
        reason: `subscription_${sub.status || "unknown"}`,
      };
  }
}

export type ChargeLike = {
  id: string;
  amount: number;
  amount_refunded?: number | null;
  refunded?: boolean | null;
  payment_intent?: string | { id: string } | null;
  livemode?: boolean;
};

export function refundEffect(charge: ChargeLike): "revoke" | "retain" | "none" {
  const refunded = charge.amount_refunded ?? 0;
  if (refunded <= 0) return "none";
  return charge.refunded === true || refunded >= charge.amount ? "revoke" : "retain";
}

export type DisputeLike = {
  id: string;
  status: string;
  charge?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  livemode?: boolean;
};

export function disputeEffect(
  eventType: string,
  dispute: DisputeLike
): "suspend" | "restore" | "revoke" | "none" {
  if (eventType === "charge.dispute.created") return "suspend";
  if (eventType === "charge.dispute.closed") {
    if (dispute.status === "won" || dispute.status === "warning_closed") return "restore";
    if (dispute.status === "lost") return "revoke";
  }
  return "none";
}

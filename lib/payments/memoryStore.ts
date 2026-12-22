// In-memory stores for tests. They model the semantics of the draft SQL
// functions (claim/reclaim with a lock, one transaction per apply_* call,
// idempotent per checkout session) so the processor can be tested without a
// database. They are a model, not proof that the SQL behaves the same:
// that needs the real-database tests on the isolated preview project.

import type { EntitlementStatus, LedgerStore, LegacyOrderStore, PaymentReview, PaymentReviewStore } from "./store.ts";
import { orderMatches } from "./processor.ts";

export type MemOrder = {
  user_id: string;
  product: string;
  email: string | null;
  amount_due: number;
  status: string;
  stripe_session_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_payment_intent_id?: string | null;
  livemode?: boolean;
  stripe_event_id?: string;
  paid_at: string;
};

export type MemEntitlement = {
  user_id: string;
  kind: "report_online" | "integration";
  source: "stripe";
  source_ref: string;
  status: EntitlementStatus;
  ends_at: string | null;
  grace_until: string | null;
  revoke_reason: string | null;
};

export type MemEvent = { id: string; type: string; status: string; attempts: number; locked_until: number; note?: string; error?: string };

export type MemDb = {
  orders: MemOrder[];
  analytics: Array<{ event_name: string; event_value: string }>;
  events: Map<string, MemEvent>;
  entitlements: MemEntitlement[];
  subscriptions: Map<string, { user_id: string | null; status: string; period_end: string | null; grace_until: string | null; grace_used_for_period_end: string | null; last_synced_at: string }>;
  reviews: Map<string, PaymentReview>;
  audit: Array<{ action: string; target: string; actor: string; note: string }>;
  uniqueSessionIndex: boolean; // models draft 20261223_01 step 1
  failNext: Set<string>; // operation names that throw once
};

const tick = () => new Promise((r) => setTimeout(r, 0)); // lets concurrent calls interleave

export function newMemDb(): MemDb {
  return { orders: [], analytics: [], events: new Map(), entitlements: [], subscriptions: new Map(), reviews: new Map(), audit: [], uniqueSessionIndex: false, failNext: new Set() };
}

function maybeFail(db: MemDb, op: string) {
  if (db.failNext.has(op)) {
    db.failNext.delete(op);
    throw new Error(`${op}: simulated database failure`);
  }
}

const LOCK_MS = 5 * 60 * 1000;
const STICKY: EntitlementStatus[] = ["suspended", "revoked", "refunded"];

export function memoryLegacyStore(db: MemDb, now: () => Date): LegacyOrderStore {
  return {
    async findOrderBySession(sessionId) {
      await tick();
      maybeFail(db, "findOrderBySession");
      const o = db.orders.find((x) => x.stripe_session_id === sessionId);
      return o ? { status: o.status, user_id: o.user_id, product: o.product, amount_due: o.amount_due } : null;
    },
    async insertPaidOrder(order, paidAt) {
      await tick();
      maybeFail(db, "insertPaidOrder");
      if (db.uniqueSessionIndex && db.orders.some((o) => o.stripe_session_id === order.sessionId)) return "duplicate";
      db.orders.push({
        user_id: order.userId,
        product: order.product,
        email: order.email,
        amount_due: order.amount / 100,
        status: "paid",
        stripe_session_id: order.sessionId,
        stripe_customer_id: order.customerId,
        stripe_subscription_id: order.subscriptionId,
        paid_at: paidAt,
      });
      void now;
      return "created";
    },
    async logEvent(name, value) {
      maybeFail(db, "logEvent");
      db.analytics.push({ event_name: name, event_value: value });
    },
  };
}

export function memoryLedgerStore(db: MemDb, now: () => Date): LedgerStore {
  return {
    async claimEvent(e) {
      maybeFail(db, "claimEvent");
      const t = now().getTime();
      const row = db.events.get(e.id);
      if (!row) {
        db.events.set(e.id, { id: e.id, type: e.type, status: "processing", attempts: 1, locked_until: t + LOCK_MS });
        return "claimed";
      }
      if (row.status === "processed" || row.status === "ignored") return "done";
      if (row.status === "failed" || (row.status === "processing" && row.locked_until < t)) {
        row.status = "processing";
        row.attempts++;
        row.locked_until = t + LOCK_MS;
        return "claimed";
      }
      return "busy";
    },
    async finishEvent(id, status, note) {
      maybeFail(db, "finishEvent");
      const row = db.events.get(id);
      if (row) Object.assign(row, { status, note, locked_until: 0 });
    },
    async failEvent(id, error) {
      const row = db.events.get(id);
      if (row) Object.assign(row, { status: "failed", error, locked_until: 0 });
    },

    async applyCheckoutPayment(order, eventId) {
      maybeFail(db, "applyCheckoutPayment");
      // One transaction: either everything below happens or nothing does.
      const existing = db.orders.find((o) => o.stripe_session_id === order.sessionId);
      if (existing) return orderMatches(existing, order) ? "exists" : "conflict";
      const conflict = Boolean(
        order.customerId && db.orders.some((o) => o.stripe_customer_id === order.customerId && o.user_id !== order.userId)
      );
      const orders = [...db.orders];
      const ents = [...db.entitlements];
      orders.push({
        user_id: order.userId,
        product: order.product,
        email: order.email,
        amount_due: order.amount / 100,
        status: "paid",
        stripe_session_id: order.sessionId,
        stripe_customer_id: order.customerId,
        stripe_subscription_id: order.subscriptionId,
        stripe_payment_intent_id: order.paymentIntentId,
        livemode: order.livemode,
        stripe_event_id: eventId,
        paid_at: now().toISOString(),
      });
      const base = { user_id: order.userId, source: "stripe" as const, ends_at: null, grace_until: null, revoke_reason: null, status: "active" as const };
      if (order.product === "report" || order.product === "bundle") {
        ents.push({ ...base, kind: "report_online", source_ref: order.sessionId });
      }
      if (order.product === "bundle") ents.push({ ...base, kind: "integration", source_ref: order.sessionId });
      if (order.product === "integration" && order.subscriptionId) {
        ents.push({ ...base, kind: "integration", source_ref: order.subscriptionId });
      }
      maybeFail(db, "applyCheckoutPayment:entitlements"); // mid-transaction failure rolls back
      db.orders = orders;
      db.entitlements = ents;
      return conflict ? "created_customer_conflict" : "created";
    },

    async findUserForSubscription(subscriptionId) {
      return db.orders.find((o) => o.stripe_subscription_id === subscriptionId)?.user_id ?? null;
    },
    async getSubscriptionState(subscriptionId) {
      const s = db.subscriptions.get(subscriptionId);
      return s ? { graceUntil: s.grace_until, graceUsedForPeriodEnd: s.grace_used_for_period_end } : null;
    },
    async applySubscriptionState(sub, userId, decision, observedAt) {
      maybeFail(db, "applySubscriptionState");
      const stored = db.subscriptions.get(sub.id);
      if (stored && Date.parse(stored.last_synced_at) > Date.parse(observedAt)) return "stale";
      db.subscriptions.set(sub.id, {
        last_synced_at: observedAt,
        user_id: userId,
        status: sub.status,
        period_end: decision.periodEnd,
        grace_until: decision.graceUntil,
        grace_used_for_period_end: decision.graceUsedForPeriodEnd,
      });
      if (!userId) return "applied";
      const ent = db.entitlements.find((x) => x.source_ref === sub.id && x.kind === "integration");
      if (!ent) {
        db.entitlements.push({ user_id: userId, kind: "integration", source: "stripe", source_ref: sub.id, status: decision.status, ends_at: decision.endsAt, grace_until: decision.graceUntil, revoke_reason: null });
      } else if (!STICKY.includes(ent.status)) {
        // A dispute suspension or refund is never undone by a lifecycle sync.
        Object.assign(ent, { status: decision.status, ends_at: decision.endsAt, grace_until: decision.graceUntil });
      }
      return "applied";
    },

    async findOrderByPaymentIntent(paymentIntentId) {
      const o = db.orders.find((x) => x.stripe_payment_intent_id === paymentIntentId);
      return o ? { sessionId: o.stripe_session_id, userId: o.user_id, product: o.product } : null;
    },
    async setSessionEntitlements(sessionId, status, reason, onlyFrom) {
      let n = 0;
      for (const e of db.entitlements) {
        if (e.source === "stripe" && e.source_ref === sessionId && (!onlyFrom || onlyFrom.includes(e.status))) {
          e.status = status;
          e.revoke_reason = status === "active" ? null : reason;
          n++;
        }
      }
      return n;
    },
  };
}

export function memoryReviewStore(db: MemDb, now: () => Date): PaymentReviewStore {
  return {
    async recordReview(input) {
      await tick();
      maybeFail(db, "recordReview");
      if (db.reviews.has(input.sessionId)) return "exists"; // unique stripe_session_id
      db.reviews.set(input.sessionId, { ...input, status: "open" });
      return "created";
    },
    async getReview(sessionId) {
      const r = db.reviews.get(sessionId);
      return r ? { ...r } : null;
    },
    async hasOpenReviewForUser(userId) {
      return [...db.reviews.values()].some((r) => r.claimedUserId === userId && r.status === "open");
    },
    async resolve(sessionId, resolution, actorUserId, note) {
      // One transaction with a row lock: check, apply, audit.
      maybeFail(db, "resolveReview");
      const r = db.reviews.get(sessionId);
      if (!r || r.status !== "open") return "not_open";
      if (resolution.action === "grant") {
        const o = resolution.order;
        const existing = db.orders.find((x) => x.stripe_session_id === sessionId);
        if (existing && !orderMatches(existing, o)) return "order_conflict";
        if (!existing) {
          db.orders.push({
            user_id: o.userId, product: o.product, email: o.email, amount_due: o.amount / 100, status: "paid",
            stripe_session_id: o.sessionId, stripe_customer_id: o.customerId, stripe_subscription_id: o.subscriptionId,
            paid_at: now().toISOString(),
          });
        }
        r.status = "resolved_granted";
      } else if (resolution.action === "refunded") {
        r.status = "resolved_refunded";
      } else {
        r.status = "dismissed";
      }
      db.audit.push({ action: `payment_review_${resolution.action}`, target: sessionId, actor: actorUserId, note });
      return "resolved";
    },
  };
}

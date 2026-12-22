// Supabase implementations of the payment stores (service-role client).
//
// The legacy store touches only archeloop_orders / archeloop_events with the
// columns the webhook already writes today. The ledger store calls the
// functions and tables defined in the DRAFT migration
// supabase/migrations_draft/20261222_phase1_payment_integrity.sql, which has
// NOT been run anywhere; using it before then fails loudly (HTTP 500), never
// silently.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { LedgerStore, LegacyOrderStore } from "./store.ts";

function fail(op: string, error: { message?: string } | null): never {
  throw new Error(`${op}: ${error?.message || "database error"}`);
}

export function supabaseLegacyStore(db: SupabaseClient): LegacyOrderStore {
  return {
    async findOrderBySession(sessionId) {
      const { data, error } = await db
        .from("archeloop_orders")
        .select("status")
        .eq("stripe_session_id", sessionId)
        .limit(1);
      if (error) fail("find order", error);
      return data && data.length ? { status: String(data[0].status) } : null;
    },

    async insertPaidOrder(order, paidAt) {
      // Same columns and values as the original webhook insert.
      const { error } = await db.from("archeloop_orders").insert({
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
      // 23505 = unique violation: a concurrent delivery recorded it first.
      if (error && (error as { code?: string }).code === "23505") return "exists";
      if (error) fail("insert order", error);
      return "created";
    },

    async logEvent(name, value) {
      const { error } = await db.from("archeloop_events").insert({ event_name: name, event_value: value });
      if (error) fail("log event", error);
    },
  };
}

export function supabaseLedgerStore(db: SupabaseClient): LedgerStore {
  async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await db.rpc(fn, args);
    if (error) fail(fn, error);
    return data as T;
  }

  return {
    async claimEvent(e) {
      const result = await rpc<string>("claim_stripe_event", {
        p_id: e.id,
        p_type: e.type,
        p_livemode: e.livemode,
        p_created: e.created,
      });
      if (result !== "claimed" && result !== "done" && result !== "busy") fail("claim_stripe_event", { message: `unexpected ${result}` });
      return result;
    },

    async finishEvent(id, status, note) {
      await rpc("finish_stripe_event", { p_id: id, p_status: status, p_note: note });
    },

    async failEvent(id, error) {
      await rpc("fail_stripe_event", { p_id: id, p_error: error.slice(0, 500) });
    },

    async applyCheckoutPayment(order, eventId) {
      const result = await rpc<string>("apply_checkout_payment", {
        p_event_id: eventId,
        p_session_id: order.sessionId,
        p_user_id: order.userId,
        p_product: order.product,
        p_amount_minor: order.amount,
        p_currency: order.currency,
        p_email: order.email,
        p_customer_id: order.customerId,
        p_subscription_id: order.subscriptionId,
        p_payment_intent_id: order.paymentIntentId,
        p_livemode: order.livemode,
      });
      if (result !== "created" && result !== "exists" && result !== "created_customer_conflict") {
        fail("apply_checkout_payment", { message: `unexpected ${result}` });
      }
      return result;
    },

    async findUserForSubscription(subscriptionId) {
      const { data, error } = await db
        .from("archeloop_orders")
        .select("user_id")
        .eq("stripe_subscription_id", subscriptionId)
        .not("user_id", "is", null)
        .limit(1);
      if (error) fail("find subscription user", error);
      return data && data.length ? String(data[0].user_id) : null;
    },

    async getSubscriptionState(subscriptionId) {
      const { data, error } = await db
        .from("billing_subscriptions")
        .select("grace_until, grace_used_for_period_end")
        .eq("provider", "stripe")
        .eq("provider_subscription_id", subscriptionId)
        .limit(1);
      if (error) fail("get subscription", error);
      if (!data || !data.length) return null;
      const iso = (v: unknown) => (v ? new Date(String(v)).toISOString() : null);
      return { graceUntil: iso(data[0].grace_until), graceUsedForPeriodEnd: iso(data[0].grace_used_for_period_end) };
    },

    async applySubscriptionState(sub, userId, decision) {
      await rpc("apply_subscription_state", {
        p_subscription_id: sub.id,
        p_user_id: userId,
        p_stripe_status: sub.status,
        p_cancel_at_period_end: Boolean(sub.cancel_at_period_end),
        p_period_end: decision.periodEnd,
        p_access_status: decision.status,
        p_ends_at: decision.endsAt,
        p_grace_until: decision.graceUntil,
        p_grace_used_for_period_end: decision.graceUsedForPeriodEnd,
        p_reason: decision.reason,
      });
    },

    async findOrderByPaymentIntent(paymentIntentId) {
      const { data, error } = await db
        .from("archeloop_orders")
        .select("stripe_session_id, user_id, product")
        .eq("stripe_payment_intent_id", paymentIntentId)
        .limit(1);
      if (error) fail("find order by payment", error);
      if (!data || !data.length) return null;
      return { sessionId: String(data[0].stripe_session_id), userId: String(data[0].user_id), product: String(data[0].product) };
    },

    async setSessionEntitlements(sessionId, status, reason, onlyFrom) {
      let query = db
        .from("entitlements")
        .update({ status, revoke_reason: status === "active" ? null : reason, updated_at: new Date().toISOString() })
        .eq("source", "stripe")
        .eq("source_ref", sessionId);
      if (onlyFrom) query = query.in("status", onlyFrom);
      const { data, error } = await query.select("id");
      if (error) fail("set entitlements", error);
      return data?.length ?? 0;
    },
  };
}

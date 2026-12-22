// Reconciliation of Stripe payments against recorded orders (pure).
//
// Input: paid Checkout Sessions listed from Stripe for a time window, and
// the orders recorded for the same window. Output: discrepancies for a
// person to review. It never writes. A read-only runner that lists sessions
// with a restricted Stripe key is a follow-up that needs approval.

import { verifyCheckoutSession, type CheckoutSessionLike } from "./verify.ts";

export type RecordedOrder = {
  stripe_session_id: string | null;
  user_id: string | null;
  product: string | null;
  amount_due: number | null;
  status: string;
};

export type Discrepancy =
  | { type: "paid_without_order"; sessionId: string }
  | { type: "order_without_paid_session"; sessionId: string }
  | { type: "duplicate_order"; sessionId: string; count: number }
  | { type: "order_mismatch"; sessionId: string; field: "user_id" | "product" | "amount_due" }
  | { type: "invalid_paid_session"; sessionId: string; reason: string };

export function reconcile(sessions: CheckoutSessionLike[], orders: RecordedOrder[]): Discrepancy[] {
  const out: Discrepancy[] = [];
  const bySession = new Map<string, RecordedOrder[]>();
  for (const o of orders) {
    if (!o.stripe_session_id) continue; // complimentary / historical rows: not Stripe
    const list = bySession.get(o.stripe_session_id) ?? [];
    list.push(o);
    bySession.set(o.stripe_session_id, list);
  }

  const paidIds = new Set<string>();
  for (const s of sessions) {
    if (s.payment_status !== "paid") continue;
    paidIds.add(s.id);
    const v = verifyCheckoutSession(s);
    if (v.kind === "invalid") {
      out.push({ type: "invalid_paid_session", sessionId: s.id, reason: v.reason });
      continue;
    }
    const recorded = bySession.get(s.id) ?? [];
    if (recorded.length === 0) {
      out.push({ type: "paid_without_order", sessionId: s.id });
      continue;
    }
    if (recorded.length > 1) out.push({ type: "duplicate_order", sessionId: s.id, count: recorded.length });
    if (v.kind !== "paid") continue;
    const o = recorded[0];
    if (o.user_id !== v.order.userId) out.push({ type: "order_mismatch", sessionId: s.id, field: "user_id" });
    if (o.product !== v.order.product) out.push({ type: "order_mismatch", sessionId: s.id, field: "product" });
    if (o.amount_due !== v.order.amount / 100) out.push({ type: "order_mismatch", sessionId: s.id, field: "amount_due" });
  }

  for (const [sessionId, list] of bySession) {
    if (!paidIds.has(sessionId) && list.some((o) => o.status === "paid")) {
      out.push({ type: "order_without_paid_session", sessionId });
    }
  }
  return out;
}

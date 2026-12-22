// Resolution of quarantined payments (payment_reviews).
//
// Every resolution is re-checked against Stripe at the moment it is made.
// There is deliberately no "grant anyway" path:
//
//  - grant: the session must still be complete + paid, not refunded, and
//    pass the SAME verification as the webhook (catalogue product, price,
//    currency, mode) for the product and user the operator names. The
//    operator may only correct metadata (which product, which account);
//    they cannot grant something whose catalogue price differs from what was
//    actually paid. A changed user is accepted only if that account's
//    confirmed email equals the email the customer gave Stripe.
//  - refunded: only when Stripe shows the payment fully refunded.
//  - dismiss: only when Stripe shows no completed payment ("not_paid"), or a
//    matching order for the session already exists ("already_recorded").
//    A genuine, unrefunded payment can therefore never be dismissed.
//
// Transitions: open -> resolved_granted | resolved_refunded | dismissed.
// All three are terminal (enforced again by a database trigger). The store
// applies each resolution in one transaction with an audit row; a second,
// concurrent resolution gets "not_open".
//
// Called only from a protected admin action (not built yet: it needs the
// admin hardening in the plan, section 14.2) or a reviewed script.

import { verifyCheckoutSession, type VerifiedOrder } from "./verify.ts";
import { orderMatches } from "./processor.ts";
import type { LegacyOrderStore, PaymentLog, PaymentReviewStore, ReviewResolution, StripeReviewReader } from "./store.ts";
import type { ProductKey } from "./catalog.ts";

export type ResolveRequest =
  | { action: "grant"; sessionId: string; product: ProductKey; userId: string; actorUserId: string; note: string }
  | { action: "refunded"; sessionId: string; actorUserId: string; note: string }
  | { action: "dismiss"; sessionId: string; basis: "not_paid" | "already_recorded"; actorUserId: string; note: string };

export type ResolveDeps = {
  reviews: PaymentReviewStore;
  legacy: LegacyOrderStore;
  stripe: StripeReviewReader;
  /** True only if the account exists and its email is confirmed and equal (case-insensitive) to `email`. */
  confirmedEmailMatches(userId: string, email: string): Promise<boolean>;
  expectLivemode: boolean;
  log: PaymentLog;
};

export type ResolveResult = { ok: true; status: string } | { ok: false; reason: string };

const refuse = (reason: string): ResolveResult => ({ ok: false, reason });

export async function resolvePaymentReview(req: ResolveRequest, deps: ResolveDeps): Promise<ResolveResult> {
  if (!req.note || req.note.trim().length < 5) return refuse("note_required");

  const review = await deps.reviews.getReview(req.sessionId);
  if (!review) return refuse("review_not_found");
  if (review.status !== "open") return refuse("review_not_open");
  if (review.livemode !== deps.expectLivemode) return refuse("wrong_environment");

  const session = await deps.stripe.retrieveCheckoutSession(req.sessionId);
  if (session.livemode !== deps.expectLivemode) return refuse("wrong_environment");
  const paid = session.status === "complete" && session.payment_status === "paid";

  let resolution: ReviewResolution;

  if (req.action === "grant") {
    if (!paid) return refuse("not_paid_in_stripe");
    const pi = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    if (pi) {
      const r = await deps.stripe.paymentRefundState(pi);
      if (r.amountRefunded > 0) return refuse("payment_refunded_in_stripe");
    }
    // Same verification as the webhook, with only the operator's metadata
    // correction applied.
    const verdict = verifyCheckoutSession({ ...session, metadata: { ...(session.metadata ?? {}), user_id: req.userId, product: req.product } });
    if (verdict.kind !== "paid") return refuse(`verification_failed:${verdict.kind === "invalid" ? verdict.reason : verdict.kind}`);
    const order: VerifiedOrder = verdict.order;

    if (order.userId !== (session.metadata?.user_id ?? "").toLowerCase()) {
      const email = session.customer_details?.email || session.customer_email;
      if (!email) return refuse("no_customer_email_to_confirm_account");
      if (!(await deps.confirmedEmailMatches(order.userId, email))) return refuse("account_email_does_not_match_payment");
    }
    resolution = { action: "grant", order };
  } else if (req.action === "refunded") {
    const pi = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    if (!pi) return refuse("no_payment_to_check");
    const r = await deps.stripe.paymentRefundState(pi);
    if (r.amountRefunded < r.amount || r.amount <= 0) return refuse("not_fully_refunded_in_stripe");
    resolution = { action: "refunded" };
  } else {
    if (req.basis === "not_paid") {
      if (paid) return refuse("payment_is_complete_in_stripe");
    } else {
      const existing = await deps.legacy.findOrderBySession(req.sessionId);
      const verdict = verifyCheckoutSession(session);
      if (!existing || verdict.kind !== "paid" || !orderMatches(existing, verdict.order)) return refuse("no_matching_order");
    }
    resolution = { action: "dismiss", basis: req.basis };
  }

  const result = await deps.reviews.resolve(req.sessionId, resolution, req.actorUserId, req.note.trim().slice(0, 500));
  if (result === "not_open") return refuse("review_not_open");
  if (result === "order_conflict") return refuse("existing_order_mismatch");
  deps.log.info("payment review resolved", { sessionId: req.sessionId, action: req.action });
  return { ok: true, status: req.action === "grant" ? "resolved_granted" : req.action === "refunded" ? "resolved_refunded" : "dismissed" };
}

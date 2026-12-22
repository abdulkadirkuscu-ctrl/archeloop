// Mock-based tests for Phase 1 payment integrity (synthetic data only; no
// database, no Stripe, no network).
//
// Run with:
//   node --experimental-strip-types lib/payments/payments.test.ts

import assert from "node:assert/strict";
import { verifyCheckoutSession, type CheckoutSessionLike } from "./verify.ts";
import { decideIntegrationAccess, disputeEffect, refundEffect, GRACE_DAYS, type SubscriptionLike } from "./lifecycle.ts";
import { ledgerModeFromProcess, processStripeEvent, type ProcessorDeps, type StripeEventLike } from "./processor.ts";
import { memoryLedgerStore, memoryLegacyStore, memoryReviewStore, newMemDb, type MemDb } from "./memoryStore.ts";
import { orderMatches } from "./processor.ts";
import { resolvePaymentReview, type ResolveDeps } from "./review.ts";
import { compareAccess } from "./shadow.ts";
import { reconcile } from "./reconcile.ts";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}\n     ${(err as Error).message}`);
  }
}

const USER = "00000000-0000-4000-8000-0000000000aa";
const OTHER_USER = "00000000-0000-4000-8000-0000000000bb";
const T0 = new Date("2027-01-10T12:00:00Z");
const DAY = 86_400_000;

let n = 0;
function session(over: Partial<CheckoutSessionLike> = {}): CheckoutSessionLike {
  n++;
  return {
    id: `cs_test_synthetic_${n}`,
    status: "complete",
    payment_status: "paid",
    mode: "payment",
    amount_total: 1900,
    currency: "gbp",
    customer: `cus_synthetic_${n}`,
    customer_email: "synthetic.person@example.com",
    subscription: null,
    payment_intent: `pi_synthetic_${n}`,
    metadata: { user_id: USER, product: "report" },
    livemode: false,
    ...over,
  };
}
const bundle = (over: Partial<CheckoutSessionLike> = {}) => session({ amount_total: 2900, metadata: { user_id: USER, product: "bundle" }, ...over });
const integration = (sub: string, over: Partial<CheckoutSessionLike> = {}) =>
  session({ mode: "subscription", amount_total: 1500, subscription: sub, payment_intent: null, metadata: { user_id: USER, product: "integration" }, ...over });

let e = 0;
function event(type: string, object: unknown, livemode = false): StripeEventLike {
  e++;
  return { id: `evt_synthetic_${e}`, type, livemode, created: Math.floor(T0.getTime() / 1000), data: { object } };
}

type Harness = { db: MemDb; deps: ProcessorDeps; alerts: string[]; clock: { t: number }; subs: Map<string, SubscriptionLike> };
function harness(mode: "legacy" | "shadow"): Harness {
  const db = newMemDb();
  const clock = { t: T0.getTime() };
  const now = () => new Date(clock.t);
  const alerts: string[] = [];
  const subs = new Map<string, SubscriptionLike>();
  const deps: ProcessorDeps = {
    legacy: memoryLegacyStore(db, now),
    reviews: memoryReviewStore(db, now),
    ledger: mode === "shadow" ? memoryLedgerStore(db, now) : null,
    stripe: mode === "shadow"
      ? {
          async retrieveSubscription(id) {
            const s = subs.get(id);
            if (!s) throw new Error(`no such subscription ${id}`);
            return s;
          },
        }
      : null,
    now,
    log: { info() {}, alert(code) { alerts.push(code); } },
  };
  return { db, deps, alerts, clock, subs };
}
const sub = (id: string, status: string, periodEndMs: number, over: Partial<SubscriptionLike> = {}): SubscriptionLike => ({
  id, status, customer: "cus_x", cancel_at_period_end: false, current_period_end: Math.floor(periodEndMs / 1000), livemode: false, ...over,
});

async function main() {
  // ---------------------------------------------------------------- verify
  await test("verify: complete + paid at catalogue price is paid", () => {
    const v = verifyCheckoutSession(session());
    assert.equal(v.kind, "paid");
    if (v.kind === "paid") assert.equal(v.order.amount, 1900);
  });
  await test("verify: redirect-only / unpaid session grants nothing (awaiting_payment)", () => {
    assert.equal(verifyCheckoutSession(session({ payment_status: "unpaid" })).kind, "awaiting_payment");
  });
  for (const [name, over, reason] of [
    ["no_payment_required refused", { payment_status: "no_payment_required" }, "payment_not_confirmed"],
    ["open session refused", { status: "open" }, "session_not_complete"],
    ["expired session refused", { status: "expired", payment_status: "unpaid" }, "session_not_complete"],
    ["discounted amount refused", { amount_total: 950 }, "amount_mismatch"],
    ["inflated amount refused", { amount_total: 190000 }, "amount_mismatch"],
    ["wrong currency refused", { currency: "usd" }, "currency_mismatch"],
    ["wrong mode refused", { mode: "subscription", subscription: "sub_x" }, "mode_mismatch"],
    ["unknown product refused", { metadata: { user_id: USER, product: "lifetime" } }, "unknown_product"],
    ["prototype product name refused", { metadata: { user_id: USER, product: "constructor" } }, "unknown_product"],
    ["missing user refused", { metadata: { product: "report" } }, "missing_or_malformed_user"],
    ["malformed user refused", { metadata: { user_id: "admin", product: "report" } }, "missing_or_malformed_user"],
    ["missing livemode refused", { livemode: undefined }, "livemode_unverifiable"],
  ] as const) {
    await test(`verify: ${name}`, () => {
      const v = verifyCheckoutSession(session(over as Partial<CheckoutSessionLike>));
      assert.equal(v.kind, "invalid");
      if (v.kind === "invalid") assert.equal(v.reason, reason);
    });
  }
  await test("verify: subscription without subscription id refused", () => {
    const v = verifyCheckoutSession(integration("x", { subscription: null }));
    assert.equal(v.kind === "invalid" && v.reason, "missing_subscription");
  });
  await test("verify: bundle and integration at catalogue prices are paid", () => {
    assert.equal(verifyCheckoutSession(bundle()).kind, "paid");
    assert.equal(verifyCheckoutSession(integration("sub_ok")).kind, "paid");
  });

  // ------------------------------------------------------------- lifecycle
  const PE = T0.getTime() + 20 * DAY;
  await test("lifecycle: active subscription is active with no end", () => {
    const d = decideIntegrationAccess(sub("s", "active", PE), null, T0);
    assert.equal(d.status, "active");
    assert.equal(d.endsAt, null);
  });
  await test("lifecycle: cancellation keeps access to the end of the paid period", () => {
    const d = decideIntegrationAccess(sub("s", "active", PE, { cancel_at_period_end: true }), null, T0);
    assert.equal(d.status, "active");
    assert.equal(d.endsAt, new Date(PE).toISOString());
  });
  await test("lifecycle: period end read from subscription items (newer API)", () => {
    const d = decideIntegrationAccess(sub("s", "active", PE, { current_period_end: undefined, items: { data: [{ current_period_end: Math.floor(PE / 1000) }] } }), null, T0);
    assert.equal(d.periodEnd, new Date(PE).toISOString());
  });
  await test(`lifecycle: first failed renewal gives ${GRACE_DAYS}-day grace`, () => {
    const d = decideIntegrationAccess(sub("s", "past_due", PE), null, T0);
    assert.equal(d.status, "grace");
    assert.equal(d.graceUntil, new Date(T0.getTime() + 7 * DAY).toISOString());
  });
  await test("lifecycle: repeated failures in the same period never extend grace", () => {
    const first = decideIntegrationAccess(sub("s", "past_due", PE), null, T0);
    const later = new Date(T0.getTime() + 5 * DAY);
    const again = decideIntegrationAccess(sub("s", "past_due", PE), first, later);
    assert.equal(again.graceUntil, first.graceUntil);
    const after = decideIntegrationAccess(sub("s", "past_due", PE), again, new Date(T0.getTime() + 8 * DAY));
    assert.equal(after.status, "expired");
    assert.equal(after.graceUntil, first.graceUntil);
  });
  await test("lifecycle: grace used, payment recovers, a later period gets a new grace", () => {
    const g1 = decideIntegrationAccess(sub("s", "past_due", PE), null, T0);
    const ok = decideIntegrationAccess(sub("s", "active", PE + 30 * DAY), g1, new Date(T0.getTime() + 3 * DAY));
    assert.equal(ok.status, "active");
    assert.equal(ok.graceUntil, null);
    const t2 = new Date(PE + 30 * DAY + DAY);
    const g2 = decideIntegrationAccess(sub("s", "past_due", PE + 60 * DAY), ok, t2);
    assert.equal(g2.status, "grace");
  });
  await test("lifecycle: an unpaid subscription rolling into its next period gets no new grace", () => {
    const g1 = decideIntegrationAccess(sub("s", "past_due", PE), null, T0);
    const nextPeriod = decideIntegrationAccess(sub("s", "past_due", PE + 30 * DAY), g1, new Date(PE + DAY));
    assert.equal(nextPeriod.status, "expired");
    assert.equal(nextPeriod.graceUntil, g1.graceUntil);
    const third = decideIntegrationAccess(sub("s", "past_due", PE + 60 * DAY), nextPeriod, new Date(PE + 31 * DAY));
    assert.equal(third.status, "expired");
  });
  for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused", "weird"]) {
    await test(`lifecycle: ${status} subscription has no access`, () => {
      assert.equal(decideIntegrationAccess(sub("s", status, PE), null, T0).status, "expired");
    });
  }
  await test("refund: full revokes, partial retains, none ignored", () => {
    assert.equal(refundEffect({ id: "c", amount: 1900, amount_refunded: 1900, refunded: true }), "revoke");
    assert.equal(refundEffect({ id: "c", amount: 1900, amount_refunded: 500 }), "retain");
    assert.equal(refundEffect({ id: "c", amount: 1900, amount_refunded: 0 }), "none");
  });
  await test("dispute: created suspends, won restores, lost revokes", () => {
    assert.equal(disputeEffect("charge.dispute.created", { id: "d", status: "needs_response" }), "suspend");
    assert.equal(disputeEffect("charge.dispute.closed", { id: "d", status: "won" }), "restore");
    assert.equal(disputeEffect("charge.dispute.closed", { id: "d", status: "lost" }), "revoke");
    assert.equal(disputeEffect("charge.dispute.updated", { id: "d", status: "under_review" }), "none");
  });

  // ------------------------------------------------------ processor: legacy
  await test("legacy: ledger mode defaults to legacy unless exactly 'shadow'", () => {
    assert.equal(ledgerModeFromProcess({}), "legacy");
    assert.equal(ledgerModeFromProcess({ PAYMENTS_LEDGER: "on" }), "legacy");
    assert.equal(ledgerModeFromProcess({ PAYMENTS_LEDGER: "SHADOW" }), "legacy");
    assert.equal(ledgerModeFromProcess({ PAYMENTS_LEDGER: "shadow" }), "shadow");
  });
  await test("legacy: paid checkout writes exactly one order (unchanged fields) and one analytics row", async () => {
    const h = harness("legacy");
    const s = session();
    const r = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r.status, 200);
    assert.equal(h.db.orders.length, 1);
    assert.deepEqual(
      { ...h.db.orders[0], paid_at: "x" },
      { user_id: USER, product: "report", email: "synthetic.person@example.com", amount_due: 19, status: "paid", stripe_session_id: s.id, stripe_customer_id: s.customer, stripe_subscription_id: null, paid_at: "x" }
    );
    assert.equal(h.db.analytics.length, 1);
  });
  await test("legacy: duplicate delivery and a different event for the same session create no second order", async () => {
    const h = harness("legacy");
    const s = session();
    const ev = event("checkout.session.completed", s);
    await processStripeEvent(ev, h.deps);
    const r2 = await processStripeEvent(ev, h.deps);
    const r3 = await processStripeEvent(event("checkout.session.async_payment_succeeded", s), h.deps);
    assert.equal(r2.status, 200);
    assert.equal(r3.body.outcome, "order_exists");
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.analytics.length, 1);
  });
  await test("legacy: database failure returns 500 (Stripe retries); the retry creates one order", async () => {
    const h = harness("legacy");
    const ev = event("checkout.session.completed", session());
    h.db.failNext.add("insertPaidOrder");
    const r1 = await processStripeEvent(ev, h.deps);
    assert.equal(r1.status, 500);
    assert.equal(h.db.orders.length, 0);
    assert.ok(h.alerts.includes("event_processing_failed"));
    const r2 = await processStripeEvent(ev, h.deps);
    assert.equal(r2.status, 200);
    assert.equal(h.db.orders.length, 1);
  });
  await test("legacy: lookup failure returns 500 and writes nothing", async () => {
    const h = harness("legacy");
    h.db.failNext.add("findOrderBySession");
    const r = await processStripeEvent(event("checkout.session.completed", session()), h.deps);
    assert.equal(r.status, 500);
    assert.equal(h.db.orders.length, 0);
  });
  await test("legacy: analytics failure does not fail the payment", async () => {
    const h = harness("legacy");
    h.db.failNext.add("logEvent");
    const r = await processStripeEvent(event("checkout.session.completed", session()), h.deps);
    assert.equal(r.status, 200);
    assert.equal(h.db.orders.length, 1);
  });
  await test("legacy: delayed payment - completed/unpaid grants nothing, async success grants once, async failure never", async () => {
    const h = harness("legacy");
    const s = session({ payment_status: "unpaid" });
    const r1 = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r1.body.outcome, "awaiting_payment");
    assert.equal(h.db.orders.length, 0);
    await processStripeEvent(event("checkout.session.async_payment_succeeded", { ...s, payment_status: "paid" }), h.deps);
    assert.equal(h.db.orders.length, 1);
    const f = session({ payment_status: "unpaid" });
    await processStripeEvent(event("checkout.session.completed", f), h.deps);
    await processStripeEvent(event("checkout.session.async_payment_failed", f), h.deps);
    assert.equal(h.db.orders.length, 1);
  });
  await test("legacy: unpaid session failing verification is ignored and alerted (no money taken, no review)", async () => {
    const h = harness("legacy");
    const r = await processStripeEvent(event("checkout.session.completed", session({ amount_total: 1, payment_status: "unpaid" })), h.deps);
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, "rejected:amount_mismatch");
    assert.equal(h.db.orders.length + h.db.reviews.size, 0);
    assert.deepEqual(h.alerts, ["checkout_rejected"]);
  });
  await test("legacy: session livemode disagreeing with the event is refused", async () => {
    const h = harness("legacy");
    const r = await processStripeEvent(event("checkout.session.completed", session({ livemode: false }), true), h.deps);
    assert.equal(r.body.outcome, "rejected:livemode_mismatch");
    assert.equal(h.db.orders.length, 0);
  });
  await test("legacy: lifecycle, refund and dispute events change nothing (existing access preserved)", async () => {
    const h = harness("legacy");
    await processStripeEvent(event("checkout.session.completed", session()), h.deps);
    const before = JSON.stringify(h.db);
    for (const [type, obj] of [
      ["customer.subscription.deleted", { id: "sub_1", status: "canceled" }],
      ["invoice.payment_failed", { id: "in_1", subscription: "sub_1" }],
      ["charge.refunded", { id: "ch_1", amount: 1900, amount_refunded: 1900, refunded: true, payment_intent: "pi_x" }],
      ["charge.dispute.created", { id: "dp_1", status: "needs_response", payment_intent: "pi_x" }],
      ["account.updated", { id: "acct_1" }],
    ] as const) {
      const r = await processStripeEvent(event(type, obj), h.deps);
      assert.equal(r.status, 200, type);
    }
    assert.equal(JSON.stringify(h.db), before);
  });

  // ------------------------------------------------------ processor: shadow
  await test("shadow: report order + one report entitlement, written together", async () => {
    const h = harness("shadow");
    const s = session();
    const ev = event("checkout.session.completed", s);
    const r = await processStripeEvent(ev, h.deps);
    assert.equal(r.status, 200);
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.orders[0].stripe_payment_intent_id, s.payment_intent);
    assert.equal(h.db.orders[0].stripe_event_id, ev.id);
    assert.deepEqual(h.db.entitlements.map((x) => [x.kind, x.source_ref, x.status]), [["report_online", s.id, "active"]]);
    assert.equal(h.db.events.get(ev.id)?.status, "processed");
  });
  await test("shadow: bundle grants report + integration (current behaviour, no end date)", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", bundle()), h.deps);
    assert.deepEqual(h.db.entitlements.map((x) => [x.kind, x.ends_at]).sort(), [["integration", null], ["report_online", null]]);
  });
  await test("shadow: integration entitlement is keyed on the subscription", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_k")), h.deps);
    assert.deepEqual(h.db.entitlements.map((x) => [x.kind, x.source_ref]), [["integration", "sub_k"]]);
  });
  await test("shadow: already-processed event is acknowledged without reprocessing", async () => {
    const h = harness("shadow");
    const ev = event("checkout.session.completed", session());
    await processStripeEvent(ev, h.deps);
    h.db.orders = []; // if it reprocessed, an order would reappear
    const r = await processStripeEvent(ev, h.deps);
    assert.equal(r.body.duplicate, true);
    assert.equal(h.db.orders.length, 0);
  });
  await test("shadow: concurrent delivery while processing returns 409", async () => {
    const h = harness("shadow");
    const ev = event("checkout.session.completed", session());
    await h.deps.ledger!.claimEvent({ id: ev.id, type: ev.type, livemode: false, created: T0.toISOString() });
    const r = await processStripeEvent(ev, h.deps);
    assert.equal(r.status, 409);
    assert.equal(h.db.orders.length, 0);
  });
  await test("shadow: a crashed claim is reclaimed after the lock expires", async () => {
    const h = harness("shadow");
    const ev = event("checkout.session.completed", session());
    await h.deps.ledger!.claimEvent({ id: ev.id, type: ev.type, livemode: false, created: T0.toISOString() });
    h.clock.t += 6 * 60 * 1000;
    const r = await processStripeEvent(ev, h.deps);
    assert.equal(r.status, 200);
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.events.get(ev.id)?.attempts, 2);
  });
  await test("shadow: failure mid-transaction leaves no order and no entitlement; retry succeeds once", async () => {
    const h = harness("shadow");
    const ev = event("checkout.session.completed", bundle());
    h.db.failNext.add("applyCheckoutPayment:entitlements");
    const r1 = await processStripeEvent(ev, h.deps);
    assert.equal(r1.status, 500);
    assert.equal(h.db.orders.length + h.db.entitlements.length, 0);
    assert.equal(h.db.events.get(ev.id)?.status, "failed");
    const r2 = await processStripeEvent(ev, h.deps);
    assert.equal(r2.status, 200);
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.entitlements.length, 2);
  });
  await test("shadow: claim failure (e.g. migration not run) returns 500 and writes nothing", async () => {
    const h = harness("shadow");
    h.db.failNext.add("claimEvent");
    const r = await processStripeEvent(event("checkout.session.completed", session()), h.deps);
    assert.equal(r.status, 500);
    assert.equal(h.db.orders.length, 0);
    assert.ok(h.alerts.includes("event_claim_failed"));
  });
  await test("shadow: Stripe customer already linked to another user is alerted", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", session({ customer: "cus_shared" })), h.deps);
    await processStripeEvent(event("checkout.session.completed", session({ customer: "cus_shared", metadata: { user_id: OTHER_USER, product: "report" } })), h.deps);
    assert.ok(h.alerts.includes("stripe_customer_linked_to_other_user"));
  });
  await test("shadow: out-of-order events - state comes from Stripe, not the payload", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_o")), h.deps);
    h.subs.set("sub_o", sub("sub_o", "canceled", PE));
    // A stale 'updated' event claiming active arrives after the cancellation.
    const r = await processStripeEvent(event("customer.subscription.updated", { id: "sub_o", status: "active" }), h.deps);
    assert.equal(r.body.outcome, "subscription:expired");
    assert.equal(h.db.entitlements.find((x) => x.source_ref === "sub_o")?.status, "expired");
  });
  await test("shadow: renewal failure -> grace once -> recovery -> cancellation at period end", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_g")), h.deps);
    h.subs.set("sub_g", sub("sub_g", "past_due", PE));
    await processStripeEvent(event("invoice.payment_failed", { id: "in_1", subscription: "sub_g" }), h.deps);
    const ent = () => h.db.entitlements.find((x) => x.source_ref === "sub_g")!;
    assert.equal(ent().status, "grace");
    const grace = ent().grace_until;
    h.clock.t += 3 * DAY;
    await processStripeEvent(event("invoice.payment_failed", { id: "in_1", parent: { subscription_details: { subscription: "sub_g" } } }), h.deps);
    assert.equal(ent().grace_until, grace, "grace not extended by a second failure");
    h.subs.set("sub_g", sub("sub_g", "active", PE + 30 * DAY, { cancel_at_period_end: true }));
    await processStripeEvent(event("invoice.paid", { id: "in_1", subscription: "sub_g" }), h.deps);
    assert.equal(ent().status, "active");
    assert.equal(ent().ends_at, new Date(PE + 30 * DAY).toISOString());
  });
  await test("shadow: subscription with no known user is alerted, not guessed", async () => {
    const h = harness("shadow");
    h.subs.set("sub_u", sub("sub_u", "active", PE));
    await processStripeEvent(event("customer.subscription.created", { id: "sub_u" }), h.deps);
    assert.ok(h.alerts.includes("subscription_without_user"));
    assert.equal(h.db.entitlements.length, 0);
  });
  await test("shadow: Stripe API failure during sync returns 500 for retry", async () => {
    const h = harness("shadow");
    const r = await processStripeEvent(event("customer.subscription.updated", { id: "sub_missing" }), h.deps);
    assert.equal(r.status, 500);
  });
  await test("shadow: full refund of a bundle marks both entitlements refunded; partial retains", async () => {
    const h = harness("shadow");
    const s = bundle();
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const p = await processStripeEvent(event("charge.refunded", { id: "ch", amount: 2900, amount_refunded: 500, payment_intent: s.payment_intent }), h.deps);
    assert.equal(p.body.outcome, "partial_refund_retained");
    assert.ok(h.db.entitlements.every((x) => x.status === "active"));
    await processStripeEvent(event("charge.refunded", { id: "ch", amount: 2900, amount_refunded: 2900, refunded: true, payment_intent: s.payment_intent }), h.deps);
    assert.ok(h.db.entitlements.every((x) => x.status === "refunded"));
    assert.equal(h.db.orders.length, 1, "the order row (financial record) is kept");
  });
  await test("shadow: unmatched refund goes to manual review", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("charge.refunded", { id: "ch", amount: 1500, amount_refunded: 1500, refunded: true, payment_intent: "pi_unknown" }), h.deps);
    assert.ok(h.alerts.includes("refund_needs_manual_review"));
  });
  await test("shadow: dispute suspends; lifecycle sync cannot lift it; won restores", async () => {
    const h = harness("shadow");
    const s = session();
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    await processStripeEvent(event("charge.dispute.created", { id: "dp", status: "needs_response", payment_intent: s.payment_intent }), h.deps);
    assert.equal(h.db.entitlements[0].status, "suspended");
    await processStripeEvent(event("charge.dispute.closed", { id: "dp", status: "won", payment_intent: s.payment_intent }), h.deps);
    assert.equal(h.db.entitlements[0].status, "active");
  });
  await test("shadow: lifecycle sync never lifts a suspended subscription entitlement", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_d")), h.deps);
    h.db.entitlements[0].status = "suspended";
    h.subs.set("sub_d", sub("sub_d", "active", PE));
    await processStripeEvent(event("invoice.paid", { id: "in", subscription: "sub_d" }), h.deps);
    assert.equal(h.db.entitlements[0].status, "suspended");
  });
  await test("shadow: a won dispute never re-activates a refunded purchase", async () => {
    const h = harness("shadow");
    const s = session();
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    await processStripeEvent(event("charge.refunded", { id: "ch", amount: 1900, amount_refunded: 1900, refunded: true, payment_intent: s.payment_intent }), h.deps);
    await processStripeEvent(event("charge.dispute.created", { id: "dp", status: "needs_response", payment_intent: s.payment_intent }), h.deps);
    assert.equal(h.db.entitlements[0].status, "refunded", "suspension does not overwrite a refund");
    await processStripeEvent(event("charge.dispute.closed", { id: "dp", status: "won", payment_intent: s.payment_intent }), h.deps);
    assert.equal(h.db.entitlements[0].status, "refunded");
  });
  await test("shadow: renewal events never duplicate the subscription entitlement", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_r")), h.deps);
    h.subs.set("sub_r", sub("sub_r", "active", PE));
    for (let i = 0; i < 3; i++) await processStripeEvent(event("invoice.paid", { id: `in_${i}`, subscription: "sub_r" }), h.deps);
    assert.equal(h.db.entitlements.filter((x) => x.source_ref === "sub_r").length, 1);
  });
  await test("shadow: lost dispute revokes", async () => {
    const h = harness("shadow");
    const s = session();
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    await processStripeEvent(event("charge.dispute.closed", { id: "dp", status: "lost", payment_intent: s.payment_intent }), h.deps);
    assert.equal(h.db.entitlements[0].status, "revoked");
  });

  // ---------------------------------------------------------- shadow compare
  await test("compare: legacy founding/private access with no ledger row is flagged would_lose", () => {
    const m = compareAccess([{ product: "bundle", status: "founding_access" }], [], T0);
    assert.deepEqual(m.map((x) => [x.area, x.kind]), [["report", "would_lose"], ["integration", "would_lose"]]);
  });
  await test("compare: matching access has no mismatch; expired grace counts as no access", () => {
    assert.deepEqual(compareAccess([{ product: "report", status: "paid" }], [{ kind: "report_online", status: "active", ends_at: null }], T0), []);
    const m = compareAccess([], [{ kind: "integration", status: "grace", ends_at: null, grace_until: new Date(T0.getTime() - 1).toISOString() }], T0);
    assert.deepEqual(m, []);
  });
  await test("compare: refunded ledger row against a paid legacy order is would_lose", () => {
    const m = compareAccess([{ product: "report", status: "paid" }], [{ kind: "report_online", status: "refunded", ends_at: null }], T0);
    assert.equal(m[0]?.kind, "would_lose");
  });

  // -------------------------------------------------------------- reconcile
  await test("reconcile: finds missing, orphan, duplicate and mismatched orders", () => {
    const a = session(), b = session(), c = session(), d = session();
    const out = reconcile(
      [a, b, c, d, session({ payment_status: "unpaid" })],
      [
        { stripe_session_id: b.id, user_id: USER, product: "report", amount_due: 19, status: "paid" },
        { stripe_session_id: c.id, user_id: USER, product: "report", amount_due: 19, status: "paid" },
        { stripe_session_id: c.id, user_id: USER, product: "report", amount_due: 19, status: "paid" },
        { stripe_session_id: d.id, user_id: OTHER_USER, product: "report", amount_due: 19, status: "paid" },
        { stripe_session_id: "cs_gone", user_id: USER, product: "report", amount_due: 19, status: "paid" },
        { stripe_session_id: null, user_id: USER, product: "bundle", amount_due: 0, status: "founding_access" },
      ]
    );
    assert.deepEqual(out.map((x) => x.type).sort(), ["duplicate_order", "order_mismatch", "order_without_paid_session", "paid_without_order"]);
  });

  // ---------------------------------------------------- quarantine (reviews)
  await test("quarantine: paid session failing verification is stored for review, never granted", async () => {
    const h = harness("legacy");
    const s = session({ amount_total: 1500 }); // paid, but £15 is not the report price
    const r = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, "review_opened:amount_mismatch");
    assert.equal(h.db.orders.length, 0);
    const rv = h.db.reviews.get(s.id)!;
    assert.equal(rv.status, "open");
    assert.equal(rv.claimedUserId, USER);
    assert.equal(rv.amountTotal, 1500);
    assert.ok(!JSON.stringify(rv).includes("@"), "no email stored");
    assert.deepEqual(h.alerts, ["payment_review_opened"]);
  });
  await test("quarantine: redelivery keeps one review and alerts once", async () => {
    const h = harness("legacy");
    const s = session({ currency: "eur" });
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const r2 = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r2.body.outcome, "review_exists:currency_mismatch");
    assert.equal(h.db.reviews.size, 1);
    assert.equal(h.alerts.length, 1);
  });
  await test("quarantine: failure to store the review returns 500 (retryable); the retry stores it", async () => {
    const h = harness("legacy");
    const ev = event("checkout.session.completed", session({ metadata: { product: "report" } }));
    h.db.failNext.add("recordReview");
    assert.equal((await processStripeEvent(ev, h.deps)).status, 500);
    assert.equal(h.db.reviews.size, 0);
    assert.equal((await processStripeEvent(ev, h.deps)).status, 200);
    assert.equal(h.db.reviews.size, 1);
    assert.equal([...h.db.reviews.values()][0].claimedUserId, null);
  });
  await test("quarantine: malformed metadata is truncated, not stored verbatim", async () => {
    const h = harness("legacy");
    const s = session({ metadata: { user_id: "not-a-uuid", product: "x".repeat(500) } });
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const rv = h.db.reviews.get(s.id)!;
    assert.equal(rv.claimedUserId, null);
    assert.equal(rv.claimedProduct?.length, 40);
  });
  await test("quarantine: a paid session whose livemode disagrees with the event is refused, not quarantined", async () => {
    const h = harness("legacy");
    await processStripeEvent(event("checkout.session.completed", session({ amount_total: 1, livemode: true }), false), h.deps);
    assert.equal(h.db.reviews.size, 0);
  });
  await test("orderMatches: only an identical paid order counts as a duplicate", () => {
    const v = verifyCheckoutSession(session());
    assert.equal(v.kind, "paid");
    if (v.kind !== "paid") return;
    const row = { status: "paid", user_id: USER, product: "report", amount_due: 19 };
    assert.equal(orderMatches(row, v.order), true);
    assert.equal(orderMatches({ ...row, user_id: OTHER_USER }, v.order), false);
    assert.equal(orderMatches({ ...row, product: "bundle" }, v.order), false);
    assert.equal(orderMatches({ ...row, amount_due: 29 }, v.order), false);
    assert.equal(orderMatches({ ...row, status: "private_access" }, v.order), false);
    assert.equal(orderMatches({ ...row, amount_due: null }, v.order), false);
  });
  await test("legacy: an existing order for the session that differs is quarantined and left untouched", async () => {
    const h = harness("legacy");
    const s = session();
    h.db.orders.push({ user_id: OTHER_USER, product: "report", email: null, amount_due: 19, status: "paid", stripe_session_id: s.id, stripe_customer_id: null, stripe_subscription_id: null, paid_at: "2026-01-01T00:00:00Z" });
    const r = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r.body.outcome, "review_opened:existing_order_mismatch");
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.orders[0].user_id, OTHER_USER);
  });
  await test("concurrency WITHOUT the unique index (today's schema): simultaneous deliveries can duplicate", async () => {
    const h = harness("legacy");
    const ev = event("checkout.session.completed", session());
    await Promise.all([processStripeEvent(ev, h.deps), processStripeEvent(ev, h.deps), processStripeEvent(ev, h.deps)]);
    assert.ok(h.db.orders.length > 1, "documents the limitation the index fixes");
  });
  await test("concurrency WITH the unique index: simultaneous deliveries -> exactly one order, all 200", async () => {
    const h = harness("legacy");
    h.db.uniqueSessionIndex = true;
    const ev = event("checkout.session.completed", session());
    const rs = await Promise.all(Array.from({ length: 5 }, () => processStripeEvent(ev, h.deps)));
    assert.equal(h.db.orders.length, 1);
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(rs.filter((r) => r.body.outcome === "order_created").length, 1);
    assert.equal(h.db.analytics.length, 1);
  });
  await test("concurrency WITH the index: a unique violation against a DIFFERENT order is quarantined, not treated as success", async () => {
    const h = harness("legacy");
    h.db.uniqueSessionIndex = true;
    const s = session();
    const mine = processStripeEvent(event("checkout.session.completed", s), h.deps);
    // Another writer records a different order for the same session in the race window.
    h.db.orders.push({ user_id: OTHER_USER, product: "bundle", email: null, amount_due: 29, status: "paid", stripe_session_id: s.id, stripe_customer_id: null, stripe_subscription_id: null, paid_at: "x" });
    const r = await mine;
    assert.equal(r.body.outcome, "review_opened:existing_order_mismatch");
    assert.equal(h.db.orders.length, 1);
  });
  await test("shadow: conflicting existing order is quarantined", async () => {
    const h = harness("shadow");
    const s = session();
    h.db.orders.push({ user_id: OTHER_USER, product: "report", email: null, amount_due: 19, status: "paid", stripe_session_id: s.id, stripe_customer_id: null, stripe_subscription_id: null, paid_at: "x" });
    const r = await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.equal(r.body.outcome, "review_opened:existing_order_mismatch");
    assert.equal(h.db.entitlements.length, 0);
  });
  await test("shadow: a stale (earlier-read) subscription state never overwrites or restores newer state", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_st")), h.deps);
    h.subs.set("sub_st", sub("sub_st", "canceled", PE));
    h.clock.t = T0.getTime() + 2 * DAY; // newer read: cancelled
    await processStripeEvent(event("customer.subscription.deleted", { id: "sub_st" }), h.deps);
    assert.equal(h.db.entitlements[0].status, "expired");
    h.subs.set("sub_st", sub("sub_st", "active", PE)); // what a slow worker read earlier
    h.clock.t = T0.getTime() + 1 * DAY;
    const r = await processStripeEvent(event("customer.subscription.updated", { id: "sub_st" }), h.deps);
    assert.equal(r.body.outcome, "subscription:stale_skipped");
    assert.equal(h.db.entitlements[0].status, "expired");
  });
  await test("shadow: immediate cancellation in Stripe ends access at once", async () => {
    const h = harness("shadow");
    await processStripeEvent(event("checkout.session.completed", integration("sub_now")), h.deps);
    h.subs.set("sub_now", sub("sub_now", "canceled", PE));
    await processStripeEvent(event("customer.subscription.deleted", { id: "sub_now" }), h.deps);
    assert.equal(h.db.entitlements[0].status, "expired");
  });

  // ------------------------------------------------------ review resolution
  type StripeState = { session: CheckoutSessionLike & { customer_details?: { email?: string | null } | null }; amount: number; refunded: number };
  function resolveHarness(sess: CheckoutSessionLike, opts: { confirmed?: Record<string, string> } = {}) {
    const h = harness("legacy");
    const st: StripeState = { session: { ...sess, customer_details: { email: "synthetic.person@example.com" } }, amount: sess.amount_total ?? 0, refunded: 0 };
    const deps: ResolveDeps = {
      reviews: h.deps.reviews,
      legacy: h.deps.legacy,
      stripe: {
        async retrieveCheckoutSession() { return st.session; },
        async paymentRefundState() { return { amount: st.amount, amountRefunded: st.refunded }; },
      },
      async confirmedEmailMatches(userId, email) { return opts.confirmed?.[userId] === email.toLowerCase(); },
      expectLivemode: false,
      log: h.deps.log,
    };
    return { h, st, deps };
  }
  const ADMIN = "00000000-0000-4000-8000-0000000000ad";
  const wrongProduct = () => session({ amount_total: 2900, metadata: { user_id: USER, product: "report" } }); // paid £29, metadata says report

  await test("resolve: grant after correcting the product to the one actually paid for; idempotent; audited", async () => {
    const s = wrongProduct();
    const { h, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const r = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "bundle", userId: USER, actorUserId: ADMIN, note: "Metadata said report; £29 bundle paid" }, deps);
    assert.deepEqual(r, { ok: true, status: "resolved_granted" });
    assert.equal(h.db.orders.length, 1);
    assert.equal(h.db.orders[0].product, "bundle");
    assert.equal(h.db.audit.length, 1);
    const again = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "bundle", userId: USER, actorUserId: ADMIN, note: "second attempt" }, deps);
    assert.deepEqual(again, { ok: false, reason: "review_not_open" });
    assert.equal(h.db.orders.length, 1);
  });
  await test("resolve: concurrent grants -> exactly one order", async () => {
    const s = wrongProduct();
    const { h, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const req = { action: "grant" as const, sessionId: s.id, product: "bundle" as const, userId: USER, actorUserId: ADMIN, note: "parallel resolution" };
    const rs = await Promise.all([resolvePaymentReview(req, deps), resolvePaymentReview(req, deps)]);
    assert.equal(rs.filter((x) => x.ok).length, 1);
    assert.equal(h.db.orders.length, 1);
  });
  await test("resolve: cannot grant a product whose price differs from what was paid (no override)", async () => {
    const s = wrongProduct();
    const { h, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const r = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "report", userId: USER, actorUserId: ADMIN, note: "try to grant report" }, deps);
    assert.deepEqual(r, { ok: false, reason: "verification_failed:amount_mismatch" });
    assert.equal(h.db.orders.length, 0);
  });
  await test("resolve: no grant once Stripe shows any refund", async () => {
    const s = wrongProduct();
    const { h, st, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    st.refunded = 100;
    const r = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "bundle", userId: USER, actorUserId: ADMIN, note: "after refund" }, deps);
    assert.deepEqual(r, { ok: false, reason: "payment_refunded_in_stripe" });
  });
  await test("resolve: granting to a different account requires its confirmed email to equal the payment email", async () => {
    const s = session({ metadata: { product: "report" } }); // no user in metadata
    const { h, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    const no = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "report", userId: OTHER_USER, actorUserId: ADMIN, note: "match by email" }, deps);
    assert.deepEqual(no, { ok: false, reason: "account_email_does_not_match_payment" });
    const { h: h2, deps: d2 } = resolveHarness(s, { confirmed: { [OTHER_USER]: "synthetic.person@example.com" } });
    await processStripeEvent(event("checkout.session.completed", s), h2.deps);
    const yes = await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "report", userId: OTHER_USER, actorUserId: ADMIN, note: "match by email" }, d2);
    assert.equal(yes.ok, true);
    assert.equal(h2.db.orders[0].user_id, OTHER_USER);
  });
  await test("resolve: 'refunded' only when Stripe shows a full refund", async () => {
    const s = wrongProduct();
    const { h, st, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    st.refunded = 1000;
    assert.deepEqual(await resolvePaymentReview({ action: "refunded", sessionId: s.id, actorUserId: ADMIN, note: "partial refund" }, deps), { ok: false, reason: "not_fully_refunded_in_stripe" });
    st.refunded = 2900;
    assert.deepEqual(await resolvePaymentReview({ action: "refunded", sessionId: s.id, actorUserId: ADMIN, note: "refunded in full" }, deps), { ok: true, status: "resolved_refunded" });
    assert.equal(h.db.orders.length, 0);
  });
  await test("resolve: a genuine unrefunded payment cannot be dismissed", async () => {
    const s = wrongProduct();
    const { h, st, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.deepEqual(await resolvePaymentReview({ action: "dismiss", basis: "not_paid", sessionId: s.id, actorUserId: ADMIN, note: "looks odd" }, deps), { ok: false, reason: "payment_is_complete_in_stripe" });
    assert.deepEqual(await resolvePaymentReview({ action: "dismiss", basis: "already_recorded", sessionId: s.id, actorUserId: ADMIN, note: "possible duplicate" }, deps), { ok: false, reason: "no_matching_order" });
    st.session = { ...st.session, payment_status: "unpaid" };
    assert.deepEqual(await resolvePaymentReview({ action: "dismiss", basis: "not_paid", sessionId: s.id, actorUserId: ADMIN, note: "not paid in Stripe" }, deps), { ok: true, status: "dismissed" });
  });
  await test("resolve: refused in the wrong environment and without a note", async () => {
    const s = wrongProduct();
    const { h, deps } = resolveHarness(s);
    await processStripeEvent(event("checkout.session.completed", s), h.deps);
    assert.deepEqual(await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "bundle", userId: USER, actorUserId: ADMIN, note: "" }, deps), { ok: false, reason: "note_required" });
    assert.deepEqual(await resolvePaymentReview({ action: "grant", sessionId: s.id, product: "bundle", userId: USER, actorUserId: ADMIN, note: "live check" }, { ...deps, expectLivemode: true }), { ok: false, reason: "wrong_environment" });
  });
  await test("pending state: an open review is visible for the customer's account", async () => {
    const h = harness("legacy");
    await processStripeEvent(event("checkout.session.completed", session({ amount_total: 1500 })), h.deps);
    assert.equal(await h.deps.reviews.hasOpenReviewForUser(USER), true);
    assert.equal(await h.deps.reviews.hasOpenReviewForUser(OTHER_USER), false);
  });
  await test("reconcile: a paid session under review is reported as under_review, not lost", () => {
    const a = session(), b = session({ amount_total: 1500 });
    const out = reconcile([a, b], [], [{ stripe_session_id: b.id, status: "open" }]);
    assert.deepEqual(out.map((x) => x.type).sort(), ["paid_without_order", "under_review"]);
    assert.deepEqual(reconcile([b], [], [{ stripe_session_id: b.id, status: "resolved_refunded" }]), []);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exitCode = failures.length ? 1 : 0;
}

void main();

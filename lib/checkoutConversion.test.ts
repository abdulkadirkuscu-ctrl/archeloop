// Validation for purchase-conversion verification (lib/checkoutConversion.ts).
//
// Run with:
//   node --experimental-strip-types lib/checkoutConversion.test.ts

import assert from "node:assert/strict";
import {
  CONVERSION_MAX_AGE_SECONDS,
  evaluateCheckoutSession,
  minorUnitsToAmount,
  type CheckoutSessionFields,
} from "./checkoutConversion.ts";

const NOW = 1_800_000_000;
const USER = "user-123";

function session(overrides: Partial<CheckoutSessionFields> = {}): CheckoutSessionFields {
  return {
    id: "cs_test_a1B2c3D4e5F6g7H8",
    status: "complete",
    payment_status: "paid",
    mode: "payment",
    amount_total: 1900,
    currency: "gbp",
    created: NOW - 60,
    metadata: { user_id: USER, product: "report" },
    livemode: true,
    ...overrides,
  };
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

check("£19 report converts to value 19 GBP", () => {
  const d = evaluateCheckoutSession(session(), USER, NOW);
  assert.equal(d.ok, true);
  if (d.ok) {
    assert.deepEqual(d.payload, {
      transactionId: "cs_test_a1B2c3D4e5F6g7H8",
      value: 19,
      currency: "GBP",
      product: "report",
    });
  }
});

check("£29 bundle converts to value 29", () => {
  const d = evaluateCheckoutSession(
    session({ amount_total: 2900, metadata: { user_id: USER, product: "bundle" } }),
    USER,
    NOW
  );
  assert.ok(d.ok && d.payload.value === 29 && d.payload.product === "bundle");
});

check("£15 initial membership (subscription mode) converts to value 15", () => {
  const d = evaluateCheckoutSession(
    session({
      mode: "subscription",
      amount_total: 1500,
      metadata: { user_id: USER, product: "integration" },
    }),
    USER,
    NOW
  );
  assert.ok(d.ok && d.payload.value === 15 && d.payload.product === "integration");
});

check("another user's session is rejected as not found", () => {
  const d = evaluateCheckoutSession(session(), "someone-else", NOW);
  assert.deepEqual(d, { ok: false, status: 404, reason: "not_found" });
});

check("missing metadata is rejected", () => {
  const d = evaluateCheckoutSession(session({ metadata: null }), USER, NOW);
  assert.equal(d.ok, false);
});

check("empty user id never matches", () => {
  const d = evaluateCheckoutSession(
    session({ metadata: { user_id: "", product: "report" } }),
    "",
    NOW
  );
  assert.equal(d.ok, false);
});

check("unpaid / open / expired Stripe sessions are rejected", () => {
  for (const s of [
    session({ payment_status: "unpaid" }),
    session({ payment_status: "no_payment_required" }),
    session({ status: "open", payment_status: "unpaid" }),
    session({ status: "expired", payment_status: "unpaid" }),
    session({ status: null }),
  ]) {
    const d = evaluateCheckoutSession(s, USER, NOW);
    assert.ok(!d.ok && d.status === 409, JSON.stringify(s));
  }
});

check("Stripe test-mode sessions are rejected even when fully paid", () => {
  for (const s of [
    session({ livemode: false }),
    session({ livemode: false, mode: "subscription", amount_total: 1500, metadata: { user_id: USER, product: "integration" } }),
    // a missing / non-boolean flag is treated as not live (fail closed)
    session({ livemode: undefined as unknown as boolean }),
    session({ livemode: "true" as unknown as boolean }),
  ]) {
    const d = evaluateCheckoutSession(s, USER, NOW);
    assert.deepEqual(d, { ok: false, status: 422, reason: "test_mode" });
  }
});

check("test-mode check does not reveal another user's session", () => {
  // ownership is checked first, so a test-mode session of another user is
  // still reported as not found
  const d = evaluateCheckoutSession(session({ livemode: false }), "someone-else", NOW);
  assert.deepEqual(d, { ok: false, status: 404, reason: "not_found" });
});

check("zero, negative, missing or fractional amounts are rejected", () => {
  for (const amount_total of [0, -100, null, 19.5]) {
    const d = evaluateCheckoutSession(session({ amount_total }), USER, NOW);
    assert.ok(!d.ok && d.status === 422, String(amount_total));
  }
});

check("missing or malformed currency is rejected", () => {
  for (const currency of [null, "", "pounds"]) {
    const d = evaluateCheckoutSession(session({ currency }), USER, NOW);
    assert.ok(!d.ok && d.status === 422, String(currency));
  }
});

check("unknown product or mismatched mode is rejected", () => {
  for (const s of [
    session({ metadata: { user_id: USER, product: "founding" } }),
    session({ metadata: { user_id: USER } }),
    session({ mode: "subscription" }), // report sold as subscription
    session({ metadata: { user_id: USER, product: "integration" } }), // integration in payment mode
  ]) {
    const d = evaluateCheckoutSession(s, USER, NOW);
    assert.ok(!d.ok && d.status === 422, JSON.stringify(s));
  }
});

check("sessions older than 24h are rejected", () => {
  const d = evaluateCheckoutSession(
    session({ created: NOW - CONVERSION_MAX_AGE_SECONDS - 1 }),
    USER,
    NOW
  );
  assert.deepEqual(d, { ok: false, status: 410, reason: "expired" });
  const fresh = evaluateCheckoutSession(
    session({ created: NOW - CONVERSION_MAX_AGE_SECONDS }),
    USER,
    NOW
  );
  assert.equal(fresh.ok, true);
});

check("transaction_id is the Stripe Checkout Session ID (stable)", () => {
  const a = evaluateCheckoutSession(session(), USER, NOW);
  const b = evaluateCheckoutSession(session(), USER, NOW + 3600);
  assert.ok(a.ok && b.ok && a.payload.transactionId === b.payload.transactionId);
});

check("minor unit conversion", () => {
  assert.equal(minorUnitsToAmount(1900, "gbp"), 19);
  assert.equal(minorUnitsToAmount(1999, "GBP"), 19.99);
  assert.equal(minorUnitsToAmount(500, "jpy"), 500);
});

console.log(`\n${passed} checks passed`);

// Validation for the Stripe webhook test-mode safeguard (lib/stripeWebhookMode.ts).
//
// Run with:
//   node --experimental-strip-types lib/stripeWebhookMode.test.ts

import assert from "node:assert/strict";
import {
  decideWebhookEvent,
  eventLivemode,
  testOrdersEnabled,
  type WebhookModeEnv,
} from "./stripeWebhookMode.ts";

const PROD_DB = "https://prodproject.supabase.co";
const PREVIEW_DB = "https://previewproject.supabase.co";

const PRODUCTION: WebhookModeEnv = {
  vercelEnv: "production",
  siteUrl: "https://www.archeloop.com",
  supabaseUrl: PROD_DB,
  testOrdersSupabaseUrl: undefined,
};

// A preview that (wrongly or temporarily) shares the production database.
const SHARED_PREVIEW: WebhookModeEnv = {
  vercelEnv: "preview",
  siteUrl: "https://archeloop-git-feature.vercel.app",
  supabaseUrl: PROD_DB,
  testOrdersSupabaseUrl: undefined,
};

// A correctly isolated preview: own database, explicitly declared.
const ISOLATED_PREVIEW: WebhookModeEnv = {
  vercelEnv: "preview",
  siteUrl: "https://archeloop-git-feature.vercel.app",
  supabaseUrl: PREVIEW_DB,
  testOrdersSupabaseUrl: PREVIEW_DB,
};

function event(livemode: unknown, objectLivemode: unknown = livemode) {
  return {
    id: "evt_123",
    type: "checkout.session.completed",
    livemode,
    data: { object: { id: "cs_x", object: "checkout.session", livemode: objectLivemode } },
  };
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- Production -----------------------------------------------------------

check("production: live event is processed (existing behaviour preserved)", () => {
  assert.deepEqual(decideWebhookEvent(event(true), PRODUCTION), { action: "process", livemode: true });
});

check("production: test event is ignored with 200 (no write, no retries)", () => {
  assert.deepEqual(decideWebhookEvent(event(false), PRODUCTION), {
    action: "ignore", status: 200, reason: "test_mode_not_enabled",
  });
});

check("production: opt-in variable set by mistake still cannot enable test orders", () => {
  const env = { ...PRODUCTION, testOrdersSupabaseUrl: PROD_DB };
  assert.equal(testOrdersEnabled(env), false);
  assert.equal(decideWebhookEvent(event(false), env).action, "ignore");
  assert.equal(decideWebhookEvent(event(true), env).action, "process");
});

check("production host without VERCEL_ENV still blocks test orders", () => {
  for (const siteUrl of ["https://www.archeloop.com", "https://archeloop.com", "https://WWW.ARCHELOOP.COM/"]) {
    const env = { vercelEnv: undefined, siteUrl, supabaseUrl: PROD_DB, testOrdersSupabaseUrl: PROD_DB };
    assert.equal(testOrdersEnabled(env), false, siteUrl);
    assert.equal(decideWebhookEvent(event(false), env).action, "ignore", siteUrl);
  }
});

// --- Preview sharing the production database -------------------------------

check("shared preview: test event is ignored (cannot create production entitlements)", () => {
  assert.equal(decideWebhookEvent(event(false), SHARED_PREVIEW).action, "ignore");
});

check("shared preview: live event keeps existing behaviour", () => {
  assert.equal(decideWebhookEvent(event(true), SHARED_PREVIEW).action, "process");
});

check("opt-in naming a different database than the one in use is refused", () => {
  const env = { ...SHARED_PREVIEW, testOrdersSupabaseUrl: PREVIEW_DB };
  assert.equal(testOrdersEnabled(env), false);
  assert.equal(decideWebhookEvent(event(false), env).action, "ignore");
});

// --- Isolated preview -----------------------------------------------------

check("isolated preview: test event is processed", () => {
  assert.deepEqual(decideWebhookEvent(event(false), ISOLATED_PREVIEW), { action: "process", livemode: false });
});

check("isolated preview: live event is ignored (real payments stay in production)", () => {
  assert.deepEqual(decideWebhookEvent(event(true), ISOLATED_PREVIEW), {
    action: "ignore", status: 200, reason: "live_event_in_test_environment",
  });
});

check("isolated: URL comparison ignores case and trailing slash only", () => {
  assert.equal(testOrdersEnabled({ ...ISOLATED_PREVIEW, testOrdersSupabaseUrl: "HTTPS://PreviewProject.supabase.co/" }), true);
  assert.equal(testOrdersEnabled({ ...ISOLATED_PREVIEW, testOrdersSupabaseUrl: "https://previewproject.supabase.co.evil.com" }), false);
  assert.equal(testOrdersEnabled({ ...ISOLATED_PREVIEW, testOrdersSupabaseUrl: "https://previewproject.supabase.co:8443" }), false);
});

check("local development (no VERCEL_ENV) can be isolated explicitly", () => {
  const env = { vercelEnv: undefined, siteUrl: "http://localhost:3000", supabaseUrl: PREVIEW_DB, testOrdersSupabaseUrl: PREVIEW_DB };
  assert.equal(testOrdersEnabled(env), true);
  assert.equal(testOrdersEnabled({ ...env, vercelEnv: "development" }), true);
});

// --- Fail closed ----------------------------------------------------------

check("missing or malformed configuration fails closed", () => {
  const cases: Partial<WebhookModeEnv>[] = [
    { testOrdersSupabaseUrl: undefined },
    { testOrdersSupabaseUrl: "" },
    { testOrdersSupabaseUrl: "on" },
    { testOrdersSupabaseUrl: "true" },
    { testOrdersSupabaseUrl: "previewproject.supabase.co" },
    { supabaseUrl: undefined },
    { siteUrl: undefined },
    { siteUrl: "not a url" },
    { siteUrl: "ftp://archeloop-preview.example" },
    { vercelEnv: "production" },
  ];
  for (const override of cases) {
    const env = { ...ISOLATED_PREVIEW, ...override };
    assert.equal(testOrdersEnabled(env), false, JSON.stringify(override));
    assert.equal(decideWebhookEvent(event(false), env).action, "ignore", JSON.stringify(override));
  }
});

check("unverifiable mode is rejected with 400 in every environment", () => {
  const bad = [
    event(undefined),
    event(null),
    event("false"),
    event(0),
    event(true, false),
    event(false, true),
    { id: "evt", type: "checkout.session.completed", livemode: true, data: { object: { id: "cs_x" } } },
    { id: "evt", type: "checkout.session.completed", livemode: false, data: { object: { id: "cs_x" } } },
    { id: "evt", type: "x", livemode: true, data: { object: { id: "o", livemode: null } } },
    { id: "evt", type: "x", livemode: true },
    { id: "evt", type: "x", livemode: true, data: {} },
    { id: "evt", type: "x", livemode: true, data: { object: null } },
    null,
    "event",
  ];
  for (const env of [PRODUCTION, SHARED_PREVIEW, ISOLATED_PREVIEW]) {
    for (const e of bad) {
      assert.deepEqual(decideWebhookEvent(e, env), {
        action: "reject", status: 400, reason: "mode_unverifiable",
      }, JSON.stringify(e));
    }
  }
});

check("eventLivemode reads agreeing flags only", () => {
  assert.equal(eventLivemode(event(true)), true);
  assert.equal(eventLivemode(event(false)), false);
  assert.equal(eventLivemode(event(true, false)), null);
});

check("non-writing event whose object type has no livemode field uses the signed event flag", () => {
  const live = { id: "evt", type: "account.updated", livemode: true, data: { object: { id: "acct_x" } } };
  const test = { ...live, livemode: false };
  assert.deepEqual(decideWebhookEvent(live, PRODUCTION), { action: "process", livemode: true });
  assert.equal(decideWebhookEvent(test, PRODUCTION).action, "ignore");
  assert.equal(decideWebhookEvent(test, SHARED_PREVIEW).action, "ignore");
});

check("renewal / refund event types are gated the same way", () => {
  for (const type of ["invoice.paid", "invoice.payment_succeeded", "charge.refunded", "customer.subscription.deleted"]) {
    const live = { ...event(true), type };
    const test = { ...event(false), type };
    assert.equal(decideWebhookEvent(live, PRODUCTION).action, "process", type);
    assert.equal(decideWebhookEvent(test, PRODUCTION).action, "ignore", type);
    assert.equal(decideWebhookEvent(test, SHARED_PREVIEW).action, "ignore", type);
  }
});

console.log(`\n${passed} checks passed`);

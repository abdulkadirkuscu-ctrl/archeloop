// Decides whether a verified Stripe webhook event may change the database.
//
// Stripe test-mode events (test keys, test cards) must never create paid
// orders, memberships or entitlements in the production database. They are
// processed only in an environment that has been explicitly configured for
// isolated test checkout with its own, separate Supabase database.
//
// Pure function over the event's livemode flags and a few environment values,
// so it can be unit tested with
//   node --experimental-strip-types lib/stripeWebhookMode.test.ts
//
// It does not change what a processed event writes.

import { isProductionHost } from "./analyticsPrivacy.ts";

export type WebhookModeEnv = {
  /** Vercel's VERCEL_ENV: "production" | "preview" | "development" | unset. */
  vercelEnv: string | undefined;
  /** NEXT_PUBLIC_SITE_URL of this deployment. */
  siteUrl: string | undefined;
  /** NEXT_PUBLIC_SUPABASE_URL: the database this deployment writes to. */
  supabaseUrl: string | undefined;
  /**
   * STRIPE_TEST_ORDERS_SUPABASE_URL: explicit opt-in naming the separate,
   * non-production database that test-mode orders may be written to. Must
   * equal supabaseUrl. Never set in Production.
   */
  testOrdersSupabaseUrl: string | undefined;
};

export type WebhookModeDecision =
  | { action: "process"; livemode: boolean }
  | { action: "ignore"; status: 200; reason: "test_mode_not_enabled" | "live_event_in_test_environment" }
  | { action: "reject"; status: 400; reason: "mode_unverifiable" };

function normalisedOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True only when this deployment has been explicitly configured as an
 * isolated test-checkout environment. Fails closed on anything missing,
 * malformed or production-like.
 */
export function testOrdersEnabled(env: WebhookModeEnv): boolean {
  if (env.vercelEnv === "production") return false;

  const site = normalisedOrigin(env.siteUrl);
  if (!site) return false;
  if (isProductionHost(new URL(site).hostname)) return false;

  const database = normalisedOrigin(env.supabaseUrl);
  const declared = normalisedOrigin(env.testOrdersSupabaseUrl);
  if (!database || !declared) return false;

  return database === declared;
}

// Event types whose handler writes to the database. For these, the object's
// own livemode flag is required as well as the event's. Add any new
// order / membership / entitlement handler here.
// Must list every type lib/payments/processor.ts acts on.
export const WRITING_EVENT_TYPES = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
]);

/**
 * Reads livemode from the (signed) event and from the object it carries.
 * The event flag must be a boolean. The object flag must agree whenever the
 * object has one, and must be present for event types that write. Anything
 * else means the mode cannot be verified (null).
 *
 * Events that write nothing are not rejected merely because their object
 * type has no livemode field, so unrelated subscriptions cannot make the
 * live endpoint fail (Stripe retries failures and may disable the endpoint).
 */
export function eventLivemode(event: unknown): boolean | null {
  if (!event || typeof event !== "object") return null;
  const e = event as { type?: unknown; livemode?: unknown; data?: { object?: unknown } };
  if (typeof e.livemode !== "boolean") return null;

  const object = e.data?.object;
  if (!object || typeof object !== "object") return null;

  const hasObjectFlag = Object.prototype.hasOwnProperty.call(object, "livemode");
  const writes = typeof e.type === "string" && WRITING_EVENT_TYPES.has(e.type);
  if (!hasObjectFlag) return writes ? null : e.livemode;

  const objectLivemode = (object as { livemode?: unknown }).livemode;
  if (typeof objectLivemode !== "boolean") return null;

  return e.livemode === objectLivemode ? e.livemode : null;
}

export function decideWebhookEvent(
  event: unknown,
  env: WebhookModeEnv
): WebhookModeDecision {
  const livemode = eventLivemode(event);

  if (livemode === null) {
    return { action: "reject", status: 400, reason: "mode_unverifiable" };
  }

  const isolatedTestEnvironment = testOrdersEnabled(env);

  if (livemode) {
    // A test environment must never record real payments into its
    // test database (and real payments must not be split across databases).
    return isolatedTestEnvironment
      ? { action: "ignore", status: 200, reason: "live_event_in_test_environment" }
      : { action: "process", livemode: true };
  }

  return isolatedTestEnvironment
    ? { action: "process", livemode: false }
    : { action: "ignore", status: 200, reason: "test_mode_not_enabled" };
}

export function webhookModeEnvFromProcess(): WebhookModeEnv {
  return {
    vercelEnv: process.env.VERCEL_ENV,
    siteUrl: process.env.NEXT_PUBLIC_SITE_URL,
    supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
    testOrdersSupabaseUrl: process.env.STRIPE_TEST_ORDERS_SUPABASE_URL,
  };
}

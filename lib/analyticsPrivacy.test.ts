// Validation for the Google tracking privacy rules (lib/analyticsPrivacy.ts).
//
// Run with:
//   node --experimental-strip-types lib/analyticsPrivacy.test.ts

import assert from "node:assert/strict";
import {
  filterEventParams,
  generalisePath,
  hasAdClickId,
  isCheckoutSessionId,
  isRawUrlSafe,
  isReferrerRawSafe,
  isPrivatePath,
  isProductionHost,
  sanitizePageLocation,
  sanitizePageTitle,
  sanitizeReferrer,
} from "./analyticsPrivacy.ts";

const O = "https://www.archeloop.com";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

check("Stripe session_id never reaches page_location", () => {
  const loc = sanitizePageLocation(
    `${O}/account?checkout=success&session_id=cs_live_a1B2c3D4e5F6g7H8i9`
  );
  assert.equal(loc, `${O}/account`);
  assert.ok(!loc.includes("cs_"));
});

check("Shadow Loop names in query strings are removed", () => {
  assert.equal(
    sanitizePageLocation(`${O}/report-preview?loop=Control%20Loop`),
    `${O}/report-preview`
  );
});

check("report IDs are generalised", () => {
  assert.equal(
    sanitizePageLocation(`${O}/report/6f1c2b9e-0d4c-4a57-9a7e-1234567890ab`),
    `${O}/report/[id]`
  );
});

check("loop / archetype / journey slugs are generalised", () => {
  assert.equal(sanitizePageLocation(`${O}/loops/control-loop`), `${O}/loops/[slug]`);
  assert.equal(sanitizePageLocation(`${O}/archetypes/warrior`), `${O}/archetypes/[archetype]`);
  assert.equal(sanitizePageLocation(`${O}/integration/some-journey`), `${O}/integration/[slug]`);
  assert.equal(sanitizePageLocation(`${O}/loops`), `${O}/loops`);
  assert.equal(sanitizePageLocation(`${O}/archetypes`), `${O}/archetypes`);
});

check("auth tokens and redirects are removed", () => {
  assert.equal(
    sanitizePageLocation(`${O}/auth/confirm?token_hash=abc123&type=email&next=/account`),
    `${O}/auth`
  );
  assert.equal(
    sanitizePageLocation(`${O}/auth/login?redirectTo=%2Freport%2Fabc`),
    `${O}/auth`
  );
});

check("fragments are always removed", () => {
  assert.equal(sanitizePageLocation(`${O}/loops#control`), `${O}/loops`);
});

check("ad-click and campaign parameters are kept on public pages", () => {
  assert.equal(
    sanitizePageLocation(`${O}/?gclid=Cj0KCQ_abc-123&utm_source=google&utm_medium=cpc&email=a@b.com`),
    `${O}/?gclid=Cj0KCQ_abc-123&utm_source=google&utm_medium=cpc`
  );
  assert.equal(
    sanitizePageLocation(`${O}/assessment?gbraid=0AAAA&resume=checkout`),
    `${O}/assessment?gbraid=0AAAA`
  );
});

check("only explicit standard parameters are kept", () => {
  assert.equal(
    sanitizePageLocation(
      `${O}/?utm_source=google&utm_medium=cpc&utm_campaign=pmax_uk&utm_id=123&utm_term=anxiety&utm_content=ad1&gclsrc=aw.ds&dclid=x&fbclid=y`
    ),
    `${O}/?utm_source=google&utm_medium=cpc&utm_campaign=pmax_uk&utm_id=123`
  );
});

check("campaign parameters with unsafe values are dropped", () => {
  for (const value of [
    "my loop: control", // spaces / punctuation
    "a@b.com", // email
    "07700900123", // phone-like digit run
    "x".repeat(65), // too long
    "", // empty
  ]) {
    assert.equal(
      sanitizePageLocation(`${O}/?utm_campaign=${encodeURIComponent(value)}`),
      `${O}/`,
      value
    );
  }
});

check("click IDs with unexpected characters are dropped", () => {
  assert.equal(sanitizePageLocation(`${O}/?gclid=${encodeURIComponent("a b")}`), `${O}/`);
  assert.equal(sanitizePageLocation(`${O}/?gclid=${encodeURIComponent("a@b.com")}`), `${O}/`);
});

check("repeated parameters keep only the first value", () => {
  assert.equal(
    sanitizePageLocation(`${O}/?utm_source=google&utm_source=other`),
    `${O}/?utm_source=google`
  );
});

check("query strings are dropped on private pages even if allowlisted", () => {
  assert.equal(sanitizePageLocation(`${O}/account?gclid=abc`), `${O}/account`);
});

check("private path classification", () => {
  for (const p of [
    "/account",
    "/account/",
    "/admin",
    "/auth/login",
    "/auth/confirm",
    "/report/abc",
    "/integration-home",
    "/integration/some-journey",
    "/monthly-review",
    "/progress-dashboard",
    "/trigger-history",
    "/triggered-intelligence",
  ]) {
    assert.equal(isPrivatePath(p), true, p);
  }
  for (const p of [
    "/",
    "/assessment",
    "/checkout",
    "/report",
    "/report-preview",
    "/integration",
    "/loops",
    "/triggered",
    "/accounting-is-not-a-page",
  ]) {
    assert.equal(isPrivatePath(p), false, p);
  }
});

check("generalisePath keeps only the first segment of private paths", () => {
  assert.equal(generalisePath("/auth/update-password"), "/auth");
  assert.equal(generalisePath("/progress-dashboard"), "/progress-dashboard");
});

check("external referrers are reduced to their origin", () => {
  assert.equal(
    sanitizeReferrer("https://checkout.stripe.com/c/pay/cs_live_a1B2c3D4e5F6#fidkdWxOYHwnPyd1", O),
    "https://checkout.stripe.com/"
  );
  assert.equal(
    sanitizeReferrer("https://www.google.com/search?q=shadow+loop+control", O),
    "https://www.google.com/"
  );
});

check("internal referrers are sanitised", () => {
  assert.equal(
    sanitizeReferrer(`${O}/report/6f1c2b9e?x=1`, O),
    `${O}/report/[id]`
  );
  assert.equal(
    sanitizeReferrer(`${O}/account?session_id=cs_test_abcdefghijk`, O),
    `${O}/account`
  );
  assert.equal(sanitizeReferrer("", O), "");
  assert.equal(sanitizeReferrer("android-app://com.google", O), "");
});

check("page titles are generic on private and generalised pages", () => {
  assert.equal(sanitizePageTitle("/report/abc", "Anything"), "ArcheLoop");
  assert.equal(sanitizePageTitle("/loops/control", "Control Loop | ArcheLoop"), "ArcheLoop");
  assert.equal(sanitizePageTitle("/loops", "The 12 Shadow Loops | ArcheLoop"), "The 12 Shadow Loops | ArcheLoop");
  assert.equal(sanitizePageTitle("/", ""), "ArcheLoop");
});

check("unknown events are blocked", () => {
  assert.equal(filterEventParams("report_opened", { value: "Control Loop" }), null);
  assert.equal(filterEventParams("user_engagement", {}), null);
});

check("funnel events carry no parameters beyond send_to", () => {
  assert.deepEqual(
    filterEventParams("assessment_complete", {
      send_to: "G-D3WC89FT4W",
      primaryLoop: "Control Loop",
      archetype: "Warrior",
      answers: [1, 2, 3],
    }),
    { send_to: "G-D3WC89FT4W" }
  );
  assert.deepEqual(filterEventParams("assessment_start", { score: 5 }), {});
});

check("begin_checkout items are reduced to known product IDs", () => {
  assert.deepEqual(
    filterEventParams("begin_checkout", {
      items: [{ item_id: "bundle", item_name: "Control Loop bundle" }, { item_id: "x" }],
      email: "a@b.com",
    }),
    { items: [{ item_id: "bundle" }] }
  );
});

check("conversion params are validated", () => {
  const cb = () => {};
  assert.deepEqual(
    filterEventParams("conversion", {
      send_to: "AW-18648675457/J1btCJakwtEdEIHpsLxF",
      value: 29,
      currency: "GBP",
      transaction_id: "cs_live_a1B2c3D4e5F6g7H8",
      event_callback: cb,
      email: "a@b.com",
      user_data: { email: "a@b.com" },
    }),
    {
      send_to: "AW-18648675457/J1btCJakwtEdEIHpsLxF",
      value: 29,
      currency: "GBP",
      transaction_id: "cs_live_a1B2c3D4e5F6g7H8",
      event_callback: cb,
    }
  );
  // zero value / bad currency / non-Stripe transaction IDs are dropped
  assert.deepEqual(
    filterEventParams("conversion", { value: 0, currency: "gbp", transaction_id: "123" }),
    {}
  );
});

check("isRawUrlSafe only accepts URLs identical to their sanitised form", () => {
  const L = "http://localhost:3000";
  for (const ok of [
    `${O}/`,
    `${O}/account`,
    `${O}/assessment`,
    `${O}/?gclid=Cj0KCQ_abc-123`,
    `${O}/?gclid=abc&utm_source=google&utm_medium=cpc`,
    `${L}/checkout`,
  ]) {
    assert.equal(isRawUrlSafe(ok), true, ok);
  }
  for (const bad of [
    `${O}/account?checkout=success`,
    `${O}/account?session_id=cs_test_abcdefghijk`,
    `${O}/report/6f1c2b9e`,
    `${O}/loops/control-loop`,
    `${O}/report-preview?loop=Control`,
    `${O}/auth/login?redirectTo=%2Freport%2Fabc`,
    `${O}/?gclid=abc&utm_term=anxiety`,
    `${O}/#access_token=x`,
    `${O}/account/`,
    "not a url",
  ]) {
    assert.equal(isRawUrlSafe(bad), false, bad);
  }
});

check("isReferrerRawSafe", () => {
  assert.equal(isReferrerRawSafe("", O), true);
  assert.equal(isReferrerRawSafe("https://www.google.com/", O), true);
  assert.equal(isReferrerRawSafe("https://checkout.stripe.com/", O), true);
  assert.equal(isReferrerRawSafe(`${O}/`, O), true);
  assert.equal(isReferrerRawSafe(`${O}/checkout`, O), true);
  assert.equal(isReferrerRawSafe(`${O}/report/6f1c2b9e`, O), false);
  assert.equal(isReferrerRawSafe(`${O}/report-preview?loop=Control`, O), false);
  assert.equal(isReferrerRawSafe("garbage", O), false);
});

check("only the production hosts may send live measurement", () => {
  assert.equal(isProductionHost("www.archeloop.com"), true);
  assert.equal(isProductionHost("archeloop.com"), true);
  assert.equal(isProductionHost("WWW.ARCHELOOP.COM"), true);
  for (const h of [
    "archeloop-3xcg1e2lr-abdulkadirkuscu-ctrls-projects.vercel.app",
    "archeloop.vercel.app",
    "localhost",
    "127.0.0.1",
    "www.archeloop.com.evil.example",
    "staging.archeloop.com",
    "",
  ]) {
    assert.equal(isProductionHost(h), false, h);
  }
});

check("hasAdClickId", () => {
  assert.equal(hasAdClickId("?gclid=Cj0KCQ_abc-123"), true);
  assert.equal(hasAdClickId("?gbraid=0AAAA&utm_source=google"), true);
  assert.equal(hasAdClickId("?wbraid=Cl0KCQ"), true);
  assert.equal(hasAdClickId("?utm_source=google"), false);
  assert.equal(hasAdClickId("?gclid="), false);
  assert.equal(hasAdClickId("?gclid=a%20b"), false);
});

check("checkout session ID validation", () => {
  assert.equal(isCheckoutSessionId("cs_live_a1B2c3D4e5F6g7H8"), true);
  assert.equal(isCheckoutSessionId("cs_test_a1B2c3D4e5F6g7H8"), true);
  assert.equal(isCheckoutSessionId("{CHECKOUT_SESSION_ID}"), false);
  assert.equal(isCheckoutSessionId("cs_live_<script>"), false);
  assert.equal(isCheckoutSessionId(123), false);
});

console.log(`\n${passed} checks passed`);

// Route-level regression test: promotional / private access codes are retired
// at /api/checkout (FOUNDING50 hotfix).
//
// Sends requests to the real, built checkout route. Supabase is a local mock
// (records every database write); every server request to *.stripe.com is
// redirected to a local Stripe mock by scripts/stripe-redirect-preload.mjs,
// so nothing can reach the real Stripe API. No secrets are used.
//
// Usage, from the project root:
//   1. Build with the loopback mock as the database:
//        NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54399 \
//        NEXT_PUBLIC_SUPABASE_ANON_KEY=placeholder \
//        SUPABASE_SERVICE_ROLE_KEY=placeholder \
//        STRIPE_SECRET_KEY=sk_test_placeholder \
//        STRIPE_WEBHOOK_SECRET=whsec_placeholder \
//        NEXT_PUBLIC_SITE_URL=http://localhost:3125 npm run build
//   2. node scripts/checkout-promo-e2e.mjs
//
// `node scripts/checkout-promo-e2e.mjs original` instead prints what the
// pre-hotfix route does with FOUNDING50 (control run on an old build).
//
// Uses ports 3125 (app), 54397 (Stripe mock) and 54399 (Supabase mock),
// loopback only.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODE = process.argv[2] || "hotfix";
const SUPABASE_PORT = 54399;
const STRIPE_PORT = 54397;
const APP_PORT = 3125;
const APP = `http://127.0.0.1:${APP_PORT}`;
const USER = {
  id: "00000000-0000-4000-8000-0000000000aa",
  email: "probe.person@example.com",
  aud: "authenticated",
  role: "authenticated",
};
const MESSAGE =
  "This promotional code is no longer available. Please clear the promo code field to continue at the standard price.";
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test_mock123";

const dbWrites = [];
const stripeCalls = [];

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

const supabaseMock = createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url.startsWith("/auth/v1/user")) {
    const ok = req.headers.authorization === "Bearer good-token";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    return res.end(JSON.stringify(ok ? USER : { message: "invalid" }));
  }
  if (req.method !== "GET") dbWrites.push({ path: req.url.split("?")[0], body });
  res.writeHead(201, { "content-type": "application/json" });
  res.end("[]");
});

const stripeMock = createServer(async (req, res) => {
  const body = await readBody(req);
  stripeCalls.push({ method: req.method, path: req.url, body: new URLSearchParams(body) });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "cs_test_mock123", object: "checkout.session", url: CHECKOUT_URL }));
});

let server;
async function startApp() {
  const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  const preload = pathToFileURL(path.join(HERE, "stripe-redirect-preload.mjs")).href;
  server = spawn(
    process.execPath,
    ["--import", preload, nextBin, "start", "-p", String(APP_PORT), "-H", "127.0.0.1"],
    {
      env: {
        ...process.env,
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "sk_test_placeholder",
        SUPABASE_SERVICE_ROLE_KEY: "placeholder",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  server.logs = "";
  server.stdout.on("data", (d) => (server.logs += d));
  server.stderr.on("data", (d) => (server.logs += d));
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${APP}/api/checkout`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5000) });
      if (r.status) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Next server did not start:\n${server.logs}`);
}

async function post(payload) {
  const db0 = dbWrites.length;
  const stripe0 = stripeCalls.length;
  const r = await fetch(`${APP}/api/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const json = await r.json().catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { status: r.status, json, db: dbWrites.slice(db0), stripe: stripeCalls.slice(stripe0) };
}

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name}\n     ${detail}`);
  }
}

function expectRefused(name, r) {
  check(
    `${name}: HTTP 400 with the unavailable message`,
    r.status === 400 && r.json?.error === MESSAGE && r.json?.code === "promo_code_unavailable",
    JSON.stringify({ status: r.status, json: r.json })
  );
  check(`${name}: no Stripe session created`, r.stripe.length === 0, JSON.stringify(r.stripe.map((c) => c.path)));
  check(`${name}: no database write`, r.db.length === 0, JSON.stringify(r.db));
  check(`${name}: no checkout URL returned`, !r.json?.url, JSON.stringify(r.json));
}

async function main() {
  await new Promise((resolve) => supabaseMock.listen(SUPABASE_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => stripeMock.listen(STRIPE_PORT, "127.0.0.1", resolve));
  await startApp();

  if (MODE === "original") {
    const r = await post({ product: "integration", accessCode: "FOUNDING50", accessToken: "good-token" });
    console.log(
      `ORIGINAL ROUTE: FOUNDING50 -> HTTP ${r.status} ${JSON.stringify(r.json)}; ` +
        `db writes ${JSON.stringify(r.db.map((w) => [w.path, w.body]))}; stripe calls ${r.stripe.length}`
    );
    return;
  }

  for (const product of ["report", "integration", "bundle"]) {
    expectRefused(`FOUNDING50 for ${product}`, await post({ product, accessCode: "FOUNDING50", accessToken: "good-token" }));
  }
  expectRefused("lower-case / padded ' founding50 '", await post({ product: "bundle", accessCode: " founding50 ", accessToken: "good-token" }));
  expectRefused("FOUNDINGFREE", await post({ product: "bundle", accessCode: "FOUNDINGFREE", accessToken: "good-token" }));
  expectRefused("any other code (SAVE10)", await post({ product: "report", accessCode: "SAVE10", accessToken: "good-token" }));
  expectRefused("non-string code (number)", await post({ product: "report", accessCode: 50, accessToken: "good-token" }));
  expectRefused("non-string code (array)", await post({ product: "report", accessCode: ["FOUNDING50"], accessToken: "good-token" }));
  expectRefused("code while logged out", await post({ product: "report", accessCode: "FOUNDING50" }));

  for (const [label, extra] of [
    ["empty code", { accessCode: "" }],
    ["whitespace-only code", { accessCode: "   " }],
    ["no code field", {}],
    ["null code", { accessCode: null }],
  ]) {
    const r = await post({ product: "bundle", accessToken: "good-token", ...extra });
    const call = r.stripe[0];
    check(
      `${label}: normal checkout still works (HTTP 200 + Stripe URL)`,
      r.status === 200 && r.json?.url === CHECKOUT_URL,
      JSON.stringify({ status: r.status, json: r.json })
    );
    check(
      `${label}: exactly one Stripe session at the unchanged price`,
      r.stripe.length === 1 &&
        call.path.startsWith("/v1/checkout/sessions") &&
        call.body.get("line_items[0][price_data][unit_amount]") === "2900" &&
        call.body.get("metadata[product]") === "bundle" &&
        call.body.get("metadata[user_id]") === USER.id,
      JSON.stringify(r.stripe.map((c) => [c.path, Object.fromEntries(c.body)]))
    );
    check(`${label}: no database write`, r.db.length === 0, JSON.stringify(r.db));
  }

  const loggedOut = await post({ product: "report" });
  check(
    "logged out without a code: unchanged 401",
    loggedOut.status === 401 && loggedOut.stripe.length === 0 && loggedOut.db.length === 0,
    JSON.stringify(loggedOut)
  );
  const badProduct = await post({ product: "nope", accessCode: "FOUNDING50", accessToken: "good-token" });
  check(
    "invalid product: unchanged 400",
    badProduct.status === 400 &&
      badProduct.json?.error === "Valid product is required." &&
      badProduct.stripe.length === 0 &&
      badProduct.db.length === 0,
    JSON.stringify(badProduct)
  );
  const subscription = await post({ product: "integration", accessToken: "good-token" });
  const sub = subscription.stripe[0];
  check(
    "integration subscription unchanged (mode, £15 monthly)",
    subscription.status === 200 &&
      sub?.body.get("mode") === "subscription" &&
      sub?.body.get("line_items[0][price_data][unit_amount]") === "1500" &&
      sub?.body.get("line_items[0][price_data][recurring][interval]") === "month",
    JSON.stringify(sub && Object.fromEntries(sub.body))
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

main()
  .catch((err) => {
    console.error(`CHECKOUT E2E ERROR: ${err.message}`);
    process.exitCode = 2;
  })
  .finally(() => {
    server?.kill();
    supabaseMock.close();
    stripeMock.close();
  });

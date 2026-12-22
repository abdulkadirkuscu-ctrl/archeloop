#!/usr/bin/env node
// ArcheLoop Google tracking end-to-end harness.
//
// Drives a real (headless) Chrome over the DevTools protocol against a
// local production build or a protected Vercel preview, and checks consent,
// privacy and purchase behaviour. Every Google collection request is
// intercepted, recorded and BLOCKED - nothing reaches live GA4 or Google
// Ads. gtag.js itself is allowed to download so the real library runs.
// The purchase verification endpoint is mocked; no Stripe call is made.
// On a non-local target every other /api/* call is mocked and Supabase
// requests are blocked, so no live database rows are written.
//
// See docs/GOOGLE_TRACKING.md ("Automated tracking harness") for usage.
//
// Environment (all optional except as noted):
//   TRACKING_E2E_BASE   target origin (default http://localhost:3123)
//   TRACKING_E2E_CDP    Chrome DevTools endpoint (default http://127.0.0.1:9333)
//   TRACKING_E2E_SUITE  "main"       (default) full consent / privacy / purchase suite;
//                                    local build with NEXT_PUBLIC_GOOGLE_TRACKING=on
//                       "stress"     sensitive navigation under slow network, rapid
//                                    navigation, back/forward, delayed gtag.js,
//                                    withdrawal and page exit; local, tracking on
//                       "preview"    blocked-host behaviour + regression smoke test;
//                                    a Vercel preview (or local without opt-in)
//                       "killswitch" local build WITHOUT NEXT_PUBLIC_GOOGLE_TRACKING
//   TRACKING_E2E_LOG    optional file path: every intercepted Google request
//                       (url, body, headers, page URL, time) is appended as
//                       JSON lines for later analysis. Test data only.
//   VERCEL_AUTOMATION_BYPASS_SECRET
//                       required for a protected Vercel preview. Read from
//                       the environment only; never printed, logged or
//                       written anywhere, and sent only to the target origin.

const BASE = (process.env.TRACKING_E2E_BASE || "http://localhost:3123").replace(/\/+$/, "");
const CDP_HTTP = process.env.TRACKING_E2E_CDP || "http://127.0.0.1:9333";
const SUITE = process.env.TRACKING_E2E_SUITE || "main";
const ORIGIN = new URL(BASE).origin;
const HOST = new URL(BASE).hostname;
const IS_LOCAL = HOST === "localhost" || HOST === "127.0.0.1";
const BYPASS = process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "";
const SESSION = "cs_test_a1B2c3D4e5F6g7H8i9J0kL";

const sanitizerModule = await import(new URL("../lib/analyticsPrivacy.ts", import.meta.url).href);

if (sanitizerModule.isProductionHost(HOST)) {
  console.error("Refusing to run against a production host (" + HOST + "). Use a local build or a preview.");
  process.exit(2);
}
if (!IS_LOCAL && !BYPASS) {
  console.error("Target is not local: set VERCEL_AUTOMATION_BYPASS_SECRET in your environment (see docs). Not printing anything else.");
  process.exit(2);
}

import { appendFileSync } from "node:fs";
const LOG_FILE = process.env.TRACKING_E2E_LOG || "";

// Decode repeatedly (max 4 levels) so double-encoded values are inspected too.
function fullyDecode(value) {
  let out = String(value ?? "");
  for (let i = 0; i < 4; i++) {
    let next;
    try { next = decodeURIComponent(out.replace(/\+/g, "%20")); } catch { break; }
    if (next === out) break;
    out = next;
  }
  return out;
}

const sentIds = (st, d) => ((st && st.sent && st.sent[d]) || []).map((e) => e.id);
const pendIds = (st) => ((st && st.pending) || []).map((e) => e.id);
const readStore = async () => JSON.parse((await evaluate(`localStorage.getItem('archeloop-pending-conversions')`)) || "null");
process.on("exit", (code) => { if (code === 13) console.log("\nHARNESS STALLED (unsettled await) - treat as failure"); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Refuse to run if another tab on the target site is open in this browser:
// concurrent runs share storage and invalidate each other's results, and an
// orphaned tab is no longer intercepted.
{
  const open = (await (await fetch(`${CDP_HTTP}/json/list`)).json()).filter((t) => t.type === "page" && String(t.url).startsWith(ORIGIN));
  if (open.length) {
    console.log(`Another tab on ${ORIGIN} is open in the test browser (${open.length}). Close it / stop the other run first.`);
    process.exit(4);
  }
}
const target = await (await fetch(`${CDP_HTTP}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
// Close this run's tab however the run ends, so tabs never accumulate.
let tabClosed = false;
async function closeTab() {
  if (tabClosed) return;
  tabClosed = true;
  try { await fetch(`${CDP_HTTP}/json/close/${target.id}`); } catch { /* browser gone */ }
}
const realExit = process.exit.bind(process);
process.exit = (code) => { closeTab().finally(() => realExit(code)); };
process.on("uncaughtException", (e) => { console.log("HARNESS ERROR: " + e.message); closeTab().finally(() => realExit(1)); });
process.on("unhandledRejection", (e) => { console.log("HARNESS ERROR: " + (e && e.message)); closeTab().finally(() => realExit(1)); });
await new Promise((r) => ws.addEventListener("open", r));

let nextId = 1;
const pending = new Map();
const listeners = new Map();
ws.addEventListener("message", (msg) => {
  const data = JSON.parse(msg.data);
  if (data.id && pending.has(data.id)) {
    const { resolve, reject } = pending.get(data.id);
    pending.delete(data.id);
    // Never surface request details in errors (they could carry the bypass header).
    if (data.error) reject(new Error("CDP error " + (data.error.code || "")));
    else resolve(data.result);
  } else if (data.method) {
    (listeners.get(data.method) || []).forEach((cb) => cb(data.params));
  }
});
// Every CDP command times out, so a lost response (e.g. an evaluation racing
// a full page reload) shows up as a failure instead of stalling the run.
const send = (method, params = {}, timeoutMs = 20000) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
const on = (method, cb) => listeners.set(method, [...(listeners.get(method) || []), cb]);

// ---- request capture --------------------------------------------------------
let captured = [];      // google requests
const everything = [];  // every google request across the whole run (never reset)
let apiCalls = [];      // conversion API calls
let apiMock = [];       // queue of {status, body}; empty => 503
let siteApiMocked = 0;  // other /api/* calls mocked on a non-local target
let supabaseBlocked = 0;

const json = (requestId, status, obj) =>
  send("Fetch.fulfillRequest", {
    requestId,
    responseCode: status,
    responseHeaders: [{ name: "Content-Type", value: "application/json" }],
    body: Buffer.from(JSON.stringify(obj)).toString("base64"),
  });

const isGoogleHost = (h) =>
  /(^|\.)(google\.[a-z.]+|googleadservices\.com|googletagmanager\.com|google-analytics\.com|doubleclick\.net|googlesyndication\.com)$/.test(h);

// Where does a string occur? host, destination, event and field - for failure reports.
function locate(secret, list = captured) {
  const out = [];
  for (const c of list) {
    const u = new URL(c.url);
    const fields = [];
    for (const [k, v] of u.searchParams) if (fullyDecode(v).includes(secret)) fields.push("url:" + k);
    for (const line of String(c.body || "").split("\n"))
      for (const [k, v] of new URLSearchParams(line)) if (fullyDecode(v).includes(secret)) fields.push("body:" + k);
    if (fullyDecode(typeof c.headers === "string" ? c.headers : JSON.stringify(c.headers)).includes(secret)) fields.push("headers");
    if (!fields.length && fullyDecode(c.url + c.body).includes(secret)) fields.push("raw");
    if (fields.length) out.push(u.host + u.pathname + " tid=" + (u.searchParams.get("tid") || "-") + " en=" + (u.searchParams.get("en") || "-") + " [" + fields.join(",") + "]");
  }
  return [...new Set(out)].slice(0, 5).join(" | ");
}

let currentPageUrl = "";
let gtagDelayMs = 0;
on("Page.frameNavigated", (e) => { if (!e.frame.parentId) currentPageUrl = e.frame.url; });
on("Page.navigatedWithinDocument", (e) => { currentPageUrl = e.url; });

let answerProbe = true; // set false to simulate a tab nobody is intercepting
on("Fetch.requestPaused", (p) => handlePaused(p).catch(() => { /* request cancelled by navigation */ }));
async function handlePaused(p) {
  const url = p.request.url;
  const body = p.request.postData || "";

  if (url.startsWith("https://archeloop-harness.invalid/")) {
    if (answerProbe) {
      await send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/plain" }, { name: "Access-Control-Allow-Origin", value: "*" }],
        body: Buffer.from("intercepted").toString("base64"),
      });
    } else {
      await send("Fetch.failRequest", { requestId: p.requestId, errorReason: "NameNotResolved" });
    }
    return;
  }

  if (url.startsWith(ORIGIN + "/")) {
    const path = new URL(url).pathname;
    if (path === "/api/checkout/conversion") {
      apiCalls.push(body);
      const mock = apiMock.length ? apiMock.shift() : { status: 503, body: { error: "temporarily_unavailable" } };
      await json(p.requestId, mock.status, mock.body);
      return;
    }
    if (!IS_LOCAL && path.startsWith("/api/")) {
      siteApiMocked++;
      await json(p.requestId, 200, path === "/api/checkout/access"
        ? { hasReportAccess: false, hasIntegrationAccess: false }
        : { success: true });
      return;
    }
    if (BYPASS) {
      // Only page documents are intercepted here. The header plus
      // x-vercel-set-bypass-cookie makes Vercel set its bypass cookie, which
      // covers the page's other assets; the secret itself is only ever sent
      // to the target origin.
      const headers = Object.entries(p.request.headers || {}).map(([name, value]) => ({ name, value }));
      headers.push({ name: "x-vercel-protection-bypass", value: BYPASS });
      headers.push({ name: "x-vercel-set-bypass-cookie", value: "true" });
      await send("Fetch.continueRequest", { requestId: p.requestId, headers });
    } else {
      await send("Fetch.continueRequest", { requestId: p.requestId });
    }
    return;
  }

  if (/\.supabase\.co\//.test(url)) {
    supabaseBlocked++;
    await send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
    return;
  }

  if (!isGoogleHost(new URL(url).hostname)) {
    // matched a broad pattern but is not a Google host: let it through untouched
    await send("Fetch.continueRequest", { requestId: p.requestId });
    return;
  }

  captured.push({ url, body, headers: JSON.stringify(p.request.headers || {}) });
  everything.push({ url, body, headers: p.request.headers || {} });
  if (LOG_FILE) {
    try {
      appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), page: currentPageUrl, url, body, headers: p.request.headers || {} }) + "\n");
    } catch { /* logging is best effort */ }
  }
  if (url.startsWith("https://www.googletagmanager.com/gtag/js")) {
    if (gtagDelayMs) await sleep(gtagDelayMs); // stress suite: simulate slow gtag.js
    await send("Fetch.continueRequest", { requestId: p.requestId });
  } else {
    await send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
  }
}

await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
await send("Fetch.enable", {
  patterns: [
    { urlPattern: "https://archeloop-harness.invalid/*" },
    { urlPattern: "*google*" },
    { urlPattern: "*doubleclick*" },
    // Keep interception of the site itself minimal (every paused request
    // costs a round trip): locally only the verification endpoint; remotely
    // also page documents (bypass header) and /api/* (mocked).
    { urlPattern: ORIGIN + "/api/checkout/conversion*" },
    ...(IS_LOCAL
      ? []
      : [
          { urlPattern: "*.supabase.co/*" },
          { urlPattern: ORIGIN + "/*", resourceType: "Document" },
          { urlPattern: ORIGIN + "/api/*" },
        ]),
  ],
});

// Returns undefined (and logs a note) if the page navigated away or the
// evaluation timed out; the calling check then fails visibly.
async function evaluate(expression) {
  let r;
  try {
    r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, 15000);
  } catch (e) {
    console.log("       NOTE evaluate interrupted (" + e.message + ")");
    return undefined;
  }
  if (r.exceptionDetails) {
    console.log("       NOTE evaluate threw: " + String(r.exceptionDetails.exception?.description || "").split("\n")[0].slice(0, 120));
    return undefined;
  }
  return r.result.value;
}

// Resolves on the next load event, or after 15 s so a missed event can never
// stall the run silently.
function waitForLoad(timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    on("Page.loadEventFired", finish);
    setTimeout(finish, timeoutMs);
  });
}

async function goto(path, wait = 3500) {
  const loaded = waitForLoad();
  await send("Page.navigate", { url: BASE + path });
  await loaded;
  await sleep(wait);
}

async function reset() {
  await send("Page.navigate", { url: "about:blank" });
  await sleep(300);
  await send("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "all" });
  await send("Network.clearBrowserCookies");
  captured = [];
  apiCalls = [];
  apiMock = [];
}

const click = (text) =>
  evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}); if(!b) return false; b.click(); return true; })()`);

const cookieNames = async () =>
  (await send("Network.getCookies", { urls: [BASE] })).cookies.map((c) => c.name);

const collectHits = () => captured.filter((c) => !c.url.startsWith("https://www.googletagmanager.com/gtag/js"));
const scripts = () => captured.filter((c) => c.url.startsWith("https://www.googletagmanager.com/gtag/js"));
const gaHits = () => collectHits().filter((c) => /google-analytics\.com\/g\/collect|analytics\.google\.com/.test(c.url));
const adsHits = () => collectHits().filter((c) => /googleadservices|pagead|doubleclick|google\.com\/ccm|\/rmkt\//.test(c.url) && !/tid=G-/.test(c.url));
const gaSignalsHits = () => collectHits().filter((c) => /stats\.g\.doubleclick\.net/.test(c.url) && /tid=G-/.test(c.url));
const allText = (list = captured) =>
  list
    .map((c) => fullyDecode(c.url) + " " + fullyDecode(c.body) + " " + fullyDecode(typeof c.headers === "string" ? c.headers : JSON.stringify(c.headers)))
    .join("\n");

// GA4 batches events in the body (one per line) - expand to event names.
function gaEvents() {
  const evs = [];
  for (const h of gaHits()) {
    const base = new URL(h.url).searchParams;
    const lines = h.body ? h.body.split("\n").filter(Boolean) : [""];
    for (const line of lines) {
      const p = new URLSearchParams(base);
      new URLSearchParams(line).forEach((v, k) => p.set(k, v));
      evs.push(Object.fromEntries(p));
    }
  }
  return evs;
}

let failures = 0;
function expect(cond, label, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"} - ${label}${!cond && detail ? `\n       ${detail}` : ""}`);
  if (!cond) failures++;
}

console.log(`target: ${ORIGIN} (${IS_LOCAL ? "local" : "remote, bypass token from environment"}), suite: ${SUITE}\n`);

// Sanity check: the build under test must be intact (every first-party
// script loads). A broken build would otherwise make privacy checks pass
// vacuously.
{
  const failedOwn = [];
  const onResp = (e) => { if (e.response.url.startsWith(ORIGIN + "/_next/") && e.response.status >= 400) failedOwn.push(e.response.status + " " + e.response.url.replace(ORIGIN, "")); };
  on("Network.responseReceived", onResp);
  await send("Page.navigate", { url: "about:blank" });
  await send("Storage.clearDataForOrigin", { origin: ORIGIN, storageTypes: "all" });
  await goto("/", 4000);
  const hydrated = await evaluate(`[...document.querySelectorAll('footer a, footer button')].length > 0 && typeof window.next === "object"`);
  if (failedOwn.length || !hydrated) {
    console.log("SANITY FAILED: build under test is incomplete (" + (failedOwn.join(", ") || "page did not hydrate") + "). Rebuild and retry.");
    process.exit(3);
  }
  console.log("sanity: build intact, page hydrated\n");
}

const HARNESS_FLAG_SCRIPT = "try{localStorage.setItem('archeloop-measurement-harness','intercepted')}catch(e){}";

if (SUITE === "killswitch") {
  // ---- Build WITHOUT NEXT_PUBLIC_GOOGLE_TRACKING=on -------------------------
  await send("Page.addScriptToEvaluateOnNewDocument", { source: HARNESS_FLAG_SCRIPT });
  await reset();
  for (const name of ["_ga", "_ga_D3WC89FT4W", "_gcl_au", "_gcl_aw"]) {
    await send("Network.setCookie", { name, value: "leftover", domain: HOST, path: "/" });
  }
  await goto("/");
  await evaluate(`localStorage.setItem("archeloop-consent-v2", JSON.stringify({analytics:true,ads:true}))`);
  await goto("/?gclid=KillSwitchTest", 4000);
  await goto("/?checkout=success&session_id=cs_test_killSwitchabcdefgh", 4000);
  expect(!(await evaluate(`!!document.querySelector('[aria-labelledby="cookie-consent-title"]')`)), "kill switch: no cookie banner");
  expect(!(await evaluate(`[...document.querySelectorAll("footer button")].some(b=>b.textContent.trim()==="Cookie Settings")`)), "kill switch: no footer Cookie Settings link");
  expect(captured.length === 0, "kill switch: no Google requests at all (stored Accept all + gclid + purchase return)", JSON.stringify(captured.map((c) => c.url.slice(0, 80))));
  expect(apiCalls.length === 0, "kill switch: no purchase verification calls");
  const names = await cookieNames();
  expect(!names.some((n) => /^_g(a|cl)/.test(n)), "kill switch: leftover Google cookies removed", names.join(","));
} else if (SUITE === "preview") {
// ---- Preview / blocked-host suite (no harness opt-in) ----------------------
// On a deployed non-production host (or local without the opt-in) Google
// measurement must be blocked while the consent UI keeps working.
const googleBefore = everything.length;
const bannerSel = `[aria-labelledby="cookie-consent-title"]`;
const consentNow = () => evaluate(`localStorage.getItem("archeloop-consent-v2")`);

await reset();
await goto("/", 4000);
expect(await evaluate(`!!document.querySelector('${bannerSel}')`), "preview: cookie banner shown on first visit");
expect(
  (await evaluate(`[...document.querySelectorAll('${bannerSel} button')].map(b=>b.textContent.trim()+'|'+b.className).join(',')`)) ===
    "Reject all|al-button-secondary,Cookie settings|al-button-secondary,Accept all|al-button-secondary",
  "preview: Reject all / Cookie settings / Accept all equally styled"
);

// Independent choices via the settings panel
await click("Cookie settings"); await sleep(300);
expect(await evaluate(`!!document.getElementById('consent-analytics') && !!document.getElementById('consent-ads')`), "preview: separate analytics / advertising toggles");
await evaluate(`document.getElementById('consent-analytics').click()`);
await click("Save choices"); await sleep(800);
expect((await consentNow()) === JSON.stringify({ analytics: true, ads: false }), "preview: analytics-only choice stored", String(await consentNow()));
expect(!(await evaluate(`!!document.querySelector('${bannerSel}')`)), "preview: banner closes after saving");

// Footer link reopens with current state; switch to advertising only
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`); await sleep(300);
expect(await evaluate(`document.getElementById('consent-analytics').checked && !document.getElementById('consent-ads').checked`), "preview: footer Cookie Settings shows current choices");
// Withdrawing analytics (granted before) must reload the page
let reloaded = waitForLoad(8000);
await evaluate(`document.getElementById('consent-analytics').click(); document.getElementById('consent-ads').click()`);
await evaluate(`window.__beforeWithdraw = 1`);
await click("Save choices");
await reloaded; await sleep(2500);
expect((await evaluate(`window.__beforeWithdraw === 1`)) === false, "preview: withdrawing a purpose reloads the page");
expect((await consentNow()) === JSON.stringify({ analytics: false, ads: true }), "preview: advertising-only choice stored", String(await consentNow()));

// Reject all from settings, then Accept all
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`); await sleep(300);
reloaded = waitForLoad(8000);
await click("Reject all"); await reloaded; await sleep(2000);
expect((await consentNow()) === JSON.stringify({ analytics: false, ads: false }), "preview: Reject all stored");
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`); await sleep(300);
await click("Accept all"); await sleep(1500);
expect((await consentNow()) === JSON.stringify({ analytics: true, ads: true }), "preview: Accept all stored");

// Normal client-side navigation (no navigation pin on a blocked host)
await goto("/", 4000);
await evaluate(`window.__softNavMarker = 1`);
const navPath = [];
for (const selector of ['footer a[href="/loops"]', 'footer a[href="/integration"]', 'footer a[href="/loops"]']) {
  const clicked = await evaluate(`(() => { const a=document.querySelector(${JSON.stringify(selector)}); if (!a) return null; a.click(); return a.getAttribute('href'); })()`);
  await sleep(3000);
  navPath.push(clicked + "->" + (await evaluate("location.pathname")));
}
expect(navPath.every((x) => !x.startsWith("null")) && (await evaluate(`location.pathname`)) === "/loops" && (await evaluate(`window.__softNavMarker === 1`)), "preview: real Next.js <Link>s navigate client-side (no full reloads)", navPath.join(" | "));

// Regression smoke: assessment progresses
await goto("/assessment", 4000);
const q1 = await evaluate(`(document.body.innerText.match(/question (\\d+) of (\\d+)/i) || [])[0] || ""`);
await evaluate(`(() => { const b=document.querySelector('button.rounded-2xl.border.px-5'); if (b) b.click(); })()`);
await sleep(800);
const q2 = await evaluate(`(document.body.innerText.match(/question (\\d+) of (\\d+)/i) || [])[0] || ""`);
expect(/^question 1 of \d+$/i.test(q1) && /^question 2 of \d+$/i.test(q2), "preview: assessment advances after an answer", `${q1} -> ${q2}`);

// Regression smoke: checkout page renders its products
await goto("/checkout", 4000);
expect((await evaluate(`[...document.querySelectorAll('button')].filter(b=>/Select This Option|Selected/.test(b.textContent)).length`)) === 3, "preview: checkout renders 3 products");

// Checkout return URL on a blocked host: nothing verified, stored or sent
await goto("/account?checkout=success&session_id=cs_test_previewReturnabcdef", 4000);
expect(apiCalls.length === 0, "preview: no purchase verification on a blocked host");
expect((await evaluate(`localStorage.getItem('archeloop-pending-conversions')`)) === null, "preview: no purchase record stored on a blocked host");
expect((await evaluate(`document.readyState`)) === "complete", "preview: /account return page loads");

// Regression smoke: private report requires login; login page renders
await goto("/report/11111111-2222-3333-4444-555555555555", 4000);
const reportUrl = await evaluate(`location.pathname + location.search`);
expect(/^\/auth\/login\?redirectTo=%2Freport%2F11111111-2222-3333-4444-555555555555/.test(String(reportUrl)), "preview: logged-out report access redirects to login", String(reportUrl));
expect(await evaluate(`!!document.querySelector('input[type=email]')`), "preview: login form renders");

// Nothing at all went to Google during this suite
const googleDuring = everything.slice(googleBefore);
expect(googleDuring.length === 0, "preview: zero requests to Google hosts (incl. gtag.js) across banner, consent, navigation, checkout return and auth", googleDuring.map((r) => new URL(r.url).host).slice(0, 5).join(","));
const cookies = await cookieNames();
expect(!cookies.some((n) => /^_g(a|cl|ac)/.test(n)), "preview: no Google cookies", cookies.join(","));
if (!IS_LOCAL) console.log(`       INFO site /api calls mocked: ${siteApiMocked}, Supabase requests blocked: ${supabaseBlocked}`);

} else if (SUITE === "stress") {
// ---- Stress suite: sensitive navigation under adverse conditions -----------
if (!IS_LOCAL) {
  console.log("The stress suite needs a local build (measurement is blocked on deployed hosts).");
  process.exit(2);
}
await send("Page.addScriptToEvaluateOnNewDocument", { source: HARNESS_FLAG_SCRIPT });

const SENSITIVE = ["control-loop", "Control Loop", "loop=", "STRESS_", "redirectTo"];
const linkTo = (href) =>
  evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:${JSON.stringify(href)}}); document.body.appendChild(a); a.click(); return true; })()`);
const setSlow = (on) =>
  send("Network.emulateNetworkConditions", on
    ? { offline: false, latency: 800, downloadThroughput: 40 * 1024, uploadThroughput: 20 * 1024 }
    : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

function rawUrlLeaks(list) {
  const leaks = [];
  const esc = ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const r of list) {
    if (r.url.startsWith("https://www.googletagmanager.com/gtag/js")) continue;
    const text = fullyDecode(r.url) + " " + fullyDecode(r.body);
    for (const m of text.matchAll(new RegExp(esc + '([^\\s&"]*)', "g"))) {
      const raw = text.slice(m.index).split(/&(?=[a-z_]+=)|\s|"/)[0].replace(ORIGIN, "");
      const clean = sanitizerModule.sanitizePageLocation("https://www.archeloop.com" + raw).replace("https://www.archeloop.com", "");
      if (clean !== raw && clean + "/" !== raw && raw !== "/" + clean) leaks.push(new URL(r.url).host + new URL(r.url).pathname + " raw=" + raw.slice(0, 80));
    }
    const ref = r.headers.Referer || r.headers.referer;
    if (ref && ref !== ORIGIN + "/") leaks.push("Referer: " + ref);
  }
  return [...new Set(leaks)];
}

const CONDITIONS = [
  { name: "normal", slow: false, gtagDelay: 0 },
  { name: "slow network", slow: true, gtagDelay: 0 },
  { name: "delayed gtag.js (4s)", slow: false, gtagDelay: 4000 },
  { name: "slow network + delayed gtag.js", slow: true, gtagDelay: 4000 },
];

let ci = 0;
for (const cond of CONDITIONS) {
  ci++;
  const start = everything.length;
  gtagDelayMs = cond.gtagDelay;

  // 1. Ad landing (Ads configured + pinned), then rapid chained navigation
  await reset();
  await setSlow(cond.slow);
  await goto(`/?gclid=Stress_${ci}_L`, cond.slow ? 8000 : 4000);
  await click("Accept all"); await sleep(cond.slow ? 4000 : 2000);
  await evaluate(`document.querySelector('footer a[href="/integration"]').click()`); await sleep(150);
  await linkTo("/loops/control-loop"); await sleep(150);
  await evaluate(`history.pushState({}, '', '/report-preview?loop=Control%20Loop&m=STRESS_${ci}_A')`); await sleep(150);
  await linkTo(`/auth/login?redirectTo=%2Freport%2FSTRESS_${ci}_B`);
  await sleep(cond.slow ? 12000 : 6000);

  // 2. Rapid back / forward
  await evaluate("history.back()"); await sleep(150);
  await evaluate("history.back()"); await sleep(150);
  await evaluate("history.forward()");
  await sleep(cond.slow ? 12000 : 6000);

  // 3. Withdraw advertising while navigating away
  await reset();
  await goto(`/?gclid=Stress_${ci}_W`, cond.slow ? 8000 : 4000);
  await click("Accept all"); await sleep(cond.slow ? 4000 : 2000);
  await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`); await sleep(200);
  await evaluate(`document.getElementById('consent-ads').click()`);
  await linkTo(`/report-preview?loop=Control%20Loop&m=STRESS_${ci}_W`);
  await click("Save choices");
  await sleep(cond.slow ? 12000 : 6000);

  // 4. Page exit during a pending navigation
  await reset();
  await goto(`/?gclid=Stress_${ci}_X`, cond.slow ? 8000 : 4000);
  await click("Accept all"); await sleep(1000);
  await evaluate(`document.querySelector('footer a[href="/integration"]').click()`);
  await linkTo(`/report-preview?loop=Control%20Loop&m=STRESS_${ci}_X`);
  await send("Page.navigate", { url: "about:blank" });
  await sleep(4000);

  // 5. Post-purchase /account (Ads configured for the conversion), then
  //    navigation into a private report and back
  await reset();
  await goto("/", cond.slow ? 8000 : 4000);
  await click("Accept all"); await sleep(1500);
  const sid = `cs_test_stress${ci}abcdefghijklmn`;
  apiMock = [{ status: 200, body: { transactionId: sid, value: 29, currency: "GBP", product: "bundle" } }];
  await goto(`/account?checkout=success&session_id=${sid}`, cond.slow ? 12000 : 7000);
  const convSent = adsHits().some((c) => fullyDecode(c.url).includes(sid));
  await linkTo(`/report/STRESS_${ci}_P-1111-2222`); await sleep(150);
  await evaluate("history.back()");
  await sleep(cond.slow ? 10000 : 5000);
  await send("Page.navigate", { url: "about:blank" }); await sleep(2500);

  await setSlow(false);
  gtagDelayMs = 0;

  const list = everything.slice(start);
  const adsSeen = list.some((r) => /googleadservices|google\.com\/(ccm|pagead)/.test(r.url) && !/tid=G-/.test(r.url));
  const gaSeen = list.some((r) => /analytics\.google\.com\/g\/collect|google-analytics\.com\/g\/collect/.test(r.url));
  // With gtag.js delayed on purpose the Ads destination may not get going within the wait; GA4 traffic must still exist.
  expect(gaSeen && (cond.gtagDelay > 0 || adsSeen), `stress [${cond.name}]: scenario actually exercised Google tags (non-vacuous)`, `requests=${list.length}, GA4=${gaSeen}, Ads=${adsSeen}`);
  const text = allText(list);
  const found = SENSITIVE.filter((m) => text.includes(m));
  expect(found.length === 0, `stress [${cond.name}]: no sensitive marker in ${list.length} Google requests`, found.map((m) => m + " @ " + locate(m, list)).join(" || "));
  const adsToLinkTarget = list.filter((r) => /googleadservices|google\.com\/(ccm|pagead)|doubleclick/.test(r.url) && !/tid=G-/.test(r.url) && fullyDecode(r.url + " " + r.body).includes("/integration"));
  expect(adsToLinkTarget.length === 0, `stress [${cond.name}]: no Google Ads request mentions the real <Link> target`, adsToLinkTarget.map((r) => new URL(r.url).host + new URL(r.url).pathname).slice(0, 3).join(" | "));
  const raw = rawUrlLeaks(list);
  expect(raw.length === 0, `stress [${cond.name}]: no raw page URL or full Referer in any Google request`, raw.slice(0, 5).join(" | "));
  console.log(`       INFO [${cond.name}] Google requests: ${list.length}, Ads requests: ${list.filter((r) => /googleadservices|google\.com\/(ccm|pagead)|doubleclick/.test(r.url) && !/tid=G-/.test(r.url)).length}, purchase conversion dispatched: ${convSent}`);
}

} else {
if (!IS_LOCAL) {
  console.log("The main suite needs a local build: on deployed hosts measurement is always blocked. Use TRACKING_E2E_SUITE=preview.");
  process.exit(2);
}

// ---- 0. Host safeguard: non-production host WITHOUT the harness opt-in ------
await reset();
await goto(`/?gclid=HostBlockTest&checkout=success&session_id=cs_test_hostBlockabcdefgh`);
expect(await evaluate(`!!document.querySelector('[aria-labelledby="cookie-consent-title"]')`), "host block: banner still shown on a non-production host");
await click("Accept all");
await sleep(5000);
await goto("/loops", 4000);
expect(captured.length === 0, "host block: Accept all on a non-production host loads and sends nothing to Google", JSON.stringify(captured.map((c) => c.url.slice(0, 80))));
expect(apiCalls.length === 0, "host block: no purchase verification on a non-production host");
expect((await evaluate(`localStorage.getItem('archeloop-pending-conversions')`)) === null, "host block: no purchase record stored");

// Everything below runs with the harness opt-in (requests intercepted).
await send("Page.addScriptToEvaluateOnNewDocument", { source: HARNESS_FLAG_SCRIPT });

// ---- 0b. Opt-in flag set but no harness answering the probe (simulates an
//          orphaned / uncontrolled test tab): must stay blocked.
answerProbe = false;
await reset();
await goto("/?gclid=OrphanTest");
await click("Accept all"); await sleep(5000);
await goto("/loops", 4000);
expect(captured.length === 0, "orphan simulation: opt-in flag without an intercepting harness loads and sends nothing", JSON.stringify(captured.map((c) => c.url.slice(0, 80))));
answerProbe = true;

// ---- 1. No consent yet ------------------------------------------------------
await reset();
await goto("/");
expect(await evaluate(`!!document.querySelector('[aria-labelledby="cookie-consent-title"]')`), "banner shown on first visit");
expect(
  (await evaluate(`[...document.querySelectorAll('[aria-labelledby="cookie-consent-title"] button')].map(b=>b.textContent.trim()+'|'+b.className).join(',')`)) ===
    "Reject all|al-button-secondary,Cookie settings|al-button-secondary,Accept all|al-button-secondary",
  "Reject all / Cookie settings / Accept all are equally styled"
);
expect(captured.length === 0, "no Google requests before consent", JSON.stringify(captured.map((c) => c.url)));
expect(await evaluate(`JSON.stringify(window.dataLayer.map(a=>a&&typeof a.length==="number"?Array.from(a):a))`).then((s) => s.includes('"consent","default"') && s.includes('"ad_personalization":"denied"')), "Consent Mode v2 defaults set to denied");

// ---- 2. Reject all ----------------------------------------------------------
await click("Reject all");
await sleep(1500);
await goto("/loops");
expect(captured.length === 0, "no Google requests after Reject all (incl. next page load)");
expect(!(await evaluate(`!!document.querySelector('[aria-labelledby="cookie-consent-title"]')`)), "banner not shown again after rejecting");
expect((await cookieNames()).filter((n) => /^_g/.test(n)).length === 0, "no _ga/_gcl cookies after rejecting");

// ---- 3. Accept all on a page with a sensitive query/fragment ----------------
await reset();
await goto("/report-preview?loop=Control%20Loop&email=a%40b.com#frag");
await click("Accept all");
await sleep(6000);
expect(scripts().length === 1 && scripts()[0].url.includes("G-D3WC89FT4W"), "gtag.js loaded once; Ads container not loaded on an ordinary page", JSON.stringify(scripts().map((s) => s.url)));
let evs = gaEvents();
let pv = evs.filter((e) => e.en === "page_view");
expect(pv.length >= 1, "GA4 page_view sent after Accept all", JSON.stringify(evs.map((e) => e.en)));
expect(pv.every((e) => e.dl === "https://www.archeloop.com/report-preview"), "page_location stripped of loop/email/fragment", JSON.stringify(pv.map((e) => e.dl)));
expect(evs.every((e) => (e.gcs || "").length === 0 || e.gcs === "G111"), "GA4 hits report consent granted state", JSON.stringify(evs.map((e) => e.gcs)));
expect(evs.every((e) => !e.npa || e.npa === "1"), "ad personalisation signals off (npa=1 where present)", JSON.stringify(evs.map((e) => e.npa)));
expect(adsHits().length === 0, "ordinary page (no ad click ID): Google Ads destination not configured, no Ads requests", JSON.stringify(adsHits().map((c) => c.url.slice(0, 80))));
let cookies = await cookieNames();
expect(cookies.some((n) => n.startsWith("_ga")) && !cookies.some((n) => n.startsWith("_gcl")), "_ga set; no _gcl cookies without an ad click", cookies.join(","));

console.log("       INFO GA4 advertising-feature pings with advertising consent: stats.g.doubleclick.net=" + gaSignalsHits().length + ", ga-audiences=" + collectHits().filter((c) => /ga-audiences/.test(c.url)).length + " (GA4 tid, npa=1, no page data)");
// Client-side navigation into a loop page -> generalised
captured = [];
await evaluate(`(() => { const a=document.querySelector('a[href^="/loops/"]') || Object.assign(document.createElement('a'),{href:'/loops/control-loop'}); document.body.appendChild(a); a.click(); return a.getAttribute('href'); })()`);
await sleep(5000);
evs = gaEvents();
pv = evs.filter((e) => e.en === "page_view");
expect(pv.length >= 1 && pv.every((e) => e.dl === "https://www.archeloop.com/loops/[slug]" && e.dt === "ArcheLoop"), "client-side nav to /loops/<slug> reported as /loops/[slug] with generic title", JSON.stringify(pv.map((e) => [e.dl, e.dt])));
expect(pv.every((e) => e.dr === "https://www.archeloop.com/report-preview"), "page_referrer is the previous sanitised page", JSON.stringify(pv.map((e) => e.dr)));

// Private page: no pageview
captured = [];
await evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:'/auth/login?redirectTo=%2Freport%2Fabc'}); document.body.appendChild(a); a.click(); })()`);
await sleep(5000);
expect(gaEvents().filter((e) => e.en === "page_view").length === 0, "no page_view on private /auth pages");

// ---- 4. Funnel events ------------------------------------------------------
captured = [];
await goto("/assessment", 4000);
const clicked = await evaluate(`(() => { const b=document.querySelector('button.rounded-2xl.border.px-5'); if(b) b.click(); return b ? b.textContent.trim() : null; })()`);
await sleep(1000);
const queued = await evaluate(`window.dataLayer.some(a => a[0]==='event' && a[1]==='assessment_start')`);
expect(!!clicked && queued, "assessment_start queued in dataLayer after first answer", `clicked=${clicked}`);
// trigger GA4 batch flush
await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
await sleep(8000);
evs = gaEvents();
const start = evs.find((e) => e.en === "assessment_start");
expect(!!start, "assessment_start sent to GA4", JSON.stringify(evs.map((e) => e.en)));
if (start) {
  const custom = Object.keys(start).filter((k) => /^(ep|epn|up)\./.test(k));
  expect(custom.length === 0, "assessment_start carries no custom parameters", custom.join(","));
}

// ---- 5. Analytics only -----------------------------------------------------
await reset();
await goto("/");
await click("Cookie settings");
await sleep(300);
await evaluate(`document.getElementById('consent-analytics').click()`);
await click("Save choices");
await sleep(6000);
expect(gaEvents().some((e) => e.en === "page_view"), "analytics-only: GA4 page_view sent");
expect(adsHits().length === 0, "analytics-only: no Google Ads requests", JSON.stringify(adsHits().map((c) => c.url.slice(0, 100))));
cookies = await cookieNames();
expect(!cookies.some((n) => n.startsWith("_gcl")), "analytics-only: no _gcl cookies", cookies.join(","));

// ---- 6. Ads only -----------------------------------------------------------
await reset();
await goto("/?gclid=TeSt_gclid-123abc");
await click("Cookie settings");
await sleep(300);
await evaluate(`document.getElementById('consent-ads').click()`);
await click("Save choices");
await sleep(6000);
expect(gaHits().length === 0, "ads-only: no GA4 requests", JSON.stringify(gaHits().map((c) => c.url.slice(0, 100))));
expect(adsHits().length >= 1, "ads-only ad landing (gclid): Google Ads tag active");
expect((await cookieNames()).some((n) => n === "_gcl_aw"), "ads-only ad landing: conversion linker stored click (_gcl_aw)", (await cookieNames()).join(","));
cookies = await cookieNames();
expect(!cookies.some((n) => n.startsWith("_ga")), "ads-only: no _ga cookies", cookies.join(","));

// ---- 7. Withdrawal ---------------------------------------------------------
await reset();
await goto("/?gclid=TeSt_gclid-456def");
await click("Accept all");
await sleep(5000);
let before = await cookieNames();
// open settings from the footer link, untick advertising, save
const loadedAgain = waitForLoad();
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`);
await sleep(300);
expect(await evaluate(`document.getElementById('consent-ads').checked && document.getElementById('consent-analytics').checked`), "footer Cookie Settings reopens panel with current choices");
await evaluate(`document.getElementById('consent-ads').click()`);
captured = [];
await click("Save choices");
await loadedAgain;
await sleep(5000);
cookies = await cookieNames();
expect(before.some((n) => n.startsWith("_gcl")) && !cookies.some((n) => n.startsWith("_gcl")), "withdrawing advertising removes _gcl cookies", `before=${before} after=${cookies}`);
expect(cookies.some((n) => n.startsWith("_ga")), "analytics cookies kept when only advertising withdrawn");
expect(adsHits().length === 0, "no Google Ads requests after withdrawal", JSON.stringify(adsHits().map((c) => c.url.slice(0, 100))));
expect(scripts().every((s) => s.url.includes("G-D3WC89FT4W")), "after reload only the GA4 tag loads");

// Withdraw everything
const loaded2 = waitForLoad();
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`);
await sleep(300);
captured = [];
await click("Reject all");
await loaded2;
await sleep(4000);
await goto("/loops");
cookies = await cookieNames();
expect(captured.length === 0, "no Google requests at all after withdrawing all consent", JSON.stringify(captured.map((c) => c.url.slice(0, 90))));
expect(!cookies.some((n) => /^_g(a|cl|ac)/.test(n)), "all Google cookies removed after withdrawing all consent", cookies.join(","));

// ---- 8. Purchase: no consent decision yet ---------------------------------
await reset();
await goto(`/?checkout=success&session_id=${SESSION}`);
expect(apiCalls.length === 0 && captured.length === 0, "undecided: no verification call and no Google requests");
expect((await evaluate("location.search")).includes(SESSION), "undecided: session_id kept in URL until a choice is made");

// Accept now -> verify succeeds (bundle £29)
apiMock = [{ status: 200, body: { transactionId: SESSION, value: 29, currency: "GBP", product: "bundle" } }];
await click("Accept all");
await sleep(7000);
expect(!(await evaluate("location.search")).includes("session_id"), "session_id removed from address bar after capture");
expect(apiCalls.length === 1 && JSON.parse(apiCalls[0]).sessionId === SESSION, "verification API called once with the session id");
let conv = adsHits().filter((c) => /conversion|1p-conversion|ccm\/collect/.test(c.url) && decodeURIComponent(c.url).includes(SESSION));
console.log("       conversion endpoint(s): " + [...new Set(conv.map((c) => new URL(c.url).host + new URL(c.url).pathname.split("/").slice(0, 3).join("/")))].join(", "));
expect(conv.length >= 1, "Google Ads conversion sent with transaction_id = session id", JSON.stringify(adsHits().map((c) => c.url.slice(0, 160))));
const convText = conv.map((c) => decodeURIComponent(c.url)).join(" ");
expect(/value=29(\.0+)?(&|$)/.test(convText) && /currency_code=GBP/.test(convText), "conversion value 29 GBP", convText.slice(0, 400));
expect(gaEvents().some((e) => e.en === "purchase" && e["epn.value"] === "29" && e.cu === "GBP" && e.ep_transaction_id !== undefined || (e.en === "purchase" && e.cu === "GBP")), "GA4 purchase event sent with GBP");
const leaks = allText().match(/session_id|loop=|Control Loop|token_hash/g);
expect(!leaks, "no sensitive strings in any Google request", String(leaks));
let pv8 = gaEvents().filter((e) => e.en === "page_view");
expect(pv8.every((e) => !String(e.dl).includes("cs_") && !String(e.dr || "").includes("cs_")), "session id never in page_location/page_referrer");
let stored = await evaluate(`localStorage.getItem('archeloop-pending-conversions')`);
expect(sentIds(JSON.parse(stored), "ads").includes(SESSION) && sentIds(JSON.parse(stored), "analytics").includes(SESSION) && pendIds(JSON.parse(stored)).length === 0, "purchase recorded as dispatched for both destinations, no longer pending", stored);

// Refresh + revisit with the same session id -> no second conversion
captured = []; apiCalls = [];
apiMock = [{ status: 200, body: { transactionId: SESSION, value: 29, currency: "GBP", product: "bundle" } }];
await goto(`/?checkout=success&session_id=${SESSION}`, 6000);
await goto(`/`, 5000);
expect(apiCalls.length === 0, "duplicate: no re-verification for an already-sent session");
expect(adsHits().filter((c) => decodeURIComponent(c.url).includes(SESSION)).length === 0, "duplicate: no second conversion on refresh/navigation");

// ---- 9. Delayed auth / temporary failure then success (£15 membership) ----
await reset();
await goto("/");
await click("Accept all");
await sleep(3000);
const S2 = "cs_test_Z9y8X7w6V5u4T3s2R1q0";
apiMock = [
  { status: 401, body: { error: "unauthenticated" } },
  { status: 503, body: { error: "temporarily_unavailable" } },
  { status: 200, body: { transactionId: S2, value: 15, currency: "GBP", product: "integration" } },
];
captured = [];
await goto(`/?checkout=success&session_id=${S2}`, 1500);
let mid = JSON.parse(await evaluate(`localStorage.getItem('archeloop-pending-conversions')`));
expect(pendIds(mid).includes(S2) && !sentIds(mid, "ads").includes(S2) && !sentIds(mid, "analytics").includes(S2), "after a temporary failure the session stays pending (not marked sent)");
await sleep(14000);
expect(apiCalls.length === 3, "retried after 401 and 503", `calls=${apiCalls.length}`);
conv = adsHits().filter((c) => decodeURIComponent(c.url).includes(S2));
expect(conv.length >= 1 && /value=15(\.0+)?(&|$)/.test(decodeURIComponent(conv[0].url)), "conversion sent once verified, value 15", conv.map((c) => c.url.slice(0, 200)).join(" "));

// ---- 10. Rejected verifications -------------------------------------------
for (const [status, label] of [[404, "another user's / unknown session"], [409, "unpaid session"], [422, "zero-value or unknown product"], [410, "expired session"]]) {
  await reset();
  await goto("/");
  await click("Accept all");
  await sleep(3000);
  const S = `cs_test_reject${status}abcdefghij`;
  apiMock = [{ status, body: { error: label } }];
  captured = [];
  await goto(`/?checkout=success&session_id=${S}`, 5000);
  const store = await readStore();
  expect(
    adsHits().filter((c) => decodeURIComponent(c.url).includes(S)).length === 0 && !pendIds(store).includes(S) && !sentIds(store, "ads").includes(S) && !sentIds(store, "analytics").includes(S) && !gaEvents().some((e) => e.en === "purchase"),
    `HTTP ${status} (${label}): no conversion, discarded`
  );
}

// Zero value response even with 200 -> no conversion
await reset();
await goto("/");
await click("Accept all");
await sleep(3000);
const SZ = "cs_test_zeroValueabcdefghij";
apiMock = [{ status: 200, body: { transactionId: SZ, value: 0, currency: "GBP", product: "report" } }];
captured = [];
await goto(`/?checkout=success&session_id=${SZ}`, 5000);
expect(adsHits().filter((c) => decodeURIComponent(c.url).includes(SZ)).length === 0, "200 with value 0: no conversion");

// ---- 11. Ads consent denied: session id stripped, never stored ----------------
await reset();
await goto("/");
await click("Reject all");
await sleep(500);
await goto(`/?checkout=success&session_id=${SESSION}`, 3000);
expect(!(await evaluate("location.search")).includes("session_id"), "ads denied: session_id removed from URL");
expect((await evaluate(`localStorage.getItem('archeloop-pending-conversions')`)) === null, "ads denied: nothing stored");
expect(apiCalls.length === 0 && captured.length === 0, "ads denied: no verification call, no Google requests");

// =====================================================================
// FINAL REVIEW CHECKS
// =====================================================================
console.log("\n--- review checks ---");
const mockOk = (id, value, product) => ({ status: 200, body: { transactionId: id, value, currency: "GBP", product } });
const ADS_NUM = "18648675457";
const GA_NUM = "D3WC89FT4W";

// R3a. Analytics only: Ads never loaded/configured, even through a purchase
await reset();
await goto("/");
await click("Cookie settings"); await sleep(300);
await evaluate(`document.getElementById('consent-analytics').click()`);
await click("Save choices"); await sleep(4000);
const RA = "cs_test_analyticsOnlyabcdefgh";
apiMock = [mockOk(RA, 19, "report")];
await goto(`/loops?checkout=success&session_id=${RA}`, 6000);
expect(scripts().every((s) => s.url.includes(GA_NUM)), "R3 analytics-only: only the GA4 script is requested", JSON.stringify(scripts().map((s) => s.url)));
expect(!allText().includes(ADS_NUM), "R3 analytics-only: Ads ID appears in no request at all");
expect(!captured.some((c) => /ga-audiences|stats\.g\.doubleclick\.net/.test(c.url)), "R3 analytics-only: no GA4 advertising-feature pings (ga-audiences / stats.g.doubleclick.net)", captured.filter((c) => /ga-audiences|stats\.g\.doubleclick/.test(c.url)).map((c) => new URL(c.url).host).slice(0, 3).join(","));
expect(!(await evaluate(`JSON.stringify(window.dataLayer.map(a=>a&&typeof a.length==="number"?Array.from(a):a))`)).includes(ADS_NUM), "R3 analytics-only: Ads destination never configured (not in dataLayer)");
expect(apiCalls.length === 1, "R1 analytics-only: purchase verified once", `calls=${apiCalls.length}`);
const gaPurchase = gaEvents().find((e) => e.en === "purchase");
expect(!!gaPurchase && gaPurchase.cu === "GBP" && Object.values(gaPurchase).some((v) => v === "19" || v === "19.00"), "R1 analytics-only: GA4 purchase sent (19 GBP)", JSON.stringify(gaPurchase || {}).slice(0, 300));
expect(!!gaPurchase && Object.keys(gaPurchase).filter((k) => /^(ep|epn|up)\./.test(k)).every((k) => ["epn.value", "ep.transaction_id"].includes(k) || !/loop|archetype|email/i.test(k)), "R1 analytics-only: GA4 purchase carries no extra custom data");
const stA = await readStore();
expect(sentIds(stA, "analytics").includes(RA) && !sentIds(stA, "ads").includes(RA) && !pendIds(stA).includes(RA), "R1 analytics-only: recorded for GA4 only, settled", JSON.stringify(stA));
expect(!(await evaluate("location.search")).includes("session_id"), "R4 analytics-only: session_id removed from the address bar");
{
  const where = new Set();
  for (const e of gaEvents()) for (const [k, v] of Object.entries(e)) if (String(v).includes(RA)) where.add(k);
  const nonGa = captured.filter((c) => !/google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/.test(c.url)).filter((c) => (c.url + c.body + c.headers).includes(RA));
  expect([...where].every((k) => k === "ep.transaction_id") && nonGa.length === 0, "R4 analytics-only: session id appears only as the GA4 purchase transaction_id (never in addresses, referrers or other requests)", [...where].join(",") + " nonGa=" + nonGa.length);
}

// R3b. Ads only: GA4 never loaded/configured; conversion sent, no GA4 purchase
await reset();
await goto("/");
await click("Cookie settings"); await sleep(300);
await evaluate(`document.getElementById('consent-ads').click()`);
await click("Save choices"); await sleep(4000);
const RB = "cs_test_adsOnlyabcdefghijk";
apiMock = [mockOk(RB, 29, "bundle")];
captured = [];
await goto(`/?checkout=success&session_id=${RB}`, 7000);
expect(scripts().every((s) => s.url.includes(ADS_NUM)), "R3 ads-only: only the Ads script is requested", JSON.stringify(scripts().map((s) => s.url)));
expect(!allText().includes(GA_NUM), "R3 ads-only: GA4 ID appears in no request at all");
expect(!(await evaluate(`JSON.stringify(window.dataLayer.map(a=>a&&typeof a.length==="number"?Array.from(a):a))`)).includes(GA_NUM), "R3 ads-only: GA4 destination never configured (not in dataLayer)");
expect(adsHits().some((c) => decodeURIComponent(c.url).includes(RB)), "R6 ads-only: Ads conversion sent");
expect(gaHits().length === 0, "R6 ads-only: no GA4 purchase (no GA4 requests at all)");

// R4. Legacy analytics consent (ads undecided) + Stripe return: session id
//     stripped before GA4 loads, held in memory, used only if ads accepted.
await reset();
await goto("/");
await evaluate(`localStorage.setItem('archeloop-cookie-consent','accepted')`);
const RL = "cs_test_legacyAnalyticsabcdef";
captured = [];
await goto(`/account?checkout=success&session_id=${RL}`, 6000);
expect(scripts().some((s) => s.url.includes(GA_NUM)) && !scripts().some((s) => s.url.includes(ADS_NUM)), "R4 legacy: GA4 loaded (analytics previously accepted), Ads not loaded");
expect(!(await evaluate("location.search")).includes("session_id"), "R4 legacy: session_id removed from address bar while GA4 runs");
expect(!allText().includes(RL), "R4 legacy: session id in no Google request (URL, body, Referer)");
expect(pendIds(await readStore()).includes(RL), "R4 legacy: queued under analytics consent (kept pending while advertising undecided)");
expect(await evaluate(`!!document.querySelector('[aria-labelledby="cookie-consent-title"]')`), "R4 legacy: banner asks again (new purpose)");
apiMock = [mockOk(RL, 15, "integration")];
await click("Accept all");
await sleep(7000);
expect(adsHits().some((c) => decodeURIComponent(c.url).includes(RL)) && gaEvents().some((e) => e.en === "purchase"), "R4 legacy: after Accept all, purchase sent to Ads and GA4");

// R4. Auth tokens in fragment, report IDs, private query strings
await reset();
await goto("/");
await click("Accept all"); await sleep(3000);
captured = [];
await goto("/auth/update-password#access_token=SECRETTOKEN123&refresh_token=REFRESH456&type=recovery", 4000);
await goto("/auth/confirm?token_hash=HASHTOKEN789&type=email&next=/account", 4000);
await goto("/report/11111111-2222-3333-4444-REPORTUUID55", 4000);
await goto("/report-preview?loop=Control%20Loop", 4000);
await goto("/loops", 5000);
await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
await sleep(3000);
for (const secret of ["SECRETTOKEN123", "REFRESH456", "HASHTOKEN789", "REPORTUUID55", "Control Loop", "loop=", "access_token", "token_hash"]) {
  expect(!allText().includes(secret), `R4 "${secret}" in no Google request (URL, body, headers)`, locate(secret));
}
const refs = captured.map((c) => JSON.parse(c.headers).Referer || JSON.parse(c.headers).referer).filter(Boolean);
expect(refs.every((r) => r === ORIGIN + "/"), "R4 HTTP Referer to Google is origin-only", JSON.stringify([...new Set(refs)]));

// R4. Automatic user-data collection probe: email/phone visible on page
await reset();
await goto("/");
await click("Accept all"); await sleep(3000);
const RE = "cs_test_userDataProbeabcdefg";
apiMock = [mockOk(RE, 19, "report")];
captured = [];
await goto(`/account?checkout=success&session_id=${RE}`, 500);
await evaluate(`(() => { const d=document.createElement('div'); d.innerHTML='<p>Signed in as probe.person@example.com</p><p>Phone: +44 7700 900123</p><form><input type="email" name="email" value="probe.person@example.com"><input type="tel" name="phone" value="+447700900123"></form>'; document.body.prepend(d); })()`);
await sleep(8000);
await evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
await sleep(2000);
const t = allText();
expect(adsHits().some((c) => decodeURIComponent(c.url).includes(RE)), "R4 probe: conversion was sent (probe is meaningful)");
const rawMarkers = ["probe.person", "example.com", "7700900123"].filter((m) => t.includes(m));
expect(rawMarkers.length === 0, "R4 probe: no raw email/phone in any Google request", rawMarkers.join(","));
const hashed = t.match(/tv\.1~(em|pn|fn|ln|ad)\.[A-Za-z0-9_-]{10,}/g);
expect(!hashed, "R4 probe: no hashed user data (tv.1~em.<hash>) in any Google request", String(hashed));
const ecModes = [...new Set((t.match(/ec_mode=[a-z]+/g) || []))];
console.log("       INFO automatic enhanced-conversion markers on hits: " + (ecModes.length ? ecModes.join(",") + " / " + [...new Set(t.match(/em=tv\.1~[a-z]+\.[a-z0-9]+/g) || [])].join(",") : "none"));

// R4. Ad landing (gclid) then client-side navigation to sensitive pages:
//     do automatic history pings from the Ads tag carry raw URLs?
await reset();
await goto("/?gclid=TeSt_gclid-789ghi&utm_source=google&utm_medium=cpc");
await click("Accept all"); await sleep(5000);
captured = [];
for (const href of ["/loops/control-loop", "/report-preview?loop=Control%20Loop", "/auth/login?redirectTo=%2Freport%2F11111111-2222-3333-4444-NAVUUID9999"]) {
  await evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:${JSON.stringify(href)}}); document.body.appendChild(a); a.click(); })()`);
  await sleep(4000);
}
const ccmAfterNav = adsHits().filter((c) => c.url.includes("ccm/collect"));
console.log("       INFO Ads pings during in-site navigation after ad landing: " + ccmAfterNav.length);
for (const secret of ["NAVUUID9999", "Control Loop", "loop=", "control-loop"]) {
  expect(!allText().includes(secret), `R4 ad landing + navigation: "${secret}" in no Google request`, locate(secret));
}

// R4. Pending purchase retried on a sensitive page: deferred (no Ads
//     config, no raw URL), then sent once on a clean page.
await reset();
await goto("/");
await click("Accept all"); await sleep(3000);
const RD = "cs_test_deferredUnsafePageab";
apiMock = [{ status: 503, body: {} }];
await goto(`/account?checkout=success&session_id=${RD}`, 2500);   // first attempt fails (503)
captured = []; apiCalls = [];
apiMock = [mockOk(RD, 29, "bundle")];
await goto("/report-preview?loop=Control%20Loop", 5000);                // unsafe page
expect(adsHits().length === 0, "R4 deferred: no Ads request on an unsafe page", `ads=${adsHits().length}`);
expect(gaEvents().some((e) => e.en === "purchase"), "R1 deferred: GA4 purchase not blocked by the Ads deferral");
let st = await readStore();
expect(pendIds(st).includes(RD) && sentIds(st, "analytics").includes(RD) && !sentIds(st, "ads").includes(RD), "R4 deferred: still pending for Ads only", JSON.stringify(st));
apiCalls = [];
await evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:'/assessment'}); document.body.appendChild(a); a.click(); })()`);
await sleep(6000);
expect(adsHits().length === 0 && apiCalls.length === 0, "R4 deferred: in-app navigation from an unsafe page to a clean one still defers (Ads tag would report the previous raw URL)");
apiMock = [mockOk(RD, 29, "bundle")];
await goto("/assessment", 7000);   // fresh page load, no referrer
expect(adsHits().some((c) => decodeURIComponent(c.url).includes(RD)), "R4 deferred: conversion sent on the next clean page load");
st = await readStore();
expect(sentIds(st, "ads").includes(RD) && !pendIds(st).includes(RD), "R4 deferred: recorded as dispatched, no longer pending");
expect(gaEvents().filter((e) => e.en === "purchase").length <= 1, "R1 deferred: GA4 purchase sent only once overall");

// R5. Withdraw ads then re-grant: past purchase is not re-sent
await reset();
await goto("/");
await click("Accept all"); await sleep(3000);
const RW = "cs_test_withdrawRegrantabcd";
apiMock = [mockOk(RW, 19, "report")];
await goto(`/?checkout=success&session_id=${RW}`, 7000);
expect(adsHits().some((c) => decodeURIComponent(c.url).includes(RW)), "R5 first conversion sent");
let reload = waitForLoad();
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`);
await sleep(300);
await evaluate(`document.getElementById('consent-ads').click()`);
await click("Save choices");
await reload; await sleep(3000);
const afterWithdraw = await readStore();
expect(sentIds(afterWithdraw, "ads").includes(RW) && pendIds(afterWithdraw).length === 0, "R5 after withdrawal: pending cleared, sent record kept", JSON.stringify(afterWithdraw));
expect([...afterWithdraw.sent.ads, ...afterWithdraw.sent.analytics].every((e) => typeof e.at === "number" && Date.now() - e.at < 48 * 3600e3), "R4(point4) sent records carry a timestamp within 48h");
await evaluate(`[...document.querySelectorAll('footer button')].find(b=>b.textContent.trim()==='Cookie Settings').click()`);
await sleep(300);
await evaluate(`document.getElementById('consent-ads').click()`);
await click("Save choices"); await sleep(3000);
captured = []; apiCalls = [];
apiMock = [mockOk(RW, 19, "report")];
await goto(`/?checkout=success&session_id=${RW}`, 7000);
expect(apiCalls.length === 0 && !adsHits().some((c) => decodeURIComponent(c.url).includes(RW)), "R5 after re-granting: same purchase not re-sent");

// R3. Navigation pin with a REAL Next.js <Link> (script-created <a> elements
//     always do full loads, so they cannot prove the pin works).
//     Control first: without the Ads destination the same click stays client-side.
await reset();
await goto("/", 4000);
await click("Accept all"); await sleep(2000);
await evaluate("window.__linkMarker = 1");
await evaluate(`document.querySelector('footer a[href="/integration"]').click()`); await sleep(4000);
expect((await evaluate("location.pathname")) === "/integration" && (await evaluate("window.__linkMarker === 1")), "R3 pin control: without Ads configured, a real footer <Link> navigates client-side");
await reset();
await goto("/?gclid=PinReal_gclid-1", 4000);
await click("Accept all"); await sleep(3000);
captured = [];
await evaluate("window.__linkMarker = 1");
await evaluate(`document.querySelector('footer a[href="/integration"]').click()`); await sleep(5000);
expect((await evaluate("location.pathname")) === "/integration" && !(await evaluate("window.__linkMarker === 1")), "R3 pin: with Ads configured, the same real <Link> becomes a full page load");
await evaluate("history.back()"); await sleep(4000);
await evaluate("history.forward()"); await sleep(4000);
await send("Page.navigate", { url: "about:blank" }); await sleep(2500);
expect(adsHits().filter((c) => fullyDecode(c.url + " " + c.body).includes("/integration")).length === 0, "R3 pin: no Google Ads request mentions the <Link> target (navigation, back/forward, exit)", locate("/integration", adsHits()));

// R3. Navigation pin after the Ads destination is configured (ad landing)
await reset();
await goto("/?gclid=PinTest_gclid-1");
await click("Accept all"); await sleep(5000);
const isPinnedDoc = () => evaluate("window.__pinMarker === 1");
await evaluate("window.__pinMarker = 1");
// (a) Next.js link click to a loop page -> must be a full document load
await evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:'/loops/control-loop'}); document.body.appendChild(a); a.click(); })()`);
await sleep(5000);
expect((await evaluate("location.pathname")) === "/loops/control-loop" && !(await isPinnedDoc()), "R3 pin: link navigation after Ads config becomes a full page load");
// back to landing (bfcache or reload) then (b) programmatic pushState to a sensitive address
await evaluate("history.back()"); await sleep(5000);
await evaluate("window.__pinMarker = 1");
const landingPath = await evaluate("location.pathname + location.search");
await evaluate("history.pushState({}, '', '/report-preview?loop=Control%20Loop&x=PINLEAK1')"); await sleep(5000);
expect(!(await isPinnedDoc()) || (await evaluate("location.search")).includes("gclid"), "R3 pin: history.pushState to a new address becomes a full load (or is refused)", landingPath);
// (c) router-style navigation into a private page with a report id
await goto("/?gclid=PinTest_gclid-2", 5000);
await evaluate("window.__pinMarker = 1");
await evaluate(`(() => { const a=Object.assign(document.createElement('a'),{href:'/auth/login?redirectTo=%2Freport%2FPINLEAK2-uuid'}); document.body.appendChild(a); a.click(); })()`);
await sleep(5000);
expect(!(await isPinnedDoc()), "R3 pin: navigation into a private page is a full page load");
// (d) forward/back through history, then page exit
await evaluate("history.back()"); await sleep(4000);
await evaluate("history.forward()"); await sleep(4000);
await send("Page.navigate", { url: "about:blank" }); await sleep(2500);
for (const secret of ["PINLEAK1", "PINLEAK2", "Control Loop", "loop=", "control-loop", "redirectTo"]) {
  expect(!allText().includes(secret), `R3 pin: "${secret}" in no Google request (navigation, history, exit)`, locate(secret));
}

// R4(point 4). Store entries expire after 48h
await reset();
await goto("/");
await evaluate(`localStorage.setItem('archeloop-pending-conversions', JSON.stringify({pending:[{id:'cs_test_oldPendingabcdef',at:Date.now()-49*3600e3}],sent:{analytics:[{id:'cs_test_oldSentabcdefgh',at:Date.now()-49*3600e3}],ads:[{id:'cs_test_freshSentabcdef',at:Date.now()-3600e3}]}}))`);
await click("Accept all"); await sleep(4000);
const pruned = await readStore();
expect(pruned && pendIds(pruned).length === 0 && sentIds(pruned, "analytics").length === 0 && sentIds(pruned, "ads").includes("cs_test_freshSentabcdef"), "R4(point4) entries older than 48h are pruned, fresh ones kept", JSON.stringify(pruned));

// Print every query-param key seen on a conversion hit, for manual review.
const convKeys = new Set();
for (const c of adsHits()) for (const k of new URL(c.url).searchParams.keys()) convKeys.add(k);
console.log("       Ads hit parameter keys seen: " + [...convKeys].sort().join(" "));

function sanitizeForCompare(pathAndQuery) {
  // mirrors lib/analyticsPrivacy.sanitizePageLocation, minus origin
  return sanitizerModule.sanitizePageLocation("https://www.archeloop.com" + pathAndQuery).replace("https://www.archeloop.com", "");
}
// GLOBAL: across every scenario, no Google collection request may contain a
// raw page address. The sanitiser always rewrites to www.archeloop.com, so
// any occurrence of the local origin means an unsanitised URL escaped.
const rawLeaks = [];
for (const r of everything) {
  if (r.url.startsWith("https://www.googletagmanager.com/gtag/js")) continue;
  const text = fullyDecode(r.url) + " " + fullyDecode(r.body);
  for (const m of text.matchAll(new RegExp(ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '([^\\s&"]*)', "g"))) {
    // Re-read the full value from the decoded param (query may follow).
    const start = m.index;
    const rest = text.slice(start).split(/&(?=[a-z_]+=)|\s|"/)[0];
    const raw = rest.replace(ORIGIN, "");
    const clean = sanitizeForCompare(raw);
    if (clean !== raw && clean + "/" !== raw && raw !== "/" + clean) {
      rawLeaks.push(new URL(r.url).host + new URL(r.url).pathname + " … " + rest.slice(0, 110) + "  (sanitised would be " + clean + ")");
    }
  }
  const ref = r.headers.Referer || r.headers.referer;
  if (ref && ref !== ORIGIN + "/") rawLeaks.push("Referer header: " + ref);
}
expect(rawLeaks.length === 0, `GLOBAL: no raw page URL in any of ${everything.length} Google requests across all scenarios`, [...new Set(rawLeaks)].slice(0, 8).join("\n       "));


// Harness traffic is marked internal
{
  const internal = everything.filter((r) => /google-analytics\.com\/g\/collect|analytics\.google\.com\/g\/collect/.test(r.url)).every((r) => /tt=internal|traffic_type=internal|ep\.traffic_type=internal/.test(decodeURIComponent(r.url) + decodeURIComponent(r.body || "")));
  expect(internal, "harness GA4 requests are marked traffic_type=internal");
}
if (!IS_LOCAL) console.log(`       INFO site /api calls mocked: ${siteApiMocked}, Supabase requests blocked: ${supabaseBlocked}`);
}

console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
ws.close();
process.exit(failures ? 1 : 0);

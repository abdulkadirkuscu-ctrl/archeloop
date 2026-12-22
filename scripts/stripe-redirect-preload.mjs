// Test-only preload for scripts/checkout-promo-e2e.mjs.
//
// Loaded into the Next.js server under test with `node --import`. Every
// request the server makes to *.stripe.com is redirected to a local mock on
// 127.0.0.1:54397, and any direct TLS connection to Stripe is refused, so the
// test can never reach the real Stripe API.

import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

const MOCK = { host: "127.0.0.1", port: 54397 };

function isStripe(host) {
  return (
    typeof host === "string" &&
    (host === "stripe.com" || host.endsWith(".stripe.com") || host.startsWith("api.stripe.com"))
  );
}

const originalHttpsRequest = https.request;
https.request = function redirectedRequest(...args) {
  const [first, second, third] = args;
  let options = first;
  let callback = second;
  if (typeof first === "string" || first instanceof URL) {
    const url = new URL(first);
    options = {
      ...(typeof second === "object" ? second : {}),
      hostname: url.hostname,
      path: url.pathname + url.search,
    };
    callback = typeof second === "function" ? second : third;
  }
  const host = options.hostname || options.host;
  if (!isStripe(host)) return originalHttpsRequest.apply(this, args);

  const redirected = { ...options, protocol: "http:", hostname: MOCK.host, host: MOCK.host, port: MOCK.port };
  delete redirected.agent;
  const req = http.request(redirected, callback);
  // stripe-node writes the request body only after the TLS 'secureConnect'
  // event, which a plain-HTTP socket never emits.
  req.once("socket", (socket) => {
    if (socket.connecting) socket.once("connect", () => socket.emit("secureConnect"));
    else socket.emit("secureConnect");
  });
  return req;
};

const originalFetch = globalThis.fetch;
globalThis.fetch = function redirectedFetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!isStripe(url.hostname)) return originalFetch(input, init);
  url.protocol = "http:";
  url.hostname = MOCK.host;
  url.port = String(MOCK.port);
  return originalFetch(url, init);
};

const originalTlsConnect = tls.connect;
tls.connect = function guardedConnect(...args) {
  const options = typeof args[0] === "object" ? args[0] : typeof args[1] === "object" ? args[1] : {};
  const host = options.servername || options.host || (typeof args[1] === "string" ? args[1] : "");
  if (isStripe(host)) throw new Error(`Blocked real Stripe connection to ${host}`);
  return originalTlsConnect.apply(this, args);
};

syncBuiltinESMExports();

// Privacy rules for everything ArcheLoop sends to Google (GA4 + Google Ads).
//
// Pure functions only - no window/document access - so they can be unit
// tested with `node --experimental-strip-types lib/analyticsPrivacy.test.ts`.
//
// Principles:
// - Page addresses are rebuilt from an allowlist, never passed through.
// - Query strings are dropped except Google ad-click / campaign parameters.
// - Private pages (account, reports, auth, integration tools) never send
//   pageviews and are reported with a generic address and title.
// - Content pages whose slug could mirror a user's result (a Shadow Loop,
//   archetype or Integration Journey) are generalised to a template path.
// - Event parameters are filtered through a per-event allowlist.

export const SITE_ORIGIN = "https://www.archeloop.com";
export const GENERIC_PAGE_TITLE = "ArcheLoop";

// The only hosts allowed to send measurement to the live Google
// destinations. Everything else (Vercel previews, *.vercel.app aliases of
// production deployments, localhost) is blocked by default.
const PRODUCTION_HOSTS = new Set(["www.archeloop.com", "archeloop.com"]);

export function isProductionHost(hostname: string): boolean {
  return PRODUCTION_HOSTS.has(hostname.toLowerCase());
}

// Query parameters kept in page_location, each with a strict value pattern.
// Everything else (session_id, loop, token_hash, redirectTo, utm_term,
// utm_content, ...) is removed.
//
// - Google Ads click IDs: opaque tokens issued by Google, needed for
//   ad-click attribution.
// - Standard campaign parameters: short slug-like labels set by ArcheLoop
//   in its own ad/campaign links. Free-text parameters (utm_term can carry
//   search keywords, utm_content arbitrary text) are deliberately excluded.
const CLICK_ID_VALUE = /^[A-Za-z0-9_-]{1,512}$/;
const CAMPAIGN_VALUE = /^[A-Za-z0-9._-]{1,64}$/;

const ALLOWED_QUERY_PARAMS: Record<string, RegExp> = {
  gclid: CLICK_ID_VALUE,
  gbraid: CLICK_ID_VALUE,
  wbraid: CLICK_ID_VALUE,
  utm_source: CAMPAIGN_VALUE,
  utm_medium: CAMPAIGN_VALUE,
  utm_campaign: CAMPAIGN_VALUE,
  utm_id: CAMPAIGN_VALUE,
};

function isSafeQueryValue(key: string, value: string): boolean {
  const pattern = Object.prototype.hasOwnProperty.call(ALLOWED_QUERY_PARAMS, key)
    ? ALLOWED_QUERY_PARAMS[key]
    : null;
  if (!pattern || !pattern.test(value)) return false;
  // Campaign labels never need long digit runs; reject anything that could
  // be a phone number, account number or other identifier.
  if (key.startsWith("utm_") && /\d{7,}/.test(value)) return false;
  return true;
}

// Authenticated / personal areas. No pageviews are sent from these, and any
// event fired on them (e.g. the purchase conversion on /account) carries only
// the generalised path below.
const PRIVATE_PREFIXES = [
  "/account",
  "/admin",
  "/auth",
  "/report/",
  "/integration-home",
  "/integration/",
  "/monthly-review",
  "/progress-dashboard",
  "/trigger-history",
  "/triggered-intelligence",
  "/api",
];

// Dynamic segments that are replaced with a template placeholder.
const GENERALISED_PATHS: [RegExp, string][] = [
  [/^\/report\/[^/]+/, "/report/[id]"],
  [/^\/loops\/[^/]+/, "/loops/[slug]"],
  [/^\/integration\/[^/]+/, "/integration/[slug]"],
  [/^\/archetypes\/[^/]+/, "/archetypes/[archetype]"],
];

function normalisePath(pathname: string): string {
  if (!pathname || pathname[0] !== "/") return "/";
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return trimmed || "/";
}

export function isPrivatePath(pathname: string): boolean {
  const path = normalisePath(pathname);
  return PRIVATE_PREFIXES.some((prefix) =>
    prefix.endsWith("/")
      ? path.startsWith(prefix)
      : path === prefix || path.startsWith(`${prefix}/`)
  );
}

export function generalisePath(pathname: string): string {
  const path = normalisePath(pathname);

  for (const [pattern, replacement] of GENERALISED_PATHS) {
    if (pattern.test(path)) return replacement;
  }

  if (isPrivatePath(path)) {
    // Keep only the first segment, e.g. /auth/update-password -> /auth
    const first = path.split("/")[1];
    return `/${first}`;
  }

  return path;
}

/**
 * True if the raw browser URL reveals nothing beyond its sanitised form: no
 * fragment, no generalised/private path, no non-allowlisted query parameter.
 * Some Google tag requests (the Google Ads config ping, the conversion
 * `top=` field) report the raw URL and ignore page_location, so the Ads
 * destination is only configured on pages where this holds.
 */
export function isRawUrlSafe(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const clean = sanitizePageLocation(href).slice(SITE_ORIGIN.length);
  return clean === url.pathname + url.search;
}

/**
 * True if document.referrer is safe for requests that report it raw: empty,
 * another site (browsers reduce cross-site referrers to the origin), or a
 * same-site URL that is itself raw-safe.
 */
export function isReferrerRawSafe(referrer: string, currentOrigin: string): boolean {
  if (!referrer) return true;
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return false;
  }
  if (url.origin !== currentOrigin) return true;
  return isRawUrlSafe(referrer);
}

/** True if the URL carries a Google Ads click ID (an ad landing page). */
export function hasAdClickId(search: string): boolean {
  const params = new URLSearchParams(search);
  return ["gclid", "gbraid", "wbraid"].some((key) => {
    const value = params.get(key);
    return value !== null && CLICK_ID_VALUE.test(value);
  });
}

function isGeneralised(pathname: string): boolean {
  return generalisePath(pathname) !== normalisePath(pathname);
}

function safeQuery(search: string): string {
  const params = new URLSearchParams(search);
  const kept = new URLSearchParams();

  params.forEach((value, key) => {
    if (!kept.has(key) && isSafeQueryValue(key, value)) {
      kept.append(key, value);
    }
  });

  const query = kept.toString();
  return query ? `?${query}` : "";
}

/**
 * Builds the page_location sent to Google from the browser's current URL.
 * Fragments are always removed; on private or generalised pages the query is
 * removed too.
 */
export function sanitizePageLocation(href: string): string {
  let url: URL;

  try {
    url = new URL(href, SITE_ORIGIN);
  } catch {
    return `${SITE_ORIGIN}/`;
  }

  const path = generalisePath(url.pathname);
  const query =
    isPrivatePath(url.pathname) || isGeneralised(url.pathname)
      ? ""
      : safeQuery(url.search);

  return `${SITE_ORIGIN}${path}${query}`;
}

/**
 * Builds page_referrer. Same-site referrers are sanitised like page_location
 * (without campaign parameters); external referrers are reduced to their
 * origin so e.g. a Stripe Checkout URL containing a session ID never leaks.
 */
export function sanitizeReferrer(referrer: string, currentOrigin: string): string {
  if (!referrer) return "";

  let url: URL;

  try {
    url = new URL(referrer);
  } catch {
    return "";
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return "";

  if (url.origin === currentOrigin || url.origin === SITE_ORIGIN) {
    return `${SITE_ORIGIN}${generalisePath(url.pathname)}`;
  }

  return `${url.origin}/`;
}

/** page_title: only the static, public titles are passed through. */
export function sanitizePageTitle(pathname: string, documentTitle: string): string {
  if (isPrivatePath(pathname) || isGeneralised(pathname)) return GENERIC_PAGE_TITLE;

  const title = (documentTitle || "").trim();
  if (!title || title.length > 120) return GENERIC_PAGE_TITLE;
  return title;
}

// ---------------------------------------------------------------------------
// Event parameter allowlist
// ---------------------------------------------------------------------------

export const KNOWN_PRODUCT_IDS = ["report", "integration", "bundle"] as const;
export type KnownProductId = (typeof KNOWN_PRODUCT_IDS)[number];

export function isKnownProductId(value: unknown): value is KnownProductId {
  return (
    typeof value === "string" &&
    (KNOWN_PRODUCT_IDS as readonly string[]).includes(value)
  );
}

type EventParams = Record<string, unknown>;

// Only these events and these parameters may ever be sent. Funnel events
// deliberately carry no parameters: no answers, results or loop names.
const EVENT_PARAM_ALLOWLIST: Record<string, readonly string[]> = {
  page_view: ["send_to"],
  assessment_start: ["send_to"],
  assessment_complete: ["send_to"],
  begin_checkout: ["send_to", "items", "event_callback", "event_timeout"],
  purchase: [
    "send_to",
    "transaction_id",
    "value",
    "currency",
    "items",
    "event_callback",
    "event_timeout",
  ],
  conversion: [
    "send_to",
    "transaction_id",
    "value",
    "currency",
    "event_callback",
    "event_timeout",
  ],
};

export function isAllowedEvent(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(EVENT_PARAM_ALLOWLIST, name);
}

function sanitizeItems(items: unknown): { item_id: KnownProductId }[] | undefined {
  if (!Array.isArray(items)) return undefined;

  const clean = items
    .map((item) =>
      item && typeof item === "object" ? (item as EventParams).item_id : undefined
    )
    .filter(isKnownProductId)
    .map((id) => ({ item_id: id }));

  return clean.length ? clean : undefined;
}

/**
 * Returns only allowlisted parameters with validated values, or null if the
 * event itself is not allowlisted.
 */
export function filterEventParams(name: string, params: EventParams = {}): EventParams | null {
  if (!isAllowedEvent(name)) return null;

  const allowed = EVENT_PARAM_ALLOWLIST[name];
  const out: EventParams = {};

  for (const key of allowed) {
    const value = params[key];
    if (value === undefined) continue;

    switch (key) {
      case "send_to":
        if (
          typeof value === "string" ||
          (Array.isArray(value) && value.every((v) => typeof v === "string"))
        ) {
          out.send_to = value;
        }
        break;
      case "transaction_id":
        if (typeof value === "string" && /^cs_(test|live)_[A-Za-z0-9]+$/.test(value)) {
          out.transaction_id = value;
        }
        break;
      case "value":
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          out.value = value;
        }
        break;
      case "currency":
        if (typeof value === "string" && /^[A-Z]{3}$/.test(value)) {
          out.currency = value;
        }
        break;
      case "items": {
        const items = sanitizeItems(value);
        if (items) out.items = items;
        break;
      }
      case "event_callback":
        if (typeof value === "function") out.event_callback = value;
        break;
      case "event_timeout":
        if (typeof value === "number") out.event_timeout = value;
        break;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Stripe Checkout Session IDs (used only for purchase verification)
// ---------------------------------------------------------------------------

export const CHECKOUT_SESSION_ID_PATTERN = /^cs_(test|live)_[A-Za-z0-9]{10,250}$/;

export function isCheckoutSessionId(value: unknown): value is string {
  return typeof value === "string" && CHECKOUT_SESSION_ID_PATTERN.test(value);
}

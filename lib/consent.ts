"use client";

// Visitor cookie consent for ArcheLoop (UK GDPR / PECR).
//
// Two optional purposes, chosen independently:
//   analytics - Google Analytics 4 (analytics_storage)
//   ads       - Google Ads conversion measurement (ad_storage + ad_user_data)
// ad_personalization is never granted: no remarketing or ad personalisation.
//
// Google scripts are only loaded after the relevant consent (Consent Mode v2
// "basic" implementation, see app/components/GoogleTag.tsx).

import { isProductionHost } from "./analyticsPrivacy";
import { onConsentChanged } from "./conversionStore";

export const GA_MEASUREMENT_ID = "G-D3WC89FT4W";
export const GOOGLE_ADS_ID = "AW-18648675457";

/**
 * Website-level kill switch, fail-closed: Google tracking (banner, gtag.js,
 * all events) only runs when the build has NEXT_PUBLIC_GOOGLE_TRACKING=on.
 * Unset or any other value: no banner, no Google script, and leftover
 * Google cookies are removed. Inlined at build time, so changing it needs a
 * redeploy.
 */
export const GOOGLE_TRACKING_ENABLED = process.env.NEXT_PUBLIC_GOOGLE_TRACKING === "on";

/**
 * Opt-in flag for the automated test harness (scripts/tracking-e2e.mjs),
 * which intercepts and blocks every Google request. Honoured ONLY on a
 * local machine (localhost / 127.0.0.1); ignored on every deployed host,
 * production and previews alike. Never set by the site itself.
 */
export const MEASUREMENT_HARNESS_KEY = "archeloop-measurement-harness";

/**
 * In harness mode the page must also prove, on every load, that the harness
 * is actively intercepting requests: it fetches this URL, which only the
 * harness answers. `.invalid` is a reserved TLD that never resolves, so
 * without the harness the request fails locally and contacts no one, and
 * measurement stays blocked (e.g. an orphaned test tab after the harness
 * exits).
 */
export const HARNESS_PROBE_URL = "https://archeloop-harness.invalid/probe";
export const HARNESS_PROBE_ANSWER = "intercepted";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

export type MeasurementMode = "live" | "harness" | "blocked";

/**
 * Where Google measurement may run (in addition to GOOGLE_TRACKING_ENABLED):
 * - "live":    exact production hosts only (www.archeloop.com, archeloop.com);
 * - "harness": localhost / 127.0.0.1 with the harness opt-in flag (local
 *              testing; requests intercepted by the harness);
 * - "blocked": every other host - Vercel previews, *.vercel.app aliases,
 *              any other domain - with no override. The banner still works;
 *              no Google script is loaded and nothing is sent.
 */
export function measurementMode(): MeasurementMode {
  if (typeof window === "undefined" || !GOOGLE_TRACKING_ENABLED) return "blocked";
  const host = window.location.hostname;
  if (isProductionHost(host)) return "live";
  if (!LOCAL_HOSTS.has(host)) return "blocked";
  try {
    if (window.localStorage.getItem(MEASUREMENT_HARNESS_KEY) === "intercepted") return "harness";
  } catch {
    // storage unavailable
  }
  return "blocked";
}

const STORAGE_KEY = "archeloop-consent-v2";
const LEGACY_STORAGE_KEY = "archeloop-cookie-consent";
const CHANGE_EVENT = "archeloop:consent-change";
export const OPEN_SETTINGS_EVENT = "archeloop:open-cookie-settings";

export type ConsentChoice = { analytics: boolean; ads: boolean };

export type ConsentState = ConsentChoice & {
  /** True once the visitor has made a choice in the current banner. */
  decided: boolean;
};

const UNDECIDED: ConsentState = { analytics: false, ads: false, decided: false };

type GtagFn = (...args: unknown[]) => void;

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: GtagFn;
  }
}

// Must match the inline defaults in app/layout.tsx.
const CONSENT_DEFAULTS = {
  analytics_storage: "denied",
  ad_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
  functionality_storage: "denied",
  personalization_storage: "denied",
  security_storage: "granted",
};

export function gtag(...args: unknown[]) {
  if (typeof window === "undefined") return;
  const w = window as Window & { __archeloopConsentDefault?: boolean };
  w.dataLayer = w.dataLayer || [];
  if (typeof w.gtag !== "function") {
    w.gtag = function () {
      // gtag must push the arguments object, not an array.
      // eslint-disable-next-line prefer-rest-params
      w.dataLayer!.push(arguments);
    };
  }
  // Guarantee denied defaults are queued before any other command, even if
  // this runs before the inline script in app/layout.tsx.
  if (!w.__archeloopConsentDefault) {
    w.__archeloopConsentDefault = true;
    w.gtag("consent", "default", CONSENT_DEFAULTS);
    w.gtag("set", "ads_data_redaction", true);
  }
  w.gtag(...args);
}

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable - the choice applies to this page view only.
  }
}

let cachedRaw: string | null | undefined;
let cachedLegacy: string | null | undefined;
let cachedState: ConsentState = UNDECIDED;
let memoryState: ConsentState | null = null;

export function readConsent(): ConsentState {
  if (typeof window === "undefined") return UNDECIDED;

  const raw = safeGet(STORAGE_KEY);
  const legacy = safeGet(LEGACY_STORAGE_KEY);

  if (raw === null && legacy === null && memoryState) return memoryState;
  if (raw === cachedRaw && legacy === cachedLegacy) return cachedState;

  cachedRaw = raw;
  cachedLegacy = legacy;
  cachedState = parseConsent(raw, legacy);
  return cachedState;
}

function parseConsent(raw: string | null, legacy: string | null): ConsentState {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<ConsentChoice>;
      return {
        analytics: parsed.analytics === true,
        ads: parsed.ads === true,
        decided: true,
      };
    } catch {
      return UNDECIDED;
    }
  }

  // Earlier banner only covered Google Analytics. Keep that choice, but ask
  // again because advertising measurement is a new purpose.
  if (legacy === "accepted") return { analytics: true, ads: false, decided: false };
  if (legacy === "rejected") return { analytics: false, ads: false, decided: true };

  return UNDECIDED;
}

export function subscribeConsent(callback: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

export function getServerConsent(): ConsentState {
  return UNDECIDED;
}

export function toConsentMode(choice: ConsentChoice) {
  return {
    analytics_storage: choice.analytics ? "granted" : "denied",
    ad_storage: choice.ads ? "granted" : "denied",
    ad_user_data: choice.ads ? "granted" : "denied",
    // Never granted: no remarketing or personalised advertising.
    ad_personalization: "denied",
  };
}

const GA_COOKIE_PATTERN = /^(_ga|_ga_.+|_gid|_gat.*)$/;
const ADS_COOKIE_PATTERN = /^(_gcl_.+|_gac_.+)$/;

/** Removes first-party Google cookies for purposes that are not consented. */
export function removeGoogleCookies(choice: ConsentChoice) {
  if (typeof document === "undefined") return;

  const names = document.cookie
    .split(";")
    .map((part) => part.split("=")[0].trim())
    .filter(Boolean);

  const toRemove = names.filter(
    (name) =>
      (!choice.analytics && GA_COOKIE_PATTERN.test(name)) ||
      (!choice.ads && ADS_COOKIE_PATTERN.test(name))
  );

  if (!toRemove.length) return;

  // Google sets cookies on the registrable domain (e.g. .archeloop.com), so
  // expire them on every parent domain of the current host.
  const parts = window.location.hostname.split(".");
  const domains: (string | null)[] = [null];
  for (let i = 0; i < parts.length - 1; i++) {
    const domain = parts.slice(i).join(".");
    domains.push(domain, `.${domain}`);
  }

  for (const name of toRemove) {
    for (const domain of domains) {
      document.cookie =
        `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/` +
        (domain ? `; domain=${domain}` : "");
    }
  }
}

function disableGoogleDestinations(choice: ConsentChoice) {
  const w = window as unknown as Record<string, unknown>;
  if (!choice.analytics) w[`ga-disable-${GA_MEASUREMENT_ID}`] = true;
  if (!choice.ads) w[`ga-disable-${GOOGLE_ADS_ID}`] = true;
}

/**
 * Saves the visitor's choice. If a previously granted purpose is withdrawn,
 * Consent Mode is updated to denied, the destinations are disabled, the
 * related cookies are removed and the page reloads so no Google script
 * remains running.
 */
export function saveConsent(choice: ConsentChoice) {
  const previous = readConsent();
  const next: ConsentState = { ...choice, decided: true };

  memoryState = next;
  safeSet(STORAGE_KEY, JSON.stringify({ analytics: choice.analytics, ads: choice.ads }));

  const withdrawn =
    (previous.analytics && !choice.analytics) || (previous.ads && !choice.ads);

  // Drops pending purchases once no measurement purpose remains; keeps the
  // short-lived "already sent" records (they only prevent duplicates).
  onConsentChanged(choice);

  if (withdrawn) {
    gtag("consent", "update", toConsentMode(choice));
    disableGoogleDestinations(choice);
    removeGoogleCookies(choice);
    window.location.reload();
    return;
  }

  removeGoogleCookies(choice);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function openCookieSettings() {
  window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT));
}

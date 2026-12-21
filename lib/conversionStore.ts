"use client";

// Local record of Stripe Checkout Sessions awaiting / after purchase
// measurement. Stored in localStorage under one key:
//
//   pending: sessions returned from Stripe, waiting to be verified and sent.
//            Only created with analytics or advertising consent.
//   sent:    sessions already dispatched, per destination, so the same
//            purchase is never sent twice to that destination.
//
// Every entry expires after 48 hours: the verification endpoint refuses
// sessions older than 24 hours, so nothing older can ever be sent and there
// is no reason to keep it.

import { isCheckoutSessionId } from "./analyticsPrivacy";

export const CONVERSION_STORE_KEY = "archeloop-pending-conversions";
export const CONVERSION_STORE_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export type Destination = "analytics" | "ads";

type Entry = { id: string; at: number };

type Store = {
  pending: Entry[];
  sent: Record<Destination, Entry[]>;
};

const MAX_ENTRIES = 25;

function emptyStore(): Store {
  return { pending: [], sent: { analytics: [], ads: [] } };
}

function cleanEntries(value: unknown, now: number): Entry[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (e): e is Entry =>
        !!e &&
        typeof e === "object" &&
        isCheckoutSessionId((e as Entry).id) &&
        typeof (e as Entry).at === "number" &&
        now - (e as Entry).at < CONVERSION_STORE_MAX_AGE_MS &&
        (e as Entry).at <= now + 60_000
    )
    .slice(-MAX_ENTRIES);
}

// In-memory fallback for this page view if localStorage is unavailable.
let memoryStore: Store | null = null;

function read(): Store {
  const now = Date.now();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(CONVERSION_STORE_KEY);
  } catch {
    return memoryStore ?? emptyStore();
  }
  if (!raw) return memoryStore ?? emptyStore();
  try {
    const parsed = JSON.parse(raw) as Partial<Store> & { sent?: Partial<Store["sent"]> };
    return {
      pending: cleanEntries(parsed.pending, now),
      sent: {
        analytics: cleanEntries(parsed.sent?.analytics, now),
        ads: cleanEntries(parsed.sent?.ads, now),
      },
    };
  } catch {
    return emptyStore();
  }
}

function write(store: Store) {
  const isEmpty =
    !store.pending.length && !store.sent.analytics.length && !store.sent.ads.length;
  try {
    if (isEmpty) window.localStorage.removeItem(CONVERSION_STORE_KEY);
    else window.localStorage.setItem(CONVERSION_STORE_KEY, JSON.stringify(store));
    memoryStore = null;
  } catch {
    memoryStore = isEmpty ? null : store;
  }
}

/** Rewrites the store, dropping expired entries. */
export function pruneConversionStore() {
  write(read());
}

export function queuePending(sessionId: string) {
  if (!isCheckoutSessionId(sessionId)) return;
  const store = read();
  if (!store.pending.some((e) => e.id === sessionId)) {
    store.pending.push({ id: sessionId, at: Date.now() });
  }
  write(store);
}

export function pendingIds(): string[] {
  return read().pending.map((e) => e.id);
}

export function settlePending(sessionId: string) {
  const store = read();
  store.pending = store.pending.filter((e) => e.id !== sessionId);
  write(store);
}

export function isDispatched(sessionId: string, destination: Destination): boolean {
  return read().sent[destination].some((e) => e.id === sessionId);
}

export function markDispatched(sessionId: string, destination: Destination) {
  const store = read();
  if (!store.sent[destination].some((e) => e.id === sessionId)) {
    store.sent[destination].push({ id: sessionId, at: Date.now() });
  }
  write(store);
}

/**
 * Called when consent changes. Pending purchases are dropped once no
 * measurement purpose remains. "Sent" records are kept until they expire
 * (48h): they only ever prevent a duplicate, never cause a send.
 */
export function onConsentChanged(choice: { analytics: boolean; ads: boolean }) {
  const store = read();
  if (!choice.analytics && !choice.ads) store.pending = [];
  write(store);
}

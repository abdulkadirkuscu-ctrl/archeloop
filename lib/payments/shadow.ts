// Shadow evaluation: what today's access rule grants versus what the new
// ledger would grant, for one user. Reports differences only; it never
// changes access. Run over every user (read-only) before enforcement is
// proposed; every mismatch must be explained or fixed first.

export type LegacyOrderRow = { product: string; status: string };
export type LedgerEntitlementRow = {
  kind: string;
  status: string;
  ends_at: string | null;
  grace_until?: string | null;
};

// Must stay identical to the rule in app/api/checkout/access/route.ts.
const LEGACY_ACCESS_STATUSES = new Set(["paid", "private_access", "founding_access"]);

export function legacyAccess(orders: LegacyOrderRow[]) {
  const valid = orders.filter((o) => LEGACY_ACCESS_STATUSES.has(o.status));
  return {
    report: valid.some((o) => o.product === "report" || o.product === "bundle"),
    integration: valid.some((o) => o.product === "integration" || o.product === "bundle"),
  };
}

function live(e: LedgerEntitlementRow, now: Date): boolean {
  if (e.status === "active") return e.ends_at === null || Date.parse(e.ends_at) > now.getTime();
  if (e.status === "grace") return e.grace_until != null && Date.parse(e.grace_until) > now.getTime();
  return false;
}

export function ledgerAccess(entitlements: LedgerEntitlementRow[], now: Date) {
  const valid = entitlements.filter((e) => live(e, now));
  return {
    report: valid.some((e) => ["report_online", "report_licence", "legacy_report"].includes(e.kind)),
    integration: valid.some((e) => ["integration", "legacy_integration"].includes(e.kind)),
  };
}

export type ShadowMismatch = {
  area: "report" | "integration";
  legacy: boolean;
  ledger: boolean;
  // "would_lose" = enforcing the ledger would REMOVE access a customer has
  // today: every one of these needs a reviewed reason before enforcement.
  kind: "would_lose" | "would_gain";
};

export function compareAccess(orders: LegacyOrderRow[], entitlements: LedgerEntitlementRow[], now: Date): ShadowMismatch[] {
  const a = legacyAccess(orders);
  const b = ledgerAccess(entitlements, now);
  const out: ShadowMismatch[] = [];
  for (const area of ["report", "integration"] as const) {
    if (a[area] !== b[area]) out.push({ area, legacy: a[area], ledger: b[area], kind: a[area] ? "would_lose" : "would_gain" });
  }
  return out;
}

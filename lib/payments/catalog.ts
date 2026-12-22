// Server-side product catalogue used to VERIFY completed payments.
//
// It must match the prices the checkout route charges
// (app/api/checkout/route.ts). The checkout route is deliberately not
// changed to import this file yet, so the FOUNDING50 hotfix (PR #1) merges
// without conflict; unifying the two is a small follow-up.

export type ProductKey = "report" | "integration" | "bundle";

export type CatalogEntry = {
  amount: number; // minor units (pence)
  mode: "payment" | "subscription";
  grants: Array<"report" | "integration">;
};

export const CURRENCY = "gbp";

export const CATALOG: Record<ProductKey, CatalogEntry> = {
  report: { amount: 1900, mode: "payment", grants: ["report"] },
  integration: { amount: 1500, mode: "subscription", grants: ["integration"] },
  bundle: { amount: 2900, mode: "payment", grants: ["report", "integration"] },
};

export function isProductKey(value: unknown): value is ProductKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CATALOG, value);
}

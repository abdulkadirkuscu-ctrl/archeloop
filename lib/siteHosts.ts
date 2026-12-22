// Production host names, shared by server-side safeguards (for example the
// Stripe webhook test-mode gate). Pure, no dependencies.
//
// Everything else - Vercel previews, *.vercel.app aliases of production
// deployments, localhost - is treated as non-production.

const PRODUCTION_HOSTS = new Set(["www.archeloop.com", "archeloop.com"]);

export function isProductionHost(hostname: string): boolean {
  return PRODUCTION_HOSTS.has(hostname.toLowerCase());
}

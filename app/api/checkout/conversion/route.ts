import { NextResponse } from "next/server";
import Stripe from "stripe";
import { createSupabaseServerClient } from "../../../../lib/supabaseServerClient";
import { isCheckoutSessionId } from "../../../../lib/analyticsPrivacy";
import { evaluateCheckoutSession } from "../../../../lib/checkoutConversion";

// Read-only verification of a completed Stripe Checkout Session for Google
// Ads conversion tracking. Writes nothing; does not touch orders or the
// webhook. Returns only the minimum needed for the conversion event.

export const dynamic = "force-dynamic";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
};

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function POST(req: Request) {
  let sessionId: unknown;

  try {
    const body = await req.json();
    sessionId = body?.sessionId;
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }

  if (!isCheckoutSessionId(sessionId)) {
    return reply({ error: "invalid_request" }, 400);
  }

  const supabaseAuth = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabaseAuth.auth.getUser();

  if (!user) {
    // Retryable: the auth session may not be available yet.
    return reply({ error: "unauthenticated" }, 401);
  }

  let session: Stripe.Checkout.Session;

  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    if ((error as { code?: string })?.code === "resource_missing") {
      return reply({ error: "not_found" }, 404);
    }
    // Retryable: Stripe/network failure.
    return reply({ error: "temporarily_unavailable" }, 503);
  }

  const decision = evaluateCheckoutSession(
    {
      id: session.id,
      status: session.status,
      payment_status: session.payment_status,
      mode: session.mode,
      amount_total: session.amount_total,
      currency: session.currency,
      created: session.created,
      metadata: session.metadata,
      livemode: session.livemode,
    },
    user.id,
    Math.floor(Date.now() / 1000)
  );

  if (!decision.ok) {
    return reply({ error: decision.reason }, decision.status);
  }

  return reply(decision.payload, 200);
}

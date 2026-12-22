import { NextResponse } from "next/server";
import Stripe from "stripe";
import { supabaseServer } from "../../../lib/supabaseServer";
import {
  decideWebhookEvent,
  webhookModeEnvFromProcess,
} from "../../../lib/stripeWebhookMode";
import { ledgerModeFromProcess, processStripeEvent } from "../../../lib/payments/processor";
import {
  supabaseLedgerStore,
  supabaseLegacyStore,
  supabaseReviewStore,
} from "../../../lib/payments/supabaseStore";
import { consoleLog } from "../../../lib/payments/store";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "Missing Stripe signature" }, { status: 400 });
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!
    );
  } catch {
    return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
  }

  // Test-mode events never write to a production database; they are only
  // processed in an explicitly configured isolated test environment
  // (see lib/stripeWebhookMode.ts). Unverifiable mode fails closed.
  const mode = decideWebhookEvent(event, webhookModeEnvFromProcess());

  if (mode.action === "reject") {
    console.warn(`Stripe webhook rejected: ${mode.reason} (${event.type} ${event.id})`);
    return NextResponse.json({ error: "Unverifiable payment mode" }, { status: 400 });
  }

  if (mode.action === "ignore") {
    console.warn(`Stripe webhook ignored: ${mode.reason} (${event.type} ${event.id})`);
    return NextResponse.json({ received: true, ignored: mode.reason });
  }

  // Payment verification, de-duplication and (in shadow mode only) the new
  // entitlement ledger: see lib/payments/processor.ts. Access checks still
  // read archeloop_orders exactly as before.
  const shadow = ledgerModeFromProcess() === "shadow";
  const result = await processStripeEvent(event, {
    legacy: supabaseLegacyStore(supabaseServer),
    reviews: supabaseReviewStore(supabaseServer),
    ledger: shadow ? supabaseLedgerStore(supabaseServer) : null,
    stripe: shadow
      ? { retrieveSubscription: (id) => stripe.subscriptions.retrieve(id) }
      : null,
    now: () => new Date(),
    log: consoleLog,
  });

  return NextResponse.json(result.body, { status: result.status });
}

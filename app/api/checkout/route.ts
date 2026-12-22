import { NextResponse } from "next/server";
import Stripe from "stripe";
import { supabaseServer } from "../../../lib/supabaseServer";
import { createSupabaseServerClient } from "../../../lib/supabaseServerClient";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

// Promotional / private access codes are retired: no code is accepted.
// Existing orders created by earlier codes are untouched and keep their
// access. A request carrying any code is refused before any Stripe session
// is created, so a customer who entered a code is never sent to a
// full-price payment they did not expect.
const PROMO_CODE_UNAVAILABLE =
  "This promotional code is no longer available. Please clear the promo code field to continue at the standard price.";

const products = {
  report: {
    name: "Find My Loop",
    amount: 1900,
    mode: "payment" as const,
  },
  integration: {
    name: "ArcheLoop Integration",
    amount: 1500,
    mode: "subscription" as const,
  },
  bundle: {
    name: "Report + First Month Integration",
    amount: 2900,
    mode: "payment" as const,
  },
};

export async function POST(req: Request) {
  try {
    const body = await req.json();

    const product = body.product as keyof typeof products;
    const email = body.email || null;
    const accessCode =
      typeof body.accessCode === "string" ? body.accessCode.trim() : "";

    if (!product || !products[product]) {
      return NextResponse.json(
        { error: "Valid product is required." },
        { status: 400 }
      );
    }

    if (accessCode || (body.accessCode != null && typeof body.accessCode !== "string")) {
      return NextResponse.json(
        { error: PROMO_CODE_UNAVAILABLE, code: "promo_code_unavailable" },
        { status: 400 }
      );
    }

    let user = null;

    if (body.accessToken) {
      const {
        data: { user: tokenUser },
      } = await supabaseServer.auth.getUser(body.accessToken);

      user = tokenUser;
    }

    if (!user) {
      const supabaseAuth = await createSupabaseServerClient();

      const {
        data: { user: cookieUser },
      } = await supabaseAuth.auth.getUser();

      user = cookieUser;
    }

    if (!user) {
      return NextResponse.json(
        { error: "Please log in before checkout." },
        { status: 401 }
      );
    }

    const selected = products[product];

    const session = await stripe.checkout.sessions.create({
      mode: selected.mode,
      customer_email: user.email || email || undefined,
      line_items: [
        {
          price_data: {
            currency: "gbp",
            product_data: {
              name: selected.name,
            },
            unit_amount: selected.amount,
            ...(selected.mode === "subscription"
              ? { recurring: { interval: "month" as const } }
              : {}),
          },
          quantity: 1,
        },
      ],
      success_url: `${process.env.NEXT_PUBLIC_SITE_URL}/account?checkout=success`,
      cancel_url: `${process.env.NEXT_PUBLIC_SITE_URL}/checkout?checkout=cancelled`,
      metadata: {
        user_id: user.id,
        product,
      },
    });

    return NextResponse.json({
      success: true,
      url: session.url,
    });
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
}
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  const signature = req.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!signature || !webhookSecret) {
    return NextResponse.json(
      { error: "Missing Stripe signature or webhook secret" },
      { status: 400 }
    );
  }

  const body = await req.text();
  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid signature";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    const basketId = session.metadata?.basketId;
    const payerName = session.metadata?.payerName || "Guest";

    if (basketId && session.payment_status === "paid") {
      const supabase = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { autoRefreshToken: false, persistSession: false } }
      );

      const { error } = await supabase
        .from("baskets")
        .update({
          status: "fulfilled",
          fulfillment_status: "funded_awaiting_order",
          funded_by: payerName,
        })
        .eq("id", basketId)
        .in("status", ["open", "awaiting_payment", "partially_funded"]);

      if (error) {
        console.error("Failed to update paid basket from Stripe webhook:", error);
        return NextResponse.json({ error: "Could not update paid basket" }, { status: 500 });
      }
    }
  }

  return NextResponse.json({ received: true });
}
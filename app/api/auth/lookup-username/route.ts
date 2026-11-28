import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

export async function POST(request: Request) {
  try {
    const { identifier } = await request.json();
    const cleaned = String(identifier || "")
      .replace(/^🛒\s*/u, "")
      .trim();

    if (!cleaned) {
      return NextResponse.json({ error: "Username or email is required." }, { status: 400 });
    }

    // If the user typed an email directly, return it as-is
    if (cleaned.includes("@")) {
      return NextResponse.json({ email: cleaned });
    }

    // Look up the user ID by username (case-insensitive)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .ilike("username", cleaned)
      .maybeSingle();

if (profileError || !profile) {
  console.error("Profile lookup error:", profileError, "cleaned:", cleaned);
  return NextResponse.json({ error: "Invalid login credentials." }, { status: 401 });
}

    // Fetch the matching email from auth.users
    const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(profile.id);

    if (userError) {
      console.error("Lookup error:", userError.message);
      return NextResponse.json({ error: "Invalid login credentials." }, { status: 401 });
    }

    if (!userData?.user?.email) {
      return NextResponse.json({ error: "Invalid login credentials." }, { status: 401 });
    }

    return NextResponse.json({ email: userData.user.email });
  } catch {
    return NextResponse.json({ error: "Unable to process login request." }, { status: 500 });
  }
}

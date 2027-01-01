import { NextResponse } from "next/server";
import { cachedPublicDescriptions } from "@/features/reports/queries";
import { publicDetails } from "@/server/env";
import { safeRoute } from "@/server/http/safe-route";

export const dynamic = "force-dynamic";

// The texts for the cards on the public map. They are not in the page, because search engines may
// list the page, and nobody has read these yet (see next.config.mjs). The same 15 second answer for
// everyone, so it needs no limit per visitor.
async function handleGet() {
  if (!publicDetails()) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await cachedPublicDescriptions(), { headers: { "Cache-Control": "no-store" } });
}

export const GET = safeRoute(handleGet);

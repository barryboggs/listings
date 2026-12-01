import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { getGoogleBpStatus } from "@/lib/google-bp";
import { refreshLocationsCache } from "@/lib/locations-cache";
import { initDatabase, logActivity, hasPostgres } from "@/lib/db";

// The full Google walk is a few dozen sequential requests (~15s for a few
// thousand shops) and grows with shop count. Give it plenty of headroom.
export const maxDuration = 300;

/**
 * GET|POST /api/locations/refresh
 *
 * Repopulates lm_locations from Google Business Profile. This is the only
 * thing that pays the pagination cost; every read path serves from the cache.
 *
 * Auth (either is accepted, matching the other crons):
 *   - Vercel Cron: `Authorization: Bearer <CRON_SECRET>`
 *   - Admin or manager: signed-in session cookie (the "Refresh now" link)
 *
 * Scheduled every 2 hours via vercel.json.
 *
 * Response: { ranAt, fetched, accounts, stored, removed, pruned, durationMs,
 *             existingBefore }
 * `pruned: false` means the truncation guard fired — Google returned far
 * fewer locations than are cached, so stale rows were left alone.
 */

function isAuthorized(request, user) {
  if (user && ["admin", "manager"].includes(user.role)) return true;
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const secret = process.env.CRON_SECRET;
  return !!(secret && match && match[1] === secret);
}

async function runRefresh(request) {
  let user = null;
  const token = request.cookies.get("auth-token")?.value;
  if (token) {
    try { user = await verifyToken(token); } catch {}
  }
  if (!isAuthorized(request, user)) {
    return NextResponse.json(
      { error: "Unauthorized — needs admin/manager auth cookie or CRON_SECRET bearer" },
      { status: 401 }
    );
  }

  if (!hasPostgres()) {
    return NextResponse.json({ error: "No Postgres configured — the locations cache needs a database" }, { status: 412 });
  }

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials") {
    return NextResponse.json({ error: "GOOGLE_BP_CLIENT_ID / GOOGLE_BP_CLIENT_SECRET not configured — nothing to sync from" }, { status: 412 });
  }
  if (gbp.state === "not_connected") {
    return NextResponse.json({ error: "Google account not connected — connect it on the Admin page first" }, { status: 412 });
  }

  await initDatabase();

  try {
    const result = await refreshLocationsCache();

    logActivity({
      user: user?.name || "cron",
      action: "Refreshed locations cache",
      location: "",
      brand: "system",
      details: `fetched:${result.fetched} from ${result.accounts} account(s) stored:${result.stored} removed:${result.removed} pruned:${result.pruned} in ${Math.round(result.durationMs / 1000)}s`,
    }).catch(() => {});

    return NextResponse.json({ ranAt: new Date().toISOString(), ...result });
  } catch (error) {
    console.error("locations refresh error:", error.message);
    return NextResponse.json({ error: error.message, ranAt: new Date().toISOString() }, { status: 502 });
  }
}

export async function GET(request) {
  return runRefresh(request);
}

export async function POST(request) {
  return runRefresh(request);
}

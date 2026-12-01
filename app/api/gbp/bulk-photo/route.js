import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { createLocationMedia, getGoogleBpStatus } from "@/lib/google-bp";
import {
  getShopNumbers,
  recordGbpPhotoPush,
  resolveGbpPhotoPush,
  getGbpPhotoPushes,
  initDatabase,
  logActivity,
} from "@/lib/db";

export const maxDuration = 90;
const TIME_BUDGET_MS = 60_000;
const PER_SHOP_DELAY_MS = 250;
const MAX_PER_CALL = 50;

// Google's MediaItem.locationAssociation.category values we expose.
const PHOTO_CATEGORIES = ["ADDITIONAL", "COVER", "PROFILE", "EXTERIOR", "INTERIOR", "TEAMS", "AT_WORK", "PRODUCT"];

/**
 * POST /api/gbp/bulk-photo
 *
 * Pushes one image to every selected shop's Google Business Profile via the
 * v4 media endpoint. Google fetches `sourceUrl` itself (it must be public —
 * Vercel Blob URLs are), so there is no byte handling here.
 *
 * Body:
 *   { brand, sourceUrl, category?: "ADDITIONAL" | "COVER" | …, description?,
 *     shopIds?: string[] }   // omitted → every mapped shop in the brand
 *
 * Shops without a GBP mapping (gbp_location_id + gbp_account_id) are
 * reported as "skipped" — run Sync GBP mappings on the Admin page.
 *
 * Processes ≤50 shops per call and stops at a 60s budget, returning
 * `remainingShopIds` for the client to re-queue. Each attempt is recorded
 * in lm_gbp_photo_pushes (PENDING → SUCCESS|FAILED) for the history panel.
 *
 * Response:
 *   { success, total, succeeded, failed, skipped, errors: [{ shopId, error }],
 *     remainingShopIds }
 */
export async function POST(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!["admin", "manager"].includes(user.role)) {
    return NextResponse.json({ error: "Admin or manager access required" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const { brand, sourceUrl, description, shopIds } = body;
  const category = PHOTO_CATEGORIES.includes(body.category) ? body.category : "ADDITIONAL";

  if (!brand) return NextResponse.json({ error: "brand is required" }, { status: 400 });
  if (!sourceUrl || !/^https?:\/\//i.test(String(sourceUrl))) {
    return NextResponse.json({ error: "sourceUrl must be a public http(s) URL" }, { status: 400 });
  }

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials" || gbp.state === "not_connected") {
    return NextResponse.json({ error: `Google Business Profile not ready: ${gbp.state}` }, { status: 412 });
  }

  await initDatabase();

  const allShops = await getShopNumbers();
  const brandShops = allShops.filter((s) => s.brand === brand);
  const shopIdSet = Array.isArray(shopIds) && shopIds.length > 0 ? new Set(shopIds.map(String)) : null;
  const eligible = brandShops.filter((s) => !shopIdSet || shopIdSet.has(String(s.shop_id)));
  const targets = eligible.filter((s) => s.gbp_location_id && s.gbp_account_id);
  const skipped = eligible.length - targets.length;

  if (targets.length === 0) {
    return NextResponse.json({
      success: false,
      error: skipped > 0
        ? `No shops with a GBP mapping. ${skipped} shops were selected but lack gbp_location_id — run Sync GBP mappings on the Admin page.`
        : "No matching shops",
      total: 0, succeeded: 0, failed: 0, skipped, errors: [], remainingShopIds: [],
    }, { status: 400 });
  }

  const processing = targets.slice(0, MAX_PER_CALL);
  const remainingShopIds = targets.slice(MAX_PER_CALL).map((s) => s.shop_id);

  const startedAt = Date.now();
  let succeeded = 0;
  let failed = 0;
  const errors = [];

  for (let i = 0; i < processing.length; i++) {
    const shop = processing[i];

    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      for (const s of processing.slice(i)) remainingShopIds.unshift(s.shop_id);
      break;
    }

    let pushId = null;
    try {
      pushId = await recordGbpPhotoPush({
        shopId: shop.shop_id,
        brand: shop.brand,
        gbpAccountId: shop.gbp_account_id,
        gbpLocationId: shop.gbp_location_id,
        sourceUrl,
        category,
        pushedBy: user.name,
      });

      const media = await createLocationMedia({
        gbpAccountId: shop.gbp_account_id,
        gbpLocationId: shop.gbp_location_id,
        sourceUrl,
        category,
        description,
      });

      await resolveGbpPhotoPush(pushId, {
        success: true,
        mediaResourceName: media?.name || null,
        googleUrl: media?.googleUrl || media?.thumbnailUrl || null,
      });
      succeeded++;
    } catch (error) {
      failed++;
      const message = error.message || String(error);
      if (pushId) await resolveGbpPhotoPush(pushId, { success: false, errorMessage: message });
      if (errors.length < 50) errors.push({ shopId: shop.shop_id, error: message });
    }

    if (i < processing.length - 1) {
      await new Promise((r) => setTimeout(r, PER_SHOP_DELAY_MS));
    }
  }

  logActivity({
    user: user.name,
    action: "Bulk photo push",
    location: `${succeeded + failed} shops`,
    brand,
    details: `category:${category} succeeded:${succeeded} failed:${failed} skipped:${skipped}${remainingShopIds.length ? ` deferred:${remainingShopIds.length}` : ""}`,
  }).catch(() => {});

  return NextResponse.json({
    success: failed === 0,
    total: succeeded + failed,
    succeeded,
    failed,
    skipped,
    errors,
    remainingShopIds,
  });
}

/**
 * GET /api/gbp/bulk-photo?brand=foo&state=SUCCESS&sourceUrl=…&limit=100
 *
 * History rows from lm_gbp_photo_pushes for the page's panel and skip-mode.
 */
export async function GET(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(request.url);
  const brand = url.searchParams.get("brand") || null;
  const state = url.searchParams.get("state") || null;
  const sourceUrl = url.searchParams.get("sourceUrl") || null;
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10) || 100, 5000);

  const rows = await getGbpPhotoPushes({ brand, state, sourceUrl, limit });
  return NextResponse.json({ rows, count: rows.length });
}

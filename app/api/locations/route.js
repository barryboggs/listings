import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { detectBrand } from "@/lib/brands";
import { getGoogleBpStatus, listAllGbpLocations } from "@/lib/google-bp";
import { appLocationFromGbp, LOCATION_READ_MASK } from "@/lib/gbp-locations";
import { LOCATIONS as DEMO_LOCATIONS, getBrandConfig } from "@/lib/data";
import {
  getShopNumberMap,
  getCachedLocations,
  getCachedLocationsSummary,
  getLocationsCacheMeta,
} from "@/lib/db";

// Only the cache-miss path walks the Google API, but when it does it needs
// the same headroom as the refresh route.
export const maxDuration = 300;

/**
 * GET /api/locations
 *
 * Reads from the lm_locations cache (see lib/locations-cache.js). The live
 * Google walk is ~15s for a few thousand shops, so it only happens when the
 * cache is empty — otherwise this is one indexed query.
 *
 * Query params:
 *   (none)        → every location the user can see. This is what the health,
 *                   shops and admin pages rely on.
 *   ?brand=a,b    → scope to those brands (indexed lookup).
 *   ?summary=1    → brand counts + status distribution only, no `locations`
 *                   array, for the dashboard's first paint.
 *
 * `source` tells the UI where the data came from: "cache", "google", "demo"
 * (no Google credentials configured), "not_connected" (credentials set but
 * no admin has connected a Google account yet) or "error". Cached responses
 * carry `cachedAt`.
 */
export async function GET(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(request.url);
  const wantSummary = url.searchParams.get("summary") === "1";
  const brandParam = (url.searchParams.get("brand") || "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);

  const hasAllAccess = user.brands.includes("*");
  const canSee = (brandId) => hasAllAccess || user.brands.includes(brandId);

  // Requested brands intersected with what this user is allowed to see. An
  // explicit filter the user has no access to must not fall through to "all".
  const requestedBrands = brandParam.filter(canSee);
  const brandFilterBlocked = brandParam.length > 0 && requestedBrands.length === 0;

  let shopMap = { byGbpLocationId: new Map(), byShopId: new Map(), all: [] };
  try {
    shopMap = await getShopNumberMap();
  } catch {}

  const gbp = await getGoogleBpStatus();

  if (gbp.state === "no_credentials") {
    return NextResponse.json(demoPayload(user, shopMap, {
      message: "Using demo data — set GOOGLE_BP_CLIENT_ID and GOOGLE_BP_CLIENT_SECRET to connect Google Business Profile",
    }));
  }

  // --- Summary mode: counts straight out of SQL, no rows transferred ------
  if (wantSummary) {
    try {
      const summary = await getCachedLocationsSummary();
      if (summary && summary.length > 0) {
        const meta = await getLocationsCacheMeta();
        const visible = summary.filter((s) => canSee(s.brand));
        const brands = visible
          .map((s) => {
            const config = getBrandConfig(s.brand || "unknown");
            return { id: config.id, name: config.name, color: config.color, locationCount: s.count };
          })
          .sort((a, b) => b.locationCount - a.locationCount);
        const statusCounts = visible.reduce(
          (acc, s) => ({
            total: acc.total + s.count,
            healthy: acc.healthy + s.healthy,
            withIssues: acc.withIssues + s.withIssues,
            tempClosed: acc.tempClosed + s.tempClosed,
          }),
          { total: 0, healthy: 0, withIssues: 0, tempClosed: 0 }
        );
        return NextResponse.json({ summary: true, brands, statusCounts, source: "cache", cachedAt: meta.lastSyncedAt });
      }
    } catch (error) {
      console.error("locations summary error:", error.message);
    }
    // Cache not populated yet — fall through so the live path can answer.
  }

  // --- Cached read --------------------------------------------------------
  try {
    const meta = await getLocationsCacheMeta();
    if (meta.available && meta.count > 0) {
      if (brandFilterBlocked) {
        return NextResponse.json({ locations: [], brands: [], source: "cache", cachedAt: meta.lastSyncedAt });
      }
      // No explicit filter: scope to the user's own brands so a restricted
      // user never pulls rows they can't see out of the database.
      const scope = requestedBrands.length > 0 ? requestedBrands : hasAllAccess ? null : user.brands;

      const payloads = await getCachedLocations({ brands: scope });
      const locations = payloads.map(toAppLocation).filter((loc) => canSee(loc.brand));
      mergeShopNumbers(locations, shopMap);

      return NextResponse.json({
        locations,
        brands: deriveBrands(locations),
        source: "cache",
        cachedAt: meta.lastSyncedAt,
        total: locations.length,
      });
    }
  } catch (error) {
    console.error("locations cache read error:", error.message);
    // Fall through to live.
  }

  // --- Live fetch (cache empty, or cache read failed) ---------------------
  if (gbp.state === "not_connected") {
    return NextResponse.json({
      locations: [],
      brands: [],
      statusCounts: { total: 0, healthy: 0, withIssues: 0, tempClosed: 0 },
      source: "not_connected",
      message: "Google Business Profile is not connected yet — an admin needs to click Connect Google on the Admin page, then Refresh now.",
    });
  }

  try {
    const entries = await listAllGbpLocations({ readMask: LOCATION_READ_MASK });
    const all = entries.map(({ accountName, location }) => toAppLocation({ ...location, _accountName: accountName }));
    mergeShopNumbers(all, shopMap);

    let filtered = all.filter((loc) => canSee(loc.brand));
    if (brandFilterBlocked) filtered = [];
    else if (requestedBrands.length > 0) filtered = filtered.filter((loc) => requestedBrands.includes(loc.brand));

    const brands = deriveBrands(filtered);
    if (wantSummary) {
      return NextResponse.json({ summary: true, brands, statusCounts: countStatuses(filtered), source: "google", cachedAt: null });
    }
    return NextResponse.json({ locations: filtered, brands, source: "google", total: all.length, cachedAt: null });
  } catch (error) {
    console.error("Google Business Profile error:", error.message);
    return NextResponse.json({
      locations: [],
      brands: [],
      statusCounts: { total: 0, healthy: 0, withIssues: 0, tempClosed: 0 },
      source: "error",
      error: error.message,
      message: `Google Business Profile request failed: ${error.message}`,
    });
  }
}

/** Raw Google payload → app shape, with brand derived. */
function toAppLocation(payload) {
  const app = appLocationFromGbp(payload, payload._accountName || null);
  app.brand = detectBrand(app);
  return app;
}

/**
 * Demo-mode response, used only when no Google credentials are configured.
 * The UI treats this fallback as load-bearing (see CLAUDE.md).
 */
function demoPayload(user, shopMap, extra = {}) {
  const filtered = DEMO_LOCATIONS.filter((loc) => user.brands.includes("*") || user.brands.includes(loc.brand))
    .map((loc) => ({ ...loc, gbpName: `locations/${loc.id}`, issues: [], holidayHours: [], categories: [], categoryIds: [] }));
  mergeShopNumbers(filtered, shopMap);
  return {
    locations: filtered,
    brands: deriveBrands(filtered),
    statusCounts: countStatuses(filtered),
    source: "demo",
    ...extra,
  };
}

/** Status distribution over app-shape locations. Buckets can overlap. */
function countStatuses(locations) {
  return locations.reduce(
    (acc, loc) => {
      const hasIssues = Array.isArray(loc.issues) && loc.issues.length > 0;
      const isTempClosed = loc.status === "temp_closed";
      return {
        total: acc.total + 1,
        healthy: acc.healthy + (!hasIssues && !isTempClosed ? 1 : 0),
        withIssues: acc.withIssues + (hasIssues ? 1 : 0),
        tempClosed: acc.tempClosed + (isTempClosed ? 1 : 0),
      };
    },
    { total: 0, healthy: 0, withIssues: 0, tempClosed: 0 }
  );
}

/**
 * Merge shop numbers into location data. Primary key is the GBP resource
 * name set by the mapping sync; Google's own `storeCode` field is the next
 * strongest signal (brands that fill it in use the Driven Brands shop id);
 * URL and phone fallbacks cover shops that haven't been synced yet.
 */
function mergeShopNumbers(locations, shopMap) {
  const allShops = shopMap.all || [];
  const byShopId = shopMap.byShopId || new Map();
  const byGbp = shopMap.byGbpLocationId || new Map();

  const attach = (loc, shopRow) => {
    if (!shopRow) return;
    loc.shopId = shopRow.shop_id;
    if (!loc.accountName && shopRow.gbp_account_id) loc.accountName = shopRow.gbp_account_id;
    loc.shopMapped = shopRow.gbp_location_id === loc.gbpName;
  };

  for (const loc of locations) {
    const mapped = byGbp.get(loc.gbpName);
    if (mapped) {
      attach(loc, mapped);
      continue;
    }

    if (loc.storeCode && byShopId.has(loc.storeCode)) {
      attach(loc, byShopId.get(loc.storeCode));
      continue;
    }

    const url = (loc.websiteRaw || loc.website || "").toLowerCase();
    if (url) {
      const hit = allShops.find((s) => s.shop_id && url.includes(`/${s.shop_id.toLowerCase()}`));
      if (hit) {
        attach(loc, hit);
        continue;
      }
    }

    const locPhone = (loc.phone || "").replace(/[^0-9]/g, "").slice(-10);
    if (locPhone.length >= 10) {
      const hit = allShops.find((s) => (s.phone || "").replace(/[^0-9]/g, "").slice(-10) === locPhone);
      if (hit) {
        attach(loc, hit);
        continue;
      }
    }

    loc.shopId = null;
    loc.shopMapped = false;
  }
}

/** Build a brands summary array: [{ id, name, color, locationCount }]. */
function deriveBrands(locations) {
  const counts = new Map();
  for (const loc of locations) {
    const brandId = loc.brand || "unknown";
    counts.set(brandId, (counts.get(brandId) || 0) + 1);
  }
  const brands = [];
  for (const [brandId, count] of counts) {
    const config = getBrandConfig(brandId);
    brands.push({ id: config.id, name: config.name, color: config.color, locationCount: count });
  }
  brands.sort((a, b) => b.locationCount - a.locationCount);
  return brands;
}

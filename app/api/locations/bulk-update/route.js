import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { splitUrl } from "@/lib/brands";
import { getGoogleBpStatus, getGbpLocation, updateGbpLocation } from "@/lib/google-bp";
import { appChangesToGbpPatch, fullLocationName, LOCATION_READ_MASK } from "@/lib/gbp-locations";
import { mergeSpecialHours } from "@/lib/gbp-hours";
import { getCachedLocationsByIds, patchCachedLocations, logActivity } from "@/lib/db";

// Vercel Pro function timeout headroom. The loop itself stops at
// TIME_BUDGET_MS and hands the rest back as remainingLocationIds.
export const maxDuration = 90;
const TIME_BUDGET_MS = 60_000;
const PATCH_THROTTLE_MS = 250;
const MAX_PER_CALL = 50;

// Google wants E.164-ish phone strings; accept anything human-typed.
function normalizePhone(input) {
  if (!input) return "";
  const trimmed = String(input).trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("+")) return "+" + trimmed.slice(1).replace(/\D/g, "");
  const digits = trimmed.replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}

/**
 * PUT /api/locations/bulk-update
 *
 * Google has no bulk endpoint, so this loops per-location PATCHes with a
 * 250ms throttle. The client (BulkModal) sends ≤50 ids per call; the server
 * additionally stops at a 60s time budget and returns `remainingLocationIds`
 * for the client to re-queue.
 *
 * Request body:
 *   locationIds: string[]        // bare GBP location ids (location.id)
 *   field: "hours" | "phone" | "phone_per_location" | "website" |
 *          "url_params" | "status" | "holiday_hours" | "description" |
 *          "category_append"
 *   value: any                   // shared value (most fields)
 *   perLocationValues?: { [locationId]: value }   // phone_per_location
 *   brand?: string               // for the activity log
 *
 * Per-field semantics:
 *   holiday_hours    value = [app entries]; merged into the profile's current
 *                    special hours (only the given dates change)
 *   category_append  value = { categoryIds: [...] }; union with current, max 10
 *   url_params       value = "utm_…"; joined onto each shop's existing base URL
 *   status           value = { status: "active" | "temp_closed" }
 *
 * Response:
 *   { success, source, updated, unchanged, failed, skipped, results, errors,
 *     remainingLocationIds, updatedBy, updatedAt }
 *   results = [{ locationId, state: "UPDATED"|"UNCHANGED"|"FAILED"|"SKIPPED", error? }]
 */
export async function PUT(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (!["admin", "manager"].includes(user.role)) {
    return NextResponse.json({ error: "Only admins and managers can perform bulk updates" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const { locationIds, field, value, perLocationValues } = body;

  if (!Array.isArray(locationIds) || locationIds.length === 0) {
    return NextResponse.json({ error: "locationIds array is required" }, { status: 400 });
  }
  if (locationIds.length > MAX_PER_CALL) {
    return NextResponse.json({ error: `Maximum ${MAX_PER_CALL} locations per bulk update call (client-side chunking)` }, { status: 400 });
  }
  if (!field) return NextResponse.json({ error: "field is required" }, { status: 400 });

  if (field === "phone_per_location") {
    if (!perLocationValues || typeof perLocationValues !== "object") {
      return NextResponse.json({ error: "perLocationValues map is required for phone_per_location" }, { status: 400 });
    }
    const missing = locationIds.filter((id) => !perLocationValues[id]);
    if (missing.length > 0) {
      return NextResponse.json({ error: `Missing phone value for ${missing.length} location(s)` }, { status: 400 });
    }
  }

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials") {
    return NextResponse.json({
      success: true,
      source: "demo",
      updated: locationIds.length,
      unchanged: 0,
      failed: 0,
      skipped: 0,
      results: locationIds.map((id) => ({ locationId: id, state: "UPDATED" })),
      remainingLocationIds: [],
      message: "Demo mode — no Google calls made.",
      updatedBy: user.name,
      updatedAt: new Date().toISOString(),
    });
  }
  if (gbp.state === "not_connected") {
    return NextResponse.json({ error: "Google account not connected — an admin needs to connect it on the Admin page." }, { status: 412 });
  }

  // Current payloads from the cache (one query for the whole batch). Fields
  // that merge into or re-send whole sub-objects need them; a cache miss
  // falls back to a live GET per location.
  const names = locationIds.map(fullLocationName);
  const cached = await getCachedLocationsByIds(names);

  const startedAt = Date.now();
  const results = [];
  const remainingLocationIds = [];

  for (let i = 0; i < locationIds.length; i++) {
    const id = String(locationIds[i]);
    const name = fullLocationName(id);

    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      for (const rest of locationIds.slice(i)) remainingLocationIds.push(String(rest));
      break;
    }

    try {
      let current = cached.get(name) || null;
      if (!current) {
        current = await getGbpLocation(name, { readMask: LOCATION_READ_MASK });
      }

      const plan = buildPatchForField({ field, value, perLocationValues, current, id });
      if (plan.state) {
        results.push({ locationId: id, state: plan.state, error: plan.error });
      } else {
        const result = await updateGbpLocation(name, plan.location, plan.updateMask);
        results.push({ locationId: id, state: "UPDATED" });
        const merge = result && result.name ? result : plan.location;
        patchCachedLocations([name], merge).catch((e) => console.error("patchCachedLocations (bulk):", e.message));
      }
    } catch (err) {
      results.push({ locationId: id, state: "FAILED", error: err.message || "Unknown error" });
    }

    if (i < locationIds.length - 1) {
      await new Promise((r) => setTimeout(r, PATCH_THROTTLE_MS));
    }
  }

  const count = (state) => results.filter((r) => r.state === state).length;
  const updated = count("UPDATED");
  const unchanged = count("UNCHANGED");
  const failed = count("FAILED");
  const skipped = count("SKIPPED");
  const errors = results
    .filter((r) => r.state === "FAILED" || r.state === "SKIPPED")
    .map((r) => ({ locationId: r.locationId, state: r.state, error: r.error || "Unknown error" }));

  logActivity({
    user: user.name,
    action: "Bulk update",
    location: `${results.length} locations`,
    brand: body.brand || "",
    details: `Field: ${field} · updated ${updated}, unchanged ${unchanged}, failed ${failed}, skipped ${skipped}${remainingLocationIds.length ? `, deferred ${remainingLocationIds.length}` : ""}`,
  }).catch(() => {});

  if (failed > 0) {
    console.error("[bulk-update] Google rejected items:", JSON.stringify({ field, failed, updated, firstFailure: errors[0] }));
  }

  return NextResponse.json({
    success: failed === 0,
    source: "google",
    updated,
    unchanged,
    failed,
    skipped,
    results,
    errors: errors.length > 0 ? errors : undefined,
    remainingLocationIds,
    updatedBy: user.name,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Translate the BulkModal's field/value protocol into one location's PATCH.
 * Returns { location, updateMask } to send, or { state, error? } when there
 * is nothing to send (UNCHANGED / SKIPPED).
 */
function buildPatchForField({ field, value, perLocationValues, current, id }) {
  switch (field) {
    case "hours":
      return appChangesToGbpPatch({ businessHours: value }, current);

    case "phone": {
      const phone = normalizePhone(typeof value === "string" ? value : value?.phone || "");
      if (!phone) return { state: "SKIPPED", error: "No phone value to apply" };
      return appChangesToGbpPatch({ phone }, current);
    }

    case "phone_per_location": {
      const phone = normalizePhone(perLocationValues?.[id]);
      if (!phone) return { state: "SKIPPED", error: "No phone value to apply" };
      return appChangesToGbpPatch({ phone }, current);
    }

    case "website": {
      const website = typeof value === "string" ? value.trim() : value?.website || "";
      if (!website) return { state: "SKIPPED", error: "No website value to apply" };
      const { urlParams } = splitUrl(current?.websiteUri || "");
      return appChangesToGbpPatch({ website, urlParams }, current);
    }

    case "url_params": {
      // Params attach to the shop's existing base URL; without one there is
      // nothing to attach to and an empty base would erase the website.
      const { baseUrl } = splitUrl(current?.websiteUri || "");
      if (!baseUrl) return { state: "SKIPPED", error: "Location has no website to attach parameters to" };
      return appChangesToGbpPatch({ website: baseUrl, urlParams: typeof value === "string" ? value : "" }, current);
    }

    case "status": {
      const status = value?.status === "temp_closed" ? "temp_closed" : "active";
      const currentStatus = current?.openInfo?.status || "OPEN";
      if ((status === "temp_closed" && currentStatus === "CLOSED_TEMPORARILY") || (status === "active" && currentStatus === "OPEN")) {
        return { state: "UNCHANGED" };
      }
      return appChangesToGbpPatch({ status }, current);
    }

    case "holiday_hours": {
      const entries = Array.isArray(value) ? value.filter((e) => e && e.type !== "REGULAR") : [];
      if (entries.length === 0) return { state: "SKIPPED", error: "No holiday entries to apply" };
      const currentPeriods = Array.isArray(current?.specialHours?.specialHourPeriods) ? current.specialHours.specialHourPeriods : [];
      const { periods, changed } = mergeSpecialHours(currentPeriods, entries);
      if (!changed) return { state: "UNCHANGED" };
      return { location: { specialHours: { specialHourPeriods: periods } }, updateMask: ["specialHours"] };
    }

    case "description":
      return appChangesToGbpPatch({ description: typeof value === "string" ? value : value?.description || "" }, current);

    case "category_append": {
      const toAdd = (Array.isArray(value?.categoryIds) ? value.categoryIds : []).map(String).filter(Boolean);
      if (toAdd.length === 0) return { state: "SKIPPED", error: "No categories to append" };
      const currentIds = [current?.categories?.primaryCategory, ...(current?.categories?.additionalCategories || [])]
        .filter((c) => c && c.name)
        .map((c) => c.name);
      if (currentIds.length === 0) return { state: "SKIPPED", error: "Location has no primary category on Google" };
      const merged = [...currentIds];
      for (const cid of toAdd) if (!merged.includes(cid) && merged.length < 10) merged.push(cid);
      if (merged.length === currentIds.length) return { state: "UNCHANGED" };
      return appChangesToGbpPatch({ categoryIds: merged }, current);
    }

    default:
      // Pass-through for an object whose keys are already app-shape.
      if (value && typeof value === "object") return appChangesToGbpPatch({ ...value }, current);
      return { state: "SKIPPED", error: `Unknown bulk field "${field}"` };
  }
}

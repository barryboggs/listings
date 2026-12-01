import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { getGoogleBpStatus, getGbpLocation, updateGbpLocation } from "@/lib/google-bp";
import {
  appChangesToGbpPatch,
  appLocationFromGbp,
  fullLocationName,
  LOCATION_READ_MASK,
} from "@/lib/gbp-locations";
import { getCachedLocationsByIds, patchCachedLocations, logActivity } from "@/lib/db";

// Fields whose PATCH replaces a whole sub-object, so the current value is
// needed to avoid dropping sibling fields (additionalPhones, regionCode, …).
const NEEDS_CURRENT = ["address", "additionalAddressInfo", "city", "state", "zip", "phone", "status"];

/**
 * GET /api/locations/[id]?raw=1  (admin-only diagnostic)
 *
 * Returns the unfiltered Location resource from Google for one profile.
 * `id` is the bare numeric GBP location id (the app's location.id).
 */
export async function GET(request, { params }) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const wantRaw = new URL(request.url).searchParams.get("raw") === "1";
  if (!wantRaw) {
    return NextResponse.json({ error: "Pass ?raw=1 to receive the upstream payload" }, { status: 400 });
  }
  if (user.role !== "admin") {
    return NextResponse.json({ error: "Admin required for raw=1" }, { status: 403 });
  }

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials" || gbp.state === "not_connected") {
    return NextResponse.json({ error: `Google Business Profile not ready: ${gbp.state}` }, { status: 412 });
  }

  try {
    const raw = await getGbpLocation(fullLocationName(params.id), { readMask: LOCATION_READ_MASK });
    return NextResponse.json({ raw, location: appLocationFromGbp(raw) });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 502 });
  }
}

/**
 * PUT /api/locations/[id]
 *
 * One PATCH to Google covering every app-shape key in `body.changes`:
 *   { changes: { phone, businessHours, holidayHours, status, description,
 *                categoryIds, name, address, city, ... }, brand?, shopId? }
 * Only the fields present in `changes` go into the updateMask.
 *
 * Google answers with the updated Location, which is merged into the
 * lm_locations cache so the edit shows up on the next page load instead of
 * waiting for the two-hourly sync.
 */
export async function PUT(request, { params }) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (user.role === "viewer") {
    return NextResponse.json({ error: "Viewers cannot edit locations" }, { status: 403 });
  }

  const locationId = params.id;
  const name = fullLocationName(locationId);
  const body = await request.json().catch(() => ({}));

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials") {
    return NextResponse.json({
      success: true,
      source: "demo",
      locationId,
      message: "Demo mode — no Google call made. Set GOOGLE_BP_CLIENT_ID / GOOGLE_BP_CLIENT_SECRET to go live.",
      updatedBy: user.name,
      updatedAt: new Date().toISOString(),
    });
  }
  if (gbp.state === "not_connected") {
    return NextResponse.json(
      { success: false, error: "Google account not connected — an admin needs to connect it on the Admin page." },
      { status: 412 }
    );
  }

  // Accept either an explicit `changes` object or a legacy flat payload.
  const rawChanges = body.changes && typeof body.changes === "object"
    ? body.changes
    : (() => {
        const { brand, shopId, ...rest } = body;
        return rest;
      })();

  if (Object.keys(rawChanges).length === 0) {
    return NextResponse.json({ error: "No editable fields in request. Send at least one field to update." }, { status: 400 });
  }

  try {
    let current = null;
    if (NEEDS_CURRENT.some((k) => Object.prototype.hasOwnProperty.call(rawChanges, k))) {
      current = (await getCachedLocationsByIds([name])).get(name) || null;
      if (!current) current = await getGbpLocation(name, { readMask: LOCATION_READ_MASK });
    }

    const { location, updateMask } = appChangesToGbpPatch(rawChanges, current);
    if (updateMask.length === 0) {
      return NextResponse.json({ error: "No editable fields in request. Send at least one field to update." }, { status: 400 });
    }

    const result = await updateGbpLocation(name, location, updateMask);

    // Write through to the cache: Google returns the whole Location, so
    // merge that; fall back to the fields we sent if the response is thin.
    const merge = result && result.name ? result : location;
    patchCachedLocations([name], merge).catch((e) => console.error("patchCachedLocations (single):", e.message));

    logActivity({
      user: user.name,
      action: "Updated location",
      location: body.name || rawChanges.name || result?.title || locationId,
      brand: body.brand || "",
      details: `Fields: ${updateMask.join(", ")}${body.shopId ? ` · shop #${body.shopId}` : ""}`,
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      source: "google",
      locationId,
      updatedFields: updateMask,
      location: result && result.name ? appLocationFromGbp(result, current?._accountName || null) : null,
      updatedBy: user.name,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Google location update error:", error.message);
    return NextResponse.json({ success: false, error: error.message, locationId }, { status: 502 });
  }
}

import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { getGoogleBpStatus, searchGbpCategories } from "@/lib/google-bp";

/**
 * GET /api/locations/categories?q=oil&country=US
 *
 * Category search for the pickers (EditModal, BulkModal). Google's catalog
 * runs to thousands of entries at 100 per page, so instead of loading it
 * all the UI sends what the user typed and Google prefix-matches on the
 * display name. Results: { categories: [{ id, name }], country }.
 *   id   → "categories/gcid:oil_change_service" (what the Location stores)
 *   name → "Oil change service"
 *
 * Returns { categories: [], reason } instead of an error when Google is not
 * reachable, so the picker can fall back to a free-text id input.
 */
export async function GET(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get("q") || "").trim();
  const country = (searchParams.get("country") || "US").toUpperCase();
  const languageCode = country === "CA" && (searchParams.get("lang") || "").toLowerCase() === "fr" ? "fr" : "en";

  const gbp = await getGoogleBpStatus();
  if (gbp.state === "no_credentials" || gbp.state === "not_connected") {
    return NextResponse.json({ categories: [], country, reason: gbp.state });
  }
  if (q.length < 2) {
    return NextResponse.json({ categories: [], country, reason: "query_too_short" });
  }

  try {
    const categories = await searchGbpCategories({ query: q, regionCode: country, languageCode });
    return NextResponse.json({ categories, country });
  } catch (error) {
    return NextResponse.json({ categories: [], country, reason: "upstream_error", message: error.message });
  }
}

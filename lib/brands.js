/**
 * Brand detection and website-URL helpers. Pure functions, no I/O.
 *
 * Google Business Profile has no brand or group concept, so every location's
 * brand is derived here from its title and website, at cache-sync time (so it
 * can be indexed) and again at read time for live fetches.
 */

// ---------------------------------------------------------------------------
// URL split/join — website URL and query params are stored separately so
// URL-params bulk edits can preserve each location's base URL.
// ---------------------------------------------------------------------------

export function splitUrl(fullUrl) {
  if (!fullUrl) return { baseUrl: "", urlParams: "" };
  const qIndex = fullUrl.indexOf("?");
  if (qIndex === -1) return { baseUrl: fullUrl, urlParams: "" };
  return {
    baseUrl: fullUrl.substring(0, qIndex),
    urlParams: fullUrl.substring(qIndex + 1),
  };
}

export function joinUrl(baseUrl, urlParams) {
  if (!baseUrl) return "";
  if (!urlParams || urlParams.trim() === "") return baseUrl;
  const params = urlParams.replace(/^\?/, "").trim();
  if (!params) return baseUrl;
  return `${baseUrl}?${params}`;
}

// ---------------------------------------------------------------------------
// Brand detection
// ---------------------------------------------------------------------------

/**
 * Ordered substring patterns. More specific patterns must come first (the
 * Canadian variants before their US counterparts, since the US patterns are
 * substrings of the Canadian ones). When adding a brand, add it here AND to
 * BRANDS in lib/data.js (display name + colour), then run "Refresh now" on
 * the locations page so the cache's brand column picks it up.
 */
export const BRAND_PATTERNS = [
  { id: "carstar-ca", patterns: ["carstar canada", "carstar.ca"] },
  { id: "carstar-us", patterns: ["carstar"] },
  { id: "take5-ca", patterns: ["take 5 canada", "take5canada", "take5oilchange.ca"] },
  { id: "take5", patterns: ["take 5", "take5", "take-5"] },
  { id: "autoglass", patterns: ["auto glass now", "autoglassnow", "auto glass"] },
  { id: "abra", patterns: ["abra auto", "abra body", "abraauto", "abra "] },
  { id: "fixauto", patterns: ["fix auto", "fixauto"] },
  { id: "maaco-ca", patterns: ["maaco ca", "maaco canada", "maaco.ca"] },
  { id: "maaco-us", patterns: ["maaco"] },
  { id: "meineke", patterns: ["meineke"] },
  { id: "econo", patterns: ["econo lube", "econolube"] },
  { id: "1800radiator", patterns: ["1-800-radiator", "1800radiator", "800 radiator", "1800-radiator"] },
  { id: "uniban", patterns: ["docteur du pare", "uniban", "pare-brise"] },
  { id: "starlube", patterns: ["star lube", "starlube"] },
];

/**
 * Detect a brand from a location record. Accepts the app shape
 * ({ name, website }) or Google's Location shape ({ title, websiteUri }).
 */
export function detectBrand(location) {
  const name = (location.title || location.locationName || location.name || "").toLowerCase();
  const website = (location.websiteUri || location.websiteUrl || location.websiteRaw || location.website || "").toLowerCase();
  const searchText = `${name} ${website}`;

  for (const brand of BRAND_PATTERNS) {
    for (const pattern of brand.patterns) {
      if (searchText.includes(pattern)) return brand.id;
    }
  }

  // Fallback: derive a brand slug from a hyphenated location name.
  const dashSplit = name.split(/\s*[-–—]\s*/);
  if (dashSplit.length >= 2) {
    return dashSplit[0].trim().replace(/\s+/g, "").toLowerCase() || "unknown";
  }

  return "unknown";
}

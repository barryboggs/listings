/**
 * Translate between the app's location shape and Google Business Profile's
 * Location resource (Business Information API v1). Pure functions, no I/O.
 *
 * The app's canonical `location.id` is the BARE numeric GBP location id
 * (the part after "locations/"), so it can travel in a URL path segment.
 * `location.gbpName` carries the full resource name ("locations/123"),
 * which is what lm_shop_numbers.gbp_location_id and lm_locations.location_id
 * store.
 *
 * Google shapes used here:
 *   regularHours.periods[]   { openDay, openTime: {hours, minutes?}, closeDay, closeTime }
 *   specialHours.specialHourPeriods[]  see lib/gbp-hours.js
 *   openInfo.status          OPEN | CLOSED_TEMPORARILY | CLOSED_PERMANENTLY
 *   categories               { primaryCategory: {name, displayName}, additionalCategories: [...] }
 *   storefrontAddress        PostalAddress { regionCode, addressLines[], locality,
 *                                             administrativeArea, postalCode }
 *   metadata                 output only: hasPendingEdits, hasGoogleUpdated,
 *                            duplicateLocation, mapsUri, placeId, hasVoiceOfMerchant
 */

import { splitUrl, joinUrl } from "@/lib/brands";
import { appEntryToGooglePeriods, googleDateToIso } from "@/lib/gbp-hours";

/** readMask for list/get calls — everything the app reads. */
export const LOCATION_READ_MASK = [
  "name",
  "languageCode",
  "storeCode",
  "title",
  "phoneNumbers",
  "categories",
  "storefrontAddress",
  "websiteUri",
  "regularHours",
  "specialHours",
  "serviceArea",
  "labels",
  "latlng",
  "openInfo",
  "metadata",
  "profile",
].join(",");

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const GBP_DAY = {
  monday: "MONDAY",
  tuesday: "TUESDAY",
  wednesday: "WEDNESDAY",
  thursday: "THURSDAY",
  friday: "FRIDAY",
  saturday: "SATURDAY",
  sunday: "SUNDAY",
};
const APP_DAY = Object.fromEntries(Object.entries(GBP_DAY).map(([a, g]) => [g, a]));

export function bareLocationId(name) {
  return String(name || "").replace(/^locations\//, "");
}

export function fullLocationName(id) {
  const s = String(id || "");
  return s.startsWith("locations/") ? s : `locations/${s}`;
}

// ---------------------------------------------------------------------------
// Hours
// ---------------------------------------------------------------------------

/** Google TimeOfDay → "HH:mm". Zero values are omitted in JSON, so {} is 00:00. 24:00 → "00:00". */
function timeToHhmm(t) {
  const hours = Number(t?.hours || 0);
  const minutes = Number(t?.minutes || 0);
  if (hours >= 24) return "00:00";
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function hhmmToTime(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  if (!m) throw new Error(`Bad time "${hhmm}" (want HH:mm)`);
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 24 || minutes > 59) throw new Error(`Bad time "${hhmm}"`);
  return minutes ? { hours, minutes } : { hours };
}

/**
 * regularHours → app `{ monday: [{ from, to }], ... }`. Every day present;
 * closed days are empty arrays. Overnight periods keep their close time
 * (the app form cannot express "next day").
 */
export function gbpRegularHoursToApp(regularHours) {
  const out = {};
  for (const day of DAYS) out[day] = [];
  const periods = Array.isArray(regularHours?.periods) ? regularHours.periods : [];
  for (const p of periods) {
    const day = APP_DAY[p.openDay];
    if (!day) continue;
    out[day].push({ from: timeToHhmm(p.openTime), to: timeToHhmm(p.closeTime) });
  }
  for (const day of DAYS) out[day].sort((a, b) => a.from.localeCompare(b.from));
  return out;
}

/**
 * App hours → regularHours. Accepts either `{ monday: [{from,to}] }` or the
 * edit form's `{ monday: { open, close, closed } }`. A "00:00" close means
 * midnight at the end of the day (Google: hours 24). A close earlier than
 * the open rolls to the next day.
 */
export function appBusinessHoursToGbp(app) {
  const periods = [];
  for (const day of DAYS) {
    let ranges = app?.[day];
    if (ranges && typeof ranges === "object" && !Array.isArray(ranges)) {
      ranges = ranges.closed ? [] : [{ from: ranges.open, to: ranges.close }];
    }
    if (!Array.isArray(ranges)) continue;
    for (const r of ranges) {
      if (!r || !r.from || !r.to) continue;
      const openTime = hhmmToTime(r.from);
      let closeTime = hhmmToTime(r.to);
      let closeDay = GBP_DAY[day];
      if (r.to === "00:00" || r.to === "24:00") {
        closeTime = { hours: 24 };
      } else if (r.to < r.from) {
        closeDay = GBP_DAY[DAYS[(DAYS.indexOf(day) + 1) % 7]];
      }
      periods.push({ openDay: GBP_DAY[day], openTime, closeDay, closeTime });
    }
  }
  return { periods };
}

/**
 * specialHourPeriods → app holiday entries, one per date:
 *   { type: "CLOSED" | "OPENED_ALL_DAY" | "RANGE", day, times? }
 * A multi-day period is expanded to one entry per day. Sorted by day.
 */
export function gbpSpecialHoursToApp(specialHours) {
  const periods = Array.isArray(specialHours?.specialHourPeriods) ? specialHours.specialHourPeriods : [];
  const byDay = new Map();
  for (const p of periods) {
    const start = googleDateToIso(p.startDate);
    if (!start) continue;
    const end = googleDateToIso(p.endDate) || start;
    for (const day of eachDay(start, end)) {
      if (!byDay.has(day)) byDay.set(day, { closed: false, times: [] });
      const entry = byDay.get(day);
      if (p.closed) entry.closed = true;
      else entry.times.push({ from: timeToHhmm(p.openTime), to: timeToHhmm(p.closeTime) });
    }
  }
  const out = [];
  for (const [day, e] of byDay) {
    if (e.closed) out.push({ type: "CLOSED", day });
    else if (e.times.length === 1 && e.times[0].from === "00:00" && e.times[0].to === "00:00") out.push({ type: "OPENED_ALL_DAY", day });
    else out.push({ type: "RANGE", day, times: e.times.sort((a, b) => a.from.localeCompare(b.from)) });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

function eachDay(startIso, endIso) {
  const days = [];
  const d = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  while (d <= end && days.length < 62) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days.length ? days : [startIso];
}

/** App holiday entries → specialHours. REMOVE / REGULAR entries add nothing. */
export function appHolidayHoursToGbp(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const specialHourPeriods = list
    .filter((e) => e && e.type !== "REGULAR")
    .flatMap((e) => appEntryToGooglePeriods(e));
  return { specialHourPeriods };
}

// ---------------------------------------------------------------------------
// Issues — what "needs attention" means without Semrush's directory errors
// ---------------------------------------------------------------------------

/**
 * Derive attention flags from Google's own signals. Each is
 * { code, message, severity: "error" | "warn" }. Mirrors the SQL in
 * lib/db.js getCachedLocationsSummary — keep the two in step.
 */
export function locationIssues(g) {
  const issues = [];
  const meta = g?.metadata || {};
  const status = g?.openInfo?.status || "OPEN";
  if (status === "CLOSED_PERMANENTLY") {
    issues.push({ code: "CLOSED_PERMANENTLY", severity: "error", message: "Google shows this profile as permanently closed." });
  }
  if (meta.hasPendingEdits) {
    issues.push({ code: "PENDING_EDITS", severity: "warn", message: "Google is still reviewing edits to this profile; they are not live on Maps and Search yet." });
  }
  if (meta.hasGoogleUpdated) {
    issues.push({ code: "GOOGLE_UPDATED", severity: "warn", message: "Google has suggested changes that differ from what is set here. Review them in Business Profile; saving a field here re-asserts your value." });
  }
  if (meta.duplicateLocation) {
    issues.push({ code: "DUPLICATE", severity: "error", message: `Google marks this profile as a duplicate of ${meta.duplicateLocation}.` });
  }
  if (meta.hasVoiceOfMerchant === false) {
    issues.push({ code: "NOT_VERIFIED", severity: "error", message: "Profile is not verified (no Voice of Merchant), so edits may not publish." });
  }
  const periods = g?.regularHours?.periods;
  if (!Array.isArray(periods) || periods.length === 0) {
    issues.push({ code: "NO_HOURS", severity: "warn", message: "No regular business hours are set on this profile." });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Google → app
// ---------------------------------------------------------------------------

/**
 * Full app-shape transform of a Google Location. `accountName` is the
 * "accounts/123" the location was listed under (needed for the v4 media and
 * posts endpoints); the cache stores it on the payload as `_accountName`.
 */
export function appLocationFromGbp(g, accountName = null) {
  if (!g) return null;
  const addr = g.storefrontAddress || {};
  const lines = Array.isArray(addr.addressLines) ? addr.addressLines : [];
  const rawUrl = g.websiteUri || "";
  const { baseUrl, urlParams } = splitUrl(rawUrl);
  const openStatus = g.openInfo?.status || "OPEN";
  const categories = [g.categories?.primaryCategory, ...(g.categories?.additionalCategories || [])]
    .filter((c) => c && c.name)
    .map((c) => ({ id: c.name, name: c.displayName || c.name }));
  const holidayHours = gbpSpecialHoursToApp(g.specialHours);
  const issues = locationIssues(g);
  const latlng = g.latlng && typeof g.latlng.latitude === "number" ? g.latlng : null;

  return {
    id: bareLocationId(g.name),
    gbpName: fullLocationName(g.name),
    accountName: accountName || g._accountName || null,
    name: g.title || "",
    address: lines[0] || "",
    additionalAddressInfo: lines.slice(1).join(", "),
    city: addr.locality || "",
    state: addr.administrativeArea || "",
    zip: addr.postalCode || "",
    countryCode: addr.regionCode || g.serviceArea?.regionCode || "US",
    phone: g.phoneNumbers?.primaryPhone || "",
    additionalPhones: Array.isArray(g.phoneNumbers?.additionalPhones) ? g.phoneNumbers.additionalPhones : [],
    website: baseUrl,
    urlParams,
    websiteRaw: rawUrl,
    status: openStatus === "CLOSED_TEMPORARILY" ? "temp_closed" : openStatus === "CLOSED_PERMANENTLY" ? "closed" : "active",
    openStatus,
    businessHours: gbpRegularHoursToApp(g.regularHours),
    holidayHours,
    issues,
    description: g.profile?.description || "",
    categories,
    categoryIds: categories.map((c) => c.id),
    coordinates: latlng,
    storeCode: g.storeCode || "",
    labels: Array.isArray(g.labels) ? g.labels : [],
    languageCode: g.languageCode || null,
    mapsUri: g.metadata?.mapsUri || null,
    placeId: g.metadata?.placeId || null,
    hasPendingEdits: !!g.metadata?.hasPendingEdits,
    hasGoogleUpdated: !!g.metadata?.hasGoogleUpdated,
    // Populated downstream — brand detection, DB merges.
    brand: null,
    hoursStatus: detectHoursStatus(openStatus, holidayHours),
    lastUpdated: null,
    updatedBy: null,
  };
}

function detectHoursStatus(openStatus, holidayHours) {
  if (openStatus !== "OPEN") return "closed";
  const today = new Date().toISOString().slice(0, 10);
  if (holidayHours.some((h) => h.day >= today)) return "holiday";
  return "standard";
}

// ---------------------------------------------------------------------------
// App → Google PATCH
// ---------------------------------------------------------------------------

/**
 * Build a PATCH body + updateMask from an app-shape change set.
 *
 * Input (any subset of): name, address, additionalAddressInfo, city, state,
 *   zip, phone, website, urlParams, businessHours, holidayHours, status,
 *   description, categoryIds, coordinates, labels, storeCode
 *
 * `current` is the location's current raw Google payload (from the cache or
 * a GET). It is needed to send whole sub-objects — Google's updateMask
 * replaces a masked field entirely, so changing the city means re-sending
 * the full storefrontAddress, and changing the phone re-sends
 * additionalPhones too. Without it, sub-objects are built from the change
 * set alone.
 *
 * Output: { location, updateMask } ready for updateGbpLocation(). Only keys
 * present in `changes` become part of the mask.
 */
export function appChangesToGbpPatch(changes, current = null) {
  const location = {};
  const updateMask = [];
  const has = (k) => Object.prototype.hasOwnProperty.call(changes, k);
  const add = (field, value) => {
    location[field] = value;
    if (!updateMask.includes(field)) updateMask.push(field);
  };

  if (has("name")) add("title", String(changes.name || ""));

  if (["address", "additionalAddressInfo", "city", "state", "zip"].some(has)) {
    const cur = current?.storefrontAddress || {};
    const curLines = Array.isArray(cur.addressLines) ? cur.addressLines : [];
    const line1 = has("address") ? changes.address : curLines[0];
    const line2 = has("additionalAddressInfo") ? changes.additionalAddressInfo : curLines.slice(1).join(", ");
    const addressLines = [line1, line2].map((s) => String(s || "").trim()).filter(Boolean);
    const next = {
      ...cur,
      regionCode: cur.regionCode || changes.countryCode || "US",
      addressLines,
      locality: has("city") ? String(changes.city || "") : cur.locality,
      administrativeArea: has("state") ? String(changes.state || "") : cur.administrativeArea,
      postalCode: has("zip") ? String(changes.zip || "") : cur.postalCode,
    };
    for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === null) delete next[k];
    add("storefrontAddress", next);
  }

  if (has("phone")) {
    const cur = current?.phoneNumbers || {};
    add("phoneNumbers", { ...cur, primaryPhone: String(changes.phone || "") });
  }

  // Website is stored split; if either side is supplied, emit the joined URL.
  // Params alone would join against an empty base and erase the website.
  if (has("urlParams") && !has("website") && String(changes.urlParams || "").trim()) {
    throw new Error(
      "appChangesToGbpPatch: urlParams was supplied without website. Both must be sent together — joining params against an empty base would erase the websiteUri."
    );
  }
  if (has("website") || has("urlParams")) {
    const base = has("website") ? (changes.website || "") : "";
    const params = has("urlParams") ? (changes.urlParams || "") : "";
    add("websiteUri", joinUrl(base, params));
  }

  if (has("businessHours")) add("regularHours", appBusinessHoursToGbp(changes.businessHours));
  if (has("holidayHours")) add("specialHours", appHolidayHoursToGbp(changes.holidayHours));

  if (has("status")) {
    const cur = { ...(current?.openInfo || {}) };
    delete cur.canReopen; // output only
    const status = changes.status === "temp_closed" ? "CLOSED_TEMPORARILY"
      : changes.status === "closed" ? "CLOSED_PERMANENTLY"
      : "OPEN";
    add("openInfo", { ...cur, status });
  }

  if (has("description")) add("profile", { description: String(changes.description || "") });

  if (has("categoryIds")) {
    const ids = (Array.isArray(changes.categoryIds) ? changes.categoryIds : []).map(String).filter(Boolean);
    if (ids.length === 0) throw new Error("A location must keep at least one (primary) category");
    if (ids.length > 10) throw new Error("Google allows at most 10 categories per location");
    add("categories", {
      primaryCategory: { name: ids[0] },
      additionalCategories: ids.slice(1).map((name) => ({ name })),
    });
  }

  if (has("coordinates") && changes.coordinates && typeof changes.coordinates.latitude === "number") {
    add("latlng", { latitude: changes.coordinates.latitude, longitude: changes.coordinates.longitude });
  }
  if (has("labels")) add("labels", Array.isArray(changes.labels) ? changes.labels.map(String) : []);
  if (has("storeCode")) add("storeCode", String(changes.storeCode || ""));

  return { location, updateMask };
}

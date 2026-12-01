import { listAllGbpLocations } from "@/lib/google-bp";
import { LOCATION_READ_MASK } from "@/lib/gbp-locations";
import { detectBrand } from "@/lib/brands";
import { replaceLocationsCache, getLocationsCacheMeta } from "@/lib/db";

/**
 * Locations-cache refresh.
 *
 * Google's Business Information API lists locations per account, 100 per
 * page, with no brand filter and no cross-account query. Assembling the full
 * list is a few dozen sequential requests (~15s for a few thousand shops).
 * That runs here, on a cron (and on demand), and the app reads from
 * lm_locations instead.
 *
 * The cached payload is the RAW Google Location object plus one private key,
 * `_accountName` ("accounts/123"), which the v4 media/posts endpoints need.
 * lib/gbp-locations.js owns the read-time transform, so transform changes
 * need no resync.
 */

// How old the cache can get before an opportunistic refresh is worthwhile.
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Fetch every location from Google and replace the cache contents.
 *
 * Returns { fetched, accounts, stored, removed, pruned, durationMs }. Throws
 * if the Google walk itself fails — callers decide whether that is fatal or
 * just means "serve what is already cached".
 */
export async function refreshLocationsCache() {
  const startedAt = Date.now();

  const entries = await listAllGbpLocations({ readMask: LOCATION_READ_MASK });

  const rows = entries
    .filter((e) => e.location && e.location.name)
    .map(({ accountName, location }) => ({
      locationId: location.name, // "locations/123"
      brand: detectBrand(location),
      payload: { ...location, _accountName: accountName },
    }));

  const result = await replaceLocationsCache(rows);
  const accounts = new Set(entries.map((e) => e.accountName)).size;

  return {
    fetched: rows.length,
    accounts,
    durationMs: Date.now() - startedAt,
    ...result,
  };
}

/**
 * True when the cache is empty or old enough to be worth refreshing.
 */
export async function isLocationsCacheStale() {
  const meta = await getLocationsCacheMeta();
  if (!meta.available) return false; // no Postgres — nothing to refresh into
  if (meta.count === 0) return true;
  if (!meta.lastSyncedAt) return true;
  return Date.now() - new Date(meta.lastSyncedAt).getTime() > STALE_AFTER_MS;
}

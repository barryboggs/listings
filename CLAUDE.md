# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # next dev — http://localhost:3000
npm run build    # next build (uses .next/)
npm run start    # serve production build
npm run lint     # next lint
```

There is no test framework configured. The project is plain JavaScript (no TypeScript), using Next.js 14 App Router with `jsconfig.json` mapping `@/*` to the repo root (e.g. `import { ... } from "@/lib/google-bp"`).

`npm run build` fails on the exFAT `E:` drive (`EISDIR readlink` from Next's tracer). To build locally, copy the tree to an NTFS path first; syntax checks can run in place with Next's SWC (`node_modules/next/dist/build/swc`).

Required env vars (see `.env.example`):
- `JWT_SECRET` — random ≥32 chars. There is a hardcoded fallback in `lib/auth.js` and `middleware.js`; never rely on it in production.
- `GOOGLE_BP_CLIENT_ID` / `GOOGLE_BP_CLIENT_SECRET` — Google OAuth client for the Business Profile APIs. Without them the app runs in **demo mode** (seed data from `lib/data.js`, writes return fake success). With them, an admin must still **connect a Google account once** (Admin page → Connect Google, or `/api/auth/google-bp/start`); until then the connection state is `not_connected` and reads/writes return a clear error instead of demo data.
- `POSTGRES_URL` / `DATABASE_URL` (any of the four Vercel Postgres vars) — strongly recommended. Without it `lib/db.js` falls back to in-memory storage (users, shop numbers, the OAuth token) and the locations cache is unavailable, so every list request walks Google.
- `CRON_SECRET` — Vercel sets it; the two crons accept `Authorization: Bearer $CRON_SECRET`.
- `BLOB_READ_WRITE_TOKEN` — optional, drag-drop uploads on Listing Photos and large review exports.
- `ANTHROPIC_API_KEY` — optional, review theme report.

To initialize Postgres tables, an admin must POST `/api/db` once after deploying with the env var set. Every statement is `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, so re-running is always safe. Routes that write new columns call `initDatabase()` defensively first. Tables: `lm_users`, `lm_activity`, `lm_shop_numbers`, `lm_oauth_tokens`, `lm_locations`, `lm_gbp_photo_pushes`, `lm_gbp_post_pushes`, `lm_gbp_hours_pushes`, `lm_reviews`, `lm_review_enrichments`, `lm_integration_secrets` (legacy, unused). `lm_pending_pushes` and `lm_image_pushes` may still exist in production from the Semrush era; nothing reads or creates them.

## Migration note (December 2026) — Semrush retired

The app used to be a proxy over the Semrush Listing Management API and distributed edits to 70+ directories through it. Driven Brands dropped Semrush; the app now talks **only to Google Business Profile**. Everything under `app/api/semrush/*`, `lib/semrush.js`, `lib/semrush-rich.js`, the Pending Approval queue (Semrush's manual approval step), the Map Markers page (fixing Semrush pins from Google) and the Semrush holiday import were removed. The GBP holiday import moved to `/dashboard/holiday-import`. Brand detection moved to `lib/brands.js`. Replace-in-flight callers: `/api/semrush/locations` → `/api/locations`, `/api/semrush/bulk-update` → `/api/locations/bulk-update`, `/api/semrush/refresh-locations` → `/api/locations/refresh`, `/api/semrush/categories` → `/api/locations/categories`, `/api/semrush/token` → `/api/gbp/status`, `/api/semrush/bulk-image` → `/api/gbp/bulk-photo`.

Fields with no Google equivalent were dropped from the UI: featured message, YouTube video, Instagram/X handles, suppress-address. Google's `storeCode` (read-only in the UI) is now the strongest shop-number match. Semrush's cross-directory sync errors have no Google equivalent; the Listing Health page now shows Google's own signals (see "Issues" below).

## Architecture

Next.js App Router app that acts as a **multi-tenant front end over the Google Business Profile APIs**. One company-wide Google connection (an admin's OAuth token with Manager access to every Business Profile account); the app's own JWT auth gates who can use it and which brands they can edit.

### Request flow

```
Browser → JWT cookie (auth-token) → middleware.js → API route → lib/google-bp.js → Google APIs
                                                  ↘ lib/db.js (locations cache, shop numbers, audit tables)
```

- `middleware.js` only gates `/dashboard/*` and `/login`. **API routes verify the JWT themselves** (`verifyToken(cookies.get("auth-token"))`) — never assume middleware ran.
- The Google token is read by `googleBpFetch()` in `lib/google-bp.js`, which auto-refreshes on expiry/401 and retries 429/5xx with 2s then 5s backoff. Tokens persist in `lm_oauth_tokens` (provider `google_bp`). Nothing about Google reaches the browser.
- Every state-changing route calls `logActivity(...)` from `lib/db.js` so the activity log captures user attribution.

### Google APIs in use (`lib/google-bp.js`)

| API | Base | Used for |
| --- | --- | --- |
| Account Management v1 | `mybusinessaccountmanagement.googleapis.com/v1` | `listAccounts()` — the accounts the connected user manages; also the status ping |
| Business Information v1 | `mybusinessbusinessinformation.googleapis.com/v1` | `listLocations` / `listAllGbpLocations` (100 per page, `readMask`), `getGbpLocation`, `updateGbpLocation` (`PATCH locations/{id}?updateMask=`), `searchGbpCategories` (`/categories?filter=displayName=…`), special hours helpers |
| My Business v4 | `mybusiness.googleapis.com/v4` | media (photos), local posts, reviews |

Quotas: about 300 requests/minute per project and 10 edits/minute per profile. Every bulk route spaces calls 250ms apart, caps at 50 items per request, stops at a **60s time budget** and returns the unprocessed ids (`remainingLocationIds` / `remainingShopIds`) for the browser to re-queue. Keep that pattern for new bulk routes — Vercel kills a function at `maxDuration` and the browser then gets an HTML page it cannot parse.

Google replaces a masked field **whole**. Changing the city means re-sending the full `storefrontAddress`; changing the phone re-sends `additionalPhones`. `appChangesToGbpPatch(changes, current)` handles this when given the location's current raw payload, which the routes fetch from the cache (`getCachedLocationsByIds`) or live.

### Connection states and the demo fallback (load-bearing)

`getGoogleBpStatus().state` is one of `no_credentials` (no client id/secret → **demo mode**), `not_connected` (credentials, no token yet), `untested`, `healthy`, `failing`. Routes behave as follows:
- `GET /api/locations` returns `LOCATIONS` from `lib/data.js` in demo mode. When `not_connected` it serves the cache if populated, else `{ locations: [], source: "not_connected", message }`. A live Google failure returns `source: "error"` with the message; it does **not** show demo data.
- `PUT /api/locations/[id]` and `PUT /api/locations/bulk-update` return a fake success in demo mode and 412 when `not_connected`.
- The header badge in `app/dashboard/layout.js` reads `/api/gbp/status` (which pings Google first) and shows Demo Mode / Not Connected / Google Live / Google Error.

Keep the demo fallback when adding Google-touching routes — the UI assumes it.

### Permissions model

Encoded in the JWT payload, derived from `lib/auth.js` `DEMO_USERS` or the `lm_users` table:
- `role`: `admin` | `manager` | `editor` | `viewer` (see `ROLES` in `lib/data.js`).
- `brands`: array of brand IDs (e.g. `["carstar", "take5"]`) or `["*"]` for all.
- Routes filter locations with `user.brands.includes("*") || user.brands.includes(loc.brand)`.
- Admin/manager-only routes check `user.role` directly; admin-only routes (user CRUD, `/api/db`, `DELETE /api/activity`, GBP mapping sync) reject everything else.

### Canonical location ID

`location.id` is the **bare numeric Google location id** (so it fits in a URL path segment); `location.gbpName` is the full resource name `locations/{id}`. Google resource names are what the database stores: `lm_locations.location_id` and `lm_shop_numbers.gbp_location_id` are `locations/{id}`, `gbp_account_id` is `accounts/{id}`. `fullLocationName()` / `bareLocationId()` in `lib/gbp-locations.js` convert; `lib/google-bp.js` helpers accept either form. Pre-Google columns `semrush_location_id` / `semrush_new_id` remain on `lm_shop_numbers` but nothing reads them.

### Data shape: app ↔ Google (`lib/gbp-locations.js`)

- `appLocationFromGbp(raw, accountName)` — Google Location → app shape. Flattens `storefrontAddress` to `address`/`city`/`state`/`zip`/`countryCode`, `regularHours.periods` to `businessHours: { monday: [{from,to}], … }` (24:00 reads as `"00:00"`), `specialHours` to `holidayHours` entries `{ type: CLOSED | OPENED_ALL_DAY | RANGE, day, times? }` (multi-day periods expand to one entry per day), `openInfo.status` to `status: "active" | "temp_closed" | "closed"`, categories to `categories: [{id, name}]` + `categoryIds`, `profile.description` to `description`, plus `storeCode`, `labels`, `coordinates` (latlng), `mapsUri`, `placeId`, `issues`.
- `appChangesToGbpPatch(changes, current)` — app-shape change set → `{ location, updateMask }`. Only keys present in `changes` enter the mask. Website + urlParams collapse to `websiteUri` and must travel together (params alone throw — they would erase the website). `status` maps to `openInfo.status` (`OPEN` / `CLOSED_TEMPORARILY`); Google has no reopen date. `categoryIds[0]` is the primary category; an empty list throws.
- `LOCATION_READ_MASK` — the `readMask` every list/get uses. Add new fields here when the UI needs them.
- `locationIssues(raw)` — see Listing Health below.

### Issues (what replaced Semrush sync errors)

`location.issues` is `[{ code, severity: "error" | "warn", message }]` derived from Google's own metadata: `PENDING_EDITS` (`metadata.hasPendingEdits`), `GOOGLE_UPDATED` (`metadata.hasGoogleUpdated` — Google suggests different values), `DUPLICATE`, `NOT_VERIFIED` (`hasVoiceOfMerchant === false`), `CLOSED_PERMANENTLY`, `NO_HOURS`. The same rules live in SQL inside `getCachedLocationsSummary()` for the dashboard counts — **change both together**. The dashboard's "Needs Attention" card and `/dashboard/health` read these; the summary payload key is `statusCounts.withIssues`.

### Locations cache (`lm_locations`) — read this before touching the locations route

Google lists locations per account, 100 per page, with no brand filter, so the full list is a few dozen sequential requests (~15s for a few thousand shops). It runs on a cron; the app reads from `lm_locations`.

- **Table**: `location_id` PK (`locations/{id}`), `brand`, `payload` JSONB, `synced_at`. `payload` is the **raw Google Location object plus `_accountName`** ("accounts/…"), not the app shape, so `appLocationFromGbp` owns the read-time transform (transform changes need no resync) and write-through can merge the Location Google returns from a PATCH.
- **`brand` is computed by `detectBrand()` (`lib/brands.js`) at sync time** so it can be indexed. Adding a brand to `BRAND_PATTERNS` needs a resync before it is filterable.
- **Refresh**: `GET|POST /api/locations/refresh` (`maxDuration = 300`). Auth is admin/manager cookie **or** `Authorization: Bearer $CRON_SECRET`. Scheduled `0 */2 * * *` in `vercel.json`; also the "Refresh now" link under the locations table. Requires a connected Google account (412 otherwise).
- **Truncation guard** in `replaceLocationsCache()`: the stale-row prune is skipped when the incoming set is under 80% of what is cached. It also deletes any row whose id is not a `locations/…` name (Semrush-era rows) before counting, so the first Google sync starts clean.
- **Write-through**: `patchCachedLocations([name], fieldsOrLocation)` shallow-merges into the payload after a successful PATCH. Routes pass the Location Google returned (full resource), falling back to the fields sent. Top-level merge mirrors `updateMask` semantics.
- **`GET /api/locations` query params**: none → every visible location; `?brand=a,b` → indexed per-brand lookup; `?summary=1` → brand counts + status distribution (`total`, `healthy`, `withIssues`, `tempClosed`) with no rows. Cached responses carry `cachedAt`.
- **Fallbacks**: an empty or unreadable cache falls through to the live Google walk.

**Gotcha if you edit the summary SQL**: Google omits optional keys entirely, so `payload->'metadata'->>'hasPendingEdits'` is SQL `NULL` on most rows. Every flag is wrapped in `COALESCE(..., false)` and the array check in `CASE` — otherwise `NOT NULL` is `NULL` and `FILTER` silently drops every clean location from `healthy`.

### Single edit: `PUT /api/locations/[id]`

`components/EditModal.js` computes a diff across all tabs (details, hours incl. holiday hours, status, description, categories) and the parent sends `{ id, name, brand, shopId, changes }`. The route builds one PATCH, fetches the current payload first when the change touches a whole-object field (address parts, phone, status), writes through to the cache, and logs activity. No per-field fetch happens when the modal opens — everything it shows is in the list payload. Category search is the only request (`/api/locations/categories?q=…&country=…`, debounced; Google prefix-matches the display name; the full catalog is too large to preload).

### Bulk updates: `PUT /api/locations/bulk-update`

`components/BulkModal.js` sends ≤50 ids per call and re-queues `remainingLocationIds`. Fields: `hours`, `phone`, `phone_per_location`, `website`, `url_params` (joined onto each shop's existing base URL; shops without a website are `SKIPPED`), `status` (`{ status: "active" | "temp_closed" }`), `holiday_hours` (the entry is **merged** into the profile's current special hours via `mergeSpecialHours` — other dates are kept), `description`, `category_append` (`{ categoryIds }`, union with current, max 10, primary preserved). Per-item result states: `UPDATED | UNCHANGED | FAILED | SKIPPED`; `UNCHANGED` means nothing needed writing (already in that state / already had the categories).

### Holiday hours import (`/dashboard/holiday-import`)

CSV `Franchise ID, Holiday, Holiday Open, Holiday Close [, Holiday 2, ...]`, parsed by `lib/holiday-csv.js`. Open/Close of `REMOVE` deletes that date from the profile. `POST /api/gbp/holiday-import` previews (matches Franchise IDs to `lm_shop_numbers` rows with a `gbp_location_id`; `unmatched` vs `noGbp`); `POST /api/gbp/holiday-push` `{ batchId, updates }` ≤50 per call reads each profile's current special hours, merges only the CSV's dates (`lib/gbp-hours.js`, pure), drops already-ended periods, skips unchanged profiles, and audits `before`/`after` in `lm_gbp_hours_pushes`. Google's `SpecialHourPeriod` shape: `{ startDate: {year,month,day}, endDate, closed?: true | openTime: {hours,minutes?}, closeTime }`; midnight close is `closeTime { hours: 24 }`. Special hours cannot be set on a profile without regular hours.

### Bulk listing-photo push (`/dashboard/listings-photos` → `/api/gbp/bulk-photo`)

`POST accounts/{a}/locations/{l}/media` with `{ mediaFormat: "PHOTO", locationAssociation: { category }, sourceUrl, description? }`. **Google fetches `sourceUrl` itself**, so it must be public (Vercel Blob URLs are; `app/api/upload-image-blob` resizes to 1200px first). Categories exposed: ADDITIONAL (default), EXTERIOR, INTERIOR, TEAMS, AT_WORK, PRODUCT, COVER, PROFILE (the last two replace the profile's cover/logo — the UI confirms first; COVER accepts no description). Targets are shops with both `gbp_location_id` and `gbp_account_id`; others are `skipped`. Every attempt is a row in `lm_gbp_photo_pushes` (PENDING → SUCCESS|FAILED, with `media_resource_name` and `google_url`). Skip-mode filters out shops with a SUCCESS row for the exact source URL; re-uploading the same file yields a new Blob URL, so a deliberate redo bypasses it.

### GBP posts, reviews

Unchanged by the migration. `/dashboard/gbp-posts` → `/api/gbp/bulk-post` (STANDARD + OFFER, per-shop outcomes, `remainingShopIds`), `/api/gbp/cleanup-expired-offers` cron deletes ended offers; `/dashboard/reviews` → review sync, monthly theme report (Claude), quarterly CSV export to Blob. See the route docblocks.

### Brand detection

`detectBrand()` in `lib/brands.js` runs ordered substring matches against title + website. Accepts app shape (`{ name, website }`) or Google shape (`{ title, websiteUri }`). **Order matters**: Canadian variants (`carstar-ca`, `take5-ca`, `maaco-ca`) must come before their US counterparts because the US patterns are substrings of the Canadian ones. When adding a new brand, add it to `BRAND_PATTERNS` AND to `BRANDS` in `lib/data.js` (display name + colour), then refresh the cache. `getBrandConfig()` fabricates a deterministic colour for unknown brands rather than crash.

### Shop numbers

Driven Brands' internal "Shop ID" lives in `lm_shop_numbers`; `gbp_location_id` + `gbp_account_id` link a shop to its profile. Three ways to populate the link:
1. **Admin → Sync GBP mappings** (`POST /api/db/sync-gbp-mappings`, admin): walks Google directly and matches by **store code** → website URL → phone → address+city. Sets both ids. Run after importing shops.
2. **Shop Numbers → import / Re-Match All** (`/api/shops`, admin): same strategies against the app's location list (client sends only the matching fields to stay under Vercel's 4.5 MB body limit).
3. **Inline assign** on the Shop Numbers page (`/api/shop-numbers` `assign`) for profiles with no shop number.

`GET /api/locations` merges `shopId` onto each location (`mergeShopNumbers`): by `gbp_location_id`, then Google `storeCode` equals `shop_id`, then URL/phone fallbacks. Brands that fill in Google's store code with the shop id get matched without any sync.

### Password management

Admin-set passwords mark `lm_users.password_temp = TRUE`. On next login `app/dashboard/layout.js` redirects to `/dashboard/account` in "forced" mode; `PATCH /api/account/password` clears the flag. Voluntary changes require the current password.

### Listing Health view

`/dashboard/health` filters `/api/locations` to rows with `issues.length > 0`, with chips per issue code and a severity-first sort. Clicking a row opens `EditModal` on the `issues` tab. Pending edits clear on Google's side; Google-suggested updates are accepted or rejected in Business Profile Manager (saving the field here re-asserts the app's value).

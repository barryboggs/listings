import { DEMO_USERS } from "@/lib/auth";
import { ACTIVITY_LOG as SEED_ACTIVITY } from "@/lib/data";

/**
 * Database layer for Vercel Postgres (Neon).
 *
 * IMPORTANT: @vercel/postgres is lazy-loaded to avoid build-time connection
 * attempts that hang the Next.js build process. The `db()` helper returns
 * the sql tagged template only when actually called at runtime.
 *
 * Tables:
 *   - lm_users: team members with roles and brand access
 *   - lm_activity: audit log of all API actions
 *   - lm_shop_numbers: Driven Brands shop # ↔ Google Business Profile location
 *     mapping (gbp_account_id + gbp_location_id). Legacy semrush_* columns
 *     remain on the table from the pre-Google era but nothing reads them.
 *   - lm_oauth_tokens: persisted Google OAuth tokens (provider 'google_bp');
 *     survives cold starts and refresh-token rotation
 *   - lm_locations: cached mirror of every GBP location (raw Location JSON +
 *     brand), refreshed by cron — every read path serves from here
 *   - lm_gbp_photo_pushes: audit log of bulk photo pushes (v4 media API)
 *   - lm_gbp_post_pushes: audit log of bulk local posts
 *   - lm_gbp_hours_pushes: audit log of holiday-hours CSV imports
 *   - lm_reviews / lm_review_enrichments: synced Google reviews + AI themes
 *   - lm_integration_secrets: legacy, unused since the token broker retired
 *
 * Falls back to in-memory storage if no Postgres connection is available.
 */

// ---------------------------------------------------------------------------
// Lazy Postgres import
// ---------------------------------------------------------------------------

let _sql = null;

async function db() {
  if (!_sql) {
    const mod = await import("@vercel/postgres");
    _sql = mod.sql;
  }
  return _sql;
}

// ---------------------------------------------------------------------------
// In-memory fallback
// ---------------------------------------------------------------------------

let memUsers = null;
let memActivity = null;

function getMemUsers() {
  if (!memUsers) memUsers = DEMO_USERS.map(({ password, ...u }) => ({ ...u }));
  return memUsers;
}

function getMemActivity() {
  if (!memActivity) memActivity = [...SEED_ACTIVITY];
  return memActivity;
}

export function hasPostgres() {
  return !!(
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.DATABASE_URL_UNPOOLED
  );
}

// ---------------------------------------------------------------------------
// Schema initialization
// ---------------------------------------------------------------------------

export async function initDatabase() {
  if (!hasPostgres()) {
    return { initialized: false, reason: "No Postgres connection configured" };
  }

  try {
    const sql = await db();

    await sql`
      CREATE TABLE IF NOT EXISTS lm_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT,
        role TEXT NOT NULL DEFAULT 'editor',
        initials TEXT,
        brands JSONB NOT NULL DEFAULT '[]',
        created_at TEXT
      )
    `;

    // password_temp marks passwords set by an admin (create or reset) so the
    // user is forced to change it on next login. Cleared when the user
    // changes their own password via /api/account/password.
    await sql`
      ALTER TABLE lm_users ADD COLUMN IF NOT EXISTS password_temp BOOLEAN DEFAULT FALSE
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS lm_activity (
        id TEXT PRIMARY KEY,
        time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        username TEXT NOT NULL,
        action TEXT NOT NULL,
        location TEXT,
        brand TEXT,
        details TEXT
      )
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS lm_shop_numbers (
        shop_id TEXT PRIMARY KEY,
        brand TEXT NOT NULL,
        street_address TEXT,
        address2 TEXT,
        city TEXT,
        country TEXT,
        state TEXT,
        zip TEXT,
        phone TEXT,
        website TEXT,
        semrush_location_id TEXT,
        matched_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    // Phase 1: maps old-API semrush_location_id → new-API location_id.
    // Populated by POST /api/db/sync-rich-mappings (admin only).
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS semrush_new_id TEXT
    `;
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS rich_matched_at TIMESTAMPTZ
    `;

    await sql`
      CREATE INDEX IF NOT EXISTS idx_shop_numbers_semrush_id ON lm_shop_numbers(semrush_location_id)
    `;

    await sql`
      CREATE INDEX IF NOT EXISTS idx_shop_numbers_brand ON lm_shop_numbers(brand)
    `;

    await sql`
      CREATE INDEX IF NOT EXISTS idx_shop_numbers_new_id ON lm_shop_numbers(semrush_new_id)
    `;

    // Shop → Google Business Profile mapping. gbp_location_id is the full
    // resource name ("locations/123") and gbp_account_id its parent
    // ("accounts/456"); together they form the v4 media/posts URL path:
    // accounts/{gbp_account_id}/locations/{gbp_location_id}/media
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS gbp_account_id TEXT
    `;
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS gbp_location_id TEXT
    `;
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS gbp_matched_at TIMESTAMPTZ
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_shop_numbers_gbp ON lm_shop_numbers(gbp_location_id)
    `;
    // Per-shop coordinates imported from the internal Driven Brands shop
    // database (legacy of the retired Map Markers page). Kept because rows
    // carry data; nothing writes them any more.
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION
    `;
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION
    `;
    await sql`
      ALTER TABLE lm_shop_numbers ADD COLUMN IF NOT EXISTS coordinates_updated_at TIMESTAMPTZ
    `;

    // Provider-keyed. Only `google_bp` rows are written now.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_oauth_tokens (
        provider TEXT PRIMARY KEY,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        expires_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;


    // Per-shop audit log of GBP Media API photo pushes. One row per push;
    // state moves from PENDING → SUCCESS|FAILED as the bulk run progresses.
    // Drives the Listing Photos page's history panel and its skip-mode.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_gbp_photo_pushes (
        id BIGSERIAL PRIMARY KEY,
        shop_id TEXT,
        brand TEXT,
        gbp_account_id TEXT NOT NULL,
        gbp_location_id TEXT NOT NULL,
        source_url TEXT NOT NULL,
        category TEXT NOT NULL,
        pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        pushed_by TEXT,
        state TEXT NOT NULL DEFAULT 'PENDING',
        media_resource_name TEXT,
        error_message TEXT
      )
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_pushes_time ON lm_gbp_photo_pushes (pushed_at DESC)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_pushes_state ON lm_gbp_photo_pushes (state)
    `;
    // Google-hosted URL of the stored photo (MediaItem.googleUrl) for the
    // history thumbnails. Added after the table shipped.
    await sql`
      ALTER TABLE lm_gbp_photo_pushes ADD COLUMN IF NOT EXISTS google_url TEXT
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_pushes_source ON lm_gbp_photo_pushes (source_url)
    `;

    // Per-shop audit log of GBP Local Post creates (the bulk-post feature).
    // One row per push, grouped into runs by batch_id so a whole bulk push
    // can be surfaced together in the history UI or reversed via the
    // "delete this post from all shops" undo action. post_body stores the
    // full JSON payload we sent to Google, which is enough to reconstruct
    // what was posted without adding a dozen typed columns per topic type.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_gbp_post_pushes (
        id BIGSERIAL PRIMARY KEY,
        batch_id TEXT NOT NULL,
        shop_id TEXT,
        brand TEXT,
        gbp_account_id TEXT NOT NULL,
        gbp_location_id TEXT NOT NULL,
        topic_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        post_body JSONB,
        pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        pushed_by TEXT,
        state TEXT NOT NULL DEFAULT 'PENDING',
        gbp_post_name TEXT,
        gbp_post_state TEXT,
        error TEXT
      )
    `;
    // Populated for OFFER pushes; used by /api/gbp/cleanup-expired-offers
    // to find posts whose validity has ended. Indexed so the daily cron's
    // WHERE clause is cheap even with hundreds of thousands of rows.
    await sql`
      ALTER TABLE lm_gbp_post_pushes ADD COLUMN IF NOT EXISTS offer_end_date DATE
    `;
    // The composer's own app-shape post (summary, mediaUrl, cta / offer
    // fields, per-shop URL-mode flags) as sent to /api/gbp/bulk-post.
    // `post_body` is Google's per-shop body AFTER URL resolution, which
    // can't be turned back into composer fields exactly; this column is
    // what "Repost" reloads. NULL on rows written before it existed —
    // those fall back to a best-effort recovery from post_body.
    await sql`
      ALTER TABLE lm_gbp_post_pushes ADD COLUMN IF NOT EXISTS post_payload JSONB
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_post_pushes_time ON lm_gbp_post_pushes (pushed_at DESC)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_post_pushes_batch ON lm_gbp_post_pushes (batch_id)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_post_pushes_state ON lm_gbp_post_pushes (state)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_post_pushes_offer_end ON lm_gbp_post_pushes (offer_end_date) WHERE offer_end_date IS NOT NULL
    `;

    // GBP holiday-hours import audit. One row per (shop, import batch).
    // `before` / `after` hold the full specialHourPeriods lists so a bad
    // import can be reversed by writing `before` back.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_gbp_hours_pushes (
        id BIGSERIAL PRIMARY KEY,
        batch_id TEXT NOT NULL,
        shop_id TEXT,
        brand TEXT,
        gbp_location_id TEXT NOT NULL,
        entries JSONB,
        before JSONB,
        after JSONB,
        state TEXT NOT NULL,
        error TEXT,
        pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        pushed_by TEXT
      )
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_hours_pushes_batch ON lm_gbp_hours_pushes (batch_id)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_gbp_hours_pushes_time ON lm_gbp_hours_pushes (pushed_at DESC)
    `;

    // GBP reviews cache. One row per Google review, keyed by the full
    // review resource name ("accounts/x/locations/y/reviews/z") which is
    // globally unique and immutable. Sync is manual — admin clicks a
    // button, we upsert on conflict so already-synced reviews get
    // updated ratings/comments if the customer edited them.
    // Timestamps mirror Google's field names ISO'd to timestamptz.
    // `google_created_at` drives the monthly-report aggregation window.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_reviews (
        review_name TEXT PRIMARY KEY,
        shop_id TEXT,
        brand TEXT,
        gbp_account_id TEXT NOT NULL,
        gbp_location_id TEXT NOT NULL,
        rating INT,
        comment TEXT,
        reviewer_display_name TEXT,
        reviewer_profile_photo_url TEXT,
        google_created_at TIMESTAMPTZ NOT NULL,
        google_updated_at TIMESTAMPTZ,
        reply_comment TEXT,
        reply_updated_at TIMESTAMPTZ,
        last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_reviews_brand_created ON lm_reviews (brand, google_created_at DESC)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_reviews_shop ON lm_reviews (shop_id)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_reviews_gbp_location ON lm_reviews (gbp_location_id)
    `;

    // AI-driven enrichment layer atop lm_reviews. Themes are stored as
    // JSONB — each element is { tag: string, sentiment: "positive" |
    // "negative" | "neutral", quote: string }. Reviews commonly mix
    // positive and negative signals ("friendly staff but slow"); one
    // top-level sentiment loses that. Per-theme sentiment lets the
    // report split "top positive themes" from "top negative themes"
    // cleanly. `model` tracks which model produced the enrichment so a
    // future upgrade to a better model can re-enrich only rows below
    // the new version.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_review_enrichments (
        review_name TEXT PRIMARY KEY,
        themes JSONB NOT NULL,
        model TEXT NOT NULL,
        enriched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_review_enrichments_time ON lm_review_enrichments (enriched_at DESC)
    `;


    // Integration token-broker secrets. Single row per provider (currently
    // only "semrush"). Stores bcrypt hash, not plaintext — plaintext is
    // shown to the admin ONCE at generation time and never recoverable
    // afterward. `hint` is the last 4 chars of plaintext so the admin can
    // distinguish rotated secrets visually.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_integration_secrets (
        provider TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        hint TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by TEXT,
        last_used_at TIMESTAMPTZ
      )
    `;

    // Cached mirror of every Google Business Profile location. Google lists
    // locations per account, 100 per page, with no brand filter, so building
    // the full list is a few dozen sequential requests (~15s). This table is
    // what the app reads instead; a cron repopulates it (see
    // lib/locations-cache.js).
    //
    // location_id is the full resource name ("locations/123"). `payload`
    // holds the raw Google Location object plus `_accountName`
    // ("accounts/456"), not the app shape — lib/gbp-locations.js owns the
    // app-shape transform at read time, and write-through merges the
    // Location Google returns from a PATCH.
    //
    // `brand` is computed by detectBrand() at sync time so it can be
    // indexed and filtered in SQL. Adding a new brand to BRAND_PATTERNS
    // therefore needs a resync before it is filterable.
    await sql`
      CREATE TABLE IF NOT EXISTS lm_locations (
        location_id TEXT PRIMARY KEY,
        brand TEXT,
        payload JSONB NOT NULL,
        synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_locations_brand ON lm_locations (brand)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_locations_synced ON lm_locations (synced_at DESC)
    `;

    const { rows: uc } = await sql`SELECT COUNT(*) as count FROM lm_users`;
    if (parseInt(uc[0].count) === 0) {
      for (const user of DEMO_USERS) {
        await sql`
          INSERT INTO lm_users (id, name, email, password, role, initials, brands, created_at)
          VALUES (${user.id}, ${user.name}, ${user.email}, ${user.password}, ${user.role}, ${user.initials}, ${JSON.stringify(user.brands)}, ${user.createdAt})
        `;
      }
    }

    const { rows: ac } = await sql`SELECT COUNT(*) as count FROM lm_activity`;
    if (parseInt(ac[0].count) === 0) {
      for (const entry of SEED_ACTIVITY) {
        await sql`
          INSERT INTO lm_activity (id, time, username, action, location, brand, details)
          VALUES (${entry.id}, ${entry.time}, ${entry.user}, ${entry.action}, ${entry.location}, ${entry.brand}, ${entry.details || ''})
        `;
      }
    }

    return { initialized: true };
  } catch (error) {
    console.error("Database init error:", error.message);
    return { initialized: false, reason: error.message };
  }
}

// ---------------------------------------------------------------------------
// Users CRUD
// ---------------------------------------------------------------------------

export async function getUsers() {
  if (!hasPostgres()) return getMemUsers();
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT id, name, email, role, initials, brands, created_at as "createdAt"
      FROM lm_users ORDER BY created_at ASC
    `;
    return rows.map((r) => ({ ...r, brands: typeof r.brands === "string" ? JSON.parse(r.brands) : r.brands }));
  } catch {
    return getMemUsers();
  }
}

export async function createUser(userData) {
  if (!hasPostgres()) {
    const users = getMemUsers();
    const newUser = {
      id: `usr-${Date.now()}`,
      name: userData.name,
      email: userData.email,
      role: userData.role || "editor",
      initials: userData.initials || userData.name.slice(0, 2).toUpperCase(),
      brands: userData.brands || [],
      createdAt: new Date().toISOString().split("T")[0],
    };
    memUsers.push(newUser);
    return newUser;
  }

  const sql = await db();
  const id = `usr-${Date.now()}`;
  const createdAt = new Date().toISOString().split("T")[0];
  const initials = userData.initials || userData.name.slice(0, 2).toUpperCase();

  // Admin-set passwords are always temp — the user is forced to change
  // it on their next login via the dashboard layout's redirect.
  await sql`
    INSERT INTO lm_users (id, name, email, password, role, initials, brands, created_at, password_temp)
    VALUES (${id}, ${userData.name}, ${userData.email}, ${userData.password || 'changeme'}, ${userData.role || 'editor'}, ${initials}, ${JSON.stringify(userData.brands || [])}, ${createdAt}, TRUE)
  `;

  return { id, name: userData.name, email: userData.email, role: userData.role || "editor", initials, brands: userData.brands || [], createdAt };
}

export async function updateUser(userId, userData) {
  if (!hasPostgres()) {
    const users = getMemUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error("User not found");
    memUsers[idx] = { ...memUsers[idx], ...userData };
    return memUsers[idx];
  }

  const sql = await db();
  // password is only updated when explicitly provided (admin used the
  // "Reset Password" flow); otherwise COALESCE leaves the existing one.
  // When a password IS provided here, it's coming from an admin reset,
  // so we also mark password_temp = TRUE to force the user to change it.
  const isPasswordReset = !!userData.password;
  await sql`
    UPDATE lm_users
    SET name = COALESCE(${userData.name}, name),
        email = COALESCE(${userData.email}, email),
        role = COALESCE(${userData.role}, role),
        initials = COALESCE(${userData.initials}, initials),
        brands = COALESCE(${JSON.stringify(userData.brands)}, brands),
        password = COALESCE(${userData.password || null}, password),
        password_temp = CASE WHEN ${isPasswordReset} THEN TRUE ELSE password_temp END
    WHERE id = ${userId}
  `;

  const { rows } = await sql`SELECT id, name, email, role, initials, brands, created_at as "createdAt" FROM lm_users WHERE id = ${userId}`;
  if (rows.length === 0) throw new Error("User not found");
  const r = rows[0];
  return { ...r, brands: typeof r.brands === "string" ? JSON.parse(r.brands) : r.brands };
}

/**
 * Self-service password change. Sets the new password and clears the
 * password_temp flag so the user is no longer forced to change it.
 *
 * Pass `currentPassword` for voluntary changes — caller must verify it
 * matches before invoking this. For forced-change-on-first-login flows
 * the caller can skip the verification since the user just authenticated.
 *
 * @returns {Promise<boolean>}
 */
export async function updateOwnPassword(userId, newPassword) {
  if (!userId || !newPassword) throw new Error("userId and newPassword are required");

  if (!hasPostgres()) {
    const users = getMemUsers();
    const idx = users.findIndex((u) => u.id === userId);
    if (idx === -1) throw new Error("User not found");
    memUsers[idx] = { ...memUsers[idx], password: newPassword, password_temp: false };
    return true;
  }

  const sql = await db();
  const { rowCount } = await sql`
    UPDATE lm_users
    SET password = ${newPassword}, password_temp = FALSE
    WHERE id = ${userId}
  `;
  if (rowCount === 0) throw new Error("User not found");
  return true;
}

/**
 * Look up a user's plaintext password for current-password verification
 * on self-service change. Postgres-only — for memory mode we read from
 * DEMO_USERS in findUserByEmail.
 *
 * @returns {Promise<{ password: string, password_temp: boolean } | null>}
 */
export async function getUserAuthFields(userId) {
  if (!hasPostgres()) {
    const users = getMemUsers();
    const u = users.find((x) => x.id === userId);
    if (!u) return null;
    return { password: u.password || null, password_temp: !!u.password_temp };
  }
  try {
    const sql = await db();
    const { rows } = await sql`SELECT password, password_temp FROM lm_users WHERE id = ${userId}`;
    if (rows.length === 0) return null;
    return { password: rows[0].password, password_temp: !!rows[0].password_temp };
  } catch {
    return null;
  }
}

export async function deleteUser(userId) {
  if (!hasPostgres()) {
    const users = getMemUsers();
    const target = users.find((u) => u.id === userId);
    if (!target) throw new Error("User not found");
    if (target.role === "admin") throw new Error("Cannot remove admin users");
    memUsers = users.filter((u) => u.id !== userId);
    return true;
  }

  const sql = await db();
  const { rows } = await sql`SELECT role FROM lm_users WHERE id = ${userId}`;
  if (rows.length === 0) throw new Error("User not found");
  if (rows[0].role === "admin") throw new Error("Cannot remove admin users");
  await sql`DELETE FROM lm_users WHERE id = ${userId}`;
  return true;
}

export async function findUserByEmail(email) {
  if (!hasPostgres()) {
    return DEMO_USERS.find((u) => u.email === email) || null;
  }

  try {
    const sql = await db();
    const { rows } = await sql`SELECT * FROM lm_users WHERE email = ${email}`;
    if (rows.length === 0) return null;
    const r = rows[0];
    return { ...r, brands: typeof r.brands === "string" ? JSON.parse(r.brands) : r.brands, createdAt: r.created_at };
  } catch {
    return DEMO_USERS.find((u) => u.email === email) || null;
  }
}

// ---------------------------------------------------------------------------
// Activity CRUD
// ---------------------------------------------------------------------------

export async function getActivity(limit = 100) {
  if (!hasPostgres()) return getMemActivity().slice(0, limit);

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT id, time, username as "user", action, location, brand, details
      FROM lm_activity ORDER BY time DESC LIMIT ${limit}
    `;
    return rows;
  } catch {
    return getMemActivity().slice(0, limit);
  }
}

export async function logActivity({ user, action, location, brand, details }) {
  const id = `act-${Date.now()}`;
  const time = new Date().toISOString();

  if (!hasPostgres()) {
    const activity = getMemActivity();
    activity.unshift({ id, time, user, action, location, brand, details });
    if (activity.length > 200) memActivity = activity.slice(0, 200);
    return { id, time, user, action, location, brand, details };
  }

  try {
    const sql = await db();
    await sql`
      INSERT INTO lm_activity (id, time, username, action, location, brand, details)
      VALUES (${id}, ${time}, ${user}, ${action}, ${location || ''}, ${brand || 'unknown'}, ${details || ''})
    `;
    return { id, time, user, action, location, brand, details };
  } catch (error) {
    console.error("Activity log error:", error.message);
    const activity = getMemActivity();
    activity.unshift({ id, time, user, action, location, brand, details });
    return { id, time, user, action, location, brand, details };
  }
}

export async function clearActivity() {
  if (!hasPostgres()) {
    memActivity = [];
    return true;
  }

  try {
    const sql = await db();
    await sql`DELETE FROM lm_activity`;
    return true;
  } catch (error) {
    console.error("Clear activity error:", error.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Shop Numbers CRUD
// ---------------------------------------------------------------------------

let memShopNumbers = [];

export async function getShopNumbers() {
  if (!hasPostgres()) return memShopNumbers;

  try {
    const sql = await db();
    const { rows } = await sql`SELECT * FROM lm_shop_numbers ORDER BY brand, shop_id`;
    return rows;
  } catch {
    return memShopNumbers;
  }
}

export async function importShopNumbers(records) {
  if (!hasPostgres()) {
    memShopNumbers = records.map((r) => ({ ...r, created_at: new Date().toISOString() }));
    return { imported: records.length, errors: 0 };
  }

  const sql = await db();
  let imported = 0;
  let errors = 0;

  for (const r of records) {
    try {
      await sql`
        INSERT INTO lm_shop_numbers (shop_id, brand, street_address, address2, city, country, state, zip, phone, website)
        VALUES (${r.shop_id}, ${r.brand}, ${r.street_address || ''}, ${r.address2 || ''}, ${r.city || ''}, ${r.country || ''}, ${r.state || ''}, ${r.zip || ''}, ${r.phone || ''}, ${r.website || ''})
        ON CONFLICT (shop_id) DO UPDATE SET
          brand = EXCLUDED.brand,
          street_address = EXCLUDED.street_address,
          address2 = EXCLUDED.address2,
          city = EXCLUDED.city,
          country = EXCLUDED.country,
          state = EXCLUDED.state,
          zip = EXCLUDED.zip,
          phone = EXCLUDED.phone,
          website = EXCLUDED.website
      `;
      imported++;
    } catch (error) {
      console.error(`Shop import error for ${r.shop_id}:`, error.message);
      errors++;
    }
  }

  return { imported, errors };
}

export async function clearShopNumbers() {
  if (!hasPostgres()) {
    memShopNumbers = [];
    return true;
  }

  try {
    const sql = await db();
    await sql`DELETE FROM lm_shop_numbers`;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// OAuth token persistence
// ---------------------------------------------------------------------------
//
// Cold starts and serverless instance churn would otherwise lose any token
// pair obtained via refresh, falling back to the env-var bootstrap — which is
// dead the moment Semrush rotates the refresh token. Persisting here makes
// refresh actually stick across worker lifecycles.
//
// No in-memory fallback: when Postgres isn't configured, callers (lib/semrush)
// just keep using their module-scope cache as before, which is the pre-fix
// behavior. Without a DB there's nowhere to persist anyway.

export async function loadOauthTokens(provider = "semrush") {
  if (!hasPostgres()) return null;
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT access_token, refresh_token, expires_at
      FROM lm_oauth_tokens WHERE provider = ${provider}
    `;
    if (rows.length === 0) return null;
    return {
      accessToken: rows[0].access_token,
      refreshToken: rows[0].refresh_token || null,
      expiresAt: rows[0].expires_at ? new Date(rows[0].expires_at).toISOString() : null,
    };
  } catch (error) {
    console.error("loadOauthTokens error:", error.message);
    return null;
  }
}

export async function saveOauthTokens({ accessToken, refreshToken, expiresAt }, provider = "semrush") {
  if (!hasPostgres()) return false;
  if (!accessToken) return false;
  try {
    const sql = await db();
    await sql`
      INSERT INTO lm_oauth_tokens (provider, access_token, refresh_token, expires_at, updated_at)
      VALUES (${provider}, ${accessToken}, ${refreshToken || null}, ${expiresAt || null}, NOW())
      ON CONFLICT (provider) DO UPDATE SET
        access_token = EXCLUDED.access_token,
        refresh_token = EXCLUDED.refresh_token,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW()
    `;
    return true;
  } catch (error) {
    console.error("saveOauthTokens error:", error.message);
    return false;
  }
}

export async function clearOauthTokens(provider = "semrush") {
  if (!hasPostgres()) return false;
  try {
    const sql = await db();
    await sql`DELETE FROM lm_oauth_tokens WHERE provider = ${provider}`;
    return true;
  } catch (error) {
    console.error("clearOauthTokens error:", error.message);
    return false;
  }
}


// ---------------------------------------------------------------------------
// Shop ↔ GBP mapping
// ---------------------------------------------------------------------------

/**
 * Link one shop to its GBP location. Both ids are Google resource names
 * ("accounts/123", "locations/456"). Returns true if a row was updated.
 */
export async function setGbpMappingByShopId(shopId, gbpAccountId, gbpLocationId) {
  if (!shopId || !gbpLocationId) return false;

  if (!hasPostgres()) {
    const shop = memShopNumbers.find((s) => s.shop_id === shopId);
    if (shop) {
      shop.gbp_account_id = gbpAccountId || null;
      shop.gbp_location_id = gbpLocationId;
      shop.gbp_matched_at = new Date().toISOString();
      return true;
    }
    return false;
  }

  const sql = await db();
  const { rowCount } = await sql`
    UPDATE lm_shop_numbers
    SET gbp_account_id = ${gbpAccountId || null},
        gbp_location_id = ${gbpLocationId},
        gbp_matched_at = NOW()
    WHERE shop_id = ${shopId}
  `;
  return rowCount > 0;
}

/**
 * Record a single GBP photo-push attempt in the audit log. Called by the
 * Phase 3 bulk-push route per location. Returns the inserted row's id so
 * the route can update state from PENDING → SUCCESS|FAILED as the upload
 * resolves.
 */
let memGbpPushes = [];
let _memGbpPushId = 1;
let memGbpPostPushes = [];
let _memGbpPostPushId = 1;

export async function recordGbpPhotoPush({ shopId, brand, gbpAccountId, gbpLocationId, sourceUrl, category, pushedBy }) {
  if (!gbpLocationId || !sourceUrl || !category) {
    throw new Error("gbpLocationId, sourceUrl, and category are required");
  }

  if (!hasPostgres()) {
    const row = {
      id: _memGbpPushId++,
      shop_id: shopId || "",
      brand: brand || "",
      gbp_account_id: gbpAccountId || "",
      gbp_location_id: gbpLocationId,
      source_url: sourceUrl,
      category,
      pushed_at: new Date().toISOString(),
      pushed_by: pushedBy || "",
      state: "PENDING",
      media_resource_name: null,
      error_message: null,
    };
    memGbpPushes.unshift(row);
    return row.id;
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      INSERT INTO lm_gbp_photo_pushes
        (shop_id, brand, gbp_account_id, gbp_location_id, source_url, category, pushed_by, state)
      VALUES
        (${shopId || ''}, ${brand || ''}, ${gbpAccountId || ''}, ${gbpLocationId}, ${sourceUrl}, ${category}, ${pushedBy || ''}, 'PENDING')
      RETURNING id
    `;
    return rows[0]?.id || null;
  } catch (error) {
    console.error("recordGbpPhotoPush error:", error.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// GBP Local Post audit (POST /accounts/x/locations/y/localPosts)
// ---------------------------------------------------------------------------
//
// One row per bulk-post attempt. `batch_id` groups all rows from a single
// bulk-post run so the history UI can render "you posted X to N shops
// on {date}" as one atomic entry, and the delete-post-from-all-shops
// undo can walk that batch's rows.

/**
 * Insert a PENDING row for one shop's post-push attempt. Returns the row id
 * for the paired resolveGbpPostPush call.
 */
export async function recordGbpPostPush({ batchId, shopId, brand, gbpAccountId, gbpLocationId, topicType, summary, postBody, postPayload, offerEndDate, pushedBy }) {
  if (!batchId || !gbpAccountId || !gbpLocationId || !topicType || !summary) {
    throw new Error("batchId, gbpAccountId, gbpLocationId, topicType, and summary are required");
  }

  if (!hasPostgres()) {
    const row = {
      id: _memGbpPostPushId++,
      batch_id: batchId,
      shop_id: shopId || "",
      brand: brand || "",
      gbp_account_id: gbpAccountId,
      gbp_location_id: gbpLocationId,
      topic_type: topicType,
      summary,
      post_body: postBody || null,
      post_payload: postPayload || null,
      offer_end_date: offerEndDate || null,
      pushed_at: new Date().toISOString(),
      pushed_by: pushedBy || "",
      state: "PENDING",
      gbp_post_name: null,
      gbp_post_state: null,
      error: null,
    };
    memGbpPostPushes.unshift(row);
    return row.id;
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      INSERT INTO lm_gbp_post_pushes
        (batch_id, shop_id, brand, gbp_account_id, gbp_location_id, topic_type, summary, post_body, post_payload, offer_end_date, pushed_by, state)
      VALUES
        (${batchId}, ${shopId || ''}, ${brand || ''}, ${gbpAccountId}, ${gbpLocationId}, ${topicType}, ${summary}, ${JSON.stringify(postBody || {})}::jsonb, ${postPayload ? JSON.stringify(postPayload) : null}::jsonb, ${offerEndDate || null}, ${pushedBy || ''}, 'PENDING')
      RETURNING id
    `;
    return rows[0]?.id || null;
  } catch (error) {
    console.error("recordGbpPostPush error:", error.message);
    return null;
  }
}

/**
 * Flip a pending push to its final state. Success carries the Google-returned
 * post name (accounts/x/locations/y/localPosts/z) and post state (LIVE /
 * REJECTED / PROCESSING). Failure carries an error message.
 */
export async function resolveGbpPostPush(id, { state, gbpPostName = null, gbpPostState = null, error = null } = {}) {
  if (!id) return false;
  const finalState = state || (gbpPostName ? "SUCCESS" : "FAILED");

  if (!hasPostgres()) {
    const row = memGbpPostPushes.find((p) => p.id === id);
    if (!row) return false;
    row.state = finalState;
    row.gbp_post_name = gbpPostName;
    row.gbp_post_state = gbpPostState;
    row.error = error;
    return true;
  }

  try {
    const sql = await db();
    await sql`
      UPDATE lm_gbp_post_pushes
      SET state = ${finalState},
          gbp_post_name = ${gbpPostName},
          gbp_post_state = ${gbpPostState},
          error = ${error}
      WHERE id = ${id}
    `;
    return true;
  } catch (e) {
    console.error("resolveGbpPostPush error:", e.message);
    return false;
  }
}

/**
 * List recent GBP post pushes for the history panel. Filter by state,
 * brand, or batch_id. batch_id filter is what the "delete this batch"
 * undo action uses.
 */
export async function getGbpPostPushes({ state = null, brand = null, batchId = null, limit = 500 } = {}) {
  if (!hasPostgres()) {
    let list = memGbpPostPushes;
    if (state) list = list.filter((p) => p.state === state);
    if (brand) list = list.filter((p) => p.brand === brand);
    if (batchId) list = list.filter((p) => p.batch_id === batchId);
    return list.slice(0, limit);
  }

  try {
    const sql = await db();
    if (batchId) {
      const { rows } = await sql`
        SELECT * FROM lm_gbp_post_pushes
        WHERE batch_id = ${batchId}
        ORDER BY pushed_at DESC LIMIT ${limit}
      `;
      return rows;
    }
    if (state && brand) {
      const { rows } = await sql`
        SELECT * FROM lm_gbp_post_pushes
        WHERE state = ${state} AND brand = ${brand}
        ORDER BY pushed_at DESC LIMIT ${limit}
      `;
      return rows;
    }
    if (state) {
      const { rows } = await sql`
        SELECT * FROM lm_gbp_post_pushes
        WHERE state = ${state}
        ORDER BY pushed_at DESC LIMIT ${limit}
      `;
      return rows;
    }
    if (brand) {
      const { rows } = await sql`
        SELECT * FROM lm_gbp_post_pushes
        WHERE brand = ${brand}
        ORDER BY pushed_at DESC LIMIT ${limit}
      `;
      return rows;
    }
    const { rows } = await sql`
      SELECT * FROM lm_gbp_post_pushes
      ORDER BY pushed_at DESC LIMIT ${limit}
    `;
    return rows;
  } catch (error) {
    console.error("getGbpPostPushes error:", error.message);
    return [];
  }
}

/**
 * Find OFFER posts whose validity has expired and still have a Google
 * post name (i.e. they were actually created on Google, not just failed
 * locally). Used by /api/gbp/cleanup-expired-offers.
 *
 * `beforeDate` defaults to today (ISO YYYY-MM-DD in UTC). The cron
 * caller can pass a specific date for a dry-run / backfill.
 * `brand` (optional) scopes the query — useful when the admin wants
 * to check "is my AGN offer queued for cleanup" without wading through
 * every other brand's expired rows.
 */
export async function findExpiredOfferPushes({ beforeDate = null, brand = null, limit = 500 } = {}) {
  const cutoff = beforeDate || new Date().toISOString().slice(0, 10);

  if (!hasPostgres()) {
    return memGbpPostPushes
      .filter((r) =>
        r.topic_type === "OFFER" &&
        (r.state === "SUCCESS" || r.state === "REJECTED") &&
        r.gbp_post_name &&
        r.offer_end_date &&
        r.offer_end_date < cutoff &&
        (!brand || r.brand === brand)
      )
      .slice(0, limit);
  }

  try {
    const sql = await db();
    if (brand) {
      const { rows } = await sql`
        SELECT * FROM lm_gbp_post_pushes
        WHERE topic_type = 'OFFER'
          AND state IN ('SUCCESS', 'REJECTED')
          AND gbp_post_name IS NOT NULL
          AND offer_end_date IS NOT NULL
          AND offer_end_date < ${cutoff}::date
          AND brand = ${brand}
        ORDER BY offer_end_date ASC, id ASC
        LIMIT ${limit}
      `;
      return rows;
    }
    const { rows } = await sql`
      SELECT * FROM lm_gbp_post_pushes
      WHERE topic_type = 'OFFER'
        AND state IN ('SUCCESS', 'REJECTED')
        AND gbp_post_name IS NOT NULL
        AND offer_end_date IS NOT NULL
        AND offer_end_date < ${cutoff}::date
      ORDER BY offer_end_date ASC, id ASC
      LIMIT ${limit}
    `;
    return rows;
  } catch (error) {
    console.error("findExpiredOfferPushes error:", error.message);
    return [];
  }
}

/**
 * Flip a row's state — used by cleanup to transition SUCCESS/REJECTED
 * to AUTO_DELETED or AUTO_DELETE_FAILED. `error` is set only on failure.
 */
export async function updateGbpPostPushState(id, { state, error = null } = {}) {
  if (!id || !state) return false;

  if (!hasPostgres()) {
    const row = memGbpPostPushes.find((p) => p.id === id);
    if (!row) return false;
    row.state = state;
    if (error !== undefined) row.error = error;
    return true;
  }

  try {
    const sql = await db();
    await sql`
      UPDATE lm_gbp_post_pushes
      SET state = ${state}, error = ${error}
      WHERE id = ${id}
    `;
    return true;
  } catch (e) {
    console.error("updateGbpPostPushState error:", e.message);
    return false;
  }
}

/**
 * List distinct batches (with their summary shape for a history UI) —
 * one row per bulk-post run, ordered most recent first.
 */
// ---------------------------------------------------------------------------
// GBP holiday-hours import audit (lm_gbp_hours_pushes)
// ---------------------------------------------------------------------------

let memGbpHoursPushes = [];
let _memGbpHoursPushId = 1;

/**
 * Record one shop's outcome from a GBP holiday import. `before` / `after`
 * are the full specialHourPeriods lists (after is null when nothing was
 * written). state: SUCCESS | UNCHANGED | FAILED | SKIPPED.
 */
export async function recordGbpHoursPush({ batchId, shopId, brand, gbpLocationId, entries, before, after, state, error, pushedBy }) {
  if (!batchId || !gbpLocationId || !state) return null;

  if (!hasPostgres()) {
    const row = {
      id: _memGbpHoursPushId++,
      batch_id: batchId,
      shop_id: shopId || "",
      brand: brand || "",
      gbp_location_id: gbpLocationId,
      entries: entries || null,
      before: before || null,
      after: after || null,
      state,
      error: error || null,
      pushed_at: new Date().toISOString(),
      pushed_by: pushedBy || "",
    };
    memGbpHoursPushes.unshift(row);
    return row.id;
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      INSERT INTO lm_gbp_hours_pushes
        (batch_id, shop_id, brand, gbp_location_id, entries, before, after, state, error, pushed_by)
      VALUES
        (${batchId}, ${shopId || ''}, ${brand || ''}, ${gbpLocationId},
         ${entries ? JSON.stringify(entries) : null}::jsonb,
         ${before ? JSON.stringify(before) : null}::jsonb,
         ${after ? JSON.stringify(after) : null}::jsonb,
         ${state}, ${error || null}, ${pushedBy || ''})
      RETURNING id
    `;
    return rows[0]?.id || null;
  } catch (e) {
    console.error("recordGbpHoursPush error:", e.message);
    return null;
  }
}

/** Rows for one import batch, newest first. */
export async function getGbpHoursPushes({ batchId, limit = 5000 } = {}) {
  if (!batchId) return [];
  if (!hasPostgres()) return memGbpHoursPushes.filter((r) => r.batch_id === batchId).slice(0, limit);
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT * FROM lm_gbp_hours_pushes WHERE batch_id = ${batchId}
      ORDER BY pushed_at DESC LIMIT ${limit}
    `;
    return rows;
  } catch (e) {
    console.error("getGbpHoursPushes error:", e.message);
    return [];
  }
}

/** Recent import batches with per-state counts, for the page's history list. */
export async function getGbpHoursBatches({ limit = 25 } = {}) {
  if (!hasPostgres()) {
    const byBatch = new Map();
    for (const r of memGbpHoursPushes) {
      const b = byBatch.get(r.batch_id) || { batch_id: r.batch_id, brand: r.brand, pushed_by: r.pushed_by, pushed_at: r.pushed_at, total: 0, succeeded: 0, unchanged: 0, failed: 0, skipped: 0, dates: new Set() };
      b.total++;
      if (r.state === "SUCCESS") b.succeeded++;
      else if (r.state === "UNCHANGED") b.unchanged++;
      else if (r.state === "FAILED") b.failed++;
      else if (r.state === "SKIPPED") b.skipped++;
      for (const e of r.entries || []) b.dates.add(e.day);
      byBatch.set(r.batch_id, b);
    }
    return [...byBatch.values()].slice(0, limit).map((b) => ({ ...b, dates: [...b.dates].sort() }));
  }
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT batch_id,
             MIN(brand) AS brand,
             MIN(pushed_by) AS pushed_by,
             MAX(pushed_at) AS pushed_at,
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE state = 'SUCCESS')::int AS succeeded,
             COUNT(*) FILTER (WHERE state = 'UNCHANGED')::int AS unchanged,
             COUNT(*) FILTER (WHERE state = 'FAILED')::int AS failed,
             COUNT(*) FILTER (WHERE state = 'SKIPPED')::int AS skipped,
             (SELECT array_agg(DISTINCT e->>'day' ORDER BY e->>'day')
                FROM lm_gbp_hours_pushes p2, jsonb_array_elements(COALESCE(p2.entries, '[]'::jsonb)) e
               WHERE p2.batch_id = p.batch_id) AS dates
      FROM lm_gbp_hours_pushes p
      GROUP BY batch_id
      ORDER BY MAX(pushed_at) DESC
      LIMIT ${limit}
    `;
    return rows.map((r) => ({ ...r, dates: r.dates || [] }));
  } catch (e) {
    console.error("getGbpHoursBatches error:", e.message);
    return [];
  }
}

export async function getGbpPostBatches({ limit = 50 } = {}) {
  if (!hasPostgres()) {
    const byBatch = new Map();
    for (const p of memGbpPostPushes) {
      if (!byBatch.has(p.batch_id)) {
        byBatch.set(p.batch_id, {
          batch_id: p.batch_id,
          brand: p.brand,
          topic_type: p.topic_type,
          summary: p.summary,
          pushed_by: p.pushed_by,
          pushed_at: p.pushed_at,
          offer_end_date: p.offer_end_date || null,
          total: 0, succeeded: 0, failed: 0, rejected: 0, auto_deleted: 0,
        });
      }
      const b = byBatch.get(p.batch_id);
      b.total++;
      if (p.state === "SUCCESS") b.succeeded++;
      else if (p.state === "FAILED") b.failed++;
      else if (p.state === "REJECTED") b.rejected++;
      else if (p.state === "AUTO_DELETED") b.auto_deleted++;
    }
    return [...byBatch.values()]
      .sort((a, b) => new Date(b.pushed_at) - new Date(a.pushed_at))
      .slice(0, limit);
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT
        batch_id,
        MIN(brand) AS brand,
        MIN(topic_type) AS topic_type,
        MIN(summary) AS summary,
        MIN(pushed_by) AS pushed_by,
        MAX(pushed_at) AS pushed_at,
        MIN(offer_end_date) AS offer_end_date,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE state = 'SUCCESS')::int AS succeeded,
        COUNT(*) FILTER (WHERE state = 'FAILED')::int AS failed,
        COUNT(*) FILTER (WHERE state = 'REJECTED')::int AS rejected,
        COUNT(*) FILTER (WHERE state = 'AUTO_DELETED')::int AS auto_deleted
      FROM lm_gbp_post_pushes
      GROUP BY batch_id
      ORDER BY pushed_at DESC
      LIMIT ${limit}
    `;
    return rows;
  } catch (error) {
    console.error("getGbpPostBatches error:", error.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// GBP reviews cache + enrichment (feeds the /dashboard/reviews monthly report)
// ---------------------------------------------------------------------------
//
// Reviews sync is manual: /api/gbp/sync-reviews walks every mapped shop in
// a brand, pulls all reviews from GBP, and upserts here. Enrichment is a
// separate pass that reads unenriched reviews, sends them to Claude in
// batches, and writes { themes: [{tag, sentiment, quote}, ...] } back.
//
// In-memory fallback is minimal — this feature isn't useful without
// Postgres (60K+ rows at brand scale) but the helpers stay non-crashy for
// dev without a DB.

let memReviews = [];
let memReviewEnrichments = [];

/**
 * Pre-load already-known reviews for a set of shops. Returns a Map keyed
 * by review_name with values `{ google_updated_at }`. Used by the sync
 * route's incremental optimization: while paginating a shop's reviews
 * (ordered by updateTime desc), we can stop as soon as we hit a review
 * we already have with the same updateTime — everything past that
 * point is guaranteed unchanged and re-fetching wastes API + DB calls.
 *
 * Passed an array of gbp_location_ids; batches into one query.
 */
export async function getKnownReviewsForShops(gbpLocationIds) {
  if (!Array.isArray(gbpLocationIds) || gbpLocationIds.length === 0) {
    return new Map();
  }

  if (!hasPostgres()) {
    const set = new Set(gbpLocationIds);
    const out = new Map();
    for (const r of memReviews) {
      if (set.has(r.gbp_location_id)) {
        out.set(r.review_name, { google_updated_at: r.google_updated_at });
      }
    }
    return out;
  }

  try {
    const sql = await db();
    // ANY($1::text[]) is Vercel Postgres's way of matching a value
    // against an array — much cheaper than N per-shop queries when a
    // chunk covers 30 shops.
    const { rows } = await sql`
      SELECT review_name, google_updated_at
      FROM lm_reviews
      WHERE gbp_location_id = ANY(${gbpLocationIds}::text[])
    `;
    const out = new Map();
    for (const r of rows) {
      out.set(r.review_name, { google_updated_at: r.google_updated_at });
    }
    return out;
  } catch (e) {
    console.error("getKnownReviewsForShops error:", e.message);
    return new Map();
  }
}

/**
 * Bulk-upsert reviews. `ON CONFLICT (review_name) DO UPDATE` refreshes
 * rating/comment/reply if Google's data changed since our last sync.
 * Google's `updateTime` doesn't advance on our own reply-writes so we
 * always safely re-apply the customer-facing fields.
 *
 * Returns per-row insert/update counts (approximated from row counts).
 */
export async function upsertReviews(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { inserted: 0, updated: 0, errors: [] };
  }

  if (!hasPostgres()) {
    let inserted = 0;
    let updated = 0;
    for (const r of rows) {
      const idx = memReviews.findIndex((m) => m.review_name === r.review_name);
      const row = { ...r, last_synced_at: new Date().toISOString() };
      if (idx >= 0) { memReviews[idx] = row; updated++; }
      else { memReviews.push(row); inserted++; }
    }
    return { inserted, updated, errors: [] };
  }

  const sql = await db();
  let inserted = 0;
  let updated = 0;
  const errors = [];

  for (const r of rows) {
    try {
      const { rowCount } = await sql`
        INSERT INTO lm_reviews (
          review_name, shop_id, brand, gbp_account_id, gbp_location_id,
          rating, comment, reviewer_display_name, reviewer_profile_photo_url,
          google_created_at, google_updated_at, reply_comment, reply_updated_at,
          last_synced_at
        )
        VALUES (
          ${r.review_name}, ${r.shop_id || null}, ${r.brand || null},
          ${r.gbp_account_id}, ${r.gbp_location_id},
          ${r.rating || null}, ${r.comment || null},
          ${r.reviewer_display_name || null}, ${r.reviewer_profile_photo_url || null},
          ${r.google_created_at}, ${r.google_updated_at || null},
          ${r.reply_comment || null}, ${r.reply_updated_at || null},
          NOW()
        )
        ON CONFLICT (review_name) DO UPDATE SET
          rating = EXCLUDED.rating,
          comment = EXCLUDED.comment,
          reviewer_display_name = EXCLUDED.reviewer_display_name,
          reviewer_profile_photo_url = EXCLUDED.reviewer_profile_photo_url,
          google_updated_at = EXCLUDED.google_updated_at,
          reply_comment = EXCLUDED.reply_comment,
          reply_updated_at = EXCLUDED.reply_updated_at,
          last_synced_at = NOW()
        RETURNING (xmax = 0) AS was_insert
      `;
      // Postgres RETURNING (xmax = 0) is a trick to distinguish INSERT
      // (xmax = 0) from UPDATE (xmax != 0). Vercel Postgres exposes it
      // via a boolean in the returned row.
      if (rowCount > 0) inserted++;
    } catch (e) {
      if (errors.length < 5) errors.push(`${r.review_name}: ${e.message}`);
    }
  }

  // NOTE: the was_insert flag is not surfaced back because Vercel Postgres
  // sql template returns don't expose the RETURNING columns in a way we
  // can consume without adding a second query. For now we report every
  // row as "inserted" if it landed. Precise insert vs update counts can
  // be added later by capturing rows from RETURNING via a raw client.
  return { inserted, updated: 0, errors };
}

/**
 * Same as getReviewsForMonth but LEFT JOINs the enrichment themes.
 * Returns each review with a `themes` field (JSONB array from the
 * enrichment row, or null if not yet enriched). Used by the XLSX
 * export's "All Reviews" sheet so we can include the AI-extracted
 * themes as a comma-separated column.
 */
export async function getReviewsWithEnrichmentsForMonth({ brand, monthStr }) {
  if (!brand || !monthStr) return [];
  const start = `${monthStr}-01T00:00:00Z`;
  const [year, month] = monthStr.split("-").map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  const end = `${nextMonth}-01T00:00:00Z`;

  if (!hasPostgres()) {
    return memReviews
      .filter((r) => r.brand === brand && r.google_created_at >= start && r.google_created_at < end)
      .map((r) => {
        const enr = memReviewEnrichments.find((e) => e.review_name === r.review_name);
        return { ...r, themes: enr ? enr.themes : null };
      });
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT
        r.*,
        e.themes AS themes
      FROM lm_reviews r
      LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
      WHERE r.brand = ${brand}
        AND r.google_created_at >= ${start}::timestamptz
        AND r.google_created_at < ${end}::timestamptz
      ORDER BY r.google_created_at DESC
    `;
    return rows;
  } catch (e) {
    console.error("getReviewsWithEnrichmentsForMonth error:", e.message);
    return [];
  }
}

/**
 * Reviews in an arbitrary [start, end) UTC window, joined to the shop's
 * address. Feeds the raw CSV export (one row per review, for brand teams
 * that want the reviews themselves rather than the monthly theme report).
 *
 * `brands` is an array of brand ids, or null for every brand. LEFT JOIN
 * so a review whose shop row was since deleted still exports (with blank
 * address) instead of silently vanishing from the count.
 */
export async function getReviewsForExport({ brands, start, end }) {
  if (!start || !end) return [];

  if (!hasPostgres()) {
    const shopsById = new Map(memShopNumbers.map((s) => [s.shop_id, s]));
    return memReviews
      .filter((r) =>
        (!brands || brands.includes(r.brand)) &&
        r.google_created_at >= start &&
        r.google_created_at < end
      )
      .map((r) => {
        const s = shopsById.get(r.shop_id) || {};
        return {
          brand: r.brand, shop_id: r.shop_id, rating: r.rating, comment: r.comment,
          google_created_at: r.google_created_at,
          street_address: s.street_address, city: s.city, state: s.state, zip: s.zip,
        };
      })
      .sort((a, b) =>
        String(a.brand).localeCompare(String(b.brand)) ||
        String(a.shop_id).localeCompare(String(b.shop_id)) ||
        String(b.google_created_at).localeCompare(String(a.google_created_at))
      );
  }

  const sql = await db();
  const { rows } = brands
    ? await sql`
        SELECT r.brand, r.shop_id, r.rating, r.comment, r.google_created_at,
               s.street_address, s.city, s.state, s.zip
        FROM lm_reviews r
        LEFT JOIN lm_shop_numbers s ON s.shop_id = r.shop_id
        WHERE r.brand = ANY(${brands}::text[])
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
        ORDER BY r.brand, r.shop_id, r.google_created_at DESC
      `
    : await sql`
        SELECT r.brand, r.shop_id, r.rating, r.comment, r.google_created_at,
               s.street_address, s.city, s.state, s.zip
        FROM lm_reviews r
        LEFT JOIN lm_shop_numbers s ON s.shop_id = r.shop_id
        WHERE r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
        ORDER BY r.brand, r.shop_id, r.google_created_at DESC
      `;
  return rows;
}

/**
 * Fetch all reviews for a brand within a calendar month. `monthStr` is
 * "YYYY-MM"; range is [first-of-month, first-of-next-month) in UTC.
 *
 * Callers displaying in Central time may see edge-of-month reviews
 * fall into the "wrong" month by up to 5 hours. Acceptable for a
 * monthly aggregate; sharpen later if AGN pushes back.
 */
export async function getReviewsForMonth({ brand, monthStr }) {
  if (!brand || !monthStr) return [];
  const start = `${monthStr}-01T00:00:00Z`;
  const [year, month] = monthStr.split("-").map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  const end = `${nextMonth}-01T00:00:00Z`;

  if (!hasPostgres()) {
    return memReviews.filter((r) =>
      r.brand === brand &&
      r.google_created_at >= start &&
      r.google_created_at < end
    );
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT * FROM lm_reviews
      WHERE brand = ${brand}
        AND google_created_at >= ${start}::timestamptz
        AND google_created_at < ${end}::timestamptz
      ORDER BY google_created_at DESC
    `;
    return rows;
  } catch (e) {
    console.error("getReviewsForMonth error:", e.message);
    return [];
  }
}

/**
 * Aggregate stats for the monthly-report page. Runs on the DB side so
 * we don't shovel 5K review rows to a Node process just to count them.
 * Includes response_rate = replies / total.
 */
export async function getReviewStatsForMonth({ brand, monthStr }) {
  if (!brand || !monthStr) return null;
  const start = `${monthStr}-01T00:00:00Z`;
  const [year, month] = monthStr.split("-").map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  const end = `${nextMonth}-01T00:00:00Z`;

  if (!hasPostgres()) {
    const rows = memReviews.filter((r) =>
      r.brand === brand &&
      r.google_created_at >= start &&
      r.google_created_at < end
    );
    return computeReviewStats(rows);
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT
        COUNT(*)::int AS total,
        AVG(rating)::numeric(3,2) AS avg_rating,
        COUNT(*) FILTER (WHERE rating = 1)::int AS r1,
        COUNT(*) FILTER (WHERE rating = 2)::int AS r2,
        COUNT(*) FILTER (WHERE rating = 3)::int AS r3,
        COUNT(*) FILTER (WHERE rating = 4)::int AS r4,
        COUNT(*) FILTER (WHERE rating = 5)::int AS r5,
        COUNT(*) FILTER (WHERE reply_comment IS NOT NULL AND reply_comment <> '')::int AS with_reply
      FROM lm_reviews
      WHERE brand = ${brand}
        AND google_created_at >= ${start}::timestamptz
        AND google_created_at < ${end}::timestamptz
    `;
    const r = rows[0] || {};
    return {
      total: r.total || 0,
      avg_rating: r.avg_rating != null ? Number(r.avg_rating) : null,
      distribution: { 1: r.r1 || 0, 2: r.r2 || 0, 3: r.r3 || 0, 4: r.r4 || 0, 5: r.r5 || 0 },
      with_reply: r.with_reply || 0,
      response_rate: r.total > 0 ? (r.with_reply || 0) / r.total : 0,
    };
  } catch (e) {
    console.error("getReviewStatsForMonth error:", e.message);
    return null;
  }
}

function computeReviewStats(rows) {
  if (!rows || rows.length === 0) {
    return { total: 0, avg_rating: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, with_reply: 0, response_rate: 0 };
  }
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  let withReply = 0;
  for (const r of rows) {
    if (r.rating >= 1 && r.rating <= 5) { dist[r.rating]++; sum += r.rating; }
    if (r.reply_comment) withReply++;
  }
  return {
    total: rows.length,
    avg_rating: sum > 0 ? Number((sum / rows.length).toFixed(2)) : null,
    distribution: dist,
    with_reply: withReply,
    response_rate: withReply / rows.length,
  };
}

/**
 * Count reviews still needing enrichment, matching the same filter shape
 * as getUnenrichedReviews. Cheap (index-only COUNT). Used by the
 * enrichment route so the response can return an exact `remaining`
 * count instead of the "1+" hint we had originally — enables an
 * accurate progress bar on the client.
 */
export async function countUnenrichedReviews({ brand = null, monthStr = null } = {}) {
  let start = null, end = null;
  if (monthStr) {
    start = `${monthStr}-01T00:00:00Z`;
    const [year, month] = monthStr.split("-").map(Number);
    const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
    end = `${nextMonth}-01T00:00:00Z`;
  }

  if (!hasPostgres()) {
    const enrichedSet = new Set(memReviewEnrichments.map((e) => e.review_name));
    return memReviews
      .filter((r) => !enrichedSet.has(r.review_name))
      .filter((r) => !brand || r.brand === brand)
      .filter((r) => !monthStr || (r.google_created_at >= start && r.google_created_at < end))
      .filter((r) => r.comment && r.comment.length > 0)
      .length;
  }

  try {
    const sql = await db();
    if (brand && monthStr) {
      const { rows } = await sql`
        SELECT COUNT(*)::int AS n
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.brand = ${brand}
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
      `;
      return rows[0]?.n || 0;
    }
    if (brand) {
      const { rows } = await sql`
        SELECT COUNT(*)::int AS n
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.brand = ${brand}
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
      `;
      return rows[0]?.n || 0;
    }
    if (monthStr) {
      const { rows } = await sql`
        SELECT COUNT(*)::int AS n
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
      `;
      return rows[0]?.n || 0;
    }
    const { rows } = await sql`
      SELECT COUNT(*)::int AS n
      FROM lm_reviews r
      LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
      WHERE e.review_name IS NULL
        AND r.comment IS NOT NULL
        AND LENGTH(r.comment) > 0
    `;
    return rows[0]?.n || 0;
  } catch (e) {
    console.error("countUnenrichedReviews error:", e.message);
    return 0;
  }
}

/**
 * Reviews that have no enrichment row yet. Used by /api/gbp/enrich-reviews
 * to pick the batch to send to Claude.
 *
 * Optional filters:
 *   - brand: only reviews for one brand
 *   - monthStr: "YYYY-MM" — only reviews whose google_created_at falls
 *     in that calendar month (UTC). Massively cuts enrichment cost when
 *     the report only needs one month's themes.
 */
export async function getUnenrichedReviews({ brand = null, monthStr = null, limit = 500 } = {}) {
  let start = null, end = null;
  if (monthStr) {
    start = `${monthStr}-01T00:00:00Z`;
    const [year, month] = monthStr.split("-").map(Number);
    const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
    end = `${nextMonth}-01T00:00:00Z`;
  }

  if (!hasPostgres()) {
    const enrichedSet = new Set(memReviewEnrichments.map((e) => e.review_name));
    return memReviews
      .filter((r) => !enrichedSet.has(r.review_name))
      .filter((r) => !brand || r.brand === brand)
      .filter((r) => !monthStr || (r.google_created_at >= start && r.google_created_at < end))
      .filter((r) => r.comment && r.comment.length > 0)
      .slice(0, limit);
  }

  try {
    const sql = await db();
    // Four query shapes to avoid dynamic SQL construction. Vercel
    // Postgres' sql template needs the query structure fixed.
    if (brand && monthStr) {
      const { rows } = await sql`
        SELECT r.*
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.brand = ${brand}
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
        LIMIT ${limit}
      `;
      return rows;
    }
    if (brand) {
      const { rows } = await sql`
        SELECT r.*
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.brand = ${brand}
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
        LIMIT ${limit}
      `;
      return rows;
    }
    if (monthStr) {
      const { rows } = await sql`
        SELECT r.*
        FROM lm_reviews r
        LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
        WHERE e.review_name IS NULL
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
          AND r.comment IS NOT NULL
          AND LENGTH(r.comment) > 0
        LIMIT ${limit}
      `;
      return rows;
    }
    const { rows } = await sql`
      SELECT r.*
      FROM lm_reviews r
      LEFT JOIN lm_review_enrichments e ON e.review_name = r.review_name
      WHERE e.review_name IS NULL
        AND r.comment IS NOT NULL
        AND LENGTH(r.comment) > 0
      LIMIT ${limit}
    `;
    return rows;
  } catch (e) {
    console.error("getUnenrichedReviews error:", e.message);
    return [];
  }
}

export async function upsertReviewEnrichments(rows, model) {
  if (!Array.isArray(rows) || rows.length === 0) return { inserted: 0, errors: [] };

  if (!hasPostgres()) {
    for (const r of rows) {
      const idx = memReviewEnrichments.findIndex((m) => m.review_name === r.review_name);
      const rec = { ...r, model, enriched_at: new Date().toISOString() };
      if (idx >= 0) memReviewEnrichments[idx] = rec;
      else memReviewEnrichments.push(rec);
    }
    return { inserted: rows.length, errors: [] };
  }

  const sql = await db();
  let inserted = 0;
  const errors = [];
  for (const r of rows) {
    try {
      await sql`
        INSERT INTO lm_review_enrichments (review_name, themes, model, enriched_at)
        VALUES (${r.review_name}, ${JSON.stringify(r.themes || [])}::jsonb, ${model}, NOW())
        ON CONFLICT (review_name) DO UPDATE SET
          themes = EXCLUDED.themes,
          model = EXCLUDED.model,
          enriched_at = NOW()
      `;
      inserted++;
    } catch (e) {
      if (errors.length < 5) errors.push(`${r.review_name}: ${e.message}`);
    }
  }
  return { inserted, errors };
}

/**
 * Aggregated theme counts for a brand+month, split by sentiment. Used by
 * the monthly-report page to render the two hero cards. Each returned
 * theme carries: tag, count (# of reviews mentioning it with this
 * sentiment), sample_quotes (up to 3 representative snippets).
 *
 * Runs against the JSONB themes array on lm_review_enrichments joined
 * to lm_reviews (for the created_at + brand filter). Postgres jsonb_array_elements
 * unnests each themes array into rows we can GROUP BY.
 */
export async function getTopThemesForMonth({ brand, monthStr, topN = 8 }) {
  if (!brand || !monthStr) return { positive: [], negative: [], neutral: [] };
  const start = `${monthStr}-01T00:00:00Z`;
  const [year, month] = monthStr.split("-").map(Number);
  const nextMonth = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  const end = `${nextMonth}-01T00:00:00Z`;

  if (!hasPostgres()) {
    // In-memory approximation for dev fallback
    const bySent = { positive: new Map(), negative: new Map(), neutral: new Map() };
    for (const r of memReviews) {
      if (r.brand !== brand) continue;
      if (r.google_created_at < start || r.google_created_at >= end) continue;
      const enr = memReviewEnrichments.find((e) => e.review_name === r.review_name);
      if (!enr) continue;
      for (const t of (enr.themes || [])) {
        const map = bySent[t.sentiment] || bySent.neutral;
        if (!map.has(t.tag)) map.set(t.tag, { tag: t.tag, count: 0, sample_quotes: [] });
        const entry = map.get(t.tag);
        entry.count++;
        if (entry.sample_quotes.length < 3 && t.quote) entry.sample_quotes.push(t.quote);
      }
    }
    const format = (m) => [...m.values()].sort((a, b) => b.count - a.count).slice(0, topN);
    return { positive: format(bySent.positive), negative: format(bySent.negative), neutral: format(bySent.neutral) };
  }

  try {
    const sql = await db();
    // Unnest each review's themes array, group by (tag, sentiment),
    // count, and array_agg the first 3 quotes.
    const { rows } = await sql`
      WITH exploded AS (
        SELECT
          t->>'tag' AS tag,
          t->>'sentiment' AS sentiment,
          t->>'quote' AS quote
        FROM lm_reviews r
        JOIN lm_review_enrichments e ON e.review_name = r.review_name
        CROSS JOIN LATERAL jsonb_array_elements(e.themes) AS t
        WHERE r.brand = ${brand}
          AND r.google_created_at >= ${start}::timestamptz
          AND r.google_created_at < ${end}::timestamptz
      )
      SELECT
        tag,
        sentiment,
        COUNT(*)::int AS count,
        (ARRAY_AGG(quote) FILTER (WHERE quote IS NOT NULL AND quote <> ''))[1:3] AS sample_quotes
      FROM exploded
      WHERE tag IS NOT NULL AND sentiment IS NOT NULL
      GROUP BY tag, sentiment
      ORDER BY sentiment, count DESC
    `;
    const bucket = { positive: [], negative: [], neutral: [] };
    for (const r of rows) {
      const sent = r.sentiment === "positive" ? "positive" : r.sentiment === "negative" ? "negative" : "neutral";
      bucket[sent].push({ tag: r.tag, count: r.count, sample_quotes: r.sample_quotes || [] });
    }
    return {
      positive: bucket.positive.slice(0, topN),
      negative: bucket.negative.slice(0, topN),
      neutral: bucket.neutral.slice(0, topN),
    };
  } catch (e) {
    console.error("getTopThemesForMonth error:", e.message);
    return { positive: [], negative: [], neutral: [] };
  }
}


// ---------------------------------------------------------------------------
// Integration token-broker secrets
// ---------------------------------------------------------------------------
//
// Hashed bearer secrets for external apps that need to call the broker
// endpoint and get the current Semrush access token. Plaintext is shown
// once at creation, then only the bcrypt hash is stored. Verification
// uses bcrypt.compare (constant-time-ish) so a leaked DB doesn't expose
// usable credentials.

let memIntegrationSecrets = []; // demo/in-memory fallback

export async function setIntegrationSecret(provider, plaintext, createdBy = "") {
  if (!provider || !plaintext) throw new Error("provider and plaintext are required");
  if (typeof plaintext !== "string" || plaintext.length < 16) {
    throw new Error("plaintext secret must be at least 16 characters");
  }

  const bcrypt = await import("bcryptjs");
  const hash = await bcrypt.hash(plaintext, 10);
  const hint = plaintext.slice(-4); // last 4 chars for visual disambiguation

  if (!hasPostgres()) {
    const idx = memIntegrationSecrets.findIndex((s) => s.provider === provider);
    const row = {
      provider, secret_hash: hash, hint,
      created_at: new Date().toISOString(),
      created_by: createdBy,
      last_used_at: null,
    };
    if (idx >= 0) memIntegrationSecrets[idx] = row;
    else memIntegrationSecrets.push(row);
    return true;
  }

  try {
    const sql = await db();
    await sql`
      INSERT INTO lm_integration_secrets (provider, secret_hash, hint, created_by, last_used_at)
      VALUES (${provider}, ${hash}, ${hint}, ${createdBy}, NULL)
      ON CONFLICT (provider) DO UPDATE SET
        secret_hash = EXCLUDED.secret_hash,
        hint = EXCLUDED.hint,
        created_at = NOW(),
        created_by = EXCLUDED.created_by,
        last_used_at = NULL
    `;
    return true;
  } catch (error) {
    console.error("setIntegrationSecret error:", error.message);
    return false;
  }
}

/**
 * Verify a presented plaintext against the stored hash. On match, updates
 * last_used_at (fire-and-forget) and returns true. On mismatch or absence,
 * returns false. Constant-time-ish via bcrypt.compare.
 */
export async function verifyIntegrationSecret(provider, plaintext) {
  if (!provider || !plaintext) return false;

  const bcrypt = await import("bcryptjs");

  if (!hasPostgres()) {
    const row = memIntegrationSecrets.find((s) => s.provider === provider);
    if (!row) return false;
    const ok = await bcrypt.compare(plaintext, row.secret_hash);
    if (ok) row.last_used_at = new Date().toISOString();
    return ok;
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT secret_hash FROM lm_integration_secrets WHERE provider = ${provider}
    `;
    if (rows.length === 0) return false;
    const ok = await bcrypt.compare(plaintext, rows[0].secret_hash);
    if (ok) {
      // Don't block the request on this — fire-and-forget.
      sql`UPDATE lm_integration_secrets SET last_used_at = NOW() WHERE provider = ${provider}`
        .catch((e) => console.error("integration secret last_used update failed:", e.message));
    }
    return ok;
  } catch (error) {
    console.error("verifyIntegrationSecret error:", error.message);
    return false;
  }
}

export async function getIntegrationSecretMeta(provider) {
  if (!hasPostgres()) {
    const row = memIntegrationSecrets.find((s) => s.provider === provider);
    if (!row) return { provider, configured: false };
    return {
      provider,
      configured: true,
      hint: row.hint,
      createdAt: row.created_at,
      createdBy: row.created_by,
      lastUsedAt: row.last_used_at,
    };
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT hint, created_at, created_by, last_used_at
      FROM lm_integration_secrets WHERE provider = ${provider}
    `;
    if (rows.length === 0) return { provider, configured: false };
    return {
      provider,
      configured: true,
      hint: rows[0].hint,
      createdAt: rows[0].created_at ? new Date(rows[0].created_at).toISOString() : null,
      createdBy: rows[0].created_by,
      lastUsedAt: rows[0].last_used_at ? new Date(rows[0].last_used_at).toISOString() : null,
    };
  } catch (error) {
    console.error("getIntegrationSecretMeta error:", error.message);
    return { provider, configured: false, error: error.message };
  }
}

export async function clearIntegrationSecret(provider) {
  if (!hasPostgres()) {
    memIntegrationSecrets = memIntegrationSecrets.filter((s) => s.provider !== provider);
    return true;
  }
  try {
    const sql = await db();
    await sql`DELETE FROM lm_integration_secrets WHERE provider = ${provider}`;
    return true;
  } catch (error) {
    console.error("clearIntegrationSecret error:", error.message);
    return false;
  }
}

/**
 * Inspect stored token presence without exposing the secret values. Used by
 * the admin recovery endpoint so an operator can see whether the DB has
 * tokens stored and when they were last refreshed.
 */
export async function getOauthTokenMeta(provider = "semrush") {
  if (!hasPostgres()) return { provider, hasAccess: false, hasRefresh: false, expiresAt: null, updatedAt: null, source: "memory" };
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT access_token, refresh_token, expires_at, updated_at
      FROM lm_oauth_tokens WHERE provider = ${provider}
    `;
    if (rows.length === 0) {
      return { provider, hasAccess: false, hasRefresh: false, expiresAt: null, updatedAt: null, source: "postgres" };
    }
    return {
      provider,
      hasAccess: !!rows[0].access_token,
      hasRefresh: !!rows[0].refresh_token,
      expiresAt: rows[0].expires_at ? new Date(rows[0].expires_at).toISOString() : null,
      updatedAt: rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : null,
      source: "postgres",
    };
  } catch (error) {
    console.error("getOauthTokenMeta error:", error.message);
    return { provider, hasAccess: false, hasRefresh: false, expiresAt: null, updatedAt: null, source: "error", error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Locations cache
// ---------------------------------------------------------------------------
//
// See the lm_locations CREATE TABLE in initDatabase() for why this exists.
// Rows hold the raw rich-API payload; callers transform via
// appLocationFromRich(). All functions degrade to a null/empty result when
// Postgres isn't configured so the caller can fall back to a live fetch.

/**
 * Replace the cached location set with a freshly-fetched one.
 *
 * Upserts every row, then prunes rows this refresh didn't touch (profiles
 * removed from Google since the last sync).
 *
 * Truncation guard: if the incoming set is under 80% of what's already
 * cached, the prune is skipped and the result says so. Google erroring
 * partway through pagination would otherwise delete most of the cache and
 * make the whole app look empty until the next successful run.
 */
export async function replaceLocationsCache(rows) {
  if (!hasPostgres()) return { stored: 0, removed: 0, pruned: false, reason: "no_postgres" };
  const sql = await db();
  const startedAt = new Date().toISOString();

  // Rows from the Semrush era are keyed by Semrush ids rather than Google
  // resource names. Purge them first so the truncation guard below compares
  // like with like. A no-op once the cache has been rebuilt from Google.
  await sql`DELETE FROM lm_locations WHERE location_id NOT LIKE 'locations/%'`;

  const { rows: before } = await sql`SELECT COUNT(*)::int AS count FROM lm_locations`;
  const existing = before[0]?.count || 0;

  // Multi-row upsert in chunks. One statement per row would be ~3000 round
  // trips; one statement for everything would build a parameter list the
  // driver won't take. 200 keeps both in check.
  const CHUNK = 200;
  let stored = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const placeholders = [];
    const values = [];
    chunk.forEach((r, idx) => {
      const b = idx * 3;
      placeholders.push(`($${b + 1}, $${b + 2}, $${b + 3}::jsonb, NOW())`);
      values.push(r.locationId, r.brand ?? null, JSON.stringify(r.payload));
    });
    // Placeholder text is generated from indices only — every caller-supplied
    // value goes through the parameter array.
    await sql.query(
      `INSERT INTO lm_locations (location_id, brand, payload, synced_at)
       VALUES ${placeholders.join(", ")}
       ON CONFLICT (location_id) DO UPDATE
         SET brand = EXCLUDED.brand,
             payload = EXCLUDED.payload,
             synced_at = NOW()`,
      values
    );
    stored += chunk.length;
  }

  const shouldPrune = existing === 0 || rows.length >= existing * 0.8;
  let removed = 0;
  if (shouldPrune) {
    const { rowCount } = await sql`DELETE FROM lm_locations WHERE synced_at < ${startedAt}`;
    removed = rowCount || 0;
  } else {
    console.warn(
      `[db] replaceLocationsCache: skipped prune — got ${rows.length} locations but ${existing} are cached (looks truncated)`
    );
  }

  return { stored, removed, pruned: shouldPrune, existingBefore: existing };
}

/**
 * Cache freshness + size. `available: false` means no Postgres at all;
 * `count: 0` means the table exists but hasn't been populated yet (first
 * deploy, before the cron's first run) — callers should fall back to live.
 */
export async function getLocationsCacheMeta() {
  if (!hasPostgres()) return { available: false, count: 0, lastSyncedAt: null };
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT COUNT(*)::int AS count, MAX(synced_at) AS last_synced_at FROM lm_locations
    `;
    return {
      available: true,
      count: rows[0]?.count || 0,
      lastSyncedAt: rows[0]?.last_synced_at
        ? new Date(rows[0].last_synced_at).toISOString()
        : null,
    };
  } catch (error) {
    console.error("getLocationsCacheMeta error:", error.message);
    return { available: false, count: 0, lastSyncedAt: null, error: error.message };
  }
}

/**
 * Raw Google Location payloads from the cache, optionally scoped to brands.
 * `brands` is an array of brand ids; omit/empty for every brand.
 */
export async function getCachedLocations({ brands = null } = {}) {
  if (!hasPostgres()) return [];
  const sql = await db();
  const scoped = Array.isArray(brands) && brands.length > 0;
  const { rows } = scoped
    ? await sql`SELECT payload FROM lm_locations WHERE brand = ANY(${brands}::text[])`
    : await sql`SELECT payload FROM lm_locations`;
  return rows.map((r) => r.payload);
}

/**
 * Write-through for in-app edits. Shallow-merges Google Location fields into
 * the cached payloads for the given location resource names
 * ("locations/123"). Pass the Location that Google returned from the PATCH
 * (or just the masked fields) — a top-level merge matches how updateMask
 * replaces whole fields rather than deep-merging.
 *
 * synced_at is deliberately left alone so a write-through never makes a row
 * look fresher than the last full sync.
 */
export async function patchCachedLocations(locationNames, fields) {
  if (!hasPostgres()) return 0;
  const ids = (locationNames || []).filter(Boolean);
  if (ids.length === 0) return 0;
  if (!fields || Object.keys(fields).length === 0) return 0;
  try {
    const sql = await db();
    const { rowCount } = await sql`
      UPDATE lm_locations
      SET payload = payload || ${JSON.stringify(fields)}::jsonb
      WHERE location_id = ANY(${ids}::text[])
    `;
    return rowCount || 0;
  } catch (error) {
    console.error("patchCachedLocations error:", error.message);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Shop-number lookups (rewritten for the GBP id space)
// ---------------------------------------------------------------------------

/**
 * Index the shop table by the keys the app joins on. `byGbpLocationId` is
 * keyed by the full resource name ("locations/123"); `byStoreCode` is not
 * here because the store code lives on Google's side — callers compare
 * location.storeCode against shop_id directly.
 */
export async function getShopNumberMap() {
  const shops = await getShopNumbers();
  const byGbpLocationId = new Map();
  const byShopId = new Map();
  for (const shop of shops) {
    if (shop.gbp_location_id) byGbpLocationId.set(shop.gbp_location_id, shop);
    byShopId.set(shop.shop_id, shop);
  }
  return { byGbpLocationId, byShopId, all: shops };
}

/** Link an existing shop row to a GBP location (manual match). */
export async function matchShopToLocation(shopId, gbpLocationId, gbpAccountId = null) {
  return setGbpMappingByShopId(shopId, gbpAccountId, gbpLocationId);
}

/**
 * Assign a shop number to a GBP location in one step — backs the
 * "locations missing a shop number" admin view.
 *
 * If a shop-number row already exists for `shopId`, only the GBP link is
 * updated; existing address/brand/etc. are left intact (trust the prior
 * canonical import). If no row exists, a new one is created seeded from the
 * location's own fields.
 */
export async function assignShopNumber({ shopId, gbpLocationId, gbpAccountId, brand, streetAddress, city, state, zip, phone, website }) {
  if (!shopId || !gbpLocationId) {
    throw new Error("shopId and gbpLocationId are required");
  }

  if (!hasPostgres()) {
    const existing = memShopNumbers.find((s) => s.shop_id === shopId);
    const now = new Date().toISOString();
    if (existing) {
      existing.gbp_location_id = gbpLocationId;
      existing.gbp_account_id = gbpAccountId || existing.gbp_account_id || null;
      existing.gbp_matched_at = now;
    } else {
      memShopNumbers.push({
        shop_id: shopId,
        brand: brand || "",
        street_address: streetAddress || "",
        city: city || "",
        state: state || "",
        zip: zip || "",
        phone: phone || "",
        website: website || "",
        gbp_location_id: gbpLocationId,
        gbp_account_id: gbpAccountId || null,
        gbp_matched_at: now,
        created_at: now,
      });
    }
    return true;
  }

  const sql = await db();
  await sql`
    INSERT INTO lm_shop_numbers
      (shop_id, brand, street_address, city, state, zip, phone, website, gbp_location_id, gbp_account_id, gbp_matched_at)
    VALUES
      (${shopId}, ${brand || ''}, ${streetAddress || ''}, ${city || ''}, ${state || ''}, ${zip || ''}, ${phone || ''}, ${website || ''}, ${gbpLocationId}, ${gbpAccountId || null}, NOW())
    ON CONFLICT (shop_id) DO UPDATE SET
      gbp_location_id = EXCLUDED.gbp_location_id,
      gbp_account_id = COALESCE(EXCLUDED.gbp_account_id, lm_shop_numbers.gbp_account_id),
      gbp_matched_at = NOW()
  `;
  return true;
}

/**
 * Apply a batch of shop → GBP matches from the auto-matcher.
 * matches = [{ shopId, gbpLocationId, gbpAccountId? }]
 */
export async function bulkMatchShops(matches) {
  let matched = 0;
  for (const m of matches || []) {
    try {
      const ok = await setGbpMappingByShopId(m.shopId, m.gbpAccountId || null, m.gbpLocationId);
      if (ok) matched++;
    } catch (error) {
      console.error(`bulkMatchShops error for ${m.shopId}:`, error.message);
    }
  }
  return { matched };
}

// ---------------------------------------------------------------------------
// GBP photo pushes (continued)
// ---------------------------------------------------------------------------

/**
 * Mark a previously-recorded push as resolved — SUCCESS with the Google
 * media resource name + hosted URL, or FAILED with an error message.
 */
export async function resolveGbpPhotoPush(id, { success, mediaResourceName = null, googleUrl = null, errorMessage = null }) {
  if (!id) return false;
  const state = success ? "SUCCESS" : "FAILED";

  if (!hasPostgres()) {
    const row = memGbpPushes.find((p) => p.id === id);
    if (!row) return false;
    row.state = state;
    row.media_resource_name = mediaResourceName;
    row.google_url = googleUrl;
    row.error_message = errorMessage;
    return true;
  }

  try {
    const sql = await db();
    await sql`
      UPDATE lm_gbp_photo_pushes
      SET state = ${state},
          media_resource_name = ${mediaResourceName},
          google_url = ${googleUrl},
          error_message = ${errorMessage}
      WHERE id = ${id}
    `;
    return true;
  } catch (error) {
    console.error("resolveGbpPhotoPush error:", error.message);
    return false;
  }
}

/**
 * List recent GBP photo pushes for the history panel and skip-mode.
 * Filters are ANDed; rows come back most-recent first.
 */
export async function getGbpPhotoPushes({ state = null, brand = null, sourceUrl = null, limit = 500 } = {}) {
  if (!hasPostgres()) {
    let list = memGbpPushes;
    if (state) list = list.filter((p) => p.state === state);
    if (brand) list = list.filter((p) => p.brand === brand);
    if (sourceUrl) list = list.filter((p) => p.source_url === sourceUrl);
    return list.slice(0, limit);
  }

  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT * FROM lm_gbp_photo_pushes
      WHERE (${state}::text IS NULL OR state = ${state})
        AND (${brand}::text IS NULL OR brand = ${brand})
        AND (${sourceUrl}::text IS NULL OR source_url = ${sourceUrl})
      ORDER BY pushed_at DESC
      LIMIT ${limit}
    `;
    return rows;
  } catch (error) {
    console.error("getGbpPhotoPushes error:", error.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Locations cache (continued)
// ---------------------------------------------------------------------------

/**
 * Raw cached payloads for specific locations, keyed by resource name
 * ("locations/123"). Used by the edit routes to build whole-field PATCH
 * bodies (Google replaces masked fields entirely, so a phone change has to
 * carry the existing additionalPhones, an address change the full
 * storefrontAddress, and so on).
 */
export async function getCachedLocationsByIds(locationNames) {
  const ids = (locationNames || []).filter(Boolean);
  if (!hasPostgres() || ids.length === 0) return new Map();
  try {
    const sql = await db();
    const { rows } = await sql`
      SELECT location_id, payload FROM lm_locations WHERE location_id = ANY(${ids}::text[])
    `;
    return new Map(rows.map((r) => [r.location_id, r.payload]));
  } catch (error) {
    console.error("getCachedLocationsByIds error:", error.message);
    return new Map();
  }
}

/**
 * Per-brand counts plus the status distribution, computed in SQL so the
 * dashboard's initial paint doesn't need the location rows themselves.
 *
 * Buckets mirror lib/gbp-locations.js locationIssues(): a location "needs
 * attention" when Google reports pending edits, Google-suggested updates, a
 * duplicate, permanent closure, lost verification, or no regular hours.
 * "healthy" is none of those and not temporarily closed. The problem
 * buckets can overlap, so they won't sum to total.
 *
 * Every flag is computed in a CTE with COALESCE so a missing JSON key (SQL
 * NULL) reads as false instead of poisoning the whole boolean — otherwise
 * `NOT NULL` is NULL and FILTER silently drops every clean row.
 */
export async function getCachedLocationsSummary() {
  if (!hasPostgres()) return null;
  const sql = await db();
  const { rows } = await sql`
    WITH flagged AS (
      SELECT
        brand,
        (
          COALESCE((payload->'metadata'->>'hasPendingEdits')::boolean, false)
          OR COALESCE((payload->'metadata'->>'hasGoogleUpdated')::boolean, false)
          OR COALESCE(payload->'metadata'->>'duplicateLocation', '') <> ''
          OR COALESCE(payload->'openInfo'->>'status', 'OPEN') = 'CLOSED_PERMANENTLY'
          OR COALESCE(payload->'metadata'->>'hasVoiceOfMerchant', 'true') = 'false'
          OR COALESCE(
               CASE WHEN jsonb_typeof(payload->'regularHours'->'periods') = 'array'
                    THEN jsonb_array_length(payload->'regularHours'->'periods')
               END, 0) = 0
        ) AS has_issues,
        COALESCE(payload->'openInfo'->>'status', 'OPEN') = 'CLOSED_TEMPORARILY' AS is_temp_closed
      FROM lm_locations
    )
    SELECT
      brand,
      COUNT(*)::int AS count,
      COUNT(*) FILTER (WHERE has_issues)::int AS with_issues,
      COUNT(*) FILTER (WHERE is_temp_closed)::int AS temp_closed,
      COUNT(*) FILTER (WHERE NOT has_issues AND NOT is_temp_closed)::int AS healthy
    FROM flagged
    GROUP BY brand
  `;
  return rows.map((r) => ({
    brand: r.brand,
    count: r.count,
    withIssues: r.with_issues,
    tempClosed: r.temp_closed,
    healthy: r.healthy,
  }));
}

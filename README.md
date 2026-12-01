# Listing Manager — Driven Brands

A Next.js app for managing Google Business Profiles across Driven Brands' brands (CARSTAR, Take 5 Oil Change, Maaco, Meineke, Auto Glass Now, ABRA and more). One Google connection with Manager access serves the whole team; the app's own accounts, roles and brand scoping decide who can see and change what.

## What it does

- **Locations** — every profile across every brand, searchable by shop number, with edit-in-place for name, address, phone, website + UTM parameters, regular hours, holiday hours, open/temporarily-closed status, description and categories.
- **Bulk updates** — one change to hundreds of profiles at once (hours, phone, website, URL parameters, status, a holiday date, description, append categories), with per-profile outcomes.
- **Holiday Import** — the brand teams' holiday CSV, merged into each profile's special hours; a date can also be removed.
- **Listing Photos** — push one image to every profile in a brand.
- **GBP Posts** — bulk announcements and offers, with automatic removal of expired offers.
- **Reviews** — review sync, monthly theme report, quarterly CSV export.
- **Listing Health** — profiles Google flags: pending edits, Google-suggested changes, duplicates, verification, missing hours.
- **Shop Numbers** — map Driven Brands shop IDs to profiles (Google store code, URL, phone or address).
- **Roles** — admin, manager, editor, viewer; editors are scoped to brands. Every change is logged with user attribution.

## Quick start

```bash
npm install
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Without Google credentials the app runs in demo mode with seed data.

Demo accounts (demo mode / in-memory storage only):

| Email | Password | Role |
|-------|----------|------|
| admin@drivenbrands.com | admin123 | Admin |
| barry@drivenbrands.com | demo123 | Manager |
| maria@drivenbrands.com | demo123 | Editor (CARSTAR) |
| james@drivenbrands.com | demo123 | Editor (Take 5 + Auto Glass Now) |

## Connecting Google Business Profile

1. In Google Cloud Console, enable the My Business Account Management API, My Business Business Information API and Google My Business API, and request Business Profile API access for the project.
2. Create an OAuth client (Web application) with redirect URI `https://<your-domain>/api/auth/google-bp/callback` (and the localhost equivalent).
3. Set `GOOGLE_BP_CLIENT_ID` and `GOOGLE_BP_CLIENT_SECRET`, plus `POSTGRES_URL` so the token and the locations cache persist.
4. Deploy, sign in as an admin, open **User Management → Connect Google** and sign in with a Google account that has Manager access to every Business Profile account.
5. On the Locations page click **Refresh now** to build the cache (a cron repeats this every two hours), then import shop numbers and run **Sync GBP mappings** on the Admin page.

The header badge shows the connection state: Demo Mode, Not Connected, Google Live or Google Error.

## How it works

```
Browser → JWT cookie → Next.js API routes → lib/google-bp.js → Google Business Profile APIs
                                          ↘ Vercel Postgres (locations cache, shop numbers, audit tables)
```

Google lists locations per account, 100 per page, so the app keeps a cache (`lm_locations`) refreshed by cron and reads from it. Edits go straight to Google with an `updateMask`, then merge into the cache. Bulk work runs in batches of 50 with a 250 ms gap, stops at a 60 s budget per request and hands the remainder back to the browser to continue.

See `CLAUDE.md` for the full architecture notes.

## Deploy to Vercel

1. Import the repo; set the environment variables from `.env.example`.
2. Add a Vercel Postgres store and link it.
3. After the first deploy, sign in as an admin and open **API Status → Initialize / Migrate Database**.
4. `vercel.json` schedules the locations refresh (every 2 hours) and the expired-offer cleanup (daily).

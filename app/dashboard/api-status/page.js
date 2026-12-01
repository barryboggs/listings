"use client";

import { useState, useEffect } from "react";
import { useUser } from "../layout";

export default function ApiStatusPage() {
  const currentUser = useUser();
  const [apiStatus, setApiStatus] = useState(null);
  const [dbStatus, setDbStatus] = useState(null);
  const [lastPing, setLastPing] = useState("Checking...");
  const [dbInitializing, setDbInitializing] = useState(false);

  // Database Storage section is admin/manager only — editors and viewers
  // don't manage storage and shouldn't see the Initialize/Reset control.
  const canSeeDbSection = currentUser?.role === "admin" || currentUser?.role === "manager";
  const isAdmin = currentUser?.role === "admin";

  useEffect(() => {
    const poll = () =>
      fetch("/api/gbp/status")
        .then((res) => res.json())
        .then((data) => { setApiStatus(data); setLastPing("Just now"); })
        .catch(() => {
          setApiStatus({ gbp: { state: "failing", lastErrorMessage: "Status check failed" }, mode: "error" });
          setLastPing("Failed");
        });
    poll();

    fetch("/api/db")
      .then((res) => res.json())
      .then((data) => setDbStatus(data))
      .catch(() => setDbStatus({ hasPostgres: false, mode: "memory" }));

    const interval = setInterval(poll, 60000);
    return () => clearInterval(interval);
  }, []);

  const initDb = async () => {
    setDbInitializing(true);
    try {
      const res = await fetch("/api/db", { method: "POST" });
      const data = await res.json();
      setDbStatus({ ...dbStatus, initialized: data.initialized, initResult: data });
    } catch { }
    setDbInitializing(false);
  };

  const gbp = apiStatus?.gbp || {};

  const STATE_DISPLAY = {
    healthy: { label: "Healthy", color: "#34d399" },
    failing: { label: "Failing", color: "#f87171" },
    untested: { label: "Connected", color: "#93c5fd" },
    not_connected: { label: "Not Connected", color: "#fbbf24" },
    no_credentials: { label: "Not Configured", color: "#fbbf24" },
  };
  const gbpDisplay = STATE_DISPLAY[gbp.state] || { label: apiStatus ? "—" : "Checking…", color: "#666" };

  const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString() : null);

  const gbpDetail = !apiStatus
    ? "Checking connection…"
    : gbp.state === "healthy"
    ? gbp.lastSuccessAt ? `Last success: ${fmtTime(gbp.lastSuccessAt)}` : "Google Business Profile responding"
    : gbp.state === "failing"
    ? gbp.lastErrorMessage || "Last call failed"
    : gbp.state === "untested"
    ? "Token present — no calls made yet this session"
    : gbp.state === "not_connected"
    ? "Credentials set; an admin must click Connect Google"
    : "Set GOOGLE_BP_CLIENT_ID / GOOGLE_BP_CLIENT_SECRET";

  const endpoints = [
    { method: "GET", api: "Account Management v1", path: "/accounts", desc: "Business Profile accounts the connected user manages" },
    { method: "GET", api: "Business Information v1", path: "/accounts/{a}/locations", desc: "List locations (100 per page, readMask) — feeds the cache" },
    { method: "GET", api: "Business Information v1", path: "/locations/{id}", desc: "One location with readMask" },
    { method: "PATCH", api: "Business Information v1", path: "/locations/{id}?updateMask=", desc: "Edit hours, phone, website, status, categories, description" },
    { method: "GET", api: "Business Information v1", path: "/categories?filter=displayName=", desc: "Category search for the pickers" },
    { method: "POST", api: "My Business v4", path: "/accounts/{a}/locations/{l}/media", desc: "Bulk photo push" },
    { method: "POST", api: "My Business v4", path: "/accounts/{a}/locations/{l}/localPosts", desc: "Bulk posts and offers" },
    { method: "GET", api: "My Business v4", path: "/accounts/{a}/locations/{l}/reviews", desc: "Review sync" },
  ];

  const methodColors = { GET: "#34d399", PUT: "#fbbf24", PATCH: "#fbbf24", POST: "#93c5fd", DELETE: "#f87171" };

  return (
    <>
      <div className="mb-6">
        <h2 className="text-lg font-bold text-white">API Connection Status</h2>
        <p className="text-xs mt-0.5" style={{ color: "#666" }}>
          Google Business Profile connection health and architecture overview
        </p>
      </div>

      {/* Status cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        {[
          { label: "Google Business Profile", value: gbpDisplay.label, detail: gbpDetail, color: gbpDisplay.color },
          { label: "Last Check", value: lastPing, detail: "Polled every 60 seconds", color: apiStatus ? "#34d399" : "#f87171" },
          { label: "Token", value: gbp.hasToken ? (gbp.isExpired ? "Refreshing" : "Present") : "None", detail: gbp.expiresAt ? `Access token expires ${fmtTime(gbp.expiresAt)}` : "Refresh token persisted in Postgres", color: gbp.hasToken ? "#34d399" : "#fbbf24" },
          { label: "Database", value: dbStatus?.hasPostgres ? "Postgres" : "Memory", detail: dbStatus?.hasPostgres ? "Vercel Postgres connected" : "In-memory (resets on cold start)", color: dbStatus?.hasPostgres ? "#34d399" : "#fbbf24" },
        ].map((card) => (
          <div key={card.label} className="p-4 rounded-lg" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
            <div className="flex justify-between items-center mb-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "#666" }}>{card.label}</span>
              <span className="w-2 h-2 rounded-full pulse-dot" style={{ background: card.color }} />
            </div>
            <div className="text-xl font-bold text-white">{card.value}</div>
            <div className="text-[11px] mt-0.5" style={{ color: "#555" }}>{card.detail}</div>
          </div>
        ))}
      </div>

      {/* Connection section */}
      {(gbp.state === "not_connected" || gbp.state === "failing") && (
        <div className="rounded-xl p-5 mb-6" style={{ background: "#2d1b0020", border: "1px solid #5c3a0040" }}>
          <h3 className="text-xs font-bold uppercase tracking-wider mb-2" style={{ color: "#fbbf24" }}>
            {gbp.state === "not_connected" ? "Google account not connected" : "Google calls are failing"}
          </h3>
          <p className="text-xs mb-3" style={{ color: "#aaa" }}>
            {gbp.state === "not_connected"
              ? "The app has Google credentials but no admin has signed in yet. One admin with Manager access to every Business Profile account connects once; the refresh token is stored in Postgres."
              : `Most recent error: ${gbp.lastErrorMessage || "unknown"}. If the token was revoked, reconnect below.`}
          </p>
          {isAdmin ? (
            <a href="/api/auth/google-bp/start" className="inline-block px-4 py-2 rounded-md text-xs font-semibold text-white" style={{ background: "#0ea5e9", textDecoration: "none" }}>
              Connect Google
            </a>
          ) : (
            <p className="text-[11px]" style={{ color: "#666" }}>Ask an admin to connect Google from the Admin page.</p>
          )}
        </div>
      )}

      {/* Database section — admin/manager only */}
      {canSeeDbSection && (
      <div className="rounded-xl p-5 mb-6" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
        <h3 className="text-xs font-bold uppercase tracking-wider mb-4" style={{ color: "#aaa" }}>Database Storage</h3>
        {dbStatus?.hasPostgres ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full" style={{ background: "#34d399" }} />
              <span className="text-sm text-white font-semibold">Vercel Postgres connected</span>
            </div>
            <p className="text-xs" style={{ color: "#888" }}>
              Users, shop numbers, the locations cache, the Google token and every audit log persist across deployments and cold starts.
            </p>
            <button
              onClick={initDb}
              disabled={dbInitializing}
              className="px-4 py-2 rounded-md text-xs font-semibold transition-opacity"
              style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#aaa", opacity: dbInitializing ? 0.6 : 1 }}
            >
              {dbInitializing ? "Initializing..." : "Initialize / Migrate Database"}
            </button>
            {dbStatus?.initResult && (
              <div className="text-[11px] px-3 py-2 rounded" style={{ background: dbStatus.initResult.initialized ? "#0d281820" : "#2d0a0a20", color: dbStatus.initResult.initialized ? "#34d399" : "#f87171", border: `1px solid ${dbStatus.initResult.initialized ? "#2d5a2d40" : "#5c1a1a40"}` }}>
                {dbStatus.initResult.initialized ? "Tables created or migrated (idempotent)." : `Error: ${dbStatus.initResult.reason}`}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full" style={{ background: "#fbbf24" }} />
              <span className="text-sm text-white font-semibold">In-memory storage</span>
            </div>
            <p className="text-xs" style={{ color: "#888" }}>
              Users, shop numbers and the Google token are stored in memory and reset when the serverless function cold starts. The locations cache is unavailable, so every page load walks Google.
            </p>
            <div className="text-xs leading-relaxed p-3 rounded" style={{ background: "#1a1a1d", border: "1px solid #222", color: "#777" }}>
              <strong style={{ color: "#aaa" }}>To enable persistent storage:</strong>
              <br />1. In Vercel dashboard: Storage → Create Database → Postgres
              <br />2. Link the database to this project
              <br />3. Run <span className="font-mono" style={{ color: "#93c5fd" }}>vercel env pull .env.local</span> to get credentials locally
              <br />4. Redeploy, then click &quot;Initialize Database&quot; on this page
            </div>
          </div>
        )}
      </div>
      )}

      {/* Endpoints */}
      <div className="rounded-xl p-5 mb-6" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
        <h3 className="text-xs font-bold uppercase tracking-wider mb-4" style={{ color: "#aaa" }}>Google APIs in use</h3>
        <div className="space-y-2.5">
          {endpoints.map((ep, i) => (
            <div key={i} className="flex items-center gap-3 px-4 py-3 rounded-lg" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
              <span className="font-mono text-xs font-bold px-2 py-0.5 rounded" style={{ color: methodColors[ep.method], background: methodColors[ep.method] + "15" }}>{ep.method}</span>
              <span className="font-mono text-xs flex-1" style={{ color: "#ccc" }}>{ep.path}</span>
              <span className="text-[11px] hidden md:block" style={{ color: "#666" }}>{ep.desc}</span>
              <span className="text-[10px] font-mono hidden sm:block" style={{ color: "#555" }}>{ep.api}</span>
            </div>
          ))}
        </div>
        <div className="mt-3 text-[11px]" style={{ color: "#555" }}>
          Quotas: about 300 requests per minute per project and 10 edits per minute per profile. Bulk routes space calls 250 ms apart and stop at a 60 s budget per request, handing the rest back to the browser to continue.
        </div>
      </div>

      {/* Architecture */}
      <div className="rounded-xl p-5 mb-6" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
        <h3 className="text-xs font-bold uppercase tracking-wider mb-4" style={{ color: "#aaa" }}>System Architecture</h3>
        <div className="font-mono text-xs leading-loose" style={{ color: "#888" }}>
          <div className="p-5 rounded-lg space-y-5" style={{ background: "#111113", border: "1px solid #1e1e22" }}>
            {[
              { title: "Team Members", sub: "Unlimited users", note: "Browser / JWT cookie", color: "#f472b6" },
              { title: "This App", sub: "Next.js on Vercel", note: "Roles, brand scoping, audit log", color: "#6ee7b7" },
              { title: "Vercel Postgres", sub: "Cache + shop map + tokens", note: "lm_locations refreshed every 2h", color: "#93c5fd" },
              { title: "One Google token", sub: "OAuth, business.manage", note: "Server-side only; refresh token persisted", color: "#fbbf24" },
              { title: "Google Business Profile", sub: "Business Information · My Business v4", note: "→ Google Search & Maps", color: "#f97316" },
            ].map((row, idx, arr) => (
              <div key={row.title}>
                <div className="flex items-center gap-3">
                  <div className="px-3 py-2 rounded-md text-center" style={{ background: row.color + "20", border: `1px solid ${row.color}40`, color: row.color, minWidth: "180px" }}>
                    <div className="text-[10px] uppercase tracking-wider font-bold mb-0.5">{row.title}</div>
                    <div className="text-[10px] font-normal" style={{ color: row.color + "aa" }}>{row.sub}</div>
                  </div>
                  <div className="flex-1 border-t border-dashed" style={{ borderColor: "#333" }} />
                  <span className="text-[10px]" style={{ color: "#555" }}>{row.note}</span>
                </div>
                {idx < arr.length - 1 && <div className="flex justify-center mt-5"><span style={{ color: "#555" }}>↓</span></div>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

"use client";

import { useEffect, useMemo, useState } from "react";
import EditModal from "@/components/EditModal";

/**
 * Listing Health page.
 *
 * Filters the full location list to profiles Google flags as needing
 * attention and surfaces them as a sortable triage view. Clicking a row
 * opens EditModal directly on the Issues tab.
 *
 * The data is the same `issues` array exposed by /api/locations — derived
 * from Google's own signals (pending edits, Google-suggested updates,
 * duplicates, lost verification, permanent closure, missing hours). See
 * lib/gbp-locations.js locationIssues().
 */
const ISSUE_LABELS = {
  PENDING_EDITS: "Pending review",
  GOOGLE_UPDATED: "Google suggested changes",
  DUPLICATE: "Duplicate",
  NOT_VERIFIED: "Not verified",
  CLOSED_PERMANENTLY: "Permanently closed",
  NO_HOURS: "No hours",
};

export default function HealthPage() {
  const [locations, setLocations] = useState([]);
  const [brands, setBrands] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [sortBy, setSortBy] = useState("issues"); // issues | brand | name | state
  const [brandFilter, setBrandFilter] = useState("all");
  const [codeFilter, setCodeFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [toast, setToast] = useState(null);

  const fetchLocations = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/locations");
      const data = await res.json();
      setLocations(data.locations || []);
      setBrands(data.brands || []);
    } catch {
      // best-effort — leave whatever's loaded
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchLocations();
  }, []);

  const flagged = useMemo(
    () => (locations || []).filter((l) => Array.isArray(l.issues) && l.issues.length > 0),
    [locations]
  );

  // Per-code counts for the filter chips.
  const codeCounts = useMemo(() => {
    const acc = {};
    for (const l of flagged) for (const i of l.issues) acc[i.code] = (acc[i.code] || 0) + 1;
    return acc;
  }, [flagged]);

  const visible = useMemo(() => {
    const filtered = flagged.filter((l) => {
      if (brandFilter !== "all" && l.brand !== brandFilter) return false;
      if (codeFilter !== "all" && !l.issues.some((i) => i.code === codeFilter)) return false;
      if (!search) return true;
      const q = search.toLowerCase();
      return (
        (l.name || "").toLowerCase().includes(q) ||
        (l.city || "").toLowerCase().includes(q) ||
        (l.state || "").toLowerCase().includes(q) ||
        (l.zip || "").includes(search) ||
        (l.shopId && l.shopId.toString().includes(search))
      );
    });
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (sortBy) {
        case "issues": {
          const sev = (l) => l.issues.filter((i) => i.severity === "error").length * 10 + l.issues.length;
          return sev(b) - sev(a);
        }
        case "brand":
          return (a.brand || "").localeCompare(b.brand || "");
        case "state":
          return (a.state || "").localeCompare(b.state || "") || (a.city || "").localeCompare(b.city || "");
        case "name":
          return (a.name || "").localeCompare(b.name || "");
        default:
          return 0;
      }
    });
    return sorted;
  }, [flagged, brandFilter, codeFilter, search, sortBy]);

  const totalIssues = visible.reduce((acc, l) => acc + l.issues.length, 0);
  const showToast = (msg) => setToast(msg);

  const handleSave = async (locationData) => {
    setEditing(null);
    const keys = Object.keys(locationData.changes || {});
    if (keys.length === 0) {
      showToast("No changes to save");
      return;
    }
    try {
      const res = await fetch(`/api/locations/${encodeURIComponent(locationData.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(locationData),
      });
      const result = await res.json();
      if (result.success) {
        showToast(`Saved to Google — refreshing health view…`);
        fetchLocations();
      } else {
        showToast(`Error: ${result.error || "Update failed"}`);
      }
    } catch {
      showToast("Network error — please try again");
    }
  };

  return (
    <>
      {toast && (
        <div className="fixed bottom-6 right-6 z-[60] animate-slide-up px-5 py-3 rounded-lg text-sm font-medium flex items-start gap-3 max-w-lg" style={{ background: "#1a2e1a", border: "1px solid #2d5a2d", color: "#6ee7b7" }}>
          <span className="flex-shrink-0 mt-0.5">✓</span>
          <span className="flex-1">{toast}</span>
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="flex-shrink-0 opacity-60 hover:opacity-100" style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer", fontSize: "1rem", lineHeight: 1 }}>×</button>
        </div>
      )}

      <div className="flex flex-wrap justify-between items-baseline gap-3 mb-5">
        <div>
          <h2 className="text-lg font-bold text-white">Listing Health</h2>
          <p className="text-xs mt-0.5" style={{ color: "#666" }}>
            Google Business Profiles that need attention — pending reviews, Google-suggested changes, duplicates, verification and missing hours. Click a row to open it.
          </p>
        </div>
        {!loading && (
          <div className="flex gap-3 items-baseline">
            <div className="text-right">
              <div className="text-2xl font-bold" style={{ color: visible.length > 0 ? "#fbbf24" : "#34d399" }}>{visible.length}</div>
              <div className="text-[10px] uppercase tracking-wider" style={{ color: "#888" }}>Profiles</div>
            </div>
            <div className="text-right">
              <div className="text-2xl font-bold" style={{ color: totalIssues > 0 ? "#fbbf24" : "#34d399" }}>{totalIssues}</div>
              <div className="text-[10px] uppercase tracking-wider" style={{ color: "#888" }}>Flags</div>
            </div>
            <div className="text-right">
              <div className="text-2xl font-bold text-white">{locations.length}</div>
              <div className="text-[10px] uppercase tracking-wider" style={{ color: "#888" }}>All Locations</div>
            </div>
          </div>
        )}
      </div>

      {loading && (
        <div className="flex items-center justify-center py-20">
          <div className="text-sm" style={{ color: "#666" }}>Loading…</div>
        </div>
      )}

      {!loading && (
        <>
          {/* Issue-type chips */}
          <div className="flex flex-wrap gap-1.5 mb-3">
            <button
              onClick={() => setCodeFilter("all")}
              className="px-2.5 py-1 rounded text-[11px] font-semibold"
              style={{ background: codeFilter === "all" ? "#1c1c1f" : "transparent", border: `1px solid ${codeFilter === "all" ? "#2a2a2e" : "transparent"}`, color: codeFilter === "all" ? "#ddd" : "#666" }}
            >
              All ({flagged.length})
            </button>
            {Object.entries(codeCounts).sort((a, b) => b[1] - a[1]).map(([code, count]) => {
              const active = codeFilter === code;
              return (
                <button
                  key={code}
                  onClick={() => setCodeFilter(active ? "all" : code)}
                  className="px-2.5 py-1 rounded text-[11px] font-semibold"
                  style={{ background: active ? "#2d1b00" : "transparent", border: `1px solid ${active ? "#5c3a00" : "#2a2a2e"}`, color: active ? "#fbbf24" : "#888" }}
                >
                  {ISSUE_LABELS[code] || code} ({count})
                </button>
              );
            })}
          </div>

          {/* Filter row */}
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <select value={brandFilter} onChange={(e) => setBrandFilter(e.target.value)} className="px-3 py-2 rounded-md text-xs" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" }}>
              <option value="all">All brands</option>
              {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="px-3 py-2 rounded-md text-xs" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" }}>
              <option value="issues">Most serious first</option>
              <option value="brand">Brand</option>
              <option value="state">State / city</option>
              <option value="name">Location name</option>
            </select>
            <input
              placeholder="Search shop #, name, city, state, or ZIP…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ml-auto px-3 py-2 rounded-md text-xs w-72"
              style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" }}
            />
          </div>

          {visible.length === 0 ? (
            <div className="rounded-xl py-16 text-center" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
              <div className="text-2xl mb-2">✓</div>
              <h3 className="text-sm font-semibold text-white mb-1">Nothing needs attention</h3>
              <p className="text-xs" style={{ color: "#666" }}>
                {brandFilter !== "all" || search || codeFilter !== "all"
                  ? "No profiles match the current filters."
                  : "Every Google Business Profile is reporting clean. Nice."}
              </p>
            </div>
          ) : (
            <div className="rounded-xl overflow-hidden" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
              <div className="hidden lg:grid items-center px-4 py-2.5" style={{ gridTemplateColumns: "4px 0.45fr 1.1fr 0.7fr 1.6fr 72px", borderBottom: "1px solid #1e1e22" }}>
                <span />
                {["Shop #", "Location", "City, State", "Flags", ""].map((h, i) => (
                  <span key={i} className="text-[10px] font-bold tracking-widest uppercase" style={{ color: "#555" }}>{h}</span>
                ))}
              </div>

              {visible.map((loc, i) => {
                const brandColor = brands.find((b) => b.id === loc.brand)?.color || "#666";
                return (
                  <div
                    key={loc.id}
                    onClick={() => setEditing(loc)}
                    className="cursor-pointer transition-colors hover:bg-[#1a1a1d]"
                    style={{ borderBottom: i < visible.length - 1 ? "1px solid #1a1a1d" : "none" }}
                  >
                    <div className="hidden lg:grid items-center px-4 py-3" style={{ gridTemplateColumns: "4px 0.45fr 1.1fr 0.7fr 1.6fr 72px" }}>
                      <span className="w-[3px] h-7 rounded" style={{ background: brandColor }} />
                      <span className="text-xs font-mono font-semibold" style={{ color: loc.shopId ? "#93c5fd" : "#333" }}>{loc.shopId || "—"}</span>
                      <span className="text-sm font-semibold text-white truncate pr-2">{loc.name}</span>
                      <span className="text-xs truncate" style={{ color: "#888" }}>{loc.city}, {loc.state}</span>
                      <span className="flex flex-wrap gap-1">
                        {loc.issues.map((issue) => (
                          <span key={issue.code} className="font-mono px-1.5 py-0.5 rounded text-[10px]" style={{ background: issue.severity === "error" ? "#2d0a0a" : "#2d1b00", color: issue.severity === "error" ? "#f87171" : "#fbbf24" }} title={issue.message}>
                            {ISSUE_LABELS[issue.code] || issue.code}
                          </span>
                        ))}
                      </span>
                      <button className="px-2.5 py-1 rounded text-[11px] font-semibold" style={{ background: "#222", border: "1px solid #2a2a2e", color: "#888" }}>Open</button>
                    </div>

                    <div className="lg:hidden p-4 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <span className="w-[3px] h-5 rounded" style={{ background: brandColor }} />
                        {loc.shopId && <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded" style={{ background: "#0c1a2e", color: "#93c5fd" }}>#{loc.shopId}</span>}
                        <span className="text-sm font-semibold text-white">{loc.name}</span>
                      </div>
                      <div className="text-[11px]" style={{ color: "#888" }}>{loc.city}, {loc.state}</div>
                      <div className="flex flex-wrap gap-1">
                        {loc.issues.map((issue) => (
                          <span key={issue.code} className="font-mono px-1.5 py-0.5 rounded text-[10px]" style={{ background: issue.severity === "error" ? "#2d0a0a" : "#2d1b00", color: issue.severity === "error" ? "#f87171" : "#fbbf24" }}>
                            {ISSUE_LABELS[issue.code] || issue.code}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-2.5 text-[11px] text-right" style={{ color: "#444" }}>
            Showing {visible.length} of {flagged.length} flagged profiles
          </div>
        </>
      )}

      {editing && (
        <EditModal location={editing} brands={brands} onClose={() => setEditing(null)} onSave={handleSave} initialTab="issues" />
      )}
    </>
  );
}

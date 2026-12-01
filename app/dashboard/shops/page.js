"use client";

import { useState, useEffect, useRef } from "react";
import { useUser } from "../layout";
import { getBrandConfig } from "@/lib/data";

export default function ShopsPage() {
  const currentUser = useUser();
  const fileInputRef = useRef(null);
  const [shops, setShops] = useState([]);
  const [stats, setStats] = useState({ total: 0, matched: 0, unmatched: 0 });
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [matching, setMatching] = useState(false);
  const [toast, setToast] = useState(null);
  const [importResult, setImportResult] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [filter, setFilter] = useState("all"); // all, matched, unmatched
  const [brandFilter, setBrandFilter] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(100);

  // "Locations missing a shop number" inline-assignment section.
  const [locations, setLocations] = useState([]);
  const [assignBrand, setAssignBrand] = useState("all");
  const [assignInputs, setAssignInputs] = useState({}); // { [locationId]: typedShopNumber }
  const [assignedIds, setAssignedIds] = useState(new Set()); // locations assigned this session
  const [assignBusy, setAssignBusy] = useState(null); // location id currently saving

  // Persistent toast — dismissed by the × button. Auto-dismiss risks
  // users missing outcomes when they step away during long imports.
  const showToast = (msg, isError) => {
    setToast({ msg, isError });
  };

  const fetchShops = () => {
    fetch("/api/shops")
      .then((r) => r.json())
      .then((data) => {
        setShops(data.shops || []);
        setStats({ total: data.total || 0, matched: data.matched || 0, unmatched: data.unmatched || 0 });
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchShops();
    fetch("/api/locations")
      .then((r) => r.json())
      .then((d) => setLocations(d.locations || []))
      .catch(() => {});
  }, []);

  // Google profiles with no shop number, minus any assigned this session.
  const missingLocations = locations.filter((l) => !l.shopId && !assignedIds.has(l.id));
  const missingByBrand = missingLocations.reduce((acc, l) => {
    acc[l.brand] = (acc[l.brand] || 0) + 1;
    return acc;
  }, {});
  const visibleMissing =
    assignBrand === "all"
      ? missingLocations
      : missingLocations.filter((l) => l.brand === assignBrand);

  const handleAssign = async (loc) => {
    const shopId = (assignInputs[loc.id] || "").trim();
    if (!shopId) { showToast("Enter a shop number first", true); return; }

    setAssignBusy(loc.id);
    try {
      const res = await fetch("/api/shop-numbers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "assign",
          shopId,
          gbpLocationId: loc.gbpName || `locations/${loc.id}`,
          gbpAccountId: loc.accountName || null,
          brand: loc.brand,
          streetAddress: loc.address,
          city: loc.city,
          state: loc.state,
          zip: loc.zip,
          phone: loc.phone,
          website: loc.website,
          locationName: loc.name,
        }),
      });
      const result = await res.json();
      if (res.ok && result.success) {
        setAssignedIds((prev) => new Set(prev).add(loc.id));
        showToast(`Shop #${shopId} assigned to ${loc.name}`);
        fetchShops(); // refresh shop-record list + stats
      } else {
        showToast(result.error || "Assignment failed", true);
      }
    } catch (error) {
      showToast("Assignment failed — " + error.message, true);
    }
    setAssignBusy(null);
  };

  // The auto-matcher on the server reads a handful of fields per location. Sending
  // the full location objects (~2 KB each, thousands of shops) blows past
  // Vercel's 4.5 MB request-body limit, which answers with an HTML error
  // page and shows up in the browser as "JSON.parse: unexpected character".
  const trimForMatching = (locs) =>
    (locs || []).map((l) => ({
      id: l.id,
      gbpName: l.gbpName,
      accountName: l.accountName,
      storeCode: l.storeCode,
      website: l.website,
      websiteRaw: l.websiteRaw,
      phone: l.phone,
      address: l.address,
      city: l.city,
    }));

  // Read a response as text first so a non-JSON body (Vercel 413/504 page)
  // becomes a readable error instead of a bare JSON.parse failure.
  const readJson = async (res) => {
    const raw = await res.text();
    try {
      return JSON.parse(raw);
    } catch {
      const snippet = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
      throw new Error(`Server didn't return a readable answer (HTTP ${res.status}${snippet ? `: ${snippet}` : ""})`);
    }
  };

  const handleFileSelect = async (file) => {
    if (!file) return;
    if (!file.name.endsWith(".csv")) {
      showToast("Please select a CSV file", true);
      return;
    }

    setImporting(true);
    setImportResult(null);

    try {
      const csvData = await file.text();

      // Get current locations for auto-matching
      const locRes = await fetch("/api/locations");
      const locData = await locRes.json();

      const res = await fetch("/api/shops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "import",
          csvData,
          locations: trimForMatching(locData.locations),
        }),
      });

      const result = await readJson(res);
      if (res.ok) {
        setImportResult(result);
        showToast(`Imported ${result.imported} shop numbers, matched ${result.matched} to Google profiles`);
        fetchShops();
      } else {
        showToast(result.error || "Import failed", true);
      }
    } catch (error) {
      showToast("Import failed — " + error.message, true);
    }

    setImporting(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files[0];
    handleFileSelect(file);
  };

  const handleReMatch = async () => {
    setMatching(true);
    try {
      const locRes = await fetch("/api/locations");
      const locData = await locRes.json();

      const res = await fetch("/api/shops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "match",
          locations: trimForMatching(locData.locations),
        }),
      });

      const result = await readJson(res);
      if (res.ok) {
        showToast(`Re-matched: ${result.matched} matched, ${result.unmatched} unmatched`);
        fetchShops();
      } else {
        showToast(result.error || "Re-match failed", true);
      }
    } catch (error) {
      showToast("Re-match failed — " + error.message, true);
    }
    setMatching(false);
  };

  // Export currently-filtered shops to a CSV the admin can open in Excel /
  // diff against their master Driven Brands shop list to find shops that
  // have no Google Business Profile match yet. Respects the active brand/matched/search filters
  // so the export targets whatever the user is currently looking at.
  const handleExport = () => {
    if (filteredShops.length === 0) {
      showToast("No shops to export with the current filters", true);
      return;
    }

    const csvEscape = (val) => {
      const s = String(val ?? "");
      if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };

    const headers = [
      "Shop ID",
      "Brand",
      "Street Address",
      "Address 2",
      "City",
      "State",
      "Zip",
      "Country",
      "Phone",
      "Website",
      "Status",
      "GBP Location",
      "GBP Account",
      "Matched At",
    ];

    const rows = filteredShops.map((s) => [
      s.shop_id || "",
      s.brand || "",
      s.street_address || "",
      s.address2 || "",
      s.city || "",
      s.state || "",
      s.zip || "",
      s.country || "",
      s.phone || "",
      s.website || "",
      s.gbp_location_id ? "Linked" : "Unmatched",
      s.gbp_location_id || "",
      s.gbp_account_id || "",
      s.gbp_matched_at || "",
    ]);

    const csv = [
      headers.map(csvEscape).join(","),
      ...rows.map((row) => row.map(csvEscape).join(",")),
    ].join("\r\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const today = new Date().toISOString().split("T")[0];
    const brandPart = brandFilter === "all" ? "all-brands" : brandFilter;
    const filterPart = filter === "all" ? "" : `-${filter}`;
    const filename = `shop-numbers-${brandPart}${filterPart}-${today}.csv`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);

    showToast(`Exported ${filteredShops.length} shops to ${filename}`);
  };

  const handleClear = async () => {
    if (!confirm("Delete all shop number data? This cannot be undone.")) return;
    try {
      await fetch("/api/shops", { method: "DELETE" });
      showToast("All shop numbers cleared");
      fetchShops();
    } catch {}
  };

  // Filter and search
  const filteredShops = shops.filter((s) => {
    if (brandFilter !== "all" && s.brand !== brandFilter) return false;
    if (filter === "matched" && !s.gbp_location_id) return false;
    if (filter === "unmatched" && s.gbp_location_id) return false;
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      return (
        (s.shop_id && s.shop_id.toLowerCase().includes(term)) ||
        (s.street_address && s.street_address.toLowerCase().includes(term)) ||
        (s.city && s.city.toLowerCase().includes(term)) ||
        (s.brand && s.brand.toLowerCase().includes(term)) ||
        (s.phone && s.phone.includes(term))
      );
    }
    return true;
  });

  // Group by brand for summary
  const brandSummary = shops.reduce((acc, s) => {
    if (!acc[s.brand]) acc[s.brand] = { total: 0, matched: 0 };
    acc[s.brand].total++;
    if (s.gbp_location_id) acc[s.brand].matched++;
    return acc;
  }, {});

  if (currentUser?.role !== "admin") {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <div className="text-3xl mb-3">🔒</div>
          <h2 className="text-base font-bold text-white mb-1">Access Restricted</h2>
          <p className="text-sm" style={{ color: "#666" }}>Only admin users can manage shop numbers.</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return <div className="flex items-center justify-center py-20"><span className="text-sm" style={{ color: "#666" }}>Loading shop numbers...</span></div>;
  }

  return (
    <>
      {toast && (
        <div className="fixed bottom-6 right-6 z-[60] animate-slide-up px-5 py-3 rounded-lg text-sm font-medium flex items-start gap-3 max-w-lg" style={{ background: toast.isError ? "#2d0a0a" : "#1a2e1a", border: `1px solid ${toast.isError ? "#5c1a1a" : "#2d5a2d"}`, color: toast.isError ? "#f87171" : "#6ee7b7" }}>
          <span className="flex-shrink-0 mt-0.5">{toast.isError ? "✗" : "✓"}</span>
          <span className="flex-1">{toast.msg}</span>
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="flex-shrink-0 opacity-60 hover:opacity-100" style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer", fontSize: "1rem", lineHeight: 1 }}>×</button>
        </div>
      )}

      <div className="flex flex-wrap justify-between items-center gap-3 mb-5">
        <div>
          <h2 className="text-lg font-bold text-white">Shop Numbers</h2>
          <p className="text-xs mt-0.5" style={{ color: "#666" }}>Import and match shop IDs to Google Business Profiles</p>
        </div>
        <div className="flex gap-2">
          {stats.total > 0 && (
            <>
              <button
                onClick={handleExport}
                disabled={filteredShops.length === 0}
                title={filteredShops.length === 0 ? "No shops match the current filters" : `Export ${filteredShops.length} filtered shops to CSV`}
                className="px-3 py-1.5 rounded-md text-xs font-semibold"
                style={{ background: "#0c1a2e", border: "1px solid #1e3a5f", color: "#93c5fd", opacity: filteredShops.length === 0 ? 0.5 : 1 }}
              >
                Export CSV ({filteredShops.length})
              </button>
              <button onClick={handleReMatch} disabled={matching} className="px-3 py-1.5 rounded-md text-xs font-semibold" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#aaa", opacity: matching ? 0.6 : 1 }}>
                {matching ? "Matching..." : "Re-Match All"}
              </button>
              <button onClick={handleClear} className="px-3 py-1.5 rounded-md text-xs font-semibold" style={{ background: "#2d0a0a", border: "1px solid #5c1a1a", color: "#f87171" }}>
                Clear All
              </button>
            </>
          )}
        </div>
      </div>

      {/* Stats cards — reflect brand filter when active */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        {(() => {
          const filteredForStats = brandFilter === "all" ? shops : shops.filter((s) => s.brand === brandFilter);
          const fTotal = filteredForStats.length;
          const fMatched = filteredForStats.filter((s) => s.gbp_location_id).length;
          const fUnmatched = fTotal - fMatched;
          const brandLabel = brandFilter !== "all" ? ` (${getBrandConfig(brandFilter).name})` : "";
          return [
            { label: `Total Shops${brandLabel}`, value: fTotal, color: "#e8e8e8" },
            { label: "Matched", value: fMatched, color: "#34d399" },
            { label: "Unmatched", value: fUnmatched, color: fUnmatched > 0 ? "#fbbf24" : "#34d399" },
            { label: "Match Rate", value: fTotal > 0 ? `${Math.round((fMatched / fTotal) * 100)}%` : "—", color: "#93c5fd" },
          ];
        })().map((stat) => (
          <div key={stat.label} className="px-4 py-3 rounded-lg" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
            <div className="text-[11px] font-semibold" style={{ color: "#888" }}>{stat.label}</div>
            <div className="text-2xl font-bold mt-0.5" style={{ color: stat.color }}>{stat.value}</div>
          </div>
        ))}
      </div>

      {/* CSV Upload area */}
      <div
        className="rounded-xl p-6 mb-5 text-center transition-colors cursor-pointer"
        style={{
          background: dragOver ? "#0c1a2e" : "#151517",
          border: `2px dashed ${dragOver ? "#93c5fd" : importing ? "#555" : "#2a2a2e"}`,
        }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        onClick={() => !importing && fileInputRef.current?.click()}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv"
          className="hidden"
          onChange={(e) => handleFileSelect(e.target.files[0])}
        />
        {importing ? (
          <div>
            <div className="text-lg mb-2" style={{ color: "#93c5fd" }}>Importing...</div>
            <p className="text-xs" style={{ color: "#666" }}>Parsing CSV, importing to database, and auto-matching to Google Business Profiles</p>
          </div>
        ) : (
          <div>
            <div className="text-2xl mb-2">{stats.total > 0 ? "📋" : "📤"}</div>
            <div className="text-sm font-semibold text-white mb-1">
              {stats.total > 0 ? "Upload Updated CSV" : "Upload Shop Numbers CSV"}
            </div>
            <p className="text-xs" style={{ color: "#666" }}>
              Drag and drop your CSV here, or click to browse. Expected columns: Shop ID, Brand Name, Street Address, City, Phone, Website
            </p>
            {stats.total > 0 && (
              <p className="text-[10px] mt-2" style={{ color: "#555" }}>
                Re-importing will update existing records and add new ones (matched by Shop ID)
              </p>
            )}
          </div>
        )}
      </div>

      {/* Import results */}
      {importResult && (
        <div className="rounded-xl p-4 mb-5" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
          <h4 className="text-xs font-bold uppercase tracking-wider mb-3" style={{ color: "#aaa" }}>Import Results</h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="text-center">
              <div className="text-lg font-bold" style={{ color: "#34d399" }}>{importResult.imported}</div>
              <div className="text-[10px]" style={{ color: "#666" }}>Imported</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold" style={{ color: importResult.importErrors > 0 ? "#f87171" : "#34d399" }}>{importResult.importErrors}</div>
              <div className="text-[10px]" style={{ color: "#666" }}>Import Errors</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold" style={{ color: "#93c5fd" }}>{importResult.matched}</div>
              <div className="text-[10px]" style={{ color: "#666" }}>Auto-Matched</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold" style={{ color: importResult.unmatched > 0 ? "#fbbf24" : "#34d399" }}>{importResult.unmatched}</div>
              <div className="text-[10px]" style={{ color: "#666" }}>Unmatched</div>
            </div>
          </div>
          {importResult.unmatchedIds && importResult.unmatchedIds.length > 0 && (
            <div className="mt-3 p-3 rounded" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
              <div className="text-[10px] font-semibold mb-1" style={{ color: "#fbbf24" }}>
                Unmatched Shop IDs (first {Math.min(importResult.unmatchedIds.length, 50)}):
              </div>
              <div className="text-[10px] font-mono" style={{ color: "#888" }}>
                {importResult.unmatchedIds.join(", ")}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Brand summary — click to filter */}
      {Object.keys(brandSummary).length > 0 && (
        <div className="rounded-xl p-4 mb-5" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
          <div className="flex justify-between items-center mb-3">
            <h4 className="text-xs font-bold uppercase tracking-wider" style={{ color: "#aaa" }}>By Brand</h4>
            {brandFilter !== "all" && (
              <button onClick={() => setBrandFilter("all")} className="text-[10px] font-semibold px-2 py-0.5 rounded" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#aaa" }}>
                Show All Brands
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {Object.entries(brandSummary)
              .sort((a, b) => b[1].total - a[1].total)
              .map(([brandId, data]) => {
                const config = getBrandConfig(brandId);
                const pct = data.total > 0 ? Math.round((data.matched / data.total) * 100) : 0;
                const isActive = brandFilter === brandId;
                return (
                  <button
                    key={brandId}
                    onClick={() => setBrandFilter(isActive ? "all" : brandId)}
                    className="px-3 py-2 rounded-lg text-left transition-all"
                    style={{
                      background: isActive ? config.color + "25" : config.color + "10",
                      border: `1.5px solid ${isActive ? config.color : config.color + "30"}`,
                      outline: isActive ? `2px solid ${config.color}40` : "none",
                      outlineOffset: "1px",
                    }}
                  >
                    <div className="text-xs font-semibold" style={{ color: config.color }}>{config.name}</div>
                    <div className="text-[10px] mt-0.5" style={{ color: isActive ? "#bbb" : "#888" }}>
                      {data.matched}/{data.total} matched ({pct}%)
                    </div>
                  </button>
                );
              })}
          </div>
        </div>
      )}

      {/* Locations missing a shop number — inline assignment */}
      {missingLocations.length > 0 && (
        <div className="rounded-xl p-4 mb-5" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
          <h4 className="text-xs font-bold uppercase tracking-wider mb-1" style={{ color: "#fbbf24" }}>
            Locations Missing a Shop Number ({missingLocations.length})
          </h4>
          <p className="text-[11px] mb-3" style={{ color: "#666" }}>
            These Google Business Profiles have no shop number. Type the Driven Brands shop number and Save to link it — this creates the record and matches it in one step.
          </p>

          {/* Brand filter */}
          <div className="flex flex-wrap gap-1.5 mb-3">
            <button
              onClick={() => setAssignBrand("all")}
              className="px-2.5 py-1 rounded text-[11px] font-semibold"
              style={{
                background: assignBrand === "all" ? "#1c1c1f" : "transparent",
                border: `1px solid ${assignBrand === "all" ? "#2a2a2e" : "transparent"}`,
                color: assignBrand === "all" ? "#ddd" : "#666",
              }}
            >
              All ({missingLocations.length})
            </button>
            {Object.entries(missingByBrand)
              .sort((a, b) => b[1] - a[1])
              .map(([bid, count]) => {
                const cfg = getBrandConfig(bid);
                const active = assignBrand === bid;
                return (
                  <button
                    key={bid}
                    onClick={() => setAssignBrand(active ? "all" : bid)}
                    className="px-2.5 py-1 rounded text-[11px] font-semibold"
                    style={{
                      background: active ? cfg.color + "25" : cfg.color + "10",
                      border: `1px solid ${active ? cfg.color : cfg.color + "30"}`,
                      color: cfg.color,
                    }}
                  >
                    {cfg.name} ({count})
                  </button>
                );
              })}
          </div>

          {/* Rows */}
          <div className="space-y-1 max-h-96 overflow-auto">
            {visibleMissing.map((loc) => {
              const cfg = getBrandConfig(loc.brand);
              const busy = assignBusy === loc.id;
              const typed = (assignInputs[loc.id] || "").trim();
              return (
                <div key={loc.id} className="flex items-center gap-3 px-3 py-2 rounded" style={{ background: "#1a1a1d" }}>
                  <span className="w-1.5 h-5 rounded-sm flex-shrink-0" style={{ background: cfg.color }} />
                  <div className="flex-1 min-w-0">
                    <div className="text-xs text-white truncate">{loc.name}</div>
                    <div className="text-[10px] truncate" style={{ color: "#666" }}>
                      {loc.address}, {loc.city}, {loc.state} {loc.zip} · {loc.phone || "no phone"}
                    </div>
                  </div>
                  <input
                    value={assignInputs[loc.id] || ""}
                    onChange={(e) => setAssignInputs((p) => ({ ...p, [loc.id]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === "Enter" && !busy && typed) handleAssign(loc); }}
                    placeholder="Shop #"
                    className="px-2 py-1 rounded text-xs font-mono w-24 flex-shrink-0"
                    style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }}
                  />
                  <button
                    onClick={() => handleAssign(loc)}
                    disabled={busy || !typed}
                    className="px-3 py-1 rounded text-[11px] font-semibold flex-shrink-0"
                    style={{
                      background: "#1c1c1f",
                      border: "1px solid #2a2a2e",
                      color: "#93c5fd",
                      opacity: busy || !typed ? 0.5 : 1,
                    }}
                  >
                    {busy ? "Saving…" : "Save"}
                  </button>
                </div>
              );
            })}
            {visibleMissing.length === 0 && (
              <div className="py-4 text-center text-[11px]" style={{ color: "#555" }}>
                No missing-number locations for this brand.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Shop numbers list */}
      {stats.total > 0 && (
        <>
          <div className="flex items-center gap-2 mb-3 flex-wrap">
            <input
              value={searchTerm}
              onChange={(e) => { setSearchTerm(e.target.value); setPage(1); }}
              placeholder="Search by shop ID, address, city, brand..."
              className="flex-1 min-w-[200px] px-3 py-2 rounded-md text-xs"
              style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" }}
            />
            {["all", "matched", "unmatched"].map((f) => (
              <button
                key={f}
                onClick={() => { setFilter(f); setPage(1); }}
                className="px-3 py-2 rounded-md text-[11px] font-semibold capitalize"
                style={{
                  background: filter === f ? "#1c1c1f" : "transparent",
                  border: `1px solid ${filter === f ? "#2a2a2e" : "transparent"}`,
                  color: filter === f ? "#ddd" : "#666",
                }}
              >
                {f} {f === "all" ? `(${stats.total})` : f === "matched" ? `(${stats.matched})` : `(${stats.unmatched})`}
              </button>
            ))}
          </div>

          {/* Pagination controls — top */}
          {(() => {
            const totalPages = Math.ceil(filteredShops.length / pageSize);
            const startIdx = (page - 1) * pageSize;
            const endIdx = Math.min(startIdx + pageSize, filteredShops.length);
            const pagedShops = filteredShops.slice(startIdx, endIdx);

            return (
              <>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px]" style={{ color: "#666" }}>
                    Showing {filteredShops.length > 0 ? startIdx + 1 : 0}–{endIdx} of {filteredShops.length} shops
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px]" style={{ color: "#555" }}>Per page:</span>
                    {[50, 100, 500].map((size) => (
                      <button
                        key={size}
                        onClick={() => { setPageSize(size); setPage(1); }}
                        className="px-2 py-1 rounded text-[11px] font-semibold"
                        style={{
                          background: pageSize === size ? "#1c1c1f" : "transparent",
                          border: `1px solid ${pageSize === size ? "#2a2a2e" : "transparent"}`,
                          color: pageSize === size ? "#ddd" : "#666",
                        }}
                      >
                        {size}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl overflow-hidden" style={{ background: "#151517", border: "1px solid #1e1e22" }}>
                  {/* Header */}
                  <div className="hidden sm:grid items-center px-4 py-2.5" style={{ gridTemplateColumns: "80px 100px 1.2fr 0.8fr 0.6fr 0.6fr 60px", borderBottom: "1px solid #1e1e22" }}>
                    {["Shop ID", "Brand", "Address", "City, State", "Phone", "Website", "Status"].map((h) => (
                      <span key={h} className="text-[10px] font-bold tracking-widest uppercase" style={{ color: "#555" }}>{h}</span>
                    ))}
                  </div>

                  {/* Rows */}
                  {pagedShops.map((shop, i) => {
                    const config = getBrandConfig(shop.brand);
                    const isMatched = !!shop.gbp_location_id;
                    return (
                      <div key={shop.shop_id} className="hidden sm:grid items-center px-4 py-2.5" style={{ gridTemplateColumns: "80px 100px 1.2fr 0.8fr 0.6fr 0.6fr 60px", borderBottom: i < pagedShops.length - 1 ? "1px solid #1a1a1d" : "none", background: i % 2 === 0 ? "#151517" : "#131315" }}>
                        <span className="text-xs font-mono font-semibold" style={{ color: "#93c5fd" }}>{shop.shop_id}</span>
                        <span className="text-[10px] font-semibold truncate" style={{ color: config.color }}>{config.name}</span>
                        <span className="text-xs truncate" style={{ color: "#888" }}>{shop.street_address}{shop.address2 ? `, ${shop.address2}` : ""}</span>
                        <span className="text-xs truncate" style={{ color: "#888" }}>{shop.city}, {shop.state}</span>
                        <span className="text-[11px] font-mono" style={{ color: "#777" }}>{shop.phone || "—"}</span>
                        <span className="text-[10px] truncate" style={{ color: "#555" }}>{shop.website ? "✓" : "—"}</span>
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded text-center" style={{ background: isMatched ? "#0d281820" : "#2d1b0020", color: isMatched ? "#34d399" : "#fbbf24" }}>
                          {isMatched ? "Linked" : "—"}
                        </span>
                      </div>
                    );
                  })}

                  {filteredShops.length === 0 && (
                    <div className="py-8 text-center text-sm" style={{ color: "#555" }}>
                      No shop numbers match your search
                    </div>
                  )}
                </div>

                {/* Pagination controls — bottom */}
                {totalPages > 1 && (
                  <div className="flex items-center justify-between mt-3">
                    <button
                      onClick={() => setPage(Math.max(1, page - 1))}
                      disabled={page === 1}
                      className="px-3 py-1.5 rounded-md text-xs font-semibold"
                      style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: page === 1 ? "#444" : "#aaa", opacity: page === 1 ? 0.5 : 1 }}
                    >
                      ← Previous
                    </button>

                    <div className="flex items-center gap-1">
                      {(() => {
                        // Show page numbers with ellipsis for large page counts
                        const pages = [];
                        const maxVisible = 7;

                        if (totalPages <= maxVisible) {
                          for (let p = 1; p <= totalPages; p++) pages.push(p);
                        } else {
                          pages.push(1);
                          if (page > 3) pages.push("...");
                          for (let p = Math.max(2, page - 1); p <= Math.min(totalPages - 1, page + 1); p++) pages.push(p);
                          if (page < totalPages - 2) pages.push("...");
                          pages.push(totalPages);
                        }

                        return pages.map((p, idx) =>
                          p === "..." ? (
                            <span key={`ellipsis-${idx}`} className="px-1 text-xs" style={{ color: "#555" }}>…</span>
                          ) : (
                            <button
                              key={p}
                              onClick={() => setPage(p)}
                              className="w-8 h-8 rounded text-xs font-semibold"
                              style={{
                                background: page === p ? "#93c5fd20" : "transparent",
                                border: `1px solid ${page === p ? "#93c5fd40" : "transparent"}`,
                                color: page === p ? "#93c5fd" : "#888",
                              }}
                            >
                              {p}
                            </button>
                          )
                        );
                      })()}
                    </div>

                    <button
                      onClick={() => setPage(Math.min(totalPages, page + 1))}
                      disabled={page === totalPages}
                      className="px-3 py-1.5 rounded-md text-xs font-semibold"
                      style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", color: page === totalPages ? "#444" : "#aaa", opacity: page === totalPages ? 0.5 : 1 }}
                    >
                      Next →
                    </button>
                  </div>
                )}
              </>
            );
          })()}
        </>
      )}

      {/* Help text */}
      <div className="mt-5 p-4 rounded-lg" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
        <h4 className="text-xs font-bold mb-2" style={{ color: "#aaa" }}>How It Works</h4>
        <div className="text-xs leading-relaxed space-y-1.5" style={{ color: "#777" }}>
          <p>1. Upload your CSV with Shop ID, Brand Name, Street Address, City, Phone, and Website columns.</p>
          <p>2. The system imports all records and auto-matches them to Google Business Profiles using four strategies: the profile's store code equals the shop ID (strongest), shop ID found in the website URL, phone number match, or street address + city match.</p>
          <p>3. Matched shop numbers appear as a blue badge in the location table and edit modal. You can search by shop ID from the main dashboard.</p>
          <p>4. Use "Re-Match All" after new profiles appear on Google (and after "Refresh now" on the Locations page) to pick up any previously unmatched shops. The Admin page&apos;s "Sync GBP mappings" does the same directly against Google and also fills in the account id.</p>
          <p>5. Re-importing the same CSV updates existing records without creating duplicates (matched by Shop ID).</p>
        </div>
      </div>
    </>
  );
}

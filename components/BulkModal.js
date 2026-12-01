"use client";

import { useState, useEffect, useRef } from "react";
import { DEFAULT_HOURS, getBrandConfig } from "@/lib/data";

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// Google wants E.164-ish phone strings (leading "+", digits). We accept any
// human-typed shape — "(704) 555-1234", "13512217646", "+1-704-555-1234" —
// and normalize to "+<digits>". Country code is the user's responsibility.
function normalizePhone(input) {
  if (!input) return "";
  const trimmed = String(input).trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("+")) return "+" + trimmed.slice(1).replace(/\D/g, "");
  const digits = trimmed.replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}

const FIELDS = [
  { id: "hours", label: "Business Hours" },
  { id: "phone", label: "Phone" },
  { id: "phone_per_location", label: "Phone (Per-Location)" },
  { id: "website", label: "Website" },
  { id: "url_params", label: "URL Parameters" },
  { id: "status", label: "Open / Temp Closed" },
  { id: "holiday_hours", label: "Holiday Hours" },
  { id: "description", label: "Description" },
  { id: "category_append", label: "Append Categories" },
];

// Google has no bulk endpoint: the server PATCHes one profile at a time at
// ~250ms spacing and stops at a 60s budget, handing back the rest. The
// client sends 50 ids per call and re-queues whatever comes back.
const BULK_CHUNK_SIZE = 50;
const BULK_INTER_BATCH_DELAY_MS = 2000;

export default function BulkModal({ brandId, brands: brandsList, locations: liveLocs, onClose, onSave }) {
  const brandData = (brandsList || []).find((b) => b.id === brandId) || getBrandConfig(brandId);
  const brandColor = brandData?.color || "#888";
  const allLocations = liveLocs || [];
  // Sort by shop ID ascending — numeric where possible, missing IDs last.
  const brandLocations = allLocations
    .filter((l) => l.brand === brandId)
    .sort((a, b) => {
      const sa = a.shopId;
      const sb = b.shopId;
      if (!sa && !sb) return 0;
      if (!sa) return 1;
      if (!sb) return -1;
      const na = parseInt(sa, 10);
      const nb = parseInt(sb, 10);
      if (!isNaN(na) && !isNaN(nb)) return na - nb;
      return String(sa).localeCompare(String(sb));
    });

  const [bulkField, setBulkField] = useState("hours");
  const [selected, setSelected] = useState(new Set(brandLocations.map((l) => l.id)));
  const [shopSearch, setShopSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const cancelRef = useRef(false);
  const [stopping, setStopping] = useState(false);

  // Value states for each field type
  const [phoneValue, setPhoneValue] = useState("");
  const [perLocationPhones, setPerLocationPhones] = useState({});
  const [websiteValue, setWebsiteValue] = useState("");
  const [urlParamsValue, setUrlParamsValue] = useState("");
  const [hoursValue, setHoursValue] = useState({ ...DEFAULT_HOURS });
  const [statusValue, setStatusValue] = useState("temp_closed");
  const [holidayEntry, setHolidayEntry] = useState({
    type: "CLOSED",
    day: new Date(Date.now() + 86400000).toISOString().split("T")[0],
    times: [{ from: "09:00", to: "17:00" }],
  });
  const [descriptionValue, setDescriptionValue] = useState("");

  // Category append: [{ id, name }] the user wants to ADD to every selected
  // location (deduped per-location server-side, capped at 10).
  const [categoriesToAppend, setCategoriesToAppend] = useState([]);
  const [categoryQuery, setCategoryQuery] = useState("");
  const [categoryResults, setCategoryResults] = useState([]);
  const [categorySearching, setCategorySearching] = useState(false);

  // Country for the category search — peek at the first location. Bulk
  // operations are brand-scoped, and brands tend to be single-country.
  const catalogCountry = (brandLocations[0]?.countryCode || "US").toUpperCase();

  useEffect(() => {
    const q = categoryQuery.trim();
    if (q.length < 2) {
      setCategoryResults([]);
      return;
    }
    let cancelled = false;
    setCategorySearching(true);
    const timer = setTimeout(() => {
      fetch(`/api/locations/categories?q=${encodeURIComponent(q)}&country=${encodeURIComponent(catalogCountry)}`)
        .then((r) => r.json())
        .then((data) => {
          if (!cancelled) setCategoryResults(Array.isArray(data.categories) ? data.categories : []);
        })
        .catch(() => {
          if (!cancelled) setCategoryResults([]);
        })
        .finally(() => {
          if (!cancelled) setCategorySearching(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [categoryQuery, catalogCountry]);

  const addCategoryToAppend = (cat) => {
    if (!cat?.id) return;
    if (categoriesToAppend.some((c) => c.id === cat.id)) return;
    if (categoriesToAppend.length >= 9) return;
    setCategoriesToAppend([...categoriesToAppend, cat]);
    setCategoryQuery("");
    setCategoryResults([]);
  };

  const removeCategoryFromAppend = (id) => setCategoriesToAppend(categoriesToAppend.filter((c) => c.id !== id));

  // Progress for batched runs.
  // { phase: 'sending'|'waiting'|'done'|'stopped', batch, totalBatches, totalLocations,
  //   totalSent, totalSucceeded, totalUnchanged, totalFailed, totalSkipped,
  //   errors: [{ batch, locationId?, message }] }
  const [batchProgress, setBatchProgress] = useState(null);

  const isPerLocationPhone = bulkField === "phone_per_location";

  function chunkArray(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  // Rough wall-clock estimate: ~0.9s per profile (Google PATCH + throttle)
  // plus the pause between batches.
  function estimateBatchSeconds(totalLocations) {
    const batches = Math.ceil(totalLocations / BULK_CHUNK_SIZE);
    const sleeps = Math.max(0, batches - 1);
    return Math.round(sleeps * (BULK_INTER_BATCH_DELAY_MS / 1000) + totalLocations * 0.9);
  }

  // Sequentially PUT chunks of `idList` to /api/locations/bulk-update. The
  // server may return remainingLocationIds when it hits its time budget;
  // those are spliced in as the next chunk. Updates `batchProgress` as it
  // goes and returns the final summary.
  async function runBulkInBatches(idList, buildPayloadForChunk) {
    const chunks = chunkArray(idList, BULK_CHUNK_SIZE);
    let totalSent = 0;
    let totalSucceeded = 0;
    let totalUnchanged = 0;
    let totalFailed = 0;
    let totalSkipped = 0;
    const errors = [];
    const totalLocations = idList.length;
    let stopped = false;

    const snapshot = (phase, batch) => ({
      phase, batch, totalBatches: chunks.length, totalLocations,
      totalSent, totalSucceeded, totalUnchanged, totalFailed, totalSkipped, errors,
    });

    for (let i = 0; i < chunks.length; i++) {
      if (cancelRef.current) { stopped = true; break; }
      if (i > 0) {
        setBatchProgress(snapshot("waiting", i + 1));
        await new Promise((r) => setTimeout(r, BULK_INTER_BATCH_DELAY_MS));
        if (cancelRef.current) { stopped = true; break; }
      }

      setBatchProgress(snapshot("sending", i + 1));

      const chunkIds = chunks[i];
      try {
        const res = await fetch("/api/locations/bulk-update", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildPayloadForChunk(chunkIds)),
        });
        const raw = await res.text();
        let result;
        try {
          result = JSON.parse(raw);
        } catch {
          const snippet = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
          throw new Error(`Server didn't return a readable answer (HTTP ${res.status}${snippet ? `: ${snippet}` : ""})`);
        }
        if (!res.ok && !Array.isArray(result.results)) {
          throw new Error(result.error || `HTTP ${res.status}`);
        }

        const remaining = Array.isArray(result.remainingLocationIds) ? result.remainingLocationIds : [];
        const processed = chunkIds.length - remaining.length;
        totalSent += processed;
        totalSucceeded += result.updated || 0;
        totalUnchanged += result.unchanged || 0;
        totalFailed += result.failed || 0;
        totalSkipped += result.skipped || 0;
        if (Array.isArray(result.errors)) {
          for (const e of result.errors) {
            if (errors.length >= 50) break;
            errors.push({ batch: i + 1, locationId: e.locationId, state: e.state, message: e.error });
          }
        }
        if (remaining.length > 0) {
          chunks.splice(i + 1, 0, remaining);
        }
      } catch (e) {
        totalSent += chunkIds.length;
        totalFailed += chunkIds.length;
        if (errors.length < 50) errors.push({ batch: i + 1, message: e.message });
      }
    }

    const final = snapshot(stopped ? "stopped" : "done", chunks.length);
    setBatchProgress(final);
    return final;
  }

  // Switching INTO per-location phone clears the pre-selected "all locations"
  // default, since the workflow is "search → check a few".
  useEffect(() => {
    if (bulkField === "phone_per_location") setSelected(new Set());
  }, [bulkField]);

  const visibleLocations = shopSearch.trim()
    ? brandLocations.filter((l) => {
        const q = shopSearch.trim().toLowerCase();
        return (
          (l.shopId && String(l.shopId).toLowerCase().includes(q)) ||
          (l.name && l.name.toLowerCase().includes(q))
        );
      })
    : brandLocations;

  // Locations whose per-row phone differs from the current value AND are
  // checked. Compared on the normalized form so "13512217646" vs the stored
  // "+13512217646" reads as no-change.
  const phoneChanges = isPerLocationPhone
    ? brandLocations
        .filter((l) => selected.has(l.id))
        .map((l) => {
          const raw = perLocationPhones[l.id] ?? l.phone ?? "";
          const next = normalizePhone(raw);
          const current = normalizePhone(l.phone || "");
          return { id: l.id, current, next, raw: String(raw).trim() };
        })
        .filter((c) => c.next && c.next !== c.current)
    : [];

  const toggleLocation = (id) => {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelected(next);
  };

  const toggleAll = () => {
    setSelected(selected.size === brandLocations.length ? new Set() : new Set(brandLocations.map((l) => l.id)));
  };

  const handleStop = () => {
    cancelRef.current = true;
    setStopping(true);
  };

  const handleSave = async () => {
    cancelRef.current = false;
    setStopping(false);

    if (isPerLocationPhone) {
      if (phoneChanges.length === 0) return;
      setSaving(true);
      const perLocationValues = {};
      const changedIds = phoneChanges.map((c) => c.id);
      for (const c of phoneChanges) perLocationValues[c.id] = c.next;

      const summary = await runBulkInBatches(changedIds, (chunkIds) => ({
        field: "phone_per_location",
        perLocationValues,
        brand: brandId,
        locationIds: chunkIds,
      }));

      setSaving(false);
      setSaved(true);
      onSave({ field: "phone_per_location", brand: brandId, locationIds: changedIds, bulkChunked: summary });
      return;
    }

    if (selected.size === 0) return;
    setSaving(true);

    let value;
    switch (bulkField) {
      case "phone": value = phoneValue; break;
      case "website": value = websiteValue; break;
      case "url_params": value = urlParamsValue; break;
      case "hours": value = hoursValue; break;
      case "status": value = { status: statusValue }; break;
      case "holiday_hours":
        value = [holidayEntry.type === "RANGE"
          ? { type: holidayEntry.type, day: holidayEntry.day, times: holidayEntry.times }
          : { type: holidayEntry.type, day: holidayEntry.day }];
        break;
      case "description": value = descriptionValue; break;
      case "category_append": value = { categoryIds: categoriesToAppend.map((c) => c.id) }; break;
      default: value = null;
    }

    const ids = Array.from(selected);
    const summary = await runBulkInBatches(ids, (chunkIds) => ({
      field: bulkField,
      value,
      brand: brandId,
      locationIds: chunkIds,
    }));

    setSaving(false);
    setSaved(true);
    onSave({ field: bulkField, value, brand: brandId, locationIds: ids, bulkChunked: summary });
  };

  const inputStyle = { background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.7)", backdropFilter: "blur(4px)" }}>
      <div className="animate-fade-scale w-full max-w-[580px] max-h-[80vh] flex flex-col rounded-xl overflow-hidden" style={{ background: "#151517", border: "1px solid #2a2a2e" }}>
        {/* Header */}
        <div className="px-6 py-5 flex justify-between items-start" style={{ borderBottom: "1px solid #2a2a2e" }}>
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: brandColor }} />
              <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "#888" }}>Bulk Update</span>
            </div>
            <h3 className="text-base font-semibold text-white">{brandData?.name} — {selected.size} locations selected</h3>
          </div>
          <button onClick={onClose} className="w-7 h-7 rounded-md flex items-center justify-center text-sm" style={{ background: "#222", border: "1px solid #333", color: "#888" }}>×</button>
        </div>

        {/* Body */}
        <div className="px-6 py-4 overflow-y-auto flex-1">
          {/* Field selector */}
          <span className="text-xs block mb-2.5" style={{ color: "#888" }}>Field to update</span>
          <div className="flex gap-1.5 flex-wrap mb-5">
            {FIELDS.map((f) => (
              <button
                key={f.id}
                onClick={() => setBulkField(f.id)}
                disabled={saving}
                className="px-3 py-1.5 rounded text-[11px] font-semibold transition-colors"
                style={{
                  background: bulkField === f.id ? brandColor + "18" : "#1c1c1f",
                  border: `1px solid ${bulkField === f.id ? brandColor + "60" : "#2a2a2e"}`,
                  color: bulkField === f.id ? brandColor : "#888",
                }}
              >
                {f.label}
              </button>
            ))}
          </div>

          {/* === Value inputs per field type === */}

          {bulkField === "phone" && (
            <div className="mb-5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>New Phone Number</label>
              <input value={phoneValue} onChange={(e) => setPhoneValue(e.target.value)} placeholder="+1 (XXX) XXX-XXXX" className="w-full px-3 py-2.5 rounded-md text-sm" style={inputStyle} />
              <p className="text-[10px] mt-1" style={{ color: "#555" }}>International code required (e.g. +1 for US). Replaces the primary phone; additional phones on the profile are kept.</p>
            </div>
          )}

          {isPerLocationPhone && (
            <div className="mb-5 px-3 py-2.5 rounded-md text-[11px] flex items-start gap-2" style={{ background: "#0c1a2e", border: "1px solid #1e3a5f", color: "#93c5fd" }}>
              <span>ℹ</span>
              <div className="flex-1">
                <div className="font-semibold mb-0.5">Per-Location Phone</div>
                <div style={{ color: "#93c5fdcc" }}>
                  Each checked shop below shows its current phone with an editable input. Edit only the rows you want to change — unchanged rows are skipped at save.
                </div>
                <div className="mt-1" style={{ color: "#93c5fdcc" }}>
                  Format: E.164 with country code, e.g. <span className="font-mono">+13125551234</span>. Plain digits are auto-prefixed with <span className="font-mono">+</span>; spaces, dashes and parens are stripped.
                </div>
                <div className="mt-1.5" style={{ color: "#93c5fdcc" }}>{phoneChanges.length} pending change{phoneChanges.length === 1 ? "" : "s"}</div>
              </div>
            </div>
          )}

          {bulkField === "website" && (
            <div className="mb-5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>New Website URL</label>
              <input value={websiteValue} onChange={(e) => setWebsiteValue(e.target.value)} placeholder="https://..." className="w-full px-3 py-2.5 rounded-md text-sm" style={inputStyle} />
              <p className="text-[10px] mt-1" style={{ color: "#555" }}>Must start with http:// or https://. This replaces the base URL only — each location's existing URL parameters are preserved.</p>
            </div>
          )}

          {bulkField === "url_params" && (
            <div className="mb-5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#93c5fd" }}>URL Parameters</label>
              <input
                value={urlParamsValue}
                onChange={(e) => setUrlParamsValue(e.target.value)}
                placeholder="utm_source=google&utm_medium=organic&utm_campaign=gbp_website"
                className="w-full px-3 py-2.5 rounded-md text-xs"
                style={{ background: "#0c1a2e", border: "1px solid #1e3a5f", color: "#ddd", fontFamily: "'JetBrains Mono', monospace" }}
              />
              <p className="text-[10px] mt-1.5" style={{ color: "#555" }}>
                Appended to each location's base URL as <span className="font-mono" style={{ color: "#93c5fd" }}>?{urlParamsValue || "..."}</span>. Existing parameters are replaced; leave empty to remove them. Locations without a website are skipped.
              </p>
              {brandLocations.length > 0 && (
                <div className="mt-3">
                  <span className="text-[10px] font-semibold uppercase tracking-wider block mb-1.5" style={{ color: "#555" }}>Preview (first 3 locations)</span>
                  <div className="space-y-1">
                    {brandLocations.filter((l) => selected.has(l.id)).slice(0, 3).map((loc) => (
                      <div key={loc.id} className="text-[10px] font-mono px-2 py-1 rounded" style={{ background: "#111113", color: "#888" }}>
                        <span style={{ color: "#555" }}>{loc.website || "no-url"}</span>
                        {urlParamsValue && loc.website && <span style={{ color: "#93c5fd" }}>?{urlParamsValue}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {bulkField === "hours" && (
            <div className="mb-5 space-y-1.5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-2" style={{ color: "#777" }}>New Regular Hours</label>
              {DAYS.map((day) => {
                const val = hoursValue[day];
                return (
                  <div key={day} className="flex items-center gap-3 px-3 py-2 rounded-md" style={{ background: "#1c1c1f", border: "1px solid #222" }}>
                    <span className="w-16 text-xs font-semibold capitalize" style={{ color: val.closed ? "#555" : "#ccc" }}>{day}</span>
                    {val.closed ? (
                      <span className="text-xs italic" style={{ color: "#666" }}>Closed</span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <input type="time" value={val.open} onChange={(e) => setHoursValue({ ...hoursValue, [day]: { ...val, open: e.target.value } })} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                        <span className="text-[11px]" style={{ color: "#555" }}>to</span>
                        <input type="time" value={val.close} onChange={(e) => setHoursValue({ ...hoursValue, [day]: { ...val, close: e.target.value } })} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                      </div>
                    )}
                    <label className="ml-auto flex items-center gap-1.5 text-[11px] cursor-pointer" style={{ color: "#666" }}>
                      <input type="checkbox" checked={val.closed} onChange={() => setHoursValue({ ...hoursValue, [day]: { ...val, closed: !val.closed } })} style={{ accentColor: brandColor }} />
                      Closed
                    </label>
                  </div>
                );
              })}
            </div>
          )}

          {bulkField === "status" && (
            <div className="mb-5 space-y-2">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>Open status</label>
              {[
                { value: "temp_closed", label: "Temporarily Closed", desc: "Google shows every selected profile as temporarily closed" },
                { value: "active", label: "Open", desc: "Re-open every selected profile" },
              ].map((opt) => (
                <label key={opt.value} className="flex gap-3 p-3 rounded-lg cursor-pointer" style={{ background: statusValue === opt.value ? "#1c1c1f" : "transparent", border: `1px solid ${statusValue === opt.value ? brandColor + "60" : "#2a2a2e"}` }}>
                  <input type="radio" name="bulk-status" checked={statusValue === opt.value} onChange={() => setStatusValue(opt.value)} style={{ accentColor: brandColor, marginTop: "2px" }} />
                  <div>
                    <div className="text-xs font-semibold text-white">{opt.label}</div>
                    <div className="text-[10px]" style={{ color: "#777" }}>{opt.desc}</div>
                  </div>
                </label>
              ))}
              <p className="text-[10px]" style={{ color: "#555" }}>Profiles already in the chosen state are reported as unchanged. Google has no reopen date; run this again with Open when the locations reopen.</p>
            </div>
          )}

          {bulkField === "holiday_hours" && (
            <div className="mb-5 space-y-3">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>Holiday Override</label>
              <div className="flex items-center gap-2">
                <input type="date" value={holidayEntry.day} onChange={(e) => setHolidayEntry({ ...holidayEntry, day: e.target.value })} className="px-2 py-1.5 rounded text-xs font-mono" style={inputStyle} />
                <select value={holidayEntry.type} onChange={(e) => setHolidayEntry({ ...holidayEntry, type: e.target.value })} className="px-2 py-1.5 rounded text-xs" style={inputStyle}>
                  <option value="CLOSED">Closed</option>
                  <option value="OPENED_ALL_DAY">Open All Day</option>
                  <option value="RANGE">Custom Hours</option>
                </select>
              </div>
              {holidayEntry.type === "RANGE" && (
                <div className="space-y-1.5 pl-2">
                  {holidayEntry.times.map((t, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input type="time" value={t.from} onChange={(e) => { const next = holidayEntry.times.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)); setHolidayEntry({ ...holidayEntry, times: next }); }} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                      <span className="text-[11px]" style={{ color: "#555" }}>to</span>
                      <input type="time" value={t.to} onChange={(e) => { const next = holidayEntry.times.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)); setHolidayEntry({ ...holidayEntry, times: next }); }} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                    </div>
                  ))}
                  {holidayEntry.times.length < 3 && (
                    <button onClick={() => setHolidayEntry({ ...holidayEntry, times: [...holidayEntry.times, { from: "09:00", to: "17:00" }] })} className="text-[11px] px-2 py-1 rounded" style={{ background: "#151517", border: "1px dashed #333", color: "#666" }}>+ Add time range</button>
                  )}
                </div>
              )}
              <p className="text-[10px]" style={{ color: "#555" }}>Only this date changes on each profile; other holiday dates already set on Google are kept. For many dates at once, use the Holiday Import page.</p>
            </div>
          )}

          {bulkField === "description" && (
            <div className="mb-5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>
                Description <span style={{ color: "#555" }}>(max 750 chars, applied to every selected location)</span>
              </label>
              <textarea
                value={descriptionValue}
                onChange={(e) => setDescriptionValue(e.target.value)}
                rows={4}
                maxLength={750}
                placeholder="Describe these locations (same text used for all)..."
                className="w-full px-3 py-2.5 rounded-md text-xs leading-relaxed"
                style={{ ...inputStyle, resize: "vertical" }}
              />
              <div className="text-[10px] mt-1 text-right" style={{ color: descriptionValue.length > 750 ? "#f87171" : "#555" }}>
                {descriptionValue.length} / 750
              </div>
            </div>
          )}

          {bulkField === "category_append" && (
            <div className="mb-5">
              <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>
                Categories to add <span style={{ color: "#555" }}>(appended to each location's existing list, never removes)</span>
              </label>
              <div className="flex flex-wrap gap-1.5 mb-2 min-h-[24px]">
                {categoriesToAppend.length === 0 && <span className="text-[11px] italic" style={{ color: "#555" }}>No categories queued for append</span>}
                {categoriesToAppend.map((c) => (
                  <span key={c.id} className="inline-flex items-center px-2 py-0.5 rounded text-[11px]" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#aaa" }}>
                    <span style={{ marginRight: "6px" }}>{c.name}</span>
                    <button type="button" onClick={() => removeCategoryFromAppend(c.id)} className="hover:opacity-100 opacity-70" style={{ color: "#888" }}>×</button>
                  </span>
                ))}
              </div>
              <div className="relative">
                <input
                  value={categoryQuery}
                  onChange={(e) => setCategoryQuery(e.target.value)}
                  placeholder={`Search ${catalogCountry} Google categories…`}
                  className="w-full px-3 py-2 rounded-md text-xs"
                  style={inputStyle}
                />
                {categoryQuery.trim().length >= 2 && (
                  <div className="absolute top-full left-0 right-0 mt-1 z-10 max-h-48 overflow-auto rounded-md" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e" }}>
                    {categorySearching && <div className="px-3 py-2 text-[11px]" style={{ color: "#666" }}>Searching…</div>}
                    {!categorySearching && categoryResults.length === 0 && <div className="px-3 py-2 text-[11px]" style={{ color: "#666" }}>No matching categories (Google matches the start of the name)</div>}
                    {categoryResults.map((c) => {
                      const already = categoriesToAppend.some((x) => x.id === c.id);
                      return (
                        <button key={c.id} type="button" onClick={() => !already && addCategoryToAppend(c)} disabled={already} className="w-full text-left px-3 py-1.5 text-xs hover:bg-[#222]" style={{ color: already ? "#555" : "#ddd" }}>
                          {c.name}
                          <span className="text-[10px] ml-2 font-mono" style={{ color: "#555" }}>{String(c.id).replace(/^categories\//, "")}</span>
                          {already && <span className="text-[10px] ml-2" style={{ color: "#555" }}>(queued)</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <p className="text-[10px] mt-2" style={{ color: "#555" }}>
                Each location can have up to 10 categories; the existing primary stays primary. Locations that already have every category are reported as unchanged.
              </p>
            </div>
          )}

          {/* Batched progress */}
          {batchProgress && (
            <div className="mb-5 px-4 py-3 rounded-lg" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e" }}>
              <div className="flex justify-between items-baseline mb-2 gap-2">
                <span className="text-xs font-semibold flex-1 truncate" style={{ color: batchProgress.phase === "stopped" ? "#fbbf24" : "#aaa" }}>
                  {batchProgress.phase === "done"
                    ? "Done"
                    : batchProgress.phase === "stopped"
                      ? "Stopped"
                      : batchProgress.phase === "waiting"
                        ? `Pausing — next: batch ${batchProgress.batch} of ${batchProgress.totalBatches}`
                        : `Sending batch ${batchProgress.batch} of ${batchProgress.totalBatches}…`}
                </span>
                <span className="text-[11px] font-mono whitespace-nowrap" style={{ color: "#888" }}>
                  {batchProgress.totalSent} / {batchProgress.totalLocations}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full overflow-hidden mb-3" style={{ background: "#111113" }}>
                <div className="h-full transition-all" style={{ width: `${batchProgress.totalLocations > 0 ? (batchProgress.totalSent / batchProgress.totalLocations) * 100 : 0}%`, background: brandColor }} />
              </div>
              <div className="grid grid-cols-4 gap-2 text-[11px]">
                <div>
                  <div style={{ color: "#888" }}>Updated</div>
                  <div className="font-bold" style={{ color: "#34d399" }}>{batchProgress.totalSucceeded}</div>
                </div>
                <div>
                  <div style={{ color: "#888" }}>Already set</div>
                  <div className="font-bold" style={{ color: batchProgress.totalUnchanged > 0 ? "#93c5fd" : "#555" }}>{batchProgress.totalUnchanged}</div>
                </div>
                <div>
                  <div style={{ color: "#888" }}>Skipped</div>
                  <div className="font-bold" style={{ color: batchProgress.totalSkipped > 0 ? "#fbbf24" : "#555" }}>{batchProgress.totalSkipped}</div>
                </div>
                <div>
                  <div style={{ color: "#888" }}>Failed</div>
                  <div className="font-bold" style={{ color: batchProgress.totalFailed > 0 ? "#f87171" : "#555" }}>{batchProgress.totalFailed}</div>
                </div>
              </div>
              {batchProgress.errors.length > 0 && (
                <div className="mt-3 pt-3" style={{ borderTop: "1px solid #2a2a2e" }}>
                  <div className="text-[10px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#f87171" }}>
                    Problems (first {Math.min(batchProgress.errors.length, 20)})
                  </div>
                  <div className="space-y-0.5 max-h-40 overflow-auto">
                    {batchProgress.errors.slice(0, 20).map((e, i) => {
                      const loc = e.locationId ? brandLocations.find((l) => l.id === e.locationId) : null;
                      return (
                        <div key={i} className="text-[10px] flex gap-2 flex-wrap items-baseline" title={e.locationId || ""}>
                          <span style={{ color: "#555" }}>b{e.batch}</span>
                          {loc?.shopId && <span className="font-mono" style={{ color: "#93c5fd" }}>#{loc.shopId}</span>}
                          {loc?.name && <span style={{ color: "#ddd" }}>{loc.name}</span>}
                          {!loc && e.locationId && <span className="font-mono" style={{ color: "#666" }}>{e.locationId}</span>}
                          <span className="font-mono flex-1 min-w-0" style={{ color: e.state === "SKIPPED" ? "#fbbf24" : "#f87171" }}>{e.message}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Location selector */}
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="text-xs" style={{ color: "#888" }}>
              Apply to locations
              {shopSearch.trim() && <span className="ml-1.5 text-[10px]" style={{ color: "#555" }}>({visibleLocations.length} of {brandLocations.length})</span>}
            </span>
            <input
              value={shopSearch}
              onChange={(e) => setShopSearch(e.target.value)}
              placeholder="Search shop # or name..."
              className="px-2.5 py-1 rounded text-[11px] w-48"
              style={inputStyle}
            />
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-2 px-2.5 py-2 rounded cursor-pointer" style={{ background: "#1a1a1d" }}>
              <input type="checkbox" checked={brandLocations.length > 0 && selected.size === brandLocations.length} onChange={toggleAll} style={{ accentColor: brandColor }} />
              <span className="text-xs font-semibold" style={{ color: "#aaa" }}>Select All</span>
            </label>
            {visibleLocations.length === 0 && (
              <div className="py-4 text-center text-[11px]" style={{ color: "#555" }}>No shops match &ldquo;{shopSearch}&rdquo;</div>
            )}
            {visibleLocations.map((loc) => {
              const isChecked = selected.has(loc.id);
              const showPhoneInput = isPerLocationPhone && isChecked;
              const rowPhone = perLocationPhones[loc.id] ?? loc.phone ?? "";
              const rowNormalized = showPhoneInput ? normalizePhone(rowPhone) : "";
              const currentNormalized = showPhoneInput ? normalizePhone(loc.phone || "") : "";
              const isChanged = showPhoneInput && rowNormalized && rowNormalized !== currentNormalized;
              const willTransform = showPhoneInput && rowPhone.trim() && rowPhone.trim() !== rowNormalized;
              return (
                <label key={loc.id} className="flex items-center gap-2 px-2.5 py-2 rounded cursor-pointer" style={{ background: isChecked ? "#1c1c1f" : "transparent", border: `1px solid ${isChanged ? brandColor + "60" : isChecked ? "#2a2a2e" : "transparent"}` }}>
                  <input type="checkbox" checked={isChecked} onChange={() => toggleLocation(loc.id)} style={{ accentColor: brandColor }} />
                  <span className="text-[10px] font-mono font-semibold w-12 flex-shrink-0" style={{ color: loc.shopId ? "#93c5fd" : "#444" }}>
                    {loc.shopId || "—"}
                  </span>
                  <span className="text-xs flex-1 truncate" style={{ color: isChecked ? "#ddd" : "#666" }}>{loc.name}</span>
                  {showPhoneInput ? (
                    <div className="ml-auto flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                      <span className="text-[10px] font-mono" style={{ color: "#666" }}>{loc.phone || "—"}</span>
                      <span style={{ color: isChanged ? brandColor : "#444" }}>→</span>
                      <div className="flex flex-col items-end">
                        <input
                          type="text"
                          value={rowPhone}
                          onChange={(e) => setPerLocationPhones({ ...perLocationPhones, [loc.id]: e.target.value })}
                          onClick={(e) => e.stopPropagation()}
                          placeholder="+13125551234"
                          className="px-2 py-1 rounded text-[11px] font-mono"
                          style={{ background: "#151517", border: `1px solid ${isChanged ? brandColor + "60" : "#2a2a2e"}`, color: isChanged ? "#fff" : "#aaa", width: "170px", cursor: "text" }}
                        />
                        {willTransform && <span className="text-[9px] font-mono mt-0.5" style={{ color: "#666" }}>sends as {rowNormalized}</span>}
                      </div>
                    </div>
                  ) : (
                    <span className="ml-auto text-[10px]" style={{ color: "#555" }}>{loc.city}, {loc.state}</span>
                  )}
                </label>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 flex justify-between items-center" style={{ borderTop: "1px solid #2a2a2e" }}>
          <span className="text-[11px]" style={{ color: "#555" }}>
            One Google update per profile · {bulkField.replace(/_/g, " ")}
          </span>
          <div className="flex gap-2">
            {saving && (
              <button onClick={handleStop} disabled={stopping} className="px-3 py-2 rounded-md text-xs font-semibold" style={{ background: stopping ? "#1c1c1f" : "#2d0a0a", border: `1px solid ${stopping ? "#2a2a2e" : "#5c1a1a"}`, color: stopping ? "#666" : "#f87171" }}>
                {stopping ? "Stopping…" : "Stop"}
              </button>
            )}
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-md text-xs font-semibold"
              style={{ background: saved ? "#1c1c1f" : "#222", border: `1px solid ${saved ? brandColor + "60" : "#333"}`, color: saved ? brandColor : "#aaa" }}
            >
              {saved ? "Close" : "Cancel"}
            </button>
            {!saved && (() => {
              const effectiveCount = isPerLocationPhone ? phoneChanges.length : selected.size;
              const eta = effectiveCount > 0 ? ` (~${estimateBatchSeconds(effectiveCount)}s)` : "";
              const isDisabled =
                saving ||
                selected.size === 0 ||
                (bulkField === "category_append" && categoriesToAppend.length === 0) ||
                (bulkField === "phone" && !normalizePhone(phoneValue)) ||
                (bulkField === "website" && !websiteValue.trim()) ||
                (isPerLocationPhone && phoneChanges.length === 0);
              return (
                <button
                  onClick={handleSave}
                  disabled={isDisabled}
                  className="px-5 py-2 rounded-md text-xs font-semibold text-white transition-opacity"
                  style={{ background: brandColor, opacity: isDisabled ? 0.6 : 1 }}
                >
                  {isPerLocationPhone
                    ? saving
                      ? `Updating ${phoneChanges.length} phone${phoneChanges.length === 1 ? "" : "s"}…`
                      : `Update ${phoneChanges.length} Phone${phoneChanges.length === 1 ? "" : "s"}${eta}`
                    : saving
                      ? `Updating ${selected.size} locations…`
                      : `Update ${selected.size} Location${selected.size === 1 ? "" : "s"}${eta}`}
                </button>
              );
            })()}
          </div>
        </div>
      </div>
    </div>
  );
}

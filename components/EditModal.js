"use client";

import { useState, useEffect } from "react";
import { DEFAULT_HOURS, getBrandConfig } from "@/lib/data";

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// Standard UTM string appended to every shop's website URL. Field is
// pre-filled with this when a shop has no URL params, and clearing the
// field restores it on save — we never want the URL params to be blank.
const DEFAULT_URL_PARAMS = "utm_medium=organic&utm_source=google&utm_campaign=gmb&utm_term=website";

// Google special-hours shapes the app can express. There is no "use regular
// hours" override on Google — removing the entry has that effect.
const HOLIDAY_TYPES = [
  { value: "CLOSED", label: "Closed", desc: "Location is closed all day" },
  { value: "OPENED_ALL_DAY", label: "Open All Day", desc: "Location is open 24 hours" },
  { value: "RANGE", label: "Custom Hours", desc: "Set specific open/close times" },
];

const ISSUE_COLORS = {
  error: { bg: "#2d0a0a20", border: "#5c1a1a40", fg: "#f87171" },
  warn: { bg: "#2d1b0020", border: "#5c3a0040", fg: "#fbbf24" },
};

function parseBusinessHours(hours) {
  if (!hours) return { ...DEFAULT_HOURS };
  const parsed = {};
  for (const day of DAYS) {
    const ranges = hours[day];
    if (!ranges || ranges.length === 0) {
      parsed[day] = { open: "00:00", close: "00:00", closed: true };
    } else {
      parsed[day] = { open: ranges[0].from, close: ranges[0].to, closed: false };
    }
  }
  return parsed;
}

function OpenStatusBadge({ status }) {
  const map = {
    active: { bg: "#0d2818", color: "#34d399", label: "Open" },
    temp_closed: { bg: "#2d1b00", color: "#fbbf24", label: "Temporarily closed" },
    closed: { bg: "#2d0a0a", color: "#f87171", label: "Permanently closed" },
  };
  const s = map[status] || map.active;
  return (
    <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide" style={{ background: s.bg, color: s.color }}>
      {s.label}
    </span>
  );
}

/**
 * Edit one Google Business Profile location. Every field the modal shows
 * comes from the list payload (/api/locations), so opening it costs no
 * request; the category search is the only fetch. Save sends ONE PUT with
 * the diff of everything the user changed across all tabs.
 */
export default function EditModal({ location, brands: brandsList, onClose, onSave, initialTab }) {
  const brandData = (brandsList || []).find((b) => b.id === location.brand) || getBrandConfig(location.brand);
  const brandColor = brandData?.color || "#666";

  const [formData, setFormData] = useState({
    ...location,
    urlParams: location.urlParams && location.urlParams.trim() ? location.urlParams : DEFAULT_URL_PARAMS,
  });
  const [hours, setHours] = useState(() => parseBusinessHours(location.businessHours));
  const [holidayHours, setHolidayHours] = useState(() => location.holidayHours || []);
  const [description, setDescription] = useState(location.description || "");
  const [categoryIds, setCategoryIds] = useState(() => location.categoryIds || []);
  const [categoryNames, setCategoryNames] = useState(() =>
    Object.fromEntries((location.categories || []).map((c) => [c.id, c.name]))
  );
  const [activeTab, setActiveTab] = useState(initialTab || "details");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(null);

  // Category search — Google's catalog is too large to preload, so the
  // server prefix-matches what the user types (debounced).
  const [categoryQuery, setCategoryQuery] = useState("");
  const [categoryResults, setCategoryResults] = useState([]);
  const [categorySearching, setCategorySearching] = useState(false);
  const [categoryReason, setCategoryReason] = useState(null);

  useEffect(() => {
    const q = categoryQuery.trim();
    if (q.length < 2) {
      setCategoryResults([]);
      return;
    }
    let cancelled = false;
    setCategorySearching(true);
    const timer = setTimeout(() => {
      const country = (location.countryCode || "US").toUpperCase();
      fetch(`/api/locations/categories?q=${encodeURIComponent(q)}&country=${encodeURIComponent(country)}`)
        .then((r) => r.json())
        .then((data) => {
          if (cancelled) return;
          setCategoryResults(Array.isArray(data.categories) ? data.categories : []);
          setCategoryReason(data.reason || null);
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
  }, [categoryQuery, location.countryCode]);

  const categoryLabel = (id) => categoryNames[id] || String(id).replace(/^categories\/gcid:/, "").replace(/_/g, " ");

  const addCategory = (cat) => {
    const id = typeof cat === "string" ? cat.trim() : cat?.id;
    if (!id) return;
    if (categoryIds.includes(id)) return;
    if (categoryIds.length >= 10) return; // Google limit
    const fullId = id.startsWith("categories/") ? id : `categories/${id.startsWith("gcid:") ? id : `gcid:${id}`}`;
    setCategoryIds([...categoryIds, fullId]);
    if (cat && typeof cat === "object" && cat.name) setCategoryNames((m) => ({ ...m, [fullId]: cat.name }));
    setCategoryQuery("");
    setCategoryResults([]);
  };

  const removeCategory = (id) => setCategoryIds(categoryIds.filter((c) => c !== id));

  const makePrimary = (id) => {
    if (!categoryIds.includes(id)) return;
    setCategoryIds([id, ...categoryIds.filter((c) => c !== id)]);
  };

  const issues = location.issues || [];
  const hasIssues = issues.length > 0;

  // Only fields the user actually changed go to Google. Business hours
  // compare in the form's shape (what the user sees); holiday hours and
  // categories compare whole-array.
  const dirtyChanges = () => {
    const out = {};
    for (const k of ["name", "address", "additionalAddressInfo", "city", "state", "zip", "phone"]) {
      const current = formData[k] ?? "";
      const original = location[k] ?? "";
      if (String(current) !== String(original)) out[k] = current;
    }

    // website + urlParams collapse into one websiteUri on Google's side, so
    // they travel together. Never persist blank params — restore the house
    // default — except on a shop with no website, where params have nothing
    // to attach to.
    const website = String(formData.website ?? "").trim();
    let urlParams = String(formData.urlParams ?? "").trim();
    if (!urlParams) urlParams = DEFAULT_URL_PARAMS;
    if (!website) urlParams = "";
    if (website !== String(location.website ?? "") || urlParams !== String(location.urlParams ?? "")) {
      out.website = website;
      out.urlParams = urlParams;
    }

    if (JSON.stringify(parseBusinessHours(location.businessHours)) !== JSON.stringify(hours)) {
      out.businessHours = hours;
    }
    if (JSON.stringify(location.holidayHours || []) !== JSON.stringify(holidayHours || [])) {
      out.holidayHours = holidayHours;
    }
    if (formData.status !== location.status && (formData.status === "active" || formData.status === "temp_closed")) {
      out.status = formData.status;
    }
    if ((description || "") !== (location.description || "")) out.description = description;
    if (JSON.stringify(categoryIds) !== JSON.stringify(location.categoryIds || [])) out.categoryIds = categoryIds;
    return out;
  };

  const handleSave = () => {
    if (saving) return;
    setSaveError(null);

    const changes = dirtyChanges();
    if (changes.categoryIds && changes.categoryIds.length === 0) {
      setSaveError("A location needs at least one category — the first one is the primary category.");
      setActiveTab("extras");
      return;
    }
    if (changes.description !== undefined && changes.description.length > 750) {
      setSaveError("Description must be 750 characters or fewer.");
      setActiveTab("extras");
      return;
    }
    if (changes.holidayHours) {
      const bad = changes.holidayHours.find((h) => !h.day || (h.type === "RANGE" && !(h.times || []).length));
      if (bad) {
        setSaveError("Every holiday entry needs a date, and custom-hours entries need at least one time range.");
        setActiveTab("hours");
        return;
      }
    }

    setSaving(true);
    setSaved(true);
    setTimeout(() => {
      onSave({
        id: location.id,
        name: location.name,
        brand: location.brand,
        shopId: location.shopId,
        changes,
      });
    }, 400);
  };

  // Holiday hours helpers
  const addHoliday = () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    setHolidayHours([...holidayHours, { type: "CLOSED", day: tomorrow.toISOString().split("T")[0] }]);
  };

  const updateHoliday = (index, updates) => {
    const next = [...holidayHours];
    next[index] = { ...next[index], ...updates };
    if (updates.type && updates.type !== "RANGE") delete next[index].times;
    if (updates.type === "RANGE" && !next[index].times) next[index].times = [{ from: "09:00", to: "17:00" }];
    setHolidayHours(next);
  };

  const removeHoliday = (index) => setHolidayHours(holidayHours.filter((_, i) => i !== index));

  const addTimeRange = (hIdx) => {
    const next = [...holidayHours];
    if (!next[hIdx].times) next[hIdx].times = [];
    if (next[hIdx].times.length >= 3) return;
    next[hIdx].times = [...next[hIdx].times, { from: "09:00", to: "17:00" }];
    setHolidayHours(next);
  };

  const updateTimeRange = (hIdx, tIdx, field, value) => {
    const next = holidayHours.map((h, i) =>
      i === hIdx ? { ...h, times: (h.times || []).map((t, j) => (j === tIdx ? { ...t, [field]: value } : t)) } : h
    );
    setHolidayHours(next);
  };

  const removeTimeRange = (hIdx, tIdx) => {
    const next = [...holidayHours];
    next[hIdx] = { ...next[hIdx], times: (next[hIdx].times || []).filter((_, i) => i !== tIdx) };
    if (next[hIdx].times.length === 0) next[hIdx].times = [{ from: "09:00", to: "17:00" }];
    setHolidayHours(next);
  };

  const tabs = ["details", "hours", "status", "extras"];
  if (hasIssues) tabs.push("issues");

  const fields = [
    { label: "Business Name", key: "name", full: true },
    { label: "Address", key: "address", full: true },
    { label: "Address Line 2", key: "additionalAddressInfo", full: true },
    { label: "City", key: "city" },
    { label: "State / Region", key: "state", small: true },
    { label: "ZIP / Postal Code", key: "zip", small: true },
    { label: "Phone", key: "phone", full: true },
    { label: "Website URL", key: "website", full: true },
    { label: "URL Parameters", key: "urlParams", full: true, placeholder: "utm_source=google&utm_medium=organic&utm_campaign=gbp_website", hint: "Query string appended to the website URL on Google (no leading ?)" },
  ];

  const inputStyle = { background: "#1c1c1f", border: "1px solid #2a2a2e", color: "#ddd" };
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.7)", backdropFilter: "blur(4px)" }}>
      <div className="animate-fade-scale w-full max-w-[640px] max-h-[85vh] flex flex-col rounded-xl overflow-hidden" style={{ background: "#151517", border: "1px solid #2a2a2e" }}>
        {/* Header */}
        <div className="px-6 py-5 flex justify-between items-start" style={{ borderBottom: "1px solid #2a2a2e" }}>
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: brandColor }} />
              <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "#888" }}>Edit Location</span>
              <OpenStatusBadge status={location.status} />
              {location.countryCode && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded" style={{ background: "#1c1c1f", color: "#666" }}>
                  {location.countryCode}
                </span>
              )}
            </div>
            <h3 className="text-base font-semibold text-white">{location.name}</h3>
            {hasIssues && (
              <div className="flex items-center gap-1.5 mt-1.5">
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded" style={{ background: "#2d1b00", color: "#fbbf24" }}>
                  {issues.length} {issues.length === 1 ? "item" : "items"} need attention
                </span>
              </div>
            )}
          </div>
          <button onClick={onClose} className="w-7 h-7 rounded-md flex items-center justify-center text-sm" style={{ background: "#222", border: "1px solid #333", color: "#888" }}>×</button>
        </div>

        {/* Tabs */}
        <div className="flex px-6" style={{ borderBottom: "1px solid #2a2a2e" }}>
          {tabs.map((tab) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className="px-4 py-3 text-xs font-semibold capitalize transition-colors relative"
              style={{
                color: activeTab === tab ? "#e8e8e8" : tab === "issues" ? "#fbbf24" : "#666",
                borderBottom: activeTab === tab ? `2px solid ${tab === "issues" ? "#fbbf24" : brandColor}` : "2px solid transparent",
                background: "none",
              }}
            >
              {tab === "issues" ? `Issues (${issues.length})` : tab}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="px-6 py-5 overflow-y-auto flex-1">
          {saveError && (
            <div className="mb-4 px-3 py-2 rounded-lg text-[11px]" style={{ background: "#2d0a0a", border: "1px solid #5c1a1a", color: "#f87171" }}>
              {saveError}
            </div>
          )}

          {/* DETAILS TAB */}
          {activeTab === "details" && (
            <div>
              <div className="grid grid-cols-4 gap-3">
                {fields.map((field) => (
                  <div key={field.key} className={field.full ? "col-span-4" : field.small ? "col-span-1" : "col-span-2"}>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: field.key === "urlParams" ? "#93c5fd" : "#777" }}>{field.label}</label>
                    <input
                      value={formData[field.key] || ""}
                      onChange={(e) => setFormData({ ...formData, [field.key]: e.target.value })}
                      placeholder={field.placeholder || ""}
                      className="w-full px-3 py-2.5 rounded-md text-sm"
                      style={{
                        background: field.key === "urlParams" ? "#0c1a2e" : "#1c1c1f",
                        border: `1px solid ${field.key === "urlParams" ? "#1e3a5f" : "#2a2a2e"}`,
                        color: "#ddd",
                        fontFamily: field.key === "urlParams" ? "'JetBrains Mono', monospace" : "inherit",
                        fontSize: field.key === "urlParams" ? "12px" : undefined,
                      }}
                    />
                    {field.hint && <p className="text-[10px] mt-1" style={{ color: "#555" }}>{field.hint}</p>}
                  </div>
                ))}
              </div>

              {/* Read-only Google metadata */}
              <div className="mt-4 grid grid-cols-2 gap-3">
                <div className="px-3 py-2 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                  <span className="text-[10px] font-semibold uppercase tracking-wider block" style={{ color: "#555" }}>Store code (Google)</span>
                  <span className="text-xs font-mono" style={{ color: location.storeCode ? "#aaa" : "#555" }}>{location.storeCode || "not set"}</span>
                </div>
                <div className="px-3 py-2 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                  <span className="text-[10px] font-semibold uppercase tracking-wider block" style={{ color: "#555" }}>Shop #</span>
                  <span className="text-xs font-mono" style={{ color: location.shopId ? "#93c5fd" : "#555" }}>{location.shopId || "unmatched"}</span>
                </div>
              </div>

              <div className="mt-3 px-3.5 py-2.5 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #2a2a2e" }}>
                <p className="text-xs leading-relaxed" style={{ color: "#888" }}>
                  <span style={{ color: "#fbbf24" }}>⚡</span> Changes are written straight to this Google Business Profile. Most publish within minutes; Google may hold some edits (name, address, category) for review.
                </p>
              </div>
            </div>
          )}

          {/* HOURS TAB */}
          {activeTab === "hours" && (
            <div className="space-y-2">
              <div className="flex justify-between items-center mb-3">
                <span className="text-xs" style={{ color: "#888" }}>Regular Hours</span>
                <button onClick={() => setHours({ ...DEFAULT_HOURS })} className="text-[11px] font-semibold px-3 py-1 rounded" style={{ background: brandColor + "20", border: `1px solid ${brandColor}40`, color: brandColor }}>
                  Apply Brand Default
                </button>
              </div>
              {DAYS.map((day) => {
                const val = hours[day];
                const extraRanges = (location.businessHours?.[day] || []).length > 1;
                return (
                  <div key={day} className="flex items-center gap-3 px-3 py-2 rounded-md" style={{ background: "#1c1c1f", border: "1px solid #222" }}>
                    <span className="w-20 text-xs font-semibold capitalize" style={{ color: val.closed ? "#555" : "#ccc" }}>{day}</span>
                    {val.closed ? (
                      <span className="text-xs italic" style={{ color: "#666" }}>Closed</span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <input type="time" value={val.open} onChange={(e) => setHours({ ...hours, [day]: { ...val, open: e.target.value } })} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                        <span className="text-[11px]" style={{ color: "#555" }}>to</span>
                        <input type="time" value={val.close} onChange={(e) => setHours({ ...hours, [day]: { ...val, close: e.target.value } })} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                        {extraRanges && <span className="text-[10px]" style={{ color: "#fbbf24" }} title="This day has more than one open period on Google; saving hours here collapses it to one.">split shift</span>}
                      </div>
                    )}
                    <label className="ml-auto flex items-center gap-1.5 text-[11px] cursor-pointer" style={{ color: "#666" }}>
                      <input type="checkbox" checked={val.closed} onChange={() => setHours({ ...hours, [day]: { ...val, closed: !val.closed } })} style={{ accentColor: brandColor }} />
                      Closed
                    </label>
                  </div>
                );
              })}

              {/* Holiday hours */}
              <div className="mt-5 pt-4" style={{ borderTop: "1px solid #2a2a2e" }}>
                <div className="flex justify-between items-center mb-3">
                  <span className="text-xs" style={{ color: "#888" }}>
                    Holiday Hours
                    {holidayHours.length > 0 && <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-semibold" style={{ background: "#a78bfa20", color: "#a78bfa" }}>{holidayHours.length}</span>}
                  </span>
                  <span className="text-[10px]" style={{ color: "#555" }}>Google drops past dates automatically</span>
                </div>
                {holidayHours.map((holiday, hIdx) => (
                  <div key={hIdx} className="mb-2.5 p-3 rounded-lg" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e", opacity: holiday.day && holiday.day < today ? 0.6 : 1 }}>
                    <div className="flex items-center gap-2 mb-2">
                      <input type="date" value={holiday.day} onChange={(e) => updateHoliday(hIdx, { day: e.target.value })} className="px-2 py-1.5 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                      <select value={holiday.type} onChange={(e) => updateHoliday(hIdx, { type: e.target.value })} className="px-2 py-1.5 rounded text-xs" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }}>
                        {HOLIDAY_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                      </select>
                      {holiday.day && holiday.day < today && <span className="text-[10px]" style={{ color: "#666" }}>past</span>}
                      <button onClick={() => removeHoliday(hIdx)} className="ml-auto w-6 h-6 rounded flex items-center justify-center text-xs" style={{ background: "#2d0a0a", border: "1px solid #5c1a1a", color: "#f87171" }}>×</button>
                    </div>
                    <div className="text-[10px] mb-2" style={{ color: "#555" }}>{HOLIDAY_TYPES.find((t) => t.value === holiday.type)?.desc}</div>
                    {holiday.type === "RANGE" && (
                      <div className="space-y-1.5">
                        {(holiday.times || []).map((time, tIdx) => (
                          <div key={tIdx} className="flex items-center gap-2">
                            <input type="time" value={time.from} onChange={(e) => updateTimeRange(hIdx, tIdx, "from", e.target.value)} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                            <span className="text-[11px]" style={{ color: "#555" }}>to</span>
                            <input type="time" value={time.to} onChange={(e) => updateTimeRange(hIdx, tIdx, "to", e.target.value)} className="px-2 py-1 rounded text-xs font-mono" style={{ background: "#151517", border: "1px solid #2a2a2e", color: "#ddd" }} />
                            {(holiday.times || []).length > 1 && <button onClick={() => removeTimeRange(hIdx, tIdx)} className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: "#2d0a0a", color: "#f87171" }}>×</button>}
                          </div>
                        ))}
                        {(holiday.times || []).length < 3 && <button onClick={() => addTimeRange(hIdx)} className="text-[11px] px-2 py-1 rounded" style={{ background: "#151517", border: "1px dashed #333", color: "#666" }}>+ Add time range</button>}
                      </div>
                    )}
                  </div>
                ))}
                <button onClick={addHoliday} className="w-full py-3 rounded-md text-xs" style={{ background: "#1c1c1f", border: "1px dashed #333", color: "#888" }}>+ Add Holiday Override</button>
              </div>
            </div>
          )}

          {/* STATUS TAB */}
          {activeTab === "status" && (
            <div className="space-y-3">
              <span className="text-xs" style={{ color: "#888" }}>Open status on Google</span>
              {location.status === "closed" && (
                <div className="px-4 py-3 rounded-lg text-xs" style={{ background: "#2d0a0a20", border: "1px solid #5c1a1a40", color: "#f87171" }}>
                  Google shows this profile as <strong>permanently closed</strong>. Reopening a permanently closed profile has to be done in Business Profile Manager; picking an option below re-opens it only if Google allows it.
                </div>
              )}
              {[
                { value: "active", label: "Open", desc: "Location is open and operating normally" },
                { value: "temp_closed", label: "Temporarily Closed", desc: "Google shows the profile as temporarily closed until it is re-opened" },
              ].map((opt) => (
                <label key={opt.value} className="flex gap-3 p-3.5 rounded-lg cursor-pointer transition-colors" style={{ background: formData.status === opt.value ? "#1c1c1f" : "transparent", border: `1px solid ${formData.status === opt.value ? brandColor + "60" : "#2a2a2e"}` }}>
                  <input type="radio" name="status" checked={formData.status === opt.value} onChange={() => setFormData({ ...formData, status: opt.value })} style={{ accentColor: brandColor, marginTop: "2px" }} />
                  <div>
                    <div className="text-sm font-semibold text-white">{opt.label}</div>
                    <div className="text-xs mt-0.5" style={{ color: "#777" }}>{opt.desc}</div>
                  </div>
                </label>
              ))}
              <p className="text-[10px]" style={{ color: "#555" }}>
                Google has no reopen date for temporary closures. Set the status back to Open when the location reopens.
              </p>
            </div>
          )}

          {/* EXTRAS TAB — description, categories, read-only Google fields */}
          {activeTab === "extras" && (
            <div className="space-y-4">
              {/* Description */}
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>
                  Description <span style={{ color: "#555" }}>(max 750 chars)</span>
                </label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={4}
                  maxLength={750}
                  placeholder="Describe this location..."
                  className="w-full px-3 py-2.5 rounded-md text-xs leading-relaxed"
                  style={{ ...inputStyle, fontFamily: "inherit", resize: "vertical" }}
                />
                <div className="text-[10px] mt-1 text-right" style={{ color: description.length > 750 ? "#f87171" : "#555" }}>
                  {description.length} / 750
                </div>
              </div>

              {/* Categories */}
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: "#777" }}>
                  Categories <span style={{ color: "#555" }}>(primary + up to 9 more)</span>
                </label>
                <div className="flex flex-wrap gap-1.5 mb-2 min-h-[24px]">
                  {categoryIds.length === 0 && <span className="text-[11px] italic" style={{ color: "#f87171" }}>No categories — Google requires a primary category</span>}
                  {categoryIds.map((cid, idx) => (
                    <span key={cid} className="inline-flex items-center px-2 py-0.5 rounded text-[11px]" style={{ background: idx === 0 ? "#a78bfa20" : "#151517", border: `1px solid ${idx === 0 ? "#a78bfa" : "#2a2a2e"}`, color: idx === 0 ? "#c4b5fd" : "#aaa" }}>
                      {idx === 0 && <span className="text-[9px] font-bold uppercase" style={{ marginRight: "6px" }}>Primary</span>}
                      <span style={{ marginRight: "6px" }}>{categoryLabel(cid)}</span>
                      {idx > 0 && (
                        <button type="button" onClick={() => makePrimary(cid)} title="Make primary" className="mr-1.5 hover:opacity-100 opacity-60" style={{ color: "#888", fontSize: "10px" }}>★</button>
                      )}
                      <button type="button" onClick={() => removeCategory(cid)} className="hover:opacity-100 opacity-70" style={{ color: idx === 0 ? "#c4b5fd" : "#888" }}>×</button>
                    </span>
                  ))}
                </div>
                <div className="relative">
                  <input
                    value={categoryQuery}
                    onChange={(e) => setCategoryQuery(e.target.value)}
                    placeholder="Search Google categories (e.g. oil change)…"
                    className="w-full px-3 py-2 rounded-md text-xs"
                    style={inputStyle}
                    disabled={categoryIds.length >= 10}
                  />
                  {categoryQuery.trim().length >= 2 && (
                    <div className="absolute top-full left-0 right-0 mt-1 z-10 max-h-48 overflow-auto rounded-md" style={{ background: "#1c1c1f", border: "1px solid #2a2a2e" }}>
                      {categorySearching && <div className="px-3 py-2 text-[11px]" style={{ color: "#666" }}>Searching…</div>}
                      {!categorySearching && categoryResults.length === 0 && (
                        <div className="px-3 py-2 text-[11px]" style={{ color: "#666" }}>
                          {categoryReason === "no_credentials" || categoryReason === "not_connected"
                            ? "Google is not connected — paste a category id (gcid:…) and press Enter"
                            : "No matching categories (Google matches the start of the name)"}
                          {(categoryReason === "no_credentials" || categoryReason === "not_connected") && (
                            <button type="button" onClick={() => addCategory(categoryQuery)} className="ml-2 underline" style={{ color: "#93c5fd" }}>Add as id</button>
                          )}
                        </div>
                      )}
                      {categoryResults.map((c) => {
                        const already = categoryIds.includes(c.id);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => !already && addCategory(c)}
                            disabled={already}
                            className="w-full text-left px-3 py-1.5 text-xs hover:bg-[#222]"
                            style={{ color: already ? "#555" : "#ddd" }}
                          >
                            {c.name}
                            <span className="text-[10px] ml-2 font-mono" style={{ color: "#555" }}>{String(c.id).replace(/^categories\//, "")}</span>
                            {already && <span className="text-[10px] ml-2" style={{ color: "#555" }}>(selected)</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                {categoryIds.length >= 10 && <div className="text-[10px] mt-1" style={{ color: "#fbbf24" }}>Maximum of 10 categories reached</div>}
                <p className="text-[10px] mt-1.5" style={{ color: "#555" }}>Click ★ on a category to make it the primary one. Google may review category changes before publishing them.</p>
              </div>

              {/* Read-only Google fields */}
              <div className="grid grid-cols-2 gap-3">
                <div className="px-3 py-2 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                  <span className="text-[10px] font-semibold uppercase tracking-wider block" style={{ color: "#555" }}>Map pin</span>
                  {location.coordinates ? (
                    <span className="text-xs font-mono" style={{ color: "#aaa" }}>{location.coordinates.latitude.toFixed(5)}, {location.coordinates.longitude.toFixed(5)}</span>
                  ) : (
                    <span className="text-xs" style={{ color: "#666" }}>Set by Google from the address</span>
                  )}
                  {location.mapsUri && (
                    <a href={location.mapsUri} target="_blank" rel="noopener noreferrer" className="block text-[10px] mt-0.5 underline" style={{ color: "#93c5fd" }}>Open in Google Maps ↗</a>
                  )}
                </div>
                <div className="px-3 py-2 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                  <span className="text-[10px] font-semibold uppercase tracking-wider block" style={{ color: "#555" }}>Labels (Google, private)</span>
                  <span className="text-xs" style={{ color: location.labels?.length ? "#aaa" : "#666" }}>{location.labels?.length ? location.labels.join(", ") : "none"}</span>
                </div>
                {location.placeId && (
                  <div className="px-3 py-2 rounded-md col-span-2" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                    <span className="text-[10px] font-semibold uppercase tracking-wider block" style={{ color: "#555" }}>Place ID</span>
                    <span className="text-[11px] font-mono break-all" style={{ color: "#888" }}>{location.placeId}</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ISSUES TAB */}
          {activeTab === "issues" && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-semibold" style={{ color: "#fbbf24" }}>Needs attention</span>
                <span className="text-[10px]" style={{ color: "#555" }}>Signals reported by Google for this profile</span>
              </div>
              {issues.map((issue, i) => {
                const c = ISSUE_COLORS[issue.severity] || ISSUE_COLORS.warn;
                return (
                  <div key={i} className="px-4 py-3 rounded-lg" style={{ background: c.bg, border: `1px solid ${c.border}` }}>
                    <div className="flex items-center gap-2 mb-1">
                      <span className="font-mono text-[11px] font-bold px-1.5 py-0.5 rounded" style={{ background: "#151517", color: c.fg }}>{issue.code}</span>
                    </div>
                    <p className="text-xs" style={{ color: "#ccc" }}>{issue.message}</p>
                  </div>
                );
              })}
              {issues.length === 0 && <div className="py-8 text-center text-sm" style={{ color: "#555" }}>Nothing needs attention on this profile</div>}
              <div className="px-3 py-2 rounded-md" style={{ background: "#1a1a1d", border: "1px solid #222" }}>
                <p className="text-[11px]" style={{ color: "#666" }}>
                  Pending edits clear once Google finishes its review. Google-suggested updates are accepted or rejected in Business Profile Manager; saving the affected field here re-asserts your value.
                  {location.mapsUri && <> <a href={location.mapsUri} target="_blank" rel="noopener noreferrer" className="underline" style={{ color: "#93c5fd" }}>View on Google Maps ↗</a></>}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 flex justify-between items-center" style={{ borderTop: "1px solid #2a2a2e" }}>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono" style={{ color: "#555" }}>
              {location.gbpName || `locations/${location.id}`}
            </span>
          </div>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-4 py-2 rounded-md text-xs font-semibold" style={{ background: "#222", border: "1px solid #333", color: "#aaa" }}>Cancel</button>
            <button onClick={handleSave} disabled={saving || saved} className="px-5 py-2 rounded-md text-xs font-semibold text-white transition-opacity" style={{ background: saved ? "#16a34a" : brandColor, opacity: saving ? 0.7 : 1 }}>
              {saved ? "✓ Sent" : saving ? "Saving to Google..." : "Save to Google"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

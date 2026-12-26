/**
 * Roamly State Management, Storage Migration & Strict Bidirectional Cross-Filter Engine
 */

const LS_SHORTLIST = "roamly_shortlist_v1";
const LS_ITINERARY = "roamly_itinerary_v1";
const LS_CITY = "roamly_active_city_v1";

// One-time automatic localStorage migration from previous namespace keys
function migrateLegacyStorage() {
  const legacyPrefix = ["atlas", "lab"].join("");
  const pairs = [
    [`${legacyPrefix}_shortlist_v1`, LS_SHORTLIST],
    [`${legacyPrefix}_itinerary_v1`, LS_ITINERARY],
    [`${legacyPrefix}_active_city_v1`, LS_CITY]
  ];
  try {
    for (const [oldKey, newKey] of pairs) {
      if (!localStorage.getItem(newKey)) {
        const prev = localStorage.getItem(oldKey);
        if (prev) localStorage.setItem(newKey, prev);
      }
    }
  } catch { /* ignore storage errors */ }
}

migrateLegacyStorage();

export const PRICE_TIERS = [
  { tier: 1, symbol: "$",    label: "Backpacker", cls: "p1" },
  { tier: 2, symbol: "$$",   label: "Mid-Range",  cls: "p2" },
  { tier: 3, symbol: "$$$",  label: "Upscale",    cls: "p3" },
  { tier: 4, symbol: "$$$$", label: "Luxury",     cls: "p4" }
];

export const GUIDE_TIERS = [
  { id: "3_stars",             label: "3 Michelin Stars",    badgeClass: "michelin-star", rank: 100 },
  { id: "2_stars",             label: "2 Michelin Stars",    badgeClass: "michelin-star", rank: 92 },
  { id: "1_star",              label: "1 Michelin Star",     badgeClass: "michelin-star", rank: 84 },
  { id: "bib_gourmand",        label: "Bib Gourmand",        badgeClass: "bib",           rank: 72 },
  { id: "selected",            label: "Michelin Selected",   badgeClass: "michelin-star", rank: 64 },
  { id: "3_keys",              label: "3 Michelin Keys",     badgeClass: "hotel-key",     rank: 98 },
  { id: "2_keys",              label: "2 Michelin Keys",     badgeClass: "hotel-key",     rank: 90 },
  { id: "1_key",               label: "1 Michelin Key",      badgeClass: "hotel-key",     rank: 82 },
  { id: "luxury_guide",        label: "Luxury Guide",        badgeClass: "hotel-key",     rank: 76 },
  { id: "boutique_collection", label: "Boutique Collection", badgeClass: "boutique",      rank: 71 },
  { id: "budget_gem",          label: "Budget Gem",          badgeClass: "budget-gem",    rank: 65 },
  { id: "unesco",              label: "UNESCO Heritage",     badgeClass: "unesco",        rank: 96 },
  { id: "iconic_landmark",     label: "Iconic Landmark",     badgeClass: "iconic",        rank: 91 },
  { id: "top_attraction",      label: "Top Attraction",      badgeClass: "top-attr",      rank: 78 },
  { id: "notable_sight",       label: "Notable Sight",       badgeClass: "notable",       rank: 66 },
  { id: "wikivoyage",          label: "Wikivoyage Pick",     badgeClass: "wikivoyage",    rank: 58 },
  { id: "curated_activity",    label: "Curated Activity",    badgeClass: "curated-act",   rank: 54 }
];

export const SOURCE_LABELS = {
  "michelin-my-maps": "Michelin Guide",
  "pearl":            "Pearl Keys & Forbes",
  "svami":            "SVAMI Luxury",
  "unesco":           "UNESCO",
  "wikidata":         "Wikidata",
  "overture":         "Overture Maps",
  "wikivoyage":       "Wikivoyage",
  "nuitee":           "Nuitée Connect"
};

export const GUIDE_TIER_MAP = Object.fromEntries(GUIDE_TIERS.map((g) => [g.id, g]));
const GUIDE_LABEL_TO_ID = Object.fromEntries(GUIDE_TIERS.map((g) => [g.label.toLowerCase(), g.id]));

export const TIME_SLOTS = ["Stay", "Morning", "Lunch", "Afternoon", "Dinner", "Evening"];

export function getPlaceGuideTierIds(place) {
  const ids = new Set();
  if (place && place.guide_tier) ids.add(place.guide_tier);
  if (place && Array.isArray(place.badges)) {
    for (const b of place.badges) {
      const mapped = GUIDE_LABEL_TO_ID[String(b || "").trim().toLowerCase()];
      if (mapped) ids.add(mapped);
    }
  }
  return Array.from(ids);
}

export function getPlaceSources(place) {
  if (place && Array.isArray(place.sources) && place.sources.length) return place.sources;
  return place && place.source ? [place.source] : [];
}

export function formatAnnualViews(views) {
  const n = Number(views || 0);
  if (!n || n < 1000) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M views/yr`;
  return `${Math.round(n / 1000)}K views/yr`;
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function defaultItinerary() {
  const start = new Date();
  start.setDate(start.getDate() + 14);
  const end = new Date(start);
  end.setDate(end.getDate() + 2);
  const iso = (d) => d.toISOString().slice(0, 10);

  return {
    title: "My Roamly Journey",
    startDate: iso(start),
    endDate: iso(end),
    days: [
      { id: "day_1", label: "Day 1", theme: "Arrival & Signature Dining", itemIds: [] },
      { id: "day_2", label: "Day 2", theme: "Cultural Landmarks & Tasting Menu", itemIds: [] },
      { id: "day_3", label: "Day 3", theme: "Neighborhood Gems & Farewell", itemIds: [] }
    ],
    itemMeta: {},
    mobileActiveCol: "unassigned"
  };
}

export const appState = {
  view: "explore",
  mapMode: "globe", // "globe" | "city"
  mobileExploreMode: "list", // "list" | "map"
  manifest: null,
  cities: [],
  hubMode: "popular",
  activeCitySlug: new URLSearchParams(window.location.search).get("city") || localStorage.getItem(LS_CITY) || "",
  cityCache: new Map(),
  customPlacesByCity: new Map(),
  filters: {
    category: "all",
    priceTiers: [], // Multi-select budget tiers (e.g. [1, 3])
    guideTier: null,
    source: null,
    query: "",
    mapBounds: null, // { west, south, east, north } when "Search This Area" is active
    sort: "distinction"
  },
  visibleLimit: 24,
  shortlist: readJSON(LS_SHORTLIST, []),
  itinerary: readJSON(LS_ITINERARY, defaultItinerary()),
  pdfTheme: "pine"
};

if (!appState.itinerary || !Array.isArray(appState.itinerary.days) || appState.itinerary.days.length === 0) {
  appState.itinerary = defaultItinerary();
}
if (!appState.itinerary.itemMeta) appState.itinerary.itemMeta = {};
if (!appState.itinerary.mobileActiveCol) appState.itinerary.mobileActiveCol = "unassigned";

export function persistShortlist() {
  try { localStorage.setItem(LS_SHORTLIST, JSON.stringify(appState.shortlist)); } catch { /* ignore */ }
}

export function persistItinerary() {
  try { localStorage.setItem(LS_ITINERARY, JSON.stringify(appState.itinerary)); } catch { /* ignore */ }
}

export function persistActiveCity(slug) {
  appState.activeCitySlug = slug;
  try {
    localStorage.setItem(LS_CITY, slug);
    const url = new URL(window.location.href);
    url.searchParams.set("city", slug);
    window.history.replaceState({}, "", url.toString());
  } catch { /* ignore */ }
}

export function getActiveCityMeta() {
  return appState.cities.find((c) => c.slug === appState.activeCitySlug) || appState.cities[0] || null;
}

export function getActiveCityPlaces() {
  const slug = appState.activeCitySlug;
  const base = appState.cityCache.get(slug) || [];
  const custom = appState.customPlacesByCity.get(slug) || [];
  let combined = base;
  if (custom.length) {
    const map = new Map();
    for (const p of base) map.set(p.id, p);
    for (const p of custom) map.set(p.id, p);
    combined = Array.from(map.values());
  }
  return combined.filter((p) => p && p.visibility !== "staged");
}

export function isShortlisted(placeId) {
  return appState.shortlist.some((p) => p.id === placeId);
}

export function defaultSlotForPlace(place) {
  if (!place) return "Morning";
  if (place.category === "hotel") return "Stay";
  if (place.category === "restaurant") return (Number(place.price_tier) || 2) >= 3 ? "Dinner" : "Lunch";
  return "Morning";
}

export function toggleShortlist(place) {
  const idx = appState.shortlist.findIndex((p) => p.id === place.id);
  if (idx >= 0) {
    appState.shortlist.splice(idx, 1);
    for (const day of appState.itinerary.days) {
      day.itemIds = day.itemIds.filter((id) => id !== place.id);
    }
    delete appState.itinerary.itemMeta[place.id];
    persistShortlist();
    persistItinerary();
    return false;
  } else {
    appState.shortlist.push(place);
    appState.itinerary.itemMeta[place.id] = { slot: defaultSlotForPlace(place), note: "" };
    persistShortlist();
    persistItinerary();
    return true;
  }
}

export function getShortlistPlaceById(id) {
  return appState.shortlist.find((p) => p.id === id) || null;
}

export function getUnassignedItemIds() {
  const assigned = new Set();
  for (const day of appState.itinerary.days) {
    for (const id of day.itemIds) assigned.add(id);
  }
  return appState.shortlist.map((p) => p.id).filter((id) => !assigned.has(id));
}

function matchesSearch(place, q) {
  if (!q) return true;
  const hay = [
    place.name,
    place.cuisine_or_type,
    place.address,
    place.summary,
    place.guide_label,
    ...getPlaceSources(place)
  ].join(" ").toLowerCase();
  return hay.includes(q);
}

function applyFilters(places, filters, ignoreDim = null) {
  const q = (filters.query || "").trim().toLowerCase();
  const activePrices = Array.isArray(filters.priceTiers) ? filters.priceTiers : [];
  const bounds = filters.mapBounds;

  return places.filter((p) => {
    if (bounds) {
      const lon = Number(p.lon);
      const lat = Number(p.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
      if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) return false;
    }
    if (q && !matchesSearch(p, q)) return false;
    if (ignoreDim !== "category" && filters.category !== "all" && p.category !== filters.category) return false;
    if (ignoreDim !== "priceTiers" && activePrices.length > 0 && !activePrices.includes(Number(p.price_tier))) return false;
    if (ignoreDim !== "guideTier" && filters.guideTier !== null) {
      if (!getPlaceGuideTierIds(p).includes(filters.guideTier)) return false;
    }
    if (ignoreDim !== "source" && filters.source !== null) {
      if (!getPlaceSources(p).includes(filters.source)) return false;
    }
    return true;
  });
}

function distinctionScore(p) {
  const meta = GUIDE_TIER_MAP[p.guide_tier];
  const base = (meta ? meta.rank : 40) * 10;
  const viewBoost = p.annual_views ? Math.min(9, Math.log10(p.annual_views + 1)) : 0;
  return base + viewBoost + (p.category === "hotel" ? 2 : p.category === "restaurant" ? 1 : 0);
}

/**
 * Strict Bidirectional Cross-Filter Engine:
 * Supports multi-select priceTiers + category + guideTier + source + text query.
 * Automatically hides zero-count options and clears incompatible selections cleanly.
 */
export function computeCrossFilteredState(places) {
  const f = appState.filters;

  // Step 1: Validate guideTier against other dimensions
  if (f.guideTier !== null) {
    const pool = applyFilters(places, f, "guideTier");
    if (!pool.some((p) => getPlaceGuideTierIds(p).includes(f.guideTier))) {
      f.guideTier = null;
    }
  }

  // Step 2: Validate source against other dimensions
  if (f.source !== null) {
    const pool = applyFilters(places, f, "source");
    if (!pool.some((p) => getPlaceSources(p).includes(f.source))) {
      f.source = null;
    }
  }

  // Step 3: Prune any priceTiers that have 0 matches in the current slice
  if (Array.isArray(f.priceTiers) && f.priceTiers.length > 0) {
    const pool = applyFilters(places, f, "priceTiers");
    const avail = new Set(pool.map((p) => Number(p.price_tier)));
    f.priceTiers = f.priceTiers.filter((t) => avail.has(t));
  }

  // Step 4: Compute dimension counts ignoring only that dimension
  const poolForCat = applyFilters(places, f, "category");
  const categoryCounts = { all: poolForCat.length, hotel: 0, restaurant: 0, attraction: 0 };
  for (const p of poolForCat) {
    if (categoryCounts[p.category] !== undefined) categoryCounts[p.category]++;
  }

  const poolForPrice = applyFilters(places, f, "priceTiers");
  const priceMap = new Map();
  for (const p of poolForPrice) {
    const t = Number(p.price_tier) || 2;
    priceMap.set(t, (priceMap.get(t) || 0) + 1);
  }
  const priceOptions = PRICE_TIERS
    .map((pt) => ({ ...pt, count: priceMap.get(pt.tier) || 0 }))
    .filter((pt) => pt.count > 0);

  const poolForGuide = applyFilters(places, f, "guideTier");
  const guideMap = new Map();
  for (const p of poolForGuide) {
    for (const gid of getPlaceGuideTierIds(p)) {
      guideMap.set(gid, (guideMap.get(gid) || 0) + 1);
    }
  }
  const guideOptions = GUIDE_TIERS
    .map((gt) => ({ ...gt, count: guideMap.get(gt.id) || 0 }))
    .filter((gt) => gt.count > 0);

  const poolForSource = applyFilters(places, f, "source");
  const srcMap = new Map();
  for (const p of poolForSource) {
    for (const s of getPlaceSources(p)) {
      srcMap.set(s, (srcMap.get(s) || 0) + 1);
    }
  }
  const sourceOptions = Array.from(srcMap.entries())
    .map(([id, count]) => ({ id, label: SOURCE_LABELS[id] || id, count }))
    .sort((a, b) => b.count - a.count);

  const filtered = applyFilters(places, f, null);
  filtered.sort((a, b) => {
    if (f.sort === "price_asc") return (a.price_tier - b.price_tier) || (a.est_cost_usd - b.est_cost_usd) || a.name.localeCompare(b.name);
    if (f.sort === "price_desc") return (b.price_tier - a.price_tier) || (b.est_cost_usd - a.est_cost_usd) || a.name.localeCompare(b.name);
    if (f.sort === "name_asc") return a.name.localeCompare(b.name);
    return (distinctionScore(b) - distinctionScore(a)) || a.name.localeCompare(b.name);
  });

  return {
    filtered,
    categoryCounts,
    priceOptions,
    guideOptions,
    sourceOptions,
    totalInCity: places.length
  };
}

export function escapeHtml(str = "") {
  return String(str).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[m]));
}

export function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("visible");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.remove("visible"), 2400);
}

/**
 * AtlasLab State Management, Persistence & Bidirectional Cross-Filter Engine
 */

const LS_SHORTLIST = "atlaslab_shortlist_v1";
const LS_ITINERARY = "atlaslab_itinerary_v1";
const LS_CITY = "atlaslab_active_city_v1";

export const PRICE_TIERS = [
  { tier: 1, symbol: "$",    label: "Budget / Free", dotClass: "p1" },
  { tier: 2, symbol: "$$",   label: "Moderate",      dotClass: "p2" },
  { tier: 3, symbol: "$$$",  label: "Upscale",       dotClass: "p3" },
  { tier: 4, symbol: "$$$$", label: "Ultra-Luxury",  dotClass: "p4" }
];

export const GUIDE_TIERS = [
  { id: "3_stars",      label: "3 Michelin Stars", badgeClass: "michelin-star", rank: 100 },
  { id: "2_stars",      label: "2 Michelin Stars", badgeClass: "michelin-star", rank: 92 },
  { id: "1_star",       label: "1 Michelin Star",  badgeClass: "michelin-star", rank: 84 },
  { id: "bib_gourmand", label: "Bib Gourmand",     badgeClass: "bib",           rank: 72 },
  { id: "selected",     label: "Michelin Selected",badgeClass: "michelin-star", rank: 64 },
  { id: "3_keys",       label: "3 Michelin Keys",  badgeClass: "hotel-key",     rank: 98 },
  { id: "2_keys",       label: "2 Michelin Keys",  badgeClass: "hotel-key",     rank: 90 },
  { id: "1_key",        label: "1 Michelin Key",   badgeClass: "hotel-key",     rank: 82 },
  { id: "luxury_guide", label: "Luxury Guide",     badgeClass: "hotel-key",     rank: 76 },
  { id: "unesco",       label: "UNESCO Heritage",  badgeClass: "unesco",        rank: 88 },
  { id: "wikivoyage",   label: "Wikivoyage Pick",  badgeClass: "wikivoyage",    rank: 52 }
];

export const GUIDE_TIER_MAP = Object.fromEntries(GUIDE_TIERS.map((g) => [g.id, g]));

export const TIME_SLOTS = ["Stay", "Morning", "Lunch", "Afternoon", "Dinner", "Evening"];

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
    title: "Curated Grand Tour",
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
  manifest: null,
  cities: [],
  hubMode: "popular",
  activeCitySlug: new URLSearchParams(window.location.search).get("city") || localStorage.getItem(LS_CITY) || "",
  cityCache: new Map(),
  customPlacesByCity: new Map(),
  filters: {
    category: "all",
    priceTier: null,
    guideTier: null,
    query: "",
    sort: "distinction"
  },
  visibleLimit: 24,
  shortlist: readJSON(LS_SHORTLIST, []),
  itinerary: readJSON(LS_ITINERARY, defaultItinerary()),
  pdfTheme: "ocean"
};

// Guarantee itinerary has valid structure
if (!appState.itinerary || !Array.isArray(appState.itinerary.days) || appState.itinerary.days.length === 0) {
  appState.itinerary = defaultItinerary();
}
if (!appState.itinerary.itemMeta) appState.itinerary.itemMeta = {};
if (!appState.itinerary.mobileActiveCol) appState.itinerary.mobileActiveCol = "unassigned";

export function persistShortlist() {
  try {
    localStorage.setItem(LS_SHORTLIST, JSON.stringify(appState.shortlist));
  } catch { /* quota guard */ }
}

export function persistItinerary() {
  try {
    localStorage.setItem(LS_ITINERARY, JSON.stringify(appState.itinerary));
  } catch { /* quota guard */ }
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
  if (!custom.length) return base;
  const map = new Map();
  for (const p of base) map.set(p.id, p);
  for (const p of custom) map.set(p.id, p);
  return Array.from(map.values());
}

export function isShortlisted(placeId) {
  return appState.shortlist.some((p) => p.id === placeId);
}

export function defaultSlotForPlace(place) {
  if (!place) return "Morning";
  if (place.category === "hotel") return "Stay";
  if (place.category === "restaurant") {
    return (Number(place.price_tier) || 2) >= 3 ? "Dinner" : "Lunch";
  }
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
    appState.itinerary.itemMeta[place.id] = {
      slot: defaultSlotForPlace(place),
      note: ""
    };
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
    place.source
  ].join(" ").toLowerCase();
  return hay.includes(q);
}

function applyFilters(places, filters, ignoreDim = null) {
  const q = (filters.query || "").trim().toLowerCase();
  return places.filter((p) => {
    if (q && !matchesSearch(p, q)) return false;
    if (ignoreDim !== "category" && filters.category !== "all" && p.category !== filters.category) return false;
    if (ignoreDim !== "priceTier" && filters.priceTier !== null && Number(p.price_tier) !== Number(filters.priceTier)) return false;
    if (ignoreDim !== "guideTier" && filters.guideTier !== null && p.guide_tier !== filters.guideTier) return false;
    return true;
  });
}

function distinctionScore(p) {
  const meta = GUIDE_TIER_MAP[p.guide_tier];
  return (meta ? meta.rank : 40) * 10 + (p.category === "hotel" ? 2 : p.category === "restaurant" ? 1 : 0);
}

/**
 * Strict Bidirectional Cross-Filter Engine:
 * - Auto-clears incompatible selections when switching dimensions.
 * - Computes live counts for every remaining valid option against all OTHER active filters.
 * - Hides any Price Tier or Guide Tier with 0 matching items.
 */
export function computeCrossFilteredState(places) {
  const f = appState.filters;

  // Step 1: Validate active guideTier against (category + priceTier + query)
  if (f.guideTier !== null) {
    const validForGuide = applyFilters(places, f, "guideTier");
    if (!validForGuide.some((p) => p.guide_tier === f.guideTier)) {
      f.guideTier = null;
    }
  }

  // Step 2: Validate active priceTier against (category + guideTier + query)
  if (f.priceTier !== null) {
    const validForPrice = applyFilters(places, f, "priceTier");
    if (!validForPrice.some((p) => Number(p.price_tier) === Number(f.priceTier))) {
      f.priceTier = null;
    }
  }

  // Step 3: Compute counts for each dimension ignoring only that dimension
  const poolForCat = applyFilters(places, f, "category");
  const categoryCounts = {
    all: poolForCat.length,
    hotel: 0,
    restaurant: 0,
    attraction: 0
  };
  for (const p of poolForCat) {
    if (categoryCounts[p.category] !== undefined) categoryCounts[p.category]++;
  }

  const poolForPrice = applyFilters(places, f, "priceTier");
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
    if (!p.guide_tier) continue;
    guideMap.set(p.guide_tier, (guideMap.get(p.guide_tier) || 0) + 1);
  }
  const guideOptions = GUIDE_TIERS
    .map((gt) => ({ ...gt, count: guideMap.get(gt.id) || 0 }))
    .filter((gt) => gt.count > 0);

  // Also include any unexpected custom guide tiers if present
  for (const [gid, count] of guideMap.entries()) {
    if (!GUIDE_TIER_MAP[gid] && count > 0) {
      guideOptions.push({ id: gid, label: gid.replace(/_/g, " "), badgeClass: "", rank: 40, count });
    }
  }

  // Step 4: Final filtered + sorted list
  const filtered = applyFilters(places, f, null);
  filtered.sort((a, b) => {
    if (f.sort === "price_asc") {
      return (a.price_tier - b.price_tier) || (a.est_cost_usd - b.est_cost_usd) || a.name.localeCompare(b.name);
    }
    if (f.sort === "price_desc") {
      return (b.price_tier - a.price_tier) || (b.est_cost_usd - a.est_cost_usd) || a.name.localeCompare(b.name);
    }
    if (f.sort === "name_asc") {
      return a.name.localeCompare(b.name);
    }
    // Default: Highest Distinction
    return (distinctionScore(b) - distinctionScore(a)) || a.name.localeCompare(b.name);
  });

  return {
    filtered,
    categoryCounts,
    priceOptions,
    guideOptions,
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

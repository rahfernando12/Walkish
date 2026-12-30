/**
 * Walkish State Management, Storage Migration & Strict Bidirectional Cross-Filter Engine
 * Starts with selectedCitySlug = null (Empty 100% 3D Globe Landing).
 */

import { getPlaceSubType, SUBTYPE_FILTERS_BY_CATEGORY, getSubTypeMeta } from "./icons.js";

const LS_SHORTLIST = "walkish_shortlist_v1";
const LS_ITINERARY = "walkish_itinerary_v1";
const LS_ONBOARDED = "walkish_onboarded";
const LS_TRIP_PROFILE = "walkish_trip_profile";

function migrateLegacyStorage() {
  // Automatically migrate prior namespace keys into walkish_* without losing saved trips
  const legacyPrefixes = [
    ["roam", "ly"].join(""),
    ["atlas", "lab"].join("")
  ];
  const targets = [
    ["shortlist_v1", LS_SHORTLIST],
    ["itinerary_v1", LS_ITINERARY],
    ["onboarded", LS_ONBOARDED],
    ["trip_profile", LS_TRIP_PROFILE]
  ];
  try {
    for (const [suffix, newKey] of targets) {
      if (localStorage.getItem(newKey)) continue;
      for (const prefix of legacyPrefixes) {
        const prev = localStorage.getItem(`${prefix}_${suffix}`);
        if (prev) {
          localStorage.setItem(newKey, prev);
          break;
        }
      }
    }
  } catch { /* ignore storage errors */ }
}

migrateLegacyStorage();

export const PRICE_TIERS = [
  { tier: 1, symbol: "$",    label: "Backpacker" },
  { tier: 2, symbol: "$$",   label: "Mid-Range" },
  { tier: 3, symbol: "$$$",  label: "Upscale" },
  { tier: 4, symbol: "$$$$", label: "Luxury" }
];

export const GUIDE_TIERS = [
  { id: "3_stars",             label: "3 Michelin Stars",    rank: 100 },
  { id: "2_stars",             label: "2 Michelin Stars",    rank: 92 },
  { id: "1_star",              label: "1 Michelin Star",     rank: 84 },
  { id: "bib_gourmand",        label: "Bib Gourmand",        rank: 72 },
  { id: "selected",            label: "Michelin Selected",   rank: 64 },
  { id: "3_keys",              label: "3 Michelin Keys",     rank: 98 },
  { id: "2_keys",              label: "2 Michelin Keys",     rank: 90 },
  { id: "1_key",               label: "1 Michelin Key",      rank: 82 },
  { id: "luxury_guide",        label: "Luxury Guide",        rank: 76 },
  { id: "boutique_collection", label: "Boutique Collection", rank: 71 },
  { id: "budget_gem",          label: "Budget Gem",          rank: 65 },
  { id: "hoscar_award",        label: "HOSCAR Winner",       rank: 62 },
  { id: "hostel_pick",         label: "Curated Hostel",      rank: 52 },
  { id: "unesco",              label: "UNESCO Heritage",     rank: 96 },
  { id: "iconic_landmark",     label: "Iconic Landmark",     rank: 91 },
  { id: "top_attraction",      label: "Top Attraction",      rank: 78 },
  { id: "notable_sight",       label: "Notable Sight",       rank: 66 },
  { id: "wikivoyage",          label: "Local Pick",          rank: 58 },
  { id: "curated_activity",    label: "Curated Activity",    rank: 54 },
  { id: "social_discovery",    label: "Social Discovery",    rank: 74 }
];

// Consumer-friendly collection labels for everyday UI surfaces (raw dataset names stay inside Sources modal)
export const SOURCE_LABELS = {
  "michelin-my-maps": "Michelin Guide",
  "pearl":            "Michelin Keys & Luxury",
  "svami":            "Luxury Stays",
  "unesco":           "World Heritage",
  "wikidata":         "Iconic Sights",
  "overture":         "Boutique & Local Picks",
  "wikivoyage":       "Local Picks",
  "nuitee":           "Verified Stays",
  "monid":            "Social Discovery",
  "personal":         "Personal Stop"
};

export function sanitizeConsumerLabel(label) {
  const s = String(label || "").trim();
  if (!s) return "";
  if (/^svami/i.test(s)) return "Luxury Stay";
  if (/^wikivoyage/i.test(s)) return "Local Pick";
  if (/^overture/i.test(s)) return "Local Pick";
  if (/^wikidata/i.test(s)) return "Iconic Sight";
  if (/^pearl/i.test(s)) return "Luxury Guide";
  if (/^monid/i.test(s)) return "Social Discovery";
  return s;
}

export function sanitizeConsumerSummary(place) {
  const raw = String(place?.summary || "").trim();
  const loc = [place?.city, place?.country].filter(Boolean).join(", ");
  if (!raw || /\b(svami|agentic id|overture maps|wikidata|michelin-my-maps|wikivoyage|monid)\b/i.test(raw)) {
    if (place?.category === "hotel") {
      const seg = place.stay_segment === "boutique_design" ? "boutique stay"
        : (place.stay_segment === "budget_gem" ? "design-forward budget stay" : "luxury stay");
      return `Curated ${seg}${loc ? ` in ${loc}` : ""}.`;
    }
    if (place?.category === "restaurant") {
      return `Curated dining pick${loc ? ` in ${loc}` : ""}.`;
    }
    return `Curated sight and local highlight${loc ? ` in ${loc}` : ""}.`;
  }
  return raw;
}

export const GUIDE_TIER_MAP = Object.fromEntries(GUIDE_TIERS.map((g) => [g.id, g]));
const GUIDE_LABEL_TO_ID = Object.fromEntries(GUIDE_TIERS.map((g) => [g.label.toLowerCase(), g.id]));

export const TIME_SLOTS = ["Morning", "Afternoon", "Evening"];
export const MATRIX_SLOTS = ["Morning", "Afternoon", "Evening"];

export function isStayPlace(place) {
  return Boolean(place && (place.category === "hotel" || place.stay_segment || place.customCategory === "stay"));
}

export function normalizeMatrixSlot(slot, place = null) {
  const s = String(slot || "").toLowerCase();
  if (s === "morning") return "Morning";
  if (s === "afternoon" || s === "lunch") return "Afternoon";
  if (s === "evening" || s === "dinner") return "Evening";
  return defaultSlotForPlace(place);
}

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
    title: "Your Trip, On Foot",
    titleCustomized: false,
    startDate: iso(start),
    endDate: iso(end),
    days: [
      { id: "day_1", label: "Day 1", theme: "Old Town & First Impressions", itemIds: [] },
      { id: "day_2", label: "Day 2", theme: "Icons & Neighborhood Walks", itemIds: [] },
      { id: "day_3", label: "Day 3", theme: "Local Gems & Farewell Dinner", itemIds: [] }
    ],
    itemMeta: {},
    stayNights: {},
    railCollapsed: false,
    mobileActiveCol: "all"
  };
}

export const appState = {
  view: "explore",
  selectedCitySlug: null, // Strictly null on default landing -> Empty 100% 3D Globe
  mobileExploreMode: "list",
  mapExpanded: false,
  onboarded: (() => { try { return localStorage.getItem(LS_ONBOARDED) || ""; } catch { return ""; } })(),
  tripProfile: readJSON(LS_TRIP_PROFILE, null),
  activeRegion: "global",
  manifest: null,
  cities: [],
  majorCities: [],
  cityCache: new Map(),
  hostelCache: new Map(),
  hostelCitiesSet: new Set(),
  socialCache: new Map(),
  socialCitiesSet: new Set(),
  socialMetaBySlug: new Map(),
  customPlacesByCity: new Map(),
  filters: {
    category: "social",
    socialSubCategory: "all",
    subType: null,
    priceTiers: [],
    guideTier: null,
    source: null,
    includeHostels: false,
    socialPlatform: null,
    socialSort: "buzz",
    query: "",
    mapBounds: null,
    sort: "distinction"
  },
  visibleLimit: 24,
  shortlist: readJSON(LS_SHORTLIST, []),
  itinerary: readJSON(LS_ITINERARY, defaultItinerary()),
  sharedView: null, // Populated in-memory when opened via #trip=... (read-only)
  pdfTheme: "pine"
};

if (!appState.itinerary || !Array.isArray(appState.itinerary.days) || appState.itinerary.days.length === 0) {
  appState.itinerary = defaultItinerary();
}
if (!appState.itinerary.itemMeta) appState.itinerary.itemMeta = {};
if (!appState.itinerary.stayNights) appState.itinerary.stayNights = {};
if (!appState.itinerary.mobileActiveCol) appState.itinerary.mobileActiveCol = "all";
const LEGACY_DEFAULT_TITLES = [
  "My Walkish " + "Journey",
  "My " + ["Roam", "ly"].join("") + " Journey"
];
if (LEGACY_DEFAULT_TITLES.includes(appState.itinerary.title)) {
  appState.itinerary.title = "Your Trip, On Foot";
  appState.itinerary.titleCustomized = false;
}

export function getDynamicDefaultTitle() {
  const cities = Array.from(
    new Set(
      appState.shortlist
        .map((p) => String(p.city || "").trim())
        .filter((c) => c && c.toLowerCase() !== "custom")
    )
  );
  if (cities.length === 1) return `${cities[0]}, On Foot`;
  const activeMeta = getActiveCityMeta();
  if (!cities.length && activeMeta && activeMeta.name) return `${activeMeta.name}, On Foot`;
  return "Your Trip, On Foot";
}

export function refreshAutoTripTitle() {
  if (!appState.itinerary.titleCustomized) {
    appState.itinerary.title = getDynamicDefaultTitle();
  }
}

export function getShortlistedStays() {
  return appState.shortlist.filter((p) => isStayPlace(p));
}

export function getShortlistedActivities() {
  return appState.shortlist.filter((p) => !isStayPlace(p));
}

export function syncStayNightsDefaults(forceRebalance = false) {
  const stays = getShortlistedStays();
  const totalTripNights = Math.max(1, (appState.itinerary.days?.length || 1) - 1);
  if (!appState.itinerary.stayNights) appState.itinerary.stayNights = {};

  // Clean out removed stay IDs
  const validIds = new Set(stays.map((s) => s.id));
  for (const k of Object.keys(appState.itinerary.stayNights)) {
    if (!validIds.has(k)) delete appState.itinerary.stayNights[k];
  }

  // Remove any stay IDs that might have been placed into day.itemIds previously
  for (const day of appState.itinerary.days || []) {
    day.itemIds = day.itemIds.filter((id) => !validIds.has(id));
  }

  if (!stays.length) return;

  const missingAny = stays.some((s) => !Number.isFinite(Number(appState.itinerary.stayNights[s.id])) || appState.itinerary.stayNights[s.id] < 1);
  if (forceRebalance || missingAny) {
    const base = Math.max(1, Math.floor(totalTripNights / stays.length));
    let rem = Math.max(0, totalTripNights - base * stays.length);
    stays.forEach((s) => {
      if (forceRebalance || !appState.itinerary.stayNights[s.id]) {
        const extra = rem > 0 ? 1 : 0;
        if (rem > 0) rem--;
        appState.itinerary.stayNights[s.id] = Math.max(1, base + extra);
      }
    });
  }
}

export function getStayNights(stayId) {
  syncStayNightsDefaults(false);
  return Math.max(1, Number(appState.itinerary.stayNights?.[stayId] || 1));
}

export function setStayNights(stayId, nights) {
  if (!appState.itinerary.stayNights) appState.itinerary.stayNights = {};
  appState.itinerary.stayNights[stayId] = Math.max(1, Math.min(30, Number(nights || 1)));
  persistItinerary();
}

export function persistShortlist() {
  try { localStorage.setItem(LS_SHORTLIST, JSON.stringify(appState.shortlist)); } catch { /* ignore */ }
}

export function persistItinerary() {
  try { localStorage.setItem(LS_ITINERARY, JSON.stringify(appState.itinerary)); } catch { /* ignore */ }
}

export function snapshotWalklistState() {
  return {
    shortlist: JSON.parse(JSON.stringify(appState.shortlist || [])),
    itinerary: JSON.parse(JSON.stringify(appState.itinerary || defaultItinerary())),
    selectedCitySlug: appState.selectedCitySlug || null
  };
}

export function restoreWalklistState(snapshot) {
  if (!snapshot) return;
  appState.shortlist = JSON.parse(JSON.stringify(snapshot.shortlist || []));
  appState.itinerary = JSON.parse(JSON.stringify(snapshot.itinerary || defaultItinerary()));
  syncStayNightsDefaults(false);
  persistShortlist();
  persistItinerary();
}

export function clearWalklist({ clearSelectedCity = false } = {}) {
  appState.shortlist = [];
  appState.itinerary = defaultItinerary();

  // Respect user's onboarding trip length if set, otherwise 3 empty days
  const profileDays = Number(appState.tripProfile?.days || 0);
  if (profileDays >= 2) {
    syncItineraryDaysToProfile(profileDays);
  }

  if (clearSelectedCity) {
    setSelectedCitySlug(null);
  }

  appState.itinerary.titleCustomized = false;
  refreshAutoTripTitle();
  persistShortlist();
  persistItinerary();
}

export function saveOnboardedStatus(status) {
  appState.onboarded = status;
  try { localStorage.setItem(LS_ONBOARDED, status); } catch { /* ignore */ }
}

export function saveTripProfile(profile) {
  appState.tripProfile = profile || null;
  try {
    if (profile) localStorage.setItem(LS_TRIP_PROFILE, JSON.stringify(profile));
    else localStorage.removeItem(LS_TRIP_PROFILE);
  } catch { /* ignore */ }
}

export function getSoftBudgetTiersForProfile(profile) {
  if (!profile) return [];
  if (profile.budget === "backpacker") return [1];
  if (profile.budget === "mid_range") return [2];
  if (profile.budget === "luxury") return [3, 4];
  return [];
}

export function shouldIncludeHostels() {
  return appState.tripProfile?.budget === "backpacker" || Boolean(appState.filters.includeHostels);
}

export function syncItineraryDaysToProfile(targetDays) {
  const count = Math.max(2, Math.min(14, Number(targetDays || 3)));
  const current = appState.itinerary.days || [];
  const defaultThemes = [
    "Arrival & Neighborhood Stroll",
    "Icons & Signature Dining",
    "Local Markets & Hidden Gems",
    "Cultural Deep Dive",
    "Parks, Views & Tasting Menu",
    "Day Trip & Waterfront",
    "Slow Morning & Farewell Dinner",
    "Design District & Galleries",
    "Culinary Trail & Evening Drinks",
    "Final Walks & Souvenirs"
  ];

  // Expand up to target count
  while (current.length < count) {
    const idx = current.length;
    current.push({
      id: `day_${idx + 1}`,
      label: `Day ${idx + 1}`,
      theme: defaultThemes[idx % defaultThemes.length],
      itemIds: []
    });
  }

  // Only trim trailing EMPTY days if shrinking (never drop scheduled stops)
  while (current.length > count && current[current.length - 1].itemIds.length === 0) {
    current.pop();
  }

  appState.itinerary.days = current;
  syncStayNightsDefaults(true);
  persistItinerary();
}

export function setSelectedCitySlug(slug) {
  appState.selectedCitySlug = slug || null;
  try {
    const url = new URL(window.location.href);
    if (slug) url.searchParams.set("city", slug);
    else url.searchParams.delete("city");
    window.history.replaceState({}, "", url.toString());
  } catch { /* ignore */ }
}

export function getActiveCityMeta() {
  if (!appState.selectedCitySlug) return null;
  return appState.majorCities.find((c) => c.slug === appState.selectedCitySlug)
    || appState.cities.find((c) => c.slug === appState.selectedCitySlug)
    || null;
}

export function getActiveCityPlaces() {
  const slug = appState.selectedCitySlug;
  if (!slug) return [];
  const base = appState.cityCache.get(slug) || [];
  const custom = appState.customPlacesByCity.get(slug) || [];
  const hostels = shouldIncludeHostels() ? (appState.hostelCache.get(slug) || []) : [];
  const socials = appState.socialCache.get(slug) || [];

  const socialByMatchedId = new Map();
  for (const s of socials) {
    if (s && s.matched_place_id && s.social) {
      socialByMatchedId.set(s.matched_place_id, s.social);
    }
  }

  const map = new Map();
  for (const p of base) {
    if (p && p.visibility !== "staged") {
      const attachedSocial = socialByMatchedId.get(p.id);
      if (attachedSocial && !p.social) {
        map.set(p.id, { ...p, social: attachedSocial, buzz_score: attachedSocial.buzz_score });
      } else {
        map.set(p.id, p);
      }
    }
  }
  for (const p of custom) {
    if (p && p.visibility !== "staged") map.set(p.id, p);
  }
  if (hostels.length) {
    for (const h of hostels) {
      if (h && !map.has(h.id)) map.set(h.id, h);
    }
  }
  return Array.from(map.values());
}

export const SOCIAL_SUBCATEGORIES = [
  { id: "all",          label: "All" },
  { id: "restaurants",  label: "Restaurants" },
  { id: "cafes",        label: "Cafes & Bakeries" },
  { id: "things_to_do", label: "Things to Do" },
  { id: "bars",         label: "Bars & Nightlife" },
  { id: "stays",        label: "Trending Stays" }
];

export function getBuzzTier(score) {
  const n = Number(score || 0);
  if (n >= 90) {
    return { id: "hot", label: "Hot", className: "buzz-tier-hot", bg: "#EF4444", ink: "#FFFFFF" };
  }
  if (n >= 70) {
    return { id: "fairly_hot", label: "Fairly Hot", className: "buzz-tier-warm", bg: "#F97316", ink: "#FFFFFF" };
  }
  if (n >= 50) {
    return { id: "rising", label: "Rising", className: "buzz-tier-mid", bg: "#FACC15", ink: "#111827" };
  }
  return { id: "emerging", label: "Emerging", className: "buzz-tier-cool", bg: "#3B82F6", ink: "#FFFFFF" };
}

export function getSocialSubCategory(place) {
  if (!place) return "things_to_do";
  const explicitSubCat = String(place.sub_category || "").toLowerCase();
  if (explicitSubCat === "restaurants") return "restaurants";
  if (explicitSubCat === "cafes") return "cafes";
  if (explicitSubCat === "things_to_do") return "things_to_do";
  if (explicitSubCat === "nightlife" || explicitSubCat === "bars") return "bars";
  if (explicitSubCat === "stays") return "stays";

  const cat = String(place.social_category || place.category || "").toLowerCase();
  const sub = String(place.subtype || getPlaceSubType(place) || "").toLowerCase();

  if (cat === "stay" || cat === "hotel" || /luxury_stay|boutique_stay|budget_stay|hostel_stay|luxury|boutique|budget|hostel/.test(sub)) {
    return "stays";
  }
  if (cat === "sight" || cat === "attraction" || /museum|landmark|heritage|temple|park|garden|viewpoint|market|historic/.test(sub)) {
    return "things_to_do";
  }
  if (/bar|cocktail|rooftop|wine|izakaya|pub|nightlife|speakeasy/.test(sub)) {
    return "bars";
  }
  if (/cafe|bakery|coffee|dessert|matcha|pastry|patisserie/.test(sub)) {
    return "cafes";
  }
  return "restaurants";
}

export function getActiveCitySocialPlaces() {
  const slug = appState.selectedCitySlug;
  if (!slug) return [];
  return appState.socialCache.get(slug) || [];
}

export function computeSocialFilteredState(socialPlaces) {
  const f = appState.filters;
  const q = (f.query || "").trim().toLowerCase();
  const activePrices = Array.isArray(f.priceTiers) ? f.priceTiers : [];
  const activeSubCat = f.socialSubCategory || "all";
  const bounds = f.mapBounds;

  const baseMatches = (p, ignoreDim = null) => {
    if (bounds) {
      if (p.approx_location || p.coord_outlier) return false;
      const lon = Number(p.lon);
      const lat = Number(p.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
      if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) return false;
    }
    if (q) {
      const hay = [
        p.name,
        p.neighborhood,
        p.subtype,
        p.cuisine_or_type,
        p.social?.viral_hook,
        ...(p.social?.platforms || [])
      ].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (ignoreDim !== "subCategory" && activeSubCat !== "all" && getSocialSubCategory(p) !== activeSubCat) return false;
    if (ignoreDim !== "priceTiers" && activePrices.length > 0 && !activePrices.includes(Number(p.price_tier))) return false;
    if (ignoreDim !== "platform" && f.socialPlatform && !(p.social?.platforms || []).includes(f.socialPlatform)) return false;
    return true;
  };

  // Prune zero-count priceTiers cleanly
  if (activePrices.length > 0) {
    const pool = socialPlaces.filter((p) => baseMatches(p, "priceTiers"));
    const avail = new Set(pool.map((p) => Number(p.price_tier)));
    f.priceTiers = f.priceTiers.filter((t) => avail.has(t));
  }

  // Bidirectional Sub-Category Counts
  const subCatPool = socialPlaces.filter((p) => baseMatches(p, "subCategory"));
  const subCategoryCounts = {
    all: subCatPool.length,
    restaurants: 0,
    cafes: 0,
    things_to_do: 0,
    bars: 0,
    stays: 0
  };
  for (const p of subCatPool) {
    const sc = getSocialSubCategory(p);
    if (subCategoryCounts[sc] !== undefined) subCategoryCounts[sc]++;
  }

  // Bidirectional Price Counts
  const pricePool = socialPlaces.filter((p) => baseMatches(p, "priceTiers"));
  const priceMap = new Map();
  for (const p of pricePool) {
    const t = Number(p.price_tier) || 2;
    priceMap.set(t, (priceMap.get(t) || 0) + 1);
  }
  const priceOptions = PRICE_TIERS
    .filter((pt) => (priceMap.get(pt.tier) || 0) > 0)
    .map((pt) => ({ ...pt, count: priceMap.get(pt.tier) }));

  // Bidirectional Platform Counts (TikTok, Instagram, YouTube — Reddit hidden in MVP)
  const platPool = socialPlaces.filter((p) => baseMatches(p, "platform"));
  const platformCounts = { all: platPool.length, tiktok: 0, instagram: 0, youtube: 0 };
  for (const p of platPool) {
    for (const pl of p.social?.platforms || []) {
      if (platformCounts[pl] !== undefined) platformCounts[pl]++;
    }
  }

  const filtered = socialPlaces.filter((p) => baseMatches(p, null));
  filtered.sort((a, b) => {
    const sa = a.social || {};
    const sb = b.social || {};
    if (f.socialSort === "views") {
      return ((sb.total_views || 0) - (sa.total_views || 0)) || ((sb.buzz_score || 0) - (sa.buzz_score || 0));
    }
    if (f.socialSort === "creators") {
      const cA = (sa.creator_count || 0) * 10 + (sa.video_count || 0);
      const cB = (sb.creator_count || 0) * 10 + (sb.video_count || 0);
      return (cB - cA) || ((sb.buzz_score || 0) - (sa.buzz_score || 0));
    }
    if (f.socialSort === "price_asc") {
      return (Number(a.price_tier || 2) - Number(b.price_tier || 2)) || ((sb.buzz_score || 0) - (sa.buzz_score || 0));
    }
    return ((sb.buzz_score || 0) - (sa.buzz_score || 0)) || ((sb.total_views || 0) - (sa.total_views || 0)) || a.name.localeCompare(b.name);
  });

  return {
    filtered,
    subCategoryCounts,
    platformCounts,
    priceOptions,
    totalSocial: socialPlaces.length
  };
}

export function isShortlisted(placeId) {
  return appState.shortlist.some((p) => p.id === placeId);
}

export function defaultSlotForPlace(place) {
  if (!place) return "Morning";
  if (isStayPlace(place)) return "Stay";
  const text = `${place.cuisine_or_type || ""} ${place.name || ""}`.toLowerCase();
  if (place.category === "restaurant") {
    if (/cafe|café|coffee|bakery|brunch|patisserie/.test(text)) return "Morning";
    if ((Number(place.price_tier) || 2) >= 3 || /bar|wine|izakaya|cocktail|fine dining|tasting|omakase/.test(text)) {
      return "Evening";
    }
    return "Afternoon";
  }
  if (/market|museum|gallery|shopping|spa|onsen/.test(text)) return "Afternoon";
  if (/night|rooftop|bar|theatre|theater|opera|concert/.test(text)) return "Evening";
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
    if (appState.itinerary.stayNights) delete appState.itinerary.stayNights[place.id];
    syncStayNightsDefaults(false);
    refreshAutoTripTitle();
    persistShortlist();
    persistItinerary();
    return false;
  } else {
    appState.shortlist.push(place);
    appState.itinerary.itemMeta[place.id] = { slot: defaultSlotForPlace(place), note: "" };
    if (isStayPlace(place)) {
      syncStayNightsDefaults(true);
    }
    refreshAutoTripTitle();
    persistShortlist();
    persistItinerary();
    return true;
  }
}

export function addCustomStopToWalklist({
  name,
  customCategory,
  customMedallionId,
  category,
  costUsd = 0,
  locationText = "",
  lat = null,
  lon = null,
  note = "",
  targetDayId = "unassigned",
  targetSlot = "Morning",
  nights = null
}) {
  const activeMeta = getActiveCityMeta();
  const inferredCity = activeMeta?.name || appState.shortlist.find((p) => p.city)?.city || "Custom";
  const inferredCountry = activeMeta?.country || appState.shortlist.find((p) => p.country)?.country || "";
  const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const cost = Math.max(0, Number(costUsd) || 0);
  const priceTier = cost >= 280 ? 4 : (cost >= 140 ? 3 : (cost >= 45 ? 2 : 1));
  const priceLabel = cost > 0 ? `$${Math.round(cost)}` : "Free";
  const hasGeo = Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));

  const place = {
    id,
    name: String(name || "").trim(),
    city_slug: activeMeta?.slug || "custom",
    city: inferredCity,
    country: inferredCountry,
    category: category || "attraction",
    isCustom: true,
    customCategory,
    customMedallionId,
    guide_tier: "personal",
    guide_label: "Personal",
    source: "personal",
    sources: ["personal"],
    badges: ["Personal"],
    price_tier: priceTier,
    price_label: priceLabel,
    est_cost_usd: cost,
    cuisine_or_type: locationText || "Personal Stop",
    lat: hasGeo ? Number(lat) : null,
    lon: hasGeo ? Number(lon) : null,
    approx_location: !hasGeo,
    address: locationText || inferredCity,
    summary: note || `Personal stop added to Walklist.`
  };

  appState.shortlist.push(place);

  if (customCategory === "stay" || category === "hotel") {
    appState.itinerary.itemMeta[id] = { slot: "Stay", note: note || "" };
    if (nights && Number(nights) >= 1) {
      appState.itinerary.stayNights[id] = Math.max(1, Math.min(30, Number(nights)));
    } else {
      syncStayNightsDefaults(true);
    }
  } else {
    const slot = normalizeMatrixSlot(targetSlot, place);
    appState.itinerary.itemMeta[id] = { slot, note: note || "" };
    if (targetDayId && targetDayId !== "unassigned") {
      const day = appState.itinerary.days.find((d) => d.id === targetDayId);
      if (day) day.itemIds.push(id);
    }
  }

  refreshAutoTripTitle();
  persistShortlist();
  persistItinerary();
  return place;
}

export function getShortlistPlaceById(id) {
  return appState.shortlist.find((p) => p.id === id) || null;
}

export function getUnassignedItemIds() {
  const assigned = new Set();
  for (const day of appState.itinerary.days) {
    for (const id of day.itemIds) assigned.add(id);
  }
  return appState.shortlist
    .filter((p) => !isStayPlace(p))
    .map((p) => p.id)
    .filter((id) => !assigned.has(id));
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
      if (p.approx_location || p.coord_outlier) return false;
      const lon = Number(p.lon);
      const lat = Number(p.lat);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
      if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) return false;
    }
    if (q && !matchesSearch(p, q)) return false;
    if (ignoreDim !== "category" && filters.category !== "all" && p.category !== filters.category) return false;
    if (ignoreDim !== "subType" && filters.subType !== null && filters.category !== "all") {
      if (getPlaceSubType(p) !== filters.subType) return false;
    }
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

export function computeCrossFilteredState(places) {
  const f = appState.filters;

  // Clear subType when back on Overview or incompatible with current category
  if (f.category === "all") {
    f.subType = null;
  } else if (f.subType !== null) {
    const allowed = SUBTYPE_FILTERS_BY_CATEGORY[f.category] || [];
    const pool = applyFilters(places, f, "subType");
    if (!allowed.includes(f.subType) || !pool.some((p) => getPlaceSubType(p) === f.subType)) {
      f.subType = null;
    }
  }

  // Validate guideTier against other dimensions
  if (f.guideTier !== null) {
    const pool = applyFilters(places, f, "guideTier");
    if (!pool.some((p) => getPlaceGuideTierIds(p).includes(f.guideTier))) {
      f.guideTier = null;
    }
  }

  // Validate source against other dimensions
  if (f.source !== null) {
    const pool = applyFilters(places, f, "source");
    if (!pool.some((p) => getPlaceSources(p).includes(f.source))) {
      f.source = null;
    }
  }

  // Prune zero-count priceTiers
  if (Array.isArray(f.priceTiers) && f.priceTiers.length > 0) {
    const pool = applyFilters(places, f, "priceTiers");
    const avail = new Set(pool.map((p) => Number(p.price_tier)));
    f.priceTiers = f.priceTiers.filter((t) => avail.has(t));
  }

  // Category counts
  const catPool = applyFilters(places, f, "category");
  const categoryCounts = { all: catPool.length, hotel: 0, restaurant: 0, attraction: 0 };
  for (const p of catPool) {
    if (categoryCounts[p.category] !== undefined) categoryCounts[p.category]++;
  }

  // Sub-type options for active category drill-down
  let subTypeOptions = [];
  if (f.category !== "all") {
    const stPool = applyFilters(places, f, "subType");
    const stMap = new Map();
    for (const p of stPool) {
      const st = getPlaceSubType(p);
      stMap.set(st, (stMap.get(st) || 0) + 1);
    }
    const ordered = SUBTYPE_FILTERS_BY_CATEGORY[f.category] || [];
    subTypeOptions = ordered
      .filter((id) => (stMap.get(id) || 0) > 0)
      .map((id) => ({ id, label: getSubTypeMeta(id).label, count: stMap.get(id) }));
  }

  // Price tier options
  const pricePool = applyFilters(places, f, "priceTiers");
  const priceMap = new Map();
  for (const p of pricePool) {
    const t = Number(p.price_tier) || 2;
    priceMap.set(t, (priceMap.get(t) || 0) + 1);
  }
  const priceOptions = PRICE_TIERS
    .filter((pt) => (priceMap.get(pt.tier) || 0) > 0)
    .map((pt) => ({ ...pt, count: priceMap.get(pt.tier) }));

  // Guide tier options (strictly hides zero-count & cross-category tiers)
  const guidePool = applyFilters(places, f, "guideTier");
  const guideMap = new Map();
  for (const p of guidePool) {
    for (const tid of getPlaceGuideTierIds(p)) {
      guideMap.set(tid, (guideMap.get(tid) || 0) + 1);
    }
  }
  const guideOptions = GUIDE_TIERS
    .filter((gt) => (guideMap.get(gt.id) || 0) > 0)
    .map((gt) => ({ ...gt, count: guideMap.get(gt.id) }));

  // Source options
  const srcPool = applyFilters(places, f, "source");
  const srcMap = new Map();
  for (const p of srcPool) {
    for (const sid of getPlaceSources(p)) {
      srcMap.set(sid, (srcMap.get(sid) || 0) + 1);
    }
  }
  const sourceOptions = Array.from(srcMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id, count]) => ({ id, label: SOURCE_LABELS[id] || id, count }));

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
    subTypeOptions,
    priceOptions,
    guideOptions,
    sourceOptions,
    totalInCity: places.length
  };
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let toastTimer = null;
export function showToast(msg, { duration = 2600, actionLabel = null, onAction = null } = {}) {
  const el = document.getElementById("toast");
  if (!el) return;
  if (toastTimer) clearTimeout(toastTimer);

  if (actionLabel && typeof onAction === "function") {
    el.classList.add("has-action");
    el.innerHTML = `<span class="toast-msg">${escapeHtml(msg)}</span><button class="toast-action-btn" type="button">${escapeHtml(actionLabel)}</button>`;
    const btn = el.querySelector(".toast-action-btn");
    btn?.addEventListener("click", () => {
      if (toastTimer) clearTimeout(toastTimer);
      el.classList.remove("visible", "has-action");
      onAction();
    }, { once: true });
  } else {
    el.classList.remove("has-action");
    el.textContent = msg;
  }

  el.classList.add("visible");
  toastTimer = setTimeout(() => {
    el.classList.remove("visible", "has-action");
  }, duration);
}

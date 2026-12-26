/**
 * Walkish Data Loader — Lazy Per-City JSON Fetcher + Live In-Browser CSV Override
 */

import { appState } from "./state.js";

export async function loadManifest() {
  try {
    const res = await fetch("./data/manifest.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    appState.manifest = await res.json();
    return appState.manifest;
  } catch (err) {
    console.warn("[Walkish] manifest.json load failed:", err);
    return null;
  }
}

export async function loadCitiesIndex() {
  const res = await fetch("./data/cities_index.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(`Failed to load cities_index.json (HTTP ${res.status})`);
  const cities = await res.json();
  appState.cities = Array.isArray(cities) ? cities : [];
  return appState.cities;
}

export async function loadCityPlaces(slug) {
  if (!slug) return [];
  if (appState.cityCache.has(slug)) {
    return appState.cityCache.get(slug);
  }
  const res = await fetch(`./data/cities/${encodeURIComponent(slug)}.json`, { cache: "no-cache" });
  if (!res.ok) {
    console.warn(`[Walkish] Could not load city file for ${slug}: HTTP ${res.status}`);
    appState.cityCache.set(slug, []);
    return [];
  }
  const data = await res.json();
  const list = Array.isArray(data) ? data : [];
  appState.cityCache.set(slug, list);
  return list;
}

export async function loadHostelsIndex() {
  try {
    const res = await fetch("./data/hostels/index.json", { cache: "no-cache" });
    if (!res.ok) return new Set();
    const rows = await res.json();
    const set = new Set((Array.isArray(rows) ? rows : []).map((r) => r.slug).filter(Boolean));
    appState.hostelCitiesSet = set;
    return set;
  } catch {
    return new Set();
  }
}

export async function loadCityHostels(slug) {
  if (!slug) return [];
  if (appState.hostelCache.has(slug)) {
    return appState.hostelCache.get(slug);
  }
  if (appState.hostelCitiesSet.size > 0 && !appState.hostelCitiesSet.has(slug)) {
    appState.hostelCache.set(slug, []);
    return [];
  }
  try {
    const res = await fetch(`./data/hostels/${encodeURIComponent(slug)}.json`, { cache: "no-cache" });
    if (!res.ok) {
      appState.hostelCache.set(slug, []);
      return [];
    }
    const data = await res.json();
    const list = Array.isArray(data) ? data : [];
    appState.hostelCache.set(slug, list);
    return list;
  } catch {
    appState.hostelCache.set(slug, []);
    return [];
  }
}

/**
 * RFC-4180 CSV parser supporting quoted fields, embedded commas, and newlines.
 */
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    if (row.some((v) => v.trim() !== "")) rows.push(row);
  }
  return rows;
}

function slugify(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

function mapMichelinAward(awardRaw) {
  const s = String(awardRaw || "").toLowerCase();
  if (s.includes("3 star")) return { tier: "3_stars", label: "3 Michelin Stars", stars: 3 };
  if (s.includes("2 star")) return { tier: "2_stars", label: "2 Michelin Stars", stars: 2 };
  if (s.includes("1 star")) return { tier: "1_star",  label: "1 Michelin Star",  stars: 1 };
  if (s.includes("bib"))    return { tier: "bib_gourmand", label: "Bib Gourmand", stars: 0 };
  return { tier: "selected", label: "Michelin Selected", stars: 0 };
}

function mapPriceTier(priceRaw, guideTier) {
  const count = (String(priceRaw || "").match(/[$€£¥₩฿₫₺₹CHF]/g) || []).length;
  let tier = count >= 4 ? 4 : count === 3 ? 3 : count === 2 ? 2 : count === 1 ? 1 : 0;
  if (!tier) {
    if (guideTier === "3_stars") tier = 4;
    else if (guideTier === "2_stars") tier = 4;
    else if (guideTier === "1_star") tier = 3;
    else if (guideTier === "bib_gourmand") tier = 2;
    else tier = 2;
  }
  const labels = { 1: "$", 2: "$$", 3: "$$$", 4: "$$$$" };
  const costs  = { 1: 35, 2: 75, 3: 165, 4: 340 };
  return { price_tier: tier, price_label: labels[tier], est_cost_usd: costs[tier] };
}

/**
 * Parses a drag-and-dropped local michelin_my_maps.csv and merges into live in-browser state.
 */
export function mergeCustomMichelinCsv(csvText) {
  const rows = parseCsvRows(csvText.replace(/^\uFEFF/, ""));
  if (rows.length < 2) {
    throw new Error("CSV appears empty or missing header row.");
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (names) => {
    for (const n of names) {
      const i = headers.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };

  const nameI = idx(["name", "restaurant"]);
  const locI = idx(["location", "city"]);
  const addrI = idx(["address"]);
  const priceI = idx(["price"]);
  const cuisineI = idx(["cuisine"]);
  const latI = idx(["latitude", "lat"]);
  const lonI = idx(["longitude", "lon", "long"]);
  const urlI = idx(["url", "websiteurl"]);
  const awardI = idx(["award"]);
  const descI = idx(["description", "summary"]);

  if (nameI < 0 || locI < 0) {
    throw new Error("CSV must include at least 'Name' and 'Location' columns.");
  }

  const cityLookup = new Map(appState.cities.map((c) => [c.slug, c]));
  let importedCount = 0;
  let affectedCities = new Set();

  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const name = (cols[nameI] || "").trim();
    const loc = (cols[locI] || "").trim();
    if (!name || !loc) continue;

    const parts = loc.split(",").map((p) => p.trim()).filter(Boolean);
    const cityName = parts[0] || loc;
    const country = parts[parts.length - 1] || "Unknown";
    const citySlug = slugify(cityName);

    const lat = latI >= 0 ? parseFloat(cols[latI]) : NaN;
    const lon = lonI >= 0 ? parseFloat(cols[lonI]) : NaN;
    const award = mapMichelinAward(awardI >= 0 ? cols[awardI] : "");
    const price = mapPriceTier(priceI >= 0 ? cols[priceI] : "", award.tier);
    const cuisine = (cuisineI >= 0 ? cols[cuisineI] : "").trim() || "Fine Dining";

    const item = {
      id: `csv-${citySlug}-${slugify(name)}-${r}`,
      name,
      city_slug: citySlug,
      city: cityName,
      country,
      category: "restaurant",
      guide_tier: award.tier,
      guide_label: award.label,
      source: "michelin-my-maps",
      price_tier: price.price_tier,
      price_label: price.price_label,
      est_cost_usd: price.est_cost_usd,
      cuisine_or_type: cuisine,
      lat: Number.isFinite(lat) ? lat : (cityLookup.get(citySlug)?.lat || 0),
      lon: Number.isFinite(lon) ? lon : (cityLookup.get(citySlug)?.lon || 0),
      address: (addrI >= 0 ? cols[addrI] : "").trim() || loc,
      summary: (descI >= 0 ? cols[descI] : "").trim() || `${award.label} · ${cuisine} in ${cityName}.`,
      url: (urlI >= 0 ? cols[urlI] : "").trim()
    };

    if (!appState.customPlacesByCity.has(citySlug)) {
      appState.customPlacesByCity.set(citySlug, []);
    }
    appState.customPlacesByCity.get(citySlug).push(item);

    if (!cityLookup.has(citySlug) && Number.isFinite(lat) && Number.isFinite(lon)) {
      const newCity = {
        slug: citySlug,
        name: cityName,
        country,
        lat,
        lon,
        counts: { hotels: 0, restaurants: 0, attractions: 0, stars_total: 0, keys_total: 0, unesco_total: 0 },
        volume_score: 0,
        is_popular: false
      };
      appState.cities.push(newCity);
      cityLookup.set(citySlug, newCity);
    }

    const cityObj = cityLookup.get(citySlug);
    if (cityObj) {
      cityObj.counts.restaurants = (cityObj.counts.restaurants || 0) + 1;
      cityObj.counts.stars_total = (cityObj.counts.stars_total || 0) + award.stars;
      cityObj.volume_score = (cityObj.counts.restaurants || 0) + (cityObj.counts.attractions || 0);
    }

    importedCount++;
    affectedCities.add(citySlug);
  }

  return { importedCount, cityCount: affectedCities.size };
}

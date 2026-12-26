/**
 * Walkish — Zero-Backend Shareable Trip Links (#trip=...)
 * - Compresses Walklist payload with browser CompressionStream('deflate-raw') + base64url
 * - Graceful uncompressed base64url fallback when CompressionStream is unavailable
 * - Rehydrates catalog, Social Buzz, hostel, and custom stops cleanly into a read-only view
 * - Supports local sessionStorage reactions ("Must Do" / "Maybe") & 1-click "Duplicate & Edit in Walkish"
 */

import {
  appState,
  MATRIX_SLOTS,
  isStayPlace,
  normalizeMatrixSlot,
  getShortlistedStays,
  getStayNights,
  getShortlistPlaceById,
  syncStayNightsDefaults,
  persistShortlist,
  persistItinerary,
  showToast
} from "./state.js";

const SS_REACTIONS_KEY = "walkish_shared_reactions_v1";
const MAX_SAFE_HASH_LEN = 6000;

function bytesToBase64Url(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64) {
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function compressString(str) {
  const rawBytes = new TextEncoder().encode(str);
  if (typeof CompressionStream === "function") {
    try {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return "z." + bytesToBase64Url(new Uint8Array(buf));
    } catch { /* fall through to uncompressed base64url */ }
  }
  return "u." + bytesToBase64Url(rawBytes);
}

async function decompressString(encoded) {
  if (!encoded || encoded.length < 3) return null;
  const mode = encoded.slice(0, 2);
  const body = encoded.slice(2);
  const bytes = base64UrlToBytes(body);
  if (mode === "z." && typeof DecompressionStream === "function") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder().decode(buf);
  }
  if (mode === "u.") {
    return new TextDecoder().decode(bytes);
  }
  // Legacy raw base64url without prefix
  return new TextDecoder().decode(base64UrlToBytes(encoded));
}

function compactPlaceSnapshot(place, trimNotes = false) {
  const obj = {
    id: place.id,
    n: place.name,
    cs: place.city_slug || "custom",
    ci: place.city || "",
    co: place.country || "",
    cat: place.category || "attraction",
    cc: place.customCategory || "",
    cm: place.customMedallionId || "",
    sub: place.subtype || "",
    gl: place.guide_label || (place.isCustom ? "Personal" : "Curated Pick"),
    pt: Number(place.price_tier || 2),
    pl: place.price_label || "$$",
    usd: Math.round(Number(place.est_cost_usd || 0)),
    ct: place.cuisine_or_type || "",
    la: Number.isFinite(Number(place.lat)) ? Number(Number(place.lat).toFixed(5)) : null,
    lo: Number.isFinite(Number(place.lon)) ? Number(Number(place.lon).toFixed(5)) : null,
    ax: Boolean(place.approx_location),
    ic: Boolean(place.isCustom)
  };
  if (!trimNotes && place.address) obj.ad = String(place.address).slice(0, 80);
  if (!trimNotes && place.url) obj.u = String(place.url).slice(0, 140);
  if (!trimNotes && place.social?.buzz_score) {
    obj.bz = Math.round(place.social.buzz_score);
  }
  return obj;
}

function expandCompactPlace(c) {
  const hasGeo = c.la !== null && c.lo !== null && Number.isFinite(Number(c.la)) && Number.isFinite(Number(c.lo));
  const place = {
    id: c.id,
    name: c.n || "Saved Stop",
    city_slug: c.cs || "custom",
    city: c.ci || "Custom",
    country: c.co || "",
    category: c.cat || "attraction",
    isCustom: Boolean(c.ic),
    customCategory: c.cc || undefined,
    customMedallionId: c.cm || undefined,
    subtype: c.sub || "",
    guide_tier: c.ic ? "personal" : "curated",
    guide_label: c.gl || (c.ic ? "Personal" : "Curated Pick"),
    source: c.ic ? "personal" : "shared",
    sources: [c.ic ? "personal" : "shared"],
    badges: [c.gl || "Shared"],
    price_tier: Number(c.pt || 2),
    price_label: c.pl || "$$",
    est_cost_usd: Number(c.usd || 0),
    cuisine_or_type: c.ct || (c.ic ? "Personal Stop" : "Curated Pick"),
    lat: hasGeo ? Number(c.la) : null,
    lon: hasGeo ? Number(c.lo) : null,
    approx_location: Boolean(c.ax) || !hasGeo,
    address: c.ad || c.ci || "",
    summary: c.ic ? "Personal stop in this shared Walklist." : "Included in this shared Walklist.",
    url: c.u || ""
  };
  if (c.bz) {
    place.buzz_score = Number(c.bz);
    place.social = { buzz_score: Number(c.bz), platforms: [], top_mentions: [] };
  }
  return place;
}

function buildCompactSharePayload(trimNotes = false) {
  const itin = appState.itinerary;
  const stays = getShortlistedStays();
  const cityCounts = new Map();
  for (const p of appState.shortlist) {
    if (p.city_slug && p.city_slug !== "custom") {
      cityCounts.set(p.city_slug, (cityCounts.get(p.city_slug) || 0) + 1);
    }
  }
  const primaryCity = Array.from(cityCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0]
    || appState.selectedCitySlug
    || "";

  const encodeRef = (place) => {
    const canLookupById = !place.isCustom && place.city_slug && place.city_slug !== "custom";
    if (canLookupById) {
      return {
        id: place.id,
        cs: place.city_slug === primaryCity ? "" : place.city_slug,
        so: Boolean(place.isSocialDiscovery || place.social_id) ? 1 : 0,
        ho: place.stay_segment === "hostel" ? 1 : 0
      };
    }
    return { p: compactPlaceSnapshot(place, trimNotes) };
  };

  const compactStays = stays.map((s) => ({
    ...encodeRef(s),
    nts: getStayNights(s.id)
  }));

  const assignedSet = new Set();
  const compactDays = (itin.days || []).map((day) => {
    const slots = { m: [], a: [], e: [] };
    for (const id of day.itemIds || []) {
      const place = getShortlistPlaceById(id);
      if (!place || isStayPlace(place)) continue;
      assignedSet.add(id);
      const meta = itin.itemMeta?.[id] || {};
      const slot = normalizeMatrixSlot(meta.slot, place);
      const key = slot === "Morning" ? "m" : (slot === "Evening" ? "e" : "a");
      const entry = encodeRef(place);
      const note = String(meta.note || "").trim();
      if (note) entry.nt = trimNotes ? note.slice(0, 60) : note.slice(0, 180);
      slots[key].push(entry);
    }
    return {
      l: day.label,
      th: String(day.theme || "").slice(0, 64),
      ...slots
    };
  });

  // Also preserve unassigned non-stay shortlisted stops so nothing is lost on share
  const compactUnassigned = appState.shortlist
    .filter((p) => !isStayPlace(p) && !assignedSet.has(p.id))
    .map((p) => {
      const entry = encodeRef(p);
      const note = String(itin.itemMeta?.[p.id]?.note || "").trim();
      if (note) entry.nt = trimNotes ? note.slice(0, 60) : note.slice(0, 180);
      return entry;
    });

  return {
    v: 1,
    t: String(itin.title || "Your Trip, On Foot").slice(0, 80),
    sd: itin.startDate || "",
    ed: itin.endDate || "",
    c: primaryCity,
    st: compactStays,
    d: compactDays,
    u: compactUnassigned
  };
}

export async function generateShareTripUrl() {
  if (!appState.shortlist.length) {
    return { url: "", encodedLength: 0, trimmed: false };
  }
  let trimmed = false;
  let encoded = await compressString(JSON.stringify(buildCompactSharePayload(false)));
  if (encoded.length > MAX_SAFE_HASH_LEN) {
    trimmed = true;
    encoded = await compressString(JSON.stringify(buildCompactSharePayload(true)));
  }
  const base = `${window.location.origin}${window.location.pathname}`;
  const url = `${base}#trip=${encoded}`;
  return { url, encoded, encodedLength: encoded.length, trimmed };
}

async function copyTextSafe(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fallback below */ }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export async function shareActiveWalklist() {
  if (!appState.shortlist.length) {
    showToast("Save at least one stay or stop before sharing your Walklist.");
    return null;
  }
  const { url, encodedLength, trimmed } = await generateShareTripUrl();
  if (!url) return null;

  // Attempt native Web Share on mobile if supported, always falling back cleanly to clipboard copy
  const isCoarsePointer = window.matchMedia?.("(pointer: coarse)")?.matches;
  if (isCoarsePointer && typeof navigator.share === "function") {
    try {
      await navigator.share({
        title: `${appState.itinerary.title || "Walkish Trip"} — Walkish`,
        text: "Check out this walking itinerary on Walkish:",
        url
      });
      return url;
    } catch (err) {
      if (err && err.name === "AbortError") return url;
    }
  }

  await copyTextSafe(url);
  if (trimmed || encodedLength > MAX_SAFE_HASH_LEN) {
    showToast("Share link copied (trimmed extra descriptions for length) — anyone can view without logging in", { duration: 4200 });
  } else {
    showToast("Share link copied — anyone can view without logging in", { duration: 3600 });
  }
  return url;
}

export function getTripHashFromLocation() {
  const hash = String(window.location.hash || "");
  const m = hash.match(/^#trip=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

export function clearTripHashFromLocation() {
  try {
    const clean = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState({}, "", clean);
  } catch { /* ignore */ }
}

export async function hydrateSharedTripFromHash({ loadCityPlaces, loadCitySocial, loadCityHostels }) {
  const encoded = getTripHashFromLocation();
  if (!encoded) return null;

  let payload = null;
  try {
    const jsonStr = await decompressString(encoded);
    payload = jsonStr ? JSON.parse(jsonStr) : null;
  } catch (err) {
    console.warn("[Walkish] Invalid shared trip hash:", err);
    return null;
  }
  if (!payload || payload.v !== 1 || !Array.isArray(payload.d)) return null;

  const primaryCity = payload.c || "";
  const citySlugsNeeded = new Set();
  const socialSlugsNeeded = new Set();
  const hostelSlugsNeeded = new Set();

  const collectRef = (ref) => {
    if (!ref || ref.p) return;
    const cs = ref.cs || primaryCity;
    if (!cs) return;
    citySlugsNeeded.add(cs);
    if (ref.so) socialSlugsNeeded.add(cs);
    if (ref.ho) hostelSlugsNeeded.add(cs);
  };

  for (const s of payload.st || []) collectRef(s);
  for (const d of payload.d || []) {
    for (const k of ["m", "a", "e"]) {
      for (const item of d[k] || []) collectRef(item);
    }
  }
  for (const u of payload.u || []) collectRef(u);

  const loaders = [];
  for (const slug of citySlugsNeeded) loaders.push(loadCityPlaces(slug));
  for (const slug of socialSlugsNeeded) loaders.push(loadCitySocial(slug));
  for (const slug of hostelSlugsNeeded) loaders.push(loadCityHostels(slug));
  await Promise.all(loaders);

  const placeLookup = new Map();
  for (const slug of citySlugsNeeded) {
    for (const p of appState.cityCache.get(slug) || []) placeLookup.set(p.id, p);
  }
  for (const slug of socialSlugsNeeded) {
    for (const p of appState.socialCache.get(slug) || []) {
      if (!placeLookup.has(p.id)) placeLookup.set(p.id, p);
    }
  }
  for (const slug of hostelSlugsNeeded) {
    for (const p of appState.hostelCache.get(slug) || []) {
      if (!placeLookup.has(p.id)) placeLookup.set(p.id, p);
    }
  }

  const resolveRef = (ref) => {
    if (!ref) return null;
    if (ref.p) return expandCompactPlace(ref.p);
    if (ref.id && placeLookup.has(ref.id)) return JSON.parse(JSON.stringify(placeLookup.get(ref.id)));
    return null;
  };

  const shortlist = [];
  const seenShort = new Set();
  const addShort = (p) => {
    if (!p || seenShort.has(p.id)) return;
    seenShort.add(p.id);
    shortlist.push(p);
  };

  const stayNights = {};
  const itemMeta = {};

  for (const sRef of payload.st || []) {
    const p = resolveRef(sRef);
    if (!p) continue;
    addShort(p);
    stayNights[p.id] = Math.max(1, Number(sRef.nts || 1));
    itemMeta[p.id] = { slot: "Stay", note: "" };
  }

  const days = (payload.d || []).map((d, idx) => {
    const itemIds = [];
    const slotPairs = [["m", "Morning"], ["a", "Afternoon"], ["e", "Evening"]];
    for (const [key, slotName] of slotPairs) {
      for (const ref of d[key] || []) {
        const p = resolveRef(ref);
        if (!p) continue;
        addShort(p);
        itemIds.push(p.id);
        itemMeta[p.id] = { slot: slotName, note: String(ref.nt || "") };
      }
    }
    return {
      id: `shared_day_${idx + 1}`,
      label: d.l || `Day ${idx + 1}`,
      theme: d.th || "",
      itemIds
    };
  });

  for (const uRef of payload.u || []) {
    const p = resolveRef(uRef);
    if (!p) continue;
    addShort(p);
    itemMeta[p.id] = {
      slot: normalizeMatrixSlot(null, p),
      note: String(uRef.nt || "")
    };
  }

  return {
    hashKey: encoded.slice(0, 32),
    citySlug: primaryCity,
    shortlist,
    itinerary: {
      title: payload.t || "Shared Walklist",
      titleCustomized: true,
      startDate: payload.sd || "",
      endDate: payload.ed || "",
      days: days.length ? days : [{ id: "shared_day_1", label: "Day 1", theme: "", itemIds: [] }],
      itemMeta,
      stayNights,
      railCollapsed: false,
      mobileActiveCol: "all"
    }
  };
}

export function duplicateSharedTripToLocal(sharedTrip) {
  if (!sharedTrip) return;
  appState.shortlist = JSON.parse(JSON.stringify(sharedTrip.shortlist || []));
  appState.itinerary = JSON.parse(JSON.stringify(sharedTrip.itinerary));
  appState.sharedView = null;
  syncStayNightsDefaults(false);
  persistShortlist();
  persistItinerary();
  clearTripHashFromLocation();
}

function readReactionsMap() {
  try {
    return JSON.parse(sessionStorage.getItem(SS_REACTIONS_KEY) || "{}");
  } catch {
    return {};
  }
}

export function getSharedReaction(tripKey, itemId) {
  const map = readReactionsMap();
  return map[`${tripKey}:${itemId}`] || null;
}

export function toggleSharedReaction(tripKey, itemId, reaction) {
  const map = readReactionsMap();
  const k = `${tripKey}:${itemId}`;
  const next = map[k] === reaction ? null : reaction;
  if (next) map[k] = next;
  else delete map[k];
  try {
    sessionStorage.setItem(SS_REACTIONS_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
  return next;
}

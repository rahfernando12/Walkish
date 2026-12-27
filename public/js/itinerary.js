/**
 * Walkish Walklist Builder — Time on X-Axis (Morning / Afternoon / Evening) x Days on Y-Axis
 * - Dedicated "Where You're Staying" multi-night anchor strip with accurate nights * nightly rate math
 * - Left collapsible sticky Unassigned Rail (260px) + full-width vertical Day-by-Day matrix (0 horiz scroll)
 * - Decluttered visual cards with 34x34px colored inline SVG medallions + inline Note/Move popovers
 * - Geographic neighborhood K-means Auto-Arrange + Haversine x 1.28 walk/transit Google Maps connectors
 * - "+ Custom Stop" modal with 6 visual SVG medallions & optional Nominatim geocoding
 */

import {
  appState,
  MATRIX_SLOTS,
  isStayPlace,
  normalizeMatrixSlot,
  getShortlistedStays,
  getShortlistedActivities,
  syncStayNightsDefaults,
  getStayNights,
  setStayNights,
  refreshAutoTripTitle,
  persistItinerary,
  persistShortlist,
  snapshotWalklistState,
  restoreWalklistState,
  clearWalklist,
  getShortlistPlaceById,
  getUnassignedItemIds,
  defaultSlotForPlace,
  addCustomStopToWalklist,
  sanitizeConsumerLabel,
  escapeHtml,
  showToast
} from "./state.js";
import {
  CUSTOM_STOP_CATEGORIES,
  ICON_MORNING,
  ICON_AFTERNOON,
  ICON_EVENING,
  ICON_WALK,
  ICON_TRANSIT,
  renderMedallionHtml,
  renderMedallionById,
  getPlaceSubType,
  getSubTypeMeta
} from "./icons.js";
import { WalkishDayMap } from "./cityMap.js";
import { downloadWalklistKml, openDayInGoogleMaps } from "./exportMaps.js";
import {
  shareActiveWalklist,
  duplicateSharedTripToLocal,
  clearTripHashFromLocation,
  getSharedReaction,
  toggleSharedReaction
} from "./shareTrip.js";

const SLOT_ORDER = { Morning: 0, Afternoon: 1, Evening: 2 };
const SLOT_ICONS = {
  Morning: ICON_MORNING,
  Afternoon: ICON_AFTERNOON,
  Evening: ICON_EVENING
};

let dayMapInstance = null;
let dayMapVisible = false;
let activeDayMapId = null;
let openNoteCardId = null;
let openMoveCardId = null;
let lastUndoSnapshot = null;
let lastCallbacks = { onOpenPdf: null, onShortlistChange: null, onReturnToGlobe: null };

/* ==========================================================================
   GEOGRAPHIC DISTANCE, WALK / TRANSIT CONNECTORS & ACCURATE COST MATH
   ========================================================================== */
export function hasRealCoords(p) {
  if (!p || p.approx_location || p.coord_outlier) return false;
  const la = Number(p.lat);
  const lo = Number(p.lon);
  return Number.isFinite(la) && Number.isFinite(lo) && !(Math.abs(la) < 1e-5 && Math.abs(lo) < 1e-5);
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function computeLegConnector(fromPlace, toPlace, { sameSlot = false } = {}) {
  if (!hasRealCoords(fromPlace) || !hasRealCoords(toPlace)) return null;
  const rawKm = haversineKm(
    Number(fromPlace.lat),
    Number(fromPlace.lon),
    Number(toPlace.lat),
    Number(toPlace.lon)
  );
  const streetKm = rawKm * 1.28;
  const isWalk = streetKm <= 1.8;
  const mins = isWalk
    ? Math.max(2, Math.round((streetKm / 4.8) * 60))
    : Math.max(6, Math.round((streetKm / 20) * 60 + 5));

  const mode = isWalk ? "walking" : "transit";
  const mapsUrl = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(`${fromPlace.lat},${fromPlace.lon}`)}&destination=${encodeURIComponent(`${toPlace.lat},${toPlace.lon}`)}&travelmode=${mode}`;

  return {
    streetKm,
    isWalk,
    sameSlot: Boolean(sameSlot),
    // Only show the subtle amber "across town" nudge for jumps inside the same time block
    isFar: Boolean(sameSlot) && !isWalk && mins > 25,
    mins,
    label: isWalk ? `${mins} min walk` : `${mins} min transit`,
    shortLabel: isWalk ? `${mins}m walk` : `${mins}m transit`,
    mapsUrl
  };
}

export function getActiveWalklistContext() {
  const shared = appState.sharedView;
  if (shared) {
    const shortlist = shared.shortlist || [];
    const itin = shared.itinerary;
    const byId = new Map(shortlist.map((p) => [p.id, p]));
    const stays = shortlist.filter((p) => isStayPlace(p));
    const assigned = new Set();
    for (const d of itin.days || []) {
      for (const id of d.itemIds || []) assigned.add(id);
    }
    const unassignedIds = shortlist
      .filter((p) => !isStayPlace(p) && !assigned.has(p.id))
      .map((p) => p.id);

    return {
      isReadOnly: true,
      hashKey: shared.hashKey || "shared",
      citySlug: shared.citySlug || "",
      shortlist,
      itinerary: itin,
      stays,
      unassignedIds,
      getPlaceById: (id) => byId.get(id) || null,
      getStayNights: (id) => Math.max(1, Number(itin.stayNights?.[id] || 1))
    };
  }

  const stays = getShortlistedStays();
  const citySlug = appState.selectedCitySlug
    || appState.shortlist.find((p) => p.city_slug && p.city_slug !== "custom")?.city_slug
    || "";

  return {
    isReadOnly: false,
    hashKey: "",
    citySlug,
    shortlist: appState.shortlist,
    itinerary: appState.itinerary,
    stays,
    unassignedIds: getUnassignedItemIds(),
    getPlaceById: getShortlistPlaceById,
    getStayNights
  };
}

export function getDaySlotBuckets(day) {
  const ctx = getActiveWalklistContext();
  const buckets = { Morning: [], Afternoon: [], Evening: [] };
  const itin = ctx.itinerary;
  for (const id of day.itemIds || []) {
    const place = ctx.getPlaceById(id);
    if (!place || isStayPlace(place)) continue;
    const meta = itin.itemMeta[id] || {};
    const slot = normalizeMatrixSlot(meta.slot, place);
    buckets[slot].push({ place, meta });
  }
  return buckets;
}

export function getOrderedDayStops(day) {
  const buckets = getDaySlotBuckets(day);
  return [
    ...buckets.Morning.map((x) => ({ ...x, slot: "Morning" })),
    ...buckets.Afternoon.map((x) => ({ ...x, slot: "Afternoon" })),
    ...buckets.Evening.map((x) => ({ ...x, slot: "Evening" }))
  ];
}

export function computeDayWalkKm(day) {
  const ordered = getOrderedDayStops(day);
  let km = 0;
  for (let i = 1; i < ordered.length; i++) {
    const leg = computeLegConnector(ordered[i - 1].place, ordered[i].place);
    if (leg && leg.isWalk) km += leg.streetKm;
  }
  return km;
}

export function computeDayMovementSummary(day) {
  const ordered = getOrderedDayStops(day);
  const stopCount = ordered.length;
  let walkKm = 0;
  let walkLegs = 0;
  let transitLegs = 0;

  for (let i = 1; i < ordered.length; i++) {
    const leg = computeLegConnector(ordered[i - 1].place, ordered[i].place);
    if (!leg) continue;
    if (leg.isWalk) {
      walkKm += leg.streetKm;
      walkLegs++;
    } else {
      transitLegs++;
    }
  }

  let label = "";
  let mode = "stops";
  if (stopCount === 0) {
    label = "";
  } else if (walkLegs > 0 && transitLegs === 0) {
    label = `${walkKm.toFixed(1)} km walk`;
    mode = "walk";
  } else if (walkLegs > 0 && walkLegs >= transitLegs) {
    label = `${walkKm.toFixed(1)} km walk · ${transitLegs} transit`;
    mode = "mixed";
  } else if (transitLegs > 0) {
    label = `${stopCount} stops · ${transitLegs} transit`;
    mode = "transit";
  } else {
    label = `${stopCount} ${stopCount === 1 ? "stop" : "stops"}`;
    mode = "stops";
  }

  return { stopCount, walkKm, walkLegs, transitLegs, label, mode };
}

export function computeStaysTotal() {
  const ctx = getActiveWalklistContext();
  if (!ctx.isReadOnly) syncStayNightsDefaults(false);
  return ctx.stays.reduce((sum, s) => {
    return sum + Number(s.est_cost_usd || 0) * ctx.getStayNights(s.id);
  }, 0);
}

export function computeDayCost(itemIds) {
  const ctx = getActiveWalklistContext();
  let sum = 0;
  for (const id of itemIds || []) {
    const p = ctx.getPlaceById(id);
    if (p && !isStayPlace(p)) sum += Number(p.est_cost_usd || 0);
  }
  return sum;
}

export function computeActivitiesTotal() {
  const ctx = getActiveWalklistContext();
  let total = 0;
  for (const day of ctx.itinerary.days || []) {
    total += computeDayCost(day.itemIds);
  }
  return total;
}

export function computeTotalTripCost() {
  return computeStaysTotal() + computeActivitiesTotal();
}

export function computeWalklistBudget() {
  const ctx = getActiveWalklistContext();
  const tripDays = Math.max(1, (ctx.itinerary.days || []).length);
  const stays = ctx.stays;
  if (!ctx.isReadOnly) syncStayNightsDefaults(false);
  const stayNightsSum = stays.length
    ? stays.reduce((s, h) => s + ctx.getStayNights(h.id), 0)
    : Math.max(1, tripDays - 1);
  const staysTotal = computeStaysTotal();
  const activitiesTotal = computeActivitiesTotal();
  const tripTotal = staysTotal + activitiesTotal;
  const perDay = Math.round(tripTotal / tripDays);
  return { tripDays, stayNightsSum, staysTotal, activitiesTotal, tripTotal, perDay };
}

/* ==========================================================================
   MOVE, REORDER, REMOVE & GEOGRAPHIC NEIGHBORHOOD AUTO-ARRANGE
   ========================================================================== */
function moveItemToCell(itemId, targetDayId, targetSlot = null, insertBeforeId = null) {
  const place = getShortlistPlaceById(itemId);
  if (!place || isStayPlace(place)) return;

  for (const day of appState.itinerary.days) {
    day.itemIds = day.itemIds.filter((id) => id !== itemId);
  }

  if (targetSlot) {
    const cleanSlot = normalizeMatrixSlot(targetSlot, place);
    appState.itinerary.itemMeta[itemId] = {
      ...(appState.itinerary.itemMeta[itemId] || {}),
      slot: cleanSlot
    };
  }

  if (targetDayId && targetDayId !== "unassigned") {
    const targetDay = appState.itinerary.days.find((d) => d.id === targetDayId);
    if (targetDay) {
      if (insertBeforeId) {
        const idx = targetDay.itemIds.indexOf(insertBeforeId);
        if (idx >= 0) targetDay.itemIds.splice(idx, 0, itemId);
        else targetDay.itemIds.push(itemId);
      } else {
        targetDay.itemIds.push(itemId);
      }
    }
  }

  persistItinerary();
}

function removeWalklistItem(itemId) {
  appState.shortlist = appState.shortlist.filter((p) => p.id !== itemId);
  for (const day of appState.itinerary.days) {
    day.itemIds = day.itemIds.filter((id) => id !== itemId);
  }
  delete appState.itinerary.itemMeta[itemId];
  if (appState.itinerary.stayNights) delete appState.itinerary.stayNights[itemId];
  syncStayNightsDefaults(false);
  refreshAutoTripTitle();
  persistShortlist();
  persistItinerary();
}

function moveDayRow(dayId, delta) {
  const days = appState.itinerary.days;
  const idx = days.findIndex((d) => d.id === dayId);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= days.length) return;
  [days[idx], days[next]] = [days[next], days[idx]];
  days.forEach((d, i) => { d.label = `Day ${i + 1}`; });
  persistItinerary();
}

function deleteDayRow(dayId) {
  const days = appState.itinerary.days;
  if (days.length <= 1) {
    showToast("Keep at least 1 day in your Walklist.");
    return;
  }
  const idx = days.findIndex((d) => d.id === dayId);
  if (idx < 0) return;
  // Unassign any stops in the deleted day safely (they return to the Unassigned Rail)
  days.splice(idx, 1);
  days.forEach((d, i) => { d.label = `Day ${i + 1}`; });
  syncStayNightsDefaults(true);
  persistItinerary();
}

function nearestNeighborOrder(places, anchorPlace = null) {
  if (places.length <= 1) return places;
  const remaining = [...places];
  let startIdx = 0;
  if (anchorPlace && hasRealCoords(anchorPlace)) {
    let bestAnchorDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      if (!hasRealCoords(remaining[i])) continue;
      const d = haversineKm(Number(anchorPlace.lat), Number(anchorPlace.lon), Number(remaining[i].lat), Number(remaining[i].lon));
      if (d < bestAnchorDist) {
        bestAnchorDist = d;
        startIdx = i;
      }
    }
  }
  const ordered = [remaining.splice(startIdx, 1)[0]];
  while (remaining.length) {
    const last = ordered[ordered.length - 1];
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const d = hasRealCoords(last) && hasRealCoords(cand)
        ? haversineKm(Number(last.lat), Number(last.lon), Number(cand.lat), Number(cand.lon))
        : 999;
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  }
  return ordered;
}

/* ==========================================================================
   FOOD PACING CLASSIFICATION (SAVORY MEAL VS. DESSERT / CAFE / BAR)
   ========================================================================== */
const DESSERT_LIGHT_PRIMARY_RX = /\b(dessert|desserts|gelato|ice cream|bakery|pastry|patisserie|sweets|cake|cakes|chocolate|cafe|café|coffee|tea|teahouse|tea house|matcha|donut|donuts|doughnut|waffle|waffles|crepe|crêpe|crêpes|bar|bars|cocktail|cocktails|wine bar|rooftop|speakeasy)\b/i;
const DESSERT_LIGHT_SUMMARY_RX = /\b(dessert shop|desserts?|gelato|ice cream|bakery|patisserie|sweets|cake shop|chocolate|caf[eé]|coffee shop|tea house|teahouse|matcha|donuts?|doughnuts?|waffles?|cr[eê]pes?|wine bar|cocktail bar|rooftop bar|speakeasy)\b/i;
const BREAKFAST_PRIMARY_RX = /\b(breakfast|brunch|dim sum|congee|jok|porridge|pancakes?|eggs|bagels?|banh mi|bánh mì)\b/i;
const BREAKFAST_SUMMARY_RX = /\b(breakfast|brunch|dim sum|congee|jok)\b/i;
const BAR_EVENING_RX = /\b(bar|bars|cocktail|cocktails|wine bar|rooftop|speakeasy|izakaya|pub)\b/i;
const CAFE_MORNING_RX = /\b(cafe|café|coffee|bakery|pastry|patisserie|tea|teahouse|tea house|matcha|donut|donuts|doughnut|waffle|waffles|crepe|crêpe)\b/i;

export function isDiningPlace(place) {
  return Boolean(place && (place.category === "restaurant" || place.category === "dining"));
}

export function getFoodPacingType(place) {
  if (!isDiningPlace(place)) return null;
  if (place.customCategory === "cafe_bar" || place.customMedallionId === "cafe_bakery" || place.customMedallionId === "bar_wine") {
    return "dessert_or_light";
  }

  const primaryText = `${place.subtype || ""} ${place.cuisine_or_type || ""} ${place.name || ""}`;
  if (DESSERT_LIGHT_PRIMARY_RX.test(primaryText)) {
    return "dessert_or_light";
  }

  const tier = String(place.guide_tier || "").toLowerCase();
  const isStarredDining = ["3_stars", "2_stars", "1_star"].includes(tier);
  const summaryText = String(place.summary || "");
  if (!isStarredDining && DESSERT_LIGHT_SUMMARY_RX.test(summaryText)) {
    return "dessert_or_light";
  }

  return "savory_meal";
}

function isBreakfastSavory(place) {
  const primary = `${place?.subtype || ""} ${place?.cuisine_or_type || ""} ${place?.name || ""}`;
  if (BREAKFAST_PRIMARY_RX.test(primary)) return true;
  const tier = String(place?.guide_tier || "").toLowerCase();
  if (["3_stars", "2_stars", "1_star"].includes(tier)) return false;
  return BREAKFAST_SUMMARY_RX.test(String(place?.summary || ""));
}

function getSavoryPreferredSlots(place) {
  if (isBreakfastSavory(place)) return ["Morning", "Afternoon"];
  const tier = String(place?.guide_tier || "").toLowerCase();
  const text = `${place?.cuisine_or_type || ""} ${place?.name || ""}`.toLowerCase();
  const isDinnerLeaning =
    ["3_stars", "2_stars", "1_star"].includes(tier) ||
    (Number(place?.price_tier) || 2) >= 3 ||
    /fine dining|tasting|omakase|contemporary|gastronomic|izakaya|steak/.test(text);
  return isDinnerLeaning ? ["Evening", "Afternoon"] : ["Afternoon", "Evening"];
}

function getLightTreatPreferredSlots(place) {
  const text = `${place?.subtype || ""} ${place?.cuisine_or_type || ""} ${place?.name || ""} ${place?.summary || ""}`;
  if (BAR_EVENING_RX.test(text)) return ["Evening", "Afternoon"];
  if (CAFE_MORNING_RX.test(text)) return ["Morning", "Afternoon", "Evening"];
  return ["Evening", "Afternoon", "Morning"];
}

function mealPlacementPriority(place) {
  const tierRank = {
    "3_stars": 100,
    "2_stars": 92,
    "1_star": 84,
    "bib_gourmand": 70,
    "selected": 60
  }[String(place?.guide_tier || "").toLowerCase()] || 50;
  return tierRank + (Number(place?.price_tier) || 2) * 8 + (isBreakfastSavory(place) ? 12 : 0);
}

function minDistanceKmToList(place, list) {
  if (!hasRealCoords(place) || !list || !list.length) return null;
  let best = Infinity;
  for (const other of list) {
    if (!hasRealCoords(other)) continue;
    const d = haversineKm(Number(place.lat), Number(place.lon), Number(other.lat), Number(other.lon));
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : null;
}

function avgDistanceKmToList(place, list) {
  if (!hasRealCoords(place) || !list || !list.length) return null;
  let sum = 0;
  let count = 0;
  for (const other of list) {
    if (!hasRealCoords(other)) continue;
    sum += haversineKm(Number(place.lat), Number(place.lon), Number(other.lat), Number(other.lon));
    count++;
  }
  return count > 0 ? sum / count : null;
}

function clusterGeoSights(geoSights, maxClusters) {
  if (!geoSights.length) return [];
  const K = Math.min(maxClusters, Math.max(1, Math.ceil(geoSights.length / 2)));
  let clusters = Array.from({ length: K }, () => []);

  if (geoSights.length <= K) {
    geoSights.forEach((p, i) => clusters[i % K].push(p));
    return clusters.filter((c) => c.length > 0);
  }

  const sortedGeo = [...geoSights].sort((a, b) => Number(a.lat) - Number(b.lat) || Number(a.lon) - Number(b.lon));
  const centroids = [{ lat: Number(sortedGeo[0].lat), lon: Number(sortedGeo[0].lon) }];

  while (centroids.length < K) {
    let farItem = sortedGeo[0];
    let farDist = -1;
    for (const item of sortedGeo) {
      const minD = Math.min(
        ...centroids.map((c) => haversineKm(c.lat, c.lon, Number(item.lat), Number(item.lon)))
      );
      if (minD > farDist) {
        farDist = minD;
        farItem = item;
      }
    }
    centroids.push({ lat: Number(farItem.lat), lon: Number(farItem.lon) });
  }

  for (let iter = 0; iter < 10; iter++) {
    const nextClusters = Array.from({ length: K }, () => []);
    for (const p of geoSights) {
      let bestK = 0;
      let bestD = Infinity;
      for (let k = 0; k < K; k++) {
        const d = haversineKm(centroids[k].lat, centroids[k].lon, Number(p.lat), Number(p.lon));
        if (d < bestD) { bestD = d; bestK = k; }
      }
      nextClusters[bestK].push(p);
    }
    clusters = nextClusters;
    for (let k = 0; k < K; k++) {
      if (clusters[k].length) {
        centroids[k] = {
          lat: clusters[k].reduce((s, p) => s + Number(p.lat), 0) / clusters[k].length,
          lon: clusters[k].reduce((s, p) => s + Number(p.lon), 0) / clusters[k].length
        };
      }
    }
  }

  return clusters.filter((c) => c.length > 0).sort((a, b) => b.length - a.length);
}

/**
 * Deterministic Pacing & Walkability Auto-Arrange:
 * 1. Keeps stays anchored in "Where You're Staying".
 * 2. Clusters sights geographically into compact same-slot walking blocks.
 * 3. Places savory meals with hard pacing rules:
 *    - Max 1 savory_meal per slot (Afternoon Lunch / Evening Dinner; Morning only if breakfast/brunch/dim sum).
 *    - Spreads same cuisine subtype across distinct days whenever open slots exist.
 *    - Excess savory meals remain cleanly in Unassigned (never crammed into full slots or empty gaps).
 * 4. Pairs dessert/cafe/bar stops cleanly after savory meals (max 1 treat/drink per slot), favoring walkable pairings.
 */
export function autoArrangeItinerary() {
  const activities = getShortlistedActivities();
  const stays = getShortlistedStays();
  syncStayNightsDefaults(false);

  if (!activities.length) {
    showToast(stays.length ? "Your stay is anchored—shortlist dining or sights to arrange days." : "Shortlist places in Explore or add a Custom Stop first.");
    return;
  }

  // Snapshot before rearranging so user has a 1-click 6-second Undo safety net
  const preArrangeSnapshot = snapshotWalklistState();

  const days = appState.itinerary.days;
  const numDays = days.length;
  for (const d of days) d.itemIds = [];

  // Create clean per-day slot buckets
  const plan = Array.from({ length: numDays }, () => ({
    Morning: { sights: [], savory: null, light: null },
    Afternoon: { sights: [], savory: null, light: null },
    Evening: { sights: [], savory: null, light: null }
  }));

  const getSlotPlaces = (dayIdx, slot) => {
    const cell = plan[dayIdx][slot];
    return [
      ...cell.sights,
      ...(cell.savory ? [cell.savory] : []),
      ...(cell.light ? [cell.light] : [])
    ];
  };

  const getDayPlaces = (dayIdx) => [
    ...getSlotPlaces(dayIdx, "Morning"),
    ...getSlotPlaces(dayIdx, "Afternoon"),
    ...getSlotPlaces(dayIdx, "Evening")
  ];

  const getDaySavoryMeals = (dayIdx) =>
    MATRIX_SLOTS.map((s) => plan[dayIdx][s].savory).filter(Boolean);

  const getDayLightCount = (dayIdx) =>
    MATRIX_SLOTS.reduce((n, s) => n + (plan[dayIdx][s].light ? 1 : 0), 0);

  // Partition activities into sights, savory meals, and dessert/cafe/bar treats
  const sightsAndOther = [];
  const savoryMeals = [];
  const lightTreats = [];

  for (const p of activities) {
    if (isDiningPlace(p)) {
      if (getFoodPacingType(p) === "dessert_or_light") lightTreats.push(p);
      else savoryMeals.push(p);
    } else {
      sightsAndOther.push(p);
    }
  }

  // Stage 1: Cluster & place sights into compact neighborhood days/slots
  const geoSights = sightsAndOther.filter(hasRealCoords);
  const nonGeoSights = sightsAndOther.filter((p) => !hasRealCoords(p));
  const sightClusters = clusterGeoSights(geoSights, numDays);

  sightClusters.forEach((cluster, dayIdx) => {
    if (dayIdx >= numDays) return;
    for (const p of cluster) {
      const slot = normalizeMatrixSlot(defaultSlotForPlace(p), p);
      plan[dayIdx][slot].sights.push(p);
    }
    // Keep Morning/Afternoon balanced if 3+ sights stacked in Morning while Afternoon is empty
    if (plan[dayIdx].Morning.sights.length >= 3 && plan[dayIdx].Afternoon.sights.length === 0) {
      const orderedM = nearestNeighborOrder(plan[dayIdx].Morning.sights);
      plan[dayIdx].Afternoon.sights.push(orderedM.pop());
      plan[dayIdx].Morning.sights = orderedM;
    }
  });

  for (const p of nonGeoSights) {
    let bestDayIdx = 0;
    for (let d = 1; d < numDays; d++) {
      if (getDayPlaces(d).length < getDayPlaces(bestDayIdx).length) bestDayIdx = d;
    }
    const slot = normalizeMatrixSlot(defaultSlotForPlace(p), p);
    plan[bestDayIdx][slot].sights.push(p);
  }

  // Stage 2: Place savory meals (Hard cap: max 1 per slot, Morning only for breakfast/brunch/dim sum)
  const orderedSavory = [...savoryMeals].sort(
    (a, b) => mealPlacementPriority(b) - mealPlacementPriority(a) || String(a.name).localeCompare(String(b.name))
  );
  const overflowDining = [];

  for (const meal of orderedSavory) {
    const eligibleSlots = getSavoryPreferredSlots(meal);
    const mealSubType = getPlaceSubType(meal);
    let bestChoice = null;
    let bestScore = Infinity;

    for (let d = 0; d < numDays; d++) {
      const daySavory = getDaySavoryMeals(d);
      const hasSameSubTypeOnDay = daySavory.some((m) => getPlaceSubType(m) === mealSubType);
      const dayAll = getDayPlaces(d);
      const dayAvgDist = avgDistanceKmToList(meal, dayAll);

      for (let sIdx = 0; sIdx < eligibleSlots.length; sIdx++) {
        const slot = eligibleSlots[sIdx];
        if (plan[d][slot].savory) continue; // HARD CAP: max 1 savory_meal per slot

        const sameSlotPlaces = getSlotPlaces(d, slot);
        const sameSlotDist = minDistanceKmToList(meal, sameSlotPlaces);

        let score = 0;
        // 1. Cuisine variety across days: strongly avoid two restaurants with the same subtype on the same day
        if (hasSameSubTypeOnDay) score += 1000;
        // 2. Spread meals naturally across days rather than crowding Day 1
        score += daySavory.length * 75;
        // 3. Respect natural Lunch (Afternoon) vs Dinner (Evening) preference
        score += sIdx * 18;
        // 4. Prioritize walkability with stops in the SAME time block
        if (sameSlotDist !== null) {
          score += sameSlotDist <= 1.8 ? (-24 + sameSlotDist * 8) : Math.min(35, sameSlotDist * 6);
        }
        // 5. Gentle geographic cohesion with the day's neighborhood (relaxed across dayparts)
        if (dayAvgDist !== null) {
          score += Math.min(18, dayAvgDist * 1.8);
        } else if (dayAll.length === 0) {
          score += 4;
        }
        // Deterministic tie-breaker: earlier day index
        score += d * 0.1;

        if (score < bestScore) {
          bestScore = score;
          bestChoice = { d, slot };
        }
      }
    }

    if (bestChoice) {
      plan[bestChoice.d][bestChoice.slot].savory = meal;
    } else {
      overflowDining.push(meal);
    }
  }

  // Stage 3: Place dessert / cafe / bar spots (max 1 per slot, naturally paired after a savory meal)
  const orderedTreats = [...lightTreats].sort((a, b) => String(a.name).localeCompare(String(b.name)));

  for (const treat of orderedTreats) {
    const preferredSlots = getLightTreatPreferredSlots(treat);
    let bestChoice = null;
    let bestScore = Infinity;

    for (let d = 0; d < numDays; d++) {
      const dayLightCount = getDayLightCount(d);
      const dayAll = getDayPlaces(d);

      for (let sIdx = 0; sIdx < preferredSlots.length; sIdx++) {
        const slot = preferredSlots[sIdx];
        if (plan[d][slot].light) continue; // HARD CAP: max 1 dessert/light stop per slot

        const cell = plan[d][slot];
        let score = 0;
        score += sIdx * 16;
        score += dayLightCount * 24;

        // Reward walkable pairing right after a savory meal in the same time block
        if (cell.savory) {
          const distToMeal = minDistanceKmToList(treat, [cell.savory]);
          if (distToMeal !== null) {
            score += distToMeal <= 1.8 ? (-48 + distToMeal * 10) : (distToMeal <= 4 ? (-12 + distToMeal * 4) : (18 + Math.min(24, distToMeal * 2)));
          } else {
            score -= 18;
          }
        } else if (cell.sights.length) {
          const distToSight = minDistanceKmToList(treat, cell.sights);
          if (distToSight !== null && distToSight <= 1.8) {
            score += -26 + distToSight * 8;
          }
        } else if (dayAll.length === 0) {
          score += 14;
        }

        score += d * 0.1;

        if (score < bestScore) {
          bestScore = score;
          bestChoice = { d, slot };
        }
      }
    }

    if (bestChoice) {
      plan[bestChoice.d][bestChoice.slot].light = treat;
    } else {
      overflowDining.push(treat);
    }
  }

  // Stage 4: Commit ordered slots to days (Sights -> Savory Meal -> Dessert/Light)
  let scheduledCount = 0;
  let activeDaysCount = 0;
  const stayAnchor = stays.find(hasRealCoords) || null;

  for (let d = 0; d < numDays; d++) {
    const day = days[d];
    let dayHasItems = false;
    let prevAnchor = stayAnchor;

    for (const slot of MATRIX_SLOTS) {
      const cell = plan[d][slot];
      const orderedSights = nearestNeighborOrder(cell.sights, prevAnchor);
      const slotSequence = [];

      if (slot === "Morning" && cell.light && !cell.savory) {
        // Morning coffee/bakery naturally kicks off the morning before sights
        slotSequence.push(cell.light, ...nearestNeighborOrder(cell.sights, cell.light));
      } else {
        slotSequence.push(...orderedSights);
        if (cell.savory) slotSequence.push(cell.savory);
        // Always place dessert/light immediately after a savory meal in the same slot
        if (cell.light) slotSequence.push(cell.light);
      }

      for (const p of slotSequence) {
        day.itemIds.push(p.id);
        appState.itinerary.itemMeta[p.id] = {
          ...(appState.itinerary.itemMeta[p.id] || {}),
          slot
        };
        if (hasRealCoords(p)) prevAnchor = p;
        scheduledCount++;
        dayHasItems = true;
      }
    }

    if (dayHasItems) activeDaysCount++;
  }

  persistItinerary();

  const arrangeMsg = overflowDining.length > 0
    ? `Arranged your days with no back-to-back meals — ${overflowDining.length} extra dining ${overflowDining.length === 1 ? "pick" : "picks"} kept in Unassigned`
    : `Arranged ${scheduledCount} stops across ${activeDaysCount} ${activeDaysCount === 1 ? "day" : "days"} with balanced meal pacing.`;

  showToast(arrangeMsg, {
    duration: 6000,
    actionLabel: "Undo",
    onAction: () => {
      restoreWalklistState(preArrangeSnapshot);
      if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
      renderItineraryStudio(lastCallbacks);
      showToast("Restored your previous Walklist order.");
    }
  });
}

/* ==========================================================================
   COLLAPSIBLE DAY MAP PREVIEW (ALL DAYS + PER-DAY + STAY ANCHOR SYNC)
   ========================================================================== */
function highlightWalklistCard(placeId) {
  if (!placeId) return;
  document.querySelectorAll(".wl-card.day-map-highlight").forEach((el) => el.classList.remove("day-map-highlight"));
  const card = document.querySelector(`.wl-card[data-item-id="${CSS.escape(placeId)}"]`);
  if (!card) return;
  card.classList.add("day-map-highlight");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => card.classList.remove("day-map-highlight"), 2400);
}

function renderDayMapPreview() {
  const panel = document.getElementById("dayMapPanel");
  const tabsEl = document.getElementById("dayMapTabs");
  const summaryEl = document.getElementById("dayMapSummary");
  const canvasEl = document.getElementById("dayMapCanvas");
  const toggleBtn = document.getElementById("toggleDayMapBtn");

  if (!panel || !canvasEl) return;
  panel.style.display = dayMapVisible ? "block" : "none";
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", String(dayMapVisible));
    toggleBtn.classList.toggle("btn-primary", dayMapVisible);
    const span = toggleBtn.querySelector("span");
    if (span) span.textContent = dayMapVisible ? "Hide Map" : "Day Map";
  }
  if (!dayMapVisible) return;

  const ctx = getActiveWalklistContext();
  const days = ctx.itinerary.days || [];
  if (!days.length) return;
  if (!activeDayMapId || (activeDayMapId !== "all" && !days.some((d) => d.id === activeDayMapId))) {
    const firstWithStops = days.find((d) => d.itemIds.length > 0);
    activeDayMapId = firstWithStops ? firstWithStops.id : "all";
  }

  const totalScheduled = days.reduce((n, d) => n + (d.itemIds?.length || 0), 0);

  if (tabsEl) {
    tabsEl.innerHTML = [
      `<button class="day-map-tab ${activeDayMapId === "all" ? "active" : ""}" data-day-map-id="all" type="button">All Days (${totalScheduled})</button>`,
      ...days.map((d) => `
        <button class="day-map-tab ${d.id === activeDayMapId ? "active" : ""}" data-day-map-id="${escapeHtml(d.id)}" type="button">
          ${escapeHtml(d.label)} (${d.itemIds.length})
        </button>
      `)
    ].join("");

    tabsEl.querySelectorAll("[data-day-map-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeDayMapId = btn.dataset.dayMapId;
        renderDayMapPreview();
      });
    });
  }

  let stops = [];
  let routeGroups = null;

  if (activeDayMapId === "all") {
    routeGroups = [];
    for (const d of days) {
      const ds = getOrderedDayStops(d).map((s) => ({ ...s, dayLabel: d.label }));
      if (ds.length) {
        routeGroups.push(ds);
        stops.push(...ds);
      }
    }
    if (summaryEl) {
      summaryEl.textContent = stops.length
        ? `All Days: ${stops.length} chronological ${stops.length === 1 ? "stop" : "stops"}${ctx.stays.length ? ` + ${ctx.stays.length} Stay Anchor` : ""}`
        : `Drop places into your days to preview walking routes`;
    }
  } else {
    const day = days.find((d) => d.id === activeDayMapId) || days[0];
    stops = getOrderedDayStops(day);
    if (summaryEl) {
      summaryEl.textContent = stops.length
        ? `${day.label}: ${stops.length} chronological ${stops.length === 1 ? "stop" : "stops"}${ctx.stays.length ? ` + Stay Anchor` : ""}`
        : `${day.label}: Drop places into this day to preview their walking route`;
    }
  }

  if (!dayMapInstance) {
    dayMapInstance = new WalkishDayMap(canvasEl, {
      onSelectStop: (pid) => highlightWalklistCard(pid)
    });
  }
  requestAnimationFrame(() => {
    dayMapInstance.resize();
    dayMapInstance.renderDayStops(stops, { stays: ctx.stays, routeGroups });
  });
}

/* ==========================================================================
   CUSTOM STOP CREATOR MODAL (+ CUSTOM STOP)
   ========================================================================== */
let selectedCustomCatId = "dining";

function updateCustomStopCategoryUI() {
  const cat = CUSTOM_STOP_CATEGORIES.find((c) => c.id === selectedCustomCatId) || CUSTOM_STOP_CATEGORIES[0];
  document.querySelectorAll("[data-cs-cat]").forEach((btn) => {
    const active = btn.dataset.csCat === cat.id;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });

  const isStay = cat.id === "stay";
  const schedRow = document.getElementById("csScheduleRow");
  const nightsRow = document.getElementById("csStayNightsRow");
  if (schedRow) schedRow.style.display = isStay ? "none" : "grid";
  if (nightsRow) nightsRow.style.display = isStay ? "flex" : "none";

  const slotSel = document.getElementById("csSlotSelect");
  if (slotSel && !isStay && MATRIX_SLOTS.includes(cat.defaultSlot)) {
    slotSel.value = cat.defaultSlot;
  }
}

export function openCustomStopModal({ dayId = null, slot = null, defaultCat = "dining" } = {}) {
  const modal = document.getElementById("customStopModal");
  const catGrid = document.getElementById("csCategoryGrid");
  const daySel = document.getElementById("csDaySelect");
  const slotSel = document.getElementById("csSlotSelect");
  const nightsInp = document.getElementById("csNightsInput");
  if (!modal || !catGrid || !daySel) return;

  selectedCustomCatId = defaultCat || "dining";

  catGrid.innerHTML = CUSTOM_STOP_CATEGORIES.map((c) => `
    <button class="cs-cat-btn ${c.id === selectedCustomCatId ? "active" : ""}" data-cs-cat="${c.id}" type="button" role="radio" aria-checked="${c.id === selectedCustomCatId}">
      ${renderMedallionById(c.medallionId, "sm")}
      <span>${escapeHtml(c.label)}</span>
    </button>
  `).join("");

  catGrid.querySelectorAll("[data-cs-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedCustomCatId = btn.dataset.csCat;
      updateCustomStopCategoryUI();
    });
  });

  daySel.innerHTML = [
    ...appState.itinerary.days.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.label)}</option>`),
    `<option value="unassigned">Unassigned Shortlist</option>`
  ].join("");

  daySel.value = dayId || appState.itinerary.days[0]?.id || "unassigned";
  if (slotSel && slot && MATRIX_SLOTS.includes(slot)) {
    slotSel.value = slot;
  }
  if (nightsInp) {
    nightsInp.value = String(Math.max(1, appState.itinerary.days.length - 1));
  }

  document.getElementById("csTitleInput").value = "";
  document.getElementById("csCostInput").value = "";
  document.getElementById("csLocationInput").value = "";
  document.getElementById("csNoteInput").value = "";

  updateCustomStopCategoryUI();
  if (slotSel && slot && MATRIX_SLOTS.includes(slot)) slotSel.value = slot;

  modal.classList.add("open");
  setTimeout(() => document.getElementById("csTitleInput")?.focus(), 40);
}

async function geocodeCustomStopInBackground(place, locationQuery) {
  if (!locationQuery || !place) return;
  try {
    const q = place.city && place.city !== "Custom"
      ? `${locationQuery}, ${place.city}`
      : locationQuery;
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return;
    const rows = await res.json();
    if (Array.isArray(rows) && rows[0]) {
      const la = parseFloat(rows[0].lat);
      const lo = parseFloat(rows[0].lon);
      if (Number.isFinite(la) && Number.isFinite(lo)) {
        place.lat = la;
        place.lon = lo;
        place.approx_location = false;
        persistShortlist();
        renderItineraryStudio(lastCallbacks);
      }
    }
  } catch { /* silent optional geocode fallback */ }
}

/* ==========================================================================
   MAIN WALKLIST MATRIX RENDERER
   ========================================================================== */
function renderConnectorHtml(leg) {
  if (!leg) return "";
  const icon = leg.isWalk ? ICON_WALK : ICON_TRANSIT;
  const cls = leg.isWalk ? "walk-connector" : (leg.isFar ? "walk-connector transit far" : "walk-connector transit");
  const titleHint = leg.isFar
    ? `Across town inside same time block (${leg.streetKm.toFixed(1)} km) — click for Google Maps directions`
    : `Open Google Maps directions (${leg.streetKm.toFixed(1)} km)`;
  return `
    <div class="connector-row">
      <a class="${cls}" href="${leg.mapsUrl}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(titleHint)}">
        ${icon}
        <span>${escapeHtml(leg.label)}</span>
      </a>
    </div>
  `;
}

function renderWalklistCardHtml(place, meta, colDayId, slotName, ctx) {
  const isReadOnly = Boolean(ctx?.isReadOnly);
  const subType = place.isCustom
    ? (place.cuisine_or_type || getSubTypeMeta(getPlaceSubType(place)).label)
    : getSubTypeMeta(getPlaceSubType(place)).label;
  const cost = Number(place.est_cost_usd || 0);
  const costTag = cost > 0 ? `$${Math.round(cost)}` : "Free";
  const note = String(meta?.note || "").trim();
  const isNoteOpen = !isReadOnly && openNoteCardId === place.id;
  const isMoveOpen = !isReadOnly && openMoveCardId === place.id;
  const days = ctx.itinerary.days || [];
  const reaction = isReadOnly ? getSharedReaction(ctx.hashKey, place.id) : null;

  return `
    <div class="wl-card ${place.isCustom ? "is-custom" : ""} ${isReadOnly ? "is-readonly" : ""}" draggable="${!isReadOnly}" data-item-id="${escapeHtml(place.id)}" data-day-id="${escapeHtml(colDayId)}" data-slot="${escapeHtml(slotName || "")}">
      <div class="wl-card-main">
        ${renderMedallionHtml(place, "sm")}
        <div class="wl-card-info">
          <div class="wl-card-title-row">
            <span class="wl-card-name">${escapeHtml(place.name)}</span>
            ${place.isCustom ? `<span class="personal-pill">Personal</span>` : ""}
          </div>
          <div class="wl-card-sub">
            <span>${escapeHtml(subType)}</span>
            <span class="wl-dot">&middot;</span>
            <strong class="telemetry-num">${escapeHtml(costTag)}</strong>
          </div>
        </div>
        ${!isReadOnly ? `
          <div class="wl-card-icons">
            ${colDayId === "unassigned" ? `
              <button class="wl-icon-btn quick-assign" data-quick-assign="${escapeHtml(place.id)}" type="button" title="Quick Assign to Day" aria-label="Quick Assign">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              </button>
            ` : `
              <button class="wl-icon-btn ${note ? "has-note" : ""}" data-toggle-note="${escapeHtml(place.id)}" type="button" title="Edit note" aria-label="Edit note">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
              </button>
              <button class="wl-icon-btn" data-toggle-move="${escapeHtml(place.id)}" type="button" title="Move to Day / Time" aria-label="Move stop">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>
              </button>
            `}
            <button class="wl-icon-btn danger" data-remove-item="${escapeHtml(place.id)}" type="button" title="Remove from Walklist" aria-label="Remove stop">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
        ` : ""}
      </div>

      ${note && !isNoteOpen ? `<div class="wl-note-chip">${escapeHtml(note)}</div>` : ""}

      ${isReadOnly ? `
        <div class="shared-reactions-row" role="group" aria-label="Local reaction for ${escapeHtml(place.name)}">
          <button class="reaction-pill ${reaction === "must_do" ? "active-must" : ""}" data-react-id="${escapeHtml(place.id)}" data-react-val="must_do" type="button" aria-pressed="${reaction === "must_do"}">Must Do</button>
          <button class="reaction-pill ${reaction === "maybe" ? "active-maybe" : ""}" data-react-id="${escapeHtml(place.id)}" data-react-val="maybe" type="button" aria-pressed="${reaction === "maybe"}">Maybe</button>
        </div>
      ` : ""}

      ${isNoteOpen ? `
        <div class="wl-inline-pop">
          <input class="wl-pop-input" type="text" data-save-note-input="${escapeHtml(place.id)}" value="${escapeHtml(note)}" placeholder="Reservation #, arrival tip, dish to try...">
          <button class="btn btn-sm btn-primary" data-save-note-btn="${escapeHtml(place.id)}" type="button">Save</button>
        </div>
      ` : ""}

      ${isMoveOpen ? `
        <div class="wl-inline-pop">
          <select class="wl-pop-select" data-move-day-sel="${escapeHtml(place.id)}" aria-label="Choose day">
            ${days.map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === colDayId ? "selected" : ""}>${escapeHtml(d.label)}</option>`).join("")}
            <option value="unassigned" ${colDayId === "unassigned" ? "selected" : ""}>Unassigned</option>
          </select>
          <select class="wl-pop-select" data-move-slot-sel="${escapeHtml(place.id)}" aria-label="Choose time">
            ${MATRIX_SLOTS.map((s) => `<option value="${s}" ${s === slotName ? "selected" : ""}>${s}</option>`).join("")}
          </select>
          <button class="btn btn-sm btn-primary" data-apply-move="${escapeHtml(place.id)}" type="button">Move</button>
        </div>
      ` : ""}
    </div>
  `;
}

export function renderItineraryStudio({ onOpenPdf, onShortlistChange, onReturnToGlobe } = {}) {
  lastCallbacks = {
    onOpenPdf: onOpenPdf || lastCallbacks.onOpenPdf,
    onShortlistChange: onShortlistChange || lastCallbacks.onShortlistChange,
    onReturnToGlobe: onReturnToGlobe || lastCallbacks.onReturnToGlobe
  };
  const ctx = getActiveWalklistContext();
  const isReadOnly = ctx.isReadOnly;

  if (!isReadOnly) {
    syncStayNightsDefaults(false);
    refreshAutoTripTitle();
  }

  const itin = ctx.itinerary;
  const titleInput = document.getElementById("tripTitleInput");
  const startInput = document.getElementById("tripStartInput");
  const endInput = document.getElementById("tripEndInput");
  const metricsEl = document.getElementById("studioMetrics");
  const staysEl = document.getElementById("staysAnchorStrip");
  const mobileTabsEl = document.getElementById("mobileDayTabs");
  const railEl = document.getElementById("unassignedRail");
  const matrixWrap = document.getElementById("scheduleMatrixWrap");
  const workspaceEl = document.getElementById("walklistWorkspace");
  const emptyStateEl = document.getElementById("walklistEmptyState");
  const clearBtn = document.getElementById("clearWalklistBtn");
  const sharedBanner = document.getElementById("sharedTripBanner");
  const sharedBannerTitle = document.getElementById("sharedBannerTitle");

  if (!matrixWrap || !railEl) return;

  // Toggle Shared Read-Only Banner & editing controls
  if (sharedBanner) {
    sharedBanner.style.display = isReadOnly ? "flex" : "none";
    if (sharedBannerTitle) sharedBannerTitle.textContent = itin.title || "Shared Walklist";
  }
  titleInput.value = itin.title || "Your Trip, On Foot";
  startInput.value = itin.startDate || "";
  endInput.value = itin.endDate || "";
  titleInput.readOnly = isReadOnly;
  startInput.disabled = isReadOnly;
  endInput.disabled = isReadOnly;

  const stays = ctx.stays;
  const unassignedIds = ctx.unassignedIds;
  const scheduledCount = (itin.days || []).reduce((n, d) => n + (d.itemIds?.length || 0), 0);
  const isWalklistEmpty = !isReadOnly && stays.length === 0 && scheduledCount === 0 && unassignedIds.length === 0;

  // Hide/show actions cleanly for Read-Only and Empty states
  const setVis = (id, show) => {
    const el = document.getElementById(id);
    if (el) el.style.display = show ? "" : "none";
  };
  setVis("openCustomStopBtn", !isReadOnly);
  setVis("toggleDayMapBtn", !isWalklistEmpty);
  setVis("shareTripBtn", !isReadOnly && !isWalklistEmpty);
  setVis("exportMapsBtn", !isWalklistEmpty);
  setVis("previewPdfBtn", !isWalklistEmpty);
  setVis("autoArrangeBtn", !isReadOnly && !isWalklistEmpty);

  if (clearBtn) {
    clearBtn.disabled = isReadOnly || isWalklistEmpty;
    clearBtn.style.display = (!isReadOnly && !isWalklistEmpty) ? "" : "none";
  }

  // 1. Top 4 Telemetry Metrics (Hidden cleanly when Walklist is empty so zero-value cards never clutter the empty state)
  const b = computeWalklistBudget();
  if (metricsEl) {
    metricsEl.style.display = isWalklistEmpty ? "none" : "";
    metricsEl.innerHTML = isWalklistEmpty ? "" : `
      <div class="studio-metric-box">
        <div class="studio-metric-lbl">Trip Length</div>
        <div class="studio-metric-val telemetry-num">${b.tripDays} Days &middot; ${b.stayNightsSum} Nights</div>
      </div>
      <div class="studio-metric-box">
        <div class="studio-metric-lbl">Stays Total</div>
        <div class="studio-metric-val telemetry-num">$${b.staysTotal.toLocaleString()}</div>
      </div>
      <div class="studio-metric-box">
        <div class="studio-metric-lbl">Dining &amp; Sights</div>
        <div class="studio-metric-val telemetry-num">$${b.activitiesTotal.toLocaleString()}</div>
      </div>
      <div class="studio-metric-box highlight">
        <div class="studio-metric-lbl">Est. Trip Total</div>
        <div class="studio-metric-val telemetry-num">$${b.tripTotal.toLocaleString()} <span class="metric-per-day">&middot; ~$${b.perDay.toLocaleString()}/day</span></div>
      </div>
    `;
  }

  // Calm Walklist Empty State when 0 stays, 0 scheduled stops, and 0 unassigned items
  if (isWalklistEmpty) {
    dayMapVisible = false;
    const dayMapPanel = document.getElementById("dayMapPanel");
    if (dayMapPanel) dayMapPanel.style.display = "none";
    if (staysEl) staysEl.style.display = "none";
    if (mobileTabsEl) mobileTabsEl.style.display = "none";
    if (workspaceEl) workspaceEl.style.display = "none";
    if (emptyStateEl) emptyStateEl.style.display = "flex";
    const toggleBtn = document.getElementById("toggleDayMapBtn");
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", "false");
      toggleBtn.classList.remove("btn-primary");
      const span = toggleBtn.querySelector("span");
      if (span) span.textContent = "Day Map";
    }
    return;
  }

  if (emptyStateEl) emptyStateEl.style.display = "none";
  if (staysEl) staysEl.style.display = "";
  if (mobileTabsEl) mobileTabsEl.style.display = "";
  if (workspaceEl) workspaceEl.style.display = "";

  // 2. Dedicated "Where You're Staying" Anchor Strip
  if (staysEl) {
    staysEl.style.display = (isReadOnly && !stays.length) ? "none" : "";
    staysEl.innerHTML = `
      <div class="stays-anchor-head">
        <div class="stays-anchor-title-group">
          <h2 class="stays-anchor-title">Where You're Staying</h2>
          <span class="stays-anchor-sub ${stays.length ? "telemetry-num" : ""}">${stays.length ? `${stays.length} ${stays.length === 1 ? "stay" : "stays"} · ${b.stayNightsSum} total nights · $${b.staysTotal.toLocaleString()}` : "Pin your hotel or hostel here to calculate multi-night totals."}</span>
        </div>
        ${!isReadOnly ? `<button id="addCustomStayBtn" class="btn btn-sm" type="button">+ Custom Stay</button>` : ""}
      </div>
      ${stays.length ? `
        <div class="stays-anchor-grid">
          ${stays.map((h) => {
            const nts = ctx.getStayNights(h.id);
            const rate = Number(h.est_cost_usd || 0);
            const sub = rate * nts;
            return `
              <div class="stay-anchor-card" data-stay-id="${escapeHtml(h.id)}">
                ${renderMedallionHtml(h, "sm")}
                <div class="stay-anchor-info">
                  <div class="stay-anchor-name">${escapeHtml(h.name)}</div>
                  <div class="stay-anchor-meta">
                    <span>${escapeHtml(sanitizeConsumerLabel(h.guide_label))}</span>
                    <span class="wl-dot">&middot;</span>
                    <span class="telemetry-num">$${rate.toLocaleString()}/nt</span>
                  </div>
                </div>
                <div class="stay-nights-stepper" aria-label="Nights at ${escapeHtml(h.name)}">
                  ${!isReadOnly ? `<button class="nts-btn" data-nts-delta="-1" data-nts-id="${escapeHtml(h.id)}" type="button" ${nts <= 1 ? "disabled" : ""} aria-label="Decrease nights">&minus;</button>` : ""}
                  <span class="nts-val telemetry-num">${nts} ${nts === 1 ? "nt" : "nts"}</span>
                  ${!isReadOnly ? `<button class="nts-btn" data-nts-delta="1" data-nts-id="${escapeHtml(h.id)}" type="button" aria-label="Increase nights">+</button>` : ""}
                </div>
                <div class="stay-subtotal telemetry-num">$${sub.toLocaleString()}</div>
                ${!isReadOnly ? `
                  <button class="wl-icon-btn danger" data-remove-item="${escapeHtml(h.id)}" type="button" title="Remove stay" aria-label="Remove stay">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                ` : ""}
              </div>
            `;
          }).join("")}
        </div>
      ` : ""}
    `;

    if (!isReadOnly) {
      staysEl.querySelector("#addCustomStayBtn")?.addEventListener("click", () => {
        openCustomStopModal({ defaultCat: "stay" });
      });
      staysEl.querySelectorAll("[data-nts-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sid = btn.dataset.ntsId;
          const next = getStayNights(sid) + Number(btn.dataset.ntsDelta);
          setStayNights(sid, next);
          renderItineraryStudio(lastCallbacks);
        });
      });
      staysEl.querySelectorAll("[data-remove-item]").forEach((btn) => {
        btn.addEventListener("click", () => {
          removeWalklistItem(btn.dataset.removeItem);
          if (onShortlistChange) onShortlistChange();
          renderItineraryStudio(lastCallbacks);
        });
      });
    }
  }

  // 3. Mobile Horizontal Day Pill Selector (< 1024px)
  const validMobileTabs = isReadOnly
    ? ["all", ...(unassignedIds.length ? ["unassigned"] : []), ...itin.days.map((d) => d.id)]
    : ["all", "unassigned", ...itin.days.map((d) => d.id)];
  if (!validMobileTabs.includes(itin.mobileActiveCol)) itin.mobileActiveCol = "all";

  if (mobileTabsEl) {
    mobileTabsEl.innerHTML = [
      `<button class="mobile-day-tab ${itin.mobileActiveCol === "all" ? "active" : ""}" data-mob-col="all" type="button">All Days</button>`,
      ...((!isReadOnly || unassignedIds.length > 0)
        ? [`<button class="mobile-day-tab ${itin.mobileActiveCol === "unassigned" ? "active" : ""}" data-mob-col="unassigned" type="button">Unassigned (${unassignedIds.length})</button>`]
        : []),
      ...itin.days.map((d) => `
        <button class="mobile-day-tab ${itin.mobileActiveCol === d.id ? "active" : ""}" data-mob-col="${escapeHtml(d.id)}" type="button">${escapeHtml(d.label)} (${d.itemIds.length})</button>
      `)
    ].join("");

    mobileTabsEl.querySelectorAll("[data-mob-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        itin.mobileActiveCol = btn.dataset.mobCol;
        if (!isReadOnly) persistItinerary();
        renderItineraryStudio(lastCallbacks);
      });
    });
  }

  // 4. Left Collapsible Unassigned Rail (260px; hidden cleanly in read-only when empty)
  const hideRail = isReadOnly && unassignedIds.length === 0;
  if (workspaceEl) {
    workspaceEl.classList.toggle("rail-collapsed", !hideRail && Boolean(itin.railCollapsed));
    workspaceEl.classList.toggle("rail-hidden", hideRail);
    workspaceEl.dataset.mobileTab = itin.mobileActiveCol;
  }

  railEl.style.display = hideRail ? "none" : "";
  railEl.innerHTML = `
    <div class="rail-head">
      <div class="rail-title-group">
        <h3 class="rail-title">Unassigned</h3>
        <span class="rail-count telemetry-num">${unassignedIds.length}</span>
      </div>
      <div class="rail-head-actions">
        ${!isReadOnly ? `
          <button id="railCustomStopBtn" class="wl-icon-btn" type="button" title="Add Custom Stop" aria-label="Add Custom Stop">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
        ` : ""}
        <button id="toggleRailBtn" class="wl-icon-btn desktop-only" type="button" title="${itin.railCollapsed ? "Expand unassigned rail" : "Collapse unassigned rail"}" aria-label="Toggle unassigned rail">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            ${itin.railCollapsed ? `<polyline points="9 18 15 12 9 6"/>` : `<polyline points="15 18 9 12 15 6"/>`}
          </svg>
        </button>
      </div>
    </div>
    <div class="rail-list" data-drop-day="unassigned" data-drop-slot="">
      ${unassignedIds.length
        ? unassignedIds.map((id) => {
            const p = ctx.getPlaceById(id);
            return p ? renderWalklistCardHtml(p, itin.itemMeta[id] || {}, "unassigned", "", ctx) : "";
          }).join("")
        : `<div class="rail-empty">All stops scheduled! Save spots in Explore or tap <strong>+ Custom Stop</strong>.</div>`}
    </div>
  `;

  railEl.querySelector("#toggleRailBtn")?.addEventListener("click", () => {
    itin.railCollapsed = !itin.railCollapsed;
    if (!isReadOnly) persistItinerary();
    renderItineraryStudio(lastCallbacks);
  });
  railEl.querySelector("#railCustomStopBtn")?.addEventListener("click", () => {
    openCustomStopModal({ dayId: "unassigned" });
  });

  // 5. Main Vertical Schedule Matrix (Sticky X-Axis: Morning | Afternoon | Evening; Y-Axis: Days)
  const matrixHtml = `
    <div class="matrix-x-header" aria-hidden="true">
      <div class="matrix-x-col">${ICON_MORNING}<span>Morning</span></div>
      <div class="matrix-x-col">${ICON_AFTERNOON}<span>Afternoon</span></div>
      <div class="matrix-x-col">${ICON_EVENING}<span>Evening</span></div>
    </div>

    <div class="matrix-days-list">
      ${itin.days.map((day, dIdx) => {
        const buckets = getDaySlotBuckets(day);
        const dayCost = computeDayCost(day.itemIds);
        const move = computeDayMovementSummary(day);
        const mobVisible = itin.mobileActiveCol === "all" || itin.mobileActiveCol === day.id;

        // Track previous stop across Morning -> Afternoon -> Evening for cross-slot connectors
        let prevStopInDay = null;

        const cellsHtml = MATRIX_SLOTS.map((slot) => {
          const list = buckets[slot];
          let inner = "";
          if (list.length) {
            list.forEach(({ place, meta }, idxInSlot) => {
              if (prevStopInDay) {
                inner += renderConnectorHtml(
                  computeLegConnector(prevStopInDay, place, { sameSlot: idxInSlot > 0 })
                );
              }
              inner += renderWalklistCardHtml(place, meta, day.id, slot, ctx);
              prevStopInDay = place;
            });
          } else {
            inner = `<div class="cell-empty-hint">${isReadOnly ? "Open time" : "Drop here"}</div>`;
          }

          return `
            <div class="matrix-cell" data-drop-day="${escapeHtml(day.id)}" data-drop-slot="${slot}">
              <div class="matrix-cell-head">
                <span class="cell-mobile-slot">${SLOT_ICONS[slot]}<span>${slot}</span></span>
                ${!isReadOnly ? `<button class="cell-add-btn" data-add-cell-day="${escapeHtml(day.id)}" data-add-cell-slot="${slot}" type="button" title="Add custom stop to ${escapeHtml(day.label)} ${slot}" aria-label="Add custom stop to ${escapeHtml(day.label)} ${slot}">+</button>` : ""}
              </div>
              <div class="matrix-cell-cards">${inner}</div>
            </div>
          `;
        }).join("");

        const movePillHtml = move.label
          ? (move.mode === "walk" || move.mode === "mixed")
            ? `<span class="day-stat-pill walk">${ICON_WALK}<span class="telemetry-num">${escapeHtml(move.label)}</span></span>`
            : move.mode === "transit"
              ? `<span class="day-stat-pill transit">${ICON_TRANSIT}<span class="telemetry-num">${escapeHtml(move.label)}</span></span>`
              : `<span class="day-stat-pill stops telemetry-num">${escapeHtml(move.label)}</span>`
          : "";

        return `
          <article class="day-band ${mobVisible ? "mob-visible" : ""}" data-day-band="${escapeHtml(day.id)}">
            <div class="day-band-head">
              <div class="day-band-left">
                <span class="day-pill-badge">${escapeHtml(day.label)}</span>
                ${isReadOnly
                  ? `<span class="day-theme-readonly">${escapeHtml(day.theme || "")}</span>`
                  : `<input
                      class="day-theme-input"
                      type="text"
                      data-day-theme="${escapeHtml(day.id)}"
                      placeholder="Neighborhood theme (e.g. Old Town & Riverside)..."
                      value="${escapeHtml(day.theme || "")}">`}
              </div>
              <div class="day-band-meta">
                ${movePillHtml}
                <span class="day-stat-pill cost telemetry-num">$${dayCost.toLocaleString()} est.</span>
                <button class="day-maps-btn" data-open-day-maps="${escapeHtml(day.id)}" type="button" title="Open ${escapeHtml(day.label)} walking route in Google Maps" aria-label="Open ${escapeHtml(day.label)} in Google Maps">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>
                  </svg>
                  <span>Open Day in Maps</span>
                </button>
                ${!isReadOnly ? `
                  <div class="day-band-actions">
                    <button class="wl-icon-btn" data-day-move="${escapeHtml(day.id)}" data-delta="-1" type="button" ${dIdx === 0 ? "disabled" : ""} title="Move day up" aria-label="Move day up">&uarr;</button>
                    <button class="wl-icon-btn" data-day-move="${escapeHtml(day.id)}" data-delta="1" type="button" ${dIdx === itin.days.length - 1 ? "disabled" : ""} title="Move day down" aria-label="Move day down">&darr;</button>
                    <button class="wl-icon-btn danger" data-day-delete="${escapeHtml(day.id)}" type="button" ${itin.days.length <= 1 ? "disabled" : ""} title="Delete day" aria-label="Delete day">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                  </div>
                ` : ""}
              </div>
            </div>

            <div class="day-band-cells">${cellsHtml}</div>
          </article>
        `;
      }).join("")}
    </div>

    ${!isReadOnly ? `
      <div class="add-day-footer">
        <button id="addAnotherDayBtn" class="btn btn-sm" type="button">+ Add Another Day</button>
      </div>
    ` : ""}
  `;

  matrixWrap.innerHTML = matrixHtml;

  // Bind workspace events cleanly (read-only routes + reactions vs full editing)
  bindWorkspaceInteractions(workspaceEl, ctx);
  renderDayMapPreview();
}

function bindWorkspaceInteractions(root, ctx) {
  const itin = ctx.itinerary;

  // Per-day quick Google Maps walking route (available in both Editable & Shared Read-Only modes!)
  root.querySelectorAll("[data-open-day-maps]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const day = itin.days.find((d) => d.id === btn.dataset.openDayMaps);
      if (day) openDayInGoogleMaps(day, ctx.stays, getOrderedDayStops);
    });
  });

  // Read-only local reaction pills ("Must Do" / "Maybe" stored in sessionStorage)
  if (ctx.isReadOnly) {
    root.querySelectorAll("[data-react-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleSharedReaction(ctx.hashKey, btn.dataset.reactId, btn.dataset.reactVal);
        renderItineraryStudio(lastCallbacks);
      });
    });
    return;
  }

  // Day Theme edits
  root.querySelectorAll("[data-day-theme]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const d = itin.days.find((x) => x.id === inp.dataset.dayTheme);
      if (d) { d.theme = inp.value; persistItinerary(); }
    });
  });

  // Move / Delete Day
  root.querySelectorAll("[data-day-move]").forEach((btn) => {
    btn.addEventListener("click", () => {
      moveDayRow(btn.dataset.dayMove, Number(btn.dataset.delta));
      renderItineraryStudio(lastCallbacks);
    });
  });
  root.querySelectorAll("[data-day-delete]").forEach((btn) => {
    btn.addEventListener("click", () => {
      deleteDayRow(btn.dataset.dayDelete);
      renderItineraryStudio(lastCallbacks);
    });
  });

  // Add Another Day
  root.querySelector("#addAnotherDayBtn")?.addEventListener("click", () => {
    const nextNum = itin.days.length + 1;
    itin.days.push({
      id: `day_${Date.now().toString(36)}`,
      label: `Day ${nextNum}`,
      theme: "Neighborhood Discovery",
      itemIds: []
    });
    syncStayNightsDefaults(true);
    persistItinerary();
    renderItineraryStudio(lastCallbacks);
    showToast(`Added Day ${nextNum}`);
  });

  // Per-cell + Custom Stop triggers
  root.querySelectorAll("[data-add-cell-day]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openCustomStopModal({ dayId: btn.dataset.addCellDay, slot: btn.dataset.addCellSlot });
    });
  });

  // Quick Assign from Unassigned Rail -> respects meal pacing when possible
  root.querySelectorAll("[data-quick-assign]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.quickAssign;
      const place = getShortlistPlaceById(pid);
      if (!place) return;
      const pacing = getFoodPacingType(place);
      let chosenDay = itin.days[0];
      let chosenSlot = normalizeMatrixSlot(defaultSlotForPlace(place), place);

      if (pacing === "savory_meal") {
        const preferred = getSavoryPreferredSlots(place);
        const subType = getPlaceSubType(place);
        let found = null;
        for (const allowSameSubType of [false, true]) {
          for (const d of itin.days) {
            const buckets = getDaySlotBuckets(d);
            const daySavories = MATRIX_SLOTS.flatMap((s) => buckets[s].map((x) => x.place)).filter((x) => getFoodPacingType(x) === "savory_meal");
            if (!allowSameSubType && daySavories.some((x) => getPlaceSubType(x) === subType)) continue;
            for (const s of preferred) {
              const hasSavoryInSlot = buckets[s].some((x) => getFoodPacingType(x.place) === "savory_meal");
              if (!hasSavoryInSlot) {
                found = { day: d, slot: s };
                break;
              }
            }
            if (found) break;
          }
          if (found) break;
        }
        if (found) {
          chosenDay = found.day;
          chosenSlot = found.slot;
        } else {
          for (const d of itin.days) {
            if (d.itemIds.length < chosenDay.itemIds.length) chosenDay = d;
          }
          chosenSlot = preferred[0];
        }
      } else {
        for (const d of itin.days) {
          if (d.itemIds.length < chosenDay.itemIds.length) chosenDay = d;
        }
      }

      moveItemToCell(pid, chosenDay.id, chosenSlot);
      renderItineraryStudio(lastCallbacks);
      showToast(`Added "${place.name}" to ${chosenDay.label} ${chosenSlot}`);
    });
  });

  // Inline Note Popover
  root.querySelectorAll("[data-toggle-note]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.toggleNote;
      openNoteCardId = openNoteCardId === id ? null : id;
      openMoveCardId = null;
      renderItineraryStudio(lastCallbacks);
    });
  });
  root.querySelectorAll("[data-save-note-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.saveNoteBtn;
      const inp = root.querySelector(`[data-save-note-input="${CSS.escape(id)}"]`);
      itin.itemMeta[id] = { ...(itin.itemMeta[id] || {}), note: (inp?.value || "").trim() };
      openNoteCardId = null;
      persistItinerary();
      renderItineraryStudio(lastCallbacks);
    });
  });

  // Inline Move Popover (Day + Time Slot)
  root.querySelectorAll("[data-toggle-move]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.toggleMove;
      openMoveCardId = openMoveCardId === id ? null : id;
      openNoteCardId = null;
      renderItineraryStudio(lastCallbacks);
    });
  });
  root.querySelectorAll("[data-apply-move]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.applyMove;
      const daySel = root.querySelector(`[data-move-day-sel="${CSS.escape(id)}"]`);
      const slotSel = root.querySelector(`[data-move-slot-sel="${CSS.escape(id)}"]`);
      openMoveCardId = null;
      moveItemToCell(id, daySel?.value || "unassigned", slotSel?.value || "Morning");
      renderItineraryStudio(lastCallbacks);
    });
  });

  // Remove Item
  root.querySelectorAll("[data-remove-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      removeWalklistItem(btn.dataset.removeItem);
      if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
      renderItineraryStudio(lastCallbacks);
    });
  });

  // HTML5 Drag & Drop across Unassigned Rail and Day x Time Matrix Cells
  let draggedId = null;
  root.querySelectorAll(".wl-card").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      draggedId = card.dataset.itemId;
      card.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", draggedId);
    });
    card.addEventListener("dragend", () => {
      draggedId = null;
      card.classList.remove("dragging");
      root.querySelectorAll(".drag-over").forEach((el) => el.classList.remove("drag-over"));
    });
    card.addEventListener("dragover", (e) => e.preventDefault());
    card.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = draggedId || e.dataTransfer.getData("text/plain");
      if (!id || id === card.dataset.itemId) return;
      moveItemToCell(id, card.dataset.dayId, card.dataset.slot || null, card.dataset.itemId);
      renderItineraryStudio(lastCallbacks);
    });
  });

  root.querySelectorAll("[data-drop-day]").forEach((zone) => {
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", (e) => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
      const id = draggedId || e.dataTransfer.getData("text/plain");
      if (!id) return;
      moveItemToCell(id, zone.dataset.dropDay, zone.dataset.dropSlot || null, null);
      renderItineraryStudio(lastCallbacks);
    });
  });
}

function buildClearSummaryText() {
  const staysCount = getShortlistedStays().length;
  const stopsCount = getShortlistedActivities().length;
  const parts = [];
  if (stopsCount > 0) parts.push(`${stopsCount} ${stopsCount === 1 ? "stop" : "stops"}`);
  if (staysCount > 0) parts.push(`${staysCount} ${staysCount === 1 ? "stay" : "stays"}`);
  if (parts.length === 2) {
    return `This will remove ${parts[0]}, ${parts[1]}, and any custom notes from your Walklist.`;
  }
  if (parts.length === 1) {
    return `This will remove ${parts[0]} and any custom notes from your Walklist.`;
  }
  return "This will clear all saved stops, stays, and custom notes from your Walklist.";
}

function openClearWalklistModal() {
  const modal = document.getElementById("clearWalklistModal");
  const summaryEl = document.getElementById("clearWalklistSummary");
  const checkEl = document.getElementById("clearReturnGlobeCheck");
  if (!modal) return;
  if (summaryEl) summaryEl.textContent = buildClearSummaryText();
  if (checkEl) checkEl.checked = false;
  modal.classList.add("open");
}

function executeClearWalklistWithUndo(shouldReturnToGlobe) {
  lastUndoSnapshot = snapshotWalklistState();
  openNoteCardId = null;
  openMoveCardId = null;
  dayMapVisible = false;

  clearWalklist({ clearSelectedCity: shouldReturnToGlobe });

  if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
  renderItineraryStudio(lastCallbacks);

  if (shouldReturnToGlobe && lastCallbacks.onReturnToGlobe) {
    lastCallbacks.onReturnToGlobe();
  }

  const snapshotRef = lastUndoSnapshot;
  showToast("Walklist cleared — ready for a new trip", {
    duration: 6000,
    actionLabel: "Undo",
    onAction: () => {
      if (!snapshotRef) return;
      restoreWalklistState(snapshotRef);
      lastUndoSnapshot = null;
      if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
      renderItineraryStudio(lastCallbacks);
      showToast("Walklist restored.");
    }
  });
}

export function bindItineraryToolbar({ onOpenPdf, onShortlistChange, onReturnToGlobe }) {
  lastCallbacks = { onOpenPdf, onShortlistChange, onReturnToGlobe };
  const titleInput = document.getElementById("tripTitleInput");
  const startInput = document.getElementById("tripStartInput");
  const endInput = document.getElementById("tripEndInput");

  titleInput?.addEventListener("input", () => {
    appState.itinerary.title = titleInput.value;
    appState.itinerary.titleCustomized = true;
    persistItinerary();
  });
  startInput?.addEventListener("change", () => {
    appState.itinerary.startDate = startInput.value;
    persistItinerary();
  });
  endInput?.addEventListener("change", () => {
    appState.itinerary.endDate = endInput.value;
    persistItinerary();
  });

  document.getElementById("clearWalklistBtn")?.addEventListener("click", () => {
    document.getElementById("exportMapsMenu")?.classList.remove("open");
    document.getElementById("exportMapsBtn")?.setAttribute("aria-expanded", "false");
    openClearWalklistModal();
  });
  document.getElementById("confirmClearWalklistBtn")?.addEventListener("click", () => {
    const checkEl = document.getElementById("clearReturnGlobeCheck");
    const shouldReturn = Boolean(checkEl?.checked);
    document.getElementById("clearWalklistModal")?.classList.remove("open");
    executeClearWalklistWithUndo(shouldReturn);
  });

  document.getElementById("emptyExploreGlobeBtn")?.addEventListener("click", () => {
    if (lastCallbacks.onReturnToGlobe) lastCallbacks.onReturnToGlobe();
  });
  document.getElementById("emptyAddCustomBtn")?.addEventListener("click", () => {
    openCustomStopModal({});
  });

  document.getElementById("openCustomStopBtn")?.addEventListener("click", () => {
    openCustomStopModal({});
  });

  document.getElementById("toggleDayMapBtn")?.addEventListener("click", () => {
    dayMapVisible = !dayMapVisible;
    renderDayMapPreview();
  });

  document.getElementById("autoArrangeBtn")?.addEventListener("click", () => {
    document.getElementById("exportMapsMenu")?.classList.remove("open");
    document.getElementById("exportMapsBtn")?.setAttribute("aria-expanded", "false");
    autoArrangeItinerary();
    renderItineraryStudio(lastCallbacks);
  });

  // Export Maps Dropdown (KML + Open Active Day in Google Maps)
  const exportBtn = document.getElementById("exportMapsBtn");
  const exportMenu = document.getElementById("exportMapsMenu");
  const closeExportMenu = () => {
    exportMenu?.classList.remove("open");
    exportBtn?.setAttribute("aria-expanded", "false");
  };
  exportBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const next = !exportMenu?.classList.contains("open");
    exportMenu?.classList.toggle("open", next);
    exportBtn.setAttribute("aria-expanded", String(next));
  });
  document.addEventListener("click", (e) => {
    if (exportMenu?.classList.contains("open") && !e.target.closest(".export-maps-wrap")) {
      closeExportMenu();
    }
  });

  document.getElementById("downloadKmlBtn")?.addEventListener("click", () => {
    closeExportMenu();
    const ctx = getActiveWalklistContext();
    downloadWalklistKml({
      title: ctx.itinerary.title,
      citySlug: ctx.citySlug,
      stays: ctx.stays,
      days: ctx.itinerary.days,
      getDayStops: getOrderedDayStops,
      getStayNights: ctx.getStayNights
    });
  });

  document.getElementById("openActiveDayMapsBtn")?.addEventListener("click", () => {
    closeExportMenu();
    const ctx = getActiveWalklistContext();
    const days = ctx.itinerary.days || [];
    const targetDay = days.find((d) => d.id === activeDayMapId)
      || days.find((d) => d.itemIds.length > 0)
      || days[0];
    if (targetDay) openDayInGoogleMaps(targetDay, ctx.stays, getOrderedDayStops);
  });

  // Share Trip (Zero-Backend #trip=... compressed link)
  document.getElementById("shareTripBtn")?.addEventListener("click", () => {
    shareActiveWalklist();
  });

  // Shared Read-Only Banner Actions
  document.getElementById("sharedDuplicateBtn")?.addEventListener("click", () => {
    if (!appState.sharedView) return;
    duplicateSharedTripToLocal(appState.sharedView);
    if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
    renderItineraryStudio(lastCallbacks);
    showToast("Duplicated into your Walklist — ready to customize!");
  });

  document.getElementById("sharedExploreGlobeBtn")?.addEventListener("click", () => {
    appState.sharedView = null;
    clearTripHashFromLocation();
    if (lastCallbacks.onReturnToGlobe) lastCallbacks.onReturnToGlobe();
  });

  document.getElementById("previewPdfBtn")?.addEventListener("click", () => {
    if (onOpenPdf) onOpenPdf();
  });

  // Bind Custom Stop Form Submission
  document.getElementById("customStopForm")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const title = (document.getElementById("csTitleInput")?.value || "").trim();
    if (!title) return;

    const catObj = CUSTOM_STOP_CATEGORIES.find((c) => c.id === selectedCustomCatId) || CUSTOM_STOP_CATEGORIES[0];
    const cost = Number(document.getElementById("csCostInput")?.value || 0);
    const locText = (document.getElementById("csLocationInput")?.value || "").trim();
    const note = (document.getElementById("csNoteInput")?.value || "").trim();
    const targetDayId = document.getElementById("csDaySelect")?.value || "unassigned";
    const targetSlot = document.getElementById("csSlotSelect")?.value || "Morning";
    const nights = Number(document.getElementById("csNightsInput")?.value || 1);

    const created = addCustomStopToWalklist({
      name: title,
      customCategory: catObj.id,
      customMedallionId: catObj.medallionId,
      category: catObj.category,
      costUsd: cost,
      locationText: locText,
      note,
      targetDayId,
      targetSlot,
      nights: catObj.id === "stay" ? nights : null
    });

    document.getElementById("customStopModal")?.classList.remove("open");
    if (lastCallbacks.onShortlistChange) lastCallbacks.onShortlistChange();
    renderItineraryStudio(lastCallbacks);
    showToast(`Added "${created.name}" to Walklist`);

    if (locText) {
      geocodeCustomStopInBackground(created, locText);
    }
  });
}

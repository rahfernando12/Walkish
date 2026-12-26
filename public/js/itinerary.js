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
  getShortlistPlaceById,
  getUnassignedItemIds,
  defaultSlotForPlace,
  addCustomStopToWalklist,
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
let lastCallbacks = { onOpenPdf: null, onShortlistChange: null };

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

export function computeLegConnector(fromPlace, toPlace) {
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
    isFar: !isWalk && mins > 25,
    mins,
    label: isWalk ? `${mins} min walk` : `${mins} min transit`,
    shortLabel: isWalk ? `${mins}m walk` : `${mins}m transit`,
    mapsUrl
  };
}

export function getDaySlotBuckets(day) {
  const buckets = { Morning: [], Afternoon: [], Evening: [] };
  const itin = appState.itinerary;
  for (const id of day.itemIds || []) {
    const place = getShortlistPlaceById(id);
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

export function computeStaysTotal() {
  syncStayNightsDefaults(false);
  return getShortlistedStays().reduce((sum, s) => {
    return sum + Number(s.est_cost_usd || 0) * getStayNights(s.id);
  }, 0);
}

export function computeDayCost(itemIds) {
  let sum = 0;
  for (const id of itemIds || []) {
    const p = getShortlistPlaceById(id);
    if (p && !isStayPlace(p)) sum += Number(p.est_cost_usd || 0);
  }
  return sum;
}

export function computeActivitiesTotal() {
  let total = 0;
  for (const day of appState.itinerary.days || []) {
    total += computeDayCost(day.itemIds);
  }
  return total;
}

export function computeTotalTripCost() {
  return computeStaysTotal() + computeActivitiesTotal();
}

export function computeWalklistBudget() {
  const tripDays = Math.max(1, (appState.itinerary.days || []).length);
  const stays = getShortlistedStays();
  syncStayNightsDefaults(false);
  const stayNightsSum = stays.length
    ? stays.reduce((s, h) => s + getStayNights(h.id), 0)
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

function nearestNeighborOrder(places) {
  if (places.length <= 2) return places;
  const remaining = [...places];
  const ordered = [remaining.shift()];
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

/**
 * Geographic K-Means Neighborhood Auto-Arrange:
 * - Keeps stays anchored in "Where You're Staying" (never scattered into Day 1 slots)
 * - Clusters geocoded dining & sights into K compact neighborhood days (~1.5 km locality)
 * - Sequences stops logically across Morning -> Afternoon -> Evening in walking order
 */
export function autoArrangeItinerary() {
  const activities = getShortlistedActivities();
  const stays = getShortlistedStays();
  syncStayNightsDefaults(false);

  if (!activities.length) {
    showToast(stays.length ? "Your stay is anchored—shortlist dining or sights to arrange days." : "Shortlist places in Explore or add a Custom Stop first.");
    return;
  }

  const days = appState.itinerary.days;
  for (const d of days) d.itemIds = [];

  const geoItems = activities.filter(hasRealCoords);
  const nonGeoItems = activities.filter((p) => !hasRealCoords(p));
  const K = Math.min(days.length, Math.max(1, Math.ceil(activities.length / 2)));

  let dayClusters = Array.from({ length: K }, () => []);

  if (geoItems.length <= K) {
    geoItems.forEach((p, i) => dayClusters[i % K].push(p));
  } else {
    // Deterministic farthest-first seeding for clean geographic neighborhood clusters
    const sortedGeo = [...geoItems].sort((a, b) => Number(a.lat) - Number(b.lat) || Number(a.lon) - Number(b.lon));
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

    // 10 iterations of geographic K-means refinement
    let assignments = new Array(geoItems.length).fill(0);
    for (let iter = 0; iter < 10; iter++) {
      const nextClusters = Array.from({ length: K }, () => []);
      for (let i = 0; i < geoItems.length; i++) {
        const p = geoItems[i];
        let bestK = 0;
        let bestD = Infinity;
        for (let k = 0; k < K; k++) {
          const d = haversineKm(centroids[k].lat, centroids[k].lon, Number(p.lat), Number(p.lon));
          if (d < bestD) { bestD = d; bestK = k; }
        }
        assignments[i] = bestK;
        nextClusters[bestK].push(p);
      }
      dayClusters = nextClusters;
      for (let k = 0; k < K; k++) {
        if (dayClusters[k].length) {
          centroids[k] = {
            lat: dayClusters[k].reduce((s, p) => s + Number(p.lat), 0) / dayClusters[k].length,
            lon: dayClusters[k].reduce((s, p) => s + Number(p.lon), 0) / dayClusters[k].length
          };
        }
      }
    }
  }

  // Distribute non-geocoded items into the lightest day clusters
  for (const p of nonGeoItems) {
    let minK = 0;
    for (let k = 1; k < dayClusters.length; k++) {
      if (dayClusters[k].length < dayClusters[minK].length) minK = k;
    }
    dayClusters[minK].push(p);
  }

  // Filter empty clusters and sort days largest-first (classic Day 1 anchors)
  const populated = dayClusters.filter((c) => c.length > 0).sort((a, b) => b.length - a.length);

  populated.forEach((cluster, dayIdx) => {
    const day = days[dayIdx];
    if (!day) return;

    const buckets = { Morning: [], Afternoon: [], Evening: [] };
    for (const p of cluster) {
      const slot = normalizeMatrixSlot(defaultSlotForPlace(p), p);
      buckets[slot].push(p);
    }

    // Smooth out heavily skewed single-slot clusters (e.g., 4 Evening restaurants -> move 1 to Afternoon lunch)
    if (buckets.Evening.length >= 3 && buckets.Afternoon.length === 0) {
      buckets.Afternoon.push(buckets.Evening.pop());
    }
    if (buckets.Morning.length >= 3 && buckets.Afternoon.length === 0) {
      buckets.Afternoon.push(buckets.Morning.pop());
    }

    for (const slot of MATRIX_SLOTS) {
      const ordered = nearestNeighborOrder(buckets[slot]);
      for (const p of ordered) {
        day.itemIds.push(p.id);
        appState.itinerary.itemMeta[p.id] = {
          ...(appState.itinerary.itemMeta[p.id] || {}),
          slot
        };
      }
    }
  });

  persistItinerary();
  showToast(`Clustered ${activities.length} nearby stops across ${populated.length} ${populated.length === 1 ? "day" : "days"}.`);
}

/* ==========================================================================
   COLLAPSIBLE DAY MAP PREVIEW
   ========================================================================== */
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
    if (span) span.textContent = dayMapVisible ? "Hide Day Map" : "Show Day Map";
  }
  if (!dayMapVisible) return;

  const days = appState.itinerary.days || [];
  if (!days.length) return;
  if (!activeDayMapId || !days.some((d) => d.id === activeDayMapId)) {
    const firstWithStops = days.find((d) => d.itemIds.length > 0);
    activeDayMapId = (firstWithStops || days[0]).id;
  }

  if (tabsEl) {
    tabsEl.innerHTML = days.map((d) => `
      <button class="day-map-tab ${d.id === activeDayMapId ? "active" : ""}" data-day-map-id="${escapeHtml(d.id)}" type="button">
        ${escapeHtml(d.label)} (${d.itemIds.length})
      </button>
    `).join("");

    tabsEl.querySelectorAll("[data-day-map-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeDayMapId = btn.dataset.dayMapId;
        renderDayMapPreview();
      });
    });
  }

  const day = days.find((d) => d.id === activeDayMapId) || days[0];
  const stops = getOrderedDayStops(day);

  if (summaryEl) {
    summaryEl.textContent = stops.length
      ? `${day.label}: ${stops.length} chronological ${stops.length === 1 ? "stop" : "stops"} plotted`
      : `${day.label}: Drop places into this day to preview their walking route`;
  }

  if (!dayMapInstance) {
    dayMapInstance = new WalkishDayMap(canvasEl);
  }
  requestAnimationFrame(() => {
    dayMapInstance.resize();
    dayMapInstance.renderDayStops(stops);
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
  return `
    <div class="connector-row">
      <a class="${cls}" href="${leg.mapsUrl}" target="_blank" rel="noopener noreferrer" title="Open Google Maps directions (${leg.streetKm.toFixed(1)} km)">
        ${icon}
        <span>${escapeHtml(leg.label)}</span>
      </a>
    </div>
  `;
}

function renderWalklistCardHtml(place, meta, colDayId, slotName) {
  const subType = place.isCustom
    ? (place.cuisine_or_type || getSubTypeMeta(getPlaceSubType(place)).label)
    : getSubTypeMeta(getPlaceSubType(place)).label;
  const cost = Number(place.est_cost_usd || 0);
  const costTag = cost > 0 ? `$${Math.round(cost)}` : "Free";
  const note = String(meta?.note || "").trim();
  const isNoteOpen = openNoteCardId === place.id;
  const isMoveOpen = openMoveCardId === place.id;
  const days = appState.itinerary.days || [];

  return `
    <div class="wl-card ${place.isCustom ? "is-custom" : ""}" draggable="true" data-item-id="${escapeHtml(place.id)}" data-day-id="${escapeHtml(colDayId)}" data-slot="${escapeHtml(slotName || "")}">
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
      </div>

      ${note && !isNoteOpen ? `<div class="wl-note-chip">${escapeHtml(note)}</div>` : ""}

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

export function renderItineraryStudio({ onOpenPdf, onShortlistChange } = {}) {
  lastCallbacks = { onOpenPdf, onShortlistChange };
  syncStayNightsDefaults(false);
  refreshAutoTripTitle();

  const itin = appState.itinerary;
  const titleInput = document.getElementById("tripTitleInput");
  const startInput = document.getElementById("tripStartInput");
  const endInput = document.getElementById("tripEndInput");
  const metricsEl = document.getElementById("studioMetrics");
  const staysEl = document.getElementById("staysAnchorStrip");
  const mobileTabsEl = document.getElementById("mobileDayTabs");
  const railEl = document.getElementById("unassignedRail");
  const matrixWrap = document.getElementById("scheduleMatrixWrap");
  const workspaceEl = document.getElementById("walklistWorkspace");

  if (!matrixWrap || !railEl) return;

  titleInput.value = itin.title || "Your Trip, On Foot";
  startInput.value = itin.startDate || "";
  endInput.value = itin.endDate || "";

  // 1. Top 4 Telemetry Metrics (Accurate Multi-Night Stay Math)
  const b = computeWalklistBudget();
  metricsEl.innerHTML = `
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

  // 2. Dedicated "Where You're Staying" Anchor Strip
  const stays = getShortlistedStays();
  if (staysEl) {
    staysEl.innerHTML = `
      <div class="stays-anchor-head">
        <div class="stays-anchor-title-group">
          <h2 class="stays-anchor-title">Where You're Staying</h2>
          <span class="stays-anchor-sub telemetry-num">${stays.length ? `${stays.length} ${stays.length === 1 ? "stay" : "stays"} · ${b.stayNightsSum} total nights · $${b.staysTotal.toLocaleString()}` : "Pin your hotel or hostel here to auto-calculate multi-night totals"}</span>
        </div>
        <button id="addCustomStayBtn" class="btn btn-sm" type="button">+ Custom Stay</button>
      </div>
      ${stays.length ? `
        <div class="stays-anchor-grid">
          ${stays.map((h) => {
            const nts = getStayNights(h.id);
            const rate = Number(h.est_cost_usd || 0);
            const sub = rate * nts;
            return `
              <div class="stay-anchor-card" data-stay-id="${escapeHtml(h.id)}">
                ${renderMedallionHtml(h, "sm")}
                <div class="stay-anchor-info">
                  <div class="stay-anchor-name">${escapeHtml(h.name)}</div>
                  <div class="stay-anchor-meta">
                    <span>${escapeHtml(h.guide_label)}</span>
                    <span class="wl-dot">&middot;</span>
                    <span class="telemetry-num">$${rate.toLocaleString()}/nt</span>
                  </div>
                </div>
                <div class="stay-nights-stepper" aria-label="Nights at ${escapeHtml(h.name)}">
                  <button class="nts-btn" data-nts-delta="-1" data-nts-id="${escapeHtml(h.id)}" type="button" ${nts <= 1 ? "disabled" : ""} aria-label="Decrease nights">&minus;</button>
                  <span class="nts-val telemetry-num">${nts} ${nts === 1 ? "nt" : "nts"}</span>
                  <button class="nts-btn" data-nts-delta="1" data-nts-id="${escapeHtml(h.id)}" type="button" aria-label="Increase nights">+</button>
                </div>
                <div class="stay-subtotal telemetry-num">$${sub.toLocaleString()}</div>
                <button class="wl-icon-btn danger" data-remove-item="${escapeHtml(h.id)}" type="button" title="Remove stay" aria-label="Remove stay">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            `;
          }).join("")}
        </div>
      ` : ""}
    `;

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

  // 3. Mobile Horizontal Day Pill Selector (< 1024px)
  const unassignedIds = getUnassignedItemIds();
  const validMobileTabs = ["all", "unassigned", ...itin.days.map((d) => d.id)];
  if (!validMobileTabs.includes(itin.mobileActiveCol)) itin.mobileActiveCol = "all";

  if (mobileTabsEl) {
    mobileTabsEl.innerHTML = [
      `<button class="mobile-day-tab ${itin.mobileActiveCol === "all" ? "active" : ""}" data-mob-col="all" type="button">All Days</button>`,
      `<button class="mobile-day-tab ${itin.mobileActiveCol === "unassigned" ? "active" : ""}" data-mob-col="unassigned" type="button">Unassigned (${unassignedIds.length})</button>`,
      ...itin.days.map((d) => `
        <button class="mobile-day-tab ${itin.mobileActiveCol === d.id ? "active" : ""}" data-mob-col="${escapeHtml(d.id)}" type="button">${escapeHtml(d.label)} (${d.itemIds.length})</button>
      `)
    ].join("");

    mobileTabsEl.querySelectorAll("[data-mob-col]").forEach((btn) => {
      btn.addEventListener("click", () => {
        itin.mobileActiveCol = btn.dataset.mobCol;
        persistItinerary();
        renderItineraryStudio(lastCallbacks);
      });
    });
  }

  // 4. Left Collapsible Unassigned Rail (260px)
  if (workspaceEl) {
    workspaceEl.classList.toggle("rail-collapsed", Boolean(itin.railCollapsed));
    workspaceEl.dataset.mobileTab = itin.mobileActiveCol;
  }

  railEl.innerHTML = `
    <div class="rail-head">
      <div class="rail-title-group">
        <h3 class="rail-title">Unassigned</h3>
        <span class="rail-count telemetry-num">${unassignedIds.length}</span>
      </div>
      <div class="rail-head-actions">
        <button id="railCustomStopBtn" class="wl-icon-btn" type="button" title="Add Custom Stop" aria-label="Add Custom Stop">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        </button>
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
            const p = getShortlistPlaceById(id);
            return p ? renderWalklistCardHtml(p, itin.itemMeta[id] || {}, "unassigned", "") : "";
          }).join("")
        : `<div class="rail-empty">All stops scheduled! Save spots in Explore or tap <strong>+ Custom Stop</strong>.</div>`}
    </div>
  `;

  railEl.querySelector("#toggleRailBtn")?.addEventListener("click", () => {
    itin.railCollapsed = !itin.railCollapsed;
    persistItinerary();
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
        const walkKm = computeDayWalkKm(day);
        const mobVisible = itin.mobileActiveCol === "all" || itin.mobileActiveCol === day.id;

        // Track previous stop across Morning -> Afternoon -> Evening for cross-slot walking connectors
        let prevStopInDay = null;

        const cellsHtml = MATRIX_SLOTS.map((slot) => {
          const list = buckets[slot];
          let inner = "";
          if (list.length) {
            list.forEach(({ place, meta }) => {
              if (prevStopInDay) {
                inner += renderConnectorHtml(computeLegConnector(prevStopInDay, place));
              }
              inner += renderWalklistCardHtml(place, meta, day.id, slot);
              prevStopInDay = place;
            });
          } else {
            inner = `<div class="cell-empty-hint">Drop here</div>`;
          }

          return `
            <div class="matrix-cell" data-drop-day="${escapeHtml(day.id)}" data-drop-slot="${slot}">
              <div class="matrix-cell-head">
                <span class="cell-mobile-slot">${SLOT_ICONS[slot]}<span>${slot}</span></span>
                <button class="cell-add-btn" data-add-cell-day="${escapeHtml(day.id)}" data-add-cell-slot="${slot}" type="button" title="Add custom stop to ${escapeHtml(day.label)} ${slot}" aria-label="Add custom stop to ${escapeHtml(day.label)} ${slot}">+</button>
              </div>
              <div class="matrix-cell-cards">${inner}</div>
            </div>
          `;
        }).join("");

        return `
          <article class="day-band ${mobVisible ? "mob-visible" : ""}" data-day-band="${escapeHtml(day.id)}">
            <div class="day-band-head">
              <div class="day-band-left">
                <span class="day-pill-badge">${escapeHtml(day.label)}</span>
                <input
                  class="day-theme-input"
                  type="text"
                  data-day-theme="${escapeHtml(day.id)}"
                  placeholder="Neighborhood theme (e.g. Old Town & Riverside)..."
                  value="${escapeHtml(day.theme || "")}">
              </div>
              <div class="day-band-meta">
                ${walkKm > 0.05 ? `<span class="day-stat-pill walk">${ICON_WALK}<span class="telemetry-num">${walkKm.toFixed(1)} km walk</span></span>` : ""}
                <span class="day-stat-pill cost telemetry-num">$${dayCost.toLocaleString()} est.</span>
                <div class="day-band-actions">
                  <button class="wl-icon-btn" data-day-move="${escapeHtml(day.id)}" data-delta="-1" type="button" ${dIdx === 0 ? "disabled" : ""} title="Move day up" aria-label="Move day up">&uarr;</button>
                  <button class="wl-icon-btn" data-day-move="${escapeHtml(day.id)}" data-delta="1" type="button" ${dIdx === itin.days.length - 1 ? "disabled" : ""} title="Move day down" aria-label="Move day down">&darr;</button>
                  <button class="wl-icon-btn danger" data-day-delete="${escapeHtml(day.id)}" type="button" ${itin.days.length <= 1 ? "disabled" : ""} title="Delete day" aria-label="Delete day">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
              </div>
            </div>

            <div class="day-band-cells">${cellsHtml}</div>
          </article>
        `;
      }).join("")}
    </div>

    <div class="add-day-footer">
      <button id="addAnotherDayBtn" class="btn btn-sm" type="button">+ Add Another Day</button>
    </div>
  `;

  matrixWrap.innerHTML = matrixHtml;

  // Bind all workspace events cleanly
  bindWorkspaceInteractions(workspaceEl);
  renderDayMapPreview();
}

function bindWorkspaceInteractions(root) {
  const itin = appState.itinerary;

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

  // Quick Assign from Unassigned Rail -> assigns to lightest day in its natural time slot
  root.querySelectorAll("[data-quick-assign]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.quickAssign;
      const place = getShortlistPlaceById(pid);
      if (!place) return;
      let bestDay = itin.days[0];
      for (const d of itin.days) {
        if (d.itemIds.length < bestDay.itemIds.length) bestDay = d;
      }
      const slot = normalizeMatrixSlot(defaultSlotForPlace(place), place);
      moveItemToCell(pid, bestDay.id, slot);
      renderItineraryStudio(lastCallbacks);
      showToast(`Added "${place.name}" to ${bestDay.label} ${slot}`);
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

export function bindItineraryToolbar({ onOpenPdf, onShortlistChange }) {
  lastCallbacks = { onOpenPdf, onShortlistChange };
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

  document.getElementById("openCustomStopBtn")?.addEventListener("click", () => {
    openCustomStopModal({});
  });

  document.getElementById("toggleDayMapBtn")?.addEventListener("click", () => {
    dayMapVisible = !dayMapVisible;
    renderDayMapPreview();
  });

  document.getElementById("autoArrangeBtn")?.addEventListener("click", () => {
    autoArrangeItinerary();
    renderItineraryStudio(lastCallbacks);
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

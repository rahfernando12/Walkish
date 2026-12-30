/**
 * Walkish Zoom-Adaptive 2D City Map & Itinerary Day Route Map
 * Powered by MapLibre GL JS v6.23.1 + OpenFreeMap Liberty Vector Tiles.
 *
 * Architecture:
 * - Strict coordinate guardrails: excludes approx_location, 0,0, NaN, and >40km outliers.
 * - Core-cluster fitBounds: 10th-90th percentile within 12km of median pin, clamped zoom 11.8..13.8.
 * - Hybrid WebGL GeoJSON Clustering (cluster: true, clusterMaxZoom: 13.5, clusterRadius: 48)
 *   paired with 3 progressive zoom tiers + fast screen-space collision culling (<= 45 DOM markers).
 *   - Tier 1 (< 12.2): Cluster bubbles + up to 12 compact mini-pins (zero wide price pills)
 *   - Tier 2 (12.2 - 13.9): Compact 24-26px category icons (>= 8px gap) + clickable anchor dots
 *   - Tier 3 (>= 14.0): Full shape-coded stays price pills, 30px dining circles, 30px sight squircles
 *     + micro-labels on top non-overlapping spots at zoom >= 15.2
 * - Priority bypass: Shortlisted, Hovered, and Selected pins always render cleanly on top in Terracotta.
 */

import * as maplibregl from "https://unpkg.com/maplibre-gl@6.23.1/dist/maplibre-gl.mjs";
import { isShortlisted, escapeHtml, GUIDE_TIER_MAP, getBuzzTier } from "./state.js";
import { MAP_ICON_FORK_KNIFE, MAP_ICON_LANDMARK, MAP_ICON_BED, ICON_FLAME } from "./icons.js";

export const CARTO_POSITRON_STYLE = "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json";
export const OPENFREEMAP_POSITRON_STYLE = "https://tiles.openfreemap.org/styles/positron";
export const OPENFREEMAP_LIBERTY_STYLE = CARTO_POSITRON_STYLE;
export const MAPLIBRE_VERSION = typeof maplibregl.getVersion === "function"
  ? maplibregl.getVersion()
  : "6.23.1";

const PLACES_SOURCE_ID = "places-source";
const PULSE_SOURCE_ID = "places-hover-pulse-source";
const MAX_DOM_MARKERS = 45;
const COLLISION_PAD_PX = 8;

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, a)));
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.max(0, Math.min(sortedArr.length - 1, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

function placeRankScore(p) {
  const meta = GUIDE_TIER_MAP[p.guide_tier];
  const base = (meta ? meta.rank : 40) * 10;
  const viewBoost = p.annual_views ? Math.min(9, Math.log10(p.annual_views + 1)) : 0;
  return base + viewBoost;
}

function formatStayPillLabel(place, compactTier2 = false) {
  if (compactTier2) return place.price_label || "$$";
  const cost = Number(place.est_cost_usd || 0);
  if (cost >= 40) return `$${Math.round(cost)}`;
  return place.price_label || "$$";
}

function filterPlottablePlaces(places, cityMeta) {
  const candidates = (places || []).filter((p) => {
    if (!p || p.approx_location || p.coord_outlier) return false;
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    if (Math.abs(lat) < 1e-5 && Math.abs(lon) < 1e-5) return false;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
    return true;
  });

  if (!candidates.length) return [];

  const lats = candidates.map((p) => Number(p.lat)).sort((a, b) => a - b);
  const lons = candidates.map((p) => Number(p.lon)).sort((a, b) => a - b);
  const medLat = lats[Math.floor(lats.length / 2)];
  const medLon = lons[Math.floor(lons.length / 2)];

  // Defensive outlier guardrail: exclude > 40 km from city's median valid coordinate cluster
  return candidates.filter((p) => haversineKm(medLat, medLon, Number(p.lat), Number(p.lon)) <= 40.0);
}

function buildPlacesGeoJSON(places) {
  return {
    type: "FeatureCollection",
    features: (places || []).map((p) => ({
      type: "Feature",
      geometry: {
        type: "Point",
        coordinates: [Number(p.lon), Number(p.lat)]
      },
      properties: {
        id: p.id,
        category: p.category,
        shortlisted: isShortlisted(p.id) ? 1 : 0,
        buzz_score: Math.round(Number(p.social?.buzz_score ?? p.buzz_score ?? 0)),
        rank: placeRankScore(p)
      }
    }))
  };
}

export class WalkishCityMap {
  constructor(
    containerEl,
    { fallbackEl = null, onSelectPlace = null, onHoverPlace = null, onUserMoveMap = null } = {}
  ) {
    this.containerEl = containerEl;
    this.fallbackEl = fallbackEl;
    this.onSelectPlace = onSelectPlace;
    this.onHoverPlace = onHoverPlace;
    this.onUserMoveMap = onUserMoveMap;

    this.map = null;
    this.ready = false;
    this.plottablePlaces = [];
    this.placeById = new Map();
    this.markersById = new Map();
    this.activeCityMeta = null;
    this.activeCategory = "all";
    this.pendingSync = null;
    this.hoverPopup = null;
    this.hoveredId = null;
    this.activeId = null;
    this.tileErrorCount = 0;
    this.isProgrammaticMove = false;
  }

  ensureInitialized(centerLon = 2.3522, centerLat = 48.8566, zoom = 12.6) {
    if (this.map) return;

    try {
      this.map = new maplibregl.Map({
        container: this.containerEl,
        style: OPENFREEMAP_LIBERTY_STYLE,
        center: [centerLon, centerLat],
        zoom,
        attributionControl: false
      });
    } catch (err) {
      console.warn("[Walkish] MapLibre init fallback:", err);
      if (this.fallbackEl) this.fallbackEl.classList.add("visible");
      return;
    }

    this.map.addControl(
      new maplibregl.AttributionControl({
        compact: false,
        customAttribution: "© CARTO · © OpenStreetMap contributors"
      }),
      "bottom-right"
    );

    this.hoverPopup = new maplibregl.Popup({
      closeButton: false,
      closeOnClick: false,
      offset: 18,
      className: "walkish-map-popup"
    });

    this.map.on("error", () => {
      this.tileErrorCount++;
      if (!this.ready && this.tileErrorCount >= 3 && this.fallbackEl) {
        this.fallbackEl.classList.add("visible");
      }
    });

    this.map.on("load", () => {
      this.ready = true;
      if (this.fallbackEl) this.fallbackEl.classList.remove("visible");
      this.setupWebGLLayers();
      if (this.pendingSync) {
        const { cityMeta, fit } = this.pendingSync;
        this.pendingSync = null;
        if (fit) this.fitCoreBounds(cityMeta, false);
      }
      this.syncViewportMarkers();
    });

    const handleViewSettled = (e) => {
      if (!this.ready) return;
      this.syncViewportMarkers();
      // Detect manual user pan/zoom (ignore programmatic fitBounds/easeTo)
      const isUser = Boolean(e && e.originalEvent);
      if (isUser && !this.isProgrammaticMove && typeof this.onUserMoveMap === "function") {
        this.onUserMoveMap();
      }
      this.isProgrammaticMove = false;
    };

    this.map.on("moveend", handleViewSettled);
    this.map.on("zoomend", handleViewSettled);
    this.map.on("idle", () => {
      if (this.ready) this.syncViewportMarkers();
    });
  }

  setupWebGLLayers() {
    if (!this.map || this.map.getSource(PLACES_SOURCE_ID)) return;

    this.map.addSource(PLACES_SOURCE_ID, {
      type: "geojson",
      data: buildPlacesGeoJSON(this.plottablePlaces),
      cluster: true,
      clusterMaxZoom: 14,
      clusterRadius: 48
    });

    // Subtle clickable 7px anchor dots for unclustered places (4-tier thermal heat colors under culled DOM pins)
    this.map.addLayer({
      id: "places-anchor-dots",
      type: "circle",
      source: PLACES_SOURCE_ID,
      filter: ["!", ["has", "point_count"]],
      paint: {
        "circle-radius": 4,
        "circle-color": [
          "step",
          ["get", "buzz_score"],
          "#3B82F6",
          50, "#FACC15",
          70, "#F97316",
          90, "#EF4444"
        ],
        "circle-opacity": 0.88,
        "circle-stroke-width": [
          "case",
          ["==", ["get", "shortlisted"], 1], 2.2,
          1.5
        ],
        "circle-stroke-color": [
          "case",
          ["==", ["get", "shortlisted"], 1], "#111827",
          "#FFFFFF"
        ]
      }
    });

    // Legacy regular cluster layer (kept hidden in Social Buzz MVP)
    this.map.addLayer({
      id: "places-clusters",
      type: "circle",
      source: PLACES_SOURCE_ID,
      filter: ["has", "point_count"],
      layout: { visibility: "none" },
      paint: {
        "circle-color": "#111827",
        "circle-radius": [
          "step",
          ["get", "point_count"],
          16,
          10, 20,
          35, 24
        ],
        "circle-stroke-width": 2,
        "circle-stroke-color": "#FFFFFF"
      }
    });

    this.map.addLayer({
      id: "places-cluster-count",
      type: "symbol",
      source: PLACES_SOURCE_ID,
      filter: ["has", "point_count"],
      layout: {
        visibility: "none",
        "text-field": ["get", "point_count_abbreviated"],
        "text-font": ["Open Sans Bold"],
        "text-size": 12
      },
      paint: {
        "text-color": "#FFFFFF"
      }
    });

    // Distinct Charcoal (#111827) +N Cluster Pills (unmistakable from Coral-Rose #FF385C [flame] Buzz pins)
    this.map.addLayer({
      id: "places-social-clusters",
      type: "circle",
      source: PLACES_SOURCE_ID,
      filter: ["has", "point_count"],
      layout: { visibility: "visible" },
      paint: {
        "circle-color": "#111827",
        "circle-opacity": 0.94,
        "circle-radius": [
          "step",
          ["get", "point_count"],
          15,
          10, 18,
          25, 21
        ],
        "circle-stroke-width": 2.5,
        "circle-stroke-color": "#FFFFFF"
      }
    });

    this.map.addLayer({
      id: "places-social-cluster-count",
      type: "symbol",
      source: PLACES_SOURCE_ID,
      filter: ["has", "point_count"],
      layout: {
        visibility: "visible",
        "text-field": ["concat", "+", ["get", "point_count_abbreviated"]],
        "text-font": ["Open Sans Bold"],
        "text-size": 11.5
      },
      paint: {
        "text-color": "#FFFFFF"
      }
    });

    // Hover Pulse Ring in Coral-Rose (visible even when a hovered card's pin is inside a cluster)
    this.map.addSource(PULSE_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] }
    });
    this.map.addLayer({
      id: "places-hover-pulse",
      type: "circle",
      source: PULSE_SOURCE_ID,
      paint: {
        "circle-radius": 22,
        "circle-color": "rgba(255, 56, 92, 0.22)",
        "circle-stroke-width": 2.5,
        "circle-stroke-color": "#FF385C"
      }
    });

    // Cluster Click -> Smooth Zoom into Neighborhood (both regular & Social Buzz clusters)
    const handleClusterClick = async (e) => {
      const feat = e.features?.[0];
      if (!feat) return;
      const clusterId = feat.properties.cluster_id;
      const src = this.map.getSource(PLACES_SOURCE_ID);
      if (!src) return;
      try {
        const expZoom = await src.getClusterExpansionZoom(clusterId);
        this.isProgrammaticMove = true;
        this.map.easeTo({
          center: feat.geometry.coordinates,
          zoom: Math.min(16.2, Math.max(13.6, expZoom + 0.6)),
          duration: 450
        });
      } catch {
        this.isProgrammaticMove = true;
        this.map.easeTo({
          center: feat.geometry.coordinates,
          zoom: Math.min(16.2, this.map.getZoom() + 1.8),
          duration: 450
        });
      }
    };

    for (const clusterLayerId of ["places-clusters", "places-social-clusters"]) {
      this.map.on("click", clusterLayerId, handleClusterClick);
      this.map.on("mouseenter", clusterLayerId, () => {
        this.map.getCanvas().style.cursor = "pointer";
      });
      this.map.on("mouseleave", clusterLayerId, () => {
        this.map.getCanvas().style.cursor = "";
      });
    }

    // Clickable Anchor Dots (for culled nearby spots)
    this.map.on("mouseenter", "places-anchor-dots", (e) => {
      this.map.getCanvas().style.cursor = "pointer";
      const pid = e.features?.[0]?.properties?.id;
      if (pid) {
        this.setHoveredPlace(pid);
        if (this.onHoverPlace) this.onHoverPlace(pid);
      }
    });
    this.map.on("mouseleave", "places-anchor-dots", () => {
      this.map.getCanvas().style.cursor = "";
      if (this.hoveredId && this.hoveredId !== this.activeId) {
        this.setHoveredPlace(null);
        if (this.onHoverPlace) this.onHoverPlace(null);
      }
    });
    this.map.on("click", "places-anchor-dots", (e) => {
      const pid = e.features?.[0]?.properties?.id;
      if (pid && this.onSelectPlace) this.onSelectPlace(pid);
    });
  }

  resize() {
    if (this.map) this.map.resize();
  }

  zoomIn() {
    if (!this.map) return;
    this.isProgrammaticMove = false;
    this.map.zoomIn({ duration: 260 });
    if (typeof this.onUserMoveMap === "function") this.onUserMoveMap();
  }

  zoomOut() {
    if (!this.map) return;
    this.isProgrammaticMove = false;
    this.map.zoomOut({ duration: 260 });
    if (typeof this.onUserMoveMap === "function") this.onUserMoveMap();
  }

  recenter() {
    this.fitCoreBounds(this.activeCityMeta, true);
  }

  getVisibleBounds() {
    if (!this.map || !this.ready) return null;
    const b = this.map.getBounds();
    return {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth()
    };
  }

  getZoom() {
    return this.map ? this.map.getZoom() : 12.6;
  }

  /**
   * Core-Cluster Bounding Box (10th-90th percentile within 12 km of median pin),
   * clamped cleanly to zoom 11.8 .. 13.8 so every city opens on walkable neighborhoods.
   */
  fitCoreBounds(cityMeta = null, animate = true) {
    if (!this.map || !this.ready) return;
    const meta = cityMeta || this.activeCityMeta;
    const valid = this.plottablePlaces;

    if (!valid.length) {
      if (meta && Number.isFinite(meta.lon) && Number.isFinite(meta.lat)) {
        this.isProgrammaticMove = true;
        this.map.easeTo({ center: [Number(meta.lon), Number(meta.lat)], zoom: 12.6, duration: animate ? 480 : 0 });
      }
      return;
    }

    const allLats = valid.map((p) => Number(p.lat)).sort((a, b) => a - b);
    const allLons = valid.map((p) => Number(p.lon)).sort((a, b) => a - b);
    const medLat = allLats[Math.floor(allLats.length / 2)];
    const medLon = allLons[Math.floor(allLons.length / 2)];

    let core = valid.filter((p) => haversineKm(medLat, medLon, Number(p.lat), Number(p.lon)) <= 12.0);
    if (core.length < 3) core = valid;

    if (core.length === 1) {
      this.isProgrammaticMove = true;
      this.map.easeTo({
        center: [Number(core[0].lon), Number(core[0].lat)],
        zoom: 13.4,
        duration: animate ? 480 : 0
      });
      return;
    }

    const coreLats = core.map((p) => Number(p.lat)).sort((a, b) => a - b);
    const coreLons = core.map((p) => Number(p.lon)).sort((a, b) => a - b);

    const south = percentile(coreLats, 0.10);
    const north = percentile(coreLats, 0.90);
    const west = percentile(coreLons, 0.10);
    const east = percentile(coreLons, 0.90);

    const bounds = new maplibregl.LngLatBounds([west, south], [east, north]);
    const cam = this.map.cameraForBounds(bounds, {
      padding: { top: 76, right: 56, bottom: 56, left: 56 }
    });

    this.isProgrammaticMove = true;
    if (cam && cam.center) {
      const clampedZoom = Math.max(11.8, Math.min(13.8, Number(cam.zoom || 12.6)));
      this.map.easeTo({
        center: cam.center,
        zoom: clampedZoom,
        duration: animate ? 520 : 0
      });
    } else {
      this.map.easeTo({ center: [medLon, medLat], zoom: 12.6, duration: animate ? 520 : 0 });
    }
  }

  getZoomTier(zoom) {
    if (zoom < 12.2) return 1;      // City Overview: Clusters + <=12 mini-pins
    if (zoom < 14.0) return 2;      // Neighborhood: Compact 24-26px category icons
    return 3;                        // Street Level: Full shape-coded pills & 30px icons
  }

  estimateMarkerBox(place, tier, isPriority) {
    if (this.activeCategory === "social") {
      return { w: 46, h: 26 };
    }
    if (tier === 1 && !isPriority) return { w: 16, h: 16 };
    if (tier === 2) {
      if (place.category === "hotel" && this.activeCategory === "hotel") {
        return { w: 42, h: 24 };
      }
      return place.category === "hotel" ? { w: 26, h: 26 } : { w: 24, h: 24 };
    }
    // Tier 3 (Street Level)
    if (place.category === "hotel") {
      const txt = formatStayPillLabel(place, false);
      return { w: Math.max(46, txt.length * 8 + 18), h: 26 };
    }
    return { w: 30, h: 30 };
  }

  buildMarkerElement(place, tier, showMicroLabel) {
    const el = document.createElement("button");
    el.type = "button";
    el.dataset.pinId = place.id;
    el.dataset.pinTier = String(tier);
    el.setAttribute("aria-label", `${place.name} (${place.guide_label})`);

    const saved = isShortlisted(place.id);
    const activeOrHover = this.hoveredId === place.id || this.activeId === place.id;

    // 4-Tier Thermal Color-Coded Social Buzz [flame] Score pill pins
    if (this.activeCategory === "social" && (place.buzz_score || place.social?.buzz_score)) {
      const score = Math.round(Number(place.social?.buzz_score ?? place.buzz_score ?? 0));
      const buzzTier = getBuzzTier(score);
      el.className = `walkish-pin pin-buzz ${buzzTier.className}${buzzTier.id === "hot" ? " is-hot" : ""}`;
      el.dataset.buzzTier = buzzTier.id;
      el.innerHTML = `<span class="pin-buzz-flame">${ICON_FLAME}</span><span class="pin-buzz-score telemetry-num">${score}</span>${saved ? `<span class="pin-saved-heart" aria-hidden="true"><svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg></span>` : ""}`;
      if (showMicroLabel) {
        const lbl = document.createElement("span");
        lbl.className = "pin-micro-label";
        lbl.textContent = place.name.length > 22 ? `${place.name.slice(0, 21)}…` : place.name;
        el.appendChild(lbl);
      }
    } else if (tier === 1 && !activeOrHover) {
      el.className = `walkish-pin pin-mini pin-cat-${place.category}`;
      el.innerHTML = `<span class="pin-mini-dot"></span>`;
    } else if (tier === 2) {
      if (place.category === "hotel") {
        if (this.activeCategory === "hotel") {
          el.className = "walkish-pin pin-stay pin-compact";
          el.textContent = formatStayPillLabel(place, true);
        } else {
          el.className = "walkish-pin pin-stay-icon pin-compact";
          el.innerHTML = MAP_ICON_BED;
        }
      } else if (place.category === "restaurant") {
        el.className = "walkish-pin pin-dining pin-compact";
        el.innerHTML = MAP_ICON_FORK_KNIFE;
      } else {
        el.className = "walkish-pin pin-sight pin-compact";
        el.innerHTML = MAP_ICON_LANDMARK;
      }
    } else {
      // Tier 3 (Street Level) or active priority pin
      if (place.category === "hotel") {
        el.className = "walkish-pin pin-stay";
        el.textContent = formatStayPillLabel(place, false);
      } else if (place.category === "restaurant") {
        el.className = "walkish-pin pin-dining";
        el.innerHTML = MAP_ICON_FORK_KNIFE;
      } else {
        el.className = "walkish-pin pin-sight";
        el.innerHTML = MAP_ICON_LANDMARK;
      }
      if (showMicroLabel) {
        const lbl = document.createElement("span");
        lbl.className = "pin-micro-label";
        lbl.textContent = place.name.length > 22 ? `${place.name.slice(0, 21)}…` : place.name;
        el.appendChild(lbl);
      }
    }

    if (saved) el.classList.add("is-saved");
    if (activeOrHover) el.classList.add("is-hovered");

    el.addEventListener("mouseenter", () => {
      this.setHoveredPlace(place.id);
      if (this.onHoverPlace) this.onHoverPlace(place.id);
    });
    el.addEventListener("mouseleave", () => {
      if (this.activeId !== place.id) {
        this.setHoveredPlace(null);
        if (this.onHoverPlace) this.onHoverPlace(null);
      }
    });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.onSelectPlace) this.onSelectPlace(place.id);
    });

    return el;
  }

  /**
   * Computes non-overlapping viewport DOM markers (<= 45) according to the active zoom tier.
   * Priority: 1. Hovered/Selected -> 2. Shortlisted -> 3. Unclustered visible places by rank.
   */
  syncViewportMarkers() {
    if (!this.map || !this.ready) return;

    const zoom = this.map.getZoom();
    const tier = this.getZoomTier(zoom);
    const showMicroLabels = zoom >= 15.2;
    const bounds = this.map.getBounds();
    const isSocialMode = this.activeCategory === "social";

    // Switch cluster styling cleanly: Deep Pine for regular categories, dark Cartographic Ink +N for Social Buzz (< 13.2)
    for (const lid of ["places-clusters", "places-cluster-count"]) {
      if (this.map.getLayer(lid)) {
        this.map.setLayoutProperty(lid, "visibility", isSocialMode ? "none" : "visible");
      }
    }
    for (const lid of ["places-social-clusters", "places-social-cluster-count"]) {
      if (this.map.getLayer(lid)) {
        this.map.setLayoutProperty(lid, "visibility", isSocialMode && zoom < 13.2 ? "visible" : "none");
      }
    }

    // Collect unclustered feature IDs currently rendered by MapLibre
    let unclusteredIds = null;
    const clusterCutoff = isSocialMode ? 13.2 : 13.6;
    if (zoom < clusterCutoff && this.map.getLayer("places-anchor-dots")) {
      const feats = this.map.queryRenderedFeatures({ layers: ["places-anchor-dots"] });
      unclusteredIds = new Set(feats.map((f) => f.properties?.id).filter(Boolean));
    }

    // Build prioritized candidate pools inside current viewport
    const priorityPlaces = [];
    const regularPlaces = [];
    const seenIds = new Set();

    const pushPriority = (p) => {
      if (!p || seenIds.has(p.id)) return;
      if (!bounds.contains([Number(p.lon), Number(p.lat)])) return;
      seenIds.add(p.id);
      priorityPlaces.push(p);
    };

    if (this.activeId && this.placeById.has(this.activeId)) pushPriority(this.placeById.get(this.activeId));
    if (this.hoveredId && this.placeById.has(this.hoveredId)) pushPriority(this.placeById.get(this.hoveredId));
    for (const p of this.plottablePlaces) {
      if (isShortlisted(p.id)) pushPriority(p);
    }

    for (const p of this.plottablePlaces) {
      if (seenIds.has(p.id)) continue;
      if (!bounds.contains([Number(p.lon), Number(p.lat)])) continue;
      if (unclusteredIds && !unclusteredIds.has(p.id)) continue;
      seenIds.add(p.id);
      regularPlaces.push(p);
    }

    // In Social Buzz mode, always ensure top non-overlapping viral spots appear as terracotta flame pins even when clusters are active
    if (isSocialMode && regularPlaces.length < 8) {
      const topSocialPool = this.plottablePlaces
        .filter((p) => !seenIds.has(p.id) && bounds.contains([Number(p.lon), Number(p.lat)]))
        .sort((a, b) => Number(b.social?.buzz_score ?? b.buzz_score ?? 0) - Number(a.social?.buzz_score ?? a.buzz_score ?? 0))
        .slice(0, 12);
      for (const p of topSocialPool) {
        seenIds.add(p.id);
        regularPlaces.push(p);
      }
    }

    regularPlaces.sort((a, b) => {
      if (isSocialMode) {
        return Number(b.social?.buzz_score ?? b.buzz_score ?? 0) - Number(a.social?.buzz_score ?? a.buzz_score ?? 0);
      }
      return placeRankScore(b) - placeRankScore(a);
    });

    const maxRegular = (!isSocialMode && tier === 1) ? 12 : MAX_DOM_MARKERS;
    const placedBoxes = [];
    const overlaps = (box) =>
      placedBoxes.some(
        (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
      );

    const selected = [];
    const canvasRect = this.containerEl.getBoundingClientRect();
    const cw = canvasRect.width || 600;
    const ch = canvasRect.height || 600;

    // 1. Priority pins (Hovered, Selected, Shortlisted) bypass collision culling
    for (const p of priorityPlaces) {
      if (selected.length >= MAX_DOM_MARKERS) break;
      const pt = this.map.project([Number(p.lon), Number(p.lat)]);
      const sz = this.estimateMarkerBox(p, tier, true);
      placedBoxes.push({
        x1: pt.x - sz.w / 2 - COLLISION_PAD_PX,
        y1: pt.y - sz.h / 2 - COLLISION_PAD_PX,
        x2: pt.x + sz.w / 2 + COLLISION_PAD_PX,
        y2: pt.y + sz.h / 2 + COLLISION_PAD_PX
      });
      selected.push({ place: p, isPriority: true, showLabel: false });
    }

    // 2. Regular unclustered pins with strict >= 8px screen-space collision culling
    let regCount = 0;
    let labelsUsed = 0;
    for (const p of regularPlaces) {
      if (selected.length >= MAX_DOM_MARKERS || regCount >= maxRegular) break;
      const pt = this.map.project([Number(p.lon), Number(p.lat)]);
      if (pt.x < 16 || pt.x > cw - 16 || pt.y < 64 || pt.y > ch - 24) continue;
      const sz = this.estimateMarkerBox(p, tier, false);
      const box = {
        x1: pt.x - sz.w / 2 - COLLISION_PAD_PX,
        y1: pt.y - sz.h / 2 - COLLISION_PAD_PX,
        x2: pt.x + sz.w / 2 + COLLISION_PAD_PX,
        y2: pt.y + sz.h / 2 + COLLISION_PAD_PX
      };
      if (overlaps(box)) continue;

      let giveLabel = false;
      if (showMicroLabels && labelsUsed < 10) {
        const lblBox = { x1: pt.x - 54, y1: pt.y + sz.h / 2 + 2, x2: pt.x + 54, y2: pt.y + sz.h / 2 + 20 };
        if (!overlaps(lblBox)) {
          placedBoxes.push(lblBox);
          giveLabel = true;
          labelsUsed++;
        }
      }

      placedBoxes.push(box);
      selected.push({ place: p, isPriority: false, showLabel: giveLabel });
      regCount++;
    }

    // Reconcile DOM markers cleanly (only recreate if tier/category/label mode changed)
    const desiredMap = new Map(selected.map((s) => [s.place.id, s]));
    const modeSig = `${tier}:${this.activeCategory}`;

    for (const [id, entry] of this.markersById.entries()) {
      const next = desiredMap.get(id);
      if (!next || entry.modeSig !== modeSig || entry.showLabel !== next.showLabel) {
        entry.marker.remove();
        this.markersById.delete(id);
      }
    }

    for (const { place, showLabel } of selected) {
      const existing = this.markersById.get(place.id);
      const savedNow = isShortlisted(place.id);
      if (existing) {
        const wasSaved = existing.el.classList.contains("is-saved");
        existing.el.classList.toggle("is-saved", savedNow);
        existing.el.classList.toggle("is-hovered", this.hoveredId === place.id || this.activeId === place.id);
        if (this.activeCategory === "social" && wasSaved !== savedNow) {
          const oldHeart = existing.el.querySelector(".pin-saved-heart");
          if (savedNow && !oldHeart) {
            const h = document.createElement("span");
            h.className = "pin-saved-heart";
            h.setAttribute("aria-hidden", "true");
            h.innerHTML = `<svg width="8" height="8" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
            existing.el.appendChild(h);
          } else if (!savedNow && oldHeart) {
            oldHeart.remove();
          }
        }
      } else {
        const el = this.buildMarkerElement(place, tier, showLabel);
        const marker = new maplibregl.Marker({ element: el, anchor: "center" })
          .setLngLat([Number(place.lon), Number(place.lat)])
          .addTo(this.map);
        this.markersById.set(place.id, { marker, el, place, modeSig, showLabel });
      }
    }
  }

  setPlaces(places, { fit = false, cityMeta = null, activeCategory = "all", animateFit = true } = {}) {
    if (cityMeta) this.activeCityMeta = cityMeta;
    this.activeCategory = activeCategory || "all";

    this.plottablePlaces = filterPlottablePlaces(places, this.activeCityMeta);
    this.placeById = new Map(this.plottablePlaces.map((p) => [p.id, p]));

    if (!this.map) {
      const lon = this.activeCityMeta?.lon ?? this.plottablePlaces[0]?.lon ?? 2.3522;
      const lat = this.activeCityMeta?.lat ?? this.plottablePlaces[0]?.lat ?? 48.8566;
      this.pendingSync = { cityMeta: this.activeCityMeta, fit };
      this.ensureInitialized(lon, lat, 12.6);
      return this.plottablePlaces.length;
    }

    if (!this.ready) {
      this.pendingSync = { cityMeta: this.activeCityMeta, fit };
      return this.plottablePlaces.length;
    }

    const src = this.map.getSource(PLACES_SOURCE_ID);
    if (src) src.setData(buildPlacesGeoJSON(this.plottablePlaces));

    if (this.hoveredId && !this.placeById.has(this.hoveredId)) {
      this.setHoveredPlace(null);
    }

    if (fit) {
      this.fitCoreBounds(this.activeCityMeta, animateFit);
    }

    // Allow MapLibre cluster index to settle one frame before querying rendered features
    requestAnimationFrame(() => this.syncViewportMarkers());
    return this.plottablePlaces.length;
  }

  setActivePlace(placeId) {
    this.activeId = placeId;
    this.syncViewportMarkers();
  }

  setHoveredPlace(placeId) {
    const prev = this.hoveredId;
    this.hoveredId = placeId;

    if (prev && this.markersById.has(prev)) {
      this.markersById.get(prev).el.classList.toggle("is-hovered", this.activeId === prev);
    }

    if (!this.map || !this.ready) return;

    const pulseSrc = this.map.getSource(PULSE_SOURCE_ID);

    if (!placeId || !this.placeById.has(placeId)) {
      if (pulseSrc) pulseSrc.setData({ type: "FeatureCollection", features: [] });
      if (this.hoverPopup) this.hoverPopup.remove();
      return;
    }

    const p = this.placeById.get(placeId);
    const coords = [Number(p.lon), Number(p.lat)];
    if (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return;

    // Gently pulse WebGL ring even if pin is currently inside a cluster
    if (pulseSrc) {
      pulseSrc.setData({
        type: "FeatureCollection",
        features: [{ type: "Feature", geometry: { type: "Point", coordinates: coords }, properties: {} }]
      });
    }

    if (!this.markersById.has(placeId)) {
      this.syncViewportMarkers();
    }
    if (this.markersById.has(placeId)) {
      this.markersById.get(placeId).el.classList.add("is-hovered");
    }

    if (this.hoverPopup) {
      const s = p.social || {};
      const buzz = Math.round(Number(s.buzz_score ?? p.buzz_score ?? 0));
      const catLabel = p.category === "hotel" ? "Stay" : (p.category === "attraction" ? "Sight" : "Dining");
      const badgeText = this.activeCategory === "social" && buzz > 0
        ? `${buzz} Buzz`
        : (p.category === "hotel" && Number(p.est_cost_usd) >= 40
            ? `~$${Math.round(p.est_cost_usd)}/nt`
            : (p.price_label || "$$"));

      let subText = p.cuisine_or_type || p.guide_label || "";
      if (this.activeCategory === "social" && buzz > 0) {
        const vol = s.video_count >= 1000
          ? `${(s.video_count / 1000).toFixed(1).replace(/\.0$/, "")}K videos`
          : (s.video_count > 0
              ? `${s.video_count} ${s.video_count === 1 ? "video" : "videos"}`
              : (s.total_views >= 1000
                  ? `${Math.round(s.total_views / 1000)}K views`
                  : (s.creator_count ? `${s.creator_count} creators` : "")));
        subText = [catLabel, vol, p.neighborhood].filter(Boolean).join(" · ");
      }

      const buzzTier = buzz > 0 ? getBuzzTier(buzz) : null;
      const badgeHtml = this.activeCategory === "social" && buzz > 0
        ? `<span class="buzz-badge telemetry-num ${buzzTier.className}">${ICON_FLAME}<span>${buzz}</span></span>`
        : `<span class="price-tag">${escapeHtml(badgeText)}</span>`;

      this.hoverPopup
        .setLngLat(coords)
        .setHTML(`
          <div class="map-popup-row">
            <span class="map-popup-name">${escapeHtml(p.name)}</span>
            ${badgeHtml}
          </div>
          <div class="map-popup-sub">${escapeHtml(subText)}</div>
        `)
        .addTo(this.map);
    }
  }

  focusPlace(place) {
    if (!this.map || !this.ready || !place || place.approx_location || place.coord_outlier) return;
    const lon = Number(place.lon);
    const lat = Number(place.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    this.isProgrammaticMove = true;
    this.map.easeTo({
      center: [lon, lat],
      zoom: Math.max(this.map.getZoom(), 14.4),
      duration: 420
    });
  }
}

/* ==========================================================================
   WALKLIST COLLAPSIBLE DAY ROUTE MAP (STAY ANCHOR + NUMBERED PINS + DASHED LINE)
   ========================================================================== */
export class WalkishDayMap {
  constructor(containerEl, { onSelectStop = null } = {}) {
    this.containerEl = containerEl;
    this.onSelectStop = onSelectStop;
    this.map = null;
    this.ready = false;
    this.markers = [];
    this.pendingArgs = null;
  }

  ensureInitialized(centerLon = 2.3522, centerLat = 48.8566) {
    if (this.map) return;

    this.map = new maplibregl.Map({
      container: this.containerEl,
      style: OPENFREEMAP_LIBERTY_STYLE,
      center: [centerLon, centerLat],
      zoom: 12.6,
      attributionControl: false
    });

    this.map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution: "© CARTO · © OpenStreetMap contributors"
      }),
      "bottom-right"
    );
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

    this.map.on("load", () => {
      this.ready = true;
      this.map.addSource("walkish-day-route", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });
      this.map.addLayer({
        id: "walkish-day-route-line",
        type: "line",
        source: "walkish-day-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": "#111827",
          "line-width": 3,
          "line-dasharray": [2.2, 2.2],
          "line-opacity": 0.85
        }
      });

      if (this.pendingArgs) {
        const args = this.pendingArgs;
        this.pendingArgs = null;
        this.renderDayStops(args.stops, args.options);
      }
    });
  }

  resize() {
    if (this.map) this.map.resize();
  }

  clearMarkers() {
    for (const m of this.markers) m.remove();
    this.markers = [];
  }

  renderDayStops(stops, options = {}) {
    const isValidCoord = (p) =>
      p &&
      !p.approx_location &&
      !p.coord_outlier &&
      Number.isFinite(Number(p.lon)) &&
      Number.isFinite(Number(p.lat)) &&
      !(Math.abs(Number(p.lat)) < 1e-5 && Math.abs(Number(p.lon)) < 1e-5);

    const validStops = (stops || []).filter((s) => isValidCoord(s.place));
    const validStays = (options.stays || []).filter(isValidCoord);
    const routeGroups = Array.isArray(options.routeGroups) ? options.routeGroups : null;

    if (!this.map) {
      this.pendingArgs = { stops: validStops, options };
      const first = validStops[0]?.place || validStays[0];
      this.ensureInitialized(first ? Number(first.lon) : 2.3522, first ? Number(first.lat) : 48.8566);
      return;
    }

    if (!this.ready) {
      this.pendingArgs = { stops: validStops, options };
      return;
    }

    this.clearMarkers();

    // Build dashed GeoJSON route line(s)
    const lineFeatures = [];
    if (routeGroups && routeGroups.length) {
      for (const grp of routeGroups) {
        const grpCoords = grp.filter((s) => isValidCoord(s.place)).map((s) => [Number(s.place.lon), Number(s.place.lat)]);
        if (grpCoords.length >= 2) {
          lineFeatures.push({ type: "Feature", geometry: { type: "LineString", coordinates: grpCoords }, properties: {} });
        }
      }
    } else {
      const coords = validStops.map((s) => [Number(s.place.lon), Number(s.place.lat)]);
      if (coords.length >= 2) {
        lineFeatures.push({ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} });
      }
    }

    const src = this.map.getSource("walkish-day-route");
    if (src) {
      src.setData({ type: "FeatureCollection", features: lineFeatures });
    }

    const allPoints = [];

    // 1. Plot Stay Anchor(s) as distinct rectangular bed pins
    validStays.forEach((stay) => {
      const lon = Number(stay.lon);
      const lat = Number(stay.lat);
      allPoints.push([lon, lat]);

      const el = document.createElement("button");
      el.type = "button";
      el.className = "day-route-stay-pin";
      el.setAttribute("aria-label", `Stay Anchor: ${stay.name}`);
      el.innerHTML = `${MAP_ICON_BED}<span>Stay</span>`;

      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lon}`)}`;
      const popup = new maplibregl.Popup({ offset: 16, className: "walkish-map-popup" }).setHTML(`
        <div class="map-popup-row">
          <span class="map-popup-name">${escapeHtml(stay.name)}</span>
        </div>
        <div class="map-popup-sub">Stay Anchor${Number(stay.est_cost_usd) > 0 ? ` · ~$${Math.round(stay.est_cost_usd)}/nt` : ""}</div>
        <a class="day-popup-maps-link" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps &rarr;</a>
      `);

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([lon, lat])
        .setPopup(popup)
        .addTo(this.map);
      this.markers.push(marker);
    });

    // 2. Plot chronological numbered stops (Morning -> Afternoon -> Evening)
    validStops.forEach((s, idx) => {
      const lon = Number(s.place.lon);
      const lat = Number(s.place.lat);
      allPoints.push([lon, lat]);

      const el = document.createElement("button");
      el.type = "button";
      el.className = `day-route-marker ${s.place.category || "attraction"}`;
      el.setAttribute("aria-label", `Stop ${idx + 1}: ${s.place.name}`);
      el.textContent = String(idx + 1);

      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lon}`)}`;
      const dayPrefix = s.dayLabel ? `${s.dayLabel} · ` : "";
      const popup = new maplibregl.Popup({ offset: 16, className: "walkish-map-popup" }).setHTML(`
        <div class="map-popup-row">
          <span class="map-popup-name">${idx + 1}. ${escapeHtml(s.place.name)}</span>
        </div>
        <div class="map-popup-sub">${escapeHtml(dayPrefix)}${escapeHtml(s.slot || "")}</div>
        <a class="day-popup-maps-link" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps &rarr;</a>
      `);

      el.addEventListener("click", () => {
        if (typeof this.onSelectStop === "function") {
          this.onSelectStop(s.place.id);
        }
      });

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([lon, lat])
        .setPopup(popup)
        .addTo(this.map);
      this.markers.push(marker);
    });

    if (allPoints.length >= 2) {
      const bounds = new maplibregl.LngLatBounds();
      for (const c of allPoints) bounds.extend(c);
      this.map.fitBounds(bounds, { padding: 48, maxZoom: 14.5, duration: 500 });
    } else if (allPoints.length === 1) {
      this.map.easeTo({ center: allPoints[0], zoom: 13.5, duration: 420 });
    }
  }
}

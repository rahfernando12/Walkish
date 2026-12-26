/**
 * Roamly Shape-Differentiated 2D City Map & Itinerary Day Route Map
 * Powered by MapLibre GL JS v6.23.1 + OpenFreeMap Liberty Vector Tiles.
 *
 * Pin Shapes (No Color-Legend Clutter):
 * - Stays:  White rectangular price pill ($240 or $$$) with dark border
 * - Dining: Charcoal circle with crisp white fork-and-knife SVG icon
 * - Sights: Pure white rounded-square (squircle) with dark border & landmark SVG icon
 * - Hovered / Active / Shortlisted: Sunset Terracotta (#E86A33)
 */

import * as maplibregl from "https://unpkg.com/maplibre-gl@6.23.1/dist/maplibre-gl.mjs";
import { isShortlisted, escapeHtml } from "./state.js";
import { MAP_ICON_FORK_KNIFE, MAP_ICON_LANDMARK } from "./icons.js";

export const OPENFREEMAP_LIBERTY_STYLE = "https://tiles.openfreemap.org/styles/liberty";
export const MAPLIBRE_VERSION = typeof maplibregl.getVersion === "function"
  ? maplibregl.getVersion()
  : "6.23.1";

const DENSITY_SOURCE_ID = "roamly-density-dots";
const MAX_DOM_MARKERS = 120;

function formatStayPillLabel(place) {
  const cost = Number(place.est_cost_usd || 0);
  if (cost >= 40) return `$${Math.round(cost)}`;
  return place.price_label || "$$";
}

function buildDensityGeoJSON(places) {
  return {
    type: "FeatureCollection",
    features: (places || [])
      .filter((p) => Number.isFinite(Number(p.lon)) && Number.isFinite(Number(p.lat)))
      .map((p) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [Number(p.lon), Number(p.lat)] },
        properties: { id: p.id }
      }))
  };
}

export class RoamlyCityMap {
  constructor(containerEl, { fallbackEl = null, onSelectPlace = null, onHoverPlace = null } = {}) {
    this.containerEl = containerEl;
    this.fallbackEl = fallbackEl;
    this.onSelectPlace = onSelectPlace;
    this.onHoverPlace = onHoverPlace;

    this.map = null;
    this.ready = false;
    this.places = [];
    this.placeById = new Map();
    this.markersById = new Map();
    this.pendingSync = null;
    this.hoverPopup = null;
    this.hoveredId = null;
    this.activeId = null;
    this.tileErrorCount = 0;
  }

  ensureInitialized(centerLon = 2.3522, centerLat = 48.8566, zoom = 12) {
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
      console.warn("[Roamly] MapLibre init fallback:", err);
      if (this.fallbackEl) this.fallbackEl.classList.add("visible");
      return;
    }

    this.map.addControl(
      new maplibregl.AttributionControl({
        compact: false,
        customAttribution: "© OpenFreeMap · © OpenMapTiles · © OpenStreetMap contributors"
      }),
      "bottom-right"
    );

    this.map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      "bottom-right"
    );

    this.hoverPopup = new maplibregl.Popup({
      closeButton: false,
      closeOnClick: false,
      offset: 18,
      className: "roamly-map-popup"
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
      this.setupDensityLayer();
      if (this.pendingSync) {
        const { cityMeta, fit } = this.pendingSync;
        this.pendingSync = null;
        if (fit) this.fitPlaces(cityMeta, false);
      }
      this.syncMarkers();
    });

    this.map.on("moveend", () => {
      if (this.ready) this.syncMarkers();
    });
  }

  setupDensityLayer() {
    if (!this.map || this.map.getSource(DENSITY_SOURCE_ID)) return;
    this.map.addSource(DENSITY_SOURCE_ID, {
      type: "geojson",
      data: buildDensityGeoJSON(this.places)
    });
    this.map.addLayer({
      id: "roamly-density-layer",
      type: "circle",
      source: DENSITY_SOURCE_ID,
      paint: {
        "circle-radius": 3.5,
        "circle-color": "rgba(24, 34, 31, 0.32)",
        "circle-stroke-width": 1,
        "circle-stroke-color": "rgba(255, 255, 255, 0.7)"
      }
    });
  }

  resize() {
    if (this.map) this.map.resize();
  }

  clearAllMarkers() {
    for (const entry of this.markersById.values()) {
      entry.marker.remove();
    }
    this.markersById.clear();
  }

  createMarkerElement(place) {
    const el = document.createElement("button");
    el.type = "button";
    el.dataset.pinId = place.id;
    el.setAttribute("aria-label", `${place.name} (${place.guide_label})`);

    if (place.category === "hotel") {
      el.className = "roamly-pin pin-stay";
      el.textContent = formatStayPillLabel(place);
    } else if (place.category === "restaurant") {
      el.className = "roamly-pin pin-dining";
      el.innerHTML = MAP_ICON_FORK_KNIFE;
    } else {
      el.className = "roamly-pin pin-sight";
      el.innerHTML = MAP_ICON_LANDMARK;
    }

    if (isShortlisted(place.id)) el.classList.add("is-saved");
    if (this.hoveredId === place.id || this.activeId === place.id) el.classList.add("is-hovered");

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

  selectVisiblePlacesForMarkers() {
    const valid = this.places.filter(
      (p) => Number.isFinite(Number(p.lon)) && Number.isFinite(Number(p.lat))
    );
    if (valid.length <= MAX_DOM_MARKERS) return valid;

    const bounds = this.map ? this.map.getBounds() : null;
    const picked = [];
    const seen = new Set();

    const add = (p) => {
      if (!p || seen.has(p.id)) return;
      seen.add(p.id);
      picked.push(p);
    };

    // Always include active, hovered, and shortlisted pins
    if (this.activeId && this.placeById.has(this.activeId)) add(this.placeById.get(this.activeId));
    if (this.hoveredId && this.placeById.has(this.hoveredId)) add(this.placeById.get(this.hoveredId));
    for (const p of valid) {
      if (isShortlisted(p.id)) add(p);
    }

    const inView = bounds
      ? valid.filter((p) => bounds.contains([Number(p.lon), Number(p.lat)]))
      : valid;
    const pool = inView.length ? inView : valid;

    // Guarantee balanced category representation (Stays price pills + Dining circles + Sights squircles)
    const quotas = [
      { cat: "hotel",      limit: 30 },
      { cat: "restaurant", limit: 45 },
      { cat: "attraction", limit: 35 }
    ];
    for (const { cat, limit } of quotas) {
      let count = 0;
      for (const p of pool) {
        if (count >= limit || picked.length >= MAX_DOM_MARKERS) break;
        if (p.category === cat) {
          if (!seen.has(p.id)) {
            add(p);
            count++;
          }
        }
      }
    }

    // Fill remaining slots from in-viewport, then overall top-ranked list
    for (const p of pool) {
      if (picked.length >= MAX_DOM_MARKERS) break;
      add(p);
    }
    for (const p of valid) {
      if (picked.length >= MAX_DOM_MARKERS) break;
      add(p);
    }

    return picked;
  }

  syncMarkers() {
    if (!this.map || !this.ready) return;

    const densitySrc = this.map.getSource(DENSITY_SOURCE_ID);
    if (densitySrc) {
      densitySrc.setData(
        this.places.length > MAX_DOM_MARKERS
          ? buildDensityGeoJSON(this.places)
          : { type: "FeatureCollection", features: [] }
      );
    }

    const desired = this.selectVisiblePlacesForMarkers();
    const desiredIds = new Set(desired.map((p) => p.id));

    // Remove stale markers
    for (const [id, entry] of this.markersById.entries()) {
      if (!desiredIds.has(id)) {
        entry.marker.remove();
        this.markersById.delete(id);
      }
    }

    // Add or update desired markers
    for (const p of desired) {
      const existing = this.markersById.get(p.id);
      if (existing) {
        existing.el.classList.toggle("is-saved", isShortlisted(p.id));
        existing.el.classList.toggle("is-hovered", this.hoveredId === p.id || this.activeId === p.id);
      } else {
        const el = this.createMarkerElement(p);
        const marker = new maplibregl.Marker({ element: el, anchor: "center" })
          .setLngLat([Number(p.lon), Number(p.lat)])
          .addTo(this.map);
        this.markersById.set(p.id, { marker, el, place: p });
      }
    }
  }

  setPlaces(places, { fit = false, cityMeta = null, animateFit = true } = {}) {
    this.places = places || [];
    this.placeById = new Map(this.places.map((p) => [p.id, p]));

    if (!this.map) {
      const lon = cityMeta?.lon ?? this.places[0]?.lon ?? 2.3522;
      const lat = cityMeta?.lat ?? this.places[0]?.lat ?? 48.8566;
      this.pendingSync = { cityMeta, fit };
      this.ensureInitialized(lon, lat, 12);
      return;
    }

    if (!this.ready) {
      this.pendingSync = { cityMeta, fit };
      return;
    }

    if (this.hoveredId && !this.placeById.has(this.hoveredId)) {
      this.setHoveredPlace(null);
    }
    if (fit) {
      this.fitPlaces(cityMeta, animateFit);
    }
    this.syncMarkers();
  }

  fitPlaces(cityMeta = null, animate = true) {
    if (!this.map || !this.ready) return;
    const valid = this.places.filter(
      (p) => Number.isFinite(Number(p.lon)) && Number.isFinite(Number(p.lat))
    );

    if (valid.length >= 2) {
      const bounds = new maplibregl.LngLatBounds();
      for (const p of valid) bounds.extend([Number(p.lon), Number(p.lat)]);
      this.map.fitBounds(bounds, {
        padding: { top: 76, right: 48, bottom: 48, left: 48 },
        maxZoom: 14.5,
        duration: animate ? 520 : 0
      });
    } else if (valid.length === 1) {
      this.map.easeTo({
        center: [Number(valid[0].lon), Number(valid[0].lat)],
        zoom: 13.5,
        duration: animate ? 480 : 0
      });
    } else if (cityMeta && Number.isFinite(cityMeta.lon) && Number.isFinite(cityMeta.lat)) {
      this.map.easeTo({
        center: [Number(cityMeta.lon), Number(cityMeta.lat)],
        zoom: 12,
        duration: animate ? 480 : 0
      });
    }
  }

  setActivePlace(placeId) {
    this.activeId = placeId;
    this.syncMarkers();
  }

  setHoveredPlace(placeId) {
    const prev = this.hoveredId;
    this.hoveredId = placeId;

    if (prev && this.markersById.has(prev)) {
      this.markersById.get(prev).el.classList.toggle("is-hovered", this.activeId === prev);
    }

    if (!this.map || !this.ready) return;

    if (!placeId || !this.placeById.has(placeId)) {
      if (this.hoverPopup) this.hoverPopup.remove();
      return;
    }

    // Ensure hovered place has an active DOM marker even if beyond top 120
    if (!this.markersById.has(placeId)) {
      this.syncMarkers();
    }
    if (this.markersById.has(placeId)) {
      this.markersById.get(placeId).el.classList.add("is-hovered");
    }

    const p = this.placeById.get(placeId);
    const coords = [Number(p.lon), Number(p.lat)];
    if (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return;

    if (this.hoverPopup) {
      const priceDisplay = p.category === "hotel" && Number(p.est_cost_usd) >= 40
        ? `~$${Math.round(p.est_cost_usd)}/nt`
        : (p.price_label || "$$");
      this.hoverPopup
        .setLngLat(coords)
        .setHTML(`
          <div class="map-popup-row">
            <span class="map-popup-name">${escapeHtml(p.name)}</span>
            <span class="price-tag">${escapeHtml(priceDisplay)}</span>
          </div>
          <div class="map-popup-sub">${escapeHtml(p.guide_label || "")}</div>
        `)
        .addTo(this.map);
    }
  }

  focusPlace(place) {
    if (!this.map || !this.ready || !place) return;
    const lon = Number(place.lon);
    const lat = Number(place.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    this.map.easeTo({
      center: [lon, lat],
      zoom: Math.max(this.map.getZoom(), 13.5),
      duration: 400
    });
  }
}

/* ==========================================================================
   ITINERARY STUDIO COLLAPSIBLE DAY ROUTE MAP (NUMBERED PINS + DASHED LINE)
   ========================================================================== */
export class RoamlyDayMap {
  constructor(containerEl) {
    this.containerEl = containerEl;
    this.map = null;
    this.ready = false;
    this.markers = [];
    this.pendingPlaces = null;
  }

  ensureInitialized(centerLon = 2.3522, centerLat = 48.8566) {
    if (this.map) return;

    this.map = new maplibregl.Map({
      container: this.containerEl,
      style: OPENFREEMAP_LIBERTY_STYLE,
      center: [centerLon, centerLat],
      zoom: 12,
      attributionControl: false
    });

    this.map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution: "© OpenFreeMap · © OpenStreetMap contributors"
      }),
      "bottom-right"
    );
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

    this.map.on("load", () => {
      this.ready = true;
      this.map.addSource("roamly-day-route", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });
      this.map.addLayer({
        id: "roamly-day-route-line",
        type: "line",
        source: "roamly-day-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": "#1E4D40",
          "line-width": 3,
          "line-dasharray": [2.2, 2.2],
          "line-opacity": 0.82
        }
      });

      if (this.pendingPlaces) {
        const list = this.pendingPlaces;
        this.pendingPlaces = null;
        this.renderDayStops(list);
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

  renderDayStops(stops) {
    const valid = (stops || []).filter(
      (s) => s.place && Number.isFinite(Number(s.place.lon)) && Number.isFinite(Number(s.place.lat))
    );

    if (!this.map) {
      this.pendingPlaces = valid;
      const first = valid[0]?.place;
      this.ensureInitialized(first ? Number(first.lon) : 2.3522, first ? Number(first.lat) : 48.8566);
      return;
    }

    if (!this.ready) {
      this.pendingPlaces = valid;
      return;
    }

    this.clearMarkers();

    const coords = valid.map((s) => [Number(s.place.lon), Number(s.place.lat)]);
    const src = this.map.getSource("roamly-day-route");
    if (src) {
      src.setData({
        type: "FeatureCollection",
        features: coords.length >= 2
          ? [{ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} }]
          : []
      });
    }

    valid.forEach((s, idx) => {
      const el = document.createElement("div");
      el.className = `day-route-marker ${s.place.category || "hotel"}`;
      el.textContent = String(idx + 1);

      const popup = new maplibregl.Popup({ offset: 16, className: "roamly-map-popup" }).setHTML(`
        <div class="map-popup-row">
          <span class="map-popup-name">${idx + 1}. ${escapeHtml(s.place.name)}</span>
        </div>
        <div class="map-popup-sub">${escapeHtml(s.slot || "")} &middot; ${escapeHtml(s.place.guide_label || "")}</div>
      `);

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([Number(s.place.lon), Number(s.place.lat)])
        .setPopup(popup)
        .addTo(this.map);
      this.markers.push(marker);
    });

    if (coords.length >= 2) {
      const bounds = new maplibregl.LngLatBounds();
      for (const c of coords) bounds.extend(c);
      this.map.fitBounds(bounds, { padding: 48, maxZoom: 14.5, duration: 500 });
    } else if (coords.length === 1) {
      this.map.easeTo({ center: coords[0], zoom: 13.5, duration: 420 });
    }
  }
}

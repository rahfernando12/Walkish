/**
 * Roamly 2D Interactive City Map & Itinerary Day Route Map
 * Powered by MapLibre GL JS v6.23.0 + OpenFreeMap Liberty Vector Tiles (zero API keys).
 */

import * as maplibregl from "https://unpkg.com/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";
import { isShortlisted, escapeHtml } from "./state.js";

export const OPENFREEMAP_LIBERTY_STYLE = "https://tiles.openfreemap.org/styles/liberty";
export const MAPLIBRE_VERSION = typeof maplibregl.getVersion === "function"
  ? maplibregl.getVersion()
  : "6.23.0";

const CAT_COLORS = {
  hotel: "#1E4D40",
  restaurant: "#E86A33",
  attraction: "#2563EB"
};

const SOURCE_ID = "roamly-places";
const HOVER_SOURCE_ID = "roamly-hover-place";

function buildPlacesGeoJSON(places) {
  return {
    type: "FeatureCollection",
    features: (places || [])
      .filter((p) => Number.isFinite(Number(p.lon)) && Number.isFinite(Number(p.lat)))
      .map((p) => ({
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [Number(p.lon), Number(p.lat)]
        },
        properties: {
          id: p.id,
          name: p.name,
          category: p.category,
          price_label: p.price_label || "$$",
          guide_label: p.guide_label || "",
          shortlisted: isShortlisted(p.id) ? 1 : 0
        }
      }))
  };
}

export class RoamlyCityMap {
  constructor(containerEl, { onSelectPlace = null, onHoverPlace = null } = {}) {
    this.containerEl = containerEl;
    this.onSelectPlace = onSelectPlace;
    this.onHoverPlace = onHoverPlace;

    this.map = null;
    this.ready = false;
    this.clusteredMode = null;
    this.places = [];
    this.placeById = new Map();
    this.pendingSync = null;
    this.hoverPopup = null;
    this.hoveredId = null;
  }

  ensureInitialized(centerLon = 2.3522, centerLat = 48.8566, zoom = 11.8) {
    if (this.map) return;

    this.map = new maplibregl.Map({
      container: this.containerEl,
      style: OPENFREEMAP_LIBERTY_STYLE,
      center: [centerLon, centerLat],
      zoom,
      attributionControl: false
    });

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
      offset: 14,
      className: "roamly-map-popup"
    });

    this.map.on("load", () => {
      this.ready = true;
      this.ensureHoverLayer();
      this.applyPlacesData(this.places);
      if (this.pendingSync) {
        const { cityMeta, fit } = this.pendingSync;
        this.pendingSync = null;
        if (fit) this.fitPlaces(cityMeta, false);
      }
    });
  }

  resize() {
    if (this.map) {
      this.map.resize();
    }
  }

  ensureHoverLayer() {
    if (!this.map || this.map.getSource(HOVER_SOURCE_ID)) return;
    this.map.addSource(HOVER_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] }
    });
    this.map.addLayer({
      id: "roamly-hover-ring",
      type: "circle",
      source: HOVER_SOURCE_ID,
      paint: {
        "circle-radius": 15,
        "circle-color": "rgba(232, 106, 51, 0.24)",
        "circle-stroke-width": 2.2,
        "circle-stroke-color": "#E86A33"
      }
    });
    this.map.addLayer({
      id: "roamly-hover-core",
      type: "circle",
      source: HOVER_SOURCE_ID,
      paint: {
        "circle-radius": 9.5,
        "circle-color": [
          "match",
          ["get", "category"],
          "hotel", CAT_COLORS.hotel,
          "restaurant", CAT_COLORS.restaurant,
          "attraction", CAT_COLORS.attraction,
          "#1E4D40"
        ],
        "circle-stroke-width": 2.5,
        "circle-stroke-color": "#FFFFFF"
      }
    });
  }

  removePlaceLayers() {
    const layerIds = [
      "roamly-cluster-count",
      "roamly-clusters",
      "roamly-pins-saved-halo",
      "roamly-pins"
    ];
    for (const id of layerIds) {
      if (this.map.getLayer(id)) this.map.removeLayer(id);
    }
    if (this.map.getSource(SOURCE_ID)) this.map.removeSource(SOURCE_ID);
  }

  setupPlaceLayers(shouldCluster, geojson) {
    this.removePlaceLayers();
    this.clusteredMode = shouldCluster;

    const sourceOpts = {
      type: "geojson",
      data: geojson
    };
    if (shouldCluster) {
      sourceOpts.cluster = true;
      sourceOpts.clusterMaxZoom = 13;
      sourceOpts.clusterRadius = 42;
      sourceOpts.clusterMinPoints = 4;
    }
    this.map.addSource(SOURCE_ID, sourceOpts);

    const beforeHover = this.map.getLayer("roamly-hover-ring") ? "roamly-hover-ring" : undefined;

    if (shouldCluster) {
      this.map.addLayer({
        id: "roamly-clusters",
        type: "circle",
        source: SOURCE_ID,
        filter: ["has", "point_count"],
        paint: {
          "circle-color": [
            "step",
            ["get", "point_count"],
            "#1E4D40",
            15, "#183932",
            45, "#E86A33"
          ],
          "circle-radius": [
            "step",
            ["get", "point_count"],
            17,
            15, 21,
            45, 25
          ],
          "circle-stroke-width": 2.5,
          "circle-stroke-color": "#FFFFFF"
        }
      }, beforeHover);

      this.map.addLayer({
        id: "roamly-cluster-count",
        type: "symbol",
        source: SOURCE_ID,
        filter: ["has", "point_count"],
        layout: {
          "text-field": ["get", "point_count_abbreviated"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 12
        },
        paint: {
          "text-color": "#FFFFFF"
        }
      }, beforeHover);
    }

    const unclusteredFilter = shouldCluster ? ["!", ["has", "point_count"]] : ["all"];

    // Golden / Terracotta Halo for Shortlisted Items
    this.map.addLayer({
      id: "roamly-pins-saved-halo",
      type: "circle",
      source: SOURCE_ID,
      filter: shouldCluster
        ? ["all", ["!", ["has", "point_count"]], ["==", ["get", "shortlisted"], 1]]
        : ["==", ["get", "shortlisted"], 1],
      paint: {
        "circle-radius": 12.5,
        "circle-color": "rgba(245, 158, 11, 0.28)",
        "circle-stroke-width": 2,
        "circle-stroke-color": "#F59E0B"
      }
    }, beforeHover);

    // Category-Colored Circular Pins
    this.map.addLayer({
      id: "roamly-pins",
      type: "circle",
      source: SOURCE_ID,
      filter: unclusteredFilter,
      paint: {
        "circle-radius": [
          "case",
          ["==", ["get", "shortlisted"], 1], 8.2,
          6.8
        ],
        "circle-color": [
          "match",
          ["get", "category"],
          "hotel", CAT_COLORS.hotel,
          "restaurant", CAT_COLORS.restaurant,
          "attraction", CAT_COLORS.attraction,
          "#1E4D40"
        ],
        "circle-stroke-width": 2.1,
        "circle-stroke-color": "#FFFFFF"
      }
    }, beforeHover);

    this.bindMapLayerEvents(shouldCluster);
  }

  bindMapLayerEvents(shouldCluster) {
    if (shouldCluster) {
      this.map.on("click", "roamly-clusters", async (e) => {
        const feat = e.features?.[0];
        if (!feat) return;
        const clusterId = feat.properties.cluster_id;
        const src = this.map.getSource(SOURCE_ID);
        if (!src) return;
        try {
          const expansionZoom = await src.getClusterExpansionZoom(clusterId);
          this.map.easeTo({
            center: feat.geometry.coordinates,
            zoom: Math.min(16, expansionZoom + 0.6),
            duration: 420
          });
        } catch {
          this.map.easeTo({ center: feat.geometry.coordinates, zoom: this.map.getZoom() + 2, duration: 420 });
        }
      });

      this.map.on("mouseenter", "roamly-clusters", () => {
        this.map.getCanvas().style.cursor = "pointer";
      });
      this.map.on("mouseleave", "roamly-clusters", () => {
        this.map.getCanvas().style.cursor = "";
      });
    }

    this.map.on("mouseenter", "roamly-pins", (e) => {
      this.map.getCanvas().style.cursor = "pointer";
      const feat = e.features?.[0];
      if (!feat) return;
      const pid = feat.properties.id;
      this.setHoveredPlace(pid);
      if (this.onHoverPlace) this.onHoverPlace(pid);
    });

    this.map.on("mouseleave", "roamly-pins", () => {
      this.map.getCanvas().style.cursor = "";
      this.setHoveredPlace(null);
      if (this.onHoverPlace) this.onHoverPlace(null);
    });

    this.map.on("click", "roamly-pins", (e) => {
      const feat = e.features?.[0];
      if (!feat) return;
      const pid = feat.properties.id;
      if (pid && this.onSelectPlace) this.onSelectPlace(pid);
    });
  }

  applyPlacesData(places) {
    if (!this.map || !this.ready) return;
    const geojson = buildPlacesGeoJSON(places);
    const shouldCluster = geojson.features.length > 150;
    const existing = this.map.getSource(SOURCE_ID);

    if (!existing || this.clusteredMode !== shouldCluster) {
      this.setupPlaceLayers(shouldCluster, geojson);
    } else {
      existing.setData(geojson);
    }
  }

  setPlaces(places, { fit = false, cityMeta = null, animateFit = true } = {}) {
    this.places = places || [];
    this.placeById = new Map(this.places.map((p) => [p.id, p]));

    if (!this.map) {
      const lon = cityMeta?.lon ?? this.places[0]?.lon ?? 2.3522;
      const lat = cityMeta?.lat ?? this.places[0]?.lat ?? 48.8566;
      this.pendingSync = { cityMeta, fit };
      this.ensureInitialized(lon, lat, 11.8);
      return;
    }

    if (!this.ready) {
      this.pendingSync = { cityMeta, fit };
      return;
    }

    this.applyPlacesData(this.places);
    if (this.hoveredId && !this.placeById.has(this.hoveredId)) {
      this.setHoveredPlace(null);
    }
    if (fit) {
      this.fitPlaces(cityMeta, animateFit);
    }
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
        padding: { top: 76, right: 56, bottom: 56, left: 56 },
        maxZoom: 14.5,
        duration: animate ? 650 : 0
      });
    } else if (valid.length === 1) {
      this.map.easeTo({
        center: [Number(valid[0].lon), Number(valid[0].lat)],
        zoom: 13.5,
        duration: animate ? 520 : 0
      });
    } else if (cityMeta && Number.isFinite(cityMeta.lon) && Number.isFinite(cityMeta.lat)) {
      this.map.easeTo({
        center: [Number(cityMeta.lon), Number(cityMeta.lat)],
        zoom: 12,
        duration: animate ? 520 : 0
      });
    }
  }

  setHoveredPlace(placeId) {
    this.hoveredId = placeId;
    if (!this.map || !this.ready) return;
    const src = this.map.getSource(HOVER_SOURCE_ID);

    if (!placeId || !this.placeById.has(placeId)) {
      if (src) src.setData({ type: "FeatureCollection", features: [] });
      if (this.hoverPopup) this.hoverPopup.remove();
      return;
    }

    const p = this.placeById.get(placeId);
    const coords = [Number(p.lon), Number(p.lat)];
    if (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return;

    if (src) {
      src.setData({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          geometry: { type: "Point", coordinates: coords },
          properties: { id: p.id, category: p.category }
        }]
      });
    }

    if (this.hoverPopup) {
      const tierCls = `p${Number(p.price_tier) || 2}`;
      this.hoverPopup
        .setLngLat(coords)
        .setHTML(`
          <div class="map-popup-row">
            <span class="map-popup-name">${escapeHtml(p.name)}</span>
            <span class="price-pill ${tierCls}">${escapeHtml(p.price_label || "$$")}</span>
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
      duration: 420
    });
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
        layout: {
          "line-join": "round",
          "line-cap": "round"
        },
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

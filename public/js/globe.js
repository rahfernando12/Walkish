/**
 * Roamly Interactive 3D Orthographic Canvas Globe (D3 v7 + TopoJSON)
 * Sunlit Modern Cartography Palette:
 *   Ocean: Deep Botanical Slate-Pine (#183932 -> #0F2621)
 *   Land:  Warm Sand / Parchment (#E9E3D7) with subtle stone borders
 *   Pins:  Deep Pine + Ivory hubs, Sunset Terracotta (#E86A33) active pulse
 *   Sizing: ResizeObserver-driven full-height canvas with devicePixelRatio
 */

import { appState } from "./state.js";

const WORLD_ATLAS_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json";

export const REGION_PRESETS = {
  global:        { label: "Global",        lon: 15,   lat: 22,  zoom: 1.0 },
  europe:        { label: "Europe",        lon: 10,   lat: 48,  zoom: 2.6 },
  east_asia:     { label: "East Asia",     lon: 128,  lat: 34,  zoom: 2.6 },
  se_asia:       { label: "SE Asia",       lon: 106,  lat: 10,  zoom: 2.7 },
  middle_east:   { label: "Middle East",   lon: 50,   lat: 25,  zoom: 2.8 },
  north_america: { label: "North America", lon: -96,  lat: 39,  zoom: 2.2 },
  latam:         { label: "LatAm",         lon: -68,  lat: -14, zoom: 2.1 }
};

export class RoamlyGlobe {
  constructor(canvas, tooltipEl, onSelectCity, onZoomChange = null) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.tooltipEl = tooltipEl;
    this.onSelectCity = onSelectCity;
    this.onZoomChange = onZoomChange;

    this.land = null;
    this.borders = null;
    this.rotation = [-15, -26, 0];
    this.autoSpin = false;
    this.isDragging = false;
    this.hoveredCity = null;
    this.animFrame = null;
    this.transitionTimer = null;
    this.resizeObserver = null;

    this.width = 640;
    this.height = 640;
    this.baseScale = 240;
    this.minZoom = 0.9;
    this.maxZoom = 6.5;
    this.zoomFactor = 1.0;

    this.projection = null;
    this.path = null;
    this.graticule = null;

    this.init();
  }

  async init() {
    if (!window.d3) {
      setTimeout(() => this.init(), 160);
      return;
    }

    this.projection = window.d3.geoOrthographic().clipAngle(90).precision(0.32);
    this.path = window.d3.geoPath(this.projection, this.ctx);
    this.graticule = window.d3.geoGraticule10();

    this.resize();
    if (typeof ResizeObserver !== "undefined" && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.canvas.parentElement);
    }
    window.addEventListener("resize", () => this.resize());

    this.bindInteractions();
    this.notifyZoom();
    this.startLoop();

    try {
      const res = await fetch(WORLD_ATLAS_URL);
      if (res.ok && window.topojson) {
        const topo = await res.json();
        this.land = window.topojson.feature(topo, topo.objects.land);
        this.borders = window.topojson.mesh(topo, topo.objects.countries, (a, b) => a !== b);
      }
    } catch (err) {
      console.warn("[Roamly] World TopoJSON fallback (graticule-only mode):", err);
    }
  }

  clampZoom(z) {
    return Math.max(this.minZoom, Math.min(this.maxZoom, z));
  }

  notifyZoom() {
    if (typeof this.onZoomChange === "function") {
      this.onZoomChange(this.zoomFactor);
    }
  }

  resize() {
    const host = this.canvas.parentElement || this.canvas;
    const rect = host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.baseScale = Math.min(this.width, this.height) * 0.41;
    if (this.projection) {
      this.projection
        .translate([this.width / 2, this.height / 2])
        .scale(this.baseScale * this.zoomFactor);
    }
  }

  animateView({ targetRotation = null, targetZoom = null, duration = 680 }) {
    if (!window.d3) return Promise.resolve();
    const startRot = [...this.rotation];
    const endRot = targetRotation ? [...targetRotation] : startRot;
    const startZoom = this.zoomFactor;
    const endZoom = targetZoom !== null ? this.clampZoom(targetZoom) : startZoom;

    const interpRot = window.d3.interpolate(startRot, endRot);
    const interpZoom = window.d3.interpolateNumber(startZoom, endZoom);
    const startTime = performance.now();

    if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
    return new Promise((resolve) => {
      const step = (now) => {
        const t = Math.min(1, (now - startTime) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        this.rotation = interpRot(eased);
        this.zoomFactor = this.clampZoom(interpZoom(eased));
        this.notifyZoom();
        if (t < 1 && !this.isDragging) {
          this.transitionTimer = requestAnimationFrame(step);
        } else {
          resolve();
        }
      };
      this.transitionTimer = requestAnimationFrame(step);
    });
  }

  zoomBy(factor, duration = 260) {
    return this.animateView({ targetZoom: this.clampZoom(this.zoomFactor * factor), duration });
  }

  setZoom(targetZoom, duration = 260) {
    return this.animateView({ targetZoom: this.clampZoom(targetZoom), duration });
  }

  resetView() {
    return this.animateView({ targetRotation: [-15, -22, 0], targetZoom: 1.0, duration: 640 });
  }

  focusRegion(regionKey) {
    const preset = REGION_PRESETS[regionKey];
    if (!preset) return Promise.resolve();
    return this.animateView({
      targetRotation: [-preset.lon, -preset.lat, 0],
      targetZoom: preset.zoom,
      duration: 720
    });
  }

  rotateToCity(city, autoFocusZoom = false) {
    if (!city || !window.d3 || !Number.isFinite(city.lon) || !Number.isFinite(city.lat)) {
      return Promise.resolve();
    }
    const targetZoom = autoFocusZoom && this.zoomFactor < 1.5 ? 2.1 : this.zoomFactor;
    return this.animateView({
      targetRotation: [-city.lon, -city.lat, 0],
      targetZoom,
      duration: 680
    });
  }

  /**
   * Short, crisp rotation + gentle zoom right before cross-fading into the 2D MapLibre city map.
   */
  flyToCityForHandoff(city, duration = 440) {
    if (!city || !window.d3 || !Number.isFinite(city.lon) || !Number.isFinite(city.lat)) {
      return Promise.resolve();
    }
    const targetZoom = Math.min(this.maxZoom, Math.max(2.3, this.zoomFactor * 1.25));
    return this.animateView({
      targetRotation: [-city.lon, -city.lat, 0],
      targetZoom,
      duration
    });
  }

  setAutoSpin(enabled) {
    this.autoSpin = Boolean(enabled);
  }

  isPointVisible(lon, lat) {
    if (!window.d3) return false;
    const center = [-this.rotation[0], -this.rotation[1]];
    return window.d3.geoDistance([lon, lat], center) < Math.PI / 2 - 0.04;
  }

  getRenderableCities() {
    const z = this.zoomFactor;
    const margin = 24;
    const inViewport = (c) => {
      if (!this.isPointVisible(c.lon, c.lat)) return false;
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) return false;
      return pt[0] >= -margin && pt[0] <= this.width + margin && pt[1] >= -margin && pt[1] <= this.height + margin;
    };

    const result = [];
    const seen = new Set();
    const pushCity = (c) => {
      if (!seen.has(c.slug)) {
        seen.add(c.slug);
        result.push(c);
      }
    };

    const active = appState.cities.find((c) => c.slug === appState.activeCitySlug);
    if (active && inViewport(active)) pushCity(active);

    if (appState.hubMode === "popular" && z < 1.6) {
      for (const c of appState.cities) {
        if (c.is_popular && inViewport(c)) pushCity(c);
      }
      return result;
    }

    const minVol = z >= 3.6 ? 1 : (z >= 2.5 ? 2 : (z >= 1.6 ? 8 : 5));
    const maxPins = z >= 2.5 ? 260 : (appState.hubMode === "all" ? 220 : 120);

    for (const c of appState.cities) {
      if (result.length >= maxPins) break;
      if ((c.is_popular || c.volume_score >= minVol || appState.hubMode === "all") && inViewport(c)) {
        pushCity(c);
      }
    }
    return result;
  }

  findCityAtPoint(x, y) {
    if (!this.projection) return null;
    const cities = this.getRenderableCities();
    let best = null;
    let bestDist = Math.max(15, 19 - this.zoomFactor * 0.6);
    for (const c of cities) {
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      const d = Math.hypot(pt[0] - x, pt[1] - y);
      if (d < bestDist) {
        bestDist = d;
        best = c;
      }
    }
    return best;
  }

  showTooltip(city, x, y) {
    if (!city) {
      this.tooltipEl.classList.remove("visible");
      return;
    }
    const cnt = city.counts || {};
    this.tooltipEl.innerHTML = `
      <strong>${city.name}</strong> <span style="opacity:0.78">${city.country}</span>
      <div class="telemetry-num" style="font-size:10.5px;opacity:0.88;margin-top:2px;">
        ${cnt.restaurants || 0} dining &middot; ${cnt.hotels || 0} stays &middot; ${cnt.attractions || 0} sights
      </div>
    `;
    const clampedX = Math.max(12, Math.min(this.width - 190, x + 14));
    const clampedY = Math.max(66, Math.min(this.height - 62, y - 46));
    this.tooltipEl.style.left = `${clampedX}px`;
    this.tooltipEl.style.top = `${clampedY}px`;
    this.tooltipEl.classList.add("visible");
  }

  bindInteractions() {
    let lastX = 0;
    let lastY = 0;
    let startX = 0;
    let startY = 0;
    let moved = false;

    let pinchStartDist = 0;
    let pinchStartZoom = 1.0;
    let isPinching = false;

    this.canvas.addEventListener("mousedown", (e) => {
      if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
      this.isDragging = true;
      moved = false;
      lastX = startX = e.clientX;
      lastY = startY = e.clientY;
    });

    window.addEventListener("mousemove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this.isDragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 4) moved = true;
        lastX = e.clientX;
        lastY = e.clientY;
        const sens = 0.42 / Math.max(0.9, this.zoomFactor);
        this.rotation = [
          this.rotation[0] + dx * sens,
          Math.max(-80, Math.min(80, this.rotation[1] - dy * sens)),
          0
        ];
        this.showTooltip(null);
      } else if (x >= 0 && y >= 0 && x <= rect.width && y <= rect.height) {
        const hit = this.findCityAtPoint(x, y);
        this.hoveredCity = hit;
        this.canvas.style.cursor = hit ? "pointer" : "grab";
        this.showTooltip(hit, x, y);
      }
    });

    window.addEventListener("mouseup", (e) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      if (!moved) {
        const rect = this.canvas.getBoundingClientRect();
        const hit = this.findCityAtPoint(e.clientX - rect.left, e.clientY - rect.top);
        if (hit && this.onSelectCity) this.onSelectCity(hit.slug, true);
      }
    });

    this.canvas.addEventListener("mouseleave", () => {
      if (!this.isDragging) {
        this.hoveredCity = null;
        this.showTooltip(null);
      }
    });

    // Wheel / Trackpad zoom over globe canvas
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
      const delta = -e.deltaY;
      const intensity = e.ctrlKey ? 0.012 : 0.0022;
      this.zoomFactor = this.clampZoom(this.zoomFactor * Math.exp(delta * intensity));
      this.notifyZoom();
    }, { passive: false });

    // Double-click to center & zoom 1.7x
    this.canvas.addEventListener("dblclick", (e) => {
      if (!this.projection) return;
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const geo = this.projection.invert([x, y]);
      if (!geo || !Number.isFinite(geo[0]) || !Number.isFinite(geo[1])) return;
      this.animateView({
        targetRotation: [-geo[0], -geo[1], 0],
        targetZoom: this.clampZoom(this.zoomFactor * 1.7),
        duration: 500
      });
    });

    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    this.canvas.addEventListener("touchstart", (e) => {
      if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
      if (e.touches.length === 2) {
        isPinching = true;
        this.isDragging = false;
        moved = true;
        pinchStartDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
        pinchStartZoom = this.zoomFactor;
        e.preventDefault();
      } else if (e.touches.length === 1) {
        isPinching = false;
        const t = e.touches[0];
        this.isDragging = true;
        moved = false;
        lastX = startX = t.clientX;
        lastY = startY = t.clientY;
      }
    }, { passive: false });

    this.canvas.addEventListener("touchmove", (e) => {
      if (isPinching && e.touches.length === 2) {
        e.preventDefault();
        const curDist = touchDist(e.touches[0], e.touches[1]);
        this.zoomFactor = this.clampZoom(pinchStartZoom * (curDist / pinchStartDist));
        this.notifyZoom();
        return;
      }
      if (this.isDragging && e.touches.length === 1) {
        e.preventDefault();
        const t = e.touches[0];
        const dx = t.clientX - lastX;
        const dy = t.clientY - lastY;
        if (Math.hypot(t.clientX - startX, t.clientY - startY) > 5) moved = true;
        lastX = t.clientX;
        lastY = t.clientY;
        const sens = 0.5 / Math.max(0.9, this.zoomFactor);
        this.rotation = [
          this.rotation[0] + dx * sens,
          Math.max(-80, Math.min(80, this.rotation[1] - dy * sens)),
          0
        ];
      }
    }, { passive: false });

    this.canvas.addEventListener("touchend", (e) => {
      if (isPinching && e.touches.length < 2) {
        isPinching = false;
        return;
      }
      if (!this.isDragging) return;
      this.isDragging = false;
      if (!moved && e.changedTouches.length) {
        const t = e.changedTouches[0];
        const rect = this.canvas.getBoundingClientRect();
        const hit = this.findCityAtPoint(t.clientX - rect.left, t.clientY - rect.top);
        if (hit && this.onSelectCity) this.onSelectCity(hit.slug, true);
      }
    });
  }

  startLoop() {
    const draw = (now) => {
      if (this.autoSpin && !this.isDragging) {
        this.rotation = [this.rotation[0] + (0.15 / Math.max(1, this.zoomFactor * 0.7)), this.rotation[1], 0];
      }
      this.render(now);
      this.animFrame = requestAnimationFrame(draw);
    };
    this.animFrame = requestAnimationFrame(draw);
  }

  render(now) {
    if (!this.projection || !this.ctx || !this.width || !this.height) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    const scaledRadius = this.baseScale * this.zoomFactor;
    const cx = this.width / 2;
    const cy = this.height / 2;

    this.projection
      .translate([cx, cy])
      .scale(scaledRadius)
      .rotate(this.rotation);

    // 0. Soft Atmospheric Rim Glow
    const haloGrad = ctx.createRadialGradient(cx, cy, scaledRadius * 0.92, cx, cy, scaledRadius * 1.12);
    haloGrad.addColorStop(0, "rgba(233, 227, 215, 0.16)");
    haloGrad.addColorStop(1, "rgba(233, 227, 215, 0)");
    ctx.beginPath();
    ctx.arc(cx, cy, scaledRadius * 1.12, 0, Math.PI * 2);
    ctx.fillStyle = haloGrad;
    ctx.fill();

    // 1. Deep Botanical Slate-Pine Ocean Sphere (#183932 -> #0F2621)
    const oceanGrad = ctx.createRadialGradient(
      cx - scaledRadius * 0.30,
      cy - scaledRadius * 0.30,
      scaledRadius * 0.08,
      cx,
      cy,
      scaledRadius
    );
    oceanGrad.addColorStop(0, "#235147");
    oceanGrad.addColorStop(0.55, "#183932");
    oceanGrad.addColorStop(1, "#0F2621");

    ctx.beginPath();
    this.path({ type: "Sphere" });
    ctx.fillStyle = oceanGrad;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = "rgba(233, 227, 215, 0.30)";
    ctx.stroke();

    // 2. Delicate Warm Graticule Grid
    ctx.beginPath();
    this.path(this.graticule);
    ctx.lineWidth = 0.55;
    ctx.strokeStyle = "rgba(233, 227, 215, 0.10)";
    ctx.stroke();

    // 3. Warm Sand / Parchment Landmasses (#E9E3D7) + Stone Borders
    if (this.land) {
      ctx.beginPath();
      this.path(this.land);
      ctx.fillStyle = "#E9E3D7";
      ctx.fill();
      ctx.lineWidth = 0.75;
      ctx.strokeStyle = "rgba(24, 34, 31, 0.22)";
      ctx.stroke();
    }
    if (this.borders) {
      ctx.beginPath();
      this.path(this.borders);
      ctx.lineWidth = 0.55;
      ctx.strokeStyle = "rgba(24, 34, 31, 0.16)";
      ctx.stroke();
    }

    // 4. City Pins (Deep Pine + Ivory for Popular Hubs, Glowing Terracotta on Hover/Active)
    const cities = this.getRenderableCities();
    const zoomScaleBoost = Math.pow(this.zoomFactor, 0.2);
    const projectedList = [];
    let activeEntry = null;

    for (const c of cities) {
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      const isActive = c.slug === appState.activeCitySlug;
      if (isActive) {
        activeEntry = { pt, city: c };
        continue;
      }

      const isHovered = this.hoveredCity && this.hoveredCity.slug === c.slug;
      const baseR = c.is_popular ? 4.2 : 2.7;
      const r = Math.min(6.8, Math.max(2.3, (isHovered ? baseR + 1.5 : baseR) * zoomScaleBoost));

      if (isHovered) {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], r + 4.5, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(232, 106, 51, 0.28)";
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(pt[0], pt[1], r, 0, Math.PI * 2);
      ctx.fillStyle = isHovered
        ? "#E86A33"
        : (c.is_popular ? "#1E4D40" : "rgba(30, 77, 64, 0.72)");
      ctx.fill();
      ctx.lineWidth = c.is_popular || isHovered ? 1.6 : 1;
      ctx.strokeStyle = "#F9F8F6";
      ctx.stroke();

      projectedList.push({ pt, city: c, r });
    }

    // 5. Active City Pulsing Sunset Terracotta Ring
    if (activeEntry) {
      const [px, py] = activeEntry.pt;
      const pulse = ((now || 0) % 1800) / 1800;
      const ringR = 6 + pulse * 16;
      const ringAlpha = (1 - pulse) * 0.9;

      ctx.beginPath();
      ctx.arc(px, py, ringR, 0, Math.PI * 2);
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = `rgba(232, 106, 51, ${ringAlpha.toFixed(2)})`;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, Math.min(6.8, 5.4 * zoomScaleBoost), 0, Math.PI * 2);
      ctx.fillStyle = "#E86A33";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#FFFFFF";
      ctx.stroke();
    }

    // 6. Collision-Avoided Crisp City Labels (zoom >= 1.6x, plus active city)
    if (this.zoomFactor >= 1.6 || activeEntry) {
      const placedBoxes = [];
      const overlaps = (box) =>
        placedBoxes.some(
          (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
        );

      const drawLabel = (pt, name, isPrimary) => {
        const fontSize = isPrimary ? 11.5 : 10.5;
        ctx.font = `${isPrimary ? "600" : "500"} ${fontSize}px 'Outfit', sans-serif`;
        const textW = ctx.measureText(name).width;
        const lx = pt[0] + 9;
        const ly = pt[1] + 4;
        const box = { x1: lx - 4, y1: ly - fontSize - 2, x2: lx + textW + 5, y2: ly + 3 };

        if (box.x2 > this.width - 56 || box.x1 < 6 || box.y1 < 62 || box.y2 > this.height - 46) return;
        if (overlaps(box)) return;
        placedBoxes.push(box);

        ctx.fillStyle = isPrimary ? "rgba(24, 34, 31, 0.90)" : "rgba(24, 34, 31, 0.74)";
        ctx.beginPath();
        ctx.roundRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1, 5);
        ctx.fill();

        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(name, lx, ly);
      };

      if (activeEntry) {
        drawLabel(activeEntry.pt, activeEntry.city.name, true);
      }

      if (this.zoomFactor >= 1.6) {
        projectedList.sort((a, b) => (b.city.volume_score || 0) - (a.city.volume_score || 0));
        const labelCap = this.zoomFactor >= 2.5 ? 26 : 14;
        let drawn = 0;
        for (const item of projectedList) {
          if (drawn >= labelCap) break;
          drawLabel(item.pt, item.city.name, item.city.is_popular);
          drawn++;
        }
      }
    }
  }
}

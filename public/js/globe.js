/**
 * Walkish Interactive 3D Orthographic Canvas Globe (D3 v7 + TopoJSON)
 * State 1 Full-Viewport Sunlit Cartography Palette:
 *   Ocean: Deep Slate-Pine (#1C423A -> #0E241F)
 *   Land:  Warm Parchment (#E9E2D4) with subtle stone borders
 *   Pins:  Deep Pine + Ivory hubs, Terracotta (#E86A33) pulse rings on hover
 */

import { appState } from "./state.js";

const WORLD_ATLAS_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json";

export const REGION_PRESETS = {
  global:        { label: "Global",        lon: 18,   lat: 22,  zoom: 1.0 },
  europe:        { label: "Europe",        lon: 10,   lat: 48,  zoom: 2.6 },
  east_asia:     { label: "East Asia",     lon: 128,  lat: 34,  zoom: 2.6 },
  se_asia:       { label: "SE Asia",       lon: 106,  lat: 10,  zoom: 2.7 },
  middle_east:   { label: "Middle East",   lon: 50,   lat: 25,  zoom: 2.8 },
  north_america: { label: "North America", lon: -96,  lat: 39,  zoom: 2.2 }
};

export class WalkishGlobe {
  constructor(canvas, tooltipEl, onSelectCity, onZoomChange = null) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.tooltipEl = tooltipEl;
    this.onSelectCity = onSelectCity;
    this.onZoomChange = onZoomChange;

    this.land = null;
    this.borders = null;
    this.rotation = [-18, -22, 0];
    this.isDragging = false;
    this.ambientSpin = false;
    this.hoveredCity = null;
    this.animFrame = null;
    this.transitionTimer = null;
    this.resizeObserver = null;

    this.width = 960;
    this.height = 760;
    this.baseScale = 280;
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
      setTimeout(() => this.init(), 150);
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
      console.warn("[Walkish] World TopoJSON fallback (graticule-only mode):", err);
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

    this.baseScale = Math.min(this.width, this.height) * 0.39;
    if (this.projection) {
      this.projection
        .translate([this.width / 2, this.height / 2 + 12])
        .scale(this.baseScale * this.zoomFactor);
    }
  }

  animateView({ targetRotation = null, targetZoom = null, duration = 640 }) {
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

  resetView() {
    return this.animateView({ targetRotation: [-18, -22, 0], targetZoom: 1.0, duration: 600 });
  }

  focusRegion(regionKey) {
    const preset = REGION_PRESETS[regionKey];
    if (!preset) return Promise.resolve();
    return this.animateView({
      targetRotation: [-preset.lon, -preset.lat, 0],
      targetZoom: preset.zoom,
      duration: 680
    });
  }

  flyToCityForHandoff(city, duration = 350) {
    if (!city || !window.d3 || !Number.isFinite(city.lon) || !Number.isFinite(city.lat)) {
      return Promise.resolve();
    }
    const targetZoom = Math.min(this.maxZoom, Math.max(2.2, this.zoomFactor * 1.25));
    return this.animateView({
      targetRotation: [-city.lon, -city.lat, 0],
      targetZoom,
      duration
    });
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

    if (z < 1.6) {
      for (const c of appState.cities) {
        if (c.is_popular && inViewport(c)) pushCity(c);
      }
      return result;
    }

    const minVol = z >= 3.5 ? 1 : (z >= 2.4 ? 3 : 10);
    const maxPins = z >= 2.4 ? 220 : 110;

    for (const c of appState.cities) {
      if (result.length >= maxPins) break;
      if ((c.is_popular || c.volume_score >= minVol) && inViewport(c)) {
        pushCity(c);
      }
    }
    return result;
  }

  findCityAtPoint(x, y) {
    if (!this.projection) return null;
    const cities = this.getRenderableCities();
    let best = null;
    let bestDist = Math.max(15, 20 - this.zoomFactor * 0.6);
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
    const total = (cnt.hotels || 0) + (cnt.restaurants || 0) + (cnt.attractions || 0);
    this.tooltipEl.innerHTML = `
      <strong>${city.name}</strong> <span style="opacity:0.75">${city.country}</span>
      <div class="telemetry-num" style="font-size:10.5px;opacity:0.88;margin-top:2px;">
        ${total.toLocaleString()} curated picks
      </div>
    `;
    const clampedX = Math.max(14, Math.min(this.width - 185, x + 14));
    const clampedY = Math.max(120, Math.min(this.height - 90, y - 48));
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
      if (!rect.width || !rect.height) return;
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
        if (hit && this.onSelectCity) this.onSelectCity(hit.slug);
      }
    });

    this.canvas.addEventListener("mouseleave", () => {
      if (!this.isDragging) {
        this.hoveredCity = null;
        this.showTooltip(null);
      }
    });

    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
      const delta = -e.deltaY;
      const intensity = e.ctrlKey ? 0.012 : 0.0022;
      this.zoomFactor = this.clampZoom(this.zoomFactor * Math.exp(delta * intensity));
      this.notifyZoom();
    }, { passive: false });

    this.canvas.addEventListener("dblclick", (e) => {
      if (!this.projection) return;
      const rect = this.canvas.getBoundingClientRect();
      const geo = this.projection.invert([e.clientX - rect.left, e.clientY - rect.top]);
      if (!geo || !Number.isFinite(geo[0]) || !Number.isFinite(geo[1])) return;
      this.animateView({
        targetRotation: [-geo[0], -geo[1], 0],
        targetZoom: this.clampZoom(this.zoomFactor * 1.7),
        duration: 480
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
        if (hit && this.onSelectCity) this.onSelectCity(hit.slug);
      }
    });
  }

  setAmbientSpin(enabled) {
    this.ambientSpin = Boolean(enabled);
  }

  startLoop() {
    const draw = (now) => {
      if (appState.selectedCitySlug === null) {
        if (this.ambientSpin && !this.isDragging) {
          this.rotation = [this.rotation[0] + 0.14, this.rotation[1], 0];
        }
        this.render(now);
      }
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
    const cy = this.height / 2 + 12;

    this.projection
      .translate([cx, cy])
      .scale(scaledRadius)
      .rotate(this.rotation);

    // Atmospheric rim glow
    const haloGrad = ctx.createRadialGradient(cx, cy, scaledRadius * 0.93, cx, cy, scaledRadius * 1.11);
    haloGrad.addColorStop(0, "rgba(233, 226, 212, 0.16)");
    haloGrad.addColorStop(1, "rgba(233, 226, 212, 0)");
    ctx.beginPath();
    ctx.arc(cx, cy, scaledRadius * 1.11, 0, Math.PI * 2);
    ctx.fillStyle = haloGrad;
    ctx.fill();

    // Ocean Sphere (#1C423A -> #0E241F)
    const oceanGrad = ctx.createRadialGradient(
      cx - scaledRadius * 0.28,
      cy - scaledRadius * 0.28,
      scaledRadius * 0.08,
      cx,
      cy,
      scaledRadius
    );
    oceanGrad.addColorStop(0, "#24544A");
    oceanGrad.addColorStop(0.55, "#1C423A");
    oceanGrad.addColorStop(1, "#0E241F");

    ctx.beginPath();
    this.path({ type: "Sphere" });
    ctx.fillStyle = oceanGrad;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = "rgba(233, 226, 212, 0.30)";
    ctx.stroke();

    // Graticule
    ctx.beginPath();
    this.path(this.graticule);
    ctx.lineWidth = 0.55;
    ctx.strokeStyle = "rgba(233, 226, 212, 0.10)";
    ctx.stroke();

    // Warm Parchment Landmasses (#E9E2D4)
    if (this.land) {
      ctx.beginPath();
      this.path(this.land);
      ctx.fillStyle = "#E9E2D4";
      ctx.fill();
      ctx.lineWidth = 0.75;
      ctx.strokeStyle = "rgba(24, 34, 31, 0.22)";
      ctx.stroke();
    }
    if (this.borders) {
      ctx.beginPath();
      this.path(this.borders);
      ctx.lineWidth = 0.55;
      ctx.strokeStyle = "rgba(24, 34, 31, 0.15)";
      ctx.stroke();
    }

    // City Pins (Deep Pine + Ivory, Terracotta pulse ring on hovered)
    const cities = this.getRenderableCities();
    const zoomScaleBoost = Math.pow(this.zoomFactor, 0.2);
    const projectedList = [];
    let hoveredEntry = null;

    for (const c of cities) {
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      if (this.hoveredCity && this.hoveredCity.slug === c.slug) {
        hoveredEntry = { pt, city: c };
        continue;
      }

      const baseR = c.is_popular ? 4.3 : 2.8;
      const r = Math.min(6.6, Math.max(2.3, baseR * zoomScaleBoost));

      ctx.beginPath();
      ctx.arc(pt[0], pt[1], r, 0, Math.PI * 2);
      ctx.fillStyle = c.is_popular ? "#1E4D40" : "rgba(30, 77, 64, 0.72)";
      ctx.fill();
      ctx.lineWidth = c.is_popular ? 1.6 : 1;
      ctx.strokeStyle = "#F9F8F6";
      ctx.stroke();

      projectedList.push({ pt, city: c });
    }

    // Hovered Pin Terracotta Pulse Ring
    if (hoveredEntry) {
      const [px, py] = hoveredEntry.pt;
      const pulse = ((now || 0) % 1500) / 1500;
      const ringR = 6 + pulse * 16;
      const ringAlpha = (1 - pulse) * 0.92;

      ctx.beginPath();
      ctx.arc(px, py, ringR, 0, Math.PI * 2);
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = `rgba(232, 106, 51, ${ringAlpha.toFixed(2)})`;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, Math.min(7, 5.5 * zoomScaleBoost), 0, Math.PI * 2);
      ctx.fillStyle = "#E86A33";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#FFFFFF";
      ctx.stroke();
    }

    // Collision-Avoided Crisp City Labels (zoom >= 1.5x)
    if (this.zoomFactor >= 1.5) {
      const placedBoxes = [];
      const overlaps = (box) =>
        placedBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));

      projectedList.sort((a, b) => (b.city.volume_score || 0) - (a.city.volume_score || 0));
      const labelCap = this.zoomFactor >= 2.5 ? 26 : 14;
      let drawn = 0;

      for (const item of projectedList) {
        if (drawn >= labelCap) break;
        const isPrimary = item.city.is_popular;
        const fontSize = isPrimary ? 11.5 : 10.5;
        ctx.font = `${isPrimary ? "600" : "500"} ${fontSize}px 'Outfit', sans-serif`;
        const textW = ctx.measureText(item.city.name).width;
        const lx = item.pt[0] + 9;
        const ly = item.pt[1] + 4;
        const box = { x1: lx - 4, y1: ly - fontSize - 2, x2: lx + textW + 5, y2: ly + 3 };

        if (box.x2 > this.width - 70 || box.x1 < 12 || box.y1 < 118 || box.y2 > this.height - 84) continue;
        if (overlaps(box)) continue;
        placedBoxes.push(box);

        ctx.fillStyle = isPrimary ? "rgba(24, 34, 31, 0.88)" : "rgba(24, 34, 31, 0.72)";
        ctx.beginPath();
        ctx.roundRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1, 5);
        ctx.fill();

        ctx.fillStyle = "#FFFFFF";
        ctx.fillText(item.city.name, lx, ly);
        drawn++;
      }
    }
  }
}

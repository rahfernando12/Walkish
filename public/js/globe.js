/**
 * Walkish MVP Interactive 3D Social Globe (D3 v7 + TopoJSON)
 * Light Instagram / Pinterest Sky-Studio Cartography:
 *   Background: Soft Sky-Studio Radial (#F6F8FC -> #EDF2F8)
 *   Ocean:      Soft Cerulean-Ice Gradient (#EAF1F9 -> #D8E4F2)
 *   Land:       Crisp White (#FFFFFF) with delicate Slate Borders (#CBD5E1)
 *   Top 5 Pins: Prominent Coral-Rose (#FF385C) + animated pulsing radar rings + crisp white pill labels
 *   Ranks 6-25: Understated Slate (#94A3B8) pins expanding on hover or zoom >= 1.5x
 */

import { appState } from "./state.js";

const WORLD_ATLAS_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json";

export const REGION_PRESETS = {
  global:      { label: "Global",      lon: 18,   lat: 24,  zoom: 1.0 },
  europe:      { label: "Europe",      lon: 8,    lat: 48,  zoom: 2.5 },
  east_asia:   { label: "East Asia",   lon: 128,  lat: 34,  zoom: 2.5 },
  se_asia:     { label: "SE Asia",     lon: 105,  lat: 10,  zoom: 2.6 },
  americas:    { label: "Americas",    lon: -78,  lat: 22,  zoom: 1.7 },
  middle_east: { label: "Middle East", lon: 48,   lat: 27,  zoom: 2.6 }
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
    this.rotation = [-18, -24, 0];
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
    this.maxZoom = 6.0;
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

    this.baseScale = Math.min(this.width, this.height) * 0.37;
    if (this.projection) {
      this.projection
        .translate([this.width / 2, this.height / 2 + 8])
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
    return this.animateView({ targetRotation: [-18, -24, 0], targetZoom: 1.0, duration: 600 });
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

  flyToCityForHandoff(city, duration = 340) {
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

  isPointVisible(lon, lat) {
    if (!window.d3) return false;
    const center = [-this.rotation[0], -this.rotation[1]];
    return window.d3.geoDistance([lon, lat], center) < Math.PI / 2 - 0.04;
  }

  /**
   * Strictly Top 25 major global travel cities (zero minor/secondary town clutter).
   */
  getRenderableCities() {
    const pool = appState.majorCities && appState.majorCities.length
      ? appState.majorCities
      : appState.cities.filter((c) => c.is_popular).slice(0, 25);

    const margin = 28;
    const result = [];
    for (const c of pool) {
      if (!this.isPointVisible(c.lon, c.lat)) continue;
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      if (pt[0] >= -margin && pt[0] <= this.width + margin && pt[1] >= -margin && pt[1] <= this.height + margin) {
        result.push(c);
      }
    }
    return result;
  }

  findCityAtPoint(x, y) {
    if (!this.projection) return null;
    const cities = this.getRenderableCities();
    let best = null;
    let bestDist = Math.max(18, 24 - this.zoomFactor * 0.6);
    for (const c of cities) {
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      const hitBoost = c.is_featured_top5 ? 6 : 0;
      const d = Math.hypot(pt[0] - x, pt[1] - y);
      if (d < bestDist + hitBoost) {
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
    const hasSocial = Number(city.social_count || 0) > 0;
    const sub = hasSocial
      ? `Buzz ${city.top_buzz || 90} · ${city.social_count} trending spots`
      : `Major travel city · Social feed syncing soon`;
    this.tooltipEl.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;">
        <strong>${city.name}</strong>
        <span style="opacity:0.7;font-size:11px;">${city.country}</span>
      </div>
      <div class="telemetry-num" style="font-size:10.5px;color:${hasSocial ? "#FF8A9E" : "#CBD5E1"};margin-top:2px;">
        ${sub}
      </div>
    `;
    const clampedX = Math.max(14, Math.min(this.width - 210, x + 14));
    const clampedY = Math.max(120, Math.min(this.height - 110, y - 50));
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
          this.rotation = [this.rotation[0] + 0.11, this.rotation[1], 0];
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
    const cy = this.height / 2 + 8;

    this.projection
      .translate([cx, cy])
      .scale(scaledRadius)
      .rotate(this.rotation);

    // Soft Light Sky-Studio Drop Shadow & Rim Glow behind sphere
    const shadowGrad = ctx.createRadialGradient(
      cx,
      cy + scaledRadius * 0.04,
      scaledRadius * 0.88,
      cx,
      cy + scaledRadius * 0.04,
      scaledRadius * 1.12
    );
    shadowGrad.addColorStop(0, "rgba(148, 163, 184, 0.24)");
    shadowGrad.addColorStop(1, "rgba(148, 163, 184, 0)");
    ctx.beginPath();
    ctx.arc(cx, cy + scaledRadius * 0.04, scaledRadius * 1.12, 0, Math.PI * 2);
    ctx.fillStyle = shadowGrad;
    ctx.fill();

    // Soft Cerulean-Ice Ocean Sphere (#EAF1F9 -> #D8E4F2)
    const oceanGrad = ctx.createRadialGradient(
      cx - scaledRadius * 0.30,
      cy - scaledRadius * 0.32,
      scaledRadius * 0.06,
      cx,
      cy,
      scaledRadius
    );
    oceanGrad.addColorStop(0, "#F4F8FE");
    oceanGrad.addColorStop(0.55, "#EAF1F9");
    oceanGrad.addColorStop(1, "#D8E4F2");

    ctx.beginPath();
    this.path({ type: "Sphere" });
    ctx.fillStyle = oceanGrad;
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = "rgba(148, 163, 184, 0.42)";
    ctx.stroke();

    // Delicate Light Graticule
    ctx.beginPath();
    this.path(this.graticule);
    ctx.lineWidth = 0.55;
    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.stroke();

    // Crisp White Landmasses (#FFFFFF) with Slate Borders (#CBD5E1)
    if (this.land) {
      ctx.beginPath();
      this.path(this.land);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
      ctx.lineWidth = 0.85;
      ctx.strokeStyle = "#CBD5E1";
      ctx.stroke();
    }
    if (this.borders) {
      ctx.beginPath();
      this.path(this.borders);
      ctx.lineWidth = 0.65;
      ctx.strokeStyle = "rgba(203, 213, 225, 0.72)";
      ctx.stroke();
    }

    // Separate Top 5 Trending Cities vs. Ranks 6-25 Major Cities
    const cities = this.getRenderableCities();
    const zoomScaleBoost = Math.pow(this.zoomFactor, 0.18);
    const featuredEntries = [];
    const standardEntries = [];
    let hoveredEntry = null;

    for (const c of cities) {
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;
      const entry = { pt, city: c };
      if (this.hoveredCity && this.hoveredCity.slug === c.slug) {
        hoveredEntry = entry;
      }
      if (c.is_featured_top5) featuredEntries.push(entry);
      else standardEntries.push(entry);
    }

    // 1. Ranks 6-25: Understated Slate Pins (#94A3B8), expanding gently on zoom
    for (const { pt, city } of standardEntries) {
      const isHover = hoveredEntry && hoveredEntry.city.slug === city.slug;
      const r = isHover
        ? Math.min(7.2, 5.8 * zoomScaleBoost)
        : Math.min(5.2, (this.zoomFactor >= 1.5 ? 4.2 : 3.4) * zoomScaleBoost);

      ctx.beginPath();
      ctx.arc(pt[0], pt[1], r, 0, Math.PI * 2);
      ctx.fillStyle = isHover ? "#111827" : "#94A3B8";
      ctx.fill();
      ctx.lineWidth = isHover ? 2 : 1.4;
      ctx.strokeStyle = "#FFFFFF";
      ctx.stroke();
    }

    // 2. Top 5 Featured Cities: Prominent Coral-Rose (#FF385C) Pins + Animated Pulsing Radar Rings
    featuredEntries.forEach(({ pt, city }, idx) => {
      const [px, py] = pt;
      const isHover = hoveredEntry && hoveredEntry.city.slug === city.slug;
      const phase = (((now || 0) + idx * 420) % 2100) / 2100;
      const ringR = 6 + phase * (isHover ? 22 : 16);
      const ringAlpha = (1 - phase) * (isHover ? 0.78 : 0.56);

      ctx.beginPath();
      ctx.arc(px, py, ringR, 0, Math.PI * 2);
      ctx.lineWidth = isHover ? 2.4 : 1.8;
      ctx.strokeStyle = `rgba(255, 56, 92, ${ringAlpha.toFixed(2)})`;
      ctx.stroke();

      // Soft Coral-Rose halo
      ctx.beginPath();
      ctx.arc(px, py, isHover ? 11.5 : 9.2, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 56, 92, 0.18)";
      ctx.fill();

      // Core Coral-Rose pin
      const r = isHover ? 7.4 : Math.min(7.2, 6.0 * zoomScaleBoost);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = "#FF385C";
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = "#FFFFFF";
      ctx.stroke();
    });

    // 3. Collision-Avoided Crisp White Pill Labels:
    //    - Top 5 Featured Cities ALWAYS display floating white pills ("Tokyo · 95", "London · 90")
    //    - Ranks 6-25 expand clean white labels as the user zooms in (zoom >= 1.5x)
    const placedBoxes = [];
    const overlaps = (box) =>
      placedBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));

    const drawPillLabel = (pt, text, buzzVal, isTop5) => {
      const fontSize = isTop5 ? 12 : 11;
      ctx.font = `${isTop5 ? "700" : "600"} ${fontSize}px 'Plus Jakarta Sans', sans-serif`;
      const nameW = ctx.measureText(text).width;
      let scoreW = 0;
      const scoreStr = isTop5 && buzzVal ? ` · ${buzzVal}` : "";
      if (scoreStr) {
        ctx.font = `600 11px 'JetBrains Mono', monospace`;
        scoreW = ctx.measureText(scoreStr).width;
      }

      const padX = isTop5 ? 10 : 8;
      const dotSpace = isTop5 ? 10 : 0;
      const pillW = padX * 2 + dotSpace + nameW + scoreW;
      const pillH = isTop5 ? 24 : 21;
      const lx = pt[0] + 11;
      const ly = pt[1] - pillH / 2;
      const box = { x1: lx, y1: ly, x2: lx + pillW, y2: ly + pillH };

      // Keep clear of top search bar, bottom Trending Now strip, and right zoom controls
      if (box.x2 > this.width - 74 || box.x1 < 12 || box.y1 < 138 || box.y2 > this.height - 104) return false;
      if (overlaps(box)) return false;
      placedBoxes.push({ x1: box.x1 - 4, y1: box.y1 - 4, x2: box.x2 + 4, y2: box.y2 + 4 });

      ctx.save();
      ctx.shadowColor = "rgba(17, 24, 39, 0.14)";
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
      ctx.beginPath();
      ctx.roundRect(box.x1, box.y1, pillW, pillH, 999);
      ctx.fill();
      ctx.restore();

      ctx.lineWidth = isTop5 ? 1.25 : 1;
      ctx.strokeStyle = isTop5 ? "rgba(255, 56, 92, 0.34)" : "rgba(17, 24, 39, 0.12)";
      ctx.beginPath();
      ctx.roundRect(box.x1, box.y1, pillW, pillH, 999);
      ctx.stroke();

      let curX = box.x1 + padX;
      if (isTop5) {
        ctx.beginPath();
        ctx.arc(curX + 3, box.y1 + pillH / 2, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = "#FF385C";
        ctx.fill();
        curX += dotSpace;
      }

      ctx.font = `${isTop5 ? "700" : "600"} ${fontSize}px 'Plus Jakarta Sans', sans-serif`;
      ctx.fillStyle = "#111827";
      ctx.fillText(text, curX, box.y1 + pillH / 2 + 4);

      if (scoreStr) {
        ctx.font = `600 11px 'JetBrains Mono', monospace`;
        ctx.fillStyle = "#FF385C";
        ctx.fillText(scoreStr, curX + nameW, box.y1 + pillH / 2 + 4);
      }
      return true;
    };

    for (const { pt, city } of featuredEntries) {
      drawPillLabel(pt, city.name, city.top_buzz || 92, true);
    }

    if (this.zoomFactor >= 1.5) {
      const sortedRest = [...standardEntries].sort((a, b) => (b.city.social_count || b.city.volume_score || 0) - (a.city.social_count || a.city.volume_score || 0));
      for (const { pt, city } of sortedRest) {
        drawPillLabel(pt, city.name, city.top_buzz || null, false);
      }
    }
  }
}

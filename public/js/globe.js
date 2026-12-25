/**
 * AtlasLab Interactive 3D Orthographic Canvas Globe (D3 v7 + TopoJSON)
 * Supports mouse drag, touch drag (without hijacking vertical scroll),
 * smooth eased rotation to active city, auto-spin, and pulsing coral ring.
 */

import { appState } from "./state.js";

const WORLD_ATLAS_URL = "https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json";

export class AtlasGlobe {
  constructor(canvas, tooltipEl, onSelectCity) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.tooltipEl = tooltipEl;
    this.onSelectCity = onSelectCity;

    this.land = null;
    this.borders = null;
    this.rotation = [-139.65, -35.67, 0];
    this.autoSpin = false;
    this.isDragging = false;
    this.hoveredCity = null;
    this.animFrame = null;
    this.transitionTimer = null;
    this.width = 400;
    this.height = 300;
    this.radius = 126;

    this.projection = null;
    this.path = null;
    this.graticule = null;

    this.init();
  }

  async init() {
    if (!window.d3) {
      console.warn("[AtlasLab] D3 not available yet; retrying globe init.");
      setTimeout(() => this.init(), 200);
      return;
    }

    this.projection = window.d3.geoOrthographic().clipAngle(90).precision(0.4);
    this.path = window.d3.geoPath(this.projection, this.ctx);
    this.graticule = window.d3.geoGraticule10();

    this.resize();
    window.addEventListener("resize", () => this.resize());
    this.bindInteractions();
    this.startLoop();

    // Load TopoJSON world landmass
    try {
      const res = await fetch(WORLD_ATLAS_URL);
      if (res.ok && window.topojson) {
        const topo = await res.json();
        this.land = window.topojson.feature(topo, topo.objects.land);
        this.borders = window.topojson.mesh(topo, topo.objects.countries, (a, b) => a !== b);
      }
    } catch (err) {
      console.warn("[AtlasLab] World TopoJSON fallback (graticule-only mode):", err);
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this.radius = Math.min(this.width, this.height) * 0.44;
    if (this.projection) {
      this.projection
        .translate([this.width / 2, this.height / 2])
        .scale(this.radius);
    }
  }

  getVisibleCities() {
    if (appState.hubMode === "popular") {
      const pop = appState.cities.filter((c) => c.is_popular);
      if (pop.length) return pop;
    }
    return appState.cities;
  }

  rotateToCity(city) {
    if (!city || !window.d3 || !Number.isFinite(city.lon) || !Number.isFinite(city.lat)) return;
    const target = [-city.lon, -city.lat, 0];
    const start = [...this.rotation];
    const interp = window.d3.interpolate(start, target);
    const startTime = performance.now();
    const duration = 850;

    if (this.transitionTimer) cancelAnimationFrame(this.transitionTimer);
    const step = (now) => {
      const t = Math.min(1, (now - startTime) / duration);
      // Cubic ease out
      const eased = 1 - Math.pow(1 - t, 3);
      this.rotation = interp(eased);
      if (t < 1 && !this.isDragging) {
        this.transitionTimer = requestAnimationFrame(step);
      }
    };
    this.transitionTimer = requestAnimationFrame(step);
  }

  setAutoSpin(enabled) {
    this.autoSpin = Boolean(enabled);
  }

  isPointVisible(lon, lat) {
    if (!window.d3) return false;
    const center = [-this.rotation[0], -this.rotation[1]];
    return window.d3.geoDistance([lon, lat], center) < Math.PI / 2 - 0.04;
  }

  findCityAtPoint(x, y) {
    if (!this.projection) return null;
    const cities = this.getVisibleCities();
    let best = null;
    let bestDist = 18;
    for (const c of cities) {
      if (!this.isPointVisible(c.lon, c.lat)) continue;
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
      <strong>${city.name}</strong> <span style="opacity:0.75">${city.country}</span>
      <div class="mono" style="font-size:10px;opacity:0.85;margin-top:2px;">
        ${cnt.restaurants || 0} dining &middot; ${cnt.hotels || 0} hotels &middot; ${cnt.attractions || 0} sights
      </div>
    `;
    const clampedX = Math.max(10, Math.min(this.width - 170, x + 12));
    const clampedY = Math.max(10, Math.min(this.height - 54, y - 42));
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
    let touchMode = null; // "rotate" | "scroll"

    // Mouse interactions
    this.canvas.addEventListener("mousedown", (e) => {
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
        const sens = 0.42;
        this.rotation = [
          this.rotation[0] + dx * sens,
          Math.max(-75, Math.min(75, this.rotation[1] - dy * sens)),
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

    // Touch interactions (gesture disambiguation so vertical scroll still feels natural)
    this.canvas.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      this.isDragging = true;
      moved = false;
      touchMode = null;
      lastX = startX = t.clientX;
      lastY = startY = t.clientY;
    }, { passive: true });

    this.canvas.addEventListener("touchmove", (e) => {
      if (!this.isDragging || e.touches.length !== 1) return;
      const t = e.touches[0];
      const totalDx = t.clientX - startX;
      const totalDy = t.clientY - startY;

      if (!touchMode && Math.hypot(totalDx, totalDy) > 7) {
        // Only yield to native vertical page scroll if user swipes sharply vertical
        touchMode = Math.abs(totalDy) > Math.abs(totalDx) * 1.85 ? "scroll" : "rotate";
      }

      if (touchMode === "scroll") {
        this.isDragging = false;
        return;
      }

      if (touchMode === "rotate") {
        e.preventDefault();
        moved = true;
        const dx = t.clientX - lastX;
        const dy = t.clientY - lastY;
        lastX = t.clientX;
        lastY = t.clientY;
        const sens = 0.52;
        this.rotation = [
          this.rotation[0] + dx * sens,
          Math.max(-75, Math.min(75, this.rotation[1] - dy * sens)),
          0
        ];
      }
    }, { passive: false });

    this.canvas.addEventListener("touchend", (e) => {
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

  startLoop() {
    const draw = (now) => {
      if (this.autoSpin && !this.isDragging) {
        this.rotation = [this.rotation[0] + 0.16, this.rotation[1], 0];
      }
      this.render(now);
      this.animFrame = requestAnimationFrame(draw);
    };
    this.animFrame = requestAnimationFrame(draw);
  }

  render(now) {
    if (!this.projection || !this.ctx) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);

    this.projection.rotate(this.rotation);
    const cx = this.width / 2;
    const cy = this.height / 2;

    // 1. Ocean Sphere
    const oceanGrad = ctx.createRadialGradient(
      cx - this.radius * 0.32,
      cy - this.radius * 0.32,
      this.radius * 0.12,
      cx,
      cy,
      this.radius
    );
    oceanGrad.addColorStop(0, "#0A5C82");
    oceanGrad.addColorStop(0.62, "#063754");
    oceanGrad.addColorStop(1, "#031D30");

    ctx.beginPath();
    this.path({ type: "Sphere" });
    ctx.fillStyle = oceanGrad;
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = "rgba(125, 211, 252, 0.28)";
    ctx.stroke();

    // 2. Graticule
    ctx.beginPath();
    this.path(this.graticule);
    ctx.lineWidth = 0.55;
    ctx.strokeStyle = "rgba(186, 230, 253, 0.11)";
    ctx.stroke();

    // 3. Landmasses & Country Borders
    if (this.land) {
      ctx.beginPath();
      this.path(this.land);
      ctx.fillStyle = "#164E63";
      ctx.fill();
      ctx.lineWidth = 0.85;
      ctx.strokeStyle = "rgba(125, 211, 252, 0.42)";
      ctx.stroke();
    }
    if (this.borders) {
      ctx.beginPath();
      this.path(this.borders);
      ctx.lineWidth = 0.45;
      ctx.strokeStyle = "rgba(186, 230, 253, 0.18)";
      ctx.stroke();
    }

    // 4. City Pins
    const cities = this.getVisibleCities();
    let activePt = null;

    for (const c of cities) {
      if (!this.isPointVisible(c.lon, c.lat)) continue;
      const pt = this.projection([c.lon, c.lat]);
      if (!pt) continue;

      const isActive = c.slug === appState.activeCitySlug;
      if (isActive) {
        activePt = { pt, city: c };
        continue;
      }

      const isHovered = this.hoveredCity && this.hoveredCity.slug === c.slug;
      const r = isHovered ? 5.2 : (c.is_popular ? 3.8 : 2.5);

      ctx.beginPath();
      ctx.arc(pt[0], pt[1], r, 0, Math.PI * 2);
      ctx.fillStyle = isHovered ? "#F8FAFC" : (c.is_popular ? "#38BDF8" : "rgba(186, 230, 253, 0.72)");
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(6, 40, 61, 0.8)";
      ctx.stroke();
    }

    // 5. Active City Pulsing Coral Ring
    if (activePt) {
      const [px, py] = activePt.pt;
      const pulse = ((now || 0) % 1800) / 1800;
      const ringR = 5.5 + pulse * 14;
      const ringAlpha = (1 - pulse) * 0.85;

      ctx.beginPath();
      ctx.arc(px, py, ringR, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = `rgba(239, 68, 68, ${ringAlpha.toFixed(2)})`;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = "#EF4444";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#FFFFFF";
      ctx.stroke();
    }
  }
}

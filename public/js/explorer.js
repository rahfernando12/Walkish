/**
 * Roamly Main Explorer Orchestrator
 * - Edge-to-Edge 60/40 Desktop Split Map Workspace + Mobile Map/List Toggle
 * - 3D Sunlit Cartography Globe -> 2D Interactive MapLibre City Map Handoff
 * - Bidirectional Card <-> Pin Sync, Single-Row Filters + More Filters Popover
 * - Slide-Over Detail Drawer, Floating Shortlist Dock, Itinerary Studio & A4 PDF Dossier
 */

import {
  appState,
  GUIDE_TIER_MAP,
  SOURCE_LABELS,
  getPlaceSources,
  formatAnnualViews,
  persistActiveCity,
  getActiveCityMeta,
  getActiveCityPlaces,
  isShortlisted,
  toggleShortlist,
  computeCrossFilteredState,
  escapeHtml,
  showToast
} from "./state.js";
import {
  loadManifest,
  loadCitiesIndex,
  loadCityPlaces,
  mergeCustomMichelinCsv
} from "./dataLoader.js";
import { RoamlyGlobe } from "./globe.js";
import { RoamlyCityMap, MAPLIBRE_VERSION, OPENFREEMAP_LIBERTY_STYLE } from "./cityMap.js";
import { renderItineraryStudio, bindItineraryToolbar } from "./itinerary.js";
import { openPdfPreviewModal, bindPdfModalControls } from "./pdfExport.js";

let globe = null;
let cityMap = null;
let dropdownHighlightIdx = -1;
let dropdownFlatList = [];
let activeDrawerPlace = null;
let lastFilteredPlaces = [];
let activeCardHighlightId = null;

// Expose lightweight diagnostics for verification without touching app behavior
window.__ROAMLY_MAP_META__ = {
  maplibreVersion: MAPLIBRE_VERSION,
  styleUrl: OPENFREEMAP_LIBERTY_STYLE
};

function updateShortlistBadges() {
  const count = appState.shortlist.length;
  const desktopBadge = document.getElementById("desktopShortlistBadge");
  const mobileBadge = document.getElementById("mobileShortlistBadge");
  const dockWrap = document.getElementById("shortlistDockWrap");
  const dockCount = document.getElementById("shortlistDockCount");

  if (desktopBadge) {
    desktopBadge.textContent = String(count);
    desktopBadge.classList.toggle("has-items", count > 0);
  }
  if (mobileBadge) {
    mobileBadge.textContent = String(count);
    mobileBadge.style.display = count > 0 ? "inline-flex" : "none";
  }
  if (dockWrap && dockCount) {
    dockCount.textContent = String(count);
    dockWrap.style.display = count > 0 ? "flex" : "none";
  }
}

function setMobileExploreMode(mode) {
  appState.mobileExploreMode = mode === "map" ? "map" : "list";
  const exploreEl = document.getElementById("exploreView");
  if (exploreEl) exploreEl.dataset.mobileMode = appState.mobileExploreMode;

  const iconMap = document.getElementById("mobileToggleIconMap");
  const iconList = document.getElementById("mobileToggleIconList");
  const label = document.getElementById("mobileToggleLabel");
  if (iconMap && iconList && label) {
    const showingMap = appState.mobileExploreMode === "map";
    iconMap.style.display = showingMap ? "none" : "block";
    iconList.style.display = showingMap ? "block" : "none";
    label.textContent = showingMap ? "Show List" : "Show Map";
  }

  requestAnimationFrame(() => {
    if (appState.mapMode === "city" && cityMap) cityMap.resize();
    else if (globe) globe.resize();
  });
}

function setMapMode(mode) {
  appState.mapMode = mode === "city" ? "city" : "globe";
  const mapPane = document.getElementById("mapPane");
  const globeLayer = document.getElementById("globeStageLayer");
  const cityLayer = document.getElementById("cityMapLayer");
  const streetCta = document.getElementById("openStreetMapBtn");

  if (mapPane) mapPane.dataset.mapMode = appState.mapMode;
  if (globeLayer) {
    globeLayer.classList.toggle("active", appState.mapMode === "globe");
    globeLayer.setAttribute("aria-hidden", String(appState.mapMode !== "globe"));
  }
  if (cityLayer) {
    cityLayer.classList.toggle("active", appState.mapMode === "city");
    cityLayer.setAttribute("aria-hidden", String(appState.mapMode !== "city"));
  }
  if (streetCta) {
    streetCta.classList.toggle("hidden", appState.mapMode === "city");
  }

  requestAnimationFrame(() => {
    if (appState.mapMode === "city" && cityMap) cityMap.resize();
    else if (globe) globe.resize();
  });
}

function setActiveView(view) {
  appState.view = view;
  document.body.classList.toggle("view-explore", view === "explore");
  document.getElementById("exploreView")?.classList.toggle("active", view === "explore");
  document.getElementById("itineraryView")?.classList.toggle("active", view === "itinerary");

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  if (view === "itinerary") {
    closeDetailDrawer();
    renderItineraryStudio({
      onOpenPdf: openPdfPreviewModal,
      onShortlistChange: () => {
        updateShortlistBadges();
        renderPlacesAndFilters();
      }
    });
  } else {
    requestAnimationFrame(() => {
      if (appState.mapMode === "city" && cityMap) cityMap.resize();
      else if (globe) globe.resize();
    });
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

function renderHubsStrip() {
  const strip = document.getElementById("hubsStrip");
  const statsEl = document.getElementById("globeStatsLabel");
  if (!strip) return;

  const list = appState.hubMode === "popular"
    ? appState.cities.filter((c) => c.is_popular)
    : appState.cities.slice(0, 60);

  if (statsEl) {
    const popCount = appState.cities.filter((c) => c.is_popular).length;
    statsEl.textContent = appState.hubMode === "popular"
      ? `${popCount} Popular Hubs · ${appState.cities.length.toLocaleString()} cities`
      : `${appState.cities.length.toLocaleString()} Global Cities`;
  }

  strip.innerHTML = list.map((c) => `
    <button class="hub-pill ${c.slug === appState.activeCitySlug ? "active" : ""}" data-hub-slug="${escapeHtml(c.slug)}" type="button">
      <span>${escapeHtml(c.name)}</span>
      <span class="hub-pill-count">${c.volume_score}</span>
    </button>
  `).join("");

  strip.querySelectorAll("[data-hub-slug]").forEach((btn) => {
    btn.addEventListener("click", () => selectCity(btn.dataset.hubSlug, { transitionToCityMap: true }));
  });
}

function renderVerdictCard(city) {
  if (!city) return;
  const cnt = city.counts || {};
  const hotels = cnt.hotels || 0;
  const restaurants = cnt.restaurants || 0;
  const attractions = cnt.attractions || 0;
  const total = hotels + restaurants + attractions;

  document.getElementById("verdictKicker").textContent = city.is_popular
    ? `Popular Hub · ${city.country}`
    : `Curated Destination · ${city.country}`;
  document.getElementById("verdictCity").textContent = city.name;
  document.getElementById("verdictCoords").textContent =
    `${Math.abs(city.lat).toFixed(2)}°${city.lat >= 0 ? "N" : "S"}, ${Math.abs(city.lon).toFixed(2)}°${city.lon >= 0 ? "E" : "W"}`;
  document.getElementById("verdictTotalNum").textContent = total.toLocaleString();

  const cityMapNameEl = document.getElementById("cityMapCityName");
  if (cityMapNameEl) cityMapNameEl.textContent = city.name;

  const hlSpan = document.querySelector("#verdictHighlight span");
  if (hlSpan) {
    const parts = [];
    if (city.pearl_highlight) parts.push(city.pearl_highlight);
    if (cnt.stars_total > 0 && !String(city.pearl_highlight || "").includes("Star")) {
      parts.push(`${cnt.stars_total} Michelin Stars`);
    }
    if (cnt.unesco_total > 0 && !String(city.pearl_highlight || "").includes("UNESCO")) {
      parts.push(`${cnt.unesco_total} UNESCO`);
    }
    hlSpan.textContent = parts.join(" · ") || `${total} Curated Picks`;
  }

  const pctH = total ? (hotels / total) * 100 : 0;
  const pctR = total ? (restaurants / total) * 100 : 0;
  const pctA = total ? (attractions / total) * 100 : 0;

  document.getElementById("barHotels").style.width = `${pctH.toFixed(1)}%`;
  document.getElementById("barRestaurants").style.width = `${pctR.toFixed(1)}%`;
  document.getElementById("barAttractions").style.width = `${pctA.toFixed(1)}%`;

  document.getElementById("cntHotels").textContent = hotels.toLocaleString();
  document.getElementById("cntRestaurants").textContent = restaurants.toLocaleString();
  document.getElementById("cntAttractions").textContent = attractions.toLocaleString();
}

function highlightListCard(placeId, scrollIntoView = false) {
  activeCardHighlightId = placeId;
  document.querySelectorAll(".place-card.map-active").forEach((el) => el.classList.remove("map-active"));
  if (!placeId) return;

  const card = document.querySelector(`.place-card[data-place-id="${CSS.escape(placeId)}"]`);
  if (card) {
    card.classList.add("map-active");
    if (scrollIntoView) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }
}

/* ==========================================================================
   SLIDE-OVER PLACE DETAIL DRAWER
   ========================================================================== */
function openDetailDrawer(place) {
  if (!place) return;
  activeDrawerPlace = place;
  const backdrop = document.getElementById("detailDrawerBackdrop");
  const drawer = document.getElementById("detailDrawer");
  if (!backdrop || !drawer) return;

  const saved = isShortlisted(place.id);
  const tierMeta = GUIDE_TIER_MAP[place.guide_tier] || {};
  const allBadges = Array.isArray(place.badges) && place.badges.length
    ? place.badges
    : [place.guide_label];
  const sources = getPlaceSources(place).map((s) => SOURCE_LABELS[s] || s);
  const viewsLabel = formatAnnualViews(place.annual_views);
  const hasRating = place.guest_rating !== null && place.guest_rating !== undefined && Number(place.guest_rating) > 0;
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.lat},${place.lon}`)}`;
  const catNice = place.category === "hotel" ? "Stay" : (place.category === "restaurant" ? "Dining" : "Sight");

  const heroInner = place.image_url
    ? `<img class="drawer-hero-photo" src="${escapeHtml(place.image_url)}" alt="${escapeHtml(place.name)}" onerror="this.remove()">`
    : `<div class="drawer-hero-banner">
         <span style="font-size:12px;font-weight:600;opacity:0.85;">${escapeHtml(catNice)} &middot; ${escapeHtml(place.city)}, ${escapeHtml(place.country)}</span>
         <span style="font-family:var(--font-display);font-size:20px;font-weight:700;">${escapeHtml(place.guide_label)}</span>
       </div>`;

  drawer.innerHTML = `
    <div class="drawer-hero ${escapeHtml(place.category)}">
      ${heroInner}
      <button id="closeDrawerBtn" class="drawer-close-btn" type="button" aria-label="Close details">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>

    <div class="drawer-scroll">
      <div>
        <h2 id="drawerPlaceTitle" class="drawer-title">${escapeHtml(place.name)}</h2>
        <div class="drawer-subtitle">${escapeHtml(place.cuisine_or_type)}</div>
      </div>

      <div class="drawer-badges">
        <span class="tier-badge ${tierMeta.badgeClass || ""}">${escapeHtml(place.guide_label)}</span>
        ${allBadges.filter((b) => b && b !== place.guide_label).map((b) => `<span class="tier-badge secondary">${escapeHtml(b)}</span>`).join("")}
        <span class="price-pill p${Number(place.price_tier) || 2}">${escapeHtml(place.price_label)}</span>
      </div>

      <p class="drawer-summary">${escapeHtml(place.summary)}</p>

      <div class="drawer-meta-card">
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Address</span>
          <span class="drawer-meta-val">${escapeHtml(place.address)}</span>
        </div>
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Coordinates</span>
          <span class="drawer-meta-val telemetry-num">${Math.abs(place.lat).toFixed(4)}°${place.lat >= 0 ? "N" : "S"}, ${Math.abs(place.lon).toFixed(4)}°${place.lon >= 0 ? "E" : "W"}</span>
        </div>
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Estimated Spend</span>
          <span class="drawer-meta-val telemetry-num">~$${Number(place.est_cost_usd || 0).toLocaleString()} USD</span>
        </div>
        ${hasRating ? `
          <div class="drawer-meta-row">
            <span class="drawer-meta-lbl">Guest Rating</span>
            <span class="drawer-meta-val telemetry-num">${Number(place.guest_rating).toFixed(1)} / 10${place.review_count ? ` (${Number(place.review_count).toLocaleString()} reviews)` : ""}</span>
          </div>
        ` : ""}
        ${viewsLabel ? `
          <div class="drawer-meta-row">
            <span class="drawer-meta-lbl">Annual Interest</span>
            <span class="drawer-meta-val telemetry-num">${escapeHtml(viewsLabel)}</span>
          </div>
        ` : ""}
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Verified Sources</span>
          <span class="drawer-meta-val">${escapeHtml(sources.join(" · "))}</span>
        </div>
      </div>
    </div>

    <div class="drawer-actions">
      <button id="drawerShortlistBtn" class="btn ${saved ? "btn-primary" : "btn-warm"}" type="button" style="width:100%;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="${saved ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
        </svg>
        <span>${saved ? "Saved in Shortlist" : "Save to Shortlist"}</span>
      </button>
      <div class="drawer-secondary-actions" style="${place.url ? "" : "grid-template-columns:1fr;"}">
        <a class="btn btn-sm" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>
        ${place.url ? `<a class="btn btn-sm" href="${escapeHtml(place.url)}" target="_blank" rel="noopener noreferrer">Official Website</a>` : ""}
      </div>
    </div>
  `;

  backdrop.classList.add("open");
  highlightListCard(place.id, false);
  if (appState.mapMode === "city" && cityMap) {
    cityMap.focusPlace(place);
    cityMap.setHoveredPlace(place.id);
  }

  drawer.querySelector("#closeDrawerBtn")?.addEventListener("click", closeDetailDrawer);
  drawer.querySelector("#drawerShortlistBtn")?.addEventListener("click", () => {
    const added = toggleShortlist(place);
    updateShortlistBadges();
    renderPlacesAndFilters();
    openDetailDrawer(place);
    showToast(added ? `Saved "${place.name}" to Shortlist` : `Removed "${place.name}" from Shortlist`);
  });
}

function closeDetailDrawer() {
  activeDrawerPlace = null;
  document.getElementById("detailDrawerBackdrop")?.classList.remove("open");
  highlightListCard(null, false);
  if (cityMap) cityMap.setHoveredPlace(null);
}

/* ==========================================================================
   SINGLE-ROW FILTER TOOLBAR + MORE FILTERS POPOVER + CARDS + LIVE 2D MAP SYNC
   ========================================================================== */
function renderPlacesAndFilters({ fitMap = false } = {}) {
  const places = getActiveCityPlaces();
  const { filtered, categoryCounts, priceOptions, guideOptions, sourceOptions, totalInCity } =
    computeCrossFilteredState(places);
  const f = appState.filters;
  lastFilteredPlaces = filtered;

  // Live Sync to 2D City Map & Pin Counter
  const pinCountEl = document.getElementById("cityMapPinCount");
  if (pinCountEl) {
    pinCountEl.textContent = `${filtered.length.toLocaleString()} ${filtered.length === 1 ? "pin" : "pins"}`;
  }
  if (cityMap && appState.mapMode === "city") {
    cityMap.setPlaces(filtered, { fit: fitMap, cityMeta: getActiveCityMeta(), animateFit: true });
  }

  // 1. Category Segmented Pills
  const catPillsEl = document.getElementById("categoryPills");
  const categories = [
    { id: "all",        label: "All",    count: categoryCounts.all },
    { id: "hotel",      label: "Stays",  count: categoryCounts.hotel },
    { id: "restaurant", label: "Dining", count: categoryCounts.restaurant },
    { id: "attraction", label: "Sights", count: categoryCounts.attraction }
  ];
  catPillsEl.innerHTML = categories.map((c) => `
    <button class="cat-pill ${f.category === c.id ? "active" : ""}" data-cat="${c.id}" type="button" role="tab" aria-selected="${f.category === c.id}">
      <span>${c.label}</span>
      <span class="pill-count">${c.count}</span>
    </button>
  `).join("");

  catPillsEl.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.filters.category = btn.dataset.cat;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // 2. Multi-Select Budget Pills
  const budgetEl = document.getElementById("budgetPills");
  budgetEl.innerHTML = priceOptions.map((pt) => {
    const active = f.priceTiers.includes(pt.tier);
    return `
      <button class="budget-pill ${pt.cls} ${active ? "active" : ""}" data-price="${pt.tier}" type="button" aria-pressed="${active}" title="${pt.label} (${pt.count})">
        ${pt.symbol}
      </button>
    `;
  }).join("");

  budgetEl.querySelectorAll("[data-price]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tier = Number(btn.dataset.price);
      if (appState.filters.priceTiers.includes(tier)) {
        appState.filters.priceTiers = appState.filters.priceTiers.filter((t) => t !== tier);
      } else {
        appState.filters.priceTiers = [...appState.filters.priceTiers, tier];
      }
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // 3. More Filters Popover
  const subFilterCount = (f.guideTier ? 1 : 0) + (f.source ? 1 : 0);
  const moreBtn = document.getElementById("moreFiltersBtn");
  const moreLabel = document.getElementById("moreFiltersLabel");
  moreBtn.classList.toggle("has-active", subFilterCount > 0);
  moreLabel.textContent = subFilterCount > 0 ? `Filters · ${subFilterCount}` : "More Filters";

  const clearGuideBtn = document.getElementById("clearGuideBtn");
  clearGuideBtn.style.display = f.guideTier !== null ? "inline-block" : "none";

  const guidePillsEl = document.getElementById("guidePills");
  guidePillsEl.innerHTML = guideOptions.length
    ? guideOptions.map((gt) => `
        <button class="dim-pill ${f.guideTier === gt.id ? "active" : ""}" data-guide="${escapeHtml(gt.id)}" type="button" aria-pressed="${f.guideTier === gt.id}">
          <span>${escapeHtml(gt.label)}</span>
          <span class="pill-count">${gt.count}</span>
        </button>
      `).join("")
    : `<span style="font-size:12px;color:var(--ink-muted);">No matching guide distinctions</span>`;

  guidePillsEl.querySelectorAll("[data-guide]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const gid = btn.dataset.guide;
      appState.filters.guideTier = appState.filters.guideTier === gid ? null : gid;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  const clearSourceBtn = document.getElementById("clearSourceBtn");
  clearSourceBtn.style.display = f.source !== null ? "inline-block" : "none";

  const sourcePillsEl = document.getElementById("sourcePills");
  sourcePillsEl.innerHTML = sourceOptions.length
    ? sourceOptions.map((src) => `
        <button class="dim-pill ${f.source === src.id ? "active" : ""}" data-source="${escapeHtml(src.id)}" type="button" aria-pressed="${f.source === src.id}">
          <span>${escapeHtml(src.label)}</span>
          <span class="pill-count">${src.count}</span>
        </button>
      `).join("")
    : `<span style="font-size:12px;color:var(--ink-muted);">No sources</span>`;

  sourcePillsEl.querySelectorAll("[data-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sid = btn.dataset.source;
      appState.filters.source = appState.filters.source === sid ? null : sid;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // 4. Results Meta & Map Area Pill
  const hasAnyFilter =
    f.category !== "all" ||
    f.priceTiers.length > 0 ||
    f.guideTier !== null ||
    f.source !== null ||
    f.mapBounds !== null ||
    (f.query || "").trim() !== "";
  document.getElementById("resetFiltersBtn").style.display = hasAnyFilter ? "inline-block" : "none";

  const clearBoundsBtn = document.getElementById("clearMapBoundsBtn");
  if (clearBoundsBtn) clearBoundsBtn.style.display = f.mapBounds ? "inline-flex" : "none";
  document.getElementById("searchAreaBtn")?.classList.toggle("active", Boolean(f.mapBounds));

  const cityMeta = getActiveCityMeta();
  document.getElementById("resultsCount").innerHTML = `
    <strong>${Math.min(appState.visibleLimit, filtered.length).toLocaleString()}</strong> of
    <strong>${filtered.length.toLocaleString()}</strong> picks in ${escapeHtml(cityMeta?.name || "City")}
    <span style="color:var(--ink-muted);">(${totalInCity.toLocaleString()} total)</span>
  `;

  // 5. Decluttered Place Cards
  const grid = document.getElementById("placesGrid");
  const loadMoreWrap = document.getElementById("loadMoreWrap");

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="empty-state">
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#7C8B85" stroke-width="1.8">
          <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
        <h3>No matching curated picks</h3>
        <p style="margin:0 0 14px;font-size:13px;">Try clearing one of your active filters or widening the map area.</p>
        <button id="emptyResetBtn" class="btn btn-primary btn-sm" type="button">Reset Filters</button>
      </div>
    `;
    grid.querySelector("#emptyResetBtn")?.addEventListener("click", resetAllFilters);
    loadMoreWrap.style.display = "none";
    return;
  }

  const slice = filtered.slice(0, appState.visibleLimit);
  grid.innerHTML = slice.map((p) => {
    const shortlisted = isShortlisted(p.id);
    const tierMeta = GUIDE_TIER_MAP[p.guide_tier] || {};
    const isHighlighted = activeCardHighlightId === p.id;
    const topVisual = p.image_url
      ? `<div class="place-thumb-wrap"><img class="place-thumb" src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.name)}" loading="lazy" onerror="this.closest('.place-thumb-wrap').outerHTML='<div class=&quot;place-accent-strip ${escapeHtml(p.category)}&quot;></div>'"></div>`
      : `<div class="place-accent-strip ${escapeHtml(p.category)}"></div>`;

    return `
      <article class="place-card ${shortlisted ? "shortlisted" : ""} ${isHighlighted ? "map-active" : ""}" data-place-id="${escapeHtml(p.id)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(p.name)}">
        ${topVisual}
        <div class="place-card-body">
          <div class="place-card-top">
            <div class="place-title-group">
              <h3 class="place-name">${escapeHtml(p.name)}</h3>
              <div class="place-sub">${escapeHtml(p.cuisine_or_type)}</div>
            </div>
            <button
              class="heart-btn ${shortlisted ? "active" : ""}"
              data-shortlist-id="${escapeHtml(p.id)}"
              type="button"
              aria-label="${shortlisted ? "Remove from shortlist" : "Save to shortlist"}"
              aria-pressed="${shortlisted}">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="${shortlisted ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
              </svg>
            </button>
          </div>

          <div class="place-card-bottom">
            <span class="tier-badge ${tierMeta.badgeClass || ""}">${escapeHtml(p.guide_label)}</span>
            <span class="price-pill p${Number(p.price_tier) || 2}">${escapeHtml(p.price_label)}</span>
          </div>
        </div>
      </article>
    `;
  }).join("");

  const placeById = new Map(slice.map((p) => [p.id, p]));

  grid.querySelectorAll("[data-shortlist-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const place = placeById.get(btn.dataset.shortlistId);
      if (!place) return;
      const added = toggleShortlist(place);
      updateShortlistBadges();
      renderPlacesAndFilters();
      showToast(added ? `Saved "${place.name}" to Shortlist` : `Removed "${place.name}" from Shortlist`);
    });
  });

  grid.querySelectorAll(".place-card").forEach((card) => {
    const pid = card.dataset.placeId;
    const open = () => {
      const place = placeById.get(pid);
      if (place) openDetailDrawer(place);
    };
    card.addEventListener("click", open);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    // Bidirectional Card Hover -> 2D Map Pin Highlight & Tooltip
    card.addEventListener("mouseenter", () => {
      if (appState.mapMode === "city" && cityMap) {
        cityMap.setHoveredPlace(pid);
      }
    });
    card.addEventListener("mouseleave", () => {
      if (appState.mapMode === "city" && cityMap && (!activeDrawerPlace || activeDrawerPlace.id !== pid)) {
        cityMap.setHoveredPlace(null);
      }
    });
  });

  if (filtered.length > appState.visibleLimit) {
    loadMoreWrap.style.display = "flex";
    const rem = filtered.length - appState.visibleLimit;
    document.getElementById("loadMoreBtn").textContent = `Load More (${rem.toLocaleString()} remaining)`;
  } else {
    loadMoreWrap.style.display = "none";
  }
}

function handleMapPinClick(placeId) {
  const idx = lastFilteredPlaces.findIndex((p) => p.id === placeId);
  const place = idx >= 0
    ? lastFilteredPlaces[idx]
    : getActiveCityPlaces().find((p) => p.id === placeId);
  if (!place) return;

  if (idx >= appState.visibleLimit) {
    appState.visibleLimit = idx + 12;
    renderPlacesAndFilters();
  }

  highlightListCard(place.id, true);
  openDetailDrawer(place);
}

function resetAllFilters() {
  appState.filters.category = "all";
  appState.filters.priceTiers = [];
  appState.filters.guideTier = null;
  appState.filters.source = null;
  appState.filters.query = "";
  appState.filters.mapBounds = null;
  appState.visibleLimit = 24;
  const inp = document.getElementById("placeSearchInput");
  if (inp) inp.value = "";
  renderPlacesAndFilters({ fitMap: appState.mapMode === "city" });
}

async function selectCity(slug, { transitionToCityMap = false } = {}) {
  const city = appState.cities.find((c) => c.slug === slug) || appState.cities[0];
  if (!city) return;

  closeDetailDrawer();
  persistActiveCity(city.slug);
  appState.visibleLimit = 24;
  appState.filters.category = "all";
  appState.filters.priceTiers = [];
  appState.filters.guideTier = null;
  appState.filters.source = null;
  appState.filters.query = "";
  appState.filters.mapBounds = null;

  const placeSearch = document.getElementById("placeSearchInput");
  if (placeSearch) placeSearch.value = "";

  renderHubsStrip();
  renderVerdictCard(city);
  document.getElementById("resultsCount").textContent = `Loading curated picks for ${city.name}...`;

  const loadPromise = loadCityPlaces(city.slug);

  if (transitionToCityMap) {
    // Animate 3D globe toward the city (~440ms) while fetching data, then cross-fade into 2D MapLibre city map
    const animPromise = appState.mapMode === "globe" && globe
      ? globe.flyToCityForHandoff(city, 440)
      : Promise.resolve();

    await Promise.all([loadPromise, animPromise]);
    setMapMode("city");
    renderPlacesAndFilters({ fitMap: true });
    requestAnimationFrame(() => cityMap && cityMap.resize());
  } else {
    await loadPromise;
    if (globe) globe.rotateToCity(city, false);
    renderPlacesAndFilters({ fitMap: appState.mapMode === "city" });
  }
}

/* ==========================================================================
   GLOBAL CITY AUTOCOMPLETE SEARCH (TOP BAR)
   ========================================================================== */
function bindCityAutocomplete() {
  const input = document.getElementById("citySearchInput");
  const clearBtn = document.getElementById("citySearchClear");
  const dropdown = document.getElementById("cityDropdown");

  const renderDropdown = () => {
    const q = input.value.trim().toLowerCase();
    clearBtn.classList.toggle("visible", q.length > 0);

    const matches = q
      ? appState.cities.filter((c) => c.name.toLowerCase().includes(q) || c.country.toLowerCase().includes(q))
      : appState.cities;

    const popular = matches.filter((c) => c.is_popular).slice(0, 12);
    const others = matches.filter((c) => !c.is_popular).slice(0, q ? 20 : 12);

    dropdownFlatList = [...popular, ...others];
    dropdownHighlightIdx = dropdownFlatList.length ? 0 : -1;

    if (!dropdownFlatList.length) {
      dropdown.innerHTML = `<div class="city-dd-group">No destinations matching "${escapeHtml(q)}"</div>`;
      dropdown.classList.add("open");
      return;
    }

    let globalIdx = 0;
    const renderItem = (c) => {
      const idx = globalIdx++;
      const cnt = c.counts || {};
      return `
        <button class="city-dd-item ${idx === dropdownHighlightIdx ? "highlighted" : ""}" data-dd-idx="${idx}" data-dd-slug="${escapeHtml(c.slug)}" type="button" role="option">
          <span>
            <span class="city-dd-name">${escapeHtml(c.name)}</span>
            <span class="city-dd-country">${escapeHtml(c.country)}</span>
          </span>
          <span class="city-dd-counts">${cnt.restaurants || 0} dining &middot; ${(cnt.hotels || 0) + (cnt.attractions || 0)} more</span>
        </button>
      `;
    };

    let html = "";
    if (popular.length) html += `<div class="city-dd-group">Popular Hubs</div>` + popular.map(renderItem).join("");
    if (others.length) html += `<div class="city-dd-group">All Destinations</div>` + others.map(renderItem).join("");
    dropdown.innerHTML = html;
    dropdown.classList.add("open");

    dropdown.querySelectorAll("[data-dd-slug]").forEach((item) => {
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const slug = item.dataset.ddSlug;
        dropdown.classList.remove("open");
        input.value = "";
        clearBtn.classList.remove("visible");
        selectCity(slug, { transitionToCityMap: true });
      });
    });
  };

  const updateHighlight = () => {
    dropdown.querySelectorAll("[data-dd-idx]").forEach((el) => {
      const active = Number(el.dataset.ddIdx) === dropdownHighlightIdx;
      el.classList.toggle("highlighted", active);
      if (active) el.scrollIntoView({ block: "nearest" });
    });
  };

  input.addEventListener("focus", renderDropdown);
  input.addEventListener("input", renderDropdown);
  input.addEventListener("keydown", (e) => {
    if (!dropdown.classList.contains("open")) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (dropdownFlatList.length) {
        dropdownHighlightIdx = (dropdownHighlightIdx + 1) % dropdownFlatList.length;
        updateHighlight();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (dropdownFlatList.length) {
        dropdownHighlightIdx = (dropdownHighlightIdx - 1 + dropdownFlatList.length) % dropdownFlatList.length;
        updateHighlight();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = dropdownFlatList[dropdownHighlightIdx] || dropdownFlatList[0];
      if (target) {
        dropdown.classList.remove("open");
        input.value = "";
        clearBtn.classList.remove("visible");
        selectCity(target.slug, { transitionToCityMap: true });
      }
    } else if (e.key === "Escape") {
      dropdown.classList.remove("open");
    }
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    clearBtn.classList.remove("visible");
    renderDropdown();
    input.focus();
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".city-search-wrap")) dropdown.classList.remove("open");
  });
}

/* ==========================================================================
   DATA SOURCES & LIVE CSV OVERRIDE MODAL
   ========================================================================== */
function renderManifestModal() {
  const box = document.getElementById("manifestSummary");
  if (!box) return;
  const m = appState.manifest;
  if (!m) {
    box.innerHTML = `<p style="margin:0;color:var(--ink-muted);">No manifest metadata loaded.</p>`;
    return;
  }

  const rows = Object.values(m.sources || {}).map((s) => `
    <tr>
      <td><strong>${escapeHtml(s.label)}</strong></td>
      <td class="telemetry-num">${Number(s.raw_rows || 0).toLocaleString()}</td>
      <td class="telemetry-num">${Number(s.indexed_rows || 0).toLocaleString()}</td>
    </tr>
  `).join("");

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;font-size:12px;color:var(--ink-secondary);">
      <span>Index Built: <strong class="telemetry-num">${escapeHtml((m.built_at || "").slice(0, 19).replace("T", " "))} UTC</strong></span>
      <span>Coverage: <strong class="telemetry-num">${Number(m.total_places || 0).toLocaleString()} picks / ${Number(m.total_cities || 0).toLocaleString()} cities</strong></span>
    </div>
    <table class="sources-table">
      <thead>
        <tr>
          <th>Dataset</th>
          <th>Raw Rows</th>
          <th>Indexed</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function bindSourcesModal() {
  const modal = document.getElementById("sourcesModal");
  const openModal = () => {
    renderManifestModal();
    modal.classList.add("open");
  };

  document.getElementById("openSourcesBtn")?.addEventListener("click", openModal);
  document.getElementById("mobileSourcesBtn")?.addEventListener("click", openModal);

  const dropzone = document.getElementById("csvDropzone");
  const fileInput = document.getElementById("csvFileInput");
  const statusEl = document.getElementById("csvUploadStatus");

  const handleFile = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const { importedCount, cityCount } = mergeCustomMichelinCsv(text);
      statusEl.textContent = `Merged ${importedCount.toLocaleString()} places across ${cityCount.toLocaleString()} cities into Roamly.`;
      renderHubsStrip();
      renderVerdictCard(getActiveCityMeta());
      renderPlacesAndFilters();
      showToast(`Merged ${importedCount.toLocaleString()} custom CSV rows.`);
    } catch (err) {
      statusEl.textContent = `Error: ${err.message}`;
    }
  };

  dropzone?.addEventListener("click", () => fileInput?.click());
  dropzone?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput?.click(); }
  });
  fileInput?.addEventListener("change", () => handleFile(fileInput.files?.[0]));
  dropzone?.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone?.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer?.files?.[0]);
  });
}

function bindGlobalEvents() {
  document.getElementById("brandHomeBtn")?.addEventListener("click", () => {
    setActiveView("explore");
    if (appState.mapMode === "city") {
      appState.filters.mapBounds = null;
      closeDetailDrawer();
      setMapMode("globe");
      renderPlacesAndFilters();
    }
  });

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });

  // Floating Shortlist Dock -> Itinerary Studio
  document.getElementById("shortlistDockBtn")?.addEventListener("click", () => {
    setActiveView("itinerary");
  });

  // Mobile Map / List Toggle Pill
  document.getElementById("mobileMapListToggle")?.addEventListener("click", () => {
    setMobileExploreMode(appState.mobileExploreMode === "list" ? "map" : "list");
  });

  // Open 2D Street Map directly from City Summary Bar
  document.getElementById("openStreetMapBtn")?.addEventListener("click", async () => {
    const city = getActiveCityMeta();
    if (!city) return;
    if (window.innerWidth < 1024) setMobileExploreMode("map");
    if (globe) await globe.flyToCityForHandoff(city, 380);
    setMapMode("city");
    renderPlacesAndFilters({ fitMap: true });
    requestAnimationFrame(() => cityMap && cityMap.resize());
  });

  // Back to 3D Globe button on 2D City Map
  document.getElementById("backToGlobeBtn")?.addEventListener("click", () => {
    appState.filters.mapBounds = null;
    closeDetailDrawer();
    setMapMode("globe");
    const city = getActiveCityMeta();
    if (globe && city) {
      globe.animateView({
        targetRotation: [-city.lon, -city.lat, 0],
        targetZoom: 1.9,
        duration: 480
      });
    }
    renderPlacesAndFilters();
  });

  // 2D Map Quick Controls: Search This Area + Fit Pins
  document.getElementById("searchAreaBtn")?.addEventListener("click", () => {
    if (!cityMap) return;
    const bounds = cityMap.getVisibleBounds();
    if (!bounds) return;
    appState.filters.mapBounds = bounds;
    appState.visibleLimit = 24;
    renderPlacesAndFilters();
    showToast("Filtered places to current map view.");
  });

  document.getElementById("clearMapBoundsBtn")?.addEventListener("click", () => {
    appState.filters.mapBounds = null;
    appState.visibleLimit = 24;
    renderPlacesAndFilters();
  });

  document.getElementById("fitPinsBtn")?.addEventListener("click", () => {
    if (cityMap) cityMap.fitPlaces(getActiveCityMeta(), true);
  });

  document.getElementById("mobileExportQuickBtn")?.addEventListener("click", () => {
    if (!appState.shortlist.length) {
      showToast("Save a place first to preview your Roamly dossier.");
      return;
    }
    openPdfPreviewModal();
  });

  // Globe Mode Toggle
  document.querySelectorAll("[data-hub-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.hubMode = btn.dataset.hubMode;
      document.querySelectorAll("[data-hub-mode]").forEach((b) => {
        b.classList.toggle("active", b.dataset.hubMode === appState.hubMode);
      });
      renderHubsStrip();
    });
  });

  // Globe Auto-Spin
  const spinBtn = document.getElementById("globeSpinBtn");
  spinBtn?.addEventListener("click", () => {
    const next = !spinBtn.classList.contains("active");
    spinBtn.classList.toggle("active", next);
    spinBtn.setAttribute("aria-pressed", String(next));
    if (globe) globe.setAutoSpin(next);
  });

  // Globe Zoom Controls
  document.getElementById("globeZoomInBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1.45); });
  document.getElementById("globeZoomOutBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1 / 1.45); });
  document.getElementById("globeZoomResetBtn")?.addEventListener("click", () => {
    if (globe) globe.resetView();
    document.querySelectorAll("[data-region]").forEach((b) => b.classList.toggle("active", b.dataset.region === "global"));
  });

  // Region Presets
  document.querySelectorAll("[data-region]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.region;
      document.querySelectorAll("[data-region]").forEach((b) => b.classList.toggle("active", b.dataset.region === key));
      if (globe) globe.focusRegion(key);
    });
  });

  // More Filters Popover
  const moreBtn = document.getElementById("moreFiltersBtn");
  const popover = document.getElementById("moreFiltersPopover");
  const togglePopover = (open) => {
    const isOpen = typeof open === "boolean" ? open : !popover.classList.contains("open");
    popover.classList.toggle("open", isOpen);
    moreBtn.setAttribute("aria-expanded", String(isOpen));
  };

  moreBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover();
  });
  document.getElementById("popoverDoneBtn")?.addEventListener("click", () => togglePopover(false));
  document.getElementById("popoverResetBtn")?.addEventListener("click", () => {
    resetAllFilters();
    togglePopover(false);
  });

  document.addEventListener("click", (e) => {
    if (popover.classList.contains("open") && !e.target.closest(".more-filters-wrap")) {
      togglePopover(false);
    }
  });

  // Inline Search & Sort
  document.getElementById("placeSearchInput")?.addEventListener("input", (e) => {
    appState.filters.query = e.target.value;
    appState.visibleLimit = 24;
    renderPlacesAndFilters();
  });
  document.getElementById("sortSelect")?.addEventListener("change", (e) => {
    appState.filters.sort = e.target.value;
    renderPlacesAndFilters();
  });

  document.getElementById("clearGuideBtn")?.addEventListener("click", () => {
    appState.filters.guideTier = null;
    renderPlacesAndFilters();
  });
  document.getElementById("clearSourceBtn")?.addEventListener("click", () => {
    appState.filters.source = null;
    renderPlacesAndFilters();
  });
  document.getElementById("resetFiltersBtn")?.addEventListener("click", resetAllFilters);

  document.getElementById("loadMoreBtn")?.addEventListener("click", () => {
    appState.visibleLimit += 24;
    renderPlacesAndFilters();
  });

  // Detail Drawer Backdrop Close
  document.getElementById("detailDrawerBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "detailDrawerBackdrop") closeDetailDrawer();
  });

  // Modal Close Controls
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.closeModal)?.classList.remove("open");
    });
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.remove("open");
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDetailDrawer();
      togglePopover(false);
      document.querySelectorAll(".modal-backdrop.open").forEach((m) => m.classList.remove("open"));
    }
  });
}

async function boot() {
  bindGlobalEvents();
  bindCityAutocomplete();
  bindSourcesModal();
  bindPdfModalControls();
  bindItineraryToolbar({
    onOpenPdf: openPdfPreviewModal,
    onShortlistChange: () => {
      updateShortlistBadges();
      renderPlacesAndFilters();
      if (activeDrawerPlace) openDetailDrawer(activeDrawerPlace);
    }
  });
  updateShortlistBadges();
  setMapMode("globe");
  setMobileExploreMode("list");

  try {
    await Promise.all([loadManifest(), loadCitiesIndex()]);

    const zoomReadout = document.getElementById("globeZoomReadout");
    globe = new RoamlyGlobe(
      document.getElementById("globeCanvas"),
      document.getElementById("globeTooltip"),
      (slug) => selectCity(slug, { transitionToCityMap: true }),
      (z) => {
        if (zoomReadout) zoomReadout.textContent = `${z.toFixed(1)}x`;
      }
    );

    cityMap = new RoamlyCityMap(document.getElementById("cityMapCanvas"), {
      onSelectPlace: (placeId) => handleMapPinClick(placeId),
      onHoverPlace: (placeId) => highlightListCard(placeId, false)
    });

    const initialSlug = appState.cities.some((c) => c.slug === appState.activeCitySlug)
      ? appState.activeCitySlug
      : (appState.cities.find((c) => c.is_popular)?.slug || appState.cities[0]?.slug);

    if (initialSlug) {
      await selectCity(initialSlug, { transitionToCityMap: false });
    }
  } catch (err) {
    console.error("[Roamly] Boot failed:", err);
    document.getElementById("placesGrid").innerHTML = `
      <div class="empty-state">
        <h3>Roamly Index Not Loaded</h3>
        <p style="margin:0;font-size:13px;">Run <code>scripts/01_fetch_datasets.py</code> and <code>scripts/02_build_index.py</code>, then serve <code>public/</code> over HTTP.</p>
      </div>
    `;
  }
}

boot();

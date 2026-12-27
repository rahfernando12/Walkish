/**
 * Walkish Main Explorer Orchestrator
 * - State 1: Empty 100% Full-Viewport 3D Globe (selectedCitySlug = null)
 * - State 2: Balanced 58% Scrollable Editorial Gallery / 42% Sticky 2D City Map
 * - 3 Grouped Shelves on City Overview + Category Drill-Down with Sub-Type Pills
 * - Bespoke Colored Inline SVG Medallions + Photo-Free Pure-White Cards
 * - Shape-Differentiated MapLibre Pins + Slide-Over Detail Drawer + Floating Shortlist Dock
 */

import {
  appState,
  SOURCE_LABELS,
  getPlaceSources,
  sanitizeConsumerLabel,
  sanitizeConsumerSummary,
  formatAnnualViews,
  setSelectedCitySlug,
  getActiveCityMeta,
  getActiveCityPlaces,
  getActiveCitySocialPlaces,
  computeSocialFilteredState,
  isShortlisted,
  toggleShortlist,
  computeCrossFilteredState,
  saveOnboardedStatus,
  saveTripProfile,
  getSoftBudgetTiersForProfile,
  shouldIncludeHostels,
  syncItineraryDaysToProfile,
  escapeHtml,
  showToast
} from "./state.js";
import {
  loadManifest,
  loadCitiesIndex,
  loadHostelsIndex,
  loadSocialIndex,
  loadCityPlaces,
  loadCityHostels,
  loadCitySocial,
  mergeCustomMichelinCsv
} from "./dataLoader.js";
import { WalkishGlobe } from "./globe.js";
import { WalkishCityMap, MAPLIBRE_VERSION, OPENFREEMAP_LIBERTY_STYLE } from "./cityMap.js";
import { WalkishOnboarding, formatProfileSummary } from "./onboarding.js";
import {
  renderMedallionHtml,
  getPlaceSubType,
  getSubTypeMeta,
  ICON_FLAME,
  ICON_TIKTOK,
  ICON_INSTAGRAM,
  ICON_REDDIT
} from "./icons.js";
import { renderItineraryStudio, bindItineraryToolbar } from "./itinerary.js";
import { openPdfPreviewModal, bindPdfModalControls } from "./pdfExport.js";
import { getTripHashFromLocation, hydrateSharedTripFromHash } from "./shareTrip.js";

let globe = null;
let cityMap = null;
let onboarding = null;
let activeDrawerPlace = null;
let lastFilteredPlaces = [];
let activeCardHighlightId = null;
let mapMovedByUser = false;

const REGION_BOUNDS = {
  europe:        { latMin: 35,  latMax: 72, lonMin: -12,  lonMax: 42 },
  east_asia:     { latMin: 20,  latMax: 52, lonMin: 105,  lonMax: 150 },
  se_asia:       { latMin: -12, latMax: 23, lonMin: 92,   lonMax: 142 },
  north_america: { latMin: 14,  latMax: 72, lonMin: -168, lonMax: -52 },
  middle_east:   { latMin: 12,  latMax: 42, lonMin: 32,   lonMax: 65 }
};

function cityMatchesRegion(city, regionKey) {
  if (!regionKey || regionKey === "global") return true;
  const b = REGION_BOUNDS[regionKey];
  if (!b) return true;
  const lat = Number(city.lat);
  const lon = Number(city.lon);
  return lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax;
}

function updateTripVibePill() {
  const btn = document.getElementById("tripVibeBtn");
  const lbl = document.getElementById("tripVibeLabel");
  const editTag = document.getElementById("tripVibeEditTag");
  if (!btn || !lbl || !editTag) return;

  const hasProfile = Boolean(appState.tripProfile);
  btn.classList.toggle("has-profile", hasProfile);
  lbl.textContent = formatProfileSummary(appState.tripProfile);
  editTag.style.display = hasProfile ? "inline" : "none";
}

function setActiveRegionUI(regionKey) {
  appState.activeRegion = regionKey || "global";
  document.querySelectorAll("[data-region]").forEach((b) => {
    b.classList.toggle("active", b.dataset.region === appState.activeRegion);
  });
  renderGlobeDiscoveryStrip(appState.activeRegion);
}

window.__WALKISH_MAP_META__ = {
  maplibreVersion: MAPLIBRE_VERSION,
  styleUrl: OPENFREEMAP_LIBERTY_STYLE
};

function updateSearchAreaPill(filteredCount = 0) {
  const wrap = document.getElementById("searchAreaWrap");
  const pill = document.getElementById("searchAreaPill");
  const label = document.getElementById("searchAreaLabel");
  if (!wrap || !pill || !label) return;

  const isFiltered = Boolean(appState.filters.mapBounds);
  const shouldShow = isFiltered || mapMovedByUser;
  wrap.classList.toggle("visible", shouldShow);
  pill.classList.toggle("active", isFiltered);

  if (isFiltered) {
    label.textContent = `Showing area (${filteredCount.toLocaleString()}) · Reset`;
  } else {
    label.textContent = "Search this area";
  }
}

function formatCardPrice(place) {
  if (place.category === "hotel" && Number(place.est_cost_usd) >= 40) {
    return `~$${Math.round(place.est_cost_usd)}/nt`;
  }
  return place.price_label || "$$";
}

function extractAreaLabel(place) {
  const subType = getSubTypeMeta(getPlaceSubType(place)).label;
  const cuisine = String(place.cuisine_or_type || "").trim();
  const primarySub = cuisine && cuisine.length <= 36 ? cuisine : subType;

  // Extract concise neighborhood/district segment from address when available
  const addr = String(place.address || "").trim();
  if (addr && addr.includes(",")) {
    const parts = addr.split(",").map((s) => s.trim()).filter(Boolean);
    const area = parts.length >= 2 ? parts[1] : "";
    if (area && area.length <= 24 && !/^\d+$/.test(area) && area.toLowerCase() !== String(place.city || "").toLowerCase()) {
      return `${primarySub} · ${area}`;
    }
  }
  return primarySub;
}

function updateShortlistBadges() {
  const count = appState.shortlist.length;
  const desktopBadge = document.getElementById("desktopShortlistBadge");
  const mobileBadge = document.getElementById("mobileShortlistBadge");
  const mobileExportBtn = document.getElementById("mobileExportQuickBtn");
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
  if (mobileExportBtn) {
    mobileExportBtn.style.display = count > 0 ? "" : "none";
  }
  if (dockWrap && dockCount) {
    dockCount.textContent = String(count);
    dockWrap.style.display = count > 0 ? "flex" : "none";
  }
}

function setExploreState(state) {
  const isCity = state === "city";
  document.body.classList.toggle("has-city", isCity);
  const exploreEl = document.getElementById("exploreView");
  if (exploreEl) exploreEl.dataset.exploreState = isCity ? "city" : "globe";

  requestAnimationFrame(() => {
    if (isCity && cityMap) cityMap.resize();
    else if (globe) globe.resize();
  });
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
    if (appState.selectedCitySlug && cityMap) cityMap.resize();
  });
}

function setMapExpanded(expanded) {
  appState.mapExpanded = Boolean(expanded);
  const ws = document.getElementById("cityWorkspace");
  const btn = document.getElementById("expandMapBtn");
  const lbl = document.getElementById("expandMapLabel");
  if (ws) ws.classList.toggle("map-expanded", appState.mapExpanded);
  if (btn) btn.setAttribute("aria-pressed", String(appState.mapExpanded));
  if (lbl) lbl.textContent = appState.mapExpanded ? "Split View" : "Expand Map";

  // Smoothly resize MapLibre across the CSS width transition
  if (cityMap) {
    requestAnimationFrame(() => cityMap.resize());
    setTimeout(() => cityMap && cityMap.resize(), 160);
    setTimeout(() => cityMap && cityMap.resize(), 310);
  }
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
        if (appState.selectedCitySlug) renderPlacesAndFilters();
        if (activeDrawerPlace) openDetailDrawer(activeDrawerPlace);
      },
      onReturnToGlobe: () => {
        setActiveView("explore");
        returnToGlobe();
      }
    });
  } else {
    requestAnimationFrame(() => {
      if (appState.selectedCitySlug && cityMap) cityMap.resize();
      else if (globe) globe.resize();
    });
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

/* ==========================================================================
   STATE 1: MINIMAL BOTTOM DISCOVERY STRIP ON EMPTY 3D GLOBE
   ========================================================================== */
function renderGlobeDiscoveryStrip(regionKey = appState.activeRegion) {
  const strip = document.getElementById("globeDiscoveryStrip");
  if (!strip) return;

  const allPopular = appState.cities.filter((c) => c.is_popular);
  let hubs = regionKey && regionKey !== "global"
    ? allPopular.filter((c) => cityMatchesRegion(c, regionKey))
    : allPopular;

  // If a region has fewer than 4 popular hubs (e.g. Middle East), fill from top regional cities
  if (hubs.length < 4 && regionKey && regionKey !== "global") {
    const seen = new Set(hubs.map((c) => c.slug));
    for (const c of appState.cities) {
      if (hubs.length >= 6) break;
      if (!seen.has(c.slug) && cityMatchesRegion(c, regionKey)) {
        seen.add(c.slug);
        hubs.push(c);
      }
    }
  }
  const topHubs = (hubs.length ? hubs : allPopular).slice(0, 6);

  strip.innerHTML = topHubs.map((c) => {
    const cnt = c.counts || {};
    const total = (cnt.hotels || 0) + (cnt.restaurants || 0) + (cnt.attractions || 0);
    return `
      <button class="discovery-chip" data-discovery-slug="${escapeHtml(c.slug)}" type="button">
        <span>${escapeHtml(c.name)}</span>
        <span class="discovery-chip-count">${total.toLocaleString()}</span>
      </button>
    `;
  }).join("");

  strip.querySelectorAll("[data-discovery-slug]").forEach((btn) => {
    btn.addEventListener("click", () => openCity(btn.dataset.discoverySlug));
  });
}

/* ==========================================================================
   STATE 1 <-> STATE 2 TRANSITIONS
   ========================================================================== */
async function openCity(slug) {
  const city = appState.cities.find((c) => c.slug === slug);
  if (!city) return;

  const wasGlobe = appState.selectedCitySlug === null;
  closeDetailDrawer();

  const loadPromise = loadCityPlaces(city.slug);
  const hostelPromise = shouldIncludeHostels() ? loadCityHostels(city.slug) : Promise.resolve([]);
  const socialPromise = loadCitySocial(city.slug);
  const animPromise = wasGlobe && globe
    ? globe.flyToCityForHandoff(city, 350)
    : Promise.resolve();

  await Promise.all([loadPromise, hostelPromise, socialPromise, animPromise]);

  setSelectedCitySlug(city.slug);
  appState.filters.category = "all";
  appState.filters.subType = null;
  appState.filters.socialPlatform = null;
  appState.filters.socialSort = "buzz";
  // Soft pre-filtering from Trip Profile (never hard-locked; user can toggle any tier freely)
  appState.filters.priceTiers = getSoftBudgetTiersForProfile(appState.tripProfile);
  appState.filters.guideTier = null;
  appState.filters.source = null;
  appState.filters.query = "";
  appState.filters.mapBounds = null;
  mapMovedByUser = false;
  appState.visibleLimit = 24;
  updateSearchAreaPill(0);

  const placeSearch = document.getElementById("placeSearchInput");
  if (placeSearch) placeSearch.value = "";
  const topbarInput = document.getElementById("topbarCityInput");
  if (topbarInput) topbarInput.placeholder = `Switch city (${city.name})...`;

  renderCityHeader(city);
  setExploreState("city");
  setMobileExploreMode("list");
  renderPlacesAndFilters({ fitMap: true });

  const pane = document.getElementById("explorerPane");
  if (pane) pane.scrollTop = 0;
}

function returnToGlobe() {
  closeDetailDrawer();
  setMapExpanded(false);
  appState.filters.mapBounds = null;
  mapMovedByUser = false;
  updateSearchAreaPill(0);
  setSelectedCitySlug(null);
  setExploreState("globe");
  if (globe) {
    requestAnimationFrame(() => globe.resize());
  }
}

function renderCityHeader(city) {
  if (!city) return;
  const cnt = city.counts || {};
  document.getElementById("cityKicker").textContent = city.is_popular
    ? `Popular Hub · ${city.country}`
    : `Curated Guide · ${city.country}`;
  document.getElementById("cityTitle").textContent = city.name;
  document.getElementById("cityCoords").textContent =
    `${Math.abs(city.lat).toFixed(2)}°${city.lat >= 0 ? "N" : "S"}, ${Math.abs(city.lon).toFixed(2)}°${city.lon >= 0 ? "E" : "W"}`;

  document.getElementById("cntHotels").textContent = (cnt.hotels || 0).toLocaleString();
  document.getElementById("cntRestaurants").textContent = (cnt.restaurants || 0).toLocaleString();
  document.getElementById("cntAttractions").textContent = (cnt.attractions || 0).toLocaleString();

  const mapName = document.getElementById("cityMapCityName");
  if (mapName) mapName.textContent = city.name;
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

function formatCompactViews(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M views`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K views`;
  return v > 0 ? `${v} views` : "";
}

function formatCompactVideos(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M videos`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}K videos`;
  return v > 0 ? `${v} ${v === 1 ? "video" : "videos"}` : "";
}

function getPlatformIconSvg(platform) {
  if (platform === "tiktok") return ICON_TIKTOK;
  if (platform === "instagram") return ICON_INSTAGRAM;
  if (platform === "reddit") return ICON_REDDIT;
  return "";
}

function getPlatformLabel(platform) {
  if (platform === "tiktok") return "TikTok";
  if (platform === "instagram") return "Instagram";
  if (platform === "reddit") return "Reddit";
  return platform;
}

function renderNeutralSocialBadges(place, social) {
  // Keep each card to 1 crisp provenance/signal badge so badges never stack into pill soup
  if (social?.guide_match) {
    return `<span class="social-tag-pill guide-match">${escapeHtml(social.guide_match)}</span>`;
  }
  if (Number(social?.buzz_score || 0) >= 88) {
    return `<span class="social-tag-pill hot">Hot This Week</span>`;
  }
  return "";
}

function renderDrawerSocialProofHtml(place, social) {
  if (!social || !Number(social.buzz_score)) return "";
  const bd = social.score_breakdown || {};
  const bars = [
    { label: "Posts & Creators", val: Number(bd.volume ?? bd.creators ?? 0), max: 45 },
    { label: "Views & Reach", val: Number(bd.reach ?? bd.views ?? 0), max: 35 },
    { label: "Multi-Platform Reach", val: Number(bd.multi_platform ?? bd.cross_platform ?? 0), max: 10 },
    { label: "Recency", val: Number(bd.recency ?? 0), max: 10 }
  ];
  const mentions = Array.isArray(social.top_mentions) ? social.top_mentions.slice(0, 3) : [];
  const statsParts = [];
  if (social.video_count > 0) statsParts.push(formatCompactVideos(social.video_count));
  if (social.creator_count > 0) statsParts.push(`${social.creator_count} ${social.creator_count === 1 ? "creator" : "creators"}`);
  const viewsText = formatCompactViews(social.total_views);
  if (viewsText) statsParts.push(viewsText);

  return `
    <section class="drawer-social-card" aria-label="Social Buzz">
      <div class="drawer-social-head">
        <div class="drawer-social-title-wrap">
          <span class="drawer-buzz-pill telemetry-num">${ICON_FLAME}<span>${Math.round(social.buzz_score)} / 100 Buzz</span></span>
          ${renderNeutralSocialBadges(place, social)}
        </div>
        ${statsParts.length ? `<div class="drawer-social-stats telemetry-num">${escapeHtml(statsParts.join(" · "))}</div>` : ""}
      </div>

      ${social.viral_hook ? `<p class="drawer-viral-hook">${escapeHtml(social.viral_hook)}</p>` : ""}

      <div class="buzz-breakdown">
        ${bars.map((b) => {
          const pct = Math.max(4, Math.min(100, Math.round((b.val / b.max) * 100)));
          return `
            <div class="buzz-bar-row">
              <div class="buzz-bar-top">
                <span>${b.label}</span>
                <span class="telemetry-num">${b.val}/${b.max}</span>
              </div>
              <div class="buzz-bar-track"><span class="buzz-bar-fill" style="width:${pct}%;"></span></div>
            </div>
          `;
        }).join("")}
      </div>

      ${mentions.length ? `
        <div class="drawer-mentions-wrap">
          <div class="drawer-mentions-kicker">Top Mentions &amp; Sources</div>
          <div class="drawer-mentions-list">
            ${mentions.map((m) => `
              <a class="mention-card" href="${escapeHtml(m.url || "#")}" target="_blank" rel="noopener noreferrer">
                <div class="mention-head">
                  <span class="mention-plat-chip plat-${escapeHtml(m.platform)}">
                    ${getPlatformIconSvg(m.platform)}
                    <span>${escapeHtml(m.handle || getPlatformLabel(m.platform))}</span>
                  </span>
                  <span class="mention-metric telemetry-num">${escapeHtml(m.metric_label || "")}${m.age ? ` · ${escapeHtml(m.age)}` : ""}</span>
                </div>
                ${m.excerpt ? `<p class="mention-excerpt">${escapeHtml(m.excerpt)}</p>` : ""}
              </a>
            `).join("")}
          </div>
        </div>
      ` : ""}
    </section>
  `;
}

/* ==========================================================================
   PHOTO-FREE SLIDE-OVER PLACE DETAIL DRAWER
   ========================================================================== */
function openDetailDrawer(place) {
  if (!place) return;
  activeDrawerPlace = place;
  const backdrop = document.getElementById("detailDrawerBackdrop");
  const drawer = document.getElementById("detailDrawer");
  if (!backdrop || !drawer) return;

  const saved = isShortlisted(place.id);
  const cleanGuideLabel = sanitizeConsumerLabel(place.guide_label);
  const allBadges = Array.from(
    new Set(
      (Array.isArray(place.badges) && place.badges.length ? place.badges : [cleanGuideLabel])
        .map(sanitizeConsumerLabel)
        .filter(Boolean)
    )
  );
  const sources = Array.from(new Set(getPlaceSources(place).map((s) => SOURCE_LABELS[s] || sanitizeConsumerLabel(s)).filter(Boolean)));
  const cleanSummary = sanitizeConsumerSummary(place);
  const viewsLabel = formatAnnualViews(place.annual_views);
  const hasRating = place.guest_rating !== null && place.guest_rating !== undefined && Number(place.guest_rating) > 0;
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.lat},${place.lon}`)}`;

  drawer.innerHTML = `
    <div class="drawer-head">
      <div class="drawer-head-left">
        ${renderMedallionHtml(place, "lg")}
        <div style="min-width:0;">
          <h2 id="drawerPlaceTitle" class="drawer-title">${escapeHtml(place.name)}</h2>
          <div class="drawer-subtitle">${escapeHtml(extractAreaLabel(place))}</div>
        </div>
      </div>
      <button id="closeDrawerBtn" class="drawer-close-btn" type="button" aria-label="Close details">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>

    <div class="drawer-scroll">
      <div class="drawer-badges">
        <span class="tier-badge primary-tier">${escapeHtml(cleanGuideLabel)}</span>
        ${allBadges.filter((b) => b && b !== cleanGuideLabel).map((b) => `<span class="tier-badge">${escapeHtml(b)}</span>`).join("")}
        <span class="price-tag" style="margin-left:auto;">${escapeHtml(formatCardPrice(place))}</span>
      </div>

      <p class="drawer-summary">${escapeHtml(cleanSummary)}</p>

      ${renderDrawerSocialProofHtml(place, place.social)}

      <div class="drawer-meta-card">
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Address</span>
          <span class="drawer-meta-val">${escapeHtml(place.address)}</span>
        </div>
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Coordinates</span>
          <span class="drawer-meta-val telemetry-num">${place.approx_location ? "City center approx." : `${Math.abs(place.lat).toFixed(4)}°${place.lat >= 0 ? "N" : "S"}, ${Math.abs(place.lon).toFixed(4)}°${place.lon >= 0 ? "E" : "W"}`}</span>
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
          <span class="drawer-meta-lbl">Sources</span>
          <span class="drawer-meta-val">${escapeHtml(sources.join(" · "))}</span>
        </div>
      </div>
    </div>

    <div class="drawer-actions">
      <button id="drawerShortlistBtn" class="btn ${saved ? "btn-primary" : "btn-warm"}" type="button" style="width:100%;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="${saved ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
        </svg>
        <span>${saved ? "Saved in Walklist" : "Save to Walklist"}</span>
      </button>
      <div class="drawer-secondary-actions" style="${place.url ? "" : "grid-template-columns:1fr;"}">
        <a class="btn btn-sm" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a>
        ${place.url ? `<a class="btn btn-sm" href="${escapeHtml(place.url)}" target="_blank" rel="noopener noreferrer">Official Website</a>` : ""}
      </div>
    </div>
  `;

  backdrop.classList.add("open");
  highlightListCard(place.id, false);
  if (cityMap) {
    cityMap.setActivePlace(place.id);
    cityMap.focusPlace(place);
  }

  drawer.querySelector("#closeDrawerBtn")?.addEventListener("click", closeDetailDrawer);
  drawer.querySelector("#drawerShortlistBtn")?.addEventListener("click", () => {
    const added = toggleShortlist(place);
    updateShortlistBadges();
    renderPlacesAndFilters();
    openDetailDrawer(place);
    showToast(added ? `Saved "${place.name}" to Walklist` : `Removed "${place.name}" from Walklist`);
  });
}

function closeDetailDrawer() {
  activeDrawerPlace = null;
  document.getElementById("detailDrawerBackdrop")?.classList.remove("open");
  highlightListCard(null, false);
  if (cityMap) {
    cityMap.setActivePlace(null);
    cityMap.setHoveredPlace(null);
  }
}

/* ==========================================================================
   PHOTO-FREE PLACE CARD RENDERER (SVG MEDALLION + CALM WHITE SURFACE)
   ========================================================================== */
function renderSocialCardHtml(p) {
  const s = p.social || {};
  const shortlisted = isShortlisted(p.id);
  const isHighlighted = activeCardHighlightId === p.id;
  const buzz = Math.round(Number(s.buzz_score || p.buzz_score || 0));
  const videosText = formatCompactVideos(s.video_count);
  const viewsText = formatCompactViews(s.total_views);
  const platforms = Array.isArray(s.platforms) ? s.platforms : [];
  const metaBits = [
    videosText || (s.creator_count ? `${s.creator_count} ${s.creator_count === 1 ? "creator" : "creators"}` : ""),
    viewsText
  ].filter(Boolean).join(" · ");

  return `
    <article class="place-card social-card ${isHighlighted ? "map-active" : ""}" data-place-id="${escapeHtml(p.id)}" tabindex="0" role="button" aria-label="View social buzz for ${escapeHtml(p.name)}">
      <div class="place-card-top">
        ${renderMedallionHtml(p)}
        <div class="place-title-group">
          <div class="social-title-row">
            <h3 class="place-name">${escapeHtml(p.name)}</h3>
            <span class="buzz-badge telemetry-num ${buzz >= 85 ? "hot" : ""}">${ICON_FLAME}<span>${buzz}</span></span>
          </div>
          <div class="place-sub">${escapeHtml(p.neighborhood || extractAreaLabel(p))}</div>
        </div>
        <button
          class="heart-btn ${shortlisted ? "active" : ""}"
          data-shortlist-id="${escapeHtml(p.id)}"
          type="button"
          aria-label="${shortlisted ? "Remove from Walklist" : "Save to Walklist"}"
          aria-pressed="${shortlisted}">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="${shortlisted ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
          </svg>
        </button>
      </div>

      ${s.viral_hook ? `<p class="social-viral-hook">${escapeHtml(s.viral_hook)}</p>` : ""}

      <div class="social-card-footer">
        <div class="social-platforms-group">
          <span class="platform-icons-row" aria-label="Trending platforms">
            ${platforms.map((pl) => `<span class="plat-dot plat-${escapeHtml(pl)}" title="${escapeHtml(getPlatformLabel(pl))}">${getPlatformIconSvg(pl)}</span>`).join("")}
          </span>
          ${metaBits ? `<span class="social-stats-txt telemetry-num">${escapeHtml(metaBits)}</span>` : ""}
        </div>
        <div class="social-badges-right">
          ${renderNeutralSocialBadges(p, s)}
          <span class="price-tag">${escapeHtml(p.price_label || "$$")}</span>
        </div>
      </div>
    </article>
  `;
}

function renderPlaceCardHtml(p) {
  const shortlisted = isShortlisted(p.id);
  const isHighlighted = activeCardHighlightId === p.id;
  return `
    <article class="place-card ${isHighlighted ? "map-active" : ""}" data-place-id="${escapeHtml(p.id)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(p.name)}">
      <div class="place-card-top">
        ${renderMedallionHtml(p)}
        <div class="place-title-group">
          <h3 class="place-name">${escapeHtml(p.name)}</h3>
          <div class="place-sub">${escapeHtml(extractAreaLabel(p))}${p.approx_location ? `<span class="approx-note">&middot; City center approx.</span>` : ""}</div>
        </div>
        <button
          class="heart-btn ${shortlisted ? "active" : ""}"
          data-shortlist-id="${escapeHtml(p.id)}"
          type="button"
          aria-label="${shortlisted ? "Remove from Walklist" : "Save to Walklist"}"
          aria-pressed="${shortlisted}">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="${shortlisted ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
          </svg>
        </button>
      </div>
      <div class="place-card-bottom">
        <span class="tier-badge primary-tier">${escapeHtml(sanitizeConsumerLabel(p.guide_label))}</span>
        <span class="price-tag">${escapeHtml(formatCardPrice(p))}</span>
      </div>
    </article>
  `;
}

function bindCardEvents(container, placeById) {
  container.querySelectorAll("[data-shortlist-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const place = placeById.get(btn.dataset.shortlistId);
      if (!place) return;
      const added = toggleShortlist(place);
      updateShortlistBadges();
      renderPlacesAndFilters();
      showToast(added ? `Saved "${place.name}" to Walklist` : `Removed "${place.name}" from Walklist`);
    });
  });

  container.querySelectorAll(".place-card").forEach((card) => {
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
    card.addEventListener("mouseenter", () => {
      if (cityMap) cityMap.setHoveredPlace(pid);
    });
    card.addEventListener("mouseleave", () => {
      if (cityMap && (!activeDrawerPlace || activeDrawerPlace.id !== pid)) {
        cityMap.setHoveredPlace(null);
      }
    });
  });
}

/* ==========================================================================
   SINGLE-ROW TOOLBAR + SUB-TYPE PILLS + GROUPED SHELVES / 2-COL GRID + 2D MAP
   ========================================================================== */
function renderPlacesAndFilters({ fitMap = false } = {}) {
  if (!appState.selectedCitySlug) return;
  const places = getActiveCityPlaces();
  const socialPlaces = getActiveCitySocialPlaces();
  const f = appState.filters;
  const isSocialMode = f.category === "social";

  let regularState;
  if (isSocialMode) {
    // Preserve f.priceTiers for Social Buzz; only read category counts from catalog places
    const savedCat = f.category;
    const savedPrices = [...f.priceTiers];
    f.category = "all";
    f.priceTiers = [];
    regularState = computeCrossFilteredState(places);
    f.category = savedCat;
    f.priceTiers = savedPrices;
  } else {
    regularState = computeCrossFilteredState(places);
  }
  const socialState = computeSocialFilteredState(socialPlaces);

  const activeFiltered = isSocialMode ? socialState.filtered : regularState.filtered;
  const activePriceOptions = isSocialMode ? socialState.priceOptions : regularState.priceOptions;
  lastFilteredPlaces = activeFiltered;

  // Update 2D City Map Pins (returns exact count of plottable geocoded pins)
  let plottableCount = activeFiltered.filter((p) => !p.approx_location && !p.coord_outlier).length;
  if (cityMap) {
    plottableCount = cityMap.setPlaces(activeFiltered, {
      fit: fitMap,
      cityMeta: getActiveCityMeta(),
      activeCategory: f.category,
      animateFit: true
    });
  }
  const pinCountEl = document.getElementById("cityMapPinCount");
  if (pinCountEl) {
    pinCountEl.textContent = `${plottableCount.toLocaleString()} ${plottableCount === 1 ? "pin" : "pins"}`;
  }
  updateSearchAreaPill(activeFiltered.length);

  // Toggle micro Social Buzz legend pill on bottom-left of 2D map
  const socialLegend = document.getElementById("socialMapLegend");
  if (socialLegend) {
    socialLegend.classList.toggle("visible", isSocialMode && socialState.totalSocial > 0);
  }

  // Sync Sort Dropdown options between regular categories and Social Buzz
  const sortSel = document.getElementById("sortSelect");
  if (sortSel) {
    const mode = isSocialMode ? "social" : "regular";
    if (sortSel.dataset.sortMode !== mode) {
      sortSel.dataset.sortMode = mode;
      if (isSocialMode) {
        sortSel.innerHTML = `
          <option value="buzz">Buzz Score</option>
          <option value="creators">Most Videos &amp; Posts</option>
          <option value="views">Most Views</option>
        `;
      } else {
        sortSel.innerHTML = `
          <option value="distinction">Recommended</option>
          <option value="price_asc">Price: Low &rarr; High</option>
          <option value="price_desc">Price: High &rarr; Low</option>
          <option value="name_asc">Name A&ndash;Z</option>
        `;
      }
    }
    sortSel.value = isSocialMode ? (f.socialSort || "buzz") : (f.sort || "distinction");
  }

  // 1. Category Pills (Overview, Stays, Dining, Sights, Social Buzz)
  const catPillsEl = document.getElementById("categoryPills");
  const categories = [
    { id: "all",        label: "Overview",    count: regularState.categoryCounts.all,        icon: "" },
    { id: "hotel",      label: "Stays",       count: regularState.categoryCounts.hotel,      icon: "" },
    { id: "restaurant", label: "Dining",      count: regularState.categoryCounts.restaurant, icon: "" },
    { id: "attraction", label: "Sights",      count: regularState.categoryCounts.attraction, icon: "" },
    { id: "social",     label: "Social Buzz", count: socialState.totalSocial,                icon: ICON_FLAME }
  ];
  catPillsEl.innerHTML = categories.map((c) => `
    <button class="cat-pill ${c.id === "social" ? "cat-pill-social" : ""} ${f.category === c.id ? "active" : ""}" data-cat="${c.id}" type="button" role="tab" aria-selected="${f.category === c.id}">
      ${c.icon}
      <span>${c.label}</span>
      <span class="pill-count">${c.count}</span>
    </button>
  `).join("");

  catPillsEl.querySelectorAll("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.filters.category = btn.dataset.cat;
      appState.filters.subType = null;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // 2. Neutral Multi-Select Budget Pills (bidirectional across regular AND Social Buzz)
  const budgetEl = document.getElementById("budgetPills");
  budgetEl.innerHTML = activePriceOptions.map((pt) => {
    const active = f.priceTiers.includes(pt.tier);
    return `
      <button class="budget-pill ${active ? "active" : ""}" data-price="${pt.tier}" type="button" aria-pressed="${active}" title="${pt.label} (${pt.count})">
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

  // Sync Stays count in header when hostels are unlocked
  const cntHotelsEl = document.getElementById("cntHotels");
  if (cntHotelsEl) {
    cntHotelsEl.textContent = places.filter((p) => p.category === "hotel").length.toLocaleString();
  }

  // Toggle Guide Filters button cleanly when inside Social Buzz (platform sub-filters take over)
  const moreFiltersWrap = document.querySelector(".more-filters-wrap");
  if (moreFiltersWrap) moreFiltersWrap.style.display = isSocialMode ? "none" : "";

  // Hostels Opt-In Chip inside Guide Filters Popover (under Stays / Overview)
  const hostelsRow = document.getElementById("hostelsOptRow");
  const hostelsChip = document.getElementById("includeHostelsChip");
  if (hostelsRow && hostelsChip) {
    const showOpt = f.category === "hotel" || f.category === "all";
    hostelsRow.style.display = showOpt ? "flex" : "none";
    const enabled = shouldIncludeHostels();
    hostelsChip.classList.toggle("active", enabled);
    hostelsChip.setAttribute("aria-pressed", String(enabled));
    hostelsChip.textContent = enabled ? "Hostels Included" : "Include Hostels";
  }

  // 3. Guide Filters Popover (Guide Tiers + Data Sources)
  const { filtered, subTypeOptions, guideOptions, sourceOptions, totalInCity } = regularState;
  const subFilterCount = (f.guideTier ? 1 : 0) + (f.source ? 1 : 0) + (appState.filters.includeHostels ? 1 : 0);
  const moreBtn = document.getElementById("moreFiltersBtn");
  const moreLabel = document.getElementById("moreFiltersLabel");
  moreBtn.classList.toggle("has-active", subFilterCount > 0);
  moreLabel.textContent = subFilterCount > 0 ? `Guide Filters · ${subFilterCount}` : "Guide Filters";

  document.getElementById("clearGuideBtn").style.display = f.guideTier !== null ? "inline-block" : "none";
  document.getElementById("clearSourceBtn").style.display = f.source !== null ? "inline-block" : "none";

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

  // 4. Contextual Sub-Type / Social Platform Pills Strip (Strictly Neutral Platforms)
  const subtypeStrip = document.getElementById("subtypeStrip");
  if (isSocialMode && socialState.totalSocial > 0) {
    const pc = socialState.platformCounts;
    subtypeStrip.classList.add("visible");
    subtypeStrip.innerHTML = `
      <button class="subtype-pill ${f.socialPlatform === null ? "active" : ""}" data-social-plat="all" type="button">
        <span>All Platforms</span>
        <span class="pill-count">${pc.all}</span>
      </button>
      <button class="subtype-pill ${f.socialPlatform === "tiktok" ? "active" : ""}" data-social-plat="tiktok" type="button">
        ${ICON_TIKTOK}<span>TikTok</span><span class="pill-count">${pc.tiktok}</span>
      </button>
      <button class="subtype-pill ${f.socialPlatform === "instagram" ? "active" : ""}" data-social-plat="instagram" type="button">
        ${ICON_INSTAGRAM}<span>Instagram</span><span class="pill-count">${pc.instagram}</span>
      </button>
      <button class="subtype-pill ${f.socialPlatform === "reddit" ? "active" : ""}" data-social-plat="reddit" type="button">
        ${ICON_REDDIT}<span>Reddit</span><span class="pill-count">${pc.reddit}</span>
      </button>
    `;
    subtypeStrip.querySelectorAll("[data-social-plat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.socialPlat;
        appState.filters.socialPlatform = val === "all" ? null : (appState.filters.socialPlatform === val ? null : val);
        appState.visibleLimit = 24;
        renderPlacesAndFilters();
      });
    });
  } else if (!isSocialMode && f.category !== "all" && subTypeOptions.length > 1) {
    subtypeStrip.classList.add("visible");
    subtypeStrip.innerHTML = `
      <button class="subtype-pill ${f.subType === null ? "active" : ""}" data-subtype="all" type="button">
        <span>All</span>
      </button>
      ${subTypeOptions.map((st) => `
        <button class="subtype-pill ${f.subType === st.id ? "active" : ""}" data-subtype="${escapeHtml(st.id)}" type="button">
          <span>${escapeHtml(st.label)}</span>
          <span class="pill-count">${st.count}</span>
        </button>
      `).join("")}
    `;
    subtypeStrip.querySelectorAll("[data-subtype]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.subtype;
        appState.filters.subType = val === "all" ? null : (appState.filters.subType === val ? null : val);
        appState.visibleLimit = 24;
        renderPlacesAndFilters();
      });
    });
  } else {
    subtypeStrip.classList.remove("visible");
    subtypeStrip.innerHTML = "";
  }

  // 5. Results Meta
  const hasAnyFilter =
    f.category !== "all" ||
    f.subType !== null ||
    f.priceTiers.length > 0 ||
    f.guideTier !== null ||
    f.source !== null ||
    f.includeHostels === true ||
    f.socialPlatform !== null ||
    f.mapBounds !== null ||
    (f.query || "").trim() !== "";
  document.getElementById("resetFiltersBtn").style.display = hasAnyFilter ? "inline-block" : "none";

  const cityMeta = getActiveCityMeta();
  const container = document.getElementById("placesContainer");
  const loadMoreWrap = document.getElementById("loadMoreWrap");

  // 6S. Social Buzz Dedicated View
  if (isSocialMode) {
    if (socialState.totalSocial === 0) {
      document.getElementById("resultsCount").innerHTML = `Social Buzz &middot; <strong>${escapeHtml(cityMeta?.name || "City")}</strong>`;
      container.innerHTML = `
        <div class="empty-state">
          <h3>Social trends coming soon for ${escapeHtml(cityMeta?.name || "this city")}</h3>
          <p style="margin:0 0 14px;font-size:13px;">Social trends coming soon for this city &mdash; add any TikTok or IG spot directly inside Walklist!</p>
          <button id="emptyOpenWalklistBtn" class="btn btn-primary btn-sm" type="button">Open Walklist</button>
        </div>
      `;
      container.querySelector("#emptyOpenWalklistBtn")?.addEventListener("click", () => setActiveView("itinerary"));
      loadMoreWrap.style.display = "none";
      return;
    }

    if (!socialState.filtered.length) {
      document.getElementById("resultsCount").innerHTML = `<strong>0</strong> matching social buzz spots in ${escapeHtml(cityMeta?.name || "City")}`;
      container.innerHTML = `
        <div class="empty-state">
          <h3>No matching Social Buzz picks</h3>
          <p style="margin:0 0 14px;font-size:13px;">Try clearing your platform or budget filter.</p>
          <button id="emptySocialResetBtn" class="btn btn-primary btn-sm" type="button">Reset Social Filters</button>
        </div>
      `;
      container.querySelector("#emptySocialResetBtn")?.addEventListener("click", () => {
        appState.filters.socialPlatform = null;
        appState.filters.priceTiers = [];
        appState.filters.query = "";
        const inp = document.getElementById("placeSearchInput");
        if (inp) inp.value = "";
        renderPlacesAndFilters();
      });
      loadMoreWrap.style.display = "none";
      return;
    }

    const slice = socialState.filtered.slice(0, appState.visibleLimit);
    const sliceMap = new Map(slice.map((p) => [p.id, p]));
    document.getElementById("resultsCount").innerHTML = `
      Trending on Social &middot; <strong>${slice.length.toLocaleString()}</strong> of <strong>${socialState.filtered.length.toLocaleString()}</strong> viral spots in ${escapeHtml(cityMeta?.name || "City")}
    `;
    container.innerHTML = `<div class="places-grid">${slice.map(renderSocialCardHtml).join("")}</div>`;
    bindCardEvents(container, sliceMap);

    if (socialState.filtered.length > appState.visibleLimit) {
      loadMoreWrap.style.display = "flex";
      const rem = socialState.filtered.length - appState.visibleLimit;
      document.getElementById("loadMoreBtn").textContent = `Load More (${rem.toLocaleString()} remaining)`;
    } else {
      loadMoreWrap.style.display = "none";
    }
    return;
  }

  const isOverviewShelves =
    f.category === "all" &&
    !(f.query || "").trim() &&
    f.guideTier === null &&
    f.source === null &&
    f.mapBounds === null;

  if (!filtered.length) {
    document.getElementById("resultsCount").innerHTML = `<strong>0</strong> matching picks in ${escapeHtml(cityMeta?.name || "City")}`;
    container.innerHTML = `
      <div class="empty-state">
        <h3>No matching curated picks</h3>
        <p style="margin:0 0 14px;font-size:13px;">Try clearing one of your active filters or search terms.</p>
        <button id="emptyResetBtn" class="btn btn-primary btn-sm" type="button">Reset Filters</button>
      </div>
    `;
    container.querySelector("#emptyResetBtn")?.addEventListener("click", resetAllFilters);
    loadMoreWrap.style.display = "none";
    return;
  }

  // 6A. Grouped Shelves on City Overview (Trending on Social + Where to Stay / Where to Eat / What to See & Do)
  if (isOverviewShelves) {
    const stays = filtered.filter((p) => p.category === "hotel");
    const dining = filtered.filter((p) => p.category === "restaurant");
    const sights = filtered.filter((p) => p.category === "attraction");

    const shelves = [
      { key: "hotel",      title: "Where to Stay",    items: stays },
      { key: "restaurant", title: "Where to Eat",     items: dining },
      { key: "attraction", title: "What to See & Do", items: sights }
    ].filter((s) => s.items.length > 0);

    document.getElementById("resultsCount").innerHTML = `
      <strong>${filtered.length.toLocaleString()}</strong> places in ${escapeHtml(cityMeta?.name || "City")}
    `;

    const shownMap = new Map();
    const topSocial = socialState.filtered.slice(0, 4);
    topSocial.forEach((p) => shownMap.set(p.id, p));

    const socialShelfHtml = topSocial.length > 0 ? `
      <section class="shelf-section shelf-social" data-shelf-cat="social">
        <div class="shelf-head">
          <h2 class="shelf-title shelf-title-social">${ICON_FLAME}<span>Trending on Social</span></h2>
          <button class="shelf-see-all" data-see-all-cat="social" type="button">
            <span>See all (<span class="telemetry-num">${socialState.filtered.length.toLocaleString()}</span>) &rarr;</span>
          </button>
        </div>
        <div class="places-grid">
          ${topSocial.map(renderSocialCardHtml).join("")}
        </div>
      </section>
    ` : "";

    container.innerHTML = `
      <div class="shelves-stack">
        ${socialShelfHtml}
        ${shelves.map((shelf) => {
          const topFour = shelf.items.slice(0, 4);
          topFour.forEach((p) => shownMap.set(p.id, p));
          return `
            <section class="shelf-section" data-shelf-cat="${shelf.key}">
              <div class="shelf-head">
                <h2 class="shelf-title">${shelf.title}</h2>
                <button class="shelf-see-all" data-see-all-cat="${shelf.key}" type="button">
                  <span>See all (<span class="telemetry-num">${shelf.items.length.toLocaleString()}</span>) &rarr;</span>
                </button>
              </div>
              <div class="places-grid">
                ${topFour.map(renderPlaceCardHtml).join("")}
              </div>
            </section>
          `;
        }).join("")}
      </div>
    `;

    container.querySelectorAll("[data-see-all-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        appState.filters.category = btn.dataset.seeAllCat;
        appState.filters.subType = null;
        appState.visibleLimit = 24;
        renderPlacesAndFilters();
        const pane = document.getElementById("explorerPane");
        if (pane) pane.scrollTop = 0;
      });
    });

    bindCardEvents(container, shownMap);
    loadMoreWrap.style.display = "none";
    return;
  }

  // 6B. Category Drill-Down / Filtered 2-Column Editorial Grid
  document.getElementById("resultsCount").innerHTML = `
    Showing <strong>${Math.min(appState.visibleLimit, filtered.length).toLocaleString()}</strong> of
    <strong>${filtered.length.toLocaleString()}</strong> picks in ${escapeHtml(cityMeta?.name || "City")}
    <span style="color:var(--ink-muted);">(${totalInCity.toLocaleString()} total)</span>
  `;

  const slice = filtered.slice(0, appState.visibleLimit);
  const sliceMap = new Map(slice.map((p) => [p.id, p]));
  container.innerHTML = `<div class="places-grid">${slice.map(renderPlaceCardHtml).join("")}</div>`;
  bindCardEvents(container, sliceMap);

  if (filtered.length > appState.visibleLimit) {
    loadMoreWrap.style.display = "flex";
    const rem = filtered.length - appState.visibleLimit;
    document.getElementById("loadMoreBtn").textContent = `Load More (${rem.toLocaleString()} remaining)`;
  } else {
    loadMoreWrap.style.display = "none";
  }
}

function handleMapPinClick(placeId) {
  const place = lastFilteredPlaces.find((p) => p.id === placeId)
    || getActiveCitySocialPlaces().find((p) => p.id === placeId)
    || getActiveCityPlaces().find((p) => p.id === placeId);
  if (!place) return;

  // If clicked pin isn't currently visible on the Overview top-4 shelves, switch to its category
  const existingCard = document.querySelector(`.place-card[data-place-id="${CSS.escape(place.id)}"]`);
  if (!existingCard) {
    if (appState.filters.category === "all") {
      appState.filters.category = place.category;
      appState.filters.subType = null;
    }
    const idx = lastFilteredPlaces.findIndex((p) => p.id === place.id);
    if (idx >= appState.visibleLimit) appState.visibleLimit = idx + 12;
    renderPlacesAndFilters();
  }

  highlightListCard(place.id, true);
  openDetailDrawer(place);
}

function resetAllFilters() {
  appState.filters.category = "all";
  appState.filters.subType = null;
  appState.filters.priceTiers = [];
  appState.filters.guideTier = null;
  appState.filters.source = null;
  appState.filters.includeHostels = false;
  appState.filters.socialPlatform = null;
  appState.filters.query = "";
  appState.filters.mapBounds = null;
  mapMovedByUser = false;
  appState.visibleLimit = 24;
  const inp = document.getElementById("placeSearchInput");
  if (inp) inp.value = "";
  renderPlacesAndFilters({ fitMap: true });
}

/* ==========================================================================
   GLOBAL CITY AUTOCOMPLETE (SHARED BY STATE 1 HERO & STATE 2 TOPBAR)
   ========================================================================== */
function bindCityAutocompletePair(inputId, clearId, dropdownId, wrapSelector) {
  const input = document.getElementById(inputId);
  const clearBtn = document.getElementById(clearId);
  const dropdown = document.getElementById(dropdownId);
  if (!input || !clearBtn || !dropdown) return;

  let flatList = [];
  let highlightIdx = -1;

  const renderDropdown = () => {
    const q = input.value.trim().toLowerCase();
    clearBtn.classList.toggle("visible", q.length > 0);

    const matches = q
      ? appState.cities.filter((c) => c.name.toLowerCase().includes(q) || c.country.toLowerCase().includes(q))
      : appState.cities;

    const popular = matches.filter((c) => c.is_popular).slice(0, 10);
    const others = matches.filter((c) => !c.is_popular).slice(0, q ? 18 : 10);

    flatList = [...popular, ...others];
    highlightIdx = flatList.length ? 0 : -1;

    if (!flatList.length) {
      dropdown.innerHTML = `<div class="city-dd-group">No destinations matching "${escapeHtml(q)}"</div>`;
      dropdown.classList.add("open");
      return;
    }

    let gIdx = 0;
    const renderItem = (c) => {
      const idx = gIdx++;
      const cnt = c.counts || {};
      const total = (cnt.hotels || 0) + (cnt.restaurants || 0) + (cnt.attractions || 0);
      return `
        <button class="city-dd-item ${idx === highlightIdx ? "highlighted" : ""}" data-dd-idx="${idx}" data-dd-slug="${escapeHtml(c.slug)}" type="button" role="option">
          <span>
            <span class="city-dd-name">${escapeHtml(c.name)}</span>
            <span class="city-dd-country">${escapeHtml(c.country)}</span>
          </span>
          <span class="city-dd-counts">${total.toLocaleString()} picks</span>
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
        setActiveView("explore");
        openCity(slug);
      });
    });
  };

  const updateHighlight = () => {
    dropdown.querySelectorAll("[data-dd-idx]").forEach((el) => {
      const active = Number(el.dataset.ddIdx) === highlightIdx;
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
      if (flatList.length) { highlightIdx = (highlightIdx + 1) % flatList.length; updateHighlight(); }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatList.length) { highlightIdx = (highlightIdx - 1 + flatList.length) % flatList.length; updateHighlight(); }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = flatList[highlightIdx] || flatList[0];
      if (target) {
        dropdown.classList.remove("open");
        input.value = "";
        clearBtn.classList.remove("visible");
        setActiveView("explore");
        openCity(target.slug);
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
    if (!e.target.closest(wrapSelector)) dropdown.classList.remove("open");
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
      statusEl.textContent = `Merged ${importedCount.toLocaleString()} places across ${cityCount.toLocaleString()} cities into Walkish.`;
      renderGlobeDiscoveryStrip();
      if (appState.selectedCitySlug) {
        renderCityHeader(getActiveCityMeta());
        renderPlacesAndFilters();
      }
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
  // Brand logo resets cleanly to State 1 (Empty 100% 3D Globe)
  document.getElementById("brandHomeBtn")?.addEventListener("click", () => {
    setActiveView("explore");
    returnToGlobe();
  });

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });

  document.getElementById("shortlistDockBtn")?.addEventListener("click", () => setActiveView("itinerary"));

  document.getElementById("mobileMapListToggle")?.addEventListener("click", () => {
    setMobileExploreMode(appState.mobileExploreMode === "list" ? "map" : "list");
  });

  document.getElementById("backToGlobeBtn")?.addEventListener("click", returnToGlobe);

  document.getElementById("expandMapBtn")?.addEventListener("click", () => {
    setMapExpanded(!appState.mapExpanded);
  });

  // Floating "Search this area" / "Showing area (N) · Reset" Pill
  document.getElementById("searchAreaPill")?.addEventListener("click", () => {
    if (!cityMap) return;
    if (appState.filters.mapBounds) {
      appState.filters.mapBounds = null;
      mapMovedByUser = false;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
      showToast("Cleared map area filter.");
    } else {
      const b = cityMap.getVisibleBounds();
      if (!b) return;
      appState.filters.mapBounds = b;
      mapMovedByUser = false;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
      showToast("Filtered list to visible map area.");
    }
  });

  // Floating Bottom-Right Map Controls (+ / - / Recenter)
  document.getElementById("mapZoomInBtn")?.addEventListener("click", () => { if (cityMap) cityMap.zoomIn(); });
  document.getElementById("mapZoomOutBtn")?.addEventListener("click", () => { if (cityMap) cityMap.zoomOut(); });
  document.getElementById("mapRecenterBtn")?.addEventListener("click", () => {
    appState.filters.mapBounds = null;
    mapMovedByUser = false;
    updateSearchAreaPill(0);
    if (cityMap) cityMap.recenter();
    renderPlacesAndFilters();
  });

  document.getElementById("mobileExportQuickBtn")?.addEventListener("click", () => {
    if (!appState.shortlist.length) {
      showToast("Save a place first to preview your Walkish dossier.");
      return;
    }
    openPdfPreviewModal();
  });

  // Globe Zoom Controls & Region Jump Pills
  document.getElementById("globeZoomInBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1.45); });
  document.getElementById("globeZoomOutBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1 / 1.45); });
  document.getElementById("globeZoomResetBtn")?.addEventListener("click", () => {
    if (globe) globe.resetView();
    document.querySelectorAll("[data-region]").forEach((b) => b.classList.toggle("active", b.dataset.region === "global"));
  });

  // Reopen 3-Step Trip Vibe Selector from Topbar Pill
  document.getElementById("tripVibeBtn")?.addEventListener("click", () => {
    if (!onboarding) return;
    if (globe && appState.selectedCitySlug === null) globe.setAmbientSpin(true);
    onboarding.open(appState.tripProfile);
  });

  // Include Hostels Toggle Chip inside Guide Filters Popover
  document.getElementById("includeHostelsChip")?.addEventListener("click", async () => {
    if (appState.tripProfile?.budget === "backpacker") {
      // Allow toggling hostels off even from Backpacker mode by switching vibe budget to mix
      saveTripProfile({ ...appState.tripProfile, budget: "mix" });
      appState.filters.includeHostels = false;
      updateTripVibePill();
      renderPlacesAndFilters();
      showToast("Hostels hidden from Stays.");
      return;
    }
    const next = !appState.filters.includeHostels;
    appState.filters.includeHostels = next;
    if (next && appState.selectedCitySlug) {
      await loadCityHostels(appState.selectedCitySlug);
    }
    renderPlacesAndFilters();
    showToast(next ? "Curated hostels unlocked under Stays." : "Hostels hidden from Stays.");
  });

  document.querySelectorAll("[data-region]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.region;
      setActiveRegionUI(key);
      if (globe) globe.focusRegion(key);
    });
  });

  // Guide Filters Popover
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
    if (appState.filters.category === "social") {
      appState.filters.socialSort = e.target.value;
    } else {
      appState.filters.sort = e.target.value;
    }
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
  bindCityAutocompletePair("heroCityInput", "heroCityClear", "heroCityDropdown", '[data-search-scope="hero"]');
  bindCityAutocompletePair("topbarCityInput", "topbarCityClear", "topbarCityDropdown", '[data-search-scope="topbar"]');
  bindSourcesModal();
  bindPdfModalControls();
  bindItineraryToolbar({
    onOpenPdf: openPdfPreviewModal,
    onShortlistChange: () => {
      updateShortlistBadges();
      if (appState.selectedCitySlug) renderPlacesAndFilters();
      if (activeDrawerPlace) openDetailDrawer(activeDrawerPlace);
    },
    onReturnToGlobe: () => {
      setActiveView("explore");
      returnToGlobe();
    }
  });
  updateShortlistBadges();

  // Strictly start in State 1: Empty 100% 3D Globe (selectedCitySlug = null)
  setSelectedCitySlug(null);
  setExploreState("globe");
  setMobileExploreMode("list");
  updateTripVibePill();

  onboarding = new WalkishOnboarding(document.getElementById("onboardingBackdrop"), {
    onSkip: () => {
      if (globe) globe.setAmbientSpin(false);
      saveOnboardedStatus("skipped");
      saveTripProfile(null);
      appState.filters.includeHostels = false;
      updateTripVibePill();
      setActiveRegionUI("global");
      if (appState.selectedCitySlug) {
        appState.filters.priceTiers = [];
        renderPlacesAndFilters();
      } else if (globe) {
        globe.resetView();
      }
    },
    onPreviewRegion: (regionKey) => {
      setActiveRegionUI(regionKey);
      if (globe && appState.selectedCitySlug === null) {
        globe.setAmbientSpin(false);
        globe.focusRegion(regionKey);
      }
    },
    onComplete: async (profile) => {
      if (globe) globe.setAmbientSpin(false);
      saveOnboardedStatus("completed");
      saveTripProfile(profile);
      syncItineraryDaysToProfile(profile.days);
      updateTripVibePill();
      setActiveRegionUI(profile.region);

      if (appState.selectedCitySlug) {
        // User edited vibe while already viewing a city: update soft filters & hostels immediately
        if (shouldIncludeHostels()) await loadCityHostels(appState.selectedCitySlug);
        appState.filters.priceTiers = getSoftBudgetTiersForProfile(profile);
        renderPlacesAndFilters();
        showToast(`Updated trip vibe: ${formatProfileSummary(profile)}`);
      } else if (globe) {
        // Fly & zoom 3D globe smoothly to chosen region, keeping selectedCitySlug = null
        globe.focusRegion(profile.region);
      }
    }
  });

  try {
    await Promise.all([loadManifest(), loadCitiesIndex(), loadHostelsIndex(), loadSocialIndex()]);
    const initialRegion = appState.tripProfile?.region || "global";
    setActiveRegionUI(initialRegion);

    const zoomReadout = document.getElementById("globeZoomReadout");
    globe = new WalkishGlobe(
      document.getElementById("globeCanvas"),
      document.getElementById("globeTooltip"),
      (slug) => openCity(slug),
      (z) => {
        if (zoomReadout) zoomReadout.textContent = `${z.toFixed(1)}x`;
      }
    );

    cityMap = new WalkishCityMap(document.getElementById("cityMapCanvas"), {
      fallbackEl: document.getElementById("cityMapFallback"),
      onSelectPlace: (placeId) => handleMapPinClick(placeId),
      onHoverPlace: (placeId) => highlightListCard(placeId, false),
      onUserMoveMap: () => {
        if (!appState.filters.mapBounds) {
          mapMovedByUser = true;
          updateSearchAreaPill(lastFilteredPlaces.length);
        }
      }
    });

    // Check for zero-backend shared trip hash (#trip=...) BEFORE onboarding so recipients land directly on the trip!
    const tryOpenSharedHash = async () => {
      if (!getTripHashFromLocation()) return false;
      const sharedTrip = await hydrateSharedTripFromHash({
        loadCityPlaces,
        loadCitySocial,
        loadCityHostels
      });
      if (!sharedTrip) {
        showToast("Could not decode shared trip link — exploring Walkish instead.");
        return false;
      }
      appState.sharedView = sharedTrip;
      setActiveView("itinerary");
      return true;
    };

    window.addEventListener("hashchange", () => {
      if (getTripHashFromLocation()) tryOpenSharedHash();
    });

    const openedShared = await tryOpenSharedHash();

    // Start directly inside the live 3D globe (no blocking first-visit quiz modal; Trip Vibe stays 1-click away in the top bar)
    if (!openedShared) {
      if (appState.tripProfile?.region && appState.tripProfile.region !== "global") {
        setTimeout(() => globe && globe.focusRegion(appState.tripProfile.region), 260);
      } else {
        globe.setAmbientSpin(true);
        const stopSpin = () => globe && globe.setAmbientSpin(false);
        document.getElementById("globeCanvas")?.addEventListener("pointerdown", stopSpin, { once: true });
      }
    }
  } catch (err) {
    console.error("[Walkish] Boot failed:", err);
    showToast("Failed to load Walkish destination index.");
  }
}

boot();

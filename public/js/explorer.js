/**
 * Walkish MVP Main Social Explorer Orchestrator
 * - State 1: Bright 100% Full-Viewport 3D Social Globe (selectedCitySlug = null, Top 25 major cities, Top 5 Coral-Rose featured)
 * - State 2: Balanced 58% Scrollable Social Buzz Gallery / 42% Sticky Light Positron 2D Map
 * - Sub-Category Filtering (All, Restaurants, Cafes & Bakeries, Things to Do, Bars & Nightlife, Trending Stays)
 * - Platform Filtering (All, TikTok, Instagram, YouTube — Reddit hidden), Budget ($-$$$$), Search, Sort
 * - Pure-White 18px Social Cards + Slide-Over Social Proof Detail Drawer + Complete Walklist Integration
 */

import {
  appState,
  SOCIAL_SUBCATEGORIES,
  getBuzzTier,
  setSelectedCitySlug,
  getActiveCityMeta,
  getActiveCitySocialPlaces,
  computeSocialFilteredState,
  isShortlisted,
  toggleShortlist,
  escapeHtml,
  showToast
} from "./state.js";
import {
  loadManifest,
  loadCitiesIndex,
  loadSocialIndex,
  loadCityPlaces,
  loadCityHostels,
  loadCitySocial
} from "./dataLoader.js";
import { WalkishGlobe } from "./globe.js";
import { WalkishCityMap, MAPLIBRE_VERSION, CARTO_POSITRON_STYLE } from "./cityMap.js";
import {
  renderMedallionHtml,
  getPlaceSubType,
  getSubTypeMeta,
  ICON_FLAME,
  ICON_TIKTOK,
  ICON_INSTAGRAM,
  ICON_YOUTUBE
} from "./icons.js";
import { renderItineraryStudio, bindItineraryToolbar } from "./itinerary.js";
import { openPdfPreviewModal, bindPdfModalControls } from "./pdfExport.js";
import { getTripHashFromLocation, hydrateSharedTripFromHash } from "./shareTrip.js";

let globe = null;
let cityMap = null;
let activeDrawerPlace = null;
let lastFilteredPlaces = [];
let activeCardHighlightId = null;
let mapMovedByUser = false;

window.__WALKISH_MAP_META__ = {
  maplibreVersion: MAPLIBRE_VERSION,
  styleUrl: CARTO_POSITRON_STYLE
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

  label.textContent = isFiltered
    ? `Showing area (${filteredCount.toLocaleString()}) · Reset`
    : "Search this area";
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
    label.textContent = showingMap ? "List" : "Map";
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

function setActiveRegionUI(regionKey) {
  appState.activeRegion = regionKey || "global";
  document.querySelectorAll("[data-region]").forEach((b) => {
    b.classList.toggle("active", b.dataset.region === appState.activeRegion);
  });
}

/* ==========================================================================
   STATE 1: SLEEK BOTTOM-CENTER "TRENDING NOW" TOP 5 CARD STRIP
   ========================================================================== */
function renderTrendingTop5Strip() {
  const strip = document.getElementById("globeDiscoveryStrip");
  if (!strip) return;

  const top5 = (appState.majorCities || []).filter((c) => c.is_featured_top5).slice(0, 5);
  if (!top5.length) {
    strip.style.display = "none";
    return;
  }
  strip.style.display = "flex";

  strip.innerHTML = `
    <div class="trending-strip-label">
      ${ICON_FLAME}
      <span>Trending Now</span>
    </div>
    <div class="trending-cards-row">
      ${top5.map((c) => `
        <button class="trending-city-card" data-discovery-slug="${escapeHtml(c.slug)}" type="button">
          <div class="trending-city-meta">
            <span class="trending-city-name">${escapeHtml(c.name)}</span>
            <span class="trending-city-spots">${Number(c.social_count || 0)} spots</span>
          </div>
          <span class="trending-city-buzz">${ICON_FLAME}<span>${Number(c.top_buzz || 92)}</span></span>
        </button>
      `).join("")}
    </div>
  `;

  strip.querySelectorAll("[data-discovery-slug]").forEach((btn) => {
    btn.addEventListener("click", () => openCity(btn.dataset.discoverySlug));
  });
}

/* ==========================================================================
   STATE 1 <-> STATE 2 TRANSITIONS
   ========================================================================== */
async function openCity(slug) {
  const city = (appState.majorCities || []).find((c) => c.slug === slug)
    || appState.cities.find((c) => c.slug === slug);
  if (!city) return;

  const wasGlobe = appState.selectedCitySlug === null;
  closeDetailDrawer();

  const socialPromise = loadCitySocial(city.slug);
  const animPromise = wasGlobe && globe
    ? globe.flyToCityForHandoff(city, 340)
    : Promise.resolve();

  await Promise.all([socialPromise, animPromise]);

  setSelectedCitySlug(city.slug);
  appState.filters.category = "social";
  appState.filters.socialSubCategory = "all";
  appState.filters.socialPlatform = null;
  appState.filters.socialSort = "buzz";
  appState.filters.priceTiers = [];
  appState.filters.query = "";
  appState.filters.mapBounds = null;
  mapMovedByUser = false;
  appState.visibleLimit = 24;
  updateSearchAreaPill(0);

  const placeSearch = document.getElementById("placeSearchInput");
  if (placeSearch) placeSearch.value = "";
  const sortSel = document.getElementById("sortSelect");
  if (sortSel) sortSel.value = "buzz";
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
  const socialPlaces = getActiveCitySocialPlaces();
  const topBuzz = socialPlaces.reduce((m, p) => Math.max(m, Number(p.social?.buzz_score || p.buzz_score || 0)), 0);

  const kickerEl = document.getElementById("cityKicker");
  if (kickerEl) {
    kickerEl.innerHTML = `${ICON_FLAME}<span>${city.is_featured_top5 ? "Top Trending City" : "Social Buzz"} · ${escapeHtml(city.country)}</span>`;
  }
  document.getElementById("cityTitle").textContent = city.name;
  document.getElementById("cityCoords").textContent =
    `${Math.abs(city.lat).toFixed(2)}°${city.lat >= 0 ? "N" : "S"}, ${Math.abs(city.lon).toFixed(2)}°${city.lon >= 0 ? "E" : "W"}`;

  const totalEl = document.getElementById("cntSocialTotal");
  const topBuzzEl = document.getElementById("cntTopBuzz");
  if (totalEl) totalEl.textContent = socialPlaces.length.toLocaleString();
  if (topBuzzEl) topBuzzEl.textContent = topBuzz > 0 ? String(Math.round(topBuzz)) : "—";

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

/* ==========================================================================
   SOCIAL FORMATTERS & PLATFORM HELPERS (TikTok / Instagram / YouTube)
   ========================================================================== */
function formatCompactViews(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M views`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K views`;
  return v > 0 ? `${v} views` : "";
}

function formatCompactVideos(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M posts`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}K posts`;
  return v > 0 ? `${v} ${v === 1 ? "post" : "posts"}` : "";
}

function getPlatformIconSvg(platform) {
  if (platform === "tiktok") return ICON_TIKTOK;
  if (platform === "instagram") return ICON_INSTAGRAM;
  if (platform === "youtube") return ICON_YOUTUBE;
  return "";
}

function getPlatformShortLabel(platform) {
  if (platform === "tiktok") return "TikTok";
  if (platform === "instagram") return "IG";
  if (platform === "youtube") return "YT";
  return "";
}

function getPlatformFullLabel(platform) {
  if (platform === "tiktok") return "TikTok";
  if (platform === "instagram") return "Instagram";
  if (platform === "youtube") return "YouTube";
  return platform;
}

/* ==========================================================================
   SLIDE-OVER SOCIAL PROOF DETAIL DRAWER
   ========================================================================== */
function renderDrawerSocialProofHtml(social) {
  if (!social || !Number(social.buzz_score)) return "";
  const bd = social.score_breakdown || {};
  const bars = [
    { label: "Posts & Creators", val: Number(bd.volume ?? bd.creators ?? 0), max: 45 },
    { label: "Views & Reach", val: Number(bd.reach ?? bd.views ?? 0), max: 35 },
    { label: "Multi-Platform Reach", val: Number(bd.multi_platform ?? bd.cross_platform ?? 0), max: 10 },
    { label: "Recency", val: Number(bd.recency ?? 0), max: 10 }
  ];
  const mentions = (Array.isArray(social.top_mentions) ? social.top_mentions : [])
    .filter((m) => m && m.platform !== "reddit")
    .slice(0, 4);

  const statsParts = [];
  if (social.creator_count > 0) statsParts.push(`${social.creator_count} ${social.creator_count === 1 ? "creator" : "creators"}`);
  if (social.video_count > 0) statsParts.push(formatCompactVideos(social.video_count));
  const viewsText = formatCompactViews(social.total_views);
  if (viewsText) statsParts.push(viewsText);

  const buzzScore = Math.round(Number(social.buzz_score || 0));
  const buzzTier = getBuzzTier(buzzScore);

  return `
    <section class="drawer-social-card" aria-label="Social Buzz Breakdown">
      <div class="drawer-social-head">
        <div class="drawer-social-title-wrap">
          <span class="drawer-buzz-pill telemetry-num ${buzzTier.className}" data-buzz-tier="${buzzTier.id}">${ICON_FLAME}<span>${buzzScore} / 100 · ${buzzTier.label}</span></span>
        </div>
        ${statsParts.length ? `<div class="drawer-social-stats telemetry-num">${escapeHtml(statsParts.join(" · "))}</div>` : ""}
      </div>

      ${social.viral_hook ? `<p class="drawer-viral-hook">${escapeHtml(social.viral_hook)}</p>` : ""}

      <div class="buzz-breakdown">
        ${bars.map((b) => {
          const pct = Math.max(5, Math.min(100, Math.round((b.val / b.max) * 100)));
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
          <div class="drawer-mentions-kicker">Top Mentions</div>
          <div class="drawer-mentions-list">
            ${mentions.map((m) => `
              <a class="mention-card" href="${escapeHtml(m.url || "#")}" target="_blank" rel="noopener noreferrer">
                <div class="mention-head">
                  <span class="mention-plat-chip plat-${escapeHtml(m.platform)}">
                    ${getPlatformIconSvg(m.platform)}
                    <span>${escapeHtml(m.handle || getPlatformFullLabel(m.platform))}</span>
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

function openDetailDrawer(place) {
  if (!place) return;
  activeDrawerPlace = place;
  const backdrop = document.getElementById("detailDrawerBackdrop");
  const drawer = document.getElementById("detailDrawer");
  if (!backdrop || !drawer) return;

  const saved = isShortlisted(place.id);
  const subMeta = getSubTypeMeta(getPlaceSubType(place));
  const areaSub = [subMeta.label, place.neighborhood].filter(Boolean).join(" · ");
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${place.name} ${place.city || ""}`)}`;
  const visiblePlatforms = (place.social?.platforms || []).filter((p) => p !== "reddit");

  drawer.innerHTML = `
    <div class="drawer-head">
      <div class="drawer-head-left">
        ${renderMedallionHtml(place, "lg")}
        <div style="min-width:0;">
          <h2 id="drawerPlaceTitle" class="drawer-title">${escapeHtml(place.name)}</h2>
          <div class="drawer-subtitle">${escapeHtml(areaSub)}</div>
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
        ${visiblePlatforms.map((pl) => `
          <span class="plat-badge-pill plat-${escapeHtml(pl)}">${getPlatformIconSvg(pl)}<span>${escapeHtml(getPlatformFullLabel(pl))}</span></span>
        `).join("")}
        <span class="price-tag" style="margin-left:auto;">${escapeHtml(place.price_label || "$$")}</span>
      </div>

      ${renderDrawerSocialProofHtml(place.social)}

      <div class="drawer-meta-card">
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Area</span>
          <span class="drawer-meta-val">${escapeHtml(place.address || place.neighborhood || place.city)}</span>
        </div>
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Estimated Spend</span>
          <span class="drawer-meta-val telemetry-num">~$${Number(place.est_cost_usd || 0).toLocaleString()} USD</span>
        </div>
        <div class="drawer-meta-row">
          <span class="drawer-meta-lbl">Coordinates</span>
          <span class="drawer-meta-val telemetry-num">${place.approx_location ? "City center approx." : `${Math.abs(place.lat).toFixed(4)}°${place.lat >= 0 ? "N" : "S"}, ${Math.abs(place.lon).toFixed(4)}°${place.lon >= 0 ? "E" : "W"}`}</span>
        </div>
      </div>
    </div>

    <div class="drawer-actions">
      <button id="drawerShortlistBtn" class="btn ${saved ? "btn-primary" : "btn-warm"}" type="button" style="width:100%;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="${saved ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
        </svg>
        <span>${saved ? "Saved in Walklist" : "Save to Walklist"}</span>
      </button>
      <a class="btn btn-sm" href="${mapsUrl}" target="_blank" rel="noopener noreferrer" style="width:100%;text-decoration:none;">
        Open in Google Maps
      </a>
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
   CLEAN PURE-WHITE SOCIAL CARDS
   ========================================================================== */
function renderSocialCardHtml(p) {
  const s = p.social || {};
  const shortlisted = isShortlisted(p.id);
  const isHighlighted = activeCardHighlightId === p.id;
  const buzz = Math.round(Number(s.buzz_score || p.buzz_score || 0));
  const buzzTier = getBuzzTier(buzz);
  const subLabel = getSubTypeMeta(getPlaceSubType(p)).label;
  const subtitle = [subLabel, p.neighborhood].filter(Boolean).join(" · ");

  const viewsText = formatCompactViews(s.total_views);
  const creatorText = s.creator_count > 0
    ? `${s.creator_count} ${s.creator_count === 1 ? "creator" : "creators"}`
    : formatCompactVideos(s.video_count);
  const telemetryBits = [creatorText, viewsText].filter(Boolean).join(" · ");

  const platforms = (Array.isArray(s.platforms) ? s.platforms : []).filter((pl) => pl !== "reddit");

  return `
    <article class="place-card social-card ${isHighlighted ? "map-active" : ""}" data-place-id="${escapeHtml(p.id)}" tabindex="0" role="button" aria-label="View social buzz for ${escapeHtml(p.name)}">
      <div class="place-card-top">
        ${renderMedallionHtml(p)}
        <div class="place-title-group">
          <div class="social-title-row">
            <h3 class="place-name">${escapeHtml(p.name)}</h3>
            <span class="buzz-badge telemetry-num ${buzzTier.className}" data-buzz-tier="${buzzTier.id}" title="${buzzTier.label} (${buzz}/100)">${ICON_FLAME}<span>${buzz}</span></span>
          </div>
          <div class="place-sub">${escapeHtml(subtitle)}</div>
        </div>
        <button
          class="heart-btn ${shortlisted ? "active" : ""}"
          data-shortlist-id="${escapeHtml(p.id)}"
          type="button"
          aria-label="${shortlisted ? "Remove from Walklist" : "Save to Walklist"}"
          aria-pressed="${shortlisted}">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="${shortlisted ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
          </svg>
        </button>
      </div>

      ${s.viral_hook ? `<p class="social-viral-hook">${escapeHtml(s.viral_hook)}</p>` : ""}

      <div class="social-card-footer">
        <div class="social-platforms-group">
          <span class="platform-icons-row" aria-label="Trending platforms">
            ${platforms.map((pl) => `<span class="plat-badge-pill plat-${escapeHtml(pl)}" title="${escapeHtml(getPlatformFullLabel(pl))}">${getPlatformIconSvg(pl)}<span>${escapeHtml(getPlatformShortLabel(pl))}</span></span>`).join("")}
          </span>
          ${telemetryBits ? `<span class="social-stats-txt telemetry-num">${escapeHtml(telemetryBits)}</span>` : ""}
        </div>
        <div class="social-badges-right">
          <span class="price-tag">${escapeHtml(p.price_label || "$$")}</span>
        </div>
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
   STATE 2: SOCIAL BUZZ EXPLORER FILTERING + 2D POSITRON MAP SYNC
   ========================================================================== */
function renderPlacesAndFilters({ fitMap = false } = {}) {
  if (!appState.selectedCitySlug) return;
  const socialPlaces = getActiveCitySocialPlaces();
  const f = appState.filters;
  const socialState = computeSocialFilteredState(socialPlaces);
  const activeFiltered = socialState.filtered;
  lastFilteredPlaces = activeFiltered;

  // Update 2D Positron Map Pins (Coral-Rose [flame] Buzz pins + Charcoal +N clusters)
  let plottableCount = activeFiltered.filter((p) => !p.approx_location && !p.coord_outlier).length;
  if (cityMap) {
    plottableCount = cityMap.setPlaces(activeFiltered, {
      fit: fitMap,
      cityMeta: getActiveCityMeta(),
      activeCategory: "social",
      animateFit: true
    });
  }
  const pinCountEl = document.getElementById("cityMapPinCount");
  if (pinCountEl) {
    pinCountEl.textContent = `${plottableCount.toLocaleString()} ${plottableCount === 1 ? "pin" : "pins"}`;
  }
  updateSearchAreaPill(activeFiltered.length);

  // Micro Legend Pill visible whenever social places exist
  const socialLegend = document.getElementById("socialMapLegend");
  if (socialLegend) {
    socialLegend.classList.toggle("visible", socialState.totalSocial > 0);
  }

  // 1. Primary Sub-Category Pills (All, Restaurants, Cafes & Bakeries, Things to Do, Bars & Nightlife, Trending Stays)
  const catPillsEl = document.getElementById("categoryPills");
  if (catPillsEl) {
    catPillsEl.innerHTML = SOCIAL_SUBCATEGORIES.map((sc) => {
      const count = socialState.subCategoryCounts[sc.id] || 0;
      const active = (f.socialSubCategory || "all") === sc.id;
      return `
        <button class="cat-pill ${active ? "active" : ""}" data-subcat="${sc.id}" type="button" role="tab" aria-selected="${active}">
          <span>${sc.label}</span>
          <span class="pill-count">${count}</span>
        </button>
      `;
    }).join("");

    catPillsEl.querySelectorAll("[data-subcat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        appState.filters.socialSubCategory = btn.dataset.subcat;
        appState.visibleLimit = 24;
        renderPlacesAndFilters();
      });
    });
  }

  // 2. Secondary Platform Pills (All, TikTok, Instagram, YouTube — Reddit hidden)
  const platPillsEl = document.getElementById("platformPills");
  if (platPillsEl) {
    const pc = socialState.platformCounts;
    const platOpts = [
      { id: "all",       label: "All",       icon: "",             count: pc.all },
      { id: "tiktok",    label: "TikTok",    icon: ICON_TIKTOK,    count: pc.tiktok },
      { id: "instagram", label: "Instagram", icon: ICON_INSTAGRAM, count: pc.instagram },
      { id: "youtube",   label: "YouTube",   icon: ICON_YOUTUBE,   count: pc.youtube }
    ];
    platPillsEl.innerHTML = platOpts.map((po) => {
      const active = po.id === "all" ? f.socialPlatform === null : f.socialPlatform === po.id;
      return `
        <button class="plat-filter-pill ${active ? "active" : ""}" data-social-plat="${po.id}" type="button" aria-pressed="${active}">
          ${po.icon}<span>${po.label}</span><span class="pill-count">${po.count}</span>
        </button>
      `;
    }).join("");

    platPillsEl.querySelectorAll("[data-social-plat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.socialPlat;
        appState.filters.socialPlatform = val === "all" ? null : (appState.filters.socialPlatform === val ? null : val);
        appState.visibleLimit = 24;
        renderPlacesAndFilters();
      });
    });
  }

  // 3. Neutral Budget Pills ($, $$, $$$, $$$$)
  const budgetEl = document.getElementById("budgetPills");
  if (budgetEl) {
    budgetEl.innerHTML = socialState.priceOptions.map((pt) => {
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
  }

  const hasAnyFilter =
    (f.socialSubCategory || "all") !== "all" ||
    f.socialPlatform !== null ||
    f.priceTiers.length > 0 ||
    f.mapBounds !== null ||
    (f.query || "").trim() !== "";
  document.getElementById("resetFiltersBtn").style.display = hasAnyFilter ? "inline-block" : "none";

  const cityMeta = getActiveCityMeta();
  const container = document.getElementById("placesContainer");
  const loadMoreWrap = document.getElementById("loadMoreWrap");

  // City without social feed yet -> friendly quick-jump to live Top 5 Trending Cities
  if (socialState.totalSocial === 0) {
    const liveCities = (appState.majorCities || []).filter((c) => Number(c.social_count || 0) > 0).slice(0, 5);
    document.getElementById("resultsCount").innerHTML = `<strong>0</strong> social buzz spots indexed yet for ${escapeHtml(cityMeta?.name || "this city")}`;
    container.innerHTML = `
      <div class="empty-state">
        <h3>Social Buzz feed coming soon for ${escapeHtml(cityMeta?.name || "this city")}</h3>
        <p style="margin:0 0 16px;font-size:13px;max-width:420px;margin-inline:auto;">
          We're actively syncing TikTok, Instagram, and YouTube spots for ${escapeHtml(cityMeta?.name || "this city")}. Explore a live trending city now or add your own spots directly inside Walklist.
        </p>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-bottom:14px;">
          ${liveCities.map((c) => `
            <button class="btn btn-sm" data-quick-city="${escapeHtml(c.slug)}" type="button">${escapeHtml(c.name)} (${c.social_count})</button>
          `).join("")}
        </div>
        <button id="emptyOpenWalklistBtn" class="btn btn-warm btn-sm" type="button">Open Walklist</button>
      </div>
    `;
    container.querySelectorAll("[data-quick-city]").forEach((btn) => {
      btn.addEventListener("click", () => openCity(btn.dataset.quickCity));
    });
    container.querySelector("#emptyOpenWalklistBtn")?.addEventListener("click", () => setActiveView("itinerary"));
    loadMoreWrap.style.display = "none";
    return;
  }

  if (!activeFiltered.length) {
    document.getElementById("resultsCount").innerHTML = `<strong>0</strong> matching trending spots in ${escapeHtml(cityMeta?.name || "City")}`;
    container.innerHTML = `
      <div class="empty-state">
        <h3>No matching trending spots</h3>
        <p style="margin:0 0 14px;font-size:13px;">Try clearing one of your category, platform, or budget filters.</p>
        <button id="emptyResetBtn" class="btn btn-warm btn-sm" type="button">Reset Filters</button>
      </div>
    `;
    container.querySelector("#emptyResetBtn")?.addEventListener("click", resetAllFilters);
    loadMoreWrap.style.display = "none";
    return;
  }

  const slice = activeFiltered.slice(0, appState.visibleLimit);
  const sliceMap = new Map(slice.map((p) => [p.id, p]));
  document.getElementById("resultsCount").innerHTML = `
    Showing <strong>${slice.length.toLocaleString()}</strong> of <strong>${activeFiltered.length.toLocaleString()}</strong> trending spots in ${escapeHtml(cityMeta?.name || "City")}
  `;

  container.innerHTML = `<div class="places-grid">${slice.map(renderSocialCardHtml).join("")}</div>`;
  bindCardEvents(container, sliceMap);

  if (activeFiltered.length > appState.visibleLimit) {
    loadMoreWrap.style.display = "flex";
    const rem = activeFiltered.length - appState.visibleLimit;
    document.getElementById("loadMoreBtn").textContent = `Load More (${rem.toLocaleString()} remaining)`;
  } else {
    loadMoreWrap.style.display = "none";
  }
}

function handleMapPinClick(placeId) {
  const place = lastFilteredPlaces.find((p) => p.id === placeId)
    || getActiveCitySocialPlaces().find((p) => p.id === placeId);
  if (!place) return;

  const existingCard = document.querySelector(`.place-card[data-place-id="${CSS.escape(place.id)}"]`);
  if (!existingCard) {
    const idx = lastFilteredPlaces.findIndex((p) => p.id === place.id);
    if (idx >= appState.visibleLimit) {
      appState.visibleLimit = idx + 12;
      renderPlacesAndFilters();
    }
  }

  highlightListCard(place.id, true);
  openDetailDrawer(place);
}

function resetAllFilters() {
  appState.filters.socialSubCategory = "all";
  appState.filters.socialPlatform = null;
  appState.filters.priceTiers = [];
  appState.filters.query = "";
  appState.filters.mapBounds = null;
  mapMovedByUser = false;
  appState.visibleLimit = 24;
  const inp = document.getElementById("placeSearchInput");
  if (inp) inp.value = "";
  renderPlacesAndFilters({ fitMap: true });
}

/* ==========================================================================
   CURATED TOP-25 MAJOR CITY AUTOCOMPLETE (HERO & TOPBAR)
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

    const pool = appState.majorCities && appState.majorCities.length
      ? appState.majorCities
      : appState.cities.filter((c) => c.is_popular).slice(0, 25);

    const matches = q
      ? pool.filter((c) => c.name.toLowerCase().includes(q) || c.country.toLowerCase().includes(q))
      : pool;

    const top5 = matches.filter((c) => c.is_featured_top5);
    const others = matches.filter((c) => !c.is_featured_top5);

    flatList = [...top5, ...others];
    highlightIdx = flatList.length ? 0 : -1;

    if (!flatList.length) {
      dropdown.innerHTML = `<div class="city-dd-group">No major cities matching "${escapeHtml(q)}"</div>`;
      dropdown.classList.add("open");
      return;
    }

    let gIdx = 0;
    const renderItem = (c) => {
      const idx = gIdx++;
      const hasSocial = Number(c.social_count || 0) > 0;
      const rightLabel = hasSocial
        ? `Buzz ${c.top_buzz || 90} · ${c.social_count} spots`
        : "Coming soon";
      return `
        <button class="city-dd-item ${idx === highlightIdx ? "highlighted" : ""}" data-dd-idx="${idx}" data-dd-slug="${escapeHtml(c.slug)}" type="button" role="option">
          <span>
            <span class="city-dd-name">${escapeHtml(c.name)}</span>
            <span class="city-dd-country">${escapeHtml(c.country)}</span>
          </span>
          <span class="city-dd-counts" style="${hasSocial ? "" : "color:var(--ink-muted);font-weight:500;"}">${rightLabel}</span>
        </button>
      `;
    };

    let html = "";
    if (top5.length) html += `<div class="city-dd-group">Trending Now · Top 5</div>` + top5.map(renderItem).join("");
    if (others.length) html += `<div class="city-dd-group">Major Travel Cities</div>` + others.map(renderItem).join("");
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
   DATA STATUS MODAL
   ========================================================================== */
function renderDataStatusModal() {
  const box = document.getElementById("manifestSummary");
  if (!box) return;
  const live = Array.from((appState.socialMetaBySlug || new Map()).values());
  const totalSpots = live.reduce((acc, r) => acc + Number(r.social_count || 0), 0);

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px;font-size:12.5px;color:var(--ink-secondary);">
      <span>Curated Globe Cities: <strong class="telemetry-num">${(appState.majorCities || []).length}</strong></span>
      <span>Live Social Feeds: <strong class="telemetry-num">${live.length} cities · ${totalSpots.toLocaleString()} viral spots</strong></span>
    </div>
    <table class="sources-table">
      <thead>
        <tr>
          <th>City</th>
          <th>Status</th>
          <th>Trending Spots</th>
          <th>Top Buzz</th>
        </tr>
      </thead>
      <tbody>
        ${live.map((r) => `
          <tr>
            <td><strong>${escapeHtml(r.name || r.slug)}</strong></td>
            <td>${r.is_featured_top5 ? `<span style="color:var(--accent-rose);font-weight:700;">Top 5 Featured</span>` : "Live"}</td>
            <td class="telemetry-num">${Number(r.social_count || 0)}</td>
            <td class="telemetry-num">${Number(r.top_buzz || 0)}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

function bindSourcesModal() {
  const modal = document.getElementById("sourcesModal");
  const openModal = () => {
    renderDataStatusModal();
    modal?.classList.add("open");
  };
  document.getElementById("openSourcesBtn")?.addEventListener("click", openModal);
  document.getElementById("mobileSourcesBtn")?.addEventListener("click", openModal);
}

function bindGlobalEvents() {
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
      showToast("Save a spot first to export your Walklist.");
      return;
    }
    openPdfPreviewModal();
  });

  document.getElementById("globeZoomInBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1.45); });
  document.getElementById("globeZoomOutBtn")?.addEventListener("click", () => { if (globe) globe.zoomBy(1 / 1.45); });
  document.getElementById("globeZoomResetBtn")?.addEventListener("click", () => {
    if (globe) globe.resetView();
    setActiveRegionUI("global");
  });

  document.querySelectorAll("[data-region]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.region;
      setActiveRegionUI(key);
      if (globe) globe.focusRegion(key);
    });
  });

  document.getElementById("placeSearchInput")?.addEventListener("input", (e) => {
    appState.filters.query = e.target.value;
    appState.visibleLimit = 24;
    renderPlacesAndFilters();
  });

  document.getElementById("sortSelect")?.addEventListener("change", (e) => {
    appState.filters.socialSort = e.target.value;
    renderPlacesAndFilters();
  });

  document.getElementById("resetFiltersBtn")?.addEventListener("click", resetAllFilters);

  document.getElementById("loadMoreBtn")?.addEventListener("click", () => {
    appState.visibleLimit += 24;
    renderPlacesAndFilters();
  });

  document.getElementById("detailDrawerBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "detailDrawerBackdrop") closeDetailDrawer();
  });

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

  // Strictly start in State 1: Empty 100% Bright 3D Social Globe (zero onboarding friction)
  setSelectedCitySlug(null);
  setExploreState("globe");
  setMobileExploreMode("list");

  try {
    await Promise.all([loadManifest(), loadSocialIndex(), loadCitiesIndex()]);
    setActiveRegionUI("global");
    renderTrendingTop5Strip();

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

    // Zero-backend shared trip hash (#trip=...) support preserved cleanly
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

    if (!openedShared) {
      globe.setAmbientSpin(true);
      const stopSpin = () => globe && globe.setAmbientSpin(false);
      document.getElementById("globeCanvas")?.addEventListener("pointerdown", stopSpin, { once: true });
    }
  } catch (err) {
    console.error("[Walkish] Boot failed:", err);
    showToast("Failed to load Walkish destination index.");
  }
}

boot();

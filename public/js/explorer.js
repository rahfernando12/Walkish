/**
 * AtlasLab Main Explorer Orchestrator
 * - Wires 3D Globe, Global City Autocomplete Search, Popular Hubs Quick Strip,
 *   City Verdict Card, 3-Row Bidirectional Cross-Filter Bar, Place Cards Grid,
 *   Itinerary Studio, PDF Dossier Modal, and Data Sources / Live CSV Override Modal.
 */

import {
  appState,
  GUIDE_TIER_MAP,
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
import { AtlasGlobe } from "./globe.js";
import { renderItineraryStudio, bindItineraryToolbar } from "./itinerary.js";
import { openPdfPreviewModal, bindPdfModalControls } from "./pdfExport.js";

let globe = null;
let dropdownHighlightIdx = -1;
let dropdownFlatList = [];

function updateShortlistBadges() {
  const count = appState.shortlist.length;
  const desktopBadge = document.getElementById("desktopShortlistBadge");
  const mobileBadge = document.getElementById("mobileShortlistBadge");
  if (desktopBadge) {
    desktopBadge.textContent = String(count);
    desktopBadge.classList.toggle("has-items", count > 0);
  }
  if (mobileBadge) {
    mobileBadge.textContent = String(count);
    mobileBadge.style.display = count > 0 ? "inline-flex" : "none";
  }
}

function setActiveView(view) {
  appState.view = view;
  document.getElementById("exploreView")?.classList.toggle("active", view === "explore");
  document.getElementById("itineraryView")?.classList.toggle("active", view === "itinerary");

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  if (view === "itinerary") {
    renderItineraryStudio({
      onOpenPdf: openPdfPreviewModal,
      onShortlistChange: () => {
        updateShortlistBadges();
        renderPlacesAndFilters();
      }
    });
  } else if (globe) {
    requestAnimationFrame(() => globe.resize());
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
      ? `${popCount} Popular Hubs · ${appState.cities.length.toLocaleString()} cities indexed`
      : `${appState.cities.length.toLocaleString()} Global Cities`;
  }

  strip.innerHTML = list.map((c) => `
    <button class="hub-pill ${c.slug === appState.activeCitySlug ? "active" : ""}" data-hub-slug="${escapeHtml(c.slug)}" type="button">
      <span>${escapeHtml(c.name)}</span>
      <span class="hub-pill-count">${c.volume_score}</span>
    </button>
  `).join("");

  strip.querySelectorAll("[data-hub-slug]").forEach((btn) => {
    btn.addEventListener("click", () => selectCity(btn.dataset.hubSlug));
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
    `${Math.abs(city.lat).toFixed(2)}°${city.lat >= 0 ? "N" : "S"}, ${Math.abs(city.lon).toFixed(2)}°${city.lon >= 0 ? "E" : "W"} · Volume Score ${city.volume_score}`;
  document.getElementById("verdictTotalNum").textContent = total.toLocaleString();

  const hlSpan = document.querySelector("#verdictHighlight span");
  if (hlSpan) {
    const parts = [];
    if (city.pearl_highlight) parts.push(city.pearl_highlight);
    if (cnt.stars_total > 0 && !String(city.pearl_highlight || "").includes("Star")) {
      parts.push(`${cnt.stars_total} Michelin Stars`);
    }
    if (cnt.unesco_total > 0 && !String(city.pearl_highlight || "").includes("UNESCO")) {
      parts.push(`${cnt.unesco_total} UNESCO Heritage`);
    }
    hlSpan.textContent = parts.join(" · ") || `${total} Verified Curated Picks`;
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

function renderPlacesAndFilters() {
  const places = getActiveCityPlaces();
  const { filtered, categoryCounts, priceOptions, guideOptions, totalInCity } =
    computeCrossFilteredState(places);
  const f = appState.filters;

  // Row 1: Category Pills
  const catPillsEl = document.getElementById("categoryPills");
  const categories = [
    { id: "all",        label: "All",         count: categoryCounts.all },
    { id: "hotel",      label: "Hotels",      count: categoryCounts.hotel },
    { id: "restaurant", label: "Restaurants", count: categoryCounts.restaurant },
    { id: "attraction", label: "Attractions", count: categoryCounts.attraction }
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

  // Row 2: Price Tier Pills (strictly hiding 0-count tiers)
  const pricePillsEl = document.getElementById("pricePills");
  const clearPriceBtn = document.getElementById("clearPriceBtn");
  clearPriceBtn.style.display = f.priceTier !== null ? "inline-block" : "none";

  pricePillsEl.innerHTML = priceOptions.length
    ? priceOptions.map((pt) => `
        <button class="dim-pill ${Number(f.priceTier) === pt.tier ? "active" : ""}" data-price="${pt.tier}" type="button" aria-pressed="${Number(f.priceTier) === pt.tier}">
          <span class="price-dot ${pt.dotClass}"></span>
          <span>${pt.symbol} ${pt.label}</span>
          <span class="pill-count">${pt.count}</span>
        </button>
      `).join("")
    : `<span style="font-size:12px;color:var(--ink-subtle);">No matching price tiers</span>`;

  pricePillsEl.querySelectorAll("[data-price]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tier = Number(btn.dataset.price);
      appState.filters.priceTier = Number(appState.filters.priceTier) === tier ? null : tier;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // Row 3: Guide Tier Pills (strictly hiding 0-count / incompatible tiers)
  const guidePillsEl = document.getElementById("guidePills");
  const clearGuideBtn = document.getElementById("clearGuideBtn");
  clearGuideBtn.style.display = f.guideTier !== null ? "inline-block" : "none";

  guidePillsEl.innerHTML = guideOptions.length
    ? guideOptions.map((gt) => `
        <button class="dim-pill ${f.guideTier === gt.id ? "active" : ""}" data-guide="${escapeHtml(gt.id)}" type="button" aria-pressed="${f.guideTier === gt.id}">
          <span>${escapeHtml(gt.label)}</span>
          <span class="pill-count">${gt.count}</span>
        </button>
      `).join("")
    : `<span style="font-size:12px;color:var(--ink-subtle);">No matching guide distinctions</span>`;

  guidePillsEl.querySelectorAll("[data-guide]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const gid = btn.dataset.guide;
      appState.filters.guideTier = appState.filters.guideTier === gid ? null : gid;
      appState.visibleLimit = 24;
      renderPlacesAndFilters();
    });
  });

  // Results Meta + Reset button
  const hasAnyFilter =
    f.category !== "all" || f.priceTier !== null || f.guideTier !== null || (f.query || "").trim() !== "";
  document.getElementById("resetFiltersBtn").style.display = hasAnyFilter ? "inline-flex" : "none";

  const cityMeta = getActiveCityMeta();
  document.getElementById("resultsCount").innerHTML = `
    Showing <strong>${Math.min(appState.visibleLimit, filtered.length).toLocaleString()}</strong> of
    <strong>${filtered.length.toLocaleString()}</strong> matching picks in ${escapeHtml(cityMeta?.name || "City")}
    <span style="color:var(--ink-subtle);">(${totalInCity.toLocaleString()} total)</span>
  `;

  // Cards Grid
  const grid = document.getElementById("placesGrid");
  const loadMoreWrap = document.getElementById("loadMoreWrap");

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#64748B" stroke-width="1.8">
          <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
        <h3>No matching curated picks</h3>
        <p style="margin:0 0 14px;font-size:13px;">Try clearing one of your active filters or search terms.</p>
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
    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.lat},${p.lon}`)}`;

    return `
      <article class="place-card ${shortlisted ? "shortlisted" : ""}" data-place-id="${escapeHtml(p.id)}">
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div class="place-badges">
            <div class="badge-group">
              <span class="tier-badge ${tierMeta.badgeClass || ""}">${escapeHtml(p.guide_label)}</span>
              <span class="cat-tag">${escapeHtml(p.category)} &middot; ${escapeHtml(p.source)}</span>
            </div>
            <span class="price-pill p${Number(p.price_tier) || 2}">${escapeHtml(p.price_label)}</span>
          </div>

          <div>
            <h3 class="place-name">${escapeHtml(p.name)}</h3>
            <div class="place-sub">${escapeHtml(p.cuisine_or_type)}</div>
          </div>

          <p class="place-summary">${escapeHtml(p.summary)}</p>

          <div class="place-address">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;">
              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>
            </svg>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(p.address)}</span>
          </div>
        </div>

        <div class="place-footer">
          <div class="place-links">
            ${p.url ? `
              <a class="place-link" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                </svg>
                <span>Official</span>
              </a>
            ` : ""}
            <a class="place-link" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/>
              </svg>
              <span>Map</span>
            </a>
          </div>

          <button class="shortlist-btn ${shortlisted ? "active" : ""}" data-shortlist-id="${escapeHtml(p.id)}" type="button" aria-pressed="${shortlisted}">
            ${shortlisted ? `
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"/></svg>
              <span>Shortlisted</span>
            ` : `
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              <span>Shortlist</span>
            `}
          </button>
        </div>
      </article>
    `;
  }).join("");

  const placeById = new Map(slice.map((p) => [p.id, p]));
  grid.querySelectorAll("[data-shortlist-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const place = placeById.get(btn.dataset.shortlistId);
      if (!place) return;
      const added = toggleShortlist(place);
      updateShortlistBadges();
      renderPlacesAndFilters();
      showToast(added ? `Added "${place.name}" to Itinerary Studio` : `Removed "${place.name}" from Shortlist`);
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

function resetAllFilters() {
  appState.filters.category = "all";
  appState.filters.priceTier = null;
  appState.filters.guideTier = null;
  appState.filters.query = "";
  appState.visibleLimit = 24;
  const inp = document.getElementById("placeSearchInput");
  if (inp) inp.value = "";
  renderPlacesAndFilters();
}

async function selectCity(slug) {
  const city = appState.cities.find((c) => c.slug === slug) || appState.cities[0];
  if (!city) return;

  persistActiveCity(city.slug);
  appState.visibleLimit = 24;
  appState.filters.category = "all";
  appState.filters.priceTier = null;
  appState.filters.guideTier = null;
  appState.filters.query = "";
  const placeSearch = document.getElementById("placeSearchInput");
  if (placeSearch) placeSearch.value = "";

  renderHubsStrip();
  renderVerdictCard(city);
  if (globe) globe.rotateToCity(city);

  document.getElementById("resultsCount").textContent = `Loading curated picks for ${city.name}...`;
  await loadCityPlaces(city.slug);
  renderPlacesAndFilters();
}

/* ==========================================================================
   GLOBAL CITY AUTOCOMPLETE SEARCH (GROUPED + KEYBOARD NAVIGATION)
   ========================================================================== */
function bindCityAutocomplete() {
  const input = document.getElementById("citySearchInput");
  const clearBtn = document.getElementById("citySearchClear");
  const dropdown = document.getElementById("cityDropdown");

  const renderDropdown = () => {
    const q = input.value.trim().toLowerCase();
    clearBtn.classList.toggle("visible", q.length > 0);

    const matches = q
      ? appState.cities.filter((c) =>
          c.name.toLowerCase().includes(q) || c.country.toLowerCase().includes(q)
        )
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
    if (popular.length) {
      html += `<div class="city-dd-group">Popular Hubs</div>` + popular.map(renderItem).join("");
    }
    if (others.length) {
      html += `<div class="city-dd-group">All Destinations</div>` + others.map(renderItem).join("");
    }
    dropdown.innerHTML = html;
    dropdown.classList.add("open");

    dropdown.querySelectorAll("[data-dd-slug]").forEach((item) => {
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const slug = item.dataset.ddSlug;
        dropdown.classList.remove("open");
        input.value = "";
        clearBtn.classList.remove("visible");
        selectCity(slug);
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
        selectCity(target.slug);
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
    if (!e.target.closest(".city-search-wrap")) {
      dropdown.classList.remove("open");
    }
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
    box.innerHTML = `<p style="margin:0;color:var(--ink-subtle);">No manifest metadata loaded.</p>`;
    return;
  }

  const rows = Object.values(m.sources || {}).map((s) => `
    <tr>
      <td><strong>${escapeHtml(s.label)}</strong></td>
      <td class="mono">${Number(s.raw_rows || 0).toLocaleString()}</td>
      <td class="mono">${Number(s.indexed_rows || 0).toLocaleString()}</td>
    </tr>
  `).join("");

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;font-size:12px;color:var(--ink-muted);">
      <span>Index Built: <strong class="mono">${escapeHtml((m.built_at || "").slice(0, 19).replace("T", " "))} UTC</strong></span>
      <span>Coverage: <strong class="mono">${Number(m.total_places || 0).toLocaleString()} picks / ${Number(m.total_cities || 0).toLocaleString()} cities</strong></span>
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
      statusEl.textContent = `Merged ${importedCount.toLocaleString()} places across ${cityCount.toLocaleString()} cities into live memory.`;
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
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput?.click();
    }
  });
  fileInput?.addEventListener("change", () => handleFile(fileInput.files?.[0]));
  dropzone?.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone?.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    handleFile(e.dataTransfer?.files?.[0]);
  });
}

function bindGlobalEvents() {
  // Brand & View Switchers
  document.getElementById("brandHomeBtn")?.addEventListener("click", () => setActiveView("explore"));
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });
  document.getElementById("mobileExportQuickBtn")?.addEventListener("click", () => {
    if (!appState.shortlist.length) {
      showToast("Shortlist a place first to preview your travel dossier.");
      return;
    }
    openPdfPreviewModal();
  });

  // Globe Mode Toggle (Popular Hubs | All Cities)
  document.querySelectorAll("[data-hub-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.hubMode = btn.dataset.hubMode;
      document.querySelectorAll("[data-hub-mode]").forEach((b) => {
        b.classList.toggle("active", b.dataset.hubMode === appState.hubMode);
      });
      renderHubsStrip();
    });
  });

  // Globe Auto-Spin Toggle
  const spinBtn = document.getElementById("globeSpinBtn");
  spinBtn?.addEventListener("click", () => {
    const next = !spinBtn.classList.contains("active");
    spinBtn.classList.toggle("active", next);
    spinBtn.setAttribute("aria-pressed", String(next));
    if (globe) globe.setAutoSpin(next);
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

  document.getElementById("clearPriceBtn")?.addEventListener("click", () => {
    appState.filters.priceTier = null;
    renderPlacesAndFilters();
  });

  document.getElementById("clearGuideBtn")?.addEventListener("click", () => {
    appState.filters.guideTier = null;
    renderPlacesAndFilters();
  });

  document.getElementById("resetFiltersBtn")?.addEventListener("click", resetAllFilters);

  document.getElementById("loadMoreBtn")?.addEventListener("click", () => {
    appState.visibleLimit += 24;
    renderPlacesAndFilters();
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
    }
  });
  updateShortlistBadges();

  try {
    await Promise.all([loadManifest(), loadCitiesIndex()]);

    globe = new AtlasGlobe(
      document.getElementById("globeCanvas"),
      document.getElementById("globeTooltip"),
      (slug) => selectCity(slug)
    );

    const initialSlug = appState.cities.some((c) => c.slug === appState.activeCitySlug)
      ? appState.activeCitySlug
      : (appState.cities.find((c) => c.is_popular)?.slug || appState.cities[0]?.slug);

    if (initialSlug) {
      await selectCity(initialSlug);
    }
  } catch (err) {
    console.error("[AtlasLab] Boot failed:", err);
    document.getElementById("placesGrid").innerHTML = `
      <div class="empty-state" style="grid-column:1 / -1;">
        <h3>Dataset Index Not Loaded</h3>
        <p style="margin:0;font-size:13px;">Run <code>scripts/01_fetch_datasets.py</code> and <code>scripts/02_build_index.py</code>, then serve <code>public/</code> over HTTP.</p>
      </div>
    `;
  }
}

boot();

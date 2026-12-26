/**
 * Walkish Full-Page Itinerary Studio (Kanban Board)
 * - Desktop: Native HTML5 Drag-and-Drop across Unassigned & Day columns + vertical reordering.
 * - Mobile (< 768px): Day Tab Strip + Move-to-Day selector + Up/Down reorder buttons.
 * - Rich controls: Trip title & dates, Day theme, clickable Time Slot pill, Concierge Note, Auto-Arrange, Live Budget.
 */

import {
  appState,
  TIME_SLOTS,
  persistItinerary,
  persistShortlist,
  getShortlistPlaceById,
  getUnassignedItemIds,
  defaultSlotForPlace,
  escapeHtml,
  showToast
} from "./state.js";
import { WalkishDayMap } from "./cityMap.js";

const SLOT_ORDER = Object.fromEntries(TIME_SLOTS.map((s, i) => [s, i]));
let dayMapInstance = null;
let dayMapVisible = false;
let activeDayMapId = null;

function renderDayMapPreview() {
  const panel = document.getElementById("dayMapPanel");
  const tabsEl = document.getElementById("dayMapTabs");
  const summaryEl = document.getElementById("dayMapSummary");
  const canvasEl = document.getElementById("dayMapCanvas");
  const toggleBtn = document.getElementById("toggleDayMapBtn");

  if (!panel || !canvasEl) return;
  panel.style.display = dayMapVisible ? "block" : "none";
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", String(dayMapVisible));
    toggleBtn.classList.toggle("btn-primary", dayMapVisible);
    const span = toggleBtn.querySelector("span");
    if (span) span.textContent = dayMapVisible ? "Hide Day Map" : "Show Day Map";
  }
  if (!dayMapVisible) return;

  const days = appState.itinerary.days || [];
  if (!days.length) return;
  if (!activeDayMapId || !days.some((d) => d.id === activeDayMapId)) {
    const firstWithStops = days.find((d) => d.itemIds.length > 0);
    activeDayMapId = (firstWithStops || days[0]).id;
  }

  if (tabsEl) {
    tabsEl.innerHTML = days.map((d) => `
      <button class="day-map-tab ${d.id === activeDayMapId ? "active" : ""}" data-day-map-id="${escapeHtml(d.id)}" type="button">
        ${escapeHtml(d.label)} (${d.itemIds.length})
      </button>
    `).join("");

    tabsEl.querySelectorAll("[data-day-map-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeDayMapId = btn.dataset.dayMapId;
        renderDayMapPreview();
      });
    });
  }

  const day = days.find((d) => d.id === activeDayMapId) || days[0];
  const stops = day.itemIds
    .map((id) => ({
      place: getShortlistPlaceById(id),
      slot: appState.itinerary.itemMeta[id]?.slot || defaultSlotForPlace(getShortlistPlaceById(id))
    }))
    .filter((s) => s.place);

  if (summaryEl) {
    summaryEl.textContent = stops.length
      ? `${day.label}: ${stops.length} chronological ${stops.length === 1 ? "stop" : "stops"} plotted`
      : `${day.label}: Drop places into this day to preview their route`;
  }

  if (!dayMapInstance) {
    dayMapInstance = new WalkishDayMap(canvasEl);
  }
  requestAnimationFrame(() => {
    dayMapInstance.resize();
    dayMapInstance.renderDayStops(stops);
  });
}

export function computeDayCost(itemIds) {
  let sum = 0;
  for (const id of itemIds) {
    const p = getShortlistPlaceById(id);
    if (p) sum += Number(p.est_cost_usd || 0);
  }
  return sum;
}

export function computeTotalTripCost() {
  let total = 0;
  for (const day of appState.itinerary.days) {
    total += computeDayCost(day.itemIds);
  }
  return total;
}

function moveItemToColumn(itemId, targetColId, insertBeforeId = null) {
  // Remove from all existing days
  for (const day of appState.itinerary.days) {
    day.itemIds = day.itemIds.filter((id) => id !== itemId);
  }
  if (targetColId !== "unassigned") {
    const targetDay = appState.itinerary.days.find((d) => d.id === targetColId);
    if (targetDay) {
      if (insertBeforeId) {
        const idx = targetDay.itemIds.indexOf(insertBeforeId);
        if (idx >= 0) targetDay.itemIds.splice(idx, 0, itemId);
        else targetDay.itemIds.push(itemId);
      } else {
        targetDay.itemIds.push(itemId);
      }
    }
  }
  persistItinerary();
}

function reorderInDay(dayId, itemId, delta) {
  const day = appState.itinerary.days.find((d) => d.id === dayId);
  if (!day) return;
  const idx = day.itemIds.indexOf(itemId);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= day.itemIds.length) return;
  [day.itemIds[idx], day.itemIds[next]] = [day.itemIds[next], day.itemIds[idx]];
  persistItinerary();
}

function removeShortlistedItem(itemId) {
  appState.shortlist = appState.shortlist.filter((p) => p.id !== itemId);
  for (const day of appState.itinerary.days) {
    day.itemIds = day.itemIds.filter((id) => id !== itemId);
  }
  delete appState.itinerary.itemMeta[itemId];
  persistShortlist();
  persistItinerary();
}

export function autoArrangeItinerary() {
  const items = [...appState.shortlist];
  if (!items.length) {
    showToast("Shortlist a few places in Explore first.");
    return;
  }

  const days = appState.itinerary.days;
  for (const d of days) d.itemIds = [];

  const hotels = items.filter((p) => p.category === "hotel");
  const attractions = items.filter((p) => p.category === "attraction");
  const restaurants = items.filter((p) => p.category === "restaurant");

  // 1. Place stays starting Day 1
  hotels.forEach((h, i) => {
    const day = days[i % days.length];
    day.itemIds.push(h.id);
    appState.itinerary.itemMeta[h.id] = {
      ...(appState.itinerary.itemMeta[h.id] || {}),
      slot: "Stay"
    };
  });

  // 2. Distribute attractions into Morning / Afternoon across days
  attractions.forEach((a, i) => {
    const day = days[i % days.length];
    const slot = Math.floor(i / days.length) % 2 === 0 ? "Morning" : "Afternoon";
    day.itemIds.push(a.id);
    appState.itinerary.itemMeta[a.id] = {
      ...(appState.itinerary.itemMeta[a.id] || {}),
      slot
    };
  });

  // 3. Distribute restaurants into Lunch / Dinner across days (higher tiers -> Dinner)
  restaurants.sort((a, b) => (b.price_tier - a.price_tier) || (b.est_cost_usd - a.est_cost_usd));
  restaurants.forEach((r, i) => {
    const day = days[i % days.length];
    const pass = Math.floor(i / days.length);
    const slot = pass === 0 ? "Dinner" : (pass === 1 ? "Lunch" : "Evening");
    day.itemIds.push(r.id);
    appState.itinerary.itemMeta[r.id] = {
      ...(appState.itinerary.itemMeta[r.id] || {}),
      slot
    };
  });

  // 4. Sort each day chronologically by TIME_SLOTS
  for (const d of days) {
    d.itemIds.sort((idA, idB) => {
      const sA = SLOT_ORDER[appState.itinerary.itemMeta[idA]?.slot] ?? 9;
      const sB = SLOT_ORDER[appState.itinerary.itemMeta[idB]?.slot] ?? 9;
      return sA - sB;
    });
  }

  persistItinerary();
  showToast(`Auto-arranged ${items.length} places across ${days.length} days.`);
}

export function renderItineraryStudio({ onOpenPdf, onShortlistChange }) {
  const itin = appState.itinerary;
  const titleInput = document.getElementById("tripTitleInput");
  const startInput = document.getElementById("tripStartInput");
  const endInput = document.getElementById("tripEndInput");
  const metricsEl = document.getElementById("studioMetrics");
  const mobileTabsEl = document.getElementById("mobileDayTabs");
  const boardEl = document.getElementById("kanbanBoard");

  if (!boardEl) return;

  titleInput.value = itin.title || "My Walkish Journey";
  startInput.value = itin.startDate || "";
  endInput.value = itin.endDate || "";

  const unassignedIds = getUnassignedItemIds();
  const scheduledCount = itin.days.reduce((sum, d) => sum + d.itemIds.length, 0);
  const totalBudget = computeTotalTripCost();

  metricsEl.innerHTML = `
    <div class="studio-metric-box">
      <div class="studio-metric-lbl">Shortlisted</div>
      <div class="studio-metric-val tabular">${appState.shortlist.length}</div>
    </div>
    <div class="studio-metric-box">
      <div class="studio-metric-lbl">Scheduled Stops</div>
      <div class="studio-metric-val tabular">${scheduledCount}</div>
    </div>
    <div class="studio-metric-box">
      <div class="studio-metric-lbl">Trip Length</div>
      <div class="studio-metric-val tabular">${itin.days.length} Days</div>
    </div>
    <div class="studio-metric-box">
      <div class="studio-metric-lbl">Est. Scheduled Cost</div>
      <div class="studio-metric-val tabular">$${totalBudget.toLocaleString()}</div>
    </div>
  `;

  // Ensure mobileActiveCol exists
  const allColIds = ["unassigned", ...itin.days.map((d) => d.id)];
  if (!allColIds.includes(itin.mobileActiveCol)) {
    itin.mobileActiveCol = "unassigned";
  }

  // Mobile Day Tab Strip
  mobileTabsEl.innerHTML = [
    `<button class="mobile-day-tab ${itin.mobileActiveCol === "unassigned" ? "active" : ""}" data-mob-col="unassigned" type="button">Unassigned (${unassignedIds.length})</button>`,
    ...itin.days.map((d) => `
      <button class="mobile-day-tab ${itin.mobileActiveCol === d.id ? "active" : ""}" data-mob-col="${d.id}" type="button">${escapeHtml(d.label)} (${d.itemIds.length})</button>
    `)
  ].join("");

  const renderCard = (itemId, colId, index, total) => {
    const place = getShortlistPlaceById(itemId);
    if (!place) return "";
    const meta = itin.itemMeta[itemId] || { slot: defaultSlotForPlace(place), note: "" };
    const slotClass = String(meta.slot || "Morning").toLowerCase();

    const moveOptions = [
      `<option value="unassigned" ${colId === "unassigned" ? "selected" : ""}>Unassigned</option>`,
      ...itin.days.map((d) => `<option value="${d.id}" ${colId === d.id ? "selected" : ""}>${escapeHtml(d.label)}</option>`)
    ].join("");

    return `
      <div class="itin-card" draggable="true" data-item-id="${escapeHtml(itemId)}" data-col-id="${escapeHtml(colId)}">
        <div class="itin-card-top">
          <button class="slot-pill ${slotClass}" data-cycle-slot="${escapeHtml(itemId)}" type="button" title="Click to cycle time slot">
            ${escapeHtml(meta.slot || "Morning")}
          </button>
          <button class="itin-remove-btn" data-remove-item="${escapeHtml(itemId)}" type="button" aria-label="Remove from shortlist">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>

        <div>
          <div class="itin-card-name">${escapeHtml(place.name)}</div>
          <div class="itin-card-meta">
            <span>${escapeHtml(place.guide_label)} &middot; ${escapeHtml(place.city)}</span>
            <strong>${escapeHtml(place.price_label)} (~$${Number(place.est_cost_usd || 0)})</strong>
          </div>
        </div>

        <input
          class="itin-note-input"
          type="text"
          data-note-item="${escapeHtml(itemId)}"
          placeholder="Concierge note (e.g. request counter seats)..."
          value="${escapeHtml(meta.note || "")}">

        <div class="itin-card-controls">
          <select class="move-day-select" data-move-item="${escapeHtml(itemId)}" aria-label="Move to day">
            ${moveOptions}
          </select>
          ${colId !== "unassigned" ? `
            <div class="reorder-btns">
              <button class="reorder-btn" data-reorder-item="${escapeHtml(itemId)}" data-reorder-day="${escapeHtml(colId)}" data-delta="-1" type="button" ${index === 0 ? "disabled" : ""} aria-label="Move up">&uarr;</button>
              <button class="reorder-btn" data-reorder-item="${escapeHtml(itemId)}" data-reorder-day="${escapeHtml(colId)}" data-delta="1" type="button" ${index === total - 1 ? "disabled" : ""} aria-label="Move down">&darr;</button>
            </div>
          ` : ""}
        </div>
      </div>
    `;
  };

  // Render Unassigned + Day columns
  const unassignedHtml = `
    <div class="kanban-col ${itin.mobileActiveCol === "unassigned" ? "mobile-active" : ""}" data-drop-col="unassigned">
      <div class="kanban-col-head">
        <div class="kanban-col-title-row">
          <h3 class="kanban-col-title">Unassigned Shortlist</h3>
          <span class="kanban-col-cost tabular">${unassignedIds.length} picks</span>
        </div>
        <span style="font-size:12px;color:var(--ink-subtle);">Drag cards onto any Day column or use Move-to-Day.</span>
      </div>
      <div class="kanban-list">
        ${unassignedIds.length
          ? unassignedIds.map((id, i) => renderCard(id, "unassigned", i, unassignedIds.length)).join("")
          : `<div class="kanban-empty">No unassigned places. Shortlist items from Explore or drag items here.</div>`}
      </div>
    </div>
  `;

  const daysHtml = itin.days.map((day) => {
    const cost = computeDayCost(day.itemIds);
    return `
      <div class="kanban-col ${itin.mobileActiveCol === day.id ? "mobile-active" : ""}" data-drop-col="${escapeHtml(day.id)}">
        <div class="kanban-col-head">
          <div class="kanban-col-title-row">
            <h3 class="kanban-col-title">${escapeHtml(day.label)}</h3>
            <span class="kanban-col-cost tabular">$${cost.toLocaleString()} est.</span>
          </div>
          <input
            class="day-theme-input"
            type="text"
            data-day-theme="${escapeHtml(day.id)}"
            placeholder="Day theme (e.g. Historic Center & Fine Dining)"
            value="${escapeHtml(day.theme || "")}">
        </div>
        <div class="kanban-list">
          ${day.itemIds.length
            ? day.itemIds.map((id, i) => renderCard(id, day.id, i, day.itemIds.length)).join("")
            : `<div class="kanban-empty">Drop places here to plan ${escapeHtml(day.label)}.</div>`}
        </div>
      </div>
    `;
  }).join("");

  boardEl.innerHTML = unassignedHtml + daysHtml;

  // Bind Mobile Tab Switcher
  mobileTabsEl.querySelectorAll("[data-mob-col]").forEach((btn) => {
    btn.addEventListener("click", () => {
      itin.mobileActiveCol = btn.dataset.mobCol;
      persistItinerary();
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  // Bind Day Themes
  boardEl.querySelectorAll("[data-day-theme]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const d = itin.days.find((x) => x.id === inp.dataset.dayTheme);
      if (d) {
        d.theme = inp.value;
        persistItinerary();
      }
    });
  });

  // Bind Time Slot Cycling
  boardEl.querySelectorAll("[data-cycle-slot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.cycleSlot;
      const cur = itin.itemMeta[id]?.slot || "Morning";
      const next = TIME_SLOTS[(TIME_SLOTS.indexOf(cur) + 1) % TIME_SLOTS.length];
      itin.itemMeta[id] = { ...(itin.itemMeta[id] || {}), slot: next };
      persistItinerary();
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  // Bind Concierge Notes
  boardEl.querySelectorAll("[data-note-item]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const id = inp.dataset.noteItem;
      itin.itemMeta[id] = { ...(itin.itemMeta[id] || {}), note: inp.value };
      persistItinerary();
    });
  });

  // Bind Move-to-Day Select
  boardEl.querySelectorAll("[data-move-item]").forEach((sel) => {
    sel.addEventListener("change", () => {
      moveItemToColumn(sel.dataset.moveItem, sel.value);
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  // Bind Up/Down Reorder
  boardEl.querySelectorAll("[data-reorder-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      reorderInDay(btn.dataset.reorderDay, btn.dataset.reorderItem, Number(btn.dataset.delta));
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  // Bind Remove Button
  boardEl.querySelectorAll("[data-remove-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      removeShortlistedItem(btn.dataset.removeItem);
      if (onShortlistChange) onShortlistChange();
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  // Bind Desktop HTML5 Drag-and-Drop
  let draggedItemId = null;

  boardEl.querySelectorAll(".itin-card").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      draggedItemId = card.dataset.itemId;
      card.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", draggedItemId);
    });
    card.addEventListener("dragend", () => {
      draggedItemId = null;
      card.classList.remove("dragging");
      boardEl.querySelectorAll(".kanban-col").forEach((c) => c.classList.remove("drag-over"));
    });
    card.addEventListener("dragover", (e) => {
      e.preventDefault();
    });
    card.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = draggedItemId || e.dataTransfer.getData("text/plain");
      if (!id || id === card.dataset.itemId) return;
      moveItemToColumn(id, card.dataset.colId, card.dataset.itemId);
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  boardEl.querySelectorAll("[data-drop-col]").forEach((col) => {
    col.addEventListener("dragover", (e) => {
      e.preventDefault();
      col.classList.add("drag-over");
    });
    col.addEventListener("dragleave", (e) => {
      if (!col.contains(e.relatedTarget)) {
        col.classList.remove("drag-over");
      }
    });
    col.addEventListener("drop", (e) => {
      e.preventDefault();
      col.classList.remove("drag-over");
      const id = draggedItemId || e.dataTransfer.getData("text/plain");
      if (!id) return;
      moveItemToColumn(id, col.dataset.dropCol, null);
      renderItineraryStudio({ onOpenPdf, onShortlistChange });
    });
  });

  renderDayMapPreview();
}

export function bindItineraryToolbar({ onOpenPdf, onShortlistChange }) {
  const titleInput = document.getElementById("tripTitleInput");
  const startInput = document.getElementById("tripStartInput");
  const endInput = document.getElementById("tripEndInput");

  titleInput?.addEventListener("input", () => {
    appState.itinerary.title = titleInput.value;
    persistItinerary();
  });
  startInput?.addEventListener("change", () => {
    appState.itinerary.startDate = startInput.value;
    persistItinerary();
  });
  endInput?.addEventListener("change", () => {
    appState.itinerary.endDate = endInput.value;
    persistItinerary();
  });

  document.getElementById("toggleDayMapBtn")?.addEventListener("click", () => {
    dayMapVisible = !dayMapVisible;
    renderDayMapPreview();
  });

  document.getElementById("addDayBtn")?.addEventListener("click", () => {
    const nextNum = appState.itinerary.days.length + 1;
    const newId = `day_${Date.now().toString(36)}`;
    appState.itinerary.days.push({
      id: newId,
      label: `Day ${nextNum}`,
      theme: "Curated Exploration",
      itemIds: []
    });
    appState.itinerary.mobileActiveCol = newId;
    persistItinerary();
    renderItineraryStudio({ onOpenPdf, onShortlistChange });
    showToast(`Added Day ${nextNum}`);
  });

  document.getElementById("autoArrangeBtn")?.addEventListener("click", () => {
    autoArrangeItinerary();
    renderItineraryStudio({ onOpenPdf, onShortlistChange });
  });

  document.getElementById("previewPdfBtn")?.addEventListener("click", () => {
    if (onOpenPdf) onOpenPdf();
  });
}

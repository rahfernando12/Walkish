/**
 * Walkish Landscape A4 (297mm x 210mm) Editorial PDF Travel Board
 * - Page 1 Deep Pine masthead with Walkish logo + dynamic title + Cost Breakdown pill bar
 * - "Where You're Staying" Warm Parchment spotlight card (multi-night math)
 * - Scalable DAY | MORNING | AFTERNOON | EVENING print grid with colored SVG medallions & walk connectors
 * - Theme toggle: Sunlit Editorial vs Ink-Saver Print
 * - Landscape A4 export via html2pdf.js + native @media print (@page { size: A4 landscape })
 */

import {
  appState,
  MATRIX_SLOTS,
  sanitizeConsumerLabel,
  escapeHtml,
  showToast
} from "./state.js";
import {
  getActiveWalklistContext,
  computeWalklistBudget,
  computeDayCost,
  computeDayMovementSummary,
  getDaySlotBuckets,
  computeLegConnector
} from "./itinerary.js";
import {
  ICON_MORNING,
  ICON_AFTERNOON,
  ICON_EVENING,
  ICON_WALK,
  ICON_TRANSIT,
  renderMedallionHtml,
  getPlaceSubType,
  getSubTypeMeta
} from "./icons.js";

export function renderDossierPreview() {
  const sheet = document.getElementById("dossierSheet");
  if (!sheet) return;

  const ctx = getActiveWalklistContext();
  const itin = ctx.itinerary;
  sheet.classList.toggle("monochrome", appState.pdfTheme === "monochrome");

  const cities = Array.from(
    new Set(
      ctx.shortlist
        .map((p) => (p.city && p.city !== "Custom" ? (p.country ? `${p.city}, ${p.country}` : p.city) : ""))
        .filter(Boolean)
    )
  );
  const citiesLabel = cities.length ? cities.join(" · ") : "Curated Walking Itinerary";
  const dateRange = itin.startDate && itin.endDate
    ? `${itin.startDate} to ${itin.endDate}`
    : (itin.startDate || `${itin.days.length}-Day Trip`);

  const budget = computeWalklistBudget();
  const stays = ctx.stays;

  // "Where You're Staying" Warm Parchment Spotlight Card
  const staysSpotlightHtml = stays.length ? `
    <section class="pdf-stays-spotlight">
      <div class="pdf-spotlight-head">
        <span class="pdf-section-kicker">Where You're Staying</span>
        <span class="telemetry-num pdf-spotlight-total">${budget.stayNightsSum} ${budget.stayNightsSum === 1 ? "night" : "nights"} &middot; $${budget.staysTotal.toLocaleString()}</span>
      </div>
      <div class="pdf-stay-cards">
        ${stays.map((h) => {
          const nts = ctx.getStayNights(h.id);
          const rate = Number(h.est_cost_usd || 0);
          const sub = rate * nts;
          return `
            <div class="pdf-stay-row">
              ${renderMedallionHtml(h, "xs")}
              <div class="pdf-stay-info">
                <div class="pdf-stay-name">${escapeHtml(h.name)}</div>
                <div class="pdf-stay-sub">${escapeHtml(sanitizeConsumerLabel(h.guide_label))} &middot; ${escapeHtml(h.address || h.city)}</div>
              </div>
              <div class="pdf-stay-cost telemetry-num">
                <strong>$${sub.toLocaleString()}</strong>
                <span>${nts} nts &times; $${rate.toLocaleString()}/nt</span>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    </section>
  ` : "";

  // Scalable Time (X) x Days (Y) Print Grid Rows
  const dayRowsHtml = itin.days.map((day) => {
    const buckets = getDaySlotBuckets(day);
    const dayCost = computeDayCost(day.itemIds);
    const move = computeDayMovementSummary(day);
    let prevStop = null;

    const cellsHtml = MATRIX_SLOTS.map((slot) => {
      const list = buckets[slot];
      if (!list.length) {
        return `<div class="pdf-grid-cell empty">&mdash;</div>`;
      }
      const itemsHtml = list.map(({ place, meta }, idxInSlot) => {
        const leg = prevStop ? computeLegConnector(prevStop, place, { sameSlot: idxInSlot > 0 }) : null;
        prevStop = place;
        const connHtml = leg ? `
          <div class="pdf-walk-conn ${leg.isWalk ? "" : "transit"}">
            ${leg.isWalk ? ICON_WALK : ICON_TRANSIT}
            <span>${escapeHtml(leg.shortLabel)}</span>
          </div>
        ` : "";

        const subLbl = place.isCustom
          ? (place.cuisine_or_type || "Personal")
          : getSubTypeMeta(getPlaceSubType(place)).label;
        const cost = Number(place.est_cost_usd || 0);
        const priceStr = cost > 0 ? `$${Math.round(cost)}` : "Free";
        const note = String(meta?.note || "").trim();

        return `
          ${connHtml}
          <div class="pdf-stop-card">
            <div class="pdf-stop-top">
              ${renderMedallionHtml(place, "xs")}
              <div class="pdf-stop-text">
                <div class="pdf-stop-name">${escapeHtml(place.name)}</div>
                <div class="pdf-stop-meta">${escapeHtml(subLbl)} &middot; <span class="telemetry-num">${escapeHtml(priceStr)}</span></div>
              </div>
            </div>
            ${note ? `<div class="pdf-stop-note">${escapeHtml(note)}</div>` : ""}
          </div>
        `;
      }).join("");

      return `<div class="pdf-grid-cell">${itemsHtml}</div>`;
    }).join("");

    return `
      <div class="pdf-day-row">
        <div class="pdf-day-col">
          <div class="pdf-day-num">${escapeHtml(day.label)}</div>
          ${day.theme ? `<div class="pdf-day-theme">${escapeHtml(day.theme)}</div>` : ""}
          <div class="pdf-day-stats telemetry-num">
            <span>$${dayCost.toLocaleString()}</span>
            ${move.label ? `<span>${escapeHtml(move.label)}</span>` : ""}
          </div>
        </div>
        ${cellsHtml}
      </div>
    `;
  }).join("");

  sheet.innerHTML = `
    <header class="dossier-masthead landscape-masthead">
      <div class="dossier-brand-row">
        <span class="dossier-brand-plate">
          <img src="assets/walkish-logo.png" alt="Walkish" class="dossier-logo">
        </span>
        <div class="pdf-cost-pills telemetry-num">
          <span>Stays: <strong>$${budget.staysTotal.toLocaleString()}</strong></span>
          <span>Dining &amp; Sights: <strong>$${budget.activitiesTotal.toLocaleString()}</strong></span>
          <span class="total-pill">Est. Total: <strong>$${budget.tripTotal.toLocaleString()}</strong> (~$${budget.perDay.toLocaleString()}/day)</span>
        </div>
      </div>

      <div class="pdf-masthead-bottom">
        <div>
          <h1 class="dossier-title">${escapeHtml(itin.title || "Your Trip, On Foot")}</h1>
          <div class="pdf-subtitle">${escapeHtml(citiesLabel)} &middot; ${escapeHtml(dateRange)}</div>
        </div>
        <div class="pdf-length-badge telemetry-num">${budget.tripDays} Days &middot; ${budget.stayNightsSum} Nights</div>
      </div>
    </header>

    <div class="dossier-body landscape-body">
      ${staysSpotlightHtml}

      <section class="pdf-matrix">
        <div class="pdf-matrix-head">
          <div class="pdf-mh-cell">DAY</div>
          <div class="pdf-mh-cell">${ICON_MORNING}<span>MORNING</span></div>
          <div class="pdf-mh-cell">${ICON_AFTERNOON}<span>AFTERNOON</span></div>
          <div class="pdf-mh-cell">${ICON_EVENING}<span>EVENING</span></div>
        </div>
        <div class="pdf-matrix-rows">
          ${dayRowsHtml}
        </div>
      </section>
    </div>

    <footer class="dossier-footer">
      <span>Prepared with Walkish &middot; Map every city worth walking.</span>
      <span class="telemetry-num">${escapeHtml(dateRange)}</span>
    </footer>
  `;
}

export function openPdfPreviewModal() {
  renderDossierPreview();
  document.getElementById("pdfModal")?.classList.add("open");
}

export function bindPdfModalControls() {
  document.querySelectorAll("[data-pdf-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.pdfTheme = btn.dataset.pdfTheme;
      document.querySelectorAll("[data-pdf-theme]").forEach((b) => {
        b.classList.toggle("active", b.dataset.pdfTheme === appState.pdfTheme);
      });
      renderDossierPreview();
    });
  });

  document.getElementById("nativePrintBtn")?.addEventListener("click", () => {
    window.print();
  });

  document.getElementById("downloadPdfBtn")?.addEventListener("click", async () => {
    const sheet = document.getElementById("dossierSheet");
    const btn = document.getElementById("downloadPdfBtn");
    if (!sheet) return;

    if (typeof window.html2pdf !== "function") {
      showToast("PDF renderer unavailable offline — opening Print / Save PDF.");
      window.print();
      return;
    }

    const ctx = getActiveWalklistContext();
    const rawSlug = (ctx.citySlug || (ctx.itinerary.title || "trip").split(",")[0] || "trip")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "trip";
    const pdfFilename = `walkish-${rawSlug}-walklist.pdf`;

    btn.disabled = true;
    btn.textContent = "Generating Landscape PDF...";
    try {
      await window.html2pdf()
        .set({
          margin: [8, 8, 8, 8],
          filename: pdfFilename,
          image: { type: "jpeg", quality: 0.96 },
          html2canvas: { scale: 2, useCORS: true, logging: false },
          jsPDF: { unit: "mm", format: "a4", orientation: "landscape" },
          pagebreak: { mode: ["avoid-all", "css", "legacy"] }
        })
        .from(sheet)
        .save();
      showToast("Downloaded Walkish Landscape A4 PDF.");
    } catch (err) {
      console.error("[Walkish] PDF export error:", err);
      showToast("PDF export failed — falling back to Print dialog.");
      window.print();
    } finally {
      btn.disabled = false;
      btn.textContent = "Download Landscape A4 PDF";
    }
  });
}

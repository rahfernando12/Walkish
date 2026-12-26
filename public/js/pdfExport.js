/**
 * Walkish Editorial A4 PDF Dossier Preview & Export (html2pdf.js + @media print fallback)
 */

import {
  appState,
  TIME_SLOTS,
  getShortlistPlaceById,
  defaultSlotForPlace,
  escapeHtml,
  showToast
} from "./state.js";
import { computeDayCost, computeTotalTripCost } from "./itinerary.js";

const SLOT_ORDER = Object.fromEntries(TIME_SLOTS.map((s, i) => [s, i]));

export function renderDossierPreview() {
  const sheet = document.getElementById("dossierSheet");
  if (!sheet) return;

  const itin = appState.itinerary;
  sheet.classList.toggle("monochrome", appState.pdfTheme === "monochrome");

  const cities = Array.from(new Set(appState.shortlist.map((p) => `${p.city}, ${p.country}`)));
  const citiesLabel = cities.length ? cities.join(" · ") : "Curated Global Itinerary";
  const dateRange = itin.startDate && itin.endDate
    ? `${itin.startDate} to ${itin.endDate}`
    : (itin.startDate || `${itin.days.length}-Day Itinerary`);

  const stays = appState.shortlist.filter((p) => p.category === "hotel");
  const totalCost = computeTotalTripCost();
  const totalScheduled = itin.days.reduce((s, d) => s + d.itemIds.length, 0);

  const staysHtml = stays.length ? `
    <section class="dossier-stays">
      <div class="dossier-section-label">Selected Stays (${stays.length})</div>
      <div class="dossier-stay-grid">
        ${stays.map((h) => `
          <div class="dossier-stay-item">
            <div style="font-weight:700;font-size:13px;">${escapeHtml(h.name)}</div>
            <div style="font-size:11px;color:#1E4D40;font-weight:600;margin-top:2px;">${escapeHtml(h.guide_label)} &middot; ${escapeHtml(h.price_label)} <span class="telemetry-num">(~$${Number(h.est_cost_usd || 0)}/nt)</span></div>
            <div style="font-size:11px;color:#7C8B85;margin-top:3px;">${escapeHtml(h.address)}</div>
          </div>
        `).join("")}
      </div>
    </section>
  ` : "";

  const daysHtml = itin.days.map((day) => {
    const items = day.itemIds
      .map((id) => ({
        place: getShortlistPlaceById(id),
        meta: itin.itemMeta[id] || {}
      }))
      .filter((x) => x.place)
      .sort((a, b) => {
        const sA = SLOT_ORDER[a.meta.slot || defaultSlotForPlace(a.place)] ?? 9;
        const sB = SLOT_ORDER[b.meta.slot || defaultSlotForPlace(b.place)] ?? 9;
        return sA - sB;
      });

    const dayCost = computeDayCost(day.itemIds);

    return `
      <section class="dossier-day">
        <div class="dossier-day-head">
          <div>
            <h3 class="dossier-day-title">
              ${escapeHtml(day.label)}
              ${day.theme ? `<span class="dossier-day-theme">&mdash; ${escapeHtml(day.theme)}</span>` : ""}
            </h3>
          </div>
          <span class="telemetry-num" style="font-size:11px;color:#4E5D57;font-weight:600;">Est. $${dayCost.toLocaleString()}</span>
        </div>

        ${items.length ? `
          <div class="dossier-timeline">
            ${items.map(({ place, meta }) => {
              const slot = meta.slot || defaultSlotForPlace(place);
              return `
                <div class="dossier-entry">
                  <div class="dossier-slot">${escapeHtml(slot)}</div>
                  <div>
                    <div class="dossier-entry-title">${escapeHtml(place.name)}</div>
                    <div class="dossier-entry-meta">
                      ${escapeHtml(place.guide_label)} &middot; ${escapeHtml(place.cuisine_or_type)} &middot; ${escapeHtml(place.price_label)} <span class="telemetry-num">(~$${Number(place.est_cost_usd || 0)})</span>
                    </div>
                    <div style="font-size:11px;color:#7C8B85;margin-top:2px;">${escapeHtml(place.address)}</div>
                    ${meta.note ? `<div class="dossier-entry-note"><strong>Concierge Note:</strong> ${escapeHtml(meta.note)}</div>` : ""}
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        ` : `<p style="margin:0;font-size:12px;color:#7C8B85;font-style:italic;">Open day — no scheduled stops yet.</p>`}
      </section>
    `;
  }).join("");

  sheet.innerHTML = `
    <header class="dossier-masthead">
      <div class="dossier-brand-row">
        <span class="dossier-brand-plate">
          <img src="assets/walkish-logo.png" alt="Walkish" class="dossier-logo">
        </span>
        <span class="dossier-tagline">Map every city worth walking.</span>
      </div>
      <h1 class="dossier-title">${escapeHtml(itin.title || "My Walkish Journey")}</h1>
      <div style="font-size:13px;opacity:0.9;">${escapeHtml(citiesLabel)}</div>
      <div class="dossier-meta-row">
        <span>DATES: ${escapeHtml(dateRange)}</span>
        <span>STOPS: ${totalScheduled} SCHEDULED</span>
        <span>EST. BUDGET: $${totalCost.toLocaleString()} USD</span>
      </div>
    </header>
    <div class="dossier-body">
      ${staysHtml}
      ${daysHtml}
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

    const safeTitle = (appState.itinerary.title || "walkish-dossier")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "walkish-dossier";

    btn.disabled = true;
    btn.textContent = "Generating PDF...";
    try {
      await window.html2pdf()
        .set({
          margin: [8, 8, 8, 8],
          filename: `${safeTitle}.pdf`,
          image: { type: "jpeg", quality: 0.96 },
          html2canvas: { scale: 2, useCORS: true, logging: false },
          jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
          pagebreak: { mode: ["avoid-all", "css", "legacy"] }
        })
        .from(sheet)
        .save();
      showToast("Downloaded Walkish A4 PDF dossier.");
    } catch (err) {
      console.error("[Walkish] PDF export error:", err);
      showToast("PDF export failed — falling back to Print dialog.");
      window.print();
    } finally {
      btn.disabled = false;
      btn.textContent = "Download A4 PDF";
    }
  });
}

/**
 * Walkish Frictionless Zero-Login 3-Step Entry Flow
 * - Layered softly over the live, slowly rotating ambient 3D globe
 * - Permanent one-click "Skip to Globe ->" escape hatch on every step
 * - 3 visual tap-card steps (Budget Style -> Region & Scope -> Trip Length)
 */

const BUDGET_OPTIONS = [
  {
    id: "backpacker",
    label: "Backpacker",
    tier: "$",
    rate: "~$60–100/day",
    desc: "Hostels, street food & free sights",
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/><path d="M9 4V2h6v2"/><path d="M8 14h8"/><path d="M8 18h8"/></svg>`
  },
  {
    id: "mid_range",
    label: "Mid-Range",
    tier: "$$",
    rate: "~$150–300/day",
    desc: "Boutique gems, Bib Gourmand & icons",
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8"/></svg>`
  },
  {
    id: "luxury",
    label: "Upscale & Luxury",
    tier: "$$$–$$$$",
    rate: "$450+/day",
    desc: "Michelin Keys, fine dining & private picks",
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l1.8-8.5 4.2 3.5L12 6l2 6 4.2-3.5L20 17H4Z"/><path d="M4.5 20h15"/></svg>`
  },
  {
    id: "mix",
    label: "Mix It Up",
    tier: "All",
    rate: "Flexible",
    desc: "Smart splurges + local finds",
    icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>`
  }
];

const REGION_OPTIONS = [
  { id: "global",        label: "Surprise Me", sub: "Global" },
  { id: "europe",        label: "Europe",      sub: "Paris, London, Rome" },
  { id: "east_asia",     label: "East Asia",   sub: "Tokyo, Kyoto, Seoul" },
  { id: "se_asia",       label: "SE Asia",     sub: "Singapore, Bangkok" },
  { id: "north_america", label: "North America", sub: "New York, SF, Chicago" },
  { id: "middle_east",   label: "Middle East", sub: "Dubai, Abu Dhabi" }
];

const DURATION_OPTIONS = [
  { id: "weekend",  label: "Long Weekend", rate: "2–4 days",   days: 3,  desc: "Focused highlights & top tables" },
  { id: "week",     label: "One Week",     rate: "5–8 days",   days: 7,  desc: "Balanced neighborhoods & day trips" },
  { id: "extended", label: "Extended",     rate: "9–14+ days", days: 10, desc: "Deep slow travel across districts" },
  { id: "browsing", label: "Just Browsing", rate: "Flexible",  days: 3,  desc: "Explore freely & shortlist favorites" }
];

export function formatProfileSummary(profile) {
  if (!profile) return "Trip Vibe";
  const bMap = { backpacker: "Backpacker", mid_range: "Mid-Range", luxury: "Luxury", mix: "Mix It Up" };
  const rMap = {
    global: "Global",
    europe: "Europe",
    east_asia: "East Asia",
    se_asia: "SE Asia",
    north_america: "N. America",
    middle_east: "Middle East"
  };
  const bLbl = bMap[profile.budget] || "Mix It Up";
  const rLbl = rMap[profile.region] || "Global";
  const dLbl = profile.durationId === "browsing" ? "Browsing" : `${profile.days || 3}d`;
  return `${bLbl} · ${rLbl} · ${dLbl}`;
}

export class WalkishOnboarding {
  constructor(backdropEl, { onSkip, onComplete, onPreviewRegion } = {}) {
    this.backdropEl = backdropEl;
    this.onSkip = onSkip;
    this.onComplete = onComplete;
    this.onPreviewRegion = onPreviewRegion;

    this.step = 1;
    this.draft = {
      budget: "mix",
      region: "global",
      scope: "single",
      durationId: "week",
      days: 7
    };
  }

  open(existingProfile = null) {
    this.step = 1;
    if (existingProfile) {
      this.draft = {
        budget: existingProfile.budget || "mix",
        region: existingProfile.region || "global",
        scope: existingProfile.scope || "single",
        durationId: existingProfile.durationId || "week",
        days: existingProfile.days || 7
      };
    } else {
      this.draft = { budget: "mix", region: "global", scope: "single", durationId: "week", days: 7 };
    }
    this.render();
    this.backdropEl.classList.add("open");
  }

  close() {
    this.backdropEl.classList.remove("open");
  }

  isOpen() {
    return this.backdropEl.classList.contains("open");
  }

  renderStepBody() {
    if (this.step === 1) {
      return `
        <div class="onboarding-step-head">
          <h2 class="onboarding-title">What's your travel budget style?</h2>
          <p class="onboarding-sub">Softly tunes recommendations—you can mix &amp; match anytime.</p>
        </div>
        <div class="ob-grid-2">
          ${BUDGET_OPTIONS.map((opt) => `
            <button class="ob-option-card ${this.draft.budget === opt.id ? "selected" : ""}" data-ob-budget="${opt.id}" type="button">
              <div class="ob-card-top">
                <span class="ob-card-icon">${opt.icon}</span>
                <span class="ob-card-tier">${opt.tier}</span>
              </div>
              <div class="ob-card-title">${opt.label}</div>
              <div class="ob-card-rate">${opt.rate}</div>
              <div class="ob-card-desc">${opt.desc}</div>
            </button>
          `).join("")}
        </div>
      `;
    }

    if (this.step === 2) {
      return `
        <div class="onboarding-step-head">
          <h2 class="onboarding-title">Where are you headed?</h2>
          <p class="onboarding-sub">We'll rotate the 3D globe straight to your region—no city locked in.</p>
        </div>
        <div class="ob-grid-3">
          ${REGION_OPTIONS.map((reg) => `
            <button class="ob-option-card ${this.draft.region === reg.id ? "selected" : ""}" data-ob-region="${reg.id}" type="button">
              <div class="ob-card-title">${reg.label}</div>
              <div class="ob-card-desc">${reg.sub}</div>
            </button>
          `).join("")}
        </div>
        <div class="ob-scope-row">
          <span class="ob-scope-lbl">Trip scope</span>
          <div class="ob-scope-toggle" role="tablist" aria-label="Trip scope">
            <button class="ob-scope-btn ${this.draft.scope === "single" ? "active" : ""}" data-ob-scope="single" type="button">Single City</button>
            <button class="ob-scope-btn ${this.draft.scope === "multi" ? "active" : ""}" data-ob-scope="multi" type="button">Multi-City / Country</button>
          </div>
        </div>
        <div class="onboarding-footer">
          <button id="obStep2NextBtn" class="onboarding-cta" type="button">
            <span>Continue</span>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
          </button>
        </div>
      `;
    }

    return `
      <div class="onboarding-step-head">
        <h2 class="onboarding-title">How long is the trip?</h2>
        <p class="onboarding-sub">Sets your Itinerary Studio day count so planning starts ready.</p>
      </div>
      <div class="ob-grid-2">
        ${DURATION_OPTIONS.map((dur) => `
          <button class="ob-option-card ${this.draft.durationId === dur.id ? "selected" : ""}" data-ob-duration="${dur.id}" data-ob-days="${dur.days}" type="button">
            <div class="ob-card-top">
              <div class="ob-card-title">${dur.label}</div>
              <span class="ob-card-tier">${dur.rate}</span>
            </div>
            <div class="ob-card-desc">${dur.desc}</div>
          </button>
        `).join("")}
      </div>
      <div class="onboarding-footer">
        <button id="obFinishBtn" class="onboarding-cta" type="button">
          <span>Explore My Map</span>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </button>
      </div>
    `;
  }

  render() {
    const dots = [1, 2, 3].map((n) => {
      const cls = n === this.step ? "active" : (n < this.step ? "done" : "");
      return `<span class="ob-dot ${cls}"></span>`;
    }).join("");

    this.backdropEl.innerHTML = `
      <div class="onboarding-card" role="dialog" aria-modal="true" aria-label="Personalize your Walkish map">
        <div class="onboarding-head">
          <img src="assets/walkish-logo.png" alt="Walkish" class="onboarding-brand-logo">
          <button id="onboardingSkipBtn" class="onboarding-skip-btn" type="button">
            <span>Skip to Globe</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
          </button>
        </div>

        <div class="onboarding-progress-row">
          <button id="obBackBtn" class="onboarding-back-btn ${this.step === 1 ? "hidden" : ""}" type="button">
            &larr; Back
          </button>
          <div class="onboarding-dots" aria-label="Step ${this.step} of 3">${dots}</div>
          <span style="width:46px;"></span>
        </div>

        ${this.renderStepBody()}
      </div>
    `;

    this.bindEvents();
  }

  bindEvents() {
    this.backdropEl.querySelector("#onboardingSkipBtn")?.addEventListener("click", () => {
      this.close();
      if (typeof this.onSkip === "function") this.onSkip();
    });

    this.backdropEl.querySelector("#obBackBtn")?.addEventListener("click", () => {
      if (this.step > 1) {
        this.step--;
        this.render();
      }
    });

    // Step 1: single tap selects budget and advances smoothly to Step 2
    this.backdropEl.querySelectorAll("[data-ob-budget]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.draft.budget = btn.dataset.obBudget;
        this.step = 2;
        this.render();
      });
    });

    // Step 2: region preview on live ambient globe + scope toggle + Continue
    this.backdropEl.querySelectorAll("[data-ob-region]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.draft.region = btn.dataset.obRegion;
        this.backdropEl.querySelectorAll("[data-ob-region]").forEach((b) => {
          b.classList.toggle("selected", b.dataset.obRegion === this.draft.region);
        });
        if (typeof this.onPreviewRegion === "function") {
          this.onPreviewRegion(this.draft.region);
        }
      });
    });

    this.backdropEl.querySelectorAll("[data-ob-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.draft.scope = btn.dataset.obScope;
        this.backdropEl.querySelectorAll("[data-ob-scope]").forEach((b) => {
          b.classList.toggle("active", b.dataset.obScope === this.draft.scope);
        });
      });
    });

    this.backdropEl.querySelector("#obStep2NextBtn")?.addEventListener("click", () => {
      this.step = 3;
      this.render();
    });

    // Step 3: trip length tap-cards + Explore My Map CTA
    this.backdropEl.querySelectorAll("[data-ob-duration]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.draft.durationId = btn.dataset.obDuration;
        this.draft.days = Number(btn.dataset.obDays || 3);
        this.backdropEl.querySelectorAll("[data-ob-duration]").forEach((b) => {
          b.classList.toggle("selected", b.dataset.obDuration === this.draft.durationId);
        });
      });
    });

    this.backdropEl.querySelector("#obFinishBtn")?.addEventListener("click", () => {
      this.close();
      if (typeof this.onComplete === "function") {
        this.onComplete({ ...this.draft });
      }
    });
  }
}

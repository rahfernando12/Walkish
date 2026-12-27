# Walkish — Map every city worth walking.

**Live App (GitHub Pages):** [https://rahfernando12.github.io/Walkish/](https://rahfernando12.github.io/Walkish/)

Walkish is a fast, static, zero-login desktop + mobile PWA for discovering curated places and building walkable day-by-day trips across **6,200+ cities** and **25,700+ curated places**.

## Highlights

- **Frictionless 3-Step Entry & 3D Globe Landing:** Tune your **Trip Vibe** (budget tier, region, trip length) over a live orthographic 3D globe, or jump straight in with **Skip to Globe**.
- **Balanced 58/42 City Workspace:** Scrollable editorial gallery paired with a sticky MapLibre GL 2D street map, **Search this area** filtering, **Expand Map** toggle, bespoke SVG category medallions, shape-coded pins, and a slide-over detail drawer.
- **Curated Global Datasets:** Aggregates **Michelin dining**, **flagship luxury, boutique & design-budget stays** (SVAMI, Pearl, Overture, Wikivoyage, optional Nuitée Connect, plus staged hostels), **UNESCO World Heritage Sites**, **Wikidata/Wikimedia iconic landmarks**, and **Overture curated activities**.
- **Social Buzz (Monid.ai Pipeline):** Surfaces real trending venues across **TikTok, Instagram, and Reddit** in launch cities (Tokyo, London, New York, Paris, Lisbon, Bangkok) with a neutral `0–100` Buzz Score and terracotta flame pins.
- **Walklist Builder (Days × Time Grid):** Plan trips on a **Days-Y × Morning/Afternoon/Evening** matrix with a dedicated **Where You're Staying** multi-night anchor strip, **Custom Stops**, smart **Auto-Arrange** pacing, **Clear Walklist** (with confirmation & Undo toast), and a collapsible **Day Map** route preview.
- **Export & Zero-Login Sharing:**
  - **Export Maps:** Download Google Maps `.kml` (for Google My Maps, Apple Maps, or Organic Maps) or open any day's multi-stop walking directions in Google Maps.
  - **Share Trip (`#trip=...`):** Generate compressed, zero-backend read-only Walklist links with companion reactions and 1-click **Duplicate & Edit in Walkish**.
  - **Editorial Landscape A4 PDF Board:** Print-ready **Sunlit Editorial** or **Ink-Saver Print** trip boards.

## Quick Start

### 1. Fetch & Build Datasets
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1

pip install -r requirements.txt
python scripts/01_fetch_datasets.py
python scripts/01b_fetch_landmarks.py --top-n 30
python scripts/01c_fetch_stays.py --top-n 30
python scripts/02_build_index.py

# Optional: Social Buzz pipeline (hard $0.50 cap via Monid.ai; cached reruns are $0.00)
python scripts/01d_fetch_social_trends.py --max-budget 0.50
python scripts/02b_build_social_index.py
```

### 2. Run Locally
```powershell
python -m http.server 8080 --directory public
```
Open `http://localhost:8080` (or serve the repository root to verify the GitHub Pages entry redirect into `public/`).

## GitHub Pages Deployment

The repository root includes `.nojekyll` and `index.html`, which immediately forwards `https://rahfernando12.github.io/Walkish/` (including `#trip=...` shared links and query parameters) into `public/index.html` with zero build step required.

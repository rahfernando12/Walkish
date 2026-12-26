# Walkish — Map every city worth walking.

Walkish aggregates open global datasets for **Michelin dining**, **flagship luxury, boutique & design-budget stays (SVAMI, Pearl, Overture, Wikivoyage, optional Nuitée)**, **UNESCO World Heritage Sites**, **Wikidata/Wikimedia iconic landmarks**, and **Overture curated activities** into a fast, static, GitHub Pages-ready desktop + mobile PWA explorer with a full-viewport 3D globe, balanced 58/42 split city map workspace, bespoke SVG category medallions, single-row cross-filtering, a Kanban Itinerary Studio, and an editorial A4 PDF dossier exporter.

## Quick Start

### 1. Fetch & Build Datasets
```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1

pip install -r requirements.txt
python scripts/01_fetch_datasets.py
python scripts/01b_fetch_landmarks.py --top-n 30
python scripts/01c_fetch_stays.py --top-n 30
python scripts/02_build_index.py
```

### 2. Run Locally
```bash
python -m http.server 8080 --directory public
```
Open `http://localhost:8080`.

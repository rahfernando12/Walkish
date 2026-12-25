# AtlasLab — Global Michelin, Luxury Hotel & Curated Attractions Explorer

AtlasLab aggregates open global datasets for **Michelin-starred dining**, **luxury hotels (SVAMI Agentic ID & Pearl Michelin Keys / Forbes Travel Guide)**, **UNESCO World Heritage Sites**, and **Wikivoyage curated listings** into a fast, static, GitHub Pages-ready desktop + mobile PWA explorer with an interactive 3D orthographic globe, bidirectional cross-filtering, a Kanban Itinerary Studio, and an editorial A4 PDF dossier exporter.

## Architecture

```text
AtlasLab/
├── README.md
├── requirements.txt
├── scripts/
│   ├── 01_fetch_datasets.py   # Resilient ingestion of open datasets into data/raw/
│   └── 02_build_index.py      # Normalization, 35 km spatial clustering, Popular Hubs ranking
├── data/
│   ├── raw/                   # Git-ignored raw CSVs/JSONs
│   └── processed/             # manifest.json, cities_index.json, cities/<slug>.json
└── public/                    # 100% self-contained static site (GitHub Pages ready)
    ├── index.html
    ├── manifest.webmanifest
    ├── data/                  # Mirror of data/processed/
    ├── css/
    └── js/
```

## Quick Start

### 1. Fetch & Build Datasets
```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS / Linux:
# source .venv/bin/activate

pip install -r requirements.txt
python scripts/01_fetch_datasets.py
python scripts/02_build_index.py
```

*(Pass `--limit-test` to `scripts/01_fetch_datasets.py` for a fast local smoke download.)*

### 2. Run Locally
```bash
python -m http.server 8080 --directory public
```
Open `http://localhost:8080`.

### 3. Deploy to GitHub Pages
Publish the `public/` directory (via GitHub Actions `actions/upload-pages-artifact` or a `gh-pages` branch). No backend server or API key is required at runtime.

## Data Sources & Licenses
- **Michelin Restaurants**: `michelin-my-maps` (`ngshiheng/michelin-my-maps`)
- **Luxury Hotels**: SVAMI Agentic ID (`svami-ai/svami-agentic-id`, CC BY 4.0)
- **Michelin Keys vs. Forbes Travel Guide**: Pearl Open Data (`10.5281/zenodo.25310101`, CC BY 4.0)
- **World Heritage Sites**: UNESCO DataHub (`whc001`)
- **Curated Attractions**: Wikivoyage Listings (`baturin/wikivoyage-listings`, CC BY-SA 3.0)

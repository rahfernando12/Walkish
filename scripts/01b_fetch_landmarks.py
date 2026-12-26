#!/usr/bin/env python3
"""
Step 2: Open-Source Landmark & Activity Enrichment Pipeline for AtlasLab.

Fetches two high-signal open datasets into data/raw/landmarks/ with local disk caching:
  - Source A: Wikidata SPARQL (25 km radius) + Wikimedia REST Pageviews API (12-month views)
              + Wikipedia REST Summary API (concise 1-2 sentence descriptions)
  - Source B: Overture Maps Places GeoParquet via DuckDB (direct AWS S3 query using v2 taxonomy schema)

CLI:
  python scripts/01b_fetch_landmarks.py --top-n 30
  python scripts/01b_fetch_landmarks.py --all-cities
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

import duckdb
import requests
from requests.adapters import HTTPAdapter
from tqdm import tqdm
from urllib3.util.retry import Retry

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_LANDMARKS_DIR = ROOT_DIR / "data" / "raw" / "landmarks"
WIKIDATA_CACHE_DIR = RAW_LANDMARKS_DIR / "wikidata"
PAGEVIEWS_CACHE_PATH = RAW_LANDMARKS_DIR / "pageviews_cache.json"
SUMMARIES_CACHE_PATH = RAW_LANDMARKS_DIR / "summaries_cache.json"
WIKIDATA_OUT_PATH = RAW_LANDMARKS_DIR / "wikidata_landmarks.json"
OVERTURE_PARQUET_OUT = RAW_LANDMARKS_DIR / "overture_places.parquet"
OVERTURE_JSON_OUT = RAW_LANDMARKS_DIR / "overture_places.json"
ENRICH_META_PATH = RAW_LANDMARKS_DIR / "_enrichment_meta.json"

CITIES_INDEX_CANDIDATES = [
    ROOT_DIR / "public" / "data" / "cities_index.json",
    ROOT_DIR / "data" / "processed" / "cities_index.json",
]

WIKIDATA_SPARQL_URL = "https://query.wikidata.org/sparql"
WIKIMEDIA_USER_AGENT = "AtlasLabETL/1.0 (https://github.com/rahfernando12/AtlasLab; local-dev)"

PREFERRED_OVERTURE_RELEASE = "2026-12-16.0"
OVERTURE_S3_LIST_URL = "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/?list-type=2&prefix=release/&delimiter=/"

# Core touristic Wikidata classes (direct P31 match keeps SPARQL fast & avoids 504 timeouts)
TOURISTIC_WD_CLASSES = [
    "wd:Q33506",    # museum
    "wd:Q207694",   # art museum / gallery
    "wd:Q16560",    # palace
    "wd:Q23413",    # castle
    "wd:Q4989906",  # monument
    "wd:Q839954",   # archaeological site
    "wd:Q167346",   # botanical garden
    "wd:Q22698",    # park
    "wd:Q46169",    # national park
    "wd:Q43501",    # zoo
    "wd:Q2281788",  # public aquarium
    "wd:Q1440300",  # observation deck
    "wd:Q1116180",  # observation tower
    "wd:Q194195",   # amusement park
    "wd:Q2416723",  # theme park
    "wd:Q174782",   # square / plaza
    "wd:Q2977",     # cathedral
    "wd:Q44539",    # temple
    "wd:Q32815",    # mosque
    "wd:Q845945",   # Shinto shrine
    "wd:Q5393308",  # Buddhist temple
    "wd:Q570116",   # tourist attraction
    "wd:Q153562",   # opera house
    "wd:Q1060829",  # concert hall
    "wd:Q12280",    # bridge (landmark)
    "wd:Q12518",    # tower
    "wd:Q1107656",  # garden
]

OVERTURE_ALLOWED_TOP = {
    "cultural and historic",
    "arts and entertainment",
    "sports and recreation",
    "geographic entities",
    "attractions and activities",
    "active life",
    "arts and crafts",
}

OVERTURE_EXCLUDE_TERMS = (
    "parking",
    "office",
    "gym",
    "fitness",
    "crossfit",
    "pilates",
    "yoga studio",
    "sports club",
    "athletic club",
    "country club",
    "golf club",
    "tennis club",
    "soccer club",
    "football club",
    "bowling",
    "billiard",
    "betting",
    "lottery",
    "casino",
    "real estate",
    "convenience",
    "cemetery",
    "funeral",
    "school",
    "university",
    "college",
    "hospital",
    "clinic",
    "dentist",
    "pharmacy",
    "bank",
    "atm",
    "gas station",
    "car wash",
    "dealership",
    "insurance",
    "lawyer",
    "storage",
    "warehouse",
    "laundry",
    "salon",
    "barber",
    "veterinary",
    "apartment",
    "residential",
    "supermarket",
    "grocery",
    "escape room",
    "laser tag",
    "arcade",
    "martial arts",
    "boxing",
    "dance studio",
    "swimming school",
    "driving range",
    "stadium parking",
)

OVERTURE_PREFERRED_TERMS = (
    "museum",
    "art gallery",
    "gallery",
    "botanical",
    "garden",
    "lookout",
    "observation",
    "viewpoint",
    "landmark",
    "historic",
    "heritage",
    "monument",
    "castle",
    "palace",
    "temple",
    "shrine",
    "cathedral",
    "market",
    "bazaar",
    "theater",
    "theatre",
    "opera",
    "concert",
    "symphony",
    "spa",
    "onsen",
    "bathhouse",
    "beach",
    "zoo",
    "aquarium",
    "theme park",
    "amusement",
    "park",
    "plaza",
    "square",
    "cultural",
    "tour",
    "winery",
    "brewery",
    "island",
    "waterfront",
    "marina",
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("atlaslab.landmarks")


def make_session() -> requests.Session:
    session = requests.Session()
    retry = Retry(
        total=4,
        backoff_factor=1.5,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=["GET", "HEAD"],
    )
    adapter = HTTPAdapter(max_retries=retry, pool_connections=16, pool_maxsize=16)
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    session.headers.update(
        {
            "User-Agent": WIKIMEDIA_USER_AGENT,
            "Accept": "application/json",
        }
    )
    return session


def load_target_cities(top_n: int, all_cities: bool) -> list[dict[str, Any]]:
    idx_path = next((p for p in CITIES_INDEX_CANDIDATES if p.exists()), None)
    if not idx_path:
        raise FileNotFoundError(
            "cities_index.json not found. Run scripts/02_build_index.py first."
        )
    cities = json.loads(idx_path.read_text(encoding="utf-8"))
    cities.sort(key=lambda c: (-c.get("volume_score", 0), -c.get("total_places", 0), c.get("name", "")))
    if all_cities:
        return cities
    return cities[:top_n]


def load_json_cache(path: Path) -> dict[str, Any]:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_json_cache(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def detect_wikimedia_date_window(session: requests.Session) -> tuple[str, str]:
    """
    Determine trailing 12 complete calendar months using Wikimedia's HTTP Date header
    so local clock skew never produces empty 404 pageview queries.
    """
    ref_dt = datetime.now(timezone.utc)
    try:
        resp = session.head("https://wikimedia.org/api/rest_v1/", timeout=10)
        hdr = resp.headers.get("Date")
        if hdr:
            ref_dt = parsedate_to_datetime(hdr).astimezone(timezone.utc)
    except Exception:
        pass

    # End at last day of previous month; start 12 months before that
    year, month = ref_dt.year, ref_dt.month
    end_month = month - 1
    end_year = year
    if end_month <= 0:
        end_month = 12
        end_year -= 1

    # Start = same month one year prior? 12 inclusive months = (end_year - 1, end_month + 1)
    start_month = end_month + 1
    start_year = end_year - 1
    if start_month > 12:
        start_month = 1
        start_year += 1

    # Last day of end_month
    next_m = end_month + 1 if end_month < 12 else 1
    next_y = end_year if end_month < 12 else end_year + 1
    last_day = (datetime(next_y, next_m, 1) - datetime(end_year, end_month, 1)).days

    start_str = f"{start_year}{start_month:02d}01"
    end_str = f"{end_year}{end_month:02d}{last_day:02d}"
    log.info("Wikimedia Pageviews 12-month window: %s -> %s", start_str, end_str)
    return start_str, end_str


def parse_wkt_point(wkt: str) -> tuple[float | None, float | None]:
    m = re.match(r"Point\(\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\)", str(wkt or ""))
    if not m:
        return None, None
    return float(m.group(2)), float(m.group(1))  # lat, lon


def query_wikidata_city(
    session: requests.Session, city: dict[str, Any], force: bool = False
) -> list[dict[str, Any]]:
    slug = city["slug"]
    cache_path = WIKIDATA_CACHE_DIR / f"{slug}.json"
    if cache_path.exists() and not force:
        try:
            return json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:
            pass

    lat = float(city["lat"])
    lon = float(city["lon"])
    classes_in = ", ".join(TOURISTIC_WD_CLASSES)

    def build_sparql(radius_km: int, min_sitelinks: int) -> str:
        return f"""
SELECT ?item ?itemLabel ?itemDescription ?clsLabel ?coord ?enTitle ?website ?sl WHERE {{
  {{
    SELECT DISTINCT ?item ?cls ?coord ?enTitle ?sl WHERE {{
      SERVICE wikibase:around {{
        ?item wdt:P625 ?coord .
        bd:serviceParam wikibase:center "Point({lon:.5f} {lat:.5f})"^^geo:wktLiteral .
        bd:serviceParam wikibase:radius "{radius_km}" .
      }}
      ?item wdt:P31 ?cls .
      FILTER(?cls IN ({classes_in}))
      ?item wikibase:sitelinks ?sl .
      FILTER(?sl >= {min_sitelinks})
      ?article schema:about ?item ;
               schema:isPartOf <https://en.wikipedia.org/> ;
               schema:name ?enTitle .
    }}
    LIMIT 180
  }}
  OPTIONAL {{ ?item wdt:P856 ?website . }}
  SERVICE wikibase:label {{ bd:serviceParam wikibase:language "en". }}
}}
""".strip()

    rows: list[dict[str, Any]] = []
    # Fast FILTER(?cls IN ...) strategy: 25 km first (sitelinks >= 10), fallback to 25 km (sl >= 4) or 15 km if needed
    strategies = [(25, 10), (18, 12), (12, 15)]
    for attempt, (radius_km, min_sl) in enumerate(strategies):
        try:
            resp = requests.get(
                WIKIDATA_SPARQL_URL,
                params={"query": build_sparql(radius_km, min_sl), "format": "json"},
                headers={"Accept": "application/sparql-results+json", "User-Agent": WIKIMEDIA_USER_AGENT},
                timeout=28,
            )
            if resp.status_code in (429, 503, 504):
                wait_s = 2.0 * (attempt + 1)
                log.warning("Wikidata HTTP %s for %s (r=%dkm); retrying tighter in %.1fs", resp.status_code, slug, radius_km, wait_s)
                time.sleep(wait_s)
                continue
            resp.raise_for_status()
            bindings = resp.json().get("results", {}).get("bindings", [])

            # Deduplicate by QID within the city response
            by_qid: dict[str, dict[str, Any]] = {}
            for b in bindings:
                uri = b.get("item", {}).get("value", "")
                qid = uri.rsplit("/", 1)[-1] if uri else ""
                en_title = b.get("enTitle", {}).get("value", "").strip()
                label = b.get("itemLabel", {}).get("value", "").strip() or en_title
                if not qid or not en_title or (label.startswith("Q") and label[1:].isdigit()):
                    continue
                la, lo = parse_wkt_point(b.get("coord", {}).get("value", ""))
                if la is None or lo is None:
                    continue
                if qid not in by_qid:
                    by_qid[qid] = {
                        "qid": qid,
                        "name": label,
                        "en_title": en_title,
                        "description": b.get("itemDescription", {}).get("value", "").strip(),
                        "type_label": b.get("clsLabel", {}).get("value", "Landmark").strip().title(),
                        "lat": round(la, 6),
                        "lon": round(lo, 6),
                        "website": b.get("website", {}).get("value", "").strip(),
                    }
            rows = list(by_qid.values())
            break
        except Exception as exc:
            wait_s = 1.5 * (attempt + 1)
            log.warning("Wikidata query failed for %s (r=%dkm, attempt %d): %s", slug, radius_km, attempt + 1, exc)
            time.sleep(wait_s)

    WIKIDATA_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    time.sleep(0.85)  # Polite rate limit for Wikidata SPARQL
    return rows


def fetch_article_pageviews(
    session: requests.Session, title: str, start_ymd: str, end_ymd: str
) -> int:
    encoded = urllib.parse.quote(title.replace(" ", "_"), safe="")
    url = (
        f"https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/"
        f"en.wikipedia/all-access/user/{encoded}/monthly/{start_ymd}/{end_ymd}"
    )
    for attempt in range(3):
        try:
            resp = session.get(url, timeout=15)
            if resp.status_code == 404:
                return 0
            if resp.status_code == 429:
                time.sleep(1.5 * (attempt + 1))
                continue
            if not resp.ok:
                return 0
            items = resp.json().get("items", [])
            return int(sum(int(it.get("views", 0)) for it in items))
        except Exception:
            time.sleep(0.8 * (attempt + 1))
    return 0


def fetch_wikipedia_summary(session: requests.Session, title: str) -> str:
    encoded = urllib.parse.quote(title.replace(" ", "_"), safe="")
    url = f"https://en.wikipedia.org/api/rest_v1/page/summary/{encoded}"
    try:
        resp = session.get(url, timeout=12)
        if not resp.ok:
            return ""
        extract = str(resp.json().get("extract") or "").strip()
        if not extract:
            return ""
        # Keep first 1-2 concise sentences
        sentences = re.split(r"(?<=[.!?])\s+", extract)
        summary = " ".join(sentences[:2]).strip()
        if len(summary) > 240:
            summary = summary[:237].rsplit(" ", 1)[0].rstrip(".,;:") + "…"
        return summary
    except Exception:
        return ""


def run_wikidata_enrichment(
    session: requests.Session, cities: list[dict[str, Any]], force: bool = False
) -> dict[str, Any]:
    log.info("=== Source A: Wikidata + Wikimedia Pageviews (%d cities) ===", len(cities))
    start_ymd, end_ymd = detect_wikimedia_date_window(session)
    pv_cache = load_json_cache(PAGEVIEWS_CACHE_PATH)
    sum_cache = load_json_cache(SUMMARIES_CACHE_PATH)

    raw_by_city: dict[str, list[dict[str, Any]]] = {}
    unique_titles: set[str] = set()

    for city in tqdm(cities, desc="Wikidata SPARQL", unit="city"):
        items = query_wikidata_city(session, city, force=force)
        raw_by_city[city["slug"]] = items
        for it in items:
            unique_titles.add(it["en_title"])

    # Fetch missing pageviews in parallel (polite 6 workers)
    missing_pv = [t for t in unique_titles if t not in pv_cache or force]
    log.info(
        "Pageviews lookup: %d total titles (%d cached, %d to fetch)",
        len(unique_titles),
        len(unique_titles) - len(missing_pv),
        len(missing_pv),
    )

    if missing_pv:
        fetched = 0
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {
                pool.submit(fetch_article_pageviews, session, t, start_ymd, end_ymd): t
                for t in missing_pv
            }
            for fut in tqdm(as_completed(futs), total=len(futs), desc="Wikimedia Pageviews", unit="art"):
                title = futs[fut]
                try:
                    views = fut.result()
                except Exception:
                    views = 0
                pv_cache[title] = views
                fetched += 1
                if fetched % 250 == 0:
                    save_json_cache(PAGEVIEWS_CACHE_PATH, pv_cache)
        save_json_cache(PAGEVIEWS_CACHE_PATH, pv_cache)

    # Filter (>= 5,000 views) & assign prestige tiers per city
    enriched_records: list[dict[str, Any]] = []
    titles_needing_summary: set[str] = set()

    for city in cities:
        slug = city["slug"]
        candidates = []
        for it in raw_by_city.get(slug, []):
            views = int(pv_cache.get(it["en_title"], 0) or 0)
            if views < 5000:
                continue
            candidates.append({**it, "annual_views": views})

        if not candidates:
            continue

        candidates.sort(key=lambda x: -x["annual_views"])
        # Top 8% threshold in this city (minimum 1 if >= 50k)
        top_8_idx = max(0, int(math.ceil(len(candidates) * 0.08)) - 1)
        top_8_threshold = candidates[top_8_idx]["annual_views"]

        # Cap to top 65 highest-signal landmarks per city
        for it in candidates[:65]:
            views = it["annual_views"]
            if views >= 250_000 or (views >= top_8_threshold and views >= 50_000):
                tier, label = "iconic_landmark", "Iconic Landmark"
            elif views >= 40_000:
                tier, label = "top_attraction", "Top Attraction"
            else:
                tier, label = "notable_sight", "Notable Sight"

            desc = it.get("description", "")
            if len(desc) < 48 and it["en_title"] not in sum_cache:
                titles_needing_summary.add(it["en_title"])

            wiki_url = f"https://en.wikipedia.org/wiki/{urllib.parse.quote(it['en_title'].replace(' ', '_'))}"
            enriched_records.append(
                {
                    "qid": it["qid"],
                    "name": it["name"],
                    "en_title": it["en_title"],
                    "city_slug": slug,
                    "city": city["name"],
                    "country": city["country"],
                    "guide_tier": tier,
                    "guide_label": label,
                    "type_label": it.get("type_label") or "Landmark",
                    "annual_views": views,
                    "lat": it["lat"],
                    "lon": it["lon"],
                    "description": desc,
                    "url": it.get("website") or wiki_url,
                    "wiki_url": wiki_url,
                }
            )

    # Fetch concise Wikipedia REST summaries where missing/short
    if titles_needing_summary:
        log.info("Fetching Wikipedia REST summaries for %d landmarks...", len(titles_needing_summary))
        fetched = 0
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {
                pool.submit(fetch_wikipedia_summary, session, t): t
                for t in titles_needing_summary
            }
            for fut in tqdm(as_completed(futs), total=len(futs), desc="Wikipedia Summaries", unit="art"):
                title = futs[fut]
                try:
                    sum_cache[title] = fut.result()
                except Exception:
                    sum_cache[title] = ""
                fetched += 1
                if fetched % 200 == 0:
                    save_json_cache(SUMMARIES_CACHE_PATH, sum_cache)
        save_json_cache(SUMMARIES_CACHE_PATH, sum_cache)

    # Attach best summary
    for rec in enriched_records:
        wp_sum = sum_cache.get(rec["en_title"], "")
        if wp_sum:
            rec["summary"] = wp_sum
        elif rec["description"]:
            rec["summary"] = rec["description"]
        else:
            rec["summary"] = f"{rec['guide_label']} ({rec['type_label']}) in {rec['city']}."

    RAW_LANDMARKS_DIR.mkdir(parents=True, exist_ok=True)
    WIKIDATA_OUT_PATH.write_text(
        json.dumps(enriched_records, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    log.info("Saved %s (%d enriched landmarks)", WIKIDATA_OUT_PATH.name, len(enriched_records))
    return {
        "source": "wikidata",
        "cities_queried": len(cities),
        "records": len(enriched_records),
        "window": f"{start_ymd}..{end_ymd}",
        "status": "ok",
    }


def resolve_overture_release(session: requests.Session) -> str:
    """
    Check if PREFERRED_OVERTURE_RELEASE exists on AWS S3; otherwise inspect the
    public S3 release prefix listing and return the latest accessible release.
    """
    try:
        resp = session.get(OVERTURE_S3_LIST_URL, timeout=20)
        if resp.ok:
            root = ET.fromstring(resp.text)
            ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
            releases: list[str] = []
            for cp in root.findall("s3:CommonPrefixes", ns):
                pref = cp.findtext("s3:Prefix", default="", namespaces=ns)
                m = re.match(r"release/(\d{4}-\d{2}-\d{2}\.\d+)/$", pref)
                if m:
                    releases.append(m.group(1))
            if PREFERRED_OVERTURE_RELEASE in releases:
                return PREFERRED_OVERTURE_RELEASE
            if releases:
                releases.sort()
                latest = releases[-1]
                log.info(
                    "Overture release %s not found; falling back to latest live S3 release: %s",
                    PREFERRED_OVERTURE_RELEASE,
                    latest,
                )
                return latest
    except Exception as exc:
        log.warning("Could not list Overture S3 releases (%s); trying preferred.", exc)
    return PREFERRED_OVERTURE_RELEASE


def is_curated_overture_activity(primary: str, basic_cat: str, name: str, hierarchy: list[str]) -> bool:
    blob = f"{primary} {basic_cat} {name} {' '.join(hierarchy)}".lower()
    for bad in OVERTURE_EXCLUDE_TERMS:
        if bad in blob:
            return False
    # Accept if top-level is clearly cultural/arts/geographic, OR if it matches preferred experiential terms
    top = (hierarchy[0] if hierarchy else "").lower().replace("_", " ")
    if top in ("cultural and historic", "arts and entertainment", "geographic entities"):
        return True
    return any(good in blob for good in OVERTURE_PREFERRED_TERMS)


def format_overture_type(primary: str, basic_cat: str) -> str:
    raw = primary or basic_cat or "Curated Activity"
    return raw.replace("_", " ").strip().title()


def run_overture_enrichment(
    session: requests.Session, cities: list[dict[str, Any]], force: bool = False
) -> dict[str, Any]:
    log.info("=== Source B: Overture Maps Places via DuckDB (%d cities) ===", len(cities))
    if OVERTURE_JSON_OUT.exists() and not force:
        try:
            existing = json.loads(OVERTURE_JSON_OUT.read_text(encoding="utf-8"))
            existing_cities = {r.get("city_slug") for r in existing}
            needed_cities = {c["slug"] for c in cities}
            if needed_cities.issubset(existing_cities) and len(existing) > 0:
                log.info("Using cached %s (%d records covering all %d cities)", OVERTURE_JSON_OUT.name, len(existing), len(cities))
                return {
                    "source": "overture",
                    "cities_queried": len(cities),
                    "records": len(existing),
                    "release": "cached",
                    "status": "ok (cached)",
                }
        except Exception:
            pass

    release = resolve_overture_release(session)
    s3_path = f"s3://overturemaps-us-west-2/release/{release}/theme=places/type=place/*.parquet"
    log.info("Connecting DuckDB to %s", s3_path)

    con = duckdb.connect(database=":memory:")
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute("INSTALL httpfs; LOAD httpfs;")
        con.execute("SET s3_region='us-west-2';")
        con.execute("SET s3_use_ssl=true;")

        # Inspect schema to confirm v2 taxonomy columns
        desc_rows = con.execute(f"DESCRIBE SELECT * FROM read_parquet('{s3_path}') LIMIT 1").fetchall()
        col_names = {r[0] for r in desc_rows}
        has_taxonomy = "taxonomy" in col_names
        has_basic_cat = "basic_category" in col_names
        log.info("Overture schema columns detected: taxonomy=%s, basic_category=%s", has_taxonomy, has_basic_cat)
        if not has_taxonomy:
            raise RuntimeError(f"Expected Overture v2 'taxonomy' struct, got columns: {sorted(col_names)}")

        # Build explicit bounding-box OR clauses (~20 km radius around each city)
        # Batch in chunks of 15 cities so Parquet row-group pushdown stays ultra-fast
        all_rows: list[dict[str, Any]] = []
        batch_size = 15

        for start in range(0, len(cities), batch_size):
            batch = cities[start : start + batch_size]
            bbox_clauses = []
            city_boxes = []
            for c in batch:
                la = float(c["lat"])
                lo = float(c["lon"])
                dlat = 20.0 / 111.0
                dlon = 20.0 / max(20.0, 111.0 * math.cos(math.radians(la)))
                xmin, xmax = lo - dlon, lo + dlon
                ymin, ymax = la - dlat, la + dlat
                city_boxes.append((c, xmin, xmax, ymin, ymax))
                bbox_clauses.append(
                    f"(bbox.xmin <= {xmax:.5f} AND bbox.xmax >= {xmin:.5f} "
                    f"AND bbox.ymin <= {ymax:.5f} AND bbox.ymax >= {ymin:.5f})"
                )

            where_boxes = " OR ".join(bbox_clauses)
            basic_expr = "basic_category" if has_basic_cat else "CAST(NULL AS VARCHAR)"

            sql = f"""
            SELECT
                id,
                names.primary AS name,
                taxonomy.primary AS tax_primary,
                taxonomy.hierarchy AS tax_hierarchy,
                {basic_expr} AS basic_category,
                confidence,
                websites[1] AS website,
                addresses[1].freeform AS addr_freeform,
                ST_Y(geometry) AS lat,
                ST_X(geometry) AS lon
            FROM read_parquet('{s3_path}')
            WHERE ({where_boxes})
              AND confidence >= 0.85
              AND (operating_status = 'open' OR operating_status IS NULL)
              AND names.primary IS NOT NULL
              AND taxonomy.hierarchy IS NOT NULL
              AND len(taxonomy.hierarchy) >= 1
              AND lower(replace(taxonomy.hierarchy[1], '_', ' ')) IN (
                  'cultural and historic',
                  'arts and entertainment',
                  'sports and recreation',
                  'geographic entities',
                  'attractions and activities'
              )
            """
            log.info("Querying Overture batch %d-%d of %d cities...", start + 1, min(start + batch_size, len(cities)), len(cities))
            fetched = con.execute(sql).fetchall()
            log.info("Batch returned %d raw candidate venues", len(fetched))

            # Assign each candidate to its matching city box & keep top 45 per city
            per_city: dict[str, list[dict[str, Any]]] = {c["slug"]: [] for c in batch}
            for row in fetched:
                oid, name, tax_primary, tax_hier, basic_cat, conf, website, addr, la, lo = row
                if not name or la is None or lo is None:
                    continue
                hier_list = [str(x) for x in (tax_hier or []) if x]
                if not is_curated_overture_activity(str(tax_primary or ""), str(basic_cat or ""), str(name), hier_list):
                    continue

                # Match to nearest city box containing (lo, la)
                best_city = None
                best_d2 = 999.0
                for c, xmin, xmax, ymin, ymax in city_boxes:
                    if xmin <= lo <= xmax and ymin <= la <= ymax:
                        d2 = (la - c["lat"]) ** 2 + (lo - c["lon"]) ** 2
                        if d2 < best_d2:
                            best_d2 = d2
                            best_city = c
                if not best_city:
                    continue

                type_str = format_overture_type(str(tax_primary or ""), str(basic_cat or ""))
                blob_pref = f"{tax_primary} {basic_cat} {name}".lower()
                pref_bonus = 0.04 if any(t in blob_pref for t in OVERTURE_PREFERRED_TERMS) else 0.0
                web_bonus = 0.02 if website else 0.0

                per_city[best_city["slug"]].append(
                    {
                        "overture_id": str(oid),
                        "name": str(name).strip(),
                        "city_slug": best_city["slug"],
                        "city": best_city["name"],
                        "country": best_city["country"],
                        "guide_tier": "curated_activity",
                        "guide_label": "Curated Activity",
                        "type_label": type_str,
                        "hierarchy": hier_list,
                        "confidence": round(float(conf), 4),
                        "_rank_score": float(conf) + pref_bonus + web_bonus,
                        "lat": round(float(la), 6),
                        "lon": round(float(lo), 6),
                        "address": str(addr).strip() if addr else f"{best_city['name']}, {best_city['country']}",
                        "summary": f"High-confidence {type_str} experience in {best_city['name']} (Overture Maps, {int(round(float(conf)*100))}% confidence).",
                        "url": str(website).strip() if website else "",
                    }
                )

            for slug, items in per_city.items():
                # Deduplicate exact names within city & keep top 45 highest-ranked
                items.sort(key=lambda x: (-x["_rank_score"], -x["confidence"], x["name"]))
                seen_names: set[str] = set()
                kept = []
                for it in items:
                    nk = re.sub(r"[^a-z0-9]+", "", it["name"].lower())
                    if not nk or nk in seen_names:
                        continue
                    seen_names.add(nk)
                    it.pop("_rank_score", None)
                    kept.append(it)
                    if len(kept) >= 45:
                        break
                all_rows.extend(kept)

        RAW_LANDMARKS_DIR.mkdir(parents=True, exist_ok=True)
        OVERTURE_JSON_OUT.write_text(
            json.dumps(all_rows, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        # Also persist as Parquet
        if all_rows:
            con.execute(
                f"COPY (SELECT * FROM read_json_auto('{OVERTURE_JSON_OUT.as_posix()}')) TO '{OVERTURE_PARQUET_OUT.as_posix()}' (FORMAT PARQUET)"
            )

        log.info("Saved %s & %s (%d curated Overture activities)", OVERTURE_PARQUET_OUT.name, OVERTURE_JSON_OUT.name, len(all_rows))
        return {
            "source": "overture",
            "cities_queried": len(cities),
            "records": len(all_rows),
            "release": release,
            "status": "ok",
        }
    except Exception as exc:
        log.error("Overture DuckDB enrichment error: %s", exc)
        return {
            "source": "overture",
            "cities_queried": len(cities),
            "records": 0,
            "release": release,
            "status": f"warning: {exc}",
        }
    finally:
        con.close()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Enrich AtlasLab cities with Wikidata landmarks + Wikimedia Pageviews and Overture Maps activities."
    )
    parser.add_argument(
        "--top-n",
        type=int,
        default=30,
        help="Enrich the top N cities by existing volume_score (default: 30).",
    )
    parser.add_argument(
        "--all-cities",
        action="store_true",
        help="Enrich ALL indexed cities (overrides --top-n).",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Bypass local disk caches and re-fetch.",
    )
    parser.add_argument(
        "--skip-overture",
        action="store_true",
        help="Skip Overture Maps DuckDB query.",
    )
    parser.add_argument(
        "--skip-wikidata",
        action="store_true",
        help="Skip Wikidata + Pageviews query.",
    )
    args = parser.parse_args()

    cities = load_target_cities(args.top_n, args.all_cities)
    log.info("Target cities selected: %d (all_cities=%s)", len(cities), args.all_cities)

    session = make_session()
    results = []
    if not args.skip_wikidata:
        results.append(run_wikidata_enrichment(session, cities, force=args.force))
    if not args.skip_overture:
        results.append(run_overture_enrichment(session, cities, force=args.force))

    meta = {
        "enriched_at": datetime.now(timezone.utc).isoformat(),
        "target_cities": len(cities),
        "all_cities": args.all_cities,
        "results": results,
    }
    RAW_LANDMARKS_DIR.mkdir(parents=True, exist_ok=True)
    ENRICH_META_PATH.write_text(json.dumps(meta, indent=2), encoding="utf-8")

    print("\n" + "=" * 84)
    print(f"{'ENRICHMENT SOURCE':<28} {'CITIES':>8} {'RECORDS':>10}  {'STATUS'}")
    print("-" * 84)
    for r in results:
        print(f"{r['source']:<28} {r['cities_queried']:>8} {r['records']:>10,}  {r['status']}")
    print("=" * 84 + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

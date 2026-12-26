#!/usr/bin/env python3
"""
Step 2: Stays Expansion Pipeline (Boutique Hotels, Budget Gems & Staged Hostels).

Sources:
  1. Overture Maps Lodging via DuckDB (direct S3 GeoParquet, v2 taxonomy schema)
  2. Wikivoyage Sleep Price-Tier Extraction (Budget / Mid-range / Splurge via MediaWiki API)
  3. OpenStreetMap Curated Hostels via Overpass API (Staged only, requiring website + HOSCAR cross-tag)
  4. Optional Nuitée Connect (LiteAPI) Sandbox Hook (auto-enabled if NUITEE_API_KEY is in .env)

CLI:
  python scripts/01c_fetch_stays.py --top-n 30
  python scripts/01c_fetch_stays.py --all-cities
  python scripts/01c_fetch_stays.py --top-n 30 --use-nuitee
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import duckdb
import requests
from requests.adapters import HTTPAdapter
from tqdm import tqdm
from urllib3.util.retry import Retry

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / "config" / "stay_curations.json"
ENV_PATH = ROOT_DIR / ".env"

RAW_STAYS_DIR = ROOT_DIR / "data" / "raw" / "stays"
WV_SLEEP_CACHE_DIR = RAW_STAYS_DIR / "wikivoyage_sleep"
OSM_HOSTELS_CACHE_DIR = RAW_STAYS_DIR / "osm_hostels"
NUITEE_CACHE_DIR = RAW_STAYS_DIR / "nuitee"

OVERTURE_STAYS_PARQUET = RAW_STAYS_DIR / "overture_stays.parquet"
OVERTURE_STAYS_JSON = RAW_STAYS_DIR / "overture_stays.json"
WV_STAYS_JSON = RAW_STAYS_DIR / "wikivoyage_stays.json"
OSM_HOSTELS_JSON = RAW_STAYS_DIR / "osm_hostels.json"
NUITEE_STAYS_JSON = RAW_STAYS_DIR / "nuitee_stays.json"
STAYS_META_PATH = RAW_STAYS_DIR / "_stays_meta.json"

CITIES_INDEX_CANDIDATES = [
    ROOT_DIR / "public" / "data" / "cities_index.json",
    ROOT_DIR / "data" / "processed" / "cities_index.json",
]

USER_AGENT = "AtlasLabETL/1.1 (https://github.com/rahfernando12/AtlasLab; local-dev)"
PREFERRED_OVERTURE_RELEASE = "2026-12-16.0"
OVERTURE_S3_LIST_URL = (
    "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/?list-type=2&prefix=release/&delimiter=/"
)
OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
WIKIVOYAGE_API_URL = "https://en.wikivoyage.org/w/api.php"
NUITEE_HOTELS_URL = "https://api.liteapi.travel/v3.0/data/hotels"

OVERTURE_EXCLUDE_WORDS = (
    "parking",
    "property management",
    "real estate",
    "realty",
    "office",
    "extended stay",
    "extended-stay",
    "corporate housing",
    "serviced apartment",
    "apartments for rent",
    "storage",
    "laundry",
    "super 8",
    "motel 6",
    "econo lodge",
    "red roof",
    "days inn",
    "travelodge",
    "knights inn",
    "love hotel",
    "hourly",
)

COUNTRY_TO_ISO2 = {
    "japan": "JP",
    "france": "FR",
    "united kingdom": "GB",
    "uk": "GB",
    "singapore": "SG",
    "usa": "US",
    "united states": "US",
    "hong kong": "HK",
    "thailand": "TH",
    "south korea": "KR",
    "taiwan": "TW",
    "spain": "ES",
    "italy": "IT",
    "germany": "DE",
    "switzerland": "CH",
    "netherlands": "NL",
    "belgium": "BE",
    "portugal": "PT",
    "austria": "AT",
    "denmark": "DK",
    "sweden": "SE",
    "norway": "NO",
    "ireland": "IE",
    "greece": "GR",
    "turkey": "TR",
    "united arab emirates": "AE",
    "china": "CN",
    "china mainland": "CN",
    "macau": "MO",
    "vietnam": "VN",
    "malaysia": "MY",
    "canada": "CA",
    "mexico": "MX",
    "brazil": "BR",
    "argentina": "AR",
    "australia": "AU",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("atlaslab.stays")


def make_session() -> requests.Session:
    session = requests.Session()
    retry = Retry(
        total=3,
        backoff_factor=1.3,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=["GET", "POST"],
    )
    adapter = HTTPAdapter(max_retries=retry)
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    session.headers.update({"User-Agent": USER_AGENT, "Accept": "application/json"})
    return session


def load_dotenv_key(key_name: str) -> str:
    env_val = os.environ.get(key_name, "").strip()
    if env_val:
        return env_val
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == key_name:
                return v.strip().strip('"').strip("'")
    return ""


def load_curations() -> dict[str, list[str]]:
    if not CONFIG_PATH.exists():
        return {"affordable_design_brands": [], "boutique_collection_signals": [], "hoscar_seed_winners": []}
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def load_target_cities(top_n: int, all_cities: bool) -> list[dict[str, Any]]:
    idx_path = next((p for p in CITIES_INDEX_CANDIDATES if p.exists()), None)
    if not idx_path:
        raise FileNotFoundError("cities_index.json not found. Run scripts/02_build_index.py first.")
    cities = json.loads(idx_path.read_text(encoding="utf-8"))
    cities.sort(key=lambda c: (-c.get("volume_score", 0), -c.get("total_places", 0), c.get("name", "")))
    return cities if all_cities else cities[:top_n]


def matches_any_keyword(text: str, keywords: list[str]) -> str | None:
    tl = text.lower()
    for kw in keywords:
        if kw and kw.lower() in tl:
            return kw
    return None


def resolve_overture_release(session: requests.Session) -> str:
    try:
        resp = session.get(OVERTURE_S3_LIST_URL, timeout=15)
        if resp.ok:
            root = ET.fromstring(resp.text)
            ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
            releases = []
            for cp in root.findall("s3:CommonPrefixes", ns):
                pref = cp.findtext("s3:Prefix", default="", namespaces=ns)
                m = re.match(r"release/(\d{4}-\d{2}-\d{2}\.\d+)/$", pref)
                if m:
                    releases.append(m.group(1))
            if PREFERRED_OVERTURE_RELEASE in releases:
                return PREFERRED_OVERTURE_RELEASE
            if releases:
                releases.sort()
                return releases[-1]
    except Exception as exc:
        log.warning("Overture release discovery note: %s", exc)
    return PREFERRED_OVERTURE_RELEASE


# =============================================================================
# SOURCE 1: OVERTURE MAPS LODGING VIA DUCKDB
# =============================================================================
def run_overture_stays(
    session: requests.Session,
    cities: list[dict[str, Any]],
    curations: dict[str, list[str]],
    force: bool = False,
) -> dict[str, Any]:
    log.info("=== Source 1: Overture Maps Lodging via DuckDB (%d cities) ===", len(cities))
    if OVERTURE_STAYS_JSON.exists() and not force:
        try:
            existing = json.loads(OVERTURE_STAYS_JSON.read_text(encoding="utf-8"))
            existing_cities = {r.get("city_slug") for r in existing}
            if {c["slug"] for c in cities}.issubset(existing_cities) and existing:
                log.info("Using cached %s (%d records)", OVERTURE_STAYS_JSON.name, len(existing))
                return {"source": "overture_stays", "cities": len(cities), "records": len(existing), "status": "ok (cached)"}
        except Exception:
            pass

    release = resolve_overture_release(session)
    s3_path = f"s3://overturemaps-us-west-2/release/{release}/theme=places/type=place/*.parquet"
    log.info("Connecting DuckDB to %s", s3_path)

    affordable_brands = curations.get("affordable_design_brands", [])
    boutique_signals = curations.get("boutique_collection_signals", [])
    hoscar_winners = curations.get("hoscar_seed_winners", [])

    con = duckdb.connect(database=":memory:")
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
        con.execute("INSTALL httpfs; LOAD httpfs;")
        con.execute("SET s3_region='us-west-2';")
        con.execute("SET s3_use_ssl=true;")

        desc_rows = con.execute(f"DESCRIBE SELECT * FROM read_parquet('{s3_path}') LIMIT 1").fetchall()
        col_names = {r[0] for r in desc_rows}
        has_basic = "basic_category" in col_names
        if "taxonomy" not in col_names:
            raise RuntimeError("Expected Overture v2 'taxonomy' struct")

        all_records: list[dict[str, Any]] = []
        batch_size = 15

        for start in range(0, len(cities), batch_size):
            batch = cities[start : start + batch_size]
            bbox_clauses = []
            city_boxes = []
            for c in batch:
                la, lo = float(c["lat"]), float(c["lon"])
                dlat = 20.0 / 111.0
                dlon = 20.0 / max(20.0, 111.0 * math.cos(math.radians(la)))
                xmin, xmax, ymin, ymax = lo - dlon, lo + dlon, la - dlat, la + dlat
                city_boxes.append((c, xmin, xmax, ymin, ymax))
                bbox_clauses.append(
                    f"(bbox.xmin <= {xmax:.5f} AND bbox.xmax >= {xmin:.5f} "
                    f"AND bbox.ymin <= {ymax:.5f} AND bbox.ymax >= {ymin:.5f})"
                )

            where_boxes = " OR ".join(bbox_clauses)
            basic_expr = "basic_category" if has_basic else "CAST(NULL AS VARCHAR)"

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
              AND (
                  lower(coalesce(taxonomy.primary, '')) IN (
                      'hotel', 'boutique_hotel', 'resort', 'bed_and_breakfast',
                      'inn', 'hostel', 'capsule_hotel', 'ryokan', 'guest_house',
                      'luxury_hotel', 'motel', 'lodge'
                  )
                  OR lower(coalesce({basic_expr}, '')) IN (
                      'hotel', 'boutique_hotel', 'resort', 'bed_and_breakfast',
                      'inn', 'hostel', 'capsule_hotel', 'ryokan', 'guest_house'
                  )
              )
            """
            log.info("Querying Overture lodging batch %d-%d of %d cities...", start + 1, min(start + batch_size, len(cities)), len(cities))
            fetched = con.execute(sql).fetchall()
            log.info("Batch returned %d raw lodging candidates", len(fetched))

            hotels_per_city: dict[str, list[dict[str, Any]]] = {c["slug"]: [] for c in batch}
            hostels_per_city: dict[str, list[dict[str, Any]]] = {c["slug"]: [] for c in batch}

            for row in fetched:
                oid, name, tax_primary, tax_hier, basic_cat, conf, website, addr, la, lo = row
                if not name or la is None or lo is None:
                    continue
                name_str = str(name).strip()
                tp = str(tax_primary or "").strip().lower()
                bc = str(basic_cat or "").strip().lower()
                web = str(website).strip() if website else ""
                blob = f"{name_str} {tp} {bc}".lower()

                if any(bad in blob for bad in OVERTURE_EXCLUDE_WORDS):
                    continue
                # Exclude generic motels without websites
                if (tp == "motel" or "motel" in name_str.lower()) and not web and "motel one" not in name_str.lower():
                    continue

                # Match to nearest containing city box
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

                is_hostel = (
                    tp in ("hostel", "capsule_hotel")
                    or bc in ("hostel", "capsule_hotel")
                    or "hostel" in name_str.lower()
                    or "capsule" in name_str.lower()
                    or "backpacker" in name_str.lower()
                )

                if is_hostel:
                    hoscar_hit = matches_any_keyword(name_str, hoscar_winners)
                    g_tier = "hoscar_award" if hoscar_hit else "hostel_pick"
                    g_label = "HOSCAR Winner" if hoscar_hit else "Curated Hostel"
                    type_lbl = "Capsule Hotel" if "capsule" in blob else "Boutique Hostel" if hoscar_hit else "Hostel"
                    hostels_per_city[best_city["slug"]].append(
                        {
                            "overture_id": str(oid),
                            "name": name_str,
                            "city_slug": best_city["slug"],
                            "city": best_city["name"],
                            "country": best_city["country"],
                            "stay_segment": "hostel",
                            "visibility": "staged",
                            "guide_tier": g_tier,
                            "guide_label": g_label,
                            "badges": [g_label],
                            "price_tier": 1,
                            "price_label": "$",
                            "est_cost_usd": 45,
                            "cuisine_or_type": type_lbl,
                            "confidence": round(float(conf), 4),
                            "_rank": float(conf) + (0.08 if hoscar_hit else 0.0) + (0.04 if web else 0.0),
                            "lat": round(float(la), 6),
                            "lon": round(float(lo), 6),
                            "address": str(addr).strip() if addr else f"{best_city['name']}, {best_city['country']}",
                            "summary": f"{g_label} ({type_lbl}) in {best_city['name']} sourced via Overture Maps.",
                            "url": web,
                            "source": "overture",
                        }
                    )
                    continue

                # Classify published hotels: Boutique vs Budget Gem
                design_brand_hit = matches_any_keyword(name_str, affordable_brands)
                boutique_hit = matches_any_keyword(name_str, boutique_signals)

                if tp in ("boutique_hotel", "ryokan") or boutique_hit:
                    seg = "boutique_design"
                    g_tier = "boutique_collection"
                    g_label = "Boutique Collection"
                    p_tier, p_label, cost = 3, "$$$", 295
                    type_lbl = "Traditional Ryokan" if tp == "ryokan" or "ryokan" in name_str.lower() else "Independent Boutique Hotel"
                    badges = ["Boutique Collection", "Design Stay"] if boutique_hit or tp == "boutique_hotel" else ["Boutique Collection"]
                    bonus = 0.06
                elif design_brand_hit:
                    seg = "budget_gem"
                    g_tier = "budget_gem"
                    g_label = "Budget Gem"
                    p_tier, p_label, cost = 2, "$$", 165
                    type_lbl = f"Design Budget Hotel · {design_brand_hit.strip()}"
                    badges = ["Budget Gem", "Design Stay"]
                    bonus = 0.08
                elif tp in ("bed_and_breakfast", "inn", "guest_house"):
                    if not web:
                        continue
                    seg = "budget_gem"
                    g_tier = "budget_gem"
                    g_label = "Budget Gem"
                    p_tier, p_label, cost = 1, "$", 105
                    type_lbl = tp.replace("_", " ").title()
                    badges = ["Budget Gem"]
                    bonus = 0.03
                else:
                    # General hotel/resort: require website to stay curated & high-signal
                    if not web:
                        continue
                    if tp in ("resort", "luxury_hotel") or "palace" in name_str.lower() or "grand " in name_str.lower():
                        seg = "boutique_design"
                        g_tier = "boutique_collection"
                        g_label = "Boutique Collection"
                        p_tier, p_label, cost = 3, "$$$", 310
                        type_lbl = "Boutique Resort" if tp == "resort" else "Boutique Hotel"
                        badges = ["Boutique Collection"]
                        bonus = 0.02
                    else:
                        seg = "budget_gem"
                        g_tier = "budget_gem"
                        g_label = "Budget Gem"
                        p_tier, p_label, cost = 2, "$$", 175
                        type_lbl = "Smart Value Hotel"
                        badges = ["Budget Gem"]
                        bonus = 0.0

                hotels_per_city[best_city["slug"]].append(
                    {
                        "overture_id": str(oid),
                        "name": name_str,
                        "city_slug": best_city["slug"],
                        "city": best_city["name"],
                        "country": best_city["country"],
                        "stay_segment": seg,
                        "visibility": "published",
                        "guide_tier": g_tier,
                        "guide_label": g_label,
                        "badges": badges,
                        "price_tier": p_tier,
                        "price_label": p_label,
                        "est_cost_usd": cost,
                        "cuisine_or_type": type_lbl,
                        "confidence": round(float(conf), 4),
                        "_rank": float(conf) + bonus + (0.03 if web else 0.0),
                        "lat": round(float(la), 6),
                        "lon": round(float(lo), 6),
                        "address": str(addr).strip() if addr else f"{best_city['name']}, {best_city['country']}",
                        "summary": f"High-confidence {type_lbl} in {best_city['name']} ({int(round(float(conf)*100))}% Overture confidence).",
                        "url": web,
                        "source": "overture",
                    }
                )

            # Cap to top 50 hotels + top 25 hostels per city
            for slug in [c["slug"] for c in batch]:
                for pool, cap in ((hotels_per_city[slug], 50), (hostels_per_city[slug], 25)):
                    pool.sort(key=lambda x: (-x["_rank"], -x["confidence"], x["name"]))
                    seen_names: set[str] = set()
                    kept = 0
                    for it in pool:
                        nk = re.sub(r"[^a-z0-9]+", "", it["name"].lower())
                        if not nk or nk in seen_names:
                            continue
                        seen_names.add(nk)
                        it.pop("_rank", None)
                        all_records.append(it)
                        kept += 1
                        if kept >= cap:
                            break

        RAW_STAYS_DIR.mkdir(parents=True, exist_ok=True)
        OVERTURE_STAYS_JSON.write_text(
            json.dumps(all_records, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        if all_records:
            con.execute(
                f"COPY (SELECT * FROM read_json_auto('{OVERTURE_STAYS_JSON.as_posix()}')) TO '{OVERTURE_STAYS_PARQUET.as_posix()}' (FORMAT PARQUET)"
            )
        log.info("Saved %s (%d Overture lodging records)", OVERTURE_STAYS_PARQUET.name, len(all_records))
        return {"source": "overture_stays", "cities": len(cities), "records": len(all_records), "release": release, "status": "ok"}
    except Exception as exc:
        log.error("Overture lodging DuckDB error: %s", exc)
        return {"source": "overture_stays", "cities": len(cities), "records": 0, "status": f"warning: {exc}"}
    finally:
        con.close()


# =============================================================================
# SOURCE 2: WIKIVOYAGE SLEEP PRICE-TIER EXTRACTION (Budget / Mid-range / Splurge)
# =============================================================================
def parse_wikivoyage_sleep_wikitext(
    wikitext: str, city: dict[str, Any], curations: dict[str, list[str]]
) -> list[dict[str, Any]]:
    # Isolate == Sleep == section
    m_sleep = re.search(r"==\s*Sleep\s*==(.*?)(?:\n==[^=]|\Z)", wikitext, re.S | re.I)
    if not m_sleep:
        return []
    sleep_sec = m_sleep.group(1)

    affordable_brands = curations.get("affordable_design_brands", [])
    boutique_signals = curations.get("boutique_collection_signals", [])
    hoscar_winners = curations.get("hoscar_seed_winners", [])

    # Split by === Budget === / === Mid-range === / === Splurge === headings
    sub_splits = re.split(r"\n===\s*([^=\n]+?)\s*===\s*\n", sleep_sec)
    sections: list[tuple[str, str]] = [("mid-range", sub_splits[0])]
    for i in range(1, len(sub_splits) - 1, 2):
        sections.append((sub_splits[i].strip().lower(), sub_splits[i + 1]))

    records: list[dict[str, Any]] = []
    for sub_title, body in sections:
        tier_bucket = "mid-range"
        if "budget" in sub_title:
            tier_bucket = "budget"
        elif "splurge" in sub_title or "luxury" in sub_title:
            tier_bucket = "splurge"

        # Match {{sleep | ... }} or {{listing | type=sleep | ... }}
        for tmpl in re.finditer(r"\{\{\s*(?:sleep|listing)\s*\|(.*?)\}\}", body, re.S | re.I):
            inner = tmpl.group(1)
            fields: dict[str, str] = {}
            for part in inner.split("|"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    fields[k.strip().lower()] = v.strip()

            name = re.sub(r"\[\[([^|\]]+\|)?([^\]]+)\]\]", r"\2", fields.get("name", "")).strip()
            if not name or len(name) < 2:
                continue

            url = fields.get("url", "").strip()
            addr = re.sub(r"'{2,}", "", fields.get("address", "")).strip()
            content = re.sub(r"\[\[([^|\]]+\|)?([^\]]+)\]\]", r"\2", fields.get("content", "")).strip()
            content = re.sub(r"'{2,}|<[^>]+>", "", content).strip()
            try:
                la = float(fields.get("lat", ""))
                lo = float(fields.get("long", "") or fields.get("lon", ""))
            except ValueError:
                la, lo = float(city["lat"]), float(city["lon"])

            blob = f"{name} {content}".lower()
            is_hostel = any(k in blob for k in ("hostel", "dorm", "backpacker", "capsule"))

            if is_hostel:
                hoscar = matches_any_keyword(name, hoscar_winners)
                g_tier = "hoscar_award" if hoscar else "hostel_pick"
                g_label = "HOSCAR Winner" if hoscar else "Curated Hostel"
                records.append(
                    {
                        "name": name,
                        "city_slug": city["slug"],
                        "city": city["name"],
                        "country": city["country"],
                        "stay_segment": "hostel",
                        "visibility": "staged",
                        "guide_tier": g_tier,
                        "guide_label": g_label,
                        "badges": [g_label, "Wikivoyage Budget"],
                        "price_tier": 1,
                        "price_label": "$",
                        "est_cost_usd": 40,
                        "cuisine_or_type": "Backpacker Hostel",
                        "lat": round(la, 6),
                        "lon": round(lo, 6),
                        "address": addr or f"{city['name']}, {city['country']}",
                        "summary": content[:220] if content else f"Wikivoyage Budget hostel listing in {city['name']}.",
                        "url": url,
                        "source": "wikivoyage",
                    }
                )
                continue

            boutique_hit = matches_any_keyword(f"{name} {content}", boutique_signals) or any(
                w in blob for w in ("boutique", "design", "historic", "ryokan", "art deco", "charming")
            )
            design_brand = matches_any_keyword(name, affordable_brands)

            if tier_bucket == "splurge":
                seg = "boutique_design" if boutique_hit else "flagship_luxury"
                g_tier = "boutique_collection" if seg == "boutique_design" else "luxury_guide"
                g_label = "Boutique Collection" if seg == "boutique_design" else "Luxury Guide"
                p_tier, p_label, cost = 4, "$$$$", 480
                type_lbl = "Splurge Boutique Hotel" if seg == "boutique_design" else "Splurge Luxury Hotel"
                badges = [g_label, "Wikivoyage Splurge"]
            elif tier_bucket == "mid-range":
                if boutique_hit:
                    seg, g_tier, g_label = "boutique_design", "boutique_collection", "Boutique Collection"
                    p_tier, p_label, cost = 3, "$$$", 240
                    type_lbl = "Mid-Range Boutique Hotel"
                    badges = ["Boutique Collection", "Wikivoyage Mid-Range"]
                else:
                    seg, g_tier, g_label = "budget_gem", "budget_gem", "Budget Gem"
                    p_tier, p_label, cost = 2, "$$", 155
                    type_lbl = f"Design Stay · {design_brand.strip()}" if design_brand else "Mid-Range Value Hotel"
                    badges = ["Budget Gem", "Wikivoyage Mid-Range"]
            else:  # budget
                seg, g_tier, g_label = "budget_gem", "budget_gem", "Budget Gem"
                p_tier, p_label, cost = 1, "$", 90
                type_lbl = "Budget Ryokan / Guesthouse" if "ryokan" in blob or "guesthouse" in blob else "Budget Value Hotel"
                badges = ["Budget Gem", "Wikivoyage Budget"]

            records.append(
                {
                    "name": name,
                    "city_slug": city["slug"],
                    "city": city["name"],
                    "country": city["country"],
                    "stay_segment": seg,
                    "visibility": "published",
                    "guide_tier": g_tier,
                    "guide_label": g_label,
                    "badges": badges,
                    "price_tier": p_tier,
                    "price_label": p_label,
                    "est_cost_usd": cost,
                    "cuisine_or_type": type_lbl,
                    "lat": round(la, 6),
                    "lon": round(lo, 6),
                    "address": addr or f"{city['name']}, {city['country']}",
                    "summary": content[:220] if content else f"Wikivoyage {tier_bucket.title()} stay in {city['name']}.",
                    "url": url,
                    "source": "wikivoyage",
                }
            )
    return records


def run_wikivoyage_sleep(
    session: requests.Session,
    cities: list[dict[str, Any]],
    curations: dict[str, list[str]],
    force: bool = False,
) -> dict[str, Any]:
    log.info("=== Source 2: Wikivoyage Sleep Price-Tier Extraction (%d cities) ===", len(cities))
    WV_SLEEP_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    all_records: list[dict[str, Any]] = []

    for city in tqdm(cities, desc="Wikivoyage Sleep", unit="city"):
        slug = city["slug"]
        cache_path = WV_SLEEP_CACHE_DIR / f"{slug}.json"
        if cache_path.exists() and not force:
            try:
                all_records.extend(json.loads(cache_path.read_text(encoding="utf-8")))
                continue
            except Exception:
                pass

        city_records: list[dict[str, Any]] = []
        page_candidates = [city["name"]]
        if city["name"] == "New York":
            page_candidates = ["New York City", "Manhattan"]
        elif city["name"] == "Washington, D.C.":
            page_candidates = ["Washington, D.C."]

        for page_title in page_candidates:
            try:
                resp = session.get(
                    WIKIVOYAGE_API_URL,
                    params={
                        "action": "parse",
                        "page": page_title,
                        "prop": "wikitext",
                        "redirects": 1,
                        "format": "json",
                    },
                    timeout=18,
                )
                if resp.ok:
                    wt = resp.json().get("parse", {}).get("wikitext", {}).get("*", "")
                    if wt:
                        city_records = parse_wikivoyage_sleep_wikitext(wt, city, curations)
                        if city_records:
                            break
            except Exception as exc:
                log.warning("Wikivoyage Sleep failed for %s: %s", page_title, exc)

        cache_path.write_text(
            json.dumps(city_records, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        all_records.extend(city_records)
        time.sleep(0.25)

    WV_STAYS_JSON.write_text(
        json.dumps(all_records, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    log.info("Saved %s (%d Wikivoyage Sleep records)", WV_STAYS_JSON.name, len(all_records))
    return {"source": "wikivoyage_sleep", "cities": len(cities), "records": len(all_records), "status": "ok"}


# =============================================================================
# SOURCE 3: OPENSTREETMAP CURATED HOSTELS (STAGED ONLY)
# =============================================================================
def run_osm_hostels(
    session: requests.Session,
    cities: list[dict[str, Any]],
    curations: dict[str, list[str]],
    force: bool = False,
) -> dict[str, Any]:
    log.info("=== Source 3: OpenStreetMap Curated Hostels via Overpass (%d cities) ===", len(cities))
    OSM_HOSTELS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    hoscar_winners = curations.get("hoscar_seed_winners", [])
    all_records: list[dict[str, Any]] = []

    for city in tqdm(cities, desc="OSM Overpass Hostels", unit="city"):
        slug = city["slug"]
        cache_path = OSM_HOSTELS_CACHE_DIR / f"{slug}.json"
        if cache_path.exists() and not force:
            try:
                all_records.extend(json.loads(cache_path.read_text(encoding="utf-8")))
                continue
            except Exception:
                pass

        lat, lon = float(city["lat"]), float(city["lon"])
        ql = (
            f"[out:json][timeout:22];("
            f'node["tourism"="hostel"]["name"]["website"](around:15000,{lat:.5f},{lon:.5f});'
            f'way["tourism"="hostel"]["name"]["website"](around:15000,{lat:.5f},{lon:.5f});'
            f'node["tourism"="hostel"]["name"]["wikidata"](around:15000,{lat:.5f},{lon:.5f});'
            f");out center tags;"
        )

        elements: list[dict[str, Any]] = []
        for idx, endpoint in enumerate(OVERPASS_URLS):
            try:
                resp = requests.post(
                    endpoint,
                    data={"data": ql},
                    headers={"User-Agent": USER_AGENT},
                    timeout=26,
                )
                if resp.status_code in (429, 504):
                    time.sleep(2.0 * (idx + 1))
                    continue
                if resp.ok:
                    elements = resp.json().get("elements", [])
                    break
            except Exception as exc:
                log.warning("Overpass %s failed for %s: %s", endpoint, slug, exc)
                time.sleep(1.5)

        city_hostels: list[dict[str, Any]] = []
        seen_names: set[str] = set()
        for el in elements:
            tags = el.get("tags") or {}
            name = str(tags.get("name") or "").strip()
            if not name:
                continue
            nk = re.sub(r"[^a-z0-9]+", "", name.lower())
            if not nk or nk in seen_names:
                continue
            seen_names.add(nk)

            la = el.get("lat") if el.get("lat") is not None else (el.get("center") or {}).get("lat")
            lo = el.get("lon") if el.get("lon") is not None else (el.get("center") or {}).get("lon")
            if la is None or lo is None:
                continue

            web = str(tags.get("website") or tags.get("contact:website") or "").strip()
            street = " ".join(
                p for p in [tags.get("addr:housenumber"), tags.get("addr:street"), tags.get("addr:city")] if p
            ).strip()
            hoscar_hit = matches_any_keyword(name, hoscar_winners)
            g_tier = "hoscar_award" if hoscar_hit else "hostel_pick"
            g_label = "HOSCAR Winner" if hoscar_hit else "Curated Hostel"

            city_hostels.append(
                {
                    "osm_id": f"{el.get('type','node')}/{el.get('id')}",
                    "name": name,
                    "city_slug": slug,
                    "city": city["name"],
                    "country": city["country"],
                    "stay_segment": "hostel",
                    "visibility": "staged",
                    "guide_tier": g_tier,
                    "guide_label": g_label,
                    "badges": [g_label],
                    "price_tier": 1,
                    "price_label": "$",
                    "est_cost_usd": 42,
                    "cuisine_or_type": "Award-Winning Hostel" if hoscar_hit else "Verified Hostel",
                    "lat": round(float(la), 6),
                    "lon": round(float(lo), 6),
                    "address": street or f"{city['name']}, {city['country']}",
                    "summary": f"{g_label} verified on OpenStreetMap in {city['name']}.",
                    "url": web,
                    "source": "osm",
                }
            )

        cache_path.write_text(
            json.dumps(city_hostels, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        all_records.extend(city_hostels)
        time.sleep(1.1)  # Polite Overpass rate limit

    OSM_HOSTELS_JSON.write_text(
        json.dumps(all_records, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    log.info("Saved %s (%d staged OSM hostels)", OSM_HOSTELS_JSON.name, len(all_records))
    return {"source": "osm_hostels", "cities": len(cities), "records": len(all_records), "status": "ok"}


# =============================================================================
# SOURCE 4: OPTIONAL NUITEE CONNECT (LITEAPI) SANDBOX HOOK
# =============================================================================
def run_nuitee_enrichment(
    session: requests.Session,
    cities: list[dict[str, Any]],
    curations: dict[str, list[str]],
    force: bool = False,
) -> dict[str, Any]:
    api_key = load_dotenv_key("NUITEE_API_KEY")
    if not api_key:
        log.info(
            "NUITEE_API_KEY not found in .env — skipping Nuitée Connect enrichment; open-source stays pipeline continuing"
        )
        return {
            "source": "nuitee",
            "cities": 0,
            "records": 0,
            "active": False,
            "status": "skipped (no NUITEE_API_KEY in .env)",
        }

    log.info("=== Source 4: Nuitée Connect (LiteAPI) Enrichment (%d cities) ===", len(cities))
    NUITEE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    boutique_signals = curations.get("boutique_collection_signals", [])
    affordable_brands = curations.get("affordable_design_brands", [])
    all_records: list[dict[str, Any]] = []

    for city in tqdm(cities, desc="Nuitée Connect", unit="city"):
        slug = city["slug"]
        cache_path = NUITEE_CACHE_DIR / f"{slug}.json"
        if cache_path.exists() and not force:
            try:
                all_records.extend(json.loads(cache_path.read_text(encoding="utf-8")))
                continue
            except Exception:
                pass

        cc = COUNTRY_TO_ISO2.get(city["country"].lower().strip(), "")
        if not cc:
            continue

        city_records: list[dict[str, Any]] = []
        try:
            resp = session.get(
                NUITEE_HOTELS_URL,
                params={"countryCode": cc, "cityName": city["name"], "limit": 80},
                headers={"X-API-Key": api_key, "Accept": "application/json"},
                timeout=20,
            )
            if resp.ok:
                hotels = resp.json().get("data") or []
                for h in hotels:
                    name = str(h.get("name") or "").strip()
                    if not name:
                        continue
                    stars = int(float(h.get("stars") or 0))
                    rating = float(h.get("rating") or 0)
                    reviews = int(float(h.get("reviewCount") or 0))
                    chain = str(h.get("chain") or "").strip()
                    photo = str(h.get("main_photo") or "").strip() or None
                    desc = re.sub(r"<[^>]+>", " ", str(h.get("hotelDescription") or "")).strip()
                    desc = re.sub(r"\s+", " ", desc)[:220]
                    la = float(h.get("latitude") or city["lat"])
                    lo = float(h.get("longitude") or city["lon"])
                    addr = str(h.get("address") or f"{city['name']}, {city['country']}").strip()

                    is_boutique = bool(matches_any_keyword(f"{name} {chain}", boutique_signals))
                    is_design_budget = bool(matches_any_keyword(f"{name} {chain}", affordable_brands))

                    # Algorithmic Budget Gem ("Bib Gourmand of Stays")
                    if (stars in (3, 4) and rating >= 8.7 and reviews >= 50) or is_design_budget:
                        seg, g_tier, g_label = "budget_gem", "budget_gem", "Budget Gem"
                        p_tier, p_label, cost = (2, "$$", 165) if stars >= 4 else (1, "$", 110)
                        badges = ["Budget Gem", "High Guest Score"] if rating >= 8.7 else ["Budget Gem"]
                    elif stars >= 5:
                        seg = "boutique_design" if is_boutique else "flagship_luxury"
                        g_tier = "boutique_collection" if seg == "boutique_design" else "luxury_guide"
                        g_label = "Boutique Collection" if seg == "boutique_design" else "Luxury Guide"
                        p_tier, p_label, cost = 4, "$$$$", 540
                        badges = [g_label]
                    elif is_boutique or stars == 4:
                        seg, g_tier, g_label = "boutique_design", "boutique_collection", "Boutique Collection"
                        p_tier, p_label, cost = 3, "$$$", 270
                        badges = ["Boutique Collection"]
                    else:
                        continue

                    city_records.append(
                        {
                            "nuitee_id": str(h.get("id") or ""),
                            "name": name,
                            "city_slug": slug,
                            "city": city["name"],
                            "country": city["country"],
                            "stay_segment": seg,
                            "visibility": "published",
                            "guide_tier": g_tier,
                            "guide_label": g_label,
                            "badges": badges,
                            "price_tier": p_tier,
                            "price_label": p_label,
                            "est_cost_usd": cost,
                            "guest_rating": round(rating, 1) if rating > 0 else None,
                            "review_count": reviews if reviews > 0 else None,
                            "image_url": photo,
                            "cuisine_or_type": f"{stars}-Star {chain}" if chain else f"{stars}-Star Hotel",
                            "lat": round(la, 6),
                            "lon": round(lo, 6),
                            "address": addr,
                            "summary": desc or f"{g_label} in {city['name']} with live guest metadata via Nuitée Connect.",
                            "url": "",
                            "source": "nuitee",
                        }
                    )
        except Exception as exc:
            log.warning("Nuitée query failed for %s: %s", slug, exc)

        cache_path.write_text(
            json.dumps(city_records, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        all_records.extend(city_records)
        time.sleep(0.2)

    NUITEE_STAYS_JSON.write_text(
        json.dumps(all_records, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    return {"source": "nuitee", "cities": len(cities), "records": len(all_records), "active": True, "status": "ok"}


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fetch boutique hotels, budget gems, and staged hostels for AtlasLab."
    )
    parser.add_argument("--top-n", type=int, default=30, help="Top N cities by volume_score (default: 30).")
    parser.add_argument("--all-cities", action="store_true", help="Enrich all cities.")
    parser.add_argument("--use-nuitee", action="store_true", help="Enable Nuitée Connect hook if NUITEE_API_KEY is set.")
    parser.add_argument("--force", action="store_true", help="Bypass local disk caches.")
    args = parser.parse_args()

    cities = load_target_cities(args.top_n, args.all_cities)
    curations = load_curations()
    session = make_session()
    RAW_STAYS_DIR.mkdir(parents=True, exist_ok=True)

    results = [
        run_overture_stays(session, cities, curations, force=args.force),
        run_wikivoyage_sleep(session, cities, curations, force=args.force),
        run_osm_hostels(session, cities, curations, force=args.force),
        run_nuitee_enrichment(session, cities, curations, force=args.force),
    ]

    meta = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "target_cities": len(cities),
        "all_cities": args.all_cities,
        "results": results,
    }
    STAYS_META_PATH.write_text(json.dumps(meta, indent=2), encoding="utf-8")

    print("\n" + "=" * 86)
    print(f"{'STAYS SOURCE':<26} {'CITIES':>8} {'RECORDS':>10}  {'STATUS'}")
    print("-" * 86)
    for r in results:
        print(f"{r['source']:<26} {r['cities']:>8} {r['records']:>10,}  {r['status']}")
    print("=" * 86 + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

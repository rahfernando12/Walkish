#!/usr/bin/env python3
"""
Phase 3: Normalization, 35 km Spatial City Clustering & Volume-Based Popular Hubs Ranking.

Merges all raw datasets in data/raw/ into the unified AtlasLab place schema,
outputs:
  - data/processed/manifest.json
  - data/processed/cities_index.json
  - data/processed/cities/<city_slug>.json
and mirrors data/processed/ into public/data/ for 100% self-contained static hosting.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import re
import shutil
import sys
import unicodedata
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"
PROCESSED_DIR = ROOT_DIR / "data" / "processed"
CITIES_DIR = PROCESSED_DIR / "cities"
STAGED_DIR = PROCESSED_DIR / "staged"
STAGED_HOSTELS_DIR = STAGED_DIR / "hostels"
PUBLIC_DATA_DIR = ROOT_DIR / "public" / "data"
STAY_CURATIONS_PATH = ROOT_DIR / "config" / "stay_curations.json"

SPATIAL_MATCH_KM = 35.0
TOP_POPULAR_COUNT = 25
POPULAR_MIN_VOLUME = 5

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("atlaslab.etl")

COUNTRY_ALIASES = {
    "usa": "united states",
    "u.s.a.": "united states",
    "united states of america": "united states",
    "us": "united states",
    "uk": "united kingdom",
    "great britain": "united kingdom",
    "england": "united kingdom",
    "scotland": "united kingdom",
    "wales": "united kingdom",
    "hong kong sar": "hong kong",
    "hong kong sar china": "hong kong",
    "macau sar": "macau",
    "macao": "macau",
    "macao sar": "macau",
    "south korea": "republic of korea",
    "korea": "republic of korea",
    "taiwan": "taiwan",
    "china mainland": "china",
    "peoples republic of china": "china",
    "czech republic": "czechia",
    "uae": "united arab emirates",
    "turkiye": "turkey",
    "türkiye": "turkey",
    "viet nam": "vietnam",
}


def strip_accents(text: str) -> str:
    nfd = unicodedata.normalize("NFD", str(text or ""))
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")


def slugify(text: str) -> str:
    s = strip_accents(text).lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s or "unknown"


def norm_text(text: str) -> str:
    s = strip_accents(text).lower().strip()
    s = re.sub(r"[^a-z0-9\s]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_country(country: str) -> str:
    c = norm_text(country)
    return COUNTRY_ALIASES.get(c, c)


def clean_str(val: Any) -> str:
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return ""
    s = str(val).strip()
    return "" if s.lower() == "nan" else s


def safe_float(val: Any) -> float | None:
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def parse_michelin_location(loc: str) -> tuple[str, str]:
    parts = [p.strip() for p in str(loc or "").split(",") if p.strip()]
    if len(parts) >= 2:
        city = parts[0]
        country = parts[-1]
    elif len(parts) == 1:
        city = parts[0]
        country = parts[0]
    else:
        return ("", "")
    # Clean common suffixes like "Hong Kong SAR"
    country_display = country.replace(" SAR", "").strip() or country
    return (city, country_display)


def map_michelin_award(award_raw: str) -> tuple[str, str, int]:
    s = award_raw.lower()
    if "3 star" in s:
        return ("3_stars", "3 Michelin Stars", 3)
    if "2 star" in s:
        return ("2_stars", "2 Michelin Stars", 2)
    if "1 star" in s:
        return ("1_star", "1 Michelin Star", 1)
    if "bib" in s:
        return ("bib_gourmand", "Bib Gourmand", 0)
    return ("selected", "Michelin Selected", 0)


def map_michelin_price(price_raw: str, guide_tier: str) -> tuple[int, str, int]:
    symbols = re.findall(r"[$€£¥₩฿₫₺₹]", str(price_raw or ""))
    cnt = len(symbols)
    if cnt >= 4:
        tier = 4
    elif cnt == 3:
        tier = 3
    elif cnt == 2:
        tier = 2
    elif cnt == 1:
        tier = 1
    else:
        tier = {
            "3_stars": 4,
            "2_stars": 4,
            "1_star": 3,
            "bib_gourmand": 2,
            "selected": 2,
        }.get(guide_tier, 2)

    labels = {1: "$", 2: "$$", 3: "$$$", 4: "$$$$"}
    costs = {1: 35, 2: 80, 3: 170, 4: 340}
    return (tier, labels[tier], costs[tier])


def trim_summary(text: str, max_len: int = 240) -> str:
    s = re.sub(r"\s+", " ", clean_str(text))
    if len(s) <= max_len:
        return s
    return s[: max_len - 1].rsplit(" ", 1)[0].rstrip(".,;:") + "…"


ATTRACTION_TIER_PRIORITY = {
    "unesco": 100,
    "iconic_landmark": 92,
    "top_attraction": 80,
    "notable_sight": 68,
    "wikivoyage": 58,
    "curated_activity": 52,
}

ATTRACTION_STOPWORDS = {
    "the", "of", "and", "de", "du", "la", "le", "les", "des", "el", "di", "da", "in", "at", "to",
    "museum", "musee", "musée", "palace", "palais", "park", "garden", "gardens", "temple",
    "shrine", "cathedral", "church", "tower", "castle", "square", "plaza", "national", "royal",
}


def attraction_names_similar(name_a: str, name_b: str) -> bool:
    """
    Returns True if two attraction names have token overlap >= 0.75 or normalized containment
    (e.g., 'Louvre Museum' and 'Musée du Louvre', 'Eiffel Tower' and 'Tour Eiffel' handled via core tokens).
    """
    na = norm_text(name_a)
    nb = norm_text(name_b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    if (len(na) >= 5 and na in nb) or (len(nb) >= 5 and nb in na):
        return True

    toks_a = set(na.split())
    toks_b = set(nb.split())
    if not toks_a or not toks_b:
        return False

    # Check raw token overlap ratio (intersection / min(|A|, |B|))
    min_len = min(len(toks_a), len(toks_b))
    overlap = len(toks_a & toks_b) / min_len
    if overlap >= 0.75:
        return True

    # Check distinctive core tokens (ignoring generic multilingual venue words like museum/musee/du)
    core_a = toks_a - ATTRACTION_STOPWORDS
    core_b = toks_b - ATTRACTION_STOPWORDS
    if core_a and core_b:
        core_overlap = len(core_a & core_b) / min(len(core_a), len(core_b))
        if core_overlap >= 0.75:
            return True
    return False


def deduplicate_city_attractions(places: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """
    Merges attraction records within 100 meters (Haversine) AND high normalized name similarity.
    Keeps one physical landmark with merged `sources`, `badges`, richest description, URL, and `annual_views`.
    Returns (merged_places, duplicates_merged_count).
    """
    non_attractions = [p for p in places if p.get("category") != "attraction"]
    attractions = [p for p in places if p.get("category") == "attraction"]
    if len(attractions) <= 1:
        for a in attractions:
            a.setdefault("sources", [a["source"]])
            a.setdefault("badges", [a["guide_label"]])
        return non_attractions + attractions, 0

    # Process highest-prestige sources first (UNESCO -> Iconic Landmark -> Top -> Notable -> Wikivoyage -> Overture)
    attractions.sort(
        key=lambda a: (
            -ATTRACTION_TIER_PRIORITY.get(a.get("guide_tier", ""), 40),
            -(a.get("annual_views") or 0),
            -len(a.get("summary") or ""),
        )
    )

    merged: list[dict[str, Any]] = []
    dups_merged = 0

    for item in attractions:
        item.setdefault("sources", [item["source"]])
        item.setdefault("badges", [item["guide_label"]])

        matched_target = None
        for existing in merged:
            dist_m = haversine_km(existing["lat"], existing["lon"], item["lat"], item["lon"]) * 1000.0
            if dist_m <= 100.0 and attraction_names_similar(existing["name"], item["name"]):
                matched_target = existing
                break

        if matched_target is None:
            merged.append(item)
            continue

        dups_merged += 1
        # Merge sources & badges preserving prestige order
        for s in item.get("sources", [item["source"]]):
            if s and s not in matched_target["sources"]:
                matched_target["sources"].append(s)
        for b in item.get("badges", [item["guide_label"]]):
            if b and b not in matched_target["badges"]:
                matched_target["badges"].append(b)

        # Keep highest prestige guide_tier as primary
        if ATTRACTION_TIER_PRIORITY.get(item.get("guide_tier", ""), 0) > ATTRACTION_TIER_PRIORITY.get(
            matched_target.get("guide_tier", ""), 0
        ):
            matched_target["guide_tier"] = item["guide_tier"]
            matched_target["guide_label"] = item["guide_label"]

        # Keep richest summary, URL, and annual_views
        if len(item.get("summary") or "") > len(matched_target.get("summary") or ""):
            matched_target["summary"] = item["summary"]
        if not matched_target.get("url") and item.get("url"):
            matched_target["url"] = item["url"]
        if (item.get("annual_views") or 0) > (matched_target.get("annual_views") or 0):
            matched_target["annual_views"] = item["annual_views"]
        if matched_target.get("cuisine_or_type", "").startswith("Curated") and item.get("cuisine_or_type"):
            matched_target["cuisine_or_type"] = item["cuisine_or_type"]

    return non_attractions + merged, dups_merged


class SpatialCityIndex:
    """Fast 1-degree grid-bucketed Haversine matcher + exact (city, country) matcher."""

    def __init__(self) -> None:
        self.cities: dict[str, dict[str, Any]] = {}
        self.by_name_country: dict[tuple[str, str], str] = {}
        self.by_name_only: dict[str, list[str]] = defaultdict(list)
        self.grid: dict[tuple[int, int], list[str]] = defaultdict(list)

    def add_city(self, city_obj: dict[str, Any]) -> None:
        slug = city_obj["slug"]
        self.cities[slug] = city_obj
        nc = norm_text(city_obj["name"])
        nco = norm_country(city_obj["country"])
        self.by_name_country[(nc, nco)] = slug
        self.by_name_only[nc].append(slug)

        lat, lon = city_obj.get("lat"), city_obj.get("lon")
        if lat is not None and lon is not None:
            bx, by = int(math.floor(lat)), int(math.floor(lon))
            self.grid[(bx, by)].append(slug)

    def match_by_name(self, city_name: str, country_name: str = "") -> str | None:
        nc = norm_text(city_name)
        if not nc:
            return None
        nco = norm_country(country_name)
        if nco and (nc, nco) in self.by_name_country:
            return self.by_name_country[(nc, nco)]
        # Also try city == country (e.g., Singapore, Hong Kong, Macau)
        if (nc, nc) in self.by_name_country:
            return self.by_name_country[(nc, nc)]
        # If unambiguous single city with exact name
        matches = self.by_name_only.get(nc, [])
        if len(matches) == 1:
            return matches[0]
        if matches and nco:
            for slug in matches:
                if norm_country(self.cities[slug]["country"]) == nco:
                    return slug
        return None

    def match_by_coords(
        self, lat: float | None, lon: float | None, max_km: float = SPATIAL_MATCH_KM
    ) -> str | None:
        if lat is None or lon is None:
            return None
        bx, by = int(math.floor(lat)), int(math.floor(lon))
        best_slug = None
        best_dist = max_km + 0.001
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for slug in self.grid.get((bx + dx, by + dy), []):
                    c = self.cities[slug]
                    d = haversine_km(lat, lon, c["lat"], c["lon"])
                    if d < best_dist:
                        best_dist = d
                        best_slug = slug
        return best_slug

    def match_nearby_hubs(
        self, lat: float | None, lon: float | None, max_km: float = SPATIAL_MATCH_KM
    ) -> list[str]:
        """Returns the nearest city within max_km plus the largest nearby hub (>= 30 restaurants) within max_km."""
        if lat is None or lon is None:
            return []
        bx, by = int(math.floor(lat)), int(math.floor(lon))
        nearest_slug = None
        nearest_dist = max_km + 0.001
        best_hub_slug = None
        best_hub_vol = 29

        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for slug in self.grid.get((bx + dx, by + dy), []):
                    c = self.cities[slug]
                    d = haversine_km(lat, lon, c["lat"], c["lon"])
                    if d <= max_km:
                        if d < nearest_dist:
                            nearest_dist = d
                            nearest_slug = slug
                        rest = c["counts"]["restaurants"]
                        if rest > best_hub_vol:
                            best_hub_vol = rest
                            best_hub_slug = slug

        res = []
        if nearest_slug:
            res.append(nearest_slug)
        if best_hub_slug and best_hub_slug not in res:
            res.append(best_hub_slug)
        return res


STAY_SEGMENT_PRIORITY = {
    "flagship_luxury": 100,
    "boutique_design": 80,
    "budget_gem": 60,
    "hostel": 40,
}

STAY_TIER_PRIORITY = {
    "3_keys": 100,
    "2_keys": 95,
    "1_key": 90,
    "luxury_guide": 82,
    "boutique_collection": 74,
    "budget_gem": 64,
    "hoscar_award": 50,
    "hostel_pick": 42,
}

STAY_STOPWORDS = {
    "the", "hotel", "hotels", "resort", "resorts", "inn", "suites", "suite", "and",
    "of", "de", "du", "la", "le", "by", "at", "in", "hostel", "guesthouse", "ryokan",
    "boutique", "palace", "grand", "spa", "collection", "luxury",
}


def stay_names_similar(name_a: str, name_b: str) -> bool:
    na = norm_text(name_a)
    nb = norm_text(name_b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    if (len(na) >= 5 and na in nb) or (len(nb) >= 5 and nb in na):
        return True

    toks_a = set(na.split())
    toks_b = set(nb.split())
    if not toks_a or not toks_b:
        return False
    if len(toks_a & toks_b) / min(len(toks_a), len(toks_b)) >= 0.75:
        return True

    core_a = toks_a - STAY_STOPWORDS
    core_b = toks_b - STAY_STOPWORDS
    if core_a and core_b:
        if len(core_a & core_b) / min(len(core_a), len(core_b)) >= 0.75:
            return True
    return False


def deduplicate_city_stays(places: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """
    Merges stay records within 100 m (Haversine) AND high normalized name similarity.
    Segment precedence: flagship_luxury > boutique_design > budget_gem > hostel.
    Preserves richest verified metadata (URL, image_url, guest_rating, review_count, sources, badges).
    """
    non_hotels = [p for p in places if p.get("category") != "hotel"]
    hotels = [p for p in places if p.get("category") == "hotel"]
    if len(hotels) <= 1:
        for h in hotels:
            h.setdefault("stay_segment", "flagship_luxury")
            h.setdefault("visibility", "staged" if h["stay_segment"] == "hostel" else "published")
            h.setdefault("sources", [h["source"]])
            h.setdefault("badges", [h["guide_label"]])
            h.setdefault("guest_rating", None)
            h.setdefault("review_count", None)
            h.setdefault("image_url", None)
        return non_hotels + hotels, 0

    hotels.sort(
        key=lambda h: (
            -STAY_SEGMENT_PRIORITY.get(h.get("stay_segment", "flagship_luxury"), 50),
            -STAY_TIER_PRIORITY.get(h.get("guide_tier", ""), 40),
            -(1 if h.get("image_url") else 0),
            -(h.get("guest_rating") or 0),
            -len(h.get("summary") or ""),
        )
    )

    merged: list[dict[str, Any]] = []
    dups_merged = 0

    for item in hotels:
        item.setdefault("stay_segment", "flagship_luxury")
        item.setdefault("visibility", "staged" if item["stay_segment"] == "hostel" else "published")
        item.setdefault("sources", [item["source"]])
        item.setdefault("badges", [item["guide_label"]])
        item.setdefault("guest_rating", None)
        item.setdefault("review_count", None)
        item.setdefault("image_url", None)

        matched = None
        for existing in merged:
            either_approx = bool(existing.get("approx_location")) or bool(item.get("approx_location"))
            dist_m = haversine_km(existing["lat"], existing["lon"], item["lat"], item["lon"]) * 1000.0
            # Match if within 100m AND similar name, OR similar name when either side only has approx city-center coords
            if (dist_m <= 100.0 and stay_names_similar(existing["name"], item["name"])) or (
                either_approx and stay_names_similar(existing["name"], item["name"])
            ) or (
                norm_text(existing["name"]) == norm_text(item["name"])
            ):
                matched = existing
                break

        if matched is None:
            merged.append(item)
            continue

        dups_merged += 1
        # Merge sources & badges cleanly
        for s in item.get("sources", [item["source"]]):
            if s and s not in matched["sources"]:
                matched["sources"].append(s)
        for b in item.get("badges", [item["guide_label"]]):
            if b and b not in matched["badges"]:
                matched["badges"].append(b)

        # Segment precedence: flagship_luxury > boutique_design > budget_gem > hostel
        if STAY_SEGMENT_PRIORITY.get(item["stay_segment"], 0) > STAY_SEGMENT_PRIORITY.get(matched["stay_segment"], 0):
            matched["stay_segment"] = item["stay_segment"]
            matched["visibility"] = "staged" if matched["stay_segment"] == "hostel" else "published"
        if STAY_TIER_PRIORITY.get(item.get("guide_tier", ""), 0) > STAY_TIER_PRIORITY.get(matched.get("guide_tier", ""), 0):
            matched["guide_tier"] = item["guide_tier"]
            matched["guide_label"] = item["guide_label"]

        # Preserve richest verified metadata
        if not matched.get("url") and item.get("url"):
            matched["url"] = item["url"]
        if not matched.get("image_url") and item.get("image_url"):
            matched["image_url"] = item["image_url"]
        if item.get("guest_rating") and (not matched.get("guest_rating") or (item.get("review_count") or 0) > (matched.get("review_count") or 0)):
            matched["guest_rating"] = item["guest_rating"]
            matched["review_count"] = item.get("review_count")
        if len(item.get("summary") or "") > len(matched.get("summary") or ""):
            matched["summary"] = item["summary"]
        # Upgrade coordinates if existing had approximate city centroid and incoming has genuine geocoded coords
        if matched.get("approx_location") and not item.get("approx_location"):
            matched["lat"] = item["lat"]
            matched["lon"] = item["lon"]
            matched["approx_location"] = False
            if item.get("address") and item["address"] != f"{matched['city']}, {matched['country']}":
                matched["address"] = item["address"]
        elif matched.get("address") == f"{matched['city']}, {matched['country']}" and item.get("address") and item["address"] != matched["address"]:
            matched["address"] = item["address"]
            if not item.get("approx_location"):
                matched["lat"] = item["lat"]
                matched["lon"] = item["lon"]
                matched["approx_location"] = False

    # Enforce strict hostel visibility rule after merging
    for h in merged:
        h["visibility"] = "staged" if h.get("stay_segment") == "hostel" else "published"

    return non_hotels + merged, dups_merged


def main() -> int:
    parser = argparse.ArgumentParser(description="Build AtlasLab city index and chunked JSONs.")
    parser.add_argument(
        "--include-hostels",
        action="store_true",
        default=False,
        help="Include staged hostels in public/data/ (default: False; hostels stay strictly isolated in data/processed/staged/).",
    )
    args = parser.parse_args()
    include_hostels = bool(args.include_hostels)

    curations = {}
    if STAY_CURATIONS_PATH.exists():
        try:
            curations = json.loads(STAY_CURATIONS_PATH.read_text(encoding="utf-8"))
        except Exception:
            curations = {}
    boutique_signals = [s.lower() for s in curations.get("boutique_collection_signals", [])]
    affordable_brands = [s.lower() for s in curations.get("affordable_design_brands", [])]
    if not RAW_DIR.exists():
        log.error("data/raw/ does not exist. Run scripts/01_fetch_datasets.py first.")
        return 1

    michelin_path = RAW_DIR / "michelin_my_maps.csv"
    svami_path = RAW_DIR / "svami_hotels.csv"
    pearl_cities_path = RAW_DIR / "pearl_cities.csv"
    pearl_matches_path = RAW_DIR / "pearl_matches.csv"
    unesco_path = RAW_DIR / "unesco_whc.csv"
    wikivoyage_path = RAW_DIR / "wikivoyage_en.csv"

    source_stats: dict[str, dict[str, Any]] = {}
    places_by_city: dict[str, list[dict[str, Any]]] = defaultdict(list)
    seen_ids: set[str] = set()

    def unique_id(base: str) -> str:
        uid = base
        n = 2
        while uid in seen_ids:
            uid = f"{base}-{n}"
            n += 1
        seen_ids.add(uid)
        return uid

    # =========================================================================
    # 1. MICHELIN RESTAURANTS -> Derive Canonical Cities
    # =========================================================================
    city_index = SpatialCityIndex()
    city_coord_accum: dict[str, dict[str, Any]] = {}
    michelin_rows_used = 0

    if michelin_path.exists():
        df_m = pd.read_csv(michelin_path, low_memory=False)
        log.info("Loaded Michelin raw rows: %d", len(df_m))

        # Pass 1: Aggregate coordinates per canonical (city, country)
        city_groups: dict[tuple[str, str], dict[str, Any]] = {}
        for _, row in df_m.iterrows():
            city, country = parse_michelin_location(clean_str(row.get("Location")))
            if not city:
                continue
            lat = safe_float(row.get("Latitude"))
            lon = safe_float(row.get("Longitude"))
            key = (norm_text(city), norm_country(country))
            if key not in city_groups:
                city_groups[key] = {
                    "name": city,
                    "country": country,
                    "lats": [],
                    "lons": [],
                    "count": 0,
                }
            city_groups[key]["count"] += 1
            if lat is not None and lon is not None and -90 <= lat <= 90 and -180 <= lon <= 180:
                city_groups[key]["lats"].append(lat)
                city_groups[key]["lons"].append(lon)

        # Register canonical cities (disambiguate duplicate city names across countries)
        name_counts = defaultdict(int)
        for (nc, _), info in city_groups.items():
            name_counts[nc] += 1

        used_slugs: set[str] = set()
        for (nc, nco), info in sorted(city_groups.items(), key=lambda kv: -kv[1]["count"]):
            if not info["lats"]:
                continue
            base_slug = slugify(info["name"])
            slug = base_slug if base_slug not in used_slugs else slugify(f"{info['name']}-{info['country']}")
            while slug in used_slugs:
                slug += "-2"
            used_slugs.add(slug)

            med_lat = round(sum(info["lats"]) / len(info["lats"]), 5)
            med_lon = round(sum(info["lons"]) / len(info["lons"]), 5)
            cobj = {
                "slug": slug,
                "name": info["name"],
                "country": info["country"],
                "lat": med_lat,
                "lon": med_lon,
                "counts": {
                    "hotels": 0,
                    "restaurants": 0,
                    "attractions": 0,
                    "stars_total": 0,
                    "keys_total": 0,
                    "unesco_total": 0,
                    "forbes_5_star": 0,
                    "forbes_4_star": 0,
                },
                "volume_score": 0,
                "is_popular": False,
                "pearl_highlight": "",
            }
            city_index.add_city(cobj)
            city_coord_accum[(nc, nco)] = slug

        # Pass 2: Normalize every Michelin restaurant
        for _, row in df_m.iterrows():
            name = clean_str(row.get("Name"))
            city, country = parse_michelin_location(clean_str(row.get("Location")))
            if not name or not city:
                continue
            slug = city_coord_accum.get((norm_text(city), norm_country(country)))
            if not slug:
                continue
            cobj = city_index.cities[slug]

            raw_lat = safe_float(row.get("Latitude"))
            raw_lon = safe_float(row.get("Longitude"))
            has_real_coords = (
                raw_lat is not None and raw_lon is not None
                and not (abs(raw_lat) < 1e-5 and abs(raw_lon) < 1e-5)
            )
            lat = raw_lat if has_real_coords else cobj["lat"]
            lon = raw_lon if has_real_coords else cobj["lon"]
            guide_tier, guide_label, stars = map_michelin_award(clean_str(row.get("Award")))
            green_star = str(row.get("GreenStar") or "").strip() in ("1", "1.0", "true", "True")
            price_tier, price_label, est_cost = map_michelin_price(clean_str(row.get("Price")), guide_tier)
            cuisine = clean_str(row.get("Cuisine")) or "Contemporary"
            desc = clean_str(row.get("Description"))
            if green_star:
                desc = f"Michelin Green Star sustainability recognition. {desc}".strip()
            summary = trim_summary(desc) if desc else f"{guide_label} · {cuisine} dining in {cobj['name']}."
            url = clean_str(row.get("WebsiteUrl")) or clean_str(row.get("Url"))
            address = clean_str(row.get("Address")) or f"{cobj['name']}, {cobj['country']}"

            place = {
                "id": unique_id(f"mich-{slug}-{slugify(name)}"),
                "name": name,
                "city_slug": slug,
                "city": cobj["name"],
                "country": cobj["country"],
                "category": "restaurant",
                "guide_tier": guide_tier,
                "guide_label": guide_label,
                "source": "michelin-my-maps",
                "price_tier": price_tier,
                "price_label": price_label,
                "est_cost_usd": est_cost,
                "cuisine_or_type": cuisine,
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "approx_location": not has_real_coords,
                "address": address,
                "summary": summary,
                "url": url,
            }
            places_by_city[slug].append(place)
            cobj["counts"]["restaurants"] += 1
            cobj["counts"]["stars_total"] += stars
            michelin_rows_used += 1

        source_stats["michelin-my-maps"] = {
            "label": "Michelin Restaurants",
            "raw_rows": len(df_m),
            "indexed_rows": michelin_rows_used,
            "file": michelin_path.name,
        }
    else:
        log.warning("michelin_my_maps.csv missing!")

    # =========================================================================
    # 2. PEARL PROPERTY MATCHES (Michelin Keys + Forbes Stars)
    # =========================================================================
    hotel_seen_keys: set[tuple[str, str]] = set()
    pearl_match_used = 0

    if pearl_matches_path.exists():
        df_pm = pd.read_csv(pearl_matches_path, low_memory=False)
        for _, row in df_pm.iterrows():
            hname = clean_str(row.get("michelin_hotel")) or clean_str(row.get("forbes_hotel"))
            city_raw = clean_str(row.get("city"))
            country_raw = clean_str(row.get("country"))
            if not hname or not city_raw:
                continue
            slug = city_index.match_by_name(city_raw, country_raw)
            if not slug:
                continue
            cobj = city_index.cities[slug]

            keys = int(safe_float(row.get("michelin_keys")) or 1)
            keys = max(1, min(3, keys))
            forbes = int(safe_float(row.get("forbes_stars")) or 0)
            tier = {3: "3_keys", 2: "2_keys", 1: "1_key"}[keys]
            label = {3: "3 Michelin Keys", 2: "2 Michelin Keys", 1: "1 Michelin Key"}[keys]
            price_tier = 4 if keys >= 2 or forbes >= 5 else 3
            price_label = "$$$$" if price_tier == 4 else "$$$"
            est_cost = {3: 950, 2: 680, 1: 480}[keys]

            forbes_note = f" & Forbes {forbes}-Star" if forbes else ""
            summary = f"{label}{forbes_note} luxury property verified in Pearl Open Data ({cobj['name']})."
            url = clean_str(row.get("michelin_source_url")) or clean_str(row.get("forbes_property_url"))

            hotel_key = (slug, norm_text(hname))
            if hotel_key in hotel_seen_keys:
                continue
            hotel_seen_keys.add(hotel_key)

            places_by_city[slug].append(
                {
                    "id": unique_id(f"pearl-{slug}-{slugify(hname)}"),
                    "name": hname,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "hotel",
                    "stay_segment": "flagship_luxury",
                    "visibility": "published",
                    "guide_tier": tier,
                    "guide_label": label,
                    "source": "pearl",
                    "sources": ["pearl"],
                    "badges": [label] + ([f"Forbes {forbes}-Star"] if forbes else []),
                    "price_tier": price_tier,
                    "price_label": price_label,
                    "est_cost_usd": est_cost,
                    "guest_rating": None,
                    "review_count": None,
                    "image_url": None,
                    "cuisine_or_type": f"Luxury Hotel{forbes_note}",
                    "lat": cobj["lat"],
                    "lon": cobj["lon"],
                    "approx_location": True,
                    "address": f"{cobj['name']}, {cobj['country']}",
                    "summary": summary,
                    "url": url,
                }
            )
            cobj["counts"]["hotels"] += 1
            cobj["counts"]["keys_total"] += keys
            pearl_match_used += 1

        source_stats["pearl_matches"] = {
            "label": "Pearl Michelin Keys + Forbes Matches",
            "raw_rows": len(df_pm),
            "indexed_rows": pearl_match_used,
            "file": pearl_matches_path.name,
        }

    # =========================================================================
    # 3. PEARL CITY-LEVEL KEYS VS FORBES STATS (Enrich City Verdict Cards)
    # =========================================================================
    pearl_cities_matched = 0
    if pearl_cities_path.exists():
        df_pc = pd.read_csv(pearl_cities_path, low_memory=False)
        for _, row in df_pc.iterrows():
            city_raw = clean_str(row.get("city"))
            country_raw = clean_str(row.get("country"))
            if not city_raw:
                continue
            slug = city_index.match_by_name(city_raw, country_raw)
            if not slug:
                continue
            cobj = city_index.cities[slug]

            k1 = int(safe_float(row.get("official_michelin_1_key")) or safe_float(row.get("pearl_michelin_1_key")) or 0)
            k2 = int(safe_float(row.get("official_michelin_2_keys")) or safe_float(row.get("pearl_michelin_2_keys")) or 0)
            k3 = int(safe_float(row.get("official_michelin_3_keys")) or safe_float(row.get("pearl_michelin_3_keys")) or 0)
            f5 = int(safe_float(row.get("forbes_5_star_hotels")) or 0)
            f4 = int(safe_float(row.get("forbes_4_star_hotels")) or 0)

            total_key_hotels = k1 + k2 + k3
            if total_key_hotels > 0:
                cobj["counts"]["keys_total"] = max(cobj["counts"]["keys_total"], total_key_hotels)
            cobj["counts"]["forbes_5_star"] = max(cobj["counts"]["forbes_5_star"], f5)
            cobj["counts"]["forbes_4_star"] = max(cobj["counts"]["forbes_4_star"], f4)

            parts = []
            if total_key_hotels > 0:
                parts.append(f"{total_key_hotels} Michelin Key Hotels")
            if f5 > 0:
                parts.append(f"{f5} Forbes 5-Star")
            elif f4 > 0:
                parts.append(f"{f4} Forbes 4-Star")
            if parts:
                cobj["pearl_highlight"] = " · ".join(parts)
            pearl_cities_matched += 1

        source_stats["pearl_cities"] = {
            "label": "Pearl Keys vs Forbes (City Index)",
            "raw_rows": len(df_pc),
            "indexed_rows": pearl_cities_matched,
            "file": pearl_cities_path.name,
        }

    # =========================================================================
    # 4. LUXURY HOTELS — SVAMI AGENTIC ID
    # =========================================================================
    svami_used = 0
    if svami_path.exists():
        df_s = pd.read_csv(svami_path, low_memory=False)
        for _, row in df_s.iterrows():
            # Skip any non-hotel ship/train entries if present
            if clean_str(row.get("ship_type")) or clean_str(row.get("train_type")):
                continue
            status = clean_str(row.get("status")).lower()
            if status and status not in ("operating", "open", "active"):
                continue

            hname = clean_str(row.get("name"))
            city_raw = clean_str(row.get("city"))
            country_raw = clean_str(row.get("country"))
            lat = safe_float(row.get("latitude") or row.get("lat"))
            lon = safe_float(row.get("longitude") or row.get("lon"))
            if not hname:
                continue

            slug = city_index.match_by_name(city_raw, country_raw)
            if not slug and lat is not None and lon is not None:
                slug = city_index.match_by_coords(lat, lon)
            if not slug:
                continue

            hotel_key = (slug, norm_text(hname))
            if hotel_key in hotel_seen_keys:
                continue
            hotel_seen_keys.add(hotel_key)

            cobj = city_index.cities[slug]
            group_name = clean_str(row.get("group"))
            aid = clean_str(row.get("aid"))
            url = clean_str(row.get("website"))

            # Infer luxury price tier from iconic ultra-luxury brands vs upscale luxury
            ultra_brands = (
                "aman", "four seasons", "rosewood", "ritz-carlton", "st. regis",
                "mandarin oriental", "peninsula", "belmond", "bulgari", "six senses",
                "oetker", "dorchester", "cheval blanc", "park hyatt", "raffles",
                "waldorf astoria", "capella", "banyan tree", "one&only", "shangri-la"
            )
            hl = f"{hname} {group_name}".lower()
            is_ultra = any(b in hl for b in ultra_brands)
            is_boutique_sig = any(b in hl for b in boutique_signals)
            is_design_budget = any(b in hl for b in affordable_brands)

            if is_ultra:
                seg, g_tier, g_label = "flagship_luxury", "luxury_guide", "Luxury Guide"
                price_tier, price_label, est_cost = 4, "$$$$", 640
                badges = ["Luxury Guide", "SVAMI Luxury"]
            elif is_design_budget:
                seg, g_tier, g_label = "budget_gem", "budget_gem", "Budget Gem"
                price_tier, price_label, est_cost = 2, "$$", 185
                badges = ["Budget Gem", "Design Stay"]
            elif is_boutique_sig:
                seg, g_tier, g_label = "boutique_design", "boutique_collection", "Boutique Collection"
                price_tier, price_label, est_cost = 3, "$$$", 360
                badges = ["Boutique Collection", "SVAMI Luxury"]
            else:
                seg, g_tier, g_label = "flagship_luxury", "luxury_guide", "Luxury Guide"
                price_tier, price_label, est_cost = 3, "$$$", 380
                badges = ["Luxury Guide", "SVAMI Luxury"]

            subtype = f"Luxury Hotel · {group_name}" if group_name else ("Independent Boutique Hotel" if seg == "boutique_design" else "Luxury Hotel")
            summary = (
                f"Verified luxury hotel in the SVAMI Agentic ID global hospitality directory"
                f"{f' ({aid})' if aid else ''}, located in {cobj['name']}, {cobj['country']}."
            )

            has_svami_coords = (
                lat is not None and lon is not None
                and not (abs(lat) < 1e-5 and abs(lon) < 1e-5)
            )
            places_by_city[slug].append(
                {
                    "id": unique_id(f"svami-{slug}-{slugify(hname)}"),
                    "name": hname,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "hotel",
                    "stay_segment": seg,
                    "visibility": "published",
                    "guide_tier": g_tier,
                    "guide_label": g_label,
                    "source": "svami",
                    "sources": ["svami"],
                    "badges": badges,
                    "price_tier": price_tier,
                    "price_label": price_label,
                    "est_cost_usd": est_cost,
                    "guest_rating": None,
                    "review_count": None,
                    "image_url": None,
                    "cuisine_or_type": subtype,
                    "lat": round(lat if has_svami_coords else cobj["lat"], 6),
                    "lon": round(lon if has_svami_coords else cobj["lon"], 6),
                    "approx_location": not has_svami_coords,
                    "address": f"{cobj['name']}, {cobj['country']}",
                    "summary": summary,
                    "url": url,
                }
            )
            cobj["counts"]["hotels"] += 1
            svami_used += 1

        source_stats["svami"] = {
            "label": "Luxury Hotels (SVAMI Agentic ID)",
            "raw_rows": len(df_s),
            "indexed_rows": svami_used,
            "file": svami_path.name,
        }

    # =========================================================================
    # 5. UNESCO WORLD HERITAGE SITES (35 km Haversine Matching incl. Components)
    # =========================================================================
    unesco_used = 0
    unesco_seen: set[tuple[str, str]] = set()

    if unesco_path.exists():
        df_u = pd.read_csv(unesco_path, low_memory=False)
        for _, row in df_u.iterrows():
            name = clean_str(row.get("Name (English)")) or clean_str(row.get("name_en"))
            if not name:
                continue
            site_id = clean_str(row.get("ID")) or clean_str(row.get("id_no"))
            cat = clean_str(row.get("Category")) or "Cultural"
            year = clean_str(row.get("Year of inscription"))
            desc = clean_str(row.get("Short description (English)")) or clean_str(row.get("Description (English)"))
            url = f"https://whc.unesco.org/en/list/{site_id}/" if site_id else "https://whc.unesco.org/en/list/"

            # Gather all coordinate candidates (centroid + multi-component sites)
            coord_points: list[tuple[float, float]] = []
            gp = clean_str(row.get("geo_point_2d"))
            if "," in gp:
                p_parts = gp.split(",")
                la, lo = safe_float(p_parts[0]), safe_float(p_parts[1])
                if la is not None and lo is not None:
                    coord_points.append((la, lo))

            comp_raw = clean_str(row.get("Components"))
            if comp_raw.startswith("["):
                try:
                    comps = json.loads(comp_raw)
                    for comp in comps:
                        la = safe_float(comp.get("latitude"))
                        lo = safe_float(comp.get("longitude"))
                        if la is not None and lo is not None:
                            coord_points.append((la, lo))
                except Exception:
                    pass

            # Match to nearest canonical city + largest hub within 35 km
            matched_slugs: list[tuple[str, float, float]] = []
            seen_local: set[str] = set()
            for la, lo in coord_points:
                for slug in city_index.match_nearby_hubs(la, lo, SPATIAL_MATCH_KM):
                    if slug not in seen_local:
                        seen_local.add(slug)
                        matched_slugs.append((slug, la, lo))

            for slug, la, lo in matched_slugs:
                ukey = (slug, norm_text(name))
                if ukey in unesco_seen:
                    continue
                unesco_seen.add(ukey)
                cobj = city_index.cities[slug]

                year_tag = f" (Inscribed {year})" if year else ""
                places_by_city[slug].append(
                    {
                        "id": unique_id(f"unesco-{slug}-{slugify(name)}"),
                        "name": name,
                        "city_slug": slug,
                        "city": cobj["name"],
                        "country": cobj["country"],
                        "category": "attraction",
                        "guide_tier": "unesco",
                        "guide_label": "UNESCO Heritage",
                        "source": "unesco",
                        "price_tier": 1,
                        "price_label": "$",
                        "est_cost_usd": 20,
                        "cuisine_or_type": f"UNESCO {cat} Heritage{year_tag}",
                        "lat": round(la, 6),
                        "lon": round(lo, 6),
                        "address": f"{cobj['name']}, {cobj['country']}",
                        "summary": trim_summary(desc) or f"UNESCO {cat} World Heritage Site near {cobj['name']}.",
                        "url": url,
                    }
                )
                cobj["counts"]["attractions"] += 1
                cobj["counts"]["unesco_total"] += 1
                unesco_used += 1

        source_stats["unesco"] = {
            "label": "UNESCO World Heritage Sites",
            "raw_rows": len(df_u),
            "indexed_rows": unesco_used,
            "file": unesco_path.name,
        }

    # =========================================================================
    # 6. WIKIVOYAGE CURATED LISTINGS (Optional — if downloaded)
    # =========================================================================
    wv_used = 0
    if wikivoyage_path.exists() and wikivoyage_path.stat().st_size > 100:
        df_w = pd.read_csv(wikivoyage_path, low_memory=False)
        col_map = {c.strip().lower(): c for c in df_w.columns}
        name_c = col_map.get("title") or col_map.get("name")
        type_c = col_map.get("type") or col_map.get("category")
        lat_c = col_map.get("latitude") or col_map.get("lat")
        lon_c = col_map.get("longitude") or col_map.get("lon") or col_map.get("long")
        desc_c = col_map.get("description") or col_map.get("content")
        addr_c = col_map.get("address")
        url_c = col_map.get("url")

        wv_seen: set[tuple[str, str]] = set()
        if name_c and type_c and lat_c and lon_c:
            for _, row in df_w.iterrows():
                name = clean_str(row.get(name_c))
                tval = clean_str(row.get(type_c)).lower()
                la = safe_float(row.get(lat_c))
                lo = safe_float(row.get(lon_c))
                if not name or la is None or lo is None:
                    continue
                slug = city_index.match_by_coords(la, lo, SPATIAL_MATCH_KM)
                if not slug:
                    continue
                wkey = (slug, norm_text(name))
                if wkey in wv_seen:
                    continue
                wv_seen.add(wkey)

                cobj = city_index.cities[slug]
                is_sleep = tval == "sleep"
                cat = "hotel" if is_sleep else "attraction"
                places_by_city[slug].append(
                    {
                        "id": unique_id(f"wv-{slug}-{slugify(name)}"),
                        "name": name,
                        "city_slug": slug,
                        "city": cobj["name"],
                        "country": cobj["country"],
                        "category": cat,
                        "guide_tier": "wikivoyage",
                        "guide_label": "Wikivoyage Pick",
                        "source": "wikivoyage",
                        "price_tier": 2 if is_sleep else 1,
                        "price_label": "$$" if is_sleep else "$",
                        "est_cost_usd": 140 if is_sleep else 20,
                        "cuisine_or_type": f"Wikivoyage {tval.title()}",
                        "lat": round(la, 6),
                        "lon": round(lo, 6),
                        "address": clean_str(row.get(addr_c)) if addr_c else f"{cobj['name']}, {cobj['country']}",
                        "summary": trim_summary(row.get(desc_c) if desc_c else ""),
                        "url": clean_str(row.get(url_c)) if url_c else "",
                    }
                )
                if is_sleep:
                    cobj["counts"]["hotels"] += 1
                else:
                    cobj["counts"]["attractions"] += 1
                wv_used += 1

        source_stats["wikivoyage"] = {
            "label": "Wikivoyage Curated Listings",
            "raw_rows": len(df_w),
            "indexed_rows": wv_used,
            "file": wikivoyage_path.name,
        }
    else:
        source_stats["wikivoyage"] = {
            "label": "Wikivoyage Curated Listings",
            "raw_rows": 0,
            "indexed_rows": 0,
            "file": "wikivoyage_en.csv (skipped - mirror unreachable)",
        }

    # =========================================================================
    # 7. WIKIDATA + WIKIMEDIA PAGEVIEWS ENRICHED LANDMARKS
    # =========================================================================
    landmarks_dir = RAW_DIR / "landmarks"
    wikidata_path = landmarks_dir / "wikidata_landmarks.json"
    overture_json_path = landmarks_dir / "overture_places.json"
    wikidata_used = 0
    overture_used = 0

    if wikidata_path.exists():
        try:
            wd_items = json.loads(wikidata_path.read_text(encoding="utf-8"))
        except Exception:
            wd_items = []
        for rec in wd_items:
            slug = clean_str(rec.get("city_slug"))
            if slug not in city_index.cities:
                slug = city_index.match_by_coords(safe_float(rec.get("lat")), safe_float(rec.get("lon"))) or ""
            if not slug or slug not in city_index.cities:
                continue
            cobj = city_index.cities[slug]
            name = clean_str(rec.get("name"))
            if not name:
                continue
            tier = clean_str(rec.get("guide_tier")) or "notable_sight"
            label = clean_str(rec.get("guide_label")) or "Notable Sight"
            views = int(safe_float(rec.get("annual_views")) or 0)
            la = safe_float(rec.get("lat")) or cobj["lat"]
            lo = safe_float(rec.get("lon")) or cobj["lon"]

            places_by_city[slug].append(
                {
                    "id": unique_id(f"wd-{slug}-{slugify(name)}"),
                    "name": name,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "attraction",
                    "guide_tier": tier,
                    "guide_label": label,
                    "source": "wikidata",
                    "sources": ["wikidata"],
                    "badges": [label],
                    "annual_views": views,
                    "price_tier": 1,
                    "price_label": "$",
                    "est_cost_usd": 20,
                    "cuisine_or_type": clean_str(rec.get("type_label")) or "Landmark",
                    "lat": round(la, 6),
                    "lon": round(lo, 6),
                    "address": f"{cobj['name']}, {cobj['country']}",
                    "summary": trim_summary(rec.get("summary") or rec.get("description") or ""),
                    "url": clean_str(rec.get("url")) or clean_str(rec.get("wiki_url")),
                }
            )
            wikidata_used += 1

        source_stats["wikidata"] = {
            "label": "Wikidata Landmarks + Pageviews",
            "raw_rows": len(wd_items),
            "indexed_rows": wikidata_used,
            "file": "landmarks/wikidata_landmarks.json",
        }

    # =========================================================================
    # 8. OVERTURE MAPS CURATED ACTIVITIES (DUCKDB S3 EXTRACT)
    # =========================================================================
    if overture_json_path.exists():
        try:
            ov_items = json.loads(overture_json_path.read_text(encoding="utf-8"))
        except Exception:
            ov_items = []
        for rec in ov_items:
            slug = clean_str(rec.get("city_slug"))
            if slug not in city_index.cities:
                slug = city_index.match_by_coords(safe_float(rec.get("lat")), safe_float(rec.get("lon"))) or ""
            if not slug or slug not in city_index.cities:
                continue
            cobj = city_index.cities[slug]
            name = clean_str(rec.get("name"))
            if not name:
                continue
            la = safe_float(rec.get("lat")) or cobj["lat"]
            lo = safe_float(rec.get("lon")) or cobj["lon"]
            type_label = clean_str(rec.get("type_label")) or "Curated Activity"

            # Infer sensible price tier for experiential activities (spas/theme parks/opera -> $$)
            tl = type_label.lower()
            is_mod = any(k in tl for k in ("spa", "onsen", "theme park", "amusement", "opera", "theater", "theatre", "concert", "aquarium", "zoo", "winery"))
            p_tier = 2 if is_mod else 1
            p_label = "$$" if p_tier == 2 else "$"
            est_cost = 65 if p_tier == 2 else 20

            places_by_city[slug].append(
                {
                    "id": unique_id(f"ov-{slug}-{slugify(name)}"),
                    "name": name,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "attraction",
                    "guide_tier": "curated_activity",
                    "guide_label": "Curated Activity",
                    "source": "overture",
                    "sources": ["overture"],
                    "badges": ["Curated Activity"],
                    "price_tier": p_tier,
                    "price_label": p_label,
                    "est_cost_usd": est_cost,
                    "cuisine_or_type": type_label,
                    "lat": round(la, 6),
                    "lon": round(lo, 6),
                    "address": clean_str(rec.get("address")) or f"{cobj['name']}, {cobj['country']}",
                    "summary": trim_summary(rec.get("summary") or f"{type_label} in {cobj['name']}."),
                    "url": clean_str(rec.get("url")),
                }
            )
            overture_used += 1

        source_stats["overture"] = {
            "label": "Overture Maps Activities",
            "raw_rows": len(ov_items),
            "indexed_rows": overture_used,
            "file": "landmarks/overture_places.parquet",
        }

    # =========================================================================
    # 8B. EXPANDED STAYS SOURCES (Overture Lodging, Wikivoyage Sleep, OSM Hostels, Nuitée)
    # =========================================================================
    stays_dir = RAW_DIR / "stays"
    stays_sources_cfg = [
        ("overture_stays", "Overture Maps Lodging", stays_dir / "overture_stays.json"),
        ("wikivoyage_sleep", "Wikivoyage Sleep Tiers", stays_dir / "wikivoyage_stays.json"),
        ("osm_hostels", "OpenStreetMap Hostels (Staged)", stays_dir / "osm_hostels.json"),
        ("nuitee", "Nuitée Connect (LiteAPI)", stays_dir / "nuitee_stays.json"),
    ]
    for src_key, src_label, fpath in stays_sources_cfg:
        if not fpath.exists():
            continue
        try:
            items = json.loads(fpath.read_text(encoding="utf-8"))
        except Exception:
            items = []
        used = 0
        for rec in items:
            slug = clean_str(rec.get("city_slug"))
            if slug not in city_index.cities:
                slug = city_index.match_by_coords(safe_float(rec.get("lat")), safe_float(rec.get("lon"))) or ""
            if not slug or slug not in city_index.cities:
                continue
            cobj = city_index.cities[slug]
            name = clean_str(rec.get("name"))
            if not name:
                continue

            seg = clean_str(rec.get("stay_segment")) or "budget_gem"
            vis = "staged" if seg == "hostel" else "published"
            g_tier = clean_str(rec.get("guide_tier")) or ("hostel_pick" if seg == "hostel" else "budget_gem")
            g_label = clean_str(rec.get("guide_label")) or ("Curated Hostel" if seg == "hostel" else "Budget Gem")
            p_tier = int(safe_float(rec.get("price_tier")) or (1 if seg == "hostel" else 2))
            p_label = clean_str(rec.get("price_label")) or ("$" * max(1, min(4, p_tier)))
            est_cost = int(safe_float(rec.get("est_cost_usd")) or 150)
            src_name = clean_str(rec.get("source")) or src_key
            badges = rec.get("badges") if isinstance(rec.get("badges"), list) and rec.get("badges") else [g_label]
            raw_la = safe_float(rec.get("lat"))
            raw_lo = safe_float(rec.get("lon"))
            has_stay_coords = (
                raw_la is not None and raw_lo is not None
                and not (abs(raw_la) < 1e-5 and abs(raw_lo) < 1e-5)
            )
            la = raw_la if has_stay_coords else cobj["lat"]
            lo = raw_lo if has_stay_coords else cobj["lon"]

            places_by_city[slug].append(
                {
                    "id": unique_id(f"stay-{src_name}-{slug}-{slugify(name)}"),
                    "name": name,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "hotel",
                    "stay_segment": seg,
                    "visibility": "published" if vis != "staged" else "staged",
                    "guide_tier": g_tier,
                    "guide_label": g_label,
                    "source": src_name,
                    "sources": [src_name],
                    "badges": badges,
                    "price_tier": p_tier,
                    "price_label": p_label,
                    "est_cost_usd": est_cost,
                    "guest_rating": safe_float(rec.get("guest_rating")),
                    "review_count": int(safe_float(rec.get("review_count")) or 0) or None,
                    "image_url": clean_str(rec.get("image_url")) or None,
                    "cuisine_or_type": clean_str(rec.get("cuisine_or_type")) or g_label,
                    "lat": round(la, 6),
                    "lon": round(lo, 6),
                    "approx_location": not has_stay_coords,
                    "address": clean_str(rec.get("address")) or f"{cobj['name']}, {cobj['country']}",
                    "summary": trim_summary(rec.get("summary") or f"{g_label} in {cobj['name']}."),
                    "url": clean_str(rec.get("url")),
                }
            )
            used += 1

        if src_key != "osm_hostels" or include_hostels:
            source_stats[src_key] = {
                "label": src_label,
                "raw_rows": len(items),
                "indexed_rows": used,
                "file": f"stays/{fpath.name}",
            }

    # =========================================================================
    # 9. SPATIAL + NAME DEDUPLICATION, COORDINATE GUARDRAILS & VOLUME RANKING
    # =========================================================================
    geocode_cache_path = stays_dir / "geocode_cache.json"
    geocode_cache: dict[str, Any] = {}
    if geocode_cache_path.exists():
        try:
            geocode_cache = json.loads(geocode_cache_path.read_text(encoding="utf-8"))
        except Exception:
            geocode_cache = {}

    all_cities: list[dict[str, Any]] = []
    staged_hostels_by_city: dict[str, list[dict[str, Any]]] = {}
    staged_hostels_index: list[dict[str, Any]] = []
    total_dups_merged = 0
    total_stay_dups_merged = 0
    total_approx_flagged = 0
    total_outliers_flagged = 0
    per_city_dedup_stats: dict[str, dict[str, int]] = {}
    published_stay_totals = {"flagship_luxury": 0, "boutique_design": 0, "budget_gem": 0}

    for slug, cobj in city_index.cities.items():
        raw_places = places_by_city.get(slug, [])
        if not raw_places:
            continue

        # Apply optional cached Nominatim coordinates to ungeocoded places before deduplication
        if geocode_cache:
            for p in raw_places:
                if p.get("approx_location"):
                    gkey = f"{slug}::{norm_text(p.get('name', ''))}"
                    hit = geocode_cache.get(gkey)
                    if isinstance(hit, dict) and hit.get("lat") is not None and hit.get("lon") is not None:
                        gla, glo = safe_float(hit.get("lat")), safe_float(hit.get("lon"))
                        if gla is not None and glo is not None and haversine_km(cobj["lat"], cobj["lon"], gla, glo) <= 40.0:
                            p["lat"] = round(gla, 6)
                            p["lon"] = round(glo, 6)
                            p["approx_location"] = False
                            if hit.get("address") and p.get("address") == f"{cobj['name']}, {cobj['country']}":
                                p["address"] = clean_str(hit["address"])

        places, attr_dups = deduplicate_city_attractions(raw_places)
        places, stay_dups = deduplicate_city_stays(places)
        total_dups_merged += attr_dups
        total_stay_dups_merged += stay_dups

        # Coordinate validation & outlier guardrail (> 40 km from median valid cluster)
        valid_lats = sorted(
            float(p["lat"]) for p in places
            if not p.get("approx_location")
            and p.get("lat") is not None and p.get("lon") is not None
            and not (abs(float(p["lat"])) < 1e-5 and abs(float(p["lon"])) < 1e-5)
        )
        valid_lons = sorted(
            float(p["lon"]) for p in places
            if not p.get("approx_location")
            and p.get("lat") is not None and p.get("lon") is not None
            and not (abs(float(p["lat"])) < 1e-5 and abs(float(p["lon"])) < 1e-5)
        )
        med_lat = valid_lats[len(valid_lats) // 2] if valid_lats else cobj["lat"]
        med_lon = valid_lons[len(valid_lons) // 2] if valid_lons else cobj["lon"]

        for p in places:
            la = safe_float(p.get("lat"))
            lo = safe_float(p.get("lon"))
            is_zero = la is None or lo is None or (abs(la) < 1e-5 and abs(lo) < 1e-5)
            is_approx = bool(p.get("approx_location")) or is_zero
            is_outlier = False
            if not is_approx and haversine_km(med_lat, med_lon, la, lo) > 40.0:
                is_outlier = True
                is_approx = True
                total_outliers_flagged += 1
            p["approx_location"] = is_approx
            if is_outlier:
                p["coord_outlier"] = True
            if is_approx:
                total_approx_flagged += 1

        # Separate strictly staged hostels from published items
        staged_hostels = [p for p in places if p.get("stay_segment") == "hostel" or p.get("visibility") == "staged"]
        if staged_hostels:
            staged_hostels_by_city[slug] = staged_hostels
            staged_hostels_index.append(
                {
                    "slug": slug,
                    "name": cobj["name"],
                    "country": cobj["country"],
                    "lat": cobj["lat"],
                    "lon": cobj["lon"],
                    "hostel_count": len(staged_hostels),
                    "hoscar_count": sum(1 for h in staged_hostels if h.get("guide_tier") == "hoscar_award"),
                }
            )

        if include_hostels:
            public_places = places
        else:
            public_places = [p for p in places if p.get("visibility") != "staged" and p.get("stay_segment") != "hostel"]

        if not public_places:
            continue

        places_by_city[slug] = public_places

        # Recompute exact published counts (hostels strictly excluded when include_hostels=False)
        cnt = cobj["counts"]
        pub_hotels = [p for p in public_places if p["category"] == "hotel"]
        cnt["hotels"] = len(pub_hotels)
        cnt["hotels_luxury"] = sum(1 for p in pub_hotels if p.get("stay_segment") == "flagship_luxury")
        cnt["hotels_boutique"] = sum(1 for p in pub_hotels if p.get("stay_segment") == "boutique_design")
        cnt["hotels_budget_gem"] = sum(1 for p in pub_hotels if p.get("stay_segment") == "budget_gem")
        published_stay_totals["flagship_luxury"] += cnt["hotels_luxury"]
        published_stay_totals["boutique_design"] += cnt["hotels_boutique"]
        published_stay_totals["budget_gem"] += cnt["hotels_budget_gem"]

        cnt["restaurants"] = sum(1 for p in public_places if p["category"] == "restaurant")
        cnt["attractions"] = sum(1 for p in public_places if p["category"] == "attraction")
        cnt["unesco_total"] = sum(
            1 for p in public_places if p["category"] == "attraction" and "unesco" in (p.get("sources") or [p.get("source")])
        )
        cnt["iconic_total"] = sum(
            1 for p in public_places if p.get("guide_tier") == "iconic_landmark" or "Iconic Landmark" in (p.get("badges") or [])
        )

        per_city_dedup_stats[slug] = {
            "dups_merged": attr_dups,
            "stay_dups_merged": stay_dups,
            "staged_hostels": len(staged_hostels),
            "unesco": sum(1 for p in public_places if p["category"] == "attraction" and "unesco" in (p.get("sources") or [p.get("source")])),
            "wikidata": sum(1 for p in public_places if p["category"] == "attraction" and "wikidata" in (p.get("sources") or [p.get("source")])),
            "overture": sum(1 for p in public_places if p["category"] == "attraction" and "overture" in (p.get("sources") or [p.get("source")])),
        }

        cobj["volume_score"] = cnt["restaurants"] + cnt["attractions"]
        cobj["total_places"] = len(public_places)

        # Build fallback highlight pill if Pearl had no match for this city
        if not cobj["pearl_highlight"]:
            hl = []
            if cnt["stars_total"] > 0:
                hl.append(f"{cnt['stars_total']} Michelin Stars")
            if cnt["iconic_total"] > 0:
                hl.append(f"{cnt['iconic_total']} Iconic Landmarks")
            elif cnt["unesco_total"] > 0:
                hl.append(f"{cnt['unesco_total']} UNESCO Sites")
            if cnt["hotels"] > 0:
                hl.append(f"{cnt['hotels']} Curated Stays")
            cobj["pearl_highlight"] = " · ".join(hl) if hl else f"{cnt['restaurants']} Curated Picks"

        all_cities.append(cobj)

    # Rank by volume_score descending (tie-break by total_places, stars_total, name)
    all_cities.sort(
        key=lambda c: (-c["volume_score"], -c["total_places"], -c["counts"]["stars_total"], c["name"])
    )

    popular_assigned = 0
    for cobj in all_cities:
        if popular_assigned < TOP_POPULAR_COUNT and cobj["volume_score"] >= POPULAR_MIN_VOLUME:
            cobj["is_popular"] = True
            popular_assigned += 1
        else:
            cobj["is_popular"] = False

    # Write output files cleanly
    if CITIES_DIR.exists():
        shutil.rmtree(CITIES_DIR)
    CITIES_DIR.mkdir(parents=True, exist_ok=True)

    total_indexed_places = 0
    for cobj in all_cities:
        slug = cobj["slug"]
        city_places = places_by_city[slug]
        total_indexed_places += len(city_places)
        out_path = CITIES_DIR / f"{slug}.json"
        out_path.write_text(
            json.dumps(city_places, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    cities_index_path = PROCESSED_DIR / "cities_index.json"
    cities_index_path.write_text(
        json.dumps(all_cities, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    # Read fetch timestamps if present
    fetch_meta_path = RAW_DIR / "_fetch_meta.json"
    fetch_meta = {}
    if fetch_meta_path.exists():
        try:
            fetch_meta = json.loads(fetch_meta_path.read_text(encoding="utf-8"))
        except Exception:
            fetch_meta = {}

    manifest = {
        "schema_version": "1.2.0",
        "built_at": datetime.now(timezone.utc).isoformat(),
        "fetched_at": fetch_meta.get("fetched_at"),
        "spatial_match_km": SPATIAL_MATCH_KM,
        "dedup_radius_m": 100.0,
        "duplicates_merged": total_dups_merged,
        "stay_duplicates_merged": total_stay_dups_merged,
        "popular_hubs_count": popular_assigned,
        "total_cities": len(all_cities),
        "total_places": total_indexed_places,
        "published_hotels_by_segment": published_stay_totals,
        "sources": source_stats,
    }
    (PROCESSED_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    # Write strictly isolated staged hostels OUTSIDE public/data/
    if STAGED_DIR.exists():
        shutil.rmtree(STAGED_DIR)
    STAGED_HOSTELS_DIR.mkdir(parents=True, exist_ok=True)
    staged_hostels_index.sort(key=lambda x: (-x["hostel_count"], x["name"]))
    for slug, hlist in staged_hostels_by_city.items():
        (STAGED_HOSTELS_DIR / f"{slug}.json").write_text(
            json.dumps(hlist, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
    (STAGED_DIR / "hostels_index.json").write_text(
        json.dumps(staged_hostels_index, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    total_staged_hostels = sum(len(v) for v in staged_hostels_by_city.values())
    total_hoscar_hostels = sum(x["hoscar_count"] for x in staged_hostels_index)
    (STAGED_DIR / "manifest.json").write_text(
        json.dumps(
            {
                "built_at": datetime.now(timezone.utc).isoformat(),
                "visibility": "staged",
                "included_in_public": include_hostels,
                "total_staged_hostels": total_staged_hostels,
                "total_hoscar_winners": total_hoscar_hostels,
                "cities_with_hostels": len(staged_hostels_index),
            },
            indent=2,
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    # Mirror published data (cities_index.json, manifest.json, cities/) -> public/data/
    # Copy separated hostel JSONs to public/data/hostels/ for lazy Backpacker / opt-in loading
    if PUBLIC_DATA_DIR.exists():
        shutil.rmtree(PUBLIC_DATA_DIR)
    PUBLIC_DATA_DIR.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROCESSED_DIR / "manifest.json", PUBLIC_DATA_DIR / "manifest.json")
    shutil.copy2(PROCESSED_DIR / "cities_index.json", PUBLIC_DATA_DIR / "cities_index.json")
    shutil.copytree(CITIES_DIR, PUBLIC_DATA_DIR / "cities")
    if STAGED_HOSTELS_DIR.exists():
        shutil.copytree(STAGED_HOSTELS_DIR, PUBLIC_DATA_DIR / "hostels")
        if (STAGED_DIR / "hostels_index.json").exists():
            shutil.copy2(STAGED_DIR / "hostels_index.json", PUBLIC_DATA_DIR / "hostels" / "index.json")

    # Hook in Social Buzz index builder if cached Monid social data exists
    raw_social_dir = RAW_DIR / "social"
    if raw_social_dir.exists() and any(p.is_dir() for p in raw_social_dir.iterdir()):
        try:
            import importlib.util
            spec = importlib.util.spec_from_file_location("build_social_index", ROOT / "scripts" / "02b_build_social_index.py")
            if spec and spec.loader:
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                mod.main()
        except Exception as exc:
            log.warning("Social index hook skipped: %s", exc)

    log.info(
        "ETL complete: %d published places across %d cities (%d Popular Hubs; %d stay dups merged; %d hostels staged privately).",
        total_indexed_places,
        len(all_cities),
        popular_assigned,
        total_stay_dups_merged,
        total_staged_hostels,
    )

    print("\nTop 10 Popular Hubs — Published Stays Breakdown & Privately Staged Hostels:")
    print("-" * 108)
    print(
        f"{'#':<3} {'CITY':<16} {'COUNTRY':<15} {'HOTELS':>7} {'LUXURY':>7} {'BOUTIQ':>7} "
        f"{'BUDGET':>7} {'STAGED_H':>9} {'DINING':>7} {'SIGHTS':>7}"
    )
    print("-" * 108)
    for idx, c in enumerate(all_cities[:10], 1):
        cnt = c["counts"]
        ds = per_city_dedup_stats.get(c["slug"], {})
        print(
            f"{idx:<3} {c['name'][:15]:<16} {c['country'][:14]:<15} "
            f"{cnt['hotels']:>7} {cnt['hotels_luxury']:>7} {cnt['hotels_boutique']:>7} "
            f"{cnt['hotels_budget_gem']:>7} {ds.get('staged_hostels', 0):>9} "
            f"{cnt['restaurants']:>7} {cnt['attractions']:>7}"
        )
    print("-" * 108 + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

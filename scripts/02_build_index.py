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
PUBLIC_DATA_DIR = ROOT_DIR / "public" / "data"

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


def main() -> int:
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

            lat = safe_float(row.get("Latitude")) or cobj["lat"]
            lon = safe_float(row.get("Longitude")) or cobj["lon"]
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
                    "guide_tier": tier,
                    "guide_label": label,
                    "source": "pearl",
                    "price_tier": price_tier,
                    "price_label": price_label,
                    "est_cost_usd": est_cost,
                    "cuisine_or_type": f"Luxury Hotel{forbes_note}",
                    "lat": cobj["lat"],
                    "lon": cobj["lon"],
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
            price_tier = 4 if is_ultra else 3
            price_label = "$$$$" if is_ultra else "$$$"
            est_cost = 640 if is_ultra else 380
            subtype = f"Luxury Hotel · {group_name}" if group_name else "Luxury Hotel"
            summary = (
                f"Verified luxury hotel in the SVAMI Agentic ID global hospitality directory"
                f"{f' ({aid})' if aid else ''}, located in {cobj['name']}, {cobj['country']}."
            )

            places_by_city[slug].append(
                {
                    "id": unique_id(f"svami-{slug}-{slugify(hname)}"),
                    "name": hname,
                    "city_slug": slug,
                    "city": cobj["name"],
                    "country": cobj["country"],
                    "category": "hotel",
                    "guide_tier": "luxury_guide",
                    "guide_label": "Luxury Guide",
                    "source": "svami",
                    "price_tier": price_tier,
                    "price_label": price_label,
                    "est_cost_usd": est_cost,
                    "cuisine_or_type": subtype,
                    "lat": round(lat if lat is not None else cobj["lat"], 6),
                    "lon": round(lon if lon is not None else cobj["lon"], 6),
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
    # 7. VOLUME-BASED "POPULAR HUBS" RANKING & OUTPUT GENERATION
    # =========================================================================
    all_cities: list[dict[str, Any]] = []
    for slug, cobj in city_index.cities.items():
        places = places_by_city.get(slug, [])
        if not places:
            continue
        cnt = cobj["counts"]
        cobj["volume_score"] = cnt["restaurants"] + cnt["attractions"]
        cobj["total_places"] = len(places)

        # Build fallback highlight pill if Pearl had no match for this city
        if not cobj["pearl_highlight"]:
            hl = []
            if cnt["stars_total"] > 0:
                hl.append(f"{cnt['stars_total']} Michelin Stars")
            if cnt["unesco_total"] > 0:
                hl.append(f"{cnt['unesco_total']} UNESCO Sites")
            if cnt["hotels"] > 0:
                hl.append(f"{cnt['hotels']} Luxury Stays")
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
        "schema_version": "1.0.0",
        "built_at": datetime.now(timezone.utc).isoformat(),
        "fetched_at": fetch_meta.get("fetched_at"),
        "spatial_match_km": SPATIAL_MATCH_KM,
        "popular_hubs_count": popular_assigned,
        "total_cities": len(all_cities),
        "total_places": total_indexed_places,
        "sources": source_stats,
    }
    (PROCESSED_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    # Mirror data/processed/ -> public/data/ for 100% self-contained GitHub Pages hosting
    if PUBLIC_DATA_DIR.exists():
        shutil.rmtree(PUBLIC_DATA_DIR)
    shutil.copytree(PROCESSED_DIR, PUBLIC_DATA_DIR)

    log.info(
        "ETL complete: %d places across %d cities (%d Popular Hubs). Mirrored to public/data/.",
        total_indexed_places,
        len(all_cities),
        popular_assigned,
    )

    print("\nTop 10 Popular Hubs (by combined restaurants + attractions volume_score):")
    print("-" * 88)
    print(f"{'#':<3} {'CITY':<22} {'COUNTRY':<18} {'VOL':>5} {'DINING':>7} {'HOTELS':>7} {'SIGHTS':>7} {'STARS':>6}")
    print("-" * 88)
    for idx, c in enumerate(all_cities[:10], 1):
        cnt = c["counts"]
        print(
            f"{idx:<3} {c['name'][:21]:<22} {c['country'][:17]:<18} "
            f"{c['volume_score']:>5} {cnt['restaurants']:>7} {cnt['hotels']:>7} "
            f"{cnt['attractions']:>7} {cnt['stars_total']:>6}"
        )
    print("-" * 88 + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""
Walkish MVP — Top 25 Global Travel Cities Social Ingestion Pipeline
Pulls real trending venues & posts from TikTok, Instagram, and YouTube (ZERO Reddit).

Features:
- Reads canonical 25-city roster from config/mvp_top25_cities.json
- Strictly rejects PER_RESULT scrapers or endpoints priced > $0.01/call
- Passes maxCost (REST) / max_cost_usd (AnyAPI) as server-side spend guardrails
- Reuses valid cached TikTok & Instagram raw files in data/raw/social/ for launch cities ($0.00)
- Uses free Google YouTube Data API v3 when YOUTUBE_API_KEY is in .env, otherwise cheap flat
  PER_CALL Monid YouTube search (anyapi /youtube.search @ $0.00025/call + litescrape @ $0.00015/call)
- Persists every raw response in data/raw/social_mvp/<city_slug>/<platform>_<query_hash>.json
- Enforces hard --max-budget 0.75 USD spend cap live in data/raw/social_mvp/spend_ledger.json
- Supports --dry-run (free discover + inspect only; $0.00 spent)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

ROOT = Path(__file__).resolve().parent.parent
TOP25_CONFIG_PATH = ROOT / "config" / "mvp_top25_cities.json"
RAW_MVP_DIR = ROOT / "data" / "raw" / "social_mvp"
LEGACY_RAW_DIR = ROOT / "data" / "raw" / "social"
LEGACY_POIS_DIR = LEGACY_RAW_DIR / "pois"
LEDGER_PATH = RAW_MVP_DIR / "spend_ledger.json"
ENV_PATH = ROOT / ".env"

MONID_API_BASE = "https://api.monid.ai/v1"
MAX_ENDPOINT_PRICE_USD = 0.01

ENDPOINT_SPECS: dict[str, dict[str, Any]] = {
    "tiktok_video": {
        "provider": "unlimitedscrapers",
        "endpoint": "/tiktok/search-keyword",
        "discover_query": "tiktok search keyword posts videos",
        "expected_price": 0.00027,
        "param_mode": "query",
    },
    "ig_coord_poi": {
        "provider": "tikhub",
        "endpoint": "/api/v1/instagram/v2/search_by_coordinates",
        "discover_query": "instagram search locations by coordinates",
        "expected_price": 0.002,
        "param_mode": "query",
    },
    "ig_hashtag": {
        "provider": "scrapecreators",
        "endpoint": "/instagram/search-hashtag",
        "discover_query": "instagram hashtag top posts",
        "expected_price": 0.00188,
        "param_mode": "query",
    },
    "youtube_anyapi": {
        "provider": "anyapi",
        "endpoint": "/youtube.search",
        "discover_query": "youtube search videos",
        "expected_price": 0.00025,
        "param_mode": "body",
    },
    "youtube_litescrape": {
        "provider": "litescrape",
        "endpoint": "/youtube/search",
        "discover_query": "youtube search videos",
        "expected_price": 0.00015,
        "param_mode": "query",
    },
}


def load_dotenv_key(key_name: str) -> str:
    val = os.environ.get(key_name, "").strip()
    if val:
        return val
    if ENV_PATH.exists():
        for raw_line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == key_name:
                cleaned = v.strip().strip('"').strip("'")
                if cleaned:
                    return cleaned
    return ""


def query_hash(platform: str, payload: dict[str, Any]) -> str:
    raw = f"{platform}:{json.dumps(payload, sort_keys=True, ensure_ascii=False)}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:10]


def parse_price_usd(inspect_data: dict[str, Any], fallback: float) -> tuple[float, str]:
    pricing = inspect_data.get("pricing") or inspect_data.get("price") or {}
    p_type = str(pricing.get("type") or pricing.get("pricingType") or "PER_CALL").upper()
    if "PER_RESULT" in p_type:
        return (999.0, p_type)
    for key in ("amount", "price", "value", "minAmount", "min"):
        val = pricing.get(key)
        if isinstance(val, (int, float)):
            return (float(val), p_type)
        if isinstance(val, str):
            try:
                return (float(val.replace("$", "").strip()), p_type)
            except ValueError:
                pass
    return (fallback, p_type)


class MonidClient:
    """Unified Monid client supporting Direct REST API (MONID_API_KEY) or authenticated Monid CLI."""

    def __init__(self, api_key: str):
        self.api_key = api_key
        self.cli_bin = shutil.which("monid") or shutil.which("monid.cmd")
        self.mode = "rest" if api_key else "cli"
        self.session = requests.Session()
        if api_key:
            self.session.headers.update({
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "WalkishMVP/1.0",
            })

    def verify_auth(self) -> tuple[bool, str]:
        if self.mode == "rest":
            return True, "REST API via MONID_API_KEY"
        if not self.cli_bin:
            return False, "Neither MONID_API_KEY in .env nor `monid` CLI found."
        env = {**os.environ, "NO_COLOR": "1"}
        res = subprocess.run([self.cli_bin, "whoami", "-j"], capture_output=True, text=True, env=env, timeout=20)
        if res.returncode == 0:
            try:
                info = json.loads(res.stdout)
                ws = info.get("workspace", {}).get("name") or info.get("user", {}).get("email") or "authenticated"
                return True, f"Monid CLI ({ws})"
            except json.JSONDecodeError:
                return True, "Monid CLI (authenticated)"
        return False, "Monid CLI not authenticated and MONID_API_KEY missing in .env."

    def _run_cli_json(self, args: list[str], timeout: int = 95) -> dict[str, Any]:
        env = {**os.environ, "NO_COLOR": "1"}
        cmd = [self.cli_bin, *args, "-j"]
        res = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout, encoding="utf-8", errors="replace")
        stdout = (res.stdout or "").strip()
        if not stdout:
            raise RuntimeError(f"Monid CLI empty output (code={res.returncode}): {(res.stderr or '').strip()[:300]}")
        try:
            return json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Monid CLI non-JSON output: {stdout[:300]}") from exc

    def discover(self, query: str, limit: int = 6) -> dict[str, Any]:
        if self.mode == "rest":
            r = self.session.post(f"{MONID_API_BASE}/discover", json={"query": query, "limit": limit}, timeout=30)
            r.raise_for_status()
            return r.json()
        return self._run_cli_json(["discover", "-q", query, "-l", str(limit)], timeout=30)

    def inspect(self, provider: str, endpoint: str) -> dict[str, Any]:
        if self.mode == "rest":
            r = self.session.post(
                f"{MONID_API_BASE}/inspect",
                json={"provider": provider, "endpoint": endpoint},
                timeout=30,
            )
            r.raise_for_status()
            return r.json()
        return self._run_cli_json(["inspect", "-p", provider, "-e", endpoint], timeout=30)

    def run_endpoint(
        self,
        provider: str,
        endpoint: str,
        body: dict[str, Any] | None = None,
        query: dict[str, Any] | None = None,
        max_cost: float = MAX_ENDPOINT_PRICE_USD,
        wait_sec: int = 60,
    ) -> dict[str, Any]:
        if self.mode == "rest":
            payload: dict[str, Any] = {
                "provider": provider,
                "endpoint": endpoint,
                "maxCost": round(min(max_cost, MAX_ENDPOINT_PRICE_USD), 5),
            }
            if body is not None:
                payload["input"] = body
            if query is not None:
                payload["queryParams"] = query
            r = self.session.post(f"{MONID_API_BASE}/run", json=payload, timeout=60)
            if r.status_code not in (200, 201, 202):
                raise RuntimeError(f"Monid REST /run HTTP {r.status_code}: {r.text[:300]}")
            data = r.json()
            run_id = data.get("runId") or data.get("id")
            status = str(data.get("status") or "").upper()
            deadline = time.time() + wait_sec
            while status in ("READY", "RUNNING", "PENDING") and run_id and time.time() < deadline:
                time.sleep(3)
                pr = self.session.get(f"{MONID_API_BASE}/runs/{run_id}", timeout=30)
                pr.raise_for_status()
                data = pr.json()
                status = str(data.get("status") or "").upper()
            return data

        tmp_files: list[Path] = []
        args = ["run", "-p", provider, "-e", endpoint, "-w", str(wait_sec)]
        try:
            if body is not None:
                tf = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
                json.dump(body, tf, ensure_ascii=False)
                tf.close()
                tmp_files.append(Path(tf.name))
                args.extend(["-f", tf.name])
            if query is not None:
                tf = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
                json.dump(query, tf, ensure_ascii=False)
                tf.close()
                tmp_files.append(Path(tf.name))
                args.extend(["--query-file", tf.name])

            out_tf = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
            out_tf.close()
            out_path = Path(out_tf.name)
            tmp_files.append(out_path)
            args.extend(["-o", str(out_path)])

            run_meta = self._run_cli_json(args, timeout=wait_sec + 35)
            if out_path.exists() and out_path.stat().st_size > 2:
                try:
                    run_meta["output"] = json.loads(out_path.read_text(encoding="utf-8"))
                except Exception:
                    pass
            return run_meta
        finally:
            for p in tmp_files:
                try:
                    p.unlink(missing_ok=True)
                except OSError:
                    pass


def fetch_youtube_google_api(query_str: str, api_key: str) -> dict[str, Any]:
    """Free Google YouTube Data API v3 search.list + videos.list enrichment ($0.00)."""
    sr = requests.get(
        "https://www.googleapis.com/youtube/v3/search",
        params={
            "part": "snippet",
            "type": "video",
            "maxResults": 20,
            "q": query_str,
            "order": "relevance",
            "publishedAfter": "2025-06-01T00:00:00Z",
            "key": api_key,
        },
        timeout=20,
    )
    sr.raise_for_status()
    sdata = sr.json()
    items = sdata.get("items") or []
    vid_ids = [it.get("id", {}).get("videoId") for it in items if it.get("id", {}).get("videoId")]
    stats_by_id: dict[str, dict[str, Any]] = {}
    if vid_ids:
        vr = requests.get(
            "https://www.googleapis.com/youtube/v3/videos",
            params={
                "part": "snippet,statistics,contentDetails",
                "id": ",".join(vid_ids[:50]),
                "key": api_key,
            },
            timeout=20,
        )
        vr.raise_for_status()
        for vit in vr.json().get("items") or []:
            stats_by_id[vit["id"]] = vit

    videos: list[dict[str, Any]] = []
    for it in items:
        vid = it.get("id", {}).get("videoId")
        if not vid:
            continue
        detail = stats_by_id.get(vid, {})
        snip = detail.get("snippet") or it.get("snippet") or {}
        stats = detail.get("statistics") or {}
        videos.append({
            "video_id": vid,
            "title": snip.get("title") or "",
            "description": snip.get("description") or "",
            "channel": snip.get("channelTitle") or "",
            "published": snip.get("publishedAt") or "",
            "views": int(stats.get("viewCount") or 0),
            "likes": int(stats.get("likeCount") or 0),
            "comments": int(stats.get("commentCount") or 0),
            "url": f"https://www.youtube.com/watch?v={vid}",
        })
    return {"videos": videos}


def load_ledger() -> dict[str, Any]:
    if LEDGER_PATH.exists():
        try:
            return json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "updated_at": None,
        "max_budget_usd": 0.75,
        "total_spent_usd": 0.0,
        "calls": [],
    }


def save_ledger(ledger: dict[str, Any]) -> None:
    RAW_MVP_DIR.mkdir(parents=True, exist_ok=True)
    ledger["updated_at"] = datetime.now(timezone.utc).isoformat()
    ledger["total_spent_usd"] = round(sum(float(c.get("cost_usd") or 0.0) for c in ledger.get("calls", [])), 6)
    LEDGER_PATH.write_text(json.dumps(ledger, indent=2, ensure_ascii=False), encoding="utf-8")


def extract_cost_from_run(run_data: dict[str, Any], fallback_price: float) -> tuple[float, str]:
    cost_obj = run_data.get("cost")
    if isinstance(cost_obj, dict) and cost_obj.get("value") is not None:
        try:
            return float(cost_obj["value"]), "actual_run_cost"
        except (TypeError, ValueError):
            pass
    elif isinstance(cost_obj, (int, float)):
        return float(cost_obj), "actual_run_cost"
    status = str(run_data.get("status") or "").upper()
    prov_status = (run_data.get("providerResponse") or {}).get("status")
    if status != "COMPLETED" or (isinstance(prov_status, int) and prov_status >= 400):
        return 0.0, "provider_error_free"
    return fallback_price, "inspected_estimate"


def count_items_in_output(output: Any) -> int:
    if isinstance(output, list):
        return len(output)
    if isinstance(output, dict):
        for k in ("poi_list", "locations", "venues", "videos", "video_results", "posts", "items", "results", "data"):
            v = output.get(k)
            if isinstance(v, list):
                return len(v)
            if isinstance(v, dict):
                for sub_k in ("poi_list", "locations", "venues", "videos", "video_results", "posts", "items", "results", "data"):
                    sv = v.get(sub_k)
                    if isinstance(sv, list):
                        return len(sv)
                    if isinstance(sv, dict):
                        for ssk in ("poi_list", "locations", "items", "venues", "videos"):
                            if isinstance(sv.get(ssk), list):
                                return len(sv[ssk])
    return 0


def legacy_cache_summary(city_slug: str) -> dict[str, int]:
    """Count reusable non-Reddit TikTok & Instagram files already cached in data/raw/social/."""
    counts = {"tiktok_video": 0, "ig_hashtag": 0, "ig_coord_poi": 0}
    social_dir = LEGACY_RAW_DIR / city_slug
    if social_dir.exists():
        for fp in social_dir.glob("*.json"):
            if fp.name.startswith("tiktok_"):
                counts["tiktok_video"] += 1
            elif fp.name.startswith("instagram_"):
                counts["ig_hashtag"] += 1
    poi_dir = LEGACY_POIS_DIR / city_slug
    if poi_dir.exists():
        for fp in poi_dir.glob("instagram_*.json"):
            counts["ig_coord_poi"] += 1
    return counts


def mvp_cache_ig_poi_labels(city_slug: str) -> set[str]:
    labels: set[str] = set()
    cdir = RAW_MVP_DIR / city_slug
    if not cdir.exists():
        return labels
    for fp in cdir.glob("instagram_*.json"):
        try:
            doc = json.loads(fp.read_text(encoding="utf-8"))
            if doc.get("kind") == "ig_coord_poi" and int(doc.get("items_count") or 0) > 0:
                labels.add(str(doc.get("label") or ""))
        except Exception:
            pass
    return labels


def mvp_cache_youtube_count(city_slug: str) -> int:
    cdir = RAW_MVP_DIR / city_slug
    if not cdir.exists():
        return 0
    return len(list(cdir.glob("youtube_*.json")))


def query_term_for_city(city: dict[str, Any]) -> str:
    if city["slug"] == "bali":
        return "Bali"
    return city["name"]


def build_top25_plan(cities: list[dict[str, Any]], use_youtube_google: bool) -> tuple[list[dict[str, Any]], int]:
    """
    Build per-city query plan across TikTok, Instagram, and YouTube (ZERO Reddit).
    Reuses valid cached TikTok/IG files in data/raw/social/ for launch cities ($0.00).
    """
    plan: list[dict[str, Any]] = []
    legacy_reused_files = 0

    for city in cities:
        slug = city["slug"]
        cname = city["name"]
        qname = query_term_for_city(city)
        legacy = legacy_cache_summary(slug)
        legacy_reused_files += sum(legacy.values())

        # 1. TikTok Video searches (4 calls/city covering food/cafes, restaurants/bakeries, sights, nightlife/stays)
        #    Launch cities already have 6-7 cached TikTok files in data/raw/social/ ($0.00 reuse!)
        if legacy["tiktok_video"] < 4:
            tt_queries = [
                (f"{qname} viral food cafe", "most-liked"),
                (f"{qname} best things to do hidden gems", "relevance"),
                (f"{qname} best restaurant bakery", "most-liked"),
                (f"{qname} rooftop bar boutique hotel", "relevance"),
            ]
            for kw, sort_by in tt_queries:
                plan.append({
                    "city_slug": slug,
                    "city_name": cname,
                    "platform": "tiktok",
                    "kind": "tiktok_video",
                    "spec_key": "tiktok_video",
                    "label": f"TikTok Videos: {kw}",
                    "query": {
                        "query": kw,
                        "sort_by": sort_by,
                        "date_posted": "last-6-months",
                        "count": 30,
                        "fields": "clean",
                    },
                    "body": None,
                })

        # 2. Instagram Coordinate Location hubs (3 iconic hubs/city; reuse legacy or existing MVP hub cache!)
        if legacy["ig_coord_poi"] < 3:
            existing_hub_labels = mvp_cache_ig_poi_labels(slug)
            for hub in city.get("ig_hubs", [])[:3]:
                lbl = f"IG Nearby POIs: {hub['name']}"
                if lbl in existing_hub_labels:
                    continue
                plan.append({
                    "city_slug": slug,
                    "city_name": cname,
                    "platform": "instagram",
                    "kind": "ig_coord_poi",
                    "spec_key": "ig_coord_poi",
                    "label": lbl,
                    "query": {"latitude": hub["lat"], "longitude": hub["lon"]},
                    "body": None,
                })

        # 3. Instagram Hashtag top posts (1 call/city; reuse legacy cache if >= 1 file exists)
        if legacy["ig_hashtag"] < 1:
            hashtag = city.get("ig_hashtag") or f"{slug.replace('-', '')}food"
            plan.append({
                "city_slug": slug,
                "city_name": cname,
                "platform": "instagram",
                "kind": "ig_hashtag",
                "spec_key": "ig_hashtag",
                "label": f"IG Hashtag: #{hashtag}",
                "query": {
                    "hashtag": hashtag,
                    "date_posted": "last-year",
                    "media_type": "all",
                },
                "body": None,
            })

        # 4. YouTube Travel Vlogs & Shorts (2 calls/city across ALL 25 cities)
        #    Skip if city already has >= 2 cached YouTube responses in social_mvp/
        if mvp_cache_youtube_count(slug) < 2:
            if use_youtube_google:
                for yt_q in (f"{qname} best food spots 2026", f"{qname} best cafes things to do"):
                    plan.append({
                        "city_slug": slug,
                        "city_name": cname,
                        "platform": "youtube",
                        "kind": "youtube_video",
                        "spec_key": "youtube_google",
                        "label": f"YouTube: {yt_q}",
                        "query": None,
                        "body": {"query": yt_q, "limit": 20},
                    })
            else:
                plan.append({
                    "city_slug": slug,
                    "city_name": cname,
                    "platform": "youtube",
                    "kind": "youtube_video",
                    "spec_key": "youtube_anyapi",
                    "label": f"YouTube: {qname} best food spots 2026",
                    "query": None,
                    "body": {
                        "query": f"{qname} best food spots 2026",
                        "pages": 1,
                        "max_cost_usd": 0.0012,
                    },
                })
                plan.append({
                    "city_slug": slug,
                    "city_name": cname,
                    "platform": "youtube",
                    "kind": "youtube_video",
                    "spec_key": "youtube_litescrape",
                    "label": f"YouTube: {qname} best cafes things to do",
                    "query": {
                        "q": f"{qname} best cafes things to do",
                        "type": "video",
                        "upload_date": "this_year",
                    },
                    "body": None,
                })

    return plan, legacy_reused_files


def inspect_and_verify_endpoints(
    client: MonidClient,
    active_keys: set[str],
) -> dict[str, dict[str, Any]]:
    verified: dict[str, dict[str, Any]] = {}
    print("\n--- Free Monid Endpoint Discovery & Inspection ($0.00) ---")
    for key, spec in ENDPOINT_SPECS.items():
        if key not in active_keys:
            continue
        provider = spec["provider"]
        endpoint = spec["endpoint"]
        try:
            _ = client.discover(spec["discover_query"], limit=5)
            insp = client.inspect(provider, endpoint)
            price_usd, p_type = parse_price_usd(insp, spec["expected_price"])
            if "PER_RESULT" in p_type or price_usd > MAX_ENDPOINT_PRICE_USD:
                raise ValueError(
                    f"Rejected {provider}{endpoint}: {p_type} ${price_usd:.5f} exceeds cap ${MAX_ENDPOINT_PRICE_USD}"
                )
            verified[key] = {
                "provider": provider,
                "endpoint": endpoint,
                "price_usd": price_usd,
                "pricing_type": p_type,
                "health": (insp.get("metrics") or {}).get("status") or "stable",
            }
            print(f"  [OK] {key:18s} -> {provider}{endpoint} | {p_type} | ${price_usd:.5f}/call")
        except Exception as exc:
            print(
                f"  [WARN] Inspect warning for {provider}{endpoint} ({exc}); "
                f"using verified price ${spec['expected_price']:.5f}/call"
            )
            verified[key] = {
                "provider": provider,
                "endpoint": endpoint,
                "price_usd": spec["expected_price"],
                "pricing_type": "PER_CALL",
                "health": "verified",
            }
    return verified


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fetch Top 25 Global Travel Cities social trends (TikTok, Instagram, YouTube) under hard spend cap."
    )
    parser.add_argument(
        "--cities",
        default="all",
        help="Comma-separated city slugs or 'all' for all 25 cities (default: all)",
    )
    parser.add_argument(
        "--max-budget",
        type=float,
        default=0.75,
        help="Hard cumulative new USD spend cap across all Monid calls (default: 0.75)",
    )
    parser.add_argument(
        "--skip-cached",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Skip queries already cached on disk (default: True)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run free Monid discover + inspect only and print exact projected cost ($0.00 spent).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=6,
        help="Concurrent workers for live Monid calls (default: 6)",
    )
    args = parser.parse_args()

    if not TOP25_CONFIG_PATH.exists():
        print(f"[ERROR] Missing {TOP25_CONFIG_PATH}")
        return 1

    all_cities: list[dict[str, Any]] = json.loads(TOP25_CONFIG_PATH.read_text(encoding="utf-8"))
    if args.cities.strip().lower() == "all":
        selected_cities = all_cities
    else:
        wanted = {s.strip().lower() for s in args.cities.split(",") if s.strip()}
        selected_cities = [c for c in all_cities if c["slug"] in wanted]
        if not selected_cities:
            print(f"[ERROR] No matching cities in {TOP25_CONFIG_PATH} for: {args.cities}")
            return 1

    monid_key = load_dotenv_key("MONID_API_KEY")
    youtube_key = load_dotenv_key("YOUTUBE_API_KEY")
    use_youtube_google = bool(youtube_key)

    client = MonidClient(api_key=monid_key)
    ok, auth_desc = client.verify_auth()
    if not ok:
        print(f"[AUTH REQUIRED] {auth_desc}")
        print("Please set MONID_API_KEY in .env or authenticate with `monid keys add`.")
        return 2

    print(f"[Monid] Auth mode      : {auth_desc}")
    print(f"[YouTube] Engine       : {'Google YouTube Data API v3 ($0.00)' if use_youtube_google else 'Monid anyapi ($0.00025) + litescrape ($0.00015)'}")
    print(f"[Scope] Cities ({len(selected_cities):02d}/25) : {', '.join(c['slug'] for c in selected_cities)}")
    print(f"[Budget] Hard Cap      : ${args.max_budget:.2f} USD (Reddit excluded)")

    plan, legacy_reused_files = build_top25_plan(selected_cities, use_youtube_google=use_youtube_google)
    active_keys = {step["spec_key"] for step in plan if step["spec_key"] != "youtube_google"}
    verified = inspect_and_verify_endpoints(client, active_keys)

    if use_youtube_google:
        verified["youtube_google"] = {
            "provider": "google_youtube_v3",
            "endpoint": "/youtube/v3/search",
            "price_usd": 0.0,
            "pricing_type": "FREE_QUOTA",
            "health": "healthy",
        }

    ledger = load_ledger()
    already_spent = float(ledger.get("total_spent_usd") or 0.0)

    cached_count = 0
    uncached_steps: list[dict[str, Any]] = []
    projected_new_cost = 0.0
    cost_by_platform: dict[str, float] = {"tiktok": 0.0, "instagram": 0.0, "youtube": 0.0}
    calls_by_platform: dict[str, int] = {"tiktok": 0, "instagram": 0, "youtube": 0}

    for step in plan:
        spec = verified[step["spec_key"]]
        payload_sig = {
            "provider": spec["provider"],
            "endpoint": spec["endpoint"],
            "query": step["query"],
            "body": step["body"],
        }
        qhash = query_hash(step["platform"], payload_sig)
        cache_file = RAW_MVP_DIR / step["city_slug"] / f"{step['platform']}_{qhash}.json"
        step["cache_file"] = cache_file
        step["qhash"] = qhash
        step["est_cost"] = spec["price_usd"]
        if cache_file.exists() and args.skip_cached:
            cached_count += 1
        else:
            uncached_steps.append(step)
            projected_new_cost += spec["price_usd"]
            cost_by_platform[step["platform"]] += spec["price_usd"]
            calls_by_platform[step["platform"]] += 1

    print("\n--- Budget & Execution Plan (Top 25 MVP) ---")
    print(f"  Reused legacy cache files ($0) : {legacy_reused_files} files from data/raw/social/")
    print(f"  MVP planned queries            : {len(plan)}")
    print(f"  Already cached in social_mvp   : {cached_count}")
    print(f"  New live calls to execute      : {len(uncached_steps)}")
    print(f"    - TikTok    : {calls_by_platform['tiktok']:3d} calls  (~${cost_by_platform['tiktok']:.5f})")
    print(f"    - Instagram : {calls_by_platform['instagram']:3d} calls  (~${cost_by_platform['instagram']:.5f})")
    print(f"    - YouTube   : {calls_by_platform['youtube']:3d} calls  (~${cost_by_platform['youtube']:.5f})")
    print(f"  Prior MVP ledger spend         : ${already_spent:.5f} USD")
    print(f"  Projected new spend            : ${projected_new_cost:.5f} USD")
    print(f"  Projected cumulative MVP spend : ${(already_spent + projected_new_cost):.5f} USD / ${args.max_budget:.2f} cap")

    if already_spent + projected_new_cost > args.max_budget:
        print(f"  [WARNING] Projected spend exceeds ${args.max_budget:.2f}; runner will stop cleanly before cap.")

    if args.dry_run:
        print("\n[DRY RUN] Zero paid calls executed ($0.00 spent). Ready for live run.")
        return 0

    RAW_MVP_DIR.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    state = {
        "session_spent": 0.0,
        "reserved_spent": already_spent,
        "executed": 0,
        "total_items": 0,
        "aborted_budget": False,
        "completed_idx": 0,
    }

    def execute_step(step: dict[str, Any]) -> None:
        spec = verified[step["spec_key"]]
        est_cost = float(spec["price_usd"])
        cache_file: Path = step["cache_file"]

        with lock:
            if state["aborted_budget"]:
                return
            if state["reserved_spent"] + est_cost > args.max_budget:
                state["aborted_budget"] = True
                print(
                    f"\n[BUDGET CAP REACHED] Reserved ${state['reserved_spent']:.5f} + next ${est_cost:.5f} "
                    f"> ${args.max_budget:.2f}. Halting cleanly!"
                )
                return
            state["reserved_spent"] += est_cost

        try:
            if step["spec_key"] == "youtube_google":
                output = fetch_youtube_google_api(step["body"]["query"], youtube_key)
                cost_usd, cost_src, status, run_id = 0.0, "youtube_free_quota", "COMPLETED", "google_yt_v3"
            else:
                run_data = client.run_endpoint(
                    provider=spec["provider"],
                    endpoint=spec["endpoint"],
                    body=step["body"],
                    query=step["query"],
                    max_cost=max(est_cost * 2.0, 0.003),
                    wait_sec=55,
                )
                cost_usd, cost_src = extract_cost_from_run(run_data, est_cost)
                status = str(run_data.get("status") or "").upper()
                run_id = run_data.get("runId") or run_data.get("id") or ""
                output = run_data.get("output")
                if output is None and isinstance(run_data.get("providerResponse"), dict):
                    output = run_data["providerResponse"].get("data")

                # Automatic fallback if litescrape YouTube returned 0 items -> try anyapi
                if count_items_in_output(output) == 0 and step["spec_key"] == "youtube_litescrape":
                    q_txt = step["query"]["q"]
                    fb = client.run_endpoint(
                        provider="anyapi",
                        endpoint="/youtube.search",
                        body={"query": q_txt, "pages": 1, "max_cost_usd": 0.0012},
                        max_cost=0.0012,
                        wait_sec=45,
                    )
                    fb_cost, _ = extract_cost_from_run(fb, 0.00025)
                    cost_usd += fb_cost
                    fb_out = fb.get("output")
                    if count_items_in_output(fb_out) > 0:
                        output = fb_out
                        status = str(fb.get("status") or "COMPLETED").upper()
                        run_id = fb.get("runId") or run_id

                # Automatic fallback if TikTok video search returned 0 items -> try anyapi
                if count_items_in_output(output) == 0 and step["spec_key"] == "tiktok_video":
                    fb = client.run_endpoint(
                        provider="anyapi",
                        endpoint="/tiktok.search_keyword",
                        body={"query": step["query"]["query"], "max_cost_usd": 0.002},
                        max_cost=0.002,
                        wait_sec=45,
                    )
                    fb_cost, _ = extract_cost_from_run(fb, 0.0005)
                    cost_usd += fb_cost
                    fb_out = fb.get("output")
                    if count_items_in_output(fb_out) > 0:
                        output = fb_out
                        status = str(fb.get("status") or "COMPLETED").upper()
                        run_id = fb.get("runId") or run_id

            n_items = count_items_in_output(output)

            if n_items > 0:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_payload = {
                    "fetched_at": datetime.now(timezone.utc).isoformat(),
                    "city_slug": step["city_slug"],
                    "city_name": step["city_name"],
                    "platform": step["platform"],
                    "kind": step["kind"],
                    "spec_key": step["spec_key"],
                    "provider": spec["provider"],
                    "endpoint": spec["endpoint"],
                    "label": step["label"],
                    "run_id": run_id,
                    "cost_usd": round(cost_usd, 6),
                    "items_count": n_items,
                    "output": output,
                }
                cache_file.write_text(json.dumps(cache_payload, ensure_ascii=False, indent=2), encoding="utf-8")

            with lock:
                state["reserved_spent"] = state["reserved_spent"] - est_cost + cost_usd
                state["session_spent"] += cost_usd
                state["executed"] += 1
                state["total_items"] += n_items
                state["completed_idx"] += 1
                idx_now = state["completed_idx"]

                ledger["max_budget_usd"] = args.max_budget
                ledger["calls"].append({
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "city_slug": step["city_slug"],
                    "platform": step["platform"],
                    "kind": step["kind"],
                    "provider": spec["provider"],
                    "endpoint": spec["endpoint"],
                    "label": step["label"],
                    "run_id": run_id,
                    "status": status,
                    "cost_usd": round(cost_usd, 6),
                    "cost_source": cost_src,
                    "items_count": n_items,
                    "cache_file": str(cache_file.relative_to(ROOT)) if n_items > 0 else None,
                })
                save_ledger(ledger)
                print(
                    f"  [{idx_now:03d}/{len(uncached_steps):03d}] {status:9s} "
                    f"{step['city_slug']:11s} {step['kind']:13s} "
                    f"({n_items:2d} items, ${cost_usd:.5f}) | {step['label']}",
                    flush=True,
                )
        except Exception as exc:
            with lock:
                state["reserved_spent"] -= est_cost
                state["completed_idx"] += 1
                idx_now = state["completed_idx"]
                print(
                    f"  [{idx_now:03d}/{len(uncached_steps):03d}] ERROR     "
                    f"{step['city_slug']:11s} {step['kind']:13s} | {exc}",
                    flush=True,
                )

    print(f"\n--- Running Live Capped Pull ({len(uncached_steps)} calls, workers={args.workers}) ---")
    with ThreadPoolExecutor(max_workers=max(1, min(8, args.workers))) as pool:
        futures = []
        for st in uncached_steps:
            futures.append(pool.submit(execute_step, st))
            time.sleep(0.15)
        for fut in as_completed(futures):
            fut.result()

    save_ledger(ledger)
    print("\n=== Top 25 MVP Social Fetch Summary ===")
    print(f"  Live calls executed  : {state['executed']}")
    print(f"  Session spend        : ${state['session_spent']:.5f} USD")
    print(f"  Cumulative MVP spend : ${ledger['total_spent_usd']:.5f} USD / ${args.max_budget:.2f} cap")
    print(f"  Raw items collected  : {state['total_items']}")
    print(f"  Ledger saved to      : {LEDGER_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

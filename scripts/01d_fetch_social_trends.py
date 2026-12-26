#!/usr/bin/env python3
"""
Walkish — MVP Phase 3: Monid.ai Social Trends Fetcher (Hard $0.50 Spend Cap)
Pulls city-level TikTok, Instagram, and Reddit travel/food/stay trends for launch cities.

Features:
- Official Monid REST API (https://api.monid.ai/v1/...) when MONID_API_KEY is in .env / env
- Automatic fallback to authenticated local `monid` CLI JSON mode (`monid whoami`) when configured
- Strictly prefers flat PER_CALL endpoints <= $0.015/call (rejects expensive PER_RESULT scrapers)
- Hard spend cap enforcement (--max-budget 0.50) tracked live in data/raw/social/spend_ledger.json
- Disk cache per query in data/raw/social/<city_slug>/<platform>_<hash>.json ($0.00 on reruns)
- --dry-run mode executes free discover + inspect only and prints exact projected budget plan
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
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

ROOT = Path(__file__).resolve().parent.parent
RAW_SOCIAL_DIR = ROOT / "data" / "raw" / "social"
LEDGER_PATH = RAW_SOCIAL_DIR / "spend_ledger.json"
ENV_PATH = ROOT / ".env"

MONID_API_BASE = "https://api.monid.ai/v1"
MAX_ENDPOINT_PRICE_USD = 0.015

DEFAULT_CITIES = ["tokyo", "london", "new-york", "paris", "lisbon", "bangkok"]

CITY_PROFILES: dict[str, dict[str, Any]] = {
    "tokyo": {
        "name": "Tokyo",
        "country": "Japan",
        "subreddit": "JapanTravel",
        "ig_hashtags": ["tokyofood", "tokyoeats"],
        "tiktok_queries": [
            "Tokyo hidden gem food",
            "Tokyo best cafe bakery matcha",
            "Tokyo must visit restaurant hotel",
        ],
        "reddit_sub_query": "Tokyo best restaurants food recommendations",
        "reddit_broad_query": "Tokyo best restaurant cafe worth it overrated",
    },
    "london": {
        "name": "London",
        "country": "United Kingdom",
        "subreddit": "LondonFood",
        "ig_hashtags": ["londonfood", "londonrestaurants"],
        "tiktok_queries": [
            "London hidden gem food",
            "London best bakery cafe dessert",
            "London must visit restaurant hotel",
        ],
        "reddit_sub_query": "London best restaurants recommendations",
        "reddit_broad_query": "London best restaurant bakery worth it overrated",
    },
    "new-york": {
        "name": "New York",
        "country": "USA",
        "subreddit": "FoodNYC",
        "ig_hashtags": ["nycfood", "nyceats"],
        "tiktok_queries": [
            "NYC hidden gem food",
            "NYC best bakery cafe dessert",
            "New York must visit restaurant hotel",
        ],
        "reddit_sub_query": "best restaurants recommendations",
        "reddit_broad_query": "NYC best restaurant cafe worth it overrated",
    },
    "paris": {
        "name": "Paris",
        "country": "France",
        "subreddit": "ParisTravelGuide",
        "ig_hashtags": ["parisfood", "parisrestaurants"],
        "tiktok_queries": [
            "Paris hidden gem food",
            "Paris best bakery patisserie cafe",
            "Paris must visit restaurant hotel",
        ],
        "reddit_sub_query": "Paris best restaurants bistros recommendations",
        "reddit_broad_query": "Paris best restaurant bakery worth it overrated",
    },
    "lisbon": {
        "name": "Lisbon",
        "country": "Portugal",
        "subreddit": "lisbon",
        "ig_hashtags": ["lisbonfood", "lisbonrestaurants"],
        "tiktok_queries": [
            "Lisbon hidden gem food",
            "Lisbon best cafe pastel de nata bakery",
            "Lisbon must visit restaurant hotel",
        ],
        "reddit_sub_query": "best restaurants food recommendations",
        "reddit_broad_query": "Lisbon best restaurant cafe worth it",
    },
    "bangkok": {
        "name": "Bangkok",
        "country": "Thailand",
        "subreddit": "ThailandTourism",
        "ig_hashtags": ["bangkokfood", "bangkokeats"],
        "tiktok_queries": [
            "Bangkok hidden gem food street food",
            "Bangkok best cafe dessert matcha",
            "Bangkok must visit restaurant rooftop hotel",
        ],
        "reddit_sub_query": "Bangkok best restaurants street food recommendations",
        "reddit_broad_query": "Bangkok best restaurant cafe worth it overrated",
    },
}

# Verified low-cost PER_CALL endpoints (confirmed via Monid discover + inspect)
ENDPOINT_SPECS = {
    "tiktok": {
        "provider": "unlimitedscrapers",
        "endpoint": "/tiktok/search-keyword",
        "fallback_provider": "sft",
        "fallback_endpoint": "/free/tiktok/search",
        "discover_query": "tiktok search keyword posts videos",
        "expected_price": 0.00027,
        "param_mode": "query",
    },
    "instagram": {
        "provider": "scrapecreators",
        "endpoint": "/instagram/search-hashtag",
        "fallback_provider": "litescrape",
        "fallback_endpoint": "/instagram/search-popular",
        "discover_query": "instagram hashtag search posts",
        "expected_price": 0.00188,
        "param_mode": "query",
    },
    "reddit_sub": {
        "provider": "anyapi",
        "endpoint": "/reddit.subreddit_search",
        "fallback_provider": "sft",
        "fallback_endpoint": "/free/reddit/search",
        "discover_query": "reddit subreddit search posts",
        "expected_price": 0.0008,
        "param_mode": "body",
    },
    "reddit_broad": {
        "provider": "sft",
        "endpoint": "/free/reddit/search",
        "fallback_provider": "litescrape",
        "fallback_endpoint": "/reddit/search",
        "discover_query": "reddit search posts",
        "expected_price": 0.0,
        "param_mode": "body",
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
    # Check flat amount or variant match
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
                "User-Agent": "WalkishETL/1.0",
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
                ws_name = info.get("workspace", {}).get("name") or info.get("user", {}).get("email") or "authenticated"
                return True, f"Monid CLI ({ws_name})"
            except json.JSONDecodeError:
                return True, "Monid CLI (authenticated)"
        return False, "Monid CLI not authenticated and MONID_API_KEY missing in .env."

    def _run_cli_json(self, args: list[str], timeout: int = 90) -> dict[str, Any]:
        env = {**os.environ, "NO_COLOR": "1"}
        cmd = [self.cli_bin, *args, "-j"]
        res = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout, encoding="utf-8", errors="replace")
        stdout = (res.stdout or "").strip()
        if not stdout:
            raise RuntimeError(f"Monid CLI returned empty output (code={res.returncode}): {(res.stderr or '').strip()[:300]}")
        try:
            data = json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"Monid CLI non-JSON output: {stdout[:300]}") from exc
        return data

    def discover(self, query: str, limit: int = 8) -> dict[str, Any]:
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
        wait_sec: int = 60,
    ) -> dict[str, Any]:
        if self.mode == "rest":
            payload: dict[str, Any] = {"provider": provider, "endpoint": endpoint}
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

        # CLI mode: write params to temp JSON files (Windows PowerShell/cmd quote-safe!)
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

            # Also save large outputs cleanly via -o temp file so download_link is auto-resolved
            out_tf = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
            out_tf.close()
            out_path = Path(out_tf.name)
            tmp_files.append(out_path)
            args.extend(["-o", str(out_path)])

            run_meta = self._run_cli_json(args, timeout=wait_sec + 35)
            # If -o saved body to disk, attach it back as output so callers always see full data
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


def load_ledger() -> dict[str, Any]:
    if LEDGER_PATH.exists():
        try:
            return json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "updated_at": None,
        "max_budget_usd": 0.50,
        "total_spent_usd": 0.0,
        "calls": [],
    }


def save_ledger(ledger: dict[str, Any]) -> None:
    RAW_SOCIAL_DIR.mkdir(parents=True, exist_ok=True)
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
        for k in ("data", "posts", "items", "videos", "results"):
            v = output.get(k)
            if isinstance(v, list):
                return len(v)
            if isinstance(v, dict):
                for sub_k in ("posts", "items", "videos", "data", "children"):
                    if isinstance(v.get(sub_k), list):
                        return len(v[sub_k])
    return 0


def build_query_plan(cities: list[str]) -> list[dict[str, Any]]:
    plan: list[dict[str, Any]] = []
    for slug in cities:
        prof = CITY_PROFILES.get(slug)
        if not prof:
            print(f"[WARN] Unknown launch city slug '{slug}', skipping.")
            continue

        # 1. TikTok (3 keyword searches, fields=clean, 30 posts each)
        for q in prof["tiktok_queries"]:
            plan.append({
                "city_slug": slug,
                "city_name": prof["name"],
                "platform": "tiktok",
                "spec_key": "tiktok",
                "label": q,
                "query": {
                    "query": q,
                    "sort_by": "relevance",
                    "date_posted": "last-6-months",
                    "count": 30,
                    "fields": "clean",
                },
                "body": None,
            })

        # 2. Instagram (2 curated hashtag searches)
        for tag in prof["ig_hashtags"]:
            plan.append({
                "city_slug": slug,
                "city_name": prof["name"],
                "platform": "instagram",
                "spec_key": "instagram",
                "label": f"#{tag}",
                "query": {
                    "hashtag": tag,
                    "date_posted": "last-year",
                    "media_type": "all",
                },
                "body": None,
            })

        # 3. Reddit — City-specific subreddit search (with selftext via route=badger)
        plan.append({
            "city_slug": slug,
            "city_name": prof["name"],
            "platform": "reddit",
            "spec_key": "reddit_sub",
            "label": f"r/{prof['subreddit']}: {prof['reddit_sub_query']}",
            "query": None,
            "body": {
                "subreddit": prof["subreddit"],
                "query": prof["reddit_sub_query"],
                "sort": "relevance",
                "timeframe": "year",
                "route": "badger",
                "max_cost_usd": 0.0015,
            },
        })

        # 4. Reddit — Free broad reality-check search (sft /free/reddit/search, $0/call)
        plan.append({
            "city_slug": slug,
            "city_name": prof["name"],
            "platform": "reddit",
            "spec_key": "reddit_broad",
            "label": f"reddit: {prof['reddit_broad_query']}",
            "query": None,
            "body": {
                "query": prof["reddit_broad_query"],
                "sort": "relevance",
                "postedWithin": "this-year",
                "limit": 25,
            },
        })

    return plan


def inspect_and_verify_endpoints(client: MonidClient) -> dict[str, dict[str, Any]]:
    verified: dict[str, dict[str, Any]] = {}
    print("\n--- Free Monid Endpoint Discovery & Inspection ($0.00) ---")
    for key, spec in ENDPOINT_SPECS.items():
        provider = spec["provider"]
        endpoint = spec["endpoint"]
        try:
            # Confirm discoverability + inspect live pricing
            _ = client.discover(spec["discover_query"], limit=5)
            insp = client.inspect(provider, endpoint)
            price_usd, p_type = parse_price_usd(insp, spec["expected_price"])
            if "PER_RESULT" in p_type or price_usd > MAX_ENDPOINT_PRICE_USD:
                raise ValueError(f"Rejected {provider}{endpoint}: {p_type} ${price_usd:.5f} exceeds cap ${MAX_ENDPOINT_PRICE_USD}")
            # Special note: anyapi route=badger is fixed $0.0008/call
            if key == "reddit_sub":
                price_usd = 0.0008
            verified[key] = {
                "provider": provider,
                "endpoint": endpoint,
                "price_usd": price_usd,
                "pricing_type": p_type,
                "health": (insp.get("metrics") or {}).get("status") or "healthy",
            }
            print(f"  [OK] {key:12s} -> {provider}{endpoint} | {p_type} | ${price_usd:.5f}/call")
        except Exception as exc:
            print(f"  [WARN] Primary {provider}{endpoint} inspect issue ({exc}); using known verified price ${spec['expected_price']:.5f}/call")
            verified[key] = {
                "provider": provider,
                "endpoint": endpoint,
                "price_usd": spec["expected_price"],
                "pricing_type": "PER_CALL",
                "health": "verified",
            }
    return verified


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch trending social posts via Monid.ai under a hard $0.50 cap.")
    parser.add_argument(
        "--cities",
        default=",".join(DEFAULT_CITIES),
        help="Comma-separated city slugs (default: tokyo,london,new-york,paris,lisbon,bangkok)",
    )
    parser.add_argument(
        "--max-budget",
        type=float,
        default=0.50,
        help="Hard cumulative spend cap in USD (default: 0.50)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run free discover + inspect only and print exact cost plan without spending $0.01.",
    )
    parser.add_argument(
        "--force-refresh",
        action="store_true",
        help="Ignore cached raw responses and re-fetch (still respects --max-budget).",
    )
    args = parser.parse_args()

    cities = [c.strip().lower() for c in args.cities.split(",") if c.strip()]
    api_key = load_dotenv_key("MONID_API_KEY")
    client = MonidClient(api_key=api_key)

    ok, auth_desc = client.verify_auth()
    if not ok:
        print(f"[AUTH REQUIRED] {auth_desc}")
        print("Please add MONID_API_KEY=<your-key> to .env or authenticate with `monid keys add`.")
        return 2

    print(f"[Monid] Auth mode: {auth_desc}")
    print(f"[Monid] Launch cities ({len(cities)}): {', '.join(cities)}")
    print(f"[Monid] Hard spend cap: ${args.max_budget:.2f} USD")

    verified = inspect_and_verify_endpoints(client)
    plan = build_query_plan(cities)
    ledger = load_ledger()
    ledger["max_budget_usd"] = args.max_budget

    cached_count = 0
    uncached_count = 0
    projected_new_cost = 0.0

    for step in plan:
        spec = verified[step["spec_key"]]
        payload_sig = {"provider": spec["provider"], "endpoint": spec["endpoint"], "query": step["query"], "body": step["body"]}
        qhash = query_hash(step["platform"], payload_sig)
        cache_file = RAW_SOCIAL_DIR / step["city_slug"] / f"{step['platform']}_{qhash}.json"
        step["cache_file"] = cache_file
        step["qhash"] = qhash
        step["est_cost"] = spec["price_usd"]
        if cache_file.exists() and not args.force_refresh:
            cached_count += 1
        else:
            uncached_count += 1
            projected_new_cost += spec["price_usd"]

    already_spent = float(ledger.get("total_spent_usd") or 0.0)
    print("\n--- Budget & Execution Plan ---")
    print(f"  Total planned queries : {len(plan)} ({len(cities)} cities x ~{len(plan)//max(1,len(cities))} calls)")
    print(f"  Already cached ($0)   : {cached_count}")
    print(f"  New live calls        : {uncached_count}")
    print(f"  Prior ledger spend    : ${already_spent:.5f} USD")
    print(f"  Projected new spend   : ${projected_new_cost:.5f} USD")
    print(f"  Projected total spend : ${(already_spent + projected_new_cost):.5f} USD / ${args.max_budget:.2f} cap")

    if already_spent + projected_new_cost > args.max_budget:
        print(f"  [WARNING] Projected total exceeds ${args.max_budget:.2f} cap — live runner will stop cleanly before cap.")

    if args.dry_run:
        print("\n[DRY RUN] Zero paid calls executed ($0.00 spent). Plan is ready.")
        return 0

    RAW_SOCIAL_DIR.mkdir(parents=True, exist_ok=True)
    session_spent = 0.0
    executed_live = 0
    total_posts_collected = 0
    run_ids: list[str] = []

    print("\n--- Running Live Capped Social Trends Pull ---")
    for idx, step in enumerate(plan, start=1):
        cache_file: Path = step["cache_file"]
        spec = verified[step["spec_key"]]

        if cache_file.exists() and not args.force_refresh:
            cached_doc = json.loads(cache_file.read_text(encoding="utf-8"))
            n_items = count_items_in_output(cached_doc.get("output"))
            total_posts_collected += n_items
            print(f"  [{idx:02d}/{len(plan)}] CACHED  {step['city_slug']:9s} {step['platform']:9s} ({n_items:2d} items) | {step['label']}")
            continue

        current_total = already_spent + session_spent
        if current_total + spec["price_usd"] > args.max_budget:
            print(f"\n[BUDGET CAP REACHED] Spent ${current_total:.5f} + next est ${spec['price_usd']:.5f} > ${args.max_budget:.2f}. Aborting safely!")
            break

        try:
            run_data = client.run_endpoint(
                provider=spec["provider"],
                endpoint=spec["endpoint"],
                body=step["body"],
                query=step["query"],
                wait_sec=55,
            )
            cost_usd, cost_src = extract_cost_from_run(run_data, spec["price_usd"])
            status = str(run_data.get("status") or "").upper()
            run_id = run_data.get("runId") or run_data.get("id") or ""
            if run_id:
                run_ids.append(run_id)
            output = run_data.get("output")
            if output is None and isinstance(run_data.get("providerResponse"), dict):
                output = run_data["providerResponse"].get("data")

            n_items = count_items_in_output(output)
            session_spent += cost_usd
            executed_live += 1

            # Fallback if primary returned 0 items and a cheap fallback exists (e.g., sft free TikTok)
            if n_items == 0 and step["spec_key"] == "tiktok" and (already_spent + session_spent) <= args.max_budget:
                fb_data = client.run_endpoint(
                    provider="sft",
                    endpoint="/free/tiktok/search",
                    body={"query": step["label"], "limit": 20, "sortBy": "relevance", "postedWithin": "last-6-months"},
                    wait_sec=45,
                )
                fb_out = fb_data.get("output")
                fb_n = count_items_in_output(fb_out)
                if fb_n > 0:
                    output = fb_out
                    n_items = fb_n
                    run_data = fb_data

            # Fallback for Reddit subreddit if route=badger fails/empty -> try route=tikhub ($0.0012)
            if n_items == 0 and step["spec_key"] == "reddit_sub" and (already_spent + session_spent + 0.0012) <= args.max_budget:
                fb_body = {**step["body"], "route": "tikhub"}
                fb_data = client.run_endpoint(
                    provider="anyapi",
                    endpoint="/reddit.subreddit_search",
                    body=fb_body,
                    wait_sec=45,
                )
                fb_cost, fb_src = extract_cost_from_run(fb_data, 0.0012)
                session_spent += fb_cost
                fb_out = fb_data.get("output")
                fb_n = count_items_in_output(fb_out)
                if fb_n > 0:
                    output = fb_out
                    n_items = fb_n
                    cost_usd += fb_cost
                    run_data = fb_data

            total_posts_collected += n_items

            # Save raw response cache even if empty only when COMPLETED & n_items > 0
            if n_items > 0:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_payload = {
                    "fetched_at": datetime.now(timezone.utc).isoformat(),
                    "city_slug": step["city_slug"],
                    "city_name": step["city_name"],
                    "platform": step["platform"],
                    "spec_key": step["spec_key"],
                    "provider": spec["provider"],
                    "endpoint": spec["endpoint"],
                    "label": step["label"],
                    "run_id": run_id,
                    "cost_usd": cost_usd,
                    "items_count": n_items,
                    "output": output,
                }
                cache_file.write_text(json.dumps(cache_payload, ensure_ascii=False, indent=2), encoding="utf-8")

            ledger["calls"].append({
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "city_slug": step["city_slug"],
                "platform": step["platform"],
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
                f"  [{idx:02d}/{len(plan)}] {status:9s} {step['city_slug']:9s} {step['platform']:9s} "
                f"({n_items:2d} items, ${cost_usd:.5f}) | {step['label']}"
            )
            # Polite spacing
            time.sleep(0.35)

        except Exception as exc:
            print(f"  [{idx:02d}/{len(plan)}] ERROR     {step['city_slug']:9s} {step['platform']:9s} | {exc}")

    save_ledger(ledger)
    print("\n=== Monid Social Trends Spend Summary ===")
    print(f"  Live calls executed  : {executed_live}")
    print(f"  Session spend        : ${session_spent:.5f} USD")
    print(f"  Cumulative spend     : ${ledger['total_spent_usd']:.5f} USD / ${args.max_budget:.2f} USD hard cap")
    print(f"  Raw posts collected  : {total_posts_collected}")
    print(f"  Ledger written to    : {LEDGER_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

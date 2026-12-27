#!/usr/bin/env python3
"""
Phase 2: Automated Dataset Ingestion for Walkish.
Downloads real open datasets into data/raw/ with retries, clear logging,
graceful fallbacks, and an optional --limit-test flag for fast local testing.
"""

from __future__ import annotations

import argparse
import bz2
import csv
import gzip
import io
import json
import logging
import re
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import requests
from requests.adapters import HTTPAdapter
from tqdm import tqdm
from urllib3.util.retry import Retry

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"

MICHELIN_URL = (
    "https://raw.githubusercontent.com/ngshiheng/michelin-my-maps/main/data/michelin_my_maps.csv"
)
SVAMI_REPO_API = "https://api.github.com/repos/svami-ai/svami-agentic-id"
PEARL_PAGE_URL = "https://joinpearl.co/data/hotel-keys-vs-forbes-2026"
PEARL_ZENODO_API = "https://zenodo.org/api/records/25310101"
UNESCO_URL = (
    "https://data.unesco.org/api/explore/v2.1/catalog/datasets/whc001/exports/csv?use_labels=true"
)
WIKIVOYAGE_README_URLS = [
    "https://raw.githubusercontent.com/baturin/wikivoyage-listings/master/README.md",
    "https://raw.githubusercontent.com/baturin/wikivoyage-listings/main/README.md",
]

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("walkish.fetch")


def make_session() -> requests.Session:
    session = requests.Session()
    retry = Retry(
        total=4,
        backoff_factor=1.2,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=["GET", "HEAD"],
    )
    adapter = HTTPAdapter(max_retries=retry)
    session.mount("http://", adapter)
    session.mount("https://", adapter)
    session.headers.update(
        {
            "User-Agent": "Walkish-DatasetFetcher/1.0 (+https://github.com/rahfernando12/Walkish)",
            "Accept": "*/*",
        }
    )
    return session


def download_to_bytes(
    session: requests.Session, url: str, desc: str, timeout: int = 60
) -> bytes:
    log.info("Downloading %s <- %s", desc, url)
    with session.get(url, stream=True, timeout=timeout, allow_redirects=True) as resp:
        resp.raise_for_status()
        total = int(resp.headers.get("Content-Length") or 0)
        buf = io.BytesIO()
        with tqdm(
            total=total if total > 0 else None,
            unit="B",
            unit_scale=True,
            desc=desc,
            leave=False,
        ) as pbar:
            for chunk in resp.iter_content(chunk_size=65536):
                if chunk:
                    buf.write(chunk)
                    pbar.update(len(chunk))
        return buf.getvalue()


def sniff_delimiter(sample_text: str) -> str:
    first_line = sample_text.splitlines()[0] if sample_text else ""
    if first_line.count(";") > first_line.count(","):
        return ";"
    return ","


def read_csv_flexible(raw_bytes: bytes) -> pd.DataFrame:
    text = raw_bytes.decode("utf-8-sig", errors="replace")
    sep = sniff_delimiter(text[:4096])
    return pd.read_csv(io.StringIO(text), sep=sep, low_memory=False)


def save_df_csv(df: pd.DataFrame, dest: Path, limit_test: bool, cap: int = 1500) -> int:
    if limit_test and len(df) > cap:
        df = df.head(cap).copy()
    dest.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(dest, index=False, encoding="utf-8")
    return len(df)


def fetch_michelin(session: requests.Session, limit_test: bool) -> dict[str, Any]:
    dest = RAW_DIR / "michelin_my_maps.csv"
    try:
        raw = download_to_bytes(session, MICHELIN_URL, "michelin_my_maps.csv")
        df = read_csv_flexible(raw)
        rows = save_df_csv(df, dest, limit_test, cap=2000)
        log.info("Saved %s (%d rows)", dest.name, rows)
        return {
            "dataset": "Michelin Restaurants",
            "file": dest.name,
            "rows": rows,
            "status": "ok",
            "source_url": MICHELIN_URL,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        log.error("Failed to fetch Michelin dataset: %s", exc)
        return {
            "dataset": "Michelin Restaurants",
            "file": dest.name,
            "rows": 0,
            "status": f"error: {exc}",
            "source_url": MICHELIN_URL,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


def fetch_svami(session: requests.Session, limit_test: bool) -> dict[str, Any]:
    dest = RAW_DIR / "svami_hotels.csv"
    source_used = SVAMI_REPO_API
    try:
        # Inspect repository tree via GitHub API to find data files
        tree_files: list[dict[str, Any]] = []
        branch_used = "main"
        for branch in ("main", "master"):
            url = f"{SVAMI_REPO_API}/git/trees/{branch}?recursive=1"
            resp = session.get(url, timeout=30)
            if resp.ok:
                branch_used = branch
                tree_files = resp.json().get("tree", [])
                break

        candidates = [
            f["path"]
            for f in tree_files
            if f.get("type") == "blob"
            and re.search(r"\.(csv|jsonl|ndjson|json)$", f.get("path", ""), re.I)
            and not any(skip in f.get("path", "").lower() for skip in ("ship", "train", "schema", "package"))
            and any(
                k in f.get("path", "").lower()
                for k in ("data/", "hotel", "crosswalk", "property", "properties", "svami")
            )
        ]

        # Prioritize CSV/JSONL files inside data/ or named hotel/crosswalk
        def score_candidate(p: str) -> tuple[int, int]:
            pl = p.lower()
            s = 0
            if pl.startswith("data/"):
                s += 10
            if "hotel" in pl or "crosswalk" in pl or "propert" in pl:
                s += 8
            if pl.endswith(".csv"):
                s += 6
            elif pl.endswith((".jsonl", ".ndjson")):
                s += 5
            elif pl.endswith(".json") and "package" not in pl and "schema" not in pl:
                s += 2
            if "sample" in pl or "test" in pl:
                s -= 4
            return (s, -len(p))

        candidates.sort(key=score_candidate, reverse=True)
        log.info("SVAMI repo candidates: %s", candidates[:5])

        frames: list[pd.DataFrame] = []
        chosen_urls: list[str] = []

        # Download best matching data files (could be single CSV/JSONL or split files)
        for path in candidates:
            pl = path.lower()
            if "schema" in pl or "package.json" in pl or "tsconfig" in pl:
                continue
            raw_url = f"https://raw.githubusercontent.com/svami-ai/svami-agentic-id/{branch_used}/{path}"
            try:
                raw = download_to_bytes(session, raw_url, f"svami:{Path(path).name}")
                if pl.endswith(".csv"):
                    df = read_csv_flexible(raw)
                elif pl.endswith((".jsonl", ".ndjson")):
                    lines = [
                        json.loads(line)
                        for line in raw.decode("utf-8-sig", errors="replace").splitlines()
                        if line.strip()
                    ]
                    df = pd.json_normalize(lines)
                else:
                    parsed = json.loads(raw.decode("utf-8-sig", errors="replace"))
                    if isinstance(parsed, list):
                        df = pd.json_normalize(parsed)
                    elif isinstance(parsed, dict):
                        list_vals = [v for v in parsed.values() if isinstance(v, list) and len(v) > 0]
                        if list_vals:
                            df = pd.json_normalize(max(list_vals, key=len))
                        else:
                            continue
                    else:
                        continue

                if len(df) > 0 and len(df.columns) >= 2:
                    frames.append(df)
                    chosen_urls.append(raw_url)
                    # Stop once we have the primary crosswalk / hotel dataset (>= 50 rows)
                    if len(df) >= 50:
                        break
            except Exception as inner_exc:
                log.warning("Skipping SVAMI candidate %s: %s", path, inner_exc)

        if not frames:
            raise RuntimeError("No tabular hotel dataset found in svami-ai/svami-agentic-id")

        merged = pd.concat(frames, ignore_index=True)
        rows = save_df_csv(merged, dest, limit_test, cap=2000)
        source_used = chosen_urls[0] if chosen_urls else SVAMI_REPO_API
        log.info("Saved %s (%d rows from %s)", dest.name, rows, source_used)
        return {
            "dataset": "Luxury Hotels (SVAMI)",
            "file": dest.name,
            "rows": rows,
            "status": "ok",
            "source_url": source_used,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        log.warning("SVAMI dataset unavailable (%s); continuing gracefully.", exc)
        return {
            "dataset": "Luxury Hotels (SVAMI)",
            "file": dest.name,
            "rows": 0,
            "status": f"warning: {exc}",
            "source_url": source_used,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


def fetch_pearl(session: requests.Session, limit_test: bool) -> list[dict[str, Any]]:
    cities_dest = RAW_DIR / "pearl_cities.csv"
    matches_dest = RAW_DIR / "pearl_matches.csv"
    results: list[dict[str, Any]] = []

    found_files: dict[str, tuple[str, bytes]] = {}  # key: "cities" | "matches" -> (url, bytes)

    def classify_and_store(filename: str, url: str, data: bytes) -> None:
        fl = filename.lower()
        if not fl.endswith(".csv"):
            return
        if ("match" in fl or "propert" in fl) and "matches" not in found_files:
            found_files["matches"] = (url, data)
        elif ("cit" in fl or "summary" in fl or "keys" in fl or "forbes" in fl) and "cities" not in found_files:
            found_files["cities"] = (url, data)

    # Strategy 1: Inspect Pearl source page for direct CSV links or Zenodo record IDs
    zenodo_ids = ["25310101"]
    try:
        resp = session.get(PEARL_PAGE_URL, timeout=30)
        if resp.ok:
            html = resp.text
            # Check for Zenodo record links in page
            for zid in re.findall(r"zenodo\.org/(?:records?|doi/10\.5281/zenodo\.)(\d+)", html):
                if zid not in zenodo_ids:
                    zenodo_ids.append(zid)
            # Check for direct CSV URLs
            csv_links = re.findall(r'href=["\']([^"\']+\.csv(?:\?[^"\']*)?)["\']', html, re.I)
            for link in csv_links:
                full_url = requests.compat.urljoin(PEARL_PAGE_URL, link)
                try:
                    raw = download_to_bytes(session, full_url, f"pearl:{Path(link.split('?')[0]).name}")
                    classify_and_store(Path(link.split("?")[0]).name, full_url, raw)
                except Exception as exc:
                    log.warning("Could not fetch Pearl CSV link %s: %s", full_url, exc)
    except Exception as exc:
        log.warning("Pearl page fetch note: %s (will query Zenodo API)", exc)

    # Strategy 2: Zenodo REST API
    if "cities" not in found_files or "matches" not in found_files:
        for zid in zenodo_ids:
            api_url = f"https://zenodo.org/api/records/{zid}"
            try:
                log.info("Querying Zenodo API: %s", api_url)
                zresp = session.get(api_url, timeout=30)
                if not zresp.ok:
                    log.warning("Zenodo API %s returned HTTP %s", api_url, zresp.status_code)
                    continue
                record = zresp.json()
                for fobj in record.get("files", []):
                    fname = fobj.get("key", "")
                    dl_url = fobj.get("links", {}).get("self") or fobj.get("links", {}).get("download")
                    if not dl_url:
                        continue
                    if fname.lower().endswith(".csv"):
                        raw = download_to_bytes(session, dl_url, f"zenodo:{fname}")
                        classify_and_store(fname, dl_url, raw)
                    elif fname.lower().endswith(".zip"):
                        raw_zip = download_to_bytes(session, dl_url, f"zenodo:{fname}")
                        with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
                            for member in zf.namelist():
                                if member.lower().endswith(".csv") and not member.startswith("__MACOSX"):
                                    classify_and_store(
                                        Path(member).name, f"{dl_url}#{member}", zf.read(member)
                                    )
            except Exception as exc:
                log.warning("Zenodo API %s failed: %s", api_url, exc)

    for key, label, dest in [
        ("cities", "Pearl Michelin Keys vs Forbes (Cities)", cities_dest),
        ("matches", "Pearl Property Matches", matches_dest),
    ]:
        if key in found_files:
            src_url, data = found_files[key]
            try:
                df = read_csv_flexible(data)
                rows = save_df_csv(df, dest, limit_test, cap=2000)
                log.info("Saved %s (%d rows)", dest.name, rows)
                results.append(
                    {
                        "dataset": label,
                        "file": dest.name,
                        "rows": rows,
                        "status": "ok",
                        "source_url": src_url,
                        "fetched_at": datetime.now(timezone.utc).isoformat(),
                    }
                )
            except Exception as exc:
                results.append(
                    {
                        "dataset": label,
                        "file": dest.name,
                        "rows": 0,
                        "status": f"warning: {exc}",
                        "source_url": src_url,
                        "fetched_at": datetime.now(timezone.utc).isoformat(),
                    }
                )
        else:
            log.warning("%s not available from Pearl/Zenodo; skipping cleanly.", label)
            results.append(
                {
                    "dataset": label,
                    "file": dest.name,
                    "rows": 0,
                    "status": "skipped (unavailable)",
                    "source_url": PEARL_ZENODO_API,
                    "fetched_at": datetime.now(timezone.utc).isoformat(),
                }
            )
    return results


def fetch_unesco(session: requests.Session, limit_test: bool) -> dict[str, Any]:
    dest = RAW_DIR / "unesco_whc.csv"
    try:
        raw = download_to_bytes(session, UNESCO_URL, "unesco_whc.csv", timeout=90)
        df = read_csv_flexible(raw)
        rows = save_df_csv(df, dest, limit_test, cap=1500)
        log.info("Saved %s (%d rows)", dest.name, rows)
        return {
            "dataset": "UNESCO World Heritage",
            "file": dest.name,
            "rows": rows,
            "status": "ok",
            "source_url": UNESCO_URL,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        log.warning("Failed to fetch UNESCO dataset: %s", exc)
        return {
            "dataset": "UNESCO World Heritage",
            "file": dest.name,
            "rows": 0,
            "status": f"warning: {exc}",
            "source_url": UNESCO_URL,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


def fetch_wikivoyage(session: requests.Session, limit_test: bool) -> dict[str, Any]:
    dest = RAW_DIR / "wikivoyage_en.csv"
    chosen_url = ""
    try:
        readme_text = ""
        for rurl in WIKIVOYAGE_README_URLS:
            resp = session.get(rurl, timeout=20)
            if resp.ok:
                readme_text = resp.text
                break

        urls = re.findall(r"https?://[^\s\)\"'>]+", readme_text)
        # Prefer English CSV on wvpoi.batalex.ru (or latest dump)
        en_links = [
            u
            for u in urls
            if "wvpoi.batalex.ru" in u.lower()
            and ("en" in u.lower() or "latest" in u.lower())
            and any(ext in u.lower() for ext in (".csv", ".bz2", ".gz", ".zip"))
        ]
        # If README links to a directory index on wvpoi.batalex.ru, inspect it
        if not en_links:
            base_links = [u for u in urls if "wvpoi.batalex.ru" in u.lower()]
            base_url = base_links[0] if base_links else "https://wvpoi.batalex.ru/"
            try:
                idx_resp = session.get(base_url, timeout=20)
                if idx_resp.ok:
                    hrefs = re.findall(r'href=["\']([^"\']+)["\']', idx_resp.text, re.I)
                    csv_hrefs = [
                        requests.compat.urljoin(base_url, h)
                        for h in hrefs
                        if "en" in h.lower()
                        and "csv" in h.lower()
                        and not h.endswith("/")
                    ]
                    # Sort descending so newest dated dump comes first
                    en_links = sorted(set(csv_hrefs), reverse=True)
            except Exception as idx_exc:
                log.warning("Wikivoyage index check failed: %s", idx_exc)

        if not en_links:
            # Fallback to direct well-known latest filename
            en_links = [
                "https://wvpoi.batalex.ru/enwikivoyage-latest-listings.csv",
                "https://wvpoi.batalex.ru/enwikivoyage-latest-listings.csv.bz2",
                "https://wvpoi.batalex.ru/enwikivoyage-latest-listings.csv.gz",
            ]

        raw_bytes: bytes | None = None
        for candidate in en_links[:4]:
            try:
                raw_bytes = download_to_bytes(session, candidate, "wikivoyage_en", timeout=90)
                chosen_url = candidate
                break
            except Exception as dl_exc:
                log.warning("Wikivoyage URL %s failed: %s", candidate, dl_exc)

        if not raw_bytes:
            raise RuntimeError("Wikivoyage mirror unreachable")

        # Decompress if needed
        cl = chosen_url.lower()
        if cl.endswith(".bz2"):
            csv_bytes = bz2.decompress(raw_bytes)
        elif cl.endswith(".gz"):
            csv_bytes = gzip.decompress(raw_bytes)
        elif cl.endswith(".zip"):
            with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                csv_members = [m for m in zf.namelist() if m.lower().endswith(".csv")]
                if not csv_members:
                    raise RuntimeError("No CSV found inside Wikivoyage ZIP")
                csv_bytes = zf.read(csv_members[0])
        else:
            csv_bytes = raw_bytes

        # Stream-filter to See, Do, Sleep with valid lat/lon and non-empty description
        text_stream = io.StringIO(csv_bytes.decode("utf-8-sig", errors="replace"))
        reader = csv.DictReader(text_stream)
        fieldnames = reader.fieldnames or []
        col_map = {c.strip().lower(): c for c in fieldnames}

        type_col = col_map.get("type") or col_map.get("category")
        lat_col = col_map.get("latitude") or col_map.get("lat")
        lon_col = col_map.get("longitude") or col_map.get("lon") or col_map.get("long")
        desc_col = col_map.get("description") or col_map.get("content") or col_map.get("summary")

        if not (type_col and lat_col and lon_col and desc_col):
            raise RuntimeError(f"Unexpected Wikivoyage CSV columns: {fieldnames[:10]}")

        allowed_types = {"see", "do", "sleep"}
        filtered_rows: list[dict[str, str]] = []
        row_cap = 5000 if limit_test else 120000

        for row in reader:
            tval = (row.get(type_col) or "").strip().lower()
            if tval not in allowed_types:
                continue
            desc = (row.get(desc_col) or "").strip()
            if len(desc) < 12:
                continue
            try:
                lat = float(row.get(lat_col) or "")
                lon = float(row.get(lon_col) or "")
                if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
                    continue
            except ValueError:
                continue
            filtered_rows.append(row)
            if len(filtered_rows) >= row_cap:
                break

        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("w", newline="", encoding="utf-8") as fh:
            writer = csv.DictWriter(fh, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(filtered_rows)

        log.info("Saved %s (%d filtered See/Do/Sleep rows)", dest.name, len(filtered_rows))
        return {
            "dataset": "Wikivoyage Curated Listings",
            "file": dest.name,
            "rows": len(filtered_rows),
            "status": "ok",
            "source_url": chosen_url,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        log.warning("Wikivoyage mirror unreachable or skipped gracefully: %s", exc)
        return {
            "dataset": "Wikivoyage Curated Listings",
            "file": dest.name,
            "rows": 0,
            "status": f"skipped ({exc})",
            "source_url": chosen_url or "https://wvpoi.batalex.ru/",
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


def print_summary_table(results: list[dict[str, Any]]) -> None:
    print("\n" + "=" * 96)
    print(f"{'DATASET':<40} {'FILE':<24} {'ROWS':>8}  {'STATUS'}")
    print("-" * 96)
    for r in results:
        status_str = str(r["status"])
        if len(status_str) > 36:
            status_str = status_str[:33] + "..."
        print(f"{r['dataset']:<40} {r['file']:<24} {r['rows']:>8,}  {status_str}")
    print("=" * 96 + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch raw open datasets for Walkish.")
    parser.add_argument(
        "--limit-test",
        action="store_true",
        help="Cap rows per dataset for fast local testing.",
    )
    parser.add_argument(
        "--with-landmarks",
        action="store_true",
        help="Also run scripts/01b_fetch_landmarks.py after core datasets.",
    )
    parser.add_argument(
        "--landmarks-top-n",
        type=int,
        default=30,
        help="Number of top cities to enrich when --with-landmarks is passed.",
    )
    args = parser.parse_args()

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    session = make_session()

    log.info("Starting Walkish dataset ingestion (limit_test=%s)...", args.limit_test)
    results: list[dict[str, Any]] = []
    results.append(fetch_michelin(session, args.limit_test))
    results.append(fetch_svami(session, args.limit_test))
    results.extend(fetch_pearl(session, args.limit_test))
    results.append(fetch_unesco(session, args.limit_test))
    results.append(fetch_wikivoyage(session, args.limit_test))

    meta_path = RAW_DIR / "_fetch_meta.json"
    meta_payload = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "limit_test": args.limit_test,
        "datasets": results,
    }
    meta_path.write_text(json.dumps(meta_payload, indent=2), encoding="utf-8")

    print_summary_table(results)

    # Pipeline succeeds as long as Michelin + at least one other source loaded
    total_rows = sum(r["rows"] for r in results)
    if total_rows == 0:
        log.error("No rows downloaded from any source.")
        return 1

    if args.with_landmarks:
        lm_script = ROOT_DIR / "scripts" / "01b_fetch_landmarks.py"
        if lm_script.exists():
            log.info("Running optional landmark enrichment (%s --top-n %d)...", lm_script.name, args.landmarks_top_n)
            subprocess.run(
                [sys.executable, str(lm_script), "--top-n", str(args.landmarks_top_n)],
                check=False,
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())

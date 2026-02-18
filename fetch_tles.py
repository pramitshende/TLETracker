from __future__ import annotations

import json
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional, Dict

import requests

# Kelso's GP query endpoint (supports GROUP, CATNR, NAME, INTDES, SPECIAL + FORMAT)
BASE_URL = "https://celestrak.org/NORAD/elements/gp.php"

# Respect CelesTrak guidance: data updates ~every 2 hours, don't poll faster
MIN_REFRESH_AGE = timedelta(hours=2)

# Constellation group names on CelesTrak
GROUPS: Dict[str, str] = {
    "starlink": "starlink",
    "oneweb": "oneweb",
    "iridium-next": "iridium-NEXT",
    "kuiper": "kuiper",
    "globalstar": "globalstar",
}

# Allowed formats per CelesTrak GP query docs
ALLOWED_FORMATS = {"TLE", "2LE", "XML", "KVN", "JSON", "JSON-PRETTY", "CSV"}


@dataclass
class FetchResult:
    path: Path
    from_cache: bool
    fetched_utc: str
    url: str


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _is_stale(path: Path, max_age: timedelta) -> bool:
    if not path.exists():
        return True
    mtime = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
    return _utc_now() - mtime > max_age


def _build_url(group: str, fmt: str) -> str:
    # Query keys must be uppercase per Kelso docs
    return f"{BASE_URL}?GROUP={group}&FORMAT={fmt}"


def fetch_group(
    group_key: str,
    fmt: str = "TLE",
    out_dir: str | Path = "data",
    force: bool = False,
    timeout_s: int = 20,
) -> Optional[FetchResult]:
    """
    Fetch constellation data from CelesTrak by GROUP and store locally.

    - Uses a 2-hour cache window by default (to avoid blocks).
    - Handles common HTTP issues (301/403/404) without hammering.
    """
    fmt = fmt.upper()
    if fmt not in ALLOWED_FORMATS:
        raise ValueError(f"FORMAT must be one of: {sorted(ALLOWED_FORMATS)}")

    if group_key not in GROUPS:
        raise ValueError(f"Unknown group '{group_key}'. Choose from: {sorted(GROUPS.keys())}")

    group = GROUPS[group_key]
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Save with sensible extension
    ext = "tle" if fmt in {"TLE", "2LE"} else fmt.lower().replace("-", "_")
    out_path = out_dir / f"{group_key}.{ext}"

    # Cache logic (Kelso: don't re-download more often than ~2 hours)
    if not force and not _is_stale(out_path, MIN_REFRESH_AGE):
        return FetchResult(
            path=out_path,
            from_cache=True,
            fetched_utc=_utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
            url=_build_url(group, fmt),
        )

    url = _build_url(group, fmt)

    # Retry a small number of times, then stop (don’t hammer CelesTrak)
    max_tries = 3
    for attempt in range(1, max_tries + 1):
        try:
            resp = requests.get(url, timeout=timeout_s, allow_redirects=True)
        except requests.RequestException as e:
            _log_error(f"Network error on attempt {attempt} for {group_key}: {e}")
            time.sleep(2)
            continue

        # Success
        if resp.status_code == 200 and resp.text.strip():
            out_path.write_text(resp.text, encoding="utf-8")

            # Store metadata alongside the data
            meta = {
                "group_key": group_key,
                "group": group,
                "format": fmt,
                "url": url,
                "saved_file": str(out_path),
                "fetched_utc": _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ"),
                "bytes": len(resp.content),
            }
            (out_dir / f"{group_key}.meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

            return FetchResult(
                path=out_path,
                from_cache=False,
                fetched_utc=meta["fetched_utc"],
                url=url,
            )

        # Stop immediately for “you’re doing something wrong / blocked / missing”
        if resp.status_code in {301, 403, 404}:
            _log_error(f"HTTP {resp.status_code} for {group_key} at {url}\n{resp.text[:500]}")
            return None

        # Other errors: brief retry, then quit
        _log_error(f"HTTP {resp.status_code} on attempt {attempt} for {group_key} at {url}")
        time.sleep(2)

    return None


def _log_error(msg: str) -> None:
    logs = Path("logs")
    logs.mkdir(exist_ok=True)
    ts = _utc_now().strftime("%Y-%m-%dT%H:%M:%SZ")
    log_path = logs / "tle_client_errors.log"

    # APPEND (don’t overwrite)
    with log_path.open("a", encoding="utf-8", errors="ignore") as f:
        f.write(f"[{ts}] {msg}\n")


if __name__ == "__main__":
    # Pull the constellations you listed
    for key in ["starlink", "oneweb", "iridium-next", "kuiper", "globalstar"]:
        result = fetch_group(key, fmt="TLE")
        if result:
            print(f"{key}: saved -> {result.path} (cache={result.from_cache})")
        else:
            print(f"{key}: failed (see logs/tle_client_errors.log)")

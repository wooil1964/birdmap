"""Fail unless tide_today.json has exact KST today/tomorrow dates for every target site.

Moved unchanged from the inline step of update-tide.yml so the monthly workflow and the
tests use the same check.
"""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

KST = timezone(timedelta(hours=9))
TIDE_TODAY_PATH = Path(__file__).resolve().parents[2] / "tide_today.json"


def freshness_error(data, now):
    today = now.strftime("%Y-%m-%d")
    if data.get("date") != today:
        return f"tide_today.json date mismatch: expected {today}, got {data.get('date')}"
    tomorrow = (now + timedelta(days=1)).strftime("%Y-%m-%d")
    if data.get("tomorrowDate") != tomorrow:
        return "tomorrowDate mismatch"
    for site in data["sites"].values():
        if site.get("date") != today or site.get("tomorrow", {}).get("date") != tomorrow:
            return "per-site prediction date mismatch"
    if data.get("siteCount") != data.get("targetSiteCount"):
        return "missing tide-enabled sites"
    return None


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else TIDE_TODAY_PATH
    now = datetime.now(KST)
    data = json.loads(path.read_text(encoding="utf-8"))
    error = freshness_error(data, now)
    if error:
        raise SystemExit(error)
    print(f"tide_today.json is fresh: {now.strftime('%Y-%m-%d')}, successCount={data.get('successCount')}")


if __name__ == "__main__":
    main()

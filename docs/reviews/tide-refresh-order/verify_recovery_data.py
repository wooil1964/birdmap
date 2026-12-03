"""Independent check of a candidate tide_today.json/tide_health.json pair before a data-only recovery.

Usage (from the repo root):
  python docs/reviews/tide-refresh-order/verify_recovery_data.py <data_rev> <base_rev>

<data_rev>  commit holding the candidate tide_today.json and tide_health.json (e.g. d6550bc)
<base_rev>  commit the data would land on (e.g. origin/main): its tide_month.json,
            tide_today.json (previous day) and tide_station_mapping.json are the reference.
Read-only: writes only to a temporary folder. Exit 1 on any failed check.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / ".github" / "scripts"))
import audit_tide_health  # noqa: E402
import check_tide_today_fresh  # noqa: E402
import update_tide  # noqa: E402

KST = timezone(timedelta(hours=9))
EVENT_FIELDS = ("highTide", "highTideLevel", "lowTide", "lowTideLevel")
failures = []


def check(ok, label):
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        failures.append(label)


def show(rev, path):
    raw = subprocess.check_output(["git", "show", f"{rev}:{path}"], cwd=ROOT,
                                  env={**os.environ, "MSYS_NO_PATHCONV": "1"})
    return json.loads(raw)


def events(day):
    return {k: day.get(k, "") for k in EVENT_FIELDS} if isinstance(day, dict) else None


def day_problems(day, date_iso):
    out = []
    if not update_tide.has_tide_data(day):
        return ["no tide data"]
    if day.get("date") != date_iso:
        out.append(f"date {day.get('date')}")
    if day.get("stale") is not False:
        out.append("stale")
    if "KHOA" not in str(day.get("source", "")):
        out.append("source")
    times = []
    for kind in ("highTide", "lowTide"):
        t = [x.strip() for x in str(day.get(kind, "")).split(",") if x.strip()]
        lv = [x.strip() for x in str(day.get(kind + "Level", "")).split(",") if x.strip()]
        if len(t) != len(lv):
            out.append(f"{kind} times/levels {len(t)}/{len(lv)}")
        if any(not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", x) for x in t):
            out.append(f"{kind} time format")
        if t != sorted(t):
            out.append(f"{kind} not sorted")
        try:
            [float(x) for x in lv]
        except ValueError:
            out.append(f"{kind} level not numeric")
        times += [(x, kind) for x in t]
    if not 2 <= len(times) <= 5:
        out.append(f"event count {len(times)}")
    times.sort()
    if any(a[1] == b[1] for a, b in zip(times, times[1:])):
        out.append("high/low do not alternate")
    return out


def main():
    data_rev, base_rev = sys.argv[1], sys.argv[2]
    now = datetime.now(KST)
    today = now.date().isoformat()
    tomorrow = (now + timedelta(days=1)).date().isoformat()
    print(f"now {now:%Y-%m-%d %H:%M} KST; data {data_rev}; base {base_rev}")

    daily = show(data_rev, "tide_today.json")
    health = show(data_rev, "tide_health.json")
    month = show(base_rev, "tide_month.json")
    prev = show(base_rev, "tide_today.json")
    mapping = show(base_rev, "tide_station_mapping.json")["sites"]

    # 1. freshness and completeness: the workflow's own gates
    check(check_tide_today_fresh.freshness_error(daily, now) is None, "freshness gate (update-tide.yml)")
    check(update_tide.daily_output_is_complete(daily, now), "daily_output_is_complete")
    check(daily.get("status") == "ok" and daily.get("tomorrowStatus") == "ok", "status ok / tomorrowStatus ok")
    check(daily.get("failedCount") == 0 and daily.get("unavailableSiteCount") == 0
          and daily.get("fallbackCount") == 0 and daily.get("monthFallbackCount") == 0, "no failed/fallback/unavailable sites")

    # 2. target set and station mapping (resolved the same way update_tide.py does)
    resolved, _ = update_tide.resolve_tide_sites(update_tide.load_tide_sites(), mapping)
    expected = {s["id"]: s["stationCode"] for s in resolved}
    sites = daily["sites"]
    check(set(sites) == set(expected), f"site ids == resolved targets ({len(sites)} vs {len(expected)})")
    check(set(sites) == set(prev["sites"]), "site ids == current main tide_today.json ids")
    check(len(sites) == daily["targetSiteCount"] == daily["siteCount"] == 104, "104 sites, counts consistent")
    bad_code = [i for i, s in sites.items()
                if s.get("stationCode") != expected.get(i) or (s.get("tomorrow") or {}).get("stationCode") != expected.get(i)]
    check(not bad_code, f"station codes match mapping (mismatch {bad_code[:5]})")

    # 3. per-site content
    bad = {i: p for i, s in sites.items()
           if (p := day_problems(s, today) + ["tomorrow: " + x for x in day_problems(s.get("tomorrow"), tomorrow)])}
    check(not bad, f"per-site today/tomorrow content sane (problems {dict(list(bad.items())[:3])})")

    # 4. forecasts are deterministic: today must equal what main published yesterday as 'tomorrow'
    same_prev = [i for i in sites if prev["sites"].get(i, {}).get("tomorrow", {}).get("date") == today]
    diff_prev = [i for i in same_prev if events(sites[i]) != events(prev["sites"][i]["tomorrow"])]
    check(len(same_prev) == 104 and not diff_prev,
          f"today == main's previous 'tomorrow' ({len(same_prev)} comparable, {len(diff_prev)} differ {diff_prev[:5]})")

    # 5. agreement with the monthly file the data would sit next to
    msites = month.get("sites", {})
    cmp = diff = 0
    no_month_today = []
    for i, ms in msites.items():
        rows = {d.get("date"): d for d in ms.get("days", [])}
        if not update_tide.has_tide_data(rows.get(today)):
            no_month_today.append(i)
        for date_iso, day in ((today, sites.get(i)), (tomorrow, (sites.get(i) or {}).get("tomorrow"))):
            if day and update_tide.has_tide_data(rows.get(date_iso)):
                cmp += 1
                if events(day) != events(rows[date_iso]) or day.get("stationCode") != ms.get("stationCode"):
                    diff += 1
                    print(f"   month differs: site {i} {date_iso}")
    check(month.get("windowStart") <= today <= month.get("windowEnd"), f"month window {month.get('windowStart')}..{month.get('windowEnd')} contains today")
    check(set(msites) <= set(sites), "every monthly site is a daily site")
    check(cmp > 0 and diff == 0, f"daily == monthly rows ({cmp} site-days compared, {diff} differ)")
    print(f"   monthly sites without a usable row for today: {no_month_today}")

    # 6. tide_health.json recomputed from the candidate pair
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        (tmp / "tide_today.json").write_text(json.dumps(daily, ensure_ascii=False), encoding="utf-8")
        (tmp / "tide_month.json").write_text(json.dumps(month, ensure_ascii=False), encoding="utf-8")
        audit_tide_health.TIDE_TODAY_PATH = tmp / "tide_today.json"
        audit_tide_health.TIDE_MONTH_PATH = tmp / "tide_month.json"
        audit_tide_health.OUTPUT_PATH = tmp / "tide_health.json"
        audit_tide_health.main()
        recomputed = json.loads((tmp / "tide_health.json").read_text(encoding="utf-8"))
        keys = sorted(set(recomputed) | set(health))
        hdiff = [k for k in keys if k != "checkedAt" and recomputed.get(k) != health.get(k)]
        check(not hdiff, f"tide_health.json == recomputed health (differs: {hdiff})")
        check(health.get("today") == daily.get("date") == health.get("tideTodayDate") and health.get("status") == "ok",
              "health date/status agree with tide_today.json")

        # 7. the JS reliability suite on the exact pair main would hold
        r = subprocess.run(["node", "--test", ".github/scripts/test_tide_fallback.mjs"], cwd=ROOT,
                           env={**os.environ, "TIDE_DATA_DIR": str(tmp)}, capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        summary = [l for l in r.stdout.splitlines() if re.search(r"\b(tests|pass|fail) \d+", l)]
        check(r.returncode == 0, f"test_tide_fallback.mjs on candidate pair {summary}")

    print(f"\n{len(failures)} failed check(s)")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()

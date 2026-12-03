import json, sys, shutil, subprocess, os
from datetime import date, timedelta
M, S = sys.argv[1], sys.argv[2]
def shift(d, n): return (date.fromisoformat(d) + timedelta(days=n)).isoformat()
daily0 = json.load(open(f"{M}/tide_today.json", encoding="utf-8"))
month0 = json.load(open(f"{M}/tide_month.json", encoding="utf-8"))
def case(name, daily_date, month_shift):
    root = f"{S}/sim/{name}"
    os.makedirs(f"{root}/.github/scripts", exist_ok=True)
    shutil.copy(f"{M}/.github/scripts/test_tide_fallback.mjs", f"{root}/.github/scripts/")
    shutil.copy(f"{M}/index.html", root)
    d = json.loads(json.dumps(daily0)); d["date"] = daily_date
    m = json.loads(json.dumps(month0))
    m["windowStart"] = shift(m["windowStart"], month_shift); m["windowEnd"] = shift(m["windowEnd"], month_shift)
    for site in m["sites"].values():
        for day in site.get("days", []): day["date"] = shift(day["date"], month_shift)
    json.dump(d, open(f"{root}/tide_today.json", "w", encoding="utf-8"), ensure_ascii=False)
    json.dump(m, open(f"{root}/tide_month.json", "w", encoding="utf-8"), ensure_ascii=False)
    r = subprocess.run(["node", "--test", f"{root}/.github/scripts/test_tide_fallback.mjs"], capture_output=True, text=True, encoding="utf-8")
    fails = [l for l in r.stdout.splitlines() if l.startswith("ℹ fail")]
    print(f"{name:38s} daily={daily_date} monthStart={m['windowStart']} -> exit {r.returncode} {fails}")
case("A_actual_12-02_vs_12-03", "2026-12-02", 0)
case("B_daily_built_first_12-03", "2026-12-03", 0)
case("C_yearend_12-31_vs_01-01", "2026-12-31", 29)
case("D_yearend_ok_12-31_vs_12-31", "2026-12-31", 28)
case("E_monthend_01-31_vs_02-01", "2027-01-31", 60)

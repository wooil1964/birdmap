"""Write a consistent synthetic tide_today/tide_month pair (stubbed KHOA) for the commit-race simulation.
Usage: python make_pair.py <repo root> <out dir> <YYYY-MM-DDTHH:MM> [monthly-only]"""
import sys
from datetime import datetime
from pathlib import Path
root, out, when = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
sys.path.insert(0, str(root / ".github" / "scripts"))
import test_tide as t  # noqa: E402
now = datetime.fromisoformat(when).replace(tzinfo=t.daily.KST)
pipe = t.Pipeline.__new__(t.Pipeline)
pipe.work, pipe.month_days, pipe.log = out, 7, []
out.mkdir(parents=True, exist_ok=True)
if len(sys.argv) > 4:
    pipe._build_month(now, t.khoa())
else:
    pipe._build_daily(now, t.khoa())
    pipe._build_month(now, t.khoa())
print("ok", now.date())

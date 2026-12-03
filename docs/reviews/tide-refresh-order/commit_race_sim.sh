#!/usr/bin/env bash
# Runs the exact "Commit updated tides" script from update-tide.yml against a local bare origin.
# Synthetic data only. Usage: bash commit_race_sim.sh <repo checkout> <scratch dir>
set -u
REPO=$(cd "$1" && pwd); W="$2"; rm -rf "$W"; mkdir -p "$W"
export PYTHONUTF8=1 GITHUB_REF_NAME=main
step=$(python - "$REPO/.github/workflows/update-tide.yml" <<'PY'
import sys, re
text = open(sys.argv[1], encoding="utf-8").read()
body = text.split("      - name: Commit updated tides\n", 1)[1].split("        run: |\n", 1)[1]
lines = []
for line in body.splitlines():
    if line.strip() and not line.startswith("          "):
        break
    lines.append(line[10:])
print("\n".join(lines))
PY
)
printf '%s\n' "$step" > "$W/commit_step.sh"
pair() { python "$REPO/docs/reviews/tide-refresh-order/make_pair.py" "$REPO" "$1" "$2" ${3:-} >/dev/null; }
git init -q --bare -b main "$W/origin.git"
git clone -q "$W/origin.git" "$W/seed"; cd "$W/seed"
cp -r "$REPO/.github" "$REPO/index.html" "$REPO/tide_station_mapping.json" "$REPO/tide_health.json" .
pair "$W/p0" 2026-12-03T00:05; cp "$W/p0"/tide_*.json .
git add -A && git -c user.name=sim -c user.email=sim@example.test commit -qm base && git push -q origin main
clone() { git clone -q "$W/origin.git" "$W/$1"; }
result() { echo "$1: exit=$2 origin=$(git -C "$W/origin.git" log --format=%s -1 main) rebase_in_progress=$([ -d "$W/$3/.git/rebase-merge" ] && echo yes || echo no)"; }

# Case 1: unrelated upstream commit (weather) during the run -> rebase, re-check, push.
clone c1; clone up1
(cd "$W/up1" && echo '{"x":1}' > weather_today.json && git add . && git -c user.name=w -c user.email=w@example.test commit -qm "chore: update birding weather" && git push -q origin main)
pair "$W/p1" 2026-12-03T06:05; cp "$W/p1/tide_today.json" "$W/c1/"
(cd "$W/c1" && bash -e "$W/commit_step.sh" >"$W/case1.log" 2>&1); result "case1 unrelated upstream" $? c1
git -C "$W/origin.git" show main:weather_today.json >/dev/null 2>&1 && echo "  weather commit kept: yes"

# Case 2: upstream changed tide_today.json too -> conflict -> abort, nothing pushed.
clone c2; clone up2
pair "$W/p2" 2026-12-03T08:35; cp "$W/p2/tide_today.json" "$W/up2/"
(cd "$W/up2" && git add . && git -c user.name=m -c user.email=m@example.test commit -qm "chore: update monthly tide data" && git push -q origin main)
pair "$W/p3" 2026-12-03T10:35; cp "$W/p3/tide_today.json" "$W/c2/"
(cd "$W/c2" && bash -e "$W/commit_step.sh" >"$W/case2.log" 2>&1); result "case2 conflicting tide_today" $? c2

# Case 3: rebase is clean but upstream left a monthly window past our daily date -> re-check fails, nothing pushed.
clone c3; clone up3
pair "$W/p4" 2026-12-05T00:09 monthly-only; cp "$W/p4/tide_month.json" "$W/up3/"
(cd "$W/up3" && git add . && git -c user.name=m -c user.email=m@example.test commit -qm "legacy monthly ahead" && git push -q origin main)
pair "$W/p5" 2026-12-03T23:00; cp "$W/p5/tide_today.json" "$W/c3/"
(cd "$W/c3" && bash -e "$W/commit_step.sh" >"$W/case3.log" 2>&1); result "case3 pair broken after rebase" $? c3

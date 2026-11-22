# VWorld A-1–A-4 recovery follow-up

Scope: `assets/birdmap-basemap.js` and regression coverage. No map data, coordinates, Worker settings, provider URLs, cache policy or deployment changes.

- A-1: a repair blocked by zoom settling, animation or wheel debounce keeps one 300 ms wakeup. Movement still waits for its end and the existing 750 ms quiet period. No request starts while zooming.
- A-2: the supplied OSM layer repairs only failed visible tiles through native Leaflet replacements. Repairs are limited to two in flight and eight starts per rolling ten seconds, with 5/15/30/60 s fast pauses, then 15-minute probes. Network return wakes non-exhausted failures after 750 ms. Hidden/offline/moving/removed layers do not start repairs. Native completion precedes transport cancellation; timeouts, removal and destroy clear tasks and listeners. Successful tiles are retained.
- A-3: after a due canary succeeds, its round includes other visible failures still awaiting their initial jitter. A failed retry's backoff is never bypassed. VWorld retains two concurrent repairs, eight starts per rolling 60 seconds, and one canary per rolling 60 seconds across primary types. Twelve holes therefore require at least two request windows.
- A-4: four fast VWorld retries retain the existing 60/120/240/480 s pauses plus 0–15 s jitter. Exhausted tiles stay eligible for probes at 15 minutes plus jitter after each failure. Attempt ordinals and request budgets survive network, visibility and provider changes; the fast sequence does not restart. The separate whole-layer fallback policy is unchanged.

## Re-audit D7–D10 (2026-11-21)

Defects reproduced on main by `docs/reviews/vworld-full-reaudit/2026-11-21-claude.md`, fixed in `assets/birdmap-basemap.js` only. Request budgets, Worker limits, cache policy, normal tile scheduling and the 400–900 ms zoom settle are unchanged.

- D8 (history bound): at 2,048 remembered failures the oldest record is dropped, never one in flight or failed in the current view of a shown layer (VWorld and the OSM repair map alike). A new view's failure is tracked and repaired; memory stays bounded. A dropped record of a tile revisited and failing again starts at the first pause.
- D7 (moves): a move no longer cancels repairs. Leaflet keeps a repair's tile while it stays in view and the answer is applied. A tile Leaflet drops (out of range, another zoom level) cancels its repair at once: its attempt is given back, the request permit (eight per 60 s, one canary per 60 s) is not. Hidden page and offline cancel the same way; only an answer or the 12 s timeout uses an attempt.
- D9 (Hybrid labels): failed overlay tiles are repaired like the primary layer's, one round per layer, within the one shared budget (two in flight, eight starts and one canary per rolling 60 s across both layers). A whole-overlay failure still drops the overlay as before.
- D10 (network return): a layer locked while the browser was offline is tried once 1 s after `online` (repeated events share one timer, `offline` cancels it), in place of its pending recovery, whose attempt is given back. A lock taken online, or a user's OSM choice, is untouched.
- D10 (partial tiles): a tile that failed while the browser was offline comes due 750 ms after `online` (canary and start permits still apply). A tile that failed online keeps its 60–75 s pause; a repair cancelled by going offline gets its attempt back but not its canary permit.
- A-5 (Codex EX-1/EX-2): a whole-layer recovery that comes due while the page is hidden or offline creates no layer and sends nothing; it runs once the page is visible and online, with its existing attempt number and pauses. A user's OSM choice is kept.
- A-5b (Codex final review, 2026-11-22): every whole-layer recovery waits until the page has been online AND visible for 1 s, counted from whichever came last (before: being shown resumed at once, ~0 ms after the tab appeared). Going offline or hidden cancels the hold; repeated `online`/`visibilitychange` events while ready start nothing; a recovery timer coming due inside the hold waits for its end, so there is one layer at most. A user's type switch, explicit retry or OSM choice acts at once. A lock taken online keeps its 60/120 s pauses.

Cases `D8_history_cap_new_view`, `D7_moves_keep_repair`, `D9_overlay_holes`, `D10_network_return`, `D10_network_flap`, `D10_user_osm_kept`, `A5_no_recovery_while_hidden`, `A5_no_recovery_while_offline` and eight `A5b_*` cases (each reports layer creation and first tile request times) below, plus six `re-audit` in-memory tests in `test_basemap_controller.mjs` (all fail on main).

## Local checks

```powershell
node --test .github/scripts/test_basemap_controller.mjs .github/scripts/test_vworld_worker.mjs .github/scripts/test_vworld_relay_lambda.mjs
node --test .github/scripts/test_site_data_guard.mjs .github/scripts/test_location_popup_guard.mjs
python -B .github/scripts/test_basemap_contract.py
python -B .github/scripts/site_data_contract.py --export <output.json>
node docs/basemap-fast-switch/faults-chrome.mjs . <result.json> local-a1-a4
node docs/basemap-fast-switch/audit-recovery.mjs . <audit-result.json>
```

Set `CHROME_PATH` to installed Chrome. `BIRDMAP_LEAFLET_DIR` optionally supplies locally cached Leaflet 1.9.3 JS/CSS; the harness verifies their pinned hashes. The audit harness intercepts every tile and blocks other external requests. `RECOVERY_CASES` optionally selects comma-separated scenario names.

Audit scenarios cover actual 0.6/1.0/1.1 s zoom gaps, a 10-second network outage with explicit OSM and automatic fallback, OSM interruption/timeout recovery, twelve transient failures with **real time and native Math.random**, and four fast failures followed by two slow probes. The network-outage and twelve-failure cases use real time. Zoom, long-probe and OSM cancellation/timeout cases use a coherent 50× monotonic test clock; actual zoom animations and input gaps are unchanged. Results include the controller SHA-256, request logs, clock details, current-view coverage and uncaught page exceptions.

The audit harness is a separate local test because its real-time failure recovery adds several minutes. Existing `faults-chrome.mjs` still runs the original partial-repair/interruption invariants in CI; new deterministic controller cases are also part of the existing CI test glob.

## CI discipline

Verify all workflow files and Pages configuration before publication. This change uses one new branch with no existing PR: push after local validation, verify zero branch runs, then create one Draft PR targeting main. The sole PR workflow has two jobs (`gps-browser`, `regression`); those jobs belong to one workflow run. No workflow dispatch, rerun, additional push or Ready-for-review transition is needed. Do not merge or deploy.

Remaining limits: this verifies local browser behavior and request budgets, not live Worker limiter configuration or service availability. Whole-layer recovery exhaustion, normal pan/zoom traffic (the Worker 429 demand problem) and actual mobile hardware remain outside these patches.

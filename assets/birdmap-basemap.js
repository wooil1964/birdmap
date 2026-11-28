/* Birdmap base-map selector: VWorld Base (default), Satellite, Hybrid (Satellite + road/label overlay) and OSM.
 * Worker mode keeps the upstream key off the browser. Explicit direct mode exposes its key in Leaflet and browser
 * request URLs. */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'birdmap.basemap.preference';
  // A batch with no tile activity for this long falls back to OSM (the timer restarts on every loaded tile and on
  // tiles Leaflet cancels because the user zoomed).
  var TILE_BATCH_TIMEOUT_MS = 12000;
  // Per batch, whatever order the tiles answer in (see outage()): at least this many failures that outnumber the tiles
  // loaded fail the batch, as do only failures on a layer that has shown nothing yet. Fewer failures keep VWorld with a
  // partial notice; scattered failures across a long session never add up.
  var MAX_TILE_ERRORS = 3;
  // Rapid taps between VWorld types: only the choice still selected after this pause requests tiles.
  var SWITCH_SETTLE_MS = 250;
  // A failed type (or the Hybrid overlay) is tried again by itself after the Worker's 60 s rate-limit window, then after
  // longer pauses while it keeps failing; after the fourth it keeps watching, once per 15 minutes (11/27: a 6-hour VWorld
  // maintenance outlasted the four attempts and OSM stayed). Each pause gets up to 15 s (watching: 3 min) of jitter.
  // An attempt is one diagnostic tile, then (if that decodes as a 256 x 256 tile) one screen on a hidden trial layer,
  // which replaces OSM only when at least RECOVERED_SHARE of the view loaded. The pauses start over only once the
  // recovered type has stayed up for STABLE_MS.
  var RECOVERY_DELAYS_MS = [60000, 120000, 240000, 480000];
  var SLOW_REPAIR_DELAY_MS = 900000;
  var PROBE_TIMEOUT_MS = 10000;
  // The Worker and relay body limit. Read as a stream and cut off past it; no stream, no diagnosis.
  var PROBE_MAX_BYTES = 2097152;
  // z/x/y, inside the Worker's request bound, taken in turn.
  var PROBE_TILES = [[7, 109, 49], [7, 109, 50], [7, 110, 50], [7, 108, 50]];
  var TRIAL_CAP_MS = 30000;
  // Trial screens per page, counted when they start (confirmed, failed or cancelled alike).
  var TRIAL_WINDOW_MS = 1800000;
  var TRIAL_MAX = 3;
  var STABLE_MS = 600000;
  // A diagnostic 429: wait Retry-After (when the Worker exposes it, 30 s to 15 min) or 60 s, without moving the pauses on;
  // the third in a row counts as a failure.
  var BUSY_MS = 60000;
  var BUSY_MIN_MS = 30000;
  var BUSY_MAX_MS = 900000;
  var BUSY_RUNS_MAX = 3;
  // The explicit retry stays disabled this long after it failed.
  var RETRY_HOLD_MS = 10000;
  // Failed tiles remembered for repair (each of VWorld and OSM). At the bound the oldest record goes, never one in flight
  // or failed in the current view, so a new view's failures are always repaired and a long session stays bounded.
  var REPAIR_HISTORY_MAX = 2048;
  // A whole-layer recovery waits until the page has been online and visible this long (from whichever came last).
  var NETWORK_RETRY_MS = 1000;
  // A recovery (which resets those pauses) needs a batch that ran to its end and left the current view loaded: at least
  // this share of its tiles without an error. A screen is 24 (1366x768) to 48 (1920x1080) tiles, so two to four stray
  // failures still count as recovered; a screen with more than one tile in ten missing, a cancelled batch or a single
  // loaded tile does not (10/28, Codex 2nd review).
  var RECOVERED_SHARE = 0.9;
  // The Worker serves zoom 6-19. Below 6 the z6 tiles are drawn scaled down (Leaflet minNativeZoom), so VWorld shows
  // from the map's minimum zoom (4) and the Worker never receives a z4/z5 request.
  var VWORLD_MIN_ZOOM = 4;
  var NATIVE_MIN_ZOOM = 6;
  // Runs of zooms (wheel or buttons): a zoom that starts within ZOOM_RUN_MS of the previous one ending continues the run
  // and requests nothing; the drawn tiles stay (scaled) and the level the map rests at is loaded after a pause that
  // follows the hand's rhythm: 1.25 x the longest of the last eight gaps between zooms of a run (kept across runs), at
  // least ZOOM_SETTLE_MS and at most ZOOM_RUN_MS, and never while a wheel notch is still in Leaflet's debounce. A lone
  // zoom loads at once as before. Pinches keep Leaflet's default: the levels passed through fill the edges as they open.
  // A wheel zoom takes ~290 ms (40 ms wheel debounce + 250 ms animation): flicks 0.6 s apart each loaded a whole screen
  // (10/27, PC 429), so did flicks 1 s apart with a fixed 400 ms pause (10/28); with 1.25 x the latest gap alone (or the
  // last three of the run) an uneven hand let the pause run out between two flicks and load a screen (10/28, 429 in
  // 5-17 s; at 1920x1080 one such screen already exceeds 180 requests a minute).
  var ZOOM_SETTLE_MS = 400;
  var ZOOM_RUN_MS = 900;
  var instances = new WeakMap();
  // 'vworld' is the Base map (the original value, kept for saved preferences).
  var CHOICES = ['vworld', 'satellite', 'hybrid', 'osm'];
  var PRIMARY = { vworld: 'base', satellite: 'satellite', hybrid: 'satellite' };
  var TEMPLATES = {
    base: ['/{z}/{x}/{y}.png', 'Base/{z}/{y}/{x}.png'],
    satellite: ['/satellite/{z}/{x}/{y}.jpeg', 'Satellite/{z}/{y}/{x}.jpeg'],
    overlay: ['/hybrid/{z}/{x}/{y}.png', 'Hybrid/{z}/{y}/{x}.png']
  };
  var LABELS = {
    vworld: ['일반', '브이월드 일반지도 선택'],
    satellite: ['위성', '브이월드 위성영상 선택'],
    hybrid: ['하이브리드', '브이월드 하이브리드 선택'],
    osm: ['OSM', 'OSM 지도 선택']
  };

  function cleanKey(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function cleanEndpoint(value) {
    // This is the dedicated service in the dedicated Cloudflare account only (isolated-v1);
    // never accept an arbitrary relay URL or the shared production account's subdomain.
    var endpoint = typeof value === 'string' ? value.trim().replace(/\/$/, '') : '';
    return /^https:\/\/birdmap-vworld-tiles\.birdmap-vworld-isolated\.workers\.dev\/tiles$/.test(endpoint) ? endpoint : '';
  }

  function savedPreference() {
    try {
      var value = global.localStorage.getItem(STORAGE_KEY);
      if (CHOICES.indexOf(value) >= 0) return value;
    } catch (_) { /* Maps remain usable when browser storage is unavailable. */ }
    return 'vworld';
  }

  function savePreference(value) {
    try { global.localStorage.setItem(STORAGE_KEY, value); } catch (_) { /* Optional preference only. */ }
  }

  function mount(options) {
    options = options || {};
    var map = options.map;
    var osm = options.osm;
    var L = global.L;
    if (!map || !osm || !L || !options.domesticBounds) {
      throw new Error('지도 선택기를 연결할 수 없습니다.');
    }
    if (instances.has(map)) {
      var existing = instances.get(map);
      if (options.config) existing.updateConfig(options.config);
      return existing;
    }

    // The application's domestic center policy is not a WMTS coverage guarantee.
    var domesticBounds = L.latLngBounds(options.domesticBounds);
    var initialConfig = options.config || {};
    var mode = initialConfig.vworldMode === undefined ? 'worker'
      : initialConfig.vworldMode === 'direct' || initialConfig.vworldMode === 'worker' ? initialConfig.vworldMode : '';
    var key = mode === 'direct' ? cleanKey(initialConfig.vworldKey) : '';
    var endpoint = cleanEndpoint(initialConfig.vworldTileEndpoint);
    var failedKeys = new Map();
    // Per lock: { stage (failed attempts), due, stable (timer), stableUntil }. One attempt (probe or trial) per page.
    var recs = new Map();
    var attempt = null, attemptSeq = 0, lastProbe = null, lastTrial = null, probeSeq = 0, probeTimer = null, probeAt = 0;
    var busyUntil = 0, busyRuns = 0, trialLog = [], manualRetry = false, retryHeldUntil = 0, holdTimer = null;
    // The one hold running since the page became online and visible again, and whether it was both at the last such event.
    var networkRetry = null;
    var wasReady = true;
    var preference = savedPreference();
    var active = 'osm';
    var reason = 'preparing';
    var errors = 0;
    var batchSuccesses = 0;
    var batchErrors = 0;
    var loading = false;
    // The current VWorld layer has finished a batch (until then OSM, when it was showing, stays underneath).
    var drawn = false;
    var destroyed = false;
    var generation = 0;
    var deadline = null;
    var settle = null;
    var vworld = null;
    var vworldKind = '';
    var tileHandlers = null;
    // The Hybrid overlay fails on its own: losing it keeps the satellite imagery instead of falling back to OSM.
    var overlay = null;
    var overlayHandlers = null;
    var overlayDeadline = null;
    var overlayState = 'off';
    var overlayErrors = 0;
    var overlayBatchSuccesses = 0;
    var overlayBatchErrors = 0;
    var overlayDrawn = false;
    var ui = null;
    var control = L.control({ position: 'topright' });

    // VWorld while any of the domestic area is in view; OSM takes over only once the view has left it entirely.
    function eligible() {
      return map.getZoom() >= VWORLD_MIN_ZOOM && domesticBounds.intersects(map.getBounds());
    }

    // OSM underneath fills what VWorld has no tiles for: around Korea below zoom 6, and beyond the border whenever the
    // view reaches past the domestic area. It is added once the VWorld batch has loaded, so OSM does not show through
    // over Korea while VWorld tiles are on their way. Coming back from OSM (an automatic attempt or a choice), OSM stays
    // until the new layer's first batch has loaded: no blank map meanwhile, and nothing to reload if the attempt fails.
    function syncBackdrop() {
      if (active === 'osm') return;
      var want = map.getZoom() < NATIVE_MIN_ZOOM || !domesticBounds.contains(map.getBounds());
      if (want && !loading && !map.hasLayer(osm)) osm.addTo(map);
      if (!want && drawn && map.hasLayer(osm)) map.removeLayer(osm);
    }

    function configId() {
      return mode === 'direct' && key ? 'direct:' + key : mode === 'worker' && endpoint ? 'worker:' + endpoint : '';
    }

    function lockId(kind) {
      return configId() ? configId() + '|' + kind : '';
    }

    function locked() {
      return preference !== 'osm' && !!lockId(PRIMARY[preference]) && failedKeys.has(lockId(PRIMARY[preference]));
    }

    function overlayLocked() {
      return preference === 'hybrid' && !!lockId('overlay') && failedKeys.has(lockId('overlay'));
    }

    function getState() {
      var now = repairNow(), want = wantedLock(), rec = recs.get(want);
      var primary = preference === 'osm' ? null : recs.get(lockId(PRIMARY[preference]));
      return {
        preference: preference,
        active: active,
        overlay: overlayState,
        transport: mode,
        reason: reason,
        eligible: eligible(),
        loading: loading,
        errors: errors,
        overlayErrors: overlayErrors,
        locked: locked(),
        overlayLocked: overlayLocked(),
        canRetry: !destroyed && preference !== 'osm' && (locked() || overlayLocked()) && eligible(),
        backdrop: active !== 'osm' && map.hasLayer(osm),
        deadlinePending: deadline !== null,
        partialRetryPending: repairTimer !== null,
        partialRetryActive: repairTasks.size,
        partialRetryTracked: repairHistory.size,
        // Attempts of the current run (1 once locked); 0 again once the type has stayed up for STABLE_MS.
        recoveryAttempts: primary ? primary.stage + 1 : 0,
        recoveryPhase: attempt && attempt.phase === 'trial' ? 'trial' : rec ? (rec.stage < 4 ? 'fast' : 'watch') : null,
        attemptId: attemptSeq,
        lastProbe: lastProbe,
        lastTrial: lastTrial,
        nextAttemptInMs: rec && !attempt ? Math.max(0, nextAt(want) - now) : null,
        busyInMs: Math.max(0, busyUntil - now),
        trialsInWindow: trialLog.filter(function (t) { return now - t < TRIAL_WINDOW_MS; }).length,
        stableInMs: primary && primary.stable !== null ? Math.max(0, primary.stableUntil - now) : 0,
        batchTimeoutMs: TILE_BATCH_TIMEOUT_MS,
        zoom: map.getZoom(),
        destroyed: destroyed
      };
    }

    function statusText() {
      if (reason === 'no_config') return '브이월드 준비 중 · OSM으로 볼 수 있어요';
      if (reason === 'zoom_out') return '지역을 확대하면 브이월드로 표시돼요';
      if (reason === 'outside_view') return '이 지역은 OSM으로 표시해요';
      if ((reason === 'tile_timeout' || reason === 'tile_error') && active === 'osm' && recs.has(wantedLock()) && recs.get(wantedLock()).stage >= 4) {
        return '브이월드 응답이 없어 OSM으로 보여 드려요 · 잠시 뒤 자동으로 다시 확인해요';
      }
      if (reason === 'tile_timeout') return '지도 응답이 늦어 OSM으로 전환했어요';
      if (reason === 'tile_error') return '지도를 불러오지 못해 OSM으로 전환했어요';
      if (reason === 'partial_error') return '일부 지도를 불러오지 못했어요 · OSM을 선택할 수 있어요';
      if (preference === 'hybrid' && active === 'satellite') return '도로·지명 표시를 불러오지 못해 위성영상만 보여요';
      if (active === 'vworld') return loading ? '브이월드 지도를 불러오는 중…' : '브이월드 표시 중';
      if (active === 'satellite') return loading ? '위성영상을 불러오는 중…' : '위성영상 표시 중';
      if (active === 'hybrid') return loading ? '하이브리드 지도를 불러오는 중…' : '하이브리드 표시 중';
      return 'OSM 표시 중';
    }

    function render() {
      if (!ui) return;
      CHOICES.forEach(function (choice) { ui.buttons[choice].setAttribute('aria-pressed', String(preference === choice)); });
      ui.container.setAttribute('data-active-provider', active);
      ui.container.setAttribute('data-preference', preference);
      // Notices (fallbacks, zoom/area hints, partial errors) are shown; the plain "표시 중" stays for screen readers.
      ui.container.setAttribute('data-notice', String(['no_config', 'zoom_out', 'outside_view', 'tile_timeout', 'tile_error', 'partial_error'].indexOf(reason) >= 0
        || (preference === 'hybrid' && active === 'satellite')));
      ui.status.textContent = statusText();
      ui.retry.hidden = !(preference !== 'osm' && (locked() || overlayLocked()));
      // Disabled while the Worker asked to wait (429) and for a moment after the explicit retry itself failed.
      var hold = Math.max(busyUntil, retryHeldUntil) - repairNow();
      ui.retry.disabled = !eligible() || hold > 0;
      if (hold > 0 && holdTimer === null && !destroyed) holdTimer = global.setTimeout(function () { holdTimer = null; render(); }, hold);
    }

    function clearDeadline() {
      if (deadline !== null) {
        global.clearTimeout(deadline);
        deadline = null;
      }
    }

    function clearOverlayDeadline() {
      if (overlayDeadline !== null) {
        global.clearTimeout(overlayDeadline);
        overlayDeadline = null;
      }
    }

    function clearSettle() {
      if (settle !== null) {
        global.clearTimeout(settle);
        settle = null;
      }
    }

    function current(token, layer) {
      return !destroyed && token === generation && active !== 'osm' && layer === vworld;
    }

    function overlayCurrent(token, layer) {
      return !destroyed && token === generation && layer === overlay;
    }

    function detachOverlay() {
      clearOverlayDeadline();
      var previous = overlay;
      var handlers = overlayHandlers;
      overlay = null;
      overlayHandlers = null;
      overlayState = 'off';
      if (previous) {
        stopRepairs(true, previous);
        if (handlers) previous.off(handlers);
        if (map.hasLayer(previous)) map.removeLayer(previous);
      }
    }

    // Partial repairs share one budget across primary map types and the Hybrid overlay (two in flight, eight starts and
    // one canary per rolling 60 s). They never enter the outage counters. Each layer keeps its own round (_repairRound).
    var repairHistory = new Map(), repairOrigins = new WeakMap(), repairTasks = new Set();
    var repairStarts = [], canaryStarts = [], repairTimer = null, repairDue = Infinity, repairEpoch = 0;
    var repairMoving = false, repairMovedAt = -Infinity;
    var repairDocument = global.document || document;
    function repairNow() { return global.performance ? global.performance.now() : Date.now(); }
    // Four fast attempts, then one probe per 15 minutes; never restart the fast sequence on a view change.
    function repairPause(n) { return (n < 4 ? RECOVERY_DELAYS_MS[n] : SLOW_REPAIR_DELAY_MS) + Math.random() * 15000; }
    function repairId(layer, key) { return lockId(layer._birdmapKind) + '|' + key; }
    function viewFailures(layer) { return layer._viewTiles().failed || []; }
    function repairLive(token, layer) { return layer === overlay ? overlayCurrent(token, layer) : current(token, layer); }
    function repairCurrent(task) { return repairLive(task.token, task.layer) && task.epoch === repairEpoch; }
    // The shown layers whose failed tiles may be repaired: the VWorld layer and its Hybrid overlay.
    function repairLayers() {
      return [vworld, overlay].filter(function (layer) { return layer && repairLive(generation, layer) && map.hasLayer(layer); });
    }
    // At the bound, drop the oldest record that `kept` does not protect.
    function makeRoom(history, kept) {
      if (history.size < REPAIR_HISTORY_MAX) return true;
      var keys = history.keys(), next;
      while (!(next = keys.next()).done) if (!kept(next.value)) { history.delete(next.value); return true; }
      return false;
    }
    function repairRecord(layer, key) {
      var id = repairId(layer, key), record = repairHistory.get(id), kept = new Set([id]);
      if (!record && repairHistory.size >= REPAIR_HISTORY_MAX) {
        repairTasks.forEach(function (task) { kept.add(task.record.id); });
        repairLayers().forEach(function (shown) { viewFailures(shown).forEach(function (k) { kept.add(repairId(shown, k)); }); });
      }
      if (!record && makeRoom(repairHistory, function (other) { return kept.has(other); })) {
        record = { id: id, key: key, n: 0, next: repairNow() + repairPause(0), offline: offline() };
        repairHistory.set(id, record);
      }
      return record;
    }
    function clearRepairTimer() {
      if (repairTimer !== null) global.clearTimeout(repairTimer);
      repairTimer = null;
      repairDue = Infinity;
    }
    function repairNotice(layer) {
      if (!current(generation, layer) || !map.hasLayer(layer) || loading) return;
      reason = viewFailures(layer).length ? 'partial_error' : drawn ? 'ready' : 'loading';
      render();
    }
    function completeRepair(task, ok) {
      if (task.done) return;
      task.done = true;
      global.clearTimeout(task.timer);
      repairTasks.delete(task);
      // A repair cancelled before its answer (Leaflet dropped its tile on a move, the page hid, the network went, the
      // layer left) gets its attempt back; the request it sent still counts against the start budget. Only an answer or
      // the 12 s timeout uses an attempt and its backoff.
      if (ok) repairHistory.delete(task.record.id);
      else if (task.cancelled && !task.timedOut) task.record.n = Math.max(0, task.record.n - 1);
      else task.record.next = repairNow() + repairPause(task.record.n);
      if (repairCurrent(task) && task.canary && task.layer._repairRound === task.round) {
        if (ok) task.round.ready = true;
        else task.layer._repairRound = null;
      }
      // A finished task frees a slot either layer may be waiting for.
      later(function () {
        if (vworld) repairNotice(vworld);
        scheduleRepair();
      });
    }
    function abortRepair(task, discard, timedOut) {
      if (task.done) return;
      // Prevent the old img completion callback from calling Leaflet a second time.
      task.cancelled = true;
      task.timedOut = !!timedOut;
      if (task.el) L.DomEvent.off(task.el);
      if (!discard && repairLive(task.token, task.layer) && task.layer._tiles[task.key] && task.layer._tiles[task.key].el === task.el) {
        task.layer._tileReady(task.layer._tiles[task.key].coords, new Error('tile repair stopped'), task.el);
      }
      // Leaflet 1.9.3 ignores _tileReady once src is empty: settle the live tile before cancelling transport.
      if (task.el) task.el.src = L.Util.emptyImageUrl;
      completeRepair(task, false);
    }
    // Every repair, or (`only`) those of one layer that is leaving.
    function stopRepairs(discard, only) {
      if (!only) { repairEpoch++; clearRepairTimer(); }
      [vworld, overlay, only].forEach(function (layer) { if (layer && (!only || layer === only)) layer._repairRound = null; });
      Array.from(repairTasks).forEach(function (task) { if (!only || task.layer === only) abortRepair(task, discard); });
    }
    // One timer for both layers, at the earliest time either needs; it pumps each shown layer.
    function scheduleRepair(delay) {
      if (delay !== undefined && !isFinite(delay)) return;
      if (destroyed || repairDocument.hidden || offline()) return;
      if (!repairLayers().some(function (layer) { return layer._repairRound || viewFailures(layer).length; })) return;
      var wait = Math.max(1, delay || 1), due = repairNow() + wait;
      if (repairTimer !== null && repairDue <= due) return;
      clearRepairTimer();
      repairDue = due;
      repairTimer = global.setTimeout(function () {
        repairTimer = null;
        repairDue = Infinity;
        repairLayers().forEach(function (layer) { pumpRepairs(layer); });
      }, wait);
    }
    function pumpRepairs(layer) {
      if (repairLayers().indexOf(layer) < 0 || repairDocument.hidden || offline()) return;
      var now = repairNow();
      if (repairMoving) return; // moveend/zoomend wakes this queue.
      if (layer._zoomRest || map._animatingZoom || (map.scrollWheelZoom && map.scrollWheelZoom._startTime)) return scheduleRepair(300);
      if (now < repairMovedAt + 750) return scheduleRepair(repairMovedAt + 750 - now);
      // Normal activity owns the old inactivity deadline. A repair must not prolong it. No repair during a recovery
      // probe or trial either (their own budget; a finished attempt wakes this queue).
      if (loading || attempt || repairLayers().some(function (shown) { return shown._unanswered(); }) || repairTasks.size >= 2) return;
      repairStarts = repairStarts.filter(function (t) { return now - t < 60000; });
      canaryStarts = canaryStarts.filter(function (t) { return now - t < 60000; });
      if (repairStarts.length >= 8) return scheduleRepair(repairStarts[0] + 60000 - now);
      var failed = new Set(viewFailures(layer)), candidates = [], followers = [], earliest = Infinity;
      // Map insertion order is rotated only on an actual start: older due keys cannot starve.
      repairHistory.forEach(function (record) {
        if (record.id !== repairId(layer, record.key) || !failed.has(record.key) || !layer._tiles[record.key].loaded) return;
        if (record.next <= now) candidates.push(record);
        else earliest = Math.min(earliest, record.next);
        // A successful canary covers the initial jitter of the whole view, but never skips a failed retry's backoff.
        if (record.next <= now || record.n === 0) followers.push(record);
      });
      var round = layer._repairRound;
      if (!round) {
        if (!candidates.length) return scheduleRepair(earliest - now);
        if (canaryStarts.length) return scheduleRepair(canaryStarts[0] + 60000 - now);
        layer._repairRound = { ready: false, queue: followers.filter(function (r) { return r !== candidates[0]; }).slice(0, 7).map(function (r) { return { record: r, el: layer._tiles[r.key].el }; }) };
        startRepair(generation, layer, candidates[0], true);
        return;
      }
      if (!round.ready) return;
      while (round.queue.length && repairTasks.size < 2 && repairStarts.length < 8) {
        var item = round.queue.shift(), tile = layer._tiles[item.record.key];
        if (tile && tile.el === item.el && failed.has(item.record.key) && (item.record.next <= now || item.record.n === 0)) startRepair(generation, layer, item.record, false);
      }
      if (!Array.from(repairTasks).some(function (task) { return task.layer === layer; })) {
        layer._repairRound = null;
        scheduleRepair();
      }
    }
    function startRepair(token, layer, record, canary) {
      var key = record.key, previous = layer._tiles[key];
      if (!previous || !previous.loaded || previous.el.className.indexOf('leaflet-tile-loaded') >= 0) return;
      var task = { token: token, layer: layer, epoch: repairEpoch, key: key, record: record, canary: canary, round: layer._repairRound, done: false };
      // createTile consumes the permit before assigning img.src. Normal tiles created by _update stay normal.
      layer._birdmapRepair = task;
      var parent = previous.el.parentNode;
      try { layer._removeTile(key); layer._update(); }
      catch (_) {
        // Keep the failed tile retryable if Leaflet cannot construct its replacement.
        if (!layer._tiles[key]) {
          layer._tiles[key] = previous;
          if (parent) parent.appendChild(previous.el);
        }
        if (task.el) abortRepair(task, false);
        else completeRepair(task, false);
        layer._repairRound = null;
      }
      finally { layer._birdmapRepair = null; }
      if (task.done || !task.el) { layer._repairRound = null; return; }
      task.timer = global.setTimeout(function () { if (repairCurrent(task)) abortRepair(task, false, true); }, TILE_BATCH_TIMEOUT_MS);
    }
    // A move keeps repairs in flight: Leaflet keeps their tiles while they stay in view, and a tile it drops (out of range,
    // another zoom level) cancels its repair without using an attempt (_dropRepairs). Nothing new starts until the move
    // has ended and the 750 ms quiet period has passed.
    function repairMoveStart() { repairMoving = true; clearRepairTimer(); stopOsmRepairs(); }
    function repairMoveEnd() {
      repairMoving = false; repairMovedAt = repairNow();
      if (vworld) repairNotice(vworld);
      scheduleRepair(750);
      scheduleOsmRepair(750);
    }
    function repairVisibility() {
      noteReadiness();
      if (repairDocument.hidden) { stopRepairs(false); stopOsmRepairs(); }
      else { scheduleRepair(); scheduleOsmRepair(); }
    }

    function offline() { return global.navigator && global.navigator.onLine === false; }
    function clearNetworkRetry() {
      if (networkRetry !== null) global.clearTimeout(networkRetry);
      networkRetry = null;
    }
    // Online and visible. Becoming so (from offline or hidden, in either order) starts the one NETWORK_RETRY_MS hold;
    // going offline or hidden cancels it. Repeated online or visibilitychange events while already ready change nothing,
    // so they and the recovery timers never start a second attempt. An online event alone does not prove the Internet is
    // back: a failure after the hold locks the layer again at its next pause.
    function ready() { return !offline() && !repairDocument.hidden; }
    function noteReadiness() {
      var now = ready();
      // Hidden or offline: a probe in flight is dropped (its sending time and pause kept), a trial is cancelled.
      if (!now) { clearNetworkRetry(); abortAttempt(); clearProbeTimer(); }
      else if (!wasReady) {
        clearNetworkRetry();
        networkRetry = global.setTimeout(function () { networkRetry = null; resumeLocks(); }, NETWORK_RETRY_MS);
      }
      wasReady = now;
    }
    function repairNetwork() {
      noteReadiness();
      if (offline()) { stopRepairs(false); stopOsmRepairs(); return; }
      // Tiles that failed while offline failed for the network, not VWorld: their first repair comes due at once (the
      // canary and start permits still apply). A failure seen online keeps its pause.
      repairHistory.forEach(function (r) { if (r.offline && r.n === 0) r.next = Math.min(r.next, repairNow() + 750); });
      scheduleRepair();
      // Wake failed OSM tiles promptly without redrawing successful tiles or refunding request permits.
      osmFailures.forEach(function (r) { if (r.n < 4) r.next = Math.min(r.next, repairNow() + 750); });
      clearOsmTimer(); scheduleOsmRepair(750);
    }
    // At the end of the hold the next probe is scheduled at its own time: a lock taken offline is due at once (A-4), one
    // that came due meanwhile runs now (A-5); being shown or online again never moves a time earlier.
    function resumeLocks() {
      if (destroyed || !ready() || networkRetry !== null) return;
      scheduleProbe();
    }

    // The supplied OSM layer stays a normal Leaflet TileLayer. Repair only its failed visible tiles, with its own
    // conservative budget (two in flight, eight starts per 10 s, four fast attempts then 15-minute probes).
    var osmFailures = new Map(), osmTasks = new Map(), osmStarts = [], osmTimer = null;
    var osmPauses = [5000, 15000, 30000, 60000];
    function clearOsmTimer() { if (osmTimer !== null) global.clearTimeout(osmTimer); osmTimer = null; }
    function osmVisible(key) {
      var tile = osm._tiles && osm._tiles[key];
      if (!tile || !map.hasLayer(osm)) return false;
      var range = osm._pxBoundsToTileRange(osm._getTiledPixelBounds(map.getCenter()));
      return tile.coords.z === osm._tileZoom && range.contains(tile.coords);
    }
    function finishOsmRepair(key, ok) {
      var task = osmTasks.get(key), record = osmFailures.get(key);
      if (task) { global.clearTimeout(task.timer); osmTasks.delete(key); }
      if (ok) osmFailures.delete(key);
      else if (record) record.next = repairNow() + (record.n < 4 ? osmPauses[record.n] : SLOW_REPAIR_DELAY_MS);
      scheduleOsmRepair();
    }
    function stopOsmRepairs() {
      clearOsmTimer();
      osmTasks.forEach(function (task, key) {
        L.DomEvent.off(task.el);
        if (osm._tiles[key] && osm._tiles[key].el === task.el) osm._tileReady(osm._tiles[key].coords, new Error('tile repair stopped'), task.el);
        task.el.src = L.Util.emptyImageUrl;
        finishOsmRepair(key, false);
      });
      clearOsmTimer();
    }
    function scheduleOsmRepair(delay) {
      if (destroyed || !osmFailures.size || !map.hasLayer(osm) || repairDocument.hidden || offline() || osmTimer !== null) return;
      osmTimer = global.setTimeout(function () { osmTimer = null; pumpOsmRepairs(); }, Math.max(1, delay || 1));
    }
    function pumpOsmRepairs() {
      if (destroyed || !map.hasLayer(osm) || repairDocument.hidden || offline()) return;
      if (repairMoving) return;
      if (map._animatingZoom || (map.scrollWheelZoom && map.scrollWheelZoom._startTime)) return scheduleOsmRepair(300);
      var now = repairNow(), earliest = Infinity;
      if (now < repairMovedAt + 750) return scheduleOsmRepair(repairMovedAt + 750 - now);
      osmStarts = osmStarts.filter(function (t) { return now - t < 10000; });
      if (osmTasks.size >= 2) return;
      if (osmStarts.length >= 8) return scheduleOsmRepair(osmStarts[0] + 10000 - now);
      osmFailures.forEach(function (record, key) {
        if (osmTasks.size >= 2 || osmStarts.length >= 8 || osmTasks.has(key) || !osmVisible(key)) return;
        if (record.next > now) { earliest = Math.min(earliest, record.next); return; }
        var previous = osm._tiles[key], parent = previous.el.parentNode;
        if (!previous.loaded) return;
        var task = { el: null, timer: null };
        // Reserve before _update can assign img.src. A replacement is a normal Leaflet tile with fresh handlers.
        osmTasks.set(key, task); record.n++; osmStarts.push(now);
        try {
          osm._removeTile(key); osm._update();
          var tile = osm._tiles[key];
          if (!tile) throw new Error('tile replacement missing');
          task.el = tile.el;
          task.timer = global.setTimeout(function () {
            if (osmTasks.get(key) !== task) return;
            L.DomEvent.off(task.el);
            if (osm._tiles[key] && osm._tiles[key].el === task.el) osm._tileReady(osm._tiles[key].coords, new Error('tile repair timeout'), task.el);
            task.el.src = L.Util.emptyImageUrl;
            finishOsmRepair(key, false);
          }, TILE_BATCH_TIMEOUT_MS);
        } catch (_) {
          if (!osm._tiles[key]) { osm._tiles[key] = previous; if (parent) parent.appendChild(previous.el); }
          var replacement = osm._tiles[key];
          if (replacement.el !== previous.el) {
            L.DomEvent.off(replacement.el);
            osm._tileReady(replacement.coords, new Error('tile repair stopped'), replacement.el);
            replacement.el.src = L.Util.emptyImageUrl;
          }
          finishOsmRepair(key, false);
        }
      });
      if (!osmTasks.size && isFinite(earliest)) scheduleOsmRepair(earliest - now);
      else if (osmStarts.length >= 8) scheduleOsmRepair(osmStarts[0] + 10000 - now);
    }
    var osmHandlers = {
      tileerror: function (e) {
        if (destroyed || !e || !e.coords) return;
        var key = osm._tileCoordsToKey(e.coords), tile = osm._tiles[key];
        if (!tile || tile.el !== e.tile) return;
        if (!osmFailures.has(key) && makeRoom(osmFailures, function (k) { return k === key || osmTasks.has(k) || osmVisible(k); })) {
          osmFailures.set(key, { n: 0, next: repairNow() + osmPauses[0] });
        }
        if (osmTasks.has(key)) finishOsmRepair(key, false);
        else scheduleOsmRepair(osmPauses[0]);
      },
      tileload: function (e) {
        if (!e || !e.coords) return;
        var key = osm._tileCoordsToKey(e.coords), tile = osm._tiles[key];
        if (tile && tile.el === e.tile) finishOsmRepair(key, true);
      },
      add: function () { scheduleOsmRepair(); },
      remove: stopOsmRepairs
    };

    function detachVworld() {
      generation++;
      stopRepairs(true);
      clearDeadline();
      detachOverlay();
      var previous = vworld;
      var handlers = tileHandlers;
      vworld = null;
      vworldKind = '';
      tileHandlers = null;
      loading = false;
      active = 'osm';
      if (previous) {
        if (handlers) previous.off(handlers);
        if (map.hasLayer(previous)) map.removeLayer(previous);
      }
    }

    function showOsm(nextReason) {
      if (vworld) detachVworld();
      else clearDeadline();
      active = 'osm';
      loading = false;
      reason = nextReason;
      if (!map.hasLayer(osm)) osm.addTo(map);
      render();
    }

    // Automatic recovery of a locked type (or the Hybrid overlay). Every wait is one time per lock, `due` (the last
    // attempt sent, or the lock, plus the stage's pause and jitter), held back by a 429 (busyUntil) and by the trial
    // budget: nextAt. Hidden, offline and online events never move it earlier.
    function rest(rec, from) {
      var watch = rec.stage >= RECOVERY_DELAYS_MS.length;
      rec.due = from + (watch ? SLOW_REPAIR_DELAY_MS : RECOVERY_DELAYS_MS[rec.stage]) + Math.random() * (watch ? 180000 : 15000);
    }
    function trialFreeAt(now) {
      trialLog = trialLog.filter(function (t) { return now - t < TRIAL_WINDOW_MS; });
      return trialLog.length >= TRIAL_MAX ? trialLog[trialLog.length - TRIAL_MAX] + TRIAL_WINDOW_MS : 0;
    }
    function nextAt(id) {
      return Math.max(recs.get(id).due, busyUntil, trialFreeAt(repairNow()));
    }
    // The lock an attempt would serve now: the chosen type, or the Hybrid overlay over satellite imagery already shown.
    function wantedLock() {
      if (destroyed || preference === 'osm' || !configId()) return '';
      var id = lockId(PRIMARY[preference]);
      if (failedKeys.has(id)) return id;
      return overlayLocked() && vworld && drawn ? lockId('overlay') : '';
    }
    function clearProbeTimer() {
      if (probeTimer !== null) global.clearTimeout(probeTimer);
      probeTimer = null;
    }
    // The one probe timer of the page (none while hidden, offline, in the hold, outside the domestic view or attempting).
    function scheduleProbe() {
      var id = attempt || !ready() || networkRetry !== null || !eligible() ? '' : wantedLock();
      var at = id && recs.has(id) ? nextAt(id) : Infinity;
      if (probeTimer !== null && probeAt === at) return;
      clearProbeTimer();
      if (!isFinite(at)) return;
      probeAt = at;
      probeTimer = global.setTimeout(function () {
        probeTimer = null;
        var due = attempt || !ready() || networkRetry !== null || !eligible() ? '' : wantedLock();
        if (due && recs.has(due) && repairNow() >= nextAt(due)) startProbe(due);
        else scheduleProbe();
      }, Math.max(1, at - repairNow()));
    }
    // A failure seen online waits the stage's pause from now. A relock within STABLE_MS of a recovery moves the stage on;
    // an explicit retry that failed keeps it. A lock taken offline is due once the page is online and visible again for
    // a second, at the same stage (the network failed, not VWorld; A-4).
    function lock(id, why) {
      failedKeys.set(id, why);
      var rec = recs.get(id);
      if (!rec) recs.set(id, rec = { stage: 0, stable: null });
      else if (rec.stable !== null) { global.clearTimeout(rec.stable); rec.stable = null; if (!offline()) rec.stage++; }
      if (offline()) rec.due = repairNow();
      else rest(rec, repairNow());
      if (manualRetry) retryHeldUntil = repairNow() + RETRY_HOLD_MS;
      manualRetry = false;
      scheduleProbe();
    }
    // A loaded view of a type that had failed: its pauses start over once it has stayed up for STABLE_MS.
    function markStable(id) {
      var rec = recs.get(id);
      if (!rec || rec.stable !== null || failedKeys.has(id)) return;
      rec.stableUntil = repairNow() + STABLE_MS;
      rec.stable = global.setTimeout(function () { if (recs.get(id) === rec) recs.delete(id); }, STABLE_MS);
    }

    function startProbe(id) {
      var a = attempt = { id: ++attemptSeq, lock: id, kind: id.slice(id.lastIndexOf('|') + 1), config: configId(), phase: 'probe', at: repairNow() };
      // Direct mode reads VWorld's own API, which offers no CORS for a diagnostic read: the trial screen alone decides
      // (under the same trial conditions and budget).
      if (mode !== 'worker') { a.direct = true; return probeDone(a, 'ok'); }
      var tile = PROBE_TILES[probeSeq++ % PROBE_TILES.length];
      try {
        a.controller = new global.AbortController();
        a.timer = global.setTimeout(function () { probeDone(a, 'fail'); }, PROBE_TIMEOUT_MS);
        global.fetch(template(a.kind).replace('{z}', tile[0]).replace('{x}', tile[1]).replace('{y}', tile[2]),
          { mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: a.controller.signal })
          .then(function (response) { return checkProbe(a, response); })
          .then(function () { probeDone(a, 'ok'); }, function (why) { probeDone(a, why === 'busy' ? 'busy' : a.aborted ? 'aborted' : 'fail'); });
      } catch (_) { probeDone(a, 'fail'); }
    }
    // Status 200, the type's image type, at most PROBE_MAX_BYTES counted while streaming, and a real 256 x 256 decode.
    function checkProbe(a, response) {
      if (attempt !== a) throw 'stale';
      if (response.status === 429) { a.retryAfter = response.headers.get('Retry-After'); throw 'busy'; }
      var type = String(response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      var length = response.headers.get('Content-Length');
      if (response.status !== 200 || type !== (a.kind === 'satellite' ? 'image/jpeg' : 'image/png')) throw 'fail';
      // Content-Length only refuses early; the stream count below is the limit. No stream: nothing is read.
      if ((length !== null && +length > PROBE_MAX_BYTES) || !response.body || typeof response.body.getReader !== 'function') throw 'fail';
      var reader = response.body.getReader(), parts = [], total = 0;
      function next() {
        return reader.read().then(function (step) {
          if (attempt !== a) throw 'stale';
          if (step.done) return decodeTile(new global.Blob(parts, { type: type }));
          total += step.value.byteLength;
          if (total > PROBE_MAX_BYTES) throw 'fail';
          parts.push(step.value);
          return next();
        });
      }
      return next();
    }
    function decodeTile(blob) {
      var square = function (w, h) { if (w !== 256 || h !== 256) throw 'fail'; };
      if (global.createImageBitmap) {
        return global.createImageBitmap(blob).then(function (bitmap) {
          var w = bitmap.width, h = bitmap.height;
          if (bitmap.close) bitmap.close();
          square(w, h);
        });
      }
      var url = global.URL.createObjectURL(blob), img = new global.Image();
      var decoded = img.decode ? (img.src = url, img.decode())
        : new Promise(function (ok, no) { img.onload = ok; img.onerror = no; img.src = url; });
      return decoded.then(function () { global.URL.revokeObjectURL(url); square(img.naturalWidth, img.naturalHeight); },
        function () { global.URL.revokeObjectURL(url); throw 'fail'; });
    }
    function busyWait(value) {
      var ms = /^\d+$/.test(String(value).trim()) ? +value * 1000 : value ? Date.parse(value) - Date.now() : NaN;
      return (isFinite(ms) ? Math.min(BUSY_MAX_MS, Math.max(BUSY_MIN_MS, ms)) : BUSY_MS) + Math.random() * 15000;
    }
    function probeDone(a, result) {
      if (attempt !== a || a.phase !== 'probe') return;
      global.clearTimeout(a.timer);
      // Ends whatever is still being received (an early refusal, a body past the limit) and frees the connection.
      if (a.controller) a.controller.abort();
      attempt = null;
      var rec = recs.get(a.lock), now = repairNow();
      if (result === 'busy' && ++busyRuns >= BUSY_RUNS_MAX) result = 'fail';
      if (result === 'busy') busyUntil = now + busyWait(a.retryAfter);
      else if (result !== 'aborted') busyRuns = 0;
      if (!a.direct) lastProbe = result;
      if (rec && result === 'fail') { rec.stage++; rest(rec, a.at); }
      // Aborted (hidden, offline, another choice): the probe was sent, so its time and pause stand (no stage used).
      else if (rec && result === 'aborted') rest(rec, a.at);
      else if (rec && result === 'ok') {
        if (!destroyed && configId() === a.config && failedKeys.has(a.lock) && a.lock === wantedLock() && eligible() && ready()
          && networkRetry === null && !repairTasks.size && !trialFreeAt(now)) return startTrial(a);
        rest(rec, a.at);
      }
      render(); scheduleRepair(); scheduleProbe();
    }
    // A hidden copy of the locked layer (opacity 0) loads one screen while OSM stays shown. The first batch that ends
    // without being cancelled decides: at least RECOVERED_SHARE of the view loaded makes it the shown layer.
    function startTrial(a) {
      var opts = tileOptions(), layer;
      attempt = a; a.phase = 'trial'; a.at = repairNow();
      trialLog.push(a.at);
      opts.opacity = 0;
      if (a.kind === 'overlay') opts.zIndex = 3;
      try { layer = new SettlingTileLayer(template(a.kind), opts); } catch (_) { return trialDone(a, 'fail'); }
      layer._birdmapKind = a.kind;
      a.layer = layer;
      // Every verdict is taken on the next turn from the tiles of the view shown then, never from a batch's counts: Leaflet
      // merges a move into the batch still loading without a new 'loading', so counts and batches can belong to a screen
      // already left (Codex PR #114 review F1). An outage of that view fails at once; otherwise only a finished batch decides.
      // The view counts every valid tile it needs, created or not (a drag on a phone creates none until it ends), and no
      // verdict but an outage is taken while the map moves; the move's end judges again (Codex PR #114 mobile review).
      var judge = function () {
        later(function () {
          if (attempt !== a) return;
          var view = layer._trialView(), open = view.total - view.loaded - view.failed;
          if (outage(view.failed, view.loaded, open, false)) return trialDone(a, 'fail');
          if (layer._loading || a.moving || mapMoving(layer)) return;
          if (!view.total) return trialDone(a, 'cancel');
          if (view.loaded >= RECOVERED_SHARE * view.total) return trialDone(a, 'confirm');
          if (!open) trialDone(a, 'fail');
        });
      };
      a.moving = mapMoving(layer);
      a.mapHandlers = { movestart: function () { a.moving = true; }, moveend: function () { a.moving = false; judge(); } };
      map.on(a.mapHandlers);
      var arm = function () {
        global.clearTimeout(a.deadline);
        a.deadline = global.setTimeout(function () { trialDone(a, 'fail'); }, TILE_BATCH_TIMEOUT_MS);
      };
      a.handlers = {
        tileload: arm,
        tileabort: arm,
        tileerror: function () { arm(); judge(); },
        load: function (e) { if (!(e && e.cancelled)) judge(); }
      };
      layer.on(a.handlers);
      arm();
      a.cap = global.setTimeout(function () { trialDone(a, 'cancel'); }, TRIAL_CAP_MS);
      layer.addTo(map);
    }
    function trialDone(a, verdict) {
      if (attempt !== a || a.phase !== 'trial') return;
      global.clearTimeout(a.deadline);
      global.clearTimeout(a.cap);
      attempt = null;
      var layer = a.layer, rec = recs.get(a.lock);
      if (layer) layer.off(a.handlers);
      if (a.mapHandlers) map.off(a.mapHandlers);
      if (verdict === 'confirm' && !destroyed && configId() === a.config && failedKeys.has(a.lock) && a.lock === wantedLock() && eligible()) {
        lastTrial = verdict;
        failedKeys.delete(a.lock);
        if (a.kind === 'overlay') showOverlay(layer);
        else showVworld(layer);
        markStable(a.lock);
        syncBackdrop(); render(); scheduleRepair(); scheduleProbe();
        return;
      }
      if (verdict === 'confirm') verdict = 'cancel';
      lastTrial = verdict;
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
      // A failure moves the stage on; a cancelled trial keeps it. Either way the next wait counts from the trial.
      if (rec) { if (verdict === 'fail') rec.stage++; rest(rec, a.at); }
      render(); scheduleRepair(); scheduleProbe();
    }
    // Hidden, offline, another type or OSM, explicit retry, settings changed, destroyed.
    function abortAttempt() {
      var a = attempt;
      if (!a) return;
      if (a.phase === 'probe') { a.aborted = true; probeDone(a, 'aborted'); }
      else trialDone(a, 'cancel');
    }

    // A batch's verdict from its counts alone, not the order the tiles answered in. Tiles still unanswered count as
    // possible successes, so a verdict before the batch ends is one its end could not change.
    function outage(failed, loaded, unanswered, shown) {
      return (failed >= MAX_TILE_ERRORS && failed > loaded + unanswered) || (failed > 0 && loaded + unanswered === 0 && !shown);
    }

    // A layer is never removed inside its own Leaflet event: GridLayer._tileReady goes on using this._map after firing
    // 'load' (removing the layer there threw on _fadeAnimated, 10/28). The fallback runs on the next turn, and only for
    // the same layer, generation and batch: a newer batch begun meanwhile is judged by its own tiles (10/28, Codex 2nd
    // review: an older batch's verdict removed the one that followed).
    function later(fn) {
      global.setTimeout(fn, 0);
    }

    // A drag (mouse or touch), its inertia, an animated pan or zoom, a pinch, a wheel notch waiting or a layer waiting
    // for a zoom to settle: the view a trial would be judged on is not the one the map stops at.
    function mapMoving(layer) {
      var drag = map.dragging, touch = map.touchZoom, wheel = map.scrollWheelZoom;
      return !!((drag && drag.moving && drag.moving()) || (map._panAnim && map._panAnim._inProgress) || map._animatingZoom
        || (touch && touch._zooming) || (wheel && wheel._startTime) || layer._zoomRest);
    }

    // Whether a batch that has just finished ends a recovery (see RECOVERED_SHARE).
    function recovered(layer, e) {
      if (e && e.cancelled) return false;
      var view = layer._viewTiles();
      return view.total > 0 && view.loaded >= RECOVERED_SHARE * view.total;
    }

    // Failed credentials are remembered only in memory (lock above). Changing views or providers cannot create an
    // automatic retry loop for the same key in this session.
    function fail(nextReason, token, layer) {
      if (!current(token, layer)) return;
      lock(lockId(vworldKind), nextReason);
      showOsm(nextReason);
    }

    function failOverlay(token, layer) {
      if (!overlayCurrent(token, layer)) return;
      lock(lockId('overlay'), 'overlay_error');
      detachOverlay();
      overlayState = 'failed';
      if (active === 'hybrid') active = 'satellite';
      render();
    }

    function armDeadline(token, layer) {
      clearDeadline();
      var timer = global.setTimeout(function () {
        if (!current(token, layer) || deadline !== timer) return;
        deadline = null;
        fail('tile_timeout', token, layer);
      }, TILE_BATCH_TIMEOUT_MS);
      deadline = timer;
    }

    function armOverlayDeadline(token, layer) {
      clearOverlayDeadline();
      var timer = global.setTimeout(function () {
        if (!overlayCurrent(token, layer) || overlayDeadline !== timer) return;
        overlayDeadline = null;
        failOverlay(token, layer);
      }, TILE_BATCH_TIMEOUT_MS);
      overlayDeadline = timer;
    }

    function template(kind) {
      // Leaflet necessarily holds its request URL while a layer exists.
      // No credential, request URL, or error event is exposed by this API.
      return mode === 'worker' ? endpoint + TEMPLATES[kind][0]
        : 'https://api.vworld.kr/req/wmts/1.0.0/' + encodeURIComponent(key) + '/' + TEMPLATES[kind][1];
    }

    // Leaflet 1.9 TileLayer that skips the levels a zoom burst only passes through (see ZOOM_SETTLE_MS). It overrides
    // the GridLayer zoom handlers only; pans, jumps (setView without animation), pinches and lone zooms load as before.
    var tileProto = L.TileLayer.prototype;
    var SettlingTileLayer = L.TileLayer.extend({
      createTile: function (coords, done) {
        var task = this._birdmapRepair;
        if (!task || this._tileCoordsToKey(coords) !== task.key) return tileProto.createTile.call(this, coords, done);
        var now = repairNow();
        repairStarts.push(now); if (task.canary) canaryStarts.push(now);
        task.record.n++;
        repairHistory.delete(task.record.id); repairHistory.set(task.record.id, task.record);
        repairTasks.add(task);
        var tile = tileProto.createTile.call(this, coords, function (error, el) {
          if (!task.cancelled && !task.done) done(error, el);
        });
        task.el = tile; repairOrigins.set(tile, task);
        return tile;
      },
      _animateZoom: function (e) {
        // Only an animated zoom ending starts the clock for the next one (not a jump to a search result).
        this._zoomStarted = true;
        var gap = Date.now() - (this._zoomEndedAt || 0);
        // The end of a pinch is the only zoom animation Leaflet starts with noUpdate (it passes zoomSnap).
        var lone = e.noUpdate || (!this._zoomRest && gap > ZOOM_RUN_MS);
        if (lone) return tileProto._animateZoom.call(this, e);
        // The hand's recent rhythm, across runs: the last eight gaps between zooms of a run (lone zooms not counted).
        this._runGaps = (this._runGaps || []).concat(gap).slice(-8);
        this._restMs = Math.max(ZOOM_SETTLE_MS, Math.min(ZOOM_RUN_MS, Math.round(Math.max.apply(null, this._runGaps) * 1.25)));
        this._restAfterZoom();
        // Only rescale what is drawn: _setView would still load the new level (updateWhenZooming).
        this._setZoomTransforms(e.center, e.zoom);
      },
      _resetView: function (e) {
        var burst = e && e.type === 'zoom' && !e.pinch;
        if (burst && this._zoomStarted) { this._zoomEndedAt = Date.now(); this._zoomStarted = false; }
        if (!(burst && this._zoomRest)) return tileProto._resetView.call(this, e);
        this._restAfterZoom();
        this._setZoomTransforms(this._map.getCenter(), this._map.getZoom());
      },
      _onMoveEnd: function () {
        if (!this._zoomRest) tileProto._onMoveEnd.call(this);
      },
      _restAfterZoom: function () {
        var layer = this;
        global.clearTimeout(layer._zoomRest);
        var id = layer._zoomRest = global.setTimeout(function () {
          var map = layer._map, wheel = map && map.scrollWheelZoom;
          // A zoom animation (250 ms) outlasts the pause, or a wheel notch waits in Leaflet's debounce: wait for the zoom;
          // its end restarts the pause.
          if (map && (map._animatingZoom || (wheel && wheel._startTime))) return layer._restAfterZoom();
          // A notch just out of the debounce starts its zoom on the next animation frame (Leaflet _tryAnimatedZoom); a
          // pause ending in that frame loaded the level being left (11/01, 1920x1080 uneven flicks: 40 tiles, then 429).
          // Look once more after that frame: a zoom begun meanwhile has restarted the pause.
          L.Util.requestAnimFrame(function () {
            if (layer._zoomRest !== id) return;
            map = layer._map; wheel = map && map.scrollWheelZoom;
            if (map && (map._animatingZoom || (wheel && wheel._startTime))) return layer._restAfterZoom();
            layer._zoomRest = null;
            if (map) tileProto._resetView.call(layer);
          });
        }, layer._restMs || ZOOM_SETTLE_MS);
      },
      // The tiles of the current view at the current level: how many there are and how many loaded without an error.
      _viewTiles: function () {
        var range = this._pxBoundsToTileRange(this._getTiledPixelBounds(this._map.getCenter())), total = 0, loaded = 0, failed = [];
        for (var key in this._tiles) {
          var tile = this._tiles[key];
          if (tile.coords.z !== this._tileZoom || !range.contains(tile.coords)) continue;
          total++;
          if (tile.loaded && tile.el.className.indexOf('leaflet-tile-loaded') >= 0) loaded++;
          else if (tile.loaded || repairOrigins.has(tile.el)) failed.push(key);
        }
        return { total: total, loaded: loaded, failed: failed };
      },
      // For trial verdicts only: every tile the current view needs at the current level that Leaflet would load (inside
      // the domestic bounds), whether created yet or not; how many loaded without an error and how many failed. A tile
      // not created yet is neither.
      _trialView: function () {
        var map = this._map, z = this._tileZoom, total = 0, loaded = 0, failed = 0;
        if (!map || z === undefined) return { total: 0, loaded: 0, failed: 0 };
        var range = this._pxBoundsToTileRange(this._getTiledPixelBounds(map.getCenter()));
        for (var y = range.min.y; y <= range.max.y; y++) {
          for (var x = range.min.x; x <= range.max.x; x++) {
            var coords = L.point(x, y);
            coords.z = z;
            if (!this._isValidTile(coords)) continue;
            total++;
            var tile = this._tiles[this._tileCoordsToKey(coords)];
            if (!tile || !tile.loaded) continue;
            if (tile.el.className.indexOf('leaflet-tile-loaded') >= 0) loaded++;
            else failed++;
          }
        }
        return { total: total, loaded: loaded, failed: failed };
      },
      // Tiles of this layer still loading, apart from `except` (the tile whose error is being fired: Leaflet marks it
      // answered only after its tileerror event).
      _unanswered: function (except) {
        var count = 0;
        for (var key in this._tiles) if (!this._tiles[key].loaded && this._tiles[key].el !== except && !repairOrigins.has(this._tiles[key].el)) count++;
        return count;
      },
      // Leaflet fires 'load' only when a tile finishes. When the last tiles still loading are cancelled by a zoom
      // (_abortLoading) or dropped by a pan (_removeTile), the batch stays open with nothing left to load, and the 12 s
      // deadline would call the drawn map a timeout. Close it (marked cancelled) once Leaflet has queued whatever the new
      // view needs.
      _abortLoading: function () {
        tileProto._abortLoading.call(this);
        this._dropRepairs();
        this._closeIdleBatch();
      },
      _removeTile: function (key) {
        tileProto._removeTile.call(this, key);
        this._dropRepairs();
        this._closeIdleBatch();
      },
      // A repair whose tile Leaflet has dropped (panned out of range, another zoom level) is cancelled, not failed: its
      // late answer reaches nothing (Leaflet emptied the img) and it frees its slot at once instead of after 12 s.
      _dropRepairs: function () {
        var layer = this;
        Array.from(repairTasks).forEach(function (task) {
          if (task.layer !== layer || task.done || !task.el) return;
          var tile = layer._tiles[task.key];
          if (tile && tile.el === task.el) return;
          task.cancelled = true;
          L.DomEvent.off(task.el);
          completeRepair(task, false);
        });
      },
      _closeIdleBatch: function () {
        var layer = this;
        if (layer._idleCheck) return;
        layer._idleCheck = global.setTimeout(function () {
          layer._idleCheck = null;
          if (layer._map && layer._loading && layer._noTilesToLoad()) {
            layer._loading = false;
            layer.fire('load', { cancelled: true });
          }
        }, 0);
      },
      onRemove: function (target) {
        if (this === vworld) stopRepairs(true);
        else if (this === overlay) stopRepairs(true, this);
        global.clearTimeout(this._zoomRest);
        this._zoomRest = null;
        var result = tileProto.onRemove.call(this, target);
        global.clearTimeout(this._idleCheck);
        this._idleCheck = null;
        return result;
      }
    });

    function tileOptions() {
      return {
        minZoom: VWORLD_MIN_ZOOM,
        minNativeZoom: NATIVE_MIN_ZOOM,
        maxZoom: 19,
        maxNativeZoom: 19,
        // Above the OSM layer (1) that fills around Korea when zoomed out.
        zIndex: 2,
        tms: false,
        detectRetina: false,
        noWrap: true,
        // Wide domestic views can include neighboring tiles. Do not request
        // tiles the dedicated relay intentionally rejects outside its bounds.
        bounds: mode === 'worker' ? domesticBounds : undefined,
        attribution: '&copy; <a href="https://www.vworld.kr/">VWorld</a> / 국토교통부'
      };
    }

    // `adopt`: a confirmed trial layer (already loaded, hidden) becomes the shown overlay without a new request.
    function showOverlay(adopt) {
      var token = generation;
      var layer;
      overlayErrors = 0;
      overlayBatchSuccesses = 0;
      overlayBatchErrors = 0;
      overlayDrawn = !!adopt;
      overlayState = adopt ? 'ready' : 'loading';
      try {
        var opts = tileOptions();
        opts.zIndex = 3;
        layer = adopt || new SettlingTileLayer(template('overlay'), opts);
        overlay = layer;
        // Its failed tiles are repaired like the primary layer's, within the same budget (A-3).
        layer._birdmapKind = 'overlay';
        var batch = 0, normalLoading = !adopt;
        var failLater = function () { var mine = batch; later(function () { if (mine === batch) failOverlay(token, layer); }); };
        var beginNormal = function () {
          batch++;
          overlayErrors = 0;
          overlayBatchSuccesses = 0;
          overlayBatchErrors = 0;
          normalLoading = true;
          overlayState = 'loading';
          armOverlayDeadline(token, layer);
        };
        // As for the primary layer: a batch ends when its own tiles have answered, whatever repair is still in flight.
        var finishNormal = function (e) {
          if (!overlayCurrent(token, layer)) return;
          if (!normalLoading) { scheduleRepair(); return; }
          if (layer._unanswered()) return;
          if (outage(overlayBatchErrors, overlayBatchSuccesses, 0, overlayDrawn)) return failLater();
          normalLoading = false;
          clearOverlayDeadline();
          // Labels that really loaded show the overlay; only a finished, (nearly) whole view ends a recovery.
          if (overlayBatchSuccesses > 0) overlayDrawn = true;
          manualRetry = false;
          if (recovered(layer, e)) markStable(lockId('overlay'));
          overlayState = overlayDrawn ? 'ready' : 'loading';
          render();
          scheduleRepair();
        };
        var normalAnswered = function (e) {
          if (!e || !e.tile) return;
          var mine = batch;
          if (!layer._unanswered(e.tile)) later(function () { if (mine === batch) finishNormal(e); });
        };
        overlayHandlers = {
          tileloadstart: function (e) {
            if (!overlayCurrent(token, layer) || repairOrigins.has(e.tile)) return;
            if (!normalLoading) beginNormal();
          },
          tileerror: function (e) {
            if (!overlayCurrent(token, layer)) return;
            var task = e && repairOrigins.get(e.tile);
            if (task) { completeRepair(task, false); return; }
            if (e && e.coords) repairRecord(layer, layer._tileCoordsToKey(e.coords));
            overlayErrors++;
            overlayBatchErrors++;
            if (outage(overlayBatchErrors, overlayBatchSuccesses, layer._unanswered(e && e.tile), overlayDrawn)) failLater();
            normalAnswered(e);
          },
          tileload: function (e) {
            if (!overlayCurrent(token, layer)) return;
            var task = e && repairOrigins.get(e.tile);
            if (task) { completeRepair(task, true); return; }
            if (e && e.coords) repairHistory.delete(repairId(layer, layer._tileCoordsToKey(e.coords)));
            overlayBatchSuccesses++;
            if (overlayDeadline !== null) armOverlayDeadline(token, layer);
            normalAnswered(e);
          },
          tileabort: function (e) {
            if (!overlayCurrent(token, layer) || (e && repairOrigins.has(e.tile))) return;
            if (overlayDeadline !== null) armOverlayDeadline(token, layer);
            normalAnswered(e && { tile: e.tile, cancelled: true });
          },
          loading: function () {
            if (overlayCurrent(token, layer) && !layer._birdmapRepair) beginNormal();
          },
          load: finishNormal
        };
        layer.on(overlayHandlers);
        if (adopt) {
          layer.setOpacity(1);
          // The few tiles the trial missed go to the partial repair.
          viewFailures(layer).forEach(function (k) { repairRecord(layer, k); });
          if (active === 'satellite') active = 'hybrid';
        } else {
          armOverlayDeadline(token, layer);
          layer.addTo(map);
        }
      } catch (_) {
        // Deliberately discard exception details: they can contain a tile URL.
        failedKeys.set(lockId('overlay'), 'overlay_error');
        if (overlayCurrent(token, layer)) failOverlay(token, layer);
        else { overlayState = 'failed'; if (active === 'hybrid') active = 'satellite'; }
      }
    }

    // `adopt`: a confirmed trial layer (already loaded, hidden) becomes the shown layer without a new request.
    function showVworld(adopt) {
      var kind = PRIMARY[preference];
      var wantOverlay = preference === 'hybrid' && !overlayLocked();
      if (!adopt && vworld && active !== 'osm' && vworldKind === kind) {
        // Same imagery (Satellite <-> Hybrid): keep the loaded layer and only add or drop the overlay.
        if (wantOverlay && !overlay) showOverlay();
        if (!wantOverlay && overlay) detachOverlay();
        active = preference === 'hybrid' && overlay ? 'hybrid' : preference === 'hybrid' ? 'satellite' : preference;
        render();
        return;
      }
      detachVworld();
      var token = generation;
      var layer;
      errors = 0;
      batchSuccesses = 0;
      batchErrors = 0;
      loading = !adopt;
      drawn = !!adopt;
      reason = 'loading';
      try {
        layer = adopt || new SettlingTileLayer(template(kind), tileOptions());
        vworld = layer;
        vworldKind = kind;
        layer._birdmapKind = kind;
        active = preference === 'hybrid' ? (wantOverlay ? 'hybrid' : 'satellite') : preference;
        var batch = 0, normalLoading = !adopt;
        var failLater = function () { var mine = batch; later(function () { if (mine === batch) fail('tile_error', token, layer); }); };
        function beginNormal() {
          batch++; errors = 0; batchSuccesses = 0; batchErrors = 0;
          normalLoading = true; loading = true; reason = 'loading';
          armDeadline(token, layer); render();
        }
        function finishNormal(e) {
          if (!current(token, layer)) return;
          if (!normalLoading) { repairNotice(layer); scheduleRepair(); return; }
          if (layer._unanswered()) return;
          if (outage(batchErrors, batchSuccesses, 0, drawn)) return failLater();
          normalLoading = false;
          clearDeadline();
          if (batchSuccesses > 0) drawn = true;
          manualRetry = false;
          if (recovered(layer, e)) markStable(lockId(kind));
          loading = !drawn;
          reason = batchErrors > 0 || viewFailures(layer).length ? 'partial_error' : drawn ? 'ready' : 'loading';
          // A Hybrid overlay locked meanwhile waits for the imagery to be shown.
          syncBackdrop(); render(); scheduleRepair(); scheduleProbe();
        }
        function normalAnswered(e) {
          // Leaflet marks tile.loaded only after its event. Finish outside that event, for this batch only.
          if (!e || !e.tile) return;
          var mine = batch;
          if (!layer._unanswered(e && e.tile)) later(function () { if (mine === batch) finishNormal(e); });
        }
        tileHandlers = {
          tileloadstart: function (e) {
            if (!current(token, layer) || repairOrigins.has(e.tile)) return;
            if (!normalLoading) beginNormal();
          },
          tileerror: function (e) {
            if (!current(token, layer)) return;
            var task = e && repairOrigins.get(e.tile);
            if (task) { completeRepair(task, false); return; }
            if (e && e.coords) repairRecord(layer, layer._tileCoordsToKey(e.coords));
            errors++; batchErrors++;
            if (outage(batchErrors, batchSuccesses, layer._unanswered(e && e.tile), drawn)) failLater();
            normalAnswered(e);
          },
          tileload: function (e) {
            if (!current(token, layer)) return;
            var task = e && repairOrigins.get(e.tile);
            if (task) { completeRepair(task, true); return; }
            if (e && e.coords) repairHistory.delete(repairId(layer, layer._tileCoordsToKey(e.coords)));
            batchSuccesses++;
            if (deadline !== null) armDeadline(token, layer);
            normalAnswered(e);
          },
          tileabort: function (e) {
            if (!current(token, layer) || (e && repairOrigins.has(e.tile))) return;
            if (deadline !== null) armDeadline(token, layer);
            normalAnswered(e && { tile: e.tile, cancelled: true });
          },
          loading: function () {
            if (current(token, layer) && !layer._birdmapRepair) beginNormal();
          },
          load: finishNormal
        };

        layer.on(tileHandlers);
        if (adopt) {
          layer.setOpacity(1);
          // The few tiles the trial missed go to the partial repair.
          viewFailures(layer).forEach(function (k) { repairRecord(layer, k); });
          reason = viewFailures(layer).length ? 'partial_error' : 'ready';
          render();
        } else {
          armDeadline(token, layer);
          render();
          layer.addTo(map);
        }
        if (wantOverlay && current(token, layer)) showOverlay();
      } catch (_) {
        // Deliberately discard exception details: they can contain a tile URL.
        if (current(token, layer)) fail('tile_error', token, layer);
        else {
          failedKeys.set(lockId(kind), 'tile_error');
          showOsm('tile_error');
        }
      }
    }

    // An attempt continues through moves and between Satellite and Hybrid (same imagery); another lock, OSM, or (for a
    // trial) a view without domestic area cancels it.
    function reconcile() {
      if (destroyed) return;
      if (attempt && (attempt.lock !== wantedLock() || (attempt.phase === 'trial' && !eligible()))) abortAttempt();
      apply();
      scheduleProbe();
    }
    function apply() {
      if (preference === 'osm') return showOsm('user_selected');
      if (!configId()) return showOsm('no_config');
      if (map.getZoom() < VWORLD_MIN_ZOOM) return showOsm('zoom_out');
      if (!eligible()) return showOsm('outside_view');
      if (locked()) return showOsm(failedKeys.get(lockId(PRIMARY[preference])));
      showVworld();
      syncBackdrop();
      render();
    }

    function setPreference(provider, action) {
      if (destroyed || CHOICES.indexOf(provider) < 0) return false;
      var retry = !!(action && action.retry === true);
      preference = provider;
      savePreference(provider);
      clearSettle();
      // Only an explicit retry action unlocks a failed layer. Merely selecting
      // it again, panning, or zooming never sends another failed request.
      // It replaces any automatic attempt (whose trial stays counted) and keeps the stage.
      if (provider !== 'osm' && retry && configId()) {
        abortAttempt();
        manualRetry = true;
        failedKeys.delete(lockId(PRIMARY[provider]));
        if (provider === 'hybrid') failedKeys.delete(lockId('overlay'));
      }
      // Switching from one shown VWorld type to another waits for the taps to settle; the shown map stays meanwhile.
      if (provider !== 'osm' && !retry && vworld) {
        render();
        settle = global.setTimeout(function () { settle = null; reconcile(); }, SWITCH_SETTLE_MS);
        return true;
      }
      reconcile();
      return true;
    }

    function updateConfig(config) {
      if (destroyed || !config) return;
      var own = Object.prototype.hasOwnProperty;
      var nextMode = own.call(config, 'vworldMode') ? (config.vworldMode === 'direct' || config.vworldMode === 'worker' ? config.vworldMode : '') : mode;
      var nextKey = nextMode === 'direct' ? (own.call(config, 'vworldKey') ? cleanKey(config.vworldKey) : key) : '';
      var nextEndpoint = own.call(config, 'vworldTileEndpoint') ? cleanEndpoint(config.vworldTileEndpoint) : endpoint;
      if (nextMode === mode && nextKey === key && nextEndpoint === endpoint) return;
      abortAttempt();
      detachVworld();
      mode = nextMode;
      key = nextKey;
      endpoint = nextEndpoint;
      errors = 0;
      reconcile();
    }

    function stopKeyPropagation(event) { event.stopPropagation(); }
    var choose = {};
    CHOICES.forEach(function (choice) { choose[choice] = function () { setPreference(choice); }; });
    function retryVworld() { setPreference(preference === 'osm' ? 'vworld' : preference, { retry: true }); }

    control.onAdd = function () {
      var container = document.createElement('div');
      container.className = 'birdmap-basemap';
      container.setAttribute('role', 'group');
      container.setAttribute('aria-label', '바탕지도');
      var choices = document.createElement('div');
      choices.className = 'birdmap-basemap__choices';
      var buttons = {};
      CHOICES.forEach(function (choice) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'birdmap-basemap__choice';
        button.textContent = LABELS[choice][0];
        button.setAttribute('aria-label', LABELS[choice][1]);
        button.addEventListener('click', choose[choice]);
        choices.appendChild(button);
        buttons[choice] = button;
      });
      var status = document.createElement('div');
      status.className = 'birdmap-basemap__status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'birdmap-basemap__retry';
      retry.textContent = '다시 시도';
      retry.setAttribute('aria-label', '브이월드 지도 다시 시도');
      retry.hidden = true;
      container.appendChild(choices);
      container.appendChild(status);
      container.appendChild(retry);
      retry.addEventListener('click', retryVworld);
      container.addEventListener('keydown', stopKeyPropagation);
      L.DomEvent.disableClickPropagation(container);
      L.DomEvent.disableScrollPropagation(container);
      ui = { container: container, buttons: buttons, status: status, retry: retry };
      render();
      return container;
    };

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearSettle();
      clearNetworkRetry();
      abortAttempt();
      clearProbeTimer();
      global.clearTimeout(holdTimer); holdTimer = null;
      recs.forEach(function (rec) { global.clearTimeout(rec.stable); });
      recs.clear();
      map.off('zoomend moveend', reconcile);
      map.off('movestart zoomstart', repairMoveStart);
      map.off('moveend zoomend', repairMoveEnd);
      if (repairDocument.removeEventListener) repairDocument.removeEventListener('visibilitychange', repairVisibility);
      if (global.removeEventListener) { global.removeEventListener('online', repairNetwork); global.removeEventListener('offline', repairNetwork); }
      if (osm.off) osm.off(osmHandlers);
      stopOsmRepairs(); osmFailures.clear();
      stopRepairs(true); repairHistory.clear();
      detachVworld();
      if (!map.hasLayer(osm)) osm.addTo(map);
      reason = 'destroyed';
      if (ui) {
        CHOICES.forEach(function (choice) { ui.buttons[choice].removeEventListener('click', choose[choice]); });
        ui.retry.removeEventListener('click', retryVworld);
        ui.container.removeEventListener('keydown', stopKeyPropagation);
      }
      control.remove();
      ui = null;
      key = '';
      endpoint = '';
      failedKeys.clear();
      instances.delete(map);
    }

    var api = { setPreference: setPreference, updateConfig: updateConfig, destroy: destroy, getState: getState };
    instances.set(map, api);
    // An explicit map minimum prevents Leaflet from raising the camera minimum
    // to the VWorld tile minimum when the OSM layer is temporarily removed.
    map.setMinZoom(4);
    control.addTo(map);
    map.on('zoomend moveend', reconcile);
    map.on('movestart zoomstart', repairMoveStart);
    map.on('moveend zoomend', repairMoveEnd);
    wasReady = ready();
    if (repairDocument.addEventListener) repairDocument.addEventListener('visibilitychange', repairVisibility);
    if (global.addEventListener) { global.addEventListener('online', repairNetwork); global.addEventListener('offline', repairNetwork); }
    if (osm.on) osm.on(osmHandlers);
    reconcile();
    return api;
  }

  global.BirdmapBasemap = { mount: mount };
})(window);

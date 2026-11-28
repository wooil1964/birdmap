import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// In-memory controller regression. No browser, real credentials or network calls.
const source = readFileSync(new URL('../../assets/birdmap-basemap.js', import.meta.url), 'utf8');

// setTimeout(fn, 0) runs once the outermost event dispatch has returned, as the next turn would in the browser: what a
// handler defers is not done inside the event itself.
const nextTurn = [];
let firing = 0;
class Events {
  constructor() { this.events = new Map(); }
  on(names, fn) {
    if (typeof names === 'object') { for (const [name, handler] of Object.entries(names)) this.on(name, handler); return this; }
    for (const name of names.split(' ')) this.events.set(name, [...(this.events.get(name) || []), fn]);
    return this;
  }
  off(names, fn) {
    if (typeof names === 'object') { for (const [name, handler] of Object.entries(names)) this.off(name, handler); return this; }
    for (const name of names.split(' ')) this.events.set(name, (this.events.get(name) || []).filter(handler => handler !== fn));
    return this;
  }
  fire(name, data) {
    firing++;
    try { for (const fn of [...(this.events.get(name) || [])]) fn(data); } finally { firing--; }
    while (!firing && nextTurn.length) nextTurn.shift()();
    return this;
  }
}
class Element {
  constructor(name) { this.name = name; this.children = []; this.attrs = {}; this.listeners = new Map(); this.hidden = false; this.disabled = false; this.textContent = ''; }
  setAttribute(name, value) { this.attrs[name] = value; }
  appendChild(node) { this.children.push(node); }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  removeEventListener(name, fn) { if (this.listeners.get(name) === fn) this.listeners.delete(name); }
  click() { if (!this.disabled) this.listeners.get('click')?.(); }
}
// A 256 x 256 PNG header (the in-memory decoder below reads only the signature and IHDR) and a JPEG start marker.
const pngBytes = (w = 256, h = 256) => { const b = Buffer.alloc(33); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
// Diagnostic answers: by default the tile the probe asked for (type by URL). `probe(url, index)` may return
// { status, type, body (Buffer or chunk list), length, headers, noBody } or 'hang' or { network: true }.
const tileAnswer = url => ({ status: 200, type: url.endsWith('.jpeg') ? 'image/jpeg' : 'image/png', body: url.endsWith('.jpeg') ? JPEG_BYTES : pngBytes() });
function environment({ stored = null, blockedStorage = false, key = '', tileCreationThrows = false, config = null, partial = false, random = 0, osmPartial = false, probe = tileAnswer, decode = true } = {}) {
  let nextTimer = 1, clock = 0, subclass;
  const fetches = [];
  // The per-type recovery timers (60 s and longer) are kept apart from the tile deadlines and the switch settle.
  const timers = new Map(), recoveries = new Map(), values = new Map(), storageWrites = [], created = [], controls = [];
  if (stored !== null) values.set('birdmap.basemap.preference', stored);
  const map = new Events();
  Object.assign(map, {
    center: { lat: 36, lng: 127 }, zoom: 10, minZoom: null, layers: new Set(),
    getCenter() { return this.center; }, getZoom() { return this.zoom; },
    // A view about 360/2^zoom degrees across (wide when zoomed out).
    getBounds() { const d = 180 / 2 ** this.zoom; return { s: this.center.lat - d, n: this.center.lat + d, w: this.center.lng - d, e: this.center.lng + d }; },
    setMinZoom(value) { this.minZoom = value; }, hasLayer(layer) { return this.layers.has(layer); },
    removeLayer(layer) { this.layers.delete(layer); },
    move(lat, lng, zoom = this.zoom) { this.center = { lat, lng }; this.zoom = zoom; this.fire('moveend'); this.fire('zoomend'); }
  });
  let osm = new Events(); osm.addTo = function (target) { target.layers.add(this); this.fire('add'); return this; };
  const network = new Map();
  const window = {
    navigator: { onLine: true },
    addEventListener(n, fn) { network.set(n, fn); }, removeEventListener(n) { network.delete(n); },
    // The controller's clock is the test clock (recovery waits are computed from it).
    performance: { now: () => clock },
    AbortController, Blob, URL,
    // Records every diagnostic request: url, options, when, whether it was aborted and how many body bytes were read.
    fetch(url, init) {
      const entry = { url, init, at: clock, aborted: false, read: 0 };
      fetches.push(entry);
      return new Promise((resolve, reject) => {
        const abort = () => { entry.aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        if (init.signal.aborted) return abort();
        init.signal.addEventListener('abort', abort);
        const a = probe(url, fetches.length - 1);
        if (a === 'hang') return;
        if (a.network) return reject(new TypeError('Failed to fetch'));
        const chunks = a.body === undefined ? [] : Array.isArray(a.body) ? a.body : [a.body], headers = new Map(Object.entries({ 'content-type': a.type, ...(a.length !== undefined ? { 'content-length': String(a.length) } : {}), ...(a.headers || {}) }).filter(([, v]) => v !== undefined).map(([k, v]) => [k.toLowerCase(), v]));
        let i = 0;
        resolve({ status: a.status, headers: { get: name => headers.has(name.toLowerCase()) ? headers.get(name.toLowerCase()) : null },
          body: a.noBody ? null : { getReader: () => ({ read: () => entry.aborted ? Promise.reject(new Error('aborted')) : Promise.resolve(i < chunks.length ? (entry.read += chunks[i].length, { done: false, value: new Uint8Array(chunks[i++]) }) : { done: true }) }) } });
      });
    },
    // Reads the PNG IHDR size; a JPEG start marker stands for a 256 x 256 photo; anything else does not decode.
    createImageBitmap: decode ? blob => blob.arrayBuffer().then(buf => { const b = Buffer.from(buf);
      if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), close() {} };
      if (b.length >= 2 && b[0] === 0xff && b[1] === 0xd8) return { width: 256, height: 256, close() {} };
      throw new Error('decode'); }) : undefined,
    localStorage: {
      getItem(name) { if (blockedStorage) throw new Error('storage unavailable'); return values.get(name) || null; },
      setItem(name, value) { if (blockedStorage) throw new Error('storage unavailable'); storageWrites.push([name, value]); values.set(name, value); }
    },
    setTimeout(fn, ms) { const id = nextTimer++; if (ms === 0) nextTurn.push(fn); else (ms >= 60000 ? recoveries : timers).set(id, { fn, ms, at: clock + ms }); return id; },
    clearTimeout(id) { timers.delete(id); recoveries.delete(id); },
    L: {
      latLngBounds() { return { contains(v) { return v.s !== undefined ? v.s >= 32.9 && v.n <= 38.75 && v.w >= 124.5 && v.e <= 132 : v.lat >= 32.9 && v.lat <= 38.75 && v.lng >= 124.5 && v.lng <= 132; }, intersects(v) { return v.s <= 38.75 && v.n >= 32.9 && v.w <= 132 && v.e >= 124.5; } }; },
      // The controller's zoom-settling TileLayer subclass: in memory it is the plain layer below.
      TileLayer: { prototype: { createTile(coords, done) { const el = new Element('img'); el.className = ''; el.src = 'mock-tile'; el._done = done; return el; } }, extend(proto) { subclass = proto; return function (url, options) { const l = window.L.tileLayer(url, options); if (partial) l.createTile = proto.createTile; return l; }; } },
      control(options) {
        const control = { options, addTo(target) { this.container = this.onAdd(target); controls.push(this); return this; }, remove() { this.removed = true; } };
        return control;
      },
      tileLayer(url, options) {
        if (tileCreationThrows) throw new Error('Tile construction failed');
        const layer = new Events();
        // `unanswered`: tiles of the batch still loading; `view`: the current view's tiles and how many loaded without an
        // error (set by a test; by default nothing is still loading and the view is whole). A hidden trial layer without a
        // set view shows its batch's answers as the view, as Leaflet does for one screen. `_loading` follows Leaflet's.
        const fire = layer.fire, tally = { loaded: 0, failed: 0 };
        layer.fire = function (name, data) {
          if (name === 'loading') { this._loading = true; tally.loaded = tally.failed = 0; }
          else if (name === 'load') this._loading = false;
          else if (name === 'tileload') tally.loaded++;
          else if (name === 'tileerror') tally.failed++;
          return fire.call(this, name, data);
        };
        Object.assign(layer, { options, _url: url, unanswered: 0, view: options.opacity === 0 ? null : { total: 1, loaded: 1 }, _unanswered() { return this.unanswered; },
          _viewTiles() { return this.view || (!tally.failed && !this.unanswered ? { total: 1, loaded: 1 } : { total: tally.loaded + tally.failed + this.unanswered, loaded: tally.loaded, failed: Array.from({ length: tally.failed }, (_, i) => 'e' + i) }); },
          // The trial count of the view: a view set without `failed` has its other tiles answered with errors once the
          // batch has ended (as at Leaflet's 'load'), still loading before; `missing`: tiles the view needs, not created yet.
          missing: 0,
          _trialView() { const v = this._viewTiles(), failed = v.failed ? v.failed.length : this._loading ? 0 : v.total - v.loaded; return { total: v.total + this.missing, loaded: v.loaded, failed }; },
          setOpacity(value) { this.options.opacity = value; return this; },
          addTo(target) { target.layers.add(this); this.fire('loading'); return this; } });
        if (partial) Object.assign(layer, {
          _tiles: {}, _tileCoordsToKey: c => [c.x,c.y,c.z].join(':'),
          _removeTile(k) { delete this._tiles[k]; },
          _viewTiles() { const tiles=Object.entries(this._tiles); return { total:tiles.length,loaded:tiles.filter(([,t])=>t.el.className.includes('leaflet-tile-loaded')).length,failed:tiles.filter(([,t])=>(t.loaded||t.el._done)&&!t.el.className.includes('leaflet-tile-loaded')).map(([k])=>k) }; },
          _update() { for (const key of this.keys) if (!this._tiles[key]) {
            const [x,y,z]=key.split(':').map(Number), coords={x,y,z};
            const el=this.createTile(coords,(err,tile)=>this._tileReady(coords,err,tile));
            this._tiles[key]={coords,el};this.fire('tileloadstart',{tile:el,coords});
          } },
          // TileLayer 1.9.3 skips emptyImageUrl; GridLayer then settles directly, bypassing the img callback.
          _tileReady(coords,err,tile) { if(tile.src==='empty')return;const key=this._tileCoordsToKey(coords);const t=this._tiles[key];if(!t||t.el!==tile)return;this.fire(err?'tileerror':'tileload',{tile,coords});t.loaded=1;if(!err)tile.className='leaflet-tile-loaded';if(!Object.values(this._tiles).some(t=>!t.loaded))this.fire('load'); }
        });
        created.push(layer); return layer;
      },
      Util: { emptyImageUrl: 'empty' },
      DomEvent: { off() {}, disableClickPropagation(el) { el.clickPropagationDisabled = true; }, disableScrollPropagation(el) { el.scrollPropagationDisabled = true; } }
    }
  };
  if (osmPartial) {
    osm = window.L.tileLayer('osm', {}); created.pop();
    osm.createTile = window.L.TileLayer.prototype.createTile;
    osm._tileZoom = 11; osm._pxBoundsToTileRange = () => ({ contains: () => true }); osm._getTiledPixelBounds = () => ({});
  }
  const doc={createElement:name=>new Element(name),hidden:false,addEventListener(n,fn){this[n]=fn},removeEventListener(n){delete this[n]}};
  window.document=doc;
  const math=Object.create(Math);math.random=()=>typeof random === 'function' ? random() : random;
  vm.runInNewContext(source, { window, document: doc, WeakMap, Set, Math:math });
  const args = { map, osm, domesticBounds: [[32.9, 124.5], [38.75, 132]], config: config || { vworldMode: 'direct', vworldKey: key } };
  const api = window.BirdmapBasemap.mount(args);
  // Lets diagnostic answers (promises) settle, then what they deferred to the next turn.
  const flush = async () => { for (let i = 0; i < 20; i++) { await new Promise(r => setImmediate(r)); while (nextTurn.length) nextTurn.shift()(); } };
  return { api, window, args, map, osm, created, controls, timers, recoveries, values, storageWrites, fetches, flush, last: () => created.at(-1),
    // Fires the pending recovery timers (60 s and longer), then lets a diagnostic answer settle.
    async recoverAsync() { this.recover(); await flush(); },
    // advance() with diagnostic answers settling after each timer, as they would between browser timers.
    async tick(ms) { const end = clock + ms; await flush(); for (let runs = 0; ; runs++) { const next = [...timers.entries(), ...recoveries.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; if (runs > 10000) throw Error('timer spin'); timers.delete(next[0]); recoveries.delete(next[0]); clock = next[1].at; next[1].fn(); await flush(); } clock = end; },
    // Fires the pending 60 s-and-longer timers in time order, the clock moving to each (r3 compares due times).
    recover() { for (const [id, t] of [...recoveries.entries()].sort((a, b) => a[1].at - b[1].at)) { if (!recoveries.has(id)) continue; recoveries.delete(id); clock = Math.max(clock, t.at); t.fn(); } },
    expire() { const [id, { fn }] = timers.entries().next().value; timers.delete(id); fn(); },
    expireLast() { const [id, { fn }] = [...timers.entries()].at(-1); timers.delete(id); fn(); },
    // Fires only the pending switch-settle timer (250 ms), leaving tile deadlines alone.
    settle() { for (const [id, t] of [...timers.entries()]) if (t.ms === 250) { timers.delete(id); t.fn(); } },
    // Runs `fn` as one turn: what its events defer waits until it returns (other events can come first meanwhile).
    hold(fn) { firing++; try { fn(); } finally { firing--; } while (!firing && nextTurn.length) nextTurn.shift()(); },
    timerMs: () => [...timers.values()].map(t => t.ms).sort((a, b) => a - b),
    state: () => JSON.parse(JSON.stringify(api.getState())),
    now: () => clock,
    advance(ms) { const end=clock+ms;let runs=0;for(;;){let list=[...timers.entries(),...recoveries.entries()].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at);if(!list.length)break;if(++runs>10000)throw Error('timer spin');const [id,t]=list[0];timers.delete(id);recoveries.delete(id);clock=t.at;t.fn();while(nextTurn.length)nextTurn.shift()();}clock=end; },
    faultView(count=4,l=created.at(-1)) { l.keys=Array.from({length:24},(_,i)=>i+':0:11');l.fire('loading');firing++;try{l.keys.forEach((k,i)=>{const coords={x:i,y:0,z:11},el=new Element('img');el.className=i<count?'':'leaflet-tile-loaded';l._tiles[k]={coords,el,loaded:1};l.unanswered=23-i;l.fire(i<count?'tileerror':'tileload',{tile:el,coords});});l.unanswered=0;l.fire('load');}finally{firing--;}while(nextTurn.length)nextTurn.shift()();return l; },
    answer(k,ok=true,l=created.at(-1)) { firing++;try{const el=l._tiles[k].el;el._done(ok?null:Error('fault'),el);}finally{firing--;}while(nextTurn.length)nextTurn.shift()(); },
    network(online) { window.navigator.onLine=online;network.get(online?'online':'offline')?.(); },
    networkListeners: network,
    // The controller's TileLayer subclass methods (only createTile is copied onto the in-memory layers).
    subclass: () => subclass,
    hide(value) { doc.hidden=value;doc.visibilitychange?.(); }
  };
}

// Run sequentially: these checks exercise one controller's lifecycle in order.
test('basemap controller with in-memory map, storage and timers', async (t) => {
  const testKey = 'LOCAL_SIMULATION_CREDENTIAL_A';
  const secondKey = 'LOCAL_SIMULATION_CREDENTIAL_B';
  let e = environment();
  await t.test('default-without-config-keeps-OSM-and-friendly-status', () => {
    assert.equal(e.state().preference, 'vworld'); assert.equal(e.state().active, 'osm'); assert.equal(e.state().reason, 'no_config');
    assert.equal(e.map.hasLayer(e.osm), true); assert.equal(e.created.length, 0); assert.equal(e.map.minZoom, 4);
    assert.match(e.controls[0].container.children[1].textContent, /브이월드 준비 중/); assert.equal(e.storageWrites.length, 0);
  });
  await t.test('runtime-config-activates-only-tile-layer-preserving-camera', () => {
    const before = { ...e.map.center, zoom: e.map.zoom }; e.api.updateConfig({ vworldKey: testKey });
    assert.equal(e.state().active, 'vworld'); assert.deepEqual({ ...e.map.center, zoom: e.map.zoom }, before);
    assert.equal(e.map.layers.size, 2); assert.equal(e.map.hasLayer(e.osm), true, 'the OSM shown so far stays until the first VWorld batch');
    assert.deepEqual(JSON.parse(JSON.stringify(e.last().options)), { minZoom: 4, minNativeZoom: 6, maxZoom: 19, maxNativeZoom: 19, zIndex: 2, tms: false, detectRetina: false, noWrap: true, attribution: '&copy; <a href="https://www.vworld.kr/">VWorld</a> / 국토교통부' });
    assert.equal(e.timers.size, 1); e.last().fire('tileload').fire('load'); assert.equal(e.timers.size, 0); assert.equal(e.state().reason, 'ready');
    assert.equal(e.map.layers.size, 1); assert.equal(e.map.hasLayer(e.osm), false);
  });
  await t.test('coverage-and-zoom-fallback-and-automatic-return', () => {
    const old = e.last(), late = old.events.get('loading')[0];
    e.map.move(51, 0); assert.equal(e.state().active, 'osm'); assert.equal(e.state().reason, 'outside_view');
    late(); assert.equal(e.timers.size, 0); assert.equal(e.state().active, 'osm');
    e.map.move(36, 127); assert.equal(e.state().active, 'vworld'); assert.equal(e.created.length, 2);
    // Zoom 4-5: the same VWorld layer stays (z6 tiles scaled down); only below the map minimum is it OSM.
    e.map.move(36, 127, 4); assert.equal(e.state().active, 'vworld'); assert.equal(e.created.length, 2);
    e.map.move(36, 127, 3); assert.equal(e.state().active, 'osm'); assert.equal(e.state().reason, 'zoom_out');
    e.map.move(36, 127, 6); assert.equal(e.state().active, 'vworld'); assert.equal(e.created.length, 3);
  });
  await t.test('explicit-OSM-choice-survives-view-and-config-changes', () => {
    e.api.setPreference('osm'); const count = e.created.length;
    e.map.move(55, 0, 4); e.map.move(36, 127, 14); e.api.updateConfig({ vworldKey: secondKey });
    assert.equal(e.state().active, 'osm'); assert.equal(e.created.length, count);
    assert.deepEqual(e.storageWrites.at(-1), ['birdmap.basemap.preference', 'osm']);
    const restored = environment({ stored: 'osm', key: testKey }); assert.equal(restored.state().active, 'osm'); assert.equal(restored.created.length, 0);
    assert.ok(e.storageWrites.every(([name, value]) => name === 'birdmap.basemap.preference' && ['osm', 'vworld'].includes(value)));
  });
  await t.test('three-errors-lock-same-key-until-explicit-retry', () => {
    // A batch of three tiles answering one by one: decided when the last one fails.
    e.api.setPreference('vworld'); const failing = e.last(); failing.unanswered = 2; failing.fire('tileerror'); failing.unanswered = 1; failing.fire('tileerror');
    assert.equal(e.state().active, 'vworld'); failing.unanswered = 0; failing.fire('tileerror');
    assert.equal(e.state().active, 'osm'); assert.equal(e.state().locked, true); assert.equal(e.state().errors, 3); assert.equal(e.timers.size, 0);
    const count = e.created.length;
    e.map.move(36.1, 127.1); e.api.setPreference('osm'); e.api.setPreference('vworld'); e.api.updateConfig({ vworldKey: secondKey });
    assert.equal(e.created.length, count); assert.equal(e.state().reason, 'tile_error');
    e.api.updateConfig({ vworldKey: '' }); e.api.updateConfig({ vworldKey: secondKey }); assert.equal(e.created.length, count);
    e.api.setPreference('vworld', { retry: true }); assert.equal(e.created.length, count + 1); assert.equal(e.state().locked, false); assert.equal(e.state().errors, 0);
  });
  await t.test('deadline-fallback-new-config-and-late-events', () => {
    const old = e.last(), lateError = old.events.get('tileerror')[0], lateLoad = old.events.get('load')[0];
    assert.equal([...e.timers.values()][0].ms, 12000); e.expire();
    assert.equal(e.state().active, 'osm'); assert.equal(e.state().reason, 'tile_timeout'); assert.equal(e.state().locked, true);
    // No deadline left; the explicit retry that just timed out holds its button for 10 s (r3).
    lateError(); lateLoad(); assert.equal(e.state().reason, 'tile_timeout'); assert.deepEqual(e.timerMs(), [10000]);
    assert.equal(e.controls[0].container.children[2].disabled, true); e.advance(10000); assert.equal(e.timers.size, 0); assert.equal(e.controls[0].container.children[2].disabled, false);
    e.api.updateConfig({ vworldKey: testKey }); assert.equal(e.state().active, 'vworld');
    e.api.updateConfig({ vworldKey: secondKey }); assert.equal(e.state().active, 'osm'); assert.equal(e.state().locked, true);
  });
  await t.test('rapid-toggle-cancels-deadlines-and-ignores-previous-generation', () => {
    e.api.updateConfig({ vworldKey: testKey }); const first = e.last(), oldError = first.events.get('tileerror')[0], oldLoading = first.events.get('loading')[0];
    const oldTimeout = [...e.timers.values()].find(t => t.ms === 12000).fn;
    for (let i = 0; i < 20; i++) { e.api.setPreference('osm'); e.api.setPreference('vworld'); }
    // One VWorld layer, with the OSM it came from underneath until its batch loads.
    const before = e.state(); oldError(); oldLoading(); oldTimeout(); assert.deepEqual(e.state(), before); assert.equal(e.timers.size, 1); assert.equal(e.map.layers.size, 2);
    e.last().fire('tileload').fire('load'); assert.deepEqual([e.map.layers.size, e.map.hasLayer(e.osm)], [1, false]);
  });
  await t.test('controller-state-and-status-control-DOM-contain-no-credential-or-request-URL', () => {
    const snapshot = JSON.stringify(e.state()) + JSON.stringify(e.controls[0].container, (key, value) => key === 'listeners' ? undefined : value);
    assert.ok(!snapshot.includes(testKey)); assert.ok(!snapshot.includes(secondKey)); assert.ok(!snapshot.includes('api.vworld.kr'));
    const root = e.controls[0].container; assert.equal(root.attrs.role, 'group'); assert.equal(root.clickPropagationDisabled, true); assert.equal(root.scrollPropagationDisabled, true);
    assert.equal(root.children[1].attrs['aria-live'], 'polite'); assert.equal(root.children[0].children[0].attrs['aria-pressed'], 'true');
  });
  await t.test('mount-is-idempotent-and-destroy-cleans-up-and-restores-OSM', () => {
    assert.equal(e.window.BirdmapBasemap.mount({ ...e.args, config: { vworldKey: testKey } }), e.api);
    const stale = e.last().events.get('tileerror')[0]; e.api.destroy(); assert.equal(e.timers.size, 0); assert.equal(e.state().destroyed, true); assert.equal(e.state().active, 'osm');
    assert.equal(e.map.hasLayer(e.osm), true); assert.equal(e.map.layers.size, 1); assert.equal(e.controls[0].removed, true); assert.equal(e.map.events.get('moveend').length, 0);
    stale(); e.api.updateConfig({ vworldKey: secondKey }); assert.equal(e.api.setPreference('vworld'), false); assert.equal(e.timers.size, 0);
    const remounted = e.window.BirdmapBasemap.mount(e.args); assert.notEqual(remounted, e.api); remounted.destroy();
  });
  await t.test('unavailable-browser-storage-does-not-break-selection', () => {
    const noStorage = environment({ blockedStorage: true }); assert.equal(noStorage.api.setPreference('osm'), true); assert.equal(noStorage.state().active, 'osm'); noStorage.api.destroy();
  });
  await t.test('tile-layer-construction-error-falls-back-without-error-details', () => {
    const broken = environment({ key: testKey, tileCreationThrows: true }); assert.equal(broken.state().active, 'osm'); assert.equal(broken.state().locked, true); assert.equal(broken.state().reason, 'tile_error'); assert.equal(broken.timers.size, 0); broken.api.destroy();
  });
  await t.test('one-tile-fully-failed-batch-falls-back-and-locks', () => {
    const failed = environment({ key: testKey }); failed.last().fire('tileerror'); failed.last().fire('tileload').fire('load');
    assert.equal(failed.state().active, 'osm'); assert.equal(failed.state().reason, 'tile_error'); assert.equal(failed.state().errors, 1); assert.equal(failed.state().locked, true); assert.equal(failed.timers.size, 0); failed.api.destroy();
  });
  await t.test('two-errors-with-successful-tile-show-partial-status-and-keep-VWorld', () => {
    const partial = environment({ key: testKey }); partial.last().fire('tileload'); partial.last().fire('tileerror'); partial.last().fire('tileerror'); partial.last().fire('tileload').fire('load');
    assert.equal(partial.state().active, 'vworld'); assert.equal(partial.state().reason, 'partial_error'); assert.equal(partial.state().errors, 2); assert.equal(partial.state().locked, false); assert.equal(partial.state().loading, false); assert.equal(partial.timers.size, 0);
    assert.match(partial.controls[0].container.children[1].textContent, /일부 지도를 불러오지 못/);
    partial.last().fire('loading'); partial.last().fire('tileload'); partial.last().fire('tileload').fire('load'); assert.equal(partial.state().reason, 'ready');
    // Errors are counted per batch: two old errors plus one new one is not an outage.
    partial.last().fire('loading'); partial.last().fire('tileerror'); assert.equal(partial.state().active, 'vworld'); assert.equal(partial.state().errors, 1);
    partial.last().fire('tileerror'); partial.last().fire('tileerror'); assert.equal(partial.state().active, 'osm'); assert.equal(partial.state().errors, 3); partial.api.destroy();
  });
});

test('Worker mode uses the dedicated public endpoint and never falls back to a direct key', () => {
  const endpoint='https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles';
  const e=environment({config:{vworldMode:'worker',vworldTileEndpoint:endpoint,vworldKey:'IGNORED_SYNTHETIC_KEY'}});
  assert.equal(e.state().active,'vworld');assert.equal(e.state().transport,'worker');assert.equal(e.last()._url,endpoint+'/{z}/{x}/{y}.png');
  assert.equal(typeof e.last().options.bounds.contains,'function');
  const camera={...e.map.center,zoom:e.map.zoom};e.last().fire('tileerror');e.last().fire('tileerror');e.last().fire('tileerror');
  assert.equal(e.state().active,'osm');assert.equal(e.state().locked,true);assert.deepEqual({...e.map.center,zoom:e.map.zoom},camera);
  const count=e.created.length;e.map.move(36.1,127.1);e.api.updateConfig({vworldKey:'ANOTHER_IGNORED_SYNTHETIC_KEY'});e.api.setPreference('vworld');
  assert.equal(e.created.length,count);assert.equal(e.state().active,'osm');assert.ok(e.created.every(l=>!l._url.includes('api.vworld.kr')&&!l._url.includes('SYNTHETIC_KEY')));
  e.api.setPreference('vworld',{retry:true});assert.equal(e.created.length,count+1);assert.equal(e.state().active,'vworld');
  e.expire();assert.equal(e.state().active,'osm');assert.equal(e.state().reason,'tile_timeout');assert.equal(e.state().locked,true);
  e.api.destroy();assert.equal(e.map.hasLayer(e.osm),true);
});

test('Worker config fails closed for an empty/unapproved endpoint or implicit browser key', () => {
  for(const config of [{vworldKey:'SYNTHETIC_KEY'}, {vworldMode:'worker',vworldTileEndpoint:''},
    {vworldMode:'unknown',vworldTileEndpoint:'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles'},
    {vworldMode:'worker',vworldTileEndpoint:'https://birdmap-vworld-tiles.wooil-birdmap.workers.dev/tiles'}, // shared production account: refused
    {vworldMode:'worker',vworldTileEndpoint:'https://birdmap-vworld-isolated.workers.dev/tiles'},
    {vworldMode:'worker',vworldTileEndpoint:'http://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles'},
    {vworldMode:'worker',vworldTileEndpoint:'https://example.com/tiles'},
    {vworldMode:'worker',vworldTileEndpoint:'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles?key=SYNTHETIC_KEY'},
    {vworldMode:'worker',vworldTileEndpoint:'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev.evil.invalid/tiles'}]){
    const e=environment({config});assert.equal(e.state().active,'osm');assert.equal(e.state().reason,'no_config');assert.equal(e.created.length,0);e.api.destroy();
  }
});

test('Satellite, Hybrid and OSM choices: overlay-only fallback, independent locks, camera untouched', () => {
  const endpoint = 'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles';
  const e = environment({ config: { vworldMode: 'worker', vworldTileEndpoint: endpoint } });
  const camera = () => ({ ...e.map.center, zoom: e.map.zoom }), start = camera();
  const root = e.controls[0].container, buttons = root.children[0].children, status = () => root.children[1].textContent, retry = root.children[2];
  assert.deepEqual(buttons.map(b => [b.textContent, b.attrs['aria-label'], b.attrs['aria-pressed']]),
    [['일반', '브이월드 일반지도 선택', 'true'], ['위성', '브이월드 위성영상 선택', 'false'], ['하이브리드', '브이월드 하이브리드 선택', 'false'], ['OSM', 'OSM 지도 선택', 'false']]);
  buttons[1].click(); e.settle();
  const satellite = e.last();
  assert.deepEqual([e.state().active, satellite._url, e.map.layers.size, buttons[1].attrs['aria-pressed']], ['satellite', endpoint + '/satellite/{z}/{x}/{y}.jpeg', 1, 'true']);
  satellite.fire('tileload').fire('load'); assert.equal(status(), '위성영상 표시 중');
  const count = e.created.length; buttons[2].click(); e.settle();
  const overlay = e.last();
  assert.equal(e.created.length, count + 1, 'Hybrid reuses the loaded satellite layer and adds only the overlay');
  assert.deepEqual([overlay._url, overlay.options.zIndex, e.map.layers.size, e.state().active], [endpoint + '/hybrid/{z}/{x}/{y}.png', 3, 2, 'hybrid']);
  assert.ok(e.map.hasLayer(satellite) && e.map.hasLayer(overlay) && !e.map.hasLayer(e.osm));
  overlay.unanswered = 2; overlay.fire('tileerror'); overlay.unanswered = 1; overlay.fire('tileerror'); assert.equal(e.state().active, 'hybrid'); overlay.unanswered = 0; overlay.fire('tileerror');
  assert.deepEqual([e.state().active, e.state().overlay, e.state().overlayLocked, e.state().preference], ['satellite', 'failed', true, 'hybrid']);
  assert.ok(e.map.hasLayer(satellite) && !e.map.hasLayer(overlay) && !e.map.hasLayer(e.osm), 'overlay failure keeps the satellite imagery, not OSM');
  assert.equal(status(), '도로·지명 표시를 불러오지 못해 위성영상만 보여요'); assert.equal(retry.hidden, false);
  e.api.setPreference('satellite'); e.api.setPreference('hybrid'); e.settle(); assert.equal(e.created.length, count + 1, 'a failed overlay is not retried by reselecting');
  e.api.setPreference('hybrid', { retry: true }); assert.equal(e.created.length, count + 2); assert.equal(e.state().active, 'hybrid'); assert.ok(e.map.hasLayer(satellite));
  const overlay2 = e.last(); overlay2.fire('loading'); overlay2.fire('tileerror'); overlay2.fire('tileload').fire('load'); assert.equal(e.state().active, 'satellite', 'a fully failed overlay batch drops the overlay');
  e.api.setPreference('vworld'); e.settle(); assert.deepEqual([e.state().active, e.last()._url, e.map.layers.size], ['vworld', endpoint + '/{z}/{x}/{y}.png', 1]);
  e.api.setPreference('hybrid', { retry: true }); const sat2 = e.created.at(-2), ov3 = e.last();
  assert.deepEqual([sat2._url.endsWith('.jpeg'), ov3._url.endsWith('/hybrid/{z}/{x}/{y}.png'), e.map.layers.size], [true, true, 2]);
  sat2.fire('tileerror'); sat2.fire('tileerror'); sat2.fire('tileerror');
  assert.deepEqual([e.state().active, e.state().reason, e.state().locked, e.map.layers.size, e.map.hasLayer(e.osm)], ['osm', 'tile_error', true, 1, true], 'failed satellite imagery falls back to OSM and drops the overlay');
  const n = e.created.length; e.api.setPreference('satellite'); assert.equal(e.created.length, n, 'satellite stays locked');
  e.api.setPreference('vworld'); assert.equal(e.state().active, 'vworld', 'the Base lock is independent'); assert.equal(e.created.length, n + 1);
  e.api.setPreference('osm'); assert.deepEqual([e.state().active, e.map.layers.size, e.map.hasLayer(e.osm)], ['osm', 1, true]);
  assert.deepEqual(camera(), start, 'switching map types never moves the camera');
  assert.ok(e.storageWrites.every(([, value]) => ['vworld', 'satellite', 'hybrid', 'osm'].includes(value)));
  e.api.destroy(); assert.equal(e.map.layers.size, 1); assert.equal(e.timers.size, 0);
});
test('Hybrid overlay timeout keeps satellite; satellite timeout falls back to OSM; saved choices and direct URLs', () => {
  const endpoint = 'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles';
  const h = environment({ stored: 'hybrid', config: { vworldMode: 'worker', vworldTileEndpoint: endpoint } });
  assert.deepEqual([h.state().active, h.map.layers.size, h.timers.size], ['hybrid', 2, 2]);
  h.created[0].fire('tileload').fire('load'); h.expireLast();
  assert.deepEqual([h.state().active, h.state().overlay, h.map.layers.size], ['satellite', 'failed', 1]);
  assert.equal(h.timers.size, 0, 'no deadline left once the base batch loaded and the overlay was dropped'); h.api.destroy();
  const t = environment({ stored: 'hybrid', config: { vworldMode: 'worker', vworldTileEndpoint: endpoint } });
  t.expire(); assert.deepEqual([t.state().active, t.state().reason, t.map.layers.size, t.timers.size], ['osm', 'tile_timeout', 1, 0]); t.api.destroy();
  for (const [stored, active] of [['satellite', 'satellite'], ['hybrid', 'hybrid'], ['vworld', 'vworld'], ['osm', 'osm'], ['gray', 'vworld'], ['Satellite', 'vworld']]) {
    const s = environment({ stored, config: { vworldMode: 'worker', vworldTileEndpoint: endpoint } }); assert.equal(s.state().active, active, stored); s.api.destroy();
  }
  const d = environment({ stored: 'hybrid', key: 'LOCAL_SIMULATION_CREDENTIAL_C' });
  assert.deepEqual(d.created.map(l => l._url), ['https://api.vworld.kr/req/wmts/1.0.0/LOCAL_SIMULATION_CREDENTIAL_C/Satellite/{z}/{y}/{x}.jpeg', 'https://api.vworld.kr/req/wmts/1.0.0/LOCAL_SIMULATION_CREDENTIAL_C/Hybrid/{z}/{y}/{x}.png']);
  assert.ok(!JSON.stringify(d.state()).includes('LOCAL_SIMULATION_CREDENTIAL_C')); d.api.destroy();
});
// Fast switching and tile faults (reported 10/26: quick type changes ended on OSM).
const WORKER = { vworldMode: 'worker', vworldTileEndpoint: 'https://birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev/tiles' };
test('rapid VWorld type taps request tiles only for the choice that stays selected; OSM and retry act at once', () => {
  const e = environment({ config: WORKER });
  e.last().fire('tileload').fire('load'); const shown = e.last(), n = e.created.length;
  for (const p of ['satellite', 'hybrid', 'vworld', 'satellite', 'hybrid', 'satellite']) e.api.setPreference(p);
  assert.equal(e.created.length, n, 'no tile layer for intermediate taps'); assert.ok(e.map.hasLayer(shown), 'the shown map stays meanwhile');
  assert.deepEqual(e.timerMs(), [250], 'one pending settle, no tile deadline'); assert.equal(e.state().preference, 'satellite');
  e.settle(); assert.equal(e.created.length, n + 1); assert.ok(e.last()._url.endsWith('/satellite/{z}/{x}/{y}.jpeg')); assert.equal(e.state().active, 'satellite');
  assert.ok(!e.map.hasLayer(shown), 'the previous type is removed');
  e.api.setPreference('hybrid'); e.api.setPreference('osm'); assert.deepEqual([e.state().active, e.timerMs()], ['osm', []], 'OSM cancels a pending switch at once');
  e.api.setPreference('vworld'); assert.equal(e.state().active, 'vworld', 'from OSM the first VWorld choice is immediate');
  e.last().fire('tileerror'); e.last().fire('tileerror'); e.last().fire('tileerror'); assert.equal(e.state().locked, true);
  const m = e.created.length; e.api.setPreference('vworld', { retry: true }); assert.equal(e.created.length, m + 1, 'explicit retry is immediate');
  e.api.setPreference('satellite'); e.api.destroy(); assert.equal(e.timers.size, 0, 'destroy clears a pending switch'); assert.equal(e.created.length, m + 1);
});
test('scattered tile errors across many batches never lock; a batch mostly failing or failing outright does', () => {
  const e = environment({ config: WORKER }); const l = e.last();
  for (let batch = 0; batch < 12; batch++) {
    l.fire('loading'); for (let i = 0; i < 20; i++) l.fire('tileload'); l.fire('tileerror'); l.fire('tileerror'); l.fire('tileload').fire('load');
  }
  assert.deepEqual([e.state().active, e.state().reason, e.state().locked], ['vworld', 'partial_error', false], '24 errors spread over 12 batches of 22 tiles');
  l.fire('loading'); for (let i = 0; i < 20; i++) l.fire('tileload'); for (let i = 0; i < 4; i++) l.fire('tileerror'); l.fire('tileload').fire('load');
  assert.equal(e.state().active, 'vworld', '4 of 24 failing in one batch is partial, not an outage');
  // 5 failing of 7 after 2 loaded: decided once the failures outnumber everything that could still load (the 4th).
  l.fire('loading'); l.fire('tileload'); l.fire('tileload');
  for (const left of [4, 3, 2]) { l.unanswered = left; l.fire('tileerror'); }
  assert.equal(e.state().active, 'vworld', '3 failed, 2 loaded, 2 unanswered: not decided yet');
  l.unanswered = 1; l.fire('tileerror'); assert.deepEqual([e.state().active, e.state().reason, e.state().locked], ['osm', 'tile_error', true], '4 failed of 7 cannot become a minority: falls back');
  const o = environment({ config: WORKER }); const ol = o.last();
  ol.fire('loading'); ol.fire('tileerror'); ol.fire('tileerror'); ol.fire('tileerror');
  assert.deepEqual([o.state().active, o.state().reason], ['osm', 'tile_error'], 'three failures with no success fall back at once (outage)');
  const n = o.created.length; o.map.move(36.2, 127.2); o.map.move(36, 127, 12); o.api.setPreference('vworld');
  assert.equal(o.created.length, n, 'after an outage no request is sent by panning, zooming or reselecting (no retry storm)');
  o.api.destroy(); e.api.destroy();
});
test('the 12 s deadline restarts on tile progress and still fires when nothing loads', () => {
  const e = environment({ config: WORKER }); const l = e.last();
  assert.deepEqual(e.timerMs(), [12000]);
  const first = [...e.timers.keys()][0]; l.fire('tileload');
  assert.deepEqual(e.timerMs(), [12000]); assert.notEqual([...e.timers.keys()][0], first, 'a loaded tile restarts the deadline');
  for (let i = 0; i < 30; i++) l.fire('tileload'); assert.equal(e.timers.size, 1, 'one deadline at a time');
  const beforeAbort = [...e.timers.keys()][0]; l.fire('tileabort');
  assert.notEqual([...e.timers.keys()][0], beforeAbort, 'tiles cancelled by the user zooming restart the deadline too');
  l.fire('tileerror'); e.expire(); assert.deepEqual([e.state().active, e.state().reason, e.state().locked], ['osm', 'tile_timeout', true], 'no progress for 12 s falls back');
  e.api.destroy();
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created;
  sat.fire('tileload').fire('load'); assert.deepEqual(h.timerMs(), [12000], 'only the overlay deadline is left');
  const k = [...h.timers.keys()][0]; ov.fire('tileload'); assert.notEqual([...h.timers.keys()][0], k, 'overlay progress restarts its deadline');
  ov.fire('loading'); for (let i = 0; i < 3; i++) ov.fire('tileload'); for (let i = 0; i < 3; i++) ov.fire('tileerror'); ov.fire('tileload').fire('load');
  assert.equal(h.state().active, 'hybrid', 'overlay with errors not outnumbering successes stays');
  ov.fire('loading'); ov.fire('tileerror'); ov.fire('tileerror'); ov.fire('tileerror');
  assert.deepEqual([h.state().active, h.state().overlay], ['satellite', 'failed'], 'overlay outage still drops only the overlay');
  h.api.destroy();
});
// The same tiles answering in another order gave another verdict (10/28, Codex): three failures first fell back, the
// same failures after a success did not. Now only the counts decide.
test('a batch verdict depends on how many tiles failed, not on the order they answered in', () => {
  const verdict = (answers, shown = true) => {
    const e = environment({ config: WORKER }); const l = e.last();
    if (shown) l.fire('tileload').fire('load');
    l.fire('loading'); let left = answers.length;
    for (const a of answers) { left--; l.unanswered = left; l.fire(a === 'x' ? 'tileerror' : 'tileload'); }
    if (e.state().active !== 'osm') l.fire('load');
    const s = e.state(); e.api.destroy(); return s.active + '/' + s.reason;
  };
  const batch = (failed, total) => Array.from({ length: total }, (_, i) => i < failed ? 'x' : 'o');
  for (const [failed, total, expected] of [[3, 24, 'vworld/partial_error'], [11, 24, 'vworld/partial_error'], [13, 24, 'osm/tile_error'], [18, 24, 'osm/tile_error'], [24, 24, 'osm/tile_error'], [2, 2, 'vworld/partial_error']]) {
    // Interleaved: the same answers permuted (7 is coprime with both totals).
    const errorsFirst = batch(failed, total), successesFirst = [...errorsFirst].reverse(), interleaved = errorsFirst.map((_, i) => errorsFirst[(i * 7) % total]);
    for (const order of [errorsFirst, successesFirst, interleaved]) assert.equal(verdict(order), expected, `${failed} of ${total} failing, ${order.slice(0, 4).join('')}…`);
  }
  assert.equal(verdict(['x', 'x'], false), 'osm/tile_error', 'a layer that has shown nothing and gets only failures falls back');
  assert.equal(verdict(['x', 'o'], false), 'vworld/partial_error', 'one of two failing on a new layer is partial');
});
// A batch whose last tiles were cancelled (zoom) or dropped (pan) is closed by the layer and judged like any other; only
// tiles that really loaded show the layer and end a run of recovery attempts (10/28, Codex: a cancelled batch with no
// tile loaded reset the pauses to 60 s).
// r3 (11/28): an automatic attempt is one diagnostic tile, then a hidden trial screen (opacity 0) that replaces OSM only
// when at least 90 % of the view loaded; the pauses start over only after 10 minutes up.
test('a batch closed with no tile loaded neither shows the layer nor resets the recovery pauses', async () => {
  const e = environment({ config: WORKER }); const l = e.last();
  l.fire('tileload').fire('load'); l.fire('loading'); assert.deepEqual(e.timerMs(), [12000]);
  l.fire('tileabort'); l.fire('load', { cancelled: true });
  assert.deepEqual([e.state().active, e.state().reason, e.timerMs()], ['vworld', 'ready', []], 'shown layer, nothing answered: ready, no deadline left');
  l.fire('loading'); l.unanswered = 3; l.fire('tileerror'); l.unanswered = 0; l.fire('tileabort'); l.fire('load', { cancelled: true });
  assert.deepEqual([e.state().active, e.state().reason, e.state().locked], ['vworld', 'partial_error', false], 'one failure, the rest cancelled: partial');
  e.api.destroy();
  const r = environment({ config: WORKER }); r.last().fire('tileerror');
  assert.deepEqual([r.state().active, r.state().recoveryAttempts, [...r.recoveries.values()].map(t => t.ms)], ['osm', 1, [60000]]);
  await r.recoverAsync(); const a = r.last();
  assert.deepEqual([r.fetches.length, r.created.length, a.options.opacity, r.state().active, r.state().recoveryPhase, r.map.hasLayer(r.osm)], [1, 2, 0, 'osm', 'trial', true], 'one diagnostic tile, then a hidden trial screen over the OSM still shown');
  a.fire('tileabort'); a.fire('load', { cancelled: true });
  assert.deepEqual([r.state().active, r.state().reason, r.state().deadlinePending, r.map.hasLayer(r.osm), r.state().recoveryAttempts, r.state().recoveryPhase], ['osm', 'tile_error', false, true, 1, 'trial'],
    'the trial\'s batch cancelled before any answer: OSM stays shown, no deadline, the next batch decides, the attempt still counts');
  a.fire('loading'); a.fire('tileerror');
  assert.deepEqual([r.state().active, [...r.recoveries.values()].map(t => t.ms), r.map.hasLayer(a)], ['osm', [120000], false], 'failing then waits the next pause, not 60 s again; the trial layer is gone');
  await r.recoverAsync(); const b = r.last(); b.fire('loading'); b.unanswered = 4; b.fire('tileabort'); r.map.move(36.05, 127.05); b.fire('loading'); b.unanswered = 0; b.fire('tileload').fire('load');
  assert.deepEqual([r.state().active, r.state().reason, r.state().backdrop, b.options.opacity, r.state().recoveryAttempts, r.state().stableInMs], ['vworld', 'ready', false, 1, 2, 600000], 'zoomed and panned during the trial, a tile loaded: the trial layer is shown, OSM removed; the pauses wait 10 minutes up');
  r.advance(599999); assert.equal(r.state().recoveryAttempts, 2); r.advance(1); assert.equal(r.state().recoveryAttempts, 0, 'pauses reset after 10 minutes up');
  r.api.destroy();
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created; sat.fire('tileload').fire('load'); ov.fire('tileerror');
  assert.deepEqual([h.state().active, h.state().overlay, [...h.recoveries.values()].map(t => t.ms)], ['satellite', 'failed', [60000]]);
  await h.recoverAsync(); const ov2 = h.last(); ov2.fire('tileabort'); ov2.fire('load', { cancelled: true });
  assert.deepEqual([h.state().active, h.state().overlay, ov2.options.opacity], ['satellite', 'failed', 0], 'the overlay alike: not shown without a loaded tile');
  ov2.fire('loading'); ov2.fire('tileerror'); assert.deepEqual([...h.recoveries.values()].map(t => t.ms), [120000]);
  h.api.destroy();
});
// Removing a layer inside its own 'load' threw in Leaflet (GridLayer._tileReady reads this._map._fadeAnimated after
// firing it; 10/28, Codex). The fallback now runs after the event has returned.
// A fallback deferred by one batch removed the batch that followed it (10/28, Codex 2nd review): the deferred call now
// also checks that its batch is still the current one.
test('a fallback deferred by an earlier batch does not remove the batch that followed it', () => {
  const fail3 = l => { for (const left of [2, 1, 0]) { l.unanswered = left; l.fire('tileerror'); } l.fire('load'); };
  const e = environment({ config: WORKER }); const l = e.last(); l.fire('tileload').fire('load');
  e.hold(() => { l.fire('loading'); fail3(l); l.fire('loading'); l.fire('tileload'); l.fire('load'); });
  assert.deepEqual([e.state().active, e.state().reason, e.map.hasLayer(l), e.state().locked], ['vworld', 'ready', true, false], 'the newer batch loaded: VWorld stays');
  e.hold(() => { l.fire('loading'); fail3(l); l.fire('loading'); });
  assert.deepEqual([e.state().active, e.state().loading, e.map.hasLayer(l)], ['vworld', true, true], 'a newer batch still loading is not removed by the older verdict');
  fail3(l); assert.deepEqual([e.state().active, e.state().reason], ['osm', 'tile_error'], 'its own failures still fall back');
  e.api.destroy();
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created; sat.fire('tileload').fire('load'); ov.fire('tileload').fire('load');
  h.hold(() => { ov.fire('loading'); fail3(ov); ov.fire('loading'); ov.fire('tileload'); ov.fire('load'); });
  assert.deepEqual([h.state().active, h.state().overlay, h.map.hasLayer(ov)], ['hybrid', 'ready', true], 'the overlay alike');
  h.api.destroy();
});
// A recovery counted as done once a single tile loaded (10/28, Codex 2nd review): the pauses now reset only when a batch
// that ran to its end left the current view loaded, at least 90 % of its tiles without an error.
test('recovery pauses reset only when a completed batch left the current view loaded', async () => {
  const e = environment({ config: WORKER }); const pending = () => [...e.recoveries.values()].map(t => t.ms);
  const batch = (l, ok, failed, view) => { l.view = view; l.fire('loading'); for (let i = 0; i < ok; i++) l.fire('tileload'); for (let i = 0; i < failed; i++) l.fire('tileerror'); };
  e.last().fire('tileerror'); assert.deepEqual([e.state().recoveryAttempts, pending()], [1, [60000]]);
  // r3: the 83 % screen the old attempt showed is now a failed trial; OSM stays.
  await e.recoverAsync(); const a = e.last(); batch(a, 20, 4, { total: 24, loaded: 20 }); a.fire('load');
  assert.deepEqual([e.state().active, e.state().reason, e.state().recoveryAttempts, e.map.hasLayer(a), e.map.hasLayer(e.osm), e.state().lastTrial], ['osm', 'tile_error', 2, false, true, 'fail'], '20 of 24 loaded (83 %): not shown, not a recovery');
  assert.deepEqual(pending(), [120000], 'so it waits the next pause');
  await e.recoverAsync(); const b = e.last(); batch(b, 1, 0, { total: 24, loaded: 1 }); b.fire('load', { cancelled: true });
  assert.deepEqual([e.state().recoveryAttempts, e.state().active], [2, 'osm'], 'a batch closed because its last tiles were cancelled is not a recovery');
  batch(b, 23, 1, { total: 24, loaded: 23, failed: ['0:0:11'] }); b.fire('load');
  assert.deepEqual([e.state().active, e.state().reason, e.state().recoveryAttempts, e.state().stableInMs, e.state().partialRetryTracked], ['vworld', 'partial_error', 2, 600000, 1], '23 of 24 (96 %) after a batch that ran to its end: shown, its hole left to the partial repair; pauses kept 10 minutes');
  batch(b, 0, 3, { total: 24, loaded: 23 }); b.fire('load'); assert.deepEqual(pending(), [240000], 'an outage within 10 minutes moves the stage on');
  await e.recoverAsync(); e.last().fire('tileload').fire('load'); e.advance(600000); assert.equal(e.state().recoveryAttempts, 0, 'reset after 10 minutes up');
  e.last().fire('loading'); e.last().fire('tileerror'); e.last().fire('tileerror'); e.last().fire('tileerror');
  // Stage 0 again (60 s), held by the trial budget: three trials (60, 180, 420 s) fill 30 minutes from the first.
  assert.deepEqual([e.state().recoveryAttempts, pending()], [1, [840000]], 'a later outage starts again at the first stage');
  e.api.destroy();
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created; sat.fire('tileload').fire('load'); ov.fire('tileerror');
  await h.recoverAsync(); const ov2 = h.last(); batch(ov2, 2, 1, { total: 24, loaded: 2 }); ov2.fire('load');
  assert.deepEqual([h.state().active, h.state().overlay, h.map.hasLayer(ov2)], ['satellite', 'failed', false], 'labels at 8 % are not shown');
  assert.deepEqual([...h.recoveries.values()].map(t => t.ms), [120000], 'and the overlay did not recover either');
  h.api.destroy();
});
test('a failing layer is removed after its own Leaflet event has returned, and its late events change nothing', () => {
  for (const viaLoad of [false, true]) {
    const e = environment({ config: WORKER }); const l = e.last(), seen = [];
    l.on('tileerror load', () => seen.push(e.map.hasLayer(l)));
    l.unanswered = viaLoad ? 2 : 0; l.fire('tileerror');
    if (viaLoad) { l.unanswered = 0; l.fire('tileabort'); l.fire('load', { cancelled: true }); }
    assert.ok(seen.length > 0 && seen.every(Boolean), 'still on the map while its own event runs');
    assert.deepEqual([e.state().active, e.state().reason, e.map.hasLayer(l), e.timerMs()], ['osm', 'tile_error', false, []], viaLoad ? 'decided at load' : 'decided at the error');
    const before = e.state(); l.fire('tileerror'); l.fire('tileload'); l.fire('load'); l.fire('loading'); l.fire('tileabort');
    assert.deepEqual([e.state(), e.timerMs(), e.created.length], [before, [], 1], 'events of the removed layer change nothing');
    e.api.destroy();
  }
});
test('events of a replaced type or a removed overlay change nothing', () => {
  const e = environment({ config: WORKER }); const base = e.last(); base.fire('tileload').fire('load');
  const lateError = base.events.get('tileerror')[0], lateLoad = base.events.get('load')[0];
  e.api.setPreference('satellite'); e.settle(); const sat = e.last(); sat.fire('tileload').fire('load');
  const before = e.state(); for (let i = 0; i < 5; i++) lateError(); lateLoad(); assert.deepEqual(e.state(), before);
  e.api.setPreference('hybrid'); e.settle(); const ov = e.last(), lateOv = ov.events.get('tileerror')[0];
  e.api.setPreference('satellite'); e.settle(); for (let i = 0; i < 5; i++) lateOv(); assert.deepEqual([e.state().active, e.state().overlay, e.state().overlayLocked], ['satellite', 'off', false]);
  e.api.destroy();
});

// Fast zooming hit the Worker's per-IP limit (429) and locked OSM until the explicit retry (10/26); after one automatic
// attempt per session a later lock stayed OSM (10/27): attempts now repeat at growing pauses and a loaded batch resets them.
// r3: after the fourth pause it keeps watching (11/27: a 6-hour maintenance outlasted the four attempts).
test('a failed type is tried again by itself after 60, 120, 240 and 480 s, then every 15 minutes; one probe and one hidden trial screen each', async () => {
  let down = true;
  const e = environment({ config: WORKER, probe: u => down ? { status: 502, type: 'text/plain', body: Buffer.from('x') } : tileAnswer(u) });
  const fail3 = l => { l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror'); };
  const pending = () => [...e.recoveries.values()].map(t => t.ms), status = () => e.controls[0].container.children[1].textContent;
  fail3(e.last()); assert.deepEqual([e.state().active, e.state().locked, pending()], ['osm', true, [60000]]);
  const n = e.created.length; e.map.move(36.2, 127.2); e.api.setPreference('vworld'); assert.deepEqual([e.created.length, e.fetches.length], [n, 0], 'still no request before the delay');
  // A lasting outage: each attempt is one diagnostic tile and no screen.
  for (const [i, next] of [[1, [120000]], [2, [240000]], [3, [480000]], [4, [900000]], [5, [900000]], [6, [900000]]]) {
    await e.recoverAsync();
    assert.deepEqual([e.fetches.length, e.created.length, e.state().active, e.state().locked, pending(), e.state().recoveryPhase, e.state().lastProbe], [i, n, 'osm', true, next, i < 4 ? 'fast' : 'watch', 'fail'], 'attempt ' + i);
  }
  assert.match(status(), /브이월드 응답이 없어 OSM으로 보여 드려요/, 'the watch notice');
  e.map.move(36.3, 127.3); e.api.setPreference('vworld'); assert.deepEqual([e.created.length, e.fetches.length], [n, 6], 'before the next watch probe, reselecting or moving sends nothing');
  down = false; await e.recoverAsync();
  assert.deepEqual([e.fetches.length, e.state().active, e.state().locked, e.created.length, e.last().options.opacity, e.map.hasLayer(e.osm)], [7, 'osm', true, n + 1, 0, true], 'VWorld back: the probe passes, a hidden trial screen loads while OSM stays');
  e.last().fire('tileload').fire('load');
  assert.deepEqual([e.state().active, e.state().locked, e.last().options.opacity, e.map.hasLayer(e.osm)], ['vworld', false, 1, false], 'then the trial layer is shown and OSM removed, with no second screen');
  fail3(e.last()); e.api.setPreference('vworld', { retry: true }); assert.equal(e.created.length, n + 2, 'the explicit retry still works');
  e.api.destroy();
  const s = environment({ config: WORKER }); fail3(s.last()); await s.recoverAsync(); s.last().fire('tileload').fire('load');
  assert.deepEqual([s.state().active, s.state().reason], ['vworld', 'ready'], 'the attempt loaded');
  fail3(s.last()); assert.deepEqual([...s.recoveries.values()].map(t => t.ms), [120000], 'a lock within 10 minutes of the recovery moves the stage on');
  await s.recoverAsync(); s.last().view = { total: 24, loaded: 22 }; s.last().fire('tileload'); s.last().fire('tileerror'); s.last().fire('tileload').fire('load');
  assert.deepEqual([s.state().active, s.state().reason], ['vworld', 'ready'], 'a 92 % trial is shown');
  s.advance(600000); s.last().fire('loading'); fail3(s.last()); assert.deepEqual([...s.recoveries.values()].map(t => t.ms), [60000], '10 minutes up reset the pauses'); s.api.destroy();
  const r = environment({ config: WORKER }); fail3(r.last()); r.api.setPreference('vworld', { retry: true });
  assert.equal(r.recoveries.size, 0, 'an explicit retry cancels the pending automatic one'); r.api.destroy();
  const o = environment({ config: WORKER }); fail3(o.last()); o.api.setPreference('osm'); const k = o.created.length;
  assert.equal(o.recoveries.size, 0, 'choosing OSM clears the recovery timer'); o.recover();
  assert.deepEqual([o.state().active, o.created.length, o.fetches.length], ['osm', k, 0], 'a user who chose OSM meanwhile stays on OSM');
  o.api.setPreference('vworld'); assert.deepEqual([o.created.length, [...o.recoveries.values()].map(t => t.ms)], [k, [60000]], 'going back to it waits for the same lock\'s time (3-6)');
  await o.recoverAsync(); assert.equal(o.fetches.length, 1);
  o.api.destroy();
  const d = environment({ config: WORKER }); fail3(d.last()); d.api.destroy(); assert.equal(d.recoveries.size, 0, 'destroy clears the pending attempt');
});
test('a failed Hybrid overlay is tried again after 60 s, then 120 s, on the shown satellite imagery; 10 minutes up reset the pauses', async () => {
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created;
  const pending = () => [...h.recoveries.values()].map(t => t.ms), fail3 = l => { l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror'); };
  sat.fire('tileload').fire('load'); fail3(ov);
  assert.deepEqual([h.state().active, h.state().overlay, pending()], ['satellite', 'failed', [60000]]);
  const n = h.created.length; await h.recoverAsync(); const ov2 = h.last();
  assert.deepEqual([h.fetches.at(-1).url.includes('/hybrid/7/'), h.created.length, h.state().active, ov2._url.endsWith('/hybrid/{z}/{x}/{y}.png'), ov2.options.zIndex, ov2.options.opacity, h.map.hasLayer(sat)], [true, n + 1, 'satellite', true, 3, 0, true], 'only the overlay is probed and tried again, hidden');
  fail3(ov2); assert.deepEqual([h.state().active, pending(), h.map.hasLayer(ov2)], ['satellite', [120000], false]);
  await h.recoverAsync(); const ov3 = h.last(); ov3.fire('tileload').fire('load'); assert.deepEqual([h.state().active, h.state().overlay, ov3.options.opacity], ['hybrid', 'ready', 1]);
  fail3(ov3); assert.deepEqual(pending(), [240000], 'a failure within 10 minutes of its recovery moves the stage on');
  await h.recoverAsync(); h.last().fire('tileload').fire('load'); h.advance(600000);
  // Stage 0 again (60 s), held by the trial budget: three trials (60, 180, 420 s) fill 30 minutes from the first.
  fail3(h.last()); assert.deepEqual([h.state().overlayLocked, pending()], [true, [840000]], 'after 10 minutes up a later failure starts again at the first stage');
  h.api.destroy();
});
test('the status line is drawn only for notices; the plain "표시 중" stays for screen readers', () => {
  const e = environment({ config: WORKER }); const root = e.controls[0].container;
  e.last().fire('tileload').fire('load'); assert.equal(root.attrs['data-notice'], 'false');
  e.map.move(36, 127, 3); assert.deepEqual([e.state().reason, root.attrs['data-notice']], ['zoom_out', 'true']);
  e.map.move(51, 0, 10); assert.deepEqual([e.state().reason, root.attrs['data-notice']], ['outside_view', 'true']);
  e.map.move(36, 127, 10); e.last().fire('tileload'); e.last().fire('tileerror'); e.last().fire('tileload').fire('load'); assert.deepEqual([e.state().reason, root.attrs['data-notice']], ['partial_error', 'true']);
  e.api.setPreference('osm'); assert.equal(root.attrs['data-notice'], 'false');
  e.api.setPreference('vworld'); e.last().fire('tileerror'); e.last().fire('tileerror'); e.last().fire('tileerror'); assert.deepEqual([e.state().reason, root.attrs['data-notice']], ['tile_error', 'true']);
  e.api.destroy();
  const n = environment(); assert.equal(n.controls[0].container.attrs['data-notice'], 'true', 'no config: the 준비 중 notice is shown'); n.api.destroy();
});

// Zooming out to 4-5 or reaching the border kept switching the whole map to OSM (10/26).
test('zoom 4-5: VWorld stays (z6 tiles scaled, no z4/z5 request); OSM fills around Korea only after the VWorld tiles loaded', () => {
  const e = environment({ config: WORKER }); const l = e.last(); l.fire('tileload').fire('load');
  assert.deepEqual([l.options.minZoom, l.options.minNativeZoom, l.options.maxNativeZoom], [4, 6, 19], 'Leaflet asks for z6 tiles below zoom 6');
  e.map.move(36, 127, 5.9); assert.deepEqual([e.state().active, e.state().backdrop, e.created.length, e.map.hasLayer(l)], ['vworld', true, 1, true]);
  e.map.move(36, 127, 4); assert.deepEqual([e.state().active, e.state().reason, e.state().backdrop, e.created.length], ['vworld', 'ready', true, 1]);
  assert.equal(e.controls[0].container.attrs['data-notice'], 'false', 'no notice: Korea is still VWorld');
  e.map.move(36, 127, 7); assert.deepEqual([e.state().active, e.state().backdrop, e.map.hasLayer(e.osm)], ['vworld', false, false], 'zoom 6+: OSM removed again');
  // While a batch is loading, OSM is not slipped underneath (it would show through over Korea); it comes with the load.
  l.fire('loading'); e.map.move(36, 127, 5); assert.equal(e.state().backdrop, false);
  l.fire('tileload'); l.fire('tileload').fire('load'); assert.equal(e.state().backdrop, true);
  e.api.destroy();
});
test('border areas: VWorld while any domestic area is in view, OSM underneath beyond the border, OSM only once the view has left', () => {
  const e = environment({ config: WORKER }); const l = e.last(); l.fire('tileload').fire('load');
  e.map.move(37.97, 124.45, 11); assert.deepEqual([e.state().active, e.state().backdrop, e.created.length], ['vworld', true, 1], '백령도, centre just west of the bound');
  e.map.move(32.85, 126.27, 11); assert.deepEqual([e.state().active, e.state().backdrop], ['vworld', true], '마라도, centre just south of the bound');
  e.map.move(37.24, 131.87, 12); assert.deepEqual([e.state().active, e.state().backdrop], ['vworld', false], '독도, view inside');
  e.map.move(33.0, 126.5, 10); assert.deepEqual([e.state().active, e.state().backdrop], ['vworld', true], 'south of 제주: centre inside, view past the bound');
  e.map.move(36.5, 127.5, 10); assert.equal(e.state().backdrop, false, 'whole view inside: no OSM');
  e.map.move(31.2, 121.5, 10); assert.deepEqual([e.state().active, e.state().reason], ['osm', 'outside_view'], 'Shanghai: no domestic area in view');
  e.map.move(36.5, 127.5, 10); assert.deepEqual([e.state().active, e.created.length, e.map.hasLayer(e.osm)], ['vworld', 2, true], 'back inside: VWorld over the OSM shown so far');
  e.last().fire('tileload').fire('load'); assert.equal(e.map.hasLayer(e.osm), false, 'OSM removed once VWorld has loaded');
  e.api.destroy();
});
test('an outage at zoom 5 (OSM already underneath): OSM takes over and stays while zooming; the one attempt at 60 s keeps OSM around Korea', async () => {
  const e = environment({ config: WORKER }); const l = e.last(); l.fire('tileload').fire('load');
  e.map.move(36, 127, 5); assert.equal(e.state().backdrop, true);
  l.fire('loading'); l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror');
  assert.deepEqual([e.state().active, e.state().reason, e.state().locked, e.state().backdrop, e.map.hasLayer(e.osm), e.map.hasLayer(l)], ['osm', 'tile_error', true, false, true, false]);
  const n = e.created.length; e.map.move(36, 127, 8); e.map.move(36, 127, 4);
  assert.deepEqual([e.state().active, e.created.length, e.map.hasLayer(e.osm)], ['osm', n, true], 'zooming sends nothing and keeps OSM');
  await e.recoverAsync(); assert.deepEqual([e.state().active, e.created.length, e.map.hasLayer(e.osm), e.last().options.opacity], ['osm', n + 1, true, 0], 'one attempt: a hidden trial over OSM');
  e.last().fire('tileload').fire('load'); assert.deepEqual([e.state().active, e.map.hasLayer(e.osm)], ['vworld', true], 'confirmed; OSM stays around Korea');
  e.api.destroy();
});
test('the VWorld layers sit above the OSM layer (primary 2, overlay 3)', () => {
  const h = environment({ stored: 'hybrid', config: WORKER }); const [sat, ov] = h.created;
  assert.deepEqual([sat.options.zIndex, ov.options.zIndex, ov.options.minNativeZoom], [2, 3, 6]);
  h.api.destroy();
});

test('partial repair: canary and rolling budget, successful tiles are not redrawn',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(10);
 e.advance(59999);assert.equal(e.state().partialRetryActive,0);
 e.advance(1);assert.equal(e.state().partialRetryActive,1);
 const first=Object.keys(l._tiles).find(k=>!l._tiles[k].loaded);e.answer(first);e.advance(1);
 while(e.state().partialRetryActive){const keys=Object.keys(l._tiles).filter(k=>!l._tiles[k].loaded);for(const k of keys)e.answer(k);e.advance(1);}
 assert.equal(l._viewTiles().loaded,22,'exactly eight additional requests in the first window');
 e.advance(119999-e.now());assert.equal(e.state().partialRetryActive,0);
 e.advance(2);assert.equal(e.state().partialRetryActive,1,'next canary only after full 60s');
 assert.equal(e.state().active,'vworld');assert.equal(e.state().locked,false);
});
test('partial repair: four fast failures then slow probes recover without resetting the budget',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(1);
 for(const pause of [60000,120000,240000,480000]){e.advance(pause-1);assert.equal(e.state().partialRetryActive,0);e.advance(1);assert.equal(e.state().partialRetryActive,1);e.answer('0:0:11',false);assert.equal(e.state().locked,false);assert.equal(e.state().active,'vworld');}
 e.advance(899999);assert.equal(e.state().partialRetryActive,0);assert.equal(l._viewTiles().failed.length,1);
 e.advance(1);assert.equal(e.state().partialRetryActive,1);e.answer('0:0:11',false);
 e.advance(899999);assert.equal(e.state().partialRetryActive,0);
 e.advance(1);e.answer('0:0:11');e.advance(1);assert.equal(l._viewTiles().failed.length,0);assert.equal(e.state().partialRetryPending,false);
 e.api.destroy();
});
test('partial repair: canary failure suppresses followers, success does not erase other holes',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(4);e.advance(60000);
 e.answer(Object.keys(l._tiles).find(k=>!l._tiles[k].loaded),false);
 assert.equal(e.state().partialRetryActive,0);assert.equal(l._viewTiles().loaded,20);
 e.advance(59999);assert.equal(e.state().partialRetryActive,0);e.advance(1);assert.equal(e.state().partialRetryActive,1);
 const a=environment({key:'LOCAL_TEST_KEY',partial:true}),b=a.faultView(2);b._tiles['0:0:11'].loaded=0;b._tiles['0:0:11'].el._done=()=>{};
 a.advance(60000);assert.equal(a.state().partialRetryActive,1);assert.equal(b._tiles['1:0:11'].loaded,undefined,'unanswered X cannot block an eligible Y');a.answer('1:0:11');a.api.destroy();
});
test('partial repair: movement waits 750ms, hidden cancels and does not refund permits',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(2);e.advance(59900);
 e.map.fire('movestart');e.map.fire('moveend');e.advance(749);assert.equal(e.state().partialRetryActive,0);
 e.advance(1);assert.equal(e.state().partialRetryActive,1);
 const key=Object.keys(l._tiles).find(k=>!l._tiles[k].loaded),old=l._tiles[key].el;let settled=0,readySrc;
 l.on('tileerror',ev=>{if(ev.tile===old){settled++;readySrc=old.src}});e.hide(true);assert.equal(e.state().partialRetryActive,0);
 assert.equal(l._tiles[key].loaded,1,'cancelled tile is answered by native _tileReady');assert.notEqual(readySrc,'empty');assert.equal(old.src,'empty');assert.equal(settled,1);old._done(null,old);assert.equal(settled,1,'late img callback cannot settle twice');
 e.advance(500000);assert.equal(e.state().partialRetryActive,0);e.hide(false);e.advance(1);assert.equal(e.state().partialRetryActive,1);
 e.answer(Object.keys(l._tiles).find(k=>!l._tiles[k].loaded));e.advance(1);assert.equal(l._tiles[key].loaded,undefined,'cancelled key is retried after visibility resumes');e.answer(key);
 e.api.destroy();assert.equal(e.timers.size+e.recoveries.size,0);assert.equal(e.map.events.get('moveend').length,0);
});
test('partial repair: maximum jitter is positive delay, never an earlier attempt',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true,random:1});e.faultView(1);
 e.advance(74999);assert.equal(e.state().partialRetryActive,0);e.advance(1);assert.equal(e.state().partialRetryActive,1);
});

test('partial repair: generation change cancels old completion and preserves budgets',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(2);e.advance(60000);
 const old=l._tiles[Object.keys(l._tiles).find(k=>!l._tiles[k].loaded)].el;
 e.api.setPreference('osm');const before=e.state();old._done(null,old);
 assert.deepEqual(e.state(),before);assert.equal(e.state().partialRetryActive,0);
 e.api.setPreference('vworld');e.faultView(2);e.advance(59999);assert.equal(e.state().partialRetryActive,0);
 e.advance(1);assert.equal(e.state().partialRetryActive,1);
});

test('partial repair: unresolved history is bounded and is not evicted to restart attempts',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(1);
 for(let i=0;i<2050;i++){l.fire('loading');l.unanswered=1;l.fire('tileerror',{coords:{x:10000+i,y:0,z:11},tile:new Element('img')});l.unanswered=0;l.fire('tileload').fire('load');}
 assert.equal(e.state().partialRetryTracked,2048);assert.equal(e.state().locked,false);
 e.api.destroy();assert.equal(e.state().partialRetryTracked,0);assert.equal(e.timers.size+e.recoveries.size,0);
});

test('partial repair: replacement exception preserves the hole and releases the permit',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(1);
 l._update=()=>{throw Error('synthetic allocation failure');};e.advance(60000);
 assert.equal(e.state().partialRetryActive,0);assert.equal(e.state().active,'vworld');assert.equal(e.state().locked,false);
 assert.equal(l._viewTiles().failed.length,1);e.api.destroy();assert.equal(e.timers.size+e.recoveries.size,0);
 const a=environment({key:'LOCAL_TEST_KEY',partial:true}),b=a.faultView(1),update=b._update;
 b._update=function(){update.call(this);throw Error('after img allocation');};a.advance(60000);
 assert.equal(a.state().partialRetryActive,0);a.api.destroy();assert.equal(a.timers.size+a.recoveries.size,0,'no orphan timeout after an already completed allocation failure');
});

test('partial repair: its progress cannot postpone a new normal batch timeout',()=>{
 const e=environment({key:'LOCAL_TEST_KEY',partial:true}),l=e.faultView(1);e.advance(60000);
 l.unanswered=1;l.fire('loading');e.advance(11000);e.answer('0:0:11',true);
 e.advance(999);assert.equal(e.state().active,'vworld');e.advance(1);
 assert.equal(e.state().active,'osm');assert.equal(e.state().reason,'tile_timeout');assert.equal(e.state().locked,true);
});

test('A-1: a deferred zoom, animation or wheel debounce always leaves a repair wakeup', () => {
  for (const block of ['_zoomRest', '_animatingZoom', 'wheel']) {
    const e = environment({ key: 'LOCAL_TEST_KEY', partial: true }), l = e.faultView(1);
    if (block === '_zoomRest') l._zoomRest = 123;
    else if (block === 'wheel') e.map.scrollWheelZoom = { _startTime: 123 };
    else e.map._animatingZoom = true;
    e.advance(61000);
    assert.equal(e.state().partialRetryActive, 0, block);
    assert.equal(e.state().partialRetryPending, true, block + ' cannot lose its only timer');
    l._zoomRest = null; e.map._animatingZoom = false; e.map.scrollWheelZoom = null;
    e.advance(300);
    assert.equal(e.state().partialRetryActive, 1, block + ' resumes with no tile or movement event');
    e.answer('0:0:11'); e.advance(1);
    assert.equal(l._viewTiles().failed.length, 0);
    e.api.destroy();
    assert.equal(e.timers.size + e.recoveries.size, 0);
  }
});

test('A-3: varied initial jitter fills eight holes after the first canary, keeping failed-retry backoff', () => {
  let i = 0;
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true, random: () => (++i % 13) / 13 });
  const l = e.faultView(12), starts = [];
  l.on('tileloadstart', ev => starts.push({ t: e.now(), key: l._tileCoordsToKey(ev.coords) }));
  e.advance(61154);
  assert.equal(starts.length, 1);
  while (e.state().partialRetryActive) {
    const keys = Object.keys(l._tiles).filter(k => !l._tiles[k].loaded);
    assert.ok(keys.length <= 2);
    for (const key of keys) e.answer(key);
    e.advance(1);
  }
  assert.equal(starts.length, 8, 'initial per-tile jitter cannot fragment the successful canary round');
  assert.equal(l._viewTiles().failed.length, 4);
  e.advance(60000);
  while (e.state().partialRetryActive) {
    for (const key of Object.keys(l._tiles).filter(k => !l._tiles[k].loaded)) e.answer(key);
    e.advance(1);
  }
  assert.equal(l._viewTiles().failed.length, 0, 'twelve holes need two rate-limit windows');
  for (const s of starts) assert.ok(starts.filter(x => x.t <= s.t && s.t - x.t < 60000).length <= 8);
  e.api.destroy();

  const a = environment({ key: 'LOCAL_TEST_KEY', partial: true }), b = a.faultView(2);
  a.advance(60000); a.answer('0:0:11', false); a.advance(60000);
  a.answer('1:0:11'); a.advance(1);
  assert.equal(b._tiles['0:0:11'].loaded, 1, 'a successful canary cannot accelerate an already failed retry');
  a.advance(60000); assert.equal(a.state().partialRetryActive, 1); a.api.destroy();
});

test('A-2: selected OSM repairs failures only, two at a time and eight per ten seconds', () => {
  const e = environment({ stored: 'osm', partial: true, osmPartial: true }), l = e.faultView(24, e.osm);
  const starts = [], good = new Map();
  l.on('tileloadstart', ev => starts.push({ t: e.now(), key: l._tileCoordsToKey(ev.coords) }));
  e.advance(4999); assert.equal(starts.length, 0);
  for (let t = 0; t < 21010; t++) {
    e.advance(1);
    const pending = Object.keys(l._tiles).filter(k => !l._tiles[k].loaded);
    assert.ok(pending.length <= 2);
    for (const key of pending) { e.answer(key, true, l); good.set(key, l._tiles[key].el); }
  }
  assert.equal(starts.length, 24); assert.equal(l._viewTiles().failed.length, 0);
  for (const s of starts) assert.ok(starts.filter(x => x.t <= s.t && s.t - x.t < 10000).length <= 8);
  e.advance(100000); assert.equal(starts.length, 24);
  for (const [key, el] of good) assert.equal(l._tiles[key].el, el);
  assert.equal(e.state().preference, 'osm'); assert.equal(e.created.length, 0);
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0); assert.equal(e.networkListeners.size, 0);
});

test('A-2: online, hidden, movement, removal, timeout and destroy preserve OSM permits and cleanup', () => {
  const e = environment({ stored: 'osm', partial: true, osmPartial: true }), l = e.faultView(3, e.osm), starts = [];
  l.on('tileloadstart', ev => starts.push({ t: e.now(), key: l._tileCoordsToKey(ev.coords) }));
  e.network(false); e.advance(20000); assert.equal(starts.length, 0);
  e.network(true); e.advance(749); assert.equal(starts.length, 0);
  e.advance(1); assert.equal(starts.length, 2);
  e.hide(true); assert.ok(Object.values(l._tiles).every(t => t.loaded));
  e.advance(20000); assert.equal(starts.length, 2);
  e.hide(false); e.map.fire('movestart'); e.advance(1000); assert.equal(starts.length, 2);
  e.map.fire('moveend'); e.advance(750); assert.ok(starts.length > 2);
  e.advance(12000); assert.ok(Object.values(l._tiles).every(t => t.loaded), 'timeout settles Leaflet tiles');
  e.map.layers.delete(l); l.fire('remove'); const n = starts.length;
  e.advance(100000); assert.equal(starts.length, n);
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  for (const name of ['tileerror', 'tileload', 'add', 'remove']) assert.equal(l.events.get(name)?.length || 0, 0);
});

test('OSM repairs: replacement exceptions settle allocations and ignore stale success events', () => {
  for (const allocated of [false, true]) {
    const e = environment({ stored: 'osm', partial: true, osmPartial: true }), l = e.faultView(1, e.osm);
    const old = l._tiles['0:0:11'].el, update = l._update;
    l._update = function () { if (allocated) update.call(this); throw Error('synthetic allocation failure'); };
    e.advance(5000);
    assert.equal(l._tiles['0:0:11'].loaded, 1, 'a thrown replacement cannot leave an unanswered Leaflet tile');
    l._update = update;
    l.fire('tileload', { coords: { x: 0, y: 0, z: 11 }, tile: new Element('stale') });
    e.advance(15001);
    assert.equal(l._tiles['0:0:11'].loaded, undefined, 'stale success cannot erase the live failure');
    e.answer('0:0:11', true, l); e.advance(1);
    assert.equal(l._viewTiles().failed.length, 0);
    if (!allocated) assert.notEqual(l._tiles['0:0:11'].el, old);
    e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  }
});

test('VWorld network return preserves backoff and the four fast attempts even after repeated online events', () => {
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true }), l = e.faultView(1);
  for (const pause of [60000,120000,240000,480000]) {
    e.advance(pause); e.answer('0:0:11', false);
  }
  for (let i=0; i<20; i++) { e.network(false); e.network(true); e.hide(true); e.hide(false); e.advance(1); }
  assert.equal(e.state().partialRetryActive, 0, 'network or visibility events do not reset exhausted fast retries');
  e.advance(900000 - 20); assert.equal(e.state().partialRetryActive, 1);
  e.answer('0:0:11'); e.advance(1); assert.equal(l._viewTiles().failed.length, 0); e.api.destroy();
});

// Re-audit 2026-11-21 defects D7, D8 and D10 (D9 needs the real overlay layer: docs/basemap-fast-switch/audit-recovery.mjs).
test('re-audit D8: at the 2,048 bound a failure in the current view is still tracked and repaired', () => {
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true }), l = e.faultView(1);
  for (let i = 0; i < 2050; i++) { l.fire('loading'); l.unanswered = 1; l.fire('tileerror', { coords: { x: 10000 + i, y: 0, z: 11 }, tile: new Element('img') }); l.unanswered = 0; l.fire('tileload').fire('load'); }
  const coords = { x: 50, y: 0, z: 11 }, el = new Element('img'); el.className = '';
  l.keys.push('50:0:11'); l._tiles['50:0:11'] = { coords, el, loaded: 1 };
  l.fire('loading'); l.unanswered = 1; l.fire('tileerror', { coords, tile: el }); l.unanswered = 0; l.fire('load');
  assert.equal(e.state().partialRetryTracked, 2048, 'the history stays at its bound');
  for (let t = 0; t < 80000 && l._viewTiles().failed.length; t += 100) {
    e.advance(100);
    for (const k of Object.keys(l._tiles)) if (!l._tiles[k].loaded && l._tiles[k].el._done) e.answer(k);
  }
  assert.deepEqual(l._viewTiles().failed, [], 'both holes of the current view repaired, the one failed after the bound included');
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
});
test('re-audit D7: a move keeps a repair in flight; a tile Leaflet drops gives its attempt back, not its permit', () => {
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true }), l = e.faultView(1);
  e.advance(60000); assert.equal(e.state().partialRetryActive, 1);
  e.map.fire('movestart'); e.map.fire('moveend'); assert.equal(e.state().partialRetryActive, 1, 'the move leaves the repair in flight');
  e.answer('0:0:11'); e.advance(1); assert.deepEqual(l._viewTiles().failed, [], 'its answer is applied');
  e.api.destroy();
  const d = environment({ key: 'LOCAL_TEST_KEY', partial: true }), m = d.faultView(1), failed = m._tiles['0:0:11'];
  d.advance(60000); assert.equal(d.state().partialRetryActive, 1);
  // Leaflet drops the tile (panned out of range or another zoom level): cancelled, not failed.
  d.map.fire('movestart'); delete m._tiles['0:0:11']; m._dropRepairs = d.subclass()._dropRepairs; m._dropRepairs();
  assert.equal(d.state().partialRetryActive, 0, 'the slot is freed at once');
  m._tiles['0:0:11'] = failed; d.map.fire('moveend');
  // The attempt is back (no 120 s backoff); the canary permit is not (one per rolling 60 s).
  d.advance(59999); assert.equal(d.state().partialRetryActive, 0, 'canary permit still used');
  d.advance(2); assert.equal(d.state().partialRetryActive, 1, 'retried as the first attempt, not after the second pause');
  d.api.destroy(); assert.equal(d.timers.size + d.recoveries.size, 0);
});
test('re-audit D10: a layer lost while offline is tried again a second after the network returns, its attempt given back', async () => {
  const fail3 = l => { l.fire('loading'); l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror'); };
  const e = environment({ config: WORKER }); e.last().fire('tileload').fire('load');
  e.network(false); fail3(e.last()); assert.deepEqual([e.state().active, e.state().locked, e.state().recoveryAttempts], ['osm', true, 1]);
  const n = e.created.length;
  for (let i = 0; i < 5; i++) { e.network(true); e.advance(500); e.network(false); e.advance(500); }
  assert.deepEqual([e.created.length, e.fetches.length], [n, 0], 'flaps shorter than a second request nothing');
  e.network(true); e.advance(999); assert.equal(e.fetches.length, 0);
  await e.tick(2); assert.deepEqual([e.fetches.length, e.created.length, e.state().active, e.state().recoveryAttempts], [1, n + 1, 'osm', 1], 'one probe a second after online, at the same stage; then a hidden trial');
  e.last().fire('tileload').fire('load'); assert.deepEqual([e.state().active, e.recoveries.size, e.state().stableInMs], ['vworld', 1, 600000], 'shown; only the 10-minute stability timer left');
  fail3(e.last()); assert.deepEqual([...e.recoveries.values()].map(t => t.ms), [120000], 'a failure online within 10 minutes of the recovery: the next pause');
  e.network(false); e.network(true); await e.tick(5000); assert.deepEqual([e.created.length, e.fetches.length, e.state().nextAttemptInMs], [n + 1, 1, 115000], 'an online event does not retry a lock taken online, nor move its time');
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  const o = environment({ config: WORKER }); o.last().fire('tileload').fire('load');
  o.network(false); fail3(o.last()); o.api.setPreference('osm'); const k = o.created.length;
  o.network(true); o.advance(5000); assert.deepEqual([o.created.length, o.state().active], [k, 'osm'], 'a user who chose OSM keeps it');
  o.api.destroy();
});
test('re-audit A-4: tiles that failed while offline are repaired soon after the network returns; failures seen online keep their pause', () => {
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true }); e.network(false); e.faultView(1); e.network(true);
  e.advance(749); assert.equal(e.state().partialRetryActive, 0); e.advance(1); assert.equal(e.state().partialRetryActive, 1, 'first repair 750 ms after online');
  e.api.destroy();
  const s = environment({ key: 'LOCAL_TEST_KEY', partial: true }); s.faultView(1); s.network(false); s.network(true);
  s.advance(59999); assert.equal(s.state().partialRetryActive, 0, 'a failure seen online keeps its 60 s pause');
  s.advance(1); assert.equal(s.state().partialRetryActive, 1); s.api.destroy();
});
test('re-audit A-5: no automatic whole-layer recovery while offline or hidden; it runs once both clear, backoff kept', async () => {
  const fail3 = l => { l.fire('loading'); l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror'); };
  for (const blocked of ['offline', 'hidden']) {
    const e = environment({ config: WORKER }); e.last().fire('tileload').fire('load'); fail3(e.last());
    const n = e.created.length;
    if (blocked === 'offline') e.network(false); else e.hide(true);
    // r3: no timer runs while blocked; the time passes all the same.
    assert.equal(e.recoveries.size, 0); await e.tick(70000); assert.deepEqual([e.created.length, e.fetches.length, e.state().active], [n, 0, 'osm'], 'no request while ' + blocked);
    if (blocked === 'offline') e.network(true); else e.hide(false);
    await e.tick(999); assert.equal(e.fetches.length, 0, 'nothing within a second of ' + blocked + ' clearing');
    await e.tick(2);
    assert.deepEqual([e.fetches.length, e.created.length, e.state().active], [1, n + 1, 'osm'], 'the due attempt (a probe, then a hidden trial) runs a second after ' + blocked + ' clears');
    fail3(e.last()); assert.deepEqual([...e.recoveries.values()].map(t => t.ms), [120000], 'that was the first attempt: the next pause is the second');
    e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  }
  const b = environment({ config: WORKER }); b.last().fire('tileload').fire('load'); fail3(b.last()); const k = b.created.length;
  b.network(false); b.hide(true); await b.tick(70000); b.network(true); await b.tick(5000); assert.deepEqual([b.created.length, b.fetches.length], [k, 0], 'online but hidden: still nothing');
  b.hide(false); await b.tick(999); assert.equal(b.fetches.length, 0, 'shown, still within the second');
  await b.tick(2); assert.deepEqual([b.fetches.length, b.created.length], [1, k + 1], 'visible and online for a second: one attempt'); b.api.destroy();
  const o = environment({ config: WORKER }); o.last().fire('tileload').fire('load'); fail3(o.last()); o.hide(true); await o.tick(70000);
  o.api.setPreference('osm'); const j = o.created.length; o.hide(false); await o.tick(5000);
  assert.deepEqual([o.created.length, o.fetches.length, o.state().active], [j, 0, 'osm'], 'a user who chose OSM keeps it'); o.api.destroy();
});
test('re-audit A-5b (Codex): online while hidden, shown 100 ms later: the one-second hold counts from being shown; no duplicate attempt', async () => {
  const fail3 = l => { l.fire('loading'); l.fire('tileerror'); l.fire('tileerror'); l.fire('tileerror'); };
  const lockOffline = () => { const e = environment({ config: WORKER }); e.last().fire('tileload').fire('load'); e.network(false); fail3(e.last()); return e; };
  // Codex: offline and hidden, the layer locks; online; 100 ms later shown.
  const e = lockOffline(); e.hide(true); const n = e.created.length;
  e.network(true); await e.tick(100); e.hide(false);
  await e.tick(999); assert.deepEqual([e.created.length, e.fetches.length], [n, 0], 'no request within a second of being shown');
  await e.tick(2); assert.deepEqual([e.fetches.length, e.created.length, e.state().active], [1, n + 1, 'osm'], 'one probe and its hidden trial a second after shown');
  e.last().fire('tileload').fire('load'); assert.equal(e.state().active, 'vworld');
  e.network(true); e.hide(false); e.recover(); await e.tick(5000); assert.deepEqual([e.created.length, e.fetches.length], [n + 1, 1], 'repeated events and timers: no second attempt');
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  // Due while hidden, then shown: still a second's hold.
  const r = lockOffline(); r.hide(true); r.network(true); await r.tick(3000); assert.equal(r.fetches.length, 0);
  r.hide(false); await r.tick(999); assert.equal(r.fetches.length, 0); await r.tick(2); assert.equal(r.fetches.length, 1); r.api.destroy();
  // Hidden again within the hold: nothing until shown and a full second again.
  const f = lockOffline(); f.network(true); await f.tick(600); f.hide(true); await f.tick(5000);
  assert.equal(f.fetches.length, 0, 'hidden within the hold: nothing');
  f.hide(false); await f.tick(999); assert.equal(f.fetches.length, 0); await f.tick(2); assert.equal(f.fetches.length, 1); f.api.destroy();
  // A lock taken online keeps its 60 s pause through a network blip while hidden and shown.
  const o = environment({ config: WORKER }); o.last().fire('tileload').fire('load'); fail3(o.last()); const m = o.created.length;
  o.hide(true); o.network(false); o.network(true); o.hide(false); await o.tick(5000);
  assert.deepEqual([o.created.length, o.fetches.length, o.state().nextAttemptInMs], [m, 0, 55000], 'online lock: no early attempt, 60 s pause kept');
  await o.tick(54999); assert.equal(o.fetches.length, 0); await o.tick(1); assert.equal(o.fetches.length, 1, 'the probe at its own time');
  o.api.destroy();
});

// r3 long-outage recovery (docs/reviews/vworld-initial-osm-audit/2026-11-27-claude-design-r3.md 5-3, U1-U20).
const DOWN = { status: 502, type: 'text/plain', body: Buffer.from('x') };
const lockBase = (opts = {}) => { const e = environment({ config: WORKER, ...opts }); e.last().fire('tileerror'); assert.equal(e.state().locked, true); return e; };
const gaps = e => e.fetches.map((f, i) => i ? f.at - e.fetches[i - 1].at : f.at);
test('U1-U4: four fast stages then watching, jitter within 15 s and 3 min, each wait counted from the probe actually sent', async () => {
  for (const [random, fast, watch] of [[0, 0, 0], [1, 15000, 180000], [0.5, 7500, 90000]]) {
    const e = lockBase({ random, probe: () => DOWN });
    await e.tick(4 * 3600000);
    const g = gaps(e);
    assert.deepEqual(g.slice(0, 6), [60000 + fast, 120000 + fast, 240000 + fast, 480000 + fast, 900000 + watch, 900000 + watch], 'random ' + random);
    assert.ok(g.slice(4).every(x => x === 900000 + watch), 'watching keeps one probe per 15 min (+ jitter)');
    assert.equal(e.created.length, 1, 'a failing probe loads no screen'); e.api.destroy();
  }
  // Hidden past its time: the probe goes a second after being shown, and the next pause counts from that send.
  const h = lockBase({ probe: () => DOWN }); await h.tick(50000); h.hide(true); await h.tick(150000); h.hide(false); await h.tick(1001);
  assert.deepEqual(h.fetches.map(f => f.at), [201001]); await h.tick(119999); assert.equal(h.fetches.length, 1); await h.tick(1); assert.deepEqual(h.fetches.map(f => f.at), [201001, 321001]);
  h.api.destroy(); assert.equal(h.timers.size + h.recoveries.size, 0);
});
test('U5-U8: trial verdicts: confirm at 90 %, below 90 % or an outage fails, 30 s without a decided batch cancels; OSM shown until confirmed', async () => {
  const run = async (finish) => { const e = lockBase(); await e.tick(60000); const t = e.last(); assert.deepEqual([t.options.opacity, e.state().active, e.map.hasLayer(e.osm), e.state().recoveryPhase], [0, 'osm', true, 'trial']); await finish(e, t); return e; };
  let e = await run((e, t) => { t.view = { total: 10, loaded: 9 }; t.fire('load'); });
  assert.deepEqual([e.state().active, e.state().locked, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(e.osm)], ['vworld', false, 'confirm', 1, false], '9 of 10: confirmed, stage kept for 10 minutes'); e.api.destroy();
  e = await run((e, t) => { t.view = { total: 10, loaded: 8 }; t.fire('load'); });
  assert.deepEqual([e.state().active, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(e.last()), e.state().nextAttemptInMs], ['osm', 'fail', 2, false, 120000], '8 of 10: OSM stays, the trial layer is removed, the next stage'); e.api.destroy();
  e = await run((e, t) => { t.unanswered = 5; t.fire('tileerror'); t.fire('tileerror'); t.unanswered = 4; t.fire('tileerror'); t.unanswered = 1; t.fire('tileerror'); });
  assert.deepEqual([e.state().active, e.state().lastTrial, e.state().recoveryAttempts], ['osm', 'fail', 2], 'failures that outnumber whatever could still load: fails before the batch ends'); e.api.destroy();
  e = await run(async (e, t) => { for (let i = 0; i < 3; i++) { t.fire('tileload'); await e.tick(9000); t.fire('tileabort'); t.fire('load', { cancelled: true }); } await e.tick(3000); });
  assert.deepEqual([e.state().active, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(e.last()), e.state().nextAttemptInMs], ['osm', 'cancel', 1, false, 30000], '30 s with only cancelled batches: cancelled, the stage kept, the wait counts from the trial start (60 s + 60 s)');
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
  e = await run(async (e) => { await e.tick(12000); });
  assert.deepEqual([e.state().lastTrial, e.state().recoveryAttempts], ['fail', 2], '12 s without any tile answering fails the trial'); e.api.destroy();
  e = await run((e, t) => { t.view = { total: 0, loaded: 0 }; t.fire('load'); });
  assert.deepEqual([e.state().lastTrial, e.state().recoveryAttempts], ['cancel', 1], 'a view without domestic tiles decides nothing'); e.api.destroy();
});
test('U9: the probe passes only a 200 of the type\'s image type that decodes to 256 x 256; no stream, nothing is read', async () => {
  const cases = [
    ['text', { status: 200, type: 'text/plain', body: pngBytes() }], ['html', { status: 200, type: 'text/html', body: Buffer.from('<html>') }],
    ['jpeg for Base', { status: 200, type: 'image/jpeg', body: JPEG_BYTES }], ['bad bytes', { status: 200, type: 'image/png', body: Buffer.from('not a png at all, not at all') }],
    ['empty', { status: 200, type: 'image/png', body: Buffer.alloc(0) }], ['64 x 64', { status: 200, type: 'image/png', body: pngBytes(64, 64) }],
    ['404', { status: 404, type: 'image/png', body: pngBytes() }], ['redirect (redirect:error)', { network: true }],
    ['Content-Length 3 MiB', { status: 200, type: 'image/png', length: 3145728, body: pngBytes() }], ['no stream', { status: 200, type: 'image/png', body: pngBytes(), noBody: true }]];
  for (const [name, answer] of cases) {
    const e = lockBase({ probe: () => answer }); await e.tick(60000);
    assert.deepEqual([e.fetches.length, e.state().lastProbe, e.created.length, e.state().recoveryAttempts], [1, 'fail', 1, 2], name);
    if (name === 'no stream' || name.startsWith('Content-Length')) assert.equal(e.fetches[0].read, 0, name + ': nothing read');
    e.api.destroy();
  }
  const ok = lockBase(); await ok.tick(60000);
  const f = ok.fetches[0];
  assert.deepEqual([f.url, f.init.mode, f.init.credentials, f.init.cache, f.init.redirect, ok.state().lastProbe, ok.created.length], [WORKER.vworldTileEndpoint + '/7/109/49.png', 'cors', 'omit', 'no-store', 'error', 'ok', 2]);
  ok.api.destroy();
  const noDecode = lockBase({ decode: false }); noDecode.window.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
  noDecode.window.Image = function () { const img = this; this.decode = () => Promise.resolve().then(() => { img.naturalWidth = 256; img.naturalHeight = 256; }); };
  await noDecode.tick(60000); assert.equal(noDecode.state().lastProbe, 'ok', 'without createImageBitmap an Image decode decides'); noDecode.api.destroy();
  const satellite = lockBase({ stored: 'satellite' }); await satellite.tick(60000);
  assert.deepEqual([satellite.fetches[0].url.endsWith('/satellite/7/109/49.jpeg'), satellite.state().lastProbe], [true, 'ok']); satellite.api.destroy();
});
test('U10: a body past 2 MiB is cut off while streaming (no Content-Length needed)', async () => {
  const chunk = Buffer.alloc(524288, 1), e = lockBase({ probe: () => ({ status: 200, type: 'image/png', body: Array(8).fill(chunk) }) });
  await e.tick(60000);
  assert.deepEqual([e.state().lastProbe, e.fetches[0].aborted], ['fail', true]);
  assert.ok(e.fetches[0].read <= 2097152 + 524288, 'read ' + e.fetches[0].read + ' bytes: at most the limit plus one chunk');
  e.api.destroy();
});
test('U11-U14 and condition 2: one attempt at a time; a probe dropped after it was sent keeps its sending time and pause; nothing after destroy', async () => {
  // Hidden during a hanging probe: aborted, no stage used, the next probe a full pause after the one sent.
  const e = lockBase({ probe: () => 'hang' }); await e.tick(60000); assert.equal(e.fetches.length, 1);
  await e.tick(5000); e.hide(true); assert.deepEqual([e.fetches[0].aborted, e.state().lastProbe, e.state().recoveryAttempts], [true, 'aborted', 1]);
  e.hide(false); await e.tick(1000); assert.equal(e.state().nextAttemptInMs, 54000, 'sent at 60 s: next at 120 s, not at once');
  for (let i = 0; i < 10; i++) { e.network(false); e.network(true); e.hide(true); e.hide(false); await e.tick(100); }
  assert.equal(e.fetches.length, 1, 'hidden, offline and online again move nothing earlier'); await e.tick(60000); assert.equal(e.fetches.length, 2); e.api.destroy();
  // Another type: the probe for Base is aborted; Satellite (not locked) loads normally; back to Base waits Base's time.
  const s = lockBase({ probe: () => 'hang' }); await s.tick(60000); s.api.setPreference('satellite');
  assert.deepEqual([s.fetches[0].aborted, s.state().active, s.state().lastProbe], [true, 'satellite', 'aborted']);
  s.api.setPreference('vworld'); s.settle(); assert.deepEqual([s.state().active, s.fetches.length, s.state().nextAttemptInMs], ['osm', 1, 60000]); s.api.destroy();
  // A probe still running across Satellite <-> Hybrid (same imagery) continues.
  const h = lockBase({ stored: 'satellite', probe: () => 'hang' }); await h.tick(60000); h.api.setPreference('hybrid');
  assert.deepEqual([h.fetches[0].aborted, h.state().recoveryPhase], [false, 'fast']); h.api.destroy(); assert.equal(h.fetches[0].aborted, true, 'destroy aborts it');
  // Settings changed or destroyed: aborted; no request afterwards.
  const c = lockBase({ probe: () => 'hang' }); await c.tick(60000); c.api.updateConfig({ vworldMode: 'worker', vworldTileEndpoint: '' }); assert.equal(c.fetches[0].aborted, true);
  await c.tick(7200000); assert.equal(c.fetches.length, 1); c.api.destroy();
  const d = lockBase({ probe: () => DOWN }); d.api.destroy(); await d.tick(7200000); assert.deepEqual([d.fetches.length, d.timers.size + d.recoveries.size], [0, 0]);
  // A trial cancelled by leaving the domestic view, by OSM or by being hidden.
  for (const cancel of [t => t.map.move(51, 0), t => t.api.setPreference('osm'), t => t.hide(true), t => t.network(false)]) {
    const t = lockBase(); await t.tick(60000); const layer = t.last(); cancel(t);
    assert.deepEqual([t.state().lastTrial, t.map.hasLayer(layer), t.state().trialsInWindow, t.state().recoveryPhase === 'trial'], ['cancel', false, 1, false]); t.api.destroy();
  }
  // The probe timer never fires twice: repeated reconciles keep one timer.
  const r = lockBase(); for (let i = 0; i < 20; i++) r.map.move(36 + i / 100, 127); assert.deepEqual([...r.recoveries.values()].map(t => t.ms), [60000]); r.api.destroy();
});
test('U15 and condition 3: at most three trials per 30 minutes counted when they start (failed and cancelled too); the explicit retry is outside the budget and keeps the records', async () => {
  const e = lockBase(); const fail = () => { const t = e.last(); t.fire('tileerror'); };
  await e.tick(60000); fail(); await e.tick(120000); e.map.move(51, 0); e.map.move(36, 127); await e.tick(120000); fail();
  assert.deepEqual([e.state().trialsInWindow, e.created.length], [3, 4], 'fail, cancel (left the view), fail');
  // The fourth probe waits for the oldest trial to be 30 minutes old (60 s + 30 min), not for its stage pause.
  const first = e.fetches[0].at; assert.equal(e.state().nextAttemptInMs, first + 1800000 - e.now());
  await e.tick(first + 1800000 - e.now() - 1); assert.equal(e.fetches.length, 3, 'no probe while the budget is full'); await e.tick(1); assert.equal(e.fetches.length, 4);
  e.api.destroy();
  const m = lockBase(); await m.tick(60000); m.last().fire('tileerror'); await m.tick(120000);
  assert.equal(m.state().trialsInWindow, 2); const n = m.created.length;
  m.api.setPreference('vworld', { retry: true }); assert.deepEqual([m.created.length, m.state().trialsInWindow, m.state().lastTrial], [n + 1, 2, 'cancel'], 'the explicit retry cancels the running trial, adds no trial and keeps both records');
  m.last().fire('tileerror'); assert.deepEqual([m.state().trialsInWindow, m.state().recoveryAttempts], [2, 2], 'its failure keeps the stage');
  m.api.destroy();
});
test('U16: no trial while a partial repair runs, and no partial repair starts during an attempt', async () => {
  const e = environment({ key: 'LOCAL_TEST_KEY', partial: true, stored: 'hybrid' }); const sat = e.created[0], ov = e.created[1];
  e.faultView(1, sat); ov.fire('loading'); ov.fire('tileerror'); assert.equal(e.state().overlayLocked, true);
  await e.tick(60000); assert.equal(e.state().partialRetryActive, 1, 'the satellite repair started at its time');
  assert.equal(e.state().recoveryPhase, 'fast', 'the overlay trial due at the same time did not start beside it'); const trials = e.state().trialsInWindow;
  assert.equal(trials, 0); e.answer('0:0:11', true, sat); await e.tick(10000);
  e.faultView(1, sat); await e.tick(50000);
  assert.deepEqual([e.state().recoveryPhase, e.state().partialRetryActive], ['trial', 0], 'once the repair is done the overlay is tried (direct mode: no probe)');
  await e.tick(11000); assert.deepEqual([e.state().recoveryPhase, e.state().partialRetryActive], ['trial', 0], 'a repair due during the trial (130 s) does not start');
  await e.tick(9000); assert.deepEqual([e.state().lastTrial, e.state().partialRetryActive], ['fail', 1], 'it starts once the trial ended (12 s without an answer)'); e.api.destroy();
});
test('U17-U18: the next probe time is one value; hide/show and offline/online repeated before it request nothing', async () => {
  const e = lockBase({ probe: () => DOWN });
  for (let i = 0; i < 10; i++) { e.hide(true); await e.tick(500); e.hide(false); await e.tick(500); e.network(false); await e.tick(500); e.network(true); await e.tick(500); }
  assert.equal(e.fetches.length, 0); await e.tick(60000 - e.now() - 1); assert.equal(e.fetches.length, 0); await e.tick(1); assert.equal(e.fetches.length, 1, 'exactly at its time');
  e.api.destroy();
});
test('429: busy waits 60 s (or Retry-After 30 s-15 min when exposed) without moving the stage; the third in a row is a failure; the retry button waits', async () => {
  let n = 0; const answers = [{ status: 429, type: 'text/plain', body: Buffer.from('x') }, { status: 429, type: 'text/plain', body: Buffer.from('x') }];
  const e = lockBase({ probe: u => n++ < 2 ? answers[0] : tileAnswer(u) }); const retry = e.controls[0].container.children[2];
  await e.tick(60000); assert.deepEqual([e.state().lastProbe, e.state().recoveryAttempts, e.state().busyInMs, retry.disabled], ['busy', 1, 60000, true]);
  await e.tick(60000); await e.tick(60000); assert.deepEqual(gaps(e), [60000, 60000, 60000]); assert.equal(e.state().recoveryPhase, 'trial', 'then the probe passed'); e.api.destroy();
  const r = lockBase({ probe: () => ({ status: 429, type: 'text/plain', headers: { 'Retry-After': '120' } }) }); await r.tick(60000); assert.equal(r.state().busyInMs, 120000); r.api.destroy();
  for (const [value, ms] of [['5', 30000], ['86400', 900000], ['soon', 60000], [new Date(Date.now() + 200000).toUTCString(), [199000, 201000]]]) {
    const b = lockBase({ probe: () => ({ status: 429, type: 'text/plain', headers: { 'Retry-After': value } }) }); await b.tick(60000);
    if (Array.isArray(ms)) assert.ok(b.state().busyInMs >= ms[0] && b.state().busyInMs <= ms[1], value); else assert.equal(b.state().busyInMs, ms, value); b.api.destroy();
  }
  const c = lockBase({ probe: () => ({ status: 429, type: 'text/plain' }) }); await c.tick(60000 + 60000 + 60000);
  assert.deepEqual([c.state().lastProbe, c.state().recoveryAttempts, c.fetches.length, c.state().nextAttemptInMs], ['fail', 2, 3, 120000], 'the third 429 in a row is a failure: the next stage');
  await c.tick(120000); assert.equal(c.state().lastProbe, 'busy', 'counting starts again'); c.api.destroy();
});
test('U19 and condition: automatic recovery never writes the saved choice; an explicit OSM is saved and kept', async () => {
  const e = lockBase(); await e.tick(60000); e.last().fire('tileload').fire('load'); e.last().fire('loading'); e.last().fire('tileerror'); e.last().fire('tileerror'); e.last().fire('tileerror');
  await e.tick(3600000); assert.equal(e.storageWrites.length, 0, 'probes, trials, confirms and relocks write nothing'); e.api.destroy();
  const o = environment({ config: WORKER }); o.last().fire('tileload').fire('load'); o.last().fire('loading'); o.last().fire('tileerror'); o.last().fire('tileerror'); o.last().fire('tileerror');
  o.api.setPreference('osm'); assert.deepEqual(o.storageWrites, [['birdmap.basemap.preference', 'osm']]);
  await o.tick(7200000); assert.deepEqual([o.fetches.length, o.state().active, o.storageWrites.length], [0, 'osm', 1], 'an OSM chosen during an outage is saved and no probe runs');
  const again = environment({ config: WORKER, stored: 'osm' }); await again.tick(3600000); assert.deepEqual([again.state().active, again.fetches.length, again.created.length], ['osm', 0, 0]); again.api.destroy(); o.api.destroy();
});
test('U20: a relock within 10 minutes of a recovery moves the stage on; after 10 minutes up it starts over', async () => {
  const e = lockBase(); await e.tick(60000); e.last().fire('tileload').fire('load'); assert.deepEqual([e.state().recoveryAttempts, e.state().stableInMs], [1, 600000]);
  const relock = () => { e.last().fire('loading'); e.last().fire('tileerror'); e.last().fire('tileerror'); e.last().fire('tileerror'); };
  await e.tick(599999); relock(); assert.deepEqual([e.state().recoveryAttempts, e.state().nextAttemptInMs], [2, 120000], 'one millisecond short of 10 minutes');
  await e.tick(120000); e.last().fire('tileload').fire('load'); await e.tick(600000); assert.equal(e.state().recoveryAttempts, 0);
  relock(); assert.deepEqual([e.state().recoveryAttempts, e.state().nextAttemptInMs], [1, 60000], 'after 10 minutes up: the first stage');
  e.api.destroy();
});
test('F1 (Codex PR #114): a trial verdict counts only for its own batch and a confirm only for a loaded current view', async () => {
  const trial = async () => { const e = lockBase(); await e.tick(60000); const t = e.last(); assert.equal(e.state().recoveryPhase, 'trial'); return [e, t]; };
  const hidden = (e, t) => [e.state().active, e.state().locked, e.state().recoveryPhase, e.map.hasLayer(e.osm), t.options.opacity];
  // An earlier screen 24/24, then a new screen 0/28 begun before that verdict runs: OSM stays, nothing is adopted.
  let [e, t] = await trial();
  e.hold(() => { t.view = { total: 24, loaded: 24 }; t.fire('load'); t.view = { total: 28, loaded: 0 }; t.fire('loading'); });
  assert.deepEqual(hidden(e, t), ['osm', true, 'trial', true, 0], 'new batch 0/28: the earlier 24/24 confirm is void');
  t.view = { total: 28, loaded: 26 }; t.fire('load'); await e.flush();
  assert.deepEqual([e.state().active, e.state().lastTrial, t.options.opacity, e.map.hasLayer(e.osm)], ['vworld', 'confirm', 1, false], 'the new batch at 26/28 confirms');
  e.api.destroy();
  // Same batch, but the current view no longer 90 % loaded when the verdict runs (its tiles loading: Leaflet's _loading,
  // whether or not a 'loading' event was seen): no confirm.
  [e, t] = await trial();
  e.hold(() => { t.view = { total: 24, loaded: 24 }; t.fire('load'); t.view = { total: 28, loaded: 0 }; t._loading = true; });
  assert.deepEqual(hidden(e, t), ['osm', true, 'trial', true, 0], 'current view 0/28: not confirmed');
  e.api.destroy();
  // An earlier batch's failure verdict, then a new batch that loads: the failure does not remove it.
  [e, t] = await trial();
  e.hold(() => { t.unanswered = 0; t.fire('tileerror'); t.fire('loading'); t.view = { total: 24, loaded: 24 }; t.fire('load'); });
  assert.deepEqual([e.state().active, e.state().lastTrial, e.state().recoveryAttempts, t.options.opacity, e.map.hasLayer(e.osm)], ['vworld', 'confirm', 1, 1, false], 'the earlier fail is void; the new 24/24 batch confirms');
  e.api.destroy();
  // A failure verdict in the batch still current keeps failing the trial.
  [e, t] = await trial();
  e.hold(() => { t.unanswered = 0; t.fire('tileerror'); });
  assert.deepEqual([e.state().active, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(t)], ['osm', 'fail', 2, false]);
  e.api.destroy(); assert.equal(e.timers.size + e.recoveries.size, 0);
});
test('F2 (Codex PR #114): at 10 s the probe fails at once; a decode finishing at 10,001 ms starts no trial and keeps the times', async () => {
  const e = lockBase();
  e.window.createImageBitmap = () => new Promise(ok => e.window.setTimeout(() => ok({ width: 256, height: 256, close() {} }), 10001));
  await e.tick(60000); assert.deepEqual([e.fetches.length, e.state().recoveryPhase], [1, 'fast']);
  await e.tick(10000);
  assert.deepEqual([e.state().lastProbe, e.state().recoveryAttempts, e.state().trialsInWindow, e.created.length, e.state().nextAttemptInMs], ['fail', 2, 0, 1, 110000], '10,000 ms: failed, the next stage counted from the send at 60 s');
  await e.tick(1);
  assert.deepEqual([e.state().lastProbe, e.state().recoveryPhase, e.state().trialsInWindow, e.created.length, e.state().nextAttemptInMs, e.state().active], ['fail', 'fast', 0, 1, 109999, 'osm'], '10,001 ms: the late decode is ignored');
  await e.tick(109999); assert.deepEqual(e.fetches.map(f => f.at), [60000, 180000], 'the next probe at its own time only');
  e.api.destroy();
});
test('F1 residual (Codex PR #114 final): a verdict follows the view shown when it runs, also after a move Leaflet merges into the running batch', async () => {
  const trial = async () => { const e = lockBase(); await e.tick(60000); const t = e.last(); assert.equal(e.state().recoveryPhase, 'trial'); return [e, t]; };
  // Errors of the 24 tiles of the first screen; `more` tiles still loading besides (a moved view's).
  const errors = (t, to, from = 0, more = 0) => { for (let i = from; i < to; i++) { t.unanswered = 23 - i + more; t.fire('tileerror'); } };
  const loadView = (t, total) => { t.view = { total, loaded: total, failed: [] }; for (let i = 0; i < total; i++) t.fire('tileload'); t.unanswered = 0; t.fire('load'); };
  const look = (e, t) => [e.state().active, e.state().recoveryPhase, e.map.hasLayer(e.osm), e.map.hasLayer(t), t.options.opacity];
  const adopted = e => [e.state().active, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(e.osm)];
  // 1, 2: the 13th error of the screen left (an outage of its 24) or the 12th, then at once a move with no new 'loading'.
  for (const n of [13, 12]) {
    const [e, t] = await trial(); let loadings = 0; t.on('loading', () => loadings++);
    e.hold(() => { errors(t, n); t.view = { total: 24, loaded: 0, failed: [] }; });
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], `${n}th error, then a move: the screen left decides nothing, the new tiles go on loading`);
    errors(t, 24, n, 24); assert.equal(e.state().recoveryPhase, 'trial', `${n}: the rest of the screen left fails out of view`);
    loadView(t, 24);
    assert.deepEqual([loadings, ...adopted(e), t.options.opacity], [0, 'vworld', 'confirm', 1, false, 1], `${n}: the new screen loads in the same batch and is adopted`);
    e.api.destroy();
  }
  // 3: the earlier screen 24/24, then a move to a new screen at 0/28.
  { const [e, t] = await trial();
    e.hold(() => { t.view = { total: 24, loaded: 24, failed: [] }; t.fire('load'); t.view = { total: 28, loaded: 0, failed: [] }; t.fire('loading'); });
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], 'new screen 0/28: not adopted');
    loadView(t, 28); assert.deepEqual(adopted(e), ['vworld', 'confirm', 1, false]); e.api.destroy(); }
  // 4: the earlier screen failed to its end (24 of 24), then a move whose screen loads normally.
  { const [e, t] = await trial();
    e.hold(() => { errors(t, 24); t.fire('load'); t.view = { total: 24, loaded: 0, failed: [] }; t.fire('loading'); });
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], 'the earlier failure does not stop the new screen loading');
    loadView(t, 24); assert.deepEqual(adopted(e), ['vworld', 'confirm', 1, false]); e.api.destroy(); }
  // 5: no move, the tiles keep failing: the 12th error waits, the 13th fails the trial before the batch ends.
  { const [e, t] = await trial(); let loads = 0; t.on('load', () => loads++);
    errors(t, 12); assert.equal(e.state().recoveryPhase, 'trial', '12 failed, 12 could still load');
    errors(t, 13, 12); assert.deepEqual([e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(t), e.map.hasLayer(e.osm), loads, e.state().nextAttemptInMs], ['fail', 2, false, true, 0, 120000], 'the 13th error fails at once, the next stage from the trial start');
    e.api.destroy(); }
  // 5b: a move during a real outage: the new screen's own failures fail the trial.
  { const [e, t] = await trial();
    e.hold(() => { errors(t, 13); t.view = { total: 24, loaded: 0, failed: [] }; });
    assert.equal(e.state().recoveryPhase, 'trial');
    for (let i = 1; i <= 13; i++) { t.view = { total: 24, loaded: 0, failed: Array.from({ length: i }, (_, k) => 'n' + k) }; t.fire('tileerror'); if (i < 13) assert.equal(e.state().recoveryPhase, 'trial', i + ' of the new screen failed'); }
    assert.deepEqual([e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(t)], ['fail', 2, false], 'the 13th failure of the new screen fails the trial'); e.api.destroy(); }
  // 6: moves and zooms every second without a decided batch: each trial ends at its 30 s cap; over 31 minutes the
  // trials stay within three per 30 minutes and each starts only after its own probe.
  { const e = lockBase(); const runs = []; let maxWindow = 0, open = null;
    for (let s = 0; s < 1860; s++) {
      const st = e.state(), t = e.last();
      if (st.recoveryPhase === 'trial') {
        if (!open) open = { from: e.now(), probes: e.fetches.length };
        t.view = { total: 24, loaded: 3, failed: [] }; t.unanswered = 30; t.fire('tileerror'); t.fire('tileload');
        if (s % 3 === 0) { t.fire('tileabort'); t.fire('load', { cancelled: true }); t.fire('loading'); }
      } else if (open) { runs.push({ ms: e.now() - open.from, lastTrial: st.lastTrial, probes: open.probes }); open = null; }
      maxWindow = Math.max(maxWindow, st.trialsInWindow);
      await e.tick(1000);
    }
    assert.ok(runs.length >= 3, 'trials ran: ' + runs.length);
    assert.ok(runs.every(r => r.lastTrial === 'cancel' && r.ms <= 30000), 'each ended by the 30 s cap: ' + JSON.stringify(runs));
    assert.deepEqual(runs.map(r => r.probes), runs.map((_, i) => i + 1), 'one probe before each trial, none during one');
    assert.ok(maxWindow <= 3, 'at most three trials per 30 minutes');
    assert.equal(e.state().recoveryAttempts, 1, 'cancelled trials keep the stage');
    e.api.destroy(); }
});
test('mobile (Codex PR #114): a trial counts every valid tile its view needs and confirms only once the map has stopped', async () => {
  const trial = async () => { const e = lockBase(); await e.tick(60000); const t = e.last(); assert.equal(e.state().recoveryPhase, 'trial'); return [e, t]; };
  const look = (e, t) => [e.state().active, e.state().recoveryPhase, e.map.hasLayer(e.osm), e.map.hasLayer(t), t.options.opacity];
  const confirmed = e => [e.state().active, e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(e.osm)];
  // A touch drag: 4 of the 8 tiles the view needs exist (and loaded) when the batch ends; the other 4 are not created yet.
  { const [e, t] = await trial(); e.map.dragging = { moving: () => true };
    t.view = { total: 4, loaded: 4, failed: [] }; t.missing = 4; t.fire('load');
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], '4/8 during a drag: not adopted');
    e.map.dragging = { moving: () => false }; e.map.fire('moveend');
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], 'the drag ended, 4 tiles still not created: neither adopted nor failed');
    t.missing = 0; t.view = { total: 8, loaded: 0, failed: [] }; t.fire('loading'); t.view = { total: 8, loaded: 8, failed: [] }; t.fire('load');
    assert.deepEqual(confirmed(e), ['vworld', 'confirm', 1, false], 'adopted once the 8 tiles loaded'); e.api.destroy(); }
  // Each kind of movement holds a complete 24/24 view until the move ends (its moveend judges again).
  const moves = {
    'mouse or touch drag': (m, t, on) => { m.dragging = { moving: () => on }; },
    'inertia or animated pan': (m, t, on) => { m._panAnim = { _inProgress: on }; },
    'zoom animation': (m, t, on) => { m._animatingZoom = on; },
    'pinch': (m, t, on) => { m.touchZoom = { _zooming: on }; },
    'wheel notch waiting': (m, t, on) => { m.scrollWheelZoom = { _startTime: on ? 1 : null }; },
    'zoom settling': (m, t, on) => { t._zoomRest = on ? 1 : null; },
    'a move begun (movestart)': (m, t, on) => { if (on) m.fire('movestart'); }
  };
  for (const [name, set] of Object.entries(moves)) {
    const [e, t] = await trial(); set(e.map, t, true);
    t.view = { total: 24, loaded: 24, failed: [] }; t.fire('load');
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], name + ': not adopted while moving');
    set(e.map, t, false); e.map.fire('moveend');
    assert.deepEqual(confirmed(e), ['vworld', 'confirm', 1, false], name + ': adopted at the end of the move'); e.api.destroy();
  }
  // Tiles not created yet are not successes: 9 of 10 needed loaded confirms, 9 of 11 does not (and is not a failure).
  { const [e, t] = await trial(); t.view = { total: 9, loaded: 9, failed: [] }; t.missing = 2; t.fire('load');
    assert.deepEqual(look(e, t), ['osm', 'trial', true, true, 0], '9 of 11');
    t.missing = 1; e.map.fire('moveend'); assert.deepEqual(confirmed(e), ['vworld', 'confirm', 1, false], '9 of 10'); e.api.destroy(); }
  // A real outage still fails during a drag.
  { const [e, t] = await trial(); e.map.dragging = { moving: () => true };
    for (let i = 0; i < 13; i++) { t.unanswered = 23 - i; t.fire('tileerror'); }
    assert.deepEqual([e.state().lastTrial, e.state().recoveryAttempts, e.map.hasLayer(t)], ['fail', 2, false]); e.api.destroy(); }
  // The trial's map listeners leave with it.
  { const [e, t] = await trial(); const before = ['movestart', 'moveend'].map(n => (e.map.events.get(n) || []).length);
    t.view = { total: 24, loaded: 24, failed: [] }; t.fire('load');
    assert.deepEqual(['movestart', 'moveend'].map(n => (e.map.events.get(n) || []).length), before.map(n => n - 1)); e.api.destroy(); }
});

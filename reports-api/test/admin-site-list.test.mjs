// The admin picker can read this deployment's own site registry (the same ids the server checks), not only the public map page.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {canonicalDb} from './helpers.mjs';
import {handleRequest} from '../src/admin.js';
import {environments,installAuthStubs} from '../local-test/helpers.mjs';
import {SITE_PICKER_JS} from '../src/site-picker.js';

test('site list from the registry: authenticated only, siteData form, retired sites left out, page switches only on the setting', async t => {
  const auth = await installAuthStubs(); t.after(auth.restore);
  const db = canonicalDb({strict:false});
  const add = (id,name,lat,lon,sido,retired=null) => db.sqlite.prepare("INSERT INTO sites(site_id,site_name,lat,lon,registry_source,registry_revision,source_record_json,created_at,retired_at) VALUES(?,?,?,?,'index.html:siteData','r15-test',?,?,?)")
    .run(id,name,lat,lon,JSON.stringify({id,name,lat,lon,sido}),'2026-12-20T00:00:00Z',retired);
  add('syn-r15-6','시험 순천만',34.88,127.5,'전남'); add('syn-r15-1','시험 천수만',36.55,126.45,'충남'); add('syn-gone','폐지된 곳',35,127,'전남','2026-12-01T00:00:00Z');
  const env = {...environments(db).admin, REPORTS_PUBLICATION_REQUIRED:'true'};
  const get = (path,e=env,token=auth.token) => handleRequest(new Request('https://admin.example'+path,{headers:token?{'Cf-Access-Jwt-Assertion':token}:{}}),e);
  assert.ok([401,403].includes((await get('/admin/api/site-list',env,null)).status));                 // not without the admin sign-in
  const res = await get('/admin/api/site-list');
  assert.equal(res.status,200); assert.equal(res.headers.get('Cache-Control'),'no-store');
  const text = await res.text();
  // the picker's own parser reads it as it reads the map page
  const sandbox = {}; vm.createContext(sandbox); vm.runInContext(SITE_PICKER_JS+';this.parse=parseSiteData;',sandbox);
  const sites = sandbox.parse(text);
  assert.deepEqual(JSON.parse(JSON.stringify(sites.map(s=>[s.id,s.name,s.sido]))),[['syn-r15-1','시험 천수만','충남'],['syn-r15-6','시험 순천만','전남']]);   // same ids as the registry; retired one absent
  // the page keeps its old source unless the deployment asks for the registry
  const old = await (await get('/admin')).text();
  assert.ok(old.includes("var SITE_LIST_URL='https://wooil1964.github.io/birdmap/index.html'"));
  const reg = await (await get('/admin',{...env,SITE_LIST_SOURCE:'registry'})).text();
  assert.ok(reg.includes("var SITE_LIST_URL='/admin/api/site-list'") && !reg.includes('wooil1964.github.io/birdmap/index.html\''));
});

import { WorkerError, historyEntry, isLocationRestricted, isLocationHidden, identifiedSpeciesSql } from './shared.js';
import { unverifiedPayload, unverifiedReadsEnabled, unverifiedStatement } from './autopublic.js';

export const REPORT_SEARCH_PAGE = 20;
const normalize = value => String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const REGION_GROUPS = Object.freeze({
  capital: ['서울','서울특별시','경기','경기도','인천','인천광역시'],
  gangwon: ['강원','강원도','강원특별자치도'],
  chungcheong: ['대전','대전광역시','세종','세종특별자치시','충남','충청남도','충북','충청북도'],
  jeolla: ['광주','광주광역시','전남','전라남도','전북','전라북도','전북특별자치도'],
  gyeongsang: ['부산','부산광역시','대구','대구광역시','울산','울산광역시','경남','경상남도','경북','경상북도'],
  jeju: ['제주','제주도','제주특별자치도'],
});
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function regionMatches(value, group) {
  if (!group) return true;
  if (typeof value !== 'string' || !value.trim()) return false;
  // Only the public registry's leading region tokens; never inspect private location or a site name.
  const tokens = value.trim().split(/\s+/)[0].split(/[·,\/]/);
  return tokens.some(token => REGION_GROUPS[group].includes(token));
}
function input(url) {
  const one = name => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) invalid();
    return values[0] ?? null;
  };
  const q = one('q') ?? '', rawOffset = one('offset') ?? '0', limit = one('limit');
  const from = one('from') ?? '', to = one('to') ?? '', region = one('region') ?? '';
  if (q.length > 100 || /[\u0000-\u001f\u007f]/.test(q) || !/^(0|[1-9][0-9]*)$/.test(rawOffset) ||
      !Number.isSafeInteger(Number(rawOffset)) || (limit !== null && limit !== '20') ||
      (from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to) ||
      (region && !Object.hasOwn(REGION_GROUPS, region))) invalid();
  return { q: normalize(q), offset: Number(rawOffset), from, to, region };
}
function invalid() { throw new WorkerError('REPORT_SEARCH_INVALID', '검색 요청 형식이 유효하지 않습니다.', 400); }
const restricted = row => !row || isLocationHidden(row) || isLocationRestricted(row);

// Project before searching/counting/paging: private fields must not become a match oracle.
// The approved rows, registry and publication anchor all come from the same primary batch.
export function reportSearchPayload(rows, sites, { q, offset, from = '', to = '', region = '' }, unverified = []) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const registry = new Map(sites.map(site => [String(site.site_id), site]));
  // 위치 보호 대상도 기록·종명은 남기고 위치(지역·이동 대상)만 가린다.
  const reports = rows.map(row => {
    const entry = historyEntry(row);
    const fixed = /^fixed:([0-9A-Za-z_-]{1,16}):[0-9]+$/.exec(row.spot_key || '');
    const root = row.spot_key && !fixed ? byId.get(row.spot_key) : row;
    // The existing marker projection supports direct attachments only, not chains.
    entry.locationHidden = restricted(row) || restricted(root) || !!(!fixed && row.spot_key && root?.spot_key);
    if (!entry.locationHidden) {
      const site = registry.get(String(row.site_id || (fixed && fixed[1]) || root.site_id || ''));
      if (site) {
        if (typeof site.site_name === 'string') entry.siteName = site.site_name;
        if (typeof site.region === 'string' && site.region.trim()) entry.region = site.region;
      }
      entry.target = { kind: fixed ? 'fixed' : 'spot', spotId: fixed ? row.spot_key : root.id };
    }
    return entry;
  }).concat(unverified.map(spot => {
    // 미검증(자동 공개) 제보: 이름·지역·지점 이동 없이 종·날짜만, 미검증 표시. 지도 마커는 /reports/pending 에서 그린다.
    const entry = { id: spot.id, date: spot.date, species: spot.species, verified: false };
    if (spot.locationHidden) entry.locationHidden = true;
    return entry;
  })).sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).filter(entry =>
    (!from || (validDate(entry.date) && entry.date >= from)) &&
    (!to || (validDate(entry.date) && entry.date <= to)) &&
    regionMatches(entry.region, region) &&
    (!q || [...entry.species, entry.reporter, entry.siteName, entry.region].some(value => value && normalize(value).includes(q))));
  // Echo only active filters so old clients keep their existing response contract.
  const filters = from || to || region ? { filters: { from, to, region } } : {};
  return { ok: true, total: reports.length, offset, limit: REPORT_SEARCH_PAGE,
    hasMore: offset + REPORT_SEARCH_PAGE < reports.length, reports: reports.slice(offset, offset + REPORT_SEARCH_PAGE), ...filters };
}

export function reportSearchPlan(db, url, evidence = 'NULL AS non_breeding_confirmed, NULL AS location_input', env = {}, now = new Date()) {
  const request = input(url), withUnverified = unverifiedReadsEnabled(env);
  return { statements: [
    db.prepare(`SELECT id,species,note,lat,lon,public_lat,public_lon,observed_on,reporter,name_public,site_id,spot_key,${evidence},${identifiedSpeciesSql(env, true)} FROM reports WHERE status='approved' ORDER BY observed_on DESC,received_at DESC,id DESC`),
    db.prepare("SELECT site_id,site_name,COALESCE(NULLIF(json_extract(source_record_json,'$.region'),''),TRIM(COALESCE(json_extract(source_record_json,'$.sido'),'')||' '||COALESCE(json_extract(source_record_json,'$.sigungu'),''))) AS region FROM sites WHERE retired_at IS NULL AND registry_source='index.html:siteData'"),
    ...(withUnverified ? [unverifiedStatement(db, evidence)] : []),
  ], build: sets => reportSearchPayload(sets[0].results || [], sets[1].results || [], request,
    withUnverified ? unverifiedPayload(sets[2].results || [], env, now) : []) };
}

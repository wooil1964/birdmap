// 관리자 승인 화면. 이 Worker 가 직접 서빙하므로 Cloudflare Access 뒤에 놓인다.
// 공개 지도(index.html)에는 이 화면으로 가는 링크를 두지 않는다.
import { SITE_PICKER_JS } from "./site-picker.js";

export const ADMIN_PAGE = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>출현종 제보 승인</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
:root{color-scheme:light}
body{margin:0;font-family:system-ui,'Malgun Gothic',sans-serif;background:#f6f7f8;color:#1c2226}
header{padding:12px 16px;background:#2f7d4f;color:#fff;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header h1{margin:0;font-size:16px}
header .who{font-size:12px;opacity:.9}
nav{display:flex;gap:6px;padding:10px 16px;background:#fff;border-bottom:1px solid #dde2e6;flex-wrap:wrap}
nav button{padding:6px 12px;border:1px solid #bcc6cc;background:#fff;border-radius:6px;cursor:pointer;font-size:13px}
nav button[aria-pressed="true"]{background:#2f7d4f;color:#fff;border-color:#2f7d4f}
main{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:14px;padding:14px 16px;align-items:start}
@media(max-width:860px){main{grid-template-columns:1fr}#map{height:260px;position:static}}
/* 폰 폭에서는 PC 화면을 줄이지 않고 세로로 다시 배치한다. */
@media(max-width:560px){
  header{padding:10px 12px}
  header h1{font-size:15px}
  nav{padding:8px 12px;gap:5px;overflow-x:auto;flex-wrap:nowrap}
  nav button{flex:0 0 auto;min-height:40px}
  main{padding:10px 12px;gap:10px}
  #map{height:220px}
  .card{padding:10px}
  .row{grid-template-columns:1fr}
  input,textarea,select{font-size:16px;min-height:42px}
  .actions{gap:8px}
  .actions button{flex:1 1 calc(50% - 4px);min-height:44px}
}
.histBox{margin-top:8px;padding:8px 10px;background:#f6f7f8;border:1px solid #e3e8eb;border-radius:6px}
.histBox h3{margin:0 0 5px;font-size:12px;color:#5a666e}
.histBox ul{list-style:none;margin:0;padding:0;font-size:12px;line-height:1.6}
.histBox li{padding:4px 0;border-bottom:1px dotted #e3e8eb}
.histBox li:last-child{border-bottom:0}
.consentRow{display:flex;align-items:center;gap:8px;margin-top:9px;font-size:13px;min-height:44px}
.consentRow input{width:20px;height:20px}
.identification{margin-top:9px;padding:7px 9px;border:1px solid #dde2e6;border-radius:6px;background:#fafcfb}
.identification>label{margin-top:0}
.idItem{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:13px;min-height:44px;border-top:1px dotted #e3e8eb}
.idItem:first-of-type{border-top:0}
.idRow{display:flex;align-items:center;gap:6px;margin:0 0 0 auto;font-size:13px;color:#22313a}
.idRow input{width:20px;height:20px}
.dupWarn{margin-top:7px;padding:6px 9px;border-radius:6px;background:#fff7e6;border:1px solid #d99b16;color:#8a5f00;font-size:12px}
#map{height:420px;border:1px solid #dde2e6;border-radius:8px;position:sticky;top:14px}
.card{background:#fff;border:1px solid #dde2e6;border-radius:8px;padding:12px;margin-bottom:10px}
.card.selected{border-color:#2f7d4f;box-shadow:0 0 0 2px rgba(47,125,79,.15)}
.card h2{margin:0 0 6px;font-size:15px}
.meta{font-size:12px;color:#5a666e;line-height:1.7}
.badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid}
.badge.pending{background:#fff7e6;border-color:#d99b16;color:#8a5f00}
.badge.approved{background:#eefbf1;border-color:#2f7d4f;color:#1d5c37}
.badge.rejected{background:#fdecec;border-color:#c0392b;color:#8d2418}
.actions select.f-reason{width:auto;min-width:130px}
label{display:block;font-size:12px;color:#5a666e;margin:8px 0 2px}
input,textarea,select{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #bcc6cc;border-radius:6px;font:inherit;font-size:13px}
textarea{min-height:52px;resize:vertical}
.f-siteq{margin-bottom:4px}
.sitePick{margin-top:6px;padding:7px 9px;border-radius:6px;background:#f6f7f8;border:1px solid #e3e8eb;font-size:13px;line-height:1.5}
.sitePick b{color:#1c2226}
.pickSaved{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid #2f7d4f;background:#eefbf1;color:#1d5c37}
.pickDirty{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid #d99b16;background:#fff7e6;color:#8a5f00}
select.f-site option{padding:3px 2px}
select.f-site optgroup{font-size:12px;color:#5a666e}
.row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.actions button{padding:7px 12px;border-radius:6px;border:1px solid transparent;cursor:pointer;font-size:13px}
.approve{background:#2f7d4f;color:#fff}
.reject{background:#fff;border-color:#c0392b;color:#c0392b}
.unpublish{background:#fff;border-color:#8a5f00;color:#8a5f00}
.merge{background:#fff;border-color:#37618a;color:#37618a}
#status{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);padding:9px 16px;border-radius:8px;background:#1c2226;color:#fff;font-size:13px;display:none;z-index:9999;max-width:90vw}
.empty{padding:22px;text-align:center;color:#5a666e}
/* 통계 탭 */
#stats{padding:14px 16px}
.sfilters{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;background:#fff;border:1px solid #dde2e6;border-radius:8px;padding:10px}
.sfilters label{margin:0 0 2px}
.sfilters input,.sfilters select{width:auto;min-width:120px}
.sfilters button,.stabs button,.sback{padding:6px 12px;border:1px solid #bcc6cc;background:#fff;border-radius:6px;cursor:pointer;font-size:13px}
.sfilters button.primary,.stabs button[aria-pressed="true"]{background:#2f7d4f;color:#fff;border-color:#2f7d4f}
.scards{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:8px;margin:10px 0}
.scard{background:#fff;border:1px solid #dde2e6;border-radius:8px;padding:8px 10px}
.scard b{display:block;font-size:20px}
.scard span{font-size:11px;color:#5a666e}
.stabs{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
.snote{font-size:12px;color:#5a666e;margin:6px 0}
.swrap{overflow-x:auto;background:#fff;border:1px solid #dde2e6;border-radius:8px}
.stable{border-collapse:collapse;width:100%;font-size:13px;white-space:nowrap}
.stable th,.stable td{padding:6px 10px;border-bottom:1px solid #eef1f3;text-align:left}
.stable th{background:#f6f7f8;font-weight:600}
.stable td.n,.usage-table th.n{text-align:right}
.usage-table th,.usage-table td{padding-inline:clamp(8px,1.2vw,14px)}
.usage-table th.n{width:9%;min-width:5ch}
.usage-table-features th.n{width:22%}
.linkbtn{background:none;border:0;color:#37618a;text-decoration:underline;cursor:pointer;font:inherit;padding:0;text-align:left}
@media(max-width:560px){
  #stats{padding:10px 12px}
  .sfilters>div{flex:1 1 calc(50% - 8px)}
  .sfilters input,.sfilters select{width:100%;min-width:0}
}
</style>
</head>
<body>
<header>
  <h1>출현종 제보 승인</h1>
  <span class="who" id="who"></span>
</header>
<nav>
  <button type="button" data-status="unverified" aria-pressed="false">자동 공개 · 미검증 <b id="unverifiedCount">-</b>건</button>
  <button type="button" data-status="pending" aria-pressed="true">검토 대기 <b id="pendingCount">-</b>건</button>
  <button type="button" data-status="approved" aria-pressed="false">승인됨</button>
  <button type="button" data-status="disclosed" id="disclosedTab" aria-pressed="false" hidden>위치 제한·보류</button>
  <button type="button" data-status="rejected" aria-pressed="false">반려됨</button>
  <button type="button" data-status="all" aria-pressed="false">전체</button>
  <button type="button" id="statsTab" aria-pressed="false">통계</button>
  <button type="button" id="usageTab" aria-pressed="false">이용 통계</button>
  <input id="speciesQuery" placeholder="종명으로 이력 검색" style="max-width:190px;min-height:36px">
  <button type="button" id="speciesSearchBtn">종별 이력</button>
</nav>
<details style="margin:12px 16px"><summary>동일인 후보·확인 관리 (관리자 검토)</summary><button type="button" id="identityLoad">후보와 확인 이력 조회</button><div id="identityReviewRows"></div><label for="identityIds">확인할 제보 ID (최대 200개, 원문은 수정하지 않음)</label><textarea id="identityIds"></textarea><label for="identityReason">확인·해제 근거</label><input id="identityReason" maxlength="500"><label><input type="checkbox" id="identityConfirmed" style="width:auto"> 선택한 모든 제보가 동일인임을 확인했습니다</label><button type="button" id="identityConfirm">선택 ID 집합 확인</button><p id="identityMessage" role="status"></p><section style="margin-top:14px;padding-top:12px;border-top:1px solid #ddd"><h3>기존 동일인 그룹에 새 제보 추가</h3><p>기존 그룹 ID는 유지합니다. 본인이 확인된 신규 제보만 연결하세요.</p><label for="identityAppendGroup">기존 확인 그룹</label><select id="identityAppendGroup"></select><label for="identityAppendIds">새로 추가할 제보 ID (기존 그룹 ID 제외)</label><textarea id="identityAppendIds"></textarea><label for="identityAppendReason">동일인 추가 확인 근거</label><input id="identityAppendReason" maxlength="500"><label><input id="identityAppendConfirmed" type="checkbox" style="width:auto"> 신규 제보가 선택한 기존 그룹의 동일인임을 확인했습니다</label><button type="button" id="identityAppendAction">기존 그룹에 신규 제보 추가</button><p id="identityAppendMessage" role="status"></p></section></details><main>
  <div id="list"><div class="empty">불러오는 중입니다.</div></div>
  <div id="map"></div>
</main>
<section id="stats" style="display:none">
  <form class="sfilters" id="statsForm">
    <div><label>종명</label><input id="sfSpecies" placeholder="정확한 종명"></div>
    <div><label>제보자</label><input id="sfReporter" placeholder="저장된 이름 그대로"></div>
    <div><label>탐조지역</label><select id="sfSite"><option value="">전체</option></select></div>
    <div><label>상태</label><select id="sfStatus">
      <option value="">기본 (생태 통계는 승인만)</option><option value="approved">승인</option>
      <option value="rejected">반려</option><option value="pending">승인 대기</option></select></div>
    <div><label>관찰일 시작</label><input id="sfFrom" type="date"></div>
    <div><label>관찰일 끝</label><input id="sfTo" type="date"></div>
    <div><label>연도</label><input id="sfYear" type="number" min="1900" max="2100" placeholder="YYYY"></div>
    <div><label>월</label><select id="sfMonth"><option value="">전체</option></select></div>
    <div><button type="submit" class="primary">적용</button> <button type="button" id="statsReset">초기화</button></div>
  </form>
  <div class="scards" id="statsCards"></div>
  <div id="statsBody"></div>
</section>
<section id="usage" style="display:none">
  <div class="scards" id="usageCards"></div>
  <div id="usageBody"><div class="empty">불러오는 중입니다.</div></div>
</section>
<div id="status" role="status" aria-live="polite"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
var map=L.map('map').setView([36.5,127.8],7);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; OpenStreetMap'}).addTo(map);
var markerLayer=L.layerGroup().addTo(map);
var currentStatus='pending', reports=[], approved=[];
// index.html 의 수동 붉은 점. 좌표·출현종은 그쪽이 정본이고 여기서는 연결 키로만 쓴다.
var FIXED_SPOTS=[
  {key:'fixed:21:0',label:'김제새만금 출현 지점 (35.85129, 126.67617)'},
  {key:'fixed:195:0',label:'평화의공원 출현 지점 1 (37.56325, 126.89693)'},
  {key:'fixed:195:1',label:'평화의공원 출현 지점 2 (37.56756, 126.89122)'}
];

// 탐조 지역 목록. index.html 의 siteData 가 정본이라 여기에 복사해 두지 않고 읽어 온다.
// ponytail: 지도 페이지를 한 번 받아 siteData 줄만 파싱한다. 실패하면 ID 직접 입력으로 넘어간다.
var SITE_LIST_URL='https://wooil1964.github.io/birdmap/index.html';
var siteList=[];

async function loadSiteList(){
  try{
    var response=await fetch(SITE_LIST_URL,{cache:'no-cache'});
    var text=await response.text();
    // 최초 선언과 뒤에 이어 붙는 concat 블록을 모두 읽는다(임곡항 같은 추가 탐조지 누락 방지).
    var parsed=parseSiteData(text);
    if(!parsed.length)throw new Error('siteData 를 찾지 못했습니다.');
    // 좌표는 가까운 탐조지 계산에만 쓰고, 행정구역은 검색과 표시에 쓴다. 정본은 siteData 그대로다.
    siteList=parsed.map(function(site){return {
      id:String(site.id),name:site.name,region:site.region||'',
      sido:site.sido||'',sigungu:site.sigungu||'',lat:site.lat,lon:site.lon
    };});
  }catch(error){
    siteList=[];
  }
}

${SITE_PICKER_JS}

function siteLabel(id){
  var found=siteList.find(function(site){return site.id===String(id);});
  if(!found)return String(id);
  var region=siteRegion(found);
  return found.name+(region?' ('+region+')':'');
}

function siteSelectHtml(r){
  if(!siteList.length){
    return '<label>탐조 지역 ID (목록을 불러오지 못해 직접 입력)</label>'
      +'<input class="f-site" value="'+esc(r.site_id==null?'':r.site_id)+'" placeholder="예: 19">';
  }
  var saved=r.site_id==null?'':String(r.site_id);
  return '<label>탐조 지역 (이 제보를 어느 탐조지의 출현 이력으로 볼지)</label>'
    +'<input class="f-siteq" placeholder="지역명·행정구역으로 검색 (예: 유부도, 서천)" autocomplete="off">'
    +'<select class="f-site" size="6">'
    +siteOptionsHtml(r,'',saved)
    +'</select>'
    // 검색어와 따로 지금 무엇을 골랐는지 보여 준다. data-saved 는 서버에 저장된 값이다.
    +'<div class="sitePick" data-saved="'+esc(saved)+'">'+sitePickText(saved,saved)+'</div>';
}

// 고른 값이 바뀔 때마다 '선택된 탐조지역' 표시를 다시 쓴다.
function refreshSitePick(card){
  var select=card.querySelector('select.f-site');
  var box=card.querySelector('.sitePick');
  if(!select||!box)return;
  box.innerHTML=sitePickText(select.value,box.getAttribute('data-saved'));
}

function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function toast(message,ok){var el=document.getElementById('status');el.textContent=message;el.style.background=ok?'#1d5c37':'#8d2418';el.style.display='block';setTimeout(function(){el.style.display='none';},3200);}
function coords(r){return [r.public_lat==null?r.lat:r.public_lat, r.public_lon==null?r.lon:r.public_lon];}
// 위치 가리기: 공개 좌표가 실제 좌표와 다르면 가려진 상태다(제보자 요청이든 관리자 지정이든).
function locationHidden(r){return r.public_lat!=null&&r.public_lon!=null&&(Number(r.public_lat)!==Number(r.lat)||Number(r.public_lon)!==Number(r.lon));}
function locationHtml(r){
  var hidden=locationHidden(r),asked=Number(r.hide_requested)===1;
  return '<br><b>'+(DISCLOSURE?'지도 좌표(공개일 때 적용): ':'위치 공개: ')+(hidden?(asked?'가림 요청(제보자)':'가림(관리자 지정)'):(asked?'공개(제보자 가림 요청을 관리자가 해제)':'공개'))+'</b>'
    +'<br>실제 좌표 '+Number(r.lat).toFixed(6)+', '+Number(r.lon).toFixed(6)
    +(hidden?'<br>공개 좌표 '+Number(r.public_lat).toFixed(6)+', '+Number(r.public_lon).toFixed(6):'');
}

function drawMarkers(){
  markerLayer.clearLayers();
  reports.forEach(function(r){
    var ll=coords(r);
    L.circleMarker(ll,{radius:6,color:r.status==='approved'?'#d32f2f':'#d99b16',weight:2,fillOpacity:.8})
      .bindTooltip(esc(r.species),{sticky:true})
      .on('click',function(){select(r.id);})
      .addTo(markerLayer);
  });
}

function select(id){
  document.querySelectorAll('.card').forEach(function(card){card.classList.toggle('selected',card.dataset.id===id);});
  var r=reports.find(function(x){return x.id===id;});
  if(r){map.setView(coords(r),14);}
  var card=document.querySelector('.card[data-id="'+id+'"]');
  if(card)card.scrollIntoView({block:'nearest',behavior:'smooth'});
}

// 같은 종·같은 관찰일이 이미 있으면 중복일 수 있다고 알린다. 자동으로 지우거나 합치지 않는다.
function duplicateHint(r){
  var mine=String(r.species||'').split(' · ').filter(Boolean);
  var hits=reports.concat(approved).filter(function(o){
    if(o.id===r.id)return false;
    if(String(o.observed_on)!==String(r.observed_on))return false;
    return String(o.species||'').split(' · ').some(function(n){return mine.indexOf(n)>=0;});
  });
  var ids={};hits=hits.filter(function(o){if(ids[o.id])return false;ids[o.id]=1;return true;});
  return hits.length?'<div class="dupWarn">같은 관찰일·같은 종의 다른 제보가 '+hits.length+'건 있습니다. 중복인지 직접 확인하세요.</div>':'';
}

function historyHtml(r){
  var key=r.spot_key||r.id;
  var list=reports.concat(approved).filter(function(o){
    return o.id===key||o.spot_key===key;
  });
  var ids={};list=list.filter(function(o){if(ids[o.id])return false;ids[o.id]=1;return true;});
  list.sort(function(a,b){return String(b.observed_on).localeCompare(String(a.observed_on));});
  if(list.length<2)return '';
  var items=list.map(function(o){
    var who=Number(o.name_public)===1&&o.reporter?esc(o.reporter):'익명 제보';
    return '<li>'+esc(o.observed_on)+' · '+esc(o.species)+' · 제보자: '+who
      +(o.id===r.id?' <b>(이 제보)</b>':'')+' · '+esc(o.status)+'</li>';
  }).join('');
  return '<div class="histBox"><h3>이 지점의 출현 이력 '+list.length+'건 (최근순)</h3><ul>'+items+'</ul></div>';
}

// 화면 표시만 바꾼다. 실제 상태값(pending/approved/rejected)은 그대로다. 승인 전에는 지도에 공개하지 않는다.
// 화면 표시 상태(display_state)는 서버가 계산한다. 실제 상태값(pending/approved/rejected)은 그대로다.
var DISPLAY_LABEL={unverified:'자동 공개 · 미검증',auto_stopped:'자동 공개 중지(재검사 불통과)',review:'검토 대기 · 비공개',
  withdrawn:'공개 취소',owner_withdrawn:'제보자 철회 · 비공개',approved:'확인 완료',rejected:'반려 · 비공개',pending:'검토 대기 · 비공개'};
var HOLD_LABEL={auto_public_disabled:'자동 공개 꺼짐',breeding:'번식',protected:'보호종',location_sensitive:'위치 민감종',rare_review:'희귀종·혼동종',name_unconfirmed:'종명 확인',
  species_parse:'종명·개체수 확인',count_anomaly:'개체수',stale_observation:'관찰일',possible_duplicate:'중복 의심',rate_review:'제보량',global_cap:'일일 한도',note_review:'설명 내용'};
// 승인 한 번에 공개 범위까지 정한다. 서버 설정이 켜져 있을 때만 true 로 바뀌어 내려온다.
var DISCLOSURE=false;
DISPLAY_LABEL.staff_limited='위치 제한 공개 · 회원에게 장소 비공개';DISPLAY_LABEL.staff_held='공개 보류 · 아무에게도 보이지 않음';
var CHOICES=[['open','공개'],['limited','위치 제한 공개'],['held','공개 보류']];
if(DISCLOSURE)document.getElementById('disclosedTab').hidden=false;
function choiceLabel(value){var hit=CHOICES.filter(function(c){return c[0]===value;})[0];return hit?hit[1]:value;}
function disclosureHtml(r){
  if(!DISCLOSURE)return '';
  var history=[];try{history=JSON.parse(r.disclosure_history||'[]');}catch(e){}
  return '<fieldset class="disclosure"><legend>공개 범위 (필수)</legend>'
    +'<div class="meta">종, 시기, 장소, 번식 여부를 보고 정합니다. 위치 제한은 종명·날짜·지역만, 보류는 아무것도 보이지 않습니다. 보호종도 여기서 정하면 따로 승인할 필요가 없습니다.</div>'
    +CHOICES.map(function(c){return '<label class="consentRow"><input type="radio" class="f-disclosure" name="disclosure-'+esc(r.id)+'" value="'+c[0]+'"> '+c[1]+'</label>';}).join('')
    +'<label>판단 근거 (위치 제한·보류·보호종 공개·제한 해제는 10자 이상)</label><textarea class="f-ground" maxlength="500"></textarea>'
    +(history.length?'<div class="meta">판단 이력<br>'+history.map(function(h){return esc(String(h.at).slice(0,16).replace('T',' '))+' UTC · '+esc(choiceLabel(h.choice))+' · '+esc(h.by)+(h.ground?' · '+esc(h.ground):'');}).join('<br>')+'</div>':'')
    +'</fieldset>';
}
var OWNER_PREVIOUS={pending:'검토 대기',approved:'승인(복구 시 다시 검토)',rejected:'반려'};
var REJECT_LABEL=[['misidentification','오동정'],['location_error','위치 오류'],['duplicate','중복'],['inappropriate','부적절한 내용'],['sensitive_location','민감 위치'],['other','기타(메모 필수)']];
// 종별 관찰 요약: 같은 종은 1종으로, 개체수는 입력된 단일 종 값만 더한다(미입력·중복·불확실은 더하지 않음).
function sightingsHtml(r){
  var list=[];try{list=JSON.parse(r.sightings_json||'[]');}catch(e){}
  if(!list.length)return '';
  var names={},total=0,counted=false;
  var parts=list.map(function(x){names[x.name]=1;var ok=x.state==='single'&&x.count!=null;if(ok){total+=Number(x.count);counted=true;}
    return esc(x.name)+' '+(x.state!=='single'?'(개체수 확인 필요)':x.count==null?'(개체수 미입력)':esc(x.count)+'개체');});
  return '<br>종별: '+parts.join(' · ')+' — '+Object.keys(names).length+'종'+(counted?', 개체수 '+total+'(입력분)':'');
}
// 종별 동정 확인: 공식 종명 검증(자동)과 실제 개체 동정 확인(관리자)을 나눠 보여 준다.
// 체크는 관리자가 종마다 직접 한다. 승인할 때 함께 저장되고, 승인된 제보는 '동정 확인 저장'으로 저장한다.
function identificationHtml(r){
  var list=r.identification||[];
  if(!list.length)return '';
  return '<div class="identification"><label>종별 동정 확인 (탐조 이슈 ‘확정’ 표시용 · 게시 조건 아님)</label>'+list.map(function(x){
    var state=x.protected?'<span class="badge pending">보호종 · 이슈 비공개</span>'
      :!x.official?''
      :!x.required?'<span class="badge approved">동정 확인 불필요(일반종)</span>'
      :x.verified?'<span class="badge approved">동정 확인됨</span>'
      :'<span class="badge pending">동정 확인 전 · 이슈에는 제보 종명으로 게시</span>';
    var box=x.required&&x.single&&x.sightingId&&x.taxonId
      ?'<label class="idRow"><input type="checkbox" class="f-ident" data-sighting="'+esc(x.sightingId)+'" data-taxon="'+esc(x.taxonId)+'" data-was="'+(x.verified?'1':'0')+'"'+(x.verified?' checked':'')+'> 실제 개체 동정 확인</label>':'';
    return '<div class="idItem"><b>'+esc(x.name)+'</b>'
      +(x.official?'<span class="badge approved">공식 종명</span>':'<span class="badge rejected">공식 종명 아님</span>')
      +state+box+'</div>';
  }).join('')+'</div>';
}
// 바뀐 체크만 보낸다: 새로 체크하면 그 종의 공식 분류, 해제하면 확인 취소(null). 개체수 필드는 보내지 않는다.
function identificationChanges(card){
  return Array.prototype.filter.call(card.querySelectorAll('.f-ident'),function(box){return box.checked!==(box.dataset.was==='1');})
    .map(function(box){return {sighting_id:box.dataset.sighting,taxon_id:box.checked?box.dataset.taxon:null};});
}
function cardHtml(r){
  var linkOptions=approved.filter(function(a){return a.id!==r.id&&!a.spot_key;})
    .map(function(a){return '<option value="'+esc(a.id)+'">'+esc(a.species)+' ('+Number(a.lat).toFixed(4)+', '+Number(a.lon).toFixed(4)+')</option>';}).join('');
  var fixedOptions=FIXED_SPOTS.map(function(f){return '<option value="'+esc(f.key)+'">'+esc(f.label)+'</option>';}).join('');
  return '<div class="card" data-id="'+esc(r.id)+'">'
    +'<h2>'+esc(r.species)+' <span class="badge '+esc(r.status)+'">'+esc(DISPLAY_LABEL[r.display_state||r.status]||r.status)+'</span>'
    +(r.merged_into?' <span class="badge approved">다른 지점에 합침</span>':'')
    +' <span class="badge '+(r.site_id?'approved':'rejected')+'">'
      +(r.site_id?'탐조 지역: '+esc(siteLabel(r.site_id)):'탐조 지역 미연결')+'</span></h2>'
    +'<div class="meta">관찰일 '+esc(r.observed_on)+' · 접수 '+esc(String(r.received_at).slice(0,16).replace('T',' '))+' UTC'
    +locationHtml(r)
    +sightingsHtml(r)
    +(r.species_review_required?'<br><b>공식 국명 확인 필요 · 관리자 검토 대상(원문 유지)</b>: '+(r.unconfirmed_species||[]).map(esc).join(' · '):'')
    +((r.hold_reasons||[]).length?'<br>자동 공개 보류 사유: '+r.hold_reasons.map(function(x){return esc(HOLD_LABEL[x]||x);}).join(', '):'')
    +(r.bird_count?'<br>개체수 '+esc(r.bird_count):'')
    +(r.reporter?'<br>제보자 '+esc(r.reporter):'')
    +(r.note?'<br>설명 '+esc(r.note):'')+'</div>'
    +identificationHtml(r)
    +'<label>출현종 (쉼표 또는 · 로 구분)</label><input class="f-species" value="'+esc(r.species)+'">'
    +'<label>관찰일 (YYYY-MM-DD)</label><input class="f-observed" value="'+esc(r.observed_on)+'">'
    +'<div class="row"><div><label>위도</label><input class="f-lat" value="'+esc(r.lat)+'"></div>'
    +'<div><label>경도</label><input class="f-lon" value="'+esc(r.lon)+'"></div></div>'
    +'<div class="row"><div><label>공개 위도 (민감지는 조정)</label><input class="f-plat" value="'+esc(r.public_lat==null?'':r.public_lat)+'"></div>'
    +'<div><label>공개 경도</label><input class="f-plon" value="'+esc(r.public_lon==null?'':r.public_lon)+'"></div></div>'
    +'<label>관리자 메모 (공개되지 않음)</label><textarea class="f-note">'+esc(r.admin_note||'')+'</textarea>'
    +'<label class="consentRow"><input type="checkbox" class="f-consent"'+(Number(r.name_public)===1?' checked':'')+'> 제보자 이름 공개 동의</label>'
    +siteSelectHtml(r)
    +'<label>기존 지점에 이력 연결 (같은 붉은 점으로 묶을 때만)</label><select class="f-target"><option value="">— 연결하지 않고 자기 점으로 —</option>'
    +'<optgroup label="지도에 고정된 붉은 점">'+fixedOptions+'</optgroup>'
    +(linkOptions?'<optgroup label="승인된 제보 지점">'+linkOptions+'</optgroup>':'')+'</select>'
    +(r.spot_key?'<div class="meta">현재 연결: '+esc(r.spot_key)+'</div>':'')
    +duplicateHint(r)
    +historyHtml(r)
    +(r.owner_withdrawn_at?'':disclosureHtml(r))
    +'<div class="actions">'
    +(r.owner_withdrawn_at?'<span>철회 시각 '+esc(r.owner_withdrawn_at)+' · 철회 전 '+esc(OWNER_PREVIOUS[r.owner_previous_status]||r.owner_previous_status)+'</span> <button type="button" class="merge" data-act="restore-owner-withdrawal">'+(r.owner_previous_status==='rejected'?'반려 상태로 복구':'비공개 복구')+'</button>':
    '<button type="button" class="approve" data-act="approve">'+(DISCLOSURE?'선택한 범위로 승인':r.display_state==='unverified'?'확인 완료(승인)':'승인')+'</button>'
    +(r.display_state==='unverified'?'<button type="button" class="unpublish" data-act="visibility" data-public="0">공개 중지</button>':'')
    +'<select class="f-reason" aria-label="반려 사유"><option value="">반려 사유 선택</option>'
    +REJECT_LABEL.map(function(x){return '<option value="'+x[0]+'">'+x[1]+'</option>';}).join('')+'</select>'
    +'<button type="button" class="reject" data-act="reject">반려</button>'
    +(r.status==='approved'||/^staff_/.test(r.display_state)?'<button type="button" class="unpublish" data-act="unpublish">'+(r.status==='approved'?'공개 취소':'판단 취소(검토 대기로)')+'</button>':'')
    +(r.status==='approved'&&(r.identification||[]).some(function(x){return x.required&&x.single&&x.sightingId&&x.taxonId;})
      ?'<button type="button" class="approve" data-act="identify">동정 확인 저장</button>':'')
    +'<button type="button" class="merge" data-act="link">선택 지점에 연결</button>'
    +(r.spot_key?'<button type="button" class="merge" data-act="unlink">연결 해제</button>':'')
    +(locationHidden(r)
      ?'<button type="button" class="merge" data-act="hide" data-hide="0">위치 공개로 되돌리기</button>'
      :'<button type="button" class="unpublish" data-act="hide" data-hide="1">위치 가리기</button>')
    +'<button type="button" class="merge" data-act="site">탐조 지역 저장</button>'
    +'<button type="button" class="unpublish" data-act="consent">이름 공개 반영</button>')
    +'</div></div>';
}

function render(){
  var list=document.getElementById('list');
  if(!reports.length){list.innerHTML='<div class="empty">해당 상태의 제보가 없습니다.</div>';markerLayer.clearLayers();return;}
  list.innerHTML=reports.map(cardHtml).join('');
  drawMarkers();
}

async function load(){
  document.getElementById('list').innerHTML='<div class="empty">불러오는 중입니다.</div>';
  if(!siteList.length)await loadSiteList();
  try{
    var approvedResponse=await fetch('/admin/api/reports?status=approved',{cache:'no-store'});
    var approvedBody=await approvedResponse.json();
    approved=approvedBody.ok?approvedBody.reports:[];
    var response=await fetch('/admin/api/reports?status='+encodeURIComponent(currentStatus),{cache:'no-store'});
    var body=await response.json();
    if(!body.ok)throw new Error(body.error&&body.error.message||'불러오지 못했습니다.');
    reports=body.reports;
    render();
    // 승인 대기 건수. 승인·반려 뒤에도 load() 가 다시 불리므로 그때마다 새로 센다.
    // 건수 조회가 실패해도 이미 그린 목록은 그대로 둔다(배지만 이전 값 유지).
    var pending=reports;
    if(currentStatus!=='pending'){
      try{
        var pendingBody=await (await fetch('/admin/api/reports?status=pending',{cache:'no-store'})).json();
        pending=pendingBody.ok?pendingBody.reports:null;
      }catch(e){pending=null;}
    }
    if(pending)document.getElementById('pendingCount').textContent=pending.length;
    try{
      var unverifiedBody=currentStatus==='unverified'?{ok:true,reports:reports}:await (await fetch('/admin/api/reports?status=unverified',{cache:'no-store'})).json();
      if(unverifiedBody.ok)document.getElementById('unverifiedCount').textContent=unverifiedBody.reports.length;
    }catch(e){}
  }catch(error){
    document.getElementById('list').innerHTML='<div class="empty">'+esc(error.message)+'</div>';
  }
}

function numberOrNull(value){var text=String(value||'').trim();return text===''?null:Number(text);}

// 무엇이 처리됐는지 이름으로 알린다. 탐조 지역 저장은 어느 탐조지인지까지 적는다.
function doneMessage(act,payload,result){
  if(act==='site'||act==='approve'){
    var picked=String(payload.siteId||'');
    var where=picked?(siteChoiceLabel(picked)||('ID '+picked)):'지정하지 않음(독립 출현 지점)';
    return act==='site'
      ? '탐조 지역을 저장했습니다 — '+where
      : (payload.disclosure?'공개 범위를 정했습니다: '+choiceLabel(payload.disclosure):'승인했습니다')+' · 탐조 지역 '+where;
  }
  var labels={'restore-owner-withdrawal':result&&result.status==='rejected'?'철회 전 반려 상태로 복구했습니다.':'비공개 검토 대기로 복구했습니다.',reject:'반려했습니다.',unpublish:'공개를 취소했습니다.',
    link:'선택한 지점에 연결했습니다.',unlink:'연결을 해제했습니다.',
    consent:'이름 공개 설정을 반영했습니다.',identify:'동정 확인을 저장했습니다. 개체수와 승인 시각은 바뀌지 않습니다.',visibility:'공개를 중지했습니다. 지도에서 내려갑니다.',
    hide:payload.hide?'위치를 가렸습니다. 지도에는 대략 좌표만 표시됩니다.':'위치 가리기를 해제했습니다. 실제 좌표가 공개됩니다.'};
  return labels[act]||('처리했습니다: '+act);
}

var adminMutationAttempts={};
document.getElementById('list').addEventListener('click',async function(event){
  var button=event.target.closest('button[data-act]');
  var card=event.target.closest('.card');
  if(!card)return;
  if(!button){select(card.dataset.id);return;}
  var act=button.dataset.act;
  var payload={action:act,adminNote:card.querySelector('.f-note').value};
  if(act==='restore-owner-withdrawal'){
    if(!payload.adminNote.trim()){toast('관리자 메모에 복구 사유를 적어 주세요.',false);return;}
    var prior=(reports.find(function(r){return r.id===card.dataset.id;})||{}).owner_previous_status;
    if(!window.confirm(prior==='rejected'?'철회 전 반려 상태로 복구할까요?':'비공개 검토 대기로 복구할까요?'))return;
  }
  if(act==='approve'||act==='site'){
    var siteField=card.querySelector('.f-site');
    payload.siteId=siteField?siteField.value.trim():'';
  }
  if(act==='approve'){
    payload.species=card.querySelector('.f-species').value;
    payload.observedOn=card.querySelector('.f-observed').value;
    payload.lat=Number(card.querySelector('.f-lat').value);
    payload.lon=Number(card.querySelector('.f-lon').value);
    payload.publicLat=numberOrNull(card.querySelector('.f-plat').value);
    payload.publicLon=numberOrNull(card.querySelector('.f-plon').value);
    payload.namePublic=card.querySelector('.f-consent').checked;
    if(DISCLOSURE){
      var chosen=card.querySelector('.f-disclosure:checked');
      if(!chosen){toast('공개, 위치 제한 공개, 공개 보류 중 하나를 선택해 주세요.',false);return;}
      payload.disclosure=chosen.value;payload.ground=card.querySelector('.f-ground').value.trim();
    }
  }
  if(act==='approve'||act==='identify'){
    var reviews=identificationChanges(card);
    var shown=reports.find(function(r){return r.id===card.dataset.id;});
    // 종명을 정정하면 종별 기록이 다시 만들어져 기존 동정 확인이 무효가 된다. 정정 저장 뒤 다시 확인한다.
    if(reviews.length&&act==='approve'&&shown&&card.querySelector('.f-species').value!==String(shown.species)){
      toast('종명을 정정할 때는 동정 확인을 함께 저장할 수 없습니다. 승인 후 다시 확인해 주세요.',false);return;}
    if(act==='identify'&&!reviews.length){toast('바뀐 동정 확인이 없습니다.',false);return;}
    if(reviews.length)payload.sightingReviews=reviews;
  }
  if(act==='consent'){
    payload.namePublic=card.querySelector('.f-consent').checked;
  }
  if(act==='reject'){
    payload.reasonCode=card.querySelector('.f-reason').value;
    if(!payload.reasonCode){toast('반려 사유를 선택해 주세요.',false);return;}
  }
  if(act==='visibility')payload.public=false;
  if(act==='hide'){
    payload.hide=button.dataset.hide==='1';
    if(!payload.hide&&!confirm('위치 가리기를 해제하면 실제 관찰 좌표가 공개 지도에 표시됩니다. 계속할까요?'))return;
  }
  if(act==='link'){
    var target=card.querySelector('.f-target');
    payload.spotKey=target?target.value:'';
    if(!payload.spotKey){toast('연결할 지점을 먼저 고르세요.',false);return;}
  }
  var loaded=reports.find(function(r){return r.id===card.dataset.id;});
  var attemptKey=card.dataset.id+':'+act;
  if(loaded&&Object.prototype.hasOwnProperty.call(loaded,'revision')){
    if(!Number.isSafeInteger(loaded.revision)){toast('정본이 준비되지 않았습니다. 관리자에게 확인해 주세요.',false);return;}
    payload.expected_revision=loaded.revision;
    var signature=JSON.stringify(payload);
    var previous=adminMutationAttempts[attemptKey];
    if(!previous||previous.signature!==signature)previous=adminMutationAttempts[attemptKey]={signature:signature,id:crypto.randomUUID()};
    payload.request_id=previous.id;
  }
  button.disabled=true;
  try{
    var response=await fetch('/admin/api/reports/'+encodeURIComponent(card.dataset.id),{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    var body=await response.json();
    if(!body.ok)throw new Error(body.error&&body.error.message||'처리하지 못했습니다.');
    delete adminMutationAttempts[attemptKey];
    toast(doneMessage(act,payload,body),true);
    await load();
  }catch(error){
    toast(error.message,false);
    button.disabled=false;
  }
});

// 탐조 지역 검색. 고른 값(탐조지 ID)은 그대로 두고 보이는 목록만 다시 만든다.
document.getElementById('list').addEventListener('input',function(event){
  var field=event.target;
  if(!field.classList||!field.classList.contains('f-siteq'))return;
  var card=field.closest('.card');
  if(!card)return;
  var select=card.querySelector('select.f-site');
  if(!select)return;
  var report=reports.find(function(x){return x.id===card.dataset.id;});
  if(!report)return;
  select.innerHTML=siteOptionsHtml(report,field.value,select.value);
  refreshSitePick(card);
});

// 목록에서 탐조지를 고르는 즉시 선택 표시를 갱신한다(마우스 클릭·키보드 모두).
document.getElementById('list').addEventListener('change',function(event){
  var select=event.target;
  if(select.tagName!=='SELECT'||!select.classList||!select.classList.contains('f-site'))return;
  var card=select.closest('.card');
  if(card)refreshSitePick(card);
});

document.getElementById('speciesSearchBtn').addEventListener('click',async function(){
  var name=document.getElementById('speciesQuery').value.trim();
  if(!name){toast('종명을 입력하세요.',false);return;}
  document.getElementById('list').innerHTML='<div class="empty">불러오는 중입니다.</div>';
  try{
    var response=await fetch('/admin/api/reports?species='+encodeURIComponent(name),{cache:'no-store'});
    var body=await response.json();
    if(!body.ok)throw new Error((body.error&&body.error.message)||'불러오지 못했습니다.');
    reports=body.reports;
    render();
    toast(name+' 이력 '+reports.length+'건',true);
  }catch(error){ toast(error.message,false); }
});

document.querySelector('nav').addEventListener('click',function(event){
  var button=event.target.closest('button[data-status]');
  if(!button)return;
  currentStatus=button.dataset.status;
  document.querySelectorAll('nav button').forEach(function(b){b.setAttribute('aria-pressed',String(b===button));});
  load();
});

// ---- 통계 탭 ----
// 상태 탭(data-status)·승인 대기 배지·카드 목록과 별개로 동작한다. 이 화면은 읽기만 한다.
var statsView='species', statsRows=[], statsDrill=null;
var STATS_COLS={
  species:[['species','종명',1],['total','제보'],['approved','승인'],['first_observed','최초 관찰일'],['last_observed','최근 관찰일'],['sites','지역 수'],['reporters','제보자 수']],
  sites:[['site_name','탐조지역',1],['total','제보'],['species','종수'],['last_observed','최근 관찰일'],['reporters','제보자 수']],
  reporters:[['reporter','제보자',1],['total','총 제보'],['approved','승인'],['rejected','반려'],['pending','대기'],['species','종수'],['sites','지역 수'],['last_observed','최근 관찰일']],
  monthly:[['month','월'],['total','제보'],['approved','승인'],['species','종수'],['reporters','제보자 수']],
  yearly:[['year','연도'],['total','제보'],['species','종수'],['reporters','제보자 수'],['sites','지역 수']]
};
var STATUS_LABEL={approved:'승인',rejected:'반려',pending:'승인 대기'};

(function(){
  var month=document.getElementById('sfMonth');
  for(var m=1;m<=12;m++){var v=(m<10?'0':'')+m;month.insertAdjacentHTML('beforeend','<option value="'+v+'">'+m+'월</option>');}
})();

// 카드 목록(main)·출현종 통계·이용 통계 중 하나만 보인다. name: null | 'stats' | 'usage'
function showSection(name){
  document.querySelector('main').style.display=name?'none':'';
  document.getElementById('stats').style.display=name==='stats'?'block':'none';
  document.getElementById('usage').style.display=name==='usage'?'block':'none';
  document.getElementById('statsTab').setAttribute('aria-pressed',String(name==='stats'));
  document.getElementById('usageTab').setAttribute('aria-pressed',String(name==='usage'));
  if(name){document.querySelectorAll('nav button[data-status]').forEach(function(b){b.setAttribute('aria-pressed','false');});}
  else map.invalidateSize();
}
function showStats(on){showSection(on?'stats':null);}

function fillSiteFilter(){
  var select=document.getElementById('sfSite');
  if(select.dataset.count===String(siteList.length))return;
  select.dataset.count=String(siteList.length);
  var html='<option value="">전체</option><option value="__none__">미연결 지역</option>';
  siteList.slice().sort(function(a,b){return a.name.localeCompare(b.name,'ko');}).forEach(function(s){
    html+='<option value="'+esc(s.id)+'">'+esc(siteLabel(s.id))+'</option>';
  });
  select.innerHTML=html;
}

function statsQuery(view,drill){
  var p=new URLSearchParams();p.set('view',view);
  var fields={species:'sfSpecies',reporter:'sfReporter',status:'sfStatus',from:'sfFrom',to:'sfTo',year:'sfYear',month:'sfMonth'};
  Object.keys(fields).forEach(function(k){var v=document.getElementById(fields[k]).value;if(k!=='reporter')v=v.trim();if(v)p.set(k,v);});
  var site=document.getElementById('sfSite').value;
  if(site==='__none__')p.set('noSite','1');else if(site)p.set('siteId',site);
  if(drill&&(drill.noReporter||drill.reporter!=null)){
    p.delete('noReporter');p.delete('reporter');p.delete('reporterKey');
  }
  Object.keys(drill||{}).forEach(function(k){
    if(k==='noSite'||k==='siteId'){p.delete('noSite');p.delete('siteId');}
    p.set(k,drill[k]);
  });
  return '/admin/api/stats?'+p.toString();
}

function kstTime(iso){return new Date(Date.parse(iso)+9*3600*1000).toISOString().slice(0,16).replace('T',' ');}

function statsName(view,r){
  if(view==='sites')return r.site_id==null?'미연결 지역':(r.site_name||('ID '+r.site_id));
  // 앞뒤 공백만 다른 이름은 합치지 않으므로, 화면에서도 구분되게 따옴표로 보여 준다.
  if(view==='reporters')return r.reporter==null?'(이름 미입력)':r.reporter!==r.reporter.trim()?'"'+r.reporter+'" (앞뒤 공백 포함)':r.reporter;
  return r.species+(r.unclassified?' (분류 미확인 · 종수 제외)':'');
}

function drillFor(view,r){
  if(view==='species')return {species:r.species};
  if(view==='sites')return r.site_id==null?{noSite:'1'}:{siteId:r.site_id};
  return r.reporter==null?{noReporter:'1'}:{reporter:r.reporter,reporterKey:r.reporter_key};
}

function renderCards(s,basis){
  var cards=[['총 제보',s.total],['승인',s.approved],['반려',s.rejected],['승인 대기',s.pending],
    ['등록 종수 ('+basis+')',s.species],['관찰 개체수 ('+basis+')',s.individuals==null?0:s.individuals,'신규 구조화 제보 '+(s.counted_reports||0)+'건의 입력분만'],['참여 제보자 수',s.reporters,'이름 미입력 '+s.anonymous_reports+'건 별도'],['최근 30일 접수',s.recent30,'KST 기준']];
  document.getElementById('statsCards').innerHTML=cards.map(function(c){
    return '<div class="scard"><span>'+esc(c[0])+'</span><b>'+esc(c[1])+'</b>'+(c[2]?'<span>'+esc(c[2])+'</span>':'')+'</div>';
  }).join('');
}

function renderTable(body){
  var cols=STATS_COLS[statsView];
  var basis=body.filters.status?'상태 필터: '+STATUS_LABEL[body.filters.status]:'생태 통계: 승인 제보 기준';
  var tabs=[['species','종별'],['sites','지역별'],['reporters','제보자별'],['monthly','월별'],['yearly','연도별']].map(function(t){
    return '<button type="button" data-view="'+t[0]+'" aria-pressed="'+(t[0]===statsView)+'">'+t[1]+'</button>';
  }).join('');
  var note='<div class="snote">'+esc(basis)+' · 날짜는 관찰일(observed_on) 기준'
    +(statsView==='sites'?' · 지역 통계는 관리자 연결 탐조지역 기준':'')
    +(statsView==='reporters'?(body.filters.status?' · 모든 수치는 선택한 상태 기준':' · 총/승인/반려/대기는 전체 제보, 종수·지역 수는 승인 제보 기준')+'. 이름은 입력값 그대로 묶음':'')+'</div>';
  var head='<tr>'+cols.map(function(c){return '<th>'+esc(c[1])+'</th>';}).join('')+'</tr>';
  var rows=body.rows.map(function(r,i){
    return '<tr>'+cols.map(function(c){
      if(c[2])return '<td><button type="button" class="linkbtn" data-row="'+i+'">'+esc(statsName(statsView,r))+'</button></td>';
      var v=r[c[0]];return '<td'+(typeof v==='number'?' class="n"':'')+'>'+esc(v==null?'':v)+'</td>';
    }).join('')+'</tr>';
  }).join('');
  document.getElementById('statsBody').innerHTML='<div class="stabs">'+tabs+'</div>'+note
    +'<div class="swrap"><table class="stable"><thead>'+head+'</thead><tbody>'
    +(rows||'<tr><td colspan="'+cols.length+'">해당 조건의 자료가 없습니다.</td></tr>')+'</tbody></table></div>';
}

function renderDetail(body,title){
  var rows=body.rows.map(function(r){
    return '<tr><td>'+esc(r.observed_on)+'</td><td>'+esc(r.species)+'</td>'
      +'<td><span class="badge '+esc(r.status)+'">'+esc(STATUS_LABEL[r.status]||r.status)+'</span></td>'
      +'<td>'+esc(r.site_id==null?'미연결 지역':(r.site_name||('ID '+r.site_id)))+'</td>'
      +'<td>'+esc(r.reporter==null?'(이름 미입력)':r.reporter)+'</td><td>'+esc(kstTime(r.received_at))+'</td>'
      +'<td><button type="button" class="linkbtn" data-card="'+esc(r.id)+'" data-rstatus="'+esc(r.status)+'">카드 열기</button></td></tr>';
  }).join('');
  document.getElementById('statsBody').innerHTML='<button type="button" class="sback" id="statsBack">← 통계로</button>'
    +'<div class="snote"><b>'+esc(title)+'</b> — '+body.rows.length+'건 ('+(body.filters.status?STATUS_LABEL[body.filters.status]:'모든 상태')+', 관찰일 최신순)'
    +(body.truncated?' · 최근 '+body.rows.length+'건까지만 표시':'')+'</div>'
    +'<div class="swrap"><table class="stable"><thead><tr><th>관찰일</th><th>종명</th><th>상태</th><th>탐조지역</th><th>제보자</th><th>접수(KST)</th><th></th></tr></thead><tbody>'
    +(rows||'<tr><td colspan="7">해당 조건의 제보가 없습니다.</td></tr>')+'</tbody></table></div>';
}

async function loadStats(){
  document.getElementById('statsBody').innerHTML='<div class="empty">불러오는 중입니다.</div>';
  try{
    var response=await fetch(statsQuery(statsDrill?'list':statsView,statsDrill&&statsDrill.filter),{cache:'no-store'});
    var body=await response.json();
    if(!body.ok)throw new Error(body.error&&body.error.message||'통계를 불러오지 못했습니다.');
    renderCards(body.summary,body.filters.status?STATUS_LABEL[body.filters.status]:'승인');
    if(statsDrill)renderDetail(body,statsDrill.title);else{statsRows=body.rows;renderTable(body);}
  }catch(error){
    document.getElementById('statsBody').innerHTML='<div class="empty">'+esc(error.message)+'</div>';
  }
}

document.getElementById('statsTab').addEventListener('click',async function(){
  showStats(true);
  if(!siteList.length)await loadSiteList();
  fillSiteFilter();
  loadStats();
});
// 다른 탭·종별 이력 검색을 누르면 통계 화면을 닫고 원래 목록으로 돌아간다(그쪽 처리는 기존 핸들러가 한다).
document.querySelector('nav').addEventListener('click',function(event){
  var button=event.target.closest('button');
  if(button&&button.id!=='statsTab'&&button.id!=='usageTab')showStats(false);
});
document.getElementById('statsForm').addEventListener('submit',function(event){event.preventDefault();statsDrill=null;loadStats();});
document.getElementById('statsReset').addEventListener('click',function(){document.getElementById('statsForm').reset();statsDrill=null;loadStats();});
document.getElementById('statsBody').addEventListener('click',async function(event){
  var tab=event.target.closest('button[data-view]');
  if(tab){statsView=tab.dataset.view;loadStats();return;}
  var row=event.target.closest('button[data-row]');
  if(row){var r=statsRows[Number(row.dataset.row)];statsDrill={filter:drillFor(statsView,r),title:statsName(statsView,r)};loadStats();return;}
  if(event.target.closest('#statsBack')){statsDrill=null;loadStats();return;}
  var card=event.target.closest('button[data-card]');
  if(card){
    // 기존 상태 탭으로 돌아가 그 제보 카드를 연다.
    showStats(false);
    currentStatus=card.dataset.rstatus;
    document.querySelectorAll('nav button[data-status]').forEach(function(b){b.setAttribute('aria-pressed',String(b.dataset.status===currentStatus));});
    await load();
    select(card.dataset.card);
  }
});

// ---- 이용 통계 탭 (birdmap-events 일별 합계 + 실제 제보 수). 읽기만 한다. ----
var USAGE_LABEL={report_button_click:'출현종 제보하기 버튼',recent_report_click:'최근 출현 제보 카드',
  birdsite_popup_open:'탐조지 팝업(상세) 열기',report_spot_popup_open:'제보 지점 팝업 열기',weekly_panel_open:'이번주 어디 갈까 열기',
  weekly_recommendation_click:'추천 탐조지 클릭',notice_panel_open:'탐조 이슈 패널 열기',search_use:'검색',
  external_link_click:'외부 링크(지도·Windy·eBird 등)',route_toggle:'루트 보기'};

function usageRate(v){return v==null?'—':v+'%';}

function renderUsage(body){
  var cards=document.getElementById('usageCards'),out=document.getElementById('usageBody');
  if(!body.configured){
    cards.innerHTML='';
    out.innerHTML='<div class="empty">이용 통계 DB(birdmap-events)가 아직 연결되지 않았습니다. 방문 수는 Cloudflare Web Analytics 대시보드에서 봅니다.</div>';
    return;
  }
  var s=body.summary;
  cards.innerHTML=[['최근 7일 기능 클릭',s.clicks7],['최근 30일 기능 클릭',s.clicks30],
    ['제보하기 클릭 7일 / 30일',s.reportClicks7+' / '+s.reportClicks30],['실제 제보 제출 7일 / 30일',s.submitted7+' / '+s.submitted30],
    ['클릭 대비 제출 7일 / 30일',usageRate(s.submitRate7)+' / '+usageRate(s.submitRate30)]
  ].map(function(c){return '<div class="scard"><span>'+esc(c[0])+'</span><b>'+esc(c[1])+'</b></div>';}).join('');
  var events=body.events.map(function(e){
    return '<tr><td>'+esc(USAGE_LABEL[e.event]||e.event)+'</td><td class="n">'+esc(e.d7)+'</td><td class="n">'+esc(e.d30)+'</td></tr>';
  }).join('');
  var sites=body.sites.map(function(r){
    return '<tr><td>'+esc(r.site_name||('ID '+r.site_id))+'</td><td class="n">'+esc(r.site_id)+'</td><td class="n">'+esc(r.d7)+'</td><td class="n">'+esc(r.d30)+'</td>'
      +'<td class="n">'+esc(r.mobile)+'</td><td class="n">'+esc(r.desktop)+'</td><td class="n">'+esc(r.tablet)+'</td><td class="n">'+esc(r.other)+'</td></tr>';
  }).join('');
  out.innerHTML='<div class="snote">수집 시작 '+esc(body.trackingSince||'—')+' · 7일은 '+esc(body.window.day7)+'부터, 30일은 '+esc(body.window.day30)+'부터(KST). '
      +'제출 수는 제보 DB의 실제 접수 건수(수집 시작 이후만). 방문 수는 Cloudflare Web Analytics 대시보드에서 봅니다.</div>'
    +'<h3 class="snote"><b>기능별</b></h3><div class="swrap"><table class="stable usage-table usage-table-features"><thead><tr><th>기능</th><th class="n">7일</th><th class="n">30일</th></tr></thead><tbody>'
    +(events||'<tr><td colspan="3">아직 기록이 없습니다.</td></tr>')+'</tbody></table></div>'
    +'<h3 class="snote"><b>탐조지별</b> — 탐조지 팝업(상세) 열기 기준, 기기 구분은 30일 합계</h3>'
    +'<div class="swrap"><table class="stable usage-table"><thead><tr><th>탐조지</th><th class="n">ID</th><th class="n">7일</th><th class="n">30일</th><th class="n">모바일</th><th class="n">PC</th><th class="n">태블릿</th><th class="n">기타</th></tr></thead><tbody>'
    +(sites||'<tr><td colspan="8">아직 기록이 없습니다.</td></tr>')+'</tbody></table></div>';
}

document.getElementById('usageTab').addEventListener('click',async function(){
  showSection('usage');
  document.getElementById('usageBody').innerHTML='<div class="empty">불러오는 중입니다.</div>';
  try{
    var body=await (await fetch('/admin/api/usage',{cache:'no-store'})).json();
    if(!body.ok)throw new Error(body.error&&body.error.message||'이용 통계를 불러오지 못했습니다.');
    renderUsage(body);
  }catch(error){
    document.getElementById('usageBody').innerHTML='<div class="empty">'+esc(error.message)+'</div>';
  }
});


// Administrator-only identity review. No candidate performs a write automatically.
async function identityRequest(path,body){var r=await fetch('/admin/api/reporter-identities'+path,{method:body?'POST':'GET',cache:'no-store',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});var d=await r.json();if(!r.ok||!d.ok)throw Error(d.error&&d.error.message||'동일인 정보를 확인할 수 없습니다.');return d;}
async function loadIdentityReview(){var out=document.getElementById('identityReviewRows');out.textContent='불러오는 중입니다.';try{var groupData=await identityRequest(''),candidateData;try{candidateData=await identityRequest('/candidates');}catch(e){candidateData={candidates:[],error:e.message};}out.textContent='';var msg=document.createElement('p');msg.textContent='후보는 동일인 확정이 아닙니다. 원문·본인 확인 후 제보 ID만 선택하세요. 기존 그룹에 새 제보를 연결할 때는 아래 추가 기능을 사용하세요. 기존 그룹 ID와 구성원은 유지됩니다.';out.appendChild(msg);var select=document.getElementById('identityAppendGroup');select.textContent='';(groupData.groups||[]).filter(function(g){return g.active;}).forEach(function(g){var o=document.createElement('option');o.value=g.id;o.textContent='그룹 '+g.id.slice(0,8)+'… · 대표 제보 '+g.representative_id;select.appendChild(o);});if(candidateData.error){var warn=document.createElement('p');warn.textContent=candidateData.error;out.appendChild(warn);}
function entry(text,ids,groupId,conflict){var box=document.createElement('div');box.className='card';var label=document.createElement('p');label.textContent=text;box.appendChild(label);if(ids){var fill=document.createElement('button');fill.type='button';fill.textContent='검토할 ID 채우기';fill.disabled=!!conflict;fill.onclick=function(){document.getElementById('identityIds').value=ids.join('\\n');document.getElementById('identityConfirmed').checked=false;};box.appendChild(fill);}if(groupId){var revoke=document.createElement('button');revoke.type='button';revoke.textContent='이 그룹 확인 해제';revoke.onclick=async function(){try{var reason=document.getElementById('identityReason').value;if(!reason.trim())throw Error('해제 근거를 입력하세요.');if(!window.confirm('확인 그룹을 해제할까요? 기존 제보 원문은 보존됩니다.'))return;await identityRequest('',{action:'revoke',groupId:groupId,reason:reason});await loadIdentityReview();}catch(e){document.getElementById('identityMessage').textContent=e.message;}};box.appendChild(revoke);}out.appendChild(box);}
(groupData.groups||[]).forEach(function(g){entry((g.active?'확인 그룹 ':'해제 이력 ')+g.id+' · '+g.evidence+' · '+g.created_at,JSON.parse(g.report_ids),g.active?g.id:null,false);});
candidateData.candidates.forEach(function(c){
entry((c.conflict?'충돌: 여러 그룹 — 연결 금지 · ':'검토 후보 · ')+c.reason+' · '+c.reports.map(function(r){return r.id+' / '+r.reporter+' / '+r.status+' / '+(r.namePublic?'이름 공개 동의':'이름 비공개');}).join(' | ')+(c.groupIds.length?' · 기존 그룹 '+c.groupIds.join(', '):''),c.reportIds,null,c.conflict);
if(!c.conflict&&c.groupIds.length===1){
 var group=(groupData.groups||[]).find(function(g){return g.active&&g.id===c.groupIds[0];});
 if(group){var old=JSON.parse(group.report_ids),fresh=c.reportIds.filter(function(id){return old.indexOf(id)<0;});
  if(fresh.length){var button=document.createElement('button');button.type='button';button.textContent='이 그룹에 신규 ID 추가 준비';
   button.onclick=function(){document.getElementById('identityAppendGroup').value=group.id;
    var field=document.getElementById('identityAppendIds');field.value=fresh.join('\\n');
    document.getElementById('identityAppendConfirmed').checked=false;
    document.getElementById('identityAppendMessage').textContent='추가할 제보 '+fresh.length+'건을 입력했습니다. 동일인인지 확인하세요.';
    field.scrollIntoView({block:'center',behavior:'smooth'});field.focus({preventScroll:true});};
   out.lastElementChild.appendChild(button);
  }
 }
}
});var history=document.createElement('p');history.textContent='최근 확인·해제 이벤트 '+(groupData.events||[]).length+'건 (기존 이력 보존)';out.appendChild(history);
}catch(e){out.textContent=e.message;}}
document.getElementById('identityLoad').onclick=loadIdentityReview;
document.getElementById('identityConfirm').onclick=async function(){var message=document.getElementById('identityMessage');try{if(!document.getElementById('identityConfirmed').checked)throw Error('관리자 동일인 확인이 필요합니다.');var ids=document.getElementById('identityIds').value.split(/[\\s,]+/).filter(Boolean);await identityRequest('',{action:'confirm',reportIds:ids,reason:document.getElementById('identityReason').value,confirmedSamePerson:true});document.getElementById('identityConfirmed').checked=false;message.textContent='확인 기록을 저장했습니다.';await loadIdentityReview();}catch(e){message.textContent=e.message;}};

document.getElementById('identityAppendAction').onclick=async function(){
 var message=document.getElementById('identityAppendMessage');
 try{
  if(!document.getElementById('identityAppendConfirmed').checked)throw Error('추가할 신규 제보의 동일인 확인이 필요합니다.');
  var groupId=document.getElementById('identityAppendGroup').value;
  var ids=document.getElementById('identityAppendIds').value.split(/[\\s,]+/).filter(Boolean);
  var reason=document.getElementById('identityAppendReason').value.trim();
  if(!groupId||!ids.length)throw Error('기존 그룹과 추가할 제보 ID를 입력하세요.');
  if(!reason)throw Error('동일인 확인 근거를 입력하세요.');
  if(!window.confirm('기존 그룹 '+groupId.slice(0,8)+'…에 신규 제보 '+ids.length+'건을 연결할까요?'))return;
  var result=await identityRequest('',{action:'append',groupId:groupId,reportIds:ids,reason:reason,confirmedSamePerson:true});
  document.getElementById('identityAppendConfirmed').checked=false;
  document.getElementById('identityAppendIds').value='';
  message.textContent='추가 완료: '+result.added+'건. 기존 동일인 그룹 '+result.total+'건, ID는 유지됩니다.';
  await loadIdentityReview();
 }catch(e){message.textContent=e.message;}
};

load();
</script>
</body>
</html>`;

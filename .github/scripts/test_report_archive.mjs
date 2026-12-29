import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const html=readFileSync(new URL('../../index.html',import.meta.url),'utf8');
function source(name){const start=html.indexOf('function '+name+'(');assert.ok(start>=0,name);const stop=html.indexOf('\nfunction ',start+1),candidate=html.slice(start,stop<0?undefined:stop),end=candidate.indexOf('\n}');return end<0?candidate:candidate.slice(0,end+2);}
const anchor={contract:'publication-v1',epoch:'a'.repeat(32),revision:'1',projection:'nonbreeding-location-v2-autopublic-v1'};
const row=(id,extra={})=>({id,species:['까치'],date:'2020-01-01',locationHidden:false,target:{kind:'spot',spotId:id},...extra});
function page(reports,total=reports.length,offset=0,publication=anchor){return {ok:true,reports,total,offset,limit:20,hasMore:offset+reports.length<total,publication};}
function fixture(){
  let c;
  class Node{
    constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.dataset={};this.style={};this.attributes={};this.isConnected=true;this.value='';this.scrollTop=0;this.classList={add(){}};}
    set textContent(x){this.text=String(x);this.children.forEach(n=>n.isConnected=false);this.children=[];}
    get textContent(){return (this.text||'')+this.children.map(x=>x.textContent).join('');}
    appendChild(n){this.children.push(n);n.parent=this;return n;}
    insertBefore(n,before){const i=before?this.children.indexOf(before):-1;if(i<0)return this.appendChild(n);this.children.splice(i,0,n);n.parent=this;return n;}
    remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);this.isConnected=false;}
    setAttribute(k,v){this.attributes[k]=v;}
    focus(){c.document.activeElement=this;}
    contains(node){return this===node||this.children.some(child=>child.contains(node));}
    querySelectorAll(){return this.controls||this.children.filter(n=>n.tagName==='BUTTON'&&!n.disabled);}
  }
  const nodes=Object.fromEntries(['reportArchiveModal','reportArchiveContent','reportArchiveSearch','reportArchiveMeta','reportArchivePeriod','reportArchiveRegion'].map(id=>[id,new Node()]));
  const owner=new Node('button'),classes=new Set(),calls=[],timers=new Map(),routes=[];let timer=0;
  c={Number,Set,Array,Promise,encodeURIComponent,REPORT_ARCHIVE_PAGE:20,reportArchiveData:null,reportArchivePublication:null,reportArchiveRequest:0,reportArchiveTimer:0,
    reportArchiveState:'idle',reportArchiveQuery:'',reportArchiveReturnFocus:null,reportArchiveMessage:'',reportArchiveFilters:{from:'',to:'',region:''},kstDateText:()=> '2026-12-29',kstDateTextBefore:days=>{const d=new Date('2026-12-29T00:00:00Z');d.setUTCDate(d.getUTCDate()-days);return d.toISOString().slice(0,10);},reportSearchIndex:[],reporterStatsWitnesses:new WeakMap(),reportPublicSpots:{},permission:true,
    document:{activeElement:owner,getElementById:id=>nodes[id],createElement:tag=>new Node(tag),body:{classList:{add:x=>classes.add(x),remove:x=>classes.delete(x)}}},
    publicationSame:(a,b)=>!!a&&!!b&&a.epoch===b.epoch&&a.revision===b.revision,
    publicationDataAllowed:b=>c.permission&&c.publicationSame(b.publication,anchor),publicationRouteCheck:fn=>Promise.resolve(fn()),openReportEntry:(...args)=>routes.push(args),
    publicationFetch:path=>new Promise((resolve,reject)=>calls.push({path,resolve,reject})),
    clearTimeout:id=>timers.delete(id),setTimeout:fn=>{timers.set(++timer,fn);return timer;},
  };
  vm.createContext(c);vm.runInContext(['reporterStatsNameAllowed','reporterStatsContextAllowed','reporterStatsElement','readReportArchiveFilters','resetReportArchiveFilters','reportArchiveFilterQuery','reportArchiveFilterEcho','reportArchiveCurrent','reportArchivePayload','clearReportArchive','loadReportArchive','searchReportArchive','resetReportArchiveSearch','renderReportArchive','openReportArchive','closeReportArchive','reportArchiveKeydown','openReportArchiveEntry'].map(source).join('\n'),c);
  const flush=()=>new Promise(r=>setImmediate(r));
  return {c,nodes,calls,classes,owner,routes,Node,flush,timers};
}
test('modal fetches all-time page and appends exactly 20 without changing recent limits',async()=>{
  const f=fixture();f.c.openReportArchive();assert.equal(f.nodes.reportArchiveModal.style.display,'flex');assert.equal(f.c.document.activeElement,f.nodes.reportArchiveSearch);assert.match(f.nodes.reportArchiveMeta.textContent,/불러오는/);
  f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await f.flush();
  assert.equal(f.c.reportArchiveData.reports.length,20);assert.match(f.nodes.reportArchiveMeta.textContent,/21건/);
  const p=f.c.loadReportArchive(true);assert.match(f.calls[1].path,/offset=20/);f.calls[1].resolve(page([row('r20')],21,20));assert.equal(await p,true);assert.equal(f.c.reportArchiveData.reports.length,21);
  assert.match(html,/var RECENT_REPORT_LIMIT=15;/);assert.match(html,/var RECENT_REPORT_DAYS=60;/);
});
test('search covers the server query and late A never overwrites B',async()=>{
  const f=fixture();f.c.openReportArchive();f.nodes.reportArchiveSearch.value='참새';f.c.searchReportArchive(false);
  assert.equal(new URL('https://test'+f.calls[1].path).searchParams.get('q'),'참새');
  f.calls[1].resolve(page([row('B',{species:['참새']})]));await f.flush();f.calls[0].resolve(page([row('A')]));await f.flush();
  assert.equal(f.c.reportArchiveData.reports[0].id,'B');assert.ok(!f.nodes.reportArchiveContent.textContent.includes('까치'));
});
test('input debounce cancels in-flight query immediately and reset requests page zero',async()=>{
  const f=fixture();f.c.openReportArchive();f.nodes.reportArchiveSearch.value='이전검색';f.c.searchReportArchive(true);
  f.calls[0].resolve(page([row('old')]));await f.flush();assert.equal(f.c.reportArchiveData,null);
  f.c.resetReportArchiveSearch();assert.equal(f.timers.size,0);assert.equal(f.nodes.reportArchiveSearch.value,'');assert.match(f.calls[1].path,/offset=0&q=$/);
  f.calls[1].resolve(page([]));await f.flush();assert.match(f.nodes.reportArchiveContent.textContent,/공개 제보가 없습니다/);
});
test('close and ESC clear pending references, preserve other modal scroll lock, and restore focus',async()=>{
  const f=fixture();f.classes.add('monthTideOpen');f.c.openReportArchive();let stopped=false;
  f.c.reportArchiveKeydown({key:'Escape',preventDefault(){},stopPropagation(){stopped=true;}});
  assert.equal(stopped,true);assert.equal(f.nodes.reportArchiveModal.style.display,'none');assert.equal(f.c.document.activeElement,f.owner);assert.ok(f.classes.has('monthTideOpen'));assert.ok(!f.classes.has('reportArchiveOpen'));
  f.calls[0].resolve(page([row('late')]));await f.flush();assert.equal(f.c.reportArchiveData,null);assert.equal(f.nodes.reportArchiveContent.textContent,'');
});
test('Tab cycles within modal in both directions',()=>{
  const f=fixture(),first=new f.Node('button'),last=new f.Node('button');f.nodes.reportArchiveModal.controls=[first,last];let count=0;
  first.focus();f.c.reportArchiveKeydown({key:'Tab',shiftKey:true,preventDefault(){count++;}});assert.equal(f.c.document.activeElement,last);
  f.c.reportArchiveKeydown({key:'Tab',shiftKey:false,preventDefault(){count++;}});assert.equal(f.c.document.activeElement,first);assert.equal(count,2);
});
test('empty/error/retry has feedback and never exposes transport errors',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].reject(new Error('private transport sentinel'));await f.flush();assert.equal(f.c.reportArchiveState,'failed');assert.match(f.nodes.reportArchiveContent.textContent,/다시 시도/);assert.ok(!f.nodes.reportArchiveContent.textContent.includes('sentinel'));
  f.nodes.reportArchiveSearch.value='없는종';f.c.searchReportArchive(false);f.calls[1].resolve(page([]));await f.flush();assert.match(f.nodes.reportArchiveContent.textContent,/검색 결과가 없습니다/);
});
test('publication barrier discards loaded and pending pages synchronously',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await f.flush();
  const p=f.c.loadReportArchive(true);f.c.clearReportArchive();assert.equal(f.c.reportArchiveData,null);assert.equal(f.c.reportArchivePublication,null);assert.ok(!f.nodes.reportArchiveContent.textContent.includes('까치'));
  f.calls[1].resolve(page([row('late')],21,20));assert.equal(await p,false);assert.equal(f.c.reportArchiveData,null);
  assert.match(source('publicationInvalidate'),/clearReportArchive\(\)/);
});
test('page from a different revision is never appended',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await f.flush();
  const p=f.c.loadReportArchive(true);f.calls[1].resolve(page([row('late')],21,20,{...anchor,revision:'2'}));assert.equal(await p,false);assert.equal(f.c.reportArchiveData.reports.length,20);
});
test('hidden rows ignore hostile location fields, render no map controls and cannot navigate',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('private',{locationHidden:true,siteName:'secret-site',region:'secret-region',lat:37})]));await f.flush();
  assert.equal(f.c.reportArchiveData.reports[0].target,undefined);assert.ok(!f.nodes.reportArchiveContent.textContent.includes('secret'));assert.match(f.nodes.reportArchiveContent.textContent,/위치 비공개/);
  await f.c.openReportArchiveEntry('private');assert.equal(f.routes.length,0);
  const item=f.nodes.reportArchiveContent.children[0];assert.equal(item.children[0].tagName,'DIV');
});
test('current row reuses original approved marker entry only after fresh route gate',async()=>{
  const f=fixture(),entry={kind:'spot',spotId:'public',date:'2020-01-01',lat:37,lon:127};f.c.reportSearchIndex=[entry];f.c.reporterStatsWitnesses.set(entry,'public');f.c.reportPublicSpots.public={};
  f.c.openReportArchive();f.calls[0].resolve(page([row('public')]));await f.flush();assert.equal(await f.c.openReportArchiveEntry('public'),true);assert.equal(f.routes[0][0],entry);assert.equal(f.routes[0][1],true);
});
test('permission withdrawal during route check never moves or reopens old marker',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('public')]));await f.flush();
  f.c.publicationRouteCheck=fn=>{f.c.clearReportArchive();return Promise.resolve(fn());};assert.equal(await f.c.openReportArchiveEntry('public'),false);assert.equal(f.routes.length,0);
});
test('invalid payload and duplicate page cannot restore or append data',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('bad')],22));await f.flush();assert.equal(f.c.reportArchiveData,null);assert.equal(f.c.reportArchiveState,'failed');
  const p=f.c.loadReportArchive(false);f.calls[1].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await p;
  const more=f.c.loadReportArchive(true);f.calls[2].resolve(page([row('r0')],21,20));assert.equal(await more,false);assert.equal(f.c.reportArchiveData,null);
});

test('more preserves scroller, query, existing nodes and focused button during loading and append',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),41));await f.flush();
  const content=f.nodes.reportArchiveContent,first=content.children[0],more=content.children.at(-1);
  content.scrollTop=720;more.focus();const p=f.c.loadReportArchive(true);
  assert.equal(content.children[0],first);assert.equal(content.children.at(-1),more);assert.equal(f.c.document.activeElement,more);assert.equal(content.scrollTop,720);assert.equal(more.attributes['aria-disabled'],'true');assert.notEqual(more.disabled,true);
  assert.equal(await f.c.loadReportArchive(true),false);assert.equal(f.calls.length,2);
  f.calls[1].resolve(page(Array.from({length:20},(_,i)=>row('r'+(i+20))),41,20));assert.equal(await p,true);
  assert.equal(content.children[0],first);assert.equal(content.children.at(-1),more);assert.equal(f.c.document.activeElement,more);assert.equal(content.scrollTop,720);assert.equal(more.attributes['aria-disabled'],'false');
  const final=f.c.loadReportArchive(true);f.calls[2].resolve(page([row('last',{locationHidden:true})],41,40));await final;
  assert.equal(content.children.at(-1),more);assert.equal(more.textContent,'모두 불러왔습니다.');assert.equal(more.attributes['aria-disabled'],'true');assert.equal(f.c.document.activeElement,more);assert.equal(content.scrollTop,720);
  assert.equal(await f.c.loadReportArchive(true),false);assert.equal(f.calls.length,3);
});
test('new search supersedes a pending appended page without changing its query',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await f.flush();
  const pending=f.c.loadReportArchive(true);f.nodes.reportArchiveSearch.value='새검색';f.c.searchReportArchive(false);
  f.calls[2].resolve(page([row('new')]));await f.flush();f.calls[1].resolve(page([row('old')],21,20));assert.equal(await pending,false);
  assert.equal(f.c.reportArchiveQuery,'새검색');assert.equal(f.nodes.reportArchiveSearch.value,'새검색');assert.equal(f.c.reportArchiveData.reports[0].id,'new');
});
test('permission barrier clears incremental DOM/cache and keeps keyboard inside visible dialog',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page(Array.from({length:20},(_,i)=>row('r'+i)),21));await f.flush();
  const content=f.nodes.reportArchiveContent;content.children.at(-1).focus();assert.ok(content._reportArchiveView);
  f.c.clearReportArchive();assert.equal(content._reportArchiveView,null);assert.ok(!content.textContent.includes('까치'));assert.equal(f.c.document.activeElement,f.nodes.reportArchiveSearch);
});
test('closed modal has no retained incremental cache or rows',async()=>{
  const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('private')]));await f.flush();f.c.closeReportArchive();
  assert.equal(f.nodes.reportArchiveContent._reportArchiveView,null);assert.equal(f.nodes.reportArchiveContent.children.length,0);assert.equal(f.c.document.activeElement,f.owner);
});

test('archive reporter uses verified history id without nesting map control',async()=>{const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('public-id',{reporter:'공개회원'})]));await f.flush();const item=f.nodes.reportArchiveContent.children[0],link=item.children[1].children[1];assert.equal(link.tagName,'BUTTON');assert.equal(link.dataset.reporter,'공개회원');assert.equal(link.dataset.reporterSource,'history');assert.equal(link.dataset.reporterReport,'public-id');assert.notEqual(item.children[0],link);});
test('anonymous archive name stays plain text',async()=>{const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('anonymous')]));await f.flush();const link=f.nodes.reportArchiveContent.children[0].children[1].children[1];assert.equal(link.tagName,'SPAN');assert.equal(link.className,undefined);assert.equal(link.textContent,'익명 제보');});

test('unverified archive reporter has no statistics link',async()=>{const f=fixture();f.c.openReportArchive();f.calls[0].resolve(page([row('unverified',{reporter:'미검증이름',verified:false})]));await f.flush();const link=f.nodes.reportArchiveContent.children[0].children[1].children[1];assert.equal(link.tagName,'SPAN');assert.equal(link.className,undefined);});

test('three synthetic linked aliases retain their own verified history witnesses',async()=>{const f=fixture(),aliases=['행복합니다','행복합니다김○○','행복합니다 김○○'];f.c.openReportArchive();f.calls[0].resolve(page(aliases.map((reporter,i)=>row('synthetic-alias-'+i,{reporter}))));await f.flush();const links=f.nodes.reportArchiveContent.children.map(item=>item.children[1].children[1]);assert.deepEqual(links.map(link=>link.dataset.reporter),aliases);assert.deepEqual(links.map(link=>link.dataset.reporterReport),aliases.map((_,i)=>'synthetic-alias-'+i));assert.ok(links.every(link=>link.dataset.reporterSource==='history'&&link.tagName==='BUTTON'));});

test('period and region filters are sent together with the search query and page offset',async()=>{
  const f=fixture();f.c.openReportArchive();f.nodes.reportArchivePeriod.value='7';f.nodes.reportArchiveRegion.value='capital';f.nodes.reportArchiveSearch.value='참새';f.c.searchReportArchive(false);
  const params=new URL('https://test'+f.calls[1].path).searchParams,filters={from:'2026-12-23',to:'2026-12-29',region:'capital'};
  assert.equal(params.get('q'),'참새');assert.equal(params.get('from'),filters.from);assert.equal(params.get('to'),filters.to);assert.equal(params.get('region'),filters.region);
  f.calls[1].resolve({...page(Array.from({length:20},(_,i)=>row('filter-'+i)),21),filters});await f.flush();
  assert.match(f.nodes.reportArchiveMeta.textContent,/검색 결과 21건/);const more=f.c.loadReportArchive(true);
  assert.match(f.calls[2].path,/offset=20/);assert.match(f.calls[2].path,/region=capital/);
  f.calls[2].resolve({...page([row('filter-20')],21,20),filters});assert.equal(await more,true);
  f.calls[0].resolve(page([row('old')]));await f.flush();assert.equal(f.c.reportArchiveData.reports.length,21);
  f.c.resetReportArchiveSearch();assert.equal(f.nodes.reportArchivePeriod.value,'all');assert.equal(f.nodes.reportArchiveRegion.value,'');assert.match(f.calls[3].path,/offset=0&q=$/);
});
test('old Worker or mismatched filter echo fails closed instead of showing a partial or unfiltered result',async()=>{
  const f=fixture();f.c.openReportArchive();f.nodes.reportArchivePeriod.value='30';f.nodes.reportArchiveRegion.value='jeju';f.c.searchReportArchive(false);
  f.calls[1].resolve(page([row('wrong')]));await f.flush();assert.equal(f.c.reportArchiveData,null);assert.match(f.nodes.reportArchiveContent.textContent,/서버 업데이트 후/);assert.ok(!f.nodes.reportArchiveContent.textContent.includes('까치'));
  f.c.loadReportArchive(false);f.calls[2].resolve({...page([row('wrong2')]),filters:{from:'2026-11-30',to:'2026-12-29',region:'capital'}});await f.flush();assert.equal(f.c.reportArchiveData,null);
});
test('unverified search DTO without a location flag is accepted only as location- and reporter-free',()=>{
  const f=fixture(),body=page([{id:'auto',species:['까치'],date:'2026-12-29',verified:false,reporter:'do-not-show',siteName:'do-not-show',region:'do-not-show',target:{kind:'spot',spotId:'auto'}}]);
  const result=f.c.reportArchivePayload(body,0);assert.ok(result);assert.equal(result.reports[0].locationHidden,true);assert.equal(result.reports[0].reporter,'');assert.equal(result.reports[0].target,undefined);assert.equal(result.reports[0].region,undefined);
});
test('recent species grouping counts each report once per species, keeps chronology and handles multi-species reports',()=>{
  const c={};vm.createContext(c);vm.runInContext(source('recentSpeciesGroups'),c);
  const entries=[{species:['참새','참새','까치'],date:'2026-12-29'},{species:['참새'],date:'2026-12-28'},{species:['박새','까치'],date:'2026-12-27'}];
  const groups=JSON.parse(JSON.stringify(c.recentSpeciesGroups(entries)));
  assert.deepEqual(groups,[{name:'참새',latest:'2026-12-29',indices:[0,1]},{name:'까치',latest:'2026-12-29',indices:[0,2]},{name:'박새',latest:'2026-12-27',indices:[2]}]);
  assert.deepEqual(entries.map(e=>e.date),['2026-12-29','2026-12-28','2026-12-27']);
});
test('species summary filters without moving exact individual DOM rows, and restores them',()=>{
  const f=fixture(),list=new f.Node('div'),items=Array.from({length:3},()=>new f.Node('div'));items.forEach(n=>list.appendChild(n));
  list.querySelectorAll=selector=>selector==='.recentReportItem'?items:[];
  f.c.recentSpeciesView='overview';f.c.recentSpeciesSelection='';f.c.recentReportDateText=x=>x;
  vm.runInContext(source('recentSpeciesGroups')+'\n'+source('renderRecentSpeciesSummary'),f.c);
  f.c.renderRecentSpeciesSummary(list,[{species:['참새'],date:'2026-12-29'},{species:['박새'],date:'2026-12-28'},{species:['참새'],date:'2026-12-27'}]);
  const summary=list.children[0];assert.deepEqual(list.children.slice(1),items);assert.equal(summary.children[1].textContent,'참새2건 · 2026-12-29');
  summary.children[1].onclick();assert.deepEqual(items.map(x=>x.hidden),[false,true,false]);assert.deepEqual(list.children.slice(1),items);
  summary.children[0].children[1].children[0].onclick();assert.deepEqual(items.map(x=>x.hidden),[false,false,false]);assert.deepEqual(list.children.slice(1),items);
});

// Phase 3: exact site grouping, bounded complete-page loading and map witness.
function phaseSource(name){
  const match=html.match(new RegExp('(?:async )?function '+name+'\\('));
  assert.ok(match,name);const start=match.index,tail=html.slice(start),end=tail.indexOf('\n}');
  assert.ok(end>0,name);return tail.slice(0,end+2);
}
test('site species groups count each report once and separate unclassified names',()=>{
  const c=vm.createContext({});vm.runInContext(phaseSource('siteHistorySpeciesGroups'),c);
  const rows=[{id:'1',date:'2026-12-29',species:['참새','참새','박새','미확인'],unclassified:['미확인']},{id:'2',date:'2026-12-28',species:['참새']}];
  const result=JSON.parse(JSON.stringify(c.siteHistorySpeciesGroups(rows)));
  assert.deepEqual(result.map(g=>[g.name,g.rows.length,g.latest,g.unknown]),[['참새',2,'2026-12-29',false],['박새',1,'2026-12-29',false],['미확인',1,'2026-12-29',true]]);
});
test('site map links require an exact approved public marker witness',()=>{
  const a={kind:'spot',spotId:'a'},b={kind:'spot',spotId:'b'},pending={kind:'pending',spotId:'c'},w=new WeakMap([[a,'r1'],[b,'r2'],[pending,'r3']]);
  const c=vm.createContext({reportSearchIndex:[a,b,pending],reporterStatsWitnesses:w,reportPublicSpots:{a:{},b:{locationHidden:true}}});
  vm.runInContext(phaseSource('siteHistoryMapEntry'),c);
  assert.equal(c.siteHistoryMapEntry('r1'),a);for(const id of ['r2','r3','other'])assert.equal(c.siteHistoryMapEntry(id),null);
});
function siteFixture(){
  const f=fixture(),list=new f.Node(),box={_birdmapHistoryView:'species',querySelector:()=>list},popup={};
  Object.assign(f.c,{publicationState:{generation:1},publicationAllowed:()=>f.c.permission,siteHistoryBoxIn:()=>box,renderSiteHistorySpecies:(_b,_s,_p)=>{f.rendered=true;}});
  vm.runInContext(['siteHistorySpeciesStillCurrent','loadSiteHistorySpecies'].map(phaseSource).join('\n'),f.c);
  return {...f,box,popup,list,start:()=>f.c.loadSiteHistorySpecies(box,{id:'1'},popup)};
}
const sitePage=(history,total,offset=0,publication=anchor)=>({ok:true,siteId:'1',history,total,limit:50,offset,publication});
const sr=i=>({id:'site-r'+i,date:'2026-12-29',species:['참새']});
test('site grouping loads all 51 records before revealing exact total',async()=>{
  const f=siteFixture(),p=f.start();
  assert.match(f.calls[0].path,/limit=50&offset=0/);
  f.calls[0].resolve(sitePage(Array.from({length:50},(_,i)=>sr(i)),51));await f.flush();
  assert.equal(f.box._birdmapSpeciesRows,null);assert.match(f.calls[1].path,/offset=50/);
  f.calls[1].resolve(sitePage([sr(50)],51,50));await p;
  assert.equal(f.box._birdmapSpeciesRows.length,51);
});
test('site grouping rejects duplicate records or changed totals without partial display',async()=>{
  const f=siteFixture(),p=f.start();
  f.calls[0].resolve(sitePage(Array.from({length:50},(_,i)=>sr(i)),51));await f.flush();
  f.calls[1].resolve(sitePage([sr(0)],51,50));await p;
  assert.equal(f.box._birdmapSpeciesRows,null);assert.match(f.list.textContent,/확인할 수 없습니다/);
});
test('site grouping discards an in-flight page after view change or revocation',async()=>{
  const f=siteFixture(),p=f.start();f.box._birdmapSpeciesRequest++;f.c.permission=false;
  f.calls[0].resolve(sitePage([sr(0)],1));await p;assert.equal(f.box._birdmapSpeciesRows,null);
});
// Phase 4: public statistics only, independent of grade eligibility.
test('monthly choices cross year boundary and tied counts share overall rank',()=>{
  const c=vm.createContext({});vm.runInContext(['contributorsMonthChoices','rankedContributors'].map(phaseSource).join('\n'),c);
  const months=Array.from(c.contributorsMonthChoices('2027-01'));
  assert.equal(months.length,12);assert.equal(months[1],'2026-12');assert.equal(months[11],'2026-02');
  assert.deepEqual(Array.from(c.rankedContributors([{count:3},{count:3},{count:1}]),r=>r.rank),[1,1,3]);
});
function monthFixture(){
  const f=fixture();
  Object.assign(f.c,{contributorsData:{month:'2026-12',contributors:[{name:'A',count:2}],approvedReports:2,publicContributors:1},contributorsPublication:anchor,
    contributorsModalMonth:'2026-12',contributorsMonthData:null,contributorsMonthPublication:null,contributorsMonthRequest:0,contributorsMonthState:'idle',
    publicationState:{generation:1},contributorsCurrent:()=>f.c.permission,renderContributorsModal:()=>{}});
  vm.runInContext(['contributorsPayload','contributorsMonthChoices','reporterMonthlyCount','selectContributorsMonth','resetContributorsModalMonth'].map(phaseSource).join('\n'),f.c);
  return f;
}
const mp=(month,count=1)=>({month,approvedReports:count,publicContributors:1,contributors:[{name:'A',count}],publication:anchor});
test('month lookup stays separate from current-month sidebar and ignores late response',async()=>{
  const f=monthFixture(),p=f.c.selectContributorsMonth('2026-11'),q=f.c.selectContributorsMonth('2026-10');
  assert.match(f.calls[0].path,/month=2026-11/);f.calls[1].resolve(mp('2026-10'));assert.equal(await q,true);f.calls[0].resolve(mp('2026-11'));assert.equal(await p,false);
  assert.equal(f.c.contributorsData.month,'2026-12');assert.equal(f.c.contributorsMonthData.month,'2026-10');
});
test('monthly count must have same public snapshot and unambiguous witnessed name',()=>{
  const f=monthFixture(),c=f.c;
  assert.equal(c.reporterMonthlyCount('A',{source:'monthly',month:'2026-12'},anchor),2);
  assert.equal(c.reporterMonthlyCount('A',{source:'all'},anchor),null);
  assert.equal(c.reporterMonthlyCount('A',{source:'monthly',month:'2026-12'},{...anchor,revision:'2'}),null);
  c.contributorsData.contributors.push({name:'A',count:1});assert.equal(c.reporterMonthlyCount('A',{source:'monthly',month:'2026-12'},anchor),null);
});
test('closing or invalidating a month cancels its pending result',async()=>{
  const f=monthFixture(),p=f.c.selectContributorsMonth('2026-11');f.c.resetContributorsModalMonth();f.calls[0].resolve(mp('2026-11'));assert.equal(await p,false);assert.equal(f.c.contributorsMonthData,null);
});

// Preserve the existing paged record view when switching from the species view.
test('switching to records uses the existing witnessed page without appending it twice',()=>{
  const c=vm.createContext({publicationAllowed:()=>true,publicationDataAllowed:()=>true,document:{body:{contains:()=>true}},publicationState:{generation:1},siteHistoryEntryHtml:r=>r.id});
  let count=0,downloads=0,allowed=true;const list={querySelector:()=>null,innerHTML:'',textContent:''};
  const box={_birdmapHistoryView:'records',querySelector:sel=>sel==='.siteHistoryList'?list:null,querySelectorAll:()=>[]},popup={};
  Object.assign(c,{siteHistoryBoxIn:()=>box,setSiteHistoryCount:(_b,n)=>{count=n;},loadSiteHistorySpecies:()=>downloads++,publicationDataAllowed:()=>allowed});
  vm.runInContext(['renderSiteHistory','selectSiteHistoryView'].map(phaseSource).join('\n'),c);
  const data={history:[{id:'one'}],total:2,publication:anchor};
  c.renderSiteHistory(box,{id:'1'},data,popup);
  assert.equal(count,2);assert.equal(box._birdmapLoaded.length,1);assert.match(list.innerHTML,/siteHistoryMoreBtn/);
  c.selectSiteHistoryView(box,{id:'1'},popup,'species');assert.equal(downloads,1);
  c.selectSiteHistoryView(box,{id:'1'},popup,'records');assert.equal(box._birdmapLoaded.length,1);assert.equal(count,2);
  allowed=false;list.innerHTML='cleared';c.selectSiteHistoryView(box,{id:'1'},popup,'records');assert.equal(list.innerHTML,'cleared');
});

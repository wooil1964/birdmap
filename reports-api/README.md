# 출현종 제보 API

들뫼 전국 탐조지도의 출현종 제보 접수와 관리자 승인을 담당하는 Cloudflare Worker 두 개다.
기존 기상 프록시(`weather-proxy/`)와는 **완전히 분리**되어 있어 여기서 장애가 나도 기상·조석은 영향을 받지 않는다.

| Worker | 파일 | 주소 | Cloudflare Access |
|---|---|---|---|
| 공개 접수 | `src/public.js` | `birdmap-reports.<계정>.workers.dev` | **걸지 않는다**(로그인 없이 제보해야 한다) |
| 관리자 승인 | `src/admin.js` | `birdmap-reports-admin.<계정>.workers.dev` | **반드시 건다** |

두 Worker 는 같은 D1 데이터베이스를 보지만, 공개 Worker 에는 승인·수정·반려 코드가 아예 없다.

## 엔드포인트

공개 Worker
- `POST /reports` — 제보 접수. 항상 `status='pending'` 으로만 저장된다.
  응답의 `publicVisibility` 가 `approximate` 면 황색 마커용 `spot`(대략 좌표)을 함께 돌려주고,
  `withheld` 면 좌표를 돌려주지 않는다.
- `GET /reports/approved` — 승인된 제보의 **종과 공개 좌표만** 반환한다(붉은 점).
  제보자 이름·관찰일·개체수·설명·관리자 메모는 응답에 넣지 않는다.
- `GET /reports/pending` — 공개가 허용된 **승인 대기** 제보만 반환한다(황색 마커).
  좌표는 언제나 접수 때 만들어 둔 **대략 좌표**이고, 실제 좌표는 나가지 않는다.
  `pending_public=1` 인 행만 나가므로 이 기능 이전에 쌓인 대기 제보는 계속 비공개다.
- `GET /reports/<id>/status` — 제보자가 접수 번호로 자기 제보의 처리 상태만 확인한다.
  종·좌표·제보자·메모는 돌려주지 않는다.

관리자 Worker (모든 경로가 Access JWT 검증을 통과해야 한다)
- `GET /admin` — 승인 화면
- `GET /admin/api/reports?status=pending|approved|rejected|all`
- `POST /admin/api/reports/<id>` — `{"action":"approve"|"reject"|"unpublish"|"link"|"unlink"|"consent"|"visibility", ...}`
  - `visibility` + `{"public":true|false}` — 승인 대기 제보의 황색 마커 공개를 켜고 끈다(민감지 보류·해제).
  - `unpublish`/`reject` 는 `pending_public` 을 함께 0 으로 내린다. 공개를 취소한 제보가
    황색 마커로 되살아나지 않게 하는 장치다.

## 설정 절차 (저장소 관리자가 직접 수행)

이 절차가 끝나기 전에는 제보 기능이 **꺼진 채로** 남는다.
`index.html` 의 `REPORTS_API_URL` 과 `REPORTS_TURNSTILE_SITE_KEY` 가 비어 있으면
제보 버튼이 생기지 않고 어떤 요청도 나가지 않는다.

### 1. D1 데이터베이스

```
cd reports-api
npx wrangler d1 create birdmap-reports
```

출력된 `database_id` 를 `wrangler.public.toml` 과 `wrangler.admin.toml` 의
`REPLACE_WITH_D1_DATABASE_ID` 자리에 넣는다. 그다음 스키마를 올린다.

```
npx wrangler d1 execute birdmap-reports --remote --file=schema.sql
```

### 1-1. 기존 데이터베이스 마이그레이션 (이미 운영 중이라면 이 단계만)

`schema.sql` 은 새로 만들 때 쓰는 파일이다. 이미 데이터가 들어 있는 D1 에는 아래를 실행한다.
기존 행은 `pending_public=0` 으로 남으므로 **이 마이그레이션만으로는 어떤 대기 제보도 공개되지 않는다.**

```
npx wrangler d1 execute birdmap-reports --remote --file=migrations/0002_pending_public.sql
```

배포 순서는 **① 마이그레이션 → ② 공개 Worker → ③ 관리자 Worker → ④ index.html(main push)** 다.
Worker 를 먼저 올리면 `approx_lat` 열이 없어 접수가 실패하고, 지도를 먼저 올리면
`/reports/pending` 이 404 가 되어 황색 마커만 조용히 비어 보인다(기존 기능에는 영향이 없다).

### 2. Turnstile (자동 등록 방지)

Cloudflare 대시보드 → Turnstile → 위젯 추가. 도메인에 `wooil1964.github.io` 를 넣는다.
- **사이트키**는 공개값이다. `index.html` 의 `REPORTS_TURNSTILE_SITE_KEY` 에 넣는다.
- **시크릿키**는 저장소에 넣지 않는다.

```
npx wrangler secret put TURNSTILE_SECRET_KEY -c wrangler.public.toml
npx wrangler secret put REPORT_IP_SALT -c wrangler.public.toml   # 아무 긴 임의 문자열
```

`REPORT_IP_SALT` 는 IP 해시용 솔트다. 원본 IP 는 저장하지 않는다.

### 3. 배포

```
npx wrangler deploy -c wrangler.public.toml
npx wrangler deploy -c wrangler.admin.toml
```

### 4. 관리자 Worker 에 Cloudflare Access 걸기

Cloudflare 대시보드 → Zero Trust → Access → Applications → Add an application → Self-hosted.
보호 대상으로 **`birdmap-reports-admin` 의 workers.dev 주소**를 지정하고,
정책은 본인 이메일만 허용하도록 만든다(Emails 규칙).

만든 뒤 애플리케이션의 **Audience(AUD) 태그**와 **팀 도메인**을 `wrangler.admin.toml` 의
`ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` 에 넣고, `ADMIN_EMAILS` 에 승인 권한을 줄 이메일을
쉼표로 구분해 적는다. 그다음 관리자 Worker 를 다시 배포한다.

> 세 값 중 하나라도 비어 있으면 관리자 Worker 는 **열리는 것이 아니라 503 으로 닫힌다.**
> Access 가 앞에서 막고, Worker 가 JWT 를 한 번 더 검증한다(이중 확인).

### 5. 지도에 연결

`index.html` 의 아래 두 값을 채우고 커밋한다. 이때부터 제보 버튼이 보인다.

```js
var REPORTS_API_URL='https://birdmap-reports.<계정>.workers.dev';
var REPORTS_TURNSTILE_SITE_KEY='<Turnstile 사이트키>';
```

## 자동 탐조 이슈

지도는 기존 `/reports/recent-sites` 조회에 `birdingIssues=1`을 함께 보낸다. 같은 D1 기본 인스턴스 스냅샷에서 공개 권한과 원본의 현재 상태를 다시 확인한다. 이슈는 지역, 종명, 관찰일, 출처, 동정 상태, 최종 갱신일 및 확인된 시설 안내를 반환한다. 제보 원문·좌표·제보자·식별자와 외부 자료의 원문 주소는 내부에 둔다. 승인 철회나 위치 가리기가 확인되면 해당 관찰을 이슈에서 제외한다. 이슈 조회를 완료하지 못해도 기존 추천 응답은 유지된다.

- 새 제보의 **이슈 공개 선택 동의**를 첫 접수의 불변 자료에 저장한다. 이름 공개 동의는 기존 용도로 쓴다. 선택란이 처음 제공된 공개 Worker `df6dbd01` 배포 시각(2026-11-27T08:07:53.876Z, Pages 반영 08:10Z보다 이름) 이전 접수분은 선택란 없이 ‘지도에 표시될 수 있음’ 안내로 받은 공개 승인 제보이므로, 이미 공개된 공식 종명·등록 탐조지명·관찰일만 이슈에 다시 쓴다. 따라서 이 제보의 미등재 종명과 추정·검토 중·미확인 관찰(광역권 표시)은 게시하지 않는다. 이후 접수분은 명시적으로 선택한 경우만 쓰며, 저장된 동의 값을 바꾸거나 소급 생성하지 않는다. `pending_public`은 승인 전 표시 흔적이라 승인 후 공개 판단에 쓰지 않는다(승인 대기·반려·공개 취소는 `status`로 제외).
- 관리자 승인 이력과 정본/D1 호환 제보가 일치해야 한다. 보호종과 함께 제보한 기록, 가림 위치, 번식·새끼·민감 위치 표시, 등록하지 않았거나 폐지한 탐조지는 제외한다. 기존 관리자의 공개 취소를 통해 원본 제보와 이슈를 함께 내릴 수 있다.
- **동정 상태는 게시 조건이 아니다**(2026-11-30 관리자 운영 방침). 탐조 이슈는 학술적 동정 확정이나 공식 출현종 통계가 아니라 탐조 소식이다. 이슈 공개에 명시적으로 동의한 제보는 공식 국명 미등재 종명, ‘추정’·‘동정 불확실’ 등의 표현, 종별 동정 미확인 개체도 게시한다. 동의 문구의 범위(출현종·탐조 지역·관찰일)는 그대로이고, 메모 원문은 공개하지 않는다. 관리자 검토 자료도 미등재 한글 종명(예: 대륙솔새)이나 학명을 원문대로 등록할 수 있다. 원문 종명은 제보에 그대로 두고 이슈에도 그대로 쓴다. 공식 종명이면 공식 목록(`official-bird-aliases.js`, 0010 `taxa`와 같음)의 학명만 내려준다. 외부·관리자 자료의 학명이 공식 목록과 다르면 표시하지 않는다. 학명을 확인할 수 없으면 생략한다. 동정 상태는 종별·관찰일별로 구분한다.

  | 상태 | 조건 | 표시 위치 |
  | --- | --- | --- |
  | `confirmed` 확정 | 관리자 ‘종별 동정 확인’(`reviews`·`sightings.taxon_id`, 공식 598종) | 등록 탐조지 |
  | `reported` 제보 종명 | 공식 국명이고 불확실 표현 없음 | 등록 탐조지 |
  | `tentative` 추정 | 종명·메모에 불확실 표현 | 광역권 |
  | `reviewing` 검토 중 | 공식 목록에 없는 종명(예: 국내 미기록 후보 학명) | 광역권 |
  | `unidentified` 미확인 | ‘미동정’, ‘○○류’, ‘sp.’ 등 | 광역권 |

  보호종 가능성을 배제할 수 없는 추정·검토 중·미확인 관찰은 등록 탐조지명 대신 등록 탐조지 `sido`의 광역권(수도권·강원권·충청권·전라권·경상권·제주권)만 표시한다. 여러 광역권에 걸친 탐조지나 해외 탐조지의 해당 관찰은 게시하지 않는다. 알려진 보호종 이름은 원문·해석 이름 모두 차단한다. 관리자 동정 확인은 이슈 ‘확정’ 표시에만 쓰며 공식 출현종·통계 검증 기준은 바꾸지 않는다. 일반종 20종 목록은 우선순위 계산에만 쓴다. 이 목록에 없다는 사실은 희귀성 근거가 아니므로 이슈 유형은 ‘주목 관찰 기록’(`notable`)이다. ‘희귀조 출현’(`rare`)은 관리자가 근거 자료를 검토해 유형을 지정한 관리자 검토 자료에만 쓴다. 이전에 기본값으로 저장된 원장의 `rare`는 원장을 바꾸지 않고 ‘주목 관찰 기록’으로 표시한다(유효기간 14일 동일). 관리자 종명 정정은 기존 보호 규칙에 따라 원본의 비번식 확인을 무효로 하므로 그 제보는 이슈에서 빠진다.
- 매일 07:00 KST에 기존 공개 Worker가 최근 7일 관찰의 공개 승인 제보, 관리자 검토 자료와 외부 자동 발굴 자료를 조사한다. 주목 후보(일반종 외·미등재), 11~2월 계절 관심종, 관리자 확인 개체수 30마리 이상인 무리 순으로 우선한다. 하루 최대 3개 지역 및 지역당 최대 5종을 새로 선정한다. 같은 지역·종·관찰일과 같은 제보의 현재 종은 한 번만 쓴다. [국립생물자원관 겨울철 조류 동시 센서스](https://www.nibr.go.kr/aiibook/access/ecatalogt.jsp?Dir=1403&callmode=normal&catimage=&eclang=ko&start=114&um=s)
- **공식 종명 검증과 실제 동정 확인은 다르다.**
  - 공식 종명 검증은 자동이다.
  - 실제 동정 확인은 관리자가 기존 승인 카드의 ‘종별 동정 확인’에서 종마다 체크해 저장한다. 대기 제보는 승인과 함께, 승인된 제보는 ‘동정 확인 저장’으로 저장한다.
  - 저장 위치는 기존 `reviews`(종별 `corrected`, `validated_taxon_id`)와 `sightings.taxon_id`다.
  - 개체수·개체수 출처·제보 상태·승인 시각은 바꾸지 않는다.
  - 체크 해제는 확인 취소로 기록하고(이슈는 ‘제보 종명’으로 돌아간다), 종명을 정정하면 그 제보의 기존 확인은 모두 무효가 된다.
  - 분류 ID는 `migrations/0010_official_taxa.sql`이 `taxa`에 넣는 공식 598종(`kos2025:<학명>`)만 쓰며, 그 종의 공식 국명과 같아야 한다.
- **누적 갱신.** 같은 지역·종의 다른 날짜 관찰은 유효한 기존 카드에 보충한다. 기존 원장은 삭제·덮어쓰기하지 않는다. 서로 다른 날짜에 시작한 기존 카드는 보존한다. 화면에는 최근 90일 범위에서 종별 최근 관찰 최대 5건을 보여 준다. 카드에는 최초 관찰일(`firstObservedOn`), 최종 관찰일(`lastObservedOn`), 최종 갱신일(`updatedOn`, 현재 공개 가능한 관찰이 마지막으로 이슈에 추가·정정된 날)과 이슈 유형(`kinds`)이 있다. 지도는 최종 관찰일 옆에 ‘N일 전 관찰, 현재 출현 여부 미확인’을 표시한다.
- **이슈 성격별 유효기간.** 각 관찰은 원장에 저장한 유형(`issue_kind`)에 따라 관찰일을 포함한 아래 일수 동안 카드를 연다. 카드는 가장 늦게 끝나는 관찰까지 노출하고, 원장 행은 보관한다. 0012 이전 행(유형 없음)은 30일이다. 카드의 `activeThrough`는 실제 노출 종료일이며 구버전 화면용 관찰별 `expiresOn`은 브라우저 타이머 범위에 맞춘다.

  | 유형 | 판정 | 일수 |
  | --- | --- | --- |
  | `rare` 희귀조 출현 | 일반종 외·미등재 종(확정·제보 종명) | 14 |
  | `migration` 철새 이동·도래 | 3~5월, 8~10월의 그 밖의 종 | 14 |
  | `identification` 동정 관련 | 추정·검토 중·미확인 | 14 |
  | `notable` 주목 관찰 기록 | 외부 자동 발굴의 커뮤니티 동정 확인 기록(기록 수가 적다는 것만으로 희귀조라 하지 않는다) | 14 |
  | `seasonal` 계절 탐조 정보 | 그 밖의 종 | 30 |
  | `wintering` 월동 개체군 | 11~2월 계절 관심종 | 60 |
  | `research` 조류 연구·생태 소식 | 관리자 검토 자료에서 `kind: "research"`로 지정 | 90 |
- **정정.** 공개 판단은 읽을 때마다 원본에서 다시 한다. 같은 지역·종·관찰일 자리의 원본이 철회·공개 취소되었거나 더는 공개 조건을 만족하지 않으면, 다음 예약 실행에서 그 자리의 정정본 또는 새 근거가 같은 카드의 같은 행을 이어받는다(`birding_issue_entries.report_id` 교체, `published_on`=그날). 교체 이력은 `birding_issue_entry_changes`에 남고 철회된 원본은 `birding_issue_sources`에 그대로 남는다. 아직 유효한 자리는 이어받지 않으므로 중복 게시가 없다.
- **실행 이력.** 발행·교체·성공 이력은 하나의 D1 트랜잭션에 기록하며 같은 KST 날짜에는 한 번만 성공한다(동시 실행은 한쪽만 성공). 기존 유효 카드의 유지 여부는 새 후보 수와 관계없이 위 기준으로 판단한다. 관리자용 `GET /admin/api/birding-issues/runs`는 최근 50개 실행의 시작·종료 시각, 후보 수, 신규·보충·정정·종료·중복 제외 수, 실패 수와 원인, 정보원별 결과(`sources`: 공개 승인 제보·관리자 검토 자료·iNaturalist 각각의 상태, 조사 건수, 저장·정정·제외 수, 오류 코드)를 보여 준다. 외부 정보원 실패는 실행을 실패시키지 않고 `failed_count`·`error_code`와 정보원 결과에 남는다. D1이 실패 이력도 저장할 수 없으면 Cloudflare 예약 실행 로그(대시보드 Workers › birdmap-reports › Logs/Cron Events 또는 `wrangler tail`)에 오류 코드만 남긴다.
- **스위치.** 세 변수는 서로 독립이다. `BIRDING_ISSUES_ENABLED`는 기존 카드의 공개 표시, `BIRDING_ISSUES_UPDATES_ENABLED`는 07:00 원장 갱신, `BIRDING_ISSUES_DISCOVERY_ENABLED`는 그 갱신 안의 외부 자동 발굴이다. 갱신을 끄더라도 기존 유효 카드는 유효기간까지 표시된다. `BIRDING_ISSUES_UPDATES_ENABLED`가 없으면 0011과 같이 표시 스위치를 따른다.

### 외부 자동 발굴 (iNaturalist)

`src/birding-issue-discovery.js`가 07:00 예약 실행 안에서 [iNaturalist API v1](https://api.inaturalist.org/v1/docs/)의 관찰 검색을 하루 1~2회(200건씩 최대 2쪽) 호출한다. 키와 비용이 없고 응답의 모든 필드를 다시 검증한다.

- 조건: 대한민국(place 6891), 조류, 최근 7일, `research`·`needs_id` 등급, 이용 허락 표시가 있는 기록, 야생, 좌표 가림 없음(`geoprivacy`·`taxon_geoprivacy` open, `obscured=false`, `threatened` 아님), 종 단위, 시·도 하나로 특정되는 기록. 알려진 보호종, 설명에 번식·둥지·민감 위치 표현이 있는 기록, 일반종 20종과 이번 주 3건 이상 기록된 공식 종은 제외한다. 하루 최대 20건을 저장한다.
- 저장: `birding_issue_sources`(`source='inaturalist'`, `reviewed_by='system:inaturalist'`)에 광역권, 종명(공식 국명 또는 학명), 학명, 원문 이름, 관찰일, 자료 게시 시각(`source_published_at`), 자료 최종 갱신 시각(`source_updated_at`), 수집 시각(`reviewed_at`)과 원문 주소를 둔다. 좌표·관찰자·설명·사진은 저장하지 않는다. `research`(Research Grade)는 학술적 동정 확정이 아니므로 카드에 ‘커뮤니티 동정 확인’(`community`)으로, `needs_id`는 ‘추정’으로 표시한다. 유형은 ‘주목 관찰 기록’(`notable`) 또는 ‘동정 관련’이다.
- 동정 변경: 같은 관찰(`external_id`)의 종·등급·관찰일이 바뀌면 새 버전을 `corrects_id`로 연결해 저장하고 이전 버전을 같은 트랜잭션에서 철회한다. 관리자가 철회한 기록은 다시 수집하지 않는다(관리자 `DELETE /admin/api/birding-issues/sources/<id>`).
- 카드에는 광역권과 ‘iNaturalist 공개 관찰’만 표시한다. 원문 주소·관찰 번호는 관리자 `GET /admin/api/birding-issues/sources`(최근 100건)와 `.../sources/<id>`에서만 본다. 공식 출현종·통계·추천 가점에 들어가지 않는다.
- 장애: 응답 오류·시간 초과(10초)·형식 오류·D1 쓰기 실패는 정보원 결과에 기록하고 아무것도 쓰지 않는다. 기존 원장·카드와 나머지 정보원의 발행은 그대로 진행한다.
- 확인하지 못한 점: iNaturalist 이용 약관·API 권장 사용 페이지는 자동 조회가 거부되고 API 문서(`api.inaturalist.org/v1/docs`)는 본문 없는 스크립트 화면이라 원문을 확인하지 못했다. 2026-11-30 실제 응답의 기록 라이선스는 모두 `cc-by-nc`(비상업·저작자 표시)였다. **이용 조건과 표시 방식(관찰자 표기 필요 여부 포함)을 관리자가 확인하기 전까지 `BIRDING_ISSUES_DISCOVERY_ENABLED`는 `false`로 둔다.**
- 자동 수집하지 않는 정보원: 국립생물자원관·국립생태원 소식(공개 API 없음, HTML 수집 이용 조건 미확인), eBird(API 키 발급과 계정 생성이 필요해 관리자 승인 대상), GBIF(iNaturalist·eBird 기록을 수 주 늦게 재배포해 중복), 네이처링·한국의 새 관련 커뮤니티(공개 API 없음·이용 조건 미확인). 이 자료는 기존 관리자 검토 등록(아래)으로 넣는다.

### 외부 공개 자료 검토

관리자는 공개 원문이 실제 관찰을 뒷받침하는지 확인한 뒤 `PUT /admin/api/birding-issues/sources/<uuid>`로 관찰 자료를 등록한다. 이 API는 기존 관리자 인증과 쓰기 관문을 사용한다. 다음 예약 실행에서 등록된 자료를 조사한다. 광역권만 표시해도 민감 위치가 추정되면 등록하지 않는다.

| 필드 | 값 |
| --- | --- |
| `region` | `capital`, `gangwon`, `chungcheong`, `jeolla`, `gyeongsang`, `jeju` 중 하나 |
| `species` / `identification` | 공식 국명 또는 원문에 있는 미등재 학명과 `confirmed` 또는 `tentative`. 미동정 자료는 빈 문자열과 `unidentified` |
| `seriesId` | 미동정 자료에만 필요한 UUID. 동일한 미동정 이슈의 후속 관찰에는 같은 UUID 사용 |
| `source` / `sourceUrl` | `nibr`, `nie`, `publication` 중 하나와 검토한 공개 HTTPS 원문 주소 |
| `observedOn` | YYYY-MM-DD 형식의 실제 관찰일 |
| `correctsId` (선택) | 정정할 원본 자료의 UUID. 원본은 같은 트랜잭션에서 철회되어 이력으로 남는다. 원본 하나에 정정본 하나 |
| `scientificName` (선택) | 원문의 추정 학명 |
| `kind` (선택) | `rare`, `migration`, `wintering`, `seasonal`, `identification`, `research` |
| 검토 확인 | `sourceVerified`, `nonBreeding`, `nonSensitive`, `protectedSpeciesExcluded`를 모두 `true`로 확인 |

알려진 보호종은 입력 단계에서도 차단한다. 보호종 가능성, 번식지, 출입 제한 또는 비공개 위치를 배제할 수 없으면 검토 확인을 하지 않는다. 카드에는 광역권과 출처명만 표시하며 관리자는 같은 경로의 `GET`으로 원문 주소와 검토일을 확인한다. 이 자료는 정본 제보·공식 출현종·통계·추천 가점에 들어가지 않는다. 동일한 UUID와 같은 내용의 재요청은 중복을 만들지 않는다. 같은 경로의 `DELETE`로 철회하면 다음 권한 확인에서 해당 관찰을 숨긴다. 철회한 자료를 고칠 때는 새 UUID에 `correctsId`로 원본을 지정한다. 정정본은 다음 예약 실행에서 원본이 쓰던 카드 자리를 이어받는다.

### 탐조지 안내 자료

지도 등록 241곳(국내 239곳, 해외 2곳)을 대조했다. `publicTransitHigh`는 241곳의 참/거짓 값이며 노선이나 정류장 근거로 사용할 수 없다. `parkingV23`은 240곳에 값이 있고, 이 중 182곳은 ‘가능’ 또는 ‘제한’이다. `localBirdingTip`은 57곳, `dataSource` URL은 51곳에 있다. 런타임 필드에 항목별 출처가 연결되어 있지 않다. 저장소의 `전국탐조지DB` 시트에는 대중교통·주차·주의사항·출처메모 열이 있으며, 별도 등록 검토 JSON의 출처는 해당 좌표·권역·관찰 근거에 한정될 수 있다. 이 값들은 관리기관 확인 후보로 사용하고 카드에는 항목별로 확인한 내용만 넣는다.

| 탐조지 | 이슈 안내에 사용하는 공식 확인 항목 | 근거 |
| --- | --- | --- |
| 시흥갯골생태공원 | 버스 정류장, 공원 주차장 | [시흥도시공사 오시는 길](https://www.shsi.or.kr/PageLink.do?link=%2Fpotal%2Fmain%2Fintro%2Fintro1&menuNo=060000&subMenuNo=060100&thirdMenuNo=060106), [시설 이용 안내](https://www.shsi.or.kr/PageLink.do?link=forward%3A%2FPageContent.do&menuNo=030000&subMenuNo=020700&thirdMenuNo=020701) |
| 을숙도철새공원 | 버스 환승, 공영주차장, 지정 관찰로 | [부산시 교통·이용 안내](https://www.busan.go.kr/nakdong/eulsukdo02), [주차 안내](https://www.busan.go.kr/wetland/ndefieldintro04) |
| 강서습지생태공원 | 마을버스 환승, 공원 지정 주차장, 지정 구역 주차 | [서울시 미래한강본부 오시는 길](https://hangang.seoul.go.kr/www/contents/677.do?mid=485), [강서한강공원 시설 현황](https://hangang.seoul.go.kr/www/contents/675.do?mid=426) |

확인하지 못한 지역별 교통·주차·주의 항목이나 확인일부터 180일이 지난 항목은 ‘미확인’으로 표시한다. 제보의 관찰 지점과 시설 안내를 연결하거나 좌표·길찾기를 제공하지 않는다.

이슈 생성에는 기존 Worker·D1을 쓴다. 탐조지도 방문당 추가 Worker HTTP 요청은 없고, 활성화 시 기존 추천 조회에 D1 문장 1개를 추가한다. 예약 실행은 월 28~31회이며 지역·종별로 서로 다른 관찰일의 근거를 누적할 수 있다. 외부 자동 발굴을 켜면 실행마다 외부 HTTP 하위 요청 1~2개, D1 읽기 2문장과 최대 40문장(저장 20건과 정정 철회)의 배치 쓰기 1회가 추가된다. iNaturalist API는 무료이며 키가 없다. D1 행 계량에는 인덱스 쓰기와 실제 스캔이 포함되므로 운영 비용은 계정의 포함량과 사용량으로 확인한다. [Workers 요금](https://developers.cloudflare.com/workers/platform/pricing/), [D1 요금](https://developers.cloudflare.com/d1/platform/pricing/)

### 누적 갱신·정정·자동 발굴 반영 순서 (0010 운영 적용 뒤, 관리자 승인 후)

자세한 점검 명령과 롤백은 `docs/reviews/birding-issues-cumulative/2026-11-30-claude-deploy-plan.md`에 있다.

1. 활성 Public·Admin Worker 버전, 실제 변수·바인딩·Cron, Pages 빌드 커밋을 기록한다. `wrangler d1 migrations list`와 `d1_migrations` 표로 운영 D1의 적용 이력을 확인한다. D1 Time Travel 복원 북마크를 받고 원장·자료·실행 이력과 원본 제보 수를 읽기 전용으로 기록한다.
2. `0011_birding_issue_updates.sql`(미적용 시) 다음 `0012_birding_issue_curation.sql`을 한 번씩 적용한다. 0012는 열·표·색인만 추가한다. 적용 후 같은 수를 다시 대조한다.
3. 같은 HEAD로 Admin Worker, Public Worker 순서로 반영한다. 반영 직후에는 `BIRDING_ISSUES_ENABLED`·`BIRDING_ISSUES_UPDATES_ENABLED`·`BIRDING_ISSUES_DISCOVERY_ENABLED`를 모두 `false`로 명시한다. 운영 변수 승계 방식으로 올릴 때 `BIRDING_ISSUES_UPDATES_ENABLED`가 없으면 표시 스위치를 따르므로, 운영에서 표시가 켜져 있었다면 갱신도 계속된다. 기존 운영 변수·시크릿·바인딩·peer 계약·Cron을 보존한다. 그 다음 Pages를 반영한다.
4. 관리자 승인 시점에 표시와 갱신 스위치를 켠다. 자동 발굴은 iNaturalist 이용 조건 확인 뒤 별도로 켠다.
5. 첫 07:00 KST 정규 Cron 실행 후 `GET /admin/api/birding-issues/runs`의 시작·종료 시각, 정보원별 결과, 신규·보충·정정·종료·중복·실패 수와 공개 응답을 확인한다.
6. 문제가 있으면 먼저 스위치를 끈다(갱신만 끄면 기존 카드는 유지, 표시를 끄면 카드 숨김). Worker는 직전 버전으로 되돌린다. 0011 Worker는 0012 스키마에서 그대로 동작하며 자동 발굴 자료와 광역권 제보 행은 표시하지 않는다. `migrations-rollback/0012_birding_issue_curation.down.sql`은 보통 필요 없고, 쓸 경우 D1 내보내기 뒤에만 실행한다.

### 승인 후 반영 순서

1. 배포 직전 활성 Public·Admin Worker 버전과 트래픽 비율, 실제 변수·시크릿 이름·서비스 및 DB 바인딩, 기존 Cron 목록, Pages 빌드 커밋을 기록한다. 운영 D1의 복원 북마크와 승인된 보관 위치의 백업을 확인한다. 원장의 사전 존재 여부와 기존 원본의 이슈 동의 수를 읽기 전용으로 점검한다. 사전 동의 집계는 `SELECT COUNT(*) FROM raw_submissions WHERE source_type='native_submission' AND json_type(payload_json,'$.input.birdingIssuesConsent')='true'`로 한다. 현재 main의 접수 코드에는 이 필드가 없어 기존 정상 접수에서 기대하는 값은 0이다. [D1 복원 문서](https://developers.cloudflare.com/d1/reference/time-travel/)
2. 같은 D1에 `migrations/0009_birding_issues.sql`을 한 번 적용한다. 기존 원장 또는 예상과 다른 스키마가 이미 있으면 중단한다. 신규 원장 1개와 명시 인덱스 3개, 복합 PK `site_id, species, observed_on`, 초기 원장 0행을 확인한다. 원본 제보·정본·승인·동의 데이터는 그대로 보존한다.
3. Public Worker를 `BIRDING_ISSUES_ENABLED=false`로 반영한다. 운영 설정·peer 계약을 보존하고 Admin Worker, 지도 및 공개 권한 계약의 기존 확인을 수행한다. 운영에만 있는 `REPORTS_CONFIRMED_IDENTITIES`와 `REPORTS_IDENTITY_AUTO_ALIASES`도 보존 대상이다. `/reports/capabilities`에 `quickReport.birdingIssuesConsent:true`가 있어야 새 화면이 동의 선택을 받는다. Cron 변경은 Workers 버전과 별도로 확인한다. [Workers 버전 롤백](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/) · [Cron 설정](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
4. 관리자 승인된 커밋을 Pages에 반영한다. 수동 게시글 3건이 종료된 화면에서 기존 메뉴, 0 배지, 빈 목록 안내와 제보 접수 UI를 확인한다. 승인 후 이슈 플래그를 켜고 07:00 KST Cron을 확인한다. 첫 실행에서는 게시 건수, 이슈 권한 및 기존 추천을 확인한다. [Pages 게시 소스](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

### 종별 동정 확인 반영 순서 (0009 운영 적용 뒤, 관리자 승인 후)

1. `SELECT COUNT(*) FROM taxa`가 0인지 읽기 전용으로 확인하고 D1 복원 북마크를 기록한다.
2. `migrations/0010_official_taxa.sql`을 한 번 적용한다. 이 파일은 `taxa`에 INSERT만 한다. 다시 적용하면 UNIQUE 오류로 멈춘다. 598행이 공식 목록과 일치하는지 확인한다(`node --test test/birding-issues.test.mjs`의 0010 시험과 같은 기준).
3. 기존 Worker 반영 절차대로 Admin·Public Worker를 같은 커밋으로 반영하고, 운영 변수·바인딩·peer 계약을 보존한다. 공개 쪽 이슈 판정은 같은 SQL을 함수로 옮긴 것뿐이라 동작이 같다. 0010 없이 반영되면 동정 확인 저장만 `TAXON_UNKNOWN`으로 거부되고, 기존 승인 처리는 그대로 동작한다.
4. 확인한 종이 생겨도 즉시 게시하지 않는다. 다음 정규 Cron(07:00 KST)이 최근 7일 기준으로 판단한다.

### 장애 대응

- 이슈 장애는 `BIRDING_ISSUES_ENABLED=false`로 쓰기와 이슈 조회를 함께 중지한다. 정보 노출이 의심되면 기존 `REPORTS_PUBLIC_READS_CLOSED=true`로 공개 응답을 먼저 닫고 재확인한다. 플래그 반영 후 화면의 이슈는 다음 기존 조회 시 비워지고, 전체 공개 차단은 기존 권한 재검사에서 반영된다.
- Worker를 되돌려야 하면 기록해 둔 공개 보호·peer 호환 정상 버전을 사용한다. 현재 트래픽 비율·바인딩·변수와 Cron 목록을 각각 재확인한다. 동의 지원이 없는 버전에서는 새 방문의 선택란을 숨긴다. 이전 브라우저에서 이미 체크한 요청의 동의는 재확인 전 접수가 제한될 수 있으므로, 가능한 경우 동의 저장을 지원하는 플래그 OFF 버전을 우선 사용한다.
- Pages 문제가 있으면 승인된 보정 커밋을 배포해 이전 화면 코드를 사용하되 빈 `notices.json`을 유지한다. D1 원장과 동의는 보존해 운영 재개 때 중복을 막는다. 전체 D1 시점 복원은 그 이후 접수·승인에도 영향을 주므로, 손상이 확인된 경우 별도 승인과 복구 범위 확인을 거친다.

## 적용한 보안 조치

- 승인 전 비공개: 공개 API 는 `status='approved'` 인 행만 읽는다. 대기·반려 건은 어떤 공개 경로로도 나가지 않는다.
- 권한 분리: 접수와 승인이 서로 다른 Worker·주소다. 공개 Worker 에는 승인 코드가 없다.
- 관리자 인증: Cloudflare Access + Worker 안의 JWT 검증(서명·발급자·대상·만료·이메일 허용 목록).
  비밀번호를 브라우저에 두거나 주소를 숨기는 방식은 쓰지 않는다.
- 자동 등록 방지: Turnstile 토큰을 서버에서 siteverify 로 확인한 뒤에만 저장한다.
- 제출 횟수 제한: 같은 IP 해시 기준 10분 5건, 24시간 20건.
- 중복 차단: 종·좌표(소수 4자리)·관찰일 해시에 UNIQUE 인덱스.
- 입력 검증: 종명 문자 허용 목록, 길이 상한, 국내 좌표 범위, 관찰일 형식·미래 날짜, 본문 4KB 상한.
  관찰일에 **과거 방향 제한은 없다**. 지난 탐조 자료를 실제 관찰 날짜 그대로 쌓기 위해서다.
  관찰일(`observed_on`)과 접수일(`received_at`)은 따로 저장되고, 이력은 관찰일 기준 최신순으로 나간다.
  꺾쇠 문자는 입력 단계에서 막고 출력 단계에서 다시 이스케이프한다.
- 민감지 보호: 관리자가 `public_lat`/`public_lon` 을 따로 지정하면 실제 좌표 대신 그 좌표만 공개된다.
- 승인 전 공개(황색 마커)는 **언제나 대략 좌표**로만 나간다. 접수 때 실제 지점에서 1.5~4.5km 떨어진
  점을 한 번 만들어 저장하고 그 값을 계속 쓴다. 소수점을 자르는 방식은 격자 위에 놓여 실제 지점이
  좁혀지므로 쓰지 않고, 요청마다 다시 뽑지도 않는다(여러 번 받아 평균 내면 실제 지점이 드러난다).
- 둥지·번식·포란 같은 낱말이 들어간 제보와 보호종 목록(`SENSITIVE_SPECIES`)은 접수 단계에서
  `pending_public=0` 으로 들어가 관리자가 확인할 때까지 지도에 올라가지 않는다.
  제보자는 접수 응답과 `GET /reports/<id>/status` 로 자기 제보 상태를 확인할 수 있다.
- 개인정보: 원본 IP 를 저장하지 않고 솔트를 섞은 SHA-256 해시만 남긴다.

### 한계

완전한 스팸 차단은 구조적으로 불가능하다. Turnstile 은 사람이 손으로 넣는 허위 제보를 막지 못하고,
IP 기준 제한은 이동통신 공유 IP 와 VPN 앞에서 약해진다.
**실질적인 방어선은 "관리자가 승인하기 전에는 공개되지 않는다"** 이며,
나머지 장치는 관리자가 검토할 양을 줄이는 역할이다.

## 테스트

```
cd reports-api
node --test test/*.test.mjs
```

D1 은 테스트용 대역(`test/helpers.mjs`)을 쓰고, Access JWT 검증은 실제 RS256 키를 만들어
서명·검증 경로를 그대로 지나간다.


### 제보자 본인 철회

새 정본 제보는 제출 브라우저에서 만든 256비트 철회 코드를 접수 시 함께 등록한다. 서버는 해시만 별도 표에 저장한다. 접수번호나 닉네임으로는 철회할 수 없다. 기존 제보는 소급 등록하지 않는다. 같은 브라우저의 ‘내 제보 관리’에서 저장한 제보를 검색·정렬하고 한 건씩 철회할 수 있다. 다른 기기에서는 암호화 백업을 불러오거나 보관한 전체 철회 코드를 입력한다. 브라우저 데이터를 지우기 전에 암호화 백업을 저장하거나 코드를 복사해 둔다. 코드를 잃어버린 제보자는 들뫼생태연구회 카페(https://cafe.naver.com/withbirds) 쪽지로 관리자에게 비공개로 철회를 요청할 수 있다. 관리자는 제출 사실을 확인할 수 있는 자료를 비공개로 대조하고, 접수번호나 닉네임만으로 본인 여부를 판단하지 않는다. 철회 코드·정확한 관찰 위치를 공개 채널에 요청하지 않는다.

철회는 원자료·종별 이력·관리자 검토를 보관하면서 공개 자격을 제거한다. 관리자 반려 목록에는 제보자 철회와 시각, 철회 전 상태가 표시된다. 확인된 사유를 메모에 남기고 비공개로만 복구할 수 있다. 철회 전에 관리자가 반려한 제보는 반려 상태로, 나머지는 비공개 검토 대기로 돌아간다. 복구된 기록의 기존 코드는 폐기되며 새로 공개하려면 기존 승인을 거친다.

- 중복 방지 키: 철회하면 그 제보의 키(`dedupe_hash`)를 `withdrawn:<접수번호>`로 바꿔 같은 종·위치·날짜의 바로잡은 제보를 다시 받을 수 있게 한다. 원래 키는 철회 원장(`report_owner_withdrawals.dedupe_hash`)에 남는다. 복구할 때 다른 제보가 그 키를 쓰고 있지 않으면 원래 키를 되돌리고, 쓰고 있으면 바꾼 키를 그대로 둔다.
- 접수 상태 조회(`/reports/:id/status`)와 코드 없는 접수 재전송은 철회를 일반 반려(`rejected`, `not_published`)로 답한다. 철회 사실은 코드를 가진 사람에게만 알린다.
- 철회 요청은 같은 IP 해시에서 코드 확인 실패가 10분에 10번이면 D1 조회 전에 429로 거절한다. 실패할 요청에만 자리를 쓰고 성공·중복 철회는 세지 않는다. Worker 인스턴스별 제한이므로 여러 인스턴스에 걸친 남용은 Cloudflare 속도 제한 규칙으로 보완한다.
- 브라우저에는 `접수번호.코드`를 이 사이트 저장소의 접수번호별 키(`birdmap.reportWithdrawal.<접수번호>`, PR #119와 같은 형식)에, 목록 정보는 별도 키(`birdmap.myReports.meta.<접수번호>`)에 암호화 없이 둔다. 여러 탭의 동시 저장·삭제가 서로 덮어쓰지 않고, 손상값은 건너뛰며 지우지 않는다. 저장 실패나 공용 기기 ‘저장 안 함’이면 접수 안내에 코드를 보여 직접 보관하게 한다. 운영 절차는 `docs/report-owner-withdrawal/RUNBOOK.md` 7절을 본다. ‘내 제보 관리’에서는 접수가 확인된 종명과 관찰일을 함께 표시한다. 공개 대상이고 위치 가림을 선택하지 않은 경우에만 3km 이내 등록 탐조지 이름을 인근으로 표시한다. 기존 코드만 있는 항목은 접수번호로 표시한다. 코드 복사와 기기 저장소에서 지우기를 지원하며, 공용 기기는 별도 보관 뒤 지우도록 안내한다. 백업 파일은 브라우저에서 암호화하며, 파일과 암호는 브라우저 밖으로 전송하지 않는다. 같은 접수를 다시 보낼 때는 같은 접수번호와 코드를 쓰며, 첫 전송이 서버에서 거절된 경우에만 저장한 코드를 지운다.

- 탐조 이슈는 철회된 근거만 빼고 같은 게시 자리의 유효한 대체 승인 제보를 즉시 사용한다. 기존 동의·민감 위치 검사는 대체 근거에도 적용하며 원장 교체는 기존 예약 실행이 기록한다. 권역 자리는 그 권역 시도의 탐조지 제보만 후보로 읽는다. 후보가 500건을 넘으면 잘린 자리와 그 뒤 자리만 대체하지 않고 앞선 자리는 그대로 대체한다.
- 철회로 사라진 지도 지점에 연결된 안전한 일반종 제보는 자체 관찰의 약 0.1도 격자점에서 대략 위치로만 표시한다. 가림·민감 위치는 새로 표시하지 않으며 해당 제보의 공개 자격에 따른 이력과 집계는 유지한다.
- 운영 반영은 별도 승인 후 D1 백업, `0013_report_owner_withdrawal.sql` 적용, 양쪽 Worker 반영, 두 Worker에 `REPORTS_OWNER_WITHDRAWAL=true` 설정, Pages 반영 순서로 한다. 변수의 기본값은 꺼짐이다. 기존 운영 변수·바인딩·Cron을 보존한다. 기능을 중지하거나 Worker를 롤백할 때 철회 상태가 다시 공개되지 않도록 기존 철회 원장, DB 트리거와 정본 상태를 보존한다.
- 2026-12-03 운영 반영 이후의 분실 코드 처리, 관리자 본인 확인, 장애 대응·금지 사항은 운영 매뉴얼 `docs/report-owner-withdrawal/RUNBOOK.md`를 따른다.

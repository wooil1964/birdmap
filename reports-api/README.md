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

지도는 기존 `/reports/recent-sites` 조회에 `birdingIssues=1`을 함께 보낸다. 같은 D1 기본 인스턴스 스냅샷에서 공개 권한과 제보의 현재 상태를 다시 확인하고, 이슈에는 등록된 탐조지 이름, 공식 국명, 관찰일, 노출 종료일과 확인된 시설 안내만 반환한다. 제보 원문·좌표·제보자·식별자는 이슈에 포함하지 않는다. 승인 철회나 위치 가리기가 확인되면 해당 제보를 이슈에서 제외한다. 이슈 조회가 실패하면 기존 추천 응답을 유지한다.

- 새 제보의 **이슈 공개 선택 동의**를 첫 접수의 불변 자료에 저장한다. 이름 공개 동의는 기존 용도로 쓴다. 기존 제보에서 새 동의를 추정하거나 소급 생성하지 않는다.
- 관리자 승인 이력과 정본/D1 호환 제보가 일치해야 한다. 보호종과 함께 제보한 기록, 가림 위치, 번식·새끼·동정 불확실 표시, 등록하지 않았거나 폐지한 탐조지는 제외한다. 기존 관리자의 공개 취소를 통해 원본 제보와 이슈를 함께 내릴 수 있다.
- 저장된 조류 종명 DB와 [한국조류학회 2025 한국조류목록 v2.1](https://sites.google.com/khu.ac.kr/korornsoc/%EC%95%8C%EB%A6%BC%EB%A7%88%EB%8B%B9/%EC%9E%90%EB%A3%8C%EC%8B%A4)의 국명·학명·영명을 대조한다. 명시한 일반종 외에는 기존 정본의 관리자 종 단위 분류 검토 이력과 공식 국명·학명 일치도 필요하다. 공식 국명이 없는 국내 미기록 후보는 목록에 반영되기 전까지 보류한다.
- 매일 07:00 KST에 기존 공개 Worker에서 실행한다. 해당 KST 날짜를 포함한 7일의 관찰을 대상으로, 별도 검증한 희귀 후보, 11~2월 계절 관심종, 관리자 확인 개체수 30마리 이상인 무리 순으로 우선한다. 하루 최대 3개 탐조지, 탐조지별 최대 5개 종을 선정한다. 동일 탐조지 ID·공식 종명 조합은 관찰 기간이 달라져도 한 번만 게시한다. 날짜 변경, 동시 실행, 조회 실패, 기존 공개 권한 변경 시 중복이나 불완전한 게시를 막는다.
- 종별 관찰일부터 7번째 KST 날짜가 끝나면 해당 종의 노출을 종료한다. 모든 종이 만료된 카드를 내리고 배지를 렌더링된 카드 수와 맞춘다. 출현종과 별개로 을숙도철새공원의 공공 접근 안내만 우선 등록했다. 시설 안내는 확인일부터 180일이 지나면 미확인으로 표시한다. [국립생물자원관 겨울철 조류 동시 센서스](https://www.nibr.go.kr/aiibook/access/ecatalogt.jsp?Dir=1403&callmode=normal&catimage=&eclang=ko&start=114&um=s), [부산시 교통 안내](https://www.busan.go.kr/nakdong/eulsukdo02), [부산시 주차 안내](https://www.busan.go.kr/wetland/ndefieldintro04)

07:00 KST는 현재 기상·조석 GitHub Actions의 예약 시각과 겹치지 않는다. 이슈 생성은 GitHub 파일에 쓰지 않으며 기존 Worker·D1을 사용한다. 탐조지도 방문당 추가 Worker HTTP 요청은 없고, 활성화 시 기존 추천 조회에 D1 문장 1개를 추가한다. 예약 실행은 월 28~31회이며 후보가 있으면 중복 검사 후 이슈 원장에 하루 최대 15행을 기록한다. D1 행 계량에는 인덱스 쓰기와 실제 스캔이 포함되므로 운영 비용은 계정의 포함량과 사용량으로 확인한다. [Workers 요금](https://developers.cloudflare.com/workers/platform/pricing/), [D1 요금](https://developers.cloudflare.com/d1/platform/pricing/)

기본 플래그는 `BIRDING_ISSUES_ENABLED=false`다. 관리자 승인 뒤 D1 백업 및 `migrations/0009_birding_issues.sql` 적용, 공개 Worker 설정 확인과 단계적 배포, Pages 반영 및 실제 표시 확인을 진행한다. 개별 기능 중지에는 이슈 플래그를 끄고, 전체 공개 차단에는 기존 `REPORTS_PUBLIC_READS_CLOSED`를 사용한다. `notices.json`의 수동 게시글 3건은 승인된 Pages 반영 시 종료된다.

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

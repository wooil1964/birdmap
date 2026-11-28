# VWorld 점검 종료 후 검증 절차 · 장시간 외부 장애 대비 개선 설계 (Claude, 2026-11-27)

- 근거 문서: `2026-11-27-claude.md` (독립 감사, 원인 = VWorld 예정 점검 11/27 18:00 ~ 11/28 00:00 KST)
- 관리자 결정(11/27): 외부 장애로 판단, **운영 코드 수정·롤백 없음**
- 범위: 검증 절차와 설계 문서만. 코드 수정·Commit·Push·PR·병합·배포·AWS 설정 변경 없음
- 기준 커밋: origin/main `0aac47c`, 컨트롤러 `assets/birdmap-basemap.js` (LF blob `ac4a9505`, PR #99 `98cfa3c`)
- 작성 도구: Claude Code (Opus 5.5)

---

## 1부. 점검 종료 후 읽기 전용 검증 절차

### 1-0. 준비와 실행 원칙

- 실행 시각: **11/28 00:05 KST 이후**. VWorld 공지는 "작업 시간은 변동될 수 있습니다"라고 하므로 1단계 결과로 종료를 먼저 확인한다.
- 도구: `docs/reviews/vworld-initial-osm-audit/2026-11-27-claude-evidence/post-maintenance-check.mjs` (이번 작업에서 작성, 미커밋)
  - 원격에는 GET 요청과 빈 프로필 headless Chrome 페이지 로드만 보낸다. 쓰기·설정 변경은 없다.
  - 4단계의 "장애"는 시험 브라우저 안에서 Worker 주소를 차단해 만든다(CDP `Network.setBlockedURLs`). 차단된 요청은 브라우저 밖으로 나가지 않는다.
  - 1단계가 실패하면(아직 점검 중) 브라우저 단계는 자동으로 건너뛴다.
- 한 번에 실행하는 명령(Git Bash):

```bash
cd docs/reviews/vworld-initial-osm-audit/2026-11-27-claude-evidence
CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" node post-maintenance-check.mjs postcheck-20261128.json
```

- 요청 예산(1회 전체 실행): VWorld 원본 1건, Worker 4건, 페이지 로드 5회(빈 프로필 2 + 복귀 2 + 기능 1). 타일은 대략 100~250장이다.
- **반복 금지.** 1단계가 실패하면 30분 이상 간격을 두고 `--only=origin`만 다시 실행한다. 1단계가 통과한 뒤에 전체를 1회 실행한다.
- 실패한 단계가 있으면 원인을 파악한 뒤 해당 단계만 `--only=<단계>`로 1회 다시 실행한다.

### 1-1. 단계별 확인 항목과 통과 기준

| 단계 | 확인 내용 | 통과 기준 | 실패 시 의미 |
|------|-----------|-----------|--------------|
| 1. `origin` VWorld 원본 | 국내 PC에서 잘못된 키(`INVALID`)로 WMTS 경로 1건. 실제 키는 보내지 않음 | 공지 페이지(`/notice/`)로 가는 3xx가 아니고 HTTP 200. 점검 전 기록상 잘못된 키 = 200 XML 오류 | 302 + `serviceNotice.html`이면 점검 연장. 그 밖의 값은 결과 JSON의 `status`·`location`·`body` 기록 |
| 2. `worker` Cloudflare Worker | 일반·위성·하이브리드 z7 1장씩 + 일반 z10 1장, 0.5초 간격 | 4/4가 HTTP 200, 형식 `image/png` 또는 `image/jpeg`, 100바이트 초과, `X-Tile-Upstream` 없음. `Cf-Placement: remote-ICN` 기록 | 502 + `http-502`/`relay-*`면 중계 또는 원본 문제, 429면 리미터 |
| 3. `fresh` 빈 프로필 기본 지도 | PC 1366×768, 모바일 390×844 각 1회 | 20초 안에 `data-active-provider ≠ osm`, 상태 "…표시 중", 다시 시도 숨김, `data-preference = vworld`. VWorld 200 타일 ≥1장, 비정상 VWorld 응답 0(취소 제외). localStorage 기본 지도 값 없음, 서비스 워커 0, Cache Storage 0 | OSM이면 결과의 `tiles` 요약으로 계층을 판정 |
| 4. `recovery` OSM → VWorld 복귀 | (a) 자동: Worker 차단으로 로드 → OSM 전환 확인 → 차단 해제 → 최대 90초 대기. (b) 버튼: 같은 방식으로 전환한 뒤 "다시 시도" 클릭 → 최대 20초 대기 | (a) 약 61~75초 사이 VWorld 표시(60초 복귀 + 한 화면). (b) 클릭 후 수 초 안에 VWorld 표시 | (a)만 실패하면 자동 복귀 결함. 둘 다 실패하면 2단계 재확인 |
| 5. `features` 주요 기능 | VWorld 첫 화면에서: 탐조지 수, 지도 위 마커 수, 최근 제보 목록, 검색("어청도"), 이번주 어디 갈까 패널, 첫 탐조지 팝업과 카카오 링크, 바탕지도 4종 전환(위성 → 하이브리드 → OSM → 일반), 페이지 예외 | 첫 화면 VWorld, 탐조지 ≥229(11/27 실측 241), 마커 >0, 검색 결과에 이름 포함, 패널 내용 있음, 팝업에 이름과 카카오 링크, 4종 모두 "…표시 중", 예외 0 | 최근 제보 수는 14일 승인 제보에 따라 달라지므로 0이어도 단독 실패로 보지 않음(11/27 실측 15) |

### 1-2. 점검 중 기준선 (11/27 21:5x KST, 하네스 자체 시험 1회)

점검 중에 1회 실행해 하네스가 실패를 제대로 잡는지 확인했다. 결과는 `dryrun-origin-worker-20261127.json`, `dryrun-browser-20261127.json`에 있다.

| 단계 | 점검 중 결과 | 하네스 판정 |
|------|--------------|-------------|
| origin | 302 → `https://www.vworld.kr/notice/serviceNotice.html` | 실패(정상 검출), "maintenance not over" 표기 |
| worker | 4/4 502 `http-502`, remote-ICN | 실패(정상 검출) |
| fresh | PC: VWorld 502 5·취소 4 → OSM. 모바일: 502 3·취소 1 → OSM. 저장값·서비스 워커·캐시 0, 예외 0 | 실패(정상 검출) |
| recovery | 차단 0.3초 만에 OSM 전환, 해제 후 60초 복귀 시도가 실제로 나감(502 5건) → OSM 유지 | 실패(정상 검출). 차단·해제·복귀 흐름 확인 |
| features | 탐조지 241, 마커 241, 최근 제보 15, 검색·패널·팝업·카카오 통과, 예외 0. OSM 전환만 통과, VWorld 3종은 장애로 실패 | 실패(VWorld 3종 때문) |

**점검 종료 뒤 기대값:** 5단계 모두 `true`, `overall true`, 종료 코드 0.

### 1-3. 실행 뒤 기록할 것

- 결과 JSON 파일(`postcheck-20261128.json`)과 실행 시각
- 각 단계의 `pass`. 실패 단계는 `tiles`·`rows`·`exceptions`
- 별도 확인(선택, AWS 콘솔 로그인 필요): CloudWatch `birdmap-vworld-relay`의 11/27 08:00Z ~ 11/28 01:00Z 시간별 `Invocations`·`Url5xx`·`Errors`. 점검 시작(09:00Z)에 5xx가 튀고 종료(15:00Z) 뒤 0으로 돌아오는지 본다.

### 1-4. 점검 종료 뒤에도 남는 사용자 쪽 현상 (현재 코드 기준, 정상 동작)

| 사용자 상태 | 점검 종료 뒤 보이는 지도 | 해소 방법 |
|-------------|--------------------------|-----------|
| 새로 접속 | VWorld | 없음 |
| 점검 중 열어 둔 탭(실패 후 15분 넘게 경과) | OSM 유지. 자동 복귀 4회 소진 | 새로고침 또는 "다시 시도" |
| 점검 중 OSM 버튼을 직접 누른 사용자 | **다음 방문부터 OSM** (`birdmap.basemap.preference = osm` 저장) | 지도 선택에서 "일반"을 한 번 누름 |

세 번째 경우는 서버에서 구분하거나 되돌릴 수 없다. 사용자 문의가 오면 "일반을 한 번 누르면 된다"고 안내한다. 근본 대책은 2부 D5.

---

## 2부. 장시간 외부 장애 대비 개선 설계

### 2-0. 현재 동작과 비용 (코드·실측)

| 항목 | 현재 | 근거 |
|------|------|------|
| 장애 판정 | 첫 묶음에서 실패만 있으면 즉시, 그 밖에는 실패 ≥3이면서 성공+대기보다 많을 때 OSM으로 전환 | `outage()` `:646-648` |
| 자동 복귀 | 60·120·240·480초 뒤 4회. 매번 **화면 전체 레이어를 다시 올림**(PC 1366 기준 9장, 1920은 최대 48장) | `RECOVERY_DELAYS_MS` `:20`, `scheduleRecovery` `:623-635` → `reconcile` → `showVworld` |
| 4회 소진 뒤 | 자동 시도 없음. 새로고침 또는 "다시 시도"만 가능 | `:625` |
| 숨김 탭 | 복귀 시각이 되면 `recoveryDue`에 넣고 요청하지 않음. 보이게 된 뒤 1초 대기 후 실행. **시도 횟수는 예약할 때 이미 소모** | `:631`, `:449-494` |
| OSM 선택 | 클릭하면 항상 localStorage에 저장. 장애 중 클릭도 같음 | `savePreference` `:82-84`, `setPreference` `:1073` |
| 장애로 전환된 OSM | 메모리에서 `preference = vworld`, `active = osm`으로 이미 구분됨. 저장값은 바뀌지 않음 | `showOsm` `:614-620`, 실측 `data-preference=vworld` |

장애 1건당 탭 하나의 VWorld 요청량(PC 1366, 11/27 실측):

- 첫 로드: 9장(5장 응답, 4장 취소)
- 자동 복귀: 9장 × 4회
- 합계: 15분 안에 약 45장. 그 뒤 0장(복귀 불가)

취소된 요청도 Worker에 도착했을 수 있으며, 그만큼 Lambda 호출로 이어질 수 있다(미확인).

### 2-1. 설계 목표

| 목표(관리자 요구) | 설계 요소 |
|-------------------|-----------|
| 4회 실패 뒤 저빈도 복구 감시 | D1 |
| 화면 전체 대신 단일 진단 타일로 복구 확인 | D2 |
| 중복 요청·Lambda 호출 최소화 | D3 |
| 백그라운드 탭 요청 억제 | D4 |
| 의도적 OSM과 장애 자동 OSM 구분 | D5 |

변경 대상은 **`assets/birdmap-basemap.js` 1파일**이다. Worker·Lambda·AWS 설정은 바꾸지 않는다. 서버 쪽 선택안은 2-7에서 따로 다룬다.

### 2-2. D1 — 저빈도 복구 감시

- 4회 빠른 복귀가 모두 실패하면 **감시 단계**로 들어간다. 이후 `SLOW_REPAIR_DELAY_MS`(900초, 이미 있는 상수) + 무작위 0~180초마다 진단 1회를 한다.
- 무작위 간격을 두는 이유: 점검 종료 시각(00:00)에 열려 있던 탭들이 동시에 요청하지 않게 한다.
- 종료 조건:
  - 진단 성공 → 잠금 해제 → 정상 레이어 로드(D2)
  - 사용자가 의도적으로 OSM 선택(D5)
  - 페이지 종료
- 상한: 시간 상한은 두지 않는다. 보이는 탭 하나당 하루 최대 약 96건이다.
  - `ponytail:` 탭을 며칠씩 켜 두는 경우가 문제 되면 24시간 뒤 감시를 멈추는 상한을 추가한다.
- 상태 문구: "브이월드 응답이 없어 OSM으로 보여 드려요 · 잠시 뒤 자동으로 다시 확인해요". "다시 시도" 버튼은 그대로 둔다.

### 2-3. D2 — 단일 진단 타일 복구 확인

- **모든 자동 복귀**(빠른 4회 + 감시)는 화면 전체 대신 진단 타일 1장을 요청한다. 성공했을 때만 기존 `reconcile()`로 한 화면을 올린다.
  - "다시 시도" 버튼은 사용자 의사가 분명하므로 지금처럼 바로 한 화면을 올린다.
- 진단 타일은 종류별 고정 1장이다. 감사에서 국내 중심 z7로 쓴 좌표다.
  - 일반 `/7/109/50.png`
  - 위성 `/satellite/7/109/50.jpeg`
  - 하이브리드 글자층 `/hybrid/7/109/50.png`
- 잠긴 종류(`lockId`의 kind)만 진단한다. 하이브리드는 위성 → 글자층 순서다.
- 요청 방식:
  - `fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal })`, 10초 제한. Worker 자체 상한이 8초다.
  - Worker는 `Access-Control-Allow-Origin: https://wooil1964.github.io`를 이미 돌려준다(실측). 맞춤 헤더가 없으니 사전 요청(preflight)도 없다.
  - `<img>`와 달리 **상태 코드를 읽을 수 있다.**
- 판정:

| 응답 | 판정 | 다음 동작 |
|------|------|-----------|
| 200, `image/png`·`image/jpeg`, 본문 > 0 | 정상 | 잠금 해제, 시도 횟수 초기화, `reconcile()`로 한 화면 로드. 그 묶음이 다시 실패하면 기존 규칙대로 재잠금(빠른 단계 처음부터) |
| 429 | 혼잡(리미터) | 실패로 세지 않음. 60초 + 무작위 뒤 다시 진단(최대 3회 연속, 그 뒤는 실패로 처리) |
| 그 밖의 상태, 형식 불일치, 네트워크 오류, 시간 초과 | 실패 | 다음 단계 일정(빠른 단계 또는 감시) |

- 예외 내용과 URL은 기존 원칙대로 기록하지 않는다. 결과 분류만 남긴다(`ok`/`busy`/`fail`).

### 2-4. D3 — 중복 요청·Lambda 호출 최소화

1. **페이지당 진단은 동시에 1건만.** 진행 중이면 새 진단을 만들지 않는다(`probeInFlight`).
2. **사용자가 OSM을 고른 동안에는 진단하지 않는다.** 지금은 OSM 선택 중에도 복귀 타이머가 돌아 `reconcile()`을 부른다. 요청은 없지만 타이머는 남는다. OSM을 고르면 복귀 타이머를 모두 지운다.
3. **진단 성공 → 한 화면.** 이 경로로만 정상 레이어가 다시 올라가므로, 장애가 계속되는 동안 실패하는 화면 전체 요청이 0이 된다.
4. 예상 요청량. PC 1366 탭 하나가 6시간 장애 동안 계속 보이는 경우, 추정:

| | 현재 | 설계 후 |
|---|------|---------|
| 첫 로드 | 9 | 9 (변경 없음) |
| 빠른 복귀 4회 | 36 | 4 |
| 이후 6시간 | 0 (복귀 불가) | 약 22 (15~18분 간격) |
| 장애 종료 뒤 | 새로고침 필요 | 진단 1 + 한 화면 9, 자동 |
| 합계(장애 중) | 45 | 약 35 |

1920×1080에서 빠른 복귀 4회는 최대 192장 → 4장이 된다. 장애가 15분보다 짧으면 설계 후가 항상 적다. 장애가 길면 감시 비용(15분에 1건)이 추가되지만 탭당 하루 최대 96건이다.

5. 다중 탭 중복 제거(`BroadcastChannel`로 진단 결과 공유)는 **이번 설계에서 제외한다.** 같은 사용자가 여러 탭을 오래 열어 두는 경우가 드물고, 탭당 15분에 1건이라 이득이 작다.
   - `ponytail:` Lambda 지표에서 감시 요청이 눈에 띄게 늘면 추가한다.

### 2-5. D4 — 백그라운드 탭 요청 억제

- 진단은 `ready()`(보이는 상태 + 온라인)이고 `networkRetry` 대기 중이 아닐 때만 보낸다. 지금 복귀 경로와 같은 조건이다.
- 숨김 중에 진단 시각이 오면 **요청하지 않고 시도 횟수도 쓰지 않는다**(지금은 예약할 때 소모). 보이게 되면 기존 1초 대기 뒤 진단 1건만 보낸다.
  - 숨김 중에 여러 번 지나간 진단 시각을 몰아서 보내지 않는다.
- 오프라인에서 생긴 잠금(`lockedOffline`)은 지금처럼 온라인 복귀 1초 뒤 바로 확인한다. 화면 전체 대신 진단 1건을 보낸다.
- 숨김 탭의 부분 복구·OSM 복구 중지(`repairVisibility`)는 지금 그대로 둔다.

### 2-6. D5 — 의도적 OSM과 장애 자동 OSM 구분

- 메모리 상태는 이미 구분된다(`preference` vs `active`). 문제는 **저장**뿐이다.
- 규칙: **OSM 클릭 시점에 현재 선택이 장애로 잠겨 있으면(`locked()`) 저장하지 않는다.**
  - 이 페이지에서는 OSM을 유지하고 진단도 멈춘다(사용자 의사 존중).
  - 저장된 이전 값(보통 `vworld`)은 그대로 두므로 다음 방문은 VWorld로 시작한다.
  - VWorld가 정상일 때 고른 OSM은 지금처럼 저장한다.
- 상태 문구 구분:
  - 장애 OSM: "브이월드 응답이 없어 OSM으로 보여 드려요"(D1)
  - 의도 OSM: "OSM 표시 중"(지금 그대로)
- 비용과 한계:
  - 장애 중에 OSM을 정말 원해서 누른 사용자는 다음 방문에 한 번 더 눌러야 한다. 드물고 피해가 작다.
  - **이미 저장된 `osm` 값(11/27 점검 중 클릭 포함)은 구분할 수 없다.** 저장 키를 바꿔 일괄 초기화하는 방법은 의도적으로 OSM을 쓰는 사용자의 선택까지 지우므로 채택하지 않는다.
- 대안(채택하지 않음): 장애 중 OSM 선택을 유효기간 있는 값(예: 24시간)으로 저장. 저장 형식이 늘고, 효과는 위 규칙과 거의 같다.

### 2-7. 서버 쪽 선택안 (이번 설계 범위 밖, 참고)

| 안 | 내용 | 효과 | 위험 |
|----|------|------|------|
| W1 | Worker가 진단 경로 또는 `fetchTile` 실패 결과를 isolate 메모리에 30~60초 기억하고, 그동안 같은 종류 요청에 Lambda 호출 없이 502 반환 | 장애 중 Lambda 호출을 모든 사용자에 대해 줄임 | Worker 배포·토큰 승인 필요. isolate별 근사라 효과가 고르지 않음. 정상 복귀가 최대 60초 늦어짐 |
| W2 | 중계가 VWorld 302(공지)를 `maintenance`로 분류 | 진단 결과에서 점검과 장애를 구분 → 문구를 "브이월드 점검 중"으로 | Lambda·Worker 변경, 운영 Lambda 코드 불일치 의문(`http-502`)부터 해소해야 함 |
| W3 | CloudWatch 함수 URL `Url5xx` 비율 경보 | 사용자 신고보다 먼저 인지 | AWS 설정 변경(승인 필요) |

권고: 프런트 D1~D5를 먼저 반영하고, 운영 지표로 감시 요청량을 확인한 뒤 W3 → W1 순서로 검토한다.

### 2-8. 구현 스케치 (승인 전, 코드 변경 아님)

```js
// assets/birdmap-basemap.js — 개념 스케치. 실제 패치는 승인 후 작성·시험.
var PROBE = { base: '/7/109/50.png', satellite: '/satellite/7/109/50.jpeg', overlay: '/hybrid/7/109/50.png' };
var probeInFlight = false;

function scheduleRecovery(id) {                    // 기존 함수 교체
  if (!id || recoveries.has(id) || preference === 'osm') return;
  var n = recoveryAttempts.get(id) || 0;           // 실제로 진단을 보낸 횟수만 셈
  var pause = n < RECOVERY_DELAYS_MS.length ? RECOVERY_DELAYS_MS[n] : SLOW_REPAIR_DELAY_MS + Math.random() * 180000;
  recoveries.set(id, global.setTimeout(function () {
    recoveries.delete(id);
    if (destroyed || !failedKeys.has(id) || preference === 'osm') return;
    if (!ready() || networkRetry !== null) { recoveryDue.add(id); return; }   // 숨김·오프라인: 요청 없음, 횟수 그대로
    probe(id);
  }, pause));
}

function probe(id, busyCount) {
  if (probeInFlight) return;
  probeInFlight = true;
  recoveryAttempts.set(id, (recoveryAttempts.get(id) || 0) + 1);
  // fetch(endpoint + PROBE[kindOf(id)], { mode:'cors', credentials:'omit', cache:'no-store', signal: 10 s })
  //   200 + image/*  → failedKeys.delete(id); recoveryAttempts.delete(id); reconcile();
  //   429 (≤3회)     → 횟수 되돌림, 60 s + 지터 뒤 probe(id, busyCount + 1)
  //   그 밖          → scheduleRecovery(id)
  //   finally        → probeInFlight = false
}

// resumeLocks(): recoveryDue·lockedOffline 처리에서 failedKeys.delete + reconcile 대신 probe(id) 호출
// setPreference('osm'): if (locked()) 저장 생략; recoveries 타이머 모두 정리
// getState(): recoveryPhase('fast'|'watch'|null), probeInFlight, lastProbe('ok'|'busy'|'fail') 추가
```

`direct` 모드(브라우저가 VWorld를 직접 부름, 운영 미사용)에서는 `fetch`가 CORS로 막힐 수 있다. 그래서 진단은 `worker` 모드에서만 하고, `direct`는 지금 방식(한 화면)을 유지한다.

### 2-9. 시험 계획 (구현 승인 시)

기존 CI job(`regression`, `gps-browser`, `basemap-faults` 3그룹, `basemap-partial-repair`, `basemap-verify`)에 아래 사례를 추가한다. 긴 타이머는 기존 `fast` 옵션(20배)을 쓴다.

| # | 사례 | 기대 |
|---|------|------|
| T1 | 장애 지속 30분(모의) | 빠른 4회 + 감시 시도마다 Worker 요청 **정확히 1건**. 화면 전체 재요청 0 |
| T2 | 장애가 40분 뒤 해소 | 다음 감시 진단 성공 → 한 화면 로드 → VWorld 표시, 시도 횟수 0 |
| T3 | 진단 429 2회 뒤 200 | 실패로 세지 않음, 60초 간격 재진단 뒤 복귀 |
| T4 | 숨김 탭 30분 | Worker 요청 0. 보이게 된 뒤 1초에 진단 1건 |
| T5 | 오프라인 → 온라인 | 온라인 1초 뒤 진단 1건(화면 전체 아님) |
| T6 | 장애 중 OSM 클릭 | localStorage 변경 없음, 진단 타이머 0, 새로고침 시 VWorld 시도 |
| T7 | 정상일 때 OSM 클릭 | localStorage `osm` 저장(지금과 같음) |
| T8 | 하이브리드 글자층만 장애 | 위성 유지, 글자층 진단만 1건씩 |
| T9 | "다시 시도" 버튼 | 지금처럼 즉시 한 화면(진단 없음) |
| T10 | 기존 67·120·69·사례 19/6 | 전부 유지. 바뀌는 단언은 "복귀 시 화면 전체 요청" 계열뿐이며 목록을 PR에 명시 |

운영 반영 뒤 확인(승인 시): 1부 하네스 1회 + 1주간 Lambda `Invocations`·`Url5xx` 비교.

### 2-10. 위험과 미확인

| 구분 | 내용 |
|------|------|
| 위험 | 진단 타일 1장 성공이 화면 전체 성공을 보장하지 않는다(부분 장애). 이때 한 화면 로드가 다시 실패하면 재잠금되어 빠른 단계를 다시 돈다. 최악은 지금과 같은 수준 |
| 위험 | 고정 타일 좌표에만 생기는 상류 문제는 놓칠 수 있다. 종류별로 다른 경로를 쓰므로 VWorld 전체 장애는 잡는다 |
| 위험 | 감시 단계 동안 열린 탭마다 15분에 1건의 Lambda 호출이 생긴다. 장애가 길고 사용자가 많으면 누적된다(W1로 보완 가능) |
| 미확인 | 운영 Lambda가 저장소 `vworld-relay/index.mjs`와 같은지(`relay-*` 대신 `http-502`가 보이는 이유) |
| 미확인 | 취소된 타일 요청이 Lambda 호출로 이어지는 비율 |
| 미확인 | 11/27 18:00 이전 장애 여부, 50,000회 경보 발생 시각(AWS 콘솔 로그인 필요) |

## 이번 작업 결과 정리

- 변경 파일(모두 미커밋):
  - 이 문서
  - `2026-11-27-claude-evidence/post-maintenance-check.mjs` (검증 하네스)
  - `dryrun-origin-worker-20261127.json`, `dryrun-browser-20261127.json` (점검 중 기준선)
- 운영 코드·설정 변경: 없음
- 시험: 하네스 문법 확인, 점검 중 1회 실행(모든 단계가 장애를 올바르게 실패로 판정, 주요 기능 점검 통과)
- Commit·Push: 하지 않음

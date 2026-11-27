# VWorld 장시간 장애 복구 r3 최종 설계 (Claude, 2026-11-27)

- 승인 범위: **r3 설계 작성까지.** 운영 코드 구현·Commit·Push·PR·병합·배포·인프라 변경 없음
- 이전 문서: `2026-11-27-claude.md`(감사), `…-postcheck-and-design.md`(검증 절차·r1), `…-design-r2.md`(r2)
- r2 대비 변경: Codex r2 독립 검토 수용. 관리자 필수 보완 8항목 반영. **R4(OSM 안내 보조 저장값) 제외**
- 원인 재조사 없음(VWorld 예정 점검으로 확정). 정상 기능 재검사 없음
- 작성 도구: Claude Code (Opus 5.5)

> Codex 검토서 원문은 이 세션에서 받지 못했다. 그래서 "필수 보완 5개"는 관리자 지시 1~5항과 같다고 보고 대응표(0절)를 만들었다. 6~8항은 같은 표 아래에 이어서 다룬다. 원문 항목과 다르면 대응표 행만 맞추면 되고, 본문 설계는 그대로 쓸 수 있다.

## 0. 필수 보완 대응표

| # | 지적 | 해결 방법 | 상태 전이 규칙 | 변경 파일 | 합격 기준 | 시험 |
|---|------|-----------|----------------|-----------|-----------|------|
| 1 | 기준 커밋·blob SHA가 운영본과 다름 | 실측으로 정정(1절). r2의 "LF blob `ac4a9505`"는 SHA-256 앞자리를 blob으로 잘못 적은 것 | 해당 없음 | 설계 문서만 | git blob·SHA-256·Pages 배포 커밋이 모두 실측과 일치 | 1절 명령 재실행 |
| 2 | 화면 성공률 90% 미만인데 복귀 확정 가능 | 자동 복귀는 **숨긴 시험 레이어**로 받는다. 국내 유효 타일 90% 이상일 때만 표시·확정. 미만이면 시험 레이어를 버리고 OSM 유지·재잠금. 하이브리드는 위성과 글자층을 따로 판정 | 3-4, 3-5 | `birdmap-basemap.js` | 90% 미만이면 OSM 유지·VWorld 미표시·단계 +1. 하이브리드 규칙대로 표시 | U5~U8, O4·O5·O11 |
| 3 | 진단 100 B 하한, 디코드 미보장, 크기 사후 확인 | 하한 삭제. 모든 지원 브라우저에서 실제 디코드 + 256×256 확인. `Content-Length` 사전 검사 + 스트림 수신 중 2 MiB 초과 시 즉시 중단 | 3-3 | `birdmap-basemap.js` | 가짜·손상·크기 불일치·과대 응답 전부 `fail`, 과대 응답은 2 MiB 넘게 읽지 않음 | U9·U10, O3 |
| 4 | 중복 요청·늦은 응답·전환 충돌 | 모든 진단·시험에 시도 식별자와 `AbortController`를 붙임. 이동·레이어 변경·숨김·오프라인·수동 재시도·파괴·설정 변경 때의 취소·재개 규칙 확정 | 3-6 표 | `birdmap-basemap.js` | 동시 진단 ≤1, 시험 ≤1. 늦은 응답은 상태를 바꾸지 않음. 파괴 뒤 요청 0 | U11~U14, O6·O7·O9 |
| 5 | 시험 로드 횟수가 성공 시에만 의미 있음, R1+ 예산 충돌 | 시험 로드는 **시작 시점**에 기록. 페이지당 30분 창에 최대 3회(실패·취소 포함). 시험 중에는 R1+ 부분 복구를 쉬고, R1+ 진행 중에는 시험을 시작하지 않음. 예산은 서로 독립 | 3-7 | `birdmap-basemap.js` | 30분 창 시험 ≤3, R1+ 허가(동시 2·60초 8) 불변 | U15·U16, O8 |
| 6 | 429·빠른 복귀·감시 대기 규칙이 따로 놂, 온라인·탭 전환으로 우회 가능 | 다음 행동 시각 하나로 통일: `max(단계 만기, 혼잡 만기, 시험 예산 만기)`. 온라인·탭 활성화는 이 시각을 앞당기지 못함 | 3-2 | `birdmap-basemap.js` | 숨김·온라인 전환을 반복해도 시각 이전 요청 0 | U17·U18, O7 |
| 7 | Chrome 하네스가 `file://` + 가로채기라 CORS·저장값이 실제와 다름 | 새 하네스: 서로 다른 HTTP(S) 오리진의 페이지 서버와 TLS 모의 Worker. 진단 `fetch`와 화면 `<img>`를 요청 종류로 구분 | 5-2 | 새 `docs/basemap-fast-switch/outage-origin.mjs` | CORS 성공·거부, 저장값 유지, 요청 종류 구분이 각 사례에서 단언됨 | O1~O12 |
| 8 | 사례 검증기·검증기 회귀시험 미포함, 장시간 시험 비용 | `basemap_case_verify.mjs`·`test_basemap_case_verify.mjs`·`cases.json`·CI에 새 묶음 추가. 기존 사례 삭제·완화 없음. 장시간은 가상 시계 | 5-3, 5-4 | 시험·CI 4파일 | 기존 67·19·6·120·69 그대로, 새 묶음 건수 고정, 0건이면 실패. CI 전체 시간 증가 ≤1분(목표) | 검증기 회귀시험 V1~V5 |

## 1. 기준 코드 정정 (지적 1)

측정 시각 2026-11-27 22:1x KST. 명령: `git rev-parse origin/main:assets/birdmap-basemap.js`, 운영 파일 `git hash-object`·`sha256sum`, GitHub 공개 API `deployments?environment=github-pages`.

| 항목 | 값 | 근거 |
|------|----|------|
| 운영 Pages 배포 커밋 | `0aac47c` (PR #113 병합, 배포 기록 2026-11-27T10:43:35Z) | Deployments API 최신 항목 |
| origin/main 최신 | `0aac47c` | `git log origin/main` |
| `assets/birdmap-basemap.js` 마지막 변경 | `98cfa3c` (PR #99, 2026-11-22) | `git log -1 -- assets/birdmap-basemap.js` |
| git blob (main) | `4ec57359840c6d837699f88ca200e6fc7d6c5c54` | `git rev-parse` |
| git blob (운영 파일) | `4ec57359840c6d837699f88ca200e6fc7d6c5c54` (일치) | 운영 파일 `git hash-object` |
| SHA-256 (운영 = main) | `ac4a95059a6c878c324c2b9f4a3d14f98f85065573693c9c4052e481b34d4971` | `sha256sum` |
| 운영 Last-Modified | Fri, 27 Nov 2026 10:43:49 GMT | 응답 헤더 |

정정: 이전 문서 3건(감사·r1·r2)과 메모의 "LF blob `ac4a9505`"는 **SHA-256 앞 8자리**다. blob은 `4ec57359…`다. 구현 PR은 위 blob을 기준(base)으로 적는다.

## 2. 범위

| 구분 | 파일 | 내용 |
|------|------|------|
| **운영 변경(1개)** | `assets/birdmap-basemap.js` | 3절 전부 |
| 시험 | `.github/scripts/test_basemap_controller.mjs` | 단위 U1~U20 추가, 기존 단언 유지 |
| 시험 | `docs/basemap-fast-switch/faults-chrome.mjs` | 기존 복귀 4사례 단언 **강화**(5-1). 사례 삭제 없음 |
| 시험(신규) | `docs/basemap-fast-switch/outage-origin.mjs` | 교차 오리진 하네스 O1~O12 |
| 사례 목록 | `docs/basemap-fast-switch/cases.json` | `outage` 묶음 12건 추가 |
| 검증기 | `.github/scripts/basemap_case_verify.mjs` | `outage` 모드·건수 추가, `all`이 요구 |
| 검증기 회귀 | `.github/scripts/test_basemap_case_verify.mjs` | V1~V5 추가, 기존 단언 유지 |
| CI | `.github/workflows/publication-security-ci.yml` | job `basemap-outage` 추가, `basemap-verify`의 `needs`에 포함 |

변경하지 않음: `index.html`, `birdmap-basemap-init.js`, `birdmap-basemap.css`, `map-runtime-config.js`, Worker, Lambda, AWS·Cloudflare 설정, `partial-repair.mjs`, 기존 사용자 저장값(`birdmap.basemap.preference`).

새 상태 문구는 JS 안의 문자열만 쓴다(CSS 변경 없음).

## 3. 설계

### 3-1. 상수

| 이름 | 값 | 비고 |
|------|----|------|
| `FAST_DELAYS` | 60, 120, 240, 480 s | 기존 `RECOVERY_DELAYS_MS` 그대로 |
| `WATCH_DELAY` | 900 s | 기존 `SLOW_REPAIR_DELAY_MS` 재사용 |
| 지터 | 빠른 단계 U(0, 15 s), 감시 U(0, 180 s) | |
| `PROBE_TIMEOUT` | 10 s | Worker 상류 상한 8 s보다 김 |
| `PROBE_MAX_BYTES` | 2,097,152 B | Worker·Lambda 본문 상한과 같음 |
| `TRIAL_CAP` | 30 s | 시험 레이어 전체 상한 |
| `CONFIRM_SHARE` | 0.9 | 기존 `RECOVERED_SHARE` 재사용 |
| `TRIAL_WINDOW` / `TRIAL_MAX` | 30분 / 3회 | 페이지 전체, 모든 종류 합산 |
| `STABLE` | 10분 | 이 시간 동안 장애가 없어야 단계 초기화 |
| `BUSY_DEFAULT` / 범위 / `BUSY_MAX` | 60 s / 30 s~15분 / 연속 3회 | 429 |
| `NETWORK_RETRY_MS` | 1 s | 기존 값 |

진단 타일은 종류별 국내 z7~z8 4장으로, 시도마다 순환한다. 좌표는 구현 때 Worker `tileAt` 범위 안에서 확정하고 시험에 고정한다.

### 3-2. 대기 규칙 통일 (지적 6)

잠금(종류 `base`·`satellite`·`overlay`)마다 다음 값을 둔다.

- `stage`: 0~3이면 빠른 단계, 4 이상이면 감시
- `lastAttemptAt`: **실제로 진단을 보낸 시각**
- `stageDue = lastAttemptAt + delay(stage) + 지터`. 지터는 시도마다 한 번 뽑아 고정한다.

페이지 전체 값은 두 가지다.

- `busyUntil`: 429 혼잡 만기
- `trialLog`: 시험 시작 시각 목록

**다음 진단 시각 `nextAt = max(stageDue, busyUntil, trialFreeAt)`**

`trialFreeAt`은 30분 창에 시험이 3회 차 있으면 가장 오래된 기록 + 30분이고, 아니면 0이다.

| 사건 | `nextAt`에 미치는 영향 |
|------|------------------------|
| 탭 숨김 → 보임 | 없음. 보인 뒤 1 s 대기, 그 뒤 `now ≥ nextAt`일 때만 진단 |
| 오프라인 → 온라인 | 없음. 예외: **오프라인 중에 생긴 잠금**(네트워크 원인, 기존 A-4)은 `stageDue`를 지금으로 당기고 단계 1개를 되돌려 준다. 이때도 `busyUntil`·`trialFreeAt`은 지킨다 |
| 반복된 `online`·`visibilitychange` | 없음. 진단 예약은 1개뿐이고, 같은 시각을 다시 예약할 뿐이다 |
| 수동 "다시 시도" | 자동 시각과 별개(3-6). 단 `busyUntil` 전에는 버튼을 비활성화하고 남은 초를 표시 |

시각 계산은 `performance.now()`(단조 증가)로 한다. 숨김 탭 타이머 지연은 시각을 늦출 뿐 앞당기지 않는다.

### 3-3. 진단 요청과 이미지 검증 (지적 3)

```text
fetch(endpoint + 진단경로, { mode:'cors', credentials:'omit', cache:'no-store', redirect:'error', signal })
```

1. `PROBE_TIMEOUT` 10 s가 지나면 `abort()` → `fail`
2. 상태 판정
   - 429 → `busy`(3-8)
   - 200이 아니거나 `redirect:'error'`로 생긴 오류 → `fail`
3. `Content-Type`
   - 일반·글자층은 `image/png`, 위성은 `image/jpeg`
   - 다르면 → `fail`
4. 크기
   - `Content-Length`가 2 MiB를 넘으면 읽지 않고 `abort()` → `fail`
   - 그 밖에는 `response.body.getReader()`로 읽으며 누적이 2 MiB를 넘는 순간 `abort()` → `fail`
   - `response.body`가 없는 환경은 `Content-Length`가 있을 때만 `blob()`을 허용하고, 없으면 `fail`(`ponytail:` 스트림 없는 구형 브라우저는 진단 불가 → 감시 지연만 생김)
   - **하한은 없다.** 0바이트는 디코드 단계에서 실패한다
5. 디코드: 모든 경로에서 실제 디코드한다.
   - 1순위 `createImageBitmap(blob)`(Chrome·Edge·Firefox·Safari 15+) → `width === 256 && height === 256` → `close()`
   - 2순위 `createImageBitmap`이 없으면 `new Image()` + `URL.createObjectURL(blob)` + `img.decode()`(Safari 11.1+). `decode`가 없으면 `onload`/`onerror`로 판정 → `naturalWidth/Height === 256` → `revokeObjectURL`
   - 운영 페이지에 CSP가 없어 `blob:` 이미지가 허용된다(11/27 확인). CSP가 추가되면 2순위 경로가 막히므로, 구현 PR에 시험(O3)으로 고정한다
6. 모두 통과해야 `ok`. 예외 내용과 URL은 기록하지 않는다(기존 원칙). 결과 분류만 남긴다.

지원 범위: Leaflet 1.9가 지원하는 최신 2개 메이저 + iOS Safari 15+는 1순위, 그보다 오래된 Safari는 2순위로 덮는다. 두 경로 모두 디코드를 거치므로 "디코드 없는 통과"는 없다.

### 3-4. 시험 로드와 확정 (지적 2)

자동 복귀만 해당한다. 수동 재시도는 3-6을 따른다.

1. 진단 `ok` → 시험 시작 조건 확인
   - 시험 예산 여유가 있는지
   - R1+ 부분 복구가 진행 중이 아닌지(`repairTasks.size === 0`)
   - `eligible()`인지(시야에 국내 범위가 있는지)
   - 하나라도 아니면 시험 없이 `nextAt`을 다시 계산한다. 단계는 그대로이고, 진단 결과는 버린다.
2. **시험 레이어**: 같은 템플릿·옵션의 `SettlingTileLayer`, `opacity: 0`, `zIndex`는 일반과 같음
   - `active`는 그대로 `'osm'`이고 OSM이 보인다. 사용자 화면에는 변화가 없다.
   - 시험 레이어는 `vworld`/`overlay` 변수에 넣지 않는다. 그래서 R1+ `repairLayers()`와 장애 판정(`current()`)에 들어가지 않는다.
   - `trialLog`에 시작 시각을 기록한다(지적 5).
3. 판정 대상: 시험 시작 뒤 **처음으로 취소 없이 끝난 묶음**
   - 지도 이동으로 묶음이 취소되면 다음 묶음을 기다린다(Leaflet이 새 시야 타일을 요청).
   - `TRIAL_CAP` 30 s 안에 판정할 묶음이 없으면 `취소`.
4. 분모 = **국내 유효 타일**: 기존 `_viewTiles().total`
   - 현재 타일 레벨에서 시야 픽셀 범위 안에 Leaflet이 만든 타일 수다. 시험 레이어는 `bounds: domesticBounds`(= `KOREA_VIEW_BOUNDS` [[32.9,124.5],[38.75,132.0]])로 만들므로 국외 칸은 만들지 않는다.
   - 이 범위는 Worker `tileAt` 거절 조건(`worker.mjs:52`)과 같다. 그래서 분모에 Worker가 원래 거절하는 칸이 들어가지 않는다.
   - z<6은 z6 타일 확대(`minNativeZoom`) 기준이다.
   - 분자 = 오류 없이 로드된 타일(`loaded`).
   - `total === 0`이면 시험을 시작하지 않는다(시야가 국외).
5. 판정

| 결과 | 조건 | 동작 |
|------|------|------|
| 확정 | `loaded / total ≥ 0.9` | 시험 레이어를 `vworld`로 채택하고 `opacity 1`. `active`를 갱신하고 `syncBackdrop()`이 필요한 경우만 OSM을 남김. 남은 실패 칸(≤10%)은 R1+ 기록에 등록해 기존 부분 복구로 넘김. `confirmedAt`·`stableUntil = now + 10분` |
| 실패 | `< 0.9`, 또는 `outage()` 판정, 또는 12 s 무응답 | 시험 레이어 제거, **OSM 유지**, 잠금 유지, `stage + 1`, `lastAttemptAt = 시험 시작 시각` |
| 취소 | `TRIAL_CAP` 초과, 3-6의 취소 사건 | 시험 레이어 제거, OSM 유지, 잠금 유지, **단계 그대로**, `nextAt` 재계산. 시험 횟수는 소모 |

### 3-5. 하이브리드 판정

- 일반 선호: `base` 잠금 하나만 본다.
- 위성 선호: `satellite`만 본다.
- 하이브리드 선호: 위성 사진과 글자층을 따로 잠근다(기존 구조).

| 위성 | 글자층 | 순서·판정 |
|------|--------|-----------|
| 잠김 | 무관 | 위성 진단 → 위성 시험(분모 = 위성 국내 유효 타일). 위성 확정 전에는 글자층 진단·시험 없음. 위성 실패 → OSM 유지 |
| 정상(표시 중) | 잠김 | 글자층 진단 → 글자층 시험(분모 = 글자층 국내 유효 타일, `opacity 0`, `zIndex 3`) |

- 글자층 판정 결과:
  - 확정: 글자층 표시, 상태 `hybrid`
  - 실패·취소: 글자층만 제거. 위성은 유지(기존 "도로·지명 표시를 불러오지 못해 위성영상만 보여요"). 글자층 `stage + 1`(취소는 그대로)
- 위성과 글자층 시험은 각각 시험 1회로 센다(예산 3회 공유).
- 글자층 시험 중에는 위성 레이어의 R1+를 쉬고, 위성 R1+ 진행 중에는 글자층 시험을 시작하지 않는다.

### 3-6. 시도 식별자·취소·재개 규칙 (지적 4)

진단과 시험은 모두 시도 객체 `{ id(증가 정수), lockId, kind, configId, generation, controller(AbortController), phase:'probe'|'trial' }`를 가진다.

- 페이지 전체에서 `current` 시도는 최대 1개다.
- 모든 완료 콜백·타일 이벤트는 `attempt === current && !destroyed && attempt.configId === configId()`를 확인하고, 아니면 무시한다(늦은 응답).
- 시험 레이어 이벤트는 기존 `token`/`layer` 동일성 검사도 함께 한다.

| 사건 | 진단 중 | 시험 중 | 재개 |
|------|---------|---------|------|
| 지도 이동·확대 | 계속(고정 타일이라 시야와 무관) | 계속. 취소되지 않은 다음 묶음으로 판정(3-4-3) | — |
| 시야가 국내를 완전히 벗어남(`!eligible()`) | 계속 | **취소** | 국내로 돌아오면 `nextAt` 기준 |
| 같은 종류 유지 변경(위성 ↔ 하이브리드) | 위성 진단 계속 | 위성 시험 계속. 글자층 시험은 하이브리드를 벗어나면 취소 | 새 선호 기준 |
| 다른 종류로 변경(일반 ↔ 위성) | `abort`, 단계 그대로 | **취소**(횟수 소모) | 새 종류의 잠금이 있으면 그 `nextAt`, 없으면 기존 정상 로드 |
| 사용자가 OSM 선택 | `abort` | 취소 | 모든 복귀 타이머 해제, 진단 0. 이후 VWorld 종류를 고르면 그 잠금의 `nextAt`(이미 지났으면 1 s 뒤 진단) |
| 탭 숨김 | `abort`, 단계·시각 그대로, 시도 미소모 | 취소(횟수 소모) | 보인 뒤 1 s, `now ≥ nextAt`이면 진단 |
| 오프라인 | 숨김과 같음 | 숨김과 같음 | 온라인 1 s 뒤, 3-2 규칙 |
| 수동 "다시 시도" | `abort` | 취소(자동 예산에서 횟수 소모 없음, 기록 삭제) | 지금처럼 보이는 레이어로 즉시 한 화면. 자동 예산·단계와 별개 |
| 설정 변경(`updateConfig`) | `abort` | 취소 | 새 `configId`의 잠금 없음 → 기존 정상 로드 |
| 지도 파괴(`destroy`) | `abort` | 취소 | 모든 타이머 해제, 이후 요청 0 |

수동 재시도 세부:

- `busyUntil` 전에는 버튼을 비활성화한다.
- 실패하면 단계는 그대로 두고 `stageDue = now + delay(stage)`로 다시 설정한다. 수동 재시도는 화면을 보여 주는 기존 경로이고, 결과 판정도 기존 규칙이다(부분 표시 허용).
- 연타 방지: 실패 뒤 10 s 동안 버튼을 비활성화한다(`ponytail:` 고정값. 남용이 보이면 단계 연동).

### 3-7. 시험 횟수와 R1+ 예산 (지적 5)

- `trialLog`는 시험을 **시작할 때** 기록한다. 확정·실패·취소 모두 한 번이다. 30분이 지난 기록은 버린다.
- 30분 창에 3건이면 `trialFreeAt` 전까지 진단도 보내지 않는다(3-2). 진단이 성공해도 시험을 못 하는 낭비를 막는다.
- 기존 R1+ 부분 복구 예산(동시 2, 60초 8회, 카나리 60초 1회)과는 **서로 독립**이다.
  - 시험 타일은 `repairStarts`에 들어가지 않는다.
  - 진단·시험 중에는 `pumpRepairs()`가 새 복구를 시작하지 않는다(기존 `loading` 관문과 같은 방식의 `trialActive` 조건 추가).
  - R1+ 진행 중에는 시험을 시작하지 않는다(3-4-1).
- 확정 뒤 단계 초기화는 `stableUntil`(10분)이 지나야 한다.
  - 그 전에 같은 종류가 다시 잠기면 `stage = 직전 stage + 1`.
  - 기존 `recoveryAttempts.delete()`(`:997`, `:901`)는 즉시 초기화이므로 이 조건으로 바꾼다.

### 3-8. 429 (지적 6과 함께)

- 진단 429 → `busy`:
  - `busyUntil = now + clamp(RetryAfter, 30 s, 15분) + U(0, 15 s)`
  - `RetryAfter`가 없거나 읽을 수 없으면 60 s
  - 초 단위와 HTTP 날짜 형식을 모두 해석한다
- 확인된 사실: 현재 Worker는 `Retry-After`를 보내지 않고, `Access-Control-Expose-Headers`도 없다(`worker.mjs` `reply()`). 따라서 운영에서는 기본 60 s가 쓰인다. Worker를 바꾸지 않는 범위이므로 이 상태를 그대로 받아들인다.
- `busy`는 단계를 올리지 않는다. **연속 `busy` 3회째는 `fail`**(단계 +1)로 처리해 무한 재시도를 막는다. `ok` 또는 `fail`이 나오면 연속 횟수를 0으로 되돌린다.
- 화면 타일 429는 `<img>`라 코드를 알 수 없다. 기존 오류 수 판정을 유지한다(11/11 원칙).

### 3-9. 사용자 지도 선택 보존 (범위 제한)

- `savePreference`는 사용자 클릭(`setPreference`)에서만 부른다(지금과 같음).
  - 진단·시험·확정·전환·재잠금은 저장값을 쓰지 않는다.
  - 시험으로 고정한다(U19, O10).
- 사용자가 고른 OSM은 언제 골랐든 저장·유지된다. R4 보조 저장값은 만들지 않는다.
- 기존 저장값은 이주·초기화하지 않는다.

### 3-10. 상태 문구와 `getState`

- 자동 OSM 중:
  - 빠른 단계: "지도를 불러오지 못해 OSM으로 전환했어요"(기존)
  - 감시 단계: "브이월드 응답이 없어 OSM으로 보여 드려요 · 잠시 뒤 자동으로 다시 확인해요"
  - 시험 중: 문구를 바꾸지 않는다(깜빡임·반복 낭독 방지).
- `getState()` 추가 항목: `recoveryPhase`(`fast`/`watch`/`trial`/`null`), `attemptId`, `lastProbe`(`ok`/`busy`/`fail`/`aborted`/`null`), `nextAttemptInMs`, `busyInMs`, `trialsInWindow`, `stableInMs`

## 4. 요청량 — 실측과 조건부 추정

### 4-1. 실측 (11/27 VWorld 점검 중, 운영 사이트, 빈 프로필 Chrome)

| 측정 | 값 | 증거 |
|------|----|------|
| PC 1366×768 첫 로드 VWorld 요청 | 9건(응답 5, 전환으로 취소 4) | `fresh-load-1.json` |
| 모바일 390×844 첫 로드 | 4건(응답 3, 취소 1) | `dryrun-browser-20261127.json` |
| 60 s 자동 복귀 1회 | 9건(응답 5, 취소 4) | `fresh-load-1.json` |
| 첫 502 → OSM 표시 | 약 0.4 s | 같음 |

취소된 요청이 Worker·Lambda에 도달했는지는 **미확인**이다(S-2와 함께 CloudWatch로 확인).

### 4-2. 조건부 추정 (가정: 탭 1개 계속 보임, 화면당 PC 1366 = 9장, 1920×1080 = 최대 48장, 장애 중 모든 응답 실패)

| 상황 | 현재 | r3 |
|------|------|----|
| 6시간 지속 장애, 1366 | 첫 9 + 복귀 4×9 = 45, 15분 뒤 복귀 중단 | 첫 9 + 진단 4 + 감시 진단 약 22 = 약 35, 장애 종료 뒤 자동 복귀(진단 1 + 시험 9) |
| 같은 조건, 1920 | 48 + 4×48 = 240 | 48 + 4 + 약 22 = 약 74 |
| 진단만 성공하고 화면 실패(VWorld 부분 장애) 1시간, 1920 | 최대 4회 복귀(192) 뒤 중단 | 시험 ≤ 6회(30분 3회) × 48 = ≤ 288 + 진단 ≤ 10. 단 사용자 화면은 OSM 유지 |
| 1분 주기 깜빡임 1시간, 1920 | 회복 때마다 즉시 초기화 → 최대 약 60화면 ≈ 2,900 | ≤ 6화면 + 진단 ≈ ≤ 300 |
| 숨김 탭 | 복귀 요청 0(지금도), 시도 횟수는 소모 | 요청 0, 시도 미소모 |

이 수치는 운영 측정이 아니다. 구현 후 하네스 O2·O5·O8의 실측 건수로 대체한다.

## 5. 시험 계획

### 5-1. 기존 시험 유지·강화

| 묶음 | 기준 건수 | 변경 |
|------|-----------|------|
| 프런트 회귀(regression job) | 기존 전체 | 변경 없음 |
| 지도 장애 `faults-chrome.mjs` | 67(15 layout, 33 pc, 3 wide, 16 mobile), 그룹 4·29·34 | **삭제·완화 없음.** 아래 4사례는 단언 강화 |
| 부분 복구 `partial-repair.mjs` | 사례 19·중단 6, 검사 120·69 | 변경 없음. R1+ 동작 불변을 이 묶음으로 확인 |
| 단위 `test_basemap_controller.mjs` | 기존 전체 | 기존 단언 유지, 새 사례 추가 |
| 검증기 회귀 `test_basemap_case_verify.mjs` | 기존 전체 | 유지 + V1~V5 |

강화하는 4사례(`pc-recovery` 그룹). 기존 단언은 모두 남기고 아래를 추가한다.

| 사례 | 추가 단언 |
|------|-----------|
| `limit_window_then_recovery` | 60 s 시점 요청 = 진단 1(`fetch`) → 시험 화면. 확정 전 OSM 표시 유지 |
| `outage_recovery_backoff` | 60 s 시점 요청 = 진단 **정확히 1건**, `<img>` 0건. 다음 시도 전 요청 0 |
| `user_osm_during_recovery_wait` | OSM 선택 뒤 진단 0, 복귀 타이머 0 |
| `recovery_attempt_with_zoom_and_pan` | 시험 중 이동 시 묶음 재판정, 시험 1회만 기록 |

이 4사례는 `file://` + CDP 가로채기 환경이다. 진단 `fetch`는 이 환경에서 오리진이 `null`이다. 그래서 하네스의 가로채기 응답에 `Access-Control-Allow-Origin: null`을 **이 4사례에만** 추가한다(운영 Worker와 다른 점은 5-2 하네스가 보완). 기존 화면 타일 응답은 그대로 둔다.

### 5-2. 새 교차 오리진 하네스 `outage-origin.mjs` (지적 7)

구성:

- **페이지 서버**: `http://127.0.0.1:<A>`. 저장소 루트의 `index.html`과 assets를 정적으로 제공한다. 페이지 오리진은 실행 내내 고정해 localStorage를 유지한다.
- **모의 Worker**: Node `https` 서버 `127.0.0.1:<B>`
  - Chrome에 `--host-resolver-rules="MAP birdmap-vworld-tiles.birdmap-vworld-isolated.workers.dev 127.0.0.1:<B>"`와 `--ignore-certificate-errors`(시험 프로필 한정)를 준다.
  - 운영 엔드포인트 URL이 바뀌지 않으므로 `cleanEndpoint()` 허용 목록을 건드리지 않는다.
  - 인증서는 실행 때 `openssl req -x509`로 임시 생성한다(Ubuntu 러너·Git for Windows에 있음). 저장소에 키를 커밋하지 않는다. `openssl`이 없으면 **실패**로 끝낸다(건너뛰기 금지).
- **모의 Worker 응답 규칙**(운영 `reply()` 재현):
  - `Cache-Control`·`CDN-Cache-Control`·`Cloudflare-CDN-Cache-Control: no-store`, `Vary: Origin, Referer`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`
  - `Access-Control-Allow-Origin`은 **설정된 허용 오리진과 요청 Origin이 같을 때만**(운영 `allowedSource()`와 같은 Origin/Referer 검사). 기본 허용 오리진 = 페이지 서버 오리진
  - `Retry-After`·`Expose-Headers`는 기본으로 보내지 않는다(운영 재현). O9b만 보낸다(Worker W4 가정)
- **OSM**: `tile.openstreetmap.org`도 같은 방식으로 로컬 HTTPS 모의에 연결한다(외부 요청 0).
- **요청 구분**: 모의 서버가 요청마다 `Sec-Fetch-Dest`(`empty` = 진단 `fetch`, `image` = 화면 타일), `Sec-Fetch-Mode`, `Origin`을 기록한다. CDP `Network.requestWillBeSent.type`(`Fetch`/`Image`)과 대조한다.
- **가상 시계**(지적 8): `Page.addScriptToEvaluateOnNewDocument`로 페이지의 `setTimeout`/`clearTimeout`(지연 ≥ 20 s인 것만), `Date.now`, `performance.now`를 하네스 제어 시계로 감싼다.
  - 하네스의 `advance(ms)`는 모의 서버 대기 요청이 0이고 시험 레이어 묶음이 끝났을 때만 시계를 옮긴다. 그리고 만기 타이머를 순서대로 실행한다.
  - 20 s 미만 타이머(지도 애니메이션·묶음 마감·정착)와 `requestAnimationFrame`은 실제 시간이다.
  - 운영 코드에는 시계 주입점을 만들지 않는다(이미 `global.setTimeout`·`global.performance`를 씀).
  - 6시간 장애도 실제 수십 초로 끝난다.

사례(12건, `cases.json` `outage` 묶음, 1366×768. O7만 모바일 390×844 추가):

| # | 사례 | 조작 | 합격 기준 |
|---|------|------|-----------|
| O1 | CORS 정상 | 장애 → 60 s → 모의 200 | 진단 요청 `Sec-Fetch-Dest: empty`, `Origin` = 페이지 오리진, CORS 성공. 이어서 `image` 요청으로 시험 → 확정. 콘솔 CORS 오류 0 |
| O2 | 6시간 장애(가상) | 502 지속 | 빠른 4회·감시마다 `empty` 정확히 1건, `image` 0건. 감시 간격 900~1080 s. 총 진단 수 = 예측값 ±1 |
| O3 | 이미지 검증 | 진단만 차례로 200 `text/plain` / HTML / 잘린 PNG / 0바이트 / 64×64 PNG / 3 MiB PNG(`Content-Length` 있음·없음) / 302 → 공지 | 전부 `fail`, 시험 0. 3 MiB는 모의 서버 송신 바이트 ≤ 2 MiB + 1청크(스트림 중단 확인) |
| O4 | 캐시 오판(부분 장애) | 진단 4장만 200, 나머지 502 | 시험 레이어 판정 < 90% → OSM 계속 표시(VWorld `opacity 0` 유지·제거), 단계 +1, 저장값 불변. 진단 응답 `fromDiskCache=false`·`fromServiceWorker=false` |
| O5 | 경계 90% | 화면 n칸 중 정확히 ⌈0.9n⌉ 성공 / ⌈0.9n⌉−1 성공 | 앞은 확정, 뒤는 OSM 유지 |
| O6 | 늦은 응답 | 진단 응답을 9 s 지연, 그 사이 다른 종류 선택 → 원래 종류 | 첫 진단 `abort` 확인(모의 서버 연결 끊김). 늦은 응답이 상태를 바꾸지 않음. 동시 진단 ≤1 |
| O7 | 숨김·온라인 우회 시도 | 장애 후 `visibilitychange` 숨김/보임 10회, `offline`/`online` 10회를 `nextAt` 전에 반복 | `nextAt` 전 요청 0. 보인 뒤 1 s에 최대 1건 |
| O8 | 깜빡임 장애 | 200/502를 가상 1분 주기로 2시간 | 30분 창 시험 ≤3, 시험 시작 기록 = 실제 시험 수(실패·취소 포함), R1+ 동시 ≤2·60초 ≤8 유지 |
| O9 | 429 | (a) 기본: 진단 429 ×2 → 200. (b) `Retry-After: 120` + Expose. (c) 429 지속 | (a) 60~75 s 간격, 단계 불변. (b) 120~135 s. (c) 3회째 `fail`, 이후 단계 간격 |
| O10 | 저장값 지속 | 정상 중 OSM 선택 → 새로고침 → 장애·복구 반복 → 새로고침 | 매번 OSM, 진단 0. localStorage `osm` 유지. 자동 동작 중 storage 쓰기 0(`Storage.setItem` 감시) |
| O11 | 하이브리드 | (a) 위성 502 + 글자층 200. (b) 위성 200 + 글자층 502 → 200 | (a) 위성 확정 전 글자층 요청 0, OSM 유지. (b) 위성 표시 유지, 글자층만 시험·확정, 시험 2회 기록 |
| O12 | 다중 탭·CORS 거부 | (a) 같은 프로필 탭 3개, 장애 지속. (b) 허용 오리진 불일치 | (a) 진단 간격마다 탭당 ≤1, 탭 A의 OSM 선택이 새로 연 탭 D에 반영되고 B·C 현재 화면은 불변. (b) 진단은 CORS 실패 → `fail`(예외 없이), 화면 `<img>`는 로드되지만 자동 확정 없음 → 문서화된 한계로 기록 |

O12(b)는 "Worker가 Origin 정책을 바꾸면 자동 복귀가 멈춘다"는 것을 시험으로 고정하는 사례다. 운영 Worker는 `https://wooil1964.github.io`를 허용하므로 현재는 해당 없음(11/27 실측 ACAO 일치).

### 5-3. 단위 시험 `test_basemap_controller.mjs` (가짜 타이머·가짜 fetch)

| # | 내용 |
|---|------|
| U1~U4 | 빠른 4단계 → 감시 전환, 지터 범위, `lastAttemptAt` = 실제 송신 시각 |
| U5~U8 | 시험 판정: 확정 / 90% 미만 실패 / `outage` 실패 / 30 s 취소. 각각 OSM 표시·단계·레이어 정리 |
| U9·U10 | 이미지 검증 분기, 2 MiB 스트림 중단(가짜 reader) |
| U11~U14 | 시도 식별자: 늦은 응답 무시, 선호 변경 `abort`, 파괴 뒤 요청 0, 설정 변경 |
| U15·U16 | 시험 예산 30분 3회(실패·취소 포함), R1+ 상호 배제 |
| U17·U18 | `nextAt` 통일: 숨김·온라인 반복으로 앞당겨지지 않음, 오프라인 잠금 예외(A-4) |
| U19 | 자동 동작 전 과정 `storageWrites` 0 |
| U20 | 10분 안정 전 재잠금 → 단계 +1, 안정 뒤 → 0 |

### 5-4. 검증기·CI (지적 8)

- `cases.json`: `"outage": { "cases": [O1…O12 + O7 모바일 = 13 id] }` 추가. `about` 문구 갱신.
- `basemap_case_verify.mjs`:
  - `TOTALS.outage = 13`
  - 새 모드 `outage <dir>`(`<dir>/outage.json`, 커밋 SHA 일치, 사례 정확히 1회, 전부 통과, 0건 실패)
  - `all`은 `outage` 검증 결과(`verified.json`)를 **필수**로 요구
  - 기존 `TOTALS`·`SUMMARIES`·`GROUPS` 값은 바꾸지 않는다
- `test_basemap_case_verify.mjs`(기존 테스트 유지):
  - V1 목록 건수 13 고정
  - V2 완전 통과 수락
  - V3 누락·중복·예상 밖 id 거부
  - V4 다른 커밋 결과 거부
  - V5 `all`에서 outage 산출물 없으면 실패
- CI:
  - job `basemap-outage`(ubuntu, Chrome·openssl, `node docs/basemap-fast-switch/outage-origin.mjs . .ci-results/basemap-outage/outage.json`) → `basemap_case_verify.mjs outage` → 산출물 업로드
  - `basemap-verify.needs`에 추가
  - 다른 job과 병렬
  - 목표: job ≤ 5분(가상 시계). 현재 임계 경로(gps-browser, 전체 9:40)를 넘지 않음 → 전체 시간 증가 ≤ 1분
  - 이 목표를 넘으면 PR에서 실측과 함께 보고
- 병합 기준(11/27 관리자 결정): main 대상 PR의 CI job **전부** 성공. 새 job 포함.

### 5-5. 로컬 사전 검증(구현 승인 후)

```bash
PYTHONUTF8=1 CHROME_PATH="C:/Program Files/Google/Chrome/Application/chrome.exe" <프런트 회귀 + 단위 + faults 3그룹 + partial-repair + outage + 검증기 회귀를 한 명령으로>
```

실패하면 원인을 찾아 해당 묶음만 다시 돌린다. 같은 시험을 반복하지 않는다.

### 5-6. 운영 반영 뒤(별도 승인)

`post-maintenance-check.mjs` 1회. S-2 해소 뒤 1주 Lambda `Invocations`·`Url5xx`를 반영 전 1주와 비교한다.

## 6. 위험과 남은 미확인

| 구분 | 내용 | 대응 |
|------|------|------|
| 위험 | 시험 레이어(`opacity 0`)도 화면 한 장만큼 요청한다(부분 장애 시 최대 30분 3회) | 4-2 상한. 사용자 화면은 OSM 유지 |
| 위험 | Leaflet 내부(`_viewTiles`, `bounds`)에 의존 | 기존 faults의 Leaflet 1.9.3 내부 함수 존재 검사 유지 |
| 위험 | 가상 시계가 실제 브라우저 타이머 조절(숨김 탭 1분 묶음 등)을 재현하지 못함 | 숨김은 O7(이벤트 기준)로 확인. 실제 브라우저 조절은 시각을 늦출 뿐이므로 규칙상 안전 |
| 위험 | 구형 Safari(<14.1) 스트림 미지원 시 진단 불가 → 감시 지연 | 수동 재시도·새로고침으로 복구 가능. 영향 범위 미측정 |
| 미확인 | 취소된 요청의 Worker·Lambda 도달 비율 | S-2(CloudWatch) |
| 미확인 | 진단 타일 4장 좌표 | 구현 때 확정·고정 |
| 별도 관리 | S-1 운영 Lambda 코드 불일치 가능성, S-2 CloudWatch 미확인 | 이 설계와 무관(Worker 응답만 사용) |

## 7. 이번 작업 상태

- 추가: 이 문서 1개(미커밋). 코드·설정 변경 없음
- 점검 종료 후 운영 확인(`post-maintenance-check.mjs`): 00:05 KST 1회 실행 예약 중(백그라운드), 결과는 별도 보고

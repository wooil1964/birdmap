# PR #119 제보자 본인 철회 · 조석 자동 갱신 장애 독립 검증

- 작성: Claude Code (Opus 5.5), 2026-12-03 KST
- 성격: 읽기 전용 독립 검증. 저장소 소스·테스트·워크플로 수정, 병합, 배포, D1·설정 변경 없음.
- 기준: main `ec5fe182` (origin/main), PR #119 HEAD `eb12d7b1` (Draft, main보다 뒤처짐, 충돌 없음)
- 검증 작업 공간: 별도 worktree(스크래치 폴더). 독립 테스트 파일도 스크래치 worktree에만 존재.

## 1. 종합 판정

- **PR #119 코드: 조건부 적합.** 보안·원자성 결함(P0~P2)은 찾지 못했다. P3 7건.
- **병합·운영 배포: 현재 불가.** 조석 자동 갱신이 교착 상태이고, PR CI의 `regression` 작업에서 Worker·D1·Chrome 보안 단계 11개가 실행되지 않았다(건너뜀).
- **조석 장애: P1(운영).** 자동 복구되지 않는 구조적 교착. 2026-12-04 00:00 KST부터 조석 대상 104곳 중 76곳이 오늘 조석을 표시하지 못한다.

## 2. 조석 장애의 근본 원인 (확인된 사실)

실행 순서(UTC → KST):

| 시각(KST) | 실행 | 결과 |
|---|---|---|
| 12/02 03:02 | 일간 갱신 | `tide_today.json` date=12-02, tomorrow=12-03 커밋 |
| 12/02 22:03 | 일간(지연 실행) | 자료 완전 → 건너뜀 |
| 12/03 00:09 | **월간(run 46911194054, 지연된 예약 실행)** | windowStart=**12-03** 커밋(16081a5) |
| 12/03 01:39 | 일간(00:05 예약분, 94분 지연) | **사전 테스트 실패** |
| 12/03 03:26, 08:19 | 일간 | 같은 단계 실패(#460, #461) |

원인:

1. `.github/workflows/update-tide.yml:63-68` 의 "Test tide reliability" 단계가 **새 자료를 만들기 전에** `node --test .github/scripts/test_tide_fallback.mjs` 를 실행한다.
2. 그 안의 `test_tide_fallback.mjs:356-370` 은 고정 fixture가 아니라 **저장소에 커밋된 실제 `tide_today.json`·`tide_month.json`** 을 읽어 "daily.date 날짜의 월간 행이 1건 이상 있어야 한다"를 검사한다.
3. 일간이 하루 묵은 상태(12-02)에서 월간이 먼저 새 창(12-03~)으로 커밋되면 이 불변식이 깨진다. 이 불변식을 되돌릴 수 있는 유일한 경로(일간 재생성)가 바로 이 테스트 뒤에 있으므로 **순환 의존 → 영구 교착**이다.
4. 수동 실행(`workflow_dispatch`)도 `needed=true` 로 같은 테스트를 먼저 돌리므로 복구되지 않는다. 월간은 계속 앞으로 이동하므로 시간이 지날수록 나빠진다.
5. 같은 테스트가 `publication-security-ci.yml:107`(`test_*.mjs`)에도 포함되어, main 자료 상태가 **무관한 모든 PR의 CI를 실패**시킨다(PR #119의 7/8 원인).

독립 재현(스크래치 복사본, 자료 날짜만 이동한 합성 사례):

| 사례 | daily | month 시작 | 결과 |
|---|---|---|---|
| A 실제 상황 | 12-02 | 12-03 | 실패 |
| B 일간 먼저 생성 | 12-03 | 12-03 | 통과 |
| C 연말→연초 | 12-31 | 01-01 | 실패 |
| D 연말 정상 순서 | 12-31 | 12-31 | 통과 |
| E 월말→월초 | 01-31 | 02-01 | 실패 |

- 월말·월초·연말·연초에 **특유의** 날짜 계산 오류는 없다(Python `datetime.now(KST)`+`timedelta`, 프런트 `Intl … Asia/Seoul`, 테스트 `+09:00` 고정). 재발 조건은 날짜 경계가 아니라 **"일간이 갱신되기 전에 월간이 커밋되는 모든 날"** 이다. 일간이 API 장애로 하루 실패한 뒤 다음 월간이 돌아도 같은 교착이 생긴다.
- KST/UTC: cron은 UTC이고 주석 환산은 맞다. 다만 Actions 예약 실행이 수 시간~하루 지연되어(월간이 03:15 예정인데 00:09에 실행) **순서 보장이 없다**.

사용자 영향(확인):
- 12/03: 일간 12-02 파일의 `tomorrow`(12-03) 값으로 104곳 모두 표시(`index.html` `tideTodayForSite` 2단계).
- **12/04 00:00 KST부터**: 월간 자료가 있는 28곳만 "월간 조석표 기준 · 갱신 지연" 표시, 월간 대상이 아닌 **76곳은 "오늘 조석자료를 불러오지 못했습니다"**. 프런트 월간 대체는 site id 기준(`monthTideForSite`)이라 관측소 공유가 안 된다.

기존 정상 자료 보존: 보존된다. 일간·월간 모두 검증 단계가 끝난 뒤에만 커밋하며 러너는 일회성이다. `update_tide.py` 는 임시 파일 후 교체로 원자적으로 쓴다. API 장애·부분 응답은 이전 내일 값 → 같은 날 이전 값 → 월간 순 대체, 월간은 7일 이내 캐시 재사용으로 흡수한다(현재 월간 partial, 실패 관측소 3곳이어도 12/03~05 28/28 사용 가능).

## 3. 조석 장애의 영구 해결 방안 (수정 제안, 미적용)

테스트 삭제·기준 완화·날짜 강제 변경 없이, **검증 대상을 "기존 자료"에서 "새로 만든 후보 자료"로 옮기고, 두 파일이 커밋 시점마다 일관되게** 만든다.

1. `update-tide.yml`: `node --test .github/scripts/test_tide_fallback.mjs` 줄을 사전 단계에서 빼서 **"Check tide_today freshness" 뒤, "Commit updated tides" 앞**의 새 단계로 옮긴다(Python 코드 테스트는 사전 단계에 둔다). 단언문은 그대로이고 새 일간(오늘) + 현재 월간에 적용된다. 월간 windowStart ≤ 오늘이 항상 성립하므로 순서가 바뀌어도 자기 복구된다.
2. `update-tide-month.yml`: "Validate tide_month.json" 뒤에 같은 `node --test .github/scripts/test_tide_fallback.mjs` 를 추가해, **일간과 어긋나는 월간은 커밋하지 않는다**(기존 월간 유지 → 31일 창이라 대체 자료 유지). 다음 일간 갱신 뒤 다음 월간 실행에서 정상 반영. 이것으로 main에 어긋난 쌍이 올라가지 않아 무관한 PR CI가 깨지지 않는다.
3. (선택) 월간 작업 시작 시 `update_tide.py --check-current || update_tide.py` 로 일간을 먼저 갱신하고 두 파일을 한 커밋으로 올리면 월간 지연도 없앨 수 있다. KHOA 요청이 하루 약 40회 늘고, 일간 검증 단계를 월간 작업에 복제해야 하므로 1·2 적용 후 필요할 때만.

부작용 검토:
- JS fixture 테스트가 API 호출 뒤에 실행되어, 코드 회귀 시 KHOA 요청 약 40회를 쓴 뒤 실패한다(커밋은 막힘). 영향 미미.
- 2번은 일간이 장기 장애일 때 월간 갱신도 멈춘다. 기존 월간 31일 창이 대체 역할을 하므로 표시 손실은 없고, 1번으로 일간이 자기 복구되면 함께 풀린다.
- 1번을 main에 반영하면 `paths` 조건(`.github/workflows/update-tide.yml`)으로 일간이 즉시 실행되어 12-03 자료가 만들어진다(재현 사례 B로 통과 확인). **12/04 00:00 KST 전 반영 권장.**
- (별건) 76곳은 월간 대체 대상이 아니어서 일간이 하루만 멈춰도 표시가 사라진다. 범위 밖, 후속 검토 대상.

## 4. PR #119 보안 검증 결과

| 항목 | 결과 | 근거 |
|---|---|---|
| 코드 생성 | 적합 | `index.html` `publicationNonce()`×2 = `crypto.getRandomValues` 32바이트(256비트) |
| 서버 저장 | 적합 | `report-withdrawal.js` `proof()` = SHA-256('birdmap:report-withdrawal:v1:'+code), `report_owner_proofs`에 해시만. 원자료 `INPUT_KEYS`에 코드 없음 |
| 소유권 확인 | 적합 | `report_id AND proof_hash` 일치만 인정. 없는 id·타인 코드 모두 같은 403(존재 여부 노출 없음) |
| 닉네임·접수번호·별칭 우회 | 없음 | 독립 I1: 코드 없이 reporter·request_id만 → 401, 대문자 변형 → 401, 교차 코드 → 403 |
| URL·로그·공개 API 노출 | 없음 | 코드는 POST 본문만, 접수증은 `ownerWithdrawal:true`만, 알림 로그는 id만 |
| 무차별 대입 | 계산상 불가, 제한은 없음 | 2^256. 독립 I2: 40회 연속 오답 모두 403, 제한 없음(P3-2) |
| 다른 기기·브라우저 | 가능 | 전체 코드(`접수번호.64hex`) 입력 시 서버 검증만으로 처리 |
| 분실 안내 | 미흡(eb12d7b 기준) | 대화상자에 복사 권고만 있고 분실 시 관리자 문의 안내 없음. 보완 커밋 5b1cb4d는 원격에 없어 확인 불가 |

## 5. 데이터 무결성 검증 결과

- 승인 대기·승인 완료·관리자 반려 제보 철회: 가능, `previous_status` 기록(독립 I6, 네이티브 D1).
- 관리자 승인과 철회 경합: D1 batch 직렬화 + `checklists.revision` 낙관적 검사 + `report_owner_keep_withdrawn` 트리거로 최종 상태는 항상 철회(Codex 테스트, 네이티브 D1 재현).
- 중복 철회: 동시 3회 모두 200, 철회·감사 행 각 1건(네이티브 D1).
- 원자성: batch 내 assertion으로 checklists·reports 동시 반영, 인위 장애 시 전체 롤백(Codex 테스트 재현), `transaction_assertions` 잔여 0.
- 관리자 복구: 사유 필수, `pending`·`pending_public=0`, reports·checklists 일치, 기존 코드 폐기(409).
- 감사 기록: 철회·복구 원장 UPDATE/DELETE 트리거로 불변(네이티브 D1에서 DELETE 차단 확인). 원본 종·좌표 보존.
- 롤백 안전: 기능 플래그를 끈 뒤에도 트리거가 재승인을 막는다(독립 I3). 원시 SQL 재승인도 네이티브 D1에서 차단.

## 6. 기존 기능 영향

- 플래그 꺼짐(기본) 시 추가 열은 `NULL/0`, 탐조 이슈 대체 질의 미실행 → 기존 동작과 같다(코드 확인).
- 공개 지도·검색·기여자 집계·탐조 이슈 카드 보존: Codex 테스트에서 검증, 로컬 재현 통과.
- 보호종·가림 위치: 철회된 지점에 붙은 자식 중 보호종·가림 부모의 자식은 지도에 새 위치를 만들지 않는다(독립 I5, 둘 다 표시 안 됨). 일반종 자식만 0.1도 격자점으로 표시.
- PC·모바일: Chrome 1366×800·375×812 pending-ui 55/55 통과(철회 취소·확인 4건 포함).
- D1 마이그레이션 0013: 기존 표 변경 없이 표 3개·트리거 6개 추가. 네이티브 workerd D1에서 적용·동작 확인. 운영은 기존 관례대로 `execute --file`.
- **PR CI는 기존 기능 회귀를 보증하지 못한 상태**: `regression` 작업이 조석 테스트에서 멈춰 Worker·SQLite 보안, 날씨 프록시, Python 계약, Chrome 공개 보안·느린 CDN·통계·현장 소식, 네이티브 D1 단계가 건너뛰어졌다.

## 7. 발견된 결함과 심각도

| ID | 심각도 | 위치 | 발생 조건·재현 | 권고 |
|---|---|---|---|---|
| T-1 | **P1(운영, PR 무관)** | `.github/workflows/update-tide.yml:63-68`, `.github/scripts/test_tide_fallback.mjs:356-370`, `update-tide-month.yml`(쌍 검증 없음) | 일간 갱신 전에 월간 커밋 → 일간 사전 테스트 영구 실패. 재현: main에서 `node --test .github/scripts/test_tide_fallback.mjs` | 3장 1·2 |
| C-1 | P2(절차) | PR #119 CI run 46983773554 `regression` | 7단계 실패 후 8~19단계 건너뜀 | 조석 복구 후 전체 CI 재실행, 8/8과 건너뜀 0 확인 |
| P3-1 | P3 | `index.html` `submitReport` 실패 분기(`forgetReportWithdrawal` on 4xx) | 첫 요청이 서버에서 처리 중일 때 재전송이 429·CAPTCHA 오류 등 4xx를 받으면 코드 삭제 → 첫 요청이 커밋되면 코드 영구 분실(추정, 드묾) | 400 형식 오류에만 삭제하거나, 삭제 전 `/status` 로 미접수 확인 |
| P3-2 | P3 | `public.js` `/reports/:id/withdraw` 경로 | 인증 없는 엔드포인트가 요청마다 D1 조회, 속도 제한 없음, 공개 읽기 차단 중에도 열림. 독립 I2 | 제출과 같은 IP 해시 속도 제한 재사용 |
| P3-3 | P3 | 철회 후 `dedupe_hash` 유지(`public.js` 접수 경로) | 수정 재접수가 "같은 … 제보가 이미 접수되어 있습니다"(409)로 거부. 독립 I4 | 의도된 설계(README). 철회된 행이면 안내 문구를 구분 |
| P3-4 | P3 | `admin-actions.js` `restore-owner-withdrawal` | 관리자 반려 후 철회된 제보를 복구하면 `pending`으로 감(이전 상태 무시). 독립 I6 | 관리 화면에 `previous_status` 표시 또는 반려였으면 반려로 복구 |
| P3-5 | P3 | `public.js` `handleStatus` | 접수번호만 알면 `withdrawn` 노출. 승인 제보 id는 `/reports/approved`에 공개 → 제3자가 "본인 철회" 사실 확인 가능. 독립 I7 | 코드 없는 조회에는 `rejected/not_published` 로 응답 |
| P3-6 | P3(추정, 미재현) | `birding-issues.js` `birdingIssueWithdrawalAlternatives`·`replacementObservations` | `region:*` 자리는 그날 전국 제보를 조인. 501행 이상이면 대체 전체가 조용히 빈 배열 | 지역 조건을 질의에 넣거나 초과 시 해당 자리만 제외 |
| P3-7 | P3 | `index.html` `loadReportWithdrawalReceipts` | 코드가 localStorage 평문. `wooil1964.github.io` 는 같은 계정의 모든 Pages 저장소가 같은 출처이고, 공용 PC 다음 사용자가 철회 가능 | 안내 문구에 공용 기기 주의 추가, 철회 후 즉시 삭제는 이미 구현 |

참고(결함 아님): 가림 위치 부모가 철회되면 그 일반종 자식도 지도에서 사라진다(승인 상태·집계는 유지). 안전 쪽 설계.

## 8. 독립 테스트 결과

| 테스트 | 대상 | 결과 |
|---|---|---|
| reports-api 전체(`node --test`) | eb12d7b | **521/521 통과** |
| 독립 Worker 시나리오 I1~I7 | eb12d7b, SQLite 대역 | **7/7 통과**(관찰 사항 P3-2~P3-5) |
| 네이티브 D1(workerd, miniflare 5.20261019.1-beta) 철회 흐름 | eb12d7b | **17/17 통과** |
| Chrome pending-ui(PC·모바일) | eb12d7b | **55/55 통과** |
| `test_tide_fallback.mjs` | main ec5fe182 | 20 통과 1 실패(재현) |
| `test_tide.py` | main | 22 실행 OK(1 skip) |
| 조석 순서 시뮬레이션 A~E | main 자료 복사본 | 순서 의존 확인 |
| CI 건너뛴 단계: 프런트 회귀 `test_*.mjs`(Chrome) | eb12d7b 자체 자료 | **723/723 통과**(PR 브랜치의 조석 자료는 일관됨) |
| CI 건너뛴 단계: Chrome 공개·동의 보안 | eb12d7b | **157/157 통과** |
| CI 건너뛴 단계: 제보자 통계 Chrome | eb12d7b | **135/135 통과** |
| CI 건너뛴 단계: 현장 소식 종료·일반 제보 Chrome | eb12d7b | **60/60 통과** |
| CI 건너뛴 단계: 날씨 프록시 | eb12d7b | **36/36 통과** |
| 미실행 | — | 느린 CDN(1024px) Chrome, Python 계약 묶음, 정상 추천 서명, 기존 네이티브 D1 묶음(native fence·CAS·cap·duplicate 등), 섬 검색 Chrome |

로컬 실행 환경: Windows, Node 24.18.0, Chrome 안정판, playwright-core 1.62.1, 기존에 검토·캐시된 CDN 의존성 재사용(새 다운로드 없음). CI(Ubuntu)와 환경이 달라 CI 통과를 대신하지 않는다.

재실행 스크립트(이 폴더 `scripts/`): `zz-independent-withdrawal.test.mjs`(PR worktree의 `reports-api/test/`에 복사 후 `node --test`), `zz-native-withdrawal.mjs`(`reports-api/`에 복사 후 `node zz-native-withdrawal.mjs <miniflare node_modules>`), `tide_sim.py`(`python tide_sim.py <main 체크아웃> <작업 폴더>`). 저장소 테스트 스위트에는 추가하지 않았다.

## 9. Codex 판단에 대한 동의·이견

- 동의: PR CI 실패의 직접 원인은 PR 코드가 아니라 조석 자료 불일치다(실패 로그상 해당 1건뿐).
- 동의: 서버는 해시만 저장하고 접수번호·닉네임으로 소유권을 추정하지 않는다. 원자성·경합·복구 설명이 구현과 일치한다.
- 이견 1: "8개 중 7개 통과"는 실제보다 낙관적이다. 실패한 `regression` 작업에서 **PR의 핵심인 Worker·D1·Chrome 보안 단계 11개가 실행되지 않았다.**
- 이견 2: "조석 자료가 맞는 main 확인 뒤 반영"은 기다려도 오지 않는다. 교착은 자동으로 풀리지 않으며 수동 실행도 실패한다. 워크플로 수정이 선행되어야 한다.
- 확인 불가: Worker 522건·Chrome 59건은 원격에 없는 5b1cb4d 기준이라 검증하지 못했다. 원격 HEAD eb12d7b에서는 521건·55건을 재현했다.

## 10. 추가 수정 권고

1. (최우선, 별도 승인) 3장 1·2 조석 워크플로 수정. 12/04 00:00 KST 전.
2. 5b1cb4d 푸시 후 main 최신화, 전체 CI 8/8 + 건너뜀 0 확인.
3. P3-1·P3-2·P3-5는 운영 전 반영 권장, 나머지는 후속.

## 11. 병합·운영 배포 가능 여부

현재 **병합·배포 불가**. 조건: (1) 조석 교착 해소와 main 일간·월간 정상화, (2) 보완 커밋 반영 후 PR 전체 CI 8/8(건너뜀 없음), (3) 운영은 README 순서대로 D1 백업 → 0013 `execute --file` → 두 Worker → 플래그 → Pages, 각 단계 롤백 지점 기록.

## 12. 미확인 사항·검증 한계

- 5b1cb4d(분실 안내, 새 브라우저 사용, 보호종 테스트) 미확인. 원격·로컬 어디에도 없음.
- 운영 D1에서 0013 적용 여부·호환성은 미확인(로컬 workerd만 확인). 운영 D1 읽기도 하지 않았다.
- 실기기(Android·iOS) 미확인. Chrome 에뮬레이션만.
- P3-1·P3-6은 코드 분석 기반 추정이며 재현하지 않았다.
- 조석 수정안은 시뮬레이션으로만 확인했고 실제 워크플로에서 실행하지 않았다.
- 월간 실행이 00:09 KST에 시작된 정확한 예약 원인(어느 cron의 지연인지)은 GitHub 쪽 정보로 확정하지 못했다.

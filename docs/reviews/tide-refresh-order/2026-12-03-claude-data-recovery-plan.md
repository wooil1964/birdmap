# 조석 운영 자료 긴급 복구 검토 및 PR #120 정상화 계획

- 작성: Claude Code (Opus 5.5), 2026-12-03 11:55~12:30 KST
- 성격: 검토·계획만. main, PR #119, Codex 브랜치, 운영 D1·Worker는 변경하지 않았다.
- 기준: main `ec5fe18`, 후보 자료 `d6550bc`(PR #120 브랜치, github-actions 봇 커밋, run 47010102199)

## 1. 결론

- **자료 전용 긴급 복구는 가능하다.** `d6550bc`의 `tide_today.json`·`tide_health.json` 두 파일만 main에 올리면 된다. 실제 KHOA 응답으로 만든 자료이고, 독립 재검증 16항목을 모두 통과했다(초판의 "17항목"은 집계 오류).
- **복구 커밋은 사람이 올려야 한다.** main 워크플로는 새 자료를 만들기 전에 검사부터 돌려서 교착 상태다. 그래서 Actions 봇이 스스로 main에 올리는 경로가 없다.
- **보호 규칙을 해제하거나 CI를 우회하는 일은 없다.**
  - main에는 브랜치 보호와 ruleset이 없다(API 확인: `protected:false`, rulesets `[]`). 해제할 규칙이 처음부터 없다.
  - 자동 갱신도 PR CI 없이 main에 직접 올린다. CI의 기준 파일 계약은 PR이 이 자료 파일을 바꾸지 못하게 막는데, 이는 자료가 PR이 아니라 직접 push로 들어오도록 설계됐다는 뜻이다.
- **PR CI 8/8은 복구 뒤에만 가능하다.**
  - 지금은 main의 일간(12-02)과 월간(12-03부터)이 어긋나 있다. 자료를 담지 않은 PR은 실자료 조석 검사(regression 7단계)에서 실패한다.
  - 자료를 담은 PR은 기준 파일 계약(11단계)에서 실패한다.
  - main 자료가 정상화되면 PR #120은 자료 변경분을 뺀 상태로 두 검사를 모두 통과할 수 있다.

## 2. 후보 자료 재검증

도구: `verify_recovery_data.py d6550bc origin/main`(이 폴더). 읽기만 하고, 쓰는 곳은 임시 폴더뿐이다.

| # | 항목 | 결과 |
|---|---|---|
| 1 | 최신성 검사(`update-tide.yml`과 같은 코드) | PASS (12-03 / 12-04) |
| 2 | `daily_output_is_complete` | PASS |
| 3 | status, tomorrowStatus | 둘 다 ok |
| 4 | 실패·대체·미제공 | 0 / 0 / 0 |
| 5 | 탐조지 id와 `update_tide.py` 대상 해석 결과 | 104 = 104 |
| 6 | 탐조지 id와 현재 main `tide_today.json` id | 일치(누락·추가 없음) |
| 7 | 관측소 코드와 `tide_station_mapping.json`(오늘·내일 모두) | 불일치 0 |
| 8 | 탐조지별 내용 | 이상 0건. 시각 형식·정렬, 수위 숫자, 시각과 수위 개수 일치, 만조·간조 교대, 하루 2~5회, stale 없음, 출처 KHOA |
| 9 | 오늘 자료와 main이 어제 내일 자료로 받은 12-03 예보 | 104곳 모두 동일 |
| 10 | 월간 창 | 12-03~01-02, 오늘 포함 |
| 11 | 월간 대상 28곳 | 모두 일간 대상에 포함 |
| 12 | 일간과 월간 같은 날짜 행 | 56건(28곳 × 2일) 비교, 차이 0. 오늘 행이 없는 월간 탐조지 0 |
| 13 | `tide_health.json`을 후보 쌍에서 다시 계산한 값 | checkedAt 외 모든 필드 일치 |
| 14 | health 날짜·상태와 `tide_today.json` | 일치, ok |
| 15 | `test_tide_fallback.mjs` 전체, 복구 후 main이 가질 정확한 쌍 | 21/21 |
| 대조군 | 현재 main 자료 쌍에 같은 도구 실행 | 7항목 FAIL(최신성, 완전성, 월간 불일치, 실자료 검사 20/21 등). 도구가 실제로 이상을 걸러낸다 |

참고 사항:
- main 월간은 `status: partial`이다. 실패 관측소 3곳, 오래된 캐시 3건이 있다.
- 이는 기존 main 상태이고 복구 범위 밖이다. 오늘 행은 28곳 모두 있다.

## 3. 경합·덮어쓰기 위험

### push로 실행되는 작업
- `tide_today.json`, `tide_health.json`은 어떤 워크플로의 push 경로에도 없다.
- 복구 push로 실행되는 것은 Pages 배포뿐이다.

### 커밋 경합

| 상대 작업 | 영향 |
|---|---|
| 날씨 봇 | 다른 파일만 커밋한다. 같은 순간에 올라오면 일반 push가 거부되고, 다시 받아 rebase한 뒤 재검증해서 올린다. 강제 push는 하지 않는다 |
| main 일간 조석 봇 | 현재 교착이라 커밋하지 못한다. 복구 뒤 지연 실행이 돌면 같은 날 자료를 KHOA에서 다시 만들어 정상 커밋한다. 덮어써도 같은 날짜의 정상 자료다 |
| main 월간 조석 봇 | `tide_month.json`만 바꾼다. 오늘(KST) 안에 돌면 창이 12-03부터라 쌍이 그대로 맞는다 |

### 최신 자료 덮어쓰기
- push 직전에 main의 `tide_today.json`이 여전히 12-02인지 확인한다(전제 P2).
- 그 사이 봇이 새 자료를 올렸으면 복구를 중단한다. 이미 회복된 것이다.

### 재발 위험(중요)
- 복구는 오늘 하루를 살릴 뿐이다. main 워크플로 순서는 그대로다.
- 12-04 KST에 월간이 일간보다 먼저 돌면 같은 교착이 다시 생긴다.
- 이번 주 월간 실행 시작 시각은 예약(18:15 UTC)과 상관없이 01:25~15:09 UTC로 흩어져 있었다. 그래서 재발 가능성이 낮지 않다.
- **복구 직후 PR #120을 검증해 병합하는 것이 실제 해결이다.**

## 4. 긴급 복구 실행 절차(사용자 승인 후)

### 전제
하나라도 어긋나면 중단한다.

- P1. 현재 KST 날짜가 2026-12-03이다. 23:30 KST까지 끝나지 않으면 중단한다. 자료가 하루치라서다.
- P2. `origin/main`의 `tide_today.json` date가 2026-12-02다. 이미 봇이 회복했다면 할 일이 없다.
- P3. `origin/main`의 `tide_month.json` windowStart가 12-03 이하다.
- P4. main에서 실행 중이거나 대기 중인 조석 실행이 없다.

### 절차
1. `git fetch origin`
2. 별도 worktree에서 `git switch -c ops/tide-recovery-20261203 origin/main`
3. `git cherry-pick -x d6550bc`
   - 작성자 github-actions[bot]은 그대로 남고, 원 커밋은 trailer로 기록된다.
4. 변경 범위 확인
   - `git diff --stat origin/main HEAD`의 결과가 `tide_today.json`, `tide_health.json` 두 파일뿐이어야 한다.
   - `git diff d6550bc HEAD -- tide_today.json tide_health.json`이 비어 있어야 한다(바이트 동일).
5. `python docs/reviews/tide-refresh-order/verify_recovery_data.py HEAD origin/main` → 0 failed
6. 자료 커밋만 들어간 트리에서 아래 두 검사를 통과해야 한다.
   - `python -m unittest discover -s .github/scripts -p test_tide.py`
   - `node --test .github/scripts/test_tide_fallback.mjs`
7. `git push origin HEAD:main`
   - 강제 push는 하지 않는다.
   - 거부되면 1단계부터 다시 한다. P2 확인과 재검증을 포함한다.

### 사후 확인
8. Pages 배포 성공을 확인하고, 공개 주소의 `tide_today.json` date가 12-03인지 확인한다.
9. main에서 `update-tide.yml`을 수동 실행해 main 봇이 스스로 다시 생성·커밋하는지 확인한다(권장).
   - 성공하면 main 교착이 실제로 풀렸다는 뜻이다.
10. `publication-security-ci.yml`을 main에서 수동 실행해 main 상태가 8/8인지 확인한다.
    - 이 CI는 PR과 main 수동 실행만 허용한다(`site_data_contract.baseline_ref`).

## 5. 롤백

- 복구 커밋은 자료 두 파일만 바꾼다. 문제가 생기면 `git revert <복구 커밋>`으로 12-02 상태로 돌린다.
- 다만 12-02 자료는 이미 낡은 자료다. 실제로는 다음 정상 자동 갱신이 덮어쓰게 두는 편이 낫다.
- 코드·설정·Worker·D1 변경이 없어서 되돌릴 다른 대상이 없다.

## 6. PR #120 정상화 계획(복구 완료 후)

1. 브랜치에서 `git revert --no-edit d6550bc`를 실행해 자료 변경분을 뺀다.
   - 강제 push를 하지 않고 이력을 보존한다. 실제 API 실행 근거가 남는다.
2. `git merge origin/main`으로 복구된 main을 반영한다.
   - 3-way 병합에서 브랜치 쪽 자료가 기준과 같으므로 main 자료가 그대로 들어온다.
3. `git diff origin/main...HEAD --stat`이 워크플로·스크립트·테스트·문서만 보여야 한다. `tide_*.json`, `weather_*.json` 차이는 0이어야 한다.
4. 로컬에서 `test_tide.py` 34건과 `test_tide_fallback.mjs`를 다시 돌린 뒤 push한다.
5. PR CI에서 확인할 것:
   - 8개 작업 모두 success.
   - regression 작업 19단계 모두 실행되어 skipped 0. 작업별 step 결론을 API로 확인한다.
   - 특히 7단계(실자료 조석)와 11단계(기준 파일 계약)를 본다.
6. 날짜가 바뀌면 main 자료가 다시 어긋날 수 있다. 같은 KST 날짜 안에 CI 재실행과 병합 승인 요청까지 진행한다.
   - 12-04에 다시 교착되면 PR CI도 다시 실패한다. 그 경우 4절 복구를 반복한다. 새 자료는 7절 방식의 임시 브랜치에서 만든다.

## 7. 월간 워크플로 실제 API 검증 방안

- **M1(병합 전, main 무영향, 권장).** PR #120 코드에서 일회용 브랜치 `verify/tide-month-20261203`를 만들고 `update-tide-month.yml`을 수동 실행한다.
  - 시작점은 `tide_today.json`이 실제 12-02 자료인 커밋(`f028032`)으로 잡는다. 이번 사고 상태를 그대로 재현하는 실제 자료이고, 날짜를 바꾸거나 가짜 자료를 만드는 것이 아니다.
  - 기대 결과:
    - "Refresh tide_today.json first" 단계가 `refreshed=true`로 실제 KHOA에서 일간을 만든다.
    - 월간 생성 → 쌍 검사 → rebase 뒤 재검사를 거쳐 일회용 브랜치에만 커밋된다.
  - 확인 후 실행 번호와 로그를 기록하고 일회용 브랜치를 삭제한다. PR은 만들지 않는다.
  - 주의:
    - 같은 동시 실행 그룹을 쓰므로 main의 대기 실행 1건이 취소될 수 있다. 대기 실행이 없을 때 실행한다.
    - KHOA 호출이 약 150회 든다.
- **M2(병합 후).** main에서 첫 예약 월간 실행, 또는 수동 실행의 로그와 커밋을 확인한다.
  - 일간이 최신이면 `refreshed=false` 경로를 탄다.
  - 일간보다 먼저 도는 날에는 `refreshed=true` 경로가 운영에서 확인된다.

## 8. 대안(복구가 승인되지 않을 때)

| 대안 | 판단 |
|---|---|
| 워크플로만 고친 최소 PR | 불가. main 자료가 어긋나 있어 실자료 조석 검사에서 실패한다. 지금 모든 PR이 같은 이유로 실패한다 |
| main 월간 재실행 | 불가. 창이 항상 오늘부터라 12-02 행이 생기지 않는다. 날짜 강제 지정은 금지 대상이고 옵션도 없다 |
| 자연 회복 대기 | 불가. 일간 검사가 생성보다 앞에 있어 영원히 실패한다 |
| CI 실패 상태에서 PR #120 병합 | 최후 수단. 병합 즉시 새 일간 워크플로가 main에서 돌아 자료가 회복되지만, 8/8 원칙을 어긴다 |

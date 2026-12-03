# PR #119 제보자 본인 철회 — 병합·운영 반영 보고 (2026-12-03, Claude Code)

## 1. 작업 목적
관리자 승인(승인 HEAD `a817231ee2db8878bd47cb59d2e92d6da30e6d1c`)에 따라 PR #119를 main에 병합하고 Pages → D1 0013 → Worker(철회 꺼짐) → 철회 켜기 순서로 운영 반영했다. 운영 점검용 가짜 제보 등록·철회는 승인 조건대로 하지 않았다. 운영 매뉴얼은 `docs/report-owner-withdrawal/RUNBOOK.md`.

## 2. 변경 파일
반영 작업에서 코드 변경 없음(병합·배포만). 이 문서 PR이 추가하는 것:
- 이 보고서, 운영 매뉴얼, `reports-api/README.md`의 매뉴얼 안내 한 줄
- `testenv-e2e.mjs`: 시험 환경 종단 검사
- `deploy-2026-12-03/`: 읽기 전용 점검 도구(`snap.mjs`, `prodcheck.cjs`, `worker-errors.mjs`, `old-rows.mjs`), 결과 JSON, 화면

## 3. 반영 내용(시각은 UTC)
| 단계 | 결과 | 롤백 |
|---|---|---|
| 사전 확인 | PR HEAD = 승인 HEAD, CI run 47059793877 2차 8/8 · 단계 106/106 success, main `a6e88a0` = 브랜치 기준점(이동·충돌 없음, CLEAN). 운영: 공개 `9efc331a`·관리자 `81b181d2` 100%, `REPORTS_OWNER_WITHDRAWAL` 없음 | — |
| 병합 | Draft 해제 → `--match-head-commit a817231` 병합. merge `6307d7c6ec847d55aca27809015df7d3a560e5a0`, 병합 트리 = 승인 HEAD 트리 | `git revert -m 1 6307d7c` |
| Pages | pages-build-deployment success, 운영 HTML에 새 코드 확인 | 위와 같음 |
| D1 백업 | 09:30 Time Travel 책갈피와 전체 내보내기 확보(reports·checklists 각 225행). 책갈피 값과 백업 파일은 저장소 밖 운영자 비공개 폴더에만 보관 | — |
| D1 0013 | `d1 execute --remote --file migrations/0013_report_owner_withdrawal.sql` 1회(`migrations apply` 미사용). 표 3·트리거 6 생성, 새 표 0행 | 실제 철회가 생겨 이제 제거 금지(7절) |
| 관리자 Worker(꺼짐) | `77ffcea3-33b8-422e-bd12-5bc29ef14425` 100%, compare MATCH | `81b181d2` |
| 공개 Worker(꺼짐) | `68ce19a9-5de0-49ce-9f45-2321fe5f9b91` 100%, compare MATCH, Cron `0 22 * * *`·발굴 false 유지 | `9efc331a` |
| 관리자 철회 켬 | `b2dce67e-2961-44d4-9cd0-28ebd023dca5` 100%, 차이는 `REPORTS_OWNER_WITHDRAWAL=true`만(MATCH) | `77ffcea3` |
| 공개 철회 켬 | `607a12ea-da1d-48a1-adcf-ddc94d476bfc` 100%, 차이는 플래그만(MATCH) | `68ce19a9` |

## 4. 시험 결과
**운영(데이터를 바꾸지 않는 검사만)**
- D1 읽기 전용 스냅숏(`snap.mjs`, SELECT 가드·rows_written 0): 0013 전후로 기존 객체 111개 해시, 행 수, 상태별 수, reports·checklists·탐조 이슈 원장 전체 행 해시, FK 위반 0, 공개 마커·좌표·카드 해시가 모두 같았다.
- 반영 도중과 뒤에 실제 회원 제보가 들어왔다(아래). 반영 전부터 있던 225행의 해시는 끝까지 배포 전과 같다(`old-rows.mjs`: reports `69af2d15…`, checklists `6c182360…`).
- 브라우저 검사(`prodcheck.cjs`, PC 1366×768·모바일 390×844, GET 외 요청 차단):
  - Pages 반영 후·Worker 반영 후(철회 꺼짐): 각 28/28. 지도 타일, 탐조지 마커 241, 제보 지점, 기상·조석·제보 API 200, 검색, 기여자 통계, 탐조 이슈 카드 7(배지 7), 오늘 탐조 패널 정상, 철회 버튼 숨김
  - 철회 켬 후: 30/30. '내 제보 철회' 버튼이 첫 화면에 보이고, 철회 창·카페 쪽지 안내·링크(새 창, noopener)가 화면 안에 들어온다. 첨부 화면은 회원 닉네임이 보이는 최근 제보 목록을 가린 뒤 찍었다.
- 철회 켬 전: `/withdraw`는 404(닫힘). 켬 후: `capabilities.ownerWithdrawal=true`(3회 연속), 빈 철회 요청은 401 `WITHDRAWAL_CODE_REQUIRED`(데이터 무변경, 점검 IP 실패 1회로 집계 후 10분 뒤 소멸).
- 빈 제보 `POST /reports {}`는 매 단계 400 `NON_BREEDING_CONFIRMATION_REQUIRED`(무기록).
- 관리자 화면(Access 로그인 후 조회만): 꺼짐·켬 모두 목록·필터 정상, 오류 없음. 운영 관리자 화면은 개인정보가 있어 캡처를 저장소에 올리지 않는다.
- Worker 분석(GraphQL): 배포 이후 두 Worker 모두 오류 0.
- 보호종: 공개 응답의 위치 숨김 지점 수와 좌표 해시가 실제 신규 제보분 외에는 변하지 않았다.

**운영 실제 이용(관찰만, 개인 식별 정보 없음)**
- 철회를 켠 뒤 회원 제보 1건이 철회 코드와 함께 접수되어 자동 공개되었다가, 제보자가 직접 철회했다. D1: 소유 증명 1, 철회 원장 1, 복구 0. 그 제보는 반려·키 해제 상태이고 공개 마커·좌표·이슈 카드는 철회 전과 같다. 다른 제보·원장 행은 변하지 않았다.
- 이 기록으로 0013 스키마 제거와 D1 전체 복원이 금지 상태가 되었다(운영 매뉴얼 4절).

**시험 환경(실제 철회 동작, 합성 데이터)**
- 병합 트리 기준: Worker 535/535, 실제 D1 29/29, 경합 30회 91/91, 철회 화면 79/79.
- `testenv-e2e.mjs` 11/11. 운영 지도 화면 코드를 열되 제보 API 요청 46건(조회 포함)을 모두 실제 Worker 코드(로컬 합성 D1)가 응답했다. 그래서 화면에는 합성 제보만 보인다. 그 밖의 쓰기 3건(Turnstile 위젯 등)은 브라우저에서 막았고 운영으로 간 쓰기는 0건이다.
  - PC·모바일: 접수 화면의 '철회 코드는 이 브라우저에 저장했습니다…' 안내, 소유 증명은 해시로만 저장
  - '내 제보 철회'에서 접수번호를 골라 철회하면 '제보를 철회했습니다.'와 다시 제보 버튼이 나오고, D1에서는 반려·키 해제·원장 1행
  - 실제 관리자 화면 코드: '제보자 철회 · 비공개', 철회 시각, '비공개 복구' 버튼 → 복구하면 '검토 대기 · 비공개'와 복구 원장 1행
- 시험 후 운영 스냅숏 차이 없음.

### 첨부 화면(`deploy-2026-12-03/`)
| 파일 | 내용 |
|---|---|
| `prod-pc-withdrawal-dialog.png`, `prod-mobile-withdrawal-dialog.png` | 운영 철회 창(최근 제보 목록 가림) |
| `prod-mobile-menu.png` | 운영 모바일 '내 제보 철회' 메뉴 |
| `testenv-*-report-receipt.png` | 시험 환경 접수 안내(합성 제보) |
| `testenv-*-withdrawn.png` | 시험 환경 철회 완료 |
| `testenv-admin-withdrawal-history.png`, `testenv-admin-restored.png` | 시험 환경 관리자 철회 이력·복구(합성 제보만) |

## 5. 좌표 검증 결과
해당 없음(탐조지 좌표 무변경).

## 6. 기존 기능 영향
위 검사 범위에서 없음. 확정: 지도·기상·조석·검색·통계·이슈 카드·관리자 목록, 실제 회원 철회 1건 정상 처리. 미확인: 실기기, 운영 관리자 복구(시험 환경에서만 확인).

## 7. 미해결 문제·위험
- 철회 실패 제한은 인스턴스·IP 기준이라 같은 공용 IP(통신사 CGNAT)의 실패가 합산되어 최대 10분 막힐 수 있다. 카페 쪽지 경로가 남는다.
- 같은 관찰의 재제보와 본인 철회가 같은 순간 겹치면 재제보가 409/503을 받을 수 있다(저장 없음, 다시 보내면 접수).
- 카페 쪽지 분실 요청을 처리할 담당 관리자 지정이 필요하다.
- 장애 시 먼저 두 Worker를 플래그 끈 버전(`68ce19a9`·`77ffcea3`)으로 되돌리고 기록을 보존한다. 실제 철회 기록이 있으므로 0013 제거 금지, D1 전체 복원 금지(정상 제보 유실).
- basemap-outage 시간 측정 검사 간헐 실패(PR #120부터, 별도 작업).

## 8. Commit·Push
merge `6307d7c` main 반영(Pages 배포 완료). 이 보고서는 문서 전용 Draft PR로 올린다.

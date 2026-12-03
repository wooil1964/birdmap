# PR #119 제보자 철회 후속 작업 목록

- 작성: Claude Code (Opus 5.5), 2026-12-03 KST
- 근거: 같은 폴더 `2026-12-03-claude-independent-verify.md`(PR #119 HEAD `eb12d7b1` 독립 검증)
- 성격: 기록만 한다. 조석 복구 PR(`fix/tide-refresh-order`)에서는 철회 관련 코드를 바꾸지 않는다. PR #119 브랜치도 수정하지 않는다.
- 심각도 조정: 사용자 지시(2026-12-03)에 따라 F-3(철회 후 정상 재제보 차단)을 P3에서 **P2**로 올린다. 검증 보고서 본문의 원래 판정(P3-3)은 기록 보존을 위해 그대로 둔다.

| ID | 심각도 | 내용 | 위치(eb12d7b1 기준) | 재현·근거 | 권고 방향 |
|---|---|---|---|---|---|
| F-1 | P3 | 접수 재전송 시 철회 코드 유실 가능성 | `index.html` `submitReport` 실패 분기(4xx면 `forgetReportWithdrawal`) | 코드 분석 추정. 첫 요청이 서버에서 처리 중일 때 재전송이 429·CAPTCHA 오류 같은 4xx를 받으면 브라우저 코드가 지워지고, 이후 첫 요청이 커밋되면 코드가 남지 않는다 | 형식 오류(400)에만 지우거나, 지우기 전에 `/reports/:id/status`로 미접수를 확인 |
| F-2 | P3 | 철회 엔드포인트 요청 횟수 제한 없음 | `reports-api/src/public.js` `/reports/:id/withdraw` | 독립 테스트 I2: 오답 40회 모두 403, 제한 없음. 256비트라 대입은 불가하나 요청마다 D1 조회, 공개 읽기 차단 중에도 열림 | 접수와 같은 IP 해시 속도 제한 재사용 |
| F-3 | **P2** | 철회 후 같은 종·위치·날짜 재제보 불가 | 철회 행의 `dedupe_hash` 유지, 접수 경로의 중복 검사 | 독립 테스트 I4: 철회 뒤 수정 재접수가 `409 DUPLICATE_REPORT`("이미 접수되어 있습니다") | 철회 행을 중복 판정에서 제외하는 방안과 관리자 복구 시 중복 충돌 처리, 또는 최소한 철회된 제보임을 알리는 안내. 복구 기능과의 관계를 함께 설계 |
| F-4 | P3 | 접수번호만으로 철회 상태 조회 | `reports-api/src/public.js` `handleStatus` | 독립 테스트 I7: `GET /reports/:id/status`가 `withdrawn` 반환. 승인 제보 id는 `/reports/approved`에 공개 | 코드 없는 조회에는 `rejected/not_published`로 응답 |
| F-5 | P3 | 브라우저 저장소의 철회 코드 보안 | `index.html` `loadReportWithdrawalReceipts`·`rememberReportWithdrawal` | 코드 확인. localStorage 평문, `wooil1964.github.io`는 같은 계정의 모든 Pages 저장소가 같은 출처, 공용 PC 다음 사용자가 철회 가능 | 공용 기기 주의 안내, 보관 기간·삭제 버튼 검토 |
| F-6 | P3(추정) | 탐조 이슈 후보 500건 초과 시 대체 근거 누락 | `reports-api/src/birding-issues.js` `birdingIssueWithdrawalAlternatives`·`replacementObservations` | 코드 분석, 미재현. `region:*` 자리는 그날 전국 제보를 조인하고 501행 이상이면 대체 전체를 빈 배열로 버림 | 지역 조건을 질의에 넣거나 초과 시 해당 자리만 제외, 경계 테스트 추가 |

추가로 확인된 사항(결함 아님, 참고):
- 관리자 반려 후 철회된 제보는 복구 시 `pending`으로 돌아간다(이전 상태 무시). 관리 화면에 이전 상태 표시를 검토.
- 가림 위치 부모가 철회되면 연결된 일반종 자식도 지도에서 사라진다(위치 노출 없음, 안전 쪽).
- Codex 보완 커밋 `5b1cb4d`(분실 안내 등)는 2026-12-03 기준 원격에 없어 미확인.

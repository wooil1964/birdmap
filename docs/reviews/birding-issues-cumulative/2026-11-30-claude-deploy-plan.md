# 탐조 이슈 누적 갱신·정정·외부 발굴 운영 반영 절차 (PR #117)

- 작성: Claude Code, 2026-11-30
- 상태: **계획 문서. 관리자 최종 승인 전에는 아래 어떤 운영 단계도 실행하지 않는다.** (main 병합, Draft 해제, Worker 배포, 운영 D1 변경, 운영 데이터 수동 게시, 유료 서비스 도입 금지)
- 대상: 공개 Worker `birdmap-reports`, 관리자 Worker `birdmap-reports-admin`, D1 `birdmap-reports`, GitHub Pages(`index.html`)
- 비밀값: 명령에 토큰·키를 쓰지 않는다. wrangler 로그인 정보는 출력하지 않는다.

## 0. 전제

- 0009·0010이 운영 D1에 적용되어 있다(2026-11-27 PR #113 기록). 0011은 PR #117의 첫 커밋 이후 운영 적용 기록이 없으므로 **적용 여부를 먼저 확인**한다.
- 0012는 열·표·색인만 추가한다. 기존 행을 바꾸지 않는다. 0011 Worker(현재 운영 또는 롤백 대상)는 0012 스키마에서 그대로 동작한다.
- 새 Worker는 0012가 없으면 원장 갱신 단계에서 실패한다(`BIRDING_ISSUES_SCHEDULE_FAILED`, 기존 카드·원장 보존). 이슈 조회 문장도 0012 열을 읽는다. 따라서 **D1 → Worker 순서**를 지킨다.

## 1. 사전 확인 (읽기 전용)

```powershell
cd reports-api
npx -y wrangler@4.149.0 deployments list -c wrangler.public.toml
npx -y wrangler@4.149.0 deployments list -c wrangler.admin.toml
npx -y wrangler@4.149.0 d1 migrations list birdmap-reports --remote
npx -y wrangler@4.149.0 d1 execute birdmap-reports --remote --command "SELECT name FROM sqlite_master WHERE name LIKE 'birding_issue%' ORDER BY name"
npx -y wrangler@4.149.0 d1 execute birdmap-reports --remote --command "SELECT (SELECT COUNT(*) FROM birding_issue_entries) entries,(SELECT COUNT(*) FROM birding_issue_sources) sources,(SELECT COUNT(*) FROM birding_issue_runs) runs,(SELECT COUNT(*) FROM reports) reports,(SELECT COUNT(*) FROM checklists) checklists,(SELECT COUNT(*) FROM sightings) sightings,(SELECT COUNT(*) FROM reviews) reviews,(SELECT COUNT(*) FROM raw_submissions) raw,(SELECT COUNT(*) FROM taxa) taxa"
npx -y wrangler@4.149.0 d1 execute birdmap-reports --remote --command "PRAGMA table_info(birding_issue_entries)"
```

기록할 것: 활성 버전 id·트래픽 비율, `versions view <id> --json`의 변수 이름·D1 id·서비스 바인딩·호환 날짜, Cron(`0 22 * * *`), Pages 빌드 커밋, 위 행 수, `birding_issue_entries`에 `issue_started_on`이 있는지(=0011 적용 여부), `BIRDING_ISSUES_ENABLED`의 운영 값.

## 2. 복원 지점

```powershell
npx -y wrangler@4.149.0 d1 time-travel info birdmap-reports
npx -y wrangler@4.149.0 d1 export birdmap-reports --remote --output <승인된 비공개 보관 위치>\birdmap-reports-before-0012.sql
```

북마크 값과 내보내기 파일 위치를 운영 기록에 남긴다. 내보내기 파일은 저장소에 넣지 않는다(제보 원본 포함).

## 3. 마이그레이션 적용 순서

1. 0011 미적용이면 `migrations/0011_birding_issue_updates.sql`을 먼저 한 번 적용한다.
2. `migrations/0012_birding_issue_curation.sql`을 한 번 적용한다.
3. 0009~0011을 적용한 방식과 같은 방식을 쓴다. `d1 migrations list`에 0009~0011이 기록되어 있으면 `d1 migrations apply birdmap-reports --remote`, 기록이 없으면 `d1 execute birdmap-reports --remote --file=migrations/0012_birding_issue_curation.sql`.
4. 적용 후 1단계 행 수 질의를 다시 실행해 **모든 수가 같음**을 확인한다. `PRAGMA table_info`로 `issue_kind`, `corrects_id`, `external_id`, `source_results` 열과 `birding_issue_entry_changes` 표를 확인한다.

## 4. Worker 반영 순서

1. 기존 절차(`versions upload` → 운영 버전과 바인딩·변수 비교 MATCH → `versions deploy <id>@100%`)를 따른다. 운영에만 있는 변수(`REPORTS_CONFIRMED_IDENTITIES`, `REPORTS_IDENTITY_AUTO_ALIASES`, `REPORTS_AUTO_PUBLIC` 등)와 시크릿·서비스 바인딩·D1 바인딩·Cron을 보존한다.
2. **Admin Worker 먼저**(새 관리 API: 실행 이력 상세, 자료 목록, 정정 등록, 발굴 자료 철회), 다음 **Public Worker**.
3. 공개 Worker 업로드 시 스위치 값을 명시한다: `BIRDING_ISSUES_ENABLED=false`, `BIRDING_ISSUES_UPDATES_ENABLED=false`, `BIRDING_ISSUES_DISCOVERY_ENABLED=false`. 변수 승계 스크립트는 운영에 없는 `BIRDING_ISSUES_UPDATES_ENABLED`를 만들지 않으므로 `--var`로 넣는다. 이 변수가 없으면 표시 스위치를 따른다(0011과 같은 동작).
4. 반영 직후 확인: `/reports/capabilities` 200, `/reports/recent-sites` 공개 계약 조회 200(이슈 키 없음), 관리자 `GET /admin/api/birding-issues/runs` 200, 기존 관리자 승인·지도 마커·기상·조석·GPS·주소검색 정상.

## 5. Pages 반영

Worker 반영 뒤 PR을 main에 병합해 Pages를 반영한다. 새 화면은 이전 응답(새 필드 없음)도 그대로 표시하고, 이전 화면은 새 응답의 추가 필드를 무시하므로 순서가 바뀌어도 카드가 깨지지 않는다. 반영 후 `index.html`의 `birdingIssueKindLabels`가 배포본에 있는지 확인한다.

## 6. 기능 활성화 시점 (관리자 결정)

1. 표시와 갱신: `BIRDING_ISSUES_ENABLED=true`, `BIRDING_ISSUES_UPDATES_ENABLED=true`. 다음 07:00 KST 실행부터 동정 미확정·미등재 제보도 광역권 카드로 게시된다.
2. 외부 자동 발굴: iNaturalist 이용 약관(비상업 이용·출처 표기)을 관리자가 직접 확인한 뒤 `BIRDING_ISSUES_DISCOVERY_ENABLED=true`. 비용 없음, 하루 외부 요청 1~2회.
3. 각 변경은 변수만 바꾸는 새 버전 배포로 한다.

## 7. 최초 정규 Cron 실행 검증 (07:00 KST 직후)

- 관리자 `GET /admin/api/birding-issues/runs`의 첫 행: `run_day`=오늘, `status`=`success`, `started_at`·`finished_at`, `candidate_count`, `new_count`·`updated_count`·`corrected_count`·`ended_count`·`duplicate_count`, `failed_count`·`error_code`, `sources`(reports·reviewed·inaturalist 각 상태).
- Cloudflare 대시보드 Workers › birdmap-reports › Logs/Cron Events에서 같은 시각 실행 1건과 오류 없음을 확인한다(D1 기록 실패 시 `BIRDING_ISSUES_D1_HISTORY_UNAVAILABLE` 로그만 남는다).
- 공개 지도에서 이슈 패널의 카드 수와 배지, 최종 관찰일 표시, 광역권 표시를 확인한다. 등록 탐조지명은 공식 국명으로 제보·확인된 관찰에만 나와야 한다.
- 발굴을 켰다면 `GET /admin/api/birding-issues/sources`에서 `reviewed_by='system:inaturalist'` 행의 원문 주소를 몇 건 열어 종·날짜·시도가 맞는지 표본 확인한다.

## 8. 장애 대응과 롤백

| 상황 | 조치 | 데이터 |
| --- | --- | --- |
| 외부 발굴만 이상 | `BIRDING_ISSUES_DISCOVERY_ENABLED=false` | 수집 행 보존(필요 시 관리자 DELETE로 개별 철회) |
| 게시 판단 이상 | `BIRDING_ISSUES_UPDATES_ENABLED=false` (기존 카드는 유효기간까지 표시) | 원장 보존 |
| 카드 노출 자체를 멈춤 | `BIRDING_ISSUES_ENABLED=false` | 원장 보존 |
| Worker 결함 | 직전 버전으로 `versions deploy <이전 id>@100%` (인자 없는 `wrangler rollback` 금지) | 0011 Worker는 0012 스키마에서 동작. 광역권 제보 행·외부 발굴 자료는 표시하지 않음(안전 측) |
| 스키마 되돌림이 꼭 필요 | D1 내보내기 확인 → `migrations-rollback/0012_birding_issue_curation.down.sql` 실행 | 정정 연결·교체 이력·실행 상세 열이 사라짐. 행 자체는 보존 |
| 데이터 손상 | Time Travel `d1 time-travel restore birdmap-reports --bookmark=<2단계 북마크>` | 북마크 이후 제보도 되돌아가므로 최후 수단 |

화면은 Pages 이전 커밋으로 되돌려도 새 API와 호환된다(추가 필드 무시).

## 9. 시험 근거

- 로컬: `reports-api` 520건, 프런트 723건, 기상 프록시 36건, 실제 D1(Miniflare/workerd) 점검 `docs/reviews/birding-issues-cumulative/native-d1.mjs` 10항목 통과.
- 0012 적용·재적용 거부·롤백·재적용: `reports-api/test/birding-issues.test.mjs`의 ‘0012는 기존 원장…’ 시험과 native-d1 점검.

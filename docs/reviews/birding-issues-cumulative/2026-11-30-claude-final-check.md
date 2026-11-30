# PR #117 최종 검증 보완 (2026-11-30, Claude Code)

앞 보고서 `2026-11-30-claude.md`에 이어 쓰는 보완 기록이다. 구조 변경과 범위 확대는 하지 않았다.

## 표시 문구 수정

| 지시 | 변경 | 위치 |
| --- | --- | --- |
| 빈도가 낮다고 희귀조로 단정하지 않기 | 외부 자동 발굴 기록의 유형을 `notable`(‘주목 관찰 기록’)로 바꿈. ‘희귀조 출현’·‘철새 이동·도래’로 분류하지 않음. 유효기간 14일은 그대로 | `reports-api/src/birding-issue-discovery.js`(`issue_kind`), `birding-issue-sources.js`(`ISSUE_KIND_DAYS`), `index.html`(`birdingIssueKindLabels`) |
| Research Grade는 ‘커뮤니티 동정 확인’ | D1에는 기존 제약대로 `confirmed`로 저장하고, 공개 응답에서 자동 발굴 출처의 `confirmed`를 `community`로 바꿔 ‘커뮤니티 동정 확인’으로 표시. 스키마 변경 없음 | `birding-issue-sources.js` `editorialSighting`, `index.html`(`birdingIdentificationLabels`) |

시험: 제보 API 520/520, 이슈 패널 Chrome 시험 9/9(‘커뮤니티 동정 확인’·‘주목 관찰 기록’ 표시, ‘희귀조 출현’ 비표시), 실제 D1 점검 통과. 기존 화면 캐시는 새 값을 모르면 해당 관찰 줄을 기본 문구로 대체하므로, Pages를 먼저 반영한 뒤 발굴 스위치를 켠다(발굴은 현재 꺼져 있음).

## iNaturalist 이용 조건과 실제 응답

- 이용 약관·API 권장 사용 페이지: 자동 조회가 거부되었다. 다른 방식으로 우회하지 않았다. API 문서 페이지(`api.inaturalist.org/v1/docs`)는 본문 없는 스크립트 화면이었다. **이용 조건은 확인하지 못했다.**
- 실제 API 응답(2026-11-30, 읽기 전용, D1 쓰기 없음): HTTP 200, 최근 7일 국내 조류 224건(첫 쪽 200건). 요청 조건대로 라이선스 없는 기록·좌표 가림·사육 기록은 0건이었다. 라이선스는 모두 `cc-by-nc`(비상업·저작자 표시)이고 등급은 `research`·`needs_id`만이었다. PR 검증 코드 통과 166건 가운데 하루 상한 20건이 선별되었다. 선별된 종에 청딱다구리·촉새 같은 흔한 종이 포함되어, 위 문구 수정이 필요함을 확인했다.
- `cc-by-nc`의 저작자 표시가 종·날짜·광역권 같은 사실 정보에도 필요한지, 관찰자 이름을 표시해야 하는지는 약관 확인이 필요하다. 지금은 관찰자 정보를 저장·표시하지 않는다.
- **외부 자동 발굴은 비활성 상태를 유지한다**(`wrangler.public.toml`의 `BIRDING_ISSUES_DISCOVERY_ENABLED = "false"`, 코드 기본값도 꺼짐).

## 운영 DB·배포 전 필수 확인 (요약)

1. 운영 D1에 0011이 적용되었는지(`birding_issue_entries.issue_started_on` 열 존재) 확인하고, 0012 적용 전후 원장·자료·실행 이력·원본 제보 행 수가 같은지 대조한다.
2. Time Travel 복원 북마크를 확보하고 비공개 위치에 내보내기를 보관한다.
3. 반영 순서는 D1(0011→0012) → Admin Worker → Public Worker → Pages다. 운영 변수·시크릿·바인딩·Cron을 보존한다. 반영 직후 세 스위치는 `false`로 명시한다(갱신 스위치는 미설정이면 표시 스위치를 따른다).
4. 표시·갱신 활성화는 관리자 승인 시점에 한다. 외부 발굴은 iNaturalist 이용 조건 확인 후 별도로 켠다.
5. 첫 07:00 KST 실행 뒤 `GET /admin/api/birding-issues/runs`와 Cron 로그, 공개 카드를 확인한다.

상세 명령과 롤백: `2026-11-30-claude-deploy-plan.md`.

Draft 유지. main 병합·운영 배포·운영 D1 변경 없음.

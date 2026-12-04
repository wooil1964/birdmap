"""Shared footer for the generated guide and share pages."""

COPYRIGHT = "© 2026 들뫼생태연구회. All rights reserved."
OWN_MATERIALS = (
    "전국탐조지도는 들뫼생태연구회가 운영하는 탐조 정보 서비스입니다. "
    "자체 제작 자료의 무단 복제, 재배포 및 외부 사이트 내 무단 삽입을 금합니다."
)
THIRD_PARTY = "외부 제공 지도, 데이터 및 오픈소스 구성 요소에는 각각의 이용 조건이 적용됩니다."

FOOTER = (
    '<footer class="note" aria-label="저작권 및 이용 안내">\n'
    f"<p>{COPYRIGHT}</p>\n"
    f"<p>{OWN_MATERIALS}</p>\n"
    f"<p>{THIRD_PARTY}</p>\n"
    "</footer>\n"
)

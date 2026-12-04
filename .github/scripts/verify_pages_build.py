"""Check the generated GitHub Pages files before any deployment."""

import sys
from pathlib import Path

from copyright_notice import COPYRIGHT, OWN_MATERIALS, THIRD_PARTY

ROOT = Path(__file__).resolve().parents[2]
VERIFICATION = "google8f9c3461f5b7ce5d.html"
EXCLUDED = (
    "data",
    "docs",
    "AGENTS.md",
    "AI_WORK_RULES.md",
    "CLAUDE.md",
    "HANDOVER.md",
    "README.md",
    "reports-api/DATA_SOURCES.md",
    "reports-api/README.md",
    "vworld-relay/README.md",
    "vworld-tiles/README.md",
    "index_backup_before_v21.html",
    "index_v23.html",
    "대한민국_56개_조류탐조권역_최신대중교통_통합지도.html",
)
RUNTIME_FILES = (
    VERIFICATION,
    "birdmap-user-guide.png",
    "notices.json",
    "robots.txt",
    "tide_today.json",
    "tide_month.json",
    "weather_today.json",
    "weather_week.json",
    "weather_rules.json",
)


def verify(destination):
    for name in EXCLUDED:
        assert (ROOT / name).exists(), f"Expected source path was removed: {name}"
        assert not (destination / name).exists(), f"Source path leaked into Pages: {name}"
    assert not (destination / "sitemap.xml").exists(), "Unexpected project sitemap"
    assert not list(destination.rglob("*.xlsx")), "Workbook leaked into Pages"

    for name in RUNTIME_FILES:
        assert (destination / name).read_bytes() == (ROOT / name).read_bytes(), name

    assets = ROOT / "assets"
    for source in assets.rglob("*"):
        if source.is_file():
            relative = source.relative_to(ROOT)
            assert (destination / relative).read_bytes() == source.read_bytes(), relative

    html_files = [ROOT / "index.html"]
    for directory in ("sites", "share"):
        for source in (ROOT / directory).rglob("*"):
            if not source.is_file():
                continue
            relative = source.relative_to(ROOT)
            assert (destination / relative).read_bytes() == source.read_bytes(), relative
            if source.suffix == ".html":
                html_files.append(source)

    allowed_html = {source.relative_to(ROOT) for source in html_files} | {Path(VERIFICATION)}
    rendered_html = {file.relative_to(destination) for file in destination.rglob("*.html")}
    assert rendered_html == allowed_html, rendered_html ^ allowed_html

    for source in html_files:
        relative = source.relative_to(ROOT)
        rendered = (destination / relative).read_text(encoding="utf-8")
        robots = "noindex,follow" if relative.parts[0] == "share" else "noindex"
        assert f'<meta name="robots" content="{robots}">' in rendered, relative
        for text in (COPYRIGHT, OWN_MATERIALS, THIRD_PARTY):
            assert rendered.count(text) == 1, relative
    print(f"Pages build verified: {len(html_files)} noindex pages, preserved assets, excluded source paths.")


if __name__ == "__main__":
    verify(Path(sys.argv[1]).resolve())

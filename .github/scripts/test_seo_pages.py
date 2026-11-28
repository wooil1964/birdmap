#!/usr/bin/env python3
"""Checks guide generation, noindex coverage, unique metadata, and public-data boundaries."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from site_data import load_runtime_sites  # noqa: E402
import build_seo_pages as seo  # noqa: E402

sites = load_runtime_sites()
files = seo.build_all(sites)
for path, content in files.items():
    assert path.exists() and path.read_text(encoding="utf-8") == content, "stale: %s" % path

assert seo.species_of({"birds": "검독수리 노랑부리저어새, 쇠뜸부기, 검독수리"}) == ["노랑부리저어새", "쇠뜸부기"]
pages = seo.indexable_sites(sites)
ids = [s["id"] for s in pages]
assert len(ids) == len(set(ids)) and 150 <= len(ids) <= len(sites), len(ids)

assert not (ROOT / "sitemap.xml").exists()
assert (ROOT / "robots.txt").read_text(encoding="utf-8") == "User-agent: *\nAllow: /\n"


def assert_noindex(text: str, source: Path, value: str = "noindex") -> None:
    head = text.split("<head>", 1)[1].split("</head>", 1)[0]
    assert re.findall(r'<meta name="robots" content="([^"]+)">', head) == [value], source


by_id = {s["id"]: s for s in sites}
titles, descs = set(), set()
coord = re.compile(r"\d{2}\.\d{4,}")
for sid in ids:
    text = (ROOT / "sites" / sid / "index.html").read_text(encoding="utf-8")
    title = re.search(r"<title>(.+?)</title>", text).group(1)
    desc = re.search(r'<meta name="description" content="(.+?)">', text).group(1)
    assert title not in titles and desc not in descs, sid
    titles.add(title)
    descs.add(desc)
    assert 'rel="canonical" href="%s/sites/%s/"' % (seo.BASE_URL, sid) in text
    assert_noindex(text, ROOT / "sites" / sid / "index.html")
    # nothing dynamic or private: no script other than JSON-LD, no network call, no coordinates, no Worker host
    assert len(re.findall(r"<script\b", text)) == 1 and 'type="application/ld+json"' in text, sid
    for banned in ("fetch(", "XMLHttpRequest", "workers.dev", "lat", "lon", "geo", "GeoCoordinates", "latitude", "longitude"):
        assert banned not in text.replace("tooltip", ""), (sid, banned)
    assert not coord.search(text), (sid, coord.search(text).group(0))
    for ld in re.findall(r'<script type="application/ld\+json">(.+?)</script>', text):
        json.loads(ld)
    assert "../../?site=%s" % sid in text
    # Whole-word scan covers meta descriptions and accidentally joined source bird names too.
    sensitive_pattern = re.compile(r'(?<![가-힣])(?:%s)(?![가-힣])' % '|'.join(re.escape(w) for w in sorted(seo.NEST_SENSITIVE, key=len, reverse=True)))
    assert not sensitive_pattern.search(text), sid
    # relative links resolve
    for href in re.findall(r'href="(\.\./[^"?#]*)"', text):
        target = (ROOT / "sites" / sid / href).resolve()
        assert (target / "index.html").exists(), (sid, href)
names = [s["name"] for s in pages]
assert len(names) == len(set(names)), "page labels must be unique"
hub = (ROOT / "sites/index.html").read_text(encoding="utf-8")
assert all('href="%s/"' % sid in hub for sid in ids)
assert_noindex(hub, ROOT / "sites/index.html")
index = (ROOT / "index.html").read_text(encoding="utf-8")
assert 'href="sites/"' in index and 'rel="canonical" href="%s/"' % seo.BASE_URL in index and 'name="description"' in index
# Root maps are shipped as static HTML. Google's verification file is a fixed payload.
for page in ROOT.glob("*.html"):
    text = page.read_text(encoding="utf-8")
    if re.fullmatch(r"google[0-9a-f]+\.html", page.name):
        assert text.strip() == "google-site-verification: " + page.name, page
        continue
    assert_noindex(text, page)

for share in (ROOT / "share").glob("*/index.html"):
    assert_noindex(share.read_text(encoding="utf-8"), share, "noindex,follow")

# Primer inserts this include into the head of Jekyll-generated Markdown pages.
jekyll_head = ROOT / "_includes/head-custom.html"
assert jekyll_head.read_text(encoding="utf-8").splitlines().count('<meta name="robots" content="noindex">') == 1
print("OK: %d guides, noindex on public HTML and the Jekyll head include" % len(ids))

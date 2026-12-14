#!/usr/bin/env python3
"""One-shot GitHub-runner connectivity diagnosis for the KHOA tide API (P1 2-A-1).

Read-only: writes nothing but a temp file, makes at most 4 authenticated GETs
(2 stations x urllib/curl), never retries and never prints the key, the
authenticated URL, headers, raw bodies, raw exception text or the environment.
"""
from __future__ import annotations

import json
import math
import os
import platform
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from xml.etree import ElementTree as ET

HOST = "apis.data.go.kr"
API_URL = f"https://{HOST}/1192136/tideFcstHghLw/GetTideFcstHghLwApiService"
TIMEOUT = 30  # production uses 15s per socket operation; 30s shows where a slow call would end
CASES = (("DT_0005", "부산", "20261214"), ("SO_1268", "궁평항", "20270113"))
# data.go.kr result codes that mean "stop asking": access denied/disabled/limit/key/IP problems.
STOP_CODES = {"20", "21", "22", "30", "31", "32", "33"}
STOP_HTTP = {401, 403, 429}
CURL_EXIT = {6: "dns", 7: "tcp_connect", 28: "timeout", 35: "tls_handshake", 52: "empty_reply",
             56: "recv_failure", 60: "tls_cert_verify"}

KEY = os.environ.get("KHOA_API_KEY", "").strip()


def scrub(text: str) -> str:
    if KEY:
        decoded = urllib.parse.unquote(KEY)
        for v in sorted({KEY, decoded, urllib.parse.quote_plus(decoded), urllib.parse.quote(decoded, safe="")},
                        key=len, reverse=True):
            if v:
                text = text.replace(v, "[REDACTED]")
    return re.sub(r"(?i)(serviceKey\s*[=:]\s*)[^&\s\"']+", r"\1[REDACTED]", text)


def out(label: str, value="") -> None:
    print(scrub(f"{label}: {value}" if value != "" else label), flush=True)


def ms(seconds) -> str:
    return "미계측" if seconds is None else f"{seconds * 1000:.1f}ms"


def classify_exc(exc: BaseException) -> str:
    """Whitelist classification only; raw exception text can embed URLs."""
    reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    text = str(reason).lower()
    if isinstance(reason, ssl.SSLCertVerificationError):
        return "tls_cert_verify"
    if "handshake" in text and "timed out" in text:
        return "tls_handshake_timeout"
    if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in text:
        return "timeout(단계 미계측)"
    if isinstance(reason, socket.gaierror):
        return "dns"
    if isinstance(reason, ConnectionRefusedError):
        return "tcp_refused"
    if isinstance(reason, ConnectionResetError):
        return "connection_reset"
    return type(reason).__name__


# ---------------------------------------------------------------- environment
def environment() -> None:
    out("== [1] 러너 환경")
    osr = {}
    try:
        for line in Path("/etc/os-release").read_text().splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                osr[k] = v.strip('"')
    except OSError:
        pass
    out("os_release", osr.get("PRETTY_NAME", "미확인"))
    for name in ("ImageOS", "ImageVersion", "RUNNER_OS", "RUNNER_ARCH", "RUNNER_ENVIRONMENT"):
        out(name, os.environ.get(name, "미확인"))
    out("runner_version", "Set up job 로그에서 확인(스크립트 미계측)")
    out("python", sys.version.split()[0])
    out("openssl", ssl.OPENSSL_VERSION)
    out("platform", platform.platform())
    try:
        first = subprocess.run(["curl", "--version"], capture_output=True, text=True, timeout=10).stdout.splitlines()[0]
        out("curl", first)
    except Exception as exc:  # noqa: BLE001
        out("curl", f"미확인({type(exc).__name__})")
    # Proxy: report presence only (values may carry credentials); never bypassed.
    names = [n for n in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
                         "NO_PROXY", "no_proxy") if os.environ.get(n)]
    out("proxy_env_set", ",".join(names) or "없음")
    out("urllib_getproxies_keys", ",".join(sorted(urllib.request.getproxies())) or "없음")
    out("urllib_proxy_bypass(host)", bool(urllib.request.proxy_bypass(HOST)))


# ------------------------------------------------------- unauthenticated stages
def network_stages() -> None:
    out("== [2] 무인증 통신 단계 측정 (인증 요청 없음)")
    addrs: dict[int, list[str]] = {}
    for fam, label in ((socket.AF_INET, "IPv4"), (socket.AF_INET6, "IPv6")):
        t = time.perf_counter()
        try:
            infos = socket.getaddrinfo(HOST, 443, fam, socket.SOCK_STREAM)
            addrs[fam] = sorted({i[4][0] for i in infos})
            out(f"dns_{label}", f"{ms(time.perf_counter() - t)} 주소 {len(addrs[fam])}개 {','.join(addrs[fam])}")
        except OSError as exc:
            out(f"dns_{label}", f"{ms(time.perf_counter() - t)} 반환 없음/실패({type(exc).__name__})")
    for fam, label in ((socket.AF_INET, "IPv4"), (socket.AF_INET6, "IPv6")):
        if fam not in addrs:
            out(f"tcp_tls_{label}", "주소 없음 - 미시험")
            continue
        addr = addrs[fam][0]
        sock = socket.socket(fam, socket.SOCK_STREAM)
        sock.settimeout(10)
        t0 = time.perf_counter()
        try:
            sock.connect((addr, 443))
            t1 = time.perf_counter()
            out(f"tcp_{label}", f"{ms(t1 - t0)} -> {addr}")
        except OSError as exc:
            out(f"tcp_{label}", f"{ms(time.perf_counter() - t0)} 실패({classify_exc(exc)})")
            sock.close()
            continue
        try:
            ctx = ssl.create_default_context()  # certificate + hostname verification ON
            t2 = time.perf_counter()
            with ctx.wrap_socket(sock, server_hostname=HOST) as tls:
                t3 = time.perf_counter()
                cert = tls.getpeercert()
                subj = dict(x[0] for x in cert.get("subject", ()))
                out(f"tls_{label}", f"{ms(t3 - t2)} {tls.version()} verify=성공 CN={subj.get('commonName', '?')} "
                                    f"notAfter={cert.get('notAfter', '?')}")
        except ssl.SSLCertVerificationError:
            out(f"tls_{label}", "인증서 검증 실패")
        except OSError as exc:
            out(f"tls_{label}", f"실패({classify_exc(exc)})")
        finally:
            sock.close()


# ---------------------------------------------------------- response validation
def xml_to_data(el: ET.Element):
    kids = list(el)
    if not kids:
        return (el.text or "").strip()
    data: dict = {}
    for k in kids:
        key = k.tag.rsplit("}", 1)[-1]
        v = xml_to_data(k)
        if key in data:
            data[key] = data[key] if isinstance(data[key], list) else [data[key]]
            data[key].append(v)
        else:
            data[key] = v
    return data


def analyse(body: str, station: str, name: str, date: str) -> dict:
    res = {"fmt": "?", "api_code": "미확인", "rows": 0, "name_ok": "미확인", "code_ok": "미확인",
           "date_ok": "미확인", "struct_ok": "미확인"}
    try:
        payload = xml_to_data(ET.fromstring(body)) if body.lstrip().startswith("<") else json.loads(body)
        res["fmt"] = "xml" if body.lstrip().startswith("<") else "json"
    except (json.JSONDecodeError, ET.ParseError):
        res["fmt"] = "parse_error"
        return res
    resp = payload.get("response", payload) if isinstance(payload, dict) else {}
    header = resp.get("header", resp.get("cmmMsgHeader", {})) if isinstance(resp, dict) else {}
    if isinstance(header, dict):
        res["api_code"] = str(header.get("resultCode", header.get("returnReasonCode", "미확인"))).strip()
    items = ((resp.get("body") or {}).get("items") or {}) if isinstance(resp, dict) else {}
    rows = items.get("item") if isinstance(items, dict) else None
    rows = [rows] if isinstance(rows, dict) else rows
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        return res
    res["rows"] = len(rows)
    iso = f"{date[:4]}-{date[4:6]}-{date[6:]}"
    res["name_ok"] = all(str(r.get("obsvtrNm", name)).strip() == name for r in rows)
    res["code_ok"] = all(str(r.get("obsCode", station)) == station for r in rows)
    res["date_ok"] = all(re.match(re.escape(iso) + r"[ T]\d{2}:\d{2}", str(r.get("predcDt", ""))) for r in rows)

    def level_ok(r: dict) -> bool:
        for k, v in r.items():
            n = re.sub(r"[^a-z]", "", str(k).lower())
            if "predc" in n and ("tdlv" in n or "tidelevel" in n) and str(v).strip():
                try:
                    return math.isfinite(float(re.sub(r"\s*cm$", "", str(v).strip(), flags=re.I)))
                except ValueError:
                    return False
        return False

    def kind_ok(r: dict) -> bool:
        c = str(r.get("extrSe") or r.get("extrSeCd") or r.get("hl_code") or r.get("type") or "").lower()
        return "고" in c or "저" in c or "high" in c or "low" in c or c in {"h", "l", "hw", "lw", "0", "1", "2", "3", "4"}

    res["struct_ok"] = all(level_ok(r) and kind_ok(r) for r in rows)
    return res


def report(client: str, station: str, name: str, date: str, t: dict, body: str | None, err: str | None) -> str:
    out(f"-- 결과 {client} {station} {date}")
    for k in ("dns", "tcp", "tls", "ttfb", "total"):
        out(f"  {k}", ms(t.get(k)))
    out("  http_status", t.get("http", "미확인"))
    out("  timeout/오류 단계", err or "없음")
    code = "미확인"
    if body is not None:
        a = analyse(body, station, name, date)
        code = a["api_code"]
        for k in ("fmt", "api_code", "rows", "name_ok", "code_ok", "date_ok", "struct_ok"):
            out(f"  {k}", a[k])
    return code


# --------------------------------------------------------- authenticated calls
def build_query(station: str, date: str) -> str:
    # Same parameters/encoding as .github/scripts/update_tide.py request_prediction().
    return urllib.parse.urlencode({"serviceKey": urllib.parse.unquote(KEY), "obsCode": station, "reqDate": date,
                                   "type": "json", "numOfRows": "300", "pageNo": "1"})


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # never follow: the key must not leave the approved host
        return None


def call_urllib(station: str, date: str) -> tuple[dict, str | None, str | None]:
    url = f"{API_URL}?{build_query(station, date)}"
    assert urllib.parse.urlsplit(url).hostname == HOST and url.startswith("https://")
    req = urllib.request.Request(url, headers={"Accept": "application/json, application/xml",
                                               "User-Agent": "birdmap-tide/2.0"})
    opener = urllib.request.build_opener(NoRedirect)  # default handlers: env proxies honoured, TLS verified
    t0 = time.perf_counter()
    t: dict = {"dns": None, "tcp": None, "tls": None}
    try:
        with opener.open(req, timeout=TIMEOUT) as r:
            t["ttfb"] = time.perf_counter() - t0  # headers received
            t["http"] = r.status
            body = r.read().decode("utf-8", errors="replace")
        t["total"] = time.perf_counter() - t0
        return t, body, None
    except urllib.error.HTTPError as exc:
        t["total"] = time.perf_counter() - t0
        t["http"] = exc.code
        return t, None, f"HTTP {exc.code}"
    except Exception as exc:  # noqa: BLE001
        t["total"] = time.perf_counter() - t0
        return t, None, classify_exc(exc)


def call_curl(station: str, date: str) -> tuple[dict, str | None, str | None]:
    url = f"{API_URL}?{build_query(station, date)}"
    assert urllib.parse.urlsplit(url).hostname == HOST and url.startswith("https://")
    fd, body_path = tempfile.mkstemp(prefix="khoa_body_")
    os.close(fd)
    fmt = "%{http_code}|%{time_namelookup}|%{time_connect}|%{time_appconnect}|%{time_starttransfer}|%{time_total}|%{ssl_verify_result}|%{remote_ip}"
    # The URL (with key) goes in through stdin config, never argv, so it is not in the process list.
    cmd = ["curl", "--silent", "--show-error", "--config", "-", "--proto", "=https", "--proto-redir", "=https",
           "--max-redirs", "0", "--connect-timeout", str(TIMEOUT), "--max-time", str(TIMEOUT),
           "--header", "Accept: application/json, application/xml", "--user-agent", "birdmap-tide/2.0",
           "--output", body_path, "--write-out", fmt]
    try:
        p = subprocess.run(cmd, input=f'url = "{url}"\n', capture_output=True, text=True, timeout=TIMEOUT + 15)
        parts = (p.stdout.strip().split("|") + [""] * 8)[:8]

        def f(x):
            try:
                v = float(x)
                return v if v > 0 else None
            except ValueError:
                return None

        dns, tcp, tls, ttfb, total = (f(x) for x in parts[1:6])
        t = {"dns": dns, "tcp": None if tcp is None or dns is None else tcp - dns,
             "tls": None if tls is None or tcp is None else tls - tcp, "ttfb": ttfb, "total": total,
             "http": parts[0], "verify": parts[6], "ip": parts[7]}
        out("  curl_remote_ip/ssl_verify_result", f"{parts[7]}/{parts[6]}")
        if p.returncode:
            stage = CURL_EXIT.get(p.returncode, f"curl_exit_{p.returncode}")
            if p.returncode == 28:  # timing variables show how far it got
                stage += "@" + ("dns" if dns is None else "tcp" if tcp is None else "tls" if tls is None
                                else "응답대기(서버 처리/수신)")
            return t, None, stage
        return t, Path(body_path).read_text(encoding="utf-8", errors="replace"), None
    except subprocess.TimeoutExpired:
        return {"http": "미확인"}, None, "subprocess_timeout"
    finally:
        try:
            os.unlink(body_path)
        except OSError:
            pass


def authenticated() -> None:
    out("== [3] KHOA 인증 요청 (최대 4건, 재시도 0)")
    if not KEY:
        out("KHOA_API_KEY 미설정 - 인증 요청 생략")
        return
    for station, name, date in CASES:
        for client, fn in (("urllib", call_urllib), ("curl", call_curl)):
            t, body, err = fn(station, date)
            code = report(client, station, name, date, t, body, err)
            http = t.get("http")
            if str(http).isdigit() and int(http) in STOP_HTTP or code in STOP_CODES:
                out("!! 인증 오류/IP 차단/호출량 제한 징후 - 추가 인증 요청 중단", f"http={http} api={code}")
                return


def main() -> int:
    environment()
    network_stages()
    authenticated()
    out("== 종료: 진단 전용, 파일 변경·커밋·업로드 없음")
    return 0


if __name__ == "__main__":
    sys.exit(main())

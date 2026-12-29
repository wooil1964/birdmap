"""Regression tests for tide identity, date, cache and outage handling."""
import copy
import http.client
import io
import json
import tempfile
import unittest
import urllib.error
from argparse import Namespace
from contextlib import redirect_stdout
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import update_tide as daily
import update_tide_month as monthly
import build_tide_station_mapping as mapping
import audit_tide_health as health


NOW = datetime(2026, 9, 6, 10, 0, tzinfo=daily.KST)
SITE = {"id": "19", "name": "유부도", "stationName": "군산외항", "stationCode": "DT_0018", "ruleKey": "mudflat_high_tide", "mappingMethod": "reviewed_site_mapping"}


def payload(date="2026-09-06", name="군산", level=0):
    return {"response": {"header": {"resultCode": "00"}, "body": {"items": {"item": [
        {"obsvtrNm": name, "predcDt": date + " 04:10:00", "predcTdlvVl": level, "extrSe": 2},
        {"obsvtrNm": name, "predcDt": date + " 10:20:00", "predcTdlvVl": 712, "extrSe": 1},
    ]}}}}


def result(date="2026-09-06"):
    return daily.build_site_result(SITE, payload(date), NOW, date)


class TideTests(unittest.TestCase):
    def test_diagnostics_never_include_secret_or_arbitrary_transport_url(self):
        key = "synthetic/secret+value="
        with patch.dict(daily.os.environ, {"KHOA_API_KEY": key}):
            self.assertEqual(daily.safe_error(RuntimeError("https://example.test/?serviceKey=" + key)), "RuntimeError")
            self.assertNotIn(key, daily.safe_error(daily.PredictionError(key)))
            self.assertNotIn("synthetic", daily.safe_error(daily.PredictionError("serviceKey=synthetic%2Fsecret%2Bvalue%3D&obsCode=DT_0018")))

    def test_health_distinguishes_live_fallback_and_unavailable(self):
        self.assertEqual(health.api_health_status(True, 99, 0, 0), "ok")
        self.assertEqual(health.api_health_status(True, 0, 99, 0), "api_failed_fallback_available")
        self.assertEqual(health.api_health_status(True, 0, 0, 99), "api_failed_no_data")
        self.assertEqual(health.api_health_status(True, 98, 1, 0), "partial_api_success")
        self.assertEqual(health.api_health_status(False, 99, 0, 0), "stale_daily_data")

    def test_tomorrow_failure_warns_even_when_today_is_live(self):
        day = result()
        day["tomorrow"] = daily.no_data(SITE, "2026-09-07", "timeout")
        data = {"date": "2026-09-06", "tomorrowDate": "2026-09-07", "sites": {"19": day}}
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "health.json"
            with patch.object(health, "read_json", side_effect=lambda p: data if p == health.TIDE_TODAY_PATH else {}), \
                 patch.object(health, "load_tide_sites", return_value=[SITE]), \
                 patch.object(health, "resolve_tide_sites", return_value=([SITE], 0)), \
                 patch.object(health, "datetime") as clock, patch.object(health, "OUTPUT_PATH", output), redirect_stdout(io.StringIO()):
                clock.now.return_value = NOW
                health.main()
            report = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(report["status"], "partial_api_success")
            self.assertEqual(report["liveSuccessCount"], 1)
            self.assertEqual(report["tomorrowLiveSuccessCount"], 0)
            self.assertEqual(report["tomorrowUnavailableSiteCount"], 1)

    def test_official_field_zero_and_negative_levels(self):
        for level in (0, -8.5):
            self.assertEqual(daily.build_site_result(SITE, payload(level=level), NOW)["lowTideLevel"], str(level))

    def test_reject_wrong_date_station_and_invalid_values(self):
        for data in (payload("2026-09-05"), payload(name="부산"), payload(level="NaN"), payload(level="")):
            with self.assertRaises(daily.PredictionError):
                daily.build_site_result(SITE, data, NOW)

    def test_do_not_shift_levels_when_one_is_missing(self):
        data = payload()
        del data["response"]["body"]["items"]["item"][0]["predcTdlvVl"]
        with self.assertRaises(daily.PredictionError):
            daily.build_site_result(SITE, data, NOW)

    def test_previous_tomorrow_precedes_month_and_keeps_generation(self):
        old = {"tomorrowDate": "2026-09-06", "sites": {"19": {**SITE, "tomorrow": result()}}}
        old["sites"]["19"]["tomorrow"]["generatedAt"] = "2026-09-05 06:00 KST"
        month = {"generatedAt": "2026-09-06 03:00 KST", "sites": {"19": {**SITE, "days": [result()]}}}
        reused = daily.fallback_for_date([SITE], "2026-09-06", old, month)["19"]
        self.assertEqual(reused["cacheSource"], "previous_tomorrow")
        self.assertEqual(reused["generatedAt"], "2026-09-05 06:00 KST")
        self.assertFalse(reused["stale"])
        self.assertTrue(reused["cacheReused"])
        self.assertNotIn("staleDaily", reused)

    def test_month_fallback_shared_only_by_identical_code_date(self):
        month = {"generatedAt": "2026-09-05 03:00 KST", "sites": {"other": {**SITE, "days": [result()]}}}
        other = dict(SITE, id="20", name="새만금")
        wrong = dict(SITE, id="21", stationCode="DT_0024")
        values = daily.fallback_for_date([SITE, other, wrong], "2026-09-06", {}, month)
        self.assertEqual(set(values), {"19", "20"})
        self.assertEqual(values["20"]["name"], "새만금")
        self.assertFalse(daily.fallback_for_date([SITE], "2026-09-07", {}, month))

    def test_legacy_month_provenance_and_unknown_stale_generation(self):
        day = result()
        for key in ("stationCode", "stationName", "generatedAt", "updated"):
            day.pop(key, None)
        month = {"generatedAt": "2026-09-04 03:00 KST", "sites": {"19": {**SITE, "days": [day]}}}
        value = daily.fallback_for_date([SITE], "2026-09-06", {}, month)["19"]
        self.assertEqual(value["generatedAt"], month["generatedAt"])
        day["stale"] = True
        value = daily.fallback_for_date([SITE], "2026-09-06", {}, month)["19"]
        self.assertEqual(value["generatedAt"], "")
        self.assertTrue(value["generationTimeUnknown"])

    def test_mapping_change_rejects_old_forecast(self):
        old = {"date": "2026-09-06", "sites": {"19": result()}}
        self.assertFalse(daily.fallback_for_date([dict(SITE, stationCode="SO_0564")], "2026-09-06", old, {}))

    def test_empty_placeholder_cannot_mask_month_fallback(self):
        old = {"date": "2026-09-06", "sites": {"19": daily.no_data(SITE, "2026-09-06", "timeout")}}
        month = {"sites": {"19": {**SITE, "days": [result()]}}}
        self.assertEqual(daily.fallback_for_date([SITE], "2026-09-06", old, month)["19"]["fallbackSource"], "tide_month")

    def test_full_run_exact_station_date_dedup_and_dates(self):
        calls = []
        def request(key, code, date, diagnostic=False, stats=None):
            calls.append((code, date))
            stats.record(code, date)
            p = payload(datetime.strptime(date, "%Y%m%d").date().isoformat())
            for row in p["response"]["body"]["items"]["item"]:
                row.pop("obsvtrNm")
            return p
        with patch.object(daily, "request_prediction", side_effect=request), redirect_stdout(io.StringIO()):
            data = daily.build_daily_output("test", NOW)
        self.assertEqual(len(calls), len(set(calls)))
        self.assertEqual(len(calls), 2 * data["uniqueStationCount"])
        self.assertEqual(data["liveSuccessCount"], data["linkedSiteCount"])
        self.assertEqual(data["apiRequestCount"], len(calls))
        self.assertEqual(data["siteCount"], data["targetSiteCount"])
        for day in data["sites"].values():
            self.assertEqual(day["date"], "2026-09-06")
            self.assertEqual(day["tomorrow"]["date"], "2026-09-07")
            if not day["tomorrow"].get("dataUnavailable"):
                self.assertEqual(day["tomorrow"]["generatedAt"], "2026-09-06 10:00 KST")

    def test_later_outage_cannot_downgrade_successful_same_date_predictions(self):
        def request(key, code, date, diagnostic=False, stats=None):
            stats.record(code, date)
            data = payload(datetime.strptime(date, "%Y%m%d").date().isoformat())
            for row in data["response"]["body"]["items"]["item"]:
                row.pop("obsvtrNm")
            return data

        with patch.object(daily, "request_prediction", side_effect=request), redirect_stdout(io.StringIO()):
            successful = daily.build_daily_output("test", NOW)

        def saved(path):
            return successful if path == daily.OUTPUT_PATH else {}

        with patch.object(daily, "read_optional_json", side_effect=saved), \
             patch.object(daily, "request_prediction", side_effect=daily.PredictionError("timeout")) as call, \
             redirect_stdout(io.StringIO()):
            preserved = daily.build_daily_output("test", NOW)

        call.assert_not_called()
        self.assertEqual(preserved["liveSuccessCount"], preserved["targetSiteCount"])
        self.assertEqual(preserved["tomorrowLiveSuccessCount"], preserved["targetSiteCount"])
        self.assertEqual(preserved["freshCacheCount"], preserved["targetSiteCount"])
        self.assertEqual(preserved["fallbackCount"], 0)
        self.assertEqual(preserved["apiRequestCount"], 0)
        self.assertTrue(daily.daily_output_is_complete(preserved, NOW))
        self.assertTrue(all(day.get("stale") is False for day in preserved["sites"].values()))
        self.assertTrue(all(day["tomorrow"].get("stale") is False for day in preserved["sites"].values()))

    def test_current_check_requires_complete_exact_today_and_tomorrow(self):
        day = result()
        day["tomorrow"] = result("2026-09-07")
        data = {
            "date": "2026-09-06", "tomorrowDate": "2026-09-07",
            "targetSiteCount": 1, "sites": {"19": day},
        }
        self.assertTrue(daily.daily_output_is_complete(data, NOW))
        stale = copy.deepcopy(data)
        stale["sites"]["19"]["tomorrow"]["stale"] = True
        self.assertFalse(daily.daily_output_is_complete(stale, NOW))
        wrong_date = copy.deepcopy(data)
        wrong_date["date"] = "2026-09-05"
        self.assertFalse(daily.daily_output_is_complete(wrong_date, NOW))

    def test_all_api_failures_keep_every_site_and_true_counters(self):
        month = {"sites": {"19": {**SITE, "days": [result(), result("2026-09-07")]}}}
        for day in month["sites"]["19"]["days"]:
            day["generatedAt"] = "2026-09-05 06:00 KST"
        def saved(path):
            return month if path == daily.TIDE_MONTH_PATH else {}
        with patch.object(daily, "read_optional_json", side_effect=saved), \
             patch.object(daily, "request_prediction", side_effect=daily.PredictionError("timeout")), redirect_stdout(io.StringIO()):
            data = daily.build_daily_output("test", NOW)
        self.assertEqual(data["liveSuccessCount"], 0)
        self.assertEqual(data["failedCount"], data["targetSiteCount"])
        self.assertEqual(data["siteCount"], data["targetSiteCount"])
        self.assertGreater(data["monthFallbackCount"], 0)
        self.assertEqual(data["fallbackCount"], sum(daily.has_tide_data(d) for d in data["sites"].values()))
        self.assertTrue(all(d["stale"] for d in data["sites"].values()))
        self.assertEqual(data["sites"]["19"]["generatedAt"], "2026-09-05 06:00 KST")
        self.assertEqual(data["sites"]["19"]["refreshedAt"], "2026-09-06 10:00 KST")
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "health.json"
            with patch.object(health, "read_json", side_effect=lambda p: data if p == health.TIDE_TODAY_PATH else month), \
                 patch.object(health, "datetime") as clock, patch.object(health, "OUTPUT_PATH", output), redirect_stdout(io.StringIO()):
                clock.now.return_value = NOW
                health.main()
            report = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(report["status"], "api_failed_fallback_available")
            self.assertTrue(report["apiLiveWarning"])
            self.assertEqual(report["liveSuccessCount"], 0)
            self.assertEqual(report["reusedCount"], data["reusedCount"])
            self.assertEqual(report["siteCount"], 104)

    def test_timeout_retry_counts_actual_attempts(self):
        stats = daily.RequestStats()
        response = unittest.mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(payload()).encode()
        with patch.object(daily.urllib.request, "urlopen", side_effect=[TimeoutError(), response]), patch.object(daily.time, "sleep"):
            daily.request_prediction("not-a-real-key", "DT_0018", "20260906", stats=stats)
        self.assertEqual(stats.snapshot()["apiRequestCount"], 2)
        self.assertEqual(stats.snapshot()["timeoutCount"], 1)
        self.assertEqual(stats.snapshot()["retryCount"], 1)

    def test_connection_close_or_reset_retries_and_recovers(self):
        for error_type in (http.client.RemoteDisconnected, ConnectionResetError):
            with self.subTest(error=error_type.__name__):
                stats = daily.RequestStats()
                response = unittest.mock.MagicMock()
                response.__enter__.return_value.read.return_value = json.dumps(payload()).encode()
                with patch.object(daily.urllib.request, "urlopen", side_effect=[error_type("synthetic"), response]) as call, \
                     patch.object(daily.time, "sleep") as sleep:
                    actual = daily.request_prediction("test", "DT_0018", "20260906", stats=stats)
                self.assertEqual(actual, payload())
                self.assertEqual(call.call_count, 2)
                sleep.assert_called_once_with(daily.RETRY_DELAYS_SECONDS[0])
                counts = stats.snapshot()
                self.assertEqual(counts["apiRequestCount"], 2)
                self.assertEqual(counts["retryCount"], 1)
                self.assertEqual(counts["timeoutCount"], 0)

    def test_repeated_connection_close_stops_at_retry_limit_and_hides_secret(self):
        stats = daily.RequestStats()
        key = "synthetic/secret+value="
        error = http.client.RemoteDisconnected("https://example.test/?serviceKey=" + key)
        with patch.object(daily.urllib.request, "urlopen", side_effect=error) as call, \
             patch.object(daily.time, "sleep") as sleep:
            with self.assertRaises(daily.PredictionError) as caught:
                daily.request_prediction(key, "DT_0018", "20260906", stats=stats)
        self.assertEqual(str(caught.exception), "KHOA transport error: RemoteDisconnected")
        self.assertNotIn(key, str(caught.exception))
        self.assertEqual(call.call_count, 2)
        sleep.assert_called_once_with(daily.RETRY_DELAYS_SECONDS[0])
        counts = stats.snapshot()
        self.assertEqual(counts["apiRequestCount"], 2)
        self.assertEqual(counts["retryCount"], 1)
        self.assertEqual(counts["timeoutCount"], 0)

    def test_timeout_then_connection_close_does_not_add_a_third_attempt(self):
        stats = daily.RequestStats()
        with patch.object(daily.urllib.request, "urlopen", side_effect=[TimeoutError(), http.client.RemoteDisconnected()]) as call, \
             patch.object(daily.time, "sleep"):
            with self.assertRaisesRegex(daily.PredictionError, "KHOA transport error: RemoteDisconnected"):
                daily.request_prediction("test", "DT_0018", "20260906", stats=stats)
        self.assertEqual(call.call_count, 2)
        counts = stats.snapshot()
        self.assertEqual(counts["apiRequestCount"], 2)
        self.assertEqual(counts["retryCount"], 1)
        self.assertEqual(counts["timeoutCount"], 1)

    def test_connection_close_does_not_retry_when_budget_is_insufficient(self):
        stats = daily.RequestStats()
        with patch.object(stats, "remaining", side_effect=[600, 600, 2]), \
             patch.object(daily.urllib.request, "urlopen", side_effect=http.client.RemoteDisconnected()) as call, \
             patch.object(daily.time, "sleep") as sleep:
            with self.assertRaisesRegex(daily.PredictionError, "KHOA transport error: RemoteDisconnected"):
                daily.request_prediction("test", "DT_0018", "20260906", stats=stats)
        call.assert_called_once()
        sleep.assert_not_called()
        counts = stats.snapshot()
        self.assertEqual(counts["apiRequestCount"], 1)
        self.assertEqual(counts["retryCount"], 0)
        self.assertEqual(counts["budgetSkippedRequestCount"], 1)

    def test_http_auth_errors_do_not_retry(self):
        for code in (401, 403):
            with self.subTest(status=code):
                stats = daily.RequestStats()
                error = urllib.error.HTTPError("https://example.test/?serviceKey=synthetic", code, "auth", {}, None)
                with patch.object(daily.urllib.request, "urlopen", side_effect=error) as call, \
                     patch.object(daily.time, "sleep") as sleep:
                    with self.assertRaisesRegex(daily.PredictionError, f"KHOA HTTP {code}"):
                        daily.request_prediction("synthetic", "DT_0018", "20260906", stats=stats)
                call.assert_called_once()
                sleep.assert_not_called()
                self.assertEqual(stats.snapshot()["retryCount"], 0)

    def test_monthly_connection_close_recovers_shared_station_date(self):
        second = dict(SITE, id="20", name="새만금")
        response = unittest.mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(payload()).encode()
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "month.json"
            args = Namespace(days=1, list_targets=False, target_site_ids="19,20", output=str(output))
            with patch.object(monthly, "parse_args", return_value=args), \
                 patch.object(monthly, "resolve_targets", return_value=[SITE, second]), \
                 patch.dict(monthly.os.environ, {"KHOA_API_KEY": "test"}), \
                 patch.object(monthly, "datetime", frozen(NOW)), \
                 patch.object(daily.urllib.request, "urlopen", side_effect=[http.client.RemoteDisconnected(), response]) as call, \
                 patch.object(daily.time, "sleep"), redirect_stdout(io.StringIO()):
                monthly.main()
            actual = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(call.call_count, 2)
        self.assertEqual(actual["status"], "ok")
        self.assertEqual(actual["apiRequestCount"], 2)
        self.assertEqual(actual["retryCount"], 1)
        self.assertEqual(actual["timeoutCount"], 0)
        self.assertEqual(actual["successfulRequestCount"], 1)
        self.assertEqual(actual["failedRequestCount"], 0)
        for site in actual["sites"].values():
            day = site["days"][0]
            self.assertEqual(day["date"], "2026-09-06")
            self.assertEqual(day["stationCode"], "DT_0018")
            self.assertFalse(day["stale"])
            self.assertTrue(daily.has_tide_data(day))

    def test_gateway_timeout_retries_and_permanent_auth_does_not(self):
        for code, attempts in (("05", 2), ("30", 1)):
            stats = daily.RequestStats()
            response = unittest.mock.MagicMock()
            response.__enter__.return_value.read.return_value = json.dumps({"response": {"header": {"resultCode": code}}}).encode()
            with patch.object(daily.urllib.request, "urlopen", return_value=response), patch.object(daily.time, "sleep"):
                with self.assertRaises(daily.PredictionError):
                    daily.request_prediction("test", "DT_0018", "20260906", stats=stats)
            self.assertEqual(stats.snapshot()["apiRequestCount"], attempts)
            self.assertEqual(stats.snapshot()["timeoutCount"], attempts if code == "05" else 0)

    def test_budget_exhaustion_makes_no_network_calls(self):
        stats = daily.RequestStats(-1)
        with patch.object(daily.urllib.request, "urlopen") as call:
            with self.assertRaises(daily.PredictionError):
                daily.request_prediction("test", "DT_0018", "20260906", stats=stats)
        call.assert_not_called()
        self.assertEqual(stats.snapshot()["apiRequestCount"], 0)

    def test_month_cache_expires_and_rejects_different_station(self):
        day = result()
        self.assertTrue(monthly.reusable_month_day(day, "DT_0018", NOW))
        self.assertFalse(monthly.reusable_month_day(day, "DT_0024", NOW))
        self.assertTrue(monthly.reusable_month_day(day, "DT_0018", NOW + timedelta(days=7, seconds=-1)))
        self.assertFalse(monthly.reusable_month_day(day, "DT_0018", NOW + timedelta(days=7)))
        self.assertFalse(monthly.reusable_month_day(dict(day, stale=True), "DT_0018", NOW))
        self.assertTrue(monthly.reusable_month_day(dict(day, stale=True, fallbackSource="monthly_cache"), "DT_0018", NOW))
        reused = monthly.reused_month_cache_day(dict(
            day,
            stale=True,
            fallbackSource="monthly_cache",
            error="timeout",
            generationTimeUnknown=True,
            staleDaily=True,
            monthFallback=True,
        ))
        self.assertFalse(reused["stale"])
        self.assertTrue(reused["cacheReused"])
        self.assertEqual(reused["cacheSource"], "monthly_cache")
        for key in ("fallbackSource", "error", "generationTimeUnknown", "staleDaily", "monthFallback"):
            self.assertNotIn(key, reused)

    def test_official_mapping_and_protected_sites(self):
        data = json.loads(daily.MAPPING_PATH.read_text(encoding="utf-8"))
        mapping.validate_mapping(data, daily.load_tide_sites(), mapping.load_catalog())
        self.assertEqual(data["sites"]["107"]["tideStationCode"], "SO_1268")
        self.assertEqual(data["sites"]["19"]["tideStationCode"], "DT_0018")
        altered = copy.deepcopy(data)
        altered["sites"]["19"]["tideStationCode"] = "DT_9999"
        with self.assertRaises(RuntimeError):
            mapping.validate_mapping(altered, daily.load_tide_sites(), mapping.load_catalog())

    def test_monthly_main_deduplicates_shared_station_and_reuses_cache(self):
        second = dict(SITE, id="20", name="새만금")
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "month.json"
            args = Namespace(days=2, list_targets=False, target_site_ids="19,20", output=str(output))
            def request(key, code, date, diagnostic=False, stats=None):
                stats.record(code, date)
                return payload(datetime.strptime(date, "%Y%m%d").date().isoformat())
            with patch.object(monthly, "parse_args", return_value=args), patch.object(monthly, "resolve_targets", return_value=[SITE, second]), \
                 patch.dict(monthly.os.environ, {"KHOA_API_KEY": "test"}), patch.object(monthly, "datetime") as clock, \
                 patch.object(monthly, "request_prediction", side_effect=request) as call, redirect_stdout(io.StringIO()):
                clock.now.return_value = NOW
                clock.strptime.side_effect = datetime.strptime
                monthly.main()
                self.assertEqual(call.call_count, 2)
                first = json.loads(output.read_text(encoding="utf-8"))
                self.assertEqual(first["apiRequestCount"], 2)
                call.reset_mock()
                monthly.main()
                call.assert_not_called()
                cached = json.loads(output.read_text(encoding="utf-8"))
                self.assertEqual(cached["cachedDataCount"], 4)
                self.assertEqual(cached["apiRequestCount"], 0)
                self.assertEqual(cached["sites"]["19"]["days"][0]["generatedAt"], first["sites"]["19"]["days"][0]["generatedAt"])
                self.assertEqual(cached["sites"]["19"]["days"][0]["refreshedAt"], "2026-09-06 10:00 KST")
                for site in cached["sites"].values():
                    for day in site["days"]:
                        self.assertFalse(day["stale"])
                        self.assertTrue(day["cacheReused"])
                        self.assertEqual(day["cacheSource"], "monthly_cache")
                        self.assertNotIn("fallbackSource", day)
                for site in cached["sites"].values():
                    for day in site["days"]:
                        day["generatedAt"] = "2026-08-25 06:00 KST"
                output.write_text(json.dumps(cached), encoding="utf-8")
                call.side_effect = daily.PredictionError("timeout")
                monthly.main()
                reused = json.loads(output.read_text(encoding="utf-8"))
                self.assertEqual(reused["reusedDataCount"], 4)
                self.assertEqual(reused["sites"]["19"]["days"][0]["generatedAt"], "2026-08-25 06:00 KST")
                self.assertTrue(reused["sites"]["19"]["days"][0]["stale"])
                self.assertEqual(reused["sites"]["19"]["days"][0]["fallbackSource"], "previous_month")
                # Expired cache plus API failure retains original dates/values.
                clock.now.return_value = NOW + timedelta(days=7)
                call.side_effect = daily.PredictionError("timeout")
                monthly.main()
                unavailable = json.loads(output.read_text(encoding="utf-8"))
                self.assertEqual(len(unavailable["sites"]["19"]["days"]), 2)
                self.assertTrue(unavailable["sites"]["19"]["days"][0]["dataUnavailable"])

    def test_official_sample_values_match_saved_unchanged_station_forecasts(self):
        official = json.loads(Path(__file__).with_name("tide_official_samples.json").read_text(encoding="utf-8"))["stations"]
        stored = json.loads(daily.TIDE_MONTH_PATH.read_text(encoding="utf-8"))
        checked = 0
        for site in stored["sites"].values():
            sample = official.get(site["stationCode"], {})
            by_date = {day["searchDate"]: day for day in sample.get("days", [])}
            for day in site["days"]:
                expected = by_date.get(day["date"])
                if not expected or not daily.has_tide_data(day):
                    continue
                for kind in ("low", "high"):
                    events = [expected.get("lvl" + str(i), "").split("/") for i in range(1, 5)]
                    events = [event for event in events if len(event) == 4 and event[1] == kind]
                    self.assertEqual(day[kind + "Tide"], ", ".join(e[0] for e in events) or "정보 없음")
                    if events:
                        self.assertEqual([float(x) for x in day[kind + "TideLevel"].split(",")], [float(e[3]) for e in events])
                checked += 1
        # Snapshot overlap expires as the production monthly window advances;
        # the downloaded official samples remain available for manual review.
        if not checked:
            self.skipTest("Official sample dates are outside the rolling monthly window")



# ---------------------------------------------------------------------------
# Daily/monthly refresh order. Incident 2026-12-03: the monthly job committed a window
# starting at the new KST date before the daily job ran; the daily job then tested the
# stale daily file against it before rebuilding and failed on every retry.
# These tests run the real updaters with a stubbed KHOA API in the step order of
# update-tide.yml and update-tide-month.yml, and gate "commits" with the same checks.
import os
import re
import shutil
import subprocess
import sys

import check_tide_today_fresh as freshness

SCRIPTS = Path(__file__).resolve().parent
WORKFLOWS = SCRIPTS.parent / "workflows"
PAIR_TEST = "실제 tide_month.json 구조에서"
DATA_FILES = ("tide_today.json", "tide_month.json")


def kst(*parts):
    return datetime(*parts, tzinfo=daily.KST)


def frozen(now):
    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz else now
    return Frozen


def khoa(fail=lambda code, date: False, shift_days=0):
    """KHOA stub: payload for the requested date, or a timeout when fail(code, date)."""
    def request(key, code, date_text, diagnostic=False, stats=None):
        if stats:
            stats.record(code, date_text)
        if fail(code, date_text):
            raise daily.PredictionError("KHOA timeout", True, True)
        date = datetime.strptime(date_text, "%Y%m%d").date() + timedelta(days=shift_days)
        data = payload(date.isoformat())
        for row in data["response"]["body"]["items"]["item"]:
            row.pop("obsvtrNm")
        return data
    return request


ALL_DOWN = khoa(fail=lambda code, date: True)
HALF_DOWN = khoa(fail=lambda code, date: int(re.sub(r"\D", "", code) or 0) % 2 == 0)


class Pipeline:
    """`repo` holds committed files; each job works on a copy and commits only after every check."""

    def __init__(self, folder, month_days=7):
        self.repo = Path(folder) / "repo"
        self.work = Path(folder) / "work"
        self.repo.mkdir()
        self.month_days = month_days
        self.log = []

    def snapshot(self):
        return {name: (self.repo / name).read_bytes() for name in DATA_FILES if (self.repo / name).exists()}

    def _checkout(self):
        shutil.rmtree(self.work, ignore_errors=True)
        self.work.mkdir()
        for name in DATA_FILES:
            if (self.repo / name).exists():
                shutil.copy(self.repo / name, self.work / name)

    def _build_daily(self, now, api):
        with patch.object(daily, "OUTPUT_PATH", self.work / "tide_today.json"), \
             patch.object(daily, "TIDE_MONTH_PATH", self.work / "tide_month.json"), \
             patch.object(daily, "datetime", frozen(now)), patch.object(daily.sys, "argv", ["update_tide.py"]), \
             patch.dict(daily.os.environ, {"KHOA_API_KEY": "test"}), \
             patch.object(daily, "request_prediction", side_effect=api), redirect_stdout(io.StringIO()):
            daily.main()
        error = freshness.freshness_error(self._json("tide_today.json"), now)
        if error:
            raise AssertionError(error)

    def _build_month(self, now, api):
        args = Namespace(days=self.month_days, list_targets=False,
                         target_site_ids=",".join(monthly.DEFAULT_TARGET_SITE_IDS), output=str(self.work / "tide_month.json"))
        with patch.object(monthly, "parse_args", return_value=args), patch.object(monthly, "datetime", frozen(now)), \
             patch.dict(monthly.os.environ, {"KHOA_API_KEY": "test"}), \
             patch.object(monthly, "request_prediction", side_effect=api), redirect_stdout(io.StringIO()):
            monthly.main()

    def _json(self, name, folder=None):
        return json.loads(((folder or self.work) / name).read_text(encoding="utf-8"))

    def pair_ok(self, folder=None):
        result = subprocess.run(["node", "--test", "--test-name-pattern", PAIR_TEST, str(SCRIPTS / "test_tide_fallback.mjs")],
                                env={**os.environ, "TIDE_DATA_DIR": str(folder or self.work)},
                                capture_output=True, text=True, encoding="utf-8")
        return result.returncode == 0

    def _commit(self, names):
        for name in names:
            shutil.copy(self.work / name, self.repo / name)

    def daily_job(self, now, api, schedule=True):
        """update-tide.yml: skip check -> build -> freshness -> pair test on new data -> commit."""
        self._checkout()
        if schedule and (self.work / "tide_today.json").exists() and \
                daily.daily_output_is_complete(self._json("tide_today.json"), now):
            self.log.append(("daily", now, "skipped"))
            return "skipped"
        try:
            self._build_daily(now, api)
        except (AssertionError, RuntimeError, daily.PredictionError) as exc:
            self.log.append(("daily", now, f"failed: {exc}"))
            return "failed"
        if not self.pair_ok():
            self.log.append(("daily", now, "failed: pair"))
            return "failed"
        self._commit(["tide_today.json"])
        self.log.append(("daily", now, "committed"))
        return "committed"

    def monthly_job(self, now, api, daily_api=None):
        """update-tide-month.yml: refresh daily when not current -> build month -> pair test -> commit."""
        self._checkout()
        refreshed = False
        try:
            if not ((self.work / "tide_today.json").exists() and
                    daily.daily_output_is_complete(self._json("tide_today.json"), now)):
                self._build_daily(now, daily_api or api)
                refreshed = True
            self._build_month(now, api)
        except (AssertionError, RuntimeError, daily.PredictionError) as exc:
            self.log.append(("monthly", now, f"failed: {exc}"))
            return "failed"
        if not self.pair_ok():
            self.log.append(("monthly", now, "failed: pair"))
            return "failed"
        self._commit(["tide_month.json"] + (["tide_today.json"] if refreshed else []))
        self.log.append(("monthly", now, "committed"))
        return "committed"

    def legacy_monthly_commit(self, now, api):
        """The production monthly job before this change: no daily refresh, no pair check."""
        self._checkout()
        self._build_month(now, api)
        self._commit(["tide_month.json"])

    def assert_consistent(self, test, now):
        test.assertEqual(self._json("tide_today.json", self.repo)["date"], now.date().isoformat())
        test.assertTrue(self.pair_ok(self.repo), self.log[-3:])


class TideRefreshOrderTests(unittest.TestCase):
    def setUp(self):
        if not shutil.which("node"):
            self.fail("node is required for the daily/monthly pair check")
        self.folder = tempfile.TemporaryDirectory()
        self.pipe = Pipeline(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def start(self, now):
        self.assertEqual(self.pipe.monthly_job(now, khoa()), "committed")
        self.pipe.assert_consistent(self, now)

    def test_incident_monthly_first_no_longer_blocks_daily(self):
        self.start(kst(2026, 12, 2, 3, 2))
        self.pipe.legacy_monthly_commit(kst(2026, 12, 3, 0, 9), khoa())
        self.assertFalse(self.pipe.pair_ok(self.pipe.repo), "the old pre-build gate failed on exactly this state")
        self.assertEqual(self.pipe.daily_job(kst(2026, 12, 3, 1, 39), khoa()), "committed")
        self.pipe.assert_consistent(self, kst(2026, 12, 3, 1, 39))

    def test_monthly_first_refreshes_daily_and_commits_a_consistent_pair(self):
        self.start(kst(2026, 12, 2, 3, 2))
        self.assertEqual(self.pipe.monthly_job(kst(2026, 12, 3, 0, 9), khoa()), "committed")
        self.pipe.assert_consistent(self, kst(2026, 12, 3, 0, 9))
        self.assertEqual(self.pipe.daily_job(kst(2026, 12, 3, 1, 39), khoa()), "skipped")

    def test_month_and_year_boundaries_in_both_orders_and_with_delays(self):
        sequences = [
            [("daily", kst(2026, 12, 31, 0, 5)), ("monthly", kst(2027, 1, 1, 0, 1)), ("daily", kst(2027, 1, 1, 5, 40))],
            [("monthly", kst(2026, 12, 31, 23, 59)), ("daily", kst(2027, 1, 1, 0, 0)), ("monthly", kst(2027, 1, 1, 3, 15))],
            [("daily", kst(2027, 1, 31, 23, 58)), ("monthly", kst(2027, 2, 1, 0, 9)), ("daily", kst(2027, 2, 1, 10, 35))],
            [("monthly", kst(2027, 2, 28, 3, 15)), ("monthly", kst(2027, 3, 1, 0, 2)), ("daily", kst(2027, 3, 1, 8, 35))],
        ]
        for steps in sequences:
            with self.subTest(start=steps[0][1].isoformat()):
                self.tearDown(); self.setUp()
                self.start(steps[0][1] - timedelta(days=1))
                for job, now in steps:
                    getattr(self.pipe, job + "_job")(now, khoa())
                    self.pipe.assert_consistent(self, now)

    def test_schedule_delays_and_missed_runs_recover_without_manual_dates(self):
        self.start(kst(2027, 3, 10, 0, 5))
        # No daily run for three days; a delayed monthly run arrives late at night.
        self.assertEqual(self.pipe.monthly_job(kst(2027, 3, 13, 23, 50), khoa()), "committed")
        self.pipe.assert_consistent(self, kst(2027, 3, 13, 23, 50))
        # The daily run lands seconds after KST midnight.
        self.assertEqual(self.pipe.daily_job(kst(2027, 3, 14, 0, 0), khoa()), "committed")
        self.pipe.assert_consistent(self, kst(2027, 3, 14, 0, 0))
        # Legacy-style monthly commit two days ahead of a stale daily (manual push, old runner).
        self.pipe.legacy_monthly_commit(kst(2027, 3, 16, 0, 9), khoa())
        self.assertEqual(self.pipe.daily_job(kst(2027, 3, 16, 6, 5), khoa()), "committed")
        self.pipe.assert_consistent(self, kst(2027, 3, 16, 6, 5))

    def test_long_khoa_outage_never_stops_either_job(self):
        self.start(kst(2027, 4, 1, 0, 5))
        # Outage shorter than the monthly window: the last good window still covers every day.
        for day in range(1, self.pipe.month_days - 1):
            morning, night = kst(2027, 4, 1 + day, 0, 30), kst(2027, 4, 1 + day, 3, 15)
            first, second = (("daily", morning), ("monthly", night)) if day % 2 else (("monthly", morning), ("daily", night))
            for job, now in (first, second):
                result = getattr(self.pipe, job + "_job")(now, ALL_DOWN)
                self.assertNotEqual(result, "failed", self.pipe.log[-1])
                self.pipe.assert_consistent(self, now)
            today = self.pipe._json("tide_today.json", self.pipe.repo)
            month = self.pipe._json("tide_month.json", self.pipe.repo)
            self.assertEqual(today["siteCount"], today["targetSiteCount"])
            self.assertEqual(month["successfulRequestCount"], 0, "KHOA answered nothing")
            self.assertGreater(month["failedRequestCount"], 0)
        # KHOA returns: the next run restores live data.
        now = kst(2027, 4, self.pipe.month_days, 0, 30)
        self.assertEqual(self.pipe.daily_job(now, khoa(), schedule=False), "committed")
        recovered = self.pipe._json("tide_today.json", self.pipe.repo)
        self.assertEqual(recovered["failedCount"], 0)
        self.assertTrue(daily.daily_output_is_complete(recovered, now))

    def test_outage_longer_than_monthly_window_is_recovered_by_the_next_monthly_run(self):
        # Known bound: the pair check needs at least one usable monthly row for today. After a
        # KHOA outage as long as the window (31 days in production) no such row exists, so the
        # daily commit waits for one monthly run, which refreshes both files together.
        self.start(kst(2027, 4, 1, 0, 5))
        for day in range(1, self.pipe.month_days):
            self.pipe.monthly_job(kst(2027, 4, 1 + day, 3, 15), ALL_DOWN)
        before = self.pipe.snapshot()
        now = kst(2027, 4, 1 + self.pipe.month_days, 0, 30)
        self.assertEqual(self.pipe.daily_job(now, khoa(), schedule=False), "failed")
        self.assertEqual(self.pipe.snapshot(), before, "nothing committed while the check fails")
        self.assertEqual(self.pipe.monthly_job(now + timedelta(hours=3), khoa()), "committed")
        self.pipe.assert_consistent(self, now + timedelta(hours=3))

    def test_daily_workflow_down_does_not_stop_monthly(self):
        self.start(kst(2027, 5, 1, 0, 5))
        for day in range(2, 6):
            now = kst(2027, 5, day, 3, 15)
            self.assertEqual(self.pipe.monthly_job(now, khoa()), "committed")
            self.pipe.assert_consistent(self, now)

    def test_partial_responses_commit_with_fallbacks(self):
        self.start(kst(2027, 6, 1, 0, 5))
        self.assertEqual(self.pipe.monthly_job(kst(2027, 6, 2, 3, 15), HALF_DOWN), "committed")
        self.assertEqual(self.pipe.daily_job(kst(2027, 6, 3, 0, 5), HALF_DOWN), "committed")
        self.pipe.assert_consistent(self, kst(2027, 6, 3, 0, 5))
        today = self.pipe._json("tide_today.json", self.pipe.repo)
        self.assertEqual(today["status"], "partial")
        self.assertGreater(today["liveSuccessCount"], 0)
        self.assertGreater(today["fallbackCount"] + today["unavailableSiteCount"], 0)
        self.assertEqual(today["siteCount"], today["targetSiteCount"])

    def test_failed_checks_commit_nothing_and_keep_previous_files(self):
        self.start(kst(2027, 7, 1, 0, 5))
        before = self.pipe.snapshot()
        # Monthly rows for the wrong date leave no exact row for today: pair check fails.
        self.assertEqual(self.pipe.monthly_job(kst(2027, 7, 9, 3, 15), khoa(shift_days=40), daily_api=khoa()), "failed")
        self.assertEqual(self.pipe.snapshot(), before)
        # Updater crash (missing key, code error): nothing committed either.
        with patch.object(daily, "build_daily_output", side_effect=RuntimeError("boom")):
            self.assertEqual(self.pipe.daily_job(kst(2027, 7, 2, 0, 5), khoa()), "failed")
        self.assertEqual(self.pipe.snapshot(), before)
        # Freshness failure (a target site missing) also commits nothing.
        original = daily.build_daily_output
        def missing_site(*args, **kwargs):
            data = original(*args, **kwargs)
            data["sites"].pop(next(iter(data["sites"])))
            data["siteCount"] -= 1
            return data
        with patch.object(daily, "build_daily_output", side_effect=missing_site):
            self.assertEqual(self.pipe.daily_job(kst(2027, 7, 2, 0, 5), khoa()), "failed")
        self.assertEqual(self.pipe.snapshot(), before)

    def test_corrected_station_replaces_a_still_current_daily_file(self):
        # Site 68 is in both files. Its new station must reach them together, on the day of the correction.
        old = copy.deepcopy(daily.load_station_mapping())
        old["68"].update(tideStationCode="DT_0066", tideStationName="향화도")
        now = kst(2027, 1, 5, 0, 30)
        with patch.object(daily, "load_station_mapping", return_value=old), \
             patch.object(monthly, "load_station_mapping", return_value=old):
            self.start(now)
        before = self.pipe.snapshot()
        # The run triggered by the mapping push cannot pair new daily codes with the old monthly file.
        self.assertEqual(self.pipe.daily_job(now + timedelta(hours=1), khoa(), schedule=False), "failed")
        self.assertEqual(self.pipe.snapshot(), before, "nothing committed while the pair disagrees")
        # The daily file still has today's dates, but only for the old station: the monthly run must rebuild both.
        self.assertEqual(self.pipe.monthly_job(now + timedelta(hours=2), khoa()), "committed", self.pipe.log[-1:])
        self.pipe.assert_consistent(self, now + timedelta(hours=2))
        for name in DATA_FILES:
            self.assertEqual(self.pipe._json(name, self.pipe.repo)["sites"]["68"]["stationCode"], "SO_0752", name)
        self.assertEqual(self.pipe.daily_job(now + timedelta(hours=3), khoa()), "skipped")


class StationChoiceTests(unittest.TestCase):
    """Audit 2026-12-29: valid code and name, wrong waters (백령도 used 굴업도, 145 km away)."""
    REPLACED = {"4": "DT_0038", "117": "DT_0038", "118": "DT_0038", "119": "DT_0038", "5": "DT_0038", "110": "DT_0038",
                "111": "DT_0038", "6": "DT_0038", "7": "DT_0032", "8": "DT_0032", "49": "DT_0020", "58": "DT_0004",
                "65": "DT_0035", "68": "DT_0066"}

    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(daily.MAPPING_PATH.read_text(encoding="utf-8"))
        cls.catalog = mapping.load_catalog()
        cls.targets = daily.load_tide_sites()
        cls.reviews = daily.read_optional_json(mapping.REVIEWS_PATH)

    def with_station(self, sid, code):
        data = copy.deepcopy(self.data)
        site, station = data["sites"][sid], self.catalog[code]
        site.update(tideStationCode=code, tideStationName=station["name"], stationLat=station["lat"],
                    stationLon=station["lon"], distanceKm=round(mapping.distance_km(site, station), 2))
        return data

    def test_each_replaced_station_would_now_be_rejected(self):
        mapping.validate_mapping(self.data, self.targets, self.catalog)
        for sid, code in self.REPLACED.items():
            with self.subTest(site=sid), self.assertRaisesRegex(RuntimeError, f"Site {sid}: .* clearly nearer than {code}"):
                mapping.validate_mapping(self.with_station(sid, code), self.targets, self.catalog)

    def test_nearer_point_needs_a_close_match_or_a_written_reason(self):
        site, review = self.data["sites"]["71"], self.reviews["71"]
        check = lambda **change: mapping.validate_station_choice("71", dict(site, **change.pop("site", {})), self.catalog,
                                                                 {"71": dict(review, **change)})
        check()
        check(reason="", medianMinutes=20, p90Minutes=40)
        for bad in ({"reason": ""}, {"reason": "", "medianMinutes": 21, "p90Minutes": 40},
                    {"reason": "", "medianMinutes": 20, "p90Minutes": 41}, {"nearest": "DT_0001"}, {"mapped": "DT_0001"},
                    {"site": {"distanceKm": 2.0}}):
            with self.subTest(change=bad), self.assertRaises(RuntimeError):
                check(**bad)
        with self.assertRaises(RuntimeError):
            mapping.validate_station_choice("71", site, self.catalog, {})

    def test_comparison_pairs_the_same_kind_of_water(self):
        base = datetime(2027, 1, 1)
        tide = [("고" if i % 2 else "저", base + timedelta(minutes=372 * i), 700 if i % 2 else 50) for i in range(40)]
        late = [(kind, moment + timedelta(minutes=25), level + 9) for kind, moment, level in tide]
        self.assertEqual(mapping.compare_forecasts(tide, late), {"medianMinutes": 25, "p90Minutes": 25, "medianCm": 9})

    def test_daily_and_monthly_use_only_the_reviewed_mapping(self):
        # update_tide.py still carries older station tables; they must never win over the mapping.
        reviewed = {sid: site["tideStationCode"] for sid, site in self.data["sites"].items()}
        resolved, _ = daily.resolve_tide_sites(self.targets, self.data["sites"])
        self.assertEqual({site["id"]: site["stationCode"] for site in resolved}, reviewed)
        for site in monthly.resolve_targets(list(monthly.DEFAULT_TARGET_SITE_IDS)):
            self.assertEqual(site["stationCode"], reviewed[site["id"]], site["name"])

    def test_notice_reaches_both_days_of_marked_sites_only(self):
        notices = {sid: site["tideNotice"] for sid, site in self.data["sites"].items() if "tideNotice" in site}
        self.assertEqual(set(notices), {"49", "58"})
        self.assertFalse(set(notices) & set(monthly.DEFAULT_TARGET_SITE_IDS), "the monthly dialog shows no notice")
        plain = copy.deepcopy(self.data["sites"])
        for sid in notices:
            del plain[sid]["tideNotice"]
        with patch.object(daily, "request_prediction", side_effect=khoa()), redirect_stdout(io.StringIO()):
            built = daily.build_daily_output("test", NOW)
            with patch.object(daily, "read_optional_json", return_value=built), \
                 patch.object(daily, "load_station_mapping", return_value=plain):
                later = daily.build_daily_output("test", NOW)
        for sid, day in built["sites"].items():
            self.assertEqual([day.get("notice"), day["tomorrow"].get("notice")], [notices.get(sid)] * 2, sid)
        self.assertNotIn('"notice"', json.dumps(later), "a withdrawn notice must not survive in reused days")


class TideWorkflowOrderTests(unittest.TestCase):
    """The pipeline above models these step orders; fail if the workflows drift from them."""

    @staticmethod
    def steps(name):
        text = (WORKFLOWS / name).read_text(encoding="utf-8")
        parts = re.split(r"\n      - name: ", text)
        return text, [(part.split("\n", 1)[0].strip(), part) for part in parts[1:]]

    def index(self, steps, title):
        return next(i for i, (name, _) in enumerate(steps) if name.startswith(title))

    def test_daily_tests_new_data_after_build_and_before_commit(self):
        text, steps = self.steps("update-tide.yml")
        pair = [i for i, (_, body) in enumerate(steps) if "node --test .github/scripts/test_tide_fallback.mjs" in body]
        self.assertTrue(pair)
        self.assertGreater(min(pair), self.index(steps, "Check tide_today freshness"))
        self.assertGreater(min(pair), self.index(steps, "Build tide_today.json"))
        commit = steps[self.index(steps, "Commit updated tides")][1]
        self.assertIn("git rebase --abort", commit)
        self.assertLess(commit.index("git pull --rebase"), commit.index("node --test .github/scripts/test_tide_fallback.mjs"))
        self.assertLess(commit.index("node --test"), commit.index("git push"))

    def test_monthly_refreshes_daily_first_and_checks_pair_before_commit(self):
        text, steps = self.steps("update-tide-month.yml")
        refresh = self.index(steps, "Refresh tide_today.json first")
        build = self.index(steps, "Build tide_month.json")
        pair = self.index(steps, "Test tide reliability against the new daily/monthly pair")
        commit = self.index(steps, "Commit updated monthly tides")
        self.assertLess(refresh, build)
        self.assertLess(build, pair)
        self.assertLess(pair, commit)
        self.assertIn("check_tide_today_fresh.py", steps[refresh][1])
        body = steps[commit][1]
        self.assertIn("git add tide_today.json tide_health.json", body)
        self.assertIn("git rebase --abort", body)
        self.assertLess(body.index("git pull --rebase"), body.index("node --test"))

    def test_data_jobs_share_one_serial_concurrency_group_and_checkout_the_tip(self):
        for name in ("update-tide.yml", "update-tide-month.yml", "update-weather.yml", "build-share-pages.yml"):
            text = (WORKFLOWS / name).read_text(encoding="utf-8")
            self.assertRegex(text, r"group: birdmap-data-refresh\n\s+cancel-in-progress: false", name)
        for name in ("update-tide.yml", "update-tide-month.yml"):
            self.assertIn("ref: ${{ github.ref_name }}", (WORKFLOWS / name).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()

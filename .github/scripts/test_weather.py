"""Offline regression tests; never call credentialed services."""
import contextlib
import io
import json
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import update_weather as weather
from site_data import load_runtime_sites, load_worker_sites, compare_sites


class WeatherTests(unittest.TestCase):
    def setUp(self):
        self.target = datetime(2026, 9, 6, 17, 0, tzinfo=weather.KST)
        self.site = {"id": 188, "name": "이천항", "lat": 35.263447, "lon": 129.239856}
        self.atmosphere = {"ts": [self.target.timestamp() * 1000],
                           "wind_u-surface": [0], "wind_v-surface": [0],
                           "past3hprecip-surface": [0], "temp-surface": [25]}

    def result(self, **site_fields):
        return weather.build_site_result(dict(self.site, **site_fields), weather.load_rules(),
                                         self.atmosphere, None, None, self.target)

    def test_registry_all_ids_coordinates_and_branches(self):
        runtime, worker = load_runtime_sites(), load_worker_sites()
        report = compare_sites(runtime, worker)
        self.assertEqual(report["runtimeSiteCount"], len(runtime))
        self.assertEqual(report["commonIdCount"], len(runtime))
        self.assertFalse(any(v for v in report.values() if isinstance(v, list)))
        self.assertTrue({'188', '14'} <= worker.keys())  # PR change protection stays in registration tests.

    def test_parser_includes_concat_and_rejects_duplicate(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "index.html"
            first = json.dumps([self.site])
            path.write_text("var siteData=" + first + ";siteData=siteData.concat(" + first + ");")
            with self.assertRaisesRegex(ValueError, "duplicated"):
                load_runtime_sites(path)

    def test_zero_is_valid_but_missing_rain_cannot_score(self):
        self.assertTrue(self.result()["scoreEligible"])
        self.assertEqual(self.result()["rain"], "강수 없음")
        self.atmosphere["past3hprecip-surface"] = [None]
        self.assertIsNone(self.result()["score"])
        self.assertIsNone(self.result()["rain"])

    def test_missing_wind_is_not_calm(self):
        self.atmosphere["wind_u-surface"] = [None]
        with self.assertRaisesRegex(RuntimeError, "wind"):
            self.result()

    def test_old_forecast_and_missing_required_wave_cannot_score(self):
        self.assertFalse(self.result(showWave=True)["scoreEligible"])
        self.atmosphere["ts"] = [(self.target - timedelta(days=1)).timestamp() * 1000]
        old = self.result()
        self.assertTrue(old["stale"])
        self.assertIsNone(old["score"])

    def test_open_meteo_three_hour_rain_and_timestamp(self):
        data = {"current": {"time": "2026-09-06T17:00", "wind_speed_10m": 0,
                            "wind_direction_10m": 0, "precipitation": 99},
                "hourly": {"time": ["2026-09-06T15:00", "2026-09-06T16:00", "2026-09-06T17:00"],
                           "precipitation": [1, 2, 3]}}
        with patch.object(weather, "request_open_meteo", return_value=data):
            self.assertEqual(weather.open_meteo_atmospheric(35, 129, self.target)["past3hprecip-surface"], [6])
            data["hourly"]["precipitation"][0] = None
            self.assertEqual(weather.open_meteo_atmospheric(35, 129, self.target)["past3hprecip-surface"], [None])
            del data["current"]["time"]
            with self.assertRaisesRegex(RuntimeError, "timestamp"):
                weather.open_meteo_atmospheric(35, 129, self.target)

    def test_total_outage_preserves_reference_without_renewing_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather.json"
            path.write_text(json.dumps({"updated": "2026-08-25 18:49 KST", "sites": {
                "188": {"forecastTime": "2026-08-25 18:00 KST", "wind": "1m/s", "score": 90},
                "19": {"dataUnavailable": True, "wind": None}}}), encoding="utf-8")
            week_path = Path(directory) / "weather_week.json"
            with patch.object(weather, "OUTPUT_PATH", path), patch.object(weather, "WEEK_OUTPUT_PATH", week_path), patch.object(weather, "request_forecast", side_effect=RuntimeError("offline")), patch.object(weather, "process_site", side_effect=RuntimeError("offline")), contextlib.redirect_stdout(io.StringIO()):
                weather.main()
            output = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(output["siteCount"], len(load_runtime_sites()))
            self.assertEqual(output["status"], "api_failed_fallback_available")
            self.assertEqual(output["reusedCount"], 1)
            self.assertEqual(output["unavailableSiteCount"], output["siteCount"] - output["reusedCount"])
            self.assertEqual(output["sites"]["188"]["generatedAt"], "2026-08-25 18:49 KST")
            self.assertFalse(output["sites"]["188"]["scoreEligible"])
            self.assertIsNone(output["sites"]["19"]["score"])

    def test_open_meteo_429_stops_remaining_endpoint_requests_for_run(self):
        url = weather.OPEN_METEO_WEATHER_URL
        limited = urllib.error.HTTPError(url, 429, "Too Many Requests", {}, None)
        with patch.object(weather, "OPEN_METEO_THROTTLED", set()), \
                patch.object(weather.urllib.request, "urlopen", side_effect=limited) as fetch, \
                patch.object(weather.time, "sleep") as sleep:
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                weather.request_open_meteo(url, {"latitude": 35, "longitude": 129})
            with self.assertRaisesRegex(RuntimeError, "circuit open"):
                weather.request_open_meteo(url, {"latitude": 36, "longitude": 129})
            self.assertEqual(fetch.call_count, 1)
            sleep.assert_not_called()
            # Marine may still be useful if atmospheric fallback is blocked.
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                weather.request_open_meteo(weather.OPEN_METEO_MARINE_URL, {})
            self.assertEqual(fetch.call_count, 2)

    def test_windy_429_opens_circuit_without_retry(self):
        limited = urllib.error.HTTPError(weather.API_URL, 429, "Too Many Requests", {}, None)
        with patch.object(weather, "WINDY_UNAVAILABLE", weather.threading.Event()), \
                patch.object(weather.urllib.request, "urlopen", side_effect=limited) as fetch, \
                patch.object(weather, "MIN_REQUEST_INTERVAL_SECONDS", 0):
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                weather.request_forecast("test-key", 35, 129, ["wind"], "gfs")
            with self.assertRaisesRegex(RuntimeError, "circuit is open"):
                weather.request_forecast("test-key", 36, 129, ["wind"], "gfs")
            self.assertEqual(fetch.call_count, 1)

    def test_errors_redact_environment_key_and_query(self):
        with patch.dict(weather.os.environ, {"WINDY_API_KEY": "synthetic-secret"}):
            message = weather.safe_error(RuntimeError("synthetic-secret serviceKey=another-secret&x=1"))
            self.assertNotIn("synthetic-secret", message)
            self.assertNotIn("another-secret", message)


class WeatherWeekTests(unittest.TestCase):
    """The weekly dataset reuses the daily responses; it never adds a request of its own."""

    def setUp(self):
        self.now = datetime(2026, 9, 7, 10, 0, tzinfo=weather.KST)
        self.rules = weather.load_rules()
        self.site = {"id": 1, "name": "어청도", "lat": 36.11972, "lon": 125.97962,
                     "weatherRuleKey": "island_migrant"}
        # Matches the measured operational GFS timeline: 80 stamps, 3 hours apart, from 06:00 KST.
        self.first = datetime(2026, 9, 7, 6, 0, tzinfo=weather.KST)
        self.stamps = [(self.first + timedelta(hours=3 * step)) for step in range(80)]
        count = len(self.stamps)
        self.atmosphere = {
            "ts": [moment.timestamp() * 1000 for moment in self.stamps],
            "wind_u-surface": [-3.0] * count, "wind_v-surface": [-4.0] * count,
            "gust-surface": [8.0] * count, "past3hprecip-surface": [0.0] * count,
            "temp-surface": [22.0] * count, "visibility-surface": [20000.0] * count,
            "lclouds-surface": [10.0] * count, "mclouds-surface": [None] * count,
            "hclouds-surface": [None] * count,
        }
        self.wave = {"ts": list(self.atmosphere["ts"]), "waves_height-surface": [0.6] * count}

    def days(self, site_fields=None, wave=None):
        return weather.build_week_days(dict(self.site, **(site_fields or {})), self.rules,
                                       self.atmosphere, wave, self.now)

    def samples(self, days):
        return [sample for day in days.values() for sample in day["samples"]]

    def open_meteo_payload(self):
        hours = [datetime(2026, 9, 6, 0, 0, tzinfo=weather.KST) + timedelta(hours=step) for step in range(24 * 8)]
        return {
            "current": {"time": "2026-09-07T10:00", "temperature_2m": 22.0, "precipitation": 0.0,
                        "cloud_cover": 10, "visibility": 20000.0, "wind_speed_10m": 5.0,
                        "wind_direction_10m": 45.0, "wind_gusts_10m": 8.0},
            "hourly": {"time": [hour.strftime("%Y-%m-%dT%H:%M") for hour in hours],
                       "temperature_2m": [22.0] * len(hours), "precipitation": [0.5] * len(hours),
                       "cloud_cover": [10] * len(hours), "visibility": [20000.0] * len(hours),
                       "wind_speed_10m": [5.0] * len(hours), "wind_direction_10m": [45.0] * len(hours),
                       "wind_gusts_10m": [8.0] * len(hours)},
        }

    def test_one_windy_response_feeds_both_today_and_the_week(self):
        models = []

        def forecast(api_key, lat, lon, parameters, model):
            models.append(model)
            return self.wave if model == "gfsWave" else self.atmosphere

        with patch.object(weather, "request_forecast", side_effect=forecast), \
                patch.object(weather, "request_open_meteo", side_effect=AssertionError("no fallback expected")):
            result, week = weather.process_site("k", self.site, self.rules, self.now, "gfs", ["wind"])
            self.assertEqual(models, ["gfs"])
            self.assertTrue(result["scoreEligible"])
            self.assertTrue(week["days"])
            models.clear()
            _, island_week = weather.process_site("k", dict(self.site, island=True), self.rules,
                                                  self.now, "gfs", ["wind"])
        self.assertEqual(models, ["gfs", "gfsWave"])
        self.assertEqual(island_week["fieldSources"]["wave"], "windy")

    def test_three_hour_cadence_is_preserved(self):
        moments = [datetime.strptime(s["forecastTime"][:16], "%Y-%m-%d %H:%M") for s in self.samples(self.days())]
        self.assertEqual(moments, sorted(moments))
        self.assertEqual({(b - a).total_seconds() / 3600 for a, b in zip(moments, moments[1:])}, {3.0})
        self.assertEqual(len(moments), 54)

    def test_only_today_through_six_days_ahead_is_stored(self):
        days = self.days()
        self.assertEqual(sorted(days), ["2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10",
                                        "2026-09-11", "2026-09-12", "2026-09-13"])
        self.assertTrue(all(s["forecastTime"] < "2026-09-14" for s in self.samples(days)))

    def test_each_sample_belongs_to_its_day_key(self):
        for day_key, day in self.days().items():
            for sample in day["samples"]:
                self.assertEqual(sample["forecastTime"][:10], day_key)

    def test_past_and_future_samples_are_marked_at_generation_time(self):
        by_time = {s["forecastTime"]: s for s in self.samples(self.days())}
        self.assertTrue(by_time["2026-09-07 06:00 KST"]["isPastAtGeneration"])
        self.assertTrue(by_time["2026-09-07 09:00 KST"]["isPastAtGeneration"])
        self.assertFalse(by_time["2026-09-07 12:00 KST"]["isPastAtGeneration"])
        self.assertFalse(by_time["2026-09-08 06:00 KST"]["isPastAtGeneration"])

    def test_identical_input_scores_the_same_today_and_in_the_week(self):
        target = self.stamps[2]
        today = weather.build_site_result(self.site, self.rules, self.atmosphere, None, None, target)
        weekly = {s["forecastTime"]: s for s in self.samples(
            weather.build_week_days(self.site, self.rules, self.atmosphere, None, target))}
        matching = weekly[target.strftime("%Y-%m-%d %H:%M KST")]
        self.assertEqual(today["score"], matching["score"])
        self.assertEqual(today["grade"], matching["grade"])

    def test_component_fallback_only_asks_for_the_hourly_fields_it_needs(self):
        requests = []

        def meteo(url, parameters):
            requests.append(parameters["hourly"])
            return self.open_meteo_payload()

        windy = dict(self.atmosphere, **{"visibility-surface": [None] * len(self.stamps)})
        with patch.object(weather, "request_forecast", return_value=windy), \
                patch.object(weather, "request_open_meteo", side_effect=meteo):
            _, week = weather.process_site("k", self.site, self.rules, self.now, "gfs", ["wind"])
        self.assertEqual(requests, ["precipitation,visibility"])
        self.assertEqual(week["fieldSources"], {"atmosphere": "windy", "visibility": "open_meteo", "wave": None})
        self.assertTrue(all(s["visibilityKm"] == 20.0 for s in self.samples(week["days"])))

    def test_open_meteo_future_days_are_fallback_but_not_stale(self):
        payload = self.open_meteo_payload()
        with patch.object(weather, "request_forecast", side_effect=RuntimeError("offline")), \
                patch.object(weather, "request_open_meteo", return_value=payload) as fallback:
            result, week = weather.process_site("k", self.site, self.rules, self.now, "gfs", ["wind"])
        self.assertEqual(fallback.call_count, 1)
        self.assertEqual(result["fallbackSource"], "open_meteo")
        self.assertFalse(result["stale"])
        self.assertTrue(result["scoreEligible"])
        self.assertEqual(len(week["days"]), 7)
        samples = self.samples(week["days"])
        self.assertEqual(len(samples), 56)  # Open-Meteo anchors from 00:00, so every day is complete
        self.assertTrue(all(s["scoreEligible"] for s in samples))
        self.assertTrue(all(s["precipitation3h"] == 1.5 for s in samples))

    def test_previous_saved_never_becomes_a_weekly_forecast(self):
        with tempfile.TemporaryDirectory() as directory:
            path, week_path = Path(directory) / "weather.json", Path(directory) / "weather_week.json"
            path.write_text(json.dumps({"updated": "2026-09-06 18:00 KST", "sites": {
                "1": {"forecastTime": "2026-09-06 18:00 KST", "wind": "1m/s", "score": 90}}}), encoding="utf-8")
            with patch.object(weather, "OUTPUT_PATH", path), patch.object(weather, "WEEK_OUTPUT_PATH", week_path), \
                    patch.object(weather, "request_forecast", side_effect=RuntimeError("offline")), \
                    patch.object(weather, "process_site", side_effect=RuntimeError("offline")), \
                    contextlib.redirect_stdout(io.StringIO()):
                weather.main()
            today = json.loads(path.read_text(encoding="utf-8"))
            week = json.loads(week_path.read_text(encoding="utf-8"))
        self.assertEqual(today["sites"]["1"]["fallbackSource"], "previous_saved")
        self.assertEqual(week["siteCount"], len(load_runtime_sites()))
        self.assertEqual(week["sampleCount"], 0)
        self.assertEqual(week["sites"]["1"]["days"], {})
        self.assertTrue(week["sites"]["1"]["dataUnavailable"])

    def test_weekly_outage_keeps_reference_separate_through_repeated_failures_and_recovery(self):
        import validate_weather_week as validator
        site2 = dict(self.site, id=2, name="다른 탐조지")
        first = self.week_document()["sites"]["1"]
        second = dict(first, name=site2["name"])
        healthy = {"1": first, "2": second}
        def outage(site):
            return weather.unavailable_week_entry(site, "island_migrant", "HTTP 429")
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(weather, "WEEK_OUTPUT_PATH", Path(tmp) / "week.json"), \
                patch.object(validator, "load_runtime_sites", return_value=[self.site, site2]), \
                contextlib.redirect_stdout(io.StringIO()):
            path = weather.WEEK_OUTPUT_PATH
            def publish(entries, now):
                # Copy fixtures: the publisher annotates only failed site entries.
                weather.write_week_output(json.loads(json.dumps(entries)), now)
                return validator.validate(path, quiet=True)
            good = publish(healthy, self.now)
            self.assertEqual(good["scoreEligibleSampleCount"], 2)
            partial = publish({"1": outage(self.site), "2": second}, self.now + timedelta(hours=1))
            self.assertEqual(partial["status"], "partial")
            self.assertEqual(partial["savedReferenceSiteCount"], 1)
            self.assertEqual(partial["scoreEligibleSampleCount"], 1)
            ref1 = partial["sites"]["1"]["savedReference"]
            self.assertEqual(ref1["days"], first["days"])
            self.assertEqual(ref1["generatedAt"], good["generatedAt"])
            self.assertFalse(ref1["scoreEligible"])
            self.assertEqual(partial["sites"]["1"]["days"], {})
            all_failed = publish({"1": outage(self.site), "2": outage(site2)}, self.now + timedelta(hours=2))
            self.assertEqual(all_failed["status"], "api_failed_no_data")
            self.assertEqual(all_failed["savedReferenceSiteCount"], 2)
            self.assertEqual(all_failed["scoreEligibleSampleCount"], 0)
            self.assertEqual(all_failed["sampleCount"], 0)
            self.assertEqual(all_failed["sites"]["1"]["savedReference"], ref1)
            self.assertEqual(all_failed["sites"]["2"]["savedReference"]["generatedAt"], partial["generatedAt"])
            recovered = publish(healthy, self.now + timedelta(hours=3))
            self.assertEqual(recovered["status"], "ok")
            self.assertEqual(recovered["savedReferenceSiteCount"], 0)
            self.assertNotIn("savedReference", recovered["sites"]["1"])
            self.assertEqual(recovered["scoreEligibleSampleCount"], 2)
            expired = publish({"1": outage(self.site), "2": outage(site2)}, self.now + timedelta(days=7))
            self.assertEqual(expired["savedReferenceSiteCount"], 0)
            self.assertEqual(expired["sampleCount"], 0)

    def test_weekly_reference_validator_rejects_reference_marked_eligible(self):
        import validate_weather_week as validator
        doc = self.week_document()
        old = doc["sites"]["1"]
        entry = weather.unavailable_week_entry(self.site, "island_migrant", "HTTP 429")
        weather.retain_week_reference("1", entry, doc, self.now)
        reference = entry["savedReference"]
        doc["sites"]["1"] = entry
        doc.update(status="api_failed_no_data", siteWithSamplesCount=0, unavailableSiteCount=1,
                   sampleCount=0, scoreEligibleSampleCount=0, savedReferenceSiteCount=1,
                   savedReferenceLatestGeneratedAt=reference["generatedAt"])
        self.assertEqual(self.run_week_validator(doc)["sampleCount"], 0)
        reference["scoreEligible"] = True
        with self.assertRaisesRegex(AssertionError, "reference must not be eligible"):
            self.run_week_validator(doc)

    def test_wave_required_sample_without_wave_cannot_score(self):
        samples = self.samples(self.days({"showWave": True}))
        self.assertTrue(samples)
        self.assertFalse(any(s["scoreEligible"] for s in samples))
        self.assertTrue(all(s["missingScoreFields"] == ["wave"] and s["score"] is None for s in samples))
        scored = self.samples(self.days({"showWave": True}, wave=self.wave))
        self.assertTrue(all(s["scoreEligible"] and s["waveM"] == 0.6 for s in scored))

    def test_wave_is_never_borrowed_from_another_timestamp(self):
        single_day = {"ts": self.atmosphere["ts"][:2], "waves_height-surface": [0.6, 0.6]}
        samples = self.samples(self.days({"showWave": True}, wave=single_day))
        matched = [s for s in samples if s["waveM"] is not None]
        self.assertEqual([s["forecastTime"] for s in matched],
                         ["2026-09-07 06:00 KST", "2026-09-07 09:00 KST"])

    def test_open_meteo_hourly_precipitation_accumulates_over_three_hours(self):
        hours = [datetime(2026, 9, 7, hour, 0, tzinfo=weather.KST) for hour in range(13)]
        hourly = {"time": [hour.strftime("%Y-%m-%dT%H:%M") for hour in hours],
                  "precipitation": [1.0] * 13, "wind_speed_10m": [5.0] * 13,
                  "wind_direction_10m": [45.0] * 13, "wind_gusts_10m": [8.0] * 13,
                  "temperature_2m": [22.0] * 13, "visibility": [20000.0] * 13, "cloud_cover": [10] * 13}
        series = weather.open_meteo_week_atmospheric(hourly, self.now.date(), self.now.date())
        moments = [datetime.fromtimestamp(stamp / 1000, weather.KST).hour for stamp in series["ts"]]
        self.assertEqual(moments, [0, 3, 6, 9, 12])
        # 00:00 has no earlier hours to accumulate; every later anchor sums exactly three.
        self.assertEqual(series["past3hprecip-surface"], [None, 3.0, 3.0, 3.0, 3.0])

    def test_pelagic_samples_keep_raw_values_while_display_stays_rounded(self):
        """선상 안전 판정은 원자료를 봐야 하므로, 표시용 반올림과 별도로 safetyRaw를 남긴다."""
        count = len(self.stamps)
        atmosphere = dict(self.atmosphere, **{
            "wind_u-surface": [0.0] * count, "wind_v-surface": [-6.01] * count,
            "past3hprecip-surface": [0.01] * count,
        })
        wave = {"ts": list(self.atmosphere["ts"]), "waves_height-surface": [0.71] * count}
        pelagic = self.samples(weather.build_week_days(dict(self.site, pelagic=True), self.rules,
                                                       atmosphere, wave, self.now))
        self.assertTrue(pelagic)
        for sample in pelagic:
            self.assertEqual((sample["windSpeed"], sample["waveM"], sample["precipitation3h"]), (6.0, 0.7, 0.0))
            self.assertEqual(sample["safetyRaw"],
                             {"windSpeed": 6.01, "waveM": 0.71, "precipitation3h": 0.01})
        stored = json.loads(weather.week_json_text({"sites": {"1": {"days": {"2026-09-07": {"samples": pelagic}}}}}))
        self.assertEqual(stored["sites"]["1"]["days"]["2026-09-07"]["samples"][0]["safetyRaw"],
                         {"windSpeed": 6.01, "waveM": 0.71, "precipitation3h": 0.01})
        inland = self.samples(weather.build_week_days(self.site, self.rules, atmosphere, wave, self.now))
        self.assertTrue(inland and all("safetyRaw" not in sample for sample in inland))

    def open_meteo_hourly(self, visibility, cloud):
        """Open-Meteo hourly 응답 한 벌. 시정은 미터, 운량은 퍼센트로 온다."""
        hours = [datetime(2026, 9, 7, 0, 0, tzinfo=weather.KST) + timedelta(hours=step) for step in range(24 * 8)]
        return {"time": [hour.strftime("%Y-%m-%dT%H:%M") for hour in hours],
                "temperature_2m": [22.0] * len(hours), "precipitation": [0.0] * len(hours),
                "cloud_cover": [cloud] * len(hours), "visibility": [visibility] * len(hours),
                "wind_speed_10m": [5.0] * len(hours), "wind_direction_10m": [45.0] * len(hours),
                "wind_gusts_10m": [8.0] * len(hours)}

    def open_meteo_sample(self, visibility=20000.0, cloud=10.0):
        series = weather.open_meteo_week_atmospheric(self.open_meteo_hourly(visibility, cloud),
                                                     self.now.date(), self.now.date())
        return weather.extract_atmospheric_sample(series, 0)

    def test_open_meteo_visibility_is_converted_from_meters_exactly_once(self):
        """Open-Meteo 시정은 미터다. 50m가 50km 같은 좋은 시정으로 해석되면 안 된다."""
        for meters, km in [(0, 0.0), (50, 0.05), (100, 0.1), (500, 0.5), (1000, 1.0),
                           (5000, 5.0), (10000, 10.0), (20000, 20.0)]:
            self.assertAlmostEqual(self.open_meteo_sample(visibility=meters)["visibilityKm"], km, places=9,
                                   msg=f"{meters}m")
        self.assertIsNone(self.open_meteo_sample(visibility=None)["visibilityKm"])
        self.assertIsNone(self.open_meteo_sample(visibility=float("nan"))["visibilityKm"])
        self.assertIsNone(self.open_meteo_sample(visibility=float("inf"))["visibilityKm"])

    def test_open_meteo_cloud_cover_stays_percent(self):
        """Open-Meteo cloud_cover는 0~100 %다. 1이 100%로 부풀면 안 된다."""
        for percent in [0, 0.5, 1, 10, 50, 99, 100]:
            self.assertAlmostEqual(self.open_meteo_sample(cloud=percent)["cloudPct"], float(percent), places=9,
                                   msg=f"{percent}%")
        self.assertIsNone(self.open_meteo_sample(cloud=None)["cloudPct"])

    def test_windy_visibility_and_cloud_normalization_are_unchanged(self):
        """Windy 계열 값의 기존 해석은 그대로 둔다(이번 수정 범위는 Open-Meteo뿐)."""
        def windy(visibility=None, clouds=(10.0, None, None)):
            series = dict(self.atmosphere, **{"visibility-surface": [visibility] * len(self.stamps),
                                              "lclouds-surface": [clouds[0]] * len(self.stamps),
                                              "mclouds-surface": [clouds[1]] * len(self.stamps),
                                              "hclouds-surface": [clouds[2]] * len(self.stamps)})
            return weather.extract_atmospheric_sample(series, 0)
        self.assertEqual(windy(visibility=20000.0)["visibilityKm"], 20.0)
        self.assertEqual(windy(visibility=500.0)["visibilityKm"], 0.5)
        self.assertEqual(windy(visibility=50.0)["visibilityKm"], 50.0)
        self.assertEqual(windy(clouds=(1.0, None, None))["cloudPct"], 100.0)
        self.assertEqual(windy(clouds=(0.8, None, None))["cloudPct"], 80.0)
        self.assertEqual(windy(clouds=(10.0, 40.0, None))["cloudPct"], 40.0)

    def test_open_meteo_fallback_feeds_normalized_values_into_today_week_and_score(self):
        """상류 응답 → 실제 생성기 → today/weekly sample → 점수까지 단위가 한 번만 변환된다."""
        def payload(visibility, cloud):
            hourly = self.open_meteo_hourly(visibility, cloud)
            return {"current": {"time": "2026-09-07T10:00", "temperature_2m": 22.0, "precipitation": 0.0,
                                "cloud_cover": cloud, "visibility": visibility, "wind_speed_10m": 5.0,
                                "wind_direction_10m": 45.0, "wind_gusts_10m": 8.0},
                    "hourly": hourly}

        def run(visibility, cloud):
            with patch.object(weather, "request_forecast", side_effect=RuntimeError("offline")), \
                    patch.object(weather, "request_open_meteo", return_value=payload(visibility, cloud)):
                return weather.process_site("k", self.site, self.rules, self.now, "gfs", ["wind"])

        result, week = run(100.0, 1.0)
        samples = self.samples(week["days"])
        self.assertEqual(result["visibility"], "0.1km")
        self.assertEqual(result["cloud"], "1%")
        self.assertTrue(all(s["visibilityKm"] == 0.1 and s["cloudPct"] == 1 for s in samples))
        stored = json.loads(weather.week_json_text({"sites": {"1": {"days": {"2026-09-07": {"samples": samples[:1]}}}}}))
        self.assertEqual(stored["sites"]["1"]["days"]["2026-09-07"]["samples"][0]["visibilityKm"], 0.1)
        clear, clear_week = run(20000.0, 1.0)
        self.assertEqual(clear["visibility"], "20.0km")
        # 시정만 다른 두 입력에서 기존 score_weather 규칙이 그대로 낮은 시정을 감점한다.
        self.assertLess(result["score"], clear["score"])
        def scored(days):
            return {s["forecastTime"]: s for s in self.samples(days) if s["score"] is not None}
        low, high = scored(week["days"]), scored(clear_week["days"])
        stamp = "2026-09-08 09:00 KST"
        self.assertLess(low[stamp]["score"], high[stamp]["score"])

    def test_windy_atmosphere_with_open_meteo_visibility_converts_only_visibility(self):
        """혼합 source: 시정만 Open-Meteo(미터), 나머지는 Windy 해석 그대로."""
        windy = dict(self.atmosphere, **{"visibility-surface": [None] * len(self.stamps),
                                         "lclouds-surface": [1.0] * len(self.stamps)})
        hourly = self.open_meteo_hourly(100.0, 1.0)
        with patch.object(weather, "request_forecast", return_value=windy), \
                patch.object(weather, "request_open_meteo", return_value={"current": {
                    "time": "2026-09-07T10:00", "temperature_2m": 22.0, "precipitation": 0.0, "cloud_cover": 1.0,
                    "visibility": 100.0, "wind_speed_10m": 5.0, "wind_direction_10m": 45.0, "wind_gusts_10m": 8.0},
                    "hourly": hourly}):
            result, week = weather.process_site("k", self.site, self.rules, self.now, "gfs", ["wind"])
        self.assertEqual(result["fieldSources"], {"atmosphere": "windy", "visibility": "open_meteo", "wave": None})
        self.assertEqual(result["visibility"], "0.1km")
        self.assertEqual(result["cloud"], "100%")  # Windy 운량 해석은 그대로
        self.assertTrue(all(s["visibilityKm"] == 0.1 for s in self.samples(week["days"])))

    def test_validator_rejects_safety_raw_that_disagrees_with_the_stored_value(self):
        import validate_weather_week as validator

        document = {
            "startDate": "2026-09-07", "endDate": "2026-09-13", "generatedAt": "2026-09-07 05:00 KST", "forecastDayCount": 7,
            "siteCount": 1, "siteWithSamplesCount": 1, "unavailableSiteCount": 0,
            "sampleCount": 1, "scoreEligibleSampleCount": 1, "status": "ok",
            "sites": {"1": {"name": "어청도", "ruleKey": "island_migrant", "days": {"2026-09-07": {"samples": [
                {"forecastTime": "2026-09-07 06:00 KST", "windSpeed": 6.0, "windDirectionDeg": 0,
                 "precipitation3h": 0.0, "waveM": 0.7, "score": 92, "grade": "★★★★★",
                 "scoreEligible": True, "missingScoreFields": [],
                 "safetyRaw": {"windSpeed": 6.4, "waveM": 0.7, "precipitation3h": 0.0}}]}}}},
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_week.json"
            path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
            with patch.object(validator, "load_runtime_sites", return_value=[dict(self.site)]):
                with self.assertRaisesRegex(AssertionError, "safetyRaw windSpeed"):
                    validator.validate(path)
                document["sites"]["1"]["days"]["2026-09-07"]["samples"][0]["safetyRaw"]["windSpeed"] = 6.04
                path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(validator.validate(path)["sampleCount"], 1)

    def test_validator_rejects_a_sample_stored_under_the_wrong_day(self):
        import validate_weather_week as validator

        document = {
            "startDate": "2026-09-07", "endDate": "2026-09-13", "generatedAt": "2026-09-07 05:00 KST", "forecastDayCount": 7,
            "siteCount": 1, "siteWithSamplesCount": 1, "unavailableSiteCount": 0,
            "sampleCount": 1, "scoreEligibleSampleCount": 1, "status": "ok",
            "sites": {"1": {"name": "어청도", "ruleKey": "island_migrant", "days": {"2026-09-08": {"samples": [
                {"forecastTime": "2026-09-09 06:00 KST", "windSpeed": 5.0, "windDirectionDeg": 45,
                 "precipitation3h": 0.0, "waveM": None, "score": 92, "grade": "★★★★★",
                 "scoreEligible": True, "missingScoreFields": []}]}}}},
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_week.json"
            path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
            with patch.object(validator, "load_runtime_sites", return_value=[dict(self.site)]):
                with self.assertRaisesRegex(AssertionError, "day key"):
                    validator.validate(path)
                document["sites"]["1"]["days"]["2026-09-08"]["samples"][0]["forecastTime"] = "2026-09-08 06:00 KST"
                path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(validator.validate(path)["sampleCount"], 1)

    # ---- L03 후속: today validator 의 수치 검증 ----

    def today_document(self, **site_fields):
        """today 검증기 입력용 최소 문서. 실제 저장 형태처럼 기상값은 포맷 문자열이다."""
        now = datetime.now(weather.KST)
        today = now.date().isoformat()
        generated = now.strftime("%Y-%m-%d %H:%M KST")
        entry = {"name": "어청도", "date": today, "generatedAt": generated,
                 "refreshedAt": generated, "sourceType": "saved_forecast",
                 "stale": False, "scoreEligible": True, "missingScoreFields": [],
                 "score": 92, "grade": "★★★★★", "summary": "좋음",
                 "wind": "북동풍 3.6m/s", "rain": "강수 없음", "targetGroup": "솔새류",
                 "forecastTime": today + " 06:00 KST", "temperature": "22.0°C",
                 "visibility": "20.0km", "cloud": "10%", "wave": "0.7m", "ruleKey": "island_migrant",
                 "waveLat": 36.12, "waveLon": 125.98}
        entry.update(site_fields)
        return {"date": today, "updated": generated, "generatedAt": entry.get("generatedAt"), "source": "test", "status": "ok",
                "siteCount": 1, "successCount": 1, "failedCount": 0, "staleCount": 0,
                "unavailableSiteCount": 0,
                "scoreEligibleCount": 1 if entry.get("scoreEligible") else 0,
                "sites": {"1": entry}}

    def run_today_validator(self, document, raw_replace=None):
        """실제 validate() 를 임시 파일로 호출한다. raw_replace 는 JSON 원문 치환용이다."""
        import validate_weather as validator

        text = json.dumps(document, ensure_ascii=False)
        if raw_replace:
            text = text.replace(*raw_replace)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_today.json"
            path.write_text(text, encoding="utf-8")
            with patch.object(validator, "load_runtime_sites", return_value=[dict(self.site)]):
                with contextlib.redirect_stdout(io.StringIO()):
                    return validator.validate(path)

    def test_today_validator_rejects_malformed_numbers(self):
        """today 가 실제로 숫자로 저장하는 값은 score 와 파고 좌표뿐이며 모두 유한한 숫자여야 한다."""
        cases = [
            ({"score": True}, "score is not a finite number"),
            ({"score": "90"}, "score is not a finite number"),
            ({"score": -1}, "score is not a finite number"),
            ({"score": 101}, "score is not a finite number"),
            ({"waveLat": "x"}, "waveLat is not a finite number"),
            ({"waveLat": False}, "waveLat is not a finite number"),
            ({"waveLon": "125.98"}, "waveLon is not a finite number"),
        ]
        for fields, message in cases:
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(AssertionError, message):
                    self.run_today_validator(self.today_document(**fields))

    def test_today_validator_rejects_overflow_wind_units(self):
        with self.assertRaisesRegex(AssertionError, "valid wind"):
            self.run_today_validator(self.today_document(wind="북풍 " + "9" * 400 + "m/s"))

    def test_today_validator_rejects_overflow_rain_units(self):
        with self.assertRaisesRegex(AssertionError, "valid rain"):
            self.run_today_validator(self.today_document(rain="3시간 강수 " + "9" * 400 + "mm"))

    def test_today_validator_rejects_overflow_wave_units(self):
        document = self.today_document(wave="9" * 400 + "m")
        with self.assertRaisesRegex(AssertionError, "invalid optional wave"):
            self.run_today_validator(document)
        original = self.site
        try:
            for flag in ("showWave", "island", "pelagic"):
                self.site = dict(original, **{flag: True})
                with self.subTest(flag=flag), self.assertRaisesRegex(AssertionError, "valid required wave"):
                    self.run_today_validator(document)
        finally:
            self.site = original

    def test_today_validator_keeps_normal_finite_units(self):
        for score in (0, 92, 92.5, 100):
            with self.subTest(score=score):
                result = self.run_today_validator(self.today_document(score=score, wind="북풍 0m/s",
                    rain="3시간 강수 0mm", wave="0m"))
                self.assertEqual(result["sites"]["1"]["score"], score)

    def test_today_validator_rejects_json_special_numbers(self):
        """1e999 는 inf 로 파싱되고 NaN·Infinity 리터럴은 parse_constant 가 막는다."""
        self.assertEqual(json.loads("1e999"), float("inf"))
        for field, marker in (("score", 987654321), ("waveLat", 987654321)):
            for literal in ("1e999", "NaN", "Infinity", "-Infinity"):
                with self.subTest(field=field, literal=literal):
                    document = self.today_document(**{field: marker})
                    with self.assertRaisesRegex(AssertionError, "(not a finite number|Weather contains)"):
                        self.run_today_validator(document, raw_replace=(str(marker), literal))

    def test_today_validator_accepts_valid_numbers(self):
        """정상 값과 정상 결측은 그대로 통과해야 한다."""
        for fields in [
            {},
            {"score": 0, "grade": "★"},
            {"score": 100},
            {"waveLat": 0, "waveLon": 0},
            {"wave": None, "waveLat": None, "waveLon": None},   # 파고가 없는 내륙 지역
        ]:
            with self.subTest(fields=fields):
                self.assertEqual(self.run_today_validator(self.today_document(**fields))["siteCount"], 1)

    def test_today_validator_keeps_ineligible_sites_valid(self):
        """scoreEligible=false 는 score None 과 결측 사유가 정상이며 거부되면 안 된다."""
        document = self.today_document(scoreEligible=False, score=None, grade="",
                                       stale=True, missingScoreFields=["precipitation"], rain=None)
        document["staleCount"] = 1
        self.assertEqual(self.run_today_validator(document)["scoreEligibleCount"], 0)
        # 부적격이어도 파고 좌표에 값이 들어 있으면 그 값은 유한한 숫자여야 한다.
        broken = self.today_document(scoreEligible=False, score=None, grade="",
                                     missingScoreFields=["wave"], waveLat="36.12")
        with self.assertRaisesRegex(AssertionError, "waveLat is not a finite number"):
            self.run_today_validator(broken)
        # NaN 리터럴은 개별 필드 검사 이전에 parse_constant 가 먼저 막는다.
        nan_document = self.today_document(scoreEligible=False, score=None, grade="",
                                           missingScoreFields=["wave"], waveLat=987654321)
        with self.assertRaisesRegex(AssertionError, "Weather contains NaN"):
            self.run_today_validator(nan_document, raw_replace=("987654321", "NaN"))

    def test_today_validator_requires_typed_eligibility(self):
        """P1-S2: scoreEligible 는 bool, 적격일 때 missingScoreFields 는 빈 list 여야 한다."""
        for eligible in (1, "true", 0.5, None):
            with self.subTest(scoreEligible=eligible):
                with self.assertRaisesRegex(AssertionError, "scoreEligible is not a boolean"):
                    self.run_today_validator(self.today_document(scoreEligible=eligible))
        for missing in (None, "wave"):
            with self.subTest(missingScoreFields=missing):
                with self.assertRaisesRegex(AssertionError, "missingScoreFields is not a list"):
                    self.run_today_validator(self.today_document(missingScoreFields=missing))
        with self.assertRaises(AssertionError):
            self.run_today_validator(self.today_document(missingScoreFields=["wave"]))

    def test_today_validator_requires_actual_weather_for_eligible_sites(self):
        """PR #13 R1: 적격(true)인 항목은 metadata 만 맞추지 말고 실제 풍속·풍향·강수(+필수 파고)를 가져야 한다."""
        for fields, message in [
            ({"wind": None}, "eligible without a valid wind"),
            ({"wind": ""}, "eligible without a valid wind"),
            ({"wind": "3.6m/s"}, "eligible without a valid wind"),
            ({"wind": "북동풍 m/s"}, "eligible without a valid wind"),
            ({"wind": "이상풍 3.6m/s"}, "eligible without a valid wind"),
            ({"wind": 3.6}, "eligible without a valid wind"),
            ({"rain": None}, "eligible without a valid rain"),
            ({"rain": ""}, "eligible without a valid rain"),
            ({"rain": "알 수 없음"}, "eligible without a valid rain"),
            ({"wave": ""}, "invalid optional wave"),
            ({"wave": "0.5"}, "invalid optional wave"),
            ({"wave": "-1.0m"}, "invalid optional wave"),
            ({"wave": 0.5}, "invalid optional wave"),
        ]:
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(AssertionError, message):
                    self.run_today_validator(self.today_document(**fields))

    def test_today_validator_requires_batch_consistent_item_generation(self):
        """PR #13 F2: 적격 항목의 generatedAt 은 문자열이며 배치(root) 발행과 같아야 한다(프런트와 같은 계약)."""
        today = datetime.now(weather.KST).date().isoformat()
        for value in (today + " 05:30 KST", None, ["x"], {"a": 1}, 7, "", "not-a-timestamp"):
            with self.subTest(item=value):
                document = self.today_document(generatedAt=value)
                document["generatedAt"] = today + " 06:00 KST"
                with self.assertRaises(AssertionError):
                    self.run_today_validator(document)
        garbage = self.today_document(generatedAt="not-a-timestamp")
        garbage["generatedAt"] = "not-a-timestamp"
        with self.assertRaises(AssertionError):
            self.run_today_validator(garbage)
        self.assertEqual(self.run_today_validator(self.today_document())["siteCount"], 1)

    def test_today_validator_requires_wave_where_the_site_needs_it(self):
        """파고 필수 지역(showWave/island/pelagic)의 wave 결측은 거부하고, 비필수 지역의 null 은 허용한다."""
        import validate_weather as validator

        for flag in ("showWave", "island", "pelagic"):
            document = self.today_document(wave=None)
            text = json.dumps(document, ensure_ascii=False)
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "weather_today.json"
                path.write_text(text, encoding="utf-8")
                with patch.object(validator, "load_runtime_sites", return_value=[dict(self.site, **{flag: True})]):
                    with self.subTest(flag=flag):
                        with self.assertRaisesRegex(AssertionError, "required wave"):
                            validator.validate(path)
                        document["sites"]["1"]["wave"] = "0.7m"
                        path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
                        with contextlib.redirect_stdout(io.StringIO()):
                            self.assertEqual(validator.validate(path)["siteCount"], 1)
        self.assertEqual(self.run_today_validator(self.today_document(wave=None))["siteCount"], 1)

    def test_today_validator_keeps_reference_weather_of_ineligible_sites(self):
        """이전 저장·부적격 항목의 참고 기상(결측·옛 형식 포함)은 거부하지 않는다."""
        document = self.today_document(scoreEligible=False, score=None, grade="", stale=True,
                                       missingScoreFields=["precipitation"], rain=None, wind=None, wave=None)
        document["staleCount"] = 1
        self.assertEqual(self.run_today_validator(document)["scoreEligibleCount"], 0)
        previous = self.today_document(scoreEligible=False, stale=True, fallbackSource="previous_saved",
                                       missingScoreFields=[], wind="옛 형식 3m/s")
        previous["staleCount"] = 1
        self.assertEqual(self.run_today_validator(previous)["scoreEligibleCount"], 0)

    def test_sparse6h_fixture_matches_the_real_builder_and_validator(self):
        """PR #13 R6: 프런트 출처 시험이 쓰는 sparse 6시간 fixture 는 실제 build_site_result 출력이어야 하고 validator 도 수락한다.
        (생성기는 평가 시각과 6시간 간격의 예보가 가까우면 적격으로 만들지만, 화면은 예정 갱신 시각 이후 생성분만 현재 자료로 쓴다.)"""
        import validate_weather as validator

        site = next(s for s in load_runtime_sites() if str(s["id"]) == "14")
        target = datetime(2026, 10, 10, 6, 10, tzinfo=weather.KST)
        stamps = [datetime(2026, 10, 10, hour, tzinfo=weather.KST).timestamp() * 1000 for hour in (12, 18)]
        atmosphere = {"ts": stamps, "wind_u-surface": [0, 0], "wind_v-surface": [-3, -3], "past3hprecip-surface": [0, 0],
                      "temp-surface": [293.15, 293.15], "visibility-surface": [15000, 15000], "lclouds-surface": [20, 20],
                      "cloudUnit": "percent", "visibilityUnit": "m"}
        result = weather.build_site_result(site, weather.load_rules(), atmosphere, None, None, target)
        fixture = json.loads((Path(__file__).parent / "fixtures" / "sparse6h_today_site14.json").read_text(encoding="utf-8"))
        self.assertEqual(result, fixture)
        self.assertTrue(result["scoreEligible"])
        self.assertFalse(result["stale"])
        self.assertEqual((result["generatedAt"], result["forecastTime"]), ("2026-10-10 06:10 KST", "2026-10-10 12:00 KST"))
        document = {"date": "2026-10-10", "generatedAt": "2026-10-10 06:10 KST", "siteCount": 1, "successCount": 1, "failedCount": 0, "staleCount": 0,
                    "unavailableSiteCount": 0, "scoreEligibleCount": 1, "status": "ok", "sites": {"14": result}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_today.json"
            path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")

            class FixedNow(datetime):
                @classmethod
                def now(cls, tz=None):
                    moment = datetime(2026, 10, 10, 11, 0, tzinfo=weather.KST)
                    return moment.astimezone(tz) if tz else moment.replace(tzinfo=None)

            with patch.object(validator, "load_runtime_sites", return_value=[site]), patch.object(validator, "datetime", FixedNow):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(validator.validate(path)["siteCount"], 1)

    # ---- L03: weekly validator 의 수치 타입·음수·비유한값 검증 ----

    OVERFLOW_MARKER = 123456.789

    def week_document(self, **sample_fields):
        """검증기 입력용 최소 주간 문서. sample 한 필드씩 바꿔 가며 쓴다."""
        sample = {"forecastTime": "2026-09-07 06:00 KST", "windSpeed": 5.0, "windDirectionDeg": 45,
                  "precipitation3h": 0.0, "waveM": 0.7, "score": 92, "grade": "★★★★★",
                  "scoreEligible": True, "missingScoreFields": []}
        sample.update(sample_fields)
        return {
            "startDate": "2026-09-07", "endDate": "2026-09-13", "generatedAt": "2026-09-07 05:00 KST", "forecastDayCount": 7,
            "siteCount": 1, "siteWithSamplesCount": 1, "unavailableSiteCount": 0,
            "sampleCount": 1, "scoreEligibleSampleCount": 1, "status": "ok",
            "sites": {"1": {"name": "어청도", "ruleKey": "island_migrant",
                            "days": {"2026-09-07": {"samples": [sample]}}}},
        }

    def run_week_validator(self, document, site_fields=None, overflow_field=None):
        """실제 validate() 를 임시 파일로 호출한다. overflow_field 는 JSON 숫자 리터럴 1e999 로 넣는다."""
        import validate_weather_week as validator

        if overflow_field:
            document = self.week_document(**{overflow_field: self.OVERFLOW_MARKER})
        text = json.dumps(document, ensure_ascii=False)
        if overflow_field:
            text = text.replace(repr(self.OVERFLOW_MARKER), "1e999")
            self.assertIn("1e999", text)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_week.json"
            path.write_text(text, encoding="utf-8")
            with patch.object(validator, "load_runtime_sites",
                              return_value=[dict(self.site, **(site_fields or {}))]):
                with contextlib.redirect_stdout(io.StringIO()):
                    return validator.validate(path)

    def test_validator_rejects_malformed_weekly_numbers(self):
        """문자열·bool·음수·비유한값은 저장된 주간 수치로 인정하지 않는다."""
        wave = {"showWave": True}
        cases = [
            ("windSpeed", "NaN", "windSpeed is not a finite number", None),
            ("windSpeed", False, "windSpeed is not a finite number", None),
            ("windSpeed", -1, "windSpeed is negative", None),
            ("precipitation3h", -1, "precipitation3h is negative", None),
            ("precipitation3h", "0", "precipitation3h is not a finite number", None),
            ("precipitation3h", False, "precipitation3h is not a finite number", None),
            ("windDirectionDeg", "90", "windDirectionDeg is not a finite number", None),
            ("windDirectionDeg", False, "windDirectionDeg is not a finite number", None),
            ("windDirectionDeg", -1, "windDirectionDeg is negative", None),
            ("windDirectionDeg", 360, "windDirectionDeg is outside", None),
            ("waveM", "0.5", "waveM is not a finite number", wave),
            ("waveM", False, "waveM is not a finite number", wave),
            ("waveM", -0.1, "waveM is negative", wave),
            ("score", True, "score out of range", None),
            ("score", "92", "score out of range", None),
        ]
        for field, value, message, site_fields in cases:
            with self.subTest(field=field, value=value):
                with self.assertRaisesRegex(AssertionError, message):
                    self.run_week_validator(self.week_document(**{field: value}), site_fields)

    def test_validator_requires_typed_weekly_eligibility(self):
        """P1-S2: scoreEligible 는 bool, missingScoreFields 는 list 여야 하고 truthiness 로 적격을 추정하지 않는다."""
        for eligible in (1, "true", 0.5):
            with self.subTest(scoreEligible=eligible):
                with self.assertRaisesRegex(AssertionError, "scoreEligible is not a boolean"):
                    self.run_week_validator(self.week_document(scoreEligible=eligible), {"showWave": True})
        for missing in (None, "wave"):
            with self.subTest(missingScoreFields=missing):
                with self.assertRaisesRegex(AssertionError, "missingScoreFields is not a list"):
                    self.run_week_validator(self.week_document(missingScoreFields=missing), {"showWave": True})
        # 정상 0점·100점·소수점은 그대로 통과한다.
        for score in (0, 100, 92.5):
            with self.subTest(score=score):
                self.assertEqual(self.run_week_validator(self.week_document(score=score), {"showWave": True})["sampleCount"], 1)

    def test_week_validator_requires_a_valid_non_future_generation_time(self):
        """PR #13 C1: 프런트 weeklyDocVerified 와 같은 계약 — 발행 시각 누락·무효·미래는 거부한다."""
        for value, message in [(None, "generatedAt"), ("", "generatedAt"), ("not-a-time", "generatedAt"), ("2026-09-07 10:60 KST", "generatedAt"),
                               ("2099-01-01 00:00 KST", "future")]:
            with self.subTest(generatedAt=value):
                document = self.week_document()
                document["generatedAt"] = value
                with self.assertRaisesRegex(AssertionError, message):
                    self.run_week_validator(document, {"showWave": True})
        document = self.week_document()
        del document["generatedAt"]
        with self.assertRaises((AssertionError, KeyError)):
            self.run_week_validator(document, {"showWave": True})

    def test_validator_rejects_json_number_overflow(self):
        """JSON 숫자 1e999 는 parse_constant 가 아니라 inf 로 파싱되므로 유한성 검사로 막는다."""
        self.assertEqual(json.loads("1e999"), float("inf"))
        for field in ("windSpeed", "windDirectionDeg", "precipitation3h", "waveM", "score"):
            with self.subTest(field=field):
                with self.assertRaisesRegex(AssertionError, "(not a finite number|out of range)"):
                    self.run_week_validator(None, {"showWave": True}, overflow_field=field)
        # NaN·Infinity 리터럴은 기존 parse_constant 경로가 그대로 막는다.
        text = json.dumps(self.week_document()).replace('"windSpeed": 5.0', '"windSpeed": NaN')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weather_week.json"
            path.write_text(text, encoding="utf-8")
            import validate_weather_week as validator
            with patch.object(validator, "load_runtime_sites", return_value=[dict(self.site)]):
                with self.assertRaisesRegex(AssertionError, "contains NaN"):
                    validator.validate(path)

    def test_validator_accepts_valid_weekly_numbers(self):
        """정상 경계값은 그대로 통과해야 한다."""
        wave = {"showWave": True}
        for fields, site_fields in [
            ({}, None),
            ({"windSpeed": 0, "precipitation3h": 0, "windDirectionDeg": 0}, None),
            ({"windDirectionDeg": 359}, None),
            ({"windSpeed": 5, "waveM": 0}, wave),          # int 도 수치다
            ({"score": 0, "grade": "★"}, None),
            ({"score": 100}, None),
            ({"waveM": None, "grade": "★★★★★"}, None),      # 파고가 필수가 아닌 곳은 결측이 정상
        ]:
            with self.subTest(fields=fields):
                self.assertEqual(self.run_week_validator(self.week_document(**fields), site_fields)["sampleCount"], 1)

    def test_validator_keeps_ineligible_sample_gaps_valid(self):
        """scoreEligible=false 는 결측 사유와 함께 None 이 정상이며 L03 때문에 거부되면 안 된다."""
        document = self.week_document(scoreEligible=False, score=None, grade="",
                                      precipitation3h=None, waveM=None,
                                      missingScoreFields=["precipitation"])
        document["scoreEligibleSampleCount"] = 0
        self.assertEqual(self.run_week_validator(document)["sampleCount"], 1)
        # 결측이어도 값이 들어 있으면 그 값은 여전히 유한한 숫자여야 한다.
        broken = self.week_document(scoreEligible=False, score=None, grade="",
                                    precipitation3h=-1, missingScoreFields=["precipitation"])
        broken["scoreEligibleSampleCount"] = 0
        with self.assertRaisesRegex(AssertionError, "precipitation3h is negative"):
            self.run_week_validator(broken)

    def test_weekly_file_keeps_one_sample_per_line_and_stays_valid_json(self):
        text = weather.week_json_text({"sites": {"1": {"days": {"2026-09-07": {
            "samples": [{"forecastTime": "2026-09-07 06:00 KST", "score": 92},
                        {"forecastTime": "2026-09-07 09:00 KST", "score": 90}]}}}}})
        self.assertEqual(json.loads(text)["sites"]["1"]["days"]["2026-09-07"]["samples"][1]["score"], 90)
        self.assertIn('{"forecastTime":"2026-09-07 06:00 KST","score":92},\n', text)


class TodayWaveFreshnessTests(unittest.TestCase):
    """M05: today 파고도 weekly와 똑같은 '같은 날짜 + 시계열 간격의 절반 이내' 정책으로만 채택한다.

    정책 자체는 weekly의 wave_value_at()이 원본이며 여기서 새 허용시간을 만들지 않는다.
    """

    def setUp(self):
        self.rules = weather.load_rules()
        self.site = {"id": 188, "name": "이천항", "lat": 35.263447, "lon": 129.239856}
        self.target = datetime(2026, 9, 6, 18, 0, tzinfo=weather.KST)

    def atmosphere_at(self, moment):
        """평가시각 한 점짜리 대기 시계열. 파고 시각만 변수로 남긴다."""
        return {"ts": [moment.timestamp() * 1000], "wind_u-surface": [0], "wind_v-surface": [0],
                "past3hprecip-surface": [0], "temp-surface": [25]}

    def wave_series(self, entries):
        """Windy gfsWave 모양의 (시각, 파고) 시계열."""
        return {"ts": [moment.timestamp() * 1000 for moment, _ in entries],
                "waves_height-surface": [height for _, height in entries]}

    def both(self, wave, target=None, site_fields=None):
        """같은 fixture를 today와 weekly에 각각 통과시켜 (today, weekly sample)을 돌려준다."""
        target = target or self.target
        site = dict(self.site, **({"showWave": True} if site_fields is None else site_fields))
        atmosphere = self.atmosphere_at(target)
        today = weather.build_site_result(site, self.rules, atmosphere, wave, None, target)
        days = weather.build_week_days(site, self.rules, atmosphere, wave, target)
        samples = [sample for day in days.values() for sample in day["samples"]]
        self.assertEqual(len(samples), 1)
        return today, samples[0]

    def assertWave(self, wave, expected, target=None, site_fields=None):
        """today가 기대한 파고를 쓰는지, 그리고 weekly와 판정이 일치하는지 함께 본다."""
        today, sample = self.both(wave, target=target, site_fields=site_fields)
        self.assertEqual(today["wave"], None if expected is None else "%.1fm" % expected)
        self.assertEqual(sample["waveM"], expected)
        self.assertEqual(today["missingScoreFields"], sample["missingScoreFields"])
        self.assertEqual(today["scoreEligible"], sample["scoreEligible"])
        self.assertFalse(today["stale"])
        return today, sample

    def test_exact_timestamp_wave_is_used(self):
        self.assertWave(self.wave_series([(self.target, 0.5)]), 0.5)

    def test_wave_inside_weekly_tolerance_is_used(self):
        """3시간 간격 시계열에서 1시간 떨어진 파고는 기존처럼 그대로 쓴다."""
        base = datetime(2026, 9, 6, 15, 0, tzinfo=weather.KST)
        series = self.wave_series([(base + timedelta(hours=3 * step), 0.5) for step in range(3)])
        self.assertWave(series, 0.5, target=datetime(2026, 9, 6, 19, 0, tzinfo=weather.KST))

    def test_weekly_tolerance_boundary_is_used_and_beyond_is_rejected(self):
        """간격의 절반(1.5시간)까지는 채택, 1분이라도 넘으면 거부한다."""
        series = self.wave_series([(datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST), 0.5),
                                   (datetime(2026, 9, 6, 9, 0, tzinfo=weather.KST), 0.5)])
        self.assertWave(series, 0.5, target=datetime(2026, 9, 6, 10, 30, tzinfo=weather.KST))
        self.assertWave(series, None, target=datetime(2026, 9, 6, 10, 31, tzinfo=weather.KST))

    def test_same_date_twelve_hour_gap_is_rejected(self):
        """M05 CASE A: 같은 날짜라는 이유만으로 12시간 전 파고를 18:00 평가에 쓰지 않는다."""
        today, sample = self.assertWave(
            self.wave_series([(datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST), 0.5)]), None)
        self.assertEqual(today["missingScoreFields"], ["wave"])
        self.assertIsNone(today["score"])
        self.assertFalse(today["scoreEligible"])
        self.assertIsNone(sample["score"])

    def test_date_boundary_follows_weekly_policy(self):
        """허용시간 안이어도 KST 날짜가 다르면 weekly와 똑같이 거부한다."""
        series = self.wave_series([(datetime(2026, 9, 6, 20, 30, tzinfo=weather.KST), 0.5),
                                   (datetime(2026, 9, 6, 23, 30, tzinfo=weather.KST), 0.5)])
        self.assertWave(series, None, target=datetime(2026, 9, 7, 0, 30, tzinfo=weather.KST))

    def test_multiple_samples_use_the_nearest_one(self):
        series = self.wave_series([(datetime(2026, 9, 6, 12, 0, tzinfo=weather.KST), 0.3),
                                   (datetime(2026, 9, 6, 15, 0, tzinfo=weather.KST), 0.6),
                                   (datetime(2026, 9, 6, 18, 0, tzinfo=weather.KST), 0.9)])
        self.assertWave(series, 0.9, target=datetime(2026, 9, 6, 17, 40, tzinfo=weather.KST))

    def test_nearest_sample_invalid_means_wave_missing(self):
        """가장 가까운 sample이 무효면 더 먼 유효 sample을 빌려오지 않는다."""
        for broken in (None, -1.0):
            with self.subTest(nearest=broken):
                series = self.wave_series([(datetime(2026, 9, 6, 15, 0, tzinfo=weather.KST), 0.6),
                                           (self.target, broken)])
                self.assertWave(series, None)

    def test_wave_required_sites_cannot_score_with_stale_wave(self):
        stale = self.wave_series([(datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST), 0.5)])
        for field in ("showWave", "island", "pelagic"):
            with self.subTest(required=field):
                today, sample = self.both(stale, site_fields={field: True})
                self.assertFalse(today["scoreEligible"])
                self.assertEqual(today["missingScoreFields"], ["wave"])
                self.assertIsNone(today["wave"])
                self.assertFalse(sample["scoreEligible"])

    def test_non_wave_site_keeps_scoring(self):
        """파고가 필수가 아닌 곳은 예전처럼 점수가 나오고 결측 목록도 비어 있다."""
        stale = self.wave_series([(datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST), 0.5)])
        fresh = self.wave_series([(self.target, 0.5)])
        none_wave, _ = self.both(None, site_fields={})
        for wave in (stale, fresh):
            today, sample = self.both(wave, site_fields={})
            self.assertTrue(today["scoreEligible"])
            self.assertEqual(today["missingScoreFields"], [])
            self.assertEqual(today["score"], none_wave["score"])
            self.assertTrue(sample["scoreEligible"])

    def test_open_meteo_marine_follows_the_same_policy(self):
        """Open-Meteo marine fallback도 today에서 같은 날짜+간격 검증을 받는다.

        today는 기존대로 current 값을 쓰고 weekly는 hourly를 펼쳐 쓰므로, 여기서는
        두 경로가 같은 시각을 가리키는 실제 응답 모양으로 정책만 비교한다.
        """
        for hour, expected in (("06:00", None), ("18:00", 0.5)):
            with self.subTest(current=hour):
                payload = {"current": {"time": "2026-09-06T" + hour, "wave_height": 0.5},
                           "hourly": {"time": ["2026-09-06T" + hour], "wave_height": [0.5]}}
                with patch.object(weather, "request_open_meteo", return_value=payload):
                    wave = weather.open_meteo_wave(35.26, 129.24, self.target)
                self.assertWave(wave, expected)

    def test_today_and_weekly_never_disagree_on_windy_series(self):
        """같은 Windy 시계열이라면 어떤 시각 차이에서도 두 경로의 파고 판정이 갈리지 않는다."""
        series = self.wave_series([(datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST), 0.5),
                                   (datetime(2026, 9, 6, 9, 0, tzinfo=weather.KST), 0.5)])
        for minutes in range(0, 16 * 60, 17):
            moment = datetime(2026, 9, 6, 6, 0, tzinfo=weather.KST) + timedelta(minutes=minutes)
            with self.subTest(evaluation=moment.strftime("%H:%M")):
                today, sample = self.both(series, target=moment)
                self.assertEqual(today["wave"],
                                 None if sample["waveM"] is None else "%.1fm" % sample["waveM"])
                self.assertEqual(today["missingScoreFields"], sample["missingScoreFields"])


# Content contract for weather_rules.json, replacing the byte lock that used to sit in
# test_jeju_sites.py. Ranges are sanity bounds for update_weather.score_weather(), not tuning.
RULE_NUMBERS = {"baseScore": (0, 100), "windIdealMax": (0, 40), "windMax": (0, 40), "gustMax": (0, 60),
                "precip3hMax": (0, 50), "visibilityMinKm": (0, 50), "cloudMaxPct": (0, 100), "waveMaxM": (0, 10)}
RULE_TEXT = ("label", "targetGroup")


def _rejects_duplicate_keys(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate JSON key")
    return dict(pairs)


def _rejects_constant(value):
    raise ValueError("non-finite JSON number")


def validate_rules(text, site_rule_keys):
    """Raise ValueError unless every runtime site resolves to a complete, numerically sane rule."""
    def require(condition, message):
        if not condition:
            raise ValueError(message)

    def number(value, name):
        low, high = RULE_NUMBERS[name]
        require(type(value) in (int, float) and low <= value <= high, "invalid rule number: " + name)

    def entry(rule, where, complete):
        require(isinstance(rule, dict), "rule must be an object: " + where)
        require(set(rule) <= set(RULE_NUMBERS) | set(RULE_TEXT) | {"preferredWindFrom"}, "unknown rule field: " + where)
        for name in RULE_TEXT:
            require(isinstance(rule.get(name), str) and rule[name].strip(), "missing rule text: " + where)
        for name in RULE_NUMBERS:
            if complete:
                require(name in rule, "default lacks " + name)
            if name in rule:
                number(rule[name], name)
        if "preferredWindFrom" in rule:
            pair = rule["preferredWindFrom"]
            require(isinstance(pair, list) and len(pair) == 2
                    and all(type(v) in (int, float) and 0 <= v <= 360 for v in pair) and pair[0] <= pair[1],
                    "invalid preferredWindFrom: " + where)

    config = json.loads(text, object_pairs_hook=_rejects_duplicate_keys, parse_constant=_rejects_constant)
    require(isinstance(config, dict) and set(config) == {"version", "description", "aliases", "default", "rules"},
            "unexpected weather_rules.json top level")
    require(config["version"] == 1 and type(config["version"]) is int, "unsupported rules version")
    require(isinstance(config["description"], str), "invalid description")
    entry(config["default"], "default", True)
    rules = config["rules"]
    require(isinstance(rules, dict) and "general_birding" in rules, "general_birding fallback rule missing")
    for key, rule in rules.items():
        entry(rule, key, False)
        merged = weather.merge_rule(config, key)[1]
        require(merged["windIdealMax"] <= merged["windMax"] <= merged["gustMax"], "wind thresholds out of order: " + key)
    aliases = config["aliases"]
    require(isinstance(aliases, dict), "invalid aliases")
    for alias, target in aliases.items():
        require(isinstance(target, str) and target in rules and alias not in rules, "invalid alias: " + alias)
    for key in site_rule_keys:
        require(aliases.get(key, key) in rules, "site weatherRuleKey has no rule: " + str(key))
    return config


def synthetic_rules():
    """Self-contained rules: mutation tests never depend on the live file's values, keys or layout."""
    return {
        "version": 1, "description": "synthetic",
        "aliases": {"gull": "coast"},
        "default": {"label": "기본", "targetGroup": "조류", "baseScore": 90, "windIdealMax": 5, "windMax": 10,
                    "gustMax": 14, "precip3hMax": 1.5, "visibilityMinKm": 5, "cloudMaxPct": 90, "waveMaxM": 2},
        "rules": {
            "general_birding": {"label": "일반", "targetGroup": "조류"},
            "coast": {"label": "해안", "targetGroup": "갈매기류", "windMax": 12, "waveMaxM": 1.5},
            "island": {"label": "섬", "targetGroup": "산새류", "windIdealMax": 6, "windMax": 12, "gustMax": 16,
                       "preferredWindFrom": [200, 300]},
        },
    }


SYNTHETIC_SITE_KEYS = {"general_birding", "coast", "gull", "island"}


class WeatherRulesContractTests(unittest.TestCase):
    def check(self, config, keys=SYNTHETIC_SITE_KEYS):
        return validate_rules(json.dumps(config, ensure_ascii=False), keys)

    def test_current_rules_pass_and_every_site_resolves(self):
        text = weather.RULES_PATH.read_text(encoding="utf-8")
        keys = {str(s.get("weatherRuleKey") or "general_birding") for s in load_runtime_sites()}
        validate_rules(text, keys)
        live = json.loads(text)
        for layout in ({"indent": 2, "sort_keys": True}, {"separators": (",", ":")}, {"indent": "\t"}):
            with self.subTest(layout=layout):  # Whitespace, key order and line breaks are not content.
                validate_rules(json.dumps(live, ensure_ascii=False, **layout), keys)

    def test_synthetic_baseline_and_normal_changes_are_allowed(self):
        self.check(synthetic_rules())
        changes = {
            "tune numbers": lambda c: c["rules"]["coast"].update(windMax=13, visibilityMinKm=4),
            "tune default": lambda c: c["default"].update(baseScore=85, windMax=11),
            "add rule": lambda c: c["rules"].update(dune={"label": "사구", "targetGroup": "물떼새류", "windMax": 12}),
            "add alias": lambda c: c["aliases"].update(shore="coast"),
            "retarget alias": lambda c: c["aliases"].update(gull="island"),
            "drop unused alias": lambda c: c["aliases"].clear(),
        }
        for name, change in changes.items():
            config = synthetic_rules()
            change(config)
            keys = SYNTHETIC_SITE_KEYS - ({"gull"} if name == "drop unused alias" else set())
            with self.subTest(change=name):
                self.check(config, keys)

    def test_invalid_values_and_references_fail(self):
        cases = {
            "string number": (lambda c: c["rules"]["coast"].update(windMax="12"), "invalid rule number: windMax"),
            "boolean number": (lambda c: c["default"].update(waveMaxM=True), "invalid rule number: waveMaxM"),
            "negative": (lambda c: c["rules"]["island"].update(precip3hMax=-1), "invalid rule number: precip3hMax"),
            "out of range": (lambda c: c["default"].update(cloudMaxPct=150), "invalid rule number: cloudMaxPct"),
            "ideal above max": (lambda c: c["rules"]["island"].update(windIdealMax=13), "wind thresholds out of order"),
            "max above gust": (lambda c: c["rules"]["coast"].update(windMax=15), "wind thresholds out of order"),
            "unknown field": (lambda c: c["rules"]["island"].update(windMaxx=13), "unknown rule field"),
            "missing label": (lambda c: c["rules"]["coast"].pop("label"), "missing rule text"),
            "bad wind range": (lambda c: c["rules"]["island"].update(preferredWindFrom=[300, 200]), "invalid preferredWindFrom"),
            "default incomplete": (lambda c: c["default"].pop("gustMax"), "default lacks gustMax"),
            "fallback removed": (lambda c: c["rules"].pop("general_birding"), "general_birding fallback"),
            "used rule removed": (lambda c: c["rules"].pop("island"), "site weatherRuleKey has no rule: island"),
            "alias to missing rule": (lambda c: c["aliases"].update(gull="gull_rule"), "invalid alias: gull"),
            "alias shadows rule": (lambda c: c["aliases"].update(general_birding="coast"), "invalid alias: general_birding"),
            "used alias removed": (lambda c: c["aliases"].clear(), "site weatherRuleKey has no rule: gull"),
            "unknown top level": (lambda c: c.update(extra=1), "unexpected weather_rules.json top level"),
            "version changed": (lambda c: c.update(version=2), "unsupported rules version"),
        }
        for name, (change, message) in cases.items():
            config = synthetic_rules()
            change(config)
            with self.subTest(case=name), self.assertRaisesRegex(ValueError, message):
                self.check(config)
        nan = synthetic_rules()
        nan["rules"]["coast"]["windMax"] = float("nan")
        duplicate = json.dumps(synthetic_rules(), ensure_ascii=False).replace('{"version": 1', '{"version": 1, "version": 1', 1)
        for name, text, message in (("broken JSON", "{", "Expecting"), ("NaN", json.dumps(nan), "non-finite"),
                                    ("duplicate key", duplicate, "duplicate JSON key")):
            with self.subTest(case=name), self.assertRaisesRegex(ValueError, message):
                validate_rules(text, SYNTHETIC_SITE_KEYS)


if __name__ == "__main__":
    unittest.main()

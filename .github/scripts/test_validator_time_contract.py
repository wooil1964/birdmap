"""Publication time and forecast target time are separate contracts.

Use the real validators at a fixed evaluation time, without rewriting saved JSON.
"""
import contextlib
import copy
from datetime import datetime, timedelta
import io
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import validate_weather as today_validator
import validate_weather_week as week_validator
from update_weather import KST
from site_data import load_runtime_sites

ROOT = Path(__file__).resolve().parents[2]
EVALUATION = datetime(2026, 10, 12, 16, 26, tzinfo=KST)


class FixedClock(datetime):
    evaluation = EVALUATION

    @classmethod
    def now(cls, tz=None):
        return cls.evaluation.astimezone(tz) if tz else cls.evaluation.replace(tzinfo=None)


class ValidatorTimeContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Use the actual last healthy provider batch, not the currently mutable
        # operating files. Malformed timestamp tests must exercise eligible data;
        # a total outage has no eligible records and cannot test that contract.
        ref = "e46a5f09eee342b34933fe0a20537fabb32291af"
        def read_batch(path):
            return json.loads(subprocess.check_output(
                ["git", "show", f"{ref}:{path}"], cwd=ROOT, encoding="utf-8"))
        cls.today = read_batch("weather_today.json")
        cls.week = read_batch("weather_week.json")
        assert cls.today["status"] == cls.week["status"] == "ok"
        assert cls.today["scoreEligibleCount"] == 241
        assert cls.week["scoreEligibleSampleCount"] == 13496
        assert cls.today["generatedAt"] == cls.week["generatedAt"] == "2026-12-31 01:58 KST"
        # Time-contract fixtures represent the saved batch. Registry completeness is tested separately.
        cls.fixture_runtime = [s for s in load_runtime_sites() if str(s['id']) in cls.today['sites']]
        # The fixed normal batch makes malformed-time rejection non-vacuous.
        cls.expected_eligible = sum(item.get('scoreEligible') is True for item in cls.today['sites'].values())
        cls.expected_samples = sum(len(day.get('samples', [])) for site in cls.week['sites'].values()
                                   for day in site.get('days', {}).values())

    def run_validator(self, document, weekly=False, now=EVALUATION, runtime=None):
        validator = week_validator if weekly else today_validator
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic.json"
            path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
            with patch.object(FixedClock, "evaluation", now), patch.object(validator, "datetime", FixedClock), \
                    patch.object(validator, "load_runtime_sites", return_value=self.fixture_runtime if runtime is None else runtime):
                with contextlib.redirect_stdout(io.StringIO()):
                    return validator.validate(path)

    def test_saved_batch_requires_regeneration_for_expanded_registry(self):
        runtime = load_runtime_sites()
        runtime_ids = {str(site["id"]) for site in runtime}
        new_id = "248"
        self.assertIn(new_id, runtime_ids)
        for document, weekly in ((self.document(), False), (copy.deepcopy(self.week), True)):
            with self.subTest(weekly=weekly, batch="saved"):
                document["sites"].pop(new_id, None)
                with self.assertRaisesRegex(AssertionError, "IDs mismatch"):
                    self.run_validator(document, weekly=weekly, runtime=runtime)
            with self.subTest(weekly=weekly, batch="only ID 248 missing"):
                # Membership is checked before individual forecast records are validated.
                document["sites"] = {
                    site_id: document["sites"].get(site_id, {})
                    for site_id in runtime_ids - {new_id}
                }
                with self.assertRaisesRegex(AssertionError, "IDs mismatch"):
                    self.run_validator(document, weekly=weekly, runtime=runtime)

    def document(self):
        # Align synthetic input and evaluation explicitly; do not edit the source fixture.
        document = copy.deepcopy(self.today)
        document["date"] = "2026-10-12"
        document["generatedAt"] = "2026-10-12 16:26 KST"
        for item in document["sites"].values():
            item["date"] = document["date"]
            item["generatedAt"] = document["generatedAt"]
            item["forecastTime"] = "2026-10-12 18:00 KST"
        return document

    def test_today_rejects_hour_24(self):
        document = self.document()
        next(iter(document["sites"].values()))["forecastTime"] = "2026-10-12 24:00 KST"
        with self.assertRaises(AssertionError):
            self.run_validator(document)

    def test_today_rejects_minute_60(self):
        document = self.document()
        next(iter(document["sites"].values()))["forecastTime"] = "2026-10-12 16:60 KST"
        with self.assertRaises(AssertionError):
            self.run_validator(document)

    def test_today_rejects_future_publication(self):
        document = self.document()
        document["generatedAt"] = "2026-10-12 16:27 KST"
        for item in document["sites"].values():
            item["generatedAt"] = document["generatedAt"]
        with self.assertRaises(AssertionError):
            self.run_validator(document)

    def test_week_rejects_short_minute_publication(self):
        document = copy.deepcopy(self.week)
        document["generatedAt"] = "2026-10-12 16:6 KST"
        with self.assertRaises(AssertionError):
            self.run_validator(document, weekly=True)

    def test_future_forecast_is_not_future_publication(self):
        document = self.document()
        self.assertEqual(self.run_validator(document)["scoreEligibleCount"], self.expected_eligible)
        week = copy.deepcopy(self.week)
        week["generatedAt"] = "2026-10-12 16:26 KST"
        self.assertEqual(self.run_validator(week, weekly=True)["sampleCount"], self.expected_samples)

    def test_current_date_requirement_remains(self):
        with self.assertRaisesRegex(AssertionError, "Batch date mismatch"):
            self.run_validator(self.document(), now=EVALUATION + timedelta(days=1))

    def test_calendar_and_time_boundaries(self):
        valid = ["2026-10-31 23:59 KST", "2026-11-01 00:00 KST",
                 "2026-12-31 23:59 KST", "2027-01-01 00:00 KST",
                 "2024-02-29 00:00 KST", "2026-02-28 23:59 KST"]
        for text in valid:
            with self.subTest(text=text):
                self.assertEqual(week_validator.parse_forecast_time(text, "boundary").strftime("%Y-%m-%d %H:%M KST"), text)
        invalid = ["2026-02-29 00:00 KST", "2026-04-31 12:00 KST",
                   "2026-13-01 12:00 KST", "2026-12-31 24:00 KST",
                   "2026-10-12 16:60 KST", "2026-10-12 16:6 KST"]
        for text in invalid:
            with self.subTest(text=text), self.assertRaises(AssertionError):
                week_validator.parse_forecast_time(text, "boundary")

    def test_today_midnight_month_year_leap_day(self):
        for now in [datetime(2026, 11, 1, 0, 0, tzinfo=KST), datetime(2027, 1, 1, 0, 0, tzinfo=KST),
                    datetime(2024, 2, 29, 0, 0, tzinfo=KST)]:
            document = self.document()
            document["date"] = now.date().isoformat()
            document["generatedAt"] = (now - timedelta(minutes=1)).strftime("%Y-%m-%d %H:%M KST")
            for item in document["sites"].values():
                item.update(date=document["date"], generatedAt=document["generatedAt"],
                            forecastTime=now.strftime("%Y-%m-%d 03:00 KST"))
            with self.subTest(now=now):
                self.assertEqual(self.run_validator(document, now=now)["scoreEligibleCount"], self.expected_eligible)

    def test_today_rejects_invalid_calendar_and_non_string(self):
        for value in ["2026-02-29 12:00 KST", "2026-10-12 16:26 KST extra", None,
                      ["2026-10-12 16:26 KST"], {"toString": "not-callable"}, 123, True]:
            document = self.document()
            next(iter(document["sites"].values()))["forecastTime"] = value
            with self.subTest(value=value), self.assertRaises(AssertionError):
                self.run_validator(document)

    def test_week_future_publication_still_rejected(self):
        document = copy.deepcopy(self.week)
        document["generatedAt"] = "2026-10-12 16:27 KST"
        with self.assertRaisesRegex(AssertionError, "in the future"):
            self.run_validator(document, weekly=True)

    def test_reference_weather_is_preserved(self):
        document = self.document()
        for item in document["sites"].values():
            item.update(scoreEligible=False, score=None, stale=True, fallbackSource="previous_saved",
                        generatedAt=None, forecastTime=None, wind=None, rain=None, missingScoreFields=["wind"])
        document.update(scoreEligibleCount=0, staleCount=len(self.today["sites"]))
        result = self.run_validator(document)
        self.assertEqual(result["siteCount"], len(self.today["sites"]))
        self.assertEqual(result["scoreEligibleCount"], 0)
        self.assertTrue(all(item["fallbackSource"] == "previous_saved" for item in result["sites"].values()))


if __name__ == "__main__":
    unittest.main()

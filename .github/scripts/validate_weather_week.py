"""Validate the rolling seven-day, three-hour weather dataset."""
import json
import math
import re
from datetime import date, datetime
from pathlib import Path
from site_data import load_runtime_sites
from update_weather import KST, WEEK_FORECAST_DAYS

SCORE_FIELDS = ("windSpeed", "windDirectionDeg", "precipitation3h")
# 물리적으로 음수가 될 수 없는 저장 수치. 생성기는 windSpeed·precipitation3h·waveM 을 round()로,
# windDirectionDeg 를 `% 360` 으로 저장하므로 모두 0 이상이다.
NUMERIC_FIELDS = SCORE_FIELDS + ("waveM",)


def finite_number(value):
    """유한한 숫자만 인정한다. Python에서 bool은 int의 서브클래스라 명시적으로 제외한다."""
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def reject_constant(name):
    raise AssertionError(f"Weekly weather contains {name}")


def parse_date(text, label):
    try:
        return date.fromisoformat(text)
    except (TypeError, ValueError):
        raise AssertionError(f"{label} is not an ISO date: {text!r}") from None


def parse_forecast_time(text, label):
    assert isinstance(text, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} KST", text), \
        f"{label} must be a strict KST stamp: {text!r}"
    try:
        return datetime.strptime(text[: -len(" KST")], "%Y-%m-%d %H:%M").replace(tzinfo=KST)
    except ValueError:
        raise AssertionError(f"{label} is not a KST stamp: {text!r}") from None


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        assert key not in result, f"Duplicate key in weekly weather: {key}"
        result[key] = value
    return result


def validate_days(site_id, days, start, end, wave_required):
    limit = datetime.combine(end, datetime.max.time()).replace(tzinfo=KST)
    sample_count = 0
    eligible_count = 0
    for day_key, day in days.items():
        day_date = parse_date(day_key, f"{site_id} day key")
        assert start <= day_date <= end, f"{site_id} day {day_key} is outside the weekly range"
        previous = None
        for sample in day["samples"]:
            sample_count += 1
            label = f"{site_id} {day_key} {sample.get('forecastTime')}"
            moment = parse_forecast_time(sample["forecastTime"], label)
            assert moment.date() == day_date, f"{label} does not belong to its day key"
            assert moment <= limit, f"{label} is beyond the weekly range"
            assert previous is None or previous < moment, f"{label} is out of order or duplicated"
            previous = moment
            score = sample["score"]
            assert score is None or (finite_number(score) and 0 <= score <= 100), \
                f"{label} score out of range: {score!r}"
            # 결측(None) 자체의 허용 여부는 아래 eligible/ineligible 규칙이 그대로 판단하고,
            # 여기서는 값이 있을 때 그 값이 유한한 음이 아닌 숫자인지만 본다.
            for field in NUMERIC_FIELDS:
                value = sample[field]
                assert value is None or finite_number(value), \
                    f"{label} {field} is not a finite number: {value!r}"
                assert value is None or value >= 0, f"{label} {field} is negative: {value!r}"
            direction = sample["windDirectionDeg"]
            assert direction is None or direction < 360, \
                f"{label} windDirectionDeg is outside the stored 0-359 range: {direction!r}"
            # P1-S2: 적격 여부는 bool, 결측 사유는 list 여야 한다(truthiness 로 추천 적격을 추정하지 않는다).
            assert isinstance(sample["scoreEligible"], bool), \
                f"{label} scoreEligible is not a boolean: {sample['scoreEligible']!r}"
            assert isinstance(sample["missingScoreFields"], list), \
                f"{label} missingScoreFields is not a list: {sample['missingScoreFields']!r}"
            if sample["scoreEligible"]:
                eligible_count += 1
                assert not sample["missingScoreFields"], f"{label} is eligible with missing fields"
                assert score is not None and sample["grade"], f"{label} is eligible without a score"
                for field in SCORE_FIELDS:
                    assert sample[field] is not None, f"{label} is eligible without {field}"
                assert not wave_required or sample["waveM"] is not None, f"{label} is eligible without wave"
            else:
                assert score is None, f"{label} carries a score while ineligible"
                assert sample["missingScoreFields"], f"{label} is ineligible without a reason"
            if wave_required and sample["waveM"] is None:
                assert "wave" in sample["missingScoreFields"], f"{label} ignores its missing wave"
            raw = sample.get("safetyRaw")
            if raw is not None:
                # 선상 안전 판정용 원자료는 표시용 반올림 값과 같은 측정을 가리켜야 한다.
                for field in ("windSpeed", "waveM", "precipitation3h"):
                    value = raw[field]
                    assert value is None or finite_number(value), \
                        f"{label} safetyRaw {field} is not a finite number: {value!r}"
                    rounded = None if value is None else round(value, 1)
                    assert sample[field] == rounded, f"{label} safetyRaw {field} disagrees with the stored value"
    return sample_count, eligible_count


def validate(path=Path(__file__).resolve().parents[2] / "weather_week.json", *, quiet=False):
    data = json.loads(
        path.read_text(encoding="utf-8"),
        parse_constant=reject_constant,
        object_pairs_hook=unique_keys,
    )
    runtime = {str(site["id"]): site for site in load_runtime_sites()}
    sites = data["sites"]
    assert set(sites) == set(runtime), "Weekly weather IDs mismatch"
    assert data["siteCount"] == len(sites) == len(runtime), "Weekly siteCount mismatch"

    # 프런트(weeklyDocVerified)와 같은 계약: 발행 시각은 엄격한 KST 형식이고 미래가 아니어야 한다.
    generated = parse_forecast_time(data.get("generatedAt"), "generatedAt")
    assert generated <= datetime.now(KST), f"generatedAt is in the future: {data['generatedAt']!r}"
    start = parse_date(data["startDate"], "startDate")
    end = parse_date(data["endDate"], "endDate")
    assert start <= end, "Weekly startDate is after endDate"
    assert (end - start).days + 1 <= WEEK_FORECAST_DAYS, "Weekly range exceeds the forecast window"
    assert data["forecastDayCount"] == WEEK_FORECAST_DAYS, "forecastDayCount mismatch"
    sample_count = 0
    eligible_count = 0
    references = []
    for site_id, site in sites.items():
        wave_required = bool(
            runtime[site_id].get("showWave") or runtime[site_id].get("island") or runtime[site_id].get("pelagic")
        )
        samples, eligible = validate_days(site_id, site["days"], start, end, wave_required)
        sample_count += samples
        eligible_count += eligible
        if site.get("dataUnavailable"):
            assert not site["days"], f"{site_id} keeps samples while marked unavailable"
        if "savedReference" in site:
            ref = site["savedReference"]
            assert site.get("dataUnavailable") is True and not site["days"], f"{site_id} reference must be separate from active forecasts"
            assert ref.get("sourceType") == "saved_reference" and ref.get("scoreEligible") is False, f"{site_id} reference must not be eligible"
            ref_generated = parse_forecast_time(ref.get("generatedAt"), f"{site_id} reference generatedAt")
            ref_start = parse_date(ref["startDate"], f"{site_id} reference startDate")
            ref_end = parse_date(ref["endDate"], f"{site_id} reference endDate")
            assert ref_generated <= generated, f"{site_id} reference generated after current attempt"
            assert ref_start <= ref_end and (ref_end - ref_start).days + 1 <= WEEK_FORECAST_DAYS, f"{site_id} invalid reference range"
            assert ref_end >= start, f"{site_id} expired reference"
            ref_samples, ref_eligible = validate_days(site_id + " reference", ref["days"], ref_start, ref_end, wave_required)
            assert ref_samples and ref_eligible, f"{site_id} reference must contain a previously eligible forecast"
            references.append(ref["generatedAt"])
    assert data.get("savedReferenceSiteCount", 0) == len(references), "Weekly savedReferenceSiteCount mismatch"
    assert data.get("savedReferenceLatestGeneratedAt") == max(references, default=None), "Weekly saved reference generation mismatch"

    assert data["sampleCount"] == sample_count, "Weekly sampleCount mismatch"
    assert data["scoreEligibleSampleCount"] == eligible_count, "Weekly scoreEligibleSampleCount mismatch"
    assert data["unavailableSiteCount"] == sum(bool(s.get("dataUnavailable")) for s in sites.values())
    assert data["siteWithSamplesCount"] == sum(bool(s["days"]) for s in sites.values())
    if not quiet:
        print(json.dumps({k: v for k, v in data.items() if k != "sites"}, ensure_ascii=True))
        if data["status"] != "ok":
            print("::warning::Weekly weather contains unavailable sites; inspect counts above")
    return data


if __name__ == "__main__":
    validate()

#!/usr/bin/env python3
"""FIRST LIGHT: GALAXY FRONTIER — NASA Exoplanet Archive 동기화 파이프라인.

- TAP 서비스에서 pscomppars(행성당 1행 composite) 전체 조회
- 결측값은 NULL(None) 유지 — 절대 지어내지 않는다. UI에서 "미측정" 표기.
- 파섹→광년 변환은 이 파일의 pc_to_ly() 한 곳에서만 수행.
- 희귀도 산식 v1 (버전 명시, 변경 시 재계산 + 공지)
- 섹터 배정: 거리 구간 기반 3섹터
- visual_seed: 행성명 해시 (고정 시드, 행성마다 고유한 절차적 비주얼)
- 출력: data/catalog.json
"""
import hashlib
import json
import math
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

TAP_URL = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync"
FIELDS = [
    "pl_name", "hostname", "ra", "dec", "sy_dist",
    "pl_rade", "pl_bmasse", "pl_orbper", "pl_eqt",
    "disc_year", "discoverymethod", "disc_facility",
    "sy_snum", "sy_pnum", "st_teff", "st_rad", "st_mass",
]
RARITY_FORMULA_VERSION = "v1"
PC_TO_LY = 3.26156

# 유명 행성 (시즌 단계 공개 대상, 유명도 가중)
FAMOUS = {
    "TRAPPIST-1 e", "TRAPPIST-1 d", "TRAPPIST-1 f", "TRAPPIST-1 g",
    "Proxima Cen b", "K2-18 b", "Kepler-186 f", "Kepler-452 b",
    "TOI 700 d", "LHS 1140 b", "GJ 667 C c", "HD 40307 g",
    "Kepler-22 b", "Tau Cet e", "GJ 273 b", "Ross 128 b",
}


def pc_to_ly(pc):
    """파섹→광년 변환. 프로젝트 전체에서 이 함수만 사용한다."""
    if pc is None:
        return None
    return round(pc * PC_TO_LY, 3)


def fetch():
    query = f"SELECT {','.join(FIELDS)} FROM pscomppars"
    params = urllib.parse.urlencode({"query": query, "format": "json"})
    req = urllib.request.Request(f"{TAP_URL}?{params}",
                                 headers={"User-Agent": "first-light-galaxy-frontier/0.1"})
    with urllib.request.urlopen(req, timeout=180) as resp:
        return json.loads(resp.read().decode("utf-8"))


def rarity_score(row, distance_ly):
    """희귀도 산식 v1: 0~100. 거리/지구유사성/온도/유명도 가중.

    - 거리: 멀수록 희귀 (로그 스케일, 최대 25점)
    - 지구 유사성: 반지름 1R⊕에 가까울수록 (최대 30점)
    - 온도: 273K 부근일수록 (최대 25점)
    - 유명도: FAMOUS 목록 20점
    결측 항목은 0점 (미측정은 희귀도를 깎지 않되 올려주지도 않음).
    """
    score = 0.0
    if distance_ly:
        score += min(25.0, 6.0 * math.log10(max(distance_ly, 1.0)))
    r = row.get("pl_rade")
    if r:
        score += 30.0 * math.exp(-((math.log(r)) ** 2) / 0.5)
    t = row.get("pl_eqt")
    if t:
        score += 25.0 * math.exp(-(((t - 273.0) / 120.0) ** 2))
    if row.get("pl_name") in FAMOUS:
        score += 20.0
    return round(min(score, 100.0), 2)


def rarity_tier(score):
    if score >= 75:
        return "legendary"
    if score >= 55:
        return "epic"
    if score >= 35:
        return "rare"
    return "common"


def sector_of(distance_ly):
    """거리 구간 기반 3섹터. 거리 미측정은 섹터 3(심우주 미지정)."""
    if distance_ly is None:
        return 3
    if distance_ly < 100:
        return 1
    if distance_ly < 1000:
        return 2
    return 3


def visual_seed(name):
    return int(hashlib.sha256(name.encode("utf-8")).hexdigest()[:8], 16)


def transform(row):
    dist_ly = pc_to_ly(row.get("sy_dist"))
    score = rarity_score(row, dist_ly)
    return {
        "name": row.get("pl_name"),
        "host_name": row.get("hostname"),
        "ra": row.get("ra"),
        "dec": row.get("dec"),
        "distance_pc": row.get("sy_dist"),
        "distance_ly": dist_ly,
        "radius_earth": row.get("pl_rade"),
        "mass_earth": row.get("pl_bmasse"),
        "orbital_period_days": row.get("pl_orbper"),
        "eq_temp_k": row.get("pl_eqt"),
        "discovery_year": row.get("disc_year"),
        "discovery_method": row.get("discoverymethod"),
        "discovery_facility": row.get("disc_facility"),
        "system_star_count": row.get("sy_snum"),
        "system_planet_count": row.get("sy_pnum"),
        "host_teff_k": row.get("st_teff"),
        "host_radius_solar": row.get("st_rad"),
        "host_mass_solar": row.get("st_mass"),
        "rarity_score": score,
        "rarity_tier": rarity_tier(score),
        "sector_id": sector_of(dist_ly),
        "visual_seed": visual_seed(row.get("pl_name") or ""),
        "is_famous": row.get("pl_name") in FAMOUS,
    }


def main():
    out = Path(__file__).resolve().parent.parent / "data" / "catalog.json"
    rows = fetch()
    planets = [transform(r) for r in rows if r.get("pl_name")]
    planets.sort(key=lambda p: p["name"])
    catalog = {
        "source": "NASA Exoplanet Archive TAP (pscomppars)",
        "synced_at": datetime.now(timezone.utc).isoformat(),
        "rarity_formula_version": RARITY_FORMULA_VERSION,
        "count": len(planets),
        "planets": planets,
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(catalog, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {out} : {len(planets)} planets")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""망원경 100종 카탈로그 결정적 생성기.

기존 30종(db/schema.sql 수작업 시드)은 그대로 두고, 등급별 총합이
로켓과 같은 24/22/20/16/12/6 = 100종이 되도록 70종을 추가 생성한다.
출력:
  - web/data/telescopes.json   (게스트/폴백용 전체 100종)
  - db/schema.sql 의 GENERATED TELESCOPES 마커 사이 시드 SQL (멱등 UPSERT)

설계 규칙:
  - 등급 구간 안에서만 성능이 오른다. 상위 등급 최저 성능이 하위 등급
    최고보다 낮아지는 역전은 sector/zoom 기준으로 만들지 않는다.
  - 강한 변형일수록 비싸다. 제작 비용은 등급 구간 안에서 단조 증가한다.
  - 해금: T2 이상은 바로 아래 등급 망원경을 1종 이상 보유해야 제작 가능
    (서버 handleTelescopeCraft에서 강제, 클라이언트에서 잠금 표시).
"""
import hashlib
import json
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def rnd(key, lo=0.0, hi=1.0):
    h = int(hashlib.sha256(key.encode()).hexdigest()[:12], 16)
    return lo + (h / 0xFFFFFFFFFFFF) * (hi - lo)

TIER_TOTAL = {1: 24, 2: 22, 3: 20, 4: 16, 5: 12, 6: 6}

MAKERS = [
    ("퍼스트라이트 광학", "First Light Optics"),
    ("갈릴레오 공방", "Galileo Works"),
    ("뉴턴 헤리티지", "Newton Heritage"),
    ("헤르츠 어레이", "Hertz Array"),
    ("오비탈 옵틱스", "Orbital Optics"),
    ("퍼스트라이트 우주", "First Light Deep Space"),
]

# 등급별 시리즈명 (관측 방식이 등급과 함께 진화한다)
SERIES = {
    1: [("쌍안경", "Binoculars"), ("단안경", "Monocular"),
        ("스마트 스코프", "Smart Scope"), ("야간 투시경", "Night Scope")],
    2: [("굴절망원경", "Refractor"), ("아포크로매틱", "Apochromatic"),
        ("막스토프", "Maksutov"), ("카세그레인", "Cassegrain")],
    3: [("반사망원경", "Reflector"), ("돕소니안", "Dobsonian"),
        ("슈미트", "Schmidt"), ("리치-크레티앙", "Ritchey-Chrétien")],
    4: [("전파망원경", "Radio Telescope"), ("밀리미터 어레이", "Millimeter Array"),
        ("서브밀리미터 스코프", "Submillimeter Scope"), ("전파 간섭계", "Radio Interferometer")],
    5: [("우주망원경", "Space Telescope"), ("적외선 우주망원경", "Infrared Space Telescope"),
        ("자외선 우주망원경", "Ultraviolet Space Telescope"), ("X선 우주망원경", "X-ray Space Telescope")],
    6: [("간섭계 배열", "Interferometer Array"), ("행성 간섭계", "Planetary Interferometer")],
}
CODES = ["알파", "베타", "감마", "델타", "엡실론", "제타", "에타", "세타",
         "요타", "카파", "람다", "뮤", "뉴", "크시", "오미크론", "파이",
         "로", "시그마", "타우", "입실론"]
CODES_EN = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta",
            "Iota", "Kappa", "Lambda", "Mu", "Nu", "Xi", "Omicron", "Pi",
            "Rho", "Sigma", "Tau", "Upsilon"]

# 등급 구간: (max_sector 범위, signal_bonus 범위, grade_bias 범위,
#             zoom 범위, clue 범위, credits 범위)
BANDS = {
    1: ((1, 1), (0, 1), (1.0, 2.0), (8, 14), (1, 2), (120, 1200)),
    2: ((2, 3), (0, 1), (1.8, 2.8), (15, 22), (2, 2), (600, 2400)),
    3: ((3, 4), (0, 1), (2.3, 3.2), (22, 30), (2, 3), (1800, 6500)),
    4: ((4, 6), (1, 2), (2.8, 3.8), (30, 40), (3, 3), (5200, 15000)),
    5: ((6, 9), (2, 3), (3.3, 4.3), (40, 52), (3, 3), (13500, 34000)),
    6: ((99, 99), (3, 3), (4.0, 5.5), (50, 60), (3, 3), (40000, 90000)),
}

def parse_existing(schema):
    """schema.sql 수작업 시드에서 기존 망원경 30종을 읽는다."""
    rows = []
    pat = re.compile(
        r"\('(scope_[a-z0-9_]+)',(\d),'([^']+)','([^']+)','([^']+)','([^']+)',"
        r"(\d+),(\d+),([0-9.]+),(\d+),(\d+),(\d+),(\d+),(\d+)\)")
    for m in pat.finditer(schema):
        rows.append({
            "id": m.group(1), "tier": int(m.group(2)),
            "name_ko": m.group(3), "name_en": m.group(4),
            "maker_ko": m.group(5), "maker_en": m.group(6),
            "max_sector": int(m.group(7)), "signal_bonus": int(m.group(8)),
            "grade_bias": float(m.group(9)), "zoom_max": int(m.group(10)),
            "clue_level": int(m.group(11)), "craft_credits": int(m.group(12)),
            "craft_shards": int(m.group(13)), "sort": int(m.group(14)),
        })
    # 생성 블록이 이미 있으면 그 행은 제외하고 수작업 30종만 남긴다
    rows = [r for r in rows if not re.fullmatch(r"scope_t\d_v\d+", r["id"])]
    assert len(rows) == 30, f"existing telescopes: {len(rows)}"
    # schema.sql 후반 밸런스 UPDATE 반영 (scope_eye_ultra 600→480)
    for r in rows:
        if r["id"] == "scope_eye_ultra":
            r["craft_credits"], r["craft_shards"] = 480, 48
    return rows

def gen_new(existing):
    used_names = {r["name_ko"] for r in existing}
    by_tier = {}
    for r in existing:
        by_tier[r["tier"]] = by_tier.get(r["tier"], 0) + 1
    new = []
    sort = max(r["sort"] for r in existing)
    for tier in range(1, 7):
        need = TIER_TOTAL[tier] - by_tier.get(tier, 0)
        (sec_lo, sec_hi), (sig_lo, sig_hi), (bias_lo, bias_hi), \
            (zoom_lo, zoom_hi), (clue_lo, clue_hi), (cr_lo, cr_hi) = BANDS[tier]
        for i in range(need):
            # 변형 강도 p: 구간 안에서 고르게 퍼뜨리고 비용과 함께 올린다
            p = (i + 0.5) / need
            key = f"scope:t{tier}:{i}"
            series = SERIES[tier][i % len(SERIES[tier])]
            code_idx = (i // len(SERIES[tier])) % len(CODES)
            aperture = int(40 + p * 460 + rnd(key + ":ap", 0, 30))
            name_ko = f"{series[0]} {CODES[code_idx]} {aperture}"
            name_en = f"{series[1]} {CODES_EN[code_idx]} {aperture}"
            assert name_ko not in used_names, name_ko
            used_names.add(name_ko)
            maker = MAKERS[int(rnd(key + ":maker", 0, len(MAKERS))) % len(MAKERS)]
            credits = int(round((cr_lo + (cr_hi - cr_lo) * p) / 10) * 10)
            sort += 1
            new.append({
                "id": f"scope_t{tier}_v{i + 1:02d}", "tier": tier,
                "name_ko": name_ko, "name_en": name_en,
                "maker_ko": maker[0], "maker_en": maker[1],
                "max_sector": int(round(sec_lo + (sec_hi - sec_lo) * p)),
                "signal_bonus": int(round(sig_lo + (sig_hi - sig_lo) * p)),
                "grade_bias": round(bias_lo + (bias_hi - bias_lo) * p, 2),
                "zoom_max": int(round(zoom_lo + (zoom_hi - zoom_lo) * p)),
                "clue_level": int(round(clue_lo + (clue_hi - clue_lo) * p)),
                "craft_credits": credits,
                "craft_shards": max(1, int(round(credits / 10))),
                "sort": sort,
            })
    # 열위 변형 가격 조정: 더 싸거나 같은 기존/신규 망원경이 전 스탯에서
    # 같거나 우위면, 이 변형은 그보다 싸게 팔아 '예산형'으로 만든다 (함정 방지).
    def dominates(a, b):
        return (a["max_sector"] >= b["max_sector"]
                and a["signal_bonus"] >= b["signal_bonus"]
                and a["grade_bias"] >= b["grade_bias"]
                and a["zoom_max"] >= b["zoom_max"]
                and a["clue_level"] >= b["clue_level"])
    pool = existing + new
    for r in new:
        dominators = [o for o in pool if o is not r and dominates(o, r)
                      and o["craft_credits"] <= r["craft_credits"]
                      and o["craft_credits"] > 0]
        if dominators:
            cheapest = min(o["craft_credits"] for o in dominators)
            r["craft_credits"] = max(50, int(round(cheapest * 0.85 / 10) * 10))
            r["craft_shards"] = max(1, int(round(r["craft_credits"] / 10)))
    assert len(new) == 70, len(new)
    return new

def sql_str(s):
    return "'" + str(s).replace("'", "''") + "'"

def seed_sql(new):
    lines = ["-- 망원경 확장 70종 (pipeline/gen_telescopes.py 생성, 직접 수정 금지)",
             "INSERT INTO telescope_defs",
             "  (id,tier,name_ko,name_en,maker_ko,maker_en,max_sector,signal_bonus,grade_bias,zoom_max,clue_level,craft_credits,craft_shards,sort) VALUES"]
    rows = []
    for r in new:
        rows.append("  (%s,%d,%s,%s,%s,%s,%d,%d,%s,%d,%d,%d,%d,%d)" % (
            sql_str(r["id"]), r["tier"], sql_str(r["name_ko"]), sql_str(r["name_en"]),
            sql_str(r["maker_ko"]), sql_str(r["maker_en"]), r["max_sector"],
            r["signal_bonus"], r["grade_bias"], r["zoom_max"], r["clue_level"],
            r["craft_credits"], r["craft_shards"], r["sort"]))
    lines.append(",\n".join(rows))
    lines.append("ON CONFLICT (id) DO UPDATE SET tier=EXCLUDED.tier, name_ko=EXCLUDED.name_ko,")
    lines.append("  name_en=EXCLUDED.name_en, maker_ko=EXCLUDED.maker_ko, maker_en=EXCLUDED.maker_en,")
    lines.append("  max_sector=EXCLUDED.max_sector, signal_bonus=EXCLUDED.signal_bonus,")
    lines.append("  grade_bias=EXCLUDED.grade_bias, zoom_max=EXCLUDED.zoom_max,")
    lines.append("  clue_level=EXCLUDED.clue_level, craft_credits=EXCLUDED.craft_credits,")
    lines.append("  craft_shards=EXCLUDED.craft_shards, sort=EXCLUDED.sort;")
    return "\n".join(lines)

BEGIN = "-- BEGIN GENERATED TELESCOPES (pipeline/gen_telescopes.py)"
END = "-- END GENERATED TELESCOPES"

def main():
    schema_path = os.path.join(ROOT, "db/schema.sql")
    schema = open(schema_path).read()
    existing = parse_existing(schema)
    new = gen_new(existing)
    all_scopes = sorted(existing + new, key=lambda r: (r["tier"], r["grade_bias"], r["sort"]))
    assert len(all_scopes) == 100
    assert len({r["id"] for r in all_scopes}) == 100
    assert len({r["name_ko"] for r in all_scopes}) == 100
    with open(os.path.join(ROOT, "web/data/telescopes.json"), "w") as f:
        json.dump({"telescopes": all_scopes}, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    seed = seed_sql(new)
    if BEGIN in schema and END in schema:
        head, rest = schema.split(BEGIN, 1)
        _, tail = rest.split(END, 1)
        schema = head + BEGIN + "\n" + seed + "\n" + END + tail
    else:
        # 망원경 테이블/기존 시드 뒤, 에너지 섹션 앞에 넣는다
        anchor = "-- 관측 에너지:"
        assert anchor in schema
        schema = schema.replace(anchor, BEGIN + "\n" + seed + "\n" + END + "\n\n" + anchor, 1)
    with open(schema_path, "w") as f:
        f.write(schema)
    from collections import Counter
    print("telescopes:", len(all_scopes), Counter(r["tier"] for r in all_scopes))

if __name__ == "__main__":
    main()

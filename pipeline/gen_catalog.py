#!/usr/bin/env python3
"""로켓 변형 100종 + 아이템 100종 카탈로그 결정적 생성기.

같은 입력이면 항상 같은 출력 (해시 기반 의사난수, 시드 고정).
출력:
  - web/data/catalog.json        (게스트 도감/프론트 폴백용)
  - db/schema.sql 의 GENERATED CATALOG 마커 사이 시드 SQL (멱등 UPSERT)

설계 규칙:
  - 로켓은 기존 6등급 체계 안의 변형(variant). 등급별 개수 24/22/20/16/12/6.
  - 경주 배율은 등급 구간 안에 머문다: 상위 등급 최저 > 하위 등급 최고 (역전 없음),
    전체 캡 1.52 (REVIEW-30 합의). 빠른 변형일수록 추진제를 더 먹고 비싸다.
  - 희귀도 분포 로켓: 일반 40 / 희귀 37 / 에픽 17 / 전설 6.
    전설은 이벤트 보상 전용, 에픽 절반은 제작+이벤트, 나머지는 제작.
  - 아이템은 기존 6종(part_box 등)을 포함해 총 100종.
    부품 52(렌즈10/센서10/필터8/마운트8/분석기8/안테나8) + 재료 16 +
    소모품 12 + 설계도 8 + 수집품 8 + 상자 4.
"""
import hashlib
import json
import os

ROOT = os.path.expanduser("~/workspace/first-light")

def rnd(key, lo=0.0, hi=1.0):
    """결정적 의사난수 [lo, hi)"""
    h = int(hashlib.sha256(key.encode()).hexdigest()[:12], 16)
    return lo + (h / 0xFFFFFFFFFFFF) * (hi - lo)

def pick(key, seq):
    return seq[int(rnd(key, 0, len(seq))) % len(seq)]

# ───────────────────────── 로켓 ─────────────────────────

MAKERS = [
    ("아르테미스 조선", "Artemis Shipyards"),
    ("헬리오스 다이내믹스", "Helios Dynamics"),
    ("노바웍스", "Novaworks"),
    ("케플러 중공업", "Kepler Heavy Industries"),
    ("오리온 포지", "Orion Forge"),
    ("베가 랩스", "Vega Labs"),
    ("타이코 인더스트리", "Tycho Industries"),
    ("루멘 에어로스페이스", "Lumen Aerospace"),
]

# 등급별 시리즈명 (천문/신화/탐사 용어)
SERIES = {
    1: [("아폴로", "Apollo"), ("제미니", "Gemini"), ("머큐리", "Mercury"),
        ("아틀라스", "Atlas"), ("타이탄", "Titan"), ("주노", "Juno"),
        ("베스타", "Vesta"), ("세레스", "Ceres"), ("이카루스", "Icarus"),
        ("아리아드네", "Ariadne"), ("오디세우스", "Odysseus"), ("페가수스", "Pegasus")],
    2: [("이온윈드", "Ionwind"), ("솔라리스", "Solaris"), ("제피로스", "Zephyrus"),
        ("아우로라", "Aurora"), ("헬리오스", "Helios"), ("포톤", "Photon"),
        ("루멘", "Lumen"), ("에테르", "Aether"), ("볼타", "Volta"),
        ("플라스마", "Plasma"), ("신틸라", "Scintilla")],
    3: [("프로메테우스", "Prometheus"), ("헤파이스토스", "Hephaestus"),
        ("코어하트", "Coreheart"), ("인페르노", "Inferno"), ("피닉스", "Phoenix"),
        ("솔", "Sol"), ("이그니스", "Ignis"), ("불칸", "Vulcan"),
        ("아그니", "Agni"), ("라디언스", "Radiance")],
    4: [("토카막", "Tokamak"), ("스텔라레이터", "Stellarator"), ("코로나", "Corona"),
        ("퓨전하트", "Fusionheart"), ("아스트라", "Astra"), ("노바", "Nova"),
        ("쿼사", "Quasar"), ("펄사", "Pulsar"), ("마그네타", "Magnetar")],
    5: [("안티매터", "Antimatter"), ("포지트론", "Positron"), ("니힐", "Nihil"),
        ("보이드", "Void"), ("이벤트호라이즌", "Event Horizon"), ("싱귤래리티", "Singularity"),
        ("다크스타", "Darkstar")],
    6: [("워프", "Warp"), ("알쿠비에레", "Alcubierre"), ("루미날", "Luminal"),
        ("타키온", "Tachyon"), ("퍼스트라이트", "First Light"), ("인피니티", "Infinity")],
}

CODES = ["Mk.I", "Mk.II", "Mk.III", "X-3", "X-7", "X-9", "S-1", "S-5",
         "R-2", "R-8", "Prime", "Ultra", "Vanguard", "Pioneer", "Odyssey", "Zenith"]

TIER_BASE_FACTOR = {1: 1.00, 2: 1.10, 3: 1.19, 4: 1.29, 5: 1.40, 6: 1.52}
TIER_NOMINAL = {1: 1.00, 2: 1.15, 3: 1.30, 4: 1.50, 5: 1.75, 6: 2.05}
TIER_COST = {1: (400, 20), 2: (600, 60), 3: (1500, 180),
             4: (3500, 400), 5: (8000, 900), 6: (18000, 2000)}
TIER_COUNT = {1: 24, 2: 22, 3: 20, 4: 16, 5: 12, 6: 6}
# 등급별 희귀도 쿼터 (일반, 희귀, 에픽, 전설)
TIER_RARITY_QUOTA = {
    1: (14, 8, 2, 0), 2: (11, 8, 3, 0), 3: (8, 8, 3, 1),
    4: (5, 6, 4, 1), 5: (2, 5, 3, 2), 6: (0, 2, 2, 2),
}
RARITIES = ["common", "rare", "epic", "legendary"]
RARITY_COST_MULT = {"common": 0.8, "rare": 1.15, "epic": 1.8, "legendary": 3.2}
# 희귀도별 배율 오프셋 구간 (등급 기본값 기준). T1은 +0.01, T6은 -0.03 시프트해
# 하한 1.00 / 캡 1.52를 지키면서도 변형 간 차이가 보이게 한다.
RARITY_OFFSET = {"common": (-0.02, 0.0), "rare": (0.0, 0.012),
                 "epic": (0.012, 0.022), "legendary": (0.022, 0.030)}

def gen_rockets():
    rockets = []
    used_names = set()
    for tier in range(1, 7):
        quota = TIER_RARITY_QUOTA[tier]
        rarity_list = []
        for rarity, n in zip(RARITIES, quota):
            rarity_list += [rarity] * n
        assert len(rarity_list) == TIER_COUNT[tier]
        shift = 0.01 if tier == 1 else (-0.03 if tier == 6 else 0.0)
        for i, rarity in enumerate(rarity_list):
            key = f"rocket:t{tier}:{i}"
            # 이름: 시리즈+코드 조합, 충돌 시 코드 순환
            series = SERIES[tier][i % len(SERIES[tier])]
            code_idx = int(rnd(key + ":code", 0, len(CODES)))
            for attempt in range(len(CODES)):
                code = CODES[(code_idx + attempt) % len(CODES)]
                name_ko = f"{series[0]} {code}"
                if name_ko not in used_names:
                    break
            assert name_ko not in used_names, name_ko
            used_names.add(name_ko)
            maker = MAKERS[int(rnd(key + ":maker", 0, len(MAKERS))) % len(MAKERS)]
            lo, hi = RARITY_OFFSET[rarity]
            offset = rnd(key + ":speed", lo, hi) + shift
            factor = round(min(1.52, max(1.00, TIER_BASE_FACTOR[tier] + offset)), 3)
            nominal = round(TIER_NOMINAL[tier] * (factor / TIER_BASE_FACTOR[tier]), 3)
            # 추진제: 빠를수록 더 먹고, 에픽/전설은 효율 보정
            prop = 1 + offset * 2.2 + rnd(key + ":prop", -0.06, 0.06)
            if rarity in ("epic", "legendary"):
                prop -= 0.05
            prop = round(min(1.18, max(0.85, prop)), 3)
            wear_base = {"common": 7, "rare": 6, "epic": 5, "legendary": 4}[rarity]
            wear = wear_base + (1 if rnd(key + ":wear") > 0.7 else 0)
            cooldown = round(min(6.0, max(0.5,
                tier * 0.7 + rnd(key + ":cd", -0.4, 0.8)
                - (0.5 if rarity in ("epic", "legendary") else 0))), 1)
            base_c, base_s = TIER_COST[tier]
            mult = RARITY_COST_MULT[rarity] * rnd(key + ":cost", 0.9, 1.1)
            credits = int(round(base_c * mult / 10.0)) * 10
            shards = int(round(base_s * mult / 5.0)) * 5
            if rarity == "legendary":
                obtain = "event"
            elif rarity == "epic" and i % 2 == 0:
                obtain = "craft_event"
            else:
                obtain = "craft"
            rockets.append({
                "id": f"rk_t{tier}_{i + 1:02d}",
                "tier": tier,
                "name_ko": name_ko,
                "name_en": f"{series[1]} {code}",
                "maker_ko": maker[0], "maker_en": maker[1],
                "rarity": rarity,
                "race_speed_factor": factor,
                "nominal_factor": nominal,
                "propellant_factor": prop,
                "durability_wear": wear,
                "cooldown_hours": cooldown,
                "craft_credits": credits,
                "craft_shards": shards,
                "obtain": obtain,
                "hue_rotate": int(rnd(key + ":hue", -40, 41)),
                "sort": tier * 100 + i,
            })
    assert len(rockets) == 100
    # 등급 역전 없음 + 캡 검증
    for tier in range(1, 6):
        cur_max = max(r["race_speed_factor"] for r in rockets if r["tier"] == tier)
        nxt_min = min(r["race_speed_factor"] for r in rockets if r["tier"] == tier + 1)
        assert cur_max < nxt_min, (tier, cur_max, nxt_min)
    assert max(r["race_speed_factor"] for r in rockets) <= 1.52
    return rockets

# ───────────────────────── 아이템 ─────────────────────────

# (접두 ko, 접두 en) 등급/재질 느낌
ITEM_PREFIX = {
    "common": [("표준", "Standard"), ("관측용", "Survey"), ("탐사용", "Expedition")],
    "rare": [("정밀", "Precision"), ("고감도", "High-Sensitivity"), ("심우주", "Deep-Space")],
    "epic": [("적응광학", "Adaptive-Optics"), ("간섭계", "Interferometric"), ("극저온", "Cryogenic")],
    "legendary": [("퍼스트라이트", "First-Light"), ("노바", "Nova"), ("원초", "Primordial")],
}

# 카테고리: (kind, 개수, 희귀도 쿼터, 명사 목록[(ko,en)], 효과 템플릿(ko,en), 획득 경로 순환)
PART_NOUNS = {
    "lens": [("렌즈", "Lens"), ("대물렌즈", "Objective Lens"), ("색지움 렌즈", "Apochromat"),
             ("반사경", "Primary Mirror"), ("보정판", "Corrector Plate")],
    "sensor": [("CCD 센서", "CCD Sensor"), ("적외선 센서", "Infrared Sensor"),
               ("광자 계수기", "Photon Counter"), ("분광 센서", "Spectro Sensor"),
               ("열화상 센서", "Thermal Sensor")],
    "filter": [("협대역 필터", "Narrowband Filter"), ("Hα 필터", "H-alpha Filter"),
               ("자외선 필터", "UV Filter"), ("편광 필터", "Polarizing Filter")],
    "mount": [("적도의 마운트", "Equatorial Mount"), ("경위대 마운트", "Alt-Az Mount"),
              ("추적 마운트", "Tracking Mount"), ("자이로 마운트", "Gyro Mount")],
    "analyzer": [("신호 분석기", "Signal Analyzer"), ("스펙트럼 분석기", "Spectrum Analyzer"),
                 ("궤도 분석기", "Orbit Analyzer"), ("노이즈 제거기", "Noise Canceller")],
    "antenna": [("전파 안테나", "Radio Antenna"), ("위상 배열 안테나", "Phased Array"),
                ("심우주 안테나", "Deep-Space Antenna"), ("메이저 안테나", "Maser Antenna")],
}
PART_EFFECT = {
    "lens": ("신호 포착 범위 +{v}%", "Signal capture range +{v}%"),
    "sensor": ("희미한 신호 감지 확률 +{v}%", "Faint-signal detection +{v}%"),
    "filter": ("노이즈 신호 구분 정확도 +{v}%", "Noise discrimination +{v}%"),
    "mount": ("조준 안정성 +{v}%", "Aiming stability +{v}%"),
    "analyzer": ("신호 분석 속도 +{v}%", "Signal analysis speed +{v}%"),
    "antenna": ("원거리 신호 수신 강도 +{v}%", "Long-range reception +{v}%"),
}
MATERIAL_NOUNS = [("티타늄 합금", "Titanium Alloy"), ("탄소 복합재", "Carbon Composite"),
                  ("초전도 코일", "Superconducting Coil"), ("희토류 자석", "Rare-Earth Magnet"),
                  ("에어로겔 패널", "Aerogel Panel"), ("반물질 캡슐", "Antimatter Capsule"),
                  ("헬륨-3 캐니스터", "Helium-3 Canister"), ("중수소 탱크", "Deuterium Tank")]
CONSUMABLE_NOUNS = [("추진제 팩", "Propellant Pack"), ("수리 키트", "Repair Kit"),
                    ("냉각수 카트리지", "Coolant Cartridge"), ("비상 배터리", "Emergency Battery"),
                    ("산소 카트리지", "Oxygen Cartridge"), ("윤활유 팩", "Lubricant Pack")]
BLUEPRINT_NOUNS = [("추진 설계도", "Drive Blueprint"), ("렌즈 설계도", "Lens Blueprint"),
                   ("센서 설계도", "Sensor Blueprint"), ("안테나 설계도", "Antenna Blueprint")]
COLLECTIBLE_NOUNS = [("관측 스탬프", "Observation Stamp"), ("탐사 메달", "Expedition Medal"),
                     ("성도 조각", "Star Chart Fragment"), ("혜성 꼬리 표본", "Comet Tail Sample")]
BOX_NOUNS = [("부품 상자", "Part Box"), ("희귀 부품 상자", "Rare Part Box"),
             ("에픽 부품 상자", "Epic Part Box"), ("전설 부품 상자", "Legendary Part Box")]

# 기존 아이템 (id 고정, 카탈로그에 포함해 총 100종)
EXISTING_ITEMS = {
    "part_box": ("box", "box", "common"),
    "part_box_rare": ("box", "box", "rare"),
    "arrival_stamp": ("collectible", "collectible", "common"),
    "priority_offer": ("collectible", "collectible", "rare"),
    "blueprint_drive": ("blueprint", "blueprint", "epic"),
    "nova_core": ("collectible", "collectible", "legendary"),
}
EXISTING_NAMES = {
    "part_box": ("부품 상자", "Part Box"),
    "part_box_rare": ("희귀 부품 상자", "Rare Part Box"),
    "arrival_stamp": ("항행 스탬프", "Voyage Stamp"),
    "priority_offer": ("우선 매수 제안권", "Priority Offer"),
    "blueprint_drive": ("추진 설계도", "Drive Blueprint"),
    "nova_core": ("노바 코어", "Nova Core"),
}

# (category, kind, 총개수, 희귀도 쿼터)
ITEM_PLAN = [
    ("lens", "part", 10, (5, 3, 1, 1)),
    ("sensor", "part", 10, (5, 3, 1, 1)),
    ("filter", "part", 8, (4, 2, 1, 1)),
    ("mount", "part", 8, (4, 3, 1, 0)),
    ("analyzer", "part", 8, (4, 2, 1, 1)),
    ("antenna", "part", 8, (4, 2, 2, 0)),
    ("material", "material", 16, (8, 5, 2, 1)),
    ("consumable", "consumable", 12, (7, 3, 2, 0)),
    ("blueprint", "blueprint", 8, (2, 3, 2, 1)),
    ("collectible", "collectible", 8, (3, 3, 1, 1)),
    ("box", "box", 4, (1, 1, 1, 1)),
]
OBTAIN_CYCLE = ["discovery", "event", "mission", "market", "craft"]
RARITY_EFFECT_BASE = {"common": 3, "rare": 7, "epic": 13, "legendary": 22}

def item_nouns(category):
    if category in PART_NOUNS:
        return PART_NOUNS[category]
    return {"material": MATERIAL_NOUNS, "consumable": CONSUMABLE_NOUNS,
            "blueprint": BLUEPRINT_NOUNS, "collectible": COLLECTIBLE_NOUNS,
            "box": BOX_NOUNS}[category]

def gen_items():
    items = []
    used_names = set()
    sort = 0
    # 기존 아이템 먼저 배치 (카테고리 쿼터에서 차감)
    existing_by_cat = {}
    for item_id, (kind, category, rarity) in EXISTING_ITEMS.items():
        existing_by_cat.setdefault(category, []).append((item_id, kind, rarity))
    for category, kind, total, quota in ITEM_PLAN:
        rarity_list = []
        for rarity, n in zip(RARITIES, quota):
            rarity_list += [rarity] * n
        assert len(rarity_list) == total, category
        # 기존 아이템이 차지하는 희귀도 슬롯 제거
        for item_id, ekind, rarity in existing_by_cat.get(category, []):
            rarity_list.remove(rarity)
            sort += 1
            name_ko, name_en = EXISTING_NAMES[item_id]
            used_names.add(name_ko)
            items.append(make_item(item_id, ekind, category, rarity,
                                   name_ko, name_en, sort, f"item:{item_id}"))
        nouns = item_nouns(category)
        for i, rarity in enumerate(rarity_list):
            key = f"item:{category}:{i}"
            if category == "box":
                # 상자는 희귀도별 고정 명칭 (에픽/전설 부품 상자)
                noun = BOX_NOUNS[RARITIES.index(rarity)]
                sort += 1
                name_ko, name_en = noun
                assert name_ko not in used_names, name_ko
                used_names.add(name_ko)
                items.append(make_item(
                    f"it_box_{rarity}", kind, category, rarity,
                    name_ko, name_en, sort, key))
                continue
            noun = nouns[i % len(nouns)]
            prefix = pick(key + ":prefix", ITEM_PREFIX[rarity])
            # 이름 충돌 방지: 접두사/등급 표기 순환
            for attempt in range(12):
                suffix = "" if attempt == 0 else f" {['II','III','IV','V','VI','VII','VIII','IX','X','XI','XII'][attempt - 1]}"
                name_ko = f"{prefix[0]} {noun[0]}{suffix}"
                if name_ko not in used_names:
                    break
            assert name_ko not in used_names, name_ko
            used_names.add(name_ko)
            sort += 1
            items.append(make_item(
                f"it_{category}_{i + 1:02d}", kind, category, rarity,
                name_ko, f"{prefix[1]} {noun[1]}{suffix}", sort, key))
    assert len(items) == 100, len(items)
    assert len({it["id"] for it in items}) == 100
    return items

def make_item(item_id, kind, category, rarity, name_ko, name_en, sort, key):
    v = RARITY_EFFECT_BASE[rarity] + int(rnd(key + ":effect", 0, 5))
    if category in PART_EFFECT:
        tpl_ko, tpl_en = PART_EFFECT[category]
        effect_ko, effect_en = tpl_ko.format(v=v), tpl_en.format(v=v)
    elif category == "material":
        effect_ko = f"제작 재료 · 등급 가치 {v}"
        effect_en = f"Crafting material · grade value {v}"
    elif category == "consumable":
        effect_ko = f"사용 시 추진제/내구도 회복 +{v * 10}"
        effect_en = f"Restores propellant/durability +{v * 10} on use"
    elif category == "blueprint":
        effect_ko = "상위 장비 제작 조건 해금"
        effect_en = "Unlocks advanced equipment crafting"
    elif category == "box":
        rarity_ko = {"common": "일반", "rare": "희귀", "epic": "에픽", "legendary": "전설"}[rarity]
        effect_ko = f"개봉 시 {rarity_ko} 등급 부품 확정"
        article = "an" if rarity == "epic" else "a"
        effect_en = f"Guarantees {article} {rarity} part on open"
    else:
        effect_ko = "탐사 기록 수집품"
        effect_en = "Expedition collectible"
    obtain = OBTAIN_CYCLE[int(rnd(key + ":obtain", 0, len(OBTAIN_CYCLE))) % len(OBTAIN_CYCLE)]
    if rarity == "legendary":
        obtain = "event"
    return {
        "id": item_id, "kind": kind, "category": category, "rarity": rarity,
        "name_ko": name_ko, "name_en": name_en,
        "effect_ko": effect_ko, "effect_en": effect_en,
        "obtain": obtain, "sort": sort,
    }

# ───────────────────────── 출력 ─────────────────────────

def sql_str(s):
    return "'" + str(s).replace("'", "''") + "'"

def seed_sql(rockets, items):
    lines = []
    lines.append("-- 로켓 변형 100종 (pipeline/gen_catalog.py 생성, 직접 수정 금지)")
    lines.append("INSERT INTO rocket_variants (id, tier, name_ko, name_en, maker_ko, maker_en,")
    lines.append("  rarity, race_speed_factor, nominal_factor, propellant_factor,")
    lines.append("  durability_wear, cooldown_hours, craft_credits, craft_shards, obtain, hue_rotate, sort) VALUES")
    rows = []
    for r in rockets:
        rows.append("  (%s, %d, %s, %s, %s, %s, %s, %.3f, %.3f, %.3f, %d, %.1f, %d, %d, %s, %d, %d)" % (
            sql_str(r["id"]), r["tier"], sql_str(r["name_ko"]), sql_str(r["name_en"]),
            sql_str(r["maker_ko"]), sql_str(r["maker_en"]), sql_str(r["rarity"]),
            r["race_speed_factor"], r["nominal_factor"], r["propellant_factor"],
            r["durability_wear"], r["cooldown_hours"], r["craft_credits"],
            r["craft_shards"], sql_str(r["obtain"]), r["hue_rotate"], r["sort"]))
    lines.append(",\n".join(rows))
    lines.append("ON CONFLICT (id) DO UPDATE SET tier = EXCLUDED.tier, name_ko = EXCLUDED.name_ko,")
    lines.append("  name_en = EXCLUDED.name_en, maker_ko = EXCLUDED.maker_ko, maker_en = EXCLUDED.maker_en,")
    lines.append("  rarity = EXCLUDED.rarity, race_speed_factor = EXCLUDED.race_speed_factor,")
    lines.append("  nominal_factor = EXCLUDED.nominal_factor, propellant_factor = EXCLUDED.propellant_factor,")
    lines.append("  durability_wear = EXCLUDED.durability_wear, cooldown_hours = EXCLUDED.cooldown_hours,")
    lines.append("  craft_credits = EXCLUDED.craft_credits, craft_shards = EXCLUDED.craft_shards,")
    lines.append("  obtain = EXCLUDED.obtain, hue_rotate = EXCLUDED.hue_rotate, sort = EXCLUDED.sort;")
    lines.append("")
    lines.append("-- 아이템 100종 (기존 6종 포함, pipeline/gen_catalog.py 생성)")
    lines.append("INSERT INTO item_defs (id, kind, name_ko, name_en, tier, category,")
    lines.append("  effect_ko, effect_en, obtain, sort) VALUES")
    rows = []
    for it in items:
        rows.append("  (%s, %s, %s, %s, %s, %s, %s, %s, %s, %d)" % (
            sql_str(it["id"]), sql_str(it["kind"]), sql_str(it["name_ko"]),
            sql_str(it["name_en"]), sql_str(it["rarity"]), sql_str(it["category"]),
            sql_str(it["effect_ko"]), sql_str(it["effect_en"]),
            sql_str(it["obtain"]), it["sort"]))
    lines.append(",\n".join(rows))
    lines.append("ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, name_ko = EXCLUDED.name_ko,")
    lines.append("  name_en = EXCLUDED.name_en, tier = EXCLUDED.tier, category = EXCLUDED.category,")
    lines.append("  effect_ko = EXCLUDED.effect_ko, effect_en = EXCLUDED.effect_en,")
    lines.append("  obtain = EXCLUDED.obtain, sort = EXCLUDED.sort;")
    return "\n".join(lines)

BEGIN = "-- BEGIN GENERATED CATALOG (pipeline/gen_catalog.py)"
END = "-- END GENERATED CATALOG"

def main():
    rockets = gen_rockets()
    items = gen_items()
    catalog = {"rockets": rockets, "items": items}
    with open(os.path.join(ROOT, "web/data/catalog.json"), "w") as f:
        json.dump(catalog, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    schema_path = os.path.join(ROOT, "db/schema.sql")
    schema = open(schema_path).read()
    seed = seed_sql(rockets, items)
    if BEGIN in schema and END in schema:
        head, rest = schema.split(BEGIN, 1)
        _, tail = rest.split(END, 1)
        schema = head + BEGIN + "\n" + seed + "\n" + END + tail
    else:
        schema = schema.rstrip() + "\n\n" + BEGIN + "\n" + seed + "\n" + END + "\n"
    with open(schema_path, "w") as f:
        f.write(schema)
    from collections import Counter
    print("rockets:", len(rockets), Counter(r["rarity"] for r in rockets),
          Counter(r["tier"] for r in rockets))
    print("items:", len(items), Counter(i["rarity"] for i in items),
          Counter(i["category"] for i in items))

if __name__ == "__main__":
    main()

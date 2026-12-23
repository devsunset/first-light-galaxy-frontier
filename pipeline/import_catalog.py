#!/usr/bin/env python3
"""data/catalog.json → celestial_bodies 임포트 (멱등 upsert).

사용법:
  DATABASE_URL=postgresql://... python3 pipeline/import_catalog.py [--dry-run] [--limit N]

의존성: psycopg[binary]  (pip install "psycopg[binary]")
DATABASE_URL은 환경변수로만 받는다. 코드/인자에 비밀값을 넣지 않는다.
행성명은 source_id로 upsert하므로 재실행해도 중복이 생기지 않는다.
discoveries/claims는 건드리지 않는다 (게임 상태 보존).
"""
import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "data" / "catalog.json"

COLUMNS = [
    "source_id", "name", "host_name", "ra", "dec", "distance_pc", "distance_ly",
    "radius_earth", "mass_earth", "orbital_period_days", "eq_temp_k",
    "discovery_year", "discovery_method", "discovery_facility",
    "system_star_count", "system_planet_count",
    "host_teff_k", "host_radius_solar", "host_mass_solar",
    "rarity_score", "rarity_tier", "sector_id", "visual_seed", "is_famous",
    "raw_json", "synced_at",
]


def row_of(p, synced_at):
    return (
        p["name"], p["name"], p.get("host_name"), p.get("ra"), p.get("dec"),
        p.get("distance_pc"), p.get("distance_ly"), p.get("radius_earth"),
        p.get("mass_earth"), p.get("orbital_period_days"), p.get("eq_temp_k"),
        p.get("discovery_year"), p.get("discovery_method"),
        p.get("discovery_facility"), p.get("system_star_count"),
        p.get("system_planet_count"), p.get("host_teff_k"),
        p.get("host_radius_solar"), p.get("host_mass_solar"),
        p.get("rarity_score"), p.get("rarity_tier", "common"),
        p.get("sector_id", 1), p.get("visual_seed", 0),
        bool(p.get("is_famous", False)),
        json.dumps(p, ensure_ascii=False), synced_at,
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="DB 접속 없이 건수만 출력")
    ap.add_argument("--limit", type=int, default=None)
    args = ap.parse_args()

    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    planets = data["planets"][: args.limit] if args.limit else data["planets"]
    synced_at = data.get("synced_at")
    print(f"catalog: {len(planets)} planets (synced_at={synced_at})")

    if args.dry_run:
        tiers = {}
        for p in planets:
            tiers[p.get("rarity_tier", "common")] = tiers.get(p.get("rarity_tier", "common"), 0) + 1
        print("rarity tiers:", tiers)
        print("dry-run: DB에 쓰지 않았습니다.")
        return

    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        sys.exit("DATABASE_URL 환경변수가 필요합니다. (값은 채팅/코드에 넣지 마세요)")

    try:
        import psycopg
    except ImportError:
        sys.exit('psycopg가 필요합니다: pip install "psycopg[binary]"')

    placeholders = ", ".join(["%s"] * len(COLUMNS))
    updates = ", ".join(
        f"{c} = EXCLUDED.{c}" for c in COLUMNS if c not in ("source_id",)
    )
    query = f"""
        INSERT INTO celestial_bodies ({", ".join(COLUMNS)})
        VALUES ({placeholders})
        ON CONFLICT (source, source_id) DO UPDATE SET {updates}, updated_at = now()
    """

    rows = [row_of(p, synced_at) for p in planets]
    with psycopg.connect(database_url) as conn:
        with conn.cursor() as cur:
            for i in range(0, len(rows), 500):
                cur.executemany(query, rows[i:i + 500])
                print(f"  upserted {min(i + 500, len(rows))}/{len(rows)}")
            cur.execute("SELECT count(*) FROM celestial_bodies")
            total = cur.fetchone()[0]
        conn.commit()
    print(f"done. celestial_bodies total = {total}")


if __name__ == "__main__":
    main()

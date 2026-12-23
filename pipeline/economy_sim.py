#!/usr/bin/env python3
"""
FIRST LIGHT 경제 시뮬레이션 (경제 수술 2차, 2026-12-23)

목적: 수술 전/후 파라미터로 페르소나별 30/60/90일 잔액 추이와
      인플레이션 지표(순잉여/수입), 일회성 카탈로그 소진 시점을 추정한다.

방식: 몬테카를로가 아닌 기댓값(EV) 기반 결정적 시뮬레이션.
      실제 서버 수치(api/worker.js)를 그대로 옮긴 BEFORE/AFTER 파라미터를 쓴다.
      행동 가정은 아래 PERSONAS에 명시하며, 결과는 가정에 민감하다는 점을
      docs/ECONOMY.md에 함께 기록한다.

실행: python3 pipeline/economy_sim.py
"""

# ── 신호 등급 분포 (api/worker.js SIGNAL_GRADE_WEIGHTS_*) ──────────────
W_BASE = [31, 25, 18, 12, 7.5, 4, 1.5, 0.6, 0.25, 0.15]   # 기본 망원경
W_TOP = [16, 19, 19, 15, 11, 9.2, 6, 3, 1.2, 0.6]        # 최고 망원경
W_MID = [(a + b) / 2 for a, b in zip(W_BASE, W_TOP)]      # 중간 (grade_bias 3)


def ev(weights, fn):
    total = sum(weights)
    return sum(w * fn(g + 1) for g, w in enumerate(weights)) / total


# ── 파라미터 세트 ────────────────────────────────────────────────────────
BEFORE = dict(
    name="수술 전",
    disc_credits=lambda g: 10 * g + 5 * g * g,          # discoveryCreditReward
    disc_shards=lambda g: 20 + 10 * g,                  # discoveryShardReward
    draw_credits=119.0, draw_shards=15.3,               # EVENT_TABLE 기댓값
    ticket_cap_disc=999, ticket_cap_arr=999,            # 캡 없음
    outpost_per_hour=[0, 6, 16, 38, 90, 210],           # 크레딧/시간
    outpost_shards_h=[0, 1, 3, 7, 16, 38],
    upkeep_day=[0, 0, 0, 0, 0, 0],                      # 유지비 없음
    upkeep_shards_day=[0, 0, 0, 0, 0, 0],
    enhance_base=150, enhance_growth=1.9, enhance_tier=0.6,
    pass_weekly=2700,                                   # 전 단계 도달 가정
)
AFTER = dict(
    name="수술 후",
    disc_credits=lambda g: 8 * g + 4 * g * g,
    disc_shards=lambda g: 15 + 8 * g,
    draw_credits=88.0, draw_shards=11.2,
    ticket_cap_disc=3, ticket_cap_arr=2,                # 일일 캡
    outpost_per_hour=[0, 3, 8, 18, 40, 80],
    outpost_shards_h=[0, 1, 2, 3, 6, 10],
    upkeep_day=[0, 0, 20, 60, 150, 450],                # 행성 수/등급 배율 별도
    upkeep_shards_day=[0, 0, 2, 5, 12, 25],
    enhance_base=180, enhance_growth=1.55, enhance_tier=0.5,
    pass_weekly=None,                                   # 단계 문턱 상향 → 페르소나별 계산
)

ENHANCE_RATES = [1, 0.95, 0.9, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.25]
OUTPOST_UPGRADE = [0, 300, 800, 2000, 5000, 12000]      # 단계 도달 비용 (크레딧)
OUTPOST_UPGRADE_SH = [0, 30, 90, 240, 600, 1500]
PASS_TIERS_AFTER = [(30, 150), (90, 250), (180, 400), (300, 700), (480, 1200)]


def enhance_expected_total(p, tier=1):
    """+0→+10 기대 총비용 (실패 시 재시도, 단계 유지)."""
    total = 0.0
    for lv in range(10):
        cost = p["enhance_base"] * (p["enhance_growth"] ** lv) * (1 + (tier - 1) * p["enhance_tier"])
        total += cost / ENHANCE_RATES[lv]
    return total


def upkeep_mult(outpost_count, avg_grade=3.5):
    """보유 전초기지 수(3개 초과분 +12%/개, 최대 ×2.5) × 등급 계수(0.8+0.1×등급)."""
    count_mult = min(2.5, 1 + 0.12 * max(0, outpost_count - 3))
    return count_mult * (0.8 + 0.1 * avg_grade)


def outpost_net_day(p, level, count, collects_per_day=2):
    """전초기지 1곳의 하루 순생산 (12시간 누적 상한, 수령 횟수 반영)."""
    hours = min(24, 12 * collects_per_day)
    gross = p["outpost_per_hour"][level] * hours
    gross_sh = p["outpost_shards_h"][level] * hours
    up = p["upkeep_day"][level] * upkeep_mult(count) * (hours / 24)
    up_sh = p["upkeep_shards_day"][level] * upkeep_mult(count) * (hours / 24)
    return max(0.0, gross - up), max(0.0, gross_sh - up_sh)


# ── 페르소나 행동 가정 (하루 평균) ───────────────────────────────────────
# discoveries: 에너지(상한12, 30분 재생)보다 세션 길이가 제약이라는 가정.
# wins: 동시 항행 3건 + 항행 시간 제약. win_credits 평균 334 (등급 혼합).
PERSONAS = {
    "캐주얼": dict(attendance=0.7, discoveries=3, launches=1.2, wins=0.8,
                   quest_rate=0.6, weights=W_BASE, collects=1,
                   outpost_plan=[(7, 1, 1), (21, 2, 2), (45, 3, 3)],   # (일차, 개수, 단계)
                   spend_rate=0.35),
    "활발한 유저": dict(attendance=1.0, discoveries=8, launches=3.5, wins=2.5,
                        quest_rate=1.0, weights=W_MID, collects=2,
                        outpost_plan=[(5, 1, 2), (14, 2, 3), (30, 3, 4), (50, 5, 5)],
                        spend_rate=0.5),
    "헤비 유저": dict(attendance=1.0, discoveries=16, launches=5.5, wins=4.0,
                      quest_rate=1.0, weights=W_TOP, collects=2,
                      outpost_plan=[(4, 2, 3), (12, 4, 4), (25, 7, 5), (45, 12, 5), (70, 20, 5)],
                      spend_rate=0.6),
}

# 일회성 진행 구매 큐 (크레딧): 망원경 중간 경로 + 로켓 등급 + 코스메틱 전체 + 시즌 한정 4종(수술 후)
PROGRESSION_QUEUE = [600, 800, 1500, 2500, 3500, 7000, 8000, 16000, 18000,
                     40000, 31000]  # 마지막은 코스메틱 12종 합계
SEASON_COSMETICS = 5000 + 7000 + 9000 + 14000


def daily_income(p, persona):
    w = persona["weights"]
    disc_cr = ev(w, p["disc_credits"]) * persona["discoveries"]
    disc_sh = ev(w, p["disc_shards"]) * persona["discoveries"]
    # 발견 축제 주간(4주 중 1주, ×1.5) 평균 반영
    disc_cr *= 1.125
    disc_sh *= 1.125
    tickets = (persona["attendance"]
               + min(persona["discoveries"], p["ticket_cap_disc"])
               + min(persona["launches"], p["ticket_cap_arr"])
               + persona["attendance"])  # 무료 추첨
    draw_cr = tickets * p["draw_credits"]
    draw_sh = tickets * p["draw_shards"]
    win_cr = persona["wins"] * 334
    win_sh = persona["wins"] * 50 + (persona["launches"] - persona["wins"]) * 35
    attend_cr = persona["attendance"] * 100
    quest_cr = persona["quest_rate"] * 400
    # 시즌패스: 주간 활동 점수 = 발견×10 + 선착×25 + 확보점수(선착당 평균 9)
    weekly_points = (persona["discoveries"] * 7 * 10 + persona["wins"] * 7 * 25
                     + persona["wins"] * 7 * 9)
    if p["pass_weekly"] is not None:
        pass_cr = p["pass_weekly"] / 7
    else:
        pass_cr = sum(v for pts, v in PASS_TIERS_AFTER if weekly_points >= pts) / 7
    total_cr = disc_cr + draw_cr + win_cr + attend_cr + quest_cr + pass_cr
    total_sh = disc_sh + draw_sh + win_sh + persona["attendance"] * 10
    return total_cr, total_sh, tickets


def simulate(p, persona, days=90):
    bal, bal_sh = 500.0, 0.0  # 가입 보상
    queue = list(PROGRESSION_QUEUE)
    if p is AFTER:
        queue = queue + [SEASON_COSMETICS]
    queue_idx = 0
    exhausted_day = None
    snapshots = {}
    outpost_spent = 0.0
    prev_plan = (0, 0)
    for day in range(1, days + 1):
        inc_cr, inc_sh, _ = daily_income(p, persona)
        # 전초기지 포트폴리오 (계획표대로 단계/개수 성장, 업그레이드 비용 차감)
        plan = (0, 0)
        for start, count, level in persona["outpost_plan"]:
            if day >= start:
                plan = (count, level)
        if plan != prev_plan:
            # 새로 늘어난 만큼 업그레이드 누적 비용을 차감 (단순화)
            old_count, old_level = prev_plan
            new_count, new_level = plan
            cost = (new_count * sum(OUTPOST_UPGRADE[1:new_level + 1])
                    - old_count * sum(OUTPOST_UPGRADE[1:old_level + 1]))
            if bal >= cost:  # 잔액이 모일 때까지 투자 연기 (마이너스 잔액 방지)
                bal -= max(0.0, cost)
                outpost_spent += max(0.0, cost)
                prev_plan = plan
            else:
                plan = prev_plan
        count, level = plan
        if count:
            net_cr, net_sh = outpost_net_day(p, level, count, persona["collects"])
            inc_cr += net_cr * count
            inc_sh += net_sh * count
        bal += inc_cr
        bal_sh += inc_sh
        # 진행 구매: 살 수 있으면 산다
        while queue_idx < len(queue) and bal >= queue[queue_idx]:
            bal -= queue[queue_idx]
            queue_idx += 1
            if queue_idx == len(queue):
                exhausted_day = day
        # 지속 싱크: 잉여의 일정 비율을 강화/텔레포트/거래에 쓴다고 가정
        sink = max(0.0, bal - 2000) * persona["spend_rate"] * 0.1
        bal -= sink
        if day in (7, 14, 30, 60, 90):
            snapshots[day] = (round(bal), round(bal_sh), round(inc_cr))
    return snapshots, exhausted_day, round(outpost_spent)


def main():
    print("=== 발견 보상 기댓값 (1회) ===")
    for label, w in [("기본 망원경", W_BASE), ("중간", W_MID), ("최고", W_TOP)]:
        print(f"{label}: 수술 전 크레딧 {ev(w, BEFORE['disc_credits']):.0f} · 조각 {ev(w, BEFORE['disc_shards']):.0f}"
              f" → 수술 후 크레딧 {ev(w, AFTER['disc_credits']):.0f} · 조각 {ev(w, AFTER['disc_shards']):.0f}")

    print("\n=== 전초기지 하루 순생산 (크레딧, 하루 2회 수령) ===")
    for count, level in [(1, 3), (3, 5), (5, 5), (10, 5), (20, 5)]:
        b, _ = outpost_net_day(BEFORE, level, count)
        a, _ = outpost_net_day(AFTER, level, count)
        print(f"L{level} × {count}곳: 곳당 수술 전 {b:,.0f} → 수술 후 {a:,.0f} (합계 {a*count:,.0f}/일)")

    print("\n=== 강화 +0→+10 기대 총비용 (크레딧) ===")
    for tier in (1, 3, 6):
        print(f"T{tier}: 수술 전 {enhance_expected_total(BEFORE, tier):,.0f}"
              f" → 수술 후 {enhance_expected_total(AFTER, tier):,.0f}")

    for p in (BEFORE, AFTER):
        print(f"\n=== {p['name']} 페르소나 시뮬레이션 ===")
        for name, persona in PERSONAS.items():
            inc_cr, inc_sh, tickets = daily_income(p, persona)
            snaps, exhausted, op_spent = simulate(p, persona)
            print(f"[{name}] 기본 수입 {inc_cr:,.0f}크레딧/일 · 조각 {inc_sh:.0f}/일 · 티켓 {tickets:.1f}장/일")
            for day, (bal, bal_sh, inc) in snaps.items():
                print(f"  {day:>2}일차 잔액 {bal:>8,}크레딧 · 조각 {bal_sh:>7,} (그날 수입 {inc:,})")
            print(f"  일회성 카탈로그 소진: {exhausted if exhausted else '90일 내 미소진'}"
                  f" · 전초기지 투자 누적 {op_spent:,}")


if __name__ == "__main__":
    main()

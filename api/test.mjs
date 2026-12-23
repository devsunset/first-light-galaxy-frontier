// 핵심 로직 단위 테스트: node api/test.mjs
import assert from 'node:assert';
import {
  durationHours, softCapHours, windowHours, propellantCost, routeFactor,
  decideArrivals, rewardFor, hashPassword, verifyPassword, signJwt, verifyJwt,
  chartCoords, CHART_RANGE_DEG, CHART_MIN_SEP_DEG,
  encodeCursor, decodeCursor, parsePageParams, parseMissionStatusParam,
  ROCKET_CRAFT_COSTS, craftCost, canCraft,
  EVENT_TABLE, EVENT_PITY_EPIC, EVENT_PITY_LEGENDARY,
  eventGradeOdds, pickEvent, drawsUntilGuarantee,
  variantCraftCost, propellantCostFor, eventRocketChance, pickEventVariant,
  generateTheoreticalBody, sectorSignalPlan, sectorUnlockRequirement, validateNickname,
  signalGrade, discoveryShardReward, telescopeSignalCount, distanceBand, tempBand, TELEPORT_PRICE, captureSuccessRate, regeneratedEnergy, ENERGY_MAX,
  signalGradeWeights, rollSignalGrade, pickSignalsByGrade, generateTempPassword,
  discoveryCreditReward, trainingBoostDurationSec, TRAINING_BOOST_MAX_SEC,
  planetScore, DAILY_QUESTS, dailyQuestDef, dailyQuestState, collectionOut,
  ACHIEVEMENTS, achievementDef, achievementState, OUTPOST_LEVELS, OUTPOST_THEMES,
  outpostAccrued, attendanceReward, seasonInfo, sanitizeSettings, parseEffectValue, equipmentBonuses,
  blueprintDiscount, discountedCost, collectibleBonusPct, consumableEffect,
} from './worker.js';
import { readFileSync } from 'node:fs';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const approx = (a, b, eps = 0.15) => Math.abs(a - b) <= eps;

// 항행 시간: 설계 예시값 (REVIEW-30)
check('Proxima Cen b 4.24ly ≈ 3.8h', () => assert.ok(approx(durationHours(4.24, 1), 3.8)));
check('TRAPPIST-1 e 40.5ly ≈ 14.8h', () => assert.ok(approx(durationHours(40.5, 1), 14.8)));
check('K2-18 b 124ly ≈ 29h', () => assert.ok(approx(durationHours(124, 1), 29, 0.6)));
check('Kepler-186 f 580ly ≈ 3.0일', () => assert.ok(approx(durationHours(580, 1) / 24, 3.0, 0.15)));
check('소프트캡 7일 미만 + 단조 증가', () => {
  assert.ok(durationHours(100000, 1) < 168);
  assert.ok(durationHours(5000, 1) > durationHours(580, 1));
  assert.ok(durationHours(580, 1) > durationHours(124, 1));
});
check('빠른 로켓이 늦은 출발을 역전 가능', () => {
  // 1등급 먼저 출발(14.8h) vs 2시간 뒤 6등급(경주 배율 1.52) 출발
  const slow = durationHours(40.5, 1.0);
  const fast = 2 + durationHours(40.5, 1.52);
  assert.ok(fast < slow, `${fast} < ${slow}`);
});
check('softCapHours(0)=0', () => assert.equal(softCapHours(0), 0));

// 윈도우/비용
check('발견자 윈도우', () => {
  assert.equal(windowHours('common'), 2);
  assert.equal(windowHours('legendary'), 24);
});
check('추진제 비용', () => {
  assert.equal(propellantCost('common'), 100);
  assert.equal(propellantCost('legendary'), 800);
});

// 항로 배율: 결정적이고 범위 안
check('항로 배율 결정성/범위', () => {
  assert.equal(routeFactor('safe', 'x'), 1);
  assert.equal(routeFactor('gravity', 'seed1'), routeFactor('gravity', 'seed1'));
  for (let i = 0; i < 200; i++) {
    assert.ok([1.03, 1.06].includes(routeFactor('gravity', 's' + i)));
    assert.ok([0.96, 1.10].includes(routeFactor('solar', 's' + i)));
  }
});

// 도착 판정
const M = (id, etaMin, durSec = 36000) => ({
  id, eta_at: new Date(Date.UTC(2026, 0, 1) + etaMin * 60000).toISOString(),
  launched_at: new Date(Date.UTC(2026, 0, 1)).toISOString(), duration_seconds: durSec,
});
check('가장 이른 ETA 승리', () => {
  const plan = decideArrivals([M('b', 120), M('a', 60), M('c', 180)], null);
  assert.deepEqual(plan.map(p => [p.id, p.rank, p.won]),
    [['a', 1, true], ['b', 2, false], ['c', 3, false]]);
});
check('이미 소유자 있으면 전원 패배', () => {
  const plan = decideArrivals([M('a', 60)], 'owner-1');
  assert.equal(plan[0].won, false);
});
check('이전 도착자가 있으면 승리 불가 + 순위 이어짐', () => {
  const plan = decideArrivals([M('a', 60)], null, 2);
  assert.deepEqual([plan[0].rank, plan[0].won], [3, false]);
});
check('사진 판정 (차이 1% 이내)', () => {
  // 승자 항행 36000초, 2위 도착 5분(300초) 뒤 = 0.83%
  const plan = decideArrivals([M('a', 600), M('b', 605)], null);
  assert.equal(plan[1].photoFinish, true);
  const plan2 = decideArrivals([M('a', 600), M('b', 700)], null);
  assert.equal(plan2[1].photoFinish, false);
});

// 보상
check('승자 보상', () => {
  const r = rewardFor({ rank: 1, rarityTier: 'legendary', isDiscoverer: false, photoFinish: false, propellantCost: 800 });
  assert.equal(r.credits, 3000);
});
check('패배 환급률: 2위 70%, 4위 50%, 발견자 100%', () => {
  assert.equal(rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 }).propellant, 70);
  assert.equal(rewardFor({ rank: 4, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 }).propellant, 50);
  assert.equal(rewardFor({ rank: 4, rarityTier: 'common', isDiscoverer: true, photoFinish: false, propellantCost: 100 }).propellant, 100);
});
check('사진 판정 추가 보상', () => {
  const base = rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 });
  const photo = rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: true, propellantCost: 100 });
  assert.equal(photo.data_shards - base.data_shards, 60);
});

// 암호
const hash = await hashPassword('correct horse battery', 1000);
check('PBKDF2 해시/검증', async () => {});
assert.ok(await verifyPassword('correct horse battery', hash));
assert.ok(!(await verifyPassword('wrong password', hash)));
passed++; console.log('ok - PBKDF2 검증 결과');

const token = await signJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 60 }, 'test-secret');
assert.equal((await verifyJwt(token, 'test-secret')).sub, 'u1');
assert.equal(await verifyJwt(token, 'other-secret'), null);
assert.equal(await verifyJwt(token + 'x', 'test-secret'), null);
const expired = await signJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 10 }, 'test-secret');
assert.equal(await verifyJwt(expired, 'test-secret'), null);
passed++; console.log('ok - JWT 서명/검증/만료');

// 키셋 커서 인코딩/디코딩
check('커서 왕복 (마이크로초 보존, 불투명 base64url)', () => {
  const cursor = { ts: '2026-12-23T05:00:00.123456Z', id: '123e4567-e89b-12d3-a456-426614174000' };
  const encoded = encodeCursor(cursor);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.ok(!encoded.includes(cursor.id));
  assert.deepEqual(decodeCursor(encoded), cursor);
});
check('잘못된 커서는 null', () => {
  assert.equal(decodeCursor('!!!not-base64!!!'), null);
  assert.equal(decodeCursor(encodeCursor({ ts: 'not-a-date', id: '123e4567-e89b-12d3-a456-426614174000' })), null);
  assert.equal(decodeCursor(encodeCursor({ ts: '2026-12-23T05:00:00Z', id: 'not-a-uuid' })), null);
  assert.equal(decodeCursor(btoa(JSON.stringify({ ts: '2026-12-23T05:00:00Z' }))), null);
  assert.equal(decodeCursor(''), null);
});

// 페이지네이션 파라미터
const throws400 = fn => assert.throws(fn, e => e.status === 400);
check('limit 기본 20 / 상한 50 clamp', () => {
  assert.equal(parsePageParams(new URLSearchParams('')).limit, 20);
  assert.equal(parsePageParams(new URLSearchParams('limit=5')).limit, 5);
  assert.equal(parsePageParams(new URLSearchParams('limit=999')).limit, 50);
  assert.equal(parsePageParams(new URLSearchParams(''), { defaultLimit: 50 }).limit, 50);
});
check('limit 비정상 값 400', () => {
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'limit=']) {
    throws400(() => parsePageParams(new URLSearchParams(q)));
  }
});
check('cursor 파라미터 검증', () => {
  assert.equal(parsePageParams(new URLSearchParams('')).cursor, null);
  throws400(() => parsePageParams(new URLSearchParams('cursor=garbage!!')));
  const encoded = encodeCursor({ ts: '2026-12-23T05:00:00.000001Z', id: '123e4567-e89b-12d3-a456-426614174000' });
  assert.equal(parsePageParams(new URLSearchParams(`cursor=${encoded}`)).cursor.id,
    '123e4567-e89b-12d3-a456-426614174000');
});
check('status 열거 검증', () => {
  assert.equal(parseMissionStatusParam(new URLSearchParams('')), null);
  assert.deepEqual(parseMissionStatusParam(new URLSearchParams('status=enroute')), ['enroute']);
  assert.deepEqual(
    parseMissionStatusParam(new URLSearchParams('status=arrived_won,arrived_lost')),
    ['arrived_won', 'arrived_lost']);
  throws400(() => parseMissionStatusParam(new URLSearchParams('status=flying')));
  throws400(() => parseMissionStatusParam(new URLSearchParams('status=enroute,bogus')));
});

// 차트 좌표: 결정성 + 범위 + 최소 이격
check('차트 좌표 결정성 (같은 seed = 같은 좌표, 게스트 seed 포함)', () => {
  const a = chartCoords('scan-uuid-1', 3);
  assert.deepEqual(a, chartCoords('scan-uuid-1', 3));
  assert.deepEqual(chartCoords('guest:2026-12-23', 3), chartCoords('guest:2026-12-23', 3));
  assert.notDeepEqual(a, chartCoords('scan-uuid-2', 3));
  assert.deepEqual(chartCoords('x', 0), []);
  assert.equal(chartCoords('x', 1).length, 1);
});
check('차트 좌표 범위 + 최소 이격 (500개 seed 스윕)', () => {
  for (let s = 0; s < 500; s++) {
    const pts = chartCoords(`seed-${s}`, 3);
    for (const p of pts) {
      assert.ok(Math.abs(p.chart_x) <= CHART_RANGE_DEG, `x 범위 ${p.chart_x}`);
      assert.ok(Math.abs(p.chart_y) <= CHART_RANGE_DEG, `y 범위 ${p.chart_y}`);
    }
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const d = Math.hypot(pts[i].chart_x - pts[j].chart_x, pts[i].chart_y - pts[j].chart_y);
        assert.ok(d >= CHART_MIN_SEP_DEG, `seed-${s} 이격 ${d} < ${CHART_MIN_SEP_DEG}`);
      }
    }
  }
});

// 로켓 제작 비용/조건
check('제작 비용: 1~6등급 전부 정의, 등급 오를수록 비싸짐', () => {
  for (let tier = 1; tier <= 6; tier++) {
    const c = craftCost(tier);
    assert.ok(c && c.credits > 0 && c.data_shards > 0, `tier ${tier}`);
    if (tier > 1) {
      assert.ok(c.credits > craftCost(tier - 1).credits);
      assert.ok(c.data_shards > craftCost(tier - 1).data_shards);
    }
  }
  assert.equal(craftCost(0), null);
  assert.equal(craftCost(7), null);
  assert.equal(Object.keys(ROCKET_CRAFT_COSTS).length, 6);
});
check('2등급은 신규 유저 며칠 내 도달 가능 (가입500+출석1일=600, 발견2회=60조각)', () => {
  const c = craftCost(2);
  assert.ok(c.credits <= 500 + 100, '가입 보상 + 출석 1일 이내');
  assert.ok(c.data_shards <= 30 * 2, '발견 2회 이내');
  const r = canCraft({ tier: 2, ownedTiers: [1], wallet: { credits: 600, data_shards: 60 } });
  assert.equal(r.ok, true);
});
check('canCraft: 잔액 부족 시 부족분 계산', () => {
  const r = canCraft({ tier: 2, ownedTiers: [1], wallet: { credits: 500, data_shards: 30 } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, { credits: 100, data_shards: 30 });
  assert.equal(r.needsTier, null);
});
check('canCraft: 직전 등급 미보유 시 건너뛰기 불가', () => {
  const r = canCraft({ tier: 4, ownedTiers: [1, 2], wallet: { credits: 99999, data_shards: 99999 } });
  assert.equal(r.ok, false);
  assert.equal(r.needsTier, 3);
  // 같은 등급 추가 제작(함대 확장)은 허용
  assert.equal(canCraft({ tier: 2, ownedTiers: [1, 2], wallet: { credits: 600, data_shards: 60 } }).ok, true);
  // 1등급은 전제 없음
  assert.equal(canCraft({ tier: 1, ownedTiers: [], wallet: { credits: 400, data_shards: 20 } }).ok, true);
});
check('등급별 ETA 차이: 같은 행성, 등급 오를수록 빠름 (경주 배율 1.00~1.52)', () => {
  const factors = [1.00, 1.10, 1.19, 1.29, 1.40, 1.52];
  const hours = factors.map(f => durationHours(40.5, f)); // TRAPPIST-1 e
  for (let i = 1; i < hours.length; i++) assert.ok(hours[i] < hours[i - 1]);
  // 6등급은 1등급보다 4시간 이상 빠름 (14.8h → 약 10.2h)
  assert.ok(hours[0] - hours[5] > 4, `${hours[0]} vs ${hours[5]}`);
  // 가까운 행성에서도 순서 유지
  const near = factors.map(f => durationHours(4.24, f));
  for (let i = 1; i < near.length; i++) assert.ok(near[i] < near[i - 1]);
});

// 심우주 이벤트: 확률표/천장
check('이벤트 확률 합 100% + 등급별 55/30/12/3', () => {
  const total = EVENT_TABLE.reduce((s, e) => s + e.probability, 0);
  assert.equal(total, 100);
  assert.deepEqual(eventGradeOdds(), { common: 55, rare: 30, epic: 12, legendary: 3 });
  assert.ok(EVENT_TABLE.length >= 3);
  for (const grade of ['common', 'rare', 'epic', 'legendary']) {
    assert.ok(EVENT_TABLE.some(e => e.grade === grade), grade);
  }
  // 모든 이벤트에 보상이 있다 (빈손 없음)
  for (const e of EVENT_TABLE) {
    const r = e.reward;
    const sum = (r.credits || 0) + (r.data_shards || 0) + (r.propellant || 0)
      + Object.values(r.items || {}).reduce((s, q) => s + q, 0);
    assert.ok(sum > 0, e.id);
  }
});
check('pickEvent: roll 경계값이 확률 구간과 일치', () => {
  assert.equal(pickEvent(0).event.id, 'meteor_shower');          // [0, .30)
  assert.equal(pickEvent(0.2999).event.id, 'meteor_shower');
  assert.equal(pickEvent(0.30).event.id, 'signal_amplify');      // [.30, .55)
  assert.equal(pickEvent(0.55).event.id, 'supply_capsule');      // [.55, .73)
  assert.equal(pickEvent(0.85).event.id, 'derelict_probe');      // [.85, .93)
  assert.equal(pickEvent(0.97).event.id, 'nova_burst');          // [.97, .99)
  assert.equal(pickEvent(0.999).event.id, 'first_light_echo');   // [.99, 1)
  assert.equal(pickEvent(0.5).pityGuaranteed, false);
});
check('pickEvent 분포: 10만 회 시뮬레이션이 등급 확률에 수렴', () => {
  let seed = 123456789;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const counts = { common: 0, rare: 0, epic: 0, legendary: 0 };
  const N = 100000;
  for (let i = 0; i < N; i++) counts[pickEvent(rng()).event.grade]++;
  for (const [grade, pct] of Object.entries(eventGradeOdds())) {
    const observed = counts[grade] / N * 100;
    assert.ok(Math.abs(observed - pct) < 1, `${grade}: ${observed}% vs ${pct}%`);
  }
});
check('천장: 에픽 14회 실패 후 15회째 에픽 이상 확정', () => {
  for (let i = 0; i < 200; i++) {
    const { event, pityGuaranteed } = pickEvent(i / 200, EVENT_PITY_EPIC - 1, 0);
    assert.ok(['epic', 'legendary'].includes(event.grade), event.id);
    assert.equal(pityGuaranteed, true);
  }
  // 13회 실패까지는 확정 아님
  assert.equal(pickEvent(0, EVENT_PITY_EPIC - 2, 0).pityGuaranteed, false);
});
check('천장: 전설 39회 실패 후 40회째 전설 확정 (에픽 천장보다 우선)', () => {
  for (let i = 0; i < 200; i++) {
    const { event, pityGuaranteed } = pickEvent(i / 200, EVENT_PITY_EPIC - 1, EVENT_PITY_LEGENDARY - 1);
    assert.equal(event.grade, 'legendary');
    assert.equal(pityGuaranteed, true);
  }
});
check('천장 풀 안에서도 기존 확률 비율 유지 (에픽 12 : 전설 3)', () => {
  // 에픽 확정 풀 총합 15: derelict 8/15, blueprint 4/15, nova 2/15, echo 1/15
  assert.equal(pickEvent(0, 14, 0).event.id, 'derelict_probe');
  assert.equal(pickEvent(8 / 15, 14, 0).event.id, 'drive_blueprint');
  assert.equal(pickEvent(12 / 15, 14, 0).event.id, 'nova_burst');
  assert.equal(pickEvent(14 / 15, 14, 0).event.id, 'first_light_echo');
  // 전설 확정 풀: nova 2/3, echo 1/3
  assert.equal(pickEvent(0.5, 0, 39).event.id, 'nova_burst');
  assert.equal(pickEvent(0.9, 0, 39).event.id, 'first_light_echo');
});
check('drawsUntilGuarantee', () => {
  assert.deepEqual(drawsUntilGuarantee(0, 0), { epic: 15, legendary: 40 });
  assert.deepEqual(drawsUntilGuarantee(14, 39), { epic: 1, legendary: 1 });
  assert.deepEqual(drawsUntilGuarantee(3, 10), { epic: 12, legendary: 30 });
});

// 카탈로그: 로켓 변형 100종 + 아이템 100종 (pipeline/gen_catalog.py 산출물)
const catalog = JSON.parse(readFileSync(new URL('../web/data/catalog.json', import.meta.url)));
check('카탈로그 개수: 로켓 100 / 아이템 101(텔레포트 포함), id·이름 중복 없음', () => {
  assert.equal(catalog.rockets.length, 100);
  assert.equal(catalog.items.length, 101); // 100종 + 텔레포트 코어
  assert.equal(new Set(catalog.rockets.map(r => r.id)).size, 100);
  assert.equal(new Set(catalog.rockets.map(r => r.name_ko)).size, 100);
  assert.equal(new Set(catalog.items.map(i => i.id)).size, 101);
  assert.equal(new Set(catalog.items.map(i => i.name_ko)).size, 101);
  // 기존 아이템 6종 포함
  for (const id of ['part_box', 'part_box_rare', 'arrival_stamp',
                    'priority_offer', 'blueprint_drive', 'nova_core', 'teleport_core']) {
    assert.ok(catalog.items.some(i => i.id === id), id);
  }
});
check('로켓 등급 분포 24/22/20/16/12/6, 희귀도 40/37/17/6', () => {
  const byTier = {}, byRarity = {};
  for (const r of catalog.rockets) {
    byTier[r.tier] = (byTier[r.tier] || 0) + 1;
    byRarity[r.rarity] = (byRarity[r.rarity] || 0) + 1;
  }
  assert.deepEqual(byTier, { 1: 24, 2: 22, 3: 20, 4: 16, 5: 12, 6: 6 });
  assert.deepEqual(byRarity, { common: 40, rare: 37, epic: 17, legendary: 6 });
});
check('로켓 배율: 등급 역전 없음 + 캡 1.52 + 하한 1.00', () => {
  for (let tier = 1; tier < 6; tier++) {
    const curMax = Math.max(...catalog.rockets.filter(r => r.tier === tier)
      .map(r => r.race_speed_factor));
    const nxtMin = Math.min(...catalog.rockets.filter(r => r.tier === tier + 1)
      .map(r => r.race_speed_factor));
    assert.ok(curMax < nxtMin, `tier ${tier}: ${curMax} < ${nxtMin}`);
  }
  for (const r of catalog.rockets) {
    assert.ok(r.race_speed_factor >= 1.00 && r.race_speed_factor <= 1.52, r.id);
    assert.ok(r.propellant_factor >= 0.85 && r.propellant_factor <= 1.18, r.id);
    assert.ok(r.craft_credits > 0 && r.craft_shards > 0, r.id);
  }
});
check('획득 경로: 전설은 이벤트 전용, 나머지는 제작 가능', () => {
  for (const r of catalog.rockets) {
    if (r.rarity === 'legendary') {
      assert.equal(r.obtain, 'event', r.id);
      assert.equal(variantCraftCost(r), null, r.id);
    } else {
      assert.ok(['craft', 'craft_event'].includes(r.obtain), r.id);
      assert.ok(variantCraftCost(r).credits > 0, r.id);
    }
  }
  assert.equal(variantCraftCost(null), null);
});
check('아이템 카테고리 분포: 부품 52 + 재료 16 + 소모품 12 + 설계도/수집품 8씩 + 상자 4', () => {
  const byCat = {};
  for (const i of catalog.items) byCat[i.category] = (byCat[i.category] || 0) + 1;
  assert.deepEqual(byCat, {
    lens: 10, sensor: 10, filter: 8, mount: 8, analyzer: 8, antenna: 8,
    material: 16, consumable: 13, blueprint: 8, collectible: 8, box: 4, // 소모품 +텔레포트 코어
  });
  for (const i of catalog.items) {
    assert.ok(i.effect_ko && i.effect_en && i.obtain, i.id);
    if (i.rarity === 'legendary' && i.id !== 'teleport_core') assert.equal(i.obtain, 'event', i.id);
  }
});
check('propellantCostFor: 효율 배율 반영 + 최소값', () => {
  assert.equal(propellantCostFor('common', 1), 100);
  assert.equal(propellantCostFor('common', 0.85), 85);
  assert.equal(propellantCostFor('legendary', 1.18), 944);
  assert.equal(propellantCostFor('common', 0.01), 50); // 배율 하한 0.5 clamp
});
check('이벤트 보너스 로켓: 확률 + 풀 선택 결정성', () => {
  assert.equal(eventRocketChance('common'), 0);
  assert.equal(eventRocketChance('rare'), 0);
  assert.equal(eventRocketChance('epic'), 0.10);
  assert.equal(eventRocketChance('legendary'), 0.50);
  const a = pickEventVariant(catalog.rockets, 'event-rocket:42');
  assert.deepEqual(a, pickEventVariant(catalog.rockets, 'event-rocket:42'));
  assert.ok(['event', 'craft_event'].includes(a.obtain));
  assert.equal(pickEventVariant([], 'x'), null);
});


// ── 무한 탐사: 이론상 천체 절차 생성 ──
check('섹터 신호 계획: 1~3 혼합, 4+ 심우주 전부 이론', () => {
  assert.deepEqual(sectorSignalPlan(1), { sector: 1, signalCount: 5, theoreticalCount: 1, observedCount: 4 });
  assert.deepEqual(sectorSignalPlan(3), { sector: 3, signalCount: 7, theoreticalCount: 3, observedCount: 4 });
  const deep = sectorSignalPlan(9);
  assert.equal(deep.observedCount, 0);
  assert.equal(deep.theoreticalCount, deep.signalCount);
});
check('섹터 해금: 발견 3회마다 한 섹터씩', () => {
  assert.equal(sectorUnlockRequirement(1), 0);
  assert.equal(sectorUnlockRequirement(2), 3);
  assert.equal(sectorUnlockRequirement(4), 9);
  assert.ok(sectorUnlockRequirement(50) > sectorUnlockRequirement(49));
});
check('이론 천체 결정성: 같은 시드 = 같은 천체, 다른 시드 = 다른 천체', () => {
  const a = generateTheoreticalBody('seed-abc', 4);
  assert.deepEqual(a, generateTheoreticalBody('seed-abc', 4));
  assert.notEqual(a.name, generateTheoreticalBody('seed-xyz', 4).name);
  assert.equal(a.origin, 'theoretical');
  assert.equal(a.discovery_year, null);
  assert.match(a.name, /^FL-[0-9A-Z]{5} [bcde]$/);
});
check('이론 천체 분포 타당성 (섹터 4, 4000개)', () => {
  const bodies = Array.from({ length: 4000 }, (_, i) => generateTheoreticalBody('dist-' + i, 4));
  const tiers = {};
  for (const b of bodies) {
    tiers[b.rarity_tier] = (tiers[b.rarity_tier] || 0) + 1;
    assert.ok(b.distance_ly >= 8000 && b.distance_ly <= 24000, b.distance_ly);
    assert.ok(b.radius_earth >= 0.5 && b.radius_earth <= 22);
    assert.ok(b.mass_earth >= 0.1 && b.mass_earth <= 4000);
    assert.ok(b.eq_temp_k >= 40 && b.eq_temp_k <= 2500);
    assert.ok(b.orbital_period_days >= 1 && b.orbital_period_days <= 1500);
    assert.ok(b.ra >= 0 && b.ra < 360 && b.dec >= -90 && b.dec <= 90);
    // 질량-반지름 상관: 큰 행성이 대체로 무겁다
    if (b.radius_earth > 8) assert.ok(b.mass_earth > 20, `${b.radius_earth}R ${b.mass_earth}M`);
    if (b.radius_earth < 1.2) assert.ok(b.mass_earth < 5, `${b.radius_earth}R ${b.mass_earth}M`);
  }
  assert.ok((tiers.legendary || 0) / 4000 < 0.05, JSON.stringify(tiers));
  assert.ok(((tiers.epic || 0) + (tiers.legendary || 0)) / 4000 < 0.30, JSON.stringify(tiers));
  const median = [...bodies].sort((a, b) => a.radius_earth - b.radius_earth)[2000].radius_earth;
  assert.ok(median > 1.5 && median < 4.5, '반지름 중앙값 ' + median);
  const mHosts = bodies.filter(b => b.host_spectral_type === 'M').length / 4000;
  assert.ok(mHosts > 0.45 && mHosts < 0.65, 'M형 비율 ' + mHosts);
});
check('심우주 거리 캡: 섹터가 깊어져도 은하 규모 이내', () => {
  for (let i = 0; i < 200; i++) {
    const b = generateTheoreticalBody('deep-' + i, 30);
    assert.ok(b.distance_ly <= 120000 && b.distance_ly >= 60000, b.distance_ly);
  }
});
check('별칭 검증: 길이/금칙어/링크/삭제', () => {
  assert.deepEqual(validateNickname('  푸른   고향 '), { ok: true, nickname: '푸른 고향' });
  assert.deepEqual(validateNickname(''), { ok: true, nickname: null });
  assert.deepEqual(validateNickname(null), { ok: true, nickname: null });
  assert.equal(validateNickname('가'.repeat(25)).ok, false);
  assert.equal(validateNickname('운영자').ok, false);
  assert.equal(validateNickname('<script>').ok, false);
  assert.equal(validateNickname('www.example.com').ok, false);
});

check('신호 등급 1~10 구간 + 보상 비례', () => {
  assert.equal(signalGrade(0), 1);
  assert.equal(signalGrade(14.9), 1);
  assert.equal(signalGrade(25), 3);
  assert.equal(signalGrade(45), 6);
  assert.equal(signalGrade(55), 8);
  assert.equal(signalGrade(83), 10);
  assert.equal(signalGrade(null), 1);
  assert.equal(discoveryShardReward(1), 30);
  assert.equal(discoveryShardReward(10), 120);
});

check('신호 등급 발생 확률: 고등급 희소, 망원경 높을수록 상승', () => {
  const sum = w => w.reduce((a, b) => a + b, 0);
  const base = signalGradeWeights(1, 1), top = signalGradeWeights(5, 1);
  assert.ok(Math.abs(sum(base) - 1) < 1e-9 && Math.abs(sum(top) - 1) < 1e-9);
  const g7 = w => w.slice(6).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(g7(base) - 0.025) < 0.001, `기본 G7+ ${g7(base)}`); // 2.5%
  assert.ok(Math.abs(base[9] - 0.0015) < 0.0002, `기본 G10 ${base[9]}`); // 0.15%
  assert.ok(Math.abs(g7(top) - 0.108) < 0.002, `최고 G7+ ${g7(top)}`); // 10.8%
  assert.ok(Math.abs(top[9] - 0.006) < 0.0005, `최고 G10 ${top[9]}`); // 0.6%
  // 중간 망원경은 단조 증가, 깊은 섹터는 G7+ 보너스 (최대 ×1.5)
  assert.ok(g7(signalGradeWeights(3, 1)) > g7(base));
  assert.ok(g7(signalGradeWeights(3, 1)) < g7(top));
  assert.ok(g7(signalGradeWeights(1, 8)) > g7(base));
  assert.ok(g7(signalGradeWeights(1, 99)) <= g7(base) * 1.5 + 0.01);
  // 결정적 난수로 분포 수렴 확인 (기본 망원경 G7+ ≈ 2.5%)
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let hi = 0; const N = 40000;
  for (let i = 0; i < N; i++) if (rollSignalGrade(1, 1, rand) >= 7) hi++;
  assert.ok(Math.abs(hi / N - 0.025) < 0.006, `실측 G7+ ${hi / N}`);
});

check('신호 선택: 등급 가중치대로 뽑고 없으면 하위 등급으로', () => {
  // 등급별 후보가 충분한 풀 (점수: G1=5 … G10=80)
  const scores = [5, 18, 25, 31, 37, 43, 55, 65, 75, 80];
  const pool = [];
  for (let rep = 0; rep < 40; rep++) scores.forEach(s => pool.push({ rarity_score: s }));
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const picked = pickSignalsByGrade(pool, 200, 1, 1, rand);
  assert.equal(picked.length, 200);
  const hi = picked.filter(p => signalGrade(p.rarity_score) >= 7).length;
  assert.ok(hi / 200 < 0.08, `G7+ 비율 ${hi / 200} (목표 2.5%)`);
  // 고등급만 있는 풀에서는 어쩔 수 없이 고등급 (카탈로그 소진 폴백)
  const onlyHi = pickSignalsByGrade([{ rarity_score: 80 }, { rarity_score: 75 }], 2, 1, 1, () => 0.1);
  assert.equal(onlyHi.length, 2);
  // 중복 없이 뽑는다
  const few = pickSignalsByGrade(pool.slice(0, 10), 10, 5, 4, rand);
  assert.equal(new Set(few).size, 10);
});

check('망원경 신호 수: 보너스 + 상한 10', () => {
  assert.equal(telescopeSignalCount({ signalCount: 5 }, { signal_bonus: 0 }), 5);
  assert.equal(telescopeSignalCount({ signalCount: 5 }, { signal_bonus: 3 }), 8);
  assert.equal(telescopeSignalCount({ signalCount: 8 }, { signal_bonus: 3 }), 10);
  assert.equal(telescopeSignalCount({ signalCount: 8 }, null), 8);
});
check('단서 정밀도: 망원경 등급별 거리/온도 구간', () => {
  assert.equal(distanceBand(40, 1), '15-50');
  assert.equal(distanceBand(40, 2), '25-60');
  assert.equal(distanceBand(40, 3), '34-46');
  assert.equal(tempBand(280, 1), '230-320K');
  assert.equal(tempBand(280, 2), '250-300K');
  assert.equal(tempBand(280, 3), '255-305K');
  assert.equal(distanceBand(null, 3), null);
});
check('텔레포트 코어 가격: 장기 목표급 고가', () => {
  assert.equal(TELEPORT_PRICE.credits, 30000);
  assert.equal(TELEPORT_PRICE.data_shards, 1500);
});

check('발견 성공률: 등급 높을수록 어렵고 망원경/실패 누적으로 상승', () => {
  assert.ok(Math.abs(captureSuccessRate(1, 1) - 0.95) < 1e-9);
  assert.ok(Math.abs(captureSuccessRate(10, 1) - 0.35) < 1e-9);
  assert.ok(captureSuccessRate(10, 6) > captureSuccessRate(10, 1));
  assert.ok(captureSuccessRate(5, 1, 2) > captureSuccessRate(5, 1, 0));
  assert.equal(captureSuccessRate(1, 6, 5), 0.98); // 상한
  for (let g = 1; g < 10; g++) assert.ok(captureSuccessRate(g, 3) > captureSuccessRate(g + 1, 3));
});
check('관측 에너지 재생: 30분당 1, 상한 12', () => {
  const t0 = 1_000_000_000_000;
  assert.equal(regeneratedEnergy(5, t0, t0 + 29 * 60_000), 5);
  assert.equal(regeneratedEnergy(5, t0, t0 + 30 * 60_000), 6);
  assert.equal(regeneratedEnergy(5, t0, t0 + 10 * 3600_000), ENERGY_MAX);
  assert.equal(regeneratedEnergy(12, t0, t0 + 3600_000), 12);
});

check('임시 비밀번호: 16자, 혼동 문자 제외, 매번 다름', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const p = generateTempPassword();
    assert.equal(p.length, 16);
    assert.match(p, /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789]{16}$/);
    seen.add(p);
  }
  assert.equal(seen.size, 200);
});

// ── 플레이테스트 20인 회의 개선 ──
check('발견 크레딧 보상: 등급 제곱 비례, 고등급이 확실히 큼', () => {
  assert.equal(discoveryCreditReward(1), 15);
  assert.equal(discoveryCreditReward(3), 75);
  assert.equal(discoveryCreditReward(5), 175);
  assert.equal(discoveryCreditReward(10), 600);
  for (let g = 1; g < 10; g++) {
    assert.ok(discoveryCreditReward(g + 1) > discoveryCreditReward(g));
    // 볼록: 등급이 오를수록 증가폭도 커진다 (저등급 파밍 역전 해소)
    if (g > 1) {
      assert.ok(discoveryCreditReward(g + 1) - discoveryCreditReward(g)
        > discoveryCreditReward(g) - discoveryCreditReward(g - 1));
    }
  }
  assert.equal(discoveryCreditReward(0), 15);   // 하한 clamp
  assert.equal(discoveryCreditReward(99), 600); // 상한 clamp
});

check('첫 항행 훈련 부스트: 첫 발사만 최대 30분으로 압축', () => {
  assert.equal(TRAINING_BOOST_MAX_SEC, 1800);
  assert.equal(trainingBoostDurationSec(14.8 * 3600, true), 1800); // TRAPPIST-1 e
  assert.equal(trainingBoostDurationSec(600, true), 600);          // 이미 짧으면 그대로
  assert.equal(trainingBoostDurationSec(14.8 * 3600, false), 14.8 * 3600); // 두 번째부터 현행
  assert.equal(trainingBoostDurationSec(0, true), 0);
});

check('일일 관측 과제 3종: 정의/진행도/수령 상태', () => {
  assert.equal(DAILY_QUESTS.length, 3);
  assert.deepEqual(DAILY_QUESTS.map(q => q.id),
    ['discover_planet', 'observe_event', 'launch_rocket']);
  for (const q of DAILY_QUESTS) {
    assert.equal(q.target, 1);
    assert.ok(q.reward.credits > 0, q.id); // 크레딧 중심 보상
  }
  assert.equal(dailyQuestDef('discover_planet').id, 'discover_planet');
  assert.equal(dailyQuestDef('nope'), null);
  const fresh = dailyQuestState({}, []);
  assert.ok(fresh.every(q => q.progress === 0 && !q.completed && !q.claimed));
  const done = dailyQuestState(
    { discover_planet: 3, observe_event: 1, launch_rocket: 0 }, ['discover_planet']);
  assert.deepEqual(done.map(q => [q.progress, q.completed, q.claimed]),
    [[1, true, true], [1, true, false], [0, false, false]]); // 진행도는 목표에서 clamp
});

check('랭킹 점수: 등급 제곱, 이론 천체는 절반(올림)', () => {
  assert.equal(planetScore(0, 'observed'), 1);      // G1
  assert.equal(planetScore(25, 'observed'), 9);     // G3
  assert.equal(planetScore(83, 'observed'), 100);   // G10
  assert.equal(planetScore(83, 'theoretical'), 50);
  assert.equal(planetScore(25, 'theoretical'), 5);  // ceil(9/2)
  // 고등급 1개 > 저등급 여러 개 (수량전 해소)
  assert.ok(planetScore(83, 'observed') > 9 * planetScore(25, 'observed'));
});

check('수집률 집계: 빈 등급 채움 + 비율 계산', () => {
  const c = collectionOut([
    { grade: 1, catalog: 100, discovered: 10, held: 4 },
    { grade: 10, catalog: 5, discovered: 1, held: 1 },
  ]);
  assert.equal(c.by_grade.length, 10);
  assert.deepEqual(c.by_grade[0], { grade: 1, catalog: 100, discovered: 10, held: 4 });
  assert.deepEqual(c.by_grade[4], { grade: 5, catalog: 0, discovered: 0, held: 0 });
  assert.equal(c.catalog_total, 105);
  assert.equal(c.discovered, 11);
  assert.equal(c.held, 5);
  assert.equal(c.discovered_pct, 10.5);
  assert.equal(collectionOut([]).discovered_pct, 0); // 카탈로그 0이어도 0으로 안전
});

check('업적: 정의 무결성 (중복 없음, 칭호·보상 존재)', () => {
  assert.equal(new Set(ACHIEVEMENTS.map(a => a.id)).size, ACHIEVEMENTS.length);
  for (const a of ACHIEVEMENTS) {
    assert.ok(a.title_ko && a.title_en && a.target > 0, a.id);
    assert.ok((a.reward.credits || 0) + (a.reward.data_shards || 0) + (a.reward.propellant || 0) > 0, a.id);
  }
  assert.equal(achievementDef('nope'), null);
});
check('업적 상태: 진행도 캡·완료·수령 판정', () => {
  const def = achievementDef('discover_10');
  assert.deepEqual(
    (({progress, completed, claimed}) => ({progress, completed, claimed}))(
      achievementState(def, { discoveries: 4 }, [])),
    { progress: 4, completed: false, claimed: false });
  const done = achievementState(def, { discoveries: 99 }, ['discover_10']);
  assert.equal(done.progress, 10); assert.equal(done.completed, true); assert.equal(done.claimed, true);
});
check('전초기지: 단계 비용·생산 단조 증가, 수령 누적 12시간 캡', () => {
  for (let i = 2; i < OUTPOST_LEVELS.length; i++) {
    assert.ok(OUTPOST_LEVELS[i].upgrade.credits > OUTPOST_LEVELS[i-1].upgrade.credits);
    assert.ok(OUTPOST_LEVELS[i].per_hour.credits > OUTPOST_LEVELS[i-1].per_hour.credits);
  }
  const t0 = 1_700_000_000_000;
  assert.deepEqual(outpostAccrued(0, t0, t0 + 3600_000), { credits: 0, data_shards: 0, hours: 0 });
  const six = outpostAccrued(3, t0, t0 + 6 * 3600_000);
  assert.equal(six.credits, 38 * 6); assert.equal(six.data_shards, 7 * 6);
  const capped = outpostAccrued(3, t0, t0 + 100 * 3600_000);
  assert.equal(capped.hours, 12); assert.equal(capped.credits, 38 * 12);
  assert.ok(OUTPOST_THEMES.includes('aurora'));
});
check('출석 보상: 연속 마일스톤 보너스', () => {
  assert.deepEqual(attendanceReward(1), { credits: 100, data_shards: 10, propellant: 150 });
  assert.equal(attendanceReward(7).credits, 250);
  assert.equal(attendanceReward(14).credits, 450);
  assert.equal(attendanceReward(30).credits, 800);
  assert.ok(attendanceReward(30).data_shards > attendanceReward(7).data_shards);
});
check('시즌 정보: 주 시작은 월요일, 종료는 7일 뒤', () => {
  const info = seasonInfo(Date.UTC(2026, 11, 23, 12)); // 2026-12-23 수요일
  assert.equal(new Date(info.week_start).getUTCDay(), 1);
  assert.equal(new Date(info.week_ends_at) - new Date(info.week_start), 7 * 86400_000);
  assert.match(info.season, /^S\d{4}-W\d{2}$/);
});

check('사용자 설정 정제: 허용값만 통과', () => {
  assert.deepEqual(sanitizeSettings({ theme:'nebula', font:'serif', effects:'minimal',
    fontScale:1.1, sound:true, evil:'x' }),
    { theme:'nebula', font:'serif', effects:'minimal', fontScale:1.1, sound:true });
  assert.deepEqual(sanitizeSettings({ theme:'hack', fontScale:9, sound:'yes' }), {});
  assert.deepEqual(sanitizeSettings(null), {});
});

check('아이템 효과 파싱과 장착 보너스', () => {
  assert.equal(parseEffectValue('신호 포착 범위 +23%'), 23);
  assert.equal(parseEffectValue('제작 재료 · 등급 가치 16'), 16);
  const b = equipmentBonuses([
    { slot:'lens', effect_ko:'신호 포착 범위 +10%' },
    { slot:'sensor', effect_ko:'희미한 신호 감지 확률 +11%' },
    { slot:'filter', effect_ko:'노이즈 신호 구분 정확도 +10%' },
    { slot:'mount', effect_ko:'조준 안정성 +9%' },
    { slot:'analyzer', effect_ko:'신호 분석 속도 +14%' },
    { slot:'antenna', effect_ko:'원거리 신호 수신 강도 +11%' }]);
  assert.ok(b.success_bonus > 0.06 && b.success_bonus <= 0.08);
  assert.equal(b.signal_bonus, 1);
  assert.equal(b.shard_bonus_pct, 14);
  assert.ok(b.grade_bias_bonus > 1.6);
  const max = equipmentBonuses([{slot:'lens',effect_ko:'+23%'},
    {slot:'filter',effect_ko:'+24%'},{slot:'mount',effect_ko:'+16%'}]);
  assert.equal(max.success_bonus, 0.08); // 상한 +8%p
  assert.ok(captureSuccessRate(5, 1, 0, 0.08) > captureSuccessRate(5, 1, 0, 0));
});
check('설계도 할인·수집품 보너스·소모품 효과', () => {
  assert.equal(blueprintDiscount(0), 0);
  assert.ok(Math.abs(blueprintDiscount(3)-0.15)<1e-9);
  assert.equal(blueprintDiscount(99), 0.25);
  assert.deepEqual(discountedCost({credits:1000,data_shards:100}, 0.15),
    { credits:850, data_shards:85 });
  assert.equal(collectibleBonusPct(3), 6);
  assert.equal(collectibleBonusPct(99), 16);
  assert.deepEqual(consumableEffect('사용 시 추진제/내구도 회복 +170'),
    { propellant:170, energy:4, repair:170 });
});

console.log(`\n${passed} checks passed`);

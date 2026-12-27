// 핵심 로직 단위 테스트: node api/test.mjs
import assert from 'node:assert';
import {
  durationHours, softCapHours, windowHours, propellantCost, routeFactor,
  voyageBaseSec, voyageDurationSec, rollVoyageEvent, VOYAGE_MIN_SEC, VOYAGE_MAX_SEC,
  stationSpeedFactor, stationTimeCutPct, stationCost, validateStationInput, STATION_MAX_LEVEL, stationListQuery, stationSupply, stationRepair, STATION_MAX_COUNT, stationBuildCost, stationMoveCost, STATION_MOVE_COOLDOWN_HOURS, pickActiveStation, stationSelectQueries, stationRegionArg, stationRegionOf, stationOrbitArg, bodyRegionOf, angularSeparationDeg, stationProximityFactor, stationProximityCutPct, isTestAccountEmail, testNameSuffix, sameWorldSql, isTestEmailSql, testAccountCleanupQueries, cleanupStaleTestAccounts, shouldRunTestCleanup, TEST_ACCOUNT_INACTIVE_MINUTES, TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES, TEST_ACCOUNT_CLEANUP_MAX_BATCHES, leaderboardScopeSql, testSessionMarketScope,
  validateNoteInput, NOTE_MAX_LENGTH, NOTE_DAILY_SEND, NOTE_DAILY_RECEIVE,
  divisionForScore, guildGoalState, collectionSetState, setBonusForEquipped, voyageRiskLabel, streakMilestone,
  decideArrivals, rewardFor, hashPassword, verifyPassword, signJwt, verifyJwt,
  chartCoords, CHART_RANGE_DEG, CHART_MIN_SEP_DEG,
  encodeCursor, decodeCursor, parsePageParams, parseMissionStatusParam,
  ROCKET_CRAFT_COSTS, craftCost, canCraft,
  EVENT_TABLE, EVENT_PITY_EPIC, EVENT_PITY_LEGENDARY,
  eventGradeOdds, pickEvent, drawsUntilGuarantee,
  variantCraftCost, propellantCostFor, eventRocketChance, pickEventVariant,
  generateTheoreticalBody, sectorSignalPlan, sectorDistanceRange, sectorUnlockRequirement, validateNickname,
  signalGrade, discoveryShardReward, telescopeSignalCount, distanceBand, tempBand, TELEPORT_PRICE, captureSuccessRate, regeneratedEnergy, ENERGY_MAX,
  signalGradeWeights, rollSignalGrade, pickSignalsByGrade, generateTempPassword,
  discoveryCreditReward, trainingBoostDurationSec, TRAINING_BOOST_MAX_SEC,
  planetScore, DAILY_QUESTS, dailyQuestDef, dailyQuestState, collectionOut,
  ACHIEVEMENTS, achievementDef, achievementState, OUTPOST_LEVELS, OUTPOST_THEMES,
  outpostAccrued, outpostUpkeepPerDay, outpostUpkeepMult, attendanceReward, seasonInfo, sanitizeSettings, invalidSettingsKeys, parseEffectValue, equipmentBonuses,
  blueprintDiscount, discountedCost, collectibleBonusPct, consumableEffect,
  raDecToChart, skyChartCoords,
  PLANET_PRICE_MIN, PLANET_PRICE_MAX, validatePlanetPrice, planetTradeFees,
  validateGuestbookMessage, GUESTBOOK_MAX_LENGTH, parseLimitOffset,
  previousSeasonInfo, seasonRewardForPlace, SEASON_REWARD_PLACES,
  seasonRankingQuery, planetMarketListQuery, NOTIFICATION_KINDS, verifyGoogleIdToken,
  REPORT_CATEGORIES, REPORT_STATUSES, isAdminUser, adminEmails,
  validateReportInput, validateReportUpdate, sanitizeReportContext,
  COSMETICS, COSMETIC_KINDS, cosmeticDef, cosmeticAvailable, PASS_TIERS, passTierForPoints,
  TICKET_DAILY_CAPS, ticketDailyCap,
  INVITE_REWARD, SIGNUP_BONUS, starterTopup, makeInviteCode, normalizeInviteCode,
  normalizeJsonBody, parseJsonObject, validIdempotencyKey,
  validateCredentials, pbkdf2Iterations, sanitizeCaptainName,
  COSMETIC_THEME_MAP,
  WEEKLY_EVENTS, weeklyEvent, ENHANCE_MAX, ENHANCE_RATES, enhanceCost,
  enhanceSpeedFactor, ONBOARDING_DAYS, onboardingState, COMEBACK_REWARD,
  comebackEligible, validateGuildInput, GUILD_CREATE_COST, GUILD_MAX_MEMBERS,
  graphemeLength, graphemeSlice, hasUnsafeText, strictInt, stationIdArg, allowedMethodsForPath, parseMineParam,
  telescopeTierUnlocked, ITEM_RARITY_UNLOCK, itemUnlockDiscoveries, itemBuyPrice, rareTicketCost,
  itemMarketOnly, validateItemListing,
  EXPLORE_REGIONS, KNOWN_UNIVERSE_CATALOG, knownUniverseBody, generateRegionTheoreticalBody,
  regionUnlocked, pickRegionSignals, voyageFarMul, VOYAGE_FAR_MAX_SEC,
  regionSectorRequirement, regionSectorUnlocked, regionSectorDistanceRange,
  regionSectorPlan,
} from './worker.js';
import workerDefault from './worker.js';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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
  assert.equal(r.credits, 8000);
  assert.equal(r.data_shards, 150);
  assert.equal(r.propellant, 400); // 승리 시 추진제 50% 환급
});
check('패배 환급률: 2위 70%, 4위 50%, 발견자 100%', () => {
  assert.equal(rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 }).propellant, 70);
  assert.equal(rewardFor({ rank: 4, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 }).propellant, 50);
  assert.equal(rewardFor({ rank: 4, rarityTier: 'common', isDiscoverer: true, photoFinish: false, propellantCost: 100 }).propellant, 100);
});
check('사진 판정 추가 보상', () => {
  const base = rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: false, propellantCost: 100 });
  const photo = rewardFor({ rank: 2, rarityTier: 'common', isDiscoverer: false, photoFinish: true, propellantCost: 100 });
  assert.equal(photo.data_shards - base.data_shards, 150);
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
check('초기 지급으로 로켓·정거장·길드를 초반에 시도 가능', () => {
  assert.deepEqual(SIGNUP_BONUS, { credits: 10000, data_shards: 800, propellant: 8000, tickets: 10 });
  // 로켓 2+3+4등급 누적(600+1500+3500 / 60+180+400)은 초기 지급 안
  assert.ok(craftCost(2).credits + craftCost(3).credits + craftCost(4).credits <= SIGNUP_BONUS.credits);
  assert.ok(craftCost(2).data_shards + craftCost(3).data_shards + craftCost(4).data_shards <= SIGNUP_BONUS.data_shards);
  // 정거장 건설(3000/300/200)과 길드 창설(1000)도 시도 가능
  assert.ok(stationCost(1).credits + GUILD_CREATE_COST <= SIGNUP_BONUS.credits);
  // 5·6등급은 여전히 중장기 목표
  assert.ok(craftCost(5).credits + craftCost(6).credits > SIGNUP_BONUS.credits);
  const c = craftCost(2);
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
check('섹터 신호 계획: 1~3 혼합, 4+ 전부 이론, 후반까지 신호 수 증가', () => {
  assert.deepEqual(sectorSignalPlan(1), { sector: 1, signalCount: 6, theoreticalCount: 1, observedCount: 5 });
  assert.deepEqual(sectorSignalPlan(2), { sector: 2, signalCount: 6, theoreticalCount: 2, observedCount: 4 });
  assert.deepEqual(sectorSignalPlan(3), { sector: 3, signalCount: 7, theoreticalCount: 3, observedCount: 4 });
  // 클라이언트 sectorPlan 미러: 4:8 · 8:9 · 16:10 · 32:11 · 64:12 · 99:12
  for (const [sec, count] of [[4, 8], [8, 9], [16, 10], [32, 11], [64, 12], [99, 12]]) {
    const plan = sectorSignalPlan(sec);
    assert.equal(plan.signalCount, count, `섹터 ${sec}`);
    assert.equal(plan.observedCount, 0);
    assert.equal(plan.theoreticalCount, count);
  }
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
check('섹터 거리 구간: 99까지 계속 멀어진다 (클라이언트 sectorDistanceRange 미러)', () => {
  assert.deepEqual(sectorDistanceRange(1), [5, 100]);
  assert.deepEqual(sectorDistanceRange(2), [100, 1000]);
  assert.deepEqual(sectorDistanceRange(3), [1000, 8000]);
  assert.deepEqual(sectorDistanceRange(4), [8000, 24000]);
  assert.deepEqual(sectorDistanceRange(99), [180000, 420000]);
  // 구간 하한·상한 모두 섹터가 깊어질수록 단조 증가
  let prev = sectorDistanceRange(4);
  for (const sec of [8, 16, 32, 64, 99]) {
    const range = sectorDistanceRange(sec);
    assert.ok(range[0] > prev[0] && range[1] > prev[1], `섹터 ${sec} ${range}`);
    prev = range;
  }
  for (const sec of [30, 99]) {
    const [lo, hi] = sectorDistanceRange(sec);
    for (let i = 0; i < 200; i++) {
      const b = generateTheoreticalBody('deep-' + i, sec);
      assert.ok(b.distance_ly >= lo && b.distance_ly <= hi, `섹터 ${sec} ${b.distance_ly}`);
    }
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

check('신호 등급 1~12 구간 + 보상 비례', () => {
  assert.equal(signalGrade(0), 1);
  assert.equal(signalGrade(14.9), 1);
  assert.equal(signalGrade(25), 3);
  assert.equal(signalGrade(45), 6);
  assert.equal(signalGrade(55), 8);
  assert.equal(signalGrade(72), 10);
  assert.equal(signalGrade(76), 11);
  assert.equal(signalGrade(83), 12);
  assert.equal(signalGrade(null), 1);
  assert.equal(discoveryShardReward(1), 45);   // 초반 상향: 30+15g
  assert.equal(discoveryShardReward(10), 180);
  assert.equal(discoveryShardReward(12), 210);
});

check('신호 등급 발생 확률: 고등급 희소, 망원경 높을수록 상승', () => {
  const sum = w => w.reduce((a, b) => a + b, 0);
  const base = signalGradeWeights(1, 1), top = signalGradeWeights(5, 1);
  assert.ok(Math.abs(sum(base) - 1) < 1e-9 && Math.abs(sum(top) - 1) < 1e-9);
  const g7 = w => w.slice(6).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(g7(base) - 0.025) < 0.001, `기본 G7+ ${g7(base)}`); // 2.5%
  assert.equal(base.length, 12);
  assert.ok(Math.abs(base.slice(9).reduce((a,b)=>a+b,0) - 0.0015) < 0.0002, `기본 G10+ ${base.slice(9)}`); // 0.15%
  assert.ok(Math.abs(g7(top) - 0.108) < 0.002, `최고 G7+ ${g7(top)}`); // 10.8%
  assert.ok(Math.abs(top.slice(9).reduce((a,b)=>a+b,0) - 0.006) < 0.0005, `최고 G10+ ${top.slice(9)}`); // 0.6%
  // 중간 망원경은 단조 증가, 섹터 보너스는 99까지 계속 자란다
  // (클라이언트 미러: G7+ 가중치 최대 ×2.2, G4~G6 최대 ×1.45)
  assert.ok(g7(signalGradeWeights(3, 1)) > g7(base));
  assert.ok(g7(signalGradeWeights(3, 1)) < g7(top));
  assert.ok(g7(signalGradeWeights(1, 8)) > g7(base));
  assert.ok(g7(signalGradeWeights(1, 32)) > g7(signalGradeWeights(1, 8)));
  assert.ok(g7(signalGradeWeights(1, 99)) > g7(signalGradeWeights(1, 32)));
  // 섹터 99 기본 망원경: G7+ 원가중치 2.5×2.2=5.5, 전체 113.575 → 약 4.84%
  assert.ok(Math.abs(g7(signalGradeWeights(1, 99)) - 0.0484) < 0.001,
    `섹터 99 G7+ ${g7(signalGradeWeights(1, 99))}`);
  // 중간 등급(G4~G6) 비중도 섹터 99에서 섹터 1보다 오른다
  const mid = w => w.slice(3, 6).reduce((a, b) => a + b, 0);
  assert.ok(mid(signalGradeWeights(1, 99)) > mid(base));
  // 결정적 난수로 분포 수렴 확인 (기본 망원경 G7+ ≈ 2.5%)
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let hi = 0; const N = 40000;
  for (let i = 0; i < N; i++) if (rollSignalGrade(1, 1, rand) >= 7) hi++;
  assert.ok(Math.abs(hi / N - 0.025) < 0.006, `실측 G7+ ${hi / N}`);
});

check('신호 선택: 등급 가중치대로 뽑고 없으면 하위 등급으로', () => {
  // 등급별 후보가 충분한 풀 (점수: G1=5 … G12=85)
  const scores = [5, 18, 25, 31, 37, 43, 55, 65, 75, 72, 78, 85];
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

check('망원경 신호 수: 보너스 + 상한 14', () => {
  assert.equal(telescopeSignalCount({ signalCount: 5 }, { signal_bonus: 0 }), 5);
  assert.equal(telescopeSignalCount({ signalCount: 5 }, { signal_bonus: 3 }), 8);
  assert.equal(telescopeSignalCount({ signalCount: 8 }, { signal_bonus: 3 }), 11);
  assert.equal(telescopeSignalCount({ signalCount: 12 }, { signal_bonus: 3 }), 14);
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
  assert.equal(discoveryCreditReward(1), 45);   // 초반 상향: 30g+15g²
  assert.equal(discoveryCreditReward(3), 225);
  assert.equal(discoveryCreditReward(5), 525);
  assert.equal(discoveryCreditReward(10), 1800);
  assert.equal(discoveryCreditReward(12), 2520);
  for (let g = 1; g < 12; g++) {
    assert.ok(discoveryCreditReward(g + 1) > discoveryCreditReward(g));
    // 볼록: 등급이 오를수록 증가폭도 커진다 (저등급 파밍 역전 해소)
    if (g > 1) {
      assert.ok(discoveryCreditReward(g + 1) - discoveryCreditReward(g)
        > discoveryCreditReward(g) - discoveryCreditReward(g - 1));
    }
  }
  assert.equal(discoveryCreditReward(0), 45);   // 하한 clamp
  assert.equal(discoveryCreditReward(99), 2520); // 상한 clamp
});

check('첫 항행 훈련 부스트: 첫 발사만 최대 5분으로 압축 (첫 세션 소유)', () => {
  assert.equal(TRAINING_BOOST_MAX_SEC, 300);
  assert.equal(trainingBoostDurationSec(14.8 * 3600, true), 300); // TRAPPIST-1 e
  assert.equal(trainingBoostDurationSec(240, true), 240);          // 이미 짧으면 그대로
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
  assert.equal(planetScore(72, 'observed'), 100);   // G10
  assert.equal(planetScore(83, 'observed'), 144);   // G12
  assert.equal(planetScore(83, 'theoretical'), 72);
  assert.equal(planetScore(25, 'theoretical'), 5);  // ceil(9/2)
  // 고등급 1개 > 저등급 여러 개 (수량전 해소)
  assert.ok(planetScore(83, 'observed') > 9 * planetScore(25, 'observed'));
});

check('수집률 집계: 빈 등급 채움 + 비율 계산', () => {
  const c = collectionOut([
    { grade: 1, catalog: 100, discovered: 10, held: 4 },
    { grade: 12, catalog: 5, discovered: 1, held: 1 },
  ]);
  assert.equal(c.by_grade.length, 12);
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
  const zero = outpostAccrued(0, t0, t0 + 3600_000);
  assert.equal(zero.credits, 0); assert.equal(zero.hours, 0);
  // 경제 수술 2차: L3 18/시간, 유지비 60/일×등급계수(기본 3등급=1.1)=66/일
  const six = outpostAccrued(3, t0, t0 + 6 * 3600_000);
  assert.equal(six.gross_credits, 18 * 6);
  assert.equal(six.upkeep_credits, Math.floor(66 * 6 / 24));
  assert.equal(six.credits, six.gross_credits - six.upkeep_credits);
  const capped = outpostAccrued(3, t0, t0 + 100 * 3600_000);
  assert.equal(capped.hours, 12); assert.equal(capped.gross_credits, 18 * 12);
  assert.ok(OUTPOST_THEMES.includes('aurora'));
});
check('전초기지 유지비: 곳수·등급 비례, 순생산 음수 없음 (경제 수술 2차)', () => {
  // 곳수가 늘수록, 등급이 높을수록 유지비 증가
  assert.ok(outpostUpkeepMult(10, 3) > outpostUpkeepMult(3, 3));
  assert.ok(outpostUpkeepMult(3, 10) > outpostUpkeepMult(3, 1));
  assert.ok(outpostUpkeepMult(100, 10) <= 2.5 * 1.8); // 배율 상한
  assert.equal(outpostUpkeepPerDay(1, 20, 10).credits, 0); // L1은 유지비 없음
  assert.ok(outpostUpkeepPerDay(5, 1, 3).credits > 0);
  const t0 = 1_700_000_000_000;
  // L5 하루 순생산(2회 수령): 총 80×24=1920에서 유지비 차감, 기존 5,040의 1/3 이하
  const day = outpostAccrued(5, t0, t0 + 12 * 3600_000, 0, { outpostCount: 1, signalGrade: 3 });
  assert.ok(day.credits * 2 < 5040 / 3, `L5 순생산 ${day.credits * 2}/일`);
  assert.ok(day.credits > 0);
  // 곳수가 많으면 곳당 순생산 감소 (체감 구조)
  const many = outpostAccrued(5, t0, t0 + 12 * 3600_000, 0, { outpostCount: 20, signalGrade: 3 });
  assert.ok(many.credits < day.credits && many.credits >= 0);
});
check('티켓 일일 캡: 발견 3장·도착 2장, 그 외 출처 무제한', () => {
  assert.equal(ticketDailyCap('discovery'), 3);
  assert.equal(ticketDailyCap('arrival'), 2);
  assert.equal(ticketDailyCap('attendance'), null);
  assert.equal(ticketDailyCap('signup'), null);
  assert.deepEqual(Object.keys(TICKET_DAILY_CAPS).sort(), ['arrival', 'discovery']);
});
check('티켓 캡 쿼리: sum(amount) bigint와 $2 int 타입 충돌 방지 캐스트', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(worker.includes('COALESCE(sum(amount),0)::int'));
  assert.ok(worker.includes('SELECT $1,$2::int,$3,$4'));
  assert.ok(!worker.includes('COALESCE(sum(amount),0) FROM event_ticket_grants'));
});
check('이벤트 뽑기 기댓값: 초반 상향 후에도 유한', () => {
  const evCr = EVENT_TABLE.reduce((a, e) => a + e.probability * (e.reward.credits || 0), 0) / 100;
  const evSh = EVENT_TABLE.reduce((a, e) => a + e.probability * (e.reward.data_shards || 0), 0) / 100;
  assert.ok(evCr <= 350 && evCr >= 200, `draw EV credits ${evCr}`);
  assert.ok(evSh <= 40 && evSh >= 20, `draw EV shards ${evSh}`);
});
check('출석 보상: 연속 마일스톤 보너스', () => {
  assert.deepEqual(attendanceReward(1), { credits: 500, data_shards: 50, propellant: 500 });
  assert.equal(attendanceReward(7).credits, 1000);
  assert.equal(attendanceReward(14).credits, 1500);
  assert.equal(attendanceReward(30).credits, 2500);
  assert.ok(attendanceReward(30).data_shards > attendanceReward(7).data_shards);
  assert.equal(attendanceReward(31).credits, 500); // 마일스톤은 그날만 (영구 연금 방지)
  assert.equal(attendanceReward(8).credits, 500);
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
    { theme:'nebula', font:'serif', effects:'minimal', sound:true });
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


// ── 로드맵: 실좌표 배치 ──
check('실좌표 차트 변환: 적경 0h가 가운데, 적위가 세로축', () => {
  assert.deepEqual(raDecToChart(0, 0), { chart_x: 0, chart_y: 0 });
  assert.equal(raDecToChart(90, 45).chart_x, 15);
  assert.equal(raDecToChart(90, 45).chart_y, 15);
  assert.equal(raDecToChart(270, -90).chart_x, -15); // 270° = -90°로 접힌다
  assert.equal(raDecToChart(270, -90).chart_y, -30);
  assert.equal(raDecToChart(360, 0).chart_x, 0);
  assert.equal(raDecToChart(null, 10), null);
  assert.equal(raDecToChart(10, 91), null);
  assert.equal(raDecToChart('x', 10), null);
});
check('신호 배치는 실제 하늘 위치를 따른다', () => {
  const signals = [
    { id: 'a', ra: 10, dec: 20 },     // 차트 (1.667, 6.667)
    { id: 'b', ra: 200, dec: -40 },   // 차트 (-26.667, -13.333)
    { id: 'c', ra: 300, dec: 60 },    // 차트 (-10, 20)
  ];
  const pts = skyChartCoords(signals, 'scan-1');
  // 서로 멀리 떨어져 있으면 실제 위치 그대로 놓인다
  assert.deepEqual(pts[0], raDecToChart(10, 20));
  assert.deepEqual(pts[1], raDecToChart(200, -40));
  assert.deepEqual(pts[2], raDecToChart(300, 60));
});
check('같은 하늘에 몰린 신호도 최소 이격을 지키며 결정적이다', () => {
  // 케플러 필드처럼 한곳에 몰린 신호 8개
  const signals = Array.from({ length: 8 }, (_, i) => ({
    id: 'k' + i, ra: 290 + i * 0.4, dec: 44 + i * 0.3,
  }));
  const a = skyChartCoords(signals, 'scan-2');
  const shuffled = [...signals].reverse();
  const b = skyChartCoords(shuffled, 'scan-2');
  // 입력 순서를 바꿔도 같은 신호는 같은 자리에 놓인다
  for (let i = 0; i < signals.length; i++) {
    assert.deepEqual(a[i], b[signals.length - 1 - i]);
  }
  for (const p of a) {
    assert.ok(Math.abs(p.chart_x) <= CHART_RANGE_DEG, `x 범위 ${p.chart_x}`);
    assert.ok(Math.abs(p.chart_y) <= CHART_RANGE_DEG, `y 범위 ${p.chart_y}`);
  }
  for (let i = 0; i < a.length; i++) {
    for (let j = i + 1; j < a.length; j++) {
      const d = Math.hypot(a[i].chart_x - a[j].chart_x, a[i].chart_y - a[j].chart_y);
      assert.ok(d >= CHART_MIN_SEP_DEG - 0.001, `이격 ${d} < ${CHART_MIN_SEP_DEG}`);
    }
  }
});
check('좌표 없는 신호는 시드 폴백으로 배치된다', () => {
  const pts = skyChartCoords([{ id: 'x' }, { id: 'y', ra: null, dec: null }], 'scan-3');
  assert.equal(pts.length, 2);
  for (const p of pts) assert.ok(Math.abs(p.chart_x) <= CHART_RANGE_DEG);
  assert.deepEqual(skyChartCoords([], 'scan-3'), []);
});

// ── 로드맵: 탐사권 거래소 ──
check('탐사권 가격 검증: 10 ~ 100,000,000 정수만', () => {
  assert.equal(validatePlanetPrice(PLANET_PRICE_MIN), 10);
  assert.equal(validatePlanetPrice(PLANET_PRICE_MAX), 100_000_000);
  assert.equal(validatePlanetPrice(9), null);
  assert.equal(validatePlanetPrice(100_000_001), null);
  assert.equal(validatePlanetPrice(100.5), null);
  assert.equal(validatePlanetPrice('5000'), 5000);
  assert.equal(validatePlanetPrice(null), null);
  assert.equal(validatePlanetPrice('abc'), null);
});
check('거래 수수료 분해: 6% = 로열티 2% + 소각 3% + 시즌 풀 1% (경제 수술 2차)', () => {
  const f = planetTradeFees(10000);
  assert.deepEqual(f, {
    price_credits: 10000, fee_credits: 600, royalty_credits: 200,
    burn_credits: 300, season_pool_credits: 100, seller_receives_credits: 9400,
  });
  // 내림이 있어도 합이 항상 맞는다
  for (const price of [10, 19, 99, 101, 999, 12345, 100_000_000]) {
    const g = planetTradeFees(price);
    assert.equal(g.royalty_credits + g.burn_credits + g.season_pool_credits, g.fee_credits, `price ${price}`);
    assert.equal(g.seller_receives_credits + g.fee_credits, price, `price ${price}`);
    assert.ok(g.season_pool_credits >= 0, `price ${price}`);
  }
  assert.equal(planetTradeFees(10).fee_credits, 0); // 최소 가격은 수수료 0
});
check('거래소 목록 쿼리: 활성 등록만, 소유자 일치, 페이지네이션', () => {
  const q = planetMarketListQuery(21, 40);
  assert.match(q.query, /pl\.status = 'active'/);
  assert.match(q.query, /c\.owner_id = pl\.seller_id/);
  assert.deepEqual(q.params, [21, 40]);
});

// ── 로드맵: 방명록/페이지네이션 ──
check('방명록 검증: 길이·링크·금칙어', () => {
  assert.deepEqual(validateGuestbookMessage('  멋진 탐사 응원합니다!  '),
    { ok: true, message: '멋진 탐사 응원합니다!' });
  assert.equal(validateGuestbookMessage('').ok, false);
  assert.equal(validateGuestbookMessage('   ').ok, false);
  assert.equal(validateGuestbookMessage('가'.repeat(GUESTBOOK_MAX_LENGTH)).ok, true);
  assert.equal(validateGuestbookMessage('가'.repeat(GUESTBOOK_MAX_LENGTH + 1)).ok, false);
  assert.equal(validateGuestbookMessage('https://example.com 놀러 오세요').ok, false);
  assert.equal(validateGuestbookMessage('www.example.kr').ok, false);
  assert.equal(validateGuestbookMessage('<script>alert(1)</script>').ok, false);
  assert.equal(validateGuestbookMessage('운영자 사칭 글').ok, false);
});
check('limit/offset 파싱', () => {
  assert.deepEqual(parseLimitOffset(new URLSearchParams('')), { limit: 20, offset: 0 });
  assert.deepEqual(parseLimitOffset(new URLSearchParams('limit=5&offset=10')), { limit: 5, offset: 10 });
  assert.equal(parseLimitOffset(new URLSearchParams('limit=999')).limit, 50);
  assert.throws(() => parseLimitOffset(new URLSearchParams('limit=0')), e => e.status === 400);
  assert.throws(() => parseLimitOffset(new URLSearchParams('offset=-1')), e => e.status === 400);
  assert.throws(() => parseLimitOffset(new URLSearchParams('limit=abc')), e => e.status === 400);
});

// ── 로드맵: 주간 리그 시즌 보상 ──
check('지난 주 시즌 정보: 이번 주 월요일에서 7일 전', () => {
  const now = Date.UTC(2026, 11, 23, 12); // 2026-12-23 수요일
  const cur = seasonInfo(now);
  const prev = previousSeasonInfo(now);
  assert.equal(new Date(prev.week_start).getUTCDay(), 1); // 월요일
  assert.equal(new Date(cur.week_start) - new Date(prev.week_start), 7 * 86400_000);
  assert.equal(prev.week_ends_at, cur.week_start);
  assert.match(prev.season, /^S\d{4}-W\d{2}$/);
  // 월요일 자정 직후에도 지난 주는 그 직전 주다
  const monday = Date.parse(cur.week_start);
  assert.equal(previousSeasonInfo(monday).week_start, prev.week_start);
  assert.equal(previousSeasonInfo(monday - 1).week_ends_at, prev.week_start);
});
check('시즌 보상표: 상위 10명, 기존 예고 금액과 일치', () => {
  assert.deepEqual(seasonRewardForPlace(1), { credits: 3000, data_shards: 300 });
  assert.deepEqual(seasonRewardForPlace(2), { credits: 1800, data_shards: 180 });
  assert.deepEqual(seasonRewardForPlace(3), { credits: 1200, data_shards: 120 });
  for (let place = 4; place <= SEASON_REWARD_PLACES; place++) {
    assert.deepEqual(seasonRewardForPlace(place), { credits: 500, data_shards: 50 });
  }
  assert.equal(seasonRewardForPlace(0), null);
  assert.equal(seasonRewardForPlace(11), null);
  assert.equal(seasonRewardForPlace('x'), null);
});
check('시즌 순위 쿼리: 지난 주 구간 + 등급 가중 점수 + 상위 10명', () => {
  const q = seasonRankingQuery('2026-12-14T00:00:00.000Z', '2026-12-21T00:00:00.000Z');
  assert.deepEqual(q.params, ['2026-12-14T00:00:00.000Z', '2026-12-21T00:00:00.000Z']);
  assert.match(q.query, /m\.arrived_at >= \$1/); // 거래로 점수 이전 불가
  assert.match(q.query, /WHERE score > 0/);
  assert.match(q.query, /LIMIT 10/);
});

// ── 로드맵: 스키마/라우트 계약 (파일 기준 정적 검증) ──
check('스키마: 로드맵 테이블과 원자 거래 함수가 멱등하게 정의됨', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  for (const table of ['planet_listings', 'planet_offers', 'planet_trades',
    'follows', 'guestbook_entries', 'notifications', 'season_rewards', 'season_settlements']) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`), table);
  }
  for (const fn of ['execute_planet_trade', 'buy_planet_listing', 'accept_planet_offer']) {
    assert.match(schema, new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(`), fn);
  }
  // 이중 등록/중복 제안/중복 시즌 보상을 막는 유일 인덱스
  assert.match(schema, /planet_listings_active_body_key/);
  assert.match(schema, /planet_offers_pending_buyer_body_key/);
  assert.match(schema, /UNIQUE \(week_start, user_id\)/);
  assert.match(schema, /notifications_dedupe_key/);
});
check('라우트: 로드맵 API 계약 경로가 모두 연결됨', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  for (const route of [
    "'/api/market/planets'", "'/api/market/planets/offers'",
    "'/api/notifications'", "'/api/notifications/read'",
  ]) {
    assert.ok(worker.includes(route), route);
  }
  for (const fragment of ['market\\/planets\\/offers', '\\/trades$', '\\/follow$',
    '\\/guestbook$', 'api\\/guestbook\\/']) {
    assert.ok(worker.includes(fragment), fragment);
  }
  // 알림 종류가 계약 지점(도착/역전/거래/제안/시즌/방명록/팔로우)을 모두 포함
  for (const kind of ['arrival_won', 'arrival_lost', 'arrival_overtaken', 'rival_launch',
    'planet_sold', 'planet_bought', 'planet_offer', 'planet_offer_accepted',
    'season_reward', 'guestbook', 'follow']) {
    assert.ok(NOTIFICATION_KINDS.includes(kind), kind);
  }
});


// Google ID 토큰 검증: 모의 RSA 키/JWKS로 서명·iss·aud·exp·email_verified 확인
{
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-kid'; jwk.alg = 'RS256'; jwk.use = 'sig';
  const b64url = buf => Buffer.from(buf).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const makeToken = async (over = {}) => {
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-kid' }));
    const body = b64url(JSON.stringify({
      iss: 'https://accounts.google.com', aud: 'test-client-id', sub: 'google-sub-1',
      email: 'captain@example.com', email_verified: true, name: 'Captain',
      iat: now, exp: now + 3600, ...over,
    }));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey,
      new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(sig)}`;
  };
  const good = await verifyGoogleIdToken(await makeToken(), 'test-client-id', [jwk]);
  check('Google 토큰: 정상 토큰 검증 통과', () => {
    assert.equal(good?.sub, 'google-sub-1');
    assert.equal(good?.email, 'captain@example.com');
  });
  const badAud = await verifyGoogleIdToken(await makeToken({ aud: 'other' }), 'test-client-id', [jwk]);
  const expired = await verifyGoogleIdToken(await makeToken({ exp: now - 10 }), 'test-client-id', [jwk]);
  const unverified = await verifyGoogleIdToken(
    await makeToken({ email_verified: false }), 'test-client-id', [jwk]);
  const badIss = await verifyGoogleIdToken(
    await makeToken({ iss: 'https://evil.example' }), 'test-client-id', [jwk]);
  const tampered = (await makeToken()).slice(0, -4) + 'AAAA';
  const badSig = await verifyGoogleIdToken(tampered, 'test-client-id', [jwk]);
  check('Google 토큰: aud/만료/미인증 이메일/iss/서명 변조 거부', () => {
    assert.equal(badAud, null); assert.equal(expired, null);
    assert.equal(unverified, null); assert.equal(badIss, null); assert.equal(badSig, null);
  });
  check('스키마: profiles.google_sub 멱등 컬럼 + 유일 인덱스', () => {
    const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
    assert.match(schema, /ADD COLUMN IF NOT EXISTS google_sub/);
    assert.match(schema, /profiles_google_sub_key/);
  });
}

// ── 건의·버그 신고 게시판 ──
check('신고: 관리자 판정은 이메일만 (탐사대장명 사칭 불가)', () => {
  assert.equal(isAdminUser({ email: 'devsunset@gmail.com', name: '누구' }, {}), true);
  assert.equal(isAdminUser({ email: 'DevSunset@Gmail.com', name: '누구' }, {}), true);
  // 가입 시 이름을 devsunset으로 정해도 관리자가 되지 않는다
  assert.equal(isAdminUser({ email: 'other@example.com', name: 'devsunset' }, {}), false);
  assert.equal(isAdminUser({ email: 'other@example.com', name: 'sunset' }, {}), false);
  assert.equal(isAdminUser({ email: 'captain-test@firstlight.dev', name: 'sunset' }, {}), false);
  assert.equal(isAdminUser(null, {}), false);
  assert.equal(isAdminUser({}, {}), false);
});
check('신고: ADMIN_EMAILS 환경변수가 기본값을 대체', () => {
  const env = { ADMIN_EMAILS: ' Boss@Example.com , second@example.com ' };
  assert.deepEqual(adminEmails(env), ['boss@example.com', 'second@example.com']);
  assert.equal(isAdminUser({ email: 'boss@example.com', name: 'x' }, env), true);
  // 환경변수를 지정하면 기본 이메일은 빠진다
  assert.equal(isAdminUser({ email: 'devsunset@gmail.com', name: 'x' }, env), false);
  assert.equal(isAdminUser({ email: 'x@example.com', name: 'devsunset' }, env), false);
  assert.deepEqual(adminEmails({}), ['devsunset@gmail.com']);
  assert.deepEqual(adminEmails({ ADMIN_EMAILS: '  ' }), ['devsunset@gmail.com']);
});
check('신고: 작성 검증 (분류·제목·내용·게스트 닉네임)', () => {
  const ok = validateReportInput(
    { category: 'bug', title: '  버튼이   안 눌려요 ', body: '탐사 화면에서요.' });
  assert.equal(ok.ok, true);
  assert.equal(ok.title, '버튼이 안 눌려요');
  assert.equal(ok.guest_name, null);
  assert.equal(validateReportInput({ category: 'hack', title: 't', body: 'b' }).ok, false);
  assert.equal(validateReportInput({ category: 'bug', title: '', body: 'b' }).ok, false);
  assert.equal(validateReportInput({ category: 'bug', title: 't', body: '  ' }).ok, false);
  assert.equal(validateReportInput(
    { category: 'bug', title: '가'.repeat(121), body: 'b' }).ok, false);
  assert.equal(validateReportInput(
    { category: 'bug', title: 't', body: '가'.repeat(4001) }).ok, false);
  assert.equal(validateReportInput(
    { category: 'suggestion', title: 't', body: 'b' }, { guest: true }).ok, false);
  const guest = validateReportInput(
    { category: 'other', title: 't', body: 'b', guest_name: ' 익명 탐사대 ' },
    { guest: true });
  assert.equal(guest.ok, true);
  assert.equal(guest.guest_name, '익명 탐사대');
  assert.equal(validateReportInput(
    { category: 'bug', title: 't', body: 'b', guest_name: '<script>' },
    { guest: true }).ok, false);
  assert.deepEqual(REPORT_CATEGORIES, ['bug', 'suggestion', 'other']);
  assert.deepEqual(REPORT_STATUSES, ['received', 'reviewing', 'resolved', 'rejected']);
});
check('신고: 자동 첨부 정보는 허용 키만 남긴다', () => {
  const ctx = sanitizeReportContext({
    route: 'mine', hash: '#/mine', lang: 'ko', viewport_w: 390.7, viewport_h: 844,
    touch: true, user_agent: 'UA', evil: 'x', screen_w: -5, platform: 42,
  });
  // 소수 viewport는 절단하지 않고 버린다
  assert.deepEqual(ctx, {
    route: 'mine', hash: '#/mine', lang: 'ko', user_agent: 'UA',
    viewport_h: 844, touch: true,
  });
  assert.deepEqual(sanitizeReportContext(null), {});
  assert.deepEqual(sanitizeReportContext('x'), {});
  assert.deepEqual(sanitizeReportContext([1, 2]), {});
});
check('신고: 관리자 상태·답변 검증', () => {
  assert.equal(validateReportUpdate({}).ok, false);
  assert.equal(validateReportUpdate({ status: 'done' }).ok, false);
  const st = validateReportUpdate({ status: 'reviewing' });
  assert.equal(st.ok, true); assert.equal(st.status, 'reviewing');
  assert.equal(st.has_reply, false);
  const rp = validateReportUpdate({ reply: ' 확인했습니다. ' });
  assert.equal(rp.ok, true); assert.equal(rp.reply, '확인했습니다.');
  const del = validateReportUpdate({ reply: '   ' });
  assert.equal(del.ok, true); assert.equal(del.reply, null);
  assert.equal(validateReportUpdate({ reply: '가'.repeat(2001) }).ok, false);
});
check('신고: 스키마 테이블·인덱스 멱등 + 알림 종류 등록', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS feedback_reports/);
  assert.match(schema, /feedback_reports_status_created_idx/);
  assert.match(schema, /feedback_reports_user_created_idx/);
  assert.ok(NOTIFICATION_KINDS.includes('report_status'));
});

check('코스메틱 상점: 종류·가격·고유 ID, 성능 판매 없음', () => {
  assert.equal(COSMETICS.length, 99); // 종류마다 33종 (시즌 한정 4 포함)
  assert.equal(new Set(COSMETICS.map(c => c.id)).size, 99);
  for (const kind of COSMETIC_KINDS)
    assert.equal(COSMETICS.filter(c => c.kind === kind).length, 33, kind);
  assert.equal(COSMETICS.filter(c => c.season_slot != null).length, 4);
  assert.deepEqual(COSMETICS.filter(c => c.season_slot != null)
    .map(c => c.season_slot).sort(), [0, 1, 2, 3]);
  for (const c of COSMETICS) {
    assert.ok(c.price > 0 && c.name_ko && c.name_en && c.desc_ko);
    assert.ok(!('speed' in c) && !('factor' in c) && !('propellant' in c));
  }
  // 미리보기: 99종 모두 비주얼 정의가 있고 종류 안에서 주색이 겹치지 않는다
  const indexHtml = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const visualBlock = indexHtml.slice(indexHtml.indexOf('const COS_VISUAL={'),
    indexHtml.indexOf('function cosVis'));
  for (const kind of COSMETIC_KINDS) {
    const colors = COSMETICS.filter(c => c.kind === kind).map(c => {
      const m = visualBlock.match(new RegExp(` ${c.id}:\\{c1:'(#[0-9a-f]{6})'`));
      assert.ok(m, `${c.id} 미리보기 비주얼 없음`);
      return m[1];
    });
    assert.equal(new Set(colors).size, 33, `${kind} 미리보기 주색 중복`);
  }
  const skinArts = [...visualBlock.matchAll(/art:'(rocket-v\d+\.webp)'/g)].map(m => m[1]);
  assert.equal(skinArts.length, 33);
  assert.equal(new Set(skinArts).size, 33, '로켓 스킨 아트 중복');
  assert.equal(cosmeticDef('skin_solar').kind, 'rocket_skin');
  assert.equal(cosmeticDef('nope'), null);
  // 희귀도가 높을수록 비싸다 (종류 안에서)
  const rank = { common: 0, rare: 1, epic: 2, legendary: 3 };
  for (const kind of COSMETIC_KINDS) {
    const items = COSMETICS.filter(c => c.kind === kind)
      .sort((a, b) => rank[a.rarity] - rank[b.rarity]);
    for (let i = 1; i < items.length; i++)
      assert.ok(items[i].price >= items[i - 1].price, `${kind} 가격 역전`);
  }
});
check('시즌패스 단계: 점수 단조·도달 판정', () => {
  for (let i = 1; i < PASS_TIERS.length; i++)
    assert.ok(PASS_TIERS[i].points > PASS_TIERS[i - 1].points);
  assert.equal(passTierForPoints(0), 0);
  assert.equal(passTierForPoints(29), 0);   // 경제 수술 2차: 문턱 상향
  assert.equal(passTierForPoints(30), 1);
  assert.equal(passTierForPoints(179), 2);
  assert.equal(passTierForPoints(480), 5);
  assert.equal(passTierForPoints(10000), 5);
});
check('초대 코드: 형식·정규화·보상표', () => {
  let seed = 0.12345;
  const rand = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  for (let i = 0; i < 200; i++) {
    const code = makeInviteCode(rand);
    assert.match(code, /^FL-[A-HJ-KM-NP-Z2-9]{6}$/);
    assert.equal(normalizeInviteCode(code.toLowerCase()), code);
  }
  assert.equal(normalizeInviteCode('FL-IO0O11'), null); // 헷갈리는 문자 제외
  assert.equal(normalizeInviteCode(''), null);
  assert.ok(INVITE_REWARD.inviter.credits > 0 && INVITE_REWARD.invitee.credits > 0);
});
check('설정 정제: 음악·햅틱 불리언 통과', () => {
  assert.deepEqual(sanitizeSettings({ music: true, haptics: false }),
    { haptics: false });
  assert.deepEqual(sanitizeSettings({ music: 'yes', haptics: 1 }), {});
});
check('상점·초대 스키마 멱등', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS user_cosmetics/);
  assert.match(schema, /ADD COLUMN IF NOT EXISTS cosmetics_equipped/);
  assert.match(schema, /ADD COLUMN IF NOT EXISTS invite_code/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS invite_rewards/);
});

// ── 버그 전수 조사 회귀 (2026-12-23) ──
check('사진 판정: 이전 배치 승자가 있으면 오탐하지 않는다', () => {
  const plan = decideArrivals([M('a', 60), M('b', 120)], 'owner-1', 1);
  assert.equal(plan[0].rank, 2);
  assert.equal(plan[0].photoFinish, false);
});
check('offset 거대 입력은 400 (Postgres bigint 오버플로 방지)', () => {
  assert.throws(
    () => parseLimitOffset(new URLSearchParams('offset=' + '9'.repeat(30))),
    e => e.status === 400);
  assert.equal(parseLimitOffset(new URLSearchParams('offset=1000000')).offset, 1000000);
});
check('가격 검증: 타입 혼동 입력 거부', () => {
  assert.equal(validatePlanetPrice(true), null);
  assert.equal(validatePlanetPrice([100]), null);
  assert.equal(validatePlanetPrice('0x64'), null);
  assert.equal(validatePlanetPrice(' 5000 '), 5000);
});
check('JSON 본문 정규화: null/배열/문자열은 {} (500 방지)', () => {
  assert.deepEqual(normalizeJsonBody(null), {});
  assert.deepEqual(normalizeJsonBody([1, 2]), {});
  assert.deepEqual(normalizeJsonBody('x'), {});
  assert.deepEqual(normalizeJsonBody({ a: 1 }), { a: 1 });
  assert.deepEqual(parseJsonObject('{broken'), {});
  assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonObject(null), {});
});
check('멱등키 검증: 잘라내지 않고 길이 제한', () => {
  assert.equal(validIdempotencyKey('abc'), false);
  assert.equal(validIdempotencyKey('abcd1234'), true);
  assert.equal(validIdempotencyKey('bad key!'), false);
  assert.equal(validIdempotencyKey(''), false);
  assert.equal(validIdempotencyKey('x'.repeat(129)), false);
  assert.equal(validIdempotencyKey(123), false);
  assert.equal(validIdempotencyKey(null), false);
});
check('자격 증명 검증: 타입/길이 제한', () => {
  assert.deepEqual(validateCredentials({ email: ' A@B.com ', password: 'password1' }),
    { email: 'a@b.com', password: 'password1' });
  assert.throws(() => validateCredentials({ email: 'a@b.com', password: 12345678 }),
    e => e.status === 400);
  assert.throws(() => validateCredentials({ email: 'a@b.com', password: 'x'.repeat(129) }),
    e => e.status === 400);
  assert.throws(() => validateCredentials({ email: 'a'.repeat(250) + '@b.com', password: 'password1' }),
    e => e.status === 400);
});
check('PBKDF2 반복 횟수 clamp', () => {
  assert.equal(pbkdf2Iterations({}), 100000);
  assert.equal(pbkdf2Iterations({ PBKDF2_ITERATIONS: '1' }), 100000);
  assert.equal(pbkdf2Iterations({ PBKDF2_ITERATIONS: '999999999' }), 1000000);
  assert.equal(pbkdf2Iterations({ PBKDF2_ITERATIONS: '200000' }), 200000);
});
check('탐사대장명: 예약명 사칭 방지, 관리자 이메일만 허용', () => {
  assert.equal(sanitizeCaptainName('devsunset', 'evil@example.com', {}), null);
  assert.equal(sanitizeCaptainName('운영자', 'evil@example.com', {}), null);
  assert.equal(sanitizeCaptainName('devsunset', 'devsunset@gmail.com', {}), 'devsunset');
  assert.equal(sanitizeCaptainName('  푸른   탐사대 ', 'a@b.com', {}), '푸른 탐사대');
  assert.equal(sanitizeCaptainName('<script>', 'a@b.com', {}), null);
  assert.equal(sanitizeCaptainName('가'.repeat(41), 'a@b.com', {}), null);
  assert.equal(sanitizeCaptainName(42, 'a@b.com', {}), null);
});
check('변형 제작 비용: 음수/결측 카탈로그는 제작 불가', () => {
  assert.equal(variantCraftCost({ obtain: 'craft', craft_credits: -100, craft_shards: 0 }), null);
  assert.equal(variantCraftCost({ obtain: 'craft', craft_credits: null, craft_shards: 0 }), null);
  assert.deepEqual(discountedCost({ credits: 0, data_shards: 0 }, 0.25),
    { credits: 0, data_shards: 0 });
});
check('에너지 재생: 이상 입력 clamp', () => {
  const t0 = 1_000_000_000_000;
  assert.equal(regeneratedEnergy(99, t0, t0), ENERGY_MAX);
  assert.equal(regeneratedEnergy(-5, t0, t0), 0);
  assert.equal(regeneratedEnergy(null, NaN, t0), 0);
  assert.equal(regeneratedEnergy(5, t0 + 3600_000, t0), 5); // 시계 역행
});
check('전초기지 수집품 보너스 실제 적용', () => {
  const t0 = 1_700_000_000_000;
  const base = outpostAccrued(3, t0, t0 + 6 * 3600_000, 0);
  const boosted = outpostAccrued(3, t0, t0 + 6 * 3600_000, 16);
  assert.ok(boosted.credits > base.credits);
  assert.equal(boosted.gross_credits, Math.floor(18 * 6 * 1.16));
  assert.equal(boosted.credits, 109); // 순생산 = 총생산 − 유지비
  assert.equal(outpostAccrued(99, t0, t0 + 3600_000).credits,
    outpostAccrued(5, t0, t0 + 3600_000).credits); // 단계 clamp
});
check('코스메틱 테마 매핑은 유효한 전초기지 테마만 가리킨다', () => {
  for (const theme of COSMETICS.filter(c => c.kind === 'planet_theme')) {
    assert.ok(OUTPOST_THEMES.includes(COSMETIC_THEME_MAP[theme.id]), theme.id);
  }
});
check('스키마: 세션 버전 + 동시 항행 유일 인덱스 멱등', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /ADD COLUMN IF NOT EXISTS session_version/);
  assert.match(schema, /missions_one_enroute_per_user_body_idx/);
  assert.match(schema, /claims_outpost_level_check/);
});
check('워커: 원자 처리 가드(캐스트 예외 롤백)가 핵심 경로에 있다', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  for (const marker of ['launch_failed', 'craft_failed', 'buy_failed',
                        'collect_failed', 'upgrade_failed', 'attempt_failed',
                        'teleport_failed']) {
    assert.ok(worker.includes(marker), marker);
  }
  // 이벤트 보너스는 실제 추첨 등급 기준
  assert.ok(worker.includes('eventRocketChance(actualGrade)'));
  // CAST('x' AS integer) 상수는 계획 단계 상수 폴딩으로 조건과 무관하게
  // 항상 예외가 난다 (PGlite 실측: 발견 전면 차단 회귀). 가드는 fl_fail()만 쓴다.
  assert.ok(!/CAST\('[a-z_]+'/.test(worker),
    'CAST constant guard would always throw 22P02');
  assert.ok((worker.match(/fl_fail\('[a-z_]+'\)/g) || []).length >= 8);
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /CREATE OR REPLACE FUNCTION fl_fail/);
});

check('주간 이벤트 로테이션: 4종 순환 + 다음 주 예고', () => {
  assert.equal(WEEKLY_EVENTS.length, 4);
  const base = Date.UTC(2026, 0, 5); // 월요일
  const ids = [0, 1, 2, 3, 4].map(w => weeklyEvent(base + w * 7 * 86400e3).id);
  assert.equal(new Set(ids.slice(0, 4)).size, 4);
  assert.equal(ids[4], ids[0]); // 4주 주기
  assert.ok(weeklyEvent(base).next_event.id);
  assert.notEqual(weeklyEvent(base).next_event.id, weeklyEvent(base).id);
});
check('로켓 강화: 비용 증가·성공률 감소·속도 상한 1.52', () => {
  assert.equal(ENHANCE_MAX, 10);
  assert.equal(ENHANCE_RATES.length, 10);
  for (let lv = 1; lv < 10; lv++) {
    assert.ok(enhanceCost(lv, 3).credits > enhanceCost(lv - 1, 3).credits);
    assert.ok(ENHANCE_RATES[lv] < ENHANCE_RATES[lv - 1]);
  }
  assert.equal(enhanceCost(10, 6), null);
  assert.ok(enhanceCost(0, 6).credits > enhanceCost(0, 1).credits);
  assert.ok(enhanceSpeedFactor(1.52, 10) <= 1.52);
  assert.ok(enhanceSpeedFactor(1.0, 10) > 1.07);
  // 경제 수술 2차: +10 기대 총비용이 도달 가능한 범위 (T1 5만~10만)
  const expected = tier => ENHANCE_RATES.reduce(
    (a, r, lv) => a + enhanceCost(lv, tier).credits / r, 0);
  assert.ok(expected(1) > 50_000 && expected(1) < 100_000, `T1 ${expected(1)}`);
  assert.ok(expected(6) > expected(1) * 3, `T6 ${expected(6)}`);
});
check('시즌 한정 코스메틱: 4주 로테이션에서 해당 주만 구매 가능', () => {
  const seasonal = COSMETICS.filter(c => c.season_slot != null);
  const base = Date.UTC(2026, 0, 5); // 월요일
  for (let w = 0; w < 4; w++) {
    const available = seasonal.filter(c => cosmeticAvailable(c, base + w * 7 * 86400e3));
    assert.equal(available.length, 1, `week ${w}`);
  }
  // 상시 상품은 항상 구매 가능
  assert.ok(cosmeticAvailable(cosmeticDef('skin_solar'), base));
  assert.ok(cosmeticAvailable(cosmeticDef('skin_solar'), base + 7 * 86400e3));
});
check('7일 정착 패키지: 출석 해금·수령 상태', () => {
  assert.equal(ONBOARDING_DAYS.length, 7);
  const st = onboardingState(3, [1]);
  assert.equal(st[0].claimed, true);
  assert.equal(st[1].claimable, true);
  assert.equal(st[3].unlocked, false);
  assert.ok(ONBOARDING_DAYS[6].tickets >= 3);
  assert.equal(ONBOARDING_DAYS.reduce((a, d) => a + d.credits, 0), 13000);
  assert.equal(ONBOARDING_DAYS.reduce((a, d) => a + d.tickets, 0), 14);
});
check('복귀 보상: 7일 이상 미접속만', () => {
  const now = Date.UTC(2026, 0, 20);
  assert.equal(comebackEligible(now - 7 * 86400e3, now), true);
  assert.equal(comebackEligible(now - 6 * 86400e3, now), false);
  assert.equal(comebackEligible(NaN, now), false);
  assert.deepEqual(COMEBACK_REWARD, { credits: 3000, data_shards: 300, propellant: 2000, tickets: 5 });
  // 기존 사용자 보전: 구 가입 보상(500/0/1000/티켓3)과의 차액
  assert.deepEqual(starterTopup({ credits: 500, data_shards: 0, propellant: 1000 }),
    { credits: 9500, data_shards: 800, propellant: 7000, tickets: 7 });
  // 새 가입 보상을 받은 사용자는 차액 0 (이중 지급 방지)
  assert.deepEqual(starterTopup({ credits: 10000, data_shards: 800, propellant: 8000 }),
    { credits: 0, data_shards: 0, propellant: 0, tickets: 0 });
});
check('탐사단 입력 검증', () => {
  assert.equal(validateGuildInput({ name: '별빛 탐사단', emblem: 'nova' }).ok, true);
  assert.equal(validateGuildInput({ name: 'a' }).ok, false);
  assert.equal(validateGuildInput({ name: '<script>' }).ok, false);
  assert.equal(validateGuildInput({ name: '운영자모임' }).ok, false);
  assert.equal(validateGuildInput({ name: '정상 이름', emblem: 'hack' }).ok, false);
  assert.equal(validateGuildInput({ name: '정상 이름' }).emblem, 'star');
  assert.ok(GUILD_CREATE_COST > 0 && GUILD_MAX_MEMBERS === 30);
});
check('스키마: 강화·탐사단·복귀 컬럼 멱등', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /ADD COLUMN IF NOT EXISTS enhance_level/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS guilds/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS guild_members/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS guild_posts/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS rocket_enhance_attempts/);
  assert.match(schema, /ADD COLUMN IF NOT EXISTS last_active_at/);
});

check('REVIEW100: 볼륨 설정 검증', () => {
  assert.deepEqual(sanitizeSettings({ sfxVol: 40, musicVol: 0 }), { sfxVol: 40 });
  assert.deepEqual(sanitizeSettings({ sfxVol: 101, musicVol: -1 }), {});
  assert.deepEqual(sanitizeSettings({ sfxVol: '50' }), { sfxVol: 50 });
});
check('REVIEW100: 거래소 서버 검색·필터·정렬 쿼리', () => {
  const q = planetMarketListQuery(61, 0, { q: 'kepler', rarity: 'epic', origin: 'observed', sort: 'priceLow' });
  assert.match(q.query, /ILIKE/);
  assert.match(q.query, /rarity_tier = /);
  assert.match(q.query, /price_credits ASC/);
  assert.equal(q.params[q.params.length - 2], 61);
  assert.throws(() => planetMarketListQuery(21, 0, { rarity: 'hack' }), e => e.status === 400);
  assert.throws(() => planetMarketListQuery(21, 0, { sort: 'hack' }), e => e.status === 400);
});
check('REVIEW100: 별명 검증', () => {
  assert.equal(sanitizeCaptainName('  별빛   탐사대장 ', 'a@b.c', {}), '별빛 탐사대장');
  assert.equal(sanitizeCaptainName('<script>', 'a@b.c', {}), null);
  assert.equal(sanitizeCaptainName('x'.repeat(41), 'a@b.c', {}), null);
});

console.log(`\n${passed} checks passed`);


// 항행 시간: 몇 초 ~ 최대 48시간, 로켓 속도로 단축, 우주 날씨 랜덤
check('voyage near planet is seconds', () => assert.ok(voyageBaseSec(4.24, 'common') < 3600));
check('voyage far planet capped at 48h', () => assert.ok(voyageBaseSec(100000, 'legendary') <= VOYAGE_MAX_SEC));
check('voyage min floor', () => assert.ok(voyageDurationSec(0.01, 'common', 10, 0.01).sec >= VOYAGE_MIN_SEC));
check('voyage faster rocket is shorter', () =>
  assert.ok(voyageDurationSec(124, 'rare', 1.52, 0.5).sec < voyageDurationSec(124, 'rare', 1, 0.5).sec));
check('voyage warp window much shorter', () =>
  assert.ok(voyageDurationSec(580, 'epic', 1, 0.01).sec < voyageDurationSec(580, 'epic', 1, 0.5).sec / 5));
check('voyage events cover range', () => {
  assert.equal(rollVoyageEvent(0.01).id, 'warp_window');
  assert.equal(rollVoyageEvent(0.99).id, 'deep_turbulence');
});
console.log('voyage checks passed');


// 우주정거장
check('station speed grows with level', () => {
  assert.equal(stationSpeedFactor(0), 1);
  assert.ok(stationSpeedFactor(5) > stationSpeedFactor(1));
  assert.equal(stationSpeedFactor(99), stationSpeedFactor(STATION_MAX_LEVEL));
});
check('station time cut pct', () => {
  assert.equal(stationTimeCutPct(1), 9);
  assert.equal(stationTimeCutPct(5), 33);
});
check('station costs rise and cap', () => {
  assert.ok(stationCost(5).credits > stationCost(1).credits);
  assert.equal(stationCost(6), null);
});
check('station input validation', () => {
  assert.equal(validateStationInput({ name: '오로라 정거장' }).ok, true);
  assert.equal(validateStationInput({ name: 'x' }).ok, false);
  assert.equal(validateStationInput({ name: '<script>' }).ok, false);
});
check('station launch shortens voyage', () =>
  assert.ok(voyageDurationSec(124, 'rare', stationSpeedFactor(5), 0.5).sec
    < voyageDurationSec(124, 'rare', 1, 0.5).sec));
check('station list query searches name and motto, filters level, sorts launches', () => {
  const q = stationListQuery(' 항구% ', 'launches', '3');
  assert.ok(q.text.includes('st.name ILIKE $1 OR st.motto ILIKE $1'));
  assert.ok(!q.text.includes('p.name ILIKE'));
  assert.deepEqual(q.params, ['%항구\\%%', 3]);
  assert.ok(q.text.includes('st.launches DESC'));
  assert.throws(() => stationListQuery('', 'bogus', ''), e => e.status === 400);
  assert.throws(() => stationListQuery('', 'level', '9'), e => e.status === 400);
});
check('station supply and repair scale with level', () => {
  assert.deepEqual(stationSupply(1), { credits: 200, data_shards: 20, propellant: 150 });
  assert.ok(stationSupply(5).credits > stationSupply(1).credits);
  assert.deepEqual(stationSupply(99), stationSupply(STATION_MAX_LEVEL));
  assert.deepEqual(stationRepair(1), { amount: 20, credits: 350 });
  assert.ok(stationRepair(5).amount > stationRepair(1).amount);
});
check('multiple stations: build cost rises per station and caps at max count', () => {
  assert.equal(STATION_MAX_COUNT, 6);
  assert.deepEqual(stationBuildCost(0), stationCost(1));
  assert.equal(stationBuildCost(1).credits, stationCost(1).credits * 2);
  assert.equal(stationBuildCost(4).credits, stationCost(1).credits * 5);
  assert.equal(stationBuildCost(5).credits, stationCost(1).credits * 6);
  assert.deepEqual(stationBuildCost(99), stationBuildCost(STATION_MAX_COUNT - 1));
});
check('station select deactivates before activating (one-active unique index)', () => {
  const qs = stationSelectQueries('user-1', 'station-2');
  assert.equal(qs.length, 3);
  // 먼저 기존 활성을 끄고(대상 소유 확인 포함), 그다음 대상만 켠다.
  assert.match(qs[0].query, /pg_advisory_xact_lock/);
  assert.match(qs[1].query, /SET is_active = false/);
  assert.match(qs[1].query, /id <> \$2 AND is_active/);
  // 같은 영역 활성만 끈다: 다른 영역 선택이 서로를 끄지 않는다
  assert.match(qs[1].query, /region = \(SELECT region FROM space_stations/);
  assert.match(qs[2].query, /SET is_active = true/);
  assert.match(qs[2].query, /id = \$2/);
  assert.deepEqual(qs.map(q => q.params), [['station-select:user-1'], ['user-1', 'station-2'], ['user-1', 'station-2']]);
  // 한 문장에서 뒤집는 옛 방식은 유일 인덱스에 걸리므로 금지한다.
  for (const q of qs) assert.doesNotMatch(q.query, /is_active = \(id =/);
});
check('stations are per-region: region arg, legacy default, body region', () => {
  assert.equal(stationRegionArg(undefined), null);
  assert.equal(stationRegionArg('solar'), 'solar');
  assert.equal(stationRegionArg('cosmic'), 'cosmic');
  assert.throws(() => stationRegionArg('mars'), e => e.status === 400 && e.code === 'bad_region');
  assert.throws(() => stationRegionArg(3), e => e.status === 400);
  // 영역 도입 전 정거장은 은하수로 이전된 것으로 본다
  assert.equal(stationRegionOf(undefined), 'milkyway');
  assert.equal(stationRegionOf('bogus'), 'milkyway');
  assert.equal(stationRegionOf('galaxies'), 'galaxies');
  // 천체 영역: raw.region 우선, 없으면 섹터 센티넬, 섹터 1~99는 은하수
  assert.equal(bodyRegionOf(100, null), 'solar');
  assert.equal(bodyRegionOf(101, null), 'galaxies');
  assert.equal(bodyRegionOf(102, null), 'cosmic');
  assert.equal(bodyRegionOf(103, null), 'milkyway');
  assert.equal(bodyRegionOf(7, null), 'milkyway');
  assert.equal(bodyRegionOf(7, { region: 'solar' }), 'solar');
  assert.equal(bodyRegionOf(null, '{"region":"cosmic"}'), 'cosmic');
  // 목록 쿼리 영역 필터: 파라미터 순서가 스코프와 겹치지 않는다
  const q = stationListQuery('', 'level', '', false, null, 'solar');
  assert.match(q.text, /st\.region = \$3/);
  assert.deepEqual(q.params, [null, null, 'solar']);
  const qt = stationListQuery('', 'level', '', true, 'user-1', 'cosmic');
  assert.match(qt.text, /st\.owner_id = \$3/);
  assert.match(qt.text, /st\.region = \$4/);
  assert.deepEqual(qt.params, [null, null, 'user-1', 'cosmic']);
  assert.throws(() => stationListQuery('', 'level', '', false, null, 'mars'),
    e => e.status === 400);
});
check('multiple stations: active station is picked, else highest level', () => {
  const list = [{ id: 'a', level: 5, is_active: false }, { id: 'b', level: 1, is_active: true }];
  assert.equal(pickActiveStation(list).id, 'b');
  assert.equal(pickActiveStation(list.map(x => ({ ...x, is_active: false }))).id, 'a');
  assert.equal(pickActiveStation([]), null);
});
check('station proximity: nearer planet gets bigger launch bonus', () => {
  assert.ok(Math.abs(angularSeparationDeg(10, 20, 10, 20)) < 1e-9);
  assert.ok(Math.abs(angularSeparationDeg(0, 0, 90, 0) - 90) < 1e-9);
  assert.ok(Math.abs(angularSeparationDeg(350, 0, 10, 0) - 20) < 1e-9);
  assert.equal(angularSeparationDeg(null, 0, 10, 0), null);
  assert.equal(stationProximityFactor(0), 1.30);
  assert.equal(stationProximityFactor(30), 1.22);
  assert.equal(stationProximityFactor(60), 1.14);
  assert.equal(stationProximityFactor(90), 1.07);
  assert.equal(stationProximityFactor(91), 1);
  assert.equal(stationProximityFactor(null), 1);
  assert.ok(stationProximityCutPct(10) > stationProximityCutPct(80));
  // 가까운 정거장(기본+근접)이 먼 정거장(기본만)보다 실제로 빨리 도착한다
  const near = voyageDurationSec(500, 'rare',
    stationSpeedFactor(3) * stationProximityFactor(10), 0.5).sec;
  const far = voyageDurationSec(500, 'rare',
    stationSpeedFactor(3) * stationProximityFactor(170), 0.5).sec;
  assert.ok(near < far);
});
check('leaderboard pagination allows 100 per page', () => {
  const page = parseLimitOffset(new URLSearchParams('limit=100&offset=200'),
    { defaultLimit: 100, maxLimit: 100 });
  assert.deepEqual(page, { limit: 100, offset: 200 });
  const capped = parseLimitOffset(new URLSearchParams('limit=500'),
    { defaultLimit: 100, maxLimit: 100 });
  assert.equal(capped.limit, 100);
});
check('test account email is explicit and ranking query excludes it', () => {
  assert.equal(isTestAccountEmail('test-abc@test.first-light.invalid'), true);
  assert.equal(isTestAccountEmail('space@example.com'), false);
  assert.ok(seasonRankingQuery('2026-01-01', '2026-01-08').query
    .includes("p.email NOT LIKE '%@test.first-light.invalid'"));
});
check('world separation sql matches exact test suffix per viewer', () => {
  assert.ok(isTestEmailSql('p.email').includes("right(lower(p.email), 25) = '@test.first-light.invalid'"));
  assert.ok(sameWorldSql('p.email', true).endsWith('= true)'));
  assert.ok(sameWorldSql('p.email', false).endsWith('= false)'));
  assert.ok(stationListQuery('', 'recent', '', true).text.includes('st.world_is_test = true'));
  assert.ok(stationListQuery('', 'recent', '', false).text.includes('st.world_is_test = false'));
  assert.ok(planetMarketListQuery(21, 0, { isTest: true }).query.includes('= true)'));
  assert.ok(planetMarketListQuery(21, 0, { isTest: false }).query.includes('= false)'));
});
check('stale test cleanup targets only inactive test accounts and all related data', () => {
  const qs = testAccountCleanupQueries();
  const all = qs.map(q => q.query).join('\n');
  assert.equal(TEST_ACCOUNT_INACTIVE_MINUTES, 60);
  assert.equal(TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES, 5);
  assert.equal(TEST_ACCOUNT_CLEANUP_MAX_BATCHES, 20);
  assert.deepEqual(qs[1].params, [null, 60, 100]);
  assert.ok(qs[1].query.includes("interval '1 minute'"));
  assert.ok(!qs[1].query.includes("interval '1 hour'"));
  assert.ok(all.includes("right(lower(p.email), 25) = '@test.first-light.invalid'"));
  assert.ok(all.includes('COALESCE(p.last_active_at, p.last_login_at, p.created_at)'));
  assert.ok(all.includes('FOR UPDATE SKIP LOCKED'));
  assert.ok(all.includes('NOT EXISTS ('));
  assert.ok(all.includes('db.world_is_test = true'));
  assert.ok(all.includes('DELETE FROM discoveries d'));
  assert.ok(all.includes('winning_mission_id'));
  assert.ok(all.includes("b.created_at < now() - ($1::int * interval '1 minute')"));
  for (const table of ['guilds','guild_posts','guild_members','claims','invite_rewards',
    'feedback_reports','space_notes','guestbook_entries','follows','planet_trades',
    'planet_offers','planet_listings','rocket_transfers','rocket_listings','missions',
    'user_rockets','scan_sessions','capture_attempts','event_draws','wallets','ledger',
    'user_telescopes','notifications','season_rewards','user_cosmetics','space_stations',
    'celestial_bodies','profiles']) {
    assert.ok(all.includes(table), table);
  }
  assert.ok(qs[qs.length - 1].query.includes('DELETE FROM profiles'));
  const one = testAccountCleanupQueries({ onlyUserId: '00000000-0000-4000-8000-000000000001', limit: 1 });
  assert.equal(one[1].params[0], '00000000-0000-4000-8000-000000000001');
  assert.equal(one[1].params[2], 1);
});
console.log('station checks passed');


// 우주 유리병 편지 검증
check('note valid', () => assert.equal(validateNoteInput({ body: '안녕, 우주 어딘가의 탐사대장님' }).ok, true));
check('note empty rejected', () => assert.equal(validateNoteInput({ body: '  ' }).ok, false));
check('note too long rejected', () =>
  assert.equal(validateNoteInput({ body: '가'.repeat(NOTE_MAX_LENGTH + 1) }).ok, false));
check('note banned word rejected', () =>
  assert.equal(validateNoteInput({ body: '씨발 이거 봐' }).ok, false));
check('note url rejected', () =>
  assert.equal(validateNoteInput({ body: 'https://example.com 놀러와' }).ok, false));
check('note phone rejected', () =>
  assert.equal(validateNoteInput({ body: '연락해 010-1234-5678' }).ok, false));
check('note limits sane', () => assert.ok(NOTE_DAILY_SEND >= 1 && NOTE_DAILY_RECEIVE >= 1));
console.log('note checks passed');

// BATCH5 검증
check('division bronze start', () => assert.equal(divisionForScore(0).id, 'bronze'));
check('division gold at 1500', () => assert.equal(divisionForScore(1500).id, 'gold'));
check('division next remaining', () => assert.equal(divisionForScore(1400).next.remaining, 100));
check('division master no next', () => assert.equal(divisionForScore(99999).next, null));
check('guild goal tier1 done', () => assert.equal(guildGoalState(10, 3)[0].done, true));
check('guild goal progress capped', () => assert.equal(guildGoalState(999, 999)[2].progress_pct, 100));
check('collection set done', () => assert.equal(collectionSetState({ rockets_all_tiers: 6 })[0].done, true));
check('set bonus full', () => assert.equal(setBonusForEquipped(['lens','sensor','filter','mount','analyzer','antenna']).success_bonus_pct, 3));
check('voyage risk warp', () => assert.equal(voyageRiskLabel(100, 0.05), 'warp'));
check('streak milestone', () => assert.equal(streakMilestone(5).remaining, 2));
console.log('batch5 checks passed');

// 망원경 100종 + 등급 해금 + 아이템 구매 해금
const telescopes = JSON.parse(readFileSync(
  new URL('../web/data/telescopes.json', import.meta.url))).telescopes;
check('망원경 100종: 등급 분포 24/22/20/16/12/6, id·이름 중복 없음', () => {
  assert.equal(telescopes.length, 100);
  assert.equal(new Set(telescopes.map(x => x.id)).size, 100);
  assert.equal(new Set(telescopes.map(x => x.name_ko)).size, 100);
  const byTier = {};
  for (const x of telescopes) byTier[x.tier] = (byTier[x.tier] || 0) + 1;
  assert.deepEqual(byTier, { 1: 24, 2: 22, 3: 20, 4: 16, 5: 12, 6: 6 });
  for (const x of telescopes) {
    assert.ok(x.max_sector >= 1 && x.zoom_max >= 8 && x.grade_bias >= 1, x.id);
    if (x.tier === 6) assert.equal(x.max_sector, 99, x.id);
  }
});
check('장비 아트: 로켓·망원경·아이템 각 100종 파일이 모두 다름', () => {
  for (const [prefix, pad] of [['rocket-v', 3], ['telescope-v', 2], ['item-v', 3]]) {
    const hashes = new Set();
    for (let n = 1; n <= 100; n++) {
      const buf = readFileSync(new URL(
        `../web/assets/${prefix}${String(n).padStart(pad, '0')}.webp`, import.meta.url));
      assert.ok(buf.length > 5000, `${prefix}${n}`);
      hashes.add(createHash('md5').update(buf).digest('hex'));
    }
    assert.equal(hashes.size, 100, prefix);
  }
});
check('망원경 등급 해금: 아래 등급 보유 시에만 열림', () => {
  assert.equal(telescopeTierUnlocked([], 1), true);
  assert.equal(telescopeTierUnlocked([], 2), false);
  assert.equal(telescopeTierUnlocked([1], 2), true);
  assert.equal(telescopeTierUnlocked([1, 2], 4), false);
  assert.equal(telescopeTierUnlocked([1, 2, 3], 4), true);
  assert.equal(telescopeTierUnlocked(null, 3), false);
});
check('아이템 희귀도 해금: 발견 횟수 기준 단조 증가', () => {
  assert.deepEqual(ITEM_RARITY_UNLOCK,
    { common: 0, rare: 5, epic: 15, legendary: 40 });
  assert.equal(itemUnlockDiscoveries('common'), 0);
  assert.equal(itemUnlockDiscoveries('legendary'), 40);
});
check('아이템 구매 가격: 희귀도·효과가 높을수록 비싸고 텔레포트는 제외', () => {
  const mk = (rarity, effect) => ({ id: 'x', category: 'lens', rarity,
    effect_ko: `신호 포착 범위 +${effect}%` });
  assert.ok(itemBuyPrice(mk('rare', 6)).credits > itemBuyPrice(mk('common', 6)).credits);
  assert.ok(itemBuyPrice(mk('epic', 6)).credits > itemBuyPrice(mk('rare', 6)).credits);
  assert.ok(itemBuyPrice(mk('legendary', 6)).credits > itemBuyPrice(mk('epic', 6)).credits);
  assert.ok(itemBuyPrice(mk('common', 20)).credits > itemBuyPrice(mk('common', 5)).credits);
  assert.ok(itemBuyPrice(mk('common', 6)).data_shards >= 1);
  assert.equal(itemBuyPrice({ id: 'teleport_core', category: 'consumable',
    rarity: 'legendary', effect_ko: '' }), null);
  assert.equal(itemBuyPrice(null), null);
});
check('rare ticket cost gates rare discover/launch', () => {
  assert.equal(rareTicketCost(6, 'launch'), 0);
  assert.equal(rareTicketCost(7, 'launch'), 1);
  assert.equal(rareTicketCost(10, 'launch'), 2);
  assert.equal(rareTicketCost(9, 'discover'), 0);
  assert.equal(rareTicketCost(10, 'discover'), 1);
  assert.equal(rareTicketCost(12, 'unknown'), 0);
});
console.log('gear unlock checks passed');

// 재검증 회귀: 티켓 차감 가드
check('티켓 가드: 발사 event_state 무조건 보장 + 스캔 원자 선점 + 기발견 무차감', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(!worker.includes('if (ticketCost > 0) {\n    await sql(env, `INSERT INTO event_state'));
  assert.ok(worker.includes('WITH scanclaim AS'));
  assert.ok(worker.includes('existing_discoverer'));
  assert.ok(worker.includes('tickets_granted: ticketsGranted'));
});
console.log('ticket guard checks passed');
check('텔레포트 구매 라우트가 일반 아이템 구매에 가려지지 않음', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(worker.indexOf("path === '/api/items/teleport/buy'")
    < worker.indexOf('const itemUseMatch'));
});

// 전체 재검토 회귀 (2026-12-25)
check('재검토: 신호 14개까지 포착 가능 + 거래소 total 필터 반영', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(worker.includes('index < 0 || index > 13'));
  const q = planetMarketListQuery(21, 0, { q: 'kepler', rarity: 'epic', origin: 'observed' });
  assert.ok(q.countQuery.includes('ILIKE'));
  assert.ok(q.countQuery.includes('rarity_tier'));
  assert.ok(q.countQuery.includes('b.origin'));
  assert.equal(q.countParams.length, 3);
});
check('재검토: 전초기지 자동 수령·업그레이드는 한 트랜잭션', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const seg = worker.slice(worker.indexOf('async function handleOutpostUpgrade'),
    worker.indexOf('async function handleOutpostCollect'));
  assert.ok(seg.includes('collect_pay AS')); assert.ok(seg.includes("fl_fail('upgrade_failed')")); assert.ok(!seg.includes('await applyGrant'));
});
check('재검토: 시즌 정산 전 도착 정산 + 편지 신고 당사자 제한', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const seg = worker.slice(worker.indexOf('async function settleSeasonWeek'),
    worker.indexOf('async function settlePreviousSeason'));
  assert.ok(seg.indexOf('settleBody') < seg.indexOf('seasonRankingQuery(prev'));
  assert.ok(worker.includes('n.recipient_id = $2::uuid AND n.author_id <> $2::uuid'));
});
console.log('full review regression checks passed');

// 장터 루틴 (2026-12-25): 보관함에서 등록, 장터에서 남의 매물 구매,
// 이벤트 아이템은 탐사 장비에서 살 수 없고 장터 매물로만 산다.
check('장터 루틴: 이벤트·장터 전용 아이템은 직접 구매 가격 없음', () => {
  const mk = obtain => ({ id: 'x', category: 'lens', rarity: 'epic',
    effect_ko: '신호 포착 범위 +6%', obtain });
  assert.equal(itemMarketOnly('event'), true);
  assert.equal(itemMarketOnly('market'), true);
  assert.equal(itemMarketOnly('craft'), false);
  assert.equal(itemBuyPrice(mk('event')), null);
  assert.equal(itemBuyPrice(mk('market')), null);
  assert.ok(itemBuyPrice(mk('craft')).credits > 0);
  assert.ok(itemBuyPrice(mk('discovery')).credits > 0);
});
check('장터 루틴: 아이템 등록 입력 검증', () => {
  assert.deepEqual(
    validateItemListing({ item_id: 'nova_core', quantity: 2, price_credits: 5000 }),
    { itemId: 'nova_core', quantity: 2, price: 5000 });
  assert.equal(validateItemListing({ item_id: 'teleport_core', quantity: 1, price_credits: 100 }), null);
  assert.equal(validateItemListing({ item_id: 'x', quantity: 0, price_credits: 100 }), null);
  assert.equal(validateItemListing({ item_id: 'x', quantity: 1000, price_credits: 100 }), null);
  assert.equal(validateItemListing({ item_id: 'x', quantity: 1, price_credits: 9 }), null);
  assert.equal(validateItemListing({ item_id: 'x', quantity: 1.5, price_credits: 100 }), null);
  assert.equal(validateItemListing(null), null);
});
check('장터 루틴: 탐사권 기본 목록은 내 매물 포함, mine=1은 내 것만', () => {
  const all = planetMarketListQuery(21, 0, { viewerId: 'me' });
  assert.ok(!all.query.includes('pl.seller_id <>'));
  assert.ok(!all.countQuery.includes('pl.seller_id <>'));
  assert.deepEqual(all.countParams, []);
  const mine = planetMarketListQuery(21, 0, { viewerId: 'me', mineOnly: true });
  assert.ok(mine.query.includes('pl.seller_id = $1'));
  assert.deepEqual(mine.countParams, ['me']);
  assert.ok(all.query.includes('(pl.seller_id = $1) DESC'));
  assert.deepEqual(all.params, ['me', 21, 0]);
  const searchMine = planetMarketListQuery(21, 0, { viewerId: 'me', q: '내 매물' });
  assert.ok(searchMine.query.includes('pl.seller_id = $1'));
  assert.deepEqual(searchMine.countParams, ['me']);
});
check('장터 루틴: 내 매물 표시·취소, 내 매물 구매 거부', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 서버 기본 목록(로켓·아이템)은 내 매물을 제외하지 않는다
  assert.ok(worker.includes('AND (rl.seller_id = $3 OR NOT ${mineOnly})'));
  assert.ok(worker.includes('AND (il.seller_id = $1 OR NOT ${mineOnly})'));
  assert.ok(!worker.includes("seller_id ${mineOnly ? '=' : '<>'}"));
  // 내 매물 구매는 세 종류 모두 서버에서 own_listing으로 거부한다
  assert.ok(worker.includes("seller[0].seller_id === user.id"));
  assert.ok(worker.includes("rows0[0].seller_id === user.id"));
  assert.equal((worker.match(/own_listing/g) || []).length >= 6, true);
  // 장터 화면: 내 매물은 취소 버튼, 구매·제안은 내 매물에서 숨긴다
  assert.ok(index.includes("const mine=mode==='sell'||!!l.is_mine;"));
  assert.ok(index.includes('data-cancel-item-listing'));
  assert.ok(index.includes('data-pm-cancel'));
  assert.ok(index.includes("b.onclick=()=>marketAction('cancel',b.dataset.cancelListing)"));
  assert.ok(index.includes('내 매물까지 함께 보여줍니다'));
});
check('장터 루틴: 서버·스키마·화면 연결', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(worker.includes("path === '/api/market/items'"));
  assert.ok(worker.includes('buy_item_listing($1, $2)'));
  assert.ok(worker.includes("'market_only'"));
  assert.ok(worker.includes('parseMineParam(url.searchParams)'));
  assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS item_listings'));
  assert.ok(schema.includes('CREATE OR REPLACE FUNCTION buy_item_listing'));
  assert.ok(index.includes('거래소 등록'));
  assert.ok(index.includes("itemMarketHTML('buy')"));
  assert.ok(index.includes("itemMarketHTML('sell')"));
  assert.ok(index.includes("marketHTML(true,'sell')"));
  assert.ok(index.includes("planetMarketHTML(true,'sell')"));
  assert.ok(!index.includes('직접 구매도 가능'));
  // 아이템 등록 CTE 괄호 오류(실기기 500) 회귀 방지 + 파라미터 타입 명시
  assert.ok(!worker.includes('RETURNING quantity\n     )\n     ), ins AS'));
  assert.ok(worker.includes('SELECT $2::text, $1::uuid, $3::int, $4::bigint'));
});
console.log('market routine checks passed');

// 통합테스트 (2026-12-25): 전 기능 실측에서 나온 결함 회귀 방지.
check('통합: 공동 목표·수집 세트 보상 수령 연결', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(worker.includes("path === '/api/guilds/goal/claim'"));
  assert.ok(worker.includes("path === '/api/collection/sets/claim'"));
  assert.ok(worker.includes('guild-goal:'));
  assert.ok(worker.includes('collection-set:'));
  assert.ok(index.includes('data-b5-claim'));
  assert.ok(index.includes('b5RewardText'));
});
check('통합: 편지 신고 즉시 숨김·차단 수신자 제한·알림 종류', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(!worker.includes('>= 3`,\n      [noteId, user.id]'));
  assert.ok(worker.includes("'guild_join', 'guild_leader'"));
  assert.ok(index.includes("guild_join:'탐사단 합류'"));
  assert.ok(worker.includes('pg_advisory_xact_lock'));
  assert.ok(worker.includes('discover_refund'));
});
check('통합: 테스트 별명·게스트 이벤트·에너지 표시', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(!index.includes('if(testMode)return true;'));
  assert.ok(index.includes('eventGuest:{tickets:0,free_available:false'));
  assert.ok(index.includes('S.energy?.energy??'));
  assert.ok(!index.includes('S.energy?.current'));
  assert.ok(index.includes('data-tele-more'));
  assert.ok(index.includes('return mine.map(r=>{'));
});
console.log('integration checks passed');

// 출시 전 QA (2026-12-25): P1/P2/P3 회귀 방지
check('QA: missions status=arrived 별칭', () => {
  assert.deepEqual(
    parseMissionStatusParam(new URLSearchParams('status=arrived')),
    ['arrived_won', 'arrived_lost']);
});
check('QA: stations 잘못된 정렬·단계는 400', () => {
  assert.throws(() => stationListQuery('', 'bogus', '', false), e => e.status === 400);
  assert.throws(() => stationListQuery('', 'level', '99', false), e => e.status === 400);
});
check('QA: 헤더·신호·편지·테스트 과제 연결', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('grid-template-columns:minmax(0,auto) minmax(0,1fr) min-content'));
  assert.ok(index.includes('grid-template-areas:"name name" "grade rate"'));
  assert.ok(index.includes("id=\"skipLink\""));
  assert.ok(index.includes('Skip to main content'));
  assert.ok(index.includes('!!S.user?.is_test'));
  assert.ok(!worker.includes('FOR UPDATE OF n SKIP LOCKED')); /* NOTES-01: 빈 풀 500 원인 제거 */
  assert.ok(worker.includes("'note_pool_empty'"));
  assert.ok(worker.includes("'test_discover'") && worker.includes("'test_launch'"));
  assert.ok(!worker.includes("'test_trial_only'"));
  assert.ok(!index.includes('status=arrived&') && !index.includes("status=arrived'"));
  assert.ok(!index.includes('Date.now()-3600e3'));
});
console.log('prelaunch QA checks passed');

// 수정 후 재검증 QA (2026-12-25): NOTES-01·EN-02/03·배너·폼·게스트 정거장·자동 연출 강등
check('재검증 QA: 유리병 건지기 원자 UPDATE·빈 풀 코드', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(worker.includes('claimed AS ('));
  assert.ok(worker.includes("code: 'note_pool_empty'"));
  assert.ok(worker.includes("code: 'note_daily_limit'"));
});
check('재검증 QA: EN 신호 겹침·툴팁·순위 배너·폼 검증·자동 강등 제거', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(index.includes('html[lang="en"] .sig-grade .dots{display:none}'));
  assert.ok(index.includes("'Switch to Korean'"));
  assert.ok(!index.includes("'한국어로 전환'"));
  assert.ok(index.includes('rank-test-banner'));
  assert.ok(index.includes('id="guildNameError"') && index.includes('id="stationNameError"'));
  assert.ok(index.includes('<form id="guildPostForm" novalidate'));
  assert.ok(index.includes('<form id="stationBuildForm" novalidate'));
  assert.ok(!index.includes("S.settings.effects='reduced';saveSettings();\n   B5.reduceFx=true"));
  assert.ok(index.includes("document.body.classList.remove('b5-low-fps')"));
  assert.ok(index.includes('S.obsCompare=null;document.querySelectorAll'));
});
console.log('reverify QA checks passed');

// 3기기 통합 QA (2026-12-26): SIG·NOTES·HDR·PLANET·LAUNCH·AUTH·TEST-DATA·P3
check('3기기 QA: 유리병 잠금 파라미터 분리·ETA 5분 상한·테스트 이름 접미사', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(!worker.includes("hashtext('note-send:' || $1::text)"));
  assert.ok(!worker.includes("hashtext('guild-join:' || $2::text)"));
  assert.ok(worker.includes("hashtext($4::text)") && worker.includes("'note-send:' + user.id"));
  assert.ok(index.includes('sec=Math.min(sec,300)'));
  assert.ok(!index.includes('최대 30분') && !index.includes('at most 30 minutes'));
  assert.ok(index.includes('최대 5분'));
  const suffixed = testNameSuffix('SUNSET', 20);
  assert.ok(suffixed.startsWith('SUNSET-') && [...suffixed].length <= 20);
  assert.ok([...testNameSuffix('가'.repeat(30), 16)].length <= 16);
});
check('3기기 QA: 신호 3행·태블릿 헤더·행성 펼침·inert·순위/칩 줄바꿈', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  assert.ok(index.includes('grid-template-areas:"name name" "grade grade" "rate rate"'));
  assert.ok(index.includes('grid-template-areas:"brand actions" "nav actions"'));
  assert.ok(index.includes('#view-planet .planet-more[open]{position:relative'));
  assert.ok(index.includes('function syncAuthInert()') && index.includes('el.inert=on'));
  assert.ok(index.includes('role="radiogroup"') && index.includes('aria-checked="${c===category}"'));
  assert.ok(index.includes('S.guildNameError'));
  assert.ok(schema.includes('guilds_real_name_lower_key'));
  assert.ok(schema.includes('space_stations_real_name_lower_key'));
  assert.ok(!schema.includes('CREATE UNIQUE INDEX IF NOT EXISTS guilds_name_lower_key'));
  assert.ok(!schema.includes('CREATE UNIQUE INDEX IF NOT EXISTS space_stations_name_lower_key'));
});
console.log('3-device QA checks passed');

check('v2 재검증: 유리병 신고·차단 CTE 가시성·닉네임 접미사·ETA 날씨 표기', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 데이터 변경 CTE 삽입분은 같은 문장의 일반 count에 보이지 않으므로 RETURNING분을 더한다
  assert.ok(worker.includes('+ (SELECT count(*)::int FROM rep)) AS reported'));
  assert.ok(worker.includes('+ (SELECT count(*)::int FROM ins)) AS blocked'));
  assert.ok(worker.includes('finalName = testNameSuffix(name, 24)'));
  assert.ok(!index.includes('변동이 없습니다') && !index.includes('No variance'));
  assert.ok(index.includes('우주 날씨 반영 전 예상'));
  assert.ok(index.includes('0.05~2.3배') || index.includes('0.05–2.3'));
  assert.ok(index.includes('rt.loading') && index.includes('loaded:false'));
  assert.ok(index.includes('.fx-plate{max-width:100%;white-space:normal!important'));
  assert.ok(index.includes('#view-planet .real-story p{display:block!important'));
});

check('최종 검증: 테스트 세션 격리·태블릿 계정명·EN 라벨·a11y·정거장 라벨', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const tid = '00000000-0000-4000-8000-0000000000aa';
  // 순위: 테스트 세계는 테스트 계정끼리 공유, 실계정 세계와만 분리
  assert.ok(!leaderboardScopeSql({ id: tid, email: 't@test.first-light.invalid' })
    .includes('p.id ='));
  assert.ok(!leaderboardScopeSql({ id: tid, email: 'a@example.com' }).includes('p.id ='));
  assert.ok(!leaderboardScopeSql(null).includes('p.id ='));
  // 장터: 테스트 계정끼리 매물 공유 (실계정과는 sameWorldSql로 분리)
  assert.equal(testSessionMarketScope(true, false), '');
  assert.equal(testSessionMarketScope(true, true), '');
  assert.equal(testSessionMarketScope(false, false), '');
  const pm = planetMarketListQuery(21, 0, { isTest: true, viewerId: tid });
  assert.ok(!pm.query.includes('test session isolation'));
  const pmMine = planetMarketListQuery(21, 0, { isTest: true, viewerId: tid, mineOnly: true });
  assert.ok(!pmMine.query.includes('test session isolation'));
  const st = stationListQuery('', 'recent', '', true, tid);
  assert.ok(st.text.includes('st.owner_id = $3'));
  assert.deepEqual(st.params, [null, null, tid]);
  assert.ok(!stationListQuery('', 'recent', '', false, tid).text.includes('st.owner_id = $3'));
  assert.ok(!worker.includes('vm.guild_id = g.id AND vm.user_id = $2'));
  assert.ok(worker.includes('shouldRunTestCleanup(Date.now(), lastTestCleanupAt)'));
  // CSS 최종 보정 블록이 뒤쪽 규칙보다 뒤에 있다
  const finalCss = index.indexOf('최종 검증 보정 (2026-12-26)');
  assert.ok(finalCss > index.lastIndexOf('header .captain{display:none!important}'));
  assert.ok(index.includes('header .captain[hidden]{display:none!important}'));
  assert.ok(index.includes('html[lang="en"] #view-ranking .rank-sort{'));
  assert.ok(index.includes('header .main-nav button{min-width:44px;min-height:44px}'));
  assert.ok(index.includes('#tabbar button{font-size:11px!important'));
  assert.ok(index.includes('.sector-badge-main small{font-size:11px!important'));
  assert.ok(index.includes('.sector-badge-name em{font-size:11px!important'));
  assert.ok(index.includes('declutterStationLabels'));
  assert.ok(index.includes('station-dot-name'));
  assert.ok(index.includes('테스트 세계 전용 순위입니다'));
});

check('테스트 계정 TTL: 전 API 기회 정리·외부 스케줄러·안내 문구', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  const workflow = readFileSync(
    new URL('../.github/workflows/test-account-cleanup.yml', import.meta.url), 'utf8');
  assert.equal(shouldRunTestCleanup(60_000, 0), true);
  assert.equal(shouldRunTestCleanup(59_999, 0), false);
  assert.ok(worker.includes("path !== '/api/internal/cleanup-test-accounts'"));
  assert.ok(worker.includes("method === 'POST' && path === '/api/internal/cleanup-test-accounts'"));
  assert.ok(!worker.includes("path === '/api/stations' || path === '/api/guilds'"));
  assert.ok(worker.includes('TEST_ACCOUNT_INACTIVE_MINUTES * 60_000'));
  assert.ok(worker.includes('TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES * 60_000'));
  assert.ok(workflow.includes('cron: "*/15 * * * *"'));
  assert.ok(workflow.includes('/api/internal/cleanup-test-accounts'));
  assert.ok(schema.includes('profiles_test_cleanup_idx'));
  assert.ok(schema.includes("b.world_is_test = true"));
  assert.ok(index.includes('1시간 동안 활동이 없으면 데이터가 모두 삭제'));
  assert.ok(index.includes('1 hour of inactivity deletes and resets all test data'));
});

// 정리 엔드포인트·기회 트리거 실측: Neon HTTP만 목으로 대체한다.
{
  const originalFetch = globalThis.fetch;
  let cleanupCalls = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    cleanupCalls++;
    const deleted = cleanupCalls === 1 ? 2 : 1;
    return new Response(JSON.stringify({
      results: body.queries.map((_, i) => ({
        rows: i === body.queries.length - 1
          ? Array.from({ length: deleted }, (_, n) => ({ id: String(n) }))
          : [],
      })),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const env = { DATABASE_URL: 'postgres://user:pass@example.invalid/db' };
    let waited = null;
    const configRes = await workerDefault.fetch(
      new Request('https://example.invalid/api/config'), env,
      { waitUntil: p => { waited = p; } });
    assert.equal(configRes.status, 200);
    await waited;
    assert.equal(cleanupCalls, 1);
    const cleanupRes = await workerDefault.fetch(
      new Request('https://example.invalid/api/internal/cleanup-test-accounts',
        { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.10' } }),
      env, { waitUntil: () => {} });
    assert.equal(cleanupRes.status, 200);
    assert.deepEqual(await cleanupRes.json(),
      { ok: true, deleted: 1, inactive_minutes: 60 });
    assert.equal(cleanupCalls, 2);
    passed++;
    console.log('ok - 테스트 계정 TTL 정리 엔드포인트·기회 트리거');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 배치 드레인 실측: 첫 배치 100개가 가득 차면 다음 배치까지 실행한다.
{
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    const deleted = calls === 1 ? 100 : 3;
    return new Response(JSON.stringify({
      results: body.queries.map((_, i) => ({
        rows: i === body.queries.length - 1
          ? Array.from({ length: deleted }, (_, n) => ({ id: String(n) }))
          : [],
      })),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const deleted = await cleanupStaleTestAccounts(
      { DATABASE_URL: 'postgres://user:pass@example.invalid/db' });
    assert.equal(deleted, 103);
    assert.equal(calls, 2);
    passed++;
    console.log('ok - 테스트 계정 TTL 배치 드레인');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

check('출시 점검: 거래·항행·계정·멱등성 회귀 방지', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  const terms = readFileSync(new URL('../web/terms.html', import.meta.url), 'utf8');
  const privacy = readFileSync(new URL('../web/privacy.html', import.meta.url), 'utf8');
  assert.ok(!worker.includes('RETURNING quantity\n)\n), ins AS'));
  assert.ok(worker.includes("pg_advisory_xact_lock(hashtext('item-own:'"));
  assert.ok(worker.includes("already_owned_unique: [409"));
  assert.ok(schema.includes("RAISE EXCEPTION 'already_owned_unique'"));
  assert.ok(worker.includes("right(lower(p.email), 28)"));
  assert.ok(worker.includes("path === '/api/auth/delete-account'"));
  assert.ok(index.includes("id=\"deleteAccountBtn\""));
  assert.ok(index.includes("textInputDialog"));
  assert.ok(index.includes("renderBanner._expiryRefreshAt"));
  assert.ok(index.includes("pollMissionsInFlight"));
  assert.ok(index.includes("huntLoadToken"));
  assert.ok(index.includes("S.planetReq"));
  assert.ok(!index.includes('fl-rank:'));
  assert.ok(index.includes("nextOffset"));
  assert.ok(index.includes("launchPropellantCost()"));
  assert.ok(index.includes("rocketEnhanceSpeedFactor"));
  assert.ok(index.includes("pendingKey(scope)"));
  assert.ok(index.includes("idempotency_key:pendingKey(buildScope)"));
  assert.ok(index.includes("e.code!=='idempotency_key_reused'"));
  assert.ok(!terms.includes('다른 가입 방식'));
  assert.ok(!privacy.includes('이메일 가입을 이용하는 경우'));
  assert.ok(privacy.includes('테스트 계정은 로그아웃 시 즉시'));
  assert.ok(!/-\$\d/.test(worker));
  assert.ok(index.includes('.scope-full .scope-wrap{width:100vw;height:100dvh;max-height:none'));
  // 잠금 hashtext의 $n::text는 파라미터를 text로 고정해 uuid 비교가 42883으로 죽는다.
  // uuid 파라미터는 반드시 $n::uuid::text로 캐스트한다 (라이브 EXPLAIN으로 확인).
  assert.ok(!/hashtext\('(?:station-build|item-buy|item-own|launch-user|body|rocket|event-rocket):' \|\| \$\d+::text/.test(worker));
  assert.ok(worker.includes("hashtext('station-build:' || $1::uuid::text)"));
  assert.ok(worker.includes("hashtext('item-buy:' || $1::uuid::text"));
  assert.ok(!worker.includes("'outpost_upgrade', $1::text"));
  assert.ok(!worker.includes("'station_repair', $2::text"));
});

check('전 기능 라이브 테스트 결함 회귀 방지', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  // buy_item_listing OUT 파라미터(item_id 등)와 컬럼명 충돌 42702 방지
  assert.ok(schema.includes('#variable_conflict use_column'));
  assert.ok(schema.includes('WHERE i.user_id = p_buyer_id AND i.item_id = v_listing.item_id'));
  // 테스트 발사 멱등성: reward_grants 유니크 키 + 재전송 시 deduplicated
  assert.ok(worker.includes('test-launch:${user.id}:${idempotencyKey}'));
  assert.ok(worker.includes('replayTestLaunch'));
  assert.ok(worker.includes("source = 'test_launch'"));
  // 테스트 카운터 일관성 (summary/도감/업적/패스/발견 목록)
  assert.ok(worker.includes("reason = 'test_launch')) AS missions_count"));
  assert.ok(worker.includes("l.reason = 'test_discover'"));
  assert.ok(worker.includes('next_cursor, server_time: serverTime'));
  // 강화 비UUID 400, 설정 병합, 편지 읽음 404, 방명록 GET
  assert.ok(worker.includes('rockets\\/([^/]+)\\/enhance'));
  assert.ok(worker.includes('...sanitizeSettings(parseJsonObject(existingRows[0]?.settings))'));
  assert.ok(worker.includes("'note_not_found'"));
  assert.ok(worker.includes("method === 'GET' && userGuestbookMatch"));
  // 테스트 세계 공유, 실계정 세계와는 이메일 월드 검사로 분리
  assert.ok(worker.includes('isTestAccountEmail(seller[0].email) !== isTestUser(user)'));
  assert.ok(worker.includes('isTestAccountEmail(rows0[0].email) !== isTestUser(user)'));
});

check('QA P2/P3 잔여 회귀 방지', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 설정 무효값은 조용히 버리지 않고 400 (알려진 키만, 레거시 키는 무시)
  assert.deepEqual(invalidSettingsKeys({ sfxVol: 999 }), ['sfxVol']);
  assert.deepEqual(invalidSettingsKeys({ sfxVol: 1e308 }), ['sfxVol']);
  assert.deepEqual(invalidSettingsKeys({ sfxVol: 50, theme: 'deep', sound: true }), []);
  assert.deepEqual(invalidSettingsKeys({ theme: 'hack', sound: 'yes' }), ['theme', 'sound']);
  assert.deepEqual(invalidSettingsKeys({ largeText: true, fontScale: 9 }), []);
  assert.ok(worker.includes("설정값이 올바르지 않습니다: ${invalidKeys.join(', ')}"));
  // 없는 station_id는 내 정거장으로 대체하지 않고 404
  assert.ok(worker.includes("throw new HttpError(404, 'station_not_found', '정거장을 찾을 수 없습니다.')"));
  assert.ok(!worker.includes("400, 'bad_station', '정거장 식별자가 올바르지 않습니다.'"));
  // 없는 rocket_id + 정상 가격은 bad_price가 아니라 rocket_not_found
  const rocketCreate = worker.slice(worker.indexOf('async function handleMarketCreate'));
  assert.ok(rocketCreate.indexOf("'rocket_not_found'") < rocketCreate.indexOf("'bad_price'"));
  // 테스트 항행이 /api/my/missions 목록에도 나온다 (요약·배너·보관함 칩 일치)
  assert.ok(worker.includes("g.source = 'test_launch'"));
  assert.ok(worker.includes("'arrived_won'"));
  // 방명록 클라이언트 한도 = 서버 한도 120
  assert.equal(GUESTBOOK_MAX_LENGTH, 120);
  assert.ok(index.includes('id="gbInput" maxlength="480" data-grapheme-max="120"'));
  assert.ok(!index.includes('최대 300자'));
  assert.ok(!index.includes('up to 300 characters'));
  // 조사: 테마를 / 로켓을, 을(를) 표기 잔존 없음
  assert.ok(index.includes('function koObjectParticle'));
  assert.ok(!index.includes('을(를)'));
  // 성공 토스트가 이전 오류 토스트를 교체한다
  assert.ok(index.includes('notice(c.built,{replace:true})'));
  assert.ok(index.includes('koRoParticle(name)'));
  // 정거장 점 라벨: 20자 이름 줄바꿈 허용 + 클릭 최상단
  assert.ok(index.includes('#view-station .station-dot>*{pointer-events:none}'));
  assert.ok(index.includes('max-width:min(216px,68vw)'));
  // 테스트 세션 장터 등록 문구는 격리 사실을 알린다
  assert.ok(index.includes('테스트 세계의 다른 테스트 계정이 구매할 수 있으며'));
});

check('전수 재검토: 입력 검증 (NUL/제어/RLO/제로폭/이모지/소수/타입)', () => {
  assert.equal(hasUnsafeText('정상 이름'), false);
  assert.equal(hasUnsafeText('a\u0000b'), true);
  assert.equal(hasUnsafeText('a\u001fb'), true);
  assert.equal(hasUnsafeText('a\u202eb'), true);
  assert.equal(hasUnsafeText('a\u200bb'), true);
  assert.equal(hasUnsafeText('줄바꿈\n허용', { allowNewline: true }), false);
  assert.equal(graphemeLength('👨‍👩‍👧‍👦'.repeat(3)), 3);
  assert.equal(graphemeSlice('a👨‍👩‍👧‍👦b', 2), 'a👨‍👩‍👧‍👦');
  assert.equal(strictInt('5000'), 5000);
  assert.equal(strictInt(5000), 5000);
  for (const v of [1.5, '1.5', true, null, [], {}, '0x10', '1e3', '']) assert.equal(strictInt(v), null);
  assert.equal(validateNickname('x'.repeat(25)).ok, false);
  assert.equal(validateNickname(123).ok, false);
  assert.equal(validateStationInput({ name: '정상', motto: 'x'.repeat(81) }).ok, false);
  assert.equal(validateStationInput({ name: 123 }).ok, false);
  assert.equal(sanitizeCaptainName('x'.repeat(25)), null);
  assert.ok(sanitizeCaptainName('x'.repeat(24)));
  assert.deepEqual(invalidSettingsKeys({ unknownKey: 1 }), ['unknownKey']);
});
check('전수 재검토: station_id 빈값/null 거부, 없음은 폴백', () => {
  assert.equal(stationIdArg({}), null);
  assert.throws(() => stationIdArg({ station_id: '' }), e => e.status === 400);
  assert.throws(() => stationIdArg({ station_id: null }), e => e.status === 400);
  assert.throws(() => stationIdArg({ station_id: 123 }), e => e.status === 400);
  assert.throws(() => stationIdArg({ station_id: 'nope' }), e => e.status === 400);
  assert.equal(stationIdArg({ station_id: '123e4567-e89b-12d3-a456-426614174000' }),
    '123e4567-e89b-12d3-a456-426614174000');
});
check('전수 재검토: HEAD/405 허용 메서드 + mine 파라미터', () => {
  assert.deepEqual(allowedMethodsForPath('/api/shop'), ['GET', 'HEAD', 'OPTIONS']);
  assert.ok(allowedMethodsForPath('/api/settings').includes('PUT'));
  assert.deepEqual(allowedMethodsForPath('/api/nope'), []);
  assert.equal(parseMineParam(new URLSearchParams('')), false);
  assert.equal(parseMineParam(new URLSearchParams('mine=1')), true);
  assert.throws(() => parseMineParam(new URLSearchParams('mine=yes')), e => e.status === 400);
});
check('전수 재검토: 클라이언트 계약 (제목/섹터/줌/등급카드/토스트/이력칩)', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(index.includes("shop:'탐사 장비'"));
  assert.ok(index.includes('menuHeadHTML(catT().title)'));
  assert.ok(index.includes('Array.from({length:r.sectorCount}'));
  assert.ok(index.includes('data-sector-locked'));
  assert.ok(index.includes('loadingSkeletonHTML'));
  assert.ok(index.includes('loginGateHTML'));
  assert.ok(index.includes('collection-grade-icon'));
  assert.ok(index.includes('보관함 등급 카드 입체 전면 개선'));
  // 도감 메달리온 리뉴얼: 모바일 4열×3행으로 12등급 한눈에, 진행 링·리본 유지
  assert.ok(index.includes('보관함 도감 메달리온 리뉴얼'));
  assert.ok(index.includes('class="cg-medallion"'));
  assert.ok(index.includes('--pct:'));
  assert.ok(index.includes('.collection-grades{grid-template-columns:repeat(4,minmax(0,1fr));gap:7px}'));
  assert.ok(index.includes('conic-gradient(from -90deg'));
  // 모바일 목록 모드도 조준 모드와 같은 2열 카드 (1열 리스트 금지)
  assert.ok(index.includes('body[data-hunt-mode="list"] .signals{\n  grid-template-columns:repeat(2,minmax(0,1fr))'));
  assert.ok(index.includes('histCounts'));
  assert.ok(index.includes('validPriceInput'));
  assert.ok(!index.includes('inputmode="decimal" min="10" step="10" inputmode='));
  assert.ok(index.includes('planetBackBtn'));
  assert.ok(worker.includes('bad_json'));
  assert.ok(worker.includes('PUBLIC_API'));
  assert.ok(worker.includes('deleteTestAccountFully'));
});

check('로그인: Google 버튼 로딩 자리·타임아웃·재시도 + 테스트 안내 위치', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 스크립트가 늦거나 멈춰도 빈칸이 아니라 로딩 자리가 보인다
  assert.ok(index.includes('id="googleBtnLoading"'));
  assert.ok(index.includes('Google 로그인 불러오는 중…'));
  assert.ok(index.includes("googleAuthState='loading'"));
  assert.ok(index.includes("new Error('google_timeout')"));
  assert.ok(index.includes('showGoogleError()'));
  // 재시도는 멈춘 요청과 합쳐지지 않게 URL을 바꿔 다시 불러온다
  assert.ok(index.includes('?retry='));
  // renderButton 조용히 실패(iframe 없음)도 오류로 전환
  assert.ok(index.includes("wrap.querySelector('iframe')"));
  // 테스트 계정 안내는 상단이 아니라 테스트 버튼 하위에만 있다
  assert.ok(index.includes('authSub:"Google 계정으로 로그인하거나, 테스트 계정으로 바로 체험해 주세요."'));
  const btnAt = index.indexOf('id="testAuthBtn"');
  const noteAt = index.indexOf('id="testAuthNote"');
  assert.ok(btnAt > 0 && noteAt > btnAt);
});

check('로그인: X 닫기 — 모달 display는 .on일 때만 flex', () => {
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 무조건 display:flex 규칙이 기본 display:none을 덮으면 닫아도 모달이
  // 계속 떠서 X·Esc·배경 클릭이 무반응으로 보인다 (2026-12-26 실기기 신고)
  assert.ok(!index.includes('.modal-back,.help-back,.confirm-back,.profile-back{display:flex'));
  assert.ok(!index.includes('#discoverReveal{display:flex'));
  assert.ok(index.includes('.modal-back.on,.help-back.on,.confirm-back.on,.profile-back.on{display:flex'));
  assert.ok(index.includes('.modal-back:not(.on),.help-back:not(.on),.confirm-back:not(.on),.profile-back:not(.on){display:none}'));
  assert.ok(index.includes('#discoverReveal.on{display:flex'));
  assert.ok(index.includes('#discoverReveal:not(.on){display:none}'));
  // X 핸들러와 필수 게이트에서 X 숨김은 그대로 유지
  assert.ok(index.includes("$('authClose').onclick=()=>{if(authRequired&&!S.user)return;closeAuth()}"));
  assert.ok(index.includes('#authModal.required #authClose{display:none}'));
});

check('최종 베타: 정리 SQL 괄호·UUID 캐스트·테스트 세계 공유·튜토리얼', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  for (const q of testAccountCleanupQueries({})) {
    const open = (q.query.match(/\(/g) || []).length;
    const close = (q.query.match(/\)/g) || []).length;
    assert.equal(open, close, q.query.slice(0, 80));
  }
  assert.ok(worker.includes("hashtext('refine:' || $1::uuid::text)"));
  assert.ok(worker.includes("'test-nickname:' || l.user_id::text"));
  assert.ok(worker.includes('runTestPlanetTrade'));
  assert.ok(worker.includes("body.all === true"));
  assert.ok(worker.includes('ur.enhance_level'));
  assert.ok(worker.includes('rocket_listed'));
  assert.ok(index.includes('.confirm-back{z-index:260!important}'));
  assert.ok(index.includes('.tour-card{background:linear-gradient(160deg,#1c2739'));
  assert.ok(!index.includes('b5-tour-hint'));
  assert.ok(!index.includes('class="tour-progress"'));
  assert.ok(index.includes('data-notif-more'));
  assert.ok(index.includes('data-gb-more'));
  assert.ok(index.includes('guild_join'));
  assert.ok(!index.includes('다른 체험자·실계정에게 보이지 않으며'));
  // 튜토리얼 1단계: 내부 스크롤 컨테이너를 굴리고 카드 좌표를 반드시 배치
  assert.ok(index.includes('positionTour._scrollStep'));
  assert.ok(index.includes("n.scrollHeight>n.clientHeight+4"));
  // 실기기: 부드러운 스크롤 재측정 실패 시 카드가 좌측 상단에 붙던 문제
  assert.ok(index.includes("scrollBy({top:dy,behavior:'auto'})"));
  assert.ok(index.includes('if(rect&&(rect.bottom<64||rect.top>vh-64))rect=null;'));
  assert.ok(index.includes('.tour-card{position:absolute;left:12px;right:12px;bottom:'));
  assert.ok(index.includes('[300,900,1800,3200,5000].forEach'));
  assert.ok(index.includes("{passive:true,capture:true}"));
  assert.ok(!index.includes('positionTour._scrolled=false;positionTour()'));
});

check('실계정 발사 SQL: 파라미터 번호에 빈칸이 없다 (42P18 방지)', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const start = worker.indexOf('`WITH locks AS (');
  const end = worker.indexOf('`,', start);
  assert.ok(start > 0 && end > start);
  const query = worker.slice(start, end);
  const used = [...new Set([...query.matchAll(/\$(\d+)\b/g)].map(m => Number(m[1])))]
    .sort((a, b) => a - b);
  // $5(eta)를 빼고 $6부터 쓰면 Postgres가 타입을 정하지 못해
  // 42P18로 모든 실계정 발사가 500이 된다 (2026-12-26 실기기 신고,
  // 라이브 EXPLAIN으로 재현·수정 확인). 1..max 연속이어야 한다.
  assert.deepEqual(used, Array.from({ length: used.length }, (_, i) => i + 1));
  assert.ok(!worker.includes('[user.id, bodyId, rocketId, route, eta,'));
  assert.ok(worker.includes('[user.id, bodyId, rocketId, route, num(planet.distance_ly)'));
});

check('FL-B01~B07 guest board, test banner, grapheme, guest 401, planet view, EN ellipsis, pm accordion', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('guest:true,loaded:true'));
  assert.ok(html.includes('테스트 세계 전용 순위입니다'));
  assert.ok(!html.includes('테스트 세션 전용 순위입니다'));
  assert.ok(html.includes("closest?.('[data-grapheme-max]')"));
  assert.ok(html.includes('S.profile.gbDraft=body'));
  assert.ok(html.includes('if(!S.user){S.weeklyEvent=null;return null}'));
  assert.ok(html.includes('function b5InjectPanels(){\n if(!S.user)return;'));
  assert.ok(html.includes("if(S.route==='planet')document.body.dataset.view='planet'"));
  assert.ok(html.includes('FL-B06'));
  assert.ok(html.includes("S.mineOpen['trade-planets']=true"));
});

check('FL-C01~C03 탐사권 등록 즉시 취소 버튼·섹터 배지 넘침·아코디언 키', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // C01: 201 응답 매물로 내 매물을 먼저 갱신해 취소 버튼을 즉시 노출한다.
  // 전체 새로고침을 기다리면 약 3초 늦었다. 축약형(즉시 판매 경합) 응답은
  // 낙관 표시하지 않고 전체 새로고침으로 맞춘다.
  assert.ok(html.includes('if(d?.listing?.planet_name){'));
  assert.ok(html.includes('S.myPlanetListings=[listed,...(S.myPlanetListings||[])'));
  // C02: 장식 링이 버튼 밖으로 나가면 scrollWidth>clientWidth (EN 1440 486>440)
  assert.ok(!html.includes('right:-46px'));
  assert.ok(html.includes('repeating-radial-gradient(circle at 95px 50%'));
  // C03: 실제 아코디언 키는 trade-planets, planetMarket은 매물 종류 키
  assert.ok(html.includes("S.mineOpen['trade-planets']=true"));
  assert.ok(!html.includes('S.mineOpen.planetMarket=true'));
  assert.ok(html.includes("mineAccordion('trade-planets'"));
});

check('로딩 재시작 방지: SW 업데이트가 페이지를 새로고침하지 않는다', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // controllerchange → location.reload()가 있으면 배포 후 첫 접속마다
  // 로딩 화면이 중간까지 진행된 뒤 처음부터 다시 시작된다
  // (2026-12-26 실기기 신고, 헤드리스 재현으로 확인).
  // HTML 탐색은 네트워크 우선이라 다음 접속에 새 화면이 적용된다.
  assert.ok(!html.includes("addEventListener('controllerchange'"));
  assert.ok(!html.includes('fl-sw-reloaded'));
  assert.ok(html.includes('새 버전이 준비됐습니다. 다음 접속부터 적용됩니다.'));
  const sw = readFileSync(new URL('../web/sw.js', import.meta.url), 'utf8');
  assert.ok(sw.includes("fetch(req, { cache: 'no-store' })"));
});

check('진짜 마지막 베타: 전초기지 수령·테스트 전초기지·탐사권 정리·UI 잔존', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 전초기지 수령: pay CTE는 credits만 반환하므로 id 참조 시 42703으로 항상 500
  assert.ok(!worker.includes('(SELECT id FROM pay)'));
  assert.ok(worker.includes('NOT EXISTS (SELECT 1 FROM pay)'));
  // 테스트 세계 전초기지: claims를 건드리지 않고 test_outpost에 보관
  assert.ok(worker.includes('testOutpostRow'));
  assert.ok(worker.includes("'test-outpost:'"));
  // 테스트 탐사권 거래: 옛 매물/제안 정리 + 시세 기록 + 로열티
  assert.ok(worker.includes('clean_lst'));
  assert.ok(worker.includes('clean_off'));
  assert.ok(worker.includes('INSERT INTO planet_trades'));
  assert.ok(worker.includes('royalty_credits: royalty'));
  assert.ok(!worker.includes('discoverer_bonus: false'));
  assert.ok(worker.includes('discovererBonus > 1'));
  // 카탈로그 tier 필터·장착 메시지 순서·강화 키 사용자 스코프·정거장 단계 가드
  assert.ok(worker.includes('CATALOG_RARITIES[f.tier - 1]'));
  assert.ok(worker.includes('int(mine[0].quantity) >= v.quantity'));
  assert.ok(worker.includes('`enhance:${user.id}:${rawKey}`'));
  assert.ok(worker.includes('expected_level'));
  assert.ok(html.includes('expected_level:mine.level'));
  // UI 잔존
  assert.ok(html.includes('.gb-row .gb-body{word-break:break-word;overflow-wrap:anywhere}'));
  assert.ok(html.includes('.b5-pref-row input[type="checkbox"]:checked'));
  assert.ok(html.includes("gap===1?'point':'points'"));
  assert.ok(html.includes('sec.scrollIntoView'));
});

check('FL-5R-01~03 태블릿 조준경 겹침·EN 내비 넘침·계정명 잘림', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 01: 태블릿 1열 강제는 패널이 1행을 넘쳐 조준경이 신호 카드를 덮는다
  assert.ok(!html.includes('.hunt-grid{grid-template-columns:minmax(0,1fr)!important}'));
  assert.ok(html.includes('FL-5R-01'));
  assert.ok(html.includes('.hunt-grid{grid-template-columns:minmax(290px,360px) minmax(0,1fr)}'));
  // 02: EN 768 EXPLORE/RANKING 56px > 버튼 54px
  assert.ok(html.includes('font-size:11px;letter-spacing:-.05em!important;padding-inline:0'));
  // 03: 계정명 max-width 76px → 102px
  assert.ok(html.includes('header .captain .cap-name{display:block!important;max-width:102px'));
});

check('발사 버튼 → 발사 확정 버튼까지 스크롤', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // confirmBox.offsetTop은 offsetParent(행성 패널) 기준이라 뷰 스크롤
  // 목표가 거의 0이 되어 확정 버튼이 화면 아래에 남았다 (2026-12-26 신고).
  assert.ok(!html.includes('box.offsetTop-70'));
  assert.ok(html.includes('function scrollConfirmLaunchIntoView()'));
  assert.ok(html.includes("btn.scrollIntoView({behavior:REDUCED?'auto':'smooth',block:'end'"));
  assert.ok(html.includes('#confirmLaunchBtn{scroll-margin-bottom:24px}'));
  // 정거장 목록 늦은 도착으로 확인 상자가 길어져도 버튼 위치 유지
  assert.ok(html.includes('S._confirmScrollAt=Date.now()'));
});

check('탐사 장비 보유 자원 바 (크레딧·조각·추진제·티켓)', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 헤더 지갑은 모바일에서 숨겨져 탐사 장비에서 보유 자원을 볼 수 없었다
  // (2026-12-26 신고: "얼마나 살지 알지"). 네 탭 모두 자원 바를 보여준다.
  assert.ok(html.includes('function catalogWalletHTML(override=null)'));
  for (const kind of ['credits', 'data_shards', 'propellant', 'event_ticket'])
    assert.ok(html.includes(`curChip('${kind}'`), kind);
  // 로켓·망원경·아이템 탭(renderCatalog)과 코스메틱 상점(renderShop) 양쪽
  assert.ok(html.includes('${catalogWalletHTML()}\n  ${appliedNowHTML()}'));
  assert.ok(html.includes('${catalogWalletHTML(wallet)}'));
  // 게스트에게는 가짜 0 자원을 보여주지 않는다
  assert.ok(html.includes("if(!S.user)return'';"));
  // 목록 스크롤 중에도 보이게 sticky + 4열 균등
  assert.ok(html.includes('.catalog-wallet{position:sticky;top:8px;z-index:7;display:grid;'));
  assert.ok(html.includes('grid-template-columns:repeat(4,minmax(0,1fr))'));
});

check('자원 값 캐시 없음: DB 최신 지갑을 탐사 장비 진입마다 다시 읽음', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // API 응답은 브라우저 캐시에 물리지 않는다 (서버 no-store + 클라 no-store)
  assert.ok(html.includes("cache:'no-store'"));
  assert.ok(worker.includes("'Cache-Control': 'no-store'"));
  // 카탈로그 응답이 최신 지갑(티켓 포함)을 내려주고 클라가 반영한다.
  // 예전에는 카탈로그가 지갑을 안 줘서 부팅 때 값이 계속 보였다 (2026-12-26 신고).
  assert.ok(worker.includes('wallet: user ? await walletOut(env, user.id) : null'));
  assert.ok(worker.includes('COALESCE(es.tickets, 0) AS event_tickets'));
  assert.ok(html.includes('const freshWallet=id.wallet||rd.wallet;'));
  assert.ok(html.includes('S.wallet={...(S.wallet||{}),...freshWallet};updateHeader()'));
  // 탐사 장비 진입·화면 복귀 시 요약(지갑) 재조회 + 자원 바 재렌더
  assert.ok(html.includes("refreshSummary().then(()=>{if(S.route==='catalog')renderCatalog()})"));
  assert.ok(html.includes("renderBanner();if(S.route==='catalog')renderCatalog()"));
});

check('신규 실계정이 순위에 바로 보임: 옛 순위 캐시·남은 검색어 제거', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 서버 순위는 실계정 전체를 포함한다 (kangson1234567890@gmail.com도 예외 아님).
  const scope = leaderboardScopeSql({ id: 'viewer', email: 'devsunset@gmail.com' });
  assert.ok(scope.includes("right(lower(p.email), 25) = '@test.first-light.invalid') = false"));
  assert.ok(!scope.includes('kangson'));
  // 앱 재실행 시 최대 24시간 된 localStorage 순위 목록을 먼저 보여주면
  // 그 사이 가입한 계정이 순위에 없는 것처럼 보인다 (2026-12-26 신고).
  assert.ok(!html.includes('function readRankCache'));
  assert.ok(!html.includes('function writeRankCache'));
  assert.ok(!html.includes('fl-rank:'));
  // 순위 메뉴 진입 시 이전 검색어로 목록이 걸러진 채 남지 않는다.
  assert.ok(html.includes("if(h==='ranking'){S.rankQ='';enterRanking();return}"));
  // 진입할 때마다 서버 최신 순위를 다시 읽는다.
  assert.ok(html.includes("const d=await api('/api/leaderboard?limit='+RANK_PAGE_SIZE"));
});

check('탐사 영역: 태양계·은하수·외부 은하·거대구조 실제 카탈로그', () => {
  assert.deepEqual(Object.keys(EXPLORE_REGIONS), ['solar', 'milkyway', 'galaxies', 'cosmic']);
  for (const [region, catalog] of Object.entries(KNOWN_UNIVERSE_CATALOG)) {
    assert.ok(catalog.length >= 26, `${region} catalog ${catalog.length}`);
    const ids = new Set(catalog.map(e => e[0]));
    assert.equal(ids.size, catalog.length, `${region} ids unique`);
    for (const entry of catalog) {
      const b = knownUniverseBody(region, entry);
      assert.equal(b.origin, 'observed');
      assert.equal(b.sector_id, EXPLORE_REGIONS[region].sector);
      assert.ok(b.distance_ly > 0 && b.rarity_score > 0);
      assert.ok(b.raw.name_ko && b.raw.type_ko && b.raw.type_en);
    }
  }
  const names = Object.values(KNOWN_UNIVERSE_CATALOG).flat().map(e => e[1]);
  for (const famous of ['Mars', 'Sagittarius A*', 'Andromeda Galaxy (M31)',
    'Cosmic Microwave Background', 'Observable Universe', 'Voyager 1']) {
    assert.ok(names.includes(famous), famous);
  }
  // 태양계 거리는 AU→광년 변환, 은하 바깥은 실제 광년 거리
  const mars = knownUniverseBody('solar', KNOWN_UNIVERSE_CATALOG.solar.find(e => e[0] === 'mars'));
  assert.ok(mars.distance_ly < 0.001 && mars.raw.distance_au === 1.524);
  const andromeda = knownUniverseBody('galaxies',
    KNOWN_UNIVERSE_CATALOG.galaxies.find(e => e[0] === 'andromeda'));
  assert.equal(andromeda.distance_ly, 2537000);
});

check('탐사 영역 해금: 발견 횟수 + 망원경 등급 모두 필요', () => {
  assert.ok(regionUnlocked('solar', 0, 1));
  assert.ok(regionUnlocked('milkyway', 0, 1));
  assert.ok(!regionUnlocked('galaxies', 5, 6));
  assert.ok(!regionUnlocked('galaxies', 99, 1));
  assert.ok(regionUnlocked('galaxies', 6, 2));
  assert.ok(!regionUnlocked('cosmic', 14, 6));
  assert.ok(!regionUnlocked('cosmic', 99, 3));
  assert.ok(regionUnlocked('cosmic', 15, 4));
  assert.ok(!regionUnlocked('nope', 99, 6));
});

check('탐사 영역 이론 천체: 실측과 구분되고 영역 거리 구간을 따른다', () => {
  for (const region of ['solar', 'milkyway', 'galaxies', 'cosmic']) {
    const b = generateRegionTheoreticalBody('seed-' + region, region);
    assert.equal(b.origin, 'theoretical');
    assert.ok(b.name.startsWith('FL-'));
    assert.equal(b.sector_id, EXPLORE_REGIONS[region].sector);
    assert.equal(b.raw.region, region);
    assert.equal(b.raw.known, false);
  }
  assert.ok(generateRegionTheoreticalBody('s', 'solar').distance_ly < 0.01);
  // 섹터 1 구간 안, 깊은 섹터는 그만큼 멀다
  assert.ok(generateRegionTheoreticalBody('g', 'galaxies', 1).distance_ly < 250000);
  assert.ok(generateRegionTheoreticalBody('g', 'galaxies', 11).distance_ly >= 1.1e10);
  assert.ok(generateRegionTheoreticalBody('c', 'cosmic', 1).distance_ly < 1e7);
  assert.ok(generateRegionTheoreticalBody('c', 'cosmic', 10).distance_ly >= 1.1e10);
});

check('탐사 영역 신호 선택: 망원경이 좋을수록 고등급 쪽으로 기운다', () => {
  const catalog = KNOWN_UNIVERSE_CATALOG.galaxies.map(e => knownUniverseBody('galaxies', e));
  const avg = bias => {
    let sum = 0;
    for (let i = 0; i < 200; i++) {
      let seed = i * 7919 + 13;
      const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      sum += pickRegionSignals(catalog, 8, bias, rand)
        .reduce((a, b) => a + signalGrade(b.rarity_score), 0) / 8;
    }
    return sum / 200;
  };
  assert.ok(avg(5) > avg(1) + 0.3, `bias5 ${avg(5)} vs bias1 ${avg(1)}`);
  const picked = pickRegionSignals(catalog, 8, 1, () => 0.5);
  assert.equal(new Set(picked.map(p => p.source_id)).size, 8);
});

check('영역 거리 단서·항행: AU/Mly/Gly 단위와 먼 우주 항행 연장', () => {
  assert.ok(distanceBand(1.524 * 1.58125e-5, 3, 'solar').endsWith('AU'));
  assert.ok(distanceBand(2537000, 3, 'galaxies').includes('Mly'));
  assert.ok(distanceBand(46500000000, 2, 'cosmic').includes('Gly'));
  // 기존 섹터 거리(42만 광년 이하) 항행 상한은 그대로 48시간
  assert.ok(voyageBaseSec(420000, 'legendary') <= VOYAGE_MAX_SEC);
  assert.equal(voyageFarMul(420000), 1);
  // 은하 바깥은 멀수록 길어지고 14일 상한
  assert.ok(voyageBaseSec(2537000, 'legendary') > VOYAGE_MAX_SEC);
  assert.ok(voyageBaseSec(46500000000, 'legendary') <= VOYAGE_FAR_MAX_SEC);
  assert.ok(voyageBaseSec(46500000000, 'legendary')
    > voyageBaseSec(2537000, 'legendary'));
  assert.ok(voyageBaseSec(2.4e-5, 'rare') < 60); // 태양계는 수십 초
});

check('탐사 영역 UI: 균등 버튼·영역 전환·신호 종류 표시', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(html.includes("region:'solar'")); // 기본 영역은 태양계
  assert.ok(html.includes('grid-template-columns:repeat(4,minmax(0,1fr))'));
  assert.ok(html.includes("data-region=\"${r.id}\""));
  assert.ok(html.includes('region:S.region'));
  assert.ok(html.includes('탐사 구역'));
  // 통계 카드(거리·신호·G7+·별 밀도)는 섹터 선택 패널 밖에 항상 보여야 한다
  const statsAt = html.indexOf('class="sector-stats region-stats"');
  const panelAt = html.indexOf('id="sectorPickerPanel"');
  assert.ok(statsAt > 0 && panelAt > statsAt, 'stats must render outside the hidden sector picker');
  // 섹터 배지·선택은 은하수만이 아니라 전 영역에 나와야 한다
  assert.ok(!html.includes("if(S.region!=='milkyway'){\n  return`<div class=\"sector-select-wrap"));
  assert.ok(html.includes('id="sectorBadgeBtn"'));
  assert.ok(html.includes('regionSectors:{solar:1,milkyway:1,galaxies:1,cosmic:1}'));
  assert.ok(worker.includes("'region_locked'"));
  assert.ok(worker.includes('materializeKnown'));
  assert.ok(worker.includes('Sagittarius A*'));
});

check('영역 섹터: 전 영역 섹터·거리 구간·신호·해금이 실제로 달라진다', () => {
  assert.equal(EXPLORE_REGIONS.solar.sectorCount, 9);
  assert.equal(EXPLORE_REGIONS.milkyway.sectorCount, 99);
  assert.equal(EXPLORE_REGIONS.galaxies.sectorCount, 11);
  assert.equal(EXPLORE_REGIONS.cosmic.sectorCount, 10);
  // 섹터 1 해금은 영역 해금과 같고 깊어질수록 조건이 오른다
  assert.deepEqual(regionSectorRequirement('solar', 1), { discoveries: 0, tier: 1 });
  assert.deepEqual(regionSectorRequirement('galaxies', 1), { discoveries: 6, tier: 2 });
  assert.deepEqual(regionSectorRequirement('cosmic', 1), { discoveries: 15, tier: 4 });
  assert.ok(regionSectorRequirement('solar', 9).discoveries > 0);
  assert.ok(regionSectorRequirement('galaxies', 11).tier > 2);
  assert.ok(regionSectorRequirement('cosmic', 10).tier > 4);
  assert.ok(regionSectorUnlocked('solar', 1, 0, 1));
  assert.ok(!regionSectorUnlocked('solar', 9, 0, 6));
  assert.ok(!regionSectorUnlocked('galaxies', 5, 99, 2));
  assert.ok(regionSectorUnlocked('galaxies', 5, 99, 3));
  // 거리 구간은 섹터마다 겹치지 않고 멀어진다
  for (const region of ['solar', 'galaxies', 'cosmic']) {
    let prevHi = 0;
    for (let sec = 1; sec <= EXPLORE_REGIONS[region].sectorCount; sec++) {
      const [lo, hi] = regionSectorDistanceRange(region, sec);
      assert.ok(hi > lo && lo >= prevHi - 1e-9, `${region} sector ${sec}`);
      prevHi = hi;
    }
    // 신호 수는 깊어질수록 늘어난다
    assert.ok(regionSectorPlan(region, EXPLORE_REGIONS[region].sectorCount).signalCount
      > regionSectorPlan(region, 1).signalCount, region);
    // 이론 천체는 섹터 거리 구간 안에서 생성된다
    for (const sec of [1, EXPLORE_REGIONS[region].sectorCount]) {
      const [lo, hi] = regionSectorDistanceRange(region, sec);
      for (let i = 0; i < 20; i++) {
        const b = generateRegionTheoreticalBody(`sec-${region}-${sec}-${i}`, region, sec);
        assert.ok(b.distance_ly >= lo && b.distance_ly <= hi,
          `${region} sector ${sec} distance ${b.distance_ly} in [${lo},${hi}]`);
        assert.equal(b.raw.region_sector, sec);
      }
    }
  }
  // 알려진 천체는 정확히 한 섹터 구간에 속한다
  for (const region of ['solar', 'galaxies', 'cosmic']) {
    for (const entry of KNOWN_UNIVERSE_CATALOG[region]) {
      const b = knownUniverseBody(region, entry);
      let hits = 0;
      for (let sec = 1; sec <= EXPLORE_REGIONS[region].sectorCount; sec++) {
        const [lo, hi] = regionSectorDistanceRange(region, sec);
        const last = sec === EXPLORE_REGIONS[region].sectorCount;
        if (b.distance_ly >= lo && (last ? b.distance_ly <= hi : b.distance_ly < hi)) hits++;
      }
      assert.equal(hits, 1, `${region} ${entry[0]} in exactly one sector`);
    }
  }
  // 은하수 기존 섹터 규칙 유지
  assert.deepEqual(regionSectorDistanceRange('milkyway', 1), [5, 100]);
  assert.equal(regionSectorPlan('milkyway', 99).signalCount, 12);
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  assert.ok(worker.includes('region.sector * 100 + sector'));
  assert.ok(worker.includes("'sector_locked'"));
  // 전체화면에서도 영역·섹터 분위기가 달라야 한다 (황도면·필라멘트·은하 얼룩)
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('function drawRegionBackdrop'));
  assert.ok(html.includes('drawRegionBackdrop(x,W,H,ppd,cRa,cDec,viewDeg,prof,m)'));
  assert.ok(html.includes('galaxyFrac:.94'));
  assert.ok(html.includes('filament:.55+rDepth*.45'));
  assert.ok(html.includes('ecliptic:1'));
  assert.ok(!html.includes('zoom>1.6&&!scopeMobileFull()'));
});

check('용어 사전: 검색 + 항목별 아코디언 (버튼 벽 제거)', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="helpSearch"'));
  assert.ok(html.includes('data-help-acc='));
  assert.ok(html.includes('aria-expanded'));
  assert.ok(!html.includes('data-help-nav'));
  assert.ok(html.includes('.help-acc.open .help-acc-body{grid-template-rows:1fr}'));
});

check('토스트·과제 진행도: 거대 타원 방지와 한 줄 표시', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 배너가 있어도 토스트 top이 해제돼 세로로 늘어나지 않는다
  assert.ok(html.includes('body:has(#banner:not(:empty)) #notice,'));
  assert.ok(html.includes('top:auto!important;'));
  assert.ok(html.includes('border-radius:18px!important'));
  assert.ok(html.includes('max-height:96px!important'));
  // 과제 진행도는 "0/1" 한 줄
  assert.ok(html.includes('dailyProgress:(p,t)=>`${p}/${t}`'));
  assert.ok(!html.includes('dailyProgress:(p,t)=>`${p} / ${t}`'));
  assert.ok(html.includes('.daily-progress{font-family:var(--mono);font-weight:800;color:var(--cyan);white-space:nowrap;flex:none}'));
});

check('탐사 목록·영역 기본값: 첫 화면 토글 노출, 기본 태양계, 마지막 선택 복원', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 저장된 선택이 없으면 태양계가 기본값 (은하수 강제 디폴트 없음)
  assert.ok(html.includes("sector:1,region:'solar',regionSectors:"));
  assert.ok(!html.includes("region:'milkyway',regionSectors:"));
  assert.ok(html.includes('EXPLORE_REGIONS[0]'));
  // 계정별 마지막 영역·섹터 저장/복원
  assert.ok(html.includes("return 'fl-explore:'+(S.user?.id||'device')"));
  assert.ok(html.includes('function saveExplorePref()'));
  assert.ok(html.includes('function restoreExplorePref()'));
  assert.ok(html.includes('restoreExplorePref();'));
  assert.ok((html.match(/saveExplorePref\(\);/g) || []).length >= 3);
  // 잠긴 영역 복원 시 태양계 폴백
  assert.ok(html.includes("e.code==='region_locked'||e.code==='sector_locked'"));
  // 모바일 첫 화면: 조준경(크게)→망원경→영역 버튼까지, 섹터부터 스크롤
  assert.ok(html.includes('#view-hunt .sector-stats{grid-template-columns:repeat(4,minmax(0,1fr))'));
  assert.ok(html.includes('calc(100dvh - 334px)'));
  assert.ok(html.includes('calc(100dvh - 394px)'));
  // 비교 카드가 토글·목록을 밀지 않는다
  assert.ok(html.includes('#view-hunt .obs-compare{order:10}'));
  const shell = html.slice(html.indexOf('function huntShell'));
  assert.ok(shell.indexOf('${modeToggleHTML()}') < shell.indexOf('${obsCompareHTML()}'));
});

check('조준경 크기·정거장 고정 좌표: 팝인 없이 흘러 들어온다', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 조준경 확대: 첫 화면은 영역 버튼까지, 섹터·통계·토글·목록은 스크롤 아래
  assert.ok(html.includes('width:min(calc(100vw - 28px),430px,calc(100dvh - 334px))'));
  assert.ok(html.includes('width:min(calc(100vw - 28px),430px,calc(100dvh - 394px))'));
  assert.ok(html.includes('@media(max-width:760px) and (max-height:780px)'));
  // 판독값(왼쪽 위)과 크게 보기·줌(오른쪽 스택) 분리, 망원경 이름 잘림 방지
  assert.ok(html.includes('#view-hunt .scope-wrap:not(.in-full) .readout{'));
  assert.ok(html.includes('top:58px;right:2px;bottom:auto!important'));
  assert.ok(html.includes('grid-template-columns:72px minmax(0,1fr) auto'));
  assert.ok(html.includes('#view-hunt .scope-tele-art{width:72px;height:70px;min-height:0}'));
  // 조준경은 사각 패널이 아니라 원형이다 (전체화면만 사각 시야)
  assert.ok(html.includes('aspect-ratio:1/1;margin-block:-6px 20px;border-radius:50%;overflow:visible'));
  // 림(-14px)이 에너지 바와 겹치지 않고 상·하 시각 간격이 같다 (390 실측 12px/12px)
  assert.ok(html.includes('#view-hunt .scope-wrap:not(.in-full) #scope{border-radius:50%}'));
  assert.ok(!html.includes('#view-hunt .scope-wrap:not(.in-full) #scope{border-radius:26px}'));
  assert.ok(html.includes('rect:!!scope.full};'));
  assert.ok(html.includes('const lite=scopeMobileFull();'));
  // 정거장 이름표는 마커 아래 고정 오프셋, 화면 clamp/뒤집기 없음
  assert.ok(html.includes('const lx=mx-labelW/2;'));
  assert.ok(html.includes('const ly=my+38;'));
  assert.ok(!html.includes('const ly=clamp(my>H*.42'));
  assert.ok(!html.includes('clamp(mx-labelW/2,8'));
  // 가장자리에서 부분적으로 보이는 상태부터 그린다 (팝인 방지)
  assert.ok(html.includes('const inside=px>=-190&&px<=W+190&&py>=-130&&py<=H+130;'));
  // 근접 항로권은 중심이 시야 밖이어도 원호가 닿으면 그린다
  assert.ok(html.includes('const ringVisible=selected&&ringR>44'));
  assert.ok(!html.includes('const ringLabelY=clamp('));
  // 데이터 늦은 도착 시 첫 등장 페이드인
  assert.ok(html.includes('scope._stationSeen'));
});

check('조준 전체화면 뒤로가기: 메뉴가 바뀌지 않고 전체화면만 닫힌다', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 진입 시 같은 해시로 히스토리를 쌓아 뒤로가기가 이전 메뉴로 넘어가지 않는다
  assert.ok(html.includes("history.pushState({flScopeFull:true},'',location.href)"));
  assert.ok(html.includes("addEventListener('popstate'"));
  assert.ok(html.includes("_scopeClose?.('history')"));
  // X·Esc로 닫으면 쌓아 둔 히스토리를 되돌리고, 메뉴 이동 시에는 이동 해시가 위에 쌓인다
  assert.ok(html.includes('scopeFullHistorySuppress=true;history.back();'));
  assert.ok(html.includes("_scopeClose?.('navigate')"));
  assert.ok(html.includes("_scopeClose('navigate')"));
  // 전체화면 중 메뉴 스와이프는 발동하지 않는다
  assert.ok((html.match(/scope\.full\|\|scope\.capturing/g) || []).length >= 2);
  // 정거장 패널을 연 채 전체화면을 닫으면 패널도 함께 닫히고,
  // 작은 조준경에서는 패널이 보이지 않으며, 진입 전 스크롤로 복귀한다
  assert.ok(html.includes('closeScopeStationPanel();\n  if(scopeFullHistoryPushed)'));
  assert.ok(html.includes('.scope-wrap:not(.in-full) .scope-station-panel{display:none!important}'));
  assert.ok(html.includes('savedScroll={x:scrollX,y:scrollY,'));
  assert.ok(html.includes("history.scrollRestoration='manual'"));
  assert.ok(html.includes('btn.focus({preventScroll:true})'));
});


check('스캔 429 방지: 캐시·최신 큐·목록 유지·자동 재시도', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // 영역·섹터별 스캔 캐시로 오갔다 돌아올 때 API를 다시 부르지 않는다
  assert.ok(html.includes('const scanCache=new Map()'));
  assert.ok(html.includes('if(!rescan&&cached&&cached.expires>Date.now())'));
  // 로딩 중 연속 전환은 최신 선택 하나만 큐에 남긴다
  assert.ok(html.includes('huntPending={rescan:!!rescan}'));
  // 실패해도 기존 신호 목록을 지우지 않고 자동 재시도한다
  assert.ok(html.includes('if(S.signals.length){S.huntDirty=true;renderHunt();'));
  assert.ok(html.includes('scheduleHuntRetry(rescan)'));
  assert.ok(html.includes('if(S.signals.length){renderHunt();return}'));
  // 탐사 진입 시 조준경이 보이는 맨 위로 스크롤
  assert.ok(html.includes("const entering=S.route!=='hunt'"));
  assert.ok((html.match(/if\(entering\)scrollHuntTo/g) || []).length >= 2);
  // 서버: 정상 전환/재스캔으로는 걸리지 않는 한도, 거부 요청은 버킷에 안 쌓임
  assert.ok(worker.includes("body.rescan ? 600 : 1800"));
  assert.ok(!worker.includes("rateLimit('scan:' + user.id, 60,"));
  assert.ok(worker.includes('if (arr.length >= limit)'));
});

check('발견 시도 분석 시퀀스: 파형·스펙트럼·링 수렴·성공/실패 연출', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 클릭 즉시 스피너가 아니라 분석 시퀀스가 시작되고 서버 요청과 병렬로 돈다
  assert.ok(html.includes('startDiscoveryFx(index);'));
  assert.ok(!html.includes("?'발견 시도 중…'"));
  // 단계 표시 4종
  for (const s of ['신호 분석', '스펙트럼 대조', '좌표 고정', '발견 판정'])
    assert.ok(html.includes(s), s);
  // 캔버스 요소: 스펙트럼 막대, 파형, 링 수렴, 입자, 실루엣 선명화
  assert.ok(html.includes('dfx-stage'));
  assert.ok(html.includes('const bars=44'));
  assert.ok(html.includes('신호 파형'));
  assert.ok(html.includes('조준 링 수렴'));
  assert.ok(html.includes('particleCount=reduced?0:Math.round(70+grade*13)'));
  assert.ok(html.includes('노이즈: 분석이 진행될수록 걷힌다'));
  // 천체 종류별 실루엣 (은하 나선·성운·성단·항성·행성)
  assert.ok(html.includes("kind==='galaxy'"));
  assert.ok(html.includes("kind==='nebula'||kind==='cluster'"));
  // 성공은 빛 폭발 뒤 발견 연출로, 실패는 흩어짐 뒤 확인 창으로
  assert.ok(html.includes("await finishDiscoveryFx('success')"));
  assert.ok(html.includes("await finishDiscoveryFx('fail')"));
  assert.ok(html.includes("await finishDiscoveryFx('error')"));
  assert.ok(html.includes("fx.outcome==='success'"));
  assert.ok(html.includes("fx.outcome==='fail'"));
  // 등급이 높을수록 최소 재생 시간이 길어지고, 연출 줄이기에서는 정지 화면
  assert.ok(html.includes('1080+grade*38'));
  assert.ok(html.includes('const reduced=fxReduced()'));
  assert.ok(html.includes('@media(prefers-reduced-motion:reduce)'));
  // 모달을 닫거나 다시 그리면 애니메이션 루프가 남지 않는다
  assert.ok(html.includes('function stopDiscoveryFx()'));
  assert.ok(html.includes('cancelAnimationFrame(discoveryFx.raf)'));
});

check('신호 카드 클릭: 조준 모드 이동·고정·포착 버튼, 토스트만 띄우지 않음', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 목록·조준 양쪽 카드 클릭이 같은 조준 이동 경로를 쓴다
  assert.ok(html.includes('function aimAtSignal(i)'));
  assert.ok(html.includes('b.onclick=()=>aimAtSignal(+b.dataset.sig)'));
  assert.ok(html.includes('aimAtSignal(+card.dataset.sig)'));
  // 조준 모드 전환 + 선택 신호로 비행 + 조준경 위치로 스크롤
  assert.ok(html.includes("if(S.huntMode!=='aim'){S.huntMode='aim';renderHunt()}"));
  assert.ok(html.includes('scope.userAimed=true;{const t=sigRaDec(sg);scopeFlyTo(t.ra,t.dec)}'));
  assert.ok(html.includes("scrollHuntTo(document.querySelector('.scope-wrap'))"));
  // 이동 스크롤이 동기화에 걸려 목록으로 되돌아가지 않게 가드를 길게 잡는다
  assert.ok((html.match(/_huntModeProgrammaticUntil=Date\.now\(\)\+2000/g) || []).length >= 2);
  // 토스트만 띄우고 목록에 머무는 옛 안내 문구는 없다
  assert.ok(!html.includes('신호에 조준 중입니다. 고정되면'));
});

check('로켓 고유 이미지: 발사 선택·비행·경쟁 로켓이 변형 아트 사용', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // 발사 로켓 선택 목록은 등급 공통 이미지가 아니라 변형 고유 아트
  assert.ok(html.includes('class="rk-thumb" src="${rocketArtSrc(r.variant_id||r.id,r.tier)}"'));
  assert.ok(!html.includes('class="rk-thumb" src="assets/rocket-t${r.tier}.webp"'));
  // 비행 캔버스도 변형 아트 + 기수 위쪽 보정 + 종횡비 유지
  assert.ok(html.includes('function rocketImg(tier,variantId)'));
  assert.ok(html.includes("isVariant?-Math.PI/2:"));
  assert.ok(html.includes('const sc=Math.min(iw/img.width,ih/img.height)'));
  // 비행 로켓은 사각 사진 타일이 아니라 배경을 녹인 키잉 이미지로 그린다
  assert.ok(html.includes('function keyedRocket(tier,variantId)'));
  assert.ok(html.includes('const img=keyedRocket(tier,variantId)'));
  assert.ok(!html.includes('x.roundRect(-iw/2,-ih/2,iw,ih,iw*.18);x.clip()'));
  // 엔진 화염·입자 꼬리·흔들림 연출
  assert.ok(html.includes("x.globalCompositeOperation='lighter'"));
  assert.ok(html.includes('입자 꼬리'));
  assert.ok(html.includes('엔진 화염'));
  assert.ok(html.includes('rv.variantId'));
  assert.ok(html.includes('tr.variantId||flightMission?.rocket_variant_id'));
  // 보관함 산 장비·장터 매물도 변형 아트 (기존 유지 확인)
  assert.ok(html.includes('rocketArtSrc(r.variant_id,r.tier)'));
  assert.ok(html.includes('0,r.variant_id)}'));
  // 서버가 미션·경쟁 로켓의 변형 id를 내려준다 (실계정·테스트 공통)
  assert.ok((worker.match(/rocket_variant_id/g) || []).length >= 10);
  assert.ok(worker.includes('ur.variant_id AS rocket_variant_id'));
});


check('천체 종류별 아트: 성운은 구체가 아니고 모든 화면이 같은 렌더러', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // 종류 판정: 성운·은하·성단·항성·블랙홀·혜성·거대구조·탐사선 구분
  assert.ok(html.includes('function bodyArtKind(p)'));
  for (const kind of ['nebula','galaxy','cluster','star','blackhole','comet',
                      'asteroid','cosmic','quasar','probe','gas','ice','rock'])
    assert.ok(html.includes(`'${kind}'`), kind);
  // 종류별 페인터 존재
  for (const fn of ['paintNebula','paintGalaxy','paintCluster','paintCosmic',
                    'paintBlackhole','paintComet','paintAsteroid','paintProbe','paintSphere'])
    assert.ok(html.includes(`function ${fn}(`), fn);
  // 발견·상세·보관함 썸네일·비행·공유 카드가 모두 drawBodyArt 경유
  assert.ok(html.includes('function drawBodyArt(x,p,cx,cy,R)'));
  assert.ok((html.match(/drawBodyArt\(x,/g) || []).length >= 4);
  assert.ok(html.includes('drawBodyArt(x,S.current,980,265,175)'));
  // 파스텔 공유 카드 구체는 제거됐다
  assert.ok(!html.includes('hsl(${hue} 70% 82%)'));
  // 비행 화면이 종류를 알 수 있게 미션 응답에 type 필드 포함
  assert.ok(worker.includes('type_ko: raw.type_ko || null'));
  assert.ok(worker.includes('type_ko: graw.type_ko || null'));
  assert.ok(html.includes('type_ko:flightMission.type_ko'));
});

check('탐사단 공동 목표: 단계별 행·버튼 한 줄·열 정렬', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 3열 카드 그리드 제거, 단계별 행 사용
  assert.ok(!html.includes('.guild-goal .b5-grid'));
  assert.ok(html.includes('class="gg-list"') && html.includes('class="gg-row'));
  // 보상 칩 단위 줄바꿈 + 버튼 고정 폭 한 줄
  assert.ok(html.includes('b5RewardChips') && html.includes('class="gg-chip"'));
  assert.ok(html.includes('.gg-action .btn{width:134px;height:48px;min-height:48px;padding:0 4px;'));
  assert.ok(html.includes('white-space:nowrap}'));
  // 진행 중 단계도 같은 열에 상태 버튼 표시 (빈 공간 방지)
  assert.ok(html.includes("b5t('진행 중','In progress')"));
});

check('정거장 선택: 한 줄 커스텀 선택형·펼침 목록·네이티브 select 아님', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 2열 버튼 그리드 제거, 평소 선택된 정거장 한 줄만
  assert.ok(!html.includes('station-mine-list'));
  assert.ok(html.includes('class="station-select${pickOpen?'));
  assert.ok(html.includes('id="stationPickToggle"'));
  assert.ok(html.includes('aria-haspopup="listbox"'));
  assert.ok(html.includes('class="station-select-chev"'));
  // 펼치면 전체 목록이 listbox 옵션으로, 고르면 접힌다
  assert.ok(html.includes('class="station-select-list" role="listbox"'));
  assert.ok(html.includes('role="option" aria-selected='));
  assert.ok(html.includes('S.stationPickOpen=!S.stationPickOpen'));
  assert.ok(html.includes('S.stationPickOpen=false;\n  if(S.stationBusy||id===mine?.id)'));
  // 1곳이면 펼침 없이 한 줄(single), 영역 전환 시 접힘
  assert.ok(html.includes("mineList.length<2?' single':''"));
  assert.ok(html.includes('S.stationBuildOpen=false;S.stationPickOpen=false'));
  // 추가 건설 버튼 유지
  assert.ok(html.includes('id="stationAddBuild"'));
});

check('정거장 건설 위치: 지도 선택·좌표 검증·생략 시 랜덤', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // 서버 검증: 생략=null(랜덤), 범위 안=소수 1자리, 밖/한쪽만/문자열=400
  assert.equal(stationOrbitArg({}), null);
  assert.equal(stationOrbitArg(null), null);
  assert.deepEqual(stationOrbitArg({ orbit_ra: 123.46, orbit_dec: -30.04 }),
    { ra: 123.5, dec: -30 });
  assert.deepEqual(stationOrbitArg({ orbit_ra: 360, orbit_dec: 60 }), { ra: 0, dec: 60 });
  assert.throws(() => stationOrbitArg({ orbit_ra: 361, orbit_dec: 0 }),
    e => e.status === 400 && e.code === 'bad_station_orbit');
  assert.throws(() => stationOrbitArg({ orbit_ra: 10, orbit_dec: -61 }),
    e => e.status === 400);
  assert.throws(() => stationOrbitArg({ orbit_ra: 10 }), e => e.status === 400);
  assert.throws(() => stationOrbitArg({ orbit_ra: '10', orbit_dec: 0 }),
    e => e.status === 400);
  assert.ok(worker.includes('const orbit = stationOrbitArg(body);'));
  assert.ok(worker.includes('const ra = orbit ? orbit.ra :'));
  // 클라이언트: 지도·마커·좌표·랜덤 버튼·기존 정거장 표시·요청에 좌표 포함
  assert.ok(html.includes("orbitMapHTML('stationBuild'"));
  assert.ok(html.includes('id="${prefix}Map"'));
  assert.ok(html.includes('id="${prefix}Marker"'));
  assert.ok(html.includes('id="${prefix}Coord"'));
  assert.ok(html.includes('id="${prefix}Random"'));
  assert.ok(html.includes('station-build-existing'));
  assert.ok(html.includes('행성과 가까울수록 항행 속도 보너스'));
  assert.ok(html.includes('orbit_ra:buildOrbitNow.ra,orbit_dec:buildOrbitNow.dec'));
});

check('정거장 위치 이동: 비용·쿨다운·영역 이동 검증', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  // 비용: 단계 비례, 영역 이동 2배, 쿨다운 24시간
  assert.deepEqual(stationMoveCost(1, false),
    { credits: 2000, data_shards: 200, propellant: 300 });
  assert.deepEqual(stationMoveCost(3, true),
    { credits: 6000, data_shards: 600, propellant: 1000 });
  assert.equal(STATION_MOVE_COOLDOWN_HOURS, 24);
  // 서버: 소유권·해금·쿨다운·원자 차감·활성 정거장 재배정
  assert.ok(worker.includes("path === '/api/stations/move'"));
  assert.ok(worker.includes('async function handleStationMove'));
  assert.ok(worker.includes("source = 'station_move'"));
  assert.ok(worker.includes('station_move_cooldown'));
  assert.ok(worker.includes('regionUnlocked(toRegion, discoveries, telescope.tier)'));
  assert.ok(worker.includes('WHERE id = $2 AND owner_id = $1 AND EXISTS (SELECT 1 FROM paid)'));
  // 클라이언트: 이동 토글·영역 선택·지도·요청 좌표/영역
  assert.ok(html.includes('id="stationMoveToggle"'));
  assert.ok(html.includes('data-station-move-region'));
  assert.ok(html.includes("orbitMapHTML('stationMove'"));
  assert.ok(html.includes("api('/api/stations/move'"));
  assert.ok(html.includes('station_id:mine.id,region:target,orbit_ra:orbit.ra,orbit_dec:orbit.dec'));
});

check('정거장 카드 버튼 2×2 균등 배치 (서비스 3열 유지)', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('.station-hero .actions{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));'));
  assert.ok(html.includes('#view-station .station-hero .station-actions{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));'));
  assert.ok(!html.includes('.station-hero .actions{display:grid!important;grid-template-columns:repeat(3'));
  assert.ok(html.includes('#view-station .station-services{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));'));
});


// 최종 베타 QA 결함 회귀 방지 (fl-v63)
check('최종 베타 QA: 서버 결함 수정 위치·순서', () => {
  const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // graw는 handleMissions 테스트 분기 안에서 정의되고, handleMyDiscoveries에는 없다
  const missionsFn = worker.slice(worker.indexOf('async function handleMissions'),
    worker.indexOf('async function handleNickname'));
  assert.ok(missionsFn.includes('const graw = parseJsonObject(g.raw_json);'));
  assert.ok(missionsFn.indexOf('const graw') < missionsFn.indexOf('graw.name_ko'));
  const discoveriesFn = worker.slice(worker.indexOf('async function handleMyDiscoveries'),
    worker.indexOf('export function myClaimsQuery'));
  assert.ok(!discoveriesFn.includes('graw'));
  // 정거장 이동: 멱등 검사가 같은 위치 검사보다 앞, reactivate는 moved에 의존
  const moveFn = worker.slice(worker.indexOf('async function handleStationMove'),
    worker.indexOf('async function handleStationUpgrade'));
  assert.ok(moveFn.indexOf("duplicate: true") < moveFn.indexOf('station_same_location'));
  assert.ok(moveFn.includes('AND EXISTS (SELECT 1 FROM moved)'));
  // 자기 발견 천체 신호 제외 + 발견 시 에너지 전 409
  assert.ok(worker.includes('mine_discovered'));
  assert.ok(worker.includes("'already_discovered'"));
  assert.ok((worker.match(/reason = 'test_discover'\s*\n\s*AND l\.ref_id = b\.id::text/g) || []).length >= 2);
  // 테스트 발사 내구도 마모
  assert.ok(worker.includes('), wear AS ('));
  // 테스트 요약·탐사단 주간 수치 반영
  assert.ok(worker.includes('AS unclaimed_discoveries_count'));
  assert.ok(worker.includes("rg.source = 'test_launch'"));
  assert.ok((worker.match(/count\(DISTINCT l\.ref_id\)/g) || []).length >= 2);
  // 레이아웃·클라이언트
  assert.ok(html.includes('guild-post-del'));
  assert.ok(html.includes('grid-template-columns:repeat(4,minmax(0,1fr))}'));
  assert.ok(!html.includes('.82fr 1.18fr'));
  assert.ok(html.includes('notif-filters'));
  assert.ok(html.includes('_stationLoadToken'));
  assert.ok(html.includes('이벤트 → 순위'));
});

// 테스트 계정 발사 후 미션 목록 핸들러 실측 (Neon HTTP만 목으로 대체).
// graw 미정의 회귀(500)는 문자열 검사가 아니라 실제 실행으로 잡는다.
{
  const originalFetch = globalThis.fetch;
  const userId = '11111111-1111-4111-8111-111111111111';
  const bodyId = '22222222-2222-4222-8222-222222222222';
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const rowsFor = q => {
      if (q.includes('FROM profiles WHERE id')) return [{
        id: userId, email: 'qa@test.first-light.invalid', name: 'QA',
        session_version: 0, last_active_at: new Date().toISOString() }];
      if (q.includes("g.source = 'test_launch'")) return [{
        payload: { mission_id: 'test-mission-1', body_id: bodyId,
          route: 'direct', launched_at: new Date().toISOString(),
          eta_at: new Date(Date.now() + 3600_000).toISOString(),
          rocket_tier: 1, is_discoverer: true },
        body_name: 'Test Nebula', host_name: null, ra: 10, dec: 20,
        visual_seed: 7, rarity_tier: 'rare', origin: 'observed',
        distance_ly: 100, raw_json: { name_ko: '테스트 성운', type_ko: '성운',
          type_en: 'Nebula', region: 'milkyway' },
        radius_earth: null, eq_temp_k: null, test_nickname: null }];
      return [];
    };
    if (body.queries) return new Response(JSON.stringify({
      results: body.queries.map(q => ({ rows: rowsFor(q.query) })) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ rows: rowsFor(body.query) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const secret = 'test-secret-for-missions';
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(
      { sub: userId, sv: 0, iat: now, exp: now + 3600 }, secret);
    const env = { DATABASE_URL: 'postgres://user:pass@example.invalid/db',
      JWT_SECRET: secret };
    const res = await workerDefault.fetch(
      new Request('https://example.invalid/api/my/missions',
        { headers: { Authorization: `Bearer ${token}` } }),
      env, { waitUntil: () => {} });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].name_ko, '테스트 성운');
    assert.equal(data.items[0].type_ko, '성운');
    assert.equal(data.items[0].status, 'enroute');
    passed++;
    console.log('ok - 테스트 계정 미션 목록 200 (graw 회귀)');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 데스크톱 조준·행성 상세 균형 회귀 방지 (fl-v64)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 조준경은 오른쪽 열 가운데, 림 포함 상·하 여백 균등
  assert.ok(html.includes('#view-hunt .scope-side{justify-content:center;padding-top:0}'));
  assert.ok(html.includes('width:min(100cqw,880px,calc(100cqh - 52px));margin-block:0'));
  // 행성 상세 천체는 88vmin 거대 캔버스가 아니라 오른쪽 영역 가운데 적정 크기
  assert.ok(html.includes('width:min(62vmin,680px)!important;height:min(62vmin,680px)!important'));
  assert.ok(html.includes('right:calc((52vw - min(62vmin,680px))/2)'));
  // 소행성은 곡선 윤곽+면 음영 (평면 다각형 금지)
  assert.ok(html.includes('quadraticCurveTo(px,py,mx,my)'));
  assert.ok(html.includes('면(facet) 음영'));
  // 헤더 메뉴 7개가 자원 칩에 잘리지 않게 메뉴 폭 우선 확보
  assert.ok(html.includes('header{grid-template-columns:auto minmax(max-content,1fr) auto!important;column-gap:12px}'));
  assert.ok(html.includes('header .main-nav{flex:none;min-width:max-content;overflow:visible;justify-self:center}'));
  passed++;
  console.log('ok - 데스크톱 조준 여백·행성 상세 균형·소행성 입체 아트');
}

// 일일 과제 카드 버튼 하단 정렬 (fl-v68)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 카드가 flex 열이어야 버튼 margin-top:auto가 하단에 붙는다 (보상 칩 줄바꿈으로 높이가 달라도 버튼 한 줄)
  assert.ok(html.includes('.daily-card{display:flex;flex-direction:column;height:100%;'));
  assert.ok(html.includes('.daily-card .btn{width:100%;margin-top:auto}'));
  // 항행 중 바는 탐사 메뉴에서만 (다른 메뉴 숨김, 모바일·데스크톱 공통)
  assert.ok(html.includes('body:not([data-view="hunt"]) #app>#banner{display:none!important}'));
  assert.ok(html.includes("if(S.route!=='hunt'){S.bannerOpen=false;renderBanner._sig='';el.innerHTML='';return}"));
  passed++;
  console.log('ok - 일일 과제 카드 버튼 하단 정렬');
}

// 데스크톱 로딩: 같은 장면의 가로형 전용 아트로 전체 화면 (fl-v71)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 세로 이미지를 100% 100%로 늘리면 찌그러진다 — 가로형 아트를 cover로 채운다
  assert.ok(html.includes('url(/assets/boot-art-wide.webp) center/cover no-repeat #030408'));
  assert.ok(!html.includes('center/100% 100%'));
  assert.ok(readFileSync(new URL('../web/assets/boot-art-wide.webp', import.meta.url)).length > 100000);
  // 모바일은 기존 세로 아트 그대로
  assert.ok(html.includes('url(/assets/boot-art.webp) center/cover no-repeat #030408'));
  assert.ok(!html.includes('width:min(100vw,calc(100dvh*390/844))'));
  assert.ok(!html.includes('filter:blur(30px) brightness(.5) saturate(1.15)'));
  // 로고·바는 모바일 상대 배치(중앙)로 크게
  assert.ok(html.includes('#bootSkeleton .boot-logo{width:min(68vw,1020px);'));
  assert.ok(html.includes('#bootSkeleton .boot-bar{width:min(560px,42vw);height:8px}'));
  // 모바일 로고 크기는 그대로 (사이드 이펙트 금지)
  assert.ok(html.includes('#bootSkeleton .boot-logo{display:block;width:min(92vw,560px);'));
  passed++;
  console.log('ok - 데스크톱 로딩 이미지 전체 크기, 모바일 유지');
}

// 설정 화면: 새로 열면 아코디언 모두 펼침, 접기/펼치기 유지 (fl-v70)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 테마·폰트·효과음·진동·연출·언어 전부 기본 펼침 (모바일·데스크톱 공통 코드 경로)
  assert.ok(html.includes('const settingsAllOpen={theme:true,font:true,sound:true,haptics:true,effects:true,lang:true};'));
  assert.ok(html.includes('S.settingsOpen=keepPlace?{...settingsAllOpen,...S.settingsOpen}:settingsAllOpen;'));
  assert.ok(!html.includes('S.settingsOpen=S.settingsOpen||{theme:true};'));
  // 접기/펼치기 토글 상태 기록은 그대로 유지
  assert.ok(html.includes("S.settingsOpen[d.dataset.settingsAcc]=d.open"));
  passed++;
  console.log('ok - 설정 아코디언 모두 펼친 상태로 열림');
}

// 보관함 아코디언 반응 속도 + 데스크톱 팝업 닫기 우측 상단 (fl-v66)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 썸네일 캐시 + 화면에 들어올 때만 그리기 (매 클릭 전체 재드로잉 금지)
  assert.ok(html.includes('const THUMB_CACHE=new Map()'));
  assert.ok(html.includes('function queueThumb(cv,p)'));
  assert.ok(html.includes('new IntersectionObserver'));
  assert.ok(!html.includes('width="296" height="296"'));
  // 닫힌 아코디언 본문·다른 탭은 만들지 않는다
  assert.ok(html.includes("typeof body==='function'?body():body"));
  assert.ok(html.includes('const planetSections=()=>'));
  assert.ok(html.includes('const tabBody={planets:planetSections,gear:gearSections,trade:tradeSections,growth:growthSections}[tab]();'));
  // 아코디언 클릭마다 전체 페이드인 재생 금지
  assert.ok(html.includes("const fadeCls=S.mineFaded?'':' fade'"));
  // 데스크톱 팝업 닫기 버튼 카드 우측 상단 통일, 확인 팝업 X는 데스크톱만
  assert.ok(html.includes('.detail-split .detail-art{flex:0 0 40%;height:auto;min-height:540px;margin:0;border-radius:0;position:static}'));
  assert.ok(html.includes('.help-modal .help-close,.notif-panel [data-notif-close],.voyage-panel .voyage-close{'));
  assert.ok(html.includes('.confirm-x{display:none}'));
  assert.ok(html.includes('class="confirm-x" data-confirm-no'));
  passed++;
  console.log('ok - 보관함 아코디언 캐시·지연 렌더, 데스크톱 팝업 닫기 우측 상단');
}

// 데스크톱 하단 탭 바 숨김 + 헤더 반쯤 잘림 방지 (fl-v69)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 360 내비 규칙은 모바일 전용이어야 한다 (무조건 grid면 데스크톱 하단에 탭 바 노출)
  assert.ok(html.includes('@media(max-width:760px){\n#tabbar{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;'));
  // 데스크톱에서는 탭 바 숨김 + 헤더·항행 바 flex 축소 금지
  assert.ok(html.includes('@media(min-width:761px){\n #tabbar{display:none!important}\n #app>header,#app>#banner{flex:none}\n}'));
  // 탐사 진입 스크롤이 문서 전체를 밀어 헤더를 잘리게 하면 안 된다
  assert.ok(!html.includes("if(el&&innerWidth>760)el.scrollIntoView({behavior:'auto',block:'start'})"));
  assert.ok(html.includes('if(window.scrollY)window.scrollTo(0,0);'));
  passed++;
  console.log('ok - 데스크톱 하단 탭 바 숨김, 헤더 잘림 방지');
}

// 수집 세트 카드 버튼 간격·하단 정렬 (fl-v71, 모바일·데스크톱 공통)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 카드가 flex 열이어야 버튼 margin-top:auto가 하단에 붙는다
  assert.ok(html.includes('.b5-set-card{display:flex;flex-direction:column;height:100%;gap:6px;padding:14px}'));
  // 진행 바와 버튼 사이 최소 간격 (버튼이 바에 붙으면 안 된다)
  assert.ok(html.includes('.b5-set-card .b5-bar{margin:6px 0 12px}'));
  assert.ok(html.includes('.b5-set-card .btn{width:100%;margin-top:auto}'));
  // 모든 카드에 버튼 자리(수령/진행 중)가 있어 높이·버튼 줄이 균등하다
  assert.ok(html.includes('class="b5-grid b5-sets-grid"'));
  assert.ok(html.includes('class="b5-stat b5-set-card"'));
  assert.ok(html.includes("`<button type=\"button\" class=\"btn\" disabled>${b5t('진행 중','In progress')}</button>`"));
  passed++;
  console.log('ok - 수집 세트 보상 버튼 간격·하단 정렬');
}

// 토글 스위치 통일 (fl-v72, 모바일·데스크톱 공통)
{
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  // 44px 최소 크기 규칙에 눌려 타원이 되지 않게 트랙 크기를 명시한다
  assert.ok(html.includes('.b5-settings .b5-pref-row input[type="checkbox"],'));
  assert.ok(html.includes('width:52px;height:30px;min-width:52px;min-height:30px;flex:none;margin:0;'));
  // 노브 22px, 상하좌우 3px 여백, 켜짐 시 22px 이동해 반대쪽에 정확히 들어간다
  assert.ok(html.includes('content:"";position:absolute;left:3px;top:3px;width:22px;height:22px;border-radius:50%;'));
  assert.ok(html.includes('transform:translateX(22px);'));
  // 다른 토글 사용처(보유만 필터·가속 토글)도 같은 디자인
  assert.ok(html.includes('#view-catalog .filter-toggle input[type="checkbox"],'));
  assert.ok(html.includes('.toggle input[type="checkbox"],'));
  passed++;
  console.log('ok - 토글 스위치 통일 디자인');
}

console.log(`${passed} checks passed`);

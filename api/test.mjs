// 핵심 로직 단위 테스트: node api/test.mjs
import assert from 'node:assert';
import {
  durationHours, softCapHours, windowHours, propellantCost, routeFactor,
  decideArrivals, rewardFor, hashPassword, verifyPassword, signJwt, verifyJwt,
} from './worker.js';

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

console.log(`\n${passed} checks passed`);

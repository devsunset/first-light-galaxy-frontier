// FIRST LIGHT: GALAXY FRONTIER — API Worker (단일 파일, 빌드 도구 없음)
//
// 배포 형태 (둘 중 하나, 같은 코드):
//  A) Cloudflare Pages 고급 모드: 이 파일을 web/_worker.js 로 복사해 정적 자산과 함께
//     Direct Upload. /api/* 는 여기서 처리하고 나머지는 env.ASSETS 로 폴백한다.
//  B) 독립 Workers: api/wrangler.toml 로 배포하고 Pages 도메인에 라우트 연결.
//     scheduled() 핸들러가 1분 크론으로 도착 정산을 돌린다 (A에서는 lazy settlement만).
//
// DB: Neon Postgres. @neondatabase/serverless 없이 Neon SQL-over-HTTP 프로토콜을
//     fetch 로 직접 호출한다 (POST https://<host>/sql, Neon-Connection-String 헤더).
//     queries 배열 배치는 단일 트랜잭션으로 실행된다.
// 인증: Neon Auth 대신 자체 인증으로 단순화 (MVP 결정, docs/TRD.md와 다름을 명시).
//     비밀번호 PBKDF2-HMAC-SHA256(WebCrypto), 세션 JWT HS256 HttpOnly 쿠키.
//     로그아웃은 쿠키 삭제 방식이라 토큰 강제 폐기는 불가하다 (만료 30일).
// 환경변수(시크릿): DATABASE_URL, JWT_SECRET. 선택: PBKDF2_ITERATIONS.
// 비밀번호 찾기 메일: RESEND_API_KEY, MAIL_FROM (둘 다 있어야 발송 가능).
//
// 판정 원칙 (TRD 11장): 서버 권위, ETA 스냅샷 고정, 승자는 eta_at 최솟값,
// 도착 처리는 arrival_attempts + claims CAS + reward_grants 멱등키로 중복 방지.

export const FORMULA_VERSION = 'v1';
const MAX_CONCURRENT_MISSIONS = 3;
const SESSION_COOKIE = 'fl_session';
const SESSION_TTL_SEC = 30 * 24 * 3600;

// ───────────────────────── 입력 검증 공통 (전수 재검토 C) ─────────────────────────
/** 그래핌(사용자가 보는 글자) 단위 길이. 가족 이모지·국기·결합문자를 1자로 센다. */
export function graphemeLength(str) {
  const t = String(str ?? '');
  try {
    let n = 0;
    for (const _ of new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(t)) n++;
    return n;
  } catch { return [...t].length; }
}
/** 그래핌 경계를 깨지 않는 절단 (서로게이트 분리 방지) */
export function graphemeSlice(str, max) {
  const t = String(str ?? '');
  try {
    const out = [];
    for (const seg of new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(t)) {
      if (out.length >= max) break;
      out.push(seg.segment);
    }
    return out.join('');
  } catch { return [...t].slice(0, max).join(''); }
}
/**
 * 보이지 않는/방향을 뒤집는 문자 차단: NUL·제어문자(C0/C1/DEL), 양방향 제어
 * (RLO 등), 제로폭, BOM, 소프트하이픈, 홀로 선 서로게이트.
 * allowNewline이면 본문용으로 \n·\t만 허용한다.
 */
export function hasUnsafeText(str, { allowNewline = false } = {}) {
  const t = String(str ?? '');
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = t.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return true;
      i++;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
    if (allowNewline && (c === 0x0a || c === 0x09)) continue;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
    if (c === 0x00ad || c === 0x061c || c === 0x180e
      || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e)
      || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x2069)
      || c === 0xfeff || (c >= 0xfff9 && c <= 0xfffb)) return true;
  }
  return false;
}
/** 이름류: 문자열 타입 강제(숫자·객체·배열·불리언 강제변환 거부) + 안전 문자 */
export function cleanNameText(raw, { min = 1, max = 24, collapse = true } = {}) {
  if (typeof raw !== 'string') return null;
  if (hasUnsafeText(raw)) return null;
  const t = (collapse ? raw.trim().replace(/\s+/g, ' ') : raw.trim());
  const n = graphemeLength(t);
  if (n < min || n > max) return null;
  // 공백/보이지 않는 문자만으로 된 이름 거부
  if (!t.replace(/[\s\u00a0\u3000]/g, '')) return null;
  return t;
}
/**
 * 엄격한 정수: 정수 number 또는 정규 정수 문자열("5000")만 허용.
 * 불리언·null·배열·객체·소수·소수 문자열·16진·지수 표기는 거부한다
 * (소수 절단·타입 강제변환으로 값이 조용히 바뀌는 것을 막는다).
 */
export function strictInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!/^-?\d{1,15}$/.test(t)) return null;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
/** 불리언 필드: 실제 boolean만. "false" 문자열·0/1·null 오해석 방지 */
export function strictBool(raw) {
  return typeof raw === 'boolean' ? raw : null;
}

// ───────────────────────── 순수 로직 (테스트 대상) ─────────────────────────

/** 소프트캡: 먼 행성도 7일을 넘지 않되 거리 순서가 뒤집히지 않는다. */
export function softCapHours(hours, cap = 168) {
  return cap * Math.tanh(hours / cap);
}

/** 항행 시간(h) = soft_cap(1.6 × ly^0.6 ÷ 속도배율, 168h) */
export function durationHours(distanceLy, speedFactor) {
  const ly = Math.max(0.01, Number(distanceLy) || 0.01);
  const factor = Math.max(0.1, Number(speedFactor) || 1);
  return softCapHours((1.6 * Math.pow(ly, 0.6)) / factor);
}

/**
 * 항행 시간: 가까운 행성은 몇 초, 먼 행성은 최대 48시간.
 * 거리(로그 스케일)와 희귀도로 기본 시간을 정하고, 발사마다 우주 날씨를 굴린다.
 * 로켓 속도배율이 시간을 나눈다 (빠른 로켓 = 단축).
 */
export const VOYAGE_MIN_SEC = 8;
export const VOYAGE_MAX_SEC = 48 * 3600;
// 은하 바깥(100만 광년 초과)은 거리가 멀수록 항행이 더 길어진다.
// 기존 섹터 최대 거리(42만 광년)에는 닿지 않아 기존 항행 시간은 그대로다.
export const VOYAGE_FAR_MAX_SEC = 14 * 24 * 3600;
export function voyageFarMul(distanceLy) {
  const ly = Number(distanceLy) || 0;
  return ly > 1e6 ? 1 + 0.5 * Math.log10(ly / 1e6) : 1;
}
export function voyageBaseSec(distanceLy, rarityTier) {
  const ly = Math.max(0.01, Number(distanceLy) || 0.01);
  const t = Math.min(1, Math.max(0, Math.log10(ly + 1) / Math.log10(3001)));
  const rarityMul = { common: 0.7, rare: 1, epic: 1.45, legendary: 2.1 }[rarityTier] ?? 1;
  const base = 12 * Math.pow(VOYAGE_MAX_SEC / 12, Math.pow(t, 1.12)) * rarityMul
    * voyageFarMul(ly);
  const cap = ly > 1e6 ? VOYAGE_FAR_MAX_SEC : VOYAGE_MAX_SEC;
  return Math.min(cap, Math.max(VOYAGE_MIN_SEC, base));
}
/** 발사 순간 우주 날씨: 같은 행성도 매번 다른 항행이 된다. */
export function rollVoyageEvent(rand = Math.random()) {
  if (rand < 0.05) return { id: 'warp_window', mul: 0.05, label_ko: '워프 창 개방!', label_en: 'Warp window open!' };
  if (rand < 0.25) return { id: 'solar_tailwind', mul: 0.5, label_ko: '태양풍 순풍', label_en: 'Solar tailwind' };
  if (rand < 0.75) return { id: 'calm', mul: 1, label_ko: '잔잔한 항로', label_en: 'Calm route' };
  if (rand < 0.95) return { id: 'headwind', mul: 1.6, label_ko: '성간 역풍', label_en: 'Interstellar headwind' };
  return { id: 'deep_turbulence', mul: 2.3, label_ko: '우주 난류', label_en: 'Space turbulence' };
}
export function voyageDurationSec(distanceLy, rarityTier, speedFactor, rand = Math.random()) {
  const factor = Math.max(0.1, Number(speedFactor) || 1);
  const ev = rollVoyageEvent(rand);
  const sec = voyageBaseSec(distanceLy, rarityTier) * ev.mul / factor;
  const cap = (Number(distanceLy) || 0) > 1e6 ? VOYAGE_FAR_MAX_SEC : VOYAGE_MAX_SEC;
  return { sec: Math.round(Math.min(cap, Math.max(VOYAGE_MIN_SEC, sec))), event: ev };
}

/** 우주정거장: 단계별 항행 단축과 건설/업그레이드 비용 */
export const STATION_MAX_LEVEL = 5;
export const STATION_MAX_COUNT = 6;
export const STATION_SPEED = { 1: 1.10, 2: 1.18, 3: 1.27, 4: 1.37, 5: 1.50 };
export function stationSpeedFactor(level) {
  return STATION_SPEED[Math.min(STATION_MAX_LEVEL, Math.max(0, int(level) || 0))] || 1;
}
export function stationTimeCutPct(level) {
  return Math.round((1 - 1 / stationSpeedFactor(level)) * 100);
}
/** 두 하늘 좌표(RA/DEC, 도) 사이의 각거리. 좌표가 없으면 null. */
export function angularSeparationDeg(ra1, dec1, ra2, dec2) {
  const vals = [ra1, dec1, ra2, dec2].map(v => v == null || v === '' ? NaN : Number(v));
  if (vals.some(v => !Number.isFinite(v))) return null;
  const rad = Math.PI / 180;
  const [a1, d1, a2, d2] = vals;
  const cosSep = Math.sin(d1 * rad) * Math.sin(d2 * rad)
    + Math.cos(d1 * rad) * Math.cos(d2 * rad) * Math.cos((a1 - a2) * rad);
  return Math.acos(Math.min(1, Math.max(-1, cosSep))) / rad;
}
/**
 * 근접 항로 보너스: 정거장 궤도 좌표와 행성 좌표가 가까울수록
 * 정거장 기본 단축에 추가로 속도가 붙는다. 정거장 근처 하늘에서
 * 발견한 행성을 그 정거장에서 발사할 이유를 만드는 규칙이다.
 * 클라이언트 stationProximityFactor 미러와 같은 구간을 쓴다.
 */
export function stationProximityFactor(separationDeg) {
  const sep = separationDeg == null || separationDeg === '' ? NaN : Number(separationDeg);
  if (!Number.isFinite(sep) || sep < 0) return 1;
  if (sep <= 15) return 1.30;
  if (sep <= 30) return 1.22;
  if (sep <= 60) return 1.14;
  if (sep <= 90) return 1.07;
  return 1;
}
export function stationProximityCutPct(separationDeg) {
  return Math.round((1 - 1 / stationProximityFactor(separationDeg)) * 100);
}
/** targetLevel(1=건설, 2~5=업그레이드) 비용 */
export function stationCost(targetLevel) {
  return {
    1: { credits: 3000, data_shards: 300, propellant: 200 },
    2: { credits: 6000, data_shards: 600, propellant: 400 },
    3: { credits: 12000, data_shards: 1200, propellant: 800 },
    4: { credits: 24000, data_shards: 2400, propellant: 1600 },
    5: { credits: 48000, data_shards: 4800, propellant: 3200 },
  }[targetLevel] || null;
}
/** 추가 건설 비용: 보유 정거장이 늘수록 비싸진다 (1번째 기본, 2번째 ×2 … 6번째 ×6) */
export const STATION_MOVE_COOLDOWN_HOURS = 24;
/** 정거장 위치 이동 비용: 단계가 높을수록, 다른 영역으로 옮기면 2배. */
export function stationMoveCost(level, regionChanged) {
  const lv = Math.min(STATION_MAX_LEVEL, Math.max(1, int(level) || 1));
  const mul = regionChanged ? 2 : 1;
  return { credits: (1500 + 500 * lv) * mul,
    data_shards: (150 + 50 * lv) * mul,
    propellant: (200 + 100 * lv) * mul };
}
export function stationBuildCost(existingCount) {
  const n = Math.min(STATION_MAX_COUNT - 1, Math.max(0, int(existingCount) || 0));
  const base = stationCost(1);
  return { credits: base.credits * (n + 1), data_shards: base.data_shards * (n + 1),
    propellant: base.propellant * (n + 1) };
}
/** 내 정거장 중 선택(활성)된 것, 없으면 최고 단계·먼저 지은 것 */
export function pickActiveStation(list) {
  const rows = Array.isArray(list) ? list : [];
  return rows.find(r => r && r.is_active)
    || [...rows].sort((a, b) => (int(b.level) || 0) - (int(a.level) || 0))[0]
    || null;
}
/** 정거장 일일 궤도 보급: 단계가 오를수록 보급량이 는다 (정거장별 하루 1회) */
export function stationSupply(level) {
  const lv = Math.min(STATION_MAX_LEVEL, Math.max(1, int(level) || 1));
  return { credits: 150 + 50 * lv, data_shards: 15 + 5 * lv, propellant: 100 + 50 * lv };
}
/** 정거장 도킹 정비: 가장 손상된 로켓 내구도 회복량과 크레딧 비용 */
export function stationRepair(level) {
  const lv = Math.min(STATION_MAX_LEVEL, Math.max(1, int(level) || 1));
  return { amount: 15 + 5 * lv, credits: 300 + 50 * lv };
}
export function validateStationInput(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '정거장 이름은 2~20자여야 합니다.' };
  }
  const name = cleanNameText(body.name, { min: 2, max: 20 });
  if (!name) return { ok: false, error: '정거장 이름은 2~20자여야 합니다.' };
  if (/[<>&"'`\\/]/.test(name) || /https?:|www\./i.test(name)) {
    return { ok: false, error: '정거장 이름에 사용할 수 없는 문자가 있습니다.' };
  }
  // 소개: 조용히 자르지 않는다. 80자(그래핌)를 넘으면 오류로 알린다.
  let motto = '';
  if (body.motto !== undefined && body.motto !== null) {
    if (typeof body.motto !== 'string' || hasUnsafeText(body.motto)) {
      return { ok: false, error: '소개에 사용할 수 없는 문자가 있습니다.' };
    }
    motto = body.motto.trim().replace(/\s+/g, ' ');
    if (graphemeLength(motto) > 80) {
      return { ok: false, error: '소개는 80자까지 쓸 수 있습니다.' };
    }
    if (/[<>&]/.test(motto)) return { ok: false, error: '소개에 사용할 수 없는 문자가 있습니다.' };
  }
  return { ok: true, name, motto };
}

/** 우주 유리병 편지: 140자 메모 검증 + 최소 부적절 단어 필터 */
export const NOTE_MAX_LENGTH = 140;
export const NOTE_DAILY_SEND = 5;
export const NOTE_DAILY_RECEIVE = 5;
const NOTE_BANNED = ['씨발','시발','병신','좆','개새끼','fuck','shit','bitch','http://','https://','www.','카톡','텔레그램','telegram','whatsapp'];
export function validateNoteInput(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.body !== 'string' || hasUnsafeText(body.body)) {
    return { ok: false, error: '편지 내용을 적어 주세요.' };
  }
  const text = body.body.trim().replace(/\s+/g, ' ');
  if (!text) return { ok: false, error: '편지 내용을 적어 주세요.' };
  if (graphemeLength(text) > NOTE_MAX_LENGTH) {
    return { ok: false, error: `편지는 ${NOTE_MAX_LENGTH}자까지 쓸 수 있습니다.` };
  }
  if (/[<>&]/.test(text)) return { ok: false, error: '사용할 수 없는 문자가 있습니다.' };
  const lower = text.toLowerCase();
  if (NOTE_BANNED.some(w => lower.includes(w))) {
    return { ok: false, error: '우주 편지에 담을 수 없는 표현이 있습니다. 다듬어 주세요.' };
  }
  if (/(\d[ -]?){9,}/.test(text)) {
    return { ok: false, error: '연락처로 보이는 숫자는 담을 수 없습니다.' };
  }
  return { ok: true, body: text };
}

/** 발견자 전용 발사 윈도우 (시간) */
export function windowHours(rarityTier) {
  return { common: 2, rare: 6, epic: 12, legendary: 24 }[rarityTier] ?? 2;
}

/** 발사 추진제 비용 (귀속 재화) */
export function propellantCost(rarityTier) {
  return { common: 100, rare: 200, epic: 400, legendary: 800 }[rarityTier] ?? 100;
}

/**
 * 로켓 제작 비용 (크레딧 + 데이터 조각). 성능 장비 현금 판매 금지 원칙에 따라
 * 게임 내 재화로만 제작한다. 가격은 현재 수입 구조 기준:
 *  - 초반 재화 상향(2026-12-24 사용자 지시): 가입 10,000크레딧+800조각
 *    +추진제 8,000+티켓 10장으로 시작해 돈 걱정 없이 이것저것 해보게 한다.
 *    로켓 2~4등급, 망원경 중급, 정거장 건설, 길드 창설을 초반에 시도할 수
 *    있지만 5·6등급(8,000/18,000), 정거장 업그레이드, 텔레포트(30,000)는
 *    여전히 중장기 목표라 밸런스가 무너지지 않는다.
 *  - 제작 조건: 직전 등급 보유 (순차 성장, 건너뛰기 방지).
 *    같은 등급 추가 제작(함대 확장, 동시 항행용)도 허용한다.
 */
export const ROCKET_CRAFT_COSTS = {
  1: { credits: 400, data_shards: 20 },
  2: { credits: 600, data_shards: 60 },
  3: { credits: 1500, data_shards: 180 },
  4: { credits: 3500, data_shards: 400 },
  5: { credits: 8000, data_shards: 900 },
  6: { credits: 18000, data_shards: 2000 },
};

export function craftCost(tier) {
  return ROCKET_CRAFT_COSTS[tier] ?? null;
}

/**
 * 제작 가능 여부 (순수 로직, 프론트 표시와 서버 판정 공용 규칙).
 * 반환: {ok, cost, missing:{credits,data_shards}, needsTier}
 */
export function canCraft({ tier, ownedTiers = [], wallet = {} }) {
  const cost = craftCost(tier);
  if (!cost) return { ok: false, cost: null, missing: { credits: 0, data_shards: 0 }, needsTier: null };
  const needsTier = tier > 1 && !ownedTiers.includes(tier - 1) ? tier - 1 : null;
  const missing = {
    credits: Math.max(0, cost.credits - (Number(wallet.credits) || 0)),
    data_shards: Math.max(0, cost.data_shards - (Number(wallet.data_shards) || 0)),
  };
  return {
    ok: !needsTier && missing.credits === 0 && missing.data_shards === 0,
    cost, missing, needsTier,
  };
}

/** 변형 로켓 제작 비용 (카탈로그 행 기준). 이벤트 전용은 제작 불가. */
export function variantCraftCost(variant) {
  if (!variant || variant.obtain === 'event') return null;
  if (variant.craft_credits == null || variant.craft_shards == null) return null;
  const credits = Number(variant.craft_credits);
  const shards = Number(variant.craft_shards);
  if (!Number.isFinite(credits) || !Number.isFinite(shards)
      || credits < 0 || shards < 0) return null;
  return { credits, data_shards: shards };
}

/** 변형 추진제 효율을 반영한 발사 비용 (최소 10) */
export function propellantCostFor(rarityTier, propellantFactor = 1) {
  const f = Math.min(1.5, Math.max(0.5, Number(propellantFactor) || 1));
  return Math.max(10, Math.round(propellantCost(rarityTier) * f));
}

/** 이벤트 추첨 등급별 보너스 로켓(변형) 지급 확률 */
export function eventRocketChance(grade) {
  return { epic: 0.10, legendary: 0.50 }[grade] ?? 0;
}

function seedHash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** 이벤트 보상 변형 선택: obtain이 event/craft_event인 풀에서 결정적 선택 */
export function pickEventVariant(variants, seedStr) {
  const pool = (variants || []).filter(v => v.obtain === 'event' || v.obtain === 'craft_event');
  if (!pool.length) return null;
  return pool[seedHash(String(seedStr)) % pool.length];
}

/** 항로 배율. 발사 시점에 시드로 고정되어 스냅샷에 저장된다. 변동 ±10% 이내. */
export function routeFactor(route, seedStr) {
  const r = (seedHash(String(seedStr)) % 10000) / 10000;
  if (route === 'gravity') return r < 0.5 ? 1.06 : 1.03; // 중력 도움: 판정 성공/부분
  if (route === 'solar') return r < 0.25 ? 0.96 : 1.10;  // 태양풍: 25% 지연
  return 1; // safe
}

/**
 * 도착 판정 계획. dueMissions는 eta_at 오름차순이어야 한다.
 * ownerId가 이미 있으면 전원 패배. 아니면 가장 이른 ETA가 승리.
 * 반환: [{id, rank, won, photoFinish}]
 */
export function decideArrivals(dueMissions, ownerId, priorArrivedCount = 0) {
  const sorted = [...dueMissions].sort((a, b) =>
    (new Date(a.eta_at) - new Date(b.eta_at)) ||
    (new Date(a.launched_at) - new Date(b.launched_at)));
  return sorted.map((m, i) => {
    const rank = priorArrivedCount + i + 1;
    const won = !ownerId && i === 0 && priorArrivedCount === 0;
    let photoFinish = false;
    // 승자가 같은 배치에 있을 때만 사진 판정 가능 (이전 배치 승자 ETA는 모른다)
    if (rank === 2 && priorArrivedCount === 0 && sorted.length > 1) {
      const winner = sorted[0];
      const diffSec = (new Date(m.eta_at) - new Date(winner.eta_at)) / 1000;
      photoFinish = diffSec <= 0.01 * (Number(winner.duration_seconds) || 0);
    }
    return { id: m.id, rank, won, photoFinish };
  });
}

/** 순위별 보상. 패배해도 추진제를 전부 잃지 않는다 (REVIEW-30 합의). */
export function rewardFor({ rank, rarityTier, isDiscoverer, photoFinish, propellantCost: cost }) {
  const winCredits = { common: 800, rare: 1500, epic: 3500, legendary: 8000 }[rarityTier] ?? 800;
  if (rank === 1) {
    return { credits: winCredits, data_shards: 150, propellant: Math.round((cost || 0) * 0.5), items: { arrival_stamp: 1 } };
  }
  const refundRate = isDiscoverer ? 1 : rank <= 3 ? 0.7 : 0.5;
  const items = { arrival_stamp: 1 };
  if (rank <= 3) { items.part_box = 1; items.priority_offer = 1; }
  return {
    credits: 0,
    data_shards: (rank <= 3 ? 100 : 50) + (photoFinish ? 150 : 0),
    propellant: Math.round((cost || 0) * refundRate),
    items,
  };
}

// ───────────────────────── 우주 이벤트 (랜덤 당첨, 순수 로직) ─────────────────────────
//
// 원칙: 현금 유료 뽑기 금지. 티켓은 탐사 활동(가입/발견/출석/도착)으로만 얻고,
// 하루 1회 무료 기회가 있다. 확률은 아래 표가 단일 출처이며 UI에 전부 공개한다.
// 천장(pity): 에픽 이상이 14회 연속 안 나오면 15회째 에픽 이상 확정,
// 전설이 39회 연속 안 나오면 40회째 전설 확정 (확정 시 해당 등급 풀 안에서
// 기존 확률 비율대로 추첨). 추첨은 서버 RNG(crypto) + commit_event_draw() 원자 처리.
export const EVENT_PITY_EPIC = 15;      // 에픽 이상 보장 주기
export const EVENT_PITY_LEGENDARY = 40; // 전설 보장 주기

export const EVENT_TABLE = [
  { id: 'meteor_shower', grade: 'common', probability: 30,
    name_ko: '유성우', name_en: 'Meteor Shower',
    desc_ko: '유성우가 탐사선 궤도를 스쳤다. 추진제를 회수했다.',
    desc_en: 'A meteor shower grazed your orbit. Propellant recovered.',
    reward: { credits: 0, data_shards: 0, propellant: 300, items: {} } },
  { id: 'signal_amplify', grade: 'common', probability: 25,
    name_ko: '신호 증폭', name_en: 'Signal Amplification',
    desc_ko: '우주 신호가 증폭되어 관측 데이터가 쏟아졌다.',
    desc_en: 'A space signal was amplified, flooding in observation data.',
    reward: { credits: 0, data_shards: 60, propellant: 0, items: {} } },
  { id: 'supply_capsule', grade: 'rare', probability: 18,
    name_ko: '보급 캡슐', name_en: 'Supply Capsule',
    desc_ko: '표류하던 보급 캡슐을 회수했다.',
    desc_en: 'You recovered a drifting supply capsule.',
    reward: { credits: 600, data_shards: 0, propellant: 0, items: {} } },
  { id: 'comet_tail', grade: 'rare', probability: 12,
    name_ko: '혜성 꼬리', name_en: 'Comet Tail',
    desc_ko: '혜성 꼬리를 통과하며 휘발성 물질을 채집했다.',
    desc_en: 'Passing through a comet tail, you harvested volatiles.',
    reward: { credits: 0, data_shards: 40, propellant: 600, items: {} } },
  { id: 'derelict_probe', grade: 'epic', probability: 8,
    name_ko: '표류 탐사선', name_en: 'Derelict Probe',
    desc_ko: '오래된 탐사선을 발견했다. 희귀 부품이 남아 있다.',
    desc_en: 'An old probe, still carrying rare parts.',
    reward: { credits: 800, data_shards: 0, propellant: 0, items: { part_box_rare: 1 } } },
  { id: 'drive_blueprint', grade: 'epic', probability: 4,
    name_ko: '추진 설계도 발견', name_en: 'Drive Blueprint Found',
    desc_ko: '잊힌 추진 설계도가 데이터 아카이브에서 복원됐다.',
    desc_en: 'A forgotten drive blueprint was restored from the archive.',
    reward: { credits: 0, data_shards: 150, propellant: 0, items: { blueprint_drive: 1 } } },
  { id: 'nova_burst', grade: 'legendary', probability: 2,
    name_ko: '노바 폭발', name_en: 'Nova Burst',
    desc_ko: '노바 폭발의 빛이 망원경을 가득 채웠다. 관측 데이터가 폭증했다.',
    desc_en: 'A nova burst filled your telescope. Observation data surged.',
    reward: { credits: 3000, data_shards: 300, propellant: 0, items: {} } },
  { id: 'first_light_echo', grade: 'legendary', probability: 1,
    name_ko: '퍼스트 라이트의 메아리', name_en: 'Echo of First Light',
    desc_ko: '첫빛의 메아리가 닿았다. 노바 코어를 확보했다.',
    desc_en: 'The echo of first light reached you. A Nova Core secured.',
    reward: { credits: 2000, data_shards: 0, propellant: 1200, items: { nova_core: 1 } } },
];

/** 등급별 확률 합 (공개용). {common:55, rare:30, epic:12, legendary:3} */
export function eventGradeOdds(table = EVENT_TABLE) {
  const odds = { common: 0, rare: 0, epic: 0, legendary: 0 };
  for (const e of table) odds[e.grade] = (odds[e.grade] || 0) + e.probability;
  return odds;
}

/**
 * 추첨 (순수 로직). roll ∈ [0,1), pityCount=에픽 이상 연속 실패 수,
 * legendaryPity=전설 연속 실패 수. 천장 도달 시 해당 풀 안에서 비율대로 뽑는다.
 * 반환: {event, pityGuaranteed}
 */
export function pickEvent(roll, pityCount = 0, legendaryPity = 0, table = EVENT_TABLE) {
  const r = Math.min(0.999999999, Math.max(0, Number(roll) || 0));
  let pool = table;
  let pityGuaranteed = false;
  if (legendaryPity >= EVENT_PITY_LEGENDARY - 1) {
    pool = table.filter(e => e.grade === 'legendary');
    pityGuaranteed = true;
  } else if (pityCount >= EVENT_PITY_EPIC - 1) {
    pool = table.filter(e => e.grade === 'epic' || e.grade === 'legendary');
    pityGuaranteed = true;
  }
  const total = pool.reduce((s, e) => s + e.probability, 0);
  let acc = r * total;
  for (const e of pool) {
    acc -= e.probability;
    if (acc < 0) return { event: e, pityGuaranteed };
  }
  return { event: pool[pool.length - 1], pityGuaranteed };
}

/** 천장까지 남은 횟수 (이번 추첨 포함). */
export function drawsUntilGuarantee(pityCount, legendaryPity) {
  return {
    epic: Math.max(1, EVENT_PITY_EPIC - (Number(pityCount) || 0)),
    legendary: Math.max(1, EVENT_PITY_LEGENDARY - (Number(legendaryPity) || 0)),
  };
}

// ───────────────────────── 차트 좌표 (조준 모드, 순수 로직) ─────────────────────────
//
// 스캔 신호의 차트 좌표. 이름(정체)은 숨기되, 실좌표(RA/DEC)는 관측 단서로
// 공개하고 차트 배치도 실제 하늘 위치를 따른다 (skyChartCoords 참조).
// chartCoords(시드 랜덤)는 좌표가 없는 천체의 폴백과 게스트 모드 복제용으로 남긴다.
// 게스트 모드(서버 스캔 없음)에서도 프론트가 같은 로직을 복제해 쓸 수 있도록
// 알고리즘을 고정한다: seed 문자열 → FNV-1a32(seedHash, 'chart:' 접두) → mulberry32 PRNG →
// 후보 (x,y) = -range+2·range·rng() 를 소수 3자리로 반올림해 순서대로 뽑고,
// 기존 신호와 최소 이격(minSep, 도 단위) 이상일 때만 채택한다 (거절 샘플링, 최대 256회/점).
// 256회 안에 못 찾으면 최소 거리가 가장 큰 후보를 쓴다 (신호 3개·60°×60°에서는 사실상 도달 불가).
export const CHART_RANGE_DEG = 30;   // chart_x/chart_y ∈ [-30, 30] (도)
export const CHART_MIN_SEP_DEG = 12; // 신호 간 최소 이격 (도)

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 결정적 차트 좌표. 같은 seed+count면 항상 같은 배열. 반환: [{chart_x, chart_y}] */
export function chartCoords(seed, count, { range = CHART_RANGE_DEG, minSep = CHART_MIN_SEP_DEG } = {}) {
  if (!Number.isInteger(count) || count < 0) throw new RangeError('count must be a non-negative integer');
  const rng = mulberry32(seedHash(`chart:${String(seed)}`));
  const round3 = v => Math.round(v * 1000) / 1000 + 0; // -0 방지
  const pts = [];
  for (let i = 0; i < count; i++) {
    let best = null, bestMinDist = -1;
    for (let attempt = 0; attempt < 256; attempt++) {
      const cand = {
        chart_x: round3(-range + 2 * range * rng()),
        chart_y: round3(-range + 2 * range * rng()),
      };
      const minDist = pts.length
        ? Math.min(...pts.map(p => Math.hypot(p.chart_x - cand.chart_x, p.chart_y - cand.chart_y)))
        : Infinity;
      if (minDist >= minSep) { best = cand; break; }
      if (minDist > bestMinDist) { best = cand; bestMinDist = minDist; }
    }
    pts.push(best);
  }
  return pts;
}

/**
 * 실좌표(RA/DEC, 도) → 차트 좌표. 하늘 전체를 차트 한 장에 펼친다.
 *  - chart_x: 적경 0h를 가운데로 두고 ±180°를 ±30에 압축 (x = wrap180(ra) / 6)
 *  - chart_y: 적위 -90°~+90°를 ±30에 압축 (y = dec / 3)
 * 그래서 신호가 몰리는 하늘(케플러 필드 등)은 차트에서도 몰려 보인다.
 * 좌표가 없거나 범위를 벗어나면 null.
 */
export function raDecToChart(ra, dec, { range = CHART_RANGE_DEG } = {}) {
  const raNum = Number(ra), decNum = Number(dec);
  if (ra === null || ra === undefined || dec === null || dec === undefined
      || !Number.isFinite(raNum) || !Number.isFinite(decNum)
      || decNum < -90 || decNum > 90) return null;
  const wrapped = ((raNum + 180) % 360 + 360) % 360 - 180; // [-180, 180)
  const round3 = v => Math.round(v * 1000) / 1000 + 0;
  return {
    chart_x: round3(Math.max(-range, Math.min(range, (wrapped / 180) * range))),
    chart_y: round3(Math.max(-range, Math.min(range, (decNum / 90) * range))),
  };
}

/**
 * 신호 목록을 실제 RA/DEC 위치에 배치한다 (이론 천체는 생성된 ra/dec 사용).
 * 마커가 겹쳐 조준할 수 없으면 실제 위치에서 가장 가까운 빈자리로 조금만
 * 밀어 최소 이격(minSep)을 지킨다. 입력 순서와 무관하게 결정적이다.
 * 좌표가 없는 신호는 seed 기반 chartCoords 위치를 출발점으로 쓴다.
 * 반환: 입력과 같은 순서의 [{chart_x, chart_y}]
 */
export function skyChartCoords(signals, seed = '', { range = CHART_RANGE_DEG, minSep = CHART_MIN_SEP_DEG } = {}) {
  const list = signals || [];
  const fallback = chartCoords(seed, list.length, { range, minSep });
  const round3 = v => Math.round(v * 1000) / 1000 + 0;
  const items = list.map((s, i) => ({
    i,
    base: raDecToChart(s?.ra, s?.dec, { range }) || fallback[i],
    key: `${Number(s?.ra) || 0}:${Number(s?.dec) || 0}:${s?.id || i}`,
  }));
  // 배치 순서를 좌표순으로 고정해 셔플된 입력에서도 같은 결과가 나온다
  const ordered = [...items].sort((a, b) =>
    (a.base.chart_x - b.base.chart_x) || (a.base.chart_y - b.base.chart_y)
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const placed = [];
  const out = new Array(list.length);
  const minDistToPlaced = p => (placed.length
    ? Math.min(...placed.map(q => Math.hypot(p.chart_x - q.chart_x, p.chart_y - q.chart_y)))
    : Infinity);
  for (const item of ordered) {
    let chosen = null;
    if (minDistToPlaced(item.base) >= minSep) {
      chosen = item.base;
    } else {
      // 실제 위치를 중심으로 동심원을 넓혀 가며 가장 가까운 빈자리를 찾는다
      const startAngle = (seedHash(`sky:${item.key}`) % 360) * Math.PI / 180;
      let best = null, bestMinDist = -1;
      for (let radius = 1; radius <= range * 2 && !chosen; radius += 1) {
        const steps = Math.max(12, Math.ceil(radius * 4));
        for (let k = 0; k < steps; k++) {
          const angle = startAngle + (k / steps) * Math.PI * 2;
          const cand = {
            chart_x: round3(item.base.chart_x + radius * Math.cos(angle)),
            chart_y: round3(item.base.chart_y + radius * Math.sin(angle)),
          };
          if (Math.abs(cand.chart_x) > range || Math.abs(cand.chart_y) > range) continue;
          const d = minDistToPlaced(cand);
          if (d >= minSep) { chosen = cand; break; }
          if (d > bestMinDist) { best = cand; bestMinDist = d; }
        }
      }
      if (!chosen) chosen = best || item.base; // 차트가 꽉 찬 극단 상황: 가장 덜 겹치는 자리
    }
    placed.push(chosen);
    out[item.i] = chosen;
  }
  return out;
}

// ───────────────────────── 이론상 천체 절차 생성 (무한 탐사) ─────────────────────────
//
// 실제 카탈로그(NASA 행성 6,488개)는 유한하다. 그 너머는 "이론상 천체"를
// 시드 기반 결정적 절차 생성으로 무한히 공급한다. 실측인 척하지 않는다:
// origin='theoretical' 로 저장·표시하고, 파라미터 분포만 실제 외계행성
// 관측 분포와 물리 상관관계를 따른다.
//  - 모항성: 은하 원반 항성형 분포 가중 (M형 다수) → Teff/질량/반지름 상관
//  - 행성 반지름: 슈퍼지구·서브넵튠 봉우리 + 가스거인 꼬리 (관측 반지름 분포)
//  - 질량: 반지름 구간별 질량-반지름 관계 + 산포
//  - 공전주기 → 케플러 제3법칙으로 궤도반경, 모항성 광도로 평형온도 계산
// 섹터 구조: 1~3은 실측 중심 + 이론 신호 혼합, 4+ 먼 우주는 전부 이론 천체.
// 실측이 소진돼도 이론 신호로 채워 스캔은 절대 마르지 않는다.
export const THEORETICAL_SOURCE = 'FIRST LIGHT Theoretical Survey (procedural)';
export const THEORETICAL_GEN_VERSION = 1;
// 텔레포트 코어: 장기 목표급 고가 소모품. 항행 중 사용 시 즉시 도착(사용 시점 기준 선착 판정).
// 현금 판매 없음 — 가격이 곧 남용 제한이다.
export const TELEPORT_ITEM_ID = 'teleport_core';
export const TELEPORT_PRICE = { credits: 30000, data_shards: 1500 };

/**
 * 섹터별 신호 수/이론 신호 수. 섹터 4+는 먼 우주(이론 천체만).
 * 클라이언트 sectorPlan 미러: 신호 수는 섹터 4에서 멈추지 않고 후반까지
 * 천천히 늘어난다 (1:6 · 2:6 · 3:7 · 4:8 · 8:9 · 16:10 · 32:11 · 64:12 · 99:12).
 */
export function sectorSignalPlan(sector) {
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  const base = Math.max(6, Math.min(4 + s, 8));
  const late = s > 4 ? Math.min(4, Math.floor(Math.log2(s / 4))) : 0;
  const signalCount = base + late;
  const theoreticalCount = s >= 4 ? signalCount : s; // 1→1/6, 2→2/6, 3→3/7
  return { sector: s, signalCount, theoreticalCount, observedCount: signalCount - theoreticalCount };
}

/**
 * 섹터별 거리 구간(광년). 클라이언트 sectorDistanceRange 미러:
 * 섹터 4 이후도 99까지 계속 멀어진다 (로그 보간).
 * 4:8k–24k · 8:15k–43k · 32:43k–114k · 99:180k–420k 광년.
 */
export function sectorDistanceRange(sector) {
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  if (s <= 1) return [5, 100];
  if (s === 2) return [100, 1000];
  if (s === 3) return [1000, 8000];
  const k = Math.sqrt((s - 4) / 95);
  const lerp = (a, b) => Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * k);
  return [Math.round(lerp(8000, 180000)), Math.round(lerp(24000, 420000))];
}

/** 섹터 해금 조건: 누적 발견 수. 섹터 2=3회, 3=6회, 4=9회 … (깊어질수록 계속) */
export function sectorUnlockRequirement(sector) {
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  return s <= 1 ? 0 : (s - 1) * 3;
}


// ───────────────────────── 탐사 영역 (태양계·은하수·외부 은하·거대구조) ─────────────────────────
//
// 섹터 1~99(은하수 외계행성) 바깥으로 탐사 범위를 넓힌다. 영역마다 실제로
// 알려진 천체 카탈로그를 우선 신호로 내보내고, 실측이 소진되면 이론상
// 천체(origin='theoretical')로 채워 스캔이 마르지 않게 한다. 실측/이론
// 구분은 기존 origin 배지를 그대로 쓴다.
//  - solar    태양계: 행성·위성·왜행성·혜성·탐사선. 거리 AU 단위, 즉시 항행급.
//  - milkyway 은하수: 기존 섹터 흐름 + 유명 항성·성운·성단·궁수자리 A* 혼합.
//  - galaxies 외부 은하: 국부은하군부터 초기 우주 은하·퀘이사까지.
//  - cosmic   거대구조: 은하단·초은하단·거대 장벽·우주배경복사·관측 가능한 우주.
// 스키마 변경 없음: 영역 천체는 celestial_bodies에 sector_id 센티넬
// (100/101/102/103)로 실체화되고 발견·발사·소유·거래·순위 흐름을 공유한다.
export const KNOWN_UNIVERSE_SOURCE = 'FIRST LIGHT Known Universe Catalog';
export const EXPLORE_REGIONS = {
  // sectorCount/sectorEdges: 영역 안 섹터. 섹터마다 거리 구간이 달라 신호로
  // 나오는 알려진 천체와 이론 천체 거리·등급이 실제로 바뀐다.
  // solar sectorEdges는 AU, 나머지는 광년.
  solar:    { id: 'solar',    sector: 100, baseSignals: 6, unlockDiscoveries: 0,  unlockTier: 1,
              sectorCount: 9, sectorDiscoveryStep: 2,
              sectorEdges: [0, 1, 2, 6, 12, 22, 35, 50, 90, 220],
              name_ko: '태양계', name_en: 'Solar System',
              facility: 'NASA Solar System Exploration' },
  milkyway: { id: 'milkyway', sector: 103, baseSignals: 6, unlockDiscoveries: 0,  unlockTier: 1,
              sectorCount: 99, sectorDiscoveryStep: 3,
              name_ko: '은하수', name_en: 'Milky Way',
              facility: 'SIMBAD / Messier Catalog' },
  galaxies: { id: 'galaxies', sector: 101, baseSignals: 8, unlockDiscoveries: 6,  unlockTier: 2,
              sectorCount: 11, sectorDiscoveryStep: 3,
              sectorEdges: [0, 250000, 2000000, 5000000, 15000000, 35000000,
                100000000, 300000000, 700000000, 1500000000, 11000000000, 14000000000],
              name_ko: '외부 은하', name_en: 'Galaxies',
              facility: 'NASA/IPAC Extragalactic Database' },
  cosmic:   { id: 'cosmic',   sector: 102, baseSignals: 6, unlockDiscoveries: 15, unlockTier: 4,
              sectorCount: 10, sectorDiscoveryStep: 4,
              sectorEdges: [0, 10000000, 70000000, 200000000, 400000000, 800000000,
                1500000000, 4000000000, 8000000000, 11000000000, 46500000000],
              name_ko: '거대구조', name_en: 'Cosmic Structures',
              facility: 'NASA/IPAC large-scale structure surveys' },
};
export function exploreRegion(regionId) {
  return EXPLORE_REGIONS[regionId] || null;
}
/** 정거장 영역 인자: 생략하면 null(전체/기본), 잘못된 값은 400으로 거부한다. */
export function stationRegionArg(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !EXPLORE_REGIONS[raw]) {
    throw new HttpError(400, 'bad_region',
      'region은 solar·milkyway·galaxies·cosmic 중 하나여야 합니다.');
  }
  return raw;
}
/** 건설 위치 인자: 둘 다 없으면 null(랜덤), 하나만 있거나 범위 밖이면 400. */
export function stationOrbitArg(body) {
  if (!body || typeof body !== 'object') return null;
  const hasRa = Object.prototype.hasOwnProperty.call(body, 'orbit_ra');
  const hasDec = Object.prototype.hasOwnProperty.call(body, 'orbit_dec');
  if (!hasRa && !hasDec) return null;
  const ra = body.orbit_ra, dec = body.orbit_dec;
  if (!hasRa || !hasDec || typeof ra !== 'number' || typeof dec !== 'number'
      || !Number.isFinite(ra) || !Number.isFinite(dec)
      || ra < 0 || ra > 360 || dec < -60 || dec > 60) {
    throw new HttpError(400, 'bad_station_orbit',
      '건설 위치는 RA 0~360°, DEC -60~60° 범위여야 합니다.');
  }
  return { ra: Math.round(ra * 10) / 10 % 360, dec: Math.round(dec * 10) / 10 };
}
/** 저장된 정거장 영역 정규화: 영역 도입 전 행·알 수 없는 값은 은하수로 본다. */
export function stationRegionOf(raw) {
  return EXPLORE_REGIONS[raw] ? raw : 'milkyway';
}
/**
 * 천체가 속한 탐사 영역. raw_json.region이 우선이고, 없으면 섹터 센티넬
 * (100 태양계·101 외부 은하·102 거대구조)로, 그 외(섹터 1~99·103)는
 * 은하수로 판정한다. 정거장 발사는 같은 영역끼리만 허용한다.
 */
export function bodyRegionOf(sectorId, rawJson) {
  const raw = parseJsonObject(rawJson);
  if (EXPLORE_REGIONS[raw.region]) return raw.region;
  const sec = int(sectorId);
  if (sec === EXPLORE_REGIONS.solar.sector) return 'solar';
  if (sec === EXPLORE_REGIONS.galaxies.sector) return 'galaxies';
  if (sec === EXPLORE_REGIONS.cosmic.sector) return 'cosmic';
  return 'milkyway';
}
/** 영역 해금 판정: 누적 발견 + 장착 망원경 등급을 모두 만족해야 한다. */
export function regionUnlocked(regionId, discoveries, telescopeTier) {
  const r = exploreRegion(regionId);
  if (!r) return false;
  return (Number(discoveries) || 0) >= r.unlockDiscoveries
    && (Number(telescopeTier) || 1) >= r.unlockTier;
}
/**
 * 영역 섹터 해금 조건. 섹터 1은 영역 해금과 같고, 깊어질수록 누적 발견과
 * 망원경 등급이 함께 오른다 (은하수는 기존 섹터 1~99 규칙을 그대로 쓴다).
 */
export function regionSectorRequirement(regionId, sector) {
  const r = exploreRegion(regionId);
  if (!r) return null;
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  if (regionId === 'milkyway') {
    return { discoveries: sectorUnlockRequirement(s), tier: 1, maxSector: s };
  }
  return {
    discoveries: r.unlockDiscoveries + (s - 1) * r.sectorDiscoveryStep,
    tier: Math.min(6, r.unlockTier + Math.floor((s - 1) / 4)),
  };
}
export function regionSectorUnlocked(regionId, sector, discoveries, telescopeTier) {
  const req = regionSectorRequirement(regionId, sector);
  if (!req) return false;
  return (Number(discoveries) || 0) >= req.discoveries
    && (Number(telescopeTier) || 1) >= req.tier;
}
/** 영역 섹터 거리 구간(광년). 태양계 경계는 AU라 광년으로 환산한다. */
export function regionSectorDistanceRange(regionId, sector) {
  const r = exploreRegion(regionId);
  if (!r) return null;
  const s = Math.max(1, Math.min(r.sectorCount, Math.trunc(Number(sector)) || 1));
  if (regionId === 'milkyway') return sectorDistanceRange(s);
  const mul = regionId === 'solar' ? AU_LY : 1;
  return [r.sectorEdges[s - 1] * mul, r.sectorEdges[s] * mul];
}
/** 영역 섹터 신호 수: 깊어질수록 조금씩 늘어난다 (보너스 포함 상한 14). */
export function regionSectorPlan(regionId, sector) {
  const r = exploreRegion(regionId);
  if (!r) return null;
  const s = Math.max(1, Math.min(r.sectorCount, Math.trunc(Number(sector)) || 1));
  if (regionId === 'milkyway') return sectorSignalPlan(s);
  return { sector: s, signalCount: r.baseSignals + Math.floor((s - 1) / 3) };
}
const AU_LY = 1.58125e-5; // 1 AU = 1.58125e-5 광년
// 카탈로그 튜플: [id, 이름(영문 공식명), 한국어명, 종류(한), 종류(영), RA°, Dec°,
//   거리(solar=AU, 그 외=광년), 희귀도점수, 실제 발견/확인 연도, 추가필드?]
// 추가필드: { r:반지름(R⊕), m:질량(M⊕), p:공전주기(일), t:온도(K), host:모천체 }
export const KNOWN_UNIVERSE_CATALOG = {
  solar: [
    ['sun','Sun','태양','항성','Star',286.1,23.4,1,55,null,{r:109,m:333000,t:5778,host:'Solar System'}],
    ['mercury','Mercury','수성','행성','Planet',252.3,-24.4,0.387,18,null,{r:0.383,m:0.055,p:88,t:440,host:'Sun'}],
    ['venus','Venus','금성','행성','Planet',181.9,0.9,0.723,22,null,{r:0.949,m:0.815,p:225,t:737,host:'Sun'}],
    ['moon','Moon','달','위성','Moon',84.1,21.7,0.00257,28,null,{r:0.273,m:0.0123,p:27.3,t:250,host:'Earth'}],
    ['mars','Mars','화성','행성','Planet',355.4,5.2,1.524,32,null,{r:0.532,m:0.107,p:687,t:210,host:'Sun'}],
    ['jupiter','Jupiter','목성','행성','Planet',84.9,21.4,5.20,36,null,{r:11.21,m:317.8,p:4333,t:165,host:'Sun'}],
    ['saturn','Saturn','토성','행성','Planet',353.9,-5.6,9.58,38,null,{r:9.45,m:95.2,p:10759,t:134,host:'Sun'}],
    ['uranus','Uranus','천왕성','행성','Planet',57.4,17.2,19.2,40,1781,{r:4.01,m:14.5,p:30687,t:76,host:'Sun'}],
    ['neptune','Neptune','해왕성','행성','Planet',0.4,-2.1,30.1,42,1846,{r:3.88,m:17.1,p:60190,t:72,host:'Sun'}],
    ['pluto','Pluto','명왕성','왜행성','Dwarf planet',298.9,-22.7,39.5,44,1930,{r:0.187,m:0.0022,p:90560,t:44,host:'Sun'}],
    ['ceres','Ceres','세레스','왜행성','Dwarf planet',140.2,19.6,2.77,26,1801,{r:0.076,m:0.00016,p:1682,t:168,host:'Sun'}],
    ['eris','Eris','에리스','왜행성','Dwarf planet',27.5,-1.4,67.8,50,2005,{r:0.182,m:0.0028,p:203830,t:30,host:'Sun'}],
    ['haumea','Haumea','하우메아','왜행성','Dwarf planet',218.4,18.4,43.1,46,2004,{r:0.12,m:0.0007,p:103774,t:32,host:'Sun'}],
    ['makemake','Makemake','마케마케','왜행성','Dwarf planet',195.2,28.6,45.6,46,2005,{r:0.11,m:0.0005,p:112897,t:30,host:'Sun'}],
    ['sedna','Sedna','세드나','왜행성','Dwarf planet',48.2,5.9,76,54,2003,{r:0.078,p:4160000,t:12,host:'Sun'}],
    ['titan','Titan','타이탄','위성','Moon',353.9,-5.6,9.58,40,1655,{r:0.404,m:0.0225,p:15.9,t:94,host:'Saturn'}],
    ['europa','Europa','유로파','위성','Moon',84.9,21.4,5.20,42,1610,{r:0.245,m:0.008,p:3.55,t:102,host:'Jupiter'}],
    ['ganymede','Ganymede','가니메데','위성','Moon',84.9,21.4,5.20,38,1610,{r:0.413,m:0.025,p:7.15,t:110,host:'Jupiter'}],
    ['callisto','Callisto','칼리스토','위성','Moon',84.9,21.4,5.20,36,1610,{r:0.378,m:0.018,p:16.7,t:134,host:'Jupiter'}],
    ['io','Io','이오','위성','Moon',84.9,21.4,5.20,36,1610,{r:0.286,m:0.015,p:1.77,t:110,host:'Jupiter'}],
    ['enceladus','Enceladus','엔셀라두스','위성','Moon',353.9,-5.6,9.58,44,1789,{r:0.039,p:1.37,t:75,host:'Saturn'}],
    ['triton','Triton','트리톤','위성','Moon',0.4,-2.1,30.1,44,1846,{r:0.212,m:0.0036,p:5.88,t:38,host:'Neptune'}],
    ['charon','Charon','카론','위성','Moon',298.9,-22.7,39.5,42,1978,{r:0.095,p:6.39,t:53,host:'Pluto'}],
    ['halley','Halley’s Comet','핼리 혜성','혜성','Comet',130.5,12.8,17.8,48,1758,{p:27510,host:'Sun'}],
    ['hale-bopp','Hale–Bopp','헤일-밥 혜성','혜성','Comet',290.5,-30.2,55,52,1995,{p:928000,host:'Sun'}],
    ['vesta','Vesta','베스타','소행성','Asteroid',95.3,24.5,2.36,26,1807,{r:0.041,p:1325,t:168,host:'Sun'}],
    ['pallas','Pallas','팔라스','소행성','Asteroid',210.4,8.9,2.77,28,1802,{r:0.04,p:1686,t:164,host:'Sun'}],
    ['eros','Eros','에로스','소행성','Asteroid',320.6,-10.3,1.46,22,1898,{p:643,host:'Sun'}],
    ['bennu','Bennu','베누','소행성','Asteroid',95.1,11.2,1.13,26,1999,{p:436,host:'Sun'}],
    ['ryugu','Ryugu','류구','소행성','Asteroid',260.8,-15.4,1.19,26,1999,{p:474,host:'Sun'}],
    ['arrokoth','Arrokoth','아로코스','카이퍼벨트 천체','Kuiper belt object',296.3,-20.5,44.6,48,2014,{p:108850,t:42,host:'Sun'}],
    ['orcus','Orcus','오르쿠스','카이퍼벨트 천체','Kuiper belt object',130.9,12.1,39.2,42,2004,{p:89600,t:44,host:'Sun'}],
    ['quaoar','Quaoar','콰오아','카이퍼벨트 천체','Kuiper belt object',259.8,-15.9,43.7,44,2002,{p:105700,t:44,host:'Sun'}],
    ['gonggong','Gonggong','공궁','왜행성','Dwarf planet',15.6,9.8,67.5,48,2007,{p:202700,t:30,host:'Sun'}],
    ['oumuamua','‘Oumuamua','오무아무아','성간 천체','Interstellar object',279.5,33.9,50,60,2017,{host:'Interstellar space'}],
    ['borisov','2I/Borisov','보리소프 혜성','성간 혜성','Interstellar comet',165.2,18.6,30,58,2019,{host:'Interstellar space'}],
    ['voyager1','Voyager 1','보이저 1호','탐사선','Space probe',258.0,12.4,162,62,1977,{host:'Interstellar space'}],
  ],
  milkyway: [
    ['proxima','Proxima Centauri','프록시마 센타우리','적색왜성','Red dwarf',217.4,-62.7,4.25,34,1915],
    ['alpha-cen','Alpha Centauri','알파 센타우리','쌍성','Binary star',219.9,-60.8,4.37,32,null],
    ['barnard','Barnard’s Star','바너드 별','적색왜성','Red dwarf',269.5,4.7,5.96,36,1916],
    ['sirius','Sirius','시리우스','항성','Star',101.3,-16.7,8.6,34,null],
    ['eps-eri','Epsilon Eridani','엡실론 에리다니','항성','Star',52.2,-9.5,10.5,36,null],
    ['tau-ceti','Tau Ceti','타우 세티','항성','Star',26.0,-15.9,11.9,36,null],
    ['gliese667','Gliese 667 C','글리제 667 C','적색왜성','Red dwarf',259.9,-34.99,23.6,40,1860],
    ['vega','Vega','베가','항성','Star',279.2,38.8,25,38,null],
    ['fomalhaut','Fomalhaut','포말하우트','항성','Star',344.4,-29.6,25,38,null],
    ['trappist1','TRAPPIST-1','트라피스트-1','적색왜성','Red dwarf',346.6,-5.0,39.5,44,1999],
    ['pollux','Pollux','폴룩스','거성','Giant star',116.3,28.0,34,36,null],
    ['arcturus','Arcturus','아크투루스','거성','Giant star',213.9,19.2,37,36,null],
    ['capella','Capella','카펠라','쌍성','Binary star',79.2,46.0,43,38,null],
    ['aldebaran','Aldebaran','알데바란','거성','Giant star',69.0,16.5,65,40,null],
    ['regulus','Regulus','레굴루스','항성','Star',152.1,11.97,79,40,null],
    ['hyades','Hyades','히아데스 성단','산개성단','Open cluster',66.8,15.9,153,44,null],
    ['pleiades','Pleiades (M45)','플레이아데스 성단','산개성단','Open cluster',56.6,24.1,444,50,null],
    ['polaris','Polaris','북극성','초거성','Supergiant',37.95,89.26,447,48,null],
    ['betelgeuse','Betelgeuse','베텔게우스','적색초거성','Red supergiant',88.8,7.4,548,54,null],
    ['antares','Antares','안타레스','적색초거성','Red supergiant',247.35,-26.43,554,52,null],
    ['kepler186','Kepler-186','케플러-186','적색왜성','Red dwarf',298.5,43.96,582,46,2014],
    ['rigel','Rigel','리겔','청색초거성','Blue supergiant',78.63,-8.2,863,52,null],
    ['orion-nebula','Orion Nebula (M42)','오리온 성운','발광성운','Emission nebula',83.82,-5.39,1344,56,1610],
    ['dumbbell','Dumbbell Nebula (M27)','아령 성운','행성상성운','Planetary nebula',297.7,22.72,1360,52,1764],
    ['ring-nebula','Ring Nebula (M57)','고리 성운','행성상성운','Planetary nebula',283.4,33.03,2566,54,1779],
    ['deneb','Deneb','데네브','초거성','Supergiant',310.36,45.28,2615,54,null],
    ['cats-eye','Cat’s Eye Nebula','고양이눈 성운','행성상성운','Planetary nebula',269.64,66.63,3300,56,1786],
    ['lagoon','Lagoon Nebula (M8)','석호 성운','발광성운','Emission nebula',270.92,-24.38,4100,56,1654],
    ['vy-cma','VY Canis Majoris','큰개자리 VY','극대거성','Hypergiant',110.74,-25.77,4890,62,1801],
    ['trifid','Trifid Nebula (M20)','삼렬 성운','발광성운','Emission nebula',270.62,-23.03,5200,56,1764],
    ['eagle','Eagle Nebula (M16)','독수리 성운','발광성운','Emission nebula',274.7,-13.81,7000,60,1745],
    ['cygnus-x1','Cygnus X-1','백조자리 X-1','블랙홀','Black hole',299.59,35.2,6070,68,1964],
    ['crab','Crab Nebula (M1)','게 성운','초신성 잔해','Supernova remnant',83.63,22.01,6500,62,1731],
    ['eta-carinae','Eta Carinae','에타 카리나에','극대거성','Hypergiant',161.26,-59.87,7500,64,1677],
    ['47-tuc','47 Tucanae','47 투카나에','구상성단','Globular cluster',6.02,-72.08,13000,62,1751],
    ['omega-cen','Omega Centauri','오메가 센타우리','구상성단','Globular cluster',201.7,-47.48,15800,64,1677],
    ['sgr-a','Sagittarius A*','궁수자리 A*','초대질량 블랙홀','Supermassive black hole',266.42,-29.01,26673,90,1974],
  ],
  galaxies: [
    ['lmc','Large Magellanic Cloud','대마젤란은하','왜소은하','Dwarf galaxy',80.89,-69.76,163000,58,null],
    ['smc','Small Magellanic Cloud','소마젤란은하','왜소은하','Dwarf galaxy',13.19,-72.83,203000,58,null],
    ['barnards-galaxy','Barnard’s Galaxy','바너드 은하','왜소은하','Dwarf galaxy',296.24,-14.8,1630000,60,1884],
    ['ic10','IC 10','IC 10','왜소은하','Dwarf galaxy',5.13,59.29,2200000,62,1887],
    ['ic1613','IC 1613','IC 1613','왜소은하','Dwarf galaxy',15.1,2.12,2380000,62,1906],
    ['andromeda','Andromeda Galaxy (M31)','안드로메다 은하','나선은하','Spiral galaxy',10.68,41.27,2537000,72,964],
    ['triangulum','Triangulum Galaxy (M33)','삼각형자리 은하','나선은하','Spiral galaxy',23.46,30.66,2730000,70,1654],
    ['wlm','Wolf–Lundmark–Melotte','볼프-룬드마크-멜로테 은하','왜소은하','Dwarf galaxy',0.15,-15.46,3040000,64,1909],
    ['sculptor','Sculptor Galaxy (NGC 253)','조각가 은하','나선은하','Spiral galaxy',11.89,-25.29,11400000,68,1783],
    ['bodes','Bode’s Galaxy (M81)','보데 은하','나선은하','Spiral galaxy',148.89,69.07,11800000,68,1774],
    ['cigar','Cigar Galaxy (M82)','시가 은하','폭발적 항성생성 은하','Starburst galaxy',148.97,69.68,12000000,70,1774],
    ['centaurus-a','Centaurus A','센타우루스 A','전파은하','Radio galaxy',201.37,-43.02,12000000,72,1826],
    ['southern-pinwheel','Southern Pinwheel (M83)','남쪽 바람개비 은하','나선은하','Spiral galaxy',204.25,-29.87,15000000,68,1752],
    ['black-eye','Black Eye Galaxy (M64)','검은눈 은하','나선은하','Spiral galaxy',194.18,21.68,17000000,68,1779],
    ['pinwheel','Pinwheel Galaxy (M101)','바람개비 은하','나선은하','Spiral galaxy',210.8,54.35,21000000,70,1781],
    ['whirlpool','Whirlpool Galaxy (M51)','소용돌이 은하','나선은하','Spiral galaxy',202.47,47.2,23000000,72,1773],
    ['sunflower','Sunflower Galaxy (M63)','해바라기 은하','나선은하','Spiral galaxy',198.96,42.03,29000000,68,1779],
    ['sombrero','Sombrero Galaxy (M104)','솜브레로 은하','나선은하','Spiral galaxy',190.0,-11.62,29000000,72,1781],
    ['m87','Messier 87','메시에 87','타원은하','Elliptical galaxy',187.71,12.39,53500000,78,1781],
    ['antennae','Antennae Galaxies','더듬이 은하','충돌 은하','Interacting galaxies',180.47,-18.87,60000000,74,1785],
    ['ngc1232','NGC 1232','NGC 1232','나선은하','Spiral galaxy',47.98,-20.58,60000000,70,1784],
    ['ngc1275','Perseus A (NGC 1275)','페르세우스 A','활동은하','Active galaxy',49.95,41.51,237000000,80,1863],
    ['tadpole','Tadpole Galaxy','올챙이 은하','충돌 은하','Interacting galaxy',244.44,55.43,420000000,80,2002],
    ['cartwheel','Cartwheel Galaxy','수레바퀴 은하','고리은하','Ring galaxy',9.72,-33.72,500000000,82,1941],
    ['hoags-object','Hoag’s Object','호그 천체','고리은하','Ring galaxy',230.08,21.58,600000000,84,1950],
    ['cygnus-a','Cygnus A','백조자리 A','전파은하','Radio galaxy',299.87,40.73,760000000,84,1939],
    ['3c273','3C 273','3C 273','퀘이사','Quasar',187.28,2.05,2440000000,88,1963],
    ['baby-boom','Baby Boom Galaxy','베이비붐 은하','폭발적 항성생성 은하','Starburst galaxy',164.55,62.13,12200000000,90,2008],
    ['cr7','CR7','CR7','초기 은하','Early galaxy',150.29,1.94,12500000000,90,2015],
    ['himiko','Himiko','히미코','초기 은하','Early galaxy',34.65,-4.99,12900000000,90,2009],
    ['iok1','IOK-1','IOK-1','초기 은하','Early galaxy',131.15,27.24,12880000000,90,2006],
    ['egs-zs8','EGS-zs8-1','EGS-zs8-1','초기 은하','Early galaxy',215.0,52.87,13100000000,92,2015],
    ['udfj','UDFj-39546284','UDFj-39546284','초기 은하','Early galaxy',53.16,-27.79,13200000000,92,2011],
    ['macs0647','MACS0647-JD','MACS0647-JD','초기 은하','Early galaxy',101.98,70.24,13300000000,92,2012],
    ['gn-z11','GN-z11','GN-z11','초기 은하','Early galaxy',189.22,62.24,13400000000,94,2016],
    ['jades-z14','JADES-GS-z14-0','JADES-GS-z14-0','초기 은하','Early galaxy',53.16,-27.87,13500000000,96,2024],
  ],
  cosmic: [
    ['local-group','Local Group','국부은하군','은하군','Galaxy group',0,0,3000000,72,null],
    ['virgo-cluster','Virgo Cluster','처녀자리 은하단','은하단','Galaxy cluster',187.7,12.7,53800000,76,1781],
    ['fornax-cluster','Fornax Cluster','화로자리 은하단','은하단','Galaxy cluster',54.6,-35.45,62000000,74,null],
    ['virgo-supercluster','Virgo Supercluster','처녀자리 초은하단','초은하단','Supercluster',187.5,13.0,65000000,78,1953],
    ['hydra-centaurus','Hydra–Centaurus Supercluster','바다뱀-센타우루스 초은하단','초은하단','Supercluster',200.0,-35.0,150000000,80,null],
    ['perseus-cluster','Perseus Cluster','페르세우스 은하단','은하단','Galaxy cluster',49.95,41.51,240000000,80,null],
    ['great-attractor','Great Attractor','거대 인력체','중력 이상','Gravitational anomaly',252.5,-44.0,250000000,86,1986],
    ['laniakea','Laniakea Supercluster','라니아케아 초은하단','초은하단','Supercluster',252.5,-44.0,250000000,88,2014],
    ['perseus-pisces','Perseus–Pisces Supercluster','페르세우스-물고기자리 초은하단','초은하단','Supercluster',49.0,42.0,250000000,80,null],
    ['coma-cluster','Coma Cluster','머리털자리 은하단','은하단','Galaxy cluster',194.95,27.98,321000000,82,1933],
    ['hercules-cluster','Hercules Cluster','헤르쿨레스 은하단','은하단','Galaxy cluster',246.2,17.75,500000000,82,null],
    ['shapley','Shapley Supercluster','섀플리 초은하단','초은하단','Supercluster',201.0,-31.0,650000000,84,1930],
    ['bootes-void','Boötes Void','목동자리 공동','공동','Cosmic void',218.0,46.0,700000000,86,1981],
    ['corona-borealis','Corona Borealis Supercluster','북쪽왕관자리 초은하단','초은하단','Supercluster',231.0,30.0,1000000000,84,null],
    ['sloan-wall','Sloan Great Wall','슬론 거대 장벽','은하 필라멘트','Galaxy filament',198.0,3.0,1370000000,88,2003],
    ['kbc-void','KBC Void','KBC 공동','공동','Cosmic void',180.0,0.0,1000000000,86,2013],
    ['bullet-cluster','Bullet Cluster','총알 은하단','충돌 은하단','Colliding clusters',104.65,-55.95,3700000000,90,2006],
    ['phoenix-cluster','Phoenix Cluster','불사조 은하단','은하단','Galaxy cluster',14.24,-42.72,5700000000,88,2010],
    ['el-gordo','El Gordo','엘 고르도 은하단','충돌 은하단','Colliding clusters',5.72,-49.25,7200000000,90,2012],
    ['huge-lqg','Huge-Large Quasar Group','거대 퀘이사군','퀘이사군','Quasar group',164.0,21.0,9000000000,92,2013],
    ['giant-arc','Giant Arc','자이언트 아크','은하 구조','Galaxy structure',207.5,26.0,9200000000,92,2021],
    ['big-ring','Big Ring','빅 링','은하 구조','Galaxy structure',207.5,26.0,9200000000,92,2024],
    ['idcs-j1426','IDCS J1426.5+3508','IDCS J1426 은하단','초기 은하단','Early cluster',216.6,35.14,10000000000,92,2012],
    ['cold-spot','CMB Cold Spot','우주배경복사 콜드 스팟','우주배경복사 이상','CMB anomaly',48.0,-19.0,46500000000,96,2004],
    ['cmb','Cosmic Microwave Background','우주배경복사','우주배경복사','Cosmic microwave background',168.0,-7.0,46500000000,98,1965],
    ['observable-universe','Observable Universe','관측 가능한 우주','우주 지평선','Cosmic horizon',0,0,46500000000,99,null],
  ],
};
function rarityTierForScore(score) {
  return score >= 75 ? 'legendary' : score >= 55 ? 'epic' : score >= 35 ? 'rare' : 'common';
}
/** 알려진 천체 1개를 celestial_bodies 행 형태로 만든다. */
export function knownUniverseBody(regionId, entry) {
  const region = exploreRegion(regionId);
  const [id, name, nameKo, typeKo, typeEn, ra, dec, dist, rarity, year, extra] = entry;
  const distanceLy = regionId === 'solar' ? dist * AU_LY : dist;
  return {
    source: KNOWN_UNIVERSE_SOURCE,
    source_id: `known:${regionId}:${id}`,
    name, host_name: extra?.host || null,
    ra, dec,
    distance_pc: Math.round((distanceLy / 3.26156) * 1e9) / 1e9,
    distance_ly: Math.round(distanceLy * 1e9) / 1e9,
    radius_earth: extra?.r ?? null, mass_earth: extra?.m ?? null,
    orbital_period_days: extra?.p ?? null, eq_temp_k: extra?.t ?? null,
    discovery_year: year ?? null,
    discovery_method: 'Direct observation',
    discovery_facility: region.facility,
    system_star_count: null, system_planet_count: null,
    host_teff_k: null, host_radius_solar: null, host_mass_solar: null,
    rarity_score: rarity, rarity_tier: rarityTierForScore(rarity),
    sector_id: region.sector,
    visual_seed: seedHash(`known:${regionId}:${id}`) % 2147483647,
    origin: 'observed', gen_seed: null, gen_version: null,
    raw: { region: regionId, known_id: id, name_ko: nameKo,
           type_ko: typeKo, type_en: typeEn, known: true,
           ...(regionId === 'solar' ? { distance_au: dist } : {}) },
  };
}
/**
 * 영역 실측이 소진됐을 때의 이론상 천체. 실측인 척하지 않는다:
 * origin='theoretical', 이름도 FL- 접두사로 구분한다.
 */
export function generateRegionTheoreticalBody(seedKey, regionId, sector = 1) {
  const region = exploreRegion(regionId) || EXPLORE_REGIONS.galaxies;
  const sec = Math.max(1, Math.min(region.sectorCount, Math.trunc(Number(sector)) || 1));
  const rng = mulberry32(seedHash(`region-theoretical:${regionId}:${sec}:${String(seedKey)}`));
  const code = (seedHash(`region-name:${String(seedKey)}`) % 0xFFFFFF)
    .toString(36).toUpperCase().padStart(5, '0');
  const spec = {
    solar:    { prefix: 'FL-KBO', typeKo: '카이퍼벨트 천체', typeEn: 'Kuiper belt object',
                dist: () => logUniform(rng, 30, 140) * AU_LY, rarity: [34, 58],
                rarityShift: -16 + (sec - 1) * 2.5 },
    milkyway: { prefix: 'FL-MW', typeKo: '미확인 성운', typeEn: 'Uncharted nebula',
                dist: () => logUniform(rng, 300, 40000), rarity: [36, 68], rarityShift: 0 },
    galaxies: { prefix: 'FL-GX', typeKo: '미확인 은하', typeEn: 'Uncharted galaxy',
                dist: () => logUniform(rng, 1e6, 1.4e10), rarity: [54, 90],
                rarityShift: (sec - 1) * 0.8 },
    cosmic:   { prefix: 'FL-CS', typeKo: '미확인 은하단', typeEn: 'Uncharted cluster',
                dist: () => logUniform(rng, 5e7, 4.65e10), rarity: [68, 95],
                rarityShift: (sec - 1) * 0.5 },
  }[regionId] || {};
  // 섹터 거리 구간 안에서 생성한다. 은하수는 기존 생성 규칙을 유지한다.
  let distanceLy;
  if (regionId !== 'milkyway') {
    const [lo, hi] = regionSectorDistanceRange(regionId, sec);
    distanceLy = logUniform(rng, Math.max(lo, hi / 500), hi);
  } else {
    distanceLy = spec.dist();
  }
  const rarity = Math.min(98, Math.round(
    (uniform(rng, spec.rarity[0], spec.rarity[1]) + (spec.rarityShift || 0)) * 10) / 10);
  const au = regionId === 'solar' ? distanceLy / AU_LY : null;
  return {
    source: THEORETICAL_SOURCE,
    source_id: `FLT-${regionId}-${String(seedKey)}`,
    name: `${spec.prefix}-${code}`, host_name: regionId === 'solar' ? 'Sun' : null,
    ra: Math.round(rng() * 360 * 1e4) / 1e4,
    dec: Math.round((Math.asin(uniform(rng, -1, 1)) * 180 / Math.PI) * 1e4) / 1e4,
    distance_pc: Math.round((distanceLy / 3.26156) * 1000) / 1000,
    distance_ly: Math.round(distanceLy * 1e9) / 1e9,
    radius_earth: regionId === 'solar' ? Math.round(uniform(rng, 0.03, 0.16) * 1000) / 1000 : null,
    mass_earth: null,
    orbital_period_days: au ? Math.round(Math.pow(au, 1.5) * 365.25) : null,
    eq_temp_k: regionId === 'solar' ? Math.round(uniform(rng, 28, 52)) : null,
    discovery_year: null,
    discovery_method: 'Direct observation',
    discovery_facility: 'FIRST LIGHT 우주 관측망',
    system_star_count: null, system_planet_count: null,
    host_teff_k: null, host_radius_solar: null, host_mass_solar: null,
    rarity_score: rarity, rarity_tier: rarityTierForScore(rarity),
    sector_id: region.sector,
    visual_seed: seedHash(`visual:${String(seedKey)}`) % 2147483647,
    origin: 'theoretical', gen_seed: String(seedKey),
    gen_version: THEORETICAL_GEN_VERSION,
    raw: { region: regionId, region_sector: sec, name_ko: `${spec.prefix}-${code}`,
           type_ko: spec.typeKo, type_en: spec.typeEn, known: false,
           ...(au ? { distance_au: Math.round(au * 10) / 10 } : {}) },
  };
}
/**
 * 영역 신호 선택: 망원경 등급 보너스가 높을수록 고등급 천체가 더 자주
 * 뽑힌다. grade_bias=1이면 균등, 최고 망원경일수록 희귀 천체 쪽으로 기운다.
 */
export function pickRegionSignals(candidates, count, gradeBias = 1, rand = Math.random,
  sector = 1, sectorCount = 1) {
  const pool = [...candidates];
  const picked = [];
  // 섹터가 깊을수록 고등급 쪽으로 더 기운다 (망원경 보너스와 합산).
  const depth = sectorCount > 1
    ? Math.max(0, Math.min(1, ((Number(sector) || 1) - 1) / (sectorCount - 1))) : 0;
  const tilt = Math.min(1.2, Math.max(0, ((Number(gradeBias) || 1) - 1) / 4) + depth * 0.6);
  while (picked.length < count && pool.length) {
    const weights = pool.map(c => Math.exp((signalGrade(c.rarity_score) - 7) * tilt * 0.3));
    let x = rand() * weights.reduce((a, b) => a + b, 0);
    let idx = weights.length - 1;
    for (let i = 0; i < weights.length; i++) { if ((x -= weights[i]) <= 0) { idx = i; break; } }
    picked.push(pool.splice(idx, 1)[0]);
  }
  return picked;
}

function gauss(rng) { // Box-Muller
  const u = Math.max(rng(), 1e-9), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const logUniform = (rng, lo, hi) => Math.exp(Math.log(lo) + rng() * (Math.log(hi) - Math.log(lo)));
const uniform = (rng, lo, hi) => lo + rng() * (hi - lo);
function pickWeighted(rng, table) {
  let r = rng();
  for (const [w, v] of table) { if ((r -= w) <= 0) return v; }
  return table[table.length - 1][1];
}

/**
 * 이론상 천체 1개 생성. 같은 seedKey+sector면 항상 같은 결과(결정적).
 * 반환 필드는 celestial_bodies 컬럼과 1:1 대응한다.
 */
export function generateTheoreticalBody(seedKey, sector) {
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  const rng = mulberry32(seedHash(`theoretical:v${THEORETICAL_GEN_VERSION}:${s}:${String(seedKey)}`));

  // 거리: 섹터별 구간(sectorDistanceRange, 클라이언트와 동일)에서 로그균일.
  // 섹터 99까지 계속 멀어진다 (최대 42만 광년).
  const [dLo, dHi] = sectorDistanceRange(s);
  const distanceLy = logUniform(rng, dLo, dHi);

  // 모항성: 항성형 분포 (M 55% / K 25% / G 12% / F 6% / A 2%)
  const host = pickWeighted(rng, [
    [0.55, { type: 'M', teff: [2600, 3900], mass: [0.1, 0.6], radius: [0.15, 0.6] }],
    [0.25, { type: 'K', teff: [3900, 5300], mass: [0.6, 0.9], radius: [0.6, 0.95] }],
    [0.12, { type: 'G', teff: [5300, 6000], mass: [0.9, 1.1], radius: [0.95, 1.15] }],
    [0.06, { type: 'F', teff: [6000, 7500], mass: [1.1, 1.6], radius: [1.15, 1.6] }],
    [0.02, { type: 'A', teff: [7500, 10000], mass: [1.6, 2.5], radius: [1.6, 2.5] }],
  ]);
  const hostTeff = uniform(rng, ...host.teff);
  const hostMass = uniform(rng, ...host.mass);
  const hostRadius = uniform(rng, ...host.radius);

  // 행성 반지름: 관측 분포의 봉우리(슈퍼지구/서브넵튠) + 가스거인 꼬리
  const radiusClass = pickWeighted(rng, [[0.45, 1.8], [0.30, 3.2], [0.15, 5.5], [0.10, 11]]);
  const radiusEarth = Math.min(22, Math.max(0.5, radiusClass * Math.exp(gauss(rng) * 0.32)));

  // 질량: 구간별 질량-반지름 관계 + 산포
  let massEarth;
  if (radiusEarth < 2) massEarth = Math.pow(radiusEarth, 3.7) * uniform(rng, 0.7, 1.2);
  else if (radiusEarth < 6) massEarth = 1.4 * Math.pow(radiusEarth, 1.9) * uniform(rng, 0.6, 1.1);
  else massEarth = 40 * Math.pow(radiusEarth / 6, 1.6) * uniform(rng, 0.7, 1.8);
  massEarth = Math.min(4000, Math.max(0.1, massEarth));

  // 공전주기 → 케플러 제3법칙 궤도반경 → 평형온도 (알베도 0.3 가정)
  const periodDays = logUniform(rng, 1, 1500);
  const aAU = Math.cbrt(hostMass * Math.pow(periodDays / 365.25, 2));
  const eqTempK = Math.min(2500, Math.max(40,
    hostTeff * Math.sqrt((0.00465 * hostRadius) / (2 * aAU)) * Math.pow(0.7, 0.25)));

  // 발견 방식: 먼 섹터일수록 미시중력렌즈 비중 증가
  const microW = s >= 3 ? 0.25 : 0.10;
  const method = pickWeighted(rng, [
    [0.55 - microW / 2, 'Transit'], [0.25, 'Radial Velocity'],
    [microW, 'Microlensing'], [0.05, 'Imaging'], [0.05 + microW / 2, 'Transit Timing Variations'],
  ]);

  // 희귀도: 거리(로그) + 지구 유사도(반지름·온도) — 실측 카탈로그와 같은 임계값
  const distScore = Math.min(1, Math.log10(distanceLy / 4) / Math.log10(120000 / 4));
  const radiusSim = Math.exp(-Math.pow(Math.log(radiusEarth / 1.3), 2) / 0.45);
  const tempSim = Math.exp(-Math.pow((eqTempK - 255) / 55, 2));
  const rarityScore = Math.round((15 * distScore + 42.5 * radiusSim + 42.5 * tempSim) * 100) / 100;
  const rarityTier = rarityScore >= 75 ? 'legendary' : rarityScore >= 55 ? 'epic'
    : rarityScore >= 35 ? 'rare' : 'common';

  // 명명: FL-{코드} 모항성 + 행성 문자. 실측 명명과 겹치지 않는 탐사 명명 체계.
  const code = (seedHash(`name:${String(seedKey)}`) % 0xFFFFFF).toString(36).toUpperCase().padStart(5, '0');
  const hostName = `FL-${code}`;
  const letter = 'bcde'[Math.floor(rng() * 4)];

  return {
    source: THEORETICAL_SOURCE,
    source_id: `FLT-${String(seedKey)}`,
    name: `${hostName} ${letter}`,
    host_name: hostName,
    ra: Math.round(rng() * 360 * 1e4) / 1e4,
    dec: Math.round((Math.asin(uniform(rng, -1, 1)) * 180 / Math.PI) * 1e4) / 1e4,
    distance_pc: Math.round((distanceLy / 3.26156) * 1000) / 1000,
    distance_ly: Math.round(distanceLy * 1000) / 1000,
    radius_earth: Math.round(radiusEarth * 1000) / 1000,
    mass_earth: Math.round(massEarth * 1000) / 1000,
    orbital_period_days: Math.round(periodDays * 1000) / 1000,
    eq_temp_k: Math.round(eqTempK * 10) / 10,
    discovery_year: null, // 실측이 아니므로 발견 연도 없음 (UI에서 이론 표기)
    discovery_method: method,
    discovery_facility: 'FIRST LIGHT 우주 관측망',
    system_star_count: rng() < 0.3 ? 2 : 1,
    system_planet_count: 1 + Math.floor(rng() * 5),
    host_teff_k: Math.round(hostTeff),
    host_radius_solar: Math.round(hostRadius * 1000) / 1000,
    host_mass_solar: Math.round(hostMass * 1000) / 1000,
    host_spectral_type: host.type,
    rarity_score: rarityScore,
    rarity_tier: rarityTier,
    sector_id: s,
    visual_seed: seedHash(`visual:${String(seedKey)}`) % 2147483647,
    origin: 'theoretical',
    gen_seed: String(seedKey),
    gen_version: THEORETICAL_GEN_VERSION,
  };
}

// ───────────────────────── 신호 등급 1~12 ─────────────────────────
//
// 희귀도 점수(0~100)를 12등급으로 환산한다. 실측 카탈로그 점수 분포
// (중앙값 25, p90 45, 최대 ~83)에 맞춰 구간을 나눠 11·12등급은 최상위 전설급만 닿는다.
// 등급은 신호 카드/조준 마커에 표시되고, 발견 보상(데이터 조각)이 등급에 비례한다.
const SIGNAL_GRADE_BANDS = [15, 22, 28, 34, 40, 46, 52, 60, 70, 76, 82]; // 미만이면 해당 등급
// 희귀 탐사 티켓: 보유 티켓이 희귀 행성 탐색·발사에 실제로 쓰인다.
//  발견 성공 G10+ : 1장 (실패 시 차감 없음)
//  발사 G7~9 : 1장, G10+ : 2장 (선착 경쟁 참가 허가)
// 티켓은 발견·도착·출석·초대로 다시 얻으므로 희귀 탐사 루프가 닫힌다.
export function rareTicketCost(grade, action) {
  const g = int(grade) || 1;
  if (action === 'discover') return g >= 10 ? 1 : 0;
  if (action === 'launch') return g >= 10 ? 2 : g >= 7 ? 1 : 0;
  return 0;
}
export function signalGrade(rarityScore) {
  const score = Number(rarityScore) || 0;
  let grade = 1;
  for (const band of SIGNAL_GRADE_BANDS) { if (score >= band) grade++; else break; }
  return Math.min(12, grade);
}
/**
 * 발견 보상 데이터 조각: 1등급 45개 → 12등급 210개.
 * 초반 재화 상향(2026-12-24): 15+8g → 30+15g. 에너지 상한이 반복
 * 파밍을 막으므로 초반 흥미를 위해 넉넉히 준다.
 */
export function discoveryShardReward(grade) {
  return 30 + Math.min(12, Math.max(1, Math.trunc(Number(grade)) || 1)) * 15;
}
/**
 * 발견 보상 크레딧. 등급 제곱 비례라 고등급이 확실히 크다:
 * G1 45 · G3 225 · G5 525 · G7 945 · G10 1,800 · G12 2,520.
 * 초반 재화 상향(2026-12-24): 8g+4g² → 30g+15g².
 */
export function discoveryCreditReward(grade) {
  const g = Math.min(12, Math.max(1, Math.trunc(Number(grade)) || 1));
  return 30 * g + 15 * g * g;
}

/**
 * 첫 항행 훈련 부스트: 계정 첫 발사(기존 미션 0건)는 항행 시간을 최대 5분으로
 * 압축해 첫 세션 안에 소유 경험을 준다. 이후 항행은 현실 시간 그대로 유지.
 */
export const TRAINING_BOOST_MAX_SEC = 5 * 60; // 첫 세션 소유 완결 (기획 토론)
export function trainingBoostDurationSec(durationSec, isFirstLaunch) {
  const sec = Math.max(0, Number(durationSec) || 0);
  return isFirstLaunch ? Math.min(sec, TRAINING_BOOST_MAX_SEC) : sec;
}

/**
 * 랭킹 점수: 보유 행성 1개의 등급 가중 점수 (등급 제곱, G1=1 … G12=144).
 * 보유 개수 수량전이 아니라 고등급 보유가 순위를 정한다.
 * 이론상 천체는 실측 카탈로그 수집 가치와 차등해 절반(올림)으로 친다.
 */
export function planetScore(rarityScore, origin) {
  const g = signalGrade(rarityScore);
  return origin === 'theoretical' ? Math.ceil((g * g) / 2) : g * g;
}
/** signalGrade()의 SQL 미러 (별칭 b의 rarity_score 기준). planetScore와 반드시 동기화. */
const GRADE_SQL = `(1 + (COALESCE(b.rarity_score, 0) >= 15)::int
  + (COALESCE(b.rarity_score, 0) >= 22)::int + (COALESCE(b.rarity_score, 0) >= 28)::int
  + (COALESCE(b.rarity_score, 0) >= 34)::int + (COALESCE(b.rarity_score, 0) >= 40)::int
  + (COALESCE(b.rarity_score, 0) >= 46)::int + (COALESCE(b.rarity_score, 0) >= 52)::int
  + (COALESCE(b.rarity_score, 0) >= 60)::int + (COALESCE(b.rarity_score, 0) >= 70)::int
  + (COALESCE(b.rarity_score, 0) >= 76)::int + (COALESCE(b.rarity_score, 0) >= 82)::int)`;
/** planetScore()의 SQL 미러 (별칭 b 기준) */
const PLANET_SCORE_SQL = `(CASE WHEN b.origin = 'theoretical'
  THEN ceil((${GRADE_SQL}) * (${GRADE_SQL}) / 2.0)::int
  ELSE (${GRADE_SQL}) * (${GRADE_SQL}) END)`;

// ───────────────────────── 일일 관측 과제 ─────────────────────────
//
// 오늘(UTC) 행동 기반 3종. 진행도는 기존 테이블(발견/이벤트 추첨/미션)에서
// 집계하고, 수령은 reward_grants 멱등키(daily:{user}:{date}:{quest})로
// 중복 수령을 막는다. 별도 테이블 없이 스키마 변경 없이 동작한다.
export const DAILY_QUESTS = [
  { id: 'discover_planet', target: 1, reward: { credits: 500, data_shards: 50, propellant: 0 } },
  { id: 'observe_event', target: 1, reward: { credits: 500, data_shards: 30, propellant: 300 } },
  { id: 'launch_rocket', target: 1, reward: { credits: 500, data_shards: 30, propellant: 300 } },
];
export function dailyQuestDef(questId) {
  return DAILY_QUESTS.find(q => q.id === questId) || null;
}
/** counts {discover_planet, observe_event, launch_rocket}, claimedIds Set/배열 → 과제 상태 배열 */
export function dailyQuestState(counts = {}, claimedIds = []) {
  const claimed = new Set(claimedIds);
  return DAILY_QUESTS.map(q => {
    const progress = Math.max(0, Math.trunc(Number(counts[q.id])) || 0);
    return {
      id: q.id, target: q.target, progress: Math.min(progress, q.target),
      completed: progress >= q.target, claimed: claimed.has(q.id),
      reward: { ...q.reward },
    };
  });
}

// ───────────────────────── 신호 등급 발생 확률 ─────────────────────────
//
// 희귀 행성은 희소해야 가치가 있다. 후보 풀의 원분포(실측 섹터1 G7+ 8.3%,
// 이론 천체 생성 G7+ 13~36%)를 그대로 쓰면 고등급이 너무 흔하므로, 스캔
// 신호는 아래 목표 가중치로 등급을 먼저 굴린 뒤 그 등급 후보 중에서 뽑는다.
//
// 신호 1개당 목표 확률 (섹터 1 기준, %):
//   등급        1     2     3     4     5     6     7     8     9     10    11    12
//   기본 망원경 31    25    18    12    7.5   4     1.5   0.6   0.25  0.09  0.04  0.02
//   최고 망원경 16    19    19    15    11    9.2   6     3     1.2   0.36  0.16  0.08
// 즉 기본 망원경은 G7+ 2.5% · G10+ 0.15%, 최고 망원경(grade_bias 5)은
// G7+ 10.8% · G10+ 0.6%로 오른다. 기존 G10 몫을 G10~G12로 나눠 총량은 유지한다. 중간 망원경은 grade_bias(1~5)에 비례해 보간한다.
// 섹터가 깊어질수록 G7+ 가중치가 99까지 계속 올라간다 (최대 ×2.2, 중간
// 등급 G4~G6도 최대 ×1.45까지 함께 올라 분포 자체가 오른쪽으로 이동한다).
// 굴린 등급 후보가 풀에 없으면 가까운 하위 등급으로 내려간다(희소성 유지).
// 하위도 없을 때만(카탈로그 소진 말기) 남은 후보 중 가장 낮은 등급을 쓴다.
const SIGNAL_GRADE_WEIGHTS_BASE = [31, 25, 18, 12, 7.5, 4, 1.5, 0.6, 0.25, 0.09, 0.04, 0.02];
const SIGNAL_GRADE_WEIGHTS_TOP = [16, 19, 19, 15, 11, 9.2, 6, 3, 1.2, 0.36, 0.16, 0.08];
export function signalGradeWeights(gradeBias = 1, sector = 1, highGradeBoost = 1) {
  const t = Math.min(1, Math.max(0, ((Number(gradeBias) || 1) - 1) / 4));
  // 클라이언트 signalGradeWeights 미러: 섹터 보너스는 8에서 멈추지 않고
  // 99까지 자란다 (G7+ 최대 ×2.2, G4~G6 최대 ×1.45).
  const s = Math.max(1, Math.trunc(Number(sector)) || 1);
  const depth = Math.sqrt(Math.max(0, (s - 1) / 98));
  const boost = 1 + 1.2 * depth, midBoost = 1 + 0.45 * depth;
  const weights = SIGNAL_GRADE_WEIGHTS_BASE.map((w, i) => {
    const mixed = w + (SIGNAL_GRADE_WEIGHTS_TOP[i] - w) * t;
    return i >= 6 ? mixed * boost * highGradeBoost : i >= 3 ? mixed * midBoost : mixed;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => w / total);
}
/** 가중치로 신호 등급(1~12) 하나를 굴린다. rand는 [0,1) 난수 함수. */
export function rollSignalGrade(gradeBias = 1, sector = 1, rand = Math.random, highGradeBoost = 1) {
  const weights = signalGradeWeights(gradeBias, sector, highGradeBoost);
  let x = rand();
  for (let g = 1; g <= 12; g++) { if ((x -= weights[g - 1]) < 0) return g; }
  return 12;
}
/**
 * 후보(rarity_score 보유)들에서 목표 등급 가중치대로 count개를 뽑는다.
 * 등급을 굴린 뒤 그 등급 후보 중 무작위 1개, 없으면 가까운 하위 등급으로.
 */
export function pickSignalsByGrade(candidates, count, gradeBias = 1, sector = 1, rand = Math.random, highGradeBoost = 1) {
  const pool = [...candidates];
  const picked = [];
  while (picked.length < count && pool.length) {
    const target = rollSignalGrade(gradeBias, sector, rand, highGradeBoost);
    let idx = -1;
    for (let g = target; g >= 1 && idx < 0; g--) {
      const same = pool.map((c, i) => [c, i]).filter(([c]) => signalGrade(c.rarity_score) === g);
      if (same.length) idx = same[Math.floor(rand() * same.length)][1];
    }
    if (idx < 0) { // 하위 등급이 전혀 없음: 남은 것 중 가장 낮은 등급
      let lowest = Infinity;
      pool.forEach((c, i) => {
        const g = signalGrade(c.rarity_score);
        if (g < lowest) { lowest = g; idx = i; }
      });
    }
    picked.push(pool.splice(idx, 1)[0]);
  }
  return picked;
}

// ───────────────────────── 행성 별칭 (탐사대 최초 포착자 명명) ─────────────────────────
//
// 별칭은 공식명이 아니라 탐사대 명칭이다. 탐사대 최초 포착자만 지을 수 있고,
// 모든 사용자에게 공식명과 함께 "명명: {발견자} 탐사대장"으로 공유 표시된다.
const NICKNAME_BANNED = ['admin', 'administrator', '운영자', '관리자', 'official', '공식',
  '시발', '씨발', '병신', '개새끼', '좆', 'fuck', 'shit', 'bitch'];
export function validateNickname(raw) {
  if (raw === null || raw === undefined) return { ok: true, nickname: null };
  if (typeof raw !== 'string' || hasUnsafeText(raw)) {
    return { ok: false, error: '별칭에 사용할 수 없는 문자가 있습니다.' };
  }
  const nickname = raw.trim().replace(/\s+/g, ' ');
  if (!nickname) return { ok: true, nickname: null }; // 빈 값 = 별칭 삭제
  if (graphemeLength(nickname) > 24) return { ok: false, error: '별칭은 24자 이하여야 합니다.' };
  if (/[<>&"'`\\/]/.test(nickname)) {
    return { ok: false, error: '별칭에 사용할 수 없는 문자가 있습니다.' };
  }
  if (/https?:|www\.|\.com|\.net|\.kr/i.test(nickname)) {
    return { ok: false, error: '별칭에 링크를 넣을 수 없습니다.' };
  }
  const lower = nickname.toLowerCase();
  if (NICKNAME_BANNED.some(w => lower.includes(w))) {
    return { ok: false, error: '사용할 수 없는 별칭입니다.' };
  }
  return { ok: true, nickname };
}

// ───────────────────────── 탐사권 거래소 (순수 로직) ─────────────────────────
//
// 고정가 등록 + 매수 제안. 수수료 6% = 발견자 로열티 2% + 소각 3% + 시즌 풀 1%.
// 경제 수술 2차: 소각 몫을 2%→3%로 올려 거래가 지속 싱크가 되게 했다.
// 시즌 풀은 별도 지갑 없이 소각 처리하되 원장에 사유를 나눠 기록한다.
// 실제 돈 이동은 db/schema.sql execute_planet_trade()가 원자 처리하며,
// 아래 planetTradeFees()와 반드시 같은 계산이어야 한다.
export const PLANET_PRICE_MIN = 10;
export const PLANET_PRICE_MAX = 100_000_000;
export const PLANET_TRADE_FEE_RATE = 0.06;

/** 거래 가격 검증: 범위 안 정수면 그 값, 아니면 null */
export function validatePlanetPrice(raw) {
  const price = strictInt(raw);
  if (price === null || price < PLANET_PRICE_MIN || price > PLANET_PRICE_MAX) return null;
  return price;
}
/** 일반 거래 가격 검증 (로켓/아이템): 상한만 다르고 규칙은 동일 */
export function validateTradePrice(raw, max) {
  const price = strictInt(raw);
  if (price === null || price < PLANET_PRICE_MIN || price > max) return null;
  return price;
}

/**
 * 수수료 분해 (내림 기준). fee = royalty + burn + season_pool 이 항상 성립한다.
 * 발견자가 없으면 로열티 몫까지 소각되는데, 그 판정은 DB 함수가 한다.
 */
export function planetTradeFees(price) {
  const p = Math.max(0, Math.trunc(Number(price)) || 0);
  const fee = Math.floor(p * 0.06);
  const royalty = Math.floor(p * 0.02);
  const burn = Math.floor(p * 0.03);
  const seasonPool = fee - royalty - burn;
  return {
    price_credits: p,
    fee_credits: fee,
    royalty_credits: royalty,
    burn_credits: burn,
    season_pool_credits: seasonPool,
    seller_receives_credits: p - fee,
  };
}

// ───────────────────────── 방명록 (순수 로직) ─────────────────────────

export const GUESTBOOK_MAX_LENGTH = 120;

/** 방명록 한 줄 검증: 1~120자, 링크·금칙어·제어문자 금지 (별칭 규칙과 같은 기준) */
export function validateGuestbookMessage(raw) {
  if (typeof raw !== 'string' || hasUnsafeText(raw)) {
    return { ok: false, error: '방명록에 사용할 수 없는 문자가 있습니다.' };
  }
  const message = raw.trim().replace(/\s+/g, ' ');
  if (!message) return { ok: false, error: '방명록 내용을 입력해 주세요.' };
  if (graphemeLength(message) > GUESTBOOK_MAX_LENGTH) {
    return { ok: false, error: `방명록은 ${GUESTBOOK_MAX_LENGTH}자까지 남기실 수 있습니다.` };
  }
  if (/[<>&"'`\\/]/.test(message)) {
    return { ok: false, error: '방명록에 사용할 수 없는 문자가 있습니다.' };
  }
  if (/https?:|www\.|\.com|\.net|\.kr|\.io|\.gg/i.test(message)) {
    return { ok: false, error: '방명록에 링크를 넣으실 수 없습니다.' };
  }
  const lower = message.toLowerCase();
  if (NICKNAME_BANNED.some(w => lower.includes(w))) {
    return { ok: false, error: '사용하실 수 없는 표현이 들어 있습니다. 다듬어서 다시 남겨 주세요.' };
  }
  return { ok: true, message };
}

// ───────────────────────── 건의·버그 신고 게시판 (순수 로직) ─────────────────────────
//
// 신고 전체 목록·상세는 관리자만 본다. 일반 유저는 본인 신고 상태만 확인한다.
// 관리자 계정은 환경변수 ADMIN_EMAILS(쉼표 구분)로 지정하고, 미설정 시
// 기본값은 서비스 운영자 계정 하나뿐이다. 탐사대장명 devsunset도 관리자로 본다
// (이메일이 바뀌어도 운영자 본인이 잠기지 않게 하는 안전장치).

export const REPORT_CATEGORIES = ['bug', 'suggestion', 'other'];
export const REPORT_STATUSES = ['received', 'reviewing', 'resolved', 'rejected'];
export const REPORT_TITLE_MAX = 120;
export const REPORT_BODY_MAX = 4000;
export const REPORT_REPLY_MAX = 2000;
export const REPORT_GUEST_NAME_MAX = 24;
export const DEFAULT_ADMIN_EMAILS = ['devsunset@gmail.com'];
// 주의: 탐사대장명(name)은 가입 시 누구나 정할 수 있어 관리자 판정에 쓰면 안 된다.
// (과거 name='devsunset' 안전장치는 사칭 가입으로 관리자 권한을 얻는 구멍이었다.)
export const ADMIN_USERNAMES = [];

/** 관리자 이메일 목록: ADMIN_EMAILS 환경변수(쉼표 구분)가 있으면 그것, 없으면 기본값 */
export function adminEmails(env = {}) {
  const raw = String(env.ADMIN_EMAILS || '').trim();
  if (!raw) return [...DEFAULT_ADMIN_EMAILS];
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

/** 관리자 판정: 이메일(ADMIN_EMAILS)만. 이름은 사칭 가능하므로 판정 근거가 아니다. */
export function isAdminUser(user, env = {}) {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  return !!email && adminEmails(env).includes(email);
}

// 제어문자·보이지 않는 문자는 조용히 지우지 않고 거부한다 (null 반환)
const cleanReportText = raw => {
  if (typeof raw !== 'string') return null;
  if (hasUnsafeText(raw, { allowNewline: true })) return null;
  return raw.trim();
};

/**
 * 신고 작성 검증. 분류·제목·내용 길이와 게스트 닉네임을 검사한다.
 * 반환: { ok:true, category, title, body, guest_name } 또는 { ok:false, error }
 */
export function validateReportInput(raw = {}, { guest = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '분류는 버그·건의·기타 중에서 골라 주세요.' };
  }
  const category = raw.category;
  if (!REPORT_CATEGORIES.includes(category)) {
    return { ok: false, error: '분류는 버그·건의·기타 중에서 골라 주세요.' };
  }
  const titleRaw = cleanReportText(raw.title);
  if (titleRaw === null) return { ok: false, error: '제목에 사용할 수 없는 문자가 있습니다.' };
  const title = titleRaw.replace(/\s+/g, ' ');
  if (!title) return { ok: false, error: '제목을 입력해 주세요.' };
  if (graphemeLength(title) > REPORT_TITLE_MAX) {
    return { ok: false, error: `제목은 ${REPORT_TITLE_MAX}자까지 입력하실 수 있습니다.` };
  }
  const body = cleanReportText(raw.body);
  if (body === null) return { ok: false, error: '내용에 사용할 수 없는 문자가 있습니다.' };
  if (!body) return { ok: false, error: '내용을 입력해 주세요.' };
  if (graphemeLength(body) > REPORT_BODY_MAX) {
    return { ok: false, error: `내용은 ${REPORT_BODY_MAX}자까지 입력하실 수 있습니다.` };
  }
  let guestName = null;
  if (guest) {
    const gRaw = cleanReportText(raw.guest_name ?? raw.guestName);
    if (gRaw === null) return { ok: false, error: '닉네임에 사용할 수 없는 문자가 있습니다.' };
    guestName = gRaw.replace(/\s+/g, ' ');
    if (!guestName) return { ok: false, error: '닉네임을 입력해 주세요. 로그인하시면 자동으로 기록됩니다.' };
    if (graphemeLength(guestName) > REPORT_GUEST_NAME_MAX) {
      return { ok: false, error: `닉네임은 ${REPORT_GUEST_NAME_MAX}자까지 입력하실 수 있습니다.` };
    }
    if (/[<>&"'`\\/]/.test(guestName)) {
      return { ok: false, error: '닉네임에 사용할 수 없는 문자가 있습니다.' };
    }
  }
  return { ok: true, category, title, body, guest_name: guestName };
}

/** 자동 첨부 정보 정리: 허용 키만, 문자열 길이 제한. 이상한 값은 버린다. */
export function sanitizeReportContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const str = (key, max) => {
    const v = raw[key];
    if (typeof v === 'string' && v.trim() && !hasUnsafeText(v)) {
      out[key] = graphemeSlice(v.trim(), max);
    }
  };
  str('route', 80);
  str('hash', 200);
  str('url', 300);
  str('lang', 10);
  str('user_agent', 300);
  str('platform', 60);
  str('timezone', 60);
  for (const key of ['viewport_w', 'viewport_h', 'screen_w', 'screen_h']) {
    const v = strictInt(raw[key]);
    if (v !== null && v > 0 && v < 100000) out[key] = v;
  }
  if (typeof raw.touch === 'boolean') out.touch = raw.touch;
  return out;
}

/** 관리자 상태·답변 검증. status/reply 둘 다 없으면 오류. reply ''는 답변 삭제. */
export function validateReportUpdate(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '변경하실 상태나 답변을 입력해 주세요.' };
  }
  const hasStatus = raw.status !== undefined && raw.status !== null && raw.status !== '';
  const hasReply = raw.reply !== undefined && raw.reply !== null;
  if (!hasStatus && !hasReply) {
    return { ok: false, error: '변경하실 상태나 답변을 입력해 주세요.' };
  }
  let status = null;
  if (hasStatus) {
    status = raw.status;
    if (!REPORT_STATUSES.includes(status)) {
      return { ok: false, error: '상태는 접수·확인 중·처리 완료·반려 중에서 골라 주세요.' };
    }
  }
  let reply;
  if (hasReply) {
    reply = cleanReportText(raw.reply);
    if (reply === null) return { ok: false, error: '답변에 사용할 수 없는 문자가 있습니다.' };
    if (graphemeLength(reply) > REPORT_REPLY_MAX) {
      return { ok: false, error: `답변은 ${REPORT_REPLY_MAX}자까지 입력하실 수 있습니다.` };
    }
    if (!reply) reply = null; // 빈 답변 = 삭제
  }
  return { ok: true, status, reply, has_reply: hasReply };
}

export const REPORT_STATUS_LABELS = {
  received: '접수', reviewing: '확인 중', resolved: '처리 완료', rejected: '반려',
};

// ───────────────────────── 키셋 커서 페이지네이션 (순수 로직) ─────────────────────────
//
// 커서 = base64url(JSON {ts, id}). ts는 DB가 준 ISO 문자열(마이크로초 포함)을 그대로
// 보존한다 (JS Date로 변환하면 ms로 잘려 같은 ms 행을 건너뛸 수 있다).
// 정렬은 항상 (ts DESC, id DESC), 다음 페이지는 (ts, id) < (cursor.ts, cursor.id).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/;

export function encodeCursor({ ts, id }) {
  return b64url(new TextEncoder().encode(JSON.stringify({ ts, id })));
}

/** 유효하지 않으면 null. */
export function decodeCursor(str) {
  try {
    const obj = JSON.parse(new TextDecoder().decode(fromB64url(String(str))));
    if (!obj || typeof obj.ts !== 'string' || typeof obj.id !== 'string') return null;
    if (!CURSOR_TS_RE.test(obj.ts) || Number.isNaN(Date.parse(obj.ts))) return null;
    if (!UUID_RE.test(obj.id)) return null;
    return { ts: obj.ts, id: obj.id };
  } catch { return null; }
}

/** ?limit=&cursor= 파싱. limit 기본 20, 상한 50(clamp), 비정상 값/커서는 400. */
export function parsePageParams(searchParams, { defaultLimit = 20, maxLimit = 50 } = {}) {
  let limit = defaultLimit;
  const limitRaw = searchParams.get('limit');
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) {
      throw new HttpError(400, 'bad_pagination', 'limit은 1 이상의 정수여야 합니다.');
    }
    limit = Math.min(Number(limitRaw), maxLimit);
  }
  const cursorRaw = searchParams.get('cursor');
  let cursor = null;
  if (cursorRaw !== null && cursorRaw !== '') {
    cursor = decodeCursor(cursorRaw);
    if (!cursor) throw new HttpError(400, 'bad_cursor', 'cursor가 올바르지 않습니다.');
  }
  return { limit, cursor };
}

/** ?limit=&offset= 파싱 (거래소·랭킹용). limit 기본 20·상한 50, 비정상 값은 400. */
export function parseLimitOffset(searchParams, { defaultLimit = 20, maxLimit = 50 } = {}) {
  const limitRaw = searchParams.get('limit');
  const offsetRaw = searchParams.get('offset');
  if (limitRaw !== null && (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1)) {
    throw new HttpError(400, 'bad_pagination', '한 번에 불러올 개수는 1 이상의 정수여야 합니다.');
  }
  if (offsetRaw !== null && !/^\d+$/.test(offsetRaw)) {
    throw new HttpError(400, 'bad_pagination', '건너뛸 개수는 0 이상의 정수여야 합니다.');
  }
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  // 거대한 offset은 Postgres bigint 범위를 넘어 500이 되므로 상한을 둔다
  if (!Number.isSafeInteger(offset) || offset > 1_000_000) {
    throw new HttpError(400, 'bad_pagination', '건너뛸 개수가 너무 큽니다.');
  }
  return {
    limit: Math.min(limitRaw === null ? defaultLimit : Number(limitRaw), maxLimit),
    offset,
  };
}

export const MISSION_STATUSES = ['enroute', 'arrived_won', 'arrived_lost', 'recalled', 'failed'];

/** ?status=enroute 또는 ?status=arrived_won,arrived_lost. 없으면 null(전체), 열거 외 값은 400. */
export function parseMissionStatusParam(searchParams) {
  const raw = searchParams.get('status');
  if (raw === null || raw === '') return null;
  const statuses = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean)
    .flatMap(s => s === 'arrived' ? ['arrived_won', 'arrived_lost'] : [s]))];
  if (!statuses.length || statuses.some(s => !MISSION_STATUSES.includes(s))) {
    throw new HttpError(400, 'bad_status', `status는 ${MISSION_STATUSES.join('|')} 중 하나여야 합니다.`);
  }
  return statuses;
}

// ───────────────────────── 암호 (WebCrypto) ─────────────────────────

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const fromB64url = s => fromB64(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));

export async function hashPassword(password, iterations = 100000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(bits)}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, iterStr, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'pbkdf2') return false;
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations: Number(iterStr) }, key, 256);
    const a = new Uint8Array(bits), b = fromB64(hashB64);
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  } catch { return false; }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signJwt(payload, secret) {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

export async function verifyJwt(token, secret) {
  try {
    const [head, body, sig] = String(token).split('.');
    if (!head || !body || !sig) return null;
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret),
      fromB64url(sig), enc.encode(`${head}.${body}`));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Number.isFinite(payload.exp)
        || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ───────────────────────── Neon SQL-over-HTTP ─────────────────────────

function neonEndpoint(databaseUrl) {
  const u = new URL(databaseUrl);
  return `https://${u.hostname}/sql`;
}

async function neonFetch(env, body) {
  if (!env.DATABASE_URL) throw new HttpError(503, 'db_not_configured', '데이터베이스가 아직 연결되지 않았습니다.');
  const res = await fetch(neonEndpoint(env.DATABASE_URL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': env.DATABASE_URL,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.message || `Neon HTTP ${res.status}`;
    const err = new Error(msg);
    err.pgCode = data.code;
    throw err;
  }
  return data;
}

/** 단일 쿼리. 반환: rows 배열 */
async function sql(env, query, params = []) {
  const data = await neonFetch(env, { query, params });
  return data.rows || [];
}

/** 배치 쿼리 = 단일 트랜잭션. 반환: 쿼리별 rows 배열 */
async function sqlBatch(env, queries) {
  const data = await neonFetch(env, { queries: queries.map(q => ({ query: q.query, params: q.params || [] })) });
  return (data.results || []).map(r => r.rows || []);
}

// ───────────────────────── HTTP 유틸 ─────────────────────────

class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function normalizeJsonBody(v) {
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
}
/** JSON 본문 상한. 정상 요청은 수 KB 이내라 64KB면 충분하고, 거대 본문으로
 *  워커 메모리를 소모시키는 요청은 파싱 전에 끊는다. */
export const JSON_BODY_MAX_CHARS = 65536;
async function readJson(request) {
  let text;
  try { text = await request.text(); } catch { text = ''; }
  if (text.length > JSON_BODY_MAX_CHARS) {
    throw new HttpError(413, 'payload_too_large', '요청 내용이 너무 큽니다.');
  }
  if (!text.trim()) return {}; // 본문 없는 액션 요청은 빈 객체로 본다
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw new HttpError(400, 'bad_json', '요청 형식이 올바르지 않습니다.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'bad_json', '요청 형식이 올바르지 않습니다.');
  }
  return parsed;
}
/** DB jsonb가 문자열로 올 때 안전 파싱 (깨진 값이면 {}) */
export function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return normalizeJsonBody(JSON.parse(raw || '{}')); } catch { return {}; }
  }
  return {};
}
/**
 * 멱등키 검증: 8~128자, 공백·제어문자 없이 영숫자와 . _ : - 만.
 * 너무 짧은 키("a")는 서로 다른 요청이 충돌하므로 거부하고,
 * 잘라내면 서로 다른 키가 충돌하므로 길이 초과도 거부한다.
 */
export function validIdempotencyKey(v) {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v);
}
/** 선택 멱등키: 없으면 null, 있는데 형식이 틀리면 400 (조용히 무시하지 않음) */
function optionalIdempotencyKey(body) {
  if (body.idempotency_key === undefined || body.idempotency_key === null) return null;
  if (!validIdempotencyKey(body.idempotency_key)) {
    throw new HttpError(400, 'bad_idempotency_key',
      'idempotency_key는 8~128자의 영숫자와 . _ : - 로 구성해 주세요.');
  }
  return body.idempotency_key;
}

const num = v => (v === null || v === undefined ? null : Number(v));
const int = v => (v === null || v === undefined ? null : Math.trunc(Number(v)));

function planetOut(r) {
  if (!r) return null;
  const raw = parseJsonObject(r.raw_json);
  return {
    id: r.id, name: r.name, host_name: r.host_name,
    region: raw.region || null, name_ko: raw.name_ko || null,
    type_ko: raw.type_ko || null, type_en: raw.type_en || null,
    distance_au: raw.distance_au ?? null,
    ra: num(r.ra), dec: num(r.dec),
    distance_ly: num(r.distance_ly), radius_earth: num(r.radius_earth),
    mass_earth: num(r.mass_earth), orbital_period_days: num(r.orbital_period_days),
    eq_temp_k: num(r.eq_temp_k), discovery_year: int(r.discovery_year),
    discovery_method: r.discovery_method, rarity_tier: r.rarity_tier,
    rarity_score: num(r.rarity_score), sector_id: int(r.sector_id),
    visual_seed: int(r.visual_seed), is_famous: !!r.is_famous,
    origin: r.origin || 'observed', is_theoretical: r.origin === 'theoretical',
  };
}

function missionOut(r) {
  return {
    id: r.id, body_id: r.body_id, body_name: r.body_name ?? null,
    user_rocket_id: r.user_rocket_id, status: r.status, route: r.route,
    launched_at: r.launched_at, eta_at: r.eta_at, arrived_at: r.arrived_at,
    distance_ly: num(r.distance_ly_snapshot),
    speed_factor: num(r.speed_factor_snapshot),
    duration_seconds: num(r.duration_seconds),
    propellant_cost: int(r.propellant_cost),
    formula_version: r.formula_version,
  };
}

// 간이 레이트리밋 (isolate 단위, best-effort)
const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  if (rateBuckets.size > 10000) { // 오래된 버킷 정리 (메모리 무한 증가 방지)
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] > 3600_000) rateBuckets.delete(k);
    }
  }
  const arr = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
  // 거부된 요청까지 버킷에 쌓으면 재시도할수록 회복이 늦어진다. 허용된 것만 센다.
  if (arr.length >= limit) {
    rateBuckets.set(key, arr);
    throw new HttpError(429, 'rate_limited', '요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  }
  arr.push(now);
  rateBuckets.set(key, arr);
}

// ───────────────────────── 인증 ─────────────────────────

function safeDecode(v) { try { return decodeURIComponent(v); } catch { return v; } }
async function currentUser(request, env) {
  if (!env.JWT_SECRET) return null;
  let token = null;
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) token = auth.slice(7);
  if (!token) {
    const cookie = request.headers.get('Cookie') || '';
    const m = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
    if (m) { try { token = decodeURIComponent(m[1]); } catch { token = m[1]; } }
  }
  if (!token) return null;
  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload?.sub || !UUID_RE.test(String(payload.sub))) return null;
  const sv = Number.isInteger(payload.sv) ? payload.sv : 0;
  // 삭제된 계정 토큰·비밀번호 변경 후 옛 토큰(session_version 불일치)은
  // 선택 인증 경로에서도 식별하지 않는다. 이메일/이름은 DB 현재값을 쓴다.
  try {
    const rows = await sql(env,
      `SELECT id, email, name, session_version,
              COALESCE(last_active_at, last_login_at, created_at) AS last_active_at
       FROM profiles WHERE id = $1`,
      [payload.sub]);
    if (!rows.length || (int(rows[0].session_version) ?? 0) !== sv) return null;
    // 테스트 계정 활동 시각: 60분 비활성 자동 삭제 판정 기준이다.
    // 활동 중에는 5분 간격으로 갱신해 활성 세션이 지워지지 않게 하고,
    // 이미 만료된 세션은 되살리지 않는다(정리 작업이 계정을 삭제한다).
    if (isTestAccountEmail(rows[0].email)) {
      const lastMs = rows[0].last_active_at ? new Date(rows[0].last_active_at).getTime() : 0;
      if (!Number.isFinite(lastMs) || lastMs <= 0
          || Date.now() - lastMs >= TEST_ACCOUNT_INACTIVE_MINUTES * 60_000) return null;
      if (request.headers.get('X-FL-Poll') !== '1'
          && Date.now() - lastMs >= TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES * 60_000) {
        const touched = await sql(env,
          `UPDATE profiles SET last_active_at = now()
           WHERE id = $1
             AND COALESCE(last_active_at, last_login_at, created_at)
                 >= now() - ($2::int * interval '1 minute')
             AND COALESCE(last_active_at, last_login_at, created_at)
                 < now() - ($3::int * interval '1 minute')
           RETURNING id`,
          [rows[0].id, TEST_ACCOUNT_INACTIVE_MINUTES,
           TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES]);
        if (!touched.length) {
          const again = await sql(env,
            `SELECT id FROM profiles
             WHERE id = $1
               AND COALESCE(last_active_at, last_login_at, created_at)
                   >= now() - ($2::int * interval '1 minute')`,
            [rows[0].id, TEST_ACCOUNT_INACTIVE_MINUTES]);
          if (!again.length) return null;
        }
      }
    }
    return { id: rows[0].id, email: rows[0].email, name: rows[0].name, sv };
  } catch (e) {
    // DB 일시 장애를 로그아웃(401)으로 둔갑시키지 않는다. 유효한 세션을
    // 지우면 사용자가 멀쩡한 계정에서 쫓겨난 것처럼 보인다.
    throw new HttpError(503, 'db_unavailable',
      '서버 연결이 일시적으로 불안정합니다. 잠시 후 다시 시도해 주세요.');
  }
}

export function isTestAccountEmail(email) {
  return String(email || '').toLowerCase().endsWith('@test.first-light.invalid');
}
export function isTestUser(user) { return isTestAccountEmail(user?.email); }
/** 테스트 월드 이름 충돌 완화: 같은 이름을 다른 체험자가 쓰고 있으면
 *  짧은 접미사를 붙여 한 번 재시도할 이름을 만든다. 실월드는 409 유지. */
export function testNameSuffix(name, maxLen) {
  const suffix = '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const base = graphemeSlice(String(name || ''), Math.max(1, maxLen - suffix.length));
  return base + suffix;
}
export const TEST_EMAIL_SUFFIX = '@test.first-light.invalid';
/** SQL: 이메일이 테스트 세계인지. 접미사 정확 일치만 인정한다. */
export function isTestEmailSql(emailExpr) {
  return `(right(lower(${emailExpr}), ${TEST_EMAIL_SUFFIX.length}) = '${TEST_EMAIL_SUFFIX}')`;
}
/** SQL: 해당 이메일이 viewer 세계(테스트/실계정)와 같은지 */
export function sameWorldSql(emailExpr, viewerIsTest) {
  return `(${isTestEmailSql(emailExpr)} = ${viewerIsTest ? 'true' : 'false'})`;
}
/** 테스트 세션 격리: 다른 체험자의 정거장·탐사단·매물·순위가 쌓여
 *  새 세션에 보이지 않게, 공유 목록은 내 세션 것만 보여준다.
 *  (60분 비활성 자동 삭제 정책과 함께 쓴다.) */
export function leaderboardScopeSql(user) {
  return `${sameWorldSql('p.email', isTestUser(user))}
    AND right(lower(p.email), 28) <> '@deleted.first-light.invalid'`;
}
/** 장터는 같은 세계(테스트↔테스트, 실계정↔실계정)끼리 공유한다. */
export function testSessionMarketScope(isTest, mineOnly) {
  return '';
}
export const TEST_ACCOUNT_INACTIVE_MINUTES = 60;
export const TEST_ACCOUNT_ACTIVITY_TOUCH_MINUTES = 5;
export const TEST_ACCOUNT_CLEANUP_BATCH = 100;
export const TEST_ACCOUNT_CLEANUP_MAX_BATCHES = 20;
export const TEST_ACCOUNT_CLEANUP_INTERVAL_MS = 60_000;

/**
 * 비활성 테스트 계정 정리 쿼리 (단일 트랜잭션 배치로 실행).
 * - 대상: @test.first-light.invalid 이면서 마지막 활동이 기준 시간을 넘긴 계정만.
 *   최근 활동한(활성 세션) 계정은 제외한다. onlyUserId를 주면 그 계정만
 *   (로그아웃 즉시 삭제용, 비활성 조건 없이) 대상으로 한다.
 * - 실세계 발견 기록은 append-only라 보존한다. 실계정 개입이 없는
 *   테스트 세계 발견 기록만 함께 지워 계정이 영구 잔존하지 않게 한다.
 * - 관련 데이터는 전부 지우되, 실계정 상대의 자산·기록은 보존한다:
 *   탐사단장 승계, 탐사권 해제, 신고·편지의 상대 기록 유지 등.
 */
export function testAccountCleanupQueries({ inactiveMinutes = TEST_ACCOUNT_INACTIVE_MINUTES,
  limit = TEST_ACCOUNT_CLEANUP_BATCH, onlyUserId = null } = {}) {
  const minutes = Math.min(24 * 60 * 365,
    Math.max(1, Math.trunc(Number(inactiveMinutes)) || TEST_ACCOUNT_INACTIVE_MINUTES));
  const batch = Math.min(500, Math.max(1, Math.trunc(Number(limit)) || TEST_ACCOUNT_CLEANUP_BATCH));
  const stale = `(SELECT id FROM stale_test_accounts)`;
  const q = (query, params = []) => ({ query, params });
  return [
    q(`CREATE TEMP TABLE stale_test_accounts (id uuid PRIMARY KEY) ON COMMIT DROP`),
    q(`INSERT INTO stale_test_accounts (id)
       SELECT p.id FROM profiles p
       WHERE ${isTestEmailSql('p.email')}
         AND ($1::uuid IS NOT NULL AND p.id = $1
              OR $1::uuid IS NULL
                 AND COALESCE(p.last_active_at, p.last_login_at, p.created_at)
                     < now() - ($2::int * interval '1 minute'))
         AND NOT EXISTS (
           SELECT 1 FROM discoveries d
           JOIN celestial_bodies db ON db.id = d.body_id
           WHERE d.discoverer_id = p.id
             AND NOT (
               db.world_is_test = true
               AND NOT EXISTS (
                 SELECT 1 FROM claims dc WHERE dc.body_id = d.body_id
                   AND ((dc.owner_id IS NOT NULL AND dc.owner_id <> p.id)
                        OR (dc.first_arrival_id IS NOT NULL
                            AND dc.first_arrival_id <> p.id)))
               AND NOT EXISTS (
                 SELECT 1 FROM missions dm
                 WHERE dm.body_id = d.body_id AND dm.user_id <> p.id)
               AND NOT EXISTS (
                 SELECT 1 FROM planet_listings dl
                 WHERE dl.body_id = d.body_id AND dl.seller_id <> p.id)
               AND NOT EXISTS (
                 SELECT 1 FROM planet_offers dof
                 WHERE dof.body_id = d.body_id
                   AND (dof.buyer_id <> p.id OR dof.seller_id <> p.id))
               AND NOT EXISTS (
                 SELECT 1 FROM planet_trades dt
                 WHERE dt.body_id = d.body_id
                   AND (dt.seller_id <> p.id OR dt.buyer_id <> p.id
                        OR (dt.discoverer_id IS NOT NULL
                            AND dt.discoverer_id <> p.id)))))
       ORDER BY COALESCE(p.last_active_at, p.last_login_at, p.created_at) ASC
       LIMIT $3
       FOR UPDATE SKIP LOCKED`, [onlyUserId, minutes, batch]),
    // 탐사단: 남은 단원에게 단장 승계 (세계도 승계자 기준으로 맞춤)
    q(`UPDATE guilds g
       SET leader_id = succ.user_id, world_is_test = succ.is_test
       FROM (SELECT DISTINCT ON (gm.guild_id) gm.guild_id, gm.user_id,
                    ${isTestEmailSql('p.email')} AS is_test
             FROM guild_members gm JOIN profiles p ON p.id = gm.user_id
             WHERE gm.user_id NOT IN ${stale}
             ORDER BY gm.guild_id,
                      (${isTestEmailSql('p.email')} = (SELECT world_is_test FROM guilds WHERE id = gm.guild_id)) DESC,
                      gm.joined_at ASC) succ
       WHERE g.id = succ.guild_id AND g.leader_id IN ${stale}`),
    q(`UPDATE guild_members gm SET role = 'leader'
       FROM guilds g
       WHERE g.id = gm.guild_id AND gm.user_id = g.leader_id
         AND g.leader_id NOT IN ${stale}`),
    // 승계자 없는 탐사단만 해체 (단원·게시글은 CASCADE)
    q(`DELETE FROM guilds WHERE leader_id IN ${stale}`),
    q(`DELETE FROM guild_posts WHERE author_id IN ${stale}`),
    q(`DELETE FROM guild_members WHERE user_id IN ${stale}`),
    // 실계정 개입이 없는 테스트 세계 발견은 계정과 함께 제거한다.
    // (스키마 트리거도 이 경우에만 discoveries 삭제를 허용한다.)
    q(`DELETE FROM mission_events me
       USING discoveries d, celestial_bodies b
       WHERE me.body_id = d.body_id AND b.id = d.body_id
         AND d.discoverer_id IN ${stale} AND b.world_is_test = true
         AND (me.user_id IS NULL OR me.user_id IN ${stale}
              OR me.user_id IN (SELECT id FROM profiles
                                WHERE ${isTestEmailSql('email')}))`),
    q(`DELETE FROM claims c
       USING discoveries d, celestial_bodies b
       WHERE c.body_id = d.body_id AND b.id = d.body_id
         AND d.discoverer_id IN ${stale} AND b.world_is_test = true
         AND (c.owner_id IS NULL OR c.owner_id IN ${stale}
              OR c.owner_id IN (SELECT id FROM profiles
                                WHERE ${isTestEmailSql('email')}))
         AND (c.first_arrival_id IS NULL OR c.first_arrival_id IN ${stale}
              OR c.first_arrival_id IN (SELECT id FROM profiles
                                        WHERE ${isTestEmailSql('email')}))`),
    q(`DELETE FROM discoveries d
       USING celestial_bodies b
       WHERE b.id = d.body_id AND d.discoverer_id IN ${stale}
         AND b.world_is_test = true`),
    // 탐사권: 소유 해제, 최초 도착자 표기만 제거
    q(`UPDATE claims SET
         owner_id = CASE WHEN owner_id IN ${stale} THEN NULL ELSE owner_id END,
         first_arrival_id = CASE WHEN first_arrival_id IN ${stale} THEN NULL ELSE first_arrival_id END,
         status = CASE WHEN owner_id IN ${stale} THEN 'discovered_unclaimed' ELSE status END,
         claimed_at = CASE WHEN owner_id IN ${stale} THEN NULL ELSE claimed_at END,
         nickname = CASE WHEN owner_id IN ${stale} THEN NULL ELSE nickname END,
         outpost_level = CASE WHEN owner_id IN ${stale} THEN 0 ELSE outpost_level END,
         maintenance_due_at = CASE WHEN owner_id IN ${stale} THEN NULL ELSE maintenance_due_at END,
         winning_mission_id = CASE
           WHEN owner_id IN ${stale} OR first_arrival_id IN ${stale}
             OR winning_mission_id IN (SELECT id FROM missions WHERE user_id IN ${stale})
           THEN NULL ELSE winning_mission_id END,
         updated_at = now()
       WHERE owner_id IN ${stale} OR first_arrival_id IN ${stale}
          OR winning_mission_id IN (SELECT id FROM missions WHERE user_id IN ${stale})`),
    q(`UPDATE profiles SET invited_by = NULL WHERE invited_by IN ${stale}`),
    q(`DELETE FROM invite_rewards WHERE invitee_id IN ${stale} OR inviter_id IN ${stale}`),
    q(`DELETE FROM feedback_reports WHERE user_id IN ${stale}`),
    // 유리병 편지: 내 편지 삭제, 받은 편지는 다시 떠다니게, 답장 부모 연결 해제
    q(`DELETE FROM space_note_reports
       WHERE reporter_id IN ${stale}
          OR note_id IN (SELECT id FROM space_notes WHERE author_id IN ${stale})`),
    q(`DELETE FROM space_note_blocks WHERE blocker_id IN ${stale} OR blocked_id IN ${stale}`),
    q(`UPDATE space_notes SET parent_id = NULL
       WHERE parent_id IN (SELECT id FROM space_notes WHERE author_id IN ${stale})`),
    q(`UPDATE space_notes SET recipient_id = NULL, status = 'floating',
         delivered_at = NULL, read_at = NULL
       WHERE recipient_id IN ${stale} AND author_id NOT IN ${stale}
         AND status IN ('delivered', 'read')`),
    // 신고/제거된 편지는 다시 띄우지 않되 수신자 참조는 끊는다
    // (남기면 profiles 삭제가 FK 위반으로 500이 된다)
    q(`UPDATE space_notes SET recipient_id = NULL
       WHERE recipient_id IN ${stale} AND author_id NOT IN ${stale}`),
    q(`DELETE FROM space_notes WHERE author_id IN ${stale}`),
    q(`DELETE FROM guestbook_entries WHERE profile_id IN ${stale} OR author_id IN ${stale}`),
    q(`DELETE FROM follows WHERE follower_id IN ${stale} OR followee_id IN ${stale}`),
    // 거래: 기록·제안·등록 삭제 (상대 자산 자체는 건드리지 않는다)
    q(`DELETE FROM planet_trades WHERE seller_id IN ${stale} OR buyer_id IN ${stale}`),
    q(`UPDATE planet_trades SET discoverer_id = NULL WHERE discoverer_id IN ${stale}`),
    q(`DELETE FROM planet_offers WHERE buyer_id IN ${stale} OR seller_id IN ${stale}`),
    q(`DELETE FROM planet_listings WHERE seller_id IN ${stale}`),
    q(`UPDATE planet_listings SET buyer_id = NULL WHERE buyer_id IN ${stale}`),
    q(`DELETE FROM rocket_transfers WHERE from_user_id IN ${stale} OR to_user_id IN ${stale}`),
    q(`DELETE FROM rocket_listings
       WHERE seller_id IN ${stale}
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id IN ${stale})`),
    q(`UPDATE rocket_listings SET buyer_id = NULL WHERE buyer_id IN ${stale}`),
    q(`DELETE FROM item_listings WHERE seller_id IN ${stale}`),
    q(`UPDATE item_listings SET buyer_id = NULL WHERE buyer_id IN ${stale}`),
    // 미션·로켓 부속 기록
    q(`DELETE FROM arrival_attempts
       WHERE mission_id IN (SELECT id FROM missions WHERE user_id IN ${stale})`),
    q(`DELETE FROM mission_events
       WHERE mission_id IN (SELECT id FROM missions WHERE user_id IN ${stale})`),
    q(`DELETE FROM mission_events WHERE user_id IN ${stale}`),
    q(`DELETE FROM missions WHERE user_id IN ${stale}`),
    q(`DELETE FROM rocket_enhance_attempts
       WHERE user_id IN ${stale}
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id IN ${stale})`),
    q(`DELETE FROM rocket_crafts
       WHERE user_id IN ${stale}
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id IN ${stale})`),
    q(`DELETE FROM event_rocket_grants
       WHERE user_id IN ${stale}
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id IN ${stale})`),
    q(`UPDATE user_rockets SET crafted_by = NULL
       WHERE crafted_by IN ${stale} AND user_id NOT IN ${stale}`),
    q(`DELETE FROM user_rockets WHERE user_id IN ${stale}`),
    // 개인 데이터 전부
    q(`DELETE FROM scan_sessions WHERE user_id IN ${stale}`),
    q(`DELETE FROM capture_attempts WHERE user_id IN ${stale}`),
    q(`DELETE FROM event_draws WHERE user_id IN ${stale}`),
    q(`DELETE FROM event_ticket_grants WHERE user_id IN ${stale}`),
    q(`DELETE FROM event_state WHERE user_id IN ${stale}`),
    q(`DELETE FROM reward_grants WHERE user_id IN ${stale}`),
    q(`DELETE FROM attendance WHERE user_id IN ${stale}`),
    q(`DELETE FROM inventory WHERE user_id IN ${stale}`),
    q(`DELETE FROM ledger WHERE user_id IN ${stale}`),
    q(`DELETE FROM wallets WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_telescopes WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_energy WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_achievements WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_equipment WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_blueprints WHERE user_id IN ${stale}`),
    q(`DELETE FROM notifications WHERE user_id IN ${stale}`),
    q(`DELETE FROM season_rewards WHERE user_id IN ${stale}`),
    q(`DELETE FROM user_cosmetics WHERE user_id IN ${stale}`),
    q(`DELETE FROM space_stations WHERE owner_id IN ${stale}`),
    // 테스트 세계 이론 천체 중 TTL이 지나고 아무 기록도 없는 것 정리
    q(`DELETE FROM celestial_bodies b
       WHERE b.world_is_test = true
         AND b.created_at < now() - ($1::int * interval '1 minute')
         AND NOT EXISTS (SELECT 1 FROM discoveries d WHERE d.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM missions m WHERE m.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM mission_events me WHERE me.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM planet_listings pl WHERE pl.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM planet_offers po WHERE po.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM planet_trades pt WHERE pt.body_id = b.id)
         AND NOT EXISTS (SELECT 1 FROM scan_sessions ss
                         WHERE ss.expires_at > now()
                           AND b.id = ANY(ss.signal_body_ids))`, [minutes]),
    q(`DELETE FROM profiles WHERE id IN ${stale} RETURNING id`),
  ];
}

/** 오래된 테스트 계정 자동 정리. 삭제한 계정 수를 반환한다.
 *  한 번의 트리거에서 배치를 반복해 밀린 계정까지 비운다. */
export async function cleanupStaleTestAccounts(env, opts = {}) {
  const batch = Math.min(500,
    Math.max(1, Math.trunc(Number(opts.limit)) || TEST_ACCOUNT_CLEANUP_BATCH));
  const maxBatches = opts.onlyUserId ? 1 : Math.min(100,
    Math.max(1, Math.trunc(Number(opts.maxBatches))
      || TEST_ACCOUNT_CLEANUP_MAX_BATCHES));
  let deleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const results = await sqlBatch(env,
      testAccountCleanupQueries({ ...opts, limit: batch }));
    const n = results[results.length - 1]?.length ?? 0;
    deleted += n;
    if (n < batch) break;
  }
  return deleted;
}

async function requireUser(request, env) {
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'unauthorized', '로그인이 필요합니다.');
  return user;
}

async function sessionCookie(env, profile, request) {
  if (!env.JWT_SECRET) throw new HttpError(503, 'auth_not_configured', '인증 시크릿이 설정되지 않았습니다.');
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt(
    { sub: profile.id, email: profile.email, name: profile.name,
      sv: int(profile.session_version) ?? 0, iat: now, exp: now + SESSION_TTL_SEC },
    env.JWT_SECRET);
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure}`;
}

export function validateCredentials(body) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'bad_email', '이메일 형식이 올바르지 않습니다.');
  }
  if (password.length < 8) throw new HttpError(400, 'weak_password', '비밀번호는 8자 이상이어야 합니다.');
  if (password.length > 128) throw new HttpError(400, 'weak_password', '비밀번호는 128자 이하여야 합니다.');
  return { email, password };
}

/** PBKDF2 반복 횟수: 환경변수 오설정으로 약해지거나 멈추지 않게 clamp */
export function pbkdf2Iterations(env = {}) {
  const n = Math.trunc(Number(env.PBKDF2_ITERATIONS));
  if (!Number.isFinite(n) || n <= 0) return 100000;
  return Math.min(1_000_000, Math.max(100_000, n));
}

const RESERVED_CAPTAIN_NAMES = ['devsunset', 'admin', 'administrator', '운영자', '관리자', 'official', '공식'];
/** 탐사대장명 정제. 반환: 이름 또는 null(사용 불가). 예약명은 관리자 이메일만 허용. */
export const CAPTAIN_NAME_MAX = 24;
export function sanitizeCaptainName(raw, email = '', env = {}) {
  if (typeof raw !== 'string' || hasUnsafeText(raw)) return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name || graphemeLength(name) > CAPTAIN_NAME_MAX) return null;
  if (/[<>&"'`\\/]/.test(name)) return null;
  if (RESERVED_CAPTAIN_NAMES.includes(name.toLowerCase())
      && !adminEmails(env).includes(String(email).trim().toLowerCase())) return null;
  return name;
}


/* ───────────────────────── 초대 보상 ─────────────────────────
   초대 링크(?ref=코드)로 가입하면 초대자·피초대자 모두 보상을 받는다.
   보상은 게임 재화(크레딧·이벤트 티켓)뿐이며 현금 가치는 없다.
   지급은 applyGrant 멱등 키 + invite_rewards PK로 1회만 보장한다. */
export const INVITE_REWARD = { inviter: { credits: 2000, tickets: 5 }, invitee: { credits: 1500, tickets: 3 } };

/**
 * 신규 가입 초기 지급 (2026-12-24 사용자 지시로 대폭 상향).
 * 기존 500크레딧·조각 0·추진제 1,000·티켓 3장은 로켓 2등급(600/60)조차
 * 바로 못 만드는 수준이라 초반 흥미가 떨어졌다. 이제 로켓·망원경·정거장·
 * 길드를 초반에 시도할 수 있게 넉넉히 주되, 5·6등급 로켓과 정거장
 * 업그레이드·텔레포트는 중장기 목표로 남긴다.
 */
export const SIGNUP_BONUS = { credits: 10000, data_shards: 800, propellant: 8000, tickets: 10 };
/** 구 가입 보상을 받은 기존 사용자에게 새 초기 지급과의 차액을 1회 보전한다. */
export function starterTopup(oldBonus = {}) {
  const old = {
    credits: Number(oldBonus.credits) || 0,
    data_shards: Number(oldBonus.data_shards) || 0,
    propellant: Number(oldBonus.propellant) || 0,
    // 구 가입 티켓은 3장, 새 가입 티켓은 10장 (payload에 남지 않아 크레딧으로 구분)
    tickets: oldBonus.tickets == null
      ? ((Number(oldBonus.credits) || 0) >= SIGNUP_BONUS.credits ? SIGNUP_BONUS.tickets : 3)
      : (Number(oldBonus.tickets) || 0),
  };
  return {
    credits: Math.max(0, SIGNUP_BONUS.credits - old.credits),
    data_shards: Math.max(0, SIGNUP_BONUS.data_shards - old.data_shards),
    propellant: Math.max(0, SIGNUP_BONUS.propellant - old.propellant),
    tickets: Math.max(0, SIGNUP_BONUS.tickets - old.tickets),
  };
}
const starterTopupDone = new Set();
async function ensureStarterTopup(env, userId) {
  if (starterTopupDone.has(userId)) return;
  const rows = await sql(env,
    `SELECT idempotency_key, payload FROM reward_grants
      WHERE idempotency_key IN ($1, $2)`,
    [`signup:${userId}`, `starter-topup-v2:${userId}`]);
  if (rows.some(r => r.idempotency_key === `starter-topup-v2:${userId}`)) {
    starterTopupDone.add(userId);
    return;
  }
  const signup = rows.find(r => r.idempotency_key === `signup:${userId}`);
  // 가입 보상 기록이 없으면(가입 중단 등) 전액을, 구 보상이면 차액을 준다.
  const topup = signup ? starterTopup(parseJsonObject(signup.payload))
    : { ...SIGNUP_BONUS };
  if (topup.credits || topup.data_shards || topup.propellant) {
    await applyGrant(env, {
      userId, source: 'starter_topup',
      payload: { credits: topup.credits, data_shards: topup.data_shards,
                 propellant: topup.propellant, items: {} },
      key: `starter-topup-v2:${userId}`,
    });
  } else {
    // 차액이 없어도 기록을 남겨 매 조회마다 다시 계산하지 않는다.
    await applyGrant(env, {
      userId, source: 'starter_topup',
      payload: { credits: 0, data_shards: 0, propellant: 0, items: {} },
      key: `starter-topup-v2:${userId}`,
    });
  }
  if (topup.tickets > 0) {
    await grantEventTickets(env, {
      userId, amount: topup.tickets, source: 'starter_topup',
      key: `event-ticket:starter-topup-v2:${userId}`,
    });
  }
  starterTopupDone.add(userId);
}
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function makeInviteCode(rand = Math.random) {
  let code = 'FL-';
  for (let i = 0; i < 6; i++) code += INVITE_ALPHABET[Math.floor(rand() * INVITE_ALPHABET.length)];
  return code;
}
export function normalizeInviteCode(v) {
  const code = String(v || '').trim().toUpperCase();
  return /^FL-[A-HJ-KM-NP-Z2-9]{6}$/.test(code) ? code : null;
}
async function ensureInviteCode(env, userId) {
  const rows = await sql(env, `SELECT invite_code FROM profiles WHERE id = $1`, [userId]);
  if (rows[0]?.invite_code) return rows[0].invite_code;
  for (let i = 0; i < 6; i++) {
    const code = makeInviteCode();
    try {
      const upd = await sql(env,
        `UPDATE profiles SET invite_code = $2 WHERE id = $1 AND invite_code IS NULL
         RETURNING invite_code`, [userId, code]);
      if (upd[0]?.invite_code) return upd[0].invite_code;
      const again = await sql(env, `SELECT invite_code FROM profiles WHERE id = $1`, [userId]);
      if (again[0]?.invite_code) return again[0].invite_code;
    } catch (e) {
      if (e.pgCode !== '23505') throw e; // 코드 충돌이면 다시 뽑는다
    }
  }
  return null;
}
/** 신규 가입 직후 호출. ref 코드가 유효하고 본인이 아니면 양쪽에 보상. 실패해도 가입은 막지 않는다. */
async function applyInviteReward(env, inviteeId, refCode) {
  const code = normalizeInviteCode(refCode);
  if (!code) return null;
  try {
    const rows = await sql(env, `SELECT id, name, email FROM profiles WHERE invite_code = $1`, [code]);
    const inviter = rows[0];
    if (!inviter || inviter.id === inviteeId) return null;
    // 세계 분리: 테스트 계정 초대 코드는 실계정 보상에 쓸 수 없다.
    if (isTestAccountEmail(inviter.email)) return null;
    // 부계정 파밍 상한: 초대자당 보상 최대 20회 (이메일 인증이 없어 완전 차단은 불가)
    const ins = await sql(env,
      `INSERT INTO invite_rewards (invitee_id, inviter_id)
       SELECT $1, $2
       WHERE (SELECT count(*) FROM invite_rewards WHERE inviter_id = $2) < 20
       ON CONFLICT (invitee_id) DO NOTHING RETURNING invitee_id`,
      [inviteeId, inviter.id]);
    if (!ins.length) return null; // 이미 보상받음
    await sql(env, `UPDATE profiles SET invited_by = $2 WHERE id = $1 AND invited_by IS NULL`,
      [inviteeId, inviter.id]);
    await applyGrant(env, {
      userId: inviter.id, source: 'invite_reward',
      payload: { credits: INVITE_REWARD.inviter.credits, data_shards: 0, propellant: 0, items: {} },
      key: `invite:inviter:${inviteeId}`,
    });
    await applyGrant(env, {
      userId: inviteeId, source: 'invite_welcome',
      payload: { credits: INVITE_REWARD.invitee.credits, data_shards: 0, propellant: 0, items: {} },
      key: `invite:invitee:${inviteeId}`,
    });
    await grantEventTickets(env, {
      userId: inviter.id, amount: INVITE_REWARD.inviter.tickets, source: 'invite',
      key: `event-ticket:invite:${inviteeId}`,
    });
    await grantEventTickets(env, {
      userId: inviteeId, amount: INVITE_REWARD.invitee.tickets, source: 'invite_welcome',
      key: `event-ticket:invite-welcome:${inviteeId}`,
    });
    return { inviter_name: inviter.name, reward: INVITE_REWARD.invitee };
  } catch (e) {
    console.error('invite reward failed', e.message);
    return null;
  }
}

async function handleSignup(request, env) {
  rateLimit('signup:' + (request.headers.get('CF-Connecting-IP') || 'local'), 10, 3600_000);
  const body = await readJson(request);
  const { email, password } = validateCredentials(body);
  const name = sanitizeCaptainName(
    typeof body.name === 'string' && body.name.trim() ? body.name : email.split('@')[0],
    email, env);
  if (!name) throw new HttpError(400, 'bad_name', '탐사대장명은 24자 이내로, 사용할 수 없는 문자 없이 정해 주세요.');
  const passwordHash = await hashPassword(password, pbkdf2Iterations(env));
  // 프로필+지갑+시작 로켓을 한 트랜잭션으로 (중간 실패 시 계정만 남는 상태 방지)
  const profileId = crypto.randomUUID();
  let rows;
  try {
    rows = await sqlBatch(env, [
      { query: `INSERT INTO profiles (id, email, password_hash, name) VALUES ($1,$2,$3,$4)
                RETURNING id, email, name, session_version`,
        params: [profileId, email, passwordHash, name] },
      { query: `INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, params: [profileId] },
      { query: `INSERT INTO user_rockets (user_id, tier, crafted_by) VALUES ($1, 1, $1)`, params: [profileId] },
    ]);
  } catch (e) {
    if (e.pgCode === '23505') throw new HttpError(409, 'email_taken', '이미 가입된 이메일입니다.');
    throw e;
  }
  const profile = rows[0][0];
  await applyGrant(env, {
    userId: profile.id, source: 'signup_bonus',
    payload: { credits: SIGNUP_BONUS.credits, data_shards: SIGNUP_BONUS.data_shards,
               propellant: SIGNUP_BONUS.propellant, items: {} },
    key: `signup:${profile.id}`,
  });
  await grantEventTickets(env, {
    userId: profile.id, amount: SIGNUP_BONUS.tickets, source: 'signup',
    key: `event-ticket:signup:${profile.id}`,
  });
  const inviteCode = await ensureInviteCode(env, profile.id).catch(() => null);
  const invite = await applyInviteReward(env, profile.id, body.ref);
  const cookie = await sessionCookie(env, profile, request);
  return json({ id: profile.id, email: profile.email, name: profile.name,
    invite_code: inviteCode, invite }, 201, { 'Set-Cookie': cookie });
}


/* ───────────────────────── Google OAuth (Identity Services) ─────────────────────────
   프론트가 받은 ID 토큰을 서버에서 검증한다: iss/aud/exp + Google JWKS RS256 서명.
   GOOGLE_CLIENT_ID 환경변수 필요. 미설정 시 503으로 정직하게 응답한다. */
let googleJwksCache = { keys: null, at: 0 };
export function googleTokenKid(token) {
  try {
    const head = String(token || '').split('.')[0];
    if (!head) return null;
    return JSON.parse(new TextDecoder().decode(fromB64url(head)))?.kid || null;
  } catch { return null; }
}
async function fetchGoogleJwks(force = false) {
  if (!force && googleJwksCache.keys && Date.now() - googleJwksCache.at < 3600_000) return googleJwksCache.keys;
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs',
    { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Google JWKS HTTP ${res.status}`);
  const data = await res.json();
  googleJwksCache = { keys: data.keys || [], at: Date.now() };
  return googleJwksCache.keys;
}
export async function verifyGoogleIdToken(token, clientId, jwksKeys) {
  try {
    const [head, body, sig] = String(token || '').split('.');
    if (!head || !body || !sig) return null;
    const header = JSON.parse(new TextDecoder().decode(fromB64url(head)));
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (header.alg !== 'RS256' || !header.kid) return null;
    if (!['https://accounts.google.com', 'accounts.google.com'].includes(payload.iss)) return null;
    if (payload.aud !== clientId) return null;
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now) return null;
    if (payload.iat && payload.iat > now + 300) return null;
    if (!payload.sub || !payload.email || payload.email_verified !== true) return null;
    const jwk = (jwksKeys || []).find(k => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key,
      fromB64url(sig), enc.encode(`${head}.${body}`));
    return ok ? payload : null;
  } catch { return null; }
}
async function handleGoogleAuth(request, env) {
  rateLimit('google:' + (request.headers.get('CF-Connecting-IP') || 'local'), 30, 900_000);
  if (!env.GOOGLE_CLIENT_ID) {
    throw new HttpError(503, 'google_not_configured', 'Google 로그인이 아직 설정되지 않았습니다.');
  }
  const body = await readJson(request);
  let jwks = await fetchGoogleJwks();
  const kid = googleTokenKid(body.credential);
  // Google 서명 키 교체 직후에는 캐시에 없는 kid가 온다. 한 번 강제
  // 재조회하지 않으면 최대 1시간 동안 정상 로그인이 막힌다.
  if (kid && !jwks.some(k => k.kid === kid)) jwks = await fetchGoogleJwks(true);
  const payload = await verifyGoogleIdToken(body.credential, env.GOOGLE_CLIENT_ID, jwks);
  if (!payload) throw new HttpError(401, 'bad_google_token', 'Google 인증에 실패했습니다. 다시 시도해 주세요.');
  const email = String(payload.email).trim().toLowerCase();
  const sub = String(payload.sub);
  let rows = await sql(env,
    `SELECT id, email, name, google_sub, session_version FROM profiles WHERE google_sub = $1`, [sub]);
  let profile = rows[0] || null;
  let isNew = false;
  if (!profile) {
    rows = await sql(env,
      `SELECT id, email, name, google_sub, session_version FROM profiles WHERE lower(email) = $1`, [email]);
    profile = rows[0] || null;
    if (profile) {
      if (profile.google_sub && profile.google_sub !== sub) {
        throw new HttpError(409, 'google_conflict', '이 이메일은 다른 Google 계정과 연결되어 있습니다.');
      }
      if (!profile.google_sub) {
        // 이메일 미인증 가입으로 남의 이메일을 선점한 계정(pre-hijacking)이
        // Google 연결 후에도 비밀번호로 계속 들어오지 못하게 비밀번호와
        // 기존 세션을 무효화한다. 본인은 비밀번호 찾기로 다시 설정할 수 있다.
        const randomHash = await hashPassword(
          generateTempPassword() + generateTempPassword(), pbkdf2Iterations(env));
        const linked = await sql(env,
          `UPDATE profiles SET google_sub = $1, password_hash = $3,
                  must_change_password = true,
                  session_version = session_version + 1
           WHERE id = $2 AND google_sub IS NULL
           RETURNING id, email, name, google_sub, session_version`,
          [sub, profile.id, randomHash]);
        if (!linked.length) {
          throw new HttpError(409, 'google_conflict', '이 이메일은 다른 Google 계정과 연결되어 있습니다.');
        }
        profile = linked[0];
      }
    }
  }
  if (!profile) {
    isNew = true;
    const name = sanitizeCaptainName(String(payload.name || ''), email, env)
      || sanitizeCaptainName(graphemeSlice(String(payload.name || '').trim(), CAPTAIN_NAME_MAX), email, env)
      || sanitizeCaptainName(email.split('@')[0], email, env)
      || sanitizeCaptainName(graphemeSlice(email.split('@')[0], CAPTAIN_NAME_MAX), email, env)
      || '탐사대장';
    const passwordHash = await hashPassword(
      generateTempPassword() + generateTempPassword(), pbkdf2Iterations(env));
    const profileId = crypto.randomUUID();
    try {
      const batch = await sqlBatch(env, [
        { query: `INSERT INTO profiles (id, email, password_hash, name, google_sub)
                  VALUES ($1,$2,$3,$4,$5)
                  RETURNING id, email, name, session_version`,
          params: [profileId, email, passwordHash, name, sub] },
        { query: `INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, params: [profileId] },
        { query: `INSERT INTO user_rockets (user_id, tier, crafted_by) VALUES ($1, 1, $1)`, params: [profileId] },
      ]);
      rows = batch[0];
    } catch (e) {
      if (e.pgCode === '23505') {
        rows = await sql(env,
          `SELECT id, email, name, google_sub, session_version FROM profiles
           WHERE google_sub = $1 OR lower(email) = $2`, [sub, email]);
        profile = rows.find(r => r.google_sub === sub) || rows[0];
        if (!profile || (profile.google_sub && profile.google_sub !== sub)) {
          throw new HttpError(409, 'google_conflict', '이 이메일은 다른 Google 계정과 연결되어 있습니다.');
        }
        isNew = false;
      } else throw e;
    }
    if (isNew) {
      profile = rows[0];
      await applyGrant(env, {
        userId: profile.id, source: 'signup_bonus',
        payload: { credits: SIGNUP_BONUS.credits, data_shards: SIGNUP_BONUS.data_shards,
               propellant: SIGNUP_BONUS.propellant, items: {} },
        key: `signup:${profile.id}`,
      });
      await grantEventTickets(env, {
        userId: profile.id, amount: SIGNUP_BONUS.tickets, source: 'signup',
        key: `event-ticket:signup:${profile.id}`,
      });
      await ensureInviteCode(env, profile.id).catch(() => null);
      await applyInviteReward(env, profile.id, body.ref);
    }
  }
  await sql(env, `UPDATE profiles SET last_login_at = now() WHERE id = $1`, [profile.id]);
  const cookie = await sessionCookie(env, profile, request);
  return json({ id: profile.id, email: profile.email, name: profile.name, is_new: isNew },
    isNew ? 201 : 200, { 'Set-Cookie': cookie });
}

/* 테스트 계정 체험: 게스트 시뮬레이션 대신 실제 로그인 세션을 발급한다.
   포착·발사·이벤트 등 모든 기능이 일반 계정과 같은 서버 경로를 탄다.
   초대 보상은 주지 않아 테스트 계정으로 초대 파밍을 할 수 없다. */
async function handleTestAuth(request, env, ctx) {
  rateLimit('test-auth:' + (request.headers.get('CF-Connecting-IP') || 'local'), 60, 3600_000);
  /* 테스트 계정은 세션 전용이다. 로그인할 때마다 새 계정을 발급해
     재화 차감·장비·정거장 등 모든 상태가 그 세션에만 유지되고,
     다른 체험자와 공유되지 않는다. 새 세션은 기본 재화로 시작한다.
     계정명만 봐도 테스트 계정인 것을 알 수 있게 표기한다. */
  const body = await readJson(request);
  const profileId = crypto.randomUUID();
  const suffix = profileId.replace(/-/g, '').slice(0, 6).toUpperCase();
  const email = `test-${profileId}@test.first-light.invalid`;
  const name = body?.lang === 'en' ? `Test Account ${suffix}` : `테스트 계정 ${suffix}`;
  const passwordHash = await hashPassword(
    generateTempPassword() + generateTempPassword(), pbkdf2Iterations(env));
  const batch = await sqlBatch(env, [
    { query: `INSERT INTO profiles (id, email, password_hash, name, last_login_at, last_active_at)
              VALUES ($1,$2,$3,$4,now(),now())
              RETURNING id, email, name, session_version`,
      params: [profileId, email, passwordHash, name] },
    { query: `INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, params: [profileId] },
    { query: `INSERT INTO user_rockets (user_id, tier, crafted_by) VALUES ($1, 1, $1)`, params: [profileId] },
  ]);
  const profile = batch[0][0];
  await applyGrant(env, {
    userId: profile.id, source: 'signup_bonus',
    payload: { credits: SIGNUP_BONUS.credits, data_shards: SIGNUP_BONUS.data_shards,
               propellant: SIGNUP_BONUS.propellant, items: {} },
    key: `signup:${profile.id}`,
  });
  await grantEventTickets(env, {
    userId: profile.id, amount: SIGNUP_BONUS.tickets, source: 'signup',
    key: `event-ticket:signup:${profile.id}`,
  });
  const cookie = await sessionCookie(env, profile, request);
  // 새 테스트 세션이 생길 때마다 오래된 비활성 테스트 계정을 자동 정리한다.
  const cleanup = cleanupStaleTestAccounts(env)
    .catch(e => console.error('test account cleanup failed', e.message));
  if (ctx?.waitUntil) ctx.waitUntil(cleanup); else await cleanup;
  return json({ id: profile.id, email: profile.email, name: profile.name,
    invite_code: null, is_new: true, is_test: true },
    201, { 'Set-Cookie': cookie });
}

async function handleLogin(request, env) {
  rateLimit('login:' + (request.headers.get('CF-Connecting-IP') || 'local'), 20, 900_000);
  const body = await readJson(request);
  const { email, password } = validateCredentials(body);
  const rows = await sql(env,
    `SELECT id, email, name, password_hash, must_change_password, session_version FROM profiles WHERE lower(email) = $1`, [email]);
  const profile = rows[0];
  // 타이밍 공격 완화: 계정이 없어도 검증 비용을 치른다
  const ok = await verifyPassword(password, profile?.password_hash ||
    'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
  if (!profile || !ok) throw new HttpError(401, 'bad_credentials', '이메일 또는 비밀번호가 올바르지 않습니다.');
  await sql(env, `UPDATE profiles SET last_login_at = now() WHERE id = $1`, [profile.id]);
  // 가입 직후 중단으로 가입 보상이 빠졌어도 멱등키로 복구한다 (이미 받았으면 무효)
  await applyGrant(env, {
    userId: profile.id, source: 'signup_bonus',
    payload: { credits: SIGNUP_BONUS.credits, data_shards: SIGNUP_BONUS.data_shards,
               propellant: SIGNUP_BONUS.propellant, items: {} },
    key: `signup:${profile.id}`,
  }).catch(() => {});
  await grantEventTickets(env, {
    userId: profile.id, amount: SIGNUP_BONUS.tickets, source: 'signup',
    key: `event-ticket:signup:${profile.id}`,
  }).catch(() => {});
  // 초대 보상 지급이 가입 직후 중단됐어도 멱등키로 복구한다
  const inviteRows = await sql(env,
    `SELECT inviter_id FROM invite_rewards WHERE invitee_id = $1`, [profile.id])
    .catch(() => []);
  if (inviteRows.length) {
    const inviterId = inviteRows[0].inviter_id;
    await applyGrant(env, { userId: inviterId, source: 'invite_reward',
      payload: { credits: INVITE_REWARD.inviter.credits, data_shards: 0, propellant: 0, items: {} },
      key: `invite:inviter:${profile.id}` }).catch(() => {});
    await applyGrant(env, { userId: profile.id, source: 'invite_welcome',
      payload: { credits: INVITE_REWARD.invitee.credits, data_shards: 0, propellant: 0, items: {} },
      key: `invite:invitee:${profile.id}` }).catch(() => {});
    await grantEventTickets(env, { userId: inviterId,
      amount: INVITE_REWARD.inviter.tickets, source: 'invite',
      key: `event-ticket:invite:${profile.id}` }).catch(() => {});
    await grantEventTickets(env, { userId: profile.id,
      amount: INVITE_REWARD.invitee.tickets, source: 'invite_welcome',
      key: `event-ticket:invite-welcome:${profile.id}` }).catch(() => {});
  }
  const cookie = await sessionCookie(env, profile, request);
  return json({ id: profile.id, email: profile.email, name: profile.name,
    must_change_password: !!profile.must_change_password }, 200, { 'Set-Cookie': cookie });
}

/** 임시 비밀번호 생성: 혼동 문자 제외 16자 (약 95비트). 로그 금지. */
export function generateTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map(b => chars[b % chars.length]).join('');
}

async function sendTempPasswordMail(env, email, tempPassword) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [email],
      subject: '[FIRST LIGHT] 임시 비밀번호 안내',
      text: [
        'FIRST LIGHT: GALAXY FRONTIER 비밀번호 초기화 요청을 받았습니다.',
        '',
        `임시 비밀번호: ${tempPassword}`,
        '',
        '이 임시 비밀번호로 로그인하신 뒤, 반드시 새 비밀번호로 변경해 주세요.',
        '본인이 요청하지 않으셨다면 이 메일을 무시해 주세요. 기존 비밀번호는 이미 임시 비밀번호로 교체되었습니다.',
      ].join('\n'),
    }),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
}

/**
 * 비밀번호 찾기: 임시 비밀번호를 메일로 보내고 해시를 교체한다.
 * 계정 존재 여부는 응답으로 노출하지 않는다 (없는 계정도 같은 성공 응답).
 * 메일 설정이 없으면 계정 조회 전에 503으로 정직하게 알린다.
 * 발송에 성공한 뒤에만 해시를 교체해, 발송 실패 시 기존 비밀번호가 유지된다.
 */
async function handleForgotPassword(request, env) {
  rateLimit('forgot-ip:' + (request.headers.get('CF-Connecting-IP') || 'local'), 5, 3600_000);
  const body = await readJson(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'bad_email', '이메일 형식이 올바르지 않습니다.');
  rateLimit('forgot-email:' + email, 3, 3600_000);
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    throw new HttpError(503, 'mail_not_configured', '메일 발송이 아직 설정되지 않았습니다. 운영자에게 문의해 주세요.');
  }
  const rows = await sql(env, `SELECT id FROM profiles WHERE lower(email) = $1`, [email]);
  const generic = { ok: true, message: '가입된 이메일이면 임시 비밀번호를 발송했습니다. 메일함을 확인해 주세요.' };
  if (!rows[0]) {
    await hashPassword(generateTempPassword(), pbkdf2Iterations(env)).catch(() => {});
    return json(generic);
  }
  const tempPassword = generateTempPassword();
  try {
    await sendTempPasswordMail(env, email, tempPassword);
  } catch (e) {
    // 임시 비밀번호 자체는 절대 로그에 남기지 않는다
    console.error('temp password mail failed:', e.message);
    throw new HttpError(502, 'mail_send_failed', '메일 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
  }
  const passwordHash = await hashPassword(tempPassword, pbkdf2Iterations(env));
  await sql(env,
    `UPDATE profiles SET password_hash = $2, must_change_password = true,
            session_version = session_version + 1 WHERE id = $1`,
    [rows[0].id, passwordHash]);
  return json(generic);
}

/** 비밀번호 변경: 현재 비밀번호 확인 후 교체, 임시 비밀번호 플래그 해제 */
async function handleChangePassword(request, env) {
  const user = await requireUser(request, env);
  rateLimit('change-pw:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  const next = typeof body.new_password === 'string' ? body.new_password : '';
  if (next.length < 8 || next.length > 128) throw new HttpError(400, 'weak_password', '새 비밀번호는 8~128자여야 합니다.');
  const rows = await sql(env, `SELECT password_hash FROM profiles WHERE id = $1`, [user.id]);
  if (!rows[0]) throw new HttpError(401, 'unauthorized', '세션이 유효하지 않습니다.');
  const ok = await verifyPassword(current, rows[0].password_hash);
  if (!ok) throw new HttpError(401, 'bad_credentials', '현재 비밀번호가 올바르지 않습니다.');
  const passwordHash = await hashPassword(next, pbkdf2Iterations(env));
  const updated = await sql(env,
    `UPDATE profiles SET password_hash = $2, must_change_password = false,
            session_version = session_version + 1
     WHERE id = $1 RETURNING id, email, name, session_version`,
    [user.id, passwordHash]);
  // 다른 기기 세션은 무효화하고, 지금 세션만 새 쿠키로 이어간다
  const cookie = await sessionCookie(env, updated[0], request);
  return json({ ok: true, message: '비밀번호가 변경되었습니다.' }, 200,
    { 'Set-Cookie': cookie });
}

export function accountDeletionQueries(userId, passwordHash) {
  const q = (query, params = [userId]) => ({ query, params });
  return [
    q(`SELECT pg_advisory_xact_lock(hashtext('account-delete:' || $1::text))`),
    // 탐사단 승계/해체
    q(`UPDATE guilds g SET leader_id = succ.user_id, world_is_test = succ.is_test
       FROM (SELECT DISTINCT ON (gm.guild_id) gm.guild_id, gm.user_id,
                    ${isTestEmailSql('p.email')} AS is_test
             FROM guild_members gm JOIN profiles p ON p.id = gm.user_id
             WHERE gm.user_id <> $1
             ORDER BY gm.guild_id, gm.joined_at ASC) succ
       WHERE g.id = succ.guild_id AND g.leader_id = $1`),
    q(`UPDATE guild_members gm SET role = 'leader'
       FROM guilds g WHERE g.id = gm.guild_id AND gm.user_id = g.leader_id
         AND g.leader_id <> $1`),
    q(`DELETE FROM guilds WHERE leader_id = $1`),
    q(`DELETE FROM guild_posts WHERE author_id = $1`),
    q(`DELETE FROM guild_members WHERE user_id = $1`),
    // 탐사권 소유 해제. 발견 연대기는 익명화된 프로필로만 남는다.
    q(`UPDATE claims SET owner_id = NULL, status = 'discovered_unclaimed',
         claimed_at = NULL, nickname = NULL, outpost_level = 0,
         outpost_collected_at = NULL, maintenance_due_at = NULL,
         winning_mission_id = NULL, updated_at = now()
       WHERE owner_id = $1`),
    q(`UPDATE profiles SET invited_by = NULL WHERE invited_by = $1`),
    q(`DELETE FROM invite_rewards WHERE invitee_id = $1 OR inviter_id = $1`),
    q(`DELETE FROM feedback_reports WHERE user_id = $1`),
    q(`DELETE FROM space_note_reports
       WHERE reporter_id = $1
          OR note_id IN (SELECT id FROM space_notes WHERE author_id = $1)`),
    q(`DELETE FROM space_note_blocks WHERE blocker_id = $1 OR blocked_id = $1`),
    q(`UPDATE space_notes SET parent_id = NULL
       WHERE parent_id IN (SELECT id FROM space_notes WHERE author_id = $1)`),
    q(`UPDATE space_notes SET recipient_id = NULL, status = 'floating',
         delivered_at = NULL, read_at = NULL
       WHERE recipient_id = $1 AND author_id <> $1
         AND status IN ('delivered','read')`),
    q(`UPDATE space_notes SET recipient_id = NULL
       WHERE recipient_id = $1 AND author_id <> $1`),
    q(`DELETE FROM space_notes WHERE author_id = $1`),
    q(`DELETE FROM guestbook_entries WHERE profile_id = $1 OR author_id = $1`),
    q(`DELETE FROM follows WHERE follower_id = $1 OR followee_id = $1`),
    q(`DELETE FROM planet_trades WHERE seller_id = $1 OR buyer_id = $1`),
    q(`UPDATE planet_trades SET discoverer_id = NULL WHERE discoverer_id = $1`),
    q(`DELETE FROM planet_offers WHERE buyer_id = $1 OR seller_id = $1`),
    q(`DELETE FROM planet_listings WHERE seller_id = $1`),
    q(`UPDATE planet_listings SET buyer_id = NULL WHERE buyer_id = $1`),
    q(`DELETE FROM rocket_transfers WHERE from_user_id = $1 OR to_user_id = $1`),
    q(`DELETE FROM rocket_listings
       WHERE seller_id = $1
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id = $1)`),
    q(`UPDATE rocket_listings SET buyer_id = NULL WHERE buyer_id = $1`),
    q(`DELETE FROM item_listings WHERE seller_id = $1`),
    q(`UPDATE item_listings SET buyer_id = NULL WHERE buyer_id = $1`),
    q(`DELETE FROM arrival_attempts
       WHERE mission_id IN (SELECT id FROM missions WHERE user_id = $1)`),
    q(`DELETE FROM mission_events
       WHERE mission_id IN (SELECT id FROM missions WHERE user_id = $1)`),
    q(`DELETE FROM mission_events WHERE user_id = $1`),
    q(`DELETE FROM missions WHERE user_id = $1`),
    q(`DELETE FROM rocket_enhance_attempts
       WHERE user_id = $1
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id = $1)`),
    q(`DELETE FROM rocket_crafts
       WHERE user_id = $1
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id = $1)`),
    q(`DELETE FROM event_rocket_grants
       WHERE user_id = $1
          OR user_rocket_id IN (SELECT id FROM user_rockets WHERE user_id = $1)`),
    q(`UPDATE user_rockets SET crafted_by = NULL
       WHERE crafted_by = $1 AND user_id <> $1`),
    q(`DELETE FROM user_rockets WHERE user_id = $1`),
    q(`DELETE FROM scan_sessions WHERE user_id = $1`),
    q(`DELETE FROM capture_attempts WHERE user_id = $1`),
    q(`DELETE FROM event_draws WHERE user_id = $1`),
    q(`DELETE FROM event_ticket_grants WHERE user_id = $1`),
    q(`DELETE FROM event_state WHERE user_id = $1`),
    q(`DELETE FROM reward_grants WHERE user_id = $1`),
    q(`DELETE FROM attendance WHERE user_id = $1`),
    q(`DELETE FROM inventory WHERE user_id = $1`),
    q(`DELETE FROM ledger WHERE user_id = $1`),
    q(`DELETE FROM wallets WHERE user_id = $1`),
    q(`DELETE FROM user_telescopes WHERE user_id = $1`),
    q(`DELETE FROM user_energy WHERE user_id = $1`),
    q(`DELETE FROM user_achievements WHERE user_id = $1`),
    q(`DELETE FROM user_equipment WHERE user_id = $1`),
    q(`DELETE FROM user_blueprints WHERE user_id = $1`),
    q(`DELETE FROM notifications WHERE user_id = $1`),
    q(`DELETE FROM season_rewards WHERE user_id = $1`),
    q(`DELETE FROM user_cosmetics WHERE user_id = $1`),
    q(`DELETE FROM space_stations WHERE owner_id = $1`),
    { query: `UPDATE profiles SET
         email = 'deleted+' || id::text || '@deleted.first-light.invalid',
         name = '삭제된 탐사대장', password_hash = $2, google_sub = NULL,
         title_id = NULL, settings = '{}'::jsonb,
         cosmetics_equipped = '{}'::jsonb, invite_code = NULL, invited_by = NULL,
         must_change_password = false, session_version = session_version + 1,
         last_login_at = NULL, last_active_at = NULL
       WHERE id = $1 RETURNING id`,
      params: [userId, passwordHash] },
  ];
}
/**
 * 테스트 계정 1개를 확실히 지운다. 실세계 발견 기록 보존 때문에
 * 하드 삭제 대상에서 제외된 계정은 데이터 삭제 + 익명화로 종료한다
 * (삭제됐다고만 하고 계정이 남는 상태를 만들지 않는다).
 */
async function deleteTestAccountFully(env, userId) {
  const deleted = await cleanupStaleTestAccounts(env, { onlyUserId: userId, limit: 1 });
  if (deleted > 0) return { deleted: true, anonymized: false };
  const rows = await sql(env, `SELECT email FROM profiles WHERE id = $1`, [userId]);
  if (!rows.length) return { deleted: true, anonymized: false };
  if (!isTestAccountEmail(rows[0].email)) return { deleted: false, anonymized: false };
  const passwordHash = await hashPassword(
    generateTempPassword() + generateTempPassword(), pbkdf2Iterations(env));
  await sqlBatch(env, accountDeletionQueries(userId, passwordHash));
  return { deleted: true, anonymized: true };
}

async function handleDeleteAccount(request, env) {
  const user = await requireUser(request, env);
  rateLimit('delete-account:' + user.id, 5, 3600_000);
  const body = await readJson(request);
  if (body.confirm !== 'DELETE') {
    throw new HttpError(400, 'confirm_required', '계정 삭제 확인이 필요합니다.');
  }
  if (isTestUser(user)) {
    const r = await deleteTestAccountFully(env, user.id);
    if (!r.deleted) {
      throw new HttpError(500, 'delete_failed', '계정 삭제에 실패했습니다. 잠시 후 다시 시도해 주세요.');
    }
  } else {
    const passwordHash = await hashPassword(
      generateTempPassword() + generateTempPassword(), pbkdf2Iterations(env));
    await sqlBatch(env, accountDeletionQueries(user.id, passwordHash));
  }
  return json({ ok: true, deleted: true }, 200, {
    'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  });
}

async function handleMe(request, env, ctx = null) {
  const user = await requireUser(request, env);
  // 기존 사용자에게 새 초기 지급 차액을 1회 보전 (지갑 조회 전에 반영)
  await ensureStarterTopup(env, user.id).catch(e =>
    console.error('starter topup failed', e.message));
  // 지난 주 시즌 보상 lazy 정산: 지갑 조회 전에 돌려 보상이 바로 보이게 한다
  // 시즌 정산은 부팅을 붙잡지 않게 백그라운드로 돌린다. 보상 자체는
  // 멱등키라 다음 조회/알림에서 안전하게 반영된다.
  let seasonPaid = null;
  if (!isTestUser(user)) {
    const settle = settlePreviousSeason(env)
      .catch(e => console.error('season settlement failed', e.message));
    if (ctx?.waitUntil) ctx.waitUntil(settle); else seasonPaid = await settle;
  }
  const [profiles, wallets, eventStates] = await sqlBatch(env, [
    { query: `SELECT id, email, name, created_at, must_change_password, title_id, invite_code, cosmetics_equipped FROM profiles WHERE id = $1`, params: [user.id] },
    { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`, params: [user.id] },
    { query: `SELECT tickets, last_free_date FROM event_state WHERE user_id = $1`, params: [user.id] },
  ]);
  if (!profiles[0]) throw new HttpError(401, 'unauthorized', '세션이 유효하지 않습니다.');
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  const es = eventStates[0];
  return json({
    id: profiles[0].id, email: profiles[0].email, name: profiles[0].name,
    must_change_password: !!profiles[0].must_change_password,
    title: (() => { const d = profiles[0].title_id ? achievementDef(profiles[0].title_id) : null;
      return d ? { id: d.id, title_ko: d.title_ko, title_en: d.title_en } : null; })(),
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant),
              event_tickets: int(es?.tickets) ?? 0, teleport_cores: await teleportCount(env, user.id), energy: await currentEnergy(env, user.id) },
    event_free_available: !es?.last_free_date
      || String(es.last_free_date).slice(0, 10) < new Date().toISOString().slice(0, 10),
    season_rewards_paid: seasonPaid,
    is_test: isTestAccountEmail(profiles[0].email),
    is_admin: isAdminUser(
      { email: profiles[0].email, name: profiles[0].name }, env),
    notifications_unread: await unreadNotificationCount(env, user.id),
    invite_code: isTestUser(user) ? null : (profiles[0].invite_code || await ensureInviteCode(env, user.id).catch(() => null)),
    cosmetics_equipped: parseJsonObject(profiles[0].cosmetics_equipped),
  });
}

// ───────────────────────── 보상 지급 (멱등) ─────────────────────────

/**
 * reward_grants에 기록하고 지갑/원장/인벤토리에 반영한다.
 * 같은 idempotency_key로는 한 번만 반영된다 (applied_at 가드, 배치=트랜잭션).
 */
async function applyGrant(env, { userId, source, payload, key }) {
  const p = {
    credits: payload.credits || 0,
    data_shards: payload.data_shards || 0,
    propellant: payload.propellant || 0,
    items: payload.items || {},
  };
  const unapplied = `EXISTS (SELECT 1 FROM reward_grants WHERE idempotency_key = $5 AND applied_at IS NULL)`;
  const queries = [
    { query: `INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
              VALUES ($1,$2,$3::jsonb,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
      params: [userId, source, JSON.stringify(p), key] },
    { query: `INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, params: [userId] },
    { query: `UPDATE wallets SET credits = credits + $2, data_shards = data_shards + $3,
                     propellant = propellant + $4, updated_at = now()
              WHERE user_id = $1 AND ${unapplied}`,
      params: [userId, p.credits, p.data_shards, p.propellant, key] },
  ];
  for (const [currency, delta] of [['credits', p.credits], ['data_shards', p.data_shards], ['propellant', p.propellant]]) {
    if (delta !== 0) {
      queries.push({
        query: `INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
                SELECT $1, $2, $3, $4, $5 WHERE ${unapplied.replace('$5', '$6')}`,
        params: [userId, currency, delta, source, key, key],
      });
    }
  }
  for (const [itemId, qty] of Object.entries(p.items)) {
    if (qty > 0) {
      queries.push({
        query: `INSERT INTO inventory (user_id, item_id, quantity)
                SELECT $1, $2, $3 WHERE ${unapplied.replace('$5', '$4')}
                ON CONFLICT (user_id, item_id)
                DO UPDATE SET quantity = inventory.quantity + EXCLUDED.quantity`,
        params: [userId, itemId, qty, key],
      });
    }
  }
  queries.push({
    query: `UPDATE reward_grants SET applied_at = now()
            WHERE idempotency_key = $1 AND applied_at IS NULL`,
    params: [key],
  });
  await sqlBatch(env, queries);
}

/** 반영 안 된 보상 재처리 (크래시 복구) */
async function reconcileGrants(env, limit = 50) {
  const rows = await sql(env,
    `SELECT user_id, source, payload, idempotency_key FROM reward_grants
     WHERE applied_at IS NULL ORDER BY created_at LIMIT $1`, [limit]);
  for (const r of rows) {
    await applyGrant(env, {
      userId: r.user_id, source: r.source,
      payload: parseJsonObject(r.payload),
      key: r.idempotency_key,
    });
  }
  return rows.length;
}

// ───────────────────────── 우주 이벤트 (티켓/추첨) ─────────────────────────

/**
 * 티켓 일일 캡 (경제 수술 2차): 발견·도착 티켓은 하루 상한까지만 지급한다.
 * 캡이 없으면 활발한 유저가 하루 13~23장을 받아 뽑기가 주 수입원이 됐다.
 * 출석(1장)·무료 기회(1회)·가입·초대·정착 패키지는 캡 대상이 아니다.
 * 상한에 걸린 지급은 기록을 남기지 않는다 (다음 날 같은 행동으로 다시 받는다).
 */
export const TICKET_DAILY_CAPS = { discovery: 3, arrival: 2 };
export function ticketDailyCap(source) {
  return TICKET_DAILY_CAPS[source] ?? null;
}

/**
 * 이벤트 티켓 지급 (멱등). 같은 idempotency_key로는 한 번만 반영된다.
 * event_ticket_grants.applied_at 가드 + 원장 기록 (applyGrant와 같은 패턴).
 * 캡 대상 출처는 advisory lock + 조건부 INSERT로 동시 요청에서도 상한을 지킨다.
 * 반환: {granted, capped}
 */
async function grantEventTickets(env, { userId, amount, source, key }) {
  // 주의: sum(amount)는 bigint라 $2를 int로 캐스트하지 않으면
  // 'inconsistent types deduced for parameter $2' (42P08)로 전체가 실패한다.
  const cap = ticketDailyCap(source);
  const unapplied = `EXISTS (SELECT 1 FROM event_ticket_grants
                             WHERE idempotency_key = $4 AND applied_at IS NULL)`;
  const queries = [];
  if (cap != null) {
    queries.push({ query: `SELECT pg_advisory_xact_lock(hashtext($1))`,
                   params: [`ticket-cap:${userId}:${source}`] });
  }
  queries.push(
    cap != null
      ? { query: `INSERT INTO event_ticket_grants (user_id, amount, source, idempotency_key)
                  SELECT $1,$2::int,$3,$4
                  WHERE EXISTS (SELECT 1 FROM event_ticket_grants
                                WHERE idempotency_key = $4)
                     OR (SELECT COALESCE(sum(amount),0)::int FROM event_ticket_grants
                         WHERE user_id = $1 AND source = $3
                           AND created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC')
                                              AT TIME ZONE 'UTC')) + $2::int <= $5::int
                  ON CONFLICT (idempotency_key) DO NOTHING`,
          params: [userId, amount, source, key, cap] }
      : { query: `INSERT INTO event_ticket_grants (user_id, amount, source, idempotency_key)
                  VALUES ($1,$2,$3,$4) ON CONFLICT (idempotency_key) DO NOTHING`,
          params: [userId, amount, source, key] },
    { query: `INSERT INTO event_state (user_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      params: [userId] },
    { query: `UPDATE event_state SET tickets = tickets + $2, updated_at = now()
              WHERE user_id = $1 AND ${unapplied.replace('$4', '$3')}`,
      params: [userId, amount, key] },
    { query: `INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
              SELECT $1, 'event_ticket', $2, $3, $4
              WHERE EXISTS (SELECT 1 FROM event_ticket_grants
                            WHERE idempotency_key = $4 AND applied_at IS NULL)`,
      params: [userId, amount, `event_ticket:${source}`, key] },
    { query: `UPDATE event_ticket_grants SET applied_at = now()
              WHERE idempotency_key = $1 AND applied_at IS NULL`,
      params: [key] });
  await sqlBatch(env, queries);
  if (cap != null) {
    const rows = await sql(env,
      `SELECT 1 FROM event_ticket_grants WHERE idempotency_key = $1`, [key]);
    if (!rows.length) return { granted: 0, capped: true };
  }
  return { granted: amount, capped: false };
}

function eventStateOut(r, today) {
  const pity = int(r?.pity_count) ?? 0;
  const legendaryPity = int(r?.legendary_pity) ?? 0;
  const until = drawsUntilGuarantee(pity, legendaryPity);
  const lastFree = r?.last_free_date ? String(r.last_free_date).slice(0, 10) : null;
  return {
    tickets: int(r?.tickets) ?? 0,
    pity_count: pity,
    legendary_pity: legendaryPity,
    total_draws: int(r?.total_draws) ?? 0,
    free_available: !lastFree || lastFree < today,
    last_free_date: lastFree,
    draws_until_epic_guarantee: until.epic,
    draws_until_legendary_guarantee: until.legendary,
  };
}

function eventDrawOut(r) {
  const def = EVENT_TABLE.find(e => e.id === r.event_id);
  return {
    id: r.id, event_id: r.event_id, grade: r.grade, source: r.source,
    name_ko: def?.name_ko ?? r.event_id, name_en: def?.name_en ?? r.event_id,
    desc_ko: def?.desc_ko ?? '', desc_en: def?.desc_en ?? '',
    reward: parseJsonObject(r.reward),
    pity_guaranteed: !!r.pity_guaranteed,
    created_at: r.created_at,
  };
}

async function handleEvents(request, env) {
  const user = await requireUser(request, env);
  const today = new Date().toISOString().slice(0, 10);
  const [states, history] = await sqlBatch(env, [
    { query: `SELECT tickets, pity_count, legendary_pity, total_draws, last_free_date
              FROM event_state WHERE user_id = $1`, params: [user.id] },
    { query: `SELECT id, event_id, grade, source, reward, pity_guaranteed, created_at
              FROM event_draws WHERE user_id = $1
              ORDER BY created_at DESC, id DESC LIMIT 20`, params: [user.id] },
  ]);
  return json({
    state: eventStateOut(states[0], today),
    odds: EVENT_TABLE.map(e => ({
      id: e.id, grade: e.grade, probability: e.probability,
      name_ko: e.name_ko, name_en: e.name_en,
      desc_ko: e.desc_ko, desc_en: e.desc_en, reward: e.reward,
    })),
    grade_odds: eventGradeOdds(),
    pity: { epic_guarantee: EVENT_PITY_EPIC, legendary_guarantee: EVENT_PITY_LEGENDARY },
    history: history.map(eventDrawOut),
    server_time: new Date().toISOString(),
  });
}

async function handleEventDraw(request, env) {
  const user = await requireUser(request, env);
  rateLimit('event-draw:' + user.id, 120, 3600_000);
  const body = await readJson(request);
  const source = body.source === 'free' ? 'free' : body.source === 'ticket' ? 'ticket' : null;
  if (!source) throw new HttpError(400, 'bad_source', "source는 'ticket' 또는 'free'여야 합니다.");
  const rawKey = body.idempotency_key;
  if (!validIdempotencyKey(rawKey)) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  const key = `enhance:${user.id}:${rawKey}`;
  const today = new Date().toISOString().slice(0, 10);

  // 동시 추첨으로 천장이 바뀌면(pity_changed) 새 상태로 재추첨한다 (최대 3회)
  for (let attempt = 0; attempt < 3; attempt++) {
    const states = await sql(env,
      `SELECT tickets, pity_count, legendary_pity, total_draws, last_free_date
       FROM event_state WHERE user_id = $1`, [user.id]);
    const st = states[0] || { tickets: 0, pity_count: 0, legendary_pity: 0 };
    // 빠른 자격 검사 (최종 판정은 commit_event_draw의 행 잠금 아래에서)
    const existing = await sql(env,
      `SELECT id, event_id, grade, source, reward, pity_guaranteed, created_at
       FROM event_draws WHERE user_id = $1 AND idempotency_key = $2`, [user.id, key]);
    if (existing.length && existing[0].source !== source) {
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 방식의 관측에 쓰인 idempotency_key입니다.');
    }
    if (!existing.length) {
      if (source === 'ticket' && (int(st.tickets) ?? 0) < 1) {
        throw new HttpError(409, 'no_tickets', '이벤트 티켓이 없습니다. 발견·출석·도착으로 얻을 수 있습니다.');
      }
      if (source === 'free' && st.last_free_date && String(st.last_free_date).slice(0, 10) >= today) {
        throw new HttpError(409, 'free_used', '오늘의 무료 기회를 이미 사용했습니다.');
      }
    }
    const roll = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
    const { event, pityGuaranteed } = pickEvent(roll, int(st.pity_count) ?? 0, int(st.legendary_pity) ?? 0);
    let rows;
    try {
      rows = await sql(env,
        `SELECT * FROM commit_event_draw($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11::date)`,
        [user.id, key, source, event.id, event.grade, JSON.stringify(event.reward),
         roll, int(st.pity_count) ?? 0, int(st.legendary_pity) ?? 0, pityGuaranteed, today]);
    } catch (e) {
      if (/pity_changed/.test(e.message)) continue;
      if (/no_tickets/.test(e.message)) {
        throw new HttpError(409, 'no_tickets', '이벤트 티켓이 없습니다. 발견·출석·도착으로 얻을 수 있습니다.');
      }
      if (/free_used/.test(e.message)) {
        throw new HttpError(409, 'free_used', '오늘의 무료 기회를 이미 사용했습니다.');
      }
      throw e;
    }
    const r = rows[0];
    // 실제 추첨 행을 먼저 읽는다. 멱등 재시도에서는 새로 굴린 event가 아니라
    // 원래 추첨 등급으로 보너스를 판정해야 한다 (같은 키 반복으로 에픽/전설
    // 등급을 다시 굴려 보너스 로켓을 파밍하는 구멍 방지).
    const drawRows = await sql(env,
      `SELECT id, event_id, grade, source, reward, pity_guaranteed, created_at
       FROM event_draws WHERE id = $1`, [r.draw_id]);
    const actualGrade = drawRows[0]?.grade || event.grade;
    // 보너스 로켓: 에픽/전설 추첨 시 이벤트 풀 변형을 확률 지급.
    // event_rocket_grants(draw_id PK)로 재시도에도 중복 지급이 없다.
    let bonusRocket = null;
    const chance = eventRocketChance(actualGrade);
    if (chance > 0) {
      // draw_id 해시로 결정적 판정: 재시도해도 같은 결과 (확률 부풀리기 방지)
      const bonusRoll = seedHash(`event-rocket-roll:${r.draw_id}`) / 4294967296;
      if (bonusRoll < chance) {
        const pool = await sql(env,
          `SELECT id, tier, name_ko, name_en, maker_ko, maker_en, rarity, obtain,
                  race_speed_factor, hue_rotate
           FROM rocket_variants WHERE obtain IN ('event', 'craft_event') ORDER BY sort`);
        const variant = pickEventVariant(pool, `event-rocket:${r.draw_id}`);
        if (variant) {
          const granted = await sql(env,
            `WITH lock AS (
               SELECT pg_advisory_xact_lock(hashtext('event-rocket:' || $4::uuid::text)) AS v
             ), rocket AS (
               INSERT INTO user_rockets (user_id, tier, variant_id)
               SELECT $1, $2, $3
               WHERE EXISTS (SELECT 1 FROM lock)
                 AND NOT EXISTS (SELECT 1 FROM event_rocket_grants WHERE draw_id = $4)
               RETURNING id
             ), grant_row AS (
               INSERT INTO event_rocket_grants (draw_id, user_id, user_rocket_id, variant_id)
               SELECT $4, $1, id, $3 FROM rocket
               ON CONFLICT (draw_id) DO NOTHING RETURNING user_rocket_id
             )
             SELECT user_rocket_id FROM grant_row`,
            [user.id, int(variant.tier), variant.id, r.draw_id]);
          if (!granted.length) {
            const prevGrant = await sql(env,
              `SELECT g.user_rocket_id, g.variant_id, rv.tier, rv.name_ko, rv.name_en,
                      rv.maker_ko, rv.maker_en, rv.rarity, rv.race_speed_factor, rv.hue_rotate
               FROM event_rocket_grants g JOIN rocket_variants rv ON rv.id = g.variant_id
               WHERE g.draw_id = $1`, [r.draw_id]);
            if (prevGrant.length) {
              const g = prevGrant[0];
              bonusRocket = {
                id: g.user_rocket_id, variant_id: g.variant_id,
                tier: int(g.tier), name_ko: g.name_ko, name_en: g.name_en,
                maker_ko: g.maker_ko, maker_en: g.maker_en,
                rarity: g.rarity, race_speed_factor: num(g.race_speed_factor),
                hue_rotate: int(g.hue_rotate) ?? 0,
              };
            }
          }
          if (granted.length) {
            bonusRocket = {
              id: granted[0].user_rocket_id, variant_id: variant.id,
              tier: int(variant.tier), name_ko: variant.name_ko, name_en: variant.name_en,
              maker_ko: variant.maker_ko, maker_en: variant.maker_en,
              rarity: variant.rarity, race_speed_factor: num(variant.race_speed_factor),
              hue_rotate: int(variant.hue_rotate) ?? 0,
            };
          }
        }
      }
    }
    const wallets = await sql(env,
      `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
      [user.id]);
    const draws = drawRows;
    const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
    return json({
      draw: eventDrawOut(draws[0]),
      bonus_rocket: bonusRocket,
      duplicate: !!r.duplicate,
      state: eventStateOut({
        tickets: r.tickets, pity_count: r.pity_count,
        legendary_pity: r.legendary_pity, total_draws: r.total_draws,
        last_free_date: r.last_free_date,
      }, today),
      wallet: {
        credits: int(w.credits), data_shards: int(w.data_shards),
        propellant: int(w.propellant), event_tickets: int(r.tickets) ?? 0,
      },
      server_time: new Date().toISOString(),
    }, r.duplicate ? 200 : 201);
  }
  throw new HttpError(409, 'draw_conflict', '동시 추첨이 겹쳤습니다. 다시 시도하세요.');
}

// ───────────────────────── 인앱 알림 센터 ─────────────────────────
//
// 도착/역전/거래/시즌 보상/방명록/팔로우 소식을 인앱 알림으로 남긴다.
// 메일 알림은 Resend 키가 등록돼야 하므로 인앱이 먼저다.
// 알림 실패가 본 흐름(도착 정산·발사 등)을 막지 않도록 오류는 삼키고 로그만 남긴다.
// dedupeKey가 있으면 같은 사건 알림은 한 번만 쌓인다.
export const NOTIFICATION_KINDS = [
  'arrival_won', 'arrival_lost', 'arrival_overtaken', 'rival_launch',
  'planet_sold', 'planet_bought', 'planet_royalty', 'planet_offer',
  'planet_offer_accepted', 'season_reward', 'guestbook', 'follow', 'report_status',
  'item_sold', 'item_bought', 'guild_join', 'guild_leader',
];

async function notify(env, { userId, kind, title, body = '', refId = null, dedupeKey = null }) {
  if (!userId) return false;
  try {
    const rows = await sql(env,
      `INSERT INTO notifications (user_id, kind, title, body, ref_id, dedupe_key)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [userId, kind, title, body, refId ? String(refId) : null, dedupeKey]);
    return rows.length > 0;
  } catch (e) {
    console.error('notification failed', kind, e.message);
    return false;
  }
}

async function unreadNotificationCount(env, userId) {
  try {
    const rows = await sql(env,
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND NOT is_read`,
      [userId]);
    return rows[0]?.n ?? 0;
  } catch { return 0; }
}

/** 알림·문구에 쓸 행성 표시명: 탐사대 별칭이 있으면 별칭을 앞세운다 */
function planetDisplayName(name, nickname) {
  return nickname || name || '행성';
}

// ───────────────────────── 도착 정산 (lazy settlement) ─────────────────────────

/**
 * 한 행성의 도착 도래 미션을 eta 순으로 정산한다.
 * - arrival_attempts 삽입이 처리 잠금. 2분 이상 묵은 잠금은 회수한다.
 * - 소유 확정은 claims CAS (owner IS NULL + 더 이른 항행 미션 없음).
 * - 더 이른 미션이 다른 처리자에게 잠겨 있으면 순서를 지키기 위해 양보한다.
 */
async function settleBody(env, bodyId) {
  // 발견 직후 중단 등으로 claims 행이 없으면 CAS가 영원히 실패해 아무도
  // 소유할 수 없으므로, 정산 전에 행 존재를 보장한다.
  await sql(env,
    `INSERT INTO claims (body_id, status)
     SELECT $1, 'discovered_unclaimed'
     WHERE EXISTS (SELECT 1 FROM discoveries WHERE body_id = $1)
     ON CONFLICT (body_id) DO NOTHING`, [bodyId]).catch(() => {});
  await sql(env,
    `DELETE FROM arrival_attempts a USING missions m
     WHERE a.mission_id = m.id AND m.body_id = $1 AND m.status = 'enroute'
       AND a.processed_at < now() - interval '2 minutes'`, [bodyId]);
  // 구버전 정산(전이 후 지급)에서 중단돼 도착 보상 grant가 없는 미션 복구.
  // 현재 코드는 지급 후 전이라 이 상태가 새로 생기지 않지만, 기존 행을 살린다.
  const orphaned = await sql(env,
    `SELECT m.id, m.user_id, m.status, m.propellant_cost, b.rarity_tier, d.discoverer_id
     FROM missions m
     JOIN celestial_bodies b ON b.id = m.body_id
     LEFT JOIN discoveries d ON d.body_id = m.body_id
     WHERE m.body_id = $1 AND m.status IN ('arrived_won','arrived_lost')
       AND NOT EXISTS (SELECT 1 FROM reward_grants g
                       WHERE g.idempotency_key = 'arrival:' || m.id::text)
     LIMIT 20`, [bodyId]).catch(() => []);
  for (const m of orphaned) {
    const won = m.status === 'arrived_won';
    await applyGrant(env, {
      userId: m.user_id,
      source: won ? 'arrival_win' : 'arrival_lose',
      payload: rewardFor({
        rank: won ? 1 : 2,
        rarityTier: m.rarity_tier,
        isDiscoverer: m.discoverer_id === m.user_id,
        photoFinish: false,
        propellantCost: int(m.propellant_cost),
      }),
      key: `arrival:${m.id}`,
    }).catch(() => {});
    await grantEventTickets(env, {
      userId: m.user_id, amount: 1, source: 'arrival',
      key: `event-ticket:arrival:${m.id}`,
    }).catch(() => {});
  }

  // 도착 전이는 끝났는데 로켓 복구만 끊긴 기존 행 복구. 로켓이 enroute로
  // 영구히 갇히면 그 로켓은 다시는 발사할 수 없다.
  await sql(env,
    `UPDATE user_rockets ur SET status = 'ready',
            cooldown_until = m.eta_at + (COALESCE(
              (SELECT cooldown_hours FROM rocket_variants WHERE id = ur.variant_id), 1)
              || ' hours')::interval,
            durability = GREATEST(0, ur.durability - COALESCE(
              (SELECT durability_wear FROM rocket_variants WHERE id = ur.variant_id), 5))
     FROM missions m
     WHERE m.body_id = $1 AND m.status IN ('arrived_won','arrived_lost')
       AND ur.id = m.user_rocket_id AND ur.status = 'enroute'`, [bodyId]).catch(() => {});

  for (let round = 0; round < 50; round++) {
    const due = await sql(env,
      `SELECT m.*, b.rarity_tier, b.name AS planet_name, d.discoverer_id, c.owner_id, c.nickname, c.winning_mission_id
       FROM missions m
       JOIN celestial_bodies b ON b.id = m.body_id
       LEFT JOIN discoveries d ON d.body_id = m.body_id
       LEFT JOIN claims c ON c.body_id = m.body_id
       WHERE m.body_id = $1 AND m.status = 'enroute' AND m.eta_at <= now()
       ORDER BY m.eta_at ASC, m.launched_at ASC LIMIT 20`, [bodyId]);
    if (!due.length) break;

    const prior = await sql(env,
      `SELECT count(*)::int AS n FROM missions
       WHERE body_id = $1 AND status IN ('arrived_won','arrived_lost')`, [bodyId]);
    const plan = decideArrivals(due, due[0].owner_id, prior[0].n);
    let progressed = false;

    for (let i = 0; i < due.length; i++) {
      const m = due[i];
      const step = plan[i];
      // 처리 잠금
      const lock = await sql(env,
        `INSERT INTO arrival_attempts (mission_id) VALUES ($1)
         ON CONFLICT (mission_id) DO NOTHING RETURNING mission_id`, [m.id]);
      if (!lock.length) break; // 다른 처리자가 이 미션을 잡음 → 순서 보존을 위해 양보

      // 이전 시도에서 CAS만 성공하고 중단된 경우 승리로 이어서 정산한다
      let won = m.winning_mission_id === m.id;
      if (step.won && !won) {
        const maintenanceDays = m.rarity_tier === 'legendary' ? 7 : 14;
        const cas = await sql(env,
          `UPDATE claims SET owner_id = $2, claimed_at = $3, first_arrival_id = $2,
                  winning_mission_id = $4, status = 'claimed', version = version + 1,
                  maintenance_due_at = $3::timestamptz + ($5 || ' days')::interval,
                  updated_at = now()
           WHERE body_id = $1 AND owner_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM missions e
                             WHERE e.body_id = $1 AND e.status = 'enroute'
                               AND e.id <> $4 AND e.eta_at < $3)
           RETURNING body_id`,
          [bodyId, m.user_id, m.eta_at, m.id, String(maintenanceDays)]);
        won = cas.length > 0;
      }

      // 보상을 먼저 지급한다 (멱등키). 미션 전이 후 지급이 끊기면 재시도
      // 경로가 없어 보상이 영구 유실되지만, 지급 후 전이가 끊기면 잠금
      // 만료 후 재시도에서 멱등키로 중복 없이 이어진다.
      await applyGrant(env, {
        userId: m.user_id,
        source: won ? 'arrival_win' : 'arrival_lose',
        payload: rewardFor({
          rank: won ? 1 : Math.max(2, step.rank),
          rarityTier: m.rarity_tier,
          isDiscoverer: m.discoverer_id === m.user_id,
          photoFinish: step.photoFinish,
          propellantCost: int(m.propellant_cost),
        }),
        key: `arrival:${m.id}`,
      });
      await grantEventTickets(env, {
        userId: m.user_id, amount: 1, source: 'arrival',
        key: `event-ticket:arrival:${m.id}`,
      });

      // 미션 전이와 로켓 복구를 한 트랜잭션으로 묶는다. 후반 실패 시
      // 전이까지 롤백되어 재시도할 수 있고, 로켓만 enroute로 남지 않는다.
      let transitioned;
      try {
        const batch = await sqlBatch(env, [
        { query: `UPDATE missions SET status = $2, arrived_at = eta_at
                  WHERE id = $1 AND status = 'enroute' RETURNING id`,
          params: [m.id, won ? 'arrived_won' : 'arrived_lost'] },
        { query: `UPDATE arrival_attempts SET result = $2 WHERE mission_id = $1`,
          params: [m.id, won ? 'won' : 'lost'] },
        { query: `UPDATE user_rockets SET status = 'ready',
                         cooldown_until = $2::timestamptz + (COALESCE(
                           (SELECT cooldown_hours FROM rocket_variants
                            WHERE id = user_rockets.variant_id), 1) || ' hours')::interval,
                         durability = GREATEST(0, durability - COALESCE(
                           (SELECT durability_wear FROM rocket_variants
                            WHERE id = user_rockets.variant_id), 5))
                  WHERE id = $1`, params: [m.user_rocket_id, m.eta_at] },
        { query: `INSERT INTO mission_events (mission_id, body_id, user_id, event_type, payload)
                  VALUES ($1,$2,$3,$4,$5::jsonb)`,
          params: [m.id, bodyId, m.user_id, won ? 'arrived_won' : 'arrived_lost',
                   JSON.stringify({ rank: step.rank, photo_finish: step.photoFinish })] },
        ]);
        transitioned = batch[0];
      } catch (e) {
        await sql(env, `DELETE FROM arrival_attempts WHERE mission_id = $1`, [m.id])
          .catch(() => {});
        throw e;
      }
      if (!transitioned.length) continue; // 이미 처리됨

      // 도착 알림 (승리/패배). dedupe키로 정산 재실행에도 한 번만 쌓인다.
      const displayName = planetDisplayName(m.planet_name, m.nickname);
      await notify(env, {
        userId: m.user_id,
        kind: won ? 'arrival_won' : 'arrival_lost',
        title: won ? '탐사권을 확보했습니다!' : '아쉽게도 한발 늦었습니다',
        body: won
          ? `${displayName}에 가장 먼저 도착했습니다. 탐사권이 탐사대장님의 이름으로 등록되었습니다.`
          : `${displayName}에는 다른 탐사대가 먼저 도착했습니다. 항행 보상은 지갑에 넣어 드렸으니, 다음 신호를 노려 보세요.`,
        refId: bodyId,
        dedupeKey: `arrival:${m.id}`,
      });
      if (won) {
        // 아직 항행 중인 경쟁 탐사대에는 역전 소식을 바로 알린다
        const rivals = await sql(env,
          `SELECT DISTINCT user_id FROM missions
           WHERE body_id = $1 AND status = 'enroute' AND user_id <> $2`,
          [bodyId, m.user_id]).catch(() => []);
        for (const rival of rivals) {
          await notify(env, {
            userId: rival.user_id,
            kind: 'arrival_overtaken',
            title: '경쟁 탐사대가 먼저 도착했습니다',
            body: `${displayName} 탐사권은 다른 탐사대가 먼저 확보했습니다. 도착하시면 항행 보상을 받으실 수 있습니다.`,
            refId: bodyId,
            dedupeKey: `arrival-overtaken:${bodyId}:${rival.user_id}:${m.id}`,
          });
        }
      }
      progressed = true;
    }
    if (!progressed) break;
  }
}

async function settleAll(env, limit = 100) {
  const bodies = await sql(env,
    `SELECT DISTINCT body_id FROM missions
     WHERE status = 'enroute' AND eta_at <= now() LIMIT $1`, [limit]);
  for (const b of bodies) {
    await settleBody(env, b.body_id)
      .catch(e => console.error('settle body failed', b.body_id, e.message));
  }
  await reconcileGrants(env);
  await settlePreviousSeason(env).catch(e => console.error('season settlement failed', e.message));
  return bodies.length;
}

// ───────────────────────── 스캔 / 발견 ─────────────────────────

export function distanceBand(ly, clueLevel = 1, region = null) {
  if (ly == null) return null;
  if (region === 'solar') { // 태양계는 AU 단위
    const au = ly / AU_LY;
    if (clueLevel >= 3) {
      const f = v => v < 1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : String(Math.round(v));
      return `${f(Math.max(0.001, au * 0.85))}–${f(au * 1.15)} AU`;
    }
    return au < 0.1 ? '<0.1 AU' : au < 1 ? '0.1–1 AU' : au < 5 ? '1–5 AU'
      : au < 15 ? '5–15 AU' : au < 40 ? '15–40 AU' : '40+ AU';
  }
  if (region === 'galaxies' || region === 'cosmic') { // 은하 바깥은 Mly/Gly 단위
    const fmt = v => v >= 1e9 ? `${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)} Gly`
      : `${(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)} Mly`;
    if (clueLevel >= 3) return `${fmt(ly * 0.85)}–${fmt(ly * 1.15)}`;
    if (clueLevel === 2) {
      return ly < 1e6 ? '<1 Mly' : ly < 1e7 ? '1–10 Mly' : ly < 1e8 ? '10–100 Mly'
        : ly < 1e9 ? '100 Mly–1 Gly' : ly < 1e10 ? '1–10 Gly' : '10+ Gly';
    }
    return ly < 1e7 ? '<10 Mly' : ly < 1e8 ? '10–100 Mly'
      : ly < 1e9 ? '100 Mly–1 Gly' : '1+ Gly';
  }
  if (clueLevel >= 3) { // 정밀 단서: ±15% 구간
    const lo = Math.max(1, Math.round(ly * 0.85)), hi = Math.round(ly * 1.15);
    return `${lo.toLocaleString()}-${hi.toLocaleString()}`;
  }
  if (clueLevel === 2) {
    return ly < 10 ? '<10' : ly < 25 ? '10-25' : ly < 60 ? '25-60' : ly < 150 ? '60-150'
      : ly < 400 ? '150-400' : ly < 1000 ? '400-1,000' : ly < 3000 ? '1,000-3,000'
      : ly < 10000 ? '3,000-10,000' : '10,000+';
  }
  return ly < 15 ? '<15' : ly < 50 ? '15-50' : ly < 500 ? '50-500'
    : ly < 5000 ? '500-5,000' : '5,000+';
}
export function tempBand(k, clueLevel = 1) {
  if (k == null) return null;
  if (clueLevel >= 3) return `${Math.round(k - 25)}-${Math.round(k + 25)}K`;
  if (clueLevel === 2) {
    return k < 200 ? '<200K' : k < 250 ? '200-250K' : k < 300 ? '250-300K'
      : k < 400 ? '300-400K' : '400K+';
  }
  return k < 230 ? '<230K' : k < 320 ? '230-320K' : '320K+';
}

/** 이론 천체를 DB에 실체화한다 (발견/소유/거래가 실측과 동일하게 동작하도록). */
async function insertBodyRow(env, g, { isTest = false, testPrefix = false } = {}) {
  const rows = await sql(env,
    `INSERT INTO celestial_bodies
       (source, source_id, name, host_name, ra, dec, distance_pc, distance_ly,
        radius_earth, mass_earth, orbital_period_days, eq_temp_k, discovery_year,
        discovery_method, discovery_facility, system_star_count, system_planet_count,
        host_teff_k, host_radius_solar, host_mass_solar, rarity_score, rarity_tier,
        sector_id, visual_seed, origin, gen_seed, gen_version, raw_json, status, world_is_test)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
             $21,$22,$23,$24,$25,$26,$27,$28::jsonb,'released',$29)
     ON CONFLICT (source, source_id) DO UPDATE SET updated_at = now()
     RETURNING id, distance_ly, eq_temp_k, discovery_method, origin, rarity_score, ra, dec, raw_json, sector_id`,
    [g.source, testPrefix && isTest ? `test:${g.source_id}` : g.source_id,
     g.name, g.host_name, g.ra, g.dec, g.distance_pc, g.distance_ly,
     g.radius_earth, g.mass_earth, g.orbital_period_days, g.eq_temp_k, g.discovery_year,
     g.discovery_method, g.discovery_facility, g.system_star_count, g.system_planet_count,
     g.host_teff_k, g.host_radius_solar, g.host_mass_solar, g.rarity_score, g.rarity_tier,
     g.sector_id, g.visual_seed, g.origin, g.gen_seed, g.gen_version,
     JSON.stringify(g.raw || { host_spectral_type: g.host_spectral_type, gen_version: g.gen_version }),
     isTest]);
  return rows[0];
}

async function materializeTheoretical(env, sector, count, gradeBias = 1, isTest = false) {
  // 후보를 넉넉히 생성한 뒤 신호 등급 목표 가중치로 뽑는다 (후보 자체는 DB에 남기지 않음).
  // 생성 원분포는 고등급이 흔하므로(G7+ 13~36%) 가중 선택이 희소성을 만든다.
  const poolSize = Math.max(64, count * 16);
  const candidates = [];
  for (let i = 0; i < poolSize; i++) {
    const seedKey = [...crypto.getRandomValues(new Uint8Array(9))]
      .map(b => b.toString(36).padStart(2, '0')).join('');
    candidates.push(generateTheoreticalBody(seedKey, sector));
  }
  const chosen = pickSignalsByGrade(candidates, count, gradeBias, sector, Math.random,
    weeklyEvent().id === 'signal_surge' ? 1.8 : 1);
  const out = [];
  for (const g of chosen) out.push(await insertBodyRow(env, g, { isTest, testPrefix: true }));
  return out;
}

/**
 * 영역의 알려진 천체를 신호로 실체화한다. 실계정 세계에서는 이미 발견된
 * 천체를 빼고, 부족하면 발견됐지만 아직 소유되지 않은 천체(선착 경주 합류)로
 * 채운다. 테스트 세계는 실측 카탈로그 행을 공유하고 발견·소유만 오버레이로
 * 분리되므로(외계행성과 동일) 제외하지 않는다.
 */
async function materializeKnown(env, regionId, count, gradeBias = 1, isTest = false,
  sector = null, userId = null) {
  if (count <= 0) return [];
  const region = exploreRegion(regionId);
  let catalog = (KNOWN_UNIVERSE_CATALOG[regionId] || [])
    .map(entry => knownUniverseBody(regionId, entry));
  // 영역 섹터가 지정되면 그 거리 구간의 알려진 천체만 신호가 된다.
  // 구간 밖 천체로 채우지 않는다 (부족분은 이론 천체가 채운다).
  if (sector != null && regionId !== 'milkyway') {
    const [lo, hi] = regionSectorDistanceRange(regionId, sector);
    const last = sector >= region.sectorCount;
    catalog = catalog.filter(b => b.distance_ly >= lo
      && (last ? b.distance_ly <= hi : b.distance_ly < hi));
    for (const b of catalog) b.raw.region_sector = sector;
  }
  let discovered = new Set(), claimed = new Set(), mine = new Set();
  {
    // 자기 발견 천체는 신호에서 제외한다: 코드명이 랜덤이라 플레이어가
    // 알아볼 수 없고, 다시 포착하면 에너지만 쓰고 보상은 멱등키로 막힌다.
    // 실계정은 discoveries, 테스트는 test_discover 원장이 자기 발견 기록이다.
    // 부족분은 호출 쪽이 이론 천체로 채운다.
    const rows = await sql(env,
      `SELECT b.source_id,
              (d.body_id IS NOT NULL) AS discovered,
              (c.owner_id IS NOT NULL) AS claimed,
              (d.discoverer_id = $3 OR EXISTS (
                 SELECT 1 FROM ledger l
                 WHERE l.user_id = $3 AND l.reason = 'test_discover'
                   AND l.ref_id = b.id::text)) AS mine_discovered
       FROM celestial_bodies b
       LEFT JOIN discoveries d ON d.body_id = b.id
       LEFT JOIN claims c ON c.body_id = b.id
       WHERE b.sector_id = $1 AND b.source = $2`,
      [region.sector, KNOWN_UNIVERSE_SOURCE, userId]);
    if (!isTest) {
      discovered = new Set(rows.filter(r => r.discovered).map(r => r.source_id));
      claimed = new Set(rows.filter(r => r.claimed).map(r => r.source_id));
    }
    mine = new Set(rows.filter(r => r.mine_discovered).map(r => r.source_id));
  }
  const fresh = catalog.filter(b => !discovered.has(b.source_id) && !mine.has(b.source_id));
  const race = catalog.filter(b => discovered.has(b.source_id)
    && !claimed.has(b.source_id) && !mine.has(b.source_id));
  const chosen = pickRegionSignals(fresh, Math.min(count, fresh.length), gradeBias,
    Math.random, sector || 1, region.sectorCount);
  if (chosen.length < count) {
    chosen.push(...pickRegionSignals(race, count - chosen.length, gradeBias,
      Math.random, sector || 1, region.sectorCount));
  }
  const out = [];
  for (const g of chosen) out.push(await insertBodyRow(env, g, { isTest: false }));
  return out;
}

/** 영역 실측 소진 시 이론상 천체로 채운다 (테스트 세계는 행 자체를 분리). */
async function materializeRegionTheoretical(env, regionId, count, gradeBias = 1,
  isTest = false, sector = 1) {
  if (count <= 0) return [];
  const region = exploreRegion(regionId);
  const candidates = [];
  for (let i = 0; i < Math.max(32, count * 8); i++) {
    const seedKey = [...crypto.getRandomValues(new Uint8Array(9))]
      .map(b => b.toString(36).padStart(2, '0')).join('');
    candidates.push(generateRegionTheoreticalBody(seedKey, regionId, sector));
  }
  const chosen = pickRegionSignals(candidates, count, gradeBias, Math.random,
    sector, region?.sectorCount || 1);
  const out = [];
  for (const g of chosen) out.push(await insertBodyRow(env, g, { isTest, testPrefix: true }));
  return out;
}

export const BASE_TELESCOPE_ID = 'scope_eye';
export function telescopeSignalCount(plan, telescope) {
  // 클라이언트와 동일하게 신호 수 상한은 14 (섹터 기본 최대 12 + 보너스).
  return Math.min(14, plan.signalCount + (telescope?.signal_bonus || 0));
}
// 등급 해금: T2 이상은 바로 아래 등급 망원경을 1종 이상 보유해야 제작할 수 있다.
// 등급이 오를수록 살 수 있는 망원경이 열리는 진행 구조 (로켓 등급 체인과 동일).
export function telescopeTierUnlocked(ownedTiers, tier) {
  if (!tier || tier <= 1) return true;
  // 아래 등급 보유 시 열림. 이미 더 높은 등급을 보유한 기존 유저는 소급 잠금 없음.
  return (ownedTiers || []).some(t => t >= tier - 1);
}
function telescopeOut(r, owned, equipped, ownedTiers = null) {
  return {
    id: r.id, tier: int(r.tier), name_ko: r.name_ko, name_en: r.name_en,
    maker_ko: r.maker_ko, maker_en: r.maker_en,
    max_sector: int(r.max_sector), signal_bonus: int(r.signal_bonus),
    grade_bias: num(r.grade_bias), zoom_max: num(r.zoom_max),
    clue_level: int(r.clue_level), sort: int(r.sort),
    craft_credits: int(r.craft_credits), craft_shards: int(r.craft_shards),
    owned: !!owned, equipped: !!equipped,
    unlocked: !!owned || telescopeTierUnlocked(ownedTiers, int(r.tier)),
    unlock_tier: int(r.tier) > 1 ? int(r.tier) - 1 : null,
  };
}
async function equippedTelescope(env, userId) {
  // 기존 유저 포함: 기본 망원경은 처음 조회할 때 지급·장착된다
  await sql(env,
    `INSERT INTO user_telescopes (user_id, telescope_id, equipped)
     SELECT $1, $2, NOT EXISTS (SELECT 1 FROM user_telescopes WHERE user_id = $1 AND equipped)
     ON CONFLICT (user_id, telescope_id) DO NOTHING`, [userId, BASE_TELESCOPE_ID]).catch(() => {});
  const rows = await sql(env,
    `SELECT d.* FROM user_telescopes u JOIN telescope_defs d ON d.id = u.telescope_id
     WHERE u.user_id = $1 AND u.equipped LIMIT 1`, [userId]);
  if (rows.length) return telescopeOut(rows[0], true, true);
  const base = await sql(env, `SELECT * FROM telescope_defs WHERE id = $1`, [BASE_TELESCOPE_ID]);
  return base.length ? telescopeOut(base[0], true, true)
    : { id: BASE_TELESCOPE_ID, tier: 1, max_sector: 1, signal_bonus: 0, grade_bias: 1, zoom_max: 8, clue_level: 1 };
}
async function handleTelescopes(request, env) {
  const user = await currentUser(request, env);
  if (!user) {
    const rows = await sql(env, `SELECT * FROM telescope_defs ORDER BY sort`);
    return json({ telescopes: rows.map(r => telescopeOut(r, false, false)), equipped: null });
  }
  const equipped = await equippedTelescope(env, user.id);
  const rows = await sql(env,
    `SELECT d.*, (u.telescope_id IS NOT NULL) AS owned, COALESCE(u.equipped,false) AS equipped
     FROM telescope_defs d
     LEFT JOIN user_telescopes u ON u.telescope_id = d.id AND u.user_id = $1
     ORDER BY d.sort`, [user.id]);
  const ownedTiers = [...new Set(rows.filter(r => r.owned).map(r => int(r.tier)))];
  return json({ telescopes: rows.map(r => telescopeOut(r, r.owned, r.equipped, ownedTiers)),
    equipped, owned_tiers: ownedTiers });
}
async function handleTelescopeCraft(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const telescopeId = typeof body.telescope_id === 'string' ? body.telescope_id : '';
  const key = body.idempotency_key;
  if (!telescopeId || telescopeId.length > 80 || !validIdempotencyKey(key)) {
    throw new HttpError(400, 'bad_request', 'telescope_id와 idempotency_key가 필요합니다.');
  }
  const defs = await sql(env, `SELECT * FROM telescope_defs WHERE id = $1`, [telescopeId]);
  if (!defs.length) throw new HttpError(404, 'not_found', '망원경을 찾을 수 없습니다.');
  const def = defs[0];
  const keyGrant = await sql(env,
    `SELECT payload FROM reward_grants WHERE idempotency_key = $1`,
    [`telescope-craft:${user.id}:${key}`]).catch(() => []);
  if (keyGrant.length
      && parseJsonObject(keyGrant[0].payload)?.telescope_id !== telescopeId) {
    throw new HttpError(409, 'idempotency_key_reused',
      '이미 다른 망원경 제작에 쓰인 idempotency_key입니다.');
  }
  await equippedTelescope(env, user.id).catch(() => {});
  const owned = await sql(env,
    `SELECT 1 FROM user_telescopes WHERE user_id = $1 AND telescope_id = $2`, [user.id, telescopeId]);
  if (owned.length) {
    const prevGrant = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`,
      [`telescope-craft:${user.id}:${key}`]).catch(() => []);
    if (prevGrant.length
        && parseJsonObject(prevGrant[0].payload)?.telescope_id === telescopeId) {
      return json({ ok: true, duplicate: true, telescope: telescopeOut(def, true, false) });
    }
    throw new HttpError(409, 'already_owned', 'already owned');
  }
  if (int(def.tier) > 1) {
    const prev = await sql(env,
      `SELECT 1 FROM user_telescopes u JOIN telescope_defs d ON d.id = u.telescope_id
       WHERE u.user_id = $1 AND d.tier >= $2 LIMIT 1`, [user.id, int(def.tier) - 1]);
    if (!prev.length) {
      throw new HttpError(403, 'tier_locked',
        `T${int(def.tier) - 1} 등급 망원경을 먼저 보유해야 T${int(def.tier)} 등급이 열립니다.`);
    }
  }
  // 구버전 실패 잔재(차감 없이 남은 멱등 기록)가 재시도를 막지 않게 정리한다.
  // 현행 코드는 실패 시 문장 전체가 롤백되어 이런 행이 새로 생기지 않는다.
  await sql(env,
    `DELETE FROM reward_grants
     WHERE idempotency_key = $1 AND applied_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM user_telescopes
                       WHERE user_id = $2 AND telescope_id = $3)`,
    [`telescope-craft:${user.id}:${key}`, user.id, telescopeId]).catch(() => {});
  const craftPrice = discountedCost(
    { credits: int(def.craft_credits), data_shards: int(def.craft_shards) },
    await craftDiscountFor(env, user.id));
  const grantKey = `telescope-craft:${user.id}:${key}`;
  let rows;
  try {
    rows = await sql(env,
    `WITH g AS (
       INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
       VALUES ($1,'telescope_craft',$2::jsonb,$3) ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id
     ), ded AS (
       UPDATE wallets SET credits = credits - $4, data_shards = data_shards - $5, updated_at = now()
       WHERE user_id = $1 AND credits >= $4 AND data_shards >= $5 AND EXISTS (SELECT 1 FROM g)
       RETURNING credits
     ), ins AS (
       INSERT INTO user_telescopes (user_id, telescope_id)
       SELECT $1, $6 WHERE EXISTS (SELECT 1 FROM ded)
       ON CONFLICT (user_id, telescope_id) DO NOTHING
       RETURNING telescope_id
     ), led AS (
       INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1,'credits',-($4::bigint),'telescope_craft',$3 WHERE EXISTS (SELECT 1 FROM ded) AND $4 > 0
       UNION ALL
       SELECT $1,'data_shards',-($5::bigint),'telescope_craft',$3 WHERE EXISTS (SELECT 1 FROM ded) AND $5 > 0
       RETURNING id
     )
     SELECT (SELECT telescope_id FROM ins) AS telescope_id,
            CASE WHEN (SELECT telescope_id FROM ins) IS NULL
                 THEN fl_fail('craft_failed') ELSE 1 END AS ok`,
    [user.id, JSON.stringify({ telescope_id: telescopeId }), grantKey,
     craftPrice.credits, craftPrice.data_shards, telescopeId]);
  } catch (e) {
    // ins가 비면(잔액 부족/동시 제작으로 이미 보유) 문장 전체가 롤백되어
    // 차감만 남는 일이 없다. 사유를 다시 확인해 응답한다.
    if (e.pgCode !== '22P02') throw e;
    const nowOwned = await sql(env,
      `SELECT 1 FROM user_telescopes WHERE user_id = $1 AND telescope_id = $2`,
      [user.id, telescopeId]);
    if (nowOwned.length) throw new HttpError(409, 'already_owned', '이미 보유한 망원경입니다.');
    throw new HttpError(409, 'insufficient_balance',
      `제작 비용이 부족합니다. 크레딧 ${craftPrice.credits.toLocaleString()} + 데이터 조각 ${craftPrice.data_shards.toLocaleString()}가 필요합니다.`);
  }
  await sql(env, `UPDATE reward_grants SET applied_at = now() WHERE idempotency_key = $1`,
    [grantKey]).catch(() => {});
  return json({ ok: true, telescope: telescopeOut(def, true, false) }, 201);
}
async function handleTelescopeEquip(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const telescopeId = typeof body.telescope_id === 'string' ? body.telescope_id : '';
  if (!telescopeId || telescopeId.length > 80) {
    throw new HttpError(400, 'bad_request', 'telescope_id가 필요합니다.');
  }
  const owned = await sql(env,
    `SELECT 1 FROM user_telescopes WHERE user_id = $1 AND telescope_id = $2`, [user.id, telescopeId]);
  if (!owned.length) throw new HttpError(403, 'not_owned', '보유하지 않은 망원경은 장착할 수 없습니다.');
  await sqlBatch(env, [
    { query: `UPDATE user_telescopes SET equipped = false WHERE user_id = $1 AND equipped`,
      params: [user.id] },
    { query: `UPDATE user_telescopes SET equipped = true WHERE user_id = $1 AND telescope_id = $2`,
      params: [user.id, telescopeId] },
  ]);
  return json({ ok: true, equipped: await equippedTelescope(env, user.id) });
}

async function handleScan(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const regionId = body.region === undefined ? 'milkyway' : body.region;
  const region = typeof regionId === 'string' ? exploreRegion(regionId) : null;
  if (!region) {
    throw new HttpError(400, 'bad_region',
      'region은 solar·milkyway·galaxies·cosmic 중 하나여야 합니다.');
  }
  const sectorRaw = body.sector_id === undefined ? 1 : (typeof body.sector_id === 'number' ? strictInt(body.sector_id) : null);
  if (sectorRaw === null || sectorRaw < 1 || sectorRaw > region.sectorCount) {
    throw new HttpError(400, 'bad_sector',
      `sector_id는 ${region.name_ko} 영역의 1~${region.sectorCount} 정수여야 합니다.`);
  }
  const sector = sectorRaw;
  if (body.rescan !== undefined && typeof body.rescan !== 'boolean') {
    throw new HttpError(400, 'bad_rescan', 'rescan은 true 또는 false여야 합니다.');
  }
  // 영역·섹터 전환/재진입(일반 스캔)은 세션 재사용이라 넉넉하게,
  // 새 신호를 뽑는 명시적 재스캔도 정상 사용으로는 걸리지 않게 한다.
  // 잘못된 요청은 위 검증에서 걸러져 한도를 소모하지 않는다.
  rateLimit(body.rescan ? 'scan-rescan:' + user.id : 'scan:' + user.id,
    body.rescan ? 600 : 1800, 3600_000);
  const telescope = await equippedTelescope(env, user.id);
  const discoveryCount = async () => {
    const dc = await sql(env,
      `SELECT (SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1)
            + (SELECT count(DISTINCT ref_id)::int FROM ledger
               WHERE user_id = $1 AND reason = 'test_discover') AS n`, [user.id]);
    return dc[0]?.n ?? 0;
  };

  if (regionId === 'milkyway') {
    // 섹터 해금: 누적 발견 수 기준 (먼 우주로 계속 나아간다)
    const required = sectorUnlockRequirement(sector);
    if (required > 0 && (await discoveryCount()) < required) {
      throw new HttpError(403, 'sector_locked',
        `섹터 ${sector}는 누적 발견 ${required}회부터 해금됩니다.`);
    }
    if (sector > telescope.max_sector) {
      throw new HttpError(403, 'telescope_required',
        `섹터 ${sector}는 지금 망원경(${telescope.name_ko})으로 관측할 수 없습니다. 더 큰 망원경이 필요합니다. (관측 가능 섹터 ${telescope.max_sector}까지)`);
    }
  } else {
    // 영역 섹터 해금: 섹터 1은 영역 해금과 같고 깊어질수록 조건이 오른다.
    const discoveries = await discoveryCount();
    const req = regionSectorRequirement(regionId, sector);
    if (discoveries < req.discoveries || telescope.tier < req.tier) {
      throw new HttpError(403, sector <= 1 ? 'region_locked' : 'sector_locked',
        `${region.name_ko} 섹터 ${sector}는 누적 발견 ${req.discoveries}회와 T${req.tier} 이상 망원경이 필요합니다. (현재 발견 ${discoveries}회 · T${telescope.tier})`);
    }
  }
  const equip = equipmentBonuses(await equippedParts(env, user.id));
  const gradeBias = telescope.grade_bias + equip.grade_bias_bonus;
  const basePlan = sectorSignalPlan(sector);
  const signalCount = regionId === 'milkyway'
    ? Math.min(14, telescopeSignalCount(basePlan, telescope) + equip.signal_bonus)
    : Math.min(14, regionSectorPlan(regionId, sector).signalCount
      + (telescope.signal_bonus || 0) + equip.signal_bonus);
  // 클라이언트 sectorNavHTML 미러: 섹터 4+는 실측 0·전부 이론, 그 아래는
  // 기본 실측 수에 망원경 보너스를 더한 만큼 실측으로 채운다.
  const observedCount = sector >= 4 ? 0
    : Math.min(signalCount, basePlan.observedCount + telescope.signal_bonus);
  const plan = {
    signalCount,
    observedCount,
    theoreticalCount: signalCount - observedCount,
  };
  // 스캔 세션 키: 은하수는 섹터 번호, 다른 영역은 영역 센티넬×100+섹터로
  // 영역 안 섹터마다 세션을 분리한다 (섹터를 바꾸면 새 신호를 받는다).
  const sessionSector = regionId === 'milkyway' ? sector : region.sector * 100 + sector;
  const signalOut = (rows, coords, failCounts = {}) => rows.map((r, i) => {
    const raw = parseJsonObject(r.raw_json);
    return {
      index: i, chart_x: coords[i].chart_x, chart_y: coords[i].chart_y,
      ra: num(r.ra), dec: num(r.dec),
      region: raw.region || regionId,
      type_ko: raw.type_ko || null, type_en: raw.type_en || null,
      distance_band: distanceBand(num(r.distance_ly), telescope.clue_level,
        raw.region || regionId),
      temp_band: tempBand(num(r.eq_temp_k), telescope.clue_level),
      discovery_method: r.discovery_method,
      signal_grade: signalGrade(r.rarity_score),
      success_rate: captureSuccessRate(signalGrade(r.rarity_score), telescope.tier,
        int(failCounts[String(i)]) || 0, equip.success_bonus,
        weeklyEvent().id === 'capture_boost' ? 0.05 : 0),
    };
  });
  const countsOut = rows => ({
    observed: rows.filter(r => r.origin !== 'theoretical').length,
    theoretical: rows.filter(r => r.origin === 'theoretical').length,
  });
  // 스캔 세션 고정: 만료 전 재스캔은 같은 신호를 돌려준다.
  // 고등급이 나올 때까지 무한 리롤해 희소성을 무너뜨리는 것을 막는다.
  // 명시적 재스캔(body.rescan=true)만 새 신호를 뽑는다.
  if (!body.rescan) {
    const prev = await sql(env,
      `SELECT id, signal_body_ids, expires_at, fail_counts FROM scan_sessions
       WHERE user_id = $1 AND sector_id = $2 AND expires_at > now()
         AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`, [user.id, sessionSector]);
    if (prev.length && Array.isArray(prev[0].signal_body_ids) && prev[0].signal_body_ids.length) {
      const ids = prev[0].signal_body_ids;
      const bodies = await sql(env,
        `SELECT id, distance_ly, eq_temp_k, discovery_method, origin, rarity_score, ra, dec, raw_json
         FROM celestial_bodies WHERE id = ANY($1::uuid[])`, [`{${ids.join(',')}}`]);
      const byId = new Map(bodies.map(b => [b.id, b]));
      const rows = ids.map(id => byId.get(id)).filter(Boolean);
      const mineRows = rows.length ? await sql(env,
        `SELECT 1 FROM discoveries
          WHERE discoverer_id = $1 AND body_id = ANY($2::uuid[])
          UNION ALL
          SELECT 1 FROM ledger
          WHERE user_id = $1 AND reason = 'test_discover'
            AND ref_id = ANY($3::text[]) LIMIT 1`,
        [user.id, `{${ids.join(',')}}`, `{${ids.join(',')}}`]).catch(() => []) : [];
      if (rows.length && !mineRows.length) {
        const failCounts = parseJsonObject(prev[0].fail_counts);
        const coords = skyChartCoords(rows, prev[0].id);
        return json({
          scan_id: prev[0].id, sector_id: sector, region: regionId,
          expires_at: prev[0].expires_at, reused: true,
          counts: countsOut(rows),
          chart_range_deg: CHART_RANGE_DEG, chart_min_sep_deg: CHART_MIN_SEP_DEG,
          telescope, energy: await currentEnergy(env, user.id),
          signals: signalOut(rows, coords, failCounts),
        });
      }
    }
  }
  const testWorld = isTestUser(user);
  let rows = [];
  if (regionId !== 'milkyway') {
    // 영역 신호: 섹터 거리 구간의 알려진 천체 우선, 부족하면 같은 구간의
    // 이론상 천체로 채운다.
    rows = await materializeKnown(env, regionId, signalCount, gradeBias, testWorld, sector, user.id);
    if (rows.length < signalCount) {
      rows = rows.concat(await materializeRegionTheoretical(
        env, regionId, signalCount - rows.length, gradeBias, testWorld, sector));
    }
  } else {
    // 실측 신호: 미발견 우선, 부족하면 탐사권 미확보로 채운다 (경주 합류).
    // 그래도 부족하면 이론 신호로 채워 스캔이 절대 마르지 않게 한다.
    if (plan.observedCount > 0) {
      // 후보 풀을 넉넉히 가져와 신호 등급 목표 가중치로 뽑는다.
      // 고등급은 희소하게, 망원경 등급이 높을수록 확률이 오른다 (signalGradeWeights).
      const poolLimit = Math.max(80, plan.observedCount * 16);
      const pool = await sql(env,
        `SELECT b.id, b.distance_ly, b.eq_temp_k, b.discovery_method, b.origin, b.rarity_score, b.ra, b.dec, b.raw_json
         FROM celestial_bodies b
         WHERE b.sector_id = $1 AND b.status = 'released' AND b.origin = 'observed'
           AND b.world_is_test = false
           AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM discoveries d WHERE d.body_id = b.id))
           AND NOT EXISTS (SELECT 1 FROM discoveries d2
                           WHERE d2.body_id = b.id AND d2.discoverer_id = $4)
           AND NOT EXISTS (SELECT 1 FROM ledger l
                           WHERE l.user_id = $4 AND l.reason = 'test_discover'
                             AND l.ref_id = b.id::text)
         ORDER BY random() LIMIT $2`, [sector, poolLimit, testWorld, user.id]);
      rows = pickSignalsByGrade(pool, plan.observedCount, gradeBias, sector, Math.random,
        weeklyEvent().id === 'signal_surge' ? 1.8 : 1);
      if (rows.length < plan.observedCount) {
        const extraPool = await sql(env,
          `SELECT b.id, b.distance_ly, b.eq_temp_k, b.discovery_method, b.origin, b.rarity_score, b.ra, b.dec, b.raw_json
           FROM celestial_bodies b JOIN claims c ON c.body_id = b.id
           WHERE b.sector_id = $1 AND b.status = 'released' AND b.origin = 'observed'
             AND b.world_is_test = false
             AND ($3::boolean OR c.owner_id IS NULL)
             AND NOT EXISTS (SELECT 1 FROM discoveries d2
                             WHERE d2.body_id = b.id AND d2.discoverer_id = $4)
             AND NOT EXISTS (SELECT 1 FROM ledger l
                             WHERE l.user_id = $4 AND l.reason = 'test_discover'
                               AND l.ref_id = b.id::text)
           ORDER BY random() LIMIT $2`, [sector, poolLimit, testWorld, user.id]);
        const seen = new Set(rows.map(r => r.id));
        const extra = pickSignalsByGrade(
          extraPool.filter(r => !seen.has(r.id)),
          plan.observedCount - rows.length, gradeBias, sector, Math.random,
          weeklyEvent().id === 'signal_surge' ? 1.8 : 1);
        rows = rows.concat(extra);
      }
    }
    // 은하수 유명 천체(항성·성운·성단·궁수자리 A*)를 이론 신호 자리에 섞는다.
    // 섹터 1~3에서만: 먼 섹터(4+)는 기존대로 이론 천체만 나온다.
    const knownNeeded = sector <= 3 ? plan.signalCount - rows.length : 0;
    if (knownNeeded > 0) {
      rows = rows.concat(await materializeKnown(
        env, 'milkyway', knownNeeded, gradeBias, testWorld, null, user.id));
    }
    const theoreticalNeeded = plan.signalCount - rows.length;
    if (theoreticalNeeded > 0) {
      rows = rows.concat(await materializeTheoretical(
        env, sector, theoreticalNeeded, gradeBias, testWorld));
    }
  }
  // 실측/이론이 섞여 보이도록 셔플 (신호 단계에서는 출처를 숨긴다)
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  // 오래된 미발견 이론 천체 정리 (DB 무한 증가 방지, 발견/소유/항행 기록은 보존)
  sql(env,
    `DELETE FROM celestial_bodies b
     WHERE b.id IN (SELECT id FROM celestial_bodies
                    WHERE origin = 'theoretical'
                      AND world_is_test = ${testWorld ? 'true' : 'false'}
                      AND created_at < now() - interval '30 days'
                    LIMIT 500)
       AND NOT EXISTS (SELECT 1 FROM discoveries d WHERE d.body_id = b.id)
       AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.body_id = b.id)
       AND NOT EXISTS (SELECT 1 FROM missions m WHERE m.body_id = b.id)`).catch(() => {});

  const session = await sql(env,
    `INSERT INTO scan_sessions (user_id, sector_id, signal_body_ids)
     VALUES ($1,$2,$3::uuid[]) RETURNING id, expires_at`,
    [user.id, sessionSector, `{${rows.map(r => r.id).join(',')}}`]);

  // 차트 배치는 실제 하늘 위치(RA/DEC)를 따른다. 이름은 숨기되 좌표는
  // 관측 단서로 공개한다. 이론 천체는 생성된 ra/dec를 그대로 쓴다.
  const coords = skyChartCoords(rows, session[0].id);
  return json({
    scan_id: session[0].id,
    sector_id: sector,
    region: regionId,
    counts: countsOut(rows),
    expires_at: session[0].expires_at,
    chart_range_deg: CHART_RANGE_DEG,
    chart_min_sep_deg: CHART_MIN_SEP_DEG,
    telescope,
    energy: await currentEnergy(env, user.id),
    signals: signalOut(rows, coords),
  }, 201);
}

function titleOut(titleId) {
  const d = titleId ? achievementDef(titleId) : null;
  return d ? { id: d.id, title_ko: d.title_ko, title_en: d.title_en } : null;
}
async function planetDetail(env, bodyId, viewerId, viewerIsTest = false) {
  const rows = await sql(env,
    `SELECT b.*, d.discoverer_id, d.discovered_at, d.window_ends_at,
            dp.name AS discoverer_name,
            c.owner_id, c.claimed_at, c.status AS claim_status, c.nickname,
            c.outpost_level, c.outpost_theme, c.outpost_collected_at,
            op.name AS owner_name, fp.name AS first_arrival_name,
            dp.title_id AS discoverer_title_id, op.title_id AS owner_title_id
     FROM celestial_bodies b
     LEFT JOIN discoveries d ON d.body_id = b.id
     LEFT JOIN profiles dp ON dp.id = d.discoverer_id
     LEFT JOIN claims c ON c.body_id = b.id
     LEFT JOIN profiles op ON op.id = c.owner_id
     LEFT JOIN profiles fp ON fp.id = c.first_arrival_id
     WHERE b.id = $1`, [bodyId]);
  if (!rows.length) return null;
  const r = rows[0];
  // 세계 분리: 테스트 세계 천체는 실계정에게 없고, 테스트 계정에게는
  // 실계정 세계의 발견·소유·항행 기록이 보이지 않는다.
  if (r.world_is_test && !viewerIsTest) return null;
  if (viewerIsTest && !r.world_is_test) {
    r.discoverer_id = null; r.discoverer_name = null; r.discovered_at = null;
    r.window_ends_at = null; r.owner_id = null; r.owner_name = null;
    r.claimed_at = null; r.claim_status = null; r.nickname = null;
    r.first_arrival_name = null; r.outpost_level = 0;
    r.discoverer_title_id = null; r.owner_title_id = null;
    // 테스트 세계에서 포착한 행성은 테스트 세계 발견으로 표시한다
    const mine = await sql(env,
      `SELECT l.user_id AS discoverer_id, l.created_at AS discovered_at,
              p.name AS captain_name,
              (SELECT payload->>'nickname' FROM reward_grants
                WHERE idempotency_key = 'test-nickname:' || l.user_id::text || ':' || $1::uuid::text)
                AS nickname
       FROM ledger l JOIN profiles p ON p.id = l.user_id
       WHERE l.reason = 'test_discover' AND l.ref_id = $1::uuid::text
         AND ${isTestEmailSql('p.email')}
       ORDER BY l.created_at ASC LIMIT 1`, [bodyId]).catch(() => []);
    if (mine.length) {
      r.discoverer_id = mine[0].discoverer_id;
      r.discoverer_name = mine[0].captain_name;
      r.discovered_at = mine[0].discovered_at;
      r.window_ends_at = new Date(
        new Date(mine[0].discovered_at).getTime()
        + windowHours(r.rarity_tier) * 3600_000).toISOString();
      r.claim_status = 'discovered_unclaimed';
      r.nickname = mine[0].nickname || null;
    }
    if (viewerId) {
      const launches = await sql(env,
        `SELECT payload FROM reward_grants
          WHERE user_id = $2 AND source = 'test_launch'
            AND payload->>'body_id' = $1::uuid::text
          ORDER BY created_at ASC`, [bodyId, viewerId]).catch(() => []);
      const arrived = launches.map(x => parseJsonObject(x.payload))
        .find(pl => pl.eta_at && new Date(pl.eta_at) <= new Date());
      if (arrived) {
        r.owner_id = viewerId;
        r.claim_status = 'claimed';
        r.claimed_at = arrived.eta_at;
        r.first_arrival_name = mine[0]?.captain_name || null;
        const stRows = await sql(env,
          `SELECT payload FROM reward_grants
            WHERE idempotency_key = 'test-outpost:' || $2::uuid::text || ':' || $1::uuid::text`,
          [bodyId, viewerId]).catch(() => []);
        const st = parseJsonObject(stRows[0]?.payload);
        r.outpost_level = int(st.level) ?? 0;
        r.outpost_theme = st.theme || 'aurora';
        r.outpost_collected_at = st.collected_at || null;
      }
    }
  }
  const [enroute, chronicle] = await sqlBatch(env, [
    { query: `SELECT m.id, m.user_id, p.name AS captain_name, m.launched_at, m.eta_at,
                     ur.tier AS rocket_tier, ur.variant_id AS rocket_variant_id
              FROM missions m JOIN profiles p ON p.id = m.user_id
              LEFT JOIN user_rockets ur ON ur.id = m.user_rocket_id
              WHERE m.body_id = $1 AND m.status = 'enroute'
                AND ${sameWorldSql('p.email', viewerIsTest)}
              ORDER BY m.eta_at ASC LIMIT 5`, params: [bodyId] },
    // 연대기: 발견·발사·도착·별칭 변경·탐사권 거래가 mission_events에 쌓인다.
    // 별칭 이력이 잘리지 않도록 넉넉히 가져온다.
    { query: `SELECT e.event_type, e.created_at, p.name AS captain_name, e.payload
              FROM mission_events e LEFT JOIN profiles p ON p.id = e.user_id
              WHERE e.body_id = $1
                AND p.id IS NOT NULL AND ${sameWorldSql('p.email', viewerIsTest)}
              ORDER BY e.created_at ASC, e.id ASC LIMIT 200`, params: [bodyId] },
  ]);
  const enrouteCount = await sql(env,
    `SELECT count(*)::int AS n FROM missions m JOIN profiles p ON p.id = m.user_id
     WHERE m.body_id = $1 AND m.status = 'enroute'
       AND ${sameWorldSql('p.email', viewerIsTest)}`, [bodyId]);
  let testEnroute = [];
  if (viewerIsTest) {
    const tg = await sql(env,
      `SELECT g.payload, p.name AS captain_name, g.user_id
         FROM reward_grants g JOIN profiles p ON p.id = g.user_id
        WHERE g.source = 'test_launch' AND g.payload->>'body_id' = $1::uuid::text
          AND (g.payload->>'eta_at')::timestamptz > now()
          AND ${isTestEmailSql('p.email')}
        ORDER BY (g.payload->>'eta_at')::timestamptz ASC LIMIT 5`, [bodyId]).catch(() => []);
    testEnroute = tg.map(x => { const pl = parseJsonObject(x.payload); return {
      mission_id: pl.mission_id, captain_name: x.captain_name,
      launched_at: pl.launched_at, eta_at: pl.eta_at,
      is_mine: x.user_id === viewerId, rocket_tier: pl.rocket_tier ?? null,
      rocket_variant_id: pl.rocket_variant_id ?? null }; });
  }
  const chronicleOut = chronicle.map(e => ({
    event_type: e.event_type, created_at: e.created_at,
    captain_name: e.captain_name,
    payload: parseJsonObject(e.payload),
  }));
  return {
    planet: planetOut(r),
    discovery: r.discoverer_id ? {
      discoverer_id: r.discoverer_id,
      discoverer_name: r.discoverer_name,
      discovered_at: r.discovered_at,
      window_ends_at: r.window_ends_at,
      is_discoverer: viewerId === r.discoverer_id,
      discoverer_title: titleOut(r.discoverer_title_id),
    } : null,
    claim: {
      status: r.claim_status || 'undiscovered',
      owner_id: r.owner_id, owner_name: r.owner_name,
      claimed_at: r.claimed_at, first_arrival_name: r.first_arrival_name,
      nickname: r.nickname, nickname_by: r.nickname ? r.discoverer_name : null,
      is_owner: !!viewerId && viewerId === r.owner_id,
      outpost: r.owner_id ? outpostOut(r, Date.now(), await collectibleBonusFor(env, r.owner_id),
        viewerIsTest && r.owner_id === viewerId
          ? { outpostCount: await testOutpostCount(env, viewerId),
              signalGrade: signalGrade(r.rarity_score) }
          : await outpostCtx(env, r.owner_id, r.rarity_score)) : null,
      owner_title: titleOut(r.owner_title_id),
    },
    enroute: [...testEnroute, ...enroute.map(m => ({
      mission_id: m.id, captain_name: m.captain_name,
      launched_at: m.launched_at, eta_at: m.eta_at, is_mine: m.user_id === viewerId,
      rocket_tier: m.rocket_tier != null ? int(m.rocket_tier) : null,
      rocket_variant_id: m.rocket_variant_id ?? null,
    }))],
    enroute_count: enrouteCount[0].n + testEnroute.length,
    chronicle: chronicleOut,
    // 별칭 변경 이력만 따로 뽑아 프론트가 바로 표시할 수 있게 한다
    nickname_history: chronicleOut
      .filter(e => e.event_type === 'nickname')
      .map(e => ({
        nickname: e.payload?.nickname ?? null,
        previous: e.payload?.previous ?? null,
        captain_name: e.captain_name,
        created_at: e.created_at,
      })),
  };
}


export const ENERGY_MAX = 12;
export const ENERGY_REGEN_MS = 30 * 60_000; // 30분마다 1
export function captureSuccessRate(grade, telescopeTier = 1, failCount = 0, equipBonus = 0, eventBonus = 0) {
  // 신호 등급 1=95% → 10=35% → 12=약 22%, 망원경 등급당 +4%, 실패 누적당 +12% (신호 분석 진전)
  // 장착 부품(렌즈/필터/마운트) 보너스는 최대 +8%p (equipmentBonuses)
  const base = 0.95 - (Math.min(12, Math.max(1, grade)) - 1) * (0.60 / 9);
  const rate = base + (Math.min(6, Math.max(1, telescopeTier)) - 1) * 0.04 + failCount * 0.12
    + Math.min(0.08, Math.max(0, equipBonus || 0)) + Math.max(0, eventBonus || 0);
  return Math.min(0.98, Math.max(0.10, rate));
}
export function regeneratedEnergy(energy, updatedAtMs, nowMs) {
  const base = Math.min(ENERGY_MAX, Math.max(0, Math.trunc(Number(energy)) || 0));
  if (!Number.isFinite(updatedAtMs) || !Number.isFinite(nowMs)) return base;
  const gained = Math.floor((nowMs - updatedAtMs) / ENERGY_REGEN_MS);
  return Math.min(ENERGY_MAX, base + Math.max(0, gained));
}
async function currentEnergy(env, userId) {
  await sql(env, `INSERT INTO user_energy (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
  const rows = await sql(env,
    `SELECT energy, updated_at FROM user_energy WHERE user_id = $1`, [userId]);
  const r = rows[0] || { energy: ENERGY_MAX, updated_at: new Date().toISOString() };
  const now = Date.now();
  const updatedMs = new Date(r.updated_at).getTime();
  const regen = regeneratedEnergy(int(r.energy), updatedMs, now);
  const elapsed = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : 0;
  const nextInSec = regen >= ENERGY_MAX ? null
    : Math.max(0, Math.ceil((ENERGY_REGEN_MS - (elapsed % ENERGY_REGEN_MS)) / 1000));
  return { energy: regen, energy_max: ENERGY_MAX, next_energy_in_sec: nextInSec };
}
async function handleDiscover(request, env) {
  const user = await requireUser(request, env);
  rateLimit('discover:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  const scanId = typeof body.scan_id === 'string' ? body.scan_id : '';
  const index = body.signal_index;
  if (!UUID_RE.test(scanId) || !Number.isInteger(index) || index < 0 || index > 13) {
    throw new HttpError(400, 'bad_request', 'scan_id와 signal_index가 필요합니다.');
  }
  const attemptKey = body.attempt_key;
  if (!validIdempotencyKey(attemptKey)) {
    throw new HttpError(400, 'bad_request', 'attempt_key가 필요합니다.');
  }
  const sessions = await sql(env,
    `SELECT id, signal_body_ids, expires_at, consumed_at, fail_counts FROM scan_sessions
     WHERE id = $1 AND user_id = $2`, [scanId, user.id]);
  const session = sessions[0];
  if (!session) throw new HttpError(404, 'scan_not_found', '스캔 세션을 찾을 수 없습니다.');
  const bodyIds = Array.isArray(session.signal_body_ids)
    ? session.signal_body_ids
    : String(session.signal_body_ids).replace(/[{}]/g, '').split(',').filter(Boolean);
  const bodyId = bodyIds[index];
  if (!bodyId) throw new HttpError(400, 'bad_signal', '신호 인덱스가 올바르지 않습니다.');

  // 시도 키는 (스캔, 신호)에 묶인다. 성공한 키를 다른 신호에 재사용해
  // 에너지 없이 확정 포착하는 구멍을 막는다.
  const prevAttempt = await sql(env,
    `SELECT success, rate, energy_after, scan_id, signal_index
     FROM capture_attempts WHERE attempt_key = $1 AND user_id = $2`,
    [attemptKey, user.id]);
  if (prevAttempt.length
      && (prevAttempt[0].scan_id !== scanId
          || int(prevAttempt[0].signal_index) !== index)) {
    throw new HttpError(409, 'attempt_key_reused',
      '이미 다른 신호에 사용된 포착 시도입니다. 다시 시도해 주세요.');
  }
  if (!prevAttempt.length) {
    if (new Date(session.expires_at) < new Date()) {
      throw new HttpError(410, 'scan_expired', '신호가 사라졌습니다. 다시 스캔하세요.');
    }
    if (session.consumed_at) {
      throw new HttpError(409, 'scan_consumed',
        '이 스캔에서는 이미 신호를 포착했습니다. 다시 스캔해 주세요.');
    }
  }

  const bodies = await sql(env,
    `SELECT b.id, b.rarity_tier, b.rarity_score, b.discovery_method, b.world_is_test,
            d.discoverer_id AS existing_discoverer
     FROM celestial_bodies b LEFT JOIN discoveries d ON d.body_id = b.id
     WHERE b.id = $1`, [bodyId]);
  if (!bodies.length || (bodies[0].world_is_test && !isTestUser(user))) {
    throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  }
  const planet = bodies[0];
  if (!prevAttempt.length) {
    // 자기 발견 천체 재포착 방지 (낡은 스캔 세션 등): 에너지·티켓을
    // 쓰기 전에 막는다. 성공한 시도의 멱등 재전송은 위 prevAttempt로 통과.
    let alreadyMine = planet.existing_discoverer === user.id;
    if (!alreadyMine && isTestUser(user)) {
      const mine = await sql(env,
        `SELECT 1 FROM ledger WHERE user_id = $1 AND reason = 'test_discover'
           AND ref_id = $2 LIMIT 1`, [user.id, bodyId]).catch(() => []);
      alreadyMine = mine.length > 0;
    }
    if (alreadyMine) {
      throw new HttpError(409, 'already_discovered',
        '이미 발견한 천체입니다. 다시 스캔해 새 신호를 찾아 주세요.');
    }
  }

  const telescope = await equippedTelescope(env, user.id);
  const equip = equipmentBonuses(await equippedParts(env, user.id));
  const grade = signalGrade(planet.rarity_score);
  const failCounts = parseJsonObject(session.fail_counts);
  const failCount = int(failCounts[String(index)]) || 0;
  const rate = captureSuccessRate(grade, telescope.tier, failCount, equip.success_bonus,
    weeklyEvent().id === 'capture_boost' ? 0.05 : 0);
  if (prevAttempt.length && !prevAttempt[0].success) {
    return json({ success: false, duplicate: true, success_rate: num(prevAttempt[0].rate),
      next_success_rate: rate,
      signal_grade: grade, energy: await currentEnergy(env, user.id),
      message: '신호 분석에 실패했습니다. 신호가 약해졌지만, 분석이 쌓여 다음 시도 성공률이 오릅니다.' });
  }
  if (!prevAttempt.length) {
    const roll = env.CAPTURE_FORCE_SUCCESS === '1' ? 0 : Math.random();
    const success = roll < rate;
    const ticketCost = success && !planet.existing_discoverer ? rareTicketCost(grade, 'discover') : 0;
    await sql(env, `INSERT INTO user_energy (user_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      [user.id]);
    await sql(env, `INSERT INTO event_state (user_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      [user.id]).catch(() => {});
    // 에너지 차감(재생 반영, 분 단위 진행 보존)과 시도 기록을 한 문장으로:
    // 동시 시도가 같은 에너지를 두 번 쓰거나, 기록만 남고 차감이 빠지는 일이 없다.
    let attemptRows;
    try {
      attemptRows = await sql(env,
        `WITH scanclaim AS (
           UPDATE scan_sessions SET consumed_at = now()
           WHERE id = $3 AND consumed_at IS NULL AND $5::boolean
           RETURNING id
         ), upd AS (
           UPDATE user_energy SET
             energy = LEAST(${ENERGY_MAX}, energy
                        + GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 1800)::int)) - 1,
             updated_at = updated_at
                    + (GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 1800)::int)
                       * interval '30 minutes')
           WHERE user_id = $2
             AND (NOT $5::boolean OR EXISTS (SELECT 1 FROM scanclaim))
             AND LEAST(${ENERGY_MAX}, energy
                   + GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 1800)::int)) >= 1
           RETURNING energy
         ), ticket AS (
           UPDATE event_state SET tickets = tickets - $7, updated_at = now()
           WHERE user_id = $2 AND tickets >= $7 AND EXISTS (SELECT 1 FROM upd)
           RETURNING tickets
         ), ins AS (
           INSERT INTO capture_attempts
             (attempt_key, user_id, scan_id, signal_index, success, rate, energy_after)
           SELECT $1, $2, $3, $4, $5, $6, (SELECT energy FROM upd) FROM ticket
           ON CONFLICT (attempt_key) DO NOTHING
           RETURNING attempt_key
         ), led AS (
           INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
           SELECT $2, 'event_ticket', -($7::bigint), 'rare_discover', $1
           WHERE EXISTS (SELECT 1 FROM ins) AND $7 > 0
           RETURNING id
         )
         SELECT (SELECT energy FROM upd) AS energy_after,
                CASE WHEN (SELECT attempt_key FROM ins) IS NULL
                     THEN fl_fail('attempt_failed') ELSE 1 END AS ok`,
        [attemptKey, user.id, scanId, index, success, rate, ticketCost]);
    } catch (e) {
      if (e.pgCode !== '22P02') throw e;
      if (ticketCost > 0) {
        const tk = await sql(env,
          `SELECT tickets FROM event_state WHERE user_id = $1`, [user.id]).catch(() => []);
        if ((int(tk[0]?.tickets) ?? 0) < ticketCost) {
          throw new HttpError(409, 'no_tickets',
            `G${grade} 희귀 신호 발견에는 탐사 티켓 ${ticketCost}장이 필요합니다. 발견·도착·출석으로 얻을 수 있습니다.`);
        }
      }
      const cur = await currentEnergy(env, user.id);
      if (cur.energy < 1) {
        throw new HttpError(409, 'no_energy',
          `관측 에너지가 부족합니다. 에너지는 30분마다 1씩 재생됩니다. (다음 재생까지 약 ${Math.ceil((cur.next_energy_in_sec || 0) / 60)}분)`);
      }
      throw new HttpError(409, 'attempt_conflict', '이미 처리된 포착 시도입니다. 다시 시도해 주세요.');
    }
    void attemptRows;
    if (!success) {
      const bumped = await sql(env,
        `UPDATE scan_sessions
         SET fail_counts = jsonb_set(fail_counts, ARRAY[$2],
               to_jsonb(COALESCE((fail_counts ->> $2)::int, 0) + 1))
         WHERE id = $1 RETURNING fail_counts`,
        [scanId, String(index)]).catch(() => []);
      const newFail = int(parseJsonObject(bumped[0]?.fail_counts)[String(index)])
        ?? (failCount + 1);
      return json({ success: false, success_rate: rate,
        next_success_rate: captureSuccessRate(grade, telescope.tier, newFail, equip.success_bonus,
          weeklyEvent().id === 'capture_boost' ? 0.05 : 0),
        signal_grade: grade, energy: await currentEnergy(env, user.id),
        message: '신호 분석에 실패했습니다. 에너지를 소모했지만 분석이 쌓여 다음 시도 성공률이 오릅니다.' });
    }
  }
  if (isTestUser(user)) {
    /* 테스트 세션 전용 발견: 세션 안에서는 발견·별명·보상이 실제로
       동작하고, 실계정 세계 기록에는 남지 않는다. */
    await sql(env,
      `INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1, 'credits', 0, 'test_discover', $2
       WHERE NOT EXISTS (SELECT 1 FROM ledger
                         WHERE user_id = $1 AND reason = 'test_discover' AND ref_id = $2)`,
      [user.id, bodyId]);
    const festival = weeklyEvent().id === 'discovery_festival' ? 1.5 : 1;
    const reward = {
      credits: Math.round(discoveryCreditReward(grade) * festival),
      data_shards: Math.round(discoveryShardReward(grade)
        * (1 + equip.shard_bonus_pct / 100) * festival),
    };
    await applyGrant(env, {
      userId: user.id, source: 'discovery',
      payload: { credits: reward.credits, data_shards: reward.data_shards,
        propellant: 0, items: {} },
      key: `discover:${bodyId}:${user.id}`,
    });
    const tg = await grantEventTickets(env, {
      userId: user.id, amount: 1, source: 'discovery',
      key: `event-ticket:discover:${bodyId}:${user.id}`,
    });
    const detail = await planetDetail(env, bodyId, user.id, isTestUser(user));
    const ticketRows = await sql(env,
      `SELECT tickets FROM event_state WHERE user_id = $1`, [user.id]).catch(() => []);
    const spentRows = prevAttempt.length ? [] : await sql(env,
      `SELECT COALESCE(-SUM(delta),0)::bigint AS spent FROM ledger
       WHERE user_id = $1 AND reason = 'rare_discover' AND ref_id = $2`,
      [user.id, attemptKey]).catch(() => []);
    return json({ ...detail, success: true, success_rate: rate, signal_grade: grade,
      energy: await currentEnergy(env, user.id), is_first_discoverer: true,
      test_mode: true,
      tickets_spent: int(spentRows[0]?.spent) ?? 0,
      tickets_granted: tg?.granted ?? 0,
      tickets_remaining: int(ticketRows[0]?.tickets) ?? null, reward,
      message: '테스트 세션 안에서만 표시되며 실계정 세계의 발견 기록에는 남지 않습니다. 로그아웃하거나 1시간 비활성 시 삭제됩니다.' });
  }
  const windowEnd = new Date(Date.now() + windowHours(planet.rarity_tier) * 3600_000).toISOString();

  const inserted = await sql(env,
    `INSERT INTO discoveries (body_id, discoverer_id, method, window_ends_at, signal_trace)
     VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (body_id) DO NOTHING RETURNING body_id`,
    [bodyId, user.id, planet.discovery_method, windowEnd,
     JSON.stringify({ scan_id: scanId, signal_index: index })]);
  const existingDiscovery = inserted.length ? null : await sql(env,
    `SELECT discoverer_id, window_ends_at FROM discoveries WHERE body_id = $1`, [bodyId]);
  const isDiscoverer = inserted.length > 0
    || existingDiscovery?.[0]?.discoverer_id === user.id;
  const effectiveWindowEnd = inserted.length
    ? windowEnd : (existingDiscovery?.[0]?.window_ends_at || windowEnd);
  const festival = weeklyEvent().id === 'discovery_festival' ? 1.5 : 1;
  const discoveryReward = isDiscoverer ? {
    credits: Math.round(discoveryCreditReward(grade) * festival),
    data_shards: Math.round(discoveryShardReward(grade) * (1 + equip.shard_bonus_pct / 100) * festival),
  } : null;
  // 발견 기록 이후 중단됐어도 재시도에서 claims/보상/티켓을 멱등키로 복구한다.
  await sqlBatch(env, [
    { query: `INSERT INTO claims (body_id, status)
              SELECT $1, 'discovered_unclaimed'
              WHERE EXISTS (SELECT 1 FROM discoveries WHERE body_id = $1)
              ON CONFLICT (body_id) DO NOTHING`, params: [bodyId] },
    ...(isDiscoverer ? [{
      query: `INSERT INTO mission_events (body_id, user_id, event_type, payload)
              SELECT $1,$2,'discovered',$3::jsonb
              WHERE NOT EXISTS (SELECT 1 FROM mission_events
                                WHERE body_id = $1 AND event_type = 'discovered')`,
      params: [bodyId, user.id, JSON.stringify({ window_ends_at: effectiveWindowEnd })],
    }] : []),
    { query: `UPDATE scan_sessions SET consumed_at = COALESCE(consumed_at, now())
              WHERE id = $1`, params: [scanId] },
  ]);
  let ticketsGranted = 0;
  if (!isDiscoverer && !isTestUser(user)) {
    const refund = rareTicketCost(grade, 'discover');
    if (refund > 0) {
      // 실제로 티켓을 낸 시도만 환불한다. 원장 기록이 근거라, 환불이
      // 실패해도 같은 시도 재시도에서 멱등키로 다시 지급할 수 있다.
      const charged = await sql(env,
        `SELECT 1 FROM ledger WHERE user_id = $1 AND reason = 'rare_discover'
           AND ref_id = $2 LIMIT 1`, [user.id, attemptKey]);
      if (charged.length) {
        await grantEventTickets(env, {
          userId: user.id, amount: refund, source: 'discover_refund',
          key: `event-ticket:discover-refund:${attemptKey}`,
        });
      }
    }
  }
  if (isDiscoverer) {
    await applyGrant(env, {
      userId: user.id, source: 'discovery',
      payload: { credits: discoveryReward.credits, data_shards: discoveryReward.data_shards, propellant: 0, items: {} },
      key: `discover:${bodyId}:${user.id}`,
    });
    const tg = await grantEventTickets(env, {
      userId: user.id, amount: 1, source: 'discovery',
      key: `event-ticket:discover:${bodyId}:${user.id}`,
    });
    ticketsGranted = tg?.granted ?? 0;
  }
  await settleBody(env, bodyId);
  const detail = await planetDetail(env, bodyId, user.id, isTestUser(user));
  const ticketRows = await sql(env,
    `SELECT tickets FROM event_state WHERE user_id = $1`, [user.id]).catch(() => []);
  const spentRows = prevAttempt.length ? [] : await sql(env,
    `SELECT COALESCE(-SUM(delta),0)::bigint AS spent FROM ledger
     WHERE user_id = $1 AND reason = 'rare_discover' AND ref_id = $2`,
    [user.id, attemptKey]).catch(() => []);
  const refunded = !isDiscoverer && !prevAttempt.length
    ? rareTicketCost(grade, 'discover') : 0;
  return json({ ...detail, success: true, success_rate: rate, signal_grade: grade,
    energy: await currentEnergy(env, user.id), is_first_discoverer: isDiscoverer,
    tickets_spent: Math.max(0, (int(spentRows[0]?.spent) ?? 0)
      - (refunded && (int(spentRows[0]?.spent) ?? 0) > 0 ? refunded : 0)),
    tickets_granted: ticketsGranted,
    tickets_remaining: int(ticketRows[0]?.tickets) ?? null,
    reward: discoveryReward });
}

// ───────────────────────── 로켓 / 발사 / 미션 ─────────────────────────

function rocketStatsOut(r) {
  const launches = int(r.launches) ?? 0;
  const wins = int(r.wins) ?? 0;
  const finished = wins + (int(r.losses) ?? 0);
  return {
    launches, wins, losses: int(r.losses) ?? 0,
    win_rate: finished ? Math.round((wins / finished) * 1000) / 10 : null,
    total_distance_ly: Math.round((num(r.total_distance_ly) ?? 0) * 10) / 10,
  };
}

function rocketOut(r) {
  return {
    id: r.id, tier: int(r.tier), status: r.status,
    cooldown_until: r.cooldown_until, durability: int(r.durability),
    enhance_level: int(r.enhance_level) ?? 0,
    // 변형이 있으면 변형 이름이 로켓 이름, 등급명은 tier_name_*로 병기
    name_ko: r.variant_name_ko ?? r.name_ko, name_en: r.variant_name_en ?? r.name_en,
    tier_name_ko: r.name_ko, tier_name_en: r.name_en,
    variant_id: r.variant_id ?? null,
    variant_rarity: r.variant_rarity ?? null,
    maker_ko: r.maker_ko ?? null, maker_en: r.maker_en ?? null,
    hue_rotate: int(r.hue_rotate) ?? 0,
    propellant_factor: num(r.propellant_factor) ?? 1,
    race_speed_factor: num(r.race_speed_factor),
    stats: rocketStatsOut(r),
    crafted_by_name: r.crafted_by_name ?? null,
    prev_owners: int(r.prev_owners) ?? 0,
    listing: r.listing_id ? {
      id: r.listing_id, price_credits: int(r.listing_price),
    } : null,
  };
}

/** 로켓 통계/연대기 집계 SQL 조각 (missions 기준, 소유자 변경과 무관하게 로켓에 남음) */
const ROCKET_STATS_SQL = `
  (SELECT count(*)::int FROM missions m WHERE m.user_rocket_id = ur.id) AS launches,
  (SELECT count(*)::int FROM missions m WHERE m.user_rocket_id = ur.id AND m.status = 'arrived_won') AS wins,
  (SELECT count(*)::int FROM missions m WHERE m.user_rocket_id = ur.id AND m.status = 'arrived_lost') AS losses,
  (SELECT COALESCE(sum(m.distance_ly_snapshot), 0) FROM missions m WHERE m.user_rocket_id = ur.id) AS total_distance_ly,
  (SELECT count(*)::int FROM rocket_transfers rt WHERE rt.user_rocket_id = ur.id) AS prev_owners`;

/** 변형 정보 조인 조각: ur/rd 별칭이 있는 쿼리에서 사용 */
const ROCKET_VARIANT_COLS = `
  ur.variant_id, rv.name_ko AS variant_name_ko, rv.name_en AS variant_name_en,
  rv.rarity AS variant_rarity, rv.maker_ko, rv.maker_en, rv.hue_rotate,
  rv.propellant_factor,
  COALESCE(rv.race_speed_factor, rd.race_speed_factor) AS race_speed_factor`;
const ROCKET_VARIANT_JOIN = `LEFT JOIN rocket_variants rv ON rv.id = ur.variant_id`;

async function handleRockets(request, env) {
  const user = await requireUser(request, env);
  const [defs, mine, wallets] = await sqlBatch(env, [
    { query: `SELECT tier, name_ko, name_en, nominal_factor, race_speed_factor
              FROM rocket_defs ORDER BY tier` },
    { query: `SELECT ur.id, ur.tier, ur.status, ur.cooldown_until, ur.durability, ur.enhance_level, ur.enhance_level,
                     rd.name_ko, rd.name_en,
                     CASE WHEN cp.id IS NOT NULL AND ${sameWorldSql('cp.email', isTestUser(user))} THEN cp.name ELSE NULL END AS crafted_by_name,
                     rl.id AS listing_id, rl.price_credits AS listing_price,
                     ${ROCKET_VARIANT_COLS},
                     ${ROCKET_STATS_SQL}
              FROM user_rockets ur JOIN rocket_defs rd ON rd.tier = ur.tier
              ${ROCKET_VARIANT_JOIN}
              LEFT JOIN profiles cp ON cp.id = ur.crafted_by
              LEFT JOIN rocket_listings rl
                ON rl.user_rocket_id = ur.id AND rl.status = 'active'
              WHERE ur.user_id = $1 ORDER BY ur.tier DESC, ur.created_at`, params: [user.id] },
    { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
      params: [user.id] },
  ]);
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  return json({
    defs: defs.map(d => ({
      tier: int(d.tier), name_ko: d.name_ko, name_en: d.name_en,
      nominal_factor: num(d.nominal_factor), race_speed_factor: num(d.race_speed_factor),
      craft_cost: craftCost(int(d.tier)),
    })),
    rockets: mine.map(rocketOut),
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant) },
    server_time: new Date().toISOString(),
  });
}

/**
 * POST /api/rockets/craft {tier, idempotency_key} 또는 {variant_id, idempotency_key}
 * 변형 제작 시 비용/등급은 rocket_variants 카탈로그가 기준 (이벤트 전용은 제작 불가).
 * 잔액 검증 + 차감 + 로켓 생성 + 제작 기록 + 원장을 단일 SQL 문장(CTE)으로
 * 원자 처리한다. 어느 단계든 실패하면 전체가 롤백되어 부분 차감이 없다.
 * 같은 idempotency_key 재시도는 기존 제작 결과를 반환한다.
 */
async function handleCraftRocket(request, env) {
  const user = await requireUser(request, env);
  rateLimit('craft:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const idempotencyKey = body.idempotency_key;
  if (!validIdempotencyKey(idempotencyKey)) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  // 변형 제작: 카탈로그에서 등급/비용을 가져온다 (클라이언트 값 신뢰 안 함)
  let variant = null;
  if (body.variant_id !== undefined && body.variant_id !== null) {
    if (typeof body.variant_id !== 'string' || !body.variant_id
        || body.variant_id.length > 80) {
      throw new HttpError(400, 'bad_request', 'variant_id가 올바르지 않습니다.');
    }
    const vrows = await sql(env,
      `SELECT id, tier, obtain, craft_credits, craft_shards
       FROM rocket_variants WHERE id = $1`, [body.variant_id]);
    if (!vrows.length) throw new HttpError(404, 'variant_not_found', '로켓 변형을 찾을 수 없습니다.');
    variant = vrows[0];
    if (variant.obtain === 'event') {
      throw new HttpError(403, 'event_only_variant',
        '이 변형은 우주 이벤트 보상으로만 얻을 수 있습니다.');
    }
  }
  const requestedTier = body.tier === undefined ? null : strictInt(body.tier);
  if (body.tier !== undefined && requestedTier === null) {
    throw new HttpError(400, 'bad_tier', 'tier는 1~6 정수여야 합니다.');
  }
  if (variant && requestedTier !== null && requestedTier !== int(variant.tier)) {
    throw new HttpError(400, 'tier_variant_mismatch',
      'tier와 variant_id의 등급이 일치하지 않습니다.');
  }
  const tier = variant ? int(variant.tier) : (requestedTier ?? NaN);
  const baseCost = variant ? variantCraftCost(variant) : craftCost(tier);
  const cost = baseCost
    ? discountedCost(baseCost, await craftDiscountFor(env, user.id)) : null;
  if (!cost || !Number.isInteger(tier)) {
    throw new HttpError(400, 'bad_tier', 'tier는 1~6 정수여야 합니다.');
  }

  const existing = await sql(env,
    `SELECT ur.id, ur.tier, ur.status, ur.cooldown_until, ur.durability,
            rd.name_ko, rd.name_en, ${ROCKET_VARIANT_COLS},
            rc.credits_cost, rc.shards_cost
     FROM rocket_crafts rc
     JOIN user_rockets ur ON ur.id = rc.user_rocket_id
     JOIN rocket_defs rd ON rd.tier = ur.tier
     ${ROCKET_VARIANT_JOIN}
     WHERE rc.user_id = $1 AND rc.idempotency_key = $2`, [user.id, idempotencyKey]);
  if (existing.length) {
    if (int(existing[0].tier) !== tier
        || (existing[0].variant_id || null) !== (variant?.id ?? null)) {
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 제작에 사용된 idempotency_key입니다.');
    }
    return json({
      rocket: rocketOut(existing[0]),
      cost: { credits: int(existing[0].credits_cost), data_shards: int(existing[0].shards_cost) },
      deduplicated: true,
    });
  }

  let rows;
  try {
    rows = await sql(env,
      `WITH paid AS (
         UPDATE wallets
         SET credits = credits - $3, data_shards = data_shards - $4, updated_at = now()
         WHERE user_id = $1 AND credits >= $3 AND data_shards >= $4
           AND ($2 = 1 OR EXISTS (SELECT 1 FROM user_rockets
                                  WHERE user_id = $1 AND tier = $2 - 1))
         RETURNING credits, data_shards, propellant
       ), rocket AS (
         INSERT INTO user_rockets (user_id, tier, crafted_by, variant_id)
         SELECT $1, $2, $1, $6 FROM paid
         RETURNING id, tier, status, cooldown_until, durability, variant_id
       ), craft AS (
         INSERT INTO rocket_crafts (user_id, user_rocket_id, tier, credits_cost, shards_cost, idempotency_key, variant_id)
         SELECT $1, id, $2, $3, $4, $5, $6 FROM rocket RETURNING id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($3::bigint), 'rocket_craft', id::text FROM craft
         UNION ALL
         SELECT $1, 'data_shards', -($4::bigint), 'rocket_craft', id::text FROM craft
         RETURNING id
       )
       SELECT r.id, r.tier, r.status, r.cooldown_until, r.durability,
              rd.name_ko, rd.name_en,
              r.variant_id, rv.name_ko AS variant_name_ko, rv.name_en AS variant_name_en,
              rv.rarity AS variant_rarity, rv.maker_ko, rv.maker_en, rv.hue_rotate,
              rv.propellant_factor,
              COALESCE(rv.race_speed_factor, rd.race_speed_factor) AS race_speed_factor,
              p.credits, p.data_shards, p.propellant
       FROM rocket r
       JOIN rocket_defs rd ON rd.tier = r.tier
       LEFT JOIN rocket_variants rv ON rv.id = r.variant_id
       CROSS JOIN paid p`,
      [user.id, tier, cost.credits, cost.data_shards, idempotencyKey, variant?.id ?? null]);
  } catch (e) {
    // 동시 재시도로 멱등키 충돌: 문장 전체 롤백(차감 없음) 후 기존 결과 반환
    if (e.pgCode === '23505') {
      const dup = await sql(env,
        `SELECT ur.id, ur.tier, ur.status, ur.cooldown_until, ur.durability,
                rd.name_ko, rd.name_en, ${ROCKET_VARIANT_COLS}
         FROM rocket_crafts rc
         JOIN user_rockets ur ON ur.id = rc.user_rocket_id
         JOIN rocket_defs rd ON rd.tier = ur.tier
         ${ROCKET_VARIANT_JOIN}
         WHERE rc.user_id = $1 AND rc.idempotency_key = $2`, [user.id, idempotencyKey]);
      if (dup.length) return json({ rocket: rocketOut(dup[0]), cost, deduplicated: true });
    }
    throw e;
  }

  if (!rows.length) {
    // 실패 사유 구분: 직전 등급 미보유 vs 잔액 부족
    const [wallets, owned] = await sqlBatch(env, [
      { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
        params: [user.id] },
      { query: `SELECT DISTINCT tier FROM user_rockets WHERE user_id = $1`, params: [user.id] },
    ]);
    const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
    const check = canCraft({
      tier,
      ownedTiers: owned.map(r => int(r.tier)),
      wallet: { credits: int(w.credits), data_shards: int(w.data_shards) },
    });
    if (check.needsTier) {
      throw new HttpError(403, 'prerequisite_tier',
        `${check.needsTier}등급 로켓을 먼저 보유해야 합니다.`);
    }
    throw new HttpError(402, 'insufficient_resources',
      `자원이 부족합니다. 필요: 크레딧 ${cost.credits} · 데이터 조각 ${cost.data_shards}` +
      ` (부족: 크레딧 ${check.missing.credits} · 조각 ${check.missing.data_shards})`);
  }

  const r = rows[0];
  return json({
    rocket: rocketOut(r),
    cost,
    wallet: { credits: int(r.credits), data_shards: int(r.data_shards), propellant: int(r.propellant) },
  }, 201);
}

// ───────────────────────── 로켓 거래소 (고정가 매매) ─────────────────────────

export const ROCKET_TRADE_FEE_RATE = 0.05;
export const ROCKET_PRICE_MIN = 10;
export const ROCKET_PRICE_MAX = 10_000_000;

function listingOut(r, viewerId) {
  return {
    id: r.listing_id,
    price_credits: int(r.price_credits),
    seller_id: r.seller_id, seller_name: r.seller_name,
    is_mine: r.seller_id === viewerId,
    created_at: r.listing_created_at,
    rocket: rocketOut(r),
  };
}

async function handleMarketList(request, env, url) {
  const user = await requireUser(request, env);
  // 장터 기본 목록은 내 매물까지 포함한다(is_mine 표시·취소).
  // 보관함 거래소 등록 관리는 mine=1로 내 매물만 본다.
  const mineOnly = url ? parseMineParam(url.searchParams) : false;
  const { limit, offset } = url
    ? parseLimitOffset(url.searchParams, { defaultLimit: 100, maxLimit: 100 })
    : { limit: 100, offset: 0 };
  const [rows, counts, wallets] = await sqlBatch(env, [
    { query: `SELECT rl.id AS listing_id, rl.price_credits, rl.seller_id,
                     rl.created_at AS listing_created_at, sp.name AS seller_name,
                     ur.id, ur.tier, ur.status, ur.cooldown_until, ur.durability,
                     rd.name_ko, rd.name_en,
                     CASE WHEN cp.id IS NOT NULL AND ${sameWorldSql('cp.email', isTestUser(user))} THEN cp.name ELSE NULL END AS crafted_by_name,
                     ${ROCKET_VARIANT_COLS},
                     ${ROCKET_STATS_SQL}
              FROM rocket_listings rl
              JOIN user_rockets ur ON ur.id = rl.user_rocket_id
              JOIN rocket_defs rd ON rd.tier = ur.tier
              ${ROCKET_VARIANT_JOIN}
              JOIN profiles sp ON sp.id = rl.seller_id
              LEFT JOIN profiles cp ON cp.id = ur.crafted_by
              WHERE rl.status = 'active'
                AND ${sameWorldSql('sp.email', isTestUser(user))}
                AND (rl.seller_id = $3 OR NOT ${mineOnly})
                ${testSessionMarketScope(isTestUser(user), mineOnly)}
              ORDER BY (rl.seller_id = $3) DESC, rl.created_at DESC, rl.id DESC LIMIT $1 OFFSET $2`,
      params: [limit + 1, offset, user.id] },
    { query: `SELECT count(*)::int AS n FROM rocket_listings rl JOIN profiles sp ON sp.id = rl.seller_id WHERE rl.status = 'active' AND ${sameWorldSql('sp.email', isTestUser(user))} AND (rl.seller_id = $1 OR NOT ${mineOnly}) ${testSessionMarketScope(isTestUser(user), mineOnly)}`, params: [user.id] },
    { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
      params: [user.id] },
  ]);
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  const page = rows.slice(0, limit);
  return json({
    listings: page.map(r => listingOut(r, user.id)),
    total: counts[0]?.n ?? page.length, offset, limit,
    has_more: rows.length > limit,
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant) },
    fee_rate: ROCKET_TRADE_FEE_RATE,
    server_time: new Date().toISOString(),
  });
}

async function handleMarketCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('market-list:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const rocketId = typeof body.rocket_id === 'string' ? body.rocket_id : '';
  const price = validateTradePrice(body.price_credits, ROCKET_PRICE_MAX);
  if (!UUID_RE.test(rocketId)) {
    throw new HttpError(404, 'rocket_not_found', '로켓을 찾을 수 없습니다.');
  }
  if (price === null) {
    throw new HttpError(400, 'bad_price',
      `가격은 크레딧 ${ROCKET_PRICE_MIN}~${ROCKET_PRICE_MAX} 정수여야 합니다.`);
  }
  let rows;
  try {
    rows = await sql(env,
      `WITH lock AS (
         SELECT pg_advisory_xact_lock(hashtext('rocket:' || $1::uuid::text)) AS v
       )
       INSERT INTO rocket_listings (user_rocket_id, seller_id, price_credits)
       SELECT ur.id, $2, $3 FROM user_rockets ur, lock
       WHERE ur.id = $1 AND ur.user_id = $2 AND ur.status = 'ready'
         AND (ur.cooldown_until IS NULL OR ur.cooldown_until <= now())
         AND NOT EXISTS (SELECT 1 FROM missions m
                         WHERE m.user_rocket_id = ur.id AND m.status = 'enroute')
       RETURNING id, price_credits, created_at`,
      [rocketId, user.id, price]);
  } catch (e) {
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'already_listed', '이미 거래소에 등록된 로켓입니다.');
    }
    throw e;
  }
  if (!rows.length) {
    const mine = await sql(env,
      `SELECT status, cooldown_until FROM user_rockets WHERE id = $1 AND user_id = $2`,
      [rocketId, user.id]);
    if (!mine.length) throw new HttpError(404, 'rocket_not_found', '로켓을 찾을 수 없습니다.');
    throw new HttpError(409, 'rocket_unavailable',
      '항행 중이거나 쿨다운 중인 로켓은 등록할 수 없습니다.');
  }
  return json({
    listing: {
      id: rows[0].id, rocket_id: rocketId,
      price_credits: int(rows[0].price_credits), created_at: rows[0].created_at,
    },
  }, 201);
}

const BUY_ERRORS = {
  listing_not_found: [404, '등록을 찾을 수 없습니다.'],
  listing_not_active: [409, '이미 판매됐거나 취소된 등록입니다.'],
  own_listing: [409, '자기 로켓은 구매할 수 없습니다.'],
  rocket_not_owned_by_seller: [409, '판매자가 더 이상 이 로켓을 보유하지 않습니다.'],
  rocket_unavailable: [409, '로켓이 항행 중이거나 쿨다운 중입니다.'],
  insufficient_credits: [402, '크레딧이 부족합니다.'],
  already_owned_unique: [409, '이미 보유한 설계도·수집품이라 중복 구매할 수 없습니다.'],
};

async function handleMarketBuy(request, env, listingId) {
  const user = await requireUser(request, env);
  rateLimit('market-buy:' + user.id, 30, 3600_000);
  const seller = await sql(env,
    `SELECT sp.email, rl.seller_id FROM rocket_listings rl JOIN profiles sp ON sp.id = rl.seller_id
     WHERE rl.id = $1`, [listingId]);
  if (!seller.length || isTestAccountEmail(seller[0].email) !== isTestUser(user)
      ) {
    throw new HttpError(404, 'listing_not_found', '등록을 찾을 수 없습니다.');
  }
  if (seller[0].seller_id === user.id) {
    throw new HttpError(409, 'own_listing', '자기 로켓은 구매할 수 없습니다.');
  }
  let rows;
  try {
    rows = await sql(env,
      `SELECT rocket_id, seller_id, price_credits, fee_credits
       FROM buy_rocket_listing($1, $2)`, [listingId, user.id]);
  } catch (e) {
    const mapped = BUY_ERRORS[String(e.message || '').trim()];
    if (mapped) throw new HttpError(mapped[0], String(e.message).trim(), mapped[1]);
    throw e;
  }
  const wallets = await sql(env,
    `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`, [user.id]);
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  return json({
    rocket_id: rows[0].rocket_id,
    seller_id: rows[0].seller_id,
    price_credits: int(rows[0].price_credits),
    fee_credits: int(rows[0].fee_credits),
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant) },
  });
}

async function handleMarketCancel(request, env, listingId) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `UPDATE rocket_listings SET status = 'cancelled', cancelled_at = now()
     WHERE id = $1 AND seller_id = $2 AND status = 'active'
     RETURNING id`, [listingId, user.id]);
  if (!rows.length) {
    throw new HttpError(404, 'listing_not_found', '취소할 수 있는 등록이 없습니다.');
  }
  return json({ ok: true, id: rows[0].id });
}


// ───────────────────────── 아이템 장터 ─────────────────────────
// 보관함에서 등록(수량을 인벤토리에서 떼어 에스크로), 장터에서는 내 매물까지
// 함께 보고 다른 사람 매물을 산다. 이벤트/장터 전용 아이템은 이 경로로만 산다.
export const ITEM_TRADE_FEE_RATE = 0.05;
export const ITEM_PRICE_MIN = 10;
export const ITEM_PRICE_MAX = 100_000_000;
export const ITEM_LISTING_QTY_MAX = 999;
// 이벤트 보상·장터 전용 아이템은 탐사 장비에서 직접 살 수 없다.
export function itemMarketOnly(obtain) {
  return obtain === 'event' || obtain === 'market';
}
export function validateItemListing(body) {
  const itemId = typeof body?.item_id === 'string' ? body.item_id : '';
  const quantity = strictInt(body?.quantity);
  const price = validateTradePrice(body?.price_credits, ITEM_PRICE_MAX);
  if (!itemId || itemId.length > 80 || itemId === 'teleport_core') return null;
  if (quantity === null || quantity < 1 || quantity > ITEM_LISTING_QTY_MAX) return null;
  if (price === null) return null;
  return { itemId, quantity, price };
}
/** ?mine=0|1 검증. 그 외 값은 조용히 false로 보지 않는다 */
export function parseMineParam(searchParams) {
  const raw = searchParams.get('mine');
  if (raw === null || raw === '0') return false;
  if (raw === '1') return true;
  throw new HttpError(400, 'bad_filter', 'mine은 0 또는 1이어야 합니다.');
}

function itemListingOut(r, viewerId) {
  return {
    id: r.listing_id, item_id: r.item_id, quantity: int(r.quantity),
    price_credits: int(r.price_credits),
    seller_id: r.seller_id, seller_name: r.seller_name,
    is_mine: r.seller_id === viewerId,
    created_at: r.listing_created_at,
    item: {
      id: r.item_id, kind: r.kind, category: r.category, rarity: r.rarity,
      name_ko: r.name_ko, name_en: r.name_en,
      effect_ko: r.effect_ko, effect_en: r.effect_en, obtain: r.obtain,
    },
  };
}

/** GET /api/market/items — 기본 내 매물 포함 전체, mine=1 내 매물만 */
async function handleItemMarketList(request, env, url) {
  const user = await requireUser(request, env);
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 100, maxLimit: 100 });
  const mineOnly = parseMineParam(url.searchParams);
  const q = graphemeSlice(String(url.searchParams.get('q') || '').trim(), 40);
  const rarityRaw = url.searchParams.get('rarity');
  if (rarityRaw !== null
      && !['common', 'rare', 'epic', 'legendary'].includes(rarityRaw)) {
    throw new HttpError(400, 'bad_filter', 'rarity 값이 올바르지 않습니다.');
  }
  const rarity = rarityRaw;
  const sortRaw = url.searchParams.get('sort');
  if (sortRaw !== null && !['recent', 'priceLow', 'priceHigh', 'name'].includes(sortRaw)) {
    throw new HttpError(400, 'bad_filter', 'sort 값이 올바르지 않습니다.');
  }
  const order = {
    priceLow: 'il.price_credits ASC, il.id DESC',
    priceHigh: 'il.price_credits DESC, il.id DESC',
    name: 'd.name_ko ASC, il.id DESC',
  }[sortRaw] || '(il.seller_id = $1) DESC, il.created_at DESC, il.id DESC';
  const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : '';
  const where = `il.status = 'active'
    AND ${sameWorldSql('sp.email', isTestUser(user))}
    AND (il.seller_id = $1 OR NOT ${mineOnly})
    ${testSessionMarketScope(isTestUser(user), mineOnly)}
    AND ($2::text IS NULL OR d.tier = $2)
    AND ($3 = '' OR d.name_ko ILIKE $3 OR d.name_en ILIKE $3
         OR sp.name ILIKE $3 OR d.effect_ko ILIKE $3)`;
  const [rows, counts, wallets] = await sqlBatch(env, [
    { query: `SELECT il.id AS listing_id, il.item_id, il.quantity, il.price_credits,
                     il.seller_id, il.created_at AS listing_created_at,
                     sp.name AS seller_name,
                     d.kind, d.category, d.tier AS rarity, d.name_ko, d.name_en,
                     d.effect_ko, d.effect_en, d.obtain
              FROM item_listings il
              JOIN item_defs d ON d.id = il.item_id
              JOIN profiles sp ON sp.id = il.seller_id
              WHERE ${where}
              ORDER BY ${order} LIMIT $4 OFFSET $5`,
      params: [user.id, rarity, like, limit + 1, offset] },
    { query: `SELECT count(*)::int AS n FROM item_listings il
              JOIN item_defs d ON d.id = il.item_id
              JOIN profiles sp ON sp.id = il.seller_id
              WHERE ${where}`,
      params: [user.id, rarity, like] },
    { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
      params: [user.id] },
  ]);
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  const page = rows.slice(0, limit);
  return json({
    listings: page.map(r => itemListingOut(r, user.id)),
    total: counts[0]?.n ?? page.length, offset, limit,
    has_more: rows.length > limit,
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards),
              propellant: int(w.propellant) },
    fee_rate: ITEM_TRADE_FEE_RATE,
    server_time: new Date().toISOString(),
  });
}

/** POST /api/market/items {item_id, quantity, price_credits} — 보관함 등록 */
async function handleItemMarketCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('item-market-list:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const v = validateItemListing(body);
  if (!v) {
    throw new HttpError(400, 'bad_listing',
      `수량은 1~${ITEM_LISTING_QTY_MAX}개, 가격은 크레딧 ${ITEM_PRICE_MIN}~${ITEM_PRICE_MAX.toLocaleString()} 정수여야 합니다.`);
  }
  // 원자적 에스크로: 보유 수량에서 떼어 등록한다. 장착 중인 마지막 1개는
  // 등록할 수 없다(장착 해제 후 등록하거나 여분만 등록).
  const rows = await sql(env,
    `WITH lock AS (
       SELECT pg_advisory_xact_lock(hashtext('item-own:' || $1::uuid::text || ':' || $2::text)) AS v
     ), ded AS (
       UPDATE inventory SET quantity = quantity - $3::int
       WHERE EXISTS (SELECT 1 FROM lock)
         AND user_id = $1::uuid AND item_id = $2::text AND quantity >= $3::int
         AND (quantity - $3::int >= 1 OR NOT EXISTS (
           SELECT 1 FROM user_equipment ue
           WHERE ue.user_id = $1::uuid AND ue.item_id = $2::text))
       RETURNING quantity
     ), ins AS (
       INSERT INTO item_listings (item_id, seller_id, quantity, price_credits)
       SELECT $2::text, $1::uuid, $3::int, $4::bigint
       WHERE EXISTS (SELECT 1 FROM ded)
       RETURNING id, item_id, quantity, price_credits, created_at
     )
     SELECT ins.id, ins.item_id, ins.quantity, ins.price_credits, ins.created_at,
            ded.quantity AS remaining
     FROM ins, ded`,
    [user.id, v.itemId, v.quantity, v.price]);
  if (!rows.length) {
    const mine = await sql(env,
      `SELECT COALESCE(i.quantity, 0) AS quantity,
              EXISTS (SELECT 1 FROM user_equipment ue
                      WHERE ue.user_id = $2::uuid AND ue.item_id = $1::text) AS equipped
       FROM item_defs d
       LEFT JOIN inventory i ON i.item_id = d.id AND i.user_id = $2::uuid
       WHERE d.id = $1::text`, [v.itemId, user.id]);
    if (!mine.length) throw new HttpError(404, 'item_not_found', '아이템을 찾을 수 없습니다.');
    if (mine[0].equipped && int(mine[0].quantity) >= v.quantity && int(mine[0].quantity) - v.quantity < 1) {
      throw new HttpError(409, 'equipped_item',
        '장착 중인 아이템은 마지막 1개를 등록할 수 없습니다. 장착을 해제하거나 여분만 등록해 주세요.');
    }
    throw new HttpError(409, 'not_owned',
      `보유 수량이 부족합니다. (보유 ${int(mine[0].quantity)}개)`);
  }
  return json({
    listing: {
      id: rows[0].id, item_id: rows[0].item_id,
      quantity: int(rows[0].quantity),
      price_credits: int(rows[0].price_credits),
      created_at: rows[0].created_at,
    },
    remaining: int(rows[0].remaining),
  }, 201);
}

const ITEM_BUY_ERRORS = {
  listing_not_found: [404, '등록을 찾을 수 없습니다.'],
  listing_not_active: [409, '이미 판매됐거나 취소된 등록입니다.'],
  own_listing: [409, '자기 매물은 구매할 수 없습니다.'],
  insufficient_credits: [402, '크레딧이 부족합니다.'],
  already_owned_unique: [409, '이미 보유한 설계도·수집품이라 중복 구매할 수 없습니다.'],
};

/** POST /api/market/items/:id/buy — 다른 사람 매물 구매 (내 매물 거부) */
async function handleItemMarketBuy(request, env, listingId) {
  const user = await requireUser(request, env);
  rateLimit('item-market-buy:' + user.id, 30, 3600_000);
  const rows0 = await sql(env,
    `SELECT sp.email, il.seller_id, il.item_id, d.category,
            COALESCE((SELECT i.quantity FROM inventory i
                      WHERE i.item_id = il.item_id AND i.user_id = $2), 0) AS owned
     FROM item_listings il
     JOIN profiles sp ON sp.id = il.seller_id
     JOIN item_defs d ON d.id = il.item_id
     WHERE il.id = $1`, [listingId, user.id]);
  if (!rows0.length || isTestAccountEmail(rows0[0].email) !== isTestUser(user)
      ) {
    throw new HttpError(404, 'listing_not_found', '등록을 찾을 수 없습니다.');
  }
  if (rows0[0].seller_id === user.id) {
    throw new HttpError(409, 'own_listing', '자기 매물은 구매할 수 없습니다.');
  }
  if (['blueprint', 'collectible'].includes(rows0[0].category)
      && int(rows0[0].owned) > 0) {
    throw new HttpError(409, 'already_owned_unique',
      '이미 보유한 설계도·수집품이라 중복 구매할 수 없습니다.');
  }
  let rows;
  try {
    rows = await sql(env,
      `SELECT item_id, seller_id, quantity, price_credits, fee_credits
       FROM buy_item_listing($1, $2)`, [listingId, user.id]);
  } catch (e) {
    const mapped = ITEM_BUY_ERRORS[String(e.message || '').trim()];
    if (mapped) throw new HttpError(mapped[0], String(e.message).trim(), mapped[1]);
    throw e;
  }
  return json({
    item_id: rows[0].item_id, seller_id: rows[0].seller_id,
    quantity: int(rows[0].quantity),
    price_credits: int(rows[0].price_credits),
    fee_credits: int(rows[0].fee_credits),
    wallet: await walletOut(env, user.id),
  });
}

/** DELETE /api/market/items/:id — 등록 취소, 에스크로 수량 반환 */
async function handleItemMarketCancel(request, env, listingId) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `WITH cancelled AS (
       UPDATE item_listings SET status = 'cancelled', cancelled_at = now()
       WHERE id = $1 AND seller_id = $2 AND status = 'active'
       RETURNING item_id, quantity
     ), refund AS (
       INSERT INTO inventory (user_id, item_id, quantity)
       SELECT $2, item_id, quantity FROM cancelled
       ON CONFLICT (user_id, item_id)
       DO UPDATE SET quantity = inventory.quantity + EXCLUDED.quantity
       RETURNING quantity
     )
     SELECT (SELECT item_id FROM cancelled) AS item_id,
            (SELECT quantity FROM cancelled) AS quantity,
            (SELECT quantity FROM refund) AS owned`,
    [listingId, user.id]);
  if (!rows.length || !rows[0].item_id) {
    throw new HttpError(404, 'listing_not_found', '취소할 수 있는 등록이 없습니다.');
  }
  return json({ ok: true, id: listingId, item_id: rows[0].item_id,
                quantity: int(rows[0].quantity), owned: int(rows[0].owned) });
}

async function handleLaunch(request, env) {
  const user = await requireUser(request, env);
  rateLimit('launch:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const bodyId = typeof body.body_id === 'string' ? body.body_id : '';
  const rocketId = typeof body.rocket_id === 'string' ? body.rocket_id : '';
  const idempotencyKey = body.idempotency_key;
  if (body.route !== undefined && !['safe', 'gravity', 'solar'].includes(body.route)) {
    throw new HttpError(400, 'bad_route', 'route는 safe/gravity/solar 중 하나여야 합니다.');
  }
  const route = body.route || 'safe';
  if (body.launch_site !== undefined
      && !['ground', 'station'].includes(body.launch_site)) {
    throw new HttpError(400, 'bad_launch_site',
      "launch_site는 'ground' 또는 'station'이어야 합니다.");
  }
  const launchSite = body.launch_site || 'ground';
  // station_id: 정거장 발사면 유효한 UUID 필수(빈값/null 거부),
  // 지상 발사면 null/생략만 허용(모순된 조합 거부)
  let launchStationId = null;
  if (launchSite === 'station') {
    launchStationId = stationIdArg(body);
    if (!launchStationId) {
      throw new HttpError(400, 'bad_station_id', '발사할 정거장을 선택해 주세요.');
    }
  } else if (Object.prototype.hasOwnProperty.call(body, 'station_id')
      && body.station_id !== null) {
    throw new HttpError(400, 'bad_station_id',
      '지상 발사에서는 station_id를 지정할 수 없습니다.');
  }
  if (!UUID_RE.test(bodyId) || !UUID_RE.test(rocketId)
      || !validIdempotencyKey(idempotencyKey)) {
    throw new HttpError(400, 'bad_request', 'body_id, rocket_id, idempotency_key가 필요합니다.');
  }

  // 멱등 재시도: 이미 발사된 미션이면 그대로 반환
  const existing = await sql(env,
    `SELECT m.*, b.name AS body_name FROM missions m
     JOIN celestial_bodies b ON b.id = m.body_id
     WHERE m.user_id = $1 AND m.idempotency_key = $2`, [user.id, idempotencyKey]);
  if (existing.length) {
    if (existing[0].body_id !== bodyId || existing[0].user_rocket_id !== rocketId) {
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 발사에 사용된 idempotency_key입니다.');
    }
    await settleBody(env, existing[0].body_id).catch(() => {});
    const fresh = await sql(env,
      `SELECT m.*, b.name AS body_name FROM missions m
       JOIN celestial_bodies b ON b.id = m.body_id WHERE m.id = $1`, [existing[0].id]);
    // 멱등 재시도에서도 첫 항행이었는지 표시 (계정 미션이 이 1건뿐이면 첫 항행)
    const total = await sql(env,
      `SELECT count(*)::int AS n FROM missions WHERE user_id = $1`, [user.id]);
    const wasFirst = total[0].n <= 1;
    return json({
      mission: { ...missionOut(fresh[0]), training_boost: wasFirst },
      training_boost: wasFirst, deduplicated: true,
    });
  }

  if (!isTestUser(user)) await settleBody(env, bodyId).catch(() => {});

  const rows = await sql(env,
    `SELECT b.id, b.name, b.distance_ly, b.rarity_tier, b.rarity_score, b.ra, b.dec, b.world_is_test,
            b.sector_id, b.raw_json,
            d.discoverer_id, d.window_ends_at,
            c.owner_id, c.status AS claim_status, c.nickname
     FROM celestial_bodies b
     LEFT JOIN discoveries d ON d.body_id = b.id
     LEFT JOIN claims c ON c.body_id = b.id
     WHERE b.id = $1`, [bodyId]);
  const testMode = isTestUser(user);
  if (!rows.length || (rows[0].world_is_test && !testMode)) {
    throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  }
  const planet = rows[0];
  const now = new Date();
  let inWindow = planet.window_ends_at ? new Date(planet.window_ends_at) > now : false;
  if (testMode) {
    const td = await sql(env,
      `SELECT l.user_id, min(l.created_at) AS discovered_at
         FROM ledger l JOIN profiles p ON p.id = l.user_id
        WHERE l.reason = 'test_discover' AND l.ref_id = $1::uuid::text
          AND ${isTestEmailSql('p.email')}
        GROUP BY l.user_id ORDER BY discovered_at ASC LIMIT 1`, [bodyId]);
    if (!td.length) throw new HttpError(409, 'undiscovered', '아직 발견되지 않은 행성입니다. 먼저 신호를 분석하세요.');
    planet.discoverer_id = td[0].user_id;
    planet.window_ends_at = new Date(new Date(td[0].discovered_at).getTime()
      + windowHours(planet.rarity_tier) * 3600_000).toISOString();
    inWindow = new Date(planet.window_ends_at) > now;
    const ownArrived = await sql(env,
      `SELECT 1 FROM reward_grants WHERE user_id = $2 AND source = 'test_launch'
         AND payload->>'body_id' = $1::uuid::text
         AND (payload->>'eta_at')::timestamptz <= now() LIMIT 1`, [bodyId, user.id]);
    if (ownArrived.length) throw new HttpError(409, 'already_claimed', '이미 탐사권을 확보한 행성입니다.');
  }
  if (!testMode && !planet.discoverer_id) throw new HttpError(409, 'undiscovered', '아직 발견되지 않은 행성입니다. 먼저 신호를 분석하세요.');
  if (!testMode && planet.owner_id) throw new HttpError(409, 'already_claimed', '이미 탐사권이 확보된 행성입니다.');
  if (inWindow && planet.discoverer_id !== user.id) {
    throw new HttpError(403, 'discoverer_window',
      `발견자 전용 발사 윈도우입니다. ${planet.window_ends_at} 이후 공개됩니다.`);
  }
  if (planet.distance_ly == null) throw new HttpError(422, 'distance_unknown', '거리 미측정 행성은 항행할 수 없습니다.');

  const concurrent = await sql(env,
    `SELECT count(*)::int AS n FROM missions WHERE user_id = $1 AND status = 'enroute'`, [user.id]);
  if (concurrent[0].n >= MAX_CONCURRENT_MISSIONS) {
    throw new HttpError(409, 'too_many_missions', `동시 항행은 최대 ${MAX_CONCURRENT_MISSIONS}건입니다.`);
  }

  const rockets = await sql(env,
    `SELECT ur.id, ur.tier, ur.status, ur.cooldown_until, ur.variant_id, ur.durability, ur.enhance_level,
            rd.name_ko AS rocket_name_ko, rd.name_en AS rocket_name_en,
            rv.name_ko AS variant_name_ko, rv.name_en AS variant_name_en,
            COALESCE(rv.race_speed_factor, rd.race_speed_factor) AS race_speed_factor,
            COALESCE(rv.propellant_factor, 1) AS propellant_factor
     FROM user_rockets ur JOIN rocket_defs rd ON rd.tier = ur.tier
     LEFT JOIN rocket_variants rv ON rv.id = ur.variant_id
     WHERE ur.id = $1 AND ur.user_id = $2`, [rocketId, user.id]);
  if (!rockets.length) throw new HttpError(404, 'rocket_not_found', '로켓을 찾을 수 없습니다.');
  const rocket = rockets[0];
  if (int(rocket.durability) <= 0) {
    throw new HttpError(409, 'rocket_damaged',
      '내구도가 0인 로켓은 발사할 수 없습니다. 수리 아이템으로 정비해 주세요.');
  }

  // 강화는 속도 상한(1.52) 이후에도 추진제 효율(단계당 -1%)로 계속 이득이 된다.
  const enhanceLv = Math.min(10, Math.max(0, int(rocket.enhance_level) || 0));
  const cost = Math.max(10, Math.round(propellantCostFor(planet.rarity_tier, num(rocket.propellant_factor))
    * (weeklyEvent().id === 'propellant_saving' ? 0.7 : 1)
    * (1 - enhanceLv * 0.01)));
  const rFactor = routeFactor(route, crypto.randomUUID()); // 서버 난수: 유저가 멱등키로 판정을 고를 수 없게
  const discovererBonus = inWindow && planet.discoverer_id === user.id ? 1.05 : 1;
  let station = null;
  if (launchSite === 'station') {
    const st = await sql(env,
      `SELECT id, name, level, region, orbit_ra, orbit_dec FROM space_stations
       WHERE owner_id = $1 AND id = $2`,
      [user.id, launchStationId]);
    if (!st.length) {
      throw new HttpError(404, 'station_not_found', '정거장을 찾을 수 없습니다.');
    }
    station = st[0];
    // 정거장은 건설한 영역 안에서만 발사 거점이 된다. 다른 영역 정거장의
    // 단축·근접 보너스가 섞이지 않게 서버에서 막는다.
    const planetRegion = bodyRegionOf(planet.sector_id, planet.raw_json);
    if (stationRegionOf(station.region) !== planetRegion) {
      throw new HttpError(409, 'station_region_mismatch',
        `${EXPLORE_REGIONS[planetRegion].name_ko} 천체는 ${EXPLORE_REGIONS[planetRegion].name_ko}에 건설한 정거장에서만 발사할 수 있습니다. 선택한 정거장은 ${EXPLORE_REGIONS[stationRegionOf(station.region)].name_ko} 영역입니다.`);
    }
  }
  const stationSeparationDeg = station
    ? angularSeparationDeg(station.orbit_ra, station.orbit_dec, planet.ra, planet.dec)
    : null;
  const stationProximity = station ? stationProximityFactor(stationSeparationDeg) : 1;
  const stationFactor = station
    ? stationSpeedFactor(station.level) * stationProximity : 1;
  const speedFactor = enhanceSpeedFactor(num(rocket.race_speed_factor) || 1, int(rocket.enhance_level))
    * rFactor * discovererBonus * stationFactor;
  // 첫 항행 훈련 부스트: 계정 첫 발사(기존 미션 0건)는 최대 5분으로 압축.
  // 판정은 서버에서만 한다 (클라이언트 표시용 training_boost_available과 별개).
  const priorMissions = await sql(env,
    `SELECT ((SELECT count(*)::int FROM missions WHERE user_id = $1)
             + (SELECT count(*)::int FROM ledger
                 WHERE user_id = $1 AND reason = 'test_launch')) AS n`, [user.id]);
  const trainingBoost = priorMissions[0].n === 0;
  const planetGrade = signalGrade(planet.rarity_score);
  const ticketCost = rareTicketCost(planetGrade, 'launch');
  await sql(env, `INSERT INTO event_state (user_id) VALUES ($1) ON CONFLICT DO NOTHING`,
    [user.id]).catch(() => {});
  const voyage = voyageDurationSec(num(planet.distance_ly), planet.rarity_tier, speedFactor);
  const durationSec = trainingBoostDurationSec(voyage.sec, trainingBoost);
  const eta = new Date(now.getTime() + durationSec * 1000).toISOString();
  if (testMode) {
    const listed = await sql(env,
      `SELECT 1 FROM rocket_listings WHERE user_rocket_id = $1 AND status = 'active' LIMIT 1`,
      [rocketId]);
    if (listed.length) throw new HttpError(409, 'rocket_listed', '거래소에 등록된 로켓은 발사할 수 없습니다. 먼저 등록을 취소해 주세요.');
    if (rocket.status !== 'ready'
        || (rocket.cooldown_until && new Date(rocket.cooldown_until) > now)) {
      throw new HttpError(409, 'rocket_not_ready', '준비되지 않은 로켓은 발사할 수 없습니다.');
    }
    if (ticketCost > 0) {
      const tk = await sql(env,
        `SELECT tickets FROM event_state WHERE user_id = $1`, [user.id]).catch(() => []);
      if ((int(tk[0]?.tickets) ?? 0) < ticketCost) {
        throw new HttpError(402, 'insufficient_tickets',
          `희귀 행성 발사에는 이벤트 티켓 ${ticketCost}장이 필요합니다.`);
      }
    }
    /* 체험 전용 발사: 추진제·티켓은 소모하되 실제 미션·소유 기록은
       만들지 않는다. 멱등키는 reward_grants 유니크 키로 보장해
       재전송·더블탭 시 이중 차감되지 않는다. */
    const testLaunchKey = `test-launch:${user.id}:${idempotencyKey}`;
    const testMissionId = 'test-' + crypto.randomUUID();
    const replayTestLaunch = async () => {
      const prev = await sql(env,
        `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [testLaunchKey]);
      if (!prev.length) return null;
      const pl = parseJsonObject(prev[0].payload);
      if (pl.body_id !== bodyId || pl.rocket_id !== rocketId) {
        throw new HttpError(409, 'idempotency_key_reused',
          '이미 다른 발사에 사용된 idempotency_key입니다.');
      }
      const arrived = pl.eta_at && new Date(pl.eta_at) <= new Date();
      return json({
        mission: { id: pl.mission_id, body_id: bodyId, body_name: planet.name,
          user_rocket_id: rocketId,
          status: arrived ? 'arrived_won' : 'enroute',
          route: pl.route || route,
          launched_at: pl.launched_at, eta_at: pl.eta_at,
          arrived_at: arrived ? pl.eta_at : null,
          rocket_tier: pl.rocket_tier ?? int(rocket.tier),
          rocket_variant_id: pl.rocket_variant_id ?? rocket.variant_id ?? null,
          rocket_name_ko: pl.rocket_name_ko || rocket.rocket_name_ko,
          rocket_name_en: pl.rocket_name_en || rocket.rocket_name_en,
          is_discoverer: !!pl.is_discoverer,
          distance_ly: num(planet.distance_ly), speed_factor: pl.speed_factor,
          duration_seconds: pl.duration_seconds, propellant_cost: pl.propellant_cost,
          formula_version: FORMULA_VERSION, training_boost: !!pl.training_boost,
          test_mode: true },
        training_boost: !!pl.training_boost, test_mode: true, deduplicated: true,
        rank: null, rivals_enroute: 0, discoverer_bonus: discovererBonus > 1,
        voyage_sec: pl.duration_seconds, planet_grade: planetGrade,
        tickets_spent: pl.ticket_cost ?? ticketCost,
        message: '테스트 세션 안에서만 표시되며 실계정 세계의 소유 기록에는 남지 않습니다. 로그아웃하거나 1시간 비활성 시 삭제됩니다.',
      });
    };
    const replayed = await replayTestLaunch();
    if (replayed) return replayed;
    // 테스트 발사도 실발사와 같은 동시 항행 제한을 받는다
    const activeTest = await sql(env,
      `SELECT payload->>'body_id' AS body_id, payload->>'rocket_id' AS rocket_id
       FROM reward_grants
       WHERE user_id = $1 AND source = 'test_launch'
         AND (payload->>'eta_at')::timestamptz > now()`, [user.id]);
    if (activeTest.some(r => r.body_id === bodyId)) {
      throw new HttpError(409, 'already_enroute',
        '이미 이 행성으로 항행 중인 로켓이 있습니다.');
    }
    if (activeTest.some(r => r.rocket_id === rocketId)) {
      throw new HttpError(409, 'rocket_unavailable',
        '항행 중인 로켓은 다시 발사할 수 없습니다.');
    }
    if (activeTest.length >= MAX_CONCURRENT_MISSIONS) {
      throw new HttpError(409, 'too_many_missions',
        `동시 항행은 최대 ${MAX_CONCURRENT_MISSIONS}건입니다.`);
    }
    let paid;
    try {
      paid = await sql(env,
        `WITH lock AS (
           SELECT pg_advisory_xact_lock(hashtext('launch-user:' || $1::uuid::text)) AS v
         ), g AS (
           INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
           SELECT $1, 'test_launch', $4::jsonb, $5 FROM lock
           WHERE (SELECT count(*) FROM reward_grants
                  WHERE user_id = $1 AND source = 'test_launch'
                    AND (payload->>'eta_at')::timestamptz > now())
                 < ${MAX_CONCURRENT_MISSIONS}
             AND NOT EXISTS (SELECT 1 FROM reward_grants
                  WHERE user_id = $1 AND source = 'test_launch'
                    AND (payload->>'eta_at')::timestamptz > now()
                    AND (payload->>'body_id' = $6
                         OR payload->>'rocket_id' = $7))
           ON CONFLICT (idempotency_key) DO NOTHING RETURNING id
         ), paid AS (
           UPDATE wallets SET propellant = propellant - $2, updated_at = now()
           WHERE user_id = $1 AND propellant >= $2 AND EXISTS (SELECT 1 FROM g)
           RETURNING propellant
         ), ticket AS (
           UPDATE event_state SET tickets = tickets - $3, updated_at = now()
           WHERE user_id = $1 AND tickets >= $3 AND EXISTS (SELECT 1 FROM paid)
           RETURNING tickets
         ), led AS (
           INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
           SELECT $1, 'credits', 0, 'test_launch', $6 WHERE EXISTS (SELECT 1 FROM ticket)
           RETURNING id
         ), wear AS (
           UPDATE user_rockets SET durability = GREATEST(0, durability - COALESCE(
                    (SELECT durability_wear FROM rocket_variants
                     WHERE id = user_rockets.variant_id), 5))
           WHERE id = $7::uuid AND user_id = $1 AND EXISTS (SELECT 1 FROM ticket)
           RETURNING id
         )
         SELECT (SELECT propellant FROM paid) AS propellant,
                (SELECT id FROM g) AS grant_id,
                CASE WHEN EXISTS (SELECT 1 FROM g)
                          AND (SELECT tickets FROM ticket) IS NULL
                     THEN fl_fail('test_launch_failed') ELSE 1 END AS ok`,
        [user.id, cost, ticketCost, JSON.stringify({
          body_id: bodyId, rocket_id: rocketId, mission_id: testMissionId,
          route, launched_at: now.toISOString(), eta_at: eta,
          speed_factor: speedFactor, duration_seconds: durationSec,
          propellant_cost: cost, ticket_cost: ticketCost,
          training_boost: trainingBoost,
          rocket_tier: int(rocket.tier),
          rocket_variant_id: rocket.variant_id ?? null,
          rocket_name_ko: rocket.variant_name_ko || rocket.rocket_name_ko,
          rocket_name_en: rocket.variant_name_en || rocket.rocket_name_en,
          is_discoverer: planet.discoverer_id === user.id,
          launch_site: launchSite, station_id: station?.id || null,
          station_name: station?.name || null,
        }), testLaunchKey, bodyId, rocketId]);
    } catch (e) {
      if (e.pgCode !== '22P02') throw e;
      paid = [];
    }
    if (!paid.length || paid[0].grant_id == null) {
      const again = await replayTestLaunch();
      if (again) return again;
      const activeNow = await sql(env,
        `SELECT payload->>'body_id' AS body_id, payload->>'rocket_id' AS rocket_id
         FROM reward_grants
         WHERE user_id = $1 AND source = 'test_launch'
           AND (payload->>'eta_at')::timestamptz > now()`, [user.id]);
      if (activeNow.some(r => r.body_id === bodyId)) {
        throw new HttpError(409, 'already_enroute',
          '이미 이 행성으로 항행 중인 로켓이 있습니다.');
      }
      if (activeNow.some(r => r.rocket_id === rocketId)) {
        throw new HttpError(409, 'rocket_unavailable',
          '항행 중인 로켓은 다시 발사할 수 없습니다.');
      }
      if (activeNow.length >= MAX_CONCURRENT_MISSIONS) {
        throw new HttpError(409, 'too_many_missions',
          `동시 항행은 최대 ${MAX_CONCURRENT_MISSIONS}건입니다.`);
      }
      if (!paid.length) {
        throw new HttpError(402, 'insufficient_propellant',
          `추진제 또는 탐사 티켓이 부족합니다. 추진제 필요: ${cost}`);
      }
      throw new HttpError(409, 'launch_in_progress',
        '발사가 처리 중입니다. 잠시 후 다시 확인해 주세요.');
    }
    if (station) {
      await sql(env, `UPDATE space_stations SET launches = launches + 1, updated_at = now()
                      WHERE id = $1`, [station.id]).catch(() => {});
    }
    return json({
      mission: { id: testMissionId, body_id: bodyId, body_name: planet.name,
        user_rocket_id: rocketId, status: 'enroute', route,
        rocket_tier: int(rocket.tier), rocket_variant_id: rocket.variant_id ?? null,
        rocket_name_ko: rocket.variant_name_ko || rocket.rocket_name_ko,
        rocket_name_en: rocket.variant_name_en || rocket.rocket_name_en,
        launched_at: now.toISOString(), eta_at: eta, arrived_at: null,
        distance_ly: num(planet.distance_ly), speed_factor: speedFactor,
        duration_seconds: durationSec, propellant_cost: cost,
        formula_version: FORMULA_VERSION, training_boost: trainingBoost, test_mode: true },
      training_boost: trainingBoost, test_mode: true,
      rank: null, rivals_enroute: 0, discoverer_bonus: discovererBonus > 1,
      voyage_event: voyage.event, launch_site: launchSite,
      station: station ? { id: station.id, name: station.name, level: station.level,
        region: stationRegionOf(station.region),
        speed_factor: stationFactor,
        base_speed_factor: stationSpeedFactor(station.level),
        time_cut_pct: Math.round((1 - 1 / stationFactor) * 100),
        base_time_cut_pct: stationTimeCutPct(station.level),
        separation_deg: stationSeparationDeg == null
          ? null : Math.round(stationSeparationDeg * 10) / 10,
        proximity_factor: stationProximity,
        proximity_cut_pct: stationProximityCutPct(stationSeparationDeg) } : null,
      voyage_sec: durationSec, planet_grade: planetGrade, tickets_spent: ticketCost,
      message: '테스트 세션 안에서만 표시되며 실계정 세계의 소유 기록에는 남지 않습니다. 로그아웃하거나 1시간 비활성 시 삭제됩니다.',
    }, 201);
  }

  // 로켓 잠금 + 추진제 차감 + 미션 생성 + 원장/연대기를 한 문장으로 원자 처리.
  // 어느 가드든 실패하면 전체가 롤백되어 로켓만 잠기거나 추진제만 빠지지 않는다.
  let mission;
  try {
    const inserted = await sql(env,
      `WITH locks AS (
         SELECT pg_advisory_xact_lock(hashtext('launch-user:' || $1::uuid::text)) AS a,
                pg_advisory_xact_lock(hashtext('body:' || $2::uuid::text)) AS b
       ), locked AS (
         UPDATE user_rockets SET status = 'enroute'
         WHERE EXISTS (SELECT 1 FROM locks)
           AND id = $3 AND user_id = $1 AND status = 'ready' AND durability > 0
           AND (cooldown_until IS NULL OR cooldown_until <= now())
           AND NOT EXISTS (SELECT 1 FROM rocket_listings
                           WHERE user_rocket_id = $3 AND status = 'active')
           AND NOT EXISTS (SELECT 1 FROM missions
                           WHERE user_id = $1 AND body_id = $2 AND status = 'enroute')
           AND (SELECT count(*) FROM missions
                WHERE user_id = $1 AND status = 'enroute') < ${MAX_CONCURRENT_MISSIONS}
           AND NOT EXISTS (SELECT 1 FROM claims
                           WHERE body_id = $2 AND owner_id IS NOT NULL)
           AND EXISTS (SELECT 1 FROM discoveries
                       WHERE body_id = $2
                         AND (window_ends_at <= now() OR discoverer_id = $1))
           AND (NOT $14::boolean OR NOT EXISTS (
                  SELECT 1 FROM missions WHERE user_id = $1))
         RETURNING id
       ), paid AS (
         UPDATE wallets SET propellant = propellant - $8, updated_at = now()
         WHERE user_id = $1 AND propellant >= $8 AND EXISTS (SELECT 1 FROM locked)
         RETURNING propellant
       ), ticket AS (
         UPDATE event_state SET tickets = tickets - $13, updated_at = now()
         WHERE user_id = $1 AND tickets >= $13 AND EXISTS (SELECT 1 FROM paid)
         RETURNING tickets
       ), mission AS (
         INSERT INTO missions (user_id, body_id, user_rocket_id, route, launched_at, eta_at,
                 distance_ly_snapshot, speed_factor_snapshot, route_factor,
                 propellant_cost, duration_seconds, formula_version, idempotency_key)
         SELECT $1, $2, $3, $4, now(),
                now() + ($9::double precision * interval '1 second'),
                $5, $6, $7, $8, $9, $10, $11 FROM ticket
         ON CONFLICT (user_id, idempotency_key) DO NOTHING
         RETURNING *
       ), claim_up AS (
         INSERT INTO claims (body_id, status)
         SELECT $2, 'contested' FROM mission
         ON CONFLICT (body_id) DO UPDATE
           SET status = CASE WHEN claims.owner_id IS NULL
                             THEN 'contested' ELSE claims.status END,
               updated_at = now()
         RETURNING body_id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'propellant', -($8::bigint), 'launch', id::text FROM mission
         UNION ALL
         SELECT $1, 'event_ticket', -($13::bigint), 'rare_launch', id::text FROM mission
         WHERE $13 > 0
         RETURNING id
       ), evt AS (
         INSERT INTO mission_events (mission_id, body_id, user_id, event_type, payload)
         SELECT id, $2, $1, 'launched', $12::jsonb FROM mission
         RETURNING id
       )
       SELECT m.*,
              CASE WHEN m.id IS NULL
                   THEN fl_fail('launch_failed') ELSE 1 END AS ok
       FROM (SELECT (SELECT id FROM mission) AS id) guard
       LEFT JOIN mission m ON m.id = guard.id`,
      [user.id, bodyId, rocketId, route, num(planet.distance_ly), speedFactor,
       rFactor, cost, durationSec, FORMULA_VERSION, idempotencyKey,
       JSON.stringify({ route, eta_at: eta, speed_factor: speedFactor,
                        training_boost: trainingBoost, ticket_cost: ticketCost,
                        planet_grade: planetGrade,
                        station_id: station?.id || null,
                        station_separation_deg: stationSeparationDeg,
                        station_proximity_factor: stationProximity }), ticketCost,
       trainingBoost]);
    mission = inserted[0];
  } catch (e) {
    if (e.pgCode !== '22P02' && e.pgCode !== '23505') throw e;
    // 동시 재시도(같은 키)면 기존 미션 반환, 그 외에는 사유를 다시 확인한다
    const dup = await sql(env,
      `SELECT m.*, b.name AS body_name FROM missions m
       JOIN celestial_bodies b ON b.id = m.body_id
       WHERE m.user_id = $1 AND m.idempotency_key = $2`, [user.id, idempotencyKey]);
    if (dup.length && dup[0].body_id === bodyId && dup[0].user_rocket_id === rocketId) {
      return json({ mission: missionOut(dup[0]), deduplicated: true });
    }
    const [planetNow, ownEnroute, enrouteCount, rocketNow, walletNow] = await sqlBatch(env, [
      { query: `SELECT c.owner_id, d.discoverer_id, d.window_ends_at
                FROM celestial_bodies b
                LEFT JOIN claims c ON c.body_id = b.id
                LEFT JOIN discoveries d ON d.body_id = b.id
                WHERE b.id = $1`, params: [bodyId] },
      { query: `SELECT count(*)::int AS n FROM missions
                WHERE user_id = $1 AND body_id = $2 AND status = 'enroute'`,
        params: [user.id, bodyId] },
      { query: `SELECT count(*)::int AS n FROM missions
                WHERE user_id = $1 AND status = 'enroute'`, params: [user.id] },
      { query: `SELECT ur.status, ur.cooldown_until,
                       EXISTS (SELECT 1 FROM rocket_listings rl
                               WHERE rl.user_rocket_id = ur.id AND rl.status = 'active') AS listed
                FROM user_rockets ur WHERE ur.id = $1 AND ur.user_id = $2`,
        params: [rocketId, user.id] },
      { query: `SELECT propellant FROM wallets WHERE user_id = $1`, params: [user.id] },
    ]);
    if (planetNow[0]?.owner_id) {
      throw new HttpError(409, 'already_claimed', '이미 탐사권이 확보된 행성입니다.');
    }
    if (planetNow[0] && new Date(planetNow[0].window_ends_at) > new Date()
        && planetNow[0].discoverer_id !== user.id) {
      throw new HttpError(403, 'discoverer_window', '발견자 전용 발사 윈도우입니다.');
    }
    if ((ownEnroute[0]?.n ?? 0) > 0) {
      throw new HttpError(409, 'already_enroute',
        '이미 이 행성으로 항행 중인 로켓이 있습니다.');
    }
    if ((enrouteCount[0]?.n ?? 0) >= MAX_CONCURRENT_MISSIONS) {
      throw new HttpError(409, 'too_many_missions',
        `동시 항행은 최대 ${MAX_CONCURRENT_MISSIONS}건입니다.`);
    }
    const rNow = rocketNow[0];
    if (!rNow || rNow.status !== 'ready' || rNow.listed
        || (rNow.cooldown_until && new Date(rNow.cooldown_until) > new Date())) {
      throw new HttpError(409, 'rocket_unavailable',
        '로켓이 준비되지 않았습니다 (항행 중이거나 쿨다운/거래소 등록 중).');
    }
    if ((int(walletNow[0]?.propellant) ?? 0) < cost) {
      throw new HttpError(402, 'insufficient_propellant', `추진제가 부족합니다. 필요: ${cost}`);
    }
    if (ticketCost > 0) {
      const tk = await sql(env,
        `SELECT tickets FROM event_state WHERE user_id = $1`, [user.id]).catch(() => []);
      if ((int(tk[0]?.tickets) ?? 0) < ticketCost) {
        throw new HttpError(409, 'no_tickets',
          `G${planetGrade} 희귀 행성 발사에는 탐사 티켓 ${ticketCost}장이 필요합니다. 발견·도착·출석으로 얻을 수 있습니다.`);
      }
    }
    throw new HttpError(409, 'launch_conflict', '발사가 겹쳤습니다. 다시 시도해 주세요.');
  }

  // 내가 처음 포착한 행성에 경쟁 로켓이 떴으면 발견자에게 바로 알린다
  if (planet.discoverer_id && planet.discoverer_id !== user.id) {
    await notify(env, {
      userId: planet.discoverer_id,
      kind: 'rival_launch',
      title: '경쟁 로켓이 발사되었습니다',
      body: `${user.name} 탐사대장님이 ${planetDisplayName(planet.name, planet.nickname)} 탐사권을 노리고 출발했습니다. 먼저 도착하시려면 서둘러 주세요.`,
      refId: bodyId,
      dedupeKey: `rival-launch:${mission.id}`,
    });
  }

  if (station) {
    await sql(env, `UPDATE space_stations SET launches = launches + 1, updated_at = now()
                    WHERE id = $1`, [station.id]).catch(() => {});
  }
  const rivals = await sql(env,
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE eta_at < $2::timestamptz)::int AS ahead
     FROM missions WHERE body_id = $1 AND status = 'enroute' AND id <> $3`,
    [bodyId, mission.eta_at || eta, mission.id]).catch(() => [{ n: 0, ahead: 0 }]);

  return json({
    mission: { ...missionOut(mission), body_name: planet.name, training_boost: trainingBoost,
      rocket_tier: int(rocket.tier), rocket_variant_id: rocket.variant_id ?? null,
      rocket_name_ko: rocket.variant_name_ko || rocket.rocket_name_ko,
      rocket_name_en: rocket.variant_name_en || rocket.rocket_name_en },
    training_boost: trainingBoost,
    rank: rivals[0].ahead + 1,
    rivals_enroute: rivals[0].n,
    discoverer_bonus: discovererBonus > 1,
    voyage_event: voyage.event,
    launch_site: launchSite,
    station: station ? { id: station.id, name: station.name, level: station.level,
        region: stationRegionOf(station.region),
      speed_factor: stationFactor,
      base_speed_factor: stationSpeedFactor(station.level),
      time_cut_pct: Math.round((1 - 1 / stationFactor) * 100),
      base_time_cut_pct: stationTimeCutPct(station.level),
      separation_deg: stationSeparationDeg == null
        ? null : Math.round(stationSeparationDeg * 10) / 10,
      proximity_factor: stationProximity,
      proximity_cut_pct: stationProximityCutPct(stationSeparationDeg) } : null,
    voyage_sec: durationSec,
    planet_grade: planetGrade,
    tickets_spent: ticketCost,
  }, 201);
}

// ───────────────────────── 내 행성 (my/*) ─────────────────────────
//
// 전부 requireUser(JWT)의 user.id만 쓴다. user_id 파라미터는 받지 않는다.
// 쿼리 빌더는 순수 함수로 분리해 PGlite 등에서 실제 SQL을 그대로 검증할 수 있게 한다.
// 커서용 _cursor_ts는 마이크로초까지 보존한 ISO 문자열 (응답에는 포함하지 않는다).
const CURSOR_TS = col =>
  `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** 내 미션이 걸린 행성부터 lazy settlement (오프라인 도착 반영) */
async function settleMyDueBodies(env, userId) {
  const dueBodies = await sql(env,
    `SELECT DISTINCT body_id FROM missions
     WHERE status = 'enroute' AND eta_at <= now()
       AND body_id IN (SELECT body_id FROM missions WHERE user_id = $1)`, [userId]);
  for (const b of dueBodies) {
    // 조회 경로가 정산 장애로 500이 되지 않게 한다. 다음 조회에서 재시도된다.
    await settleBody(env, b.body_id)
      .catch(e => console.error('settle my body failed', b.body_id, e.message));
  }
}

/** limit+1행을 받아 {page, next_cursor}로 자른다. idOf는 커서 id 추출 함수. */
function paginate(rows, limit, idOf) {
  const page = rows.slice(0, limit);
  const next_cursor = rows.length > limit && page.length
    ? encodeCursor({ ts: page[page.length - 1]._cursor_ts, id: idOf(page[page.length - 1]) })
    : null;
  return { page, next_cursor };
}

/**
 * 실측 카탈로그 수집 현황 (등급별): 카탈로그 총수 / 내 발견 / 내 보유.
 * 이론상 천체는 카탈로그가 무한하므로 수집률 분모에서 제외한다.
 */
export function collectionQuery(userId) {
  return {
    query: `SELECT g.grade,
              count(*)::int AS catalog,
              (count(d.body_id)::int
               + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
                   JOIN celestial_bodies tb ON tb.id::text = l.ref_id
                   WHERE l.user_id = $1 AND l.reason = 'test_discover'
                     AND tb.status = 'released'
                     AND (1 + (COALESCE(tb.rarity_score, 0) >= 15)::int
                       + (COALESCE(tb.rarity_score, 0) >= 22)::int + (COALESCE(tb.rarity_score, 0) >= 28)::int
                       + (COALESCE(tb.rarity_score, 0) >= 34)::int + (COALESCE(tb.rarity_score, 0) >= 40)::int
                       + (COALESCE(tb.rarity_score, 0) >= 46)::int + (COALESCE(tb.rarity_score, 0) >= 52)::int
                       + (COALESCE(tb.rarity_score, 0) >= 60)::int + (COALESCE(tb.rarity_score, 0) >= 70)::int
                       + (COALESCE(tb.rarity_score, 0) >= 76)::int + (COALESCE(tb.rarity_score, 0) >= 82)::int) = g.grade)
              ) AS discovered,
              (count(c.body_id)::int
               + (SELECT count(DISTINCT rg.payload->>'body_id')::int FROM reward_grants rg
                   JOIN celestial_bodies tb ON tb.id::text = rg.payload->>'body_id'
                   WHERE rg.user_id = $1 AND rg.source = 'test_launch'
                     AND (rg.payload->>'eta_at')::timestamptz <= now()
                     AND tb.status = 'released'
                     AND (1 + (COALESCE(tb.rarity_score, 0) >= 15)::int
                       + (COALESCE(tb.rarity_score, 0) >= 22)::int + (COALESCE(tb.rarity_score, 0) >= 28)::int
                       + (COALESCE(tb.rarity_score, 0) >= 34)::int + (COALESCE(tb.rarity_score, 0) >= 40)::int
                       + (COALESCE(tb.rarity_score, 0) >= 46)::int + (COALESCE(tb.rarity_score, 0) >= 52)::int
                       + (COALESCE(tb.rarity_score, 0) >= 60)::int + (COALESCE(tb.rarity_score, 0) >= 70)::int
                       + (COALESCE(tb.rarity_score, 0) >= 76)::int + (COALESCE(tb.rarity_score, 0) >= 82)::int) = g.grade)
              ) AS held
            FROM (SELECT b.id, ${GRADE_SQL} AS grade
                  FROM celestial_bodies b
                  WHERE b.origin = 'observed' AND b.status = 'released') g
            LEFT JOIN discoveries d ON d.body_id = g.id AND d.discoverer_id = $1
            LEFT JOIN claims c ON c.body_id = g.id AND c.owner_id = $1
            GROUP BY g.grade ORDER BY g.grade`,
    params: [userId],
  };
}
/** 등급별 행 → 수집률 요약 (빈 등급 채움, 비율은 % 소수 1자리) */
export function collectionOut(rows) {
  const byGrade = [];
  for (let grade = 1; grade <= 12; grade++) {
    const r = (rows || []).find(x => int(x.grade) === grade);
    byGrade.push({
      grade,
      catalog: int(r?.catalog) ?? 0,
      discovered: int(r?.discovered) ?? 0,
      held: int(r?.held) ?? 0,
    });
  }
  const sum = k => byGrade.reduce((a, g) => a + g[k], 0);
  const catalog = sum('catalog'), discovered = sum('discovered'), held = sum('held');
  const pct = n => (catalog ? Math.round((n / catalog) * 1000) / 10 : 0);
  return {
    catalog_total: catalog,
    discovered, held,
    discovered_pct: pct(discovered),
    held_pct: pct(held),
    by_grade: byGrade,
  };
}

export function mySummaryQueries(userId) {
  return [
    { query: `SELECT
                ((SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1)
                 + (SELECT count(DISTINCT ref_id)::int FROM ledger
                    WHERE user_id = $1 AND reason = 'test_discover')) AS discoveries_count,
                ((SELECT count(*)::int FROM claims WHERE owner_id = $1) + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = $1 AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now())) AS claims_count,
                ((SELECT count(*)::int FROM missions WHERE user_id = $1)
                 + (SELECT count(*)::int FROM ledger
                     WHERE user_id = $1 AND reason = 'test_launch')) AS missions_count,
                ((SELECT count(*)::int FROM missions WHERE user_id = $1 AND status = 'enroute')
                 + (SELECT count(*)::int FROM reward_grants
                     WHERE user_id = $1 AND source = 'test_launch'
                       AND (payload->>'eta_at')::timestamptz > now())) AS enroute_count,
                ((SELECT count(*)::int FROM missions WHERE user_id = $1 AND status = 'arrived_won')
                + (SELECT count(*)::int FROM reward_grants
                   WHERE user_id = $1 AND source = 'test_launch'
                     AND (payload->>'eta_at')::timestamptz <= now())) AS arrived_won_count,
                ((SELECT count(*)::int FROM discoveries d
                  LEFT JOIN claims c ON c.body_id = d.body_id
                  WHERE d.discoverer_id = $1 AND c.owner_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM missions m
                                    WHERE m.body_id = d.body_id AND m.user_id = $1
                                      AND m.status = 'enroute'))
                 + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
                     WHERE l.user_id = $1 AND l.reason = 'test_discover'
                       AND NOT EXISTS (SELECT 1 FROM reward_grants rg
                                        WHERE rg.user_id = $1
                                          AND rg.source = 'test_launch'
                                          AND rg.payload->>'body_id' = l.ref_id)))
                  AS unclaimed_discoveries_count,
                (SELECT tickets FROM event_state WHERE user_id = $1) AS event_tickets,
                (SELECT last_free_date FROM event_state WHERE user_id = $1) AS event_last_free_date,
                now() AS server_time`,
      params: [userId] },
    { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
      params: [userId] },
    collectionQuery(userId),
  ];
}

async function handleMySummary(request, env) {
  const user = await requireUser(request, env);
  // sqlBatch 1회 왕복 (lazy settlement는 my/missions·my/discoveries·my/claims가 수행)
  const [counts, wallets, collectionRows] = await sqlBatch(env, mySummaryQueries(user.id));
  const c = counts[0] || {};
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  return json({
    discoveries_count: int(c.discoveries_count) ?? 0,
    claims_count: int(c.claims_count) ?? 0,
    missions_count: int(c.missions_count) ?? 0,
    // 첫 항행 훈련 부스트 가능 여부 (표시용. 실제 판정은 발사 시 서버가 다시 한다)
    training_boost_available: (int(c.missions_count) ?? 0) === 0,
    collection: collectionOut(collectionRows),
    enroute_count: int(c.enroute_count) ?? 0,
    arrived_won_count: int(c.arrived_won_count) ?? 0,
    unclaimed_discoveries_count: int(c.unclaimed_discoveries_count) ?? 0,
    event_tickets: int(c.event_tickets) ?? 0,
    event_free_available: !c.event_last_free_date
      || String(c.event_last_free_date).slice(0, 10) < new Date().toISOString().slice(0, 10),
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant),
              event_tickets: int(c.event_tickets) ?? 0 },
    server_time: c.server_time,
  });
}

export function myDiscoveriesQuery(userId, { cursor = null, limit = 21 } = {}) {
  return {
    query: `SELECT b.*, d.discovered_at, d.window_ends_at, d.method,
              ${CURSOR_TS('d.discovered_at')} AS _cursor_ts,
              c.owner_id, c.claimed_at, c.status AS claim_status, c.nickname,
              op.name AS owner_name,
              mm.id AS my_mission_id, mm.status AS my_mission_status,
              mm.launched_at AS my_mission_launched_at, mm.eta_at AS my_mission_eta_at,
              mm.route AS my_mission_route,
              (SELECT count(*)::int FROM missions r
               WHERE r.body_id = d.body_id AND r.status = 'enroute') AS enroute_count,
              (SELECT count(*)::int FROM missions r
               WHERE r.body_id = d.body_id AND r.status = 'enroute' AND r.user_id <> $1) AS rival_count,
              (SELECT min(r.eta_at) FROM missions r
               WHERE r.body_id = d.body_id AND r.status = 'enroute' AND r.user_id <> $1) AS rival_eta_at
            FROM discoveries d
            JOIN celestial_bodies b ON b.id = d.body_id
            LEFT JOIN claims c ON c.body_id = d.body_id
            LEFT JOIN profiles op ON op.id = c.owner_id
            LEFT JOIN LATERAL (
              SELECT id, status, launched_at, eta_at, route FROM missions
              WHERE body_id = d.body_id AND user_id = $1
              ORDER BY (status = 'enroute') DESC, launched_at DESC, id DESC LIMIT 1
            ) mm ON true
            WHERE d.discoverer_id = $1
              AND ($2::timestamptz IS NULL OR (d.discovered_at, d.body_id) < ($2::timestamptz, $3::uuid))
            ORDER BY d.discovered_at DESC, d.body_id DESC
            LIMIT $4`,
    params: [userId, cursor?.ts ?? null, cursor?.id ?? null, limit],
  };
}

async function handleMyDiscoveries(request, env, url) {
  const user = await requireUser(request, env);
  const { limit, cursor } = parsePageParams(url.searchParams);
  if (isTestUser(user)) {
    // 테스트 발견은 discoveries 행을 만들지 않으므로 원장 마커로 목록을 구성한다
    const rows = await sql(env,
      `SELECT b.*, min(l.created_at) AS discovered_at,
              ${CURSOR_TS('min(l.created_at)')} AS _cursor_ts,
              (SELECT payload->>'nickname' FROM reward_grants
                WHERE idempotency_key = 'test-nickname:' || $1::uuid::text || ':' || b.id::text)
                AS nickname
       FROM ledger l JOIN celestial_bodies b ON b.id::text = l.ref_id
       WHERE l.user_id = $1 AND l.reason = 'test_discover'
         AND ($3::timestamptz IS NULL OR (l.created_at, b.id) < ($3::timestamptz, $4::uuid))
       GROUP BY b.id ORDER BY discovered_at DESC, b.id DESC LIMIT $2`,
      [user.id, limit + 1, cursor?.ts ?? null, cursor?.id ?? null]);
    const { page, next_cursor } = paginate(rows, limit, r => r.id);
    const launches = await sql(env,
      `SELECT payload FROM reward_grants
        WHERE user_id = $1 AND source = 'test_launch' ORDER BY created_at DESC`,
      [user.id]).catch(() => []);
    const byBody = new Map();
    for (const g of launches) {
      const pl = parseJsonObject(g.payload);
      if (pl.body_id && !byBody.has(pl.body_id)) byBody.set(pl.body_id, pl);
    }
    const serverTime = new Date().toISOString();
    return json({
      items: page.map(r => {
        const pl = byBody.get(r.id);
        const arrived = pl?.eta_at && new Date(pl.eta_at) <= new Date(serverTime);
        const windowEnds = new Date(new Date(r.discovered_at).getTime()
          + windowHours(r.rarity_tier) * 3600_000).toISOString();
        return {
          planet: planetOut(r),
          discovered_at: r.discovered_at,
          window_ends_at: windowEnds,
          window_open: new Date(windowEnds) > new Date(serverTime),
          method: null,
          claim_status: arrived ? 'claimed' : 'discovered_unclaimed',
          owner_id: arrived ? user.id : null,
          owner_name: arrived ? user.name : null, is_owner: !!arrived,
          claimed_at: arrived ? pl.eta_at : null, nickname: r.nickname || null,
          enroute_count: pl && !arrived ? 1 : 0, rival_count: 0, rival_eta_at: null,
          my_mission: pl ? { id: pl.mission_id,
            status: arrived ? 'arrived_won' : 'enroute', route: pl.route || null,
            launched_at: pl.launched_at, eta_at: pl.eta_at } : null,
          my_mission_status: pl ? (arrived ? 'arrived_won' : 'enroute') : null,
          test_mode: true,
        };
      }),
      next_cursor, server_time: serverTime,
    });
  }
  await settleMyDueBodies(env, user.id);
  const q = myDiscoveriesQuery(user.id, { cursor, limit: limit + 1 });
  const rows = await sql(env, q.query, q.params);
  const { page, next_cursor } = paginate(rows, limit, r => r.id);
  const serverTime = new Date().toISOString();
  return json({
    items: page.map(r => ({
      planet: planetOut(r),
      discovered_at: r.discovered_at,
      window_ends_at: r.window_ends_at,
      window_open: new Date(r.window_ends_at) > new Date(serverTime),
      method: r.method,
      claim_status: r.claim_status || 'discovered_unclaimed',
      owner_id: r.owner_id, owner_name: r.owner_name,
      is_owner: !!r.owner_id && r.owner_id === user.id,
      claimed_at: r.claimed_at, nickname: r.nickname,
      enroute_count: int(r.enroute_count),
      rival_count: int(r.rival_count) ?? 0, rival_eta_at: r.rival_eta_at || null,
      my_mission: r.my_mission_id ? {
        id: r.my_mission_id, status: r.my_mission_status, route: r.my_mission_route,
        launched_at: r.my_mission_launched_at, eta_at: r.my_mission_eta_at,
      } : null,
      my_mission_status: r.my_mission_status || null,
    })),
    next_cursor,
    server_time: serverTime,
  });
}

export function myClaimsQuery(userId, { cursor = null, limit = 21 } = {}) {
  return {
    query: `SELECT b.*, c.claimed_at, c.nickname, c.maintenance_due_at,
              c.status AS claim_status, c.outpost_level, c.outpost_theme, c.outpost_collected_at,
              ${CURSOR_TS('c.claimed_at')} AS _cursor_ts,
              d.discoverer_id, d.discovered_at, dp.name AS discoverer_name,
              fp.name AS first_arrival_name
            FROM claims c
            JOIN celestial_bodies b ON b.id = c.body_id
            LEFT JOIN discoveries d ON d.body_id = c.body_id
            LEFT JOIN profiles dp ON dp.id = d.discoverer_id
            LEFT JOIN profiles fp ON fp.id = c.first_arrival_id
            WHERE c.owner_id = $1
              AND ($2::timestamptz IS NULL OR (c.claimed_at, c.body_id) < ($2::timestamptz, $3::uuid))
            ORDER BY c.claimed_at DESC, c.body_id DESC
            LIMIT $4`,
    params: [userId, cursor?.ts ?? null, cursor?.id ?? null, limit],
  };
}

async function handleMyClaims(request, env, url) {
  const user = await requireUser(request, env);
  const { limit, cursor } = parsePageParams(url.searchParams);
  if (isTestUser(user)) {
    const rows = await sql(env,
      `SELECT b.*, (g.payload->>'eta_at')::timestamptz AS claimed_at,
              ${CURSOR_TS("(g.payload->>'eta_at')::timestamptz")} AS _cursor_ts,
              (SELECT payload->>'nickname' FROM reward_grants
                WHERE idempotency_key = 'test-nickname:' || $1::uuid::text || ':' || b.id::text)
                AS nickname,
              (SELECT min(l.created_at) FROM ledger l
                WHERE l.user_id = $1 AND l.reason = 'test_discover'
                  AND l.ref_id = b.id::text) AS discovered_at
         FROM reward_grants g
         JOIN celestial_bodies b ON b.id::text = g.payload->>'body_id'
        WHERE g.user_id = $1 AND g.source = 'test_launch'
          AND (g.payload->>'eta_at')::timestamptz <= now()
          AND ($3::timestamptz IS NULL
               OR ((g.payload->>'eta_at')::timestamptz, b.id) < ($3::timestamptz, $4::uuid))
        ORDER BY claimed_at DESC, b.id DESC LIMIT $2`,
      [user.id, limit + 1, cursor?.ts ?? null, cursor?.id ?? null]);
    const seen = new Set(); const uniq = [];
    for (const r of rows) { if (!seen.has(r.id)) { seen.add(r.id); uniq.push(r); } }
    const { page, next_cursor } = paginate(uniq, limit, r => r.id);
    return json({
      items: page.map(r => ({
        planet: planetOut(r),
        discoverer_id: user.id, discoverer_name: user.name, is_discoverer: true,
        discovered_at: r.discovered_at, first_arrival_name: user.name,
        claimed_at: r.claimed_at, nickname: r.nickname || null,
        maintenance_due_at: null, claim_status: 'claimed',
        outpost_level: 0, outpost: null, test_mode: true,
      })),
      next_cursor, server_time: new Date().toISOString(),
    });
  }
  await settleMyDueBodies(env, user.id);
  const q = myClaimsQuery(user.id, { cursor, limit: limit + 1 });
  const rows = await sql(env, q.query, q.params);
  const { page, next_cursor } = paginate(rows, limit, r => r.id);
  const bonusPct = await collectibleBonusFor(env, user.id);
  const opCount = await outpostCountFor(env, user.id);
  return json({
    items: page.map(r => ({
      planet: planetOut(r),
      discoverer_id: r.discoverer_id, discoverer_name: r.discoverer_name,
      is_discoverer: !!r.discoverer_id && r.discoverer_id === user.id,
      discovered_at: r.discovered_at,
      first_arrival_name: r.first_arrival_name,
      claimed_at: r.claimed_at,
      nickname: r.nickname,
      maintenance_due_at: r.maintenance_due_at,
      claim_status: r.claim_status,
      outpost_level: int(r.outpost_level),
      outpost: outpostOut(r, Date.now(), bonusPct,
        { outpostCount: opCount, signalGrade: signalGrade(r.rarity_score) }),
    })),
    next_cursor,
    server_time: new Date().toISOString(),
  });
}

export function myMissionsQuery(userId, { statuses = null, cursor = null, limit = 21 } = {}) {
  return {
    query: `SELECT m.*, b.name AS body_name, b.host_name, b.ra, b.dec,
              b.visual_seed, b.rarity_tier, b.origin, b.raw_json,
              b.radius_earth, b.eq_temp_k,
              ${CURSOR_TS('m.launched_at')} AS _cursor_ts,
              ur.tier AS rocket_tier, ur.variant_id AS rocket_variant_id,
              COALESCE(rv.name_ko, rd.name_ko) AS rocket_name_ko,
              COALESCE(rv.name_en, rd.name_en) AS rocket_name_en,
              d.discoverer_id, dp.name AS discoverer_name,
              c.owner_id, c.status AS claim_status, c.nickname, op.name AS owner_name,
              (SELECT count(*)::int FROM missions r
               WHERE r.body_id = m.body_id AND r.status = 'enroute' AND r.eta_at < m.eta_at) AS ahead,
              (SELECT count(*)::int FROM missions r
               WHERE r.body_id = m.body_id AND r.status = 'enroute' AND r.id <> m.id) AS rivals
            FROM missions m
            JOIN celestial_bodies b ON b.id = m.body_id
            JOIN user_rockets ur ON ur.id = m.user_rocket_id
            JOIN rocket_defs rd ON rd.tier = ur.tier
            LEFT JOIN rocket_variants rv ON rv.id = ur.variant_id
            LEFT JOIN discoveries d ON d.body_id = m.body_id
            LEFT JOIN profiles dp ON dp.id = d.discoverer_id
            LEFT JOIN claims c ON c.body_id = m.body_id
            LEFT JOIN profiles op ON op.id = c.owner_id
            WHERE m.user_id = $1
              AND ($2::text[] IS NULL OR m.status = ANY($2::text[]))
              AND ($3::timestamptz IS NULL OR (m.launched_at, m.id) < ($3::timestamptz, $4::uuid))
            ORDER BY m.launched_at DESC, m.id DESC
            LIMIT $5`,
    // statuses는 열거 검증된 값만 오므로 배열 리터럴 문자열로 안전하게 전달 (Neon HTTP 파라미터 호환)
    params: [userId, statuses ? `{${statuses.join(',')}}` : null,
             cursor?.ts ?? null, cursor?.id ?? null, limit],
  };
}

function missionItemOut(r, userId) {
  const raw = parseJsonObject(r.raw_json);
  return {
    ...missionOut(r),
    host_name: r.host_name, ra: num(r.ra), dec: num(r.dec),
    visual_seed: int(r.visual_seed), rarity_tier: r.rarity_tier,
    name_ko: raw.name_ko || null, type_ko: raw.type_ko || null,
    type_en: raw.type_en || null, region: raw.region || null,
    radius_earth: num(r.radius_earth), eq_temp_k: num(r.eq_temp_k),
    origin: r.origin || 'observed', is_theoretical: r.origin === 'theoretical',
    rocket_tier: int(r.rocket_tier), rocket_variant_id: r.rocket_variant_id ?? null,
    rocket_name_ko: r.rocket_name_ko, rocket_name_en: r.rocket_name_en,
    rank: r.status === 'enroute' ? int(r.ahead) + 1 : null,
    rivals_enroute: int(r.rivals),
    is_discoverer: !!r.discoverer_id && r.discoverer_id === userId,
    discoverer_name: r.discoverer_name,
    claim_status: r.claim_status || null, nickname: r.nickname || null,
    owner_id: r.owner_id, owner_name: r.owner_name,
  };
}

/**
 * GET /api/my/missions (paginated, limit 기본 20) 와
 * GET /api/missions (레거시, limit 기본 50) 공용. 둘 다 ?status=&limit=&cursor= 지원.
 * 응답은 {items, missions(같은 배열, 레거시 호환), next_cursor, server_time}.
 */
async function handleMissions(request, env, url, { paginated = false } = {}) {
  const user = await requireUser(request, env);
  const { limit, cursor } = parsePageParams(url.searchParams,
    { defaultLimit: paginated ? 20 : 50 });
  const statuses = parseMissionStatusParam(url.searchParams);
  await settleMyDueBodies(env, user.id);
  await reconcileGrants(env, 20);

  const q = myMissionsQuery(user.id, { statuses, cursor, limit: limit + 1 });
  const rows = await sql(env, q.query, q.params);
  const { page, next_cursor } = paginate(rows, limit, r => r.id);
  const items = page.map(r => missionItemOut(r, user.id));
  if (isTestUser(user)) {
    /* 테스트 발사는 missions 행이 없어 reward_grants 기록으로 목록을 구성한다.
       요약 enroute_count·항행 배너와 보관함 칩이 같은 근거를 보게 한다. */
    const grants = await sql(env,
      `SELECT g.payload, b.name AS body_name, b.host_name, b.ra, b.dec,
              b.visual_seed, b.rarity_tier, b.origin, b.distance_ly, b.raw_json,
              b.radius_earth, b.eq_temp_k,
              ng.payload->>'nickname' AS test_nickname
       FROM reward_grants g
       LEFT JOIN celestial_bodies b ON b.id::text = g.payload->>'body_id'
       LEFT JOIN reward_grants ng ON ng.user_id = g.user_id
         AND ng.source = 'test_nickname'
         AND ng.idempotency_key = 'test-nickname:' || g.user_id::text || ':' || (g.payload->>'body_id')
       WHERE g.user_id = $1 AND g.source = 'test_launch'
       ORDER BY g.created_at DESC LIMIT $2`,
      [user.id, limit]).catch(() => []);
    const nowMs = Date.now();
    for (const g of grants) {
      const pl = parseJsonObject(g.payload);
      const graw = parseJsonObject(g.raw_json);
      if (!pl.mission_id || items.some(m => m.id === pl.mission_id)) continue;
      const etaMs = new Date(pl.eta_at).getTime();
      const status = etaMs > nowMs ? 'enroute' : 'arrived_won';
      if (statuses && !statuses.includes(status)) continue;
      items.push({
        id: pl.mission_id, body_id: pl.body_id, body_name: g.body_name || null,
        host_name: g.host_name || null, ra: num(g.ra), dec: num(g.dec),
        visual_seed: int(g.visual_seed), rarity_tier: g.rarity_tier || null,
        name_ko: graw.name_ko || null, type_ko: graw.type_ko || null,
        type_en: graw.type_en || null, region: graw.region || null,
        radius_earth: num(g.radius_earth), eq_temp_k: num(g.eq_temp_k),
        origin: g.origin || 'observed', is_theoretical: g.origin === 'theoretical',
        user_rocket_id: pl.rocket_id || null,
        rocket_tier: pl.rocket_tier ?? null,
        rocket_variant_id: pl.rocket_variant_id ?? null,
        rocket_name_ko: pl.rocket_name_ko || null,
        rocket_name_en: pl.rocket_name_en || null,
        status, route: pl.route || null,
        launched_at: pl.launched_at || null, eta_at: pl.eta_at || null,
        arrived_at: status === 'enroute' ? null : (pl.eta_at || null),
        distance_ly: num(g.distance_ly), speed_factor: pl.speed_factor ?? null,
        duration_seconds: pl.duration_seconds ?? null,
        propellant_cost: pl.propellant_cost ?? null,
        training_boost: !!pl.training_boost, test_mode: true,
        rank: null, rivals_enroute: 0, is_discoverer: !!pl.is_discoverer,
        discoverer_name: pl.is_discoverer ? user.name : null,
        claim_status: status === 'arrived_won' ? 'claimed' : 'discovered_unclaimed',
        nickname: g.test_nickname || pl.nickname || null,
        owner_id: status === 'arrived_won' ? user.id : null,
        owner_name: status === 'arrived_won' ? user.name : null,
      });
    }
    items.sort((a, b) =>
      new Date(b.launched_at || 0) - new Date(a.launched_at || 0));
  }
  return json({
    items,
    missions: items,
    next_cursor,
    server_time: new Date().toISOString(),
  });
}

async function handleNickname(request, env, bodyId) {
  const user = await requireUser(request, env);
  rateLimit('nickname:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  if (!Object.prototype.hasOwnProperty.call(body, 'nickname')) {
    throw new HttpError(400, 'bad_nickname', '별칭을 입력해 주세요.');
  }
  const v = validateNickname(body.nickname);
  if (!v.ok) throw new HttpError(400, 'bad_nickname', v.error);
  if (isTestUser(user)) {
    // 테스트 세션 전용 별명: 실계정 세계 claims에는 쓰지 않는다
    const mine = await sql(env,
      `SELECT 1 FROM ledger WHERE user_id = $1 AND reason = 'test_discover'
         AND ref_id = $2 LIMIT 1`, [user.id, bodyId]);
    const disc = mine.length ? [] : await sql(env,
      `SELECT discoverer_id FROM discoveries WHERE body_id = $1`, [bodyId]);
    if (!mine.length && disc[0]?.discoverer_id !== user.id) {
      throw new HttpError(403, 'not_discoverer',
        '별칭은 탐사대 최초 포착자만 지을 수 있습니다.');
    }
    await sql(env,
      `INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
       VALUES ($1, 'test_nickname', $2::jsonb, $3, now())
       ON CONFLICT (idempotency_key)
       DO UPDATE SET payload = EXCLUDED.payload, applied_at = now()`,
      [user.id, JSON.stringify({ body_id: bodyId, nickname: v.nickname }),
       `test-nickname:${user.id}:${bodyId}`]);
    const detail = await planetDetail(env, bodyId, user.id, true);
    return json({ ok: true, test_mode: true, nickname: v.nickname,
      nickname_by: v.nickname ? user.name : null, ...detail,
      message: '테스트 세션 안에서만 표시되며 로그아웃하거나 1시간 비활성 시 삭제됩니다.' });
  }
  const rows = await sql(env,
    `SELECT d.discoverer_id, c.nickname AS prev_nickname
     FROM discoveries d LEFT JOIN claims c ON c.body_id = d.body_id
     WHERE d.body_id = $1`, [bodyId]);
  if (!rows.length) throw new HttpError(404, 'undiscovered', '아직 발견되지 않은 행성입니다.');
  if (rows[0].discoverer_id !== user.id) {
    throw new HttpError(403, 'not_discoverer', '별칭은 탐사대 최초 포착자만 지을 수 있습니다.');
  }
  if ((rows[0].prev_nickname || null) !== v.nickname) {
    await sqlBatch(env, [
      { query: `INSERT INTO claims (body_id, status, nickname)
                VALUES ($1,'discovered_unclaimed',$2)
                ON CONFLICT (body_id) DO UPDATE SET nickname = EXCLUDED.nickname, updated_at = now()`,
        params: [bodyId, v.nickname] },
      { query: `INSERT INTO mission_events (body_id, user_id, event_type, payload)
                VALUES ($1,$2,'nickname',$3::jsonb)`,
        params: [bodyId, user.id,
          JSON.stringify({ nickname: v.nickname, previous: rows[0].prev_nickname || null })] },
    ]);
  }
  const detail = await planetDetail(env, bodyId, user.id, isTestUser(user));
  return json({ ok: true, nickname: v.nickname, nickname_by: v.nickname ? user.name : null, ...detail });
}

async function handlePlanet(request, env, bodyId) {
  const user = await currentUser(request, env);
  if (!isTestUser(user)) await settleBody(env, bodyId).catch(() => {});
  const detail = await planetDetail(env, bodyId, user?.id || null, isTestUser(user));
  if (!detail) throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  return json(detail);
}

// 랭킹 정렬: 보유 행성 등급 가중 점수(score) 우선, 동점 시 보유 수 → 발견 → 도착 승리.
// score는 planetScore()의 SQL 미러(PLANET_SCORE_SQL) 합산: 등급 제곱, 이론 천체는 절반.
const LEADERBOARD_SQL = `
  WITH stats AS (
    SELECT p.id, p.name, p.created_at, p.title_id,
           ((SELECT count(*)::int FROM discoveries d WHERE d.discoverer_id = p.id)
            + (SELECT count(DISTINCT ref_id)::int FROM ledger WHERE user_id = p.id AND reason = 'test_discover')) AS discoveries,
           ((SELECT count(*)::int FROM claims c WHERE c.owner_id = p.id)
            + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now())) AS claims_held,
           ((SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
              FROM claims c JOIN celestial_bodies b ON b.id = c.body_id
             WHERE c.owner_id = p.id)
            + (SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
                FROM (SELECT DISTINCT payload->>'body_id' AS bid FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now()) tb
                JOIN celestial_bodies b ON b.id::text = tb.bid)) AS score,
           ((SELECT count(*)::int FROM missions m WHERE m.user_id = p.id AND m.status = 'arrived_won')
            + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now())) AS arrivals_won,
           (SELECT count(*)::int FROM user_rockets ur WHERE ur.user_id = p.id) AS rockets,
           (SELECT count(*)::int FROM user_telescopes ut WHERE ut.user_id = p.id) AS telescopes
    FROM profiles p
    WHERE __WORLD__
  ), ranked AS (
    SELECT *, ROW_NUMBER() OVER (
             ORDER BY __RANK_ORDER__
           )::int AS rank,
           COUNT(*) OVER ()::int AS total
    FROM stats
  )`;
function leaderboardOut(r) {
  return {
    rank: int(r.rank), id: r.id, name: r.name,
    score: int(r.score) ?? 0,
    discoveries: int(r.discoveries), claims_held: int(r.claims_held),
    arrivals_won: int(r.arrivals_won),
    rockets: int(r.rockets) ?? 0, telescopes: int(r.telescopes) ?? 0,
    title: titleOut(r.title_id),
  };
}
// 주간 리그: 이번 주(월요일 UTC 시작) 확보한 탐사권 점수 기준. 시즌 보상 예고와 함께 쓴다.
// 주 경계는 UTC 월요일. 점수는 이번 주 선착 승리(arrived_won) 기준이라
// 탐사권을 사고팔아 claimed_at을 옮겨 점수를 이전할 수 없다.
const WEEK_START_SQL = `(date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
const LEADERBOARD_WEEKLY_SQL = `
  WITH stats AS (
    SELECT p.id, p.name, p.created_at, p.title_id,
           ((SELECT count(*)::int FROM discoveries d WHERE d.discoverer_id = p.id
              AND d.discovered_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT ref_id)::int FROM ledger WHERE user_id = p.id AND reason = 'test_discover' AND created_at >= ${WEEK_START_SQL})) AS discoveries,
           ((SELECT count(*)::int FROM missions m WHERE m.user_id = p.id
              AND m.status = 'arrived_won' AND m.arrived_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now() AND (payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL})) AS claims_held,
           ((SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
              FROM missions m JOIN celestial_bodies b ON b.id = m.body_id
             WHERE m.user_id = p.id AND m.status = 'arrived_won'
               AND m.arrived_at >= ${WEEK_START_SQL})
            + (SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
                FROM (SELECT DISTINCT payload->>'body_id' AS bid FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now() AND (payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL}) tb
                JOIN celestial_bodies b ON b.id::text = tb.bid)) AS score,
           ((SELECT count(*)::int FROM missions m WHERE m.user_id = p.id AND m.status = 'arrived_won'
              AND m.arrived_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = p.id AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now() AND (payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL})) AS arrivals_won,
           (SELECT count(*)::int FROM user_rockets ur WHERE ur.user_id = p.id) AS rockets,
           (SELECT count(*)::int FROM user_telescopes ut WHERE ut.user_id = p.id) AS telescopes
    FROM profiles p
    WHERE __WORLD__
  ), ranked AS (
    SELECT *, ROW_NUMBER() OVER (
             ORDER BY __RANK_ORDER__
           )::int AS rank,
           COUNT(*) OVER ()::int AS total
    FROM stats
  )`;
function seasonInfoForMonday(monday) {
  const ends = new Date(monday.getTime() + 7 * 86400_000);
  return { week_start: monday.toISOString(), week_ends_at: ends.toISOString(),
           season: `S${monday.getUTCFullYear()}-W${String(Math.ceil(((monday - Date.UTC(monday.getUTCFullYear(),0,1)) / 86400_000 + 1) / 7)).padStart(2,'0')}` };
}
function weekMonday(nowMs) {
  const d = new Date(nowMs);
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday;
}
export function seasonInfo(nowMs = Date.now()) {
  return seasonInfoForMonday(weekMonday(nowMs));
}
/** 지난 주(정산 대상) 시즌 정보 */
export function previousSeasonInfo(nowMs = Date.now()) {
  const monday = weekMonday(nowMs);
  monday.setUTCDate(monday.getUTCDate() - 7);
  return seasonInfoForMonday(monday);
}

/**
 * 주간 리그 시즌 보상표 (상위 10명). 기존 예고 표시와 같은 금액이다.
 * 1위 3,000/300 · 2위 1,800/180 · 3위 1,200/120 · 4~10위 500/50 (크레딧/데이터 조각)
 */
export function seasonRewardForPlace(place) {
  const p = Math.trunc(Number(place));
  if (!Number.isInteger(p) || p < 1 || p > 10) return null;
  if (p === 1) return { credits: 3000, data_shards: 300 };
  if (p === 2) return { credits: 1800, data_shards: 180 };
  if (p === 3) return { credits: 1200, data_shards: 120 };
  return { credits: 500, data_shards: 50 };
}
export const SEASON_REWARD_PLACES = 10;

/**
 * 주간 시즌 이벤트 로테이션 (라이브옵스): 매주 월요일(UTC) 4종 순환.
 * 효과는 전부 서버 판정에 실제 반영되고 UI에 수치 그대로 공개한다.
 *  - signal_surge:      G7+ 신호 가중치 ×1.8
 *  - discovery_festival: 발견 보상(크레딧·조각) ×1.5
 *  - propellant_saving:  발사 추진제 비용 -30%
 *  - capture_boost:      포착 성공률 +5%p (상한 98% 유지)
 */
export const WEEKLY_EVENTS = [
  { id: 'signal_surge', name_ko: '신호 증폭 주간', name_en: 'Signal Surge Week',
    desc_ko: '고등급(7등급 이상) 신호 출현 가중치가 1.8배가 됩니다.',
    desc_en: 'High-grade (G7+) signal weight is multiplied by 1.8.' },
  { id: 'discovery_festival', name_ko: '발견 축제 주간', name_en: 'Discovery Festival Week',
    desc_ko: '행성 발견 보상이 1.5배가 됩니다.',
    desc_en: 'Planet discovery rewards are multiplied by 1.5.' },
  { id: 'propellant_saving', name_ko: '추진제 절약 주간', name_en: 'Propellant Saving Week',
    desc_ko: '로켓 발사 추진제 비용이 30% 줄어듭니다.',
    desc_en: 'Rocket launch propellant cost is reduced by 30%.' },
  { id: 'capture_boost', name_ko: '정밀 관측 주간', name_en: 'Precision Observation Week',
    desc_ko: '신호 포착 성공률이 5%p 오릅니다.',
    desc_en: 'Signal capture success rate increases by 5%p.' },
];
export function weeklyEvent(nowMs = Date.now()) {
  const monday = weekMonday(nowMs);
  const weekIndex = Math.floor(monday.getTime() / (7 * 86400_000));
  const ev = WEEKLY_EVENTS[((weekIndex % 4) + 4) % 4];
  const next = WEEKLY_EVENTS[(((weekIndex + 1) % 4) + 4) % 4];
  return { ...ev, ...seasonInfo(nowMs), next_event: { id: next.id, name_ko: next.name_ko, name_en: next.name_en } };
}

/**
 * 로켓 강화 (+0~+10): 단계당 경주 속도 +0.8% (총합 상한 1.52 유지),
 * 실패해도 단계 하락·파괴 없음. 성공률·비용은 UI에 전부 공개한다.
 * 비용은 재화 싱크 역할: 고단계일수록 가파르게 비싸진다.
 */
export const ENHANCE_MAX = 10;
export const ENHANCE_RATES = [1, 0.95, 0.9, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.25]; // +n→+n+1
export function enhanceCost(level, tier = 1) {
  const lv = Math.trunc(Number(level));
  if (!Number.isInteger(lv) || lv < 0 || lv >= ENHANCE_MAX) return null;
  const t = Math.min(6, Math.max(1, Math.trunc(Number(tier)) || 1));
  return {
    // 경제 수술 2차: 150×1.9^lv 는 +10 기대비용이 T1 32만으로 도달 불가능한
    // 벽이라 싱크로 작동하지 않았다. 180×1.55^lv 로 낮춰 중·고단계 시도가
    // 실제로 일어나게 한다 (T1 기대 약 7.3만, T6 약 25.6만 크레딧).
    credits: Math.round(180 * Math.pow(1.55, lv) * (1 + (t - 1) * 0.5)),
    data_shards: Math.round(25 * Math.pow(1.55, lv) * (1 + (t - 1) * 0.5)),
    rate: ENHANCE_RATES[lv],
  };
}
export function enhanceSpeedFactor(baseFactor, level) {
  const lv = Math.min(ENHANCE_MAX, Math.max(0, Math.trunc(Number(level)) || 0));
  return Math.min(1.52, (Number(baseFactor) || 1) * (1 + lv * 0.008));
}

/**
 * 신규 탐사대장 7일 정착 패키지: 출석 일수(누적) 기준으로 하루씩 해금.
 * 7일차에는 이벤트 티켓까지 줘서 두 번째 주 루프(뽑기·시즌)로 연결한다.
 */
export const ONBOARDING_DAYS = [
  { day: 1, credits: 1000, data_shards: 100, propellant: 1000, tickets: 2 },
  { day: 2, credits: 1000, data_shards: 120, propellant: 1000, tickets: 1 },
  { day: 3, credits: 1500, data_shards: 180, propellant: 1200, tickets: 2 },
  { day: 4, credits: 1500, data_shards: 220, propellant: 1200, tickets: 1 },
  { day: 5, credits: 2000, data_shards: 300, propellant: 1500, tickets: 2 },
  { day: 6, credits: 2000, data_shards: 360, propellant: 1500, tickets: 1 },
  { day: 7, credits: 4000, data_shards: 600, propellant: 2500, tickets: 5 },
];
export function onboardingState(attendanceDays, claimedDays = []) {
  const claimed = new Set(claimedDays);
  const days = Math.max(0, Math.trunc(Number(attendanceDays)) || 0);
  return ONBOARDING_DAYS.map(d => ({
    ...d, unlocked: days >= d.day, claimed: claimed.has(d.day),
    claimable: days >= d.day && !claimed.has(d.day),
  }));
}
/** 복귀 보상: 마지막 활동 후 7일 이상 지났으면 1회 (복귀일 기준 멱등). */
export const COMEBACK_REWARD = { credits: 3000, data_shards: 300, propellant: 2000, tickets: 5 };
export function comebackEligible(lastActiveMs, nowMs = Date.now()) {
  if (!Number.isFinite(lastActiveMs)) return false;
  return nowMs - lastActiveMs >= 7 * 86400_000;
}

/** 탐사단 이름/엠블럼/소개 검증 */
export const GUILD_EMBLEMS = ['star', 'comet', 'nebula', 'orbit', 'nova', 'eclipse'];
export const GUILD_CREATE_COST = 1000; // 크레딧 (스팸 방지 + 싱크)
export const GUILD_MAX_MEMBERS = 30;
export function validateGuildInput(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '탐사단 이름은 2~16자여야 합니다.' };
  }
  const name = cleanNameText(body.name, { min: 2, max: 16 });
  if (!name) return { ok: false, error: '탐사단 이름은 2~16자여야 합니다.' };
  if (/[<>&"'`\\/]/.test(name) || /https?:|www\./i.test(name)) {
    return { ok: false, error: '탐사단 이름에 사용할 수 없는 문자가 있습니다.' };
  }
  const lower = name.toLowerCase();
  if (NICKNAME_BANNED.some(w => lower.includes(w))) {
    return { ok: false, error: '사용할 수 없는 탐사단 이름입니다.' };
  }
  // 열거값: 생략하면 기본값, 있는데 틀리면 조용히 바꾸지 않고 거부
  if (body.emblem !== undefined && !GUILD_EMBLEMS.includes(body.emblem)) {
    return { ok: false, error: '탐사단 상징이 올바르지 않습니다.' };
  }
  const emblem = body.emblem || 'star';
  let motto = '';
  if (body.motto !== undefined && body.motto !== null) {
    if (typeof body.motto !== 'string' || hasUnsafeText(body.motto)) {
      return { ok: false, error: '소개에 사용할 수 없는 문자가 있습니다.' };
    }
    motto = body.motto.trim().replace(/\s+/g, ' ');
    if (graphemeLength(motto) > 60) {
      return { ok: false, error: '소개는 60자까지 쓸 수 있습니다.' };
    }
    if (/[<>&]/.test(motto)) return { ok: false, error: '소개에 사용할 수 없는 문자가 있습니다.' };
  }
  return { ok: true, name, emblem, motto };
}


/**
 * 지난 주 리그 순위 쿼리: 그 주 선착 승리(arrived_won) 행성의 등급 가중
 * 점수(planetScore) 합산. 이후 거래로 소유자가 바뀌어도 점수는 승자에게 남는다.
 * 동점은 확보 수 → 발견 → 도착 승리 순.
 * 점수가 0인 탐사대장은 보상 대상에서 제외한다.
 */
export function seasonRankingQuery(weekStartIso, weekEndsIso) {
  return {
    query: `WITH stats AS (
        SELECT p.id, p.name, p.created_at,
               (SELECT count(*)::int FROM discoveries d WHERE d.discoverer_id = p.id
                  AND d.discovered_at >= $1 AND d.discovered_at < $2) AS discoveries,
               (SELECT count(*)::int FROM missions m WHERE m.user_id = p.id
                  AND m.status = 'arrived_won'
                  AND m.arrived_at >= $1 AND m.arrived_at < $2) AS claims_held,
               (SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
                  FROM missions m JOIN celestial_bodies b ON b.id = m.body_id
                 WHERE m.user_id = p.id AND m.status = 'arrived_won'
                   AND m.arrived_at >= $1 AND m.arrived_at < $2) AS score,
               (SELECT count(*)::int FROM missions m WHERE m.user_id = p.id
                  AND m.status = 'arrived_won'
                  AND m.arrived_at >= $1 AND m.arrived_at < $2) AS arrivals_won
        FROM profiles p
        WHERE p.email NOT LIKE '%@test.first-light.invalid'
      )
      SELECT * FROM stats WHERE score > 0
      ORDER BY score DESC, claims_held DESC, discoveries DESC, arrivals_won DESC, created_at ASC
      LIMIT ${SEASON_REWARD_PLACES}`,
    params: [weekStartIso, weekEndsIso],
  };
}

// 정산 완료를 확인한 뒤에는 잠시 다시 묻지 않는다 (isolate 단위 캐시)
let seasonSettledCache = { weekStart: null, at: 0, info: null };

/**
 * 지난 주 리그 시즌 보상을 lazy 정산으로 자동 지급한다.
 * 리그 조회·내 정보 조회·크론에서 호출되며, season_rewards(주+유저 유일)와
 * reward_grants 멱등키, 알림 dedupe키로 몇 번을 돌려도 한 번만 지급된다.
 * 실패해도 호출한 API를 막지 않도록 여기서 오류를 삼키고 null을 돌려준다.
 * 반환: {season, week_start, week_ends_at, paid_count, newly_paid_count, already_settled}
 */
async function settleSeasonWeek(env, prev) {
  const done = await sql(env,
    `SELECT paid_count, settled_at FROM season_settlements WHERE week_start = $1`,
    [prev.week_start]);
  if (done.length && (int(done[0].paid_count) ?? 0) >= 0) {
    return { ...prev, paid_count: int(done[0].paid_count) ?? 0,
             newly_paid_count: 0, already_settled: true };
  }
  if (done.length) {
    const claimedAt = new Date(done[0].settled_at).getTime();
    if (Number.isFinite(claimedAt) && Date.now() - claimedAt < 10 * 60_000) {
      return { ...prev, paid_count: 0, newly_paid_count: 0,
               already_settled: false, in_progress: true };
    }
    const reclaimed = await sql(env,
      `UPDATE season_settlements SET settled_at = now()
       WHERE week_start = $1 AND paid_count < 0
         AND settled_at < now() - interval '10 minutes'
       RETURNING week_start`, [prev.week_start]);
    if (!reclaimed.length) {
      return { ...prev, paid_count: 0, newly_paid_count: 0,
               already_settled: false, in_progress: true };
    }
  } else {
    const claimed = await sql(env,
      `INSERT INTO season_settlements (week_start, season, paid_count)
       VALUES ($1,$2,-1) ON CONFLICT (week_start) DO NOTHING
       RETURNING week_start`, [prev.week_start, prev.season]);
    if (!claimed.length) {
      return { ...prev, paid_count: 0, newly_paid_count: 0,
               already_settled: false, in_progress: true };
    }
  }
  // ETA가 해당 주에 속하는데 아직 정산 안 된 도착을 먼저 정산한다.
  // 안 그러면 늦게 정산된 승리가 시즌 순위에 영구히 빠진다.
  for (let batch = 0; batch < 50; batch++) {
    const dueBodies = await sql(env,
      `SELECT DISTINCT body_id FROM missions
       WHERE status = 'enroute' AND eta_at >= $1 AND eta_at < $2 AND eta_at <= now()
       LIMIT 100`, [prev.week_start, prev.week_ends_at]);
    if (!dueBodies.length) break;
    for (const r of dueBodies) await settleBody(env, r.body_id);
    if (batch === 49) throw new Error('season_due_bodies_remaining');
  }
  const stillDue = await sql(env,
    `SELECT count(*)::int AS n FROM missions
     WHERE status = 'enroute' AND eta_at >= $1 AND eta_at < $2 AND eta_at <= now()`,
    [prev.week_start, prev.week_ends_at]);
  if ((stillDue[0]?.n ?? 0) > 0) throw new Error('season_due_bodies_remaining');
  const q = seasonRankingQuery(prev.week_start, prev.week_ends_at);
  const ranked = await sql(env, q.query, q.params);
  let newlyPaid = 0;
  for (let i = 0; i < ranked.length; i++) {
    const row = ranked[i];
    let place = i + 1;
    let reward = seasonRewardForPlace(place);
    const inserted = await sql(env,
      `INSERT INTO season_rewards (week_start, season, user_id, place, score, credits, data_shards)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (week_start, user_id) DO NOTHING
       RETURNING id`,
      [prev.week_start, prev.season, row.id, place, int(row.score) ?? 0,
       reward.credits, reward.data_shards]);
    if (inserted.length) {
      newlyPaid++;
    } else {
      // 이미 기록된 순위가 있으면 기록된 금액으로 지급한다 (순위 변동과 무관하게 일치)
      const recorded = await sql(env,
        `SELECT place, credits, data_shards FROM season_rewards
         WHERE week_start = $1 AND user_id = $2`, [prev.week_start, row.id]);
      if (recorded.length) {
        place = int(recorded[0].place) ?? place;
        reward = { credits: int(recorded[0].credits) ?? reward.credits,
                   data_shards: int(recorded[0].data_shards) ?? reward.data_shards };
      }
    }
    // 이미 기록만 있고 지급이 끊긴 경우에도 멱등키로 안전하게 이어서 지급한다
    await applyGrant(env, {
      userId: row.id, source: 'season_reward',
      payload: { credits: reward.credits, data_shards: reward.data_shards, propellant: 0, items: {} },
      key: `season-reward:${prev.week_start}:${row.id}`,
    });
    await notify(env, {
      userId: row.id,
      kind: 'season_reward',
      title: '주간 리그 시즌 보상이 도착했습니다',
      body: `지난 주 리그 ${place}위를 기록하셨습니다. 보상 크레딧 ${reward.credits.toLocaleString()}개와 데이터 조각 ${reward.data_shards.toLocaleString()}개를 지갑에 넣어 드렸습니다.`,
      refId: prev.season,
      dedupeKey: `season-reward:${prev.week_start}:${row.id}`,
    });
  }
  const paidRows = await sql(env,
    `SELECT count(*)::int AS n FROM season_rewards WHERE week_start = $1`,
    [prev.week_start]);
  const paidCount = paidRows[0]?.n ?? ranked.length;
  await sql(env,
    `INSERT INTO season_settlements (week_start, season, paid_count)
     VALUES ($1,$2,$3)
     ON CONFLICT (week_start) DO UPDATE
       SET paid_count = EXCLUDED.paid_count, settled_at = now()`,
    [prev.week_start, prev.season, paidCount]);
  return { ...prev, paid_count: paidCount,
           newly_paid_count: newlyPaid, already_settled: false };
}

async function settlePreviousSeason(env, nowMs = Date.now()) {
  const prev = previousSeasonInfo(nowMs);
  if (seasonSettledCache.weekStart === prev.week_start
      && nowMs - seasonSettledCache.at < 60_000) {
    return seasonSettledCache.info;
  }
  try {
    // 오래 조회가 없어도 지난 시즌 보상이 사라지지 않게 1년치까지 따라잡는다.
    // 이미 정산된 주는 season_settlements 조회 1회로 건너뛴다.
    let info = null;
    let newlyPaidTotal = 0;
    for (let back = 52; back >= 1; back--) {
      const week = previousSeasonInfo(nowMs - (back - 1) * 7 * 86400_000);
      const weekInfo = await settleSeasonWeek(env, week);
      newlyPaidTotal += weekInfo.newly_paid_count;
      if (back === 1) info = weekInfo;
    }
    info = { ...info, newly_paid_count: newlyPaidTotal };
    seasonSettledCache = { weekStart: prev.week_start, at: nowMs, info };
    return info;
  } catch (e) {
    console.error('season settlement failed', e.message);
    return null;
  }
}

/** GET /api/leaderboard?limit=&offset= — 기본 100, 상한 100(100건씩 더보기). total·has_more·me 포함.
 * 지난 주 시즌 정산은 응답을 막지 않고 백그라운드(waitUntil)로 돌린다.
 * 정산 조회 4회가 순차로 붙어 랭킹이 수 초씩 늦어지던 문제 방지. */
async function handleLeaderboard(request, env, url, ctx) {
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 100, maxLimit: 100 });
  const period = url.searchParams.get('period') || 'all';
  if (!['all', 'week'].includes(period))
    throw new HttpError(400, 'bad_period', '기간은 전체(all) 또는 이번 주(week) 중에서 골라 주세요.');
  const sort = url.searchParams.get('sort') || 'score';
  const RANK_ORDERS = {
    score: 'score DESC, claims_held DESC, discoveries DESC, arrivals_won DESC, rockets DESC, telescopes DESC, created_at ASC',
    held: 'claims_held DESC, score DESC, discoveries DESC, arrivals_won DESC, created_at ASC',
    found: 'discoveries DESC, score DESC, claims_held DESC, arrivals_won DESC, created_at ASC',
    won: 'arrivals_won DESC, score DESC, claims_held DESC, discoveries DESC, created_at ASC',
    rockets: 'rockets DESC, score DESC, claims_held DESC, discoveries DESC, created_at ASC',
    telescopes: 'telescopes DESC, score DESC, claims_held DESC, discoveries DESC, created_at ASC',
  };
  if (!RANK_ORDERS[sort])
    throw new HttpError(400, 'bad_sort', '정렬은 점수·보유 행성·발견·도착 승리·로켓·망원경 중에서 골라 주세요.');
  const user = await currentUser(request, env);
  const boardSql = (period === 'week' ? LEADERBOARD_WEEKLY_SQL : LEADERBOARD_SQL)
    .replace('__RANK_ORDER__', RANK_ORDERS[sort])
    .replace('__WORLD__', leaderboardScopeSql(user));
  // 지난 주 시즌 보상 lazy 정산: 캐시가 신선하면 그 값을, 아니면 백그라운드로 돌리고
  // 이번 응답에는 캐시된 값(없으면 null)만 실어 랭킹 조회를 막지 않는다.
  const prevWeek = previousSeasonInfo(Date.now());
  const seasonCacheFresh = seasonSettledCache.weekStart === prevWeek.week_start
    && Date.now() - seasonSettledCache.at < 60_000;
  let seasonPaid = seasonSettledCache.weekStart === prevWeek.week_start
    ? seasonSettledCache.info : null;
  if (!seasonCacheFresh && !isTestUser(user)) {
    const settle = settlePreviousSeason(env)
      .catch(e => console.error('season settlement failed', e.message));
    if (ctx?.waitUntil) ctx.waitUntil(settle);
    else seasonPaid = await settle; // ctx 없는 환경(테스트 등)에서는 기존처럼 기다린다
  }
  const [rows, meRows] = await Promise.all([
    sql(env, `${boardSql}
      SELECT * FROM ranked ORDER BY rank ASC LIMIT $1 OFFSET $2`, [limit + 1, offset]),
    user
      ? sql(env, `${boardSql} SELECT * FROM ranked WHERE id = $1`, [user.id])
      : Promise.resolve([]),
  ]);
  const page = rows.slice(0, limit);
  let total = rows.length ? int(rows[0].total)
    : (meRows.length ? int(meRows[0].total) : null);
  if (total === null) {
    const counts = await sql(env, `SELECT count(*)::int AS n FROM profiles p WHERE ${leaderboardScopeSql(user)}`);
    total = counts[0]?.n ?? 0;
  }
  return json({
    leaderboard: page.map(leaderboardOut),
    total,
    offset,
    limit,
    has_more: rows.length > limit,
    me: meRows.length ? leaderboardOut(meRows[0]) : null,
    period, sort,
    season: seasonInfo(),
    season_rewards: [
      { place: 1, reward: seasonRewardForPlace(1) },
      { place: 2, reward: seasonRewardForPlace(2) },
      { place: 3, reward: seasonRewardForPlace(3) },
      { place: 10, reward: seasonRewardForPlace(10) },
    ],
    season_rewards_paid: seasonPaid,
  });
}

async function handleAttendance(request, env) {
  const user = await requireUser(request, env);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const prev = await sql(env,
    `SELECT date, streak_count, total_count FROM attendance
     WHERE user_id = $1 ORDER BY date DESC LIMIT 1`, [user.id]);
  if (prev.length && String(prev[0].date).slice(0, 10) === today) {
    // 출석 기록 후 지급이 끊겼어도 멱등키로 복구한다
    await applyGrant(env, {
      userId: user.id, source: 'attendance',
      payload: { ...attendanceReward(int(prev[0].streak_count) || 1), items: {} },
      key: `attendance:${user.id}:${today}`,
    }).catch(() => {});
    await grantEventTickets(env, {
      userId: user.id, amount: 1, source: 'attendance',
      key: `event-ticket:attendance:${user.id}:${today}`,
    }).catch(() => {});
    return json({ claimed: false, streak: int(prev[0].streak_count), total: int(prev[0].total_count) });
  }
  const streak = prev.length && String(prev[0].date).slice(0, 10) === yesterday
    ? int(prev[0].streak_count) + 1 : 1;
  const total = (prev.length ? int(prev[0].total_count) : 0) + 1;
  const inserted = await sql(env,
    `INSERT INTO attendance (user_id, date, streak_count, total_count, reward_claimed)
     VALUES ($1,$2,$3,$4,true) ON CONFLICT (user_id, date) DO NOTHING RETURNING date`,
    [user.id, today, streak, total]);
  await applyGrant(env, {
    userId: user.id, source: 'attendance',
    payload: { ...attendanceReward(streak), items: {} },
    key: `attendance:${user.id}:${today}`,
  });
  await grantEventTickets(env, {
    userId: user.id, amount: 1, source: 'attendance',
    key: `event-ticket:attendance:${user.id}:${today}`,
  });
  return json({ claimed: inserted.length > 0, streak, total });
}

// ───────────────────────── 일일 관측 과제 ─────────────────────────

/** 오늘(UTC) 과제 진행도 + 수령 여부. 수령 기록은 reward_grants 멱등키가 원본이다. */
async function dailyState(env, userId) {
  const today = new Date().toISOString().slice(0, 10);
  const start = `${today}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + 86400_000).toISOString();
  const [counts, grants] = await sqlBatch(env, [
    { query: `SELECT
                ((SELECT count(*)::int FROM discoveries
                  WHERE discoverer_id = $1 AND discovered_at >= $2 AND discovered_at < $3)
                 + (SELECT count(*)::int FROM ledger
                     WHERE user_id = $1 AND reason = 'test_discover'
                       AND created_at >= $2 AND created_at < $3))
                  AS discover_planet,
                (SELECT count(*)::int FROM event_draws
                  WHERE user_id = $1 AND created_at >= $2 AND created_at < $3)
                  AS observe_event,
                ((SELECT count(*)::int FROM missions
                  WHERE user_id = $1 AND launched_at >= $2 AND launched_at < $3)
                 + (SELECT count(*)::int FROM ledger
                     WHERE user_id = $1 AND reason = 'test_launch'
                       AND created_at >= $2 AND created_at < $3))
                  AS launch_rocket`,
      params: [userId, start, end] },
    { query: `SELECT idempotency_key FROM reward_grants
              WHERE user_id = $1 AND source = 'daily_quest'
                AND idempotency_key LIKE $2`,
      params: [userId, `daily:${userId}:${today}:%`] },
  ]);
  const claimedIds = grants.map(g => String(g.idempotency_key).split(':').pop());
  return { date: today, quests: dailyQuestState(counts[0] || {}, claimedIds) };
}

async function handleDaily(request, env) {
  const user = await requireUser(request, env);
  const state = await dailyState(env, user.id);
  return json({ ...state, server_time: new Date().toISOString() });
}

/**
 * POST /api/daily/claim {quest_id}
 * 완료 판정은 서버 집계로 다시 하고, 지급은 reward_grants 멱등키로 한 번만 반영된다.
 * 이미 수령한 과제는 duplicate:true로 멱등하게 응답한다 (재지급 없음).
 */
async function handleDailyClaim(request, env) {
  const user = await requireUser(request, env);
  rateLimit('daily-claim:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  const def = typeof body.quest_id === 'string' ? dailyQuestDef(body.quest_id) : null;
  if (!def) throw new HttpError(400, 'bad_quest', '알 수 없는 과제입니다.');
  const state = await dailyState(env, user.id);
  const quest = state.quests.find(q => q.id === def.id);
  if (quest.claimed) {
    await applyGrant(env, {
      userId: user.id, source: 'daily_quest',
      payload: { ...def.reward, items: {} },
      key: `daily:${user.id}:${state.date}:${def.id}`,
    }).catch(() => {});
    return json({ claimed: false, duplicate: true, quest, ...state,
                  server_time: new Date().toISOString() });
  }
  if (!quest.completed) {
    throw new HttpError(409, 'quest_incomplete', '아직 완료하지 않은 과제입니다.');
  }
  await applyGrant(env, {
    userId: user.id, source: 'daily_quest',
    payload: { ...def.reward, items: {} },
    key: `daily:${user.id}:${state.date}:${def.id}`,
  });
  let after = await dailyState(env, user.id);
  // 올클리어 보너스: 오늘 과제를 전부 수령하면 추가 보상 (멱등)
  let allClearBonus = null;
  if (after.quests.length && after.quests.every(q => q.claimed)) {
    allClearBonus = { credits: 1000, data_shards: 100, propellant: 500 };
    await applyGrant(env, {
      userId: user.id, source: 'daily_all_clear',
      payload: { ...allClearBonus, items: {} },
      key: `daily-all:${user.id}:${state.date}`,
    }).catch(() => {});
  }
  const wallets = await sql(env,
    `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`, [user.id]);
  const w = wallets[0] || { credits: 0, data_shards: 0, propellant: 0 };
  return json({
    claimed: true, duplicate: false,
    quest: after.quests.find(q => q.id === def.id),
    reward: { ...def.reward }, all_clear_bonus: allClearBonus,
    ...after,
    wallet: { credits: int(w.credits), data_shards: int(w.data_shards), propellant: int(w.propellant) },
    server_time: new Date().toISOString(),
  });
}

async function teleportCount(env, userId) {
  const rows = await sql(env,
    `SELECT quantity FROM inventory WHERE user_id = $1 AND item_id = $2`,
    [userId, TELEPORT_ITEM_ID]);
  return rows.length ? int(rows[0].quantity) : 0;
}

async function handleTeleportBuy(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const key = body.idempotency_key;
  if (!validIdempotencyKey(key)) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  const grantKey = `teleport-buy:${user.id}:${key}`;
  const existing = await sql(env,
    `SELECT id FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
  if (existing.length) {
    return json({ ok: true, duplicate: true, teleport_cores: await teleportCount(env, user.id),
                  price: TELEPORT_PRICE });
  }
  const wallet = await sql(env,
    `SELECT credits, data_shards FROM wallets WHERE user_id = $1`, [user.id]);
  const credits = wallet.length ? int(wallet[0].credits) : 0;
  const shards = wallet.length ? int(wallet[0].data_shards) : 0;
  if (credits < TELEPORT_PRICE.credits || shards < TELEPORT_PRICE.data_shards) {
    throw new HttpError(409, 'insufficient_balance',
      `텔레포트 코어는 크레딧 ${TELEPORT_PRICE.credits.toLocaleString()} + 데이터 조각 ${TELEPORT_PRICE.data_shards.toLocaleString()}가 필요합니다. (보유 크레딧 ${credits.toLocaleString()} · 조각 ${shards.toLocaleString()})`);
  }
  // 원자적 단일 문장: 멱등 가드 + 잔액 조건부 차감 + 지급 + 원장이 함께 성립하거나 전부 무효
  let rows;
  try {
    rows = await sql(env,
    `WITH g AS (
       INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
       VALUES ($1,'teleport_buy',$2::jsonb,$3) ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id
     ), ded AS (
       UPDATE wallets SET credits = credits - $4, data_shards = data_shards - $5, updated_at = now()
       WHERE user_id = $1 AND credits >= $4 AND data_shards >= $5 AND EXISTS (SELECT 1 FROM g)
       RETURNING credits, data_shards
     ), inv AS (
       INSERT INTO inventory (user_id, item_id, quantity)
       SELECT $1, $6, 1 WHERE EXISTS (SELECT 1 FROM ded)
       ON CONFLICT (user_id, item_id)
       DO UPDATE SET quantity = inventory.quantity + 1
       RETURNING quantity
     ), led AS (
       INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1, 'credits', -($4::bigint), 'teleport_buy', $3 WHERE EXISTS (SELECT 1 FROM ded)
       UNION ALL
       SELECT $1, 'data_shards', -($5::bigint), 'teleport_buy', $3 WHERE EXISTS (SELECT 1 FROM ded)
       RETURNING id
     )
     SELECT (SELECT quantity FROM inv) AS quantity,
            (SELECT credits FROM ded) AS credits,
            (SELECT data_shards FROM ded) AS data_shards,
            CASE WHEN (SELECT quantity FROM inv) IS NULL
                 THEN fl_fail('buy_failed') ELSE 1 END AS ok`,
    [user.id, JSON.stringify({ price: TELEPORT_PRICE }), grantKey,
     TELEPORT_PRICE.credits, TELEPORT_PRICE.data_shards, TELEPORT_ITEM_ID]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    const dup = await sql(env,
      `SELECT id FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
    if (dup.length) {
      return json({ ok: true, duplicate: true,
                    teleport_cores: await teleportCount(env, user.id),
                    price: TELEPORT_PRICE });
    }
    throw new HttpError(409, 'insufficient_balance', '잔액이 부족합니다.');
  }
  await sql(env, `UPDATE reward_grants SET applied_at = now() WHERE idempotency_key = $1`,
    [grantKey]).catch(() => {});
  return json({ ok: true, teleport_cores: await teleportCount(env, user.id), price: TELEPORT_PRICE }, 201);
}

async function handleTeleportUse(request, env, missionId) {
  const user = await requireUser(request, env);
  if (isTestUser(user) && missionId.startsWith('test-')) {
    // 테스트 항행은 missions 행이 없어 reward_grants 기록으로 판정한다
    const grants = await sql(env,
      `SELECT idempotency_key, payload FROM reward_grants
       WHERE user_id = $1 AND source = 'test_launch'
         AND payload->>'mission_id' = $2 LIMIT 1`, [user.id, missionId]);
    if (!grants.length) {
      throw new HttpError(404, 'not_found', '항행을 찾을 수 없습니다.');
    }
    const pl = parseJsonObject(grants[0].payload);
    if (!pl.eta_at || new Date(pl.eta_at) <= new Date()) {
      throw new HttpError(409, 'not_enroute', '이미 도착했거나 종료된 항행에는 텔레포트를 쓸 수 없습니다.');
    }
    const cores = await teleportCount(env, user.id);
    if (cores <= 0) {
      throw new HttpError(409, 'no_teleport_core',
        `텔레포트 코어가 없습니다. 크레딧 ${TELEPORT_PRICE.credits.toLocaleString()} + 데이터 조각 ${TELEPORT_PRICE.data_shards.toLocaleString()}로 구매할 수 있습니다.`);
    }
    const nowIso = new Date().toISOString();
    const rows = await sql(env,
      `WITH dec AS (
         UPDATE inventory SET quantity = quantity - 1
         WHERE user_id = $1 AND item_id = $2 AND quantity > 0
         RETURNING quantity
       ), upd AS (
         UPDATE reward_grants
         SET payload = jsonb_set(payload, '{eta_at}', to_jsonb($4::text))
         WHERE idempotency_key = $3 AND EXISTS (SELECT 1 FROM dec)
         RETURNING id
       )
       SELECT (SELECT quantity FROM dec) AS remaining,
              (SELECT id FROM upd) AS grant_id`,
      [user.id, TELEPORT_ITEM_ID, grants[0].idempotency_key, nowIso]);
    if (rows[0]?.grant_id == null) {
      throw new HttpError(409, 'no_teleport_core', '텔레포트 코어가 없습니다.');
    }
    const planetRows = await sql(env,
      `SELECT name FROM celestial_bodies WHERE id = $1`, [pl.body_id]).catch(() => []);
    return json({
      ok: true, teleported: true, mission_id: missionId, body_id: pl.body_id,
      planet_name: planetRows[0]?.name || null, status: 'arrived_won',
      arrival_rank: 1, won: true, test_mode: true,
      teleport_cores: int(rows[0].remaining) ?? 0,
    });
  }
  if (!UUID_RE.test(missionId)) {
    throw new HttpError(404, 'not_found', '항행을 찾을 수 없습니다.');
  }
  // 원자적: 항행 중 미션 + 코어 보유일 때만 소모하고 eta를 지금으로 당긴다.
  let rows;
  try {
    rows = await sql(env,
    `WITH lock AS (
       SELECT pg_advisory_xact_lock(hashtext('body:' ||
         (SELECT body_id::text FROM missions WHERE id = $3))) AS v
     ), dec AS (
       UPDATE inventory SET quantity = quantity - 1
       WHERE EXISTS (SELECT 1 FROM lock)
         AND user_id = $1 AND item_id = $2 AND quantity > 0
         AND EXISTS (SELECT 1 FROM missions m
                     WHERE m.id = $3 AND m.user_id = $1 AND m.status = 'enroute'
                       AND m.eta_at > now()
                       AND NOT EXISTS (SELECT 1 FROM claims c
                                       WHERE c.body_id = m.body_id
                                         AND c.owner_id IS NOT NULL))
       RETURNING quantity
     ), upd AS (
       UPDATE missions SET eta_at = now()
       WHERE id = $3 AND user_id = $1 AND status = 'enroute' AND eta_at > now()
         AND EXISTS (SELECT 1 FROM dec)
         AND NOT EXISTS (SELECT 1 FROM claims c
                         WHERE c.body_id = missions.body_id AND c.owner_id IS NOT NULL)
       RETURNING id, body_id, eta_at
     )
     SELECT (SELECT quantity FROM dec) AS remaining,
            (SELECT body_id FROM upd) AS body_id,
            (SELECT eta_at FROM upd) AS eta_at,
            CASE WHEN (SELECT quantity FROM dec) IS NOT NULL
                      AND (SELECT body_id FROM upd) IS NULL
                 THEN fl_fail('teleport_failed') ELSE 1 END AS ok`,
    [user.id, TELEPORT_ITEM_ID, missionId]);
  } catch (e) {
    // 코어만 소모되고 eta가 안 당겨지는 경우 문장 전체 롤백
    if (e.pgCode !== '22P02') throw e;
    rows = [{}];
  }
  const r = rows[0] || {};
  if (r.body_id == null) {
    const m = await sql(env,
      `SELECT m.status, m.eta_at, c.owner_id FROM missions m
       LEFT JOIN claims c ON c.body_id = m.body_id
       WHERE m.id = $1 AND m.user_id = $2`, [missionId, user.id]);
    if (!m.length) throw new HttpError(404, 'not_found', '항행을 찾을 수 없습니다.');
    if (m[0].status !== 'enroute' || new Date(m[0].eta_at) <= new Date()) {
      throw new HttpError(409, 'not_enroute', '이미 도착했거나 종료된 항행에는 텔레포트를 쓸 수 없습니다.');
    }
    if (m[0].owner_id) {
      throw new HttpError(409, 'already_claimed',
        '이미 탐사권이 확보된 행성이라 텔레포트를 쓰지 않았습니다.');
    }
    throw new HttpError(409, 'no_teleport_core',
      `텔레포트 코어가 없습니다. 크레딧 ${TELEPORT_PRICE.credits.toLocaleString()} + 데이터 조각 ${TELEPORT_PRICE.data_shards.toLocaleString()}로 구매할 수 있습니다.`);
  }
  await sql(env,
    `INSERT INTO mission_events (mission_id, body_id, user_id, event_type, payload)
     VALUES ($1,$2,$3,'teleport',$4::jsonb)`,
    [missionId, r.body_id, user.id, JSON.stringify({ item_id: TELEPORT_ITEM_ID })]).catch(() => {});
  // 사용 시점 기준 도착 판정: eta=now인 이 미션이 기존 경쟁 미션보다 먼저면 선착
  await settleBody(env, r.body_id);
  const after = await sql(env,
    `SELECT m.status, b.name AS planet_name,
            (SELECT count(*)::int FROM missions x
             WHERE x.body_id = m.body_id AND x.status IN ('arrived_won','arrived_lost')
               AND x.eta_at < m.eta_at) + 1 AS arrival_rank
     FROM missions m JOIN celestial_bodies b ON b.id = m.body_id WHERE m.id = $1`, [missionId]);
  const a = after[0] || {};
  return json({
    ok: true, teleported: true, mission_id: missionId, body_id: r.body_id,
    planet_name: a.planet_name, status: a.status,
    arrival_rank: a.arrival_rank == null ? null : int(a.arrival_rank),
    won: a.status === 'arrived_won',
    teleport_cores: int(r.remaining) ?? 0,
  });
}

// ───────────────────────── 업적 · 칭호 · 세트 수집 ─────────────────────────
// 소유욕 시스템: 진행도는 기존 기록에서 서버가 집계하고, 보상 수령만
// user_achievements에 남긴다 (멱등). 칭호는 업적 해금 후 장착할 수 있다.
export const ACHIEVEMENTS = [
  { id:'first_discovery', kind:'discoveries', target:1, name_ko:'첫 빛', name_en:'First Light',
    desc_ko:'행성 1개 발견', desc_en:'Discover 1 planet', title_ko:'첫 빛의 탐사대장', title_en:'Captain of First Light',
    reward:{ credits:100, data_shards:10 } },
  { id:'discover_10', kind:'discoveries', target:10, name_ko:'신호 사냥꾼', name_en:'Signal Hunter',
    desc_ko:'행성 10개 발견', desc_en:'Discover 10 planets', title_ko:'신호 사냥꾼', title_en:'Signal Hunter',
    reward:{ credits:400, data_shards:60 } },
  { id:'discover_50', kind:'discoveries', target:50, name_ko:'우주 개척자', name_en:'Space Pioneer',
    desc_ko:'행성 50개 발견', desc_en:'Discover 50 planets', title_ko:'우주 개척자', title_en:'Space Pioneer',
    reward:{ credits:1500, data_shards:250 } },
  { id:'first_claim', kind:'claims', target:1, name_ko:'첫 발자국', name_en:'First Step',
    desc_ko:'탐사권 1개 확보', desc_en:'Hold 1 claim', title_ko:'첫 발자국의 주인공', title_en:'First to Arrive',
    reward:{ credits:200, data_shards:20 } },
  { id:'claim_10', kind:'claims', target:10, name_ko:'행성 수집가', name_en:'World Collector',
    desc_ko:'탐사권 10개 동시 보유', desc_en:'Hold 10 claims at once', title_ko:'행성 수집가', title_en:'World Collector',
    reward:{ credits:1200, data_shards:200 } },
  { id:'win_10', kind:'wins', target:10, name_ko:'선착의 달인', name_en:'Race Master',
    desc_ko:'도착 승리 10회', desc_en:'Win 10 arrival races', title_ko:'선착의 달인', title_en:'Race Master',
    reward:{ credits:1000, propellant:500 } },
  { id:'rare_discovery', kind:'rare_discoveries', target:1, name_ko:'희귀 신호 포착', name_en:'Rare Signal',
    desc_ko:'7등급 이상 행성 발견', desc_en:'Discover a grade 7+ planet', title_ko:'희귀 신호의 주인', title_en:'Keeper of Rare Signals',
    reward:{ credits:600, data_shards:100 } },
  { id:'legendary_discovery', kind:'legendary_discoveries', target:1, name_ko:'전설을 보다', name_en:'Legend Witnessed',
    desc_ko:'전설 등급 행성 발견', desc_en:'Discover a legendary planet', title_ko:'전설을 본 자', title_en:'Witness of Legends',
    reward:{ credits:3000, data_shards:500 } },
  { id:'streak_7', kind:'streak', target:7, name_ko:'꾸준한 관측자', name_en:'Steady Observer',
    desc_ko:'연속 출석 7일', desc_en:'7-day attendance streak', title_ko:'꾸준한 관측자', title_en:'Steady Observer',
    reward:{ credits:500, data_shards:50 } },
  { id:'streak_30', kind:'streak', target:30, name_ko:'밤하늘의 수호자', name_en:'Guardian of the Night Sky',
    desc_ko:'연속 출석 30일', desc_en:'30-day attendance streak', title_ko:'밤하늘의 수호자', title_en:'Guardian of the Night Sky',
    reward:{ credits:2500, data_shards:300 } },
  { id:'outpost_3', kind:'outpost_max', target:3, name_ko:'전초기지 건설자', name_en:'Outpost Builder',
    desc_ko:'전초기지 3단계 달성', desc_en:'Reach outpost level 3', title_ko:'전초기지 건설자', title_en:'Outpost Builder',
    reward:{ credits:800, data_shards:120 } },
  // 세트 수집: 발견 방식·희귀도·섹터 세트 완성
  { id:'set_methods', kind:'set_methods', target:3, name_ko:'관측 방식 마스터', name_en:'Method Master',
    desc_ko:'서로 다른 발견 방식 3종으로 행성 발견', desc_en:'Discover planets via 3 different methods',
    title_ko:'관측 방식 마스터', title_en:'Method Master', reward:{ credits:700, data_shards:100 } },
  { id:'set_rarities', kind:'set_rarities', target:4, name_ko:'등급 수집 완성', name_en:'Full Spectrum',
    desc_ko:'일반·희귀·에픽·전설 전 등급 발견', desc_en:'Discover every rarity tier',
    title_ko:'전 등급 수집가', title_en:'Full-Spectrum Collector', reward:{ credits:2000, data_shards:400 } },
  { id:'set_sectors', kind:'set_sectors', target:3, name_ko:'섹터 탐험가', name_en:'Sector Explorer',
    desc_ko:'서로 다른 섹터 3곳에서 발견', desc_en:'Discover in 3 different sectors',
    title_ko:'섹터 탐험가', title_en:'Sector Explorer', reward:{ credits:900, data_shards:150 } },
  { id:'set_theoretical', kind:'theoretical_discoveries', target:5, name_ko:'이론의 개척자', name_en:'Theory Pioneer',
    desc_ko:'이론상 천체 5개 발견', desc_en:'Discover 5 theoretical bodies',
    title_ko:'이론의 개척자', title_en:'Theory Pioneer', reward:{ credits:800, data_shards:160 } },
];
export const achievementDef = id => ACHIEVEMENTS.find(a => a.id === id) || null;
export function achievementState(def, progress, claimedIds) {
  const p = Math.max(0, Math.min(def.target, Number(progress?.[def.kind]) || 0));
  return { ...def, progress: p, completed: p >= def.target,
           claimed: claimedIds.includes(def.id) };
}
async function achievementProgress(env, userId) {
  const rows = await sql(env, `SELECT
    ((SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1)
     + (SELECT count(DISTINCT ref_id)::int FROM ledger
         WHERE user_id = $1 AND reason = 'test_discover')) AS discoveries,
    (SELECT count(*)::int FROM claims WHERE owner_id = $1) AS claims,
    (SELECT count(*)::int FROM missions WHERE user_id = $1 AND status = 'arrived_won') AS wins,
    ((SELECT count(*)::int FROM discoveries d JOIN celestial_bodies b ON b.id = d.body_id
      WHERE d.discoverer_id = $1 AND b.rarity_score >= 52)
     + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover' AND b.rarity_score >= 52)) AS rare_discoveries,
    ((SELECT count(*)::int FROM discoveries d JOIN celestial_bodies b ON b.id = d.body_id
      WHERE d.discoverer_id = $1 AND b.rarity_tier = 'legendary')
     + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover' AND b.rarity_tier = 'legendary')) AS legendary_discoveries,
    ((SELECT count(*)::int FROM discoveries d JOIN celestial_bodies b ON b.id = d.body_id
      WHERE d.discoverer_id = $1 AND b.origin = 'theoretical')
     + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover' AND b.origin = 'theoretical')) AS theoretical_discoveries,
    (SELECT count(DISTINCT discovery_method)::int FROM (
       SELECT b.discovery_method FROM discoveries d
         JOIN celestial_bodies b ON b.id = d.body_id WHERE d.discoverer_id = $1
       UNION SELECT b.discovery_method FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover') x
      WHERE discovery_method IS NOT NULL) AS set_methods,
    (SELECT count(DISTINCT rarity_tier)::int FROM (
       SELECT b.rarity_tier FROM discoveries d
         JOIN celestial_bodies b ON b.id = d.body_id WHERE d.discoverer_id = $1
       UNION SELECT b.rarity_tier FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover') x) AS set_rarities,
    (SELECT count(DISTINCT sector_id)::int FROM (
       SELECT b.sector_id FROM discoveries d
         JOIN celestial_bodies b ON b.id = d.body_id WHERE d.discoverer_id = $1
       UNION SELECT b.sector_id FROM ledger l
         JOIN celestial_bodies b ON b.id::text = l.ref_id
         WHERE l.user_id = $1 AND l.reason = 'test_discover') x) AS set_sectors,
    (SELECT COALESCE(max(streak_count),0)::int FROM attendance WHERE user_id = $1) AS streak,
    (SELECT COALESCE(max(outpost_level),0)::int FROM claims WHERE owner_id = $1) AS outpost_max`,
    [userId]);
  return rows[0] || {};
}
async function achievementsPayload(env, userId) {
  const [progress, claimed, profiles] = await Promise.all([
    achievementProgress(env, userId),
    sql(env, `SELECT achievement_id, claimed_at FROM user_achievements WHERE user_id = $1`, [userId]),
    sql(env, `SELECT title_id FROM profiles WHERE id = $1`, [userId]),
  ]);
  const claimedIds = claimed.map(r => r.achievement_id);
  const list = ACHIEVEMENTS.map(def => ({
    ...achievementState(def, progress, claimedIds),
    claimed_at: claimed.find(r => r.achievement_id === def.id)?.claimed_at || null,
  }));
  const titleId = profiles[0]?.title_id || null;
  const titleDef = titleId ? achievementDef(titleId) : null;
  return {
    achievements: list,
    claimable: list.filter(a => a.completed && !a.claimed).length,
    title: titleDef ? { id: titleDef.id, title_ko: titleDef.title_ko, title_en: titleDef.title_en } : null,
  };
}
async function walletOut(env, userId) {
  const rows = await sql(env,
    `SELECT w.credits, w.data_shards, w.propellant,
            COALESCE(es.tickets, 0) AS event_tickets
     FROM wallets w LEFT JOIN event_state es ON es.user_id = w.user_id
     WHERE w.user_id = $1`, [userId]);
  const w = rows[0] || { credits: 0, data_shards: 0, propellant: 0, event_tickets: 0 };
  return { credits: int(w.credits) ?? 0, data_shards: int(w.data_shards) ?? 0,
           propellant: int(w.propellant) ?? 0,
           event_tickets: int(w.event_tickets) ?? 0 };
}
async function handleAchievements(request, env) {
  const user = await requireUser(request, env);
  return json({ ...await achievementsPayload(env, user.id), server_time: new Date().toISOString() });
}
async function handleAchievementClaim(request, env) {
  const user = await requireUser(request, env);
  rateLimit('achievement-claim:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  const def = typeof body.achievement_id === 'string' ? achievementDef(body.achievement_id) : null;
  if (!def) throw new HttpError(400, 'bad_achievement', '알 수 없는 업적입니다.');
  const already = await sql(env,
    `SELECT 1 FROM user_achievements WHERE user_id = $1 AND achievement_id = $2`,
    [user.id, def.id]);
  if (!already.length) {
    const progress = await achievementProgress(env, user.id);
    const state = achievementState(def, progress, []);
    if (!state.completed)
      throw new HttpError(409, 'not_completed', '아직 달성하지 못한 업적입니다.');
  }
  const inserted = await sql(env,
    `INSERT INTO user_achievements (user_id, achievement_id) VALUES ($1,$2)
     ON CONFLICT DO NOTHING RETURNING achievement_id`, [user.id, def.id]);
  // 기록 후 지급이 끊긴 경우에도 멱등키로 복구 (이미 지급됐으면 무효)
  await applyGrant(env, { userId: user.id, source: 'achievement',
    payload: { ...def.reward, items: {} }, key: `achievement:${user.id}:${def.id}` });
  return json({ claimed: inserted.length > 0, duplicate: inserted.length === 0,
    reward: def.reward, wallet: user ? await walletOut(env, user.id) : null,
    ...await achievementsPayload(env, user.id) });
}
async function handleTitleEquip(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  if (body.title_id !== undefined && body.title_id !== null
      && typeof body.title_id !== 'string') {
    throw new HttpError(400, 'bad_title', '알 수 없는 칭호입니다.');
  }
  const titleId = typeof body.title_id === 'string' && body.title_id ? body.title_id : null;
  if (titleId) {
    const def = achievementDef(titleId);
    if (!def) throw new HttpError(400, 'bad_title', '알 수 없는 칭호입니다.');
    const rows = await sql(env,
      `SELECT 1 FROM user_achievements WHERE user_id = $1 AND achievement_id = $2`,
      [user.id, titleId]);
    if (!rows.length)
      throw new HttpError(403, 'title_locked', '업적 보상을 수령해야 칭호를 장착할 수 있습니다.');
  }
  await sql(env, `UPDATE profiles SET title_id = $2 WHERE id = $1`, [user.id, titleId]);
  return json({ ok: true, ...await achievementsPayload(env, user.id) });
}

// ───────────────────────── 전초기지 개발 ─────────────────────────
// 단계 0~5. 업그레이드 비용·시간당 생산량·유지비는 아래 표가 단일 출처다.
// 생산 자원은 최대 12시간까지 쌓이고, 수령 시 서버가 경과 시간을 계산한다.
//
// 경제 수술 2차 (2026-12-23, docs/ECONOMY.md):
//  - 생산량 하향: L5 210→80크레딧/시간. 기존에는 L5 한 곳이 하루 5,040을
//    찍어내 투자금(누적 20,100) 회수가 4일이었다. 이제 순생산 기준 약 14일.
//  - 유지비 도입: 단계별 일일 유지비를 수령 시점에 생산량에서 차감한다
//    (지갑에서 직접 빼지 않으므로 빚·마이너스 잔액이 생기지 않는다).
//    유지비는 보유 전초기지 수(3곳 초과분 +12%/곳, 최대 ×2.5)와
//    행성 신호 등급(0.8+0.1×등급)에 비례해, 행성을 무한히 쌓을수록
//    곳당 순생산이 줄어드는 체감 구조다. 기존 잔액은 건드리지 않는다.
export const OUTPOST_LEVELS = [
  { level:0, name_ko:'미개발', name_en:'Undeveloped', upgrade:null, per_hour:{ credits:0, data_shards:0 }, upkeep_day:{ credits:0, data_shards:0 } },
  { level:1, name_ko:'탐사 캠프', name_en:'Survey Camp', upgrade:{ credits:300, data_shards:30 }, per_hour:{ credits:3, data_shards:1 }, upkeep_day:{ credits:0, data_shards:0 } },
  { level:2, name_ko:'관측 전초기지', name_en:'Observation Outpost', upgrade:{ credits:800, data_shards:90 }, per_hour:{ credits:8, data_shards:2 }, upkeep_day:{ credits:20, data_shards:2 } },
  { level:3, name_ko:'궤도 정거장', name_en:'Orbital Station', upgrade:{ credits:2000, data_shards:240 }, per_hour:{ credits:18, data_shards:3 }, upkeep_day:{ credits:60, data_shards:5 } },
  { level:4, name_ko:'행성 도시', name_en:'Planetary City', upgrade:{ credits:5000, data_shards:600 }, per_hour:{ credits:40, data_shards:6 }, upkeep_day:{ credits:150, data_shards:12 } },
  { level:5, name_ko:'문명의 등대', name_en:'Beacon of Civilization', upgrade:{ credits:12000, data_shards:1500 }, per_hour:{ credits:80, data_shards:10 }, upkeep_day:{ credits:450, data_shards:25 } },
];
export const OUTPOST_THEMES = ['aurora', 'solar', 'nebula', 'crimson'];
export const OUTPOST_CAP_HOURS = 12;
/** 유지비 배율: 보유 전초기지 수 + 행성 신호 등급 비례 */
export function outpostUpkeepMult(outpostCount = 1, signalGradeValue = 3) {
  const n = Math.max(1, Math.trunc(Number(outpostCount)) || 1);
  const g = Math.min(12, Math.max(1, Math.trunc(Number(signalGradeValue)) || 3));
  return Math.min(2.5, 1 + 0.12 * Math.max(0, n - 3)) * (0.8 + 0.1 * g);
}
/** 하루 유지비 (배율 적용, 정수) */
export function outpostUpkeepPerDay(level, outpostCount = 1, signalGradeValue = 3) {
  const lv = Math.min(5, Math.max(0, Math.trunc(Number(level)) || 0));
  const def = OUTPOST_LEVELS[lv];
  const mult = outpostUpkeepMult(outpostCount, signalGradeValue);
  return { credits: Math.round(def.upkeep_day.credits * mult),
           data_shards: Math.round(def.upkeep_day.data_shards * mult) };
}
/**
 * 누적 순생산 = 총생산(수집품 보너스 포함) − 유지비(경과 시간 비례).
 * ctx: {outpostCount, signalGrade} — 유지비 배율 산정용. 순생산은 0 아래로
 * 내려가지 않으며, 지갑에서 직접 차감하지 않는다.
 */
export function outpostAccrued(level, collectedAtMs, nowMs, bonusPct = 0, ctx = {}) {
  const lv = Math.min(5, Math.max(0, Math.trunc(Number(level)) || 0));
  const def = OUTPOST_LEVELS[lv];
  const zero = { credits:0, data_shards:0, hours:0,
                 gross_credits:0, gross_data_shards:0,
                 upkeep_credits:0, upkeep_data_shards:0 };
  if (!def || lv <= 0 || !collectedAtMs) return zero;
  const hours = Math.min(OUTPOST_CAP_HOURS, Math.max(0, (nowMs - collectedAtMs) / 3600_000));
  const mult = 1 + Math.min(16, Math.max(0, Number(bonusPct) || 0)) / 100;
  const grossCredits = Math.floor(def.per_hour.credits * hours * mult);
  const grossShards = Math.floor(def.per_hour.data_shards * hours * mult);
  const upkeep = outpostUpkeepPerDay(lv, ctx.outpostCount ?? 1, ctx.signalGrade ?? 3);
  const upkeepCredits = Math.min(grossCredits, Math.floor(upkeep.credits * hours / 24));
  const upkeepShards = Math.min(grossShards, Math.floor(upkeep.data_shards * hours / 24));
  return { credits: grossCredits - upkeepCredits,
           data_shards: grossShards - upkeepShards, hours,
           gross_credits: grossCredits, gross_data_shards: grossShards,
           upkeep_credits: upkeepCredits, upkeep_data_shards: upkeepShards };
}
function outpostOut(row, nowMs = Date.now(), bonusPct = 0, ctx = {}) {
  const level = Math.min(5, Math.max(0, int(row.outpost_level) ?? 0));
  const collectedAt = row.outpost_collected_at
    ? new Date(row.outpost_collected_at).getTime() : null;
  const next = OUTPOST_LEVELS[level + 1] || null;
  const grade = ctx.signalGrade ?? signalGrade(row.rarity_score);
  const upkeep = outpostUpkeepPerDay(level, ctx.outpostCount ?? 1, grade);
  return {
    level, theme: row.outpost_theme || 'aurora',
    name_ko: OUTPOST_LEVELS[level].name_ko, name_en: OUTPOST_LEVELS[level].name_en,
    per_hour: OUTPOST_LEVELS[level].per_hour,
    upkeep_per_day: upkeep,
    outpost_count: ctx.outpostCount ?? 1,
    signal_grade: grade,
    collectible_bonus_pct: Math.min(16, Math.max(0, Number(bonusPct) || 0)),
    accrued: outpostAccrued(level, collectedAt, nowMs, bonusPct,
      { outpostCount: ctx.outpostCount ?? 1, signalGrade: grade }),
    collected_at: row.outpost_collected_at || null,
    next_level: next ? { level: next.level, name_ko: next.name_ko, name_en: next.name_en,
                         upgrade: next.upgrade, per_hour: next.per_hour } : null,
  };
}
async function collectibleBonusFor(env, userId) {
  if (!userId) return 0;
  const rows = await sql(env,
    `SELECT count(*)::int AS n FROM inventory i JOIN item_defs d ON d.id = i.item_id
     WHERE i.user_id = $1 AND d.category = 'collectible' AND i.quantity > 0`,
    [userId]).catch(() => [{ n: 0 }]);
  return collectibleBonusPct(rows[0]?.n ?? 0);
}
/** 보유자 전초기지 수 (유지비 배율용). 개발된(1단계 이상) 곳만 센다. */
async function outpostCtx(env, ownerId, rarityScore) {
  return { outpostCount: await outpostCountFor(env, ownerId),
           signalGrade: signalGrade(rarityScore) };
}
async function outpostCountFor(env, ownerId) {
  if (!ownerId) return 1;
  const rows = await sql(env,
    `SELECT count(*)::int AS n FROM claims
     WHERE owner_id = $1 AND outpost_level > 0`, [ownerId]).catch(() => [{ n: 1 }]);
  return Math.max(1, int(rows[0]?.n) ?? 1);
}
async function ownedClaimRow(env, userId, bodyId) {
  if (!UUID_RE.test(bodyId)) {
    throw new HttpError(403, 'not_owner', '탐사권 보유자만 전초기지를 개발할 수 있습니다.');
  }
  const rows = await sql(env,
    `SELECT c.body_id, c.owner_id, c.outpost_level, c.outpost_theme,
            c.outpost_collected_at, b.rarity_score
     FROM claims c JOIN celestial_bodies b ON b.id = c.body_id
     WHERE c.body_id = $1`, [bodyId]);
  if (!rows.length || rows[0].owner_id !== userId)
    throw new HttpError(403, 'not_owner', '탐사권 보유자만 전초기지를 개발할 수 있습니다.');
  return rows[0];
}

/** 테스트 세계 전초기지 상태는 reward_grants(test_outpost)에 보관한다.
 *  실 claims를 건드리면 실세계 소유와 섞이므로 절대 claims에 쓰지 않는다. */
async function testOutpostRow(env, user, bodyId) {
  if (!UUID_RE.test(bodyId)) {
    throw new HttpError(403, 'not_owner', '탐사권 보유자만 전초기지를 개발할 수 있습니다.');
  }
  const rows = await sql(env,
    `SELECT b.rarity_score,
            EXISTS (SELECT 1 FROM reward_grants
                     WHERE user_id = $2 AND source = 'test_launch'
                       AND payload->>'body_id' = $1::uuid::text
                       AND (payload->>'eta_at')::timestamptz <= now()) AS owned,
            (SELECT payload FROM reward_grants
              WHERE idempotency_key = 'test-outpost:' || $2::uuid::text || ':' || $1::uuid::text)
              AS state
       FROM celestial_bodies b WHERE b.id = $1`, [bodyId, user.id]);
  if (!rows.length || !rows[0].owned) {
    throw new HttpError(403, 'not_owner', '탐사권 보유자만 전초기지를 개발할 수 있습니다.');
  }
  const st = parseJsonObject(rows[0].state);
  return { body_id: bodyId, owner_id: user.id,
           outpost_level: int(st.level) ?? 0,
           outpost_theme: st.theme || 'aurora',
           outpost_collected_at: st.collected_at || null,
           rarity_score: rows[0].rarity_score, _test: true };
}
async function saveTestOutpost(env, user, bodyId, state) {
  await sql(env,
    `INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
     VALUES ($1, 'test_outpost', $2::jsonb, $3, now())
     ON CONFLICT (idempotency_key) DO UPDATE SET payload = EXCLUDED.payload`,
    [user.id, JSON.stringify(state), `test-outpost:${user.id}:${bodyId}`]);
}
async function testOutpostCount(env, userId) {
  const rows = await sql(env,
    `SELECT count(*)::int AS n FROM reward_grants
      WHERE user_id = $1 AND source = 'test_outpost'
        AND COALESCE((payload->>'level')::int, 0) > 0`, [userId]).catch(() => [{ n: 1 }]);
  return Math.max(1, int(rows[0]?.n) ?? 1);
}
async function handleOutpostUpgrade(request, env, bodyId) {
  const user = await requireUser(request, env);
  rateLimit('outpost:' + user.id, 60, 3600_000);
  const row = isTestUser(user) ? await testOutpostRow(env, user, bodyId)
                               : await ownedClaimRow(env, user.id, bodyId);
  const level = int(row.outpost_level) ?? 0;
  const next = OUTPOST_LEVELS[level + 1];
  if (!next) throw new HttpError(409, 'outpost_max', '이미 최고 단계입니다.');
  const cost = next.upgrade;
  const bonusPct = await collectibleBonusFor(env, user.id);
  const ctx = row._test
    ? { outpostCount: await testOutpostCount(env, user.id),
        signalGrade: signalGrade(row.rarity_score) }
    : await outpostCtx(env, user.id, row.rarity_score);
  if (row._test) {
    let auto = { credits: 0, data_shards: 0, hours: 0 };
    if (level > 0 && row.outpost_collected_at) {
      auto = outpostAccrued(level, new Date(row.outpost_collected_at).getTime(),
        Date.now(), bonusPct, ctx);
    }
    const paid = await sql(env,
      `WITH ded AS (
         UPDATE wallets SET credits = credits - $2 + $4,
                            data_shards = data_shards - $3 + $5, updated_at = now()
          WHERE user_id = $1 AND credits >= $2 AND data_shards >= $3
          RETURNING user_id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($2::bigint), 'outpost_upgrade', $6 FROM ded
         UNION ALL
         SELECT $1, 'data_shards', -($3::bigint), 'outpost_upgrade', $6 FROM ded
         RETURNING id
       ) SELECT (SELECT user_id FROM ded) AS user_id`,
      [user.id, cost.credits, cost.data_shards, auto.credits || 0,
       auto.data_shards || 0, bodyId]);
    if (!paid.length || !paid[0].user_id) {
      throw new HttpError(409, 'insufficient_funds', '업그레이드 비용이 부족합니다.');
    }
    const nowIso = new Date().toISOString();
    await saveTestOutpost(env, user, bodyId,
      { level: next.level, theme: row.outpost_theme, collected_at: nowIso });
    const outRow = { ...row, outpost_level: next.level, outpost_collected_at: nowIso };
    return json({ ok: true,
      outpost: outpostOut(outRow, Date.now(), bonusPct,
        { outpostCount: await testOutpostCount(env, user.id),
          signalGrade: signalGrade(row.rarity_score) }),
      auto_collected: auto, wallet: await walletOut(env, user.id) });
  }
  // 업그레이드 전에 기존 단계 생산량을 먼저 수령한다. 안 그러면 수령 시각이
  // 그대로라 과거 누적분이 새 단계 생산율로 소급 계산된다.
  let autoCollected = { credits: 0, data_shards: 0, hours: 0 };
  if (level > 0 && row.outpost_collected_at) {
    const collectedAtMs = new Date(row.outpost_collected_at).getTime();
    autoCollected = outpostAccrued(level, collectedAtMs, Date.now(), bonusPct, ctx);
    // 지급은 업그레이드 성공 뒤로 미룬다. 비용 부족으로 실패했는데
    // 자동 수령 grant만 남으면 이후 일반 수령이 같은 키로 막힌다.
    autoCollected._collectedAtMs = collectedAtMs;
  }
  // 차감 + 단계 상승 + 원장을 한 문장으로. 동시 업그레이드에서 진 쪽은
  // 전체 롤백되어 차감만 남지 않는다.
  let updated;
  try {
    updated = await sql(env,
      `WITH ded AS (
         UPDATE wallets SET credits = credits - $3, data_shards = data_shards - $4,
                            updated_at = now()
         WHERE user_id = $2 AND credits >= $3 AND data_shards >= $4
           AND EXISTS (SELECT 1 FROM claims
                       WHERE body_id = $1 AND owner_id = $2 AND outpost_level = $6)
         RETURNING credits
       ), grant_row AS (
         INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
         SELECT $2, 'outpost_collect', $9::jsonb, $10, now() FROM ded
         WHERE $7 > 0 OR $8 > 0
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id
       ), collect_pay AS (
         UPDATE wallets SET credits = credits + $7, data_shards = data_shards + $8,
                            updated_at = now()
         WHERE user_id = $2 AND EXISTS (SELECT 1 FROM grant_row)
         RETURNING credits
       ), upd AS (
         UPDATE claims SET outpost_level = $5, outpost_collected_at = now(),
                           updated_at = now()
         WHERE body_id = $1 AND owner_id = $2 AND outpost_level = $6
           AND EXISTS (SELECT 1 FROM ded)
         RETURNING body_id, outpost_level, outpost_theme, outpost_collected_at
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $2, 'credits', -($3::bigint), 'outpost_upgrade', $1::uuid::text FROM upd
         UNION ALL
         SELECT $2, 'data_shards', -($4::bigint), 'outpost_upgrade', $1::uuid::text FROM upd
         UNION ALL
         SELECT $2, 'credits', $7, 'outpost_collect', $10 FROM collect_pay WHERE $7 > 0
         UNION ALL
         SELECT $2, 'data_shards', $8, 'outpost_collect', $10 FROM collect_pay WHERE $8 > 0
         RETURNING id
       )
       SELECT u.*,
              CASE WHEN u.body_id IS NULL
                   THEN fl_fail('upgrade_failed') ELSE 1 END AS ok
       FROM (SELECT (SELECT body_id FROM upd) AS body_id) guard
       LEFT JOIN upd u ON u.body_id = guard.body_id`,
      [bodyId, user.id, cost.credits, cost.data_shards, next.level, level,
       autoCollected.credits || 0, autoCollected.data_shards || 0,
       JSON.stringify({ credits: autoCollected.credits || 0,
                        data_shards: autoCollected.data_shards || 0, items: {} }),
       `outpost-collect:${user.id}:${bodyId}:${autoCollected._collectedAtMs || 0}`]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    const nowRow = await sql(env,
      `SELECT owner_id, outpost_level FROM claims WHERE body_id = $1`, [bodyId]);
    if (!nowRow.length || nowRow[0].owner_id !== user.id
        || (int(nowRow[0].outpost_level) ?? 0) !== level) {
      throw new HttpError(409, 'outpost_conflict', '이미 업그레이드됐습니다. 다시 확인해 주세요.');
    }
    throw new HttpError(409, 'insufficient_funds', '업그레이드 비용이 부족합니다.');
  }
  // 자동 수령분은 업그레이드 CTE 안에서 같은 트랜잭션으로 지급됐다.
  delete autoCollected._collectedAtMs;
  await sql(env,
    `INSERT INTO mission_events (body_id, user_id, event_type, payload)
     VALUES ($1,$2,'outpost_upgrade',$3::jsonb)`,
    [bodyId, user.id, JSON.stringify({ level: next.level })]).catch(() => {});
  return json({ ok: true, outpost: outpostOut({ ...updated[0], rarity_score: row.rarity_score },
                Date.now(), bonusPct, await outpostCtx(env, user.id, row.rarity_score)),
                auto_collected: autoCollected,
                wallet: await walletOut(env, user.id) });
}
async function handleOutpostCollect(request, env, bodyId) {
  const user = await requireUser(request, env);
  rateLimit('outpost:' + user.id, 60, 3600_000);
  const row = isTestUser(user) ? await testOutpostRow(env, user, bodyId)
                               : await ownedClaimRow(env, user.id, bodyId);
  const level = int(row.outpost_level) ?? 0;
  if (level <= 0) throw new HttpError(409, 'outpost_none', '먼저 전초기지를 건설해 주세요.');
  const bonusPct = await collectibleBonusFor(env, user.id);
  const ctx = row._test
    ? { outpostCount: await testOutpostCount(env, user.id),
        signalGrade: signalGrade(row.rarity_score) }
    : await outpostCtx(env, user.id, row.rarity_score);
  if (row._test) {
    const nowIso = new Date().toISOString();
    if (!row.outpost_collected_at) {
      await saveTestOutpost(env, user, bodyId,
        { level, theme: row.outpost_theme, collected_at: nowIso });
      return json({ ok: true, collected: { credits: 0, data_shards: 0, hours: 0 },
        outpost: outpostOut({ ...row, outpost_collected_at: nowIso },
          Date.now(), bonusPct, ctx),
        wallet: await walletOut(env, user.id) });
    }
    const accruedT = outpostAccrued(level,
      new Date(row.outpost_collected_at).getTime(), Date.now(), bonusPct, ctx);
    if (accruedT.credits <= 0 && accruedT.data_shards <= 0) {
      return json({ ok: true, collected: accruedT,
        outpost: outpostOut(row, Date.now(), bonusPct, ctx),
        wallet: await walletOut(env, user.id) });
    }
    await sql(env,
      `UPDATE wallets SET credits = credits + $2, data_shards = data_shards + $3,
                          updated_at = now() WHERE user_id = $1`,
      [user.id, accruedT.credits, accruedT.data_shards]);
    await saveTestOutpost(env, user, bodyId,
      { level, theme: row.outpost_theme, collected_at: nowIso });
    return json({ ok: true, collected: accruedT,
      outpost: outpostOut({ ...row, outpost_collected_at: nowIso },
        Date.now(), bonusPct, ctx),
      wallet: await walletOut(env, user.id) });
  }
  if (!row.outpost_collected_at) {
    const moved = await sql(env,
      `UPDATE claims SET outpost_collected_at = now(), updated_at = now()
       WHERE body_id = $1 AND owner_id = $2 AND outpost_collected_at IS NULL
       RETURNING body_id, outpost_level, outpost_theme, outpost_collected_at`,
      [bodyId, user.id]);
    const outRow = moved[0] || row;
    return json({ ok: true, collected: { credits: 0, data_shards: 0, hours: 0 },
                  outpost: outpostOut({ ...outRow, rarity_score: row.rarity_score },
                    Date.now(), bonusPct, ctx),
                  wallet: await walletOut(env, user.id) });
  }
  const collectedAt = new Date(row.outpost_collected_at).getTime();
  const accrued = outpostAccrued(level, collectedAt, Date.now(), bonusPct, ctx);
  if (accrued.credits <= 0 && accrued.data_shards <= 0)
    return json({ ok: true, collected: accrued,
                  outpost: outpostOut(row, Date.now(), bonusPct, ctx),
                  wallet: await walletOut(env, user.id) });
  // 수령 시각 전진(CAS) + 보상 지급 + 원장을 한 문장으로 원자 처리.
  // 시각만 전진하고 지급이 끊겨 누적분이 사라지는 일이 없다.
  const grantKey = `outpost-collect:${user.id}:${bodyId}:${collectedAt}`;
  let moved;
  try {
    moved = await sql(env,
      `WITH moved AS (
         UPDATE claims SET outpost_collected_at = now(), updated_at = now()
         WHERE body_id = $1 AND owner_id = $2
           AND outpost_collected_at IS NOT DISTINCT FROM $3::timestamptz
         RETURNING body_id, outpost_level, outpost_theme, outpost_collected_at
       ), g AS (
         INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
         SELECT $2, 'outpost_collect', $6::jsonb, $7 FROM moved
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id
       ), wal AS (
         INSERT INTO wallets (user_id) SELECT $2 FROM moved
         ON CONFLICT DO NOTHING RETURNING user_id
       ), pay AS (
         UPDATE wallets SET credits = credits + $4, data_shards = data_shards + $5,
                            updated_at = now()
         WHERE user_id = $2 AND EXISTS (SELECT 1 FROM g)
         RETURNING credits
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $2, 'credits', $4, 'outpost_collect', $7 FROM pay WHERE $4 > 0
         UNION ALL
         SELECT $2, 'data_shards', $5, 'outpost_collect', $7 FROM pay WHERE $5 > 0
         RETURNING id
       ), done AS (
         UPDATE reward_grants SET applied_at = now()
         WHERE idempotency_key = $7 AND EXISTS (SELECT 1 FROM pay)
         RETURNING id
       )
       SELECT m.*,
              CASE WHEN m.body_id IS NULL OR NOT EXISTS (SELECT 1 FROM pay)
                   THEN fl_fail('collect_failed') ELSE 1 END AS ok
       FROM (SELECT (SELECT body_id FROM moved) AS body_id) guard
       LEFT JOIN moved m ON m.body_id = guard.body_id`,
      [bodyId, user.id, row.outpost_collected_at, accrued.credits, accrued.data_shards,
       JSON.stringify({ credits: accrued.credits, data_shards: accrued.data_shards,
                        propellant: 0, items: {} }),
       grantKey]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    throw new HttpError(409, 'outpost_conflict', '이미 수령됐습니다. 다시 확인해 주세요.');
  }
  return json({ ok: true, collected: accrued,
                outpost: outpostOut({ ...moved[0], rarity_score: row.rarity_score },
                  Date.now(), bonusPct, ctx),
                wallet: await walletOut(env, user.id) });
}
async function handleOutpostTheme(request, env, bodyId) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const theme = typeof body.theme === 'string' ? body.theme : '';
  if (!OUTPOST_THEMES.includes(theme))
    throw new HttpError(400, 'bad_theme', '알 수 없는 테마입니다.');
  if (isTestUser(user)) {
    const trow = await testOutpostRow(env, user, bodyId);
    await saveTestOutpost(env, user, bodyId,
      { level: int(trow.outpost_level) ?? 0, theme,
        collected_at: trow.outpost_collected_at });
    return json({ ok: true, outpost: outpostOut(
      { ...trow, outpost_theme: theme }, Date.now(),
      await collectibleBonusFor(env, user.id),
      { outpostCount: await testOutpostCount(env, user.id),
        signalGrade: signalGrade(trow.rarity_score) }) });
  }
  const owned = await ownedClaimRow(env, user.id, bodyId);
  const rows = await sql(env,
    `UPDATE claims SET outpost_theme = $3, updated_at = now()
     WHERE body_id = $1 AND owner_id = $2
     RETURNING body_id, outpost_level, outpost_theme, outpost_collected_at`,
    [bodyId, user.id, theme]);
  if (!rows.length) {
    throw new HttpError(403, 'not_owner', '탐사권 보유자만 전초기지를 개발할 수 있습니다.');
  }
  return json({ ok: true, outpost: outpostOut(
    { ...rows[0], rarity_score: owned.rarity_score }, Date.now(),
    await collectibleBonusFor(env, user.id),
    await outpostCtx(env, user.id, owned.rarity_score)) });
}

// ───────────────────────── 출석 달력 ─────────────────────────
export function attendanceReward(streak) {
  // 기본 보상 + 연속 출석 마일스톤 보너스 (7/14/30일 "그날만" — 영구 연금 방지, 기획 토론)
  const bonus = streak === 30 ? { credits: 2000, data_shards: 200, propellant: 500 }
    : streak === 14 ? { credits: 1000, data_shards: 100, propellant: 500 }
    : streak === 7 ? { credits: 500, data_shards: 50, propellant: 500 }
    : { credits: 0, data_shards: 0, propellant: 0 };
  return { credits: 500 + bonus.credits, data_shards: 50 + bonus.data_shards,
           propellant: 500 + bonus.propellant };
}
async function handleAttendanceCalendar(request, env) {
  const user = await requireUser(request, env);
  const [rows, totalRows] = await sqlBatch(env, [
    { query: `SELECT date, streak_count, total_count FROM attendance
     WHERE user_id = $1 AND date >= ((now() AT TIME ZONE 'UTC')::date - INTERVAL '41 days')
     ORDER BY date ASC`, params: [user.id] },
    { query: `SELECT COALESCE(max(total_count),0)::int AS total FROM attendance WHERE user_id = $1`,
      params: [user.id] },
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const last = rows[rows.length - 1];
  return json({
    today,
    days: rows.map(r => ({ date: String(r.date).slice(0, 10),
      streak: int(r.streak_count), total: int(r.total_count) })),
    streak: last && String(last.date).slice(0, 10) >=
      new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
      ? int(last.streak_count) : 0,
    total: int(totalRows[0]?.total) ?? (last ? int(last.total_count) : 0),
    next_reward: attendanceReward((last && String(last.date).slice(0, 10) === today)
      ? int(last.streak_count) : ((last && String(last.date).slice(0, 10) ===
        new Date(Date.now() - 86400_000).toISOString().slice(0, 10))
        ? int(last.streak_count) + 1 : 1)),
    milestones: [7, 14, 30].map(d => ({ days: d, reward: attendanceReward(d) })),
  });
}

// ───────────────────────── 사용자 설정 동기화 ─────────────────────────
export const SETTINGS_LIMITS = {
  theme: ['deep', 'nebula', 'solar', 'ocean'],
  font: ['display', 'serif', 'sans'],
  effects: ['full', 'reduced', 'minimal'],
};
export function sanitizeSettings(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const [key, allowed] of Object.entries(SETTINGS_LIMITS))
    if (allowed.includes(src[key])) out[key] = src[key];
  if (typeof src.sound === 'boolean') out.sound = src.sound;
  if (typeof src.haptics === 'boolean') out.haptics = src.haptics;
  for (const k of ['sfxVol']) {
    const v = strictInt(src[k]);
    if (v !== null && v >= 0 && v <= 100) out[k] = v;
  }
  return out;
}
const SETTINGS_KNOWN_KEYS = ['theme', 'font', 'effects', 'sound',
  'haptics', 'sfxVol'];
const SETTINGS_LEGACY_KEYS = ['largeText', 'fontScale', 'music', 'musicVol'];
/** PUT 설정 키 검증: 모르는 키·무효값 모두 목록 반환 (조용히 버리지 않는다) */
export function invalidSettingsKeys(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const clean = sanitizeSettings(input);
  return Object.keys(input).filter(k =>
    !SETTINGS_LEGACY_KEYS.includes(k) &&
    (!SETTINGS_KNOWN_KEYS.includes(k) || !(k in clean)));
}
async function handleSettings(request, env) {
  const user = await requireUser(request, env);
  if (request.method === 'GET') {
    const rows = await sql(env, `SELECT settings FROM profiles WHERE id = $1`, [user.id]);
    const raw = rows[0]?.settings;
    return json({ settings: sanitizeSettings(parseJsonObject(raw)) });
  }
  rateLimit('settings:' + user.id, 120, 3600_000);
  const body = await readJson(request);
  if (!body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
    throw new HttpError(400, 'bad_settings', '설정 형식이 올바르지 않습니다.');
  }
  const unknownTop = Object.keys(body).filter(k => k !== 'settings');
  if (unknownTop.length) {
    throw new HttpError(400, 'bad_settings',
      `알 수 없는 설정 항목입니다: ${unknownTop.join(', ')}`);
  }
  const invalidKeys = invalidSettingsKeys(body.settings);
  if (invalidKeys.length) {
    throw new HttpError(400, 'bad_settings',
      `설정값이 올바르지 않습니다: ${invalidKeys.join(', ')}`);
  }
  const existingRows = await sql(env,
    `SELECT settings FROM profiles WHERE id = $1`, [user.id]);
  const settings = {
    ...sanitizeSettings(parseJsonObject(existingRows[0]?.settings)),
    ...sanitizeSettings(body.settings),
  };
  await sql(env, `UPDATE profiles SET settings = $2::jsonb WHERE id = $1`,
    [user.id, JSON.stringify(settings)]);
  return json({ ok: true, settings });
}

/* 별명(탐사대장 표시 이름) 변경: 기본값은 Google 이름/이메일 앞부분이며,
   사용자가 설정에서 바꿀 수 있다. Google 재로그인이 덮어쓰지 않는다. */
async function handleProfileName(request, env) {
  const user = await requireUser(request, env);
  rateLimit('profile-name:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const raw = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  if (graphemeLength(raw) < 2 || graphemeLength(raw) > CAPTAIN_NAME_MAX) {
    throw new HttpError(400, 'bad_name', '별명은 2자 이상 24자 이하로 입력해 주세요.');
  }
  const name = sanitizeCaptainName(raw, user.email, env);
  if (!name) throw new HttpError(400, 'bad_name', '사용할 수 없는 별명입니다. 다른 별명을 입력해 주세요.');
  let finalName = name;
  for (let attempt = 0; attempt < 4; attempt++) {
    const dup = await sql(env,
      `SELECT id FROM profiles WHERE lower(name) = lower($1) AND id <> $2
         AND ${sameWorldSql('email', isTestUser(user))} LIMIT 1`, [finalName, user.id]);
    if (!dup.length) break;
    if (!isTestUser(user)) {
      throw new HttpError(409, 'name_taken', '이미 사용 중인 별명입니다. 다른 별명을 입력해 주세요.');
    }
    finalName = testNameSuffix(name, 24); // 테스트 월드는 409 대신 접미사 자동 부여
  }
  const rows = await sql(env,
    `UPDATE profiles SET name = $2 WHERE id = $1 RETURNING id, email, name`, [user.id, finalName]);
  return json({ ok: true, id: rows[0].id, email: rows[0].email, name: rows[0].name });
}

/* 추진제 정제소: 크레딧으로 추진제를 사되 하루 상한으로 병목을 완화한다.
   추진제가 말라 코어 루프가 멈추는 상황을 막는 안전장치다. */
export const REFINE_RATE = 2; // 추진제 1 = 크레딧 2
export const REFINE_DAILY_CAP = 800;
async function handleRefine(request, env) {
  const user = await requireUser(request, env);
  rateLimit('refine:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const amount = strictInt(body.amount);
  const clientKey = optionalIdempotencyKey(body);
  if (amount === null || amount < 50 || amount > REFINE_DAILY_CAP) {
    throw new HttpError(400, 'bad_amount', `정제량은 50 이상 ${REFINE_DAILY_CAP} 이하로 입력해 주세요.`);
  }
  const today = new Date().toISOString().slice(0, 10);
  const usedRows = await sql(env,
    `SELECT COALESCE(SUM((payload->>'propellant')::bigint),0)::bigint AS used
     FROM reward_grants WHERE user_id = $1 AND source = 'refine'
       AND idempotency_key LIKE $2`, [user.id, `refine:${user.id}:${today}:%`]);
  const used = int(usedRows[0]?.used) ?? 0;
  if (used + amount > REFINE_DAILY_CAP) {
    throw new HttpError(409, 'refine_cap',
      `오늘 정제 한도는 ${REFINE_DAILY_CAP}입니다. (사용 ${used}, 남은 한도 ${REFINE_DAILY_CAP - used})`);
  }
  const cost = amount * REFINE_RATE;
  // 지갑 변경·상한 검사·사용 기록·원장을 한 문장으로 묶는다. 따로 실행하면
  // 동시 요청이 상한 검사를 함께 통과하거나, 기록 삽입 실패를 삼켜
  // 사용량이 누락된 채 상한을 넘길 수 있다. 같은 지갑 행 잠금이 동시
  // 정제를 직렬화하고, 뒤 요청은 앞 요청의 기록까지 반영해 재검사된다.
  const grantKey = clientKey
    ? `refine:${user.id}:${today}:${clientKey}`
    : `refine:${user.id}:${today}:${crypto.randomUUID()}`;
  if (clientKey) {
    const prev = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
    if (prev.length) {
      const payload = parseJsonObject(prev[0].payload);
      if (int(payload.propellant) !== amount) {
        throw new HttpError(409, 'idempotency_key_reused',
          '이미 다른 정제에 사용된 요청입니다. 다시 시도해 주세요.');
      }
      return json({ ok: true, duplicate: true, amount,
        cost: int(payload.credits_cost) ?? amount * REFINE_RATE,
        used_today: used, daily_cap: REFINE_DAILY_CAP,
        wallet: await walletOut(env, user.id) });
    }
  }
  let rows;
  try {
    rows = await sql(env,
    `WITH lock AS (SELECT pg_advisory_xact_lock(hashtext('refine:' || $1::uuid::text)) AS v),
     upd AS (
       UPDATE wallets SET credits = credits - $2, propellant = propellant + $3,
              updated_at = now()
       WHERE user_id = $1 AND credits >= $2 AND EXISTS (SELECT 1 FROM lock)
         AND NOT EXISTS (SELECT 1 FROM reward_grants WHERE idempotency_key = $7)
         AND (SELECT COALESCE(SUM((payload->>'propellant')::bigint), 0)
              FROM reward_grants
              WHERE user_id = $1 AND source = 'refine'
                AND idempotency_key LIKE $4) + $3 <= $5
       RETURNING credits, data_shards, propellant
     ), ins AS (
       INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
       SELECT $1, 'refine', $6::jsonb, $7, now() FROM upd
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id
     ), led AS (
       INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1, 'credits', -($2::bigint), 'refine', $7 FROM ins
       UNION ALL
       SELECT $1, 'propellant', $3, 'refine', $7 FROM ins
       RETURNING id
     )
     SELECT credits, data_shards, propellant,
            CASE WHEN EXISTS (SELECT 1 FROM upd)
                  AND NOT EXISTS (SELECT 1 FROM ins)
                 THEN fl_fail('refine_duplicate') ELSE 1 END AS ok
     FROM upd`,
    [user.id, cost, amount, `refine:${user.id}:${today}:%`, REFINE_DAILY_CAP,
     JSON.stringify({ propellant: amount, credits_cost: cost }), grantKey]);
  } catch (e) {
    // 병렬 같은 키: 진 쪽은 롤백됐으니 기존 결과를 중복 응답으로 돌려준다
    if (clientKey && (e.pgCode === '23505' || e.pgCode === '22P02')) {
      const prev = await sql(env,
        `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
      if (prev.length) {
        const payload = parseJsonObject(prev[0].payload);
        if (int(payload.propellant) !== amount) {
          throw new HttpError(409, 'idempotency_key_reused',
            '이미 다른 정제에 사용된 요청입니다. 다시 시도해 주세요.');
        }
        const usedRows2 = await sql(env,
          `SELECT COALESCE(SUM((payload->>'propellant')::bigint),0)::bigint AS used
           FROM reward_grants WHERE user_id = $1 AND source = 'refine'
             AND idempotency_key LIKE $2`, [user.id, `refine:${user.id}:${today}:%`]);
        return json({ ok: true, duplicate: true, amount,
          cost: int(payload.credits_cost) ?? amount * REFINE_RATE,
          used_today: int(usedRows2[0]?.used) ?? used, daily_cap: REFINE_DAILY_CAP,
          wallet: await walletOut(env, user.id) });
      }
    }
    if (e.pgCode !== '22P02') throw e;
    rows = [];
  }
  if (!rows.length && clientKey) {
    const prev = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
    if (prev.length) {
      const payload = parseJsonObject(prev[0].payload);
      if (int(payload.propellant) !== amount) {
        throw new HttpError(409, 'idempotency_key_reused',
          '이미 다른 정제에 사용된 요청입니다. 다시 시도해 주세요.');
      }
      const usedRows2 = await sql(env,
        `SELECT COALESCE(SUM((payload->>'propellant')::bigint),0)::bigint AS used
         FROM reward_grants WHERE user_id = $1 AND source = 'refine'
           AND idempotency_key LIKE $2`, [user.id, `refine:${user.id}:${today}:%`]);
      return json({ ok: true, duplicate: true, amount,
        cost: int(payload.credits_cost) ?? amount * REFINE_RATE,
        used_today: int(usedRows2[0]?.used) ?? used, daily_cap: REFINE_DAILY_CAP,
        wallet: await walletOut(env, user.id) });
    }
  }
  if (!rows.length) {
    // 동시 정제로 상한에 먼저 닿았는지, 잔액 부족인지 구분해 안내한다.
    const nowUsedRows = await sql(env,
      `SELECT COALESCE(SUM((payload->>'propellant')::bigint),0)::bigint AS used
       FROM reward_grants WHERE user_id = $1 AND source = 'refine'
         AND idempotency_key LIKE $2`, [user.id, `refine:${user.id}:${today}:%`]);
    const nowUsed = int(nowUsedRows[0]?.used) ?? used;
    if (nowUsed + amount > REFINE_DAILY_CAP) {
      throw new HttpError(409, 'refine_cap',
        `오늘 정제 한도는 ${REFINE_DAILY_CAP}입니다. (사용 ${nowUsed}, 남은 한도 ${Math.max(0, REFINE_DAILY_CAP - nowUsed)})`);
    }
    throw new HttpError(409, 'insufficient_credits',
      `크레딧이 부족합니다. 추진제 ${amount} 정제에 크레딧 ${cost}가 필요합니다.`);
  }
  return json({ ok: true, amount, cost, used_today: used + amount,
    daily_cap: REFINE_DAILY_CAP,
    wallet: { credits: int(rows[0].credits), data_shards: int(rows[0].data_shards),
              propellant: int(rows[0].propellant) } });
}

// ───────────────────────── 아이템 실제 사용/장착 ─────────────────────────
// 점검 결과(2026-12-23): 텔레포트 코어 외 100종은 카탈로그 표시뿐이었다.
// 아래 시스템으로 전 카테고리에 실제 효과를 연결한다.
//  부품 52종(렌즈/센서/필터/마운트/분석기/안테나): 슬롯 장착 → 스캔/발견 보너스
//  소모품 12종: 사용 → 추진제 충전 + 에너지 회복 + 가장 손상된 로켓 수리
//  상자 4종: 개봉 → 해당 희귀도 부품 확정 지급
//  설계도 8종: 사용 → 영구 제작 할인(장당 5%, 최대 25%)
//  재료 16종: 분해 → 데이터 조각
//  수집품 8종: 보유 종류당 전초기지 생산 +2% (최대 +16%)
export const EQUIP_SLOTS = ['lens', 'sensor', 'filter', 'mount', 'analyzer', 'antenna'];
export function parseEffectValue(effectKo) {
  const m = String(effectKo || '').match(/\+(\d+)%?/);
  if (m) return Number(m[1]);
  const v = String(effectKo || '').match(/가치\s*(\d+)/);
  return v ? Number(v[1]) : 0;
}
export function equipmentBonuses(equipped) {
  // equipped: [{slot, effect_ko}] → 실제 게임 수치 보너스
  const pct = {};
  for (const e of equipped || []) pct[e.slot] = parseEffectValue(e.effect_ko);
  const successBonus = Math.min(0.08,
    ((pct.lens || 0) * 0.25 + (pct.filter || 0) * 0.2 + (pct.mount || 0) * 0.2) / 100);
  return {
    success_bonus: Math.round(successBonus * 10000) / 10000,
    grade_bias_bonus: Math.round(((pct.sensor || 0) / 10 + (pct.antenna || 0) / 20) * 100) / 100,
    signal_bonus: (pct.antenna || 0) >= 5 ? 1 : 0, // 안테나 절벽 완화: 5%부터 신호 +1
    shard_bonus_pct: pct.analyzer || 0,
    slots: pct,
  };
}
export function blueprintDiscount(count) {
  return Math.min(0.25, Math.max(0, int(count)) * 0.05);
}
export function discountedCost(cost, discount) {
  const f = 1 - Math.min(0.25, Math.max(0, discount || 0));
  const part = v => (Number(v) > 0 ? Math.max(1, Math.round(Number(v) * f)) : 0);
  return { credits: part(cost?.credits), data_shards: part(cost?.data_shards) };
}
export function collectibleBonusPct(distinctCount) {
  return Math.min(16, Math.max(0, int(distinctCount)) * 2);
}
export function consumableEffect(effectKo) {
  const n = parseEffectValue(effectKo) || 40;
  return { propellant: n, energy: Math.max(1, Math.ceil(n / 50)), repair: n };
}
async function equippedParts(env, userId) {
  const rows = await sql(env,
    `SELECT e.slot, e.item_id, d.name_ko, d.name_en, d.tier AS rarity, d.effect_ko, d.effect_en
     FROM user_equipment e JOIN item_defs d ON d.id = e.item_id
     JOIN inventory i ON i.user_id = e.user_id AND i.item_id = e.item_id AND i.quantity > 0
     WHERE e.user_id = $1`, [userId]).catch(() => []);
  return rows;
}
async function equipmentState(env, userId) {
  const equipped = await equippedParts(env, userId);
  const bp = await sql(env,
    `SELECT count(*)::int AS n FROM user_blueprints WHERE user_id = $1`, [userId]).catch(() => [{ n: 0 }]);
  const col = await sql(env,
    `SELECT count(*)::int AS n FROM inventory i JOIN item_defs d ON d.id = i.item_id
     WHERE i.user_id = $1 AND d.category = 'collectible' AND i.quantity > 0`, [userId]).catch(() => [{ n: 0 }]);
  return {
    equipped: equipped.map(e => ({ slot: e.slot, item_id: e.item_id,
      name_ko: e.name_ko, name_en: e.name_en, rarity: e.rarity,
      effect_ko: e.effect_ko, effect_en: e.effect_en })),
    bonuses: equipmentBonuses(equipped),
    blueprints_used: bp[0]?.n ?? 0,
    craft_discount_pct: Math.round(blueprintDiscount(bp[0]?.n ?? 0) * 100),
    collectible_kinds: col[0]?.n ?? 0,
    collectible_bonus_pct: collectibleBonusPct(col[0]?.n ?? 0),
  };
}
async function craftDiscountFor(env, userId) {
  const rows = await sql(env,
    `SELECT count(*)::int AS n FROM user_blueprints WHERE user_id = $1`, [userId]).catch(() => [{ n: 0 }]);
  return blueprintDiscount(rows[0]?.n ?? 0);
}
// 아이템 구매: 희귀도 등급에 따라 열리는 구조. 누적 발견 횟수가
// 기준을 넘으면 해당 희귀도 아이템을 살 수 있다 (이벤트 획득과 병행).
export const ITEM_RARITY_UNLOCK = { common: 0, rare: 5, epic: 15, legendary: 40 };
export function itemUnlockDiscoveries(rarity) {
  // 미등록 희귀도는 fail-closed: 새 등급이 싸게 풀리는 사고 방지
  return ITEM_RARITY_UNLOCK[rarity] ?? 999;
}
export function itemBuyPrice(item) {
  if (!item || item.id === 'teleport_core') return null;
  // 이벤트 보상·장터 전용은 탐사 장비에서 직접 팔지 않는다 (장터 매물로만)
  if (itemMarketOnly(item.obtain)) return null;
  const base = { lens: 500, sensor: 500, filter: 500, mount: 500,
    analyzer: 500, antenna: 500, consumable: 300, material: 200,
    blueprint: 2000, collectible: 3000, box: 350 }[item.category];
  const mult = { common: 1, rare: 2.2, epic: 5, legendary: 12 }[item.rarity];
  if (base == null || mult == null) return null; // 미등록 분류/희귀도는 판매 불가
  const effect = parseEffectValue(item.effect_ko);
  const credits = Math.round((base * mult + effect * 10 * mult) / 10) * 10;
  return { credits, data_shards: Math.max(1, Math.ceil(credits / 15)) };
}
async function handleItemBuy(request, env, itemId) {
  const user = await requireUser(request, env);
  rateLimit('item-buy:' + user.id, 120, 3600_000);
  const body = await readJson(request);
  const key = body.idempotency_key;
  if (!validIdempotencyKey(key) || itemId.length > 80) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  if (itemId === 'teleport_core') {
    throw new HttpError(400, 'use_teleport_buy', '텔레포트 코어는 전용 구매 경로를 사용합니다.');
  }
  const rows = await sql(env,
    `SELECT d.id, d.category, d.tier AS rarity, d.name_ko, d.name_en,
            d.effect_ko, d.effect_en, d.obtain,
            COALESCE((SELECT i.quantity FROM inventory i
                      WHERE i.item_id = d.id AND i.user_id = $2), 0) AS quantity,
            ((SELECT count(*)::int FROM discoveries WHERE discoverer_id = $2)
             + (SELECT count(DISTINCT ref_id)::int FROM ledger
                WHERE user_id = $2 AND reason = 'test_discover')) AS discoveries
     FROM item_defs d WHERE d.id = $1`, [itemId, user.id]);
  if (!rows.length) throw new HttpError(404, 'item_not_found', '아이템을 찾을 수 없습니다.');
  const item = rows[0];
  if (itemMarketOnly(item.obtain)) {
    throw new HttpError(403, 'market_only',
      item.obtain === 'event'
        ? '이벤트 보상 전용 아이템입니다. 탐사 장비에서는 살 수 없고, 장터에 매물이 나오면 구매할 수 있습니다.'
        : '장터 전용 아이템입니다. 장터에 매물이 나오면 구매할 수 있습니다.');
  }
  const need = itemUnlockDiscoveries(item.rarity);
  if (int(item.discoveries) < need) {
    throw new HttpError(403, 'rarity_locked',
      `${item.rarity} 등급 아이템은 누적 발견 ${need}회부터 구매할 수 있습니다. (현재 ${int(item.discoveries)}회)`);
  }
  if (['blueprint', 'collectible'].includes(item.category) && int(item.quantity) > 0) {
    throw new HttpError(409, 'already_owned_unique', 'unique item already owned');
  }
  const listPrice = itemBuyPrice(item);
  if (!listPrice) throw new HttpError(400, 'not_for_sale', '구매할 수 없는 아이템입니다.');
  const price = discountedCost(listPrice, await craftDiscountFor(env, user.id));
  const grantKey = `item-buy:${user.id}:${key}`;
  let out;
  try {
    out = await sql(env,
      `WITH lock AS (
         SELECT pg_advisory_xact_lock(hashtext('item-buy:' || $1::uuid::text || ':' || $6::text)) AS v
       ), g AS (
         INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
         SELECT $1,'item_buy',$2::jsonb,$3 FROM lock
         WHERE NOT ($7::boolean AND EXISTS (
           SELECT 1 FROM inventory WHERE user_id = $1 AND item_id = $6 AND quantity > 0))
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id
       ), ded AS (
         UPDATE wallets SET credits = credits - $4, data_shards = data_shards - $5,
           updated_at = now()
         WHERE user_id = $1 AND credits >= $4 AND data_shards >= $5
           AND EXISTS (SELECT 1 FROM g)
         RETURNING credits
       ), ins AS (
         INSERT INTO inventory (user_id, item_id, quantity)
         SELECT $1, $6, 1 WHERE EXISTS (SELECT 1 FROM ded)
         ON CONFLICT (user_id, item_id)
         DO UPDATE SET quantity = inventory.quantity + 1
         RETURNING quantity
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1,'credits',-($4::bigint),'item_buy',$3 WHERE EXISTS (SELECT 1 FROM ded) AND $4 > 0
         UNION ALL
         SELECT $1,'data_shards',-($5::bigint),'item_buy',$3 WHERE EXISTS (SELECT 1 FROM ded) AND $5 > 0
         RETURNING id
       )
       SELECT (SELECT quantity FROM ins) AS quantity,
              CASE WHEN (SELECT quantity FROM ins) IS NULL
                   THEN fl_fail('buy_failed') ELSE 1 END AS ok`,
      [user.id, JSON.stringify({ item_id: itemId }), grantKey,
       price.credits, price.data_shards, itemId,
       ['blueprint', 'collectible'].includes(item.category)]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    // 멱등 재시도: 이미 구매가 반영됐으면 중복 차감 없이 현재 상태 반환
    const prev = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
    if (prev.length && parseJsonObject(prev[0].payload)?.item_id === itemId) {
      const cur = await sql(env,
        `SELECT quantity FROM inventory WHERE user_id = $1 AND item_id = $2`,
        [user.id, itemId]).catch(() => []);
      return json({ ok: true, duplicate: true, item_id: itemId,
        quantity: cur.length ? int(cur[0].quantity) : int(item.quantity), price,
        wallet: await walletOut(env, user.id),
        equipment: await equipmentState(env, user.id) });
    }
    if (prev.length) {
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 아이템 구매에 쓰인 idempotency_key입니다.');
    }
    const wal = await walletOut(env, user.id).catch(() => null);
    if (wal && wal.credits >= price.credits && wal.data_shards >= price.data_shards) {
      // 잔액이 충분한데 실패했다면 동시 중복 요청이 진행 중인 경우다
      throw new HttpError(409, 'duplicate_in_progress',
        '같은 구매가 처리 중입니다. 잠시 후 보유 수량을 확인해 주세요.');
    }
    throw new HttpError(409, 'insufficient_balance',
      `구매 비용이 부족합니다. 크레딧 ${price.credits.toLocaleString()} + 데이터 조각 ${price.data_shards.toLocaleString()}가 필요합니다.`);
  }
  await sql(env, `UPDATE reward_grants SET applied_at = now() WHERE idempotency_key = $1`,
    [grantKey]).catch(() => {});
  return json({ ok: true, item_id: itemId, quantity: int(out[0]?.quantity),
    price, wallet: await walletOut(env, user.id),
    equipment: await equipmentState(env, user.id) }, 201);
}
async function handleItemEquip(request, env, itemId) {
  const user = await requireUser(request, env);
  rateLimit('equip:' + user.id, 120, 3600_000);
  const rows = await sql(env,
    `SELECT d.category, COALESCE(i.quantity, 0) AS quantity
     FROM item_defs d LEFT JOIN inventory i ON i.item_id = d.id AND i.user_id = $2
     WHERE d.id = $1`, [itemId, user.id]);
  if (!rows.length) throw new HttpError(404, 'item_not_found', '아이템을 찾을 수 없습니다.');
  const slot = rows[0].category;
  if (!EQUIP_SLOTS.includes(slot)) {
    throw new HttpError(400, 'not_equippable', '장착할 수 있는 부품이 아닙니다.');
  }
  if (int(rows[0].quantity) < 1) {
    throw new HttpError(409, 'not_owned', '보유하지 않은 아이템입니다.');
  }
  const equipped = await sql(env,
    `WITH lock AS (
       SELECT pg_advisory_xact_lock(hashtext('item-own:' || $1::uuid::text || ':' || $3::text)) AS v
     )
     INSERT INTO user_equipment (user_id, slot, item_id)
     SELECT $1,$2,$3 FROM lock
     WHERE EXISTS (SELECT 1 FROM inventory
                   WHERE user_id = $1 AND item_id = $3 AND quantity > 0)
     ON CONFLICT (user_id, slot) DO UPDATE SET item_id = EXCLUDED.item_id, equipped_at = now()
     RETURNING item_id`,
    [user.id, slot, itemId]);
  if (!equipped.length) {
    throw new HttpError(409, 'not_owned', '보유하지 않은 아이템입니다.');
  }
  return json({ ok: true, slot, equipment: await equipmentState(env, user.id) });
}
async function handleItemUnequip(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const slot = typeof body.slot === 'string' ? body.slot : '';
  if (!EQUIP_SLOTS.includes(slot)) throw new HttpError(400, 'bad_slot', '슬롯이 올바르지 않습니다.');
  await sql(env, `DELETE FROM user_equipment WHERE user_id = $1 AND slot = $2`, [user.id, slot]);
  return json({ ok: true, slot, equipment: await equipmentState(env, user.id) });
}
async function handleItemUse(request, env, itemId) {
  const user = await requireUser(request, env);
  rateLimit('item-use:' + user.id, 120, 3600_000);
  const body = await readJson(request);
  const idempotencyKey = body.idempotency_key;
  if (!validIdempotencyKey(idempotencyKey) || itemId.length > 80) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  const grantKey = `item-use:${user.id}:${idempotencyKey}`;
  const prev = await sql(env,
    `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [grantKey]);
  if (prev.length) {
    const payload = parseJsonObject(prev[0].payload);
    if (payload.item_id && payload.item_id !== itemId) {
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 아이템 사용에 쓰인 idempotency_key입니다.');
    }
    return json({ ok: true, duplicate: true, result: payload?.result || null,
      wallet: await walletOut(env, user.id), equipment: await equipmentState(env, user.id) });
  }
  const rows = await sql(env,
    `SELECT d.category, d.tier AS rarity, d.name_ko, d.name_en, d.effect_ko, d.effect_en,
            COALESCE(i.quantity, 0) AS quantity
     FROM item_defs d LEFT JOIN inventory i ON i.item_id = d.id AND i.user_id = $2
     WHERE d.id = $1`, [itemId, user.id]);
  if (!rows.length) throw new HttpError(404, 'item_not_found', '아이템을 찾을 수 없습니다.');
  const item = rows[0];
  if (itemId === 'teleport_core') {
    throw new HttpError(400, 'use_in_transit', '텔레포트 코어는 항행 중 행성 화면에서 사용합니다.');
  }
  if (EQUIP_SLOTS.includes(item.category)) {
    throw new HttpError(400, 'equip_instead', '부품은 장착해서 사용합니다.');
  }
  if (item.category === 'collectible') {
    throw new HttpError(400, 'passive_collectible',
      '수집품은 보유만으로 전초기지 생산 보너스가 적용됩니다.');
  }
  if (!['consumable', 'box', 'blueprint', 'material'].includes(item.category)) {
    throw new HttpError(400, 'not_usable', '사용할 수 없는 아이템입니다.');
  }
  if (int(item.quantity) < 1) throw new HttpError(409, 'not_owned', '보유하지 않은 아이템입니다.');
  if (item.category === 'blueprint') {
    const known = await sql(env,
      `SELECT 1 FROM user_blueprints WHERE user_id = $1 AND item_id = $2`,
      [user.id, itemId]);
    if (known.length) {
      throw new HttpError(409, 'blueprint_known', '이미 적용된 설계도입니다. 아이템은 소모되지 않았습니다.');
    }
  }
  let boxPart = null;
  if (item.category === 'box') {
    const pool = await sql(env,
      `SELECT id, name_ko, name_en, tier AS rarity, category, effect_ko, effect_en
       FROM item_defs WHERE category = ANY($1::text[]) AND tier = $2
       ORDER BY random() LIMIT 1`, [`{${EQUIP_SLOTS.join(',')}}`, item.rarity]);
    if (!pool.length) throw new HttpError(409, 'box_pool_empty', '상자에서 나올 부품이 없습니다.');
    boxPart = pool[0];
  }
  // 멱등 선점 후 차감·효과·완료 기록을 카테고리별 단일 SQL 문장으로 묶는다.
  // 중간 장애가 나도 아이템만 사라지지 않고, 같은 키 재시도는 선점을
  // 해제한 뒤 처음부터 안전하게 다시 실행된다.
  const claimed = await sql(env,
    `INSERT INTO reward_grants (user_id, source, payload, idempotency_key)
     VALUES ($1,'item_use',$2::jsonb,$3)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [user.id, JSON.stringify({ credits: 0, data_shards: 0, propellant: 0,
                               items: {}, item_id: itemId, result: null }),
     grantKey]);
  if (!claimed.length) {
    const again = await sql(env,
      `SELECT payload, applied_at FROM reward_grants WHERE idempotency_key = $1`,
      [grantKey]).catch(() => []);
    const payload = parseJsonObject(again[0]?.payload);
    return json({ ok: true, duplicate: true, result: payload?.result || null,
      wallet: await walletOut(env, user.id),
      equipment: await equipmentState(env, user.id) });
  }
  const releaseClaim = () => sql(env,
    `DELETE FROM reward_grants WHERE idempotency_key = $1 AND applied_at IS NULL`,
    [grantKey]).catch(() => {});

  let result;
  let remaining;
  try {
    if (item.category === 'consumable') {
      const fx = consumableEffect(item.effect_ko);
      await sql(env, `INSERT INTO user_energy (user_id) VALUES ($1)
                      ON CONFLICT DO NOTHING`, [user.id]);
      const rows2 = await sql(env,
        `WITH ded AS (
           UPDATE inventory SET quantity = quantity - 1
           WHERE user_id = $1 AND item_id = $2 AND quantity > 0 RETURNING quantity
         ), wal_ins AS (
           INSERT INTO wallets (user_id) SELECT $1 FROM ded
           ON CONFLICT DO NOTHING RETURNING user_id
         ), wal AS (
           UPDATE wallets SET propellant = propellant + $3, updated_at = now()
           WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ded) RETURNING user_id
         ), led AS (
           INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
           SELECT $1,'propellant',$3,'item_use',$2 FROM wal RETURNING id
         ), energy_base AS (
           SELECT LEAST(${ENERGY_MAX}, energy + GREATEST(0,
                    FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 1800)::int)) AS base,
                  GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 1800)::int) AS regen_steps
           FROM user_energy WHERE user_id = $1
         ), energy_upd AS (
           UPDATE user_energy SET
             energy = LEAST(${ENERGY_MAX}, (SELECT base FROM energy_base) + $4),
             updated_at = CASE
               WHEN LEAST(${ENERGY_MAX}, (SELECT base FROM energy_base) + $4) >= ${ENERGY_MAX}
                 THEN now()
               ELSE updated_at + ((SELECT regen_steps FROM energy_base) * interval '30 minutes')
               END
           WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ded)
           RETURNING energy
         ), target AS (
           SELECT id FROM user_rockets
           WHERE user_id = $1 AND durability < 100
           ORDER BY durability ASC, created_at ASC LIMIT 1
         ), repair AS (
           UPDATE user_rockets
           SET durability = LEAST(100, durability + $5)
           WHERE id = (SELECT id FROM target) AND EXISTS (SELECT 1 FROM ded)
           RETURNING id, durability
         ), grant_upd AS (
           UPDATE reward_grants
           SET payload = payload || jsonb_build_object('result', jsonb_build_object(
                 'kind','consumable','propellant',$3,
                 'energy',(SELECT energy FROM energy_upd),
                 'energy_gained',(SELECT energy FROM energy_upd) - (SELECT base FROM energy_base),
                 'repaired_rocket_id',(SELECT id::text FROM repair),
                 'durability_after',(SELECT durability FROM repair))),
               applied_at = now()
           WHERE idempotency_key = $6 AND EXISTS (SELECT 1 FROM ded)
           RETURNING id
         )
         SELECT (SELECT quantity FROM ded) AS remaining,
                (SELECT base FROM energy_base) AS energy_before,
                (SELECT energy FROM energy_upd) AS energy_after,
                (SELECT id FROM repair) AS repaired_rocket_id,
                (SELECT durability FROM repair) AS durability_after,
                CASE WHEN (SELECT quantity FROM ded) IS NULL
                     THEN fl_fail('item_use_failed') ELSE 1 END AS ok`,
        [user.id, itemId, fx.propellant, fx.energy, fx.repair, grantKey]);
      remaining = int(rows2[0].remaining);
      result = { kind: 'consumable', propellant: fx.propellant,
        energy: int(rows2[0].energy_after),
        energy_gained: int(rows2[0].energy_after) - int(rows2[0].energy_before),
        repaired_rocket_id: rows2[0].repaired_rocket_id || null,
        durability_after: rows2[0].durability_after == null
          ? null : int(rows2[0].durability_after) };
    } else if (item.category === 'box') {
      const part = boxPart;
      result = { kind: 'box', item: { item_id: part.id, name_ko: part.name_ko,
        name_en: part.name_en, rarity: part.rarity, category: part.category,
        effect_ko: part.effect_ko, effect_en: part.effect_en } };
      const rows2 = await sql(env,
        `WITH ded AS (
           UPDATE inventory SET quantity = quantity - 1
           WHERE user_id = $1 AND item_id = $2 AND quantity > 0 RETURNING quantity
         ), ins AS (
           INSERT INTO inventory (user_id, item_id, quantity)
           SELECT $1, $3, 1 FROM ded
           ON CONFLICT (user_id, item_id)
           DO UPDATE SET quantity = inventory.quantity + 1
           RETURNING quantity
         ), grant_upd AS (
           UPDATE reward_grants
           SET payload = payload || $5::jsonb, applied_at = now()
           WHERE idempotency_key = $4 AND EXISTS (SELECT 1 FROM ins)
           RETURNING id
         )
         SELECT (SELECT quantity FROM ded) AS remaining,
                CASE WHEN (SELECT quantity FROM ded) IS NULL
                     THEN fl_fail('item_use_failed') ELSE 1 END AS ok`,
        [user.id, itemId, part.id, grantKey, JSON.stringify({ result })]);
      remaining = int(rows2[0].remaining);
    } else if (item.category === 'blueprint') {
      const countRows = await sql(env,
        `SELECT count(*)::int AS n FROM user_blueprints WHERE user_id = $1`, [user.id]);
      result = { kind: 'blueprint',
        craft_discount_pct: Math.round(blueprintDiscount((int(countRows[0]?.n) ?? 0) + 1) * 100) };
      const rows2 = await sql(env,
        `WITH ded AS (
           UPDATE inventory SET quantity = quantity - 1
           WHERE user_id = $1 AND item_id = $2 AND quantity > 0
             AND NOT EXISTS (SELECT 1 FROM user_blueprints
                             WHERE user_id = $1 AND item_id = $2)
           RETURNING quantity
         ), ins AS (
           INSERT INTO user_blueprints (user_id, item_id)
           SELECT $1, $2 FROM ded
           ON CONFLICT DO NOTHING RETURNING item_id
         ), grant_upd AS (
           UPDATE reward_grants
           SET payload = payload || $4::jsonb, applied_at = now()
           WHERE idempotency_key = $3 AND EXISTS (SELECT 1 FROM ins)
           RETURNING id
         )
         SELECT (SELECT quantity FROM ded) AS remaining,
                CASE WHEN (SELECT item_id FROM ins) IS NULL
                     THEN fl_fail('item_use_failed') ELSE 1 END AS ok`,
        [user.id, itemId, grantKey, JSON.stringify({ result })]);
      remaining = int(rows2[0].remaining);
    } else if (item.category === 'material') {
      const shards = Math.max(1, parseEffectValue(item.effect_ko));
      result = { kind: 'material', data_shards: shards };
      const rows2 = await sql(env,
        `WITH ded AS (
           UPDATE inventory SET quantity = quantity - 1
           WHERE user_id = $1 AND item_id = $2 AND quantity > 0 RETURNING quantity
         ), wal_ins AS (
           INSERT INTO wallets (user_id) SELECT $1 FROM ded
           ON CONFLICT DO NOTHING RETURNING user_id
         ), wal AS (
           UPDATE wallets SET data_shards = data_shards + $3, updated_at = now()
           WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ded) RETURNING user_id
         ), led AS (
           INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
           SELECT $1,'data_shards',$3,'material_dismantle',$2 FROM wal RETURNING id
         ), grant_upd AS (
           UPDATE reward_grants
           SET payload = payload || $5::jsonb, applied_at = now()
           WHERE idempotency_key = $4 AND EXISTS (SELECT 1 FROM wal)
           RETURNING id
         )
         SELECT (SELECT quantity FROM ded) AS remaining,
                CASE WHEN (SELECT quantity FROM ded) IS NULL
                     THEN fl_fail('item_use_failed') ELSE 1 END AS ok`,
        [user.id, itemId, shards, grantKey, JSON.stringify({ result })]);
      remaining = int(rows2[0].remaining);
    } else {
      throw new HttpError(400, 'not_usable', '사용할 수 없는 아이템입니다.');
    }
  } catch (e) {
    await releaseClaim();
    if (e.pgCode === '22P02') {
      if (item.category === 'blueprint') {
        const known = await sql(env,
          `SELECT 1 FROM user_blueprints WHERE user_id = $1 AND item_id = $2`,
          [user.id, itemId]).catch(() => []);
        if (known.length) {
          throw new HttpError(409, 'blueprint_known',
            '이미 적용된 설계도입니다. 아이템은 소모되지 않았습니다.');
        }
      }
      throw new HttpError(409, 'not_owned', '보유하지 않은 아이템입니다.');
    }
    throw e;
  }
  return json({ ok: true, result, remaining,
    wallet: await walletOut(env, user.id),
    energy: await currentEnergy(env, user.id),
    equipment: await equipmentState(env, user.id) });
}

async function handleInventory(request, env) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `SELECT i.item_id, i.quantity, d.kind, d.name_ko, d.name_en, d.tier,
            d.category, d.effect_ko, d.effect_en, d.obtain, d.sort
     FROM inventory i JOIN item_defs d ON d.id = i.item_id
     WHERE i.user_id = $1 AND i.quantity > 0 ORDER BY d.sort, i.item_id`, [user.id]);
  const equipment = await equipmentState(env, user.id);
  const equippedIds = new Set(equipment.equipped.map(e => e.item_id));
  return json({
    equipment,
    inventory: rows.map(r => ({
      equipped: equippedIds.has(r.item_id),
      item_id: r.item_id, quantity: int(r.quantity), kind: r.kind,
      name_ko: r.name_ko, name_en: r.name_en, tier: r.tier, rarity: r.tier,
      category: r.category, effect_ko: r.effect_ko, effect_en: r.effect_en,
      obtain: r.obtain, sort: int(r.sort),
    })),
  });
}

// ───────────────────────── 카탈로그 (로켓 변형 100종 / 아이템 100종) ─────────────────────────
//
// 도감용 조회 API. 비로그인(게스트)도 카탈로그는 볼 수 있고, 로그인 시 보유
// 수량이 함께 내려간다. 필터: ?tier=1..6 &rarity=common|rare|epic|legendary
// &category=lens|... &q=검색어. 전체 100종이라 한 번에 내려주고 프론트에서
// 추가 필터/정렬한다 (페이지네이션 불필요한 규모).

const CATALOG_RARITIES = ['common', 'rare', 'epic', 'legendary'];

function catalogFilters(url) {
  const tier = url.searchParams.get('tier');
  const rarity = url.searchParams.get('rarity');
  const category = url.searchParams.get('category');
  const qRaw = graphemeSlice((url.searchParams.get('q') || '').trim(), 40);
  const q = qRaw.replace(/[%_\\]/g, '\\$&'); // ILIKE 와일드카드 이스케이프
  if (tier !== null && !/^[1-6]$/.test(tier)) {
    throw new HttpError(400, 'bad_filter', 'tier는 1~6이어야 합니다.');
  }
  if (rarity !== null && !CATALOG_RARITIES.includes(rarity)) {
    throw new HttpError(400, 'bad_filter', 'rarity 값이 올바르지 않습니다.');
  }
  const CATALOG_CATEGORIES = ['lens', 'sensor', 'filter', 'mount', 'analyzer',
    'antenna', 'material', 'consumable', 'blueprint', 'collectible', 'box'];
  if (category !== null && !CATALOG_CATEGORIES.includes(category)) {
    throw new HttpError(400, 'bad_filter', 'category 값이 올바르지 않습니다.');
  }
  return { tier: tier ? Number(tier) : null, rarity, category, q };
}

function variantCatalogOut(r) {
  return {
    id: r.id, tier: int(r.tier), name_ko: r.name_ko, name_en: r.name_en,
    maker_ko: r.maker_ko, maker_en: r.maker_en, rarity: r.rarity,
    race_speed_factor: num(r.race_speed_factor), nominal_factor: num(r.nominal_factor),
    propellant_factor: num(r.propellant_factor),
    durability_wear: int(r.durability_wear), cooldown_hours: num(r.cooldown_hours),
    craft_credits: int(r.craft_credits), craft_shards: int(r.craft_shards),
    craftable: r.obtain !== 'event', obtain: r.obtain,
    hue_rotate: int(r.hue_rotate) ?? 0,
    owned_count: int(r.owned_count) ?? 0,
  };
}

async function handleCatalogRockets(request, env, url) {
  const user = await currentUser(request, env);
  const f = catalogFilters(url);
  const rows = await sql(env,
    `SELECT rv.*,
            (SELECT count(*)::int FROM user_rockets ur
             WHERE ur.variant_id = rv.id AND ur.user_id = $1) AS owned_count
     FROM rocket_variants rv
     WHERE ($2::int IS NULL OR rv.tier = $2)
       AND ($3::text IS NULL OR rv.rarity = $3)
       AND ($4 = '' OR rv.name_ko ILIKE '%' || $4 || '%'
                     OR rv.name_en ILIKE '%' || $4 || '%'
                     OR rv.maker_ko ILIKE '%' || $4 || '%'
                     OR rv.maker_en ILIKE '%' || $4 || '%')
     ORDER BY rv.sort`,
    [user?.id ?? null, f.tier, f.rarity, f.q]);
  // 등급 기본형 보유 수 (variant_id NULL)도 함께 알려준다
  let baseOwned = {};
  if (user) {
    const base = await sql(env,
      `SELECT tier, count(*)::int AS n FROM user_rockets
       WHERE user_id = $1 AND variant_id IS NULL GROUP BY tier`, [user.id]);
    baseOwned = Object.fromEntries(base.map(r => [int(r.tier), int(r.n)]));
  }
  return json({
    rockets: rows.map(variantCatalogOut),
    total: rows.length,
    base_owned: baseOwned,
    wallet: user ? await walletOut(env, user.id) : null,
    logged_in: !!user,
    server_time: new Date().toISOString(),
  });
}

async function handleCatalogItems(request, env, url) {
  const user = await currentUser(request, env);
  const f = catalogFilters(url);
  const rows = await sql(env,
    `SELECT d.id, d.kind, d.category, d.name_ko, d.name_en, d.tier AS rarity,
            d.effect_ko, d.effect_en, d.obtain, d.sort,
            COALESCE((SELECT i.quantity FROM inventory i
                      WHERE i.item_id = d.id AND i.user_id = $1), 0) AS owned_count
     FROM item_defs d
     WHERE d.category IS NOT NULL
       AND ($2::text IS NULL OR d.tier = $2)
       AND ($3::text IS NULL OR d.category = $3)
       AND ($4 = '' OR d.name_ko ILIKE '%' || $4 || '%'
                     OR d.name_en ILIKE '%' || $4 || '%')
     ORDER BY d.sort`,
    [user?.id ?? null, f.rarity || (f.tier ? (CATALOG_RARITIES[f.tier - 1] || '__none__') : null), f.category, f.q]);
  let discoveries = 0;
  const discount = user ? await craftDiscountFor(env, user.id) : 0;
  if (user) {
    const dc = await sql(env,
      `SELECT ((SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1) + (SELECT count(DISTINCT ref_id)::int FROM ledger WHERE user_id = $1 AND reason = 'test_discover')) AS n`,
      [user.id]).catch(() => [{ n: 0 }]);
    discoveries = int(dc[0]?.n) ?? 0;
  }
  return json({
    items: rows.map(r => {
      const listPrice = itemBuyPrice(r);
      const price = listPrice ? discountedCost(listPrice, discount) : null;
      const need = itemUnlockDiscoveries(r.rarity);
      return {
        id: r.id, kind: r.kind, category: r.category, rarity: r.rarity,
        name_ko: r.name_ko, name_en: r.name_en,
        effect_ko: r.effect_ko, effect_en: r.effect_en, obtain: r.obtain, sort: int(r.sort),
        owned_count: int(r.owned_count) ?? 0,
        buy_credits: price?.credits ?? null, buy_shards: price?.data_shards ?? null,
        market_only: itemMarketOnly(r.obtain),
        unlock_discoveries: need,
        unlocked: !!user && discoveries >= need,
      };
    }),
    total: rows.length,
    wallet: user ? await walletOut(env, user.id) : null,
    logged_in: !!user,
    discoveries,
    server_time: new Date().toISOString(),
  });
}

// ───────────────────────── 탐사권 거래소 · 소셜 · 알림 ─────────────────────────
//
// 로드맵 구현 (docs/PLAYTEST-20.md): 탐사권 고정가 거래 + 매수 제안 + 시세,
// 친구/팔로우/방명록, 인앱 알림 센터. 돈이 오가는 처리는 db/schema.sql의
// buy_planet_listing()/accept_planet_offer()가 원자적으로 맡는다.

const isUuid = v => UUID_RE.test(String(v || ''));

function planetListingOut(r, viewerId) {
  return {
    id: r.id, body_id: r.body_id,
    planet_name: r.planet_name, nickname: r.nickname || null,
    rarity_tier: r.rarity_tier, signal_grade: signalGrade(r.rarity_score),
    origin: r.origin || 'observed',
    seller_id: r.seller_id, seller_name: r.seller_name,
    discoverer_name: r.discoverer_name || null,
    price_credits: int(r.price_credits),
    created_at: r.created_at,
    is_mine: r.seller_id === viewerId,
  };
}

const PLANET_LISTING_SELECT = `
  SELECT pl.id, pl.body_id, pl.seller_id, pl.price_credits, pl.created_at,
         b.name AS planet_name, b.rarity_tier, b.rarity_score, b.origin,
         COALESCE(c.nickname,
           (SELECT payload->>'nickname' FROM reward_grants
             WHERE idempotency_key = 'test-nickname:' || pl.seller_id::text || ':' || pl.body_id::text))
           AS nickname,
         sp.name AS seller_name,
         COALESCE(dp.name,
           (SELECT p2.name FROM ledger l JOIN profiles p2 ON p2.id = l.user_id
             WHERE l.reason = 'test_discover' AND l.ref_id = pl.body_id::text
             ORDER BY l.created_at ASC LIMIT 1)) AS discoverer_name
  FROM planet_listings pl
  JOIN celestial_bodies b ON b.id = pl.body_id
  LEFT JOIN claims c ON c.body_id = pl.body_id AND c.owner_id = pl.seller_id
  JOIN profiles sp ON sp.id = pl.seller_id
  LEFT JOIN discoveries d ON d.body_id = pl.body_id
  LEFT JOIN profiles dp ON dp.id = d.discoverer_id`;

export function planetMarketListQuery(limit, offset, opts = {}) {
  const where = [`pl.status = 'active'`, sameWorldSql('sp.email', !!opts.isTest)];
  const params = [];
  // 장터 기본 목록은 내 매물까지 포함한다(is_mine 표시·취소).
  // 보관함 등록 관리는 mine=1로 내 매물만 본다.
  if (opts.viewerId && opts.mineOnly) {
    params.push(opts.viewerId);
    where.push(`pl.seller_id = $${params.length}`);
    }
  const q = graphemeSlice(String(opts.q || '').trim(), 40);
  if (q && opts.viewerId
      && ['내 매물', '내매물', 'your listing', 'my listing'].includes(q.toLowerCase())) {
    // 장터 검색창에 '내 매물'이라고 치면 내 탐사권 매물만 추린다.
    params.push(opts.viewerId);
    where.push(`pl.seller_id = $${params.length}`);
  } else if (q) {
    params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
    const i = params.length;
    where.push(`(b.name ILIKE $${i} OR c.nickname ILIKE $${i}
                 OR sp.name ILIKE $${i} OR dp.name ILIKE $${i})`);
  }
  if (opts.rarity) {
    if (!['common', 'rare', 'epic', 'legendary'].includes(opts.rarity)) {
      throw new HttpError(400, 'bad_filter', 'rarity 값이 올바르지 않습니다.');
    }
    params.push(opts.rarity);
    where.push(`b.rarity_tier = $${params.length}`);
  }
  if (opts.origin) {
    if (!['observed', 'theoretical'].includes(opts.origin)) {
      throw new HttpError(400, 'bad_filter', 'origin 값이 올바르지 않습니다.');
    }
    params.push(opts.origin);
    where.push(`b.origin = $${params.length}`);
  }
  if (opts.sort && !['recent', 'priceLow', 'priceHigh', 'grade', 'name'].includes(opts.sort)) {
    throw new HttpError(400, 'bad_filter', 'sort 값이 올바르지 않습니다.');
  }
  const countParams = params.slice();
  let order = {
    priceLow: 'pl.price_credits ASC, pl.id DESC',
    priceHigh: 'pl.price_credits DESC, pl.id DESC',
    grade: 'b.rarity_score DESC, pl.created_at DESC',
    name: 'b.name ASC, pl.id DESC',
  }[opts.sort];
  if (!order) {
    // 최신순에서는 내 매물을 먼저 보여줘 첫 페이지에서 밀리지 않게 한다.
    if (opts.viewerId && !opts.mineOnly) {
      params.push(opts.viewerId);
      order = `(pl.seller_id = $${params.length}) DESC, pl.created_at DESC, pl.id DESC`;
    } else order = 'pl.created_at DESC, pl.id DESC';
  }
  params.push(limit, offset);
  return {
    query: `${PLANET_LISTING_SELECT}
            WHERE ${where.join(' AND ')}
            ORDER BY ${order}
            LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
    countQuery: `SELECT count(*)::int AS n
            FROM planet_listings pl
            JOIN celestial_bodies b ON b.id = pl.body_id
            LEFT JOIN claims c ON c.body_id = pl.body_id AND c.owner_id = pl.seller_id
            JOIN profiles sp ON sp.id = pl.seller_id
            LEFT JOIN discoveries d ON d.body_id = pl.body_id
            LEFT JOIN profiles dp ON dp.id = d.discoverer_id
            WHERE ${where.join(' AND ')}`,
    countParams,
  };
}

/** GET /api/market/planets?limit=&offset= — 탐사권 고정가 등록 목록 */
async function handlePlanetMarketList(request, env, url) {
  const user = await currentUser(request, env); // 게스트도 매물 조회 가능
  const { limit, offset } = parseLimitOffset(url.searchParams);
  const q = planetMarketListQuery(limit + 1, offset, {
    q: url.searchParams.get('q') || '',
    rarity: url.searchParams.get('rarity') || '',
    origin: url.searchParams.get('origin') || '',
    sort: url.searchParams.get('sort') || 'recent',
    isTest: isTestUser(user),
    viewerId: user?.id ?? null,
    mineOnly: parseMineParam(url.searchParams),
  });
  const [rows, counts] = await sqlBatch(env, [
    q,
    { query: q.countQuery, params: q.countParams },
  ]);
  const page = rows.slice(0, limit);
  return json({
    listings: page.map(r => planetListingOut(r, user?.id ?? null)),
    total: counts[0]?.n ?? page.length,
    offset, limit,
    has_more: rows.length > limit,
    fee_rate: PLANET_TRADE_FEE_RATE,
    wallet: user ? await walletOut(env, user.id) : null,
    server_time: new Date().toISOString(),
  });
}

async function testPlanetOwner(env, bodyId) {
  const rows = await sql(env,
    `SELECT g.user_id, p.name, p.email
       FROM reward_grants g JOIN profiles p ON p.id = g.user_id
      WHERE g.source = 'test_launch' AND g.payload->>'body_id' = $1::uuid::text
        AND (g.payload->>'eta_at')::timestamptz <= now()
        AND ${isTestEmailSql('p.email')}
      ORDER BY (g.payload->>'eta_at')::timestamptz ASC LIMIT 1`, [bodyId]).catch(() => []);
  return rows[0] || null;
}
async function runTestPlanetTrade(env, { listingId = null, offerId = null, buyerId, sellerId, bodyId, price }) {
  const fees = planetTradeFees(price);
  const fee = fees.fee_credits;
  const discRows = await sql(env,
    `SELECT l.user_id FROM ledger l JOIN profiles p ON p.id = l.user_id
      WHERE l.reason = 'test_discover' AND l.ref_id = $1::uuid::text
        AND ${isTestEmailSql('p.email')}
      ORDER BY l.created_at ASC LIMIT 1`, [bodyId]).catch(() => []);
  const discovererId = discRows[0]?.user_id || null;
  const royalty = discovererId ? fees.royalty_credits : 0;
  const burn = fees.burn_credits + (discovererId ? 0 : fees.royalty_credits);
  const rows = await sql(env,
    `WITH lock AS (
       SELECT pg_advisory_xact_lock(hashtext('body:' || $3::uuid::text)) AS v
     ), own AS (
       SELECT 1 FROM reward_grants, lock
        WHERE user_id = $2 AND source = 'test_launch'
          AND payload->>'body_id' = $3::uuid::text
          AND (payload->>'eta_at')::timestamptz <= now() LIMIT 1
     ), pay AS (
       UPDATE wallets SET credits = credits - $4, updated_at = now()
        WHERE user_id = $1 AND credits >= $4 AND EXISTS (SELECT 1 FROM own)
        RETURNING user_id
     ), recv AS (
       UPDATE wallets SET credits = credits + $5, updated_at = now()
        WHERE user_id = $2 AND EXISTS (SELECT 1 FROM pay)
        RETURNING user_id
     ), sold AS (
       UPDATE reward_grants SET source = 'test_launch_sold'
        WHERE user_id = $2 AND source = 'test_launch'
          AND payload->>'body_id' = $3::uuid::text
          AND EXISTS (SELECT 1 FROM recv)
        RETURNING id
     ), bought AS (
       INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
       SELECT $1, 'test_launch',
              jsonb_build_object('body_id', $3::uuid::text, 'eta_at', now()::text,
                'launched_at', now()::text, 'mission_id', 'test-trade-' || gen_random_uuid()::text,
                'route', 'trade', 'is_discoverer', false),
              'test-planet-trade:' || gen_random_uuid()::text, now()
        WHERE EXISTS (SELECT 1 FROM sold)
       RETURNING id
     ), lst AS (
       UPDATE planet_listings SET status = 'sold', buyer_id = $1,
              fee_credits = $6, royalty_credits = $10, sold_at = now()
        WHERE id = $7 AND status = 'active' AND EXISTS (SELECT 1 FROM bought)
       RETURNING id
     ), off AS (
       UPDATE planet_offers SET status = 'accepted', resolved_at = now()
        WHERE id = $8 AND status = 'pending' AND EXISTS (SELECT 1 FROM bought)
       RETURNING id
     ), roy AS (
       UPDATE wallets SET credits = credits + $10, updated_at = now()
        WHERE user_id = $9 AND $10 > 0 AND EXISTS (SELECT 1 FROM bought)
       RETURNING user_id
     ), trade AS (
       INSERT INTO planet_trades (body_id, seller_id, buyer_id, discoverer_id,
         price_credits, fee_credits, royalty_credits, burn_credits,
         season_pool_credits, listing_id, offer_id)
       SELECT $3, $2, $1, $9, $4, $6, $10, $11, $12, $7, $8
        WHERE EXISTS (SELECT 1 FROM bought)
       RETURNING id
     ), clean_lst AS (
       UPDATE planet_listings SET status = 'cancelled', cancelled_at = now()
        WHERE body_id = $3 AND status = 'active'
          AND ($7::uuid IS NULL OR id <> $7)
          AND EXISTS (SELECT 1 FROM trade)
       RETURNING id
     ), clean_off AS (
       UPDATE planet_offers SET status = 'expired', resolved_at = now()
        WHERE body_id = $3 AND status = 'pending'
          AND ($8::uuid IS NULL OR id <> $8)
          AND EXISTS (SELECT 1 FROM trade)
       RETURNING id
     ), led AS (
       INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1, 'credits', -($4::bigint), 'planet_bought', $3::uuid::text
        WHERE EXISTS (SELECT 1 FROM bought)
       UNION ALL
       SELECT $2, 'credits', $5::bigint, 'planet_sold', $3::uuid::text
        WHERE EXISTS (SELECT 1 FROM bought)
       UNION ALL
       SELECT $9, 'credits', $10::bigint, 'planet_royalty', $3::uuid::text
        WHERE EXISTS (SELECT 1 FROM roy)
       RETURNING id
     )
     SELECT CASE WHEN (SELECT id FROM bought) IS NULL
                   OR ($7::uuid IS NOT NULL AND (SELECT id FROM lst) IS NULL)
                   OR ($8::uuid IS NOT NULL AND (SELECT id FROM off) IS NULL)
                 THEN fl_fail('test_trade_failed') ELSE 1 END AS ok`,
    [buyerId, sellerId, bodyId, price, price - fee, fee, listingId, offerId,
     discovererId, royalty, burn, fees.season_pool_credits]);
  void rows;
  return { fee_credits: fee, royalty_credits: royalty };
}

/** POST /api/market/planets {body_id, price_credits} — 보유 탐사권 등록 */
async function handlePlanetMarketCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('planet-market-list:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const bodyId = typeof body.body_id === 'string' ? body.body_id : '';
  const price = validatePlanetPrice(body.price_credits);
  if (!isUuid(bodyId)) {
    throw new HttpError(400, 'bad_request', '등록하실 행성을 골라 주세요.');
  }
  if (price === null) {
    throw new HttpError(400, 'bad_price',
      `가격은 크레딧 ${PLANET_PRICE_MIN.toLocaleString()}개부터 ${PLANET_PRICE_MAX.toLocaleString()}개 사이의 정수로 정해 주세요.`);
  }
  let rows;
  try {
    rows = isTestUser(user)
      ? await sql(env,
        `WITH lock AS (
           SELECT pg_advisory_xact_lock(hashtext('body:' || $1::uuid::text)) AS v
         )
         INSERT INTO planet_listings (body_id, seller_id, price_credits)
         SELECT $1, $2, $3 FROM lock
         WHERE EXISTS (SELECT 1 FROM reward_grants
                        WHERE user_id = $2 AND source = 'test_launch'
                          AND payload->>'body_id' = $1::uuid::text
                          AND (payload->>'eta_at')::timestamptz <= now())
         RETURNING id`,
        [bodyId, user.id, price])
      : await sql(env,
        `WITH lock AS (
           SELECT pg_advisory_xact_lock(hashtext('body:' || $1::uuid::text)) AS v
         )
         INSERT INTO planet_listings (body_id, seller_id, price_credits)
         SELECT body_id, $2, $3 FROM claims, lock
         WHERE body_id = $1 AND owner_id = $2
         RETURNING id`,
        [bodyId, user.id, price]);
  } catch (e) {
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'already_listed', '이미 거래소에 등록하신 행성입니다.');
    }
    throw e;
  }
  if (!rows.length) {
    const found = await sql(env,
      `SELECT b.id, c.owner_id FROM celestial_bodies b
       LEFT JOIN claims c ON c.body_id = b.id WHERE b.id = $1`, [bodyId]);
    if (!found.length) throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
    throw new HttpError(403, 'not_owner', '보유하신 탐사권만 거래소에 등록하실 수 있습니다.');
  }
  const listed = await sql(env,
    `${PLANET_LISTING_SELECT} WHERE pl.id = $1`, [rows[0].id]);
  if (!listed.length) { // 등록 직후 바로 판매된 극단적인 경합
    return json({ listing: { id: rows[0].id, body_id: bodyId, seller_id: user.id,
                             price_credits: price, is_mine: true } }, 201);
  }
  return json({ listing: planetListingOut(listed[0], user.id) }, 201);
}

const PLANET_TRADE_ERRORS = {
  listing_not_found: [404, '등록을 찾을 수 없습니다.'],
  listing_not_active: [409, '이미 판매됐거나 취소된 등록입니다.'],
  own_listing: [409, '보유하신 탐사권은 직접 구매하실 수 없습니다.'],
  offer_not_found: [404, '제안을 찾을 수 없습니다.'],
  not_seller: [403, '탐사권 보유자만 제안을 수락하실 수 있습니다.'],
  offer_not_pending: [409, '이미 처리된 제안입니다.'],
  not_claimed: [409, '아직 탐사권이 확보되지 않은 행성입니다.'],
  not_owner: [409, '판매자가 더 이상 이 탐사권을 보유하고 있지 않습니다.'],
  own_planet: [409, '보유하신 행성에는 거래하실 수 없습니다.'],
  bad_price: [400, '가격이 올바르지 않습니다.'],
  insufficient_credits: [402, '크레딧이 부족합니다. 지갑을 확인해 주세요.'],
};

function planetTradeOut(r) {
  return {
    id: r.out_trade_id, body_id: r.out_body_id,
    planet_name: r.out_planet_name,
    seller_id: r.out_seller_id, buyer_id: r.out_buyer_id,
    discoverer_id: r.out_discoverer_id || null,
    price_credits: int(r.out_price_credits),
    fee_credits: int(r.out_fee_credits),
    royalty_credits: int(r.out_royalty_credits),
    burn_credits: int(r.out_burn_credits),
    season_pool_credits: int(r.out_season_pool_credits),
  };
}

async function runPlanetTrade(env, fnSql, params) {
  let rows;
  try {
    rows = await sql(env, fnSql, params);
  } catch (e) {
    const code = String(e.message || '').trim();
    const mapped = PLANET_TRADE_ERRORS[code];
    if (mapped) throw new HttpError(mapped[0], code, mapped[1]);
    throw e;
  }
  return planetTradeOut(rows[0]);
}

/** POST /api/market/planets/:id/buy — 고정가 등록 원자 구매 */
async function handlePlanetMarketBuy(request, env, listingId) {
  const user = await requireUser(request, env);
  rateLimit('planet-market-buy:' + user.id, 30, 3600_000);
  const seller = await sql(env,
    `SELECT sp.email, pl.seller_id, pl.body_id, pl.price_credits, pl.status,
            b.name AS planet_name
       FROM planet_listings pl JOIN profiles sp ON sp.id = pl.seller_id
       JOIN celestial_bodies b ON b.id = pl.body_id
      WHERE pl.id = $1`, [listingId]);
  if (!seller.length || isTestAccountEmail(seller[0].email) !== isTestUser(user)) {
    throw new HttpError(404, 'listing_not_found', '등록을 찾을 수 없습니다.');
  }
  if (seller[0].seller_id === user.id) {
    throw new HttpError(409, 'own_listing', '보유하신 탐사권은 직접 구매하실 수 없습니다.');
  }
  if (isTestUser(user)) {
    const l = seller[0];
    if (l.status !== 'active') throw new HttpError(409, 'listing_not_active', '이미 판매됐거나 취소된 등록입니다.');
    if (l.seller_id === user.id) throw new HttpError(409, 'own_listing', '보유하신 탐사권은 직접 구매하실 수 없습니다.');
    let trade;
    try {
      trade = await runTestPlanetTrade(env, { listingId, buyerId: user.id,
        sellerId: l.seller_id, bodyId: l.body_id, price: int(l.price_credits) });
    } catch (e) {
      if (e.pgCode === '22P02') throw new HttpError(409, 'insufficient_credits', '크레딧이 부족하거나 판매자가 더 이상 보유하지 않습니다.');
      throw e;
    }
    await notify(env, { userId: l.seller_id, kind: 'planet_sold',
      title: '탐사권이 판매됐습니다',
      body: `${l.planet_name} 탐사권이 크레딧 ${int(l.price_credits).toLocaleString()}개에 판매됐습니다.`,
      refId: l.body_id, dedupeKey: `test-planet-sold:${listingId}` }).catch(() => {});
    return json({ ok: true, test_mode: true,
      trade: { body_id: l.body_id, planet_name: l.planet_name,
        seller_id: l.seller_id, buyer_id: user.id,
        price_credits: int(l.price_credits), fee_credits: trade.fee_credits,
        royalty_credits: 0 },
      price_credits: int(l.price_credits), fee_credits: trade.fee_credits,
      royalty_credits: 0, wallet: await walletOut(env, user.id) });
  }
  const trade = await runPlanetTrade(env,
    `SELECT * FROM buy_planet_listing($1, $2)`, [listingId, user.id]);
  return json({
    ok: true, trade,
    price_credits: trade.price_credits,
    fee_credits: trade.fee_credits,
    royalty_credits: trade.royalty_credits,
    wallet: user ? await walletOut(env, user.id) : null,
  });
}

/** DELETE /api/market/planets/:id — 본인 등록 취소 */
async function handlePlanetMarketCancel(request, env, listingId) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `UPDATE planet_listings SET status = 'cancelled', cancelled_at = now()
     WHERE id = $1 AND seller_id = $2 AND status = 'active'
     RETURNING id`, [listingId, user.id]);
  if (!rows.length) {
    throw new HttpError(404, 'listing_not_found', '취소하실 수 있는 등록이 없습니다.');
  }
  return json({ ok: true, id: rows[0].id });
}

function planetOfferOut(r) {
  return {
    id: r.id, body_id: r.body_id,
    planet_name: r.planet_name, nickname: r.nickname || null,
    rarity_tier: r.rarity_tier, signal_grade: signalGrade(r.rarity_score),
    origin: r.origin || 'observed',
    buyer_id: r.buyer_id, buyer_name: r.buyer_name,
    seller_id: r.seller_id, seller_name: r.seller_name,
    price_credits: int(r.price_credits),
    status: r.status,
    created_at: r.created_at,
    resolved_at: r.resolved_at || null,
  };
}

const PLANET_OFFER_SELECT = `
  SELECT o.id, o.body_id, o.buyer_id, o.seller_id, o.price_credits,
         o.status, o.created_at, o.resolved_at,
         b.name AS planet_name, b.rarity_tier, b.rarity_score, b.origin,
         c.nickname, bp.name AS buyer_name, sp.name AS seller_name
  FROM planet_offers o
  JOIN celestial_bodies b ON b.id = o.body_id
  LEFT JOIN claims c ON c.body_id = o.body_id
  JOIN profiles bp ON bp.id = o.buyer_id
  JOIN profiles sp ON sp.id = o.seller_id`;

/** POST /api/market/planets/offers {body_id, price_credits} — 매수 제안 */
async function handlePlanetOfferCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('planet-offer:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const bodyId = typeof body.body_id === 'string' ? body.body_id : '';
  const price = validatePlanetPrice(body.price_credits);
  if (!isUuid(bodyId)) {
    throw new HttpError(400, 'bad_request', '제안하실 행성을 골라 주세요.');
  }
  if (price === null) {
    throw new HttpError(400, 'bad_price',
      `제안 가격은 크레딧 ${PLANET_PRICE_MIN.toLocaleString()}개부터 ${PLANET_PRICE_MAX.toLocaleString()}개 사이의 정수로 정해 주세요.`);
  }
  const found = await sql(env,
    `SELECT b.name AS planet_name, c.owner_id, c.nickname, op.email AS owner_email
     FROM celestial_bodies b LEFT JOIN claims c ON c.body_id = b.id
     LEFT JOIN profiles op ON op.id = c.owner_id
     WHERE b.id = $1`, [bodyId]);
  if (!found.length) throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  const planet = found[0];
  if (isTestUser(user) && !planet.owner_id) {
    const owner = await testPlanetOwner(env, bodyId);
    if (owner) { planet.owner_id = owner.user_id; planet.owner_email = owner.email; }
  }
  if (planet.owner_id && isTestAccountEmail(planet.owner_email) !== isTestUser(user)) {
    throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  }
  if (!planet.owner_id) {
    throw new HttpError(409, 'not_claimed',
      '아직 탐사권이 확보되지 않은 행성입니다. 먼저 도착 경주에 참여해 보세요.');
  }
  if (planet.owner_id === user.id) {
    throw new HttpError(409, 'own_planet', '보유하신 행성에는 매수 제안을 하실 수 없습니다.');
  }
  await sql(env,
    `UPDATE planet_offers SET status = 'expired', resolved_at = now()
     WHERE status = 'pending' AND created_at < now() - interval '7 days'
       AND (buyer_id = $1 OR seller_id = $1)`, [user.id]).catch(() => {});
  const wallet = await walletOut(env, user.id).catch(() => null);
  if (wallet && wallet.credits < price) {
    throw new HttpError(402, 'insufficient_credits',
      `제안 가격보다 크레딧이 부족합니다. 보유 ${wallet.credits.toLocaleString()} · 제안 ${price.toLocaleString()}`);
  }
  let rows;
  try {
    // 제안하는 사이 소유자가 바뀌지 않았는지까지 한 문장으로 확인한다
    rows = await sql(env,
      `WITH lock AS (
         SELECT pg_advisory_xact_lock(hashtext('body:' || $1::uuid::text)) AS v
       )
       INSERT INTO planet_offers (body_id, buyer_id, seller_id, price_credits)
       SELECT $1,$2,$3,$4 FROM lock
       WHERE EXISTS (SELECT 1 FROM claims WHERE body_id = $1 AND owner_id = $3)
          OR EXISTS (SELECT 1 FROM reward_grants
                      WHERE user_id = $3 AND source = 'test_launch'
                        AND payload->>'body_id' = $1::uuid::text
                        AND (payload->>'eta_at')::timestamptz <= now())
       RETURNING id`,
      [bodyId, user.id, planet.owner_id, price]);
  } catch (e) {
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'already_offered',
        '이미 이 행성에 제안하신 가격이 있습니다. 기존 제안을 취소하신 뒤 다시 제안해 주세요.');
    }
    throw e;
  }
  if (!rows.length) {
    throw new HttpError(409, 'not_owner',
      '탐사권 보유자가 방금 바뀌었습니다. 행성 정보를 새로 확인해 주세요.');
  }
  await notify(env, {
    userId: planet.owner_id,
    kind: 'planet_offer',
    title: '탐사권 매수 제안이 도착했습니다',
    body: `${user.name} 탐사대장님이 ${planetDisplayName(planet.planet_name, planet.nickname)} 탐사권을 크레딧 ${price.toLocaleString()}개에 사겠다고 제안하셨습니다. 거래소에서 확인해 주세요.`,
    refId: bodyId,
    dedupeKey: `planet-offer:${rows[0].id}`,
  });
  const offered = await sql(env,
    `${PLANET_OFFER_SELECT} WHERE o.id = $1`, [rows[0].id]);
  return json({ offer: planetOfferOut(offered[0]) }, 201);
}

/** GET /api/market/planets/offers — 받은 제안 / 보낸 제안 */
async function handlePlanetOffersList(request, env, url) {
  const user = await requireUser(request, env);
  await sql(env,
    `UPDATE planet_offers SET status = 'expired', resolved_at = now()
     WHERE status = 'pending' AND created_at < now() - interval '7 days'
       AND (buyer_id = $1 OR seller_id = $1)`, [user.id]).catch(() => {});
  const { limit, offset } = url
    ? parseLimitOffset(url.searchParams, { defaultLimit: 50, maxLimit: 100 })
    : { limit: 50, offset: 0 };
  const [incoming, outgoing] = await sqlBatch(env, [
    { query: `${PLANET_OFFER_SELECT} WHERE o.seller_id = $1
                AND ${sameWorldSql('bp.email', isTestUser(user))}
              ORDER BY o.created_at DESC, o.id DESC LIMIT $2 OFFSET $3`,
      params: [user.id, limit + 1, offset] },
    { query: `${PLANET_OFFER_SELECT} WHERE o.buyer_id = $1
                AND ${sameWorldSql('sp.email', isTestUser(user))}
              ORDER BY o.created_at DESC, o.id DESC LIMIT $2 OFFSET $3`,
      params: [user.id, limit + 1, offset] },
  ]);
  return json({
    incoming: incoming.slice(0, limit).map(planetOfferOut),
    outgoing: outgoing.slice(0, limit).map(planetOfferOut),
    offset, limit,
    has_more: incoming.length > limit || outgoing.length > limit,
    fee_rate: PLANET_TRADE_FEE_RATE,
    wallet: user ? await walletOut(env, user.id) : null,
    server_time: new Date().toISOString(),
  });
}

/** POST /api/market/planets/offers/:id/accept — 제안 수락 (원자 거래) */
async function handlePlanetOfferAccept(request, env, offerId) {
  const user = await requireUser(request, env);
  const buyerRows = await sql(env,
    `SELECT bp.email AS buyer_email, o.buyer_id, o.seller_id, o.body_id,
            o.price_credits, o.status, b.name AS planet_name
       FROM planet_offers o
       JOIN profiles bp ON bp.id = o.buyer_id
       JOIN celestial_bodies b ON b.id = o.body_id
      WHERE o.id = $1`, [offerId]);
  rateLimit('planet-offer-accept:' + user.id, 30, 3600_000);
  if (isTestUser(user)) {
    const o = buyerRows[0];
    if (!o || !isTestAccountEmail(o.buyer_email)) {
      throw new HttpError(404, 'offer_not_found', '제안을 찾을 수 없습니다.');
    }
    if (o.seller_id !== user.id) throw new HttpError(403, 'not_seller', '탐사권 보유자만 제안을 수락하실 수 있습니다.');
    if (o.status !== 'pending') throw new HttpError(409, 'offer_not_pending', '이미 처리된 제안입니다.');
    let trade;
    try {
      trade = await runTestPlanetTrade(env, { offerId, buyerId: o.buyer_id,
        sellerId: user.id, bodyId: o.body_id, price: int(o.price_credits) });
    } catch (e) {
      if (e.pgCode === '22P02') throw new HttpError(409, 'insufficient_credits', '제안자의 크레딧이 부족하거나 더 이상 보유하지 않습니다.');
      throw e;
    }
    await notify(env, { userId: o.buyer_id, kind: 'planet_offer_accepted',
      title: '탐사권 제안이 수락됐습니다',
      body: `${o.planet_name} 탐사권 제안이 수락됐습니다.`,
      refId: o.body_id, dedupeKey: `test-planet-offer-accepted:${offerId}` }).catch(() => {});
    return json({ ok: true, test_mode: true,
      trade: { body_id: o.body_id, planet_name: o.planet_name,
        seller_id: user.id, buyer_id: o.buyer_id,
        price_credits: int(o.price_credits), fee_credits: trade.fee_credits,
        royalty_credits: 0 },
      price_credits: int(o.price_credits), fee_credits: trade.fee_credits,
      royalty_credits: 0, wallet: await walletOut(env, user.id) });
  }
  const trade = await runPlanetTrade(env,
    `SELECT * FROM accept_planet_offer($1, $2)`, [offerId, user.id]);
  return json({
    ok: true, trade,
    price_credits: trade.price_credits,
    fee_credits: trade.fee_credits,
    royalty_credits: trade.royalty_credits,
    wallet: user ? await walletOut(env, user.id) : null,
  });
}

/** POST /api/market/planets/offers/:id/reject|cancel — 대기 중인 제안만 */
async function handlePlanetOfferResolve(request, env, offerId, action) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `SELECT o.id, o.buyer_id, o.seller_id, o.status,
            bp.email AS buyer_email, sp.email AS seller_email
     FROM planet_offers o
     JOIN profiles bp ON bp.id = o.buyer_id
     JOIN profiles sp ON sp.id = o.seller_id
     WHERE o.id = $1`,
    [offerId]);
  if (!rows.length) throw new HttpError(404, 'offer_not_found', '제안을 찾을 수 없습니다.');
  const offer = rows[0];
  if (isTestAccountEmail(offer.buyer_email) !== isTestAccountEmail(offer.seller_email)) {
    throw new HttpError(404, 'offer_not_found', '제안을 찾을 수 없습니다.');
  }
  if (action === 'reject' && offer.seller_id !== user.id) {
    throw new HttpError(403, 'not_seller', '탐사권 보유자만 제안을 거절하실 수 있습니다.');
  }
  if (action === 'cancel' && offer.buyer_id !== user.id) {
    throw new HttpError(403, 'not_buyer', '제안하신 분만 제안을 취소하실 수 있습니다.');
  }
  if (offer.status !== 'pending') {
    throw new HttpError(409, 'offer_not_pending', '이미 처리된 제안입니다.');
  }
  const nextStatus = action === 'reject' ? 'rejected' : 'cancelled';
  const updated = await sql(env,
    `UPDATE planet_offers SET status = $2, resolved_at = now()
     WHERE id = $1 AND status = 'pending'
     RETURNING id, status`, [offerId, nextStatus]);
  if (!updated.length) {
    throw new HttpError(409, 'offer_not_pending', '이미 처리된 제안입니다.');
  }
  return json({ ok: true, id: offerId, status: nextStatus });
}

/** GET /api/planets/:id/trades — 탐사권 시세 히스토리 */
async function handlePlanetTrades(request, env, bodyId, url) {
  const viewer = await currentUser(request, env);
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 50, maxLimit: 100 });
  const [planets, trades, counts] = await sqlBatch(env, [
    { query: `SELECT id, name FROM celestial_bodies WHERE id = $1`, params: [bodyId] },
    { query: `SELECT t.id, t.body_id, t.price_credits, t.fee_credits, t.royalty_credits,
                     t.burn_credits, t.season_pool_credits, t.created_at,
                     t.seller_id, t.buyer_id,
                     sp.name AS seller_name, bp.name AS buyer_name
              FROM planet_trades t
              JOIN profiles sp ON sp.id = t.seller_id
              JOIN profiles bp ON bp.id = t.buyer_id
              WHERE t.body_id = $1
                AND ${sameWorldSql('sp.email', isTestUser(viewer))}
                AND ${sameWorldSql('bp.email', isTestUser(viewer))}
              ORDER BY t.created_at DESC, t.id DESC
              LIMIT $2 OFFSET $3`,
      params: [bodyId, limit + 1, offset] },
    { query: `SELECT count(*)::int AS n FROM planet_trades t JOIN profiles sp ON sp.id = t.seller_id JOIN profiles bp ON bp.id = t.buyer_id WHERE t.body_id = $1 AND ${sameWorldSql('sp.email', isTestUser(viewer))} AND ${sameWorldSql('bp.email', isTestUser(viewer))}`,
      params: [bodyId] },
  ]);
  if (!planets.length) throw new HttpError(404, 'planet_not_found', '행성을 찾을 수 없습니다.');
  const page = trades.slice(0, limit);
  return json({
    trades: page.map(t => ({
      id: t.id, body_id: t.body_id,
      price_credits: int(t.price_credits),
      fee_credits: int(t.fee_credits),
      royalty_credits: int(t.royalty_credits),
      burn_credits: int(t.burn_credits),
      season_pool_credits: int(t.season_pool_credits),
      seller_id: t.seller_id, seller_name: t.seller_name,
      buyer_id: t.buyer_id, buyer_name: t.buyer_name,
      created_at: t.created_at,
    })),
    total: counts[0]?.n ?? page.length,
    offset, limit,
    has_more: trades.length > limit,
  });
}

function guestbookOut(r, viewerId, profileId) {
  return {
    id: r.id,
    author_id: r.author_id, author_name: r.author_name,
    message: r.message,
    created_at: r.created_at,
    is_mine: !!viewerId && r.author_id === viewerId,
    can_delete: !!viewerId && (r.author_id === viewerId || profileId === viewerId),
  };
}

/** GET /api/users/:id — 탐사대장 프로필 + 팔로우 상태 + 방명록 */
async function handleUserProfile(request, env, targetId, url) {
  const viewer = await currentUser(request, env);
  const { limit, offset } = url
    ? parseLimitOffset(url.searchParams, { defaultLimit: 50, maxLimit: 100 })
    : { limit: 50, offset: 0 };
  const [profiles, follows, guestbook] = await sqlBatch(env, [
    { query: `SELECT p.id, p.name, p.title_id, p.created_at,
                     ((SELECT count(*)::int FROM discoveries d
                        WHERE d.discoverer_id = p.id)
                      + (SELECT count(DISTINCT ref_id)::int FROM ledger
                          WHERE user_id = p.id AND reason = 'test_discover')) AS discoveries,
                     ((SELECT count(*)::int FROM claims c
                        WHERE c.owner_id = p.id)
                      + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants
                          WHERE user_id = p.id AND source = 'test_launch'
                            AND (payload->>'eta_at')::timestamptz <= now())) AS claims,
                     ((SELECT count(*)::int FROM missions m
                        WHERE m.user_id = p.id AND m.status = 'arrived_won')
                      + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants
                          WHERE user_id = p.id AND source = 'test_launch'
                            AND (payload->>'eta_at')::timestamptz <= now())) AS arrivals_won,
                     ((SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
                        FROM claims c JOIN celestial_bodies b ON b.id = c.body_id
                       WHERE c.owner_id = p.id)
                      + (SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
                          FROM (SELECT DISTINCT payload->>'body_id' AS bid FROM reward_grants
                                 WHERE user_id = p.id AND source = 'test_launch'
                                   AND (payload->>'eta_at')::timestamptz <= now()) tb
                          JOIN celestial_bodies b ON b.id::text = tb.bid)) AS score
              FROM profiles p WHERE p.id = $1 AND ${sameWorldSql('p.email', isTestUser(viewer))}
`, params: [targetId] },
    { query: `SELECT
                (SELECT count(*)::int FROM follows f JOIN profiles fp ON fp.id = f.follower_id
                  WHERE f.followee_id = $1 AND ${sameWorldSql('fp.email', isTestUser(viewer))}) AS followers,
                (SELECT count(*)::int FROM follows f JOIN profiles fp ON fp.id = f.followee_id
                  WHERE f.follower_id = $1 AND ${sameWorldSql('fp.email', isTestUser(viewer))}) AS following,
                EXISTS (SELECT 1 FROM follows
                         WHERE follower_id = $2 AND followee_id = $1) AS is_following`,
      params: [targetId, viewer?.id ?? null] },
    { query: `SELECT g.id, g.author_id, g.message, g.created_at, ap.name AS author_name
              FROM guestbook_entries g JOIN profiles ap ON ap.id = g.author_id
              WHERE g.profile_id = $1 AND ${sameWorldSql('ap.email', isTestUser(viewer))}
              ORDER BY g.created_at DESC, g.id DESC LIMIT $2 OFFSET $3`,
      params: [targetId, limit + 1, offset] },
  ]);
  if (!profiles.length) {
    throw new HttpError(404, 'user_not_found', '탐사대장을 찾을 수 없습니다.');
  }
  const p = profiles[0];
  const f = follows[0] || {};
  return json({
    user: {
      id: p.id, name: p.name, title_id: p.title_id || null,
      title: titleOut(p.title_id),
      discoveries: int(p.discoveries) ?? 0,
      claims: int(p.claims) ?? 0,
      arrivals_won: int(p.arrivals_won) ?? 0,
      won: int(p.arrivals_won) ?? 0,
      score: int(p.score) ?? 0,
      created_at: p.created_at,
    },
    is_self: !!viewer && viewer.id === targetId,
    is_following: !!f.is_following,
    followers: int(f.followers) ?? 0,
    following: int(f.following) ?? 0,
    guestbook: guestbook.slice(0, limit).map(g => guestbookOut(g, viewer?.id, targetId)),
    guestbook_offset: offset, guestbook_limit: limit,
    guestbook_has_more: guestbook.length > limit,
  });
}

/** POST /api/users/:id/follow — 팔로우 토글 */
async function handleFollowToggle(request, env, targetId) {
  const user = await requireUser(request, env);
  rateLimit('follow:' + user.id, 60, 3600_000);
  if (targetId === user.id) {
    throw new HttpError(400, 'bad_request', '자기 자신은 팔로우하실 수 없습니다.');
  }
  const found = await sql(env,
    `SELECT id, name FROM profiles WHERE id = $1 AND ${sameWorldSql('email', isTestUser(user))}
`, [targetId]);
  if (!found.length) throw new HttpError(404, 'user_not_found', '탐사대장을 찾을 수 없습니다.');
  const removed = await sql(env,
    `DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2
     RETURNING follower_id`, [user.id, targetId]);
  let following = false;
  if (!removed.length) {
    const inserted = await sql(env,
      `INSERT INTO follows (follower_id, followee_id) VALUES ($1,$2)
       ON CONFLICT DO NOTHING RETURNING follower_id`, [user.id, targetId]);
    following = true;
    if (inserted.length) {
      const today = new Date().toISOString().slice(0, 10);
      await notify(env, {
        userId: targetId,
        kind: 'follow',
        title: '새 팔로워가 생겼습니다',
        body: `${user.name} 탐사대장님이 탐사대장님의 탐사를 팔로우하기 시작했습니다.`,
        refId: user.id,
        dedupeKey: `follow:${user.id}:${targetId}:${today}`,
      });
    }
  }
  const counts = await sql(env,
    `SELECT (SELECT count(*)::int FROM follows f JOIN profiles fp ON fp.id = f.follower_id
              WHERE f.followee_id = $1 AND ${sameWorldSql('fp.email', isTestUser(user))}) AS followers,
            (SELECT count(*)::int FROM follows f JOIN profiles fp ON fp.id = f.followee_id
              WHERE f.follower_id = $1 AND ${sameWorldSql('fp.email', isTestUser(user))}) AS following_count`,
    [targetId]);
  return json({
    ok: true, following,
    followers: counts[0]?.followers ?? 0,
    following_count: counts[0]?.following_count ?? 0,
  });
}

/** POST /api/users/:id/guestbook {message} — 방명록 한 줄 */
async function handleGuestbookCreate(request, env, targetId) {
  const user = await requireUser(request, env);
  rateLimit('guestbook:' + user.id, 20, 3600_000);
  const body = await readJson(request);
  const v = validateGuestbookMessage(body.message);
  if (!v.ok) throw new HttpError(400, 'bad_message', v.error);
  const found = await sql(env,
    `SELECT id, name FROM profiles WHERE id = $1 AND ${sameWorldSql('email', isTestUser(user))}
`, [targetId]);
  if (!found.length) throw new HttpError(404, 'user_not_found', '탐사대장을 찾을 수 없습니다.');
  const rows = await sql(env,
    `INSERT INTO guestbook_entries (profile_id, author_id, message)
     VALUES ($1,$2,$3) RETURNING id, created_at`,
    [targetId, user.id, v.message]);
  if (targetId !== user.id) {
    await notify(env, {
      userId: targetId,
      kind: 'guestbook',
      title: '방명록에 새 글이 남았습니다',
      body: `${user.name} 탐사대장님이 방명록에 한 줄을 남기셨습니다. 프로필에서 확인해 보세요.`,
      refId: targetId,
      dedupeKey: `guestbook:${rows[0].id}`,
    });
  }
  return json({
    ok: true,
    entry: {
      id: rows[0].id, author_id: user.id, author_name: user.name,
      message: v.message, created_at: rows[0].created_at,
      is_mine: true, can_delete: true,
    },
  }, 201);
}

/** DELETE /api/guestbook/:id — 작성자 또는 방 주인만 */
async function handleGuestbookDelete(request, env, entryId) {
  const user = await requireUser(request, env);
  const rows = await sql(env,
    `SELECT id, profile_id, author_id FROM guestbook_entries WHERE id = $1`,
    [entryId]);
  if (!rows.length) throw new HttpError(404, 'entry_not_found', '방명록 글을 찾을 수 없습니다.');
  if (rows[0].author_id !== user.id && rows[0].profile_id !== user.id) {
    throw new HttpError(403, 'forbidden', '작성하신 분이나 방 주인만 지우실 수 있습니다.');
  }
  await sql(env, `DELETE FROM guestbook_entries WHERE id = $1`, [entryId]);
  return json({ ok: true, id: entryId });
}

/** GET /api/notifications — 인앱 알림 목록 + 읽지 않은 개수 */
async function handleNotifications(request, env, url) {
  const user = await requireUser(request, env);
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 50, maxLimit: 100 });
  const unreadOnly = ['1', 'true'].includes(url.searchParams.get('unread_only') || '');
  const [rows, unread] = await sqlBatch(env, [
    { query: `SELECT id, kind, title, body, ref_id, is_read, created_at
              FROM notifications
              WHERE user_id = $1 AND ($4 = false OR NOT is_read)
              ORDER BY created_at DESC, id DESC
              LIMIT $2 OFFSET $3`,
      params: [user.id, limit + 1, offset, unreadOnly] },
    { query: `SELECT count(*)::int AS n FROM notifications
              WHERE user_id = $1 AND NOT is_read`, params: [user.id] },
  ]);
  const page = rows.slice(0, limit);
  return json({
    notifications: page.map(n => ({
      id: n.id, kind: n.kind, title: n.title, body: n.body,
      ref_id: n.ref_id || null, is_read: !!n.is_read, created_at: n.created_at,
    })),
    unread: unread[0]?.n ?? 0,
    offset, limit,
    has_more: rows.length > limit,
    server_time: new Date().toISOString(),
  });
}

/** POST /api/notifications/read {ids?} — 전부 또는 지정한 알림 읽음 처리 */
async function handleNotificationsRead(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  let ids = null;
  if (body.all === true) {
    const updated = await sql(env,
      `UPDATE notifications SET is_read = true, read_at = now()
       WHERE user_id = $1 AND NOT is_read RETURNING id`, [user.id]);
    return json({ ok: true, updated: updated.length,
                  unread: await unreadNotificationCount(env, user.id) });
  }
  if (body.ids !== undefined && body.ids !== null) {
    if (!Array.isArray(body.ids)) {
      throw new HttpError(400, 'bad_request', '읽음 처리하실 알림 목록이 올바르지 않습니다.');
    }
    if (!body.ids.length) {
      return json({ ok: true, updated: 0,
                    unread: await unreadNotificationCount(env, user.id) });
    }
    if (body.ids.length > 200 || body.ids.some(id => !isUuid(id))) {
      throw new HttpError(400, 'bad_request', '읽음 처리하실 알림 목록이 올바르지 않습니다.');
    }
    ids = [...new Set(body.ids)];
    if (!ids.length) {
      throw new HttpError(400, 'bad_request', '읽음 처리하실 알림 목록이 올바르지 않습니다.');
    }
  }
  const updated = ids
    ? await sql(env,
        `UPDATE notifications SET is_read = true, read_at = now()
         WHERE user_id = $1 AND NOT is_read AND id = ANY($2::uuid[])
         RETURNING id`,
        [user.id, `{${ids.join(',')}}`])
    : await sql(env,
        `UPDATE notifications SET is_read = true, read_at = now()
         WHERE user_id = $1 AND NOT is_read
         RETURNING id`, [user.id]);
  return json({
    ok: true,
    updated: updated.length,
    unread: await unreadNotificationCount(env, user.id),
  });
}

// ───────────────────────── 건의·버그 신고 게시판 ─────────────────────────
//
// 작성은 로그인 유저와 게스트(닉네임 입력) 모두 가능하다.
// 전체 목록·상세·상태 변경·답변·삭제는 관리자 계정만 허용한다.
// 일반 유저는 본인 신고 목록·상세(상태와 관리자 답변)만 확인할 수 있고,
// 남의 신고는 존재 여부조차 알 수 없게 404로 응답한다.

async function requireAdmin(request, env) {
  const user = await requireUser(request, env);
  if (!isAdminUser(user, env)) {
    throw new HttpError(403, 'admin_only', '관리자 계정만 확인할 수 있는 게시판입니다.');
  }
  return user;
}

function reportOut(r, { admin = false } = {}) {
  return {
    id: r.id,
    category: r.category,
    title: r.title,
    body: r.body,
    status: r.status,
    admin_reply: r.admin_reply || null,
    replied_at: r.replied_at || null,
    status_changed_at: r.status_changed_at || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
    is_mine: !!r.is_mine,
    // 작성자·자동 첨부 정보는 관리자에게만 보여준다
    ...(admin ? {
      user_id: r.user_id || null,
      author_name: r.author_name || r.guest_name || null,
      author_email: r.author_email || null,
      guest_name: r.guest_name || null,
      is_guest: !r.user_id,
      context: r.context || {},
    } : {}),
  };
}

const REPORT_SELECT = `
  SELECT fr.id, fr.user_id, fr.guest_name, fr.category, fr.title, fr.body,
         fr.context, fr.status, fr.admin_reply, fr.replied_at,
         fr.status_changed_at, fr.created_at, fr.updated_at,
         p.name AS author_name, p.email AS author_email
  FROM feedback_reports fr
  LEFT JOIN profiles p ON p.id = fr.user_id`;

/** POST /api/reports — 신고 작성 (로그인·게스트 공용) */
async function handleReportCreate(request, env) {
  const user = await currentUser(request, env);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  rateLimit('report-ip:' + ip, 10, 3600_000);
  if (user) rateLimit('report:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const v = validateReportInput(body, { guest: !user });
  if (!v.ok) throw new HttpError(400, 'bad_report', v.error);
  const context = sanitizeReportContext(body.context);
  if (!context.user_agent) {
    const ua = request.headers.get('User-Agent');
    if (ua) context.user_agent = ua.slice(0, 300);
  }
  const rows = await sql(env,
    `INSERT INTO feedback_reports (user_id, guest_name, category, title, body, context)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)
     RETURNING id, category, title, body, status, admin_reply, replied_at,
               status_changed_at, created_at, updated_at`,
    [user?.id || null, v.guest_name, v.category, v.title, v.body,
     JSON.stringify(context)]);
  return json({
    ok: true,
    report: reportOut({ ...rows[0], is_mine: !!user }),
    message: user
      ? '신고가 접수됐습니다. 처리 상태는 내 신고 목록과 알림에서 확인하실 수 있습니다.'
      : '신고가 접수됐습니다. 로그인하시면 처리 상태를 알림으로 받아 보실 수 있습니다.',
  }, 201);
}

/** GET /api/reports/mine — 본인 신고 목록 (로그인 필요) */
async function handleMyReports(request, env, url) {
  const user = await requireUser(request, env);
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 20, maxLimit: 50 });
  const [rows, counts] = await sqlBatch(env, [
    { query: `${REPORT_SELECT}
              WHERE fr.user_id = $1
              ORDER BY fr.created_at DESC, fr.id DESC
              LIMIT $2 OFFSET $3`,
      params: [user.id, limit + 1, offset] },
    { query: `SELECT count(*)::int AS n FROM feedback_reports WHERE user_id = $1`,
      params: [user.id] },
  ]);
  const page = rows.slice(0, limit);
  return json({
    reports: page.map(r => reportOut({ ...r, is_mine: true })),
    total: counts[0]?.n ?? 0,
    offset, limit,
    has_more: rows.length > limit,
    is_admin: isAdminUser(user, env),
    server_time: new Date().toISOString(),
  });
}

/**
 * GET /api/reports — 관리자 게시판 목록.
 * ?status=received|reviewing|resolved|rejected &category=bug|suggestion|other
 * &q=검색어(제목·내용·작성자) &limit=&offset=
 */
async function handleAdminReports(request, env, url) {
  await requireAdmin(request, env);
  const { limit, offset } = parseLimitOffset(url.searchParams,
    { defaultLimit: 20, maxLimit: 50 });
  const status = url.searchParams.get('status') || '';
  if (status && !REPORT_STATUSES.includes(status)) {
    throw new HttpError(400, 'bad_status', '상태 조건이 올바르지 않습니다.');
  }
  const category = url.searchParams.get('category') || '';
  if (category && !REPORT_CATEGORIES.includes(category)) {
    throw new HttpError(400, 'bad_category', '분류 조건이 올바르지 않습니다.');
  }
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
  const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
  const [rows, counts, byStatus] = await sqlBatch(env, [
    { query: `${REPORT_SELECT}
              WHERE ($1 = '' OR fr.status = $1)
                AND ($2 = '' OR fr.category = $2)
                AND (p.id IS NULL OR ${sameWorldSql('p.email', false)})
                AND ($3::text IS NULL OR fr.title ILIKE $3 OR fr.body ILIKE $3
                     OR p.name ILIKE $3 OR p.email ILIKE $3 OR fr.guest_name ILIKE $3)
              ORDER BY (fr.status = 'received') DESC,
                       fr.created_at DESC, fr.id DESC
              LIMIT $4 OFFSET $5`,
      params: [status, category, like, limit + 1, offset] },
    { query: `SELECT count(*)::int AS n
              FROM feedback_reports fr
              LEFT JOIN profiles p ON p.id = fr.user_id
              WHERE ($1 = '' OR fr.status = $1)
                AND ($2 = '' OR fr.category = $2)
                AND (p.id IS NULL OR ${sameWorldSql('p.email', false)})
                AND ($3::text IS NULL OR fr.title ILIKE $3 OR fr.body ILIKE $3
                     OR p.name ILIKE $3 OR p.email ILIKE $3 OR fr.guest_name ILIKE $3)`,
      params: [status, category, like] },
    { query: `SELECT fr.status, count(*)::int AS n FROM feedback_reports fr LEFT JOIN profiles p ON p.id = fr.user_id WHERE p.id IS NULL OR ${sameWorldSql('p.email', false)} GROUP BY fr.status`,
      params: [] },
  ]);
  const page = rows.slice(0, limit);
  const statusCounts = Object.fromEntries(REPORT_STATUSES.map(s => [s, 0]));
  for (const r of byStatus) statusCounts[r.status] = r.n;
  return json({
    reports: page.map(r => reportOut(r, { admin: true })),
    total: counts[0]?.n ?? 0,
    status_counts: statusCounts,
    offset, limit,
    has_more: rows.length > limit,
    server_time: new Date().toISOString(),
  });
}

/** GET /api/reports/:id — 관리자 또는 본인만. 남의 신고는 404. */
async function handleReportDetail(request, env, reportId) {
  const user = await requireUser(request, env);
  const admin = isAdminUser(user, env);
  const rows = await sql(env, `${REPORT_SELECT} WHERE fr.id = $1`, [reportId]);
  if (!rows.length || (!admin && rows[0].user_id !== user.id)
      || (admin && rows[0].user_id !== user.id
          && isTestAccountEmail(rows[0].author_email))) {
    throw new HttpError(404, 'report_not_found', '신고를 찾을 수 없습니다.');
  }
  return json({
    report: reportOut({ ...rows[0], is_mine: rows[0].user_id === user.id },
      { admin }),
    is_admin: admin,
  });
}

/** POST /api/reports/:id — 관리자 상태 변경·답변. 신고자에게 알림. */
async function handleReportUpdate(request, env, reportId) {
  await requireAdmin(request, env);
  const body = await readJson(request);
  const v = validateReportUpdate(body);
  if (!v.ok) throw new HttpError(400, 'bad_report_update', v.error);
  const before = await sql(env,
    `SELECT fr.id, fr.user_id, fr.title, fr.status, fr.admin_reply
     FROM feedback_reports fr LEFT JOIN profiles p ON p.id = fr.user_id
     WHERE fr.id = $1 AND (p.id IS NULL OR ${sameWorldSql('p.email', false)})`,
    [reportId]);
  if (!before.length) throw new HttpError(404, 'report_not_found', '신고를 찾을 수 없습니다.');
  const prev = before[0];
  const rows = await sql(env,
    `UPDATE feedback_reports SET
       status = COALESCE($2, status),
       status_changed_at = CASE WHEN $2 IS NOT NULL AND $2 <> status
                                THEN now() ELSE status_changed_at END,
       admin_reply = CASE WHEN $3 THEN $4 ELSE admin_reply END,
       replied_at = CASE WHEN $3 AND $4 IS NOT NULL THEN now()
                         WHEN $3 THEN NULL ELSE replied_at END,
       updated_at = now()
     WHERE id = $1
     RETURNING id`,
    [reportId, v.status, v.has_reply, v.has_reply ? v.reply : null]);
  if (!rows.length) throw new HttpError(404, 'report_not_found', '신고를 찾을 수 없습니다.');
  const statusChanged = !!v.status && v.status !== prev.status;
  const replyChanged = v.has_reply && (v.reply || null) !== (prev.admin_reply || null);
  if (prev.user_id && (statusChanged || replyChanged)) {
    const label = REPORT_STATUS_LABELS[v.status || prev.status];
    await notify(env, {
      userId: prev.user_id,
      kind: 'report_status',
      title: statusChanged
        ? `신고 처리 상태가 '${label}'(으)로 바뀌었습니다`
        : '신고에 관리자 답변이 달렸습니다',
      body: `“${prev.title}” 신고를 확인해 보세요.`,
      refId: reportId,
      dedupeKey: `report:${reportId}:${v.status || prev.status}:${Date.now()}`,
    });
  }
  const after = await sql(env, `${REPORT_SELECT} WHERE fr.id = $1`, [reportId]);
  return json({
    ok: true,
    report: reportOut(after[0], { admin: true }),
    status_changed: statusChanged,
    reply_changed: replyChanged,
  });
}

/** DELETE /api/reports/:id — 관리자만 삭제 */
async function handleReportDelete(request, env, reportId) {
  await requireAdmin(request, env);
  const rows = await sql(env,
    `DELETE FROM feedback_reports fr
     WHERE fr.id = $1
       AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = fr.user_id
                       AND ${isTestEmailSql('p.email')})
     RETURNING fr.id`, [reportId]);
  if (!rows.length) throw new HttpError(404, 'report_not_found', '신고를 찾을 수 없습니다.');
  return json({ ok: true, id: reportId });
}


/* ───────────────────────── 코스메틱 상점 · 시즌패스 ─────────────────────────
   원칙: 외형만 판매한다. 속도·성능·추진제·에너지·발견 확률은 팔지 않는다.
   현재 결제는 붙어 있지 않다 — 크레딧(게임에서 번 재화)으로만 구매 가능하고,
   프리미엄 재화(노바)와 시즌패스 프리미엄 트랙은 "준비 중"으로 정직하게 표시한다. */
export const COSMETICS = [
  // 행성 테마 (전초기지 조명)
  { id: 'theme_eclipse', kind: 'planet_theme', rarity: 'epic', price: 2400,
    name_ko: '일식 골드 테마', name_en: 'Eclipse Gold Theme',
    desc_ko: '전초기지를 일식의 금빛으로 물들입니다.', desc_en: 'Bathes your outpost in eclipse gold.' },
  { id: 'theme_void', kind: 'planet_theme', rarity: 'epic', price: 2400,
    name_ko: '보이드 바이올렛 테마', name_en: 'Void Violet Theme',
    desc_ko: '우주의 보랏빛 조명입니다.', desc_en: 'Violet space lighting.' },
  { id: 'theme_reef', kind: 'planet_theme', rarity: 'rare', price: 1200,
    name_ko: '산호초 테마', name_en: 'Coral Reef Theme',
    desc_ko: '따뜻한 산호빛 전초기지입니다.', desc_en: 'A warm coral-lit outpost.' },
  { id: 'theme_ember', kind: 'planet_theme', rarity: 'rare', price: 1200,
    name_ko: '잿불 테마', name_en: 'Ember Theme',
    desc_ko: '꺼지지 않는 잿불빛 조명입니다.', desc_en: 'Smoldering ember light.' },
  // 로켓 스킨 (아트 색상)
  { id: 'skin_crimson', kind: 'rocket_skin', rarity: 'rare', price: 1500,
    name_ko: '크림슨 도장', name_en: 'Crimson Livery',
    desc_ko: '로켓 전체를 붉은 도장으로 바꿉니다.', desc_en: 'Repaints your rockets crimson.' },
  { id: 'skin_void', kind: 'rocket_skin', rarity: 'epic', price: 3000,
    name_ko: '보이드 도장', name_en: 'Void Livery',
    desc_ko: '보랏빛 우주 도장입니다.', desc_en: 'Violet space livery.' },
  { id: 'skin_aurora', kind: 'rocket_skin', rarity: 'epic', price: 3000,
    name_ko: '오로라 도장', name_en: 'Aurora Livery',
    desc_ko: '청록 오로라빛 도장입니다.', desc_en: 'Teal aurora livery.' },
  { id: 'skin_solar', kind: 'rocket_skin', rarity: 'legendary', price: 6000,
    name_ko: '솔라 플레어 도장', name_en: 'Solar Flare Livery',
    desc_ko: '태양 플레어처럼 타오르는 황금 도장입니다.', desc_en: 'Blazing golden solar-flare livery.' },
  // 칭호 프레임 (탐사대장 칩·프로필)
  { id: 'frame_gold', kind: 'title_frame', rarity: 'rare', price: 1000,
    name_ko: '황금 프레임', name_en: 'Golden Frame',
    desc_ko: '탐사대장 이름에 황금 테두리를 두릅니다.', desc_en: 'A golden frame around your captain name.' },
  { id: 'frame_void', kind: 'title_frame', rarity: 'epic', price: 2600,
    name_ko: '보이드 프레임', name_en: 'Void Frame',
    desc_ko: '보랏빛으로 빛나는 프레임입니다.', desc_en: 'A glowing violet frame.' },
  { id: 'frame_aurora', kind: 'title_frame', rarity: 'epic', price: 2600,
    name_ko: '오로라 프레임', name_en: 'Aurora Frame',
    desc_ko: '청록빛으로 빛나는 프레임입니다.', desc_en: 'A glowing teal frame.' },
  { id: 'frame_prism', kind: 'title_frame', rarity: 'legendary', price: 9000,
    name_ko: '프리즘 프레임', name_en: 'Prism Frame',
    desc_ko: '무지갯빛으로 흐르는 최고급 프레임입니다.', desc_en: 'A flowing prismatic prestige frame.' },
  // 확장 상품 (2026-12-25): 종류마다 12종, 일반→전설 가격·등급 구분
  { id: 'theme_dawn', kind: 'planet_theme', rarity: 'common', price: 700,
    name_ko: '새벽 로즈 테마', name_en: 'Dawn Rose Theme',
    desc_ko: '새벽빛 장밋빛으로 화면을 물들입니다.', desc_en: 'Dawn-rose light across the screen.' },
  { id: 'theme_glacier', kind: 'planet_theme', rarity: 'common', price: 800,
    name_ko: '빙하 시안 테마', name_en: 'Glacier Cyan Theme',
    desc_ko: '차가운 빙하의 청록빛 조명입니다.', desc_en: 'Cold glacier-cyan lighting.' },
  { id: 'theme_forest', kind: 'planet_theme', rarity: 'rare', price: 1600,
    name_ko: '에메랄드 성운 테마', name_en: 'Emerald Nebula Theme',
    desc_ko: '깊은 에메랄드빛 성운 조명입니다.', desc_en: 'Deep emerald nebula lighting.' },
  { id: 'theme_rose_nebula', kind: 'planet_theme', rarity: 'epic', price: 3200,
    name_ko: '장미 성운 테마', name_en: 'Rose Nebula Theme',
    desc_ko: '장미 성운의 분홍빛이 화면에 번집니다.', desc_en: 'Rose-nebula pink spreads across the screen.' },
  { id: 'theme_supernova', kind: 'planet_theme', rarity: 'legendary', price: 6800,
    name_ko: '초신성 테마', name_en: 'Supernova Theme',
    desc_ko: '초신성 폭발의 주황빛 섬광입니다.', desc_en: 'The orange flash of a supernova.' },
  { id: 'theme_event_horizon', kind: 'planet_theme', rarity: 'legendary', price: 7600,
    name_ko: '사건의 지평선 테마', name_en: 'Event Horizon Theme',
    desc_ko: '블랙홀 가장자리의 마젠타빛 굴절입니다.', desc_en: 'Magenta refraction at a black hole rim.' },
  { id: 'theme_first_light', kind: 'planet_theme', rarity: 'legendary', price: 8800,
    name_ko: '퍼스트 라이트 테마', name_en: 'First Light Theme',
    desc_ko: '우주의 첫 빛, 따뜻한 백금빛 조명입니다.', desc_en: 'Warm platinum light — the first light.' },
  { id: 'skin_graphite', kind: 'rocket_skin', rarity: 'common', price: 800,
    name_ko: '그래파이트 도장', name_en: 'Graphite Livery',
    desc_ko: '차분한 흑연빛 무광 도장입니다.', desc_en: 'Calm matte graphite livery.' },
  { id: 'skin_sandstorm', kind: 'rocket_skin', rarity: 'common', price: 950,
    name_ko: '샌드스톰 도장', name_en: 'Sandstorm Livery',
    desc_ko: '사막 모래빛 도장입니다.', desc_en: 'Desert-sand livery.' },
  { id: 'skin_emerald', kind: 'rocket_skin', rarity: 'rare', price: 1900,
    name_ko: '에메랄드 도장', name_en: 'Emerald Livery',
    desc_ko: '선명한 에메랄드빛 도장입니다.', desc_en: 'Vivid emerald livery.' },
  { id: 'skin_sapphire', kind: 'rocket_skin', rarity: 'rare', price: 2200,
    name_ko: '사파이어 도장', name_en: 'Sapphire Livery',
    desc_ko: '깊은 사파이어빛 도장입니다.', desc_en: 'Deep sapphire livery.' },
  { id: 'skin_magenta', kind: 'rocket_skin', rarity: 'epic', price: 3600,
    name_ko: '마젠타 네온 도장', name_en: 'Magenta Neon Livery',
    desc_ko: '네온 마젠타로 빛나는 도장입니다.', desc_en: 'Glowing magenta-neon livery.' },
  { id: 'skin_amber', kind: 'rocket_skin', rarity: 'epic', price: 4200,
    name_ko: '앰버 글로우 도장', name_en: 'Amber Glow Livery',
    desc_ko: '호박빛으로 은은히 빛나는 도장입니다.', desc_en: 'Softly glowing amber livery.' },
  { id: 'frame_silver', kind: 'title_frame', rarity: 'common', price: 500,
    name_ko: '은빛 프레임', name_en: 'Silver Frame',
    desc_ko: '깔끔한 은빛 테두리입니다.', desc_en: 'A clean silver frame.' },
  { id: 'frame_copper', kind: 'title_frame', rarity: 'common', price: 650,
    name_ko: '구리 프레임', name_en: 'Copper Frame',
    desc_ko: '따뜻한 구리빛 테두리입니다.', desc_en: 'A warm copper frame.' },
  { id: 'frame_emerald', kind: 'title_frame', rarity: 'rare', price: 1400,
    name_ko: '에메랄드 프레임', name_en: 'Emerald Frame',
    desc_ko: '에메랄드빛으로 빛나는 프레임입니다.', desc_en: 'A glowing emerald frame.' },
  { id: 'frame_sapphire', kind: 'title_frame', rarity: 'rare', price: 1700,
    name_ko: '사파이어 프레임', name_en: 'Sapphire Frame',
    desc_ko: '사파이어빛으로 빛나는 프레임입니다.', desc_en: 'A glowing sapphire frame.' },
  { id: 'frame_ruby', kind: 'title_frame', rarity: 'epic', price: 3200,
    name_ko: '루비 프레임', name_en: 'Ruby Frame',
    desc_ko: '루비빛으로 타오르는 프레임입니다.', desc_en: 'A burning ruby frame.' },
  { id: 'frame_amethyst', kind: 'title_frame', rarity: 'epic', price: 3800,
    name_ko: '자수정 프레임', name_en: 'Amethyst Frame',
    desc_ko: '깊은 자수정빛 프레임입니다.', desc_en: 'A deep amethyst frame.' },
  { id: 'frame_celestial', kind: 'title_frame', rarity: 'legendary', price: 9000,
    name_ko: '천체 프레임', name_en: 'Celestial Frame',
    desc_ko: '별과 궤도를 두른 최고급 프레임입니다.', desc_en: 'A prestige frame of stars and orbits.' },
  // 시즌 한정 (경제 수술 2차): 4주 로테이션으로 한 주씩만 구매 가능.
  // 상시 상품이 소진된 뒤에도 돌아올 이유와 지속 싱크를 만든다.
  // 보유한 상품은 시즌이 지나도 장착할 수 있다.
  { id: 'theme_pulsar', kind: 'planet_theme', rarity: 'epic', price: 5000, season_slot: 0,
    name_ko: '펄서 테마 (시즌 한정)', name_en: 'Pulsar Theme (Seasonal)',
    desc_ko: '펄서의 규칙적인 빛으로 전초기지를 밝힙니다. 4주마다 한 주만 판매합니다.',
    desc_en: 'Pulsar-lit outpost. Sold one week in four.' },
  { id: 'skin_comet', kind: 'rocket_skin', rarity: 'legendary', price: 7000, season_slot: 1,
    name_ko: '혜성 꼬리 도장 (시즌 한정)', name_en: 'Comet Tail Livery (Seasonal)',
    desc_ko: '혜성 꼬리처럼 푸르게 빛나는 도장입니다. 4주마다 한 주만 판매합니다.',
    desc_en: 'Comet-blue livery. Sold one week in four.' },
  { id: 'frame_eclipse', kind: 'title_frame', rarity: 'legendary', price: 9000, season_slot: 2,
    name_ko: '일식 프레임 (시즌 한정)', name_en: 'Eclipse Frame (Seasonal)',
    desc_ko: '개기일식의 코로나를 두른 프레임입니다. 4주마다 한 주만 판매합니다.',
    desc_en: 'Total-eclipse corona frame. Sold one week in four.' },
  { id: 'skin_nova_prime', kind: 'rocket_skin', rarity: 'legendary', price: 14000, season_slot: 3,
    name_ko: '노바 프라임 도장 (시즌 한정)', name_en: 'Nova Prime Livery (Seasonal)',
    desc_ko: '노바 폭발의 빛을 입힌 최고급 도장입니다. 4주마다 한 주만 판매합니다.',
    desc_en: 'Nova-burst prestige livery. Sold one week in four.' },
  // 확장 상품 2차 (2026-12-25): 종류마다 33종, 총 99종
  { id: 'theme_mint_dawn', kind: 'planet_theme', rarity: 'common', price: 820,
    name_ko: '민트 새벽 테마', name_en: 'Mint Dawn Theme',
    desc_ko: '민트 새벽빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Mint Dawn light tints the whole UI accent.' },
  { id: 'theme_lavender_mist', kind: 'planet_theme', rarity: 'common', price: 850,
    name_ko: '라벤더 안개 테마', name_en: 'Lavender Mist Theme',
    desc_ko: '라벤더 안개빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Lavender Mist light tints the whole UI accent.' },
  { id: 'theme_peach_orbit', kind: 'planet_theme', rarity: 'common', price: 880,
    name_ko: '복숭아 궤도 테마', name_en: 'Peach Orbit Theme',
    desc_ko: '복숭아 궤도빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Peach Orbit light tints the whole UI accent.' },
  { id: 'theme_sky_harbor', kind: 'planet_theme', rarity: 'common', price: 910,
    name_ko: '하늘 항구 테마', name_en: 'Sky Harbor Theme',
    desc_ko: '하늘 항구빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Sky Harbor light tints the whole UI accent.' },
  { id: 'theme_sage_station', kind: 'planet_theme', rarity: 'common', price: 940,
    name_ko: '세이지 정거장 테마', name_en: 'Sage Station Theme',
    desc_ko: '세이지 정거장빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Sage Station light tints the whole UI accent.' },
  { id: 'theme_coral_dusk', kind: 'planet_theme', rarity: 'common', price: 980,
    name_ko: '산호 황혼 테마', name_en: 'Coral Dusk Theme',
    desc_ko: '산호 황혼빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Coral Dusk light tints the whole UI accent.' },
  { id: 'theme_ion_blue', kind: 'planet_theme', rarity: 'rare', price: 1650,
    name_ko: '이온 블루 테마', name_en: 'Ion Blue Theme',
    desc_ko: '이온 블루빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Ion Blue light tints the whole UI accent.' },
  { id: 'theme_aurora_veil', kind: 'planet_theme', rarity: 'rare', price: 1750,
    name_ko: '오로라 베일 테마', name_en: 'Aurora Veil Theme',
    desc_ko: '오로라 베일빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Aurora Veil light tints the whole UI accent.' },
  { id: 'theme_ruby_drift', kind: 'planet_theme', rarity: 'rare', price: 1850,
    name_ko: '루비 드리프트 테마', name_en: 'Ruby Drift Theme',
    desc_ko: '루비 드리프트빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Ruby Drift light tints the whole UI accent.' },
  { id: 'theme_topaz_field', kind: 'planet_theme', rarity: 'rare', price: 1950,
    name_ko: '토파즈 필드 테마', name_en: 'Topaz Field Theme',
    desc_ko: '토파즈 필드빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Topaz Field light tints the whole UI accent.' },
  { id: 'theme_ultraviolet', kind: 'planet_theme', rarity: 'rare', price: 2050,
    name_ko: '자외선 테마', name_en: 'Ultraviolet Theme',
    desc_ko: '자외선빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Ultraviolet light tints the whole UI accent.' },
  { id: 'theme_teal_abyss', kind: 'planet_theme', rarity: 'rare', price: 2200,
    name_ko: '청록 심연 테마', name_en: 'Teal Abyss Theme',
    desc_ko: '청록 심연빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Teal Abyss light tints the whole UI accent.' },
  { id: 'theme_quasar', kind: 'planet_theme', rarity: 'epic', price: 5100,
    name_ko: '퀘이사 테마', name_en: 'Quasar Theme',
    desc_ko: '퀘이사빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Quasar light tints the whole UI accent.' },
  { id: 'theme_magnetar', kind: 'planet_theme', rarity: 'epic', price: 5400,
    name_ko: '마그네타 테마', name_en: 'Magnetar Theme',
    desc_ko: '마그네타빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Magnetar light tints the whole UI accent.' },
  { id: 'theme_dark_matter', kind: 'planet_theme', rarity: 'epic', price: 5700,
    name_ko: '암흑물질 테마', name_en: 'Dark Matter Theme',
    desc_ko: '암흑물질빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Dark Matter light tints the whole UI accent.' },
  { id: 'theme_stellar_crown', kind: 'planet_theme', rarity: 'epic', price: 6100,
    name_ko: '항성 크라운 테마', name_en: 'Stellar Crown Theme',
    desc_ko: '항성 크라운빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Stellar Crown light tints the whole UI accent.' },
  { id: 'theme_galactic_core', kind: 'planet_theme', rarity: 'epic', price: 6500,
    name_ko: '은하 중심 테마', name_en: 'Galactic Core Theme',
    desc_ko: '은하 중심빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Galactic Core light tints the whole UI accent.' },
  { id: 'theme_big_bang', kind: 'planet_theme', rarity: 'legendary', price: 9200,
    name_ko: '빅뱅 테마', name_en: 'Big Bang Theme',
    desc_ko: '빅뱅빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Big Bang light tints the whole UI accent.' },
  { id: 'theme_cosmic_dawn', kind: 'planet_theme', rarity: 'legendary', price: 10400,
    name_ko: '코스믹 새벽 테마', name_en: 'Cosmic Dawn Theme',
    desc_ko: '코스믹 새벽빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Cosmic Dawn light tints the whole UI accent.' },
  { id: 'theme_eternal_eclipse', kind: 'planet_theme', rarity: 'legendary', price: 11800,
    name_ko: '영원한 일식 테마', name_en: 'Eternal Eclipse Theme',
    desc_ko: '영원한 일식빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Eternal Eclipse light tints the whole UI accent.' },
  { id: 'theme_origin_light', kind: 'planet_theme', rarity: 'legendary', price: 13600,
    name_ko: '오리진 라이트 테마', name_en: 'Origin Light Theme',
    desc_ko: '오리진 라이트빛으로 화면 전체 강조색을 물들입니다.', desc_en: 'Origin Light light tints the whole UI accent.' },
  { id: 'skin_pearl', kind: 'rocket_skin', rarity: 'common', price: 980,
    name_ko: '진주 화이트 도장', name_en: 'Pearl White Livery',
    desc_ko: '로켓 전체를 진주 화이트빛으로 바꿉니다.', desc_en: 'Repaints every rocket in pearl white tones.' },
  { id: 'skin_mint_metal', kind: 'rocket_skin', rarity: 'common', price: 1040,
    name_ko: '민트 메탈 도장', name_en: 'Mint Metal Livery',
    desc_ko: '로켓 전체를 민트 메탈빛으로 바꿉니다.', desc_en: 'Repaints every rocket in mint metal tones.' },
  { id: 'skin_sky_blue', kind: 'rocket_skin', rarity: 'common', price: 1100,
    name_ko: '스카이 블루 도장', name_en: 'Sky Blue Livery',
    desc_ko: '로켓 전체를 스카이 블루빛으로 바꿉니다.', desc_en: 'Repaints every rocket in sky blue tones.' },
  { id: 'skin_lavender_gray', kind: 'rocket_skin', rarity: 'common', price: 1160,
    name_ko: '라벤더 그레이 도장', name_en: 'Lavender Gray Livery',
    desc_ko: '로켓 전체를 라벤더 그레이빛으로 바꿉니다.', desc_en: 'Repaints every rocket in lavender gray tones.' },
  { id: 'skin_peach_copper', kind: 'rocket_skin', rarity: 'common', price: 1220,
    name_ko: '피치 코퍼 도장', name_en: 'Peach Copper Livery',
    desc_ko: '로켓 전체를 피치 코퍼빛으로 바꿉니다.', desc_en: 'Repaints every rocket in peach copper tones.' },
  { id: 'skin_olive', kind: 'rocket_skin', rarity: 'common', price: 1300,
    name_ko: '올리브 도장', name_en: 'Olive Livery',
    desc_ko: '로켓 전체를 올리브빛으로 바꿉니다.', desc_en: 'Repaints every rocket in olive tones.' },
  { id: 'skin_cobalt', kind: 'rocket_skin', rarity: 'rare', price: 2250,
    name_ko: '코발트 도장', name_en: 'Cobalt Livery',
    desc_ko: '로켓 전체를 코발트빛으로 바꿉니다.', desc_en: 'Repaints every rocket in cobalt tones.' },
  { id: 'skin_turquoise', kind: 'rocket_skin', rarity: 'rare', price: 2350,
    name_ko: '터쿼이즈 도장', name_en: 'Turquoise Livery',
    desc_ko: '로켓 전체를 터쿼이즈빛으로 바꿉니다.', desc_en: 'Repaints every rocket in turquoise tones.' },
  { id: 'skin_rose_gold', kind: 'rocket_skin', rarity: 'rare', price: 2450,
    name_ko: '로즈 골드 도장', name_en: 'Rose Gold Livery',
    desc_ko: '로켓 전체를 로즈 골드빛으로 바꿉니다.', desc_en: 'Repaints every rocket in rose gold tones.' },
  { id: 'skin_violet_storm', kind: 'rocket_skin', rarity: 'rare', price: 2550,
    name_ko: '바이올렛 스톰 도장', name_en: 'Violet Storm Livery',
    desc_ko: '로켓 전체를 바이올렛 스톰빛으로 바꿉니다.', desc_en: 'Repaints every rocket in violet storm tones.' },
  { id: 'skin_lime_pulse', kind: 'rocket_skin', rarity: 'rare', price: 2650,
    name_ko: '라임 펄스 도장', name_en: 'Lime Pulse Livery',
    desc_ko: '로켓 전체를 라임 펄스빛으로 바꿉니다.', desc_en: 'Repaints every rocket in lime pulse tones.' },
  { id: 'skin_scarlet_night', kind: 'rocket_skin', rarity: 'rare', price: 2800,
    name_ko: '스칼렛 나이트 도장', name_en: 'Scarlet Night Livery',
    desc_ko: '로켓 전체를 스칼렛 나이트빛으로 바꿉니다.', desc_en: 'Repaints every rocket in scarlet night tones.' },
  { id: 'skin_plasma', kind: 'rocket_skin', rarity: 'epic', price: 4300,
    name_ko: '플라즈마 도장', name_en: 'Plasma Livery',
    desc_ko: '로켓 전체를 플라즈마빛으로 바꿉니다.', desc_en: 'Repaints every rocket in plasma tones.' },
  { id: 'skin_nebula_veil', kind: 'rocket_skin', rarity: 'epic', price: 4500,
    name_ko: '네뷸라 베일 도장', name_en: 'Nebula Veil Livery',
    desc_ko: '로켓 전체를 네뷸라 베일빛으로 바꿉니다.', desc_en: 'Repaints every rocket in nebula veil tones.' },
  { id: 'skin_aurora_prism', kind: 'rocket_skin', rarity: 'epic', price: 4700,
    name_ko: '오로라 프리즘 도장', name_en: 'Aurora Prism Livery',
    desc_ko: '로켓 전체를 오로라 프리즘빛으로 바꿉니다.', desc_en: 'Repaints every rocket in aurora prism tones.' },
  { id: 'skin_molten_core', kind: 'rocket_skin', rarity: 'epic', price: 4900,
    name_ko: '몰튼 코어 도장', name_en: 'Molten Core Livery',
    desc_ko: '로켓 전체를 몰튼 코어빛으로 바꿉니다.', desc_en: 'Repaints every rocket in molten core tones.' },
  { id: 'skin_quantum_ice', kind: 'rocket_skin', rarity: 'epic', price: 5200,
    name_ko: '퀀텀 아이스 도장', name_en: 'Quantum Ice Livery',
    desc_ko: '로켓 전체를 퀀텀 아이스빛으로 바꿉니다.', desc_en: 'Repaints every rocket in quantum ice tones.' },
  { id: 'skin_dragonfire', kind: 'rocket_skin', rarity: 'legendary', price: 14200,
    name_ko: '드래곤파이어 도장', name_en: 'Dragonfire Livery',
    desc_ko: '로켓 전체를 드래곤파이어빛으로 바꿉니다.', desc_en: 'Repaints every rocket in dragonfire tones.' },
  { id: 'skin_celestial_crown', kind: 'rocket_skin', rarity: 'legendary', price: 15200,
    name_ko: '셀레스티얼 크라운 도장', name_en: 'Celestial Crown Livery',
    desc_ko: '로켓 전체를 셀레스티얼 크라운빛으로 바꿉니다.', desc_en: 'Repaints every rocket in celestial crown tones.' },
  { id: 'skin_singularity', kind: 'rocket_skin', rarity: 'legendary', price: 16500,
    name_ko: '싱귤래리티 도장', name_en: 'Singularity Livery',
    desc_ko: '로켓 전체를 싱귤래리티빛으로 바꿉니다.', desc_en: 'Repaints every rocket in singularity tones.' },
  { id: 'skin_first_light_prime', kind: 'rocket_skin', rarity: 'legendary', price: 18000,
    name_ko: '퍼스트 라이트 프라임 도장', name_en: 'First Light Prime Livery',
    desc_ko: '로켓 전체를 퍼스트 라이트 프라임빛으로 바꿉니다.', desc_en: 'Repaints every rocket in first light prime tones.' },
  { id: 'frame_pearl', kind: 'title_frame', rarity: 'common', price: 680,
    name_ko: '진주 프레임', name_en: 'Pearl Frame',
    desc_ko: '탐사대장 이름에 진주빛 테두리를 두릅니다.', desc_en: 'A pearl frame around your captain name.' },
  { id: 'frame_mint', kind: 'title_frame', rarity: 'common', price: 720,
    name_ko: '민트 프레임', name_en: 'Mint Frame',
    desc_ko: '탐사대장 이름에 민트빛 테두리를 두릅니다.', desc_en: 'A mint frame around your captain name.' },
  { id: 'frame_sky', kind: 'title_frame', rarity: 'common', price: 760,
    name_ko: '하늘 프레임', name_en: 'Sky Frame',
    desc_ko: '탐사대장 이름에 하늘빛 테두리를 두릅니다.', desc_en: 'A sky frame around your captain name.' },
  { id: 'frame_lavender', kind: 'title_frame', rarity: 'common', price: 800,
    name_ko: '라벤더 프레임', name_en: 'Lavender Frame',
    desc_ko: '탐사대장 이름에 라벤더빛 테두리를 두릅니다.', desc_en: 'A lavender frame around your captain name.' },
  { id: 'frame_peach', kind: 'title_frame', rarity: 'common', price: 850,
    name_ko: '복숭아 프레임', name_en: 'Peach Frame',
    desc_ko: '탐사대장 이름에 복숭아빛 테두리를 두릅니다.', desc_en: 'A peach frame around your captain name.' },
  { id: 'frame_sage', kind: 'title_frame', rarity: 'common', price: 900,
    name_ko: '세이지 프레임', name_en: 'Sage Frame',
    desc_ko: '탐사대장 이름에 세이지빛 테두리를 두릅니다.', desc_en: 'A sage frame around your captain name.' },
  { id: 'frame_cobalt', kind: 'title_frame', rarity: 'rare', price: 1800,
    name_ko: '코발트 프레임', name_en: 'Cobalt Frame',
    desc_ko: '탐사대장 이름에 코발트빛 테두리를 두릅니다.', desc_en: 'A cobalt frame around your captain name.' },
  { id: 'frame_turquoise', kind: 'title_frame', rarity: 'rare', price: 1950,
    name_ko: '터쿼이즈 프레임', name_en: 'Turquoise Frame',
    desc_ko: '탐사대장 이름에 터쿼이즈빛 테두리를 두릅니다.', desc_en: 'A turquoise frame around your captain name.' },
  { id: 'frame_rose_gold', kind: 'title_frame', rarity: 'rare', price: 2100,
    name_ko: '로즈 골드 프레임', name_en: 'Rose Gold Frame',
    desc_ko: '탐사대장 이름에 로즈 골드빛 테두리를 두릅니다.', desc_en: 'A rose gold frame around your captain name.' },
  { id: 'frame_violet', kind: 'title_frame', rarity: 'rare', price: 2250,
    name_ko: '바이올렛 프레임', name_en: 'Violet Frame',
    desc_ko: '탐사대장 이름에 바이올렛빛 테두리를 두릅니다.', desc_en: 'A violet frame around your captain name.' },
  { id: 'frame_lime', kind: 'title_frame', rarity: 'rare', price: 2400,
    name_ko: '라임 프레임', name_en: 'Lime Frame',
    desc_ko: '탐사대장 이름에 라임빛 테두리를 두릅니다.', desc_en: 'A lime frame around your captain name.' },
  { id: 'frame_scarlet', kind: 'title_frame', rarity: 'rare', price: 2550,
    name_ko: '스칼렛 프레임', name_en: 'Scarlet Frame',
    desc_ko: '탐사대장 이름에 스칼렛빛 테두리를 두릅니다.', desc_en: 'A scarlet frame around your captain name.' },
  { id: 'frame_plasma', kind: 'title_frame', rarity: 'epic', price: 4000,
    name_ko: '플라즈마 프레임', name_en: 'Plasma Frame',
    desc_ko: '탐사대장 이름에 플라즈마빛 테두리를 두릅니다.', desc_en: 'A plasma frame around your captain name.' },
  { id: 'frame_nebula', kind: 'title_frame', rarity: 'epic', price: 4400,
    name_ko: '성운 프레임', name_en: 'Nebula Frame',
    desc_ko: '탐사대장 이름에 성운빛 테두리를 두릅니다.', desc_en: 'A nebula frame around your captain name.' },
  { id: 'frame_aurora_prism', kind: 'title_frame', rarity: 'epic', price: 4800,
    name_ko: '오로라 프리즘 프레임', name_en: 'Aurora Prism Frame',
    desc_ko: '탐사대장 이름에 오로라 프리즘빛 테두리를 두릅니다.', desc_en: 'A aurora prism frame around your captain name.' },
  { id: 'frame_molten', kind: 'title_frame', rarity: 'epic', price: 5200,
    name_ko: '몰튼 프레임', name_en: 'Molten Frame',
    desc_ko: '탐사대장 이름에 몰튼빛 테두리를 두릅니다.', desc_en: 'A molten frame around your captain name.' },
  { id: 'frame_quantum', kind: 'title_frame', rarity: 'epic', price: 5600,
    name_ko: '퀀텀 프레임', name_en: 'Quantum Frame',
    desc_ko: '탐사대장 이름에 퀀텀빛 테두리를 두릅니다.', desc_en: 'A quantum frame around your captain name.' },
  { id: 'frame_dragonfire', kind: 'title_frame', rarity: 'legendary', price: 9200,
    name_ko: '드래곤파이어 프레임', name_en: 'Dragonfire Frame',
    desc_ko: '탐사대장 이름에 드래곤파이어빛 테두리를 두릅니다.', desc_en: 'A dragonfire frame around your captain name.' },
  { id: 'frame_crown', kind: 'title_frame', rarity: 'legendary', price: 10500,
    name_ko: '크라운 프레임', name_en: 'Crown Frame',
    desc_ko: '탐사대장 이름에 크라운빛 테두리를 두릅니다.', desc_en: 'A crown frame around your captain name.' },
  { id: 'frame_singularity', kind: 'title_frame', rarity: 'legendary', price: 12000,
    name_ko: '싱귤래리티 프레임', name_en: 'Singularity Frame',
    desc_ko: '탐사대장 이름에 싱귤래리티빛 테두리를 두릅니다.', desc_en: 'A singularity frame around your captain name.' },
  { id: 'frame_first_light', kind: 'title_frame', rarity: 'legendary', price: 14000,
    name_ko: '퍼스트 라이트 프레임', name_en: 'First Light Frame',
    desc_ko: '탐사대장 이름에 퍼스트 라이트빛 테두리를 두릅니다.', desc_en: 'A first light frame around your captain name.' },
];
export const COSMETIC_KINDS = ['planet_theme', 'rocket_skin', 'title_frame'];
/** 코스메틱 행성 테마 → 전초기지 테마(OUTPOST_THEMES) 매핑 */
export const COSMETIC_THEME_MAP = {
  theme_eclipse: 'solar', theme_void: 'nebula',
  theme_reef: 'aurora', theme_ember: 'crimson', theme_pulsar: 'nebula',
  theme_dawn: 'crimson', theme_glacier: 'aurora', theme_forest: 'aurora',
  theme_rose_nebula: 'nebula', theme_supernova: 'solar',
  theme_event_horizon: 'nebula', theme_first_light: 'solar',
  theme_mint_dawn: 'aurora', theme_lavender_mist: 'nebula', theme_peach_orbit: 'crimson', theme_sky_harbor: 'aurora', theme_sage_station: 'aurora', theme_coral_dusk: 'crimson', theme_ion_blue: 'aurora', theme_aurora_veil: 'aurora', theme_ruby_drift: 'crimson', theme_topaz_field: 'solar', theme_ultraviolet: 'nebula', theme_teal_abyss: 'aurora', theme_quasar: 'nebula', theme_magnetar: 'nebula', theme_dark_matter: 'nebula', theme_stellar_crown: 'solar', theme_galactic_core: 'crimson', theme_big_bang: 'solar', theme_cosmic_dawn: 'crimson', theme_eternal_eclipse: 'solar', theme_origin_light: 'solar',
};
/**
 * 시즌 한정 상품 구매 가능 여부. season_slot이 있는 상품은 주간 이벤트와
 * 같은 4주 로테이션에서 해당 주에만 구매할 수 있다. 상시 상품은 항상 가능.
 */
export function cosmeticAvailable(def, nowMs = Date.now()) {
  if (!def || def.season_slot == null) return true;
  const weekIndex = Math.floor(weekMonday(nowMs).getTime() / (7 * 86400_000));
  return ((weekIndex % 4) + 4) % 4 === def.season_slot;
}
export function cosmeticDef(id) { return COSMETICS.find(c => c.id === id) || null; }

/** 시즌패스 단계: 무료 트랙은 이번 주 활동 점수로 실제 수령 가능, 프리미엄은 준비 중 */
export const PASS_TIERS = [
  { tier: 1, points: 30, free: { credits: 150, data_shards: 0 },
    premium: { label_ko: '크레딧 600', label_en: '600 credits' } },
  { tier: 2, points: 90, free: { credits: 250, data_shards: 20 },
    premium: { label_ko: '이벤트 티켓 2장', label_en: '2 event tickets' } },
  { tier: 3, points: 180, free: { credits: 400, data_shards: 40 },
    premium: { label_ko: '시즌 한정 행성 테마', label_en: 'Season-exclusive planet theme' } },
  { tier: 4, points: 300, free: { credits: 700, data_shards: 80 },
    premium: { label_ko: '크레딧 2,000', label_en: '2,000 credits' } },
  { tier: 5, points: 480, free: { credits: 1200, data_shards: 150 },
    premium: { label_ko: '시즌 한정 칭호 프레임', label_en: 'Season-exclusive title frame' } },
];
export function passTierForPoints(points) {
  let reached = 0;
  for (const t of PASS_TIERS) if (points >= t.points) reached = t.tier;
  return reached;
}

/** 이번 주 활동 점수: 발견 10 · 선착 25 · 확보 점수 합산 (주간 리그와 같은 주 경계) */
async function weeklyActivityPoints(env, userId) {
  const rows = await sql(env, `
    SELECT
      ((SELECT count(*)::int FROM discoveries
        WHERE discoverer_id = $1 AND discovered_at >= ${WEEK_START_SQL})
       + (SELECT count(DISTINCT ref_id)::int FROM ledger
           WHERE user_id = $1 AND reason = 'test_discover'
             AND created_at >= ${WEEK_START_SQL})) AS discoveries,
      (SELECT count(*)::int FROM missions
        WHERE user_id = $1 AND status = 'arrived_won'
          AND arrived_at >= ${WEEK_START_SQL}) AS arrivals,
      (SELECT COALESCE(sum(${PLANET_SCORE_SQL}), 0)::int
         FROM missions m JOIN celestial_bodies b ON b.id = m.body_id
        WHERE m.user_id = $1 AND m.status = 'arrived_won'
          AND m.arrived_at >= ${WEEK_START_SQL}) AS score`,
    [userId]);
  const r = rows[0] || {};
  return {
    discoveries: int(r.discoveries) ?? 0,
    arrivals: int(r.arrivals) ?? 0,
    score: int(r.score) ?? 0,
    points: (int(r.discoveries) ?? 0) * 10 + (int(r.arrivals) ?? 0) * 25 + (int(r.score) ?? 0),
  };
}

async function optionalUser(request, env) {
  try { return await requireUser(request, env); } catch { return null; }
}

/** GET /api/shop — 게스트도 상품 조회 가능, 보유·장착·패스는 로그인 시 */
async function handleShop(request, env) {
  const user = await optionalUser(request, env);
  const season = seasonInfo();
  let owned = [], equipped = {}, wallet = null, pass = null, invite = null;
  if (user) {
    const [ownedRows, profRows, walletRows, activity, inviteRows] = await sqlBatch(env, [
      { query: `SELECT cosmetic_id FROM user_cosmetics WHERE user_id = $1`, params: [user.id] },
      { query: `SELECT cosmetics_equipped, invite_code FROM profiles WHERE id = $1`, params: [user.id] },
      { query: `SELECT credits, data_shards FROM wallets WHERE user_id = $1`, params: [user.id] },
      { query: `SELECT 1 AS ok`, params: [] },
      { query: `SELECT count(*)::int AS n FROM invite_rewards WHERE inviter_id = $1`, params: [user.id] },
    ]);
    owned = ownedRows.map(r => r.cosmetic_id);
    equipped = parseJsonObject(profRows[0]?.cosmetics_equipped);
    wallet = walletRows[0]
      ? { credits: int(walletRows[0].credits), data_shards: int(walletRows[0].data_shards) }
      : { credits: 0, data_shards: 0 };
    const act = await weeklyActivityPoints(env, user.id);
    const claimedRows = await sql(env,
      `SELECT idempotency_key FROM reward_grants
        WHERE user_id = $1 AND source = 'season_pass_free'
          AND idempotency_key LIKE $2`,
      [user.id, `pass:${season.season}:${user.id}:%`]);
    const claimed = claimedRows.map(r => Number(String(r.idempotency_key).split(':').pop()));
    pass = { ...season, points: act.points, activity: act,
             reached_tier: passTierForPoints(act.points), claimed_tiers: claimed };
    invite = {
      code: isTestUser(user) ? null : (profRows[0]?.invite_code || await ensureInviteCode(env, user.id).catch(() => null)),
      invited_count: isTestUser(user) ? 0 : (int(inviteRows[0]?.n) ?? 0),
      reward: INVITE_REWARD,
    };
  }
  return json({
    cosmetics: COSMETICS.map(c => ({ ...c, available: cosmeticAvailable(c) })),
    owned, equipped, wallet,
    pass: pass || { ...season, points: 0, reached_tier: 0, claimed_tiers: [] },
    pass_tiers: PASS_TIERS,
    invite,
    premium: { currency: 'nova', available: false }, // 결제 미연동 — 정직 표기
    server_time: new Date().toISOString(),
  });
}

/** POST /api/shop/buy {cosmetic_id} — 크레딧 차감 + 보유 등록을 한 트랜잭션으로 */
async function handleShopBuy(request, env) {
  const user = await requireUser(request, env);
  rateLimit('shop-buy:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  const def = typeof body.cosmetic_id === 'string' ? cosmeticDef(body.cosmetic_id) : null;
  if (!def) throw new HttpError(404, 'cosmetic_not_found', '상품을 찾을 수 없습니다.');
  if (!cosmeticAvailable(def)) {
    throw new HttpError(409, 'season_unavailable',
      '시즌 한정 상품이라 이번 주에는 구매할 수 없습니다. 4주 로테이션으로 돌아옵니다.');
  }
  const ownedRows = await sql(env,
    `SELECT cosmetic_id FROM user_cosmetics WHERE user_id = $1 AND cosmetic_id = $2`,
    [user.id, def.id]);
  if (ownedRows.length) throw new HttpError(409, 'already_owned', '이미 보유한 코스메틱입니다.');
  // 차감 + 보유 등록 + 원장을 한 문장으로. 동시 구매/중단 시 돈만 빠지지 않는다.
  let rows;
  try {
    rows = await sql(env,
      `WITH wal AS (
         INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING
         RETURNING user_id
       ), ded AS (
         UPDATE wallets SET credits = credits - $3, updated_at = now()
         WHERE user_id = $1 AND credits >= $3
           AND NOT EXISTS (SELECT 1 FROM user_cosmetics
                           WHERE user_id = $1 AND cosmetic_id = $2)
         RETURNING credits
       ), ins AS (
         INSERT INTO user_cosmetics (user_id, cosmetic_id)
         SELECT $1, $2 FROM ded
         ON CONFLICT (user_id, cosmetic_id) DO NOTHING
         RETURNING cosmetic_id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($3::bigint), 'cosmetic_buy', $2 FROM ins
         RETURNING id
       )
       SELECT (SELECT credits FROM ded) AS credits,
              CASE WHEN (SELECT cosmetic_id FROM ins) IS NULL
                   THEN fl_fail('buy_failed') ELSE 1 END AS ok`,
      [user.id, def.id, def.price]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    const nowOwned = await sql(env,
      `SELECT 1 FROM user_cosmetics WHERE user_id = $1 AND cosmetic_id = $2`,
      [user.id, def.id]);
    if (nowOwned.length) throw new HttpError(409, 'already_owned', '이미 보유한 코스메틱입니다.');
    throw new HttpError(409, 'insufficient_credits', '크레딧이 부족합니다. 탐사와 일일 과제로 모아 보세요.');
  }
  return json({ ok: true, cosmetic_id: def.id, credits: int(rows[0].credits) }, 201);
}

/** POST /api/shop/equip {cosmetic_id|null, kind} — 보유한 것만 장착, null이면 해제 */
async function handleShopEquip(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const kind = typeof body.kind === 'string' ? body.kind : '';
  if (!COSMETIC_KINDS.includes(kind)) throw new HttpError(400, 'bad_kind', '잘못된 코스메틱 종류입니다.');
  if (body.cosmetic_id !== undefined && body.cosmetic_id !== null
      && typeof body.cosmetic_id !== 'string') {
    throw new HttpError(400, 'bad_cosmetic', '코스메틱 ID가 올바르지 않습니다.');
  }
  const id = body.cosmetic_id ? body.cosmetic_id : null;
  if (id) {
    const def = cosmeticDef(id);
    if (!def || def.kind !== kind) throw new HttpError(404, 'cosmetic_not_found', '상품을 찾을 수 없습니다.');
    const ownedRows = await sql(env,
      `SELECT cosmetic_id FROM user_cosmetics WHERE user_id = $1 AND cosmetic_id = $2`,
      [user.id, id]);
    if (!ownedRows.length) throw new HttpError(403, 'not_owned', '보유하지 않은 코스메틱입니다.');
  }
  // 종류별 장착을 jsonb 연산으로 원자 갱신 (동시 장착이 서로 덮어쓰지 않음)
  const queries = [id
    ? { query: `UPDATE profiles
                SET cosmetics_equipped = jsonb_set(
                      COALESCE(cosmetics_equipped, '{}'::jsonb), ARRAY[$2], to_jsonb($3::text))
                WHERE id = $1 RETURNING cosmetics_equipped`,
        params: [user.id, kind, id] }
    : { query: `UPDATE profiles
                SET cosmetics_equipped = COALESCE(cosmetics_equipped, '{}'::jsonb) - $2
                WHERE id = $1 RETURNING cosmetics_equipped`,
        params: [user.id, kind] }];
  // 행성 테마는 보유 행성 전초기지 조명에 즉시 반영한다 (유효한 테마값으로 매핑)
  if (kind === 'planet_theme' && id && COSMETIC_THEME_MAP[id]) {
    queries.push({
      query: `UPDATE claims SET outpost_theme = $2 WHERE owner_id = $1`,
      params: [user.id, COSMETIC_THEME_MAP[id]],
    });
  }
  if (kind === 'planet_theme' && !id) {
    queries.push({
      query: `UPDATE claims SET outpost_theme = 'aurora'
              WHERE owner_id = $1 AND outpost_theme = ANY($2::text[])`,
      params: [user.id, `{${Object.values(COSMETIC_THEME_MAP).join(',')}}`],
    });
  }
  const results = await sqlBatch(env, queries);
  if (!results[0].length) throw new HttpError(401, 'unauthorized', '세션이 유효하지 않습니다.');
  const equipped = parseJsonObject(results[0][0].cosmetics_equipped);
  return json({ ok: true, equipped });
}

/** POST /api/pass/claim {tier} — 시즌패스 무료 트랙 수령 (멱등) */
async function handlePassClaim(request, env) {
  const user = await requireUser(request, env);
  rateLimit('pass-claim:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  const tier = PASS_TIERS.find(t => t.tier === strictInt(body.tier));
  if (!tier) throw new HttpError(404, 'tier_not_found', '패스 단계를 찾을 수 없습니다.');
  const act = await weeklyActivityPoints(env, user.id);
  if (act.points < tier.points) {
    throw new HttpError(409, 'tier_locked',
      `아직 ${tier.tier}단계에 도달하지 못했습니다. (활동 점수 ${act.points}/${tier.points})`);
  }
  const season = seasonInfo();
  const key = `pass:${season.season}:${user.id}:${tier.tier}`;
  const before = await sql(env,
    `SELECT idempotency_key FROM reward_grants WHERE idempotency_key = $1`, [key]);
  await applyGrant(env, {
    userId: user.id, source: 'season_pass_free',
    payload: { credits: tier.free.credits, data_shards: tier.free.data_shards, propellant: 0, items: {} },
    key,
  });
  return json({ ok: true, tier: tier.tier, reward: tier.free,
                already_claimed: before.length > 0, points: act.points });
}


// ───────────────── 상용 고도화: 주간 이벤트·정착·복귀·강화·탐사단 ─────────────────

/** GET /api/weekly-event — 게스트 포함 누구나 (이번 주 효과 + 다음 주 예고) */
async function handleWeeklyEvent() {
  return json({ event: weeklyEvent(), server_time: new Date().toISOString() });
}

/** GET /api/onboarding — 7일 정착 패키지 + 복귀 보상 상태 */
async function handleOnboarding(request, env) {
  const user = await requireUser(request, env);
  const [att, claimed, prof] = await sqlBatch(env, [
    { query: `SELECT count(*)::int AS n FROM attendance WHERE user_id = $1`, params: [user.id] },
    { query: `SELECT idempotency_key FROM reward_grants
              WHERE user_id = $1 AND source = 'onboarding'`, params: [user.id] },
    { query: `SELECT created_at, last_active_at, last_login_at FROM profiles WHERE id = $1`,
      params: [user.id] },
  ]);
  const claimedDays = claimed.map(r => Number(String(r.idempotency_key).split(':').pop()));
  const lastActive = prof[0]?.last_active_at || prof[0]?.last_login_at;
  const lastMs = lastActive ? new Date(lastActive).getTime() : NaN;
  // 복귀 판정은 "오늘 처음 접속" 기준: last_active_at 갱신 전에 평가한다.
  const comeback = comebackEligible(lastMs);
  // 복귀 자격이 있으면 last_active_at을 아직 갱신하지 않는다.
  // 먼저 갱신하면 수령 API가 재평가해 not_eligible로 막히는 결함이 있었다.
  if (!comeback) {
    await sql(env, `UPDATE profiles SET last_active_at = now() WHERE id = $1`, [user.id])
      .catch(() => {});
  }
  return json({
    attendance_days: int(att[0]?.n) ?? 0,
    days: onboardingState(int(att[0]?.n) ?? 0, claimedDays),
    comeback: { eligible: comeback, reward: COMEBACK_REWARD },
    weekly_event: weeklyEvent(),
  });
}

/** POST /api/onboarding/claim {day} — 출석 일수 해금분만, 멱등 */
async function handleOnboardingClaim(request, env) {
  const user = await requireUser(request, env);
  rateLimit('onboarding:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const def = ONBOARDING_DAYS.find(d => d.day === strictInt(body.day));
  if (!def) throw new HttpError(404, 'day_not_found', '정착 패키지 단계를 찾을 수 없습니다.');
  const att = await sql(env,
    `SELECT count(*)::int AS n FROM attendance WHERE user_id = $1`, [user.id]);
  if ((int(att[0]?.n) ?? 0) < def.day) {
    throw new HttpError(409, 'day_locked',
      `${def.day}일차 패키지는 출석 ${def.day}일째에 열립니다. (현재 ${int(att[0]?.n) ?? 0}일)`);
  }
  const key = `onboarding:${user.id}:${def.day}`;
  const before = await sql(env,
    `SELECT idempotency_key FROM reward_grants WHERE idempotency_key = $1`, [key]);
  await applyGrant(env, {
    userId: user.id, source: 'onboarding',
    payload: { credits: def.credits, data_shards: def.data_shards,
               propellant: def.propellant, items: {} },
    key,
  });
  if (def.tickets > 0) {
    await grantEventTickets(env, { userId: user.id, amount: def.tickets,
      source: 'onboarding', key: `event-ticket:onboarding:${user.id}:${def.day}` });
  }
  return json({ ok: true, day: def.day, reward: def, already_claimed: before.length > 0 });
}

/** POST /api/comeback/claim — 7일 이상 미접속 복귀 시 1회 (복귀일 멱등) */
async function handleComebackClaim(request, env) {
  const user = await requireUser(request, env);
  rateLimit('comeback:' + user.id, 10, 3600_000);
  const prof = await sql(env,
    `SELECT last_active_at, last_login_at FROM profiles WHERE id = $1`, [user.id]);
  const last = prof[0]?.last_active_at || prof[0]?.last_login_at;
  const lastMs = last ? new Date(last).getTime() : NaN;
  // 오늘 이미 복귀 보상을 받았으면 멱등 성공으로 응답한다.
  const today = new Date().toISOString().slice(0, 10);
  const key = `comeback:${user.id}:${today}`;
  const before = await sql(env,
    `SELECT idempotency_key FROM reward_grants WHERE idempotency_key = $1`, [key]);
  if (!before.length && !comebackEligible(lastMs)) {
    throw new HttpError(409, 'not_eligible',
      '복귀 보상은 7일 이상 쉬었다가 돌아오신 탐사대장님께 드립니다.');
  }
  await applyGrant(env, {
    userId: user.id, source: 'comeback',
    payload: { credits: COMEBACK_REWARD.credits, data_shards: COMEBACK_REWARD.data_shards,
               propellant: COMEBACK_REWARD.propellant, items: {} },
    key,
  });
  await grantEventTickets(env, { userId: user.id, amount: COMEBACK_REWARD.tickets,
    source: 'comeback', key: `event-ticket:comeback:${user.id}:${today}` });
  await sql(env, `UPDATE profiles SET last_active_at = now() WHERE id = $1`, [user.id])
    .catch(() => {});
  return json({ ok: true, reward: COMEBACK_REWARD, already_claimed: before.length > 0 });
}

/**
 * POST /api/rockets/:id/enhance {idempotency_key}
 * 비용 차감 + 단계 상승 + 시도 기록 + 원장을 단일 문장으로 원자 처리.
 * 실패해도 단계는 유지된다. 같은 멱등키 재시도는 같은 결과를 반환한다.
 */
async function handleRocketEnhance(request, env, rocketId) {
  const user = await requireUser(request, env);
  rateLimit('enhance:' + user.id, 60, 3600_000);
  if (!UUID_RE.test(rocketId)) throw new HttpError(400, 'bad_rocket', '로켓 ID가 올바르지 않습니다.');
  const body = await readJson(request);
  const key = body.idempotency_key;
  if (!validIdempotencyKey(key)) {
    throw new HttpError(400, 'bad_request', 'idempotency_key가 필요합니다.');
  }
  const prev = await sql(env,
    `SELECT * FROM rocket_enhance_attempts WHERE idempotency_key = $1`, [key]);
  if (prev.length) {
    if (prev[0].user_id !== user.id || prev[0].user_rocket_id !== rocketId) {
      throw new HttpError(409, 'idempotency_key_reused', '이미 다른 강화에 사용된 요청입니다.');
    }
    const r = prev[0];
    return json({ ok: true, success: !!r.success, from_level: int(r.from_level),
      to_level: int(r.to_level), deduplicated: true });
  }
  const rows = await sql(env,
    `SELECT id, tier, status, enhance_level FROM user_rockets
     WHERE id = $1 AND user_id = $2`, [rocketId, user.id]);
  if (!rows.length) throw new HttpError(404, 'rocket_not_found', '로켓을 찾을 수 없습니다.');
  const rocket = rows[0];
  if (rocket.status === 'enroute') {
    throw new HttpError(409, 'enroute', '항행 중인 로켓은 강화할 수 없습니다.');
  }
  const listed = await sql(env,
    `SELECT 1 FROM rocket_listings WHERE user_rocket_id = $1 AND status = 'active' LIMIT 1`,
    [rocketId]);
  if (listed.length) {
    throw new HttpError(409, 'rocket_listed', '거래소에 등록된 로켓은 강화할 수 없습니다. 먼저 등록을 취소해 주세요.');
  }
  const level = int(rocket.enhance_level) ?? 0;
  const cost = enhanceCost(level, int(rocket.tier));
  if (!cost) throw new HttpError(409, 'max_level', '이미 최대 강화 단계(+10)입니다.');
  const success = Math.random() < cost.rate;
  const toLevel = success ? level + 1 : level;
  try {
    await sql(env,
      `WITH paid AS (
         UPDATE wallets SET credits = credits - $3, data_shards = data_shards - $4,
                updated_at = now()
         WHERE user_id = $1 AND credits >= $3 AND data_shards >= $4
         RETURNING user_id
       ), upd AS (
         UPDATE user_rockets SET enhance_level = $6
         WHERE id = $2 AND user_id = $1 AND enhance_level = $5
           AND status <> 'enroute'
           AND EXISTS (SELECT 1 FROM paid)
         RETURNING id
       ), ins AS (
         INSERT INTO rocket_enhance_attempts
           (idempotency_key, user_id, user_rocket_id, from_level, to_level,
            success, credits_cost, shards_cost)
         SELECT $7, $1, $2, $5, $6, $8, $3, $4 FROM upd
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING idempotency_key
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($3::bigint), 'rocket_enhance', $7 FROM ins
         UNION ALL
         SELECT $1, 'data_shards', -($4::bigint), 'rocket_enhance', $7 FROM ins
         RETURNING id
       )
       SELECT CASE WHEN (SELECT idempotency_key FROM ins) IS NULL
                   THEN fl_fail('enhance_failed') ELSE 1 END AS ok`,
      [user.id, rocketId, cost.credits, cost.data_shards, level, toLevel, key, success]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    const again = await sql(env,
      `SELECT * FROM rocket_enhance_attempts WHERE idempotency_key = $1`, [key]);
    if (again.length && again[0].user_id === user.id) {
      const r = again[0];
      return json({ ok: true, success: !!r.success, from_level: int(r.from_level),
        to_level: int(r.to_level), deduplicated: true });
    }
    throw new HttpError(409, 'enhance_failed',
      '강화에 필요한 크레딧이나 데이터 조각이 부족하거나, 로켓 상태가 바뀌었습니다.');
  }
  return json({ ok: true, success, from_level: level, to_level: toLevel,
    rate: cost.rate, cost: { credits: cost.credits, data_shards: cost.data_shards },
    next_cost: enhanceCost(toLevel, int(rocket.tier)) });
}

// ───────────────────────── 탐사단(길드) ─────────────────────────

const GUILD_WEEKLY_SCORE_SQL = `
  (SELECT COALESCE(sum(
     ((SELECT count(*) FROM discoveries d
        WHERE d.discoverer_id = gm.user_id AND d.discovered_at >= ${WEEK_START_SQL})
      + (SELECT count(DISTINCT l.ref_id) FROM ledger l
          WHERE l.user_id = gm.user_id AND l.reason = 'test_discover'
            AND l.created_at >= ${WEEK_START_SQL})) * 10
     + ((SELECT count(*) FROM missions m
          WHERE m.user_id = gm.user_id AND m.status = 'arrived_won'
            AND m.arrived_at >= ${WEEK_START_SQL})
        + (SELECT count(*) FROM reward_grants rg
            WHERE rg.user_id = gm.user_id AND rg.source = 'test_launch'
              AND (rg.payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL}
              AND (rg.payload->>'eta_at')::timestamptz <= now())) * 25
   ), 0)::int FROM guild_members gm JOIN profiles mp ON mp.id = gm.user_id
     WHERE gm.guild_id = g.id
       AND ${isTestEmailSql('mp.email')} = g.world_is_test)`;


function stationOut(r, myId) {
  const level = int(r.level) || 1;
  return {
    id: r.id, name: r.name, motto: r.motto, level, region: stationRegionOf(r.region),
    owner_id: r.owner_id, owner_name: r.owner_name ?? null,
    orbit_ra: num(r.orbit_ra), orbit_dec: num(r.orbit_dec),
    launches: int(r.launches) ?? 0,
    is_active: !!r.is_active,
    speed_factor: stationSpeedFactor(level),
    time_cut_pct: stationTimeCutPct(level),
    is_mine: !!myId && r.owner_id === myId,
    created_at: r.created_at,
    next_cost: level < STATION_MAX_LEVEL ? stationCost(level + 1) : null,
    move_cost: stationMoveCost(level, false),
    move_cost_region: stationMoveCost(level, true),
    move_cooldown_hours: STATION_MOVE_COOLDOWN_HOURS,
  };
}
const STATION_SELECT = `SELECT st.*, p.name AS owner_name
  FROM space_stations st JOIN profiles p ON p.id = st.owner_id`;

/** 정거장 공개 목록 조회 조건: 이름·소개 검색, 단계 필터, 단계/최신/발사순 정렬 */
export function stationListQuery(qRaw, sortRaw, levelRaw, isTest = false, viewerId = null, regionRaw = null) {
  const q = graphemeSlice(String(qRaw || '').trim(), 40);
  const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
  if (sortRaw !== null && sortRaw !== undefined && sortRaw !== ''
      && !['level', 'recent', 'launches'].includes(sortRaw)) {
    throw new HttpError(400, 'bad_filter', 'sort 값이 올바르지 않습니다.');
  }
  let level = null;
  if (levelRaw !== null && levelRaw !== undefined && levelRaw !== '') {
    level = strictInt(levelRaw);
    if (level === null || level < 1 || level > STATION_MAX_LEVEL) {
      throw new HttpError(400, 'bad_filter',
        `level은 1~${STATION_MAX_LEVEL} 정수여야 합니다.`);
    }
  }
  const sort = sortRaw === 'recent' ? 'st.created_at DESC'
    : sortRaw === 'launches' ? 'st.launches DESC, st.level DESC, st.created_at ASC'
    : 'st.level DESC, st.launches DESC, st.created_at ASC';
  // 테스트 세션 격리: 공개 목록에도 내 정거장만 보여 다른 체험자
  // 정거장이 쌓여 보이지 않게 한다. 실월드·게스트는 공개 목록 그대로.
  const region = stationRegionArg(regionRaw);
  const scoped = isTest && !!viewerId;
  const params = [like, level];
  let scopeSql = '';
  if (scoped) { params.push(viewerId); scopeSql = `AND st.owner_id = $${params.length}`; }
  let regionSql = '';
  if (region) { params.push(region); regionSql = `AND st.region = $${params.length}`; }
  return {
    text: `${STATION_SELECT}
       WHERE ($1::text IS NULL OR st.name ILIKE $1 OR st.motto ILIKE $1)
         AND ($2::int IS NULL OR st.level = $2)
         AND st.world_is_test = ${isTest ? 'true' : 'false'}
         ${scopeSql}
         ${regionSql}
       ORDER BY ${sort} LIMIT 100`,
    params,
  };
}

/** GET /api/stations?q=&sort=level|recent|launches&level=1..5 — 공개 목록 + 내 정거장 */
async function handleStations(request, env, url) {
  const user = await optionalUser(request, env);
  const region = stationRegionArg(url.searchParams.get('region'));
  const query = stationListQuery(url.searchParams.get('q'),
    url.searchParams.get('sort'), url.searchParams.get('level'), isTestUser(user), user?.id ?? null, region);
  let list = [], mine = null, mineStations = [], wallet = null, mineTotal = 0;
  const mineRegionCounts = { solar: 0, milkyway: 0, galaxies: 0, cosmic: 0 };
  try {
    list = await sql(env, query.text, query.params);
    if (user) {
      const today = new Date().toISOString().slice(0, 10);
      const [m, w, sup, dmg] = await sqlBatch(env, [
        { query: `${STATION_SELECT} WHERE st.owner_id = $1
                   ORDER BY st.is_active DESC, st.level DESC, st.created_at ASC`,
          params: [user.id] },
        { query: `SELECT credits, data_shards, propellant FROM wallets WHERE user_id = $1`,
          params: [user.id] },
        { query: `SELECT idempotency_key FROM reward_grants
                   WHERE user_id = $1 AND idempotency_key LIKE $2`,
          params: [user.id, `station\_supply:%:${today}`] },
        { query: `SELECT count(*)::int AS n, min(durability)::int AS worst
                    FROM user_rockets WHERE user_id = $1 AND durability < 100`,
          params: [user.id] },
      ]);
      const claimedKeys = new Set(sup.map(r => r.idempotency_key));
      const allMine = m.map(r => stationOut(r, user.id));
      mineTotal = allMine.length;
      for (const st of allMine) mineRegionCounts[st.region] += 1;
      // 영역을 지정하면 내 정거장도 그 영역만 돌려준다 (조준·목록·발사 선택 공통).
      // 전체 보유 수·건설 비용은 영역과 무관하게 최대 6곳 기준으로 계산한다.
      mineStations = region ? allMine.filter(st => st.region === region) : allMine;
      for (const st of mineStations) st.services = {
        supply: { ...stationSupply(st.level),
          claimed_today: claimedKeys.has(`station_supply:${st.id}:${today}`) },
        repair: { ...stationRepair(st.level),
          damaged_count: int(dmg[0]?.n) ?? 0,
          worst_durability: dmg[0]?.worst == null ? null : int(dmg[0].worst) },
      };
      mine = pickActiveStation(mineStations);
      wallet = w[0] ? { credits: int(w[0].credits) ?? 0,
        data_shards: int(w[0].data_shards) ?? 0,
        propellant: int(w[0].propellant) ?? 0 } : null;
    }
  } catch (e) {
    if (!/space_stations/.test(String(e.message || ''))) throw e;
    // 스키마 적용 전: 빈 목록으로 정직하게 응답
    return json({ stations: [], mine: null, mine_stations: [], wallet: null,
      region, mine_count: 0, mine_total_count: 0, mine_region_counts: mineRegionCounts,
      build_cost: stationBuildCost(0), max_level: STATION_MAX_LEVEL,
      max_stations: STATION_MAX_COUNT, schema_pending: true });
  }
  return json({
    stations: list.map(r => stationOut(r, user?.id)),
    mine, mine_stations: mineStations,
    active_station_id: mine?.id ?? null,
    region,
    mine_count: mineStations.length,
    mine_total_count: mineTotal,
    mine_region_counts: mineRegionCounts,
    can_build: !!user && mineTotal < STATION_MAX_COUNT,
    wallet,
    build_cost: stationBuildCost(mineTotal),
    max_level: STATION_MAX_LEVEL, max_stations: STATION_MAX_COUNT,
    levels: [1, 2, 3, 4, 5].map(lv => ({ level: lv,
      speed_factor: stationSpeedFactor(lv), time_cut_pct: stationTimeCutPct(lv),
      cost: stationCost(lv) })),
  });
}

const STATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validStationId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return STATION_UUID_RE.test(id) ? id : null;
}
/**
 * station_id 인자 해석: 키가 아예 없으면 null(활성 정거장 폴백, 하위호환).
 * 빈 문자열·공백·null·숫자·불리언·객체 등 명시적으로 준 잘못된 값은
 * 조용히 폴백하지 않고 400으로 거부한다.
 */
export function stationIdArg(body) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'station_id')) return null;
  const id = validStationId(body.station_id);
  if (!id) {
    throw new HttpError(400, 'bad_station_id', 'station_id가 올바르지 않습니다.');
  }
  return id;
}
/** 내 정거장 한 곳: station_id가 있으면 그곳, 없으면 선택(활성)·최고 단계 순 */
async function myStationRow(env, userId, body) {
  const stationId = stationIdArg(body && typeof body === 'object' ? body : {});
  const region = stationRegionArg(body && typeof body === 'object' ? body.region : undefined);
  const rows = await sql(env,
    `SELECT id, name, level, region, is_active FROM space_stations
     WHERE owner_id = $1 AND ($2::uuid IS NULL OR id = $2)
       AND ($3::text IS NULL OR region = $3)
     ORDER BY is_active DESC, level DESC, created_at ASC LIMIT 1`,
    [userId, stationId, region]);
  if (stationId && !rows.length) {
    // 다른 영역 정거장을 지정한 경우와 없는 경우를 구분해 알린다
    if (region) {
      const any = await sql(env,
        `SELECT region FROM space_stations WHERE owner_id = $1 AND id = $2`,
        [userId, stationId]);
      if (any.length) {
        throw new HttpError(409, 'station_region_mismatch',
          `선택한 정거장은 ${EXPLORE_REGIONS[stationRegionOf(any[0].region)].name_ko} 영역입니다. ${EXPLORE_REGIONS[region].name_ko} 영역 정거장을 선택해 주세요.`);
      }
    }
    throw new HttpError(404, 'station_not_found', '정거장을 찾을 수 없습니다.');
  }
  return rows[0] || null;
}

/** POST /api/stations {name, motto} — 추가 건설 (최대 6곳, 보유 수만큼 비용 증가, 원자 차감) */
async function handleStationBuild(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-build:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const v = validateStationInput(body);
  if (!v.ok) throw new HttpError(400, 'bad_station', v.error);
  // 건설 영역: 생략하면 은하수(기존 클라이언트 하위호환), 잘못된 값은 거부.
  // 아직 해금되지 않은 영역에는 건설할 수 없다 (탐사 영역 해금과 같은 기준).
  const region = stationRegionArg(body.region) || 'milkyway';
  // 건설 위치: 클라이언트가 고른 좌표(검증) 또는 생략 시 랜덤.
  const orbit = stationOrbitArg(body);
  {
    const telescope = await equippedTelescope(env, user.id);
    const dc = await sql(env,
      `SELECT (SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1)
            + (SELECT count(DISTINCT ref_id)::int FROM ledger
               WHERE user_id = $1 AND reason = 'test_discover') AS n`, [user.id]);
    const discoveries = dc[0]?.n ?? 0;
    if (!regionUnlocked(region, discoveries, telescope.tier)) {
      const r = EXPLORE_REGIONS[region];
      throw new HttpError(403, 'region_locked',
        `${r.name_ko} 영역은 누적 발견 ${r.unlockDiscoveries}회와 T${r.unlockTier} 이상 망원경이 필요합니다. (현재 발견 ${discoveries}회 · T${telescope.tier})`);
    }
  }
  const clientBuildKey = optionalIdempotencyKey(body);
  const buildKey = clientBuildKey
    ? `station-build:${user.id}:${clientBuildKey}` : null;
  if (buildKey) {
    const prev = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [buildKey]);
    if (prev.length) {
      const payload = parseJsonObject(prev[0].payload);
      if (payload.station_id) {
        if ((payload.name && payload.name !== v.name)
            || (payload.region && payload.region !== region)
            || (orbit && payload.orbit_ra != null
                && (Number(payload.orbit_ra) !== orbit.ra
                    || Number(payload.orbit_dec) !== orbit.dec))) {
          throw new HttpError(409, 'idempotency_key_reused',
            '이미 다른 건설에 사용된 요청입니다. 다시 시도해 주세요.');
        }
        return json({ ok: true, duplicate: true, station_id: payload.station_id,
          name: payload.name || v.name, level: 1, region: payload.region || region,
          orbit_ra: payload.orbit_ra ?? orbit?.ra ?? null,
          orbit_dec: payload.orbit_dec ?? orbit?.dec ?? null });
      }
    }
  }
  const cnt = await sql(env,
    `SELECT count(*)::int AS n FROM space_stations WHERE owner_id = $1`, [user.id]);
  const existing = int(cnt[0]?.n) ?? 0;
  if (existing >= STATION_MAX_COUNT) {
    throw new HttpError(409, 'station_limit',
      `정거장은 최대 ${STATION_MAX_COUNT}곳까지 건설할 수 있습니다.`);
  }
  const cost = stationBuildCost(existing);
  const ra = orbit ? orbit.ra : Math.round(Math.random() * 3600) / 10;
  const dec = orbit ? orbit.dec : Math.round((Math.random() * 120 - 60) * 10) / 10;
  let rows, stationName = v.name;
  for (let attempt = 0; attempt < 2 && !rows; attempt++) {
  try {
    rows = await sql(env,
      `WITH lock AS (
         SELECT pg_advisory_xact_lock(hashtext('station-build:' || $1::uuid::text)) AS v
       ), paid AS (
         UPDATE wallets SET credits = credits - $4, data_shards = data_shards - $5,
           propellant = propellant - $6, updated_at = now()
         WHERE EXISTS (SELECT 1 FROM lock)
           AND user_id = $1 AND credits >= $4 AND data_shards >= $5 AND propellant >= $6
           AND (SELECT count(*) FROM space_stations WHERE owner_id = $1) = $9
           AND ($11::text IS NULL OR NOT EXISTS (
             SELECT 1 FROM reward_grants WHERE idempotency_key = $11))
         RETURNING user_id
       ), st AS (
         INSERT INTO space_stations (owner_id, name, motto, level, region, orbit_ra, orbit_dec, is_active, world_is_test)
         SELECT $1, $2, $3, 1, $12, $7, $8,
                NOT EXISTS (SELECT 1 FROM space_stations
                            WHERE owner_id = $1 AND region = $12), $10 FROM paid
         RETURNING id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, c.currency, c.delta, 'station_build', (SELECT id::text FROM st)
         FROM (VALUES ('credits', -($4::bigint)), ('data_shards', -($5::bigint)), ('propellant', -($6::bigint)))
              AS c(currency, delta)
         WHERE EXISTS (SELECT 1 FROM st)
         RETURNING id
       ), grant_row AS (
         INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
         SELECT $1, 'station_build',
                jsonb_build_object('station_id',(SELECT id::text FROM st),'name',$2,'region',$12,
                  'orbit_ra',$7,'orbit_dec',$8),
                $11, now()
         FROM st WHERE $11::text IS NOT NULL
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id
       )
       SELECT (SELECT id FROM st) AS id,
              CASE WHEN (SELECT id FROM st) IS NULL
                   THEN fl_fail('station_build_failed') ELSE 1 END AS ok`,
      [user.id, stationName, v.motto, cost.credits, cost.data_shards, cost.propellant, ra, dec,
       existing, isTestUser(user), buildKey, region]);
  } catch (e) {
    // 병렬 같은 키: 먼저 끝난 건설 결과를 중복 응답으로 돌려준다
    if (buildKey && (e.pgCode === '23505' || e.pgCode === '22P02')) {
      const prev = await sql(env,
        `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [buildKey]);
      const payload = prev.length ? parseJsonObject(prev[0].payload) : null;
      if (payload?.station_id) {
        return json({ ok: true, duplicate: true, station_id: payload.station_id,
          name: payload.name || v.name, level: 1, region: payload.region || region });
      }
    }
    if (e.pgCode === '23505' && isTestUser(user) && attempt === 0) {
      stationName = testNameSuffix(v.name, 20);
      continue;
    }
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'name_taken',
        '이미 사용 중인 정거장 이름입니다. 다른 이름을 골라 주세요.');
    }
    if (e.pgCode !== '22P02') throw e;
    // 보유 수·잔액을 다시 읽어 실패 사유를 정확히 구분한다
    const cnt2 = await sql(env,
      `SELECT count(*)::int AS n FROM space_stations WHERE owner_id = $1`, [user.id]);
    if ((int(cnt2[0]?.n) ?? 0) >= STATION_MAX_COUNT) {
      throw new HttpError(409, 'station_limit',
        `정거장은 최대 ${STATION_MAX_COUNT}곳까지 건설할 수 있습니다.`);
    }
    throw new HttpError(409, 'insufficient_resources',
      `정거장 건설에는 크레딧 ${cost.credits.toLocaleString()}, 데이터 조각 ${cost.data_shards}, 추진제 ${cost.propellant}가 필요합니다.`);
  }
  }
  return json({ ok: true, station_id: rows[0].id, name: stationName, level: 1, region,
    orbit_ra: ra, orbit_dec: dec,
    station_count: existing + 1, max_stations: STATION_MAX_COUNT,
    next_build_cost: existing + 1 < STATION_MAX_COUNT
      ? stationBuildCost(existing + 1) : null }, 201);
}


/** POST /api/stations/move {station_id, region, orbit_ra, orbit_dec}
 *  기존 정거장 위치 이동/영역 이동. 비용 원자 차감 + 24시간 쿨다운.
 *  테스트 계정도 같은 경로를 쓴다(월드 구분은 기존 행 그대로 유지). */
async function handleStationMove(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-move:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const stationId = stationIdArg(body);
  if (!stationId) {
    throw new HttpError(400, 'bad_station_id', 'station_id가 올바르지 않습니다.');
  }
  const orbit = stationOrbitArg(body);
  if (!orbit) {
    throw new HttpError(400, 'bad_station_orbit',
      '이동할 위치(RA 0~360°, DEC -60~60°)를 골라 주세요.');
  }
  const rows = await sql(env,
    `SELECT id, name, level, region, orbit_ra, orbit_dec, is_active
     FROM space_stations WHERE owner_id = $1 AND id = $2`,
    [user.id, stationId]);
  if (!rows.length) {
    throw new HttpError(404, 'station_not_found', '정거장을 찾을 수 없습니다.');
  }
  const cur = rows[0];
  const fromRegion = stationRegionOf(cur.region);
  const toRegion = stationRegionArg(body.region) || fromRegion;
  const regionChanged = toRegion !== fromRegion;
  // 멱등 재전송은 같은 위치 검사보다 먼저 본다: 이동이 이미 적용돼
  // 현재 위치와 같아진 재시도도 409가 아니라 duplicate 200이어야 한다.
  const clientKey = optionalIdempotencyKey(body);
  const moveKey = clientKey ? `station-move:${user.id}:${clientKey}` : null;
  if (moveKey) {
    const prev = await sql(env,
      `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [moveKey]);
    if (prev.length) {
      const payload = parseJsonObject(prev[0].payload);
      if (payload.station_id === stationId
          && payload.to_region === toRegion
          && Number(payload.orbit_ra) === orbit.ra
          && Number(payload.orbit_dec) === orbit.dec) {
        return json({ ok: true, duplicate: true, station_id: stationId,
          region: toRegion, orbit_ra: orbit.ra, orbit_dec: orbit.dec });
      }
      throw new HttpError(409, 'idempotency_key_reused',
        '이미 다른 이동에 사용된 요청입니다. 다시 시도해 주세요.');
    }
  }
  if (!regionChanged
      && Number(cur.orbit_ra) === orbit.ra && Number(cur.orbit_dec) === orbit.dec) {
    throw new HttpError(409, 'station_same_location',
      '지금 위치와 같습니다. 다른 위치를 골라 주세요.');
  }
  if (regionChanged) {
    const telescope = await equippedTelescope(env, user.id);
    const dc = await sql(env,
      `SELECT (SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1)
            + (SELECT count(DISTINCT ref_id)::int FROM ledger
               WHERE user_id = $1 AND reason = 'test_discover') AS n`, [user.id]);
    const discoveries = dc[0]?.n ?? 0;
    if (!regionUnlocked(toRegion, discoveries, telescope.tier)) {
      const r = EXPLORE_REGIONS[toRegion];
      throw new HttpError(403, 'region_locked',
        `${r.name_ko} 영역은 누적 발견 ${r.unlockDiscoveries}회와 T${r.unlockTier} 이상 망원경이 필요합니다. (현재 발견 ${discoveries}회 · T${telescope.tier})`);
    }
  }
  const recent = await sql(env,
    `SELECT created_at FROM reward_grants
     WHERE user_id = $1 AND source = 'station_move'
       AND payload->>'station_id' = $2
       AND created_at > now() - ($3::int * interval '1 hour')
     ORDER BY created_at DESC LIMIT 1`,
    [user.id, stationId, STATION_MOVE_COOLDOWN_HOURS]);
  if (recent.length) {
    const nextAt = new Date(new Date(recent[0].created_at).getTime()
      + STATION_MOVE_COOLDOWN_HOURS * 3600_000);
    const remainH = Math.max(1, Math.ceil((nextAt - Date.now()) / 3600_000));
    throw new HttpError(409, 'station_move_cooldown',
      `이 정거장은 이동 후 ${STATION_MOVE_COOLDOWN_HOURS}시간 동안 다시 옮길 수 없습니다. 약 ${remainH}시간 뒤에 가능합니다.`);
  }
  const level = int(cur.level) || 1;
  const cost = stationMoveCost(level, regionChanged);
  const grantKey = moveKey
    || `station-move:${user.id}:${stationId}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    await sql(env,
      `WITH lock AS (
         SELECT pg_advisory_xact_lock(hashtext('station-move:' || $1::uuid::text)) AS v
       ), paid AS (
         UPDATE wallets SET credits = credits - $4, data_shards = data_shards - $5,
           propellant = propellant - $6, updated_at = now()
         WHERE EXISTS (SELECT 1 FROM lock)
           AND user_id = $1 AND credits >= $4 AND data_shards >= $5 AND propellant >= $6
           AND EXISTS (SELECT 1 FROM space_stations
                       WHERE id = $2 AND owner_id = $1 AND region = $9)
           AND NOT EXISTS (SELECT 1 FROM reward_grants
                           WHERE user_id = $1 AND source = 'station_move'
                             AND payload->>'station_id' = $2::text
                             AND created_at > now() - ($11::int * interval '1 hour'))
         RETURNING user_id
       ), moved AS (
         UPDATE space_stations SET region = $3, orbit_ra = $7, orbit_dec = $8,
           is_active = NOT EXISTS (SELECT 1 FROM space_stations o
                                   WHERE o.owner_id = $1 AND o.region = $3
                                     AND o.id <> $2 AND o.is_active),
           updated_at = now()
         WHERE id = $2 AND owner_id = $1 AND EXISTS (SELECT 1 FROM paid)
         RETURNING id
       ), reactivate AS (
         UPDATE space_stations SET is_active = true, updated_at = now()
         WHERE $10::boolean AND $3 <> $9 AND EXISTS (SELECT 1 FROM moved)
           AND id = (SELECT id FROM space_stations
                     WHERE owner_id = $1 AND region = $9 AND id <> $2
                     ORDER BY level DESC, created_at ASC LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM space_stations o
                           WHERE o.owner_id = $1 AND o.region = $9
                             AND o.id <> $2 AND o.is_active)
         RETURNING id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, c.currency, c.delta, 'station_move', $2::text
         FROM (VALUES ('credits', -($4::bigint)), ('data_shards', -($5::bigint)), ('propellant', -($6::bigint)))
              AS c(currency, delta)
         WHERE EXISTS (SELECT 1 FROM moved)
         RETURNING id
       ), grant_row AS (
         INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
         SELECT $1, 'station_move',
                jsonb_build_object('station_id', $2::text, 'from_region', $9,
                  'to_region', $3, 'orbit_ra', $7, 'orbit_dec', $8),
                $12, now()
         WHERE EXISTS (SELECT 1 FROM moved)
         RETURNING id
       )
       SELECT CASE WHEN (SELECT id FROM moved) IS NULL
                   THEN fl_fail('station_move_failed') ELSE 1 END AS ok`,
      [user.id, stationId, toRegion, cost.credits, cost.data_shards, cost.propellant,
       orbit.ra, orbit.dec, fromRegion, !!cur.is_active,
       STATION_MOVE_COOLDOWN_HOURS, grantKey]);
  } catch (e) {
    if (e.pgCode === '23505' && moveKey) {
      const prev = await sql(env,
        `SELECT payload FROM reward_grants WHERE idempotency_key = $1`, [moveKey]);
      const payload = prev.length ? parseJsonObject(prev[0].payload) : null;
      if (payload?.station_id === stationId) {
        return json({ ok: true, duplicate: true, station_id: stationId,
          region: payload.to_region || toRegion,
          orbit_ra: Number(payload.orbit_ra), orbit_dec: Number(payload.orbit_dec) });
      }
    }
    if (e.pgCode !== '22P02') throw e;
    throw new HttpError(409, 'insufficient_resources',
      `정거장 이동에는 크레딧 ${cost.credits.toLocaleString()}, 데이터 조각 ${cost.data_shards}, 추진제 ${cost.propellant}가 필요합니다. 잔액과 쿨다운을 확인해 주세요.`);
  }
  return json({ ok: true, station_id: stationId, name: cur.name,
    from_region: fromRegion, region: toRegion,
    orbit_ra: orbit.ra, orbit_dec: orbit.dec, cost,
    cooldown_hours: STATION_MOVE_COOLDOWN_HOURS,
    next_move_at: new Date(Date.now() + STATION_MOVE_COOLDOWN_HOURS * 3600_000).toISOString() });
}

/** POST /api/stations/upgrade {station_id} — 선택한 정거장 단계 업그레이드 (원자 차감) */
async function handleStationUpgrade(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-upgrade:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const cur = await myStationRow(env, user.id, body);
  if (!cur) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  const level = int(cur.level) || 1;
  if (body.expected_level != null && strictInt(body.expected_level) !== level) {
    throw new HttpError(409, 'station_changed', '정거장 단계가 바뀌었습니다. 다시 확인해 주세요.');
  }
  if (level >= STATION_MAX_LEVEL) {
    throw new HttpError(409, 'station_max', '이미 최고 단계 정거장입니다.');
  }
  const cost = stationCost(level + 1);
  try {
    await sql(env,
      `WITH paid AS (
         UPDATE wallets SET credits = credits - $3, data_shards = data_shards - $4,
           propellant = propellant - $5, updated_at = now()
         WHERE user_id = $1 AND credits >= $3 AND data_shards >= $4 AND propellant >= $5
         RETURNING user_id
       ), up AS (
         UPDATE space_stations SET level = level + 1, updated_at = now()
         WHERE id = $6 AND owner_id = $1 AND level = $2 AND EXISTS (SELECT 1 FROM paid)
         RETURNING id, level
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, c.currency, c.delta, 'station_upgrade', (SELECT id::text FROM up)
         FROM (VALUES ('credits', -($3::bigint)), ('data_shards', -($4::bigint)), ('propellant', -($5::bigint)))
              AS c(currency, delta)
         WHERE EXISTS (SELECT 1 FROM up)
         RETURNING id
       )
       SELECT CASE WHEN (SELECT id FROM up) IS NULL
                   THEN fl_fail('station_upgrade_failed') ELSE 1 END AS ok`,
      [user.id, level, cost.credits, cost.data_shards, cost.propellant, cur.id]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    throw new HttpError(409, 'insufficient_resources',
      `업그레이드에는 크레딧 ${cost.credits.toLocaleString()}, 데이터 조각 ${cost.data_shards}, 추진제 ${cost.propellant}가 필요합니다.`);
  }
  return json({ ok: true, station_id: cur.id, level: level + 1,
    speed_factor: stationSpeedFactor(level + 1),
    time_cut_pct: stationTimeCutPct(level + 1) });
}

/** POST /api/stations/rename {station_id, name, motto} — 선택한 정거장 이름 변경 */
async function handleStationRename(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-rename:' + user.id, 10, 3600_000);
  const body = await readJson(request);
  const v = validateStationInput(body);
  if (!v.ok) throw new HttpError(400, 'bad_station', v.error);
  const cur = await myStationRow(env, user.id, body);
  if (!cur) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  let rows;
  try {
    rows = await sql(env,
      `UPDATE space_stations SET name = $2, motto = $3, updated_at = now()
       WHERE owner_id = $1 AND id = $4 RETURNING id`,
      [user.id, v.name, v.motto, cur.id]);
  } catch (e) {
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'name_taken', '이미 사용 중인 정거장 이름입니다.');
    }
    throw e;
  }
  if (!rows.length) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  return json({ ok: true, station_id: cur.id, name: v.name });
}

/** POST /api/stations/supply {station_id} — 정거장별 일일 궤도 보급 (곳마다 하루 1회) */
async function handleStationSupply(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-supply:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const cur = await myStationRow(env, user.id, body);
  if (!cur) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  await sql(env, `INSERT INTO wallets (user_id) VALUES ($1)
                  ON CONFLICT (user_id) DO NOTHING`, [user.id]);
  const supply = stationSupply(cur.level);
  const today = new Date().toISOString().slice(0, 10);
  const key = `station_supply:${cur.id}:${today}`;
  const rows = await sql(env,
    `WITH ins AS (
       INSERT INTO reward_grants (user_id, source, payload, idempotency_key, applied_at)
       VALUES ($1, 'station_supply', $5::jsonb, $6, now())
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id
     ), upd AS (
       UPDATE wallets SET credits = credits + $2, data_shards = data_shards + $3,
              propellant = propellant + $4, updated_at = now()
       WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ins)
       RETURNING credits, data_shards, propellant
     ), led AS (
       INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
       SELECT $1, c.currency, c.delta, 'station_supply', $6
       FROM (VALUES ('credits', $2::bigint), ('data_shards', $3::bigint), ('propellant', $4::bigint))
            AS c(currency, delta)
       WHERE EXISTS (SELECT 1 FROM upd)
       RETURNING id
     )
     SELECT credits, data_shards, propellant FROM upd`,
    [user.id, supply.credits, supply.data_shards, supply.propellant,
     JSON.stringify(supply), key]);
  if (!rows.length) {
    throw new HttpError(409, 'supply_claimed', '이 정거장의 오늘 궤도 보급은 이미 받았습니다. 내일 다시 오세요.');
  }
  return json({ ok: true, station_id: cur.id, supply,
    wallet: { credits: int(rows[0].credits), data_shards: int(rows[0].data_shards),
              propellant: int(rows[0].propellant) } });
}

/** POST /api/stations/repair {station_id} — 선택한 정거장에서 도킹 정비 */
async function handleStationRepair(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-repair:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const cur = await myStationRow(env, user.id, body);
  if (!cur) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  const repair = stationRepair(cur.level);
  const damaged = await sql(env,
    `SELECT id, durability FROM user_rockets
     WHERE user_id = $1 AND durability < 100 ORDER BY durability ASC LIMIT 1`, [user.id]);
  if (!damaged.length) {
    throw new HttpError(409, 'no_damage', '정비할 로켓이 없습니다. 모든 로켓 내구도가 가득합니다.');
  }
  let rows;
  try {
    rows = await sql(env,
      `WITH paid AS (
         UPDATE wallets SET credits = credits - $3, updated_at = now()
         WHERE user_id = $1 AND credits >= $3
           AND EXISTS (SELECT 1 FROM user_rockets
                       WHERE id = $2 AND user_id = $1 AND durability < 100)
         RETURNING credits, data_shards, propellant
       ), rep AS (
         UPDATE user_rockets SET durability = LEAST(100, durability + $4)
         WHERE id = $2 AND user_id = $1 AND durability < 100
           AND EXISTS (SELECT 1 FROM paid)
         RETURNING durability
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($3::bigint), 'station_repair', $2::uuid::text FROM rep
         RETURNING id
       )
       SELECT (SELECT durability FROM rep) AS durability,
              credits, data_shards, propellant,
              CASE WHEN (SELECT durability FROM rep) IS NULL
                   THEN fl_fail('repair_failed') ELSE 1 END AS ok
       FROM paid`,
      [user.id, damaged[0].id, repair.credits, repair.amount]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    throw new HttpError(409, 'repair_failed',
      `도킹 정비에는 크레딧 ${repair.credits}가 필요하거나, 이미 정비가 끝난 로켓입니다.`);
  }
  if (!rows.length || rows[0].durability == null) {
    throw new HttpError(409, 'insufficient_credits',
      `도킹 정비에는 크레딧 ${repair.credits}가 필요합니다.`);
  }
  return json({ ok: true, station_id: cur.id, repaired: repair.amount, cost: repair.credits,
    durability_before: int(damaged[0].durability),
    durability_after: int(rows[0].durability),
    wallet: { credits: int(rows[0].credits), data_shards: int(rows[0].data_shards),
              propellant: int(rows[0].propellant) } });
}

/** 정거장 선택 쿼리: 같은 영역의 기존 활성을 먼저 끄고 대상을 켠다 (한 트랜잭션, 순서 보장).
 *  다른 영역 활성 정거장은 건드리지 않는다 (영역마다 선택이 따로 유지된다).
 *  한 UPDATE로 is_active를 뒤집으면 행 처리 순서에 따라 활성 정거장이 순간
 *  2곳이 되어 space_stations_one_active_key 유일 인덱스에 걸려 500이 난다. */
export function stationSelectQueries(userId, stationId) {
  return [
    { query: `SELECT pg_advisory_xact_lock(hashtext($1::text))`,
      params: ['station-select:' + userId] },
    { query: `UPDATE space_stations SET is_active = false, updated_at = now()
              WHERE owner_id = $1 AND id <> $2 AND is_active
                AND region = (SELECT region FROM space_stations
                              WHERE id = $2 AND owner_id = $1)`,
      params: [userId, stationId] },
    { query: `UPDATE space_stations SET is_active = true, updated_at = now()
              WHERE owner_id = $1 AND id = $2
              RETURNING id, name, level, region`,
      params: [userId, stationId] },
  ];
}

/** POST /api/stations/select {station_id} — 발사·서비스에 쓸 정거장 선택 (활성 지정) */
async function handleStationSelect(request, env) {
  const user = await requireUser(request, env);
  rateLimit('station-select:' + user.id, 30, 3600_000);
  const body = await readJson(request);
  const stationId = stationIdArg(body);
  if (!stationId) {
    throw new HttpError(400, 'bad_station_id', '정거장을 선택해 주세요.');
  }
  const region = stationRegionArg(body.region);
  if (region) {
    const cur = await sql(env,
      `SELECT region FROM space_stations WHERE owner_id = $1 AND id = $2`,
      [user.id, stationId]);
    if (cur.length && stationRegionOf(cur[0].region) !== region) {
      throw new HttpError(409, 'station_region_mismatch',
        `선택한 정거장은 ${EXPLORE_REGIONS[stationRegionOf(cur[0].region)].name_ko} 영역입니다. ${EXPLORE_REGIONS[region].name_ko} 영역 정거장을 선택해 주세요.`);
    }
  }
  const batch = await sqlBatch(env, stationSelectQueries(user.id, stationId));
  const rows = batch[batch.length - 1];
  if (!rows.length) throw new HttpError(404, 'no_station', '우주정거장이 없습니다.');
  const level = int(rows[0].level) || 1;
  return json({ ok: true, station_id: rows[0].id, name: rows[0].name, level,
    region: stationRegionOf(rows[0].region),
    speed_factor: stationSpeedFactor(level),
    time_cut_pct: stationTimeCutPct(level) });
}

function guildOut(r, myGuildId) {
  return {
    id: r.id, name: r.name, emblem: r.emblem, motto: r.motto,
    leader_id: r.leader_id, leader_name: r.leader_name ?? null,
    member_count: int(r.member_count) ?? 0,
    weekly_score: int(r.weekly_score) ?? 0,
    is_mine: !!myGuildId && r.id === myGuildId,
    created_at: r.created_at,
  };
}

/** GET /api/guilds?q= — 탐사단 목록(주간 점수순) + 내 탐사단 상세 */
async function handleGuilds(request, env, url) {
  const user = await optionalUser(request, env);
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 40);
  const like = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
  const list = await sql(env,
    `SELECT g.*, lp.name AS leader_name,
            (SELECT count(*)::int FROM guild_members gm JOIN profiles mp ON mp.id = gm.user_id
              WHERE gm.guild_id = g.id
                AND ${isTestEmailSql('mp.email')} = g.world_is_test) AS member_count,
            ${GUILD_WEEKLY_SCORE_SQL} AS weekly_score
     FROM guilds g LEFT JOIN profiles lp ON lp.id = g.leader_id
     WHERE ($1::text IS NULL OR g.name ILIKE $1)
       AND g.world_is_test = ${isTestUser(user) ? 'true' : 'false'}
     ORDER BY weekly_score DESC, member_count DESC, g.created_at ASC
     LIMIT 50`, [like]);
  let mine = null;
  if (user) {
    const mem = await sql(env,
      `SELECT guild_id, role FROM guild_members WHERE user_id = $1`, [user.id]);
    if (mem.length) {
      const gid = mem[0].guild_id;
      const [members, posts] = await sqlBatch(env, [
        { query: `SELECT gm.user_id, gm.role, gm.joined_at, p.name, p.title_id,
                    ((SELECT count(*)::int FROM discoveries d
                       WHERE d.discoverer_id = gm.user_id
                         AND d.discovered_at >= ${WEEK_START_SQL})
                     + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l
                         WHERE l.user_id = gm.user_id AND l.reason = 'test_discover'
                           AND l.created_at >= ${WEEK_START_SQL})) * 10
                    + ((SELECT count(*)::int FROM missions m
                         WHERE m.user_id = gm.user_id AND m.status = 'arrived_won'
                           AND m.arrived_at >= ${WEEK_START_SQL})
                       + (SELECT count(*)::int FROM reward_grants rg
                           WHERE rg.user_id = gm.user_id AND rg.source = 'test_launch'
                             AND (rg.payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL}
                             AND (rg.payload->>'eta_at')::timestamptz <= now())) * 25
                      AS weekly_points
                  FROM guild_members gm JOIN profiles p ON p.id = gm.user_id
                  WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                  ORDER BY weekly_points DESC, gm.joined_at ASC`, params: [gid] },
        { query: `SELECT gp.id, gp.body, gp.created_at, gp.author_id, p.name AS author_name
                  FROM guild_posts gp JOIN profiles p ON p.id = gp.author_id
                  WHERE gp.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                  ORDER BY gp.created_at DESC LIMIT 30`, params: [gid] },
      ]);
      mine = {
        guild_id: gid, role: mem[0].role,
        members: members.map(m => ({
          user_id: m.user_id, name: m.name, role: m.role,
          title: titleOut(m.title_id), weekly_points: int(m.weekly_points) ?? 0,
          joined_at: m.joined_at,
        })),
        posts: posts.map(p => ({
          id: p.id, body: p.body, author_id: p.author_id,
          author_name: p.author_name, created_at: p.created_at,
        })),
      };
    }
  }
  return json({
    guilds: list.map(r => guildOut(r, mine?.guild_id)),
    mine, create_cost: GUILD_CREATE_COST, max_members: GUILD_MAX_MEMBERS,
    weekly_event: weeklyEvent(),
  });
}

/** POST /api/guilds {name, emblem, motto} — 창단 (1,000 크레딧, 원자 처리) */
async function handleGuildCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('guild-create:' + user.id, 5, 3600_000);
  const body = await readJson(request);
  const v = validateGuildInput(body);
  if (!v.ok) throw new HttpError(400, 'bad_guild', v.error);
  const already = await sql(env,
    `SELECT guild_id FROM guild_members WHERE user_id = $1`, [user.id]);
  if (already.length) {
    throw new HttpError(409, 'already_in_guild', '이미 탐사단에 소속되어 있습니다. 먼저 탈퇴해 주세요.');
  }
  let rows, guildName = v.name;
  for (let attempt = 0; attempt < 2 && !rows; attempt++) {
  try {
    rows = await sql(env,
      `WITH paid AS (
         UPDATE wallets SET credits = credits - $4, updated_at = now()
         WHERE user_id = $1 AND credits >= $4
           AND NOT EXISTS (SELECT 1 FROM guild_members WHERE user_id = $1)
         RETURNING user_id
       ), g AS (
         INSERT INTO guilds (name, emblem, motto, leader_id, world_is_test)
         SELECT $2, $3, $5, $1, $6 FROM paid
         RETURNING id, name, emblem, motto, leader_id, created_at
       ), m AS (
         INSERT INTO guild_members (user_id, guild_id, role)
         SELECT $1, id, 'leader' FROM g
         RETURNING user_id
       ), led AS (
         INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
         SELECT $1, 'credits', -($4::bigint), 'guild_create', (SELECT id::text FROM g) FROM m
         RETURNING id
       )
       SELECT (SELECT id FROM g) AS id,
              CASE WHEN (SELECT id FROM g) IS NULL
                   THEN fl_fail('guild_create_failed') ELSE 1 END AS ok`,
      [user.id, guildName, v.emblem, GUILD_CREATE_COST, v.motto, isTestUser(user)]);
  } catch (e) {
    if (e.pgCode === '23505' && isTestUser(user) && attempt === 0) {
      guildName = testNameSuffix(v.name, 16);
      continue;
    }
    if (e.pgCode === '23505') {
      throw new HttpError(409, 'name_taken', '이미 사용 중인 탐사단 이름입니다.');
    }
    if (e.pgCode !== '22P02') throw e;
    throw new HttpError(409, 'insufficient_credits',
      `탐사단 창단에는 ${GUILD_CREATE_COST.toLocaleString()} 크레딧이 필요합니다.`);
  }
  }
  return json({ ok: true, guild_id: rows[0].id, name: guildName }, 201);
}

/** POST /api/guilds/:id/join — 정원 30명, 1인 1탐사단 */
async function handleGuildJoin(request, env, guildId) {
  const user = await requireUser(request, env);
  rateLimit('guild-join:' + user.id, 20, 3600_000);
  if (!UUID_RE.test(guildId)) throw new HttpError(404, 'guild_not_found', '탐사단을 찾을 수 없습니다.');
  let rows;
  try {
    rows = await sql(env,
      `WITH lock AS (SELECT pg_advisory_xact_lock(hashtext($3::text)) AS v),
       ins AS (
         INSERT INTO guild_members (user_id, guild_id, role)
         SELECT $1::uuid, $2::uuid, 'member'
         WHERE EXISTS (SELECT 1 FROM lock)
           AND EXISTS (SELECT 1 FROM guilds g
                       JOIN profiles lp ON lp.id = g.leader_id
                       WHERE g.id = $2::uuid
                         AND g.world_is_test = ${isTestUser(user) ? 'true' : 'false'}
)
           AND (SELECT count(*) FROM guild_members WHERE guild_id = $2::uuid) < ${GUILD_MAX_MEMBERS}
         ON CONFLICT (user_id) DO NOTHING
         RETURNING guild_id
       )
       SELECT (SELECT guild_id FROM ins) AS guild_id,
              CASE WHEN (SELECT guild_id FROM ins) IS NULL
                   THEN fl_fail('join_failed') ELSE 1 END AS ok`,
      [user.id, guildId, 'guild-join:' + guildId]);
  } catch (e) {
    if (e.pgCode !== '22P02') throw e;
    const [mem, g] = await sqlBatch(env, [
      { query: `SELECT guild_id FROM guild_members WHERE user_id = $1`, params: [user.id] },
      { query: `SELECT (SELECT count(*)::int FROM guild_members WHERE guild_id = $1) AS n
                FROM guilds g JOIN profiles lp ON lp.id = g.leader_id
                WHERE g.id = $1
                  AND g.world_is_test = ${isTestUser(user) ? 'true' : 'false'}
`, params: [guildId] },
    ]);
    if (mem.length) throw new HttpError(409, 'already_in_guild', '이미 탐사단에 소속되어 있습니다.');
    if (!g.length) throw new HttpError(404, 'guild_not_found', '탐사단을 찾을 수 없습니다.');
    throw new HttpError(409, 'guild_full', `탐사단 정원은 ${GUILD_MAX_MEMBERS}명입니다.`);
  }
  void rows;
  const leader = await sql(env,
    `SELECT leader_id, name FROM guilds WHERE id = $1`, [guildId]).catch(() => []);
  if (leader[0] && leader[0].leader_id !== user.id) {
    await notify(env, {
      userId: leader[0].leader_id, kind: 'guild_join',
      title: '새 탐사대원이 합류했습니다',
      body: `${user.name || '탐사대장'}님이 ${leader[0].name} 탐사단에 합류했습니다.`,
      refId: guildId, dedupeKey: `guild-join:${guildId}:${user.id}`,
    });
  }
  return json({ ok: true, guild_id: guildId });
}

/** POST /api/guilds/leave — 단장 탈퇴 시 최선임 승계, 마지막 단원이면 해체 */
async function handleGuildLeave(request, env) {
  const user = await requireUser(request, env);
  const mem = await sql(env,
    `SELECT guild_id, role FROM guild_members WHERE user_id = $1`, [user.id]);
  if (!mem.length) throw new HttpError(409, 'not_in_guild', '소속된 탐사단이 없습니다.');
  const gid = mem[0].guild_id;
  const wasLeader = mem[0].role === 'leader';
  const results = await sqlBatch(env, [
    { query: `SELECT pg_advisory_xact_lock(hashtext($1::text))`,
      params: ['guild:' + gid] },
    { query: `DELETE FROM guild_members WHERE user_id = $1 AND guild_id = $2
              RETURNING guild_id`, params: [user.id, gid] },
    { query: `SELECT gm.user_id, p.email FROM guild_members gm
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1
              ORDER BY (${isTestEmailSql('p.email')} = $2) DESC, gm.joined_at ASC
              LIMIT 1`, params: [gid, isTestUser(user)] },
  ]);
  if (!results[1].length) {
    throw new HttpError(409, 'not_in_guild', '소속된 탐사단이 없습니다.');
  }
  const rest = results[2];
  if (!rest.length) {
    await sql(env, `DELETE FROM guilds WHERE id = $1
                    AND NOT EXISTS (SELECT 1 FROM guild_members WHERE guild_id = $1)`, [gid]);
    return json({ ok: true, disbanded: true });
  }
  if (wasLeader) {
    await sqlBatch(env, [
      { query: `SELECT pg_advisory_xact_lock(hashtext($1::text))`,
        params: ['guild:' + gid] },
      { query: `UPDATE guild_members SET role = 'member'
                WHERE guild_id = $1 AND user_id <> $2`, params: [gid, rest[0].user_id] },
      { query: `UPDATE guild_members SET role = 'leader' WHERE user_id = $1`,
        params: [rest[0].user_id] },
      { query: `UPDATE guilds SET leader_id = $2, world_is_test = $3 WHERE id = $1`,
        params: [gid, rest[0].user_id, isTestAccountEmail(rest[0].email)] },
    ]);
    await notify(env, {
      userId: rest[0].user_id, kind: 'guild_leader',
      title: '탐사단장이 되셨습니다',
      body: '이전 단장님이 떠나셔서 단장직을 승계하셨습니다.',
      refId: gid, dedupeKey: `guild-leader:${gid}:${rest[0].user_id}:${Date.now()}`,
    });
  }
  return json({ ok: true, disbanded: false });
}

/** POST /api/guilds/posts {body} — 내 탐사단 게시판 글쓰기 */
async function handleGuildPostCreate(request, env) {
  const user = await requireUser(request, env);
  rateLimit('guild-post:' + user.id, 60, 3600_000);
  const body = await readJson(request);
  if (typeof body.body !== 'string' || hasUnsafeText(body.body, { allowNewline: true })) {
    throw new HttpError(400, 'bad_post_chars', '게시글에 사용할 수 없는 문자가 있습니다.');
  }
  const text = body.body.trim();
  if (/[<>&]/.test(text)) {
    throw new HttpError(400, 'bad_post_chars', '게시글에 <, >, & 문자는 사용할 수 없습니다.');
  }
  if (!text || graphemeLength(text) > 500) {
    throw new HttpError(400, 'bad_post', '게시글은 1~500자로 작성해 주세요.');
  }
  const mem = await sql(env,
    `SELECT gm.guild_id FROM guild_members gm JOIN guilds g ON g.id = gm.guild_id
     WHERE gm.user_id = $1 AND g.world_is_test = $2`,
    [user.id, isTestUser(user)]);
  if (!mem.length) throw new HttpError(403, 'not_in_guild', '탐사단에 가입해야 글을 쓸 수 있습니다.');
  const rows = await sql(env,
    `INSERT INTO guild_posts (guild_id, author_id, body)
     VALUES ($1,$2,$3) RETURNING id, created_at`,
    [mem[0].guild_id, user.id, text]);
  return json({ ok: true, post_id: rows[0].id, created_at: rows[0].created_at }, 201);
}

/** DELETE /api/guilds/posts/:id — 작성자 또는 단장만 삭제 */
async function handleGuildPostDelete(request, env, postId) {
  const user = await requireUser(request, env);
  if (!UUID_RE.test(postId)) throw new HttpError(404, 'post_not_found', '게시글을 찾을 수 없습니다.');
  const rows = await sql(env,
    `DELETE FROM guild_posts gp
     WHERE gp.id = $1
       AND (gp.author_id = $2
            OR EXISTS (SELECT 1 FROM guilds g
                       WHERE g.id = gp.guild_id AND g.leader_id = $2))
     RETURNING gp.id`, [postId, user.id]);
  if (!rows.length) {
    throw new HttpError(404, 'post_not_found', '게시글을 찾을 수 없거나 삭제 권한이 없습니다.');
  }
  return json({ ok: true });
}



/* ════════════════ 우주 유리병 편지 ════════════════
   던진 편지는 우주를 떠다니다 다른 탐사대장이 건져 올린다.
   자기 편지는 자기가 받지 않고, 같은 편지는 한 번만 배달되며,
   하루 발송/수신 제한과 신고·차단으로 스팸을 막는다. */
function noteOut(r, myId, maskAuthor = false) {
  return {
    id: r.id, body: r.body, parent_id: r.parent_id,
    author_id: maskAuthor && r.author_id !== myId ? null : r.author_id,
    author_name: maskAuthor && r.author_id !== myId
      ? '테스트 탐사대장' : (r.author_name ?? null),
    recipient_id: r.recipient_id, status: r.status,
    is_mine: !!myId && r.author_id === myId,
    created_at: r.created_at, delivered_at: r.delivered_at, read_at: r.read_at,
  };
}
const NOTE_SELECT = `SELECT n.*, p.name AS author_name
  FROM space_notes n JOIN profiles p ON p.id = n.author_id`;
function notesSchemaPending(e) {
  return /space_notes|space_note_/.test(String(e.message || ''));
}

/** GET /api/notes — 받은 편지함 + 보낸 편지 + 오늘 남은 횟수 */
async function handleNotes(request, env) {
  const user = await optionalUser(request, env);
  if (!user) return json({ guest: true, inbox: [], sent: [],
    daily_send: NOTE_DAILY_SEND, daily_receive: NOTE_DAILY_RECEIVE,
    max_length: NOTE_MAX_LENGTH });
  try {
    const [inbox, sent, counts] = await sqlBatch(env, [
      { query: `${NOTE_SELECT} WHERE n.recipient_id = $1
                  AND ${sameWorldSql('p.email', isTestUser(user))}
                  AND n.status IN ('delivered','read')
                  AND NOT EXISTS (SELECT 1 FROM space_note_blocks b
                                  WHERE b.blocker_id = $1 AND b.blocked_id = n.author_id)
                ORDER BY n.delivered_at DESC NULLS LAST LIMIT 50`,
        params: [user.id] },
      { query: `${NOTE_SELECT} WHERE n.author_id = $1
                  AND (n.recipient_id IS NULL OR EXISTS (
                    SELECT 1 FROM profiles rp WHERE rp.id = n.recipient_id
                      AND ${sameWorldSql('rp.email', isTestUser(user))}))
                ORDER BY n.created_at DESC LIMIT 50`, params: [user.id] },
      { query: `SELECT
          (SELECT count(*)::int FROM space_notes
            WHERE author_id = $1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS sent_today,
          (SELECT count(*)::int FROM space_notes
            WHERE recipient_id = $1 AND delivered_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS received_today,
          (SELECT count(*)::int FROM space_notes n JOIN profiles ap ON ap.id = n.author_id
            WHERE n.status = 'floating' AND n.author_id <> $1
              AND ${sameWorldSql('ap.email', isTestUser(user))}
              AND NOT EXISTS (SELECT 1 FROM space_note_blocks b
                              WHERE (b.blocker_id = $1 AND b.blocked_id = n.author_id)
                                 OR (b.blocker_id = n.author_id AND b.blocked_id = $1))) AS floating`,
        params: [user.id] },
    ]);
    const c = counts[0] || {};
    return json({
      inbox: inbox.map(r => noteOut(r, user.id, isTestUser(user))),
      sent: sent.map(r => noteOut(r, user.id)),
      sent_today: int(c.sent_today) ?? 0,
      received_today: int(c.received_today) ?? 0,
      floating: int(c.floating) ?? 0,
      daily_send: NOTE_DAILY_SEND, daily_receive: NOTE_DAILY_RECEIVE,
      max_length: NOTE_MAX_LENGTH,
    });
  } catch (e) {
    if (!notesSchemaPending(e)) throw e;
    return json({ inbox: [], sent: [], schema_pending: true,
      daily_send: NOTE_DAILY_SEND, daily_receive: NOTE_DAILY_RECEIVE,
      max_length: NOTE_MAX_LENGTH });
  }
}

/** POST /api/notes {body} — 유리병 던지기 */
async function handleNoteSend(request, env) {
  const user = await requireUser(request, env);
  rateLimit('note-send:' + user.id, 20, 3600_000);
  const v = validateNoteInput(await readJson(request));
  if (!v.ok) throw new HttpError(400, 'bad_note', v.error);
  let rows;
  try {
    rows = await sql(env,
      `WITH lock AS (SELECT pg_advisory_xact_lock(hashtext($4::text)) AS v)
       INSERT INTO space_notes (author_id, body)
       SELECT $1::uuid, $2::text FROM lock
       WHERE (SELECT count(*) FROM space_notes
              WHERE author_id = $1::uuid
                AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') < $3::int
       RETURNING id, created_at`,
      [user.id, v.body, NOTE_DAILY_SEND, 'note-send:' + user.id]);
  } catch (e) {
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  if (!rows.length) throw new HttpError(429, 'note_daily_limit',
    `오늘은 편지를 ${NOTE_DAILY_SEND}통까지만 던질 수 있습니다. 내일 다시 던져 주세요.`);
  return json({ ok: true, note_id: rows[0].id }, 201);
}

/** POST /api/notes/pull — 떠다니는 유리병 하나 건지기 (랜덤, 자기 것 제외)
 *  단일 원자 UPDATE로 고른다. 예전 CTE+FOR UPDATE OF n 조합은 빈 풀에서도
 *  500을 냈다(QA NOTES-01). 경합에서 진 경우(status가 이미 바뀜)는
 *  풀 존재를 확인해 최대 3회까지 다시 고른다. */
async function handleNotePull(request, env) {
  const user = await requireUser(request, env);
  rateLimit('note-pull:' + user.id, 30, 3600_000);
  const testWorld = isTestUser(user);
  let rows = [];
  try {
    for (let attempt = 0; attempt < 3 && !rows.length; attempt++) {
      rows = await sql(env,
        `WITH lock AS (
           SELECT pg_advisory_xact_lock(hashtext($3::text)) AS v
         ), claimed AS (
           UPDATE space_notes n
           SET recipient_id = $1::uuid, status = 'delivered', delivered_at = now()
           WHERE EXISTS (SELECT 1 FROM lock)
             AND n.status = 'floating'
             AND n.id = (
               SELECT n2.id FROM space_notes n2
               JOIN profiles ap ON ap.id = n2.author_id
               WHERE n2.status = 'floating' AND n2.author_id <> $1::uuid
                 AND ${sameWorldSql('ap.email', testWorld)}
                 AND NOT EXISTS (SELECT 1 FROM space_note_blocks b
                                 WHERE (b.blocker_id = $1::uuid AND b.blocked_id = n2.author_id)
                                    OR (b.blocker_id = n2.author_id AND b.blocked_id = $1::uuid))
                 AND (SELECT count(*) FROM space_notes
                      WHERE recipient_id = $1::uuid
                        AND delivered_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') < $2::int
               ORDER BY random() LIMIT 1)
           RETURNING n.*
         )
         SELECT c.*, p.name AS author_name FROM claimed c
         JOIN profiles p ON p.id = c.author_id`,
        [user.id, NOTE_DAILY_RECEIVE, 'note-pull:' + user.id]);
      if (rows.length) break;
      /* 빈 결과: 한도/빈 풀이면 종료, 경합 패배(풀에 아직 있음)면 재시도 */
      const probe = await sql(env,
        `SELECT
           (SELECT count(*)::int FROM space_notes
             WHERE recipient_id = $1::uuid
               AND delivered_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS received,
           EXISTS (SELECT 1 FROM space_notes n2
                   JOIN profiles ap ON ap.id = n2.author_id
                   WHERE n2.status = 'floating' AND n2.author_id <> $1::uuid
                     AND ${sameWorldSql('ap.email', testWorld)}
                         AND NOT EXISTS (SELECT 1 FROM space_note_blocks b
                                     WHERE (b.blocker_id = $1::uuid AND b.blocked_id = n2.author_id)
                                        OR (b.blocker_id = n2.author_id AND b.blocked_id = $1::uuid))) AS pool`,
        [user.id]);
      const received = int(probe[0]?.received) ?? 0;
      if (received >= NOTE_DAILY_RECEIVE) {
        return json({ ok: true, note: null, code: 'note_daily_limit',
          message: '오늘 건질 수 있는 유리병 한도에 닿았습니다. 내일 다시 건져 보세요.' });
      }
      if (!probe[0]?.pool) {
        return json({ ok: true, note: null, code: 'note_pool_empty',
          message: '지금 우주에 떠다니는 유리병이 없습니다. 누군가 던지면 건질 수 있습니다.' });
      }
    }
  } catch (e) {
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  if (!rows.length) {
    return json({ ok: true, note: null, code: 'note_pool_empty',
      message: '지금 우주에 떠다니는 유리병이 없습니다. 누군가 던지면 건질 수 있습니다.' });
  }
  return json({ ok: true, note: noteOut(rows[0], user.id, testWorld) });
}

/** POST /api/notes/:id/reply {body} — 받은 편지에 답장 (원작성자에게 직접 배달) */
async function handleNoteReply(request, env, noteId) {
  const user = await requireUser(request, env);
  rateLimit('note-reply:' + user.id, 20, 3600_000);
  const v = validateNoteInput(await readJson(request));
  if (!v.ok) throw new HttpError(400, 'bad_note', v.error);
  let rows;
  try {
    rows = await sql(env,
      `WITH lock AS (SELECT pg_advisory_xact_lock(hashtext($5::text)) AS v)
       INSERT INTO space_notes (author_id, body, parent_id, recipient_id, status, delivered_at)
       SELECT $1::uuid, $2::text, orig.id, orig.author_id, 'delivered', now()
       FROM space_notes orig JOIN profiles ap ON ap.id = orig.author_id, lock
       WHERE orig.id = $3::uuid AND orig.recipient_id = $1::uuid
         AND orig.author_id <> $1::uuid
         AND orig.status IN ('delivered','read')
         AND NOT EXISTS (SELECT 1 FROM space_note_blocks b
                         WHERE (b.blocker_id = $1::uuid AND b.blocked_id = orig.author_id)
                            OR (b.blocker_id = orig.author_id AND b.blocked_id = $1::uuid))
         AND ${sameWorldSql('ap.email', isTestUser(user))}
         AND (SELECT count(*) FROM space_notes
              WHERE author_id = $1::uuid
                AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') < $4::int
       RETURNING id`,
      [user.id, v.body, noteId, NOTE_DAILY_SEND, 'note-send:' + user.id]);
  } catch (e) {
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  if (!rows.length) throw new HttpError(409, 'reply_not_allowed',
    '답장할 수 없는 편지이거나 오늘 발송 한도에 닿았습니다.');
  return json({ ok: true, note_id: rows[0].id }, 201);
}

/** POST /api/notes/:id/read — 읽음 표시 */
async function handleNoteRead(request, env, noteId) {
  const user = await requireUser(request, env);
  try {
    const rows = await sql(env,
      `UPDATE space_notes SET status = 'read', read_at = now()
       WHERE id = $1 AND recipient_id = $2 AND status = 'delivered'
       RETURNING id`,
      [noteId, user.id]);
    if (!rows.length) {
      const mine = await sql(env,
        `SELECT id FROM space_notes WHERE id = $1 AND recipient_id = $2`,
        [noteId, user.id]);
      if (!mine.length) {
        throw new HttpError(404, 'note_not_found', '편지를 찾을 수 없습니다.');
      }
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  return json({ ok: true });
}

/** POST /api/notes/:id/report — 신고 (3건 누적 시 자동 숨김) */
async function handleNoteReport(request, env, noteId) {
  const user = await requireUser(request, env);
  rateLimit('note-report:' + user.id, 20, 3600_000);
  try {
    const rows = await sql(env,
      `WITH rep AS (
         INSERT INTO space_note_reports (note_id, reporter_id)
         SELECT $1::uuid, $2::uuid WHERE EXISTS (
           SELECT 1 FROM space_notes n JOIN profiles ap ON ap.id = n.author_id
           WHERE n.id = $1::uuid AND n.recipient_id = $2::uuid AND n.author_id <> $2::uuid
             AND ${sameWorldSql('ap.email', isTestUser(user))})
         ON CONFLICT DO NOTHING RETURNING note_id
       ), upd AS (
         UPDATE space_notes SET status = 'reported'
         WHERE id = $1::uuid AND recipient_id = $2::uuid
           AND status IN ('delivered','read')
           AND EXISTS (SELECT 1 FROM rep)
         RETURNING id
       )
       SELECT ((SELECT count(*)::int FROM space_note_reports
               WHERE note_id = $1::uuid AND reporter_id = $2::uuid)
              + (SELECT count(*)::int FROM rep)) AS reported`,
      [noteId, user.id]);
    if (!rows[0]?.reported) {
      throw new HttpError(404, 'note_not_found', '신고할 수 있는 편지를 찾을 수 없습니다.');
    }
  } catch (e) {
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  return json({ ok: true });
}

/** POST /api/notes/:id/block — 편지 작성자 차단 (이후 그 사람 편지 안 받음) */
async function handleNoteBlock(request, env, noteId) {
  const user = await requireUser(request, env);
  try {
    const rows = await sql(env,
      `WITH ins AS (
         INSERT INTO space_note_blocks (blocker_id, blocked_id)
         SELECT $2::uuid, n.author_id FROM space_notes n
         JOIN profiles ap ON ap.id = n.author_id
         WHERE n.id = $1::uuid AND n.recipient_id = $2::uuid AND n.author_id <> $2::uuid
           AND ${sameWorldSql('ap.email', isTestUser(user))}
         ON CONFLICT DO NOTHING RETURNING blocked_id
       )
       SELECT ((SELECT count(*)::int FROM space_note_blocks b
               JOIN space_notes n ON n.author_id = b.blocked_id
               WHERE n.id = $1::uuid AND n.recipient_id = $2::uuid AND b.blocker_id = $2::uuid)
              + (SELECT count(*)::int FROM ins)) AS blocked`,
      [noteId, user.id]);
    if (!rows[0]?.blocked) {
      throw new HttpError(404, 'note_not_found', '차단할 수 있는 편지를 찾을 수 없습니다.');
    }
  } catch (e) {
    if (notesSchemaPending(e)) throw new HttpError(503, 'schema_pending', '편지 시스템 준비 중입니다.');
    throw e;
  }
  return json({ ok: true });
}

// ── BATCH5: 시즌 디비전 · 탐사단 공동 목표 · 수집 세트 ──
export const DIVISIONS = [
  { id: 'bronze', name_ko: '브론즈', name_en: 'Bronze', min: 0 },
  { id: 'silver', name_ko: '실버', name_en: 'Silver', min: 500 },
  { id: 'gold', name_ko: '골드', name_en: 'Gold', min: 1500 },
  { id: 'platinum', name_ko: '플래티넘', name_en: 'Platinum', min: 3500 },
  { id: 'diamond', name_ko: '다이아몬드', name_en: 'Diamond', min: 7000 },
  { id: 'master', name_ko: '마스터', name_en: 'Master', min: 12000 },
];
export function divisionForScore(score) {
  const s = Math.max(0, Number(score) || 0);
  let cur = DIVISIONS[0], next = null;
  for (let i = 0; i < DIVISIONS.length; i++) {
    if (s >= DIVISIONS[i].min) { cur = DIVISIONS[i]; next = DIVISIONS[i + 1] || null; }
  }
  return { ...cur, score: s, next: next ? { ...next, remaining: next.min - s } : null,
    progress_pct: next ? Math.min(100, Math.round((s - cur.min) / (next.min - cur.min) * 100)) : 100 };
}
export const GUILD_GOAL_TIERS = [
  { tier: 1, discoveries: 10, arrivals: 3, reward: { credits: 500, data_shards: 50 } },
  { tier: 2, discoveries: 30, arrivals: 10, reward: { credits: 1500, data_shards: 150, propellant: 200 } },
  { tier: 3, discoveries: 80, arrivals: 30, reward: { credits: 4000, data_shards: 400, propellant: 600 } },
];
export function guildGoalState(discoveries, arrivals) {
  const d = Math.max(0, int(discoveries) ?? 0), a = Math.max(0, int(arrivals) ?? 0);
  return GUILD_GOAL_TIERS.map(g => ({ ...g, discoveries_now: d, arrivals_now: a,
    done: d >= g.discoveries && a >= g.arrivals,
    progress_pct: Math.min(100, Math.round(Math.min(d / g.discoveries, a / g.arrivals) * 100)) }));
}
export const COLLECTION_SETS = [
  { id: 'rockets_all_tiers', name_ko: '전 등급 로켓', name_en: 'All Rocket Tiers', need: 6, reward: { credits: 2000 } },
  { id: 'telescopes_10', name_ko: '망원경 10종', name_en: '10 Telescopes', need: 10, reward: { data_shards: 200 } },
  { id: 'items_25', name_ko: '아이템 25종', name_en: '25 Items', need: 25, reward: { credits: 1500, propellant: 300 } },
  { id: 'planets_10', name_ko: '행성 10개 소유', name_en: 'Own 10 Planets', need: 10, reward: { credits: 3000, data_shards: 300 } },
];
export function collectionSetState(counts) {
  return COLLECTION_SETS.map(s => { const now = Math.max(0, int(counts?.[s.id]) ?? 0);
    return { ...s, now, done: now >= s.need, progress_pct: Math.min(100, Math.round(now / s.need * 100)) }; });
}
export function setBonusForEquipped(categories) {
  const distinct = new Set((categories || []).filter(Boolean)).size;
  return { distinct, success_bonus_pct: distinct >= 6 ? 3 : distinct >= 4 ? 2 : distinct >= 2 ? 1 : 0 };
}
export function voyageRiskLabel(sec, eventMul) {
  if (eventMul <= 0.1) return 'warp';
  if (sec >= 86400) return 'expedition';
  if (sec >= 3600) return 'long';
  if (sec >= 600) return 'medium';
  return 'short';
}
export function streakMilestone(streak) {
  const s = Math.max(0, int(streak) ?? 0);
  const marks = [3, 7, 14, 30, 60, 100];
  const next = marks.find(m => m > s) || null;
  return { streak: s, next, remaining: next ? next - s : 0 };
}
async function handleSeasonDivision(request, env) {
  const user = await optionalUser(request, env);
  let score = 0;
  if (user) {
    const rows = await sql(env,
      `SELECT ((SELECT count(*)::int FROM discoveries WHERE discoverer_id = $1 AND discovered_at >= ${WEEK_START_SQL})
              + (SELECT count(DISTINCT ref_id)::int FROM ledger WHERE user_id = $1 AND reason = 'test_discover' AND created_at >= ${WEEK_START_SQL})) * 100
            + ((SELECT count(*)::int FROM missions WHERE user_id = $1 AND status = 'arrived_won' AND arrived_at >= ${WEEK_START_SQL})
              + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = $1 AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now() AND (payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL})) * 250 AS score`,
      [user.id]);
    score = int(rows[0]?.score) ?? 0;
  }
  return json({ season: seasonInfo(), division: divisionForScore(score), divisions: DIVISIONS, guest: !user });
}
async function handleGuildGoal(request, env) {
  const user = await optionalUser(request, env);
  if (!user) return json({ guest: true, tiers: guildGoalState(0, 0) });
  const mem = await sql(env, `SELECT guild_id FROM guild_members WHERE user_id = $1`, [user.id]);
  if (!mem.length) return json({ guild: null, tiers: guildGoalState(0, 0) });
  const rows = await sql(env,
    `SELECT (SELECT count(*)::int FROM discoveries d JOIN guild_members gm ON gm.user_id = d.discoverer_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND d.discovered_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l JOIN guild_members gm ON gm.user_id = l.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND l.reason = 'test_discover' AND l.created_at >= ${WEEK_START_SQL}) AS discoveries,
            (SELECT count(*)::int FROM missions m JOIN guild_members gm ON gm.user_id = m.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND m.status = 'arrived_won' AND m.arrived_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT rg.payload->>'body_id')::int FROM reward_grants rg JOIN guild_members gm ON gm.user_id = rg.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND rg.source = 'test_launch' AND (rg.payload->>'eta_at')::timestamptz <= now()
                AND (rg.payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL}) AS arrivals`,
    [mem[0].guild_id]);
  const tiers = guildGoalState(rows[0]?.discoveries, rows[0]?.arrivals);
  const claimed = await sql(env,
    `SELECT idempotency_key FROM reward_grants
     WHERE user_id = $1 AND source = 'guild_goal'
       AND idempotency_key LIKE $2`,
    [user.id, `guild-goal:%:${user.id}`]).catch(() => []);
  const claimedTiers = new Set(claimed.map(r =>
    int(String(r.idempotency_key).split(':').slice(-2)[0])));
  const ws = await sql(env,
    `SELECT to_char(date_trunc('week', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS ws`);
  const week = ws[0]?.ws;
  const claimedThisWeek = new Set(claimed
    .filter(r => String(r.idempotency_key).includes(`:${week}:`))
    .map(r => int(String(r.idempotency_key).split(':').slice(-2)[0])));
  void claimedTiers;
  return json({ guild_id: mem[0].guild_id,
    tiers: tiers.map(g => ({ ...g, claimed: claimedThisWeek.has(g.tier) })) });
}

async function handleGuildGoalClaim(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const tier = strictInt(body.tier);
  const goal = GUILD_GOAL_TIERS.find(g => g.tier === tier);
  if (!goal) throw new HttpError(400, 'bad_tier', '공동 목표 단계를 확인해 주세요.');
  const mem = await sql(env, `SELECT guild_id FROM guild_members WHERE user_id = $1`, [user.id]);
  if (!mem.length) throw new HttpError(403, 'not_in_guild', '탐사단에 가입해야 공동 목표 보상을 받을 수 있습니다.');
  const rows = await sql(env,
    `SELECT (SELECT count(*)::int FROM discoveries d JOIN guild_members gm ON gm.user_id = d.discoverer_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND d.discovered_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT l.ref_id)::int FROM ledger l JOIN guild_members gm ON gm.user_id = l.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND l.reason = 'test_discover' AND l.created_at >= ${WEEK_START_SQL}) AS discoveries,
            (SELECT count(*)::int FROM missions m JOIN guild_members gm ON gm.user_id = m.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND m.status = 'arrived_won' AND m.arrived_at >= ${WEEK_START_SQL})
            + (SELECT count(DISTINCT rg.payload->>'body_id')::int FROM reward_grants rg JOIN guild_members gm ON gm.user_id = rg.user_id
              JOIN profiles p ON p.id = gm.user_id
              WHERE gm.guild_id = $1 AND ${sameWorldSql('p.email', isTestUser(user))}
                AND rg.source = 'test_launch' AND (rg.payload->>'eta_at')::timestamptz <= now()
                AND (rg.payload->>'eta_at')::timestamptz >= ${WEEK_START_SQL}) AS arrivals,
            to_char(date_trunc('week', now() AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS ws`,
    [mem[0].guild_id]);
  const state = guildGoalState(rows[0]?.discoveries, rows[0]?.arrivals)
    .find(g => g.tier === tier);
  if (!state?.done) {
    throw new HttpError(409, 'goal_not_done',
      `공동 목표 ${tier}단계가 아직 완료되지 않았습니다. 발견 ${state?.discoveries_now ?? 0}/${goal.discoveries} · 도착 ${state?.arrivals_now ?? 0}/${goal.arrivals}`);
  }
  const key = `guild-goal:${rows[0].ws}:${tier}:${user.id}`;
  const before = await sql(env,
    `SELECT id FROM reward_grants
     WHERE user_id = $1 AND source = 'guild_goal'
       AND (idempotency_key = $2
            OR idempotency_key LIKE $3)`,
    [user.id, key, `guild-goal:%:${rows[0].ws}:${tier}:${user.id}`]);
  if (before.length) {
    return json({ ok: true, tier, reward: goal.reward, already_claimed: true });
  }
  await applyGrant(env, { userId: user.id, source: 'guild_goal',
    payload: { ...goal.reward, items: {} }, key });
  return json({ ok: true, tier, reward: goal.reward, already_claimed: before.length > 0 });
}
async function handleCollectionSets(request, env) {
  const user = await optionalUser(request, env);
  if (!user) return json({ guest: true, sets: collectionSetState({}) });
  const rows = await sql(env,
    `SELECT (SELECT count(DISTINCT tier)::int FROM user_rockets WHERE user_id = $1) AS rockets_all_tiers,
            (SELECT count(DISTINCT telescope_id)::int FROM user_telescopes WHERE user_id = $1) AS telescopes_10,
            (SELECT count(DISTINCT item_id)::int FROM inventory WHERE user_id = $1 AND quantity > 0) AS items_25,
            ((SELECT count(*)::int FROM claims WHERE owner_id = $1) + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = $1 AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now())) AS planets_10`,
    [user.id]).catch(() => [{}]);
  const sets = collectionSetState(rows[0] || {});
  const claimed = await sql(env,
    `SELECT idempotency_key FROM reward_grants
     WHERE user_id = $1 AND source = 'collection_set'`, [user.id]).catch(() => []);
  const claimedIds = new Set(claimed.map(r =>
    String(r.idempotency_key).split(':').slice(2).join(':')));
  return json({ sets: sets.map(x => ({ ...x, claimed: claimedIds.has(x.id) })) });
}

async function handleCollectionSetClaim(request, env) {
  const user = await requireUser(request, env);
  const body = await readJson(request);
  const set = COLLECTION_SETS.find(x => x.id === body.set_id);
  if (!set) throw new HttpError(400, 'bad_set', '수집 세트를 확인해 주세요.');
  const rows = await sql(env,
    `SELECT (SELECT count(DISTINCT tier)::int FROM user_rockets WHERE user_id = $1) AS rockets_all_tiers,
            (SELECT count(DISTINCT telescope_id)::int FROM user_telescopes WHERE user_id = $1) AS telescopes_10,
            (SELECT count(DISTINCT item_id)::int FROM inventory WHERE user_id = $1 AND quantity > 0) AS items_25,
            ((SELECT count(*)::int FROM claims WHERE owner_id = $1) + (SELECT count(DISTINCT payload->>'body_id')::int FROM reward_grants WHERE user_id = $1 AND source = 'test_launch' AND (payload->>'eta_at')::timestamptz <= now())) AS planets_10`,
    [user.id]);
  const state = collectionSetState(rows[0] || {}).find(x => x.id === set.id);
  if (!state?.done) {
    throw new HttpError(409, 'set_not_done',
      `수집 세트가 아직 완료되지 않았습니다. ${state?.now ?? 0}/${set.need}`);
  }
  const key = `collection-set:${user.id}:${set.id}`;
  const before = await sql(env,
    `SELECT id FROM reward_grants WHERE idempotency_key = $1`, [key]);
  await applyGrant(env, { userId: user.id, source: 'collection_set',
    payload: { ...set.reward, items: {} }, key });
  return json({ ok: true, set_id: set.id, reward: set.reward,
    already_claimed: before.length > 0 });
}

// ───────────────────────── 라우터 ─────────────────────────

let lastTestCleanupAt = 0;
export function shouldRunTestCleanup(nowMs, lastMs) {
  return nowMs - lastMs >= TEST_ACCOUNT_CLEANUP_INTERVAL_MS;
}
// 라우트 표: 알려진 경로의 잘못된 메서드는 404가 아닌 405 + Allow로 답한다
const API_ROUTES = [
  ['/api/internal/cleanup-test-accounts', 'POST'],
  ['/api/health', 'GET'],
  ['/api/auth/signup', 'POST'],
  ['/api/auth/login', 'POST'],
  ['/api/auth/google', 'POST'],
  ['/api/auth/test', 'POST'],
  ['/api/config', 'GET'],
  ['/api/auth/logout', 'POST'],
  ['/api/auth/me', 'GET'],
  ['/api/auth/delete-account', 'POST'],
  ['/api/auth/forgot-password', 'POST'],
  ['/api/auth/change-password', 'POST'],
  ['/api/shop', 'GET'],
  ['/api/shop/buy', 'POST'],
  ['/api/shop/equip', 'POST'],
  ['/api/pass/claim', 'POST'],
  ['/api/weekly-event', 'GET'],
  ['/api/onboarding', 'GET'],
  ['/api/onboarding/claim', 'POST'],
  ['/api/comeback/claim', 'POST'],
  [/^\/api\/rockets\/([^/]+)\/enhance$/i, 'POST'],
  ['/api/notes', 'GET,POST'],
  ['/api/notes/pull', 'POST'],
  [/^\/api\/notes\/([0-9a-f-]{36})\/(reply|read|report|block)$/i, 'POST'],
  ['/api/season/division', 'GET'],
  ['/api/guilds/goal', 'GET'],
  ['/api/collection/sets', 'GET'],
  ['/api/guilds/goal/claim', 'POST'],
  ['/api/collection/sets/claim', 'POST'],
  ['/api/stations', 'GET,POST'],
  ['/api/stations/upgrade', 'POST'],
  ['/api/stations/move', 'POST'],
  ['/api/stations/rename', 'POST'],
  ['/api/stations/supply', 'POST'],
  ['/api/stations/repair', 'POST'],
  ['/api/stations/select', 'POST'],
  ['/api/guilds', 'GET,POST'],
  ['/api/guilds/leave', 'POST'],
  ['/api/guilds/posts', 'POST'],
  [/^\/api\/guilds\/([0-9a-f-]{36})\/join$/i, 'POST'],
  [/^\/api\/guilds\/posts\/([0-9a-f-]{36})$/i, 'DELETE'],
  ['/api/scan', 'POST'],
  ['/api/discover', 'POST'],
  ['/api/rockets', 'GET'],
  ['/api/rockets/craft', 'POST'],
  ['/api/market/items', 'GET,POST'],
  [/^\/api\/market\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i, 'POST'],
  [/^\/api\/market\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'DELETE'],
  ['/api/market/rockets', 'GET,POST'],
  [/^\/api\/market\/rockets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i, 'POST'],
  [/^\/api\/market\/rockets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'DELETE'],
  ['/api/market/planets', 'GET,POST'],
  ['/api/market/planets/offers', 'GET,POST'],
  [/^\/api\/market\/planets\/offers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(accept|reject|cancel)$/i, 'POST'],
  [/^\/api\/market\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i, 'POST'],
  [/^\/api\/market\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'DELETE'],
  [/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/trades$/i, 'GET'],
  [/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/follow$/i, 'POST'],
  [/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/guestbook$/i, 'POST,GET'],
  [/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'GET'],
  [/^\/api\/guestbook\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'DELETE'],
  ['/api/notifications', 'GET'],
  ['/api/notifications/read', 'POST'],
  ['/api/reports', 'POST,GET'],
  ['/api/reports/mine', 'GET'],
  [/^\/api\/reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'GET,POST,DELETE'],
  ['/api/launch', 'POST'],
  ['/api/missions', 'GET'],
  ['/api/my/summary', 'GET'],
  ['/api/my/discoveries', 'GET'],
  ['/api/my/claims', 'GET'],
  ['/api/my/missions', 'GET'],
  [/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/nickname$/i, 'POST'],
  [/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i, 'GET'],
  ['/api/leaderboard', 'GET'],
  ['/api/attendance', 'POST'],
  ['/api/daily', 'GET'],
  ['/api/daily/claim', 'POST'],
  ['/api/inventory', 'GET'],
  ['/api/items/unequip', 'POST'],
  ['/api/items/teleport/buy', 'POST'],
  [/^\/api\/items\/([^/]+)\/(use|equip|buy)$/, 'POST'],
  ['/api/telescopes', 'GET'],
  ['/api/telescopes/craft', 'POST'],
  ['/api/telescopes/equip', 'POST'],
  [/^\/api\/missions\/([^/]+)\/teleport$/, 'POST'],
  ['/api/catalog/rockets', 'GET'],
  ['/api/catalog/items', 'GET'],
  ['/api/achievements', 'GET'],
  ['/api/achievements/claim', 'POST'],
  ['/api/title', 'POST'],
  ['/api/attendance/calendar', 'GET'],
  [/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/outpost\/(upgrade|collect|theme)$/i, 'POST'],
  ['/api/settings', 'GET,PUT'],
  ['/api/profile/name', 'PUT'],
  ['/api/refine', 'POST'],
  ['/api/events', 'GET'],
  ['/api/events/draw', 'POST'],
];
export function allowedMethodsForPath(path) {
  const out = new Set();
  for (const [pat, methods] of API_ROUTES) {
    const hit = typeof pat === 'string' ? pat === path : pat.test(path);
    if (hit) for (const m of methods.split(',')) out.add(m);
  }
  if (out.has('GET')) out.add('HEAD');
  if (out.size) out.add('OPTIONS');
  return [...out];
}
// 비인증 공개 허용: 헬스/설정/로그인/게스트 건의/유지보수만.
// 그 외 게임 데이터 읽기는 로그인(실계정 또는 테스트 세션) 필수다.
const PUBLIC_API = new Set([
  'GET /api/health', 'GET /api/config',
  'POST /api/auth/google', 'POST /api/auth/test', 'POST /api/auth/logout',
  'POST /api/auth/signup', 'POST /api/auth/login',
  'POST /api/auth/forgot-password', 'POST /api/auth/change-password',
  'POST /api/reports',
  'POST /api/internal/cleanup-test-accounts',
]);
async function handleApi(request, env, url, ctx) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  /* Pages에는 크론이 없어 모든 API 요청을 기회 정리 트리거로 쓴다.
     무트래픽 구간은 GitHub Actions 스케줄러가 아래 전용 엔드포인트를
     15분마다 호출한다. 전용 엔드포인트 자체는 중복 실행하지 않는다. */
  if (path !== '/api/internal/cleanup-test-accounts'
      && shouldRunTestCleanup(Date.now(), lastTestCleanupAt)) {
    lastTestCleanupAt = Date.now();
    const cleanup = cleanupStaleTestAccounts(env)
      .catch(e => console.error('test account cleanup failed', e.message));
    if (ctx?.waitUntil) ctx.waitUntil(cleanup);
  }
  if (!PUBLIC_API.has(`${method} ${path}`)) {
    // 알려진 경로의 잘못된 메서드는 인증보다 먼저 405로 답한다
    const allowed = allowedMethodsForPath(path);
    if (allowed.length && !allowed.includes(method)) {
      return json({ error: 'method_not_allowed',
        message: '허용되지 않은 요청 방식입니다.' }, 405,
        { Allow: allowed.join(', ') });
    }
    if (allowed.length) await requireUser(request, env);
  }
  if (method === 'POST' && path === '/api/internal/cleanup-test-accounts') {
    // 만료된 테스트 계정만 지우는 멱등 유지보수 작업이다. 외부 스케줄러가
    // 완료 여부를 확인할 수 있게 백그라운드가 아닌 응답 전에 실행한다.
    rateLimit('test-cleanup:' + (request.headers.get('CF-Connecting-IP') || 'local'),
      12, 3600_000);
    lastTestCleanupAt = Date.now();
    const deleted = await cleanupStaleTestAccounts(env);
    return json({ ok: true, deleted,
      inactive_minutes: TEST_ACCOUNT_INACTIVE_MINUTES });
  }
  const planetMatch = path.match(/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);

  if (method === 'GET' && path === '/api/health') {
    let db = 'not_configured';
    if (env.DATABASE_URL) {
      try { await sql(env, 'SELECT 1 AS ok'); db = 'ok'; } catch { db = 'error'; }
    }
    return json({ ok: true, service: 'first-light-api', db, formula_version: FORMULA_VERSION });
  }
  if (method === 'POST' && path === '/api/auth/signup') return json({ error: 'google_only', message: '이메일 로그인은 종료되었습니다. Google 계정으로 로그인해 주세요.' }, 410);
  if (method === 'POST' && path === '/api/auth/login') return json({ error: 'google_only', message: '이메일 로그인은 종료되었습니다. Google 계정으로 로그인해 주세요.' }, 410);
  if (method === 'POST' && path === '/api/auth/google') return handleGoogleAuth(request, env);
  if (method === 'POST' && path === '/api/auth/test') return handleTestAuth(request, env, ctx);
  if (method === 'GET' && path === '/api/config') {
    return json({ google_client_id: env.GOOGLE_CLIENT_ID || null });
  }
  if (method === 'POST' && path === '/api/auth/logout') {
    // 테스트 세션 종료 = 데이터 전부 삭제 (실계정은 쿠키만 지운다)
    const user = await currentUser(request, env).catch(() => null);
    if (user && isTestUser(user)) {
      try {
        const r = await deleteTestAccountFully(env, user.id);
        if (!r.deleted) throw new Error('test account not deleted');
      } catch (e) {
        console.error('test account logout cleanup failed', e.message);
        return json({ ok: false, error: 'test_cleanup_failed',
          message: '테스트 데이터 삭제에 실패했습니다. 세션은 종료됐습니다.' }, 500, {
          'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        });
      }
    }
    return json({ ok: true }, 200, {
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    });
  }
  if (method === 'GET' && path === '/api/auth/me') return handleMe(request, env, ctx);
  if (method === 'POST' && path === '/api/auth/delete-account') return handleDeleteAccount(request, env);
  if (method === 'POST' && path === '/api/auth/forgot-password') return json({ error: 'google_only', message: '이메일 로그인은 종료되었습니다. Google 계정으로 로그인해 주세요.' }, 410);
  if (method === 'POST' && path === '/api/auth/change-password') return json({ error: 'google_only', message: '이메일 로그인은 종료되었습니다. Google 계정으로 로그인해 주세요.' }, 410);
  if (method === 'GET' && path === '/api/shop') return handleShop(request, env);
  if (method === 'POST' && path === '/api/shop/buy') return handleShopBuy(request, env);
  if (method === 'POST' && path === '/api/shop/equip') return handleShopEquip(request, env);
  if (method === 'POST' && path === '/api/pass/claim') return handlePassClaim(request, env);
  if (method === 'GET' && path === '/api/weekly-event') return handleWeeklyEvent();
  if (method === 'GET' && path === '/api/onboarding') return handleOnboarding(request, env);
  if (method === 'POST' && path === '/api/onboarding/claim') return handleOnboardingClaim(request, env);
  if (method === 'POST' && path === '/api/comeback/claim') return handleComebackClaim(request, env);
  const enhanceMatch = path.match(/^\/api\/rockets\/([^/]+)\/enhance$/i);
  if (method === 'POST' && enhanceMatch) return handleRocketEnhance(request, env, enhanceMatch[1]);
  if (method === 'GET' && path === '/api/notes') return handleNotes(request, env);
  if (method === 'POST' && path === '/api/notes') return handleNoteSend(request, env);
  if (method === 'POST' && path === '/api/notes/pull') return handleNotePull(request, env);
  const noteMatch = path.match(/^\/api\/notes\/([0-9a-f-]{36})\/(reply|read|report|block)$/i);
  if (method === 'POST' && noteMatch) {
    if (noteMatch[2] === 'reply') return handleNoteReply(request, env, noteMatch[1]);
    if (noteMatch[2] === 'read') return handleNoteRead(request, env, noteMatch[1]);
    if (noteMatch[2] === 'report') return handleNoteReport(request, env, noteMatch[1]);
    return handleNoteBlock(request, env, noteMatch[1]);
  }
  if (method === 'GET' && path === '/api/season/division') return handleSeasonDivision(request, env);
  if (method === 'GET' && path === '/api/guilds/goal') return handleGuildGoal(request, env);
  if (method === 'GET' && path === '/api/collection/sets') return handleCollectionSets(request, env);
  if (method === 'POST' && path === '/api/guilds/goal/claim') return handleGuildGoalClaim(request, env);
  if (method === 'POST' && path === '/api/collection/sets/claim') return handleCollectionSetClaim(request, env);
  if (method === 'GET' && path === '/api/stations') return handleStations(request, env, url);
  if (method === 'POST' && path === '/api/stations') return handleStationBuild(request, env);
  if (method === 'POST' && path === '/api/stations/upgrade') return handleStationUpgrade(request, env);
  if (method === 'POST' && path === '/api/stations/move') return handleStationMove(request, env);
  if (method === 'POST' && path === '/api/stations/rename') return handleStationRename(request, env);
  if (method === 'POST' && path === '/api/stations/supply') return handleStationSupply(request, env);
  if (method === 'POST' && path === '/api/stations/repair') return handleStationRepair(request, env);
  if (method === 'POST' && path === '/api/stations/select') return handleStationSelect(request, env);
  if (method === 'GET' && path === '/api/guilds') return handleGuilds(request, env, url);
  if (method === 'POST' && path === '/api/guilds') return handleGuildCreate(request, env);
  if (method === 'POST' && path === '/api/guilds/leave') return handleGuildLeave(request, env);
  if (method === 'POST' && path === '/api/guilds/posts') return handleGuildPostCreate(request, env);
  const guildJoinMatch = path.match(/^\/api\/guilds\/([0-9a-f-]{36})\/join$/i);
  if (method === 'POST' && guildJoinMatch) return handleGuildJoin(request, env, guildJoinMatch[1]);
  const guildPostMatch = path.match(/^\/api\/guilds\/posts\/([0-9a-f-]{36})$/i);
  if (method === 'DELETE' && guildPostMatch) return handleGuildPostDelete(request, env, guildPostMatch[1]);

  if (method === 'POST' && path === '/api/scan') return handleScan(request, env);
  if (method === 'POST' && path === '/api/discover') return handleDiscover(request, env);
  if (method === 'GET' && path === '/api/rockets') return handleRockets(request, env);
  if (method === 'POST' && path === '/api/rockets/craft') return handleCraftRocket(request, env);
  if (method === 'GET' && path === '/api/market/items') return handleItemMarketList(request, env, url);
  if (method === 'POST' && path === '/api/market/items') return handleItemMarketCreate(request, env);
  const itemBuyMatch = path.match(/^\/api\/market\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i);
  if (method === 'POST' && itemBuyMatch) return handleItemMarketBuy(request, env, itemBuyMatch[1]);
  const itemListingMatch = path.match(/^\/api\/market\/items\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'DELETE' && itemListingMatch) return handleItemMarketCancel(request, env, itemListingMatch[1]);
  if (method === 'GET' && path === '/api/market/rockets') return handleMarketList(request, env, url);
  if (method === 'POST' && path === '/api/market/rockets') return handleMarketCreate(request, env);
  const marketBuyMatch = path.match(/^\/api\/market\/rockets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i);
  if (method === 'POST' && marketBuyMatch) return handleMarketBuy(request, env, marketBuyMatch[1]);
  const marketMatch = path.match(/^\/api\/market\/rockets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'DELETE' && marketMatch) return handleMarketCancel(request, env, marketMatch[1]);
  // 탐사권 거래소 (제안 경로가 등록 :id 경로보다 먼저 와야 한다)
  if (method === 'GET' && path === '/api/market/planets') return handlePlanetMarketList(request, env, url);
  if (method === 'POST' && path === '/api/market/planets') return handlePlanetMarketCreate(request, env);
  if (method === 'GET' && path === '/api/market/planets/offers') return handlePlanetOffersList(request, env, url);
  if (method === 'POST' && path === '/api/market/planets/offers') return handlePlanetOfferCreate(request, env);
  const offerActionMatch = path.match(/^\/api\/market\/planets\/offers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(accept|reject|cancel)$/i);
  if (method === 'POST' && offerActionMatch) {
    return offerActionMatch[2] === 'accept'
      ? handlePlanetOfferAccept(request, env, offerActionMatch[1])
      : handlePlanetOfferResolve(request, env, offerActionMatch[1], offerActionMatch[2]);
  }
  const planetBuyMatch = path.match(/^\/api\/market\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/buy$/i);
  if (method === 'POST' && planetBuyMatch) return handlePlanetMarketBuy(request, env, planetBuyMatch[1]);
  const planetListingMatch = path.match(/^\/api\/market\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'DELETE' && planetListingMatch) return handlePlanetMarketCancel(request, env, planetListingMatch[1]);
  const planetTradesMatch = path.match(/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/trades$/i);
  if (method === 'GET' && planetTradesMatch) return handlePlanetTrades(request, env, planetTradesMatch[1], url);
  // 탐사대장 프로필 · 팔로우 · 방명록 · 알림
  const userFollowMatch = path.match(/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/follow$/i);
  if (method === 'POST' && userFollowMatch) return handleFollowToggle(request, env, userFollowMatch[1]);
  const userGuestbookMatch = path.match(/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/guestbook$/i);
  if (method === 'POST' && userGuestbookMatch) return handleGuestbookCreate(request, env, userGuestbookMatch[1]);
  if (method === 'GET' && userGuestbookMatch) return handleUserProfile(request, env, userGuestbookMatch[1], url);
  const userMatch = path.match(/^\/api\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'GET' && userMatch) return handleUserProfile(request, env, userMatch[1], url);
  const guestbookMatch = path.match(/^\/api\/guestbook\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'DELETE' && guestbookMatch) return handleGuestbookDelete(request, env, guestbookMatch[1]);
  if (method === 'GET' && path === '/api/notifications') return handleNotifications(request, env, url);
  if (method === 'POST' && path === '/api/notifications/read') return handleNotificationsRead(request, env);
  // 건의·버그 신고 게시판 (전체 조회·관리는 관리자 계정만)
  if (method === 'POST' && path === '/api/reports') return handleReportCreate(request, env);
  if (method === 'GET' && path === '/api/reports') return handleAdminReports(request, env, url);
  if (method === 'GET' && path === '/api/reports/mine') return handleMyReports(request, env, url);
  const reportMatch = path.match(/^\/api\/reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (method === 'GET' && reportMatch) return handleReportDetail(request, env, reportMatch[1]);
  if (method === 'POST' && reportMatch) return handleReportUpdate(request, env, reportMatch[1]);
  if (method === 'DELETE' && reportMatch) return handleReportDelete(request, env, reportMatch[1]);
  if (method === 'POST' && path === '/api/launch') return handleLaunch(request, env);
  if (method === 'GET' && path === '/api/missions') return handleMissions(request, env, url);
  if (method === 'GET' && path === '/api/my/summary') return handleMySummary(request, env);
  if (method === 'GET' && path === '/api/my/discoveries') return handleMyDiscoveries(request, env, url);
  if (method === 'GET' && path === '/api/my/claims') return handleMyClaims(request, env, url);
  if (method === 'GET' && path === '/api/my/missions') return handleMissions(request, env, url, { paginated: true });
  const nicknameMatch = path.match(/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/nickname$/i);
  if (method === 'POST' && nicknameMatch) return handleNickname(request, env, nicknameMatch[1]);
  if (method === 'GET' && planetMatch) return handlePlanet(request, env, planetMatch[1]);
  if (method === 'GET' && path === '/api/leaderboard') return handleLeaderboard(request, env, url, ctx);
  if (method === 'POST' && path === '/api/attendance') return handleAttendance(request, env);
  if (method === 'GET' && path === '/api/daily') return handleDaily(request, env);
  if (method === 'POST' && path === '/api/daily/claim') return handleDailyClaim(request, env);
  if (method === 'GET' && path === '/api/inventory') return handleInventory(request, env);
  if (method === 'POST' && path === '/api/items/unequip') return handleItemUnequip(request, env);
  if (method === 'POST' && path === '/api/items/teleport/buy') return handleTeleportBuy(request, env);
  const itemUseMatch = path.match(/^\/api\/items\/([^/]+)\/(use|equip|buy)$/);
  if (method === 'POST' && itemUseMatch) {
    const itemId = safeDecode(itemUseMatch[1]);
    if (itemUseMatch[2] === 'buy') return handleItemBuy(request, env, itemId);
    return itemUseMatch[2] === 'use'
      ? handleItemUse(request, env, itemId) : handleItemEquip(request, env, itemId);
  }
  if (method === 'GET' && path === '/api/telescopes') return handleTelescopes(request, env);
  if (method === 'POST' && path === '/api/telescopes/craft') return handleTelescopeCraft(request, env);
  if (method === 'POST' && path === '/api/telescopes/equip') return handleTelescopeEquip(request, env);
  const tpUse = path.match(/^\/api\/missions\/([^/]+)\/teleport$/);
  if (method === 'POST' && tpUse) return handleTeleportUse(request, env, safeDecode(tpUse[1]));
  if (method === 'GET' && path === '/api/catalog/rockets') return handleCatalogRockets(request, env, url);
  if (method === 'GET' && path === '/api/catalog/items') return handleCatalogItems(request, env, url);
  if (method === 'GET' && path === '/api/achievements') return handleAchievements(request, env);
  if (method === 'POST' && path === '/api/achievements/claim') return handleAchievementClaim(request, env);
  if (method === 'POST' && path === '/api/title') return handleTitleEquip(request, env);
  if (method === 'GET' && path === '/api/attendance/calendar') return handleAttendanceCalendar(request, env);
  const outpostMatch = path.match(/^\/api\/planets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/outpost\/(upgrade|collect|theme)$/i);
  if (method === 'POST' && outpostMatch) {
    if (outpostMatch[2] === 'upgrade') return handleOutpostUpgrade(request, env, outpostMatch[1]);
    if (outpostMatch[2] === 'collect') return handleOutpostCollect(request, env, outpostMatch[1]);
    return handleOutpostTheme(request, env, outpostMatch[1]);
  }
  if ((method === 'GET' || method === 'PUT') && path === '/api/settings') return handleSettings(request, env);
  if (method === 'PUT' && path === '/api/profile/name') return handleProfileName(request, env);
  if (method === 'POST' && path === '/api/refine') return handleRefine(request, env);
  if (method === 'GET' && path === '/api/events') return handleEvents(request, env);
  if (method === 'POST' && path === '/api/events/draw') return handleEventDraw(request, env);
  const allowed = allowedMethodsForPath(path);
  if (allowed.length) {
    return json({ error: 'method_not_allowed',
      message: '허용되지 않은 요청 방식입니다.' }, 405,
      { Allow: allowed.join(', ') });
  }
  throw new HttpError(404, 'not_found', '요청한 API가 없습니다.');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': url.origin,
            'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,DELETE,OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type,Authorization',
          },
        });
      }
      try {
        if (request.method === 'HEAD') {
          const allowed = allowedMethodsForPath(
            url.pathname.replace(/\/+$/, '') || '/');
          if (!allowed.includes('GET')) {
            return json({ error: 'method_not_allowed',
              message: '허용되지 않은 요청 방식입니다.' }, 405,
              { Allow: allowed.join(', ') || 'OPTIONS' });
          }
          const getReq = new Request(request.url,
            { method: 'GET', headers: request.headers });
          const res = await handleApi(getReq, env, url, ctx);
          return new Response(null, { status: res.status, headers: res.headers });
        }
        return await handleApi(request, env, url, ctx);
      } catch (e) {
        if (e instanceof HttpError) {
          return json({ error: e.code, message: e.message }, e.status);
        }
        console.error('api error', e.pgCode || '', e.message || e);
        return json({ error: 'internal', message: '서버 오류가 발생했습니다.' }, 500);
      }
    }
    // Pages 고급 모드: 정적 자산 폴백
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  },

  // 독립 Workers 배포 시 1분 크론 도착 정산 (wrangler.toml 참조)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([
      settleAll(env).catch(e => console.error('settleAll failed', e)),
      cleanupStaleTestAccounts(env)
        .catch(e => console.error('test account cleanup failed', e)),
    ]));
  },
};

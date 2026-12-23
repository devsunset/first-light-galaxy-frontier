-- FIRST LIGHT: GALAXY FRONTIER — Postgres schema (Neon)
-- 적용: psql "$DATABASE_URL" -f db/schema.sql   (멱등: 재실행 가능)
-- 설계 근거: docs/PRD.md 20장, docs/TRD.md 11장, docs/REVIEW-30.md
-- 원칙: 발견 기록(discoveries)은 append-only, 소유권(claims)은 이전 가능.
--       모든 판정은 서버 시각/서버 계산. 결측값은 NULL 유지("미측정").

BEGIN;

-- ───────────────────────── 유저 ─────────────────────────
CREATE TABLE IF NOT EXISTS profiles (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,             -- pbkdf2$iterations$salt_b64$hash_b64
  name          text NOT NULL,             -- 탐사대장명 (표시용)
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS profiles_email_lower_key
  ON profiles (lower(email));

-- ───────────────────────── 천체 카탈로그 ─────────────────────────
CREATE TABLE IF NOT EXISTS celestial_bodies (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source                text NOT NULL DEFAULT 'NASA Exoplanet Archive (pscomppars)',
  source_id             text NOT NULL,     -- 카탈로그명 (예: 'TRAPPIST-1 e')
  name                  text NOT NULL,
  host_name             text,
  ra                    double precision,
  dec                   double precision,
  distance_pc           double precision,
  distance_ly           double precision,
  radius_earth          double precision,
  mass_earth            double precision,
  orbital_period_days   double precision,
  eq_temp_k             double precision,
  discovery_year        integer,
  discovery_method      text,
  discovery_facility    text,
  system_star_count     integer,
  system_planet_count   integer,
  host_teff_k           double precision,
  host_radius_solar     double precision,
  host_mass_solar       double precision,
  rarity_score          double precision,
  rarity_tier           text NOT NULL DEFAULT 'common'
                        CHECK (rarity_tier IN ('common','rare','epic','legendary')),
  sector_id             integer NOT NULL DEFAULT 1,
  visual_seed           bigint NOT NULL DEFAULT 0,
  is_famous             boolean NOT NULL DEFAULT false,
  status                text NOT NULL DEFAULT 'released'
                        CHECK (status IN ('unreleased','released')),
  raw_json              jsonb,
  synced_at             timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS celestial_bodies_sector_idx
  ON celestial_bodies (sector_id, status);
CREATE INDEX IF NOT EXISTS celestial_bodies_rarity_idx
  ON celestial_bodies (rarity_tier);

-- ───────────────────────── 발견 기록 (append-only) ─────────────────────────
CREATE TABLE IF NOT EXISTS discoveries (
  body_id        uuid PRIMARY KEY REFERENCES celestial_bodies(id),
  discoverer_id  uuid NOT NULL REFERENCES profiles(id),
  discovered_at  timestamptz NOT NULL DEFAULT now(),
  method         text,                     -- 신호 분석 방식 (행성 발견 방식과 별개로 기록)
  window_ends_at timestamptz NOT NULL,     -- 발견자 전용 발사 윈도우 종료
  signal_trace   jsonb                     -- 스캔 세션/단서 스냅샷
);
-- 내 발견 목록 키셋 페이지네이션: (discoverer_id, discovered_at DESC, body_id DESC)
DROP INDEX IF EXISTS discoveries_discoverer_idx;
CREATE INDEX IF NOT EXISTS discoveries_discoverer_cursor_idx
  ON discoveries (discoverer_id, discovered_at DESC, body_id DESC);

-- append-only 강제: UPDATE/DELETE 차단
CREATE OR REPLACE FUNCTION forbid_discovery_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'discoveries is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS discoveries_append_only ON discoveries;
CREATE TRIGGER discoveries_append_only
  BEFORE UPDATE OR DELETE ON discoveries
  FOR EACH ROW EXECUTE FUNCTION forbid_discovery_mutation();

-- ───────────────────────── 탐사권 (소유) ─────────────────────────
CREATE TABLE IF NOT EXISTS claims (
  body_id            uuid PRIMARY KEY REFERENCES celestial_bodies(id),
  owner_id           uuid REFERENCES profiles(id),
  claimed_at         timestamptz,
  winning_mission_id uuid,
  first_arrival_id   uuid REFERENCES profiles(id),  -- 최초 도착자 (연대기 영구 기록)
  status             text NOT NULL DEFAULT 'discovered_unclaimed'
                     CHECK (status IN ('discovered_unclaimed','contested','claimed')),
  version            integer NOT NULL DEFAULT 0,
  outpost_level      integer NOT NULL DEFAULT 0,
  nickname           text,                 -- 탐사대 명칭 (공식명 아님)
  maintenance_due_at timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- 내 보유 목록 키셋 페이지네이션 + 소유 수 집계 (부분 인덱스: 미확보 행 제외)
DROP INDEX IF EXISTS claims_owner_idx;
CREATE INDEX IF NOT EXISTS claims_owner_claimed_idx
  ON claims (owner_id, claimed_at DESC, body_id DESC)
  WHERE owner_id IS NOT NULL;

-- ───────────────────────── 로켓 ─────────────────────────
CREATE TABLE IF NOT EXISTS rocket_defs (
  tier              integer PRIMARY KEY CHECK (tier BETWEEN 1 AND 6),
  name_ko           text NOT NULL,
  name_en           text NOT NULL,
  nominal_factor    double precision NOT NULL,  -- 명목 배율 (표시용)
  race_speed_factor double precision NOT NULL   -- 경주 적용 배율 (판정용)
);
INSERT INTO rocket_defs (tier, name_ko, name_en, nominal_factor, race_speed_factor) VALUES
  (1, '화학 로켓',       'Chemical Rocket',    1.00, 1.00),
  (2, '이온 추진 로켓',   'Ion Drive',          1.15, 1.10),
  (3, '핵열 로켓',       'Nuclear Thermal',    1.30, 1.19),
  (4, '핵융합 로켓',     'Fusion Drive',       1.50, 1.29),
  (5, '반물질 로켓',     'Antimatter Drive',   1.75, 1.40),
  (6, '워프 프로토타입', 'Warp Prototype',     2.05, 1.52)
ON CONFLICT (tier) DO UPDATE SET
  name_ko = EXCLUDED.name_ko, name_en = EXCLUDED.name_en,
  nominal_factor = EXCLUDED.nominal_factor,
  race_speed_factor = EXCLUDED.race_speed_factor;

CREATE TABLE IF NOT EXISTS user_rockets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES profiles(id),
  tier          integer NOT NULL REFERENCES rocket_defs(tier),
  status        text NOT NULL DEFAULT 'ready'
                CHECK (status IN ('ready','enroute','cooldown')),
  cooldown_until timestamptz,
  durability    integer NOT NULL DEFAULT 100 CHECK (durability BETWEEN 0 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_rockets_user_idx ON user_rockets (user_id, status);
-- 최초 제작자 (거래로 소유자가 바뀌어도 로켓 연대기에 남는다. 기존 행은 NULL=미상)
ALTER TABLE user_rockets ADD COLUMN IF NOT EXISTS crafted_by uuid REFERENCES profiles(id);

-- 로켓 제작 기록: 멱등키 중복 제작(더블클릭/재시도) 방지.
-- 제작 비용은 api/worker.js ROCKET_CRAFT_COSTS가 단일 출처 (크레딧+데이터 조각,
-- 현금 판매 금지 원칙). 차감+로켓 생성+이 기록+원장은 단일 SQL 문장으로 원자 처리.
CREATE TABLE IF NOT EXISTS rocket_crafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES profiles(id),
  user_rocket_id  uuid NOT NULL REFERENCES user_rockets(id),
  tier            integer NOT NULL REFERENCES rocket_defs(tier),
  credits_cost    bigint NOT NULL,
  shards_cost     bigint NOT NULL,
  idempotency_key text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

-- ───────────────────────── 로켓 거래소 (고정가 매매) ─────────────────────────
-- 통계(발사/선착/승률/총거리)는 missions 집계로 계산한다 — 소유자가 바뀌어도
-- 이력은 로켓(user_rocket_id)에 남는다. 거래 수수료 5%는 소각.
CREATE TABLE IF NOT EXISTS rocket_listings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_rocket_id uuid NOT NULL REFERENCES user_rockets(id),
  seller_id      uuid NOT NULL REFERENCES profiles(id),
  price_credits  bigint NOT NULL CHECK (price_credits > 0),
  status         text NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active','sold','cancelled')),
  buyer_id       uuid REFERENCES profiles(id),
  fee_credits    bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sold_at        timestamptz,
  cancelled_at   timestamptz
);
-- 로켓당 활성 등록은 최대 1건 (이중 등록 방지)
CREATE UNIQUE INDEX IF NOT EXISTS rocket_listings_active_rocket_key
  ON rocket_listings (user_rocket_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS rocket_listings_active_created_idx
  ON rocket_listings (created_at DESC) WHERE status = 'active';

-- 소유권 이전 연대기 (이전 소유자 수/이력 표시용)
CREATE TABLE IF NOT EXISTS rocket_transfers (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_rocket_id uuid NOT NULL REFERENCES user_rockets(id),
  from_user_id   uuid NOT NULL REFERENCES profiles(id),
  to_user_id     uuid NOT NULL REFERENCES profiles(id),
  price_credits  bigint NOT NULL,
  fee_credits    bigint NOT NULL,
  listing_id     uuid REFERENCES rocket_listings(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rocket_transfers_rocket_idx
  ON rocket_transfers (user_rocket_id, created_at);

-- 구매 원자 처리: 행 잠금 순서(등록→로켓→지갑 user_id 순)로 동시 구매 경합과
-- 교착을 방지한다. 실패 시 예외로 전체 롤백. 수수료 5% 소각(판매자 수령액에서 차감).
CREATE OR REPLACE FUNCTION buy_rocket_listing(p_listing_id uuid, p_buyer_id uuid)
RETURNS TABLE (rocket_id uuid, seller_id uuid, price_credits bigint, fee_credits bigint)
LANGUAGE plpgsql AS $$
DECLARE
  v_listing rocket_listings%ROWTYPE;
  v_rocket  user_rockets%ROWTYPE;
  v_fee     bigint;
  v_buyer_credits bigint;
BEGIN
  SELECT * INTO v_listing FROM rocket_listings WHERE id = p_listing_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'listing_not_found' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.status <> 'active' THEN RAISE EXCEPTION 'listing_not_active' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.seller_id = p_buyer_id THEN RAISE EXCEPTION 'own_listing' USING ERRCODE = 'P0001'; END IF;

  SELECT * INTO v_rocket FROM user_rockets WHERE id = v_listing.user_rocket_id FOR UPDATE;
  IF v_rocket.user_id <> v_listing.seller_id THEN
    RAISE EXCEPTION 'rocket_not_owned_by_seller' USING ERRCODE = 'P0001';
  END IF;
  IF v_rocket.status <> 'ready'
     OR (v_rocket.cooldown_until IS NOT NULL AND v_rocket.cooldown_until > now()) THEN
    RAISE EXCEPTION 'rocket_unavailable' USING ERRCODE = 'P0001';
  END IF;

  -- 지갑 잠금 (user_id 순서 고정으로 교착 방지)
  PERFORM 1 FROM wallets WHERE user_id IN (p_buyer_id, v_listing.seller_id)
    ORDER BY user_id FOR UPDATE;
  SELECT credits INTO v_buyer_credits FROM wallets WHERE user_id = p_buyer_id;
  IF v_buyer_credits IS NULL OR v_buyer_credits < v_listing.price_credits THEN
    RAISE EXCEPTION 'insufficient_credits' USING ERRCODE = 'P0001';
  END IF;

  v_fee := floor(v_listing.price_credits * 0.05)::bigint;

  UPDATE wallets SET credits = credits - v_listing.price_credits, updated_at = now()
    WHERE user_id = p_buyer_id;
  INSERT INTO wallets (user_id) VALUES (v_listing.seller_id) ON CONFLICT DO NOTHING;
  UPDATE wallets SET credits = credits + (v_listing.price_credits - v_fee), updated_at = now()
    WHERE user_id = v_listing.seller_id;
  UPDATE user_rockets SET user_id = p_buyer_id WHERE id = v_rocket.id;
  UPDATE rocket_listings
    SET status = 'sold', buyer_id = p_buyer_id, fee_credits = v_fee, sold_at = now()
    WHERE id = v_listing.id;
  INSERT INTO rocket_transfers (user_rocket_id, from_user_id, to_user_id, price_credits, fee_credits, listing_id)
    VALUES (v_rocket.id, v_listing.seller_id, p_buyer_id, v_listing.price_credits, v_fee, v_listing.id);
  INSERT INTO ledger (user_id, currency, delta, reason, ref_id) VALUES
    (p_buyer_id, 'credits', -v_listing.price_credits, 'rocket_buy', v_listing.id::text),
    (v_listing.seller_id, 'credits', v_listing.price_credits, 'rocket_sell', v_listing.id::text),
    (v_listing.seller_id, 'credits', -v_fee, 'rocket_trade_fee', v_listing.id::text);

  RETURN QUERY SELECT v_rocket.id, v_listing.seller_id, v_listing.price_credits, v_fee;
END;
$$;

-- ───────────────────────── 항행 미션 ─────────────────────────
CREATE TABLE IF NOT EXISTS missions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES profiles(id),
  body_id               uuid NOT NULL REFERENCES celestial_bodies(id),
  user_rocket_id        uuid NOT NULL REFERENCES user_rockets(id),
  status                text NOT NULL DEFAULT 'enroute'
                        CHECK (status IN ('enroute','arrived_won','arrived_lost','recalled','failed')),
  route                 text NOT NULL DEFAULT 'safe'
                        CHECK (route IN ('safe','gravity','solar')),
  launched_at           timestamptz NOT NULL DEFAULT now(),
  eta_at                timestamptz NOT NULL,
  arrived_at            timestamptz,
  -- 발사 시점 스냅샷 (이후 데이터/밸런스 변경이 ETA를 바꾸지 못한다)
  distance_ly_snapshot  double precision NOT NULL,
  speed_factor_snapshot double precision NOT NULL,  -- 경주 배율 × 항로 × 발견자 보너스
  route_factor          double precision NOT NULL DEFAULT 1,
  propellant_cost       bigint NOT NULL DEFAULT 0,
  duration_seconds      double precision NOT NULL,
  formula_version       text NOT NULL DEFAULT 'v1',
  idempotency_key       text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
-- 도착 정산 큐: 항행 중 미션만 인덱싱 (무료 티어 용량 절약)
CREATE INDEX IF NOT EXISTS missions_eta_enroute_idx
  ON missions (eta_at) WHERE status = 'enroute';
CREATE INDEX IF NOT EXISTS missions_body_eta_idx
  ON missions (body_id, eta_at);
-- 순위/경쟁 수 서브쿼리: 행성별 항행 중 미션만
CREATE INDEX IF NOT EXISTS missions_body_enroute_eta_idx
  ON missions (body_id, eta_at) WHERE status = 'enroute';
-- 내 미션 목록 키셋 페이지네이션 (전체 / status 필터)
DROP INDEX IF EXISTS missions_user_idx;
CREATE INDEX IF NOT EXISTS missions_user_cursor_idx
  ON missions (user_id, launched_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS missions_user_status_cursor_idx
  ON missions (user_id, status, launched_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS mission_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mission_id uuid REFERENCES missions(id),
  body_id    uuid REFERENCES celestial_bodies(id),
  user_id    uuid REFERENCES profiles(id),
  event_type text NOT NULL,   -- discovered|launched|arrived_won|arrived_lost|recalled
  payload    jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mission_events_body_idx
  ON mission_events (body_id, created_at);
CREATE INDEX IF NOT EXISTS mission_events_mission_idx
  ON mission_events (mission_id, created_at);

-- 도착 처리 멱등성: 같은 미션은 한 번만 처리된다
CREATE TABLE IF NOT EXISTS arrival_attempts (
  mission_id   uuid PRIMARY KEY REFERENCES missions(id),
  result       text,           -- won|lost (처리 완료 후 기록)
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── 경제 ─────────────────────────
CREATE TABLE IF NOT EXISTS wallets (
  user_id     uuid PRIMARY KEY REFERENCES profiles(id),
  credits     bigint NOT NULL DEFAULT 0 CHECK (credits >= 0),
  data_shards bigint NOT NULL DEFAULT 0 CHECK (data_shards >= 0),
  propellant  bigint NOT NULL DEFAULT 0 CHECK (propellant >= 0),  -- 귀속 재화
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ledger (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES profiles(id),
  currency   text NOT NULL CHECK (currency IN ('credits','data_shards','propellant')),
  delta      bigint NOT NULL,
  reason     text NOT NULL,
  ref_id     text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_user_idx ON ledger (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS item_defs (
  id      text PRIMARY KEY,
  kind    text NOT NULL CHECK (kind IN ('part','consumable','material','collectible','blueprint','box')),
  name_ko text NOT NULL,
  name_en text NOT NULL,
  tier    text NOT NULL DEFAULT 'common'
);
INSERT INTO item_defs (id, kind, name_ko, name_en, tier) VALUES
  ('part_box',       'box',      '부품 상자',     'Part Box',       'common'),
  ('part_box_rare',  'box',      '희귀 부품 상자', 'Rare Part Box',  'rare'),
  ('arrival_stamp',  'collectible','항행 스탬프', 'Voyage Stamp',   'common'),
  ('priority_offer', 'collectible','우선 매수 제안권','Priority Offer','rare')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS inventory (
  user_id    uuid NOT NULL REFERENCES profiles(id),
  item_id    text NOT NULL REFERENCES item_defs(id),
  quantity   integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  obtained_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);

-- ───────────────────────── 출석/보상 ─────────────────────────
CREATE TABLE IF NOT EXISTS attendance (
  user_id       uuid NOT NULL REFERENCES profiles(id),
  date          date NOT NULL,
  streak_count  integer NOT NULL DEFAULT 1,
  total_count   integer NOT NULL DEFAULT 1,
  reward_claimed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, date)
);

CREATE TABLE IF NOT EXISTS reward_grants (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES profiles(id),
  source          text NOT NULL,
  payload         jsonb NOT NULL,       -- {credits, data_shards, propellant, items:{id:qty}}
  idempotency_key text NOT NULL UNIQUE, -- 보상 중복 지급 방지
  applied_at      timestamptz,          -- 지갑 반영 완료 표시 (재처리 안전)
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reward_grants_user_idx
  ON reward_grants (user_id, created_at DESC);

-- ───────────────────────── 심우주 이벤트 (랜덤 당첨) ─────────────────────────
-- 원칙: 현금 유료 뽑기 금지. 티켓은 탐사 활동(발견/출석/도착/가입)으로만 얻고,
-- 하루 1회 무료 기회가 있다. 확률표는 api/worker.js EVENT_TABLE이 단일 출처이며
-- UI에 전부 공개한다. 천장: 에픽 이상 15회, 전설 40회 보장.
-- 추첨은 서버 RNG + commit_event_draw() 함수로 원자 처리(티켓 차감/천장/보상/원장).
-- 원장(ledger)에 이벤트 티켓 증감을 남기기 위해 currency 허용값에 event_ticket 추가.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'ledger'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%currency%'
  LOOP
    EXECUTE format('ALTER TABLE ledger DROP CONSTRAINT %I', c.conname);
  END LOOP;
  ALTER TABLE ledger ADD CONSTRAINT ledger_currency_check
    CHECK (currency IN ('credits','data_shards','propellant','event_ticket'));
END $$;

INSERT INTO item_defs (id, kind, name_ko, name_en, tier) VALUES
  ('blueprint_drive', 'blueprint',   '추진 설계도', 'Drive Blueprint', 'epic'),
  ('nova_core',       'collectible', '노바 코어',   'Nova Core',       'legendary')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS event_state (
  user_id        uuid PRIMARY KEY REFERENCES profiles(id),
  tickets        bigint NOT NULL DEFAULT 0 CHECK (tickets >= 0),
  pity_count     integer NOT NULL DEFAULT 0,  -- 에픽 이상이 안 나온 연속 횟수
  legendary_pity integer NOT NULL DEFAULT 0,  -- 전설이 안 나온 연속 횟수
  total_draws    bigint NOT NULL DEFAULT 0,
  last_free_date date,                        -- 마지막 무료 기회 사용일 (UTC)
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- 티켓 지급 기록: 멱등키로 중복 지급 방지 (reward_grants와 같은 applied_at 패턴)
CREATE TABLE IF NOT EXISTS event_ticket_grants (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES profiles(id),
  amount          integer NOT NULL CHECK (amount > 0),
  source          text NOT NULL,  -- signup|discovery|attendance|arrival
  idempotency_key text NOT NULL UNIQUE,
  applied_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_draws (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES profiles(id),
  idempotency_key text NOT NULL,
  source          text NOT NULL CHECK (source IN ('ticket','free')),
  event_id        text NOT NULL,
  grade           text NOT NULL CHECK (grade IN ('common','rare','epic','legendary')),
  reward          jsonb NOT NULL,  -- {credits,data_shards,propellant,items:{id:qty}}
  roll_value      double precision, -- 서버 RNG 원값 [0,1) (감사/분쟁 대비 기록)
  pity_guaranteed boolean NOT NULL DEFAULT false,
  pity_before     integer NOT NULL DEFAULT 0,
  pity_after      integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS event_draws_user_created_idx
  ON event_draws (user_id, created_at DESC);

-- 추첨 원자 처리: event_state 행 잠금 아래에서
-- 멱등 재시도(기존 결과 반환) / 티켓·무료 자격 검증 / 천장 카운터 대조
-- (JS가 읽은 pity와 다르면 pity_changed 예외 → 호출자가 재추첨) /
-- 차감·천장 갱신·보상(지갑/인벤토리)·원장을 한 번에 반영한다.
CREATE OR REPLACE FUNCTION commit_event_draw(
  p_user_id uuid, p_idempotency_key text, p_source text,
  p_event_id text, p_grade text, p_reward jsonb, p_roll double precision,
  p_pity_before integer, p_legendary_pity_before integer,
  p_pity_guaranteed boolean, p_today date
) RETURNS TABLE (
  draw_id uuid, duplicate boolean, tickets bigint,
  pity_count integer, legendary_pity integer, total_draws bigint,
  last_free_date date, pity_after integer
)
LANGUAGE plpgsql AS $$
DECLARE
  v_state event_state%ROWTYPE;
  v_existing event_draws%ROWTYPE;
  v_draw_id uuid;
  v_pity_after integer;
  v_legendary_after integer;
  v_credits bigint := COALESCE((p_reward->>'credits')::bigint, 0);
  v_shards bigint := COALESCE((p_reward->>'data_shards')::bigint, 0);
  v_propellant bigint := COALESCE((p_reward->>'propellant')::bigint, 0);
  v_item record;
BEGIN
  INSERT INTO event_state (user_id) VALUES (p_user_id) ON CONFLICT DO NOTHING;
  SELECT * INTO v_state FROM event_state WHERE user_id = p_user_id FOR UPDATE;

  -- 멱등 재시도: 이미 처리된 추첨이면 기존 결과를 그대로 반환 (이중 차감/지급 없음)
  SELECT * INTO v_existing FROM event_draws
   WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN QUERY SELECT v_existing.id, true, v_state.tickets,
      v_state.pity_count, v_state.legendary_pity, v_state.total_draws,
      v_state.last_free_date, v_existing.pity_after;
    RETURN;
  END IF;

  -- 동시 추첨으로 천장이 바뀌었으면 재추첨 요구 (결과를 본 적 없으므로 공정성 문제 없음)
  IF v_state.pity_count <> p_pity_before
     OR v_state.legendary_pity <> p_legendary_pity_before THEN
    RAISE EXCEPTION 'pity_changed' USING ERRCODE = 'P0001';
  END IF;

  IF p_source = 'ticket' THEN
    IF v_state.tickets < 1 THEN
      RAISE EXCEPTION 'no_tickets' USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_source = 'free' THEN
    IF v_state.last_free_date IS NOT NULL AND v_state.last_free_date >= p_today THEN
      RAISE EXCEPTION 'free_used' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    RAISE EXCEPTION 'bad_source' USING ERRCODE = 'P0001';
  END IF;

  v_pity_after := CASE WHEN p_grade IN ('epic','legendary') THEN 0
                       ELSE v_state.pity_count + 1 END;
  v_legendary_after := CASE WHEN p_grade = 'legendary' THEN 0
                            ELSE v_state.legendary_pity + 1 END;

  INSERT INTO event_draws (user_id, idempotency_key, source, event_id, grade,
                           reward, roll_value, pity_guaranteed, pity_before, pity_after)
  VALUES (p_user_id, p_idempotency_key, p_source, p_event_id, p_grade,
          p_reward, p_roll, p_pity_guaranteed, v_state.pity_count, v_pity_after)
  RETURNING id INTO v_draw_id;

  UPDATE event_state SET
    tickets = event_state.tickets - (CASE WHEN p_source = 'ticket' THEN 1 ELSE 0 END),
    last_free_date = CASE WHEN p_source = 'free' THEN p_today ELSE event_state.last_free_date END,
    pity_count = v_pity_after,
    legendary_pity = v_legendary_after,
    total_draws = event_state.total_draws + 1,
    updated_at = now()
  WHERE user_id = p_user_id
  RETURNING * INTO v_state;

  -- 보상 반영 (지갑 + 원장 + 인벤토리)
  INSERT INTO wallets (user_id) VALUES (p_user_id) ON CONFLICT DO NOTHING;
  UPDATE wallets SET credits = credits + v_credits,
                     data_shards = data_shards + v_shards,
                     propellant = propellant + v_propellant,
                     updated_at = now()
   WHERE user_id = p_user_id;
  IF p_source = 'ticket' THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_user_id, 'event_ticket', -1, 'event_draw', v_draw_id::text);
  END IF;
  IF v_credits <> 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_user_id, 'credits', v_credits, 'event_reward', v_draw_id::text);
  END IF;
  IF v_shards <> 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_user_id, 'data_shards', v_shards, 'event_reward', v_draw_id::text);
  END IF;
  IF v_propellant <> 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_user_id, 'propellant', v_propellant, 'event_reward', v_draw_id::text);
  END IF;
  FOR v_item IN SELECT key AS item_id, value::integer AS qty
                FROM jsonb_each_text(COALESCE(p_reward->'items', '{}'::jsonb))
  LOOP
    IF v_item.qty > 0 THEN
      INSERT INTO inventory (user_id, item_id, quantity)
      VALUES (p_user_id, v_item.item_id, v_item.qty)
      ON CONFLICT (user_id, item_id)
      DO UPDATE SET quantity = inventory.quantity + EXCLUDED.quantity;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_draw_id, false, v_state.tickets,
    v_state.pity_count, v_state.legendary_pity, v_state.total_draws,
    v_state.last_free_date, v_pity_after;
END;
$$;

-- ───────────────────────── 스캔 세션 ─────────────────────────
CREATE TABLE IF NOT EXISTS scan_sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES profiles(id),
  sector_id       integer NOT NULL DEFAULT 1,
  signal_body_ids uuid[] NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '1 hour',
  consumed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS scan_sessions_user_idx
  ON scan_sessions (user_id, created_at DESC);

COMMIT;

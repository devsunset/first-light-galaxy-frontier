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
-- 아래 발견 기록 트리거가 참조하므로 세계 분리 컬럼을 먼저 보장한다.
ALTER TABLE celestial_bodies ADD COLUMN IF NOT EXISTS world_is_test boolean NOT NULL DEFAULT false;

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

-- append-only 강제: UPDATE/DELETE 차단.
-- 단, 실계정 개입이 없는 테스트 세계 발견은 테스트 계정 TTL 삭제 때만
-- 지울 수 있다. 실세계 발견 기록은 여전히 수정·삭제할 수 없다.
CREATE OR REPLACE FUNCTION forbid_discovery_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1
    FROM profiles p
    JOIN celestial_bodies b ON b.id = OLD.body_id
    WHERE p.id = OLD.discoverer_id
      AND right(lower(p.email), 25) = '@test.first-light.invalid'
      AND b.world_is_test = true
  ) THEN
    RETURN OLD;
  END IF;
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

-- ───────────────────────── 아이템 장터 (고정가 매매) ─────────────────────────
-- 보관함에서 등록하면 수량을 인벤토리에서 떼어 에스크로로 잡고, 취소하면
-- 되돌리고, 구매하면 구매자 인벤토리로 옮긴다. 이벤트 보상·장터 전용
-- 아이템은 탐사 장비에서 직접 살 수 없고 이 매물로만 살 수 있다.
-- 거래 수수료 5%는 소각 (로켓 장터와 동일).
CREATE TABLE IF NOT EXISTS item_listings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id        text NOT NULL REFERENCES item_defs(id),
  seller_id      uuid NOT NULL REFERENCES profiles(id),
  quantity       integer NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  price_credits  bigint NOT NULL CHECK (price_credits BETWEEN 10 AND 100000000),
  status         text NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active','sold','cancelled')),
  buyer_id       uuid REFERENCES profiles(id),
  fee_credits    bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sold_at        timestamptz,
  cancelled_at   timestamptz
);
CREATE INDEX IF NOT EXISTS item_listings_active_created_idx
  ON item_listings (created_at DESC, id DESC) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS item_listings_seller_idx
  ON item_listings (seller_id, created_at DESC) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS item_listings_item_idx
  ON item_listings (item_id) WHERE status = 'active';

-- 구매 원자 처리: 등록 행 잠금 → 지갑 잠금(user_id 순) → 잔액 검사 →
-- 구매자 차감/판매자 지급(수수료 제외)/인벤토리 이전/원장/알림.
CREATE OR REPLACE FUNCTION buy_item_listing(p_listing_id uuid, p_buyer_id uuid)
RETURNS TABLE (item_id text, seller_id uuid, quantity integer,
               price_credits bigint, fee_credits bigint)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  v_listing item_listings%ROWTYPE;
  v_fee     bigint;
  v_buyer_credits bigint;
  v_item_name text;
  v_category text;
BEGIN
  SELECT * INTO v_listing FROM item_listings WHERE id = p_listing_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'listing_not_found' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.status <> 'active' THEN RAISE EXCEPTION 'listing_not_active' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.seller_id = p_buyer_id THEN RAISE EXCEPTION 'own_listing' USING ERRCODE = 'P0001'; END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('item-buy:' || p_buyer_id::text || ':' || v_listing.item_id));
  SELECT category INTO v_category FROM item_defs WHERE id = v_listing.item_id;
  IF v_category IN ('blueprint','collectible') AND EXISTS (
       SELECT 1 FROM inventory i
       WHERE i.user_id = p_buyer_id AND i.item_id = v_listing.item_id AND i.quantity > 0) THEN
    RAISE EXCEPTION 'already_owned_unique' USING ERRCODE = 'P0001';
  END IF;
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
  INSERT INTO inventory (user_id, item_id, quantity)
    VALUES (p_buyer_id, v_listing.item_id, v_listing.quantity)
    ON CONFLICT (user_id, item_id)
    DO UPDATE SET quantity = inventory.quantity + EXCLUDED.quantity;
  UPDATE item_listings
    SET status = 'sold', buyer_id = p_buyer_id, fee_credits = v_fee, sold_at = now()
    WHERE id = v_listing.id;
  INSERT INTO ledger (user_id, currency, delta, reason, ref_id) VALUES
    (p_buyer_id, 'credits', -v_listing.price_credits, 'item_market_buy', v_listing.id::text),
    (v_listing.seller_id, 'credits', v_listing.price_credits, 'item_market_sell', v_listing.id::text),
    (v_listing.seller_id, 'credits', -v_fee, 'item_trade_fee', v_listing.id::text);

  SELECT name_ko INTO v_item_name FROM item_defs WHERE id = v_listing.item_id;
  INSERT INTO notifications (user_id, kind, title, body, ref_id) VALUES
    (v_listing.seller_id, 'item_sold', '아이템이 팔렸습니다',
     COALESCE(v_item_name, v_listing.item_id) || ' ' || v_listing.quantity || '개가 '
       || (v_listing.price_credits - v_fee) || ' 크레딧(수수료 제외)에 팔렸습니다.',
     v_listing.id::text),
    (p_buyer_id, 'item_bought', '아이템을 구매했습니다',
     COALESCE(v_item_name, v_listing.item_id) || ' ' || v_listing.quantity
       || '개를 보관함에 넣었습니다.',
     v_listing.id::text);

  RETURN QUERY SELECT v_listing.item_id, v_listing.seller_id, v_listing.quantity,
                      v_listing.price_credits, v_fee;
END;
$$;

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

-- ───────────────────────── 우주 이벤트 (랜덤 당첨) ─────────────────────────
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

-- ───────────────────────── 카탈로그: 로켓 변형 100종 + 아이템 100종 ─────────────────────────
-- 로켓은 기존 6등급(rocket_defs) 안의 변형 100종. 등급 구간 안에서만 배율이
-- 움직여 등급 역전이 없고 전체 캡 1.52를 넘지 않는다 (pipeline/gen_catalog.py가
-- 생성 시 검증). 전설 변형은 이벤트 보상 전용(obtain='event'), 에픽 절반은
-- 제작+이벤트('craft_event'), 나머지는 제작('craft'). 거래소 매매는 보유 로켓
-- 단위라 변형도 그대로 거래된다.
-- 시드 데이터는 아래 GENERATED CATALOG 마커 사이, gen_catalog.py가 재생성한다.
CREATE TABLE IF NOT EXISTS rocket_variants (
  id                text PRIMARY KEY,
  tier              integer NOT NULL REFERENCES rocket_defs(tier),
  name_ko           text NOT NULL,
  name_en           text NOT NULL,
  maker_ko          text NOT NULL,
  maker_en          text NOT NULL,
  rarity            text NOT NULL CHECK (rarity IN ('common','rare','epic','legendary')),
  race_speed_factor double precision NOT NULL CHECK (race_speed_factor <= 1.52),
  nominal_factor    double precision NOT NULL,
  propellant_factor double precision NOT NULL DEFAULT 1,  -- 발사 추진제 비용 배율
  durability_wear   integer NOT NULL DEFAULT 5,           -- 항행 1회 내구도 감소
  cooldown_hours    double precision NOT NULL DEFAULT 1,  -- 도착 후 쿨다운
  craft_credits     bigint NOT NULL,
  craft_shards      bigint NOT NULL,
  obtain            text NOT NULL DEFAULT 'craft'
                    CHECK (obtain IN ('craft','event','craft_event')),
  hue_rotate        integer NOT NULL DEFAULT 0,           -- 등급 아트 색상 변형(deg)
  sort              integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS rocket_variants_tier_idx ON rocket_variants (tier, sort);

-- 보유 로켓의 변형 연결. 기존 로켓은 NULL = 등급 기본형 (배율/비용은 rocket_defs 기준)
ALTER TABLE user_rockets ADD COLUMN IF NOT EXISTS variant_id text REFERENCES rocket_variants(id);
ALTER TABLE rocket_crafts ADD COLUMN IF NOT EXISTS variant_id text REFERENCES rocket_variants(id);
CREATE INDEX IF NOT EXISTS user_rockets_variant_idx
  ON user_rockets (user_id, variant_id) WHERE variant_id IS NOT NULL;

-- 이벤트 보상 로켓 지급 기록 (추첨당 최대 1대, 멱등)
CREATE TABLE IF NOT EXISTS event_rocket_grants (
  draw_id        uuid PRIMARY KEY REFERENCES event_draws(id),
  user_id        uuid NOT NULL REFERENCES profiles(id),
  user_rocket_id uuid NOT NULL REFERENCES user_rockets(id),
  variant_id     text NOT NULL REFERENCES rocket_variants(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- 아이템 카탈로그 확장: 카테고리/효과/획득 경로 (기존 6종 포함 총 100종 시드)
ALTER TABLE item_defs ADD COLUMN IF NOT EXISTS category text;
ALTER TABLE item_defs ADD COLUMN IF NOT EXISTS effect_ko text;
ALTER TABLE item_defs ADD COLUMN IF NOT EXISTS effect_en text;
ALTER TABLE item_defs ADD COLUMN IF NOT EXISTS obtain text;
ALTER TABLE item_defs ADD COLUMN IF NOT EXISTS sort integer NOT NULL DEFAULT 0;

-- BEGIN GENERATED CATALOG (pipeline/gen_catalog.py)
-- 로켓 변형 100종 (pipeline/gen_catalog.py 생성, 직접 수정 금지)
INSERT INTO rocket_variants (id, tier, name_ko, name_en, maker_ko, maker_en,
  rarity, race_speed_factor, nominal_factor, propellant_factor,
  durability_wear, cooldown_hours, craft_credits, craft_shards, obtain, hue_rotate, sort) VALUES
  ('rk_t1_01', 1, '아폴로 Ultra', 'Apollo Ultra', '노바웍스', 'Novaworks', 'common', 1.001, 1.001, 1.045, 7, 0.5, 350, 15, 'craft', -14, 100),
  ('rk_t1_02', 1, '제미니 S-5', 'Gemini S-5', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.000, 1.000, 0.943, 7, 0.6, 320, 15, 'craft', -24, 101),
  ('rk_t1_03', 1, '머큐리 X-9', 'Mercury X-9', '노바웍스', 'Novaworks', 'common', 1.007, 1.007, 1.020, 7, 0.6, 310, 15, 'craft', 38, 102),
  ('rk_t1_04', 1, '아틀라스 Odyssey', 'Atlas Odyssey', '타이코 인더스트리', 'Tycho Industries', 'common', 1.000, 1.000, 0.982, 7, 0.5, 310, 15, 'craft', 30, 103),
  ('rk_t1_05', 1, '타이탄 R-2', 'Titan R-2', '오리온 포지', 'Orion Forge', 'common', 1.007, 1.007, 0.983, 7, 1.0, 290, 15, 'craft', -7, 104),
  ('rk_t1_06', 1, '주노 Zenith', 'Juno Zenith', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.005, 1.005, 0.965, 7, 0.5, 320, 15, 'craft', -37, 105),
  ('rk_t1_07', 1, '베스타 Vanguard', 'Vesta Vanguard', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.000, 1.000, 1.025, 7, 1.1, 350, 20, 'craft', 40, 106),
  ('rk_t1_08', 1, '세레스 S-1', 'Ceres S-1', '오리온 포지', 'Orion Forge', 'common', 1.000, 1.000, 0.991, 7, 1.0, 340, 15, 'craft', -16, 107),
  ('rk_t1_09', 1, '이카루스 Prime', 'Icarus Prime', '루멘 에어로스페이스', 'Lumen Aerospace', 'common', 1.001, 1.001, 0.948, 8, 1.2, 350, 15, 'craft', 4, 108),
  ('rk_t1_10', 1, '아리아드네 X-7', 'Ariadne X-7', '헬리오스 다이내믹스', 'Helios Dynamics', 'common', 1.000, 1.000, 0.996, 8, 1.2, 310, 15, 'craft', 18, 109),
  ('rk_t1_11', 1, '오디세우스 Mk.II', 'Odysseus Mk.II', '헬리오스 다이내믹스', 'Helios Dynamics', 'common', 1.000, 1.000, 1.046, 7, 0.5, 320, 15, 'craft', 23, 110),
  ('rk_t1_12', 1, '페가수스 Odyssey', 'Pegasus Odyssey', '오리온 포지', 'Orion Forge', 'common', 1.000, 1.000, 1.003, 7, 0.5, 320, 15, 'craft', -22, 111),
  ('rk_t1_13', 1, '아폴로 Mk.I', 'Apollo Mk.I', '헬리오스 다이내믹스', 'Helios Dynamics', 'common', 1.006, 1.006, 1.063, 8, 0.7, 290, 15, 'craft', -35, 112),
  ('rk_t1_14', 1, '제미니 Zenith', 'Gemini Zenith', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.000, 1.000, 1.019, 7, 1.3, 330, 15, 'craft', -3, 113),
  ('rk_t1_15', 1, '머큐리 Zenith', 'Mercury Zenith', '타이코 인더스트리', 'Tycho Industries', 'rare', 1.016, 1.016, 0.977, 6, 1.4, 440, 20, 'craft', 16, 114),
  ('rk_t1_16', 1, '아틀라스 R-8', 'Atlas R-8', '케플러 중공업', 'Kepler Heavy Industries', 'rare', 1.017, 1.017, 1.019, 6, 0.6, 490, 25, 'craft', 29, 115),
  ('rk_t1_17', 1, '타이탄 Odyssey', 'Titan Odyssey', '타이코 인더스트리', 'Tycho Industries', 'rare', 1.015, 1.015, 1.068, 6, 1.4, 510, 25, 'craft', 15, 116),
  ('rk_t1_18', 1, '주노 Mk.II', 'Juno Mk.II', '케플러 중공업', 'Kepler Heavy Industries', 'rare', 1.013, 1.013, 1.052, 6, 0.5, 440, 20, 'craft', 30, 117),
  ('rk_t1_19', 1, '베스타 Prime', 'Vesta Prime', '노바웍스', 'Novaworks', 'rare', 1.015, 1.015, 1.089, 6, 0.7, 490, 25, 'craft', -15, 118),
  ('rk_t1_20', 1, '세레스 Prime', 'Ceres Prime', '오리온 포지', 'Orion Forge', 'rare', 1.013, 1.013, 1.022, 6, 1.3, 450, 20, 'craft', 2, 119),
  ('rk_t1_21', 1, '이카루스 R-2', 'Icarus R-2', '베가 랩스', 'Vega Labs', 'rare', 1.020, 1.020, 1.094, 6, 0.9, 460, 25, 'craft', 39, 120),
  ('rk_t1_22', 1, '아리아드네 X-9', 'Ariadne X-9', '노바웍스', 'Novaworks', 'rare', 1.013, 1.013, 1.057, 6, 1.2, 470, 25, 'craft', -2, 121),
  ('rk_t1_23', 1, '오디세우스 R-2', 'Odysseus R-2', '케플러 중공업', 'Kepler Heavy Industries', 'epic', 1.026, 1.026, 1.039, 5, 0.5, 720, 35, 'craft_event', 20, 122),
  ('rk_t1_24', 1, '페가수스 Mk.II', 'Pegasus Mk.II', '헬리오스 다이내믹스', 'Helios Dynamics', 'epic', 1.026, 1.026, 0.966, 5, 0.5, 660, 35, 'craft', 11, 123),
  ('rk_t2_01', 2, '이온윈드 S-1', 'Ionwind S-1', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.099, 1.149, 1.038, 8, 1.5, 490, 50, 'craft', 29, 200),
  ('rk_t2_02', 2, '솔라리스 R-8', 'Solaris R-8', '헬리오스 다이내믹스', 'Helios Dynamics', 'common', 1.084, 1.133, 0.978, 7, 1.4, 430, 45, 'craft', 8, 201),
  ('rk_t2_03', 2, '제피로스 S-1', 'Zephyrus S-1', '베가 랩스', 'Vega Labs', 'common', 1.092, 1.142, 0.968, 7, 1.6, 460, 45, 'craft', -28, 202),
  ('rk_t2_04', 2, '아우로라 Odyssey', 'Aurora Odyssey', '타이코 인더스트리', 'Tycho Industries', 'common', 1.084, 1.133, 0.951, 7, 1.6, 510, 50, 'craft', -10, 203),
  ('rk_t2_05', 2, '헬리오스 R-8', 'Helios R-8', '베가 랩스', 'Vega Labs', 'common', 1.099, 1.149, 1.009, 7, 2.1, 460, 45, 'craft', 13, 204),
  ('rk_t2_06', 2, '포톤 Mk.II', 'Photon Mk.II', '타이코 인더스트리', 'Tycho Industries', 'common', 1.094, 1.144, 1.026, 7, 1.8, 500, 50, 'craft', 24, 205),
  ('rk_t2_07', 2, '루멘 Mk.III', 'Lumen Mk.III', '베가 랩스', 'Vega Labs', 'common', 1.097, 1.147, 0.949, 8, 1.6, 430, 45, 'craft', -11, 206),
  ('rk_t2_08', 2, '에테르 Odyssey', 'Aether Odyssey', '헬리오스 다이내믹스', 'Helios Dynamics', 'common', 1.086, 1.135, 1.023, 7, 1.4, 530, 55, 'craft', 3, 207),
  ('rk_t2_09', 2, '볼타 R-8', 'Volta R-8', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.091, 1.141, 0.950, 7, 2.1, 520, 50, 'craft', -3, 208),
  ('rk_t2_10', 2, '플라스마 Odyssey', 'Plasma Odyssey', '루멘 에어로스페이스', 'Lumen Aerospace', 'common', 1.082, 1.131, 0.925, 8, 1.8, 510, 50, 'craft', 24, 209),
  ('rk_t2_11', 2, '신틸라 Mk.III', 'Scintilla Mk.III', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.098, 1.148, 0.973, 7, 1.7, 450, 45, 'craft', 4, 210),
  ('rk_t2_12', 2, '이온윈드 X-7', 'Ionwind X-7', '베가 랩스', 'Vega Labs', 'rare', 1.111, 1.161, 0.995, 6, 1.3, 740, 75, 'craft', -25, 211),
  ('rk_t2_13', 2, '솔라리스 Vanguard', 'Solaris Vanguard', '타이코 인더스트리', 'Tycho Industries', 'rare', 1.105, 1.155, 0.981, 6, 1.2, 640, 65, 'craft', -10, 212),
  ('rk_t2_14', 2, '제피로스 X-9', 'Zephyrus X-9', '아르테미스 조선', 'Artemis Shipyards', 'rare', 1.108, 1.158, 1.001, 6, 1.5, 740, 75, 'craft', 18, 213),
  ('rk_t2_15', 2, '아우로라 Vanguard', 'Aurora Vanguard', '루멘 에어로스페이스', 'Lumen Aerospace', 'rare', 1.108, 1.158, 1.045, 6, 1.9, 630, 65, 'craft', 15, 214),
  ('rk_t2_16', 2, '헬리오스 Zenith', 'Helios Zenith', '루멘 에어로스페이스', 'Lumen Aerospace', 'rare', 1.110, 1.160, 0.974, 6, 1.4, 640, 65, 'craft', 7, 215),
  ('rk_t2_17', 2, '포톤 Odyssey', 'Photon Odyssey', '오리온 포지', 'Orion Forge', 'rare', 1.110, 1.160, 1.063, 6, 1.8, 670, 65, 'craft', -37, 216),
  ('rk_t2_18', 2, '루멘 R-8', 'Lumen R-8', '타이코 인더스트리', 'Tycho Industries', 'rare', 1.108, 1.158, 1.040, 6, 1.9, 760, 75, 'craft', -26, 217),
  ('rk_t2_19', 2, '에테르 R-8', 'Aether R-8', '타이코 인더스트리', 'Tycho Industries', 'rare', 1.107, 1.157, 1.007, 6, 1.6, 740, 75, 'craft', 35, 218),
  ('rk_t2_20', 2, '볼타 Prime', 'Volta Prime', '루멘 에어로스페이스', 'Lumen Aerospace', 'epic', 1.113, 1.164, 1.011, 5, 0.5, 1120, 110, 'craft', -16, 219),
  ('rk_t2_21', 2, '플라스마 S-5', 'Plasma S-5', '루멘 에어로스페이스', 'Lumen Aerospace', 'epic', 1.116, 1.167, 0.984, 5, 0.7, 1100, 110, 'craft_event', 18, 220),
  ('rk_t2_22', 2, '신틸라 R-8', 'Scintilla R-8', '베가 랩스', 'Vega Labs', 'epic', 1.115, 1.166, 0.927, 5, 0.6, 1000, 100, 'craft', 17, 221),
  ('rk_t3_01', 3, '프로메테우스 X-7', 'Prometheus X-7', '오리온 포지', 'Orion Forge', 'common', 1.190, 1.300, 1.059, 7, 2.5, 1240, 150, 'craft', 30, 300),
  ('rk_t3_02', 3, '헤파이스토스 Pioneer', 'Hephaestus Pioneer', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.170, 1.278, 0.985, 7, 2.0, 1130, 135, 'craft', 25, 301),
  ('rk_t3_03', 3, '코어하트 Vanguard', 'Coreheart Vanguard', '베가 랩스', 'Vega Labs', 'common', 1.182, 1.291, 0.952, 8, 2.7, 1270, 150, 'craft', -25, 302),
  ('rk_t3_04', 3, '인페르노 Ultra', 'Inferno Ultra', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.188, 1.298, 1.013, 8, 2.7, 1160, 140, 'craft', -32, 303),
  ('rk_t3_05', 3, '피닉스 X-7', 'Phoenix X-7', '노바웍스', 'Novaworks', 'common', 1.172, 1.280, 0.979, 7, 2.4, 1260, 150, 'craft', -16, 304),
  ('rk_t3_06', 3, '솔 S-5', 'Sol S-5', '타이코 인더스트리', 'Tycho Industries', 'common', 1.188, 1.298, 0.983, 7, 2.6, 1290, 155, 'craft', 35, 305),
  ('rk_t3_07', 3, '이그니스 R-8', 'Ignis R-8', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.184, 1.293, 1.043, 8, 2.8, 1220, 145, 'craft', 7, 306),
  ('rk_t3_08', 3, '불칸 Mk.III', 'Vulcan Mk.III', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.183, 1.292, 0.980, 8, 2.5, 1230, 145, 'craft', 7, 307),
  ('rk_t3_09', 3, '아그니 S-1', 'Agni S-1', '오리온 포지', 'Orion Forge', 'rare', 1.197, 1.308, 0.987, 7, 2.1, 1560, 190, 'craft', -4, 308),
  ('rk_t3_10', 3, '라디언스 Mk.I', 'Radiance Mk.I', '베가 랩스', 'Vega Labs', 'rare', 1.202, 1.313, 0.985, 6, 2.5, 1700, 205, 'craft', -6, 309),
  ('rk_t3_11', 3, '프로메테우스 R-2', 'Prometheus R-2', '루멘 에어로스페이스', 'Lumen Aerospace', 'rare', 1.195, 1.305, 0.961, 6, 1.7, 1680, 200, 'craft', -14, 310),
  ('rk_t3_12', 3, '헤파이스토스 Odyssey', 'Hephaestus Odyssey', '노바웍스', 'Novaworks', 'rare', 1.199, 1.310, 1.024, 6, 2.7, 1770, 210, 'craft', 14, 311),
  ('rk_t3_13', 3, '코어하트 Mk.III', 'Coreheart Mk.III', '케플러 중공업', 'Kepler Heavy Industries', 'rare', 1.196, 1.307, 0.962, 7, 2.2, 1840, 220, 'craft', 28, 312),
  ('rk_t3_14', 3, '인페르노 Mk.I', 'Inferno Mk.I', '루멘 에어로스페이스', 'Lumen Aerospace', 'rare', 1.201, 1.312, 1.046, 6, 2.9, 1730, 210, 'craft', -4, 313),
  ('rk_t3_15', 3, '피닉스 X-9', 'Phoenix X-9', '베가 랩스', 'Vega Labs', 'rare', 1.193, 1.303, 1.031, 6, 2.8, 1800, 215, 'craft', 17, 314),
  ('rk_t3_16', 3, '솔 X-3', 'Sol X-3', '노바웍스', 'Novaworks', 'rare', 1.195, 1.305, 1.010, 6, 2.4, 1770, 215, 'craft', 5, 315),
  ('rk_t3_17', 3, '이그니스 Ultra', 'Ignis Ultra', '케플러 중공업', 'Kepler Heavy Industries', 'epic', 1.207, 1.319, 0.973, 5, 2.3, 2670, 320, 'craft_event', -5, 316),
  ('rk_t3_18', 3, '불칸 X-3', 'Vulcan X-3', '노바웍스', 'Novaworks', 'epic', 1.208, 1.320, 0.964, 5, 2.1, 2470, 295, 'craft', -27, 317),
  ('rk_t3_19', 3, '아그니 S-5', 'Agni S-5', '노바웍스', 'Novaworks', 'epic', 1.208, 1.320, 1.012, 5, 1.5, 2780, 335, 'craft_event', 19, 318),
  ('rk_t3_20', 3, '라디언스 S-5', 'Radiance S-5', '노바웍스', 'Novaworks', 'legendary', 1.217, 1.329, 1.053, 4, 1.6, 4380, 525, 'event', 33, 319),
  ('rk_t4_01', 4, '토카막 R-2', 'Tokamak R-2', '아르테미스 조선', 'Artemis Shipyards', 'common', 1.273, 1.480, 0.986, 7, 3.0, 2900, 330, 'craft', 29, 400),
  ('rk_t4_02', 4, '스텔라레이터 Odyssey', 'Stellarator Odyssey', '노바웍스', 'Novaworks', 'common', 1.273, 1.480, 0.982, 7, 2.5, 3020, 345, 'craft', 32, 401),
  ('rk_t4_03', 4, '코로나 X-3', 'Corona X-3', '케플러 중공업', 'Kepler Heavy Industries', 'common', 1.275, 1.483, 0.987, 8, 3.3, 2690, 310, 'craft', 17, 402),
  ('rk_t4_04', 4, '퓨전하트 Mk.III', 'Fusionheart Mk.III', '노바웍스', 'Novaworks', 'common', 1.274, 1.481, 0.944, 7, 2.8, 2720, 310, 'craft', -23, 403),
  ('rk_t4_05', 4, '아스트라 S-1', 'Astra S-1', '루멘 에어로스페이스', 'Lumen Aerospace', 'common', 1.281, 1.490, 0.983, 7, 2.4, 2680, 305, 'craft', -16, 404),
  ('rk_t4_06', 4, '노바 Pioneer', 'Nova Pioneer', '오리온 포지', 'Orion Forge', 'rare', 1.301, 1.513, 1.017, 7, 2.6, 3890, 445, 'craft', 12, 405),
  ('rk_t4_07', 4, '쿼사 X-7', 'Quasar X-7', '헬리오스 다이내믹스', 'Helios Dynamics', 'rare', 1.299, 1.510, 0.965, 6, 2.6, 4080, 465, 'craft', -12, 406),
  ('rk_t4_08', 4, '펄사 X-3', 'Pulsar X-3', '오리온 포지', 'Orion Forge', 'rare', 1.293, 1.503, 1.057, 6, 3.4, 4020, 460, 'craft', -18, 407),
  ('rk_t4_09', 4, '마그네타 Vanguard', 'Magnetar Vanguard', '헬리오스 다이내믹스', 'Helios Dynamics', 'rare', 1.298, 1.509, 1.056, 6, 2.6, 4030, 460, 'craft', 30, 408),
  ('rk_t4_10', 4, '토카막 Pioneer', 'Tokamak Pioneer', '노바웍스', 'Novaworks', 'rare', 1.299, 1.510, 1.049, 6, 2.8, 3700, 425, 'craft', -31, 409),
  ('rk_t4_11', 4, '스텔라레이터 S-1', 'Stellarator S-1', '아르테미스 조선', 'Artemis Shipyards', 'rare', 1.294, 1.505, 0.963, 6, 2.9, 4190, 480, 'craft', -31, 410),
  ('rk_t4_12', 4, '코로나 Mk.III', 'Corona Mk.III', '오리온 포지', 'Orion Forge', 'epic', 1.306, 1.519, 1.023, 5, 2.8, 6630, 755, 'craft', 1, 411),
  ('rk_t4_13', 4, '퓨전하트 Mk.II', 'Fusionheart Mk.II', '베가 랩스', 'Vega Labs', 'epic', 1.309, 1.522, 1.027, 6, 2.0, 6360, 725, 'craft_event', -18, 412),
  ('rk_t4_14', 4, '아스트라 Mk.III', 'Astra Mk.III', '베가 랩스', 'Vega Labs', 'epic', 1.309, 1.522, 1.016, 5, 2.9, 6400, 730, 'craft', -4, 413),
  ('rk_t4_15', 4, '노바 R-8', 'Nova R-8', '타이코 인더스트리', 'Tycho Industries', 'epic', 1.305, 1.517, 0.953, 5, 2.0, 6150, 705, 'craft_event', 35, 414),
  ('rk_t4_16', 4, '쿼사 Odyssey', 'Quasar Odyssey', '아르테미스 조선', 'Artemis Shipyards', 'legendary', 1.320, 1.535, 0.967, 4, 2.0, 11260, 1285, 'event', -15, 415),
  ('rk_t5_01', 5, '안티매터 X-9', 'Antimatter X-9', '베가 랩스', 'Vega Labs', 'common', 1.399, 1.749, 1.007, 7, 3.5, 6850, 770, 'craft', 26, 500),
  ('rk_t5_02', 5, '포지트론 X-9', 'Positron X-9', '오리온 포지', 'Orion Forge', 'common', 1.386, 1.732, 0.990, 7, 3.3, 6670, 750, 'craft', -9, 501),
  ('rk_t5_03', 5, '니힐 Ultra', 'Nihil Ultra', '아르테미스 조선', 'Artemis Shipyards', 'rare', 1.409, 1.761, 0.988, 6, 4.1, 8940, 1005, 'craft', -9, 502),
  ('rk_t5_04', 5, '보이드 Ultra', 'Void Ultra', '아르테미스 조선', 'Artemis Shipyards', 'rare', 1.401, 1.751, 1.024, 6, 4.3, 9930, 1115, 'craft', 2, 503),
  ('rk_t5_05', 5, '이벤트호라이즌 Ultra', 'Event Horizon Ultra', '케플러 중공업', 'Kepler Heavy Industries', 'rare', 1.407, 1.759, 1.037, 7, 3.6, 9610, 1080, 'craft', 33, 504),
  ('rk_t5_06', 5, '싱귤래리티 X-9', 'Singularity X-9', '헬리오스 다이내믹스', 'Helios Dynamics', 'rare', 1.405, 1.756, 1.008, 6, 3.3, 8780, 990, 'craft', 33, 505),
  ('rk_t5_07', 5, '다크스타 Zenith', 'Darkstar Zenith', '루멘 에어로스페이스', 'Lumen Aerospace', 'rare', 1.403, 1.754, 0.948, 7, 3.7, 8680, 975, 'craft', -15, 506),
  ('rk_t5_08', 5, '안티매터 Zenith', 'Antimatter Zenith', '헬리오스 다이내믹스', 'Helios Dynamics', 'epic', 1.417, 1.771, 0.989, 5, 3.7, 13030, 1465, 'craft', 20, 507),
  ('rk_t5_09', 5, '포지트론 Mk.III', 'Positron Mk.III', '헬리오스 다이내믹스', 'Helios Dynamics', 'epic', 1.417, 1.771, 0.929, 5, 3.4, 13580, 1525, 'craft_event', -35, 508),
  ('rk_t5_10', 5, '니힐 Mk.III', 'Nihil Mk.III', '아르테미스 조선', 'Artemis Shipyards', 'epic', 1.412, 1.765, 1.010, 5, 3.7, 15820, 1780, 'craft', -2, 509),
  ('rk_t5_11', 5, '보이드 Zenith', 'Void Zenith', '타이코 인더스트리', 'Tycho Industries', 'legendary', 1.429, 1.786, 1.055, 5, 3.2, 25440, 2860, 'event', -6, 510),
  ('rk_t5_12', 5, '이벤트호라이즌 Zenith', 'Event Horizon Zenith', '타이코 인더스트리', 'Tycho Industries', 'legendary', 1.426, 1.783, 1.056, 5, 3.0, 25640, 2885, 'event', -7, 511),
  ('rk_t6_01', 6, '워프 Mk.II', 'Warp Mk.II', '헬리오스 다이내믹스', 'Helios Dynamics', 'rare', 1.492, 2.012, 0.931, 6, 4.3, 20640, 2295, 'craft', 1, 600),
  ('rk_t6_02', 6, '알쿠비에레 Prime', 'Alcubierre Prime', '케플러 중공업', 'Kepler Heavy Industries', 'rare', 1.502, 2.026, 0.927, 7, 4.4, 19480, 2165, 'craft', 13, 601),
  ('rk_t6_03', 6, '루미날 Mk.III', 'Luminal Mk.III', '베가 랩스', 'Vega Labs', 'epic', 1.508, 2.034, 0.963, 6, 3.5, 34440, 3825, 'craft_event', 3, 602),
  ('rk_t6_04', 6, '타키온 Prime', 'Tachyon Prime', '노바웍스', 'Novaworks', 'epic', 1.503, 2.027, 0.899, 5, 4.4, 33560, 3730, 'craft', -23, 603),
  ('rk_t6_05', 6, '퍼스트라이트 S-1', 'First Light S-1', '베가 랩스', 'Vega Labs', 'legendary', 1.518, 2.047, 0.894, 4, 4.3, 57750, 6415, 'event', 24, 604),
  ('rk_t6_06', 6, '인피니티 Vanguard', 'Infinity Vanguard', '헬리오스 다이내믹스', 'Helios Dynamics', 'legendary', 1.519, 2.049, 0.962, 4, 4.1, 58830, 6535, 'event', -20, 605)
ON CONFLICT (id) DO UPDATE SET tier = EXCLUDED.tier, name_ko = EXCLUDED.name_ko,
  name_en = EXCLUDED.name_en, maker_ko = EXCLUDED.maker_ko, maker_en = EXCLUDED.maker_en,
  rarity = EXCLUDED.rarity, race_speed_factor = EXCLUDED.race_speed_factor,
  nominal_factor = EXCLUDED.nominal_factor, propellant_factor = EXCLUDED.propellant_factor,
  durability_wear = EXCLUDED.durability_wear, cooldown_hours = EXCLUDED.cooldown_hours,
  craft_credits = EXCLUDED.craft_credits, craft_shards = EXCLUDED.craft_shards,
  obtain = EXCLUDED.obtain, hue_rotate = EXCLUDED.hue_rotate, sort = EXCLUDED.sort;

-- 아이템 100종 (기존 6종 포함, pipeline/gen_catalog.py 생성)
INSERT INTO item_defs (id, kind, name_ko, name_en, tier, category,
  effect_ko, effect_en, obtain, sort) VALUES
  ('it_lens_01', 'part', '관측용 렌즈', 'Survey Lens', 'common', 'lens', '신호 포착 범위 +6%', 'Signal capture range +6%', 'event', 1),
  ('it_lens_02', 'part', '관측용 대물렌즈', 'Survey Objective Lens', 'common', 'lens', '신호 포착 범위 +7%', 'Signal capture range +7%', 'craft', 2),
  ('it_lens_03', 'part', '관측용 색지움 렌즈', 'Survey Apochromat', 'common', 'lens', '신호 포착 범위 +5%', 'Signal capture range +5%', 'discovery', 3),
  ('it_lens_04', 'part', '표준 반사경', 'Standard Primary Mirror', 'common', 'lens', '신호 포착 범위 +7%', 'Signal capture range +7%', 'discovery', 4),
  ('it_lens_05', 'part', '표준 보정판', 'Standard Corrector Plate', 'common', 'lens', '신호 포착 범위 +5%', 'Signal capture range +5%', 'craft', 5),
  ('it_lens_06', 'part', '정밀 렌즈', 'Precision Lens', 'rare', 'lens', '신호 포착 범위 +10%', 'Signal capture range +10%', 'event', 6),
  ('it_lens_07', 'part', '정밀 대물렌즈', 'Precision Objective Lens', 'rare', 'lens', '신호 포착 범위 +11%', 'Signal capture range +11%', 'market', 7),
  ('it_lens_08', 'part', '우주 색지움 렌즈', 'Deep-Space Apochromat', 'rare', 'lens', '신호 포착 범위 +9%', 'Signal capture range +9%', 'discovery', 8),
  ('it_lens_09', 'part', '간섭계 반사경', 'Interferometric Primary Mirror', 'epic', 'lens', '신호 포착 범위 +16%', 'Signal capture range +16%', 'craft', 9),
  ('it_lens_10', 'part', '원초 보정판', 'Primordial Corrector Plate', 'legendary', 'lens', '신호 포착 범위 +23%', 'Signal capture range +23%', 'event', 10),
  ('it_sensor_01', 'part', '표준 CCD 센서', 'Standard CCD Sensor', 'common', 'sensor', '희미한 신호 감지 확률 +5%', 'Faint-signal detection +5%', 'mission', 11),
  ('it_sensor_02', 'part', '탐사용 적외선 센서', 'Expedition Infrared Sensor', 'common', 'sensor', '희미한 신호 감지 확률 +6%', 'Faint-signal detection +6%', 'market', 12),
  ('it_sensor_03', 'part', '관측용 광자 계수기', 'Survey Photon Counter', 'common', 'sensor', '희미한 신호 감지 확률 +6%', 'Faint-signal detection +6%', 'event', 13),
  ('it_sensor_04', 'part', '탐사용 분광 센서', 'Expedition Spectro Sensor', 'common', 'sensor', '희미한 신호 감지 확률 +5%', 'Faint-signal detection +5%', 'craft', 14),
  ('it_sensor_05', 'part', '표준 열화상 센서', 'Standard Thermal Sensor', 'common', 'sensor', '희미한 신호 감지 확률 +6%', 'Faint-signal detection +6%', 'event', 15),
  ('it_sensor_06', 'part', '우주 CCD 센서', 'Deep-Space CCD Sensor', 'rare', 'sensor', '희미한 신호 감지 확률 +9%', 'Faint-signal detection +9%', 'event', 16),
  ('it_sensor_07', 'part', '고감도 적외선 센서', 'High-Sensitivity Infrared Sensor', 'rare', 'sensor', '희미한 신호 감지 확률 +11%', 'Faint-signal detection +11%', 'craft', 17),
  ('it_sensor_08', 'part', '우주 광자 계수기', 'Deep-Space Photon Counter', 'rare', 'sensor', '희미한 신호 감지 확률 +9%', 'Faint-signal detection +9%', 'craft', 18),
  ('it_sensor_09', 'part', '적응광학 분광 센서', 'Adaptive-Optics Spectro Sensor', 'epic', 'sensor', '희미한 신호 감지 확률 +14%', 'Faint-signal detection +14%', 'market', 19),
  ('it_sensor_10', 'part', '노바 열화상 센서', 'Nova Thermal Sensor', 'legendary', 'sensor', '희미한 신호 감지 확률 +25%', 'Faint-signal detection +25%', 'event', 20),
  ('it_filter_01', 'part', '관측용 협대역 필터', 'Survey Narrowband Filter', 'common', 'filter', '노이즈 신호 구분 정확도 +4%', 'Noise discrimination +4%', 'event', 21),
  ('it_filter_02', 'part', '관측용 Hα 필터', 'Survey H-alpha Filter', 'common', 'filter', '노이즈 신호 구분 정확도 +6%', 'Noise discrimination +6%', 'mission', 22),
  ('it_filter_03', 'part', '표준 자외선 필터', 'Standard UV Filter', 'common', 'filter', '노이즈 신호 구분 정확도 +6%', 'Noise discrimination +6%', 'mission', 23),
  ('it_filter_04', 'part', '관측용 편광 필터', 'Survey Polarizing Filter', 'common', 'filter', '노이즈 신호 구분 정확도 +6%', 'Noise discrimination +6%', 'craft', 24),
  ('it_filter_05', 'part', '정밀 협대역 필터', 'Precision Narrowband Filter', 'rare', 'filter', '노이즈 신호 구분 정확도 +10%', 'Noise discrimination +10%', 'mission', 25),
  ('it_filter_06', 'part', '고감도 Hα 필터', 'High-Sensitivity H-alpha Filter', 'rare', 'filter', '노이즈 신호 구분 정확도 +7%', 'Noise discrimination +7%', 'market', 26),
  ('it_filter_07', 'part', '적응광학 자외선 필터', 'Adaptive-Optics UV Filter', 'epic', 'filter', '노이즈 신호 구분 정확도 +17%', 'Noise discrimination +17%', 'event', 27),
  ('it_filter_08', 'part', '퍼스트라이트 편광 필터', 'First-Light Polarizing Filter', 'legendary', 'filter', '노이즈 신호 구분 정확도 +24%', 'Noise discrimination +24%', 'event', 28),
  ('it_mount_01', 'part', '표준 적도의 마운트', 'Standard Equatorial Mount', 'common', 'mount', '조준 안정성 +7%', 'Aiming stability +7%', 'event', 29),
  ('it_mount_02', 'part', '관측용 경위대 마운트', 'Survey Alt-Az Mount', 'common', 'mount', '조준 안정성 +5%', 'Aiming stability +5%', 'discovery', 30),
  ('it_mount_03', 'part', '표준 추적 마운트', 'Standard Tracking Mount', 'common', 'mount', '조준 안정성 +6%', 'Aiming stability +6%', 'market', 31),
  ('it_mount_04', 'part', '탐사용 자이로 마운트', 'Expedition Gyro Mount', 'common', 'mount', '조준 안정성 +4%', 'Aiming stability +4%', 'discovery', 32),
  ('it_mount_05', 'part', '우주 적도의 마운트', 'Deep-Space Equatorial Mount', 'rare', 'mount', '조준 안정성 +7%', 'Aiming stability +7%', 'discovery', 33),
  ('it_mount_06', 'part', '고감도 경위대 마운트', 'High-Sensitivity Alt-Az Mount', 'rare', 'mount', '조준 안정성 +9%', 'Aiming stability +9%', 'craft', 34),
  ('it_mount_07', 'part', '고감도 추적 마운트', 'High-Sensitivity Tracking Mount', 'rare', 'mount', '조준 안정성 +7%', 'Aiming stability +7%', 'event', 35),
  ('it_mount_08', 'part', '간섭계 자이로 마운트', 'Interferometric Gyro Mount', 'epic', 'mount', '조준 안정성 +16%', 'Aiming stability +16%', 'craft', 36),
  ('it_analyzer_01', 'part', '관측용 신호 분석기', 'Survey Signal Analyzer', 'common', 'analyzer', '신호 분석 속도 +3%', 'Signal analysis speed +3%', 'market', 37),
  ('it_analyzer_02', 'part', '탐사용 스펙트럼 분석기', 'Expedition Spectrum Analyzer', 'common', 'analyzer', '신호 분석 속도 +7%', 'Signal analysis speed +7%', 'craft', 38),
  ('it_analyzer_03', 'part', '표준 궤도 분석기', 'Standard Orbit Analyzer', 'common', 'analyzer', '신호 분석 속도 +5%', 'Signal analysis speed +5%', 'market', 39),
  ('it_analyzer_04', 'part', '표준 노이즈 제거기', 'Standard Noise Canceller', 'common', 'analyzer', '신호 분석 속도 +7%', 'Signal analysis speed +7%', 'mission', 40),
  ('it_analyzer_05', 'part', '우주 신호 분석기', 'Deep-Space Signal Analyzer', 'rare', 'analyzer', '신호 분석 속도 +10%', 'Signal analysis speed +10%', 'discovery', 41),
  ('it_analyzer_06', 'part', '우주 스펙트럼 분석기', 'Deep-Space Spectrum Analyzer', 'rare', 'analyzer', '신호 분석 속도 +8%', 'Signal analysis speed +8%', 'craft', 42),
  ('it_analyzer_07', 'part', '극저온 궤도 분석기', 'Cryogenic Orbit Analyzer', 'epic', 'analyzer', '신호 분석 속도 +14%', 'Signal analysis speed +14%', 'mission', 43),
  ('it_analyzer_08', 'part', '원초 노이즈 제거기', 'Primordial Noise Canceller', 'legendary', 'analyzer', '신호 분석 속도 +26%', 'Signal analysis speed +26%', 'event', 44),
  ('it_antenna_01', 'part', '관측용 전파 안테나', 'Survey Radio Antenna', 'common', 'antenna', '원거리 신호 수신 강도 +3%', 'Long-range reception +3%', 'mission', 45),
  ('it_antenna_02', 'part', '표준 위상 배열 안테나', 'Standard Phased Array', 'common', 'antenna', '원거리 신호 수신 강도 +7%', 'Long-range reception +7%', 'discovery', 46),
  ('it_antenna_03', 'part', '관측용 우주 안테나', 'Survey Deep-Space Antenna', 'common', 'antenna', '원거리 신호 수신 강도 +3%', 'Long-range reception +3%', 'event', 47),
  ('it_antenna_04', 'part', '관측용 메이저 안테나', 'Survey Maser Antenna', 'common', 'antenna', '원거리 신호 수신 강도 +4%', 'Long-range reception +4%', 'discovery', 48),
  ('it_antenna_05', 'part', '고감도 전파 안테나', 'High-Sensitivity Radio Antenna', 'rare', 'antenna', '원거리 신호 수신 강도 +7%', 'Long-range reception +7%', 'mission', 49),
  ('it_antenna_06', 'part', '정밀 위상 배열 안테나', 'Precision Phased Array', 'rare', 'antenna', '원거리 신호 수신 강도 +11%', 'Long-range reception +11%', 'craft', 50),
  ('it_antenna_07', 'part', '적응광학 우주 안테나', 'Adaptive-Optics Deep-Space Antenna', 'epic', 'antenna', '원거리 신호 수신 강도 +16%', 'Long-range reception +16%', 'event', 51),
  ('it_antenna_08', 'part', '극저온 메이저 안테나', 'Cryogenic Maser Antenna', 'epic', 'antenna', '원거리 신호 수신 강도 +13%', 'Long-range reception +13%', 'event', 52),
  ('it_material_01', 'material', '표준 티타늄 합금', 'Standard Titanium Alloy', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'mission', 53),
  ('it_material_02', 'material', '탐사용 탄소 복합재', 'Expedition Carbon Composite', 'common', 'material', '제작 재료 · 등급 가치 3', 'Crafting material · grade value 3', 'event', 54),
  ('it_material_03', 'material', '관측용 초전도 코일', 'Survey Superconducting Coil', 'common', 'material', '제작 재료 · 등급 가치 4', 'Crafting material · grade value 4', 'market', 55),
  ('it_material_04', 'material', '관측용 희토류 자석', 'Survey Rare-Earth Magnet', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'craft', 56),
  ('it_material_05', 'material', '표준 에어로겔 패널', 'Standard Aerogel Panel', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'market', 57),
  ('it_material_06', 'material', '관측용 반물질 캡슐', 'Survey Antimatter Capsule', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'craft', 58),
  ('it_material_07', 'material', '관측용 헬륨-3 캐니스터', 'Survey Helium-3 Canister', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'craft', 59),
  ('it_material_08', 'material', '관측용 중수소 탱크', 'Survey Deuterium Tank', 'common', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'event', 60),
  ('it_material_09', 'material', '우주 티타늄 합금', 'Deep-Space Titanium Alloy', 'rare', 'material', '제작 재료 · 등급 가치 9', 'Crafting material · grade value 9', 'event', 61),
  ('it_material_10', 'material', '고감도 탄소 복합재', 'High-Sensitivity Carbon Composite', 'rare', 'material', '제작 재료 · 등급 가치 10', 'Crafting material · grade value 10', 'event', 62),
  ('it_material_11', 'material', '정밀 초전도 코일', 'Precision Superconducting Coil', 'rare', 'material', '제작 재료 · 등급 가치 9', 'Crafting material · grade value 9', 'market', 63),
  ('it_material_12', 'material', '고감도 희토류 자석', 'High-Sensitivity Rare-Earth Magnet', 'rare', 'material', '제작 재료 · 등급 가치 8', 'Crafting material · grade value 8', 'event', 64),
  ('it_material_13', 'material', '정밀 에어로겔 패널', 'Precision Aerogel Panel', 'rare', 'material', '제작 재료 · 등급 가치 7', 'Crafting material · grade value 7', 'discovery', 65),
  ('it_material_14', 'material', '간섭계 반물질 캡슐', 'Interferometric Antimatter Capsule', 'epic', 'material', '제작 재료 · 등급 가치 16', 'Crafting material · grade value 16', 'discovery', 66),
  ('it_material_15', 'material', '적응광학 헬륨-3 캐니스터', 'Adaptive-Optics Helium-3 Canister', 'epic', 'material', '제작 재료 · 등급 가치 14', 'Crafting material · grade value 14', 'mission', 67),
  ('it_material_16', 'material', '노바 중수소 탱크', 'Nova Deuterium Tank', 'legendary', 'material', '제작 재료 · 등급 가치 23', 'Crafting material · grade value 23', 'event', 68),
  ('it_consumable_01', 'consumable', '표준 추진제 팩', 'Standard Propellant Pack', 'common', 'consumable', '사용 시 추진제/내구도 회복 +40', 'Restores propellant/durability +40 on use', 'event', 69),
  ('it_consumable_02', 'consumable', '표준 수리 키트', 'Standard Repair Kit', 'common', 'consumable', '사용 시 추진제/내구도 회복 +40', 'Restores propellant/durability +40 on use', 'mission', 70),
  ('it_consumable_03', 'consumable', '표준 냉각수 카트리지', 'Standard Coolant Cartridge', 'common', 'consumable', '사용 시 추진제/내구도 회복 +50', 'Restores propellant/durability +50 on use', 'event', 71),
  ('it_consumable_04', 'consumable', '관측용 비상 배터리', 'Survey Emergency Battery', 'common', 'consumable', '사용 시 추진제/내구도 회복 +50', 'Restores propellant/durability +50 on use', 'craft', 72),
  ('it_consumable_05', 'consumable', '관측용 산소 카트리지', 'Survey Oxygen Cartridge', 'common', 'consumable', '사용 시 추진제/내구도 회복 +60', 'Restores propellant/durability +60 on use', 'discovery', 73),
  ('it_consumable_06', 'consumable', '표준 윤활유 팩', 'Standard Lubricant Pack', 'common', 'consumable', '사용 시 추진제/내구도 회복 +70', 'Restores propellant/durability +70 on use', 'event', 74),
  ('it_consumable_07', 'consumable', '관측용 추진제 팩', 'Survey Propellant Pack', 'common', 'consumable', '사용 시 추진제/내구도 회복 +70', 'Restores propellant/durability +70 on use', 'discovery', 75),
  ('it_consumable_08', 'consumable', '고감도 수리 키트', 'High-Sensitivity Repair Kit', 'rare', 'consumable', '사용 시 추진제/내구도 회복 +90', 'Restores propellant/durability +90 on use', 'mission', 76),
  ('it_consumable_09', 'consumable', '정밀 냉각수 카트리지', 'Precision Coolant Cartridge', 'rare', 'consumable', '사용 시 추진제/내구도 회복 +70', 'Restores propellant/durability +70 on use', 'market', 77),
  ('it_consumable_10', 'consumable', '우주 비상 배터리', 'Deep-Space Emergency Battery', 'rare', 'consumable', '사용 시 추진제/내구도 회복 +70', 'Restores propellant/durability +70 on use', 'market', 78),
  ('it_consumable_11', 'consumable', '적응광학 산소 카트리지', 'Adaptive-Optics Oxygen Cartridge', 'epic', 'consumable', '사용 시 추진제/내구도 회복 +170', 'Restores propellant/durability +170 on use', 'discovery', 79),
  ('it_consumable_12', 'consumable', '간섭계 윤활유 팩', 'Interferometric Lubricant Pack', 'epic', 'consumable', '사용 시 추진제/내구도 회복 +170', 'Restores propellant/durability +170 on use', 'craft', 80),
  ('blueprint_drive', 'blueprint', '추진 설계도', 'Drive Blueprint', 'epic', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'craft', 81),
  ('it_blueprint_01', 'blueprint', '표준 추진 설계도', 'Standard Drive Blueprint', 'common', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'market', 82),
  ('it_blueprint_02', 'blueprint', '표준 렌즈 설계도', 'Standard Lens Blueprint', 'common', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'market', 83),
  ('it_blueprint_03', 'blueprint', '정밀 센서 설계도', 'Precision Sensor Blueprint', 'rare', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'market', 84),
  ('it_blueprint_04', 'blueprint', '우주 안테나 설계도', 'Deep-Space Antenna Blueprint', 'rare', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'market', 85),
  ('it_blueprint_05', 'blueprint', '정밀 추진 설계도', 'Precision Drive Blueprint', 'rare', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'craft', 86),
  ('it_blueprint_06', 'blueprint', '극저온 렌즈 설계도', 'Cryogenic Lens Blueprint', 'epic', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'discovery', 87),
  ('it_blueprint_07', 'blueprint', '노바 센서 설계도', 'Nova Sensor Blueprint', 'legendary', 'blueprint', '상위 장비 제작 조건 해금', 'Unlocks advanced equipment crafting', 'event', 88),
  ('arrival_stamp', 'collectible', '항행 스탬프', 'Voyage Stamp', 'common', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'market', 89),
  ('priority_offer', 'collectible', '우선 매수 제안권', 'Priority Offer', 'rare', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'event', 90),
  ('nova_core', 'collectible', '노바 코어', 'Nova Core', 'legendary', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'event', 91),
  ('it_collectible_01', 'collectible', '탐사용 관측 스탬프', 'Expedition Observation Stamp', 'common', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'mission', 92),
  ('it_collectible_02', 'collectible', '표준 탐사 메달', 'Standard Expedition Medal', 'common', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'mission', 93),
  ('it_collectible_03', 'collectible', '정밀 성도 조각', 'Precision Star Chart Fragment', 'rare', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'market', 94),
  ('it_collectible_04', 'collectible', '우주 혜성 꼬리 표본', 'Deep-Space Comet Tail Sample', 'rare', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'discovery', 95),
  ('it_collectible_05', 'collectible', '적응광학 관측 스탬프', 'Adaptive-Optics Observation Stamp', 'epic', 'collectible', '탐사 기록 수집품', 'Expedition collectible', 'event', 96),
  ('part_box', 'box', '부품 상자', 'Part Box', 'common', 'box', '개봉 시 일반 등급 부품 확정', 'Guarantees a common part on open', 'mission', 97),
  ('part_box_rare', 'box', '희귀 부품 상자', 'Rare Part Box', 'rare', 'box', '개봉 시 희귀 등급 부품 확정', 'Guarantees a rare part on open', 'discovery', 98),
  ('it_box_epic', 'box', '에픽 부품 상자', 'Epic Part Box', 'epic', 'box', '개봉 시 에픽 등급 부품 확정', 'Guarantees an epic part on open', 'craft', 99),
  ('it_box_legendary', 'box', '전설 부품 상자', 'Legendary Part Box', 'legendary', 'box', '개봉 시 전설 등급 부품 확정', 'Guarantees a legendary part on open', 'event', 100)
ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, name_ko = EXCLUDED.name_ko,
  name_en = EXCLUDED.name_en, tier = EXCLUDED.tier, category = EXCLUDED.category,
  effect_ko = EXCLUDED.effect_ko, effect_en = EXCLUDED.effect_en,
  obtain = EXCLUDED.obtain, sort = EXCLUDED.sort;
-- END GENERATED CATALOG

-- ───────────────────────── 무한 탐사: 이론상 천체 ─────────────────────────
-- 실제 카탈로그(NASA 6,488개)는 origin='observed'. 그 너머 우주는 시드 기반
-- 절차 생성 이론 천체(origin='theoretical')를 스캔 시점에 실체화해 무한히 공급한다.
-- 발견/소유/거래/연대기는 실측과 동일하게 동작하고, UI에서 이론 천체로 구분 표시한다.
ALTER TABLE celestial_bodies ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'observed';
ALTER TABLE celestial_bodies ADD COLUMN IF NOT EXISTS gen_seed text;
ALTER TABLE celestial_bodies ADD COLUMN IF NOT EXISTS gen_version integer;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'celestial_bodies_origin_check') THEN
    ALTER TABLE celestial_bodies ADD CONSTRAINT celestial_bodies_origin_check
      CHECK (origin IN ('observed','theoretical'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS celestial_bodies_origin_sector_idx
  ON celestial_bodies (origin, sector_id, status);
-- 미발견 이론 천체 정리(30일)용 부분 인덱스
CREATE INDEX IF NOT EXISTS celestial_bodies_theoretical_created_idx
  ON celestial_bodies (created_at) WHERE origin = 'theoretical';

-- 텔레포트 코어 (101번째 아이템, 장기 목표급 고가 소모품)
INSERT INTO item_defs (id, kind, name_ko, name_en, tier, category, effect_ko, effect_en, obtain, sort)
VALUES ('teleport_core','consumable','텔레포트 코어','Teleport Core','legendary','consumable',
        '항행 중 사용 시 즉시 도착한다. 사용 시점 기준으로 선착이 판정된다. 크레딧 30,000 + 데이터 조각 1,500.',
        'Instantly arrive while in transit. First-arrival is judged at the moment of use. 30,000 credits + 1,500 data shards.',
        'craft', 1000)
ON CONFLICT (id) DO UPDATE SET name_ko=EXCLUDED.name_ko, name_en=EXCLUDED.name_en,
  tier=EXCLUDED.tier, category=EXCLUDED.category, effect_ko=EXCLUDED.effect_ko,
  effect_en=EXCLUDED.effect_en, obtain=EXCLUDED.obtain, sort=EXCLUDED.sort;

-- 망원경 장비: 장착 망원경이 관측 섹터/신호 수/등급 분포/줌/단서 정밀도를 결정한다
CREATE TABLE IF NOT EXISTS telescope_defs (
  id            text PRIMARY KEY,
  tier          integer NOT NULL CHECK (tier BETWEEN 1 AND 6),
  name_ko       text NOT NULL,
  name_en       text NOT NULL,
  maker_ko      text NOT NULL,
  maker_en      text NOT NULL,
  max_sector    integer NOT NULL,
  signal_bonus  integer NOT NULL DEFAULT 0,
  grade_bias    numeric NOT NULL DEFAULT 1,
  zoom_max      numeric NOT NULL DEFAULT 2,
  clue_level    integer NOT NULL DEFAULT 1 CHECK (clue_level BETWEEN 1 AND 3),
  craft_credits bigint NOT NULL DEFAULT 0,
  craft_shards  bigint NOT NULL DEFAULT 0,
  sort          integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_telescopes (
  user_id      uuid NOT NULL REFERENCES profiles(id),
  telescope_id text NOT NULL REFERENCES telescope_defs(id),
  equipped     boolean NOT NULL DEFAULT false,
  obtained_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, telescope_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS user_telescopes_one_equipped_idx
  ON user_telescopes (user_id) WHERE equipped;
INSERT INTO telescope_defs
  (id,tier,name_ko,name_en,maker_ko,maker_en,max_sector,signal_bonus,grade_bias,zoom_max,clue_level,craft_credits,craft_shards,sort) VALUES
  ('scope_eye',1,'육안 · 쌍안경','Eyes · Binoculars','퍼스트라이트 광학','First Light Optics',1,0,1,8,1,0,0,1),
  ('scope_eye_pro',1,'프로 쌍안경 12×50','Pro Binoculars 12×50','퍼스트라이트 광학','First Light Optics',1,0,1.5,10,1,300,30,2),
  ('scope_refractor',2,'굴절망원경 102ED','Refractor 102ED','갈릴레오 공방','Galileo Works',2,0,2,16,2,800,80,3),
  ('scope_refractor_pro',2,'아포크로매틱 굴절 130','Apochromatic Refractor 130','갈릴레오 공방','Galileo Works',2,1,2.5,20,2,1600,160,4),
  ('scope_reflector',3,'반사망원경 300 돕소니안','Reflector 300 Dobsonian','뉴턴 헤리티지','Newton Heritage',3,1,2.5,24,2,2500,300,5),
  ('scope_reflector_pro',3,'리치-크레티앙 400','Ritchey-Chrétien 400','뉴턴 헤리티지','Newton Heritage',3,1,3,28,3,4500,540,6),
  ('scope_radio',4,'전파망원경 12m','Radio Telescope 12m','헤르츠 어레이','Hertz Array',4,1,3,32,3,7000,800,7),
  ('scope_radio_pro',4,'전파 간섭 어레이','Radio Interferometer Array','헤르츠 어레이','Hertz Array',5,2,3.5,38,3,12000,1400,8),
  ('scope_space',5,'우주망원경 허블급','Space Telescope Hubble-class','오비탈 옵틱스','Orbital Optics',6,2,3.5,42,3,16000,1800,9),
  ('scope_space_pro',5,'적외선 우주망원경 웹급','Infrared Space Telescope Webb-class','오비탈 옵틱스','Orbital Optics',8,2,4,48,3,26000,2900,10),
  ('scope_interfero',6,'광학 간섭계 배열','Optical Interferometer Array','퍼스트라이트 우주','First Light Deep Space',99,3,4,50,3,40000,4000,11),
  ('scope_interfero_pro',6,'행성 간섭계 퍼스트라이트','Planetary Interferometer First Light','퍼스트라이트 우주','First Light Deep Space',99,3,5,56,3,70000,7000,12)
ON CONFLICT (id) DO UPDATE SET tier=EXCLUDED.tier, name_ko=EXCLUDED.name_ko, name_en=EXCLUDED.name_en,
  maker_ko=EXCLUDED.maker_ko, maker_en=EXCLUDED.maker_en, max_sector=EXCLUDED.max_sector,
  signal_bonus=EXCLUDED.signal_bonus, grade_bias=EXCLUDED.grade_bias, zoom_max=EXCLUDED.zoom_max,
  clue_level=EXCLUDED.clue_level, craft_credits=EXCLUDED.craft_credits,
  craft_shards=EXCLUDED.craft_shards, sort=EXCLUDED.sort;
-- 망원경 30종 확장 (등급 6 × 5변형)
INSERT INTO telescope_defs
  (id,tier,name_ko,name_en,maker_ko,maker_en,max_sector,signal_bonus,grade_bias,zoom_max,clue_level,craft_credits,craft_shards,sort) VALUES
  ('scope_eye_ultra',1,'울트라 쌍안경 15×70','Ultra Binoculars 15x70','퍼스트라이트 광학','First Light Optics',1,0,1.8,12,1,600,60,13),
  ('scope_monocular',1,'단안경 나이트호크','NightHawk Monocular','헤르츠 어레이','Hertz Array',1,0,1.3,9,1,180,18,14),
  ('scope_smart',1,'스마트 망원경 eVscope급','Smart Telescope eVscope-class','오비탈 옵틱스','Orbital Optics',1,1,2.0,14,2,1200,120,15),
  ('scope_refractor_80',2,'굴절망원경 80ED','Refractor 80ED','갈릴레오 공방','Galileo Works',2,0,1.8,15,2,600,60,16),
  ('scope_refractor_150',2,'아포크로매틱 굴절 150','Apochromatic Refractor 150','갈릴레오 공방','Galileo Works',3,1,2.8,22,2,2400,240,17),
  ('scope_maksutov',2,'막스토프-카세그레인 127','Maksutov-Cassegrain 127','뉴턴 헤리티지','Newton Heritage',2,0,2.2,18,2,1100,110,18),
  ('scope_reflector_200',3,'반사망원경 200 뉴턴','Reflector 200 Newtonian','뉴턴 헤리티지','Newton Heritage',3,0,2.3,22,2,1800,210,19),
  ('scope_schmidt',3,'슈미트-카세그레인 280','Schmidt-Cassegrain 280','갈릴레오 공방','Galileo Works',3,1,2.7,26,3,3600,430,20),
  ('scope_reflector_500',3,'반사망원경 500 옵세션','Reflector 500 Obsession','뉴턴 헤리티지','Newton Heritage',4,1,3.2,30,3,6500,780,21),
  ('scope_radio_6',4,'전파망원경 6m','Radio Telescope 6m','헤르츠 어레이','Hertz Array',4,1,2.8,30,3,5200,600,22),
  ('scope_radio_25',4,'전파망원경 25m','Radio Telescope 25m','헤르츠 어레이','Hertz Array',5,2,3.4,36,3,9500,1100,23),
  ('scope_millimeter',4,'밀리미터파 어레이','Millimeter Array','퍼스트라이트 우주','First Light Deep Space',6,2,3.8,40,3,15000,1750,24),
  ('scope_space_uv',5,'자외선 우주망원경','Ultraviolet Space Telescope','오비탈 옵틱스','Orbital Optics',6,2,3.3,40,3,13500,1500,25),
  ('scope_space_xray',5,'X선 우주망원경','X-ray Space Telescope','오비탈 옵틱스','Orbital Optics',7,2,3.7,45,3,20000,2250,26),
  ('scope_space_roman',5,'광시야 우주망원경 로만급','Wide-field Space Telescope Roman-class','오비탈 옵틱스','Orbital Optics',9,3,4.3,52,3,34000,3800,27),
  ('scope_interfero_vlti',6,'초대형 간섭계 VLTI급','Very Large Interferometer VLTI-class','퍼스트라이트 우주','First Light Deep Space',99,3,4.2,55,3,48000,4800,28),
  ('scope_lunar',6,'달 뒷면 전파 어레이','Lunar Far-side Radio Array','헤르츠 어레이','Hertz Array',99,3,4.6,58,3,58000,5800,29),
  ('scope_event_horizon',6,'사건의 지평선 어레이','Event Horizon Array','퍼스트라이트 우주','First Light Deep Space',99,3,5.5,60,3,90000,9000,30)
ON CONFLICT (id) DO UPDATE SET tier=EXCLUDED.tier, name_ko=EXCLUDED.name_ko, name_en=EXCLUDED.name_en,
  maker_ko=EXCLUDED.maker_ko, maker_en=EXCLUDED.maker_en, max_sector=EXCLUDED.max_sector,
  signal_bonus=EXCLUDED.signal_bonus, grade_bias=EXCLUDED.grade_bias, zoom_max=EXCLUDED.zoom_max,
  clue_level=EXCLUDED.clue_level, craft_credits=EXCLUDED.craft_credits,
  craft_shards=EXCLUDED.craft_shards, sort=EXCLUDED.sort;

-- BEGIN GENERATED TELESCOPES (pipeline/gen_telescopes.py)
-- 망원경 확장 70종 (pipeline/gen_telescopes.py 생성, 직접 수정 금지)
INSERT INTO telescope_defs
  (id,tier,name_ko,name_en,maker_ko,maker_en,max_sector,signal_bonus,grade_bias,zoom_max,clue_level,craft_credits,craft_shards,sort) VALUES
  ('scope_t1_v01',1,'쌍안경 알파 53','Binoculars Alpha 53','갈릴레오 공방','Galileo Works',1,0,1.03,8,1,150,15,31),
  ('scope_t1_v02',1,'단안경 알파 101','Monocular Alpha 101','뉴턴 헤리티지','Newton Heritage',1,0,1.08,8,1,150,15,32),
  ('scope_t1_v03',1,'스마트 스코프 알파 111','Smart Scope Alpha 111','뉴턴 헤리티지','Newton Heritage',1,0,1.13,9,1,150,15,33),
  ('scope_t1_v04',1,'야간 투시경 알파 130','Night Scope Alpha 130','퍼스트라이트 광학','First Light Optics',1,0,1.18,9,1,150,15,34),
  ('scope_t1_v05',1,'쌍안경 베타 149','Binoculars Beta 149','뉴턴 헤리티지','Newton Heritage',1,0,1.24,9,1,150,15,35),
  ('scope_t1_v06',1,'단안경 베타 190','Monocular Beta 190','오비탈 옵틱스','Orbital Optics',1,0,1.29,10,1,260,26,36),
  ('scope_t1_v07',1,'스마트 스코프 베타 203','Smart Scope Beta 203','퍼스트라이트 광학','First Light Optics',1,0,1.34,10,1,260,26,37),
  ('scope_t1_v08',1,'야간 투시경 베타 230','Night Scope Beta 230','퍼스트라이트 우주','First Light Deep Space',1,0,1.39,10,1,260,26,38),
  ('scope_t1_v09',1,'쌍안경 감마 252','Binoculars Gamma 252','뉴턴 헤리티지','Newton Heritage',1,0,1.45,11,1,410,41,39),
  ('scope_t1_v10',1,'단안경 감마 292','Monocular Gamma 292','뉴턴 헤리티지','Newton Heritage',1,0,1.5,11,2,510,51,40),
  ('scope_t1_v11',1,'스마트 스코프 감마 316','Smart Scope Gamma 316','퍼스트라이트 우주','First Light Deep Space',1,1,1.55,11,2,720,72,41),
  ('scope_t1_v12',1,'야간 투시경 감마 335','Night Scope Gamma 335','퍼스트라이트 광학','First Light Optics',1,1,1.61,12,2,770,77,42),
  ('scope_t1_v13',1,'쌍안경 델타 364','Binoculars Delta 364','오비탈 옵틱스','Orbital Optics',1,1,1.66,12,2,830,83,43),
  ('scope_t1_v14',1,'단안경 델타 387','Monocular Delta 387','퍼스트라이트 우주','First Light Deep Space',1,1,1.71,12,2,890,89,44),
  ('scope_t1_v15',1,'스마트 스코프 델타 396','Smart Scope Delta 396','퍼스트라이트 우주','First Light Deep Space',1,1,1.76,13,2,940,94,45),
  ('scope_t1_v16',1,'야간 투시경 델타 437','Night Scope Delta 437','헤르츠 어레이','Hertz Array',1,1,1.82,13,2,1000,100,46),
  ('scope_t1_v17',1,'쌍안경 엡실론 462','Binoculars Epsilon 462','헤르츠 어레이','Hertz Array',1,1,1.87,13,2,1060,106,47),
  ('scope_t1_v18',1,'단안경 엡실론 476','Monocular Epsilon 476','오비탈 옵틱스','Orbital Optics',1,1,1.92,14,2,1110,111,48),
  ('scope_t1_v19',1,'스마트 스코프 엡실론 497','Smart Scope Epsilon 497','갈릴레오 공방','Galileo Works',1,1,1.97,14,2,1170,117,49),
  ('scope_t2_v01',2,'굴절망원경 알파 75','Refractor Alpha 75','퍼스트라이트 광학','First Light Optics',2,0,1.83,15,2,650,65,50),
  ('scope_t2_v02',2,'아포크로매틱 알파 86','Apochromatic Alpha 86','뉴턴 헤리티지','Newton Heritage',2,0,1.89,16,2,760,76,51),
  ('scope_t2_v03',2,'막스토프 알파 123','Maksutov Alpha 123','헤르츠 어레이','Hertz Array',2,0,1.95,16,2,680,68,52),
  ('scope_t2_v04',2,'카세그레인 알파 155','Cassegrain Alpha 155','뉴턴 헤리티지','Newton Heritage',2,0,2.01,16,2,970,97,53),
  ('scope_t2_v05',2,'굴절망원경 베타 170','Refractor Beta 170','뉴턴 헤리티지','Newton Heritage',2,0,2.06,17,2,1080,108,54),
  ('scope_t2_v06',2,'아포크로매틱 베타 199','Apochromatic Beta 199','갈릴레오 공방','Galileo Works',2,0,2.12,17,2,940,94,55),
  ('scope_t2_v07',2,'막스토프 베타 245','Maksutov Beta 245','퍼스트라이트 광학','First Light Optics',2,0,2.18,18,2,940,94,56),
  ('scope_t2_v08',2,'카세그레인 베타 259','Cassegrain Beta 259','갈릴레오 공방','Galileo Works',2,0,2.24,18,2,1390,139,57),
  ('scope_t2_v09',2,'굴절망원경 감마 275','Refractor Gamma 275','헤르츠 어레이','Hertz Array',2,0,2.3,18,2,1500,150,58),
  ('scope_t2_v10',2,'아포크로매틱 감마 322','Apochromatic Gamma 322','헤르츠 어레이','Hertz Array',3,1,2.36,19,2,1610,161,59),
  ('scope_t2_v11',2,'막스토프 감마 328','Maksutov Gamma 328','갈릴레오 공방','Galileo Works',3,1,2.42,19,2,1710,171,60),
  ('scope_t2_v12',2,'카세그레인 감마 358','Cassegrain Gamma 358','뉴턴 헤리티지','Newton Heritage',3,1,2.48,20,2,1820,182,61),
  ('scope_t2_v13',2,'굴절망원경 델타 381','Refractor Delta 381','오비탈 옵틱스','Orbital Optics',3,1,2.54,20,2,1920,192,62),
  ('scope_t2_v14',2,'아포크로매틱 델타 411','Apochromatic Delta 411','갈릴레오 공방','Galileo Works',3,1,2.59,21,2,2030,203,63),
  ('scope_t2_v15',2,'막스토프 델타 434','Maksutov Delta 434','뉴턴 헤리티지','Newton Heritage',3,1,2.65,21,2,2140,214,64),
  ('scope_t2_v16',2,'카세그레인 델타 472','Cassegrain Delta 472','헤르츠 어레이','Hertz Array',3,1,2.71,21,2,2240,224,65),
  ('scope_t2_v17',2,'굴절망원경 엡실론 508','Refractor Epsilon 508','갈릴레오 공방','Galileo Works',3,1,2.77,22,2,2350,235,66),
  ('scope_t3_v01',3,'반사망원경 알파 69','Reflector Alpha 69','퍼스트라이트 광학','First Light Optics',3,0,2.33,22,2,1960,196,67),
  ('scope_t3_v02',3,'돕소니안 알파 93','Dobsonian Alpha 93','오비탈 옵틱스','Orbital Optics',3,0,2.39,23,2,2270,227,68),
  ('scope_t3_v03',3,'슈미트 알파 138','Schmidt Alpha 138','헤르츠 어레이','Hertz Array',3,0,2.45,23,2,2120,212,69),
  ('scope_t3_v04',3,'리치-크레티앙 알파 156','Ritchey-Chrétien Alpha 156','뉴턴 헤리티지','Newton Heritage',3,0,2.51,24,2,2900,290,70),
  ('scope_t3_v05',3,'반사망원경 베타 187','Reflector Beta 187','오비탈 옵틱스','Orbital Optics',3,0,2.57,24,2,3210,321,71),
  ('scope_t3_v06',3,'돕소니안 베타 232','Dobsonian Beta 232','퍼스트라이트 우주','First Light Deep Space',3,0,2.63,25,2,3520,352,72),
  ('scope_t3_v07',3,'슈미트 베타 268','Schmidt Beta 268','갈릴레오 공방','Galileo Works',3,0,2.69,25,2,3060,306,73),
  ('scope_t3_v08',3,'리치-크레티앙 베타 270','Ritchey-Chrétien Beta 270','퍼스트라이트 우주','First Light Deep Space',4,0,2.75,26,2,4150,415,74),
  ('scope_t3_v09',3,'반사망원경 감마 316','Reflector Gamma 316','오비탈 옵틱스','Orbital Optics',4,1,2.81,27,3,4460,446,75),
  ('scope_t3_v10',3,'돕소니안 감마 349','Dobsonian Gamma 349','오비탈 옵틱스','Orbital Optics',4,1,2.87,27,3,4780,478,76),
  ('scope_t3_v11',3,'슈미트 감마 379','Schmidt Gamma 379','뉴턴 헤리티지','Newton Heritage',4,1,2.93,28,3,5090,509,77),
  ('scope_t3_v12',3,'리치-크레티앙 감마 420','Ritchey-Chrétien Gamma 420','퍼스트라이트 우주','First Light Deep Space',4,1,2.99,28,3,5400,540,78),
  ('scope_t3_v13',3,'반사망원경 델타 452','Reflector Delta 452','오비탈 옵틱스','Orbital Optics',4,1,3.05,29,3,5720,572,79),
  ('scope_t3_v14',3,'돕소니안 델타 469','Dobsonian Delta 469','오비탈 옵틱스','Orbital Optics',4,1,3.11,29,3,6030,603,80),
  ('scope_t3_v15',3,'슈미트 델타 484','Schmidt Delta 484','퍼스트라이트 광학','First Light Optics',4,1,3.17,30,3,6340,634,81),
  ('scope_t4_v01',4,'전파망원경 알파 77','Radio Telescope Alpha 77','뉴턴 헤리티지','Newton Heritage',4,1,2.85,30,3,5650,565,82),
  ('scope_t4_v02',4,'밀리미터 어레이 알파 118','Millimeter Array Alpha 118','오비탈 옵틱스','Orbital Optics',4,1,2.94,31,3,6540,654,83),
  ('scope_t4_v03',4,'서브밀리미터 스코프 알파 146','Submillimeter Scope Alpha 146','오비탈 옵틱스','Orbital Optics',4,1,3.03,32,3,7430,743,84),
  ('scope_t4_v04',4,'전파 간섭계 알파 187','Radio Interferometer Alpha 187','뉴턴 헤리티지','Newton Heritage',5,1,3.12,33,3,8320,832,85),
  ('scope_t4_v05',4,'전파망원경 베타 249','Radio Telescope Beta 249','뉴턴 헤리티지','Newton Heritage',5,1,3.21,34,3,9210,921,86),
  ('scope_t4_v06',4,'밀리미터 어레이 베타 285','Millimeter Array Beta 285','퍼스트라이트 우주','First Light Deep Space',5,2,3.3,35,3,8080,808,87),
  ('scope_t4_v07',4,'서브밀리미터 스코프 베타 321','Submillimeter Scope Beta 321','헤르츠 어레이','Hertz Array',5,2,3.39,36,3,8080,808,88),
  ('scope_t4_v08',4,'전파 간섭계 베타 363','Radio Interferometer Beta 363','퍼스트라이트 광학','First Light Optics',5,2,3.48,37,3,11880,1188,89),
  ('scope_t4_v09',4,'전파망원경 감마 395','Radio Telescope Gamma 395','퍼스트라이트 광학','First Light Optics',6,2,3.57,38,3,12770,1277,90),
  ('scope_t4_v10',4,'밀리미터 어레이 감마 438','Millimeter Array Gamma 438','뉴턴 헤리티지','Newton Heritage',6,2,3.66,39,3,13660,1366,91),
  ('scope_t4_v11',4,'서브밀리미터 스코프 감마 506','Submillimeter Scope Gamma 506','퍼스트라이트 광학','First Light Optics',6,2,3.75,40,3,14550,1455,92),
  ('scope_t5_v01',5,'우주망원경 알파 79','Space Telescope Alpha 79','갈릴레오 공방','Galileo Works',6,2,3.37,41,3,14960,1496,93),
  ('scope_t5_v02',5,'적외선 우주망원경 알파 151','Infrared Space Telescope Alpha 151','퍼스트라이트 광학','First Light Optics',7,2,3.51,43,3,17890,1789,94),
  ('scope_t5_v03',5,'자외선 우주망원경 알파 225','Ultraviolet Space Telescope Alpha 225','헤르츠 어레이','Hertz Array',7,2,3.66,44,3,17000,1700,95),
  ('scope_t5_v04',5,'X선 우주망원경 알파 282','X-ray Space Telescope Alpha 282','오비탈 옵틱스','Orbital Optics',8,2,3.8,46,3,23750,2375,96),
  ('scope_t5_v05',5,'우주망원경 베타 347','Space Telescope Beta 347','오비탈 옵틱스','Orbital Optics',8,3,3.94,48,3,26680,2668,97),
  ('scope_t5_v06',5,'적외선 우주망원경 베타 417','Infrared Space Telescope Beta 417','헤르츠 어레이','Hertz Array',8,3,4.09,49,3,29610,2961,98),
  ('scope_t5_v07',5,'자외선 우주망원경 베타 485','Ultraviolet Space Telescope Beta 485','오비탈 옵틱스','Orbital Optics',9,3,4.23,51,3,32540,3254,99),
  ('scope_t6_v01',6,'간섭계 배열 알파 295','Interferometer Array Alpha 295','퍼스트라이트 광학','First Light Optics',99,3,4.75,55,3,65000,6500,100)
ON CONFLICT (id) DO UPDATE SET tier=EXCLUDED.tier, name_ko=EXCLUDED.name_ko,
  name_en=EXCLUDED.name_en, maker_ko=EXCLUDED.maker_ko, maker_en=EXCLUDED.maker_en,
  max_sector=EXCLUDED.max_sector, signal_bonus=EXCLUDED.signal_bonus,
  grade_bias=EXCLUDED.grade_bias, zoom_max=EXCLUDED.zoom_max,
  clue_level=EXCLUDED.clue_level, craft_credits=EXCLUDED.craft_credits,
  craft_shards=EXCLUDED.craft_shards, sort=EXCLUDED.sort;
-- END GENERATED TELESCOPES

-- 관측 에너지: 포착 시도 비용 (상한 12, 30분마다 1 재생 — 무한 클릭 방지)
CREATE TABLE IF NOT EXISTS user_energy (
  user_id    uuid PRIMARY KEY REFERENCES profiles(id),
  energy     integer NOT NULL DEFAULT 12 CHECK (energy >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS capture_attempts (
  attempt_key  text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES profiles(id),
  scan_id      uuid,
  signal_index integer,
  success      boolean NOT NULL,
  rate         numeric NOT NULL,
  energy_after integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE scan_sessions ADD COLUMN IF NOT EXISTS fail_counts jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Google OAuth: 구글 계정 식별자(sub). 같은 이메일 기존 계정과 연결된다
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS google_sub text;
CREATE UNIQUE INDEX IF NOT EXISTS profiles_google_sub_key
  ON profiles (google_sub) WHERE google_sub IS NOT NULL;

-- 비밀번호 찾기: 임시 비밀번호로 로그인 시 변경 안내 플래그
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;

-- ───────────────────────── 소유욕 시스템: 업적·칭호·전초기지 ─────────────────────────
-- 업적/세트 수집 보상 수령 기록 (정의는 api/worker.js ACHIEVEMENTS가 단일 출처)
CREATE TABLE IF NOT EXISTS user_achievements (
  user_id        uuid NOT NULL REFERENCES profiles(id),
  achievement_id text NOT NULL,
  claimed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, achievement_id)
);
-- 장착 칭호 (업적 달성으로 해금, profiles에 현재 장착만 저장)
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS title_id text;
-- 전초기지: 단계는 claims.outpost_level(기존), 자원 수령 시각과 꾸미기 테마 추가
ALTER TABLE claims ADD COLUMN IF NOT EXISTS outpost_collected_at timestamptz;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS outpost_theme text NOT NULL DEFAULT 'aurora';
-- 경쟁 로켓 조회(내 발견 행성 역전 경고)용
CREATE INDEX IF NOT EXISTS missions_body_enroute_idx
  ON missions (body_id, eta_at) WHERE status = 'enroute';
-- 사용자 설정(테마/폰트/글자 크기/사운드/연출) 계정 동기화
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 아이템 실제 사용: 부품 장착 슬롯 + 설계도 해금(제작 할인)
CREATE TABLE IF NOT EXISTS user_equipment (
  user_id    uuid NOT NULL REFERENCES profiles(id),
  slot       text NOT NULL CHECK (slot IN ('lens','sensor','filter','mount','analyzer','antenna')),
  item_id    text NOT NULL REFERENCES item_defs(id),
  equipped_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, slot)
);
CREATE TABLE IF NOT EXISTS user_blueprints (
  user_id    uuid NOT NULL REFERENCES profiles(id),
  item_id    text NOT NULL REFERENCES item_defs(id),
  used_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);

-- ───────────────────────── 로드맵: 탐사권 거래소·소셜·알림·시즌 보상 ─────────────────────────
-- (docs/PLAYTEST-20.md 로드맵 1~4. 전부 멱등: 재실행 가능)
--
-- 탐사권 거래 원칙:
--  - 고정가 등록(planet_listings)과 매수 제안(planet_offers)을 모두 지원한다.
--  - 거래 수수료 5% = 발견자 로열티 2% + 소각 2% + 시즌 풀 1%.
--    시즌 풀은 별도 지갑 없이 소각 처리하되 원장(ledger)에 사유를 나눠 기록한다.
--  - 소유권 이전·지갑·원장·거래 기록·알림은 PL/pgSQL 함수 하나로 원자 처리한다.
--  - 발견 기록(discoveries)과 최초 도착자(claims.first_arrival_id)는 거래로 바뀌지 않는다.

-- 인앱 알림 센터 (메일은 Resend 키가 있어야 하므로 인앱으로 먼저 구현)
CREATE TABLE IF NOT EXISTS notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES profiles(id),
  kind       text NOT NULL,   -- arrival_won|arrival_lost|arrival_overtaken|rival_launch|
                              -- planet_sold|planet_bought|planet_royalty|planet_offer|
                              -- planet_offer_accepted|season_reward|guestbook|follow
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  ref_id     text,            -- 행성/미션/제안 등 참조 id (프론트 이동용)
  dedupe_key text,            -- 같은 사건 알림 중복 방지 (NULL이면 중복 허용)
  is_read    boolean NOT NULL DEFAULT false,
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_key
  ON notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_user_created_idx
  ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_user_unread_idx
  ON notifications (user_id) WHERE NOT is_read;

-- 탐사권 고정가 등록
CREATE TABLE IF NOT EXISTS planet_listings (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  body_id       uuid NOT NULL REFERENCES celestial_bodies(id),
  seller_id     uuid NOT NULL REFERENCES profiles(id),
  price_credits bigint NOT NULL CHECK (price_credits BETWEEN 10 AND 100000000),
  status        text NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','sold','cancelled')),
  buyer_id      uuid REFERENCES profiles(id),
  fee_credits   bigint,
  royalty_credits bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  sold_at       timestamptz,
  cancelled_at  timestamptz
);
-- 행성당 활성 등록은 최대 1건 (이중 등록 방지)
CREATE UNIQUE INDEX IF NOT EXISTS planet_listings_active_body_key
  ON planet_listings (body_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS planet_listings_active_created_idx
  ON planet_listings (created_at DESC, id DESC) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS planet_listings_seller_idx
  ON planet_listings (seller_id, created_at DESC);

-- 탐사권 매수 제안 (경매/제안 거래)
-- seller_id는 제안 시점 소유자 스냅샷. 소유자가 바뀌면 남은 제안은 expired 처리된다.
CREATE TABLE IF NOT EXISTS planet_offers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  body_id       uuid NOT NULL REFERENCES celestial_bodies(id),
  buyer_id      uuid NOT NULL REFERENCES profiles(id),
  seller_id     uuid NOT NULL REFERENCES profiles(id),
  price_credits bigint NOT NULL CHECK (price_credits BETWEEN 10 AND 100000000),
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','accepted','rejected','cancelled','expired')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  CHECK (buyer_id <> seller_id)
);
-- 같은 행성에 같은 구매자의 대기 중 제안은 최대 1건
CREATE UNIQUE INDEX IF NOT EXISTS planet_offers_pending_buyer_body_key
  ON planet_offers (body_id, buyer_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS planet_offers_seller_idx
  ON planet_offers (seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS planet_offers_buyer_idx
  ON planet_offers (buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS planet_offers_body_pending_idx
  ON planet_offers (body_id) WHERE status = 'pending';

-- 탐사권 거래 기록 (시세 히스토리 원본)
CREATE TABLE IF NOT EXISTS planet_trades (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  body_id            uuid NOT NULL REFERENCES celestial_bodies(id),
  seller_id          uuid NOT NULL REFERENCES profiles(id),
  buyer_id           uuid NOT NULL REFERENCES profiles(id),
  discoverer_id      uuid REFERENCES profiles(id),
  price_credits      bigint NOT NULL CHECK (price_credits > 0),
  fee_credits        bigint NOT NULL DEFAULT 0,  -- 전체 수수료 6% (로열티 2 + 소각 3 + 시즌 풀 1)
  royalty_credits    bigint NOT NULL DEFAULT 0,  -- 그중 발견자 로열티 2%
  burn_credits       bigint NOT NULL DEFAULT 0,  -- 그중 소각 2% (로열티 수령자 없으면 합산)
  season_pool_credits bigint NOT NULL DEFAULT 0, -- 그중 시즌 풀 1% (소각 처리, 원장 기록)
  listing_id         uuid REFERENCES planet_listings(id),
  offer_id           uuid REFERENCES planet_offers(id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS planet_trades_body_created_idx
  ON planet_trades (body_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS planet_trades_seller_idx
  ON planet_trades (seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS planet_trades_buyer_idx
  ON planet_trades (buyer_id, created_at DESC);

-- 탐사권 거래 원자 처리 (등록 구매/제안 수락 공용 내부 함수).
-- 호출 전에 등록/제안 행을 잠근 상태여야 하며, 여기서 claims 행과
-- 관련 지갑(구매자·판매자·발견자)을 user_id 순서로 잠가 교착을 막는다.
-- 실패 시 예외로 전체 롤백. 수수료 분해는 api/worker.js planetTradeFees()와 동기화.
CREATE OR REPLACE FUNCTION execute_planet_trade(
  p_body_id uuid, p_seller_id uuid, p_buyer_id uuid, p_price bigint,
  p_listing_id uuid, p_offer_id uuid
) RETURNS TABLE (
  out_trade_id uuid, out_body_id uuid, out_seller_id uuid, out_buyer_id uuid,
  out_discoverer_id uuid, out_price_credits bigint, out_fee_credits bigint,
  out_royalty_credits bigint, out_burn_credits bigint,
  out_season_pool_credits bigint, out_planet_name text
)
LANGUAGE plpgsql AS $$
DECLARE
  v_claim claims%ROWTYPE;
  v_discoverer_id uuid;
  v_planet_name text;
  v_display_name text;
  v_seller_name text;
  v_buyer_name text;
  v_fee bigint := floor(p_price * 0.06)::bigint;  -- 경제 수술 2차: 5%→6% (소각 3%)
  v_royalty bigint := floor(p_price * 0.02)::bigint;
  v_burn bigint := floor(p_price * 0.03)::bigint;
  v_season_pool bigint;
  v_buyer_credits bigint;
  v_trade_id uuid;
BEGIN
  IF p_seller_id = p_buyer_id THEN
    RAISE EXCEPTION 'own_planet' USING ERRCODE = 'P0001';
  END IF;
  IF p_price < 10 OR p_price > 100000000 THEN
    RAISE EXCEPTION 'bad_price' USING ERRCODE = 'P0001';
  END IF;
  v_season_pool := v_fee - v_royalty - v_burn;  -- 약 1% (내림 잔여 포함)

  SELECT * INTO v_claim FROM claims WHERE body_id = p_body_id FOR UPDATE;
  IF NOT FOUND OR v_claim.owner_id IS NULL THEN
    RAISE EXCEPTION 'not_claimed' USING ERRCODE = 'P0001';
  END IF;
  IF v_claim.owner_id <> p_seller_id THEN
    RAISE EXCEPTION 'not_owner' USING ERRCODE = 'P0001';
  END IF;

  SELECT d.discoverer_id INTO v_discoverer_id
    FROM discoveries d WHERE d.body_id = p_body_id;
  SELECT b.name, COALESCE(NULLIF(v_claim.nickname, ''), b.name)
    INTO v_planet_name, v_display_name
    FROM celestial_bodies b WHERE b.id = p_body_id;
  SELECT name INTO v_seller_name FROM profiles WHERE id = p_seller_id;
  SELECT name INTO v_buyer_name FROM profiles WHERE id = p_buyer_id;

  -- 로열티 수령자(발견자)가 없으면 로열티 몫도 소각한다
  IF v_discoverer_id IS NULL THEN
    v_burn := v_burn + v_royalty;
    v_royalty := 0;
  END IF;

  -- 지갑 행 보장 후 user_id 순서로 잠금 (교착 방지)
  INSERT INTO wallets (user_id)
    SELECT DISTINCT uid FROM unnest(ARRAY[p_buyer_id, p_seller_id, v_discoverer_id]) AS uid
     WHERE uid IS NOT NULL
    ON CONFLICT DO NOTHING;
  PERFORM 1 FROM wallets
   WHERE user_id IN (p_buyer_id, p_seller_id, v_discoverer_id)
   ORDER BY user_id FOR UPDATE;
  SELECT credits INTO v_buyer_credits FROM wallets WHERE user_id = p_buyer_id;
  IF v_buyer_credits IS NULL OR v_buyer_credits < p_price THEN
    RAISE EXCEPTION 'insufficient_credits' USING ERRCODE = 'P0001';
  END IF;

  -- 지갑 이동: 구매자 -가격, 판매자 +(가격-수수료), 발견자 +로열티
  UPDATE wallets SET credits = credits - p_price, updated_at = now()
   WHERE user_id = p_buyer_id;
  UPDATE wallets SET credits = credits + (p_price - v_fee), updated_at = now()
   WHERE user_id = p_seller_id;
  IF v_royalty > 0 THEN
    UPDATE wallets SET credits = credits + v_royalty, updated_at = now()
     WHERE user_id = v_discoverer_id;
  END IF;

  -- 소유권 이전: 최초 도착자/발견 기록/별칭/전초기지는 그대로 승계,
  -- 전초기지 누적 자원은 수령 시각을 지금으로 돌려 판매자 몫을 넘기지 않는다
  UPDATE claims SET owner_id = p_buyer_id, claimed_at = now(),
                    status = 'claimed', version = version + 1,
                    outpost_collected_at = now(), updated_at = now()
   WHERE body_id = p_body_id;

  INSERT INTO planet_trades (body_id, seller_id, buyer_id, discoverer_id,
    price_credits, fee_credits, royalty_credits, burn_credits,
    season_pool_credits, listing_id, offer_id)
  VALUES (p_body_id, p_seller_id, p_buyer_id, v_discoverer_id,
    p_price, v_fee, v_royalty, v_burn, v_season_pool, p_listing_id, p_offer_id)
  RETURNING id INTO v_trade_id;

  -- 원장: 판매자 수수료는 로열티/소각/시즌 풀로 나눠 기록해 합이 지갑 변동과 맞는다
  INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
  VALUES (p_buyer_id, 'credits', -p_price, 'planet_buy', v_trade_id::text),
         (p_seller_id, 'credits', p_price, 'planet_sell', v_trade_id::text);
  IF v_royalty > 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id) VALUES
      (p_seller_id, 'credits', -v_royalty, 'planet_royalty_fee', v_trade_id::text),
      (v_discoverer_id, 'credits', v_royalty, 'planet_royalty', v_trade_id::text);
  END IF;
  IF v_burn > 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_seller_id, 'credits', -v_burn, 'planet_trade_burn', v_trade_id::text);
  END IF;
  IF v_season_pool > 0 THEN
    INSERT INTO ledger (user_id, currency, delta, reason, ref_id)
    VALUES (p_seller_id, 'credits', -v_season_pool, 'planet_season_pool', v_trade_id::text);
  END IF;

  -- 연대기 기록 (행성 상세 chronicle에 그대로 노출된다)
  INSERT INTO mission_events (body_id, user_id, event_type, payload)
  VALUES (p_body_id, p_buyer_id, 'planet_traded',
    jsonb_build_object('trade_id', v_trade_id, 'price_credits', p_price,
      'fee_credits', v_fee, 'royalty_credits', v_royalty,
      'seller_id', p_seller_id, 'seller_name', v_seller_name,
      'buyer_id', p_buyer_id, 'buyer_name', v_buyer_name,
      'listing_id', p_listing_id, 'offer_id', p_offer_id));

  -- 남은 등록/제안 정리: 소유자가 바뀌었으므로 전부 무효
  UPDATE planet_listings
     SET status = CASE WHEN id = p_listing_id THEN 'sold' ELSE 'cancelled' END,
         buyer_id = CASE WHEN id = p_listing_id THEN p_buyer_id ELSE buyer_id END,
         fee_credits = CASE WHEN id = p_listing_id THEN v_fee ELSE fee_credits END,
         royalty_credits = CASE WHEN id = p_listing_id THEN v_royalty ELSE royalty_credits END,
         sold_at = CASE WHEN id = p_listing_id THEN now() ELSE sold_at END,
         cancelled_at = CASE WHEN id = p_listing_id THEN cancelled_at ELSE now() END
   WHERE body_id = p_body_id AND status = 'active';
  UPDATE planet_offers
     SET status = CASE WHEN id = p_offer_id THEN 'accepted' ELSE 'expired' END,
         resolved_at = now()
   WHERE body_id = p_body_id AND status = 'pending';

  -- 알림: 판매자·구매자 체결, 발견자는 로열티 (당사자와 겹치면 생략)
  INSERT INTO notifications (user_id, kind, title, body, ref_id, dedupe_key) VALUES
    (p_seller_id, 'planet_sold', '탐사권 거래가 체결되었습니다',
     format('%s 탐사권이 %s 탐사대장님께 %s크레딧에 판매되었습니다. 수수료를 뺀 %s크레딧이 지갑에 들어왔습니다.',
       v_display_name, v_buyer_name, to_char(p_price, 'FM999,999,999,999'),
       to_char(p_price - v_fee, 'FM999,999,999,999')),
     p_body_id::text, 'planet-trade-sold:' || v_trade_id::text),
    (p_buyer_id, 'planet_bought', '새 탐사권을 확보했습니다',
     format('%s 탐사권을 %s크레딧에 구매했습니다. 이제 이 행성의 탐사권은 탐사대장님의 것입니다.',
       v_display_name, to_char(p_price, 'FM999,999,999,999')),
     p_body_id::text, 'planet-trade-bought:' || v_trade_id::text)
  ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  IF v_royalty > 0 AND v_discoverer_id <> p_seller_id AND v_discoverer_id <> p_buyer_id THEN
    INSERT INTO notifications (user_id, kind, title, body, ref_id, dedupe_key) VALUES
      (v_discoverer_id, 'planet_royalty', '발견자 로열티가 들어왔습니다',
       format('탐사대장님이 처음 포착하신 %s의 탐사권이 거래되어 로열티 %s크레딧을 받으셨습니다.',
         v_display_name, to_char(v_royalty, 'FM999,999,999,999')),
       p_body_id::text, 'planet-trade-royalty:' || v_trade_id::text)
    ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  END IF;
  IF p_offer_id IS NOT NULL THEN
    INSERT INTO notifications (user_id, kind, title, body, ref_id, dedupe_key) VALUES
      (p_buyer_id, 'planet_offer_accepted', '매수 제안이 수락되었습니다',
       format('%s 탐사대장님이 %s 탐사권 매수 제안을 수락하셨습니다. 거래가 체결되었습니다.',
         v_seller_name, v_display_name),
       p_body_id::text, 'planet-offer-accepted:' || p_offer_id::text)
    ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_trade_id, p_body_id, p_seller_id, p_buyer_id,
    v_discoverer_id, p_price, v_fee, v_royalty, v_burn, v_season_pool, v_planet_name;
END;
$$;

-- 고정가 등록 구매 (buy_rocket_listing과 같은 잠금 패턴)
CREATE OR REPLACE FUNCTION buy_planet_listing(p_listing_id uuid, p_buyer_id uuid)
RETURNS TABLE (
  out_trade_id uuid, out_body_id uuid, out_seller_id uuid, out_buyer_id uuid,
  out_discoverer_id uuid, out_price_credits bigint, out_fee_credits bigint,
  out_royalty_credits bigint, out_burn_credits bigint,
  out_season_pool_credits bigint, out_planet_name text
)
LANGUAGE plpgsql AS $$
DECLARE
  v_listing planet_listings%ROWTYPE;
BEGIN
  SELECT * INTO v_listing FROM planet_listings WHERE id = p_listing_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'listing_not_found' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.status <> 'active' THEN RAISE EXCEPTION 'listing_not_active' USING ERRCODE = 'P0001'; END IF;
  IF v_listing.seller_id = p_buyer_id THEN RAISE EXCEPTION 'own_listing' USING ERRCODE = 'P0001'; END IF;
  RETURN QUERY SELECT * FROM execute_planet_trade(
    v_listing.body_id, v_listing.seller_id, p_buyer_id,
    v_listing.price_credits, v_listing.id, NULL);
END;
$$;

-- 매수 제안 수락 (판매자 본인만, 대기 중인 제안만)
CREATE OR REPLACE FUNCTION accept_planet_offer(p_offer_id uuid, p_seller_id uuid)
RETURNS TABLE (
  out_trade_id uuid, out_body_id uuid, out_seller_id uuid, out_buyer_id uuid,
  out_discoverer_id uuid, out_price_credits bigint, out_fee_credits bigint,
  out_royalty_credits bigint, out_burn_credits bigint,
  out_season_pool_credits bigint, out_planet_name text
)
LANGUAGE plpgsql AS $$
DECLARE
  v_offer planet_offers%ROWTYPE;
BEGIN
  SELECT * INTO v_offer FROM planet_offers WHERE id = p_offer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'offer_not_found' USING ERRCODE = 'P0001'; END IF;
  IF v_offer.seller_id <> p_seller_id THEN RAISE EXCEPTION 'not_seller' USING ERRCODE = 'P0001'; END IF;
  IF v_offer.status <> 'pending' THEN RAISE EXCEPTION 'offer_not_pending' USING ERRCODE = 'P0001'; END IF;
  RETURN QUERY SELECT * FROM execute_planet_trade(
    v_offer.body_id, v_offer.seller_id, v_offer.buyer_id,
    v_offer.price_credits, NULL, v_offer.id);
END;
$$;

-- 친구/팔로우
CREATE TABLE IF NOT EXISTS follows (
  follower_id uuid NOT NULL REFERENCES profiles(id),
  followee_id uuid NOT NULL REFERENCES profiles(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);
CREATE INDEX IF NOT EXISTS follows_followee_idx ON follows (followee_id, created_at DESC);

-- 방명록 한 줄 (프로필 주인 페이지에 남기는 글)
CREATE TABLE IF NOT EXISTS guestbook_entries (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES profiles(id),  -- 방 주인
  author_id  uuid NOT NULL REFERENCES profiles(id),
  message    text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guestbook_profile_created_idx
  ON guestbook_entries (profile_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS guestbook_author_idx
  ON guestbook_entries (author_id, created_at DESC);

-- 주간 리그 시즌 보상 (지난 주 상위 10명, lazy 정산 + 멱등)
-- week_start는 월요일 00:00 UTC. 보상 금액표는 api/worker.js seasonRewardForPlace()가 단일 출처.
CREATE TABLE IF NOT EXISTS season_rewards (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start   timestamptz NOT NULL,
  season       text NOT NULL,
  user_id      uuid NOT NULL REFERENCES profiles(id),
  place        integer NOT NULL CHECK (place BETWEEN 1 AND 10),
  score        integer NOT NULL DEFAULT 0,
  credits      bigint NOT NULL DEFAULT 0,
  data_shards  bigint NOT NULL DEFAULT 0,
  paid_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (week_start, user_id)
);
CREATE INDEX IF NOT EXISTS season_rewards_week_idx
  ON season_rewards (week_start, place);
DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS season_rewards_week_place_key
    ON season_rewards (week_start, place);
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'season_rewards duplicate places exist; unique index skipped';
END $$;
-- 정산 완료 표시: 보상 대상이 없는 주도 한 번만 계산한다
CREATE TABLE IF NOT EXISTS season_settlements (
  week_start  timestamptz PRIMARY KEY,
  season      text NOT NULL,
  paid_count  integer NOT NULL DEFAULT 0,
  settled_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── 건의·버그 신고 게시판 ─────────────────────────
-- 신고 내용은 관리자만 전체를 볼 수 있다. 일반 유저는 본인 신고만 조회한다.
-- 관리자 판정은 앱(api/worker.js isAdminUser): ADMIN_EMAILS 환경변수
-- (기본 devsunset@gmail.com) 이메일만 허용한다. 탐사대장명은 사칭 가능해 제외.
CREATE TABLE IF NOT EXISTS feedback_reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid REFERENCES profiles(id),   -- 게스트 신고면 NULL
  guest_name    text,                            -- 게스트 닉네임 (게스트 신고일 때 필수)
  category      text NOT NULL CHECK (category IN ('bug','suggestion','other')),
  title         text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body          text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  context       jsonb NOT NULL DEFAULT '{}'::jsonb, -- 화면·기기·언어 등 자동 첨부 정보
  status        text NOT NULL DEFAULT 'received'
                CHECK (status IN ('received','reviewing','resolved','rejected')),
  admin_reply   text CHECK (admin_reply IS NULL OR char_length(admin_reply) <= 2000),
  replied_at    timestamptz,
  status_changed_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR guest_name IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS feedback_reports_status_created_idx
  ON feedback_reports (status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS feedback_reports_user_created_idx
  ON feedback_reports (user_id, created_at DESC, id DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS feedback_reports_created_idx
  ON feedback_reports (created_at DESC, id DESC);

-- ───────────────────────── 코스메틱 상점 · 초대 보상 ─────────────────────────
-- 코스메틱은 외형만 바꾼다. 속도·성능·발견 확률은 어떤 경우에도 판매하지 않는다.
-- 상품 정의의 단일 출처는 api/worker.js COSMETICS 상수다 (가격·이름·종류).
CREATE TABLE IF NOT EXISTS user_cosmetics (
  user_id     uuid NOT NULL REFERENCES profiles(id),
  cosmetic_id text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cosmetic_id)
);
-- 장착 상태: {"planet_theme":"theme_eclipse","rocket_skin":"skin_void","title_frame":"frame_gold"}
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS cosmetics_equipped jsonb NOT NULL DEFAULT '{}'::jsonb;
-- 초대 코드: 가입 시 발급, 기존 계정은 첫 조회 때 lazy 발급 (유일 인덱스로 충돌 방지)
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS invite_code text;
CREATE UNIQUE INDEX IF NOT EXISTS profiles_invite_code_key
  ON profiles (invite_code) WHERE invite_code IS NOT NULL;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS invited_by uuid REFERENCES profiles(id);
-- 초대 보상 지급 기록 (피초대자 1인당 1회, 멱등 키는 reward_grants가 보장)
CREATE TABLE IF NOT EXISTS invite_rewards (
  invitee_id  uuid PRIMARY KEY REFERENCES profiles(id),
  inviter_id  uuid NOT NULL REFERENCES profiles(id),
  rewarded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invite_rewards_inviter_idx
  ON invite_rewards (inviter_id, rewarded_at DESC);

-- ───────────────────────── 버그 수정 (2026-12-23 전수 조사) ─────────────────────────
-- 세션 무효화: 비밀번호 변경/찾기·Google 연결 시 session_version을 올려
-- 옛 JWT(sv 클레임 불일치)를 거부한다.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 0;

-- 같은 행성으로 본인 로켓 2대 동시 항행 금지 (자기 경쟁 보상 파밍 방지).
-- 기존 중복 행이 있으면 인덱스 생성을 건너뛰어 스키마 재실행이 실패하지 않게 한다.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM missions
    WHERE status = 'enroute'
    GROUP BY user_id, body_id HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS missions_one_enroute_per_user_body_idx
      ON missions (user_id, body_id) WHERE status = 'enroute';
  END IF;
END $$;

-- 전초기지 단계 범위 보장 (기존 이상값이 있으면 건너뜀)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'claims_outpost_level_check')
     AND NOT EXISTS (SELECT 1 FROM claims
                     WHERE outpost_level < 0 OR outpost_level > 5) THEN
    ALTER TABLE claims ADD CONSTRAINT claims_outpost_level_check
      CHECK (outpost_level BETWEEN 0 AND 5);
  END IF;
END $$;

-- 스캔 세션 만료 정리/조회용
CREATE INDEX IF NOT EXISTS scan_sessions_expires_idx
  ON scan_sessions (expires_at);

-- 원자 처리 가드: 단일 CTE 문장에서 조건 실패 시 예외로 전체 롤백시킨다.
-- CAST('x' AS integer) 상수는 계획 단계 상수 폴딩으로 조건과 무관하게
-- 항상 예외가 나므로(실측 확인) 반드시 이 함수를 써야 한다.
CREATE OR REPLACE FUNCTION fl_fail(msg text) RETURNS integer
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%', msg USING ERRCODE = '22P02';
END $$;

-- ───────────────── 상용 고도화 (2026-12-23 기획 끝판 토론) ─────────────────
-- 1) 로켓 강화: +0~+10, 실패해도 단계 하락/파괴 없음 (확률 전부 공개).
ALTER TABLE user_rockets ADD COLUMN IF NOT EXISTS enhance_level integer NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_rockets_enhance_check')
     AND NOT EXISTS (SELECT 1 FROM user_rockets WHERE enhance_level < 0 OR enhance_level > 10) THEN
    ALTER TABLE user_rockets ADD CONSTRAINT user_rockets_enhance_check
      CHECK (enhance_level BETWEEN 0 AND 10);
  END IF;
END $$;
-- 강화 시도 기록: 멱등키 재시도 시 같은 결과를 반환한다 (재굴림 파밍 방지).
CREATE TABLE IF NOT EXISTS rocket_enhance_attempts (
  idempotency_key text PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES profiles(id),
  user_rocket_id uuid NOT NULL REFERENCES user_rockets(id),
  from_level    integer NOT NULL,
  to_level      integer NOT NULL,
  success       boolean NOT NULL,
  credits_cost  bigint NOT NULL,
  shards_cost   bigint NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rocket_enhance_attempts_user_idx
  ON rocket_enhance_attempts (user_id, created_at DESC);

-- 2) 탐사단(길드): 1인 1탐사단, 주간 활동 점수 합산 랭킹 + 탐사단 게시판.
CREATE TABLE IF NOT EXISTS guilds (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  emblem      text NOT NULL DEFAULT 'star',
  motto       text NOT NULL DEFAULT '',
  leader_id   uuid NOT NULL REFERENCES profiles(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- 이름 유일성은 아래 세계 분리 섹션에서 실월드만 적용한다 (테스트 동명 허용)
CREATE TABLE IF NOT EXISTS guild_members (
  user_id   uuid PRIMARY KEY REFERENCES profiles(id),
  guild_id  uuid NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  role      text NOT NULL DEFAULT 'member' CHECK (role IN ('leader','member')),
  joined_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guild_members_guild_idx ON guild_members (guild_id, joined_at);
CREATE TABLE IF NOT EXISTS guild_posts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id   uuid NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  author_id  uuid NOT NULL REFERENCES profiles(id),
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guild_posts_guild_idx ON guild_posts (guild_id, created_at DESC);

-- 3) 복귀 보상 판정용 마지막 활동 시각 (출석과 별개로 로그인/활동 시 갱신).
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS last_active_at timestamptz;

-- REVIEW100 카탈로그 밸런스: 지배되는 로켓 27종 최소 버프 (docs/review100/catalog-audit.md)
-- 같은 등급에서 더 싸면서 전 수치 우위인 대안이 있던 변형에 한 수치씩 개성을 부여한다.
UPDATE rocket_variants SET cooldown_hours = 0.4 WHERE id = 'rk_t1_01';
UPDATE rocket_variants SET race_speed_factor = 1.009, nominal_factor = 1.009 WHERE id = 'rk_t1_07';
UPDATE rocket_variants SET race_speed_factor = 1.008, nominal_factor = 1.008 WHERE id = 'rk_t1_08';
UPDATE rocket_variants SET propellant_factor = 0.972 WHERE id = 'rk_t1_10';
UPDATE rocket_variants SET race_speed_factor = 1.001, nominal_factor = 1.001, cooldown_hours = 0.4 WHERE id = 'rk_t1_11';
UPDATE rocket_variants SET cooldown_hours = 0.4 WHERE id = 'rk_t1_12';
UPDATE rocket_variants SET race_speed_factor = 1.008, nominal_factor = 1.008 WHERE id = 'rk_t1_14';
UPDATE rocket_variants SET race_speed_factor = 1.018, nominal_factor = 1.018 WHERE id = 'rk_t1_17';
UPDATE rocket_variants SET race_speed_factor = 1.018, nominal_factor = 1.018 WHERE id = 'rk_t1_19';
UPDATE rocket_variants SET race_speed_factor = 1.014, nominal_factor = 1.014 WHERE id = 'rk_t1_22';
UPDATE rocket_variants SET race_speed_factor = 1.027, nominal_factor = 1.027 WHERE id = 'rk_t1_23';
UPDATE rocket_variants SET cooldown_hours = 1.6 WHERE id = 'rk_t2_06';
UPDATE rocket_variants SET race_speed_factor = 1.112, nominal_factor = 1.112 WHERE id = 'rk_t2_14';
UPDATE rocket_variants SET race_speed_factor = 1.111, nominal_factor = 1.111 WHERE id = 'rk_t2_17';
UPDATE rocket_variants SET race_speed_factor = 1.114, nominal_factor = 1.114 WHERE id = 'rk_t2_18';
UPDATE rocket_variants SET race_speed_factor = 1.113, nominal_factor = 1.113 WHERE id = 'rk_t2_19';
UPDATE rocket_variants SET cooldown_hours = 2.6 WHERE id = 'rk_t3_07';
UPDATE rocket_variants SET race_speed_factor = 1.203, nominal_factor = 1.203 WHERE id = 'rk_t3_12';
UPDATE rocket_variants SET race_speed_factor = 1.203, nominal_factor = 1.203 WHERE id = 'rk_t3_14';
UPDATE rocket_variants SET durability_wear = 5 WHERE id = 'rk_t3_15';
UPDATE rocket_variants SET race_speed_factor = 1.196, nominal_factor = 1.196 WHERE id = 'rk_t3_16';
UPDATE rocket_variants SET race_speed_factor = 1.209, nominal_factor = 1.209 WHERE id = 'rk_t3_17';
UPDATE rocket_variants SET race_speed_factor = 1.282, nominal_factor = 1.282 WHERE id = 'rk_t4_01';
UPDATE rocket_variants SET propellant_factor = 0.973 WHERE id = 'rk_t4_03';
UPDATE rocket_variants SET propellant_factor = 1.039 WHERE id = 'rk_t4_08';
UPDATE rocket_variants SET race_speed_factor = 1.410, nominal_factor = 1.410 WHERE id = 'rk_t5_04';
UPDATE rocket_variants SET race_speed_factor = 1.418, nominal_factor = 1.418 WHERE id = 'rk_t5_10';
-- 망원경 유일 지배 해소: 같은 가격 2등급에 전 수치 열세였던 1등급 가격 인하
UPDATE telescope_defs SET craft_credits = 480, craft_shards = 48 WHERE id = 'scope_eye_ultra';

-- 우주정거장: 유저당 최대 6곳, 단계 1~5, 공개 목록, 선택한 정거장에서 발사 시 항행 단축.
-- 정거장은 탐사 영역(태양계·은하수·외부 은하·거대구조)별로 건설·표시되며,
-- 같은 영역 정거장에서만 그 영역 천체를 발사할 수 있다. 영역 도입 전
-- 정거장은 천구 좌표(RA/DEC) 기준이던 은하수 영역으로 이전한다.
CREATE TABLE IF NOT EXISTS space_stations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL REFERENCES profiles(id),
  name        text NOT NULL,
  motto       text NOT NULL DEFAULT '',
  level       int NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 5),
  region      text NOT NULL DEFAULT 'milkyway'
              CHECK (region IN ('solar','milkyway','galaxies','cosmic')),
  orbit_ra    numeric NOT NULL DEFAULT 0,
  orbit_dec   numeric NOT NULL DEFAULT 0,
  launches    int NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- 기존 라이브 DB 마이그레이션: 유저당 1개 제한 해제 + 선택(활성) 정거장 컬럼
ALTER TABLE space_stations DROP CONSTRAINT IF EXISTS space_stations_owner_id_key;
ALTER TABLE space_stations ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT false;
ALTER TABLE space_stations ADD COLUMN IF NOT EXISTS region text NOT NULL DEFAULT 'milkyway';
UPDATE space_stations SET region = 'milkyway'
  WHERE region NOT IN ('solar','milkyway','galaxies','cosmic');
DO $$ BEGIN
  ALTER TABLE space_stations ADD CONSTRAINT space_stations_region_check
    CHECK (region IN ('solar','milkyway','galaxies','cosmic'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS space_stations_owner_idx ON space_stations (owner_id, created_at ASC);
CREATE INDEX IF NOT EXISTS space_stations_owner_region_idx
  ON space_stations (owner_id, region, created_at ASC);
CREATE INDEX IF NOT EXISTS space_stations_region_level_idx
  ON space_stations (region, level DESC, created_at ASC);
-- 활성(선택) 정거장은 영역마다 한 곳씩: 다른 영역 선택이 서로를 끄지 않는다
DROP INDEX IF EXISTS space_stations_one_active_key;
CREATE UNIQUE INDEX IF NOT EXISTS space_stations_one_active_region_key
  ON space_stations (owner_id, region) WHERE is_active;
-- 이름 유일성은 아래 세계 분리 섹션에서 실월드만 적용한다 (테스트 동명 허용)
CREATE INDEX IF NOT EXISTS space_stations_level_idx ON space_stations (level DESC, created_at ASC);

-- 우주 유리병 편지: 유저가 던진 메모를 다른 유저가 랜덤 수신, 답장·신고·차단
CREATE TABLE IF NOT EXISTS space_notes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id    uuid NOT NULL REFERENCES profiles(id),
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 140),
  parent_id    uuid REFERENCES space_notes(id),
  recipient_id uuid REFERENCES profiles(id),
  status       text NOT NULL DEFAULT 'floating'
               CHECK (status IN ('floating','delivered','read','reported','removed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  read_at      timestamptz
);
CREATE INDEX IF NOT EXISTS space_notes_floating_idx
  ON space_notes (created_at) WHERE status = 'floating';
CREATE INDEX IF NOT EXISTS space_notes_recipient_idx
  ON space_notes (recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS space_notes_author_idx
  ON space_notes (author_id, created_at DESC);
CREATE TABLE IF NOT EXISTS space_note_reports (
  note_id     uuid NOT NULL REFERENCES space_notes(id),
  reporter_id uuid NOT NULL REFERENCES profiles(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (note_id, reporter_id)
);
CREATE TABLE IF NOT EXISTS space_note_blocks (
  blocker_id uuid NOT NULL REFERENCES profiles(id),
  blocked_id uuid NOT NULL REFERENCES profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);

-- ── 테스트/실계정 세계 분리 ──
-- 테스트 계정(@test.first-light.invalid)이 만든 정거장·탐사단·이론 천체는
-- 실계정 세계 목록에 나오지 않고, 이름 유일성도 세계별로 따로 적용된다.
ALTER TABLE celestial_bodies ADD COLUMN IF NOT EXISTS world_is_test boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS celestial_bodies_world_sector_idx
  ON celestial_bodies (world_is_test, sector_id, status);
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS world_is_test boolean NOT NULL DEFAULT false;
UPDATE guilds g SET world_is_test = (right(lower(p.email), 25) = '@test.first-light.invalid')
  FROM profiles p WHERE p.id = g.leader_id
    AND g.world_is_test <> (right(lower(p.email), 25) = '@test.first-light.invalid');
DROP INDEX IF EXISTS guilds_name_lower_key;
DROP INDEX IF EXISTS guilds_world_name_lower_key;
-- 실월드만 이름 유일. 테스트 월드는 체험자끼리 동명을 허용해 409 충돌을 없앤다.
CREATE UNIQUE INDEX IF NOT EXISTS guilds_real_name_lower_key
  ON guilds (lower(name)) WHERE NOT world_is_test;
ALTER TABLE space_stations ADD COLUMN IF NOT EXISTS world_is_test boolean NOT NULL DEFAULT false;
UPDATE space_stations st SET world_is_test = (right(lower(p.email), 25) = '@test.first-light.invalid')
  FROM profiles p WHERE p.id = st.owner_id
    AND st.world_is_test <> (right(lower(p.email), 25) = '@test.first-light.invalid');
DROP INDEX IF EXISTS space_stations_name_lower_key;
DROP INDEX IF EXISTS space_stations_world_name_lower_key;
CREATE UNIQUE INDEX IF NOT EXISTS space_stations_real_name_lower_key
  ON space_stations (lower(name)) WHERE NOT world_is_test;

-- 테스트 계정 60분 비활성 TTL 정리 대상 조회용 부분 인덱스
CREATE INDEX IF NOT EXISTS profiles_test_cleanup_idx
  ON profiles ((COALESCE(last_active_at, last_login_at, created_at)))
  WHERE right(lower(email), 25) = '@test.first-light.invalid';

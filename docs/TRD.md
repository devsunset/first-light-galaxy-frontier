# TRD — FIRST LIGHT: GALAXY FRONTIER

버전: 0.2 (2026-12-23) · 전면 재검토

## 0. 재검토의 출발점: 비활성 일시정지는 탈락 사유

v0.1의 Supabase는 무료 티어가 **1주 비활성 시 프로젝트를 일시정지**한다.
유저가 뜸한 초기 서비스에서 어느 날 갑자기 전체가 멈추고,
운영자가 대시보드에서 수동 복구해야 하는 구조는 쓰지 않는다.
이 기준으로 DB·백엔드 후보를 NoSQL까지 포함해 다시 심사했다.

심사 기준: ① 비활성 시 수동 복구가 필요한가 ② 거래·보상 원장의 트랜잭션 보장
③ 무료 한도 ④ 인증·실시간·스토리지 포함 여부 ⑤ 상업 사용 가능 여부 ⑥ 탈출 비용.

## 1. DB·백엔드 후보 전면 비교

| 후보 | 종류 | 무료 한도 (확인 시점) | 비활성 시 | 판정 |
|---|---|---|---|---|
| **Neon** | Postgres + Auth + Storage + Functions | DB 1GB/프로젝트, 100 CU-시간/월, egress 5GB, Auth 60k MAU, 스토리지 5GB, 함수 100만 호출 | 컴퓨트만 잠들고 **다음 쿼리에 수백 ms 내 자동 기상**. 프로젝트 일시정지 없음 | **채택 (1안)** |
| Cloudflare D1 | SQLite (SQL) | 총 5GB(DB당 500MB), 읽기 500만 행/일, 쓰기 10만 행/일, egress 무료 | 일시정지 없음 | 2안 (단일 벤더 구성) |
| Firestore (Firebase) | NoSQL 문서 | 1GiB, 읽기 5만/일, 쓰기 2만/일, Auth 5만 MAU | 일시정지 없음 | 보류 (아래 사유) |
| Convex | NoSQL 문서 + 실시간 함수 | DB 0.5GB, DB I/O 1GB/월, egress 1GB/월, 함수 100만 호출 | 일시정지 규정 없음 | 보류 (아래 사유) |
| MongoDB Atlas M0 | NoSQL 문서 | 512MB, 100 ops/초 | **30일 무접속 시 일시정지** | 탈락 |
| Turso | SQLite (libSQL) | 5GB, 읽기 5억 행/월, 쓰기 1,000만 행/월 | **10일 비활성 시 아카이브**, 수동 해제 | 탈락 |
| Supabase | Postgres + Auth + Realtime | DB 500MB, MAU 5만, egress 5GB | **1주 비활성 시 일시정지** | 탈락 |
| Appwrite Cloud | BaaS (TablesDB) | MAU 7.5만, 읽기 50만/월 | **1주 비활성 시 일시정지**, 90일 후 삭제 | 탈락 |
| Nhost | Postgres + GraphQL | DB 1GB, 유저 무제한 | **1주 비활성 시 일시정지** | 탈락 |
| TiDB Cloud Starter | MySQL 호환 분산 SQL | 행 저장 25GiB, 2.5억 RU/월 | 스케일 투 제로 | 보류 (과한 규모, 인증·실시간 별도, 유료 전환 비용 큼) |
| CockroachDB Basic | 분산 SQL | 구 무료 티어 10GiB·5,000만 RU | — | 탈락 (신규 조직 무료 티어 종료 정황, 디렉터리 정보와 불일치) |

한도는 2026-12-23 확인 시점 기준이며 바뀔 수 있다. 출시 직전 재확인 필수.
itsfree.dev의 목록은 출발점으로만 쓰고, 핵심 후보는 제공자 공식 문서로 교차 확인했다.
디렉터리에 남아 있지만 실제로는 종료된 무료 티어(CockroachDB 등)가 있어 주의가 필요하다.

### 1.1 NoSQL을 채택하지 않은 이유

NoSQL 후보(Firestore·Convex·MongoDB)도 진지하게 검토했지만 이 제품의 데이터는
본질적으로 관계형이다: 유저-인벤토리-장비, 행성-탐사권-거래-원장, 임무-보상 지급.
거래 체결, 보상 중복 지급 방지, 잔액 차감은 다중 레코드 원자성이 핵심이라
관계형 트랜잭션이 가장 단순하고 안전하다.

- Firestore: 인증·실시간은 좋지만 읽기 5만/일 한도가 거래소·카탈로그 조회에 금방 닿고,
  Cloud Functions·Storage는 유료(Blaze) 전환이 필요해 "무료로 시작" 전제가 깨진다.
  쿼리·인덱스 제약도 랭킹·필터·가격 히스토리에 불리하다.
- Convex: 실시간 반응형 쿼리는 매력적이나 DB 0.5GB에 인덱스까지 포함되고
  I/O·egress 각 1GB/월로 한도가 좁으며, 전용 데이터 모델이라 탈출 비용이 크다.
- MongoDB Atlas: 비활성 일시정지로 탈락.

대신 Postgres의 **JSONB**로 NoSQL의 유연성을 흡수한다:
NASA 원본 레코드, 장비 속성, 이벤트 페이로드, 임무 조건은 JSONB로 저장하고
핵심 관계(소유·거래·원장)만 정규화한다. SQL의 안전성과 문서 모델의 유연성을 같이 쓴다.

### 1.2 최종 스택

| 역할 | 서비스 | 무료 한도 | 비고 |
|---|---|---|---|
| 프론트·CDN·DNS | Cloudflare Pages | 정적 자산 무료·무제한 | 상업 사용 가능 |
| API 게이트웨이 | Cloudflare Workers | 일 10만 요청, CPU 10ms | 얇게 유지, 로직은 DB 트랜잭션 |
| DB·인증·스토리지 | **Neon** | 위 표 참조 | 비활성 일시정지 없음 |
| 실시간 피드 | Cloudflare Durable Objects (WebSocket) | Workers 무료 한도 내 | 거래소·발견 피드 룸 단위. 초기엔 폴링+캐시로 시작 가능 |
| 캐시 | Cloudflare KV | 읽기 10만/일, 쓰기 1,000/일, 1GB | 카탈로그·랭킹 캐시 |
| 배치·동기화·백업 | GitHub Actions | 공개 레포 무료, 비공개 월 2,000분 | NASA 주간 동기화 |
| 이메일 | Resend | 월 3,000통, 일 100통 | 인증·알림 |
| 분석 | PostHog + Cloudflare Web Analytics | 이벤트 100만/월 | 퍼널·리텐션 |
| 에러·가동 | GlitchTip, UptimeRobot, healthchecks.io | 각 무료 티어 | 한도 사용률 알림 포함 |
| AI 텍스트 | Cloudflare Workers AI | 일 10,000 Neurons | 탐사 일지 장식용, 템플릿 폴백 |
| 날씨 (v2) | Open-Meteo | 키 없이 무료 (비상업 조건 확인 필요) | 오늘 밤 내 하늘 구름량 |

2안(전부 Cloudflare): Pages + Workers + D1 + KV + Durable Objects + WorkOS AuthKit
(AuthKit은 100만 MAU까지 무료). 단일 벤더, 콜드스타트 없음이 장점이고,
SQLite 제약과 인증 분리, 일 단위 행 한도 하드 실패가 단점이다.
Neon의 CU-시간·egress 한도가 먼저 닿는 상황이 오면 이쪽으로 이전을 검토한다.
Postgres 스키마를 표준 SQL로 유지하면 이전 비용을 낮출 수 있다.

채택하지 않은 것: Vercel Hobby(비상업 전용), Render 무료(슬립),
무료 AI 이미지 API(권리·가용성), 별도 인증 서비스(1안에서는 Neon Auth로 충분).

## 2. 아키텍처

```mermaid
flowchart LR
    U[브라우저 PWA<br/>React + Three.js] --> CF[Cloudflare Pages<br/>정적 자산·CDN]
    U --> W[Workers API<br/>인증 검증·레이트리밋]
    W --> NEON[(Neon Postgres<br/>트랜잭션·JSONB)]
    U -->|Neon Auth 로그인| NEON
    W --> DO[Durable Objects<br/>실시간 피드 룸]
    DO --> U
    GA[GitHub Actions<br/>동기화·백업] --> NASA[NASA Exoplanet Archive TAP]
    GA --> GAIA[ESA Gaia Archive TAP]
    GA --> NEON
    GA --> KV[KV 카탈로그 캐시]
```

원칙: 읽기는 CDN/KV 캐시, 쓰기는 Postgres 트랜잭션, 판정은 서버에서.
Neon 컴퓨트가 잠든 상태의 첫 쿼리는 수백 ms 지연이 있을 수 있으므로,
첫 화면은 정적 카탈로그로 먼저 그리고 개인 데이터는 뒤따라 붙인다.

## 3. 데이터 파이프라인 (실제 천문 데이터)

- NASA Exoplanet Archive TAP에서 `pscomppars`(행성당 1행) 주간 동기화.
- ESA Gaia는 밝은 별 선별분과 행성 모항성만. 전체 카탈로그는 가져오지 않는다.
- 신규 행성은 미공개 풀에 넣고 시즌 이벤트 후보로 표시. 공개는 운영자 승인.
- 결측값은 NULL 유지, UI에서 "미측정". 단위 변환은 한 곳에서만, 원본도 JSONB 보관.
- 희귀도 산식은 버전 관리. 변경 시 전체 재계산 + 공지.
- 동기화 실패 시 이전 스냅샷 유지 + healthchecks.io 알림.

## 4. 데이터 모델 (v0.2 확장)

```
profiles          id, nickname, level, created_at
celestial_bodies  id, source, source_id, name, host_name, ra, dec,
                  distance_ly, radius_earth, mass_earth, orbital_period_days,
                  eq_temp_k, discovery_year, discovery_method,
                  rarity_score, rarity_tier, sector_id, status,
                  visual_seed, raw_json(JSONB), synced_at
sectors           id, name, theme, unlock_telescope_tier, center_ra, center_dec
discoveries       body_id(PK), discoverer_id, discovered_at, method, signal_trace(JSONB) -- append-only
claims            body_id(PK), owner_id, claimed_at, winning_mission_id, version, status,
                  outpost_level, nickname_by_owner
wallets           user_id, credits, data_shards
ledger            id, user_id, currency, delta, reason, ref_id, created_at
listings/offers/trades   거래소 (가격, 상태, 수수료, 히스토리)
scan_sessions     id, user_id, sector_id, telescope_snapshot(JSONB), result, status
energy            user_id, current, max, last_refill_at

-- v0.2 신규: 장비·보상
telescopes        user_id, tier, equipped_loadout(JSONB)
item_defs         id, kind(part|consumable|material|collectible|blueprint),
                  name, tier, slot, effects(JSONB), stackable
inventory         user_id, item_id, quantity, obtained_at, source
equipment         id, user_id, item_id, level, equipped_slot
attendance        user_id, date, streak_count, total_count, reward_claimed
missions          id, period(daily|weekly|season), condition(JSONB), reward(JSONB)
mission_progress  user_id, mission_id, progress, completed_at, reward_claimed
reward_grants     id, user_id, source, payload(JSONB), granted_at,
                  idempotency_key(UNIQUE)   -- 보상 중복 지급 방지
expeditions       id, user_id, sector_id, drone_item_id, returns_at, status, loot(JSONB)
```

핵심 제약:

- `claims.body_id` PK: 한 행성의 탐사권은 동시에 한 명만.
- 보상 지급은 `reward_grants.idempotency_key` 유니크 제약으로 중복을 원천 차단.
  출석·임무 완료·거래 체결 모두 단일 트랜잭션으로 처리한다.
- 장비 효과는 스캔 시작 시점 스냅샷으로 고정해 중간 교체 어뷰징을 막는다.
- 모든 화폐·아이템 변동은 원장/이력에 남긴다.

## 5. API (Workers 게이트웨이)

```
GET  /api/catalog/sectors, /api/catalog/bodies?sector=   (KV 캐시)
GET  /api/bodies/:id
POST /api/scan/start | /api/scan/complete                (서버 판정)
GET  /api/me/collection | /api/me/inventory | /api/me/telescope
POST /api/equipment/equip | /api/equipment/upgrade | /api/equipment/dismantle
POST /api/attendance/check-in                            (멱등)
GET  /api/missions | POST /api/missions/:id/claim        (멱등)
POST /api/market/listings | /api/market/listings/:id/buy
POST /api/market/offers | /api/market/offers/:id/accept
GET  /api/market/history/:bodyId | /api/rankings | /api/feed
POST /api/expeditions | POST /api/expeditions/:id/collect (v2)
```

인증은 Neon Auth JWT를 Workers에서 검증. 쓰기 API는 레이트리밋 + 멱등 키 + 감사 로그.

## 6. 보안·어뷰징

- DB 접근은 Workers/배치만. 클라이언트 직접 쿼리 금지 (Data API를 열 경우 RLS 필수).
- 발견 판정, 보상 지급, 거래 체결은 전부 서버 트랜잭션.
- 출석·임무 보상 파밍 방지: 계정 연령 조건, 기기·IP 신호, 보상 상한, 이상 패턴 탐지.
- 자전거래 탐지, 닉네임·별명 필터링, Turnstile 봇 차단.
- 백업: 주간 DB 덤프를 외부에 보관. 무료 티어 자동 백업만 믿지 않는다.

## 7. 용량·비용 계획

무료 한도에서 먼저 닿는 순서 (추정): Neon egress 5GB/월 → CU-시간 100/월 →
Workers 일 10만 요청 → DB 1GB. 카탈로그 CDN 캐싱, 피드 폴링 간격 조절,
이벤트 로그 집계·아카이브로 늦춘다.

| 신호 | 조치 | 예상 비용 |
|---|---|---|
| Neon 한도 70% 근접 | Neon Launch(사용량 과금, 최소 없음) | CU-시간당 $0.106, 스토리지 GB당 $0.35 수준 |
| Workers 일 요청 8만 근접 | Workers Paid | 월 $5부터 |
| 실시간 피드 부하 증가 | Durable Objects 확장 또는 Upstash 도입 | 사용량 과금 |
| 이메일 일 100통 근접 | Resend 유료 | 월 $20부터 |

한도 사용률 70%에서 운영자 알림. "어느 날 갑자기 멈추는" 상황만은 만들지 않는다.
도메인 비용과 결제 수수료는 무료 스택과 별개다.

## 8. 구현 순서

1. 데이터 파이프라인 (NASA 동기화 → 카탈로그 → 섹터 구성)
2. 읽기 전용 성도 + 행성 상세 (로그인 없이 구경)
3. Neon Auth 로그인 + 스캔/발견 루프 + 탐사 기록 카드
4. 망원경·인벤토리·출석·일일 임무·보상 지급
5. 거래소 + 원장 + 가격 히스토리
6. 랭킹·피드·공유 카드·분석·모니터링·어뷰징 탐지
7. 시즌 이벤트, 경매, 탐사대·공동 간섭계, 드론 원정 (v2)

## 9. 3차 검토 반영 — 부하·경합·복구

- DAU 1,000까지 무료 구성 목표, DAU 5,000에서 Workers Paid + Neon Launch 전환.
  전제: 유저당 쓰기 API 약 30회/일, 카탈로그·랭킹 KV 캐시, 피드 30초 폴링 기본.
- 실시간 WebSocket은 거래소 화면 시청자에게만 룸 연결한다.
- Neon 콜드 스타트는 정적 카탈로그 선렌더 + 스켈레톤으로 흡수한다.
  건강 체크 핑으로 컴퓨트를 깨워 두지 않는다 (CU-시간 낭비).
- 동시 발견 경합은 claims PK 트랜잭션으로 판정하고, 패자에게 위로 보상을 준다.
- 분기 1회 백업 복구 리허설. 표준 SQL 유지로 DB 이전 경로 확보.

## 10. 실제 데이터 연동 체크리스트 (구현 시 필수)

- [ ] NASA TAP ADQL 쿼리: pscomppars에서 pl_name, hostname, sy_dist, pl_rade,
      pl_bmasse, pl_orbper, pl_eqt, disc_year, discoverymethod, ra, dec 조회
- [ ] 오차 컬럼(pl_radeerr1/2 등)과 추정 플래그 함께 저장
- [ ] Gaia TAP: 모항성·밝은 별 선별 조회 (위치, 거리, 색지수)
- [ ] 단위 변환 단일 지점: 파섹→광년 (×3.26156), 원본 값 병행 보관
- [ ] 주간 동기화 잡 + 실패 시 이전 스냅샷 유지 + 상태 공개
- [ ] 신규 행성 감지 → 미공개 풀 → 운영자 승인 → 심우주 속보
- [ ] 카드에 출처(NASA Exoplanet Archive / ESA Gaia)·동기화일·추정 여부 표기

## 11. 로켓 항행·도착 판정 기술 설계

### 상태머신
- claim: undiscovered → discovered_unclaimed → contested → claimed
- mission: prepared → enroute → arrived_won | arrived_lost | recalled | failed
- 패배 미션도 강제 취소하지 않는다. 도착 시 arrived_lost + 위로 보상.

### 도착 판정 (서버 권위)
- 단일 트랜잭션: claim 행 SELECT FOR UPDATE → owner IS NULL 조건 CAS 업데이트.
- 승자는 처리 순서가 아니라 eta_at 최솟값. 장애로 밀려도 eta 순 재처리로 공정성 재현.
- arrival_attempts(mission_id UNIQUE)로 중복 도착 처리 멱등화.
- 발사 API idempotency_key + (user_id, key) UNIQUE, 로켓 잠금과 미션 생성 원자화.
- 클라이언트 입력은 body_id, rocket_id, idempotency_key뿐. ETA는 서버 계산.

### 항행 공식과 스냅샷
duration_h = soft_cap(1.6 × distance_ly^0.6 / race_speed_factor, 168h)
발사 시 distance/speed/formula_version/eta_at 스냅샷 고정.
데이터 동기화·밸런스 패치가 항행 중 ETA를 바꾸지 못한다.

### 스케줄러 (무료 티어)
DB가 곧 큐. Workers Cron 1분 배치(eta 도래분, SKIP LOCKED, 최대 100건)
+ 조회 시점 lazy settlement(주 판정 경로) + GitHub Actions는 동기화/백업 전용.
부분 인덱스 (eta_at) WHERE status='enroute'.

### 데이터 모델 추가
discoveries(body_id PK, discoverer_id, discovered_at, method, signal_trace JSONB) -- append-only
claims(body_id PK, owner_id, claimed_at, winning_mission_id, version, status)
rocket_defs / user_rockets / missions(스냅샷·멱등키 포함)
mission_events / arrival_attempts / race_feed_events(outbox)

### 실시간 피드
진행률은 클라이언트 보간(서버 부하 0), 순위는 eta 정렬 쿼리 1회,
이벤트는 15~30초 폴링+ETag, 핫 행성만 Durable Object WebSocket.

### 치팅/장애
시계 조작 무효(서버 now만 사용), 부품 교체 무효(스냅샷),
동시 항행 3건 제한, rate limit, 이벤트 로그로 상태 재구성,
동시 도착 100건 경합 테스트를 QA 게이트로 둔다.

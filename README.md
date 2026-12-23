# FIRST LIGHT: GALAXY FRONTIER

실제 외계행성 데이터 기반 우주 탐험 서비스.
발견(First Light)은 명예로 영구 기록되고, 로켓 경주에서 먼저 도착(First Step)해야 탐사권을 확보한다.

## 구조

- `docs/` — PRD, TRD, DESIGN, REVIEW-30, FINAL-REVIEW, ITERATIONS
- `pipeline/sync_nasa.py` — NASA Exoplanet Archive TAP(pscomppars) 주간 동기화
- `data/catalog.json` — 생성된 행성 카탈로그 (결측값 NULL 유지, 희귀도 산식 v1)
- `.github/workflows/sync.yml` — 주간 자동 동기화

## 데이터 원칙

- 실제 관측 데이터만 사용. 결측값은 "미측정"으로 표기하고 지어내지 않는다.
- 파섹→광년 변환은 `pipeline/sync_nasa.py`의 `pc_to_ly()` 한 곳에서만.
- 행성 비주얼은 데이터 기반 상상도이며, 행성명 해시 시드로 고정된다.
- 신규 행성은 미공개 풀에 들어가고 운영자 승인 후 공개된다. (구현 예정)

## 스택 (TRD 참조)

React + Three.js PWA / Cloudflare Pages·Workers·KV / Neon Postgres+Auth / GitHub Actions

## 백엔드 (MVP 구현 완료)

- `db/schema.sql` — Postgres 스키마 (profiles, celestial_bodies, discoveries
  append-only, claims, rocket_defs/user_rockets, missions, mission_events,
  arrival_attempts, wallets, ledger, item_defs/inventory, attendance,
  reward_grants 멱등키, scan_sessions). 재실행 가능(멱등).
- `api/worker.js` — Cloudflare Workers 단일 파일 API. 빌드 도구 없음.
  - 인증: 자체 인증으로 단순화 (TRD의 Neon Auth 대신). PBKDF2 해시 +
    JWT HS256 HttpOnly 쿠키. `POST /api/auth/signup|login|logout`,
    `GET /api/auth/me`
  - 게임: `POST /api/scan`, `POST /api/discover`, `GET /api/rockets`,
    `POST /api/launch`(멱등키, ETA 서버 계산·스냅샷), `GET /api/missions`
    (조회 시 lazy settlement), `GET /api/planets/:id`,
    `GET /api/leaderboard`, `POST /api/attendance`, `GET /api/inventory`,
    `GET /api/health`
  - 플레이테스트 20인 회의 개선 (docs/PLAYTEST-20.md, 스키마 변경 없음):
    첫 항행 훈련 부스트(계정 첫 발사 최대 30분, 서버 판정·`training_boost`),
    일일 관측 과제 3종(`GET /api/daily`, `POST /api/daily/claim`,
    reward_grants 멱등키), 발견 보상 크레딧 등급 제곱 비례(G1 15~G10 600),
    랭킹 등급 가중 점수(보유 등급 제곱 합산, 이론 천체 절반, `score`),
    수집률(`GET /api/my/summary`의 `collection`: 실측 카탈로그 대비
    발견/보유·등급별), 신호 과학 단서 상시 공개, 공유 카드,
    "탐사대 최초 포착" 표기+실제 발견 연도 병기.
  - 심우주 이벤트: `GET /api/events`(티켓/천장/확률표/이력),
    `POST /api/events/draw`(멱등키, 서버 RNG). 현금 뽑기 없음 — 티켓은
    가입 3장 + 발견/출석/도착 시 1장, 하루 1회 무료 기회. 확률 공개
    (일반 55/희귀 30/에픽 12/전설 3), 천장 에픽 이상 15회·전설 40회 보장.
  - 카탈로그: 로켓 변형 100종(6등급 내 변형, 등급 역전 없음·캡 1.52,
    전설은 이벤트 보상 전용)과 아이템 100종(기존 6종 포함).
    `GET /api/catalog/rockets|items`(게스트 조회 가능, 로그인 시 보유 수량),
    제작은 `POST /api/rockets/craft`에 `variant_id` 지정. 에픽/전설 이벤트
    추첨 시 보너스 로켓 확률 지급(에픽 10%·전설 50%). 시드는
    `pipeline/gen_catalog.py`가 결정적으로 생성해 `db/schema.sql` 마커 구간과
    `web/data/catalog.json`(게스트 폴백)에 쓴다. 프론트 도감 화면 `#/catalog`.
  - DB 접속: `@neondatabase/serverless` 없이 Neon SQL-over-HTTP를 fetch로
    직접 호출. 배치 쿼리는 단일 트랜잭션.
  - 도착 판정: eta_at 최솟값 승리, claims CAS, arrival_attempts 처리 잠금,
    reward_grants 멱등키로 보상 중복 방지. 패배 보상(추진제 환급 등) 포함.
- `web/_worker.js` — `api/worker.js`의 복사본. Pages 고급 모드에서
  `/api/*`를 처리하고 나머지는 정적 자산으로 폴백한다.
  **api/worker.js를 수정하면 반드시 다시 복사할 것:** `cp api/worker.js web/_worker.js`
- `api/test.mjs` — 핵심 로직 단위 테스트 (`node api/test.mjs`)
- `pipeline/import_catalog.py` — 카탈로그 → celestial_bodies 임포트

프론트(`web/index.html`)는 로그인 시 실제 API로 스캔/발견/발사/도착을
수행하고, 게스트는 기존 데모(가속 토글 포함)를 유지한다.

### 신호 등급 발생 확률

희귀 행성은 희소하게 나온다. 스캔 신호는 등급(1~10) 목표 가중치로 먼저
굴린 뒤 그 등급 후보 중에서 뽑는다 (`api/worker.js`의
`signalGradeWeights`, 프론트 게스트 데모도 같은 수치 미러).
신호 1개당 확률 (섹터 1 기준):

| 등급 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| 기본 망원경 | 31% | 25% | 18% | 12% | 7.5% | 4% | 1.5% | 0.6% | 0.25% | 0.15% |
| 최고 망원경 | 16% | 19% | 19% | 15% | 11% | 9.2% | 6% | 3% | 1.2% | 0.6% |

기본 망원경은 7등급 이상 2.5%, 10등급 0.15%(신호 5개 스캔 기준 약
130회 스캔에 1회). 중간 망원경은 `grade_bias`(1~5)에 비례해 보간되고,
섹터가 깊어질수록 7등급 이상 가중치에 최대 ×1.5 보너스가 붙는다.
7등급 이상 발견 시 폭죽·금색 배너·등급 스탬프 축하 연출이 나오고,
발견자 윈도우 카운트다운과 빠른 로켓/제작/텔레포트 코어 안내가 뜬다.
축하 사운드는 기본 무음, 토글로 켤 수 있다.

### 배포 절차

1. Neon 프로젝트 생성 (리전: Singapore, Auth/Storage는 사용하지 않음)
2. 스키마 적용: `psql "$DATABASE_URL" -f db/schema.sql`
3. 카탈로그 임포트:
   `pip install "psycopg[binary]"` 후
   `DATABASE_URL=... python3 pipeline/import_catalog.py`
4. Cloudflare Pages 프로젝트 환경변수(Production)에 시크릿 등록:
   `DATABASE_URL`, `JWT_SECRET` (긴 랜덤 문자열)
5. `cp api/worker.js web/_worker.js` 후 `web/` 전체를 Pages에 배포
6. 확인: `GET /api/health` → `{"db":"ok"}` 이면 연결 성공
7. (선택) 도착 정산 크론이 필요하면 `api/wrangler.toml`로 독립 Worker를
   배포한다. 없어도 조회 시점 lazy settlement로 판정은 정확하다.

시크릿 값은 코드/문서/채팅에 넣지 않는다. 환경변수로만 주입한다.

### 상용앱 마감 (2026-12-23)

- **PWA**: `web/manifest.webmanifest` + `web/sw.js`(오프라인 캐시, API 제외) +
  아이콘 192/512/maskable/apple-touch. 홈 화면 설치 배너와 설정의 설치 버튼.
- **온보딩**: 첫 방문 5단계 스포트라이트 튜토리얼(탐사→조준→포착→발사→일일 루프),
  건너뛰기·다시 보기(도움말/설정) 지원.
- **사운드·햅틱**: WebAudio 합성 효과음(클릭/조준 고정/포착/발견/실패/발사/도착/보상),
  배경 앰비언트 패드, 진동 피드백. 전부 설정 토글, 기본 효과음·음악 꺼짐.
- **상태 화면**: 부팅 스켈레톤, 오프라인 배너+자동 복구 안내, GET 재시도,
  상점 스켈레톤/에러 재시도.
- **약관·개인정보**: 한/영 전문 모달, 로그인·도움말·설정·상점 푸터에서 진입.
- **공유/SEO**: OG·Twitter 메타, canonical, JSON-LD, `assets/og-image.jpg`.
- **리텐션 표면**: 탐사 첫 화면 "오늘의 탐사" 스트립(일일 과제 진행·무료 이벤트·
  시즌 종료 카운트다운·초대), 랭킹 시즌 카운트다운 칩.
- **코스메틱 상점** (`#/shop`, `GET /api/shop`): 행성 테마 4·로켓 스킨 4·칭호
  프레임 4 = 12종. 크레딧(게임에서 번 재화)으로 실제 구매·장착·해제되며
  장착이 화면에 즉시 반영된다. **속도·성능·발견 확률은 판매하지 않는다.**
  프리미엄 재화(노바)와 결제는 아직 붙어 있지 않으며 "준비 중"으로 표시한다.
- **시즌패스**: 이번 주 활동 점수(발견 10·선착 25·확보 점수)로 무료 트랙
  5단계 실제 수령(멱등). 프리미엄 트랙은 상품 구성만 공개하고 "준비 중".
- **초대 보상**: 가입 시 초대 코드 발급, `?ref=FL-XXXXXX` 링크로 가입하면
  초대자 +800 크레딧·티켓 2장, 피초대자 +500 크레딧·티켓 1장 (1회, 멱등).

스키마 변경(멱등, 배포 전 적용 필수): `user_cosmetics`,
`profiles.cosmetics_equipped`, `profiles.invite_code`(유일 인덱스),
`profiles.invited_by`, `invite_rewards`.

# FIRST LIGHT API/서버 영역 QA (2026-12-24)

방법
- 라이브(https://first-light-galaxy-frontier.pages.dev) 게스트 실호출: 라우터 전 엔드포인트
  104개 + 경계 케이스 15개 = 119건. 본문 `{}` 기준. 1차 파이썬 호출에서 연결 끊김 27건이
  있었으나(무작위 엔드포인트, 대형 응답 절단 포함) curl 재호출에서 전부 정상 응답해
  서버 결함이 아닌 측정 환경 네트워크 문제로 판정.
- 코드 전수 대조: 핸들러 99개 인증 방식, SQL 보간 지점, 재화 차감 가드, 멱등키,
  프론트 호출 경로 vs 라우터.
- DB 스키마 대조: 테이블 50개 전부 워커에서 참조됨. INSERT 컬럼·UPDATE SET 컬럼을
  스키마(CREATE+ALTER) 컬럼과 자동 대조해 불일치 0건. DB 함수
  (buy_rocket_listing/buy_planet_listing/accept_planet_offer/commit_event_draw/fl_fail) 존재 확인.
- 단위 테스트: `node api/test.mjs` 160개 통과 (수정 전후 모두).

라이브 결과 요약 (119건, 5xx 0건)
- 200: 23 (게스트 공개 조회) / 401: 80 (로그인 필요·토큰 오류) / 410: 4 (이메일 로그인 종료)
- 404: 8 (없는 행성·유저·경로·잘못된 메서드) / 400: 4 (페이지네이션·기간·신고 입력 검증)

## 영역별 판정

| 영역 | 엔드포인트 | 판정 | 근거 |
|---|---|---|---|
| 헬스/설정 | GET health, config | pass | db ok, formula_version 반환. config는 공개 클라이언트 ID만 |
| 인증 | google, logout, me, signup/login/forgot/change-password(410) | partial | 게스트 401/410 정상, 잘못된 Bearer·쿠키 401. Google RS256 iss/aud/exp/email_verified 검증, JWT HS256+exp+session_version 대조 코드 확인. 로그인 성공 E2E는 blocked(실계정). 로그아웃은 쿠키만 지우고 토큰 자체는 만료 전까지 유효(아래 partial) |
| 스캔/발견 | scan, discover | partial | 게스트 401. 세션 고정·리롤 방지, 에너지 차감+시도 기록 단일 문장 원자 처리, attempt_key 재사용 차단 코드 확인. 실제 포착 E2E blocked |
| 로켓/발사/미션 | rockets, craft, enhance, launch, missions, my/*, nickname, planets/:id, outpost 3종, teleport buy/use | partial | 게스트 401, 없는 행성 404. 차감 전부 잔액 가드+CTE 원자 처리, fl_fail 롤백 패턴, 도착 정산 CAS+잠금+멱등 보상 코드 확인. 로그인 E2E blocked. 행성 상세 게스트 조회는 실존 행성 ID를 게스트 경로로 얻을 수 없어 404 경로만 실측 |
| 거래소 | market/rockets CRUD·buy, market/planets CRUD·buy, offers 5종, planets/:id/trades | partial | 게스트: 목록 200, 변경 401, 없는 행성 거래내역 404. 가격 범위 검증, DB 함수 원자 거래, 정렬 화이트리스트, limit 음수 400 실측. 실제 거래 E2E blocked |
| 경제/보상 | shop, pass/claim, onboarding(+claim), comeback/claim, attendance(+calendar), daily(+claim), achievements(+claim), events(+draw), refine, inventory, items use/equip/unequip, telescopes 3종, title, catalog 2종 | partial | 게스트: shop·weekly-event·telescopes·catalog 200, 나머지 401. 보상 멱등키 전부 결정적(날짜/단계 포함)이라 중복 수령 불가 코드 확인. refine 결함 수정(아래). 실제 수령 E2E blocked |
| 소셜 | users/:id, follow, guestbook, notes 7종, guilds 7종, stations 4종, season/division, guilds/goal, collection/sets, leaderboard, notifications 2종 | partial | 게스트 공개 조회 200(실존 유저 프로필 포함, 이메일 등 개인정보 미노출 확인), 변경 401. 랭킹 period/limit 검증 400 실측. 쪽지·방명록·길드 글 입력 검증 코드 확인. 로그인 E2E blocked |
| 신고 | reports POST(게스트 가능), GET(관리자), mine, :id GET/POST/DELETE | partial | 게스트 빈 본문 400, 관리자 목록·수정·삭제 게스트 401, 본인 목록 401. requireAdmin·본인/관리자만 상세(남의 신고 404) 코드 확인. 실제 접수·처리 E2E는 데이터 오염 방지를 위해 미실행(blocked) |
| 설정/프로필 | settings GET/PUT, profile/name | partial | 게스트 401. sanitizeSettings·예약명·길이 검증 코드 확인 |
| 라우터/공통 | 없는 경로, 잘못된 메서드, 비UUID 경로, OPTIONS, 깨진 JSON, 배열 본문, 거대 본문 | pass | 404 not_found JSON, OPTIONS 204(CORS는 자기 오리진만), 깨진 본문은 {}로 정규화돼 인증 단계에서 401, 거대 본문은 검증에서 400. 수정 후 64KB 초과 본문은 413 |

## 수정한 결함 (api/worker.js = web/_worker.js 동일 반영, 미배포)

1. **정제(refine) 일일 상한 동시성 우회 + 원장 누락** — 상한 검사(조회)와 지갑 변경이
   분리돼 있어 동시 요청이 상한을 함께 통과할 수 있었고, 사용 기록 삽입 실패를
   `.catch(() => {})`로 삼켜 사용량이 누락될 수 있었다. 또 지갑 변경이 ledger에
   남지 않았다. 지갑 변경·상한 재검사·사용 기록·원장(크레딧/추진제)을 단일 CTE
   문장으로 묶어 원자화. 실패 시 상한 도달/잔액 부족을 구분해 안내.
2. **요청 본문 크기 무제한** — readJson이 크기 제한 없이 파싱. 64KB 초과 시
   413 payload_too_large로 파싱 전에 차단(JSON_BODY_MAX_CHARS).
3. **API 응답 nosniff 누락** — web/_headers는 정적 자산에만 적용돼 API JSON 응답에
   X-Content-Type-Options가 없었다. json() 공통 헤더에 추가.

수정 후 `node --check` 통과, `node api/test.mjs` 160개 통과, 두 워커 파일 동일(diff 없음).
푸시/배포는 지시대로 하지 않았으므로 라이브에는 아직 반영되지 않았다.

## partial / 남은 리스크 (수정하지 않음, 사유 포함)

- **로그아웃 토큰 무효화 없음**: 쿠키만 삭제되고 발급된 JWT는 만료(SESSION_TTL)까지
  유효하다. 단일 토큰 폐기는 denylist 테이블+마이그레이션이 필요하고,
  session_version 증가는 전 기기 로그아웃이라 정책 결정이 필요해 보류.
- **DB 장애 시 401로 위장**: currentUser가 DB 오류를 삼켜 null을 반환하므로
  DB 다운 시 로그인 필요(401)로 보인다. 게스트 경로 보호를 위한 의도된 동작이나
  장애 구분이 안 된다.
- **레이트리밋 isolate 단위 best-effort**: 분산 환경에서 전역 상한이 아니다(코드 주석에도 명시).
  망원경 제작·텔레포트 구매 등 일부 재화 소모 핸들러는 레이트리밋이 없으나
  원자 차감+멱등키라 본인 지갑 소모 외 피해는 없다.
- **복귀 보상 판정**: last_active_at은 onboarding 조회/복귀 수령 때만 갱신돼,
  다른 화면만 쓰면 실제 활동 중에도 7일 뒤 자격이 다시 생길 수 있다(소액 경제 누수).
- **탐사대장명 중복 경합**: lower(name) 유니크 인덱스가 없어 동시 변경 시 같은 이름이
  둘 생길 수 있다. 인덱스 추가는 기존 중복 정리 후 마이그레이션 필요.
- **페이지네이션 검증 비일관**: leaderboard/market은 limit 음수 400이지만
  guilds/stations/catalog는 limit을 무시하고 고정 상한으로 응답한다(과다 노출은 없음).
- **응답 속도**: 게스트 실측 기준 leaderboard 약 2.7초, 없는 행성 상세 약 3.0초
  (존재 확인 전 정산 쿼리 실행), catalog 약 1.3~1.5초, stations/guilds 약 1초.
  Neon 콜드 스타트 영향 포함 가능하나 랭킹·행성 상세는 쿼리 수 축소 여지 있음.

## blocked

- 로그인 실계정 E2E 전부: 스캔→포착→발사→도착 정산, 거래 체결, 보상 실제 지급,
  쪽지 송수신, 정거장 건설, 신고 접수·관리자 처리, Google 로그인 성공 경로.
  게스트 실측 + 코드/스키마 대조로 대체했고, 실제 지급·정산 결과는 미검증이다.

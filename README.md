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

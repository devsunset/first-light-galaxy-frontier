# FIRST LIGHT: GALAXY FRONTIER — Web MVP

정적 프론트엔드. 빌드 도구 없음. Cloudflare Pages에 `web/` 디렉터리를 그대로 배포 가능.

- `index.html` — 단일 파일 앱 (신호 사냥 → 행성 공개 → 발사/항행 → 도착)
- `data/planets.json` — 카탈로그 서브셋 300개 (유명 행성 + 섹터1 희귀도순, ~103KB)
- `screenshots/` — Playwright 헤드리스 렌더 검증 캡처

로컬 실행: `python3 -m http.server 8765` 후 http://localhost:8765/
(file:// 로 열면 fetch가 막힘)

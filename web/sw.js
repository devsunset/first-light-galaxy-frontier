/* FIRST LIGHT 서비스워커 — 오프라인 캐시
   전략:
   - HTML 탐색 요청: 네트워크 우선, 실패 시 캐시된 앱 셸 (오프라인에서도 게스트 탐사 가능)
   - 정적 자산(assets/icons/data/폰트): 캐시 우선 + 백그라운드 갱신(stale-while-revalidate)
   - /api/* : 캐시하지 않음 (게임 상태는 항상 서버 기준)
   배포 시 VERSION을 올리면 옛 캐시가 정리된다. */
const VERSION = 'fl-v29';
const SHELL = [
  '/',
  '/index.html',
  '/favicon.svg',
  '/icons/favicon-32.png',
  '/icons/favicon-48.png',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/data/planets.json',
  '/data/stars.json',
  '/data/catalog.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.allSettled(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' })))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return; // API는 항상 네트워크

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(async () => (await caches.match('/index.html')) || Response.error())
    );
    return;
  }

  const cacheable =
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/assets/') ||
      url.pathname.startsWith('/icons/') ||
      url.pathname.startsWith('/data/') ||
      url.pathname === '/favicon.svg' ||
      url.pathname === '/manifest.webmanifest');
  const fontHost = /(^|\.)(fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net)$/.test(url.hostname);
  if (!cacheable && !fontHost) return;

  e.respondWith(
    caches.match(req).then((hit) => {
      const network = fetch(req)
        .then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => hit);
      return hit || network;
    })
  );
});

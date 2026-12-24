const CACHE_NAME = 'via0-static-v66';
const PRECACHE_URLS = [
  './',
  './index.html',
  './favicon.svg',
  './manifest.webmanifest',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/sky-clouds.webp',
  './assets/sky-dither.webp',
  './assets/compare-qr.png',
  './assets/compare-decimen.png',
  './assets/compare-cimbar.png',
  './assets/compare-jab.png',
  './assets/compare-via0.webp',
  './styles/tokens.css',
  './styles/main.css',
  './assets/fonts/dotgothic16-ui.woff2',
  './assets/fonts/geist-latin.woff2',
  './assets/fonts/geist-mono-latin.woff2',
  './sdk/optical-wasm.js',
  './sdk/opticallink.js',
  './sdk/bundle.js',
  './sdk/qr.js',
  './sdk/camera-worker.js',
  './app/boot.js',
  './app/atmosphere.js',
  './app/main.js',
  './app/letter.js',
  './styles/sky.css',
  './styles/letter.css',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => Promise.all(
        PRECACHE_URLS.map(u => cache.add(new Request(u, { cache: 'no-cache' })))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isNav = request.mode === 'navigate' || (request.headers.get('accept') || '').includes('text/html');
  if (isNav) {
    const cleanPath = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
    const cacheKey = new URL(cleanPath, self.location.origin).href;
    event.respondWith(
      fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
        .then(response => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(cacheKey, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() =>
          caches.match(cacheKey)
            .then(c => c || caches.match(request, { ignoreSearch: true }))
            .then(c => c || caches.match('./index.html'))
        )
    );
    return;
  }

  // Immutable binary assets (fonts, icons) use fast Cache-First; code/styles use Network-First with offline fallback to eliminate version skew!
  const isImmutableAsset = /\.(?:woff2|webp|png|svg|ico)$/i.test(url.pathname);
  if (isImmutableAsset) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then(cached => {
        if (cached) return cached;
        return fetch(request).then(response => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => {});
          }
          return response;
        });
      })
    );
    return;
  }

  const cacheKey = new URL(url.pathname, self.location.origin).href;
  event.respondWith(
    fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(cacheKey, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() =>
        caches.match(cacheKey)
          .then(c => c || caches.match(request, { ignoreSearch: true }))
      )
  );
});

// 小源音乐 Service Worker：Stale-While-Revalidate + 防错缓
const CACHE_NAME = 'xiaoyuan-player-2026.12.27.15';
const ASSETS = ['/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png', '/icon.svg', '/wallpaper.jpg'];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => Promise.all(ASSETS.map((u) => fetch(u, { cache: 'reload' }).then((r) => r.ok && cache.put(u, r)).catch(() => undefined))).catch(() => undefined))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      ),
    ])
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // API、音频流和背景视频不走 SW（Range 请求经 SW 会导致视频不动/播放异常）
  if (url.origin !== self.location.origin) return; // 跨域封面图不经 SW，避免缓存到失败的 opaque 响应导致榜单图不显示
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.headers.has('range')) return;

  // 导航请求：网络优先，失败降级缓存
  if (event.request.mode === 'navigate' || event.request.destination === 'document') {
    event.respondWith((async () => {
      const cached = await caches.match('/');
      const network = fetch(event.request.url, { cache: 'no-store' }).then(async (response) => {
        if (response.status === 200) {
          const copy = response.clone();
          const cache = await caches.open(CACHE_NAME);
          await cache.put('/', copy);
        }
        return response;
      });
      if (!cached) return network.catch(() => caches.match('/index.html'));
      // 国内访问海外服务器慢：2.5秒没打开就先用缓存页面，网络好了后台更新
      return Promise.race([
        network.catch(() => cached),
        new Promise((r) => setTimeout(() => r(cached), 1500)),
      ]);
    })());
    return;
  }

  // 静态资源：Stale-While-Revalidate
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        // 后台更新缓存
        fetch(event.request).then((response) => {
          if (response.status === 200 || response.status === 0) {
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, response));
          }
        }).catch(() => {});
        return cached;
      }
      return fetch(event.request).then((response) => {
        if (response.status === 200 || response.status === 0) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});

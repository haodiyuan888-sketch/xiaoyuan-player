// 小源音乐 Service Worker：Stale-While-Revalidate + 防错缓
const CACHE_NAME = 'xiaoyuan-player-2026.12.21.11';
const ASSETS = ['/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png', '/icon.svg'];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS).catch(() => undefined))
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
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/1.mp4') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match('/1.mp4');
      if (cached) {
        const range = event.request.headers.get('range');
        if (!range) return cached;
        const buf = await cached.arrayBuffer();
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), buf.byteLength - 1) : buf.byteLength - 1;
        return new Response(buf.slice(start, end + 1), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${start}-${end}/${buf.byteLength}`,
            'Content-Length': String(end - start + 1),
            'Accept-Ranges': 'bytes',
          },
        });
      }
      // 未缓存时分段请求直通网络先播起来，同时后台存完整高清文件供下次秒开
      if (!event.request.headers.has('range')) {
        const resp = await fetch('/1.mp4');
        if (resp.ok) cache.put('/1.mp4', resp.clone());
        return resp;
      }
      fetch('/1.mp4').then((r) => { if (r.ok) cache.put('/1.mp4', r); }).catch(() => {});
      return fetch(event.request);
    })());
    return;
  }
  if (event.request.headers.has('range')) return;

  // 导航请求：网络优先，失败降级缓存
  if (event.request.mode === 'navigate' || event.request.destination === 'document') {
    event.respondWith((async () => {
      const cached = await caches.match('/');
      const network = fetch(event.request).then(async (response) => {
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
        new Promise((r) => setTimeout(() => r(cached), 2500)),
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

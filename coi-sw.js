// Minimal cross-origin-isolation service worker for static hosts that cannot set
// response headers (GitHub Pages). Injects COOP/COEP into same-origin navigations
// so SharedArrayBuffer becomes available; the page reloads itself (bounded retries).
// Required regardless of thread count: both wllama 3.6.1 WASM builds import shared memory.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // GitHub Pages 给 HTML 设了 max-age=600，默认 fetch 会命中 HTTP 缓存，
  // 导致发版后旧页面（旧 ?v= 资源引用）还能继续被打开；导航请求强制走网络。
  event.respondWith(fetch(event.request, { cache: 'no-store' }).then(response => {
    const headers = new Headers(response.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }));
});

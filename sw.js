const CACHE = 'koi-shell-v75';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.png'];
/* the page asks for its shell under a build stamp, so the shell must be cached under the same
   stamp: caching "./app.js" and being asked for "./app.js?v=..." is a cache that never hits */
function stamped(build) {
  const q = build ? '?v=' + build : '';
  return ['./boot.js' + q, './style.css' + q, './app.js' + q];
}
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    let build = '';
    try {
      const r = await fetch('./version.json', { cache: 'no-store' });
      if (r.ok) build = (await r.json()).build || '';
    } catch (err) {}
    const c = await caches.open(CACHE);
    await Promise.all(SHELL.concat(stamped(build)).map((u) =>
      fetch(u, { cache: 'reload' }).then((r) => { if (r.ok) return c.put(u, r); }).catch(() => {})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.pathname.endsWith('/version.json')) {
    e.respondWith(fetch(e.request, { cache: 'no-store' }).catch(() => caches.match('./version.json')));
    return;
  }
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put('./index.html', copy)).catch(() => {});
      return res;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  /* an asset answers from the cache, then from the network, then fails as itself: handing index.html
     back for a script is what leaves the app blank offline */
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {}); }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((old) => old || new Response('', { status: 504, statusText: 'offline' })))));
});

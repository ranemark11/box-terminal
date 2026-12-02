// PYOkemongo 서비스 워커: 언제나 네트워크 먼저(최신 화면·데이터), 안 될 때만 저장본(오프라인 대비)
const CACHE = "pyo-cache-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener("message", e => { if (e.data === "clear") e.waitUntil(caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k))))); });
self.addEventListener("fetch", e => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname === "/version.json") return;
  e.respondWith((async () => {
    try {
      const r = await fetch(req);
      if (r.ok && r.type === "basic") { const c = await caches.open(CACHE); c.put(req.mode === "navigate" ? "/" : req, r.clone()); }
      return r;
    } catch (err) {
      const m = await caches.match(req.mode === "navigate" ? "/" : req, { ignoreSearch: true });
      if (m) return m;
      throw err;
    }
  })());
});

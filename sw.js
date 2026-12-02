/* 英語学習アプリの Service Worker。電波がないときにも前回の画面を出すため、画面の部品を手元に残す。
   いつもネットを先に見るので、新しい版はふつうに読まれる。version.json と裏方（Apps Script）は残さない。
   データと記録は store.js が IndexedDB に残している。 */
const CACHE = "eigo-v1";
const SHELL = ["./", "index.html", "style.css", "engine.js", "store.js", "app.js", "manifest.webmanifest",
               "icon-180.png", "icon-192.png", "icon-512.png", "vendor/qrcode.min.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;               // 裏方などは触らない
  if (/version\.json$/.test(url.pathname)) return;                // 版の確認はいつもネット
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // 画面を開くとき（?c=… が付く）は、? 以降を無視して index.html として残す
    const key = req.mode === "navigate" ? new Request(new URL("index.html", self.registration.scope).href) : req;
    const net = fetch(req, { cache: "no-cache" }).then((res) => {
      if (res && res.ok && res.type !== "opaque") e.waitUntil(cache.put(key, res.clone()).catch(() => {}));
      return res;
    });
    net.catch(() => {});
    try {
      if (req.mode === "navigate") {
        const hit = await cache.match(key, { ignoreSearch: true });
        if (hit) return await Promise.race([net, new Promise((ok) => setTimeout(() => ok(hit), 5000))]);
      }
      return await net;
    } catch (err) {
      const hit = await cache.match(key, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});

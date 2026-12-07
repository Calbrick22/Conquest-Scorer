/* Conquest Scenario Scorer: offline cache.
   Opens instantly from the cache, and quietly fetches any newer version in the
   background, which is used the next time the app opens.
   Bump VERSION whenever you change the list of files below. */
const VERSION = "v3";
const CACHE = "conquest-scorer-" + VERSION;
const FILES = [
  "./",
  "index.html",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("conquest-scorer-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(new URL("./", location).pathname)) return;
  if (url.searchParams.has("check")) return; // the app checking for a newer version of itself: straight to the network
  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const key = req.mode === "navigate" ? "index.html" : req;
      const cached = await cache.match(key, { ignoreSearch: true });
      const fresh = fetch(req).then(res => {
        if (res && res.ok) cache.put(key, res.clone());
        return res;
      }).catch(() => null);
      if (cached) { e.waitUntil(fresh); return cached; }
      return (await fresh) || new Response("Offline and not cached yet. Open the app once with a connection.", { status: 503, headers: { "Content-Type": "text/plain" } });
    })
  );
});

// League notifications (web push). The payload is {title, body, tag, url}.
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "Conquest league", {
    body: d.body || "Something changed in your league.",
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || "./" }
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const base = new URL("./", location).href;
    const win = list.find(c => c.url.startsWith(base));
    if (win) { win.postMessage({ open: url }); return win.focus().catch(() => {}); }
    return self.clients.openWindow(url);
  }));
});

// Lite3D Pro - service worker.
// Rule: while the network is up, the network always wins. The cache is only an
// offline fallback, so a published update can never be beaten by a stored copy.
// Bump VERSION on every publish; activate deletes every other cache.
const VERSION = "ellool3d-v62";
const SHELL = `l3d-shell-${VERSION}`;
// the ?v= query is what actually reaches the network: without it the browser
// HTTP cache hands back the previous app.js for up to ten minutes
const SHELL_FILES = ["./", "./index.html", `./app.js?v=${VERSION}`, `./mesh-core.js?v=${VERSION}`, `./m360.js?v=${VERSION}`, `./fuse-core.js?v=${VERSION}`];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  event.respondWith(
    fetch(req, { cache: "no-cache" })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match("./index.html")))
  );
});

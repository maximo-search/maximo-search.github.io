"use strict";
// Keeps the program on the phone. A new version is fetched in the background and used at the next start.
const CACHE = "maximo-search-v113-clean";
const FILES = ["./", "app.js", "engine.js", "icon-180.png", "icon-192.png", "icon-512.png", "index.html", "manifest.webmanifest", "style.css"];
self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))); });
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("maximo-search-") && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = e.request.mode === "navigate" ? await cache.match("index.html") : await cache.match(e.request, { ignoreSearch: true });
    return hit || fetch(e.request);
  })());
});

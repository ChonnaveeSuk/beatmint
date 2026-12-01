// Service worker: after the first visit, the whole game (code, WASM, fonts, backup levels)
// is served from cache, so it keeps working when the venue network drops.
// The file list and version below are filled in by the build (see vite.config.ts).
const VERSION = '__VERSION__'
const PRECACHE = __PRECACHE__
const CACHE = `beatmint-${VERSION}`

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  // API calls and other origins always go to the network.
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      // ignoreVary: dev servers add `Vary: Origin`, which would stop precached files from matching.
      const key = request.mode === 'navigate' ? '/index.html' : request
      const cached = await cache.match(key, { ignoreVary: true, ignoreSearch: true })
      if (cached) return cached
      const response = await fetch(request)
      if (response.ok) cache.put(request, response.clone())
      return response
    }),
  )
})

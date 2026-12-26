const CACHE_NAME = 'app-cache-v1';
const STATIC_ASSETS = [
  '/offline.html',
  '/manifest.json'
  // നിങ്ങളുടെ CSS/logo ഫയലുകൾ ഇവിടെ ചേർക്കാം, ഉദാ: '/css/style.css', '/images/logo.png'
];

// 1. Install - Static ഫയലുകൾ ക്യാഷ് ചെയ്യുന്നു
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// 2. Activate - പഴയ ക്യാഷ് ക്ലിയർ ചെയ്യുന്നു
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// 3. Fetch - TiDB ഡാറ്റയ്ക്ക് Network First, ഓഫ്‌ലൈൻ ആണെങ്കിൽ offline.html
self.addEventListener('fetch', (event) => {
  // POST/PUT/DELETE (ഡാറ്റ സേവ് ചെയ്യുന്നത്) ഒരിക്കലും ക്യാഷ് ചെയ്യരുത്
  if (event.request.method !== 'GET') return;

  // API അല്ലെങ്കിൽ ലോഗിൻ/അഡ്മിൻ പേജുകൾ നേരിട്ട് നെറ്റ്‌വർക്കിൽ നിന്ന് എടുക്കുക
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin')) {
    return;
  }

  event.respondWith(
    fetch(event.request).catch(() => {
      return caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        // HTML പേജ് ആണെങ്കിൽ മാത്രം offline.html കാണിക്കുക
        if (event.request.mode === 'navigate') {
          return caches.match('/offline.html');
        }
      });
    })
  );
});
const CACHE = 'forge-v9';
const API_CACHE = 'forge-api-v2';
const API_GET_CACHE_PATHS = ['/api/user', '/api/workouts/recent'];
const DB_NAME = 'forge-offline-queue';
const DB_VERSION = 2;
const STORE_NAME = 'requests';
const REVOKED = 'revoked';
const deletedIdentities = new Set();
let privateEpoch = 0;
const privateWrites = new Set();

async function trackPrivateWrite(write) {
  privateWrites.add(write);
  try {
    await write;
  } finally {
    privateWrites.delete(write);
  }
}

async function precacheAppShell() {
  const cache = await caches.open(CACHE);
  const rootRequest = new Request(new URL('/', self.location.origin), { cache: 'reload' });
  const manifestRequest = new Request(new URL('/asset-manifest.json', self.location.origin), { cache: 'reload' });
  const shellResponse = await fetch(rootRequest);
  if (!shellResponse.ok) throw new Error(`App shell fetch failed (${shellResponse.status})`);
  const manifestResponse = await fetch(manifestRequest);
  if (!manifestResponse.ok) throw new Error(`Asset manifest fetch failed (${manifestResponse.status})`);

  const shellHtml = await shellResponse.clone().text();
  const manifest = await manifestResponse.clone().json();
  const shellAssetUrls = [...shellHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi)]
    .map((match) => new URL(match[1], self.location.origin))
    .filter((url) => url.origin === self.location.origin && isCodeAsset(url));
  const manifestAssetUrls = Object.values(manifest || {}).flatMap((entry) => [
    entry?.file,
    ...(Array.isArray(entry?.css) ? entry.css : []),
  ]).filter(Boolean).map((assetPath) => new URL(assetPath, self.location.origin))
    .filter((url) => url.origin === self.location.origin && isCodeAsset(url));
  const assetUrls = [...new Set([...shellAssetUrls, ...manifestAssetUrls].map((url) => url.href))];

  await cache.put(rootRequest, shellResponse);
  await cache.put(manifestRequest, manifestResponse);
  await Promise.all(assetUrls.map(async (assetUrl) => {
    const assetRequest = new Request(assetUrl, { cache: 'reload' });
    const assetResponse = await fetch(assetRequest);
    if (!assetResponse.ok || !hasExpectedAssetType(new URL(assetUrl), assetResponse)) {
      throw new Error(`App shell asset fetch failed: ${assetUrl}`);
    }
    await cache.put(assetRequest, assetResponse);
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheAppShell().catch((error) => {
    console.error('[service-worker/install] app shell precache failed:', error?.message || error);
    throw error;
  }));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'FORGE_PURGE_PRIVATE_DATA') {
    // New requests can start in the new epoch with the old credentials.
    const { ownerId, token } = event.data;
    if (ownerId) deletedIdentities.add('owner:' + ownerId);
    else if (token) deletedIdentities.add('token:' + token);
    // Drain writes already inside open/put, without waiting on the network.
    privateEpoch++;
    event.waitUntil(Promise.allSettled([...privateWrites]).then(() => {
      event.ports?.[0]?.postMessage({ type: 'FORGE_PRIVATE_WRITES_DRAINED' });
    }));
    return;
  }
  if (event.data?.type === 'FORGE_GET_VERSION') {
    event.ports?.[0]?.postMessage({ type: 'FORGE_SW_VERSION', revision: CACHE });
    return;
  }
  if (event.data?.type === 'FORGE_ACTIVATE_UPDATE') {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE && k !== API_CACHE).map((k) => caches.delete(k)))
    ),
    self.clients.claim(),
  ]));
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (error) {
    console.error('[service-worker/push] payload parse failed:', error?.message || error);
    payload = { title: 'Forged Hybrid', body: event.data?.text?.() || 'A new activity is ready to review.' };
  }
  const title = String(payload.title || 'Forged Hybrid').slice(0, 80);
  const body = String(payload.body || 'A new activity is ready to review.').slice(0, 240);
  const url = typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : '/';
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: payload.notificationId || payload.type || 'forged-hybrid-activity',
      data: { url },
    }),
    notifyClients('FORGED_NOTIFICATION_RECEIVED', { notificationId: payload.notificationId || null }),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => client.url.startsWith(self.location.origin));
    if (existing) {
      await existing.navigate(targetUrl);
      return existing.focus();
    }
    return self.clients.openWindow(targetUrl);
  })());
});

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(REVOKED)) db.createObjectStore(REVOKED);
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open queue DB'));
  });
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Queue transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('Queue transaction aborted'));
  });
}

async function notifyClients(type, extra = {}) {
  // Each client reads its own account's queue count.
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  for (const client of clients) {
    client.postMessage({ type, ...extra });
  }
}

function privateIdentity(request) {
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const payload = token?.split('.')[1];
  let claims;
  try {
    if (payload) claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    // Opaque credentials can still be fenced by exact token.
  }
  const ownerId = String(claims?.id ?? '').trim();
  return { ownerId, expires: claims?.exp, identity: ownerId ? 'owner:' + ownerId : 'token:' + token };
}

// Same digest and store as offlineQueue.js, including after a worker restart.
function revocationKey(db, identity) {
  if (!db.objectStoreNames?.contains(REVOKED)) return null;
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
}

function isRevoked(tx, key) {
  return new Promise((resolve, reject) => {
    const read = tx.objectStore(REVOKED).get(key);
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
}

async function isDeleted(identity) {
  if (deletedIdentities.has(identity)) return true;
  if (typeof indexedDB === 'undefined') return false;
  const db = await openDb();
  try {
    const key = await revocationKey(db, identity);
    return key && await isRevoked(db.transaction(REVOKED, 'readonly'), key);
  } finally {
    db.close();
  }
}

async function queueMutationRequest(request, epoch) {
  const { ownerId, expires, identity } = privateIdentity(request);
  if (!ownerId || !(Number(expires) > Date.now() / 1000)) throw new Error('Invalid offline session.');
  if (deletedIdentities.has(identity)) throw new Error('Account deleted before saving offline.');
  const rawBody = await request.text();

  const headers = {};
  request.headers.forEach((value, key) => {
    if (key !== 'authorization') headers[key] = value;
  });

  const db = await openDb();
  try {
    const key = await revocationKey(db, identity);
    const tx = db.transaction(key ? [STORE_NAME, REVOKED] : STORE_NAME, 'readwrite');
    const revoked = key && await isRevoked(tx, key);
    if (revoked || epoch !== privateEpoch) throw new Error('Account changed before saving offline.');
    tx.objectStore(STORE_NAME).add({
      ownerId,
      url: request.url,
      method: request.method,
      rawBody,
      headers,
      createdAt: Date.now(),
      source: 'service-worker',
    });
    await txPromise(tx);
  } finally {
    db.close();
  }
  await notifyClients('OFFLINE_QUEUE_UPDATED');
}

function isApiMutation(request, url) {
  const method = request.method.toUpperCase();
  return url.pathname.startsWith('/api/') && (method === 'POST' || method === 'PUT' || method === 'PATCH');
}

function isReplayUnsafeMutation(request, url) {
  if (!isApiMutation(request, url)) return false;
  return /^\/api\/races\/[^/]+\/removal-(?:preview|apply|reset)$/.test(url.pathname)
    || /^\/api\/plans\/candidates\/[^/]+\/apply$/.test(url.pathname)
    || url.pathname === '/api/runs/missed'
    || url.pathname === '/api/plans/reschedule-missed'
    || url.pathname === '/api/plans/reconciliation/respond'
    || /^\/api\/plans\/adaptation\/[^/]+\/(?:accept|keep)$/.test(url.pathname);
}

function isCacheableApiGet(request, url) {
  if (request.method.toUpperCase() !== 'GET') return false;
  // Observation tickets and missed-session eligibility are fresh decisions,
  // never an offline cache authority or reusable signed response.
  if (url.pathname.startsWith('/api/plans/adaptation/') || url.pathname.startsWith('/api/plans/reconciliation/')
    || url.pathname === '/api/plans/missed-sessions') return false;
  return API_GET_CACHE_PATHS.some((path) => url.pathname.startsWith(path));
}

function variesByAuthorization(response) {
  return String(response.headers.get('vary') || '')
    .split(',')
    .some((value) => value.trim().toLowerCase() === 'authorization');
}

function hasExpectedAssetType(url, response) {
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (url.pathname.endsWith('.js')) {
    return contentType.includes('javascript') || contentType.includes('ecmascript');
  }
  if (url.pathname.endsWith('.css')) return contentType.includes('text/css');
  return true;
}

function isCodeAsset(url) {
  return url.pathname.endsWith('.js') || url.pathname.endsWith('.css');
}

function unavailableAssetResponse() {
  return new Response('Asset unavailable offline', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
  });
}

async function matchStatic(request) {
  const cache = await caches.open(CACHE);
  return cache.match(request, { ignoreVary: true });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Direct provider tiles use normal browser caching only. Never persist them
  // in Forge's offline cache or log a failed request URL containing the key.
  if (url.origin === 'https://api.thunderforest.com') return;

  if (isReplayUnsafeMutation(event.request, url)) {
    event.respondWith(fetch(event.request));
    return;
  }

  if (isApiMutation(event.request, url)) {
    const epoch = privateEpoch;
    event.respondWith(
      fetch(event.request.clone())
        .catch(async (error) => {
          if (epoch !== privateEpoch) throw error;
          await trackPrivateWrite(queueMutationRequest(event.request, epoch));
          return new Response(JSON.stringify({ queued: true, offline: true }), {
            status: 202,
            headers: { 'Content-Type': 'application/json' },
          });
        })
    );
    return;
  }

  if (isCacheableApiGet(event.request, url)) {
    const epoch = privateEpoch;
    const { identity } = privateIdentity(event.request);
    event.respondWith(
      fetch(event.request)
        .then(async (response) => {
          if (response.ok && variesByAuthorization(response)) {
            try {
              if (!(await isDeleted(identity)) && epoch === privateEpoch) {
                await trackPrivateWrite(caches.open(API_CACHE).then(cache => {
                  if (epoch === privateEpoch) return cache.put(event.request, response.clone());
                }));
              }
            } catch (error) {
              console.error('[service-worker/cache] API response write failed:', error?.message || error);
            }
          }
          return response;
        })
        .catch(async () => {
          const cached = !(await isDeleted(identity)) && epoch === privateEpoch
            && await caches.match(event.request, { cacheName: API_CACHE });
          if (cached) return cached;
          return new Response(JSON.stringify({ error: 'Offline and no cached data available' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        })
    );
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(async (response) => {
        if (isCodeAsset(url) && !hasExpectedAssetType(url, response)) {
          return unavailableAssetResponse();
        }
        if (response.ok) {
          try {
            const cache = await caches.open(CACHE);
            await cache.put(event.request, response.clone());
          } catch (error) {
            console.error('[service-worker/cache] static response write failed:', error?.message || error);
          }
        }
        return response;
      })
      .catch(async () => {
        const cached = await matchStatic(event.request);
        if (cached) return cached;
        if (isCodeAsset(url)) {
          return unavailableAssetResponse();
        }
        if (event.request.mode === 'navigate') {
          return matchStatic(new Request(new URL('/', self.location.origin)));
        }
        return new Response('Resource unavailable offline', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
        });
      })
  );
});

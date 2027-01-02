/* Atomic Dictation V6 Service Worker
 * - Never intercepts cross-origin requests (e.g. script.google.com GAS sync)
 * - App shell & JSON data: network-first with cache fallback
 * - Local MP3 audio: cache-first with HTTP Range (206) support for iOS Safari
 */
const SHELL_CACHE = 'atomic-dictation-v6-shell';
const AUDIO_CACHE = 'atomic-dictation-v6-audio';

const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './data/sentences.json',
  './audio/manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => {
      return Promise.all(
        SHELL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== AUDIO_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

function buildRangeResponse(response, rangeHeader) {
  return response.arrayBuffer().then((buf) => {
    const total = buf.byteLength;
    const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (!match) return response;

    let start = match[1] ? parseInt(match[1], 10) : 0;
    let end = match[2] ? parseInt(match[2], 10) : total - 1;
    if (isNaN(start)) start = 0;
    if (isNaN(end) || end >= total) end = total - 1;
    if (start > end || start >= total) {
      return new Response('', {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` }
      });
    }

    const sliced = buf.slice(start, end + 1);
    return new Response(sliced, {
      status: 206,
      statusText: 'Partial Content',
      headers: {
        'Content-Type': response.headers.get('Content-Type') || 'audio/mpeg',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(sliced.byteLength),
        'Accept-Ranges': 'bytes'
      }
    });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }

  // Strictly skip cross-origin requests (especially Google Apps Script sync)
  if (url.origin !== self.location.origin) return;
  if (
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('script.googleusercontent.com')
  ) {
    return;
  }

  // Cache-first for local MP3 audio files with Range (206) support
  if (url.pathname.endsWith('.mp3')) {
    const rangeHeader = req.headers.get('range');
    const cleanUrl = url.origin + url.pathname;
    event.respondWith(
      caches.open(AUDIO_CACHE).then((cache) =>
        cache.match(cleanUrl).then((cached) => {
          const hitPromise = cached
            ? Promise.resolve(cached)
            : fetch(cleanUrl).then((res) => {
              if (res && res.ok) {
                cache.put(cleanUrl, res.clone()).catch(() => {});
              }
              return res;
            });
          return hitPromise.then((res) => {
            if (rangeHeader && res && res.ok) {
              return buildRangeResponse(res, rangeHeader);
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Network-first with cache fallback for app shell & data JSON
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => {
          if (cached) return cached;
          if (req.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        })
      )
  );
});

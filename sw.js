/* =========================================================
   lelele-read Service Worker
   v12 (修复：慢网下经文 / 书籍数据"加载失败")
   静态资源：stale-while-revalidate（命中即秒开，后台更新）
   页面导航：network-first（保证每次部署后拿到新 HTML，断网回退缓存）
   数据 JSON：network-first + 12s 超时 → 缓存 → 无超时重试 → 才报错
   外部域一律直通（作者总表、统计、Supabase、音频子域等）
   ========================================================= */
const CACHE_NAME = 'lelele-read-v12';

// v11 的 1.5s 超时会在国内访问 GitHub Pages 时直接掐断大 JSON（经文 160KB+、
// 书籍 config 200KB+），而缓存里又没有副本，最终返回 Response.error()，
// 页面就显示"经文加载失败 / 书籍加载失败"。这里放宽到 12s，并且失败后还有重试。
const DATA_TIMEOUT = 12000;
const NAV_TIMEOUT = 8000;

const PRECACHE_ASSETS = [
    '/', '/index.html', '/reader.html', '/dashboard.html', '/login.html', '/docs.html',
    '/author.html', '/about.html', '/rules.html', '/privacy.html', '/copyright.html', '/404.html',
    '/common.css', '/common.js', '/common-ui.css', '/common-ui.js',
    '/reader.css', '/reader.js', '/reader-plus.css', '/reader-plus.js',
    '/window.css', '/window.js', '/doc.css', '/doc.js',
    '/other.css', '/other.js', '/epub-bridge.css', '/epub-bridge.js',
    '/user-api.js', '/user-auth.js', '/jszip.min.js',
    '/rank-plus.js', '/shelf-plus.js', '/home-nav.css', '/home-nav.js',
    '/notice.css', '/notice.js', '/winter.css', '/winter.js',
    '/bible.html', '/bible.css', '/bible.js', '/bible-tools.js',
    '/bible.css?v=11', '/bible.js?v=11', '/bible-tools.js?v=11',
    '/data/bible/books.json', '/data/bible/web-books.json',
    '/data/bible/audio-index.json', '/data/bible/audio-index.json?v=11',
    '/activity.css', '/activity.js', '/activity.json',
    '/announcements.json', '/changelog.json',
    '/manifest-zh.json', '/manifest-en.json',
    '/leleleread.svg', '/favicon.ico', '/icon-192.png', '/icon-512.png',
    '/winter-bg-read.png', '/winter-snowman-read.png', '/winter-tree-read.png',
    '/winter-banner-read.png', '/winter-logo-read.png',
    '/data/books.json', '/data/community/books.json',
    '/data/bible/config.json', '/data/shijing/config.json', '/data/tree_zhou/config.json'
];

const DATA_PATH_RE = /(?:\/|^)(books\.json|config\.json|activity\.json|announcements\.json|changelog\.json|manifest-(?:zh|en)\.json|web-books\.json|audio-index\.json|chapters\/[^/]+\.json|web\/[^/]+\.json)$/;

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(cache =>
            Promise.allSettled(PRECACHE_ASSETS.map(u => cache.add(u).catch(() => {})))
        ).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys => Promise.all(
            keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
        )).then(() => self.clients.claim())
    );
});

function isBasicOk(res) { return res && res.status === 200 && res.type === 'basic'; }

async function staleWhileRevalidate(event) {
    const req = event.request;
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const network = fetch(req).then(res => {
        if (isBasicOk(res)) cache.put(req, res.clone()).catch(() => {});
        return res;
    }).catch(() => null);
    if (cached) { event.waitUntil(network); return cached; }
    const fresh = await network;
    if (fresh) return fresh;
    if (req.mode === 'navigate') return (await cache.match('/index.html')) || Response.error();
    return Response.error();
}

async function networkFirstWithTimeout(req, ms) {
    const cache = await caches.open(CACHE_NAME);
    const ctrl = new AbortController();
    let timer;
    try {
        const timed = new Promise((_, reject) => {
            timer = setTimeout(() => { ctrl.abort(); reject(new Error('sw timeout')); }, ms);
        });
        const res = await Promise.race([fetch(req, { signal: ctrl.signal }), timed]);
        clearTimeout(timer);
        if (isBasicOk(res)) cache.put(req, res.clone()).catch(() => {});
        return res;
    } catch (e) {
        clearTimeout(timer);
        // 1) 先回退缓存
        const cached = await cache.match(req);
        if (cached) return cached;
        // 2) 没有缓存（第一次读这本书/这一章）：不再直接报错，而是用一次不受超时限制的
        //    请求把内容取回来。慢网最多只是多等几秒，而不是"加载失败"。
        try {
            const retry = await fetch(new Request(req, { cache: 'reload' }));
            if (isBasicOk(retry)) cache.put(req, retry.clone()).catch(() => {});
            return retry;
        } catch (e2) {
            return Response.error();
        }
    }
}

// 页面导航：network-first，保证部署后立刻拿到新 HTML；断网/超时才用缓存
async function navigationFirst(req) {
    const cache = await caches.open(CACHE_NAME);
    const ctrl = new AbortController();
    let timer;
    try {
        const timed = new Promise((_, reject) => {
            timer = setTimeout(() => { ctrl.abort(); reject(new Error('sw nav timeout')); }, NAV_TIMEOUT);
        });
        const res = await Promise.race([fetch(req, { signal: ctrl.signal }), timed]);
        clearTimeout(timer);
        if (isBasicOk(res)) cache.put(req, res.clone()).catch(() => {});
        return res;
    } catch (e) {
        clearTimeout(timer);
        const cached = await cache.match(req);
        if (cached) return cached;
        // 没缓存就再试一次（不设超时，弱网慢慢下也比打不开好）
        try {
            return await fetch(req);
        } catch (e2) {
            return (await cache.match('/index.html')) || Response.error();
        }
    }
}

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    let url;
    try { url = new URL(req.url); } catch (e) { return; }
    if (url.origin !== self.location.origin) return;
    if (req.mode === 'navigate') {
        event.respondWith(navigationFirst(req));
    } else if (DATA_PATH_RE.test(url.pathname)) {
        event.respondWith(networkFirstWithTimeout(req, DATA_TIMEOUT));
    } else {
        event.respondWith(staleWhileRevalidate(event));
    }
});

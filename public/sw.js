const CACHE = 'pabu-v862';
const ADMIN_STYLE = 'sha384-mBJtTHyEsMHWKQ4KWAY/GY8Cx6oA15n0O5KNenRNXYXybdfSSmWvgoNPYVstNdi7';
const ICON_CACHE = 'pabu-bookmark-icons-v1';
const SHELL = {
    "/core/navigation-schema.js?v=862": "sha384-ond/Z2iPgFWrz6DYUpXhHZuWslFUmiPbVk1hSoBxGcco5xrDdMfF99bVqkOyznvJ",
    "/core/share-code.js?v=862": "sha384-Ia4UnzxZ+qoTWb9a9djZM7vEMKHr3Evv6hJiltUbgBSZRD0ldMBigheTixgud+Kj",
    "/core/local-navigation.js?v=862": "sha384-csyCQbwAuOKLdTT5iv8IZUJqk69fOMxlgmcyDtiyWvpufO8coIjEJPjaxeFXR52v",
    "/core/app.js?v=862": "sha384-7LGymJJ1eM1eVTLwLDPrhyJtxoT2SxRCeEnbLZYu876UEpiDjCcawf+8QCNUj2aj",
    "/styles.css": "sha384-ON5Gnzw8SRdiMnxYVrVwHAXkRCQaXSHd7N5TITIcdLxLLvvdav6yJiF7by3OYBHk",
    "/themes.css": "sha384-HNzjosnmUL9iD7iy/oGm1g4rgb80SmpWKeZG/frZXSU2BK/4wm/3Xk3Fbz4gUa/W",
    "/home-controls.css": "sha384-LAKz6AOkEjjLHnea1SIys8HI+Q5a0MadLTLVVKA9derxjULnXe2ZUgnvs+anyOIb",
    "/wallpaper.js": "sha384-fyF8vhpUNqQ3xIErZjLUzV332NhF3N3ph33e8dgZAW6wJjqsL/t7pMyNGWgh5AAx",
    "/index.html": "sha384-olTCRXbf+pqDtgRC2o1z2CBozEFacCKuTajbLO9UXPmSjBZZfDYsfCCQ8kD444BI",
    "/": "sha384-olTCRXbf+pqDtgRC2o1z2CBozEFacCKuTajbLO9UXPmSjBZZfDYsfCCQ8kD444BI"
};
const V3 = {
    "/v3/manifest.json": "sha384-8zbeeiH91AOVIbIT8w35JJhJQi8zLqpncJyIWb9H2B98Z/HF78bzByyQKxLaSqDf",
    "/v3/home.js": "sha384-c5PASEuWs9XhMstYXfyxxDXlRGynaRdoFhuC8QDP1AD31XIgQLkmRyqfTeOR39AX",
    "/v3/optics.js": "sha384-kiEEGRqs8sZk2bgy+xSA5NH5tGW3+EoqWIyDQLqzNZEdpdgyKL+t/M6BPSy5JJmc",
    "/v3/home.css": "sha384-J5UkdYHdi1+BBaZMHOkEmHJgNERYfRfxz3FJ5h4ievixNnkyOY2ZcxAAHYx68mg5",
    "/v3/share.css": "sha384-MEnOhx2411KMvzpGwBUPAneKcRu09rJ4jKyJ91zwolTuyYa2/CBg5jX0kh/TCSJ+",
    "/v3/ui.css": "sha384-Oa6uLfeKVHxBzj/2oEaVjqfrlavHAtYzbn5TNHHhsRGo5iSo3pWqBDATIiPpyTNh",
    "/v3/surfaces.css": "sha384-xJ2IMSy2mWK8ZgCsMps5ehYjMKhodeiNE32Z4hf+sV2e7frsM4FYJ1B4T56/ARP3",
    "/v3/sky.webp": "sha384-9OnuPvSvIM7ZIlUO5d4d2qKkPvP6/R+mZl2jSXo+lXun/+vtv9BJ3nU+mgXPTACN"
};
// 新版静态资源仅在访问新版时预热，管理、接口和取件响应均不入缓存。
let warming;
async function warmV3() {
    warming ??= caches.open(CACHE).then(async cache => {
        const missing = [], optional = [];
        for (const [path, integrity] of Object.entries(V3)) {
            const request = new Request(new URL(path, self.location.origin), { integrity, cache: 'no-cache' });
            const hit = await cache.match(request);
            if (!hit || !await matchesDigest(hit, integrity)) {
                // 动效缺件时仍可离线搜索和切换分类。
                (path === '/v3/optics.js' ? optional : missing).push(request);
            }
        }
        if (missing.length) await cache.addAll(missing);
        if (optional.length) await cache.addAll(optional);
    }).finally(() => { warming = null; });
    return warming;
}
async function prepareUpdate(version) {
    if (!/^pabu-v\d+$/.test(CACHE) || !/^\d+\.\d+\.\d+$/.test(version)) return null;
    const cache = await caches.open(CACHE);
    const home = await cache.match(new Request(new URL('/', self.location.origin)));
    if (!home || !await committed(cache, '/') || !await matchesDigest(home.clone(), SHELL['/'])) return null;
    if (!(await home.text()).includes('<meta name="pabu-version" content="' + version + '">')) return null;
    await warmV3();
    return version;
}

self.addEventListener('message', event => {
    if (event.data?.type === 'pabu-prepare-update' && event.ports?.[0]) {
        event.waitUntil(prepareUpdate(event.data.version).catch(() => null)
            .then(ready => event.ports[0].postMessage({ ready })));
    }
    if (event.data?.type === 'pabu-write-mode') {
        event.ports?.[0]?.postMessage({ readOnly: CACHE.endsWith('-safe') });
    }
    if (event.data?.type === 'warm-v3') event.waitUntil(warmV3().catch(() => {}));
});
const ASSETS = [
    '/fonts/inter-tight-latin-variable.woff2',
    '/pabu-tab.svg', '/pabu.svg', '/manifest.json'
];
// 非首屏模块仅在首次使用时缓存。
const ASSET_PATHS = new Set([
    ...ASSETS, '/admin.css', '/bookmark-backup.js', '/admin.js', '/bookmark-icons.js', '/rtc-transfer.js', '/lib/qrcode.js',
    '/liquid-glass.js'
]);
const IMMUTABLE_PATHS = new Set([
    '/fonts/inter-tight-latin-variable.woff2', '/lib/qrcode.js', '/pabu-tab.svg', '/pabu.svg'
]);

async function matchesDigest(response, integrity) {
    const hash = await crypto.subtle.digest('SHA-384', await response.clone().arrayBuffer());
    return 'sha384-' + btoa(String.fromCharCode(...new Uint8Array(hash))) === integrity;
}

function manifestRequest() {
    return new Request(new URL('/.pabu-shell-integrity', self.location.origin));
}

function shellRequests(mode) {
    return Object.entries(SHELL).map(([path, integrity]) =>
        new Request(new URL(path, self.location.origin), { integrity, cache: mode }));
}

function saveManifest(cache) {
    return cache.put(manifestRequest(), new Response(JSON.stringify({ cache: CACHE, shell: SHELL })));
}

// 从已经通过首页 SRI 的同批载荷恢复独立脚本键。先核对全部四项，再写入任何脚本。
async function cacheCore(cache, home, scripts) {
    const packed = (await home.text()).match(/const packed = '([A-Za-z0-9+/=]+)'/);
    if (!packed || scripts.length !== 4) throw Error('首页脚本清单缺失');
    const bytes = Uint8Array.from(atob(packed[1]), c => c.charCodeAt(0));
    const stream = new Response(bytes).body.pipeThrough(new DecompressionStream('gzip'));
    const sources = await new Response(stream).json();
    if (!Array.isArray(sources) || sources.length !== scripts.length) throw Error('首页脚本数量错误');
    const responses = await Promise.all(scripts.map(async (request, i) => {
        const response = new Response(sources[i], { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
        if (typeof sources[i] !== 'string' || !await matchesDigest(response, request.integrity)) {
            throw Error('首页脚本摘要错误');
        }
        return response;
    }));
    for (const [i, request] of scripts.entries()) await cache.put(request, responses[i]);
}

async function cacheShell(cache, installing = false) {
    const shared = SHELL['/'] === SHELL['/index.html'];
    const scripts = typeof DecompressionStream === 'function'
        ? shellRequests('reload').filter(request => new URL(request.url).pathname.startsWith('/core/')) : [];
    const load = mode => {
        const requests = shellRequests(mode).filter(request =>
            (!shared || new URL(request.url).pathname !== '/index.html') &&
            !scripts.some(script => script.url === request.url));
        return cache.addAll(installing ? [...ASSETS, ...requests] : requests);
    };
    if (installing) {
        try {
            await load('force-cache');
        } catch (error) {
            // addAll 对摘要不符的旧 HTTP 响应抛出 TypeError，整批强制重取一次。
            if (error.name !== 'TypeError') throw error;
            await load('reload');
        }
    } else {
        await load('reload');
    }
    const home = await cache.match(new Request(new URL('/', self.location.origin)));
    if (scripts.length) await cacheCore(cache, home.clone(), scripts);
    if (shared) {
        await cache.put(new Request(new URL('/index.html', self.location.origin)), home);
    }
    await saveManifest(cache);
}

self.addEventListener('install', event => {
    event.waitUntil(caches.open(CACHE).then(async cache => {
        for (const request of shellRequests('force-cache')) {
            const existing = await caches.match(request, { cacheName: CACHE });
            if (existing && !await matchesDigest(existing, request.integrity)) {
                throw Error('缓存代号冲突，已保留原资源');
            }
        }
        await cacheShell(cache, true);
        return self.skipWaiting();
    }));
});

async function inspectHistory(name) {
    const version = name.slice('pabu-v'.length);
    const legacy = Number.parseInt(version, 10) < 54;
    const paths = ['/', '/index.html', '/styles.css', '/themes.css', legacy ? '/admin.css' : '/home-controls.css',
        ...['navigation-schema', 'share-code', 'local-navigation', 'app'].map(file =>
            (Number.parseInt(version, 10) >= 66 ? '/core/' : '/') + file + '.js' + (legacy ? '' : '?v=' + version))];
    if (Number.parseInt(version, 10) >= 290) paths.push('/wallpaper.js');
    const match = request => caches.match(request, { cacheName: name });
    const assets = await Promise.all(paths.map(path => match(new Request(new URL(path, self.location.origin)))));
    const result = { entry: !!assets[0], complete: false };
    if (assets.every(Boolean)) {
        const manifest = await match(manifestRequest());
        const data = manifest && await manifest.json().catch(() => null);
        if (data?.cache === name && paths.every(path => typeof data.shell?.[path] === 'string')) {
            const checks = await Promise.all(assets.map((asset, i) =>
                asset.ok && matchesDigest(asset, data.shell[paths[i]]).catch(() => false)));
            result.complete = checks.every(Boolean);
        } else {
            // 历史包缺少可核对摘要时保留候选，继续向前寻找已验证版本。
            result.unverified = true;
        }
    }
    return result;
}

self.addEventListener('activate', event => {
    event.waitUntil(caches.keys().then(async keys => {
        const keep = new Set([CACHE]);
        // 多个保留类别可指向同一版本。优先选择入口、核心脚本和样式齐全的缓存。
        const inspected = new Map();
        const inspect = async name => {
            if (inspected.has(name)) return inspected.get(name);
            const result = await inspectHistory(name);
            if (result.unverified) keep.add(name);
            inspected.set(name, result);
            return result;
        };
        const versions = keys.filter(key => /^pabu-v\d+(?:-safe|-compat)?$/.test(key)).reverse();
        for (const pattern of [/^pabu-v\d+(?:-compat)?$/, /^pabu-v\d+$/, /-safe$/]) {
            let fallback;
            for (const name of versions) {
                if (!pattern.test(name) || (name === CACHE && !name.endsWith('-safe'))) continue;
                const candidate = await inspect(name);
                if (candidate.complete) { fallback = name; break; }
                if (candidate.entry) fallback ??= name;
            }
            if (fallback) keep.add(fallback);
        }
        await Promise.all(versions.filter(name => !keep.has(name)).map(name => caches.delete(name)));
        return self.clients.claim();
    }));
});

// 清单最后提交。修复前按摘要记录仍可用的键，重启后也不能把半成品补进这份记录。
function repairRequest() {
    return new Request(new URL('/.pabu-shell-repair', self.location.origin));
}

async function repairBatch(cache) {
    const journal = repairRequest();
    // 上次可能在提交清单后、删除修复记录前退出。有效清单始终开启新一轮核对。
    const manifest = await cache.match(manifestRequest());
    if (manifest || !await cache.match(journal)) {
        const available = [];
        if (manifest) {
            for (const [path, hash] of Object.entries(SHELL)) {
                const hit = await cache.match(new Request(new URL(path, self.location.origin)));
                if (hit && await matchesDigest(hit, hash)) available.push(path);
            }
        }
        await cache.put(journal, new Response(JSON.stringify(available)));
    }
    await cache.delete(manifestRequest());
    await cacheShell(cache);
    await cache.delete(journal);
}

async function committed(cache, path) {
    if (await cache.match(manifestRequest())) return true;
    const journal = await cache.match(repairRequest());
    const available = journal && await journal.json().catch(() => null);
    return Array.isArray(available) && available.includes(path);
}

let repairing;
async function repairShell(cache) {
    repairing ??= repairBatch(cache).finally(() => { repairing = null; });
    await repairing;
}

self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
    const homeAlias = !url.search && (url.pathname === '/classic/' || url.pathname === '/classic');
    const path = homeAlias ? '/' : url.pathname + url.search;
    if (V3[path]) {
        event.respondWith(caches.open(CACHE).then(async cache => {
            const hit = await cache.match(event.request);
            if (hit && await matchesDigest(hit, V3[path])) return hit;
            const res = await fetch(new Request(event.request.url, { integrity: V3[path], cache: 'no-cache' }));
            if (res.ok) await cache.put(event.request, res.clone()).catch(() => {});
            return res;
        }));
        return;
    }
    const shellRequest = homeAlias ? new Request(new URL('/', self.location.origin)) : event.request;
    const integrity = path === '/admin.css' ? ADMIN_STYLE : SHELL[path];
    if (integrity) {
        event.respondWith(caches.open(CACHE).then(async cache => {
            const hit = await cache.match(shellRequest);
            if (hit && await matchesDigest(hit, integrity) &&
                (path === '/admin.css' || await committed(cache, path))) return hit;
            // 后台样式单独按需补取，首页缺件或损坏时校验整组。
            if (path === '/admin.css') {
                await cache.addAll([new Request(event.request.url, { integrity, cache: 'reload' })]);
            } else {
                await repairShell(cache);
            }
            const repaired = await cache.match(shellRequest);
            if (!repaired || !await matchesDigest(repaired, integrity)) throw Error('资源恢复失败');
            return repaired;
        }).catch(() => new Response('本版资源暂时无法恢复，请联网后重试并保留其他页面的输入。', {
            status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
        })));
        return;
    }
    const homeModule = ['/liquid-glass.js', '/bookmark-icons.js'].includes(url.pathname)
        && url.search === '?v=' + CACHE.slice('pabu-v'.length);
    if ((url.search && !homeModule) || !ASSET_PATHS.has(url.pathname)) return;
    const fetchAndCache = () => fetch(event.request).then(response => {
        if (response.ok) {
            // 浏览器接收响应后就可能读取正文，必须在异步打开缓存前复制。
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE).then(cache => cache.put(event.request, copy)));
        }
        return response;
    });
    // 显式图标复查必须看到源站当前字节，普通离线展示仍使用静态缓存。
    if (event.request.cache === 'no-store' && ['/pabu-tab.svg', '/pabu.svg'].includes(url.pathname)) return;
    if (IMMUTABLE_PATHS.has(url.pathname)) {
        event.respondWith(caches.match(event.request, { cacheName: CACHE }).then(cached => cached || fetchAndCache()));
        return;
    }
    // 非核心资源网络优先，离线只使用当前缓存。
    event.respondWith(fetchAndCache().catch(() => caches.match(event.request, { cacheName: CACHE })));
});

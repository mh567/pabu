'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const schema = require('../public/navigation-schema');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
const has = (source, pattern, message) => assert.ok(pattern.test(source), message);
const config = iconUrl => ({
    theme: 'auto', showBookmarkIcons: true, searchEngine: 'one',
    searchEngines: [{ id: 'one', name: 'Search', url: 'https://example.com/?q=' }],
    categories: [{ id: 'cat', name: 'Work', bookmarks: [{ id: 'bm', title: 'Example', url: 'https://example.com/', ...(iconUrl === undefined ? {} : { iconUrl }) }] }]
});
const iconModule = () => require('../public/bookmark-icons');
async function withGlobals(values, run) {
    const originals = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    try { return await run(); }
    finally {
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    }
}

test('bookmark icons: optional custom URL survives schema projection and validates HTTP(S) without credentials', () => {
    const value = config('https://cdn.example/icon.png');
    assert.equal(schema.validate(value), value);
    assert.equal(schema.publicConfig(value).categories[0].bookmarks[0].iconUrl, 'https://cdn.example/icon.png');
    for (const url of ['javascript:alert(1)', 'https://user:pass@example.com/icon.png', 'https://example.com/icon.png#private', 'https://x/'.padEnd(2050, 'a')]) {
        assert.throws(() => schema.validate(config(url)));
    }
});

test('bookmark icons: client uses a persistent isolated cache and bounded cancellable loading', () => {
    const app = read('app.js');
    const icons = read('bookmark-icons.js');
    has(icons, /pabu-bookmark-icons-v1/, 'uses the dedicated persistent icon cache');
    has(icons, /cache:\s*['"]no-store['"]/, 'fetches server icons without browser HTTP cache');
    has(icons, /If-None-Match/, 'sends the cached validator');
    has(icons, /IntersectionObserver/, 'loads icons only near the visible grid');
    has(icons, /AbortController/, 'cancels work when it is no longer needed');
    has(icons, /25_?000/, 'caps API work at 25 seconds');
    has(icons, /8_?000/, 'caps internal candidate sequence at 8 seconds');
    has(icons, /3_?000/, 'caps a direct image candidate at 3 seconds');
    has(icons, /favicon\.ico/, 'tries internal favicon.ico');
    has(icons, /favicon\.png/, 'tries internal favicon.png');
    has(icons, /apple-touch-icon\.png/, 'tries internal apple touch icon');
    has(app, /data-icon-url/, 'keeps custom image address on direct browser path');
    assert.ok(!/encodeURIComponent\(bm\.iconUrl\)/.test(icons), 'custom image address is never sent through the server');
});

test('bookmark icons: editing and settings expose custom address, refresh, and local cache clearing', () => {
    const app = read('app.js');
    const html = read('index.html');
    has(app, /自定义图标地址/, 'bookmark editor contains the custom icon field');
    has(app, /刷新图标/, 'bookmark editor has a refresh action');
    has(html, /localClearIconCacheBtn/, 'settings contains local cache clearing control');
    has(app, /localClearIconCacheBtn/, 'clear action is connected');
});

test('bookmark icons: service worker upgrades preserve the dedicated icon cache', () => {
    const sw = read('sw.js');
    has(sw, /pabu-bookmark-icons-v1/, 'activation cleanup preserves dedicated icon cache');
    has(sw, /const CACHE = 'pabu-v862'/, 'new icon module is installed through a new static cache version');
});

test('bookmark icons: cache and request coordination live in a shared client module', () => {
    const methods = iconModule();
    assert.equal(typeof methods.initBookmarkIcons, 'function');
    assert.equal(typeof methods.fetchBookmarkIcon, 'function');
});

test('bookmark icons: App copies non-enumerable module methods before startup', () => {
    const methods = iconModule();
    const app = read('app.js');
    assert.equal(Object.prototype.propertyIsEnumerable.call(methods, 'initBookmarkIcons'), false);
    has(app, /Object\.getOwnPropertyDescriptors\(window\.BookmarkIconMethods\)/, 'copies class prototype descriptors');
    const descriptors = Object.getOwnPropertyDescriptors(methods);
    delete descriptors.constructor;
    const prototype = {};
    Object.defineProperties(prototype, descriptors);
    assert.equal(typeof prototype.initBookmarkIcons, 'function');
});

test('bookmark icons: unloaded images stay outside flex layout until loaded', () => {
    const app = read('app.js');
    has(app, /data-icon-state="idle" style="display:none"/, 'the image is outside flex layout until it loads');
    const image = app.match(/<img class="bookmark-icon"[^>]+>/)[0];
    assert.match(image, /loading="eager"/, 'the visibility queue starts loading hidden images without native lazy loading blocking onload');
});

test('bookmark icons: visibility observer tracks the bookmark when its image is hidden', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    const image = {};
    const card = {
        matches: selector => selector === '.bookmark',
        querySelector: selector => selector === '.bookmark-icon[data-icon-mode]' ? image : null
    };
    image.closest = selector => selector === '.bookmark' ? card : null;
    let observed;
    let queued;
    let cancelled = 0;
    class Observer {
        constructor(callback) { this.callback = callback; }
        observe(target) { observed = target; }
        unobserve() {}
    }
    app.queueBookmarkIcon = target => { queued = target; };
    app.cancelBookmarkIcon = () => { cancelled++; };
    const source = read('bookmark-icons.js');
    has(source, /bookmarkIconObserver\.observe\(this\.bookmarkIconObserverTarget\(img\)\)/, 'observes the card, which remains measurable while the image is hidden');
    await withGlobals({
        window: { IntersectionObserver: Observer, addEventListener() {} },
        IntersectionObserver: Observer,
        document: { addEventListener() {} }
    }, async () => {
        app.initBookmarkIcons();
        app.bookmarkIconObserver.observe(app.bookmarkIconObserverTarget(image));
        assert.equal(observed, card);
        app.bookmarkIconObserver.callback([{ target: card, isIntersecting: true, intersectionRatio: 1 }]);
        app.bookmarkIconObserver.callback([{ target: card, isIntersecting: false, intersectionRatio: 0 }]);
    });
    assert.equal(queued, image);
    assert.equal(cancelled, 0, 'scrolling away does not abort an already queued icon request');
});

test('bookmark icons: local and reserved hosts bypass the server icon endpoint', () => {
    const app = read('bookmark-icons.js');
    const begin = app.indexOf('        bookmarkIconIsPrivate(url) {');
    const end = app.indexOf('\n        bookmarkIconImage(', begin);
    assert.ok(begin >= 0 && end > begin);
    const classify = vm.runInNewContext(`({${app.slice(begin, end)}}).bookmarkIconIsPrivate`);
    for (const address of ['http://router.home.', 'http://router.local', 'http://192.168.1.1', 'http://100.100.2.3', 'http://203.0.113.4', 'http://[::]', 'http://[fd00::1]']) {
        assert.equal(classify(new URL(address)), true, `${address} is loaded directly by the browser`);
    }
    assert.equal(classify(new URL('https://example.com')), false);
});

test('bookmark icons: normal and manual refresh use the same origin key', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    let refreshTask;
    app.bookmarkIconCacheEpoch = 0;
    app.bookmarkIconIsPrivate = () => false;
    app.bookmarkIconController = () => new AbortController();
    app.withBookmarkIconTimeout = (_task, run) => run();
    app.loadAutomaticBookmarkIcon = async task => { refreshTask = task; return { blob: new Blob(['x']) }; };
    await app.refreshBookmarkIcon({ url: 'https://example.test/path' });
    assert.equal(refreshTask.key, 'auto:https://example.test');
});

test('bookmark icons: offline visible entries still enter the cache-reading queue', () => {
    const methods = iconModule();
    const app = Object.create(methods);
    let started = false;
    app.bookmarkIconTasks = new Map();
    app.bookmarkIconImageTasks = new WeakMap();
    app.bookmarkIconQueue = [];
    app.bookmarkIconCacheEpoch = 0;
    app.bookmarkIconActive = 0;
    app.bookmarkIconController = () => new AbortController();
    app.runBookmarkIconTask = async task => { started = true; clearTimeout(task.timeout); app.bookmarkIconActive--; };
    app.fillBookmarkIconQueue = () => {};
    return withGlobals({
        navigator: { onLine: false },
        document: { hidden: false }
    }, () => {
        const img = { isConnected: true, dataset: { iconMode: 'auto', bookmarkUrl: 'https://example.test/', iconState: 'idle' } };
        app.queueBookmarkIcon(img, 1);
        assert.equal(started, true);
    });
});

test('bookmark icons: API fetch carries its abort signal and manual refresh uses the same key', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    const controller = app.bookmarkIconController();
    let options;
    const writes = [];
    app.bookmarkIconMemory = new Map();
    app.bookmarkIconHash = async () => null;
    app.readBookmarkIcon = async () => null;
    app.writeBookmarkIcon = async (key, record) => writes.push({ key, record });
    app.withBookmarkIconLock = (_hash, _signal, run) => run();
    const task = { key: 'auto:https://example.test', url: new URL('https://example.test/path'), controller, epoch: 0 };
    await withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: async (_url, value) => {
            options = value;
            return {
                ok: true, status: 200, type: 'basic',
                headers: { get: name => ({ 'content-type': 'image/png', etag: '"test"', 'x-pabu-icon-source': 'html', 'x-pabu-icon-validated-at': new Date().toISOString() })[name.toLowerCase()] || null },
                body: new Blob([new Uint8Array([1, 2, 3])]).stream()
            };
        }
    }, async () => {
        app.validateBookmarkIconBlob = async () => {};
        await app.fetchBookmarkIcon(task, { refresh: true });
    });
    assert.equal(options.signal, controller.signal);
    assert.equal(writes[0].key, task.key);
    assert.equal(writes[0].record.source, 'html');
});

test('bookmark icons: a failed lock fallback does not retry the icon request', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    let calls = 0;
    let value = null;
    await withGlobals({
        navigator: {},
        localStorage: {
            getItem() { return value; },
            setItem(_key, next) { value = next; },
            removeItem() { value = null; }
        }
    }, async () => {
        await assert.rejects(app.withBookmarkIconLock('hash', new AbortController().signal, async () => {
            calls++;
            throw new Error('network failed');
        }), /network failed/);
    });
    assert.equal(calls, 1);
});

test('bookmark icons: invalid image decoding never reaches cache storage', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    const controller = new AbortController();
    let writes = 0;
    app.bookmarkIconMemory = new Map();
    app.bookmarkIconHash = async () => null;
    app.readBookmarkIcon = async () => null;
    app.writeBookmarkIcon = async () => { writes++; };
    app.withBookmarkIconLock = (_hash, _signal, run) => run();
    app.validateBookmarkIconBlob = async () => { throw new Error('image decode failed'); };
    const task = { key: 'auto:https://bad-image.test', url: new URL('https://bad-image.test'), controller, epoch: 0 };
    await withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: async () => ({
            ok: true, status: 200, type: 'basic',
            headers: { get: name => name.toLowerCase() === 'content-type' ? 'image/png' : null },
            body: new Blob([new Uint8Array([1, 2, 3])]).stream()
        })
    }, async () => assert.rejects(app.fetchBookmarkIcon(task), /image decode failed/));
    assert.equal(writes, 0);
});

test('bookmark icons: same-origin custom images stop streaming at 2 MiB and omit credentials', async () => {
    const app = Object.create(iconModule());
    const task = { key: 'custom:https://pabu.test/icon.png', url: new URL('https://pabu.test/icon.png'), mode: 'custom', controller: app.bookmarkIconController(), epoch: 0 };
    let options;
    let reads = 0;
    let cancelled = 0;
    const body = { getReader: () => ({
        async read() { reads++; return { done: false, value: new Uint8Array(reads === 1 ? 1024 * 1024 : 1024 * 1024 + 1) }; },
        async cancel() { cancelled++; },
        releaseLock() {}
    }) };
    app.readBookmarkIcon = async () => null;
    app.loadBookmarkImage = async () => { throw new Error('oversized icon must not fall back to an unbounded image load'); };
    await withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: async (_url, value) => {
            options = value;
            return { ok: true, type: 'basic', body, headers: { get: name => name.toLowerCase() === 'content-type' ? 'image/png' : null }, arrayBuffer: async () => { throw new Error('arrayBuffer must not be used'); } };
        }
    }, async () => assert.rejects(app.loadDirectBookmarkIcon(task), /图标文件过大/));
    assert.equal(options.credentials, 'omit');
    assert.equal(reads, 2);
    assert.equal(cancelled, 1);
});

test('bookmark icons: a 304 without a local image retries once without its validator', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    const task = { key: 'auto:https://empty-cache.test', url: new URL('https://empty-cache.test'), controller: app.bookmarkIconController(), epoch: 0 };
    const requests = [];
    const writes = [];
    app.bookmarkIconHash = async () => null;
    app.readBookmarkIcon = async () => ({ etag: '"cached"' });
    app.writeBookmarkIcon = async (_key, record) => writes.push(record);
    app.withBookmarkIconLock = (_hash, _signal, run) => run();
    app.validateBookmarkIconBlob = async () => {};
    await withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: async (_url, options) => {
            requests.push(options.headers['If-None-Match']);
            if (requests.length === 1) return { ok: false, status: 304, type: 'basic', headers: { get: () => null } };
            return {
                ok: true, status: 200, type: 'basic',
                headers: { get: name => name.toLowerCase() === 'content-type' ? 'image/png' : null },
                body: new Blob([new Uint8Array([1, 2, 3])]).stream()
            };
        }
    }, async () => app.fetchBookmarkIcon(task));
    assert.deepEqual(requests, ['"cached"', undefined]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].blob.type, 'image/png');
});

test('bookmark icons: aborting a task cancels its in-flight API fetch', async () => {
    const app = Object.create(iconModule());
    const controller = app.bookmarkIconController();
    const task = { key: 'auto:https://cancel.test', url: new URL('https://cancel.test'), controller, epoch: 0 };
    app.bookmarkIconHash = async () => null;
    app.readBookmarkIcon = async () => null;
    app.withBookmarkIconLock = (_hash, _signal, run) => run();
    let requested;
    const pending = withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: (_url, options) => new Promise((_resolve, reject) => {
            requested = options.signal;
            options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        })
    }, () => app.fetchBookmarkIcon(task));
    while (!requested) await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, error => error.name === 'AbortError');
});

test('bookmark icons: 429 and 503 obey Retry-After without counting a content failure', async () => {
    const methods = iconModule();
    const app = Object.create(methods);
    const task = { key: 'auto:https://busy.test', url: new URL('https://busy.test'), mode: 'auto', controller: app.bookmarkIconController(), epoch: 0, images: new Set(), deadline: Date.now() + 25000 };
    let stored;
    app.bookmarkIconHash = async () => null;
    app.readBookmarkIcon = async () => null;
    app.writeBookmarkIcon = async (_key, record) => { stored = record; };
    app.withBookmarkIconLock = (_hash, _signal, run) => run();
    app.bookmarkIconTasks = new Map([[task.key, task]]);
    app.bookmarkIconActive = 1;
    app.bookmarkIconQueue = [];
    app.fillBookmarkIconQueue = () => {};
    app.pumpBookmarkIcons = () => {};
    app.bookmarkIconCacheEpoch = 0;
    app.bookmarkIconImageTasks = new WeakMap();
    const before = Date.now();
    await withGlobals({
        navigator: { onLine: true },
        location: { origin: 'https://pabu.test' },
        fetch: async () => ({ ok: false, status: 503, type: 'basic', headers: { get: name => name.toLowerCase() === 'retry-after' ? '4' : null } })
    }, () => app.runBookmarkIconTask(task));
    assert.ok(stored.nextRetryAt >= before + 3900 && stored.nextRetryAt <= before + 4100, `retry delay was ${stored.nextRetryAt - before}ms`);
    assert.equal(stored.failureCount, 0);
    assert.equal(stored.nextCheckAt, stored.nextRetryAt);
});

test('bookmark icons: in-memory records obey entry and byte limits with LRU eviction', async () => {
    const app = Object.create(iconModule());
    app.bookmarkIconMemory = new Map();
    app.bookmarkIconMemoryBytes = 0;
    const blob = new Blob([new Uint8Array(2 * 1024 * 1024)]);
    for (let i = 0; i < 17; i++) app.rememberBookmarkIcon(`key:${i}`, { blob, lastUsedAt: i });
    assert.equal(app.bookmarkIconMemory.size, 16);
    assert.equal(app.bookmarkIconMemory.has('key:0'), false);
    assert.equal(app.bookmarkIconMemoryBytes, 32 * 1024 * 1024);
    const countLimited = Object.create(iconModule());
    countLimited.bookmarkIconMemory = new Map();
    countLimited.bookmarkIconMemoryBytes = 0;
    for (let i = 0; i < 500; i++) countLimited.rememberBookmarkIcon(`item:${i}`, { blob: null });
    await withGlobals({ window: {} }, () => countLimited.readBookmarkIcon('item:0'));
    countLimited.rememberBookmarkIcon('item:new', { blob: null });
    assert.equal(countLimited.bookmarkIconMemory.has('item:0'), true);
    assert.equal(countLimited.bookmarkIconMemory.has('item:1'), false);
    assert.equal(countLimited.bookmarkIconMemory.has('item:new'), true);
});

test('bookmark icons: persistent cache trims old metadata entries over its entry limit', async () => {
    const app = Object.create(iconModule());
    const records = new Map();
    const keyOf = value => typeof value === 'string' ? value : value.url;
    const cache = {
        async keys() { return [...records.keys()].map(url => new Request(url)); },
        async match(key) { return records.get(keyOf(key))?.clone(); },
        async put(key, response) { records.set(keyOf(key), response.clone()); },
        async delete(key) { return records.delete(keyOf(key)); }
    };
    for (let i = 0; i < 501; i++) {
        const key = `https://pabu.test/__pabu_bookmark_icon_cache__/${i}/meta`;
        await cache.put(new Request(key), new Response(JSON.stringify({ lastUsedAt: i })));
    }
    await app.trimBookmarkIconCache(cache);
    assert.equal((await cache.keys()).length, 500);
    assert.equal(await cache.match('https://pabu.test/__pabu_bookmark_icon_cache__/0/meta'), undefined);
    assert.ok(await cache.match('https://pabu.test/__pabu_bookmark_icon_cache__/500/meta'));
});

test('bookmark icons: persistent cache enforces its byte limit and expires old failures', async () => {
    const app = Object.create(iconModule());
    const records = new Map();
    const keyOf = value => typeof value === 'string' ? value : value.url;
    const cache = {
        async keys() { return [...records.keys()].map(url => new Request(url)); },
        async match(key) { return records.get(keyOf(key))?.clone(); },
        async put(key, response) { records.set(keyOf(key), response.clone()); },
        async delete(key) { return records.delete(keyOf(key)); }
    };
    const meta = (id, value) => cache.put(new Request(`https://pabu.test/__pabu_bookmark_icon_cache__/${id}/meta`), new Response(JSON.stringify(value)));
    await meta('large-old', { lastUsedAt: 1, byteSize: 24 * 1024 * 1024 });
    await meta('large-new', { lastUsedAt: 2, byteSize: 24 * 1024 * 1024 });
    await meta('expired-failure', { lastUsedAt: Date.now() - 8 * 86400000, failure: 'fetch' });
    await app.trimBookmarkIconCache(cache);
    assert.equal(await cache.match('https://pabu.test/__pabu_bookmark_icon_cache__/large-old/meta'), undefined);
    assert.ok(await cache.match('https://pabu.test/__pabu_bookmark_icon_cache__/large-new/meta'));
    assert.equal(await cache.match('https://pabu.test/__pabu_bookmark_icon_cache__/expired-failure/meta'), undefined);
});

test('bookmark icons: quota errors trim without clearing the cache and retry the current write once', async () => {
    const app = Object.create(iconModule());
    const records = new Map();
    let failOnce = true;
    let deletions = 0;
    const cache = {
        async keys() { return [...records.keys()].map(url => new Request(url)); },
        async match(key) { return records.get(typeof key === 'string' ? key : key.url)?.clone(); },
        async put(key, response) {
            if (failOnce) { failOnce = false; const error = new Error('quota exceeded'); error.name = 'QuotaExceededError'; throw error; }
            records.set(typeof key === 'string' ? key : key.url, response.clone());
        },
        async delete(key) { return records.delete(typeof key === 'string' ? key : key.url); }
    };
    const cacheStorage = { async open() { return cache; }, async delete() { deletions++; records.clear(); return true; } };
    app.bookmarkIconMemory = new Map();
    app.bookmarkIconMemoryBytes = 0;
    app.bookmarkIconCacheEpoch = 0;
    app.bookmarkIconCacheKey = async (_key, part) => new Request(`https://pabu.test/__pabu_bookmark_icon_cache__/current/${part}`);
    await withGlobals({ navigator:{locks:storageLocks()}, window: { caches: cacheStorage }, caches: cacheStorage }, () => app.writeBookmarkIcon('auto:https://quota.test', { blob: new Blob(['image']), type: 'image/png' }));
    assert.equal(deletions, 0);
    assert.equal(records.size, 2);
});

test('bookmark icons: cached backoff does not count as a new failed request', async () => {
    const app = Object.create(iconModule());
    const img = { isConnected: true, dataset: { iconState: 'queued' } };
    const task = { key: 'auto:https://cooldown.test', mode: 'auto', controller: app.bookmarkIconController(), images: new Set([img]), deadline: Date.now() + 25000 };
    let failures = 0;
    app.loadAutomaticBookmarkIcon = async () => ({ nextCheckAt: Date.now() + 60000, nextRetryAt: Date.now() + 60000, failureCount: 3 });
    app.markBookmarkIconFailure = async () => { failures++; };
    app.showBookmarkIconRecord = async () => {};
    app.bookmarkIconTasks = new Map([[task.key, task]]);
    app.bookmarkIconActive = 1;
    app.bookmarkIconQueue = [];
    app.bookmarkIconImageTasks = new WeakMap();
    app.pumpBookmarkIcons = () => {};
    app.fillBookmarkIconQueue = () => {};
    await withGlobals({ navigator: { onLine: true } }, () => app.runBookmarkIconTask(task));
    assert.equal(failures, 0);
    assert.equal(img.dataset.iconState, 'failed');
});

test('bookmark icons: offline cache reads display a saved image without an API request', async () => {
    const app = Object.create(iconModule());
    const record = { blob: new Blob(['saved']), nextCheckAt: 0 };
    let displayed = 0;
    let requests = 0;
    app.readBookmarkIcon = async () => record;
    app.showBookmarkIconRecord = async (_task, value) => { assert.equal(value, record); displayed++; };
    app.bookmarkIconHash = async () => null;
    const task = { key: 'auto:https://offline.test', url: new URL('https://offline.test'), controller: app.bookmarkIconController() };
    await withGlobals({ navigator: { onLine: false }, fetch: async () => { requests++; } }, async () => {
        assert.equal(await app.fetchBookmarkIcon(task), record);
    });
    assert.equal(displayed, 1);
    assert.equal(requests, 0);
});

test('bookmark icons: cached image replacements advance the request sequence', async () => {
    const app = Object.create(iconModule());
    const img = { isConnected: true, dataset: { iconRequest: 'old' }, style: {}, nextElementSibling: null };
    const revoked = [];
    app.bookmarkIconSequence = 0;
    app.bookmarkIconObjectUrls = new WeakMap();
    await withGlobals({ URL: { createObjectURL: () => 'blob:new', revokeObjectURL: value => revoked.push(value) } }, async () => {
        app.bookmarkIconObjectUrls.set(img, 'blob:old');
        await app.showBookmarkIconRecord({ controller: { signal: { aborted: false } }, images: new Set([img]) }, { blob: new Blob(['new']) });
    });
    assert.equal(img.dataset.iconRequest, '1');
    assert.deepEqual(revoked, ['blob:old']);
});

test('bookmark icons: LAN discovery uses declared icons and remembers the successful URL', async () => {
    const app = Object.create(iconModule());
    app.readBookmarkIcon = async () => null;
    app.discoverLocalBookmarkIcons = async () => ['http://192.168.1.1/web/favicon.hash.ico'];
    const attempted = [];
    let saved;
    app.loadBookmarkImage = async url => { attempted.push(url); if (!url.includes('favicon.hash')) throw new Error('404'); return url; };
    app.writeBookmarkIcon = async (_key, record) => { saved = record; };
    const task = { key: 'local:http://192.168.1.1', mode: 'local', url: new URL('http://192.168.1.1/'), controller: new AbortController() };
    await withGlobals({ navigator: { onLine: true }, location: { origin: 'https://pabu.test' } }, async () => {
        assert.equal((await app.loadDirectBookmarkIcon(task)).src, 'http://192.168.1.1/web/favicon.hash.ico');
        assert.equal(saved.src, 'http://192.168.1.1/web/favicon.hash.ico');
        app.readBookmarkIcon = async () => saved;
        app.discoverLocalBookmarkIcons = async () => { throw new Error('must reuse cached URL'); };
        assert.equal((await app.loadDirectBookmarkIcon(task)).src, saved.src);
    });
});

test('bookmark icons: LAN pages without CORS still try the LuCI theme favicon', async () => {
    const app = Object.create(iconModule());
    app.readBookmarkIcon = async () => null;
    app.discoverLocalBookmarkIcons = async () => [];
    app.writeBookmarkIcon = async () => {};
    app.loadBookmarkImage = async url => { if (!url.endsWith('/luci-static/argon/icon/favicon-32x32.png')) throw new Error('404'); return url; };
    const task = { key: 'local:http://192.168.1.1', mode: 'local', url: new URL('http://192.168.1.1/'), controller: new AbortController() };
    await withGlobals({ navigator: { onLine: true }, location: { origin: 'https://pabu.test' } }, async () => {
        assert.equal((await app.loadDirectBookmarkIcon(task)).src, 'http://192.168.1.1/luci-static/argon/icon/favicon-32x32.png');
    });
});

test('bookmark icons: LAN discovery retries the web entry when the root redirect lacks CORS', async () => {
    const app = Object.create(iconModule());
    const requests = [];
    const link = { getAttribute: name => name === 'rel' ? 'shortcut icon' : 'favicon.hash.ico' };
    await withGlobals({
        DOMParser: class { parseFromString() { return { querySelectorAll: () => [link] }; } },
        fetch: async (url, options) => {
            requests.push(url);
            assert.equal(options.credentials, 'omit');
            if (requests.length === 1) throw new TypeError('Failed to fetch');
            return { ok: true, url, headers: new Headers({ 'content-type': 'text/html' }), body: new Blob(['<html>']).stream() };
        }
    }, async () => {
        const task = { url: new URL('http://192.168.1.1:8096/'), controller: new AbortController() };
        assert.deepEqual(await app.discoverLocalBookmarkIcons(task), ['http://192.168.1.1:8096/web/favicon.hash.ico']);
        assert.deepEqual(requests, ['http://192.168.1.1:8096/', 'http://192.168.1.1:8096/web/']);
    });
});

test('bookmark icons: public direct loading precedes the server and reuses its remembered URL', async () => {
    const app = Object.create(iconModule());
    let cache = { failure: 'fetch', failureCount: 3, nextRetryAt: Date.now() + 7200000 };
    app.readBookmarkIcon = async () => cache;
    app.writeBookmarkIcon = async (_key, value) => { cache = value; };
    const attempted = [];
    app.loadBookmarkImage = async url => { attempted.push(url); if (!url.includes('/static/image/')) throw new Error('404'); return url; };
    app.fetchBookmarkIcon = async () => { throw new Error('server must not be called'); };
    const task = { key: 'auto:https://www.nodeseek.com', url: new URL('https://www.nodeseek.com/private?token=secret'), controller: new AbortController() };
    await withGlobals({ navigator: { onLine: true } }, async () => {
        const result = await app.loadAutomaticBookmarkIcon(task);
        assert.equal(result.src, 'https://www.nodeseek.com/static/image/favicon/favicon-32x32.png');
        assert.equal(cache.failure, undefined);
        attempted.length = 0;
        assert.equal((await app.loadAutomaticBookmarkIcon(task)).src, result.src);
        assert.deepEqual(attempted, [result.src]);
    });
});

test('bookmark icons: public direct failure falls back to the server without involving providers', async () => {
    const app = Object.create(iconModule());
    app.readBookmarkIcon = async () => null;
    const attempts = [];
    app.loadBookmarkImage = async url => { attempts.push(url); throw new Error('blocked'); };
    const result = { blob: new Blob(['cached']) };
    app.fetchBookmarkIcon = async () => { attempts.push('server'); return result; };
    const task = { key: 'auto:https://example.com', url: new URL('https://example.com/bookmark?secret=1'), controller: new AbortController() };
    await withGlobals({ navigator: { onLine: true } }, async () => assert.equal(await app.loadAutomaticBookmarkIcon(task), result));
    assert.ok(attempts.length > 1);
    assert.equal(attempts.at(-1), 'server');
    assert.ok(attempts.slice(0, -1).every(url => new URL(url).origin === task.url.origin && !new URL(url).search));
});

test('bookmark icons: a fresh public Blob bypasses direct probes and network while offline', async () => {
    const app = Object.create(iconModule());
    const cached = { blob: new Blob(['cached']), nextCheckAt: Date.now() + 60000 };
    app.readBookmarkIcon = async () => cached;
    app.loadBookmarkImage = app.fetchBookmarkIcon = async () => { throw new Error('no network expected'); };
    await withGlobals({ navigator: { onLine: false } }, async () => assert.equal(await app.loadAutomaticBookmarkIcon({ key: 'auto:https://example.com' }), cached));
});

test('bookmark icons: strategy upgrades restart failure backoff without discarding saved images', async () => {
    const app = Object.create(iconModule());
    const blob = new Blob(['old']);
    app.readBookmarkIcon = async () => ({ blob, failureCount: 3 });
    let saved;
    app.writeBookmarkIcon = async (_key, record) => { saved = record; };
    await app.markBookmarkIconFailure({ key: 'local:http://router.lan' });
    assert.equal(saved.failureCount, 1);
    assert.equal(saved.blob, blob);
    assert.equal(saved.strategyVersion, 3);
});

test('bookmark icons: writing a direct URL preserves the old disk image', async () => {
    const app = Object.create(iconModule());
    const records = new Map([['https://pabu.test/image', new Response('old')]]);
    const cache = { put: async (key, value) => records.set(key.url, value), delete: async key => records.delete(key.url) };
    app.bookmarkIconMemory = new Map();
    app.bookmarkIconCacheEpoch = 0;
    app.bookmarkIconCacheKey = async (_key, part) => new Request(`https://pabu.test/${part}`);
    app.trimBookmarkIconCache = async () => {};
    const storage = { open: async () => cache };
    await withGlobals({ navigator:{locks:storageLocks()}, window: { caches: storage }, caches: storage }, () => app.writeBookmarkIcon('auto:https://example.com', { src: 'https://example.com/favicon.ico' }, { image: false }));
    assert.equal(await records.get('https://pabu.test/image').text(), 'old');
    assert.equal((await records.get('https://pabu.test/meta').json()).src, 'https://example.com/favicon.ico');
});

test('bookmark icons: current strategy failures retain backoff and cancellation stops fallback', async () => {
    const app = Object.create(iconModule());
    const cached = { failure: 'fetch', strategyVersion: 3, nextRetryAt: Date.now() + 60000 };
    app.readBookmarkIcon = async () => cached;
    app.loadBookmarkImage = app.fetchBookmarkIcon = async () => { throw new Error('must not request'); };
    const controller = new AbortController();
    const task = { key: 'auto:https://example.com', url: new URL('https://example.com'), controller };
    await withGlobals({ navigator: { onLine: true } }, async () => {
        assert.equal(await app.loadAutomaticBookmarkIcon(task), cached);
        app.readBookmarkIcon = async () => null;
        controller.abort();
        await assert.rejects(app.loadAutomaticBookmarkIcon(task), { name: 'AbortError' });
    });
});

test('bookmark icons: manually refreshing a public direct image reports success', async () => {
    const app = Object.create(iconModule());
    app.bookmarkIconController = () => new AbortController();
    app.withBookmarkIconTimeout = (_task, run) => run();
    app.loadAutomaticBookmarkIcon = async (_task, options) => { assert.equal(options.refresh, true); return { src: 'https://example.com/favicon.ico' }; };
    app.markBookmarkIconFailure = async () => { throw new Error('must not mark successful loading as failure'); };
    assert.match((await app.refreshBookmarkIcon({ url: 'https://example.com' },null,false,true)).success, /重新加载，无法比较内容/);
});

for(const mode of ['public','local','custom'])test('H02 手动探测关闭后停止 '+mode,async()=>{
    const app=Object.create(iconModule()),surface={},requests=[];
    const gate=Promise.withResolvers();
    app.readBookmarkIcon=async()=>null;
    app.markBookmarkIconFailure=async()=>{};
    app.discoverLocalBookmarkIcons=async()=>[];
    app.fetchBookmarkIcon=async()=>requests.push('server');
    let signal;
    app.loadBookmarkImage=async(url,ms,s)=>{
        signal=s;requests.push(url);await gate.promise;
        if(mode!=='custom')throw Error('miss');
        return url;
    };
    await withGlobals({location:{origin:'https://home.test'},navigator:{onLine:true}},async()=>{
        const wait=app.refreshBookmarkIcon({url:mode==='local'?'http://192.168.0.1':'https://example.com',
            iconUrl:mode==='custom'?'https://icons.test/a.png':''},surface);
        await new Promise(setImmediate);
        assert.equal(requests.length,1);
        app.cancelManualBookmarkIcons?.(surface);
        gate.resolve();
        const response=await wait;
        assert.equal(requests.length,1);
        assert.equal(signal.aborted,true);
        assert.equal(response,null);
    });
});

for (const mode of ['auto','local']) for (const shared of [false,true,'依次离开']) {
    test('H02旧图 最后消费者离开时停止验证 '+mode+' shared='+shared, async()=>{
        const app = Object.create(iconModule()), requests = [], gate = Promise.withResolvers();
        const image = () => ({isConnected:true,style:{},removeAttribute(){},
            dataset:{iconMode:mode,bookmarkUrl:mode==='auto'?'https://example.test/':'http://192.168.0.1/'},
            set src(value){this.onload?.();}});
        const first=image(), second=image(), listen={addEventListener(){}};
        await withGlobals({window:listen,document:listen,navigator:{onLine:true},location:{origin:'https://home.test'},
            fetch:async url=>{requests.push(String(url));return new Response('',{status:404});}},async()=>{
            app.initBookmarkIcons();
            const stale={blob:new Blob(['old']),nextCheckAt:1};
            app.readBookmarkIcon=async()=>stale;
            app.fillBookmarkIconQueue=()=>{};
            app.markBookmarkIconFailure=async()=>{};
            app.bookmarkIconHash=async()=> 'hash';
            app.withBookmarkIconLock=async(hash,signal,work)=>{await gate.promise;return work();};
            app.discoverLocalBookmarkIcons=async()=>{await gate.promise;return [];};
            app.loadBookmarkImage=async url=>{requests.push(url);throw Error('miss');};
            app.queueBookmarkIcon(first);
            if(shared)app.queueBookmarkIcon(second);
            await new Promise(setImmediate);
            const task=app.bookmarkIconImageTasks.get(first);
            assert.equal(first.dataset.iconState,'loaded');
            if(shared)assert.equal(second.dataset.iconState,'loaded');
            requests.length=0;
            app.cancelBookmarkIcon(first);
            if(shared==='依次离开'){
                await new Promise(setImmediate);
                assert.equal(task.controller.signal.aborted,false);
                assert.equal(task.images.size,1);
                assert.ok(task.images.has(second));
                assert.equal(app.bookmarkIconImageTasks.get(second),task);
                app.cancelBookmarkIcon(second);
                assert.equal(task.images.size,0);
                assert.equal(app.bookmarkIconObjectUrls.has(second),false);
                assert.equal(app.bookmarkIconImageTasks.has(second),false);
            }
            gate.resolve();
            await new Promise(setImmediate);
            if(shared===true) {
                assert.equal(task.controller.signal.aborted,false);
                assert.ok(requests.length>0);
                app.cancelBookmarkIcon(second);
            } else {
                assert.deepEqual(requests,[]);
                assert.equal(task.controller.signal.aborted,true);
            }
            assert.equal(task.images.has(first),false);
            assert.equal(app.bookmarkIconObjectUrls.has(first),false);
            assert.equal(app.bookmarkIconTasks.size,0);
        });
    });
}

test('H02旧图 缓存展示尚未返回时取消，停止局域网探测',async()=>{
    const app=Object.create(iconModule()),gate=Promise.withResolvers(),requests=[];
    const task={mode:'local',url:new URL('https://device.test/'),controller:new AbortController()};
    app.readBookmarkIcon=async()=>({blob:new Blob(['stale']),nextCheckAt:1});
    app.showBookmarkIconRecord=()=>gate.promise;
    await withGlobals({navigator:{onLine:true},location:{origin:'https://home.test'},
        fetch:async url=>{requests.push(String(url));throw Error('offline');}},async()=>{
        const result=app.loadDirectBookmarkIcon(task);
        await new Promise(setImmediate);
        task.controller.abort();
        gate.resolve();
        await assert.rejects(result);
        assert.deepEqual(requests,[]);
    });
});

for (const readable of [true, false]) test('直连只校验命中地址并复用历史方式 readable=' + readable, async () => {
    const app = Object.create(iconModule()), calls = [];
    const task = { key: 'auto:https://example.test', mode: 'auto', url: new URL('https://example.test/private'), controller: app.bookmarkIconController() };
    let saved;
    app.readBookmarkIcon = async () => saved;
    app.writeBookmarkIcon = async (_, value) => { saved = value; };
    app.loadBookmarkImage = async src => {
        if (!src.endsWith('.png')) throw Error('miss');
        return src;
    };
    app.validateBookmarkIconBlob = async blob => assert.equal(await blob.text(), 'png');
    const fetch = async (url, opts) => {
        calls.push(url);
        assert.equal(opts.credentials, 'omit');
        assert.equal(opts.referrerPolicy, 'no-referrer');
        if (!readable) throw TypeError('CORS');
        return new Response('png', { headers: { 'Content-Type': 'image/png' } });
    };
    await withGlobals({ window: { fetch }, fetch, navigator: { onLine: true } }, async () => {
        await app.loadAutomaticBookmarkIcon(task);
        await app.loadAutomaticBookmarkIcon(task);
        assert.deepEqual(calls, ['https://example.test/favicon.png']);
        assert.equal(Boolean(saved.blob), readable);
        assert.equal(saved.src, calls[0]);
    });
});

test('备用锁覆盖请求执行和拒绝阶段', async () => {
    const app = Object.create(iconModule()), map = new Map();
    const localStorage = {getItem: k => map.get(k), setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k)};
    await withGlobals({ navigator: {}, localStorage }, async () => {
        await assert.rejects(app.withBookmarkIconLock('x', new AbortController().signal, async () => {
            await new Promise(setImmediate);
            assert.equal(map.size, 1);
            throw Error('request');
        }), /request/);
        assert.equal(map.size, 0);
    });
});

test('刷新按实际内容区分结果，冷却及离线不发请求', async () => {
    const app = Object.create(iconModule()), bm = {url:'https://example.test/a'};
    const nav = {onLine:true};
    app.readBookmarkIcon = async () => ({blob:new Blob(['old'])});
    let calls = 0;
    app.loadAutomaticBookmarkIcon = async () => ({blob:new Blob([++calls === 1 ? 'old' : 'new'])});
    await withGlobals({navigator:nav}, async () => {
        assert.equal((await app.refreshBookmarkIcon(bm,null,false,true)).success, '图标未变化');
        assert.match(await app.refreshBookmarkIcon(bm), /冷却/);
        app.bookmarkIconCooldown.clear();
        assert.equal((await app.refreshBookmarkIcon(bm,null,false,true)).success, '图标已更新');
        nav.onLine = false;
        assert.match(await app.refreshBookmarkIcon(bm), /离线/);
        assert.equal(calls, 2);
    });
});

test('手动重新发现仅向服务端提供公网自动图标的源', async () => {
    const app = Object.create(iconModule()), calls = [];
    app.readBookmarkIcon = async () => null;
    app.bookmarkIconHash = async () => null;
    app.writeBookmarkIcon = async () => {};
    app.validateBookmarkIconBlob = async () => {};
    const fetch = async url => {
        calls.push(String(url));
        return new Response('png', {headers:{'Content-Type':'image/png'}});
    };
    await withGlobals({ navigator:{onLine:true}, location:{origin:'https://pabu.test'}, fetch }, async () => {
        for (const b of [{url:'http://router.lan/'},{url:'http://192.168.0.1/a'},{url:'https://example.test:9443/'},
            {url:'https://example.test',iconUrl:'https://icons.test/x?secret=1'}]) {
            assert.match(await app.refreshBookmarkIcon(b, {}, true), /仅支持/);
        }
        assert.equal((await app.refreshBookmarkIcon({url:'https://example.test/private?q=x'}, {}, true,true)).success,'已获取图标');
        assert.deepEqual(calls,['https://pabu.test/api/icon?url=https%3A%2F%2Fexample.test&refresh=1']);
    });
});

function reviewIcons() {
    const app = Object.create(iconModule());
    Object.assign(app, {bookmarkIconMemory:new Map(),bookmarkIconMemoryBytes:0,bookmarkIconCacheEpoch:0,
        bookmarkIconTasks:new Map(),bookmarkIconQueue:[],bookmarkIconActive:0,
        validateBookmarkIconBlob:async()=>{}, loadBookmarkImage:async src=>src,
        bookmarkIconCacheKey:async (_, part)=>new Request('https://home.test/'+part)});
    return app;
}

function storageLocks() {
    let tail=Promise.resolve();
    return {request(name,options,run){
        if(name!=='pabu-icon-storage-v1')return run();
        const next=tail.then(run);
        tail=next.catch(()=>{});
        return next;
    }};
}

function reviewStorage() {
    const entries = new Map(), cache = {
        keys:async()=>[...entries.keys()].map(k=>new Request(k)),
        match:async key=>entries.get(key.url)?.clone(),
        put:async (key,res)=>entries.set(key.url,res.clone()),
        delete:async key=>entries.delete(key.url)
    };
    const caches = {open:async()=>cache,delete:async()=>{entries.clear();return true;}};
    return {cache, globals:{location:{origin:'https://home.test'},window:{caches},caches,navigator:{onLine:true,locks:storageLocks()}}};
}

const reviewSite = {url:'https://demo.test/page'};
const reviewKey = 'auto:https://demo.test';
const reviewTask = app => ({key:reviewKey,mode:'auto',url:new URL(reviewSite.url),
    epoch:0,controller:app.bookmarkIconController(),images:new Set()});

test('同键自动慢响应不能覆盖先完成的手动刷新',async()=>{
    const app=reviewIcons(), started=Promise.withResolvers(), gate=Promise.withResolvers();
    const fetch=async (_,opts)=>{
        if(opts.cache==='default'){started.resolve();await gate.promise;}
        return new Response(opts.cache==='default'?'old':'new',{headers:{'Content-Type':'image/png'}});
    };
    await withGlobals({navigator:{onLine:true},window:{fetch},fetch},async()=>{
        const auto=app.loadAutomaticBookmarkIcon(reviewTask(app)).catch(e=>assert.equal(e.name,'AbortError'));
        await started.promise;
        try { assert.ok((await app.refreshBookmarkIcon(reviewSite,null,false,true)).success); }
        finally { gate.resolve();await auto; }
        assert.equal(await (await app.readBookmarkIcon(reviewKey)).blob.text(),'new');
    });
});

test('可显示的跨域地址手动重取后不可读不写负缓存，跨重开复用历史',async()=>{
    const {globals}=reviewStorage();
    let reads=0;
    globals.fetch=globals.window.fetch=async()=>{reads++;throw TypeError('CORS');};
    await withGlobals(globals,async()=>{
        const app=reviewIcons();
        const result=await app.refreshBookmarkIcon(reviewSite,null,false,true);
        assert.match(result.success,/无法比较/);
        const reopened=reviewIcons(),record=await reopened.loadAutomaticBookmarkIcon(reviewTask(reopened));
        assert.equal(record.access,'display-only');
        assert.equal(record.failure,undefined);
        assert.equal(reads,1);
    });
});

test('778 和 784 旧核心首次加载当前图标模块仍以空串表示成功',async()=>{
    for(const version of ['778','784']){
        const app=reviewIcons();
        app.loadAutomaticBookmarkIcon=async()=>({blob:new Blob([version])});
        assert.equal(await app.refreshBookmarkIcon(reviewSite,{}),'');
    }
});

for(const stage of ['quota','abort'])test('替换图标中断仍保留旧图和校验标记 '+stage,async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const app=reviewIcons(), put=cache.put, controller=new AbortController();
        await app.writeBookmarkIcon(reviewKey,{blob:new Blob(['old']),etag:'old'});
        cache.put=async(key,res)=>{
            if(stage==='quota'&&key.url.endsWith('/meta'))throw new DOMException('quota','QuotaExceededError');
            await put(key,res);
            if(stage==='abort'&&!key.url.endsWith('/meta'))controller.abort();
        };
        await app.writeBookmarkIcon(reviewKey,{blob:new Blob(['new']),etag:'new'},{signal:controller.signal});
        const record=await reviewIcons().readBookmarkIcon(reviewKey);
        assert.deepEqual([record.etag,await record.blob.text()],['old','old']);
    });
});

test('清空缓存后迟到的读取不得回填内存',async()=>{
    const {globals,cache}=reviewStorage(),gate=Promise.withResolvers(),started=Promise.withResolvers();
    await withGlobals(globals,async()=>{
        const app=reviewIcons(),match=cache.match;
        await app.writeBookmarkIcon(reviewKey,{blob:new Blob(['old'])});
        app.bookmarkIconMemory.clear();
        cache.match=async k=>{const value=await match(k);started.resolve();await gate.promise;return value;};
        const read=app.readBookmarkIcon(reviewKey);
        await started.promise;
        Object.assign(app,{pauseBookmarkIcons(){},showToast(){},renderGrid(){}});
        const clearing=app.clearBookmarkIconCache();
        gate.resolve();
        await Promise.all([read,clearing]);
        assert.equal(app.bookmarkIconMemory.size,0);
    });
});

test('手动刷新先启动时后来的自动任务复用新图，不再探测',async()=>{
    const app=reviewIcons(), gate=Promise.withResolvers(), start=Promise.withResolvers();
    let requests=0;
    const fetch=async()=>{requests++;start.resolve();await gate.promise;return new Response('new',{headers:{'Content-Type':'image/png'}});};
    await withGlobals({navigator:{onLine:true},window:{fetch},fetch},async()=>{
        const manual=app.refreshBookmarkIcon(reviewSite,null,false,true);
        await start.promise;
        const auto=app.loadAutomaticBookmarkIcon(reviewTask(app));
        gate.resolve();
        assert.ok((await manual).success);
        assert.equal(await (await auto).blob.text(),'new');
        assert.equal(requests,1);
    });
});

test('另一页面的手动结果优先于旧自动请求，清理与重开保持同一图文对',async()=>{
    const {globals,cache}=reviewStorage(),first=reviewIcons(),second=reviewIcons();
    const start=Promise.withResolvers(),gate=Promise.withResolvers();
    globals.fetch=globals.window.fetch=async(_,opts)=>{
        if(opts.cache==='default'){start.resolve();await gate.promise;}
        return new Response(opts.cache==='default'?'old':'new',{headers:{'Content-Type':'image/png'}});
    };
    await withGlobals(globals,async()=>{
        const task=reviewTask(first),auto=first.loadAutomaticBookmarkIcon(task);
        await start.promise;
        assert.ok((await second.refreshBookmarkIcon(reviewSite,null,false,true)).success);
        gate.resolve();
        await auto;
        assert.ok(task.controller.signal.aborted);
        await second.trimBookmarkIconCache(cache);
        const latest=await reviewIcons().readBookmarkIcon(reviewKey);
        assert.equal(await latest.blob.text(),'new');
        assert.equal(latest.access,'readable');
    });
});

test('写入期间清理串行执行，跨重开读取新图且淘汰旧位置',async()=>{
    const {globals,cache}=reviewStorage(),app=reviewIcons();
    await withGlobals(globals,async()=>{
        await app.writeBookmarkIcon(reviewKey,{blob:new Blob(['old']),etag:'old'});
        const put=cache.put, start=Promise.withResolvers(),gate=Promise.withResolvers();
        cache.put=async(k,r)=>{await put(k,r);if(!k.url.endsWith('/meta')){start.resolve();await gate.promise;}};
        const writing=app.writeBookmarkIcon(reviewKey,{blob:new Blob(['new']),etag:'new'});
        await start.promise;
        const trimming=app.trimBookmarkIconCache(cache);
        gate.resolve();await Promise.all([writing,trimming]);
        const latest=await reviewIcons().readBookmarkIcon(reviewKey);
        assert.deepEqual([latest.etag,await latest.blob.text()],['new','new']);
        assert.equal((await cache.keys()).length,2);
    });
});

test('公网重新发现只接受默认端口且无自定义地址，自动失败不阻止显式请求',async()=>{
    const app=reviewIcons();
    for(const address of ['http://localhost','https://router.local','https://[::1]','https://10.0.0.8','https://example.test:9443','ftp://example.test','https://user@example.test']){
        assert.equal(app.canRediscoverIcon(address),false);
    }
    assert.equal(app.canRediscoverIcon('https://example.test:443'),true);
    assert.equal(app.canRediscoverIcon('https://example.test','https://image.test/x'),false);
    app.readBookmarkIcon=async()=>({failure:'fetch',nextRetryAt:Date.now()+300000});
    app.fetchBookmarkIcon=async()=>({blob:new Blob(['ok'])});
    assert.ok((await app.refreshBookmarkIcon(reviewSite,null,true,true)).success);
});

test('实际历史核心与新版动态模块双向兼容',async()=>{
    const {execFileSync}=require('node:child_process');
    const historical=(rev,name)=>execFileSync('git',['show',rev+':public/'+name],{
        cwd:process.env.PABU_GIT_ROOT||path.join(__dirname,'..'),encoding:'utf8',maxBuffer:4*1024*1024
    });
    for(const rev of ['30d9349c650acdda8d345cb3cf13f0f404804bce','d4c347924af57936fae7a34f7b37820ce0822540']){
        for(const oldCore of [true,false]){
            const core=oldCore?historical(rev,'app.js'):read('app.js');
            const moduleSource=oldCore?read('bookmark-icons.js'):historical(rev,'bookmark-icons.js');
            const window={},ctx={window,URL,document:{readyState:'loading',addEventListener(){}},navigator:{onLine:true},AbortController,Blob,setTimeout,clearTimeout};
            vm.runInNewContext(core.replace('    let app;', '    window.App=App; let app;'),ctx);
            const app=Object.create(window.App.prototype),draft=config(),messages=[];
            const surface={getConfig:()=>draft,changed(){}};
            Object.assign(app,{surfaceOf:()=>surface,renderGrid(){},showToast:(...args)=>messages.push(args),
                showUiDialog:async()=>({values:['Example',reviewSite.url,'','cat','stay'],choices:{refreshIcon:true}}),
                ensureBookmarkIcons:async()=>{
                    vm.runInNewContext(moduleSource,ctx);
                    Object.defineProperties(app,Object.getOwnPropertyDescriptors(ctx.BookmarkIconMethods));
                    app.readBookmarkIcon=async()=>null;
                    app.loadAutomaticBookmarkIcon=async()=>({blob:new Blob(['new'])});
                }});
            await app.editHomeBookmark(0,0,surface);
            assert.deepEqual(messages,[['图标已刷新']]);
        }
    }
});

function historicalIcons(rev) {
    const source=require('node:child_process').execFileSync('git',['show',rev+':public/bookmark-icons.js'],{
        cwd:process.env.PABU_GIT_ROOT||path.join(__dirname,'..'),encoding:'utf8'});
    const mod={exports:{}};
    Function('module',source)(mod);
    return Object.setPrototypeOf(reviewIcons(),mod.exports);
}
const sample=value=>({blob:new Blob([value],{type:'image/png'}),etag:value});
const pair=async app=>{
    const r=await app.readBookmarkIcon(reviewKey);
    return [r?.etag,await r?.blob?.text()];
};
for(const rev of ['7b96366','d4c3479','63b9210','a369ec5'])test('历史模块真实交替读写 '+rev,async()=>{
    const {globals}=reviewStorage();
    await withGlobals(globals,async()=>{
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('first'));
        assert.deepEqual(await pair(historicalIcons(rev)),['first','first']);
        await historicalIcons(rev).writeBookmarkIcon(reviewKey,sample('old-writer'));
        assert.deepEqual(await pair(reviewIcons()),['old-writer','old-writer']);
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('current'));
        globals.navigator.onLine=false;
        assert.deepEqual(await pair(historicalIcons(rev)),['current','current']);
    });
});

test('旧读取器与本页均看不到未提交图片',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const app=reviewIcons(),put=cache.put;
        await app.writeBookmarkIcon(reviewKey,sample('ok'));
        cache.put=async(k,r)=>{if(k.url.endsWith('/meta'))throw Error('failed');return put(k,r);};
        await app.writeBookmarkIcon(reviewKey,sample('partial'));
        for(const reader of [historicalIcons('63b9210'),app,reviewIcons()])assert.deepEqual(await pair(reader),['ok','ok']);
    });
});

for(const mode of ['manual','clear','stale'])test('共享代次 '+mode,async()=>{
    const {globals}=reviewStorage(),a=reviewIcons(),b=reviewIcons();
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    let n=0;
    globals.fetch=globals.window.fetch=async()=>{
        const slow=++n===1&&mode!=='stale';
        if(slow){started.resolve();await gate.promise;}
        return new Response(slow||n>1&&mode==='stale'?'slow':'new',{headers:{'Content-Type':'image/png'}});
    };
    await withGlobals(globals,async()=>{
        if(mode==='stale')await a.writeBookmarkIcon(reviewKey,{...sample('old'),src:'https://demo.test/favicon.ico'});
        const refresh=x=>x.refreshBookmarkIcon(reviewSite,null,false,true);
        const first=mode==='stale'?null:mode==='manual'?refresh(a):a.loadAutomaticBookmarkIcon(reviewTask(a)).catch(e=>assert.equal(e.name,'AbortError'));
        if(first)await started.promise;
        try {
            if(mode==='clear')await Object.assign(b,{pauseBookmarkIcons(){},showToast(){},renderGrid(){}}).clearBookmarkIconCache();
            else assert.ok((await refresh(b)).success);
        } finally {gate.resolve();}
        const result=await first;
        if(mode==='stale'){
            const now=Date.now;
            try { Date.now=()=>now()+1000;await a.loadAutomaticBookmarkIcon(reviewTask(a)); }
            finally { Date.now=now; }
        }
        assert.equal((await pair(reviewIcons()))[1],mode==='clear'?undefined:'new');
        if(mode==='manual')assert.ok(!result?.success);
    });
});

test('缺少跨页锁时仅复用旧磁盘图片，不抢写',async()=>{
    const {globals}=reviewStorage();
    await withGlobals(globals,async()=>{
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('saved'));
        delete globals.navigator.locks;
        const app=reviewIcons();
        await app.writeBookmarkIcon(reviewKey,sample('unlocked'));
        assert.deepEqual(await pair(reviewIcons()),['saved','saved']);
    });
});

test('提交后取消不回写旧元数据，旧读取器只接收已提交版本',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const app=reviewIcons(),put=cache.put,controller=new AbortController();
        await app.writeBookmarkIcon(reviewKey,sample('old'));
        let during;
        cache.put=async(k,r)=>{
            if(k.url.endsWith('/next'))during=await pair(historicalIcons('63b9210'));
            await put(k,r);
            if(k.url.endsWith('/meta'))controller.abort();
        };
        await app.writeBookmarkIcon(reviewKey,sample('new'),{signal:controller.signal});
        assert.deepEqual(during,['old','old']);
        for(const reader of [historicalIcons('63b9210'),app,reviewIcons()])assert.deepEqual(await pair(reader),['new','new']);
    });
});

test('兼容发布中断保留已提交副本，恢复后旧标签仍可读',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const put=cache.put;
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('prior'));
        cache.put=async(k,r)=>{
            if(k.url.endsWith('/meta')&&(await r.clone().json()).slot==='image')throw Error('restore failed');
            await put(k,r);
        };
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('committed'));
        await reviewIcons().trimBookmarkIconCache(cache);
        for(const reader of [reviewIcons(),historicalIcons('7b96366')])
            assert.deepEqual(await pair(reader),['committed','committed']);
        cache.put=put;
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('restored'));
        assert.deepEqual(await pair(historicalIcons('d4c3479')),['restored','restored']);
    });
});

test('旧版入口复制失败时重开从 next 恢复，不依赖再次联网',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const put=cache.put;
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('last'));
        cache.put=async(k,r)=>{
            if(k.url.endsWith('/image'))throw Error('publish interrupted');
            await put(k,r);
        };
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('new'));
        assert.equal(await (await cache.match(new Request('https://home.test/image'))).text(),'last');
        cache.put=put;
        globals.navigator.onLine=false;
        assert.deepEqual(await pair(reviewIcons()),['new','new']);
        assert.deepEqual(await pair(historicalIcons('7b96366')),['new','new']);
    });
});

function queueFixture(globals) {
    const img={isConnected:true,style:{},dataset:{iconState:'idle',iconMode:'auto',bookmarkUrl:reviewSite.url},
        getBoundingClientRect:()=>({top:0,bottom:20})};
    const observed=new Set();
    class Observer {
        constructor(callback){this.callback=callback;}
        observe(el){observed.add(el);}
        unobserve(el){observed.delete(el);}
    }
    Object.assign(globals,{innerHeight:600,document:{hidden:false,addEventListener(){},
        querySelectorAll:s=>!s.includes('waiting')||img.dataset.iconState==='waiting'?[img]:[]},
        IntersectionObserver:Observer,BroadcastChannel:class {postMessage(){}}});
    Object.assign(globals.window,{addEventListener(){},IntersectionObserver:Observer,BroadcastChannel:globals.BroadcastChannel});
    return {img,observed};
}

for(const finish of ['cancel','success','expiry'])test('经典可见队列等待首次手动刷新 '+finish,async()=>{
    const {globals,cache}=reviewStorage(),{img}=queueFixture(globals);
    delete globals.window.BroadcastChannel;
    const start=Promise.withResolvers(),gate=Promise.withResolvers();
    let calls=0;
    globals.fetch=globals.window.fetch=async()=>{
        calls++;start.resolve();await gate.promise;
        return new Response('fresh',{headers:{'Content-Type':'image/png'}});
    };
    await withGlobals(globals,async()=>{
        const a=reviewIcons(),b=reviewIcons();
        b.initBookmarkIcons();b.homeSurface={};
        let runs=0;
        const run=b.runBookmarkIconTask,done=[];
        b.runBookmarkIconTask=function(task){
            if(++runs===5)this.homeSurface=null;
            done.push(run.call(this,task));
        };
        const result=a.refreshBookmarkIcon(reviewSite,null,false,true);
        await start.promise;
        try {
            b.queueBookmarkIcon(img);
            for(const promise of done)await promise;
            assert.equal(runs,1);
            assert.equal(calls,1);
            assert.equal(b.bookmarkIconRetries.size,1);
            assert.equal((await b.readBookmarkIcon(reviewKey)).failure,undefined);
            if(finish==='expiry'){
                const key=new Request('https://home.test/meta');
                const meta=await (await cache.match(key)).json();
                await cache.put(key,Response.json({...meta,pendingUntil:Date.now()-1}));
                const task=reviewTask(b);b.beginIconRequest(task);await task.reservation;
                assert.ok(!task.waitingForManual);
            }
        } finally {
            if(finish!=='success')a.cancelManualBookmarkIcons();
            gate.resolve();
            for(const timer of b.bookmarkIconRetries.values())clearTimeout(timer);
            await result;
        }
        const saved=await b.readBookmarkIcon(reviewKey);
        assert.ok(!saved?.pendingUntil);
        if(finish==='success')assert.equal(await saved.blob.text(),'fresh');
        else assert.equal(await result,null);
    });
});

test('跨页清空保持屏外观察，隐藏恢复后仍可调度',async()=>{
    const {globals}=reviewStorage(),{img,observed}=queueFixture(globals);
    await withGlobals(globals,async()=>{
        const app=reviewIcons();app.initBookmarkIcons();app.resumeBookmarkIcons();
        assert.ok(observed.has(img));
        app.iconChannel.onmessage({data:'clear'});
        assert.ok(observed.has(img));
        assert.equal(app.bookmarkIconTasks.size,0);
        globals.document.hidden=true;app.pauseBookmarkIcons();
        assert.equal(observed.size,0);
        globals.document.hidden=false;app.resumeBookmarkIcons();
        assert.ok(observed.has(img));
        app.bookmarkIconActive=4;
        app.bookmarkIconObserver.callback([{target:img,isIntersecting:true,intersectionRatio:1}]);
        assert.equal(app.bookmarkIconQueue.length,1);
        app.pauseBookmarkIcons();
    });
});

test('兼容复制中断后 778 先读只保留已配对旧图，重开可读新图',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const put=cache.put,old=historicalIcons('7b96366');
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('B'));
        cache.put=async(k,r)=>{if(k.url.endsWith('/image'))throw Error('interrupted');await put(k,r);};
        await reviewIcons().writeBookmarkIcon(reviewKey,sample('C'));
        await reviewIcons().trimBookmarkIconCache(cache);
        assert.deepEqual(await pair(old),['B','B']);
        cache.put=put;
        assert.deepEqual(await pair(reviewIcons()),['C','C']);
        assert.deepEqual(await pair(old),['B','B']);
        assert.deepEqual(await pair(historicalIcons('7b96366')),['C','C']);
    });
});

for(const rev of ['7b96366','d4c3479','63b9210','a369ec5'])test('清空后隔离旧模块迟到写入 '+rev,async()=>{
    const {globals}=reviewStorage();
    await withGlobals(globals,async()=>{
        const old=historicalIcons(rev),app=reviewIcons();
        await old.writeBookmarkIcon(reviewKey,sample('before'));
        assert.equal((await pair(app))[1],'before');
        await Object.assign(app,{pauseBookmarkIcons(){},showToast(){},renderGrid(){}}).clearBookmarkIconCache();
        await old.writeBookmarkIcon(reviewKey,sample('late'));
        assert.equal((await pair(historicalIcons(rev)))[1],'late');
        assert.equal((await pair(reviewIcons()))[1],undefined);
        await app.writeBookmarkIcon(reviewKey,sample('after'));
        assert.deepEqual(await pair(reviewIcons()),['after','after']);
    });
});

test('无广播清空后旧自动任务退出可见队列，不回填',async()=>{
    const {globals}=reviewStorage(),{img}=queueFixture(globals);
    delete globals.window.BroadcastChannel;
    const gate=Promise.withResolvers(),start=Promise.withResolvers();
    let calls=0;
    globals.fetch=globals.window.fetch=async()=>{
        calls++;start.resolve();await gate.promise;
        return new Response('late',{headers:{'Content-Type':'image/png'}});
    };
    await withGlobals(globals,async()=>{
        const app=reviewIcons(),other=reviewIcons();
        app.initBookmarkIcons();app.homeSurface={};
        const done=[],run=app.runBookmarkIconTask;
        app.runBookmarkIconTask=task=>done.push(run.call(app,task));
        app.queueBookmarkIcon(img);
        await start.promise;
        await Object.assign(other,{showToast(){},renderGrid(){}}).clearBookmarkIconCache();
        gate.resolve();
        for(const p of done)await p;
        assert.equal(done.length,1);
        assert.equal(calls,1);
        assert.equal(await reviewIcons().readBookmarkIcon(reviewKey),null);
    });
});

test('手动超时释放等待并保留旧图和退避',async()=>{
    const {globals}=reviewStorage();
    await withGlobals(globals,async()=>{
        const app=reviewIcons();
        await app.writeBookmarkIcon(reviewKey,sample('old'));
        const run=app.withBookmarkIconTimeout;
        app.withBookmarkIconTimeout=function(task,fn){
            task.deadline=Date.now()+15;
            return run.call(this,task,fn);
        };
        app.loadBookmarkImage=()=>new Promise(()=>{});
        assert.match(await app.refreshBookmarkIcon(reviewSite),/保留/);
        const saved=await reviewIcons().readBookmarkIcon(reviewKey);
        assert.equal(await saved.blob.text(),'old');
        assert.ok(!saved.pendingUntil && saved.nextRetryAt>Date.now());
    });
});

test('历史固定入口复制后索引持续故障，778 不读到旧校验标记',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const app=reviewIcons(),put=cache.put;
        await app.writeBookmarkIcon(reviewKey,sample('B'));
        let copied=false;
        cache.put=async(k,r)=>{
            if(copied&&k.url.endsWith('/meta'))throw Error('interrupted');
            await put(k,r);
            if(k.url.endsWith('/image'))copied=true;
        };
        await app.writeBookmarkIcon(reviewKey,sample('C'));
        assert.deepEqual(await pair(historicalIcons('7b96366')),[undefined,'C']);
        cache.put=put;
        assert.deepEqual(await pair(reviewIcons()),['C','C']);
        assert.deepEqual(await pair(historicalIcons('7b96366')),['C','C']);
    });
});

test('暂存与旧图按双份字节计入淘汰，保留最新记录',async()=>{
    const {globals,cache}=reviewStorage();
    await withGlobals(globals,async()=>{
        const key=name=>new Request('https://home.test/'+name);
        await cache.put(key('old/meta'),Response.json({lastUsedAt:1,byteSize:16*1024*1024}));
        await cache.put(key('new/meta'),Response.json({committed:{slot:'next',lastUsedAt:2,byteSize:16*1024*1024}}));
        await cache.put(key('new/image'),new Response('B'));
        await cache.put(key('new/next'),new Response('C'));
        await reviewIcons().trimBookmarkIconCache(cache);
        assert.equal(await cache.match(key('old/meta')),undefined);
        for(const part of ['image','next','meta'])assert.ok(await cache.match(key('new/'+part)));
    });
});

for(const cancel of [false,true])for(const state of ['loaded','loading','failed']){
    test('仅地址图标完整队列等待后同址收尾 '+state+' cancel='+cancel,async()=>{
        const {globals}=reviewStorage(),{img}=queueFixture(globals);
        const gate=Promise.withResolvers(),start=Promise.withResolvers();
        const src='https://demo.test/favicon.ico',schedule=setTimeout;
        let retry,probes=0,assignments=0;
        globals.setTimeout=(fn,ms,...rest)=>{
            if(fn.constructor.name==='AsyncFunction'&&ms>=1000&&ms<=3000){
                retry=fn;
                return {unref(){}};
            }
            return schedule(fn,ms,...rest);
        };
        globals.window.fetch=globals.fetch=async()=>{start.resolve();await gate.promise;throw new TypeError('CORS');};
        await withGlobals(globals,async()=>{
            const a=reviewIcons(),b=reviewIcons();
            b.initBookmarkIcons();b.homeSurface={};
            await a.writeBookmarkIcon(reviewKey,{src,access:'display-only',strategyVersion:3,nextCheckAt:Date.now()+86400000},{image:false});
            const run=b.runBookmarkIconTask,done=[];
            b.runBookmarkIconTask=task=>{done.push(run.call(b,task));};
            b.loadBookmarkImage=async url=>{probes++;return url;};
            let current='';
            Object.defineProperty(img,'src',{get:()=>current,set:value=>{current=value;assignments++;}});
            const enter=async()=>{
                b.bookmarkIconObserver.callback([{target:img,isIntersecting:true,intersectionRatio:1}]);
                await Promise.all(done);
            };
            const manual=a.refreshBookmarkIcon(reviewSite,null,false,true);
            await start.promise;
            try {
                await enter();
                assert.equal(img.src,src);
                assert.equal(b.bookmarkIconRetries.size,1);
                img.complete=state!=='loading';
                img.naturalWidth=state==='loaded'?32:0;
                if(state==='loaded')img.onload();
                if(state==='failed')img.onerror();
                assert.equal(img.dataset.iconState,state);
                if(cancel)a.cancelManualBookmarkIcons();
            } finally {gate.resolve();}
            const result=await manual;
            if(cancel)assert.equal(result,null);
            else assert.match(result.success,/无法比较/);
            await retry();
            await enter();
            const settled=img.dataset.iconState,atEnd=probes;
            if(state==='loaded')assert.equal(atEnd,0,'已解码同址无需重新探测');
            for(let i=0;i<3;i++)await enter();
            assert.deepEqual([settled,img.dataset.iconState,probes-atEnd,assignments,b.bookmarkIconTasks.size,
                b.bookmarkIconRetries.size,b.bookmarkIconActive],[state,state,0,1,0,0,0]);
            if(state==='loading'){
                img.naturalWidth=32;img.complete=true;img.onload();
                assert.equal(img.dataset.iconState,'loaded');
            }
        });
    });
}

test('懒复查按验证时间迁移旧记录，稳定分散且不绕过限流', () => {
    const app = Object.create(iconModule());
    const now = Date.now(), day = 86400000, key = 'auto:https://demo.test';
    const old = {blob:new Blob(['old']), validatedAt:new Date(now-9*day).toISOString(), nextCheckAt:now+20*day};
    const due = app.iconCheckTime(key, old);
    assert.ok(due >= now-2*day && due <= now-1.5*day);
    assert.equal(app.iconCheckTime(key, old), due);
    assert.equal(app.iconCheckTime(key, {...old, validatedAt:undefined}), 0);
    assert.equal(app.iconCheckTime(key, {...old, failure:'rate-limit', nextRetryAt:now+day}), now+day);
});

test('懒复查同源声明换址立即替换旧图，不请求代理或书签路径', async () => {
    const app = Object.create(iconModule()), origin='https://demo.test', requests=[];
    const old = {blob:new Blob(['old']), src:origin+'/favicon.svg', validatedAt:new Date().toISOString(), nextCheckAt:Date.now()+86400000};
    app.readBookmarkIcon=async()=>old;
    app.loadBookmarkImage=async url=>{requests.push(url);return url;};
    app.saveDirectIcon=async (_,src)=>({src});
    const task={key:'auto:'+origin,url:new URL(origin+'/private?q=x'),mode:'auto',controller:new AbortController()};
    await withGlobals({location:{origin},navigator:{onLine:true},document:{querySelector:()=>({href:origin+'/new.svg'})}},async()=>{
        assert.equal((await app.loadAutomaticBookmarkIcon(task)).src,origin+'/new.svg');
        assert.deepEqual(requests,[origin+'/new.svg']);
    });
});

test('懒复查失败仅记录退避，不唤醒可见图标定时器', async () => {
    const app=Object.create(iconModule());
    app.readBookmarkIcon=async()=>null;
    app.retryVisibleIcons=()=>assert.fail('unexpected retry timer');
    let saved;
    app.writeBookmarkIcon=async(_, value)=>{saved=value;};
    await app.markBookmarkIconFailure({key:'auto:https://demo.test'});
    assert.ok(saved.nextRetryAt>Date.now());
});

test('懒复查贴边不请求，快速离开取消等待，持续可见才更新且最多两路', async () => {
    const {globals}=reviewStorage(), {img}=queueFixture(globals);
    delete globals.window.caches;
    const events=[], gate=Promise.withResolvers(), later=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    await withGlobals(globals,async()=>{
        const app=reviewIcons();
        app.initBookmarkIcons();
        app.readBookmarkIcon=async()=>({blob:new Blob(['old']),nextCheckAt:1});
        app.showBookmarkIconRecord=async task=>{for(const i of task.images)i.dataset.iconState='loaded';};
        app.loadAutomaticBookmarkIcon=async task=>{events.push(task.key);await gate.promise;return {blob:new Blob(['new'])};};
        const see=(target,ratio)=>app.bookmarkIconObserver.callback([{target,isIntersecting:ratio>=0,intersectionRatio:Math.max(0,ratio)}]);
        see(img,0);
        assert.equal(app.bookmarkIconTasks.size,0);
        see(img,1);
        await new Promise(setImmediate);
        assert.equal(img.dataset.iconState,'loaded');
        assert.equal(app.bookmarkIconActive,0);
        see(img,-1);
        assert.equal(app.bookmarkIconTasks.size,0);
        const images=[1,2,3].map(i=>({...img,dataset:{...img.dataset,bookmarkUrl:'https://example'+i+'.test/'}}));
        for(const item of images)see(item,1);
        await new Promise(setImmediate);
        assert.deepEqual(events,[]);
        await later(260);
        assert.equal(events.length,2);
        assert.equal(app.bookmarkIconActiveUpdates,2);
        gate.resolve();
        await new Promise(setImmediate);
        assert.equal(events.length,3);
        assert.ok(!events.includes(reviewKey));
        assert.equal(app.bookmarkIconActiveUpdates,0);
        assert.equal(app.bookmarkIconTasks.size,0);
    });
});

test('懒复查未改变的失败声明不反复触发提前复查',async()=>{
    const app=reviewIcons(), task=reviewTask(app);
    await withGlobals({location:{origin:task.url.origin},document:{querySelector:()=>({href:task.url.origin+'/missing.svg'})}},async()=>{
        const record={...app.verifiedIcon(task),src:task.url.origin+'/favicon.ico'};
        assert.ok(app.iconPolicy(task,record).nextCheckAt>Date.now());
    });
});

test('懒复查传入旧校验标记，304 沿用实际验证时间和同一图片', async()=>{
    const app=reviewIcons(), task=reviewTask(app);
    const previous={blob:new Blob(['old']),etag:'"old"',nextCheckAt:1};
    const checked=new Date(Date.now()-6*86400000).toISOString();
    app.readBookmarkIcon=async()=>previous;
    app.writeBookmarkIcon=async(_,r,options)=>assert.equal(options.image,false);
    await withGlobals({location:{origin:'https://home.test'},navigator:{onLine:true},fetch:async(url,opts)=>{
        assert.equal(url.searchParams.get('revalidate'),'1');
        assert.equal(url.searchParams.get('url'),task.url.origin);
        assert.equal(opts.headers['If-None-Match'],previous.etag);
        return new Response(null,{status:304,headers:{'X-Pabu-Icon-Validated-At':checked}});
    }},async()=>{
        const record=await app.fetchBookmarkIcon(task);
        assert.equal(record.blob,previous.blob);
        assert.equal(record.validatedAt,checked);
        assert.ok(record.nextCheckAt<Date.now()+2*86400000);
    });
});

test('直连地址超时或页面仍在显示时不把域名传给代理',async()=>{
    for(const visible of [true,false]){
        const app=reviewIcons(),task=reviewTask(app),src=task.url.origin+'/old.ico';
        app.readBookmarkIcon=async()=>({src,nextCheckAt:1});
        if(visible) task.images.add({src,naturalWidth:16,complete:true});
        app.loadBookmarkImage=async()=>{throw new DOMException('failed',visible?'ImageLoadError':'TimeoutError');};
        app.fetchBookmarkIcon=()=>assert.fail('unexpected proxy');
        await withGlobals({navigator:{onLine:true}},()=>assert.rejects(app.loadAutomaticBookmarkIcon(task),/暂时无法验证/));
    }
});

test('懒复查滚回时重新调度仍在加载的旧图，保留图片事件',async()=>{
    const {globals}=reviewStorage(),{img}=queueFixture(globals);
    await withGlobals(globals,async()=>{
        const app=reviewIcons();app.initBookmarkIcons();
        app.bookmarkIconActive=4;
        const see=visible=>app.bookmarkIconObserver.callback([{target:img,isIntersecting:visible,intersectionRatio:Number(visible)}]);
        see(true);
        const handler=()=>{};
        img.onload=handler;img.dataset.iconState='loading';
        see(false);see(true);
        assert.equal(app.bookmarkIconQueue.length,1);
        assert.equal(img.onload,handler);
        app.pauseBookmarkIcons();
    });
});

test('公网直连复查只读取根路径和无凭据同源声明，旧地址仍有效也更新',async()=>{
    const app=reviewIcons(),task=reviewTask(app),calls=[];
    const origin=task.url.origin;
    app.readBookmarkIcon=async()=>({src:origin+'/old.ico',blob:new Blob(['old']),nextCheckAt:1});
    app.writeBookmarkIcon=async()=>{};
    app.loadBookmarkImage=()=>assert.fail('不应盲载声明');
    const fetch=async(url,options)=>{
        calls.push(String(url));
        assert.equal(options.credentials,'omit');
        assert.equal(options.redirect,'error');
        assert.equal(options.referrerPolicy,'no-referrer');
        if(url===origin+'/'){
            const response=new Response('<head></head>',{headers:{'Content-Type':'text/html'}});
            Object.defineProperty(response,'url',{value:url});
            return response;
        }
        return new Response('new',{headers:{'Content-Type':'image/png'}});
    };
    const links=['https://other.test/deny','/new.png'].map(href=>({getAttribute:key=>key==='rel'?'icon':href}));
    await withGlobals({fetch,window:{fetch},DOMParser:class{},navigator:{onLine:true},
        document:{createElement:()=>({content:{querySelectorAll:()=>links}})}},async()=>{
        const result=await app.loadAutomaticBookmarkIcon(task);
        assert.equal(await result.blob.text(),'new');
        assert.deepEqual(calls,[origin+'/',origin+'/new.png']);
        const aged={...result,validatedAt:new Date(Date.now()-9*86400000).toISOString()};
        app.readBookmarkIcon=async()=>aged;
        await app.loadAutomaticBookmarkIcon(reviewTask(app));
        app.discoverLocalBookmarkIcons=async()=>[];
        await app.loadAutomaticBookmarkIcon(reviewTask(app));
        assert.deepEqual(calls,[origin+'/',origin+'/new.png',origin+'/',origin+'/new.png',origin+'/new.png']);
    });
});

test('懒刷新调度不覆盖新版首页的手动刷新标记', async () => {
    const {globals} = reviewStorage();
    queueFixture(globals);
    await withGlobals(globals, async () => {
        const app = reviewIcons(), bookmark = {};
        app.iconUpdates = new WeakMap([[bookmark, 1]]);
        app.initBookmarkIcons();
        assert.equal(app.iconUpdates.get(bookmark), 1);
    });
});

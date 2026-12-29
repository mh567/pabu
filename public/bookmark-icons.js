((root) => {
    'use strict';

    const BOOKMARK_ICON_CACHE = 'pabu-bookmark-icons-v1';
    const epochKey = () => new Request(new URL('/__pabu_bookmark_icon_cache__/epoch', location.origin));
    const token = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
    const BOOKMARK_ICON_STRATEGY = 2;
    const BOOKMARK_ICON_MAX_ACTIVE = 4;
    const BOOKMARK_ICON_MAX_QUEUE = 500;
    const BOOKMARK_ICON_MAX_ENTRIES = 500;
    const BOOKMARK_ICON_MAX_BYTES = 32 * 1024 * 1024;
    class BookmarkIcons {
        initBookmarkIcons() {
            this.bookmarkIconMemory = new Map();
            this.bookmarkIconMemoryBytes = 0;
            this.bookmarkIconTasks = new Map();
            this.bookmarkIconImageTasks = new WeakMap();
            this.bookmarkIconQueue = [];
            this.bookmarkIconObjectUrls = new WeakMap();
            this.bookmarkIconSequence = 0;
            this.bookmarkIconCacheEpoch = 0;
            this.bookmarkIconActive = 0;
            this.bookmarkIconRetries = new Map();
            this.bookmarkIconObserver = 'IntersectionObserver' in window
                ? new IntersectionObserver(entries => entries.forEach(entry => {
                    const img = entry.target.matches?.('.bookmark')
                        ? entry.target.querySelector('.bookmark-icon[data-icon-mode]')
                        : entry.target;
                    if (entry.isIntersecting && img) this.queueBookmarkIcon(img, entry.intersectionRatio);
                }), { rootMargin: '0px' })
                : null;
            window.addEventListener('online', () => this.resumeBookmarkIcons());
            window.addEventListener('offline', () => this.pauseBookmarkIcons());
            document.addEventListener('visibilitychange', () => document.hidden ? this.pauseBookmarkIcons() : this.resumeBookmarkIcons());
            // 通知只用于提前放弃内存副本。提交资格始终在存储锁内判断。
            if (window.BroadcastChannel) {
                this.iconChannel = new BroadcastChannel(BOOKMARK_ICON_CACHE);
                this.iconChannel.onmessage = ({data}) => {
                    this.bookmarkIconMemory.clear();
                    this.bookmarkIconMemoryBytes = 0;
                    if (data === 'clear') {
                        this.bookmarkIconCacheEpoch++;
                        this.pauseBookmarkIcons();
                        for (const timer of this.bookmarkIconRetries.values()) clearTimeout(timer);
                        this.bookmarkIconRetries.clear();
                    }
                };
            }
            if ('caches' in window && navigator.locks?.request) caches.open(BOOKMARK_ICON_CACHE).then(cache => this.trimBookmarkIconCache(cache)).catch(() => {});
        }

        bookmarkIconObserverTarget(img) {
            return img.closest?.('.bookmark') || img;
        }

        bookmarkIconHash(value) {
            if (!globalThis.window?.crypto?.subtle) return null;
            const bytes = new TextEncoder().encode(value);
            return window.crypto.subtle.digest('SHA-256', bytes).then(digest => [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join(''));
        }

        async bookmarkIconCacheKey(key, part) {
            const hash = await this.bookmarkIconHash(key);
            return hash && new Request(new URL(`/__pabu_bookmark_icon_cache__/${hash}/${part}`, location.origin));
        }

        bookmarkIconController() {
            if (typeof AbortController === 'function') {
                const controller = new AbortController();
                controller.fetchSignal = controller.signal;
                return controller;
            }
            let aborted = false;
            const listeners = new Set();
            return {
                fetchSignal: undefined,
                signal: {
                    get aborted() { return aborted; },
                    addEventListener: (name, listener) => { if (name === 'abort') listeners.add(listener); },
                    removeEventListener: (name, listener) => { if (name === 'abort') listeners.delete(listener); }
                },
                abort() { aborted = true; listeners.forEach(listener => listener()); listeners.clear(); }
            };
        }

        withBookmarkIconTimeout(task, run) {
            const remaining = Math.max(0, task.deadline - Date.now());
            if (!remaining || task.controller.signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
            let timer;
            let abort;
            const stopped = new Promise((resolve, reject) => {
                abort = () => reject(new DOMException('Aborted', 'AbortError'));
                task.controller.signal.addEventListener('abort', abort, { once: true });
            });
            const timeout = new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    task.expired = true;
                    task.controller.abort();
                    reject(new Error('图标请求超时'));
                }, remaining);
            });
            return Promise.race([Promise.resolve().then(run), stopped, timeout]).finally(() => {
                clearTimeout(timer);
                task.controller.signal.removeEventListener('abort', abort);
            });
        }

        // 网络请求不占用存储锁。图片、索引、访问时间和清理共用同一临界区。
        iconStorage(run) {
            if (globalThis.window?.caches && navigator.locks?.request)
                return navigator.locks.request('pabu-icon-storage-v1', {}, run);
            const pending = this.iconStorageTail || Promise.resolve();
            const next = pending.then(run);
            this.iconStorageTail = next.catch(() => {});
            return next;
        }

        // 同一缓存生命周期共用随机代号，删除缓存也删除代号。任务进入队列时登记，
        // 不跨网络持锁。手动请求在发包前替换键代次，较早任务不得再提交。
        reserveIcon(task) {
            if (!globalThis.window?.caches || !navigator.locks?.request) return;
            return this.iconStorage(async () => {
                const key = await this.bookmarkIconCacheKey(task.key, 'meta');
                if (!key || !this.currentIconRequest(task)) return;
                const cache = await caches.open(BOOKMARK_ICON_CACHE);
                const stamp = epochKey();
                const existing = await cache.match(stamp);
                task.storageEpoch = existing ? await existing.text() : token();
                if (!existing) await cache.put(stamp, new Response(task.storageEpoch));
                const response = await cache.match(key);
                const meta = response ? await response.json() : {};
                task.revision = meta.revision;
                if (task.manual) {
                    if (meta.failure === 'rate-limit' && meta.nextRetryAt > Date.now()) return;
                    task.revision = token();
                    // 超时仅用于崩溃后允许再次探测，不决定两个请求的新旧。
                    await cache.put(key, Response.json({...meta, revision:task.revision,
                        pendingUntil:task.deadline, lastUsedAt:Date.now()}));
                } else if (meta.pendingUntil > Date.now()) task.waitingForManual = true;
            }).catch(() => { task.storageFailed = true; });
        }

        beginIconRequest(task, manual = false) {
            this.iconGenerations ??= new Map();
            if (manual) {
                this.iconGenerations.set(task.key, Symbol());
                const older = this.bookmarkIconTasks?.get(task.key);
                if (older) older.controller.abort();
            }
            task.generation = this.iconGenerations.get(task.key);
            task.manual = manual;
            task.startedAt = Date.now();
            task.epoch ??= this.bookmarkIconCacheEpoch;
            task.reservation = this.reserveIcon(task);
        }

        currentIconRequest(task) {
            return !task || (!task.superseded && task.epoch === this.bookmarkIconCacheEpoch &&
                task.generation === this.iconGenerations?.get(task.key));
        }

        // 调用者持有存储锁。先复制已提交图片，再切换索引，任何一步中断都可重放。
        async publishIcon(cache, metaKey, meta, response) {
            const stable = new Request(metaKey.url.replace(/meta$/, 'image'));
            const staged = new Request(metaKey.url.replace(/meta$/, 'next'));
            await cache.put(stable, response);
            await cache.put(metaKey, Response.json({...meta, slot:'image'}));
            await cache.delete(staged).catch(() => {});
        }

        async readBookmarkIcon(key, disk = false) {
            const epoch = this.bookmarkIconCacheEpoch;
            const memory = this.bookmarkIconMemory?.get(key);
            const touch = Date.now() - (memory?.lastUsedAt || 0) > 3600000;
            if (memory && !disk && !globalThis.window?.caches) {
                if (touch) memory.lastUsedAt = Date.now();
                this.rememberBookmarkIcon(key, memory);
                return memory;
            }
            return this.iconStorage(async () => {
                if (epoch !== this.bookmarkIconCacheEpoch) return null;
                const fallback = () => epoch === this.bookmarkIconCacheEpoch ? this.bookmarkIconMemory?.get(key) || null : null;
                try {
                    if (!globalThis.window?.caches) return fallback();
                    const metaKey = await this.bookmarkIconCacheKey(key, 'meta');
                    if (!metaKey) return fallback();
                    const cache = await caches.open(BOOKMARK_ICON_CACHE);
                    const meta = await cache.match(metaKey);
                    const details = meta ? await meta.json() : {};
                    // 已提交代次一致时复用内存 Blob，旧版无代次的记录仍从磁盘读取。
                    if (!disk && !touch && details.slot !== 'next' && details.revision && details.revision === memory?.revision &&
                        details.pendingUntil === memory.pendingUntil && epoch === this.bookmarkIconCacheEpoch) {
                        this.rememberBookmarkIcon(key, memory);
                        return memory;
                    }
                    const image = await cache.match(await this.bookmarkIconCacheKey(key, details.slot === 'next' ? 'next' : 'image'));
                    if (!image && !meta) return null;
                    if (image && details.slot === 'next' && navigator.locks?.request && epoch === this.bookmarkIconCacheEpoch) {
                        try {
                            await this.publishIcon(cache, metaKey, details, image.clone());
                            details.slot = 'image';
                        } catch { /* 配额未恢复时仍可直接读取已提交的 next。 */ }
                    }
                    const blob = image && await image.blob();
                    if (epoch !== this.bookmarkIconCacheEpoch) return null;
                    const now = Date.now();
                    if (navigator.locks?.request && now - (details.lastUsedAt || 0) > 3600000) {
                        details.lastUsedAt = now;
                        await cache.put(metaKey, Response.json(details)).catch(() => {});
                    }
                    if (epoch !== this.bookmarkIconCacheEpoch) return null;
                    const record = blob ? { ...details, blob, type: blob.type || details.type } : details;
                    this.rememberBookmarkIcon(key, record);
                    return record;
                } catch { return fallback(); }
            });
        }

        rememberBookmarkIcon(key, record) {
            if (!Number.isFinite(this.bookmarkIconMemoryBytes)) this.bookmarkIconMemoryBytes = 0;
            const previous = this.bookmarkIconMemory.get(key);
            if (previous) this.bookmarkIconMemoryBytes -= previous.blob?.size || 0;
            this.bookmarkIconMemory.delete(key);
            this.bookmarkIconMemory.set(key, record);
            this.bookmarkIconMemoryBytes += record.blob?.size || 0;
            while (this.bookmarkIconMemory.size > BOOKMARK_ICON_MAX_ENTRIES || this.bookmarkIconMemoryBytes > BOOKMARK_ICON_MAX_BYTES) {
                const oldest = this.bookmarkIconMemory.keys().next().value;
                this.bookmarkIconMemoryBytes -= this.bookmarkIconMemory.get(oldest)?.blob?.size || 0;
                this.bookmarkIconMemory.delete(oldest);
            }
        }

        trimBookmarkIconCache(cache) {
            return this.iconStorage(() => this.trimIconStorage(cache));
        }

        async trimIconStorage(cache) {
            const keys = await cache.keys();
            const records = [];
            const live = new Set();
            for (const metaKey of keys.filter(key => key.url.endsWith('/meta'))) {
                const response = await cache.match(metaKey);
                if (!response) continue;
                let details;
                try { details = await response.json(); }
                catch {
                    // 元数据损坏时保留可恢复的副本。
                    for (const slot of ['image', 'next']) live.add(metaKey.url.replace(/meta$/, slot));
                    continue;
                }
                const imageKey = new Request(metaKey.url.replace(/meta$/, details.slot === 'next' ? 'next' : 'image'));
                const lastUsedAt = Number(details.lastUsedAt) || 0;
                const image = await cache.match(imageKey);
                if (details.slot === 'next') live.add(metaKey.url.replace(/meta$/, 'image'));
                if (!image && !details.src && details.failure && Date.now() - lastUsedAt > 7 * 86400000) {
                    await cache.delete(metaKey);
                    continue;
                }
                live.add(imageKey.url);
                const imageSize = Number(details.byteSize) || (image ? (await image.blob()).size : 0);
                records.push({ metaKey, imageKey, imageSize, lastUsedAt });
            }
            for (const key of keys) {
                if (/\/(image|next)$/.test(key.url) && !live.has(key.url)) await cache.delete(key);
            }
            records.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
            let bytes = records.reduce((sum, record) => sum + record.imageSize, 0);
            while (records.length > BOOKMARK_ICON_MAX_ENTRIES || bytes > BOOKMARK_ICON_MAX_BYTES) {
                const oldest = records.shift();
                bytes -= oldest.imageSize;
                await cache.delete(oldest.metaKey);
                await cache.delete(oldest.imageKey);
                if (oldest.imageKey.url.endsWith('/next')) {
                    await cache.delete(new Request(oldest.metaKey.url.replace(/meta$/, 'image')));
                }
            }
        }

        async writeBookmarkIcon(key, value, { image = true, epoch = this.bookmarkIconCacheEpoch, signal, task } = {}) {
            const current = () => epoch === this.bookmarkIconCacheEpoch && !signal?.aborted && this.currentIconRequest(task);
            if (!current()) return;
            return this.iconStorage(async () => {
                if (!current()) return;
                const previous = this.bookmarkIconMemory.get(key);
                const record = { ...value, lastUsedAt: Date.now() };
                if (!record.blob && previous?.blob) Object.assign(record, { blob: previous.blob, type: previous.type });
                const remember = () => { if (current()) this.rememberBookmarkIcon(key, record); };
                if (!globalThis.window?.caches) return remember();
                // 无 Web Locks 时只读持久缓存，不把租期锁当作原子互斥。
                if (!navigator.locks?.request || task?.storageFailed) {
                    if (task) task.storageFailed = true;
                    return;
                }
                let cache;
                const store = async () => {
                    const metaKey = await this.bookmarkIconCacheKey(key, 'meta');
                    if (!metaKey) {
                        if (task) task.storageFailed = true;
                        return remember();
                    }
                    if (task?.storageEpoch && caches.has && !await caches.has(BOOKMARK_ICON_CACHE)) {
                        task.superseded = true;
                        task.controller.abort();
                        return;
                    }
                    cache = await caches.open(BOOKMARK_ICON_CACHE);
                    const existing = await cache.match?.(metaKey);
                    const before = existing ? await existing.json() : {};
                    if (task?.storageEpoch && (task.storageEpoch !== await (await cache.match(epochKey()))?.text() ||
                        task.revision !== before.revision || task.waitingForManual)) {
                        task.superseded = true;
                        task.controller.abort();
                        return;
                    }
                    if (!current()) return;
                    const stable = await this.bookmarkIconCacheKey(key, 'image');
                    const staged = await this.bookmarkIconCacheKey(key, 'next');
                    // 796 可能留下已提交的 next。先将其发布到历史读取器的固定入口，
                    // 成功切回 image 后才允许复用 next。发布中断可从 meta.slot 继续。
                    if (before.slot === 'next') {
                        const prior = await cache.match(staged);
                        if (prior) await this.publishIcon(cache, metaKey, before, prior);
                    }
                    if (!current()) return;
                    const replace = image && value.blob;
                    if (replace) {
                        await cache.put(staged, new Response(value.blob, {headers:{
                            'Content-Type': value.type || value.blob.type || 'image/png'}}));
                    } else {
                        const old = await cache.match?.(stable);
                        if (old) {
                            record.blob = await old.blob();
                            record.type = record.blob.type;
                        }
                    }
                    if (!current()) {
                        if (replace) await cache.delete(staged).catch(() => {});
                        return;
                    }
                    record.revision = token();
                    delete record.pendingUntil;
                    record.slot = replace ? 'next' : 'image';
                    const {blob,...meta} = record;
                    meta.byteSize = blob?.size || 0;
                    // 原子提交点。此后即使调用者取消，也不能倒写旧元数据。
                    await cache.put(metaKey, Response.json(meta));
                    if (task) task.revision = record.revision;
                    if (replace) {
                        try {
                            await this.publishIcon(cache, metaKey, meta, new Response(blob,{headers:{'Content-Type':record.type || blob.type || 'image/png'}}));
                            record.slot = 'image';
                        } catch { if (task) task.compatPending = true; }
                    }
                    remember();
                    if (task?.manual) this.iconChannel?.postMessage('changed');
                    if (!this.bookmarkIconTrimTimer) {
                        this.bookmarkIconTrimTimer = setTimeout(() => {
                            this.bookmarkIconTrimTimer = null;
                            if (epoch === this.bookmarkIconCacheEpoch) this.trimBookmarkIconCache(cache).catch(() => {});
                        }, 500);
                    }
                };
                try { await store(); }
                catch (error) {
                    if (error.name === 'QuotaExceededError' && cache && current()) {
                        try { await this.trimIconStorage(cache); await store(); return; } catch {}
                    }
                    if (task) task.storageFailed = true;
                }
            });
        }

        async markBookmarkIconFailure(task, error) {
            if (!this.currentIconRequest(task)) return;
            const previous = await this.readBookmarkIcon(task.key);
            const previousFailures = previous?.strategyVersion === BOOKMARK_ICON_STRATEGY ? previous.failureCount || 0 : 0;
            const failureCount = error?.throttled ? previousFailures : previousFailures + 1;
            const delays = [300000, 1800000, 7200000, 86400000];
            const delay = error?.retryAfterMs ?? Math.round(delays[Math.min(failureCount - 1, delays.length - 1)] * (0.9 + Math.random() * 0.2));
            const nextRetryAt = Date.now() + delay;
            this.retryVisibleIcons(task, nextRetryAt);
            await this.writeBookmarkIcon(task.key, { ...(previous || {}), nextCheckAt: nextRetryAt, nextRetryAt, failureCount, failure: error?.throttled ? 'rate-limit' : 'fetch', strategyVersion: BOOKMARK_ICON_STRATEGY }, { image: false, task, epoch: task.epoch });
        }

        retryVisibleIcons(task, at) {
            if (!this.bookmarkIconRetries || !task.images?.size || task.epoch !== this.bookmarkIconCacheEpoch) return;
            clearTimeout(this.bookmarkIconRetries.get(task.key));
            const timer = setTimeout(() => {
                this.bookmarkIconRetries.delete(task.key);
                if (task.epoch !== this.bookmarkIconCacheEpoch) return;
                for (const img of task.images) {
                    if (!img.isConnected || this.bookmarkIconImageTasks.get(img) !== task) continue;
                    img.dataset.iconState = 'waiting';
                    if (!document.hidden && navigator.onLine) {
                        const target = this.bookmarkIconObserverTarget(img);
                        if (this.bookmarkIconObserver) {
                            this.bookmarkIconObserver.unobserve(target);
                            this.bookmarkIconObserver.observe(target);
                        } else this.queueBookmarkIcon(img, 0);
                    }
                }
            }, Math.max(1000, at - Date.now()));
            timer.unref?.();
            this.bookmarkIconRetries.set(task.key, timer);
        }

        async withBookmarkIconLock(hash, signal, run) {
            if (!hash) return run();
            if (navigator.locks?.request && signal && typeof signal.throwIfAborted === 'function') return navigator.locks.request(`pabu-icon-${hash}`, { signal }, run);
            const name = `pabu-icon-lock-${hash}`;
            const owner = `${Date.now()}-${Math.random()}`;
            try {
                while (!signal.aborted) {
                    const current = JSON.parse(localStorage.getItem(name) || 'null');
                    if (!current || current.until < Date.now()) {
                        localStorage.setItem(name, JSON.stringify({ owner, until: Date.now() + 30000 }));
                        if (JSON.parse(localStorage.getItem(name) || 'null')?.owner === owner) break;
                    }
                    await new Promise((resolve, reject) => {
                        const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
                        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 150);
                        signal.addEventListener('abort', abort, { once: true });
                    });
                }
                if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            } catch (error) {
                if (error.name === 'AbortError') throw error;
                return run();
            }
            try { return await run(); } finally {
                try { if (JSON.parse(localStorage.getItem(name) || 'null')?.owner === owner) localStorage.removeItem(name); } catch {}
            }
        }

        canRediscoverIcon(address, custom) {
            if (custom?.trim()) return false;
            try {
                const url = new URL(address);
                return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
                    !url.port && !this.bookmarkIconIsPrivate(url);
            } catch { return false; }
        }

        bookmarkIconIsPrivate(url) {
            const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
            if (!host.includes('.') || /(?:^|\.)(?:localhost|local|lan|internal|home|home\.arpa)$/.test(host)) return true;
            if (host.includes(':')) return host === '::' || host === '::1' || /^(?:fc|fd|fe[89ab])/i.test(host) || host.startsWith('::ffff:');
            const ip = host.split('.').map(Number);
            if (ip.length !== 4 || ip.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
            return ip[0] === 0 || ip[0] === 10 || ip[0] === 127 || ip[0] >= 224
                || (ip[0] === 169 && ip[1] === 254) || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31)
                || (ip[0] === 192 && ((ip[1] === 0 && (ip[2] === 0 || ip[2] === 2)) || ip[1] === 168 || ip[1] === 88 && ip[2] === 99))
                || (ip[0] === 198 && (ip[1] === 18 || ip[1] === 19 || ip[1] === 51 && ip[2] === 100))
                || (ip[0] === 203 && ip[1] === 0 && ip[2] === 113)
                || (ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127);
        }

        bookmarkIconImage(img, source) {
            const sequence = ++this.bookmarkIconSequence;
            img.dataset.iconRequest = String(sequence);
            const fallback = img.nextElementSibling;
            const previous = this.bookmarkIconObjectUrls.get(img);
            if (previous) URL.revokeObjectURL(previous);
            img.onload = () => {
                if (img.dataset.iconRequest !== String(sequence)) return;
                img.style.display = 'block';
                img.style.visibility = 'visible';
                if (fallback) fallback.style.display = 'none';
                img.dataset.iconState = 'loaded';
            };
            img.onerror = () => {
                if (img.dataset.iconRequest !== String(sequence)) return;
                img.style.display = 'none';
                if (fallback) fallback.style.display = 'grid';
                img.dataset.iconState = 'failed';
                if (img.dataset.iconMode === 'local') fallback.title = '浏览器可能阻止了本地网络或混合内容图标，已显示首字母';
            };
            img.style.display = 'none';
            img.referrerPolicy = 'no-referrer';
            img.dataset.iconState = 'loading';
            img.src = source;
        }

        async showBookmarkIconRecord(task, record) {
            if (!record?.blob || task.controller?.signal.aborted || !this.currentIconRequest(task)) return;
            this.bookmarkIconDisplayed ??= new WeakMap();
            for (const img of task.images || []) {
                if (!img.isConnected || this.bookmarkIconDisplayed.get(img) === record.blob) continue;
                this.bookmarkIconDisplayed.set(img, record.blob);
                const src = URL.createObjectURL(record.blob);
                const old = this.bookmarkIconObjectUrls.get(img);
                if (old) URL.revokeObjectURL(old);
                this.bookmarkIconObjectUrls.set(img, src);
                const fallback = img.nextElementSibling;
                const sequence = String(++this.bookmarkIconSequence);
                img.dataset.iconRequest = sequence;
                img.onload = () => {
                    if (img.dataset.iconRequest !== sequence) return;
                    img.style.display = 'block';
                    img.style.visibility = 'visible';
                    if (fallback) fallback.style.display = 'none';
                    img.dataset.iconState = 'loaded';
                };
                img.onerror = () => {
                    if (img.dataset.iconRequest !== sequence) return;
                    img.style.display = 'none';
                    if (fallback) fallback.style.display = 'grid';
                    img.dataset.iconState = 'failed';
                };
                img.dataset.iconState = 'loading';
                img.src = src;
            }
        }

        async readBookmarkIconBytes(response, signal, limit = 2 * 1024 * 1024) {
            const declared = Number(response.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > limit) {
                await response.body?.cancel().catch(() => {});
                throw new Error('图标文件过大');
            }
            if (!response.body?.getReader) throw new Error('图标响应流不可用');
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            try {
                while (true) {
                    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                    const { done, value } = await reader.read();
                    if (done) break;
                    size += value.byteLength;
                    if (size > limit) {
                        await reader.cancel().catch(() => {});
                        throw new Error('图标文件过大');
                    }
                    chunks.push(value);
                }
            } finally { reader.releaseLock(); }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
            return bytes;
        }

        async saveDirectIcon(task, src, cached, refresh) {
            const signal = task.controller.signal;
            if (signal.aborted || !this.currentIconRequest(task)) throw new DOMException('Aborted', 'AbortError');
            if (!refresh && cached?.src === src && cached.nextCheckAt > Date.now() && !cached.failure) return cached;
            const options = { task, epoch: task.epoch, signal };
            const record = { src, source: 'browser', strategyVersion: BOOKMARK_ICON_STRATEGY,
                nextCheckAt: Date.now() + 30 * 86400000 };
            // 先显示已命中的地址。只读取这一张，跨域不可读时不代理内网或自定义地址。
            if (!cached?.blob && !refresh) {
                for (const img of task.images || []) if (img.isConnected) this.bookmarkIconImage(img, src);
                await this.writeBookmarkIcon(task.key, record, { ...options, image: false });
            }
            if (typeof globalThis.window?.fetch !== 'function') {
                if (refresh) throw Error('无法重新获取图片');
                return record;
            }
            try {
                const response = await fetch(src, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
                    redirect: 'error', cache: refresh || cached ? 'no-store' : 'default', signal: task.controller.fetchSignal });
                const type = response.headers.get('content-type') || '';
                if (!response.ok || response.type === 'opaque' || !/^image\//i.test(type)) throw Error('无效图片');
                const bytes = await this.readBookmarkIconBytes(response, signal);
                const blob = new Blob([bytes], { type });
                await this.validateBookmarkIconBlob(blob, signal);
                const saved = { ...record, access: 'readable', type, blob, validatedAt: new Date().toISOString() };
                await this.writeBookmarkIcon(task.key, saved, options);
                return saved;
            } catch (error) {
                if (signal.aborted || !this.currentIconRequest(task)) throw error;
                if (!(error instanceof TypeError) || new URL(src).origin === globalThis.location?.origin) throw error;
                // 图片元素已成功，CORS 只限制读取，不能据此判断内容更新或站点失败。
                const address = { ...record, access: 'display-only' };
                await this.writeBookmarkIcon(task.key, address, { ...options, image: false });
                return address;
            }
        }

        async loadAutomaticBookmarkIcon(task, { refresh = false } = {}) {
            if (!task.startedAt) this.beginIconRequest(task);
            if (!task.manual && this.iconRefreshPending?.has(task.key)) await this.iconRefreshPending.get(task.key);
            await task.reservation;
            const cached = await this.readBookmarkIcon(task.key);
            if (task.waitingForManual) return cached || {nextRetryAt:Date.now()+30000};
            const fresh = Math.max(cached?.nextCheckAt || 0, cached?.nextRetryAt || 0) > Date.now();
            if (!refresh && fresh && (cached?.blob || (cached?.failure && cached.strategyVersion === BOOKMARK_ICON_STRATEGY))) return cached;
            if (!navigator.onLine) { if (refresh) throw Error('离线'); return cached; }
            if (cached?.blob) {
                await this.showBookmarkIconRecord(task, cached);
                if (!cached.src) return this.fetchBookmarkIcon(task, { refresh });
            }
            const deadline = Math.min(task.deadline || Infinity, Date.now() + 3000);
            const known = task.url.hostname === 'www.nodeseek.com' || task.url.hostname === 'nodeseek.com'
                ? ['/static/image/favicon/favicon-32x32.png'] : [];
            const remembered = cached?.src && new URL(cached.src).origin === task.url.origin ? [cached.src] : [];
            const candidates = [...new Set([...remembered, ...[...known, '/favicon.ico', '/favicon.png', '/favicon.svg', '/apple-touch-icon.png'].map(path => new URL(path, task.url.origin).href)])];
            for (const url of candidates) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) break;
                if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                try {
                    const src = await this.loadBookmarkImage(url, Math.min(1000, remaining), task.controller.signal);
                    return this.saveDirectIcon(task, src, cached, refresh);
                } catch (error) { if (task.controller.signal.aborted) throw error; }
            }
            return this.fetchBookmarkIcon(task, { refresh });
        }

        async fetchBookmarkIcon(task, { refresh = false } = {}) {
            if (!task.startedAt) this.beginIconRequest(task);
            if (!task.manual && this.iconRefreshPending?.has(task.key)) await this.iconRefreshPending.get(task.key);
            await task.reservation;
            const cached = await this.readBookmarkIcon(task.key);
            if (task.waitingForManual) return cached || {nextRetryAt:Date.now()+30000};
            if (!refresh && (cached?.blob || (cached?.failure && cached.strategyVersion === BOOKMARK_ICON_STRATEGY)) && Math.max(cached?.nextCheckAt || 0, cached?.nextRetryAt || 0) > Date.now()) return cached;
            if (cached?.blob) await this.showBookmarkIconRecord(task, cached);
            if (!navigator.onLine) { if (refresh) throw Error('离线'); return cached; }
            if (!this.canRediscoverIcon(task.url.href) || (task.mode && task.mode !== 'auto')) throw Error('仅允许公网自动图标');
            const hash = await this.bookmarkIconHash(task.key);
            return this.withBookmarkIconLock(hash, task.controller.fetchSignal || task.controller.signal, async () => {
                const latest = await this.readBookmarkIcon(task.key, true) || cached;
                if (!refresh && (latest?.blob || (latest?.failure && latest.strategyVersion === BOOKMARK_ICON_STRATEGY)) && Math.max(latest?.nextCheckAt || 0, latest?.nextRetryAt || 0) > Date.now()) return latest;
                const origin = task.url.origin;
                const endpoint = new URL('/api/icon', location.origin);
                endpoint.searchParams.set('url', origin);
                if (refresh) endpoint.searchParams.set('refresh', '1');
                const headers = {};
                if (!refresh && latest?.etag) headers['If-None-Match'] = latest.etag;
                if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                let response = await fetch(endpoint, { cache: 'no-store', credentials: 'omit', headers, ...(task.controller.fetchSignal ? { signal: task.controller.fetchSignal } : {}) });
                if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                if (response.status === 304 && !latest?.blob && !refresh) {
                    response = await fetch(endpoint, { cache: 'no-store', credentials: 'omit', headers: {}, ...(task.controller.fetchSignal ? { signal: task.controller.fetchSignal } : {}) });
                    if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                }
                if (refresh && ['1', 'true'].includes(response.headers.get('X-Pabu-Icon-Stale'))) throw Error('图标未更新');
                const validatedAt = response.headers.get('X-Pabu-Icon-Validated-At') || new Date().toISOString();
                if (response.status === 304 && latest?.blob) {
                    const stale = ['1', 'true'].includes((response.headers.get('X-Pabu-Icon-Stale') || '').toLowerCase());
                    const record = { ...latest, etag: response.headers.get('ETag') || latest.etag, source: response.headers.get('X-Pabu-Icon-Source') || latest.source, validatedAt, nextCheckAt: Date.now() + (stale ? 300000 : 30 * 86400000), stale };
                    delete record.failure;
                    delete record.failureCount;
                    delete record.nextRetryAt;
                    await this.writeBookmarkIcon(task.key, record, { image: false, task, epoch: task.epoch, signal: task.controller.signal });
                    return record;
                }
                if (!response.ok || response.type === 'opaque') {
                    const retryHeader = response.headers.get('Retry-After');
                    const retryAt = Number(retryHeader);
                    const retryDate = Date.parse(retryHeader || '');
                    const error = new Error('图标获取失败');
                    error.throttled = response.status === 429 || response.status === 503;
                    error.retryAfterMs = !error.throttled ? undefined : retryHeader && Number.isFinite(retryAt)
                        ? Math.max(0, retryAt * 1000)
                        : retryHeader && Number.isFinite(retryDate) ? Math.max(0, retryDate - Date.now()) : 60000;
                    throw error;
                }
                const type = response.headers.get('content-type') || '';
                if (!type.toLowerCase().startsWith('image/')) throw new Error('图标响应无效');
                const bytes = await this.readBookmarkIconBytes(response, task.controller.signal);
                if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                if (bytes.byteLength > 2 * 1024 * 1024) throw new Error('图标文件过大');
                const stale = ['1', 'true'].includes((response.headers.get('X-Pabu-Icon-Stale') || '').toLowerCase());
                if (stale && latest?.blob) throw Error('服务端尚未完成复查');
                const record = { blob: new Blob([bytes], { type }), type, etag: response.headers.get('ETag'), source: response.headers.get('X-Pabu-Icon-Source'), validatedAt, stale, nextCheckAt: Date.now() + (stale ? 300000 : 30 * 86400000) };
                await this.validateBookmarkIconBlob(record.blob, task.controller.signal);
                delete record.failure;
                delete record.failureCount;
                delete record.nextRetryAt;
                await this.writeBookmarkIcon(task.key, record, { task, epoch: task.epoch, signal: task.controller.signal });
                return record;
            });
        }

        async validateBookmarkIconBlob(blob, signal) {
            const url = URL.createObjectURL(blob);
            try { await this.loadBookmarkImage(url, 3000, signal); }
            finally { URL.revokeObjectURL(url); }
        }

        async loadBookmarkImage(url, timeout, signal) {
            return new Promise((resolve, reject) => {
                const image = new Image();
                const clean = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
                const timer = setTimeout(() => { clean(); image.src = ''; reject(new Error('图标加载超时')); }, timeout);
                const abort = () => { clean(); image.src = ''; reject(new DOMException('Aborted', 'AbortError')); };
                image.onload = () => { clean(); resolve(url); };
                image.onerror = () => { clean(); reject(new Error('图标加载失败')); };
                image.referrerPolicy = 'no-referrer';
                if (signal.aborted) { abort(); return; }
                signal.addEventListener('abort', abort, { once: true });
                image.src = url;
            });
        }

        async discoverLocalBookmarkIcons(task) {
            const controller = new AbortController();
            const abort = () => controller.abort();
            task.controller.signal.addEventListener('abort', abort, { once: true });
            if (task.controller.signal.aborted) controller.abort();
            const timer = setTimeout(abort, 1500);
            try {
                const options = { credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal };
                let response;
                try { response = await fetch(task.url.href, options); }
                catch (error) {
                    if (controller.signal.aborted) throw error;
                    response = await fetch(new URL('/web/', task.url.origin).href, options);
                }
                if (!response.ok || !(response.headers.get('content-type') || '').includes('text/html')) return [];
                const bytes = await this.readBookmarkIconBytes(response, controller.signal, 256 * 1024);
                const doc = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'text/html');
                const base = new URL(response.url);
                // Only probe this bookmarked service, even if its HTML declares another host.
                if (base.origin !== task.url.origin) return [];
                return [...doc.querySelectorAll('link[rel]')]
                    .filter(link => /(?:^|\s)(?:icon|apple-touch-icon)(?:\s|$)/i.test(link.getAttribute('rel')))
                    .map(link => { try { return new URL(link.getAttribute('href'), base); } catch { return null; } })
                    .filter(url => url && url.origin === base.origin && !url.username && !url.password)
                    .map(url => url.href).slice(0, 6);
            } catch (error) {
                if (task.controller.signal.aborted) throw error;
                return [];
            } finally {
                clearTimeout(timer);
                task.controller.signal.removeEventListener('abort', abort);
            }
        }

        async loadDirectBookmarkIcon(task, { refresh = false } = {}) {
            const url = task.url;
            if (!task.startedAt) this.beginIconRequest(task);
            if (!task.manual && this.iconRefreshPending?.has(task.key)) await this.iconRefreshPending.get(task.key);
            await task.reservation;
            const cached = await this.readBookmarkIcon(task.key);
            if (task.waitingForManual) return cached || {nextRetryAt:Date.now()+30000};
            if (!refresh && (cached?.blob || (cached?.failure && cached.strategyVersion === BOOKMARK_ICON_STRATEGY)) && Math.max(cached?.nextCheckAt || 0, cached?.nextRetryAt || 0) > Date.now()) return cached;
            if (cached?.blob) await this.showBookmarkIconRecord(task, cached);
            if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!navigator.onLine) { if (refresh) throw Error('离线'); return cached; }
            if (task.mode === 'local' && cached?.src && new URL(cached.src).origin === url.origin) {
                try {
                    const src = await this.loadBookmarkImage(cached.src, 1500, task.controller.signal);
                    return this.saveDirectIcon(task, src, cached, refresh);
                }
                catch (error) { if (task.controller.signal.aborted) throw error; }
            }
            if (url.origin === location.origin) {
                const response = await fetch(url, { cache: 'no-store', credentials: 'omit', ...(task.controller.fetchSignal ? { signal: task.controller.fetchSignal } : {}) });
                if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                if (response.ok && response.type !== 'opaque' && (response.headers.get('content-type') || '').startsWith('image/')) {
                    const bytes = await this.readBookmarkIconBytes(response, task.controller.signal);
                    const record = { blob: new Blob([bytes], { type: response.headers.get('content-type') }), type: response.headers.get('content-type'), nextCheckAt: Date.now() + 30 * 86400000 };
                    await this.validateBookmarkIconBlob(record.blob, task.controller.signal);
                    await this.writeBookmarkIcon(task.key, record, { task, epoch: task.epoch, signal: task.controller.signal });
                    return record;
                }
            }
            if (task.mode === 'local') {
                const started = Date.now();
                const declared = await this.discoverLocalBookmarkIcons(task);
                const candidates = [...new Set([...declared, ...['/favicon.ico', '/favicon.png', '/apple-touch-icon.png', '/luci-static/argon/icon/favicon-32x32.png', '/luci-static/argon/favicon.ico', '/luci-static/bootstrap/favicon.ico'].map(path => new URL(path, url.origin).href)])];
                for (const path of candidates) {
                    const remaining = 8000 - (Date.now() - started);
                    if (remaining <= 0) break;
                    if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                    const candidate = new URL(path, url.origin);
                    if (candidate.href === cached?.src) continue;
                    try {
                        if (candidate.origin === location.origin) {
                            const response = await fetch(candidate, { cache: 'no-store', credentials: 'omit', ...(task.controller.fetchSignal ? { signal: task.controller.fetchSignal } : {}) });
                            if (task.controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                            const type = response.headers.get('content-type') || '';
                            if (response.ok && type.startsWith('image/')) {
                                const bytes = await this.readBookmarkIconBytes(response, task.controller.signal);
                                const record = { blob: new Blob([bytes], { type }), type, nextCheckAt: Date.now() + 30 * 86400000 };
                                await this.validateBookmarkIconBlob(record.blob, task.controller.signal);
                                await this.writeBookmarkIcon(task.key, record, { task, epoch: task.epoch, signal: task.controller.signal });
                                return record;
                            }
                            continue;
                        }
                        const src = await this.loadBookmarkImage(candidate.href, Math.min(1000, remaining), task.controller.signal);
                        return this.saveDirectIcon(task, src, cached, refresh);
                    }
                    catch (error) { if (error.name === 'AbortError') throw error; }
                }
                return null;
            }
            const src = await this.loadBookmarkImage(url.href, 3000, task.controller.signal);
            return this.saveDirectIcon(task, src, cached, refresh);
        }

        queueBookmarkIcon(img, priority = 0) {
            if (!img.isConnected || document.hidden || ['loaded', 'loading', 'failed'].includes(img.dataset.iconState)) return;
            const mode = img.dataset.iconMode;
            let url;
            try { url = new URL(mode === 'custom' ? img.dataset.iconUrl : img.dataset.bookmarkUrl); } catch { return; }
            const key = mode === 'auto' || mode === 'local' ? `${mode}:${url.origin}` : `custom:${url.href}`;
            if (mode === 'auto' && this.bookmarkIconIsPrivate(url)) {
                img.dataset.iconMode = 'local';
                return this.queueBookmarkIcon(img, priority);
            }
            const existing = this.bookmarkIconTasks.get(key);
            if (existing && !existing.controller.signal.aborted) { existing.images.add(img); this.bookmarkIconImageTasks.set(img, existing); img.dataset.iconState = 'queued'; return; }
            if (existing) this.bookmarkIconTasks.delete(key);
            if (this.bookmarkIconQueue.length >= BOOKMARK_ICON_MAX_QUEUE) { img.dataset.iconState = 'waiting'; return; }
            const budget = mode === 'auto' ? 25000 : mode === 'local' ? 8000 : 3000;
            const task = { key, url, mode, priority, images: new Set([img]), controller: this.bookmarkIconController(), budget };
            this.beginIconRequest(task);
            this.bookmarkIconTasks.set(key, task);
            this.bookmarkIconImageTasks.set(img, task);
            img.dataset.iconState = 'queued';

            this.bookmarkIconQueue.push(task);
            this.bookmarkIconQueue.sort((a, b) => b.priority - a.priority);
            this.pumpBookmarkIcons();
        }

        async runBookmarkIconTask(task) {
            task.started = true;
            if (task.budget) task.deadline = Date.now() + task.budget;
            try {
                const result = await this.withBookmarkIconTimeout(task, () => task.mode === 'auto'
                    ? this.loadAutomaticBookmarkIcon(task)
                    : this.loadDirectBookmarkIcon(task));
                if (task.controller.signal.aborted || !this.currentIconRequest(task)) return;
                if (!navigator.onLine && !result?.blob) { for (const img of task.images) img.dataset.iconState = 'failed'; return; }
                if (result?.nextRetryAt > Date.now() || result?.stale) this.retryVisibleIcons(task, result.nextRetryAt || result.nextCheckAt);
                if (result?.blob) await this.showBookmarkIconRecord(task, result);
                else if (result?.src && navigator.onLine) {
                    for (const img of task.images) if (img.isConnected && img.src !== result.src) this.bookmarkIconImage(img, result.src);
                }
                else if (Math.max(result?.nextCheckAt || 0, result?.nextRetryAt || 0) > Date.now()) {
                    for (const img of task.images) if (img.dataset.iconState !== 'loaded') img.dataset.iconState = 'failed';
                }
                else {
                    if (navigator.onLine) await this.markBookmarkIconFailure(task);
                    else for (const img of task.images) if (img.dataset.iconState !== 'loaded') img.dataset.iconState = 'failed';
                    for (const img of task.images) {
                        if (img.dataset.iconState !== 'loaded') img.dataset.iconState = 'failed';
                        if (task.mode === 'local' && img.nextElementSibling) img.nextElementSibling.title = '浏览器可能阻止了本地网络或混合内容图标，已显示首字母';
                    }
                }
            } catch (error) {
                if (!this.currentIconRequest(task)) return;
                const state = error.name === 'AbortError' && !task.expired ? 'waiting' : 'failed';
                for (const img of task.images) if (img.dataset.iconState !== 'loaded') img.dataset.iconState = state;
                if (navigator.onLine && (error.name !== 'AbortError' || task.expired)) {
                    await this.markBookmarkIconFailure(task, error);
                }
            } finally {
                clearTimeout(task.timeout);
                if (this.bookmarkIconTasks.get(task.key) === task) this.bookmarkIconTasks.delete(task.key);
                this.bookmarkIconActive--;
                if (task.controller.signal.aborted) for (const img of task.images) if (this.bookmarkIconImageTasks.get(img) === task && img.isConnected && img.dataset.iconState !== 'loaded') img.dataset.iconState = task.expired ? 'failed' : 'waiting';
                this.pumpBookmarkIcons();
                this.fillBookmarkIconQueue();
            }
        }

        pumpBookmarkIcons() {
            while (!document.hidden && this.bookmarkIconActive < BOOKMARK_ICON_MAX_ACTIVE && this.bookmarkIconQueue.length) {
                const task = this.bookmarkIconQueue.shift();
                if (task.controller.signal.aborted) {
                    clearTimeout(task.timeout);
                    if (this.bookmarkIconTasks.get(task.key) === task) this.bookmarkIconTasks.delete(task.key);
                    for (const img of task.images) if (img.isConnected && img.dataset.iconState !== 'loaded') img.dataset.iconState = task.expired ? 'failed' : 'waiting';

                    continue;
                }
                this.bookmarkIconActive++;
                this.runBookmarkIconTask(task);
            }
            this.fillBookmarkIconQueue();
        }

        fillBookmarkIconQueue() {
            if (!this.homeSurface) return;
            const visible = [];
            for (const img of document.querySelectorAll('.bookmark-icon[data-icon-mode][data-icon-state="waiting"]')) {
                if (!img.isConnected) continue;
                const box = this.bookmarkIconObserverTarget(img).getBoundingClientRect();
                if (box.bottom >= 0 && box.top <= innerHeight) visible.push(img);
            }
            visible.forEach(img => { img.dataset.iconState = 'idle'; this.queueBookmarkIcon(img, 1); });
        }

        cancelBookmarkIcon(img) {
            // 已显示缓存图时，后台验证仍可能持有这个消费者。
            const task = this.bookmarkIconImageTasks.get(img);
            if (task) {
                task.images.delete(img);
                this.bookmarkIconImageTasks.delete(img);
                if (!task.images.size) {
                    task.controller.abort();
                    this.bookmarkIconQueue = this.bookmarkIconQueue.filter(queued => queued !== task);
                    if (!task.started) { clearTimeout(task.timeout); this.bookmarkIconTasks.delete(task.key); }
                }
            }
            const objectUrl = this.bookmarkIconObjectUrls.get(img);
            if (objectUrl) { URL.revokeObjectURL(objectUrl); this.bookmarkIconObjectUrls.delete(img); }
            this.bookmarkIconDisplayed?.delete(img);
            img.onload = img.onerror = null;
            img.removeAttribute('src');
            img.dataset.iconState = 'idle';
        }

        bookmarkIconElements() {
            const selector = '.bookmark-icon[data-icon-mode]';
            const home = document.getElementById?.('v3Home')?.shadowRoot;
            return [...document.querySelectorAll(selector), ...(home?.querySelectorAll(selector) || [])];
        }

        pauseBookmarkIcons() {
            this.cancelManualBookmarkIcons();
            for (const task of this.bookmarkIconTasks.values()) {
                task.controller.abort();
                for (const img of task.images) if (img.dataset.iconState !== 'loaded') img.dataset.iconState = 'waiting';
            }
            for (const task of this.bookmarkIconQueue) {
                clearTimeout(task.timeout);
                if (this.bookmarkIconTasks.get(task.key) === task) this.bookmarkIconTasks.delete(task.key);
            }
            this.bookmarkIconQueue.length = 0;
            for (const img of this.bookmarkIconElements()) this.bookmarkIconObserver?.unobserve(this.bookmarkIconObserverTarget(img));
        }

        resumeBookmarkIcons() {
            if (document.hidden || !navigator.onLine) return;
            for (const img of this.bookmarkIconElements()) {
                if (img.dataset.iconState !== 'loaded') {
                    if (img.dataset.iconState === 'failed') img.dataset.iconState = 'idle';
                    if (this.bookmarkIconObserver) this.bookmarkIconObserver.observe(this.bookmarkIconObserverTarget(img));
                    else this.queueBookmarkIcon(img, 0);
                }
            }
            this.pumpBookmarkIcons();
        }

        async clearBookmarkIconCache() {
            this.bookmarkIconCacheEpoch++;
            for (const timer of this.bookmarkIconRetries?.values() || []) clearTimeout(timer);
            this.bookmarkIconRetries?.clear();
            clearTimeout(this.bookmarkIconTrimTimer);
            this.bookmarkIconTrimTimer = null;
            this.pauseBookmarkIcons();
            this.bookmarkIconMemory.clear();
            this.bookmarkIconMemoryBytes = 0;
            this.iconGenerations?.clear();
            try { if ('caches' in window) await this.iconStorage(() => caches.delete(BOOKMARK_ICON_CACHE)); }
            catch { this.showToast('内存已清除，本机图标缓存删除失败', 'error'); return; }
            this.iconChannel?.postMessage('clear');
            this.showToast('本机图标缓存已清除');
            this.renderGrid();
            if (this.siteSurface) this.renderGrid(this.siteSurface);
        }

        cancelManualBookmarkIcons(surface) {
            for (const [controller, owner] of this.manualBookmarkIcons || []) {
                if (!surface || owner === surface) { controller.cancelled = true; controller.abort(); }
            }
        }

        async refreshBookmarkIcon(bookmark, surface, rediscover = false, detailed = false) {
            const controller = this.bookmarkIconController();
            (this.manualBookmarkIcons ??= new Map()).set(controller, surface);
            try {
                const message = await this.refreshBookmarkIconSource(bookmark, controller, rediscover);
                // 已打开的旧核心以空串识别成功。
                if (controller.cancelled) return null;
                return !detailed && message?.success ? '' : message;
            } finally {
                this.manualBookmarkIcons.delete(controller);
            }
        }

        async refreshBookmarkIconSource(bookmark, controller, rediscover) {
            let url;
            try { url = new URL(bookmark.iconUrl || bookmark.url); } catch { return '图标地址无效'; }
            if (navigator.onLine === false) return '当前离线，无法刷新图标';
            const mode = bookmark.iconUrl ? 'custom' : this.bookmarkIconIsPrivate(url) ? 'local' : 'auto';
            if (rediscover && (mode !== 'auto' || !this.canRediscoverIcon(bookmark.url, bookmark.iconUrl))) {
                return '服务端重新发现仅支持公网默认端口的自动图标';
            }
            const key = mode + ':' + (mode === 'custom' ? url.href : url.origin);
            const task = { key, url, mode, controller, images: new Set(), epoch: this.bookmarkIconCacheEpoch,
                deadline: Date.now() + (mode === 'auto' ? 25000 : mode === 'local' ? 8000 : 3000) };
            this.bookmarkIconCooldown ??= new Map();
            if (this.bookmarkIconCooldown.get(key) > Date.now()) return '图标刷新冷却中，请稍后重试';
            this.beginIconRequest(task, true);
            await task.reservation;
            const previous = await this.readBookmarkIcon(key, true);
            if (!this.currentIconRequest(task)) return null;
            if (Math.max(this.bookmarkIconCooldown.get(key) || 0, (previous?.failure === 'rate-limit' ? previous.nextRetryAt : 0) || 0) > Date.now()) return '图标刷新冷却中，请稍后重试';
            for (const [id, until] of this.bookmarkIconCooldown) if (until <= Date.now()) this.bookmarkIconCooldown.delete(id);
            this.bookmarkIconCooldown.set(key, Date.now() + 60000);
            if (controller.signal.aborted || !this.currentIconRequest(task)) return null;
            this.iconRefreshPending ??= new Map();
            let settle;
            const pending = new Promise(resolve => { settle = resolve; });
            this.iconRefreshPending.set(key, pending);
            try {
                const result = await this.withBookmarkIconTimeout(task, () => rediscover
                    ? this.fetchBookmarkIcon(task, { refresh: true })
                    : mode === 'auto'
                    ? this.loadAutomaticBookmarkIcon(task, { refresh: true })
                    : this.loadDirectBookmarkIcon(task, { refresh: true }));
                if (!this.currentIconRequest(task)) return null;
                if (task.storageEpoch && !task.storageFailed) {
                    const saved = await this.readBookmarkIcon(key, true);
                    if (saved?.revision !== task.revision) return null;
                }
                if (task.storageFailed) return '图标已重新加载，但未能保存到本机';
                if (task.compatPending) return '新图已保存，旧版图标尚未同步';
                if ((!result?.blob && !result?.src) || result.stale) throw Error('未取得图标');
                if (!result.blob) return { success: '图标已重新加载，无法比较内容' };
                if (!previous?.blob) return { success: '已获取图标' };
                const [a, b] = await Promise.all([previous.blob.arrayBuffer(), result.blob.arrayBuffer()]);
                const bytes = new Uint8Array(b);
                const same = a.byteLength === b.byteLength && new Uint8Array(a).every((v, i) => v === bytes[i]);
                return { success: same ? '图标未变化' : '图标已更新' };
            } catch (error) {
                if (task.superseded) return null;
                if (error.name !== 'AbortError' || task.expired) await this.markBookmarkIconFailure(task, error);
                if (error.throttled) return '图标刷新冷却中，请稍后重试';
                return previous?.blob || previous?.src ? '图标刷新失败，已保留当前图标' : '图标刷新失败';
            } finally {
                settle();
                if (this.iconRefreshPending.get(key) === pending) this.iconRefreshPending.delete(key);
            }
        }

    }

    if (typeof module !== 'undefined' && module.exports) module.exports = BookmarkIcons.prototype;
    else root.BookmarkIconMethods = BookmarkIcons.prototype;
})(globalThis);

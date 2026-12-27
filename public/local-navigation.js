((window) => {
    'use strict';
    const SCHEMA_VERSION = 1;
    // 第三个键：普通口令空间的**连接状态**与「替换前的副本」。
    // 数据库版本隔离写入器，记录格式保持不变。设备令牌是凭据，
    // 所以只能待在 IndexedDB，**不能**进 Service Worker 的静态缓存，也不能进
    // localStorage（那两者都会被别的脚本读到，且 SW 缓存是不可控的持久面）。
    const SYNC_KEY = 'sync';
    const SYNC_SCHEMA_VERSION = 1;
    function matchesLocalRevision(ordinary, current, patch, expectedEpoch) {
        const { guard } = patch;
        if (ordinary !== undefined) return ordinary?.revision === guard.localRevision;
        // 只有明确放弃当前无连接任务，才允许将缺失的普通记录视为零修订。
        return guard.localRevision === 0 && typeof guard.isCurrent === 'function' &&
            !current?.connection && current?.pending && guard.discardPendingId === current.pending.operationId &&
            expectedEpoch === current.connEpoch && patch.pending === null && patch.claim === null &&
            Object.keys(patch).every(key => ['guard', 'pending', 'claim'].includes(key));
    }

    function check(record) {
        if (record && (record.schemaVersion !== SCHEMA_VERSION || !Number.isSafeInteger(record.revision) || record.revision < 1)) {
            throw new Error('本地配置版本无法读取，请升级应用并保留站点数据');
        }
        if (record) {
            window.NavigationSchema.normalizeLegacy?.(record.config);
            if (record.previous) window.NavigationSchema.normalizeLegacy?.(record.previous);
            window.NavigationSchema.validate(record.config);
        }
        return record;
    }
    /**
     * 连接状态、恢复副本、待上传内容与多标签页认领的**形状**校验。
     *
     * 逐字段宽容：某一项形状不对就**只丢那一项**，不把整条记录作废——
     * 记录里同时住着凭据（deviceToken）和用户唯一的「替换前副本」，
     * 因为 pending 里少了一个字段就让人重新输口令、连带丢掉副本，代价远大于收益。
     * 令牌缺失时同理按「未连接」处理。
     */
    function checkSync(record) {
        if (!record) return record;
        if (record.schemaVersion !== SYNC_SCHEMA_VERSION || !Number.isSafeInteger(record.revision) || record.revision < 1) {
            throw new Error('本地同步状态版本无法读取，请升级应用并保留站点数据');
        }
        const out = { ...record };
        const connection = record.connection;
        if (connection && (typeof connection.spaceId !== 'string' || typeof connection.deviceToken !== 'string' || !connection.deviceToken)) {
            out.connection = null;
        }
        const pending = record.pending;
        if (pending) {
            const content = pending.content;
            const shaped = typeof pending.operationId === 'string' && pending.operationId
                && content && typeof content === 'object' && content.config && typeof content.config === 'object'
                && typeof pending.payloadKey === 'string' && pending.payloadKey
                && Number.isSafeInteger(pending.baseRevision) && Number.isSafeInteger(pending.createdAt);
            if (!shaped) out.pending = null;
        }
        const claim = record.claim;
        if (claim && (typeof claim.id !== 'string' || !claim.id || !Number.isSafeInteger(claim.at))) out.claim = null;
        if (record.lastSuccessAt != null && !Number.isSafeInteger(record.lastSuccessAt)) out.lastSuccessAt = null;
        if (record.uploadedPayloadKey != null && typeof record.uploadedPayloadKey !== 'string') out.uploadedPayloadKey = null;
        // 连接代次：读出来永远是整数（缺字段按 0），它是「这条记录属于哪一次连接」的
        // 唯一凭据，迟到写入靠它被拒（见 writeSync 的第三个参数）。
        out.connEpoch = Number.isSafeInteger(record.connEpoch) && record.connEpoch >= 0 ? record.connEpoch : 0;
        return out;
    }
    /** 记录里的可选字段：缺席（不是显式 null）表示「保持原值」。 */
    // `uploadedPayloadKey` = 最近一次「确认上传成功」时**内容**的指纹（见 app.js 的
    // syncPayloadKey）。「已同步」只有在它等于当前内容指纹时才成立——本机后来改过
    // 就该显示别的词。用指纹而不是修订号：模块改动不动导航的修订号。
    //
    const SYNC_FIELDS = ['connection', 'recovery', 'pending', 'claim', 'lastSuccessAt', 'uploadedPayloadKey', 'connEpoch'];
    const DB_VERSION = 2;

    const ORDINARY_KEYS = ['schemaVersion', 'revision', 'config', 'previous', 'checkpoint', 'siteDefault'];
    const SYNC_KEYS = ['schemaVersion', 'revision', ...SYNC_FIELDS, 'otherRecovery'];
    function knownFields(record, keys) {
        if (record && Object.keys(record).some(name => !keys.includes(name))) {
            throw new Error('检测到未知字段，请保留站点数据并使用兼容版本');
        }
        return record;
    }

    // 只校验游标快照。升级沿用原键和值，避免重建记录时遗漏字段或改变时间。
    function verifyEntry(key, value) {
        const requireValid = condition => {
            if (!condition) throw new Error('无法识别本地记录，请保留站点数据并使用兼容版本');
        };
        requireValid(value && typeof value === 'object' && !Array.isArray(value));
        const config = data => {
            window.NavigationSchema.normalizeLegacy?.(data);
            window.NavigationSchema.validate(data);
        };
        const recovery = point => {
            if (point == null) return;
            requireValid(['local', 'cloud'].includes(point.direction) && Number.isSafeInteger(point.savedAt));
            config(point.config);
        };
        if (key === 'ordinary') {
            knownFields(value, ORDINARY_KEYS);
            check(value);
            if (value.previous != null) config(value.previous);
            if ('siteDefault' in value) requireValid(typeof value.siteDefault === 'boolean');
            recovery(value.checkpoint);
        } else if (key === SYNC_KEY) {
            knownFields(value, SYNC_KEYS);
            const checked = checkSync(value);
            for (const field of SYNC_FIELDS) {
                if (value[field] != null) requireValid(checked[field] === value[field]);
            }
            if (value.pending) config(value.pending.content.config);
            if (value.connection?.comparison) config(value.connection.comparison.config);
            recovery(value.recovery);
            recovery(value.otherRecovery);
        } else {
            requireValid(Array.isArray(key) && key.length === 2 && key[0] === 'recovery' && typeof key[1] === 'string');
            knownFields(value, ['recent', 'other']);
            recovery(value.recent);
            recovery(value.other);
        }
    }

    class LocalNavigation {
        static version = DB_VERSION;

        constructor(options = {}) {
            this.options = options;
            this.pendingWrites = new Set();
            this.worker = window.navigator?.serviceWorker;
            this.modeEpoch = 0;
            this.writeBlocked = false;
            this.controllerSeen = !!this.worker?.controller;
            this.worker?.addEventListener('controllerchange', () => {
                this.modeEpoch++;
                this.controllerSeen ||= !!this.worker.controller;
                this.writeBlocked = this.controllerSeen;
                this.modeRequest = null;
                this.confirmedController = null;
                if (this.writeBlocked) this.options.onModeChange?.(false);
                for (const tx of this.pendingWrites) {
                    try { tx.abort(); } catch { /* 已提交的事务无法撤销 */ }
                }
                Promise.resolve().then(() => this.refreshMode());
            });
            if (this.worker?.controller) this.refreshMode();
        }
        // 没有控制器的首次离线使用沿用本地模式。接管后的失联不能作为恢复凭据。
        refreshMode() {
            const controller = this.worker?.controller;
            if (controller) this.checkMode(controller).catch(() => {});
        }
        assertMode(epoch) {
            if (epoch !== this.modeEpoch || this.writeBlocked ||
                (this.controllerSeen && !this.worker?.controller)) throw this.readOnlyError();
        }
        // 只向本页的控制器询问，不依赖网络或缓存列表（旧只读包可能仍被保留）。
        checkMode(controller) {
            this.controllerSeen = true;
            if (this.modeRequest?.controller === controller) return this.modeRequest.promise;
            const epoch = this.modeEpoch;
            const request = { controller };
            this.modeRequest = request;
            request.promise = new Promise((resolve, reject) => {
                const { port1, port2 } = new window.MessageChannel();
                const finish = writable => {
                    window.clearTimeout(timer);
                    port1.close();
                    if (epoch !== this.modeEpoch || controller !== this.worker?.controller ||
                        request !== this.modeRequest) return reject(this.readOnlyError());
                    this.modeRequest = null;
                    this.confirmedController = writable ? controller : null;
                    const wasBlocked = this.writeBlocked;
                    this.writeBlocked = !writable;
                    if (writable) resolve();
                    else reject(this.readOnlyError());
                    if (wasBlocked !== this.writeBlocked) this.options.onModeChange?.(writable);
                };
                const timer = window.setTimeout(() => finish(false), 4000);
                port1.onmessage = event => finish(event.data?.readOnly === false);
                try { controller.postMessage({ type: 'pabu-write-mode' }, [port2]); }
                catch { finish(false); }
            });
            return request.promise;
        }
        readOnlyError() {
            return Object.assign(new Error('只读恢复中或未能确认写入权限，请保留草稿，恢复后重试'), { code: 'readonly' });
        }
        beginWrite(db, controller, epoch) {
            this.assertMode(epoch);
            if (controller !== this.worker?.controller) throw this.readOnlyError();
            const tx = db.transaction('navigation', 'readwrite');
            this.pendingWrites.add(tx);
            return tx;
        }
        async open() {
            if (this.options.version !== DB_VERSION) throw new Error('页面与存储版本不匹配，请保留站点数据');
            if (this.database) return this.database;
            const opening = new Promise((resolve, reject) => {
                const request = indexedDB.open('pabu-personal', DB_VERSION);
                let failure, upgraded = false;
                const verify = tx => {
                    const cursor = tx.objectStore('navigation').openCursor();
                    cursor.onsuccess = () => {
                        if (!cursor.result) return;
                        try {
                            verifyEntry(cursor.result.key, cursor.result.value);
                            cursor.result.continue();
                        } catch (error) {
                            failure = error;
                            tx.abort();
                        }
                    };
                };
                request.onupgradeneeded = event => {
                    upgraded = true;
                    if (!event.oldVersion) request.result.createObjectStore('navigation');
                    else verify(request.transaction);
                };
                request.onsuccess = () => {
                    const db = request.result;
                    db.onversionchange = () => {
                        db.close();
                        this.database = null;
                        this.options.onRetired?.();
                    };
                    if (upgraded) return resolve(db);
                    try {
                        const tx = db.transaction('navigation');
                        tx.oncomplete = () => resolve(db);
                        tx.onabort = () => { db.close(); reject(failure || tx.error); };
                        verify(tx);
                    } catch (error) { db.close(); reject(error); }
                };
                request.onerror = () => reject(failure || request.error);
                request.onblocked = () => this.options.onBlocked?.();
            });
            this.database = opening;
            try { return await opening; }
            catch (error) {
                if (this.database === opening) this.database = null;
                throw error;
            }
        }
        async read() {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('navigation');
                const request = tx.objectStore('navigation').get('ordinary');
                tx.oncomplete = () => { try { resolve(check(request.result)); } catch (e) { reject(e); } };
                tx.onabort = () => reject(tx.error || new Error('无法读取本地配置'));
            });
        }
        async write(config, revision, undo = false, replacement = null, owner = null, siteDefault = false) {
            window.NavigationSchema.normalizeLegacy?.(config);
            window.NavigationSchema.validate(config);
            const epoch = this.modeEpoch;
            const db = await this.open();
            const controller = this.worker?.controller;
            if (controller) await this.checkMode(controller);
            return new Promise((resolve, reject) => {
                const tx = this.beginWrite(db, controller, epoch);
                const store = tx.objectStore('navigation');
                let result, failure;
                store.get('ordinary').onsuccess = event => {
                    try {
                        const current = check(knownFields(event.target.result, ORDINARY_KEYS));
                        if ((current?.revision || 0) !== revision) throw Object.assign(new Error('其他标签页已修改导航，请先导出当前内容或采用其他标签页版本'), { code: 'conflict' });
                        const next = undo ? current?.previous : config;
                        if (!next) throw new Error('没有可撤销的操作');
                        window.NavigationSchema.normalizeLegacy?.(next);
                        window.NavigationSchema.validate(next);
                        // 恢复点和新配置在同一事务中提交。普通编辑只轮换一次撤销。
                        const checkpoint = replacement && !undo
                            ? { direction: 'local', savedAt: Date.now(), config: current.config }
                            : current?.checkpoint || null;
                        result = {
                            schemaVersion: SCHEMA_VERSION, revision: revision + 1, config: next,
                            previous: undo || replacement ? null : current?.config || null,
                            checkpoint
                        };
                        if (siteDefault) {
                            if (current && (!current.siteDefault || current.previous || checkpoint)) throw new Error('已有个人配置');
                            result.siteDefault = true;
                            result.previous = null;
                        }
                        if (replacement || owner || siteDefault) {
                            store.get(SYNC_KEY).onsuccess = event => {
                                try {
                                    if (siteDefault && event.target.result) throw new Error('保留同步空间的本机配置');
                                    const sync = checkSync(event.target.result);
                                    const connection = sync?.connection;
                                    if (owner && ((sync?.connEpoch || 0) !== owner.conn ||
                                        connection?.spaceId !== owner.spaceId || connection?.generation !== owner.generation ||
                                        connection?.deviceToken !== owner.deviceToken)) {
                                        throw new Error('同步连接已变化，请先导出当前输入并刷新页面');
                                    }
                                    if (!replacement) return;
                                    replacement.network?.check();
                                    if ((sync?.connection?.spaceId || null) !== replacement.spaceId ||
                                        (sync?.connEpoch || 0) !== replacement.epoch) {
                                        throw new Error('同步连接已变化，请重新预览');
                                    }
                                    if (!sync?.connection) return;
                                    if (sync.revision !== replacement.syncRevision || sync.pending || sync.claim ||
                                        sync.connection.comparison || !replacement.cloud) {
                                        throw new Error('同步状态已变化，请完成同步后重新预览');
                                    }
                                    // 给重载和其他标签页留下同一份待比较版本，禁止自动上传。
                                    if (replacement.equalKey) {
                                        sync.connection.revision = replacement.cloud.revision;
                                        sync.uploadedPayloadKey = replacement.equalKey;
                                    } else sync.connection.comparison = replacement.cloud;
                                    sync.revision++;
                                    store.put(sync, SYNC_KEY);
                                } catch (error) { failure = error; tx.abort(); }
                            };
                        }
                        store.put(result, 'ordinary');
                    } catch (e) { failure = e; tx.abort(); }
                };
                tx.oncomplete = () => {
                    this.pendingWrites.delete(tx);
                    resolve(result);
                };
                tx.onabort = () => {
                    this.pendingWrites.delete(tx);
                    if (controller !== this.worker?.controller) reject(this.readOnlyError());
                    else reject(failure || tx.error || new Error('未能保存到本机'));
                };
            });
        }
        /** 读同步连接记录。从未写过时返回 undefined。 */
        // 比较前在同一只读事务里核对正文与连接，避免两次读取跨过其他页的提交。
        async readJoinSnapshot() {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('navigation');
                const store = tx.objectStore('navigation');
                const ordinary = store.get('ordinary');
                const sync = store.get(SYNC_KEY);
                tx.oncomplete = () => {
                    try { resolve({ ordinary: check(ordinary.result), sync: checkSync(sync.result) }); }
                    catch (error) { reject(error); }
                };
                tx.onabort = () => reject(tx.error || new Error('无法核对本机导航和同步状态'));
            });
        }
        async readSync(migrateKey) {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('navigation');
                const request = tx.objectStore('navigation').get(SYNC_KEY);
                // 只在恢复同步基线时同事务读取原始导航。不能从已转换的经典主题反推旧主题。
                const ordinary = migrateKey && tx.objectStore('navigation').get('ordinary');
                tx.oncomplete = () => {
                    try {
                        const record = checkSync(request.result);
                        if (record?.uploadedPayloadKey && ordinary?.result?.config) {
                            record.uploadedPayloadKey = migrateKey(record.uploadedPayloadKey, ordinary.result.config);
                        }
                        resolve(record);
                    } catch (e) { reject(e); }
                };
                tx.onabort = () => reject(tx.error || new Error('无法读取本地同步状态'));
            });
        }
        /**
         * 写同步记录。乐观并发同款：事务内比较 revision。
         *
         * ⚠️ 参数是**补丁**而不是整条记录：缺席的字段保持原值，显式传 `null` 才是清空。
         * 反过来（缺席即清空）会造出一类静默 bug——连接时只想写凭据，顺手把
         * `pending`（还没上传的修改）和 `lastSuccessAt` 抹掉，而症状是
         * 「改完切标签页，回来发现那一次改动没了」。
         *
         * ⚠️ 这一条也是「凭据保存失败不得显示连接成功」的落点：调用方必须
         * **等这个 Promise 成功**之后才把内存状态置为已连接。IndexedDB 会因
         * 隐私模式、配额、其他标签页持锁而失败，而失败是完全静默的——先显示
         * 「已连接」再补写，用户会以为下一次打开还在，实际打开就是未连接。
         */
        async writeSync(patch, revision, expectedEpoch, network = null) {
            const epoch = this.modeEpoch;
            const db = await this.open();
            const controller = this.worker?.controller;
            if (controller) await this.checkMode(controller);
            return new Promise((resolve, reject) => {
                const tx = this.beginWrite(db, controller, epoch);
                const store = tx.objectStore('navigation');
                let result, failure;
                const guard = patch?.guard;
                const ordinary = guard && store.get('ordinary');
                store.get(SYNC_KEY).onsuccess = event => {
                    try {
                        network?.check();
                        const current = checkSync(knownFields(event.target.result, SYNC_KEYS));
                        if ((current?.revision || 0) !== revision) {
                            throw Object.assign(new Error('其他标签页已修改同步状态，请刷新后重试'), { code: 'conflict' });
                        }
                        // ⚠️ 连接代次必须在**事务内**比较，不能靠调用方先读后写：
                        // 「停止同步」是在另一个标签页里发生的（或就在本页的另一条异步
                        // 链上），先读后写的窗口里它随时会变。期望值给了就一定要比。
                        if (expectedEpoch !== undefined && (current?.connEpoch || 0) !== expectedEpoch) {
                            throw Object.assign(new Error('连接状态已变化，本次写入已作废'), { code: 'epoch' });
                        }
                        if (guard && (!matchesLocalRevision(ordinary.result, current, patch, expectedEpoch) ||
                            current?.connection?.spaceId !== guard.spaceId ||
                            current?.connection?.deviceToken !== guard.deviceToken ||
                            current?.connection?.generation !== guard.generation)) {
                            throw Object.assign(new Error('本机导航或同步连接已变化，请刷新后核对'), { code: 'stale' });
                        }
                        if (guard?.isCurrent && !guard.isCurrent()) throw new Error('本机内容已变化，请重新比较');
                        if (guard?.config && JSON.stringify(window.NavigationSchema.publicConfig(check(ordinary.result).config)) !== JSON.stringify(guard.config)) {
                            throw new Error('本机正文与已保存内容不同，请重新比较');
                        }
                        let adopted;
                        if (patch.adopt) {
                            const prior = check(ordinary.result);
                            if (JSON.stringify(window.NavigationSchema.publicConfig(prior.config)) !== JSON.stringify(patch.recovery.config)) {
                                throw new Error('本机内容已变化，请重新比较');
                            }
                            adopted = check({ ...prior, siteDefault: false, revision: prior.revision + 1, previous: null, config: patch.adopt });
                            store.put(adopted, 'ordinary');
                        }
                        const next = {};
                        for (const key of SYNC_FIELDS) {
                            next[key] = Object.prototype.hasOwnProperty.call(patch || {}, key)
                                ? (patch[key] ?? null)
                                : (current?.[key] ?? null);
                        }
                        // 空间切换时只归档恢复数据。凭据、待上传内容和连接状态不进归档。
                        const from = current?.connection?.spaceId;
                        const to = next.connection?.spaceId;
                        // 无连接的旧任务可能是唯一正文。只有独立确认该操作才能删除。
                        if (!from && current?.pending) {
                            const discard = guard?.discardPendingId === current.pending.operationId && patch.pending === null;
                            if (to || next.connEpoch !== current.connEpoch || (next.pending !== current.pending && !discard)) {
                                throw new Error('请先导出并明确处置历史任务');
                            }
                        }
                        const commit = (recent, other) => {
                            network?.check();
                            next.recovery = recent || null;
                            next.otherRecovery = other || null;
                            result = checkSync({ schemaVersion: SYNC_SCHEMA_VERSION, revision: revision + 1, ...next });
                            store.put(result, SYNC_KEY);
                            if (adopted) result = { ...result, ordinary: adopted };
                        };
                        if (from !== to || current?.connection?.deviceToken !== next.connection?.deviceToken ||
                            current?.connection?.generation !== next.connection?.generation ||
                            (current?.connEpoch || 0) !== (next.connEpoch || 0)) {
                            next.pending = null;
                            next.claim = null;
                            next.uploadedPayloadKey = patch.uploadedPayloadKey ?? null;
                            next.lastSuccessAt = patch.lastSuccessAt ?? null;
                        }
                        if (from !== to) {
                            if (from && current.recovery) {
                                store.put({ recent: current.recovery, other: current.otherRecovery || null }, ['recovery', from]);
                            }
                            if (!to) { commit(null, null); return; }
                            store.get(['recovery', to]).onsuccess = event => {
                                try {
                                    const archived = event.target.result;
                                    if (archived) verifyEntry(['recovery', to], archived);
                                    if (adopted) {
                                    const cloud = [archived?.recent, archived?.other].find(p => p?.direction === 'cloud');
                                    commit(next.recovery, cloud);
                                } else commit(archived?.recent, archived?.other);
                                    if (archived) store.delete(['recovery', to]);
                                } catch (error) { failure = error; tx.abort(); }
                            };
                            return;
                        }
                        const recent = next.recovery || current?.recovery;
                        const other = current?.recovery && recent.direction !== current.recovery.direction
                            ? current.recovery : current?.otherRecovery;
                        commit(recent, other);
                    } catch (e) { failure = e; tx.abort(); }
                };
                tx.oncomplete = () => {
                    this.pendingWrites.delete(tx);
                    resolve(result);
                };
                tx.onabort = () => {
                    this.pendingWrites.delete(tx);
                    if (controller !== this.worker?.controller) reject(this.readOnlyError());
                    else reject(failure || tx.error || new Error('未能保存到本机'));
                };
            });
        }
    }
    window.LocalNavigation = LocalNavigation;
})(window);

((window) => {
    'use strict';

    const $ = (sel, ctx = document) => ctx.querySelector(sel);
    const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];
    const TEXT_LIMIT = 256 * 1024;
    const textBytes = text => new TextEncoder().encode(text).byteLength;
    const validCount = value => Number.isSafeInteger(value) && value >= 0;
    const hasSpaceId = row => typeof row?.id === 'string' && row.id.trim().length > 0;
    function validSpaceList(rows) {
        if (!Array.isArray(rows)) return false;
        const ids = new Set();
        for (const row of rows) {
            if (!hasSpaceId(row) || ids.has(row.id) ||
                typeof row.deleted !== 'boolean' || typeof row.disabled !== 'boolean') return false;
            ids.add(row.id);
        }
        return true;
    }
    // 原生选择器自行处理 Escape。不要 preventDefault，否则展开的选项无法收起。
    function nestedEscape(event) {
        if (event.defaultPrevented || event.isComposing || event.repeat) return true;
        const select = event.target?.closest?.('select');
        if (!select) return false;
        if (!globalThis.CSS?.supports?.('selector(select:open)')) return true;
        return select.matches(':open');
    }

    const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const html = (str) => { const t = document.createElement('template'); t.innerHTML = str.trim(); return t.content.firstChild; };
    const uid = () => 'id_' + Math.random().toString(36).slice(2, 9);

    // 共用一次动态导入。模块加载期间可能再次切换主题，以当前 DOM 为准。
    // 旧控制器按无参数路径返回旧模块，常规加载沿用入口脚本的资源版本。
    const homeScript = globalThis.document?.currentScript;
    const homeVersion = (homeScript?.src || homeScript?.dataset?.source)?.match(/\?v=[\w-]+$/)?.[0];
    let glassModule;
    function syncGlassControls() {
        if (window.__pabuBasicHome) return;
        if (document.documentElement?.dataset?.edition === 'v3') return;
        if (!glassModule && document.documentElement.dataset.themeStyle !== 'liquid') return;
        glassModule ??= homeVersion ? import('/liquid-glass.js' + homeVersion) : import('/liquid-glass.js');
        glassModule.then(module => module.updateGlass()).catch(error => {
            glassModule = null;
            console.warn('液态玻璃控件加载失败', error);
        });
    }

    // ========== 端到端加密工具 ==========
    const Crypto = {
        // 一期服务器中转文件仍用单词取件码派生 AES-GCM 密钥。
        // 取件页 public/file.html 的 deriveKey 使用同一组 PBKDF2 参数，
        // 两边必须逐字一致。
        async deriveKey(code) {
            const enc = new TextEncoder();
            const material = await crypto.subtle.importKey(
                'raw', enc.encode(code + '-pabu-e2e'), 'PBKDF2', false, ['deriveKey']
            );
            return crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt: enc.encode('pabu-paste-v2'), iterations: 100000, hash: 'SHA-256' },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt']
            );
        },

        toBase64(bytes) {
            let binary = '';
            for (const byte of bytes) binary += String.fromCharCode(byte);
            return btoa(binary);
        },

        async deriveShortKey(shortCode, salt, pin = '') {
            const enc = new TextEncoder();
            const secret = pin ? `${shortCode}:${pin}` : shortCode;
            const material = await crypto.subtle.importKey(
                'raw', enc.encode(secret), 'PBKDF2', false, ['deriveKey']
            );
            return crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt']
            );
        },

        async encryptWithShortCode(text, shortCode, pin = '') {
            const salt = crypto.getRandomValues(new Uint8Array(16));
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const key = await this.deriveShortKey(shortCode, salt, pin);
            const encrypted = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)
            );
            return `s1:${this.toBase64(salt)}:${this.toBase64(iv)}:${this.toBase64(new Uint8Array(encrypted))}`;
        }
    };


    // 口令 → 连接证明的用途/版本标签。**必须与 lib/sync-store.js 的 CONNECT_LABEL
    // 逐字一致**：两侧算出来的证明不同，服务端就定位不到空间，而症状只是
    // 「口令明明对，却说不存在空间」。有一条用例从两份源码里各解析出来对拍。
    const CONNECT_LABEL = 'pabu-space-connect-v1';
    // 口令长度按 **Unicode 码点** 计（见 App.validateSyncPassphrase），
    // 与设计文档的「6 至 128 个 Unicode 码点」一致。
    const SYNC_PASSPHRASE_MIN = 6;
    const SYNC_PASSPHRASE_MAX = 128;

    // 单次批量生成的邀请码上限。与服务端 lib/sync-store.js 的 INVITE_BATCH_MAX 同值，
    // 但**不是判据**：界面这一份只挡手滑（超了就地拦下并说明），真正的上限在 store
    // 里判——curl 不经过这个文件。两边同值是为了「提示里的数字」与「被拒时的数字」一致。
    const SYNC_INVITE_BATCH_MAX = 20;
    // 邀请码列表与空间列表的每页条数（服务端 limit 的默认值也是 20）。
    const SYNC_PAGE_SIZE = 20;

    // ========== 口令空间的自动同步参数 ==========
    //
    // 这些数是设计文档 §5 的默认值，别在方法体里散落魔法数字——它们同时被
    // 用例从源码解析出来（改这里，用例跟着算，不是手写死数）。
    const SYNC_DEBOUNCE_MS = 500;      // 本地改动合并窗口
    const SYNC_MAX_WAIT_MS = 2000;     // 连续改动时，首次上传的最长等待
    const SYNC_POLL_MS = 30000;        // 可见页面的检查周期
    const SYNC_BACKOFF_START_MS = 1000;    // 失败后退避起点
    const SYNC_BACKOFF_MAX_MS = 300000;    // 退避上限（5 分钟）
    const SYNC_CLAIM_TTL_MS = 15000;   // 上传认领的有效期（多标签页单飞；崩溃兜底）
    const SYNC_CLAIM_PING_MS = 300;    // 认领「问一声」的等待上限
    const SYNC_RECEIPT_WINDOW_MS = 86400000; // 服务端成功回执的保留窗口（24 小时）
    // 总暂停期间客户端的检查间隔。**必须与 lib/sync-store.js 的
    // SYNC_PAUSED_RETRY_MS 同值**：服务端把它放进 503 的 `Retry-After`，
    // 客户端按同一个数排队，两边才一致（改一边忘了另一边，症状是客户端要么
    // 比要求来得更勤、要么恢复后迟迟不回来）。有一条测试从两份源码解析后对拍。
    const SYNC_PAUSED_POLL_MS = 300000;

    // 状态的**完整**文案（对话框里用，设计文档 §5 那六个词）。
    const SYNC_STATUS_TEXT = {
        local: '仅保存在本机',
        paused: '本机已暂停同步',
        syncing: '同步中',
        synced: '已同步',
        get pending() { return navigator.onLine === false ? '离线，待同步' : '待同步'; },
        failed: '同步失败',
        conflict: '存在配置冲突'
    };
    // 页脚那一行只有两个字的位置：`local` 仍然叫「同步」，因为那里是**入口**
    // （点进去连接），不是状态显示——写「仅保存在本机」会让人以为点不动。
    const SYNC_STATUS_LABEL = {
        local: '同步',
        paused: '已暂停',
        syncing: '同步中',
        synced: '已同步',
        pending: '待同步',
        failed: '同步失败',
        conflict: '同步冲突'
    };

    // 管理端凭据由 HttpOnly Cookie 承载，JS 读不到也不需要读。
    // 服务端把「因环境变化被自动登出」用两种方式表达：401 响应体里的
    // code:'env_changed'，以及两处软门（200 响应）上的 X-Session-Env-Changed 头。
    // 软门必须返回 200——否则匿名用户每次刷新首页都会看到报错——
    // 但那样客户端就收不到原因，只能对着被截断的公开列表建索引。
    const API = {
        envChangeNotified: false,
        notifyEnvChanged(data, headers) {
            const fromBody = data && data.code === 'env_changed';
            const fromHeader = headers && headers.get('X-Session-Env-Changed') === 'env_changed';
            if (!fromBody && !fromHeader) return;
            if (API.envChangeNotified) return;
            API.envChangeNotified = true;
            if (window.app) {
                window.app.expirePrivateState();
                // 模块区与布局按钮是登录态的产物，必须一起收起。
                // 少了这一行，环境变化后首页仍留着可点的模块入口。
                window.app.showToast('检测到登录环境变化，已自动退出，请重新登录', 'error', 8000);
            }
        },
        /**
         * 把 `{ token }` 选项翻成 `Authorization: Bearer` 头。
         *
         * 设备令牌**只走请求头**，不进 URL：URL 会落到访问日志、Referer 与
         * 浏览器历史里，而这是一枚能读写整个空间的凭据。
         */
        authOptions(options) {
            if (!options || !options.token) return options || {};
            const { token, ...rest } = options;
            return { ...rest, headers: { ...rest.headers, Authorization: `Bearer ${token}` } };
        },
        // binary=true 时不碰 body，把流留给调用方用 res.blob() 读。
        // 否则一律在此解析：body stream 只能读一次，调用方再 res.json()
        // 会抛 "body stream already read"。
        async request(url, { adminProbe, ...options } = {}, binary = false) {
            // 新授权核对已有自己的取消信号。普通读写的截止时间覆盖响应正文。
            if ((url === '/api/sync/config' || url === '/api/sync/device/revoke') && !options.signal) {
                const controller = new AbortController();
                let timer;
                const deadline = new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const error = new Error('同步请求超时');
                        controller.abort(error);
                        reject(error);
                    }, 20000);
                });
                try {
                    return await Promise.race([API.request(url, { ...options, signal: controller.signal }, binary), deadline]);
                } finally { clearTimeout(timer); }
            }
            const store = window.app?.localStore;
            if (options.method === 'POST' && url.startsWith('/api/sync/') && store?.assertMode) {
                const epoch = store.modeEpoch;
                const controller = store.worker?.controller;
                if (controller && store.confirmedController !== controller) await store.checkMode(controller);
                store.assertMode(epoch);
            }
            const adminRequest = url.startsWith('/api/admin/') || url === '/api/session';
            if (url.startsWith('/api/admin/') && !window.app?.authenticated) throw new Error('需要管理员登录');
            const sessionBound = adminRequest || ['/api/verify-password', '/api/change-password', '/api/logout', '/api/trust-device'].includes(url);
            const epoch = sessionBound ? (window.app?.privateEpoch || 0) : null;
            const verifyIdentity = () => {
                if (!sessionBound) return;
                if (adminProbe && window.app?.administratorChecking !== adminProbe) throw new Error('身份探测已失效');
                if ((adminProbe || url === '/api/session' || url === '/api/verify-password' ||
                    url === '/api/admin/preferences' || url.startsWith('/api/admin/sync-spaces?')) &&
                    options.signal?.aborted) throw options.signal.reason;
                if (epoch !== (window.app?.privateEpoch || 0)) throw new Error('登录状态已变化');
                if (window.app?.identityChangedOnDisk?.()) {
                    window.app.checkAdministratorSync(true);
                    throw new Error('登录状态已变化');
                }
            };
            verifyIdentity();
            let res;
            try {
                res = await fetch(url, { credentials: 'same-origin', ...options, headers: { ...options?.headers, 'X-Pabu-Request': '1' } });
            } finally {
                verifyIdentity();
            }
            if ((adminRequest || url === '/api/trust-device') && res.status === 401 && window.app?.authenticated) {
                window.app.expirePrivateState();
            }
            verifyIdentity();
            if (binary) return { res, data: null };
            let data = null;
            try { data = await res.json(); } catch (e) {}
            verifyIdentity();
            // 200 的响应也可能带 env_changed（软门），所以不看状态码，只看两个信号源
            API.notifyEnvChanged(data, res.headers);
            return { res, data };
        },
        async get(url, options = {}) {
            const { res, data } = await API.request(url, API.authOptions(options));
            // 带上状态码：调用方要能区分「请求过于频繁（429）」与「真的读不到」。
            // 混成一句话会让用户完全找不到下一步——同一个限流桶曾同时表现为
            // 「模块加载不出来」与「监控数据读取失败」两种听起来无关的症状。
            if (!res.ok) {
                // `code` 和状态码一起带出来：服务端把「空间已删」「本设备被撤销」
                // 「令牌过期」「空间停用」分开返回，客户端要按码给不同的话和不同
                // 的下一步。读路径（30 秒轮询）往往是最先撞上这些的那个。
                throw Object.assign(new Error(data?.error || res.statusText || `HTTP ${res.status}`), { status: res.status, code: data?.code, data });
            }
            return data;
        },
        async post(url, body, options = {}) {
            const auth = API.authOptions(options);
            const { res, data } = await API.request(url, {
                ...auth,
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...auth.headers },
                body: JSON.stringify(body)
            });
            if (!res.ok && ['/api/admin/sessions/revoke-all', '/api/admin/preferences'].includes(url)) {
                throw Object.assign(new Error(data?.error || '管理操作结果未确认'), { status: res.status });
            }
            if (!res.ok && url === '/api/sync/device/revoke') throw new Error('设备撤销未确认');
            const syncRequest = ['/api/sync/config', '/api/sync/space/create', '/api/sync/space/check', '/api/sync/device/reset'].includes(url);
            if (!res.ok && (data?.error || syncRequest)) {
                // 带业务码抛错：口令空间那几条要按 code 区分
                // 「邀请码用过了」「云端版本变了」「连接材料失效」，
                // 只给一句 HTTP 文案的话调用方分不出下一步该做什么。
                throw Object.assign(new Error(data?.error || '同步请求未确认'), { status: res.status, code: data?.code });
            }
            if (url === '/api/sync/space/check' && (typeof data?.exists !== 'boolean' || data.error)) {
                throw new Error('空间状态未确认，请重新输入原口令检查空间。');
            }
            return data || {};
        }
    };

    // 外观三态，与后台「主题模式」下拉框同一套取值。
    // 未登录访客的选择存在本机；这个键名在 index.html 的内联脚本里也出现
    // （那里要抢在样式表之前把它应用上，避免首屏闪一下系统色），
    // 两处必须一致——tests 里有跨文件断言钉住。
    const THEME_STORAGE_KEY = 'pabu-theme';
    const NAVIGATION_FILE_LIMIT = 1024 * 1024;
    const LOCAL_SETTINGS_FIELDS = ['searchEngine', 'searchEngines', 'theme', 'themeStyle', 'showBookmarkIcons'];
    const APPEARANCE_ORDER = ['auto', 'light', 'dark'];
    // 下拉菜单共享的最小宽度。实际宽度取触发控件宽度与该值的较大者。
    // 120px 足以容纳最长的 DuckDuckGo（73px 文本 + 选项和菜单内边距）。
    const DROPDOWN_MIN_WIDTH = 120;

    class App {
        constructor() {
            this.v3 = document.documentElement?.dataset?.edition === 'v3';
            this.classic = document.documentElement?.dataset?.edition === 'classic';
            this.adminPage = /^\/(?:classic\/)?admin\/?$/.test(location.pathname);
            try { this.temporaryEngineMode = !this.classic && !this.adminPage && localStorage.getItem('pabu.engine.once') === '1'; } catch {}
            this.config = null;
            this.authenticated = false;
            // 当前会话是否被信任（可信=30 天，否则 24 小时）
            this.sessionTrusted = false;
            this.pasteMode = false;
            this.pasteUserResized = false;
            // 文件上传在途：关闭或刷新会让已上传分片作废，beforeunload 需要拦一下。
            this.transferActive = false;
            // 首页取件码识别：记住被 Esc 取消过的**归一化后的码**（不是原始输入）。
            // 记码而不是记一个布尔，换一个码就自动重新生效，不需要在登录、
            // 模式切换这些事件上「重新武装」，也就不会留下永久失效的一次性标志。
            this.pickupDismissedCode = null;
            this.configDirty = false;
            this.configSaving = false;
            this.configSnapshot = null;
            // 站点默认导航：只在 /admin 的一比一画布里编辑，与首页本地导航完全独立。
            this.siteConfig = null;
            this.siteSurface = null;
            this.siteLoaded = false;
            this.toastTimer = null;
            // 性能优化
            // 版本管理
            // 模块配置的来源：'server'（管理员，存服务端）或 'local'（普通访客，存本机）。
            // 只有两个 I/O 边界（loadModulesConfig / saveModulesConfig）按它分叉，
            // 布局与拖拽那一段完全不关心来源。
            // 本机模块记录（普通访客的开关 / 布局 / 偏好）与它的乐观并发基线。
            // 公开模块策略：管理员把哪些公开模块对外开放了。null = 未知。
            // 未知时一个公开模块都不加载——「未知授权不加载」。
            // 普通口令空间。this.syncProof 是这次流程里口令派生出的连接证明，
            // **只在内存里**，关掉对话框即清——它等价于口令，不进任何持久存储。
            this.syncConnection = null;
            this.syncCloud = null;
            this.syncRecovery = null;
            this.syncRecordRevision = 0;
            this.externalSyncOwner = null;
            this.syncState = 'disconnected';
            this.syncBusy = false;
            this.syncError = '';
            this.syncSpaceInfo = null;
            // 服务端当前的邀请策略：来自 `/api/sync/space/check` 的响应。默认 true
            // 是旧服务端的语义，也避免响应慢时把「需要邀请码」误判成不需要。
            this.syncInviteRequired = true;
            this.syncProof = null;
            // 对话框节点：临开临建、关掉就删。不能常驻——`.ui-dialog-overlay`
            // 在本文件里是「有没有对话框开着」的判据（见 openSyncDialog 的注释）。
            this.syncDialogEl = null;
            // ---- 自动同步（与上面那个「连接流程」状态机是**两个轴**）----
            // syncStatus 是数据面的状态（设计文档 §5 的六个词）；syncState 是
            // 对话框流程走到哪一步。别把它们合并成一个字段。
            this.syncStatus = 'local';
            this.syncLastSuccessAt = null;
            this.syncCloud = null;        // 已知的云端状态（revision/generation/updatedAt）
            this.syncPending = null;      // 盘上那份待上传内容的镜像
            this.syncClaim = null;
            this.syncConflict = null;     // { local, cloud, baseRevision }
            // 本机的**连接代次**：连接、清除连接时 +1。在飞的读/写响应发现自己
            // 发起时的代次已经变了就作废——「停止/切换后旧响应不许写回」靠它，
            // 与管理员侧的 privateEpoch 是同一个形状。
            this.syncConnEpoch = 0;
            // 首次身份探测期间暂停个人同步。restoreSession 在成功或失败后均解除等待，
            // 个人空间访问仍由设备令牌授权。
            this.identityPending = true;
            // 服务端说这台空间被停用 / 同步服务被总暂停时置上：停自动重试，等用户主动
            // 点「重试同步」或管理员恢复。不置的话会对着一个 403/503 无限退避。
            // 取值 `null`（没暂停）/ `'disabled'`（该空间被停用）/ `'paused'`（总暂停）：
            // 两种暂停的对话框文案不同，所以要记住是哪一种（见 applySyncHalt）。
            this.syncHalted = null;
            this.syncPollMs = SYNC_POLL_MS;
            // 仅在本次确认期间保留操作归属和已签发材料。
            this.syncResetAttempt = null;
            this.syncResetOperationId = null;
            this.syncResetTarget = null;
            this.syncUploadInFlight = false;
            this.syncUploadAgain = false; // 在途期间又有改动 → 完成后排下一轮
            this.syncUploadSettled = false; // 本次上传已确认 → 放下在途闩后再读一次
            // 最近一次确认上传成功时**内容**的指纹（见 syncPayloadKey）。「已同步」只在
            // 它等于当前内容指纹时成立——否则「本地刚改过」也会显示已同步（验收 6 禁止）。
            this.syncUploadedPayloadKey = null;
            this.syncDebounceTimer = null;
            this.syncMaxWaitTimer = null;
            this.syncRetryTimer = null;
            this.syncBackoffMs = 0;
            this.syncPollTimer = null;
            this.syncChecking = false;
            this.syncAdopting = false;    // 正在采用云端配置（这次保存不算「本地新改动」）
            this.syncChannel = null;
            this.syncTabId = null;
            // 管理员「站点」分区里的邀请码列表：缓存 + 「已渲染」闩锁。
            this.syncInvites = null;
            this.syncInvitesRendered = false;
            // 同步空间治理（#10）：列表/用量/策略三份缓存 + **独立的「已渲染」闩锁**。
            // ⚠️ 闩锁与邀请码那个**分开**：两者挂在同一个分区里，但加载时机与失败路径
            // 各自独立——共用一个闩锁会让「邀请码加载失败」顺带把空间列表钉在
            // 「加载中…」上（反之亦然）。
            this.syncSpaces = null;
            this.syncUsage = null;
            this.syncPolicy = null;
            this.syncSpacesRendered = false;
            // 「同步管理」tab 的筛选 / 分页 / 勾选状态。**留在内存里**：切走切回保留现场
            // （当前筛选、页码、勾选都在），面板重建时只复位上面那两只闩锁。
            this.syncInvitesFilter = { state: 'all', offset: 0, limit: SYNC_PAGE_SIZE };
            this.syncInvitePage = null;       // 服务端的 page（total/offset/limit）
            this.syncInviteCounts = null;     // 服务端的 counts（四种状态各几张）
            this.syncInviteBatch = null;      // 本次批量生成的结果：只在这一次显示
            this.syncInviteSelected = new Set();
            this.syncSpacesFilter = { q: '', state: 'all', sort: 'updated', offset: 0, limit: SYNC_PAGE_SIZE };
            this.syncSpacesPage = null;
            this.syncSpacesSelected = new Set();
            this.syncSpacesSearchTimer = null;   // 搜索输入的防抖定时器
            this.syncSpacesClamping = false;     // 页码越界回退只做一次，防止来回拉
            // 身份或策略代次。在飞的模块区渲染发现它变了就作废
            // （管理员那侧另有 privateEpoch 管登录态变化）。
            // 已挂载的模块 id。某模块离开启用集合时要通知它收掉自己的定时器。
            // 未启用模块被用户点开「展开配置」的那些 id。面板重建时清空，
            // 同一面板内的重渲染（探测/编辑/删除触发）保留——否则用户刚
            // 展开、卡片一刷新又收起来了。
            // 远程备份区块：配置缓存 + 「有没有渲染进当前这块 DOM」的闩锁。
            // 判据必须是后者。面板每次 openAdmin / 重渲染都会重建 #modalBody，
            this.editLayout = false;
            // 网格上一次渲染时是否处于编辑态。显式初始化而不是靠 undefined
            // 与 false 的隐式比较：syncEditLayoutUI 靠它判断「状态真的翻转了」，
            // 而 undefined !== false 成立纯属巧合。
            this._gridEditing = false;
            // 同一帧内多次纵向重排请求合并成一个（见 requestWidgetStack）。
            // 与 _gridEditing 同理显式初始化，不靠 undefined 的隐式比较。
            // 旧首页即时保存。新版编辑期内分类与设置共用本机草稿。
            this.homeSurface = this.gridSurface({
                getConfig: () => this.v3 && this.editLayout && this.localSettingsDraft || this.config,
                isEditing: () => this.editLayout,
                host: $('#grid'),
                changed: () => {
                    if (!this.v3 || !this.editLayout) return this.saveLocalNavigation();
                }
            });
            if (typeof this.initBookmarkIcons === 'function') this.initBookmarkIcons();
            this.init();
        }

        async ensureBookmarkIcons() {
            if (window.__pabuBasicHome) return;
            if (!window.BookmarkIconMethods) {
                if (!this._bookmarkIconsPromise) {
                    this._bookmarkIconsPromise = this.loadScript('bookmark-icons.js').then(() => {
                        applyBookmarkIconMethods();
                        if (typeof this.initBookmarkIcons === 'function') this.initBookmarkIcons();
                        for (const img of document.querySelectorAll('.bookmark-icon[data-icon-mode]')) {
                            if (img.dataset.iconMode === 'auto' && typeof this.bookmarkIconIsPrivate === 'function') {
                                try { if (this.bookmarkIconIsPrivate(new URL(img.dataset.bookmarkUrl))) img.dataset.iconMode = 'local'; } catch {}
                            }
                            if (this.bookmarkIconObserver) this.bookmarkIconObserver.observe(this.bookmarkIconObserverTarget(img));
                            else if (typeof this.queueBookmarkIcon === 'function') this.queueBookmarkIcon(img, 0);
                        }
                    }).catch(err => {
                        this._bookmarkIconsPromise = null;
                        throw err;
                    });
                }
                await this._bookmarkIconsPromise;
            }
            return window.BookmarkIconMethods;
        }

        // 按需加载一个 <script>。同一 src 只加载一次，失败时清除缓存以便重试。
        loadScript(src) {
            if (src === 'bookmark-icons.js' && homeVersion) src += homeVersion;
            if (!this._scriptPromises) this._scriptPromises = new Map();
            if (this._scriptPromises.has(src)) return this._scriptPromises.get(src);
            const promise = new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = this.shareOnly ? '/' + src : src;
                script.onload = resolve;
                script.onerror = () => {
                    this._scriptPromises.delete(src);
                    reject(new Error('加载失败: ' + src));
                };
                document.head.appendChild(script);
            });
            this._scriptPromises.set(src, promise);
            return promise;
        }

        canEditHome() {
            return this.guestEditing !== false || !!this.syncConnection || !!this.editLayout;
        }

        async toggleEditLayout() {
            if (!this.canEditHome()) return;
            if (this.themeStyleSaving) return;
            if (this.editLayout) return this.saveEditSession();
            return this.enterEditLayout();
        }

        enterEditLayout(isCurrent = () => true) {
            // 多个入口共用同一次等待，由当前面板决定是否进入编辑。
            if (!this.editOpening && !this.localPending) return this.openEditDraft();
            if (!this.editOpening) this.editOpening = this.waitForEditQueue();
            return this.editOpening.then(() => {
                if (!isCurrent()) return;
                return this.enterEditLayout(isCurrent);
            });
        }

        async waitForEditQueue() {
            try {
                // 等待期间可能追加引擎写入。让保存调用方先完成失败回滚。
                while (this.localPending) {
                    await this.localQueue;
                    await Promise.resolve();
                }
            } finally {
                this.editOpening = null;
            }
        }

        openEditDraft() {
            if (!this.canEditHome() || this.themeStyleSaving || this.localSettingsSaving || this.storagePaused) return;
            if (!this.editLayout) {
                this.editLayout = true;
                this.renderLocalSettings();
                this.syncEditLayoutUI();
            }
            return this.localSettingsDraft;
        }

        syncGuestEditEntry() {
            const editing = this.editLayout;
            const btn = $('#layoutBtn');
            if (btn) {
                btn.hidden = editing || !this.canEditHome();
                btn.setAttribute('aria-pressed', String(editing));
            }
            const manage = $('[data-manage-engines]');
            if (manage) manage.hidden = !this.canEditHome();
        }

        syncEditEntries() {
            const editing = this.editLayout;
            this.renderHomeThemeSwitcher();
            this.syncGuestEditEntry();
            const cancel = $('#localCancelBtn');
            if (cancel) cancel.hidden = !editing;
            const save = $('#localDoneBtn');
            if (save) {
                save.hidden = !editing;
                save.textContent = '保存配置';
                save.title = '保存导航设置并退出编辑';
            }
        }

        /**
         * 同步入口始终显示。
         */
        syncFooterEntries() {
            const syncSep = $('#syncSep');
            if (syncSep) syncSep.hidden = false;
            this.markSyncEntry();
        }

        syncEditLayoutUI() {
            const grid = $('#grid');
            const editing = this.editLayout;
            this.syncEditEntries();
            const tools = $('#localNavigationTools');
            if (tools) this.setLocalSettingsVisible(editing);
            const status = $('#localNavigationStatus');
            if (status) status.hidden = this.localStatusQuiet || (!editing && !this.localStatusError);
            const engine = $('#engineBtn');
            if (engine) {
                engine.disabled = editing;
                engine.title = editing ? '在下方设置默认搜索引擎' : '切换搜索引擎';
            }
            this.syncFooterEntries();
            if (grid) grid.classList.toggle('is-editing', editing);
            if (grid && this._gridEditing !== editing) { this._gridEditing = editing; this.renderGrid(); }
        }

        async saveEditSession() {
            if (this.localSettingsSaving) return;
            const editMode = this.localStore?.modeEpoch;
            this.localSettingsSaving = true;
            $('#localSettingsForm').inert = true;
            $('#grid').inert = true;
            $('#engineBtn').disabled = true;
            $('#localDoneBtn').disabled = true;
            $('#localSettingsError').hidden = true;
            this.setLocalStatus('正在保存到本机');
            try {
                await this.localQueue;
                const candidate = window.NavigationSchema.normalizeLegacy(this.localNavigationCandidate());
                window.NavigationSchema.validate(candidate);
                if (JSON.stringify(candidate) !== JSON.stringify(this.localSaved) || this.localError) {
                    if (!await this.saveLocalNavigation(candidate, false, null, editMode)) return;
                }
                this.setLocalStatus('仅保存在本机');
                this.config = candidate;
                this.applyTheme();
                this.render();
                this.localSettingsDraft = null;
                this.exitEditLayout();
                $('#layoutBtn').focus();
                this.showToast('导航设置已保存到本机');
            } catch (error) {
                $('#localSettingsError').textContent = error.message;
                $('#localSettingsError').hidden = false;
                this.setLocalDrawerOpen(true);
            } finally {
                this.localSettingsSaving = false;
                $('#localSettingsForm').inert = false;
                $('#grid').inert = false;
                $('#engineBtn').disabled = this.editLayout;
                $('#localDoneBtn').disabled = false;
                if (!$('#localSettingsError').hidden) $('#localSettingsError').focus();
            }
        }

        async cancelEditSession() {
            if (this.localSettingsSaving) return;
            if (this.localSettingsChanged() && !await this.confirmAction(this.v3 ? '放弃尚未保存的分类、书签和设置？' : '放弃尚未保存的导航设置？已保存的分类与链接调整会保留。', '取消设置')) return;
            this.localSettingsDraft = null;
            this.setLocalStatus(this.localError || '仅保存在本机', !!this.localError);
            this.exitEditLayout();
            $('#layoutBtn').focus();
            this.refreshLocalNavigation();
        }

        exitEditLayout() {
            this.homeSurface?.cancelGridDrag?.();
            this.editLayout = false;
            this.syncEditLayoutUI();
            $('#grid').querySelectorAll('.is-dragging, .drop-target').forEach(node => node.classList.remove('is-dragging', 'drop-target'));
        }

        setLocalStatus(message, error = false) {
            const status = $('#localNavigationStatus');
            if (status) {
                status.textContent = message;
                const quiet = !error && (message === '仅保存在本机' || message === '正在保存到本机');
                this.localStatusQuiet = quiet;
                status.hidden = quiet || (!this.editLayout && !error);
                this.localStatusError = error;
                status.dataset.state = error ? 'error' : '';
            }
            const tools = $('#localNavigationTools');
            if (tools) tools.dataset.state = error ? 'error' : '';
        }

        async refreshDefaultConfig() {
            // 短等超时后下次给发布更新一次完整的读取机会，避免慢网永久停留在旧副本。
            const key = 'pabu.v3.retryDefaults';
            let shortWait = false;
            if (this.v3) {
                try {
                    shortWait = !localStorage.getItem(key);
                    if (!shortWait) localStorage.removeItem(key);
                } catch {}
            }
            let timer;
            try {
                return await Promise.race([
                    window.__navPabuConfigPromise || API.get('/api/config'),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            if (shortWait) {
                                try { localStorage.setItem(key, '1'); } catch {}
                            }
                            reject(new Error('站点默认配置读取超时'));
                        }, shortWait ? 160 : 3000);
                    })
                ]);
            } finally {
                clearTimeout(timer);
            }
        }

        async applySiteDefaults(started) {
            const defaults = window.__pabuSiteDefaults;
            if (!defaults) return;
            let clock;
            if (this.v3 && this.localRevision > 0) {
                try { clock = localStorage.getItem('pabu.v3.siteClock'); } catch {}
            }
            let timer;
            // 偏好与导航共用启动时间，避免两次等待串行累加。
            const remaining = Math.max(0, 80 - (Date.now() - started));
            const current = await (clock === '0' || clock === '1' ? Promise.race([
                defaults, new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining); })
            ]) : defaults);
            clearTimeout(timer);
            // 只借用上次的时钟布局。访客编辑沿用本轮策略，迟到时不移动书签。
            this.guestEditing = current?.guestEditing ?? false;
            document.documentElement.dataset.showClock = String(current ? current.showClock : clock === '1');
            if (!current) defaults.then(value => {
                this.guestEditing = value.guestEditing;
                this.syncGuestEditEntry();
            });
        }

        async loadLocalNavigation() {
            const editing = () => this.editLayout || this.localPending || this.localError || this.localSettingsChanged() || this.syncConnection;
            if (editing()) return;
            this.storagePaused = true;
            let retired = false;
            if (window.LocalNavigation?.version !== 2) throw new Error('个人存储脚本版本不匹配');
            this.localStore = new window.LocalNavigation({
                version: 2,
                onModeChange: writable => {
                    if (!writable) {
                        this.syncVerified = null;
                        this.syncChecking = false;
                        this.stopSyncTimers();
                    } else if (this.syncConnection && !this.storagePaused && !document.hidden) {
                        this.watchPersonalPause();
                        this.onSyncOnline('visible').catch(() => {});
                    }
                },
                onBlocked: () => {
                    const loader = $('#loader');
                    loader.className = 'storage-notice';
                    loader.textContent = '正在等待旧标签页释放个人导航。请先保存或导出旧页草稿，再关闭旧页，本页将自动继续。';
                },
                onRetired: () => {
                    retired = true;
                    this.storagePaused = this.localUnavailable = true;
                    this.syncBusy = false;
                    this.syncResetAttempt?.posting?.abort();
                    this.syncResetAttempt?.reader?.abort();
                    this.stopSyncTimers();
                    this.localError = '存储版本已变化，保存和同步已暂停，请先导出当前输入。';
                    this.setLocalStatus(this.localError, true);
                }
            });
            this.localQueue = Promise.resolve();
            this.localPending = 0;
            const initialMode = this.localStore.modeEpoch;
            let record = await this.localStore.read();
            if (retired) return;
            this.storagePaused = false;
            if (record && editing()) return;
            if (record?.siteDefault === true) {
                try {
                    const latest = await this.refreshDefaultConfig();
                    window.NavigationSchema.normalizeLegacy(latest);
                    window.NavigationSchema.validate(latest);
                    if (editing()) return;
                    if (JSON.stringify(latest) !== JSON.stringify(record.config)) {
                        this.localStore.assertMode?.(initialMode);
                        record = await this.localStore.write(latest, record.revision, false, null, null, true);
                    }
                } catch {
                    // 离线、配置无效或其他标签已开始编辑时沿用磁盘记录。
                    try { record = await this.localStore.read() || record; }
                    catch { /* 二读中止时保留首次已校验的默认副本和版本。 */ }
                }
                if (editing()) return;
            }
            if (!record) {
                let siteDefault = true;
                const config = await (window.__navPabuConfigPromise || API.get('/api/config'));
                try { const legacy = localStorage.getItem(THEME_STORAGE_KEY); if (APPEARANCE_ORDER.includes(legacy)) { config.theme = legacy; siteDefault = false; } } catch (e) {}
                window.NavigationSchema.normalizeLegacy(config);
                window.NavigationSchema.validate(config);
                if (!this.localUnavailable) {
                    try {
                        this.localStore.assertMode?.(initialMode);
                        record = await this.localStore.write(config, 0, false, null, null, siteDefault);
                    }
                    catch (error) {
                        // 另一个首次访问标签页可能已经建立了副本。
                        try { record = await this.localStore.read(); }
                        catch { /* 保留页面草稿，重试写入时仍须核验零修订与连接。 */ }
                        if (retired) return;
                        if (!record) this.localError = '未能保存到本机：' + error.message + '。可导出导航，恢复空间后再次保存';
                    }
                }
                this.config = structuredClone(record?.config || config);
            } else this.config = structuredClone(record.config);
            if (record) { try { localStorage.removeItem(THEME_STORAGE_KEY); } catch (e) {} }
            this.localRevision = record?.revision || 0;
            this.localSaved = structuredClone(record?.config || this.config);
            this.updateLocalBackup(record);
        }

        saveLocalNavigation(config = this.config, undo = false, replacement = null, mode = this.localStore?.modeEpoch) {
            const candidate = window.NavigationSchema.normalizeLegacy(
                window.NavigationSchema.publicConfig(structuredClone(config))
            );
            // 图标保存期间，后续引擎选择的快照还带着未确认的图标值。
            const followsIcons = config === this.pendingIconConfig;
            const draft = (undo || replacement) && this.localDraftKey();
            const owner = this.syncRestoring && !this.startupSyncOwner ? null : this.syncContextSnapshot();
            this.localPending++;
            this.setLocalStatus('正在保存到本机');
            const task = this.localQueue.then(async () => {
                try {
                    if (this.localStore?.writeBlocked && this.localStore.worker?.controller) {
                        await this.localStore.checkMode(this.localStore.worker.controller);
                    }
                    this.localStore?.assertMode?.(mode);
                    if (this.localUnavailable) throw new Error('本地存储不可用，请导出导航保留副本');
                    if (!owner) throw new Error(this.syncError || '本机同步归属尚未确认，请保留输入并稍后重试保存');
                    if (replacement && replacement.revision !== this.localRevision) throw new Error('导航已变化，请重新预览');
                    // 比较记录此前写入失败时，先恢复裁决门槛，再允许新输入落盘。
                    if (!replacement && this.syncConflict && this.syncContextHeld(owner) && !this.syncConnection.comparison) {
                        const { cloud, baseRevision, updatedAt } = this.syncConflict;
                        const comparison = { ...cloud, revision: baseRevision, updatedAt, generation: owner.generation };
                        await this.persistSyncRecord({ connection: { ...this.syncConnection, comparison } });
                    }
                    if (followsIcons) candidate.showBookmarkIcons = this.localSaved.showBookmarkIcons;
                    this.localStore.assertMode?.(mode);
                    const record = await this.localStore.write(candidate, this.localRevision, undo, replacement, owner);
                    if (this.storagePaused) return false;
                    this.updateLocalBackup(record);
                    this.localRevision = record.revision;
                    this.localSaved = structuredClone(record.config);
                    this.localError = null;
                    if (this.orphanDiscarded) {
                        this.orphanDiscarded = false;
                        this.updateNavigationRecovery();
                    }
                    if (undo || replacement) {
                        this.config = structuredClone(record.config);
                        this.applyTheme();
                        this.render();
                        if (this.editLayout && draft === this.localDraftKey()) this.renderLocalSettings();
                    }
                    this.localChannel?.postMessage(record.revision);
                    this.setLocalStatus('仅保存在本机');
                    // 同步的唯一触发点：**本地真的落盘之后**才排上传。
                    // 挂在编辑动作里会散成很多处，且会在没保存成功时就发出去。
                    if (replacement?.cloud) {
                        const cloud = replacement.cloud;
                        this.syncRecordRevision = replacement.syncRevision + 1;
                        if (replacement.equalKey) {
                            this.syncConnection = { ...this.syncConnection, revision: cloud.revision };
                            this.syncUploadedPayloadKey = replacement.equalKey;
                            this.setSyncStatus('synced');
                        } else {
                            this.syncConnection = { ...this.syncConnection, comparison: cloud };
                            this.syncConflict = {
                                local: this.syncPayload(), cloud: { config: cloud.config, modules: cloud.modules },
                                baseRevision: cloud.revision, updatedAt: cloud.updatedAt
                            };
                            this.setSyncStatus('conflict');
                        }
                        this.notifySyncPeers('replaced');
                    } else if (!replacement) {
                        if (this.syncConflict && this.syncContextHeld(owner)) {
                            this.syncConflict.local = this.syncPayload(this.localSaved);
                            this.renderSyncDialog();
                        }
                        this.markSyncDirty();
                    }
                    return true;
                } catch (error) {
                    if (this.storagePaused) return false;
                    this.localError = '未能保存到本机：' + error.message;
                    if (error.code === 'conflict') $('#localAdoptBtn').hidden = false;
                    this.setLocalStatus(this.localError, true);
                    this.showToast(this.localError, 'error', 8000);
                    return false;
                } finally { this.localPending--; }
            });
            this.localQueue = task;
            return task;
        }

        localDraftFields() {
            return this.v3 ? [...LOCAL_SETTINGS_FIELDS, 'categories'] : LOCAL_SETTINGS_FIELDS;
        }

        localDraftKey() {
            return JSON.stringify([this.editLayout, ...this.localDraftFields().map(key => this.localSettingsDraft?.[key])]);
        }

        async refreshLocalNavigation(adopt = false, draft = this.localDraftKey()) {
            if (this.localPending) return;
            try {
                const record = await this.localStore.read();
                if (this.storagePaused || this.localPending || !record || record.revision <= this.localRevision) return;
                if (adopt && draft !== this.localDraftKey()) {
                    this.setLocalStatus('设置已变化，当前输入已保留，请重新确认采用。', true);
                    return;
                }
                if (!adopt && (this.editLayout || this.localSettingsChanged() || $('.ui-dialog-overlay') || this.localError)) {
                    this.setLocalStatus('其他标签页已修改导航，当前输入已保留。请先导出或采用其他标签页版本。', true);
                    $('#localAdoptBtn').hidden = false;
                    return;
                }
                this.localRevision = record.revision;
                this.updateLocalBackup(record);
                this.localSaved = structuredClone(record.config);
                this.config = structuredClone(record.config);
                this.localError = null;
                $('#localAdoptBtn').hidden = true;
                if (this.syncConflict) {
                    this.syncConflict.local = this.syncPayload(this.localSaved);
                    this.renderSyncDialog();
                }
                this.applyTheme(); this.render();
                if (adopt) {
                    this.localSettingsDraft = null;
                    this.exitEditLayout();
                }
                this.setLocalStatus('仅保存在本机');
            } catch (error) { this.setLocalStatus('无法读取本地导航：' + error.message, true); }
        }

        downloadNavigation(text, type, filename) {
            const blob = new Blob([text], { type });
            if (blob.size > NAVIGATION_FILE_LIMIT) {
                filename = filename.replace(/\.(json|html)$/, '.archive.$1');
                this.showToast('文件超过 1 MiB，仅作存档。请保留原件，精简副本后再导入。', 'error', 10000);
            }
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        exportLocalNavigation(checkpoint = null) {
            const config = window.NavigationSchema.publicConfig(checkpoint?.config || this.localNavigationCandidate());
            const data = { schemaVersion: 1, config };
            if (checkpoint) Object.assign(data, { direction: 'local', savedAt: checkpoint.savedAt });
            this.downloadNavigation(JSON.stringify(data), 'application/json',
                checkpoint ? 'pabu-local-recovery.json' : 'pabu-navigation.json');
        }

        navigationCounts(config) {
            const links = config.categories.reduce((total, group) => total + group.bookmarks.length, 0);
            return `${config.categories.length} 个分类，${links} 个书签，${config.searchEngines.length} 个引擎`;
        }

        updateLocalBackup(record) {
            this.localCheckpoint = record?.checkpoint || null;
            this.localPrevious = record?.previous || null;
            $('#localUndoBtn').disabled = !this.localPrevious;
            $('#localCheckpoint').hidden = !this.localCheckpoint;
            $('#localCheckpointInfo').textContent = this.localCheckpoint ? this.checkpointLabel(this.localCheckpoint) : '';
        }

        checkpointLabel(point) {
            return '本机恢复点 · ' + new Date(point.savedAt).toLocaleString('zh-CN') + ' · ' + this.navigationCounts(point.config);
        }

        async previewLocalChange(config, revision, title, detail = '', undo = false, readSite = null) {
            window.NavigationSchema.normalizeLegacy(config);
            window.NavigationSchema.validate(config);
            if (this.localPending || revision !== this.localRevision) throw new Error('导航已变化，请重新预览');
            if ($('.ui-dialog-overlay')) throw new Error('请先关闭当前对话框');
            const draft = this.localDraftKey();
            const point = undo ? null : this.localCheckpoint;
            const connection = this.syncConnection;
            const replacement = {
                revision, spaceId: connection?.spaceId || null, epoch: this.syncConnEpoch || 0,
                syncRevision: this.syncRecordRevision, cloud: null
            };
            const lines = [
                detail, ...(this.v3 ? [] : ['当前  ' + this.navigationCounts(this.localSaved), '操作后  ' + this.navigationCounts(config)]),
                this.localSettingsChanged() ? '未保存的设置将被替换，请先导出需要保留的草稿。' : '',
                undo ? '只撤销最近一次修改，本机恢复点不变。' : '会将当前已保存的导航保留为本机恢复点，并清空普通撤销。',
                point ? '将更新以下恢复点，可先下载旧版本。\n' + this.checkpointLabel(point) : '',
                connection ? '完成后需在同步中重新核对云端，不会直接上传。' : ''
            ];
            for (;;) {
                if (!await this.showUiDialog({
                    title, message: lines.filter(Boolean).join('\n'), preview: config, previewLabel: '查看操作后的书签',
                    compareWith: this.v3 ? this.localSaved : null,
                    checkpoint: point, confirmText: undo ? '确认撤销' : '确认' + title, danger: true
                })) return;
                if (!readSite) break;
                const latest = await readSite();
                window.NavigationSchema.normalizeLegacy(latest);
                window.NavigationSchema.validate(latest);
                const saved = await this.localStore.read();
                if (saved?.revision !== revision || this.localPending || revision !== this.localRevision || draft !== this.localDraftKey() ||
                    this.syncConnection !== connection || $('.ui-dialog-overlay')) {
                    throw new Error('导航、设置或同步状态已变化，请重新预览');
                }
                // 公开配置接口以整份正文标识版本，始终只写入用户确认过的预览。
                if (JSON.stringify(latest) === JSON.stringify(config)) break;
                config = latest;
                lines[0] = '站点默认导航已更新，请核对新预览后重新确认。';
            }
            if (connection) {
                if (!this.canRunOrdinarySync() || this.syncBusy || this.syncHalted || this.syncPending ||
                    this.syncUploadInFlight || this.syncConflict || this.syncConnection !== connection) {
                    throw new Error('请先完成当前同步，再重新预览');
                }
                const network = this.syncNetworkGuard();
                const cloud = await this.fetchSyncCloud(null, network);
                network.check();
                replacement.network = network;
                window.NavigationSchema.validate(cloud.config);
                const modules = this.localModulePayload();
                if (this.syncContentEqual(config, cloud.config, modules, cloud.modules)) {
                    replacement.equalKey = this.syncPayloadKey({ config: window.NavigationSchema.publicConfig(config), modules });
                }
                replacement.cloud = { config: cloud.config, modules: cloud.modules || {}, revision: cloud.revision, updatedAt: cloud.updatedAt };
            }
            if (this.localPending || revision !== this.localRevision || this.syncConnection !== connection || draft !== this.localDraftKey()) {
                throw new Error('导航、设置或同步状态已变化，请重新预览');
            }
            if (await this.saveLocalNavigation(config, undo, replacement)) {
                this.showToast(connection && !replacement.equalKey ? '本机已更新，请在同步中核对云端' : '已更新本机导航');
            }
        }

        async importLocalNavigation(file) {
            if (!file) return;
            const revision = this.localRevision;
            try {
                if (file.size > NAVIGATION_FILE_LIMIT) throw new Error('配置超过 1 MiB');
                const text = await file.text();
                if (/\.html?$/i.test(file.name) || file.type === 'text/html') {
                    await import('./bookmark-backup.js');
                    const { config, added, invalid, duplicates } = window.BookmarkBackup.mergeHtml(text, this.localSaved);
                    const summary = `新增 ${added}，无效 ${invalid}，重复 ${duplicates}`;
                    if (!added) { this.showToast('没有可合并的书签。' + summary, invalid ? 'warning' : 'info'); return; }
                    await this.previewLocalChange(config, revision, '合并书签', summary);
                    return;
                }
                let data;
                try { data = JSON.parse(text); }
                catch { throw new Error('无法读取 JSON，请检查文件格式或重新导出备份'); }
                if (data?.schemaVersion !== 1 || !data.config || typeof data.config !== 'object' || Array.isArray(data.config) || Object.keys(data).some(k => !['schemaVersion', 'config', 'direction', 'savedAt', 'modules'].includes(k))) {
                    throw new Error('配置文件版本或字段无效');
                }
                const config = window.NavigationSchema.normalizeLegacy(window.NavigationSchema.publicConfig(data.config));
                if (Array.isArray(config.searchEngines) && config.searchEngines.length && !config.searchEngines.some(e => e.id === config.searchEngine)) config.searchEngine = config.searchEngines[0].id;
                let detail = '';
                if ('direction' in data || 'savedAt' in data) {
                    if (!['local', 'cloud'].includes(data.direction) || !Number.isSafeInteger(data.savedAt) || data.savedAt <= 0 || data.savedAt > 8640000000000000) throw new Error('恢复包来源或时间无效');
                    detail = (data.direction === 'cloud' ? '云端' : '本机') + '副本 · ' + new Date(data.savedAt).toLocaleString('zh-CN');
                }
                await this.previewLocalChange(config, revision, '导入导航', detail);
            } catch (error) { this.showToast('导入失败：' + error.message, 'error'); }
        }

        async resetLocalNavigation() {
            const revision = this.localRevision;
            try {
                const readSite = () => API.get('/api/config', { cache: 'no-store' });
                const config = this.v3 ? await readSite() : await API.get('/api/config');
                await this.previewLocalChange(config, revision, '恢复站点默认', '', false, this.v3 ? readSite : null);
            } catch (error) { this.showToast('重置失败，原导航已保留：' + error.message, 'error'); }
        }

        localNavigationCandidate() {
            const candidate = window.NavigationSchema.publicConfig(structuredClone(this.config));
            if (this.localSettingsDraft) {
                for (const key of this.localDraftFields()) candidate[key] = structuredClone(this.localSettingsDraft[key]);
                for (const engine of candidate.searchEngines) {
                    if (engine.url.endsWith('{q}')) engine.url = engine.url.slice(0, -3);
                }
            }
            return candidate;
        }

        // ==================== 普通口令云端空间 ====================
        //
        // 与管理员那套（服务端管理员配置 + 会话）完全独立：这里的凭据是**用户
        // 自设的口令**派生出的连接证明 + 签发下来的设备令牌，普通访客无需登录。
        //
        // 三条不能改坏的约定（都在用例里钉着）：
        //   1. 口令**只**在内存里，且只在这一次流程内（this.syncProof）。
        //      不写 IndexedDB、不写 localStorage、不回显到任何 DOM 值里。
        //   2. 设备令牌落 IndexedDB（同库第三个键），**先写成功再置「已连接」**——
        //      反过来的话，存储失败时用户会看到已连接，下次打开却是未连接。
        //   3. 两个替换方向都要先留下被替换的那一份（this.syncRecovery），
        //      且上传方向基于检查时拿到的 revision，冲突就回来重选。

        /** 口令校验：6–128 个 **Unicode 码点**，不裁空格、不归一化，全空白拒绝。 */
        validateSyncPassphrase(value) {
            if (typeof value !== 'string' || value.length === 0) return { ok: false, reason: '请输入口令' };
            // Array.from 按码点迭代：emoji（代理对）与带组合符的字符都算 1 个。
            // 用 value.length 会把它算成 2，于是「6 个字符」在中文/emoji 下会误判。
            const points = Array.from(value).length;
            if (!/\S/u.test(value)) return { ok: false, reason: '口令不能全是空白字符' };
            if (points < SYNC_PASSPHRASE_MIN) return { ok: false, reason: `口令至少 ${SYNC_PASSPHRASE_MIN} 个字符` };
            if (points > SYNC_PASSPHRASE_MAX) return { ok: false, reason: `口令最多 ${SYNC_PASSPHRASE_MAX} 个字符` };
            return { ok: true };
        }

        /**
         * 口令 → 连接证明（64 位十六进制）。
         *
         * 标签里同时带**用途**（space-connect）和**版本**（v1）：换用途或换版本就是
         * 换标签，同一个口令算出来的证明不同，服务端因此定位不到旧空间——不需要
         * 额外的命名空间字段。标签必须与 lib/sync-store.js 的 CONNECT_LABEL 逐字一致。
         *
         * 需要安全上下文（HTTPS 或 localhost）：纯 http 的局域网访问下
         * `crypto.subtle` 不存在，这里明确报错而不是退回明文。
         */
        async deriveSyncProof(passphrase) {
            if (!window.crypto || !window.crypto.subtle) throw new Error('当前访问方式无法安全派生口令，请通过 HTTPS 或 localhost 访问');
            const bytes = new TextEncoder().encode(`${CONNECT_LABEL}\u0000${passphrase}`);
            const digest = await window.crypto.subtle.digest('SHA-256', bytes);
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        }

        // ---- 管理员：同步管理 · 邀请码 ----
        //
        // 四个动作：批量生成、列出（状态筛选 + 分页 + 计数）、单张撤销、批量撤销。
        // 列表**只显示提示（前 4 位）**：库里存的是哈希，完整码只在生成的响应里出现
        // 一次（`#syncInviteBatch` 那块结果区），离开这一页就再也看不到。

        /** 邀请码列表的查询串：只带非默认值，「全部 / 第 1 页」的 URL 最短。 */
        syncInvitesQuery() {
            const filter = this.syncInvitesFilter || { state: 'all', offset: 0, limit: SYNC_PAGE_SIZE };
            const params = [];
            if (filter.state && filter.state !== 'all') params.push(`state=${encodeURIComponent(filter.state)}`);
            if (filter.offset > 0) params.push(`offset=${filter.offset}`);
            params.push(`limit=${filter.limit || SYNC_PAGE_SIZE}`);
            return `?${params.join('&')}`;
        }

        /**
         * 拉一页邀请码并重画。
         *
         * ⚠️ **一条 GET**：筛选项、页码、计数、列表全来自这一个响应。分成几条的话，
         * 每切一次筛选都要多打几条管理接口，而管理桶只有 30 次/分钟（本仓库已经
         * 因为「渲染里顺手预取」撞过 429）。
         */
        async renderSyncInvites(clamp = true) {
            const epoch = this.privateEpoch;
            const list = $('#syncInviteList');
            if (!list) return;
            const request = this.invitesRequest = { blocked: true };
            list.innerHTML = '<p role="status">正在读取邀请码…</p>';
            this.updateSyncInviteBulk();
            try {
                const url = '/api/admin/sync-invites' + this.syncInvitesQuery();
                const data = await API.get(url);
                if (epoch !== this.privateEpoch || request !== this.invitesRequest) return;
                this.syncInvites = data.invites || [];
                this.syncInvitePage = data.page || { total: this.syncInvites.length, offset: 0, limit: SYNC_PAGE_SIZE };
                const {offset,limit,total} = this.syncInvitePage;
                if (clamp && offset > 0 && offset >= total) {
                    this.syncInvitesFilter.offset = Math.max(0, (Math.ceil(total / limit) - 1) * limit);
                    return this.renderSyncInvites(false);
                }
                const visible = new Set(this.syncInvites.filter(i => i.state === 'unused').map(i => String(i.id)));
                for (const id of this.syncInviteSelected) if (!visible.has(id)) this.syncInviteSelected.delete(id);
                this.syncInviteCounts = data.counts || null;
                request.blocked = false;
                this.syncInvitesRendered = true;
                this.paintSyncInvites();
                this.paintSyncInviteBatch();
                return true;
            } catch (error) {
                if (epoch !== this.privateEpoch || request !== this.invitesRequest) return;
                this.syncInvitesRendered = false;
                this.syncInviteSelected.clear();
                this.updateSyncInviteBulk();
                list.innerHTML = `<p class="fav-hint">邀请码读取失败：${this.esc(error.message)}</p>
                    <button type="button" class="btn btn-sm" data-action="retry-invites">重试</button>`;
            }
        }

        /** 邀请码列表 + 计数行 + 分页（**不发请求**）。 */
        paintSyncInvites() {
            const list = $('#syncInviteList');
            const page = this.syncInvitePage || { total: 0, offset: 0, limit: SYNC_PAGE_SIZE };
            const counts = this.syncInviteCounts;
            const countRow = $('#syncInviteCounts');
            if (countRow) {
                // 计数行说的是**全实例**的四个数（服务端的 counts），不是本页——
                // 否则「已使用 0 张」会在翻到第 2 页时凭空变出来。
                countRow.textContent = counts
                    ? `未使用 ${counts.unused} 张 · 已使用 ${counts.used} 张 · 已过期 ${counts.expired} 张 · 已撤销 ${counts.revoked} 张`
                    : '';
            }
            const pager = $('#syncInvitePager');
            if (pager) {
                const perPage = page.limit || SYNC_PAGE_SIZE;
                // 一页装得下就不画上一页/下一页：只有几张码时那行是纯噪音。
                pager.hidden = page.total <= perPage;
                pager.innerHTML = `<button type="button" class="btn btn-sm" data-action="invites-prev" ${page.offset <= 0 ? 'disabled' : ''}>上一页</button>
                    <span class="sync-pager-page">第 ${Math.floor(page.offset / perPage) + 1} / ${Math.max(1, Math.ceil(page.total / perPage))} 页</span>
                    <button type="button" class="btn btn-sm" data-action="invites-next" ${page.offset + perPage >= page.total ? 'disabled' : ''}>下一页</button>`;
            }
            if (!list) return;
            const invites = this.syncInvites || [];
            if (!invites.length) {
                const filtered = this.syncInvitesFilter && this.syncInvitesFilter.state !== 'all';
                list.innerHTML = `<p class="fav-hint">${filtered ? '这个状态下没有邀请码。' : '还没有邀请码。生成一批发给要创建空间的人。'}</p>`;
                this.updateSyncInviteBulk();
                return;
            }
            list.innerHTML = invites.map(invite => {
                const stale = invite.revoked || invite.expired || invite.used;
                const state = invite.used ? `已使用 ${this.esc(this.syncRelTime(invite.usedAt))}`
                    : invite.revoked ? '已撤销'
                        : invite.expired ? '已过期'
                            : `有效至 ${this.esc(new Date(invite.expiresAt).toLocaleString())}`;
                const action = stale ? ''
                    : `<button type="button" class="btn btn-sm" data-action="revoke-invite" data-id="${this.esc(invite.id)}">撤销</button>`;
                // 只有**未使用且未过期**的能批量撤销（服务端的 WHERE 也是这个判据），
                // 其余行的复选框直接禁用——点得动却撤不掉是最糟的一种界面。
                const selectable = invite.state === 'unused';
                return `<div class="sync-invite-row${stale ? ' is-stale' : ''}">
                    <input type="checkbox" data-select-invite="${this.esc(invite.id)}" aria-label="选择邀请码 ${this.esc(invite.hint)}" ${selectable ? '' : 'disabled'} ${this.syncInviteSelected.has(String(invite.id)) ? 'checked' : ''}>
                    <code>${this.esc(invite.hint)}-····-…</code>
                    <span>${this.esc(invite.note || "")}</span><span class="sync-invite-state">${state}</span>${action}
                </div>`;
            }).join('');
            this.updateSyncInviteBulk();
        }

        /** 勾选一张邀请码（复选框的 change 事件，走委托）。 */
        toggleSyncInviteSelection(id, checked) {
            if (this.invitesRequest?.blocked) return;
            const key = String(id || '');
            if (!key) return;
            if (checked && !this.syncInvites?.some(row => String(row.id) === key && row.state === 'unused')) return;
            if (checked) this.syncInviteSelected.add(key); else this.syncInviteSelected.delete(key);
            this.updateSyncInviteBulk();
        }

        /** 「撤销选中」按钮：选中 0 张时禁用，并说出选了几张。 */
        updateSyncInviteBulk() {
            const button = $('#revokeSelectedInvites');
            if (!button) return;
            const count = this.syncInviteSelected.size;
            button.disabled = count === 0 || !!this.invitesRequest?.blocked;
            button.textContent = count ? `撤销选中（${count}）` : '撤销选中';
        }

        /**
         * 本次要生成的张数：下拉的预设值，或「自定义…」输入框里的数字。
         *
         * 上限 (`SYNC_INVITE_BATCH_MAX` = 20) **在界面就拦**并说清为什么——让用户
         * 按一次得到一个说明，比让接口回 400 再由 toast 转述要好（也更早知道
         * 该分几次）。真正的判据仍在服务端：这里挡不住 curl。
         */
        syncInviteBatchCount() {
            const select = $('#syncInviteCount');
            const custom = $('#syncInviteCustomCount');
            const preset = select ? select.value : '10';
            const raw = preset === 'custom' ? (custom ? custom.value : '') : preset;
            const count = Number(String(raw).trim());
            if (!Number.isInteger(count) || count < 1) {
                return { ok: false, reason: `请填写要生成的张数（1–${SYNC_INVITE_BATCH_MAX}）` };
            }
            if (count > SYNC_INVITE_BATCH_MAX) {
                return { ok: false, reason: `单次最多生成 ${SYNC_INVITE_BATCH_MAX} 张，请分几次生成` };
            }
            return { ok: true, count };
        }

        /** 结果区/工具栏里的错误行（就地说明，不用 toast——用户要能边看边改）。 */
        showSyncInviteError(message) {
            const host = $('#syncInviteError');
            if (!host) return;
            host.textContent = message || '';
            host.hidden = !message;
        }

        /** 批量生成。码只出现在响应里一次，所以结果区必须当场把它画出来。 */
        async createSyncInvites(single = false) {
            const epoch = this.privateEpoch;
            const target = single ? { ok: true, count: 1 } : this.syncInviteBatchCount();
            if (!target.ok) { this.showSyncInviteError(target.reason); return; }
            const button = single ? $('#createSingleInviteBtn') : $('#createInviteBtn');
            const buttons = [$('#createSingleInviteBtn'), $('#createInviteBtn')];
            if (buttons.some(item => item && item.disabled)) return;
            this.clearInviteDisplay();
            const view = this.inviteView;
            buttons.forEach(item => { if (item) item.disabled = true; });
            this.showSyncInviteError('');
            if (button) { button.disabled = true; button.textContent = '生成中…'; }
            try {
                const result = await API.post('/api/admin/sync-invites/batch', { count: target.count, note: $('#syncInviteNote').value.trim() });
                if (epoch !== this.privateEpoch) return;
                // 列表可能先于签发回执显示新记录。撤销开始后该批明文即停止交付。
                if (view !== this.inviteView || view.revoking) {
                    this.syncInvitesRendered = false;
                    this.showToast('邀请码已签发，展示状态已变化，明文已清除。请核对列表并撤销未交付的邀请。', 'error');
                    if (this.adminTab === 'invites') await this.renderSyncInvites();
                    return;
                }
                this.syncInviteBatch = result.invites || [];
                this.paintSyncInviteBatch();
                // 新码排在最前：回到第一页重新拉一次。列表里的每一行只有 hint，
                // 靠它核对不了「刚生成的这批」，所以结果区才是唯一的交付物。
                this.syncInvitesFilter.offset = 0;
                await this.renderSyncInvites();
                if (epoch !== this.privateEpoch || view !== this.inviteView) return;
                this.showToast(`已生成 ${this.syncInviteBatch.length} 张邀请码`);
            } catch (error) {
                if (epoch !== this.privateEpoch || view !== this.inviteView) return;
                this.showSyncInviteError('签发结果未确认，请核对列表并撤销未交付的邀请。' + error.message);
            } finally {
                buttons.forEach(item => { if (item) item.disabled = false; });
                if (button) button.textContent = single ? '单个生成' : '批量生成';
            }
        }

        beginInviteRevocation(view) {
            // 签发回执缺少记录 ID，确认撤销时整批停止交付，保留随后签发的独立批次。
            if (view !== this.inviteView) return;
            if (view) view.revoking = true;
            if (this.syncInviteBatch) this.clearInviteDisplay();
        }

        clearInviteDisplay() {
            this.inviteView = {};
            this.syncInviteBatch = null;
            this.paintSyncInviteBatch();
        }

        /** 本次生成的结果区：只显示这一次（面板重建即清空，见 renderAdminPanel）。 */
        paintSyncInviteBatch() {
            const host = $('#syncInviteBatch');
            if (!host) return;
            const batch = this.syncInviteBatch || [];
            if (!batch.length) { host.hidden = true; host.innerHTML = ''; return; }
            host.hidden = false;
            host.innerHTML = `<p class="sync-banner">本次生成 <strong>${batch.length}</strong> 张。现在复制或下载，离开分区或再次生成后无法再查看。</p>
                <div class="sync-toolbar">
                    <button type="button" class="btn btn-sm" data-action="copy-invite-batch">复制全部</button>
                    <button type="button" class="btn btn-sm" data-action="download-invite-batch">下载 .txt</button>
                    <button type="button" class="btn btn-sm" data-action="clear-invite-batch">清除明文</button>
                </div>
                <div class="sync-codes">${batch.map(invite => `<div class="sync-code"><code>${this.esc(invite.code)}</code><small>${this.esc(new Date(invite.expiresAt).toLocaleString())} 到期</small></div>`).join('')}</div>`;
        }

        /** 纯文本形状（复制与下载共用一份）：每行「码 + 到期时间」。 */
        syncInviteBatchText() {
            const batch = this.syncInviteBatch || [];
            if (!batch.length) return '';
            const head = `Pabu 同步空间邀请码（${batch.length} 张，48 小时内有效，每张只能创建一个空间）`;
            return [head, ...batch.map(invite => `${invite.code}\t${new Date(invite.expiresAt).toLocaleString()} 到期`)].join('\n');
        }

        async copySyncInviteBatch() {
            const batch = this.syncInviteBatch;
            const text = this.syncInviteBatchText();
            if (!text) return;
            try {
                if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('当前浏览器不允许写入剪贴板');
                await navigator.clipboard.writeText(text);
                if (batch === this.syncInviteBatch) this.showToast('已复制全部邀请码');
            } catch (error) {
                if (batch === this.syncInviteBatch) this.showToast('复制失败，请手动选中文本：' + error.message, 'error');
            }
        }

        downloadSyncInviteBatch() {
            const text = this.syncInviteBatchText();
            if (!text) return;
            const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `sync-invites-${new Date().toISOString().slice(0, 10)}.txt`;
            document.body.appendChild(link);
            link.click();
            link.remove();
            // 立刻 revoke 会让部分浏览器在下载开始前就丢掉 blob，下一拍再回收。
            setTimeout(() => URL.revokeObjectURL(url), 0);
            this.showToast('已发起邀请码文件下载');
        }

        /**
         * 批量撤销选中的邀请码。
         *
         * 只撤「未使用且未过期」的那几张——判据在服务端的 WHERE 里（先查后写会在
         * 两个管理员同时点的时候漏判），界面这里只保证**送上去的是选中的 id**，
         * 并把服务端回的**实际改动行数**说出来，而不是「选了几张就说撤了几张」。
         */
        async revokeSelectedInvites() {
            const query = this.invitesRequest;
            if (query?.blocked) return;
            const epoch = this.privateEpoch;
            const view = this.inviteView;
            const ids = [...this.syncInviteSelected];
            if (!ids.length) return;
            if (!await this.confirmAction(`撤销选中的 ${ids.length} 张邀请码？只有尚未使用、尚未过期的会被撤销。`, '撤销邀请码', true, '确认撤销')) return;
            if (query !== this.invitesRequest || epoch !== this.privateEpoch || ids.some(id => !this.syncInviteSelected.has(id))) return;
            this.beginInviteRevocation(view);
            const button = $('#revokeSelectedInvites');
            if (button) button.disabled = true;
            try {
                const result = await API.post('/api/admin/sync-invites/revoke', { ids });
                if (epoch !== this.privateEpoch) return;
                if (query === this.invitesRequest) this.syncInviteSelected.clear();
                await this.renderSyncInvites();
                if (epoch !== this.privateEpoch) return;
                const revoked = Number(result && result.revoked) || 0;
                this.showToast(revoked === ids.length
                    ? `已撤销 ${revoked} 张邀请码`
                    : `已撤销 ${revoked} 张（其余 ${ids.length - revoked} 张状态已变化）`);
            } catch (error) {
                if (epoch === this.privateEpoch) this.showToast('批量撤销结果未确认，请重新读取列表核对。' + error.message, 'error');
            } finally {
                if (epoch === this.privateEpoch) this.updateSyncInviteBulk();
            }
        }

        /** 单张撤销（既有能力保留）：列表每行那个「撤销」。 */
        async revokeSyncInvite(id) {
            const query = this.invitesRequest;
            if (query?.blocked) return;
            const epoch = this.privateEpoch;
            const view = this.inviteView;
            const invite = this.syncInvites?.find(item => String(item.id) === id && item.state === 'unused');
            if (!invite || !await this.confirmAction(`撤销邀请码 ${invite.hint}？此操作无法撤销。`, '撤销邀请码', true, '确认撤销')) return;
            if (query !== this.invitesRequest || epoch !== this.privateEpoch || !this.syncInvites.includes(invite)) return;
            this.beginInviteRevocation(view);
            try {
                await API.post(`/api/admin/sync-invites/${encodeURIComponent(id)}/revoke`, {});
                if (epoch !== this.privateEpoch) return;
                if (query === this.invitesRequest) this.syncInviteSelected.delete(String(id));
                const refreshed = await this.renderSyncInvites();
                if (epoch !== this.privateEpoch) return;
                const state = refreshed && this.syncInvites.find(row => String(row.id) === id)?.state;
                if (state === 'used') this.showToast('邀请码已使用，请核对已创建的同步空间', 'error');
                else if (state === 'revoked') this.showToast('邀请码已撤销');
                else this.showToast('撤销请求已处理，请在全部邀请码中核对最终状态');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.showToast('撤销结果未确认，请重新读取列表核对。' + error.message, 'error');
            }
        }

        // ---- 管理员：同步管理的空间治理 ----
        //
        // 三条纪律，与邀请码那一块同款：
        //   ① **只显示非敏感项**（标识、状态、体积、版本、代次、活跃设备数、时间）。
        //      服务端就不回正文与凭据（见 `listSpaces`），所以这里也没有可泄露的东西
        //      ——界面上不显示某样东西，不构成权限边界，边界在服务端。
        //   ② **`syncSpacesRendered` 闩锁**：面板每次
        //      重建 DOM，#syncSpacesList 是一个新的「加载中…」节点，而配置缓存还在
        //      内存里。拿「数据在不在内存」当判据的话，展开/重渲染时条件为假、
        //      不发请求，占位符永远留在页面上。
        //   ③ **重渲染只重画，不重复拉接口**：每次配置保存引起的重渲染都会再打一次
        //      管理接口，攒进同一个限流桶（邀请码那块踩过，这里有断言钉着）。

        /** 空间列表的查询串：只带非默认值，「全部状态 / 最近更新 / 第 1 页」的 URL 最短。 */
        syncSpacesQuery() {
            const filter = this.syncSpacesFilter || { q: '', state: 'all', sort: 'updated', offset: 0, limit: SYNC_PAGE_SIZE };
            const params = [];
            if (filter.q) params.push(`q=${encodeURIComponent(filter.q)}`);
            if (filter.state && filter.state !== 'all') params.push(`state=${encodeURIComponent(filter.state)}`);
            if (filter.sort && filter.sort !== 'updated') params.push(`sort=${encodeURIComponent(filter.sort)}`);
            if (filter.offset > 0) params.push(`offset=${filter.offset}`);
            params.push(`limit=${filter.limit || SYNC_PAGE_SIZE}`);
            return `?${params.join('&')}`;
        }

        beginSpaceQuery() {
            const request = this.spacesRequest = { blocked: true };
            $('#syncSpacesList').innerHTML = '<p role="status">正在读取空间…</p>';
            this.paintSyncSpacesBulk();
            return request;
        }

        async renderSyncSpaces() {
            const epoch = this.privateEpoch;
            const list = $('#syncSpacesList');
            if (!list) return;
            const request = this.beginSpaceQuery();
            const version = this.policyVersion;
            try {
                // 列表、策略、用量都在**同一个响应**里（服务端一次查全）：面板每打开一次
                // 就会重画这三块，分成几条 GET 等于每次打开多打几条管理接口，而管理桶
                // 只有 30 次/分钟——本仓库已经因为「渲染里顺手预取」撞过 429。
                const url = '/api/admin/sync-spaces' + this.syncSpacesQuery();
                const data = await API.get(url);
                if (epoch !== this.privateEpoch || request !== this.spacesRequest) return;
                this.syncUsage = data.usage;
                if (version === this.policyVersion) this.acceptSyncPolicy(data.settings);
                if (!validSpaceList(data.spaces)) {
                    return this.showSpaceReadError(list, '空间列表未确认');
                }
                this.syncSpaces = data.spaces;
                this.syncSpacesPage = data.page || { total: this.syncSpaces.length, offset: 0, limit: SYNC_PAGE_SIZE };
                this.syncSpacesRendered = true;
                // 页码越界（删掉/筛掉最后一页的唯一一行之后）回退一页再拉一次。
                // 只重试一次：再错就是服务端的事，不能在这里转圈。
                const page = this.syncSpacesPage;
                if (!this.syncSpacesClamping && page.offset > 0 && page.offset >= page.total) {
                    const perPage = page.limit || SYNC_PAGE_SIZE;
                    this.syncSpacesFilter.offset = Math.max(0, (Math.ceil(page.total / perPage) - 1) * perPage);
                    this.syncSpacesClamping = true;
                    try { return await this.renderSyncSpaces(); } finally { if (epoch === this.privateEpoch) this.syncSpacesClamping = false; }
                    return;
                }
                // 勾选集只保留本页还在的行：翻页/筛选后残留的 id 会让「批量停用」
                // 对着看不见的行下手。
                const visible = new Set(this.syncSpaces.filter(space => !space.deleted && !space.disabled).map(space => String(space.id)));
                for (const id of [...this.syncSpacesSelected]) if (!visible.has(id)) this.syncSpacesSelected.delete(id);
                // ⚠️ 开关必须**在这之后**重画：面板渲染那一刻 `renderSyncSpaces()` 还在
                // 飞，`syncPolicy` 还是空的，`paintSyncPolicy()` 会直接返回——只画列表
                // 不画开关，症状是「上次开过总暂停，这次打开面板却看着是关的」。
                request.blocked = false;
                this.paintSyncPolicy();
                this.paintSyncOverview();
                this.paintSyncSpaces();
                return true;
            } catch (error) {
                if (epoch !== this.privateEpoch || request !== this.spacesRequest) return;
                request.usageStale = !!this.syncUsage;
                if (version === this.policyVersion) this.policyReadFailed = true;
                this.showSpaceReadError(list, error.message);
            }
        }

        showSpaceReadError(list, message) {
            this.syncSpacesRendered = false;
            this.syncSpaces = this.syncSpacesPage = null;
            this.paintSpacePagination(null);
            this.syncSpacesSelected.clear();
            this.paintSyncSpacesBulk();
            this.paintSyncPolicy();
            this.paintSyncOverview();
            list.innerHTML = `<p class="fav-hint">同步空间读取失败：${this.esc(message)}</p>
                <button type="button" class="btn btn-sm" data-action="retry-spaces">重试</button>`;
        }

        /** 体积按 KiB/MiB 说——管理员关心的是「谁占了大头」，不是精确到字节。 */
        syncBytes(bytes) {
            const value = Number(bytes) || 0;
            if (value < 1024) return `${value} B`;
            if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
            return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
        }

        /** 概览四块：用户数 / 全实例存储占用 / 活跃设备数 / 同步服务状态。 */
        paintSyncOverview() {
            const host = $('#syncOverview');
            if (!host) return;
            const usage = this.syncUsage;
            const policy = this.policyReadFailed || this.policyUnconfirmed ? null : this.overviewPolicy(this.syncPolicy);
            const hint = this.spacesRequest?.usageStale ? '<p>用量为上次读取结果，请刷新核对。</p>' : '';
            host.innerHTML = this.syncStats(usage, policy) + hint;
        }

        refreshSpaceViews() {
            this.overviewRequest = null;
            if (this.adminTab === 'overview') this.renderAdminOverview();
            return this.renderSyncSpaces();
        }

        async renderAdminOverview() {
            const host = $('#adminOverview');
            if (!host) return;
            const epoch = this.privateEpoch;
            const request = this.overviewRequest = {};
            host.textContent = '正在读取概览…';
            try {
                // 三项读取独立确认，任一失败时保留其余两项的结果。
                const results = {};
                const read = async (key, url, timeout, options) => {
                    results[key] = await this.boundedAdminRequest(signal => API.get(url, { ...options, signal }), timeout).catch(() => null);
                    this.paintAdminOverview(host, epoch, request, results);
                };
                await Promise.all([
                    read('latest', '/api/admin/sync-spaces?sort=updated&limit=5'),
                    read('disabled', '/api/admin/sync-spaces?state=disabled&limit=1'),
                    read('health', '/api/health', 5000, { cache: 'no-store' })
                ]);
            } catch (error) {
                if (epoch === this.privateEpoch && request === this.overviewRequest) host.textContent = '概览读取失败，请刷新重试。';
            }
        }

        paintAdminOverview(host, epoch, request, { latest, disabled, health }) {
            if (epoch !== this.privateEpoch || request !== this.overviewRequest) return;
            const service = health?.status === 'ok' ? 'HTTP 服务可达' : '服务状态未确认';
            const count = disabled?.page?.total;
            const summary = service + ' · ' + (validCount(count) ? '已停用 ' + count : '停用数量未确认');
            const policy = this.overviewPolicy(latest?.settings);
            const invite = !policy ? '邀请码策略未确认' : policy.inviteRequired ? '需要邀请码' : '无需邀请码';
            const revision = validCount(this.navigationRevision) ? this.navigationRevision : '未确认';
            host.innerHTML = `<div class="sync-overview">${this.syncStats(latest?.usage, policy)}</div>
                <p>${summary} · ${invite} · 站点版本 ${revision}</p>
                <h3>最近更新的空间</h3>${this.overviewSpaces(latest?.spaces)}`;
        }

        overviewSpaces(value) {
            const spaces = Array.isArray(value) ? value : null;
            const rows = (spaces || []).filter(hasSpaceId).map(row => {
                const note = typeof row.note === 'string' ? row.note || '未备注' : '备注未确认';
                const state = row.deleted === true ? '已删除' :
                    row.deleted !== false || typeof row.disabled !== 'boolean' ? '状态未确认' :
                    row.disabled ? '已停用' : '正常';
                const time = validCount(row.updatedAt) ? this.syncRelTime(row.updatedAt) : '时间未确认';
                return `<li>${this.esc(note)} <code>${this.esc(row.id)}</code> · ${state} · ${this.esc(time)}</li>`;
            });
            const warning = rows.length !== spaces?.length ? '空间列表未确认，请刷新重试。' : '';
            if (!rows.length) return warning || '暂无记录';
            return warning + '<ul>' + rows.join('') + '</ul>';
        }

        overviewPolicy(settings) {
            return this.completeSyncPolicy(settings) ? settings : null;
        }

        syncStats(usage, policy) {
            const status = !policy ? '策略未确认' : policy.syncPaused ? '已暂停' : policy.creatingPaused ? '暂停新建' : '正常';
            return `
                <div class="sync-stat"><b>${validCount(usage?.spaces) ? usage.spaces : '未确认'}</b><span>空间总数（含停用）</span></div>
                <div class="sync-stat"><b>${validCount(usage?.bytes) ? this.syncBytes(usage.bytes) : '未确认'}</b><span>全实例有效配置字节</span></div>
                <div class="sync-stat"><b>${validCount(usage?.devices) ? usage.devices : '未确认'}</b><span>活跃设备数（未撤销，含离线）</span></div>
                <div class="sync-stat"><b>${this.esc(status)}</b><span>同步服务状态</span></div>`;
        }

        /** 只重画空间列表（表格 + 勾选 + 计数行 + 翻页），**不发请求**。 */
        paintSyncSpaces() {
            const list = $('#syncSpacesList');
            if (!list) return;
            const spaces = this.syncSpaces || [];
            const page = this.syncSpacesPage || { total: spaces.length, offset: 0, limit: SYNC_PAGE_SIZE };
            const filter = this.syncSpacesFilter || {};
            const selected = this.syncSpacesSelected;
            if (!spaces.length) {
                // 空态分两种：搜出来是空的，与一个空间都还没有——后者要告诉用户下一步。
                const empty = filter.q
                    ? `没有匹配「${this.esc(filter.q)}」的空间`
                    : filter.state && filter.state !== 'all' ? '该状态下暂无空间' : '还没有任何用户空间。管理员发放邀请码后，访客创建的空间会出现在这里。';
                list.innerHTML = `<div class="sync-empty">${empty}</div>`;
            } else {
                const label = space => String(space.id);
                list.innerHTML = `<table class="sync-table">
                    <thead><tr>
                        <th><input type="checkbox" id="syncSpacesSelectAll" aria-label="全选本页"></th>
                        <th>备注 / 标识</th><th>状态</th><th>体积</th><th>设备</th><th>最近更新</th><th>详情与操作</th>
                    </tr></thead>
                    <tbody>${spaces.map(space => {
                        const id = String(space.id);
                        const state = space.deleted ? '已删除'
                            : space.disabled ? '已停用'
                                : '正常';
                        const mark = space.deleted ? 'is-gone' : space.disabled ? 'is-stale' : '';
                        // 已删除的墓碑只留作记录（还能看出它曾经存在），不再给操作按钮。
                        const actions = space.deleted ? ''
                            : `<div class="space-actions"><button type="button" class="btn btn-sm" data-action="edit-note" data-id="${this.esc(id)}">备注</button>
                               <button type="button" class="btn btn-sm" data-action="toggle-space" data-id="${this.esc(id)}" data-disabled="${space.disabled ? '0' : '1'}">${space.disabled ? '重新启用' : '停用'}</button></div>
                               <div class="sync-danger-zone"><strong>危险操作</strong>
                               <p>重置会撤销全部设备授权并保留云端内容。删除还会清空此空间的云端数据。</p>
                               <div class="space-actions">
                               <button type="button" class="btn btn-sm" data-action="reset-devices" data-id="${this.esc(id)}">重置设备</button>
                               <button type="button" class="btn btn-sm btn-danger" data-action="delete-space" data-id="${this.esc(id)}">删除</button></div></div>`;
                        return `<tr class="sync-space-row ${mark}">
                            <td><input type="checkbox" data-select-space="${this.esc(id)}" aria-label="选择空间 ${this.esc(label(space))}" ${space.deleted || space.disabled ? 'disabled' : ''} ${selected.has(id) ? 'checked' : ''}></td>
                            <td>${this.esc(space.note || "未备注")}<br><code>${this.esc(label(space))}</code></td>
                            <td><span class="sync-space-state">${state}</span></td>
                            <td class="num" data-label="用量">${this.syncBytes(space.contentBytes)}</td>
                            <td class="num" data-label="设备">${space.activeDevices}</td>
                            <td data-label="更新"><span class="sync-space-time">${this.esc(this.syncRelTime(space.updatedAt))}</span></td>
                            <td><details class="space-detail"><summary aria-label="查看空间 ${this.esc(id)} 详情">详情</summary>
                                <p>版本 ${Number(space.revision)} · 代次 ${Number(space.generation)}</p>
                                <p>创建时间 ${this.esc(new Date(space.createdAt).toLocaleString('zh-CN'))}</p>
                                <p>${space.deleted ? '已删除，仅保留记录。' : '停用仅暂停本空间同步，保留内容和本机副本。'}</p>
                                ${actions}</details></td>
                        </tr>`;
                    }).join('')}</tbody>
                </table>`;
            }
            this.paintSpacePagination(page, spaces.length);
            this.paintSyncSpacesBulk();
        }

        paintSpacePagination(page, count) {
            const summary = $('#syncSpacesSummary');
            const pager = $('#syncSpacesPager');
            if (!page) {
                if (summary) summary.textContent = '空间数量未确认';
                if (pager) {
                    pager.hidden = true;
                    pager.innerHTML = '';
                }
                return;
            }
            const perPage = page.limit || SYNC_PAGE_SIZE;
            const from = page.total === 0 ? 0 : page.offset + 1;
            const to = Math.min(page.offset + count, page.total);
            if (summary) summary.textContent = page.total ? `第 ${from} 至 ${to} 条，共 ${page.total} 条` : '共 0 条';
            if (pager) {
                const pages = Math.max(1, Math.ceil(page.total / perPage));
                pager.hidden = page.total <= perPage;
                pager.innerHTML = `<button type="button" class="btn btn-sm" data-action="spaces-prev" ${page.offset <= 0 ? 'disabled' : ''}>上一页</button>
                    <span class="sync-pager-page">第 ${Math.floor(page.offset / perPage) + 1} / ${pages} 页</span>
                    <button type="button" class="btn btn-sm" data-action="spaces-next" ${to >= page.total ? 'disabled' : ''}>下一页</button>`;
            }
        }

        /** 批量停用的按钮态与「全选本页」的勾选态（不发请求）。 */
        paintSyncSpacesBulk() {
            const retry = $('#retryFailedSpaces');
            if (retry) {
                retry.hidden = !this.syncFailedSpaces?.size;
                retry.disabled = !!this.syncBulkBusy;
                retry.textContent = '重新核对本页失败项（共 ' + (this.syncFailedSpaces?.size || 0) + ' 项）';
            }
            const button = $('#disableSelectedSpaces');
            const count = this.syncSpacesSelected.size;
            if (button) {
                button.disabled = count === 0 || !!this.syncBulkBusy || !!this.spacesRequest?.blocked;
                button.textContent = count ? `批量停用（${count}）` : '批量停用';
            }
            const all = $('#syncSpacesSelectAll');
            if (all) {
                const selectable = (this.syncSpaces || []).filter(space => !space.deleted && !space.disabled);
                all.disabled = !selectable.length || !!this.spacesRequest?.blocked;
                all.indeterminate = count > 0 && count < selectable.length;
                all.checked = selectable.length > 0 && selectable.every(space => this.syncSpacesSelected.has(String(space.id)));
            }
            const hint = $('#syncSpacesSelection');
            if (hint) hint.textContent = count ? `已选 ${count} 个` : '';
        }

        toggleSyncSpaceSelection(id, checked) {
            if (this.spacesRequest?.blocked) return;
            const key = String(id || '');
            if (!key) return;
            if (checked && !this.syncSpaces?.some(row => String(row.id) === key && !row.disabled && !row.deleted)) return;
            if (checked) this.syncSpacesSelected.add(key); else this.syncSpacesSelected.delete(key);
            this.paintSyncSpacesBulk();
        }

        /** 「全选本页」：只勾得上本页里**没被删除**的那些（墓碑没有可批量做的动作）。 */
        toggleAllSyncSpaces(checked) {
            if (this.spacesRequest?.blocked) return;
            this.syncSpacesSelected.clear();
            if (checked) {
                for (const space of this.syncSpaces || []) {
                    if (!space.deleted && !space.disabled) this.syncSpacesSelected.add(String(space.id));
                }
            }
            this.paintSyncSpaces();
        }

        /**
         * 批量停用。
         *
         * 服务端只有**单条**停用接口（没有批量端点），所以这里逐个 POST。刻意逐条：
         * 一条失败不该让其余几条静默作罢——每一条各自报错、各自计数，最后说清成功了几个。
         * **不提供批量删除**：删除不可撤销，逐个确认是这一组的底线。
         */
        async retryFailedSpaces() {
            if (this.syncBulkBusy || !this.syncFailedSpaces?.size) return;
            const epoch = this.privateEpoch;
            if (!await this.renderSyncSpaces() || epoch !== this.privateEpoch) return;
            const ids = [];
            for (const space of this.syncSpaces) {
                if (!this.syncFailedSpaces.has(space.id)) continue;
                if (space.deleted || space.disabled) this.syncFailedSpaces.delete(space.id);
                else ids.push(space.id);
            }
            this.paintSyncSpacesBulk();
            if (!ids.length) return this.showToast('本页没有仍需停用的失败项，请核对其他分页或筛选条件');
            return this.disableSelectedSyncSpaces(ids);
        }

        async disableSelectedSyncSpaces(retryIds = null) {
            const query = this.spacesRequest;
            if (query?.blocked) return;
            const epoch = this.privateEpoch;
            const ids = retryIds || [...this.syncSpacesSelected];
            const targets = retryIds ? this.syncFailedSpaces : this.syncSpacesSelected;
            if (!ids.length || this.syncBulkBusy) return;
            this.syncBulkBusy = true;
            this.paintSyncSpacesBulk();
            try {
                if (!await this.confirmAction(`停用选中的 ${ids.length} 个空间？设备将暂停同步，可重新启用。\n${ids.join('、')}`, '批量停用', true, '确认停用')) return;
                if (query !== this.spacesRequest || epoch !== this.privateEpoch || ids.some(id => !targets.has(id))) return;
                this.syncFailedSpaces ??= new Set();
                const host = $('#syncBulkResults');
                const results = [];
                let done = 0;
                for (const id of ids) {
                    let status;
                    try {
                        const result = await API.post(`/api/admin/sync-spaces/${encodeURIComponent(id)}/disable`, { disabled: true });
                        if (epoch !== this.privateEpoch) return;
                        if (!result?.success || result.id !== id || !result.disabled) throw new Error('结果待核对');
                        this.syncSpacesSelected.delete(id);
                        this.syncFailedSpaces.delete(id);
                        status = '已停用';
                        done++;
                    } catch (error) {
                        if (epoch !== this.privateEpoch) return;
                        this.syncFailedSpaces.add(id);
                        status = '停用未确认，' + error.message;
                    }
                    results.push(`<li><code>${this.esc(id)}</code> · ${this.esc(status)}</li>`);
                    if (host) host.innerHTML = `已处理 ${results.length} / ${ids.length}<ul>${results.join('')}</ul>`;
                }
                await this.refreshSpaceViews();
                if (epoch === this.privateEpoch) this.showToast(`已停用 ${done} 个空间，未确认 ${ids.length - done} 个`);
            } finally {
                if (epoch === this.privateEpoch) {
                    this.syncBulkBusy = false;
                    this.paintSyncSpacesBulk();
                }
            }
        }

        /** 总开关的勾选态与说明行。**三个开关各自独立**（邀请码只管创建，暂停新建只挡新空间）。 */
        paintSyncPolicy() {
            const policy = this.syncPolicy;
            const draft = this.syncPolicyDraft;
            const busy = !!this.policySaving;
            const status = $('#syncPolicyStatus');
            if (status) status.textContent = busy ? '正在确认保存' : this.policyUnconfirmed ? '保存未确认，请重新读取核对' : this.policyReadFailed ? (draft ? '策略读取失败，草稿待保存' : '策略读取失败') : draft ? '待保存' : policy ? '已保存' : '等待读取策略';
            const retry = $('#retrySyncPolicy');
            if (retry) retry.hidden = !this.policyUnconfirmed && !this.policyReadFailed;
            const save = $('#saveSyncPolicy'), discard = $('#discardSyncPolicy');
            if (save) save.disabled = busy || !draft;
            if (discard) discard.disabled = busy || !draft;
            for (const [key, box] of this.syncPolicyControls()) {
                if (!box) continue;
                box.disabled = busy || !policy;
                box.checked = draft?.[key] ?? policy?.[key] ?? false;
            }
            if (!policy) return;
            const inviteHint = $('#syncInviteHint');
            if (inviteHint) {
                inviteHint.textContent = policy.inviteRequired === false
                    ? '邀请功能已关闭，访客只凭口令即可创建空间；已生成的邀请码保留，重新开启后生效。'
                    : '邀请码一次性使用，有效期 48 小时。';
            }
            const hint = $('#syncPolicyHint');
            if (!hint) return;
            // 三种状态的说明必须分开说：只暂停新建与总暂停看起来都是「没在新建」。
            hint.textContent = policy.syncPaused
                ? '总暂停已开启：所有空间的读写与连接都被拒绝（删除空间与撤销本机设备不受影响）。'
                : policy.creatingPaused
                    ? '已暂停新建：不能再创建新空间，已有空间照常同步。'
                    : policy.inviteRequired === false
                        ? '邀请功能已关闭：访客输入口令即可创建同步空间，无需邀请码。'
                        : '';
            // 总暂停是「整台服务的读写都停了」，比「暂停新建」重一档：说这句话的那一行
            // 要显眼（照样例的红字），否则它读起来像一条普通提示。
            hint.classList.toggle('is-warn', !!policy.syncPaused);
        }

        acceptSyncPolicy(settings) {
            this.policyReadFailed = !this.completeSyncPolicy(settings);
            if (this.policyReadFailed) return;
            this.syncPolicy = settings;
            this.policyUnconfirmed = false;
            const draft = this.syncPolicyDraft;
            if (!draft) return;
            // 差异变化时替换草稿，让仍在等待的旧确认失效。
            const remaining = Object.entries(draft).filter(([key, value]) => settings[key] !== value);
            if (remaining.length !== Object.keys(draft).length) {
                this.syncPolicyDraft = remaining.length ? Object.fromEntries(remaining) : null;
            }
        }

        completeSyncPolicy(settings) {
            return ['inviteRequired', 'creatingPaused', 'syncPaused']
                .every(key => typeof settings?.[key] === 'boolean');
        }

        syncPolicyControls() {
            return [['inviteRequired', $('#syncInviteRequired')], ['creatingPaused', $('#syncCreatingPaused')], ['syncPaused', $('#syncTotalPaused')]];
        }

        editSyncPolicy() {
            if (!this.syncPolicy || this.policySaving) return;
            const patch = {};
            for (const [key, box] of this.syncPolicyControls()) {
                if (box && box.checked !== this.syncPolicy[key]) patch[key] = box.checked;
            }
            this.syncPolicyDraft = Object.keys(patch).length ? patch : null;
            this.paintSyncPolicy();
        }

        discardSyncPolicy() {
            if (this.policySaving) return;
            this.syncPolicyDraft = null;
            this.paintSyncPolicy();
        }

        async saveSyncPolicy() {
            const epoch = this.privateEpoch;
            const patch = this.syncPolicyDraft;
            if (!patch || this.policySaving || this.loggingOut) return;
            this.policySaving = true;
            this.paintSyncPolicy();
            try {
                const labels = { inviteRequired:'要求邀请码', creatingPaused:'暂停新建', syncPaused:'暂停全站同步' };
                const changes = Object.entries(patch).map(([key,on]) => labels[key] + (on ? '开启' : '关闭'));
                if (!await this.confirmAction(changes.join('，') + '。影响全站，保留已有邀请码及单用户停用状态。', '保存全站同步策略', true, '保存策略')) return;
                if (epoch !== this.privateEpoch || patch !== this.syncPolicyDraft) return;
                const result = await API.post('/api/admin/sync-settings', patch);
                if (epoch !== this.privateEpoch) return;
                if (result?.success !== true || !this.completeSyncPolicy(result.settings) ||
                    Object.entries(patch).some(([key, value]) => result.settings[key] !== value)) {
                    throw new Error('请核对服务端策略');
                }
                this.policyVersion = {};
                this.policyUnconfirmed = false;
                this.policyReadFailed = false;
                this.syncPolicy = result.settings;
                this.syncPolicyDraft = null;
                this.paintSyncOverview();
                if (this.adminTab === 'overview') this.renderAdminOverview();
                this.showToast('同步策略已保存');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.policyVersion = {};
                this.policyUnconfirmed = true;
                this.paintSyncOverview();
                this.showToast('保存未确认，草稿已保留。' + error.message, 'error');
            } finally {
                if (epoch === this.privateEpoch) {
                    this.policySaving = false;
                    this.paintSyncPolicy();
                }
            }
        }

        async toggleSyncSpace(id, disabled) {
            const query = this.spacesRequest;
            if (query?.blocked) return;
            if (query && !this.syncSpaces?.some(row => row.id === id && !row.deleted)) return;
            const epoch = this.privateEpoch;
            const action = disabled ? '停用' : '重新启用';
            if (!await this.confirmAction(`${action}空间 ${id}？仅影响这个空间的同步，保留云端内容。`, action + '空间', disabled, '确认' + action)) return;
            if (query !== this.spacesRequest || epoch !== this.privateEpoch) return;
            try {
                await API.post(`/api/admin/sync-spaces/${encodeURIComponent(id)}/disable`, { disabled });
                if (epoch !== this.privateEpoch) return;
                await this.refreshSpaceViews();
                if (epoch !== this.privateEpoch) return;
                this.showToast(disabled ? '已停用该空间' : '已重新启用该空间');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.showToast('操作失败：' + error.message, 'error');
            }
        }

        async deleteSyncSpace(id) {
            const query = this.spacesRequest;
            if (query?.blocked) return;
            if (query && !this.syncSpaces?.some(row => row.id === id && !row.deleted)) return;
            const epoch = this.privateEpoch;
            const space = this.syncSpaces?.find(row => row.id === id);
            if (!space || space.deleted) return;
            const message = `${space.note || '未备注'}（${id}），云端用量 ${this.syncBytes(space.contentBytes)}，未撤销设备 ${space.activeDevices} 台。删除会清空此空间的云端内容并撤销全部设备授权，仅保留只读记录，内容不可恢复。其他用户数据及此用户各设备的本地副本均保留。`;
            if (!await this.confirmAction(message, '删除云端空间', true)) return;
            if (query !== this.spacesRequest || epoch !== this.privateEpoch || !this.syncSpaces?.includes(space)) return;
            try {
                await API.post(`/api/admin/sync-spaces/${encodeURIComponent(id)}/delete`, {});
                if (epoch !== this.privateEpoch) return;
                await this.refreshSpaceViews();
                if (epoch !== this.privateEpoch) return;
                this.showToast('空间已删除');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.showToast('删除失败：' + error.message, 'error');
            }
        }

        async editSyncSpaceNote(id) {
            const query = this.spacesRequest;
            if (query?.blocked) return;
            if (query && !this.syncSpaces?.some(row => row.id === id && !row.deleted)) return;
            const epoch = this.privateEpoch;
            const space = (this.syncSpaces || []).find(item => String(item.id) === String(id));
            const value = await this.promptValue('编辑用户备注', '备注', {
                value: space?.note || '',
                placeholder: '最多 100 个字符',
                validate: values => values[0].trim().length > 100 ? '备注不能超过 100 个字符' : ''
            });
            if (value === null) return;
            if (query !== this.spacesRequest || epoch !== this.privateEpoch) return;
            try {
                await API.post(`/api/admin/sync-spaces/${encodeURIComponent(id)}/note`, { note: value.trim() });
                if (epoch !== this.privateEpoch) return;
                await this.refreshSpaceViews();
                if (epoch !== this.privateEpoch) return;
                this.showToast('备注已保存');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.showToast('保存备注失败：' + error.message, 'error');
            }
        }

        async resetSyncSpaceDevices(id) {
            const pending = this.resettingSpaces ??= new Set();
            if (pending.has(id)) return;
            pending.add(id);
            try { await this.confirmSpaceReset(id); }
            finally { pending.delete(id); }
        }

        async confirmSpaceReset(id) {
            const query = this.spacesRequest;
            if (query?.blocked) return;
            if (query && !this.syncSpaces?.some(row => row.id === id && !row.deleted)) return;
            const epoch = this.privateEpoch;
            if (!await this.confirmAction(`重置空间 ${id} 的所有设备？设备会立刻失效，用户需要重新输入口令连接。空间内容和版本不会改变。`, '重置设备', true, '确认重置')) return;
            if (query !== this.spacesRequest || epoch !== this.privateEpoch) return;
            try {
                const result = await API.post(`/api/admin/sync-spaces/${encodeURIComponent(id)}/reset-devices`, {});
                if (epoch !== this.privateEpoch) return;
                await this.refreshSpaceViews();
                if (epoch !== this.privateEpoch) return;
                this.showToast(result.revoked ? `已撤销 ${result.revoked} 台设备` : '没有需要撤销的设备');
            } catch (error) {
                if (epoch !== this.privateEpoch) return;
                this.showToast('重置设备失败：' + error.message, 'error');
            }
        }

        /** 恢复连接和待比较记录。明确超额的原正文保持暂停，其他任务按回执期限核对。 */
        async loadSyncState(localOnly = false) {
            if (!localOnly) await this.waitForSession();
            if (!this.localStore || this.storagePaused) return;
            let record;
            try {
                record = await this.localStore.readSync((key, config) => this.migratedSyncKey(key, this.syncPayload(config)));
            }
            catch (error) {
                if (localOnly) this.unownedStartupPayload = JSON.stringify(this.syncPayload());
                this.retrySyncRestore = !localOnly && this.syncRestoring;
                this.setSyncState('error', '未能读取本机同步状态：' + error.message + (this.retrySyncRestore ? '，点击同步重新核对' : ''));
                return;
            }
            if (this.storagePaused) return;
            if (!localOnly) {
                const owner = this.startupSyncOwner;
                this.retrySyncRestore = false;
                // 首读缺失时，后来取得的令牌无法证明此前输入的归属。
                if (this.unownedStartupPayload && (this.localError || this.hasLocalDraft() ||
                    this.unownedStartupPayload !== JSON.stringify(this.syncPayload()))) {
                    this.localError = '无法确认输入所属的同步空间，请先导出导航，核对空间后再导入';
                    this.setLocalStatus(this.localError, true);
                    return this.setSyncState('error', this.localError);
                }
                this.unownedStartupPayload = null;
                if (owner && (owner.conn !== (record?.connEpoch || 0) ||
                    owner.spaceId !== record?.connection?.spaceId || owner.generation !== record?.connection?.generation ||
                    owner.deviceToken !== record?.connection?.deviceToken)) {
                    this.startupSyncOwner = this.syncConnection = this.syncPending = this.syncClaim = null;
                    this.syncRecovery = this.syncOtherRecovery = null;
                    return this.setSyncState('error', '其他标签页已更换同步连接，请保留本机修改并刷新页面');
                }
                this.startupSyncOwner = null;
                this.syncRestoring = false;
                this.bindSyncChannel();
            }
            this.syncRecordRevision = record?.revision || 0;
            this.syncConnEpoch = record?.connEpoch || 0;
            this.syncConnection = record?.connection || null;
            this.syncRecovery = record?.recovery || null;
            this.syncOtherRecovery = record?.otherRecovery || null;
            this.syncPending = record?.pending || null;
            this.syncClaim = record?.claim || null;
            this.syncLastSuccessAt = record?.lastSuccessAt || null;
            this.syncUploadedPayloadKey = record?.uploadedPayloadKey ?? null;
            if (localOnly) {
                this.startupSyncOwner = this.syncContextSnapshot();
                return;
            }
            this.markSyncEntry();
            if (!this.syncConnection) { this.setSyncStatus('local'); this.setSyncState('disconnected'); return; }
            this.setSyncState('connected');
            if (this.syncConnection.personalPaused) {
                this.watchPersonalPause();
                return this.setSyncStatus('paused');
            }
            // 首次连接的裁决必须跨刷新保留，用户选择前不能产生同步基线。
            if (this.syncConnection.comparison) {
                const cloud = this.syncConnection.comparison;
                this.syncConflict = {
                    local: this.syncPayload(), cloud: { config: cloud.config, modules: cloud.modules || {} },
                    baseRevision: cloud.revision, updatedAt: cloud.updatedAt
                };
                this.setSyncStatus('conflict');
                this.startSyncPolling();
                return;
            }
            this.setSyncStatus(this.syncPending ? 'pending' : 'syncing');
            // 打开即检查一次（设计 §5 的四个触发点之一），并起 30 秒轮询。
            const startup = this.syncContextSnapshot();
            if (this.syncConnection.resumeReview) this.syncResumeCheck = startup;
            await this.syncPullCheck();
            // 治理响应和新授权各自管理轮询，旧启动流程到此结束。
            if (this.syncHalted || !this.syncContextHeld(startup) || !this.canRunOrdinarySync()) return;
            this.startSyncPolling();
            // 两种情况都要在这里接着同步（设计 §5「页面关闭前已保存本地的修改，
            // 下次打开继续同步」）：
            //   · 有待上传任务时先检查冲突与超额，结果未知且在回执期内才沿用原操作重放。
            //   · 本地修订还没有被确认上传过 → 上一次是在防抖窗口里关掉的页面、
            //     或者当时离线，那次改动只落在本机。**漏掉这一条，那次改动就
            //     永远传不上去**：重启后没有任何东西会再排一次上传。
            if (this.pendingNeedsReview()) return;
            if (this.syncPending) this.startSyncUpload();
            else if (this.syncUploadedPayloadKey !== this.syncPayloadKey()) this.scheduleSyncUpload();
        }

        setSyncState(state, message = '') {
            this.syncState = state;
            this.syncError = message;
            if (state !== 'connected') this.syncCloud = state === 'error' ? this.syncCloud : null;
            this.markSyncEntry();
            this.renderSyncDialog();
        }

        /** 页脚入口的文案/状态由这一处决定，别在别处再写一遍。 */
        markSyncEntry() {
            if (this.guestEditing === false) this.syncGuestEditEntry();
            const button = $('#syncBtn');
            if (!button) return;
            const status = this.syncConnection ? this.syncStatus : 'local';
            button.textContent = SYNC_STATUS_LABEL[status] || '同步';
            button.dataset.state = status;
            button.title = status === 'local' ? '用口令连接云端空间' : `云端空间：${SYNC_STATUS_TEXT[status] || ''}`;
        }

        /**
         * 普通停止同步和服务端终态走这里。重置确认页关闭按原归属单独断开。
         *
         * ⚠️ 三件事必须在**同一个** IndexedDB 写事务里完成：
         *   ① 连接代次 +1；② 清掉凭据与待上传任务；③ 清掉跨标签页的 claim。
         * 分开写就会出现「代次变了但凭据还在」的中间态，而那个窗口里一个在飞的
         * 连接请求完全可以把凭据写回来（验收：「迟到响应及排队写入不能恢复凭据」）。
         * 本地导航与「替换前的副本」**不动**——停止只断开同步，不碰用户的导航。
         */
        async clearSyncConnection(message) {
            if (this.storagePaused) return;
            const owner = this.syncStopRetry || this.syncContextSnapshot();
            this.syncResetEpoch = (this.syncResetEpoch || 0) + 1;
            this.syncDisconnectFailed = false;
            this.syncDisconnectNotice = message || '';
            // 立即冻结旧请求。退役中断本机事务时，原授权和任务仍供当前页核对。
            const previous = {
                syncConnection: this.syncConnection, syncPending: this.syncPending,
                syncConflict: this.syncConflict, syncClaim: this.syncClaim,
                syncCloud: this.syncCloud, syncUploadedPayloadKey: this.syncUploadedPayloadKey
            };
            const token = this.syncConnection?.deviceToken || null;
            this.syncConnection = null;
            this.syncProof = null;
            this.syncSpaceInfo = null;
            this.syncCloud = null;
            this.syncPending = null;
            this.syncClaim = null;
            this.syncConflict = null;
            this.syncBackoffMs = 0;
            this.syncUploadInFlight = false;
            this.syncUploadedPayloadKey = null;
            this.syncUploadAgain = false;
            this.syncHalted = null;
            this.setSyncStatus('local');
            this.stopSyncTimers();
            this.setSyncState(message ? 'error' : 'disconnected', message);
            try {
                await this.writeSyncWithEpochRetry({ connection: null, pending: null, claim: null, uploadedPayloadKey: null }, { bumpEpoch: true, owner });
                this.syncStopRetry = null;
            } catch (error) {
                // 主动停止失败时冻结原连接供重试。服务端已确认失效时继续清除页面授权。
                this.syncDisconnectFailed = true;
                if (this.storagePaused) {
                    Object.assign(this, previous);
                    return token;
                }
                if (!message && token) {
                    Object.assign(this, previous);
                    this.syncStopRetry = owner;
                    this.syncDisconnectNotice = '本机断开未保存：' + error.message + '。同步已冻结，请核对后重试。';
                    this.setSyncStatus('failed');
                    this.setSyncState('confirm_stop', this.syncDisconnectNotice);
                    return token;
                }
                this.setSyncState('error', '本机断开未保存：' + error.message + '（刷新后可能仍显示已连接，请再试一次）');
                return token;
            }
            // 通知其它标签页取消调度（设计：「随后通知全部标签页取消调度」）。
            // 正确性不靠它：上面那次事务提交才算断开完成。
            if (!this.storagePaused) this.notifySyncPeers('stopped');
            return token;
        }

        /**
         * 断开时仅允许相同空间、设备和代次的修订冲突重试一次。
         */
        async writeSyncWithEpochRetry(patch, options = {}) {
            const mode = this.localStore?.modeEpoch;
            for (let attempt = 0; attempt < 2; attempt++) {
                this.localStore?.assertMode?.(mode);
                // ⚠️ 代次要在**循环内**重算：`patch` 里的 `+1` 只在调用处求值一次，
                // 而重试前刚做过一次重读，记录里的代次可能已经比它高——拿旧值写回去
                // 会让「只增不减」的代次回退，之后内存代次更高的标签页每次落盘都被拒。
                const body = options.bumpEpoch ? { ...patch, connEpoch: (this.syncConnEpoch || 0) + 1 } : patch;
                try {
                    const record = await this.persistSyncRecord(body);
                    return record;
                } catch (error) {
                    if (error.code !== 'epoch' && error.code !== 'conflict') {
                        this.setSyncState('error', '未能保存到本机：' + error.message);
                        throw error;
                    }
                    if (options.owner) {
                        const current = await this.localStore.readSync();
                        const { conn, spaceId, generation, deviceToken } = options.owner;
                        if (!current?.connection || current.connEpoch !== conn || current.connection.spaceId !== spaceId ||
                            current.connection.generation !== generation || current.connection.deviceToken !== deviceToken) {
                            throw new Error('同步连接已变化，请保留输入并刷新核对');
                        }
                        this.syncRecordRevision = current.revision;
                    } else await this.refreshSyncRecord();
                }
            }
            this.setSyncState('error', '本机同步状态被其它标签页改动，未能保存');
            throw Object.assign(new Error('本机同步状态被其它标签页改动'), { code: 'conflict' });
        }

        /** 重新读一遍本机记录并同步到内存（别的标签页改了状态后用）。 */
        async refreshSyncRecord({ checkPause = false, sameOwnerOnly = false, pauseTimer, visibleOnly = false } = {}) {
            // 双向漏收广播时可能没有暂停计时器，普通轮询和恢复可见的读取也要核对可见周期。
            const visibility = this.syncVisibilityEpoch;
            const currentCreation = () => this.syncJoinAttempt?.reviewingCreation ? this.syncJoinAttempt : null;
            const creationAtRead = currentCreation();
            const expired = () => this.storagePaused || this.syncStopRetry || creationAtRead?.cancelled ||
                (creationAtRead && this.syncJoinAttempt !== creationAtRead) ||
                (visibleOnly && (document.hidden || visibility !== this.syncVisibilityEpoch)) ||
                (pauseTimer && pauseTimer !== this.syncPauseTimer);
            if (expired()) return null;
            const context = this.syncContextSnapshot();
            const read = this.syncRecordRead = { revision: this.syncRecordRevision };
            let record;
            try {
                record = await this.localStore.readSync((key, config) => this.migratedSyncKey(key, this.syncPayload(config)));
            }
            catch (error) {
                if (expired() || read !== this.syncRecordRead || read.revision !== this.syncRecordRevision) return null;
                const message = '未能读取本机同步状态：' + error.message;
                if (this.syncDialogEl?.querySelector('input')) this.reportLocalSyncError(message);
                else this.setSyncState('error', message);
                return null;
            }
            if (expired()) return null;
            // 多条广播的读取可能逆序完成，旧快照不能恢复已经处置的任务。
            if (record?.revision < this.syncRecordRevision) return null;
            const external = this.externalSyncOwner;
            if (!this.syncConnection && external && record?.revision <= external.revision) return null;
            if (checkPause && !this.syncContextHeld(context)) return null;
            if (sameOwnerOnly && (!record || !this.syncContextHeld(context, record))) return null;
            // 读取期间也可能启动创建，按返回时的操作判断授权是否已失效。
            const creation = currentCreation();
            const resetReleased = this.syncResetOperationId && this.releaseSupersededReset(record?.connEpoch);
            // 广播可能迟到。旧页保留输入，不能把另一个连接的凭据交给旧页上传。
            if (record?.connection && !this.syncContextHeld(this.syncContextSnapshot(), record)) {
                // 接入新授权会推进连接代次。外部修订仅供去重，保留本页写入修订。
                const { spaceId, generation } = record.connection;
                this.externalSyncOwner = { spaceId, generation, connEpoch: record.connEpoch, revision: record.revision };
                if (!this.syncConnection && external && external.connEpoch === record.connEpoch &&
                    external.spaceId === spaceId && external.generation === generation) return null;
                this.stopSyncTimers();
                // 换空间时释放当前创建操作，避免迟到响应重绘新口令框。
                if (creation) this.releaseSyncCreation(creation);
                this.syncConnEpoch = record.connEpoch;
                this.syncConnection = this.syncPending = this.syncClaim = this.syncConflict = null;
                this.syncRecovery = this.syncOtherRecovery = this.syncCloud = null;
                this.setSyncStatus('local');
                this.setSyncState('error', '其他标签页已更换同步连接，请保留本机修改并刷新页面');
                return null;
            }
            this.externalSyncOwner = null;
            // 暂停和恢复通知都漏收时，两侧暂停开关相同，仍需识别新的恢复核对。
            const next = record?.connection;
            const pauseChanged = !!next?.personalPaused !== !!this.syncConnection?.personalPaused ||
                (next?.resumeReview && next.resumeReview !== this.syncConnection?.resumeReview);
            if (checkPause && next && !pauseChanged) {
                // 另一页可能已经提交了本页仍显示待发的同一份正文。只接入同归属的
                // 已确认基线，避免以旧修订再次写库。云端证明仍由后续 GET 提供。
                const pending = this.syncPending;
                const acknowledged = this.v3 && pending && !this.pendingNeedsReview() &&
                    !this.syncUploadInFlight && !this.syncConflict && !this.syncHalted && !this.syncConnection.comparison &&
                    !next.personalPaused && !next.comparison && !record.pending && record.revision > this.syncRecordRevision &&
                    next.revision > this.syncConnection.revision && next.revision > pending.baseRevision &&
                    record.uploadedPayloadKey === pending.payloadKey && record.uploadedPayloadKey === this.syncPayloadKey() &&
                    this.syncContentEqual(pending.content.config, this.config, pending.content.modules, this.localModulePayload()) &&
                    !this.localError && !this.localPending && !this.localSettingsChanged();
                if (!acknowledged) return record;
            }
            const orphanCleared = this.hasOrphanPending() && record?.revision > this.syncRecordRevision &&
                record.connEpoch === this.syncConnEpoch && !record.connection && !record.pending;
            this.syncRecordRevision = record?.revision || 0;
            this.syncConnEpoch = record?.connEpoch || 0;
            const had = !!this.syncConnection;
            this.syncConnection = record?.connection || null;
            this.syncRecovery = record?.recovery || null;
            this.syncOtherRecovery = record?.otherRecovery || null;
            this.syncPending = record?.pending || null;
            this.syncClaim = record?.claim || null;
            this.syncLastSuccessAt = record?.lastSuccessAt || null;
            this.syncUploadedPayloadKey = record?.uploadedPayloadKey ?? null;
            if (had && this.syncConnection && pauseChanged) {
                await this.applyPersonalPause();
                if (this.storagePaused) return null;
            }
            const comparison = this.syncConnection?.comparison;
            if (comparison) {
                this.cancelSyncUploads();
                this.syncConflict = {
                    local: this.syncPayload(), cloud: { config: comparison.config, modules: comparison.modules || {} },
                    baseRevision: comparison.revision, updatedAt: comparison.updatedAt
                };
                this.setSyncStatus('conflict');
            }
            if (!this.syncConnection) {
                this.syncConflict = null;
                this.stopSyncTimers();
                this.setSyncStatus('local');
                // 另一页接入后又停止，空记录的连接代次仍可使创建失效。
                if (creation && record?.connEpoch > creation.owner.conn && this.releaseSyncCreation(creation)) {
                    this.setSyncState('disconnected', '其他标签页已停止同步，请重新输入原口令检查空间。');
                } else if (had || resetReleased) this.setSyncState('disconnected');
                else if (orphanCleared && this.syncDialogEl?.querySelector('#syncDiscardPending')) {
                    this.setSyncState('disconnected', '其他标签页已放弃历史任务，可重新连接。');
                }
            }
            return record;
        }

        /**
         * 停止同步（用户主动）。
         *
         * 先落实本机断开，再独立核对服务端撤销回执。离线或超时均保留断开结果。
         */
        async stopSyncLocal() {
            if (this.storagePaused) return;
            const token = await this.clearSyncConnection();
            if (this.storagePaused || this.syncDisconnectFailed) return token;
            const epoch = this.syncConnEpoch;
            const offline = navigator.onLine === false;
            let revoked = false;
            if (token && !offline) {
                try {
                    const result = await API.post('/api/sync/device/revoke', {}, { token });
                    revoked = result?.success === true;
                } catch { /* 没有收到确认，原请求可能已在服务端生效。 */ }
            }
            if (this.storagePaused || this.syncConnection || epoch !== this.syncConnEpoch) return token;
            this.syncStopResult = { revoked, offline };
            this.setSyncStatus('local');
            this.markSyncEntry();
            this.renderSyncDialog();
            return token;
        }

        /**
         * 把连接写进本机，**成功之后**才置「已连接」。
         * 失败一律停在 error 态并把原因说出来——这是验收里
         * 「凭据保存失败不显示连接成功」那一条的落点。
         */
        async persistSyncConnection(snapshot, options) {
            const record = await this.persistSyncRecord(snapshot, options);
            return record;
        }

        /**
         * 打开同步对话框。
         *
         * ⚠️ 界面**必须临开临建、关掉就删**，不能像页脚按钮那样常驻一个 hidden 节点。
         * `.ui-dialog-overlay` 在本文件里是「现在有没有对话框开着」的判据（阻止关闭
         * 页面、启动流程等都用它查），放一个隐藏的常驻节点进去会让那些判据**恒真**。
         * 这正是 `showUiDialog` 自己也临建临删的原因。
         */
        async openSyncDialog() {
            if (this.syncRestoring && this.retrySyncRestore && !this.identityPending) {
                this.retrySyncRestore = false;
                return this.loadSyncState();
            }
            if (this.syncRestoring) return this.showToast(this.syncError || '正在核对本机同步连接，请稍后再试');
            if (this.syncDialogEl) return;
            const overlay = html(`
                <div class="ui-dialog-overlay" id="syncDialog" data-action="close">
                    <div class="ui-dialog sync-dialog" role="dialog" aria-modal="true" aria-labelledby="syncDialogTitle">
                        <button type="button" class="sync-dialog-close" id="syncClose" aria-label="关闭" data-action="close">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
                        </button>
                        <h3 id="syncDialogTitle">云端空间</h3>
                        <p class="sync-hint">口令在本机派生证明，服务端可读取导航正文。</p>
                        <p class="sync-error" id="syncLocalNotice" role="alert" hidden></p>
                        <div id="syncNavigationRecovery" hidden>
                            <p class="sync-hint">历史任务已放弃。请先保存当前本机导航，再连接云端空间。</p>
                            <button type="button" class="btn" id="syncExportNavigation">导出当前导航</button>
                            <button type="button" class="btn" id="syncSaveNavigation">重试保存本机导航</button>
                        </div>
                        <div class="sync-dialog-body" id="syncDialogBody"></div>
                    </div>
                </div>
            `);
            this.revokeCurrent = false;
            this.syncReturnFocus = document.activeElement?.shadowRoot?.activeElement || document.activeElement;
            document.body.appendChild(overlay);
            this.syncDialogEl = overlay;
            this.syncProof = null;
            this.syncSpaceInfo = null;
            this.syncError = this.syncConnection && !this.syncStopRetry ? '' : this.syncDisconnectNotice || '';
            this.syncState = this.syncStopRetry ? 'confirm_stop' :
                this.syncConnection ? (this.syncHalted ? 'halted' : 'connected') : 'disconnected';
            // 新授权到达后，所有用户关闭入口都按对话框说明转为仅本机。
            const dismiss = () => this.closeSyncDialog({ localOnly: true });
            overlay.addEventListener('click', event => {
                // 只认「点在遮罩或关闭叉上」：内部控件的事件会冒泡到这里，
                // 但那时 event.target 是控件自己。
                if (event.target === overlay || event.target.closest('.sync-dialog-close')) return dismiss();
                const id = event.target.id;
                if (id === 'syncBack') {
                    if (this.syncJoinAttempt?.saving) return;
                    this.syncJoinAttempt = this.syncProof = null;
                    this.syncBusy = false;
                    return this.setSyncState(this.syncConnection ? 'connected' : 'disconnected');
                }
                // 停止同步：先问一句再断（本地断开不可逆的是「要重新输口令」这一步，
                // 云端与其他设备不受影响，所以文案要说清这两点）。
                if (id === 'syncRetry') return this.retrySyncAfterHalt();
                if (id === 'syncPause' || id === 'syncResume') return this.setPersonalPause(id === 'syncPause');
                if (id === 'syncStop' || id === 'syncRevokeCurrent') {
                    this.revokeCurrent = id === 'syncRevokeCurrent';
                    return this.setSyncState('confirm_stop');
                }
                if (id === 'syncStopBack') return this.setSyncState(this.syncHalted ? 'halted' : 'connected');
                if (id === 'syncStopConfirm') return this.confirmStopSync();
                // 撤销全部旧设备并重新连接：也是危险操作（会踢掉其他设备），
                // 但从**次级链接**进入，且确认态要求重新输入口令。
                if (id === 'syncResetDevices') return this.requestResetDevices();
                if (id === 'syncResetLocal') return dismiss();
                if (id === 'syncResetBack' && this.syncBusy) return dismiss();
                if (id === 'syncResetBack') return this.setSyncState(this.syncConnection ? 'connected' : 'exists');
                if (id === 'syncResetConfirm') return this.confirmResetDevices();
                if (id === 'syncCheck') return this.submitSyncPassphrase();
                if (id === 'syncCreate') return this.createSyncSpace();
                if (id === 'syncCompare') return this.connectSyncSpace('compare');
                if (id === 'syncPull') return this.connectSyncSpace('cloud');
                if (id === 'syncPush') return this.connectSyncSpace('local');
                if (id === 'syncDiscardPending') return this.discardOrphanPending();
                if (id === 'syncExportNavigation' && this.needsNavigationRecovery()) return this.exportLocalNavigation();
                if (id === 'syncSaveNavigation' && this.needsNavigationRecovery()) return this.retryNavigationRecovery();
                if (id === 'syncRecoveryExport') return this.exportSyncRecovery();
                if (id === 'syncOtherRecoveryExport') return this.exportSyncRecovery(this.syncOtherRecovery);
                if (event.target.dataset?.syncSide) return this.exportSyncSide(event.target.dataset.syncSide, event.target.dataset.copy === 'true');
                // 立即同步：先看云端有没有新内容，再把本地待上传的排出去。
                // 手动同步必须有自己的忙碌态：云端没有变化时状态不变，
                // 若只靠 setSyncStatus 重绘，点下去会毫无反馈。
                if (id === 'syncNow') return this.runManualSync();
                if (id === 'syncConflictExport') return this.exportSyncConflict();
                if (id === 'syncConflictCloud' || id === 'syncConflictLocal') {
                    return this.resolveSyncConflict(id === 'syncConflictCloud' ? 'cloud' : 'local').catch(error => {
                        this.syncError = '未能完成同步，请重新核对。' + error.message;
                        this.renderSyncDialog();
                    });
                }
            });
            overlay.addEventListener('keydown', event => {
                if (event.key === 'Tab' && overlay.contains(document.activeElement)) {
                    const controls = [...overlay.querySelectorAll('button, input, select, textarea, summary, a[href], [tabindex]')]
                        .filter(el => !el.disabled && !el.hidden && el.tabIndex !== -1 && el.getClientRects().length);
                    const first = controls[0], last = controls.at(-1);
                    if (first && document.activeElement === (event.shiftKey ? first : last)) {
                        event.preventDefault();
                        (event.shiftKey ? last : first).focus();
                    }
                    return;
                }
                if (event.key === 'Escape') {
                    if (nestedEscape(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    return dismiss();
                }
                // 口令框里按回车 = 点「检查并连接」；撤销设备的确认框里回车 = 确认撤销。
                if (event.key === 'Enter' && event.target.tagName === 'INPUT') {
                    event.preventDefault();
                    if (event.target.id === 'syncResetPassphrase') return this.confirmResetDevices();
                    if (event.target.id === 'syncPassphrase' || event.target.id === 'syncPassphraseConfirm') return this.submitSyncPassphrase();
                }
            });
            this.renderSyncDialog();
            const first = overlay.querySelector('#syncDialogBody input, #syncDialogBody button');
            const target = first && !first.disabled ? first : overlay.querySelector('#syncClose');
            target?.focus({ preventScroll: true });
        }

        async closeSyncDialog({ localOnly = false } = {}) {
            const join = this.syncJoinAttempt;
            const attempt = join || this.syncResetAttempt;
            const owns = () => (join ? this.syncJoinAttempt : this.syncResetAttempt) === attempt;
            if (join) {
                join.cancelled = true;
                this.syncBusy = false;
            }
            const owner = attempt?.owner;
            attempt?.reader?.abort(new Error('确认流程已关闭'));
            if (attempt?.posting) {
                attempt.posting.abort(new Error('确认流程已关闭'));
                this.showToast('撤销结果未确认，请先核对设备状态，再决定是否重新撤销。', 'error');
            }
            if (attempt?.reader || attempt?.posting || (!attempt && this.syncResetOperationId)) this.syncBusy = false;
            const revoked = attempt?.material && owner.spaceId && (localOnly || !this.syncConnection) &&
                attempt.material.spaceId === owner.spaceId && attempt.material.generation > owner.generation;
            if (attempt?.saving || revoked) {
                if (attempt.disconnecting) return;
                attempt.disconnecting = attempt.cancelled = true;
                this.syncBusy = true;
                try {
                    // 事务提交后才关闭时，只允许补偿断开此次写入的确切记录。
                    const saved = attempt.saving && await attempt.saving.catch(() => null);
                    if (!owns()) return;
                    // 普通连接未提交时原记录仍有效，无需推进断开代次。
                    if (!join || saved) {
                        if (owner.conn !== this.syncConnEpoch || (this.syncConnection && !this.syncContextHeld(owner))) throw new Error('连接已变化');
                        this.syncConnection = null;
                        const target = saved?.connection || owner;
                        const epoch = saved?.connEpoch ?? owner.conn ?? 0;
                        const current = () => owns() && !this.syncConnection && owner.conn === this.syncConnEpoch;
                        const detached = await this.persistSyncRecord({
                            guard: { ...target, localRevision: this.localRevision, isCurrent: current },
                            connection: null, connEpoch: epoch + 1, pending: null, claim: null
                        }, { compensate: saved, accept: current });
                        if (!owns()) return;
                        if (!this.syncConnection && this.syncConnEpoch === detached.connEpoch &&
                            this.syncRecordRevision === detached.revision) {
                            this.syncConflict = this.syncCloud = this.syncUploadedPayloadKey = null;
                            this.setSyncStatus('local');
                            this.setSyncState('disconnected');
                            this.notifySyncPeers('stopped');
                        }
                    }
                } catch (error) {
                    if (!owns()) return;
                    this.syncError = '本机断开未保存，请重试或导出当前输入后刷新。' + error.message;
                    return;
                } finally {
                    attempt.disconnecting = false;
                    if (owns()) {
                        this.syncBusy = false;
                        this.renderSyncDialog();
                    }
                }
            }
            if (this.syncDialogEl) {
                const trigger = this.syncReturnFocus;
                const restore = this.syncDialogEl.contains?.(document.activeElement);
                this.syncDialogEl.remove();
                this.syncDialogEl = this.syncReturnFocus = null;
                if (restore && trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
            }
            this.syncJoinAttempt = null;
            // 口令与证明只服务于这次流程，关掉即弃。
            this.syncResetAttempt = this.syncResetTarget = this.syncResetOperationId = null;
            this.syncProof = null;
            this.syncSpaceInfo = null;
        }

        /** 手动同步：忙碌态由按钮自己承担，云端无变化时也能看见反馈。 */
        async runManualSync() {
            if (this.syncBusy || !this.syncConnection) return;
            this.syncBusy = true;
            this.setSyncState('connected');
            try {
                if (this.v3 && this.syncPending) return await this.onSyncOnline('manual');
                await this.syncPullCheck();
                if (this.syncPending && !this.syncConflict && !this.syncConnection?.comparison) this.scheduleSyncUpload();
            } finally {
                this.syncBusy = false;
                // 同步过程中可能被服务端判成暂停/停用，此时也必须重绘，
                // 否则「重试同步」会一直停在忙碌态的禁用状态。
                if (this.syncDialogEl) this.renderSyncDialog();
            }
        }

        updateNavigationRecovery() {
            const dialog = this.syncDialogEl;
            const panel = dialog?.querySelector('#syncNavigationRecovery');
            if (!panel) return;
            const hide = !this.needsNavigationRecovery();
            if (hide && panel.contains?.(document.activeElement)) {
                dialog.querySelector('#syncClose')?.focus({ preventScroll: true });
            }
            panel.hidden = hide;
        }

        renderSyncDialog() {
            const dialog = this.syncDialogEl;
            const body = dialog && dialog.querySelector('#syncDialogBody');
            if (!body) return;
            this.updateNavigationRecovery();
            const notice = dialog.querySelector('#syncLocalNotice');
            if (notice) notice.hidden = true;
            // 重绘会移除原焦点节点。先移到常驻关闭按钮，其他弹层的焦点保持原位。
            const replacingFocus = body.contains?.(document.activeElement);
            if (replacingFocus) dialog.querySelector('#syncClose')?.focus();
            const review = this.syncConnection && this.pendingNeedsReview() ? `<p class="sync-error">历史任务的空间或设备归属无法确认，已暂停上传。请先导出历史任务，再核对本机与云端。裁决后将替换原任务。
                <button type="button" class="sync-link" data-sync-side="pending">导出历史任务</button></p>` : '';
            const recovery = [this.syncRecovery, this.syncOtherRecovery].map((point, index) => {
                if (!point) return '';
                const label = point.direction === 'cloud' ? '云端' : '本机';
                return `<p class="sync-note">${label}恢复副本 · ${this.esc(new Date(point.savedAt).toLocaleString('zh-CN'))}<br>
                    ${this.esc(this.navigationCounts(point.config))}
                    <button type="button" class="sync-link" id="${index ? 'syncOtherRecoveryExport' : 'syncRecoveryExport'}">导出${label}副本</button></p>`;
            }).join('');
            if (this.syncStopRetry) {
                body.innerHTML = `<p class="sync-error" role="alert">${this.esc(this.syncDisconnectNotice)}</p>
                    ${review}${recovery}
                    <button type="button" class="btn btn-primary" id="syncStopConfirm" ${this.syncBusy ? 'disabled' : ''}>重试停止本机同步</button>`;
                return;
            }
            if (this.hasOrphanPending()) {
                body.innerHTML = `<p class="sync-error">本机存在无法确认归属的历史任务，可能含有唯一的导航正文。请先导出保存。保留任务期间暂停连接和上传。</p>
                    <button type="button" class="btn" data-sync-side="pending">导出历史任务</button>
                    ${recovery}
                    <button type="button" class="btn btn-danger" id="syncDiscardPending" ${this.storagePaused || this.syncBusy ? 'disabled' : ''}>放弃历史任务</button>`;
                return;
            }
            if (this.syncState === 'connected' && this.syncConnection?.personalPaused) {
                body.innerHTML = `
                    <p class="sync-state">本机已暂停同步</p>
                    <p class="sync-note">本机保留授权和待传内容，修改只保存在本机。恢复时先核对云端。其他设备可继续同步。</p>
                    ${review}${recovery}
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncStop" ${this.syncBusy ? 'disabled' : ''}>停止同步</button>
                        <button type="button" class="btn btn-primary" id="syncResume" ${this.syncBusy ? 'disabled' : ''}>恢复同步</button>
                    </div>`;
                return;
            }
            if (this.syncState === 'connected' && this.syncStatus === 'conflict' && this.syncConflict) {
                // 冲突态：两个候选都还在，选之前可以先导出。
                const conflict = this.syncConflict;
                const sides = ['local', 'cloud'].map(side => {
                    const label = side === 'local' ? '本机' : '云端';
                    return `<p class="sync-note">${label} · ${this.esc(this.navigationCounts(conflict[side].config))}<br>
                        <button class="sync-link" type="button" data-sync-side="${side}">导出${label}配置</button>
                        <button class="sync-link" type="button" data-sync-side="${side}" data-copy="true">复制${label}配置</button></p>`;
                }).join('');
                const differences = this.syncDiffSummary(conflict.local.config, conflict.cloud.config);
                body.innerHTML = `
                    <p class="sync-state" role="status">${this.esc(SYNC_STATUS_TEXT.conflict)}</p>
                    <p class="sync-note">${review ? '请核对本机与云端配置' : '本机与云端不一致'} · 最近更新 ${this.esc(conflict.updatedAt ? this.syncRelTime(conflict.updatedAt) : '—')} · 本机有一份未上传的修改</p>
                    <p class="sync-hint">两份都完整保留，选择其中一份覆盖另一份。选之前可以先导出。</p>
                    ${this.v3 ? '<strong class="sync-direction">云端与本机的差异（以本机为基准）</strong>' : ''}
                    <ul class="sync-diff-list">${differences.map(item => `<li>${this.esc(item)}</li>`).join('')}</ul>
                    ${this.v3 ? '<div class="sync-compare">'+sides+'</div>' : sides}
                    ${review}${recovery}
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncConflictExport">导出两端核对文件（仅供比较）</button>
                        <button type="button" class="btn" id="syncStop">停止同步</button>
                        <button type="button" class="btn" id="syncConflictCloud">采用云端并覆盖本机</button>
                        <button type="button" class="btn" id="syncConflictLocal">保留本机并覆盖云端</button>
                    </div>`;
                return;
            }
            if (this.syncState === 'connected') {
                const space = this.syncConnection || {};
                const cloud = this.syncCloud || {};
                const status = this.syncConnection ? this.syncStatus : 'local';
                const mark = status === 'synced' && !this.syncError && !this.syncBusy ? 'done'
                    : this.syncBusy || status === 'syncing' ? 'busy' : 'idle';
                const label = this.v3 && mark === 'busy' ? '同步中'
                    : this.v3 && status === 'synced' ? (this.syncError ? '需要检查同步' : '上次同步成功')
                    : SYNC_STATUS_TEXT[status] || '已连接';
                body.innerHTML = `
                    <p class="sync-state" role="status" data-mark="${mark}">${this.esc(label)}</p>
                    <p class="sync-note">云端空间 <code>${this.esc(String(space.spaceId || '').slice(0, 8))}</code> · 最近更新 ${this.esc(cloud.updatedAt ? this.syncRelTime(cloud.updatedAt) : '—')}</p>
                    ${review}${recovery}
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    ${review ? '' : '<p class="sync-hint">其他设备用同一口令连接，本机修改自动同步。</p>'}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncStop" ${this.syncBusy ? 'disabled' : ''}>停止同步</button>
                        <button type="button" class="btn" id="syncPause" ${this.syncBusy ? 'disabled' : ''}>暂停本机同步</button>
                        <button type="button" class="btn" id="syncNow" ${this.syncBusy ? 'disabled' : ''} aria-busy="${this.syncBusy ? 'true' : 'false'}">${this.syncBusy ? '<span class="sync-spinner" aria-hidden="true"></span>同步中…' : '立即同步'}</button>
                    </div>
                    ${this.v3 ? `<details class="sync-devices" ${dialog.querySelector('.sync-devices')?.open ? 'open' : ''}><summary>设备管理</summary>
                        <div class="sync-device"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="3"/><path d="M8 21h8m-4-4v4"/></svg>当前设备</div>
                        <button type="button" class="sync-link" id="syncRevokeCurrent" ${this.syncBusy ? 'disabled' : ''}>撤销本设备</button>
                        <p class="sync-note">仅停止这台设备的同步，保留本机导航和云端空间。</p>` : ''}
                    <p class="sync-note sync-danger-zone"><button type="button" class="sync-link" id="syncResetDevices" ${this.syncBusy ? 'disabled' : ''}>撤销全部旧设备并重新连接</button><br>其他设备会立刻停止同步，需要重新输入口令才能再连；本机导航与云端内容都不动。</p>${this.v3 ? '</details>' : ''}`;
                return;
            }
            if (this.syncState === 'halted' && this.syncConnection) {
                // 两种暂停共用这一屏，但**文案不同**——各自说清「为什么会停、你现在能做什么」。
                // 总暂停是整台服务停了（等一会儿自动恢复，也可以手动重试）；
                // 空间停用只影响这一个空间（等管理员重新启用它）。
                const paused = this.syncHalted === 'paused';
                body.innerHTML = `
                    <p class="sync-state">${paused ? '同步服务已被暂停' : '空间已被停用'}</p>
                    <p class="sync-note">${paused
                        ? '管理员暂停了同步服务，恢复后会自动继续。'
                        : `云端空间 <code>${this.esc(String(this.syncConnection.spaceId || '').slice(0, 8))}</code> 已被管理员停用。`}</p>
                    <p class="sync-hint">本机导航不受影响。${paused
                        ? '管理员恢复后无需操作，也可以现在就重试。'
                        : '管理员重新启用后点「重试同步」即可继续。'}</p>
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncStop">停止同步</button>
                        <button type="button" class="btn btn-primary" id="syncRetry" ${this.syncBusy ? 'disabled' : ''}>重试同步</button>
                    </div>`;
                return;
            }
            if (this.syncState === 'confirm_stop') {
                body.innerHTML = `
                    <p class="sync-state">${this.revokeCurrent ? '撤销本设备授权？' : '停止同步？'}</p>
                    <p class="sync-note">本机导航会原样保留。停止将移除本机连接，重新连接需要口令。离线时无法确认服务端撤销结果。云端空间与其他设备不受影响。</p>
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncStopBack">返回</button>
                        <button type="button" class="btn btn-primary" id="syncStopConfirm" ${this.syncBusy ? 'disabled' : ''}>${this.syncBusy ? '停止中…' : this.revokeCurrent ? '确认撤销本设备' : '确认停止同步'}</button>
                    </div>`;
                return;
            }
            if (this.syncState === 'not_found') {
                // 邀请功能关闭时不画邀请码输入框：只凭口令即可创建。文案要说清这一步
                // 会上传本机配置，因为按钮一点就建空间。
                const needsInvite = this.syncInviteRequired !== false;
                body.innerHTML = `
                    <p class="sync-state">该口令还没有云端空间</p>
                    ${needsInvite
                        ? `<label class="ui-dialog-field"><span>邀请码</span><input id="syncInvite" type="text" autocomplete="off" spellcheck="false" placeholder="xxxx-xxxx-xxxx-xxxx-xxxx-xxxx"></label>
                    <p class="sync-hint">需要管理员发放的一次性邀请码。将把本机导航上传为新空间。</p>`
                        : `<p class="sync-hint">将把本机导航上传为云端空间，其他设备输入同一口令即可连接。</p>`}
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncBack">返回</button>
                        <button type="button" class="btn btn-primary" id="syncCreate" ${this.syncBusy ? 'disabled' : ''}>${this.syncBusy ? '创建中…' : '用本机配置创建'}</button>
                    </div>`;
                return;
            }
            if (this.syncState === 'exists') {
                const info = this.syncSpaceInfo || {};
                body.innerHTML = `
                    <p class="sync-state">该口令已存在云端空间</p>
                    <p class="sync-note">最近更新 ${this.esc(info.updatedAt ? this.syncRelTime(info.updatedAt) : '—')} · ${this.esc(String(info.entryCount ?? 0))} 个条目</p>
                    <p class="sync-hint">内容相同会直接连接。有差异时可先导出，再选择保留哪一份。</p>
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        <button type="button" class="btn" id="syncBack">返回</button>
                        <button type="button" class="btn" id="syncCompare" ${this.syncBusy ? 'disabled' : ''}>比较并连接</button>
                    </div>
                    <p class="sync-note sync-danger-zone"><button type="button" class="sync-link" id="syncResetDevices" ${this.syncBusy ? 'disabled' : ''}>撤销全部旧设备并重新连接</button><br>其他设备会立刻停止同步，需要重新输入口令才能再连；云端内容不动。</p>`;
                return;
            }
            if (this.syncResetAttempt?.cancelled) {
                body.innerHTML = `<p class="sync-state">仅保存在本机</p>
                    <p class="sync-error" role="alert">${this.esc(this.syncError || '正在断开本机授权')}</p>
                    <button type="button" class="btn" id="syncResetLocal" ${this.syncBusy ? 'disabled' : ''}>重试本机断开</button>`;
                return;
            }
            if (this.syncState === 'confirm_reset' || (this.syncState === 'error' && this.syncResetOperationId)) {
                // 撤销入口的确认态。**必须有自己的文案**：这里重新输入口令是**有用的**
                // （它定位空间、证明你是持有人），与「停止同步」「空间已停用」那两屏
                // 的告知正好相反——所以绝不能让这一屏落到别的确认态上。
                body.innerHTML = `
                    <p class="sync-state">${this.syncResetAttempt?.material ? '核对新设备授权' : '撤销全部旧设备？'}</p>
                    <p class="sync-note">${this.syncResetAttempt?.material
                        ? '重试仅核对新授权并保存到本机。关闭后放弃本次授权，仅保留本机导航。'
                        : '其他设备会立刻停止同步，需要重新输入口令才能再连。本机导航与云端内容都不动。'}</p>
                    <label class="ui-dialog-field"><span>重新输入口令</span><input id="syncResetPassphrase" type="password" autocomplete="current-password" spellcheck="false" placeholder="用于确认这是你的空间"></label>
                    ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                    <div class="ui-dialog-actions sync-actions">
                        ${this.syncResetAttempt?.material
                            ? '<button type="button" class="btn" id="syncResetLocal">仅保存在本机</button>'
                            : '<button type="button" class="btn" id="syncResetBack">返回</button>'}
                        <button type="button" class="btn btn-danger" id="syncResetConfirm" ${this.syncBusy ? 'disabled' : ''}>${this.syncResetAttempt?.material ? '核对并保存新授权' : this.syncBusy ? '撤销中…' : '确认撤销全部旧设备'}</button>
                    </div>`;
                if (replacingFocus && !this.syncBusy) dialog.querySelector('#syncResetPassphrase')?.focus();
                return;
            }
            // disconnected / checking：口令与确认输入。
            const disabled = this.syncBusy ? 'disabled' : '';
            body.innerHTML = `
                <label class="ui-dialog-field"><span>口令</span><input id="syncPassphrase" type="password" autocomplete="new-password" spellcheck="false"></label>
                <label class="ui-dialog-field"><span>再输一次</span><input id="syncPassphraseConfirm" type="password" autocomplete="new-password" spellcheck="false"></label>
                    <p class="sync-hint">知道口令的人都能读写这个空间，口令遗失无法找回。</p>
                ${this.syncError ? `<p class="sync-error" role="alert">${this.esc(this.syncError)}</p>` : ''}
                <div class="ui-dialog-actions sync-actions">
                    <button type="button" class="btn btn-primary" id="syncCheck" ${disabled}>${this.syncBusy ? '检查中…' : '检查并连接'}</button>
                </div>`;
        }

        hasOrphanPending() {
            // 已签发重置授权时内存可能暂时断开，旧记录仍由原连接的重置流程持有。
            return !this.syncConnection && !!this.syncPending && !this.syncResetAttempt?.owner?.spaceId;
        }

        needsNavigationRecovery() {
            return this.orphanDiscarded === true && this.localRevision === 0 && !this.syncConnection && !this.syncPending;
        }

        async retryNavigationRecovery() {
            if (this.storagePaused || this.localPending) return;
            const dialog = this.syncDialogEl;
            const saved = await this.saveLocalNavigation();
            if (this.storagePaused || this.syncDialogEl !== dialog) return;
            if (!saved) return this.reportLocalSyncError(this.localError || '本机导航保存失败，请导出后重试。');
            const notice = dialog.querySelector('#syncLocalNotice');
            if (notice) notice.hidden = true;
            this.showToast('本机导航已保存，可继续连接。');
        }

        async discardOrphanPending() {
            if (!this.syncDialogEl || this.storagePaused || this.syncBusy || !this.hasOrphanPending()) return;
            const pending = this.syncPending, dialog = this.syncDialogEl;
            const current = () => !this.storagePaused && dialog === this.syncDialogEl &&
                !this.syncConnection && pending === this.syncPending;
            if (!await this.confirmAction('历史任务可能是唯一副本，请先导出。放弃后无法找回，本机导航与云端保持原样。',
                '放弃历史任务？', true, '确认放弃') || !current()) return;
            try {
                await this.persistSyncRecord({
                    guard: { localRevision: this.localRevision, discardPendingId: pending.operationId, isCurrent: current },
                    pending: null, claim: null
                });
                if (this.storagePaused) return;
                this.orphanDiscarded = this.localRevision === 0;
                this.syncProof = null;
                this.setSyncState('disconnected');
                this.notifySyncPeers('stopped');
            } catch (error) {
                if (current()) this.showToast('历史任务未能移除，请重新核对。' + error.message, 'error');
            }
        }

        releaseSyncCreation(join) {
            if (join.cancelled || this.syncJoinAttempt !== join) return false;
            this.syncJoinAttempt = this.syncProof = null;
            this.syncBusy = false;
            return true;
        }

        // 仅绑定本次网络操作，不能混入持久化的设备、任务或重试身份。
        syncNetworkGuard() {
            const epoch = this.syncNetworkEpoch;
            const mode = this.localStore?.modeEpoch;
            const current = () => mode === this.localStore?.modeEpoch && !this.localStore?.writeBlocked &&
                epoch === this.syncNetworkEpoch && (!this.v3 || navigator.onLine !== false);
            const check = () => {
                if (!current()) throw new Error('网络已变化，请联网后重新核对');
            };
            const verify = (revision, key) => {
                if (!this.v3 || !current() || !key || this.syncConnection?.revision !== revision ||
                    this.syncUploadedPayloadKey !== key || this.syncPayloadKey() !== key) return;
                this.syncVerified = { connection: this.syncConnection, revision, key, at: Date.now() };
            };
            // 复网事件可能早于提交完成通知，接入本机结果后补做一次核对。
            const recheck = () => {
                if (!current() && navigator.onLine !== false) return this.onSyncOnline();
            };
            return { current, check, verify, recheck };
        }

        beginSyncJoin() {
            const join = this.syncJoinAttempt = { owner: this.syncContextSnapshot(), network: this.syncNetworkGuard() };
            const current = () => {
                if (this.storagePaused || this.syncJoinAttempt !== join || join.cancelled) return false;
                if (join.network.current()) return true;
                this.syncBusy = false;
                this.syncProof = null;
                this.setSyncState('disconnected', '网络已变化，请联网后重新输入原口令核对空间');
                return false;
            };
            this.syncBusy = true;
            return { join, current };
        }

        /** 「检查并连接」：先本地校验，再问服务端这个口令有没有空间。 */
        async submitSyncPassphrase() {
            if (this.storagePaused || this.hasOrphanPending()) return;
            const passphrase = $('#syncPassphrase') ? $('#syncPassphrase').value : '';
            const confirm = $('#syncPassphraseConfirm') ? $('#syncPassphraseConfirm').value : '';
            const verdict = this.validateSyncPassphrase(passphrase);
            if (!verdict.ok) { this.setSyncState('disconnected', verdict.reason); return; }
            if (passphrase !== confirm) { this.setSyncState('disconnected', '两次输入的口令不一致'); return; }
            if (this.syncBusy) return;
            const { join, current } = this.beginSyncJoin();
            this.setSyncState('checking');
            try {
                const proof = await this.deriveSyncProof(passphrase);
                if (!current()) return;
                const result = await API.post('/api/sync/space/check', { proof, includeResetTarget: true });
                if (!current()) return;
                // 服务端随检查一起回邀请策略：旧服务端没有这个字段，按「需要邀请码」处理。
                this.syncInviteRequired = result.inviteRequired !== false;
                if (result.exists) {
                    this.syncProof = proof;
                    this.syncSpaceInfo = result;
                    this.syncBusy = false;
                    this.setSyncState('exists');
                } else {
                    this.syncProof = proof;
                    this.syncBusy = false;
                    this.setSyncState('not_found');
                }
            } catch (error) {
                if (!current()) return;
                this.syncBusy = false;
                this.setSyncState('disconnected', '检查失败：' + error.message);
            } finally {
                if (this.syncJoinAttempt === join && !join.cancelled) this.syncJoinAttempt = null;
            }
        }

        reportLocalSyncError(message) {
            const notice = this.syncDialogEl?.querySelector('#syncLocalNotice');
            if (notice) {
                notice.textContent = message;
                notice.hidden = false;
            }
            this.showToast(message, 'error', 8000);
        }

        canIssueSyncAuthorization() {
            if (this.storagePaused) return false;
            if (this.localRevision === 0 || this.localUnavailable || this.localPending || this.localError) {
                this.reportLocalSyncError('请先保存本机导航，再重试同步。保存失败时可先导出导航。');
                return false;
            }
            return true;
        }

        async createSyncSpace() {
            if (this.hasOrphanPending() || !this.canIssueSyncAuthorization()) return;
            const inviteCode = $('#syncInvite') ? $('#syncInvite').value.trim() : '';
            // 只有开启邀请功能时才要求邀请码；关闭后服务端忽略这个字段，
            // 这里也就不把空串发上去。
            if (this.syncInviteRequired && !inviteCode) { this.setSyncState('not_found', '请输入邀请码'); return; }
            if (this.syncBusy) return;
            const { join, current } = this.beginSyncJoin();
            // 创建请求、回执复核和授权落盘共享归属，由创建流程按实例释放。
            join.reviewingCreation = true;
            this.setSyncState('not_found');
            try {
                const body = {
                    proof: this.syncProof,
                    operationId: crypto.randomUUID(),
                    config: window.NavigationSchema.publicConfig(structuredClone(this.config)),
                    modules: this.localModulePayload()
                };
                if (inviteCode) body.inviteCode = inviteCode;
                if (!current()) return;
                const result = await API.post('/api/sync/space/create', body);
                if (!current()) return;
                // 同口令删除后重建会推进授权代次。
                const { deviceToken, spaceId, revision, generation } = result;
                if (result.success !== true || Object.hasOwn(result, 'error') ||
                    typeof deviceToken !== 'string' || !deviceToken.trim() ||
                    typeof spaceId !== 'string' || !spaceId.trim() ||
                    !Number.isSafeInteger(revision) || revision < 1 ||
                    !Number.isSafeInteger(generation) || generation < 1) {
                    throw new Error('创建回执不完整');
                }
                // 创建正文只对应初版。重放回执携带当前修订，读取时还可能再次推进。
                let cloud;
                if (revision === 1) {
                    cloud = { config: body.config, modules: body.modules, revision, generation, updatedAt: result.updatedAt };
                } else {
                    try {
                        cloud = await API.get('/api/sync/config', { token: deviceToken });
                        if (!current()) return;
                        this.validateSyncCloud(cloud, result, revision);
                    } catch {
                        // 创建已获回执。导航校验的本地 400 也应回到原口令核对流程。
                        throw new Error('创建后读取未确认');
                    }
                }
                await this.finishSyncConnection({ ...result, revision: cloud.revision, cloud }, 'compare', join);
            } catch (error) {
                if (!current()) return;
                // 复核期间继续占用创建操作。明确的邀请码拒绝仍可更正。
                const conflict = error.status === 409 || (error.status === 403 && error.code === 'space_exists');
                const inviteUsed = error.status === 403 && error.code === 'invite_used';
                const refreshed = conflict || inviteUsed ? await this.syncCheckQuiet() : null;
                if (!current()) return;
                this.syncBusy = false;
                if (refreshed?.exists) {
                    this.syncSpaceInfo = refreshed;
                    this.setSyncState('exists', '该口令已经建好空间了，请选择方向');
                    return;
                }
                // 只有明确的容量或治理拒绝能确认本次没有创建空间。
                const rejected = ['create_paused', 'sync_paused', 'space_limit', 'storage_limit', 'space_quota_exceeded'];
                if (error.status === 503 && rejected.includes(error.code)) {
                    this.setSyncState('not_found', error.message);
                    return;
                }
                if (!error.status || error.status >= 500 || (conflict && !refreshed)) {
                    this.syncProof = null;
                    this.setSyncState('disconnected', '创建结果未确认，请重新输入原口令检查空间。');
                    return;
                }
                this.setSyncState('not_found', '创建失败：' + error.message);
            } finally {
                if (this.syncJoinAttempt === join && !join.cancelled) this.syncJoinAttempt = null;
            }
        }

        async syncCheckQuiet() {
            if (this.storagePaused) return;
            try { return await API.post('/api/sync/space/check', { proof: this.syncProof, includeResetTarget: true }); }
            catch { return null; }
        }

        checkJoinSnapshot(join, { ordinary, sync }) {
            if (!this.canRunOrdinarySync() || this.syncConnection || sync?.connection || sync?.pending ||
                this.syncConnEpoch !== join.owner.conn || (sync?.connEpoch || 0) !== join.owner.conn ||
                (sync?.revision || 0) !== this.syncRecordRevision || this.syncResetEpoch !== join.owner.resetEpoch) {
                throw new Error('本机同步状态已变化，请保留当前输入并刷新后核对连接');
            }
            if (this.hasLocalDraft() || this.localError || this.localUnavailable) {
                throw new Error('请先保存或导出本机修改，再比较并连接');
            }
            if (!ordinary || ordinary.revision < this.localRevision) {
                throw new Error('无法确认本机导航版本，请先导出导航并刷新核对');
            }
            const content = config => JSON.stringify(window.NavigationSchema.publicConfig(config));
            const saved = content(ordinary.config);
            if (saved !== content(this.config) || saved !== content(this.localSaved)) {
                throw new Error('本机导航内容已变化，请先保留当前输入，刷新核对后再比较');
            }
            // 弹窗打开期间，跨页更新会暂缓应用。只追平同一正文的版本，不替换页面输入。
            if (ordinary.revision > this.localRevision) {
                this.updateLocalBackup(ordinary);
                this.localRevision = ordinary.revision;
            }
        }

        /**
         * 连接既有空间。先比较；有差异时停在裁决页，不自动覆盖任一侧。
         * 两个方向都先把**被替换的那份**写进 recovery，再动另一侧。
         */
        async connectSyncSpace(direction) {
            if (this.hasOrphanPending() || !this.canIssueSyncAuthorization()) return;
            if (this.syncBusy) return;
            const { join, current } = this.beginSyncJoin();
            this.setSyncState('exists');
            try {
                const before = await this.localStore.readJoinSnapshot();
                if (!current()) return;
                this.checkJoinSnapshot(join, before);
                const connection = await API.post('/api/sync/space/connect', { proof: this.syncProof, operationId: crypto.randomUUID() });
                if (!current()) return;
                const cloud = await API.get('/api/sync/config', { token: connection.deviceToken });
                if (!current()) return;
                const latest = await this.localStore.readJoinSnapshot();
                if (!current()) return;
                this.checkJoinSnapshot(join, latest);
                await this.finishSyncConnection({ ...connection, cloud }, direction, join);
            } catch (error) {
                if (!current()) return;
                this.syncBusy = false;
                if (error.status === 409 || error.status === 404) {
                    const refreshed = await this.syncCheckQuiet();
                    if (!current()) return;
                    if (refreshed) { this.syncSpaceInfo = refreshed; this.setSyncState(refreshed.exists ? 'exists' : 'not_found', '云端状态已变化，请重新选择'); return; }
                }
                this.setSyncState('exists', '连接失败：' + error.message);
            } finally {
                if (this.syncJoinAttempt === join && !join.cancelled) this.syncJoinAttempt = null;
            }
        }

        localModulePayload() {
            return { enabled: [], widgets: [], settings: {} };
        }

        /** 按稳定 ID 比较内容，并只比较两侧共有 ID 的相对顺序。 */
        syncDiffSummary(local, cloud) {
            const rows = [];
            const scalar = ['theme', 'themeStyle', 'showBookmarkIcons', 'searchEngine'];
            for (const key of scalar) if (JSON.stringify(local?.[key]) !== JSON.stringify(cloud?.[key])) rows.push(`${key} 设置不同`);
            const compare = (label, left, right, fields = []) => {
                const a = Array.isArray(left) ? left : [];
                const b = Array.isArray(right) ? right : [];
                const am = new Map(a.map(item => [item.id, item]));
                const bm = new Map(b.map(item => [item.id, item]));
                const added = [...bm.keys()].filter(id => !am.has(id)).length;
                const removed = [...am.keys()].filter(id => !bm.has(id)).length;
                const changed = [...am.keys()].filter(id => bm.has(id) && fields.some(key => JSON.stringify(am.get(id)?.[key]) !== JSON.stringify(bm.get(id)?.[key]))).length;
                const common = new Set([...am.keys()].filter(id => bm.has(id) && am.get(id).groupId === bm.get(id).groupId));
                const moved = am.size - removed - common.size;
                const leftOrder = a.map(item => item.id).filter(id => common.has(id));
                const rightOrder = b.map(item => item.id).filter(id => common.has(id));
                const orderChanged = leftOrder.some((id, index) => id !== rightOrder[index]);
                if (added || removed || changed || moved || orderChanged) rows.push(`${label}：新增 ${added}，移除 ${removed}，内容不同 ${changed}${moved ? '，跨类移动 ' + moved : ''}${orderChanged ? '，共有项顺序不同' : ''}`);
            };
            compare('搜索引擎', local?.searchEngines, cloud?.searchEngines, ['name', 'url']);
            compare('分类', local?.categories, cloud?.categories, ['name']);
            // 分类排序单独统计，书签只比较仍在同一分类的共有项顺序。
            const bookmarks = categories => [...(categories || [])]
                .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
                .flatMap(group => (group.bookmarks || []).map(item => ({ ...item, groupId: group.id })));
            compare('书签', bookmarks(local?.categories), bookmarks(cloud?.categories), ['title', 'url', 'iconUrl', 'allRank']);
            return rows.length ? rows : ['两侧数据没有内容差异'];
        }

        // 连接与代次一起落盘。已有空间先比较，重置设备还需用新授权重新读取正文。
        async finishSyncConnection(material, direction, join = null, network = null) {
            network ||= join?.network || this.syncNetworkGuard();
            network.check();
            if (this.storagePaused || this.hasOrphanPending()) return;
            const resetting = direction === 'reset';
            const attempt = resetting ? this.syncResetAttempt : join;
            const context = join?.owner || (resetting && this.syncContextSnapshot());
            const held = () => context.spaceId ? this.syncContextHeld(context)
                : !this.syncConnection && this.syncConnEpoch === context.conn && this.canRunOrdinarySync(true);
            const active = () => !this.storagePaused && (!attempt || (attempt === (join ? this.syncJoinAttempt : this.syncResetAttempt) && !attempt.cancelled && held()));
            if (resetting) {
                const reader = new AbortController();
                if (attempt) attempt.reader = reader;
                const signal = reader.signal;
                const cancelled = new Promise((_, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
                const timer = setTimeout(() => reader.abort(new Error('新授权读取超时')), 20000);
                let cloud;
                try {
                    cloud = await Promise.race([API.get('/api/sync/config', { token: material.deviceToken, signal }), cancelled]);
                } finally {
                    clearTimeout(timer);
                    if (attempt) attempt.reader = null;
                    network.check();
                }
                if (!active() || signal.aborted) throw new Error('确认流程已关闭');
                if (attempt && !attempt.valid()) throw new Error('重试已过期，请重新确认');
                const target = context.spaceId || this.syncResetTarget?.spaceId;
                if (!held() || material.spaceId !== target) throw new Error('设备授权已变化，请重新核对');
                this.validateSyncCloud(cloud, material, material.revision);
                material = { ...material, cloud, revision: cloud.revision };
                direction = 'compare';
            }
            const localConfig = window.NavigationSchema.publicConfig(structuredClone(this.config));
            const cloudContent = material.cloud;
            const alreadyEqual = !!cloudContent && this.syncContentEqual(localConfig, cloudContent.config,
                this.localModulePayload(), cloudContent.modules);
            if (alreadyEqual) direction = 'same';
            else if (direction === 'compare') direction = 'conflict';
            // 只有**替换**才有「替换前的副本」。新建空间时云端本来就没有内容，
            // 那时写一份空的 recovery 只会在界面上写出一句没有意义的
            // 「已保留替换前的副本（云端）」——判据就取「这次动的是哪一侧」。
            const recovery = direction === 'same' || direction === 'conflict'
                ? this.syncRecovery
                : direction === 'cloud'
                ? { direction: 'local', savedAt: Date.now(), config: localConfig, modules: this.localModulePayload() }
                : material.cloud
                    ? { direction: 'cloud', savedAt: Date.now(), config: material.cloud.config, modules: material.cloud.modules || {} }
                    : null;
            const connection = {
                spaceId: material.spaceId,
                deviceToken: material.deviceToken,
                generation: material.generation,
                revision: material.revision,
                connectedAt: Date.now()
            };
            if (direction === 'conflict') connection.comparison = cloudContent;
            const adoption = direction === 'cloud' ? {
                guard: { ...this.syncConnection, localRevision: this.localRevision },
                adopt: cloudContent.config, pending: null, claim: null
            } : null;
            const equalKey = adoption ? this.syncPayloadKey({ config: cloudContent.config, modules: cloudContent.modules })
                : direction === 'same' ? this.syncPayloadKey() : null;
            try {
                // ⚠️ 连接代次的递增必须和「写入连接」在**同一次**落盘里（与 clearSyncConnection
                // 同一个规矩）。只在内存里 +1 的话，记录里的代次还是旧值，而之后每一次
                // `persistSyncRecord` 都会拿「内存的新代次」去比「记录里的旧代次」——
                // 于是连接明明建好了，紧接着的上传/指纹落盘全被事务拒掉，
                // 症状是刚连上就显示「同步失败」（真实浏览器验收抓到过）。
                const patch = {
                    ...adoption, connection, recovery, connEpoch: (this.syncConnEpoch || 0) + 1,
                    ...(equalKey ? { uploadedPayloadKey: equalKey } : {}),
                    ...(resetting ? { pending: null, claim: null, uploadedPayloadKey: equalKey, lastSuccessAt: equalKey ? Date.now() : null } : {})
                };
                if (attempt) {
                    patch.guard = { ...attempt.owner, localRevision: this.localRevision, isCurrent: () => network.current() && active() };
                    attempt.saving = Promise.resolve().then(() => this.persistSyncConnection(patch, { defer: true, network }));
                }
                const saved = await (attempt ? attempt.saving : this.persistSyncConnection(patch, { network }));
                if (!active()) return;
                if (attempt) {
                    this.syncConnEpoch = saved.connEpoch;
                    this.applySyncRecord(saved);
                }
                if (join) join.saving = null;
                if (adoption) this.adoptCloudConfig(cloudContent, saved.ordinary, true);
            } catch (error) {
                if (!active()) return;
                if (attempt) attempt.saving = null;
                network.check();
                if (join?.reviewingCreation) this.releaseSyncCreation(join);
                else this.syncBusy = false;
                this.syncConnection = null;
                if (resetting) this.setSyncStatus('failed');
                // 代次不匹配 = 另一个标签页刚刚停止/删除/重连了：不能把这一份凭据写回去，
                // 也不能重试（重试就是在覆盖别人的状态），只能请用户重来一次。
                this.setSyncState('error', error.code === 'epoch'
                    ? '连接状态已被其它标签页改动，请重新打开同步'
                    : '未能保存到本机，连接未建立：' + error.message);
                return;
            }
            this.syncConnection = connection;
            this.syncDisconnectNotice = '';
            this.syncConflict = null;
            this.syncUploadedPayloadKey = equalKey;
            if (resetting) this.syncResetAttempt = this.syncResetTarget = this.syncResetOperationId = null;
            let cloud = material.cloud || null;
            try {
                if (direction === 'local') {
                    network.check();
                    const written = await this.writeCloudConfig(material.deviceToken, connection.revision);
                    if (this.storagePaused) return;
                    network.check();
                    connection.revision = written.revision;
                    await this.persistSyncConnection({ connection, recovery }, { network });
                    if (this.storagePaused) return;
                    // 上传成功后云端就是刚写下的这一版：把版本号与时间补上，
                    // 否则状态行会一直显示上传**前**的版本（或一个空的「—」）。
                    cloud = { revision: written.revision, updatedAt: Date.now() };
                }
            } catch (error) {
                // 凭据已经落盘（连接算建立了），失败的是这一方向的内容替换。
                // 说清是哪一半没成，别笼统报「连接失败」——两者的下一步不一样。
                this.syncBusy = false;
                this.setSyncState('error', direction === 'local'
                    ? '已连接，但上传云端失败：' + error.message
                    : '已连接，但采用云端配置失败：' + error.message);
                return;
            }
            this.syncBusy = false;
            this.syncProof = null;
            this.syncCloud = cloud;
            this.setSyncState('connected');
            this.syncBackoffMs = 0;
            // 保存授权期间仍可能发生本机编辑。新输入须与刚读取的云端正文重新比较。
            const editedDuringConnect = (resetting || join) && equalKey && this.syncPayloadKey() !== equalKey;
            if (direction === 'conflict' || editedDuringConnect) {
                this.syncConflict = {
                    local: { config: window.NavigationSchema.publicConfig(structuredClone(this.config)), modules: this.localModulePayload() },
                    cloud: { config: cloudContent.config, modules: cloudContent.modules || {} },
                    baseRevision: cloudContent.revision,
                    updatedAt: cloudContent.updatedAt
                };
                this.setSyncStatus('conflict');
                if (editedDuringConnect) {
                    this.syncUploadedPayloadKey = null;
                    try {
                        await this.persistSyncRecord({
                            connection: { ...connection, comparison: cloudContent },
                            uploadedPayloadKey: null, lastSuccessAt: null
                        }, { network });
                    } catch (error) {
                        this.syncError = '比较状态未保存，请保留两端副本并重新核对：' + error.message;
                        this.renderSyncDialog();
                    }
                }
                this.notifySyncPeers('changed');
                this.startSyncPolling();
                return;
            }
            if (!equalKey) {
                this.syncUploadedPayloadKey = this.syncPayloadKey();
                await this.persistSyncConnection({ uploadedPayloadKey: this.syncUploadedPayloadKey }, { network });
            }
            if (this.storagePaused) return;
            if (equalKey) network.verify(connection.revision, equalKey);
            this.setSyncStatus('synced');
            this.notifySyncPeers('changed');
            this.startSyncPolling();
            this.showToast(direction === 'cloud' ? '已连接，已采用云端配置'
                : resetting ? '已撤销全部旧设备，两侧内容一致，本机已重新连接'
                    : direction === 'same' ? '两侧内容一致，已连接同步'
                        : '已连接，已上传本机配置');
            return network.recheck();
        }

        /** 「3 分钟前」这类相对时间。不走 Intl（首屏预算），也不引库。 */
        syncRelTime(timestamp) {
            const delta = Date.now() - Number(timestamp || 0);
            if (!Number.isFinite(delta) || delta < 60000) return '刚刚';
            if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`;
            if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`;
            return `${Math.floor(delta / 86400000)} 天前`;
        }

        async writeCloudConfig(token, revision) {
            if (this.storagePaused) throw new Error('存储版本已变化，已暂停同步');
            return API.post('/api/sync/config', {
                revision,
                operationId: crypto.randomUUID(),
                config: window.NavigationSchema.publicConfig(structuredClone(this.config)),
                modules: this.localModulePayload()
            }, { token });
        }

        protectLateLocalEdit() {
            if (this.localPending) return;
            this.localError ||= '本机有新输入尚未保存，请先保存或导出';
            this.setLocalStatus(this.localError, true);
        }

        adoptCloudConfig(cloud, ordinary, unchanged) {
            this.localRevision = ordinary.revision;
            this.localSaved = structuredClone(ordinary.config);
            this.updateLocalBackup(ordinary);
            this.localChannel?.postMessage(ordinary.revision);
            if (!unchanged) {
                return this.protectLateLocalEdit();
            }
            this.config = structuredClone(cloud.config);
            this.applyTheme();
            this.render();
            if (this.editLayout) this.renderLocalSettings();
        }

        exportSyncRecovery(point = this.syncRecovery) {
            if (!point) return;
            const payload = { schemaVersion: 1, direction: point.direction, savedAt: point.savedAt,
                config: window.NavigationSchema.publicConfig(point.config), modules: point.modules };
            this.downloadNavigation(JSON.stringify(payload), 'application/json', 'pabu-sync-' + point.direction + '-recovery.json');
        }

        async exportSyncSide(side, copy) {
            const source = side === 'pending' && this.pendingNeedsReview() ? this.syncPending.content
                : ['local', 'cloud'].includes(side) && this.syncConflict?.[side];
            if (!source) return;
            const config = window.NavigationSchema.publicConfig(source.config);
            const text = JSON.stringify({ schemaVersion: 1, config });
            if (!copy) return this.downloadNavigation(text, 'application/json', 'pabu-' + side + '.json');
            try {
                await navigator.clipboard.writeText(text);
                this.showToast('已复制' + (side === 'local' ? '本机' : '云端') + '配置');
            } catch { this.showToast('无法访问剪贴板，请使用导出', 'error'); }
        }

        /** 只挂页脚入口。对话框本体是临开临建的，监听器在那时挂（见 openSyncDialog）。 */
        bindSyncDialog() {
            const button = $('#syncBtn');
            if (button) button.onclick = () => this.openSyncDialog();
        }

        // ==================== 口令空间：自动同步与冲突 ====================
        //
        // 与上面「连接流程」那个状态机是两个轴：`syncState` 是对话框走到哪一步，
        // `syncStatus` 是**数据**的状态（设计文档 §5 的六个词）。别合并。
        //
        // 四条不能改坏的约定（都有用例钉着）：
        //   1. **先落盘再发**：待上传内容与 operationId 在 POST 之前写进 IndexedDB，
        //      响应丢了/页面关了，重启还能用同一个 ID 重放（服务端同 ID 同内容
        //      返回原结果，不重复写）。
        //   2. **单飞**：本标签页一次只有一个上传在途，跨标签页靠记录里的 claim。
        //      在途期间的新改动只置一个「还有下一轮」，绝不开第二条连接。
        //   3. 连接归属变化时丢弃旧响应。同一连接按实际上传内容确认基线，
        //      上传期间的新编辑由下一轮补传，采用云端前再次核对本机记录和输入。
        //   4. **只有真成功才显示已同步**：服务端确认 **且** 此后没有新的本地修改。

        /**
         * 本机是否有「还没来得及同步的输入」。形状与管理员侧的 hasAdministratorDraft 相同。
         * ⚠️ 不含同步对话框自己（`#syncDialog`）：开着它只是看着状态，不是草稿——
         * 算进去的话，用户在对话框里站着不动，云端的新内容就永远采用不进来。
         */
        hasLocalDraft() {
            return !!this.editLayout || this.localSettingsChanged() || this.localPending > 0
                || !!document.querySelector('.ui-dialog-overlay:not(#syncDialog)');
        }

        /**
         * 没有待上传内容时的状态词：本机内容真的都上去了才是「已同步」。
         * 六词表里没有「在线但有未上传改动」这一项，那种情况用「同步中」
         * （它确实在等防抖/在途），离线才是「离线，待同步」。
         */
        syncSettledStatus() {
            if (this.localError || this.localPending || this.localSettingsChanged()) return 'pending';
            if (this.syncUploadedPayloadKey === this.syncPayloadKey()) return 'synced';
            return navigator.onLine === false ? 'pending' : 'syncing';
        }

        setSyncStatus(status) {
            if (status === 'synced' && this.localSettingsChanged()) status = 'pending';
            // ⚠️ 所有的状态变更都走这里（别处直接赋值 this.syncStatus 会绕过
            // markSyncEntry，症状是页脚停在「同步中」而对话框已经显示「已同步」）。
            if (this.syncStatus === status) { this.markSyncEntry(); return; }
            this.syncStatus = status;
            this.markSyncEntry();
            this.renderSyncDialog();
        }

        /** 本地持久化成功后**唯一**的同步触发点。 */
        markSyncDirty() {
            // 采用云端由同步事务同时提交导航和基线。这里仅调度个人编辑。
            if (this.syncAdopting || this.pendingNeedsReview()) return;
            if (!this.syncConnection || !this.canRunOrdinarySync() || this.localUnavailable) return;
            if (this.syncStatus === 'conflict') return;   // 冲突未决时不动，等用户选
            if (this.syncHalted) return;   // 空间已停用
            this.setSyncStatus(navigator.onLine === false ? 'pending' : 'syncing');
            this.scheduleSyncUpload();
        }

        /**
         * 排一次上传：500ms 防抖 + 2s 上限。
         *
         * 两个定时器是**一起**用的：防抖保证「连续敲键盘只传一次」，上限保证
         * 「一直敲就一直不传」。只有防抖的话，用户连续编辑 10 秒，云端 10 秒
         * 都拿不到东西；只有上限的话，每 2 秒都会发一次。
         */
        scheduleSyncUpload() {
            if (this.syncResumeCheck && this.syncContextHeld(this.syncResumeCheck)) return;
            if (!this.syncConnection || !this.canRunOrdinarySync() || this.syncStatus === 'conflict') return;
            if (this.pendingNeedsReview() || this.syncHalted || this.syncQuotaBlocked()) return;
            clearTimeout(this.syncDebounceTimer);
            this.syncDebounceTimer = setTimeout(() => this.startSyncUpload(), SYNC_DEBOUNCE_MS);
            // ⚠️ 上限只在**本批第一次脏**时起算：已经排着就不再重置，
            // 否则连续改动会一直把它往后推，等于没有上限。
            if (!this.syncMaxWaitTimer) {
                this.syncMaxWaitTimer = setTimeout(() => this.startSyncUpload(), SYNC_MAX_WAIT_MS);
            }
        }

        startSyncUpload() {
            if (!this.canRunOrdinarySync()) return;
            clearTimeout(this.syncDebounceTimer); this.syncDebounceTimer = null;
            clearTimeout(this.syncMaxWaitTimer); this.syncMaxWaitTimer = null;
            clearTimeout(this.syncRetryTimer); this.syncRetryTimer = null;
            return this.uploadOnce();
        }

        /** 退避：1s 起翻倍，封顶 5 分钟；成功后归零。 */
        syncBackoffNext() {
            this.syncBackoffMs = this.syncBackoffMs ? Math.min(this.syncBackoffMs * 2, SYNC_BACKOFF_MAX_MS) : SYNC_BACKOFF_START_MS;
            return this.syncBackoffMs;
        }

        scheduleSyncRetry() {
            if (!this.syncConnection) return;
            const wait = this.syncBackoffNext();
            clearTimeout(this.syncRetryTimer);
            this.syncRetryTimer = setTimeout(() => this.startSyncUpload(), wait);
            return wait;
        }

        syncPayload(config = this.config) {
            return {
                config: window.NavigationSchema.publicConfig(structuredClone(config)),
                modules: this.localModulePayload()
            };
        }

        /**
         * 待同步内容的**指纹**。「已同步」与「上传确认的是哪一版」都按它比对。
         *
         * ⚠️ 为什么不用 `this.localRevision`：那只是**导航**那条记录的修订号，
         * 模块开关/布局改了它不动——于是「模块改完还没传上去」会被判成已同步，
         * 上传在途期间的模块改动也检测不到（浏览器审查抓到的正是这条）。
         * 指纹是纯函数、跨重启稳定，也不需要在多个计数器之间同步。
         * 用 FNV-1a（32 位）够用：它只决定**状态显示**，服务端的 revision 才是真相；
         * 真撞了也只是显示成「已同步」而实际还没传，而下一轮仍会传。
         */
        syncPayloadKey(payload) {
            const text = JSON.stringify(payload || this.syncPayload());
            let hash = 0x811c9dc5;
            for (let i = 0; i < text.length; i++) {
                hash ^= text.charCodeAt(i);
                hash = Math.imul(hash, 0x01000193) >>> 0;
            }
            return `${text.length}:${hash.toString(16)}`;
        }

        // 只转换与原始整份内容完全匹配的已确认指纹。待发请求及操作编号始终保持原样。
        migratedSyncKey(key, content) {
            const config = { ...content.config };
            window.NavigationSchema.normalizeLegacy?.(config);
            if (config.themeStyle === content.config?.themeStyle || this.syncPayloadKey(content) !== key) return key;
            return this.syncPayloadKey({ ...content, config });
        }

        /** 内容相等：整份比较，不做逐字段合并（设计明确要求整份选择）。 */
        syncContentEqual(a, b, leftModules, rightModules) {
            if (!a || !b) return false;
            // 对象键顺序独立于内容。数组顺序、磁盘指纹及待发请求原文保持原样。
            const ordered = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
            const canonical = (source, modules) => {
                const config = window.NavigationSchema.publicConfig(structuredClone(source));
                window.NavigationSchema.normalizeLegacy?.(config);
                return JSON.stringify([config, modules || {}], ordered);
            };
            return canonical(a, leftModules) === canonical(b, rightModules);
        }

        /**
         * 落盘同步记录。**一律带上当前连接代次**作为期望值：写事务里比较，
         * 代次被别的路径（停止/删除/另一个标签页）推进过就整份作废。
         * 这是验收「所有连接落盘和任务入队均事务比较代次」的落点——所以**不要**
         * 直接调 `localStore.writeSync`，只有「推进代次的那些操作」才用
         * `writeSyncWithEpochRetry`（它知道自己在换代次）。
         */
        async persistSyncRecord(patch, options = {}) {
            if (this.storagePaused || !this.localStore) throw new Error('本地存储不可用');
            // 补偿断开针对已提交但尚未接入的授权，必须使用那次提交返回的修订和代次。
            const saved = options.compensate;
            const owner = options.network && !options.defer && this.syncConnection && this.syncContextSnapshot();
            options.network?.check();
            const record = saved
                ? await this.localStore.writeSync(patch, saved.revision, saved.connEpoch)
                : await this.localStore.writeSync(patch, this.syncRecordRevision, this.syncConnEpoch || 0, options.network);
            // writeSync 返回时事务已经提交。断网只撤销云端证明，本机修订仍须接入。
            if (this.storagePaused || options.defer || (options.accept && !options.accept())) return record;
            if (owner && (!this.syncContextHeld(owner) || this.syncRecordRevision > record.revision)) {
                throw Object.assign(new Error('同步连接已变化'), { code: 'superseded' });
            }
            this.syncConnEpoch = record.connEpoch;
            this.applySyncRecord(record);
            return record;
        }

        applySyncRecord(record) {
            this.syncRecordRevision = record.revision;
            this.syncConnection = record.connection;
            this.syncRecovery = record.recovery;
            this.syncOtherRecovery = record.otherRecovery || null;
            this.syncPending = record.pending;
            this.syncClaim = record.claim;
            this.syncLastSuccessAt = record.lastSuccessAt;
        }

        quotaRefused(pending) {
            if (!pending) return false;
            const refusal = this.syncQuotaRefusal;
            return !!pending.quotaRejected || !!(refusal && refusal.operationId === pending.operationId &&
                refusal.payloadKey === pending.payloadKey && refusal.conn === this.syncConnEpoch &&
                refusal.spaceId === this.syncConnection?.spaceId && refusal.generation === this.syncConnection?.generation);
        }

        async saveQuotaRefusal() {
            const pending = this.syncPending;
            if (!this.quotaRefused(pending) || pending.quotaRejected) return;
            const context = this.syncContextSnapshot();
            try {
                await this.persistSyncRecord({ pending: { ...pending, quotaRejected: true } },
                    { accept: () => this.syncContextHeld(context) });
            } catch (error) {
                if (this.syncContextHeld(context)) {
                    this.setSyncStatus('failed');
                    this.setSyncState('error', '云端超额，请精简内容。未能保存限额状态：' + error.message);
                }
            }
        }

        syncQuotaBlocked() {
            const pending = this.syncPending;
            if (!this.quotaRefused(pending)) return false;
            // 旧主题转换不解除超额限制。只比较正文，保留原请求和拒绝标记。
            const local = this.syncPayload();
            const rejected = pending.content;
            if (!this.syncContentEqual(rejected.config, local.config, rejected.modules, local.modules)) return false;
            this.setSyncStatus('failed');
            return true;
        }

        // 只在创建新操作时记录归属。旧任务缺少证据时，禁止从现有授权补填。
        pendingNeedsReview() {
            if (!this.syncPending) return false;
            const owner = this.syncPending.owner;
            const connection = this.syncConnection;
            return !owner || !connection || owner.spaceId !== connection.spaceId ||
                owner.generation !== connection.generation || owner.deviceToken !== connection.deviceToken ||
                owner.connEpoch !== (this.syncConnEpoch || 0);
        }

        syncTaskOwner() {
            const { spaceId, generation, deviceToken } = this.syncConnection;
            return { spaceId, generation, deviceToken, connEpoch: this.syncConnEpoch || 0 };
        }

        /** 盘上先有 pending 再发出去——这是「响应丢了也能重放」的全部含义。 */
        async ensureSyncPending() {
            const prior = this.syncPending;
            if (this.pendingNeedsReview() || this.syncQuotaBlocked()) return null;
            // 核对结果只用于恢复后的首次入队。后续回执丢失仍按原操作重放。
            const superseded = prior && this.resumePendingId === prior.operationId && this.migratedSyncKey(prior.payloadKey, prior.content) !== this.syncPayloadKey();
            // 恢复标记与任务选择在同一事务中结算。事务中止时，新页面仍需先读云端。
            const { resumeReview, ...connection } = this.syncConnection;
            const patch = resumeReview ? { connection } : {};
            // 认领后其他标签仍可保存。清除恢复标识时同时核对普通导航修订和正文。
            const guardFor = task => {
                const config = { ...task.content.config };
                window.NavigationSchema.normalizeLegacy?.(config);
                return { ...this.syncContextSnapshot(), localRevision: this.localRevision, config };
            };
            if (prior && !superseded && !this.quotaRefused(prior)) {
                if (patch.connection) await this.persistSyncRecord({ ...patch, guard: guardFor(prior) });
                this.resumePendingId = null;
                return prior;
            }
            const pending = {
                owner: this.syncTaskOwner(),
                operationId: crypto.randomUUID(),
                content: this.syncPayload(),
                payloadKey: this.syncPayloadKey(),
                baseRevision: prior?.baseRevision ?? this.syncConnection.revision,
                createdAt: Date.now()
            };
            const record = await this.persistSyncRecord({ ...patch, pending, guard: guardFor(pending) });
            if (superseded && this.resumePendingId === prior.operationId) this.resumePendingId = null;
            return record.pending;
        }

        // 认领只写 claim。先核对现有任务与原连接，再以事务版本约束认领和入队。
        async acquireSyncClaim(context) {
            context ||= this.syncContextSnapshot();
            for (let attempt = 0; attempt < 2; attempt++) {
                const record = await this.localStore.readSync();
                if (!this.syncContextHeld(context)) return false;
                if (!record || !this.syncContextHeld(context, record) || record.revision !== this.syncRecordRevision ||
                    JSON.stringify(record.pending || null) !== JSON.stringify(this.syncPending || null) ||
                    record.connection.comparison || record.connection.revision !== this.syncConnection.revision) {
                    await this.refreshSyncRecord();
                    return false;
                }
                const claim = record?.claim;
                // 别人的认领还没过期 → 先**问一声**它是不是还活着，别只看时间戳。
                // 只看时间戳的话，关掉页面再重开（新标签页、新 id）会读到上一条
                // 残留的认领，于是白等最多 15 秒才动手（浏览器实测：重开后
                // 十几秒内那次改动一直没上传）。真正活着的标签页会在 300ms 内
                // 回一声；没人回就接手——索引的 CAS 与服务端的 revision 校验
                // 仍然是最终兜底。
                if (claim && claim.id !== this.syncTabId && Date.now() - claim.at < SYNC_CLAIM_TTL_MS) {
                    if (await this.syncClaimHeldElsewhere(claim.id)) return false;
                }
                try {
                    if (!this.syncContextHeld(context) || record.revision !== this.syncRecordRevision) return false;
                    const written = await this.persistSyncRecord({ guard: { ...context, localRevision: this.localRevision }, claim: { id: this.syncTabId, at: Date.now() } });
                    return !!written.claim;
                } catch (error) {
                    if (error.code !== 'conflict') throw error;   // 别的标签页刚改过 → 重读一次再判
                }
            }
            return false;
        }

        /** 向其他标签页问一声「这个认领还是你的吗」。没人回答 = 那个标签页已经不在了。 */
        syncClaimHeldElsewhere(claimId) {
            if (!this.syncChannel) return Promise.resolve(false);
            return new Promise(resolve => {
                let answered = false;
                const onMessage = event => {
                    if (event.data && event.data.type === 'claim-held' && event.data.id === claimId) answered = true;
                };
                this.syncChannel.addEventListener('message', onMessage);
                setTimeout(() => {
                    this.syncChannel.removeEventListener('message', onMessage);
                    resolve(answered);
                }, SYNC_CLAIM_PING_MS);
                this.syncChannel.postMessage({ type: 'claim-check', id: claimId });
            });
        }

        async releaseSyncClaim(context) {
            if (!this.syncClaim || this.syncClaim.id !== this.syncTabId) return;
            const revision = this.syncRecordRevision;
            // 事务已提交时，新授权可能已在回调前接手认领。
            try {
                await this.persistSyncRecord({ claim: null }, {
                    accept: () => this.syncUploadInFlight === context && this.syncContextHeld(context) &&
                        this.syncRecordRevision === revision
                });
            }
            catch (error) { console.warn('释放上传认领失败:', error.message); }
        }

        /**
         * 一次上传。所有分支都在这里，别在别处再发 `/api/sync/config`。
         */
        async uploadOnce() {
            if (this.syncResumeCheck && this.syncContextHeld(this.syncResumeCheck)) return;
            if (!this.canRunOrdinarySync() || this.pendingNeedsReview()) return;
            if (this.localPending || this.localError) return;
            if (!this.syncConnection || this.syncConnection.comparison || this.syncStatus === 'conflict') return;
            // 空间停用期间绝不发上传：它是真正发请求的那一处，排程那一层的挡板
            // 挡不住「停用开始时已经排好但还没跑」的那一轮。
            if (this.syncHalted) return;
            // 单飞：本标签页已经有一个在途 → 只记「还有下一轮」，绝不并行第二条。
            if (this.syncUploadInFlight && this.syncContextHeld(this.syncUploadInFlight)) { this.syncUploadAgain = true; return; }
            if (this.syncQuotaBlocked()) return this.saveQuotaRefusal();
            const context = this.syncContextSnapshot();
            this.syncUploadInFlight = context;
            this.syncUploadAgain = this.syncUploadSettled = false;
            let submitted;
            const network = this.syncNetworkGuard();
            try {
                if (!await this.acquireSyncClaim(context)) return;
                if (!this.syncContextHeld(context) || this.localPending || this.localError) return;
                const pending = await this.ensureSyncPending();
                if (!pending) return;
                if (Date.now() - pending.createdAt > SYNC_RECEIPT_WINDOW_MS) {
                    // 回执过期：同 ID 再发会被当成**新**操作（可能把旧内容写回去），
                    // 所以先读一次核对，不盲目重提（设计 §5）。
                    if (await this.reconcileAgedPending(pending)) return;
                }
                const disk = await this.localStore.readSync();
                if (!this.syncContextHeld(context) || this.localPending || this.localError) return;
                if (!disk || !this.syncContextHeld(context, disk) || disk.revision !== this.syncRecordRevision ||
                    disk.claim?.id !== this.syncTabId || disk.connection.comparison ||
                    JSON.stringify(disk.pending) !== JSON.stringify(pending)) {
                    await this.refreshSyncRecord();
                    return;
                }
                // 普通离线仍须先记下待传任务。复网后核对云端再上传。
                if (navigator.onLine === false) return this.setSyncStatus('pending');
                this.setSyncStatus('syncing');
                submitted = pending;
                network.check();
                const result = await API.post('/api/sync/config', {
                    revision: pending.baseRevision,
                    // 带上本机的连接代次：服务端在写事务里再比一次，不一致给
                    // 明确的 409 generation_mismatch，而不是笼统的 401。
                    generation: context.generation,
                    operationId: pending.operationId,
                    config: pending.content.config,
                    modules: pending.content.modules
                }, { token: context.deviceToken });
                network.check();
                if (!this.syncContextHeld(context)) return;   // 连接或身份上下文换过：这份结果作废
                // 幂等重放返回原提交修订，只有该任务的下一版才能解除待发状态。
                if (result?.success !== true || result.error || !Number.isSafeInteger(result.revision) ||
                    result.revision !== pending.baseRevision + 1 || !Number.isSafeInteger(result.generation) ||
                    result.generation !== context.generation) {
                    throw new Error('同步写入未确认');
                }
                await this.confirmSyncUpload(pending, result, network);
            } catch (error) {
                if (!this.syncContextHeld(context)) return;
                if (!network.current()) {
                    // 上传可能已在服务器提交。保留原任务，释放认领后从云端重新核对。
                    this.setSyncStatus('pending');
                    this.syncUploadSettled = navigator.onLine !== false;
                    return;
                }
                await this.handleSyncUploadFailure(error, submitted);
            } finally {
                // 释放认领也会等待事务。前后都须确认占用仍属于这一请求。
                if (this.syncUploadInFlight === context && this.syncContextHeld(context)) {
                    await this.releaseSyncClaim(context);
                }
                if (this.syncUploadInFlight === context) {
                    this.syncUploadInFlight = false;
                    if (this.syncContextHeld(context) && this.syncUploadAgain && this.syncStatus !== 'conflict') {
                        this.syncUploadAgain = false;
                        this.scheduleSyncUpload();
                    }
                    if (this.syncContextHeld(context) && this.syncUploadSettled) {
                        this.syncUploadSettled = false;
                        await this.syncPullCheck();
                    }
                }
            }
        }

        // 清除已确认的任务，落盘后再核对当前内容。后续编辑使用新基线和新操作标识。
        async confirmSyncUpload(pending, result, network = null) {
            const connection = {
                ...this.syncConnection,
                revision: result.revision,
                generation: result.generation ?? this.syncConnection.generation
            };
            // ⚠️ **无论是否 settled 都清掉 pending**。这一条踩过：
            //   · 留着它并只改 baseRevision，下轮就是「同一个 operationId + 不同内容」
            //     ——服务端摘要里带着基线版本，于是直接 409 operation_conflict；
            //   · 若连基线也不改，服务端会把这次当**重放**返回原结果，于是上传在途
            //     期间产生的那些新改动**永远传不上去**（每轮都在重放旧内容）。
            // 正确语义：这份内容已经落上去了，之后的新内容由下一轮**重新打包**
            // （新的 operationId、新的基线）——「同 ID 只能用在同一份内容上」。
            const confirmedKey = this.migratedSyncKey(pending.payloadKey, pending.content);
            await this.persistSyncRecord({
                connection,
                pending: null,
                uploadedPayloadKey: confirmedKey,
                lastSuccessAt: Date.now()
            }, { network });
            // 这一次确认的是 pending.payloadKey 那一版；后来的改动还没上去。
            if (this.storagePaused) return;
            this.syncUploadedPayloadKey = confirmedKey;
            this.syncBackoffMs = 0;
            if (confirmedKey === this.syncPayloadKey()) {
                this.setSyncStatus('synced');
            } else {
                this.setSyncStatus(navigator.onLine === false ? 'pending' : 'syncing');
                this.scheduleSyncUpload();
            }
            this.notifySyncPeers('changed');
            // ⚠️ 回执返回的是**那次提交**的结果，不是现状（可能是重放，revision 比
            // 现在低）。所以成功之后必须再读一次，别把回执当成最新全量配置。
            // 但这次读取要等**在途闩放下之后**再发（见 uploadOnce 的 finally）：
            // 在闩还立着时读，pull 会看到「有上传在途」而把状态降级成待同步——
            // 症状是每次成功上传后界面都显示「待同步」，正是验收要挡的那一条。
            this.syncUploadSettled = true;
        }

        async handleSyncUploadFailure(error, submitted) {
            if (error.code === 'stale') {
                this.stopSyncTimers();
                this.setSyncStatus('failed');
                this.setSyncState('error', error.message);
                return;
            }
            // 终态错误（空间被删 / 设备被撤销 / 令牌过期 / 空间停用）先拦掉：
            // 它们不该退避重试，也不该塌成同一句「连接已失效」——用户看到的
            // 下一句话完全不同（要不要重新输口令、要不要等管理员）。
            if (await this.handleSyncTerminal(error)) return;
            // 代次被别的标签页推进过（广播可能没送达：没有 BroadcastChannel 的浏览器，
            // 或者消息丢了）→ 重读一次记录、排下一轮，而不是当成网络失败去无限退避。
            if (error.code === 'epoch') {
                await this.refreshSyncRecord();
                this.setSyncStatus(this.syncConnection ? this.syncSettledStatus() : 'local');
                if (this.syncPending || this.syncPayloadKey() !== this.syncUploadedPayloadKey) this.scheduleSyncUpload();
                return;
            }
            if (error.status === 401 || error.status === 403) {
                await this.clearSyncConnection('连接已失效，请重新输入口令');
                return;
            }
            if (error.status === 409 && error.code === 'operation_conflict') {
                // 同一个 operationId 配了不同内容：这是客户端 bug（不该发生）。
                // 丢弃 pending 并**说出来**，不静默重试——静默重试会一直 409。
                await this.persistSyncRecord({ pending: null });
                this.setSyncStatus('failed');
                this.showToast('同步失败：本地待上传记录与已提交内容不一致，请重新编辑一次', 'error', 8000);
                return;
            }
            if (error.status === 409 && error.code === 'generation_mismatch') {
                await this.clearSyncConnection('设备授权已变化，请重新输入口令');
                return;
            }
            if (error.status === 409) return this.handleSyncConflict(submitted);
            // 额度用尽（503 `space_quota_exceeded`）：**不排退避、不丢 pending、不清连接**。
            // 退避重试在这里是错的——额度不会自己变松，退避只会对同一个 503 反复敲；
            // 而丢掉 pending 就等于把用户还没传上去的修改扔了（那是最不该丢的东西）。
            // 正确做法：保留待上传内容与连接，**明确告诉用户「写满了，先精简内容」**，
            // 由用户精简之后的下一次本地改动（`markSyncDirty` → 直接排一次）自己重试。
            if (error.status === 503 && error.code === 'space_quota_exceeded') {
                const pending = this.syncPending;
                if (!submitted || JSON.stringify(submitted) !== JSON.stringify(pending)) return;
                if (pending && !pending.quotaRejected) {
                    const connection = this.syncConnection;
                    this.syncQuotaRefusal = {
                        operationId: pending.operationId, payloadKey: pending.payloadKey, conn: this.syncConnEpoch,
                        spaceId: connection.spaceId, generation: connection.generation
                    };
                    await this.saveQuotaRefusal();
                    if (this.syncConnection?.deviceToken !== connection.deviceToken) return;
                }
                if (pending && this.migratedSyncKey(pending.payloadKey, pending.content) !== this.syncPayloadKey()) this.syncUploadAgain = true;
                this.setSyncStatus('failed');
                this.showToast('云端空间的内容已达上限，未上传的修改仍在本机；请先精简导航或模块设置', 'error', 10000);
                return;
            }
            // 总暂停（503 `sync_paused`）走终态（halt）——由上面的 handleSyncTerminal 拦掉。
            // 到这里的 5xx 才是真正的服务端故障：保留 pending、退避重试。
            // 网络类失败：保留 pending，退避重试。离线时状态是「离线，待同步」。
            this.setSyncStatus(navigator.onLine === false ? 'pending' : 'failed');
            this.scheduleSyncRetry();
        }

        /** 按本机已保存的暂停状态调整调度，保留设备授权。 */
        async applyPersonalPause() {
            // 令旧请求失去状态更新权。已经提交的上传由恢复后的版本核对处理。
            this.syncResetEpoch = (this.syncResetEpoch || 0) + 1;
            this.syncChecking = this.syncUploadInFlight = false;
            this.syncUploadAgain = this.syncUploadSettled = false;
            this.stopSyncTimers();
            const paused = this.syncConnection.personalPaused;
            this.setSyncStatus(paused ? 'paused' : 'pending');
            this.syncResumeCheck = null;
            this.resumePendingId = null;
            if (paused) return this.watchPersonalPause();
            if (!this.syncConnection.comparison) {
                const context = this.syncContextSnapshot();
                this.syncResumeCheck = context;
                await this.syncPullCheck();
                if (this.syncContextHeld(context) && !this.syncHalted) this.startSyncPolling();
            }
        }

        async setPersonalPause(paused) {
            const connection = this.syncConnection;
            if (!connection || this.syncBusy || this.syncHalted || connection.comparison ||
                !this.canRunOrdinarySync(true) || !!connection.personalPaused === paused) return;
            this.syncBusy = true;
            this.syncError = '';
            this.renderSyncDialog();
            try {
                const next = { ...connection };
                if (paused) next.personalPaused = true;
                else {
                    delete next.personalPaused;
                    next.resumeReview = crypto.randomUUID();
                }
                const patch = { connection: next };
                if (paused && this.syncClaim && this.syncClaim.id === this.syncTabId) patch.claim = null;
                await this.persistSyncRecord(patch);
                if (this.storagePaused) return;
                this.notifySyncPeers('personal-pause');
                await this.applyPersonalPause();
            } catch (error) {
                if (error.code === 'conflict' && this.syncConnection === connection) {
                    const record = await this.refreshSyncRecord({ checkPause: true, sameOwnerOnly: true });
                    if (record && !!record.connection.personalPaused === paused) return;
                }
                this.syncError = '本机同步状态更新失败，请重新核对：' + error.message;
            } finally {
                this.syncBusy = false;
                this.renderSyncDialog();
            }
        }

        async confirmStopSync() {
            if (this.storagePaused) return;
            if (this.syncBusy) return;
            this.syncBusy = true;
            this.renderSyncDialog();
            let failed = false;
            this.syncStopResult = null;
            try { await this.stopSyncLocal(); }
            catch (error) { failed = true; this.setSyncState('error', '停止同步失败：' + error.message); }
            this.syncBusy = false;
            if (!failed && !this.syncDisconnectFailed && !this.storagePaused && this.syncStopResult) {
                const { revoked, offline } = this.syncStopResult;
                const notice = revoked ? '服务端已撤销本设备授权。' :
                    (offline ? '当前离线，' : '') + '服务端撤销结果未确认，原授权可能仍有效。';
                this.setSyncState('disconnected', revoked ? '' : notice);
                this.showToast('本机已停止同步，导航保持不变。' + notice, revoked ? 'success' : 'error', 8000);
            }
            this.renderSyncDialog();
        }

        /** 停用/总暂停后的「重试同步」：再读一次，成功就回到已连接态。 */
        async retrySyncAfterHalt() {
            if (this.syncBusy) return;
            this.syncBusy = true;
            this.renderSyncDialog();
            await this.syncPullCheck();
            this.syncBusy = false;
            if (this.syncConnection && !this.syncHalted) this.setSyncState('connected');
            else this.renderSyncDialog();
        }

        // 换代时先释放旧重置，再绘制新入口。派生期间只有确认目标，签发后沿用请求归属。
        releaseSupersededReset(epoch) {
            const attempt = this.syncResetAttempt;
            const operationId = this.syncResetOperationId;
            if (!operationId || this.syncJoinAttempt || attempt?.cancelled) return false;
            if (attempt && attempt.operationId !== operationId) return false;
            const owner = attempt?.owner || this.syncResetTarget;
            if (!(epoch > owner?.conn)) return false;
            this.syncResetAttempt = this.syncResetTarget = this.syncResetOperationId = null;
            // 仅清除旧代次持有的证明。新代次可能已经重新检查过口令。
            if (this.syncConnEpoch === owner.conn) this.syncProof = this.syncSpaceInfo = null;
            this.syncBusy = false;
            return true;
        }

        /** 进入「撤销全部旧设备」确认态。**在线是硬要求**（与删除同理：这个动作要在服务端发生）。 */
        requestResetDevices() {
            if (this.syncJoinAttempt || !this.canIssueSyncAuthorization()) return;
            this.releaseSupersededReset(this.syncConnEpoch);
            if (this.syncResetAttempt?.posting) return;
            if (navigator.onLine === false) {
                this.syncError = '撤销旧设备需要在线：离线时无法确认结果';
                this.renderSyncDialog();
                return;
            }
            this.syncResetAttempt = this.syncResetTarget = this.syncResetOperationId = null;
            this.syncError = '';
            const target = this.syncConnection || this.syncSpaceInfo;
            this.syncResetTarget = { spaceId: target?.spaceId, generation: target?.generation, conn: this.syncConnEpoch };
            this.setSyncState('confirm_reset');
        }

        validateSyncResetReceipt(receipt, expectedSpaceId, expectedGeneration) {
            if (receipt?.success !== true || receipt.error || receipt.spaceId !== expectedSpaceId ||
                !Number.isSafeInteger(receipt.generation) || receipt.generation !== expectedGeneration + 1 ||
                !Number.isSafeInteger(receipt.revision) || receipt.revision < 1 ||
                typeof receipt.deviceToken !== 'string' || !receipt.deviceToken.trim()) {
                throw new Error('设备授权与确认目标不符，请重新核对空间');
            }
        }

        // 重置回执会随代次变化被清除。收到授权后只重试读取和本地提交。
        async confirmResetDevices() {
            if (this.storagePaused || this.hasOrphanPending()) return;
            if (!this.syncResetAttempt?.material && !this.canIssueSyncAuthorization()) return;
            if (this.syncBusy || this.syncResetAttempt?.cancelled || (!this.syncConnection && !this.syncProof)) return;
            const input = document.getElementById('syncResetPassphrase');
            const passphrase = input ? input.value : '';
            const verdict = this.validateSyncPassphrase(passphrase);
            if (!verdict.ok) { this.syncError = verdict.reason; return this.renderSyncDialog(); }
            this.syncBusy = true;
            this.renderSyncDialog();

            if (!this.syncResetOperationId) this.syncResetOperationId = crypto.randomUUID();
            const operationId = this.syncResetOperationId;
            const context = this.syncContextSnapshot();
            const current = () => !this.storagePaused && operationId === this.syncResetOperationId &&
                context.conn === this.syncConnEpoch && context.spaceId === this.syncConnection?.spaceId &&
                context.deviceToken === this.syncConnection?.deviceToken && context.generation === this.syncConnection?.generation;
            const releaseIfStale = () => {
                if (current()) return false;
                if (operationId === this.syncResetOperationId) this.syncBusy = false;
                return true;
            };
            let failure = '';
            let material = null;
            const network = this.syncNetworkGuard();
            try {
                network.check();
                const proof = await this.deriveSyncProof(passphrase);
                if (releaseIfStale()) return;
                if (this.syncProof && this.syncProof !== proof) throw new Error('请重新输入本次确认使用的口令');
                let attempt = this.syncResetAttempt;
                if (attempt) {
                    if (!attempt.material || attempt.operationId !== operationId || attempt.owner.conn !== context.conn ||
                        (context.spaceId && !this.syncContextHeld(attempt.owner)) || !attempt.valid()) {
                        throw new Error('原授权无法安全重试，请关闭后重新确认');
                    }
                } else {
                    // 派生期间仍可能有本机写入失败。已有授权的重试只核对原回执。
                    if (!this.canIssueSyncAuthorization()) {
                        this.syncBusy = false;
                        this.syncError = '请先保存本机导航，再重试同步。';
                        this.renderSyncDialog();
                        return;
                    }
                    const target = this.syncResetTarget || this.syncConnection || this.syncSpaceInfo;
                    const expectedSpaceId = target?.spaceId;
                    const expectedGeneration = target?.generation;
                    if (!expectedSpaceId || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1 ||
                        (this.syncResetTarget && target.conn !== context.conn) ||
                        (context.spaceId && (context.spaceId !== expectedSpaceId || context.generation !== expectedGeneration))) {
                        throw new Error('空间授权已变化，请返回重新检查口令');
                    }
                    this.syncResetTarget = { spaceId: expectedSpaceId, generation: expectedGeneration, conn: context.conn };
                    const started = Date.now();
                    // 已发出的旧设备请求即使在确认页关闭后返回，也失去处理终态的资格。
                    this.syncResetEpoch = context.resetEpoch = (this.syncResetEpoch || 0) + 1;
                    // 旧请求仍可能在网络中。新授权的轮询与排程只看本代占用。
                    this.syncChecking = this.syncUploadInFlight = false;
                    this.syncUploadAgain = this.syncUploadSettled = false;
                    attempt = this.syncResetAttempt = {
                        operationId, owner: context,
                        valid() {
                            const age = Date.now() - started;
                            return age >= 0 && age < SYNC_RECEIPT_WINDOW_MS;
                        }
                    };
                    // 终止等待只代表客户端放弃接收回执，服务端可能已经撤销设备。
                    const controller = attempt.posting = new AbortController();
                    const { signal } = controller;
                    const cancelled = new Promise((_, reject) => {
                        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                    });
                    const timer = setTimeout(() => controller.abort(new Error('撤销请求超时')), 20000);
                    try {
                        network.check();
                        const receipt = await Promise.race([
                            API.post('/api/sync/device/reset', { proof, operationId, expectedSpaceId, expectedGeneration }, { signal }), cancelled
                        ]);
                        network.check();
                        this.validateSyncResetReceipt(receipt, expectedSpaceId, expectedGeneration);
                        attempt.material = receipt;
                    } catch (error) {
                        network.check();
                        const rejected = (error.status === 400 && error.code === 'reset_target_required') ||
                            (error.status === 409 && error.code === 'reset_target_changed');
                        if (rejected && current() && this.syncResetAttempt === attempt) {
                            this.syncResetAttempt = this.syncResetOperationId = null;
                            this.syncBusy = false;
                            this.syncError = '本次未撤销设备。' + error.message;
                            return this.renderSyncDialog();
                        }
                        throw error;
                    } finally {
                        clearTimeout(timer);
                        attempt.posting = null;
                    }
                }
                const result = attempt.material;
                if (releaseIfStale()) return;
                this.syncProof = proof;
                material = result;
            } catch (error) {
                if (releaseIfStale()) return;
                const terminal = this.syncTerminalOf(error);
                if (terminal && !terminal.disconnect) {
                    // 停用/总暂停：连接还留着，说清状态。
                    this.syncBusy = false;
                    if (terminal.halt) return this.applySyncHalt(terminal.halt, terminal.message);
                }
                failure = terminal ? terminal.message : '撤销失败：' + error.message;
            }
            if (!material) {
                this.syncBusy = false;
                this.syncError = this.syncResetAttempt && !this.syncResetAttempt.material
                    ? '撤销结果未确认，请返回重新确认。' + failure : failure || '撤销失败';
                return this.renderSyncDialog();
            }
            // 用新授权重新读取云端，先比较再建立基线。
            this.stopSyncTimers();
            if (this.syncStatus === 'pending') this.renderSyncDialog();
            this.setSyncStatus('pending');
            try {
                await this.finishSyncConnection(material, 'reset', null, network);
            } catch (error) {
                if (!current() || this.syncResetAttempt?.cancelled) return;
                this.syncBusy = false;
                if (this.syncConnection?.spaceId === material.spaceId && this.syncConnection.generation < material.generation) {
                    this.syncConnection = null;
                }
                this.setSyncStatus('failed');
                this.syncError = this.syncTerminalOf(error)?.disconnect
                    ? '新授权已失效，请关闭后重新核对空间和设备'
                    : '已撤销旧设备，本机未能核对云端，请重试：' + error.message;
                this.renderSyncDialog();
            } finally {
                if (operationId === this.syncResetOperationId && !this.syncResetAttempt?.cancelled && !current()) {
                    this.syncBusy = false;
                }
            }
        }

        /**
         * 服务端错误码 → 「怎么处理 + 给用户一句什么话」。**只有这一处**做这个映射。
         *
         * 分成两种终态：
         *   · `disconnect` —— 这条连接再也用不了了（空间被删 / 本设备被撤销 /
         *     令牌过期或无效）：本地断开、**保留本地导航**、说清原因。设计明确
         *     要求这几条不能塌成同一句「连接已失效」：用户看到的下一句话完全不同。
         *   · `halt` —— 连接**本身**还在，只是空间被管理员停用：停自动重试、
         *     保留连接与本地配置，等用户主动重试或管理员恢复（设计 §7）。
         * 返回 null 表示不是终态错误，按普通失败交给退避重试。
         */
        syncTerminalOf(error) {
            const code = error && error.code;
            if (code === 'space_deleted') return { disconnect: true, message: '云端空间已被删除，已转为仅保存在本机' };
            if (code === 'device_revoked') return { disconnect: true, message: '这台设备已断开同步，请重新输入口令' };
            if (code === 'device_expired' || code === 'device_invalid') return { disconnect: true, message: '连接已失效，请重新输入口令' };
            // 两种「暂停」各自一句话、各自一个 halt 原因（`halt: 'disabled' | 'paused'`）：
            // 用户看到的下一句话完全不同——停用要等管理员重新启用这个空间，总暂停
            // 是整台服务器都停了（等一会儿，或者去问部署者）。合成一句就是让用户猜。
            if (code === 'space_disabled') return { halt: 'disabled', message: '该空间已被管理员停用，自动同步已暂停' };
            if (code === 'sync_paused') return { halt: 'paused', message: '同步服务已被管理员暂停，稍后会自动重试' };
            return null;
        }

        // 普通拉取和裁决重读都要识别治理暂停。历史任务待核对时保留原连接和正文。
        canHandleSyncReadError(error) {
            return !this.pendingNeedsReview() || !!this.syncTerminalOf(error)?.halt;
        }

        /** 终态错误的统一处理。返回 true 表示已经处理掉了（调用方别再做退避）。 */
        async handleSyncTerminal(error) {
            const terminal = this.syncTerminalOf(error);
            if (!terminal) return false;
            if (terminal.halt) { this.applySyncHalt(terminal.halt, terminal.message); return true; }
            if (!terminal.disconnect) return false;
            await this.clearSyncConnection(terminal.message);
            this.showToast(terminal.message, 'error', 8000);
            return true;
        }

        /**
         * 「空间被管理员停用」或「同步服务被总暂停」的落地：**停自动重试、保留
         * 连接与本地数据、把状态说出来**。
         *
         * ⚠️ 两种暂停共用这一个函数，但**各自的对话框文案不同**（`syncHaltReason`
         * 记下是哪一种）：停用要等管理员把这个空间重新启用；总暂停是整台服务停了，
         * 用户能做的事不一样。落到同一屏上是 #9 修过的那个真缺陷的翻版
         * （停用落到了「口令 + 再输一次」的表单上，而那里输口令没有用）。
         *
         * 解除路径都是同一条：读一次成功（`syncPullCheck` 的成功分支）。总暂停
         * 时轮询间隔换成 `SYNC_PAUSED_POLL_MS`（5 分钟，与服务端 `Retry-After`
         * 同值），所以**不需要用户做任何事**，恢复后自己会回来。
         */
        applySyncHalt(reason, message) {
            this.syncHalted = reason || 'disabled';
            this.stopSyncTimers();
            this.setSyncStatus('failed');
            this.setSyncState('halted', message);
            // 总暂停是**临时**的，所以起一个 5 分钟的策略轮询（用轮询定时器的槽位，
            // 但间隔不同）；空间停用则等着（管理员恢复后用户点「重试同步」）。
            this.startSyncPolling();
            this.showToast(message, 'error', 8000);
        }

        // 409 可能源于上次响应丢失。先核对实际任务，确认后继续处理本机后续编辑。
        async handleSyncConflict(pending = this.syncPending, aged = false) {
            const context = this.syncContextSnapshot();
            const task = JSON.stringify(pending);
            const current = () => this.syncContextHeld(context) && task === JSON.stringify(this.syncPending);
            if (!current()) return;
            let cloud;
            const network = this.syncNetworkGuard();
            try {
                cloud = await this.fetchSyncCloud(current, network);
                network.check();
            } catch (error) {
                if (!current() || await this.handleSyncTerminal(error) || !current()) return;
                this.setSyncStatus(aged ? 'pending' : 'failed');
                if (aged) this.scheduleSyncRetry();
                return;
            }
            if (!current()) return;
            if (pending && this.syncContentEqual(pending.content.config, cloud.config, pending.content.modules, cloud.modules)) {
                try {
                    await this.confirmSyncUpload(pending, cloud, network);
                } catch (error) {
                    if (!current() || error.code === 'superseded') return;
                    // 409 重读已确认内容，但本机仍有待发记录。先释放认领，再核对或退避。
                    if (!network.current()) {
                        this.setSyncStatus('pending');
                        this.syncUploadSettled = navigator.onLine !== false;
                    } else {
                        this.setSyncStatus('failed');
                        this.scheduleSyncRetry();
                    }
                }
                return;
            }
            // 比较跟随已保存的导航。缺少保存快照时，只有修订明确相同的任务可作副本。
            const sameRevision = pending && Number.isInteger(this.localRevision) && pending.localRevision === this.localRevision;
            this.syncConflict = {
                local: !this.localSaved && sameRevision ? pending.content : this.syncPayload(this.localSaved),
                cloud: { config: cloud.config, modules: cloud.modules },
                baseRevision: cloud.revision,
                updatedAt: cloud.updatedAt
            };
            this.setSyncStatus('conflict');
            if (!this.syncDialogEl) this.showToast('云端已有别的设备的修改，请打开「同步」选择保留哪一份', 'error', 8000);
        }

        async fetchSyncCloud(current, network = null) {
            network ||= this.syncNetworkGuard();
            network.check();
            const context = this.syncContextSnapshot();
            let cloud;
            try { cloud = await API.get('/api/sync/config', { token: context.deviceToken }); }
            finally { network.check(); }
            if (!this.syncContextHeld(context) || (current && !current())) throw Object.assign(new Error('同步连接已变化'), { code: 'stale' });
            // 重读可能跨越多次提交，候选修订至少覆盖已知连接和任务基线。
            const minimum = Math.max(1, this.syncConnection.revision ?? 1, this.syncPending?.baseRevision ?? 1);
            this.validateSyncCloud(cloud, context, minimum);
            this.syncCloud = cloud;
            return cloud;
        }

        validateSyncCloud(cloud, context, minimum = 1) {
            if (!cloud?.config || cloud.error || !Number.isSafeInteger(cloud.revision) || !Number.isSafeInteger(minimum) || cloud.revision < minimum ||
                !Number.isSafeInteger(cloud.generation) || cloud.generation !== context.generation) {
                throw new Error('云端配置读取未确认');
            }
            window.NavigationSchema.normalizeLegacy?.(cloud.config);
            window.NavigationSchema.validate(cloud.config);
        }

        /** 回执窗口之外的 pending：先核对内容，一致就当作已生效，不同才进冲突。 */
        async reconcileAgedPending(pending) {
            await this.handleSyncConflict(pending, true);
            return true;
        }

        /**
         * 一次检查（读）。四个触发点共用：打开、恢复可见、网络恢复、30 秒轮询。
         */
        async syncPullCheck() {
            if (this.v3 && navigator.onLine === false) return;
            if (this.localPending || this.localError) return;
            if (!this.syncConnection || !this.canRunOrdinarySync()) return;
            // 用户正在裁决的两份内容必须保持稳定，轮询不能把冲突静默变成已同步。
            if (!this.syncHalted && (this.syncConnection.comparison || (this.syncStatus === 'conflict' && this.syncConflict))) return;
            if (this.syncChecking && this.syncContextHeld(this.syncChecking)) return;
            const context = this.syncContextSnapshot();
            this.syncChecking = context;
            const network = this.syncNetworkGuard();
            const current = () => network.current() && this.syncChecking === context && this.syncContextHeld(context);
            this.syncVerified = null;
            // ⚠️ 判据是**内容指纹**而不是 `localRevision`：后者只是导航那条记录的
            // 修订号，模块开关/布局改了它不动，于是「飞行期间的模块改动」检测不到、
            // 会被云端内容覆盖（审查抓到的）。指纹对两者都敏感。
            const payloadKey = this.syncPayloadKey();
            try {
                const cloud = await API.get('/api/sync/config', { token: this.syncConnection.deviceToken });
                // 以个人空间、设备及连接代次核对归属。管理员会话独立处理。
                // 本机编辑和内容指纹在下方采用云端之前复核。
                if (!current()) return;
                this.validateSyncCloud(cloud, context);
                const resuming = this.syncResumeCheck && this.syncContextHeld(this.syncResumeCheck);
                if (resuming) {
                    const base = this.syncPending?.baseRevision ?? this.syncConnection.revision;
                    if (cloud.revision < base) {
                        return this.setSyncStatus('failed');
                    }
                    // 仅在原基线仍有效时允许合并暂停期间的新编辑。
                    this.resumePendingId = cloud.revision === base ? this.syncPending?.operationId : null;
                    this.syncResumeCheck = null;
                }
                this.syncCloud = cloud;
                if (this.syncHalted) {
                    // 已有比较继续等待裁决。其余任务统一在下方核对版本后调度一次。
                    this.syncHalted = null;
                    this.startSyncPolling();
                    if (this.syncState === 'halted') this.setSyncState('connected');
                    if (this.syncConflict) {
                        this.setSyncStatus('conflict');
                        return;
                    }
                }
                if (this.pendingNeedsReview()) {
                    this.cancelSyncUploads();
                    this.syncConflict = { local: this.syncPayload(), cloud: { config: cloud.config, modules: cloud.modules || {} },
                        baseRevision: cloud.revision, updatedAt: cloud.updatedAt };
                    this.setSyncStatus('conflict');
                    return;
                }
                // 有本地修改时先检查版本、再提交或进入冲突（设计 §5 原文）。
                // 只看 `pending` 不够：登录前「已落盘但还没排上传」的那一版，
                // `pending` 是空的，而它正是最不该被静默覆盖的东西。
                const localDirty = this.syncPending || this.syncUploadInFlight
                    || this.syncUploadedPayloadKey !== this.syncPayloadKey();
                if (localDirty) {
                    if (this.syncUploadInFlight) return;
                    // 轮询只观察版本。已有任务保留裁决时的基线，新编辑沿用确认过的版本。
                    const base = this.syncPending?.baseRevision ?? this.syncConnection.revision;
                    if (cloud.revision > base) {
                        this.cancelSyncUploads();
                        const local = this.syncPayload();
                        const same = this.syncContentEqual(local.config, cloud.config, local.modules, cloud.modules);
                        if (same) {
                            await this.applyCloudConfig(cloud, network);
                            if (this.storagePaused) return;
                            this.setSyncStatus(this.syncSettledStatus());
                        } else {
                            this.syncConflict = { local, cloud: { config: cloud.config, modules: cloud.modules },
                                baseRevision: cloud.revision, updatedAt: cloud.updatedAt };
                            this.setSyncStatus('conflict');
                            try {
                                await this.persistSyncRecord({ connection: { ...this.syncConnection, comparison: cloud } }, { network });
                            } catch (error) {
                                if (!this.syncContextHeld(context)) return;
                                this.syncError = '比较状态未保存，请保留两端副本并重新核对：' + error.message;
                                this.renderSyncDialog();
                            }
                        }
                        return;
                    }
                    if (this.syncQuotaBlocked()) return this.saveQuotaRefusal();
                    // 读取可发现云端推进。基线未变时沿用已有重试截止时间。
                    if (this.syncRetryTimer) return;
                    this.setSyncStatus('syncing');
                    this.scheduleSyncUpload();
                    return;
                }
                if (payloadKey !== this.syncPayloadKey()) return;
                if (cloud.revision === this.syncConnection.revision) {
                    if (this.v3) {
                        const local = this.syncPayload();
                        if (this.syncContentEqual(local.config, cloud.config, local.modules, cloud.modules)) {
                            network.verify(cloud.revision, payloadKey);
                        }
                    }
                    this.setSyncStatus(this.syncSettledStatus());
                    return;
                }
                // 服务端的 revision 是单调的：读到更小的只可能是过期响应（或者
                // 我们刚写完的那一版回执），采用它等于把本机内容回退。直接忽略。
                if (cloud.revision < this.syncConnection.revision) { this.setSyncStatus(this.syncSettledStatus()); return; }
                if (this.hasLocalDraft()) {
                    // 草稿保护：云端更新了，但本机正在编辑/有未确认的对话框——
                    // 保留输入，只提示，不覆盖。
                    this.setSyncStatus(this.syncSettledStatus());
                    if (!this.syncDialogEl) this.showToast('云端配置已更新，当前编辑已保留', 'error', 8000);
                    return;
                }
                await this.applyCloudConfig(cloud, network);
                if (this.storagePaused) return;
                this.setSyncStatus(this.syncSettledStatus());
            } catch (error) {
                if (!current()) return;
                if (this.canHandleSyncReadError(error) && await this.handleSyncTerminal(error)) return;
                this.setSyncStatus(navigator.onLine === false ? 'pending' : 'failed');
            } finally {
                if (this.syncChecking === context) this.syncChecking = false;
            }
        }

        // 同步裁决与普通导航共用一次事务。确认提交后才替换页面中的已保存内容。
        async applyCloudConfig(cloud, network) {
            network.check();
            const context = this.syncContextSnapshot();
            const local = this.syncPayload();
            const connection = { ...this.syncConnection, revision: cloud.revision, generation: cloud.generation };
            delete connection.comparison;
            const equal = this.syncContentEqual(local.config, cloud.config, local.modules, cloud.modules);
            const key = equal ? this.syncPayloadKey(local) : this.syncPayloadKey({ config: window.NavigationSchema.publicConfig(structuredClone(cloud.config)),
                modules: cloud.modules || this.localModulePayload() });
            // 事务内由 writeSync 复核网络代次。提交后只按本机身份与草稿判断能否刷新界面。
            const isCurrent = () => this.syncContextHeld(context) && !this.localError && !this.localPending && !this.localSettingsChanged() &&
                JSON.stringify(this.syncPayload()) === JSON.stringify(local);
            if (!isCurrent()) throw new Error('本机内容已变化，请重新比较');
            if (equal) {
                await this.persistSyncRecord({
                    guard: { ...context, localRevision: this.localRevision, config: local.config, isCurrent },
                    connection, pending: null, claim: null, uploadedPayloadKey: key, lastSuccessAt: Date.now()
                }, { network });
                if (this.storagePaused) return;
                this.syncUploadedPayloadKey = key;
                if (isCurrent()) network.verify(cloud.revision, key);
                // 设置草稿由设置面板独立保护，只有正文变化才需要再次保存普通导航。
                if (!isCurrent() && JSON.stringify(this.syncPayload()) !== JSON.stringify(local)) this.protectLateLocalEdit();
                return;
            }
            const record = await this.persistSyncRecord({
                guard: { ...context, localRevision: this.localRevision, isCurrent },
                adopt: cloud.config, connection, pending: null, claim: null,
                recovery: { direction: 'local', savedAt: Date.now(), ...local },
                uploadedPayloadKey: key, lastSuccessAt: Date.now()
            }, { network });
            if (this.storagePaused) return;
            this.syncUploadedPayloadKey = key;
            this.adoptCloudConfig(cloud, record.ordinary, isCurrent());
            network.verify(cloud.revision, key);
        }

        /**
         * 起轮询。默认 30 秒（设计 §5）；总暂停期间用 5 分钟那一档
         * （`SYNC_PAUSED_POLL_MS`，与服务端 503 的 `Retry-After` 同值）。
         *
         * 恢复可见时先按已确认的治理状态恢复唯一计时器，读取成功后再解除暂停。
         */
        startSyncPolling(intervalMs = SYNC_POLL_MS) {
            this.stopSyncPolling();
            if (document.hidden || this.storagePaused || this.localStore?.writeBlocked || this.syncStopRetry || !this.syncConnection || this.syncConnection.personalPaused) return;
            if (this.syncHalted === 'disabled') return;
            if (this.syncHalted === 'paused') intervalMs = SYNC_PAUSED_POLL_MS;
            this.syncPollMs = intervalMs;
            this.syncPollTimer = setInterval(() => {
                if (!document.hidden) return this.onSyncOnline('poll');
            }, intervalMs);
        }

        // 暂停期间只查同库记录。广播缺失时由记录变化触发恢复核对。
        watchPersonalPause() {
            if (document.hidden || this.storagePaused || this.localStore?.writeBlocked || this.syncStopRetry || !this.syncConnection?.personalPaused || this.syncPauseTimer) return;
            const context = this.syncContextSnapshot();
            const timer = this.syncPauseTimer = setTimeout(async () => {
                if (this.syncPauseTimer !== timer) return;
                try {
                    if (!document.hidden && this.syncContextHeld(context)) await this.refreshSyncRecord({ checkPause: true, pauseTimer: timer, visibleOnly: true });
                } finally {
                    if (this.syncPauseTimer === timer) {
                        this.syncPauseTimer = null;
                        if (this.syncContextHeld(context)) this.watchPersonalPause();
                    }
                }
            }, SYNC_POLL_MS);
            timer?.unref?.();
        }

        stopSyncPolling() {
            clearTimeout(this.syncPauseTimer);
            this.syncPauseTimer = null;
            if (this.syncPollTimer) { clearInterval(this.syncPollTimer); this.syncPollTimer = null; }
        }

        cancelSyncUploads() {
            for (const key of ['syncDebounceTimer', 'syncMaxWaitTimer', 'syncRetryTimer']) {
                if (this[key]) { clearTimeout(this[key]); this[key] = null; }
            }
        }

        stopSyncTimers() {
            this.cancelSyncUploads();
            this.stopSyncPolling();
        }

        /**
         * 普通同步能不能跑：身份探测已落定即可。管理员会话不再切换首页上下文，
         * 因此本地同步与是否登录管理后台无关。
         */
        canRunOrdinarySync(allowReset = false) {
            const attempt = this.syncResetAttempt;
            return !this.localStore?.writeBlocked && !this.identityPending && !this.syncRestoring && !this.storagePaused && !this.syncStopRetry &&
                (allowReset || !(this.syncConnection?.personalPaused || attempt?.posting || attempt?.material));
        }

        syncContextSnapshot() {
            const { spaceId, deviceToken, generation } = this.syncConnection || {};
            return { conn: this.syncConnEpoch, spaceId, deviceToken, generation, resetEpoch: this.syncResetEpoch };
        }

        syncContextHeld(snap, record = null) {
            const connection = record ? record.connection : this.syncConnection;
            return !!connection && snap.conn === (record ? record.connEpoch : this.syncConnEpoch)
                && snap.spaceId === connection.spaceId && snap.deviceToken === connection.deviceToken
                && snap.generation === connection.generation && snap.resetEpoch === this.syncResetEpoch &&
                this.canRunOrdinarySync(true);
        }

        /** 页签可见性变化：恢复可见立即检查并起轮询；隐藏就停（设计 §5）。 */
        onSyncVisibilityChange() {
            if (document.hidden) {
                this.syncVisibilityEpoch = (this.syncVisibilityEpoch || 0) + 1;
                this.stopSyncPolling();
                return;
            }
            this.watchPersonalPause();
            return this.onSyncOnline('visible');
        }

        /** 自动读取前先查同库暂停状态。定时轮询保留上传退避和原有轮询周期。 */
        async onSyncOnline(trigger = 'online') {
            const polling = trigger === 'poll';
            if (!polling && this.localStore?.writeBlocked) this.localStore.refreshMode?.();
            if (!polling && trigger !== 'peer') {
                this.syncBackoffMs = 0;
                clearTimeout(this.syncRetryTimer); this.syncRetryTimer = null;
            }
            if (!this.syncConnection || !this.canRunOrdinarySync(true)) return;
            const context = this.syncContextSnapshot();
            const record = await this.refreshSyncRecord({ checkPause: true, visibleOnly: polling || trigger === 'visible' });
            if (!record || !this.syncContextHeld(context) || !this.canRunOrdinarySync()) return;
            if (trigger === 'peer' && this.syncPending) return;
            if (trigger === 'visible' && !document.hidden) this.startSyncPolling();
            return this.syncPullCheck();
        }

        /** 断网：有没传完的就明确显示「离线，待同步」。 */
        onSyncOffline() {
            // 释放在途核对，旧请求不再持有凭证，复网后可立即重新核对。
            this.syncChecking = false;
            this.syncNetworkEpoch = (this.syncNetworkEpoch || 0) + 1;
            this.syncVerified = null;
            if (this.syncConnection?.personalPaused || this.syncConflict || this.syncConnection?.comparison) return;
            if (this.syncConnection && this.syncPending) this.setSyncStatus('pending');
        }

        /** 「现在去看一眼」——正确性不依赖它（正确性靠 revision 与 claim）。 */
        notifySyncPeers(type) {
            if (this.storagePaused) return;
            this.syncChannel?.postMessage({ type, revision: this.syncConnection?.revision ?? null, localRevision: this.localRevision });
        }

        bindSyncChannel() {
            // Plain HTTP on a LAN may expose getRandomValues without randomUUID.
            const tab = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
            this.syncTabId = `tab-${tab}`;
            if (!('BroadcastChannel' in window)) return;
            this.syncChannel = new BroadcastChannel('pabu-space-sync');
            this.syncChannel.onmessage = event => {
                if (this.storagePaused || !event.data) return;
                // 有人问「这个认领还是你的吗」：只要我还持有就回一声。
                if (event.data.type === 'claim-check') {
                    if (this.syncClaim && this.syncClaim.id === event.data.id) this.syncChannel.postMessage({ type: 'claim-held', id: event.data.id });
                    return;
                }
                // 别的标签页停止/删除了连接：本机重新读一遍记录（此刻已经没有
                // 连接），于是停表、页脚回到「同步」——不需要用户刷新。
                // 正确性不靠这条消息：记录本身与连接代次才是判据。
                // 创建和授权保存期间本页尚无连接，另一页接入后先从本机核对归属。
                const reviewChanged = event.data.type === 'changed' && this.syncJoinAttempt?.reviewingCreation;
                if (reviewChanged || event.data.type === 'personal-pause' || event.data.type === 'stopped') {
                    this.refreshSyncRecord();
                    return;
                }
                if (event.data.type === 'replaced' || (event.data.type === 'changed' && this.syncConnection?.comparison)) {
                    this.refreshSyncRecord().then(record => {
                        if (this.storagePaused) return;
                        const cloud = record?.connection?.comparison;
                        if (!cloud) {
                            if (record?.connection) {
                                this.syncConflict = null;
                                this.setSyncStatus(this.syncSettledStatus());
                            }
                            return;
                        }
                        this.syncConflict = {
                            local: this.syncPayload(), cloud: { config: cloud.config, modules: cloud.modules },
                            baseRevision: cloud.revision, updatedAt: cloud.updatedAt
                        };
                        this.setSyncStatus('conflict');
                    });
                    return;
                }
                if (event.data.type !== 'changed') return;
                // 待发镜像也可能已经由另一页上传，先核对同库回执。
                if (this.v3 && this.syncPending && !this.syncUploadInFlight) return this.onSyncOnline('peer');
                if (!this.syncPending && !this.syncUploadInFlight) this.syncPullCheck();
            };
        }

        /** 冲突裁决。两个方向都会先保住被覆盖的那一份。 */
        async resolveSyncConflict(direction) {
            const conflict = this.syncConflict;
            if (this.localError) {
                this.syncError = '请先保存本机修改，再重新比较';
                this.renderSyncDialog();
                return;
            }
            if (!conflict || !this.syncConnection || !this.canRunOrdinarySync()) return;
            const context = this.syncContextSnapshot();
            const localRevision = this.localRevision;
            const syncRevision = this.syncRecordRevision;
            const unchanged = () => this.syncConflict === conflict && this.syncContextHeld(context) &&
                this.localRevision === localRevision && this.syncRecordRevision === syncRevision &&
                !this.localError && !this.localPending && !this.localSettingsChanged() && JSON.stringify(this.syncPayload()) === JSON.stringify(conflict.local);
            const connection = { ...this.syncConnection };
            delete connection.comparison;
            const target = direction === 'cloud' ? '本机' : '云端';
            const previous = [this.syncRecovery, this.syncOtherRecovery].find(point => point && point.direction !== direction);
            const warning = previous
                ? '将更新' + new Date(previous.savedAt).toLocaleString('zh-CN') + '的' + target + '恢复副本。需要保留旧副本时，请先在冲突页导出。'
                : '将先在此设备上保存' + target + '恢复副本。';
            if (!await this.showUiDialog({
                title: '确认覆盖' + target + '配置？', danger: true, confirmText: '覆盖' + target,
                message: '操作后' + target + '将使用' + (direction === 'cloud' ? '云端' : '本机') + '版本。' + warning
            })) return;
            if (this.syncConflict !== conflict || !this.syncConnection || !this.canRunOrdinarySync()) return;
            const current = this.syncPayload();
            if (!unchanged()) {
                conflict.local = current;
                this.syncError = '本机内容已更新，请重新比较后选择';
                this.renderSyncDialog();
                return;
            }
            let cloud;
            const network = this.syncNetworkGuard();
            try {
                cloud = await this.fetchSyncCloud(null, network);
                network.check();
            } catch (error) {
                if (this.syncConflict === conflict && this.syncContextHeld(context)) {
                    if (this.canHandleSyncReadError(error) && await this.handleSyncTerminal(error)) return;
                    this.setSyncStatus('conflict');
                    this.syncError = '读取云端失败：' + error.message;
                    this.renderSyncDialog();
                }
                return;
            }
            if (!unchanged()) {
                if (this.syncConflict === conflict) {
                    conflict.local = this.syncPayload();
                    this.syncError = '本机内容已更新，请重新比较后选择';
                    this.renderSyncDialog();
                }
                return;
            }
            if (cloud.revision !== conflict.baseRevision) {
                // 云端再次推进，仅持久化新的比较候选，保留原基线和恢复副本。
                this.syncConflict = { local: conflict.local, cloud: { config: cloud.config, modules: cloud.modules }, baseRevision: cloud.revision, updatedAt: cloud.updatedAt };
                this.setSyncStatus('conflict');
                this.syncError = '云端又有了新的修改，请重新选择';
                try {
                    await this.persistSyncRecord({
                        guard: { ...context, localRevision, config: current.config },
                        connection: { ...this.syncConnection, comparison: cloud }
                    }, { network });
                    if (this.storagePaused) return;
                    this.notifySyncPeers('changed');
                } catch (error) {
                    if (error.code === 'superseded' || !this.syncContextHeld(context)) return;
                    this.syncError = '最新比较未保存，请保留两端副本并重新核对：' + error.message;
                }
                this.renderSyncDialog();
                return;
            }
            if (direction === 'cloud' || (this.syncContentEqual(current.config, cloud.config, current.modules, cloud.modules))) {
                try { await this.applyCloudConfig(cloud, network); }
                catch (error) {
                    if (error.code === 'superseded' || !this.syncContextHeld(context)) return;
                    this.syncError = '本机未保存，请重新比较：' + error.message;
                    this.renderSyncDialog();
                    return;
                }
                if (this.storagePaused) return;
                this.syncConflict = null;
                this.syncError = '';
                this.setSyncStatus(this.syncSettledStatus());
                this.notifySyncPeers('changed');
                this.showToast(this.syncContentEqual(current.config, cloud.config)
                    ? '两侧内容一致，已更新同步基线' : '已采用云端配置，本机被替换的那一份已保留');
                return network.recheck();
            }
            // 保留本机：以**检查时**的云端 revision 为基线重提。云端若已再变，
            // 服务端会再给一次 409，那时重新摆候选并说明原因。
            // 被覆盖的是云端那一份 → 与「采用云端」方向对称，先把它留在本机。
            try {
                await this.persistSyncRecord({
                    guard: { ...context, localRevision, config: current.config, isCurrent: unchanged }, connection,
                    recovery: { direction: 'cloud', savedAt: Date.now(), config: cloud.config, modules: cloud.modules || {} },
                    pending: {
                        owner: this.syncTaskOwner(),
                        operationId: crypto.randomUUID(),
                        content: conflict.local,
                        payloadKey: this.syncPayloadKey(),
                        baseRevision: conflict.baseRevision,
                        createdAt: Date.now()
                    }
                }, { network });
            } catch (error) {
                if (error.code === 'superseded' || !this.syncContextHeld(context)) return;
                this.syncError = '本机未保存，请重新比较：' + error.message;
                this.renderSyncDialog();
                return;
            }
            if (this.storagePaused) return;
            this.syncConflict = null;
            this.syncError = '';
            this.setSyncStatus(navigator.onLine === false ? 'pending' : 'syncing');
            if (this.localPending || this.localError || this.localSettingsChanged() ||
                JSON.stringify(current) !== JSON.stringify(this.syncPayload())) {
                return this.protectLateLocalEdit();
            }
            if (!network.current()) return network.recheck();
            await this.startSyncUpload();
        }

        exportSyncConflict() {
            if (!this.syncConflict) return;
            const payload = {
                schemaVersion: 1,
                exportedAt: Date.now(),
                cloud: { revision: this.syncConflict.baseRevision, config: this.syncConflict.cloud.config, modules: this.syncConflict.cloud.modules },
                local: { revision: this.localRevision, config: this.syncConflict.local.config, modules: this.syncConflict.local.modules }
            };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = 'pabu-sync-conflict.json';
            link.click();
            URL.revokeObjectURL(link.href);
        }

        localSettingsChanged() {
            return !!this.localSettingsDraft && this.localDraftFields().some(key => JSON.stringify(this.localSettingsDraft[key]) !== JSON.stringify(this.config[key]));
        }

        setLocalSettingsVisible(visible) {
            const tools = $('#localNavigationTools');
            if (!tools || this.localToolsVisible === visible) return;
            this.localToolsVisible = visible;
            tools.getAnimations().forEach(animation => animation.cancel());
            tools.style.overflow = '';
            if (visible) tools.hidden = false;
            else this.closeLocalSelects();
            tools.inert = !visible;
            if (matchMedia('(prefers-reduced-motion: reduce)').matches) { tools.hidden = !visible; return; }
            const height = tools.getBoundingClientRect().height;
            tools.style.overflow = 'clip';
            const animation = tools.animate([
                { height: `${visible ? 0 : height}px`, opacity: visible ? 0 : 1, transform: visible ? 'translateY(-8px)' : 'none' },
                { height: `${visible ? height : 0}px`, opacity: visible ? 1 : 0, transform: visible ? 'none' : 'translateY(-8px)' }
            ], { duration: 260, easing: 'cubic-bezier(.16,1,.3,1)' });
            animation.onfinish = () => { tools.hidden = !visible; tools.style.overflow = ''; };
        }

        setLocalDrawerOpen(open) {
            const tools = $('#localNavigationTools');
            this.closeLocalSelects();
            tools.dataset.open = String(open);
            $('#localSettingsToggle').setAttribute('aria-expanded', String(open));
            $('#localSettingsToggleText').textContent = open ? '收起设置' : '展开设置';
            $('#localSettingsForm').inert = !open;
            $('#localSettingsBody').setAttribute('aria-hidden', String(!open));
        }

        closeLocalSelects() {
            document.querySelectorAll('.local-select-menu:popover-open').forEach(menu => menu.hidePopover());
        }

        syncLocalSelects() {
            this.syncThemedSelects('#localSettingsForm');
        }

        syncAdminSelects() {
            this.syncThemedSelects('#modalBody .admin-panels', 'admin-select');
        }

        syncThemedSelects(rootSelector, extraClass = '') {
            for (const select of document.querySelectorAll(`${rootSelector} select`)) {
                let wrapper = select.closest('.local-select');
                if (!wrapper) {
                    wrapper = document.createElement('div');
                    wrapper.className = extraClass ? `local-select ${extraClass}` : 'local-select';
                    select.before(wrapper);
                    wrapper.append(select);
                    const label = select.closest('label') || document.querySelector(`label[for="${select.id}"]`);
                    const caption = label?.querySelector('span') || label;
                    if (caption) caption.id = `${select.id}Label`;
                    if (label) label.htmlFor = `${select.id}Button`;
                    const ariaLabel = caption ? '' : (select.getAttribute('aria-label') || '');
                    const buttonName = caption ? `aria-labelledby="${caption.id} ${select.id}Value"` : (ariaLabel ? `aria-label="${this.esc(ariaLabel)}"` : '');
                    const menuName = caption ? `aria-labelledby="${caption.id}"` : (ariaLabel ? `aria-label="${this.esc(ariaLabel)}"` : '');
                    wrapper.insertAdjacentHTML('beforeend', `<button type="button" class="local-select-button" id="${select.id}Button" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="${select.id}Menu" ${buttonName}><span id="${select.id}Value"></span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></button><div class="local-select-menu" id="${select.id}Menu" popover="manual" role="listbox" ${menuName}></div>`);
                    select.hidden = true;
                    const button = wrapper.querySelector('button');
                    const menu = wrapper.querySelector('[role="listbox"]');
                    const highlight = index => {
                        const options = [...menu.children];
                        options.forEach((option, i) => option.classList.toggle('is-active', i === index));
                        button.setAttribute('aria-activedescendant', options[index]?.id || '');
                        const option = options[index];
                        if (option) {
                            const top = option.offsetTop;
                            const bottom = top + option.offsetHeight;
                            if (top < menu.scrollTop) menu.scrollTop = top;
                            else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
                        }
                    };
                    const open = () => {
                        this.closeLocalSelects();
                        const rect = button.getBoundingClientRect();
                        // Sort labels may be longer than the compact toolbar trigger.
                        const compact = select.id === 'syncSpaceSort' && wrapper.closest('.pa-admin');
                        if (compact) {
                            menu.style.width = 'max-content';
                            menu.showPopover();
                        }
                        const width = Math.min(Math.max(compact ? menu.offsetWidth : rect.width, DROPDOWN_MIN_WIDTH), innerWidth - 24);
                        menu.style.width = `${width}px`;
                        menu.style.left = `${Math.max(12, Math.min(rect.right - width, innerWidth - width - 12))}px`;
                        const below = innerHeight - rect.bottom - 12;
                        const above = rect.top - 12;
                        const upward = below < 180 && above > below;
                        menu.style.maxHeight = `${Math.max(44, Math.min(272, upward ? above - 8 : below - 8))}px`;
                        menu.style.top = upward ? 'auto' : `${rect.bottom + 6}px`;
                        menu.style.bottom = upward ? `${innerHeight - rect.top + 6}px` : 'auto';
                        menu.dataset.openedAt = String(performance.now());
                        if (!compact) menu.showPopover();
                        highlight(select.selectedIndex);
                    };
                    const choose = index => {
                        if (!select.options[index] || select.options[index].disabled) return;
                        select.selectedIndex = index;
                        button.querySelector('span').textContent = select.selectedOptions[0]?.textContent || '请选择';
                        [...menu.children].forEach((option, i) => option.setAttribute('aria-selected', String(i === index)));
                        select.dispatchEvent(new Event('change', { bubbles: true }));
                        menu.hidePopover();
                        button.focus({ preventScroll: true });
                    };
                    button.onclick = () => menu.matches(':popover-open') ? menu.hidePopover() : open();
                    menu.addEventListener('toggle', () => {
                        button.setAttribute('aria-expanded', String(menu.matches(':popover-open')));
                        if (!menu.matches(':popover-open')) button.removeAttribute('aria-activedescendant');
                    });
                    menu.onclick = event => {
                        const option = event.target.closest('[role="option"]');
                        if (option) choose(Number(option.dataset.index));
                    };
                    button.onkeydown = event => {
                        const expanded = menu.matches(':popover-open');
                        if (event.key === 'Escape' && expanded) {
                            event.preventDefault(); event.stopPropagation(); menu.hidePopover(); return;
                        }
                        if (event.key === 'Tab') { if (expanded) menu.hidePopover(); return; }
                        if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) {
                            event.preventDefault();
                            if (!expanded) { open(); return; }
                            const current = [...menu.children].findIndex(option => option.classList.contains('is-active'));
                            if (event.key === 'Enter' || event.key === ' ') choose(current);
                            else highlight(event.key === 'Home' ? 0 : event.key === 'End' ? select.options.length - 1 : Math.max(0, Math.min(select.options.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1))));
                        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                            event.preventDefault();
                            if (!expanded) open();
                            const index = [...select.options].findIndex(option => option.textContent.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
                            if (index >= 0) highlight(index);
                        }
                    };
                } else if (extraClass && !wrapper.classList.contains(extraClass)) {
                    wrapper.classList.add(extraClass);
                }
                const button = wrapper.querySelector('button');
                button.disabled = select.disabled;
                wrapper.querySelector('button span').textContent = select.selectedOptions[0]?.textContent || '请选择';
                const menu = wrapper.querySelector('[role="listbox"]');
                menu.innerHTML = [...select.options].map((option, index) => `<button type="button" role="option" tabindex="-1" id="${select.id}Option${index}" data-index="${index}" style="--option-index:${index}" aria-selected="${option.selected}"${option.disabled ? ' disabled' : ''}><span>${this.esc(option.textContent)}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10"/></svg></button>`).join('');
            }
        }

        renderLocalSettings() {
            const draft = this.localSettingsDraft = window.NavigationSchema.publicConfig(structuredClone(this.config));
            const select = $('#localCurrentEngine');
            const editor = $('#localEngineEditor');
            this.renderThemeStyleSelect($('#localThemeStyleSelect'), draft);
            $('#localThemeSelect').value = window.NavigationSchema.appearance(draft).mode;
            $('#localThemeSelect').disabled = !!window.NavigationSchema.THEMES[window.NavigationSchema.appearance(draft).style].mode;
            $('#localIconsToggle').checked = draft.showBookmarkIcons;
            $('#localSettingsError').hidden = true;
            const renderSelection = () => {
                select.innerHTML = draft.searchEngines.map(e => `<option value="${this.esc(e.id)}">${this.esc(e.name)}</option>`).join('');
                select.value = draft.searchEngine;
                this.syncLocalSelects();
            };
            const render = () => {
                editor.innerHTML = draft.searchEngines.map((e, i) => {
                    const position = `引擎 ${i + 1}`;
                    const [name, url] = ['name', 'url'].map((key, j) => {
                        const label = ['名称', '搜索地址'][j];
                        return `<input data-field="${key}" aria-label="${position} ${label}" aria-describedby="localEngineHint" value="${this.esc(e[key])}" ${key === 'url' ? 'type="url" spellcheck="false"' : 'type="text"'}>`;
                    });
                    // 默认项就在它自己的名称右侧标出来，与上方「默认搜索引擎」下拉同源。
                    // 默认项标记：每个引擎都留一个空槽，切默认时只改文本，不整表重绘
                    // （整表重绘会把正在输入的框和焦点一起换掉）。空槽由 :empty 隐藏。
                    const badge = `<span class="local-engine-badge">${e.id === draft.searchEngine ? '默认' : ''}</span>`;
                    // 操作是图标，可访问名与 title 都带上序号：图标本身读不出是给哪一项的。
                    const actions = [
                        ['up', '↑', '上移', i === 0],
                        ['down', '↓', '下移', i === draft.searchEngines.length - 1],
                        ['delete', '✕', '删除', e.id === draft.searchEngine || draft.searchEngines.length === 1]
                    ].map(([action, glyph, label, disabled]) =>
                        `<button type="button" class="btn btn-sm" data-action="${action}" title="${label}" aria-label="${position} ${label}"${disabled ? ' disabled' : ''}>${glyph}</button>`).join('');
                    return `<div class="local-engine-item" data-index="${i}">`
                        + `<span class="local-engine-index" aria-hidden="true">${i + 1}</span>`
                        + `<div class="local-engine-name">${name}${badge}</div>`
                        + url
                        + `<div class="local-engine-actions">${actions}</div>`
                        + `</div>`;
                }).join('');
                $('#localEngineCount').textContent = `${draft.searchEngines.length} 个`;
                renderSelection();
            };
            // 事件委托都在 #localEngineEditor 上，行序号从最近的 .local-engine-item 读——
            // 引擎行已从 fieldset 改成一行一项的 div，选择器必须跟着走。
            const indexOf = event => +event.target.closest('.local-engine-item').dataset.index;
            editor.oninput = event => {
                const field = event.target.dataset.field;
                if (!field) return;
                draft.searchEngines[indexOf(event)][field] = event.target.value;
                renderSelection();
            };
            // 切换默认引擎只改动草稿与「默认」标记，不重绘整张表——
            // 重绘会把正在输入的框和焦点一起换掉。
            const syncDefaultBadge = () => {
                [...editor.children].forEach((row, i) => {
                    const badge = row.querySelector('.local-engine-badge');
                    const current = draft.searchEngines[i]?.id === draft.searchEngine;
                    if (badge) badge.textContent = current ? '默认' : '';
                    row.querySelector('[data-action="delete"]').disabled = current || draft.searchEngines.length === 1;
                });
            };
            select.onchange = () => { draft.searchEngine = select.value; syncDefaultBadge(); };
            $('#localThemeStyleSelect').onchange = event => {
                draft.themeStyle = event.target.value;
                $('#localThemeSelect').disabled = !!window.NavigationSchema.THEMES[draft.themeStyle].mode;
                $('#localThemeSelect').value = window.NavigationSchema.appearance(draft).mode;
            };
            $('#localThemeSelect').onchange = event => { draft.theme = event.target.value; };
            $('#localIconsToggle').onchange = event => { draft.showBookmarkIcons = event.target.checked; };
            editor.onclick = event => {
                const action = event.target.dataset.action;
                if (!action) return;
                const list = draft.searchEngines;
                const index = indexOf(event);
                if (action === 'delete') {
                    if (list.length <= 1 || list[index]?.id === draft.searchEngine) return;
                    list.splice(index, 1);
                } else {
                    const target = action === 'up' ? index - 1 : index + 1;
                    if (target < 0 || target >= list.length) return;
                    [list[index], list[target]] = [list[target], list[index]];
                }
                render();
            };
            $('#localAddEngineBtn').onclick = () => {
                if (draft.searchEngines.length >= 50) { this.showToast('搜索引擎最多 50 个', 'error'); return; }
                draft.searchEngines.push({ id: uid(), name: '新引擎', url: 'https://' });
                render();
                editor.querySelector('.local-engine-item:last-child input').focus();
            };
            const clearIcons = $('#localClearIconCacheBtn');
            clearIcons.hidden = !!window.__pabuBasicHome;
            clearIcons.onclick = clearIcons.hidden ? null : async () => {
                await this.ensureBookmarkIcons();
                if (typeof this.clearBookmarkIconCache === 'function') this.clearBookmarkIconCache();
            };
            render();
            this.syncLocalSelects();
            this.setLocalDrawerOpen(true);
        }

        /**
         * 普通访客的「模块」分组：列出管理员**已开放**的公开模块，
         * 逐个开关 + 由模块声明的偏好白名单生成的控件。
         *
         * 三个条件同时满足才有这一行：公开分类（注册时声明）、管理员开放
         * （服务端策略）、本机未撤回。这里是前两个的界面入口，第三个就是开关本身。
         */
        bindLocalNavigation() {
            this.setLocalStatus(this.localError || '仅保存在本机', !!this.localError);
            $('#localSettingsToggle').onclick = () => this.setLocalDrawerOpen($('#localNavigationTools').dataset.open !== 'true');
            $('#localSettingsForm').addEventListener('change', () => this.syncLocalSelects());
            $('#localSettingsForm').onsubmit = event => { event.preventDefault(); this.saveEditSession(); };
            $('#localCancelBtn').onclick = () => this.cancelEditSession();
            $('#localUndoBtn').onclick = () => this.previewLocalChange(
                this.localPrevious, this.localRevision, '撤销上一操作', '', true
            ).catch(error => this.showToast(error.message, 'error'));
            $('#localCheckpointRestore').onclick = () => this.previewLocalChange(
                this.localCheckpoint.config, this.localRevision, '恢复此版本'
            ).catch(error => this.showToast(error.message, 'error'));
            $('#localCheckpointExport').onclick = () => this.exportLocalNavigation(this.localCheckpoint);
            $('#localExportBtn').onclick = () => this.exportLocalNavigation();
            $('#localHtmlBtn').onclick = async () => {
                try {
                    const snapshot = this.v3 ? this.localNavigationCandidate() : this.localSaved;
                    await import('./bookmark-backup.js');
                    this.downloadNavigation(window.BookmarkBackup.toHtml(snapshot), 'text/html;charset=utf-8', 'pabu-bookmarks.html');
                } catch (error) { this.showToast('导出失败：' + error.message, 'error'); }
            };
            $('#localImportBtn').onclick = () => $('#localImportFile').click();
            $('#localImportFile').onchange = event => { this.importLocalNavigation(event.target.files[0]); event.target.value = ''; };
            $('#localResetBtn').onclick = () => this.resetLocalNavigation();
            $('#localAdoptBtn').onclick = async () => {
                const draft = this.localDraftKey();
                if (await this.confirmAction('放弃当前草稿并采用其他标签页已保存的版本？', '采用已保存版本')) {
                    await this.refreshLocalNavigation(true, draft);
                }
            };
            if ('BroadcastChannel' in window) {
                this.localChannel = new BroadcastChannel('pabu-local-navigation');
                this.localChannel.onmessage = () => this.refreshLocalNavigation();
            }
            window.addEventListener('beforeunload', event => {
                if (this.transferActive || this.localPending || this.localError || this.localSettingsChanged() || this.hasPasteDraft() || $('.ui-dialog-overlay input, .ui-dialog-overlay textarea')) { event.preventDefault(); event.returnValue = ''; }
            });
            window.addEventListener('focus', () => this.refreshLocalNavigation());
            window.addEventListener('online', () => this.checkAdministratorSync());
        }

        async init() {
            try {
                if (this.adminPage) this.identityMarker = this.readIdentityMarker();
                else {
                    this.deferHomeGrid = this.v3 && !window.__pabuBasicHome;
                    this.homeGridRestored = false;
                    this.initialSession = this.boundedSessionProbe();
                    this.initialSession.catch(() => {});
                    const started = Date.now();
                    await this.loadLocalNavigation();
                    if (this.storagePaused) throw new Error('个人存储已暂停');
                    this.migrateConfig();
                    // 首页可以先编辑，云端操作等身份探测和第二次归属核对。
                    this.syncRestoring = true;
                    await this.loadSyncState(true);
                    await this.applySiteDefaults(started);
                    this.applyTheme();
                    this.render();
                }
                this.bind();
                if (this.adminPage) {
                    document.title = 'Pabu 管理后台';
                } else {
                    if (this.v3 && !window.__pabuBasicHome) {
                        // 等外层样式和组件首帧一起就绪，避免先显示基础导航。
                        const controller = new AbortController();
                        const timeout = setTimeout(() => controller.abort(), 12000);
                        try {
                            const { signal } = controller;
                            const ready = Promise.all([window.v3HomeStyle, import('/v3/home.js')])
                                .then(([styled, module]) => {
                                    if (!styled || signal.aborted) throw Error('新版首页不可用');
                                    return module.mount(this, signal);
                                });
                            await Promise.race([ready, new Promise((_, reject) =>
                                signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
                            // 缓存 218 的组件首帧报错后会移除宿主、提示用户并正常结束 mount。
                            const host = $('#app > #v3Home');
                            if (!host?.isConnected || host.hidden || !host.shadowRoot?.querySelector('.screen')) {
                                controller.abort();
                                // 仍在文档中的空宿主会让外层样式继续隐藏基础入口。
                                if (host?.isConnected) host.remove();
                                this.restoreHomeGrid();
                            } else {
                                this.watchHomeHost(host, controller);
                            }
                        } catch {
                            controller.abort();
                            this.restoreHomeGrid();
                            this.showToast('新版组件加载失败，已保留基础入口', 'error');
                        } finally {
                            clearTimeout(timeout);
                            this.deferHomeGrid = false;
                        }
                    }
                    $('#loader').remove();
                    $('#app').hidden = false;
                }
                requestAnimationFrame(() => {
                    if (this.adminPage) this.openAdminPage();
                    else {
                        this.sessionProbe = this.restoreSession();
                        this.loadSyncState();
                    }
                });
                const register = async () => {
                    if (!navigator.serviceWorker) return;
                    try {
                        await navigator.serviceWorker.register('/sw.js');
                        if (!this.v3 || this.adminPage) return;
                        const warm = () => navigator.serviceWorker.controller?.postMessage({ type: 'warm-v3' });
                        navigator.serviceWorker.addEventListener('controllerchange', warm);
                        window.addEventListener('online', warm);
                        const ready = await navigator.serviceWorker.ready;
                        ready.active?.postMessage({ type: 'warm-v3' });
                    } catch (error) { console.warn('Service worker registration failed:', error); }
                };
                if (document.readyState === 'complete') register();
                else window.addEventListener('load', register, { once: true });
            } catch (e) {
                if (this.storagePaused && !this.adminPage) {
                    const loader = $('#loader');
                    loader.className = 'storage-notice';
                    loader.textContent = '个人导航暂时无法打开，已暂停写入和同步。请保留站点数据，核对版本和可用空间。';
                    const retry = document.createElement('button');
                    retry.textContent = '重试';
                    retry.onclick = () => {
                        retry.disabled = true;
                        this.init();
                    };
                    loader.append(retry);
                    window.offerLocalExport?.(loader);
                    return;
                }
                console.error('初始化失败:', e);
                $('#loader').remove();
                document.body.innerHTML = '<div style="padding:40px;text-align:center;color:#666">页面加载失败，请刷新重试</div>';
            }
        }

        migrateConfig() {
            window.NavigationSchema.normalizeLegacy?.(this.config);
            if (this.config.bookmarks && !this.config.categories) {
                this.config.categories = this.config.bookmarks;
                delete this.config.bookmarks;
            }
            if (this.config.showBookmarkIcons === undefined) {
                this.config.showBookmarkIcons = false;
            }
            if (this.config.theme === undefined) {
                this.config.theme = 'auto';
            }
        }

        /**
         * 当前生效的外观。优先级：本机 localStorage → 本机导航配置 → auto。
         * 管理员会话不改变首页外观。
         */
        resolveTheme() {
            try {
                const stored = localStorage.getItem(THEME_STORAGE_KEY);
                if (APPEARANCE_ORDER.includes(stored)) return stored;
            } catch (e) {}
            return this.config.theme || 'auto';
        }

        renderHomeThemeSwitcher() {
            const host = $('#homeThemeSwitcher');
            if (!host || !this.config) return;
            const disabled = this.editLayout || this.themeStyleSaving;
            host.setAttribute('aria-busy', String(!!this.themeStyleSaving));
            this.renderThemeDropdown(host, {
                style: window.NavigationSchema.appearance(this.config, this.classic).style,
                disabled,
                disabledTitle: '请先完成当前编辑或保存',
                optionAttr: 'data-home-theme',
                onSelect: id => this.classic && id === 'liquid' ? location.assign('/') : this.setThemeStyle(id)
            });
            // 这里不再重量模块区顶端：主题入口在宽屏是绝对定位，在窄屏是常规流的
            // 一行，而窄屏模块区本就回到文档流、不参与定位，两种情况都不会挪动
            // 搜索框。顶线的重量在 renderModuleZone 与 resize 两处。
        }

        /**
         * 主题入口统一为「当前主题 + 向下菜单」。主题数量后续只会在
         * NavigationSchema.THEMES 里增加，菜单按注册表生成，新增主题无需改结构。
         * 首页快捷入口与后台画布共用这一个组件。
         */
        renderThemeDropdown(host, { style, disabled = false, disabledTitle = '切换视觉主题', optionAttr, onSelect }) {
            if (!host.children.length) {
                host.innerHTML = `
                    <button type="button" class="home-theme-trigger" id="${host.id}Trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="${host.id}Menu" aria-label="视觉主题">
                        <span class="home-theme-trigger-label" id="${host.id}Value"></span>
                    </button>
                    <div class="local-select-menu home-theme-menu" id="${host.id}Menu" popover="manual" role="listbox" aria-labelledby="${host.id}Value">
                        ${Object.entries(window.NavigationSchema.THEMES).map(([id, item], index) =>
                            `<button type="button" role="option" tabindex="-1" id="${host.id}Option-${id}" data-theme-option="${id}" ${optionAttr}="${id}" style="--option-index:${index}" aria-selected="false"><span>${this.esc(item.name)}</span></button>`).join('')}
                    </div>`;
                this.bindThemeDropdown(host);
            }
            host._themeSelect = onSelect;
            const trigger = host.querySelector('.home-theme-trigger');
            trigger.querySelector('.home-theme-trigger-label').textContent = window.NavigationSchema.THEMES[style]?.name || '';
            trigger.disabled = !!disabled;
            trigger.title = disabled ? disabledTitle : '切换视觉主题';
            for (const option of host.querySelectorAll('[role="option"]')) {
                option.setAttribute('aria-selected', String(option.dataset.themeOption === style));
                option.disabled = !!disabled;
            }
        }

        bindThemeDropdown(host) {
            const trigger = host.querySelector('.home-theme-trigger');
            const menu = host.querySelector('.home-theme-menu');
            const options = () => [...menu.children];
            const selectedIndex = () => Math.max(0, options().findIndex(option => option.getAttribute('aria-selected') === 'true'));
            const highlight = index => {
                const list = options();
                list.forEach((option, i) => option.classList.toggle('is-active', i === index));
                trigger.setAttribute('aria-activedescendant', list[index]?.id || '');
                const option = list[index];
                if (!option) return;
                const top = option.offsetTop;
                const bottom = top + option.offsetHeight;
                if (top < menu.scrollTop) menu.scrollTop = top;
                else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
            };
            const close = (restoreFocus = false) => {
                if (menu.matches(':popover-open')) menu.hidePopover();
                if (restoreFocus) trigger.focus({ preventScroll: true });
            };
            const open = () => {
                if (trigger.disabled) return;
                document.querySelectorAll('.local-select-menu:popover-open').forEach(other => other.hidePopover());
                const rect = trigger.getBoundingClientRect();
                const width = Math.min(rect.width, innerWidth - 24);
                menu.style.width = `${width}px`;
                menu.style.left = `${Math.max(12, Math.min(rect.right - width, innerWidth - width - 12))}px`;
                const below = innerHeight - rect.bottom - 12;
                const above = rect.top - 12;
                const upward = below < 180 && above > below;
                menu.style.maxHeight = `${Math.max(44, Math.min(272, upward ? above - 8 : below - 8))}px`;
                menu.style.top = upward ? 'auto' : `${rect.bottom + 6}px`;
                menu.style.bottom = upward ? `${innerHeight - rect.top + 6}px` : 'auto';
                menu.style.transformOrigin = upward ? 'bottom right' : 'top right';
                menu.dataset.openedAt = String(performance.now());
                menu.showPopover();
                highlight(selectedIndex());
            };
            trigger.onclick = () => menu.matches(':popover-open') ? close() : open();
            trigger.onkeydown = event => {
                const expanded = menu.matches(':popover-open');
                if (event.key === 'Escape' && expanded) {
                    event.preventDefault(); event.stopPropagation(); close(true); return;
                }
                if (event.key === 'Tab') { if (expanded) close(); return; }
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                if (!expanded) { open(); return; }
                const list = options();
                const current = list.findIndex(option => option.classList.contains('is-active'));
                if (event.key === 'Enter' || event.key === ' ') {
                    const option = list[current];
                    if (option && !option.disabled) { close(true); host._themeSelect?.(option.dataset.themeOption); }
                    return;
                }
                const next = event.key === 'Home' ? 0
                    : event.key === 'End' ? list.length - 1
                    : Math.max(0, Math.min(list.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
                highlight(next);
            };
            menu.addEventListener('toggle', () => {
                const expanded = menu.matches(':popover-open');
                trigger.setAttribute('aria-expanded', String(expanded));
                if (!expanded) {
                    trigger.removeAttribute('aria-activedescendant');
                    options().forEach(option => option.classList.remove('is-active'));
                }
            });
            menu.onclick = event => {
                const option = event.target.closest('[role="option"]');
                if (!option || option.disabled) return;
                close(true);
                host._themeSelect?.(option.dataset.themeOption);
            };
            document.addEventListener('pointerdown', event => {
                if (host.contains(event.target)) return;
                close();
            }, true);
        }

        async setThemeStyle(style) {
            if (!Object.hasOwn(window.NavigationSchema.THEMES, style) || this.themeStyleSaving || this.editLayout) return;
            if (window.NavigationSchema.appearance(this.config).style === style) return;
            const previous = this.config;
            const candidate = { ...previous, themeStyle: style };
            this.themeStyleSaving = true;
            this.config = candidate;
            this.applyTheme();
            try {
                if (!await this.saveLocalNavigation(candidate)) throw new Error('主题未能保存到本机');
            } catch (error) {
                if (this.config === candidate) {
                    this.config = previous;
                    this.applyTheme();
                    this.showToast(error.message + '，已还原原主题', 'error');
                }
            } finally {
                this.themeStyleSaving = false;
                this.renderHomeThemeSwitcher();
                $('#homeThemeSwitcherTrigger')?.focus({ preventScroll: true });
            }
        }

        renderThemeStyleSelect(select, config) {
            select.innerHTML = Object.entries(window.NavigationSchema.THEMES).map(([id, item]) =>
                `<option value="${id}">${this.esc(item.name)}${item.mode ? ` · ${item.mode === 'dark' ? '深色' : '浅色'}` : ''}</option>`).join('');
            select.value = window.NavigationSchema.appearance(config).style;
        }

        applyTheme() {
            if (this.adminPage) {
                document.documentElement.dataset.themeStyle = this.classic ? 'classic' : 'liquid';
                document.documentElement.dataset.theme = this.classic ? 'dark' : 'light';
                syncGlassControls();
                return;
            }
            const appearance = window.NavigationSchema.appearance({ ...this.config, theme: this.resolveTheme(),
                themeStyle: window.__pabuBasicHome ? 'classic' : this.v3 ? 'liquid' : this.config.themeStyle }, this.classic);
            const theme = appearance.mode;
            const root = document.documentElement;
            root.dataset.themeStyle = appearance.style;
            // 只缓存本标签页的已生效外观，供独立分享页沿用，不参与配置保存。
            try { sessionStorage.setItem('pabu-appearance', JSON.stringify({ ...appearance, preference: true })); } catch (e) {}
            const fixed = !!window.NavigationSchema.THEMES[appearance.style].mode;
            const modeSelect = $('#themeModeSelect');
            if (modeSelect) { modeSelect.disabled = fixed; modeSelect.value = theme; }
            document.querySelectorAll('meta[name="theme-color"]').forEach(meta => {
                const dark = theme === 'auto' ? meta.media.includes('dark') : theme === 'dark';
                meta.content = appearance.style === 'liquid'
                    ? (dark ? '#101b2c' : '#d9edfb')
                    : (dark ? '#211f1c' : '#efede8');
            });

            if (theme === 'auto') {
                // 跟随系统
                root.removeAttribute('data-theme');
            } else {
                // 强制指定主题
                root.setAttribute('data-theme', theme);
            }
            this.renderHomeThemeSwitcher();
            syncGlassControls();
        }

        render() {
            this.renderEngines();
            this.renderGrid();
        }

        selectedEngine() {
            const engines = this.config.searchEngines;
            return engines.find(e => e.id === this.nextSearchEngine)
                || engines.find(e => e.id === this.config.searchEngine) || engines[0];
        }

        renderEngines() {
            const current = this.selectedEngine();
            const temporary = current.id === this.nextSearchEngine;
            const button = $('#engineBtn');
            $('#engineName').textContent = current.name;
            button.dataset.temporary = String(temporary);
            button.title = current.name + (temporary ? ' · 仅下次网页搜索' : ' · 切换搜索引擎');
            button.setAttribute('aria-label', '选择搜索引擎，当前为' + button.title);
            const dropdown = $('#engineDropdown');
            if (this.classic) {
                dropdown.innerHTML = this.config.searchEngines.map((e, i) =>
                    `<button type="button" role="option" aria-selected="${e.id === this.config.searchEngine}" class="engine-option${e.id === this.config.searchEngine ? ' active' : ''}" style="--option-index:${i}" data-id="${this.esc(e.id)}">${this.esc(e.name)}</button>`
                ).join('');
                return;
            }
            dropdown.setAttribute('role', 'group');
            button.removeAttribute('aria-haspopup');
            dropdown.innerHTML = this.config.searchEngines.map((e, i) =>
                `<button type="button" aria-pressed="${e.id === current.id}" class="engine-option${e.id === current.id ? ' active' : ''}" style="--option-index:${i}" data-id="${this.esc(e.id)}">${this.esc(e.name)}</button>`
            ).join('') + `<div class="engine-preferences">
                <button type="button" role="switch" aria-checked="${!this.temporaryEngineMode}">记住选择<i></i></button>
                <button type="button" data-manage-engines ${this.canEditHome() ? '' : 'hidden'}>管理搜索引擎<span aria-hidden="true">›</span></button>
            </div>`;
        }

        /**
         * 网格编辑表面：一份配置 + 一个宿主元素 + 一个可编辑判据 + 一个变更回调。
         *
         * 首页编辑只使用这一套表面，渲染与交互只有下面这一套方法
         * （renderGrid / bindGridEdit / bindTouchGridDrag / move* 都接受 surface）。
         * 复制一份拖拽代码必然漂移，这个仓库已经付过同形重复的代价。
         *
         * 约定：同一时刻只有一个表面处于可编辑态。后台面板是模态的，首页在它后面只读，
         * 所以两套 handler 按各自宿主绑定、互不串扰即可。
         */
        gridSurface({ getConfig, isEditing, host, changed }) {
            return { getConfig, isEditing, host, changed };
        }

        /** 取表面：显式传入 > 首页表面 > 现场兜底建一份。
         *  兜底那条是给测试夹具用的——有些用例用 Object.create 绕过构造函数，
         *  this.homeSurface 不存在，默认参数会直接抛 TypeError。 */
        surfaceOf(surface) {
            if (surface) return surface;
            if (!this.homeSurface) {
                this.homeSurface = this.gridSurface({
                    getConfig: () => this.config,
                    isEditing: () => this.editLayout,
                    host: $('#grid'),
                    changed: this.saveLocalNavigation.bind(this)
                });
            }
            return this.homeSurface;
        }

        watchHomeHost(host, controller) {
            // 218 组件在后续渲染失败时卸载首页、移除宿主，但不会通知核心恢复网格。
            const parent = host.parentNode;
            const grid = $('#grid');
            const { signal } = controller;
            const observer = new MutationObserver(() => {
                if (host.parentNode === parent) return;
                stop();
                if (signal.aborted || host.isConnected) return;
                // 原样移走的宿主仍有首页。先判别，再中止已脱离文档的组件及其观察器。
                const failed = !host.hidden && !host.shadowRoot.querySelector('.screen');
                controller.abort();
                if (failed && parent.isConnected && !parent.hidden && !$('#v3Home') &&
                    grid && $('#grid') === grid) this.restoreHomeGrid();
            });
            const stop = () => {
                observer.disconnect();
                signal.removeEventListener('abort', stop);
            };
            signal.addEventListener('abort', stop, { once: true });
            observer.observe(parent, { childList: true });
        }

        restoreHomeGrid() {
            // 组件与核心可能先后收到同一异常。只恢复一次，读取当前配置。
            if (this.homeGridRestored) return;
            this.homeGridRestored = true;
            this.deferHomeGrid = false;
            this.renderGrid();
        }

        renderGrid(surface = this.homeSurface) {
            if (this.deferHomeGrid && surface === this.homeSurface) return;
            surface = this.surfaceOf(surface);
            const grid = surface.host;
            surface.cancelGridDrag?.();
            if (!(surface.showIcons ?? surface.getConfig().showBookmarkIcons)) this.cancelManualBookmarkIcons?.(surface);
            const fragment = document.createDocumentFragment();
            // 编辑态多生成两类节点：分类头的手柄/删除按钮，与每类末尾的
            // ＋占位卡。**不进编辑态的模板与改动前逐字相同**，
            // 所以正常访问的首页零回归。
            const editing = surface.isEditing();
            // ⚠️ 分类的拖拽宿主必须是 **.category-header**，不是那个 ⠿ 按钮，
            // 也**不能是整块 <section>**。两条都是实测出来的：
            //  1. <button> 不可拖拽，原生 DnD 只从最近的 draggable 起手，
            //     所以把手上没有 draggable 时一个 dragstart 都不发（实测 0 事件）。
            //  2. 反过来把 draggable 挂到整块 section 上，section 内部**任何**
            //     位置按下都会起拖——包括 ✎ 重命名与 ✕ 删除。那两个按钮于是
            //     变成「按住横拖 = 起拖 → 浏览器按规范抑制随后的 click →
            //     对话框打不开」，比改前更糟（改前根本不起拖，按钮是好的）。
            // 所以宿主收窄到分类头：**可拖的区域**与**分流判据**落在同一处，
            // 而 ✎/✕ 作为 draggable=false 的后代，在按钮上按下不会起拖。
            // 代价是 dragstart.target 解析到 .category-header，
            // 「拖分类」与「拖书签」在该事件上无法区分（书签卡是 section 的子节点、
            // 也是 draggable，命中它时 target 就是 <a> 本身）——
            // 分流靠 pointerdown 记住的真实落点。
            surface.getConfig().categories.forEach((cat, catIdx) => {
                const section = html(`
                    <section class="category" data-cat="${catIdx}">
                        <div class="category-header"${editing ? ' draggable="true"' : ''}>
                            <h2 class="category-title">${this.esc(cat.name)}</h2>
                            ${editing ? `<button type="button" class="category-action category-drag" title="拖拽调整分类顺序" aria-label="拖拽调整分类顺序">⠿</button>
                            <button type="button" class="category-action" data-move-cat="-1" aria-label="前移 ${this.esc(cat.name)}"${catIdx ? '' : ' disabled'}>↑</button>
                            <button type="button" class="category-action" data-move-cat="1" aria-label="后移 ${this.esc(cat.name)}"${catIdx === surface.getConfig().categories.length - 1 ? ' disabled' : ''}>↓</button>
                            <button type="button" class="category-action category-edit" data-edit-cat="${catIdx}" title="重命名分类">✎</button>
                            <button type="button" class="category-action category-del" data-del-cat="${catIdx}" title="删除分类" aria-label="删除分类 ${this.esc(cat.name)}">✕</button>` : ''}
                        </div>
                        <div class="bookmarks"></div>
                    </section>
                `);
                section.dataset.groupId = cat.id;
                const bms = $('.bookmarks', section);
                // 普通主题桌面正文为八列。按行预留高度，书签及焦点顺序仍由完整 DOM 提供。
                if (surface === this.homeSurface && !editing && !surface.getConfig().showBookmarkIcons && cat.bookmarks.length) {
                    bms.style.setProperty('--text-grid-height', (Math.ceil(cat.bookmarks.length / 8) * 50 - 8) + 'px');
                    bms.classList.add('text-grid');
                }
                cat.bookmarks.forEach((bm, bmIdx) => {
                    bms.appendChild(this.createBookmark(bm, catIdx, bmIdx, surface));
                });
                if (editing) {
                    bms.appendChild(html(`<button type="button" class="bookmark bookmark-add" data-add-cat="${catIdx}" title="为「${this.esc(cat.name)}」添加导航" aria-label="为 ${this.esc(cat.name)} 添加导航">＋</button>`));
                }
                fragment.appendChild(section);
            });
            if (editing) {
                fragment.appendChild(html(`<button type="button" class="category-add">＋ 添加分类</button>`));
            }
            for (const img of grid.querySelectorAll('.bookmark-icon[data-icon-mode]')) {
                if (typeof this.bookmarkIconObserverTarget === 'function') {
                    this.bookmarkIconObserver?.unobserve(this.bookmarkIconObserverTarget(img));
                }
                this.cancelBookmarkIcon?.(img);
                const objectUrl = this.bookmarkIconObjectUrls?.get(img);
                if (objectUrl) { URL.revokeObjectURL(objectUrl); this.bookmarkIconObjectUrls.delete(img); }
                img.onload = img.onerror = null;
                img.removeAttribute('src');
            }
            grid.replaceChildren(fragment);
            if (!surface.preview && typeof this.queueBookmarkIcon === 'function') {
                for (const img of grid.querySelectorAll('.bookmark-icon[data-icon-mode]')) {
                    if (this.bookmarkIconObserver) this.bookmarkIconObserver.observe(this.bookmarkIconObserverTarget(img));
                    else this.queueBookmarkIcon(img, 0);
                }
            }
        }

        createBookmark(bm, catIdx, bmIdx, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            // 编辑态下 data-cat/data-bm 是拖拽与增删改的定位依据；
            // 非编辑态不写，首页 DOM 与改动前完全一致。
            const editing = surface.isEditing();
            const attrs = editing ? ` data-cat="${catIdx}" data-bm="${bmIdx}" draggable="true"` : '';
            // 删除按钮压在卡的右上角：整张卡是拖拽宿主，按钮必须自己
            // stopPropagation，否则拖拽起手会把它一起带走。
            const del = editing
                ? `<button type="button" class="bookmark-del" data-del-bm="${bmIdx}" title="删除导航" aria-label="删除导航 ${this.esc(bm.title)}">✕</button>`
                : '';
            // 导航书签默认不显示图标，只有显式开启 true 时才显示。
            // 显示图标时，图标位置位于文字左侧，获取网站的真实图片并裁剪缩放为统一合适大小和形状。
            // 图片加载失败时回退到首字字母牌。
            const showIcons = !window.__pabuBasicHome && (surface.showIcons ?? (surface.getConfig().showBookmarkIcons === true));
            let icon = '';
            const initial = showIcons ? Array.from(String(bm.title || '').trim())[0] || '?' : '';
            if (showIcons && surface.preview) {
                icon = `<span class="bookmark-icon bookmark-icon-fallback" aria-hidden="true">${this.esc(initial.toUpperCase())}</span>`;
            } else if (showIcons) {
                let iconMode = 'auto';
                if (bm.iconUrl) {
                    iconMode = 'custom';
                } else if (typeof this.bookmarkIconIsPrivate === 'function') {
                    try { if (this.bookmarkIconIsPrivate(new URL(bm.url))) iconMode = 'local'; } catch {}
                }
                const iconUrl = bm.iconUrl || bm.url;
                icon = `<img class="bookmark-icon" data-icon-mode="${iconMode}" data-bookmark-url="${this.esc(iconUrl)}"${bm.iconUrl ? ` data-icon-url="${this.esc(bm.iconUrl)}"` : ''} data-icon-state="idle" style="display:none" alt="" aria-hidden="true" loading="eager" decoding="async" draggable="false"><span class="bookmark-icon bookmark-icon-fallback" aria-hidden="true">${this.esc(initial.toUpperCase())}</span>`;
                this.ensureBookmarkIcons().catch(() => {});
            }
            return html(`
                <a class="bookmark${showIcons ? ' has-icon' : ' bookmark-text-only'}"${attrs} href="${this.esc(bm.url)}" target="_blank" rel="noopener" title="${this.esc(bm.title)}">
                    ${icon}<span class="bookmark-title">${this.esc(bm.title)}</span>${del}
                </a>
            `);
        }

        bind() {
            window.addEventListener('resize', () => this.closeLocalSelects());
            document.addEventListener('pointerdown', event => {
                if (!event.target.closest?.('.local-select, .home-theme-switcher')) this.closeLocalSelects();
            }, true);
            window.addEventListener('scroll', event => {
                if (!event.target.closest?.('.local-select-menu')) {
                    const openMenu = document.querySelector('.local-select-menu:popover-open');
                    // 打开菜单时的焦点/布局滚动会以 document 为目标冒泡到这里，不能把它当成用户滚动。
                    if (openMenu && performance.now() - Number(openMenu.dataset.openedAt || 0) < 300) return;
                    this.closeLocalSelects();
                }
            }, { capture: true, passive: true });
            const identityChanged = marker => {
                marker = this.readIdentityMarker() || marker;
                if (marker && marker === this.identityMarker && marker !== 'changed') return;
                this.identityMarker = marker;
                this.checkAdministratorSync(true);
            };
            window.addEventListener('storage', event => { if (event.key === 'pabu-auth-reset') identityChanged(event.newValue); });
            if ('BroadcastChannel' in window) { this.authChannel = new BroadcastChannel('pabu-auth'); this.authChannel.onmessage = event => identityChanged(event.data); }
            setInterval(() => { if (!document.hidden) this.checkAdministratorSync(); }, 30000);
            document.addEventListener('visibilitychange', () => { if (!document.hidden) this.checkAdministratorSync(); if (!this.adminPage) this.onSyncVisibilityChange(); });
            if (this.adminPage) {
                this.bindKeyboardViewport();
                window.addEventListener('online', () => { if (this.logoutUnknown) this.checkAdministratorSync(); });
                window.addEventListener('beforeunload', event => {
                    if (this.authenticated && (this.adminPreferences?.dirty || this.adminPreferences?.saving || this.syncPolicyDraft || this.policySaving || this.policyUnconfirmed || this.configDirty || this.originalSiteDraft || this.pendingNavigation)) {
                        event.preventDefault();
                        event.returnValue = '';
                    }
                });
                document.addEventListener('keydown', event => {
                    if (event.key === 'Escape' && !nestedEscape(event) && !$('#modal').hidden && !$('.ui-dialog-overlay')) $('#cancelBtn').click();
                });
                $('#modalBackdrop').onclick = () => $('#cancelBtn').click();
                $('#cancelBtn').onclick = async () => {
                    if ((await this.closeAdmin()) && this.adminPage) location.href = this.v3 ? '/' : '/classic/';
                };
                $('#saveBtn').onclick = () => this.save();
                $('#modal .modal-content').addEventListener('keydown', event => {
                    if (event.key !== 'Tab' || $('#modal').hidden || $('.ui-dialog-overlay')) return;
                    const items = [...$('#modal .modal-content').querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]')].filter(el => el.getClientRects().length);
                    if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
                    if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); }
                });
                return;
            }
            this.bindLocalNavigation();
            this.bindSyncDialog();
            this.syncEditEntries();
            window.addEventListener('online', () => this.onSyncOnline());
            window.addEventListener('offline', () => this.onSyncOffline());
            $('#modeBtn').onclick = () => this.exitPasteMode();
            this.bindPointerEffects();
            this.bindKeyboardViewport();
            this.bindBookmarkPress();
            this.bindGridEdit();
            $('#searchForm').onsubmit = event => { event.preventDefault(); this.handleSearch(); };
            const input = $('#searchInput');
            input.addEventListener('keydown', event => {
                if (event.key !== 'Enter' || event.isComposing) return;
                if (this.pasteMode && (event.shiftKey || event.ctrlKey || event.metaKey)) return;
                if (!event.shiftKey && !event.ctrlKey && !event.metaKey) { event.preventDefault(); this.handleSearch(); }
            });
            input.oninput = event => { this.handleSearchInput(event); this.autoGrowPasteInput(); };
            input.addEventListener('paste', event => {
                if (this.pasteMode) return;
                const pickup = this.parsePickup(event.clipboardData?.getData('text') || '');
                if (!pickup) return;
                event.preventDefault();
                this.pickupDismissedCode = null;
                input.value = (pickup.kind === 'link' || pickup.kind === 'word-link')
                    ? pickup.href
                    : pickup.kind === 'short'
                        ? ShareCode.formatShortCode(pickup.code)
                        : pickup.code;
                this.handleSearchInput(input);
            });
            const settleDrag = () => {
                window.removeEventListener('pointerup', settleDrag); window.removeEventListener('pointercancel', settleDrag);
                if (!this.pasteUserResized) return;
                if (input.getBoundingClientRect().height > (parseFloat(getComputedStyle(input).minHeight) || 0) + 1) return;
                this.pasteUserResized = false; input.style.height = ''; this.autoGrowPasteInput();
            };
            input.addEventListener('pointerdown', event => {
                if (!this.pasteMode) return;
                const rect = event.currentTarget.getBoundingClientRect();
                if (event.clientX > rect.right - 18 && event.clientY > rect.bottom - 18) {
                    this.pasteUserResized = true; window.addEventListener('pointerup', settleDrag); window.addEventListener('pointercancel', settleDrag);
                }
            });
            $('#helpBtn').onclick = () => this.showHelp();
            $('#captionShareText').onclick = () => {
                const input = $('#searchInput');
                const text = input.value.trim().replace(/^[>》]\s*/, '');
                if (!this.pasteMode) input.value = '> ' + text;
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
                this.handleSearchInput(input);
                this.autoGrowPasteInput();
                if (!this.classic) this.openShareWorkspace('text');
            };
            $('#captionShareFile').onclick = () => {
                const input = $('#searchInput');
                if (!this.pasteMode) {
                    input.value = '》';
                    input.focus();
                    input.setSelectionRange(1, 1);
                    this.handleSearchInput(input);
                }
                this.openShareWorkspace('file');
                $('#transferFileInput').click();
            };
            $('#captionPickup').onclick = () => this.openShareWorkspace('receive');
            $('#transferFileInput').onchange = async event => {
                const files = Array.from(event.target.files || []);
                event.target.value = '';
                if (files.length) {
                    const input = $('#searchInput');
                    if (input && this.isFileShareTrigger((input.value || '')[0])) {
                        input.value = '';
                        this.handleSearchInput(input);
                    }
                    await this.shareFiles(files);
                }
            };
            $('#layoutBtn').onclick = () => this.toggleEditLayout();
            this.syncFooterEntries();
            document.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || nestedEscape(event) || !this.editLayout || $('#v3Home')?.shadowRoot?.querySelector('dialog[open]') || $('.ui-dialog-overlay')) return;
                event.preventDefault(); this.cancelEditSession();
            });
            window.addEventListener('resize', () => this.closeLocalSelects());
            const engineBtn = $('#engineBtn'), dropdown = $('#engineDropdown');
            engineBtn.onclick = event => {
                event.stopPropagation();
                const rect = engineBtn.getBoundingClientRect();
                const wrapperRect = dropdown.parentElement.getBoundingClientRect();
                const width = Math.min(this.classic ? rect.width : window.innerWidth <= 560 ? 172 : 184, window.innerWidth - 24);
                dropdown.style.width = `${width}px`;
                dropdown.style.left = `${rect.left - wrapperRect.left}px`;
                dropdown.hidden = !dropdown.hidden;
                engineBtn.setAttribute('aria-expanded', String(!dropdown.hidden));
                if (!dropdown.hidden) {
                    if (this.classic) return dropdown.querySelector('.engine-option.active')?.focus();
                    const below = window.innerHeight - rect.bottom - 20;
                    const above = rect.top - 20;
                    const upward = below < 300 && above > below;
                    dropdown.style.maxHeight = Math.max(44, upward ? above : below) + 'px';
                    dropdown.style.overflowY = 'auto';
                    dropdown.style.top = upward ? 'auto' : (rect.bottom - wrapperRect.top + 8) + 'px';
                    dropdown.style.bottom = upward ? (wrapperRect.bottom - rect.top + 8) + 'px' : 'auto';
                    dropdown.querySelector('.engine-option.active')?.focus();
                }
            };
            dropdown.onkeydown = event => {
                const keys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
                if (!keys.includes(event.key)) return;
                event.preventDefault();
                const items = [...dropdown.querySelectorAll('button')];
                const i = items.indexOf(document.activeElement);
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
                    (i + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
                items[next].focus();
            };
            dropdown.onclick = async event => {
                const toggle = event.target.closest('[role="switch"]');
                if (toggle) {
                    this.temporaryEngineMode = !this.temporaryEngineMode;
                    try { localStorage.setItem('pabu.engine.once', this.temporaryEngineMode ? '1' : '0'); } catch {}
                    toggle.setAttribute('aria-checked', String(!this.temporaryEngineMode));
                    return;
                }
                const manage = event.target.closest('[data-manage-engines]');
                const option = event.target.closest('.engine-option');
                if (!manage && !option) return;
                dropdown.hidden = true;
                engineBtn.setAttribute('aria-expanded', 'false');
                if (manage) {
                    if (!this.editLayout) await this.enterEditLayout();
                    if (!this.editLayout) return;
                    this.setLocalDrawerOpen(true);
                    const editor = $('#localEnginesDetails');
                    editor.open = true;
                    await Promise.allSettled($('#localNavigationTools').getAnimations().map(animation => animation.finished));
                    if (!this.editLayout || !editor.open) return;
                    editor.scrollIntoView({ block: 'start' });
                    editor.querySelector('summary').focus({ preventScroll: true });
                    return;
                }
                this.nextSearchEngine = null;
                if (this.temporaryEngineMode) this.nextSearchEngine = option.dataset.id;
                else if (option.dataset.id !== this.config.searchEngine) {
                    const config = this.config;
                    config.searchEngine = option.dataset.id;
                    const saving = this.saveLocalNavigation();
                    if (this.v3) saving.then(saved => {
                        if (!saved && this.localQueue === saving && this.config === config) {
                            config.searchEngine = this.localSaved.searchEngine;
                            this.renderEngines();
                        }
                    });
                }
                this.renderEngines();
                input.focus();
            };
            document.onclick = event => {
                if (!event.target.closest('.search-wrapper')) { dropdown.hidden = true; engineBtn.setAttribute('aria-expanded', 'false'); }
            };
            document.onkeydown = event => {
                if (event.target.id === 'v3Home') return;
                if (event.key === '/' && !event.defaultPrevented && !event.isComposing &&
                    !event.ctrlKey && !event.metaKey && !event.altKey && !this.editLayout && !this.pasteMode &&
                    !event.target.closest('input, textarea, select, [contenteditable]') &&
                    !$('.ui-dialog-overlay, .help-overlay, .fav-dialog-overlay, .share-desk, #engineDropdown:not([hidden]), [popover]:popover-open')) {
                    event.preventDefault();
                    input.focus();
                    input.select();
                    return;
                }
                if (event.key !== 'Escape' || nestedEscape(event)) return;
                if (!dropdown.hidden) { dropdown.hidden = true; engineBtn.setAttribute('aria-expanded', 'false'); engineBtn.focus(); }
                else if (!$('#modal').hidden) {
                    this.closeAdmin().then(closed => { if (closed && this.adminPage) location.href = this.v3 ? '/' : '/classic/'; });
                }
                else if (this.pasteMode) this.exitPasteMode();
                else {
                    const pickup = this.resolvePickup(input.value);
                    if (pickup.active) {
                        event.preventDefault?.();
                        this.pickupDismissedCode = pickup.pickup.key;
                        this.handleSearchInput(input);
                    }
                }
            };
        }

        bindKeyboardViewport() {
            const viewport = window.visualViewport;
            if (!viewport) return;
            let frame = 0;
            const sync = () => {
                if (frame) return;
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    const covered = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
                    document.documentElement.style.setProperty('--kb-inset', `${covered}px`);
                    // 编辑区的 max-height 依赖这个变量，键盘弹出/收起后要重新算高度，
                    // 否则会停在键盘弹出前算出的值上
                    this.autoGrowPasteInput();
                });
            };
            viewport.addEventListener('resize', sync);
            viewport.addEventListener('scroll', sync);
            sync();
        }

        bindPointerEffects() {
            if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
            let frame = 0;
            const setPosition = (element, event, xName, yName) => {
                const rect = element.getBoundingClientRect();
                element.style.setProperty(xName, `${event.clientX - rect.left}px`);
                element.style.setProperty(yName, `${event.clientY - rect.top}px`);
            };
            $('#searchForm').addEventListener('pointermove', event => {
                if (frame) return;
                frame = requestAnimationFrame(() => {
                    setPosition($('#searchForm'), event, '--glow-x', '--glow-y');
                    const control = event.target.closest('.search-mode,.search-engine,.search-btn');
                    if (control) setPosition(control, event, '--glow-x', '--glow-y');
                    frame = 0;
                });
            });
            let gridFrame = 0;
            $('#grid').addEventListener('pointermove', event => {
                const bookmark = event.target.closest('.bookmark');
                if (!bookmark || gridFrame) return;
                gridFrame = requestAnimationFrame(() => {
                    setPosition(bookmark, event, '--glow-x', '--glow-y');
                    gridFrame = 0;
                });
            });
        }

        bindBookmarkPress(host) {
            const grid = host || this.surfaceOf().host;
            const releaseTimers = new WeakMap();
            let pressedBookmark = null;
            const press = (bookmark) => {
                clearTimeout(releaseTimers.get(bookmark));
                bookmark.classList.add('is-pressed');
            };
            const release = (bookmark) => {
                if (!bookmark) return;
                clearTimeout(releaseTimers.get(bookmark));
                releaseTimers.set(bookmark, setTimeout(() => bookmark.classList.remove('is-pressed'), 135));
            };
            grid.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                if (pressedBookmark) pressedBookmark.classList.remove('is-pressed');
                pressedBookmark = event.target.closest('.bookmark');
                if (pressedBookmark) press(pressedBookmark);
            });
            grid.addEventListener('pointerout', (event) => {
                if (event.pointerType === 'touch' || !pressedBookmark) return;
                if (pressedBookmark.contains(event.target) && !pressedBookmark.contains(event.relatedTarget)) {
                    pressedBookmark.classList.remove('is-pressed');
                    pressedBookmark = null;
                }
            });
            window.addEventListener('pointerup', () => {
                release(pressedBookmark);
                pressedBookmark = null;
            });
            window.addEventListener('pointercancel', () => {
                pressedBookmark?.classList.remove('is-pressed');
                pressedBookmark = null;
            });
            grid.addEventListener('click', (event) => {
                const bookmark = event.target.closest('.bookmark');
                if (!bookmark) return;
                press(bookmark);
                release(bookmark);
            });
        }

        moveBookmark(fromCat, fromBm, toCat, toBm, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const cats = surface.getConfig().categories;
            // 落点按移除前的位置计算。先换算插入位置，原位落下保留上次撤销。
            const sameCategory = fromCat === toCat;
            const insertAt = sameCategory && fromBm < toBm ? toBm - 1 : toBm;
            if (sameCategory && insertAt === fromBm) return;
            const [item] = cats[fromCat].bookmarks.splice(fromBm, 1);
            cats[toCat].bookmarks.splice(insertAt, 0, item);
            this.renderGrid(surface);
            surface.changed();
        }

        moveCategory(from, to, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const cats = surface.getConfig().categories;
            const [item] = cats.splice(from, 1);
            cats.splice(to, 0, item);
            this.renderGrid(surface);
            surface.changed();
        }

        // ========== 首页编辑模式（书签 / 分类的增删改与拖拽） ==========
        //
        // 拖拽走 HTML5 DnD 而非 pointer 事件：模块那边用 pointer 是因为宽屏
        // 绝对定位卡片要实时跟手并自己处理基准跳变，而书签网格是 CSS grid、
        // 没有 --stack-top 那一层补偿。一次拖拽开始后浏览器会抑制随后的
        // click（规范行为），所以同一张卡既能拖又能点开编辑框，
        // 不需要额外的计时器去区分。

        bindGridEdit(surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const grid = surface.host;
            if (!grid) return;
            let dragFrom = null;
            let dragKind = null;
            let source = null;
            // pointerdown 落在哪个区域，比 dragstart.target 更可靠：
            // 分类的宿主是 .category-header，而书签是 section 内部的 <a>，
            // 两者在 dragstart.target 上无法区分（都解析到最近的 draggable）。
            // 按下时记下真实落点，dragstart 只用它定性。
            // ⚠️ 判据是「落在分类头里」，而**不是**「落在 ⠿ 上」——
            // 宿主已经是分类头，把手只是它内部的一个点。
            let downOnCategory = false;

            const catIndexOf = node => {
                const section = node.closest('.category');
                return section ? +section.dataset.cat : -1;
            };
            const bmIndexOf = node => {
                const card = node.closest('.bookmark');
                return card && card.dataset.bm !== undefined ? +card.dataset.bm : -1;
            };

            grid.addEventListener('pointerdown', event => {
                if (!surface.isEditing() || event.button !== 0) return;
                // ⚠️ 落在 ✎/✕ 上必须取消这次按压，否则会连累按钮。
                // 分类头整块 draggable，而**后代的 draggable="false" 并不能豁免**：
                // 实测 Chrome 里可拖拽祖先的后代（普通 button、写死 draggable=false 的
                // button、h2 都一样）按下照样起拖，dragstart 命中祖先。
                // 于是按住 ✎ 横拖 = 拖走整个分类，浏览器按规范抑制随后的 click，
                // 重命名/删除对话框再也打不开（实测：单独点击正常，一拖就死）。
                // pointerdown 里 preventDefault 能彻底取消起拖——对照页实测
                // 取消后一个 dragstart 都不发，只有 click 照常送达。
                // dragstart 里再 preventDefault 就晚了：拖影已经出现、click 已丢。
                if (event.target.closest('.category-action:not(.category-drag)')) {
                    event.preventDefault();
                    downOnCategory = false;
                    return;
                }
                downOnCategory = !!event.target.closest('.category-header');
            });

            const rememberSource = node => {
                const config = surface.getConfig();
                const index = catIndexOf(node);
                const category = config.categories[index];
                const item = dragKind === 'cat' ? category : category?.bookmarks[dragFrom.bm];
                const tinted = dragKind === 'cat' ? node.closest('.category') : node;
                source = { node, config, index, category, item, tinted };
                tinted?.classList.add('is-dragging');
            };
            const currentSource = () => {
                if (!source || !surface.isEditing()) return false;
                const { node, config, index, category, item } = source;
                return !!item && grid.contains(node) && surface.getConfig() === config &&
                    config.categories[index] === category && catIndexOf(node) === index &&
                    (dragKind === 'cat' || (bmIndexOf(node) === dragFrom.bm && category.bookmarks[dragFrom.bm] === item));
            };

            grid.addEventListener('dragstart', event => {
                if (!surface.isEditing()) return;
                if (downOnCategory) {
                    dragKind = 'cat';
                    dragFrom = catIndexOf(event.target);
                    // .category.is-dragging 的样式早已存在（压暗整块），
                    // 但此前没有任何代码给分类加过这个 class——空规则。
                    // 注意它挂在整个 <section> 上，所以拖一个分类会把它下面
                    // 所有书签卡一起压暗 45%，不是只压暗把手。
                    rememberSource(event.target);
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', String(dragFrom));
                    return;
                }
                const card = event.target.closest('.bookmark');
                // 加号卡不参与排序，它是「新增」入口
                if (!card || card.classList.contains('bookmark-add')) {
                    // 既不是分类头也不是书签卡（例如从 ＋ 卡片起拖）：
                    // 明确取消这次拖拽。什么都不做的话浏览器会照常画拖影，
                    // 松手也没 drop——用户看到的是「能拖、拖了没反应」。
                    event.preventDefault();
                    dragKind = null;
                    return;
                }
                dragKind = 'bm';
                dragFrom = { cat: catIndexOf(card), bm: bmIndexOf(card) };
                rememberSource(card);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', card.dataset.bm);
            });

            let insertion;
            const clearInsertion = () => {
                if (!insertion) return;
                delete insertion.dataset.insert;
                insertion.classList.remove('drop-target');
                insertion = null;
            };
            grid.addEventListener('dragleave', event => {
                if (!grid.contains(event.relatedTarget)) clearInsertion();
            });
            grid.addEventListener('dragover', event => {
                if (!dragKind) return;
                if (!currentSource()) return cancelNativeDrag();
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                clearInsertion();
                const section = event.target.closest('.category');
                if (!section) return;
                if (dragKind === 'bm') {
                    const card = event.target.closest('.bookmark');
                    insertion = card && !card.classList.contains('bookmark-add') ? card : section;
                    insertion.dataset.insert = insertion === section ? 'end' : 'before';
                } else if (+section.dataset.cat !== dragFrom) {
                    insertion = section;
                    section.dataset.insert = +section.dataset.cat > dragFrom ? 'after' : 'before';
                    section.classList.add('drop-target');
                }
            });

            grid.addEventListener('drop', event => {
                clearInsertion();
                if (!dragKind) return;
                if (!currentSource()) return cancelNativeDrag();
                event.preventDefault();
                if (dragKind === 'cat') {
                    const to = catIndexOf(event.target);
                    // 落在自己身上不算移动，必须严格不同才搬
                    if (to >= 0 && to !== dragFrom && surface.getConfig().categories[to]) this.moveCategory(dragFrom, to, surface);
                    $$('.category.drop-target', grid).forEach(n => n.classList.remove('drop-target'));
                } else {
                    const section = event.target.closest('.category');
                    const targetBm = event.target.closest('.bookmark');
                    const toCat = section ? +section.dataset.cat : -1;
                    // 添加分类按钮和网格间隙没有目标分类。
                    const destination = surface.getConfig().categories[toCat];
                    if (!destination) return cancelNativeDrag();
                    // 落在空白书签区（没有具体书签）时追加到该分类末尾
                    const toBm = targetBm && !targetBm.classList.contains('bookmark-add')
                        ? +targetBm.dataset.bm
                        : destination.bookmarks.length;
                    if (toBm >= 0) this.moveBookmark(dragFrom.cat, dragFrom.bm, toCat, toBm, surface);
                }
                cancelNativeDrag();
            });

            grid.addEventListener('dragend', cancelNativeDrag);
            function cancelNativeDrag() {
                clearInsertion();
                downOnCategory = false;
                if (!source) return;
                source.tinted?.classList.remove('is-dragging');
                source = null;
                $$('.bookmark.is-dragging', grid).forEach(n => n.classList.remove('is-dragging'));
                $$('.category.is-dragging', grid).forEach(n => n.classList.remove('is-dragging'));
                // ⚠️ 落点高亮必须在这里也清一遍。drop 只在**松手点位于 #grid 内**
                // 才触发，而监听挂在 grid 上——拖到页头、模块区、留白处松手
                // 走不到 drop 的清理，落点分类就一直压暗着，而它的视觉与
                // .is-dragging 完全相同（同为 opacity .55），用户分不清
                // 「在拖」还是「卡住了」。
                $$('.category.drop-target', grid).forEach(n => n.classList.remove('drop-target'));
                dragKind = null;
                dragFrom = null;
            }
            surface.cancelNativeDrag = cancelNativeDrag;

            grid.addEventListener('click', event => {
                if (!surface.isEditing()) return;
                const target = event.target;

                const addCard = target.closest('.bookmark-add');
                if (addCard) { event.preventDefault(); this.addHomeBookmark(+addCard.dataset.addCat, surface); return; }

                if (target.closest('.category-add')) { event.preventDefault(); this.addHomeCategory(surface); return; }

                const move = target.closest('[data-move-cat]');
                if (move) {
                    const from = catIndexOf(move), to = from + Number(move.dataset.moveCat);
                    if (to < 0 || to >= surface.getConfig().categories.length) return;
                    this.moveCategory(from, to, surface);
                    const row = grid.querySelector('[data-cat="' + to + '"]');
                    const next = row?.querySelector('[data-move-cat="' + move.dataset.moveCat + '"]:enabled');
                    (next || row?.querySelector('.category-edit'))?.focus();
                    return;
                }
                const delCat = target.closest('.category-del');
                if (delCat) { event.preventDefault(); this.deleteHomeCategory(+delCat.dataset.delCat, surface); return; }

                const editCat = target.closest('.category-edit');
                if (editCat) { event.preventDefault(); this.renameHomeCategory(+editCat.dataset.editCat, surface); return; }

                // 删除按钮优先于卡片本身：它压在卡右上角，
                // 若继续往下走会当成「点卡片」而打开编辑框。
                const delBm = target.closest('.bookmark-del');
                if (delBm) {
                    event.preventDefault();
                    event.stopPropagation();
                    this.deleteHomeBookmark(catIndexOf(delBm), +delBm.dataset.delBm, surface);
                    return;
                }

                const card = target.closest('.bookmark');
                if (card) {
                    // 编辑态下书签卡不再是链接入口，点了是打开编辑框
                    event.preventDefault();
                    this.editHomeBookmark(catIndexOf(card), bmIndexOf(card), surface);
                }
            });

            // 编辑态下书签卡整体是拖拽宿主，按下即进入原生拖拽。
            // 链接默认导航由下面的 click 分支拦（编辑态点了是打开编辑框，不是跳转）。
            grid.addEventListener('pointerdown', event => {
                if (!surface.isEditing() || event.button !== 0) return;
                const card = event.target.closest('.bookmark');
                if (!card || card.classList.contains('bookmark-add')) return;
                card.focus();
            });

            this.bindTouchGridDrag(surface);
        }

        /**
         * 触摸端的长按拖拽（书签 / 分类）。
         *
         * 为什么不能靠原生 DnD：MDN 写明 drag events **继承自 mouse events**
         * （"drag events inherited from mouse events"），而触摸没有 mouse 事件链，
         * 所以 iOS Safari / Android Chrome 上按了也不发 dragstart——实测层级的
         * 事实，不是兼容性不足。CSS 的 touch-action 管不了这个，它只决定浏览器
         * 是否接管手势。模块卡片那边不受影响是因为它走的是 pointer 事件。
         *
         * 所以触摸端单独一条 pointer 路径，与模块拖拽同一套机制
         * （pointer capture + window 上的终止监听），排序则复用桌面端
         * 同一个 moveCategory / moveBookmark——两套排序实现就会有两个真值。
         *
         * 激活判据是**长按 400ms、容忍 25px 漂移**（iOS 长按菜单与
         * @dragdroptouch 的 pressHoldDelayMS / pressHoldMargin 同量级）。
         * 不用「一按就拖」：书签网格在首页常常要滚动浏览，抢走手势就没法滚了；
         * 也不用纯位移阈值：滑动页面途中就判成拖拽，误触成本高。
         * ⚠️ 因此**不写 touch-action: none**。
         *
         * 落点用 elementFromPoint 判定，而不是坐标几何：网格会随拖拽重排，
         * 实时几何与缓存中线都可能失效（模块那条路径踩过这个坑，
         * 见 reorderWhileDragging 的注释）。
         */
        bindTouchGridDrag(surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const grid = surface.host;
            if (!grid) return;
            const HOLD_MS = 400;
            const HOLD_TOLERANCE = 25;
            // 激活后的拖拽状态；未激活时 hold 为 null
            let hold = null;
            let drag = null;

            const catIndexOf = node => {
                const section = node.closest('.category');
                return section ? +section.dataset.cat : -1;
            };

            const clearHold = () => {
                if (!hold) return;
                clearTimeout(hold.timer);
                hold.node.classList.remove('is-arming');
                hold = null;
            };

            // 按落点算出「分类 / 书签」的哪一条，统一返回 {kind, cat, bm, node}
            const resolveTarget = (x, y) => {
                const el = document.elementFromPoint(x, y);
                if (!el) return null;
                if (el.closest('.category-add')) return null;
                // 添加卡只作为末尾落点，仍禁止从它起拖。
                const card = el.closest('.bookmark-add') ? null : el.closest('.bookmark');
                const section = el.closest('.category');
                const toCat = section ? +section.dataset.cat : -1;
                if (toCat < 0) return null;
                const category = surface.getConfig().categories[toCat];
                if (!category || !grid.contains(section)) return null;
                const toBm = card && card.dataset.bm !== undefined ? +card.dataset.bm : category.bookmarks.length;
                return { card, cat: toCat, bm: toBm, section, category, item: category.bookmarks[toBm] };
            };

            grid.addEventListener('pointerdown', event => {
                // 只接触摸。鼠标走已验证的原生 DnD，两条路径**互不重叠**：
                // 桌面端若也进这条路径，就要额外处理「一按就拖 vs 选文字」。
                if (event.pointerType !== 'touch' || event.button !== 0) return;
                if (hold || drag || event.isPrimary === false) return;
                if (!surface.isEditing()) return;
                // ✎/✕ 上按下不拖（同 pointerdown 的排除，见 bindGridEdit）
                if (event.target.closest('.category-action:not(.category-drag)')) return;

                const header = event.target.closest('.category-header');
                const card = event.target.closest('.bookmark');
                const node = header || (card && !card.classList.contains('bookmark-add') ? card : null);
                if (!node) return;

                const source = {
                    node,
                    kind: header ? 'cat' : 'bm',
                    from: header
                        ? catIndexOf(header)
                        : { cat: catIndexOf(card), bm: +card.dataset.bm }
                };
                const config = surface.getConfig();
                const index = catIndexOf(node);
                const category = config.categories[index];
                const item = header ? category : category?.bookmarks[source.from.bm];
                if (!item) return;
                const current = () => surface.isEditing() && grid.contains(node) && surface.getConfig() === config &&
                    config.categories[index] === category && catIndexOf(node) === index &&
                    (header || category.bookmarks[source.from.bm] === item);
                hold = {
                    ...source,
                    // pointerId 必须存下来：settle 用它判断「这次松手是不是
                    // 这一根手指」。早先没存，settle 里 `hold.pointerId` 恒为
                    // undefined，与任何 pointerId 都不相等——于是那一道守卫
                    // 只能靠 `!event` 兜底，pointercancel 路径上 hold 清不掉。
                    initialTarget: event.target,
                    pointerId: event.pointerId,
                    x: event.clientX,
                    y: event.clientY,
                    timer: setTimeout(() => activate(event.pointerId), HOLD_MS)
                };
                node.classList.add('is-arming');

                function activate(pointerId) {
                    if (!hold || hold.pointerId !== pointerId) return;
                    const { node: n, kind, from } = hold;
                    clearHold();
                    // ⚠️ 「压暗谁」必须与「复原谁」是同一个元素。分类拖拽压暗的是
                    // **整块 section**（CSS 就是 .category.is-dragging），
                    // 而收尾时若按 node（分类头）去 remove，section 上那层永远清不掉——
                    // 只要这次拖拽没提交（取消、落点无效），压暗就会一直留着。
                    // 所以把承载 class 的元素记进 drag，两边都读它。
                    const tinted = kind === 'cat' ? (n.closest('.category') || n) : n;
                    if (!current()) return;
                    drag = { id: pointerId, node: n, tinted, kind, from, current, to: null };
                    tinted.classList.add('is-dragging');
                    // 拖拽期间接管后续手势，并阻止滚动/缩放被浏览器抢走。
                    // touch-action 在 CSS 里**不能**这么写（会把滚动永久禁掉），
                    // 只能在激活这一刻取消。
                    try { n.setPointerCapture(pointerId); } catch (e) {}
                }
            });

            const move = event => {
                if (hold) {
                    if (event.pointerId !== hold.pointerId) return;
                    // 长按期间的漂移超过容忍 = 用户在滚动，不是想拖
                    const dx = event.clientX - hold.x;
                    const dy = event.clientY - hold.y;
                    if (Math.hypot(dx, dy) > HOLD_TOLERANCE) {
                        clearHold();
                        return;
                    }
                    return;
                }
                if (!drag || event.pointerId !== drag.id) return;
                event.preventDefault();
                if (drag.marker) delete drag.marker.dataset.insert;
                const target = resolveTarget(event.clientX, event.clientY);
                if (!target) {
                    $$('.category.drop-target', grid).forEach(n => n.classList.remove('drop-target'));
                    drag.to = null;
                    return;
                }
                drag.to = target;
                if (drag.kind === 'bm') {
                    drag.marker = target.card || target.section;
                    drag.marker.dataset.insert = target.card ? 'before' : 'end';
                } else if (target.cat !== drag.from) {
                    drag.marker = target.section;
                    drag.marker.dataset.insert = target.cat > drag.from ? 'after' : 'before';
                }
                $$('.category.drop-target', grid).forEach(n => n.classList.remove('drop-target'));
                if (drag.kind === 'cat' && target.section && target.cat !== drag.from) {
                    target.section.classList.add('drop-target');
                }
            };

            const settle = event => {
                if (hold && (!event || event.pointerId === hold.pointerId)) clearHold();
                if (!drag || (event && event.pointerId !== drag.id)) return;
                if (drag.marker) delete drag.marker.dataset.insert;
                const { node, tinted, kind, from, to, id, current } = drag;
                drag = null;
                try { node.releasePointerCapture(id); } catch (e) {}
                tinted.classList.remove('is-dragging');
                $$('.category.drop-target', grid).forEach(n => n.classList.remove('drop-target'));
                // to 只在 move 里被设过。长按满 400ms 却一直没动时它是 null——
                // 不看这一条，松手就会把元素挪到一个用户没指过的地方。
                // （一个曾经存在的 `moved` 标志被删掉了：它与 `!to` 等价，
                //   变异验证显示删掉它没有任何用例转红，即它是死代码。）
                if (!event || event.type === 'pointercancel' || !current()) return;
                suppressNextClick(node);
                if (!to || !grid.contains(to.section) || surface.getConfig().categories[to.cat] !== to.category) return;
                if (kind === 'bm' && to.category.bookmarks[to.bm] !== to.item) return;
                if (kind === 'cat') {
                    if (to.cat !== from) this.moveCategory(from, to.cat, surface);
                } else if (to.cat !== from.cat || to.bm !== from.bm) {
                    this.moveBookmark(from.cat, from.bm, to.cat, to.bm, surface);
                }
            };

            surface.cancelGridDrag = () => {
                surface.cancelNativeDrag?.();
                settle();
            };
            window.addEventListener('lostpointercapture', event => {
                // 子节点把隐式捕获交给拖动宿主时，原节点也会收到丢失事件。
                if (hold && hold.pointerId === event.pointerId) {
                    const fromSource = event.target === hold.initialTarget || event.target === hold.node;
                    if (fromSource && !hold.node.hasPointerCapture?.(event.pointerId)) clearHold();
                }
                if (drag?.id === event.pointerId && event.target === drag.node) settle();
            });
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', settle);
            window.addEventListener('pointercancel', settle);

            // 激活后抑制一次 click：长按松手会顺带触发 click，
            // 而 click 分支会打开编辑框 / 新建对话框——用户只想挪个位置。
            function suppressNextClick(node) {
                const swallow = event => {
                    if (!(node === event.target || node.contains(event.target))) return;
                    event.stopPropagation();
                    event.preventDefault();
                };
                grid.addEventListener('click', swallow, { capture: true, once: true });
                // 万一这次没有 click（例如手指在激活后滑走），兜底移除，
                // 否则监听会一直留着，下一次真实点击被吞掉。
                setTimeout(() => grid.removeEventListener('click', swallow, true), 600);
            }
        }

        /** 书签字段校验：标题非空、URL 必须是 http/https。 */
        bookmarkFieldError([title, url, iconUrl = '']) {
            if (!title || !title.trim()) return '请填写标题';
            const trimmed = (url || '').trim();
            if (!trimmed) return '请填写网址';
            let parsed;
            try { parsed = new URL(trimmed); } catch (e) { return '网址格式不正确'; }
            if (parsed.username || parsed.password) return '网址不能包含登录凭据';
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '网址必须以 http:// 或 https:// 开头';
            if (iconUrl.trim()) {
                if (iconUrl.trim().length > 2048) return '图标地址不能超过 2048 个字符';
                try { parsed = new URL(iconUrl.trim()); } catch { return '图标地址格式不正确'; }
                if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || iconUrl.trim().includes('#')) return '图标地址必须使用无凭据且不含片段的 HTTP/HTTPS 地址';
            }
            return '';
        }

        checkHomeDraft(draft) {
            if (!draft || !this.v3 || !this.editLayout || this.localSettingsSaving || draft !== this.localSettingsDraft) {
                throw Error('草稿已变化，请重新编辑');
            }
        }

        // Mixed-version clients can still load a cached home module that calls this method.
        changeDraftAppearance(draft, themeStyle, theme) {
            this.checkHomeDraft(draft);
            window.NavigationSchema.validate({ ...this.localNavigationCandidate(), themeStyle, theme });
            Object.assign(draft, { themeStyle, theme });
        }

        applyDraftCategories(draft, categories) {
            this.checkHomeDraft(draft);
            window.NavigationSchema.validate({ ...this.localNavigationCandidate(), categories });
            draft.categories = categories;
            this.renderGrid(this.homeSurface);
            this.homeSurface.changed();
        }

        changeDraftCategory(draft, id, name, confirmed = null) {
            const categories = draft.categories.slice();
            const index = categories.findIndex(c => c.id === id);
            if (id !== null && index < 0) throw Error('分类已变化');
            if (name === null) {
                if (index < 0 || categories.length < 2) throw Error('至少保留一个分类');
                if (categories[index].bookmarks.length && confirmed !== categories[index]) throw Error('请先移动分类中的书签');
                categories.splice(index, 1);
            } else {
                name = name.trim();
                if (!name || name === '全部' || categories.some(c => c.id !== id && c.name.trim() === name)) {
                    throw Error('请输入不重复的分类名，全部为保留名称');
                }
                if (index < 0) categories.push({ id: uid(), name, bookmarks: [] });
                else categories[index] = { ...categories[index], name };
            }
            this.applyDraftCategories(draft, categories);
        }

        addDraftBookmark(draft, [title, url, iconUrl, category]) {
            const index = draft.categories.findIndex(c => c.id === category);
            if (index < 0) throw Error('请先创建或选择分类');
            const categories = structuredClone(draft.categories);
            const item = { id: uid(), title, url, ...(iconUrl ? { iconUrl } : {}) };
            categories[index].bookmarks.push(item);
            window.NavigationSchema.appendRanks({ categories }, [item]);
            // 在副本中校验编号后的大小，成功才原位追加，保留刷新中的书签与分类身份。
            this.checkHomeDraft(draft);
            window.NavigationSchema.validate({ ...this.localNavigationCandidate(), categories });
            draft.categories[index].bookmarks.push(item);
            window.NavigationSchema.appendRanks(draft, [item]);
            this.renderGrid(this.homeSurface);
            this.homeSurface.changed();
            return item.id;
        }

        async addHomeBookmark(catIdx, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const cat = surface.getConfig().categories[catIdx];
            if (!cat) return;
            const result = await this.showUiDialog({
                title: `为「${cat.name}」添加导航`,
                fields: [{ label: '标题' }, { label: '网址', placeholder: 'https://' }, { label: '自定义图标地址（可选）', placeholder: 'https://' }],
                confirmText: '添加',
                validate: (values, choices) => this.bookmarkFieldError(values)
            });
            if (!result) return;
            const [title, url, iconUrl] = result.values;
            const item = { id: uid(), title: title.trim(), url: url.trim(), ...(iconUrl.trim() ? { iconUrl: iconUrl.trim() } : {}) };
            cat.bookmarks.push(item);
            window.NavigationSchema.appendRanks(surface.getConfig(), [item]);
            this.renderGrid(surface);
            surface.changed();
            // 提示语要指向真正能提交这次改动的那颗按钮。
            if (surface === this.siteSurface) this.showToast('导航已添加，点右上角「保存并发布」生效');
            else this.showToast('导航已添加，回到编辑栏点「保存配置」生效');
        }

        async editHomeBookmark(catIdx, bmIdx, surface = this.homeSurface, draftFields = null, refreshIcon = false, rediscover = false) {
            surface = this.surfaceOf(surface);
            const bm = surface.getConfig().categories[catIdx]?.bookmarks[bmIdx];
            if (!bm) return;
            const iconsEnabled = () => !window.__pabuBasicHome && (surface.showIcons ?? (surface.getConfig().showBookmarkIcons === true));
            const result = draftFields && this.v3 && this.editLayout && surface === this.homeSurface
                ? { values: draftFields, choices: { refreshIcon, rediscover } }
                : await this.showUiDialog({
                title: '编辑导航',
                message: '更换分类时移至目标分类末尾。',
                fields: [{ label: '标题', value: bm.title }, { label: '网址', value: bm.url }, { label: '自定义图标地址（可选）', value: bm.iconUrl || '', placeholder: '留空时自动获取' },
                    { label: '所属分类', value: surface.getConfig().categories[catIdx].id,
                        items: surface.getConfig().categories.map(c => ({ value: c.id, label: c.name })) },
                    { label: '原分类内顺序', value: 'stay', items: [
                        { value: 'stay', label: '保持位置' },
                        { value: 'previous', label: '前移一位', disabled: bmIdx === 0 },
                        { value: 'next', label: '后移一位', disabled: bmIdx === surface.getConfig().categories[catIdx].bookmarks.length - 1 }
                    ] }],
                options: iconsEnabled() ? [{ kind: 'checkbox', name: 'refreshIcon', value: 'true', label: '保存并刷新图标' },
                    { kind: 'checkbox', name: 'rediscover', value: 'true', label: '本次由服务端重新发现公网图标',
                        available: values => this.canRediscoverIcon?.(values[1], values[2]) === true }] : [],
                confirmText: '保存',
                validate: values => this.bookmarkFieldError(values)
            });
            if (!result) return;
            if (draftFields && this.bookmarkFieldError(result.values)) return;
            const [title, url, iconUrl] = result.values;
            const categories = surface.getConfig().categories;
            const destination = categories.find(c => c.id === result.values[3]);
            const origin = categories[catIdx];
            if (origin?.bookmarks[bmIdx] !== bm || !destination) return;
            if (destination !== origin) {
                origin.bookmarks.splice(bmIdx, 1);
                destination.bookmarks.push(bm);
            } else {
                const offset = result.values[4] === 'next' ? 1 : result.values[4] === 'previous' ? -1 : 0;
                const list = origin.bookmarks;
                if (offset && list[bmIdx + offset]) [list[bmIdx], list[bmIdx + offset]] = [list[bmIdx + offset], bm];
            }
            bm.title = title.trim();
            bm.url = url.trim();
            if (iconUrl.trim()) bm.iconUrl = iconUrl.trim(); else delete bm.iconUrl;
            surface.changed();
            if ((result.choices.refreshIcon || result.choices.rediscover) && iconsEnabled()) {
                this.renderGrid(surface);
                const { id, url: target, iconUrl: icon } = bm;
                const position = destination.bookmarks.indexOf(bm);
                const current = () => iconsEnabled() && bm.id === id && bm.url === target && bm.iconUrl === icon &&
                    surface.getConfig().categories.includes(destination) && destination.bookmarks[position] === bm;
                await this.ensureBookmarkIcons();
                if (!current()) return;
                const message = await this.refreshBookmarkIcon(bm, surface, Boolean(result.choices.rediscover), true);
                if (message === null || !current()) return;
                if (message && !message.success) this.showToast(message, 'error');
                else {
                    if (this.v3 && surface === this.homeSurface) {
                        this.iconUpdates ??= new WeakMap();
                        const origin = new URL(target).origin;
                        for (const group of surface.getConfig().categories) for (const item of group.bookmarks) {
                            const same = icon ? item.iconUrl === icon : !item.iconUrl && new URL(item.url).origin === origin;
                            if (same) this.iconUpdates.set(item, (this.iconUpdates.get(item) || 0) + 1);
                        }
                    }
                    this.showToast(message?.success || '图标已刷新');
                    this.renderGrid(surface);
                }
            } else {
                this.renderGrid(surface);
            }
        }

        async deleteHomeBookmark(catIdx, bmIdx, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const config = surface.getConfig();
            const category = config.categories[catIdx];
            const bm = category?.bookmarks[bmIdx];
            if (!bm) return;
            if (!await this.confirmAction(`删除导航「${bm.title}」？`, '删除导航', true)) return;
            if (surface.getConfig() !== config || config.categories[catIdx] !== category ||
                category.bookmarks[bmIdx] !== bm) return;
            category.bookmarks.splice(bmIdx, 1);
            this.renderGrid(surface);
            surface.changed();
        }

        async addHomeCategory(surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const name = await this.promptValue('添加分类', '分类名称', { validate: ([v]) => (v && v.trim()) ? '' : '请填写分类名称' });
            if (name === null) return;
            surface.getConfig().categories.push({ id: uid(), name: name.trim(), bookmarks: [] });
            this.renderGrid(surface);
            surface.changed();
        }

        async renameHomeCategory(catIdx, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            const cat = surface.getConfig().categories[catIdx];
            if (!cat) return;
            const name = await this.promptValue('重命名分类', '分类名称', {
                value: cat.name,
                validate: ([v]) => (v && v.trim()) ? '' : '请填写分类名称'
            });
            if (name === null) return;
            cat.name = name.trim();
            this.renderGrid(surface);
            surface.changed();
        }

        async deleteHomeCategory(catIdx, surface = this.homeSurface) {
            surface = this.surfaceOf(surface);
            // 至少留一个分类：首页要有一个容器，否则网格整块空掉
            const config = surface.getConfig();
            if (config.categories.length <= 1) {
                this.showToast('至少保留一个分类', 'error');
                return;
            }
            const cat = config.categories[catIdx];
            if (!cat) return;
            const message = cat.bookmarks.length
                ? `删除分类「${cat.name}」及其中的 ${cat.bookmarks.length} 个导航？`
                : `删除分类「${cat.name}」？`;
            if (!await this.confirmAction(message, '删除分类', true)) return;
            if (surface.getConfig() !== config || config.categories[catIdx] !== cat || config.categories.length <= 1) return;
            config.categories.splice(catIdx, 1);
            this.renderGrid(surface);
            surface.changed();
        }

        search() {
            const q = $('#searchInput').value.trim();
            if (!q) return;
            const engine = this.selectedEngine();
            if (engine) window.open(engine.url + encodeURIComponent(q), '_blank', 'noopener');
            if (this.nextSearchEngine) {
                this.nextSearchEngine = null;
                this.renderEngines();
            }
            $('#searchInput').value = '';
            this.pickupDismissedCode = null;
            $('#searchInput').dispatchEvent(new Event('pabu-search-change'));
        }

        // ========== 书签模糊检索 ==========

        readIdentityMarker() {
            try { return localStorage.getItem('pabu-auth-reset'); } catch { return null; }
        }

        identityChangedOnDisk() {
            if (!this.adminPage) return false;
            const marker = this.readIdentityMarker();
            if (!marker || marker === this.identityMarker) return false;
            this.identityMarker = marker;
            return true;
        }

        notifyIdentityChanged() {
            this.identityMarker = uid();
            try { localStorage.setItem('pabu-auth-reset', this.identityMarker); } catch {}
            this.authChannel?.postMessage(this.identityMarker);
        }

        hasAdministratorDraft() {
            return this.adminPreferences?.dirty || this.adminPreferences?.saving || this.configDirty || this.navigationSaving || !!this.pendingNavigation || !!$('.ui-dialog-overlay');
        }

        async checkAdministratorSync(reset = false) {
            if (reset || this.identityChangedOnDisk()) {
                this.clearPrivateState();
                this.initialSession = null;
                this.reopenAdmin = this.adminPage;
            } else if ((this.administratorChecking && !this.administratorChecking.startup) || this.loggingOut) return;
            if (this.adminPage && !this.openAdmin) return;
            const probe = this.administratorChecking = {};
            const trustVersion = this.trustVersion;
            const epoch = this.privateEpoch;
            const current = () => epoch === this.privateEpoch && this.administratorChecking === probe;
            try {
                const session = await this.boundedSessionProbe(probe);
                if (!current() || typeof session?.authenticated !== 'boolean') return;
                if (this.openAdmin && (this.reopenAdmin || (this.adminPage && !this.authenticated && session.authenticated))) {
                    if (session.authenticated) this.endLoginInteraction();
                    this.authenticated = session.authenticated;
                    this.sessionTrusted = !!session.trusted;
                    if (this.authenticated && !this.siteLoaded) {
                        // 首次导航读取也属于本次探测，超时后由下一轮重新核对身份再加载。
                        this.reopenAdmin = true;
                        await this.loadSiteEditor(probe);
                        if (!current()) return;
                    }
                    $('#loader')?.remove();
                    this.reopenAdmin = false;
                    // 匿名结果已核对完毕，密码交互期间允许下一次身份探测。
                    if (!this.authenticated) this.administratorChecking = false;
                    await this.openAdmin();
                    return;
                }
                if (!session.authenticated) {
                    if (this.authenticated) await this.expirePrivateState();
                    return;
                }
                if (typeof session.trusted === 'boolean' && !this.trustWriting && trustVersion === this.trustVersion) {
                    this.sessionTrusted = session.trusted;
                    const toggle = $('#trustDeviceToggle');
                    if (toggle) toggle.checked = session.trusted;
                    this.updateTrustDeviceHint();
                }
                if (this.logoutUnknown) { this.setLogoutUnknown(false); return; }
                if (!this.authenticated) {
                    this.authenticated = true;
                    this.sessionTrusted = !!session.trusted;
                    return;
                }
                if (!this.siteLoaded || !this.authenticated) return;
                const navigation = await this.probeAdminNavigation(probe);
                if (!this.authenticated || !current()) return;
                if (navigation.revision > this.navigationRevision) {
                    if (this.hasAdministratorDraft()) {
                        this.showToast('站点导航已被其他管理员更新，当前草稿已保留', 'error', 8000);
                        return;
                    }
                    this.siteConfig = structuredClone(navigation.config);
                    this.navigationRevision = navigation.revision;
                    this.configSnapshot = JSON.stringify(this.siteConfig);
                    this.configDirty = false;
                    if (this.siteSurface) { this.renderSiteEditor(); this.renderSiteControls(); }
                }
            } catch (e) {
                if (current() && this.authenticated) this.showToast('暂时无法同步，联网后重试', 'error');
            } finally { if (current()) this.administratorChecking = false; }
        }

        resetSiteEditorState() {
            this.adminPreferences = null;
            this.invitesRequest = this.spacesRequest = null;
            this.resettingSpaces = new Set();
            this.syncFailedSpaces = new Set();
            this.clearInviteDisplay();
            this.policyUnconfirmed = false;
            this.syncPolicyDraft = this.syncPolicy = null;
            this.policyReadFailed = false;
            this.policySaving = false;
            this.siteLoaded = false;
            this.siteConfig = this.siteSurface = this.originalSiteDraft = this.siteConflict = null;
            this.configDirty = this.configSaving = this.navigationSaving = false;
            this.navigationRevision = this.configSnapshot = this.pendingNavigation = null;
            this.adminTab = this.classic ? 'site' : 'sync';
            this.adminReturnFocus = null;
            try { sessionStorage.removeItem('pabu-pending-site'); } catch {}
        }

        endLoginInteraction() {
            this.loginInteraction?.abort();
            this.loginInteraction = null;
        }

        beginLoginInteraction() {
            this.endLoginInteraction();
            this.loginInteraction = new AbortController();
            return this.loginInteraction.signal;
        }

        async expirePrivateState() {
            if (!this.authenticated) return;
            const warning = this.logoutAllPending ? '全部会话撤销结果未确认，其他设备可能仍处于登录状态。请重新登录后核对并重试。' : '';
            this.clearPrivateState();
            if (this.adminPage) {
                const epoch = this.privateEpoch;
                const loginSignal = this.beginLoginInteraction();
                const login = await this.showUiDialog({ loginSignal, title: '登录已失效', message: warning + '未发布草稿已清除，请重新登录管理后台。', confirmText: '重新登录', cancelText: '关闭' });
                if (loginSignal.aborted || epoch !== this.privateEpoch || this.authenticated) return;
                if (login) await this.openAdmin();
                else location.href = this.v3 ? '/' : '/classic/';
            } else this.showToast(warning || '管理员登录已失效', 'error');
        }

        clearPrivateState() {
            this.endLoginInteraction();
            this.logoutAllPending = false;
            this.reopenAdmin = false;
            this.authenticated = this.sessionTrusted = this.passwordChangeRequired = false;
            this.privateEpoch = (this.privateEpoch || 0) + 1;
            this.trustWriting = false;
            this.administratorChecking = this.changingPassword = this.loggingOut = this.logoutUnknown = false;
            this.resetSiteEditorState();
            clearTimeout(this.syncSpacesSearchTimer);
            this.syncSpacesSearchTimer = null;
            this.syncInviteBatch = this.syncInvites = this.syncSpaces = this.syncUsage = this.syncPolicy = null;
            this.syncInvitePage = this.syncInviteCounts = this.syncSpacesPage = null;
            this.syncBulkBusy = this.syncSpacesClamping = this.syncInvitesRendered = this.syncSpacesRendered = false;
            this.syncInviteSelected = new Set();
            this.syncSpacesSelected = new Set();
            this.syncInvitesFilter = { state: 'all', offset: 0, limit: SYNC_PAGE_SIZE };
            this.syncSpacesFilter = { q: '', state: 'all', sort: 'updated', offset: 0, limit: SYNC_PAGE_SIZE };
            if (!this.adminPage) return;
            $('#modal').hidden = true;
            $('#modalBody').inert = $('#modalBody').hidden = false;
            $('#modalBody').replaceChildren();
            $$('.ui-dialog-overlay').forEach(el => el.remove());
            this.applyTheme();
        }

        boundedSessionProbe(adminProbe) {
            return this.boundedAdminRequest(signal => this.loadSession(signal, adminProbe));
        }

        probeAdminNavigation(adminProbe) {
            return this.boundedAdminRequest(signal => API.get('/api/admin/navigation', { signal, adminProbe }));
        }

        // 身份、导航、概览、管理配置及密码验证独立计时，覆盖响应正文等待。
        async boundedAdminRequest(send, timeoutMs = 20000) {
            const signal = AbortSignal.timeout(timeoutMs);
            const timeout = new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            return Promise.race([send(signal), timeout]);
        }

        async loadSession(signal, adminProbe) {
            return API.get('/api/session', { signal, adminProbe });
        }

        // 管理员会话只影响 /admin 的可用性，不改变首页本地导航。
        async restoreSession(probe) {
            const epoch = this.privateEpoch;
            this.identityPending = true;
            try {
                const session = await (probe ? this.boundedSessionProbe(probe) : this.initialSession || this.loadSession());
                if (probe && this.administratorChecking !== probe) return;
                if (epoch !== this.privateEpoch) return false;
                this.initialSession = null;
                // 后台以 undefined 表示尚未核实，false 仅表示已确认匿名。
                if (typeof session?.authenticated !== 'boolean') return probe ? undefined : false;
                if (session.authenticated) {
                    this.authenticated = true;
                    this.sessionTrusted = !!session.trusted;
                } else if (this.authenticated) {
                    this.clearPrivateState();
                }
                return session.authenticated;
            } catch (e) {
                if (probe) return;
                console.error('Restore session failed:', e);
                this.setLocalStatus('无法确认管理员登录，本地导航仍可使用，网络恢复后重新确认', true);
                return false;
            } finally {
                this.identityPending = false;
                this.sessionProbe = null;
            }
        }

        async waitForSession() {
            if (!this.sessionProbe) return;
            try { await this.sessionProbe; } catch (error) { console.warn('会话探测失败:', error.message); }
        }

        /**
         * 设置当前会话是否被信任。
         * @param {boolean} trusted true=30 天免重复登录，false=降回 24 小时（不登出）
         * @returns {Promise<boolean|null>} 已确认的信任状态，未确认时返回 null
         */
        async setDeviceTrust(trusted) {
            if (this.trustWriting) return null;
            this.trustWriting = true;
            this.trustVersion = (this.trustVersion || 0) + 1;
            const epoch = this.privateEpoch;
            try {
                const res = await API.post('/api/trust-device', { trusted }, {signal: AbortSignal.timeout(20000)});
                if (epoch !== this.privateEpoch) return null;
                if (res.requiresLogin || res.trusted !== trusted) throw new Error('信任状态未确认');
                this.sessionTrusted = res.trusted;
                return res.trusted;
            } catch {
                if (epoch === this.privateEpoch) this.showToast('信任状态修改未确认，已显示上次确认的状态，请联网后核对。', 'error');
                return null;
            } finally {
                if (epoch === this.privateEpoch) {
                    this.trustWriting = false;
                    this.trustVersion++;
                }
            }
        }

        async trustDevice() {
            return this.setDeviceTrust(true);
        }

        // 信任此设备开关下方的说明文字。写清「关闭」的实际后果，
        // 避免用户以为关掉就等于退出登录。
        updateTrustDeviceHint() {
            const hint = $('#trustDeviceHint');
            if (!hint) return;
            hint.textContent = this.sessionTrusted
                ? '30 天内免重复登录；关闭后当前会话仍有效，但 24 小时后需重新登录。'
                : '当前设备未被信任，24 小时后需重新登录。';
        }

        // 站点导航由管理员统一维护。读取时带上 revision，保存即发布。
        siteDirty() {
            return this.configSnapshot !== null && !!this.siteConfig
                && JSON.stringify(this.siteConfig) !== this.configSnapshot;
        }

        /** 读取站点默认导航。它只服务 /admin 的一比一画布，不碰首页本地导航。 */
        async loadSiteEditor(adminProbe) {
            try { sessionStorage.removeItem('pabu-pending-site'); } catch {}
            const epoch = this.privateEpoch;
            const data = adminProbe
                ? await this.probeAdminNavigation(adminProbe)
                : await API.get('/api/admin/navigation');
            if (adminProbe && adminProbe !== this.administratorChecking) throw new Error('身份探测已失效');
            if (!this.authenticated || this.privateEpoch !== epoch) throw new Error('登录状态已变化');
            if (this.siteLoaded && data.revision <= this.navigationRevision) return;
            this.siteConfig = structuredClone(data.config);
            this.navigationRevision = data.revision;
            this.pendingNavigation = null;
            this.siteLoaded = true;
            this.configSnapshot = JSON.stringify(this.siteConfig);
            this.configDirty = false;
        }

        mountSiteEditor() {
            const grid = $('#siteGrid');
            if (!grid || !this.siteConfig) return;
            this.siteSurface = this.gridSurface({
                getConfig: () => this.siteConfig,
                isEditing: () => true,
                host: grid,
                changed: () => this.markConfigDirty()
            });
            this.bindGridEdit(this.siteSurface);
            this.bindBookmarkPress(grid);
            this.renderSiteEditor();
        }

        siteCanvasConfig() {
            if (!this.siteConfig || !this.configSnapshot) return this.siteConfig;
            const published = JSON.parse(this.configSnapshot);
            published.categories = this.siteConfig.categories;
            return published;
        }

        renderSiteHeader(header = $('#siteHeader'), config = this.siteCanvasConfig()) {
            if (!header || !config) return;
            const engine = config.searchEngines.find(e => e.id === config.searchEngine) || config.searchEngines[0];
            const name = header.querySelector('.engine-name');
            if (name) {
                name.textContent = engine?.name || '';
                return;
            }
            header.innerHTML = `<div class="search-wrapper"><div class="search" role="presentation">
                <span class="search-engine" aria-hidden="true"><span class="engine-name">${this.esc(engine ? engine.name : '')}</span><svg class="engine-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></span>
                <textarea class="search-input" rows="1" readonly tabindex="-1" aria-hidden="true" placeholder="搜索网页"></textarea>
                <span class="search-btn" aria-hidden="true">搜索</span>
            </div></div>`;
        }

        applySitePreviewTheme() {
            if (!this.siteConfig) return;
            const appearance = window.NavigationSchema.appearance(this.adminTab === 'settings' ? this.siteConfig : this.siteCanvasConfig(), this.classic);
            const root = document.documentElement;
            if (this.v3) return;
            root.dataset.themeStyle = appearance.style;
            if (appearance.mode === 'auto') root.removeAttribute('data-theme');
            else root.setAttribute('data-theme', appearance.mode);
            syncGlassControls();
        }

        renderSiteThemeSwitcher() {
            const host = $('#siteThemeSwitcher');
            if (!host || !this.siteConfig) return;
            this.renderThemeDropdown(host, {
                style: window.NavigationSchema.appearance(this.adminTab === 'settings' ? this.siteConfig : this.siteCanvasConfig()).style,
                optionAttr: 'data-site-theme',
                onSelect: id => {
                    this.siteConfig.themeStyle = id;
                    this.selectAdminTab('settings');
                    if (this.classic) $('.classic-more').open = true;
                    $('#adminTabSettings').focus();
                    this.applySitePreviewTheme();
                    this.renderSiteThemeSwitcher();
                    this.renderSiteControls();
                    this.markConfigDirty();
                }
            });
        }

        renderSiteEditor() {
            const grid = $('#siteGrid');
            if (!grid || !this.siteConfig || !this.siteSurface) return;
            this.applySitePreviewTheme();
            grid.classList.add('is-editing');
            this.renderSiteHeader();
            this.renderSiteThemeSwitcher();
            this.siteSurface.showIcons = this.siteCanvasConfig().showBookmarkIcons === true;
            this.renderGrid(this.siteSurface);
            this.updateConfigStatus();
        }

        async saveSiteNavigation(options = {}) {
            const epoch = this.privateEpoch;
            if (!this.authenticated || !this.siteLoaded) throw new Error('站点导航未加载，请刷新后重试');
            if (this.siteConflict) return { success: false, error: '请先核对冲突版本' };
            const candidate = this.siteCandidate();
            const content = JSON.stringify(candidate);
            if (!this.sectionDirty(this.adminTab)) return { success: false, error: '当前分区没有变更' };
            window.NavigationSchema.validate(candidate);
            if (this.navigationSaving) throw new Error('正在保存，请稍后重试');
            if (this.pendingNavigation && this.pendingNavigation.content !== content) {
                return { success: false, error: '上次发布结果待确认，请先重试原请求' };
            }
            const retry = !!this.pendingNavigation;
            if (!retry) {
                this.pendingNavigation = { panel: this.adminTab, content, body: { config: JSON.parse(content), revision: this.navigationRevision, operationId: crypto.randomUUID() } };
            }
            this.navigationSaving = true;
            this.updateConfigStatus('正在发布', 'pending');
            try {
                const res = await API.post('/api/admin/navigation', this.pendingNavigation.body, options);
                if (!this.authenticated || epoch !== this.privateEpoch) throw new Error('登录状态已变化');
                if (!res.success) {
                    if (res.error) { this.pendingNavigation = null; }
                    throw new Error(res.error || '保存结果尚未确认，请刷新后重试');
                }
                this.navigationRevision = res.revision;
                this.configSnapshot = content;
                this.configDirty = this.sectionDirty('site') || this.sectionDirty('settings');
                this.pendingNavigation = null;
                if (retry) {
                    // 幂等回执只代表原请求成功，之后可能已有新的发布。
                    const latest = await API.get('/api/admin/navigation', {signal: AbortSignal.timeout(20000)}).catch(() => null);
                    if (!this.authenticated || epoch !== this.privateEpoch) throw new Error('登录状态已变化');
                    if (latest && latest.revision > this.navigationRevision) {
                        window.NavigationSchema.validate(latest.config);
                        const panels = ['site', 'settings'].filter(panel => this.sectionDirty(panel));
                        if (panels.length) {
                            this.siteConflict = { remote: latest, decisions: {}, panels };
                            return { success: false, error: '原请求已发布，请核对后续版本' };
                        }
                        this.navigationRevision = latest.revision;
                        this.siteConfig = structuredClone(latest.config);
                        this.configSnapshot = JSON.stringify(latest.config);
                        if (this.siteSurface) { this.renderSiteEditor(); this.renderSiteControls(); }
                    }
                }
                this.updateConfigStatus('已发布', 'success');
                return res;
            } catch (error) {
                if (epoch !== this.privateEpoch) throw error;
                if (error.status === 409 || error.status === 400) {
                    this.pendingNavigation = null;
                    if (error.status === 409) await this.readSiteConflict();
                    return { success: false, error: error.message };
                }
                throw error;
            } finally {
                if (epoch === this.privateEpoch) this.navigationSaving = false;
            }
        }

        // 两个触发符分工：半角 > 进入文本分享，全角 》 交给文件选择。
        // 以前两者都进文本分享，输入法全角状态下想选文件会误开分享框。
        isTextShareTrigger(char) {
            return char === '>';
        }

        isFileShareTrigger(char) {
            return char === '》';
        }

        // 取件识别接受三种形状：文本 v2 的分组密钥/完整链接、文件一期的单词码，
        // 以及二期的 5 位实时配对码。单词码命中后由 /p/<code> 重定向到 /f/<code>；
        // 5 位码不跳转，直接在当前页打开接收对话框。
        parsePickup(text) {
            const raw = String(text ?? '').trim();
            if (!raw) return null;

            if (ShareCode.isRtcCode(raw)) return { kind: 'rtc', key: 'rtc:' + raw, code: raw };

            if (ShareCode.isShortCode(raw)) {
                const code = ShareCode.normalizeShortCode(raw);
                return { kind: 'short', key: 'short:' + code, code };
            }

            // 提示与回车只接管本站链接，执行取件时仍独立校验。
            if (/^https?:\/\//i.test(raw)) {
                try {
                    if (new URL(raw).origin !== location.origin) return null;
                } catch {
                    return null;
                }
            }

            const link = /^https?:\/\/[^\s/]+\/p\/([a-z2-7]{26})(?:[/?#]([^\s]*))?$/i.exec(raw);
            if (link) {
                const id = link[1].toLowerCase();
                const fragment = link[2] || '';
                const hasKey = ShareCode.isShortCode(fragment);
                return { kind: 'link', key: (hasKey ? 'text:' : 'id:') + id, href: raw, id };
            }

            const fileLink = /^https?:\/\/[^\s/]+\/(?:p|f)\/([a-z]{2,6}-\d{3})\/?(?:[?#].*)?$/i.exec(raw);
            if (fileLink) {
                const code = fileLink[1].toLowerCase();
                return { kind: 'word-link', key: 'word:' + code, code, href: raw };
            }

            const word = /^[a-z]{2,6}-\d{3}$/i.exec(raw);
            if (word) {
                const code = word[0].toLowerCase();
                return { kind: 'word', key: 'word:' + code, code };
            }

            return null;
        }

        // 「识别到码」和「这次输入确实要取件」是两个问题：Esc 取消后前者仍成立。
        // 按钮文案与回车分发都从这里取值，避免各判一次而漂移。
        resolvePickup(value) {
            const pickup = this.parsePickup(value);
            return { pickup, active: !!pickup && pickup.key !== this.pickupDismissedCode };
        }

        // 普通搜索态的主按钮文案：取件、选文件、搜索三选一。
        // 分享态（发送）与书签态（打开）仍由各自的 toggle* 负责——同一个节点
        // 被多处写会互相覆盖，modeBtn 历史上正是这样坏过一次。
        syncSearchSubmitLabel(pickupActive, fileActive = false) {
            const searchBtn = $('.search-btn');
            if (!searchBtn) return;
            searchBtn.textContent = fileActive ? '选文件' : pickupActive ? '取件' : '搜索';
            searchBtn.title = fileActive
                ? '回车选择要分享的文件'
                : pickupActive ? '回车取回共享内容（Esc 改为搜索）' : '搜索';
        }

        // 接收 input 元素；也兼容直接传入事件对象
        handleSearchInput(event) {
            const input = event.target ?? event, value = input.value;
            if (!value.trim()) this.pickupDismissedCode = null;
            const paste = value.length > 0 && this.isTextShareTrigger(value[0]);
            if (paste !== this.pasteMode) {
                if (!paste && !this.workspace) this.invalidatePasteRequest();
                this.pasteMode = paste;
                this.togglePasteMode(paste);
            }
            const file = value.length > 0 && this.isFileShareTrigger(value[0]);
            const pickup = !paste && this.resolvePickup(value).active;
            if (!paste) this.syncSearchSubmitLabel(pickup, file);
            if (input.dataset) input.dataset.searchMode = paste || file || pickup ? 'share' : 'search';
            if (event === input) input.dispatchEvent?.(new Event('pabu-search-change'));
        }

        hasPasteDraft() {
            return !!(this.workspace?.querySelector('textarea')?.value?.trim() ||
                (this.pasteMode && $('#searchInput')?.value.slice(1).trim()));
        }

        invalidatePasteRequest() {
            // 退出仅收回旧确认和发送结果的界面更新权，服务器可能已接受请求。
            this.pasteSession = {};
            this.pasteRequest = null;
        }

        exitPasteMode() {
            const input = $('#searchInput');
            input.value = '';
            this.handleSearchInput(input);
            input.focus();
        }

        // textarea 只写 min-height 时高度会锁死，需按内容撑开。
        // 用户手动拖拽过的框不再自动跟随，否则会把刚拖出来的大小冲掉。
        autoGrowPasteInput() {
            const input = $('#searchInput');
            if (!this.pasteMode || this.pasteUserResized) return;
            // 先归零再量，否则上一次的 inline height 会成为新的测量基准
            input.style.height = 'auto';
            // clamp 到 CSS 的 max-height，避免把一个永远不生效的大值留在
            // inline 样式里（max-height:none 时 computed 会返回 "none"）
            const declared = parseFloat(getComputedStyle(input).maxHeight);
            const max = Number.isFinite(declared) ? declared : Infinity;
            input.style.height = `${Math.min(input.scrollHeight, max)}px`;
        }

        togglePasteMode(enabled) {
            const form = $('#searchForm');
            const input = $('#searchInput');
            const searchBtn = $('.search-btn');
            const engineBtn = $('#engineBtn');

            form.classList.toggle('paste-mode', enabled);

            // 搜索引擎按钮的显隐交给 CSS（.search.paste-mode #engineBtn），
            // 不用内联 display，否则无法参与过渡且会盖过样式表
            const dropdown = $('#engineDropdown');
            dropdown.hidden = true;
            engineBtn.setAttribute('aria-expanded', 'false');

            const modeBtn = $('#modeBtn');
            modeBtn.hidden = !enabled;
            modeBtn.textContent = '退出';
            modeBtn.setAttribute('aria-label', '退出文本分享');

            if (enabled) {
                input.placeholder = '输入要分享的文本，回车发送，Shift+回车换行...';
                // aria-label 优先于 placeholder 播报，不同步的话读屏用户会
                // 听到「搜索网页或书签」却在里面写分享文本
                input.setAttribute('aria-label', '要分享的文本');
                // 重置上次拖拽留下的大小，否则会以旧高度进入
                input.style.height = '';
                this.pasteUserResized = false;
                searchBtn.textContent = '发送';
                searchBtn.title = '发送分享';
            } else {
                input.placeholder = '搜索网页';
                input.setAttribute('aria-label', '搜索网页');
                input.style.height = '';
                this.pasteUserResized = false;
                searchBtn.textContent = '搜索';
                searchBtn.title = '搜索';
            }
        }

        async clearShareReceipt(close) {
            const root = this.workspace;
            if (!root || this.clearingReceipt) return;
            const output = $('[data-output]', root);
            const view = output.firstChild;
            const readState = () => view?.contentWindow ? view.contentWindow.receiptState : window.receiptState;
            let state = readState();
            const held = state?.retained;
            const draft = close && $('textarea', root).value.trim();
            const leavingReceipt = view && (held || state?.busy || !state);
            if (draft || leavingReceipt) {
                this.clearingReceipt = true;
                try {
                    const focused = document.activeElement;
                    const target = focused === view && view?.contentWindow
                        ? view.contentWindow.document.activeElement : focused;
                    const warnings = [];
                    if (held) warnings.push('清除当前副本后，同码不可再领。请先复制或保存。');
                    else if (leavingReceipt) warnings.push('取件尚在进行，放弃后同码可能不可再领。');
                    if (draft) warnings.push('未发送的文本也会清除。');
                    if (!await this.confirmAction(warnings.join(''), close ? '关闭收发窗口？' : '清除本次取件？', true, '确认清除')) {
                        if (this.workspace !== root || view !== output.firstChild) return;
                        if (target?.isConnected && target !== document.body && target !== view?.contentDocument?.body &&
                            !target.disabled && !target.closest?.('[inert]') && target.getClientRects().length) {
                            target.focus({ preventScroll: true });
                            return;
                        }
                        // 确认期间子页可能已经从处理中切换到结果页，保留当前页签。
                        const active = root.querySelector('[data-tab][aria-pressed="true"]');
                        active?.focus({ preventScroll: true });
                        return;
                    }
                } finally { this.clearingReceipt = false; }
                if (this.workspace !== root || view !== output.firstChild) return;
                const latest = readState();
                if (latest?.retained && (!held || latest !== state)) {
                    return this.openShareWorkspace('receive');
                }
                state = latest;
            }
            if (view) {
                state?.discard?.();
                output.replaceChildren();
                if (this.shareOnly) history.replaceState(null, '', this.v3 ? '/share' : '/classic/share');
            }
            $('form', root).reset();
            if (this.v3) {
                $('[data-pickup-status]', root).hidden = true;
                $('[data-pickup-error]', root).hidden = true;
                $('form input', root).removeAttribute('aria-invalid');
            }
            if (!close) return this.openShareWorkspace('receive');
            this.invalidatePasteRequest();
            if (this.shareOnly) {
                $('textarea', root).value = '';
                return location.assign(this.v3 ? '/' : '/classic/');
            }
            root.remove();
            this.pickupAttempt = null;
            this.workspace = null;
            $('#app').inert = false;
            const trigger = typeof this.shareFocus === 'function' ? this.shareFocus() : this.shareFocus;
            this.shareFocus = null;
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        }

        get resolvingPickup() {
            return !!this.pickupAttempt && this.pickupAttempt.root === this.workspace;
        }

        async openShareWorkspace(tab, pickup, receipt) {
            if (!this.workspace) {
                const root = html(`<div class="share-shell" role="dialog" aria-label="分享与取件">
                    <section class="share-desk">
                        <header><strong>分享与取件</strong><button data-close>关闭</button></header>
                        <nav aria-label="收发方式"><button data-tab="text">文本</button><button data-tab="file">文件</button><button data-tab="receive">取件</button></nav>
                        <div data-panel="text"><p>文本在本机加密后上传。</p><textarea aria-label="分享内容" placeholder="输入要分享的文本" rows="5" aria-describedby="shareCapacity"></textarea><small id="shareCapacity" role="status" hidden></small><button data-send>设置保护并分享</button></div>
                        <div data-panel="file"><p>文件默认点对点直传，双方需保持在线。</p><input hidden type="file" multiple><button data-file>选择文件（可多选）</button></div>
                        <div data-panel="receive"><form><input aria-label="取件码或本站链接" placeholder="输入取件码或粘贴本站链接" autocomplete="off" required><button>取件</button></form><p data-pickup-error role="alert" hidden></p>
                            <p data-pickup-status role="status" hidden></p><div data-output></div><button data-next hidden>继续取件</button></div>
                        <div data-results></div>
                    </section>
                </div>`);
                const find = selector => $(selector, root);
                if (this.v3) {
                    root.classList.add('v3-share');
                    const icons = {
                        text:'M5 5h14M5 12h14M5 19h9',
                        file:'M4 6a2 2 0 0 1 2-2h4l3 3h5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
                        receive:'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'
                    };
                    for (const btn of $$('[data-tab]', root)) {
                        btn.insertAdjacentHTML('afterbegin', `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[btn.dataset.tab]}"/></svg>`);
                    }
                    find('nav').onkeydown = event => {
                        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
                        const tabs = Array.from($$('[data-tab]', root));
                        const i = tabs.indexOf(event.target);
                        if (i < 0) return;
                        event.preventDefault();
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length-1 :
                            (i + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                        tabs[next].click();
                        tabs[next].focus({preventScroll:true});
                    };
                    const fileButton = find('[data-file]');
                    fileButton.insertAdjacentHTML('afterbegin','<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>');
                    const receive = find('form input');
                    receive.autocapitalize = 'off';
                    find('form').noValidate = true;
                    receive.insertAdjacentHTML('beforebegin', '<label for="pickupCode">取件码或本站链接</label>');
                    receive.id = 'pickupCode';
                    receive.spellcheck = false;
                    receive.setAttribute('aria-describedby','pickupError');
                    find('[data-pickup-error]').id = 'pickupError';
                    const text = find('[data-panel="text"]');
                    text.innerHTML = `<label>分享内容<textarea aria-label="分享内容" aria-describedby="shareTextError shareCapacity" placeholder="输入要分享的文本" rows="4"></textarea></label>
                        <small id="shareCapacity" role="status" hidden></small>
                        <small id="shareTextError" role="alert" hidden>请输入要分享的文本</small>
                        <div class="protection"><label>有效期<select data-ttl>
                            <option value="5">5 分钟</option><option value="15" selected>15 分钟</option>
                            <option value="60">1 小时</option><option value="1440">1 天</option></select></label>
                            <label>PIN 保护<input type="checkbox" role="switch" data-protect></label></div>
                        <label data-pin-row hidden>4 位数字 PIN 码<input type="password" inputmode="numeric" maxlength="4" autocomplete="off" aria-describedby="pinNotice" data-pin></label>
                        <small id="pinNotice" hidden>服务端会临时保存 PIN 用于验证，请另行告知接收方。</small>
                        <small role="alert" data-pin-error hidden>PIN 码必须是 4 位数字</small>
                        <button data-send>创建分享</button>
                        <small>文本在本机加密后上传。</small>`;
                    find('[data-protect]').onchange = event => {
                        const enabled = event.target.checked;
                        find('[data-pin-row]').hidden = !enabled;
                        find('#pinNotice').hidden = !enabled;
                        find('[data-pin-error]').hidden = true;
                        if (enabled) find('[data-pin]').focus();
                        else find('[data-pin]').value = '';
                    };
                    find('textarea').oninput = () => {
                        find('#shareTextError').hidden = true;
                        find('textarea').removeAttribute('aria-invalid');
                    };
                    find('[data-pin]').oninput = () => { find('[data-pin-error]').hidden = true; };
                    if (this.shareOnly) {
                        const bar = document.createElement('header');
                        bar.innerHTML = '<b>Pabu　/　收发</b>';
                        bar.append(find('[data-close]'));
                        root.prepend(bar);
                    }
                }
                this.workspace = root;
                this.shareFocus = document.activeElement?.shadowRoot?.activeElement || document.activeElement;
                document.body.append(root);
                if (this.shareOnly) {
                    root.classList.add('standalone');
                    find('[data-close]').textContent = '返回首页';
                } else $('#app').inert = true;
                for (const btn of $$('[data-tab]', root)) btn.onclick = () => this.openShareWorkspace(btn.dataset.tab);
                const editor = find('textarea');
                const counter = find('#shareCapacity');
                const send = find('[data-send]');
                const normalLabel = send.textContent;
                root.updateCapacity = () => {
                    const bytes = editor.value ? textBytes(editor.value.trim()) : 0;
                    const over = bytes > TEXT_LIMIT;
                    counter.hidden = TEXT_LIMIT - bytes >= TEXT_LIMIT * 0.1;
                    counter.textContent = counter.hidden ? '' : over
                        ? '超过 256 KiB，可改发 TXT 文件。文件不会沿用文本 PIN 和有效期。'
                        : '剩余 ' + (TEXT_LIMIT - bytes).toLocaleString() + ' 字节 / 256 KiB';
                    send.textContent = over ? '转为 TXT 文件发送' : normalLabel;
                    if (this.v3) {
                        for (const selector of ['[data-ttl]', '[data-protect]', '[data-pin]']) {
                            find(selector).disabled = over;
                        }
                        if (over) find('[data-pin-error]').hidden = true;
                    }
                };
                const validateText = editor.oninput;
                editor.oninput = () => { validateText?.(); root.updateCapacity(); };
                find('[data-send]').onclick = async event => {
                    const value = find('textarea').value.trim();
                    if (!value) {
                        if (this.v3) {
                            find('#shareTextError').hidden = false;
                            find('textarea').setAttribute('aria-invalid','true');
                        }
                        return find('textarea').focus();
                    }
                    const button = event.currentTarget;
                    const session = this.pasteSession;
                    const keyboard = event.detail === 0 && document.activeElement === button;
                    const watch = keyboard ? new AbortController() : null;
                    if (watch) {
                        // 经典保护框先接管焦点。请求发出后，用户移开再失焦也不应被拉回。
                        const cancel = () => watch.abort();
                        const options = { capture: true, signal: watch.signal };
                        document.addEventListener('focusin', () => {
                            if (this.pasteRequest) cancel();
                        }, options);
                        document.addEventListener('pointerdown', cancel, options);
                        window.addEventListener('blur', cancel, { signal: watch.signal });
                    }
                    button.disabled = true;
                    button.setAttribute('aria-busy', 'true');
                    let failed = false;
                    try {
                        if (textBytes(value) > TEXT_LIMIT) return await this.shareTextFile(editor.value);
                        const result = this.v3 ? await this.sendProtectedText(root, value) : await this.showPasteOptions(value);
                        failed = result === false;
                    } finally {
                        button.disabled = false;
                        button.setAttribute('aria-busy', 'false');
                        const retry = failed && watch && !watch.signal.aborted;
                        watch?.abort();
                        if (retry && this.workspace === root && this.pasteSession === session &&
                            document.activeElement === document.body && document.hasFocus() && button.getClientRects().length) {
                            button.focus({ preventScroll: true });
                        }
                    }
                };
                const file = find('input[type=file]');
                find('[data-file]').onclick = () => file.click();
                file.onchange = () => {
                    const selected = Array.from(file.files);
                    file.value = '';
                    if (selected.length) this.shareFiles(selected);
                };
                find('form').onsubmit = event => {
                    event.preventDefault();
                    if (this.resolvingPickup) return;
                    const parsed = this.parsePickup(find('form input').value);
                    const error = find('[data-pickup-error]');
                    error.hidden = !!parsed;
                    if (!parsed) {
                        error.textContent = '请输入有效取件码或完整本站链接';
                        find('form input').setAttribute('aria-invalid','true');
                        find('form input').focus();
                        return;
                    }
                    this.openShareWorkspace('receive', parsed);
                };
                find('form input').oninput = event => {
                    event.target.removeAttribute('aria-invalid');
                    find('[data-pickup-error]').hidden = true;
                };
                if (receipt) find('[data-output]').append(receipt);
                find('[data-close]').onclick = () => this.clearShareReceipt(true);
                find('[data-next]').onclick = () => this.clearShareReceipt(false);
                root.onkeydown = event => {
                    if (event.key === 'Escape' && !nestedEscape(event)) {
                        event.preventDefault();
                        event.stopPropagation();
                        this.clearShareReceipt(true);
                    }
                };
            }
            const root = this.workspace;
            for (const btn of $$('[data-tab]', root)) btn.setAttribute('aria-pressed', String(btn.dataset.tab === tab));
            for (const panel of $$('[data-panel]', root)) panel.hidden = panel.dataset.panel !== tab;
            const output = $('[data-output]', root);
            const form = $('form', root);
            const pickupError = $('[data-pickup-error]', root);
            if (this.v3) {
                // 只隐藏发送结果，保留原节点绑定的撤销凭据。
                $('[data-results]', root).hidden = tab === 'receive';
            }
            if (pickupError && (pickup || !this.v3)) pickupError.hidden = true;
            form.hidden = !!output.firstChild;
            $('[data-next]', root).hidden = !form.hidden;
            const editor = $('textarea', root);
            if (!this.shareOnly && !editor.value && this.pasteMode) {
                const input = $('#searchInput');
                editor.value = input.value.replace(/^> ?/, '');
                this.invalidatePasteRequest();
                input.value = '';
                this.handleSearchInput(input);
            }
            root.updateCapacity?.();
            if (tab === 'text') editor.focus();
            else if (tab === 'file') $('[data-file]', root).focus();
            else if (!form.hidden) $('input', form).focus();
            else $('[data-tab="receive"]', root).focus();
            if (!pickup || form.hidden || this.resolvingPickup) return;
            if (pickup.kind === 'rtc') return this.openPickup(pickup);
            const attempt = this.pickupAttempt = { root };
            const status = this.v3 && $('[data-pickup-status]', root);
            if (status) {
                status.textContent = '正在打开取件页…';
                status.hidden = false;
                form.inert = true;
            }
            const current = () => this.workspace === root && this.pickupAttempt === attempt;
            try {
                if (pickup.href && new URL(pickup.href).origin !== location.origin) {
                    if (status) status.hidden = true;
                    return this.showToast('仅支持本站分享链接', 'error');
                }
                let path;
                if (pickup.kind === 'short') path = '/p/' + await ShareCode.deriveId(pickup.code) + '#' + pickup.code;
                else if (pickup.kind === 'link') path = '/p/' + pickup.id + new URL(pickup.href).hash;
                else path = '/f/' + pickup.code;
                if (!current()) return;
                const frame = html('<iframe data-receipt title="领取内容" referrerpolicy="no-referrer"></iframe>');
                if (status) {
                    frame.hidden = true;
                    frame.onload = () => {
                        if (this.workspace !== root || output.firstChild !== frame) return;
                        // 旧版子页也可能已领取，不能用新版样式类决定是否显示副本。
                        if (!frame.contentDocument?.querySelector('.container')) {
                            status.textContent = '取件页未能加载。请检查网络后继续取件。';
                            return;
                        }
                        status.hidden = true;
                        frame.hidden = false;
                        if (frame.getClientRects().length && document.activeElement === document.body) {
                            const target = frame.contentDocument.querySelector('#pinInput, #content');
                            if (target?.getClientRects().length) target.focus({ preventScroll:true });
                        }
                    };
                }
                frame.src = path;
                output.append(frame);
                form.hidden = true;
                $('[data-next]', root).hidden = false;
            } catch {
                if (current() && status) {
                    status.hidden = true;
                    pickupError.textContent = '取件链接无效或当前环境无法解密';
                    pickupError.hidden = false;
                } else if (current()) this.showToast('取件链接无效或当前环境无法解密', 'error');
            } finally {
                if (current()) {
                    form.inert = false;
                    this.pickupAttempt = null;
                }
            }
        }

        async handleSearch() {
            const value = $('#searchInput').value;
            if (value.length && this.isFileShareTrigger(value[0])) {
                $('#transferFileInput').click();
                return;
            }
            if (value.length && this.isTextShareTrigger(value[0])) {
                const text = value.slice(1).trim();
                if (text) await this.showPasteOptions(text);
                else this.openShareWorkspace('text');
                return;
            }
            const pickup = this.resolvePickup(value);
            if (pickup.active) return pickup.pickup.kind === 'rtc'
                ? this.openPickup(pickup.pickup)
                : this.openShareWorkspace('receive', pickup.pickup);
            this.search();
        }

        async ensureRtcTransfer() {
            if (!window.RtcTransfer) {
                await this.loadScript('rtc-transfer.js');
            }
            return window.RtcTransfer;
        }

        openRelayPickup(code) {
            const pickup = this.parsePickup(code);
            if (pickup?.kind !== 'word') return this.showToast('中转取件码无效', 'error');
            if (this.workspace && ($('[data-output]', this.workspace).firstChild || this.resolvingPickup)) {
                this.showToast('已保留当前取件，请记下中转码 ' + pickup.code + '，稍后继续取件。', 'success', 15000);
                return;
            }
            return this.openShareWorkspace('receive', pickup);
        }

        async openPickup(pickup) {
            const dropdown = $('#engineDropdown');
            if (dropdown) dropdown.hidden = true;
            if (pickup.kind === 'rtc') {
                const rtc = await this.ensureRtcTransfer().catch(() => null);
                if (!rtc || !rtc.isSupported()) {
                    this.showToast('当前浏览器不支持实时传输，请通过 HTTPS 访问', 'error');
                    return;
                }
                await rtc.receive(pickup.code);
                return;
            }
            if (pickup.kind === 'link' || pickup.kind === 'word-link') {
                try {
                    const url = new URL(pickup.href);
                    if (url.origin !== location.origin) {
                        this.showToast('仅支持本站分享链接', 'error');
                        return;
                    }
                    // 文本链接统一成小写 ID，避免大小写差异把服务端路由判成无效。
                    if (pickup.kind === 'link') url.pathname = '/p/' + pickup.id;
                    location.assign(url.href);
                } catch {
                    this.showToast('分享链接无效', 'error');
                }
                return;
            }
            if (pickup.kind === 'word') {
                location.assign('/p/' + encodeURIComponent(pickup.code));
                return;
            }
            if (pickup.kind === 'short') {
                // 6 位短码即密钥，ID 由它的散列在本地算出，服务端不参与。
                location.assign(`/p/${await ShareCode.deriveId(pickup.code)}#${pickup.code}`);
            }
        }

        async sendProtectedText(root, content) {
            if (root !== this.workspace) return;
            const field = $('[data-pin]', root);
            const pin = $('[data-protect]', root).checked ? field.value : null;
            const ttlMinutes = Number($('[data-ttl]', root).value);
            if (![5, 15, 60, 1440].includes(ttlMinutes)) return;
            const invalid = pin !== null && !/^\d{4}$/.test(pin);
            $('[data-pin-error]', root).hidden = !invalid;
            if (invalid) return field.focus();
            field.value = '';
            return this.createPaste(content, pin, { ttlMinutes });
        }

        shareTextFile(content) {
            return this.shareFile(new File([content], 'Pabu.txt', { type: 'text/plain' }));
        }

        async showPasteOptions(content) {
            if (textBytes(content) > TEXT_LIMIT) {
                const confirmed = await this.showUiDialog({
                    title: '文本超过 256 KiB', message: '可转为 TXT 文件发送，不沿用文本 PIN 和有效期。',
                    confirmText: '转为 TXT 文件发送'
                });
                if (confirmed) return this.shareTextFile(content);
                return false;
            }
            const owner = this.workspace;
            const session = this.pasteSession;
            const PASTE_TTL_LABELS = { 5: '5 分钟', 15: '15 分钟', 60: '1 小时', 1440: '1 天' };

            const result = await this.showUiDialog({
                title: '分享保护',
                message: '文本在本机加密后上传，请妥善保管取件码和链接。',
                options: [
                    { kind: 'checkbox', name: 'pin', value: 'on', label: '设置 PIN 码保护', hint: '接收方需输入 PIN 才能查看内容', reveal: true }
                ],
                // 四档有效期排成 2×2：单行「15 分钟」不折行，触摸目标也够大
                groups: [
                    {
                        label: '有效期',
                        options: Object.entries(PASTE_TTL_LABELS).map(([minutes, label], index) => ({
                            kind: 'radio',
                            name: 'ttl',
                            value: minutes,
                            label,
                            checked: index === 0
                        }))
                    }
                ],
                confirmText: '分享',
                closeOnBackdrop: false,
                reveal: { label: '4 位数字 PIN 码', maxlength: 4 },
                validate: (values, choices) => choices.pin && !/^\d{4}$/.test(values[0] || '') ? 'PIN 码必须是 4 位数字' : ''
            });

            // 取消或遮罩关闭：返回 null，不创建分享
            if (!result || owner !== this.workspace || session !== this.pasteSession) return;

            const usePin = !!result.choices.pin;
            const pin = usePin ? result.values[0] : null;
            const ttlMinutes = PASTE_TTL_LABELS[result.choices.ttl] ? Number(result.choices.ttl) : 5;

            // 默认档位不传额外参数，保持既有 createPaste 两参数契约
            if (!pin && ttlMinutes === 5) {
                return this.createPaste(content, null);
            } else {
                return this.createPaste(content, pin, { ttlMinutes });
            }
        }

        async createPaste(content, pin = null, options = {}) {
            const root = this.workspace;
            const request = this.pasteRequest = {};
            const current = () => this.workspace === root && this.pasteRequest === request;
            const editor = root && $('textarea', root);
            const search = !this.shareOnly && this.pasteMode && $('#searchInput');
            const input = editor || search;
            const original = input?.value;
            let edited = false;
            const onInput = () => { edited = true; };
            input?.addEventListener?.('input', onInput);
            try {
                let data = null;
                let code = '';
                let id = '';

                for (let attempt = 0; attempt < 3; attempt++) {
                    code = ShareCode.generateShortCode();
                    id = await ShareCode.deriveId(code);
                    const proof = await ShareCode.deriveProof(code);
                    const encryptedContent = await Crypto.encryptWithShortCode(content, code, pin || '');

                    if (!current()) return;
                    const body = { code: id, content: encryptedContent, proof, revocable: true };
                    if (pin) body.pin = pin;
                    if (options.ttlMinutes) body.ttl = options.ttlMinutes;

                    const res = await fetch('/api/p', {
                        redirect: 'error',
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body)
                    });
                    data = await res.json();
                    if (!current()) return;
                    if (data.success || data.error !== '分享码已被使用') break;
                }

                if (data && data.success) {
                    const unchanged = !edited && input?.value === original;
                    if (unchanged && editor?.value.trim() === content) {
                        editor.value = '';
                        root.updateCapacity?.();
                    }
                    if (unchanged && !editor && search && this.pasteMode) {
                        $('#searchInput').value = '';
                        this.pasteMode = false;
                        this.togglePasteMode(false);
                        this.handleSearchInput(search);
                    }
                    this.showPasteResult(ShareCode.formatShortCode(code), !!pin, data.expiresAt, {
                        kind: 'text',
                        link: `${location.origin}/p/${id}#${code}`
                    }, data.code === id ? data.revokeToken : null);
                } else {
                    this.showToast((data && data.error) || '创建分享失败', 'error');
                    return false;
                }
            } catch (e) {
                if (!current()) return;
                this.showToast('创建分享失败: ' + e.message, 'error');
                return false;
            } finally {
                input?.removeEventListener?.('input', onInput);
                if (current()) this.pasteRequest = null;
            }
        }

        shareResultUrl(code, meta) {
            return meta.link || `${location.origin}/${meta.kind === 'file' ? 'f' : 'p'}/${code}`;
        }

        showPasteResult(code, hasPin = false, expiresAt = null, meta = {}, revokeToken) {
            this.pasteRequest = null;
            this.hidePasteResult();

            const url = this.shareResultUrl(code, meta);
            const pinInfo = hasPin ? '<div class="paste-pin-info">已设置 PIN 保护，请通过另一渠道告知</div>' : '';
            const fileInfo = meta.kind === 'file'
                ? `<div class="paste-file-info">${this.esc(meta.name || '文件')} · ${this.esc(this.formatBytes(meta.size || 0))}</div>`
                : '';
            const longCode = code.length > 18 ? ' is-long' : '';
            const result = html(`
                <div class="paste-result" id="pasteResult">
                    <button class="paste-close" type="button" aria-label="关闭分享结果">×</button>
                    <div class="paste-label">取件码</div>
                    <div class="paste-code${longCode}" role="button" tabindex="0" title="点击复制取件码">${this.esc(code)}</div>
                    ${fileInfo}
                    ${pinInfo}
                    <div class="paste-qr"><img alt="分享链接二维码"></div>
                    <button class="paste-link" type="button" data-url="${this.esc(url)}">复制链接</button>
                    <div class="paste-url">${this.esc(url)}</div>
                    <div class="paste-expiry">${this.esc(this.pasteExpiryText(expiresAt))}</div>
                    <div class="paste-secret-note">取件码和链接等同于访问凭据，请只发给接收者。</div>
                </div>
            `);

            result.querySelector('.paste-close').onclick = () => this.hidePasteResult();

            const codeEl = result.querySelector('.paste-code');
            const copyCode = async () => {
                const text = ShareCode.isShortCode(code) ? ShareCode.normalizeShortCode(code) : code;
                try {
                    await navigator.clipboard.writeText(text);
                    this.showToast('取件码已复制', 'success');
                } catch { this.showToast('请手动复制取件码', 'error'); }
            };
            codeEl.onclick = copyCode;
            codeEl.onkeydown = (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    copyCode();
                }
            };

            // 二维码：使用本地图库生成 data URL，失败时静默隐藏，不影响复制链接。
            // qrcode.js 经 loadScript 按需加载，加载完成后再生成，
            // 不阻塞分享结果的展示。
            const qrImg = result.querySelector('.paste-qr img');
            this.loadScript('lib/qrcode.js')
                .then(() => {
                    try {
                        const qr = qrcode(0, 'M');
                        qr.addData(url);
                        qr.make();
                        qrImg.src = qr.createDataURL(6, 2);
                    } catch {
                        qrImg.closest('.paste-qr')?.remove();
                    }
                })
                .catch(() => {
                    qrImg.closest('.paste-qr')?.remove();
                });

            result.querySelector('.paste-link').onclick = async (e) => {
                const link = e.target;
                const copyUrl = link.dataset.url;
                try {
                    await navigator.clipboard.writeText(copyUrl);
                    link.textContent = '已复制';
                    setTimeout(() => { link.textContent = '复制链接'; }, 2000);
                } catch {
                    await this.promptValue('复制链接', '分享链接', { value: copyUrl, readonly: true, confirmText: '关闭' });
                }
            };

            const receive = document.createElement('button');
            receive.className = 'paste-receive';
            receive.textContent = '打开取件入口';
            receive.type = 'button';
            receive.onclick = async () => {
                await this.openShareWorkspace('receive');
                const form = this.workspace && $('form', this.workspace);
                if (!form) return;
                if (form.hidden || this.resolvingPickup) {
                    if (this.v3) this.showToast('已保留当前取件。请先完成本次取件。');
                    return;
                }
                const input = $('input', form);
                if (!input.value.trim()) {
                    input.value = code;
                    if (this.v3) input.oninput?.();
                } else if (this.v3 && input.value.trim() !== code) {
                    this.showToast('已保留原输入。清空后可再次从分享结果填入取件码。');
                }
                input.focus();
            };
            const actions = document.createElement('div');
            actions.className = 'paste-actions';
            actions.append(receive);
            result.append(actions);
            if (typeof revokeToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(revokeToken)) {
                const path = meta.kind === 'file' ? '/api/file/' + encodeURIComponent(code)
                    : '/api' + new URL(url).pathname;
                this.bindShareRevocation(result, path, revokeToken);
            }
            if (this.workspace) {
                $('[data-results]', this.workspace).append(result);
                // Do not move focus if the sender switched tabs during the upload.
                const tab = meta.kind === 'file' ? 'file' : 'text';
                if (this.v3 && this.workspace.querySelector('[data-tab="' + tab + '"][aria-pressed=true]')) {
                    codeEl.focus({ preventScroll: true });
                    result.scrollIntoView({ block: 'start', behavior: 'instant' });
                }
            } else $('#searchForm').after(result);
        }

        pasteExpiryText(expiresAt) {
            if (!expiresAt) return '5分钟后过期';
            const remaining = expiresAt - Date.now();
            if (remaining <= 0) return '已过期';
            if (remaining < 60000) return '不足 1 分钟后过期';
            const minutes = Math.round(remaining / 60000);
            if (minutes < 60) return `${minutes}分钟后过期`;
            if (minutes < 1440) return `${Math.round(minutes / 60)}小时后过期`;
            return `${Math.round(minutes / 1440)}天后过期`;
        }

        bindShareRevocation(result, path, token) {
            const revoke = document.createElement('button');
            revoke.type = 'button';
            revoke.className = 'paste-revoke';
            revoke.textContent = '撤销分享';
            const status = document.createElement('div');
            status.className = 'paste-revoke-status';
            status.setAttribute('role', 'status');
            status.textContent = '仅本页可撤销。关闭结果或刷新后将失去撤销权限。';
            result.querySelector('.paste-actions').append(revoke);
            result.append(status);
            const forget = () => {
                token = null;
                revoke.remove();
                window.removeEventListener('pagehide', forget);
                if (this.forgetShare === forget) this.forgetShare = null;
                status.textContent = '本页撤销权限已失效。';
            };
            this.forgetShare = forget;
            window.addEventListener('pagehide', forget, { once: true });
            const finish = message => {
                forget();
                status.textContent = message;
                result.replaceChildren(result.querySelector('.paste-close'), status);
            };
            revoke.onclick = async () => {
                if (!token || revoke.disabled || !result.isConnected) return;
                revoke.disabled = true;
                try {
                    const confirmed = await this.confirmAction('撤销后取件码和链接将失效。已经开始领取的内容无法追回。',
                        '撤销这次分享？', true, '确认撤销');
                    if (!confirmed || !token || !result.isConnected) return;
                    status.textContent = '正在撤销，请保持页面打开…';
                    const res = await fetch(path, {
                        method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(8000),
                        headers: { 'X-Pabu-Request': '1', 'X-Pabu-Revoke': token, 'X-Pabu-Result': '1' }
                    });
                    const data = await res.json();
                    if (!token || !result.isConnected) return;
                    if (res.ok && data.success === true && data.revoked === true) return finish('分享已撤销，取件码和链接已失效。');
                    if (res.status === 404) return finish('分享已失效，可能已领取、已撤销或已过期。已领取内容无法追回。');
                    if (res.status === 409) return finish('领取已开始，无法撤销或追回。');
                    if (res.status === 403) status.textContent = '撤销未获授权，请核对后重试。';
                    else if (res.status === 429) status.textContent = '操作过于频繁，请稍后重试。';
                    else status.textContent = '撤销结果未确认，分享可能仍有效，请重试。';
                } catch {
                    if (token) status.textContent = '撤销结果未确认，分享可能仍有效，请重试。';
                } finally {
                    revoke.disabled = false;
                }
            };
        }

        hidePasteResult() {
            this.forgetShare?.();
            const existing = $('#pasteResult');
            if (existing) existing.remove();
        }

        formatBytes(bytes) {
            if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
            const units = ['B', 'KB', 'MB', 'GB', 'TB'];
            const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
            const value = bytes / Math.pow(1024, index);
            return (index === 0 ? String(bytes) : value.toFixed(value >= 10 ? 0 : 1)) + ' ' + units[index];
        }

        // 默认走二期实时直连：5 位码配对，文件不落在服务器上。
        // 浏览器不支持 WebRTC、或直连失败时，回退到一期的服务器中转。
        shareFiles(files) {
            if (files.length === 1) return this.shareFile(files[0]);
            if (!files.length) return;
            if (files.some(file => !file.size)) return this.showToast('所选文件包含空文件，请移除后重选', 'error');
            return this.shareFile(files[0], { files, index: 0 });
        }

        async shareFile(file, queue) {
            if (!file) return;
            if (!file.size) {
                this.showToast('不能分享空文件', 'error');
                return;
            }
            const rtc = await this.ensureRtcTransfer().catch(() => null);
            if (rtc && rtc.isSupported()) {
                try {
                    const started = await rtc.share(file, {
                        queue,
                        onFallback: (pendingFile, notifyRelay) => this.shareFileRelay(pendingFile, notifyRelay)
                    });
                    if (started && started.ok) return;
                    if (started?.reason === 'config' && rtc.directOnly) {
                        this.showToast(started.error?.message || '实时传输配置读取失败，请稍后重试', 'error');
                        return;
                    }
                    if (started && started.reason === 'busy') {
                        this.showToast('已有实时传输正在进行', 'error');
                        return;
                    }
                    if (started && (started.reason === 'too_large' || started.reason === 'error')) return;
                } catch (error) {
                    this.showToast('实时传输启动失败：' + error.message, 'error');
                    return;
                }
            }
            if (queue) return this.showToast('批量发送需要实时传输，请单独选择文件进行中转', 'error');
            await this.shareFileRelay(file);
        }

        async shareFileRelay(file, notifyRelay = null) {
            // 从实时直连回退过来时，任何没走到上传的出口都要告诉对端已取消，
            // 否则接收方会一直停在「等待取件码」。
            const abortRelay = notice => {
                if (typeof notifyRelay === 'function') {
                    try { if (notice) notifyRelay(null, notice); else notifyRelay(null); } catch {}
                }
            };
            if (!file) return abortRelay();
            if (!file.size) {
                this.showToast('不能分享空文件', 'error');
                return abortRelay();
            }

            let limits;
            try {
                limits = await API.get('/api/file/limits');
            } catch (error) {
                this.showToast('读取文件分享配置失败：' + error.message, 'error');
                return abortRelay();
            }
            if (notifyRelay?.current?.() === false) return;
            if (file.size > limits.maxFileBytes) {
                const notice = `文件过大，单文件上限 ${this.formatBytes(limits.maxFileBytes)}`;
                this.showToast(notice, 'error');
                return abortRelay(notice + '。');
            }

            const TTL_LABELS = { 5: '5 分钟', 15: '15 分钟', 60: '1 小时', 1440: '1 天' };
            // 直连失败回退中转时，上传可能要几分钟，默认 5 分钟太紧；
            // 文件失效时间从上传开始算，接收方还没下载就可能过期。
            const defaultTtl = typeof notifyRelay === 'function' ? 15 : 5;
            const result = await this.showUiDialog({
                title: '分享文件',
                message: `${file.name} · ${this.formatBytes(file.size)}。服务器中转会在客户端加密后上传，单文件上限 ${this.formatBytes(limits.maxFileBytes)}，有效期内仅可领取一次。请确认后上传。`,
                options: [
                    { kind: 'checkbox', name: 'pin', value: 'on', label: '设置 PIN 码保护', hint: '接收方需输入 PIN 才能下载', reveal: true }
                ],
                groups: [
                    {
                        label: '有效期',
                        options: Object.entries(TTL_LABELS).map(([minutes, label]) => ({
                            kind: 'radio',
                            name: 'ttl',
                            value: minutes,
                            label,
                            checked: Number(minutes) === defaultTtl
                        }))
                    }
                ],
                confirmText: '上传',
                closeOnBackdrop: false,
                reveal: { label: '4 位数字 PIN 码', maxlength: 4 },
                validate: (values, choices) => choices.pin && !/^\d{4}$/.test(values[0] || '') ? 'PIN 码必须是 4 位数字' : ''
            });
            if (notifyRelay?.current?.() === false) return;
            if (!result) return abortRelay();

            const pin = result.choices.pin ? result.values[0] : null;
            const ttlMinutes = TTL_LABELS[result.choices.ttl] ? Number(result.choices.ttl) : 5;
            await this.uploadFile(file, { pin, ttlMinutes, limits, notifyRelay });
        }

        showTransferProgress(fileName, onCancel) {
            const overlay = html(`
                <div class="transfer-progress-overlay">
                    <div class="transfer-progress" role="dialog" aria-modal="true" aria-labelledby="transferProgressTitle">
                        <p class="transfer-progress-title" id="transferProgressTitle">${this.esc(fileName)}</p>
                        <div class="transfer-progress-bar"><span></span></div>
                        <p class="transfer-progress-status" role="status" aria-live="polite">正在准备上传...</p>
                        <p class="transfer-progress-warning">上传期间请不要关闭或刷新此页面，关闭会中断传输。</p>
                        <button class="btn btn-sm" type="button" data-action="cancel">取消</button>
                    </div>
                </div>
            `);
            const bar = overlay.querySelector('.transfer-progress-bar span');
            const status = overlay.querySelector('.transfer-progress-status');
            const cancel = overlay.querySelector('[data-action="cancel"]');
            cancel.onclick = () => {
                cancel.disabled = true;
                status.textContent = '正在取消...';
                onCancel();
            };
            document.body.append(overlay);

            const app = this;
            return {
                update(done, total) {
                    const percent = total ? Math.min(100, Math.round(done / total * 100)) : 0;
                    bar.style.width = `${percent}%`;
                    status.textContent = `正在加密上传 ${percent}%（${app.formatBytes(done)} / ${app.formatBytes(total)}）`;
                },
                settling() {
                    cancel.disabled = true;
                    status.textContent = '文件已上传，正在核对送达状态，请保持页面打开。';
                },
                close() { overlay.remove(); }
            };
        }

        async uploadFile(file, { pin, ttlMinutes, limits, notifyRelay = null }) {
            const controller = new AbortController();
            const progress = this.showTransferProgress(file.name, () => controller.abort());
            const ensureCurrent = () => {
                if (controller.signal.aborted || notifyRelay?.current?.() === false) {
                    throw new DOMException('已取消', 'AbortError');
                }
            };
            this.relayUploads = (this.relayUploads || 0) + 1;
            this.transferActive = true;
            let code = null;
            let initialized, finished;
            const revokeUpload = async () => {
                const path = '/api/file/' + encodeURIComponent(code);
                const unknown = '上一次中转的取件码撤销未确认，文件可能仍可领取。';
                if (initialized?.success !== true || initialized.code !== code ||
                    typeof initialized.revokeToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(initialized.revokeToken)) return unknown;
                const original = notifyRelay?.receivedFile?.() || notifyRelay?.departedFile?.();
                if (original && original !== file) return unknown;
                try {
                    // 完成响应丢失时文件也可能已被领取，按初始化回执复核当前记录。
                    if (!Number.isFinite(initialized.expiresAt)) return unknown;
                    if (finished && (finished.success !== true || finished.code !== code || finished.size !== file.size ||
                        initialized.expiresAt !== finished.expiresAt || initialized.chunkCount !== finished.chunkCount ||
                        initialized.chunkBytes !== finished.chunkBytes)) return unknown;
                    const meta = await API.get(path + '/meta', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
                    if (meta.exists === false || meta.expired === true) return '';
                    if (meta.exists !== true || meta.expired !== false || typeof meta.uploading !== 'boolean' ||
                        (finished && meta.uploading) || meta.expiresAt !== initialized.expiresAt || meta.hasPin !== !!pin) return unknown;
                    const { res } = await API.request(path, {
                        method: 'DELETE',
                        headers: { 'X-Pabu-Revoke': initialized.revokeToken },
                        redirect: 'error',
                        signal: AbortSignal.timeout(5000)
                    }, true);
                    return res.ok && (await res.json()).success === true ? '' : unknown;
                } catch {
                    return unknown;
                }
            };
            const upload = async () => {
                try {
                    const codeData = await API.post('/api/file/code', {});
                    code = codeData.code;
                    if (!code) throw new Error('未分配取件码');

                    const chunkSize = limits.chunkSize;
                    const chunkBytes = limits.chunkBytes;
                    const chunkCount = Math.ceil(file.size / chunkSize);
                    const storedSize = file.size + 28 * chunkCount;

                    progress.update(0, file.size);
                    ensureCurrent();
                    initialized = await API.post('/api/file/init', {
                        code,
                        size: file.size,
                        storedSize,
                        chunkSize,
                        chunkBytes,
                        name: file.name,
                        type: file.type || 'application/octet-stream',
                        pin,
                        ttl: ttlMinutes,
                        downloads: 1
                    });

                    const token = initialized?.uploadToken;
                    if (initialized?.success !== true || initialized.code !== code || initialized.error ||
                        typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || token === initialized.revokeToken) {
                        throw new Error('上传凭据未确认，请刷新页面后重传');
                    }
                    const uploadHeaders = { 'X-Pabu-Upload': token };
                    const key = await Crypto.deriveKey(code);
                    for (let index = 0; index < chunkCount; index++) {
                        ensureCurrent();
                        const start = index * chunkSize;
                        const end = Math.min(start + chunkSize, file.size);
                        const plain = new Uint8Array(await file.slice(start, end).arrayBuffer());
                        const iv = crypto.getRandomValues(new Uint8Array(12));
                        const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
                        const combined = new Uint8Array(iv.length + encrypted.length);
                        combined.set(iv);
                        combined.set(encrypted, iv.length);

                        ensureCurrent();
                        const { res } = await API.request(`/api/file/${encodeURIComponent(code)}/chunk/${index}`, {
                            method: 'PUT',
                            headers: { ...uploadHeaders, 'Content-Type': 'application/octet-stream' },
                            body: combined,
                            signal: controller.signal
                        }, true);
                        if (!res.ok) {
                            const data = await res.json().catch(() => ({}));
                            throw new Error(data.error || '分片上传失败');
                        }
                        progress.update(end, file.size);
                    }

                    ensureCurrent();
                    finished = await API.post(`/api/file/${encodeURIComponent(code)}/finish`, {}, { headers: uploadHeaders, signal: controller.signal });
                    ensureCurrent();
                    if (finished?.success !== true || finished.code !== code) throw new Error('中转上传完成未确认');
                    return true;
                } catch (error) {
                    let notice = error.name === 'AbortError' ? '' : '上传失败：' + (error.message || '未知错误') + '。';
                    if (code) notice += await revokeUpload();
                    if (notice) this.showToast(notice, 'error');
                    if (typeof notifyRelay === 'function') {
                        try { notifyRelay(null, notice); } catch {}
                    }
                    return;
                }
            };
            try {
                if (!await upload()) return;
                // 只向原配对通知一次。送码期间直连完成或换人时核对原上传。
                if (typeof notifyRelay === 'function') {
                    progress.settling?.();
                    try {
                        const delivery = await notifyRelay(code);
                        if (delivery?.settlement) await delivery.settlement;
                    } catch {
                        if (notifyRelay.sameRound?.() !== false) this.showToast('送达未确认，请手动分享取件码', 'error');
                    }
                    const received = notifyRelay.receivedFile?.();
                    if (received || notifyRelay.departedFile?.()) {
                        const notice = await revokeUpload();
                        if (!received) this.showToast('原接收方已离开，取件码送达未确认。' + (notice || '原中转文件已撤销或失效。'), notice ? 'error' : 'info');
                        else if (notice) this.showToast('直连已确认接收，' + notice, 'error');
                        return;
                    }
                }
            } finally {
                this.relayUploads--;
                const changedOwner = notifyRelay?.sameRound?.() === false && this.rtcTransferActive !== false;
                if (this.relayUploads || this.rtcTransferActive || changedOwner) {
                    progress.close();
                } else {
                    try {
                        progress.close();
                    } finally {
                        this.transferActive = false;
                    }
                }
            }
            if (notifyRelay?.sameRound?.() === false) return;
            this.showPasteResult(code, !!pin, finished.expiresAt, {
                kind: 'file',
                name: file.name,
                size: file.size
            }, initialized.revokeToken);
        }

        showHelp() {
            const returnFocus = document.activeElement?.shadowRoot?.activeElement || document.activeElement;
            const overlay = html(`<div class="help-overlay" role="dialog" aria-modal="true" aria-labelledby="helpTitle">
                <div class="help-content"><button class="help-close" type="button">关闭</button>
                    <h3 id="helpTitle">Pabu 导航使用说明</h3>
                    <div class="help-topics">
                        <details open><summary>无需注册即可同步、分享与取件</summary>
                            <p><strong>多端同步</strong>　在「${this.v3 ? '多端同步' : '同步'}」中新建空间，其他设备用同一口令连接后，书签和分类会自动同步。</p>
                            <p><strong>快速分享</strong>　${this.v3 ? '打开「分享与取件」，选择文本或文件。' : '点击搜索框下方的「分享文本」或「分享文件」。'}文本在本机加密后上传。文件默认点对点直传，双方需保持在线。</p>
                            <p><strong>取件</strong>　在首页搜索框输入取件码，或直接打开分享链接。</p>
                        </details>
                        <details><summary>搜索与分类</summary>
                            <p>${this.v3 ? '' : '液态玻璃下，'}输入名称、分类或网址筛选书签，按回车搜索网页。关闭「记住选择」后，切换引擎仅下次网页搜索有效。</p>
                        </details>
                        <details><summary>编辑与排序</summary>
                            ${this.v3 ? `
                            <p>点击「编辑导航」，拖动书签或分类。触屏上长按拖动手柄。在目录中，拖到折叠分类上稍停即可展开。</p>
                            <p>聚焦书签或分类后，按 <kbd>Alt</kbd> 和方向键调整顺序。按 <kbd>F2</kbd> 重命名分类。完成后点击「保存」。</p>` : `
                            <p>点击「编辑」后可拖动分类和书签，或用箭头调整分类。分类和书签自动保存到本机，修改设置后点击「保存配置」。</p>`}
                        </details>
                        <details><summary>快捷键</summary>
                            <p>按 <kbd>/</kbd> 聚焦搜索框，按 <kbd>Esc</kbd> 清空筛选。输入 <kbd>&gt;</kbd> 分享文本，输入 <kbd>》</kbd> 选择文件。</p>
                        </details>
                    </div>
                    ${this.v3 ? '' : `
                    <details data-sample><summary>加载 200 项示例书签</summary>
                        <p role="status">示例仅供浏览，点击查看目标地址。</p><div class="grid"></div>
                    </details>`}
                </div>
            </div>`);
            const sample = this.v3 ? null : overlay.querySelector('[data-sample]');
            if (sample) sample.ontoggle = () => {
                if (!sample.open) return;
                sample.ontoggle = null;
                const categories = Array.from({ length: 10 }, (_, i) => ({
                    id: 'sample-' + i, name: '示例分类 ' + (i + 1),
                    bookmarks: Array.from({ length: 20 }, (_, j) => {
                        const id = String(i * 20 + j + 1);
                        return { id, title: '书签 ' + id, url: 'https://example.test/' + id };
                    })
                }));
                const host = sample.querySelector('.grid');
                this.renderGrid({ host, preview: true, isEditing: () => false,
                    getConfig: () => ({ categories, showBookmarkIcons: false }) });
                host.onclick = event => {
                    const link = event.target.closest('a.bookmark');
                    if (!link || event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
                    event.preventDefault();
                    overlay.querySelector('[role="status"]').textContent = '目标地址 ' + link.href;
                };
            };
            const close = () => { overlay.remove(); if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true }); };
            overlay.onclick = event => { if (event.target === overlay || event.target.closest('.help-close')) close(); };
            overlay.onkeydown = event => {
                if (event.key === 'Escape') {
                    if (nestedEscape(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                } else if (event.key === 'Tab') {
                    const first = overlay.querySelector('.help-close');
                    const lastLink = sample?.open && sample.querySelector('.category:last-child a:last-child');
                    const last = lastLink || sample?.querySelector('summary') || overlay.querySelector('.help-topics details:last-child summary') || first;
                    if (document.activeElement === (event.shiftKey ? first : last)) {
                        event.preventDefault();
                        (event.shiftKey ? last : first).focus();
                    }
                }
            };
            document.body.append(overlay);
            overlay.querySelector('.help-close').focus();
        }

        async ensureAdminMethods() {
            if (!this._adminLoaded) {
                if (!this._adminPromise) {
                    this._adminPromise = this.loadScript('admin.js').then(() => {
                        const adminMethods = Object.getOwnPropertyDescriptors(
                            window.createAdminMethods({ $, $$, html, uid, API, SYNC_PAGE_SIZE })
                        );
                        delete adminMethods.constructor;
                        Object.defineProperties(App.prototype, adminMethods);
                        this._adminLoaded = true;
                    }).catch(err => {
                        this._adminPromise = null;
                        throw err;
                    });
                }
                await this._adminPromise;
            }
        }

        async openAdminPage() {
            const attempt = this.adminOpening = { epoch: this.privateEpoch };
            try {
                await this.ensureAdminMethods();
                if (attempt.epoch !== this.privateEpoch && !this.reopenAdmin) return;
                attempt.epoch = this.privateEpoch;
                // 首次身份读取允许恢复可见或定时探测接管。只有明确匿名才进入密码流程。
                const probe = this.administratorChecking = { startup: true };
                this.reopenAdmin = true;
                const authenticated = await this.restoreSession(probe);
                if (this.administratorChecking !== probe || attempt.epoch !== this.privateEpoch) return;
                this.administratorChecking = false;
                if (typeof authenticated !== 'boolean') {
                    this.showToast('暂时无法核对登录，稍后重试', 'error');
                    return;
                }
                this.reopenAdmin = false;
                $('#loader')?.remove();
                await this.openAdmin();
            } catch (error) {
                if (attempt.epoch !== this.privateEpoch) return;
                console.error('管理页初始化失败:', error);
                $('#loader')?.remove();
                const failedEpoch = this.privateEpoch;
                await this.notice('无法进入管理后台：' + (error.message || '未知错误'));
                if (failedEpoch === this.privateEpoch) location.href = this.v3 ? '/' : '/classic/';
            } finally {
                if (this.adminOpening === attempt) this.adminOpening = null;
            }
        }

        // duration 可选，默认 3500ms。环境变化自动登出需要阅读时间，传 8000。
        showToast(message, state = 'success', duration = 3500) {
            const toast = $('#toast');
            if (!toast) return;
            clearTimeout(this.toastTimer);
            toast.textContent = message;
            toast.dataset.state = state;
            toast.hidden = false;
            if (this.v3 && toast.animate) {
                this.toastMotion?.cancel();
                if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    this.toastMotion = toast.animate([
                        { opacity: 0, translate: '0 10px', scale: .97 },
                        { opacity: 1, translate: '0 -2px', scale: 1.01, offset: .64 },
                        { opacity: 1, translate: '0 0', scale: 1 }
                    ], { duration: 240, easing: 'ease-out' });
                }
            }
            this.toastTimer = setTimeout(() => { toast.hidden = true; }, duration);
        }

        showUiDialog({ loginSignal, title, message = '', preview = null, compareWith = null, sitePreview = false, previewLabel = '预览站点导航', checkpoint = null, fields = [], options = [], groups = [], reveal = null, confirmText = '确定', cancelText = '取消', danger = false, notice = false, closeOnBackdrop = true, validate }) {
            const previousFocus = document.activeElement?.shadowRoot?.activeElement || document.activeElement;
            // 分组内的选项同样计入取值与焦点流转，否则 choices.ttl 会永远读不到。
            // 顺序必须与模板渲染顺序一致（options 先、groups 后），allOptions 依赖这一点。
            const allOptions = [...options, ...groups.flatMap(group => group.options)];
            const revealOption = allOptions.find(option => option.reveal) ? reveal : null;
            // 平铺选项与分组内的选项是同一份标记，两处各自维护一份模板必然漂移
            const renderOption = option => `<div class="ui-dialog-option" data-kind="${this.esc(option.kind)}" data-name="${this.esc(option.name)}">
                <label class="ui-dialog-choice">
                    <input type="${option.kind === 'checkbox' ? 'checkbox' : 'radio'}" name="opt_${this.esc(option.name)}" value="${this.esc(option.value)}" ${option.checked ? 'checked' : ''}>
                    <span>${this.esc(option.label)}</span>
                </label>
                ${option.hint ? `<p class="ui-dialog-hint">${this.esc(option.hint)}</p>` : ''}
            </div>`;
            const overlay = html(`
                <div class="ui-dialog-overlay">
                    <div class="ui-dialog" role="${danger ? 'alertdialog' : 'dialog'}" aria-modal="true" aria-label="${this.esc(title)}">
                        <h3>${this.esc(title)}</h3>
                        ${compareWith && preview ? `<table class="backup-compare" aria-label="导航变更预览">
                            <thead><tr><th scope="col">项目</th><th scope="col">当前已保存</th><th scope="col">操作后</th></tr></thead>
                            <tbody>${[
                                ['分类', config => config.categories.length],
                                ['书签', config => config.categories.reduce((sum, group) => sum + group.bookmarks.length, 0)],
                                ['引擎', config => config.searchEngines.length]
                            ].map(([label, count]) => {
                                const before = count(compareWith), after = count(preview);
                                return `<tr><th scope="row">${label}</th><td>${before}</td><td>${before === after ? after : '<strong>'+after+'</strong>'}</td></tr>`;
                            }).join('')}</tbody>
                        </table>` : ''}
                        ${message ? `<p class="ui-dialog-message">${this.esc(message)}</p>` : ''}
                        <form class="ui-dialog-form">
                            ${fields.map((field, index) => `<label class="ui-dialog-field">
                                <span>${this.esc(field.label)}</span>
                                ${field.items ? `<select name="field${index}">${field.items.map(item =>
                                    `<option value="${this.esc(item.value)}"${item.value === field.value ? ' selected' : ''}${item.disabled ? ' disabled' : ''}>${this.esc(item.label)}</option>`
                                ).join('')}</select>` : `<input name="field${index}" type="${field.type === 'password' ? 'password' : 'text'}" value="${this.esc(field.value || '')}" placeholder="${this.esc(field.placeholder || '')}" ${field.readonly ? 'readonly' : ''} autocomplete="off">`}
                            </label>`).join('')}
                            ${options.length ? `<div class="ui-dialog-options is-plain">
                                ${options.map(renderOption).join('')}
                            </div>` : ''}
                            ${revealOption ? `<div class="ui-dialog-reveal" hidden>
                                <label class="ui-dialog-field">
                                    <span>${this.esc(revealOption.label)}</span>
                                    <input name="revealField" type="password" inputmode="numeric" maxlength="${this.esc(revealOption.maxlength || '')}" placeholder="••••" autocomplete="off" aria-describedby="revealPinNotice">
                                    <small id="revealPinNotice">服务端会临时保存 PIN 用于验证，请另行告知接收方。</small>
                                </label>
                            </div>` : ''}
                            ${groups.map(group => `<div class="ui-dialog-group">
                                <p class="ui-dialog-group-label">${this.esc(group.label)}</p>
                                <div class="ui-dialog-options">
                                    ${group.options.map(renderOption).join('')}
                                </div>
                            </div>`).join('')}
                            <div class="ui-dialog-error" role="alert"></div>
                            <div class="ui-dialog-actions">
                                ${notice ? '' : `<button class="btn" type="button" data-action="cancel">${this.esc(cancelText)}</button>`}
                                <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="submit">${this.esc(confirmText)}</button>
                            </div>
                        </form>
                    </div>
                </div>
            `);
            document.body.appendChild(overlay);
            const dialog = overlay.querySelector('.ui-dialog');
            const form = overlay.querySelector('form');
            if (sitePreview) {
                const scroll = document.createElement('div');
                scroll.className = 'site-preview-scroll';
                const details = document.createElement('details');
                details.innerHTML = '<summary>展开访客首页预览</summary>';
                details.ontoggle = () => {
                    if (details.open && !details.querySelector('iframe')) this.mountSitePreview(details, preview);
                };
                form.before(scroll);
                scroll.append(dialog.querySelector('.ui-dialog-message'), details);
            } else if (preview) {
                const details = document.createElement('details');
                details.className = 'publish-preview';
                details.innerHTML = '<summary></summary><div class="grid"></div>';
                details.querySelector('summary').textContent = previewLabel;
                if (checkpoint) {
                    const download = document.createElement('button');
                    download.type = 'button';
                    download.className = 'btn';
                    download.textContent = '导出旧恢复点';
                    download.onclick = () => this.exportLocalNavigation(checkpoint);
                    form.before(download);
                }
                form.before(details);
                const host = details.querySelector('.grid');
                // 只读预览沿用首页分类及链接结构，打开前不访问书签站点。
                const surface = this.gridSurface({ host, getConfig: () => preview, isEditing: () => false });
                surface.preview = true;
                this.renderGrid(surface);
                for (const link of host.querySelectorAll('a')) {
                    const url = document.createElement('span');
                    url.className = 'preview-url';
                    url.textContent = link.href;
                    link.append(url);
                }
            }
            const hasSelect = fields.some(field => field.items);
            const fieldInputs = [...overlay.querySelectorAll(hasSelect ? 'input[name^="field"], select[name^="field"], .ui-dialog-reveal input' : 'input[name^="field"], .ui-dialog-reveal input')];
            const optionInputs = [...overlay.querySelectorAll('.ui-dialog-option input')];
            const focusables = [...overlay.querySelectorAll(hasSelect ? 'input, select, button' : 'input, button')];
            for (const [index, option] of allOptions.entries()) {
                if (!option.available) continue;
                const input = optionInputs[index];
                const update = () => {
                    const enabled = option.available(fieldInputs.map(field => field.value));
                    input.disabled = !enabled;
                    input.closest('.ui-dialog-option').hidden = !enabled;
                    if (!enabled) input.checked = false;
                };
                form.addEventListener('input', update);
                update();
                if (!this.canRediscoverIcon) this.ensureBookmarkIcons().then(update).catch(() => {});
            }
            const cancel = overlay.querySelector('[data-action="cancel"]');
            (fieldInputs[0] || optionInputs[0] || (danger && cancel) || focusables.at(-1)).focus();

            // 复选框可展开同弹窗内的附加区域（如 PIN 输入框）
            const revealBox = overlay.querySelector('.ui-dialog-reveal');
            if (revealBox) {
                const owner = optionInputs[allOptions.findIndex(option => option.reveal)];
                const syncReveal = () => {
                    revealBox.hidden = !owner?.checked;
                    // 展开时把焦点交给 PIN 输入框，收起时交还复选框
                    if (owner?.checked) revealBox.querySelector('input')?.focus();
                };
                owner?.addEventListener('change', syncReveal);
                revealBox.hidden = !owner?.checked;
            }

            return new Promise(resolve => {
                const initialChecks = optionInputs.map(input => input.checked);
                const changed = () => optionInputs.some((input, index) => input.checked !== initialChecks[index]) ||
                    fieldInputs.some((input, index) =>
                        !input.readOnly && input.type !== 'password' && input.value !== (input.defaultValue ?? fields[index]?.value ?? ''));
                // 身份已由其他探测接管，焦点由当前后台接收。仅结束同一认证流程的弹层。
                const dismiss = () => {
                    overlay.remove();
                    resolve(null);
                };
                loginSignal?.addEventListener('abort', dismiss, { once: true });
                let checking = false;
                const close = async value => {
                    if (checking || loginSignal?.aborted) return;
                    if (value === null && changed()) {
                        checking = true;
                        overlay.inert = true;
                        const discard = await this.showUiDialog({
                            loginSignal, title: '放弃未保存的输入？', message: '返回后可以继续编辑。',
                            cancelText: '继续编辑', confirmText: '放弃输入', danger: true
                        });
                        if (loginSignal?.aborted) return;
                        overlay.inert = false;
                        checking = false;
                        if (!discard) { fieldInputs[0]?.focus(); return; }
                    }
                    loginSignal?.removeEventListener('abort', dismiss);
                    overlay.remove();
                    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
                    else if (this.adminPage && this.authenticated && !$('.ui-dialog-overlay')) {
                        // 认证接管可能移除编辑层原来的触发控件。
                        const panel = $('#modal');
                        if (panel && !panel.hidden && !panel.inert) $('#cancelBtn')?.focus();
                    }
                    resolve(value);
                };
                overlay.addEventListener('click', event => {
                    if ((closeOnBackdrop && event.target === overlay) || event.target.closest('[data-action="cancel"]')) close(null);
                });
                dialog.addEventListener('keydown', event => {
                    if (event.key === 'Escape') {
                        if (nestedEscape(event)) return;
                        event.preventDefault();
                        event.stopPropagation();
                        close(null);
                    } else if (event.key === 'Tab') {
                        const visible = preview ? [...overlay.querySelectorAll('summary, a, button, iframe')].filter(el => el.getClientRects().length) : focusables;
                        const first = visible[0];
                        const last = visible.at(-1);
                        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
                        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
                    }
                });
                form.addEventListener('submit', event => {
                    event.preventDefault();
                    const values = fieldInputs.map(input => input.value);
                    const choices = Object.create(null);
                    optionInputs.forEach(input => {
                        if (input.type === 'radio') { if (input.checked) choices[input.closest('.ui-dialog-option').dataset.name] = input.value; }
                        else choices[input.closest('.ui-dialog-option').dataset.name] = input.checked;
                    });
                    const payload = { values, choices };
                    const error = validate?.(values, choices);
                    if (error) {
                        overlay.querySelector('.ui-dialog-error').textContent = error;
                        (fieldInputs[0] || optionInputs[0] || form.querySelector('button[type="submit"]')).focus();
                        return;
                    }
                    close(allOptions.length || fields.length ? payload : true);
                });
            });
        }

        async confirmAction(message, title = '确认操作', danger = false, confirmText = danger ? '确认删除' : '确定') {
            return !!(await this.showUiDialog({ title, message, danger, confirmText }));
        }

        async promptValue(title, label, options = {}) {
            const result = await this.showUiDialog({ title, fields: [{ label, ...options }], confirmText: options.confirmText || '确定', validate: options.validate });
            return result ? result.values[0] : null;
        }

        async notice(message, title = '提示', loginSignal) {
            await this.showUiDialog({ loginSignal, title, message, notice: true, confirmText: '知道了' });
        }

        esc(str) {
            return String(str ?? '').replace(/[&<>"']/g, char => ESC_MAP[char]);
        }
    }

    function applyBookmarkIconMethods() {
        if (!window.BookmarkIconMethods) return;
        const bookmarkIconMethods = Object.getOwnPropertyDescriptors(window.BookmarkIconMethods);
        delete bookmarkIconMethods.constructor;
        Object.defineProperties(App.prototype, bookmarkIconMethods);
    }
    applyBookmarkIconMethods();

    let app;
    if (document.currentScript?.hasAttribute('data-share')) {
        const back = $('[data-receipt-home]');
        // 直达取件链接默认使用新版。来源仅用于确定版本，不接受任意跳转地址。
        const directV3 = () => {
            if (!/^\/(?:p|f)\//.test(location.pathname)) return false;
            if (!document.referrer) return true;
            const from = new URL(document.referrer);
            return from.origin !== location.origin || !/^\/classic(?:\/share)?\/?$/.test(from.pathname);
        };
        // 旧液态缓存记录的是强制浅色，不能据此推断用户手动选过浅色。
        if (/^\/share\/?$/.test(location.pathname) || directV3()) {
            try {
                const saved = JSON.parse(sessionStorage.getItem('pabu-appearance'));
                if (saved?.style === 'liquid' && !saved.preference && saved.mode === 'light') {
                    document.documentElement.removeAttribute('data-theme');
                } else if (APPEARANCE_ORDER.includes(saved?.mode)) {
                    document.documentElement.dataset.theme = saved.mode;
                }
            } catch {}
        }
        const embedded = window.frameElement?.hasAttribute('data-receipt');
        const modernHost = embedded && window.frameElement.closest('.v3-share');
        const modernReceipt = embedded ? !!modernHost : directV3();
        if (modernReceipt) {
            document.querySelector('.container')?.classList.add('v3-receipt');
            const sheet = document.createElement('link');
            sheet.rel = 'stylesheet';
            sheet.href = '/v3/share.css';
            document.head.append(sheet);
        }
        if (embedded) {
            if (modernHost) {
                document.documentElement.classList.add('v3-embedded');
                // 内嵌页自身高度随正文变化，正文上限应以工作区视口为准。
                const sizeContent = () => document.documentElement.style.setProperty(
                    '--receipt-limit', Math.min(460, Math.round(window.parent.innerHeight * .6)) + 'px');
                sizeContent();
                if (typeof ResizeObserver === 'function') {
                    const hostSize = new ResizeObserver(sizeContent);
                    hostSize.observe(window.parent.document.documentElement);
                    window.addEventListener('pagehide', () => hostSize.disconnect(), { once:true });
                }
                if (back) back.textContent = modernHost.classList.contains('standalone') ? '返回首页' : '关闭取件';
            }
            document.documentElement.classList.add('receipt-frame');
            const closeReceipt = event => {
                const frame = window.frameElement;
                const output = frame?.parentElement;
                if (!frame?.isConnected || frame.contentWindow !== window ||
                    !output?.matches('[data-output]') || output.firstChild !== frame) return;
                const close = frame.closest('.share-desk')?.parentElement.querySelector('[data-close]');
                if (!close) return;
                event?.preventDefault();
                close.click();
            };
            if (back) back.onclick = closeReceipt;
            window.addEventListener('keydown', event => {
                if (event.key === 'Escape' && !nestedEscape(event)) closeReceipt(event);
            });
            if (typeof ResizeObserver === 'function') {
                const frame = window.frameElement;
                const observer = new ResizeObserver(([entry]) => {
                    if (entry.contentRect.height > 0) frame.style.height = Math.ceil(entry.contentRect.height + (modernReceipt ? 0 : 16)) + 'px';
                });
                observer.observe(document.body);
            }
            return;
        }
        app = Object.create(App.prototype);
        app.v3 = /^\/share\/?$/.test(location.pathname);
        if (modernReceipt) app.v3 = true;
        if (back) back.onclick = () => app.clearShareReceipt(true);
        app.shareOnly = true;
        window.app = app;
        document.body.append(html('<div id="toast" class="toast" role="status" hidden></div>'));
        const receipt = $('.container');
        app.openShareWorkspace(app.v3 && !receipt ? 'text' : 'receive', null, receipt);
        if (modernReceipt) receipt?.querySelector('#pinInput')?.focus();
        window.addEventListener('beforeunload', event => {
            if (app.transferActive || app.hasPasteDraft()) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
        return;
    }
    if (document.currentScript && !document.documentElement?.classList?.contains('admin-page') &&
        (Object.hasOwn(document.documentElement?.dataset || {}, 'storageReadonly') ||
            !window.NavigationSchema || !window.ShareCode || window.LocalNavigation?.version !== 2)) return;
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => { app = new App(); window.app = app; });
    } else {
        app = new App();
        window.app = app;
    }

})(window);

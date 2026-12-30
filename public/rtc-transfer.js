((window) => {
    'use strict';

    // 二期实时传文件：发送方创建 5 位数字取件码，接收方在超级搜索框输入后
    // 双方通过 WebRTC DataChannel 直连。服务端只转发 SDP/ICE，不接触文件内容。
    //
    // 取舍：
    // · 单文件、单接收方、一次性会话。接收方离开后发送方可以等下一个接收方。
    // · 分片可靠有序，用 bufferedAmount 做背压，避免灌爆 SCTP 缓冲。
    // · 兼容双方在通道打开前最多重启一次 ICE，仍失败时，由发送方选择回退到一期服务器中转。
    // · DTLS 已经保证链路加密；额外显示 4 位确认码，用来发现信令被替换。
    //
    // 兼容发送每次读取一至两片，只预读下一批。每片仍单独检查背压和协商上限。
    const CHUNK_SIZE = 16 * 1024;
    const FIXED_WRITE_MAX = 128 * 1024;
    const DISK_BUDGET = 4 * 1024 * 1024;
    // 按固定字节边界计算 SHA-256 链，独立于两端实际消息长度。
    const HASH_BLOCK = 1024 * 1024;
    const HASH_VERSION = 'sha256-chain-1m-v1';
    // 仅复用同一个 File 快照的整块摘要。每次只缓存最近一份，重新选取必须重算。
    let prefixCache = new WeakMap();
    function senderDigest(file) {
        if (!prefixCache.has(file)) prefixCache = new WeakMap([[file,new Map()]]);
        const digest = new FileDigest();
        digest.blocks = prefixCache.get(file);
        return digest;
    }

    // 建房时尚未协商 SCTP。按完整 UTF-8 帧预留最长合法 ID，窄通道重试时再收紧。
    const MANIFEST_BYTES = 4096;
    const LEGACY_MANIFEST_BYTES = 12000 + 256;
    function batchFiles(queue) {
        if (!queue) return [];
        const items = [];
        const encoder = new TextEncoder();
        const empty = {type:'prepare',transferId:'x'.repeat(64),size:queue.files[queue.index].size,
            hash:HASH_VERSION,names:[]};
        let budget = (queue.manifestBytes ?? MANIFEST_BYTES) - encoder.encode(JSON.stringify(empty)).length;
        for (const file of queue.files.slice(queue.index,queue.index+100)) {
            const name = file.name.replace(/[\\/\u0000-\u001f\u007f]/g,'_').trim().slice(0,200) || '文件';
            budget -= encoder.encode(JSON.stringify(name)).length + (items.length ? 1 : 0);
            if (budget < 0) break;
            items.push({name,size:file.size});
        }
        return items;
    }

    class FileDigest {
        constructor() {
            this.buffer = new Uint8Array(32 + HASH_BLOCK);
            this.used = 0;
            this.offset = 0;
        }

        async append(bytes) {
            for (let i=0; i<bytes.length;) {
                const n = Math.min(bytes.length-i, HASH_BLOCK-this.used);
                this.buffer.set(bytes.subarray(i,i+n), 32+this.used);
                this.used += n;
                i += n;
                if (this.used === HASH_BLOCK) await this.fold();
            }
        }

        async fold() {
            const hash = await window.crypto.subtle.digest('SHA-256',this.buffer.subarray(0,32+this.used));
            this.buffer.set(new Uint8Array(hash));
            this.offset += this.used;
            if (this.blocks && this.used === HASH_BLOCK) {
                this.blocks.set(this.offset,this.buffer.slice(0,32));
                if (this.blocks.size > 10240) this.blocks.delete(this.blocks.keys().next().value);
            }
            this.used = 0;
        }

        hex() {
            return Array.from(this.buffer.subarray(0,32), b=>b.toString(16).padStart(2,'0')).join('');
        }

        async finish() {
            if (this.used) await this.fold();
            return this.hex();
        }
    }

    const WRITE_BATCH_CHUNKS = 16;
    const WRITE_BATCH_BYTES = WRITE_BATCH_CHUNKS * CHUNK_SIZE;
    const BUFFER_HIGH = 1024 * 1024;
    const BUFFER_LOW = 256 * 1024;
    // 已收到写入反馈时，优先维持三批反馈量。反馈变慢后恢复使用完整额度。
    const DISK_PACE_BYTES = 768 * 1024;
    const DISK_PACE_MS = 8;
    const BUFFER_STALL_MS = 90000;
    const STATS_INTERVAL_MS = 1000;
    const ICE_TIMEOUT_MS = 25000;
    const CHANNEL_TIMEOUT_MS = 15000;
    const RECEIPT_TIMEOUT_MS = 120000;
    const SAS_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const SAS_LENGTH = 4;

    const $ = (sel, ctx = document) => ctx.querySelector(sel);
    const esc = value => String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const html = str => {
        const template = document.createElement('template');
        template.innerHTML = str.trim();
        return template.content.firstChild;
    };
    const POLL_CANCELLED = Symbol('主动停止主轮询');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
        if (bytes < 1) return (bytes < 0.1 ? '<0.1' : bytes.toFixed(1)) + ' B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        const value = bytes / Math.pow(1024, index);
        return (index === 0 ? String(bytes) : value.toFixed(value >= 10 ? 0 : 1)) + ' ' + units[index];
    }

    // 仅按地址字面量分类。mDNS、被隐藏的地址不猜测协议，也不进行额外解析。
    function addressFamily(address) {
        if (typeof address !== 'string') return 'unknown';
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) &&
            address.split('.').every(part=>Number(part)<=255)) return 'IPv4';
        if (address.includes(':') && /^[a-f0-9:.]+$/i.test(address)) return 'IPv6';
        return 'unknown';
    }

    function familyLabel(selected) {
        if (!selected) return '';
        if (selected.family !== 'unknown') return selected.family;
        if (selected.localFamily === 'unknown' && selected.remoteFamily !== 'unknown') return '对端 ' + selected.remoteFamily;
        if (selected.remoteFamily === 'unknown' && selected.localFamily !== 'unknown') return '本端 ' + selected.localFamily;
        return '';
    }

    function iceInfo(line) {
        const fields = (line || '').trim().split(/\s+/);
        const address = fields[4];
        const family = addressFamily(address);
        const type = fields[7];
        // 2000::/3 的 host 可能直接跨网可达。只影响信令次序，不修改 ICE 优先级。
        const mapped = type === 'srflx' || type === 'prflx' || /\btyp\s+(srflx|prflx)\b/i.test(line);
        const global6 = type === 'host' && family === 'IPv6' && /^[23][0-9a-f]{3}:/i.test(address);
        return {family, mapped, global6, priority:mapped || global6};
    }

    function nextSignal(link) {
        const queue = link.pending;
        let best = 0;
        for (let i=0; i<queue.length; i++) {
            const {info} = queue[i];
            if (!info) break; // 描述和候选结束标记不允许越过
            if (!info.priority) continue;
            if (!queue[best].info.priority) best = i;
            if (info.family !== 'unknown' && info.family !== link.lastFamily) {
                best = i;
                break;
            }
        }
        const [{message,info}] = queue.splice(best,1);
        if (info?.priority && info.family !== 'unknown') link.lastFamily = info.family;
        return message;
    }

    function supportsRtc() {
        return typeof window.RTCPeerConnection === 'function'
            && !!(window.crypto && window.crypto.subtle);
    }

    function supportsSavePicker() {
        return typeof window.showSaveFilePicker === 'function' && window.isSecureContext !== false;
    }

    function suggestFileName(name) {
        return String(name || '文件')
            .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_')
            .trim()
            .slice(0, 120) || '文件';
    }

    async function request(path, options = {}) {
        const headers = { 'X-Pabu-Request': '1' };
        if (options.body !== undefined) headers['Content-Type'] = 'application/json';
        if (options.token) headers['X-Pabu-Rtc-Token'] = options.token;
        const res = await fetch(path, {
            method: options.method || 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            keepalive: options.keepalive === true,
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
            signal: options.signal
        });
        const data = options.requireBody && res.ok ? await res.json() : await res.json().catch(() => ({}));
        if (!res.ok) {
            throw Object.assign(new Error(data.error || '请求失败'), { status: res.status, code: data.code,
                retryAfter: Number(res.headers?.get?.('Retry-After')) * 1000 });
        }
        return data;
    }

    // 仅接受发送方轮询快照。空队列的游标应保持原值。
    function senderSnapshot(data, after, peerJoined) {
        if (data?.role !== 'sender' || !['paired', 'waiting', 'closed'].includes(data.state) ||
            typeof data.peerPresent !== 'boolean' || data.ok === false || !Array.isArray(data.messages)) return false;
        if (data.state !== 'closed' && data.peerPresent !== (data.state === 'paired')) return false;
        let cursor = after, terminal = null;
        let departed = false, joined = false;
        for (const message of data.messages) {
            // closeRoom 只追加一个终态，关闭后服务端拒绝后续信令。
            if (terminal || !Number.isSafeInteger(message?.seq) || message.seq <= cursor ||
                !['control', 'candidate', 'answer'].includes(message.type)) return false;
            // 只有接收方离开会清空旧信令，清队列后的首条离开标记允许跳号。
            const cleared = cursor === after && message.type === 'control' && message.event === 'peer-left';
            if (!cleared && message.seq !== cursor + 1) return false;
            cursor = message.seq;
            if (message.type !== 'control') {
                if (!data.peerPresent) return false;
                continue;
            }
            if (message.event === 'peer-left') {
                // dropReceiver 清空旧队列，随后离开事件必在队首。
                if (message !== data.messages[0]) return false;
                departed = true;
            } else if (message.event === 'peer-joined') {
                if (peerJoined && !departed) return false;
                if (!data.peerPresent || message !== data.messages[departed ? 1 : 0]) return false;
                joined = true;
            } else if (message.event === 'file-received') {
                if (!data.peerPresent || !Number.isSafeInteger(message.index) || message.index < 0) return false;
            } else if (['received', 'cancelled', 'expired', 'overflow'].includes(message.event)) {
                terminal = message;
            } else return false;
        }
        if (data.next !== cursor || !!terminal !== (data.state === 'closed')) return false;
        if (departed && joined !== data.peerPresent) return false;
        if (terminal?.event === 'received' && !data.peerPresent) return false;
        // 同批换人后的确认属于新接收方，原上传只按离开处理。
        return { departed, receipt: !departed && terminal?.event === 'received' ? terminal : null,
            steady: data.state === 'paired' && !departed && !joined };
    }

    // 截止时间覆盖响应正文。终止补发始终使用首次请求的凭据。
    async function signalRequest(path, options, retry = false, timeoutMs = 5000, beforeSend) {
        for (let attempt = 0; ; attempt++) {
            if (beforeSend && !await beforeSend()) return { unverified: true };
            const controller = new AbortController();
            let timer;
            try {
                return await Promise.race([
                    request(path, { ...options, signal: controller.signal }),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            controller.abort();
                            reject(new Error('信令超时'));
                        }, timeoutMs);
                    })
                ]);
            } catch (error) {
                const transient = !error.status || error.status === 429 || error.status >= 500;
                if (retry && attempt === 0 && transient) continue;
                return { ok: false, status: error.status, code: error.code, retryAfter: error.retryAfter };
            } finally {
                clearTimeout(timer);
            }
        }
    }

    // 从双方 SDP 的 DTLS 指纹派生 4 位确认码。顺序固定（排序后拼接），
    // 两端算出的结果一致；信令被中间人替换时两端会看到不同的码。
    async function deriveSas(pc) {
        if (!pc.localDescription || !pc.remoteDescription) return '';
        const fingerprints = [];
        for (const description of [pc.localDescription, pc.remoteDescription]) {
            const match = /a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/.exec(description.sdp || '');
            if (!match) return '';
            fingerprints.push(match[1].toUpperCase());
        }
        fingerprints.sort();
        const digest = await window.crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(fingerprints.join('|'))
        );
        const bytes = new Uint8Array(digest);
        let code = '';
        for (let index = 0; index < SAS_LENGTH; index++) {
            code += SAS_ALPHABET[bytes[index] % SAS_ALPHABET.length];
        }
        return code;
    }

    class RtcTransfer {
        constructor() {
            this.round = 0;
            this.opening = false;
            this.active = false;
            this.mode = null;
            this.overlay = null;
            this.code = null;
            this.token = null;
            this.file = null;
            this.room = null;
            this.config = null;
            this.options = {};

            this.pc = null;
            this.dc = null;
            this.remoteDescriptionSet = false;
            this.pendingCandidates = [];
            this.pollController = null;
            this.iceTimer = null;
            this.lastProgressAt = 0;

            this.closed = false;
            this.finished = false;
            this.finishing = false;
            this.started = false;
            this.transferring = false;
            this.fallbackActive = false;
            this.fallbackPending = false;
            this.peerJoined = false;
            this.pairSeq = undefined;
            this.sas = '';

            this.receivedChunks = [];
            this.receivedBytes = 0;
            this.metaAccepted = false;
            this.expected = null;
            this.incoming = null;
            this.sentBytes = 0;
            this.progressBar = null;
            this.progressStatus = null;
            this.progressStats = null;
            this.statsEpoch = 0;
            this.statsSequence = 0;
            this.statsApplied = 0;
            this.wakeLock = null;

            // 接收侧：可选流式落盘。未选择目标时仍走内存 Blob 回退。
            this.streaming = false;
            this.writable = null;
            this.pendingWrite = null;
            this.writeChain = Promise.resolve();
            this.streamWriteError = null;
            this.savePickerPending = false;
            this.pendingDone = false;
            // 链路诊断：候选对类型、RTT 与按秒采样的吞吐。
            this.statsTimer = null;
            this.statsText = '';
            this.statsRate = '';
            this.statsSample = null;

            window.addEventListener('beforeunload', event => {
                if (!this.transferring && !this.checkpoint) return;
                event.preventDefault();
                event.returnValue = '';
            });
            document.addEventListener('freeze', () => {
                const f = this.flow;
                if (!this.owns(f) || this.finished) return;
                f.resumeCheck = null;
                if (f.paused) {
                    if (f.checkAt != null) {
                        this.trace.resumeCheckMs += performance.now()-f.checkAt;
                        f.checkAt = null;
                        f.freezeAt = performance.now();
                    }
                    return;
                }
                f.freezeCount++;
                f.freezeAt = performance.now();
                f.paused = true;
                f.barrier = new Promise(resolve => { f.release = resolve; });
                f.suspendedAt = performance.now();
                this.waitReason({paused:true});
            });
            document.addEventListener('resume', () => this.resumeFixed());
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && this.transferring) this.requestWakeLock();
            });
        }

        beginTrace() {
            const counts = () => ({IPv4:0,IPv6:0,unknown:0,global6:0,mapped:0,mapped6:0});
            const ice = {local:counts(),remote:counts(),retries:0,addErrors:0,signalErrors:0,
                serverErrors:[],selected:null};
            this.trace = { ice, origin: performance.now(), at: 0, stages: {}, paths: [], wait: {},
                suspendedMs:0, resumeCheckMs:0, peak: 0, overlap: 0, written: 0, failures: 0 };
            this.beginFileMetrics();
            this.mark('paired');
        }

        // 仅在本页显式启用。每个文件单独汇总，不持有文件、连接或原始样本。
        beginFileMetrics() {
            if (!this.trace) return;
            this.trace.metrics = this.measurePerformance === true ? {
                readEmptyMs:0, digestMs:0, diskWriteMs:0, writes:0, interrupted:0,
                firstChunkBytes:null, maxGapMs:null, lastChunkAt:null, closeMs:null
            } : null;
        }

        noteChunk(bytes) {
            const m = this.trace?.metrics;
            if (!m) return;
            const now = this.traceTime();
            if (m.lastChunkAt !== null) m.maxGapMs = Math.max(m.maxGapMs || 0,now-m.lastChunkAt);
            m.firstChunkBytes ??= bytes;
            m.lastChunkAt = now;
        }

        noteCandidates(side,message) {
            if (!this.trace || message.type === 'control') return;
            const counts = this.trace.ice[side];
            const lines = message.type === 'candidate' ? [message.candidate?.candidate]
                : (message.sdp || '').match(/^a=candidate:[^\r\n]+/gm) || [];
            for (const line of lines) {
                if (!line) continue;
                const info = iceInfo(line);
                counts[info.family]++;
                if (info.global6) counts.global6++;
                if (info.mapped) counts.mapped++;
                if (info.mapped && info.family === 'IPv6') counts.mapped6++;
            }
        }

        traceTime() {
            const t = this.trace;
            return t.at = Math.max(t.at, performance.now() - t.origin);
        }

        mark(stage) {
            if (this.trace) this.trace.stages[stage] ??= this.traceTime();
        }

        waitReason(flags) {
            const t = this.trace;
            if (!t) return;
            const now = this.traceTime();
            if (t.reason) {
                const ms = now - t.since;
                t.wait[t.reason] = (t.wait[t.reason] || 0) + ms;
                if (t.multiple) t.overlap += ms;
                if (t.metrics && t.readEmpty) t.metrics.readEmptyMs += ms;
            }
            const active = ['paused', 'connection', 'credit', 'buffer', 'pace', 'read'].filter(k => flags?.[k]);
            t.reason = flags && (active[0] || 'sending');
            t.multiple = active.length > 1;
            // 只按开始等待时的排队量分类，不推断等待全程的网络空闲时间。
            if (t.metrics) t.readEmpty = t.reason === 'read' && this.dc?.bufferedAmount === 0;
            t.since = now;
        }

        sampleTiming(key, value) {
            const sample = this.trace[key] ??= {count:0, values:[]};
            sample.values[sample.count++ % 512] = value;
        }

        diagnostics() {
            if (!this.trace) return null;
            const summary = sample => {
                if (!sample) return {count:0};
                const sorted = sample.values.slice().sort((a,b)=>a-b);
                const at = p => sorted[Math.ceil(sorted.length*p)-1];
                return {count:sample.count,p50:at(.5),p95:at(.95),max:at(1)};
            };
            const {stages, paths, wait, peak, overlap, written, failures, first, last} = this.trace;
            return JSON.parse(JSON.stringify({stages, paths, wait, peak, overlap, written, failures,
                stripeBytes:this.trace.stripeBytes, stripeOffset:this.trace.stripeOffset,
                performanceV1:this.trace.metrics || undefined,
                writeMs:summary(this.trace.writeMs), feedbackMs:summary(this.trace.feedbackMs),
                interruptedWriteMs:summary(this.trace.interruptedWriteMs),
                interruptedFeedbackMs:summary(this.trace.interruptedFeedbackMs),
                suspendedMs:this.trace.suspendedMs, resumeCheckMs:this.trace.resumeCheckMs,
                firstFeedbackMs:this.trace.firstFeedbackMs,
                feedbackBytes:this.trace.feedbackBytes || 0, failureStage:this.trace.failureStage,
                ice:this.trace.ice, first, last, bytes: this.mode === 'send' ? this.sentBytes : this.receivedBytes}));
        }

        isSupported() {
            return supportsRtc();
        }

        async getConfig() {
            if (this.config && !this.publicConfig) return this.config;
            const config = await request('/api/rtc/config?v=2', { method: 'GET' });
            this.publicConfig = this.config = config;
            return config;
        }

        capabilities(config) {
            const caps = config.caps?.includes('signal2') ? ['signal2'] : [];
            if (caps.length && ['credit1','receipt1'].every(name=>config.caps.includes(name))) caps.push('credit1','receipt1');
            if (this.directOnly && !caps.length) throw Error('仅直连需要新版服务支持');
            return {caps, iceRestart:true, policy:this.directOnly ? 'direct-only' : 'direct-or-turn'};
        }

        installPair(info) {
            const enabled = info.caps?.includes('signal2');
            if (this.room?.size > this.config?.maxFileBytes && !(enabled && info.caps.includes('receipt1') &&
                info.caps.includes('credit1') && this.room.size <= this.config.maxDiskBytes)) throw Error('大文件需要流式保存');
            if (this.directOnly && (!enabled || info.policy !== 'direct-only')) throw Error('仅直连无法协商');
            if (!enabled && !this.publicConfig) return;
            if (enabled && (!Number.isSafeInteger(info.pairSeq) || info.pairSeq < 1)) throw Error('无效配对');
            if (enabled && (info.generation !== 0 || info.pairSeq !== this.pairSeq ||
                !['direct-or-turn','direct-only'].includes(info.policy))) throw Error('配对信息无效');
            this.clearIceTimer();
            const binding = this.signalBinding();
            const link = this.link = {enabled, restartable:!enabled && info.iceRestart === true, strict:info.policy === 'direct-only', tx:0, rx:0,
                seen:new Set(), early:[], tail:Promise.resolve(), binding, policy:info.policy};
            link.fixed = enabled && ['credit1','receipt1'].every(name=>info.caps.includes(name));
            if (info.batchSizes) {
                const sizes = info.batchSizes;
                if (!link.fixed || !Array.isArray(sizes) || sizes.length<2 || sizes.length>100 ||
                    sizes[0]!==this.room.size || sizes.some(n=>!Number.isSafeInteger(n) || n<=0 ||
                        !(n<=this.config.maxFileBytes || n<=this.config.maxDiskBytes))) throw Error('批量容量无效');
                const items = this.mode === 'send' ? batchFiles(this.options.queue) : null;
                if (items && (items.length!==sizes.length || items.some((item,i)=>item.size!==sizes[i]))) throw Error('队列已更改');
                link.batch = {index:0, sizes, items, completed:0, total:sizes.reduce((a,b)=>a+b,0)};
            }
            this.startIceTimer('prepare');
            link.config = this.loadIce(link).catch(error => {
                if (link === this.link && !link.stopped && !this.closed) this.onConnectionFailed(error.message);
                return false;
            });
        }

        async connectionReady(link) {
            if (!await link.config || link !== this.link || link.stopped || this.closed) return false;
            if (link.expires && link.expires-performance.now() <= 60000) {
                link.refresh ??= this.loadIce(link);
                if (!await link.refresh || link !== this.link || link.stopped || this.closed) return false;
                if (link.expires && link.expires-performance.now() <= 60000) throw Error('中继凭据有效期不足');
            }
            return performance.now() < this.deadline;
        }

        async loadIce(link) {
            const before = performance.now();
            const body = {code:this.code,pairSeq:this.pairSeq,generation:0};
            let data;
            if (link.enabled) {
                data = await signalRequest('/api/rtc/ice',{token:this.token,body},false,6000);
                if (link !== this.link || link.stopped || this.closed) return false;
                if (data.ok === false && (!data.status || data.status >= 500)) {
                    if (this.trace) this.trace.failures++;
                    data = {...this.publicConfig, policy:link.policy,generation:0};
                }
                if (data.policy !== link.policy || data.generation !== 0) throw Error('配对或配置已失效');
                if (data.iceServers?.some(s=>/^turns?:/i.test(s.urls))) {
                    if (!Number.isSafeInteger(data.turnTtlMs) || data.turnTtlMs <= 60000) throw Error('中继凭据有效期不足');
                    link.expires = before + data.turnTtlMs;
                } else link.expires = null;
            } else {
                // 默认配置已完整返回 STUN。混版协商或含临时 TURN 凭据时才需重新取配置。
                const initial = this.publicConfig;
                const stun = initial.iceServers?.filter(s=>/^stuns?:/i.test(s.urls)) || [];
                if (!initial.caps?.includes('signal2') && stun.length && stun.length === initial.iceServers.length) {
                    data = initial;
                } else {
                    data = await signalRequest('/api/rtc/config',{method:'GET'});
                    if (data.ok === false && (!data.status || data.status >= 500 || data.status === 429) && stun.length) {
                        if (this.trace) this.trace.failures++;
                        data = {iceServers:stun};
                    }
                }
            }
            if (link !== this.link || link.stopped || this.closed) return false;
            if (!Array.isArray(data.iceServers)) throw Error('无法读取连接配置');
            const iceServers = link.strict ? data.iceServers.filter(s=>/^stuns?:/i.test(s.urls)) : data.iceServers;
            this.config = {...this.publicConfig,iceServers};
            return true;
        }

        // pabu-file 只有一个媒体段。将 SDP 快照和增量统一到同一 mid 和用户名片段。
        uniqueIce(state, message) {
            if (message.type !== 'candidate') {
                const sdp = message.sdp;
                state.mid = /^a=mid:(\S+)/m.exec(sdp)?.[1] || '0';
                state.ufrag = /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1];
                state.seen = new Set([...sdp.matchAll(/^a=(candidate:[^\r\n]+)/gm)].map(m=>m[1].trim()));
                if (/^a=end-of-candidates/m.test(sdp)) state.seen.add('');
                return true;
            }
            const c = message.candidate;
            if (!c || (c.sdpMid != null && c.sdpMid !== state.mid) ||
                (c.sdpMLineIndex != null && c.sdpMLineIndex !== 0)) return false;
            const ufrag = c.usernameFragment || /\bufrag\s+(\S+)/.exec(c.candidate)?.[1];
            if (state.ufrag && ufrag && state.ufrag !== ufrag) return false;
            const key = c.candidate.trim();
            if (state.seen.has(key)) return false;
            state.seen.add(key);
            return true;
        }

        queueSignal(message) {
            const link = this.link;
            if (link.stopped || link.opened) return;
            if (link.strict && /\btyp\s+relay\b/i.test(message.sdp || message.candidate?.candidate)) {
                return this.onConnectionFailed('仅直连禁止中继');
            }
            if (!link.tx && message.type === 'candidate') {
                if (!message.candidate) return;
                if (link.early.length >= 400) return this.onConnectionFailed('描述前网络候选过多，请重新配对');
                link.early.push(message);
                return;
            }
            if (!this.uniqueIce(link,message)) return;
            const {code,token,pairSeq} = link.binding;
            const tx = ++link.tx;
            // 保持 SDP 在首位。只调整尚未发出的候选，已发出的序号与重试正文不变。
            const pending = link.pending ??= [];
            const line = message.candidate?.candidate;
            pending.push({message,info:line ? iceInfo(line) : null});
            const current = () => link === this.link && !link.opened && !link.stopped && !this.closed && link.binding.matches();
            link.tail = link.tail.then(async () => {
                if (!current()) { pending.length = 0; return; }
                const next = nextSignal(link);
                const body = {code,pairSeq,generation:0,tx,message:next};
                for (let n=0; current() && n<3; n++) {
                    const remaining = this.deadline-performance.now();
                    if (remaining <= 0) break;
                    const reply = await signalRequest('/api/rtc/send',{token,body},false,Math.min(5000,remaining));
                    if (!current() || (reply.ok && reply.acceptedThrough === tx)) return;
                    if (reply.ok || (reply.status && reply.status < 500 && reply.status !== 429)) break;
                    const backoff = reply.retryAfter || (100+Math.random()*100)*(n+1);
                    if (n === 2 || performance.now()+backoff >= this.deadline) break;
                    await delay(backoff);
                }
                if (current()) {
                    if (this.trace) this.trace.ice.signalErrors++;
                    this.onConnectionFailed('信令投递未确认');
                }
            });
            for (const early of link.early.splice(0)) this.queueSignal(early);
            return link.tail;
        }

        // ---------- 发送方 ----------

        async share(file, options = {}) {
            if (!file) return { ok: false, reason: 'empty' };
            if (!supportsRtc()) return { ok: false, reason: 'unsupported' };
            if (this.active || this.opening) return { ok: false, reason: 'busy' };
            this.opening = true;
            try {
                const result = await this.openSender(file, options);
                if (!result.ok && options.queue && ['config','error'].includes(result.reason)) {
                    this.parkQueue(options, result.error?.message || '未能建立连接', result.error?.retryAfter);
                    return {ok:true, pending:true};
                }
                return result;
            }
            finally { this.opening = false; }
        }

        async openSender(file, options, retry) {

            let config;
            try {
                config = await this.getConfig();
                this.capabilities(config);
            } catch (error) {
                return { ok: false, reason: 'config', error };
            }
            if (!Number.isInteger(file.size) || file.size <= 0) {
                this.toast('不能分享空文件', 'error');
                return { ok: false, reason: 'empty' };
            }
            const diskOnly = file.size > config.maxFileBytes;
            const limit = Math.max(config.maxFileBytes, config.maxDiskBytes ?? 0);
            if (options.queue?.files.some((item,i) => i >= options.queue.index && item.size > limit)) {
                this.toast('队列中有文件超过实时传输上限 ' + formatBytes(limit) + '，请重新选择', 'error');
                return {ok:false,reason:'too_large'};
            }
            if (file.size > limit) {
                this.toast(`文件过大，实时传输上限 ${formatBytes(limit)}`, 'error');
                return { ok: false, reason: 'too_large' };
            }

            if (retry && retry !== this.repair) return { ok: false };
            const items = config.caps?.includes('receipt1') ? batchFiles(options.queue) : [];
            let room;
            try {
                room = await request('/api/rtc/room', {
                    body: { ...this.capabilities(config), ...(items.length>1 ? {batchSizes:items.map(item=>item.size)} : {}),
                        ...(diskOnly ? {diskOnly:true} : {}), name: file.name, size: file.size, type: file.type || 'application/octet-stream' }
                });
            } catch (error) {
                this.toast('创建取件码失败：' + error.message, 'error');
                return { ok: false, reason: 'error', error };
            }

            if (retry && retry !== this.repair) {
                const reply = await signalRequest('/api/rtc/room/' + encodeURIComponent(room.code),
                    { method: 'DELETE', token: room.token, keepalive: true }, true);
                if (!reply?.closed) this.toast('新配对已取消，房间关闭未确认。', 'info');
                return { ok: false };
            }
            this.resetSession();
            this.active = true;
            this.mode = 'send';
            this.file = file;
            this.code = room.code;
            this.token = room.token;
            this.room = room.room;
            this.options = options;
            this.createOverlay('实时传文件');
            this.renderWaiting();
            this.pollLoop();
            return { ok: true };
        }

        renderWaiting() {
            if (!this.overlay) return;
            this.paint({
                file: this.file,
                code: this.code,
                status: '等待接收方在搜索框输入这 5 位取件码',
                warning: '双方需要同时在线，传输期间请不要关闭或刷新页面。',
                buttons: [
                    { label: '复制取件码', action: 'copy' },
                    { label: '改用服务器中转', action: 'fallback' },
                    { label: '取消', action: 'cancel', danger: true }
                ]
            });
        }

        onPeerJoined(seq, info = {}) {
            if (this.mode !== 'send' || this.peerJoined || this.closed) return;
            // 未配对时选择的中转属于独立分享，迟到的加入者不参与。
            if (this.fallbackActive) return;
            this.peerJoined = true;
            this.pairSeq = seq;
            this.beginTrace();
            try { this.installPair(info); } catch (error) { return this.onConnectionFailed(error.message); }
            this.paint({
                file: this.file,
                code: this.code,
                status: '接收方已加入，正在建立直连…',
                warning: '传输期间请不要关闭或刷新页面。',
                buttons: [{ label: '取消', action: 'cancel', danger: true }]
            });
            const round = this.round;
            this.startOffer().catch(error => {
                if (this.round === round && !this.closed && (this.link || this.pc)) this.onConnectionFailed(error.message);
            });
        }

        async startOffer() {
            if (this.pc) return;
            this.pendingCandidates = [];
            this.started = false;
            this.finished = false;
            this.sentBytes = 0;
            const binding = this.signalBinding();
            if (this.link && (!await this.connectionReady(this.link) || this.fallbackActive)) return;
            if (!binding.matches() || this.closed) return;
            this.createPeer(false);
            const dc = this.pc.createDataChannel('pabu-file', { ordered: true });
            this.bindChannel(dc);
            const pc = this.pc;
            const offer = await pc.createOffer();
            if (pc !== this.pc || this.closed) return;
            this.mark('sdp');
            await pc.setLocalDescription(offer);
            if (pc !== this.pc || this.closed) return;
            this.sendSignal({ type: 'offer', sdp: this.pc.localDescription.sdp }, binding);
            this.startIceTimer();
        }

        // ---------- 接收方 ----------

        async receive(code) {
            if (!window.ShareCode || !window.ShareCode.isRtcCode(code)) return false;
            if (!supportsRtc()) {
                this.toast('当前浏览器不支持实时传输，请通过 HTTPS 访问', 'error');
                return false;
            }
            if (this.active || this.opening) {
                this.toast('已有实时传输正在进行', 'error');
                return false;
            }

            this.opening = true;
            try { return await this.openReceiver(code); }
            finally { this.opening = false; }
        }

        async openReceiver(code) {
            let config;
            try {
                config = await this.getConfig();
            } catch (error) {
                this.toast('读取实时传输配置失败：' + error.message, 'error');
                return false;
            }

            let joined;
            try {
                joined = await request('/api/rtc/join', { body: { code, ...this.capabilities(config), batchReady:true,
                    ...(config.maxDiskBytes && supportsSavePicker() ? {diskReady:true} : {}) } });
            } catch (error) {
                if (error.status === 404) this.toast('取件码不存在或已过期', 'error');
                else if (error.code === 'disk_required') this.toast(error.message, 'error');
                else if (error.status === 409 && error.code === 'policy') this.toast('仅直连需要新版双方支持', 'error');
                else if (error.status === 409) this.toast('这个取件码已被接收方使用', 'error');
                else this.toast(error.message || '加入会话失败', 'error');
                return false;
            }

            this.resetSession();
            this.active = true;
            this.mode = 'receive';
            this.options.onRelay = window.app?.openRelayPickup?.bind(window.app);
            this.code = code;
            this.token = joined.token;
            this.room = joined.room;
            this.beginTrace();
            this.incoming = { name: joined.room.name, size: joined.room.size, type: joined.room.type };
            this.createOverlay('接收文件');
            if (joined.caps?.includes('signal2')) {
                this.pairSeq = joined.pairSeq;
                if (!Number.isSafeInteger(joined.receiverBaseSeq) || joined.receiverBaseSeq < 0) {
                    this.close();
                    return false;
                }
                this.after = joined.receiverBaseSeq;
            }
            try { this.installPair(joined); } catch (error) {
                this.onConnectionFailed(error.message);
                return false;
            }
            this.paint({
                file: this.incoming,
                status: '已找到文件，正在等待发送方建立直连…',
                warning: '传输期间请不要关闭或刷新页面。',
                save: true,
                buttons: [{ label: '取消', action: 'cancel', danger: true }]
            });
            this.pollLoop();
            return true;
        }

        // ---------- 信令 ----------

        validSnapshot(data) {
            const sender = this.mode === 'send';
            const after = this.after || 0;
            if (!Array.isArray(data.messages) || data.role !== (sender?'sender':'receiver') ||
                data.messages.some(m=>!Number.isSafeInteger(m?.seq) || m.seq<1)) return false;
            const messages = data.messages.filter(m=>m.seq>after);
            if (sender) return senderSnapshot({...data,messages},after,this.peerJoined);
            if (!['closed','paired'].includes(data.state) || !data.peerPresent) return false;
            let cursor=after;
            for (const message of messages) {
                if (message.seq !== ++cursor || !['offer','candidate','control'].includes(message.type)) return false;
            }
            return data.next === cursor;
        }

        async readPoll(token) {
            // 旧服务默认等 20 秒。额外 5 秒覆盖往返和正文，与建连时限独立。
            const wait = this.config?.pollTimeoutMs;
            const budget = Number.isSafeInteger(wait) && wait > 0 ? wait : 20000;
            const controller = this.pollController = new AbortController();
            const signal = controller.signal;
            let timer;
            try {
                const cancelled = new Promise((_,reject) => {
                    signal.addEventListener('abort',()=>reject(POLL_CANCELLED),{once:true});
                    timer = setTimeout(()=>{
                        reject(new Error('主轮询超时'));
                        controller.abort();
                    },Math.min(2147483647,budget+5000));
                });
                return await Promise.race([cancelled,request('/api/rtc/poll',{
                    token, body:{code:this.code,after:this.after || 0}, signal, requireBody:true
                })]);
            } finally {
                clearTimeout(timer);
                if (this.pollController === controller) this.pollController = null;
            }
        }

        async pollBackoff(ms) {
            // 主轮询与观察请求同时超时时，关闭或替换读者也应立即结束退避。
            const controller = this.pollController = new AbortController();
            await new Promise(resolve=>{
                const timer = setTimeout(resolve,ms);
                controller.signal.addEventListener('abort',()=>{
                    clearTimeout(timer);
                    resolve();
                },{once:true});
            });
            if (this.pollController === controller) this.pollController = null;
        }

        async pollLoop() {
            const token = this.token;
            let warned = false, gapUntil, gapReported = false;
            const reader = this.reader = {};
            this.pollController?.abort();
            while (!this.closed && !this.finished && token === this.token && reader === this.reader) {
                let data;
                try {
                    data = await this.readPoll(token);
                } catch (error) {
                    if (token !== this.token || reader !== this.reader || this.closed || this.finished) return;
                    if (error === POLL_CANCELLED) return;
                    if ([403, 404, 410].includes(error.status)) {
                        this.onRoomGone(error);
                        return;
                    }
                    await this.pollBackoff(error.status === 429 ? 5000 : 1000);
                    continue;
                }
                if (token !== this.token || reader !== this.reader) return;
                if (this.closed || this.finished) return;
                if (this.mode === 'send' && this.fallbackActive) {
                    const snapshot = senderSnapshot(data, this.after || 0, this.peerJoined);
                    if (!snapshot) {
                        if (!warned) this.toast('直链接收状态未确认，正在重试。', 'info');
                        warned = true;
                        await this.pollBackoff(1000);
                        continue;
                    }
                    warned = false;
                    if (snapshot.departed && data.state === 'closed') {
                        if (this.independentRelay) return this.onRoomGone();
                        this.markRelayDeparture?.();
                        this.close({ keepRoom: true });
                        return;
                    }
                }
                const reliable = !this.fallbackActive && (gapUntil != null || this.link?.enabled ||
                    Array.isArray(data.messages) && data.messages.some(m=>m?.event === 'peer-joined' && m.caps?.includes('signal2')));
                if (reliable && !this.validSnapshot(data)) {
                    gapUntil ??= performance.now()+ICE_TIMEOUT_MS;
                    if (!gapReported && performance.now() >= gapUntil) {
                        gapReported = true;
                        // End only incomplete negotiation. Never acknowledge past a missing event.
                        if (!this.link?.opened && !this.link?.stopped) this.onConnectionFailed('信令不连续');
                        this.toast('控制消息未确认，正在从上次位置重试。请与对方核实取件码。','info');
                    }
                    await this.pollBackoff(gapReported ? 1000 : 200);
                    continue;
                }
                gapUntil = null;
                gapReported = false;
                // 主轮询逐条处理后才确认。旁路只能看到已处理的游标。
                for (const message of data.messages || []) {
                    if (this.closed || token !== this.token || reader !== this.reader) return;
                    if (reliable && message.seq <= this.after) continue;
                    try { await this.handleSignal(message); }
                    catch {
                        if (token !== this.token || reader !== this.reader) return;
                        if (message.type === 'control') {
                            // Leave the cursor before an unhandled control, including in legacy rooms.
                            await this.pollBackoff(1000);
                            break;
                        }
                        this.failedDescription = this.round;
                        this.onConnectionFailed('连接描述处理失败');
                    }
                    if (reader !== this.reader || token !== this.token) return;
                    if (Number.isSafeInteger(message.seq) && message.seq > (this.after || 0)) this.after = message.seq;
                }
                if (!this.closed && token === this.token && data.state === 'closed' && !(data.messages || []).length) {
                    this.onRoomGone(Object.assign(new Error('会话已结束'), { status: 410 }));
                    return;
                }
            }
        }

        async handleSignal(message) {
            if (!message || typeof message !== 'object') return;
            const link = this.link;
            if (message.type !== 'control' && this.failedDescription != null && this.failedDescription === this.round) return;
            if (link?.enabled && message.type !== 'control') {
                if (link.stopped || message.generation !== 0 || message.pairSeq !== this.pairSeq || message.tx <= link.rx) return;
                if (message.tx !== link.rx+1 || (message.tx === 1) === (message.type === 'candidate')) throw Error('信令顺序无效');
                if (link.strict && /\btyp\s+relay\b/i.test(message.sdp || message.candidate?.candidate)) throw Error('仅直连禁止中继');
                link.rx++;
                if (!this.uniqueIce(link.remote ??= {},message)) return;
            }
            if (message.type !== 'control' && link?.restartable) {
                if (link.stopped || link.opened) return;
                if (message.iceRestart === true && !link.restarted) {
                    if (this.mode !== 'receive') return;
                    if (message.type === 'candidate') {
                        const early = link.restartCandidates ??= [];
                        if (early.length >= 400) throw Error('候选过多');
                        this.noteCandidates('remote',message);
                        early.push(message.candidate);
                        return;
                    }
                    if (message.type !== 'offer' || !this.canRestart()) return;
                    this.beginRestart();
                    this.noteCandidates('remote',message);
                    return this.answerOffer(message, this.pc);
                }
                if (!!message.iceRestart !== !!link.restarted) return;
            }
            this.noteCandidates('remote',message);
            if (message.type === 'offer' && this.mode === 'receive') return this.handleOffer(message);
            if (message.type === 'answer' && this.mode === 'send') return this.handleAnswer(message);
            if (message.type === 'candidate') return this.handleCandidate(message);
            if (message.type === 'control') return this.handleControl(message);
        }

        signalBinding() {
            const { round, token, code, pairSeq } = this;
            // 从操作开始固定房间和加入事件。独立中转可以在直连结束后继续核对归属。
            const matches = () => this.round === round && this.token === token
                && this.code === code && this.pairSeq === pairSeq;
            return { token, code, pairSeq, matches };
        }

        async sendSignal(message, binding = this.signalBinding()) {
            if (this.closed || !binding.matches()) return;
            this.noteCandidates('local',message);
            if (this.link?.enabled && message.type !== 'control') return this.queueSignal(message);
            if (this.link?.restarted && message.type !== 'control') message = {...message,iceRestart:true};
            const terminal = message.type === 'control' && (message.event === 'received' || message.event === 'cancel');
            const options = {
                token: binding.token,
                keepalive: terminal,
                body: { code: binding.code, pairSeq: binding.pairSeq, generation:this.link?.enabled ? 0 : undefined, message }
            };
            const link = this.link;
            const retry = terminal || (link?.fixed && message.event === 'start');
            let reply = await signalRequest('/api/rtc/send', options, retry);
            // 兼容模式没有 tx 确认。每轮描述和各族关键候选分别限补一次。
            const description = message.type === 'offer' || message.type === 'answer';
            if ((description || (message.type === 'candidate' && message.candidate?.candidate)) && link &&
                reply.ok === false && (!reply.status || reply.status >= 500)) {
                const info = description ? null : iceInfo(message.candidate.candidate);
                const key = description ? message.type : info.family;
                const current = () => binding.matches() && this.link === link && !this.closed &&
                    !link.opened && !link.stopped && !this.fallbackActive && !this.fallbackPending &&
                    !!link.restarted === !!message.iceRestart && performance.now() < this.deadline;
                if ((description || (info.priority && key !== 'unknown')) && current()) {
                    const retried = link.retried ??= new Set();
                    if (!retried.has(key)) {
                        retried.add(key);
                        await delay(150);
                        if (current()) {
                            if (this.trace) this.trace.ice.retries++;
                            reply = await signalRequest('/api/rtc/send',options,false,Math.min(5000,this.deadline-performance.now()));
                        }
                    }
                }
            }
            if (!this.closed && binding.matches()) {
                if (this.trace && link === this.link && !!link?.restarted === !!message.iceRestart &&
                    message.type !== 'control' && reply.ok === false)
                    this.trace.ice.signalErrors++;
                return reply;
            }
        }

        trackTermination(event, status, notice = '', cleanup) {
            const { round, token, code, peerJoined, mode } = this;
            const current = () => this.round === round && this.token === token && this.code === code;
            const path = event ? '/api/rtc/send' : '/api/rtc/room/' + encodeURIComponent(code);
            const options = event
                ? { token, keepalive: true, body: { code, pairSeq: cleanup?.pairSeq ?? this.pairSeq, generation:this.link?.enabled ? 0 : undefined, message: { type: 'control', event:event==='pause' ? 'cancel' : event,
                    ...(event==='pause' ? {pausedTransferId:this.flow.id} : {}),
                    ...(this.flow && event === 'received' ? {transferId:this.flow.id,outcome:this.expectedOutcome()} : {}) } } }
                : { token, keepalive: true, method: 'DELETE' };
            const report = (hint, failed = false) => {
                if (!current()) return;
                const buttons = [{ label: '关闭', action: 'close' }];
                if (failed) {
                    this.retryTermination = run;
                    buttons.unshift({ label: '重试结束会话', action: 'retry-end', primary: true });
                    if (!this.overlay && document.body.append) this.createOverlay('结束状态未确认');
                }
                if (!status || !this.overlay) this.toast(notice + hint, failed || notice ? 'error' : '');
                if (!status && !this.overlay && !failed) return;
                this.paint({ file: mode === 'send' ? this.file : this.incoming,
                    status: status || '本地已结束', hint: notice + hint, buttons });
            };
            const run = (background = false) => {
                // 延时回收仍以原凭据执行，只有原会话可以更新反馈或发起手动重试。
                if (!background && !current()) return;
                if (current()) this.retryTermination = null;
                if (!background) report('正在确认服务器状态。');
                const result = signalRequest(path, options, true, 5000, cleanup?.mayEnd).then(async reply => {
                    const receipt = options.body?.message;
                    if (receipt?.outcome && !(reply?.ok && reply.closed === true) && current()) {
                        const check = await signalRequest('/api/rtc/result',{token,body:{code,
                            pairSeq:options.body.pairSeq,generation:0,transferId:receipt.transferId}});
                        if (check.state === 'finished' && check.reason === 'received' && check.outcome === receipt.outcome)
                            return report('接收回执已核实。');
                        return report('本地操作已完成，对方是否收到回执仍未确认。',true);
                    }
                    if (reply?.unverified || (cleanup && reply?.status === 409)) {
                        return report('接收方状态已变化或未确认，已保留房间等待过期。');
                    }
                    if (background && ((reply?.ok && reply.closed === true) || reply?.status === 410)) return;
                    if (reply?.ok && reply.closed === true) report('直连会话已结束，取件码不可重复使用。');
                    else if (reply?.status === 410) report('直连会话已结束，本次信令送达情况未知。');
                    else report('服务器结束状态未确认。' + (mode === 'send' && !peerJoined
                        ? '旧码可能仍可加入，请勿继续分享。'
                        : '接收席位可能仍被占用，对方离开后旧码可能重新开放。') + '请联网后重试。', true);
                });
                if (current()) this.termination = result;
                return result;
            };
            if (cleanup) setTimeout(() => run(true), 60000);
            else return run();
        }

        sendControl(event, extra = {}, binding) {
            return this.sendSignal({ type: 'control', event, ...extra }, binding);
        }

        async handleOffer(message) {
            if (this.pc || this.mode !== 'receive') return;
            const link = this.link;
            if (link && (!await this.connectionReady(link) || link !== this.link || link.stopped || this.closed)) return;
            this.createPeer(true);
            return this.answerOffer(message, this.pc);
        }

        async answerOffer(message, pc) {
            await pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
            if (pc !== this.pc || this.closed) return;
            this.remoteDescriptionSet = true;
            await this.flushCandidates();
            if (pc !== this.pc || this.closed) return;
            const answer = await pc.createAnswer();
            if (pc !== this.pc || this.closed) return;
            this.mark('sdp');
            await pc.setLocalDescription(answer);
            if (pc !== this.pc || this.closed) return;
            if (this.link) this.link.negotiating = false;
            this.sendSignal({ type: 'answer', sdp: this.pc.localDescription.sdp });
            this.startIceTimer();
        }

        async handleAnswer(message) {
            if (!this.pc || this.remoteDescriptionSet) return;
            const pc = this.pc;
            await pc.setRemoteDescription({ type: 'answer', sdp: message.sdp });
            if (pc !== this.pc || this.closed) return;
            this.remoteDescriptionSet = true;
            if (this.link) this.link.negotiating = false;
            await this.flushCandidates();
        }

        async handleCandidate(message) {
            // 候选可能比 offer/answer 先到：先存着，等远端描述就绪再补。
            if (!this.pc || !this.remoteDescriptionSet) {
                if (this.pendingCandidates.length >= 400) throw Error('候选过多');
                this.pendingCandidates.push(message.candidate);
                return;
            }
            if (!message.candidate) return;
            await this.applyCandidate(this.pc,message.candidate);
        }

        async applyCandidate(pc,candidate) {
            try { await pc.addIceCandidate(candidate); }
            catch {
                if (this.trace && pc === this.pc) this.trace.ice.addErrors++;
            }
        }

        async flushCandidates() {
            const pc = this.pc;
            const pending = this.pendingCandidates;
            this.pendingCandidates = [];
            for (const candidate of pending) {
                if (pc !== this.pc || this.closed) return;
                if (!candidate) continue;
                await this.applyCandidate(pc,candidate);
            }
        }

        handleControl(message) {
            if (this.closed) return;
            const event = message.event;
            if (event === 'peer-joined') return this.onPeerJoined(message.seq,message);
            if (event === 'peer-left') return this.onPeerLeft();
            if (event === 'cancelled') return this.onRoomGone(Object.assign(new Error('会话已取消'), { status: 410 }));
            if (event === 'expired') return this.onRoomGone(Object.assign(new Error('取件码已过期'), { status: 410 }));
            if (event === 'overflow') return this.onRoomGone(Object.assign(new Error('信令过多，会话已结束'), { status: 410 }));
            if (event === 'relay-pending' && this.mode === 'receive') {
                // 发送方关闭 DataChannel 也会触发 onclose/onConnectionFailed。
                // 记住中转已在路上，避免断线错误把「正在改用中转」覆盖掉。
                this.fallbackPending = true;
                clearTimeout(this.relayTimer);
                this.relayTimer = setTimeout(() => {
                    if (this.closed || !this.fallbackPending) return;
                    this.fallbackPending = false;
                    this.paint({
                        file: this.incoming, status: '等待中转码超时，请联系发送方手动分享。',
                        buttons: [{ label: '取消', action: 'cancel', danger: true }]
                    });
                }, 900000);
                this.paint({
                    file: this.incoming,
                    status: '直连不可用，发送方正在改用服务器中转…',
                    warning: '请保持页面打开，正在等待中转取件码。',
                    buttons: [{ label: '取消', action: 'cancel', danger: true }]
                });
                return;
            }
            if (event === 'relay' && this.mode === 'receive' && message.code) {
                this.toast('发送方已改用服务器中转，正在打开取件页');
                this.close({ keepRoom: true, silent: true });
                if (this.options.onRelay) return this.options.onRelay(message.code);
                window.location.assign('/f/' + encodeURIComponent(message.code));
                return;
            }
            if (event === 'start' && this.mode === 'receive') {
                if (this.link?.fixed) return;
                if (!this.finished) {
                    this.paint({
                        file: this.incoming,
                        status: '正在接收文件…',
                        warning: '传输期间请不要关闭或刷新页面。',
                        progress: true,
                        save: true,
                        buttons: [{ label: '取消', action: 'cancel', danger: true }]
                    });
                }
                return;
            }
            if (event === 'file-received' && this.mode === 'send') {
                const batch = this.link?.batch, f = this.flow;
                if (!batch || !this.owns(f) || f.phase !== 'receipt' || message.index !== batch.index ||
                    message.transferId !== f.id || message.outcome !== this.expectedOutcome() ||
                    message.pairSeq !== this.pairSeq || message.generation !== 0) return;
                return this.advanceBatch(f);
            }
            if (event === 'received' && this.mode === 'send' && !this.finished) {
                if (this.link?.batch && this.moreInBatch()) return;
                if (this.independentRelay) return this.onRoomGone();
                if (this.link?.fixed && (this.flow?.phase !== 'receipt' || message.transferId !== this.flow.id ||
                    message.outcome !== this.expectedOutcome() || message.pairSeq !== this.pairSeq || message.generation !== 0)) return;
                this.mark('receipt');
                this.confirmRelayReceipt?.();
                this.finished = true;
                this.transferring = false;
                this.clearIceTimer();
                this.stopStats();
                this.closePeer();
                this.releaseWakeLock();
                this.transferActive(false);
                const next = this.hasNextFile() && !this.fallbackActive;
                if (this.fallbackActive && !this.overlay) this.toast('接收方已确认接收，已停止本次中转流程');
                this.paint({
                    file: this.file,
                    status: message.outcome === 'disk_closed' ? '接收方报告文件已写入并关闭'
                        : message.outcome === 'download_requested' ? '接收方已发起浏览器下载' : '接收方已确认接收',
                    buttons: next ? [{label:'下一个文件',action:'next-file',primary:true},{label:'结束队列',action:'close'}]
                        : [{ label: '关闭', action: 'close', primary: true }]
                });
                if (next) return;
                // 服务端已关闭房间，延时只用于展示成功提示。
                const { token, round } = this;
                setTimeout(() => {
                    if (this.token === token && this.round === round && this.finished) this.close({ keepRoom: true });
                }, 1500);
            }
        }

        hasNextFile() {
            const queue = this.options?.queue;
            return this.mode === 'send' && queue && queue.index + 1 < queue.files.length;
        }

        // 待重试的队列独立于已关闭的房间，不能沿用其令牌或接收回执。
        parkQueue(options, reason, delay = 0) {
            const queue = options.queue;
            this.pendingQueue = {options, until:Date.now() + (Number.isFinite(delay) ? delay : 0)};
            this.closed = true;
            this.active = true;
            this.mode = 'send';
            this.file = queue.files[queue.index];
            this.options = options;
            this.createOverlay('发送队列');
            this.paint({file:this.file, status:reason,
                warning:delay > 0 ? '队列已保留，请在 ' + Math.ceil(delay/1000) + ' 秒后重试。' : '队列已保留。重试需要重新配对。',
                buttons:[{label:'重试当前文件',action:'queue-retry',primary:true},
                    ...(this.hasNextFile() ? [{label:'跳过当前文件',action:'queue-skip'}] : []),
                    {label:'结束队列',action:'close'}]});
        }

        async nextFile(action) {
            const parked = this.pendingQueue;
            if (this.opening || this.fallbackActive) return;
            if (action === 'next-file') {
                if (parked || !this.finished || !this.hasNextFile()) return;
            } else {
                if (!parked || (action === 'queue-skip' && !this.hasNextFile())) return;
                const wait = parked.until - Date.now();
                if (wait > 0) return this.toast('请在 ' + Math.ceil(wait/1000) + ' 秒后重试');
            }
            const {queue, ...options} = parked?.options || this.options;
            const index = queue.index + (action === 'queue-retry' ? 0 : 1);
            this.close({keepRoom:true});
            const result = await this.share(queue.files[index], {...options, queue:{...queue,index}});
            if (!result.ok) this.toast('队列已停止，请重新选择剩余文件', 'error');
        }

        get independentRelay() {
            return this.mode === 'send' && this.fallbackActive && !this.peerJoined;
        }

        onPeerLeft() {
            if (this.flow?.phase === 'receipt') {
                // The server cleared the original peer. Never reuse this transfer for a replacement.
                this.reader = null;
                this.flow.detached = true;
                return this.verifyResult(this.flow);
            }
            // 独立中转忽略迟到的加入和离开。服务端清队列后可能只剩离开标记。
            if (this.mode !== 'send' || this.independentRelay) return;
            this.markRelayDeparture?.();
            this.link = null;
            this.round++;
            this.releaseWakeLock();
            if (this.fallbackActive && !this.overlay) this.createOverlay('实时传文件');
            this.fallbackActive = false;
            this.stopStats();
            this.releaseReceiveResources();
            this.resetPeer();
            this.peerJoined = false;
            this.pairSeq = undefined;
            this.started = false;
            this.finished = false;
            this.sentBytes = 0;
            this.transferring = false;
            this.transferActive(false);
            this.renderWaiting();
        }

        // ---------- WebRTC ----------

        canRestart() {
            const link = this.link;
            return link?.restartable && !link.restarted && !link.opened && !link.stopped &&
                link.binding.matches() && !this.closed && !this.fallbackActive && !this.fallbackPending &&
                this.remoteDescriptionSet && this.pc?.signalingState === 'stable' &&
                this.dc?.readyState !== 'open' && !this.started;
        }

        beginRestart() {
            const link = this.link;
            // 原轮本地候选可能在 createOffer 等待期间才触发事件。
            link.previousUfrag = /^a=ice-ufrag:(\S+)/m.exec(this.pc.localDescription?.sdp || '')?.[1];
            link.restarted = link.negotiating = true;
            link.waitingRestart = false;
            link.retried = null;
            this.mark('restart');
            this.remoteDescriptionSet = false;
            this.pendingCandidates = link.restartCandidates || [];
            delete link.restartCandidates;
            this.clearIceTimer();
            this.startIceTimer('prepare');
        }

        iceFailed(reason) {
            const link = this.link;
            if (link?.negotiating || link?.waitingRestart) return;
            if (this.connectPhase === 'channel') return this.onConnectionFailed(reason);
            if (!this.canRestart()) return this.onConnectionFailed(reason, !!link?.opened);
            // 只有发送端创建新 offer。接收端为另一端的首轮检查保留时间。
            if (this.mode === 'receive') {
                link.waitingRestart = true;
                this.clearIceTimer();
                this.startIceTimer('restartWait');
                return;
            }
            const pc = this.pc;
            this.beginRestart();
            this.restartOffer(pc,link).catch(() => {
                if (pc === this.pc && link === this.link && !link.opened && !link.stopped)
                    this.onConnectionFailed('重新建立直连失败');
            });
        }

        async restartOffer(pc,link) {
            const current = () => pc === this.pc && link === this.link && !link.opened &&
                !link.stopped && !this.closed && link.binding.matches();
            const offer = await pc.createOffer({iceRestart:true});
            if (!current()) return;
            await pc.setLocalDescription(offer);
            if (!current()) return;
            this.sendSignal({type:'offer',sdp:pc.localDescription.sdp},link.binding);
            this.startIceTimer();
        }

        createPeer(isReceiver) {
            this.closePeer();
            const pc = new RTCPeerConnection({
                iceServers: this.config.iceServers || [],
                iceTransportPolicy: 'all',
                bundlePolicy: 'max-bundle',
                // 提前收集少量候选，缩短拿到 offer 之后的建连时间。
                iceCandidatePoolSize: 2
            });
            this.pc = pc;
            this.mark('config');
            const binding = this.signalBinding();
            pc.onicecandidateerror = event => {
                if (pc !== this.pc || this.closed || !this.trace) return;
                const errors = this.trace.ice.serverErrors;
                if (errors.length >= 16) return;
                const index = this.config.iceServers?.findIndex(s=>s.urls === event.url) ?? -1;
                errors.push({index,code:Number.isInteger(event.errorCode) ? event.errorCode : 0,
                    family:addressFamily(event.address)});
            };
            const pendingIce = new Set();
            pc.onicecandidate = async event => {
                if (pc !== this.pc || this.closed) return;
                if (this.link?.restarted) {
                    if (!event.candidate || this.link.opened) return;
                    const fragment = event.candidate.usernameFragment ||
                        /\bufrag\s+(\S+)/.exec(event.candidate.candidate)?.[1];
                    if (fragment && fragment === this.link.previousUfrag) return;
                }
                if (!event.candidate && this.link?.enabled) return;
                if (this.link?.strict && event.candidate?.type === 'relay') return this.onConnectionFailed('仅直连禁止中继');
                if (event.candidate) this.mark('candidate');
                const message = {type:'candidate', candidate:event.candidate?.toJSON() ?? null};
                const link = this.link;
                if (!link || link.enabled) return this.sendSignal(message,binding);
                // 兼容请求并发投递，结束标记必须排在实际候选及其补发之后。
                if (!message.candidate?.candidate) {
                    const restarted = link.restarted;
                    if (pendingIce.size) await Promise.allSettled(pendingIce);
                    if (pc !== this.pc || link !== this.link || restarted !== link.restarted ||
                        link.stopped || link.opened || this.fallbackPending || this.fallbackActive) return;
                    return this.sendSignal(message,binding);
                }
                const job = this.sendSignal(message,binding);
                pendingIce.add(job);
                try { await job; } finally { pendingIce.delete(job); }
            };
            pc.oniceconnectionstatechange = () => {
                if (pc !== this.pc || this.closed) return;
                if (pc.iceConnectionState === 'failed') return this.iceFailed('直连失败，可能受网络或 NAT 限制');
                if (['connected','completed'].includes(pc.iceConnectionState)) {
                    this.mark('ice');
                    this.startIceTimer('channel');
                }
            };
            pc.onconnectionstatechange = () => {
                if (pc !== this.pc || this.closed) return;
                if (pc.connectionState === 'failed') this.iceFailed('直连失败，可能受网络或 NAT 限制');
                if (pc.connectionState === 'connected') this.startIceTimer('channel');
            };
            if (isReceiver) {
                pc.ondatachannel = event => {
                    if (pc !== this.pc || this.closed) return;
                    if (this.link?.enabled && (this.dc || event.channel.label !== 'pabu-file' ||
                        !event.channel.ordered || event.channel.maxRetransmits != null || event.channel.maxPacketLifeTime != null)) {
                        event.channel.close();
                        return this.onConnectionFailed('传输通道不匹配');
                    }
                    this.bindChannel(event.channel);
                };
            }
        }

        bindChannel(channel) {
            this.dc = channel;
            channel.binaryType = 'arraybuffer';
            channel.bufferedAmountLowThreshold = BUFFER_LOW;
            channel.onopen = () => { if (this.dc === channel) this.onChannelOpen(); };
            channel.onmessage = event => { if (this.dc === channel) this.onChannelMessage(event.data); };
            channel.onclose = () => {
                if (this.dc !== channel || this.closed || this.finished) return;
                if (this.flow?.phase === 'receipt') return this.verifyResult(this.flow);
                if (this.flow?.phase === 'drain') return;
                if (this.mode === 'send') {
                    this.onConnectionFailed('连接已断开，接收结果未确认');
                } else if (this.mode === 'receive') {
                    this.onConnectionFailed('连接已断开，请让发送方重新分享',true);
                }
            };
            channel.onerror = () => {};
        }

        async onChannelOpen() {
            if (this.link) {
                this.link.opened = true;
                this.link.negotiating = this.link.waitingRestart = false;
            }
            this.mark('open');
            this.clearIceTimer();
            const { pc, dc } = this;
            const sas = await deriveSas(pc).catch(() => '');
            if (this.closed || this.pc !== pc || this.dc !== dc) return;
            this.sas = sas;
            this.mark('verify');
            if (sas.length === SAS_LENGTH) this.startStats();
            if (sas.length !== SAS_LENGTH) return this.onConnectionFailed('无法生成确认码，请重新配对');
            if (this.link?.fixed) {
                this.transferActive(true);
                this.paint({file:this.mode==='send' ? this.file : this.incoming, verify:sas,
                    status:this.mode==='send' ? '等待接收方选择保存方式' : '等待传输准备',
                    buttons:[...(this.mode==='send' ? [{label:'改用服务器中转',action:'fallback'}] : []),
                        {label:'取消',action:'cancel',danger:true}]});
                try { this.openFixed(window.crypto.randomUUID()); }
                catch { this.onConnectionFailed('无法发送准备信息'); }
                return;
            }
            if (this.mode === 'send') {
                this.paint({
                    file: this.file,
                    code: this.code,
                    status: '直连已建立',
                    verify: this.sas,
                    hint: '与接收方核对这 4 位确认码，一致后再开始传输。',
                    warning: '传输期间请不要关闭或刷新页面。',
                    buttons: [
                        { label: '确认并开始传输', action: 'send', primary: true },
                        { label: '改用服务器中转', action: 'fallback' },
                        { label: '取消', action: 'cancel', danger: true }
                    ]
                });
            } else {
                this.paint({
                    file: this.incoming,
                    status: '直连已建立',
                    verify: this.sas,
                    hint: '与发送方核对这 4 位确认码，一致后等待发送方开始传输。',
                    warning: '传输期间请不要关闭或刷新页面。',
                    save: true,
                    buttons: [{ label: '取消', action: 'cancel', danger: true }]
                });
            }
        }

        async resumeFixed() {
            const f = this.flow;
            if (!f?.paused || !this.owns(f) || this.finished) return;
            if (f.checkAt != null) return;
            f.checkAt = performance.now();
            this.trace.suspendedMs += f.checkAt-f.freezeAt;
            if (f.phase === 'receipt') {
                const check = f.resumeCheck = {};
                await this.verifyResult(f);
                if (this.owns(f) && f.resumeCheck === check) {
                    this.trace.resumeCheckMs += performance.now()-f.checkAt;
                    f.checkAt = null;
                    f.paused = false;
                    f.release();
                }
                return;
            }
            const body = {code:this.code,pairSeq:this.pairSeq,generation:0,transferId:f.id};
            const check = f.resumeCheck = {};
            const current = () => this.owns(f) && f.paused && f.resumeCheck === check;
            const query = route => signalRequest('/api/rtc/'+route,{token:this.token,body});
            const preparing = ['manifest','approve','prepare','choice','ready','prefix'].includes(f.phase);
            let valid = true;
            if (preparing) {
                const ice = await query('ice');
                if (!current()) return;
                valid = ice.generation === 0 && ice.policy === this.link.policy;
            }
            // META may already be waiting behind the barrier. Verify its registration as well.
            if (valid && (!preparing || (this.mode === 'receive' && f.phase === 'ready' && f.backlog?.length))) {
                const result = await query('result');
                if (!current()) return;
                valid = result.state === 'pending';
            }
            this.trace.resumeCheckMs += performance.now()-f.checkAt;
            f.checkAt = null;
            if (!valid || f.dc.readyState !== 'open' || this.fingerprints() !== f.fingerprints) {
                return this.onConnectionFailed('恢复后无法确认本次传输，请重新配对');
            }
            if (f.progress != null) f.progress += performance.now()-f.suspendedAt;
            f.paused = false;
            f.release();
            f.wake?.();
            this.waitReason();
            if (f.pendingReady) this.readyFixed(f.pendingReady);
            const backlog = f.backlog || [];
            f.backlog = null;
            f.queuedBytes = 0;
            for (const data of backlog) {
                if (!this.owns(f) || this.finished) return;
                if (data.secondary) this.onChannelMessage(data.secondary,1);
                else this.onChannelMessage(data);
            }
            if (this.owns(f) && !this.finished && this.mode === 'receive' && f.mode === 'disk') {
                this.credit(f);
                this.pump(f);
            }
        }

        moreInBatch() {
            const batch = this.link?.batch;
            return !!batch && batch.index + 1 < batch.sizes.length;
        }

        // 每项独立的额度、摘要和回执。仅保留同一配对的通道及核准的清单。
        advanceBatch(f) {
            if (!this.owns(f) || !this.moreInBatch()) return;
            const batch = this.link.batch;
            batch.previous = f.id;
            batch.completed += f.size;
            batch.index++;
            this.stopFlow();
            this.clearSaveWait();
            this.releaseReceiveResources();
            this.sentBytes = this.receivedBytes = this.lastProgressAt = 0;
            this.beginFileMetrics();
            this.metaAccepted = this.finishing = this.started = this.transferring = false;
            this.expected = null;
            if (this.mode === 'send') {
                const queue = this.options.queue;
                this.file = queue.files[++queue.index];
            } else {
                this.incoming = {...batch.items[batch.index],type:'application/octet-stream'};
            }
            this.paint({file:this.mode==='send' ? this.file : this.incoming,verify:this.sas,
                status:'上一份已校验，等待下一份保存确认',buttons:[{label:'取消',action:'cancel'}]});
            try { this.openFixed(window.crypto.randomUUID()); }
            catch { this.onConnectionFailed('下一份文件准备失败'); }
        }

        async acknowledgeBatch(f) {
            const link = this.link;
            const message = {transferId:f.id,outcome:this.expectedOutcome()};
            // 对端可能先收到服务端通知，再轮到本页拿到 HTTP 响应。
            this.advanceBatch(f);
            const next = this.flow;
            const reply = await this.sendControl('received',message);
            if (link!==this.link || !this.owns(next) || next.phase!=='prepare' || reply?.ok) return;
            const result = await signalRequest('/api/rtc/result',{token:this.token,
                body:{code:this.code,pairSeq:this.pairSeq,generation:0,transferId:f.id}});
            if (this.owns(next) && next.phase==='prepare' && !(result.more && result.outcome===message.outcome))
                this.onConnectionFailed('上份文件已在本机处理，回执未确认，请双方核实后重新配对');
        }

        sendManifest() {
            const f = this.flow, batch = this.link?.batch;
            if (!this.owns(f) || f.phase !== 'manifest' || f.paused || !batch || this.mode !== 'send') return;
            if (f.fingerprints !== this.fingerprints()) return this.onConnectionFailed('配对已变更');
            try {
                this.sendFrame('prepare',{size:f.size,hash:HASH_VERSION,names:batch.items.map(item=>item.name)});
                f.phase = 'prepare';
                this.paint({file:this.file,verify:this.sas,status:'等待接收方确认清单并选择保存方式',
                    buttons:[{label:'取消',action:'cancel'}]});
            } catch { this.onConnectionFailed('清单发送失败，请重新配对'); }
        }

        openFixed(id) {
            const sender = this.mode === 'send', batch = this.link?.batch;
            const f = this.flow = {
                id:sender ? id : null, phase:'prepare', size:batch ? batch.sizes[batch.index] : this.room.size,
                freezeCount:0, written:0, limit:0, lastCredit:0, dc:this.dc, pc:this.pc, file:this.file,
                round:this.round, sas:this.sas,
                fingerprints:this.fingerprints()
            };
            if (sender) {
                f.hashOffered = !!window.crypto?.subtle?.digest;
                if (batch && !batch.index) {
                    const queue = this.options.queue;
                    const limit = this.resolveChunkSize();
                    if (limit < (queue.manifestBytes ?? MANIFEST_BYTES)) {
                        queue.manifestBytes = limit;
                        if (batchFiles(queue).length < batch.items.length)
                            return this.onConnectionFailed('通道容量较小，请重试以缩小批次');
                    }
                    f.phase = 'manifest';
                    this.paint({file:this.file,verify:this.sas,items:batch.items,status:'请核对确认码，确认后向对方发送文件清单',
                        buttons:[{label:'核码并发送清单',action:'manifest',primary:true},{label:'取消',action:'cancel'}]});
                } else this.sendFrame('prepare',{size:f.size,...(f.hashOffered ? {hash:HASH_VERSION} : {}),
                    ...(this.config?.dual && !batch && f.size >= 32*1024*1024 ? {trickle:1,adaptive:1} : {})});
            }
            if (this.earlyPrepare) {
                const early = this.earlyPrepare;
                this.earlyPrepare = null;
                this.onChannelMessage(early);
            }
        }

        fingerprints() {
            return [this.pc?.localDescription,this.pc?.remoteDescription]
                .map(d=>/^a=fingerprint:[^\r\n]+/m.exec(d?.sdp || '')?.[0]).join('|');
        }

        owns(f) {
            return !!f && this.flow === f && !f.stopped && !this.link?.stopped && !this.fallbackActive && !this.closed && this.round === f.round &&
                this.dc === f.dc && this.pc === f.pc && this.file === f.file && this.sas === f.sas;
        }

        encodeFrame(type, fields) {
            const text = JSON.stringify({type,transferId:this.flow.id,...fields});
            if (new TextEncoder().encode(text).length > this.resolveChunkSize()) throw Error('通道无法承载控制消息');
            return text;
        }

        sendFrame(type, fields) {
            this.dc.send(this.encodeFrame(type,fields));
        }

        showSaveChoices(f,diskOnly) {
            const saved = this.checkpoint;
            const match = saved && f.hashOffered && saved.size === f.size && saved.name === this.incoming.name;
            const cancel = {label:'取消',action:'cancel',danger:true};
            if (match) {
                this.paint({file:this.incoming, verify:this.sas, status:'请核对确认码与续传文件',
                    hint:'继续接收将使用上次选择的保存位置，校验已写入的内容后续传。丢弃进度后可重新选择保存方式。',
                    buttons:[
                        {label:'继续接收（已写入 ' + formatBytes(saved.offset) + '）', action:'resume-file', primary:true},
                        {label:'丢弃进度',action:'discard-file'}, cancel
                    ]});
                return;
            }
            this.paint({file:this.incoming,verify:this.sas,save:true,status:'请核对确认码并选择保存方式',
                warning:saved ? '选择新保存位置会丢弃上一份文件的续传进度。' : '',
                hint:diskOnly ? '此文件超过内存下载上限，请先选择保存位置。' : f.size > 64*1024*1024 ? '浏览器下载需容纳整个文件，建议保存到磁盘。' : '浏览器下载会在内存中组装整个文件。',
                buttons:[...(diskOnly ? [] : [{label:'使用浏览器下载',action:'download'}]),cancel]});
        }

        discardCheckpoint() {
            const saved = this.checkpoint;
            if (!saved) return;
            clearTimeout(saved.timer);
            this.checkpoint = null;
            saved.writable.abort().catch(()=>{});
        }

        keepCheckpoint() {
            const f = this.flow, writable = this.writable;
            if (this.mode !== 'receive' || !this.owns(f) || !['ready','body'].includes(f.phase) || f.mode !== 'disk' ||
                !writable?.truncate || !writable.seek || !f.saved || this.streamWriteError) return false;
            this.discardCheckpoint();
            const saved = this.checkpoint = {...f.saved, room:this.code, writable, name:this.incoming.name, size:f.size};
            this.writable = null;
            saved.timer = setTimeout(()=>{
                if (this.checkpoint !== saved) return;
                this.discardCheckpoint();
                if (this.owns(this.flow) && this.flow.phase === 'choice') {
                    this.showSaveChoices(this.flow,this.flow.size > this.config.maxFileBytes);
                }
                this.toast('续传进度已过期，请重新接收文件');
            }, 10 * 60 * 1000);
            return true;
        }

        async resumeFile() {
            const saved = this.checkpoint, f = this.flow;
            if (!this.owns(f) || f.phase !== 'choice' || !saved || this.savePickerPending ||
                !f.hashOffered || saved.name !== this.incoming.name || saved.size !== f.size) return;
            this.savePickerPending = true;
            try {
                // truncate 排在可能尚未完成的最后一次 write 后面。
                await saved.writable.truncate(saved.offset);
                if (!this.owns(f) || this.checkpoint !== saved) return;
                await saved.writable.seek(saved.offset);
                if (!this.owns(f) || this.checkpoint !== saved) return;
                clearTimeout(saved.timer);
                this.checkpoint = null;
                this.writable = saved.writable;
                this.streaming = true;
                f.saved = {offset:saved.offset, hash:saved.hash};
                this.readyFixed('disk');
            } catch {
                if (this.checkpoint === saved) this.discardCheckpoint();
                if (this.owns(f)) this.onConnectionFailed('无法恢复保存位置，请重新接收');
            } finally {
                if (this.flow === f) this.savePickerPending = false;
            }
        }

        canStripe(f) {
            return this.config?.dual === true && !this.link.batch && f.mode === 'disk' &&
                !!f.digest && !f.saved && !f.resume && f.size >= 32 * 1024 * 1024 &&
                this.resolveChunkSize() === CHUNK_SIZE;
        }

        lanePeer(poolSize) {
            return new RTCPeerConnection({
                iceCandidatePoolSize:poolSize,
                iceServers:(this.config.iceServers || []).filter(s=>/^stuns?:/i.test(s.urls))
            });
        }

        releasePool(f) {
            clearTimeout(f.poolTimer);
            f.pool?.close();
            f.pool = null;
        }

        prewarmLane(f) {
            // 本地预收集不发信令、不读文件，也不启动四秒协商计时。
            if (!f.trickle || !this.owns(f) || f.paused || f.pool) return;
            try {
                const pc = f.pool = this.lanePeer(1);
                f.poolTimer = setTimeout(()=>{
                    if (f.pool === pc) this.releasePool(f);
                },30000);
            } catch { /* 不支持候选池的浏览器在确认后正常建连。 */ }
        }

        closeLane(f) {
            this.releasePool(f);
            const lane = f.lane;
            if (!lane) return;
            f.lane = null;
            clearTimeout(lane.timer);
            lane.resolve(false);
            lane.pc?.close();
        }

        // 仅通过已核码的主通道交换第二个 DTLS 连接的描述。副通道不使用 TURN。
        openLane(f) {
            const lane = f.lane = {next:[0,CHUNK_SIZE],bytes:[0,0]};
            lane.ready = new Promise(resolve => { lane.resolve = resolve; });
            const current = () => this.owns(f) && f.lane === lane && !this.finished;
            const lost = lane.fail = () => {
                if (!current() || lane.failed) return;
                if (this.mode === 'receive' && !lane.accepted && !f.paused) {
                    try { this.sendFrame('stripe-decline',{}); } catch { /* 发送方仍有超时回退。 */ }
                }
                lane.failed = true;
                lane.resolve(false);
                if (lane.active && f.phase === 'body' &&
                    (this.mode === 'send' || lane.next[1] < f.size))
                    this.onConnectionFailed('并行连接中断，请重新配对',true);
            };
            lane.arm = () => {
                lane.timer = setTimeout(() => {
                    if (current() && !lane.active) lost();
                },4000);
            };
            if (this.mode === 'receive') lane.arm();
            try {
                clearTimeout(f.poolTimer);
                const pc = lane.pc = f.pool || this.lanePeer(0);
                f.pool = null;
                if (f.trickle) {
                    let count = 0;
                    pc.onicecandidate = ({candidate}) => {
                        if (!current() || !lane.signaled || lane.failed || lane.accepted || f.paused ||
                            !candidate?.candidate || candidate.type === 'relay' || count >= 32) return;
                        try {
                            const frame = this.encodeFrame('stripe-ice',{candidate:candidate.candidate});
                            if (new TextEncoder().encode(frame).length > 2048) return;
                            f.dc.send(frame);
                            count++;
                        } catch { lost(); }
                    };
                }
                const dc = lane.dc = pc.createDataChannel('pabu-stripe-1',{ordered:true,negotiated:true,id:0});
                dc.binaryType = 'arraybuffer';
                dc.bufferedAmountLowThreshold = BUFFER_LOW;
                dc.onclose = dc.onerror = lost;
                pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') lost(); };
                dc.onopen = () => {
                    if (!current() || lane.failed) return;
                    if (pc.sctp?.maxMessageSize > 0 && pc.sctp.maxMessageSize < CHUNK_SIZE) return lost();
                    if (this.mode === 'receive') {
                        lane.accepted = true;
                        clearTimeout(lane.timer);
                        try { dc.send(f.id); } catch { lost(); }
                    }
                };
                dc.onmessage = ({data}) => {
                    if (!current()) return;
                    if (this.mode === 'send') {
                        if (data !== f.id || lane.accepted) return lost();
                        lane.accepted = true;
                        lane.resolve(true);
                    } else if (lane.accepted && typeof data !== 'string') {
                        this.onChannelMessage(data,1);
                    } else lost();
                };
            } catch { lost(); }
            return lane;
        }

        async prepareOffer(f,lane) {
            const offer = await lane.pc.createOffer();
            if (this.owns(f) && f.lane === lane && !lane.failed) await lane.pc.setLocalDescription(offer);
        }

        async describeLane(f,lane,offer) {
            const pc = lane.pc;
            const valid = () => this.owns(f) && f.lane === lane && !lane.failed;
            try {
                if (!valid()) return;
                if (offer === undefined) {
                    await (lane.offer || this.prepareOffer(f,lane));
                } else {
                    lane.remote = this.remoteLane(pc,'offer',offer);
                    await lane.remote;
                    if (!valid()) return;
                    const answer = await pc.createAnswer();
                    if (!valid()) return;
                    await pc.setLocalDescription(answer);
                }
                // 旧端只接收一次描述。新版先发含已有候选的 SDP，再增量传递新候选。
                for (let i=0; !f.trickle && valid() && i<20 && pc.iceGatheringState!=='complete'; i++) await delay(25);
                if (!valid() || f.paused) throw Error();
                this.sendFrame(offer === undefined ? 'stripe-offer' : 'stripe-answer',{sdp:pc.localDescription.sdp});
                lane.signaled = true;
            } catch {
                if (valid()) lane.fail();
            }
        }

        remoteLane(pc,type,sdp) {
            if (typeof sdp !== 'string' || (sdp.match(/^m=/gm)||[]).length !== 1 ||
                !/^m=application /m.test(sdp) || /\btyp relay\b/i.test(sdp)) throw Error('副连接描述无效');
            return pc.setRemoteDescription({type,sdp});
        }

        async startStripes(f) {
            const lane = f.lane || this.openLane(f);
            lane.arm();
            this.describeLane(f,lane);
            const ready = await lane.ready;
            while (this.owns(f) && f.paused) await f.barrier;
            if (!this.owns(f) || f.lane !== lane) return;
            clearTimeout(lane.timer);
            if (this.fingerprints() !== f.fingerprints) throw Error('配对已变更');
            if (!ready || lane.failed || lane.dc.readyState !== 'open') {
                this.closeLane(f);
                if (!f.adaptive) this.sendFrame('stripe-single',{});
                return;
            }
            if (f.adaptive) {
                lane.join = true;
                return;
            }
            this.trace.stripeBytes = lane.bytes;
            lane.active = true;
            this.sendFrame('stripe-start',{});
        }

        // 主路上的切换帧与前缀同序。只在偶数片前同步提交，不能在 permit 等待中换通道。
        joinLane(f) {
            const lane = f.lane;
            if (!lane?.join || lane.failed || this.sentBytes % (2*CHUNK_SIZE) ||
                f.size-this.sentBytes < 2*CHUNK_SIZE || lane.dc.readyState !== 'open') return;
            if (this.fingerprints() !== f.fingerprints) throw Error('配对已变更');
            this.sendFrame('stripe-start',{offset:this.sentBytes});
            lane.join = false;
            lane.active = true;
            lane.bytes[0] = this.sentBytes;
            this.trace.stripeOffset = this.sentBytes;
            this.trace.stripeBytes = lane.bytes;
        }

        // 按接收片间隔采样，避免把均匀的低带宽误判成反复停顿。
        observeDelivery(f,now) {
            if (f.requestLane) return;
            if (f.deliveryEpoch !== f.freezeCount) {
                f.deliveryEpoch = f.freezeCount;
                f.sampleAfter = now+1000;
                f.delivery = null;
            }
            if (now < f.sampleAfter) return;
            const w = f.delivery;
            if (!w) {
                f.delivery = {start:now,last:now,count:0,largest:0,second:0};
                return;
            }
            const gap = now-w.last;
            w.last = now;
            w.count++;
            w.second = Math.max(w.second,Math.min(w.largest,gap));
            w.largest = Math.max(w.largest,gap);
            const ms = now-w.start;
            if (ms < 600 || w.count < 6) return;
            const ordinary = (ms-w.largest-w.second)/(w.count-2);
            f.requestLane = w.count*CHUNK_SIZE/ms < 5*1024 && w.second > Math.max(18,ordinary*2);
            f.delivery = null;
        }

        // 用写入确认估算每毫秒可发字节，保留探速空间，停顿后不积攒突发额度。
        samplePace(f,now) {
            const w = f.pacing;
            if (!w || w.epoch !== f.freezeCount) {
                f.pacing = {start:now,base:f.written,epoch:f.freezeCount,next:now,rate:0,
                    feedback:now,window:192*1024};
                return;
            }
            w.feedback = now;
            if (w.latency === undefined) {
                w.latency = Math.max(10,now-w.start);
                w.start = now;
                w.base = f.written;
                // 高时延链路允许多批在途，避免启动小窗口限制带宽探测。
                if (w.latency > 70) w.window = DISK_BUDGET;
                return;
            }
            const elapsed = now-w.start;
            if (elapsed < 160) return;
            const rate = (f.written-w.base)/elapsed;
            w.rate = rate >= 16384 ? 0 : Math.max(4096,rate*1.5);
            w.window = w.rate ? Math.min(DISK_BUDGET,Math.max(192*1024,w.rate*(w.latency+40))) : DISK_BUDGET;
            w.start = now;
            w.base = f.written;
        }

        readyFixed(mode) {
            const f = this.flow;
            if (!this.owns(f) || this.mode !== 'receive' || f.phase !== 'choice' ||
                (mode !== 'disk' && f.size > this.config?.maxFileBytes) ||
                (mode === 'disk' ? !this.writable : this.savePickerPending || this.streaming)) return;
            try {
                if (f.paused) {
                    f.pendingReady = mode;
                    return;
                }
                f.pendingReady = null;
                f.mode = mode;
                if (f.hashOffered) f.digest = new FileDigest();
                const offset = f.saved?.offset || 0;
                if (offset) {
                    f.digest.buffer.set(f.saved.hash);
                    f.digest.offset = this.receivedBytes = f.written = f.lastCredit = offset;
                }
                f.limit = mode === 'disk' ? Math.min(f.size, offset + DISK_BUDGET) : f.size;
                if (mode === 'disk') f.ring = new Uint8Array(Math.min(f.size, DISK_BUDGET));
                f.stripes = this.canStripe(f);
                f.trickle = f.stripes && f.fastOffer;
                f.adaptive = f.trickle && f.adaptive;
                this.prewarmLane(f);
                this.sendFrame('ready',{mode,limit:f.limit,...(f.stripes ? {stripes:1} : {}),...(f.trickle ? {trickle:1} : {}),...(f.adaptive ? {adaptive:1} : {}),...(f.digest ? {hash:HASH_VERSION,offset} : {})});
                f.lastFeedbackAt = performance.now();
                this.mark('ready');
                f.phase = 'ready';
                this.paint({file:this.incoming,verify:this.sas,status:'已准备接收，等待发送方确认',
                    buttons:[{label:'取消',action:'cancel',danger:true}]});
            } catch { this.onConnectionFailed('接收准备失败，请重新配对'); }
        }

        fixedMessage(data,side=0) {
            const f = this.flow;
            const text = typeof data === 'string';
            const m = text ? JSON.parse(data) : null;
            if (!f && this.mode === 'receive' && m?.type === 'prepare' && !this.earlyPrepare) {
                this.earlyPrepare = data;
                return;
            }
            const invalid = () => { throw Error('文件传输顺序、长度或额度无效'); };
            if (!this.owns(f)) return invalid();
            if (m?.type === 'meta' && this.fingerprints() !== f.fingerprints) return invalid();
            const frameBytes = text ? new TextEncoder().encode(data).length : 0;
            if (text && (!m || frameBytes > this.resolveChunkSize())) return invalid();
            if (this.mode === 'send' && m?.type==='credit' && this.link.batch?.previous &&
                m.transferId === this.link.batch.previous) return;
            if (f.paused) {
                // DataChannel stays ordered. Keep only the outstanding grant, never advance W or R.
                const backlog = f.backlog ??= [];
                if (backlog.length >= 32768) return invalid();
                if (!text) {
                    if (this.mode !== 'receive' || !data?.byteLength || data.byteLength > this.resolveChunkSize()) return invalid();
                    f.queuedBytes = (f.queuedBytes || 0)+data.byteLength;
                    if (this.receivedBytes+f.queuedBytes+(f.lane?.earlyBytes || 0) > f.limit) return invalid();
                } else {
                    // 兼容上一版已发出的长清单，仅首项的第一帧可使用旧额度。
                    const manifest = this.mode === 'receive' && f.phase === 'prepare' &&
                        this.link.batch?.index === 0 && !backlog.length && m.type === 'prepare';
                    if (f.trickle && m.type === 'stripe-ice') {
                        if ((f.queuedIce = (f.queuedIce || 0)+1) > 32 || frameBytes > 2048) return invalid();
                        backlog.push(data);
                        return;
                    }
                    const setup = f.stripes && ['stripe-offer','stripe-answer','stripe-single','stripe-start','stripe-decline'].includes(m.type);
                    if (setup && (f.queuedSetup = (f.queuedSetup || 0)+1) > 2) return invalid();
                    if (!setup && (frameBytes > (manifest ? LEGACY_MANIFEST_BYTES : MANIFEST_BYTES) ||
                        (this.mode === 'receive' && backlog.length > 0 && m.type !== 'done'))) return invalid();
                }
                backlog.push(side ? {secondary:data} : data);
                return;
            }
            if (this.mode === 'receive' && f.phase === 'prepare') {
                if (m?.type !== 'prepare' || typeof m.transferId !== 'string' || !/^[\w-]{16,64}$/.test(m.transferId) ||
                    m.size !== f.size || !Number.isSafeInteger(f.size) || f.size <= 0 || !(f.size <= this.config.maxFileBytes || f.size <= this.config.maxDiskBytes)) return invalid();
                f.hashOffered = m.hash === HASH_VERSION && !!window.crypto?.subtle?.digest;
                f.id = m.transferId;
                f.fastOffer = m.trickle === 1;
                f.adaptive = m.adaptive === 1;
                const batch = this.link.batch;
                if (batch && !f.hashOffered) return invalid();
                if (batch && !batch.index) {
                    if (!Array.isArray(m.names) || m.names.length!==batch.sizes.length ||
                        m.names.some(name=>typeof name!=='string' || !name || name.length>200 || /[\\/\u0000-\u001f\u007f]/.test(name))) return invalid();
                    batch.items = m.names.map((name,i)=>({name:i===0 ? this.incoming.name : name,size:batch.sizes[i]}));
                    f.phase = 'approve';
                    this.paint({verify:this.sas,items:batch.items,status:'核对确认码和文件清单，逐份选择保存方式',
                        buttons:[{label:'确认接收本批',action:'approve',primary:true},{label:'取消',action:'cancel'}]});
                    return;
                }
                if (m.names !== undefined) return invalid();
                f.phase = 'choice';
                const diskOnly = f.size > this.config.maxFileBytes;
                this.showSaveChoices(f,diskOnly);
                return;
            }
            if (text && m.transferId !== f.id) return invalid();
            if (m?.type === 'stripe-ice' && f.trickle && f.phase === 'body') {
                const lane = f.lane;
                if (!lane || lane.failed || lane.accepted) return;
                const candidate = m.candidate;
                if (!lane.remote || (lane.receivedIce = (lane.receivedIce || 0)+1) > 32 ||
                    frameBytes > 2048 || typeof candidate !== 'string' || !/^candidate:/.test(candidate) ||
                    /[\r\n]|\btyp\s+relay\b/i.test(candidate)) return invalid();
                lane.remote.then(()=>{
                    if (this.owns(f) && f.lane === lane && !lane.failed && !lane.accepted)
                        return lane.pc.addIceCandidate({candidate,sdpMLineIndex:0});
                }).catch(()=>{ /* 其他候选仍可成功，统一由协商超时兜底。 */ });
                return;
            }
            if (this.mode === 'send') {
                if (f.adaptive && f.phase === 'receipt' && !f.lane &&
                    ['stripe-answer','stripe-decline','stripe-ice'].includes(m?.type)) return;
                if (f.stripes && f.phase === 'body' && m?.type === 'stripe-decline') {
                    if (f.lane?.active) return invalid();
                    f.lane?.resolve(false);
                    return;
                }
                if (f.stripes && f.phase === 'body' && m?.type === 'stripe-answer') {
                    const lane = f.lane;
                    if (!lane) return; // 单连接回退后迟到的应答。
                    if (lane.answered || lane.active) return invalid();
                    lane.answered = true;
                    try {
                        lane.remote = this.remoteLane(lane.pc,'answer',m.sdp);
                        lane.remote.catch(()=>lane.resolve(false));
                    } catch { lane.resolve(false); }
                    return;
                }
                if (f.phase === 'prepare' && m?.type === 'ready') {
                    const resume = m.offset ?? 0;
                    if (m.hash !== undefined && (!f.hashOffered || m.hash !== HASH_VERSION)) return invalid();
                    if (!Number.isSafeInteger(resume) || resume < 0 || resume >= f.size || resume % HASH_BLOCK ||
                        (resume && (!m.hash || m.mode !== 'disk'))) return invalid();
                    if (this.link.batch && !m.hash) return invalid();
                    if (m.hash) f.digest = senderDigest(f.file);
                    f.resume = resume;
                    f.written = resume;
                    if ((m.mode !== 'disk' && f.size > this.config?.maxFileBytes) || !['disk','download'].includes(m.mode) ||
                        m.limit !== (m.mode === 'disk' ? Math.min(f.size,resume+DISK_BUDGET) : f.size)) return invalid();
                    this.mark('ready');
                    f.mode = m.mode;
                    f.stripes = m.stripes === 1 && this.canStripe(f);
                    f.trickle = f.stripes && m.trickle === 1;
                    f.adaptive = f.trickle && m.adaptive === 1;
                    this.prewarmLane(f);
                    f.limit = m.limit;
                    f.phase = 'ready';
                    if (this.link.batch?.index && !resume) return this.sendFixed(f);
                    this.paint({file:this.file,verify:this.sas,status:resume ? '接收方申请从 ' + formatBytes(resume) + ' 续传，请核对确认码' : '接收方已准备，请核对确认码',
                        buttons:[{label:this.link.batch ? '确认并发送本批' : '确认并开始传输',action:'send',primary:true},
                            {label:'改用服务器中转',action:'fallback'},{label:'取消',action:'cancel',danger:true}]});
                    return;
                }
                if (!['body','receipt'].includes(f.phase) || f.mode !== 'disk' || m?.type !== 'credit' ||
                    !Number.isSafeInteger(m.written) || m.written < f.written || m.written > this.sentBytes ||
                    (f.lane?.active && m.written !== f.size && m.written % CHUNK_SIZE !== 0) ||
                    m.limit !== Math.min(f.size,m.written+DISK_BUDGET)) return invalid();
                if (m.written > f.written) {
                    f.written = m.written;
                    f.limit = m.limit;
                    f.progress = performance.now();
                    if (f.pacing) this.samplePace(f,f.progress);
                    if (f.adaptive && m.requestLane === 1 && !f.attempted && f.phase === 'body' &&
                        f.size-this.sentBytes >= DISK_BUDGET) {
                        f.attempted = true;
                        this.startStripes(f).catch(()=>{
                            if (this.owns(f)) this.onConnectionFailed('并行连接身份已变化，请重新配对',true);
                        });
                    }
                    if (this.sentBytes - f.written <= DISK_PACE_BYTES) f.paceUntil = f.progress + DISK_PACE_MS;
                    f.wake?.();
                }
                return;
            }
            if (f.phase === 'ready' && m?.type === 'meta' && m.size === f.size) {
                if (f.saved && (m.offset !== f.saved.offset || m.prefix !== f.digest.hex())) {
                    return this.onConnectionFailed('已写入内容与发送文件不匹配，已停止续传',true);
                }
                f.phase = 'body';
                if (m.stripes !== undefined && (!f.stripes || m.stripes !== 1)) return invalid();
                f.negotiating = m.stripes === 1;
                f.trickle = f.trickle && f.negotiating && m.trickle === 1;
                f.adaptive = f.trickle && f.adaptive && m.adaptive === 1;
                if (!f.trickle) this.releasePool(f);
                f.metaAt = performance.now();
                this.expected = f.size;
                this.metaAccepted = this.transferring = true;
                this.transferActive(true);
                this.requestWakeLock();
                this.watchProgress(f);
                this.paint({file:this.incoming,status:'正在接收文件…',progress:true,
                    warning:'传输期间请不要关闭或刷新页面。',buttons:[
                        ...(f.digest && f.size > HASH_BLOCK && this.writable?.truncate && this.writable.seek ?
                            [{label:'暂停并保留进度',action:'pause-file'}] : []),
                        {label:'取消',action:'cancel',danger:true}]});
                return;
            }
            if (m?.type === 'done' && f.phase === 'drain') return;
            if (f.phase !== 'body') return invalid();
            if (text) {
                if (f.negotiating) {
                    if (m.type === 'stripe-offer' && !f.lane && typeof m.sdp === 'string') {
                        this.describeLane(f,this.openLane(f),m.sdp);
                        return;
                    }
                    if (m.type === 'stripe-single' && !f.lane?.bytes[1] && !f.lane?.earlyBytes) this.closeLane(f);
                    else if (m.type === 'stripe-start' && f.lane?.accepted && !f.lane.failed) {
                        if (f.adaptive) {
                            const offset = this.receivedBytes;
                            if (m.offset !== offset || offset % (2*CHUNK_SIZE) || offset+2*CHUNK_SIZE > f.size) return invalid();
                            f.lane.next = [offset,offset+CHUNK_SIZE];
                            f.lane.bytes[0] = offset;
                            this.trace.stripeOffset = offset;
                        }
                        this.trace.stripeBytes = f.lane.bytes;
                        f.lane.active = true;
                    } else return invalid();
                    f.negotiating = false;
                    if (f.lane?.early) {
                        const early = f.lane.early;
                        f.lane.early = null;
                        f.lane.earlyBytes = 0;
                        for (const part of early) this.fixedMessage(part,1);
                    }
                    return;
                }
                if (m.type !== 'done' || this.receivedBytes !== f.size) return invalid();
                if (f.digest && (typeof m.digest !== 'string' || !/^[a-f0-9]{64}$/.test(m.digest))) return invalid();
                f.expectedHash = m.digest;
                f.phase = 'drain';
                if (f.mode === 'download' || f.written === f.size) this.finishReceive();
                return;
            }
            const chunk = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer,data.byteOffset,data.byteLength) : new Uint8Array(data);
            const n = chunk.byteLength;
            // 协商期间主路仍按单路写入。抢先到达的副片暂存于原有接收额度内。
            const pending = f.adaptive && f.negotiating;
            if (pending && side) {
                const joining = f.lane;
                if (!joining?.accepted || !n || n > CHUNK_SIZE || joining.early?.length >= DISK_BUDGET/CHUNK_SIZE ||
                    this.receivedBytes+(joining.earlyBytes || 0)+n > f.limit) return invalid();
                (joining.early ??= []).push(chunk);
                joining.earlyBytes = (joining.earlyBytes || 0)+n;
                return;
            }
            const lane = pending ? null : f.lane;
            if ((side && !lane?.accepted) || (!side && f.negotiating && !pending) ||
                (pending && (n !== Math.min(CHUNK_SIZE,f.size-this.receivedBytes) ||
                    this.receivedBytes+n+(f.lane?.earlyBytes || 0) > f.limit))) return invalid();
            const position = lane ? lane.next[side] : this.receivedBytes;
            if (!n || n > this.resolveChunkSize() || position+n > f.limit ||
                (lane && n !== Math.min(CHUNK_SIZE,f.size-position))) return invalid();
            if (pending && !f.lane) this.observeDelivery(f,performance.now());
            this.mark('first');
            if (f.mode === 'disk') {
                const offset = position % f.ring.length;
                const take = Math.min(n,f.ring.length-offset);
                f.ring.set(chunk.subarray(0,take),offset);
                if (take<n) f.ring.set(chunk.subarray(take));
            } else this.receivedChunks.push(chunk);
            this.noteChunk(n);
            if (lane) {
                // 两条可靠有序通道分别传偶数片与奇数片，只释放连续前缀。
                lane.bytes[side] += n;
                lane.next[side] += 2*CHUNK_SIZE;
                this.receivedBytes = Math.min(f.size,...lane.next);
            } else this.receivedBytes += n;
            f.progress = performance.now();
            if (this.receivedBytes === f.size) this.mark('full');
            if (f.mode === 'disk') {
                this.trace.peak = Math.max(this.trace.peak,(lane ? lane.bytes[0]+lane.bytes[1] : this.receivedBytes)-f.written);
                this.pump(f);
            }
            this.updateProgress(this.receivedBytes,f.size);
        }

        async pump(f) {
            if (f.pumping) return;
            f.pumping = true;
            try {
                while (this.owns(f) && !f.paused && f.written < this.receivedBytes) {
                    const offset = f.written % f.ring.length;
                    // 只合并已经到达的连续数据。不可跨环尾或越过可恢复的整块摘要。
                    const n = Math.min(FIXED_WRITE_MAX,f.ring.length-offset,
                        HASH_BLOCK-f.written%HASH_BLOCK,this.receivedBytes-f.written);
                    const metrics = this.trace.metrics;
                    const epoch = f.freezeCount;
                    const before = performance.now();
                    const bytes = f.ring.subarray(offset,offset+n);
                    await this.writable.write(bytes);
                    if (!this.owns(f)) return;
                    const afterWrite = metrics ? performance.now() : 0;
                    if (f.digest) {
                        await f.digest.append(bytes);
                        if (f.digest.offset > (f.saved?.offset || 0) && f.digest.offset < f.size) {
                            f.saved = {offset:f.digest.offset, hash:f.digest.buffer.slice(0,32)};
                        }
                    }
                    if (!this.owns(f)) return;
                    // The browser cannot tell when a write settled while JS was suspended.
                    const after = performance.now();
                    this.sampleTiming(epoch === f.freezeCount ? 'writeMs' : 'interruptedWriteMs',after-before);
                    if (metrics) {
                        if (epoch !== f.freezeCount) metrics.interrupted++;
                        else {
                            metrics.writes++;
                            metrics.diskWriteMs += afterWrite-before;
                            if (f.digest) metrics.digestMs += after-afterWrite;
                        }
                    }
                    while (this.owns(f) && f.paused) await f.barrier;
                    if (!this.owns(f)) return;
                    f.written += n;
                    f.progress = performance.now();
                    this.trace.written = f.written;
                    this.credit(f);
                }
                if (this.owns(f) && !f.paused && f.phase === 'drain') await this.finishReceive();
            } catch (error) {
                if (this.owns(f)) this.onStreamWriteFailed(this.writable,error);
            } finally { f.pumping = false; }
        }

        credit(f, force=false) {
            if (!this.owns(f) || this.finished || f.paused || f.lastCredit === f.written || f.dc.readyState !== 'open') return;
            const left = 40-(performance.now()-f.lastFeedbackAt);
            const due = force || left <= 0 || f.written-f.lastCredit >= BUFFER_LOW ||
                (f.limit < f.size && this.receivedBytes === f.limit) || f.written === f.size;
            if (!due || this.dc.bufferedAmount > BUFFER_LOW) {
                f.feedback ??= setTimeout(() => {
                    f.feedback = null;
                    this.credit(f,true);
                },due ? 40 : Math.ceil(left));
                return;
            }
            clearTimeout(f.feedback);
            f.feedback = null;
            const limit = Math.min(f.size,f.written+DISK_BUDGET);
            try {
                const frame = this.encodeFrame('credit',{written:f.written,limit,
                    ...(f.adaptive && f.requestLane && !f.lane ? {requestLane:1} : {})});
                f.dc.send(frame);
                const now = performance.now();
                if (!f.lastCredit) this.trace.firstFeedbackMs = now-f.metaAt;
                else this.sampleTiming(f.feedbackEpoch === f.freezeCount ? 'feedbackMs' : 'interruptedFeedbackMs',
                    now-f.lastFeedbackAt);
                f.feedbackEpoch = f.freezeCount;
                f.lastFeedbackAt = now;
                // Transfer IDs and the other credit fields are ASCII.
                this.trace.feedbackBytes = (this.trace.feedbackBytes || 0)+frame.length;
                f.lastCredit = f.written;
                f.limit = limit;
            } catch { this.onConnectionFailed('写入确认发送失败',true); }
        }

        watchProgress(f) {
            f.progress = performance.now();
            const check = () => {
                if (!this.owns(f) || this.finished || f.phase === 'receipt') return;
                const elapsed = performance.now()-f.progress;
                if (this.fingerprints() !== f.fingerprints) return this.onConnectionFailed('连接身份已变化，请重新配对');
                if (!f.paused && elapsed >= 90000) return this.onConnectionFailed(this.finishing ?
                    '文件关闭结果待核实' : '传输停滞，请重新配对',true);
                if (!f.paused && elapsed >= 30000 && this.progressStatus) {
                    this.progressStatus.textContent = '等待' + (this.mode === 'receive' ? '数据或磁盘写入' :
                        ({connection:'网络连接',credit:'接收方写入',buffer:'通道缓冲排空',read:'文件读取'}[this.trace.reason] || '发送进展'));
                }
                f.watch = setTimeout(check,1000);
            };
            check();
        }

        stripeChannel(f) {
            return f.lane?.active && (this.sentBytes / CHUNK_SIZE) % 2 === 1 ? f.lane.dc : f.dc;
        }

        async permit(f,n,drain=false) {
            const dc = this.stripeChannel(f);
            while (this.owns(f)) {
                if (dc.readyState !== 'open') throw Error('通道已关闭');
                let pace = !drain && f.paceUntil && this.sentBytes + n > f.written + DISK_PACE_BYTES
                    ? f.paceUntil - performance.now() : 0;
                const w = f.pacing;
                if (!drain && w && w.epoch === f.freezeCount) {
                    const now = performance.now();
                    if (w.rate) pace = Math.max(pace,w.next-now-128*1024/w.rate);
                    if (this.sentBytes+n > f.written+w.window)
                        pace = Math.max(pace,w.feedback+Math.max(150,2*(w.latency || 0))-now);
                }
                const flags = {paused:f.paused,connection:f.pc.connectionState === 'disconnected' ||
                    (f.lane?.active && f.lane.pc.connectionState === 'disconnected'),
                    credit:drain ? f.written < f.size : f.limit <= this.sentBytes,pace:pace > 0,buffer:dc.bufferedAmount+n > BUFFER_HIGH};
                this.waitReason(flags);
                if (!Object.values(flags).some(Boolean)) return;
                await new Promise(resolve => {
                    const wake = f.wake = () => {
                        clearTimeout(f.poll);
                        dc.removeEventListener?.('bufferedamountlow',wake);
                        f.wake = null;
                        resolve();
                    };
                    dc.addEventListener?.('bufferedamountlow',wake);
                    f.poll = setTimeout(wake,pace > 0 ? Math.ceil(pace) : 100);
                    if (flags.buffer && dc.bufferedAmount+n <= BUFFER_HIGH) wake();
                });
            }
        }

        async sendFixed(f) {
            if (!this.owns(f) || f.paused || f.phase !== 'ready' || !f.mode) return;
            if (this.fingerprints() !== f.fingerprints) return this.onConnectionFailed('连接身份已变化，请重新配对');
            f.phase = f.resume ? 'prefix' : 'register';
            this.paint({file:this.file,status:'正在确认本次发送…',
                buttons:[{label:'取消',action:'cancel',danger:true}]});
            try {
                if (f.resume) {
                    this.paint({file:this.file,status:'正在核对续传内容…',buttons:[{label:'取消',action:'cancel'}]});
                    const cached = f.digest.blocks.get(f.resume);
                    if (cached) {
                        f.digest.buffer.set(cached);
                        f.digest.offset = f.resume;
                    }
                    for (let i=f.digest.offset; i<f.resume; i+=HASH_BLOCK) {
                        const bytes = await f.file.slice(i,i+HASH_BLOCK).arrayBuffer();
                        if (!this.owns(f)) return;
                        if (bytes.byteLength !== HASH_BLOCK) throw Error('续传文件读取不完整');
                        await f.digest.append(new Uint8Array(bytes));
                        while (this.owns(f) && f.paused) await f.barrier;
                        if (!this.owns(f)) return;
                    }
                    this.sentBytes = f.resume;
                    f.phase = 'register';
                }
                const meta = this.encodeFrame('meta',{...(f.stripes ? {stripes:1} : {}),...(f.trickle ? {trickle:1} : {}),...(f.adaptive ? {adaptive:1} : {}),name:this.file.name,size:f.size,mime:this.file.type || 'application/octet-stream',
                    ...(f.resume ? {offset:f.resume,prefix:f.digest.hex()} : {})});
                const done = this.encodeFrame('done',f.digest ? {digest:'0'.repeat(64)} : {});
                // register 防重复确认。两帧预检通过后才锁定直连，响应丢失也不解锁。
                this.transferring = true;
                this.transferActive(true);
                this.requestWakeLock();
                this.started = true;
                if (f.trickle && !f.adaptive) {
                    const lane = this.openLane(f);
                    if (!lane.failed) lane.offer = this.prepareOffer(f,lane).catch(lane.fail);
                }
                const reply = await this.sendControl('start',{transferId:f.id,mode:f.mode,
                    ...(this.link.batch ? {index:this.link.batch.index} : {})});
                while (this.owns(f) && f.paused) await f.barrier;
                if (!this.owns(f)) return;
                if (this.fingerprints() !== f.fingerprints || !reply?.ok || reply.closed !== false || f.paused || f.dc.readyState !== 'open') throw Error('开始登记未确认');
                this.mark('start');
                f.dc.send(meta);
                f.phase = 'body';
                this.watchProgress(f);
                this.paint({file:this.file,status:'正在发送 0%',progress:true,warning:'传输期间请不要关闭或刷新页面。',
                    buttons:[{label:'取消',action:'cancel',danger:true}]});
                if (f.stripes && !f.adaptive) {
                    await this.startStripes(f);
                    if (!this.owns(f)) return;
                }
                // 首片单读，随后最多预读一批。只合并已获额度内的两片完整消息。
                const chunkSize = this.resolveChunkSize();
                const read = (start, length) => {
                    const result = f.file.slice(start,start+length).arrayBuffer();
                    result.catch(()=>{}); // 取消后可能不再消费这次预读。
                    return {length,result};
                };
                if (f.mode === 'disk' && !f.resume && !this.link.batch && f.size >= 32*1024*1024)
                    this.samplePace(f,performance.now());
                let next;
                while (this.sentBytes < f.size) {
                    const first = Math.min(chunkSize,f.limit-this.sentBytes);
                    await this.permit(f,first);
                    if (!this.owns(f)) return;
                    if (!first || f.paused || f.pc.connectionState === 'disconnected') continue;
                    const batch = next || read(this.sentBytes,first);
                    this.waitReason({read:true});
                    const buffer = await batch.result;
                    if (!this.owns(f)) return;
                    if (buffer.byteLength !== batch.length) throw Error('文件读取不完整');
                    const end = this.sentBytes + batch.length;
                    const remaining = f.limit - end;
                    next = null;
                    if (!f.paused && f.pc.connectionState !== 'disconnected' && remaining > 0) {
                        const pair = remaining >= 2*chunkSize && f.dc.bufferedAmount < 2*chunkSize;
                        next = read(end,pair ? 2*chunkSize : Math.min(chunkSize,remaining));
                    }
                    for (let offset = 0; offset < batch.length; offset += chunkSize) {
                        const n = Math.min(chunkSize,batch.length-offset);
                        const bytes = new Uint8Array(buffer,offset,n);
                        await this.permit(f,n);
                        if (!this.owns(f)) return;
                        if (f.digest) {
                            const metrics = this.trace.metrics;
                            const epoch = f.freezeCount;
                            const before = metrics ? performance.now() : 0;
                            await f.digest.append(bytes);
                            if (metrics && epoch === f.freezeCount) metrics.digestMs += performance.now()-before;
                            await this.permit(f,n);
                            if (!this.owns(f)) return;
                        }
                        if (f.adaptive) this.joinLane(f);
                        this.stripeChannel(f).send(bytes);
                        if (f.lane?.active) f.lane.bytes[(this.sentBytes/chunkSize)%2] += n;
                        this.sentBytes += n;
                        f.progress = performance.now();
                        const w = f.pacing;
                        if (w?.rate && w.epoch === f.freezeCount)
                            w.next = Math.max(w.next,f.progress)+n/w.rate;
                        this.updateProgress(this.sentBytes,f.size);
                    }
                }
                if (f.digest) {
                    const metrics = this.trace.metrics;
                    const epoch = f.freezeCount;
                    const before = metrics ? performance.now() : 0;
                    const digest = await f.digest.finish();
                    if (metrics && epoch === f.freezeCount) metrics.digestMs += performance.now()-before;
                    if (f.lane?.active) await this.permit(f,0,true);
                    while (this.owns(f) && f.paused) await f.barrier;
                    if (!this.owns(f)) return;
                    if (f.adaptive && !f.lane?.active) {
                        this.closeLane(f);
                        this.sendFrame('stripe-single',{});
                    }
                    this.sendFrame('done',{digest});
                } else f.dc.send(done);
                this.mark('done');
                this.waitReason();
                f.phase = 'receipt';
                clearTimeout(f.watch);
                this.saveTimer = setTimeout(()=>{
                    f.receiptExpired = true;
                    this.verifyResult(f);
                },RECEIPT_TIMEOUT_MS);
                this.paint({file:this.file,status:'等待接收方确认…',buttons:[{label:'取消',action:'cancel'}]});
            } catch (error) {
                if (this.owns(f)) this.onConnectionFailed(error.message);
            }
        }

        async verifyResult(f, roomEnded=false) {
            if (!this.owns(f) || this.finished) return;
            if (f.checking) {
                // 通道先关闭时，正在查询的结果可能早于暂停记录。
                if (roomEnded) f.recheckAfterClose = true;
                return;
            }
            f.checking = true;
            f.recheckAfterClose = false;
            const reply = await signalRequest('/api/rtc/result',{token:this.token,
                body:{code:this.code,pairSeq:this.pairSeq,generation:0,transferId:f.id}});
            f.checking = false;
            if (!this.owns(f) || this.finished) return;
            if (f.recheckAfterClose && reply.state !== 'finished') return this.verifyResult(f);
            if (reply.state === 'finished' && reply.reason === 'received' && reply.outcome === this.expectedOutcome()) {
                return this.handleControl({event:reply.more ? 'file-received':'received',index:this.link?.batch?.index,
                    transferId:f.id,pairSeq:this.pairSeq,generation:0,outcome:reply.outcome});
            }
            if (reply.state === 'finished' && reply.reason === 'paused' && f.mode === 'disk' && this.options?.queue) {
                const options = this.options;
                this.close({keepRoom:true});
                return this.parkQueue(options,'接收方已暂停');
            }
            if (!f.receiptExpired && !f.detached && reply.state !== 'finished') {
                this.paint({file:this.file,status:'正在等待接收方保存，结果尚未确认',
                    buttons:[{label:'核实结果',action:'verify-result'},{label:'取消',action:'cancel'}]});
                return;
            }
            this.transferring = false;
            this.transferActive(false);
            this.releaseWakeLock();
            this.stopStats();
            this.paint({file:this.file,status:'对方接收结果未知，请与对方核实',
                buttons:[{label:'核实结果',action:'verify-result'},{label:'关闭',action:'close'}]});
        }

        expectedOutcome() {
            return this.flow.mode === 'disk' ? 'disk_closed' : 'download_requested';
        }

        stopFlow() {
            const f = this.flow;
            if (f) {
                f.stopped = true;
                this.closeLane(f);
                f.release?.();
                f.backlog = null;
                f.wake?.();
                clearTimeout(f.feedback);
                clearTimeout(f.watch);
                f.ring = null;
            }
            this.earlyPrepare = this.flow = null;
        }

        onChannelMessage(data,side=0) {
            if (this.closed || this.finished || this.streamWriteError || this.link?.stopped) return;
            if (this.link?.fixed) {
                try { this.fixedMessage(data,side); }
                catch { this.onConnectionFailed('文件传输顺序、长度或额度无效'); }
                return;
            }
            if (typeof data === 'string') {
                let message;
                try { message = JSON.parse(data); }
                catch { return; }
                if (message.type === 'meta') {
                    const limit = this.config?.maxFileBytes;
                    if (this.mode !== 'receive' || this.metaAccepted ||
                        !Number.isSafeInteger(message.size) || message.size <= 0 ||
                        message.size !== this.room?.size || !Number.isSafeInteger(limit) || message.size > limit) {
                        this.streamWriteError = new Error('文件信息重复、大小不符或超出直连容量');
                        this.onConnectionFailed(this.streamWriteError.message);
                        return;
                    }
                    this.metaAccepted = true;
                    this.receivedChunks = [];
                    this.receivedBytes = 0;
                    this.streamWriteError = null;
                    this.pendingDone = false;
                    this.incoming = {
                        name: String(message.name || '文件'),
                        size: message.size,
                        type: String(message.mime || 'application/octet-stream')
                    };
                    this.expected = this.incoming.size;
                    this.transferring = true;
                    this.lastProgressAt = 0;
                    this.transferActive(true);
                    this.requestWakeLock();
                    this.paint({
                        file: this.incoming,
                        status: '正在接收文件…',
                        warning: '传输期间请不要关闭或刷新页面。',
                        progress: true,
                        save: true,
                        buttons: [{ label: '取消', action: 'cancel', danger: true }]
                    });
                    this.startStats();
                    return;
                }
                if (message.type === 'done') {
                    this.finishReceive();
                    return;
                }
                if (message.type === 'cancel') {
                    this.onRoomGone(Object.assign(new Error('发送方已取消'), { status: 410 }));
                }
                return;
            }

            const chunk = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data);
            if (!this.expected) return;
            this.mark('first');
            this.receivedBytes += chunk.byteLength;
            if (this.receivedBytes === this.expected) this.mark('full');
            if (this.receivedBytes > this.expected) {
                this.onConnectionFailed('接收到的数据超过文件大小');
                return;
            }
            this.noteChunk(chunk.byteLength);
            if (this.streaming && this.trace) this.trace.peak = Math.max(this.trace.peak, this.receivedBytes - this.trace.written);
            if (this.streaming) this.writeChunk(chunk);
            else this.receivedChunks.push(chunk);
            this.updateProgress(this.receivedBytes, this.expected);
        }

        resolveChunkSize() {
            const maxMessageSize = this.pc && this.pc.sctp && this.pc.sctp.maxMessageSize;
            if (!Number.isFinite(maxMessageSize) || maxMessageSize <= 0) return CHUNK_SIZE;
            return Math.min(CHUNK_SIZE, Math.floor(maxMessageSize));
        }

        async startSending() {
            if (this.fallbackActive || this.link?.stopped) return;
            if (this.closed || this.mode !== 'send' || this.sas.length !== SAS_LENGTH || this.started || this.finished) return;
            if (!this.dc || this.dc.readyState !== 'open') return;
            if (this.link?.fixed) return this.sendFixed(this.flow);
            const { round, dc, file } = this;
            const current = () => !this.closed && this.round === round && this.dc === dc && this.file === file;
            this.started = true;
            this.transferring = true;
            this.lastProgressAt = 0;
            this.progressBar = null;
            this.transferActive(true);
            this.requestWakeLock();
            this.mark('start');
            this.sendControl('start');
            this.paint({
                file: this.file,
                status: '正在发送 0%',
                warning: '传输期间请不要关闭或刷新页面。',
                progress: true,
                buttons: [{ label: '取消', action: 'cancel', danger: true }]
            });
            this.startStats();
            try {
                // 消息类型用 type，MIME 用 mime。同一对象里不能写两个 type，
                // 否则后一个会覆盖 meta，接收端会把它当成未知消息丢掉。
                this.dc.send(JSON.stringify({
                    type: 'meta',
                    name: this.file.name,
                    size: this.file.size,
                    mime: this.file.type || 'application/octet-stream'
                }));

                const chunkSize = this.resolveChunkSize();
                if (!chunkSize) throw Error('通道分片上限无效');
                const total = file.size;
                const readBatch = start => {
                    // 已有一整批排队时缩小下一次读取，排空后恢复。硬背压仍逐片检查。
                    const batchSize = dc.bufferedAmount >= 2 * chunkSize ? chunkSize : 2 * chunkSize;
                    const end = Math.min(start + batchSize, total);
                    const read = file.slice(start, end).arrayBuffer();
                    // 等待背压时可能取消，实际消费这批数据时仍会收到读取错误。
                    read.catch(() => {});
                    return {read, end};
                };
                let pending = readBatch(0);
                while (pending) {
                    const {read, end} = pending;
                    this.waitReason({read:true});
                    const batch = await read;
                    if (!current()) return;
                    this.waitReason({});
                    if (batch.byteLength !== end - this.sentBytes) throw Error('文件读取不完整');
                    pending = end < total ? readBatch(end) : null;
                    for (let offset = 0; offset < batch.byteLength; offset += chunkSize) {
                        if (dc.bufferedAmount >= BUFFER_HIGH) {
                            this.waitReason({buffer:true});
                            await this.waitForBuffer();
                            if (!current()) return;
                            this.waitReason({});
                        }
                        if (dc.readyState !== 'open') throw Error('连接已断开');
                        const n = Math.min(chunkSize, batch.byteLength - offset);
                        dc.send(new Uint8Array(batch, offset, n));
                        this.sentBytes += n;
                        this.updateProgress(this.sentBytes, total);
                    }
                }

                this.dc.send(JSON.stringify({ type: 'done' }));
                this.waitReason();
                this.mark('done');
                this.saveTimer = setTimeout(() => {
                    if (current() && !this.finished) this.onConnectionFailed('接收确认超时，请与对方核实');
                }, RECEIPT_TIMEOUT_MS);
                // done 只表示末帧已入队。等待接收确认期间继续防误关并持有唤醒锁。
                this.stopStats();
                this.sentBytes = total;
                this.paint({
                    file: this.file,
                    status: '等待接收方确认…',
                    hint: '数据可能仍在传输或保存，请保持页面打开。',
                    buttons: [{ label: '取消', action: 'cancel' }]
                });
            } catch (error) {
                // 主动取消和重配会使 current 失效。当前文件自身中止读取仍须清理。
                if (!current()) return;
                console.warn('[RTC] 发送循环失败', error.message);
                this.onConnectionFailed(error.message || '发送失败');
            }
        }

        async waitForBuffer() {
            if (!this.dc || this.dc.bufferedAmount < BUFFER_HIGH) return;
            await new Promise((resolve, reject) => {
                let settled = false;
                let pollTimer = null;
                const channel = this.dc;
                let previous = channel.bufferedAmount;
                const finish = (failed = false) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timeoutTimer);
                    clearInterval(pollTimer);
                    channel.removeEventListener('bufferedamountlow', check);
                    channel.removeEventListener('close', check);
                    if (failed) reject(Error('发送缓冲停滞，请重新配对'));
                    else resolve();
                };
                const check = () => {
                    // 监听器挂上时缓冲可能已经降到阈值以下，浏览器不会再补发
                    // bufferedamountlow；少这一次复查就会一直等到超时。
                    if (this.dc !== channel || channel.readyState !== 'open' || channel.bufferedAmount <= BUFFER_LOW) return finish();
                    // 慢排空仍有进展。超时只用于检测停滞，不能替代低水位。
                    if (channel.bufferedAmount < previous) {
                        previous = channel.bufferedAmount;
                        clearTimeout(timeoutTimer);
                        timeoutTimer = setTimeout(watchdog, BUFFER_STALL_MS);
                    }
                };
                const watchdog = () => {
                    const before = previous;
                    check();
                    if (!settled && previous === before) finish(true);
                };
                let timeoutTimer = setTimeout(watchdog, BUFFER_STALL_MS);
                channel.addEventListener('bufferedamountlow', check);
                channel.addEventListener('close', check);
                pollTimer = setInterval(check, 50);
                check();
            });
        }

        writeChunk(chunk) {
            if (!this.writable) {
                this.receivedChunks.push(chunk);
                return;
            }
            const writable = this.writable;
            // 只合并尚未开始写入的分片。磁盘空闲时不等待凑批。
            const tail = this.pendingWrite;
            if (tail && tail.parts.length < WRITE_BATCH_CHUNKS && tail.bytes + chunk.byteLength <= WRITE_BATCH_BYTES) {
                tail.parts.push(chunk);
                tail.bytes += chunk.byteLength;
                return;
            }
            const trace = this.trace;
            const batch = {parts:[chunk], bytes:chunk.byteLength};
            this.pendingWrite = batch;
            this.writeChain = this.writeChain.then(async () => {
                if (this.pendingWrite === batch) this.pendingWrite = null;
                if (writable !== this.writable || this.streamWriteError) return;
                let data = batch.parts[0];
                if (batch.parts.length > 1) {
                    data = new Uint8Array(batch.bytes);
                    let offset = 0;
                    for (const part of batch.parts) {
                        data.set(part, offset);
                        offset += part.byteLength;
                    }
                }
                const metrics = trace?.metrics;
                const before = metrics ? performance.now() : 0;
                await writable.write(data);
                if (writable !== this.writable || !trace || trace !== this.trace) return;
                trace.written += batch.bytes;
                if (metrics) {
                    metrics.writes++;
                    metrics.diskWriteMs += performance.now()-before;
                }
            }).catch(error => this.onStreamWriteFailed(writable, error));
        }

        onStreamWriteFailed(writable, error) {
            if (this.writable !== writable || this.streamWriteError) return;
            this.streamWriteError = error || new Error('写入失败');
            this.onConnectionFailed('保存文件失败：' + this.streamWriteError.message);
        }

        releaseReceiveResources() {
            this.receivedChunks = [];
            const writable = this.writable;
            this.writable = null;
            this.streaming = false;
            this.pendingWrite = null;
            this.writeChain = Promise.resolve();
            if (writable) writable.abort().catch(() => {});
        }

        async chooseSaveTarget() {
            if (this.link?.fixed && this.flow?.phase !== 'choice') return;
            if (this.closed || this.streaming || this.savePickerPending || this.finished) return;
            if (!supportsSavePicker()) {
                this.toast('当前浏览器不支持选择保存位置，将通过浏览器发起下载', 'error');
                return;
            }
            const { round, token } = this;
            const current = () => this.savePickerPending && !this.closed && this.round === round && this.token === token;
            this.savePickerPending = true;
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: suggestFileName(this.incoming && this.incoming.name)
                });
                if (!current()) return;
                const writable = await handle.createWritable();
                if (!current()) {
                    await writable.abort().catch(() => {});
                    return;
                }
                this.discardCheckpoint();
                this.writable = writable;
                this.streaming = true;
                if (this.link?.fixed) return this.readyFixed('disk');
                this.streamWriteError = null;
                const buffered = this.receivedChunks;
                this.receivedChunks = [];
                // 补写和新到分片共用串行队列，统一计算成功写入量。
                if (this.trace) this.trace.peak = Math.max(this.trace.peak, this.receivedBytes - this.trace.written);
                for (const chunk of buffered) this.writeChunk(chunk);
                this.toast('已选择保存位置，后续分片会直接写入文件');
                const button = this.overlay && this.overlay.querySelector('[data-action="save-target"]');
                if (button) {
                    button.disabled = true;
                    button.textContent = '正在写入所选文件';
                }
            } catch (error) {
                if (current() && error.name !== 'AbortError') this.toast('无法写入所选位置：' + error.message, 'error');
            } finally {
                if (!current()) return;
                this.savePickerPending = false;
                if (this.pendingDone) {
                    this.pendingDone = false;
                    await this.finishReceive();
                }
            }
        }

        async finishReceive() {
            if (this.finished || this.closed || this.finishing || this.streamWriteError) return;
            if (!this.incoming || !this.expected) return;
            if (this.receivedBytes !== this.expected) {
                this.onConnectionFailed(`文件不完整（${formatBytes(this.receivedBytes)} / ${formatBytes(this.expected)}）`);
                return;
            }
            if (this.savePickerPending) {
                // 保存位置对话框还开着，等用户选完再决定走流式还是下载。
                this.pendingDone = true;
                return;
            }
            const f = this.flow;
            if (f?.digest) {
                this.finishing = true;
                try {
                    const metrics = this.trace.metrics;
                    const epoch = f.freezeCount;
                    const before = metrics ? performance.now() : 0;
                    if (f.mode === 'download') {
                        for (const chunk of this.receivedChunks) {
                            await f.digest.append(chunk);
                            if (!this.owns(f)) return;
                        }
                    }
                    const actual = await f.digest.finish();
                    if (metrics && epoch === f.freezeCount) metrics.digestMs += performance.now()-before;
                    while (this.owns(f) && f.paused) await f.barrier;
                    if (!this.owns(f)) return;
                    if (actual !== f.expectedHash) throw Error();
                } catch {
                    if (!this.owns(f)) return;
                    this.finishing = false;
                    return this.onConnectionFailed('文件完整性校验失败，已停止保存');
                }
            }
            if (this.streaming) {
                this.finishing = true;
                await this.finishStreaming();
                return;
            }
            try {
                const blob = new Blob(this.receivedChunks, { type: this.incoming.type || 'application/octet-stream' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = this.incoming.name || 'download';
                document.body.appendChild(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
                this.completeReceive('下载已发起，请在浏览器中查看下载结果');
            } catch (error) {
                this.onConnectionFailed('保存文件失败：' + error.message);
            }
        }

        completeReceive(status) {
            if (this.moreInBatch()) return this.acknowledgeBatch(this.flow);
            this.finished = true;
            this.transferring = false;
            this.transferActive(false);
            this.releaseWakeLock();
            this.stopStats();
            this.trackTermination('received', this.flow?.digest ? '完整性校验通过，' + status : status);
            if (this.flow) {
                clearTimeout(this.flow.watch);
                clearTimeout(this.flow.feedback);
                this.flow.ring = null;
            }
        }

        async finishStreaming() {
            const writable = this.writable;
            try {
                const flow = this.flow;
                await this.writeChain;
                while (this.owns(flow) && flow.paused) await flow.barrier;
                if (this.closed || writable !== this.writable) return;
                if (this.streamWriteError) throw this.streamWriteError;
                if (!writable) throw new Error('写入目标已关闭');
                const metrics = this.trace?.metrics;
                const before = metrics ? performance.now() : 0;
                const epoch = flow?.freezeCount;
                await writable.close();
                if (metrics && writable === this.writable && epoch === flow?.freezeCount)
                    metrics.closeMs = performance.now()-before;
                while (this.owns(flow) && flow.paused) await flow.barrier;
                if (this.closed || writable !== this.writable) return;
                this.writable = null;
                this.streaming = false;
                this.mark('close');
                this.completeReceive('文件已保存到所选位置');
            } catch (error) {
                if (this.closed || writable !== this.writable) return;
                this.onConnectionFailed('保存文件失败：' + error.message);
            }
        }

        async retryDirect() {
            let job = this.repair;
            if (!job) {
                if (!this.retryBinding?.matches() || this.closed || this.finished || this.fallbackActive ||
                    this.mode !== 'send' || !window.app?.v3 || this.sentBytes >= this.file.size) return;
                job = { file: this.file, options: this.options, code: this.code, token: this.token };
                this.close({ keepRoom: true });
                this.round++;
                this.repair = job;
                this.active = true;
                this.createOverlay('重新配对');
            }
            if (job.busy) return;
            job.busy = true;
            const cancel = { label: '取消', action: 'cancel', danger: true };
            const show = (status, failed = false) => this.paint({
                file: job.file, status, buttons: failed
                    ? [{ label: '重试直连', action: 'retry-direct', primary: true }, cancel] : [cancel]
            });
            this.transferActive(true);
            try {
                if (!job.ended) {
                    show('正在结束上次配对…');
                    const result = await signalRequest('/api/rtc/room/' + encodeURIComponent(job.code),
                        { method: 'DELETE', token: job.token, keepalive: true }, true);
                    if (this.repair !== job) return;
                    if (!result?.ok || result.role !== 'sender' || result.closed !== true) {
                        return show('上次配对结束未确认，尚未创建新配对。', true);
                    }
                    job.ended = true;
                }
                show('正在创建新配对，请重新核对确认码。');
                const result = await this.openSender(job.file, job.options, job);
                if (!result.ok && this.repair === job) show('新配对创建失败，请重试。', true);
            } finally {
                job.busy = false;
                if (this.repair === job) this.transferActive(false);
            }
        }

        onConnectionFailed(reason, interrupted=false) {
            const retained = interrupted && this.keepCheckpoint();
            if (this.flow?.phase === 'receipt' && !this.finished) return this.verifyResult(this.flow);
            if (this.trace && !this.link?.opened && !this.closed)
                this.trace.ice.failedAt ??= this.connectPhase || 'prepare';
            if (this.trace) this.trace.failureStage ??= this.flow?.phase || (this.link?.opened ? 'verify' : 'connect');
            if (this.flow?.phase === 'drain' && this.finishing && !this.streamWriteError && !reason?.startsWith('保存文件失败'))
                reason = '文件关闭结果待核实';
            if (this.link) {
                this.link.stopped = true;
                if (this.trace) this.trace.failures++;
            }
            if (this.closed || this.finished) return;
            if (this.mode === 'send' && this.options?.queue && !this.fallbackActive) {
                const options = this.options;
                this.close();
                // 旧房间的异步清理不能覆盖队列操作。
                this.round++;
                return this.parkQueue(options,reason || '连接中断');
            }
            this.savePickerPending = false;
            this.pendingDone = false;
            this.clearIceTimer();
            this.stopStats();
            this.releaseReceiveResources();
            this.closePeer();
            this.transferring = false;
            this.transferActive(false);
            this.releaseWakeLock();
            // 接收方已经收到 relay-pending：断线是发送方主动切中转造成的，
            // 不要把等待取件码的界面改成错误。
            if (this.mode === 'receive' && this.fallbackPending) return;
            if (this.mode === 'send') {
                const locked = this.link?.fixed && this.started;
                this.retryBinding = window.app?.v3 && !this.fallbackActive && this.sentBytes < this.file?.size
                    ? this.signalBinding() : null;
                this.paint({
                    file: this.file,
                    code: this.code,
                    status: this.retryBinding ? (this.started ? '发送中断：' : '连接失败：') + (reason || '直连失败') : reason || '直连失败',
                    hint: this.retryBinding ? '重试将更换取件码，双方重新核码后才能发送。' : '',
                    warning: locked ? '本轮已选择直连，请核实接收结果后重新配对。' : this.relayTooLarge() ? '' : '可以改用服务器中转，文件经客户端加密后上传，需你确认。',
                    buttons: [
                        ...(this.retryBinding ? [{ label: '重试直连', action: 'retry-direct', primary: true }] : []),
                        ...(locked ? [] : [{ label: '改用服务器中转', action: 'fallback', primary: !this.retryBinding }]),
                        { label: '取消', action: 'cancel', danger: true }
                    ]
                });
            } else {
                this.paint({
                    file: this.incoming,
                    status: reason || '直连失败',
                    warning: retained ? '进度保留 10 分钟。请保持本页打开，关闭弹窗并重新配对。' : this.incoming?.size > this.config?.relayMaxBytes ? '文件超过服务器中转上限，请让发送方重新配对。' : '请让发送方改用服务器中转，也可请对方手动分享取件码。',
                    buttons: [{ label: '取消', action: 'cancel', danger: true }]
                });
            }
        }

        // ---------- 中转回退 ----------

        relayTooLarge() {
            return this.mode === 'send' && this.file?.size > this.config?.relayMaxBytes;
        }

        async fallback() {
            if (this.relayTooLarge()) return;
            // A fixed start may already have reached the server even if its reply was lost.
            if (this.link?.fixed && this.started) return;
            if (this.closed || this.finished || this.mode !== 'send' || this.fallbackActive) return;
            const binding = this.signalBinding();
            // 超时后仍可收到直连回执。确认接收后让本轮中转沿既有取消路径收尾。
            const sameRound = () => !this.finished && binding.matches();
            // 只有原房间自行结束时，独立上传仍由发送者管理。主动取消和新轮次沿用原保护。
            this.independentRoomEnded = false;
            const current = () => sameRound() && (!this.closed || this.independentRoomEnded);
            this.fallbackActive = true;
            if (this.link) this.link.stopped = true;
            this.clearIceTimer();
            this.transferActive(false);
            this.releaseWakeLock();
            // 先让接收方进入「等待中转」状态，再断开 DataChannel。
            // 反过来做会让接收端先收到断线事件，界面上闪一下错误。
            const paired = this.peerJoined;
            const ready = await (paired ? this.sendControl('relay-pending', {}, binding) : null);
            const canNotify = paired && ready?.ok && ready.closed === false;
            if (!current()) return;
            if (this.link?.fixed && ready?.status === 409 && ready.code === 'transfer_changed') {
                this.fallbackActive = false;
                this.closePeer();
                this.paint({file:this.file,status:'传输路径已确定，请先核实接收结果，未启动中转。',
                    buttons:[{label:'取消',action:'cancel',danger:true}]});
                return;
            }
            if (ready?.status === 409 && ready.code === 'pair_changed') {
                this.fallbackActive = false;
                this.toast('接收方已变更，请等待重新配对。', 'info');
                return;
            }
            this.closePeer();
            this.removeOverlay();
            if (typeof this.options.onFallback !== 'function') {
                this.toast('当前页面无法启动服务器中转', 'error');
                this.close({});
                return;
            }
            // 送码的响应可能晚于下一轮配对。仅由原轮次的直连回执确认文件归属。
            const file = this.file;
            let receivedFile = null;
            let departedFile = null;
            const depart = () => {
                if (current() && paired && this.file === file) departedFile = file;
            };
            this.markRelayDeparture = depart;
            const confirm = () => {
                if (current() && this.file === file) receivedFile = file;
            };
            this.confirmRelayReceipt = confirm;
            try {
                const notify = (code, notice) => current() && this.sendRelayCode(code, current, canNotify, notice, binding);
                notify.current = current;
                notify.sameRound = sameRound;
                notify.receivedFile = () => receivedFile;
                notify.departedFile = () => departedFile;
                await this.options.onFallback(file, notify);
            } catch (error) {
                if (!current()) return;
                this.toast('服务器中转启动失败：' + error.message, 'error');
                this.close({});
            } finally {
                if (this.confirmRelayReceipt === confirm) this.confirmRelayReceipt = null;
                if (this.markRelayDeparture === depart) this.markRelayDeparture = null;
            }
        }

        async sendRelayCode(code, current, canNotify, notice, binding) {
            if (!current()) return;
            if (!code) {
                this.close({ notice });
                return;
            }
            // 响应丢失时可能已经入队，避免重复发送一次性凭证。
            const reply = canNotify && await this.sendControl('relay', { code }, binding);
            if (!current()) return;
            // 已准备的接收席位失效。保留房间，由正常轮询接管离开与重配。
            if (reply?.status === 409 && ['no_peer', 'pair_changed'].includes(reply.code)) {
                this.markRelayDeparture?.();
                return;
            }
            if (canNotify) {
                // 只查看当前游标后的事件，留给原长轮询按顺序处理换人。
                const queued = reply?.ok === true && reply.closed === false;
                const after = this.after || 0;
                const reading = signalRequest('/api/rtc/poll', {
                    token: this.token, body: { code: this.code, after, observe: true }
                }, false, queued ? 25000 : 5000);
                // 五秒后先反馈入队状态。上传方继续持有原文件，直到这次读取结束。
                let timer;
                const pending = Symbol();
                const final = queued ? await Promise.race([reading, new Promise(resolve => {
                    timer = setTimeout(() => resolve(pending), 5000);
                })]) : await reading;
                clearTimeout(timer);
                if (!current()) return;
                if (final === pending) {
                    this.toast('取件码已入队，接收方状态未确认，正在继续核对。', 'info');
                    return { settlement: reading.then(data => this.settleRelayCode(data, queued, current, after)) };
                }
                return this.settleRelayCode(final, queued, current, after);
            }
            this.settleRelayCode(null, false, current);
        }

        settleRelayCode(final, queued, current, after) {
            if (!current()) return;
            const snapshot = senderSnapshot(final, after, this.peerJoined);
            if (snapshot?.departed) {
                this.markRelayDeparture?.();
                if (final.state === 'closed') this.close({ keepRoom: true });
                return;
            }
            if (snapshot?.receipt) return this.handleControl(snapshot.receipt);
            if (queued && snapshot?.steady) return this.finishRelaySession(after);
            this.toast('直连接收与中转送达未确认，请核对后手动分享。', 'error');
            this.close({ keepRoom: true });
        }

        // ---------- 状态与清理 ----------

        resetSession() {
            this.stopFlow();
            this.clearIceTimer();
            this.link = null;
            this.trace = null;
            if (this.repair) this.transferActive(false);
            this.repair = null;
            this.retryBinding = null;
            this.retryTermination = null;
            clearTimeout(this.relayTimer);
            this.clearSaveWait();
            this.round++;
            this.releaseWakeLock();
            this.stopStats();
            this.releaseReceiveResources();
            this.closed = false;
            this.finished = false;
            this.finishing = false;
            this.started = false;
            this.transferring = false;
            this.fallbackActive = false;
            this.fallbackPending = false;
            this.peerJoined = false;
            this.pairSeq = undefined;
            this.sas = '';
            this.after = 0;
            this.sentBytes = 0;
            this.file = null;
            this.options = {};
            this.savePickerPending = false;
            this.streamWriteError = null;
            this.pendingDone = false;
            this.receivedBytes = 0;
            this.metaAccepted = false;
            this.expected = null;
            this.incoming = null;
            this.pendingCandidates = [];
            this.remoteDescriptionSet = false;
            this.progressBar = null;
            this.progressStatus = null;
            this.progressStats = null;
        }

        resetPeer() {
            this.clearIceTimer();
            this.closePeer();
            this.sas = '';
            this.pendingCandidates = [];
            this.remoteDescriptionSet = false;
        }

        clearSaveWait() {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }

        closePeer() {
            this.stopFlow();
            this.clearSaveWait();
            if (this.dc) {
                const dc = this.dc;
                this.dc = null;
                try { dc.close(); } catch {}
            }
            if (this.pc) {
                const pc = this.pc;
                this.pc = null;
                try { pc.close(); } catch {}
            }
            this.remoteDescriptionSet = false;
        }

        startIceTimer(phase = 'ice') {
            const link = this.link;
            if (link?.opened || link?.stopped || this.dc?.readyState === 'open') return;
            // ICE 与连接状态可能重复上报，不能续期或退回先前阶段。
            if (this.iceTimer && (this.connectPhase === phase || this.connectPhase === 'channel')) return;
            this.clearIceTimer();
            this.connectPhase = phase;
            const timeout = phase === 'channel' ? CHANNEL_TIMEOUT_MS : ICE_TIMEOUT_MS;
            this.deadline = performance.now() + timeout;
            const timer = this.iceTimer = setTimeout(() => {
                if (timer !== this.iceTimer || link !== this.link) return;
                this.iceTimer = null;
                if (this.dc?.readyState === 'open' || link?.opened || link?.stopped || this.closed) return;
                if (phase === 'prepare') return this.onConnectionFailed('连接准备超时，请检查信令网络');
                if (phase === 'channel') return this.onConnectionFailed('数据通道打开超时');
                if (phase === 'restartWait') return this.onConnectionFailed('等待对端重新建立直连超时');
                if (link?.negotiating) return this.onConnectionFailed('重新建立直连超时');
                this.iceFailed('直连超时，可能受网络或 NAT 限制');
            }, timeout);
        }

        clearIceTimer() {
            if (this.iceTimer) {
                clearTimeout(this.iceTimer);
                this.iceTimer = null;
            }
        }

        transferActive(active) {
            if (!window.app || typeof window.app !== 'object') return;
            window.app.rtcTransferActive = !!active;
            window.app.transferActive = !!active || window.app.relayUploads > 0;
        }

        async requestWakeLock() {
            if (!navigator.wakeLock || this.wakeLock) return;
            try {
                const { round, dc } = this;
                const lock = await navigator.wakeLock.request('screen');
                if (this.round !== round || this.dc !== dc || this.closed || !this.transferring || this.wakeLock) {
                    await lock.release();
                    return;
                }
                this.wakeLock = lock;
                lock.addEventListener('release', () => {
                    if (this.wakeLock === lock) this.wakeLock = null;
                });
            } catch {}
        }

        releaseWakeLock() {
            if (!this.wakeLock) return;
            try { this.wakeLock.release().catch(() => {}); } catch {}
            this.wakeLock = null;
        }

        cancel() {
            if (this.flow?.phase === 'drain' && this.finishing) this.toast('文件可能已写入，请核实保存结果。','info');
            if (this.mode === 'receive' && !this.finished && !this.closed) {
                this.trackTermination('cancel');
                return this.close({ keepRoom: true });
            }
            this.close({});
        }

        close(options = {}) {
            if (this.pendingQueue) {
                this.pendingQueue = null;
                this.active = false;
            }
            if (this.repair) {
                this.repair = null;
                this.active = false;
                this.transferActive(false);
            }
            clearTimeout(this.relayTimer);
            const { keepRoom = false } = options;
            // 重试持有原 options，结束本轮时释放队列中的文件引用。
            if (this.options?.queue) this.options = {...this.options, queue:null};
            if (this.closed) {
                this.removeOverlay();
                return;
            }
            this.closed = true;
            this.active = false;
            this.transferring = false;
            this.clearIceTimer();
            this.stopStats();
            this.releaseReceiveResources();
            this.closePeer();
            this.transferActive(false);
            this.releaseWakeLock();
            if (this.pollController) {
                try { this.pollController.abort(); } catch {}
                this.pollController = null;
            }
            // 接收方普通离开会释放席位，不能与终止信令并发。
            if (!keepRoom && !(this.mode === 'receive' && this.finished) && this.code && this.token) {
                if (this.mode === 'send') this.trackTermination(null, null, options.notice);
                else signalRequest('/api/rtc/room/' + encodeURIComponent(this.code), {
                    method: 'DELETE', token: this.token, keepalive: true
                });
            }
            this.removeOverlay();
        }

        finishRelaySession(after) {
            const { code, token, round, peerJoined, pairSeq } = this;
            this.close({ keepRoom: true });
            if (!code || !token) return;
            if (!peerJoined || !Number.isSafeInteger(pairSeq) || pairSeq <= 0) {
                this.toast('接收方配对未确认，已保留房间等待过期。', 'info');
                return;
            }
            // 原轮次的每次清房尝试均重新核对。保留原游标，避免确认掉尚未处理的离开事件。
            const mayEnd = async () => {
                const data = await signalRequest('/api/rtc/poll', { token, body: { code, after, observe: true } }, false, 25000);
                if (this.code === code && (this.token !== token || this.round !== round)) return false;
                return senderSnapshot(data, after, peerJoined) && data.state === 'paired' && data.messages.length === 0;
            };
            // 最后一次轮询与请求到达之间仍可换人。服务端在取消时原子核对原配对。
            this.trackTermination('cancel', null, '正在清理直连房间。', { pairSeq, mayEnd });
        }

        onRoomGone(error) {
            if (this.pendingQueue) return;
            const closing = this.flow?.phase === 'drain' && this.finishing;
            if (this.flow?.phase === 'receipt' && !this.finished) return this.verifyResult(this.flow,true);
            if (this.independentRelay) {
                this.independentRoomEnded = true;
                return this.close({ keepRoom: true });
            }
            clearTimeout(this.relayTimer);
            this.clearIceTimer();
            this.stopStats();
            // 轮询和 DataChannel 的结束事件可能以任一顺序到达。
            const retained = this.keepCheckpoint() || (this.checkpoint && this.checkpoint.room === this.code);
            this.releaseReceiveResources();
            this.closePeer();
            this.transferring = false;
            this.transferActive(false);
            this.releaseWakeLock();
            if (this.pollController) {
                try { this.pollController.abort(); } catch {}
                this.pollController = null;
            }
            if (this.finished) {
                this.closed = true;
                this.active = false;
                return;
            }
            this.closed = true;
            const message = (error?.message || '会话已结束') + (closing ? '，文件可能已写入，请核实保存结果。' : '');
            if (this.mode === 'send' && this.options?.queue && !this.fallbackActive) {
                return this.parkQueue(this.options,message);
            }
            if (this.overlay) {
                this.paint({
                    file: this.mode === 'send' ? this.file : this.incoming,
                    status: message,
                    warning: retained ? '进度已保留，请在 10 分钟内重新配对。' : '取件码可能已被使用、过期，或对端已取消。',
                    buttons: [{ label: '关闭', action: 'close', primary: true }]
                });
            }
            this.active = false;
        }

        // ---------- 视图 ----------

        createOverlay(title) {
            this.removeOverlay();
            this.returnFocus = document.activeElement;
            const overlay = html(`
                <div class="rtc-overlay" role="dialog" aria-modal="true" aria-labelledby="rtcTitle">
                    <div class="rtc-dialog">
                        <h3 id="rtcTitle">${esc(title)}</h3>
                        <div class="rtc-body"></div>
                    </div>
                </div>
            `);
            overlay.addEventListener('keydown', event => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    this.cancel();
                } else if (event.key === 'Tab') {
                    const items = overlay.querySelectorAll('button:not(:disabled), summary, [tabindex="0"]');
                    const first = items[0], last = items[items.length-1];
                    if (document.activeElement === (event.shiftKey ? first : last)) {
                        event.preventDefault();
                        (event.shiftKey ? last : first).focus();
                    }
                }
            });
            document.body.append(overlay);
            this.overlay = overlay;
        }

        removeOverlay() {
            if (this.overlay) {
                const restore = this.overlay.contains?.(document.activeElement);
                this.overlay.remove();
                this.overlay = null;
                if (restore && this.returnFocus?.isConnected) this.returnFocus.focus({preventScroll:true});
                this.returnFocus = null;
            }
            this.progressBar = null;
            this.progressStatus = null;
            this.progressStats = null;
        }

        paint(view) {
            if (!this.overlay) return;
            const body = $('.rtc-body', this.overlay);
            if (!body) return;

            const queue = this.mode === 'send' && this.options?.queue;
            const batch = this.link?.batch;
            if (batch && !this.closed) {
                view = {...view, buttons:view.buttons?.filter(button=>button.action!=='fallback')};
            } else if (queue) {
                const note = '队列 ' + (queue.index + 1) + '/' + queue.files.length +
                    (this.hasNextFile() ? ' · 新版双方可复用连接，取消或中转将结束队列。' : '');
                view = {...view, hint:[note, view.hint].filter(Boolean).join(' ')};
            }
            const file = view.file
                ? `<p class="rtc-file"><strong>${esc(view.file.name || '文件')}</strong><span>${esc(formatBytes(view.file.size || 0))}</span></p>`
                : '';
            const code = view.code
                ? `<p class="rtc-label">取件码</p><div class="rtc-code">${esc(view.code)}</div>`
                : '';
            const verify = view.verify
                ? `<div class="rtc-verify"><span>确认码</span><strong>${esc(view.verify || '----')}</strong></div>`
                : '';
            const progress = view.progress
                ? '<div class="rtc-progress"><span></span></div><p class="rtc-speed"></p>'
                : '';
            const status = view.status
                ? `<p class="rtc-status" role="status" aria-live="polite">${esc(view.status)}</p>`
                : '';
            const path = (this.link?.enabled && view.progress) || (this.link && view.verify)
                ? '<p class="rtc-hint" data-rtc-path></p>' : '';
            if (this.relayTooLarge() && view.buttons?.some(button => button.action === 'fallback')) {
                const disk = this.file.size > this.config.maxFileBytes ? '接收方须保存到磁盘。' : '';
                view = {...view, buttons:view.buttons.filter(button => button.action !== 'fallback'),
                    hint:[view.hint, disk + '超过服务器中转上限 ' + formatBytes(this.config.relayMaxBytes) + '，无法转为中转。'].filter(Boolean).join(' ')};
            }
            const hint = view.hint ? `<p class="rtc-hint">${esc(view.hint)}</p>` : '';
            const warning = view.warning ? `<p class="rtc-warning">${esc(view.warning)}</p>` : '';
            const actions = [...(view.buttons || [])];
            if (view.save && (!this.link?.fixed || this.flow?.phase === 'choice') && supportsSavePicker() && !this.streaming && !this.finished) {
                actions.unshift({ label: '保存到磁盘', action: 'save-target' });
            }
            const buttons = actions.map(button => {
                const classes = ['btn'];
                if (button.primary) classes.push('btn-primary');
                if (button.danger) classes.push('btn-danger');
                return `<button type="button" class="${classes.join(' ')}" data-action="${esc(button.action)}">${esc(button.label)}</button>`;
            }).join('');

            const list = view.items ? '<ol class="rtc-list" tabindex="0" aria-label="文件清单">' +
                view.items.map(item=>'<li>'+esc(item.name)+' · '+formatBytes(item.size)+'</li>').join('')+'</ol>' : '';
            const total = batch && !this.closed ? '<p class="rtc-hint" data-total></p>' : '';
            const details = progress || path
                ? '<details class="rtc-details"><summary>连接详情</summary><p class="rtc-stats"></p></details>' : '';
            body.innerHTML = `${file}${code}${verify}${status}${path}${progress}${details}${total}${list}${hint}${warning}<div class="rtc-actions">${buttons}</div>`;
            this.batchProgress = total ? $('[data-total]',body) : null;
            this.updateBatchProgress(this.mode==='send' ? this.sentBytes : this.receivedBytes);
            this.progressBar = progress ? $('.rtc-progress span', body) : null;
            this.progressStatus = progress ? $('.rtc-status', body) : null;
            this.progressStats = details ? $('.rtc-stats', body) : null;
            this.updateStatsText();

            body.querySelectorAll('[data-action]').forEach(button => {
                button.onclick = () => { if (this.overlay?.contains(button)) this.onAction(button.dataset.action); };
            });
            const primary = body.querySelector('.btn-primary') || body.querySelector('[data-action="cancel"]') || body.querySelector('button');
            if (primary) primary.focus();
        }

        startStats() {
            this.stopStats();
            if (!this.pc) return;
            this.sampleStats();
            this.statsTimer = setInterval(() => this.sampleStats(), STATS_INTERVAL_MS);
        }

        stopStats() {
            this.statsEpoch++;
            if (this.statsTimer) {
                clearInterval(this.statsTimer);
                this.statsTimer = null;
            }
            this.statsSample = null;
            this.statsText = '';
            this.statsRate = '';
            this.updateStatsText();
        }

        async sampleStats() {
            if (!this.pc || this.closed) {
                this.stopStats();
                return;
            }
            const { pc, statsEpoch } = this;
            const sequence = ++this.statsSequence;
            // 失败与空报告共用归属检查，只有最新有效采样可以清除显示和基线。
            let report;
            try { report = await pc.getStats(); }
            catch { report = null; }
            if (this.closed || this.pc !== pc || this.statsEpoch !== statsEpoch || sequence <= this.statsApplied) return;
            this.statsApplied = sequence;
            let selectedId, fallback;
            report?.forEach(stat => {
                if (stat.type === 'transport' && stat.selectedCandidatePairId) selectedId = stat.selectedCandidatePairId;
                if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && (stat.nominated || !fallback)) fallback = stat;
            });
            // 明确选中的记录可能暂缺。仅在报告未指定链路时采用兼容候选。
            const pair = selectedId ? report.get(selectedId) : fallback;
            if (this.trace) {
                const types = selectedId && pair && pair.state !== 'failed'
                    ? [pair.localCandidateId, pair.remoteCandidateId].map(id => report.get(id)?.candidateType) : [];
                const path = types.includes('relay') ? 'relay'
                    : types.length && types.every(t => ['host','srflx','prflx'].includes(t)) ? 'direct' : 'unknown';
                if (this.link?.strict && path === 'relay') return this.onConnectionFailed('仅直连禁止中继');
                this.trace.first ??= path;
                this.trace.last = path;
                if (!this.trace.paths.includes(path)) this.trace.paths.push(path);
            }
            if (!pair || pair.state === 'failed') {
                if (this.trace) this.trace.ice.selected = null;
                this.statsSample = null;
                this.statsText = '';
                this.statsRate = '';
                this.updateStatsText();
                return;
            }

            // 只比较同一候选对、同一时钟的采样。回退报告保留最近链路和 RTT，暂停显示速率。
            const pairId = pair.id || selectedId;
            const stamped = Number.isFinite(pair.timestamp);
            const now = stamped ? pair.timestamp : performance.now();
            const last = this.statsSample;
            const previous = last && last.pairId === pairId && last.stamped === stamped ? last : null;
            if (previous && now < previous.at) {
                this.statsText = previous.details;
                this.statsRate = '';
                this.updateStatsText();
                return;
            }

            const local = report.get(pair.localCandidateId);
            const remote = report.get(pair.remoteCandidateId);
            const types = [local && local.candidateType, remote && remote.candidateType];
            const selected = selectedId && pair.state === 'succeeded';
            const localFamily = addressFamily(local?.address ?? local?.ip);
            const remoteFamily = addressFamily(remote?.address ?? remote?.ip);
            const protocol = selected && ['udp','tcp'].includes(local?.protocol) &&
                local.protocol === remote?.protocol ? local.protocol.toUpperCase() : null;
            const transport = selected ? {localFamily,remoteFamily,protocol,
                family:localFamily === remoteFamily ? localFamily : 'unknown'} : null;
            if (this.trace) this.trace.ice.selected = transport;
            const kind = this.link?.enabled && this.trace?.last === 'unknown' ? '路径确认中' : types.includes('relay') ? 'TURN 中继'
                : types.includes('srflx') ? 'NAT 打洞'
                    : types.every(type => type === 'host' || type === 'prflx') ? '设备直连' : '';
            const count = this.mode === 'send' ? pair.bytesSent : pair.bytesReceived;
            const bytes = Number.isFinite(count) && count >= 0 ? count : null;
            const parts = [];
            const label = familyLabel(transport);
            if (label && !types.includes('relay')) parts.push(label);
            if (kind) parts.push(kind);
            if (protocol) parts.push(protocol);
            if (Number.isFinite(pair.currentRoundTripTime)) {
                parts.push('RTT ' + Math.round(pair.currentRoundTripTime * 1000) + ' ms');
            }
            // 缺计数只中断吞吐计算，仍用本次时间保护链路和 RTT。
            this.statsSample = pairId ? { pairId, at: now, bytes, stamped, details: parts.join(' · ') } : null;
            this.statsRate = '';
            if (previous && previous.bytes !== null && bytes !== null && now > previous.at && bytes >= previous.bytes) {
                const seconds = (now - previous.at) / 1000;
                this.statsRate = formatBytes((bytes - previous.bytes) / seconds) + '/s';
                parts.push(this.statsRate);
            }
            this.statsText = parts.join(' · ');
            this.updateStatsText();
        }

        updateStatsText() {
            const path = this.overlay?.querySelector?.('[data-rtc-path]');
            const selected = this.trace?.ice?.selected;
            if (path) {
                path.textContent = this.trace?.last === 'relay' ? '实时中继，文件经中继服务器转发'
                    : this.trace?.last === 'direct' ? '设备直连'
                        : this.link?.strict ? '已连接，路径确认中' : '路径确认中，可能经中继服务器转发';
            }
            if (!this.progressStats) return;
            const speed = this.overlay?.querySelector?.('.rtc-speed');
            if (speed && speed.textContent !== this.statsRate) speed.textContent = this.statsRate;
            const info = this.statsText || [familyLabel(selected), selected?.protocol].filter(Boolean).join(' · ');
            const details = this.progressStats.closest?.('details');
            if (details) details.hidden = !info;
            if (this.progressStats.textContent !== info) this.progressStats.textContent = info;
        }

        updateBatchProgress(done) {
            const batch = this.link?.batch;
            if (!batch || !this.batchProgress) return;
            const bytes = batch.completed + (done || 0);
            this.batchProgress.textContent = '本批 ' + (batch.index+1) + '/' + batch.sizes.length +
                ' · 总进度 ' + Math.floor(bytes*100/batch.total) + '%（' + formatBytes(bytes) + ' / ' + formatBytes(batch.total) + '）';
        }

        updateProgress(done, total) {
            if (!this.progressBar) return;
            const percent = total ? Math.min(100, Math.round(done / total * 100)) : 0;
            const now = Date.now();
            if (percent < 100 && now - this.lastProgressAt < 120) return;
            this.lastProgressAt = now;
            this.updateBatchProgress(done);
            this.progressBar.style.width = percent + '%';
            if (this.progressStatus) {
                const verb = this.mode === 'send' ? '正在发送' : '正在接收';
                this.progressStatus.textContent = `${verb} ${percent}%（${formatBytes(done)} / ${formatBytes(total)}）`;
            }
        }

        onAction(action) {
            if (['next-file','queue-retry','queue-skip'].includes(action)) return this.nextFile(action);
            if (action === 'manifest') return this.sendManifest();
            if (action === 'approve') {
                const f = this.flow;
                if (!this.owns(f) || f.phase!=='approve' || f.paused) return;
                f.phase = 'choice';
                return this.showSaveChoices(f,f.size>this.config.maxFileBytes);
            }
            if (action === 'retry-direct') return this.retryDirect();
            if (action === 'retry-end') return this.retryTermination?.();
            if (action === 'copy') return this.copyCode();
            if (action === 'cancel') return this.cancel();
            if (action === 'fallback') return this.fallback();
            if (action === 'send') return this.startSending();
            if (action === 'discard-file' && this.owns(this.flow) && this.flow.phase === 'choice' && !this.savePickerPending) {
                this.discardCheckpoint();
                return this.showSaveChoices(this.flow, this.flow.size > this.config.maxFileBytes);
            }
            if (action === 'resume-file') return this.resumeFile();
            if (action === 'pause-file') {
                if (!this.keepCheckpoint()) return this.toast('尚未写满 1 MiB，请稍后再暂停');
                this.trackTermination('pause',null,'进度已保留 10 分钟，请保持本页打开并重新配对。');
                return this.close({keepRoom:true});
            }
            if (action === 'download') return this.readyFixed('download');
            if (action === 'verify-result') return this.verifyResult(this.flow);
            if (action === 'save-target') return this.chooseSaveTarget();
            if (action === 'close') return this.close({});
        }

        async copyCode() {
            if (!this.code) return;
            const button = this.overlay && this.overlay.querySelector('[data-action="copy"]');
            try {
                await navigator.clipboard.writeText(this.code);
                if (!button) return;
                button.textContent = '已复制';
                setTimeout(() => {
                    if (button.isConnected) button.textContent = '复制取件码';
                }, 2000);
            } catch {
                this.toast('复制失败，请手动输入这 5 位取件码', 'error');
            }
        }

        toast(message, type = '') {
            if (window.app && typeof window.app.showToast === 'function') {
                window.app.showToast(message, type);
            }
        }
    }

    const transfer = new RtcTransfer();
    window.RtcTransfer = transfer;
})(window);

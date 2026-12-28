'use strict';

const crypto = require('node:crypto');

// 二期实时传文件的会合码：纯 5 位数字，首位不为 0。
// 它与文本 v2 的 26 位散列 ID、一期文件的单词码都不重叠，
// 前端可以只看形状决定走哪条取件路径。
const CODE_PATTERN = /^[1-9]\d{4}$/;

const MESSAGE_TYPES = new Set(['offer', 'answer', 'candidate', 'control']);
// 客户端可以发的事件。其余事件（peer-joined / peer-left / cancelled / expired）
// 只由服务端生成，客户端伪造会被拒绝。
const CLIENT_CONTROL_EVENTS = new Set(['cancel', 'start', 'relay-pending', 'relay', 'received']);

const MAX_SDP_BYTES = 64 * 1024;
const MAX_CANDIDATE_BYTES = 4 * 1024;

const DEFAULTS = {
    waitingTtlMs: 10 * 60 * 1000,
    activeTtlMs: 60 * 60 * 1000,
    closedTtlMs: 60 * 1000,
    pollTimeoutMs: 20 * 1000,
    maxRooms: 200,
    maxFileBytes: 2 * 1024 * 1024 * 1024,
    maxQueue: 400,
    // 单条 offer 最大 64 KiB，只按条数封顶会让一个房间堆到二十多 MB。
    // 每个参与者的待取队列同时受条数与字节数限制。
    maxQueueBytes: 256 * 1024
};

function fail(status, message, code) {
    return Object.assign(new Error(message), { status, code });
}

function cleanName(value) {
    const name = String(value || '')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/]/g, '_')
        .trim()
        .slice(0, 200);
    return name || '文件';
}

function cleanType(value) {
    const type = String(value || '');
    return /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(type) ? type.slice(0, 120) : 'application/octet-stream';
}

function createRtcSessionStore(options = {}) {
    const now = options.now || (() => Date.now());
    const newToken = options.newToken || (() => crypto.randomBytes(24).toString('base64url'));
    const newCode = options.newCode || (() => String(crypto.randomInt(10000, 100000)));
    const limits = { ...DEFAULTS, ...(options.limits || {}) };

    const rooms = new Map();
    const results = new Map();
    const supported = options.caps || [];
    const digest = value => crypto.createHash('sha256').update(value).digest('hex');
    const key = (ref, token) => digest(JSON.stringify([ref.code, ref.pairSeq, ref.generation, ref.transferId, token]));
    const conflict = () => fail(409, '传输状态不匹配', 'transfer_changed');

    function negotiate(input, available) {
        if (options.admissionOpen && !options.admissionOpen()) return [];
        const requested = Array.isArray(input.caps) ? input.caps : [];
        const has = name => available.includes(name) && requested.includes(name);
        if (!has('signal2')) return [];
        return has('credit1') && has('receipt1') ? ['signal2','credit1','receipt1'] : ['signal2'];
    }

    function current(room, ref) {
        if (!room.caps?.length || !room.receiverToken || ref.pairSeq !== room.pairSeq || ref.generation !== 0)
            throw fail(409, '配对已变更', 'pair_changed');
    }

    function ice(ref, token) {
        const {room} = participantOrThrow(ref.code, token);
        checkExpiry(room);
        current(room, ref);
        if (room.state !== 'paired') throw conflict();
        return room.policy;
    }

    function remember(room, reason) {
        if (!room.transfer) return;
        const ref = {code:room.code,pairSeq:room.pairSeq,generation:0,transferId:room.transfer.transferId};
        const value = {reason:room.transfer.paused ? 'paused' : reason, until:now()+180000};
        if (reason === 'received') {
            value.outcome = room.outcome;
            if (room.batch && room.batch.index+1 < room.sizes.length) value.more = true;
        }
        for (const role of ['sender','receiver']) {
            results.set(key(ref,tokenFor(room,role)), {...value,role});
        }
        while (results.size > 4096) {
            results.delete(results.keys().next().value);
            evictions++;
        }
    }
    let evictions = 0;

    function result(ref, token, receiverOnly=false) {
        if (!token || typeof token !== 'string' || !Number.isSafeInteger(ref.pairSeq) ||
            ref.generation !== 0 || typeof ref.transferId !== 'string' || !CODE_PATTERN.test(ref.code)) return {state:'unknown'};
        const room = rooms.get(ref.code);
        if (room && room.state !== 'closed' && now() > room.expiresAt) closeRoom(room,'expired');
        const record = results.get(key(ref,token));
        if (record && now() < record.until && (!receiverOnly || record.role === 'receiver')) {
            const {reason,outcome} = record;
            return {state:'finished',reason,...(outcome ? {outcome} : {}),...(record.more ? {more:true} : {})};
        }
        if (room?.state === 'paired' && room.pairSeq === ref.pairSeq &&
            room.transfer?.transferId === ref.transferId && [room.senderToken,room.receiverToken].includes(token))
            return {state:'pending'};
        return {state:'unknown'};
    }

    function tokenFor(room, role) {
        return role === 'sender' ? room.senderToken : room.receiverToken;
    }

    function publicRoom(room) {
        return {
            code: room.code,
            state: room.state,
            createdAt: room.createdAt,
            expiresAt: room.expiresAt,
            peerPresent: !!room.receiverToken,
            name: room.name,
            size: room.size,
            type: room.type
        };
    }

    function activeCount() {
        let count = 0;
        for (const room of rooms.values()) if (room.state !== 'closed') count += 1;
        return count;
    }

    function roomOrThrow(code) {
        if (typeof code !== 'string' || !CODE_PATTERN.test(code)) throw fail(400, '无效的取件码', 'code_invalid');
        const room = rooms.get(code);
        if (!room) throw fail(404, '取件码不存在或已过期', 'not_found');
        return room;
    }

    function checkExpiry(room) {
        if (room.state !== 'closed' && now() > room.expiresAt) {
            closeRoom(room, 'expired');
            throw fail(410, '取件码已过期', 'expired');
        }
    }

    function participantOrThrow(code, token) {
        const room = roomOrThrow(code);
        if (typeof token !== 'string' || !token) throw fail(403, '会话凭据无效', 'token_invalid');
        if (token === room.senderToken) return { room, role: 'sender' };
        if (room.receiverToken && token === room.receiverToken) return { room, role: 'receiver' };
        throw fail(403, '会话凭据无效', 'token_invalid');
    }

    function snapshot(room, role, after, observe = false) {
        const queue = observe ? room.queues[role].filter(item => item.seq > after) : room.queues[role];
        return {
            role,
            state: room.state,
            expiresAt: room.expiresAt,
            peerPresent: !!room.receiverToken,
            messages: queue.slice(),
            next: queue.length ? queue[queue.length - 1].seq : after
        };
    }

    function trim(room, role, after) {
        const queue = room.queues[role];
        let index = 0;
        while (index < queue.length && queue[index].seq <= after) {
            room.queuedBytes[role] -= queue[index].size || 0;
            index += 1;
        }
        if (room.queuedBytes[role] < 0) room.queuedBytes[role] = 0;
        if (index) queue.splice(0, index);
    }

    function resolveWaiters(room, role) {
        const waiters = room.waiters[role];
        if (!waiters || waiters.size === 0) return;
        for (const waiter of [...waiters]) {
            waiter.resolve(snapshot(room, role, waiter.after, waiter.observe));
        }
    }

    function enqueue(room, role, message) {
        if (!tokenFor(room, role)) return;
        const queue = room.queues[role];
        const size = Buffer.byteLength(JSON.stringify(message), 'utf8');
        if (room.state !== 'closed'
            && (queue.length >= limits.maxQueue || room.queuedBytes[role] + size > limits.maxQueueBytes)) {
            closeRoom(room, 'overflow');
            return;
        }
        const entry = { seq: ++room.seq[role], at: now(), size, ...message };
        queue.push(entry);
        room.queuedBytes[role] += size;
        resolveWaiters(room, role);
        return entry.seq;
    }

    function closeRoom(room, reason) {
        if (room.state === 'closed') return;
        remember(room, reason);
        room.state = 'closed';
        room.closedAt = now();
        room.expiresAt = now();
        const receipt = room.transfer && reason === 'received'
            ? {transferId:room.transfer.transferId,outcome:room.outcome,pairSeq:room.pairSeq,generation:0} : {};
        enqueue(room, 'sender', { type: 'control', event: reason, ...receipt });
        if (reason !== 'received') enqueue(room, 'receiver', { type: 'control', event: reason });
        resolveWaiters(room, 'sender');
        resolveWaiters(room, 'receiver');
    }

    function touch(room) {
        if (room.state === 'waiting') return;
        room.expiresAt = now() + limits.activeTtlMs;
    }

    function normalizeMessage(fromRole, message) {
        if (!message || typeof message !== 'object') throw fail(400, '信令格式无效', 'signal_invalid');
        const type = message.type;
        if (!MESSAGE_TYPES.has(type)) throw fail(400, '信令类型无效', 'signal_invalid');

        if (type === 'offer' || type === 'answer') {
            if (type === 'offer' && fromRole !== 'sender') throw fail(400, '只有发送方可以创建连接', 'signal_invalid');
            if (type === 'answer' && fromRole !== 'receiver') throw fail(400, '只有接收方可以应答', 'signal_invalid');
            const sdp = message.sdp;
            if (typeof sdp !== 'string' || sdp.length === 0) throw fail(400, '连接描述无效', 'signal_invalid');
            if (Buffer.byteLength(sdp, 'utf8') > MAX_SDP_BYTES) throw fail(413, '连接描述过大', 'signal_too_large');
            return { type, sdp };
        }

        if (type === 'candidate') {
            const value = message.candidate;
            if (value == null) return { type, candidate: null };
            if (typeof value !== 'object') throw fail(400, '网络候选无效', 'signal_invalid');
            const candidate = {
                candidate: String(value.candidate || ''),
                sdpMid: value.sdpMid == null ? null : String(value.sdpMid).slice(0, 64),
                sdpMLineIndex: Number.isInteger(value.sdpMLineIndex) ? value.sdpMLineIndex : null
            };
            if (value.usernameFragment != null) candidate.usernameFragment = String(value.usernameFragment).slice(0, 256);
            if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_CANDIDATE_BYTES) {
                throw fail(413, '网络候选过大', 'signal_too_large');
            }
            return { type, candidate };
        }

        const event = message.event;
        if (!CLIENT_CONTROL_EVENTS.has(event)) throw fail(400, '控制信令无效', 'signal_invalid');
        if (event === 'received' && fromRole !== 'receiver') throw fail(400, '只有接收方可以确认保存', 'signal_invalid');
        if (fromRole !== 'sender' && ['start', 'relay-pending', 'relay'].includes(event)) {
            throw fail(400, '此控制信令仅允许发送方使用', 'signal_invalid');
        }
        if (event === 'relay') {
            const code = message.code;
            if (typeof code !== 'string' || !/^[a-z]{2,6}-\d{3}$/.test(code)) {
                throw fail(400, '回退取件码无效', 'signal_invalid');
            }
            return { type: 'control', event, code };
        }
        return { type: 'control', event };
    }

    function create(input = {}) {
        const size = input.size;
        const offered = negotiate(input, supported);
        const strict = input.policy === 'direct-only';
        if (strict && !offered.length) throw fail(409,'仅直连需要新版双方支持','policy');
        if (!Number.isInteger(size) || size <= 0) throw fail(400, '文件大小无效', 'size_invalid');
        const diskOnly = size > limits.maxFileBytes;
        if (diskOnly && !(Number.isSafeInteger(size) && size <= limits.maxDiskBytes &&
            input.diskOnly === true && offered.includes('receipt1'))) {
            throw fail(413, '文件过大或未启用流式保存', 'too_large');
        }
        // 只登记大小，后续文件名在核码后由数据通道发送。
        const sizes = offered.includes('receipt1') ? input.batchSizes : undefined;
        if (sizes !== undefined && (!Array.isArray(sizes) || sizes.length < 2 || sizes.length > 100 ||
            sizes[0] !== size || sizes.some(n=>!Number.isSafeInteger(n) || n<=0 ||
                !(n<=limits.maxFileBytes || n<=limits.maxDiskBytes)))) {
            throw fail(400,'批量文件大小无效','batch_invalid');
        }
        if (activeCount() >= limits.maxRooms) throw fail(503, '实时分享繁忙，请稍后再试', 'busy');

        let code = null;
        for (let attempt = 0; attempt < 50; attempt += 1) {
            const candidate = newCode();
            if (typeof candidate === 'string' && CODE_PATTERN.test(candidate) && !rooms.has(candidate)) {
                code = candidate;
                break;
            }
        }
        if (!code) throw fail(503, '实时分享繁忙，请稍后再试', 'busy');

        const token = newToken();
        const room = {
            code,
            senderToken: token, offered, sizes, diskOnly, strict, allowRestart:input.iceRestart === true,
            receiverToken: null,
            name: cleanName(input.name),
            size,
            type: cleanType(input.type),
            createdAt: now(),
            expiresAt: now() + limits.waitingTtlMs,
            state: 'waiting',
            seq: { sender: 0, receiver: 0 },
            queues: { sender: [], receiver: [] },
            queuedBytes: { sender: 0, receiver: 0 },
            waiters: { sender: new Set(), receiver: new Set() }
        };
        rooms.set(code, room);
        return { role: 'sender', token, expiresAt: room.expiresAt, room: publicRoom(room), code };
    }

    function join(code, input = {}) {
        const room = roomOrThrow(code);
        if (room.state === 'closed') throw fail(410, '会话已结束', 'closed');
        checkExpiry(room);
        if (room.receiverToken) throw fail(409, '这个取件码已被接收方使用', 'occupied');

        const token = newToken();
        const caps = negotiate(input, room.offered);
        if (room.diskOnly && !(caps.includes('receipt1') && input.diskReady === true)) {
            throw fail(409, '大文件需要支持保存到磁盘的新版浏览器，请换用桌面浏览器取件', 'disk_required');
        }
        const batch = room.sizes && caps.includes('receipt1') && input.batchReady === true;
        if (batch && input.diskReady !== true && room.sizes.some(size=>size>limits.maxFileBytes))
            throw fail(409,'队列含大文件，需要支持保存到磁盘的浏览器','disk_required');
        room.batch = batch ? {index:0, ids:new Set()} : null;
        const strict = room.strict || input.policy === 'direct-only';
        if (strict && !caps.length) throw fail(409,'仅直连需要新版双方支持','policy');
        room.policy = strict ? 'direct-only' : 'direct-or-turn';
        room.caps = caps;
        room.acks = {};
        const pair = caps.length ? {caps, policy:room.policy, generation:0, pairSeq:room.seq.sender+1} : {};
        // 可靠信令仅接受第一个 SDP。旧端和未协商的配对不接收重启标记。
        room.restart = !caps.length && room.allowRestart && input.iceRestart === true;
        if (room.restart) pair.iceRestart = true;
        if (room.batch) pair.batchSizes = room.sizes.slice();
        room.receiverToken = token;
        room.state = 'paired';
        room.expiresAt = now() + limits.activeTtlMs;
        room.pairSeq = enqueue(room, 'sender', { type: 'control', event: 'peer-joined', ...pair });
        return { ...pair, ...(caps.length ? {receiverBaseSeq:room.seq.receiver} : {}), role: 'receiver', token, expiresAt: room.expiresAt, room: publicRoom(room) };
    }

    function send(code, token, message, pairSeq, envelope = {}) {
        const ref = {code, pairSeq, generation:envelope.generation, transferId:message?.transferId};
        if (message?.type === 'control' && message.event === 'received' && ref.transferId) {
            const prior = result(ref, token, true);
            if (prior.state === 'finished') {
                if (!prior.outcome || prior.outcome !== message.outcome) throw conflict();
                return {ok:true,closed:!prior.more};
            }
        }
        const { room, role } = participantOrThrow(code, token);
        checkExpiry(room);
        if (room.state === 'closed') throw fail(410, '会话已结束', 'closed');
        const normalized = normalizeMessage(role, message);
        if (room.caps?.length) {
            current(room,ref);
            if (normalized.type !== 'control') {
                const {tx} = envelope;
                const previous = room.acks[role];
                const expectedTx = (previous?.tx || 0) + 1;
                const fingerprint = digest(JSON.stringify(normalized));
                if (previous && previous.tx === tx && previous.fingerprint === fingerprint)
                    return {ok:true,acceptedThrough:tx};
                if (tx !== expectedTx) throw Object.assign(fail(409,'信令序号不连续','signal_gap'),{expectedTx});
                if ((tx === 1) === (normalized.type === 'candidate') || normalized.candidate === null) throw conflict();
                if (room.policy === 'direct-only' && /\btyp\s+relay\b/i.test(normalized.sdp || normalized.candidate.candidate))
                    throw fail(409,'仅直连禁止中继','policy');
                Object.assign(normalized,{pairSeq,generation:0,tx});
                const target = role === 'sender' ? 'receiver' : 'sender';
                if (room.queues[target].length >= limits.maxQueue ||
                    room.queuedBytes[target]+Buffer.byteLength(JSON.stringify(normalized)) > limits.maxQueueBytes) {
                    closeRoom(room,'overflow');
                    throw fail(413,'信令队列已满','overflow');
                }
                room.acks[role] = {tx,fingerprint};
                touch(room);
                enqueue(room,target,normalized);
                return {ok:true,acceptedThrough:tx};
            }
            if (room.caps.includes('receipt1') && ['start','received'].includes(normalized.event)) {
                const {transferId,mode,outcome} = message;
                if (typeof transferId !== 'string' || !/^[\w-]{16,64}$/.test(transferId)) throw conflict();
                if (normalized.event === 'start') {
                    if (room.relayState === 'prepared' || room.relayState === 'delivered') throw conflict();
                    if (room.batch && message.index !== room.batch.index) throw conflict();
                    const diskOnly = room.batch ? room.sizes[room.batch.index] > limits.maxFileBytes : room.diskOnly;
                    if ((diskOnly && mode !== 'disk') || !['disk','download'].includes(mode)) throw conflict();
                    if (room.transfer) {
                        if (room.transfer.transferId !== transferId || room.transfer.mode !== mode) throw conflict();
                        return {ok:true,closed:false};
                    }
                    if (room.batch?.ids.has(transferId)) throw conflict();
                    room.batch?.ids.add(transferId);
                    room.transfer = {transferId,mode};
                    Object.assign(normalized,{transferId,mode,pairSeq,generation:0});
                } else {
                    if (room.transfer?.transferId !== transferId ||
                        outcome !== (room.transfer.mode === 'disk' ? 'disk_closed' : 'download_requested')) throw conflict();
                    room.outcome = outcome;
                }
            }
        }
        // 首次加入是发送队列的第一个事件。离开保留上次序号，阻止旧取消关闭等待中的房间。
        if (normalized.type !== 'control' && message.iceRestart === true) {
            if (!room.restart) throw conflict();
            normalized.iceRestart = true;
        }
        if (role === 'sender' && room.pairSeq !== undefined) {
            const legacy = room.pairSeq === 1 && pairSeq === undefined;
            if (!room.receiverToken || (!legacy && pairSeq !== room.pairSeq)) {
                throw fail(409, '接收方已变更，请等待重新配对', 'pair_changed');
            }
        }
        if (normalized.event === 'received' && room.batch && room.batch.index+1 < room.sizes.length) {
            remember(room,'received');
            const receipt = {type:'control',event:'file-received',transferId:room.transfer.transferId,
                pairSeq:room.pairSeq,generation:0,outcome:room.outcome,index:room.batch.index};
            room.batch.index++;
            room.transfer = null;
            room.outcome = null;
            touch(room);
            enqueue(room,'sender',receipt);
            return {ok:true,closed:false};
        }
        if (normalized.event === 'cancel' || normalized.event === 'received') {
            // 保持原取消事件兼容旧端，仅当前接收方能声明当前磁盘传输已暂停。
            if (normalized.event === 'cancel' && message.pausedTransferId !== undefined) {
                if (role !== 'receiver' || room.transfer?.mode !== 'disk' ||
                    room.transfer.transferId !== message.pausedTransferId) throw conflict();
                room.transfer.paused = true;
            }
            closeRoom(room, normalized.event === 'cancel' ? 'cancelled' : 'received');
            return { ok: true, closed: true };
        }
        if (role === 'sender' && !room.receiverToken) {
            throw fail(409, '接收方尚未加入', 'no_peer');
        }
        // 同房间的发送凭据跨配对复用。中转一旦准备过，换人后只能独立分享。
        // 尚未准备过的房间仍可在确认换人后首次准备中转。
        const fixed = room.caps?.includes('receipt1');
        if (fixed && ['relay-pending','relay'].includes(normalized.event) &&
            (room.transfer || room.batch?.index || room.relayState === 'delivered')) throw conflict();
        if (normalized.event === 'relay-pending') {
            if (room.relayState === 'retired' || room.queues.sender.some(item => item.event === 'peer-left')) {
                throw fail(409, '中转接收方已变更', 'no_peer');
            }
            if (fixed && room.relayState === 'prepared') return {ok:true,closed:false};
            room.relayState = 'prepared';
        }
        if (normalized.event === 'relay' && room.relayState !== 'prepared') {
            throw fail(409, '中转接收方已变更', 'no_peer');
        }
        if (fixed && normalized.event === 'relay') room.relayState = 'delivered';
        touch(room);
        enqueue(room, role === 'sender' ? 'receiver' : 'sender', normalized);
        return { ok: true, closed: room.state === 'closed' };
    }

    // 长轮询：没有新消息时最多挂起 pollTimeoutMs。返回的 next 是客户端下次应该
    // 带回来的游标；消息只有在下一次请求确认游标后才会从队列里删除。
    function poll(code, token, after, observe = false) {
        const { room, role } = participantOrThrow(code, token);
        checkExpiry(room);
        const cursor = Number.isInteger(after) && after >= 0 ? after : 0;
        // 送码与清房仅观察，不裁剪队列，也不替换主轮询。每端至多一个观察者。
        if (observe && role !== 'sender') throw conflict();
        if (observe || room.caps?.length) {
            if (cursor > room.seq[role]) throw conflict();
            for (const waiter of room.waiters[role]) {
                if (waiter.observe !== observe) continue;
                if (observe) throw conflict();
                waiter.resolve(snapshot(room, role, waiter.after));
            }
        }
        if (!observe) trim(room, role, cursor);

        const immediate = snapshot(room, role, cursor, observe);
        if (immediate.messages.length > 0) return { promise: Promise.resolve(immediate), cancel() {} };
        if (room.state === 'closed') throw fail(410, '会话已结束', 'closed');

        touch(room);
        let settled = false;
        let timer = null;
        const waiter = { after: cursor, observe, resolve: null };
        const promise = new Promise(resolve => {
            waiter.resolve = value => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                room.waiters[role].delete(waiter);
                resolve(value);
            };
            room.waiters[role].add(waiter);
            // 送码和清房观察只有 25 秒客户端预算，保留默认的 5 秒往返余量。
            const waitMs = observe ? Math.min(limits.pollTimeoutMs, DEFAULTS.pollTimeoutMs) : limits.pollTimeoutMs;
            timer = setTimeout(() => waiter.resolve(snapshot(room, role, cursor, observe)), waitMs);
        });
        return { promise, cancel: () => waiter.resolve(snapshot(room, role, cursor, observe)) };
    }

    // 接收方离开时把这一轮的信令全部作废。
    // 只清令牌不清队列的话，下一个接收方 after=0 会先读到上一轮的
    // offer/candidate；它的 handleOffer 又会因为已有 pc 而忽略新 offer。
    function dropReceiver(room) {
        for (const waiter of [...room.waiters.receiver]) {
            waiter.resolve({
                role: 'receiver',
                state: room.state,
                expiresAt: room.expiresAt,
                peerPresent: false,
                messages: [],
                next: waiter.after
            });
        }
        room.waiters.receiver.clear();
        room.queues.sender.length = 0;
        room.queues.receiver.length = 0;
        room.queuedBytes.sender = 0;
        room.queuedBytes.receiver = 0;
        room.receiverToken = null;
    }

    function leave(code, token) {
        const { room, role } = participantOrThrow(code, token);
        checkExpiry(room);
        if (room.state === 'closed') return { ok: true, role, closed: true };
        if (role === 'sender' || room.batch) {
            closeRoom(room, 'cancelled');
            return { ok: true, role, closed: true };
        }
        if (room.transfer) remember(room,'peer-left');
        room.transfer = null;
        room.caps = [];
        room.acks = {};
        dropReceiver(room);
        if (['prepared','delivered'].includes(room.relayState)) room.relayState = 'retired';
        room.state = 'waiting';
        room.expiresAt = now() + limits.waitingTtlMs;
        enqueue(room, 'sender', { type: 'control', event: 'peer-left' });
        return { ok: true, role, closed: false };
    }

    function meta(code) {
        if (typeof code !== 'string' || !CODE_PATTERN.test(code)) return { exists: false };
        const room = rooms.get(code);
        if (!room) return { exists: false };
        return {
            exists: true,
            state: room.state,
            expired: room.state !== 'closed' && now() > room.expiresAt,
            peerPresent: !!room.receiverToken,
            expiresAt: room.expiresAt
        };
    }

    function sweep() {
        const current = now();
        let closed = 0;
        let removed = 0;
        for (const [id,record] of results) if (current >= record.until) results.delete(id);
        for (const room of [...rooms.values()]) {
            if (room.state === 'closed') {
                if (current - room.closedAt > limits.closedTtlMs) {
                    rooms.delete(room.code);
                    removed += 1;
                }
            } else if (current > room.expiresAt) {
                closeRoom(room, 'expired');
                closed += 1;
            }
        }
        return { closed, removed };
    }

    function stats() {
        return {
            rooms: rooms.size,
            active: activeCount(),
            waiters: [...rooms.values()].reduce((sum, room) => sum + room.waiters.sender.size + room.waiters.receiver.size, 0),
            queueBytes: [...rooms.values()].reduce((sum, room) => sum + room.queuedBytes.sender + room.queuedBytes.receiver, 0)
        };
    }

    return {
        create, ice, result, resultStats: () => ({records:results.size,evictions}),
        join,
        // 路由在扣限流额度前先验令牌，避免匿名请求按请求体里的码
        // 把任意会话的发送/轮询预算打满。
        authenticate: participantOrThrow,
        send,
        poll,
        leave,
        meta,
        sweep,
        stats,
        has: code => rooms.has(code)
    };
}

module.exports = {
    createRtcSessionStore,
    CODE_PATTERN,
    MESSAGE_TYPES,
    CLIENT_CONTROL_EVENTS,
    MAX_SDP_BYTES,
    MAX_CANDIDATE_BYTES
};

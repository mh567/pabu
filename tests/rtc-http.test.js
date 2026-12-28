'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('./helpers/installation');

function rtcHeaders(token, extra = {}) {
    return { 'X-Pabu-Rtc-Token': token, ...extra };
}

async function capacitySite(t, fault = '') {
    const app = await installation(t, { env: {
        NODE_OPTIONS: '--require="' + require.resolve('./helpers/rtc-capacity.cjs') + '"',
        RTC_TEST_FAULT: fault
    } });
    await app.start();
    return app;
}

test('RTC 容量满时创建返回固定繁忙提示，释放后可再次创建', async t => {
    const app = await capacitySite(t);
    const create = () => app.request('/api/rtc/room', { body: { name: 'demo.txt', size: 10 } });
    const first = await create();
    assert.equal(first.status, 200);
    const room = await first.json();
    const full = await create();
    assert.equal(full.status, 503);
    const result = await full.json();
    const release = await app.request('/api/rtc/room/' + room.code, {
        method: 'DELETE',
        headers: rtcHeaders(room.token, { 'X-Pabu-Request': '1', Origin: app.base })
    });
    assert.equal(release.status, 200);
    assert.equal((await release.json()).closed, true);
    assert.equal((await create()).status, 200);
    assert.deepEqual(result, { code: 'busy', error: '实时分享繁忙，请稍后再试' });
});

for (const [method, status, code, expected] of [
    ['create', 503, 'busy', '实时分享繁忙，请稍后再试'],
    ['create', 503, 'unavailable', '服务器内部错误'],
    ['create', 500, 'busy', '服务器内部错误'],
    ['join', 503, 'busy', '服务器内部错误']
]) {
    test(`RTC 容量错误映射及脱敏 ${method} ${status} ${code}`, async t => {
        const app = await capacitySite(t, [method, status, code].join(':'));
        const res = method === 'create'
            ? await app.request('/api/rtc/room', { body: { size: 10 } })
            : await app.request('/api/rtc/join', { body: { code: '12345' } });
        assert.equal(res.status, status);
        assert.deepEqual(await res.json(), { code, error: expected });
    });
}

test('HTTP RTC signaling pairs two browsers and closes on cancel', async t => {
    const app = await installation(t, { env: { PABU_RTC_POLL_TIMEOUT: '40' } });
    await app.start();

    const configResponse = await app.request('/api/rtc/config');
    assert.equal(configResponse.status, 200);
    const config = await configResponse.json();
    assert.ok(Array.isArray(config.iceServers));
    assert.ok(config.maxFileBytes > 0);

    const roomResponse = await app.request('/api/rtc/room', {
        body: { name: '说明.txt', size: 10, type: 'text/plain' }
    });
    assert.equal(roomResponse.status, 200);
    const room = await roomResponse.json();
    assert.match(room.code, /^[1-9]\d{4}$/);
    assert.equal(room.role, 'sender');
    assert.equal(typeof room.token, 'string');

    const joinResponse = await app.request('/api/rtc/join', { body: { code: room.code } });
    assert.equal(joinResponse.status, 200);
    const joined = await joinResponse.json();
    assert.equal(joined.role, 'receiver');
    assert.equal(joined.room.name, '说明.txt');

    const secondJoin = await app.request('/api/rtc/join', { body: { code: room.code } });
    assert.equal(secondJoin.status, 409);

    const sendOffer = await app.request('/api/rtc/send', {
        body: { code: room.code, message: { type: 'offer', sdp: 'v=0 offer' } },
        headers: rtcHeaders(room.token)
    });
    assert.equal(sendOffer.status, 200);

    const receiverPollResponse = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: 0 },
        headers: rtcHeaders(joined.token)
    });
    assert.equal(receiverPollResponse.status, 200);
    const receiverPoll = await receiverPollResponse.json();
    assert.deepEqual(receiverPoll.messages.map(message => message.type), ['offer']);

    const sendAnswer = await app.request('/api/rtc/send', {
        body: { code: room.code, message: { type: 'answer', sdp: 'v=0 answer' } },
        headers: rtcHeaders(joined.token)
    });
    assert.equal(sendAnswer.status, 200);

    const senderPollResponse = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: 0 },
        headers: rtcHeaders(room.token)
    });
    const senderPoll = await senderPollResponse.json();
    assert.deepEqual(senderPoll.messages.map(message => message.type), ['control', 'answer']);
    assert.equal(senderPoll.messages[0].event, 'peer-joined');

    const emptyPoll = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: senderPoll.next },
        headers: rtcHeaders(joined.token)
    });
    assert.equal(emptyPoll.status, 200);
    assert.deepEqual((await emptyPoll.json()).messages, []);

    const forbidden = await app.request('/api/rtc/send', {
        body: { code: room.code, message: { type: 'offer', sdp: 'x' } },
        headers: rtcHeaders('wrong-token')
    });
    assert.equal(forbidden.status, 403);

    const cancelled = await app.request(`/api/rtc/room/${room.code}`, {
        method: 'DELETE',
        headers: rtcHeaders(room.token, { 'X-Pabu-Request': '1', Origin: app.base })
    });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).closed, true);

    const receiverCancel = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: 0 },
        headers: rtcHeaders(joined.token)
    });
    assert.equal(receiverCancel.status, 200);
    const receiverCancelBody = await receiverCancel.json();
    assert.deepEqual(receiverCancelBody.messages.map(message => message.event), ['cancelled']);

    const gone = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: receiverCancelBody.next },
        headers: rtcHeaders(joined.token)
    });
    assert.equal(gone.status, 410);
});

test('TURN 只下发短期凭据，不暴露静态用户名密码', async t => {
    const ice = JSON.stringify([
        { urls: 'stun:stun.example.com:3478' },
        { urls: 'turn:turn.example.com:3478', username: 'static-user', credential: 'static-pass' }
    ]);
    const app = await installation(t, { env: { PABU_RTC_ICE_SERVERS: ice, PABU_RTC_TURN_SECRET: 'secret' } });
    await app.start();

    const config = await (await app.request('/api/rtc/config')).json();
    const stun = config.iceServers.find(server => server.urls.startsWith('stun:'));
    const turn = config.iceServers.find(server => server.urls.startsWith('turn:'));
    assert.deepEqual(stun, { urls: 'stun:stun.example.com:3478' });
    assert.match(turn.username, /^\d+:pabu$/);
    assert.notEqual(turn.username, 'static-user');
    assert.notEqual(turn.credential, 'static-pass');
    assert.equal(typeof turn.credential, 'string');
});

test('没有 TURN 密钥时不下发 TURN 地址', async t => {
    const ice = JSON.stringify([{ urls: 'turn:turn.example.com:3478' }]);
    const app = await installation(t, { env: { PABU_RTC_ICE_SERVERS: ice } });
    await app.start();

    const config = await (await app.request('/api/rtc/config')).json();
    assert.equal(config.iceServers.some(server => server.urls.startsWith('turn:')), false);
});

test('加入取件码按 IP 限流', async t => {
    const app = await installation(t, { env: { PABU_RTC_POLL_TIMEOUT: '40' } });
    await app.start();

    let last;
    for (let attempt = 0; attempt < 31; attempt++) {
        last = await app.request('/api/rtc/join', { body: { code: '12345' } });
    }
    assert.equal(last.status, 429);
});

test('RTC endpoints require the same-origin header and validate tokens', async t => {
    const app = await installation(t, { env: { PABU_RTC_POLL_TIMEOUT: '40' } });
    await app.start();

    const csrf = await fetch(`${app.base}/api/rtc/room`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: app.base },
        body: JSON.stringify({ name: 'a.txt', size: 10 })
    });
    assert.equal(csrf.status, 403);

    const missing = await app.request('/api/rtc/join', { body: { code: '12345' } });
    assert.equal(missing.status, 404);

    const room = await (await app.request('/api/rtc/room', {
        body: { name: 'a.txt', size: 10, type: 'text/plain' }
    })).json();

    const badToken = await app.request('/api/rtc/poll', {
        body: { code: room.code, after: 0 },
        headers: rtcHeaders('nope')
    });
    assert.equal(badToken.status, 403);

    const badMessage = await app.request('/api/rtc/send', {
        body: { code: room.code, message: { type: 'control', event: 'peer-joined' } },
        headers: rtcHeaders(room.token)
    });
    assert.equal(badMessage.status, 400);
});

// 使用真实客户端和隔离 HTTP 服务。只替换浏览器文件接口与网络调度。
function rtcClient(fetch, download = () => {}, timers = []) {
    const window = { addEventListener() {} };
    const document = {
        addEventListener() {}, body: { appendChild() {} },
        createElement: () => ({ click: download, remove() {} })
    };
    const source = require('node:fs').readFileSync(require.resolve('../public/rtc-transfer.js'), 'utf8');
    require('node:vm').runInNewContext(source, {
        window, document, fetch, Blob, AbortController,
        URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
        setTimeout(fn) { timers.push(fn); }, clearTimeout, clearInterval
    });
    return window.RtcTransfer;
}

async function pair(t) {
    const app = await installation(t, { env: { PABU_RTC_POLL_TIMEOUT: '40' } });
    await app.start();
    const sender = await (await app.request('/api/rtc/room', { body: { name: 'fixture', size: 1 } })).json();
    const { code } = sender;
    const join = () => app.request('/api/rtc/join', { body: { code } });
    const receiver = await (await join()).json();
    assert.equal(receiver.role, 'receiver');
    const control = (token, event) => app.request('/api/rtc/send', {
        headers: rtcHeaders(token), body: { code, message: { type: 'control', event } }
    });
    const leave = token => app.request('/api/rtc/room/' + code, {
        method: 'DELETE', headers: rtcHeaders(token, { 'X-Pabu-Request': '1', Origin: app.base })
    });
    const poll = (after = 0) => app.request('/api/rtc/poll', {
        headers: rtcHeaders(sender.token), body: { code, after }
    });
    return { app, code, sender, receiver, join, control, leave, poll };
}

for (const action of ['取消', '写盘', '下载']) {
    test('PAB-35 接收端' + action + '后立即关闭，延迟终止信令也不能释放旧码', async t => {
        const { app, code, receiver, join, poll } = await pair(t);
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const sends = [], deletes = [], events = [], saved = [];
        const client = rtcClient((path, options) => {
            const send = () => fetch(app.base + path, {
                ...options, headers: { ...options.headers, Origin: app.base }
            });
            if (options.method === 'DELETE') {
                deletes.push(send());
                return deletes.at(-1);
            }
            events.push(JSON.parse(options.body).message.event);
            sends.push(gate.then(send));
            return sends.at(-1);
        }, () => saved.push('下载'));
        Object.assign(client, { code, token: receiver.token, mode: 'receive', active: true,
            incoming: receiver.room, expected: 1, receivedBytes: 1, receivedChunks: [new Uint8Array([1])] });
        if (action === '写盘') {
            client.streaming = true;
            client.writable = { async close() { saved.push('写盘'); }, async abort() {} };
        }
        if (action === '取消') client.cancel();
        else await client.finishReceive();
        client.close();
        client.cancel();
        await Promise.all(deletes);
        release();
        const results = await Promise.all(sends);
        assert.deepEqual(saved, action === '取消' ? [] : [action]);
        assert.equal((await join()).status, 410);
        assert.equal(deletes.length, 0);
        assert.deepEqual(events, [action === '取消' ? 'cancel' : 'received']);
        assert.deepEqual(results.map(r => r.status), [200]);
        const final = await (await poll()).json();
        assert.equal(final.state, 'closed');
        assert.deepEqual(final.messages.map(m => m.event), ['peer-joined', action === '取消' ? 'cancelled' : 'received']);
    });
}

test('PAB-35 发送端挂起时完成即失效，迟到删除不吞完成回执', async t => {
    const { sender, receiver, control, join, leave, poll } = await pair(t);
    const result = await control(receiver.token, 'received');
    assert.equal(result.status, 200);
    assert.equal((await join()).status, 410);
    assert.equal((await result.json()).closed, true);
    for (const token of [receiver.token, sender.token]) {
        assert.equal((await (await leave(token)).json()).closed, true);
        assert.equal((await control(token, 'cancel')).status, 410);
    }
    assert.equal((await control(receiver.token, 'received')).status, 410);
    const final = await (await poll()).json();
    assert.deepEqual(final.messages.map(m => m.event), ['peer-joined', 'received']);
    assert.equal((await poll(final.next)).status, 410);
});

test('PAB-35 发送方不能伪造接收完成，合法离开仍可重配，旧凭据失效', async t => {
    const { sender, receiver, control, join, leave } = await pair(t);
    assert.equal((await control(sender.token, 'received')).status, 400);
    assert.equal((await control('invalid', 'received')).status, 403);
    assert.equal((await join()).status, 409);
    assert.equal((await (await leave(receiver.token)).json()).closed, false);
    const again = await join();
    assert.equal(again.status, 200);
    const next = await again.json();
    for (const event of ['received','cancel']) assert.equal((await control(receiver.token, event)).status, 403);
    assert.equal((await leave(receiver.token)).status, 403);
    assert.equal((await join()).status, 409);
    assert.equal((await control(next.token, 'cancel')).status, 200);
    assert.equal((await join()).status, 410);
});

function receiving(download) {
    const events = [];
    const client = rtcClient(async (path, options) => {
        events.push(options.method === 'DELETE' ? 'DELETE' : JSON.parse(options.body).message.event);
        return new Response('{}');
    }, download);
    Object.assign(client, { mode: 'receive', active: true, code: '12345', token: 'first',
        incoming: { name: 'fixture' }, expected: 1, receivedBytes: 1, receivedChunks: [new Uint8Array([1])] });
    return { client, events };
}

test('PAB-35 取消期间写盘迟到完成不污染下一次配对', async () => {
    const { client, events } = receiving();
    let finish;
    client.streaming = true;
    client.writable = { close: () => new Promise(resolve => { finish = resolve; }), async abort() {} };
    const pending = client.finishReceive();
    await Promise.resolve();
    assert.equal(typeof finish, 'function');
    client.cancel();
    client.resetSession();
    client.token = 'next';
    finish();
    await pending;
    assert.deepEqual(events, ['cancel']);
    assert.equal(client.finished, false);
});

test('PAB-35 重复结束帧只关闭一次写入目标并只发一条完成信令', async () => {
    const { client, events } = receiving();
    let closed = 0;
    client.streaming = true;
    client.writable = { async close() { closed++; }, async abort() {} };
    await Promise.all([client.finishReceive(), client.finishReceive()]);
    assert.equal(closed, 1);
    assert.deepEqual(events, ['received']);
});

test('PAB-35 分片写入失败后迟到的结束帧不能触发空下载或成功回执', async () => {
    let downloads = 0;
    const { client, events } = receiving(() => downloads++);
    client.receivedChunks = [];
    client.streaming = true;
    client.writable = { async write() { throw new Error('磁盘已满'); }, async abort() {} };
    client.writeChunk(new Uint8Array([1]));
    await client.writeChain;
    await client.finishReceive();
    assert.equal(downloads, 0);
    assert.equal(client.finished, false);
    assert.deepEqual(events, []);
});

test('PAB-35 下载异常、写盘关闭失败及文件不完整均不确认成功，失败不会自动中转', async () => {
    for (const failure of ['download','close','short']) {
        const { client, events } = receiving(() => { throw new Error('禁止下载'); });
        client.options.onFallback = () => events.push('upload');
        if (failure === 'close') {
            client.streaming = true;
            client.writable = { async close() { throw new Error('无法保存'); }, async abort() {} };
        }
        if (failure === 'short') client.receivedBytes = 0;
        await client.finishReceive();
        assert.equal(client.finished, false);
        assert.deepEqual(events, []);
        client.cancel();
        assert.deepEqual(events, ['cancel']);
    }
    const { client, events } = receiving();
    client.mode = 'send';
    client.options.onFallback = () => events.push('upload');
    client.onConnectionFailed('直连超时');
    assert.deepEqual(events, []);
    client.cancel();
    assert.deepEqual(events, ['DELETE']);
});

test('PAB-35 关闭后迟到的轮询响应不能取消新会话', async () => {
    let resolve;
    const client = rtcClient(() => new Promise(done => { resolve = done; }));
    Object.assign(client, { code:'12345', token:'first', mode:'receive' });
    const pending = client.pollLoop();
    client.close({keepRoom:true});
    client.resetSession();
    client.token = 'next';
    resolve(Response.json({state:'closed', next:2, messages:[{type:'control',event:'cancelled'}]}));
    await pending;
    assert.equal(client.closed, false);
    assert.equal(client.after, 0);
});

test('PAB-35 发送端旧回执的延迟清理不能关闭新房间', () => {
    const timers = [], requests = [];
    const client = rtcClient(async path => { requests.push(path); return Response.json({}); }, undefined, timers);
    Object.assign(client, { mode:'send', code:'12345', token:'old' });
    client.handleControl({type:'control',event:'received'});
    client.onRoomGone();
    client.resetSession();
    Object.assign(client, { mode:'send', code:'54321', token:'new' });
    for (const fn of timers) fn();
    assert.equal(client.closed, false);
    assert.deepEqual(requests, []);
});

test('PAB-35 取消后迟到的中转准备响应不能启动上传', async () => {
    let ready, uploads = 0;
    const client = rtcClient(async (path, options) => {
        if (options.method !== 'DELETE') {
            assert.equal(JSON.parse(options.body).message.event, 'relay-pending');
            await new Promise(resolve => { ready = resolve; });
        }
        return Response.json({});
    });
    Object.assign(client, { mode:'send', code:'12345', token:'old', peerJoined:true, options:{ onFallback() { uploads++; } } });
    const pending = client.fallback();
    client.cancel();
    ready();
    await pending;
    assert.equal(uploads, 0);
});

test('PAB-35 终止请求网络异常只用原凭据补发一次，明确拒绝不重试', async () => {
    for (const event of ['cancel','received']) {
        for (const status of [0, 503, 403, 410]) {
            const calls = [];
            const client = rtcClient(async (path, options) => {
                calls.push([path, options.headers['X-Pabu-Rtc-Token'], options.body]);
                if (!status) throw new Error('断网');
                return Response.json({}, {status});
            });
            Object.assign(client, { mode:'receive', token:'original', code:'12345', expected:1,
                incoming:{ name:'fixture' }, receivedBytes:1, receivedChunks:[new Uint8Array([1])] });
            if (event === 'cancel') client.cancel();
            else await client.finishReceive();
            client.close();
            client.resetSession();
            Object.assign(client, { code:'54321', token:'next' });
            await new Promise(resolve => setImmediate(resolve));
            const expected = ['/api/rtc/send','original',JSON.stringify({code:'12345',message:{type:'control',event}})];
            assert.deepEqual(calls, status === 0 || status === 503 ? [expected,expected] : [expected]);
        }
    }
});

test('PAB-35 旧分片写入失败和数据通道关闭不能中断新接收', async () => {
    const { client } = receiving();
    const channel = {close() {}};
    client.bindChannel(channel);
    client.writable = { async write() { throw new Error('写入失败'); }, async abort() {} };
    client.writeChunk(new Uint8Array([1]));
    const pending = client.writeChain;
    client.cancel();
    client.resetSession();
    client.token = 'new';
    const next = { async abort() {} };
    client.writable = next;
    await pending;
    assert.equal(client.writable, next);
    channel.onclose();
    assert.equal(client.writable, next);
});

require('./rtc-repair-inflight.cjs');

for(const mode of ['fixed','']){
    test('G01 长轮询配置随服务端返回 '+(mode||'兼容'),async t=>{
        const app=await installation(t,{env:{PABU_RTC_V2:mode,PABU_RTC_POLL_TIMEOUT:'43000'}});
        await app.start();
        const config=await (await app.request('/api/rtc/config?v=2')).json();
        assert.equal(config.pollTimeoutMs,43000);
    });
}

test('跨网 HTTP 重启能力双向协商并传递新一轮描述和候选',async t=>{
    const app=await installation(t,{env:{PABU_RTC_POLL_TIMEOUT:'40'}});
    await app.start();
    const post=async(path,body,token)=>{
        const res=await app.request('/api/rtc/'+path,{body,headers:token?rtcHeaders(token):{}});
        assert.equal(res.status,200);
        return res.json();
    };
    const {code,token}=await post('room',{name:'fixture',size:1,iceRestart:true});
    const peer=await post('join',{code,iceRestart:true});
    const [joined]=(await post('poll',{code,after:0},token)).messages;
    assert.equal(peer.iceRestart,true);
    assert.equal(joined.iceRestart,true);
    for (const [from,to,type,after] of [[token,peer.token,'offer',0],[peer.token,token,'answer',joined.seq]]) {
        for (const message of [{type,sdp:'v=0'},{type:'candidate',candidate:{candidate:'candidate:fixture'}}])
            await post('send',{code,pairSeq:joined.seq,message:{...message,iceRestart:true}},from);
        const {messages}=await post('poll',{code,after},to);
        assert.deepEqual(messages.map(m=>[m.type,m.iceRestart]),[[type,true],['candidate',true]]);
    }
});

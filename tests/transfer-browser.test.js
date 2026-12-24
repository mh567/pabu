'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    release,
    verifyRemoval,
    verifyCopy,
    verifyJoin,
    firstChunk,
    inspectPage
} = require('./helpers/transfer-checks.cjs');

for (const reason of ['timeout', 'input', 'receipt', 'transfer', 'request', 'new page']) {
    test('收发回收保留现场 ' + reason, async () => {
        const closed = [];
        const contexts = [0, 1].map((id) => {
            const page = { id };
            const pages = [page];
            return {
                pages: () => [...pages],
                close: async () => closed.push(id),
                check: async () => {
                    if (id) return;
                    if (reason === 'new page') pages.push({});
                    else if (['timeout', 'request'].includes(reason)) throw Error(reason);
                    else {
                        const field = { value: ' ' };
                        const state = {
                            retained: reason === 'receipt',
                            discard() {
                                closed.push('discard');
                            }
                        };
                        const ok = require('node:vm').runInNewContext('(' + inspectPage + ')([])', {
                            window: {
                                dispatchEvent() {},
                                app: { transferActive: reason === 'transfer' },
                                receiptState: state
                            },
                            document: {
                                querySelector: () => null,
                                querySelectorAll: () => (reason === 'input' ? [field] : [])
                            },
                            Event,
                            dispatchEvent() {}
                        });
                        assert.equal(field.value, ' ');
                        if (!ok) throw Error(reason);
                    }
                }
            };
        });
        await assert.rejects(
            release(contexts, async () => closed.push('browser')),
            /保留/
        );
        assert.deepEqual(closed, [1]);
    });
}

test('只接受当前终态 410，席位冲突必须为 409', () => {
    verifyJoin(410, 410);
    verifyJoin(409, 409);
    assert.throws(() => verifyJoin(404, 410));
    assert.throws(() => verifyJoin(410, 409));
});
test('副本再保存同时限制授权和下载次数', () => {
    verifyCopy(1, 1);
    for (const pair of [
        [0, 1],
        [1, 0],
        [2, 1],
        [1, 2]
    ])
        assert.throws(() => verifyCopy(...pair));
});
test('撤销核验同时要求单次成功、无元数据和无残留文件', () => {
    const good = { count: 1, status: 200, success: true, exists: false, remaining: 0 };
    verifyRemoval(good);
    for (const bad of [
        { count: 2 },
        { count: 0 },
        { status: 403 },
        { success: false },
        { exists: true },
        { remaining: 1 }
    ]) {
        assert.throws(() => verifyRemoval({ ...good, ...bad }));
    }
});
test('首片必须确实抵达，超时不能继续取样', async () => {
    await firstChunk(Promise.resolve(), 100);
    await assert.rejects(firstChunk(new Promise(() => {}), 5), /首片/);
});

test('分片请求结束必须核对唯一请求、原地址、状态和完整回执', () => {
    const { confirmedChunks } = require('./helpers/transfer-checks.cjs');
    const url = 'http://127.0.0.1/api/file/sample/chunk/0';
    const receipt = { url, success: true, received: 1 };
    const put = { method: () => 'PUT', url: () => url };
    const observed = new Set([put]);
    assert.ok(confirmedChunks([put], observed, [receipt]));
    assert.ok(!confirmedChunks([put], new Set(), [receipt]));
    assert.ok(!confirmedChunks([put], observed, []));
    for (const change of [{ success: false }, { received: 2 }, { url: url + '1' }]) {
        assert.ok(!confirmedChunks([put], observed, [{ ...receipt, ...change }]));
    }
    assert.ok(!confirmedChunks([put, put], observed, [receipt]));
    assert.ok(!confirmedChunks([put], observed, [receipt, receipt]));
    const post = { ...put, method: () => 'POST' };
    assert.ok(!confirmedChunks([post], new Set([post]), [receipt]));
});

test('同页两处取件输入按原节点及原值逐一核验', () => {
    const first = { value: 'one' },
        next = { value: 'two' };
    const owned = [first, next].map((field) => ({ field, value: field.value }));
    const check = (nodes) =>
        require('node:vm').runInNewContext('(' + inspectPage + ')(owned)', {
            owned,
            window: { dispatchEvent() {} },
            document: { querySelector: () => null, querySelectorAll: () => nodes },
            Event
        });
    assert.ok(check([first, next]));
    assert.ok(!check([first, { ...next }]));
    first.value += ' ';
    assert.ok(!check([first, next]));
});

// 真实宿主登记事件和执行 release，合成对象仅代替浏览器及回环服务。
async function hostFixture(name = 'cancelUpload', exists = false) {
    const { EventEmitter } = require('node:events');
    const { contextFor } = require('./helpers/transfer-host.cjs');
    const base = 'http://127.0.0.1:4000';
    const closed = [];
    const c = new EventEmitter();
    const p = Object.assign(new EventEmitter(), {
        url: () => base + '/',
        context: () => c,
        mainFrame: () => p,
        frames: () => [p],
        waitForFunction: async () => {},
        isDetached: () => false,
        evaluate: async (fn) => (fn === inspectPage ? true : [])
    });
    Object.assign(c, {
        pages: () => [p],
        addInitScript: async () => {},
        close: async () => closed.push('context')
    });
    const site = { base, request: async () => ({ status: 200, json: async () => ({ exists }) }) };
    await contextFor({ newContext: async () => c }, {}, site, name, () => {});
    c.emit('page', p);
    function request(method, path, event = 'requestfailed', status = 200, data = {}) {
        const q = {
            method: () => method,
            url: () => base + path,
            headers: () => data.headers || {},
            response: async () => res
        };
        const res = { request: () => q, status: () => status, json: async () => data.body };
        c.emit('request', q);
        if (event === 'requestfinished') c.emit('response', res);
        c.emit(event, q);
        return q;
    }
    return { c, closed, request, end: () => release([c], async () => closed.push('browser')) };
}

for (const method of ['POST', 'PUT', 'DELETE']) {
    test('真实收发宿主保留结果未知的 ' + method, async () => {
        const f = await hostFixture();
        const q = f.request(method, '/api/file/example/finish');
        f.c.emit('requestfinished', q);
        await assert.rejects(f.end(), /保留/);
        assert.deepEqual(f.closed, []);
    });
}
test('普通读取结束、轮询取消及明确拒绝可归还', async () => {
    const f = await hostFixture();
    f.request('GET', '/api/file/example/meta', 'requestfinished');
    f.request('GET', '/api/file/example/meta');
    f.request('POST', '/api/rtc/poll');
    f.request('POST', '/api/rtc/join', 'requestfinished', 409);
    await f.end();
    assert.deepEqual(f.closed, ['context', 'browser']);
});
test('仅绑定已核销的第二片，保留其他失败写入', async () => {
    for (const mode of ['unverified', 'remaining', 'other', 'wrong', 'ok']) {
        const f = await hostFixture('cancelUpload', mode === 'remaining');
        const chunk = f.request('PUT', '/api/file/example/chunk/1');
        const result = { count: 1, status: 200, success: true, exists: mode === 'remaining', remaining: 0 };
        if (mode === 'other') f.request('POST', '/api/file/init');
        if (mode === 'wrong') assert.throws(() => f.c.confirmCancelledChunk(chunk, 'different', result));
        if (mode === 'remaining') assert.throws(() => f.c.confirmCancelledChunk(chunk, 'example', result));
        if (['other', 'ok'].includes(mode)) f.c.confirmCancelledChunk(chunk, 'example', result);
        if (mode === 'ok') {
            await f.end();
            assert.deepEqual(f.closed, ['context', 'browser']);
        } else {
            await assert.rejects(f.end(), /保留/);
            assert.deepEqual(f.closed, []);
        }
    }
});

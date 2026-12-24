'use strict';

// 保留第 55 轮独立诊断入口，同时纳入常规回归。
require('./share-short-stream.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const { grants } = require('./helpers/relay-download.cjs');

for (const fault of ['empty', 'near', 'silent-close', 'long', 'exact']) {
    test('PAB31 隔离 HTTP 下载结算边界 ' + fault, async t => {
        const {site, path, first, second, download} = await grants(t, 'boundary.bin', fault);
        // 保持默认长连接。异常流必须由服务端结束，避免靠客户端超时释放占用。
        const signal = AbortSignal.timeout(2000);
        const response = await fetch(site.base + path + '/download', {
            headers: {'X-Pabu-Grant': first}, signal
        });
        if (fault === 'exact') {
            assert.equal(response.status, 200);
            assert.deepEqual(Buffer.from(await response.arrayBuffer()),
                Buffer.concat([Buffer.alloc(36, 1), Buffer.alloc(30, 2)]));
            assert.equal((await download(second)).status, 403);
        } else {
            if (fault === 'empty' || fault === 'long') {
                assert.equal(response.status, 500);
                await response.text();
            } else {
                assert.equal(response.status, 200);
                await assert.rejects(response.arrayBuffer());
                assert.equal(signal.aborted, false, '异常响应必须主动结束');
            }
            assert.equal((await download(first)).status, 403);
            const access = await site.request(path + '/access', {body:{pin:'2468'}});
            assert.equal(access.status, 200);
            const grant = await access.json();
            assert.equal(grant.remainingDownloads, 1);
            const retry = await download(grant.token);
            assert.equal(retry.status, 200);
            assert.equal((await retry.arrayBuffer()).byteLength, 66);
            assert.equal((await download(second)).status, 403);
        }
        assert.equal((await (await site.request(path + '/meta')).json()).exists, false);
    });
}

const fs = require('node:fs');
const {join} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

async function waitForMarker(site, name) {
    const until = Date.now() + 3000;
    while (!fs.existsSync(join(site.dir, name))) {
        assert.ok(Date.now() < until, '等待隔离服务标记超时 ' + name);
        await delay(5);
    }
}

async function verifyPlaintext(bytes, key) {
    assert.equal(bytes.length, 66);
    for (const [start, end, expected] of [[0, 36, 'abcdefgh'], [36, 66, 'ij']]) {
        const iv = bytes.subarray(start, start + 12);
        const plain = await crypto.subtle.decrypt({name:'AES-GCM', iv}, key, bytes.subarray(start + 12, end));
        assert.equal(Buffer.from(plain).toString(), expected);
    }
}

for (const fault of ['extra', 'split', 'error', 'close', 'cancel']) {
    test('PAB31 完整前缀后 ' + fault, {timeout: 12000}, async t => {
        const {site, path, first, second, download, key} = await grants(t, 'prefix.bin', 'prefix-' + fault);
        const signal = AbortSignal.timeout(6000);
        const res = await fetch(site.base + path + '/download', {headers:{'X-Pabu-Grant':first}, signal});
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-length'), '66');
        const reader = res.body.getReader();
        let received = Buffer.alloc(0);
        while (received.length < 65) {
            const part = await reader.read();
            assert.equal(part.done, false);
            received = Buffer.concat([received, part.value]);
        }
        if (received.length === 66) {
            await verifyPlaintext(received, key);
            assert.equal((await reader.read()).done, true);
            t.diagnostic('源流未结束，客户端已完整解密两块');
        }
        // 单独连接检查占用，避免完整前缀让客户端提前复用第一条连接。
        const status = await new Promise((resolve, reject) => {
            require('node:http').get(site.base + path + '/download', {
                agent:false, headers:{'X-Pabu-Grant':second}, signal
            }, response => {
                response.resume();
                resolve(response.statusCode);
            }).on('error', reject);
        });
        assert.equal(status, 409);
        if (fault === 'cancel') {
            await reader.cancel();
            if (received.length < 66) await waitForMarker(site, 'source-closed');
        }
        fs.writeFileSync(join(site.dir, 'release-prefix'), '');
        await waitForMarker(site, 'prefix-released');
        if (fault !== 'cancel' && received.length < 66) await assert.rejects(reader.read());
        assert.equal(signal.aborted, false);
        assert.equal((await download(first)).status, 403);
        const retry = await download(second);
        t.diagnostic(JSON.stringify({received: received.length, retry: retry.status}));
        assert.equal(retry.status, 200);
        await verifyPlaintext(Buffer.from(await retry.arrayBuffer()), key);
        assert.equal((await download(second)).status, 403);
        assert.equal((await (await site.request(path + '/meta')).json()).exists, false);
        assert.equal(received.length, 65, '正常 EOF 前必须保留最后一个字节');
    });
}

test('PAB31 隔离 HTTP 大文件慢读保持背压和单次结算', {timeout: 20000}, async t => {
    const {installation} = require('./helpers/installation');
    const {createHash} = require('node:crypto');
    const site = await installation(t, {env:{
        DOWNLOAD_FAULT:'slow-reader', NODE_OPTIONS:'--require="' + require.resolve('./helpers/download-fault.cjs') + '"'
    }});
    await site.start();
    const {code} = await (await site.request('/api/file/code', {body:{}})).json();
    const path = '/api/file/' + code;
    const chunkSize = 1024 * 1024, chunkBytes = chunkSize + 28, count = 24;
    const storedSize = chunkBytes * count;
    const init = await site.request('/api/file/init', {body:{
        code, name:'large.bin', size:chunkSize * count, storedSize, chunkSize, chunkBytes, downloads:1, ttl:5
    }});
    assert.equal(init.status, 200);
    const uploadHeaders = {'X-Pabu-Upload': (await init.json()).uploadToken};
    const expected = createHash('sha256');
    for (let i = 0; i < count; i++) {
        const body = Buffer.alloc(chunkBytes, i);
        expected.update(body);
        const put = await fetch(site.base + path + '/chunk/' + i, {method:'PUT', body,
            headers:{...uploadHeaders,Origin:site.base, 'X-Pabu-Request':'1', 'Content-Type':'application/octet-stream'}});
        assert.equal(put.status, 200);
        await put.text();
    }
    assert.equal((await site.request(path + '/finish', {body:{},headers:uploadHeaders})).status, 200);
    const grant = async () => (await (await site.request(path + '/access', {body:{}})).json()).token;
    const first = await grant(), second = await grant();
    const download = token => site.request(path + '/download', {headers:{'X-Pabu-Grant':token}});
    const res = await download(first);
    assert.equal(res.status, 200);
    const actual = createHash('sha256');
    let bytes = 0;
    for await (const chunk of res.body) {
        if (!bytes) {
            await waitForMarker(site, 'paused-bytes');
            const paused = Number(fs.readFileSync(join(site.dir, 'paused-bytes'), 'utf8'));
            t.diagnostic(JSON.stringify({paused, storedSize}));
            assert.ok(paused > 0 && paused < storedSize);
            assert.equal((await download(second)).status, 409);
        }
        actual.update(chunk);
        bytes += chunk.length;
    }
    assert.equal(bytes, storedSize);
    assert.equal(actual.digest('hex'), expected.digest('hex'));
    assert.equal((await download(second)).status, 403);
    assert.equal((await (await site.request(path + '/meta')).json()).exists, false);
});

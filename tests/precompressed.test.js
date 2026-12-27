'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { assets } = require('../lib/precompressed');
const { installation } = require('./helpers/installation');

test('两种预压缩产物逐字节匹配发布原件', () => {
    for (const name of assets) {
        const source = fs.readFileSync('public/' + name);
        for (const [ext, decode] of [['.br', zlib.brotliDecompressSync], ['.gz', zlib.gunzipSync]]) {
            const bytes = fs.readFileSync('lib/precompressed/' + name + ext);
            assert.ok(bytes.length < source.length, name);
            assert.ok(decode(bytes).equals(source), name);
        }
    }
});

test('静态预压缩协商、条件请求、HEAD 和未压缩范围读取', async t => {
    const site = await installation(t);
    await site.start();
    const read = (encoding, headers={}, method='GET') => site.request('/v3/home.js', {
        method, headers: { 'Accept-Encoding': encoding, ...headers }
    });
    const raw = fs.readFileSync(site.dir + '/public/v3/home.js');
    const tags = new Set();
    for (const [accept, encoding] of [['gzip, deflate, br, zstd','br'],['gzip,br;q=0.2','gzip'],['identity',null]]) {
        const res = await read(accept);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-encoding'), encoding);
        assert.match(res.headers.get('content-type'), /javascript/);
        assert.match(res.headers.get('vary'), /Accept-Encoding/i);
        assert.ok(Buffer.from(await res.arrayBuffer()).equals(raw));
        const tag = res.headers.get('etag');
        assert.ok(tag);
        tags.add(tag);
        const check = await read(accept, {'If-None-Match':tag,'Cache-Control':'max-age=0'});
        assert.equal(check.status, 304);
        const head = await read(accept, {}, 'HEAD');
        assert.equal(head.headers.get('etag'),tag);
        assert.equal(head.headers.get('content-encoding'), encoding);
        assert.equal((await head.arrayBuffer()).byteLength,0);
    }
    assert.equal(tags.size,3);
    const range = await read('identity', { Range:'bytes=0-9' });
    assert.equal(range.status,206);
    assert.ok(Buffer.from(await range.arrayBuffer()).equals(raw.subarray(0,10)));
});

test('静态回退时拒绝过期、损坏或缺失的压缩件', async t => {
    const site = await installation(t);
    await site.start();
    const css = path.join(site.dir,'public/v3/ui.css');
    const br = path.join(site.dir,'lib/precompressed/v3/ui.css.br');
    const check = async () => {
        const res = await site.request('/v3/ui.css',{headers:{'Accept-Encoding':'br'}});
        assert.equal(res.status,200);
        assert.equal(await res.text(), fs.readFileSync(css,'utf8'));
    };
    await check();
    fs.appendFileSync(css,'\n/* rollback */');
    await check();
    fs.writeFileSync(br,'broken');
    await check();
    fs.unlinkSync(br);
    await check();
});

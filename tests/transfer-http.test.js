'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('./helpers/installation');

// 8 字节明文分片，AES-GCM 信封 28 字节。10 字节文件正好两个分片。
const CHUNK_SIZE = 8;
const CHUNK_BYTES = 36;
const SIZE = 10;
const STORED_SIZE = 66;
const FIRST = Buffer.alloc(CHUNK_BYTES, 1);
const LAST = Buffer.alloc(SIZE - CHUNK_SIZE + 28, 2);

function putChunk(app, code, index, buffer, uploadToken) {
    return fetch(`${app.base}/api/file/${code}/chunk/${index}`, {
        method: 'PUT',
        headers: {
            'Content-Type': 'application/octet-stream',
            'X-Pabu-Request': '1',
            ...(uploadToken ? {'X-Pabu-Upload': uploadToken} : {}),
            Origin: app.base
        },
        body: buffer
    });
}

test('HTTP relay transfer: upload, PIN gate, one download and deletion', async t => {
    const app = await installation(t, { env: { PABU_TRANSFER_CHUNK_SIZE: String(CHUNK_SIZE), PABU_TRANSFER_MAX_FILE: '1024' } });
    await app.start();

    const limits = await (await app.request('/api/file/limits')).json();
    assert.equal(limits.chunkSize, CHUNK_SIZE);
    assert.equal(limits.chunkBytes, CHUNK_BYTES);

    const { code } = await (await app.request('/api/file/code', { method: 'POST', body: {} })).json();
    assert.match(code, /^[a-z]{2,6}-\d{3}$/);

    const created = await app.request('/api/file/init', {
        body: {
            code,
            size: SIZE,
            storedSize: STORED_SIZE,
            chunkSize: CHUNK_SIZE,
            chunkBytes: CHUNK_BYTES,
            name: '说明.txt',
            type: 'text/plain',
            pin: '2468',
            ttl: 5
        }
    });
    assert.equal(created.status, 200);
    const {uploadToken} = await created.json();

    assert.equal((await putChunk(app, code, 0, FIRST, uploadToken)).status, 200);
    assert.equal((await putChunk(app, code, 1, LAST, uploadToken)).status, 200);
    assert.equal((await app.request(`/api/file/${code}/finish`, { body: {}, headers:{'X-Pabu-Upload':uploadToken} })).status, 200);

    const meta = await (await app.request(`/api/file/${code}/meta`)).json();
    assert.equal(meta.exists, true);
    assert.equal(meta.hasPin, true);
    assert.equal(meta.uploading, false);

    const wrongPin = await app.request(`/api/file/${code}/access`, { body: { pin: '0000' } });
    assert.equal(wrongPin.status, 403);

    const accessResponse = await app.request(`/api/file/${code}/access`, { body: { pin: '2468' } });
    assert.equal(accessResponse.status, 200);
    const access = await accessResponse.json();
    assert.equal(access.name, '说明.txt');
    assert.equal(access.size, SIZE);
    assert.equal(access.chunkCount, 2);

    const redirect = await fetch(`${app.base}/p/${code}`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), `/f/${code}`);

    const page = await fetch(`${app.base}/f/${code}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /下载并解密/);

    const download = await fetch(`${app.base}/api/file/${code}/download`, {
        headers: { 'X-Pabu-Grant': access.token }
    });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /attachment/);
    const body = Buffer.from(await download.arrayBuffer());
    assert.equal(body.length, STORED_SIZE);
    assert.deepEqual(body.subarray(0, CHUNK_BYTES), FIRST);
    assert.deepEqual(body.subarray(CHUNK_BYTES), LAST);

    const replay = await fetch(`${app.base}/api/file/${code}/download`, {
        headers: { 'X-Pabu-Grant': access.token }
    });
    assert.equal(replay.status, 403);

    const after = await (await app.request(`/api/file/${code}/meta`)).json();
    assert.equal(after.exists, false);
});

test('HTTP relay transfer rejects oversized chunks and missing files', async t => {
    const app = await installation(t, { env: { PABU_TRANSFER_CHUNK_SIZE: String(CHUNK_SIZE), PABU_TRANSFER_MAX_FILE: '1024' } });
    await app.start();

    assert.equal((await app.request('/api/file/tiger-999/meta')).status, 200);
    assert.equal((await (await app.request('/api/file/tiger-999/meta')).json()).exists, false);

    const { code } = await (await app.request('/api/file/code', { method: 'POST', body: {} })).json();
    const created = await app.request('/api/file/init', {
        body: {
            code,
            size: SIZE,
            storedSize: STORED_SIZE,
            chunkSize: CHUNK_SIZE,
            chunkBytes: CHUNK_BYTES,
            name: 'a.bin',
            type: 'application/octet-stream',
            ttl: 5
        }
    });

    const {uploadToken} = await created.json();
    const oversized = await putChunk(app, code, 0, Buffer.alloc(CHUNK_BYTES + 1), uploadToken);
    assert.equal(oversized.status, 413);

    const wrongType = await fetch(`${app.base}/api/file/${code}/chunk/0`, {
        method: 'PUT',
        headers: { 'X-Pabu-Upload': uploadToken, 'Content-Type': 'text/plain', 'X-Pabu-Request': '1', Origin: app.base },
        body: Buffer.alloc(CHUNK_BYTES)
    });
    assert.equal(wrongType.status, 415);

    const unknown = await app.request('/api/file/eagle-999/finish', { body: {} });
    assert.equal(unknown.status, 404);
});

require('./rtc-c02-reuse.cjs');

for(const kind of ['缺失','错误','领取凭据','另一文件','旧实例','正常取消'])test('PAB36 HTTP 撤销 '+kind,async t=>{
    const app=await installation(t,{env:{PABU_TRANSFER_CHUNK_SIZE:'8'}});
    await app.start();
    const code='lake-317',path='/api/file/'+code;
    const init=async key=>{
        const res=await app.request('/api/file/init',{body:{code:key,size:SIZE,storedSize:STORED_SIZE,
            chunkSize:CHUNK_SIZE,chunkBytes:CHUNK_BYTES,ttl:5,name:'fixture.txt'}});
        assert.equal(res.status,200);
        assert.equal(res.headers.get('cache-control'),'no-store');
        return res.json();
    };
    const cancel=token=>app.request(path,{method:'DELETE',headers:{Origin:app.base,'X-Pabu-Request':'1',
        ...(token?{'X-Pabu-Revoke':token}:{})}});
    const {revokeToken:old}=await init(code);
    assert.equal((await cancel(old)).status,200);
    assert.equal((await cancel(old)).status,200);
    const {revokeToken:current,uploadToken}=await init(code);
    const {revokeToken:other}=await init('tiger-123');
    if(kind==='正常取消'){
        assert.ok(typeof current==='string'&&current.length===43&&old!==current&&other!==current);
        assert.equal((await cancel(current)).status,200);
        assert.equal((await (await app.request(path+'/meta')).json()).exists,false);
        return;
    }
    const responses=[await putChunk(app,code,0,FIRST,uploadToken),await putChunk(app,code,1,LAST,uploadToken),
        await app.request(path+'/finish',{body:{},headers:{'X-Pabu-Upload':uploadToken}}),await app.request(path+'/meta'),
        await app.request(path+'/access',{body:{}})];
    const bodies=[];
    for(const r of responses){
        assert.equal(r.status,200);
        bodies.push(await r.json());
    }
    const grant=bodies.at(-1).token;
    const attempt={'错误':'x'.repeat(43),'领取凭据':grant,'另一文件':other,'旧实例':old}[kind];
    const rejected=await cancel(attempt);
    assert.equal(rejected.status,403);
    assert.ok(current&&grant&&grant!==current);
    const download=token=>app.request(path+'/download',{headers:{'X-Pabu-Grant':token}});
    assert.equal((await download(current)).status,403);
    assert.deepEqual(Buffer.from(await (await download(grant)).arrayBuffer()),Buffer.concat([FIRST,LAST]));
    assert.equal((await download(grant)).status,403);
    const outputs=JSON.stringify([bodies,await rejected.json(),await app.capturedLogs()]);
    for(const secret of [old,current,other])assert.ok(!outputs.includes(secret));
});

for(const stage of ['chunk','finish'])test('PAB36 HTTP 旧请求正文等待期间复用 '+stage,{timeout:10000},async t=>{
    const app=await installation(t,{env:{PABU_TRANSFER_CHUNK_SIZE:'8'}});
    await app.start();
    const code='lake-317',path='/api/file/'+code;
    const init=async()=> (await (await app.request('/api/file/init',{body:{
        code,size:SIZE,storedSize:STORED_SIZE,chunkSize:CHUNK_SIZE,chunkBytes:CHUNK_BYTES,ttl:5
    }})).json());
    const {revokeToken:old,uploadToken:previous}=await init();
    const chunk=stage==='chunk';
    const headers={'X-Pabu-Request':'1',Origin:app.base};
    const reply=Promise.withResolvers();
    const req=require('node:http').request(app.base+path+(chunk?'/chunk/0':'/finish'),{
        method:chunk?'PUT':'POST',headers:{...headers,'X-Pabu-Upload':previous,'Content-Type':chunk?'application/octet-stream':'application/json',
            'Content-Length':chunk?CHUNK_BYTES:2,Expect:'100-continue'}
    },res=>{res.resume();reply.resolve(res.statusCode);});
    t.after(()=>req.destroy());
    req.on('error',reply.reject);
    const accepted=require('node:events').once(req,'continue');
    req.flushHeaders();
    await accepted;
    req.write(chunk?Buffer.alloc(1):'{');
    const deleted=await app.request(path,{method:'DELETE',headers:old?{...headers,'X-Pabu-Revoke':old}:headers});
    assert.equal(deleted.status,200);
    const {uploadToken}=await init();
    assert.equal((await putChunk(app,code,0,FIRST,uploadToken)).status,200);
    assert.equal((await putChunk(app,code,1,LAST,uploadToken)).status,200);
    req.end(chunk?Buffer.alloc(CHUNK_BYTES-1):'}');
    assert.equal(await reply.promise,409);
    assert.equal((await app.request(path+'/finish',{body:{},headers:{'X-Pabu-Upload':uploadToken}})).status,200);
    const grant=await (await app.request(path+'/access',{body:{}})).json();
    const result=await app.request(path+'/download',{headers:{'X-Pabu-Grant':grant.token}});
    assert.deepEqual(Buffer.from(await result.arrayBuffer()),Buffer.concat([FIRST,LAST]));
});

for (const stage of ['chunk', 'finish']) {
    for (const kind of ['缺失', '旧实例', '撤销', '领取', '正常']) {
        test('上传实例 HTTP ' + stage + ' ' + kind, async t => {
            const app = await installation(t, {env:{PABU_TRANSFER_CHUNK_SIZE:'8'}});
            await app.start();
            const code = 'lake-317', path = '/api/file/' + code;
            const init = async () => {
                const res = await app.request('/api/file/init', {body:{
                    code, size:SIZE, storedSize:STORED_SIZE, chunkSize:CHUNK_SIZE, chunkBytes:CHUNK_BYTES, ttl:5
                }});
                assert.equal(res.status, 200);
                assert.equal(res.headers.get('cache-control'), 'no-store');
                return res.json();
            };
            const headers = token => token ? {'X-Pabu-Upload':token} : {};
            const put = (token, i, body) => putChunk(app, code, i, body, token);
            const finish = token => app.request(path+'/finish',{body:{},headers:headers(token)});
            const download = token => app.request(path+'/download',{headers:{'X-Pabu-Grant':token}});
            const old = await init();
            for (const [i, body] of [FIRST,LAST].entries()) assert.equal((await put(old.uploadToken,i,body)).status,200);
            assert.equal((await finish(old.uploadToken)).status,200);
            const grant = (await (await app.request(path+'/access',{body:{}})).json()).token;
            assert.deepEqual(Buffer.from(await (await download(grant)).arrayBuffer()),Buffer.concat([FIRST,LAST]));
            const current = await init();
            const token = current.uploadToken;
            if (kind === '正常') {
                assert.ok(typeof token==='string' && /^[A-Za-z0-9_-]{43}$/.test(token));
                assert.equal(new Set([old.uploadToken,token,current.revokeToken,grant]).size,4);
                assert.equal((await app.request(path,{method:'DELETE',headers:{
                    Origin:app.base,'X-Pabu-Request':'1','X-Pabu-Revoke':token
                }})).status,403);
            }
            const visible = [];
            for (const [i, body] of [FIRST,LAST].entries()) {
                const res = await put(token,i,body);
                assert.equal(res.status,200);
                visible.push(await res.json());
            }
            if (kind !== '正常') {
                const wrong = {'旧实例':old.uploadToken,'撤销':current.revokeToken,'领取':grant}[kind];
                const res = stage==='finish' ? await finish(wrong) : await put(wrong,0,Buffer.alloc(CHUNK_BYTES,9));
                assert.equal(res.status,403);
                const data = await res.json();
                assert.match(data.error,/刷新.*重传/);
                visible.push(data);
            }
            const done = await finish(token);
            assert.equal(done.status,200);
            visible.push(await done.json(), await (await app.request(path+'/meta')).json());
            const access = await (await app.request(path+'/access',{body:{}})).json();
            visible.push(access);
            assert.equal((await download(token)).status,403);
            assert.deepEqual(Buffer.from(await (await download(access.token)).arrayBuffer()),Buffer.concat([FIRST,LAST]));
            assert.equal((await download(access.token)).status,403);
            visible.push(await app.capturedLogs());
            for (const secret of [token,old.uploadToken,current.revokeToken]) assert.ok(!JSON.stringify(visible).includes(secret));
        });
    }
}

test('075 文件撤销与领取授权互斥，重复撤销不冒充成功', async t => {
    const app = await installation(t, {env:{PABU_TRANSFER_CHUNK_SIZE:'8'}});
    await app.start();
    const code = 'lake-317', path = '/api/file/' + code;
    const create = async () => {
        const {uploadToken,revokeToken} = await (await app.request('/api/file/init',{body:{
            code,size:SIZE,storedSize:STORED_SIZE,chunkSize:CHUNK_SIZE,chunkBytes:CHUNK_BYTES,ttl:5,name:'fixture.txt'
        }})).json();
        await putChunk(app,code,0,FIRST,uploadToken);
        await putChunk(app,code,1,LAST,uploadToken);
        assert.equal((await app.request(path+'/finish',{body:{},headers:{'X-Pabu-Upload':uploadToken}})).status,200);
        return revokeToken;
    };
    const remove = token => app.request(path,{method:'DELETE',headers:{
        Origin:app.base,'X-Pabu-Request':'1','X-Pabu-Revoke':token,'X-Pabu-Result':'1'
    }});
    const take = () => app.request(path+'/access',{body:{}});
    const token = await create();
    assert.equal((await remove(token)).status,200);
    assert.equal((await remove(token)).status,404);
    assert.equal((await take()).status,404);
    const next = await create();
    assert.equal((await take()).status,200);
    assert.equal((await remove(next)).status,409);
    assert.equal((await app.request(path+'/meta')).status,200);
});

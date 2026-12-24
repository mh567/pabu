'use strict';
// 由 transfer-http.test.js 引入常规回归。运行 node --test tests/rtc-c02-reuse.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { installation } = require('./helpers/installation');

test('C02 核对元数据后原件释放，迟到撤销必须保留同码新实例', async t => {
    const server = await installation(t);
    await server.start();
    const limits = await (await server.request('/api/file/limits')).json();
    const window = { addEventListener() {} };
    const original = { name:'original', size:1, slice:()=>new Blob(['a']) };
    const next = { name:'next', size:2, slice:()=>new Blob(['bb']) };
    let code, checked, before, replacing = false, released, status;
    const results = [], receipts = [], notices = [], secrets = [];
    const meta = async () => (await server.request('/api/file/'+code+'/meta')).json();
    const transport = async (path, options) => {
        const send = () => fetch(server.base+path, {...options,headers:{...options.headers,Origin:server.base}});
        // 只控制合成码分配。两次初始化、分片、完成、元数据和删除都走隔离 HTTP。
        if (replacing && path === '/api/file/code') return Response.json({code});
        if (options.method === 'DELETE') {
            released = (await send()).status;
            replacing = true;
            await app.uploadFile(next,{limits,ttlMinutes:5});
            before = await meta();
            const response = await send();
            status = response.status;
            return response;
        }
        const response = await send();
        if (path==='/api/file/init') secrets.push((await response.clone().json()).revokeToken);
        if (path.endsWith('/meta')) checked = await response.clone().json();
        return response;
    };
    const src = fs.readFileSync(require.resolve('../public/app.js'),'utf8')
        .replace('    let app;', '    window.App=App; window.key=Crypto.deriveKey.bind(Crypto); let app;');
    vm.runInNewContext(src,{window,document:{readyState:'loading',addEventListener(){}},
        crypto,TextEncoder,AbortController,AbortSignal,DOMException,console,fetch:transport});
    const app = Object.assign(Object.create(window.App.prototype),{
        showTransferProgress:()=>({update(){},close(){}}),showToast(message){notices.push(message);},
        showPasteResult(value,pin,expiresAt,file){receipts.push([value,pin,expiresAt,file]);results.push([value,file.name]);}
    });
    const notifyRelay = (...args)=>{receipts.push(args);code=args[0];};
    notifyRelay.receivedFile = ()=>original;
    await app.uploadFile(original,{limits,ttlMinutes:15,notifyRelay});
    assert.equal(checked?.uploading,false);
    assert.equal(released,200);
    assert.deepEqual(results,[[code,'next']]);
    assert.equal(before.exists,true);
    assert.equal(before.uploading,false);
    assert.notEqual(before.expiresAt,checked.expiresAt);
    const after = await meta();
    t.diagnostic(JSON.stringify({released,lateDelete:status,before,after}));
    assert.deepEqual(after,before,'旧撤销不能删除同码新文件');
    assert.equal(status,403);
    assert.equal(secrets.length,2);
    assert.ok(secrets[0]&&secrets[1]&&secrets[0]!==secrets[1]);
    assert.ok(secrets.every(secret=>!JSON.stringify([receipts,notices,checked,after]).includes(secret)));
    assert.equal(app.transferActive,false);
    assert.equal(app.relayUploads,0);
    const path='/api/file/'+code;
    const grant=await (await server.request(path+'/access',{body:{}})).json();
    const download=()=>server.request(path+'/download',{headers:{'X-Pabu-Grant':grant.token}});
    const file=await download();
    assert.equal(file.status,200);
    const bytes=new Uint8Array(await file.arrayBuffer());
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},await window.key(code),bytes.slice(12));
    assert.equal(new TextDecoder().decode(plain),'bb');
    assert.equal((await download()).status,403);
    assert.equal((await meta()).exists,false);
});

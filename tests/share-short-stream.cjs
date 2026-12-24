'use strict';
// 独立下载完整性诊断。仅运行隔离 HTTP，模拟密文流正常提前结束。
const test=require('node:test');
const assert=require('node:assert/strict');
const {grants}=require('./helpers/relay-download.cjs');

test('短流正常 EOF 时释放占用，保留下一次完整领取',async t=>{
    const {site,path,first,second,download}=await grants(t,'short.bin','short');
    const response=await site.request(path+'/download',{headers:{'X-Pabu-Grant':first,Connection:'close'}});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-length'),'66');
    const reader=response.body.getReader();
    const part=await reader.read();
    assert.equal(part.value.byteLength,1);
    await assert.rejects(reader.read());
    const reused=await download(first);
    const meta=await (await site.request(path+'/meta')).json();
    const retry=await download(second);
    t.diagnostic(JSON.stringify({expected:66,received:part.value.byteLength,used:reused.status,exists:meta.exists,retry:retry.status}));
    assert.equal(reused.status,403);
    assert.equal(retry.status,200,'短流不得消耗剩余领取名额');
    assert.equal((await retry.arrayBuffer()).byteLength,66);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTransferStore } = require('../lib/transfer-store');

const MINUTE = 60 * 1000;

function makeStore(t, limits = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-transfer-'));
    let clock = 1_700_000_000_000;
    let token = 0;
    const store = createTransferStore({
        directory,
        limits: { tokenTtlMs: 10 * MINUTE, partialTtlMs: 60 * MINUTE, ...limits },
        now: () => clock,
        newToken: () => `token-${++token}`
    });
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return {
        store,
        directory,
        advance(ms) { clock += ms; },
        async ready() { await store.ready(); }
    };
}

function initInput(overrides = {}) {
    // 10 字节明文，8 字节分片，AES-GCM 每片 28 字节信封。
    return {
        code: 'tiger-123',
        size: 10,
        chunkSize: 8,
        chunkBytes: 36,
        storedSize: 66,
        name: 'note.txt',
        type: 'text/plain',
        ttlMs: 5 * MINUTE,
        ...overrides
    };
}

async function upload(store, code, first = Buffer.alloc(36, 1), last = Buffer.alloc(30, 2)) {
    const { uploadToken } = await store.init(initInput({ code }));
    await store.writeChunk(code, 0, first, uploadToken);
    await store.writeChunk(code, 1, last, uploadToken);
    await store.finish(code, uploadToken);
}

test('a finished transfer can be taken once and is removed afterwards', async t => {
    const { store } = makeStore(t);
    await upload(store, 'tiger-123');

    const info = store.meta('tiger-123');
    assert.equal(info.exists, true);
    assert.equal(info.uploading, false);

    const access = await store.access('tiger-123', null);
    assert.equal(access.size, 10);
    assert.equal(access.chunkCount, 2);
    assert.equal(access.storedSize, 66);

    const claimed = store.consumeToken(access.token, 'tiger-123');
    assert.equal(claimed.code, 'tiger-123');
    assert.equal(fs.statSync(claimed.filePath).size, 66);

    assert.throws(() => store.consumeToken(access.token, 'tiger-123'), /已使用/);
    assert.throws(() => store.consumeToken('unknown', 'tiger-123'), /无效/);

    assert.deepEqual(await claimed.complete(), { remaining: 0 });
    assert.equal(store.has('tiger-123'), false);
    assert.equal(fs.existsSync(claimed.filePath), false);
    assert.equal(store.stats().entries, 0);
});

test('the PIN locks the client IP after three failures without destroying the transfer', async t => {
    const { store } = makeStore(t, { pinMaxAttempts: 5 });
    const { uploadToken } = await store.init(initInput({ pin: '2468' }));
    await store.writeChunk('tiger-123', 0, Buffer.alloc(36), uploadToken);
    await store.writeChunk('tiger-123', 1, Buffer.alloc(30), uploadToken);
    await store.finish('tiger-123', uploadToken);

    await assert.rejects(store.access('tiger-123', '0000', '1.1.1.1'), /剩余 2 次/);
    await assert.rejects(store.access('tiger-123', '0000', '1.1.1.1'), /剩余 1 次/);
    await assert.rejects(store.access('tiger-123', '0000', '1.1.1.1'), /15 分钟后再试/);
    await assert.rejects(store.access('tiger-123', '2468', '1.1.1.1'), /15 分钟后再试/);
    assert.equal(store.meta('tiger-123').exists, true);

    // 换一个 IP 仍可取回
    const ok = await store.access('tiger-123', '2468', '2.2.2.2');
    assert.equal(ok.success, true);

    // 多 IP 累计达到熔断上限时销毁文件
    await assert.rejects(store.access('tiger-123', '0000', '3.3.3.3'), /剩余 2 次/);
    await assert.rejects(store.access('tiger-123', '0000', '4.4.4.4'), /已销毁/);
    assert.equal(store.meta('tiger-123').exists, false);
});

test('capacity ceilings refuse new transfers without touching existing ones', async t => {
    const { store } = makeStore(t, { maxEntries: 1, maxTotalBytes: 100 });
    await store.init(initInput({ code: 'tiger-123' }));
    await assert.rejects(store.init(initInput({ code: 'eagle-456' })), /繁忙/);
    assert.equal(store.has('tiger-123'), true);
});

test('oversized and malformed chunks are rejected', async t => {
    const { store } = makeStore(t);
    const { uploadToken } = await store.init(initInput());
    await assert.rejects(store.writeChunk('tiger-123', 0, Buffer.alloc(37), uploadToken), /分片过大/);
    await assert.rejects(store.writeChunk('tiger-123', 0, Buffer.alloc(35), uploadToken), /分片大小不正确/);
    await assert.rejects(store.writeChunk('tiger-123', 9, Buffer.alloc(36), uploadToken), /分片序号无效/);
});

test('finish refuses missing chunks and byte mismatches', async t => {
    const { store } = makeStore(t);
    const { uploadToken } = await store.init(initInput());
    await store.writeChunk('tiger-123', 0, Buffer.alloc(36), uploadToken);
    await assert.rejects(store.finish('tiger-123', uploadToken), /缺少 1 个分片/);
});

test('expiry and abandoned uploads are swept from disk', async t => {
    const { store, advance } = makeStore(t, { partialTtlMs: 30 * MINUTE });

    const { uploadToken } = await store.init(initInput({ code: 'tiger-123', ttlMs: MINUTE }));
    await store.writeChunk('tiger-123', 0, Buffer.alloc(36), uploadToken);
    await store.writeChunk('tiger-123', 1, Buffer.alloc(30), uploadToken);
    await store.finish('tiger-123', uploadToken);

    const { uploadToken: secondUpload } = await store.init(initInput({ code: 'eagle-456', ttlMs: 60 * MINUTE }));
    await store.writeChunk('eagle-456', 0, Buffer.alloc(36), secondUpload);

    advance(MINUTE + 1);
    assert.deepEqual(await store.sweep(), { removed: 1 });
    assert.equal(store.has('tiger-123'), false);
    assert.equal(store.has('eagle-456'), true);

    advance(30 * MINUTE);
    assert.deepEqual(await store.sweep(), { removed: 1 });
    assert.equal(store.has('eagle-456'), false);
});

test('tokens expire and cannot be replayed', async t => {
    const { store, advance } = makeStore(t, { tokenTtlMs: MINUTE });
    await upload(store, 'tiger-123');

    const access = await store.access('tiger-123', null);
    advance(MINUTE + 1);
    assert.throws(() => store.consumeToken(access.token), /已过期/);
});

test('access before finishing is refused', async t => {
    const { store } = makeStore(t);
    await store.init(initInput());
    await assert.rejects(store.access('tiger-123', null), /尚未上传完成/);
});

test('B07 两张有效凭据不能并发占用最后一次领取，中断后释放原占用', async t => {
    const {store}=makeStore(t);
    const code='tiger-123';
    await upload(store,code);
    const first=await store.access(code), second=await store.access(code);
    const claim=store.consumeToken(first.token,code);
    assert.throws(()=>store.consumeToken(second.token,code),/正在领取/);
    claim.release();
    const next=store.consumeToken(second.token,code);
    claim.release();
    const third=await store.access(code);
    assert.throws(()=>store.consumeToken(third.token,code),/正在领取/);
    await next.complete();
    assert.equal(store.has(code),false);
});

test('PAB31 取消后迟到完成及正常完成重复回调均只结算一次', async t => {
    const { store } = makeStore(t);
    const code = 'tiger-123';
    const { uploadToken } = await store.init(initInput({ downloads: 2 }));
    await store.writeChunk(code, 0, Buffer.alloc(36, 1), uploadToken);
    await store.writeChunk(code, 1, Buffer.alloc(30, 2), uploadToken);
    await store.finish(code, uploadToken);
    const claim = async () => store.consumeToken((await store.access(code)).token, code);
    const interrupted = await claim();
    const finished = await claim();
    interrupted.release();
    interrupted.release();
    await interrupted.complete();
    assert.equal((await store.access(code)).remainingDownloads, 2);
    await Promise.all([finished.complete(), finished.complete()]);
    finished.release();
    assert.equal((await store.access(code)).remainingDownloads, 1);
    const final = await claim();
    await interrupted.complete();
    await finished.complete();
    const spare = await store.access(code);
    assert.throws(() => store.consumeToken(spare.token, code), /正在领取/);
    await final.complete();
    assert.equal(store.has(code), false);
});

test('PAB31 等待占用释放期间凭据过期，跨码凭据保持原归属',async t=>{
    const {store,advance}=makeStore(t,{tokenTtlMs:1000});
    const a='tiger-123',b='lake-317';
    await upload(store,a);
    await upload(store,b);
    const first=store.consumeToken((await store.access(a)).token,a);
    const waiting=await store.access(a);
    assert.throws(()=>store.consumeToken(waiting.token,a),/正在领取/);
    advance(1001);
    first.release();
    assert.throws(()=>store.consumeToken(waiting.token,a),/过期/);
    const fresh=await store.access(a);
    assert.throws(()=>store.consumeToken(fresh.token,b),/无效/);
    await store.consumeToken(fresh.token,a).complete();
    assert.equal(store.has(a),false);
    assert.equal((await store.access(b)).remainingDownloads,1);
});

const fsp = require('node:fs/promises');

function pauseDisk(t, method, matches) {
    const original = fsp[method];
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    let waiting = true;
    t.mock.method(fsp, method, async (...args) => {
        if (waiting && matches(...args)) {
            waiting = false;
            entered.resolve();
            await resume.promise;
        }
        return original(...args);
    });
    t.after(() => resume.resolve());
    return { entered: entered.promise, resume: resume.resolve };
}

test('PAB36 并发初始化保留码及容量', async t => {
    const {store} = makeStore(t, {maxTotalBytes: 66});
    await store.ready();
    const hold = pauseDisk(t, 'open', () => true);
    const pending = store.init(initInput());
    await hold.entered;
    const other = await Promise.allSettled([store.init(initInput()), store.init(initInput({code:'lake-317'}))]);
    hold.resume();
    await pending;
    assert.deepEqual(other.map(r=>r.reason?.status), [409,503]);
    assert.equal(store.stats().bytes,66);
    assert.equal(store.stats().entries,1);
});

test('PAB36 初始化失败释放占用并允许原码重试', async t => {
    const {store}=makeStore(t,{maxEntries:1,maxTotalBytes:66});
    await store.ready();
    t.mock.method(fsp,'open',async()=>{throw Error('合成故障');},{times:1});
    await assert.rejects(store.init(initInput()),/合成故障/);
    assert.equal(store.stats().bytes,0);
    assert.equal(store.has('tiger-123'),false);
    await store.init(initInput());
    assert.equal(store.stats().bytes,66);
});

for(const phase of ['清理','过期扫描','旧写入','下载完成'])test('PAB36 同码复用 '+phase,async t=>{
    const {store,advance}=makeStore(t);
    const {code}=initInput();
    if(phase==='过期扫描')await store.init(initInput({code:'lake-317'}));
    const old=await store.init(initInput());
    const remove=()=>store.remove(code,old.revokeToken);
    let claim,settle;
    if(phase==='旧写入'){
        const hold=pauseDisk(t,'open',(_,flags)=>flags==='r+');
        const pending=store.writeChunk(code,0,Buffer.alloc(36,9), old.uploadToken);
        await hold.entered;
        await remove();
        settle=async()=>{hold.resume();return pending.catch(()=>null);};
    }else if(phase==='下载完成'){
        await store.writeChunk(code,0,Buffer.alloc(36,9), old.uploadToken);
        await store.writeChunk(code,1,Buffer.alloc(30,9), old.uploadToken);
        await store.finish(code, old.uploadToken);
        claim=store.consumeToken((await store.access(code)).token,code);
        await remove();
        settle=async()=>{await claim.complete();claim.release();};
    }else{
        const hold=pauseDisk(t,'rm',()=>true);
        advance(6*MINUTE);
        const pending=phase==='清理'?remove():store.sweep();
        await hold.entered;
        if(phase==='过期扫描')await remove();
        settle=async()=>{hold.resume();return pending;};
    }
    await upload(store,code);
    const grant=await store.access(code);
    const late=await settle();
    assert.equal(store.has(code),true);
    assert.equal(store.stats().bytes,66);
    assert.equal(store.stats().entries,1);
    const current=store.consumeToken(grant.token,code);
    assert.deepEqual(await fsp.readFile(current.filePath),Buffer.concat([Buffer.alloc(36,1),Buffer.alloc(30,2)]));
    if(phase==='旧写入')assert.equal(late,null);
    if(claim)assert.notEqual(current.filePath,claim.filePath);
    if(phase==='过期扫描')assert.equal(late.removed,1);
    await current.complete();
    assert.equal(store.stats().bytes,0);
});

test('PAB36 并发分片落盘后按实际总字节完成',async t=>{
    const {store}=makeStore(t);
    const {code}=initInput();
    const { uploadToken } = await store.init(initInput());
    await Promise.all([store.writeChunk(code,0,Buffer.alloc(36), uploadToken),store.writeChunk(code,1,Buffer.alloc(30), uploadToken)]);
    assert.equal((await store.finish(code, uploadToken)).storedSize,66);
});

test('PAB36 存量记录按原码取消，新初始化拒绝无凭据撤销',async t=>{
    const {directory}=makeStore(t);
    // 仅在本例内放入旧结构，生产代码没有创建旧条目的开关。
    const source=fs.readFileSync(require.resolve('../lib/transfer-store'),'utf8')
        .replace('const entries = new Map();','const entries = new Map(); expose(entries);');
    let entries;
    const mod={exports:{}};
    require('node:vm').runInNewContext(source,{module:mod,require,Buffer,expose:map=>{entries=map;}});
    const store=mod.exports.createTransferStore({directory});
    const {code}=initInput();
    const old=await store.init(initInput());
    const entry=entries.get(code);
    delete entry.revokeDigest;
    delete entry.instance;
    const existing=store.uploadInstance(code);
    assert.equal((await store.writeChunk(code,0,Buffer.alloc(36),old.uploadToken,existing)).bytes,36);
    assert.equal(await store.remove(code),true);
    assert.equal(store.stats().bytes,0);
    await store.init(initInput({revokeToken:old.revokeToken}));
    await assert.rejects(store.remove(code),{status:403});
    await assert.rejects(store.remove(code,old.revokeToken),{status:403});
    assert.equal(store.stats().bytes,66);
});

test('PAB36 磁盘分片短写不能虚计已保存字节',async t=>{
    const {store}=makeStore(t);
    const {code}=initInput();
    const { uploadToken } = await store.init(initInput());
    const open=fsp.open;
    t.mock.method(fsp,'open',async(...args)=>{
        const handle=await open(...args);
        const write=handle.write.bind(handle);
        handle.write=(buf,start,length,offset)=>write(buf,start,Math.min(11,length),offset);
        return handle;
    });
    await store.writeChunk(code,0,Buffer.alloc(36,1), uploadToken);
    await store.writeChunk(code,1,Buffer.alloc(30,2), uploadToken);
    await store.finish(code, uploadToken);
    const claim=store.consumeToken((await store.access(code)).token,code);
    assert.deepEqual(await fsp.readFile(claim.filePath),Buffer.concat([Buffer.alloc(36,1),Buffer.alloc(30,2)]));
    await claim.complete();
});

test('PAB36 相同码及完全相同元数据重用，重复撤销只影响原实例',async t=>{
    const {store}=makeStore(t);
    const {code}=initInput();
    const first=await store.init(initInput());
    const original=store.meta(code);
    const attempts=await Promise.all([store.remove(code,first.revokeToken),store.remove(code,first.revokeToken)]);
    assert.deepEqual(attempts,[true,false]);
    assert.equal(store.stats().bytes,0);
    const second=await store.init(initInput());
    assert.deepEqual(store.meta(code),original);
    const before=store.stats();
    await assert.rejects(store.remove(code,first.revokeToken),{status:403});
    assert.deepEqual(store.stats(),before);
    assert.equal(await store.remove(code,second.revokeToken),true);
    assert.equal(store.stats().bytes,0);
});

for (const stage of ['writeChunk','finish']) test('上传实例 存储层 '+stage, async t => {
    const {store}=makeStore(t);
    const {code}=initInput();
    const old=await store.init(initInput());
    await store.remove(code,old.revokeToken);
    const current=await store.init(initInput());
    const instance=store.uploadInstance(code);
    const invoke=token=>stage==='writeChunk'
        ? store.writeChunk(code,0,Buffer.alloc(36),token,instance)
        : store.finish(code,token,instance);
    for(const token of [undefined, 'x'.repeat(43), old.uploadToken, current.revokeToken]){
        await assert.rejects(invoke(token),{status:403});
        assert.equal(store.stats().bytes,66);
    }
    await assert.rejects(store.finish(code,current.uploadToken,instance),/缺少 2 个分片/);
});

test('075 发送页撤销立即回收容量，过期或已领取拒绝撤销', async t => {
    const {store,directory,advance} = makeStore(t);
    const {code} = initInput();
    const create = async () => {
        const {uploadToken,revokeToken} = await store.init(initInput());
        await store.writeChunk(code,0,Buffer.alloc(36),uploadToken);
        await store.writeChunk(code,1,Buffer.alloc(30),uploadToken);
        await store.finish(code,uploadToken);
        return revokeToken;
    };
    const key = await create();
    assert.ok(await store.revoke(code,key));
    assert.equal(store.stats().bytes,0);
    assert.equal(fs.readdirSync(directory).length,0);
    const second = await create();
    advance(6*MINUTE);
    assert.equal(await store.revoke(code,second),false);
    const last = await create();
    const claim = store.consumeToken((await store.access(code)).token,code);
    await assert.rejects(store.revoke(code,last),{status:409});
    await claim.complete();
    claim.release();
    assert.equal(store.stats().bytes,0);
});

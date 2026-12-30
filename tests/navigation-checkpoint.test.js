'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const window = { NavigationSchema: require('../public/navigation-schema') };
vm.runInNewContext(fs.readFileSync('public/local-navigation.js', 'utf8'), { window });

const config = name => ({
    theme: 'auto', showBookmarkIcons: false, searchEngine: 'g',
    searchEngines: [{ id: 'g', name, url: 'https://search.test/?q=' }], categories: []
});
const connection = spaceId => ({ spaceId, deviceToken: 'test-only', revision: 8 });
const point = (direction, savedAt) => ({ direction, savedAt, config: config(direction) });
const offline = { spaceId: null, epoch: 0 };

// 事务完成才提交所有键。测试执行真实的 LocalNavigation 读写与并发判断。
function fixture() {
    const local = new window.LocalNavigation();
    let records = new Map();
    const keyOf = JSON.stringify;
    local.open = async () => ({
        transaction(name, mode) {
            const copy = structuredClone(records);
            let requests = 0, aborted = false;
            const store = {
                get(key) {
                    const request = {};
                    requests++;
                    queueMicrotask(() => {
                        if (aborted) return;
                        request.result = structuredClone(copy.get(keyOf(key)));
                        request.onsuccess?.({ target: request });
                        if (!--requests && !aborted) {
                            if (local.abortRead) return tx.abort();
                            if (local.abortCommit && copy.get(keyOf('ordinary'))?.revision !== records.get(keyOf('ordinary'))?.revision) return tx.abort();
                            if (local.abortSync && copy.get(keyOf('sync'))?.revision !== records.get(keyOf('sync'))?.revision) return tx.abort();
                            records = copy;
                            local.beforeComplete?.(mode);
                            tx.oncomplete();
                        }
                    });
                    return request;
                },
                put(value, key) {
                    if (local.full || key === local.failKey) throw new Error('容量不足');
                    if (local.asyncFailure === key) {
                        requests++;
                        queueMicrotask(() => {
                            if (aborted) return;
                            tx.error = new Error('异步写入失败');
                            tx.abort();
                        });
                        return;
                    }
                    copy.set(keyOf(key), structuredClone(value));
                },
                delete(key) { copy.delete(keyOf(key)); }
            };
            const tx = { objectStore: () => store, abort() { aborted = true; tx.onabort(); } };
            return tx;
        }
    });
    return local;
}

test('批量替换、普通编辑、单次撤销和恢复点相互独立', async () => {
    const db = fixture();
    await db.write(config('初始'), 0);
    await db.write(config('原版'), 1);
    const imported = await db.write(config('导入'), 2, false, offline);
    assert.equal(imported.previous, null);
    assert.equal(imported.checkpoint.config.searchEngines[0].name, '原版');
    await db.write(config('新编辑'), 3);
    const undone = await db.write(config('新编辑'), 4, true, offline);
    assert.equal(undone.config.searchEngines[0].name, '导入');
    assert.deepEqual(undone.checkpoint.config, imported.checkpoint.config);
    await assert.rejects(db.write(config('导入'), 5, true, offline), /没有可撤销/);
    const restored = await db.write(undone.checkpoint.config, 5, false, offline);
    assert.equal(restored.checkpoint.config.searchEngines[0].name, '导入');
});

test('过期预览、容量不足或空间切换时配置及恢复点均不变', async () => {
    const db = fixture();
    await db.write(config('原版'), 0);
    await db.write(config('导入'), 1, false, offline);
    const before = await db.read();
    await assert.rejects(db.write(config('错误'), 1, false, offline), /其他标签页/);
    db.full = true;
    await assert.rejects(db.write(config('错误'), 2, false, offline), /容量不足/);
    db.full = false;
    await db.writeSync({ connection: connection('one'), connEpoch: 1 }, 0);
    await assert.rejects(db.write(config('错误'), 2, false, offline), /同步连接已变化/);
    assert.deepEqual(await db.read(), before);
});

test('已连接的本地替换与待核对版本一起落盘，不能重用旧预览', async () => {
    const db = fixture();
    await db.write(config('原版'), 0);
    await db.writeSync({ connection: connection('one'), connEpoch: 1 }, 0);
    const cloud = { config: config('云端'), revision: 8 };
    const replacement = { spaceId: 'one', epoch: 1, syncRevision: 1, cloud };
    await db.write(config('导入'), 1, false, replacement);
    const state = await db.readSync();
    assert.deepEqual(state.connection.comparison, cloud);
    assert.equal(state.pending, null);
    await assert.rejects(db.write(config('再导入'), 2, false, replacement), /同步状态/);
    assert.equal((await db.read()).config.searchEngines[0].name, '导入');
});

test('本机和云端恢复包按空间隔离，停止后重连只读回同一空间的两份副本', async () => {
    const db = fixture();
    await db.writeSync({ connection: connection('one') }, 0);
    await db.writeSync({ recovery: point('local', 1) }, 1);
    await db.writeSync({ recovery: point('cloud', 2) }, 2);
    await db.writeSync({ recovery: point('local', 3) }, 3);
    await db.writeSync({ connection: null }, 4);
    const other = await db.writeSync({ connection: connection('two') }, 5);
    assert.equal(other.recovery, null);
    assert.equal(other.otherRecovery, null);
    await db.writeSync({ recovery: point('cloud', 4) }, 6);
    const first = await db.writeSync({ connection: connection('one') }, 7);
    assert.deepEqual(first.recovery, point('local', 3));
    assert.deepEqual(first.otherRecovery, point('cloud', 2));
    const second = await db.writeSync({ connection: connection('two') }, 8);
    assert.deepEqual(second.recovery, point('cloud', 4));
    assert.equal(second.otherRecovery, null);
});

test('复核一致时只记录基线，无上传任务也无待选择内容', async () => {
    const db = fixture();
    await db.write(config('原版'), 0);
    await db.writeSync({ connection: connection('one'), connEpoch: 1 }, 0);
    const cloud = { config: config('一致'), revision: 9 };
    await db.write(cloud.config, 1, false, { spaceId: 'one', epoch: 1, syncRevision: 1, cloud, equalKey: 'same' });
    const state = await db.readSync();
    assert.equal(state.connection.comparison, undefined);
    assert.equal(state.connection.revision, 9);
    assert.equal(state.uploadedPayloadKey, 'same');
    assert.equal(state.pending, null);
});

test('B02 认领事务拒绝过时导航和同代次不同空间，旧标签页不能改写旧任务', async () => {
    const db = fixture();
    await db.write(config('初始'),0);
    const sync = await db.writeSync({connection:connection('one'),connEpoch:1},0);
    await db.write(config('另一个标签页'),1);
    const claim = {id:'first',at:1};
    for (const guard of [
        {localRevision:1,spaceId:'one',deviceToken:'test-only'},
        {localRevision:2,spaceId:'two',deviceToken:'test-only'},
        {localRevision:2,spaceId:'one',deviceToken:'old'}
    ]) {
        await assert.rejects(db.writeSync({claim,guard},1,1), /已变化/);
        assert.deepEqual(await db.readSync(),sync);
    }
    const ok = await db.writeSync({claim,guard:{localRevision:2,...connection('one')}},1,1);
    assert.deepEqual(ok.claim,claim);
    assert.equal(Object.hasOwn(ok,'guard'),false);
});

test('B02 换空间的兼容补丁缺少清理字段时不能继承旧 pending、认领或指纹', async () => {
    const db = fixture();
    await db.writeSync({connection:connection('one'), connEpoch:1},0);
    const pending = {operationId:'pending',content:{config:config('旧空间')},payloadKey:'old',baseRevision:8,createdAt:1};
    const before = await db.writeSync({pending,claim:{id:'old',at:1},uploadedPayloadKey:'old',lastSuccessAt:2},1);
    assert.ok(before.pending);
    const after = await db.writeSync({connection:connection('two'),connEpoch:2},2,1);
    for (const key of ['pending','claim','uploadedPayloadKey','lastSuccessAt']) assert.equal(after[key],null,key);
});

async function conflictFixture(request, Clock = Date, timers = {}) {
    const db = fixture();
    await db.write(config('旧导入点'),0);
    await db.write(config('导入'),1,false,offline);
    const ordinary = await db.write(config('本机'),2);
    const win = { NavigationSchema: window.NavigationSchema, crypto, addEventListener() {} };
    const resetInput={value:''};
    const document = { getElementById:id=>id==='syncResetPassphrase'?resetInput:null, readyState:'loading', addEventListener() {}, querySelector:key=>key === "#localAdoptBtn" ? {} : null };
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App = App; let app;'),
        {window:win, document, Date:Clock, fetch:request, structuredClone, crypto, TextEncoder, navigator:{onLine:true}, AbortController,setTimeout,clearTimeout,clearInterval,...timers});
    const app = Object.assign(Object.create(win.App.prototype),{resetInput,
        config:structuredClone(ordinary.config), localSaved:structuredClone(ordinary.config), localRevision:3,
        localQueue:Promise.resolve(), localPending:0, localStore:db, syncStatus:'conflict', syncState:'connected',
        setLocalStatus(){}, updateLocalBackup(){}, renderSyncDialog(){}, showToast(){}, applyTheme(){}, render(){},
        localSettingsChanged:()=>false, showUiDialog:async()=>true
    });
    const local = app.syncPayload();
    const cloud = {config:config('云端'),modules:local.modules,revision:9,generation:1,updatedAt:10};
    const pending = {owner:{spaceId:'one',deviceToken:'test-only',generation:1,connEpoch:1},operationId:'queued',baseRevision:8,payloadKey:app.syncPayloadKey(),content:local,createdAt:1};
    await db.writeSync({connection:{...connection('one'),generation:1,comparison:cloud},connEpoch:1},0);
    await db.writeSync({recovery:point('cloud',2)},1);
    const sync = await db.writeSync({recovery:point('local',3),pending},2);
    Object.assign(app,{syncConnection:sync.connection,syncRecordRevision:3,syncConnEpoch:1,syncPending:pending,
        syncRecovery:sync.recovery,syncOtherRecovery:sync.otherRecovery,
        syncConflict:{local,cloud,baseRevision:9},fetchSyncCloud:async()=>cloud});
    return {app,db,ordinary:await db.read(),sync:await db.readSync(),cloud,document,win};
}

for (const failure of ['ordinary','sync','abort']) {
    test('B04 采用云端失败时原导航、任务和两方向副本全部保留 '+failure, async () => {
        const {app,db,ordinary,sync} = await conflictFixture();
        if (failure === 'abort') db.abortCommit = true;
        else db.failKey = failure;
        let failureThrown;
        try { await app.resolveSyncConflict('cloud'); } catch (error) { failureThrown = error; }
        assert.deepEqual(await db.read(),ordinary);
        assert.deepEqual(await db.readSync(),sync);
        assert.deepEqual(structuredClone(app.syncPending),sync.pending);
        assert.equal(app.syncStatus,'conflict');
        assert.ok(app.syncConflict && app.syncError);
        assert.equal(failureThrown,undefined);
    });
}

test('B04 采用云端一次提交，清普通撤销，保留批量恢复点及另一方向副本', async () => {
    const {app,db,ordinary,sync,cloud} = await conflictFixture();
    await app.resolveSyncConflict('cloud');
    const after = await db.read(), saved = await db.readSync();
    assert.equal(after.previous,null);
    assert.deepEqual(after.checkpoint,ordinary.checkpoint);
    assert.deepEqual(after.config,cloud.config);
    assert.equal(saved.revision,sync.revision+1);
    assert.deepEqual(saved.recovery.config,ordinary.config);
    assert.deepEqual(saved.otherRecovery,sync.otherRecovery);
    assert.equal(saved.connection.revision,9);
    assert.equal(saved.connection.comparison,undefined);
    assert.equal(saved.pending,null);
    assert.equal(saved.uploadedPayloadKey,app.syncPayloadKey());
    assert.equal(app.syncStatus,'synced');
});

test('B04 确认覆盖后等待云端期间本机更新，必须重新比较', async () => {
    const {app,db,ordinary,sync,cloud} = await conflictFixture();
    app.fetchSyncCloud = async () => { app.config = config('刚输入'); return cloud; };
    await app.resolveSyncConflict('cloud');
    assert.equal(app.config.searchEngines[0].name,'刚输入');
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),sync);
    assert.equal(app.syncStatus,'conflict');
    assert.match(app.syncError,/重新比较/);
});

test('B04 另一标签页已落盘时两种裁决都不能改写原任务和副本', async () => {
    for (const direction of ['cloud','local']) {
        const {app,db,sync} = await conflictFixture();
        app.startSyncUpload = () => assert.fail('不得上传');
        app.showUiDialog = async () => { await db.write(config('其他标签'),3); return true; };
        await app.resolveSyncConflict(direction);
        assert.equal((await db.read()).config.searchEngines[0].name,'其他标签');
        assert.deepEqual(await db.readSync(),sync);
        assert.equal(app.syncStatus,'conflict');
        assert.ok(app.syncError);
    }
});

test('B04 保留本机也必须重新读取云端，版本推进时不替换旧副本', async () => {
    const {app,db,sync,cloud} = await conflictFixture();
    const comparison = {...cloud,revision:10,config:config('新云端')};
    app.fetchSyncCloud = async () => comparison;
    let posts = 0;
    app.startSyncUpload = async () => { posts++; };
    await app.resolveSyncConflict('local');
    assert.equal(posts,0);
    assert.equal(app.syncConflict.baseRevision,10);
    assert.deepEqual(structuredClone(await db.readSync()),structuredClone({
        ...sync, revision:sync.revision+1, connection:{...sync.connection,comparison}
    }));
});

test('B04 新版本与本机相同时仅推进同步记录，普通撤销及全部恢复点保留', async () => {
    const {app,db,sync,ordinary,cloud} = await conflictFixture();
    app.fetchSyncCloud = async () => ({...cloud,config:ordinary.config});
    app.syncConflict.cloud.config = ordinary.config;
    await app.resolveSyncConflict('cloud');
    const after = await db.readSync();
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(after.recovery,sync.recovery);
    assert.deepEqual(after.otherRecovery,sync.otherRecovery);
    assert.equal(after.pending,null);
    assert.equal(after.connection.revision,9);
    assert.equal(app.syncStatus,'synced');
});

test('隔离 HTTP 与真实同步客户端，两用户四设备并发、裁决与重置隔离', async t => {
    const server = await require('./helpers/installation').installation(t);
    const password = crypto.randomUUID()+'X9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const login = await server.request('/api/verify-password',{password,body:{}});
    assert.equal(login.status,200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const bearer = device => ({headers:{Authorization:'Bearer '+device.deviceToken}});
    const read = async device => {
        const response = await server.request('/api/sync/config',bearer(device));
        assert.equal(response.status,200);
        return response.json();
    };
    const users = [];
    for (const name of ['alpha','beta']) {
        const writes = [];
        const {app,db} = await conflictFixture((path, options) => {
            if (path === '/api/sync/config' && options.method === 'POST') writes.push(path);
            return fetch(server.base+path,{...options,headers:{...options.headers,Origin:server.base}});
        });
        delete app.fetchSyncCloud;
        app.startSyncPolling = () => {};
        app.syncTabId = name;
        const proof = await app.deriveSyncProof('fixture-only-'+name);
        const {invite} = await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
        const first = await (await server.request('/api/sync/space/create',{body:{
            proof,inviteCode:invite.code,operationId:crypto.randomUUID(),config:config(name),modules:{}
        }})).json();
        const second = await (await server.request('/api/sync/space/connect',{body:{proof,operationId:crypto.randomUUID()}})).json();
        assert.ok(first.spaceId && first.spaceId === second.spaceId);
        assert.notEqual(first.deviceToken,second.deviceToken);
        const seed = await read(first);
        const connection = {spaceId:first.spaceId,deviceToken:first.deviceToken,generation:seed.generation,revision:seed.revision};
        const record = await db.writeSync({connection,connEpoch:2},3,1);
        Object.assign(app,{syncConnection:connection,syncPending:null,syncConflict:null,syncStatus:'synced',
            syncRecordRevision:record.revision,syncConnEpoch:2,syncUploadedPayloadKey:app.syncPayloadKey(seed)});
        const res = await server.request('/api/sync/config',{...bearer(second),body:{
            revision:seed.revision,generation:seed.generation,operationId:crypto.randomUUID(),
            config:config(name+'-remote'),modules:{}
        }});
        assert.equal(res.status,200);
        await app.syncPullCheck();
        assert.equal(app.syncStatus,'conflict');
        await app.uploadOnce();
        assert.equal(writes.length,0);
        assert.equal((await read(second)).config.searchEngines[0].name,name+'-remote');
        await app.resolveSyncConflict(name === 'alpha' ? 'cloud' : 'local');
        assert.equal(app.syncStatus,'synced',app.syncError);
        assert.equal(writes.length,name === 'alpha' ? 0 : 1);
        assert.equal((await read(second)).config.searchEngines[0].name,name === 'alpha' ? 'alpha-remote' : '本机');
        users.push({first,second,proof,app});
    }
    const [a,b] = users;
    assert.notEqual(a.first.spaceId,b.first.spaceId);
    const before = await read(b.second);
    const material = await (await server.request('/api/sync/device/reset',{body:{
        proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation,operationId:crypto.randomUUID()
    }})).json();
    a.app.config = config('不同的本机');
    await a.app.finishSyncConnection(material,'reset');
    assert.equal(a.app.syncStatus,'conflict');
    assert.equal(a.app.syncUploadedPayloadKey,null);
    assert.equal((await read(material)).config.searchEngines[0].name,'alpha-remote');
    for (const old of [a.first,a.second]) assert.equal((await server.request('/api/sync/config',bearer(old))).status,401);
    for (const other of [b.first,b.second]) assert.deepEqual(await read(other),before);
});

test('B04 等待期间产生未保存的设置输入，两种裁决都暂停', async () => {
    for (const direction of ['cloud','local']) {
        const {app,db,ordinary,sync,cloud} = await conflictFixture();
        app.fetchSyncCloud = async () => { app.localSettingsChanged = () => true; return cloud; };
        app.startSyncUpload = () => assert.fail('不得提交');
        await app.resolveSyncConflict(direction);
        assert.deepEqual(await db.read(),ordinary);
        assert.deepEqual(await db.readSync(),sync);
        assert.equal(app.syncStatus,'conflict');
        assert.match(app.syncError,/重新比较/);
    }
});

test('B04 旧版已保存导航的顶层字段顺序不同仍能安全采用，副本取真实旧内容', async () => {
    const {app,db,ordinary,cloud} = await conflictFixture();
    const reordered = Object.fromEntries(Object.entries(ordinary.config).reverse());
    const updated = await db.write(reordered,3);
    app.localRevision = updated.revision;
    app.localSaved = updated.config;
    await app.resolveSyncConflict('cloud');
    assert.equal(app.syncStatus,'synced',app.syncError);
    assert.deepEqual((await db.read()).config,cloud.config);
    assert.deepEqual((await db.readSync()).recovery.config,ordinary.config);
});

test('R03 无广播时普通保存也隔离同导航版本的不同空间', async () => {
    const posts = [], broadcasts = [];
    const {app,db,ordinary} = await conflictFixture();
    const next = await conflictFixture(async (url,options) => {
        if (options.method === 'POST') posts.push(JSON.parse(options.body));
        return Response.json({...app.syncPayload(),config:ordinary.config,revision:8,generation:1});
    });
    const saved = await db.writeSync({connection:{...connection('two'),generation:1},connEpoch:2},3,1);
    Object.assign(next.app,{localStore:db,syncConnection:saved.connection,syncRecordRevision:4,
        syncConnEpoch:2,syncPending:null,syncConflict:null,syncStatus:'synced',
        syncUploadedPayloadKey:next.app.syncPayloadKey(),scheduleSyncUpload(){this.scheduled=true;}});
    app.localChannel={postMessage:v=>broadcasts.push(v)};
    app.config=config('甲的编辑');
    const result=await app.saveLocalNavigation();
    await next.app.refreshLocalNavigation();
    await next.app.syncPullCheck();
    if (next.app.scheduled) await next.app.uploadOnce();
    assert.equal(result,false);
    assert.deepEqual(broadcasts,[]);
    assert.deepEqual(posts,[]);
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),saved);
    assert.equal(app.config.searchEngines[0].name,'甲的编辑');
    assert.match(app.localError,/导出/);
    let exported;
    app.downloadNavigation=text=>{exported=JSON.parse(text);};
    app.exportLocalNavigation();
    assert.deepEqual(exported.config,config('甲的编辑'));
});

for (const path of ['409','aged']) {
    for (const edit of ['后续修改','原基线']) {
        test('R01 '+path+' 命中旧任务后确认真实指纹，重载补传'+edit,async()=>{
            const posts=[];
            const {app,db,cloud}=await conflictFixture(async (url,opts)=>{
                if (opts.method==='POST') {
                    posts.push(JSON.parse(opts.body));
                    return Response.json({success:true,revision:10,generation:1});
                }
                return Response.json(cloud);
            });
            const confirmed=app.syncPayload();
            cloud.config=confirmed.config;
            const pending={...app.syncPending,content:confirmed,payloadKey:app.syncPayloadKey(confirmed)};
            const record=await db.writeSync({connection:{...connection('one'),generation:1},pending,
                uploadedPayloadKey:app.syncPayloadKey({...confirmed,config:config('原基线')})},3,1);
            const current=await db.write(config(edit),3);
            Object.assign(app,{syncConnection:record.connection,syncPending:(await db.readSync()).pending,
                syncStatus:'syncing',syncConflict:null,config:current.config,localRevision:4,
                syncRecordRevision:4,scheduleSyncUpload(){this.queued=true;}});
            if (path==='409') await app.handleSyncUploadFailure({status:409});
            else await app.reconcileAgedPending(app.syncPending);
            const saved=await db.readSync();
            assert.equal(saved.uploadedPayloadKey,pending.payloadKey);
            assert.equal(saved.pending,null);
            assert.equal(saved.connection.revision,9);
            assert.equal(app.syncStatus,'syncing');
            assert.equal(app.queued,true);
            assert.deepEqual(posts,[]);
            const reload=Object.assign(Object.create(Object.getPrototypeOf(app)),app,{
                config:(await db.read()).config,syncTabId:'reload',syncConnection:null,syncUploadedPayloadKey:null,
                bindSyncChannel(){},startSyncPolling(){},scheduleSyncUpload(){this.queued=true;},queued:false
            });
            await reload.loadSyncState();
            if (reload.queued) await reload.uploadOnce();
            assert.deepEqual(posts.map(p=>[p.revision,p.config.searchEngines[0].name]),[[9,edit]]);
        });
    }
}

for (const direction of ['local','cloud']) {
    test('B04 保存失败阻止两侧裁决，重新保存后允许 '+direction,async()=>{
        const {app,db,sync,ordinary}=await conflictFixture();
        let posts=0;
        app.startSyncUpload=async()=>{posts++;};
        app.config=config('未保存');
        db.full=true;
        assert.equal(await app.saveLocalNavigation(),false);
        db.full=false;
        await app.resolveSyncConflict(direction);
        await app.resolveSyncConflict(direction);
        assert.equal(posts,0);
        assert.deepEqual(await db.readSync(),sync);
        assert.deepEqual(await db.read(),ordinary);
        assert.equal(app.config.searchEngines[0].name,'未保存');
        assert.equal(await app.saveLocalNavigation(),true);
        await app.resolveSyncConflict(direction);
        if (app.syncConflict) await app.resolveSyncConflict(direction);
        assert.equal(app.syncConflict,null,app.syncError);
        assert.equal(posts,direction==='local'?1:0);
        if (posts) assert.deepEqual((await db.readSync()).pending.content.config,(await db.read()).config);
    });
}
test('B04 保留本机同版本仍须核验普通记录正文',async()=>{
    const {app,db,sync}=await conflictFixture();
    app.config=config('仅内存');
    app.syncConflict.local=app.syncPayload();
    let posts=0;
    app.startSyncUpload=async()=>{posts++;};
    await app.resolveSyncConflict('local');
    assert.equal(posts,0);
    assert.deepEqual(await db.readSync(),sync);
    assert.match(app.syncError,/重新比较/);
});
test('B04 普通保存失败后自动上传和拉取均暂停',async()=>{
    const requests=[];
    const {app,db}=await conflictFixture(async (url,opts)=>{
        requests.push(opts.method);
        return Response.json({revision:9,generation:1});
    });
    const record=await db.writeSync({connection:{...connection('one'),generation:1},pending:null},3,1);
    Object.assign(app,{syncConnection:record.connection,syncStatus:'syncing',syncConflict:null,syncRecordRevision:4,
        syncPending:null,config:config('失败'),localError:'容量不足',syncTabId:'fixture',scheduleSyncRetry(){},scheduleSyncUpload(){}});
    await app.uploadOnce();
    await app.syncPullCheck();
    assert.deepEqual(requests,[]);
    assert.deepEqual(await db.readSync(),record);
});

test('B04 最后校验后再次编辑保留输入与防误关，下一次保存基于提交版本',async()=>{
    const {app,db,cloud}=await conflictFixture();
    db.beforeComplete=()=>{
        db.beforeComplete=null;
        app.config=config('最后输入');
    };
    await app.resolveSyncConflict('cloud');
    assert.equal(app.config.searchEngines[0].name,'最后输入');
    assert.deepEqual(app.localSaved,cloud.config);
    assert.equal(app.localRevision,4);
    assert.notEqual(app.syncStatus,'synced');
    assert.ok(app.localError || app.localPending || app.localSettingsChanged());
    app.scheduleSyncUpload=()=>{};
    assert.equal(await app.saveLocalNavigation(),true);
    assert.equal((await db.read()).revision,5);
    assert.deepEqual((await db.read()).config,app.config);
});
test('B04 保留本机同步记录单独提交中止，两侧恢复点和原任务不变',async()=>{
    const {app,db,sync,ordinary}=await conflictFixture();
    db.abortSync=true;
    app.startSyncUpload=()=>assert.fail('不得上传');
    await app.resolveSyncConflict('local');
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),sync);
    assert.ok(app.syncError);
});

test('R06 重置期间再次编辑且比较写入失败，后续保存重载仍需裁决',async()=>{
    const {app,db,ordinary,cloud}=await conflictFixture(async()=>Response.json({
        ...cloud,config:ordinary.config,generation:2
    }));
    const material={success:true,spaceId:'one',generation:2,deviceToken:'fresh',revision:9};
    app.startSyncPolling=()=>{};
    db.beforeComplete=()=>{
        db.beforeComplete=null;
        app.config=config('落盘期间新编辑');
        db.failKey='sync';
    };
    await app.finishSyncConnection(material,'reset');
    assert.equal(app.syncStatus,'conflict');
    assert.match(app.syncError,/未保存/);
    db.failKey=null;
    assert.equal(await app.saveLocalNavigation(),true);
    const reload=Object.assign(Object.create(Object.getPrototypeOf(app)),app,{
        config:(await db.read()).config,syncConnection:null,syncConflict:null,syncStatus:'local',
        bindSyncChannel(){},scheduleSyncUpload(){this.queued=true;}
    });
    await reload.loadSyncState();
    assert.equal(reload.syncStatus,'conflict');
    assert.equal(reload.syncConflict.cloud.config.searchEngines[0].name,'本机');
    assert.equal(reload.syncConflict.local.config.searchEngines[0].name,'落盘期间新编辑');
    assert.ok(!reload.queued);
});

test('R02 断网、恢复、手动和可见性检查均保留比较与两端导出',async()=>{
    const requests=[],exports=[];
    const {app,db,sync}=await conflictFixture(async path=>requests.push(path));
    app.startSyncPolling=()=>{};
    app.scheduleSyncUpload=()=>{app.attempted=true;};
    app.downloadNavigation=text=>exports.push(JSON.parse(text).config.searchEngines[0].name);
    app.onSyncOffline();
    assert.equal(app.syncStatus,'conflict');
    app.onSyncOnline();
    app.onSyncVisibilityChange();
    await app.runManualSync();
    assert.equal(app.syncStatus,'conflict');
    assert.equal(app.syncState,'connected');
    for(const side of ['local','cloud']) await app.exportSyncSide(side);
    assert.deepEqual(exports,['本机','云端']);
    assert.ok(!app.attempted);
    assert.deepEqual(requests,[]);
    assert.deepEqual(await db.readSync(),sync);
    await app.resolveSyncConflict('cloud');
    assert.equal(app.syncStatus,'synced');
});

for(const change of ['generation','connEpoch','metadata']) {
    test('R04 同空间同令牌更新 '+change,async()=>{
        const {db,sync}=await conflictFixture();
        const claimed=await db.writeSync({claim:{id:'first',at:1},uploadedPayloadKey:'old',lastSuccessAt:1},3,1);
        const patch=change==='connEpoch'?{connEpoch:2}:{connection:{...sync.connection,[change]:2}};
        const after=await db.writeSync(patch,4,1);
        for (const key of ['pending','claim','uploadedPayloadKey','lastSuccessAt']) {
            assert.deepEqual(after[key],change==='metadata'?claimed[key]:null,key);
        }
        assert.deepEqual(after.recovery,claimed.recovery);
        assert.deepEqual(after.otherRecovery,claimed.otherRecovery);
    });
}

test('N03 二次核对发现云端推进，重载恢复最新比较和原任务',async()=>{
    const {app,db,sync,cloud}=await conflictFixture();
    const latest={...cloud,revision:10,config:config('云端十')};
    app.fetchSyncCloud=async()=>latest;
    await app.resolveSyncConflict('local');
    const reload=Object.assign(Object.create(Object.getPrototypeOf(app)),app,{
        syncConnection:null,syncConflict:null,syncStatus:'local',bindSyncChannel(){},startSyncPolling(){}
    });
    await reload.loadSyncState();
    assert.equal(reload.syncConflict.baseRevision,10);
    assert.equal(reload.syncConflict.cloud.config.searchEngines[0].name,'云端十');
    const after=await db.readSync();
    assert.deepEqual(after.recovery,sync.recovery);
    assert.deepEqual(after.otherRecovery,sync.otherRecovery);
    assert.deepEqual(after.pending,sync.pending);
    assert.equal(after.connection.revision,8);
});

async function isolatedUsers(t, timed = false, intercept, beforeRequest, network={onLine:true}, timers={}) {
    const env={NAV_SYNC_CONTENT_BYTES_LIMIT:'2048'};
    if (timed) env.NODE_OPTIONS='--require=./fixture-clock.cjs';
    const server=await require('./helpers/installation').installation(t,{env});
    let offset=0;
    function advance(ms) {
        offset+=ms;
        fs.writeFileSync(server.dir+'/offset',String(offset));
    }
    if (timed) {
        advance(0);
        fs.writeFileSync(server.dir+'/fixture-clock.cjs', `
            const now=Date.now;
            Date.now=()=>now()+Number(require('node:fs').readFileSync('offset','utf8'));
        `);
    }
    class Clock extends Date { static now(){return Date.now()+offset;} }
    const password=crypto.randomUUID()+'X9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const writes=[], resets=[];
    const {app,db,document}=await conflictFixture(async(path,options)=>{
        if(beforeRequest){
            const injected=await beforeRequest(path,options);
            if(injected instanceof Response)return injected;
        }
        const response=await fetch(server.base+path,{...options,headers:{...options.headers,Origin:server.base}});
        if (path==='/api/sync/config' && options.method==='POST') writes.push({status:response.status,body:JSON.parse(options.body)});
        if (path==='/api/sync/device/reset') resets.push(JSON.parse(options.body).operationId);
        if(intercept){
            const replacement=await intercept(path,response,options);
            if(replacement instanceof Response)return replacement;
        }
        return response;
    },Clock,{navigator:network,...timers});
    delete app.fetchSyncCloud;
    app.startSyncPolling=()=>{};
    app.scheduleSyncUpload=()=>{};
    app.syncTabId='isolated';
    const read=device=>server.request('/api/sync/config',{headers:{Authorization:'Bearer '+device.deviceToken}});
    const users=[];
    for (const label of ['alpha','beta']) {
        const secret=crypto.randomUUID()+'X9!';
        const proof=await app.deriveSyncProof(secret);
        const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
        const first=await (await server.request('/api/sync/space/create',{body:{
            proof,inviteCode:invite.code,operationId:crypto.randomUUID(),config:config('同名'),modules:app.localModulePayload()
        }})).json();
        const second=await (await server.request('/api/sync/space/connect',{body:{proof,operationId:crypto.randomUUID()}})).json();
        assert.ok(first.spaceId && first.spaceId===second.spaceId);
        assert.notEqual(first.deviceToken,second.deviceToken);
        users.push({label,proof,secret,first,second});
    }
    const [a,b]=users;
    assert.notEqual(a.first.spaceId,b.first.spaceId);
    const seed=await (await read(a.first)).json();
    const {spaceId,deviceToken}=a.first;
    const connection={spaceId,deviceToken,generation:seed.generation,revision:seed.revision};
    const record=await db.writeSync({connection,connEpoch:2},3,1);
    Object.assign(app,{syncConnection:connection,syncPending:null,syncConflict:null,syncStatus:'synced',
        syncRecordRevision:record.revision,syncConnEpoch:2,syncUploadedPayloadKey:app.syncPayloadKey(seed)});
    return {server,app,db,a,b,read,writes,resets,seed,cookie,advance,document};
}

test('隔离 HTTP R06 新授权落盘失败后相同操作重试仅增加一代，另一用户两设备保持可用',async t=>{
    const {server,app,db,a,b,read,resets,seed}=await isolatedUsers(t);
    const before=await (await read(b.first)).json();
    app.resetInput.value=a.secret;
    db.failKey='sync';
    await app.confirmResetDevices();
    assert.equal(app.syncState,'error');
    assert.equal(app.syncConnection,null);
    db.failKey=null;
    await app.confirmResetDevices();
    assert.equal(resets.length,1,'客户端重试只读新授权');
    assert.equal(app.syncResetAttempt,null);
    // 独立验证协议层的同 ID 重放，模拟同一请求的第二份网络副本。
    const replay=await server.request('/api/sync/device/reset',{body:{proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:seed.generation,operationId:resets[0]}});
    assert.equal(replay.status,200);
    const issued=await replay.json();
    assert.equal(issued.deviceToken,app.syncConnection.deviceToken);
    assert.equal(issued.generation,seed.generation+1);
    assert.equal(app.syncStatus,'conflict',app.syncError);
    assert.equal((await (await read(app.syncConnection)).json()).generation,seed.generation+1);
    for (const old of [a.first,a.second]) assert.equal((await read(old)).status,401);
    for (const other of [b.first,b.second]) assert.deepEqual(await (await read(other)).json(),before);
});

test('隔离 HTTP N01 超额后保留原任务，精简成功仅上传新正文',async t=>{
    const {app,db,a,b,read,writes,seed}=await isolatedUsers(t);
    const before=await (await read(b.second)).json();
    app.config.categories=[{id:'cat',name:'样例',bookmarks:[{id:'id',title:'t',url:'https://example.test/'+'a'.repeat(3000)}]}];
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.equal(writes[0].status,503);
    assert.ok((await db.readSync()).pending);
    assert.deepEqual(await (await read(a.second)).json(),seed);
    app.config=config('精简');
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.deepEqual(writes.map(x=>x.status),[503,200]);
    assert.notEqual(writes[0].body.operationId,writes[1].body.operationId);
    assert.deepEqual(writes[1].body.config,config('精简'));
    const saved=await (await read(a.second)).json();
    assert.deepEqual(saved.config,config('精简'));
    assert.equal(saved.revision,seed.revision+1);
    for (const other of [b.first,b.second]) assert.deepEqual(await (await read(other)).json(),before);
});

for (const direction of ['cloud','local']) {
    test('B04 同步记录异步写入失败回滚 '+direction,async()=>{
        const {app,db,ordinary,sync}=await conflictFixture();
        db.asyncFailure='sync';
        app.startSyncUpload=()=>assert.fail('不得上传');
        await app.resolveSyncConflict(direction);
        assert.deepEqual(await db.readSync(),sync);
        assert.deepEqual(await db.read(),ordinary);
        assert.match(app.syncError,/异步写入失败/);
    });
}
test('B04 两侧候选相等仍校验真实已保存正文',async()=>{
    const {app,db,sync,cloud}=await conflictFixture();
    app.config=cloud.config;
    app.syncConflict.local=app.syncPayload();
    await app.resolveSyncConflict('local');
    assert.deepEqual(await db.readSync(),sync);
    assert.equal(app.syncStatus,'conflict');
});
test('B04 保留本机提交后再次输入也保留关闭防护',async()=>{
    const {app,db}=await conflictFixture();
    db.beforeComplete=()=>{
        db.beforeComplete=null;
        app.config=config('重新编辑');
    };
    let posts=0;
    app.startSyncUpload=async()=>{posts++;};
    await app.resolveSyncConflict('local');
    assert.equal(app.config.searchEngines[0].name,'重新编辑');
    assert.deepEqual(app.localSaved,(await db.read()).config);
    assert.ok(app.localError || app.localPending);
    assert.equal(posts,0);
    assert.notEqual(app.syncStatus,'synced');
});

test('R06 关闭确认页后迟到的重置回复不得恢复内存口令证明',async()=>{
    const {app}=await conflictFixture(async path=>{
        if(path==='/api/sync/device/reset'){
            app.closeSyncDialog();
            return Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9});
        }
        throw Error('网络中断');
    });
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    assert.equal(app.syncProof,null);
    assert.equal(app.syncResetOperationId,null);
    assert.equal(app.syncResetTarget,null);
});

async function visit(db,remote,extra={},environment={},ready=()=>{}) {
    const win={...window,LocalNavigation:class {static version=window.LocalNavigation.version;constructor(options){db.retirePage=options.onRetired;return db;}},
        __navPabuConfigPromise:Promise.resolve(remote),addEventListener(){}};
    win.__navPabuConfigPromise.catch(()=>{});
    const document={readyState:'loading',addEventListener(){},querySelector:()=>({})};
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App = App; let app;'),
        {window:win,document,structuredClone,crypto,TextEncoder,setTimeout,clearTimeout,...environment});
    const app=Object.assign(Object.create(win.App.prototype),{updateLocalBackup(){},...extra});
    ready(app);
    await app.loadLocalNavigation();
    return app.config;
}

test('未编辑访客离线沿用缓存，恢复联网刷新跟随站点全部字段，个人与历史记录隔离',async()=>{
    const db=fixture(),legacy=fixture(),linked=fixture();
    const first=config('初始');
    const next={...config('最新'),theme:'dark',categories:[{id:'c',name:'最新',bookmarks:[]}]};
    const old=await visit(db,first);
    assert.deepEqual(await visit(db,Promise.reject(new Error('离线'))),old);
    assert.deepEqual(await visit(db,next),next);
    await db.write(config('个人'),(await db.read()).revision);
    assert.equal((await visit(db,first)).searchEngines[0].name,'个人');
    await legacy.write(first,0);
    assert.deepEqual(await visit(legacy,next),old);
    await visit(linked,first);
    await linked.writeSync({connection:connection('A')},0);
    assert.deepEqual(await visit(linked,next),old);
});

test('已有未提交输入时重新加载默认配置保留内存及磁盘',async()=>{
    const db=fixture();
    await visit(db,config('初始'));
    const draft=config('输入');
    assert.equal(await visit(db,config('新'),{config:draft,localPending:1}),draft);
    assert.equal((await db.read()).revision,1);
});

test('布局编辑中的输入优先，延迟刷新也不能覆盖正在编辑的页面',async()=>{
    const db=fixture();
    await visit(db,config('初始'));
    const draft=config('拖动中');
    assert.equal(await visit(db,config('新默认'),{editLayout:true,config:draft}),draft);
    assert.equal((await db.read()).revision,1);
});

test('隔离 HTTP 发布后已访问的默认浏览器刷新跟随，另一份个人导航隔离',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    fs.writeFileSync(server.dir+'/config.json',JSON.stringify(config('原站点')));
    await server.start();
    const get=async()=> (await server.request('/api/config')).json();
    const plain=fixture(),personal=fixture();
    await visit(plain,await get());
    await visit(personal,await get());
    await personal.write(config('个人'),1);
    const login=await server.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const url='/api/admin/navigation';
    const current=await (await server.request(url,{cookie})).json();
    current.config.themeStyle='liquid';
    current.config.searchEngines[0].name='新引擎';
    current.config.categories=[{id:'c',name:'新分类',bookmarks:[]}];
    assert.equal((await server.request(url,{cookie,body:{...current,operationId:crypto.randomUUID()}})).status,200);
    assert.deepEqual(await visit(plain,await get()),current.config);
    assert.equal((await visit(personal,await get())).searchEngines[0].name,'个人');
});

for (const mode of ['X Y X','管理员重置','回执过期']) {
    test('S02 隔离 HTTP '+mode+' 后重试只核对原授权，禁止再次撤销',async t=>{
        const {server,app,db,a,b,read,writes,resets,seed,cookie,advance}=await isolatedUsers(t,true);
        app.resetInput.value=a.secret;
        db.failKey='sync';
        await app.confirmResetDevices();
        assert.equal(resets.length,1);
        assert.equal(app.syncConnection,null);
        db.failKey=null;
        const connect=async()=> (await server.request('/api/sync/space/connect',{body:{proof:a.proof,operationId:crypto.randomUUID()}})).json();
        let newest;
        if(mode==='X Y X') newest=await (await server.request('/api/sync/device/reset',{body:{proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation+1,operationId:crypto.randomUUID()}})).json();
        else {
            if(mode==='管理员重置') {
                const result=await server.request('/api/admin/sync-spaces/'+a.first.spaceId+'/reset-devices',{cookie,body:{}});
                assert.equal(result.status,200);
            } else advance(86400001);
            newest=await connect();
        }
        assert.equal(newest.generation,seed.generation+(mode==='回执过期'?1:2));
        await app.confirmResetDevices();
        const status=(await read(newest)).status;
        t.diagnostic(JSON.stringify({mode,requests:resets.length,sameId:resets[0]===resets[1],generation:newest.generation,after:app.syncConnection?.generation,status}));
        assert.equal(status,200);
        assert.equal(resets.length,1);
        assert.equal(app.syncConnection,null);
        assert.match(app.syncError,/重新核对|重新确认/);
        assert.equal(writes.length,0);
        for(const device of [b.first,b.second]) assert.equal((await read(device)).status,200);
    });
}

test('S02 重置回执丢失时原流程不能静默重发，需明确重新确认',async()=>{
    let sent=0;
    const {app}=await conflictFixture(async()=>{
        sent++;
        throw Error('响应丢失');
    });
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    await app.confirmResetDevices();
    assert.equal(sent,1);
    assert.match(app.syncError,/重新确认/);
    app.requestResetDevices();
    await app.confirmResetDevices();
    assert.equal(sent,2);
});

test('S02 关闭流程清除临时授权，迟到的云端读取不能重新接入',async()=>{
    const {app,db,sync,cloud}=await conflictFixture(async path=>{
        if(path.endsWith('/reset')) return Response.json({success:true,deviceToken:'new',spaceId:'one',generation:2,revision:9});
        app.closeSyncDialog();
        return Response.json({...cloud,generation:2});
    });
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    assert.deepEqual(await db.readSync(),sync);
    assert.equal(app.syncResetAttempt,null);
    assert.equal(app.syncProof,null);
});

for (const failure of ['读取','写入','换空间']) {
    test('S03 新授权'+failure+'失败后关闭，安全转为仅本机且保留恢复副本',async()=>{
        const calls=[];
        const {app,db,sync,ordinary,cloud}=await conflictFixture(async(path,opts)=>{
            calls.push(path);
            if(path.endsWith('/reset')) return Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9});
            assert.equal(opts.headers.Authorization,'Bearer fresh');
            if(failure!=='写入') throw Error('读取失败');
            return Response.json({...cloud,generation:2});
        });
        app.resetInput.value='synthetic-passphrase';
        if(failure==='写入') db.failKey='sync';
        await app.confirmResetDevices();
        assert.equal(app.syncConnection,null);
        db.failKey=null;
        if(failure==='换空间') {
            const next=await db.writeSync({connection:connection('two'),connEpoch:2},3,1);
            await app.closeSyncDialog();
            assert.deepEqual(await db.readSync(),next);
            assert.deepEqual(await db.read(),ordinary);
            assert.match(app.syncError,/变化|刷新/);
            return;
        }
        await app.closeSyncDialog();
        app.config=config('本机继续');
        assert.ok(await app.saveLocalNavigation(),app.localError);
        assert.equal((await db.readSync()).connection,null);
        assert.deepEqual((await db.read()).previous,ordinary.config);
        assert.deepEqual((await db.read()).checkpoint,ordinary.checkpoint);
        const restored=await db.writeSync({connection:connection('one'),connEpoch:3},4,2);
        assert.deepEqual(restored.recovery,sync.recovery);
        assert.deepEqual(restored.otherRecovery,sync.otherRecovery);
        assert.deepEqual(calls,['/api/sync/device/reset','/api/sync/config']);
    });
}

test('S04 两侧相等时提交前最后输入保留防误关，保存后仅以新基线上传新内容',async()=>{
    const posts=[];
    const {app,db,sync,cloud,ordinary}=await conflictFixture(async(path,opts)=>{
        posts.push(JSON.parse(opts.body));
        return Response.json({success:true,revision:10,generation:1});
    });
    cloud.config=structuredClone(ordinary.config);
    db.beforeComplete=()=>{
        db.beforeComplete=null;
        app.config=config('迟到的新输入');
    };
    await app.resolveSyncConflict('cloud');
    assert.equal(app.config.searchEngines[0].name,'迟到的新输入');
    assert.deepEqual(await db.read(),ordinary);
    assert.notEqual(app.syncStatus,'synced');
    assert.ok(app.localError || app.localPending);
    const record=await db.readSync();
    assert.equal(record.connection.revision,9);
    assert.deepEqual(record.recovery,sync.recovery);
    assert.deepEqual(record.otherRecovery,sync.otherRecovery);
    assert.deepEqual(posts,[]);
    app.scheduleSyncUpload=()=>{};
    app.syncTabId='late';
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.equal(posts.length,1);
    assert.equal(posts[0].revision,9);
    assert.deepEqual(posts[0].config,config('迟到的新输入'));
});

test('N01 隔离 HTTP 超额正文连续三轮轮询与重载调度均零重发，精简仅上传一次',async t=>{
    const {app,db,writes,seed,a,read}=await isolatedUsers(t);
    app.config.categories=[{id:'cat',name:'测试',bookmarks:[{id:'id',title:'t',url:'https://example.test/'+'b'.repeat(3000)}]}];
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    const rejected=(await db.readSync()).pending;
    assert.equal(rejected.quotaRejected,true);
    let scheduled=0;
    app.scheduleSyncUpload=()=>scheduled++;
    for(let i=0;i<3;i++){
        await app.syncPullCheck();
        if(scheduled) await app.uploadOnce();
    }
    await app.uploadOnce();
    assert.deepEqual(writes.map(w=>w.status),[503]);
    assert.equal(scheduled,0);
    assert.equal(app.syncStatus,'failed');
    assert.deepEqual(await (await read(a.second)).json(),seed);
    app.config=config('精简后');
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.deepEqual(writes.map(w=>w.status),[503,200]);
    assert.notEqual(writes[1].body.operationId,rejected.operationId);
    assert.equal(writes[1].body.revision,seed.revision);
});

test('S03 仅本机断开落盘失败时保持可操作，容量恢复后再次关闭成功',async()=>{
    const {app,db,sync}=await conflictFixture(async path=>{
        if(path.endsWith('/reset')) return Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9});
        throw Error('网络中断');
    });
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    db.failKey='sync';
    let locked;
    app.renderSyncDialog=()=>{locked=app.syncBusy;};
    await app.closeSyncDialog();
    assert.deepEqual(await db.readSync(),sync);
    assert.ok(app.syncResetAttempt);
    assert.equal(locked,false);
    db.failKey=null;
    await app.closeSyncDialog();
    assert.equal((await db.readSync()).connection,null);
    assert.equal(app.syncResetAttempt,null);
});

test('S02 新授权重读跨越24小时边界时停止落盘并要求再次确认',async()=>{
    let offset=0,reads=0,posts=0;
    class Clock extends Date {static now(){return 1000000+offset;}}
    const {app,db,sync,cloud}=await conflictFixture(async path=>{
        if(path.endsWith('/reset')){
            posts++;
            return Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9});
        }
        if(++reads===1) throw Error('断线');
        offset=86400000;
        return Response.json({...cloud,generation:2});
    },Clock);
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    offset=86399999;
    await app.confirmResetDevices();
    assert.equal(posts,1);
    assert.equal(reads,2);
    assert.deepEqual(await db.readSync(),sync);
    assert.match(app.syncError,/重新确认/);
});

test('N01 超额重载保留拒绝记录，云端推进后的比较状态优先于旧上传调度',async t=>{
    const {app,db,writes,a,seed,server}=await isolatedUsers(t);
    app.config.categories=[{id:'cat',name:'测试',bookmarks:[{id:'id',title:'t',url:'https://example.test/'+'b'.repeat(3000)}]}];
    await app.saveLocalNavigation();
    await app.uploadOnce();
    const rejected=(await db.readSync()).pending;
    const reload=Object.assign(Object.create(Object.getPrototypeOf(app)),app,{
        config:(await db.read()).config,syncConnection:null,syncPending:null,syncStatus:'local',
        bindSyncChannel(){},startSyncPolling(){}
    });
    delete reload.scheduleSyncUpload;
    await reload.loadSyncState();
    assert.equal(reload.syncStatus,'failed');
    assert.deepEqual(reload.syncPending,rejected);
    const advanced=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
        body:{revision:seed.revision,generation:seed.generation,operationId:crypto.randomUUID(),config:config('另台更新'),modules:seed.modules}});
    assert.equal(advanced.status,200);
    await reload.syncPullCheck();
    assert.equal(reload.syncStatus,'conflict');
    reload.scheduleSyncUpload();
    assert.equal(reload.syncStatus,'conflict');
    assert.deepEqual(writes.map(x=>x.status),[503]);
});

test('R04 已有默认缓存时预取挂起须限时返回，迟到结果保留编辑与磁盘',async()=>{
    const db=fixture(),remote=Promise.withResolvers();
    const cached=await visit(db,config('旧缓存'));
    const original=await db.read();
    let app,timeout,delay;
    const pending=visit(db,remote.promise,{},{
        setTimeout(fn,ms){timeout=fn;delay=ms;return 1;},clearTimeout(){}
    },value=>{app=value;});
    await new Promise(r=>setImmediate(r));
    assert.ok(timeout && delay>0 && delay<=5000,'已有缓存仍在无限等待远端');
    timeout();
    assert.deepEqual(await pending,cached);
    app.editLayout=true;app.config=config('超时后编辑');
    remote.resolve(config('迟到'));
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(app.config,config('超时后编辑'));
    assert.deepEqual(await db.read(),original);
});

test('R04 等待默认读取时开始编辑、另一页先保存或写入中止，均保留最新本地状态',async()=>{
    for(const mode of ['edit','other','abort']){
        const db=fixture(),remote=Promise.withResolvers();
        const cached=await visit(db,config('旧缓存'));
        let app;
        const pending=visit(db,remote.promise,{}, {},value=>{app=value;});
        await new Promise(r=>setImmediate(r));
        if(mode==='edit'){app.editLayout=true;app.config=config('输入');}
        if(mode==='other')await db.write(config('个人'),1);
        if(mode==='abort')db.abortCommit=true;
        remote.resolve(config('远端'));
        const displayed=await pending;
        const disk=await db.read();
        assert.equal(disk.revision,mode==='other'?2:1);
        assert.deepEqual(disk.config,mode==='other'?config('个人'):cached);
        assert.deepEqual(displayed,mode==='edit'?config('输入'):disk.config);
    }
});
test('R04 首次访问迁移已有主题偏好，后续默认更新保留个人选择',async()=>{
    const db=fixture();
    const result=await visit(db,config('初始'),{},{localStorage:{getItem:()=> 'dark',removeItem(){}}});
    assert.equal(result.theme,'dark');
    const personal=await db.read();
    assert.equal(Object.hasOwn(personal,'siteDefault'),false);
    assert.deepEqual(await visit(db,config('后来')),result);
    assert.deepEqual(await db.read(),personal);
});

async function closingReset(){
    const f=await conflictFixture(async path=>Response.json(path.endsWith('/reset')
        ?{success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9}
        :{...f.cloud,config:f.ordinary.config,generation:2}));
    const feedback=[];
    f.app.resetInput.value='synthetic-passphrase';
    f.app.startSyncPolling=()=>feedback.push('poll');
    f.app.showToast=m=>feedback.push(m);
    return {...f,feedback};
}
for(const phase of ['before','guard','committed','retry','other']){
    test('S02 授权落盘期间关闭 '+phase+'，旧流程不得接入或误删新空间',async()=>{
        const {app,db,ordinary,sync,feedback}=await closingReset();
        let closing;
        const close=()=>{closing=app.closeSyncDialog();};
        if(phase==='before'){
            const open=db.open;
            db.open=async()=>{db.open=open;close();return open();};
        }else if(phase==='guard'){
            const write=db.writeSync.bind(db);
            db.writeSync=(patch,...args)=>{
                db.writeSync=write;
                const guard=patch.guard;
                Object.defineProperty(patch,'guard',{get(){close();return guard;}});
                return write(patch,...args);
            };
        }else db.beforeComplete=()=>{
            db.beforeComplete=null;
            if(phase==='retry')db.failKey='sync';
            if(phase==='other'){
                app.syncConnection=connection('two');
                app.syncConnEpoch=3;
                app.syncResetAttempt=null;
                app.syncResetOperationId=null;
                db.writeSync({connection:app.syncConnection,connEpoch:3},4,2);
            }
            close();
        };
        await app.confirmResetDevices();await closing;
        assert.deepEqual(feedback,[]);
        assert.deepEqual(await db.read(),ordinary);
        if(phase==='other'){
            assert.equal(app.syncConnection?.spaceId,'two');
            assert.equal((await db.readSync()).connection.spaceId,'two');
            return;
        }
        assert.equal(app.syncConnection,null);
        if(phase==='retry'){
            assert.match(app.syncError,/重试/);
            assert.equal(app.syncBusy,false);
            assert.ok(app.syncResetAttempt);
            db.failKey=null;
            await app.closeSyncDialog();
        }
        const disk=await db.readSync();
        assert.equal(disk.connection,null);
        assert.equal(app.syncResetAttempt,null);
        assert.notEqual(app.syncStatus,'synced');
        const restored=await db.writeSync({connection:connection('one'),connEpoch:disk.connEpoch+1},disk.revision,disk.connEpoch);
        assert.deepEqual(restored.recovery,sync.recovery);
        assert.deepEqual(restored.otherRecovery,sync.otherRecovery);
    });
}

test('S02 授权事务返回与页面接入之间关闭，内存不暴露新令牌',async()=>{
    const {app,db,feedback}=await closingReset();
    const save=app.persistSyncConnection.bind(app);
    let closing,visible;
    app.persistSyncConnection=async(...args)=>{
        const record=await save(...args);
        visible=app.syncConnection?.deviceToken;
        closing=app.closeSyncDialog();
        return record;
    };
    await app.confirmResetDevices();await closing;
    assert.notEqual(visible,'fresh');
    assert.equal((await db.readSync()).connection,null);
    assert.equal(app.syncConnection,null);
    assert.deepEqual(feedback,[]);
});

for(const mode of ['close','timeout']) test('S03 新令牌重读挂起仍可仅本机 '+mode,async()=>{
    let count=0,signal,timeout,delay;
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    const {app,db,ordinary,cloud}=await conflictFixture(async(path,opts)=>{
        if(path.endsWith('/reset'))return Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9});
        if(++count===1)throw Error('断网');
        signal=opts.signal;started.resolve();
        return gate.promise;
    },Date,{setTimeout(fn,ms){timeout=fn;delay=ms;return 1;},clearTimeout(){}});
    app.resetInput.value='synthetic-passphrase';
    await app.confirmResetDevices();
    assert.equal(app.syncConnection,null);
    let finished=false;
    const task=app.confirmResetDevices().finally(()=>{finished=true;});
    await started.promise;
    if(mode==='timeout'){
        assert.equal(typeof timeout,"function");
        assert.equal(delay,20000);
        timeout();
        await new Promise(r=>setImmediate(r));
        assert.equal(app.syncBusy,false);
        assert.match(app.syncError,/超时/);
    }
    await app.closeSyncDialog();
    await new Promise(r=>setImmediate(r));
    assert.equal((await db.readSync()).connection,null);
    assert.equal(finished,true);
    assert.equal(signal.aborted,true);
    assert.equal(app.syncBusy,false);
    gate.resolve(Response.json({...cloud,generation:2}));await task;
    assert.equal(app.syncResetAttempt,null);
    assert.equal(app.syncConnection,null);
    assert.deepEqual(await db.read(),ordinary);
    app.config=config('继续仅本机');
    assert.ok(await app.saveLocalNavigation(),app.localError);
    assert.equal(count,2);
});

for(const outage of ['once','persistent'])test('N01 隔离 HTTP 拒绝标记保存失败 '+outage+' 同页只提交一次，恢复补存再精简',async t=>{
    const {app,db,writes,seed,a,read}=await isolatedUsers(t);
    const write=db.writeSync.bind(db);
    let failures=0,down=true;
    db.writeSync=async(patch,...args)=>{
        if(down && patch.pending?.quotaRejected){
            failures++;
            if(outage==='once')down=false;
            throw Error('模拟拒绝标记写入失败');
        }
        return write(patch,...args);
    };
    app.config.categories=[{id:'cat',name:'测试',bookmarks:[{id:'id',title:'t',url:'https://example.test/'+'c'.repeat(3000)}]}];
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.ok(failures);
    const first=writes[0].body;
    for(let i=0;i<3;i++){
        await app.refreshSyncRecord();
        await app.syncPullCheck();
        await app.uploadOnce();
    }
    await app.runManualSync();
    const pull=app.syncPullCheck.bind(app);
    let checking;
    app.syncPullCheck=()=>checking=pull();
    await app.onSyncOnline();
    assert.ok(checking,'联网重读本机状态后必须完成云端复核');
    await checking;
    await app.uploadOnce();
    assert.deepEqual(writes.map(w=>w.status),[503]);
    assert.deepEqual(await (await read(a.second)).json(),seed);
    down=false;
    await app.syncPullCheck();
    assert.equal((await db.readSync()).pending.quotaRejected,true);
    app.config=config('已精简');
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();
    assert.deepEqual(writes.map(w=>w.status),[503,200]);
    assert.notEqual(writes[1].body.operationId,first.operationId);
    assert.equal(writes[1].body.revision,seed.revision);
    assert.deepEqual(writes[1].body.config,app.config);
});

for(const phase of ['layout','settings','other','abort','editing']){
    test('S04 普通轮询相同内容确认期间 '+phase,async()=>{
        const {app,db,cloud,ordinary}=await conflictFixture(async()=>Response.json(cloud));
        cloud.config=structuredClone(ordinary.config);
        const prior=await db.writeSync({connection:{...connection('one'),generation:1},uploadedPayloadKey:'prior'},3,1);
        Object.assign(app,{syncConnection:prior.connection,syncStatus:'pending',syncConflict:null,syncRecordRevision:4,
            syncUploadedPayloadKey:'prior',editLayout:phase==='editing'});
        if(phase==='other')await db.write(config('另页输入'),3);
        if(phase==='abort')db.abortSync=true;
        let settings=false;
        app.localSettingsChanged=()=>settings;
        db.beforeComplete=()=>{
            db.beforeComplete=null;
            if(phase==='layout'){app.editLayout=true;app.config=config('事务末尾输入');}
            if(phase==='settings')settings=true;
        };
        await app.syncPullCheck();
        const saved=await db.readSync();
        if(phase==='abort'||phase==='other'){
            assert.deepEqual(saved,prior);
            assert.equal(app.syncUploadedPayloadKey,'prior');
            assert.equal(app.syncPending.operationId,'queued');
            return;
        }
        assert.equal(saved.connection.revision,9);
        assert.equal(saved.pending,null);
        assert.deepEqual(saved.recovery,prior.recovery);
        assert.deepEqual(saved.otherRecovery,prior.otherRecovery);
        assert.deepEqual(await db.read(),ordinary);
        if(phase==='editing')assert.equal(app.syncStatus,'synced');
        if(phase==='settings'){
            assert.ok(app.localSettingsChanged());
            assert.notEqual(app.syncStatus,'synced');
        }
        if(phase==='layout'){
            assert.deepEqual(app.config,config('事务末尾输入'));
            assert.ok(app.localError || app.localPending);
            assert.notEqual(app.syncStatus,'synced');
            app.scheduleSyncUpload=()=>{};
            assert.ok(await app.saveLocalNavigation(),app.localError);
            assert.deepEqual((await db.read()).config,app.config);
        }
    });
}

test('S02 隔离 HTTP 实际重置已提交而响应丢失，只有重新确认才可再次撤销',async t=>{
    let issued;
    const {a,b,app,db,seed,read,resets,writes,document}=await isolatedUsers(t,false,async(path,response)=>{
        if(path.endsWith('/reset') && !issued){
            issued=await response.json();
            throw Error('模拟已提交后回执丢失');
        }
    });
    app.resetInput.value=a.secret;
    const before=await db.readSync();
    await app.confirmResetDevices();
    assert.equal(issued.generation,seed.generation+1);
    await app.confirmResetDevices();
    assert.equal(resets.length,1);
    assert.match(app.syncError,/重新确认/);
    assert.deepEqual(await db.readSync(),before);
    assert.equal(app.syncConnection.deviceToken,a.first.deviceToken);
    for(const d of [a.first,a.second])assert.equal((await read(d)).status,401);
    const state=await (await read(issued)).json();
    assert.equal(state.generation,issued.generation);
    assert.deepEqual(state.config,seed.config);
    // 旧代次已经失效。重新检查原口令取得当前目标，再明确确认第二次撤销。
    const {get}=await joinDialog({app,db,document},a.secret);
    assert.equal(app.syncSpaceInfo.generation,issued.generation);
    await get('syncResetDevices').dispatch('click');
    get('syncResetPassphrase').value=a.secret;
    await get('syncResetConfirm').dispatch('click');
    assert.equal(resets.length,2);
    assert.notEqual(resets[0],resets[1]);
    assert.equal(app.syncConnection.generation,issued.generation+1);
    assert.equal((await read(issued)).status,401);
    assert.equal((await read(app.syncConnection)).status,200);
    for(const d of [b.first,b.second])assert.equal((await read(d)).status,200);
    assert.equal(writes.length,0);
});

async function freshSyncPage(db,server,driver,beforeLoad){
    const win={crypto,addEventListener(){},NavigationSchema:window.NavigationSchema,LocalNavigation:class{static version=window.LocalNavigation.version;constructor(){return db;}}};
    const requests=[];
    const document={readyState:'loading',addEventListener(){},querySelector:()=>null};
    const request=async(path,opts)=>{
        requests.push([path,opts.method||'GET']);
        driver?.observe(path,opts);
        return fetch(server.base+path,{...opts,headers:{...opts.headers,Origin:server.base}});
    };
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App = App; let app;'),
        {window:win,document,fetch:request,structuredClone,crypto,TextEncoder,AbortController,navigator:{onLine:true},
            setTimeout,clearTimeout,clearInterval,...driver?.timers});
    const page=Object.assign(Object.create(win.App.prototype),{
        syncTabId:'fresh-page',bindSyncChannel(){},startSyncPolling(){},scheduleSyncUpload(){this.queued=true;},
        localSettingsChanged:()=>false,updateLocalBackup(){},setLocalStatus(){},showToast(){},renderSyncDialog(){}
    });
    if(driver){
        delete page.startSyncPolling;
        delete page.scheduleSyncUpload;
        const start=page.startSyncUpload;
        page.startSyncUpload=function(){return driver.upload=start.call(this);};
    }
    beforeLoad?.(page,document);
    await page.loadLocalNavigation();
    await page.loadSyncState();
    await driver?.upload;
    return {page,requests,document};
}

test('S03 隔离 HTTP 首次重读关闭后新实例清掉失效授权，保留原稿和两方向恢复点',async t=>{
    const {app,server,a,db,resets}=await isolatedUsers(t,false,async path=>{
        if(path==='/api/sync/config')await app.closeSyncDialog();
    });
    const ordinary=await db.read();
    await db.writeSync({recovery:point('local',7)},4,2);
    const before=await db.writeSync({recovery:point('cloud',8)},5,2);
    await app.refreshSyncRecord();
    app.resetInput.value=a.secret;
    await app.confirmResetDevices();
    assert.deepEqual(await db.readSync(),before);
    const {page,requests}=await freshSyncPage(db,server);
    assert.equal(resets.length,1);
    assert.equal(page.syncConnection,null);
    assert.deepEqual(requests,[['/api/sync/config','GET']]);
    const after=await db.readSync();
    assert.equal(after.connection,null);
    assert.deepEqual(await db.read(),ordinary);
    page.config=config('新实例本机修改');
    assert.ok(await page.saveLocalNavigation(),page.localError);
    assert.deepEqual((await db.read()).checkpoint,ordinary.checkpoint);
    const restored=await db.writeSync({connection:connection(a.first.spaceId),connEpoch:after.connEpoch+1},after.revision,after.connEpoch);
    assert.deepEqual(restored.recovery,before.recovery);
    assert.deepEqual(restored.otherRecovery,before.otherRecovery);
});

test('N01 隔离 HTTP 新实例仅从持久记录恢复拒绝标记，远端推进优先比较',async t=>{
    const {app,server,a,db,seed}=await isolatedUsers(t);
    app.config.categories=[{id:'cat',name:'测试',bookmarks:[{id:'id',title:'t',url:'https://example.test/'+'x'.repeat(3000)}]}];
    await app.saveLocalNavigation();await app.uploadOnce();
    const {page,requests}=await freshSyncPage(db,server);
    assert.equal(page.syncPending.quotaRejected,true);
    assert.equal(page.syncStatus,'failed');
    const advanced=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
        body:{revision:seed.revision,generation:seed.generation,operationId:crypto.randomUUID(),config:config('推进'),modules:seed.modules}});
    assert.equal(advanced.status,200);
    await page.syncPullCheck();await page.uploadOnce();
    assert.equal(page.syncStatus,'conflict');
    assert.equal((await db.readSync()).connection.comparison.revision,seed.revision+1);
    assert.ok(requests.every(([,method])=>method==='GET'));
});

test('S02 补偿断开失败显示可点击的断开重试入口，禁用已取消的授权保存',async()=>{
    const {app,db}=await closingReset();
    app.requestResetDevices();
    const body={};
    app.syncDialogEl={querySelector:()=>body,remove(){}};
    delete app.renderSyncDialog;
    let close;
    db.beforeComplete=()=>{db.beforeComplete=null;db.failKey='sync';close=app.closeSyncDialog();};
    await app.confirmResetDevices();await close;
    assert.match(body.innerHTML,/id="syncResetLocal"[^>]*>重试本机断开/);
    assert.doesNotMatch(body.innerHTML,/id="syncResetConfirm"/);
    db.failKey=null;
    await app.closeSyncDialog();
    assert.equal((await db.readSync()).connection,null);
});
test('S02 新标签切换连接并通知后，原事务返回不能改动新连接',async()=>{
    const {app,db,feedback}=await closingReset();
    const write=app.persistSyncConnection.bind(app);
    let newer;
    app.persistSyncConnection=async(...args)=>{
        const saved=await write(...args);
        newer=await db.writeSync({connection:connection('two'),connEpoch:3},saved.revision,saved.connEpoch);
        app.syncConnEpoch=newer.connEpoch;app.syncConnection=newer.connection;
        return saved;
    };
    await app.confirmResetDevices();
    assert.equal(app.syncConnection.spaceId,'two');
    assert.deepEqual(await db.readSync(),newer);
    assert.deepEqual(feedback,[]);
});

for(const mode of ['timeout','invalid','abort','editing']) test('S04cache 默认缓存二读失败保护 '+mode,async()=>{
    const db=fixture(),remote=Promise.withResolvers(),again=Promise.withResolvers();
    const cached=await visit(db,config('首次缓存')),original=await db.read();
    const read=db.read.bind(db),write=db.write.bind(db);
    let reads=0,writes=0,app,due,fire,done=false;
    db.read=()=>++reads===2?again.promise:read();
    db.write=(...args)=>{writes++;return write(...args);};
    db.abortCommit=true;
    const task=visit(db,remote.promise,{},{
        setTimeout(fn,ms){fire=fn;due=ms;return 1;},clearTimeout(){}
    },v=>{app=v;}).finally(()=>{done=true;});
    const tick=()=>new Promise(r=>setImmediate(r));
    await tick();
    if(mode==='invalid')remote.resolve({categories:'invalid'});
    else if(mode==='abort')remote.resolve(config('新站点'));
    else {
        const advanceTo=ms=>{if(ms>=due)fire();};
        advanceTo(2999);await tick();
        assert.equal(done,false);assert.equal(reads,1);
        advanceTo(3000);
    }
    await tick();
    assert.equal(reads,2);
    if(mode==='editing'){app.editLayout=true;app.config=config('正在编辑');}
    again.reject(new DOMException('二次读取中止','AbortError'));
    const expected=mode==='editing'?config('正在编辑'):cached;
    assert.deepEqual(await task,expected);
    remote.resolve(config('迟到站点'));await tick();
    assert.deepEqual(app.config,expected);
    assert.equal(writes,mode==='abort'?1:0);
    assert.equal(original.siteDefault,true);
    assert.deepEqual(await read(),original);
});

async function resetDialog(f) {
    const events={},body={},overlay={addEventListener:(k,v)=>events[k]=v,querySelector:k=>k==='#syncDialogBody'?body:null,remove(){}};
    f.document.createElement=()=>({content:{firstChild:overlay}});
    f.document.body={appendChild(){}};
    await f.app.openSyncDialog();
    delete f.app.renderSyncDialog;
    f.app.requestResetDevices();
    f.app.resetInput.value='synthetic-passphrase';
    return {body,close:method=>method==='Esc'?events.keydown({key:'Escape',preventDefault(){},stopPropagation(){}}):
        events.click({target:{id:method,closest:()=>method==='X'}})};
}
function syncClock(){
    let now=0;
    const timers=new Map();
    return {
        setTimeout(fn,ms){timers.set(fn,now+ms);return fn;},
        clearTimeout(fn){timers.delete(fn);},
        async advance(ms){
            const until=now+ms;
            for(;;){
                const next=[...timers].sort((a,b)=>a[1]-b[1])[0];
                if(!next||next[1]>until)break;
                now=next[1];timers.delete(next[0]);await next[0]();
            }
            now=until;
        }
    };
}
async function firstRead(state,clock){
    const started=Promise.withResolvers(),gate=Promise.withResolvers(),calls=[];
    let delay,fire;
    const f=await conflictFixture(async(path,opts)=>{
        calls.push([path,opts.method]);
        if(path.endsWith('/reset'))return Response.json({success:true,spaceId:'one',generation:2,deviceToken:'fresh',revision:9});
        started.resolve(opts.signal);return gate.promise;
    },Date,clock||{setTimeout(fn,ms){delay=ms;fire=fn;return 1;},clearTimeout(){}});
    const {app,db,sync}=f;
    const saved=await db.writeSync({connection:{...sync.connection,comparison:state==='conflict'?f.cloud:null},
        pending:state==='pending'?sync.pending:null,claim:state==='pending'?{id:'tab',at:1}:null},3,1);
    app.applySyncRecord(saved);
    if(state!=='conflict')app.syncConflict=null;
    app.syncStatus=state==='pending'?'pending':'synced';
    const dialog=await resetDialog(f);
    const task=app.confirmResetDevices();
    const signal=await started.promise;
    return {...f,...dialog,calls,gate,task,signal,delay,fire};
}
for(const state of ['connected','pending','conflict'])for(const method of ['syncResetLocal','X','Esc']){
    test('T01 首次核对新授权时选择仅本机 '+state+' '+method,async()=>{
        const {app,db,ordinary,cloud,sync,gate,task,signal,calls,close,body}=await firstRead(state);
        assert.match(body.innerHTML,/id="syncResetLocal"/);
        await close(method);await task;
        gate.resolve(Response.json({...cloud,generation:2}));
        await new Promise(r=>setImmediate(r));
        assert.equal(signal.aborted,true);
        const disk=await db.readSync();
        assert.equal(app.syncConnection,null);
        assert.equal(app.syncConflict,null);
        assert.equal(app.syncStatus,'local');
        for(const k of ['connection','pending','claim'])assert.equal(disk[k],null);
        assert.equal(app.syncBusy,false);
        assert.deepEqual(await db.read(),ordinary);
        const fresh=await freshSyncPage(db,{});
        assert.equal(fresh.page.syncConnection,null);
        assert.deepEqual(fresh.requests,[]);
        assert.equal(calls.length,2);
        const restored=await db.writeSync({connection:connection('one'),connEpoch:disk.connEpoch+1},disk.revision,disk.connEpoch);
        assert.deepEqual(restored.recovery,sync.recovery);
        assert.deepEqual(restored.otherRecovery,sync.otherRecovery);
    });
}
for(const change of ['space','token','epoch','revision','ordinary'])test('T01 仅本机断开复核 '+change,async()=>{
    const {db,close,task}=await firstRead('pending');
    const record=await db.readSync();
    if(change==='ordinary')await db.write(config('另一页'),3);
    else await db.writeSync({connection:{...record.connection,...(change==='space'?{spaceId:'two'}:change==='token'?{deviceToken:'other'}:{})},
        connEpoch:change==='epoch'?2:1},record.revision,1);
    const before=await db.readSync(),ordinary=await db.read();
    await close('syncResetLocal');await task;
    assert.deepEqual(await db.readSync(),before);
    assert.deepEqual(await db.read(),ordinary);
});
for(const elapsed of [19999,20000])test('T01 新授权读取截止边界 '+elapsed,async()=>{
    const {app,gate,cloud,delay,fire,signal,task}=await firstRead('connected');
    assert.equal(delay,20000);
    if(elapsed>=delay)fire();
    gate.resolve(Response.json({...cloud,generation:2}));
    await task;
    assert.equal(signal.aborted,elapsed===20000);
    if(elapsed===20000){assert.match(app.syncError,/超时/);assert.equal(app.syncConnection,null);}
    else assert.equal(app.syncConnection?.deviceToken,'fresh');
});

for(const outcome of ['取消','保存','防抖'])test('T02 设置草稿多次轮询与联网恢复 '+outcome,async()=>{
    const clock=syncClock();
    const posts=[],btn={dataset:{}},online={onLine:true};
    const {app,db,ordinary,cloud,document}=await conflictFixture(async(path,opts)=>{
        assert.equal(path,'/api/sync/config');
        if((opts.method||'GET')==='GET')return Response.json(cloud);
        assert.equal(opts.method,'POST');
        const body=JSON.parse(opts.body);posts.push(body);
        Object.assign(cloud,{revision:10,config:body.config});
        return Response.json({success:true,revision:cloud.revision,generation:cloud.generation});
    },Date,{navigator:online,...clock});
    const controls=new Map(['#localSettingsForm','#grid','#engineBtn','#localDoneBtn','#localSettingsError','#layoutBtn'].map(id=>[id,{focus(){}}]));
    document.querySelector=id=>id==='#syncBtn'?btn:controls.get(id);
    app.exitEditLayout=app.refreshLocalNavigation=()=>{};
    app.confirmAction=async()=>true;
    app.handleSyncUploadFailure=async error=>{throw error;};
    delete app.localSettingsChanged;
    app.startSyncPolling=()=>{};
    if(outcome!=='防抖')app.scheduleSyncUpload=()=>{};
    cloud.config=structuredClone(ordinary.config);
    app.applySyncRecord(await db.writeSync({connection:{...connection('one'),generation:1},uploadedPayloadKey:'prior'},3,1));
    Object.assign(app,{syncConflict:null,syncStatus:'pending',syncUploadedPayloadKey:'prior',syncTabId:'draft'});
    const draft={...structuredClone(ordinary.config),theme:'dark'};
    db.beforeComplete=()=>{db.beforeComplete=null;app.localSettingsDraft=structuredClone(draft);};
    const statuses=[],set=app.setSyncStatus.bind(app);
    app.setSyncStatus=value=>{set(value);statuses.push(app.syncStatus);};
    for(let i=0;i<4;i++)await app.syncPullCheck();
    await app.runManualSync();
    for(const trigger of ['onSyncOnline','onSyncVisibilityChange']){
        app[trigger]();await new Promise(r=>setImmediate(r));
    }
    assert.equal(statuses.includes('synced'),false);
    assert.equal(app.syncStatus,'pending');
    assert.doesNotMatch(btn.title,/离线/);
    assert.match(btn.title,/未保存|待同步/);
    assert.deepEqual(app.localSettingsDraft,draft);
    assert.deepEqual(await db.read(),ordinary);
    assert.equal(posts.length,0);
    if(outcome==='取消')await app.cancelEditSession();
    if(outcome==='保存'||outcome==='防抖'){
        await app.saveEditSession();
        assert.equal(app.localSettingsDraft,null);
        assert.equal((await db.read()).config.theme,'dark');
        if(outcome==='防抖'){
            app.onSyncOnline();
            await new Promise(r=>setImmediate(r));
            await clock.advance(499);assert.equal(posts.length,0);
            await clock.advance(1);assert.equal(posts.length,1);
            await clock.advance(2000);
        }else await app.uploadOnce();
        assert.equal(posts.length,1);
        assert.equal(posts[0].revision,9);
        assert.equal(posts[0].config.theme,'dark');
    }
    await app.syncPullCheck();
    assert.equal(app.syncStatus,'synced');
    assert.equal(posts.length,outcome==='取消'?0:1);
});

for(const outcome of ['success','failure','timeout'])test('T03 首次撤销挂起后关闭与迟到结果隔离 '+outcome,async()=>{
    const old=Promise.withResolvers(),next=Promise.withResolvers(),started=Promise.withResolvers(),again=Promise.withResolvers();
    const resets=[],notices=[];
    let fire,delay;
    const {app,db,sync}=await conflictFixture(async(path,opts)=>{
        assert.ok(path.endsWith('/reset'));
        resets.push(JSON.parse(opts.body).operationId);
        if(resets.length===1){started.resolve(opts.signal);return old.promise;}
        again.resolve();return next.promise;
    },Date,{setTimeout(fn,ms){fire=fn;delay=ms;return 1;},clearTimeout(){}});
    app.showToast=m=>notices.push(m);
    app.resetInput.value='synthetic-passphrase';
    let finished=false;
    const task=app.confirmResetDevices().finally(()=>{finished=true;});
    const signal=await started.promise;
    if(outcome==='timeout'){
        assert.equal(delay,20000);fire();await task;
        assert.match(app.syncError,/结果未确认/);
        await app.confirmResetDevices();
    }
    await app.closeSyncDialog();
    await new Promise(r=>setImmediate(r));
    assert.equal(app.syncBusy,false);
    assert.equal(finished,true);
    assert.equal(signal.aborted,true);
    assert.equal(resets.length,1);
    if(outcome!=='timeout')assert.match(notices.join(''),/结果未确认/);
    app.requestResetDevices();
    const newer=app.confirmResetDevices();await again.promise;
    assert.notEqual(resets[0],resets[1]);
    const msg=app.syncError,token=app.syncResetOperationId;
    if(outcome==='failure')old.reject(Error('迟到失败'));
    else old.resolve(Response.json({success:true,spaceId:'one',deviceToken:'old',generation:2,revision:9}));
    await task;await new Promise(r=>setImmediate(r));
    assert.equal(app.syncBusy,true);assert.equal(app.syncError,msg);
    assert.equal(app.syncResetOperationId,token);
    assert.deepEqual(await db.readSync(),sync);
    assert.equal(resets.length,2);
    next.reject(Error('断网'));await newer;
    assert.equal(app.syncBusy,false);
    assert.match(app.syncError,/结果未确认/);
});

for(const mode of ['anonymous','admin','failure','quota','revoked','timeout','edit','entry','switch','read-failure','read-failure-switch','read-failure-draft','read-failure-form-add','read-failure-form-edit','read-failure-form-category','read-failure-form-cancel','second-retry','second-switch','clock-response','clock-timeout','poll-paused','poll-disabled','poll-personal','poll-generation'])test('T04 正式首页启动延迟身份探测 '+mode,async()=>{
    const {db,sync,cloud,ordinary}=await conflictFixture();
    const pending={...sync.pending,createdAt:Date.now(),quotaRejected:mode==='quota'};
    await db.writeSync({connection:{...connection('one'),generation:1},pending},3,1);
    const polling=mode.startsWith('poll-'),intervals=new Map(),release=Promise.withResolvers();
    let governed=true;
    if(polling)await db.writeSync({connection:{...connection('one'),generation:1,personalPaused:mode==='poll-personal'},
        pending:null,uploadedPayloadKey:pending.payloadKey},4,1);
    const formMode=mode.startsWith('read-failure-form-');
    if(formMode){
        const seed=config('原导航');
        seed.categories=[{id:'cat',name:'分类',bookmarks:[{id:'first',title:'原标题',url:'https://original.test/'}]}];
        Object.assign(ordinary,await db.write(seed,ordinary.revision));
    }
    const button={dataset:{}},timers=new Map();
    let unownedWrites=0;
    if(mode.startsWith('read-failure')){
        const read=db.readSync.bind(db),write=db.write.bind(db);
        db.readSync=async()=>{db.readSync=read;throw Error('读取中止');};
        db.write=(...args)=>{if(!args[4]?.spaceId)unownedWrites++;return write(...args);};
    }
    if(mode==='edit')await db.writeSync({pending:null,uploadedPayloadKey:pending.payloadKey},4,1);
    const identity=Promise.withResolvers(),frame=Promise.withResolvers(),calls=[];
    const win={NavigationSchema:window.NavigationSchema,LocalNavigation:class{
        static version=window.LocalNavigation.version;
        constructor(){return db;}
    },addEventListener(){}};
    const document={readyState:'loading',addEventListener(){},querySelector:id=>id==='#loader'?{remove(){}}:id==='#app'?{}:id==='#syncBtn'?button:null};
    let deadline,delay;
    const clock=syncClock();
    const deliverSession=async()=>{
        identity.resolve(Response.json({authenticated:true,trusted:true}));
        await new Promise(setImmediate);
    };
    if(mode==='clock-response')clock.setTimeout(deliverSession,20000);
    const fetch=async(path,opts)=>{
        if(path==='/api/session')return identity.promise;
        assert.equal(path,'/api/sync/config');
        calls.push([opts.method||'GET',opts.body&&JSON.parse(opts.body)]);
        if(polling&&governed){
            if(mode==='poll-generation')await release.promise;
            else return Response.json({error:'治理暂停',code:mode==='poll-paused'?'sync_paused':'space_disabled'},{status:503});
        }
        if(mode==='revoked')return Response.json({error:'撤销',code:'device_revoked'},{status:401});
        if(opts.method==='POST'){
            cloud.revision=9;cloud.config=JSON.parse(opts.body).config;
            return Response.json({success:true,revision:cloud.revision,generation:cloud.generation});
        }
        return Response.json(cloud);
    };
    cloud.revision=8;cloud.config=ordinary.config;
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App = App; let app;'),{
        window:win,document,location:{pathname:'/'},navigator:{onLine:true},crypto,structuredClone,TextEncoder,
        fetch,AbortController,requestAnimationFrame:fn=>frame.resolve(fn),
        setInterval(fn,ms){intervals.set(fn,ms);return fn;},clearInterval(fn){intervals.delete(fn);},setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout(fn){timers.delete(fn);},console:{error(){},warn(){}},
        AbortSignal:{timeout(ms){
            delay=ms;deadline=new AbortController();
            if(mode.startsWith('clock-'))clock.setTimeout(async()=>{deadline.abort();await new Promise(setImmediate);},ms);
            return deadline.signal;
        }}
    });
    const {loadSyncState,scheduleSyncUpload:schedule}=win.App.prototype;
    Object.assign(win.App.prototype,{gridSurface(){},render(){},applyTheme(){},bind(){this.bindSyncDialog();},updateLocalBackup(){},
        setLocalStatus(){},showToast(){},renderSyncDialog(){},scheduleSyncUpload(){},
        scheduleSyncRetry(){throw Error('意外重试');}});
    if(polling){
        win.App.prototype.loadSyncState=function(localOnly){
            const task=loadSyncState.call(this,localOnly);
            if(!localOnly)this.startup=task;
            return task;
        };
        const app=win.app=new win.App();
        const start=await frame.promise;
        identity.resolve(Response.json({authenticated:false}));
        start();await new Promise(setImmediate);
        if(mode==='poll-generation'){
            assert.ok(app.syncChecking);
            const changed=await db.writeSync({connection:{...connection('one'),generation:2,deviceToken:'new'},connEpoch:2},5,1);
            app.syncConnEpoch=changed.connEpoch;
            app.applySyncRecord(changed);
            app.startSyncPolling(300000);
            const timer=app.syncPollTimer;
            release.resolve();await app.startup;
            assert.equal(app.syncPollTimer,timer);
            assert.deepEqual([...intervals.values()],[300000]);
            assert.equal(app.syncConnection.deviceToken,'new');
            return;
        }
        await app.startup;
        if(mode==='poll-personal'){
            assert.deepEqual(calls,[]);
            assert.equal(intervals.size,0);
            assert.equal(app.syncStatus,'paused');
            assert.ok((await db.readSync()).connection.personalPaused);
            return;
        }
        assert.equal(app.syncHalted,mode.slice(5));
        assert.deepEqual([...intervals.values()],mode==='poll-paused'?[300000]:[]);
        governed=false;
        if(mode==='poll-paused'){
            app.syncPollTimer();
            await new Promise(setImmediate);
        }else await app.retrySyncAfterHalt();
        assert.equal(app.syncHalted,null);
        assert.deepEqual([...intervals.values()],[30000]);
        assert.deepEqual(calls.map(c=>c[0]),['GET','GET']);
        return;
    }
    win.App.prototype.startSyncPolling=()=>{};
    if(formMode||['edit','read-failure-switch'].includes(mode))win.App.prototype.scheduleSyncUpload=schedule;
    const app=win.app=new win.App();
    const start=await frame.promise;
    if(mode==='edit'){
        app.config=config('启动编辑');
        assert.ok(await app.saveLocalNavigation(),app.localError?.message);
        assert.deepEqual((await db.read()).config,app.config);
    }
    if(mode.startsWith('second-')){
        const read=db.readSync.bind(db);
        db.readSync=async()=>{db.readSync=read;throw Error('第二次读取中止');};
        identity.resolve(Response.json({authenticated:false}));
        start();await new Promise(setImmediate);
        assert.equal(app.syncRestoring,true);
        assert.deepEqual(calls,[]);
        if(mode==='second-switch')await db.writeSync({connection:{...connection('two'),generation:2},connEpoch:2},4,1);
        await button.onclick();await new Promise(setImmediate);
        if(mode==='second-switch'){
            assert.match(app.syncError,/其他标签/);
            assert.notEqual(app.syncConnection?.spaceId,'two');
            assert.deepEqual(calls,[]);
        }else{
            assert.equal(app.syncRestoring,false);
            assert.equal(calls[0]?.[0],'GET');
        }
        return;
    }
    if(mode.startsWith('read-failure')){
        if(formMode){
            const gate=Promise.withResolvers(),find=document.querySelector;
            const dialog={values:['未提交输入','https://draft.test/','','cat','stay'],choices:{}};
            let open=false;
            document.querySelector=s=>open&&s==='.ui-dialog-overlay:not(#syncDialog)'?dialog:find(s);
            app.showUiDialog=()=>{open=true;return gate.promise;};
            app.renderGrid=()=>{};
            app.editLayout=mode!=='read-failure-form-category';
            const surface={getConfig:()=>app.config,changed:()=>app.saveLocalNavigation()};
            const action=mode.endsWith('category')?app.addHomeCategory(surface):
                mode.endsWith('edit')?app.editHomeBookmark(0,0,surface):app.addHomeBookmark(0,surface);
            assert.ok(open);
            const next=await db.writeSync({connection:{...connection('two'),generation:2},connEpoch:2},4,1);
            identity.resolve(Response.json({authenticated:false}));
            start();await new Promise(setImmediate);
            const warning=app.syncError;
            assert.equal(app.hasLocalDraft(),true);
            const attached=app.syncConnection?.spaceId;
            assert.equal(dialog.values[0],'未提交输入');
            open=false;
            gate.resolve(mode.endsWith('cancel')?null:dialog);
            await action;await app.localQueue;
            assert.equal(JSON.stringify(app.config).includes('未提交输入'),!mode.endsWith('cancel'));
            app.config.searchEngines[0].name='继续编辑';
            const saved=await app.saveLocalNavigation();
            for(const [fn,ms] of [...timers])if(ms===500&&timers.has(fn))await fn();
            await new Promise(setImmediate);
            console.log('61T04 表单归属',attached,'再次保存',saved,'请求',calls.map(c=>c[0]));
            assert.deepEqual(calls,[]);
            assert.notEqual(attached,'two');
            assert.match(warning,/导出.*空间/);
            assert.equal(saved,false);
            assert.equal(app.config.searchEngines[0].name,'继续编辑');
            assert.deepEqual(await db.readSync(),next);
            assert.deepEqual(await db.read(),ordinary);
            assert.deepEqual(cloud.config,ordinary.config);
            return;
        }
        if(mode==='read-failure-draft'){
            app.config=config('首读失败时编辑');
            const next=await db.writeSync({connection:{...connection('two'),generation:2},connEpoch:2},4,1);
            identity.resolve(Response.json({authenticated:false}));
            start();await new Promise(setImmediate);
            assert.equal(await app.saveLocalNavigation(),false);
            assert.deepEqual(await db.readSync(),next);
            assert.deepEqual(await db.read(),ordinary);
            assert.deepEqual(calls,[]);
            return;
        }
        app.config=config('读取失败后的输入');
        assert.equal(await app.saveLocalNavigation(),false);
        assert.equal(unownedWrites,0);
        assert.deepEqual(app.config,config('读取失败后的输入'));
        assert.ok(app.localError);
        const switched=mode==='read-failure-switch' && await db.writeSync({connection:{...connection('two'),generation:2},connEpoch:2},4,1);
        identity.resolve(Response.json({authenticated:false}));
        start();await new Promise(r=>setImmediate(r));
        if(switched){
            const results=[await app.saveLocalNavigation()];
            app.config=config('读取失败后继续输入');
            results.push(await app.saveLocalNavigation());
            for(const [fn,ms] of [...timers])if(ms===500&&timers.has(fn))await fn();
            console.log('T04 归属',app.syncConnection?.spaceId,'保存',results,'请求',calls.map(c=>c[0]));
            assert.deepEqual(results,[false,false]);
            assert.ok(app.localError);
            assert.deepEqual(app.config,config('读取失败后继续输入'));
            assert.deepEqual(await db.readSync(),switched);
            assert.deepEqual(cloud.config,ordinary.config);
        }
        assert.deepEqual(calls,[]);
        assert.deepEqual(await db.read(),ordinary);
        return;
    }
    if(mode==='entry'){
        let opened=false;
        document.createElement=()=>{opened=true;return {content:{firstChild:{addEventListener(){},querySelector(){}}}};};
        document.body={appendChild(){}};
        await button.onclick();
        assert.equal(opened,false);
    }
    assert.equal(app.identityPending,true);
    const tick=()=>new Promise(r=>setImmediate(r));
    start();await tick();
    assert.deepEqual(calls,[]);
    if(mode.startsWith('clock-')){
        assert.equal(delay,20000);
        if(mode==='clock-timeout')clock.setTimeout(deliverSession,20000);
        await clock.advance(19999);
        assert.equal(app.identityPending,true);
        assert.deepEqual(calls,[]);
        await clock.advance(1);await tick();
        assert.equal(app.identityPending,false);
        assert.equal(app.authenticated,mode==='clock-response');
        assert.equal(app.syncRestoring,false);
        assert.deepEqual(calls.map(c=>c[0]),['GET','POST','GET']);
        assert.equal(calls[1][1].operationId,pending.operationId);
        assert.equal((await db.readSync()).pending,null);
        return;
    }
    if(mode==='switch'){
        const next=await db.writeSync({connection:{...connection('two'),generation:2},connEpoch:2},4,1);
        app.config=config('旧标签输入');
        assert.equal(await app.saveLocalNavigation(),false);
        identity.resolve(Response.json({authenticated:false}));
        await tick();await tick();
        assert.equal(app.localError!=null,true);
        assert.notEqual(app.syncConnection?.spaceId,'two');
        assert.deepEqual(await db.readSync(),next);
        assert.deepEqual(calls,[]);
        return;
    }
    if(mode==='failure')identity.reject(Error('模拟离线'));
    else if(mode==='timeout'){assert.equal(delay,20000);deadline.abort();}
    else identity.resolve(Response.json({authenticated:mode==='admin'}));
    await tick();await tick();
    assert.equal(app.identityPending,false);
    assert.equal(app.authenticated,mode==='admin');
    assert.equal(calls[0]?.[0],'GET');
    if(mode==='edit'){
        assert.deepEqual(calls.map(c=>c[0]),['GET']);
        assert.deepEqual([...timers.values()].filter(ms=>ms===500||ms===2000).sort((a,b)=>a-b),[500,2000]);
        await [...timers].find(([,ms])=>ms===500)[0]();
        assert.deepEqual(calls.map(c=>c[0]),['GET','POST','GET']);
        assert.equal(app.syncStatus,'synced');
        assert.deepEqual(calls[1][1].config,app.config);
        assert.equal([...timers.values()].includes(2000),false);
        return;
    }
    const posts=calls.filter(([method])=>method==='POST');
    if(mode==='quota'||mode==='revoked'){
        assert.equal(posts.length,0);
        if(mode==='revoked')assert.equal((await db.readSync()).connection,null);
        else assert.deepEqual((await db.readSync()).pending,pending);
    }else{
        assert.equal(posts.length,1);
        assert.equal(posts[0][1].operationId,pending.operationId);
        assert.equal(posts[0][1].revision,pending.baseRevision);
        assert.deepEqual(posts[0][1].config,pending.content.config);
        assert.equal((await db.readSync()).pending,null);
    }
    assert.deepEqual(await db.read(),ordinary);
    if(mode==='timeout'){
        identity.resolve(Response.json({authenticated:true}));
        await tick();assert.equal(app.authenticated,false);
    }
});

for(const spaceId of ['one','two'])test('T01late 断开已提交但回执前切换设备 '+spaceId,async()=>{
    const {app,db,task,close,ordinary}=await firstRead('conflict');
    const write=db.writeSync.bind(db),messages=[];
    let newer;
    app.notifySyncPeers=name=>messages.push(name);
    db.writeSync=async(...args)=>{
        const detached=await write(...args);
        newer=await write({connection:{...connection(spaceId),deviceToken:'different',generation:1},
            connEpoch:detached.connEpoch+1},detached.revision,detached.connEpoch);
        app.syncConnEpoch=newer.connEpoch;app.applySyncRecord(newer);
        app.syncStatus='synced';app.syncState='connected';
        return detached;
    };
    await close('syncResetLocal');await task;
    assert.deepEqual(await db.readSync(),newer);
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(app.syncConnection,newer.connection);
    assert.equal(app.syncStatus,'synced');assert.equal(app.syncState,'connected');
    assert.deepEqual(messages,[]);
    assert.equal(app.syncResetAttempt,null);
});

test('T02quota 同连接任务替换后旧超额响应不能标记新正文',async()=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers(),posts=[];
    const {app,db,sync,cloud}=await conflictFixture(async(path,opts)=>{
        if(opts.method!=='POST')return Response.json(cloud);
        posts.push(JSON.parse(opts.body));
        if(posts.length===1){started.resolve();return gate.promise;}
        cloud.config=posts[1].config;return Response.json({success:true,revision:cloud.revision,generation:cloud.generation});
    });
    const pending={...sync.pending,createdAt:Date.now()};
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending},3,1));
    Object.assign(app,{syncTabId:'one',syncConflict:null,syncStatus:'pending',scheduleSyncUpload(){},scheduleSyncRetry(){}});
    const upload=app.uploadOnce();await started.promise;
    app.config=config('精简');
    assert.ok(await app.saveLocalNavigation());
    const replacement={...pending,operationId:'new',payloadKey:app.syncPayloadKey(),content:app.syncPayload()};
    await db.writeSync({pending:replacement,claim:null},app.syncRecordRevision,1);
    await app.refreshSyncRecord();
    gate.resolve(Response.json({code:'space_quota_exceeded',error:'超额'},{status:503}));
    await upload;
    assert.deepEqual(await db.readSync().then(r=>r.pending),structuredClone(replacement));
    assert.equal(app.quotaRefused(app.syncPending),false);
    await app.uploadOnce();
    assert.deepEqual(posts.map(body=>body.operationId),['queued','new']);
    assert.deepEqual(posts[1].config,app.config);
});

for(const phase of ['reset','read'])test('T01 T03 隔离 HTTP 已提交后挂起 '+phase,async t=>{
    const started=Promise.withResolvers(),gate=Promise.withResolvers();
    const f=await isolatedUsers(t,false,async(path,res)=>{
        if(path===(phase==='reset'?'/api/sync/device/reset':'/api/sync/config')){
            started.resolve(res.status);await gate.promise;
        }
    });
    const {app,db,a,b,seed,server,read,writes,resets}=f;
    const ordinary=await db.read();
    await db.writeSync({recovery:point('cloud',5)},4,2);
    const prior=await db.writeSync({recovery:point('local',6),connection:{...app.syncConnection,comparison:seed}},5,2);
    await app.refreshSyncRecord();
    const {close}=await resetDialog(f);
    app.resetInput.value=a.secret;
    const task=app.confirmResetDevices();
    assert.equal(await started.promise,200);
    await close(phase==='reset'?'Esc':'syncResetLocal');
    await task;
    assert.equal(app.syncBusy,false);
    gate.resolve();await new Promise(r=>setImmediate(r));
    for(const d of [a.first,a.second])assert.equal((await read(d)).status,401);
    for(const d of [b.first,b.second])assert.equal((await read(d)).status,200);
    assert.equal(resets.length,1);
    assert.equal(writes.length,0);
    assert.deepEqual(await db.read(),ordinary);
    const after=await db.readSync();
    if(phase==='reset'){
        assert.deepEqual(after,prior);
        assert.equal(app.syncResetAttempt,null);
    }else{
        assert.equal(after.connection,null);
        const {page,requests}=await freshSyncPage(db,server);
        assert.equal(page.syncConnection,null);assert.deepEqual(requests,[]);
        const restored=await db.writeSync({connection:prior.connection,connEpoch:after.connEpoch+1},after.revision,after.connEpoch);
        assert.deepEqual(restored.recovery,prior.recovery);
        assert.deepEqual(restored.otherRecovery,prior.otherRecovery);
    }
});

for(const order of ['post','read','new-first','close','resume'])test('T03race 隔离 HTTP 重置与旧令牌终态 '+order,async t=>{
    const old=Promise.withResolvers(),started=Promise.withResolvers(),waiting=Promise.withResolvers(),release=Promise.withResolvers();
    const statuses=[];
    let token,oldCalls=0;
    const f=await isolatedUsers(t,false,async(path,response,opts)=>{
        if(opts.headers.Authorization==='Bearer '+token)statuses.push(response.status);
        else if(path===(order==='post'||order==='close'?'/api/sync/device/reset':'/api/sync/config')){
            waiting.resolve();await release.promise;
        }
    },async(path,opts)=>{
        if(opts.headers.Authorization==='Bearer '+token){
            oldCalls++;started.resolve();await old.promise;
        }
    });
    const {app,a,b,db,read,writes,resets}=f;
    token=a.first.deviceToken;
    const prior=await db.readSync();
    app.requestResetDevices();
    app.resetInput.value=a.secret;
    const pull=order==='resume'?null:app.syncPullCheck();
    if(pull)await started.promise;
    const reset=app.confirmResetDevices();
    await waiting.promise;
    if(order==='close')await app.closeSyncDialog({localOnly:true});
    if(order==='new-first'){release.resolve();await reset;}
    if(order==='resume'){app.onSyncOnline();app.onSyncVisibilityChange();}
    old.resolve();await pull;
    release.resolve();await reset;
    if(order==='resume')assert.equal(oldCalls,0);
    else assert.deepEqual(statuses,[401]);
    const saved=await db.readSync();
    if(order==='close')assert.deepEqual(saved,prior);
    else{
        assert.equal(saved.connection?.generation,prior.connection.generation+1);
        assert.equal(saved.connEpoch,prior.connEpoch+1);
        assert.equal(app.syncConnection.deviceToken,saved.connection.deviceToken);
        assert.equal((await read(saved.connection)).status,200);
    }
    assert.equal(resets.length,1);
    assert.equal(writes.length,0);
    assert.equal((await read(a.second)).status,401);
    for(const device of [b.first,b.second])assert.equal((await read(device)).status,200);
});

function focusDialog(document){
    const node=(id,parentNode,tagName='BUTTON')=>({
        id,parentNode,tagName,events:{},closest(){return null;},
        addEventListener(name,fn){this.events[name]=fn;},
        focus(){document.activeElement=this;},
        contains(target){for(let n=target;n;n=n.parentNode)if(n===this)return true;return false;},
        dispatch(type,key){
            const event={target:this,key,preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;}};
            const results=[],path=[];
            for(let n=this;n;n=n.parentNode)path.push(n);
            for(const n of path){
                results.push(n.events[type]?.(event));
                if(event.stopped)break;
            }
            if(!event.stopped&&type==='keydown')document.onkeydown?.(event);
            return Promise.all(results);
        }
    });
    const page=document.body=node('page',null,'BODY');
    page.focus();
    const button=node('syncBtn',page);button.dataset={};button.isConnected=true;
    const overlay=node('syncDialog',page),close=node('syncClose',overlay),body=node('syncDialogBody',overlay);
    const other=node('other',page);
    page.appendChild=()=>{};
    overlay.remove=()=>{if(overlay.contains(document.activeElement))page.focus();};
    let controls=[];
    Object.defineProperty(body,'innerHTML',{set(html){
        if(body.contains(document.activeElement))page.focus();
        for(const old of controls)old.parentNode=null;
        controls=[...html.matchAll(/<(button|input)[^>]* id="([^"]+)"[^>]*>/g)].map(m=>
            Object.assign(node(m[2],body,m[1].toUpperCase()),{disabled:/\sdisabled\b/.test(m[0])}));
    }});
    document.createElement=()=>({set innerHTML(value){overlay.markup=value;},content:{firstChild:overlay}});
    document.getElementById=id=>controls.find(el=>el.id===id);
    document.querySelector=s=>s==='#syncBtn'?button:null;
    overlay.querySelector=s=>s==='#syncDialogBody'?body:s==='#syncClose'?close:
        s.startsWith('#syncDialogBody ')?controls[0]:document.getElementById(s.slice(1));
    return {button,overlay,other,key:k=>document.activeElement.dispatch('keydown',k)};
}
for(const stage of ['post','read','other'])test('T01focus 页脚到撤销确认，节点移除后从焦点冒泡 '+stage,async()=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers(),messages=[];
    const {app,db,sync,ordinary,document}=await conflictFixture(async(path,opts)=>{
        if(stage!=='post'&&path.endsWith('/reset'))return Response.json({success:true,spaceId:'one',generation:2,deviceToken:'fresh',revision:9});
        started.resolve(opts.signal);return gate.promise;
    });
    const before=await db.writeSync({connection:{...sync.connection,comparison:null},claim:{id:'tab',at:1}},3,1);
    app.applySyncRecord(before);
    app.syncConflict=null;app.syncStatus='pending';
    app.showToast=m=>messages.push(m);
    delete app.renderSyncDialog;
    const {button,overlay,other,key}=focusDialog(document);
    app.bindSyncDialog();button.focus();await button.onclick();
    const reset=document.getElementById('syncResetDevices');
    reset.focus();await reset.dispatch('click');
    const input=document.getElementById('syncResetPassphrase');
    input.focus();input.value='synthetic-passphrase';
    const task=key('Enter');
    if(stage==='other')other.focus();
    const signal=await started.promise;
    assert.equal(input.parentNode,null);
    if(stage==='other'){
        assert.equal(document.activeElement,other);
        await key('Escape');assert.equal(signal.aborted,false);
        overlay.querySelector('#syncClose').focus();
    }
    await key('Escape');
    const aborted=signal.aborted;
    if(!aborted)await app.closeSyncDialog({localOnly:true});
    await task;
    assert.ok(aborted,'当前焦点的 Esc 应中止等待');
    assert.equal(app.syncDialogEl,null);
    assert.deepEqual(await db.read(),ordinary);
    const after=await db.readSync();
    if(stage==='post'){
        assert.deepEqual(after,before);
        assert.match(messages.join(''),/撤销结果未确认/);
    }else{
        for(const k of ['connection','claim','pending'])assert.equal(after[k],null);
        const restored=await db.writeSync({connection:connection('one'),connEpoch:after.connEpoch+1},after.revision,after.connEpoch);
        for(const k of ['recovery','otherRecovery'])assert.deepEqual(restored[k],before[k]);
    }
});

for(const order of ['response','timeout'])test('T01clock 20 秒同刻按先到事件裁决 '+order,async()=>{
    const clock=syncClock();
    let deliver;
    if(order==='response')clock.setTimeout(()=>deliver(),20000);
    const {app,signal,gate,task,cloud}=await firstRead('connected',clock);
    deliver=async()=>{
        gate.resolve(Response.json({...cloud,generation:2}));
        await new Promise(r=>setImmediate(r));
    };
    if(order==='timeout')clock.setTimeout(deliver,20000);
    await clock.advance(19999);
    assert.equal(signal.aborted,false);
    assert.equal(app.syncBusy,true);
    await clock.advance(1);
    await task;
    assert.equal(signal.aborted,order==='timeout');
    if(order==='timeout')assert.match(app.syncError,/超时/);
    else assert.equal(app.syncConnection.deviceToken,'fresh');
});

for(const method of ['GET','POST'])test('53T03 隔离 HTTP 新授权独立占用 '+method,async t=>{
    const old=Promise.withResolvers(),fresh=Promise.withResolvers(),start=Promise.withResolvers(),second=Promise.withResolvers();
    let token,armed=false,count=0;
    const {server,app,a,b,db,read,seed,resets,writes}=await isolatedUsers(t,false,null,async(path,opts)=>{
        if(path!=='/api/sync/config'||(opts.method||'GET')!==method)return;
        if(opts.headers.Authorization==='Bearer '+token){start.resolve();await old.promise;}
        else if(armed){count++;second.resolve();await fresh.promise;}
    });
    token=a.first.deviceToken;
    const run=()=>method==='GET'?app.syncPullCheck():app.uploadOnce();
    const prior=run();
    try{
        await Promise.race([start.promise,prior]);
        assert.ok(method==='GET'?app.syncChecking:app.syncUploadInFlight);
        app.requestResetDevices();app.resetInput.value=a.secret;
        await app.confirmResetDevices();
        assert.equal(app.syncConnection.generation,seed.generation+1);
        if(app.syncConflict)await app.resolveSyncConflict('cloud');
        assert.equal(app.syncConflict,null);
        if(method==='POST'){
            const {deviceToken,generation,revision}=app.syncConnection;
            const update=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+deviceToken},
                body:{generation,revision,operationId:crypto.randomUUID(),...app.syncPayload()}});
            assert.equal(update.status,200);
            await app.syncPullCheck();
            assert.equal(app.syncConnection.revision,revision+1,'旧上传不能阻塞新授权确认远端推进');
        }
        const upload=async()=>{
            app.config=config('新设备输入');
            assert.equal(await app.saveLocalNavigation(),true);
            await app.uploadOnce();
        };
        armed=true;
        const job=method==='GET'?run():upload();
        await Promise.race([job,second.promise]);
        assert.equal(count,1,'旧请求继续挂起时新授权必须发出请求');
        const claim=(await db.readSync()).claim;
        if(method==='POST')assert.equal(claim.id,app.syncTabId);
        old.resolve();await prior;
        assert.ok(method==='GET'?app.syncChecking:app.syncUploadInFlight);
        assert.deepEqual((await db.readSync()).claim,claim);
        await run();
        assert.equal(count,1);
        fresh.resolve();await job;
        if(method==='GET')await upload();
        else await app.syncPullCheck();
        assert.equal(writes.filter(w=>w.status===200).length,1);
        assert.equal(resets.length,1);
        assert.deepEqual((await (await read(app.syncConnection)).json()).config,config('新设备输入'));
        assert.deepEqual((await (await read(b.first)).json()).config,seed.config);
    }finally{old.resolve();fresh.resolve();await prior;}
});

for(const phase of ['headers','body'])for(const method of ['GET','POST'])test('53T03 旧普通请求忽略中止也在20秒释放 '+method+' '+phase,async()=>{
    const clock=syncClock(),start=Promise.withResolvers(),gate=Promise.withResolvers();
    const {app,db,sync}=await conflictFixture(async(path,opts)=>{
        if(phase==='body'){
            const response=Response.json({revision:9});
            response.json=async()=>{
                start.resolve(opts.signal);
                return (await gate.promise).json();
            };
            return response;
        }
        start.resolve(opts.signal);
        return gate.promise;
    },Date,clock);
    const record=await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1);
    app.applySyncRecord(record);
    Object.assign(app,{syncTabId:'device',syncConflict:null,syncStatus:'pending'});
    const busy=()=>method==='GET'?app.syncChecking:app.syncUploadInFlight;
    const job=method==='GET'?app.syncPullCheck():app.uploadOnce();
    const signal=await start.promise;
    await clock.advance(19999);
    assert.ok(busy());
    await clock.advance(1);
    await new Promise(setImmediate);
    assert.equal(busy(),false);
    assert.equal(signal.aborted,true);
    await job;
    assert.equal((await db.readSync()).claim,null);
    const stored=await db.readSync();
    if(method==='POST')assert.ok(stored.pending?.operationId);
    gate.resolve(Response.json({code:'device_revoked'},{status:401}));
    await new Promise(setImmediate);
    assert.deepEqual(await db.readSync(),stored);
});

for(const dirty of [true,false])test('53T01 首页编辑中 Esc 只退出重置并返还焦点 '+dirty,async()=>{
    const started=Promise.withResolvers();
    const {app,db,sync,document}=await conflictFixture(async(path,opts)=>{
        started.resolve(opts.signal);
        return new Promise(()=>{});
    },Date,{setInterval(){}});
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null}},3,1));
    app.syncConflict=null;app.syncStatus='pending';
    delete app.renderSyncDialog;
    delete app.localSettingsChanged;
    const {button,key}=focusDialog(document);
    const page=document.body,fields={};
    document.addEventListener=(type,fn)=>page.addEventListener(type,fn);
    document.querySelector=s=>s==='#syncBtn'?button:s==='.ui-dialog-overlay'?app.syncDialogEl:
        fields[s]??={hidden:true,value:'',addEventListener(){},focus(){}};
    for(const name of ['bindLocalNavigation','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries','refreshLocalNavigation'])app[name]=()=>{};
    const draft=dirty?{...app.config,theme:'dark'}:null;
    let confirms=0;
    Object.assign(app,{editLayout:true,localSettingsDraft:draft,confirmAction:async()=>{confirms++;return false;},exitEditLayout(){this.editLayout=false;}});
    app.bind();
    button.focus();await button.onclick();
    await document.getElementById('syncResetDevices').dispatch('click');
    const input=document.getElementById('syncResetPassphrase');
    input.focus();input.value='synthetic-passphrase';
    const post=key('Enter'),signal=await started.promise;
    await key('Escape');await post;
    assert.equal(signal.aborted,true);
    assert.equal(app.syncDialogEl,null);
    assert.equal(confirms,0);
    assert.equal(app.editLayout,true);
    assert.equal(app.localSettingsDraft,draft);
    assert.equal(document.activeElement.id,'syncBtn');
});

test('53T02 持续编辑每400毫秒保存，两秒上限只上传最新稿',async()=>{
    const clock=syncClock(),posts=[];
    const {app,db,cloud,sync}=await conflictFixture(async(path,opts)=>{
        assert.equal(path,'/api/sync/config');
        if(opts.method==='POST'){
            const body=JSON.parse(opts.body);
            posts.push(body);
            Object.assign(cloud,{config:body.config,revision:body.revision+1});
            return Response.json({success:true,revision:cloud.revision,generation:cloud.generation});
        }
        return Response.json(cloud);
    },Date,clock);
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1));
    Object.assign(app,{syncStatus:'synced',syncConflict:null,syncTabId:'continuous'});
    for(let i=0;i<5;i++){
        if(i)await clock.advance(400);
        app.config=config('稿'+i);
        assert.ok(await app.saveLocalNavigation());
    }
    await clock.advance(399);
    assert.equal(posts.length,0);
    await clock.advance(1);
    assert.equal(posts.length,1);
    assert.deepEqual(posts[0].config,config('稿4'));
    assert.equal(posts[0].revision,8);
    await clock.advance(2000);
    assert.equal(posts.length,1);
    assert.equal(app.syncStatus,'synced');
    assert.equal((await db.readSync()).pending,null);
});

for(const order of ['response','timeout'])test('53T03clock 重置 POST 截止同刻 '+order,async()=>{
    const clock=syncClock(),gate=Promise.withResolvers(),started=Promise.withResolvers(),calls=[];
    const deliver=async()=>{
        gate.resolve(Response.json({success:true,spaceId:'one',deviceToken:'fresh',generation:2,revision:9}));
        await new Promise(setImmediate);
    };
    if(order==='response')clock.setTimeout(deliver,20000);
    const {app,db,sync,cloud}=await conflictFixture(async(path,opts)=>{
        calls.push(path);
        if(path.endsWith('/reset')){started.resolve(opts.signal);return gate.promise;}
        return Response.json({...cloud,generation:2});
    },Date,clock);
    app.startSyncPolling=()=>{};
    app.resetInput.value='synthetic-passphrase';
    const task=app.confirmResetDevices();
    const signal=await started.promise;
    if(order==='timeout')clock.setTimeout(deliver,20000);
    await clock.advance(19999);
    assert.equal(signal.aborted,false);
    assert.equal(app.syncBusy,true);
    await clock.advance(1);
    await task;
    assert.equal(signal.aborted,order==='timeout');
    if(order==='response'){
        assert.equal(app.syncConnection.deviceToken,'fresh');
        assert.deepEqual(calls,['/api/sync/device/reset','/api/sync/config']);
    }else{
        assert.match(app.syncError,/结果未确认/);
        await app.confirmResetDevices();
        assert.deepEqual(calls,['/api/sync/device/reset']);
        assert.deepEqual(await db.readSync(),sync);
    }
});

for(const mode of ['恢复','持续失败','排队','其他页写入','换空间','退役'])test('PAB03 首写失败同页保稿及重试 '+mode,async()=>{
    const db=fixture(),sent=[];
    let app,backup;
    db.full=true;
    await visit(db,config('默认'),{syncConnEpoch:0,setLocalStatus(){},showToast(){},
        downloadNavigation:text=>{backup=JSON.parse(text);},localChannel:{postMessage:n=>sent.push(n)}},
        {clearInterval},instance=>{app=instance;});
    assert.ok(app.localError);
    assert.equal(app.localRevision,0);
    app.config=config('未保存');
    app.exportLocalNavigation();
    assert.deepEqual(backup.config,app.config);
    db.full=mode==='持续失败';
    if(mode==='其他页写入')await db.write(config('其他页'),0);
    if(mode==='换空间')await db.writeSync({connection:connection('two'),connEpoch:1},0);
    if(mode==='退役')db.retirePage();
    const initial=await db.read(),sync=await db.readSync();
    const first=app.saveLocalNavigation();
    if(mode==='排队'){
        app.config=config('最后一次');
        const next=app.saveLocalNavigation();
        assert.deepEqual(await Promise.all([first,next]),[true,true]);
        assert.deepEqual(sent,[1,2]);
        assert.deepEqual((await db.read()).previous,config('未保存'));
    }else if(mode==='恢复'){
        assert.equal(await first,true);
        assert.deepEqual(sent,[1]);
        assert.equal((await db.read()).siteDefault,undefined);
    }else{
        assert.equal(await first,false);
        assert.deepEqual(await db.read(),initial);
        assert.deepEqual(await db.readSync(),sync);
        assert.deepEqual(sent,[]);
        assert.ok(app.localError);
        app.exportLocalNavigation();
        assert.deepEqual(backup.config,config('未保存'));
        return;
    }
    assert.equal(app.localError,null);
    assert.deepEqual((await db.read()).config,app.config);
});

test('PAB03 首写和二读同时失败仍可导出并通过版本校验重试',async()=>{
    const db=fixture(),read=db.read.bind(db);
    let app,n=0,backup;
    db.read=async()=>{if(++n===2)throw Error('二读中止');return read();};
    db.full=true;
    await visit(db,config('首次草稿'),{syncConnEpoch:0,setLocalStatus(){},showToast(){},
        downloadNavigation:text=>{backup=JSON.parse(text);}}, {},instance=>{app=instance;});
    app.exportLocalNavigation();
    assert.deepEqual(backup.config,config('首次草稿'));
    db.full=false;
    assert.equal(await app.saveLocalNavigation(),true);
    assert.deepEqual((await db.read()).config,backup.config);
});

test('PAB17 隔离 HTTP 个人暂停、重载、恢复并补传最新本机编辑',async t=>{
    const {app,db,a,b,server,document,read,writes}=await isolatedUsers(t);
    const before=await db.readSync();
    const {button}=focusDialog(document);
    delete app.renderSyncDialog;
    app.bindSyncDialog();
    button.focus();await button.onclick();
    const pause=document.getElementById('syncPause');
    assert.ok(pause,'已连接页提供本机暂停');
    await pause.dispatch('click');
    const saved=await db.readSync();
    assert.deepEqual(structuredClone(saved),structuredClone({...before,revision:before.revision+1,connection:{...before.connection,personalPaused:true}}));
    assert.equal(app.syncStatus,'paused');
    assert.equal(app.syncHalted??null,null);
    assert.ok(document.getElementById('syncResume'));
    assert.ok(document.getElementById('syncStop'));
    assert.equal(document.getElementById('syncNow'),undefined);
    app.config=config('暂停时编辑');
    assert.ok(await app.saveLocalNavigation());
    await app.uploadOnce();await app.syncPullCheck();
    assert.deepEqual(writes,[]);
    for(const device of [a.first,a.second,b.first,b.second])assert.equal((await read(device)).status,200);
    const {page,requests}=await freshSyncPage(db,server);
    assert.equal(page.syncStatus,'paused');
    page.onSyncOnline();page.onSyncVisibilityChange();
    await page.uploadOnce();await page.runManualSync();
    assert.deepEqual(requests,[]);
    await page.setPersonalPause(false);
    assert.equal(requests[0][1],'GET');
    await page.uploadOnce();
    assert.equal(requests.filter(r=>r[1]==='POST').length,1);
    assert.deepEqual((await (await read(a.second)).json()).config,config('暂停时编辑'));
    assert.deepEqual((await (await read(b.first)).json()).config,config('同名'));
    assert.equal((await db.readSync()).connection.deviceToken,a.first.deviceToken);
    const next=await freshSyncPage(db,server);
    assert.equal(next.page.syncStatus,'synced');
});

test('PAB17 暂停保留原任务与恢复副本，事务失败和并发改连接均拒绝覆盖',async()=>{
    const {app,db,sync}=await conflictFixture();
    const before=await db.writeSync({connection:{...sync.connection,comparison:null}},3,1);
    app.applySyncRecord(before);app.syncConflict=null;app.syncStatus='pending';
    assert.equal(typeof app.setPersonalPause,'function');
    db.failKey='sync';
    await app.setPersonalPause(true);
    assert.deepEqual(await db.readSync(),before);
    assert.notEqual(app.syncStatus,'paused');
    assert.ok(app.syncError);
    db.failKey=null;
    await app.setPersonalPause(true);
    const paused=await db.readSync();
    assert.deepEqual(paused.pending,before.pending);
    assert.deepEqual(paused.recovery,before.recovery);
    assert.deepEqual(paused.otherRecovery,before.otherRecovery);
    assert.equal(paused.connection.personalPaused,true);
    const other=await db.writeSync({connection:connection('two'),connEpoch:2},paused.revision,1);
    await app.setPersonalPause(false);
    assert.deepEqual(await db.readSync(),other);
    assert.equal(app.syncConnection.personalPaused,true);
});

test('PAB17 同设备其他标签按磁盘暂停和恢复，旧轮询回执不能解除暂停',async()=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers(),requests=[];
    const {app,db,sync,cloud}=await conflictFixture(async()=>{
        requests.push('GET');
        if(requests.length===1){started.resolve();return gate.promise;}
        return Response.json(cloud);
    });
    const base=await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1);
    app.applySyncRecord(base);
    app.syncConflict=null;app.syncStatus='synced';
    app.startSyncPolling=()=>{};
    app.scheduleSyncUpload=()=>{};
    let channel;
    const w={NavigationSchema:window.NavigationSchema,BroadcastChannel:true};
    const document={readyState:'loading',addEventListener(){}};
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App=App; let app;'),
        {document,window:w,crypto,BroadcastChannel:class{constructor(){channel=this;}postMessage(){}}});
    w.App.prototype.bindSyncChannel.call(app);
    const pull=app.syncPullCheck();await started.promise;
    const paused=await db.writeSync({connection:{...base.connection,personalPaused:true}},4,1);
    channel.onmessage({data:{type:'personal-pause'}});
    await new Promise(setImmediate);
    gate.resolve(Response.json({code:'device_revoked'},{status:401}));await pull;
    assert.equal(app.syncStatus,'paused');
    assert.deepEqual(await db.readSync(),paused);
    await app.syncPullCheck();
    assert.equal(requests.length,1);
    await db.writeSync({connection:base.connection},5,1);
    channel.onmessage({data:{type:'personal-pause'}});
    await new Promise(setImmediate);
    assert.equal(requests.length,2);
    assert.notEqual(app.syncStatus,'paused');
});

for(const mode of ['离线','拒绝','丢回执','成功','断开失败'])test('PAB17 隔离 HTTP 停止本机同步 '+mode,async t=>{
    let attempted=0,local;
    const network={onLine:true};
    const f=await isolatedUsers(t,false,async path=>{
        if(mode==='丢回执'&&path.endsWith('/revoke'))throw Error('模拟断网');
    },async path=>{
        if(path.endsWith('/revoke')){
            attempted++;
            local=await f.db.readSync();
            if(mode==='拒绝')throw Error('连接失败');
        }
    },network);
    const {app,a,b,db,server,read}=f,notes=[];
    const original=await db.read();
    await app.setPersonalPause(true);
    app.showToast=(message,kind)=>notes.push({message,kind});
    if(mode==='断开失败')db.failKey='sync';
    if(mode==='离线')network.onLine=false;
    await app.confirmStopSync();
    assert.deepEqual(await db.read(),original);
    assert.equal(attempted,['离线','断开失败'].includes(mode)?0:1);
    if(attempted)assert.equal(local?.connection,null);
    if(mode==='断开失败'){
        assert.ok((await db.readSync()).connection);
        assert.match(app.syncError,/断开未保存/);
        assert.equal(notes.length,0);
    }else{
        const saved=await db.readSync();
        for(const key of ['connection','claim','pending'])assert.equal(saved[key],null);
        const feedback=notes.at(-1);
        assert.match(feedback.message,/本机/);
        assert.match(feedback.message,mode==='成功'?/服务端.*已撤销/:mode==='离线'?/离线.*撤销.*未确认/:/撤销.*未确认/);
        if(mode!=='成功')assert.notEqual(feedback.kind,'success');
        const {page,requests}=await freshSyncPage(db,server);
        assert.equal(page.syncConnection,null);
        assert.deepEqual(requests,[]);
    }
    assert.equal((await read(a.first)).status,['成功','丢回执'].includes(mode)?401:200);
    for(const device of [a.second,b.first,b.second])assert.equal((await read(device)).status,200);
});

for(const reason of ['paused','disabled'])test('PAB17 重新打开和取消停止仍展示治理状态 '+reason,async()=>{
    const {app,db,sync,document}=await conflictFixture();
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1));
    app.syncConflict=null;app.syncStatus='failed';app.syncHalted=reason;
    delete app.renderSyncDialog;
    const {button}=focusDialog(document);
    app.bindSyncDialog();await button.onclick();
    const check=()=>{
        assert.ok(document.getElementById('syncRetry'));
        assert.equal(document.getElementById('syncResume'),undefined);
        assert.equal(document.getElementById('syncPause'),undefined);
        assert.equal(app.syncState,'halted');
    };
    check();
    await document.getElementById('syncStop').dispatch('click');
    await document.getElementById('syncStopBack').dispatch('click');
    check();
});
test('PAB17 暂停中放行旧上传只保留原任务，取消本页认领',async()=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    const {app,db,sync,cloud}=await conflictFixture(async()=>{
        started.resolve();await gate.promise;return Response.json(cloud);
    });
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1));
    app.syncTabId='current';app.syncConflict=null;app.syncStatus='pending';
    const task=app.uploadOnce();await started.promise;
    const prior=await db.readSync();
    assert.equal(prior.claim.id,'current');
    await app.setPersonalPause(true);
    gate.resolve();await task;
    const saved=await db.readSync();
    assert.deepEqual(saved.pending,prior.pending);
    assert.equal(saved.claim,null);
    assert.equal(app.syncStatus,'paused');
});

test('范围说明 同步入口交代证明派生位置和服务端可读范围',async()=>{
    const {app,document}=await conflictFixture();
    const {button,overlay}=focusDialog(document);
    app.bindSyncDialog();await button.onclick();
    assert.match(overlay.markup,/口令.*本机.*派生证明/);
    assert.match(overlay.markup,/服务端可读取.*导航正文/);
});

async function backupPage() {
    const f = await conflictFixture(async () => Response.json(config('默认')));
    const {app, db, ordinary, sync, document, win} = f;
    const nodes = {}, events = {}, messages = [], files = [];
    document.querySelector = key => key.startsWith('#') ? nodes[key] ??= {addEventListener(){}} : null;
    win.addEventListener = (name, fn) => { events[name] = fn; };
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1));
    delete app.localSettingsChanged;
    Object.assign(app, {
        editLayout:true, localSettingsDraft:config('草稿'), localCheckpoint:ordinary.checkpoint,
        localPrevious:ordinary.previous, syncConflict:null, syncStatus:'synced',
        confirmAction:async()=>true, exitEditLayout(){ this.editLayout=false; },
        renderLocalSettings(){ this.localSettingsDraft=structuredClone(this.config); },
        showToast:msg=>messages.push(msg),downloadNavigation:text=>files.push(JSON.parse(text))
    });
    app.bindLocalNavigation();
    return {...f,nodes,messages,files,blocked(){
        let blocked=false;
        events.beforeunload({preventDefault(){blocked=true;}});
        return blocked;
    }};
}

for (const mode of ['读取拒绝','事务中止','保存中','版本相同','读取时编辑','成功']) {
    test('BK01 采用其他页版本 '+mode,async()=>{
        const {app,db,nodes,files,blocked}=await backupPage();
        if(mode!=='版本相同')await db.write(config('另一页'),3);
        if(mode==='读取拒绝')db.read=async()=>{throw Error('模拟失败');};
        if(mode==='事务中止')db.abortRead=true;
        if(mode==='保存中')app.localPending=1;
        if(mode==='读取时编辑')db.beforeComplete=()=>{app.localSettingsDraft=config('新草稿');};
        await nodes['#localAdoptBtn'].onclick();
        app.localPending=0;
        if(mode==='成功'){
            assert.equal(app.localSettingsDraft,null);
            assert.equal(app.editLayout,false);
            assert.deepEqual(app.config,config('另一页'));
            assert.equal(blocked(),false);
            return;
        }
        nodes['#localExportBtn'].onclick();
        assert.deepEqual(files[0].config,config(mode==='读取时编辑'?'新草稿':'草稿'));
        assert.equal(app.editLayout,true);
        assert.equal(blocked(),true);
        assert.equal(app.localRevision,3);
    });
}

for (const action of ['恢复默认','JSON','恢复点','撤销']) {
    for (const phase of ['云端读取','提交回调','正常']) {
        test('BK02 '+action+' '+phase,async()=>{
            const {app,db,nodes,cloud,files,blocked,ordinary,messages}=await backupPage();
            const edit=()=>{app.localSettingsDraft.searchEngines[0].name='确认后输入';};
            if(phase==='云端读取')app.fetchSyncCloud=async()=>{edit();return cloud;};
            if(phase==='提交回调')db.beforeComplete=()=>{db.beforeComplete=null;edit();};
            const target={恢复默认:config('默认'),JSON:config('新导入'),恢复点:ordinary.checkpoint.config,撤销:ordinary.previous}[action];
            if(action==='JSON')await app.importLocalNavigation(new Blob([JSON.stringify({schemaVersion:1,config:target})]));
            else await nodes[{恢复默认:'#localResetBtn',恢复点:'#localCheckpointRestore',撤销:'#localUndoBtn'}[action]].onclick();
            const saved=await db.read();
            assert.deepEqual(saved.config,phase==='云端读取'?ordinary.config:target, messages.join(' '));
            if(phase==='正常'){
                assert.equal(app.localSettingsChanged(),false);
                return;
            }
            if(phase==='云端读取'){
                assert.deepEqual(saved,ordinary);
                assert.match(messages.join(' '),/重新预览/);
            }else{
                assert.deepEqual((await db.readSync()).connection.comparison.config,cloud.config);
                assert.equal(app.localRevision,4);
            }
            nodes['#localExportBtn'].onclick();
            assert.equal(files[0].config.searchEngines[0].name,'确认后输入');
            assert.equal(blocked(),true);
        });
    }
}

function largeBackup(bytes) {
    const value=config('边界引擎');
    const bookmarks=[];
    value.categories=[{id:'cat',name:'示例',bookmarks}];
    for(let i=0;i<260;i++)bookmarks.push({id:String(i),title:'链接',url:'https://example.test/'+i+'/'});
    let remaining=bytes-Buffer.byteLength(JSON.stringify(value));
    for(const item of bookmarks){
        const padding=Math.min(4096-item.url.length,remaining);
        item.url+='x'.repeat(padding);
        remaining-=padding;
    }
    assert.equal(remaining,0);
    return window.NavigationSchema.validate(value);
}

for(const kind of ['普通','恢复点','local','cloud'])for(const extra of [0,1]){
    test('BK03 实际导出 Blob 和正式导入 '+kind+' 上限加 '+extra,async()=>{
        const limit=1024*1024;
        let blob,filename;
        const {app,document}=await conflictFixture(undefined,Date,{
            Blob,URL:{createObjectURL(value){blob=value;return 'blob:synthetic';}},setTimeout(){}
        });
        document.createElement=()=>({click(){filename=this.download;}});
        const messages=[];
        app.showToast=text=>messages.push(text);
        const envelope={schemaVersion:1,config:null};
        if(kind!=='普通')Object.assign(envelope,{direction:kind==='恢复点'?'local':kind,savedAt:1234});
        if(['local','cloud'].includes(kind))envelope.modules={};
        const overhead=Buffer.byteLength(JSON.stringify(envelope))-4;
        envelope.config=largeBackup(limit+extra-overhead);
        if(kind==='普通'){app.config=envelope.config;app.exportLocalNavigation();}
        else if(kind==='恢复点')app.exportLocalNavigation(envelope);
        else app.exportSyncRecovery(envelope);
        assert.equal(blob.size,limit+extra);
        assert.deepEqual(JSON.parse(await blob.text()),envelope);
        const warnings=messages.slice();
        let preview;
        app.showUiDialog=async opts=>{preview=opts.preview;return false;};
        await app.importLocalNavigation(Object.assign(blob,{name:filename}));
        if(extra){
            assert.equal(preview,undefined);
            assert.match(messages.at(-1),/导入失败.*1 MiB/);
            assert.match(warnings.join(' '),/1 MiB.*存档.*精简/);
            assert.match(filename,/\.archive\.json$/);
        }else{
            assert.deepEqual(warnings,[]);
            assert.deepEqual(structuredClone(preview),envelope.config);
            assert.doesNotMatch(filename,/archive/);
        }
    });
}

async function disconnectedPage(f) {
    const {app,db}=f;
    const record=await db.writeSync({connection:null,connEpoch:app.syncConnEpoch+1,pending:null,claim:null},
        app.syncRecordRevision,app.syncConnEpoch);
    app.applySyncRecord(record);
    Object.assign(app,{syncConnEpoch:record.connEpoch,syncConflict:null,syncBusy:false,syncStatus:'local',
        syncState:'disconnected',syncProof:'old',syncInviteRequired:false,startSyncPolling(){},scheduleSyncUpload(){}});
    return f;
}

for(const mode of ['同文新版','正文变化','已有连接','保留草稿','读取失败','请求中同文更新','核对中关闭']){
    test('比较并连接核对本机 '+mode,async()=>{
        const calls=[];
        const f=await disconnectedPage(await conflictFixture(async path=>{
            calls.push(path);
            if(path.endsWith('/connect')){
                if(mode==='请求中同文更新')await f.db.write(config('本机'),3);
                return Response.json({...connection('new'),generation:1,revision:9});
            }
            return Response.json(f.cloud);
        }));
        const {app,db,cloud}=f;
        cloud.config=structuredClone(app.config);
        if(mode==='已有连接'){
            const r=await db.writeSync({connection:{...connection('other'),generation:1}},app.syncRecordRevision,app.syncConnEpoch);
            app.syncRecordRevision=r.revision;
        }else if(mode!=='请求中同文更新')await db.write(config(mode==='正文变化'?'另一页':'本机'),3);
        if(mode==='保留草稿')app.editLayout=true;
        const before=await db.read(),sync=await db.readSync();
        if(mode==='读取失败')db.abortRead=true;
        if(mode==='核对中关闭')db.beforeComplete=()=>{db.beforeComplete=null;app.closeSyncDialog();};
        await app.connectSyncSpace('compare');
        db.abortRead=false;
        if(mode==='同文新版'||mode==='请求中同文更新'){
            assert.equal(app.syncStatus,'synced',app.syncError);
            assert.equal(app.localRevision,4);
            assert.equal((await db.read()).revision,4);
            assert.deepEqual(calls,['/api/sync/space/connect','/api/sync/config']);
        }else{
            assert.deepEqual(calls,[]);
            assert.deepEqual(await db.readSync(),sync);
            assert.deepEqual(await db.read(),before);
            assert.equal(app.localRevision,3);
            if(mode==='保留草稿')assert.equal(app.editLayout,true);
            if(mode!=='核对中关闭')assert.ok(app.syncError&&!app.syncBusy);
        }
    });
}

for(const phase of ['读取云端时','最终写入前'])test('比较并连接核对本机 '+phase+'另一页修改正文',async()=>{
    const calls=[];
    const f=await disconnectedPage(await conflictFixture(async path=>{
        calls.push(path);
        if(path.endsWith('/connect'))return Response.json({...connection('new'),generation:1,revision:9});
        if(phase==='读取云端时')await f.db.write(config('另一页'),3);
        return Response.json(f.cloud);
    }));
    const {db,app}=f;
    const prior=await db.readSync();
    const write=db.writeSync.bind(db);
    if(phase==='最终写入前')db.writeSync=async(...args)=>{
        await db.write(config('另一页'),3);
        return write(...args);
    };
    await app.connectSyncSpace('compare');
    assert.match(app.syncError,/本机导航/);
    assert.ok(!app.syncConnection&&!app.syncBusy);
    assert.deepEqual(calls,['/api/sync/space/connect','/api/sync/config']);
    assert.deepEqual(await db.readSync(),prior);
    assert.deepEqual((await db.read()).config,config('另一页'));
});

test('比较并连接核对本机 隔离 HTTP 同文新版仍能比较云端差异',async t=>{
    let joins=0;
    const {app,db,a,writes}=await disconnectedPage(await isolatedUsers(t,false,path=>{
        if(path.endsWith('/connect'))joins++;
    }));
    app.syncProof=a.proof;
    await db.write(structuredClone(app.config),app.localRevision);
    const prior=await db.read();
    await app.connectSyncSpace('compare');
    assert.equal(app.syncStatus,'conflict',app.syncError);
    assert.equal(app.localRevision,prior.revision);
    assert.deepEqual(await db.read(),prior);
    assert.equal(joins,1);
    assert.deepEqual(writes,[]);
});

for(const phase of ['派生','check','create','connect','config','旧错误','事务提交']){
    test('SY01 普通连接关闭重开后按操作归属接入 '+phase,async t=>{
        const held=Promise.withResolvers(),started=Promise.withResolvers(),calls=[];
        const wait=()=>{started.resolve();return held.promise;};
        const f=await disconnectedPage(await conflictFixture(async(path,opts)=>{
            const step=path.split('/').pop();
            calls.push(step);
            if(phase===step||phase==='旧错误'&&step==='connect')await wait();
            if(phase==='旧错误'&&step==='connect')throw Error('旧错误');
            if(step==='check')return Response.json({exists:true});
            if(step==='config')return Response.json(f.cloud);
            return Response.json({...connection('old'),generation:1});
        }));
        const {app,document,db}=f;
        const {button}=focusDialog(document);
        app.bindSyncDialog();await button.onclick();
        document.querySelector=key=>key.startsWith('#syncPassphrase')?{value:'synthetic-passphrase'}:null;
        app.deriveSyncProof=async()=>{if(phase==='派生')await wait();return 'old';};
        let closing;
        if(phase==='事务提交')db.beforeComplete=mode=>{
            if(mode!=='readwrite')return;
            db.beforeComplete=null;closing=app.closeSyncDialog();started.resolve();
        };
        const job=['派生','check'].includes(phase)?app.submitSyncPassphrase():
            phase==='create'?app.createSyncSpace():app.connectSyncSpace('compare');
        await started.promise;
        await (closing||app.closeSyncDialog());
        const busyAtClose=app.syncBusy;
        await button.onclick();
        const next=Promise.withResolvers();
        app.deriveSyncProof=()=>next.promise;
        const checking=app.submitSyncPassphrase();
        held.resolve();await job;
        t.diagnostic(JSON.stringify({phase,busyAtClose,state:app.syncState,connected:!!app.syncConnection,calls}));
        assert.equal(busyAtClose,false,'关闭应立即释放本次忙态');
        assert.equal(app.syncBusy,true);
        assert.equal(app.syncState,'checking');
        assert.equal(app.syncConnection,null);
        assert.equal((await db.readSync()).connection,null);
        assert.deepEqual(calls,phase==='派生'?[]:['config','事务提交'].includes(phase)?['connect','config']:[phase==='旧错误'?'connect':phase]);
        next.resolve('fresh');await checking;
        assert.equal(app.syncProof,'fresh');
        assert.equal(app.syncState,'exists');
    });
}

for(const mode of ['正常','创建时编辑','丢回执','关闭']){
    test('SY02 隔离 HTTP 创建初版只提交一次 '+mode,async t=>{
        let created,posts=0;
        const f=await disconnectedPage(await isolatedUsers(t,false,async(path,res)=>{
            if(!path.endsWith('/space/create'))return;
            posts++;
            created=await res.clone().json();
            if(mode==='创建时编辑')f.app.config=config('新输入');
            if(mode==='丢回执')throw Error('模拟丢回执');
            if(mode==='关闭')await f.app.closeSyncDialog();
        }));
        const {app,db,server,cookie,document,read,writes}=f;
        const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
        document.querySelector=id=>id==='#syncInvite'?{value:invite.code}:null;
        app.syncProof=await app.deriveSyncProof(crypto.randomUUID()+'X9!');
        app.syncInviteRequired=true;
        const initial=structuredClone(app.config);
        await app.createSyncSpace();
        assert.equal(posts,1);
        const cloud=await (await read(created)).json();
        t.diagnostic(JSON.stringify({posts,configPosts:writes.length,revision:cloud.revision}));
        assert.equal(writes.length,0);
        assert.equal(cloud.revision,1);
        assert.deepEqual(cloud.config,initial);
        const saved=await db.readSync();
        if(['关闭','丢回执'].includes(mode)){
            assert.equal(saved.connection,null);
            if(mode==='丢回执')assert.match(app.syncError,/未确认/);
        }else{
            assert.equal(saved.connection.revision,1);
            assert.equal(saved.recovery,null);
            if(mode==='创建时编辑'){
                assert.deepEqual(app.config,config('新输入'));
                assert.deepEqual(saved.connection.comparison.config,initial);
                assert.equal(app.syncStatus,'conflict');
            }else{
                assert.equal(app.syncStatus,'synced');
                assert.equal(saved.uploadedPayloadKey,app.syncPayloadKey());
            }
        }
        assert.equal((await read(f.b.second)).status,200);
    });
}

function comparisonConfig(){
    return {...config('引擎'),themeStyle:'classic',categories:[
        {id:'a',name:'甲',bookmarks:['x','y'].map(id=>({id,title:id,url:'https://example.test/'+id}))},
        {id:'b',name:'乙',bookmarks:[]}
    ]};
}
for(const mode of ['对象键','旧主题','模块键','数组排序','轮询']){
    test('SY03 结构比较 '+mode,async()=>{
        let writes=0;
        const f=await disconnectedPage(await conflictFixture(async(path,opts)=>{
            if(opts.method==='POST')writes++;
            return Response.json(remote);
        }));
        const {app,db}=f;
        const local=comparisonConfig();
        const reverse=obj=>Object.fromEntries(Object.entries(obj).reverse());
        const other=structuredClone(local);
        if(mode==='数组排序')other.categories[0].bookmarks.reverse();
        if(mode==='旧主题')other.themeStyle='graphite';
        if(['对象键','轮询'].includes(mode)){
            other.searchEngines=other.searchEngines.map(reverse);
            other.categories[0].bookmarks=other.categories[0].bookmarks.map(reverse);
            other.categories=other.categories.map(reverse);
        }
        const remote={config:other,modules:mode==='模块键'?reverse(app.localModulePayload()):app.localModulePayload(),revision:9,generation:1};
        const original=structuredClone(await db.write(local,3));
        Object.assign(app,{config:local,localSaved:local,localRevision:4});
        const material={spaceId:'new',deviceToken:'test',generation:1,revision:9,cloud:remote};
        if(mode==='轮询'){
            await app.finishSyncConnection({...material,revision:8,cloud:{...remote,revision:8,config:local}},'compare');
            await app.syncPullCheck();
        }else await app.finishSyncConnection(material,'compare');
        const saved=await db.readSync();
        assert.equal(app.syncStatus,mode==='数组排序'?'conflict':'synced');
        assert.equal(saved.recovery,null);
        assert.equal(saved.otherRecovery,null);
        assert.deepEqual(await db.read(),original);
        assert.equal(saved.connection.revision,9);
        if(mode!=='数组排序')assert.equal(saved.uploadedPayloadKey,app.syncPayloadKey());
        assert.equal(writes,0);
    });
}

for(const mode of ['新增','移除','跨类','跨类改名','两条','同类排序']){
    test('SY04 书签差异 '+mode,async()=>{
        const {app}=await conflictFixture();
        const a=comparisonConfig(),b=structuredClone(a);
        const list=b.categories[0].bookmarks;
        if(mode==='新增')a.categories.shift();
        if(mode==='移除')b.categories.shift();
        if(mode==='两条')a.categories[0].bookmarks=[];
        if(mode==='同类排序')list.reverse();
        if(mode.startsWith('跨类')){
            const moved=list.shift();
            if(mode==='跨类改名')moved.title='新名称';
            b.categories[1].bookmarks.push(moved);
        }
        const rows=app.syncDiffSummary(a,b).filter(row=>row.startsWith('书签'));
        assert.equal(rows.length,1,rows.join(' '));
        const row=rows[0];
        if(mode.startsWith('跨类')){
            assert.match(row,/新增 0，移除 0/);
            assert.match(row,/跨类移动 1/);
            assert.ok(row.includes('内容不同 '+(mode==='跨类改名'?1:0)));
            assert.doesNotMatch(row,/顺序不同/);
        }else if(mode==='同类排序')assert.match(row,/共有项顺序不同/);
        else assert.ok(row.includes(mode==='移除'?'新增 0，移除 2':'新增 2，移除 0'));
    });
}

for(const action of ['disable','pause','delete','reset-devices']){
    test('SY05 隔离 HTTP 比较期间治理变更 '+action,async t=>{
        const {server,app,db,a,b,seed,cookie,read,writes}=await isolatedUsers(t);
        const ordinary=await db.read();
        app.applySyncRecord(await db.writeSync({connection:{...app.syncConnection,comparison:seed}},4,2));
        const conflict={local:app.syncPayload(),cloud:seed,baseRevision:seed.revision};
        app.syncConflict=conflict;
        app.syncStatus='conflict';
        const change=async enabled=>{
            const policy=action==='pause';
            const path=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+a.first.spaceId+'/'+action;
            const body=policy?{syncPaused:enabled}:action==='disable'?{disabled:enabled}:{};
            assert.equal((await server.request(path,{cookie,body})).status,200);
        };
        await change(true);
        await app.resolveSyncConflict(action==='disable'?'local':'cloud');
        if(['disable','pause'].includes(action)){
            assert.equal(app.syncState,'halted',app.syncError);
            assert.equal(app.syncHalted,action==='disable'?'disabled':'paused');
            assert.equal(app.syncConflict,conflict);
            await change(false);
            await app.retrySyncAfterHalt();
            assert.equal(app.syncState,'connected');
            assert.equal(app.syncStatus,'conflict');
            assert.equal(app.syncConflict,conflict);
            assert.deepEqual((await db.readSync()).connection.comparison,seed);
        }else{
            assert.equal(app.syncConnection,null,app.syncError);
            assert.equal((await db.readSync()).connection,null);
            assert.equal(app.syncConflict,null);
            assert.match(app.syncError,action==='delete'?/已被删除/:/已断开同步/);
        }
        assert.deepEqual(await db.read(),ordinary);
        assert.equal(writes.length,0);
        for(const device of [b.first,b.second])assert.equal((await read(device)).status,200);
    });
}
for(const code of ['device_expired','device_invalid','network']){
    test('SY05 比较重读 '+code,async()=>{
        const {app,db,sync}=await conflictFixture();
        app.fetchSyncCloud=async()=>{throw Object.assign(new Error('模拟中断'),{code});};
        await app.resolveSyncConflict('local');
        if(code==='network'){
            assert.deepEqual(await db.readSync(),sync);
            assert.match(app.syncError,/读取云端失败/);
            assert.equal(app.syncStatus,'conflict');
        }else{
            assert.equal(app.syncConnection,null);
            assert.match(app.syncError,/连接已失效/);
        }
    });
}


for(const code of ['space_deleted','device_revoked']){
    test('SY05 断开后重开保留原因 '+code,async()=>{
        const {app,document}=await conflictFixture();
        const {button}=focusDialog(document);
        app.bindSyncDialog();
        await button.onclick();
        await app.handleSyncTerminal({code});
        const message=app.syncTerminalOf({code}).message;
        assert.equal(app.syncError,message);
        await app.closeSyncDialog();
        await button.onclick();
        assert.equal(app.syncState,'disconnected');
        assert.equal(app.syncError,message);
    });
}


for(const edited of [false,true]){
    test('PAB15 实际下载与剪贴板完整核对 '+(edited?'比较后保存':'原始版本'),async()=>{
        const files=new Map(),copies=[];
        const {app,db,document,cloud}=await conflictFixture(null,Date,{
            Blob,URL:{createObjectURL:blob=>blob,revokeObjectURL(){}},setTimeout(){},
            navigator:{onLine:true,clipboard:{writeText:async text=>copies.push(JSON.parse(text))}}
        });
        document.createElement=()=>({click(){files.set(this.download,this.href);}});
        if(edited){
            app.config=config('比较后再次本机保存');
            assert.equal(await app.saveLocalNavigation(),true);
        }
        const saved=await db.read();
        const expected={local:{config:saved.config,modules:app.localModulePayload(),revision:saved.revision},
            cloud:{config:cloud.config,modules:cloud.modules,revision:cloud.revision}};
        const file=async name=>{
            const blob=files.get(name);
            assert.equal(blob.type,'application/json');
            const text=await blob.text();
            assert.doesNotMatch(text,/deviceToken|test-only|operationId|syncProof/);
            return JSON.parse(text);
        };
        app.exportSyncConflict();
        const combined=await file('pabu-sync-conflict.json');
        assert.ok(Number.isFinite(combined.exportedAt));
        assert.deepEqual(combined,structuredClone({schemaVersion:1,exportedAt:combined.exportedAt,...expected}));
        for(const side of ['local','cloud']){
            await app.exportSyncSide(side,false);
            await app.exportSyncSide(side,true);
            const data=await file('pabu-'+side+'.json');
            assert.deepEqual(data,structuredClone({schemaVersion:1,config:expected[side].config}));
            assert.deepEqual(copies.shift(),data);
        }
        for(const point of [app.syncRecovery,app.syncOtherRecovery]){
            const modules=app.localModulePayload();
            app.exportSyncRecovery({...point,modules});
            assert.deepEqual(await file('pabu-sync-'+point.direction+'-recovery.json'),
                structuredClone({schemaVersion:1,direction:point.direction,savedAt:point.savedAt,config:point.config,modules}));
        }
        assert.equal(files.size,5);
    });
}


test('SY01 隔离 HTTP 旧连接签发回执在新空间接入后交付',async t=>{
    const started=Promise.withResolvers(),held=Promise.withResolvers();
    let wait=false;
    const {app,db,a,b,writes}=await disconnectedPage(await isolatedUsers(t,false,async(path,response)=>{
        if(wait && path==='/api/sync/space/connect'){
            wait=false;
            assert.equal(response.status,200);
            started.resolve();
            await held.promise;
        }
    }));
    wait=true;
    app.syncProof=a.proof;
    const old=app.connectSyncSpace('compare');
    await started.promise;
    await app.closeSyncDialog();
    app.syncProof=b.proof;
    await app.connectSyncSpace('compare');
    const saved=await db.readSync();
    assert.equal(saved.connection.spaceId,b.first.spaceId);
    held.resolve();
    await old;
    assert.deepEqual(await db.readSync(),saved);
    assert.equal(app.syncConnection.spaceId,b.first.spaceId);
    assert.equal(app.syncStatus,'conflict');
    assert.equal(writes.length,0);
});

test('SY01 授权写事务开始前关闭保留原修订和归档',async()=>{
    const {app,db}=await disconnectedPage(await conflictFixture());
    const saved=await db.readSync();
    const started=Promise.withResolvers(),held=Promise.withResolvers();
    const write=db.writeSync.bind(db);
    db.writeSync=async(...args)=>{
        started.resolve();
        await held.promise;
        return write(...args);
    };
    const join=app.syncJoinAttempt={owner:app.syncContextSnapshot()};
    const task=app.finishSyncConnection({...connection('late'),generation:1,cloud:{...app.syncPayload(),revision:1}},'compare',join);
    await started.promise;
    const closing=app.closeSyncDialog();
    held.resolve();
    await Promise.all([task,closing]);
    assert.deepEqual(await db.readSync(),saved);
    assert.equal(app.syncJoinAttempt,null);
});

for(const phase of ['before','committed'])test('61T03 释放认领期间换代保留新上传 '+phase,async()=>{
    const blocked=Promise.withResolvers(),resume=Promise.withResolvers(),fresh=Promise.withResolvers(),sent=Promise.withResolvers();
    const calls=[];
    const {app,db,sync}=await conflictFixture(async(path,opts)=>{
        assert.equal(opts.method,'POST');
        const body=JSON.parse(opts.body);
        calls.push(body.generation);
        if(body.generation===2){sent.resolve();await fresh.promise;}
        return Response.json({success:true,revision:body.revision+1,generation:body.generation});
    },Date,syncClock());
    app.applySyncRecord(await db.writeSync({connection:{...sync.connection,comparison:null},pending:null},3,1));
    Object.assign(app,{syncTabId:'device',syncConflict:null,syncStatus:'pending'});
    const write=db.writeSync.bind(db);
    db.writeSync=async(patch,...args)=>{
        if(patch.claim!==null)return write(patch,...args);
        db.writeSync=write;
        const result=phase==='committed'?await write(patch,...args):null;
        blocked.resolve();
        await resume.promise;
        return result||write(patch,...args);
    };
    const old=app.uploadOnce();
    try{
        await Promise.race([blocked.promise,old]);
        assert.ok(app.syncUploadInFlight);
        const previous=await db.readSync();
        assert.equal(previous.claim?.id,phase==='before'?'device':undefined);
        const next=await write({connection:{...previous.connection,generation:2,deviceToken:'fresh'},connEpoch:2},previous.revision,1);
        app.syncConnEpoch=next.connEpoch;
        app.applySyncRecord(next);
        app.scheduleSyncUpload=()=>{};
        app.config=config('新设备正文');
        assert.ok(await app.saveLocalNavigation());
        const current=app.uploadOnce();
        await Promise.race([sent.promise,current]);
        const owner=app.syncUploadInFlight,stored=await db.readSync();
        assert.deepEqual(calls,[1,2]);
        assert.equal(stored.claim.id,'device');
        resume.resolve();await old;
        assert.equal(app.syncUploadInFlight,owner);
        assert.equal(app.syncConnection.deviceToken,'fresh');
        assert.equal(app.syncConnEpoch,2);
        assert.equal(app.syncRecordRevision,stored.revision);
        assert.deepEqual(structuredClone(app.syncClaim),structuredClone(stored.claim));
        assert.deepEqual(structuredClone(app.syncPending),structuredClone(stored.pending));
        assert.deepEqual(await db.readSync(),stored);
        app.syncPullCheck=async()=>{};
        fresh.resolve();await current;
        assert.equal((await db.readSync()).claim,null);
        assert.equal((await db.readSync()).pending,null);
    }finally{resume.resolve();fresh.resolve();await old;}
});

test('61T04 隔离 HTTP 首读失败时弹窗新增分类与双用户归属隔离',async t=>{
    const {app,db,a,b,read,writes,document}=await isolatedUsers(t);
    const devices=[a.first,a.second,b.first,b.second];
    const snapshots=()=>Promise.all(devices.map(async d=>await (await read(d)).json()));
    const before=await snapshots(),ordinary=await db.read(),readSync=db.readSync.bind(db);
    db.readSync=async()=>{db.readSync=readSync;throw Error('读取中止');};
    Object.assign(app,{syncRestoring:true,syncConnection:null,syncConnEpoch:0,renderGrid(){}});
    await app.loadSyncState(true);
    const identity=Promise.withResolvers(),dialog=Promise.withResolvers();
    app.sessionProbe=identity.promise;
    const startup=app.loadSyncState();
    const input={value:'新建分类草稿'};
    const find=document.querySelector;
    document.querySelector=s=>s==='.ui-dialog-overlay:not(#syncDialog)'?input:find(s);
    app.showUiDialog=()=>dialog.promise;
    const action=app.addHomeCategory({getConfig:()=>app.config,changed:()=>app.saveLocalNavigation()});
    const {spaceId,deviceToken}=b.first;
    const next=await db.writeSync({connection:{spaceId,deviceToken,generation:before[2].generation,
        revision:before[2].revision},connEpoch:3},4,2);
    identity.resolve();await startup;
    assert.match(app.syncError,/导出.*空间/);
    document.querySelector=find;
    dialog.resolve({values:[input.value]});
    await action;await app.localQueue;
    assert.equal(await app.saveLocalNavigation(),false);
    await app.uploadOnce();
    assert.equal(app.config.categories.at(-1).name,input.value);
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),next);
    assert.deepEqual(writes,[]);
    assert.deepEqual(await snapshots(),before);
});

for(const action of ['pause','disable'])test('61PAB16 隔离 HTTP 首次拉取与恢复 '+action,async t=>{
    const intervals=new Map();
    const {server,app,db,a,cookie,writes,seed}=await isolatedUsers(t,false,null,null,{onLine:true},{
        setInterval(fn,ms){intervals.set(fn,ms);return fn;},clearInterval(id){intervals.delete(id);}
    });
    delete app.startSyncPolling;
    app.config=structuredClone(seed.config);
    await db.writeSync({uploadedPayloadKey:app.syncPayloadKey()},4,2);
    const policy=action==='pause';
    const change=async enabled=>{
        const path=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+a.first.spaceId+'/disable';
        const body=policy?{syncPaused:enabled}:{disabled:enabled};
        assert.equal((await server.request(path,{cookie,body})).status,200);
    };
    await change(true);
    app.syncRestoring=true;
    await app.loadSyncState(true);
    await app.loadSyncState();
    assert.equal(app.syncHalted,policy?'paused':'disabled');
    assert.deepEqual([...intervals.values()],policy?[300000]:[]);
    await change(false);
    await app.retrySyncAfterHalt();
    assert.deepEqual([...intervals.values()],[30000]);
    assert.equal(app.syncState,'connected');
    assert.equal(app.syncConnection.deviceToken,a.first.deviceToken);
    assert.deepEqual(writes,[]);
});

for(const mode of ['advanced','same','failed','replay','abort'])test('62PAB17 恢复核对前禁止抢传 '+mode,async t=>{
    const clock=syncClock(),started=Promise.withResolvers(),gate=Promise.withResolvers(),posts=[];
    let wait=true;
    const f=await isolatedUsers(t,false,null,async(path,opts)=>{
        if(path!=='/api/sync/config')return;
        if(opts.method==='POST')posts.push(JSON.parse(opts.body));
        else if(wait){
            wait=false;
            started.resolve();
            await gate.promise;
            if(mode==='failed')throw Error('模拟读取失败');
        }
    },{onLine:true},clock);
    const {app,a,b,server,seed,read,db}=f;
    delete app.scheduleSyncUpload;
    await app.ensureSyncPending();
    const prior=structuredClone(app.syncPending);
    await app.setPersonalPause(true);
    if(mode==='advanced'){
        const result=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
            body:{operationId:crypto.randomUUID(),revision:seed.revision,generation:seed.generation,
                config:config('另一设备编辑'),modules:seed.modules}});
        assert.equal(result.status,200);
    }
    const resuming=app.setPersonalPause(false);
    await Promise.race([started.promise,resuming]);
    assert.equal(wait,false);
    try{
        app.onSyncVisibilityChange();app.onSyncOnline();
        if(mode!=='replay'){
            app.config=config('恢复时保存的最新输入');
            assert.ok(await app.saveLocalNavigation());
        }
        await clock.advance(500);
        await clock.advance(1500);
        assert.equal(posts.length,0,'正式调度禁止抢传');
        await app.uploadOnce();
        assert.equal(posts.length,0,'首次 GET 挂起期间零 POST');
    }finally{gate.resolve();await resuming;}
    if(mode==='failed'){
        await clock.advance(2000);
        await app.uploadOnce();
        assert.equal(posts.length,0);
        assert.deepEqual(structuredClone((await db.readSync()).pending),prior);
        await app.syncPullCheck();
    }
    if(mode==='abort'){
        const write=db.writeSync.bind(db);
        db.writeSync=async(patch,...args)=>{
            if(patch.pending){
                db.writeSync=write;
                throw Error('任务替换未提交');
            }
            return write(patch,...args);
        };
    }
    await clock.advance(500);
    if(mode==='abort'){
        assert.equal(posts.length,0);
        assert.deepEqual(structuredClone((await db.readSync()).pending),prior);
        await app.syncPullCheck();
    }
    await clock.advance(2000);
    const remote=await (await read(a.second)).json();
    if(mode==='advanced'){
        assert.equal(app.syncStatus,'conflict');
        assert.equal(posts.length,0);
        assert.deepEqual(remote.config,config('另一设备编辑'));
        assert.deepEqual((await db.readSync()).connection.comparison.config,remote.config);
    }else{
        assert.equal(posts.length,1);
        if(mode==='replay')assert.equal(posts[0].operationId,prior.operationId);
        else assert.notEqual(posts[0].operationId,prior.operationId);
        assert.equal(posts[0].revision,prior.baseRevision);
        assert.deepEqual(remote.config,app.config);
        assert.equal((await db.readSync()).pending,null);
    }
    for(const other of [b.first,b.second])assert.deepEqual((await (await read(other)).json()).config,seed.config);
});

for(const mode of ['active','paused','switch','rotate'])test('62停止 断开中止后重开对话框重试 '+mode,async t=>{
    const revokes=[],requests=[];
    const {app,db,a,b,read,document}=await isolatedUsers(t,false,null,async(path,opts)=>{
        if(path.endsWith('/revoke'))revokes.push(opts.headers.Authorization);
        if(path==='/api/sync/config')requests.push(opts.method||'GET');
    });
    await app.ensureSyncPending();
    if(mode==='paused')await app.setPersonalPause(true);
    const original=await db.readSync(),ordinary=await db.read();
    const {button}=focusDialog(document);
    delete app.renderSyncDialog;
    app.bindSyncDialog();
    button.focus();await button.onclick();
    await document.getElementById('syncStop').dispatch('click');
    db.abortSync=true;
    await document.getElementById('syncStopConfirm').dispatch('click');
    db.abortSync=false;
    assert.match(app.syncError,/断开未保存/);
    assert.deepEqual(await db.readSync(),original);
    assert.deepEqual(revokes,[]);
    await app.closeSyncDialog();
    await button.onclick();
    const retry=document.getElementById('syncStopConfirm');
    assert.ok(retry,'重新打开后可直接重试原断开');
    assert.equal(app.syncConnection.deviceToken,a.first.deviceToken);
    assert.deepEqual(structuredClone(app.syncPending),structuredClone(original.pending));
    await app.uploadOnce();await app.syncPullCheck();
    assert.deepEqual(requests,[]);
    const changed=mode==='switch'||mode==='rotate';
    if(changed){
        const device=mode==='switch'?b.first:a.second;
        const next=await db.writeSync({connection:{...original.connection,spaceId:device.spaceId,
            deviceToken:device.deviceToken},connEpoch:original.connEpoch+1},original.revision,original.connEpoch);
        await retry.dispatch('click');
        assert.deepEqual(await db.readSync(),next);
        assert.deepEqual(revokes,[]);
        assert.match(app.syncError,/连接.*变化|更换/);
    }else{
        await retry.dispatch('click');
        assert.deepEqual(revokes,['Bearer '+a.first.deviceToken]);
        const stopped=await db.readSync();
        for(const key of ['connection','pending','claim'])assert.equal(stopped[key],null);
        assert.equal(stopped.connEpoch,original.connEpoch+1);
    }
    assert.deepEqual(await db.read(),ordinary);
    assert.equal((await read(a.first)).status,changed?200:401);
    for(const device of [a.second,b.first,b.second])assert.equal((await read(device)).status,200);
});

for(const trigger of ['onSyncOnline','onSyncVisibilityChange'])for(const channel of ['missing','dropped']){
    test('62漏广播 双向暂停恢复 '+channel+' '+trigger,async()=>{
        const requests=[],sent=[],clock=syncClock();
        const {app:writer,db,sync,cloud}=await conflictFixture(async()=>Response.json(cloud));
        const record=await db.writeSync({connection:{...sync.connection,comparison:null},pending:null,
            uploadedPayloadKey:writer.syncPayloadKey()},3,1);
        cloud.revision=record.connection.revision;
        cloud.config=writer.config;
        writer.applySyncRecord(record);
        Object.assign(writer,{syncStatus:'synced',syncConflict:null,startSyncPolling(){},scheduleSyncUpload(){}});
        const gate=Promise.withResolvers();
        const {app:peer}=await conflictFixture(async(path,opts)=>{
            requests.push(opts.method||'GET');
            await gate.promise;
            return Response.json(cloud);
        },Date,clock);
        peer.applySyncRecord(record);
        Object.assign(peer,{localStore:db,syncStatus:'synced',syncConflict:null,startSyncPolling(){},
            syncUploadedPayloadKey:record.uploadedPayloadKey,syncTabId:'peer'});
        if(channel==='dropped'){
            writer.syncChannel={postMessage:message=>sent.push(message.type)};
            peer.syncChannel={postMessage(){}};
        }
        const draft=peer.localSettingsDraft=config('保留设置输入');
        await writer.setPersonalPause(true);
        assert.ok(!peer.syncConnection.personalPaused);
        await peer[trigger]();
        await new Promise(setImmediate);
        assert.equal(peer.syncStatus,'paused');
        assert.ok(peer.syncConnection.personalPaused);
        assert.deepEqual(requests,[]);
        peer.config=config('暂停期间编辑');
        assert.ok(await peer.saveLocalNavigation());
        await writer.setPersonalPause(false);
        assert.ok(!(await db.readSync()).connection.comparison);
        cloud.revision++;
        cloud.config=config('云端推进');
        assert.ok(peer.syncConnection.personalPaused);
        const recovering=peer[trigger]();
        await new Promise(setImmediate);
        assert.deepEqual(requests,['GET']);
        await clock.advance(2000);
        assert.deepEqual(requests,['GET']);
        gate.resolve();await recovering;await new Promise(setImmediate);
        assert.equal(peer.syncStatus,'conflict');
        assert.deepEqual(peer.syncConflict.local.config,peer.config);
        assert.deepEqual(peer.syncConflict.cloud.config,cloud.config);
        assert.equal(peer.localSettingsDraft,draft);
        assert.deepEqual(requests,['GET']);
        assert.deepEqual(sent,channel==='missing'?[]:['personal-pause','personal-pause']);
    });
}

test('62撤销 隔离 HTTP 服务实际返回 429 后只确认本机停止',async t=>{
    const responses=[];
    const {app,db,a,b,server,read}=await isolatedUsers(t,false,async(path,response)=>{
        if(path.endsWith('/revoke'))responses.push(response.status);
    });
    // 此隔离实例建连四次。用无关联的合成令牌走完同一限流窗口。
    for(let i=0;i<26;i++){
        const response=await server.request('/api/sync/device/revoke',{headers:{Authorization:'Bearer '+('x'.repeat(60))},body:{}});
        assert.equal(response.status,200);
    }
    const notes=[];
    app.showToast=(message,kind)=>notes.push({message,kind});
    await app.confirmStopSync();
    assert.deepEqual(responses,[429]);
    assert.equal((await db.readSync()).connection,null);
    assert.equal(app.syncConnection,null);
    assert.match(notes.at(-1).message,/本机.*撤销结果未确认/);
    assert.equal(notes.at(-1).kind,'error');
    for(const device of [a.first,a.second,b.first,b.second])assert.equal((await read(device)).status,200);
});

for(const mode of ['button','comparison'])test('62漏广播 旧页直接恢复和已存比较 '+mode,async()=>{
    const requests=[];
    const {app,db,sync,cloud}=await conflictFixture(async(path,opts)=>{
        requests.push(opts.method||'GET');
        return Response.json(cloud);
    });
    const base={...sync.connection,comparison:null};
    const paused=await db.writeSync({connection:{...base,personalPaused:true},pending:null},3,1);
    app.applySyncRecord(paused);
    Object.assign(app,{syncConflict:null,syncStatus:'paused',startSyncPolling(){},scheduleSyncUpload(){}});
    const newer=await db.writeSync({connection:mode==='comparison'?sync.connection:base},4,1);
    if(mode==='button')await app.setPersonalPause(false);
    else await app.onSyncOnline();
    assert.ok(!app.syncConnection.personalPaused);
    assert.equal(app.syncStatus,'conflict');
    assert.deepEqual(app.syncConflict.cloud.config,cloud.config);
    assert.deepEqual(requests,mode==='button'?['GET']:[]);
    if(mode==='comparison')assert.deepEqual(await db.readSync(),newer);
});

function comparisonExports(){
    const files=new Map(),copies=[];
    const vmOptions={Blob,URL:{createObjectURL:blob=>blob,revokeObjectURL(){}},
        navigator:{onLine:true,clipboard:{writeText:async text=>copies.push(JSON.parse(text))}}};
    return {vmOptions,async verify({app,db,document},cloud){
        document.createElement=()=>({click(){files.set(this.download,this.href);}});
        const saved=await db.read();
        const snapshot=app.syncConflict;
        app.exportSyncConflict();
        await app.exportSyncSide('local',false);
        await app.exportSyncSide('local',true);
        const json=async name=>JSON.parse(await files.get('pabu-'+name+'.json').text());
        const combined=await json('sync-conflict');
        assert.deepEqual(combined.local,structuredClone({config:saved.config,modules:app.localModulePayload(),revision:saved.revision}));
        assert.deepEqual(combined.cloud,structuredClone({config:cloud.config,modules:cloud.modules,revision:cloud.revision}));
        assert.deepEqual(await json('local'),{schemaVersion:1,config:saved.config});
        assert.deepEqual(copies,[await json('local')]);
        assert.equal(app.navigationCounts(snapshot.local.config),app.navigationCounts(saved.config));
        assert.deepEqual(structuredClone(snapshot.local.config),saved.config);
        assert.equal(snapshot.baseRevision,cloud.revision);
    }};
}

function revisedNavigation(){
    return {...config('保存的 B'),categories:[{id:'new',name:'新增',bookmarks:[{id:'item',title:'合成',url:'https://example.test/'}]}]};
}

async function advanceOtherDevice({server,a,seed}){
    const result=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
        body:{revision:seed.revision,generation:seed.generation,operationId:crypto.randomUUID(),config:config('云端 C'),modules:seed.modules}});
    assert.equal(result.status,200);
}

test('SY-R01 隔离 HTTP 旧任务 409 后导出已保存的最新版本',async t=>{
    const output=comparisonExports(),entered=Promise.withResolvers(),release=Promise.withResolvers();
    const f=await isolatedUsers(t,false,null,async(path,opts)=>{
        if(path==='/api/sync/config'&&opts.method==='POST'){entered.resolve();await release.promise;}
    },undefined,output.vmOptions);
    const {app,db,read,a,b,writes}=f;
    const other=await (await read(b.first)).json();
    const upload=app.uploadOnce();
    await entered.promise;
    const original=(await db.readSync()).pending;
    app.config=revisedNavigation();
    assert.ok(await app.saveLocalNavigation());
    await advanceOtherDevice(f);
    release.resolve();
    await upload;
    assert.deepEqual(writes.map(x=>x.status),[409]);
    assert.equal(writes[0].body.operationId,original.operationId);
    assert.deepEqual((await db.readSync()).pending,original);
    assert.deepEqual(await (await read(b.second)).json(),other);
    await output.verify(f,await (await read(a.first)).json());
});

for(const adopt of [true,false])test('SY-R02 比较期间跨标签更新 '+(adopt?'主动采用':'自动刷新'),async()=>{
    const output=comparisonExports();
    const f=await conflictFixture(null,Date,output.vmOptions);
    const {app,db,cloud,sync}=f;
    app.exitEditLayout=()=>{app.editLayout=false;};
    const before=app.syncConflict.cloud;
    await db.write(revisedNavigation(),3);
    await app.refreshLocalNavigation(adopt);
    assert.equal(app.localRevision,4);
    assert.equal(app.syncConflict.cloud,before);
    assert.deepEqual(await db.readSync(),sync);
    await output.verify(f,cloud);
});

for(const route of ['409','aged'])for(const action of ['disable','pause','delete','reset-devices','expired','network']){
    test('SY-R03 隔离 HTTP '+route+' 重读 '+action,async t=>{
        let gets=0,reason;
        const f=await isolatedUsers(t,true,async(path,res,opts)=>{
            if(path==='/api/sync/config'&&opts.method!=='POST')reason=(await res.clone().json()).code;
        },async(path,opts)=>{
            if(path!=='/api/sync/config'||opts.method==='POST')return;
            gets++;
            if(action==='network')throw Error('模拟网络中断');
            if(action==='expired')return f.advance(91*86400000);
            const policy=action==='pause';
            const url=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+f.a.first.spaceId+'/'+action;
            const body=policy?{syncPaused:true}:action==='disable'?{disabled:true}:{};
            assert.equal((await f.server.request(url,{cookie:f.cookie,body})).status,200);
        });
        const {app,db,a,b,server,cookie,advance,read,writes}=f;
        const ordinary=await db.read();
        const other=await (await read(b.first)).json();
        const pending=structuredClone(await app.ensureSyncPending());
        if(route==='aged'){
            pending.createdAt-=86400001;
            app.applySyncRecord(await db.writeSync({pending},app.syncRecordRevision,app.syncConnEpoch));
        }else await advanceOtherDevice(f);
        let retries=0;
        app.scheduleSyncRetry=()=>retries++;
        await app.uploadOnce();
        assert.equal(gets,1);
        assert.deepEqual(writes.map(x=>x.status),route==='409'?[409]:[]);
        assert.deepEqual(await db.read(),ordinary);
        if(action==='expired')advance(-91*86400000);
        if(action==='pause')assert.equal((await server.request('/api/admin/sync-settings',{cookie,body:{syncPaused:false}})).status,200);
        for(const device of [b.first,b.second])assert.deepEqual(await (await read(device)).json(),other);
        const disk=await db.readSync();
        assert.equal(reason,({disable:'space_disabled',pause:'sync_paused',delete:'space_deleted','reset-devices':'device_revoked',expired:'device_expired'})[action]);
        if(['disable','pause','network'].includes(action)){
            assert.equal(disk.connection.deviceToken,a.first.deviceToken);
            assert.deepEqual(disk.pending,pending);
            if(action==='network'){
                assert.equal(app.syncStatus,route==='409'?'failed':'pending');
                assert.equal(retries,route==='409'?0:1);
                return;
            }
            assert.equal(app.syncState,'halted');
            assert.equal(app.syncHalted,action==='disable'?'disabled':'paused');
        }else{
            assert.equal(disk.connection,null);
            assert.equal(app.syncConnection,null);
            assert.equal(app.syncError,app.syncTerminalOf({code:reason}).message);
        }
        assert.equal(retries,0);
    });
}

for(const route of ['409','aged'])for(const late of ['新连接','旧失效','新任务','核对期间换任务']){
    test('SY-R03 迟到核对 '+route+' '+late,async()=>{
        const {app,db,cloud}=await conflictFixture();
        const original=app.syncPending;
        const held=Promise.withResolvers();
        let gets=0;
        app.fetchSyncCloud=()=>{gets++;return held.promise;};
        app.scheduleSyncUpload=()=>{};
        const run=()=>route==='409'?app.handleSyncUploadFailure({status:409},original):app.reconcileAgedPending(original);
        const task=late==='新任务'?null:run();
        await new Promise(resolve=>setImmediate(resolve));
        if(task)assert.equal(gets,1);
        const change=late.includes('任务')?{pending:{...original,operationId:'different'}}:
            {connection:{...connection('two'),generation:2},connEpoch:2};
        await app.persistSyncRecord(change);
        const saved=await db.readSync();
        Object.assign(app,{syncConflict:null,syncCloud:null,syncStatus:'pending'});
        const result=task||run();
        if(late==='旧失效')held.reject(Object.assign(Error('旧授权失效'),{code:'device_revoked'}));
        else held.resolve({...cloud,...original.content});
        await result;
        assert.equal(app.syncStatus,'pending');
        assert.equal(app.syncConflict,null);
        assert.equal(app.syncCloud,null);
        assert.equal(gets,late==='新任务'?0:1);
        assert.deepEqual(await db.readSync(),saved);
        assert.deepEqual(structuredClone(app.syncPending),saved.pending);
    });
}

async function joinDialog(f, secret){
    return openJoinDialog(await disconnectedPage(f),secret);
}

async function openJoinDialog({app,document},secret){
    delete app.renderSyncDialog;
    const {button}=focusDialog(document);
    const get=id=>document.getElementById(id);
    document.querySelector=s=>s==='#syncBtn'?button:get(s.slice(1));
    app.bindSyncDialog();
    await button.onclick();
    const check=async()=>{
        get('syncPassphrase').value=get('syncPassphraseConfirm').value=secret;
        await get('syncCheck').dispatch('click');
    };
    await check();
    return {get,check};
}

test('SY01交互 连接挂起时撤销入口隔离，返回后旧授权不接入',async t=>{
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    const f=await isolatedUsers(t,false,async path=>{
        if(path.endsWith('/space/connect')){started.resolve();await release.promise;}
    });
    const {get}=await joinDialog(f,f.a.secret);
    const joining=get('syncCompare').dispatch('click');
    await started.promise;
    await get('syncResetDevices').dispatch('click');
    const during=f.app.syncState;
    await get('syncBack')?.dispatch('click');
    release.resolve();
    await joining;
    assert.equal(during,'exists');
    assert.equal(f.resets.length,0);
    assert.equal(f.app.syncState,'disconnected');
    assert.equal((await f.db.readSync()).connection,null);
    assert.equal(f.app.syncProof,null);
    assert.equal(f.writes.length,0);
});

for(const mode of ['双击','回车','丢回执后再提交'])test('SY02交互 隔离 HTTP '+mode,async t=>{
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    let created,posts=0;
    const f=await isolatedUsers(t,false,async(path,res)=>{
        if(!path.endsWith('/space/create'))return;
        posts++;
        if(posts===1){
            created=await res.clone().json();
            started.resolve();
            await release.promise;
            if(mode==='丢回执后再提交')throw Error('模拟丢回执');
        }
    });
    const {app,server,cookie,writes,read}=f;
    const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
    const {get,check}=await joinDialog(f,crypto.randomUUID()+'X9!');
    get('syncInvite').value=invite.code;
    const submit=()=>get('syncCreate').dispatch('click');
    const creating=submit();
    await started.promise;
    if(mode==='双击'){
        get('syncInvite').value=invite.code;
        await submit();
    }
    if(mode==='回车')await get('syncInvite').dispatch('keydown','Enter');
    const state=app.syncState;
    release.resolve();
    await creating;
    assert.equal(state,'not_found');
    if(mode==='丢回执后再提交'){
        assert.match(app.syncError,/未确认/);
        if(get('syncCreate')){
            get('syncInvite').value=invite.code;
            await submit();
        }
        assert.equal(posts,1);
        assert.equal(app.syncConnection,null);
        await check();
        assert.equal(app.syncState,'exists');
    }else assert.equal(app.syncConnection.spaceId,created.spaceId);
    assert.equal(posts,1);
    assert.equal(writes.length,0);
    assert.equal((await (await read(created)).json()).revision,1);
});

for(const route of ['409','aged'])for(const change of ['换任务','换空间','失效后换空间']){
    test('SY-R03 隔离 HTTP 回执在'+change+'后交付 '+route,async t=>{
        const started=Promise.withResolvers(),release=Promise.withResolvers();
        const f=await isolatedUsers(t,false,async(path,res,opts)=>{
            if(path==='/api/sync/config'&&opts.method!=='POST'){
                started.resolve(res.status);
                await release.promise;
            }
        },async(path,opts)=>{
            if(change==='失效后换空间'&&path==='/api/sync/config'&&opts.method!=='POST'){
                assert.equal((await f.server.request('/api/admin/sync-spaces/'+f.a.first.spaceId+'/reset-devices',
                    {cookie:f.cookie,body:{}})).status,200);
            }
        });
        const {app,b,db,read,writes}=f;
        const pending=await app.ensureSyncPending();
        if(route==='409')await advanceOtherDevice(f);
        else await app.persistSyncRecord({pending:{...pending,createdAt:pending.createdAt-86400001}});
        const task=app.uploadOnce();
        assert.equal(await started.promise,change==='失效后换空间'?401:200);
        const other=await (await read(b.second)).json();
        if(change==='换任务')await app.persistSyncRecord({pending:{...app.syncPending,operationId:crypto.randomUUID()},claim:null});
        else await app.persistSyncRecord({connection:{spaceId:b.first.spaceId,deviceToken:b.first.deviceToken,
            generation:other.generation,revision:other.revision},connEpoch:app.syncConnEpoch+1,claim:null});
        app.syncStatus='pending';
        app.syncCloud=null;
        const saved=await db.readSync();
        release.resolve();
        await task;
        assert.deepEqual(await db.readSync(),saved);
        assert.equal(app.syncCloud,null);
        assert.equal(app.syncConflict,null);
        assert.equal(app.syncStatus,'pending');
        assert.deepEqual(writes.map(x=>x.status),route==='409'?[409]:[]);
        assert.deepEqual(await (await read(b.first)).json(),other);
    });
}

for(const policy of [true,false])for(const fault of ['hang','offline','500'])
test('74PAB16 隔离 HTTP 可见性恢复 '+(policy?'paused ':'disabled ')+fault,async t=>{
    const clock=pollingClock75(),{intervals}=clock,events={},fields={};
    const gate=Promise.withResolvers(),entered=Promise.withResolvers();
    let reads=0,visibility,pull;
    const {server,app,document,db,a,cookie,writes,seed}=await isolatedUsers(t,false,null,async path=>{
        if(path!=='/api/sync/config'||++reads!==2)return;
        entered.resolve();
        if(fault==='hang')await gate.promise;
        if(fault==='500')return Response.json({error:'temporary'},{status:500});
        throw Error('offline');
    },{onLine:true},clock);
    const change=async enabled=>{
        const path=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+a.first.spaceId+'/disable';
        const body=policy?{syncPaused:enabled}:{disabled:enabled};
        assert.equal((await server.request(path,{cookie,body})).status,200);
    };
    document.addEventListener=(type,fn)=>{events[type]=fn;};
    document.querySelector=s=>fields[s]??={hidden:true,value:'',dataset:{},addEventListener(){},focus(){}};
    for(const name of ['bindLocalNavigation','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries','refreshLocalNavigation','checkAdministratorSync'])app[name]=()=>{};
    app.bind();
    const background=new Set(intervals.keys());
    const polls=()=>[...intervals].filter(([id])=>!background.has(id)).map(([,ms])=>ms);
    const visible=app.onSyncVisibilityChange,check=app.syncPullCheck;
    app.onSyncVisibilityChange=function(){return visibility=visible.call(this);};
    app.syncPullCheck=function(){return pull=check.call(this);};
    delete app.startSyncPolling;
    app.config=structuredClone(seed.config);
    await db.writeSync({uploadedPayloadKey:app.syncPayloadKey()},4,2);
    await change(true);
    app.syncRestoring=true;
    await app.loadSyncState(true);
    await app.loadSyncState();
    const expected=policy?[300000]:[];
    assert.deepEqual(polls(),expected);
    document.hidden=true;events.visibilitychange();
    assert.deepEqual(polls(),[]);
    document.hidden=false;events.visibilitychange();
    await entered.promise;
    if(fault!=='hang')await visibility;
    await clock.advance(60000);
    assert.equal(reads,2);
    assert.deepEqual(polls(),expected);
    gate.resolve();await visibility;
    assert.equal(app.syncHalted,policy?'paused':'disabled');
    assert.deepEqual(polls(),expected);
    await change(false);
    await clock.advance(239999);
    assert.equal(reads,2);
    if(policy){await clock.advance(1);await pull;}
    else await app.retrySyncAfterHalt();
    assert.equal(app.syncHalted,null);
    assert.deepEqual(polls(),[30000]);
    await clock.advance(30000);await pull;
    assert.equal(reads,4);
    assert.deepEqual(polls(),[30000]);
    assert.deepEqual(writes,[]);
});

function pollingClock75(){
    const clock=syncClock(),intervals=new Map();
    return {...clock,intervals,
        setInterval(fn,ms){
            const tick=()=>{clock.setTimeout(tick,ms);return fn();};
            intervals.set(tick,ms);clock.setTimeout(tick,ms);return tick;
        },
        clearInterval(id){clock.clearTimeout(id);intervals.delete(id);}
    };
}

for(const mode of ['failed','abort','offline','advanced','ordinary'])
test('75PAB17R1 同库新页面隔离 HTTP '+mode,async t=>{
    const clock=syncClock(),posts=[];
    const {app,db,server,read,a,b,seed,writes}=await isolatedUsers(t,false,(path,res,opts)=>{
        if(mode==='ordinary'&&opts.method==='POST')throw Error('已提交，回执丢失');
    },(path,opts)=>{
        if(path==='/api/sync/config'&&opts.method!=='POST'&&mode!=='abort')throw Error('恢复读取失败');
    },{onLine:true},clock);
    delete app.scheduleSyncUpload;
    const prior=await app.ensureSyncPending();
    if(mode!=='ordinary')await app.setPersonalPause(true);
    app.config=config('暂停后保存 B');
    assert.ok(await app.saveLocalNavigation());
    if(mode!=='ordinary')await app.setPersonalPause(false);
    if(mode==='abort'){
        const write=db.writeSync.bind(db);
        db.writeSync=async(patch,...args)=>{
            if(patch.pending){db.writeSync=write;throw Error('替换中止');}
            return write(patch,...args);
        };
    }
    await clock.advance(500);
    if(mode==='ordinary')assert.deepEqual(writes.map(w=>w.status),[200]);
    else assert.deepEqual(writes,[]);
    assert.deepEqual(structuredClone((await db.readSync()).pending),structuredClone(prior));
    if(mode==='advanced'){
        const res=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
            body:{operationId:crypto.randomUUID(),revision:seed.revision,generation:seed.generation,
                config:config('云端推进'),modules:seed.modules}});
        assert.equal(res.status,200);
    }
    let offline=mode==='offline';
    const timers=pollingClock75();
    const {page,requests}=await freshSyncPage(db,server,{timers,observe(path,opts){
        assert.equal(path,'/api/sync/config');
        if(opts.method==='POST')posts.push(JSON.parse(opts.body));
        else if(offline||mode==='ordinary')throw Error('启动读取失败');
    }});
    assert.equal(requests[0][1],'GET');
    if(offline){
        await timers.advance(2000);
        assert.deepEqual(posts,[]);
        offline=false;
        await page.onSyncOnline();
    }
    await timers.advance(2000);
    if(mode==='advanced'){
        assert.equal(page.syncStatus,'conflict');
        assert.deepEqual(posts,[]);
        assert.deepEqual(page.syncConflict.local.config,app.config);
        assert.equal((await db.readSync()).pending.operationId,prior.operationId);
    }else if(mode==='ordinary'){
        assert.equal(posts[0].operationId,prior.operationId);
        assert.deepEqual(posts[0],writes[0].body);
        assert.deepEqual(posts[0].config,prior.content.config);
        assert.equal((await (await read(a.second)).json()).revision,seed.revision+2);
    }else{
        assert.deepEqual(posts.map(p=>p.config),[app.config]);
        assert.notEqual(posts[0].operationId,prior.operationId);
        assert.deepEqual((await (await read(a.second)).json()).config,app.config);
        assert.equal((await db.readSync()).pending,null);
    }
    for(const device of [b.first,b.second])assert.deepEqual((await (await read(device)).json()).config,seed.config);
});

for(const channel of ['missing','dropped','both'])
test('75PAB17R2 同库持续可见隔离 HTTP '+channel,async t=>{
    const {app:writer,server,db,a,b,read,seed}=await isolatedUsers(t);
    const timers=pollingClock75(),sent=[],posts=[];
    const current=await db.writeSync({uploadedPayloadKey:writer.syncPayloadKey()},4,2);
    writer.applySyncRecord(current);
    const {page,requests}=await freshSyncPage(db,server,{timers,observe(path,opts){
        if(opts.method==='POST')posts.push(JSON.parse(opts.body));
    }});
    assert.deepEqual([...timers.intervals.values()],[30000]);
    assert.equal(requests.length,1);
    if(channel!=='missing')writer.syncChannel={postMessage:m=>sent.push(m.type)};
    const original=await writer.ensureSyncPending();
    await page.refreshSyncRecord();
    let reading;
    const pull=page.syncPullCheck;
    page.syncPullCheck=function(){return reading=pull.call(this);};
    const draft=page.localSettingsDraft=config('尚未提交的输入');
    await writer.setPersonalPause(true);
    assert.ok(!page.syncConnection.personalPaused);
    if(channel!=='both'){
        for(let i=0;i<2;i++){await timers.advance(30000);await reading;}
        assert.deepEqual(requests.map(r=>r[1]),['GET']);
        assert.equal(page.syncStatus,'paused');
        assert.equal(timers.intervals.size,0);
        assert.equal(page.syncPending.operationId,original.operationId);
        assert.equal((await db.readSync()).pending.operationId,original.operationId);
    }
    assert.equal(page.localSettingsDraft,draft);
    page.config=config('暂停期间保存的版本');
    assert.ok(await page.saveLocalNavigation());
    await writer.setPersonalPause(false);
    if(channel==='dropped'){
        const res=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
            body:{operationId:crypto.randomUUID(),revision:seed.revision,generation:seed.generation,
                config:config('其他设备更新'),modules:seed.modules}});
        assert.equal(res.status,200);
    }
    if(channel==='both'){
        // 500 毫秒的认领先读到恢复记录，此时只能核对，不能直接上传。
        await timers.advance(500);await reading;
    }else await page.onSyncOnline();
    assert.deepEqual(requests.map(r=>r[1]),['GET','GET']);
    await timers.advance(2000);
    if(channel==='dropped'){
        assert.equal(page.syncStatus,'conflict');
        assert.deepEqual(posts,[]);
        assert.deepEqual(page.syncConflict.local.config,page.config);
        assert.equal((await db.readSync()).pending.operationId,original.operationId);
    }else{
        assert.deepEqual(posts.map(p=>p.config),[page.config]);
        assert.deepEqual((await (await read(a.second)).json()).config,page.config);
    }
    assert.equal(page.localSettingsDraft,draft);
    if(channel==='both'){
        // 上传完成立即核对一次，之后才到恢复后的首个三十秒轮询。
        assert.deepEqual(requests.map(r=>r[1]),['GET','GET','POST','GET']);
        await timers.advance(28000);await reading;
        assert.deepEqual(requests.map(r=>r[1]),['GET','GET','POST','GET','GET']);
    }
    assert.deepEqual(sent,channel==='missing'?[]:['personal-pause','personal-pause']);
    assert.deepEqual((await (await read(b.first)).json()).config,seed.config);
});

async function prepareUpload78(f,aged=false){
    const {app,db}=f;
    await db.writeSync({recovery:point('local',71)},4,2);
    app.applySyncRecord(await db.writeSync({recovery:point('cloud',72),uploadedPayloadKey:'prior'},5,2));
    const pending=await app.ensureSyncPending();
    if(aged)app.applySyncRecord(await db.writeSync({pending:{...pending,createdAt:Date.now()-86400001}},7,2));
    app.scheduleSyncRetry=()=>{};
    const saved=await db.readSync();
    assert.ok(saved.recovery&&saved.otherRecovery&&saved.pending);
    return saved;
}

for(const kind of ['502','503','错误状态带完整正文','空对象','缺少修订','非法修订','修订跳跃','代次变化','伪成功','仅错误'])
test('78SY-R04 隔离 HTTP 上传异常 '+kind,async t=>{
    const f=await isolatedUsers(t,false,async(path,res,opts)=>{
        if(path!=='/api/sync/config'||opts.method!=='POST')return;
        const reply=await res.clone().json();
        if(kind==='502')return new Response('',{status:502});
        if(kind==='503')return new Response('{',{status:503});
        if(kind==='错误状态带完整正文')return Response.json(reply,{status:502});
        if(kind==='空对象')return Response.json({});
        if(kind==='缺少修订')delete reply.revision;
        if(kind==='非法修订')reply.revision='2';
        if(kind==='修订跳跃')reply.revision++;
        if(kind==='代次变化')reply.generation++;
        if(kind==='伪成功')reply.success='true';
        if(kind==='仅错误')return Response.json({error:'模拟失败'});
        return Response.json(reply);
    });
    const {app,db,server,writes,a,read}=f;
    const saved=await prepareUpload78(f);
    await app.uploadOnce();
    assert.deepEqual(writes.map(w=>w.status),[200]);
    const disk=await db.readSync();
    assert.deepEqual(disk.pending,saved.pending);
    for(const field of ['connection','uploadedPayloadKey','lastSuccessAt','recovery','otherRecovery'])
        assert.deepEqual(disk[field],saved[field]);
    assert.notEqual(app.syncStatus,'synced');
    const replays=[];
    const {page}=await freshSyncPage(db,server,{timers:pollingClock75(),observe(path,opts){
        if(opts.method==='POST')replays.push(JSON.parse(opts.body));
        else if(!replays.length)throw Error('重载首次读取离线');
    }});
    assert.deepEqual(replays,[writes[0].body]);
    assert.equal(page.syncStatus,'synced');
    const final=await db.readSync();
    assert.equal(final.pending,null);
    assert.deepEqual(final.recovery,saved.recovery);
    assert.deepEqual(final.otherRecovery,saved.otherRecovery);
    assert.equal((await (await read(a.second)).json()).revision,saved.pending.baseRevision+1);
});

for(const route of ['409','aged'])for(const kind of ['502','503','空对象','缺少修订','非法修订','缺少配置','损坏配置','仅错误','代次变化','错误与正文并存'])
test('78SY-R04 隔离 HTTP 重读 '+route+' '+kind,async t=>{
    let fault=true,reads=0;
    const f=await isolatedUsers(t,false,async(path,res,opts)=>{
        if(path!=='/api/sync/config'||opts.method==='POST'||!fault)return;
        reads++;
        if(kind==='502')return new Response('',{status:502});
        if(kind==='503')return new Response('{',{status:503});
        if(kind==='空对象')return Response.json({});
        if(kind==='仅错误')return Response.json({error:'模拟错误'});
        const reply=await res.clone().json();
        reply.config=structuredClone(f.app.syncPending.content.config);
        if(kind==='缺少修订')delete reply.revision;
        if(kind==='非法修订')reply.revision=0;
        if(kind==='代次变化')reply.generation++;
        if(kind==='缺少配置')delete reply.config;
        if(kind==='损坏配置')reply.config.categories='invalid';
        if(kind==='错误与正文并存')reply.error='未确认';
        return Response.json(reply);
    });
    const {app,db,server,writes}=f;
    const saved=await prepareUpload78(f,route==='aged');
    await advanceOtherDevice(f);
    const original=app.syncCloud;
    await app.uploadOnce();
    assert.equal(reads,1);
    assert.deepEqual(writes.map(w=>w.status),route==='409'?[409]:[]);
    assert.equal(app.syncCloud,original);
    assert.equal(app.syncConflict,null);
    assert.equal(app.syncStatus,route==='409'?'failed':'pending');
    const disk=await db.readSync();
    for(const key of ['pending','connection','uploadedPayloadKey','lastSuccessAt','recovery','otherRecovery'])
        assert.deepEqual(disk[key],saved[key]);
    fault=false;
    const {page,requests}=await freshSyncPage(db,server);
    assert.deepEqual(requests,[['/api/sync/config','GET']]);
    assert.equal(page.syncStatus,'conflict');
    assert.deepEqual(page.syncConflict.cloud.config,config('云端 C'));
    assert.deepEqual(structuredClone(page.syncPending),saved.pending);
    assert.deepEqual(structuredClone(page.syncRecovery),saved.recovery);
    assert.deepEqual(structuredClone(page.syncOtherRecovery),saved.otherRecovery);
});

for(const kind of ['通用错误','陌生码','成功正文','空正文','复核残缺','复核损坏'])
test('78SY02-R1 隔离 HTTP 创建已提交后 503 '+kind,async t=>{
    const ids=[],checks=[];
    let created;
    const f=await isolatedUsers(t,false,async(path,res,opts)=>{
        if(path.endsWith('/space/check')){
            checks.push(JSON.parse(opts.body).proof);
            if(checks.length===2&&kind==='复核残缺')return Response.json({});
            if(checks.length===2&&kind==='复核损坏')return new Response('{');
        }
        if(!path.endsWith('/space/create'))return;
        ids.push(JSON.parse(opts.body).operationId);
        if(ids.length>1)return;
        created=await res.clone().json();
        if(kind==='成功正文')return Response.json(created,{status:503});
        if(kind==='空正文')return new Response('',{status:503});
        return Response.json({error:'模拟代理错误',code:kind==='陌生码'?'unknown':undefined},{status:503});
    });
    const {app,server,cookie,writes,read,db}=f;
    const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
    const {get,check}=await joinDialog(f,crypto.randomUUID()+'X9!');
    get('syncInvite').value=invite.code;
    await get('syncCreate').dispatch('click');
    assert.equal(created.revision,1);
    if(get('syncCreate')){
        get('syncInvite').value=invite.code;
        await get('syncCreate').dispatch('click');
    }
    assert.equal(ids.length,1);
    assert.equal(checks.length,1);
    assert.equal(app.syncState,'disconnected');
    assert.match(app.syncError,/未确认.*原口令/);
    assert.equal(app.syncProof,null);
    assert.equal((await db.readSync()).connection,null);
    await check();
    if(kind.startsWith('复核')){
        assert.equal(app.syncState,'disconnected');
        assert.equal(get('syncCreate'),undefined);
        await check();
    }
    assert.equal(app.syncState,'exists');
    assert.ok(checks.every(proof=>proof===checks[0]));
    await get('syncCompare').dispatch('click');
    assert.equal(app.syncConnection.spaceId,created.spaceId);
    assert.equal((await (await read(created)).json()).revision,1);
    assert.equal(ids.length,1);
    assert.deepEqual(writes,[]);
});

for(const code of ['create_paused','sync_paused','space_limit','storage_limit','space_quota_exceeded'])
test('78SY02-R1 隔离 HTTP 明确创建拒绝 '+code,async t=>{
    const calls=[];
    const f=await isolatedUsers(t,false,null,path=>{
        if(path.endsWith('/space/check'))calls.push('check');
        if(path.endsWith('/space/create')){
            calls.push('create');
            if(!code.endsWith('_paused'))return Response.json({error:'模拟容量不足',code},{status:503});
        }
    });
    const {app,server,cookie}=f;
    const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
    const {get}=await joinDialog(f,crypto.randomUUID()+'X9!');
    if(code.endsWith('_paused')){
        const body=code==='create_paused'?{creatingPaused:true}:{syncPaused:true};
        assert.equal((await server.request('/api/admin/sync-settings',{cookie,body})).status,200);
    }
    get('syncInvite').value=invite.code;
    await get('syncCreate').dispatch('click');
    assert.equal(app.syncState,'not_found');
    assert.match(app.syncError,/暂停|容量不足/);
    assert.ok(app.syncProof&&get('syncCreate'));
    assert.deepEqual(calls,['check','create']);
    assert.deepEqual(f.writes,[]);
});

async function governance86(t,reason){
    const clock=pollingClock75(),events={},fields={},calls={reads:0,schedules:0,posts:0};
    const env=await isolatedUsers(t,false,null,(path,opts)=>{
        if(path!=='/api/sync/config')return;
        if(opts.method==='POST'){calls.posts++;return;}
        calls.reads++;
        return calls.reply?.(opts);
    },{onLine:true},clock);
    const {app,document,server,a,cookie}=env;
    document.addEventListener=(type,fn)=>{events[type]=fn;};
    document.querySelector=s=>fields[s]??={hidden:true,value:'',dataset:{},addEventListener(){},focus(){}};
    for(const name of ['bindLocalNavigation','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries','refreshLocalNavigation','checkAdministratorSync'])app[name]=()=>{};
    app.bind();
    const background=new Set(clock.intervals.keys());
    const polls=()=>[...clock.intervals].filter(([id])=>!background.has(id)).map(([,ms])=>ms);
    delete app.startSyncPolling;
    delete app.scheduleSyncUpload;
    const schedule=app.scheduleSyncUpload;
    app.scheduleSyncUpload=function(...args){calls.schedules++;return schedule.apply(this,args);};
    const policy=reason==='paused';
    async function change(enabled){
        const path=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+a.first.spaceId+'/disable';
        const body=policy?{syncPaused:enabled}:{disabled:enabled};
        assert.equal((await server.request(path,{cookie,body})).status,200);
    }
    const visibility=app.onSyncVisibilityChange;
    app.onSyncVisibilityChange=function(){return calls.visible=visibility.call(this);};
    function hide(hidden){document.hidden=hidden;events.visibilitychange();return calls.visible;}
    await change(true);
    return {...env,clock,change,polls,calls,hide,expected:policy?[300000]:[]};
}

for(const reason of ['paused','disabled'])test('86PAB16 A 隔离 HTTP 治理恢复验证 '+reason,async t=>{
    const {app,db,calls,clock,seed,change,polls,expected,writes}=await governance86(t,reason);
    await app.ensureSyncPending();
    const before=await db.readSync();
    await app.syncPullCheck();
    assert.equal(app.syncHalted,reason);
    assert.deepEqual(polls(),expected);
    await change(false);
    const draft=app.localSettingsDraft=config('未提交');
    const connection=app.syncConnection;
    const prior=app.syncCloud;
    for(const [fault,body] of Object.entries({
        empty:{},broken:'{',blank:'',missing:{...seed,config:undefined},invalid:{...seed,config:{}},
        zero:{...seed,revision:0},fraction:{...seed,revision:1.5},wrong:{...seed,generation:seed.generation+1},
        absent:{...seed,generation:undefined},error:{...seed,error:'temporary'}
    })){
        await t.test('86PAB16 A '+reason+' '+fault,async()=>{
            app.applySyncHalt(reason,'治理暂停');
            calls.schedules=0;
            calls.reply=()=>typeof body==='string'?new Response(body):Response.json(body);
            await app.syncPullCheck();
            assert.equal(calls.schedules,0);
            assert.equal(app.syncHalted,reason);
            assert.deepEqual(polls(),expected);
            assert.equal(app.syncCloud,prior);
            assert.equal(app.syncConnection,connection);
            assert.equal(app.localSettingsDraft,draft);
            assert.deepEqual(await db.readSync(),before);
        });
    }
    await clock.advance(2000);
    assert.equal(calls.posts,0);
    assert.equal(writes.length,0);
    const comparison=app.syncConflict={local:app.syncPayload(),cloud:seed,baseRevision:seed.revision};
    calls.reply=()=>Response.json({});
    await app.syncPullCheck();
    assert.equal(app.syncConflict,comparison);
    assert.equal(app.syncHalted,reason);
    calls.reply=null;
    await app.syncPullCheck();
    assert.equal(app.syncHalted,null);
    assert.equal(app.syncConflict,comparison);
    assert.deepEqual(polls(),[30000]);
    assert.equal(calls.schedules,0);
    app.stopSyncTimers();
});

for(const reason of ['paused','disabled']){
    test('86PAB16 同一时钟截止、迟到与补传 '+reason,async t=>{
        const {app,clock,change,calls,hide,polls,expected,seed,writes}=await governance86(t,reason);
        const pending=await app.ensureSyncPending();
        await app.syncPullCheck();
        await change(false);
        const gate=Promise.withResolvers(),entered=Promise.withResolvers();
        calls.reply=opts=>{entered.resolve(opts.signal);return gate.promise;};
        hide(true);
        const visible=hide(false);
        const signal=await entered.promise;
        await clock.advance(19999);
        assert.equal(signal.aborted,false);
        assert.ok(app.syncChecking);
        await clock.advance(1);
        await visible;
        assert.equal(signal.aborted,true);
        assert.equal(app.syncChecking,false);
        gate.resolve(Response.json(seed));
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(app.syncHalted,reason);
        assert.deepEqual(polls(),expected);
        assert.equal(app.syncPending.operationId,pending.operationId);
        calls.reply=null;
        await clock.advance(279999);
        assert.equal(calls.reads,2);
        assert.equal(calls.schedules,0);
        assert.equal(calls.posts,0);
        if(reason==='paused')await clock.advance(1);
        else await app.retrySyncAfterHalt();
        assert.equal(calls.reads,3);
        assert.deepEqual(polls(),[30000]);
        assert.equal(calls.schedules,1);
        await clock.advance(500);
        assert.equal(calls.posts,1);
        assert.equal(writes[0].body.operationId,pending.operationId);
        app.stopSyncTimers();
    });
}
for(const outcome of ['paused','disabled','normal'])
test('86PAB16 隐藏后迟到 '+outcome,async t=>{
    const {app,clock,change,calls,hide,polls,seed,db}=await governance86(t,outcome==='disabled'?'disabled':'paused');
    app.config=structuredClone(seed.config);
    await db.writeSync({uploadedPayloadKey:app.syncPayloadKey()},4,2);
    if(outcome==='normal'){await app.loadSyncState();await change(false);}
    const gate=Promise.withResolvers(),entered=Promise.withResolvers();
    calls.reply=async()=>{entered.resolve();await gate.promise;};
    const loading=outcome==='normal'?hide(false):app.loadSyncState();
    await entered.promise;
    hide(true);
    gate.resolve();await loading;
    assert.deepEqual(polls(),[]);
    const reads=calls.reads;
    await clock.advance(300000);
    assert.equal(calls.reads,reads);
    calls.reply=null;
    if(outcome!=='normal')await change(false);
    await hide(false);
    assert.equal(calls.reads,reads+1);
    assert.deepEqual(polls(),[30000]);
    assert.equal(calls.schedules,0);
    assert.equal(calls.posts,0);
    app.stopSyncTimers();
});

for(const channel of ['missing','dropped'])test('87PAB17 A 持续可见双向漏广播 '+channel,async t=>{
    const {app:writer,server,db,a,seed,read}=await isolatedUsers(t);
    const timers=pollingClock75(),sent=[];
    writer.applySyncRecord(await db.writeSync({uploadedPayloadKey:writer.syncPayloadKey()},4,2));
    const {page,requests}=await freshSyncPage(db,server,{timers,observe(){}});
    if(channel==='dropped')writer.syncChannel={postMessage:m=>sent.push(m.type)};
    const original=await writer.ensureSyncPending();
    await page.refreshSyncRecord();
    const draft=page.localSettingsDraft=config('保留输入');
    await writer.setPersonalPause(true);
    await timers.advance(30000);
    assert.equal(page.syncStatus,'paused');
    assert.equal(timers.intervals.size,0);
    await timers.advance(90000);
    assert.deepEqual(requests,[['/api/sync/config','GET']]);
    assert.equal(page.syncPending.operationId,original.operationId);
    assert.equal(timers.intervals.size,0);
    page.config=config('暂停后保存');
    assert.ok(await page.saveLocalNavigation());
    await writer.setPersonalPause(false);
    if(channel==='dropped'){
        assert.deepEqual(sent,['personal-pause','personal-pause']);
        const res=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
            body:{operationId:crypto.randomUUID(),revision:seed.revision,generation:seed.generation,
                config:config('另一台已更新'),modules:seed.modules}});
        assert.equal(res.status,200);
    }
    await timers.advance(30000);
    assert.deepEqual(requests.map(r=>r[1]),['GET','GET']);
    assert.deepEqual([...timers.intervals.values()],[30000]);
    assert.equal(page.syncConnection.deviceToken,a.first.deviceToken);
    await timers.advance(2000);
    assert.equal(page.localSettingsDraft,draft);
    if(channel==='dropped'){
        assert.equal(page.syncStatus,'conflict');
        assert.deepEqual(page.syncConflict.local.config,page.config);
        assert.equal(requests.length,2);
        assert.deepEqual(structuredClone((await db.readSync()).pending),structuredClone(original));
    }else{
        assert.equal(requests.filter(r=>r[1]==='POST').length,1);
        assert.deepEqual((await (await read(a.second)).json()).config,page.config);
    }
    page.stopSyncTimers();
});

for(const action of ['hide','disconnect','replace','retire'])test('87PAB17 A 暂停页本机检查清理 '+action,async t=>{
    const {app:writer,db,server}=await isolatedUsers(t);
    await writer.setPersonalPause(true);
    const timers=pollingClock75();
    const {page,document,requests}=await freshSyncPage(db,server,{timers,observe(){}});
    assert.equal(timers.intervals.size,0);
    const read=db.readSync.bind(db),entered=Promise.withResolvers(),gate=Promise.withResolvers();
    let reads=0;
    if(action==='hide')await writer.setPersonalPause(false);
    if(action==='disconnect')await writer.clearSyncConnection();
    if(action==='replace')await db.writeSync({connection:{...writer.syncConnection,generation:2},connEpoch:3},writer.syncRecordRevision,2);
    db.readSync=async()=>{
        reads++;
        const record=await read();
        entered.resolve();
        await gate.promise;
        return record;
    };
    const tick=timers.advance(30000);
    await entered.promise;
    if(action==='hide'){document.hidden=true;page.onSyncVisibilityChange();}
    if(action==='retire'){page.storagePaused=true;page.stopSyncTimers();}
    gate.resolve();await tick;
    await timers.advance(90000);
    assert.equal(reads,1);
    assert.deepEqual(requests,[]);
    assert.equal(timers.intervals.size,0);
    assert.ok(!page.syncPauseTimer);
    if(action==='hide'){
        document.hidden=false;
        await page.onSyncVisibilityChange();
        assert.deepEqual(requests,[['/api/sync/config','GET']]);
        assert.deepEqual([...timers.intervals.values()],[30000]);
    }
    if(action==='disconnect'||action==='replace')assert.equal(page.syncConnection,null);
    page.stopSyncTimers();
});

for(const wait of [60000,120000,300000,'online','visible'])
test('87PAB17 B 隔离 HTTP 轮询与上传退避 '+wait,async t=>{
    const timers=pollingClock75(),posts=[];
    const failure=require('node:http').createServer(async(req,res)=>{
        let body='';
        for await(const chunk of req)body+=chunk;
        posts.push(JSON.parse(body));
        res.writeHead(500,{'content-type':'application/json'});
        res.end(JSON.stringify({error:'合成服务暂时不可用'}));
    });
    await new Promise(resolve=>failure.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>failure.close(resolve)));
    let gets=0;
    const {app,db}=await isolatedUsers(t,false,null,(path,opts)=>{
        if(path!=='/api/sync/config')return;
        if(opts.method==='POST')return fetch('http://127.0.0.1:'+failure.address().port+path,opts);
        gets++;
    },{onLine:true},timers);
    delete app.startSyncPolling;
    delete app.scheduleSyncUpload;
    const duration=typeof wait==='number'?wait:60000;
    app.syncBackoffMs=duration/2;
    await app.startSyncUpload();
    assert.equal(posts.length,1);
    assert.equal(app.syncBackoffMs,duration);
    const timer=app.syncRetryTimer;
    assert.ok(timer);
    app.startSyncPolling();
    if(typeof wait==='number'){
        await timers.advance(duration-1);
        assert.equal(gets,duration/30000-1);
        assert.equal(posts.length,1);
        assert.equal(app.syncRetryTimer,timer);
        assert.equal(app.syncBackoffMs,duration);
        await timers.advance(1);
    }else{
        await timers.advance(1000);
        if(wait==='online')await app.onSyncOnline();
        else await app.onSyncVisibilityChange();
        assert.equal(app.syncBackoffMs,0);
        await timers.advance(500);
    }
    await timers.advance(501);
    assert.deepEqual(posts,[posts[0],posts[0]]);
    assert.equal((await db.readSync()).pending.operationId,posts[0].operationId);
    app.stopSyncTimers();
});

for(const mode of ['race','reuse','abort-replace','abort-reuse'])
test('87PAB17 R1 认领完成至任务选择事务 '+mode,async t=>{
    const clock=syncClock();
    const {app,db,server,writes,a,read,seed}=await isolatedUsers(t,false,null,null,{onLine:true},clock);
    delete app.scheduleSyncUpload;
    const original=await app.ensureSyncPending();
    await app.setPersonalPause(true);
    const latest=config('另页已保存 B');
    if(mode==='abort-replace'){
        app.config=latest;
        assert.ok(await app.saveLocalNavigation());
    }
    await app.setPersonalPause(false);
    const before=await db.readSync();
    assert.ok(before.connection.resumeReview);
    const acquire=app.acquireSyncClaim;
    let claimed=false;
    app.acquireSyncClaim=async function(context){
        claimed=await acquire.call(this,context);
        if(mode==='race')await db.write(latest,this.localRevision,false,null,context);
        if(mode.startsWith('abort'))db.abortSync=true;
        return claimed;
    };
    const select=app.ensureSyncPending;
    app.ensureSyncPending=async function(){
        try{return await select.call(this);}
        finally{db.abortSync=false;}
    };
    await clock.advance(500);
    assert.equal(claimed,true);
    const disk=await db.readSync();
    if(mode==='reuse'){
        assert.equal(writes.length,1);
        assert.equal(writes[0].body.operationId,original.operationId);
        assert.equal(disk.pending,null);
        assert.ok(!disk.connection.resumeReview);
        return;
    }
    assert.deepEqual(writes,[]);
    assert.equal(disk.connection.resumeReview,before.connection.resumeReview);
    assert.deepEqual(disk.pending,before.pending);
    assert.equal(disk.claim,null);
    assert.deepEqual((await db.read()).config,mode==='abort-reuse'?original.content.config:latest);
    assert.deepEqual((await (await read(a.second)).json()).config,seed.config);
    app.stopSyncTimers();
    const posts=[],timers=pollingClock75();
    const {page,requests}=await freshSyncPage(db,server,{timers,observe(path,opts){
        if(opts.method==='POST')posts.push(JSON.parse(opts.body));
    }});
    await timers.advance(2000);
    assert.equal(requests[0][1],'GET');
    assert.equal(posts.length,1);
    assert.deepEqual(posts[0].config,mode==='abort-reuse'?original.content.config:latest);
    assert.equal(posts[0].operationId===original.operationId,mode==='abort-reuse');
    assert.ok(!(await db.readSync()).connection.resumeReview);
    page.stopSyncTimers();
});

for(const route of ['409','aged'])for(const same of [true,false])
test('90SY-R04-A 隔离 HTTP 低修订重读 '+route+' '+(same?'相同':'不同'),async t=>{
    let stale=true,reads=0;
    const f=await isolatedUsers(t,false,async(path,res,opts)=>{
        if(path!=='/api/sync/config'||opts.method==='POST')return;
        reads++;
        if(!stale)return;
        const reply=await res.clone().json();
        reply.revision=2;
        if(same)reply.config=f.app.syncPending.content.config;
        return Response.json(reply);
    });
    const {app,db,server,a,read,writes}=f;
    async function advance(){
        const seed=await (await read(a.second)).json();
        await advanceOtherDevice({server,a,seed});
    }
    await advance();await advance();
    const base=await (await read(a.first)).json();
    assert.equal(base.revision,3);
    app.applySyncRecord(await db.writeSync({connection:{...app.syncConnection,revision:base.revision},
        recovery:point('local',91)},4,2));
    app.applySyncRecord(await db.writeSync({recovery:point('cloud',92),uploadedPayloadKey:'prior'},5,2));
    const task=await app.ensureSyncPending();
    assert.equal(task.baseRevision,3);
    if(route==='aged')app.applySyncRecord(await db.writeSync({pending:{...task,createdAt:Date.now()-86400001}},7,2));
    app.scheduleSyncRetry=()=>{};
    const before=await db.readSync();
    app.syncCloud=base;
    await advance();await advance();
    await app.uploadOnce();
    const disk=await db.readSync();
    t.diagnostic(JSON.stringify({route,same,revision:disk.connection.revision,task:!!disk.pending,candidate:app.syncCloud?.revision,reads}));
    assert.equal(disk.connection.revision,3);
    assert.equal(reads,1);
    assert.deepEqual(writes.map(w=>w.status),route==='409'?[409]:[]);
    assert.equal(app.syncCloud,base);
    assert.equal(app.syncConflict,null);
    assert.equal(app.syncStatus,route==='409'?'failed':'pending');
    for(const key of ['pending','connection','uploadedPayloadKey','lastSuccessAt','recovery','otherRecovery'])
        assert.deepEqual(disk[key],before[key]);
    stale=false;
    await app.uploadOnce();
    assert.equal(reads,2);
    assert.equal(app.syncConflict.baseRevision,5);
    assert.equal(app.syncCloud.revision,5);
    assert.deepEqual((await db.readSync()).pending,before.pending);
});

async function invite90({server,cookie}){
    const res=await server.request('/api/admin/sync-invites',{cookie,body:{}});
    assert.equal(res.status,200);
    return (await res.json()).invite.code;
}

for(const fault of ['缺代次','代次为零','代次为字符串','成功为字符串','矛盾错误','修订为字符串','修订为零','令牌类型','空间类型','真实重建'])
test('90SY02-R1-A 隔离 HTTP 创建回执 '+fault,async t=>{
    const checks=[],creates=[];
    let created;
    const f=await isolatedUsers(t,false,async(path,res,opts)=>{
        if(path.endsWith('/space/check'))checks.push(JSON.parse(opts.body).proof);
        if(!path.endsWith('/space/create'))return;
        creates.push(JSON.parse(opts.body).operationId);
        created=await res.clone().json();
        const reply={...created};
        if(fault==='真实重建')return;
        if(fault==='缺代次')delete reply.generation;
        if(fault==='代次为零')reply.generation=0;
        if(fault==='代次为字符串')reply.generation='1';
        if(fault==='成功为字符串')reply.success='false';
        if(fault==='矛盾错误')reply.error='未知';
        if(fault==='修订为字符串')reply.revision='1';
        if(fault==='修订为零')reply.revision=0;
        if(fault==='令牌类型')reply.deviceToken=1;
        if(fault==='空间类型')reply.spaceId=true;
        return Response.json(reply);
    });
    const {app,server,a,cookie,db,writes,read}=f;
    const rebuild=fault==='真实重建';
    if(rebuild)assert.equal((await server.request('/api/admin/sync-spaces/'+a.first.spaceId+'/delete',{cookie,body:{}})).status,200);
    const {get,check}=await joinDialog(f,rebuild?a.secret:crypto.randomUUID()+'X9!');
    const before=await db.readSync();
    get('syncInvite').value=await invite90(f);
    await get('syncCreate').dispatch('click');
    assert.equal(created.success,true);
    assert.equal(created.revision,1);
    if(rebuild){
        assert.ok(created.generation>a.first.generation);
        assert.notEqual(created.spaceId,a.first.spaceId);
        assert.equal(app.syncConnection.generation,created.generation);
    }else{
        assert.equal(app.syncState,'disconnected');
        assert.match(app.syncError,/未确认.*原口令/);
        assert.equal(get('syncCreate'),undefined);
        assert.equal(app.syncConnection,null);
        assert.equal(app.syncProof,null);
        assert.deepEqual(await db.readSync(),before);
        await check();
        assert.equal(app.syncState,'exists');
        assert.deepEqual(checks,[checks[0],checks[0]]);
        await get('syncCompare').dispatch('click');
    }
    assert.equal(app.syncConnection.spaceId,created.spaceId);
    assert.equal((await db.readSync()).connection.generation,created.generation);
    assert.equal((await (await read(created)).json()).revision,1);
    assert.equal(creates.length,1);
    assert.deepEqual(writes,[]);
});

for(const fault of ['残缺','损坏','503','断网','正常'])
test('90SY02-R1-B 隔离 HTTP 抢先创建后复核 '+fault,async t=>{
    const checks=[],attempts=[],statuses=[];
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const f=await isolatedUsers(t,false,async(path,res)=>{
        if(path.endsWith('/space/create'))statuses.push([res.status,(await res.clone().json()).code]);
    },async(path,opts)=>{
        if(path.endsWith('/space/create')){
            attempts.push(JSON.parse(opts.body).operationId);
            if(attempts.length===1){entered.resolve();await release.promise;}
        }
        if(path.endsWith('/space/check')){
            checks.push(JSON.parse(opts.body).proof);
            if(checks.length!==2)return;
            if(fault==='残缺')return Response.json({});
            if(fault==='损坏')return new Response('{');
            if(fault==='503')return Response.json({error:'暂不可用'},{status:503});
            if(fault==='断网')throw Error('模拟断网');
        }
    });
    const {server,app,db,read,writes}=f;
    const {get,check}=await joinDialog(f,crypto.randomUUID()+'X9!');
    const unused=await invite90(f);
    get('syncInvite').value=unused;
    const issuing=get('syncCreate').dispatch('click');
    await entered.promise;
    const other=await server.request('/api/sync/space/create',{body:{
        proof:checks[0],inviteCode:await invite90(f),operationId:crypto.randomUUID(),
        config:config('另一设备先创建'),modules:app.localModulePayload()
    }});
    release.resolve();
    await issuing;
    assert.equal(other.status,200);
    const winner=await other.json();
    assert.deepEqual(statuses,[[409,'space_exists']]);
    if(fault!=='正常'){
        if(get('syncCreate')){
            get('syncInvite').value=unused;
            await get('syncCreate').dispatch('click');
        }
        assert.equal(attempts.length,1);
        assert.equal(app.syncProof,null);
        assert.equal(app.syncState,'disconnected');
        assert.match(app.syncError,/未确认.*原口令/);
        assert.equal(get('syncCreate'),undefined);
        assert.equal((await db.readSync()).connection,null);
        await check();
    }
    assert.equal(checks.length,fault==='正常'?2:3);
    assert.ok(checks.every(p=>p===checks[0]));
    assert.equal(app.syncState,'exists');
    await get('syncCompare').dispatch('click');
    assert.equal(app.syncConnection.spaceId,winner.spaceId);
    assert.equal(app.syncConflict.cloud.config.searchEngines[0].name,'另一设备先创建');
    assert.equal((await (await read(winner)).json()).revision,1);
    assert.equal(attempts.length,1);
    assert.deepEqual(writes,[]);
});

for(const mode of ['无效','已使用'])test('90SY02-R1-B 隔离 HTTP 邀请码更正 '+mode,async t=>{
    const statuses=[];
    const f=await isolatedUsers(t,false,async(path,res)=>{
        if(path.endsWith('/space/create'))statuses.push([res.status,(await res.clone().json()).code]);
    });
    const {app,server,writes}=f;
    const {get}=await joinDialog(f,crypto.randomUUID()+'X9!');
    const proof=app.syncProof;
    let wrong='invalid';
    if(mode==='已使用'){
        wrong=await invite90(f);
        const used=await server.request('/api/sync/space/create',{body:{
            proof:await app.deriveSyncProof(crypto.randomUUID()+'X9!'),inviteCode:wrong,
            operationId:crypto.randomUUID(),config:config('占用'),modules:app.localModulePayload()
        }});
        assert.equal(used.status,200);
    }
    get('syncInvite').value=wrong;
    await get('syncCreate').dispatch('click');
    assert.deepEqual(statuses,[[403,mode==='已使用'?'invite_used':'invite_invalid']]);
    assert.equal(app.syncState,'not_found');
    assert.equal(app.syncProof,proof);
    get('syncInvite').value=await invite90(f);
    await get('syncCreate').dispatch('click');
    assert.equal(app.syncConnection.revision,1);
    assert.deepEqual(writes,[]);
});

test('90SY02-R1-B 隔离 HTTP 冲突复核挂起期间阻止重复提交',async t=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let checks=0,attempts=0;
    const f=await isolatedUsers(t,false,null,async path=>{
        if(path.endsWith('/space/create'))attempts++;
        if(path.endsWith('/space/check')&&++checks===2){entered.resolve();await release.promise;}
    });
    const {app,server}=f;
    const {get}=await joinDialog(f,crypto.randomUUID()+'X9!');
    const other=await server.request('/api/sync/space/create',{body:{
        proof:app.syncProof,inviteCode:await invite90(f),operationId:crypto.randomUUID(),
        config:config('先建'),modules:app.localModulePayload()
    }});
    assert.equal(other.status,200);
    const invite=await invite90(f);
    get('syncInvite').value=invite;
    const issuing=get('syncCreate').dispatch('click');
    await entered.promise;
    const busy=app.syncBusy;
    get('syncInvite').value=invite;
    await get('syncCreate').dispatch('click');
    release.resolve();
    await issuing;
    assert.equal(attempts,1);
    assert.equal(busy,true);
    assert.equal(app.syncBusy,false);
    assert.equal(app.syncState,'exists');
});

for(const [connection,base,revision] of [[0,0,0],[3,1,2],[1,3,2]])
test('90SY-R04-A 重读下限分别核对 '+[connection,base,revision].join('/'),async()=>{
    const {app,cloud}=await conflictFixture(async()=>Response.json({...cloud,revision}));
    delete app.fetchSyncCloud;
    app.syncConnection.revision=connection;
    app.syncPending.baseRevision=base;
    const previous=app.syncCloud;
    await assert.rejects(app.fetchSyncCloud(),/云端配置读取未确认/);
    assert.equal(app.syncCloud,previous);
});

for(const order of ['hidden','visible-again','new-first','read-error','missed-both'])for(const advanced of [false,true])
test('98PAB17 恢复可见首次读取 '+order+' 云端推进='+advanced,{timeout:10000},t=>visibilityRead(t,order,advanced,false));

for(const order of ['hidden','visible-again','new-first','read-error'])for(const advanced of [false,true])
test('107PAB17 双漏广播普通轮询 '+order+' 云端推进='+advanced,{timeout:10000},t=>visibilityRead(t,order,advanced,true));

async function visibilityRead(t,order,advanced,poll){
    const {app:writer,server,db,a,seed,read}=await isolatedUsers(t);
    const missed=poll||order==='missed-both';
    if(missed)writer.applySyncRecord(await db.writeSync({uploadedPayloadKey:writer.syncPayloadKey()},4,2));
    let pending;
    if(!missed){
        pending=await writer.ensureSyncPending();
        await writer.setPersonalPause(true);
    }
    const timers=pollingClock75(),events={},fields={};
    const {page,document,requests}=await freshSyncPage(db,server,{timers,observe(){}});
    if(missed){
        assert.deepEqual(requests.splice(0),[['/api/sync/config','GET']]);
        pending=await writer.ensureSyncPending();
        await page.refreshSyncRecord();
    }
    document.addEventListener=(type,fn)=>{events[type]=fn;};
    document.querySelector=s=>fields[s]??={hidden:true,value:'',dataset:{},addEventListener(){},focus(){}};
    for(const name of ['bindLocalNavigation','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries','refreshLocalNavigation','checkAdministratorSync'])page[name]=()=>{};
    page.bind();
    const background=new Set(timers.intervals.keys());
    const polls=()=>[...timers.intervals].filter(([id])=>!background.has(id)).map(([,ms])=>ms);
    const change=page.onSyncVisibilityChange.bind(page);
    let completion;
    page.onSyncVisibilityChange=()=>completion=change();
    function hide(hidden){document.hidden=hidden;events.visibilitychange();return completion;}
    const draft=page.localSettingsDraft=config('尚未提交的输入');
    const original=structuredClone(page.config),status=page.syncStatus;
    if(!missed)assert.equal(status,'paused');
    if(poll){
        background.delete(page.syncPollTimer);
        assert.deepEqual(polls(),[30000]);
    }else await hide(true);
    if(missed)await writer.setPersonalPause(true);
    await writer.setPersonalPause(false);
    if(advanced){
        const response=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
            body:{operationId:crypto.randomUUID(),revision:seed.revision,generation:seed.generation,
                config:config('其他设备修改'),modules:seed.modules}});
        assert.equal(response.status,200);
    }
    const readSync=db.readSync.bind(db),before=await readSync();
    const gates=[Promise.withResolvers(),Promise.withResolvers()];
    const entered=gates.map(()=>Promise.withResolvers());
    let reads=0;
    db.readSync=async()=>{
        const i=document.hidden ? -1 : reads++,record=await readSync();
        if(gates[i]){
            entered[i].resolve();
            await gates[i].promise;
            if(!i && order==='read-error')throw Error('旧可见周期读取失败');
        }
        return record;
    };
    if(poll){
        await timers.advance(29999);
        assert.equal(reads,0);
        assert.deepEqual(requests,[]);
        assert.ok(before.connection.resumeReview);
    }
    const first=poll?timers.advance(1):hide(false);
    await entered[0].promise;
    await hide(true);
    let second;
    if(order==='visible-again'||order==='new-first'){
        second=hide(false);
        await entered[1].promise;
    }
    if(order==='new-first'){gates[1].resolve();await second;}
    gates[0].resolve();
    await first;
    if(order!=='new-first'){
        await timers.advance(2000);
        assert.deepEqual(requests,[]);
        assert.deepEqual(polls(),[]);
        assert.equal(page.syncStatus,status);
        assert.notEqual(page.syncState,'error');
        assert.deepEqual(await readSync(),before);
        assert.equal(page.syncPending.operationId,pending.operationId);
        assert.deepEqual(page.config,original);
        assert.equal(page.localSettingsDraft,draft);
        if(!second)second=hide(false);
        await entered[1].promise;
        gates[1].resolve();
        await second;
    }
    assert.deepEqual(requests,[['/api/sync/config','GET']]);
    assert.deepEqual(polls(),[30000]);
    await timers.advance(2000);
    assert.equal(page.localSettingsDraft,draft);
    assert.deepEqual(page.config,original);
    if(advanced){
        assert.equal(page.syncStatus,'conflict');
        assert.equal(page.syncConflict.cloud.config.searchEngines[0].name,'其他设备修改');
        assert.deepEqual((await readSync()).pending,before.pending);
        assert.equal(requests.length,1);
    }else{
        // 恢复核对一次，上传成功释放认领后沿用既有的回读。
        assert.deepEqual(requests.map(r=>r[1]),['GET','POST','GET']);
        assert.deepEqual((await (await read(a.second)).json()).config,original);
        assert.equal((await readSync()).pending,null);
    }
    page.stopSyncTimers();
}

for(const mode of ['异文','同文','继续推进','本机编辑','读取失败','旧快照','授权失效','关闭'])
test('100SY02 隔离 HTTP 双设备创建重放 '+mode,async t=>{
    let creates=0,reads=0,scheduled=0,replay,second,initial,cloudConfig;
    const f=await isolatedUsers(t,false,async(path,response,options)=>{
        if(path==='/api/sync/config'&&options.method!=='POST'){
            reads++;
            if(mode==='读取失败')return Response.json({error:'暂不可用',code:'sync_paused'},{status:503});
            if(mode==='旧快照')return Response.json(initial);
            if(mode==='关闭')await f.app.closeSyncDialog();
            return;
        }
        if(!path.endsWith('/space/create'))return;
        creates++;
        const result=await replayCreation(f,path,response,options,mode);
        ({initial,second,cloudConfig}=result);
        replay=true;
        return result.repeated;
    });
    const {app,db,writes,read}=f;
    const {get}=await joinDialog(f,crypto.randomUUID()+'X9!');
    const before=await db.readSync(),local=structuredClone(app.config);
    app.scheduleSyncUpload=()=>scheduled++;
    get('syncInvite').value=await invite90(f);
    await get('syncCreate').dispatch('click');
    assert.equal(replay,true);
    assert.equal(creates,1);
    assert.equal(scheduled,0);
    assert.deepEqual(writes,[]);
    const saved=await db.readSync(),cloud=await (await read(second)).json();
    assert.equal(cloud.revision,mode==='继续推进'?3:2);
    assert.deepEqual(cloud.config,cloudConfig);
    assert.deepEqual(app.config,mode==='本机编辑'?config('甲设备新输入'):local);
    if(['读取失败','旧快照','授权失效','关闭'].includes(mode)){
        assert.equal(app.syncConnection,null);
        assert.deepEqual(saved,before);
        if(mode!=='关闭'){
            assert.equal(app.syncState,'disconnected');
            assert.equal(app.syncProof,null);
            assert.match(app.syncError,/未确认.*原口令/);
        }else assert.equal(app.syncDialogEl,null);
    }else if(mode==='同文'){
        assert.equal(app.syncStatus,'synced');
        assert.equal(saved.connection.revision,cloud.revision);
        assert.equal(saved.uploadedPayloadKey,app.syncPayloadKey());
    }else{
        assert.equal(app.syncStatus,'conflict');
        assert.equal(saved.connection.revision,cloud.revision);
        assert.equal(saved.uploadedPayloadKey,null);
        assert.deepEqual(saved.connection.comparison,cloud);
        assert.deepEqual(app.syncConflict.local.config,app.config);
        assert.deepEqual(app.syncConflict.cloud.config,cloud.config);
        assert.equal(app.syncConflict.baseRevision,cloud.revision);
    }
    assert.equal(reads,1);
});

test('107PAB17 已安排的后台上传在隐藏后仍按时提交',async t=>{
    const timers=pollingClock75();
    const {app,document,db,writes}=await isolatedUsers(t,false,null,null,{onLine:true},timers);
    delete app.scheduleSyncUpload;
    const pending=await app.ensureSyncPending();
    app.scheduleSyncUpload();
    document.hidden=true;
    app.onSyncVisibilityChange();
    await timers.advance(499);
    assert.equal(writes.length,0);
    await timers.advance(1);
    assert.equal(writes.length,1);
    assert.equal(writes[0].body.operationId,pending.operationId);
    assert.equal(writes[0].status,200);
    assert.equal((await db.readSync()).pending,null);
    assert.equal(timers.intervals.size,0);
    app.stopSyncTimers();
});

async function replayCreation(f,path,response,options,mode){
    let initial,second,cloudConfig;
    const {server,read}=f,body=JSON.parse(options.body);
    const first=await response.clone().json();
    initial=await (await read(first)).json();
    assert.equal(initial.revision,1);
    second=await (await server.request('/api/sync/space/connect',{body:{
        proof:body.proof,operationId:crypto.randomUUID()}})).json();
    assert.equal(second.spaceId,first.spaceId);
    assert.ok(second.deviceToken!==first.deviceToken);
    const advance=async(revision,config)=>{
        const result=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+second.deviceToken},
            body:{revision,config,modules:body.modules,generation:first.generation,operationId:crypto.randomUUID()}});
        assert.equal(result.status,200);
    };
    cloudConfig=mode==='同文'?body.config:config('乙设备版本');
    await advance(1,cloudConfig);
    // 仅由隔离夹具重放原请求，将服务端实际回执交付给发起创建的客户端。
    const repeated=await server.request(path,{body});
    const receipt=await repeated.clone().json();
    assert.equal(repeated.status,200);
    assert.equal(receipt.revision,2);
    assert.ok(receipt.deviceToken===first.deviceToken);
    if(mode==='继续推进')await advance(2,cloudConfig=config('乙设备再次修改'));
    if(mode==='授权失效')assert.equal((await server.request('/api/sync/device/revoke',{
        headers:{Authorization:'Bearer '+first.deviceToken},body:{}})).status,200);
    if(mode==='本机编辑')f.app.config=config('甲设备新输入');
    return {initial,second,cloudConfig,repeated};
}

for(const fault of ['分类类型','无引擎','重复书签','关闭重开','换代返回','换空间'])
test('109SY02 隔离 HTTP 高修订重读 '+fault,{timeout:10000},async t=>{
    let creates=0,reads=0,scheduled=0,device;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const f=await isolatedUsers(t,false,async(path,response,options)=>{
        if(path.endsWith('/space/create')){
            creates++;
            const replay=await replayCreation(f,path,response,options);
            device=replay.second;
            return replay.repeated;
        }
        if(path!=='/api/sync/config'||options.method==='POST')return;
        reads++;
        if(reads>1)return; // 重新检查后的比较直接读取真实正文。
        const cloud=await response.clone().json();
        assert.equal(cloud.revision,2);
        assert.equal(cloud.generation,device.generation);
        if(fault==='无引擎')cloud.config.searchEngines=[];
        else if(fault==='重复书签'){
            const item={id:'same',title:'合成',url:'https://example.test/'};
            cloud.config.categories=['a','b'].map(id=>({id,name:id,bookmarks:[item]}));
        }else cloud.config.categories=null;
        entered.resolve();
        await release.promise;
        return Response.json(cloud);
    });
    const {app,db,writes,document,read}=f;
    const {get,check}=await joinDialog(f,crypto.randomUUID()+'X9!');
    let before=await db.readSync(),input;
    const local=structuredClone(app.config);
    app.scheduleSyncUpload=()=>scheduled++;
    get('syncInvite').value=await invite90(f);
    const creating=get('syncCreate').dispatch('click');
    await entered.promise;
    if(fault==='关闭重开'){
        await app.syncDialogEl.dispatch('click');
        assert.equal(app.syncDialogEl,null);
        await document.querySelector('#syncBtn').onclick();
    }else if(fault==='换空间'){
        const {spaceId,deviceToken,generation,revision}=f.b.first;
        before=await db.writeSync({connection:{spaceId,deviceToken,generation,revision},connEpoch:before.connEpoch+1},
            before.revision,before.connEpoch);
        await app.refreshSyncRecord();
        assert.equal(app.syncConnEpoch,before.connEpoch);
        assert.match(app.syncError,/更换同步连接/);
    }else if(fault==='换代返回'){
        before=await db.writeSync({connection:null,connEpoch:before.connEpoch+1},before.revision,before.connEpoch);
        await app.refreshSyncRecord();
        assert.equal(app.syncConnEpoch,before.connEpoch);
        // 代次推进已自动返回口令检查，旧回执仍在等待。
        assert.equal(get('syncBack'),undefined);
        assert.ok(get('syncCheck')&&!app.syncBusy&&!app.syncProof);
    }
    const draft=crypto.randomUUID()+'X9!';
    if(fault==='关闭重开'||fault==='换代返回'||fault==='换空间'){
        input=get('syncPassphrase');
        input.value=draft;
    }
    release.resolve();
    await creating;
    assert.deepEqual(await db.readSync(),before);
    assert.deepEqual(app.config,local);
    assert.equal(app.syncConnection,null);
    if(fault==='换空间'){
        assert.equal(app.syncState,'error');
        assert.match(app.syncError,/更换同步连接/);
    }else assert.equal(app.syncState,'disconnected');
    assert.equal(get('syncCreate'),undefined);
    assert.equal(app.syncProof,null);
    assert.equal(app.syncBusy,false);
    if(input){
        assert.equal(get('syncPassphrase'),input);
        assert.ok(input.value===draft);
        assert.doesNotMatch(app.syncError||'',/未确认|创建失败/);
    }else{
        assert.match(app.syncError,/未确认.*原口令/);
        await check();
        assert.equal(app.syncState,'exists');
        assert.ok(get('syncCompare'));
        assert.equal(get('syncCreate'),undefined);
    }
    assert.equal(creates,1);
    assert.equal(reads,1);
    assert.equal(scheduled,0);
    assert.deepEqual(writes,[]);
    assert.equal((await (await read(device)).json()).revision,2);
    if(!input){
        const cloud=await (await read(device)).json();
        await get('syncCompare').dispatch('click');
        const saved=await db.readSync();
        assert.equal(app.syncStatus,'conflict');
        assert.equal(app.syncConflict.baseRevision,cloud.revision);
        assert.deepEqual(app.syncConflict.local.config,local);
        assert.deepEqual(app.syncConflict.cloud.config,cloud.config);
        assert.deepEqual(app.syncConflict.cloud.modules,cloud.modules);
        assert.deepEqual(app.config,local);
        assert.deepEqual(saved.connection.comparison,cloud);
        assert.equal(saved.uploadedPayloadKey,null);
        assert.deepEqual(await (await read(device)).json(),cloud);
        assert.deepEqual([creates,reads,scheduled,writes.length],[1,2,0,0]);
    }
});

function syncBroadcast112(app){
    const sent=[];
    const w={NavigationSchema:window.NavigationSchema,BroadcastChannel:true};
    class Channel{
        constructor(name){this.name=name;}
        postMessage(data){sent.push(structuredClone(data));}
    }
    vm.runInNewContext(fs.readFileSync('public/app.js','utf8').replace('    let app;', '    window.App=App; let app;'),
        {window:w,crypto,document:{readyState:'loading',addEventListener(){}},BroadcastChannel:Channel});
    w.App.prototype.bindSyncChannel.call(app);
    return sent;
}

async function connectBroadcastPeer(other,b,db,sent,app){
    const peer=await openJoinDialog({app:other.page,document:other.document},b.secret);
    assert.equal(other.page.syncState,'exists');
    await peer.get('syncCompare').dispatch('click');
    assert.ok(other.page.syncConnection?.spaceId===b.first.spaceId);
    const saved=await db.readSync();
    assert.ok(saved.connection?.spaceId===b.first.spaceId);
    assert.deepEqual(sent.map(m=>m.type),['changed']);
    const deliver=async(data=sent[0])=>{
        app.syncChannel.onmessage({data:structuredClone(data)});
        await new Promise(setImmediate);
    };
    return {peer,saved,deliver};
}

async function switchedSpace112(t,{early=false,stage='invalid',validCloud=false,beforeCreate}={}){
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let creates=0,reads=0,scheduled=0;
    const f=await isolatedUsers(t,false,async(path,response,options)=>{
        if(path.endsWith('/space/create')){
            creates++;
            const {repeated}=await replayCreation(f,path,response,options);
            if(stage==='receipt'){
                entered.resolve();
                await release.promise;
            }
            return repeated;
        }
        if(path==='/api/sync/config'&&options.method!=='POST'){
            reads++;
            const cloud=await response.clone().json();
            assert.equal(cloud.revision,2);
            entered.resolve();
            await release.promise;
            if(stage==='saving'||validCloud)return response;
            return Response.json({...cloud,config:{...cloud.config,categories:null}});
        }
    });
    const {app,document,db,server,b,writes}=f;
    const {get,check}=await joinDialog(f,crypto.randomUUID()+'X9!');
    const local=structuredClone(app.config);
    const other=await freshSyncPage(db,server);
    const outgoing=syncBroadcast112(app),sent=syncBroadcast112(other.page);
    assert.equal(app.syncChannel.name,other.page.syncChannel.name);
    app.scheduleSyncUpload=()=>scheduled++;
    const connectPeer=()=>connectBroadcastPeer(other,b,db,sent,app);
    if(beforeCreate)await beforeCreate({app,db,sent,connectPeer});
    get('syncInvite').value=await invite90(f);
    const creating=get('syncCreate').dispatch('click');
    t.after(()=>{release.resolve();return creating;});
    await entered.promise;
    if(stage==='receipt')assert.ok(app.syncJoinAttempt&&app.syncBusy);
    else assert.ok(app.syncJoinAttempt?.reviewingCreation&&app.syncBusy);
    const originalRevision=app.syncRecordRevision;
    const oldRead=Promise.withResolvers();
    if(early){
        const read=db.readSync.bind(db),captured=Promise.withResolvers();
        db.readSync=async()=>{
            db.readSync=read;
            const snapshot=await read();
            captured.resolve();
            await oldRead.promise;
            return snapshot;
        };
        app.syncChannel.onmessage({data:{type:'stopped'}});
        await captured.promise;
    }
    const counts=()=>[creates,reads,scheduled,writes.length,outgoing.length];
    if(beforeCreate)return {app,document,get,check,release,creating,counts,local};
    let {peer,saved,deliver}=await connectPeer();
    if(stage!=='invalid')return {app,document,db,get,check,deliver,release,creating,saved,local,peer,sent,counts};
    await deliver();
    assert.equal(app.syncState,'error');
    assert.match(app.syncError,/更换同步连接/);
    assert.ok(!app.syncBusy&&!app.syncJoinAttempt&&!app.syncProof&&!app.syncConnection);
    const inputs=[get('syncPassphrase'),get('syncPassphraseConfirm')];
    const values=inputs.map(()=>crypto.randomUUID()+'X9!');
    inputs.forEach((node,i)=>node.value=values[i]);
    inputs[1].focus();
    const notice=app.syncError;
    const preserved=async()=>{
        assert.equal(app.syncConnEpoch,saved.connEpoch);
        assert.equal(app.syncRecordRevision,originalRevision);
        assert.ok(get('syncPassphrase')===inputs[0]&&get('syncPassphraseConfirm')===inputs[1]);
        assert.ok(inputs.every((node,i)=>node.value===values[i]));
        assert.ok(document.activeElement===inputs[1]);
        assert.equal(app.syncError,notice);
        assert.equal(app.syncState,'error');
        assert.ok(!app.syncBusy&&!app.syncConnection&&!app.syncProof);
        assert.deepEqual(app.config,local);
        assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),saved));
        assert.deepEqual([creates,reads,scheduled,writes.length,outgoing.length],[1,1,0,0,0]);
        assert.equal(other.requests.filter(([url,method])=>url==='/api/sync/config'&&method==='POST').length,0);
    };
    if(early){
        oldRead.resolve();
        await new Promise(setImmediate);
        await preserved();
    }
    const advance=async id=>{
        const {page}=other;
        Object.assign(page,{showUiDialog:async()=>true,applyTheme(){},render(){}});
        const before=sent.length;
        assert.ok(peer.get(id),id);
        await peer.get(id).dispatch('click');
        assert.equal(sent.length,before+1);
        const next=await db.readSync();
        assert.ok(next.revision>saved.revision);
        assert.ok(next.connEpoch===saved.connEpoch&&next.connection.spaceId===saved.connection.spaceId&&
            next.connection.generation===saved.connection.generation&&next.connection.deviceToken===saved.connection.deviceToken);
        saved=next;
        return sent.at(-1);
    };
    return {app,deliver,preserved,db,advance,finish:async()=>{release.resolve();await creating;await preserved();}};
}

test('112SY02 正式 changed 交付同库另一页的比较连接',{timeout:10000},async t=>{
    const {finish}=await switchedSpace112(t);
    await finish();
});

for(const type of ['changed','replaced','stopped','personal-pause','迟到重读'])
test('112SY02 换空间后重复通知 '+type,{timeout:10000},async t=>{
    const {deliver,preserved,db,finish}=await switchedSpace112(t);
    if(type==='迟到重读'){
        const read=db.readSync.bind(db);
        const entered=Promise.withResolvers(),release=Promise.withResolvers();
        db.readSync=async()=>{
            db.readSync=read;
            const snapshot=await read();
            entered.resolve();
            await release.promise;
            return snapshot;
        };
        const delayed=deliver({type:'replaced'});
        await entered.promise;
        await deliver();
        await finish();
        release.resolve();
        await delayed;
        await new Promise(setImmediate);
        await preserved();
    }else{
        await deliver({type});
        await preserved();
        await finish();
    }
});

test('112SY02 换空间之前的旧读取晚于 changed 返回',{timeout:10000},async t=>{
    const {finish}=await switchedSpace112(t,{early:true});
    await finish();
});

for(const type of ['暂停','恢复','替换'])
test('115SY02 同一外部连接推进修订 '+type,{timeout:10000},async t=>{
    const {advance,deliver,preserved,finish}=await switchedSpace112(t);
    assert.equal((await advance('syncConflictCloud')).type,'changed');
    let message=await advance('syncPause');
    assert.equal(message.type,'personal-pause');
    if(type==='恢复')message=await advance('syncResume');
    if(type==='替换')message={type:'replaced'};
    await deliver(message);
    await preserved();
    await finish();
});

function holdCreationSave(t,db){
    const reading=Promise.withResolvers(),writing=Promise.withResolvers();
    const read=db.readSync.bind(db),write=db.writeSync.bind(db);
    let refused=false;
    t.after(()=>{reading.resolve();writing.resolve();});
    db.readSync=async()=>{
        db.readSync=read;
        const record=await read();
        await reading.promise;
        return record;
    };
    db.writeSync=async(...args)=>{
        db.writeSync=write;
        await writing.promise;
        try{return await write(...args);}
        catch(error){refused=error.code==='conflict';throw error;}
    };
    return {reading,writing,read,wasRefused:()=>refused};
}

for(const order of ['先广播','先保存','新操作'])
test('115SY02 合法重读后授权保存等待 '+order,{timeout:10000},async t=>{
    const {app,document,db,get,check,deliver,release,creating,saved,local,counts}=await switchedSpace112(t,{stage:'saving'});
    const {reading,writing,read,wasRefused}=holdCreationSave(t,db);
    if(order!=='先保存')await deliver();
    release.resolve();
    await new Promise(setImmediate);
    assert.ok(app.syncJoinAttempt?.saving&&app.syncBusy);
    if(order==='先保存')await deliver();
    reading.resolve();
    await new Promise(setImmediate);
    if(order==='新操作'){
        assert.ok(!app.syncBusy&&!app.syncJoinAttempt&&!app.syncProof);
        await check();
        assert.equal(app.syncState,'exists');
    }
    writing.resolve();
    await creating;
    assert.ok(wasRefused());
    assert.ok(!app.syncBusy&&!app.syncJoinAttempt&&!app.syncConnection);
    if(order==='新操作'){
        assert.equal(app.syncState,'exists');
        assert.ok(app.syncProof&&get('syncCompare'));
    }else{
        assert.match(app.syncError,/更换同步连接/);
        assert.ok(!app.syncProof&&get('syncCheck'));
        await get('syncPassphrase').dispatch('keydown','Escape');
        assert.ok(!app.syncDialogEl);
        await document.querySelector('#syncBtn').onclick();
        await check();
        assert.equal(app.syncState,'exists');
        assert.ok(get('syncCompare'));
    }
    assert.deepEqual(app.config,local);
    assert.ok(require('node:util').isDeepStrictEqual(await read(),saved));
    assert.deepEqual(counts(),[1,1,0,0,0]);
});

test('115SY02 创建回执等待期间收到 changed',{timeout:10000},async t=>{
    const {app,db,get,check,deliver,release,creating,saved,counts}=await switchedSpace112(t,{stage:'receipt'});
    await deliver();
    assert.match(app.syncError,/更换同步连接/);
    assert.ok(!app.syncBusy&&!app.syncJoinAttempt&&!app.syncProof&&get('syncCheck'));
    await check();
    release.resolve();
    await creating;
    assert.ok(app.syncState==='exists'&&app.syncProof&&get('syncCompare'));
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),saved));
    assert.deepEqual(counts(),[1,0,0,0,0]);
});

test('115SY02 外部连接再次换代仍需识别',{timeout:10000},async t=>{
    const {app,db,deliver,finish}=await switchedSpace112(t);
    await finish();
    const record=await db.readSync();
    const next=await db.writeSync({connEpoch:record.connEpoch+1,
        connection:{...record.connection,deviceToken:crypto.randomUUID()}},record.revision,record.connEpoch);
    await deliver({type:'replaced'});
    assert.equal(app.syncConnEpoch,next.connEpoch);
    assert.ok(!app.syncConnection&&!app.syncBusy);
    assert.match(app.syncError,/更换同步连接/);
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),next));
});

test('115SY02 创建期广播读取迟到保留重开后的新输入',{timeout:10000},async t=>{
    const {app,document,db,get,deliver,release,creating,saved,counts}=await switchedSpace112(t,{stage:'receipt'});
    const read=db.readSync.bind(db),waiting=Promise.withResolvers();
    db.readSync=async()=>{
        db.readSync=read;
        const record=await read();
        await waiting.promise;
        return record;
    };
    await deliver();
    await get('syncInvite').dispatch('keydown','Escape');
    assert.ok(!app.syncDialogEl);
    await document.querySelector('#syncBtn').onclick();
    const input=get('syncPassphrase'),value=crypto.randomUUID()+'X9!';
    input.value=value;
    input.focus();
    waiting.resolve();
    await new Promise(setImmediate);
    release.resolve();
    await creating;
    assert.ok(get('syncPassphrase')===input&&input.value===value&&document.activeElement===input);
    assert.ok(!app.syncConnection&&!app.syncProof&&!app.syncBusy);
    assert.ok(require('node:util').isDeepStrictEqual(await read(),saved));
    assert.deepEqual(counts(),[1,0,0,0,0]);
});

async function stopConnectedPeer(peer,sent,db,saved){
    await peer.get('syncStop').dispatch('click');
    await peer.get('syncStopConfirm').dispatch('click');
    assert.deepEqual(sent.map(m=>m.type),['changed','stopped']);
    const stopped=await db.readSync();
    assert.ok(!stopped.connection&&stopped.connEpoch>saved.connEpoch);
    return stopped;
}

for(const stage of ['receipt','saving'])for(const notice of ['changed','stopped'])
test('118SY02 接入后停止 '+stage+' '+notice,{timeout:10000},async t=>{
    const {app,db,get,check,deliver,release,creating,saved,local,peer,sent,counts}=await switchedSpace112(t,{stage,validCloud:true});
    const stopped=await stopConnectedPeer(peer,sent,db,saved);
    let attempts=0;
    const write=db.writeSync.bind(db);
    db.writeSync=(...args)=>{attempts++;return write(...args);};
    await deliver(sent.find(m=>m.type===notice));
    assert.equal(app.syncConnEpoch,stopped.connEpoch);
    release.resolve();
    await creating;
    assert.ok(!app.syncBusy&&!app.syncProof&&!app.syncJoinAttempt&&!app.syncConnection);
    assert.ok(get('syncCheck'));
    await check();
    assert.ok(app.syncState==='exists'&&app.syncProof&&get('syncCompare'));
    assert.equal(attempts,0);
    assert.deepEqual(app.config,local);
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),stopped));
    assert.deepEqual(counts(),[1,stage==='receipt'?0:1,0,0,0]);
});

for(const next of ['清除旧证明','新输入','新证明'])
test('118SY02 保存先拒绝后广播 '+next,{timeout:10000},async t=>{
    const {app,document,db,get,deliver,release,creating,saved,local,counts}=await switchedSpace112(t,{stage:'saving'});
    const {reading,writing,read,wasRefused}=holdCreationSave(t,db);
    const original=app.syncProof;
    assert.ok(original);
    await deliver();
    release.resolve();
    await new Promise(setImmediate);
    assert.ok(app.syncJoinAttempt?.saving&&app.syncBusy);
    writing.resolve();
    await creating;
    assert.ok(wasRefused());
    assert.ok(!app.syncBusy&&!app.syncJoinAttempt&&!app.syncConnection&&get('syncCheck'));
    const inputs=[get('syncPassphrase'),get('syncPassphraseConfirm')];
    const value=crypto.randomUUID()+'X9!';
    if(next!=='清除旧证明'){
        inputs.forEach(node=>node.value=value);
        inputs[1].focus();
        if(next==='新证明')await get('syncCheck').dispatch('click');
    }
    const proof=app.syncProof;
    reading.resolve();
    await new Promise(setImmediate);
    if(next==='新证明'){
        assert.ok(proof&&proof!==original&&app.syncProof===proof);
        assert.ok(app.syncState==='not_found'&&get('syncCreate'));
    }else{
        if(next==='新输入'){
            assert.ok(get('syncPassphrase')===inputs[0]&&get('syncPassphraseConfirm')===inputs[1]);
            assert.ok(inputs.every(node=>node.value===value)&&document.activeElement===inputs[1]);
        }
        assert.ok(!app.syncProof);
    }
    assert.deepEqual(app.config,local);
    assert.ok(require('node:util').isDeepStrictEqual(await read(),saved));
    assert.deepEqual(counts(),[1,1,0,0,0]);
});

test('118SY02 保存等待期间收到停止，旧拒绝保留后续检查结果',{timeout:10000},async t=>{
    const {app,db,get,check,deliver,release,creating,saved,peer,sent,counts}=await switchedSpace112(t,{stage:'saving'});
    const stopped=await stopConnectedPeer(peer,sent,db,saved);
    const {reading,writing,read,wasRefused}=holdCreationSave(t,db);
    release.resolve();
    await new Promise(setImmediate);
    assert.ok(app.syncJoinAttempt?.saving&&app.syncBusy);
    reading.resolve();
    await deliver(sent[1]);
    assert.ok(!app.syncBusy&&!app.syncProof&&!app.syncJoinAttempt&&get('syncCheck'));
    await check();
    const proof=app.syncProof;
    assert.ok(proof&&get('syncCompare'));
    writing.resolve();
    await creating;
    assert.ok(wasRefused());
    assert.ok(!app.syncBusy&&app.syncProof===proof&&get('syncCompare'));
    assert.ok(require('node:util').isDeepStrictEqual(await read(),stopped));
    assert.deepEqual(counts(),[1,1,0,0,0]);
});

for(const stage of ['创建回执','配置复核','授权保存'])for(const current of [false,true])
test('121SY02 停止读取先发 '+stage+' '+(current?'新代次':'原代次'),{timeout:10000},async t=>{
    let stopped,held;
    const beforeCreate=async({app,db,sent,connectPeer})=>{
        const {peer,saved,deliver}=await connectPeer();
        stopped=await stopConnectedPeer(peer,sent,db,saved);
        assert.ok(!app.syncJoinAttempt&&app.syncState==='not_found');
        held=holdCreationSave(t,db);
        const delayed=db.readSync;
        await deliver(sent[1]);
        assert.ok(db.readSync!==delayed&&app.syncConnEpoch<stopped.connEpoch);
        // 重复通知先行生效时，随后发起的创建已归属新的本机代次。
        if(current)await deliver(sent[1]);
        assert.equal(app.syncConnEpoch===stopped.connEpoch,current);
    };
    const {app,document,get,check,release,creating,counts,local}=await switchedSpace112(t,{
        stage:stage==='创建回执'?'receipt':'saving',validCloud:true,beforeCreate
    });
    const {reading,writing,read,wasRefused}=held;
    const join=app.syncJoinAttempt,proof=app.syncProof;
    assert.ok(proof&&join.reviewingCreation);
    assert.equal(join.owner.conn===stopped.connEpoch,current);
    if(stage==='授权保存'){
        release.resolve();
        await new Promise(setImmediate);
        assert.ok(join.saving);
    }
    reading.resolve();
    await new Promise(setImmediate);
    assert.equal(app.syncConnEpoch,stopped.connEpoch);
    if(current){
        assert.ok(app.syncBusy&&app.syncJoinAttempt===join&&app.syncProof===proof);
        release.resolve();
        writing.resolve();
        await creating;
        assert.ok(!wasRefused()&&!app.syncBusy&&!app.syncProof&&!app.syncJoinAttempt);
        assert.ok(app.syncConnection&&app.syncStatus==='conflict');
        const saved=await read();
        assert.ok(saved.connEpoch===stopped.connEpoch+1&&saved.connection.spaceId===app.syncConnection.spaceId);
        assert.deepEqual(counts(),[1,1,0,0,1]);
    }else{
        assert.ok(!app.syncBusy&&!app.syncProof&&!app.syncJoinAttempt&&!app.syncConnection);
        assert.ok(get('syncCheck'));
        const input=get('syncPassphrase'),value=crypto.randomUUID()+'X9!';
        input.value=value;
        input.focus();
        if(stage==='授权保存')await check();
        const next=app.syncProof;
        release.resolve();
        writing.resolve();
        await creating;
        if(stage==='授权保存'){
            assert.ok(wasRefused()&&next&&app.syncProof===next&&get('syncCompare'));
        }else{
            assert.ok(get('syncPassphrase')===input&&input.value===value&&document.activeElement===input);
            await check();
            assert.ok(app.syncProof&&get('syncCompare'));
        }
        assert.ok(!app.syncBusy&&!app.syncConnection);
        assert.ok(require('node:util').isDeepStrictEqual(await read(),stopped));
        assert.deepEqual(counts(),[1,stage==='创建回执'?0:1,0,0,0]);
    }
    assert.deepEqual(app.config,local);
});

for(const mode of ['错空间','正确目标','确认后换代','断开后核对','确认后本机换代'])
test('PAB14 R05 双用户正式重置 '+mode,async t=>{
    const calls=[];
    const {server,app,a,b,read,writes,resets,db,document}=await isolatedUsers(t,false,async(path,response,options)=>{
        if(path!=='/api/sync/device/reset')return;
        const body=JSON.parse(options.body);
        calls.push({method:options.method,reached:response.url===server.base+path&&!response.redirected,
            status:response.status,bound:body.expectedSpaceId===a.first.spaceId&&body.expectedGeneration===a.first.generation});
    });
    const states=()=>Promise.all([a.first,a.second,b.first,b.second].map(async d=>(await read(d)).status));
    assert.deepEqual(await states(),[200,200,200,200]);
    let get;
    if(mode==='断开后核对'){
        ({get}=await joinDialog({app,db,document},a.secret));
        await get('syncResetDevices').dispatch('click');
    }else app.requestResetDevices();
    const body={proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation,operationId:crypto.randomUUID()};
    const reset=data=>server.request('/api/sync/device/reset',{body:data});
    let current;
    if(mode==='确认后换代')current=await (await reset(body)).json();
    if(mode==='确认后本机换代'){
        app.syncConnection={...app.syncConnection,generation:a.first.generation+1};
        app.syncConnEpoch++;
    }
    (get?get('syncResetPassphrase'):app.resetInput).value=mode==='错空间'?b.secret:a.secret;
    if(get)await get('syncResetConfirm').dispatch('click');
    else await app.confirmResetDevices();
    assert.equal(writes.length,0);
    if(mode==='确认后本机换代'){
        assert.equal(calls.length,0);
        assert.deepEqual(await states(),[200,200,200,200]);
        return;
    }
    const rejected=mode==='错空间'||!!current;
    assert.deepEqual(calls,[{method:'POST',reached:true,status:rejected?409:200,bound:true}]);
    assert.deepEqual(await states(),mode==='错空间'?[200,200,200,200]:[401,401,200,200]);
    if(rejected){
        assert.match(app.syncError,/空间|代次/);
        if(current)assert.equal((await read(current)).status,200);
    }else{
        assert.equal((await read(app.syncConnection)).status,200);
        const replay=await reset({...body,operationId:resets[0]});
        assert.equal(replay.status,200);
        assert.ok((await replay.json()).deviceToken===app.syncConnection.deviceToken);
        assert.equal((await reset(body)).status,409);
        assert.equal((await read(app.syncConnection)).status,200);
    }
});

for(const missing of ['expectedSpaceId','expectedGeneration','proof','非法代次'])
test('PAB14 旧端及残缺请求 '+missing,async t=>{
    const {server,a,b,read}=await isolatedUsers(t);
    const body={proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation,operationId:crypto.randomUUID()};
    if(missing==='非法代次')body.expectedGeneration=String(body.expectedGeneration);
    else delete body[missing];
    const r=await server.request('/api/sync/device/reset',{body});
    assert.equal(r.status,400);
    for(const device of [a.first,a.second,b.first,b.second])assert.equal((await read(device)).status,200);
});

test('PAB14 断开重置回执目标与核对空间不同，拒绝读取及落盘',async t=>{
    let reads=0;
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(path.endsWith('/reset'))return Response.json({...await response.json(),spaceId:f.b.first.spaceId});
        if(path==='/api/sync/config')reads++;
    });
    const {get}=await joinDialog(f,f.a.secret);
    await get('syncResetDevices').dispatch('click');
    get('syncResetPassphrase').value=f.a.secret;
    await get('syncResetConfirm').dispatch('click');
    assert.equal(f.resets.length,1);
    assert.equal(reads,0);
    assert.ok(!f.app.syncConnection&&!(await f.db.readSync()).connection);
    assert.equal(f.writes.length,0);
});

test('PAB05 隔离 HTTP 刷新后按钮仅撤销一次，重新比较并跨页保留双方',async t=>{
    const {db,server,seed,app}=await isolatedUsers(t);
    // 以已同步的正文启动，排除启动时补传尚未确认的本机编辑。
    await db.writeSync({uploadedPayloadKey:app.syncPayloadKey(app.syncPayload(seed.config))},app.syncRecordRevision,app.syncConnEpoch);
    const old=await db.read();
    const saved=await db.write(seed.config,old.revision);
    assert.deepEqual(saved.previous,old.config);
    const reopen=async()=>{
        const controls={};
        const {page,requests}=await freshSyncPage(db,server,null,(page,document)=>{
            document.querySelector=id=>id.startsWith('#local')?(controls[id]??={addEventListener(){}}):null;
            delete page.updateLocalBackup;
            Object.assign(page,{applyTheme(){},render(){},showUiDialog:async options=>options.confirmText==='确认撤销'});
        });
        page.bindLocalNavigation();
        return {page,requests,undo:controls['#localUndoBtn']};
    };
    const {page,requests,undo}=await reopen();
    assert.ok(!page.queued);
    assert.equal(undo.disabled,false);
    assert.deepEqual(page.localPrevious,old.config);
    const start=requests.length;
    await undo.onclick();
    assert.deepEqual(requests.slice(start),[['/api/sync/config','GET']]);
    assert.equal(page.syncStatus,'conflict');
    assert.deepEqual(page.syncConflict.local.config,old.config);
    assert.deepEqual(page.syncConflict.cloud.config,seed.config);
    const after=await db.read();
    assert.equal(after.revision,saved.revision+1);
    assert.equal(after.previous,null);
    assert.deepEqual(after.checkpoint,old.checkpoint);
    assert.equal(undo.disabled,true);
    const next=await reopen();
    assert.equal(next.undo.disabled,true);
    assert.deepEqual(next.page.syncConflict.local.config,old.config);
    assert.deepEqual(next.page.syncConflict.cloud.config,seed.config);
    assert.deepEqual(await db.read(),after);
    assert.ok(!page.queued&&!next.page.queued);
    assert.equal([...requests,...next.requests].filter(([,method])=>method==='POST').length,0);
});

async function resetReviewDialog({app,document}){
    delete app.renderSyncDialog;
    const {button}=focusDialog(document);
    const get=id=>document.getElementById(id);
    app.bindSyncDialog();
    await button.onclick();
    await get('syncResetDevices').dispatch('click');
    const submit=secret=>{
        get('syncResetPassphrase').value=secret;
        return get('syncResetConfirm').dispatch('click');
    };
    return {get,submit};
}

for(const mode of ['缺目标','错空间','服务端换代','丢回执','迟到拒绝'])
test('PAB14反馈 隔离 HTTP '+mode,async t=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),statuses=[];
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(!path.endsWith('/reset'))return;
        statuses.push(response.status);
        if(mode==='丢回执')throw Error('模拟断网');
        if(mode==='迟到拒绝'){entered.resolve();await release.promise;}
    },(path,options)=>{
        if(mode==='缺目标'&&path.endsWith('/reset')&&!statuses.length){
            const body=JSON.parse(options.body);
            delete body.expectedSpaceId;
            options.body=JSON.stringify(body);
        }
    });
    const {app,server,a,b,read,db,resets,writes}=f;
    const {get,submit}=await resetReviewDialog(f);
    const before=await db.readSync();
    let fresh;
    if(mode==='服务端换代')fresh=await (await server.request('/api/sync/device/reset',{body:{
        proof:a.proof,expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation,operationId:crypto.randomUUID()
    }})).json();
    const task=submit(['错空间','迟到拒绝'].includes(mode)?b.secret:a.secret);
    if(mode==='迟到拒绝'){
        await entered.promise;
        app.syncConnEpoch++;
        app.syncConnection={...app.syncConnection,generation:a.first.generation+1};
        app.requestResetDevices();
        const target=app.syncResetTarget;
        const input=get('syncResetPassphrase');
        input.value=crypto.randomUUID();
        release.resolve();
        await task;
        assert.ok(app.syncResetTarget===target&&input===get('syncResetPassphrase')&&input.value&&!app.syncError);
        return;
    }
    await task;
    assert.deepEqual(statuses,[mode==='丢回执'?200:mode==='缺目标'?400:409]);
    assert.ok(!app.syncBusy&&get('syncResetBack'));
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),before));
    if(mode==='丢回执'){
        assert.match(app.syncError,/撤销结果未确认/);
        await submit(a.secret);
        assert.equal(resets.length,1);
        assert.equal((await read(a.first)).status,401);
    }else{
        assert.doesNotMatch(app.syncError,/结果未确认/);
        assert.match(app.syncError,/未撤销/);
        assert.ok(!app.syncResetAttempt&&!app.syncResetOperationId);
        if(fresh){
            assert.equal((await read(fresh)).status,200);
            assert.equal(resets.length,1);
        }else{
            for(const d of [a.first,a.second])assert.equal((await read(d)).status,200);
            await submit(a.secret);
            assert.deepEqual(statuses.slice(1),[200]);
            assert.ok(resets.length===2&&resets[0]!==resets[1]);
            assert.equal((await read(app.syncConnection)).status,200);
        }
    }
    for(const d of [b.first,b.second])assert.equal((await read(d)).status,200);
    assert.equal(writes.length,0);
});

for(const mode of ['失败','缺成功','字符串成功','空令牌','令牌类型','缺修订','非法修订'])
test('PAB14签发 隔离 HTTP '+mode,async t=>{
    let reads=0;
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(path==='/api/sync/config')reads++;
        if(!path.endsWith('/reset'))return;
        const r=await response.json();
        assert.ok(response.ok&&r.success===true);
        if(mode==='缺成功')delete r.success;
        if(mode==='失败')r.success=false;
        if(mode==='字符串成功')r.success='true';
        if(mode==='空令牌')r.deviceToken='  ';
        if(mode==='令牌类型')r.deviceToken=1;
        if(mode==='缺修订')delete r.revision;
        if(mode==='非法修订')r.revision='1';
        return Response.json(r);
    });
    const {app,db,a,resets,writes}=f, before=await db.readSync();
    const {submit}=await resetReviewDialog(f);
    await submit(a.secret);
    assert.equal(reads,0);
    assert.ok(!app.syncResetAttempt?.material);
    assert.match(app.syncError,/撤销结果未确认/);
    await submit(a.secret);
    assert.equal(resets.length,1);
    assert.equal(writes.length,0);
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),before));
});

for(const mode of ['缺修订','低修订','异常配置','换代','错误字段','修订推进'])
test('PAB14重读 隔离 HTTP '+mode,async t=>{
    let reads=0,issued;
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(path.endsWith('/reset'))issued=await response.clone().json();
        if(path!=='/api/sync/config'||++reads>1)return;
        const cloud=await response.json();
        assert.equal(cloud.revision,2);
        if(mode==='缺修订')delete cloud.revision;
        if(mode==='低修订')cloud.revision=1;
        if(mode==='异常配置')cloud.config.categories=null;
        if(mode==='换代')cloud.generation++;
        if(mode==='错误字段')cloud.error='模拟异常';
        if(mode==='修订推进')delete cloud.revision;
        return Response.json(cloud);
    });
    const {app,db,server,a,resets,writes}=f,before=await db.readSync();
    const advance=(device,revision)=>server.request('/api/sync/config',{headers:{Authorization:'Bearer '+device.deviceToken},
        body:{revision,generation:device.generation,operationId:crypto.randomUUID(),config:config('云端'+revision),modules:{}}});
    assert.equal((await advance(a.second,1)).status,200);
    const {submit}=await resetReviewDialog(f);
    await submit(a.secret);
    assert.equal(issued.revision,2);
    assert.ok(app.syncResetAttempt?.material?.deviceToken===issued.deviceToken);
    assert.ok(!app.syncBusy&&!app.syncConnection);
    assert.match(app.syncError,/核对云端/);
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),before));
    if(mode==='修订推进')assert.equal((await advance(issued,2)).status,200);
    await submit(a.secret);
    assert.equal(reads,2);
    assert.equal(resets.length,1);
    assert.equal(writes.length,0);
    assert.ok(app.syncConnection?.deviceToken===issued.deviceToken);
    assert.equal(app.syncConflict.baseRevision,mode==='修订推进'?3:2);
    assert.equal(app.syncConflict.cloud.config.searchEngines[0].name,mode==='修订推进'?'云端2':'云端1');
});

for(const route of ['停止广播','原换代夹具'])for(const timing of route==='停止广播'?['新提交前','新请求中','新检查中']:['新提交前','新请求中'])
test('PAB14忙碌 '+route+' '+timing,{timeout:8000},async t=>{
    const gates=[Promise.withResolvers(),Promise.withResolvers()];
    const checking=Promise.withResolvers(),resume=Promise.withResolvers();
    const entered=gates.map(()=>Promise.withResolvers()),statuses=[];
    t.after(()=>{resume.resolve();gates.forEach(g=>g.resolve());});
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(timing==='新检查中'&&path.endsWith('/space/check')){
            checking.resolve();
            await resume.promise;
        }
        if(!path.endsWith('/reset'))return;
        const i=statuses.push(response.status)-1;
        entered[i].resolve();
        await gates[i].promise;
    });
    const {app,db,server,a,b,read,resets,writes,document}=f;
    const {get,submit}=await resetReviewDialog(f);
    const query=document.querySelector;
    document.querySelector=s=>query(s)||get(s.slice(1));
    const old=submit(b.secret);
    await entered[0].promise;
    assert.deepEqual(statuses,[409]);
    assert.equal(get('syncResetConfirm').disabled,true);
    assert.ok(!get('syncResetDevices'));
    const oldAttempt=app.syncResetAttempt;
    if(route==='停止广播'){
        syncBroadcast112(app);
        const other=await freshSyncPage(db,server);
        const sent=syncBroadcast112(other.page);
        delete other.page.renderSyncDialog;
        const {button}=focusDialog(other.document);
        other.page.bindSyncDialog();
        await button.onclick();
        for(const id of ['syncStop','syncStopConfirm'])await other.document.getElementById(id).dispatch('click');
        const notice=sent.find(m=>m.type==='stopped');
        assert.ok(notice);
        app.syncChannel.onmessage({data:notice});
        await new Promise(setImmediate);
        assert.ok(!app.syncConnection&&app.syncConnEpoch>oldAttempt.owner.conn);
        assert.equal(get('syncCheck').disabled,false);
        get('syncPassphrase').value=get('syncPassphraseConfirm').value=a.secret;
        const check=get('syncCheck').dispatch('click');
        if(timing==='新检查中'){
            await checking.promise;
            const join=app.syncJoinAttempt;
            gates[0].resolve();
            await old;
            assert.ok(join&&app.syncJoinAttempt===join&&app.syncBusy&&!app.syncError);
            resume.resolve();
        }
        await check;
        assert.equal(get('syncResetDevices').disabled,false);
        await get('syncResetDevices').dispatch('click');
        assert.ok(app.syncProof===a.proof);
    }else{
        // 原复审夹具直接进入确认，代次和设备来自独立签发，磁盘同步更新。
        const next=await (await server.request('/api/sync/device/reset',{body:{proof:a.proof,
            expectedSpaceId:a.first.spaceId,expectedGeneration:a.first.generation,operationId:crypto.randomUUID()}})).json();
        const {spaceId,generation,deviceToken,revision}=next;
        await app.persistSyncRecord({connection:{spaceId,generation,deviceToken,revision},connEpoch:app.syncConnEpoch+1});
        app.requestResetDevices();
    }
    const target=app.syncResetTarget,proof=app.syncProof;
    assert.ok(target.conn>oldAttempt.owner.conn);
    assert.equal(get('syncResetConfirm').disabled,false);
    assert.equal(app.syncBusy,false);
    const releaseOld=async()=>{
        const bound=app.syncResetTarget;
        assert.deepEqual(bound,target);
        const input=get('syncResetPassphrase');
        input.value=a.secret;
        input.focus();
        gates[0].resolve();
        await old;
        assert.ok(get('syncResetPassphrase')===input&&input.value===a.secret&&document.activeElement===input);
        assert.ok(app.syncResetTarget===bound&&app.syncProof===proof&&!app.syncError);
    };
    if(timing==='新提交前')await releaseOld();
    const pending=submit(a.secret);
    await entered[1].promise;
    const current=app.syncResetAttempt;
    assert.ok(current!==oldAttempt&&current.posting);
    if(timing==='新请求中')await releaseOld();
    assert.ok(app.syncBusy&&app.syncResetAttempt===current&&current.operationId===app.syncResetOperationId);
    assert.equal(get('syncResetConfirm').disabled,true);
    await get('syncResetPassphrase').dispatch('keydown','Enter');
    gates[1].resolve();
    await pending;
    assert.deepEqual(statuses,[409,200]);
    assert.ok(resets.length===2&&resets[0]!==resets[1]);
    assert.ok(!app.syncBusy&&!app.syncResetAttempt&&app.syncConnection?.generation===target.generation+1);
    for(const device of [app.syncConnection,b.first,b.second])assert.equal((await read(device)).status,200);
    assert.equal(writes.length,0);
});

test('PAB14忙碌 立即同步占用保持至原请求结束',async t=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    t.after(()=>release.resolve());
    const {app,document,resets}=await isolatedUsers(t,false,async path=>{
        if(path==='/api/sync/config'){entered.resolve();await release.promise;}
    });
    delete app.renderSyncDialog;
    const {button}=focusDialog(document);
    const get=id=>document.getElementById(id);
    app.bindSyncDialog();
    await button.onclick();
    const manual=get('syncNow').dispatch('click');
    await entered.promise;
    await get('syncResetDevices').dispatch('click');
    assert.ok(app.syncBusy&&get('syncResetConfirm').disabled);
    release.resolve();
    await manual;
    assert.ok(!app.syncBusy&&!get('syncResetConfirm').disabled);
    assert.equal(resets.length,0);
});

for(const phase of ['派生','读取','重读','保存'])
for(const outcome of ['成功','失败'])
for(const timing of ['新输入','新检查中','新证明'])
test('PAB14换代 停止广播 '+phase+outcome+timing,{timeout:10000},async t=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const checking=Promise.withResolvers(),resume=Promise.withResolvers();
    t.after(()=>{release.resolve();resume.resolve();});
    const waitOld=async()=>{
        entered.resolve();
        await release.promise;
        if(outcome==='失败')throw new Error('模拟迟到失败');
    };
    let reads=0,checks=0;
    const f=await isolatedUsers(t,false,async(path,response)=>{
        if(path.endsWith('/space/check')){
            checks++;
            checking.resolve();
            await resume.promise;
        }
        if(path==='/api/sync/config'){
            assert.equal(response.status,200);
            reads++;
            if(phase==='重读'&&reads===1)throw new Error('首次读取中断');
            if(phase==='读取'||phase==='重读')await waitOld();
        }
    });
    const {app,db,server,a,b,document,resets,writes}=f;
    syncBroadcast112(app);
    const other=await freshSyncPage(db,server);
    const sent=syncBroadcast112(other.page);
    delete other.page.renderSyncDialog;
    const {button}=focusDialog(other.document);
    other.page.bindSyncDialog();
    await button.onclick();
    const {get,submit}=await resetReviewDialog(f);
    const query=document.querySelector;
    document.querySelector=s=>query(s)||get(s.slice(1));
    if(phase==='派生'||phase==='保存'){
        const key=phase==='派生'?'deriveSyncProof':'persistSyncConnection';
        const original=app[key].bind(app);
        app[key]=async(...args)=>{
            app[key]=original;
            await waitOld();
            return original(...args);
        };
    }
    if(phase==='重读'){
        await submit(a.secret);
        assert.ok(app.syncResetAttempt?.material&&!app.syncConnection);
    }
    const epoch=app.syncConnEpoch;
    const old=submit(a.secret);
    await Promise.race([entered.promise,old.then(()=>{throw new Error('未到达等待点');})]);
    const id=app.syncResetOperationId;
    assert.ok(id&&app.syncBusy&&get('syncResetConfirm').disabled);
    for(const action of ['syncStop','syncStopConfirm'])await other.document.getElementById(action).dispatch('click');
    const notice=sent.find(m=>m.type==='stopped');
    assert.ok(notice);
    const stopped=await db.readSync();
    assert.ok(!stopped.connection&&stopped.connEpoch>epoch);
    app.syncChannel.onmessage({data:notice});
    await new Promise(setImmediate);
    assert.equal(app.syncConnEpoch,stopped.connEpoch);
    const input=get('syncPassphrase');
    assert.ok(input&&get('syncCheck'),'已恢复口令检查入口');
    input.value=get('syncPassphraseConfirm').value=b.secret;
    input.focus();
    const finishOld=async()=>{release.resolve();await old;};
    if(timing==='新输入')await finishOld();
    assert.equal(get('syncCheck').disabled,false,'停止后可以立即检查另一空间');
    assert.ok(!app.syncBusy&&!app.syncResetOperationId&&!app.syncResetAttempt&&!app.syncResetTarget&&!app.syncProof);
    assert.ok(get('syncPassphrase')===input&&document.activeElement===input&&input.value===b.secret);
    const check=get('syncCheck').dispatch('click');
    await checking.promise;
    const join=app.syncJoinAttempt;
    if(timing==='新检查中')await finishOld();
    assert.ok(join&&app.syncJoinAttempt===join&&app.syncBusy&&get('syncCheck').disabled);
    resume.resolve();
    await check;
    const compare=get('syncCompare');
    assert.ok(compare&&!compare.disabled);
    compare.focus();
    if(timing==='新证明')await finishOld();
    assert.ok(app.syncProof===b.proof&&app.syncSpaceInfo?.spaceId===b.first.spaceId&&!app.syncBusy&&!app.syncError);
    assert.ok(compare===get('syncCompare')&&document.activeElement===compare);
    assert.equal(checks,1);
    assert.equal(resets.length,phase==='派生'?0:1);
    assert.equal(reads,phase==='派生'?0:phase==='重读'?2:1);
    assert.equal(writes.length,0);
    assert.ok(require('node:util').isDeepStrictEqual(await db.readSync(),stopped));
});

test('同步弹窗双向循环焦点，嵌套弹窗独立处理，关闭后恢复入口',async()=>{
    const {app,document}=await conflictFixture();
    delete app.renderSyncDialog;
    const {button,overlay,other}=focusDialog(document);
    const close=overlay.querySelector('#syncClose');
    button.focus();
    await app.openSyncDialog();
    const last=document.activeElement;
    assert.notEqual(last,close);
    // 设备管理收起时，summary 是最后一个可聚焦节点。
    overlay.querySelectorAll=selector=>[close,...(selector.includes('summary')?[last]:[]),
        {disabled:true},{hidden:true},{getClientRects:()=>[]}];
    close.getClientRects=last.getClientRects=()=>[{}];
    const tab=(target,shiftKey)=>overlay.events.keydown({target,key:'Tab',shiftKey,preventDefault(){},stopPropagation(){}});
    tab(last,false);
    assert.equal(document.activeElement.id,'syncClose');
    tab(close,true);
    assert.equal(document.activeElement.id,last.id);
    other.focus();
    tab(other,false);
    assert.equal(document.activeElement.id,'other');
    close.focus();
    await app.closeSyncDialog();
    assert.equal(document.activeElement.id,'syncBtn');
});

for(const direction of ['cloud','local'])test('跨代回归 冲突裁决在本机写入排队期间断网 '+direction,async()=>{
    const {app,db,ordinary,sync}=await conflictFixture();
    app.v3=true;
    const write=db.writeSync.bind(db),gate=Promise.withResolvers(),entered=Promise.withResolvers();
    db.writeSync=async(...args)=>{entered.resolve();await gate.promise;return write(...args)};
    const before=app.syncConflict;
    const job=app.resolveSyncConflict(direction);
    await entered.promise;
    app.onSyncOffline();
    gate.resolve();
    await job;
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),sync);
    assert.equal(app.syncConflict,before);
    assert.ok(!app.syncVerified);
});

for(const phase of ['读取','写入'])test('跨代回归 导入预览'+phase+'期间失效不替换本机或建立比较',async()=>{
    const {app,db,ordinary,cloud}=await conflictFixture();
    const next={...app.syncConnection};
    delete next.comparison;
    const sync=await db.writeSync({connection:next,pending:null},3,1);
    Object.assign(app,{v3:true,syncStatus:'synced',syncConflict:null,syncPending:null,syncConnection:next,syncRecordRevision:sync.revision});
    const write=db.write.bind(db);
    app.fetchSyncCloud=async()=>{if(phase==='读取')app.onSyncOffline();return cloud;};
    db.write=async(...args)=>{if(phase==='写入')app.onSyncOffline();return write(...args);};
    const job=app.previewLocalChange(config('新导入'),3,'导入');
    if(phase==='读取')await assert.rejects(job,/网络已变化/);
    else {await job;assert.match(app.localError,/网络已变化/);}
    assert.deepEqual(await db.read(),ordinary);
    assert.deepEqual(await db.readSync(),sync);
    assert.ok(!app.syncConflict);
});

for(const mode of ['首次连接','采用云端','保留本机','正文相等','旧身份'])test('提交边界 事务完成通知前断网 '+mode,async()=>{
    const navigator={onLine:true};
    const f=await conflictFixture(async path=>Response.json(path.endsWith('/connect')?
        {...connection('new'),generation:1,revision:9}:f.cloud),Date,{navigator});
    const {app,db,cloud}=f;
    app.v3=true;
    if(mode==='首次连接')await disconnectedPage(f);
    if(['首次连接','正文相等'].includes(mode))cloud.config=structuredClone(app.config);
    let uploads=0;
    app.startSyncUpload=()=>{uploads++;};
    app.scheduleSyncUpload=()=>{uploads++;};
    const next={...connection('other'),generation:2};
    db.beforeComplete=transactionMode=>{
        if(transactionMode!=='readwrite')return;
        db.beforeComplete=null;
        navigator.onLine=false;
        app.onSyncOffline();
        if(mode==='旧身份')Object.assign(app,{syncConnection:next,syncConnEpoch:5,syncRecordRevision:10,syncConflict:null,syncStatus:'local'});
    };
    if(mode==='首次连接')await app.connectSyncSpace('compare');
    else await app.resolveSyncConflict(mode==='保留本机'?'local':'cloud');
    assert.ok(!app.syncVerified);
    assert.equal(uploads,0);
    if(mode==='旧身份'){
        assert.equal(app.syncConnection,next);
        assert.equal(app.syncRecordRevision,10);
        assert.equal(app.syncStatus,'local');
        assert.ok(!app.syncError);
        return;
    }
    const disk=await db.readSync(),ordinary=await db.read();
    assert.equal(app.syncRecordRevision,disk.revision);
    assert.equal(app.syncConnEpoch,disk.connEpoch);
    assert.deepEqual(structuredClone(app.syncConnection),disk.connection);
    assert.equal(app.localRevision,ordinary.revision);
    assert.deepEqual(app.config,ordinary.config);
    assert.ok(!app.localError&&!app.syncError&&!app.syncConflict&&!app.syncBusy);
    assert.equal(!!app.syncPending,mode==='保留本机');
    assert.deepEqual(structuredClone(app.syncPending),disk.pending);
    if(mode==='首次连接')assert.equal(app.syncState,'connected');
    navigator.onLine=true;
    await app.onSyncOnline();
    if(mode==='保留本机')assert.equal(uploads,1);
    else assert.ok(app.syncVerified);
    assert.deepEqual(await db.readSync(),disk);
});

for(const phase of ['排队','提交后','排队即复网'])test('提交边界 隔离 HTTP 409 确认'+phase+'断网可恢复且不重复上传',async t=>{
    const navigator={onLine:true};
    const f=await isolatedUsers(t,false,null,null,navigator);
    const {app,db,server,a,seed,writes}=f;
    app.v3=true;
    const {pending}=await prepareUpload78(f);
    const advanced=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.second.deviceToken},
        body:{revision:seed.revision,generation:seed.generation,operationId:crypto.randomUUID(),...pending.content}});
    assert.equal(advanced.status,200);
    const write=db.writeSync.bind(db);
    const interrupt=()=>{db.beforeComplete=null;navigator.onLine=false;app.onSyncOffline();};
    db.writeSync=async(patch,...args)=>{
        if(patch.pending===null&&patch.uploadedPayloadKey===pending.payloadKey){
            db.writeSync=write;
            if(phase==='提交后')db.beforeComplete=interrupt;
            else {
                interrupt();
                if(phase==='排队即复网'){
                    navigator.onLine=true;
                    await app.onSyncOnline();
                }
            }
        }
        return write(patch,...args);
    };
    await assert.doesNotReject(app.startSyncUpload());
    assert.equal(navigator.onLine,phase==='排队即复网');
    const disk=await db.readSync();
    assert.ok(!app.syncUploadInFlight&&!disk.claim);
    if(phase!=='排队即复网')assert.ok(!app.syncVerified);
    assert.equal(app.syncRecordRevision,disk.revision);
    assert.equal(disk.pending?.operationId,phase==='排队'?pending.operationId:undefined);
    assert.deepEqual(structuredClone(app.syncPending),disk.pending);
    if(phase==='排队')assert.equal(app.syncStatus,'pending');
    navigator.onLine=true;
    await app.onSyncOnline();
    assert.equal((await db.readSync()).pending,null);
    assert.ok(app.syncVerified);
    assert.deepEqual(writes.map(w=>w.status),[409]);
});

test('提交边界 首次连接复网早于完成通知，只有新读取能确认同步',async()=>{
    const navigator={onLine:true},gate=Promise.withResolvers(),started=Promise.withResolvers();
    let reads=0;
    const f=await disconnectedPage(await conflictFixture(async path=>{
        if(path.endsWith('/connect'))return Response.json({...connection('new'),generation:1,revision:9});
        if(++reads===2){started.resolve();await gate.promise;}
        return Response.json(f.cloud);
    },Date,{navigator}));
    const {app,db,cloud}=f;
    app.v3=true;
    cloud.config=structuredClone(app.config);
    db.beforeComplete=mode=>{
        if(mode!=='readwrite')return;
        db.beforeComplete=null;
        navigator.onLine=false;
        app.onSyncOffline();
        navigator.onLine=true;
        void app.onSyncOnline();
    };
    const job=app.connectSyncSpace('compare');
    try {
        await started.promise;
        assert.ok(!app.syncVerified);
        assert.equal(app.syncConnEpoch,(await db.readSync()).connEpoch);
    } finally {gate.resolve();await job;}
    assert.equal(reads,2);
    assert.ok(app.syncVerified);
    assert.equal((await db.readSync()).revision,5);
});

for (const themeStyle of ['prism', 'graphite']) test('N01 旧主题超额任务升级重开零重发，精简仅发一次 '+themeStyle, async t => {
    const {app,db,server,seed,a,read}=await isolatedUsers(t);
    const old=window.NavigationSchema.publicConfig({...config('旧配置'),themeStyle,
        categories:[{id:'c',name:'测试',bookmarks:[{id:'b',title:'超额',url:'https://example.test/'+'x'.repeat(3000)}]}]});
    const content={config:old,modules:app.localModulePayload()};
    const operationId=crypto.randomUUID();
    const rejected=await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+a.first.deviceToken},
        body:{...content,operationId,generation:seed.generation,revision:seed.revision}});
    assert.equal(rejected.status,503);
    assert.equal((await rejected.json()).code,'space_quota_exceeded');
    // 旧写入器留下的原文，不能经新版 write 提前转换主题。
    const ordinary=await db.read();
    const tx=(await db.open()).transaction('navigation','readwrite');
    await new Promise((resolve,reject)=>{
        tx.oncomplete=resolve;tx.onabort=reject;
        const store=tx.objectStore('navigation');
        store.get('ordinary').onsuccess=()=>store.put({...ordinary,config:old},'ordinary');
    });
    const pending={operationId,owner:app.syncTaskOwner(),content,payloadKey:app.syncPayloadKey(content),
        baseRevision:seed.revision,createdAt:Date.now(),quotaRejected:true};
    await db.writeSync({pending},app.syncRecordRevision,app.syncConnEpoch);
    let started;
    const {page,requests}=await freshSyncPage(db,server,null,instance=>{
        const start=instance.startSyncUpload.bind(instance);
        instance.startSyncUpload=()=>started=start();
    });
    await started;
    assert.equal(page.config.themeStyle,'classic');
    for(let i=0;i<3;i++){
        await page.syncPullCheck();
        await page.uploadOnce();
    }
    assert.equal(requests.filter(([,method])=>method==='POST').length,0);
    assert.equal(page.syncStatus,'failed');
    assert.deepEqual((await db.readSync()).pending,structuredClone(pending));
    assert.equal(await page.ensureSyncPending(),null);
    assert.deepEqual(await (await read(a.second)).json(),seed);
    const modules=page.localModulePayload();
    page.localModulePayload=()=>({...modules,enabled:['edited']});
    assert.equal(page.syncQuotaBlocked(),false);
    delete page.localModulePayload;
    page.config.theme='dark';
    assert.equal(page.syncQuotaBlocked(),false);
    page.config.theme='auto';
    assert.equal(page.syncQuotaBlocked(),true);
    page.config.categories=[];
    assert.ok(await page.saveLocalNavigation(),page.localError);
    assert.notEqual((await page.ensureSyncPending()).operationId,operationId);
    await page.uploadOnce();
    assert.equal(requests.filter(([,method])=>method==='POST').length,1);
    assert.equal((await db.readSync()).pending,null);
    const saved=await (await read(a.second)).json();
    assert.equal(saved.revision,seed.revision+1);
    assert.deepEqual(saved.config,structuredClone(page.config));
});

test('V3 默认副本短等后丢弃迟到结果，下次允许完整刷新',async()=>{
    const db=fixture(),remote=Promise.withResolvers(),store=new Map();
    const localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
    const cached=await visit(db,config('旧缓存'));
    let timeout,delay;
    const env={localStorage,setTimeout(fn,ms){timeout=fn;delay=ms;return 1;},clearTimeout(){}};
    const pending=visit(db,remote.promise,{v3:true},env);
    await new Promise(r=>setImmediate(r));
    assert.ok(delay>0&&delay<=200);
    timeout();
    assert.deepEqual(await pending,cached);
    remote.resolve(config('迟到'));
    await new Promise(r=>setImmediate(r));
    assert.deepEqual((await db.read()).config,cached);
    assert.deepEqual(await visit(db,config('更新'),{v3:true},env),config('更新'));
    assert.equal(delay,3000);
    await visit(db,config('更新'),{v3:true},env);
    assert.ok(delay<=200);
});

for (const mode of ['不变','变化','取消','复核失败','本机并发'])
test('044 恢复前复核站点 '+mode,async()=>{
    let count=0;
    const previews=[];
    const f=await disconnectedPage(await conflictFixture(async url=>{
        assert.equal(url,'/api/config');
        count++;
        if(count===2 && mode==='复核失败')throw Error('断网');
        if(count===2 && mode==='本机并发')await f.db.write(config('并发'),3);
        return Response.json(config(count===1 || mode==='不变' ? '乙':'丙'));
    }));
    const {app,db,ordinary}=f;
    app.v3=true;
    app.showUiDialog=async({preview})=>{
        previews.push(preview.searchEngines[0].name);
        return mode!=='取消'||previews.length===1;
    };
    await app.resetLocalNavigation();
    const changed=['变化','取消'].includes(mode);
    assert.equal(count,mode==='变化'?3:2);
    const record=await db.read();
    if(mode==='本机并发'){
        assert.deepEqual(record.config,config('并发'));
        assert.deepEqual(record.checkpoint,ordinary.checkpoint);
        return;
    }
    assert.deepEqual(previews,changed?['乙','丙']:['乙']);
    if(['取消','复核失败'].includes(mode))return assert.deepEqual(record,ordinary);
    assert.deepEqual(record.config,config(changed?'丙':'乙'));
    assert.deepEqual(record.checkpoint.config,ordinary.config);
});

for(const trigger of ['poll','manual','读取失败'])
test('055 同库其他页确认待发后重新核对 '+trigger,async()=>{
    const methods=[];
    const {app,db,sync,cloud,ordinary}=await conflictFixture(async(url,options)=>{
        methods.push(options.method||'GET');
        if(trigger==='读取失败')throw Error('断网');
        return Response.json(cloud);
    });
    const base=await db.writeSync({connection:{...sync.connection,comparison:null}},3,1);
    app.applySyncRecord(base);
    Object.assign(app,{v3:true,syncConflict:null,syncStatus:'syncing',scheduleSyncUpload(){assert.fail('重复调度')}});
    cloud.config=app.config;
    const disk=await db.writeSync({connection:{...base.connection,revision:9},pending:null,
        uploadedPayloadKey:app.syncPayloadKey(),lastSuccessAt:Date.now()},4,1);
    if(trigger==='poll')await app.onSyncOnline('poll');
    else await app.runManualSync();
    assert.deepEqual(methods,['GET']);
    assert.deepEqual(await db.readSync(),disk);
    assert.deepEqual(await db.read(),ordinary);
    if(trigger==='读取失败'){
        assert.equal(app.syncStatus,'failed');
        assert.ok(!app.syncVerified);
        return;
    }
    assert.equal(app.syncStatus,'synced');
    assert.equal(app.syncPending,null);
    assert.equal(app.syncConnection.revision,9);
    assert.equal(app.syncVerified.connection,app.syncConnection);
});

for(const reason of ['新编辑','暂停','冲突','待发未清','上传在途','本机错误'])
test('055 同库通知保留 '+reason,async()=>{
    let requests=0;
    const {app,db,sync,ordinary}=await conflictFixture(async()=>{requests++;throw Error("不应联网");});
    const base=await db.writeSync({connection:{...sync.connection,comparison:null}},3,1);
    app.applySyncRecord(base);
    Object.assign(app,{v3:true,syncConflict:null,syncStatus:'pending'});
    const disk=await db.writeSync({connection:{...base.connection,revision:9},pending:reason==='待发未清'?base.pending:null,
        uploadedPayloadKey:app.syncPayloadKey()},4,1);
    if(reason==='新编辑')app.config=config('新编辑');
    if(reason==='暂停')await db.writeSync({connection:{...disk.connection,personalPaused:true}},5,1);
    if(reason==='冲突')app.syncConflict={local:app.syncPayload()};
    if(reason==='上传在途')app.syncUploadInFlight=app.syncContextSnapshot();
    if(reason==='本机错误')app.localError='未保存';
    const before=await db.readSync();
    await app.onSyncOnline('peer');
    app.stopSyncTimers();
    assert.equal(requests,0);
    assert.deepEqual(await db.readSync(),before);
    assert.deepEqual(await db.read(),ordinary);
    assert.ok(!app.syncVerified);
    if(reason==='暂停')assert.equal(app.syncStatus,'paused');
    else assert.equal(app.syncPending.operationId,base.pending.operationId);
    if(reason==='新编辑')assert.deepEqual(app.config,config('新编辑'));
    if(reason==='冲突')assert.ok(app.syncConflict);
    if(reason==='本机错误')assert.equal(app.localError,'未保存');
});

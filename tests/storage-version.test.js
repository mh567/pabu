'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const schema = require('../public/navigation-schema');
const source = path => fs.readFileSync(path, 'utf8');
const legacy = 'tests/fixtures/local-navigation-7064d2a.js';
const writer = 'public/local-navigation.js';
const tick = () => new Promise(resolve => setImmediate(resolve));
const config = name => ({theme:'auto',showBookmarkIcons:false,searchEngine:'g',
    searchEngines:[{id:'g',name,url:'https://example.test/?q='}],categories:[]});
const point = (direction,name) => ({direction,config:config(name),savedAt:123456});
const key = JSON.stringify;
function sample() {
    return new Map([
        [key('ordinary'),{schemaVersion:1,revision:4,config:config('A'),previous:config('撤销'),
            checkpoint:point('local','原稿'),siteDefault:false}],
        [key('sync'),{schemaVersion:1,revision:8,connEpoch:6,connection:{spaceId:'A',generation:3,
            deviceToken:'synthetic',revision:5,comparison:{config:config('云端'),revision:6,modules:{}}},
            recovery:point('local','本机'),otherRecovery:point('cloud','云端'),lastSuccessAt:42,
            uploadedPayloadKey:'base',claim:{id:'other',at:123},
            pending:{operationId:'pending',payloadKey:'original',createdAt:120,baseRevision:5,
                content:{config:config('待发'),modules:{}}}}],
        ...['B','C'].map(id=>[key(['recovery',id]),{recent:point('cloud',id),other:point('local',id)}])
    ]);
}

// 只模拟版本队列和事务边界。读写、归属、恢复点处理均运行实际脚本。
function database(version=1) {
    const connections=new Set();
    const state={version,records:sample(),opens:0};
    function transaction(commit,rollback) {
        const copy=structuredClone(state.records);
        let pending=0,aborted=false,ordinaryWrite=false;
        const tx={abort(){aborted=true;rollback?.();tx.onabort?.();},objectStore:()=>store};
        function schedule(fn) {
            pending++;
            queueMicrotask(()=>{
                if(aborted)return;
                fn();
                if(--pending || aborted)return;
                if(commit && state.fail){tx.error=new DOMException('quota','QuotaExceededError');tx.abort();return;}
                const finish=()=>{state.records=copy;commit?.();tx.oncomplete?.();};
                if (ordinaryWrite && state.holdWrite) return state.holdWrite(finish,()=>tx.abort());
                finish();
            });
        }
        const store={
            get(k){const req={};schedule(()=>{req.result=structuredClone(copy.get(key(k)));req.onsuccess?.({target:req});});return req;},
            put(v,k){
                if(state.failPut) throw new DOMException('quota','QuotaExceededError');
                if(k==='ordinary') ordinaryWrite=true;
                copy.set(key(k),structuredClone(v));
            },
            delete(k){copy.delete(key(k));},
            openCursor(){
                const req={},it=copy.entries();
                const next=()=>schedule(()=>{
                    const row=it.next().value;
                    req.result=row?{key:JSON.parse(row[0]),value:structuredClone(row[1]),continue:next}:null;
                    req.onsuccess({target:req});
                });
                next();return req;
            }
        };
        schedule(()=>{});
        return tx;
    }
    state.open=(name,target=state.version)=>{
        assert.equal(name,'pabu-personal');state.opens++;
        const req={};
        const fail=e=>{req.error=e;req.onerror?.();};
        const start=()=>{
            if(target<state.version)return fail(new DOMException('old','VersionError'));
            if(target>state.version){
                for(const db of connections)db.onversionchange?.({newVersion:target});
                if(connections.size){state.resume=start;req.onblocked?.();return;}
            }
            const db=req.result={version:target,close(){connections.delete(db);},
                createObjectStore(){assert.equal(state.version,0);},
                transaction(){assert.ok(connections.has(db));return transaction();}};
            const finish=()=>{state.version=target;connections.add(db);req.onsuccess();};
            if(target===state.version)return finish();
            req.transaction=transaction(finish,()=>fail(req.transaction.error||new DOMException('abort','AbortError')));
            req.onupgradeneeded?.({oldVersion:state.version,target:req});
        };
        queueMicrotask(start);return req;
    };
    return state;
}
function client(db,path=writer,options={}) {
    const window={NavigationSchema:schema};
    vm.runInNewContext(source(path),{window,indexedDB:db,structuredClone});
    return new window.LocalNavigation({version:2,...options});
}
for(const action of ['ordinary','sync'])test('旧脚本再次写入被隔离 '+action,async t=>{
    const db=database(),old=client(db,legacy);
    await old.read();
    const modern=client(db);
    const before=structuredClone(db.records);
    assert.deepEqual(structuredClone(await modern.read()),before.get(key('ordinary')));
    assert.deepEqual(structuredClone(await modern.readSync()),before.get(key('sync')));
    const result=await Promise.allSettled([action==='ordinary'?old.write(config('旧页'),4):old.writeSync({claim:null},8,6)]);
    t.diagnostic(JSON.stringify({version:db.version,status:result[0].status,
        checkpoint:!!db.records.get(key('ordinary')).checkpoint,otherRecovery:!!db.records.get(key('sync')).otherRecovery}));
    assert.equal(result[0].reason?.name,'VersionError');
    assert.deepEqual(db.records,before);
    await modern.write(config('新页'),4);
    assert.deepEqual((await modern.read()).checkpoint,before.get(key('ordinary')).checkpoint);
    assert.deepEqual(db.records.get(key('sync')),before.get(key('sync')));
});

test('旧连接阻塞时只等待一次，保留来源，解除后自动继续',async()=>{
    const db=database(),events=[];
    db.records.clear();
    db.records.set(key('ordinary'),{schemaVersion:1,revision:1,siteDefault:true,config:config('站点')});
    const held=await new Promise(resolve=>{const req=db.open('pabu-personal',1);req.onsuccess=()=>resolve(req.result);});
    const local=client(db,writer,{onBlocked:()=>events.push('等待')});
    const before=structuredClone(db.records);
    const reads=Promise.allSettled([local.read(),local.readSync()]);
    await tick();
    assert.deepEqual(events,['等待']);assert.equal(db.opens,2);
    assert.deepEqual(db.records,before);assert.equal(db.version,1);
    held.close();db.resume();
    const [ordinary,sync]=await reads;
    assert.equal(ordinary.value.siteDefault,true);assert.equal(sync.status,'fulfilled');
    assert.equal(db.version,2);assert.deepEqual(db.records,before);
});

test('配额中止后保留旧库，原实例可重试并按空间恢复双向副本',async()=>{
    const db=database(),local=client(db),before=structuredClone(db.records);
    db.fail=true;
    await assert.rejects(local.read(),{name:'QuotaExceededError'});
    assert.equal(db.version,1);assert.deepEqual(db.records,before);
    db.fail=false;
    await local.read();assert.equal(db.version,2);assert.deepEqual(db.records,before);
    for(const [i,id] of ['B','C','A'].entries()){
        const result=await local.writeSync({connection:{spaceId:id,deviceToken:'new'+i},connEpoch:7+i},8+i,6+i);
        const archive=before.get(key(['recovery',id]));
        assert.deepEqual(result.recovery,archive?.recent||before.get(key('sync')).recovery);
        assert.deepEqual(result.otherRecovery,archive?.other||before.get(key('sync')).otherRecovery);
        assert.equal(result.pending,null);
    }
});
for(const version of [1,2])for(const type of ['ordinary','sync','archive','pending'])test('未知记录保护 '+version+type,async()=>{
    const db=database(version),local=client(db);
    if(type==='archive')db.records.get(key(['recovery','B'])).recent.direction='future';
    else if(type==='pending')delete db.records.get(key('sync')).pending.operationId;
    else db.records.get(key(type)).future=true;
    const before=structuredClone(db.records);
    await assert.rejects(local.write(config('新页'),4),/保留/);
    assert.deepEqual(db.records,before);assert.equal(db.version,version);
});
test('首次建库与更高版本隔离，旧调用方缺少版本约定时拒绝打开',async()=>{
    const db=database(0);db.records.clear();
    const local=client(db);
    await local.write(config('首次'),0);
    assert.equal(db.version,2);
    const before=structuredClone(db.records);
    await assert.rejects(client(db,writer,{version:undefined}).read(),/版本/);
    db.version=3;
    await assert.rejects(client(db).read(),{name:'VersionError'});
    assert.deepEqual(db.records,before);
});

function page(db,script=writer,appFile='public/app.js') {
    const loader={className:'loader',textContent:''};
    const document={readyState:'loading',querySelector:id=>id==='#loader'?loader:null,addEventListener(){}};
    const window={NavigationSchema:schema};
    const ctx={window,indexedDB:db,document,structuredClone,crypto,TextEncoder,AbortController,setTimeout,clearTimeout,
        fetch:async()=>{throw Error('offline');}};
    vm.runInNewContext(source(script),ctx);
    vm.runInNewContext(source(appFile).replace('    let app;', '    window.API=API; window.App=App; let app;'),ctx);
    const calls=[];
    const app=Object.assign(Object.create(window.App.prototype),{
        updateLocalBackup(){},waitForSession(){},bindSyncChannel(){},markSyncEntry(){},
        setSyncState(){},setSyncStatus(status){this.syncStatus=status;},stopSyncTimers(){calls.push('stop');},
        startSyncUpload(){calls.push('upload');},scheduleSyncUpload(){calls.push('schedule');},
        startSyncPolling(){calls.push('poll');},setLocalStatus(value){calls.push(value);},
        syncPayload(){return {config:this.config,modules:{}};}
    });
    return {app,loader,calls,window,ctx};
}
test('断网启动恢复比较，零自动上传，后续版本接管时保护输入并暂停',async()=>{
    const db=database(),{app,calls}=page(db);
    await app.loadLocalNavigation();
    await app.loadSyncState();
    assert.equal(app.syncStatus,'conflict');
    assert.equal(app.syncConflict.baseRevision,6);
    assert.equal(app.syncPending.operationId,'pending');
    assert.deepEqual(calls,['poll']);
    app.config=config('草稿');app.editLayout=true;
    const before=structuredClone(db.records);
    await new Promise(resolve=>{const req=db.open('pabu-personal',3);req.onsuccess=resolve;});
    assert.equal(app.canRunOrdinarySync(),false);
    assert.ok(calls.includes('stop'));
    assert.deepEqual(app.config,config('草稿'));
    assert.deepEqual(db.records,before);
});
test('旧脚本混用拒绝加载，首次失败禁止站点替代和同步，原页重试恢复',async()=>{
    const db=database(),before=structuredClone(db.records);
    const wrong=page(db,legacy);
    await assert.rejects(wrong.app.loadLocalNavigation(),/版本/);
    assert.equal(db.opens,0);
    const {app,window}=page(db);
    db.fail=true;
    window.__navPabuConfigPromise=Promise.resolve(config('远端'));
    await assert.rejects(app.loadLocalNavigation(),/quota/);
    assert.equal(app.canRunOrdinarySync(),false);
    assert.equal(app.config,undefined);
    assert.deepEqual(db.records,before);
    db.fail=false;
    await app.loadLocalNavigation();
    assert.equal(app.canRunOrdinarySync(),true);
    assert.deepEqual(app.config,config('A'));
});
test('等待旧连接时展示提示，断网解除阻塞后恢复本机',async()=>{
    const db=database(),{app,loader}=page(db);
    const held=await new Promise(resolve=>{const req=db.open('pabu-personal',1);req.onsuccess=()=>resolve(req.result);});
    const task=app.loadLocalNavigation().catch(e=>e);
    await tick();
    assert.match(loader.textContent,/旧标签/);
    assert.equal(app.canRunOrdinarySync(),false);
    held.close();db.resume();await task;
    assert.deepEqual(app.config,config('A'));
});

test('入口资源缺失时离线只读导出普通导航，禁止同步凭据进入备份或创建新库',async()=>{
    const html=source('public/index.html');
    const script=html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/);
    assert.ok(script);
    for(const version of [0,1,2,3]){
        const db=database(version),before=structuredClone(db.records);
        const nodes=[],loader={append:n=>nodes.push(n)};
        const document={createElement:()=>({}),querySelector:()=>loader,addEventListener(){}};
        const window={NavigationSchema:schema};
        let payload;
        vm.runInNewContext(script[1],{window,document,indexedDB:db,Blob,
            URL:{createObjectURL(blob){payload=blob;return 'blob:test';},revokeObjectURL(){}},addEventListener(){}});
        window.offerLocalExport(loader);
        await tick();
        if(version===1||version===2){
            assert.equal(nodes.at(-1).download,'pabu-navigation.json');
            assert.deepEqual(JSON.parse(await payload.text()),{schemaVersion:1,config:config('A')});
        }else assert.equal(payload,undefined);
        assert.equal(db.version,version);
        assert.deepEqual(db.records,before);
    }
});

const core = ['navigation-schema.js','share-code.js','local-navigation.js','app.js'];
const integrity = data=>'sha384-'+require('node:crypto').createHash('sha384').update(data).digest('base64');
function shell(root='public',broken=false){
    const url=new URL('https://pabu.test/sw.js'),listeners={},saved=new Map(),deleted=[];
    let active=false;
    const cache={
        async addAll(entries){
            const staged=new Map();
            for(const entry of entries){
                const path=new URL(entry.url||entry,url).pathname;
                const bytes=fs.readFileSync(root+(path==='/'?'/index.html':path));
                if(['/','/index.html',...core.map(x=>'/core/'+x)].includes(path)){
                    assert.equal(entry.integrity,integrity(bytes),path);
                    if(broken&&path==='/core/app.js')throw Error('资源切换中');
                }
                staged.set(entry.url||new URL(entry,url).href,new Response(bytes));
            }
            for(const pair of staged)saved.set(...pair);
        },
        put:async (req,response)=>saved.set(req.url,response),
        match:async req=>saved.get(req.url)?.clone()
    };
    const caches={open:async()=>cache,keys:async()=>['pabu-v53','pabu-bookmark-icons-v1','unrelated'],
        delete:async name=>deleted.push(name),match:async(req,opts)=>opts?.cacheName?cache.match(req):new Response('过期')};
    vm.runInNewContext(source(root+'/sw.js'),{URL,Request,Response,crypto,btoa,caches,fetch:async()=>{throw Error('offline');},
        self:{location:url,clients:{claim(){}},skipWaiting(){active=true;},addEventListener:(k,v)=>listeners[k]=v}});
    const run=(name,data)=>new Promise(resolve=>listeners[name]({data,waitUntil:resolve}));
    function read(path){
        let result;
        listeners.fetch({request:new Request(new URL(path,url)),respondWith:p=>{result=p;}});
        return result;
    }
    return {run,read,saved,deleted,active:()=>active};
}
test('缓存安装不完整时拒绝接管，完整后离线命中同一版本且隔离其他缓存',async()=>{
    const broken=shell('public',true);
    await assert.rejects(broken.run('install'),/资源切换中/);
    assert.equal(broken.active(),false);assert.equal(broken.saved.size,0);
    const sw=shell();
    await sw.run('install');await sw.run('activate');
    assert.equal(sw.active(),true);assert.deepEqual(sw.deleted,[]);
    const html=await (await sw.read('/')).text();
    assert.equal(html,source('public/index.html'));
    for(const name of core){
        const path='core/'+name+'?v=406';
        const bytes=source('public/core/'+name);
        assert.ok(html.includes(JSON.stringify({src:path,integrity:integrity(bytes)})));
        assert.equal(await (await sw.read(path)).text(),bytes);
    }
    for(const path of ['/api/sync/config','/app.js?v=53','/app.js?v=54','/app.js?v=55','/app.js?v=56','/app.js?v=57','/app.js?v=61','/app.js?v=62','/core/app.js?v=66','/core/app.js?v=67','/core/app.js?v=71','/core/app.js?v=72','/local-navigation.js?other'])assert.equal(sw.read(path),undefined);
});

test('首页核心资源部分缺失时启动前停止，交给离线导出入口',()=>{
    for(const missing of ['NavigationSchema','LocalNavigation','ShareCode']){
        const window={NavigationSchema:schema,LocalNavigation:{version:2},ShareCode:{}};
        delete window[missing];
        let started=false;
        const document={currentScript:{hasAttribute:()=>false},readyState:'loading',
            addEventListener:name=>{if(name==='DOMContentLoaded')started=true;}};
        vm.runInNewContext(source('public/app.js'),{document,window});
        assert.equal(started,false,missing);
    }
});

test('独立回退包支持离线浏览与导出，后台保留，v1 与 v2 数据均原样保留',async t=>{
    const root=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'pabu-safe-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const dir=root+'/public';
    const pin=require('../scripts/storage-shell.cjs');
    assert.equal(typeof pin.rollback,'function');
    pin.rollback(dir);
    assert.throws(()=>pin.rollback(dir));
    const sw=shell(dir);
    await sw.run('install');await sw.run('activate');
    assert.equal(sw.deleted.includes('pabu-v54'),false);
    assert.equal(sw.deleted.includes('pabu-v56'),false);
    const html=await (await sw.read('/')).text();
    assert.ok(html.includes('data-storage-readonly'));
    const app=await (await sw.read('/core/app.js?v=406-safe')).text();
    for(const version of [1,2]){
        const db=database(version),nodes=[],events={};
        db.records.get(key('ordinary')).config.categories=[{id:'a',name:'个人',bookmarks:[
            {id:'b',title:'测试',url:'https://example.test/bookmark'}]}];
        const before=structuredClone(db.records);
        const loader={append:n=>nodes.push(n)};
        const document={currentScript:{hasAttribute:()=>false},readyState:'loading',
            documentElement:{dataset:{storageReadonly:''},classList:{contains:()=>false}},
            createElement:()=>({}),querySelector:()=>loader,addEventListener:(name,fn)=>{events[name]=fn;}};
        const window={LocalNavigation:{version:2},ShareCode:{},NavigationSchema:schema};
        const ctx=vm.createContext({isAdminPage:false,document,window,Blob,indexedDB:db,
            navigator:{},URL:class extends URL{static createObjectURL(){return 'blob:test';}}});
        vm.runInContext(html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1],ctx);
        const rescue=events.DOMContentLoaded;
        vm.runInContext(app,ctx);
        assert.equal(events.DOMContentLoaded,rescue);
        await rescue();await tick();
        assert.match(loader.textContent,/只读/);
        assert.ok(nodes.some(n=>n.href==='https://example.test/bookmark'));
        assert.ok(nodes.some(n=>n.download==='pabu-navigation.json'));
        assert.equal(db.version,version);assert.deepEqual(db.records,before);
        assert.equal(window.app,undefined);
    }
    assert.equal(source(dir+'/admin.js'),source('public/admin.js'));
});

test('隔离 HTTP 核对首页完整性及迁移前已提交的任务，暂停、继续和失效凭据',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const manifest=JSON.parse(source('public/sw.js').match(/const SHELL = (\{[^;]*\});/)[1]);
    for(const [url,hash] of Object.entries(manifest)){
        const response=await server.request(url);
        assert.equal(response.status,200);
        assert.equal(integrity(Buffer.from(await response.arrayBuffer())),hash,url);
    }
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const admin=(route,body)=>server.request('/api/admin/'+route,{cookie,body});
    const invite=(await (await admin('sync-invites',{})).json()).invite;
    const proof=crypto.randomUUID().replaceAll('-','').repeat(2);
    const body={proof,inviteCode:invite.code,operationId:'create-compat',config:config('初始'),modules:{}};
    const material=await (await server.request('/api/sync/space/create',{body})).json();
    const second=await (await server.request('/api/sync/space/connect',{body:{proof,operationId:'second-device'}})).json();
    const db=database(),sync=db.records.get(key('sync'));
    sync.connection={spaceId:material.spaceId,deviceToken:material.deviceToken,generation:material.generation,revision:1};
    sync.pending.baseRevision=1;sync.pending.createdAt=Date.now();
    sync.pending.payloadKey=JSON.stringify(sync.pending.content);
    const call=(record,route='config',body)=>server.request('/api/sync/'+route,{
        headers:{Authorization:'Bearer '+record.deviceToken},body});
    const send=({connection,pending})=>call(connection,'config',{revision:pending.baseRevision,
        generation:connection.generation,operationId:pending.operationId,...pending.content});
    const original=await send(sync);
    assert.equal(original.status,200);
    const saved=await original.json();
    const before=structuredClone(db.records),local=client(db);
    await local.read();
    const migrated=await local.readSync();
    assert.deepEqual(migrated.pending,sync.pending);
    assert.equal((await admin('sync-settings',{syncPaused:true})).status,200);
    assert.equal((await send(migrated)).status,503);
    assert.equal((await admin('sync-settings',{syncPaused:false})).status,200);
    assert.deepEqual(await (await send(migrated)).json(),saved);
    const cloud=await (await call(second)).json();
    assert.equal(cloud.revision,2);
    assert.deepEqual(cloud.config,sync.pending.content.config);
    assert.equal((await call(migrated.connection,'device/revoke',{})).status,200);
    assert.equal((await send(migrated)).status,401);
    assert.equal((await (await call(second)).json()).revision,2);
    assert.deepEqual(db.records,before);
});

test('离线脚本缺失时同名 DOM 节点无法冒充已启动应用，后台零读取',async()=>{
    for(const admin of [true,false]){
        const db=database(),events={},nodes=[];
        const loader={append:n=>nodes.push(n)};
        const window={app:{id:'app',hidden:true},NavigationSchema:schema};
        const document={documentElement:{dataset:{}},querySelector:()=>loader,createElement:()=>({}),
            addEventListener:(name,fn)=>{events[name]=fn;}};
        const rescue=source('public/index.html').match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1];
        vm.runInNewContext(rescue,{window,document,Blob,isAdminPage:admin,navigator:{},indexedDB:db,
            URL:{createObjectURL(){return 'blob:test';}}});
        await events.DOMContentLoaded();await tick();
        assert.equal(db.opens,admin?0:1);
        assert.equal(nodes.filter(n=>n.download).length,admin?0:1);
        assert.equal(db.version,1);
    }
});

for(const kind of ['ordinary','sync'])test('已打开连接遇到同版本未知顶层字段时保留原记录 '+kind,async()=>{
    const db=database(2),local=client(db);
    await local.read();
    db.records.get(key(kind)).future={important:true};
    const before=structuredClone(db.records);
    await assert.rejects(kind==='sync'?local.writeSync({claim:null},8,6):local.write(config('编辑'),4),/保留/);
    assert.deepEqual(db.records,before);
});

test('旧页先成功保存，新页迁移并写入后，旧页再次编辑和同步均无法覆盖',async()=>{
    const db=database(0);db.records.clear();
    const old=client(db,legacy);
    await old.write(config('首次'),0);
    await old.write(config('旧页最后保存'),1);
    const {connection,pending,recovery}=sample().get(key('sync'));
    await old.writeSync({connection,pending,recovery,connEpoch:6},0,0);
    const before=structuredClone(db.records);
    const current=client(db);
    assert.deepEqual((await current.read()).previous,config('首次'));
    assert.deepEqual(db.records,before);
    await current.write(config('新版'),2);
    await current.writeSync({recovery:point('cloud','第二方向')},1,6);
    const latest=structuredClone(db.records);
    for(const stale of [old,client(db,legacy)]){
        await assert.rejects(stale.write(config('迟到'),3),{name:'VersionError'});
        await assert.rejects(stale.writeSync({pending:null},2,6),{name:'VersionError'});
    }
    assert.deepEqual(db.records,latest);
    assert.deepEqual((await current.read()).previous,config('旧页最后保存'));
    assert.deepEqual((await current.readSync()).otherRecovery,recovery);
    assert.deepEqual((await current.readSync()).pending,pending);
});

test('已打开连接切回另一空间时校验归档再决定是否迁入',async()=>{
    const db=database(2),local=client(db);
    await local.read();
    db.records.get(key(['recovery','C'])).future={important:true};
    const before=structuredClone(db.records);
    await assert.rejects(local.writeSync({connection:{spaceId:'C',deviceToken:'other'},connEpoch:7},8,6),/保留/);
    assert.deepEqual(db.records,before);
});

async function manualSync() {
    const db=database(),{app,ctx,window}=page(db),requests=[],success=[];
    await app.loadLocalNavigation();
    await app.loadSyncState();
    Object.assign(ctx,{navigator:{onLine:true},AbortController});
    ctx.document.getElementById=()=>({value:'synthetic'});
    Object.assign(app,{renderSyncDialog(){},showToast(...args){success.push(args);},notifySyncPeers(){},
        validateSyncPassphrase:()=>({ok:true}),deriveSyncProof:async()=>'proof',syncProof:'proof'});
    const retire=()=>new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
    window.API.post=async url=>{requests.push(url);throw Error('offline');};
    return {app,db,requests,success,retire,api:window.API};
}
for(const method of ['createSyncSpace','connectSyncSpace','confirmResetDevices','confirmStopSync']){
    test('B0901 退役后禁止 '+method,async()=>{
        const {app,db,requests,success,retire}=await manualSync();
        const before=structuredClone(db.records);
        app.config=config('待导出');
        await retire();
        await app[method]();
        assert.deepEqual(requests,[]);
        assert.deepEqual(success,[]);
        assert.deepEqual(db.records,before);
        assert.deepEqual(app.config,config('待导出'));
        assert.equal(app.syncPending.operationId,'pending');
        assert.match(app.localError,/导出/);
    });
}
test('B0901 证明派生时退役',async()=>{
    const {app,requests,retire}=await manualSync();
    app.deriveSyncProof=async()=>{await retire();return 'proof';};
    await app.confirmResetDevices();
    assert.deepEqual(requests,[]);
});
for(const method of ['createSyncSpace','connectSyncSpace','confirmResetDevices']){
    test('B0901 在途响应禁止迟到接入 '+method,async()=>{
        const {app,api,retire,success}=await manualSync();
        const calls=[];
        api.post=async url=>{calls.push(url);await retire();return {deviceToken:'late'};};
        api.get=async()=>{calls.push('read');};
        app.finishSyncConnection=async()=>calls.push('adopt');
        await app[method]();
        assert.equal(calls.length,1);
        assert.deepEqual(success,[]);
    });
}
test('B0901 本机断开持久化失败禁止撤销与成功提示',async()=>{
    const {app,requests,success}=await manualSync();
    app.writeSyncWithEpochRetry=async()=>{throw Error('quota');};
    await app.confirmStopSync();
    assert.deepEqual(requests,[]);
    assert.deepEqual(success,[]);
});

test('B0901save 事务回调前退役不接入迟到授权',async()=>{
    const {app,retire}=await manualSync();
    const old=app.syncConnection;
    app.localStore.writeSync=async patch=>{
        await retire();
        return {...patch,revision:9};
    };
    await app.finishSyncConnection({spaceId:'late',deviceToken:'late',generation:4,revision:1},'local');
    assert.equal(app.syncConnection,old);
});

const historicalFiles=new Map();
function historicAsset(path){
    if(!historicalFiles.has(path)){
        historicalFiles.set(path,require('node:child_process').execFileSync('git',
            ['show','7064d2a:public'+path]));
    }
    return historicalFiles.get(path);
}
function transition(unpack=true){
    const origin=new URL('https://pabu.test/sw.js'),stores=new Map();
    const href=req=>new URL(req.url||req,origin).href;
    const net={root:'public',online:true,bad:'',posts:0,requests:[],http:new Map()};
    async function fetch(req){
        const {pathname}=new URL(href(req));
        net.requests.push({pathname,cache:req.cache,integrity:req.integrity});
        if(req.method==='POST')net.posts++;
        if(req.cache==='force-cache' && net.http.has(href(req))){
            const bytes=net.http.get(href(req));
            if(req.integrity!==integrity(bytes))throw new TypeError('integrity');
            return new Response(bytes);
        }
        if(!net.online || pathname===net.bad)throw Error('offline');
        const asset=pathname==='/'?'/index.html':pathname;
        const data=net.legacy?historicAsset(asset):fs.readFileSync(net.root+asset);
        if(req.integrity && integrity(data)!==req.integrity)throw Error('integrity');
        return new Response(data);
    }
    const caches={
        keys:async()=>[...stores.keys()],delete:async name=>stores.delete(name),has:async name=>stores.has(name),
        async open(name){
            if(!stores.has(name))stores.set(name,new Map());
            const store=stores.get(name);
            return {
                async addAll(items){
                    if(net.interrupt)await net.interrupt();
                    const staged=await Promise.all(items.map(async req=>[href(req),await fetch(req)]));
                    if(net.quota)throw new DOMException('quota','QuotaExceededError');
                    for(const pair of staged)store.set(...pair);
                },
                match:async req=>store.get(href(req))?.clone(),
                delete:async req=>store.delete(href(req)),
                put:async(req,res)=>{
                    if(href(req)===net.rejectPut){
                        net.rejectedPuts=(net.rejectedPuts??0)+1;
                        throw new DOMException('put failed','QuotaExceededError');
                    }
                    store.set(href(req),res);
                }
            };
        },
        async match(req,options){
            for(const [name,store] of stores){
                if(options?.cacheName && options.cacheName!==name)continue;
                if(store.has(href(req)))return store.get(href(req)).clone();
            }
        }
    };
    function worker(file){
        const handlers={},state={};
        vm.runInNewContext(source(file),{caches,fetch,Request,Response,URL,crypto,btoa,atob,DecompressionStream:unpack?DecompressionStream:undefined,
            self:{location:origin,addEventListener:(name,fn)=>handlers[name]=fn,
                skipWaiting(){state.waiting=true;},clients:{claim(){state.claimed=true;}}}});
        return {state,async run(name,path='/'){
            const tasks=[],request=new Request(href(path));
            let result;
            handlers[name]({request,waitUntil:p=>tasks.push(p),respondWith:p=>{result=p;}});
            const response=await (result??(name==='fetch'?fetch(request):null));
            await Promise.all(tasks);
            return response;
        }};
    }
    return {net,caches,stores,href,worker};
}
for(const stage of [0,1,2,3,'failed','waiting','active']){
    test('B0902 旧控制器与新安装逐步断网 '+stage,async()=>{
        const {net,stores,caches,worker,href}=transition(stage!=='failed');
        const old=worker('tests/fixtures/sw-7064d2a.js'),next=worker('public/sw.js');
        net.legacy=true;
        await old.run('install');await old.run('activate');
        net.legacy=false;
        const previous=stores.get('pabu-v52');
        assert.equal(await previous.get(href('/')).clone().text(),historicAsset('/index.html').toString());
        await old.run('fetch');
        const loaded=[];
        for(const name of core.slice(0,Number(stage)||0)){
            loaded.push(await (await old.run('fetch','/core/'+name+'?v=406')).text());
        }
        if(stage==='failed'){
            net.bad='/core/app.js';
            await assert.rejects(next.run('install'),/offline/);
            assert.equal(next.state.waiting,undefined);
        }else if(stage==='waiting'||stage==='active'){
            await next.run('install');
            assert.equal(next.state.waiting,true);
            if(stage==='active')await next.run('activate');
        }
        net.online=false;
        const controller=next.state.claimed?next:old;
        const html=await (await controller.run('fetch')).text();
        assert.equal(html,source('public/index.html'));
        assert.equal(await previous.get(href('/local-navigation.js')).clone().text(),source(legacy));
        if(next.state.claimed){
            for(const name of core)assert.equal(await (await next.run('fetch','/core/'+name+'?v=406')).text(),source('public/core/'+name));
        }else{
            await assert.rejects(old.run('fetch','/core/app.js?v=406'),/offline/);
            const db=database(),nodes=[],events={},window={addEventListener(){},removeEventListener(){}};
            const document={documentElement:{dataset:{}},querySelector:()=>({append:n=>nodes.push(n)}),
                createElement:()=>({dataset:{}}),head:{append:n=>{
                    loaded.push(n.textContent);
                    window[['NavigationSchema','ShareCode','LocalNavigation'][loaded.length-1]]={version:2};
                }},addEventListener:(k,v)=>events[k]=v};
            for(const [i,name] of core.slice(0,loaded.length).entries()){
                assert.equal(loaded[i],source('public/core/'+name));
                window[['NavigationSchema','ShareCode','LocalNavigation'][i]]={};
            }
            // 单载荷总是执行整套经核验的脚本，旧全局对象不能替代其中任一份。
            loaded.length=0;
            vm.runInNewContext(html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1],
                {window,document,isAdminPage:false,indexedDB:db,navigator:{serviceWorker:{controller:{},register:async()=>{}}},
                    caches,crypto,Response,DecompressionStream,TextDecoder,atob,Blob,URL});
            await events.DOMContentLoaded();await tick();
            assert.equal(loaded.length,4);
            for(const [i,name] of core.entries())assert.equal(loaded[i],source('public/core/'+name));
            assert.equal(db.version,1);
            assert.ok(nodes.some(n=>n.download));
        }
        assert.equal(net.posts,0);
        assert.equal(await previous.get(href('/index.html')).clone().text(),historicAsset('/index.html').toString());
    });
}

function tempShell(t){
    const root=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'pabu-shell-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    return root;
}
test('B0903 旧入口兼容包与正常包往返编辑并保留比较和双向副本',async t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    const db=database(),before=structuredClone(db.records);
    const old=root+'/old',normal=root+'/normal';
    assert.equal(typeof pin.compat,'function');
    pin.compat(old);
    pin.restore(normal,'407');
    const historic=name=>require('node:child_process').execFileSync('git',['show','7064d2a:public/'+name],{encoding:'utf8'});
    const html=source(old+'/index.html');
    assert.ok(html.includes(historic('index.html').split('<body>')[1].split('<details class="local-settings-disclosure local-settings-span" id="localDataDetails"')[0]));
    assert.ok(html.includes('>导出导航</button>'));
    assert.ok(!html.includes('data-storage-readonly'));
    assert.equal(source(old+'/themes.css'),historic('themes.css'));
    assert.ok(html.includes('id="localCheckpointRestore"'));
    assert.ok(source(normal+'/index.html').includes('>导出 JSON</button>'));
    for(const [dir,label] of [[old,'兼容编辑'],[normal,'恢复编辑']]){
        const sw=shell(dir);
        await sw.run('install');await sw.run('activate');
        assert.equal(await (await sw.read('/')).text(),source(dir+'/index.html'));
        assert.equal(source(dir+'/local-navigation.js'),source(writer));
        const {app}=page(db,dir+'/local-navigation.js',dir+'/app.js');
        await app.loadLocalNavigation();await app.loadSyncState();
        assert.equal(db.version,2);
        assert.equal(app.syncStatus,'conflict');
        assert.equal(app.syncConflict.baseRevision,6);
        assert.equal(app.syncConnection.spaceId,'A');
        if(dir===normal)assert.deepEqual(app.config,config('兼容编辑'));
        app.showToast=assert.fail;
        assert.equal(await app.saveLocalNavigation(config(label)),true);
        assert.deepEqual(db.records.get(key('ordinary')).config,config(label));
        assert.deepEqual(db.records.get(key('ordinary')).checkpoint,before.get(key('ordinary')).checkpoint);
        assert.deepEqual(db.records.get(key('sync')),before.get(key('sync')));
    }
});

for(const prior of [52,53,54,55,56,57,61,62,66,67,71,72,86,87,91,96,101,106,111,116,121,132,136,140,142,144,146,148,150,152,158,164,170,176,182,188,194,200,206,212,218,224,230,236,242,248,250,254,260,266,272,278,284,290,296,302,308,310,316,322,328,334,340,346,352,358,364,370,376,382])test('B0904 从历史版连续切换 '+prior,async t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    const {stores,net,worker,href}=transition();
    for(const name of ['pabu-bookmark-icons-v1','unrelated','pabu-v'+prior]){
        stores.set(name,new Map([[href('/'),new Response('legacy')]]));
    }
    const apply=async(dir,expected)=>{
        net.root=dir;
        const sw=worker(dir+'/sw.js');
        await sw.run('install');await sw.run('activate');
        assert.deepEqual([...stores.keys()].sort(),['pabu-bookmark-icons-v1','unrelated',...expected.map(v=>'pabu-v'+v)].sort());
    };
    await apply('public',[prior,406]);
    pin.rollback(root+'/safe');
    await apply(root+'/safe',[406,'406-safe']);
    pin.rollback(root+'/safe2','407');
    await apply(root+'/safe2',[406,'407-safe']);
    pin.restore(root+'/restore','408');
    await apply(root+'/restore',[406,'407-safe',408]);
    pin.compat(root+'/compat','409');
    await apply(root+'/compat',[408,'407-safe','409-compat']);
    pin.restore(root+'/next','410');
    await apply(root+'/next',[408,'407-safe','409-compat',410]);
});
test('B0904 同代号不同摘要拒绝安装并保护原缓存',async()=>{
    const {worker,stores,href}=transition();
    const existing=new Map([[href('/'),new Response('previous')]]);
    stores.set('pabu-v406',existing);
    await assert.rejects(worker('public/sw.js').run('install'),/代号/);
    assert.equal(existing.size,1);
    assert.equal(await existing.get(href('/')).text(),'previous');
});
test('B0904 打包时阻止重复使用已登记的缓存代号',t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    pin.restore(root+'/first','410');
    assert.throws(()=>pin.restore(root+'/second','410'),/代号/);
    assert.equal(fs.existsSync(root+'/second'),false);
});

for(const item of ['/','/index.html','/styles.css','/themes.css','/home-controls.css','/wallpaper.js',...core.map(n=>'/core/'+n+'?v=406')]){
    test('B0905 缺件只接受同一批次 '+item,async t=>{
        const root=tempShell(t),{stores,worker,net,href}=transition();
        const active=worker('public/sw.js');
        await active.run('install');await active.run('activate');
        const cache=stores.get('pabu-v406'),original=await cache.get(href(item)).text();
        cache.delete(href(item));
        require('../scripts/storage-shell.cjs').rollback(root+'/safe');
        net.root=root+'/safe';
        const wrong=await active.run('fetch',item);
        assert.equal(wrong.status,503);
        assert.match(await wrong.text(),/资源/);
        assert.ok(!cache.has(href(item)));
        net.root='public';
        assert.equal(await (await active.run('fetch',item)).text(),original);
        net.online=false;
        assert.equal(await (await active.run('fetch',item)).text(),original);
        assert.equal(net.posts,0);
    });
}

test('B0906 隔离 HTTP 迁移后实际客户端调度、回执重放与授权切换',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const users=[];
    for(const name of ['甲','乙']){
        const proof=crypto.randomUUID().replaceAll('-','').repeat(2);
        const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
        const first=await (await server.request('/api/sync/space/create',{body:{proof,inviteCode:invite.code,
            operationId:crypto.randomUUID(),config:config(name),modules:{}}})).json();
        const second=await (await server.request('/api/sync/space/connect',{body:{proof,operationId:crypto.randomUUID()}})).json();
        assert.equal(first.spaceId,second.spaceId);
        assert.ok(first.deviceToken && second.deviceToken && first.deviceToken!==second.deviceToken);
        users.push([first,second]);
    }
    const [[a,a2],[b,b2]]=users;
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    pin.compat(root+'/old');pin.restore(root+'/next','407');
    const read=async device=>(await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+device.deviceToken}})).json();
    for(const mode of ['compare','device','space','replay','legacy','legacyEdited','created','late']){
        const dir=mode==='replay'?root+'/old':root+'/next';
        const db=database(),{app,ctx}=page(db,dir+'/local-navigation.js',dir+'/app.js');
        let sync=db.records.get(key('sync'));
        const writes=[];
        const cloud=await read(a2);
        const owner=({deviceToken,spaceId,generation},revision)=>({deviceToken,spaceId,generation,revision});
        sync.connection={...owner(a,cloud.revision),...(mode==='compare'?{comparison:cloud}:{})};
        delete app.syncPayload;
        const content={config:config('待发'+mode),modules:app.localModulePayload()};
        const legacyTask=mode==='legacy'||mode==='legacyEdited';
        const replay=legacyTask||mode==='replay'||mode==='created';
        if(legacyTask)content.config=schema.publicConfig({...content.config,themeStyle:'prism'});
        db.records.get(key('ordinary')).config=structuredClone(content.config);
        // 该组模拟创建时已绑定甲设备的可信任务。无来源旧记录由 B0906A 经真实历史写入器构造。
        sync.pending={owner:{spaceId:a.spaceId,deviceToken:a.deviceToken,generation:a.generation,connEpoch:6},
            content,payloadKey:app.syncPayloadKey(content),operationId:crypto.randomUUID(),
            baseRevision:cloud.revision,createdAt:Date.now()};
        if(mode==='legacyEdited')db.records.get(key('ordinary')).config.searchEngines[0].name='后续编辑';
        if(mode==='created'){
            sync.pending=null;
            const creator=page(db,writer).app;
            delete creator.syncPayload;
            await creator.loadLocalNavigation();
            await creator.loadSyncState(true);
            const created=await creator.ensureSyncPending();
            assert.equal(creator.pendingNeedsReview(),false);
            assert.deepEqual(structuredClone(created.content),structuredClone(content));
            assert.equal(created.owner.deviceToken===a.deviceToken,true);
            sync=await creator.localStore.readSync();
            assert.deepEqual(structuredClone(sync.pending),structuredClone(created));
        }
        const original={revision:cloud.revision,generation:a.generation,operationId:sync.pending.operationId,...content};
        const headers={Authorization:'Bearer '+a.deviceToken};
        const switchTo=async device=>{
            const previous=await app.localStore.readSync();
            await app.localStore.writeSync({connection:owner(device,1),connEpoch:7},previous.revision,6);
        };
        let first=true,replayed,upload;
        ctx.navigator={onLine:true};
        ctx.fetch=async(url,options)=>{
            const response=await fetch(server.base+url,{...options,headers:{...options.headers,Origin:server.base}});
            if(options.method==='POST'){
                writes.push({body:JSON.parse(options.body),original:options.headers.Authorization===headers.Authorization,
                    result:await response.clone().json()});
                if(mode==='late')await switchTo(b);
            }else if(first){
                first=false;
                if(mode==='device'||mode==='space')await switchTo(mode==='device'?a2:b);
                if(replay){
                    const committed=await server.request(url,{headers,body:original});
                    assert.equal(committed.status,200);
                    replayed=await committed.json();
                }
            }
            return response;
        };
        app.syncTabId='new-page';
        app.notifySyncPeers=()=>{};
        app.renderSyncDialog=()=>{};
        const start=Object.getPrototypeOf(app).startSyncUpload;
        app.startSyncUpload=()=>upload=start.call(app);
        await app.loadLocalNavigation();await app.loadSyncState();await upload;
        const disk=await app.localStore.readSync();
        assert.equal(db.version,2);
        t.diagnostic(mode+' 请求数 '+writes.length+' 状态 '+app.syncStatus);
        assert.equal(writes.length,['late','replay','legacy','legacyEdited','created'].includes(mode)?1:0);
        if(writes.length){
            assert.equal(writes[0].original,true);
            assert.deepEqual(writes[0].body,structuredClone(original));
            assert.equal((await read(a2)).revision,cloud.revision+1);
        }
        if(mode==='compare'){
            assert.equal(app.syncStatus,'conflict');
            assert.deepEqual(structuredClone(disk.pending),structuredClone(sync.pending));
        }else if(replay){
            assert.deepEqual(writes[0].result,replayed);
            assert.equal(disk.pending,null);
            assert.equal(disk.claim,null);
            assert.equal(disk.connection.revision,replayed.revision);
            if(legacyTask){
                assert.equal(writes[0].body.config.themeStyle,'prism');
                const accepted=structuredClone(content);
                accepted.config.themeStyle='classic';
                assert.equal(disk.uploadedPayloadKey,app.syncPayloadKey(accepted));
                if(mode==='legacyEdited'){
                    assert.notEqual(disk.uploadedPayloadKey,app.syncPayloadKey());
                    assert.equal(app.config.searchEngines[0].name,'后续编辑');
                    assert.equal(db.records.get(key('ordinary')).config.searchEngines[0].name,'后续编辑');
                }else assert.equal(disk.uploadedPayloadKey,app.syncPayloadKey());
            }else assert.equal(disk.uploadedPayloadKey,sync.pending.payloadKey);
        }else{
            assert.equal(disk.connection.deviceToken===(mode==='device'?a2:b).deviceToken,true);
            assert.equal(disk.connEpoch,7);
            assert.equal(disk.claim,null);
            assert.equal(disk.pending,null);
        }
        for(const device of [b,b2])assert.equal((await read(device)).revision,1);
    }
});
test('B0906 退役或换空间前的旧停止动作不能清除新授权',async()=>{
    const {app,db,requests}=await manualSync();
    await app.localStore.writeSync({connection:{spaceId:'B',deviceToken:'new',generation:1,revision:1},connEpoch:7},8,6);
    const before=structuredClone(db.records);
    await app.confirmStopSync();
    assert.deepEqual(db.records,before);
    assert.deepEqual(requests,[]);
});

test('B0901final 确认指纹落盘期间退役禁止显示成功和恢复轮询',async()=>{
    const {app,retire,success}=await manualSync();
    const events=[];
    app.startSyncPolling=()=>events.push('poll');
    app.writeCloudConfig=async()=>({revision:2});
    app.persistSyncConnection=async patch=>{
        if(Object.keys(patch).length===1 && patch.uploadedPayloadKey)await retire();
    };
    await app.finishSyncConnection({spaceId:'test',deviceToken:'test',generation:1,revision:1},'local');
    assert.equal(app.storagePaused,true);
    assert.deepEqual(success,[]);
    assert.deepEqual(events,[]);
});
test('B0901final 断开等待时退役保留内存待发及原授权',async()=>{
    const {app,retire,requests,success}=await manualSync();
    const pending=app.syncPending,owner=app.syncConnection;
    app.writeSyncWithEpochRetry=async()=>{await retire();throw Error('retired');};
    await app.confirmStopSync();
    assert.deepEqual(requests,[]);
    assert.deepEqual(success,[]);
    assert.equal(app.syncPending,pending);
    assert.equal(app.syncConnection,owner);
});

test('B0901boot 首页首次读取返回前退役，禁止恢复同步写入',async()=>{
    const db=database(),{app,window}=page(db),writes=[];
    window.LocalNavigation=class extends window.LocalNavigation {
        async read(){
            const result=await super.read();
            await new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
            return result;
        }
    };
    await app.loadLocalNavigation();
    assert.equal(app.storagePaused,true);
    assert.match(app.localError,/导出/);
    window.API.post=async path=>writes.push(path);
    await app.connectSyncSpace('compare');
    assert.deepEqual(writes,[]);
});

test('B0904id 恢复正常版本拒绝占用历史及开发中代号',t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    for(const version of ['52','53','54','054','55','56','056','57','58','59','60','61','061','62','63','64','65','66','066','67','68','69','70','71','071','72','73','74','75','76','77','78','79','80','81','82','83','84','85','86','086','87','88','89','90','91','091','92','93','94','95','96','096','97','98','99','100','101','0101','102','103','104','105','106','0106','107','108','109','110','111','0111','112','113','114','115','116','0116','117','118','119','120','121','0121','122','123','124','125','126','0126','127','0127','128','0128','129','0129','130','0130','131','0131','132','0132','133','0133','134','0134','135','0135','136','0136','137','0137','138','0138','139','0139','140','0140','141','0141','142','0142','143','0143','144','0144','145','0145','146','0146','147','0147','148','0148','149','0149','150','0150','151','0151','152','0152','153','0153','154','0154','155','0155','156','0156','157','0157','158','0158','159','0159','160','0160','161','0161','162','0162','163','0163','164','0164','165','0165','166','0166','167','0167','168','0168','169','0169','170','0170','171','0171','172','0172','173','0173','174','0174','175','0175','176','0176','177','0177','178','0178','179','0179','180','0180','181','0181','182','0182','183','0183','184','0184','185','0185','186','0186','187','0187','188','0188','189','0189','190','0190','191','0191','192','0192','193','0193','194','0194','195','0195','196','0196','197','0197','198','0198','199','0199','200','0200','201','0201','202','0202','203','0203','204','0204','205','0205','206','0206','207','0207','208','0208','209','0209','210','0210','211','0211','212','0212','213','0213','214','0214','215','0215','216','0216','217','0217','218','0218','219','0219','220','0220','221','0221','222','0222','223','0223','224','0224','225','0225','226','0226','227','0227','228','0228','229','0229','230','0230','231','0231','232','0232','233','0233','234','0234','235','0235','236','0236','237','0237','238','0238','239','0239','240','0240','241','0241','242','0242','243','0243','244','0244','245','0245','246','0246','247','0247','248','0248','249','0249','250','0250','251','0251','252','0252','253','0253','254','0254','255','0255','256','0256','257','0257','258','0258','259','0259','260','0260','261','0261','262','0262','263','0263','264','0264','265','0265','266','0266','267','0267','268','0268','269','0269','270','0270','271','0271','272','0272','273','0273','274','0274','275','0275','276','0276','277','0277','278','0278','279','0279','280','0280','281','0281','282','0282','283','0283','284','0284','285','0285','286','0286','287','0287','288','0288','289','0289','290','0290','291','0291','292','0292','293','0293','294','0294','295','0295','296','0296','297','0297','298','0298','299','0299','300','0300','301','0301','302','0302','303','0303','304','0304','305','0305','306','0306','307','0307','308','0308','309','0309','310','0310','311','0311','312','0312','313','0313','314','0314','315','0315','316','0316','317','0317','318','0318','319','0319','320','0320','321','0321','322','0322','323','0323','324','0324','325','0325','326','0326','327','0327','328','0328','329','0329','330','0330','331','0331','332','0332','333','0333','334','0334','335','0335','336','0336','337','0337','338','0338','339','0339','340','0340','341','0341','342','0342','343','0343','344','0344','345','0345','346','0346','347','0347','348','0348','349','0349','350','0350','351','0351','352','0352','353','0353','354','0354','355','0355','356','0356','357','0357','358','0358','359','0359','360','0360','361','0361','362','0362','363','0363','364','0364','365','0365','366','0366','367','0367','368','0368','369','0369','370','0370','371','0371','372','0372','373','0373','374','0374','375','0375','376','0376','377','0377','378','0378','379','0379','380','0380','381','0381','382','0382','383','0383','384','0384','385','0385','386','0386','387','0387','388','0388','389','0389','390','0390','391','0391','392','0392','393','0393','394','0394','395','0395','396','0396','397','0397','398','0398','399','0399','400','0400','401','0401','402','0402','403','0403','404','0404','405','0405','406','0406']){
        assert.throws(()=>pin.restore(root+'/'+version,version),/版本/);
        assert.ok(!fs.existsSync(root+'/'+version));
    }
});

test('B0904previous 兼容入口直接切回正常入口时可取上一有效版本',async t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    pin.compat(root+'/compat');pin.restore(root+'/next','407');
    const {worker,net,caches,href}=transition();
    for(const dir of [root+'/compat',root+'/next']){
        net.root=dir;
        const sw=worker(dir+'/sw.js');
        await sw.run('install');await sw.run('activate');
    }
    net.online=false;
    const previous=await caches.match(href('/'),{cacheName:'pabu-v406-compat'});
    assert.ok(previous);
    assert.equal(await previous.text(),source(root+'/compat/index.html'));
});

for (const mode of ['space','generation','device']) test('B0906A 历史写入器换授权后隔离原任务 '+mode,async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const users=[];
    for(const name of ['甲','乙']){
        const proof=crypto.randomUUID().replaceAll('-','').repeat(2);
        const {invite}=await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
        const first=await (await server.request('/api/sync/space/create',{body:{proof,inviteCode:invite.code,
            operationId:crypto.randomUUID(),config:config(name),modules:{}}})).json();
        const second=await (await server.request('/api/sync/space/connect',{body:{proof,operationId:crypto.randomUUID()}})).json();
        assert.equal(first.spaceId,second.spaceId);
        assert.ok(first.deviceToken && second.deviceToken && first.deviceToken!==second.deviceToken);
        users.push([first,second,proof]);
    }

    const [[a,a2,proof],[b,b2]]=users;
    const target=mode==='space'?b:mode==='device'?a2:
        await (await server.request('/api/sync/device/reset',{body:{proof,expectedSpaceId:a.spaceId,expectedGeneration:a.generation,operationId:crypto.randomUUID()}})).json();
    assert.ok(target.deviceToken && target.deviceToken!==a.deviceToken);
    if(mode==='generation')assert.equal(target.generation,a.generation+1);
    const read=async device=>(await server.request('/api/sync/config',{headers:{Authorization:'Bearer '+device.deviceToken}})).json();
    const before=await read(target);
    assert.equal(before.revision,1);
    const db=database(),old=client(db,legacy);
    const start={spaceId:a.spaceId,deviceToken:a.deviceToken,generation:a.generation,revision:1};
    const content={config:config('历史私有任务'),modules:{}};
    const pending={operationId:crypto.randomUUID(),baseRevision:1,createdAt:Date.now(),payloadKey:key(content),content};
    await old.writeSync({connection:start,pending,claim:null},8,6);
    const connection={spaceId:target.spaceId,deviceToken:target.deviceToken,generation:target.generation,revision:1};
    await old.writeSync({connection,connEpoch:7,recovery:point('local','原副本')},9,6);
    await old.writeSync({uploadedPayloadKey:'legacy'},10,7);
    const mixed=await old.readSync();
    assert.equal(db.version,1);
    assert.deepEqual(structuredClone(mixed.pending),pending);
    assert.equal(mixed.connection.deviceToken===target.deviceToken,true);
    const prior=structuredClone(db.records);
    const {app,ctx}=page(db),posts=[],downloads=[];
    ctx.navigator={onLine:true};
    ctx.fetch=async(url,opts)=>{
        const response=await fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base}});
        if(opts.method==='POST')posts.push([response.status,JSON.parse(opts.body).operationId===pending.operationId]);
        return response;
    };
    let upload;
    const send=Object.getPrototypeOf(app).startSyncUpload;
    Object.assign(app,{syncTabId:'migration',notifySyncPeers(){},renderSyncDialog(){},
        startSyncUpload(){return upload=send.call(app);},downloadNavigation:text=>downloads.push(text)});
    await app.loadLocalNavigation();
    await app.loadSyncState();
    await upload;
    t.diagnostic(mode+' 首次提交 [状态,原操作] '+key(posts));
    assert.deepEqual(posts,[]);
    assert.equal(db.version,2);
    assert.equal(app.syncStatus,'conflict');
    await app.syncPullCheck();
    await app.startSyncUpload();
    await app.refreshSyncRecord();
    await app.startSyncUpload();
    assert.deepEqual(posts,[]);
    assert.deepEqual(db.records.get(key('ordinary')),prior.get(key('ordinary')));
    const saved=await app.localStore.readSync();
    assert.deepEqual(structuredClone(saved.pending),pending);
    assert.deepEqual(structuredClone(saved.recovery),structuredClone(mixed.recovery));
    await app.exportSyncSide('pending',false);
    await app.exportSyncSide('local',false);
    await app.exportSyncSide('cloud',false);
    assert.deepEqual(downloads.map(text=>JSON.parse(text).config.searchEngines[0].name),['历史私有任务','A',before.config.searchEngines[0].name]);
    assert.ok(downloads.every(text=>!text.includes(target.deviceToken)));
    assert.deepEqual((await read(target)).config,before.config);
    for(const other of [b,b2])assert.equal((await read(other)).revision,1);
});

for(const mode of ['save','undo','replace'])test('B0901A 退役后迟到的普通事务 '+mode,async()=>{
    const db=database(),{app,calls}=page(db),messages=[];
    db.records.delete(key('sync'));
    await app.loadLocalNavigation();
    await app.loadSyncState();
    const write=app.localStore.write.bind(app.localStore);
    app.localChannel={postMessage:value=>messages.push(value)};
    app.applyTheme=app.render=()=>{};
    app.showToast=text=>messages.push(text);
    app.localStore.write=async(...args)=>{
        const saved=await write(...args);
        app.config=config('较新输入');
        await new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
        return saved;
    };
    const result=await app.saveLocalNavigation(config('提交'),mode==='undo',
        mode==='replace'?{revision:4,spaceId:null,epoch:0}:null);
    assert.equal(db.records.get(key('ordinary')).revision,5);
    assert.equal(result,false);
    assert.deepEqual(app.config,config('较新输入'));
    assert.match(app.localError,/存储版本/);
    assert.equal(app.localPending,0);
    assert.deepEqual(messages,[]);
    assert.equal(calls.includes('仅保存在本机'),false);
    assert.equal(calls.includes('schedule'),false);
});

for(const mode of ['cloud','local','same','advanced'])test('B0901B 裁决提交后页面退役 '+mode,async()=>{
    const {app,db,success,retire,requests}=await manualSync();
    const events=[];
    Object.assign(app,{showUiDialog:async()=>true,localSettingsChanged:()=>false,
        notifySyncPeers:type=>events.push(type),localChannel:{postMessage:id=>events.push(id)},
        startSyncUpload:()=>events.push('upload'),applyTheme(){},render(){},
        fetchSyncCloud:async()=>({config:mode==='same'?app.config:config('云端'),modules:{},
            revision:mode==='advanced'?7:6,generation:3})});
    const write=app.localStore.writeSync.bind(app.localStore);
    app.localStore.writeSync=async(...args)=>{
        const result=await write(...args);
        app.config=config('临时输入');
        await retire();
        return result;
    };
    await app.resolveSyncConflict(mode==='local'?'local':'cloud');
    assert.equal(db.records.get(key('sync')).revision,9);
    assert.deepEqual(events,[]);
    assert.deepEqual(success,[]);
    assert.deepEqual(requests,[]);
    assert.equal(app.syncStatus,'conflict');
    assert.ok(app.syncConflict);
    assert.match(app.localError,/存储版本/);
    assert.deepEqual(app.config,config('临时输入'));
    assert.equal(app.syncUploadedPayloadKey,'base');
});

test('B0901C 退役页停止回应新标签的认领探测',async()=>{
    const db=database(),{app,window,ctx}=page(db),responses=[];
    ctx.BroadcastChannel=window.BroadcastChannel=class {postMessage(msg){responses.push(msg.type);}};
    delete app.bindSyncChannel;
    await app.loadLocalNavigation();
    await app.loadSyncState();
    app.syncClaim={id:app.syncTabId,at:Date.now()};
    const ping=()=>app.syncChannel.onmessage({data:{type:'claim-check',id:app.syncClaim.id}});
    ping();
    assert.deepEqual(responses,['claim-held']);
    app.config=config('未保存');
    await new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
    ping();
    assert.deepEqual(responses,['claim-held']);
    assert.match(app.localError,/存储版本/);
    assert.deepEqual(app.config,config('未保存'));
});

// 已用代号只在临时测试目录重建历史缓存，正式恢复入口仍须使用更高代号。
function historicalShell(root, version) {
    const dir = root + '/' + version;
    fs.cpSync('public', dir, {recursive:true});
    // 用归档的真实入口、脚本及样式模拟历史根路径键，缓存代号仅用于测试。
    const shell = {};
    let html = historicAsset('/index.html').toString().replace('href="admin.css"', 'href="home-controls.css"');
    for (const name of [...core,'styles.css','themes.css','home-controls.css']) {
        const bytes = historicAsset(name==='home-controls.css'?'/admin.css':'/'+name);
        fs.writeFileSync(dir+'/'+name,bytes);
        const src = name+(core.includes(name)?'?v='+version:'');
        shell['/'+src]=integrity(bytes);
        if (core.includes(name)) html=html.replace('src="'+name+'"','src="'+src+'" integrity="'+shell['/'+src]+'"');
    }
    fs.writeFileSync(dir+'/index.html',html);
    shell['/']=shell['/index.html']=integrity(html);
    fs.writeFileSync(dir+'/sw.js',source('public/sw.js')
        .replace(/const CACHE = '[^']+';/,"const CACHE = 'pabu-v"+version+"';")
        .replace(/const SHELL = \{[^;]*\};/,'const SHELL = '+JSON.stringify(shell)+';'));
    return dir;
}

test('B0904partial 较新历史缓存残缺时保留更早的完整功能版',async t=>{
    const root=tempShell(t);
    const {stores,worker,href,net}=transition();
    for(const version of [54,55,56]){
        net.root=historicalShell(root,version);
        const sw=worker(net.root+'/sw.js');
        await sw.run('install');
        if(version===56)stores.get('pabu-v55').delete(href('/app.js?v=55'));
        await sw.run('activate');
    }
    assert.ok(stores.has('pabu-v54'));
    assert.ok(stores.get('pabu-v54').has(href('/app.js?v=54')));
    assert.ok(stores.has('pabu-v56'));
});

test('B0905style 后台样式按需加载，缺件拒绝错误摘要',async t=>{
    const root=tempShell(t),{stores,worker,net,href}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');
    const cache=stores.get('pabu-v406'),path='/admin.css';
    assert.equal(cache.has(href(path)),false);
    require('../scripts/storage-shell.cjs').rollback(root+'/safe');
    fs.appendFileSync(root+'/safe/admin.css','/* different */');
    net.root=root+'/safe';
    assert.equal((await sw.run('fetch',path)).status,503);
    assert.equal(cache.has(href(path)),false);
    net.root='public';
    assert.equal(await (await sw.run('fetch',path)).text(),source('public/admin.css'));
    net.online=false;
    assert.equal(await (await sw.run('fetch',path)).text(),source('public/admin.css'));
});

test('B0905style 命中损坏样式且脚本缺件，离线拒绝并发恢复后可用',async()=>{
    const {stores,worker,net,href}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');
    const cache=stores.get('pabu-v406'),paths=['/themes.css','/core/app.js?v=406'];
    cache.set(href(paths[0]),new Response('corrupt'));
    cache.delete(href(paths[1]));
    net.online=false;
    const both=()=>Promise.all(paths.map(path=>sw.run('fetch',path)));
    assert.deepEqual((await both()).map(r=>r.status),[503,503]);
    net.online=true;
    const restored=await both();
    for(const [i,response] of restored.entries())assert.equal(await response.text(),source('public'+paths[i].split('?')[0]));
    assert.equal(net.posts,0);
});

test('B0905quota 样式缺失且整组写入超额时保留已有入口',async()=>{
    const {stores,worker,net,href}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');
    const cache=stores.get('pabu-v406');
    cache.delete(href('/styles.css'));
    const saved=cache.get(href('/'));
    net.quota=true;
    assert.equal((await sw.run('fetch','/styles.css')).status,503);
    assert.equal(cache.get(href('/')),saved);
    assert.equal(cache.has(href('/styles.css')),false);
    net.quota=false;
    assert.equal(await (await sw.run('fetch','/styles.css')).text(),source('public/styles.css'));
});

for(const mismatch of ['missing','spaceId','deviceToken','generation','connEpoch']){
    test('B0906A 断网、旧授权终态和重新调度保护 '+mismatch,async()=>{
        const db=database(2),sync=db.records.get(key('sync'));
        delete sync.connection.comparison;
        const {app,ctx,window}=page(db);
        const owner={spaceId:'A',deviceToken:'synthetic',generation:3,connEpoch:6};
        if(mismatch!=='missing')sync.pending.owner={...owner,[mismatch]:'other'};
        const before=structuredClone(db.records),requests=[];
        ctx.navigator={onLine:false};
        app.renderSyncDialog=()=>{};
        window.API.get=async()=>{throw Object.assign(Error('offline'),{status:401,code:'device_revoked'});};
        window.API.post=async url=>requests.push(url);
        await app.loadLocalNavigation();
        await app.loadSyncState();
        assert.deepEqual(db.records,before);
        assert.ok(app.syncPending);
        assert.equal(app.pendingNeedsReview(),true);
        delete app.scheduleSyncUpload;
        delete app.startSyncUpload;
        ctx.navigator.onLine=true;
        app.markSyncDirty();
        app.scheduleSyncUpload();
        assert.ok(!app.syncDebounceTimer && !app.syncMaxWaitTimer);
        await app.startSyncUpload();
        assert.deepEqual(requests,[]);
        assert.deepEqual(db.records,before);
        assert.notEqual(app.syncStatus,'syncing');
    });
}

test('B0906A 历史归属未确认时比较与离线入口保留导出，避免误报差异或自动上传',async()=>{
    const db=database(),{app}=page(db);
    await app.loadLocalNavigation();await app.loadSyncState();
    const body={};
    app.syncDialogEl={querySelector:()=>body};
    app.syncState='connected';
    app.esc=String;
    app.syncConflict.cloud=app.syncPayload();
    app.renderSyncDialog();
    assert.match(body.innerHTML,/data-sync-side="pending"/);
    assert.doesNotMatch(body.innerHTML,/本机与云端不一致/);
    app.syncStatus='failed';
    app.renderSyncDialog();
    assert.match(body.innerHTML,/导出历史任务/);
    assert.doesNotMatch(body.innerHTML,/本机修改自动同步/);
});

test('H01 正常、兼容和恢复入口的预览滚动、换行和操作区', t=>{
    const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
    pin.compat(root+'/old');pin.restore(root+'/next','407');
    for(const dir of ['public',root+'/old',root+'/next']){
        const css=source(dir+'/home-controls.css');
        for(const rule of [/\.publish-preview\{[^}]*overflow:auto/,/\.preview-url\{[^}]*overflow-wrap:anywhere/,
            /\.publish-preview \.bookmark-title\{[^}]*overflow-wrap:anywhere/,/\.bookmarks:empty::before\{content:"空分类"/,
            /\.publish-preview a.bookmark\{display:block/,/\.ui-dialog:has\(.publish-preview\) .ui-dialog-form\{flex-shrink:0/]){
            assert.ok(rule.test(css),dir+' '+rule);
        }
        assert.doesNotMatch(css,/\.admin-tabs|\.sync-table/);
    }
});

test('H01 v52 缓存新首页后断网仍能取得操作和预览样式',async()=>{
    const {worker,net}=transition();
    const sw=worker('tests/fixtures/sw-7064d2a.js');
    net.legacy=true;
    await sw.run('install');await sw.run('activate');
    net.legacy=false;
    await sw.run('fetch');
    net.online=false;
    const html=await (await sw.run('fetch')).text();
    const appended=[];
    const document={createElement:tag=>({tag,setAttribute(){}}),head:{append:el=>appended.push(el)}};
    vm.runInNewContext(html.match(/<script id="page-controls">([\s\S]*?)<\/script>/)[1],{document,isAdminPage:false});
    assert.equal(appended[0].href,'home-controls.css');
    await assert.rejects(sw.run('fetch','/home-controls.css'),/offline/);
    appended[0].onerror?.();
    assert.equal(appended[1]?.tag,'style');
    assert.equal(appended[1].textContent,source('public/home-controls.css'));
    assert.match(appended[1].textContent,/\.ui-dialog-actions/);
    assert.match(appended[1].textContent,/\.publish-preview/);
    assert.equal(net.posts,0);
});
test('H01 兼容主题和离线控件包含目录查找和窄屏引擎布局',t=>{
    const root=tempShell(t);
    require('../scripts/storage-shell.cjs').compat(root+'/old');
    const css=source(root+'/old/home-controls.css');
    for(const rule of ['.liquid-find{','.liquid-directory-tools{gap:8px','#engineBtn{flex:0 0 108px'])assert.ok(css.includes(rule),rule);
});

async function orphanPage() {
    const db = database(), old = client(db,legacy);
    const content = {config:config('仅历史任务持有'),modules:{}};
    const pending = {operationId:crypto.randomUUID(),payloadKey:key(content),content,createdAt:Date.now(),baseRevision:1};
    await old.writeSync({pending},8,6);
    await old.writeSync({connection:null,connEpoch:7},9,6);
    const mixed = await old.readSync();
    assert.equal(db.version,1);
    assert.equal(mixed.connection,null);
    assert.deepEqual(structuredClone(mixed.pending),pending);
    const f = page(db), body = {}, downloads = [];
    const {app} = f;
    await app.loadLocalNavigation();
    await app.loadSyncState();
    assert.equal(db.version,2);
    Object.assign(app,{syncDialogEl:{querySelector:()=>body,remove(){}},esc:String,
        downloadNavigation:text=>downloads.push(JSON.parse(text)),notifySyncPeers(){}});
    app.syncState = 'disconnected';
    app.renderSyncDialog();
    return {...f,db,body,downloads,pending};
}

test('R59任务 无连接历史正文可导出，取消和关闭保留原记录',async()=>{
    const {app,db,body,downloads,pending,calls} = await orphanPage();
    const prior = structuredClone(db.records);
    assert.match(body.innerHTML,/data-sync-side="pending"/);
    assert.match(body.innerHTML,/id="syncDiscardPending"/);
    assert.doesNotMatch(body.innerHTML,/id="syncPassphrase"/);
    await app.exportSyncSide('pending',false);
    assert.deepEqual(downloads,[{schemaVersion:1,config:pending.content.config}]);
    let confirmed = 0;
    app.confirmAction = async (message,title,danger) => {
        assert.match(message,/导出/);
        assert.equal(danger,true);
        confirmed++;
        return false;
    };
    await app.discardOrphanPending();
    assert.equal(confirmed,1);
    await app.closeSyncDialog();
    assert.deepEqual(db.records,prior);
    assert.deepEqual(calls,[]);
});

test('R59任务 未明确处置时存储拒绝授权切换和隐式清空',async()=>{
    const {app,db} = await orphanPage();
    const prior = structuredClone(db.records);
    for (const patch of [{connection:{spaceId:'B',deviceToken:'new'},connEpoch:8},{pending:null},{connEpoch:8}]) {
        await assert.rejects(app.localStore.writeSync(patch,10,7),/历史任务/);
        assert.deepEqual(db.records,prior);
    }
});

test('R59任务 隔离 HTTP 旧流程禁止接入，明确放弃后仅开放新授权',async t=>{
    const {app,ctx,db,body} = await orphanPage();
    const server = await require('./helpers/installation').installation(t);
    await server.start();
    const requests = [], prior = structuredClone(db.records);
    ctx.navigator = {onLine:true};
    ctx.fetch = async (url,opts)=>{
        requests.push(url);
        return fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base}});
    };
    ctx.window.crypto = crypto;
    const input = {value:crypto.randomUUID()};
    ctx.document.querySelector = id => id.startsWith('#syncPassphrase') ? input : null;
    app.setSyncState = state => {app.syncState = state;};
    await app.submitSyncPassphrase();
    app.syncProof = 'a'.repeat(64);
    await app.confirmResetDevices();
    await app.connectSyncSpace('compare');
    await app.createSyncSpace();
    await Object.getPrototypeOf(app).startSyncUpload.call(app);
    assert.deepEqual(requests,[]);
    assert.deepEqual(db.records,prior);
    app.confirmAction = async()=>true;
    await app.discardOrphanPending();
    app.renderSyncDialog();
    assert.match(body.innerHTML,/id="syncPassphrase"/);
    const after = await app.localStore.readSync();
    assert.equal(after.pending,null);
    assert.equal(after.claim,null);
    assert.equal(after.connection,null);
    assert.deepEqual(after.recovery,prior.get(key('sync')).recovery);
    assert.deepEqual(db.records.get(key('ordinary')),prior.get(key('ordinary')));
    assert.deepEqual(requests,[]);
    const check = await ctx.window.API.post('/api/sync/space/check',{proof:'a'.repeat(64)});
    assert.equal(check.exists,false);
    assert.deepEqual(requests,['/api/sync/space/check']);
    await app.submitSyncPassphrase();
    assert.equal(app.syncState,'not_found');
    assert.deepEqual(requests,['/api/sync/space/check','/api/sync/space/check']);
});

for (const stage of ['关闭','竞争','失败']) test('R59任务 放弃期间'+stage+'保护历史正文',async()=>{
    const {app,db,pending} = await orphanPage();
    const confirm = Promise.withResolvers(), warnings = [];
    app.confirmAction = () => confirm.promise;
    app.showToast = message => warnings.push(message);
    const discard = app.discardOrphanPending();
    if (stage === '关闭') await app.closeSyncDialog();
    if (stage === '竞争') await client(db).writeSync({claim:null},10,7);
    if (stage === '失败') db.failPut = true;
    const prior = structuredClone(db.records);
    confirm.resolve(true);
    await discard;
    assert.deepEqual(db.records,prior);
    assert.deepEqual(structuredClone(app.syncPending),pending);
    if (stage !== '关闭') assert.match(warnings[0],/重新核对/);
});

for (const path of ['/', '/index.html', '/app.js?v=55', '/themes.css', '/home-controls.css', '无清单']) {
    test('R59缓存 历史候选受损时离线保留已验证版本 '+path,async t=>{
        const root=tempShell(t);
        const {stores,worker,href,net}=transition();
        net.root=historicalShell(root,54);
        const prior=worker(net.root+'/sw.js');
        const priorRoot=net.root;
        await prior.run('install');
        await prior.run('activate');
        for (const version of [55,56]) {
            net.root=historicalShell(root,version);
            const sw=worker(net.root+'/sw.js');
            await sw.run('install');
            if (version===56) {
                const cache=stores.get('pabu-v55');
                if (path==='无清单') cache.delete(href('/.pabu-shell-integrity'));
                else {
                    assert.ok(cache.has(href(path)));
                    cache.set(href(path),new Response('corrupt'));
                }
                net.online=false;
            }
            await sw.run('activate');
        }
        assert.ok(stores.has('pabu-v54'),'完整 v54 应可回退');
        assert.ok(stores.has('pabu-v56'));
        if (path==='无清单') assert.ok(stores.has('pabu-v55'));
        else assert.equal(stores.has('pabu-v55'),false);
        for (const asset of ['/','/index.html','/app.js?v=54','/themes.css','/home-controls.css']) {
            const response=await prior.run('fetch',asset);
            assert.equal(response.status,200);
            assert.equal(await response.text(),source(priorRoot+(asset==='/'?'/index.html':asset.split('?')[0])));
        }
    });
}

for (const type of ['replaced','stopped','changed','personal-pause']) {
    for (const result of ['成功','失败','空记录']) test('R59广播 退役前读取 '+type+result,async()=>{
        const db=database(), {app,ctx,window,calls}=page(db), sent=[], feedback=[], downloads=[];
        ctx.BroadcastChannel=window.BroadcastChannel=class {postMessage(msg){sent.push(msg);}};
        delete app.bindSyncChannel;
        await app.loadLocalNavigation();
        await app.loadSyncState();
        const record=await app.localStore.readSync();
        const prior=structuredClone(db.records);
        const read=Promise.withResolvers();
        let reads=0;
        app.localStore.readSync=()=>{reads++;return read.promise;};
        app.config=config('退役页输入');
        app.downloadNavigation=text=>downloads.push(JSON.parse(text));
        app.setSyncState=app.showToast=app.setSyncStatus=(...args)=>feedback.push(args);
        const refs=['syncPending','syncConnection','syncConflict','syncRecovery','syncOtherRecovery','syncClaim','config']
            .map(field=>[field,app[field]]);
        app.syncChannel.onmessage({data:{type}});
        assert.equal(reads,1);
        await new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
        assert.match(app.localError,/存储版本.*导出/);
        const retired=calls.slice();
        if (result==='失败') read.reject(Error('模拟读取中止'));
        else read.resolve(result==='成功'?record:null);
        await tick();
        assert.deepEqual(feedback,[]);
        assert.deepEqual(sent,[]);
        assert.deepEqual(calls,retired);
        assert.equal(calls.at(-1),app.localError);
        assert.equal(app.storagePaused,true);
        for(const [field,value] of refs) assert.equal(app[field],value,field);
        assert.deepEqual(db.records,prior);
        await app.exportSyncSide('pending',false);
        assert.deepEqual(downloads[0].config,record.pending.content.config);
    });
}
test('R59广播 已读完待应用比较时退役',async()=>{
    const db=database(), {app,ctx,window}=page(db);
    ctx.BroadcastChannel=window.BroadcastChannel=class {};
    delete app.bindSyncChannel;
    await app.loadLocalNavigation();
    await app.loadSyncState();
    const conflict=app.syncConflict;
    const record=await app.localStore.readSync();
    const gate=Promise.withResolvers();
    app.refreshSyncRecord=()=>gate.promise;
    app.syncChannel.onmessage({data:{type:'replaced'}});
    await new Promise(resolve=>{db.open('pabu-personal',3).onsuccess=resolve;});
    gate.resolve(record);
    await tick();
    assert.equal(app.syncConflict,conflict);
});

for(const variant of ['开发','正常','兼容']) test('H60 v52 仅取得新 HTML 后离线恢复，保留取件和窄屏操作，隔离旧增强模块 H73-03 '+variant,async t=>{
    const {worker,net,caches}=transition();
    if(variant!=='开发'){
        const pin=require('../scripts/storage-shell.cjs');
        net.root=tempShell(t)+'/release';
        if(variant==='兼容')pin.compat(net.root,'406');
        else pin.restore(net.root,'407');
    }
    const old=worker('tests/fixtures/sw-7064d2a.js');
    net.legacy=true;
    await old.run('install');await old.run('activate');
    const assets=['/bookmark-icons.js','/liquid-glass.js','/themes.css','/styles.css'];
    for(const path of assets)await old.run('fetch',path);
    net.legacy=false;
    await old.run('fetch');
    net.online=false;
    for(const path of assets)assert.equal(await (await old.run('fetch',path)).text(),historicAsset(path).toString());
    const page=await (await old.run('fetch')).text();
    const notices=[...page.slice(page.indexOf('<body>')).matchAll(/<p id="legacyHomeNotice" role="status" hidden>([^<]+)<\/p>/g)];
    assert.equal(notices.length,1);
    assert.match(notices[0][1],/基础首页.*主题目录.*图标/);
    const loads=[],events={},scripts=[],window={addEventListener(){},removeEventListener(){}},notice={hidden:true,textContent:notices[0][1]},button={},input={dataset:{}},routes=[];
    const document={readyState:'loading',documentElement:{dataset:{},setAttribute(){},removeAttribute(){}},
        querySelector:s=>s==='#searchInput'?input:s==='#legacyHomeNotice'?notice:s==='.search-btn'?button:s==='#loader'?{}:null,
        querySelectorAll:()=>[],createElement:()=>({dataset:{},setAttribute(){}}),
        head:{append:n=>{
            scripts.push(n.textContent);
            vm.runInNewContext(n.textContent.replace('let app;if(document.currentScript','window.App=App;let app;if(document.currentScript')
                .replaceAll('import(','mockImport('),context);
            window.NavigationSchema=context.NavigationSchema;
            context.ShareCode=window.ShareCode;
        }},addEventListener:(k,v)=>events[k]=v};
    const context={window,document,location:new URL('https://pabu.test/'),isAdminPage:false,navigator:{serviceWorker:{controller:{},register:async()=>{}}},
        caches,crypto,Response,DecompressionStream,TextDecoder,TextEncoder,atob,Blob,URL,Event,structuredClone,
        setInterval(){},mockImport:async path=>{loads.push(path);return {updateGlass(){}};}};
    vm.runInNewContext(page.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1],context);
    await events.DOMContentLoaded();
    assert.equal(scripts.length,4);
    const app=Object.assign(Object.create(window.App.prototype),{config:{themeStyle:'liquid',theme:'dark',showBookmarkIcons:true},
        resolveTheme:()=> 'dark',renderHomeThemeSwitcher(){},loadScript:async path=>loads.push(path),pasteMode:false});
    app.applyTheme();
    await app.ensureBookmarkIcons();
    app.config.showBookmarkIcons=false;
    assert.deepEqual(loads,[]);
    assert.equal(document.documentElement.dataset.themeStyle,'classic');
    assert.equal(app.config.themeStyle,'liquid');
    assert.equal(notice.hidden,false);
    for(const value of ['123 456','https://pabu.test/f/tree-123']){
        input.value=value;
        app.openShareWorkspace=(tab,pickup)=>routes.push([tab,pickup.kind]);
        app.search=()=>assert.fail('取件码流入网页搜索');
        app.handleSearchInput(input);
        await app.handleSearch();
        assert.equal(button.textContent,'取件');
        assert.equal(input.dataset.searchMode,'share');
    }
    assert.deepEqual(routes.map(([tab])=>tab),['receive','receive']);
    const controls=[];
    document.head.append=n=>controls.push(n);
    vm.runInNewContext(page.match(/<script id="page-controls">([\s\S]*?)<\/script>/)[1],context);
    controls[0].onerror();
    assert.match(controls[1].textContent,/#engineBtn\{[^}]*108px/);
    assert.match(controls[1].textContent,/category-action\{[^}]*44px/);
    assert.equal(net.posts,0);
});

test('H60 新控制器只离线复用同版按需模块',async()=>{
    const {worker,net}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');await sw.run('activate');
    for(const path of ['/liquid-glass.js','/bookmark-icons.js']){
        net.online=true;
        await sw.run('fetch',path+'?v=406');
        net.online=false;
        assert.equal(await (await sw.run('fetch',path+'?v=406')).text(),source('public'+path));
        await assert.rejects(sw.run('fetch',path+'?v=53'),/offline/);
    }
});

async function historyPanel(db, channels = [], home = false, setup) {
    const f = page(db), {app,ctx,window} = f;
    const messages = [], downloads = [], handlers = {}, body = {};
    let paints = 0, markup, fields, notice, recovery, shell;
    Object.defineProperty(body,'innerHTML',{get:()=>markup,set(value){
        markup=value;
        paints++;
        fields = new Map([...value.matchAll(/<input id="([^"]+)"/g)].map(([,id])=>['#'+id,{id,value:''}]));
    }});
    const overlay = {
        addEventListener(type,fn){handlers[type]=fn;},
        querySelector(id){
            if (id === '#syncDialogBody') return body;
            if (id === '#syncLocalNotice') return notice;
            if (id === '#syncNavigationRecovery') return recovery;
            if (id === 'input') return fields?.values().next().value;
            if (fields?.has(id)) return fields.get(id);
            if (id === '#syncDiscardPending' && markup?.includes('id="syncDiscardPending"')) return {};
            return null;
        },
        remove(){}
    };
    ctx.document.createElement = tag => {
        assert.equal(tag,'template');
        return {content:{firstChild:overlay},set innerHTML(html){
            shell=html;
            if (html.includes('id="syncNavigationRecovery"')) recovery={hidden:true};
            if (html.includes('id="syncLocalNotice" role="alert"')) notice={textContent:'',hidden:true};
        }};
    };
    ctx.document.body = {appendChild:el=>assert.equal(el,overlay)};
    ctx.BroadcastChannel = window.BroadcastChannel = class {
        constructor(name){assert.equal(name,'pabu-space-sync');channels.push(this);}
        postMessage(data){
            messages.push(data.type);
            for (const peer of channels) if (peer !== this) queueMicrotask(()=>peer.onmessage({data:structuredClone(data)}));
        }
    };
    for (const method of ['bindSyncChannel','setSyncState','setSyncStatus']) delete app[method];
    window.__navPabuConfigPromise = Promise.resolve(config('站点默认'));
    app.downloadNavigation = text=>downloads.push(JSON.parse(text));
    app.showToast = message=>messages.push(message);
    if (home) {
        const nodes=new Map();
        for(const [tag,id] of source('public/index.html').matchAll(/<[\w-]+\b[^>]*\bid="([\w-]+)"[^>]*>/g)){
            nodes.set('#'+id,{hidden:/\shidden\b/.test(tag),setAttribute(){},remove(){},dataset:{},addEventListener(){}});
        }
        nodes.set('[data-manage-engines]',{hidden:false});
        ctx.setInterval=()=>0;
        delete window.BroadcastChannel;
        delete app.markSyncEntry;
        const get=id=>nodes.get(id)||overlay.querySelector(id);
        ctx.document.querySelector=get;
        ctx.document.getElementById=id=>get('#'+id);
        ctx.document.documentElement={dataset:{}};
        window.__pabuSiteDefaults=Promise.resolve({guestEditing:false,showClock:true});
        window.addEventListener=()=>{};
        ctx.requestAnimationFrame=fn=>fn();
        Object.assign(app,{editLayout:false,applyTheme(){},render(){},
            renderThemeDropdown(host,{onSelect}){host.choose=onSelect;},
            boundedSessionProbe:async()=>({authenticated:false}),restoreSession:async()=>{},
            bindPointerEffects(){},bindBookmarkPress(){},bindGridEdit(){}});
        const ready=setup?.(f);
        await app.init();
        await tick();
        await ready;
        assert.equal(app.guestEditing,false);
        const footer=get('#syncBtn');
        assert.equal(footer.hidden,false);
        await footer.onclick();
        const visible=id=>{
            const parent=markup?.includes('id="'+id+'"') ? markup : recovery && !recovery.hidden ? shell : '';
            return !!parent?.split('<button').slice(1).some(part=>{
                const attrs=part.split('>')[0];
                return attrs.includes('id="'+id+'"') && !/\b(hidden|disabled)\b/.test(attrs);
            });
        };
        const click=(id,dataset={})=>{
            if(id) assert.ok(visible(id),'缺少可用按钮 '+id);
            else assert.ok(markup.includes('data-sync-side="'+dataset.syncSide+'"'));
            return handlers.click({target:{id,dataset,closest:()=>null}});
        };
        return {...f,body,click,downloads,messages,get,visible};
    }
    await app.loadLocalNavigation();
    await app.loadSyncState(true);
    await app.loadSyncState();
    await app.openSyncDialog();
    const click = (id,dataset={}) => handlers.click({target:{id,dataset,closest:()=>null}});
    return {...f,body,click,downloads,messages,paints:()=>paints};
}

test('G72-01 双页正式处置按钮和 stopped 广播仅刷新失效的历史任务面板', async()=>{
    const {db} = await orphanPage(), channels=[];
    const a = await historyPanel(db,channels), b = await historyPanel(db,channels);
    const ordinary = structuredClone(db.records.get(key('ordinary')));
    const draft = b.app.config = config('第二页的编辑');
    b.app.localSettingsDraft = config('未提交设置');
    for (const f of [a,b]) {
        assert.match(f.body.innerHTML,/id="syncDiscardPending"/);
        assert.equal(f.app.syncStatus,'local');
    }
    const decision = Promise.withResolvers();
    b.app.confirmAction = ()=>decision.promise;
    const late = b.click('syncDiscardPending');
    a.app.confirmAction = async()=>true;
    await a.click('syncDiscardPending');
    await tick();
    assert.deepEqual(a.messages,['stopped']);
    assert.equal(b.app.syncPending,null);
    assert.doesNotMatch(b.body.innerHTML,/syncDiscardPending|导出历史任务/);
    assert.match(b.body.innerHTML,/id="syncPassphrase"/);
    assert.match(b.body.innerHTML+b.messages.join(''),/其他标签页.*历史任务/);
    const saved = structuredClone(db.records);
    const paints = b.paints();
    decision.resolve(true);
    await late;
    a.app.notifySyncPeers('stopped');
    await tick();
    assert.equal(b.paints(),paints,'重复消息不能重建正在输入的口令框');
    assert.equal(b.app.config,draft);
    assert.deepEqual(b.app.localSettingsDraft,config('未提交设置'));
    assert.deepEqual(db.records,saved);
    assert.deepEqual(db.records.get(key('ordinary')),ordinary);
    assert.equal(saved.get(key('sync')).revision,11);
    assert.ok(!b.calls.includes('upload'));
});

test('G72-01 较早广播读取迟到不得恢复已移除任务或回退修订', async()=>{
    const {db} = await orphanPage(), channels = [];
    const a = await historyPanel(db,channels), b = await historyPanel(db,channels);
    const read = b.app.localStore.readSync.bind(b.app.localStore);
    const previous = await read(), delayed = Promise.withResolvers();
    b.app.localStore.readSync = () => delayed.promise;
    a.app.notifySyncPeers('stopped');
    await tick();
    b.app.localStore.readSync = read;
    a.app.confirmAction = async()=>true;
    await a.click('syncDiscardPending');
    await tick();
    assert.equal(b.app.syncRecordRevision,11);
    const paints = b.paints();
    delayed.resolve(previous);
    await tick();
    assert.equal(b.app.syncRecordRevision,11);
    assert.equal(b.app.syncPending,null);
    assert.equal(b.paints(),paints);
});

async function syncOnlyHistory(home=false) {
    const db = database();
    db.records = new Map();
    const old = client(db,legacy);
    const content = {config:config('历史唯一正文'),modules:{}};
    const pending = {operationId:crypto.randomUUID(),payloadKey:key(content),content,createdAt:Date.now(),baseRevision:1};
    await old.writeSync({connection:{spaceId:'A',generation:1,revision:1,deviceToken:'synthetic'},
        connEpoch:1,pending,claim:{id:'former',at:1},recovery:point('local','备份')},0,0);
    await old.writeSync({connection:null,connEpoch:2},1,1);
    assert.equal(db.version,1);
    assert.deepEqual([...db.records.keys()],[key('sync')]);
    assert.deepEqual(structuredClone((await old.readSync()).pending),pending);
    const f = await historyPanel(db,[],home);
    assert.equal(db.version,2);
    assert.equal(f.app.localRevision,0);
    assert.match(f.app.localError,/未能保存到本机/);
    assert.equal(db.records.has(key('ordinary')),false);
    return {...f,db,pending};
}

for (const stage of ['直接放弃','先保存','并发首写']) test('G72-02 历史写入器仅同步记录 '+stage,async()=>{
    const {app,click,db,pending,downloads,body,messages} = await syncOnlyHistory();
    const prior = structuredClone(db.records);
    await click('',{syncSide:'pending'});
    assert.deepEqual(downloads,[{schemaVersion:1,config:pending.content.config}]);
    app.confirmAction = async()=>false;
    await click('syncDiscardPending');
    assert.deepEqual(db.records,prior);
    const input = app.config = config('保留页面编辑');
    if (stage === '先保存') {
        assert.equal(await app.saveLocalNavigation(),true);
        assert.equal(app.localRevision,1);
        assert.deepEqual(db.records.get(key('sync')),prior.get(key('sync')));
    }
    app.confirmAction = async()=>{
        if (stage === '并发首写') await client(db).write(config('其他标签'),0);
        return true;
    };
    await click('syncDiscardPending');
    assert.equal(app.config,input);
    if (stage === '并发首写') {
        assert.match(messages.at(-1),/重新核对/);
        assert.equal(db.records.get(key('ordinary')).config.searchEngines[0].name,'其他标签');
        assert.deepEqual(db.records.get(key('sync')),prior.get(key('sync')));
        assert.match(body.innerHTML,/syncDiscardPending/);
        return;
    }
    const result = await app.localStore.readSync();
    assert.equal(result.pending,null);
    assert.equal(result.claim,null);
    assert.equal(result.connEpoch,2);
    assert.equal(result.revision,3);
    assert.deepEqual(structuredClone(result.recovery),prior.get(key('sync')).recovery);
    assert.match(body.innerHTML,/id="syncPassphrase"/);
    if (stage === '直接放弃') {
        assert.equal(db.records.has(key('ordinary')),false);
        assert.ok(app.localError);
        assert.equal(await app.saveLocalNavigation(),true);
    }
    assert.deepEqual(db.records.get(key('ordinary')).config,input);
    assert.equal(app.localRevision,1);
});

test('G72-02 缺失普通记录时仍拒绝其他任务、普通写入及换代', async()=>{
    const {db,app,pending} = await syncOnlyHistory();
    const prior = structuredClone(db.records);
    const guard = {localRevision:0,discardPendingId:pending.operationId,isCurrent:()=>true};
    for (const patch of [
        {guard:{localRevision:0},claim:null},
        {guard:{...guard,discardPendingId:'other'},pending:null,claim:null},
        {guard:{...guard,localRevision:1},pending:null,claim:null},
        {guard,pending:null,claim:null,recovery:null},
        {guard,pending:null,claim:null,connEpoch:3},
        {guard,pending:null,claim:null,connection:{spaceId:'B',deviceToken:'other'}}
    ]) {
        await assert.rejects(app.localStore.writeSync(patch,2,2));
        assert.deepEqual(db.records,prior);
    }
});

async function historyService(t, existing=true, home=false) {
    const f=await syncOnlyHistory(home);
    const {app,ctx,window}=f;
    const server = await require('./helpers/installation').installation(t);
    const password = crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie = (await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const {invite} = await (await server.request('/api/admin/sync-invites',{cookie,body:{}})).json();
    const requests = [], input = {value:crypto.randomUUID()+'Ab9!'};
    ctx.navigator = {onLine:true};
    window.crypto = crypto;
    if (!home) ctx.document.querySelector = id=>id.startsWith('#syncPassphrase') ? input :
        id==='#syncInvite' ? {value:invite.code} : null;
    if (!home) ctx.document.getElementById = id=>id==='syncResetPassphrase'?input:null;
    ctx.fetch = (url,opts)=>{
        requests.push([opts.method || 'GET',url]);
        return fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base}});
    };
    const proof = await app.deriveSyncProof(input.value);
    const first = existing && await (await server.request('/api/sync/space/create',{body:{proof,inviteCode:invite.code,
        operationId:crypto.randomUUID(),config:config('另一端'),modules:app.localModulePayload()}})).json();
    if (existing) assert.ok(first.spaceId);
    const devices=async()=> {
        const list=await (await server.request('/api/admin/sync-spaces?limit=5',{cookie})).json();
        return list.spaces.map(row=>[row.activeDevices,row.generation]);
    };
    const fill=id=>{f.get('#'+id).value=id==='syncInvite'?invite.code:input.value;};
    return {...f,first,requests,devices,fill,server,cookie};
}

test('G72-02 隔离 HTTP 历史任务明确放弃后保存并重新接入，零配置提交',async t=>{
    const {app,db,click,body,requests,first} = await historyService(t);
    await click('syncCheck');
    assert.deepEqual(requests,[]);
    app.confirmAction = async()=>true;
    await click('syncDiscardPending');
    assert.equal(app.hasOrphanPending(),false);
    app.config = config('新的本机输入');
    assert.equal(await app.saveLocalNavigation(),true);
    await click('syncCheck');
    assert.match(body.innerHTML,/id="syncCompare"/);
    await click('syncCompare');
    assert.equal(app.syncConnection?.spaceId,first.spaceId,app.syncError);
    assert.notEqual(app.syncConnection.deviceToken,first.deviceToken);
    assert.equal(app.syncConflict.cloud.config.searchEngines[0].name,'另一端');
    assert.deepEqual(db.records.get(key('ordinary')).config,app.config);
    assert.equal(db.records.get(key('sync')).pending,null);
    assert.deepEqual(requests,[['POST','/api/sync/space/check'],['POST','/api/sync/space/connect'],['GET','/api/sync/config']]);
});

for(const action of ['syncCompare','syncCreate','syncResetDevices']){
    test('G72-02-A 仅同步记录放弃后直接授权 '+action,async t=>{
        const existing=action!=='syncCreate';
        const {app,db,click,body,requests,first,devices,downloads,messages}=await historyService(t,existing);
        app.confirmAction=async()=>true;
        await click('syncDiscardPending');
        const input=app.config=config('未保存的合成输入');
        const prior=structuredClone(db.records);
        const before=await devices();
        assert.deepEqual(before,existing?[[1,1]]:[]);
        await click('syncCheck');
        assert.ok(body.innerHTML.includes('id="'+action+'"'),app.syncError);
        const submit=async()=>{
            await click(action);
            if(action==='syncResetDevices' && body.innerHTML.includes('id="syncResetConfirm"')) await click('syncResetConfirm');
        };
        await submit();
        const after=await devices();
        console.log(action,{before,after,requests});
        assert.deepEqual(requests,[['POST','/api/sync/space/check']]);
        assert.deepEqual(after,before);
        assert.match(messages.at(-1)||body.innerHTML,/先保存本机导航/);
        const notice=app.syncDialogEl.querySelector('#syncLocalNotice');
        assert.match(notice.textContent,/先保存本机导航/);
        assert.equal(notice.hidden,false);
        db.failPut=true;
        assert.equal(await app.saveLocalNavigation(),false);
        await submit();
        assert.deepEqual(db.records,prior);
        assert.equal(requests.length,1);
        assert.equal(app.config,input);
        app.exportLocalNavigation();
        assert.deepEqual(downloads.at(-1).config,input);
        db.failPut=false;
        assert.equal(await app.saveLocalNavigation(),true);
        assert.equal(app.localRevision,1);
        await submit();
        assert.equal(notice.hidden,true);
        const target={syncCompare:'space/connect',syncCreate:'space/create',syncResetDevices:'device/reset'}[action];
        assert.deepEqual(requests.filter(([method])=>method==='POST'),
            [['POST','/api/sync/space/check'],['POST','/api/sync/'+target]]);
        assert.ok(app.syncConnection,app.syncError);
        assert.deepEqual(await devices(),action==='syncCompare'?[[2,1]]:existing?[[1,2]]:[[1,1]]);
        assert.deepEqual(db.records.get(key('ordinary')).config,input);
        if(existing){
            assert.equal(app.syncConnection.spaceId,first.spaceId);
            assert.deepEqual(structuredClone(app.syncConflict.local.config),input);
            assert.deepEqual(structuredClone(app.syncConflict.cloud.config),config('另一端'));
        }
        assert.ok(!requests.some(([method,url])=>method==='POST' && url==='/api/sync/config'));
    });
}

test('G72-02-A 重置派生期间本机保存失败须在授权前复核',async t=>{
    const {app,db,click,requests,devices,messages}=await historyService(t);
    app.confirmAction=async()=>true;
    await click('syncDiscardPending');
    assert.equal(await app.saveLocalNavigation(),true);
    await click('syncCheck');
    await click('syncResetDevices');
    const gate=Promise.withResolvers();
    const derive=app.deriveSyncProof.bind(app);
    app.deriveSyncProof=async password=>{await gate.promise;return derive(password);};
    const pending=click('syncResetConfirm');
    assert.ok(app.syncBusy);
    app.config=config('派生时的新稿');
    db.failPut=true;
    assert.equal(await app.saveLocalNavigation(),false);
    gate.resolve();
    await pending;
    assert.deepEqual(requests,[['POST','/api/sync/space/check']]);
    assert.deepEqual(await devices(),[[1,1]]);
    assert.equal(app.syncBusy,false);
    assert.match(messages.at(-1),/先保存本机导航/);
    assert.deepEqual(app.config,config('派生时的新稿'));
});

for (const order of ['旧修订拒绝','同修订旧请求拒绝','当前读取拒绝']) {
    test('G72-01-A 双页广播 '+order,async()=>{
        const {db}=await orphanPage(), channels=[];
        const a=await historyPanel(db,channels), b=await historyPanel(db,channels);
        const read=b.app.localStore.readSync.bind(b.app.localStore);
        const gate=Promise.withResolvers();
        let reads=0;
        const delay=async()=>{
            b.app.localStore.readSync=()=>{reads++;return gate.promise;};
            a.app.notifySyncPeers('stopped');
            await tick();
            b.app.localStore.readSync=read;
            assert.equal(reads,1);
        };
        if(order==='旧修订拒绝') await delay();
        a.app.confirmAction=async()=>true;
        await a.click('syncDiscardPending');
        await tick();
        assert.equal(b.app.syncRecordRevision,11);
        if(order!=='旧修订拒绝') await delay();
        if(order==='同修订旧请求拒绝'){
            a.app.notifySyncPeers('stopped');
            await tick();
        }
        const field=()=>b.app.syncDialogEl.querySelector('#syncPassphrase');
        const input=field(), paints=b.paints(), count=b.messages.length;
        input.value='SyntheticInput84!';
        gate.reject(Error('合成读取中止'));
        await tick();
        assert.equal(b.app.syncRecordRevision,11);
        assert.equal(b.app.syncPending,null);
        assert.equal(b.paints(),paints);
        assert.equal(field(),input);
        assert.equal(field().value,'SyntheticInput84!');
        if(order==='当前读取拒绝') assert.match(b.messages.at(-1),/未能读取本机同步状态/);
        else assert.equal(b.messages.length,count);
        const {textContent:text,hidden}=b.app.syncDialogEl.querySelector('#syncLocalNotice');
        assert.equal(hidden,order!=='当前读取拒绝');
        if(order==='当前读取拒绝') assert.match(text,/未能读取本机同步状态/);
        else assert.equal(text,'');
        assert.equal(db.records.get(key('sync')).revision,11);
    });
}

for(const reason of ['paused','disabled'])for(const mismatch of ['missing','spaceId','deviceToken','generation','connEpoch'])
test('86PAB16 B 历史任务治理与恢复 '+reason+' '+mismatch,async()=>{
    const db=database(2),sync=db.records.get(key('sync'));
    delete sync.connection.comparison;
    const owner={spaceId:'A',deviceToken:'synthetic',generation:3,connEpoch:6};
    if(mismatch!=='missing')sync.pending.owner={...owner,[mismatch]:typeof owner[mismatch]==='number'?9:'other'};
    const before=structuredClone(db.records),polls=new Map();
    const {app,ctx,window,calls}=page(db);
    ctx.navigator={onLine:true};
    ctx.setInterval=(fn,ms)=>{polls.set(fn,ms);return fn;};
    ctx.clearInterval=id=>polls.delete(id);
    delete app.startSyncPolling;
    delete app.stopSyncTimers;
    delete app.setSyncState;
    app.renderSyncDialog=app.showToast=()=>{};
    window.API.get=async()=>{throw Object.assign(Error(reason),reason==='paused'?
        {status:503,code:'sync_paused'}:{status:403,code:'space_disabled'});};
    window.API.post=async()=>calls.push('post');
    await app.loadLocalNavigation();
    await app.loadSyncState();
    function preserved(){
        assert.equal(app.pendingNeedsReview(),true);
        for(const field of ['pending','connection','recovery','otherRecovery'])
            assert.deepEqual(app['sync'+field[0].toUpperCase()+field.slice(1)],sync[field]);
        assert.deepEqual(db.records,before);
        assert.deepEqual(calls.filter(c=>['post','upload','schedule'].includes(c)),[]);
    }
    preserved();
    assert.equal(app.syncHalted,reason);
    assert.equal(app.syncState,'halted');
    assert.deepEqual([...polls.values()],reason==='paused'?[300000]:[]);
    window.API.get=async()=>({config:config('云端'),modules:{},generation:3,revision:5});
    await app.syncPullCheck();
    preserved();
    assert.equal(app.syncHalted,null);
    assert.equal(app.syncStatus,'conflict');
    assert.deepEqual([...polls.values()],[30000]);
});

async function guestRecovery(t,existing=true) {
    const f=await historyService(t,existing,true);
    const {app,click,downloads,pending,get,visible}=f;
    for(const id of ['#layoutBtn','#localDoneBtn','[data-manage-engines]']) assert.equal(get(id).hidden,true);
    assert.ok(get('#localNavigationTools').hidden);
    assert.match(source('public/index.html'),/<section id="localNavigationTools"[^>]* hidden>[\s\S]*?id="localImportBtn"/);
    assert.equal(visible('syncSaveNavigation'),false);
    await click('',{syncSide:'pending'});
    assert.deepEqual(downloads.pop(),{schemaVersion:1,config:pending.content.config});
    app.confirmAction=async()=>false;
    await click('syncDiscardPending');
    assert.equal(visible('syncSaveNavigation'),false);
    app.confirmAction=async()=>true;
    await click('syncDiscardPending');
    assert.equal(app.syncPending,null);
    return f;
}

test('G95 访客编辑关闭后从同步入口导出原稿并重试首写再连接',async t=>{
    const {app,click,get,visible,db,requests,downloads,devices,fill}=await guestRecovery(t);
    const original=structuredClone(app.config);
    fill('syncPassphrase');
    fill('syncPassphraseConfirm');
    const field=get('#syncPassphrase');
    db.failPut=true;
    await click('syncSaveNavigation');
    assert.ok(app.localError);
    assert.ok(get('#syncPassphrase')===field && field.value.length>0);
    assert.equal(db.records.has(key('ordinary')),false);
    await click('syncExportNavigation');
    assert.deepEqual(downloads,[{schemaVersion:1,config:original}]);
    db.failPut=false;
    await click('syncSaveNavigation');
    assert.equal(app.localRevision,1);
    assert.deepEqual(db.records.get(key('ordinary')).config,original);
    assert.deepEqual(structuredClone(app.config),original);
    assert.ok(get('#syncPassphrase')===field && field.value.length>0);
    assert.equal(visible('syncSaveNavigation'),false);
    assert.equal(visible('syncExportNavigation'),false);
    for(const id of ['#layoutBtn','#localDoneBtn','[data-manage-engines]']) assert.equal(get(id).hidden,true);
    assert.ok(get('#localNavigationTools').hidden);
    assert.deepEqual(requests,[]);
    assert.deepEqual(await devices(),[[1,1]]);
    await click('syncCheck');
    await click('syncCompare');
    assert.deepEqual(await devices(),[[2,1]]);
    assert.deepEqual(structuredClone(app.syncConflict.local.config),original);
    assert.deepEqual(requests.filter(([method])=>method==='POST').map(r=>r[1]),['/api/sync/space/check','/api/sync/space/connect']);
});

function holdOrdinaryWrite(db){
    const started=Promise.withResolvers();
    db.holdWrite=(commit,abort)=>{
        delete db.holdWrite;
        started.resolve({commit,abort});
    };
    return started.promise;
}

for(const action of ['syncCompare','syncCreate','syncResetDevices']) {
    test('G95 首次写入尚未完成时连续点击 '+action,async t=>{
        const existing=action!=='syncCreate';
        const {app,click,db,requests,devices,fill,visible}=await guestRecovery(t,existing);
        fill('syncPassphrase');
        fill('syncPassphraseConfirm');
        await click('syncCheck');
        if(!existing) fill('syncInvite');
        const started=holdOrdinaryWrite(db);
        const saving=click('syncSaveNavigation');
        const tx=await started;
        assert.equal(app.localPending,1);
        for(let i=0;i<3;i++) await click(action);
        assert.equal(visible('syncResetConfirm'),false);
        assert.equal(db.records.has(key('ordinary')),false);
        assert.deepEqual(requests,[['POST','/api/sync/space/check']]);
        assert.deepEqual(await devices(),existing?[[1,1]]:[]);
        tx.commit();
        await saving;
        assert.equal(app.localRevision,1);
        assert.equal(requests.length,1);
        await click(action);
        if(action==='syncResetDevices'){
            fill('syncResetPassphrase');
            await click('syncResetConfirm');
        }
        const target={syncCompare:'space/connect',syncCreate:'space/create',syncResetDevices:'device/reset'}[action];
        assert.deepEqual(requests.filter(r=>r[0]==='POST'),[['POST','/api/sync/space/check'],['POST','/api/sync/'+target]]);
        assert.deepEqual(await devices(),action==='syncCompare'?[[2,1]]:existing?[[1,2]]:[[1,1]]);
        assert.ok(app.syncConnection);
    });
}

for (const outcome of ['commit','abort']) test('G95 重置派生结束时普通事务仍在途 '+outcome,{timeout:10000},async t=>{
    const {app,click,get,fill,db,requests,devices,visible}=await guestRecovery(t);
    app.config.themeStyle='liquid';
    await click('syncSaveNavigation');
    const saved=structuredClone(db.records.get(key('ordinary')));
    fill('syncPassphrase');
    fill('syncPassphraseConfirm');
    await click('syncCheck');
    await click('syncResetDevices');
    fill('syncResetPassphrase');
    const gate=Promise.withResolvers(), entered=Promise.withResolvers();
    const derive=app.deriveSyncProof.bind(app);
    app.deriveSyncProof=async value=>{
        const proof=await derive(value);
        entered.resolve();
        await gate.promise;
        return proof;
    };
    const confirming=click('syncResetConfirm');
    await entered.promise;
    // 合成交错，交付已排队的主题选择回调，普通保存仍由首页原事件触发。
    const started=holdOrdinaryWrite(db);
    const saving=get('#homeThemeSwitcher').choose('classic');
    const tx=await started;
    gate.resolve();
    await confirming;
    assert.equal(app.localPending,1);
    assert.equal(app.syncBusy,false);
    assert.equal(visible('syncResetConfirm'),true);
    assert.deepEqual(requests,[['POST','/api/sync/space/check']]);
    assert.deepEqual(await devices(),[[1,1]]);
    tx[outcome]();
    await saving;
    assert.equal(app.localPending,0);
    assert.equal(requests.length,1);
    fill('syncResetPassphrase');
    await click('syncResetConfirm');
    if(outcome==='abort'){
        assert.ok(app.localError);
        assert.deepEqual(db.records.get(key('ordinary')),saved);
        assert.deepEqual(await devices(),[[1,1]]);
        assert.equal(requests.length,1);
    } else {
        assert.equal(app.localRevision,2);
        assert.equal(db.records.get(key('ordinary')).config.themeStyle,'classic');
        assert.deepEqual(await devices(),[[1,2]]);
        assert.deepEqual(requests.filter(r=>r[0]==='POST'),[['POST','/api/sync/space/check'],['POST','/api/sync/device/reset']]);
    }
});

// PAB-05 同一组落点走两套正式事件，再核对普通记录与后台变更通知。
async function bookmarkDropSurface(admin, touch, ids=['one','two']) {
    const db=database(2);
    db.records.clear();
    const original={...config('合成引擎'),categories:[
        {id:'a',name:'甲',bookmarks:ids.map(id=>({id,title:id,url:'https://example.test/'+id}))},
        {id:'b',name:'乙',bookmarks:[]}
    ]};
    await client(db).write(original,0);
    const {app,window,ctx}=page(db);
    const listeners={}, controls={}, nodes=[];
    const listen=(type,fn)=>(listeners[type]??=[]).push(fn);
    const grid={addEventListener:listen,contains:n=>nodes.includes(n),querySelectorAll:()=>[]};
    const makeNode=(cat,bm)=>{
        const classes=new Set();
        const node={dataset:bm===undefined?{cat:String(cat)}:{bm:String(bm)},focus(){},
            classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c)},
            closest:s=>s==='.category'?sections[cat]:s==='.bookmark'&&bm!==undefined?node:null,
            classes};
        nodes.push(node);
        return node;
    };
    const sections=[makeNode(0),makeNode(1)], cards=ids.map((_,i)=>makeNode(0,i));
    let hit,hold,paints=0,dirty=0;
    window.addEventListener=listen;
    ctx.document.querySelector=id=>id==='#grid'||id==='#siteGrid'?grid:id.startsWith('#local')?(controls[id]??={addEventListener(){}}):null;
    ctx.document.elementFromPoint=()=>hit;
    ctx.setTimeout=(fn,ms)=>{if(ms===400)hold=fn;};
    ctx.clearTimeout=()=>{};
    Object.assign(app,{editLayout:false,renderGrid(){paints++;},render(){},applyTheme(){},renderLocalSettings(){},
        showToast(){},showUiDialog:async({confirmText})=>confirmText==='确认撤销'});
    delete app.updateLocalBackup;
    await app.loadLocalNavigation();
    await app.loadSyncState();
    app.editLayout=true;
    app.config.categories[0].bookmarks[0].title='有效修改';
    assert.equal(await app.saveLocalNavigation(),true);
    if(admin){
        app.siteConfig=structuredClone(app.config);
        app.markConfigDirty=()=>dirty++;
        app.renderSiteEditor=app.bindBookmarkPress=()=>{};
        app.mountSiteEditor();
    }else{
        app.bindLocalNavigation();
        app.bindGridEdit();
    }
    const data=admin?app.siteConfig:app.config;
    const fire=(type,target)=>{
        const event={type,target,button:0,pointerType:touch?'touch':'mouse',pointerId:1,
            dataTransfer:{setData(){}},preventDefault(){}};
        for(const fn of listeners[type]) fn(event);
    };
    const drag=async(from,to)=>{
        const card=cards[from];
        hit=to;
        fire('pointerdown',card);
        if(touch){hold();fire('pointermove',card);}
        else {fire('dragstart',card);fire('dragover',hit);}
        assert.ok(card.classes.has('is-dragging'));
        assert.ok(hit.dataset.insert);
        if(touch) fire('pointerup',card);
        else {fire('drop',hit);fire('dragend',card);}
        await app.localQueue;
        for(const node of nodes){
            assert.equal(node.dataset.insert,undefined);
            assert.equal(node.classes.size,0);
        }
    };
    return {app,data,original,drag,cards,sections,controls,record:()=>db.records.get(key('ordinary')),
        counts:()=>({paints,dirty,revision:app.localRevision})};
}

for(const admin of [false,true]) for(const touch of [false,true]) for(const target of ['自身','紧邻后项','分类末尾']){
    test('G96 原位书签 '+(admin?'后台':'首页')+(touch?'触屏':'桌面')+target,async()=>{
        const {app,data,original,drag,cards,sections,controls,record,counts}=await bookmarkDropSurface(admin,touch);
        const before=structuredClone(record()), queue=app.localQueue;
        assert.equal(before.revision,2);
        assert.deepEqual(before.previous,original);
        await drag(target==='分类末尾'?1:0,target==='分类末尾'?sections[0]:cards[Number(target==='紧邻后项')]);
        assert.deepEqual(data,before.config);
        assert.deepEqual({...counts(),undoPreserved:key(record().previous)===key(before.previous)},
            {paints:0,dirty:0,revision:2,undoPreserved:true});
        assert.equal(app.localQueue,queue);
        assert.deepEqual(record(),before);
        await drag(0,sections[1]);
        assert.deepEqual(data.categories.map(c=>c.bookmarks.map(b=>b.id)),[['two'],['one']]);
        assert.deepEqual(counts(),{paints:1,dirty:Number(admin),revision:admin?2:3});
        if(admin) return assert.deepEqual(record(),before);
        await verifyBookmarkUndo(app,controls,record,before,data);
    });
}

async function verifyBookmarkUndo(app,controls,record,before,data){
    assert.deepEqual(record().previous,before.config);
    assert.deepEqual(record().config,data);
    assert.equal(controls['#localUndoBtn'].disabled,false);
    await controls['#localUndoBtn'].onclick();
    assert.equal(record().revision,4);
    assert.deepEqual(record().config,before.config);
    assert.deepEqual(app.config,before.config);
    assert.equal(record().previous,null);
}

for(const admin of [false,true]) for(const touch of [false,true])
for(const [direction,from,target,order] of [
    ['向前',2,0,['three','one','two','four']],
    ['向后',0,3,['two','three','one','four']]
]){
    test('PAB05 同分类书签排序 '+(admin?'后台':'首页')+(touch?'触屏':'桌面')+direction,async t=>{
        const {app,data,drag,cards,controls,record,counts}=await bookmarkDropSurface(admin,touch,['one','two','three','four']);
        const before=structuredClone(record()),queue=app.localQueue;
        const expected=structuredClone(before.config);
        const items=new Map(expected.categories[0].bookmarks.map(item=>[item.id,item]));
        expected.categories[0].bookmarks=order.map(id=>items.get(id));
        const move=t.mock.method(app,'moveBookmark');
        const write=t.mock.method(app.localStore,'write');
        await drag(from,cards[target]);
        assert.equal(move.mock.callCount(),1);
        const args=Array.from(move.mock.calls[0].arguments);
        assert.deepEqual(args.slice(0,4),[0,from,0,target]);
        assert.equal(args[4],admin?app.siteSurface:app.homeSurface);
        assert.deepEqual(data,expected);
        assert.deepEqual(counts(),{paints:1,dirty:Number(admin),revision:admin?2:3});
        assert.equal(write.mock.callCount(),admin?0:1);
        if(admin){
            assert.equal(app.localQueue,queue);
            assert.deepEqual(record(),before);
            assert.deepEqual(app.config,before.config);
            return;
        }
        assert.equal(record().revision,3);
        await verifyBookmarkUndo(app,controls,record,before,expected);
        assert.equal(write.mock.callCount(),2);
        assert.equal(write.mock.calls[1].arguments[2],true);
    });
}

for(const reason of ['paused','disabled']) for(const direction of ['Local','Cloud'])
for(const mismatch of ['missing','spaceId','deviceToken','generation','connEpoch'])
test('G97 隔离 HTTP 历史任务裁决 '+reason+' '+direction+' '+mismatch,{timeout:10000},async t=>{
    const {server,cookie,first}=await historyService(t);
    const policy=reason==='paused';
    const govern=async enabled=>{
        const path=policy?'/api/admin/sync-settings':'/api/admin/sync-spaces/'+first.spaceId+'/disable';
        const body=policy?{syncPaused:enabled}:{disabled:enabled};
        assert.equal((await server.request(path,{cookie,body})).status,200);
    };
    const db=database(2),sync=db.records.get(key('sync'));
    const {spaceId,deviceToken,generation,revision}=first;
    sync.connection={spaceId,deviceToken,generation,revision};
    sync.pending.baseRevision=revision;
    const owner={spaceId,deviceToken,generation,connEpoch:sync.connEpoch};
    if(mismatch!=='missing')sync.pending.owner={...owner,[mismatch]:typeof owner[mismatch]==='number'?9:'other'};
    const before=structuredClone(db.records), polls=new Map(), requests=[], confirmations=[];
    await govern(true);
    const {app,click,visible,calls}=await historyPanel(db,[],true,({app,ctx})=>{
        ctx.navigator={onLine:true};
        ctx.fetch=(url,opts)=>{
            requests.push([opts.method||'GET',url]);
            return fetch(server.base+url,opts);
        };
        delete app.startSyncPolling;
        delete app.stopSyncTimers;
        const ready=Promise.withResolvers(), load=app.loadSyncState.bind(app);
        app.loadSyncState=local=>{
            if(local)return load(true);
            // 首页管理员探测已绑定，单独记录同步轮询的正式回调。
            ctx.setInterval=(fn,ms)=>{polls.set(fn,ms);return fn;};
            ctx.clearInterval=id=>polls.delete(id);
            return load().then(ready.resolve,ready.reject);
        };
        app.showUiDialog=async({confirmText})=>{confirmations.push(confirmText);return true;};
        return ready.promise;
    });
    const button='syncConflict'+direction;
    const paused=()=>{
        assert.equal(app.syncHalted,reason,app.syncError);
        assert.equal(app.syncState,'halted');
        assert.ok(visible('syncRetry'));
        assert.deepEqual([...polls.values()],policy?[300000]:[]);
    };
    const recover=async()=>{
        await govern(false);
        if(policy) await [...polls.keys()][0]();
        else await click('syncRetry');
        assert.equal(app.syncHalted,null);
        assert.equal(app.syncStatus,'conflict');
        assert.ok(visible('syncConflictLocal')&&visible('syncConflictCloud'));
        assert.deepEqual([...polls.values()],[30000]);
    };
    paused();
    await recover();
    const comparison=structuredClone(app.syncConflict);
    const preserved=()=>{
        assert.equal(app.pendingNeedsReview(),true);
        assert.deepEqual(structuredClone(app.syncConflict),comparison);
        for(const field of ['pending','connection','recovery','otherRecovery'])
            assert.deepEqual(app['sync'+field[0].toUpperCase()+field.slice(1)],sync[field]);
        assert.deepEqual(db.records,before);
        assert.deepEqual(calls.filter(c=>['post','upload','schedule'].includes(c)),[]);
        assert.ok(requests.every(([method,url])=>method==='GET'&&url==='/api/sync/config'));
    };
    await govern(true);
    await click(button);
    assert.deepEqual(confirmations,[direction==='Local'?'覆盖云端':'覆盖本机']);
    assert.equal(requests.length,3);
    preserved();
    paused();
    await recover();
    assert.equal(requests.length,4);
    preserved();
    // 已恢复的普通轮询继续等待人工选择。
    await [...polls.keys()][0]();
    assert.equal(requests.length,4);
    preserved();
    // 仅删除本例临时服务创建的合成空间，验证破坏性终态仍受历史正文保护。
    assert.equal((await server.request('/api/admin/sync-spaces/'+spaceId+'/delete',{cookie,body:{}})).status,200);
    await click(button);
    assert.equal(confirmations.length,2);
    assert.equal(requests.length,5);
    assert.equal(app.syncStatus,'conflict');
    assert.match(app.syncError,/读取云端失败/);
    preserved();
});

test('候选冻结 入口清单、只读与兼容包共用新代号', t => {
    const path = require('node:path'), os = require('node:os'), ROOT = path.resolve(__dirname, '..');
    const pin = require('../scripts/storage-shell.cjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-freeze-'));
    t.after(() => fs.rmSync(root, {recursive:true, force:true}));
    for (const [dir, version] of [['public','406'], ['safe','406-safe'], ['compat','406-compat'], ['restore','407']]) {
        const base = dir === 'public' ? path.join(ROOT,dir) : path.join(root,dir);
        if (dir === 'safe') pin.rollback(base);
        if (dir === 'compat') pin.compat(base);
        if (dir === 'restore') pin.restore(base,version);
        const worker = fs.readFileSync(path.join(base,'sw.js'),'utf8');
        assert.ok(worker.startsWith("const CACHE = 'pabu-v" + version + "';"), dir);
        const html = fs.readFileSync(path.join(base,'index.html'),'utf8');
        for (const script of ['app','navigation-schema','local-navigation','share-code']) {
            assert.ok(html.includes(script+'.js?v='+version+'"'));
            assert.ok(worker.includes('/'+script+'.js?v='+version+'"'));
        }
    }
});

test('PAB37 安装只取一份同摘要首页，离线两个键均可用',async()=>{
    const {net,worker}=transition(),sw=worker('public/sw.js');
    await sw.run('install');
    assert.deepEqual(net.requests.filter(r=>['/','/index.html'].includes(r.pathname)).map(r=>r.pathname),['/']);
    net.online=false;
    for(const path of ['/','/index.html'])assert.equal(await (await sw.run('fetch',path)).text(),source('public/index.html'));
});

test('PAB37 安装复用带摘要的页面 HTTP 缓存，缺件正常取回',async()=>{
    const {net,worker,href}=transition(false),sw=worker('public/sw.js');
    const version=source('public/sw.js').match(/pabu-v(\d+)/)[1];
    const path='/core/app.js?v='+version;
    net.http.set(href(path),source('public/core/app.js'));
    net.bad='/core/app.js';
    await sw.run('install');
    const shell=net.requests.filter(r=>r.integrity);
    assert.equal(shell.length,9);
    assert.equal(shell.find(r=>r.pathname==='/wallpaper.js').integrity,integrity(source('public/wallpaper.js')));
    assert.ok(shell.every(r=>r.cache==='force-cache'));
    net.online=false;
    assert.equal(await (await sw.run('fetch',path)).text(),source('public/core/app.js'));
    assert.equal(await (await sw.run('fetch','/themes.css')).text(),source('public/themes.css'));
});

for(const broken of [false,true])test('PAB37 HTTP 旧正文强制刷新，刷新失败保留旧版 '+broken,async()=>{
    const {net,worker,href,stores}=transition(),sw=worker('public/sw.js');
    const previous=new Map([[href('/'),new Response('prior')]]);
    stores.set('pabu-v52',previous);
    net.http.set(href('/styles.css'),'stale');
    if(broken){
        net.bad='/styles.css';
        await assert.rejects(sw.run('install'),/offline/);
        assert.equal(sw.state.waiting,undefined);
        assert.equal([...stores.values()].at(-1).size,0);
    }else{
        await sw.run('install');
        net.online=false;
        assert.equal(await (await sw.run('fetch','/styles.css')).text(),source('public/styles.css'));
    }
    assert.deepEqual(net.requests.filter(r=>r.pathname==='/styles.css').map(r=>r.cache),['force-cache','reload']);
    assert.equal(await previous.get(href('/')).text(),'prior');
});

test('PAB37 运行期缺件强制整组修复，首页正文只传一次',async()=>{
    const {net,worker,href,stores}=transition(),sw=worker('public/sw.js');
    await sw.run('install');
    const cache=[...stores.values()][0];
    cache.delete(href('/index.html'));
    cache.set(href('/'),new Response('corrupt'));
    net.requests.length=0;
    assert.equal(await (await sw.run('fetch','/index.html')).text(),source('public/index.html'));
    assert.equal(net.requests.filter(r=>r.pathname==='/'||r.pathname==='/index.html').length,1);
    assert.ok(net.requests.every(r=>r.cache==='reload'&&r.integrity));
    net.online=false;
    for(const path of ['/','/index.html'])assert.equal(await (await sw.run('fetch',path)).text(),source('public/index.html'));
});

for(const phase of ['install','repair'])for(const path of ['/index.html','/.pabu-shell-integrity']){
    test('PAB37 写入失败保留完整历史并可重试 '+phase+' '+path,async t=>{
        const {worker,stores,href,net}=transition();
        net.root=historicalShell(tempShell(t),55);
        const previous=worker(net.root+'/sw.js');
        await previous.run('install');await previous.run('activate');
        const old=stores.get('pabu-v55'),before=[...old.entries()];
        net.root='public';
        const sw=worker('public/sw.js');
        const version=source('public/sw.js').match(/pabu-v\d+/)[0];
        if(phase==='repair'){
            await sw.run('install');await sw.run('activate');
            const cache=stores.get(version);
            cache.delete(href('/index.html'));
            cache.delete(href('/.pabu-shell-integrity'));
        }
        net.rejectPut=href(path);
        if(phase==='install'){
            await assert.rejects(sw.run('install'),/put failed/);
            assert.equal(sw.state.waiting,undefined);
            assert.equal(sw.state.claimed,undefined);
        }else assert.equal((await sw.run('fetch','/index.html')).status,503);
        assert.ok(net.requests.some(r=>r.pathname==='/styles.css'));
        assert.equal(stores.get('pabu-v55'),old);
        for(const [key,value] of before)assert.equal(old.get(key),value);
        net.rejectPut=null;
        if(phase==='install'){await sw.run('install');await sw.run('activate');}
        else assert.equal((await sw.run('fetch','/index.html')).status,200);
        const manifest=await stores.get(version).get(href('/.pabu-shell-integrity')).clone().json();
        assert.equal(manifest.cache,version);
        assert.equal(Object.keys(manifest.shell).length,10);
        net.online=false;
        for(const [url,digest] of Object.entries(manifest.shell))
            assert.equal(integrity(Buffer.from(await (await sw.run('fetch',url)).arrayBuffer())),digest,url);
        assert.equal(stores.get('pabu-v55'),old);
    });
}

test('PAB37 单载荷 正常安装和运行修复均从已验证首页生成四个脚本键',async()=>{
    const {worker,net,stores,href}=transition(),sw=worker('public/sw.js');
    const manifest=JSON.parse(source('public/sw.js').match(/const SHELL = (\{[^;]*\});/)[1]);
    const js=Object.keys(manifest).filter(path=>path.includes('.js?'));
    assert.equal(js.length,4);
    await sw.run('install');
    const store=[...stores.values()][0];
    for(const phase of ['安装','修复']){
        if(phase==='修复'){
            for(const path of js)store.delete(href(path));
            assert.equal((await sw.run('fetch',js[0])).status,200);
        }
        assert.deepEqual(net.requests.filter(r=>r.pathname.endsWith('.js')&&r.pathname!=='/wallpaper.js'),[],phase);
        for(const path of js){
            const response=store.get(href(path)).clone();
            assert.match(response.headers.get('Content-Type'),/javascript/);
            assert.equal(integrity(Buffer.from(await response.arrayBuffer())),manifest[path]);
        }
    }
});

test('PAB37 单载荷 正文压缩且首页不重复加载外部核心脚本',()=>{
    const html=source('public/index.html');
    const scripts=JSON.parse(require('node:zlib').gunzipSync(Buffer.from(html.match(/const packed = '([^']+)'/)[1],'base64')));
    assert.equal(scripts.length,4);
    assert.doesNotMatch(html.match(/<script[^>]*\ssrc="[^"]+"/g)?.join(' ')||'',/\.js\?v=/);
    for(const [i,name] of core.entries()){
        assert.ok(scripts[i].length<source('public/'+name).length);
        assert.equal(scripts[i],source('public/core/'+name));
    }
});

test('PAB37 单载荷 首页组件样式压缩并保留内嵌同版回退',()=>{
    const css=source('public/home-controls.css');
    assert.equal(css.trim().split('\n').length,1);
    assert.equal(JSON.parse(source('public/index.html').match(/const homeFallback = (.*);$/m)[1]),css);
});

for (const mode of ['正常','后台','解压失败','摘要不符','外部损坏','执行中断','代号错配','旧缓存留存']) {
    test('PAB37 单载荷 启动归属 '+mode, async()=>{
        const html=source('public/index.html');
        let boot=html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1];
        if(mode==='代号错配')boot=boot.replace('core/app.js?v=406','core/app.js?v=65');
        if(mode==='解压失败')boot=boot.replace(/const packed = '[^']+'/,"const packed = 'bad'");
        if(['摘要不符','外部损坏'].includes(mode)){
            const packed=boot.match(/const packed = '([^']+)'/)[1],z=require('node:zlib');
            const scripts=JSON.parse(z.gunzipSync(Buffer.from(packed,'base64')));
            scripts[3]+=' ';
            boot=boot.replace(packed,z.gzipSync(JSON.stringify(scripts)).toString('base64'));
        }
        const db=database(),before=structuredClone(db.records);
        const calls=[],executed=[],events={},loader={append(){}};
        const document={readyState:'loading',documentElement:{dataset:{}},querySelector:()=>loader,
            createElement:()=>({dataset:{},hasAttribute:()=>false}),addEventListener:(name,fn)=>events[name]=fn,
            head:{append(node){
                assert.equal(document.readyState,'interactive');
                executed.push(node.dataset.source);
                document.currentScript=node;
                try{
                    if(mode==='执行中断'&&executed.length===2)throw Error('stop');
                    // 只替换 App 构造体，保留真实脚本注册、currentScript 和启动分流。
                    const code=node.textContent.replace('class App{constructor(){',
                        'class App{constructor(){this.loadLocalNavigation=()=>{};this.version=homeVersion;return;');
                    vm.runInContext(code,ctx);
                }finally{document.currentScript=null;}
            }}};
        const ctx=vm.createContext({document,isAdminPage:mode==='后台',navigator:{},indexedDB:db,Blob,URL,
            Response,DecompressionStream,crypto,TextEncoder,atob,addEventListener(){},removeEventListener(){},
            fetch:async(path,opts)=>{
                calls.push(path);
                const bytes=source('public/'+path.split('?')[0].replace(/^\//,''));
                assert.equal(opts.integrity,integrity(bytes));
                return new Response(mode==='外部损坏'&&path.includes('/app.js')?'bad':bytes);
            }});
        if(mode==='旧缓存留存'){
            ctx.navigator.serviceWorker={controller:{}};
            ctx.caches={has:async key=>key==='pabu-v52'||key==='pabu-v406',
                match:async(_request,options)=>options.cacheName==='pabu-v406'?new Response('{}'):undefined};
        }
        ctx.window=ctx;
        vm.runInContext(boot,ctx);
        assert.deepEqual(executed,[]);
        document.readyState='interactive';
        await events.DOMContentLoaded();await tick();
        const paths=core.map(name=>'core/'+name+'?v=406');
        assert.deepEqual(calls,['解压失败','摘要不符','外部损坏'].includes(mode)?paths:[]);
        assert.deepEqual(executed,paths.slice(0,['外部损坏','代号错配'].includes(mode)?0:mode==='执行中断'?2:4));
        if(['外部损坏','执行中断','代号错配'].includes(mode)){
            assert.equal(ctx.app,undefined);
            assert.equal(db.opens,1);
        }else{
            assert.equal(ctx.app.version,'?v=406');
            assert.equal(ctx.__pabuBasicHome,undefined);
            assert.equal(db.opens,0);
        }
        await events.DOMContentLoaded();
        assert.ok(executed.length<=4);
        assert.deepEqual(db.records,before);
    });
}

for(const path of ['/index.html','/.pabu-shell-integrity','/core/app.js?v=406']){
    test('PAB37 运行期脚本缺件后续写失败，同一键重试恢复完整批次 '+path,async()=>{
        const {worker,stores,href,net}=transition(),sw=worker('public/sw.js');
        await sw.run('install');await sw.run('activate');
        const cache=stores.get('pabu-v406'),target='/core/share-code.js?v=406';
        cache.delete(href(target));cache.delete(href(path));
        net.rejectPut=href(path);
        assert.equal((await sw.run('fetch',target)).status,503);
        net.rejectPut=null;
        assert.equal((await sw.run('fetch',target)).status,200);
        assert.ok(cache.has(href(path)),path);
        net.online=false;
        const data=await cache.get(href('/.pabu-shell-integrity')).clone().json();
        for(const [url,hash] of Object.entries(data.shell))
            assert.equal(integrity(Buffer.from(await (await sw.run('fetch',url)).arrayBuffer())),hash);
    });
}

for(const version of ['406','406-compat','407'])
test('PAB37 单载荷 原样执行四份构建产物，首页只打开一次个人库且按需模块携带版本 '+version,async t=>{
    const pin=require('../scripts/storage-shell.cjs');
    const dir=version==='406'?'public':tempShell(t)+'/entry';
    if(version==='406-compat')pin.compat(dir);
    if(version==='407')pin.restore(dir,version);
    const events={},requests=[],opened=[],modules=[];
    const document={readyState:'loading',documentElement:{dataset:{},classList:{contains:()=>false}},
        addEventListener:(name,fn)=>events[name]=fn,querySelector:()=>({}),createElement:()=>({dataset:{},hasAttribute:()=>false}),
        head:{appendChild(node){modules.push(node.src);node.onload();},append(node){
            document.currentScript=node;
            try{vm.runInContext(node.textContent,ctx);}finally{document.currentScript=null;}
        }}};
    const ctx=vm.createContext({document,location:{pathname:'/'},navigator:{},isAdminPage:false,crypto,
        Response,DecompressionStream,TextEncoder,atob,AbortSignal,URL,structuredClone,
        addEventListener(){},removeEventListener(){},
        indexedDB:{open:(name,version)=>{opened.push([name,version]);return {};}},
        fetch:async path=>{requests.push(path);return Response.json({authenticated:false});}});
    ctx.window=ctx;
    const html=source(dir+'/index.html');
    vm.runInContext(html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1],ctx);
    assert.deepEqual(opened,[]);
    document.readyState='interactive';
    await events.DOMContentLoaded();
    const app=ctx.app;
    assert.ok(app);
    assert.equal(app.adminPage,false);
    assert.equal(app.transferActive,false);
    await events.DOMContentLoaded();await tick();
    assert.equal(ctx.app,app);
    assert.deepEqual(opened,[['pabu-personal',2]]);
    assert.deepEqual(requests,['/api/session']);
    assert.deepEqual(modules,[]);
    await app.loadScript('bookmark-icons.js');
    assert.deepEqual(modules,['bookmark-icons.js?v='+version]);
});

test('PAB37 单载荷 校验失败时不提交任何核心键或接管',async t=>{
    const {worker,stores,net}=transition();
    const dir=tempShell(t)+'/public';
    fs.cpSync('public',dir,{recursive:true});
    net.root=dir;
    const path=dir+'/sw.js',text=source(path);
    const broken=text.replace(/(".*\/app\.js\?v=406": ")sha384-[^"]+"/,'$1'+integrity('wrong')+'"');
    assert.notEqual(broken,text);
    fs.writeFileSync(path,broken);
    const sw=worker(path);
    await assert.rejects(sw.run('install'),/摘要错误/);
    assert.equal(sw.state.waiting,undefined);
    assert.equal([...stores.get('pabu-v406').keys()].some(k=>k.includes('/core/')||k.includes('shell-integrity')),false);
});

for(const kind of ['pin','rollback','compat','restore']){
    test('PAB37P2 拒绝历史代号且无副作用 '+kind,t=>{
        const root=tempShell(t),pin=require('../scripts/storage-shell.cjs');
        const dir=root+'/output';
        if(kind==='pin')fs.cpSync('public',dir,{recursive:true});
        const snapshot=()=>fs.readdirSync(root,{recursive:true}).sort().map(name=>{
            const file=root+'/'+name;
            return [name,fs.statSync(file).isFile()?integrity(fs.readFileSync(file)):null];
        });
        const before=snapshot();
        for(const version of ['65','56','065','0','9007199254740992']){
            assert.throws(()=>(kind==='pin'?pin:pin[kind])(dir,version),/版本|代号/);
            assert.deepEqual(snapshot(),before);
        }
    });
}

test('PAB37P2 历史根路径入口断网实际执行归档脚本',async t=>{
    const {net,worker}=transition(),opened=[];
    net.root=historicalShell(tempShell(t),55);
    const sw=worker(net.root+'/sw.js');
    await sw.run('install');await sw.run('activate');
    net.online=false;
    const ctx=vm.createContext({document:{readyState:'interactive',documentElement:{dataset:{}},querySelector:()=>({})},
        location:{pathname:'/'},navigator:{},isAdminPage:false,crypto,Response,TextEncoder,AbortSignal,URL,structuredClone,
        addEventListener(){},removeEventListener(){},fetch:async()=>Response.json({authenticated:false}),
        indexedDB:{open:(name,version)=>{opened.push([name,version]);return {};}}});
    ctx.window=ctx;
    const scripts=[...(await (await sw.run('fetch')).text()).matchAll(/<script defer src="([^"]+)" integrity="([^"]+)"/g)];
    assert.deepEqual(scripts.map(m=>m[1]),core.map(name=>name+'?v=55'));
    for(const [,src,hash] of scripts){
        const code=await (await sw.run('fetch','/'+src)).text();
        assert.equal(integrity(code),hash);
        vm.runInContext(code,ctx);
    }
    await tick();
    assert.ok(ctx.app);
    assert.deepEqual(opened,[['pabu-personal',1]]);
});

for(const failure of ['app','alias','manifest'])for(const offline of [true,false]){
    test('PAB37P2 重建工作线程后整批恢复 '+failure+' '+(offline?'断网':'联网'),async t=>{
        const {net,worker,stores,href}=transition();
        net.root=historicalShell(tempShell(t),55);
        const old=worker(net.root+'/sw.js');
        await old.run('install');await old.run('activate');
        const history=stores.get('pabu-v55'),before=[...history.entries()];
        net.root='public';
        const fresh=()=>worker('public/sw.js'),first=fresh();
        await first.run('install');await first.run('activate');
        const name=source('public/sw.js').match(/pabu-v\d+/)[0];
        const cache=stores.get(name),manifest='/.pabu-shell-integrity';
        const expected=await cache.get(href(manifest)).clone().json();
        const corePath=file=>'/core/'+file+'.js?v='+name.slice(6);
        const target=corePath('share-code');
        const path={app:corePath('app'),alias:'/index.html',manifest}[failure];
        cache.delete(href(target));cache.delete(href(path));
        net.rejectPut=href(path);
        assert.equal((await first.run('fetch',target)).status,503);
        assert.ok(cache.has(href(target)));
        assert.ok(!cache.has(href(path)));
        net.rejectPut=null;
        if(offline){
            net.online=false;
            assert.equal((await old.run('fetch','/app.js?v=55')).status,200);
            assert.equal((await fresh().run('fetch',target)).status,503);
        }
        net.online=true;
        assert.equal((await fresh().run('fetch',target)).status,200);
        assert.ok(cache.has(href(path)),path);
        assert.deepEqual(await cache.get(href(manifest)).clone().json(),expected);
        net.online=false;
        const restarted=fresh();
        assert.equal(Object.keys(expected.shell).length,10);
        for(const [key,hash] of Object.entries(expected.shell)){
            const response=await restarted.run('fetch',key);
            assert.equal(response.status,200);
            assert.equal(integrity(Buffer.from(await response.arrayBuffer())),hash);
        }
        assert.deepEqual([...stores.get('pabu-v55').entries()],before);
        assert.equal(net.posts,0);
    });
}

test('PAB37P2 断网补件未写入时原首页仍能离线打开',async()=>{
    const {worker,net,stores,href}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');await sw.run('activate');
    const name=source('public/sw.js').match(/pabu-v\d+/)[0],cache=stores.get(name);
    const target='/core/app.js?v='+name.slice(6);
    cache.delete(href(target));
    net.online=false;
    assert.equal((await sw.run('fetch',target)).status,503);
    assert.equal((await worker('public/sw.js').run('fetch','/')).status,200);
});

for(const phase of ['中途退出','离线批量获取失败','清单写回失败','脚本写回失败']){
    test('PAB37P3 缓存修复重启保留已验证首页 '+phase,async()=>{
        const {net,worker,stores,href}=transition(),fresh=()=>worker('public/sw.js');
        const sw=fresh();
        await sw.run('install');await sw.run('activate');
        const name=source('public/sw.js').match(/pabu-v\d+/)[0],cache=stores.get(name);
        const manifest='/.pabu-shell-integrity',expected=await cache.get(href(manifest)).clone().json();
        const target='/core/share-code.js?v='+name.slice(6);
        cache.delete(href(target));
        if(phase==='中途退出'){
            let signal;
            const started=new Promise(resolve=>signal=resolve);
            net.interrupt=()=>{signal();return new Promise(()=>{});};
            void sw.run('fetch',target);
            await started;
            net.interrupt=null;
        }else{
            net.online=phase!=='离线批量获取失败';
            net.rejectPut=href(phase==='脚本写回失败'?'/core/app.js?v='+name.slice(6):manifest);
            assert.equal((await sw.run('fetch',target)).status,503);
            assert.equal(net.rejectedPuts??0,net.online?1:0,'离线止于 addAll，联网时指定 put 应实际拒绝一次');
            assert.equal(cache.has(href(manifest)),false);
            if(phase==='清单写回失败'){
                for(const [path,hash] of Object.entries(expected.shell))
                    assert.equal(integrity(Buffer.from(await cache.get(href(path)).clone().arrayBuffer())),hash,path);
            }
            if(net.online)assert.ok(cache.has(href(target)));
        }
        net.online=false;
        const next=fresh();
        for(const path of ['/','/index.html','/styles.css']){
            const res=await next.run('fetch',path);
            assert.equal(res.status,200,path);
            assert.equal(integrity(Buffer.from(await res.arrayBuffer())),expected.shell[path]);
        }
        assert.equal((await next.run('fetch',target)).status,503);
        net.online=true;net.rejectPut=null;
        assert.equal((await fresh().run('fetch',target)).status,200);
        net.online=false;
        assert.deepEqual(await cache.get(href(manifest)).clone().json(),expected);
        assert.equal(net.rejectedPuts??0,['脚本写回失败','清单写回失败'].includes(phase)?1:0);
        const restored=fresh();
        for(const [path,hash] of Object.entries(expected.shell))
            assert.equal(integrity(Buffer.from(await (await restored.run('fetch',path)).arrayBuffer())),hash);
        assert.equal(net.posts,0);
    });
}

test('PAB37P3 样式等待期间预校验，DOMContentLoaded 之前零执行和零开库',async()=>{
    const html=source('public/index.html');
    const events={},checks=[],writes=[];
    const document={readyState:'loading',addEventListener:(name,fn)=>events[name]=fn,
        head:{append(){writes.push('script');}}};
    const ctx=vm.createContext({document,Response,DecompressionStream,TextEncoder,atob,
        indexedDB:{open(){writes.push('open');}},crypto:{subtle:{digest:(name,bytes)=>{
            checks.push(name);return crypto.subtle.digest(name,bytes);
        }}}});
    ctx.window=ctx;
    vm.runInContext(html.match(/<script id="storage-rescue">([\s\S]*?)<\/script>/)[1],ctx);
    for(let n=0;n<100&&checks.length<4;n++)await new Promise(r=>setTimeout(r,5));
    assert.deepEqual(checks,Array(4).fill('SHA-384'));
    assert.deepEqual(writes,[]);
    assert.equal(typeof events.DOMContentLoaded,'function');
    assert.ok(html.indexOf('id="storage-rescue"')<html.indexOf('<link rel="stylesheet"'));
});

test('PAB37P3 清单已提交而旧修复记录未清时重新核对可用键',async()=>{
    const {worker,net,stores,href}=transition();
    const sw=worker('public/sw.js');
    await sw.run('install');await sw.run('activate');
    const name=source('public/sw.js').match(/pabu-v\d+/)[0],cache=stores.get(name);
    const target='/core/share-code.js?v='+name.slice(6);
    cache.set(href('/.pabu-shell-repair'),Response.json([target]));
    cache.delete(href(target));
    net.rejectPut=href('/index.html');
    assert.equal((await sw.run('fetch',target)).status,503);
    net.online=false;
    const restarted=worker('public/sw.js');
    assert.equal((await restarted.run('fetch',target)).status,503);
    assert.equal((await restarted.run('fetch','/')).status,200);
});

test('新版预热后断网保持入口及静态资源，不缓存管理、取件和接口',async()=>{
    const sw=shell();
    await sw.run('install');
    await sw.run('activate');
    assert.equal(JSON.parse(source('public/manifest.json')).start_url,'/classic/');
    const manifest=JSON.parse(source('public/v3/manifest.json'));
    assert.equal(manifest.start_url,'/');
    assert.equal(manifest.scope,'/');
    assert.equal(sw.saved.has('https://pabu.test/v3/home.js'),false);
    await sw.run('message',{type:'warm-v3'});
    for(const path of ['/','/classic','/classic/'])assert.equal(await (await sw.read(path)).text(),source('public/index.html'));
    for(const file of ['home.js','home.css','share.css','ui.css','surfaces.css','sky.webp','manifest.json']){
        const response=await sw.read('/v3/'+file);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(fs.readFileSync('public/v3/'+file)),file);
    }
    for(const path of ['/v3','/v3/','/v3/admin/','/v3/share/','/admin','/admin/','/classic/admin','/classic/admin/','/share','/share/','/classic/share','/classic/share/','/share.html','/p/abc','/f/abc','/api/session','/v3/?code=abc'])assert.equal(sw.read(path),undefined);
});

for(const owner of ['重试','嵌套','口令'])test('恢复区保存成功隐藏前只归还区内焦点 '+owner,async t=>{
    const {app,ctx,click,db}=await guestRecovery(t);
    const dialog=app.syncDialogEl,query=dialog.querySelector.bind(dialog);
    const recovery=query('#syncNavigationRecovery'),retry={},other={};
    recovery.contains=el=>el===retry;
    const close={focus(options){
        assert.equal(recovery.hidden,false);
        assert.equal(options.preventScroll,true);
        ctx.document.activeElement=close;
    }};
    dialog.querySelector=id=>id==='#syncClose'?close:query(id);
    ctx.document.activeElement=retry;
    const started=holdOrdinaryWrite(db);
    const saving=click('syncSaveNavigation');
    const tx=await started;
    if(owner!=='重试')ctx.document.activeElement=owner==='嵌套'?other:query('#syncPassphrase');
    const expected=owner==='重试'?close:ctx.document.activeElement;
    tx.commit();
    await saving;
    assert.equal(recovery.hidden,true);
    assert.ok(ctx.document.activeElement===expected);
});

test('V3 一级图标开关持久化后重新读取个人导航，不改其他字段',async()=>{
    const db=database(),{app}=page(db);
    db.records.delete(key('sync'));
    await app.loadLocalNavigation();
    await app.loadSyncState();
    app.v3=true;
    app.render=()=>{};
    app.showToast=assert.fail;
    const before=structuredClone(app.config);
    const home=source('src/v3/home.tsx');
    const toggle=vm.runInNewContext('('+home.slice(home.indexOf('async function toggleIcons('),home.indexOf('async function edit('))+')',
        {app,setIssue(message){if(message)assert.fail(message);},setIconBusy(){}});
    for(const value of [true,false]){
        await toggle(value);
        const next=page(db).app;
        await next.loadLocalNavigation();
        assert.deepEqual(next.config,{...before,showBookmarkIcons:value});
        assert.ok(!app.editLayout&&!app.localSettingsDraft);
    }
});

test('缓存核心启动期间更新配置，组件超时后迟到不得覆盖已恢复网格',async()=>{
    const sw=shell();
    await sw.run('install');
    await sw.run('activate');
    const version=source('public/sw.js').match(/pabu-v(\d+)/)[1];
    const code=await (await sw.read('/core/app.js?v='+version)).text();
    let release,aborted;
    const {writes}=await require('./helpers/home-start.cjs')((app,signal,env)=>{
        app.config={categories:[{id:'g',name:'分类',bookmarks:[{title:'超时前更新',url:'https://example.test/latest'}]}]};
        app.render();
        assert.equal(env.writes.length,0);
        const late=new Promise(resolve=>{release=()=>{aborted=signal.aborted;resolve();};});
        env.expire();
        return late;
    },code);
    release();
    await tick();
    assert.equal(aborted,true);
    assert.equal(writes.length,1);
    assert.ok(writes[0][0].includes('超时前更新'));
    assert.ok(writes[0][0].includes('https://example.test/latest'));
});

for (const scenario of ['同版','云端推进','本机改名','本机改为经典','模块修改']) {
    test('旧主题同步基线 ' + scenario, async () => {
        const db=database(2), {app,ctx,calls}=page(db);
        delete app.syncPayload;
        const old={...config('旧配置'),themeStyle:'prism'};
        const local=structuredClone(old);
        if(scenario==='本机改名')local.searchEngines[0].name='未上传';
        if(scenario==='本机改为经典')local.themeStyle='classic';
        db.records.get(key('ordinary')).config=local;
        const sync=db.records.get(key('sync'));
        delete sync.connection.comparison;
        sync.claim=sync.pending=null;
        sync.uploadedPayloadKey=app.syncPayloadKey(app.syncPayload(old));
        if(scenario==='模块修改')app.localModulePayload=()=>({enabled:['changed'],widgets:[],settings:{}});
        const same=scenario==='同版';
        const cloud={config:same?old:config('远端'),modules:{enabled:[],widgets:[],settings:{}},revision:same?5:6,generation:3};
        ctx.navigator={onLine:true};
        ctx.fetch=async()=>Response.json(cloud);
        Object.assign(app,{notifySyncPeers(){},renderSyncDialog(){},render(){},applyTheme(){},updateLocalStatus(){}});
        await app.loadLocalNavigation();
        await app.loadSyncState();
        const dirty=!same && scenario!=='云端推进';
        assert.equal(app.syncStatus,dirty?'conflict':'synced');
        assert.equal(app.config.searchEngines[0].name,scenario==='云端推进'?'远端':local.searchEngines[0].name);
        assert.equal(calls.includes('upload'),false);
        if(!dirty)assert.equal(calls.includes('schedule'),false);
        if(dirty)assert.equal(app.syncUploadedPayloadKey,sync.uploadedPayloadKey);
    });
}

test('CACHE-001 控制器变更拦截迟到授权和未提交事务，恢复后允许离线写入',async()=>{
    const db=database(2);
    const worker=new EventTarget();
    const window={NavigationSchema:schema,navigator:{serviceWorker:worker},MessageChannel,setTimeout,clearTimeout};
    vm.runInNewContext(source(writer),{window,indexedDB:db,structuredClone});
    const store=new window.LocalNavigation({version:2});
    const change=readOnly=>{
        worker.controller={postMessage(message,[port]){
            assert.equal(message.type,'pabu-write-mode');
            port.postMessage({readOnly});
            port.close();
        }};
        worker.dispatchEvent(new Event('controllerchange'));
    };
    const original=structuredClone(db.records);
    change(false);
    worker.controller.postMessage=(_,[port])=>{
        change(true);
        port.postMessage({readOnly:false});
        port.close();
    };
    await assert.rejects(store.write(config('迟到'),4),{code:'readonly'});
    await assert.rejects(store.writeSync({},8,6),{code:'readonly'});
    assert.deepEqual(db.records,original);
    change(false);
    db.holdWrite=()=>change(true);
    await assert.rejects(store.write(config('提交前'),4),{code:'readonly'});
    assert.deepEqual(db.records,original);
    db.holdWrite=null;
    change(false);
    assert.equal((await store.write(config('恢复'),4)).revision,5);
    assert.equal(store.pendingWrites.size,0);
});

function modeFixture(initialController) {
    const db=database(2), fixture=page(db);
    const {app,window,ctx}=fixture;
    const worker=new EventTarget();
    worker.controller=initialController;
    const navigator={serviceWorker:worker,onLine:false};
    Object.assign(window,{navigator,MessageChannel,setTimeout,clearTimeout,app});
    ctx.navigator=navigator;
    const switchTo=controller=>{
        worker.controller=controller;
        worker.dispatchEvent(new Event('controllerchange'));
    };
    const reply=readOnly=>({postMessage(_, [port]){port.postMessage({readOnly});port.close();}});
    app.localStore=new window.LocalNavigation({version:2});
    return {...fixture,db,worker,switchTo,reply,store:app.localStore};
}

test('CACHE-001 普通离线可写，只读后控制器丢失或迟到消息不能解锁',async()=>{
    const {store,reply,switchTo,db}=modeFixture();
    await store.write(config('离线'),4);
    switchTo(reply(true));
    await assert.rejects(store.write(config('拒绝'),5),{code:'readonly'});
    switchTo(null);
    await assert.rejects(store.write(config('失联'),5),{code:'readonly'});
    let release;
    switchTo({postMessage(_, [port]){release=()=>{port.postMessage({readOnly:false});port.close();};}});
    const task=store.write(config('迟到'),5);
    await tick();
    switchTo(reply(true));
    release();
    await assert.rejects(task,{code:'readonly'});
    assert.equal(db.records.get(key('ordinary')).revision,5);
    switchTo(reply(false));
    assert.equal((await store.write(config('已恢复'),5)).revision,6);
});

test('CACHE-001 已提交但完成事件未到，切换后返回真实修订且不重提',async()=>{
    const {store,switchTo,reply}=modeFixture();
    let starts=0;
    store.open=async()=>({transaction(){
        starts++;
        const tx={objectStore:()=>({get(){const r={};queueMicrotask(()=>{
            r.onsuccess({target:{result:undefined}});
            switchTo(reply(true));
            tx.oncomplete();
        });return r;},put(){}}),abort(){throw new Error('已提交');}};
        return tx;
    }});
    assert.equal((await store.write(config('已提交'),0)).revision,1);
    assert.equal(starts,1);
});

test('CACHE-001 旧网络结果跨只读和恢复后失效，禁止发出写请求',async()=>{
    const {app,store,window,ctx,switchTo,reply}=modeFixture();
    let sent=0;
    ctx.fetch=async()=>{sent++;throw Error('不应发出');};
    const before=app.syncNetworkGuard();
    switchTo(reply(true));
    await assert.rejects(store.writeSync({},8,6),{code:'readonly'});
    await assert.rejects(window.API.post('/api/sync/config',{}));
    assert.equal(sent,0);
    assert.equal(app.canRunOrdinarySync(),false);
    switchTo(reply(false));
    await store.write(config('恢复'),4);
    assert.equal(before.current(),false);
    assert.equal(app.canRunOrdinarySync(),true);
});

test('CACHE-001 初始化无记录和已排队保存跨代次不落盘',async()=>{
    const {app,db,window,switchTo,reply}=modeFixture();
    db.records.clear();
    let release;
    window.__navPabuConfigPromise=new Promise(resolve=>release=resolve);
    const loading=app.loadLocalNavigation();
    await tick();
    switchTo(reply(true));
    switchTo(reply(false));
    release(config('迟到初始化'));
    await loading;
    assert.equal(db.records.size,0);
    assert.match(app.localError,/只读/);
    app.showToast=()=>{};
    app.localQueue=new Promise(resolve=>release=resolve);
    const saving=app.saveLocalNavigation();
    switchTo(reply(true));
    switchTo(reply(false));
    release();
    assert.equal(await saving,false);
    assert.equal(db.records.size,0);
});

test('CACHE-001 同一控制器对象重新接管也不能沿用旧代次授权',async()=>{
    const {switchTo,store,reply}=modeFixture();
    const pending=[];
    const worker={postMessage(_, [port]){pending.push(port);}};
    switchTo(worker);
    const old=store.write(config('已过期'),4);
    await tick();
    switchTo(reply(true));
    await tick();
    switchTo(worker);
    await tick();
    assert.equal(pending.length,2);
    pending[0].postMessage({readOnly:false});
    pending[0].close();
    await assert.rejects(old,{code:'readonly'});
    assert.equal(store.writeBlocked,true);
    pending[1].postMessage({readOnly:false});
    pending[1].close();
    await store.modeRequest.promise;
    assert.equal(store.writeBlocked,false);
    switchTo(null);
    await assert.rejects(store.write(config('控制器失联'),4),{code:'readonly'});
    switchTo(reply(false));
    assert.equal((await store.write(config('普通离线'),4)).revision,5);
});

for (const initial of ['首次询问中','已确认可写']) {
    test('C9 '+initial+'失联，导航、同步记录与上传均等待当前控制器授权',async()=>{
        let release;
        const first={postMessage(_, [port]){
            release=readOnly=>{port.postMessage({readOnly});port.close();};
        }};
        const {store,db,ctx,window,switchTo,reply,app}=modeFixture(first);
        let sent=0;
        ctx.fetch=async()=>{sent++;throw Error('模拟发送');};
        const pending=store.modeRequest.promise;
        if (initial==='已确认可写') {
            release(false);
            await pending;
            assert.equal(app.canRunOrdinarySync(),true);
        }
        const original=structuredClone(db.records);
        switchTo(null);
        if (initial==='首次询问中') {
            release(true);
            await assert.rejects(pending,{code:'readonly'});
        }
        await assert.rejects(store.write(config('草稿'),4),{code:'readonly'});
        await assert.rejects(store.writeSync({claim:null},8,6),{code:'readonly'});
        await assert.rejects(window.API.post('/api/sync/config',{}),{code:'readonly'});
        assert.equal(sent,0);
        assert.equal(app.canRunOrdinarySync(),false);
        assert.deepEqual(db.records,original);
        switchTo(first);
        const stale=store.checkMode(first);
        switchTo(reply(true));
        release(false);
        await assert.rejects(stale,{code:'readonly'});
        await assert.rejects(store.write(config('草稿'),4),{code:'readonly'});
        switchTo(reply(false));
        assert.equal((await store.write(config('草稿'),4)).revision,5);
        await store.writeSync({claim:null},8,6);
        assert.equal(db.records.get(key('sync')).revision,9);
        await assert.rejects(window.API.post('/api/sync/config',{}));
        assert.equal(sent,1);
    });
}

test('C9 控制器超时后同一控制器重试，迟到授权不能覆盖只读',async()=>{
    const {store,window,switchTo}=modeFixture();
    let expire,answer;
    window.setTimeout=fn=>{expire=fn;};
    const worker={postMessage(_, [port]){
        answer=readOnly=>{port.postMessage({readOnly});port.close();};
    }};
    switchTo(worker);
    await tick();
    const old=answer, request=store.modeRequest.promise;
    expire();
    await assert.rejects(request,{code:'readonly'});
    const retry=store.checkMode(worker);
    old(false);
    answer(true);
    await assert.rejects(retry,{code:'readonly'});
    assert.equal(store.writeBlocked,true);
    const recovery=store.checkMode(worker);
    answer(false);
    await recovery;
    assert.equal(store.writeBlocked,false);
});

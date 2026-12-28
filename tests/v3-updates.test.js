'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const updates = import('../src/v3/updates.mjs');

async function setup(t) {
    const { monitorUpdates } = await updates;
    const state = { requests:0, reloads:0, prepares:0, version:'0.10.16', reports:[] };
    const globals = {
        navigator:{ onLine:true },
        window:Object.assign(new EventTarget(), {location:{reload(){state.reloads++;}}}),
        document:Object.assign(new EventTarget(), {readyState:'complete', hidden:false, querySelector:()=>null}),
        localStorage:{getItem:()=>state.saved, setItem:(_,value)=>{state.saved=value;}},
        fetch:async (url, options)=>{
            state.requests++;
            state.url=url;
            state.cache=options.cache;
            return Response.json({version:state.version});
        }
    };
    for (const [name,value] of Object.entries(globals)) {
        const old = Object.getOwnPropertyDescriptor(globalThis,name);
        Object.defineProperty(globalThis,name,{value,configurable:true});
        t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
    }
    state.tab = ()=>monitorUpdates('0.10.16',value=>state.reports.push(value),async ()=>{
        state.prepares++;
        if(state.fail)throw Error();
        return null;
    });
    return state;
}

test('版本号按数字比较且拒绝回退与无效数据', async ()=>{
    const {newer}=await updates;
    assert.ok(newer('0.10.0','0.9.99'));
    for(const value of [null,'0.9.99','0.10.0','0.11.0-dev','1.2'])
        assert.equal(newer(value,'0.10.0'),false);
});

test('首屏后前台检查，同源标签页共享六小时，手动检查可立即执行',async t=>{
    const state=await setup(t),a=state.tab(),b=state.tab();
    document.readyState='loading';
    a.start();
    assert.equal(state.requests,0);
    document.readyState='complete';
    document.hidden=true;
    window.dispatchEvent(new Event('load'));
    assert.equal(state.requests,0);
    document.hidden=false;
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.all([a.check(),b.check()]);
    assert.equal(state.requests,1);
    assert.equal(state.url,'/api/version');
    assert.equal(state.cache,'no-store');
    assert.equal(state.prepares,0);
    assert.deepEqual(state.reports,[]);
    await b.check(true);
    assert.equal(state.reports.at(-1).message,'已是最新版本');
    assert.equal(state.requests,2);
    state.saved=JSON.stringify({at:Date.now()-21600000});
    await a.check();
    assert.equal(state.requests,3);
    a.stop();
    state.saved=null;
    window.dispatchEvent(new Event('online'));
    assert.equal(state.requests,3);
});

test('下载失败保持静默，返回前台不重复下载，手动重试成功后仅确认才刷新',async t=>{
    const state=await setup(t),a=state.tab();
    state.version='0.10.17';
    state.fail=true;
    await a.check();
    await a.check();
    assert.equal(state.prepares,1);
    assert.deepEqual(state.reports,[]);
    state.fail=false;
    await a.check(true);
    assert.equal(state.reports.at(-1).version,state.version);
    a.dismiss();
    assert.equal(state.reports.at(-1).dismissed,true);
    a.apply(()=>'正在同步');
    assert.equal(state.reloads,0);
    assert.equal(state.reports.at(-1).message,'正在同步');
    a.apply(()=>'');
    assert.equal(state.reloads,1);
});

test('同步、编辑、草稿、传输和保存期间保护当前页面',async t=>{
    await setup(t);
    const {refreshBlock}=await updates;
    const app={hasLocalDraft:()=>false,hasPasteDraft:()=>false};
    assert.equal(refreshBlock(app),'');
    for(const key of ['syncPending','syncRestoring','syncConflict','syncUploadInFlight','syncChecking',
        'syncAdopting','syncBusy','localPending','localError','transferActive','workspace','localSettingsSaving'])
        assert.ok(refreshBlock({...app,[key]:true}),key);
    assert.ok(refreshBlock({...app,hasLocalDraft:()=>true}));
    assert.ok(refreshBlock({...app,hasPasteDraft:()=>true}));
});

test('下载超过前台等待时间，接管后只核验缓存，不轮询或自动刷新',async t=>{
    const state=await setup(t)
    state.version='0.10.17'
    const {monitorUpdates}=await updates
    const service=navigator.serviceWorker=Object.assign(new EventTarget(),{controller:{}})
    let expire
    const original=setTimeout
    t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
        if(ms===30000){expire=fn;return}
        return original(fn,ms,...args)
    })
    document.readyState='loading'
    const a=monitorUpdates('0.10.16',v=>state.reports.push(v),async(version,signal,stage)=>{
        stage?.('install')
        expire()
        throw Error()
    })
    a.start()
    document.readyState='complete'
    await a.check(true)
    assert.equal(state.reports.at(-1).busy,false)
    assert.equal(state.reports.at(-1).version,undefined)
    assert.equal(JSON.parse(state.saved).version,undefined)
    let checks=0
    service.controller={postMessage({version},[port]){checks++;port.postMessage({ready:version});port.close()}}
    service.dispatchEvent(new Event('controllerchange'))
    await a.check()
    assert.equal(checks,1)
    assert.equal(state.requests,1)
    assert.equal(state.reports.at(-1).version,state.version)
    assert.equal(state.reloads,0)
    a.apply(()=>'')
    assert.equal(state.reloads,1)
    a.stop()
})

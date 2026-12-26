'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const base = 'http://127.0.0.1:12345';
const atNavigation = new Error('模拟导航边界');

// 注册原脚本的所有用例，在第一次导航处停止。只允许内存中的安装和页面。
function suite(name, source, onStart, request) {
    const file = require.resolve('./browser/' + name + '.cjs');
    const local = createRequire(file);
    const cases = [], events = [];
    const mocks = {
        'node:test': (title, run) => cases.push({ title, run }),
        'node:fs': { writeFileSync() {} },
        bcrypt: { hash: async () => 'fixture' },
        '../helpers/installation': { installation: async () => ({
            dir: '/synthetic', base, start: async () => { events.push('start'); onStart?.(); },
            request: request || (async () => ({ status: 200, headers: { get: () => 'fixture=1' } }))
        }) }
    };
    function load(id) {
        if (Object.hasOwn(mocks, id)) return mocks[id];
        if (id === '../helpers/governance-pages.cjs') {
            const helper = local(id);
            return { ...helper, governancePages: (t, options) => helper.governancePages(t, options, source) };
        }
        if (id.startsWith('node:')) return local(id);
        throw Error('未授权加载 ' + id);
    }
    const script = { require: load, URL };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), script);
    return { cases, events, script };
}

function scope() {
    const hooks = [];
    return { after: fn => hooks.push(fn), finish: async () => {
        for (const hook of hooks.splice(0)) await hook();
    } };
}

for (const [name, counts] of [['site-editor', [2, 1]], ['sync-governance', [2, 1, 1, 2, 2, 1, 2]]]) {
    test(name + ' 缺少授权时先提示接入方法，全程零服务启动', async () => {
        const { cases, events } = suite(name, null);
        assert.equal(cases.length, counts.length);
        for (const { run } of cases) await assert.rejects(run(scope()), /PABU_GOVERNANCE_PAGES/);
        assert.deepEqual(events, []);
    });
}

const helper = require('./helpers/governance-pages.cjs');

function isolated() {
    const events = new (require('node:events').EventEmitter)();
    const calls = [];
    let url = 'about:blank', closed = false;
    const context = {
        pages: () => closed ? [] : [page],
        close: async () => { calls.push('close'); closed = true; }
    };
    const page = {
        on: events.on.bind(events), off: events.off.bind(events),
        url: () => url, context: () => context, isClosed: () => closed,
        route: async () => calls.push('route'),
        unroute: async () => calls.push('unroute'),
        setDefaultTimeout: ms => calls.push(ms),
        setViewportSize: async ({ width, height }) => calls.push([width, height]),
        goto: async target => { url = target; calls.push(target); throw atNavigation; },
        async evaluateHandle(fn) {
            return {handleValue:await page.evaluate(fn), async dispose(){calls.push('dispose');this.handleValue=null;}};
        },
        evaluate: async () => { calls.push('cleanup'); return true; }
    };
    return { page, events, context, calls, move: target => { url = target; } };
}

for (const [name, counts] of [['site-editor', [2, 1]], ['sync-governance', [2, 1, 1, 2, 2, 1, 2]]]) {
    test(name + ' 使用仓库页池逐例分配，首个导航失败也清理全部独占上下文', async () => {
        const fixtures = Array.from({ length: counts.reduce((n, v) => n + v, 0) }, isolated);
        const provider = helper.authorizedPool(fixtures.map(f => f.page));
        const { cases } = suite(name, provider);
        let offset = 0;
        for (const [i, count] of counts.entries()) {
            const t = scope();
            await assert.rejects(cases[i].run(t), error => error === atNavigation);
            await t.finish();
            const first = fixtures[offset];
            const site = name === 'site-editor';
            assert.deepEqual(first.calls, [site ? [1440, 900] : [1280, 720], site ? 10000 : 8000, base + '/classic/', 'cleanup', 'close']);
            if (count === 2) assert.deepEqual(fixtures[offset+1].calls, [[1280, 720], 'close']);
            offset += count;
        }
        await assert.rejects(helper.governancePages(scope(), {count:1}, provider), /不足/);
    });
}
test('旧提供器仍可按原签名填入两页，脚本取页保留原数组', async () => {
    const pages = [isolated().page, isolated().page];
    const t = scope();
    const selected = await helper.governancePages(t, {count:2}, current => {
        assert.equal(current, t);
        return pages;
    });
    selected.shift();
    assert.equal(pages.length, 2);
    await t.finish();
});
test('获取整组页面后先验明独占空白状态，再调整视口', async () => {
    for (const invalid of ['重复', '共享', '关闭', '非空白', '缺页', '无页面']) {
        const a = isolated(), b = isolated();
        let pages = [a.page,b.page];
        if (invalid === '重复') pages[1] = a.page;
        if (invalid === '共享') b.context.pages = () => [b.page, {}];
        if (invalid === '关闭') b.page.isClosed = () => true;
        if (invalid === '非空白') b.move('https://example.invalid/private');
        if (invalid === '缺页') pages.pop();
        if (invalid === '无页面') pages = null;
        const t = scope();
        await assert.rejects(helper.governancePages(t, { count: 2 }, () => pages), /授权|独占|空白|不足|关闭|重复/);
        await t.finish();
        assert.deepEqual(a.calls, []);
        assert.deepEqual(b.calls, []);
    }
});

// 在独立 VM 中加载真实提供器，完全隔离宿主环境变量、全局对象及模块解析。
function adapter(config, source, legacy) {
    const file = require.resolve('./helpers/governance-pages.cjs');
    const loaded = [], exports = {};
    const host = {
        process: { env: { PABU_GOVERNANCE_PAGES: config } },
        module: { exports }, URL, pabuGovernancePages: legacy,
        require(id) {
            if (id === 'node:path') return require(id);
            loaded.push(id);
            if (id === '/authorized/pages.cjs') return source;
            throw Error('fixture');
        }
    };
    vm.runInNewContext(fs.readFileSync(file,'utf8'),host);
    return { ...host.module.exports, loaded };
}

test('原命令通过显式绝对路径接入授权页，支持同进程注册和历史注入',async()=>{
    for (const mode of ['module','register','legacy']) {
        const first = isolated(), second = isolated();
        const pages = [first.page, second.page];
        const api = adapter(mode==='module'?'/authorized/pages.cjs':undefined, pages,
            mode==='legacy'?()=>[pages.shift()]:undefined);
        if (mode==='register') api.registerAuthorizedPages(pages);
        for (const fixture of [first,second]) {
            const t = scope();
            const [page] = await api.governancePages(t,{count:1});
            assert.equal(page,fixture.page);
            await t.finish();
            assert.equal(fixture.calls.at(-1),'close');
        }
        assert.deepEqual(api.loaded,mode==='module'?['/authorized/pages.cjs']:[]);
    }
});
test('相对路径、端点、缺失模块和无效导出提供明确错误，无隐式接管',async()=>{
    for(const config of ['./pages.cjs','ws://example.invalid','/missing.cjs','/authorized/pages.cjs']){
        const api=adapter(config,{});
        await assert.rejects(api.governancePages(scope(),{count:1}),/绝对路径|加载失败|导出/);
        if(!config.startsWith('/')) assert.deepEqual(api.loaded,[]);
    }
});

test('视口设置失败仍释放两台设备，关闭单台失败不阻断其余清理',async()=>{
    const a=isolated(),b=isolated(),t=scope();
    a.page.setViewportSize=async()=>{throw Error('viewport');};
    a.context.close=async()=>{throw Error('close');};
    await assert.rejects(helper.governancePages(t,{count:2},()=>[a.page,b.page]),/viewport/);
    await assert.rejects(t.finish(),e=>e.errors?.[0]?.message==='close');
    assert.deepEqual(b.calls,['close']);
});
test('拒绝重复上下文、非页面对象，错误指向接入契约',async()=>{
    const fixture=isolated(),t=scope();
    await helper.governancePages(t,{count:1},()=>[fixture.page]);
    await assert.rejects(helper.governancePages(scope(),{count:1},()=>[fixture.page]),/重复/);
    await t.finish();
    await assert.rejects(helper.governancePages(scope(),{count:1},()=>[{}]),/授权.*页面/);
});
test('清理前复核来源、上下文独占、在途写入与传输，保护后加入的页面',async()=>{
    for(const mode of ['origin','shared','busy','save','late','draft']){
        const f=isolated(),t=scope(),log=[];
        const app={adminPage:true,transferActive:mode==='busy',configSaving:mode==='save',
            configDirty:true,syncPolicyDraft:{syncPaused:true},
            clearPrivateState(){log.push('discard');this.configDirty=false;this.syncPolicyDraft=null;}};
        f.page.evaluate=async(fn,arg)=>{
            const safe=vm.runInNewContext('('+fn.toString()+')(arg)',{arg,location:{origin:base},window:{app,document:{querySelector:()=>null}}});
            if(mode==='late') f.context.pages=()=>[f.page,{}];
            return safe;
        };
        await helper.governancePages(t,{count:1,origin:()=>base},()=>[f.page]);
        f.move(mode==='origin'?'https://example.invalid/':base+'/admin');
        if(mode==='shared') f.context.pages=()=>[f.page,{}];
        await assert.rejects(t.finish(),/清理失败/);
        assert.equal(f.page.isClosed(),false,mode);
        assert.deepEqual(log,[]);
        assert.equal(app.configDirty,true);
        assert.deepEqual(app.syncPolicyDraft,{syncPaused:true});
    }
});

test('第一台设置视口时第二台被占用，停止操作并只释放仍归本例的页面',async()=>{
    const a=isolated(),b=isolated(),t=scope();
    a.page.setViewportSize=async()=>b.move('https://example.invalid/');
    await assert.rejects(helper.governancePages(t,{count:2},()=>[a.page,b.page]),/空白/);
    await assert.rejects(t.finish(),/清理失败/);
    assert.deepEqual(a.calls,['close']);
    assert.deepEqual(b.calls,[]);
});
test('两例间已使用上下文即使更换页面也不能继承',async()=>{
    const a=isolated(),b=isolated(),t=scope();
    await helper.governancePages(t,{count:1},()=>[a.page]);
    b.page.context=()=>a.context;
    const pages=a.context.pages;
    a.context.pages=()=>[b.page];
    await assert.rejects(helper.governancePages(scope(),{count:1},()=>[b.page]),/重复/);
    a.context.pages=pages;
    await t.finish();
    assert.deepEqual(b.calls,[]);
});

test('临时服务准备期间上下文出现其他标签，两份脚本均在导航前拒绝接管', async()=>{
    for(const name of ['site-editor','sync-governance']){
        const a=isolated(), b=isolated(), t=scope();
        const {cases}=suite(name,()=>[a.page,b.page],()=>{a.context.pages=()=>[a.page,{}];});
        await assert.rejects(cases[0].run(t),/独占/);
        assert.deepEqual(a.calls.length,1);
        await assert.rejects(t.finish(),/清理失败/);
        assert.equal(a.page.isClosed(),false);
        assert.equal(b.page.isClosed(),true);
    }
});

test('Node 实际加载外部授权模块，after 在下一例前清理完整页组', t => {
    const path = require('node:path');
    const { execFileSync } = require('node:child_process');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pabu-pages-'));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    const file = path.join(dir, 'pages.cjs');
    fs.writeFileSync(file, `${isolated.toString()}
        const pages = [isolated(), isolated()];
        module.exports = (_t, { count }) => pages.slice(0,count).map(f => f.page);
        module.exports.fixtures = pages;`);
    const script = path.join(dir, 'check.cjs');
    fs.writeFileSync(script, `
        const test = require('node:test');
        const assert = require('node:assert/strict');
        const {governancePages} = require(${JSON.stringify(require.resolve('./helpers/governance-pages.cjs'))});
        test('acquire',async t=>{
            const pages = await governancePages(t,{count:2});
            assert.equal(pages.length,2);
            pages.shift();
        });
        test('released',()=>{
            const {fixtures} = require(process.env.PABU_GOVERNANCE_PAGES);
            for(const f of fixtures) assert.deepEqual(f.calls,[[1280,720],'close']);
        });`);
    const output = execFileSync(process.execPath, ['--test','--test-reporter=tap',script], {
        encoding:'utf8', env:{PABU_GOVERNANCE_PAGES:file}
    });
    assert.match(output,/# pass 2\b/);
});

for (const end of ['success','failure','timeout','dirty','late-dirty','unknown']) {
    test('G06B 归还前解除本例路由、收起同步编辑并复核防误关 '+end,async()=>{
        const f=isolated(), t=scope(), log=[];
        const app={
            syncDialogEl:{}, editLayout:true, policyUnconfirmed:end==='unknown',
            async closeSyncDialog(){log.push('dialog');this.syncDialogEl=null;},
            async cancelEditSession(){log.push('editor');this.editLayout=false;}
        };
        const window={app,document:{querySelector:()=>end==='dirty' || (end==='late-dirty' && !app.editLayout) ? {} : null}};
        f.page.evaluate=async(fn,arg)=>vm.runInNewContext('('+fn.toString()+')(arg)',{arg,location:{origin:base},window});
        const handler=()=>{};
        f.page.route=async()=>log.push('route');
        f.page.unroute=async(pattern,fn)=>{
            assert.equal(pattern,'**/api/sync/config');
            assert.equal(fn,handler);
            log.push('unroute');
        };
        await helper.governancePages(t,{count:1,origin:()=>base},()=>[f.page]);
        f.move(base);
        const remove=await helper.trackSyncRoute(f.page,handler);
        if(end==='success')await remove();
        if(end==='dirty'||end==='late-dirty'||end==='unknown'){
            await assert.rejects(t.finish(),/清理失败/);
            assert.equal(f.page.isClosed(),false);
        }else{
            await t.finish();
            assert.equal(f.page.isClosed(),true);
        }
        if(end==='dirty'||end==='unknown') assert.deepEqual(log,['route','unroute']);
        else assert.deepEqual(log,['route','unroute','dialog','editor']);
    });
}

test('G06Bhook Node 实际断言失败和超时均触发 after', t=>{
    const path=require('node:path');
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'gov-after-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,'run.cjs');
    fs.writeFileSync(file,`
        const test=require('node:test'), assert=require('node:assert/strict');
        const helper=require(${JSON.stringify(require.resolve('./helpers/governance-pages.cjs'))});
        ${isolated.toString()}
        for(const mode of ['success','failure','timeout']) test(mode,{timeout:100},async t=>{
            const f=isolated();
            f.context.close=async()=>console.log('released '+mode);
            global.window={document:{querySelector:()=>null},app:{syncDialogEl:{},async closeSyncDialog(){
                this.syncDialogEl=null;console.log('dismiss '+mode);
            }}};
            f.page.evaluate=async(fn,arg)=>{
                global.location={origin:arg.base};
                return fn(arg);
            };
            await helper.governancePages(t,{count:1,origin:()=>'${base}'},()=>[f.page]);
            f.move('${base}');
            if(mode==='failure') assert.fail('synthetic failure');
            if(mode==='timeout') await new Promise(r=>setTimeout(r,250));
        });
    `);
    const result=require('node:child_process').spawnSync(process.execPath,['--test','--test-reporter=tap',file],{env:{},encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stdout,/synthetic failure/);
    assert.match(result.stdout,/testTimeoutFailure/);
    for(const mode of ['success','failure','timeout']){
        assert.match(result.stdout,new RegExp('dismiss '+mode));
        assert.match(result.stdout,new RegExp('released '+mode));
    }
});

test('G06A 配额用例在启动前验证网络拦截和解除能力',async()=>{
    for(const key of ['route','unroute']){
        const f=isolated();
        f.page.route=f.page.unroute=async()=>{};
        delete f.page[key];
        const {cases,events}=suite('sync-governance',()=>[f.page]);
        const t=scope();
        await assert.rejects(cases.find(c=>c.title.includes('写满被拒')).run(t),/网络拦截/);
        assert.deepEqual(events,[]);
        await t.finish();
        assert.equal(f.page.isClosed(),true);
    }
});

function runtimePage(){
    const f=isolated(),actions=[];
    const locator={
        locator(){return this;},first(){return this;},
        async count(){return 1;},async waitFor(){},
        async fill(){actions.push('fill');},async click(){actions.push('click');}
    };
    Object.assign(f.page,{
        goto:async url=>{actions.push(url);f.move(url);},
        locator:()=>locator,waitForFunction:async()=>{},
        reload:async()=>actions.push('reload'),
        keyboard:{press:async()=>actions.push('key')},
        setViewportSize:async()=>actions.push('viewport')
    });
    return {...f,actions};
}

for(const scriptName of ['site-editor','sync-governance']){
    test('运行期 管理登录拒绝跟随外部来源 '+scriptName,async()=>{
        const f=runtimePage(),s=scope();
        const {script}=suite(scriptName,()=>[f.page]);
        const [page]=await helper.governancePages(s,{count:1,origin:()=>base},()=>[f.page]);
        await page.goto(base);
        f.move('https://other.invalid/admin');
        const error=await (script.loginAdmin||script.adminPanel)(page).catch(e=>e);
        assert.deepEqual(f.actions,['viewport',base]);
        assert.match(error.message,/来源|归属/);
        await assert.rejects(s.finish(),/清理失败/);
        assert.deepEqual(f.calls,[]);
    });
}

for(const change of ['origin','shared','context','blank','closed']){
    test('运行期 已取定位器和设备操作复核交付对象 '+change,async()=>{
        const f=runtimePage(),b=isolated(),t=scope();
        let expected=base;
        const [page]=await helper.governancePages(t,{count:2,origin:()=>expected},()=>[f.page,b.page]);
        await page.goto(base);
        const field=page.locator('form').locator('input').first();
        const keyboard=page.keyboard;
        if(change==='origin'){expected='https://other.invalid';f.move(expected);}
        if(change==='shared')f.context.pages=()=>[f.page,{}];
        if(change==='context')f.page.context=()=>({pages:()=>[f.page],close:async()=>f.calls.push('foreign-close')});
        if(change==='blank')f.move('about:blank');
        if(change==='closed')f.page.isClosed=()=>true;
        for(const action of [()=>field.fill('fixture'),()=>field.click(),()=>page.reload(),
            ()=>page.setViewportSize({width:320,height:640}),()=>page.goto(base),()=>keyboard.press('Escape'),()=>page.evaluate(()=>true)]){
            await assert.rejects(async()=>action(),/授权|来源|归属|独占|关闭/);
        }
        assert.deepEqual(f.actions,['viewport',base]);
        await assert.rejects(t.finish(),/清理失败/);
        assert.deepEqual(f.calls,[]);
        assert.deepEqual(b.calls,[[1280,720],'close']);
    });
}

test('运行期 目标只允许固定来源，导航返回发现越界立即停止',async()=>{
    const f=runtimePage(),t=scope();
    const [page]=await helper.governancePages(t,{count:1,origin:()=>base},()=>[f.page]);
    await page.goto(base);
    await assert.rejects(async()=>page.goto('https://other.invalid/admin'),/来源/);
    assert.deepEqual(f.actions,['viewport',base]);
    f.page.goto=async url=>{f.actions.push(url);f.move('https://other.invalid/home');};
    await assert.rejects(async()=>page.goto('/admin'),/来源/);
    assert.equal(f.actions.at(-1),base+'/admin');
    await assert.rejects(t.finish(),/清理失败/);
});

for(const state of ['empty','destroyed','replaced','new-context','unknown']){
    test('原页提前关闭时按交付上下文回收 '+state,async()=>{
        const a=isolated(),b=isolated(),t=scope();
        let destroyed=false;
        a.context.once=(name,fn)=>{assert.equal(name,'close');a.destroy=fn;};
        const [page]=await helper.governancePages(t,{count:2,origin:()=>base},()=>[a.page,b.page]);
        a.page.isClosed=()=>true;
        a.context.pages=()=>{
            if(state==='unknown'||destroyed)throw Error('无法核验');
            return state==='replaced'?[{}]:[];
        };
        if(state==='destroyed'){destroyed=true;a.destroy?.();}
        if(state==='new-context')a.page.context=()=>({pages:()=>[],close:()=>assert.fail('不可关闭新上下文')});
        if(state==='empty'||state==='destroyed')await t.finish();
        else await assert.rejects(t.finish(),/清理失败/);
        assert.deepEqual(a.calls,[[1280,720],...(state==='empty'?['close']:[])]);
        assert.deepEqual(b.calls,[[1280,720],'close']);
        await assert.rejects(async()=>page.goto(base),/关闭|结束|归属/);
    });
}

test('既有操作失去归属后即使原页关闭也保留现场',async()=>{
    const a=isolated(),t=scope();
    const [page]=await helper.governancePages(t,{count:1,origin:()=>base},()=>[a.page]);
    a.move('https://other.invalid/');
    await assert.rejects(async()=>page.evaluate(()=>true),/来源/);
    a.page.isClosed=()=>true;
    a.context.pages=()=>[];
    await assert.rejects(t.finish(),/清理失败/);
    assert.deepEqual(a.calls,[[1280,720]]);
});

function cleanupFixture(){
    const f=isolated(),log=[];
    const app={adminPage:true,configDirty:false,syncDialogEl:{},editLayout:true,
        async closeSyncDialog(){log.push('dialog');this.syncDialogEl=null;},
        async cancelEditSession(){log.push('edit');this.editLayout=false;},
        clearPrivateState(){log.push('discard');this.configDirty=false;}};
    f.page.evaluate=async(fn,arg)=>vm.runInNewContext('('+fn.toString()+')(arg)',{
        arg,location:{origin:base},window:{app,document:{querySelector:()=>null}}
    });
    return {...f,app,log};
}
for(const flag of ['syncBulkBusy','syncUploadInFlight','syncBusy','resettingSpaces','localSettingsSaving','themeStyleSaving','hasPasteDraft']){
    test('收尾 写入或草稿保护 '+flag,async()=>{
        // 单独的在途标记也必须阻止清理，避免管理草稿掩盖检查失效。
        for (const [settled, dirty] of [[false, true], [false, false], [true, false]]) {
            const a=cleanupFixture(),b=isolated(),t=scope();
            await helper.governancePages(t,{count:2,origin:()=>base},()=>[a.page,b.page]);
            a.move(base+'/admin');
            a.app[flag]=flag==='resettingSpaces'?new Set(['fixture']):flag==='hasPasteDraft'?()=>true:true;
            a.app.configDirty = dirty;
            if(settled){
                a.app[flag]=flag==='resettingSpaces'?new Set():flag==='hasPasteDraft'?()=>false:false;
                await t.finish();
                assert.deepEqual(a.log,['dialog','edit','discard']);
                assert.equal(a.page.isClosed(),true);
            }else{
                await assert.rejects(t.finish(),/清理失败/);
                assert.equal(a.app.configDirty, dirty);
                assert.deepEqual(a.log,[]);
                assert.equal(a.page.isClosed(),false);
            }
            assert.equal(b.page.isClosed(),true);
        }
    });
}
for(const change of ['origin','context','busy']){
    test('收尾 异步收起对话框后复核 '+change,async()=>{
        const a=cleanupFixture(),t=scope();
        await helper.governancePages(t,{count:1,origin:()=>base},()=>[a.page]);
        a.move(base);
        a.app.closeSyncDialog=async()=>{
            a.log.push('dialog');a.app.syncDialogEl=null;
            if(change==='origin')a.move('https://other.invalid');
            if(change==='context')a.context.pages=()=>[a.page,{}];
            if(change==='busy')a.app.syncUploadInFlight=true;
        };
        await assert.rejects(t.finish(),/清理失败/);
        assert.deepEqual(a.log,['dialog']);
        assert.equal(a.page.isClosed(),false);
    });
}
test('批量停用脚本等待列表刷新、勾选清空、目标行停用和任务结束',()=>{
    const src=fs.readFileSync(require.resolve('./browser/sync-governance.cjs'),'utf8');
    const tail=src.slice(src.lastIndexOf('assert.equal(disabledNow'));
    const match=tail.match(/await admin\.waitForFunction\(([\s\S]+?), spaceId,/);
    assert.ok(match,'需要批量任务完成判据');
    const id='fixture',row={id,disabled:true},box={checked:false,disabled:true};
    const app={syncBulkBusy:false,spacesRequest:{blocked:false},syncSpacesSelected:new Set(),syncSpaces:[row]};
    const document={querySelector:selector=>selector.includes(id)?box:null};
    const ready=vm.runInNewContext('('+match[1]+')',{window:{app,document:{querySelector:()=>null}},document});
    assert.ok(ready(id));
    for(const [obj,key] of [[app,'syncBulkBusy'],[app.spacesRequest,'blocked'],[box,'checked'],[box,'disabled'],[row,'disabled']]){
        obj[key]=!obj[key];assert.ok(!ready(id),key);obj[key]=!obj[key];
    }
    app.syncSpacesSelected.add(id);assert.ok(!ready(id));
    app.syncSpacesSelected.clear();row.id='other';assert.ok(!ready(id));
});

test('网络拦截绑定本例来源，接管后停止处理请求', async () => {
    const f = runtimePage(), t = scope();
    let callback, hits = 0;
    f.page.route = async (_, fn) => { callback = fn; };
    const [page] = await helper.governancePages(t, {count:1, origin:()=>base}, () => [f.page]);
    await page.goto(base);
    await helper.trackSyncRoute(page, () => hits++);
    const route = {request:()=>({url:()=>base+'/api/sync/config'})};
    await callback(route);
    f.move('https://other.invalid/');
    await assert.rejects(async () => callback(route), /来源/);
    assert.equal(hits, 1);
    await assert.rejects(t.finish(), /清理失败/);
});

test('清理因在途任务保留现场后，原测试无法继续执行', async () => {
    const f = cleanupFixture(), t = scope();
    const [page] = await helper.governancePages(t, {count:1, origin:()=>base}, () => [f.page]);
    f.move(base);
    f.app.syncBulkBusy = true;
    await assert.rejects(t.finish(), /清理失败/);
    await assert.rejects(async () => page.setViewportSize({width:320,height:640}), /结束/);
    assert.deepEqual(f.calls, [[1280,720]]);
});

test('宿主多交付的页面由宿主继续保管', async () => {
    const a = isolated(), b = isolated(), t = scope();
    const api = adapter('/authorized/pages.cjs', () => [a.page, b.page]);
    await api.governancePages(t, {count:1, origin:()=>base});
    await t.finish();
    assert.deepEqual(a.calls, [[1280,720],'close']);
    assert.deepEqual(b.calls, []);
});

for (const mode of ['input','unavailable','late']) test('G06C 清稿前核对后台遗留输入 '+mode, async () => {
    const a = cleanupFixture(), b = isolated(), t = scope();
    let field = mode === 'input' ? {value:'未完成'} : null;
    const document = {querySelector: () => field};
    const window = {app:a.app, document:mode === 'unavailable' ? undefined : document};
    a.app.clearPrivateState = function () {
        a.log.push('discard');
        this.configDirty = false;
        field = mode === 'late' ? {} : null;
    };
    a.page.evaluate = async (fn,arg) => vm.runInNewContext('('+fn.toString()+')(arg)', {arg,location:{origin:base},window});
    await helper.governancePages(t,{count:2,origin:()=>base},()=>[a.page,b.page]);
    a.move(base+'/admin');
    await assert.rejects(t.finish(),/清理失败/);
    assert.deepEqual(a.log, mode === 'late' ? ['dialog','edit','discard'] : []);
    if (mode === 'input') assert.equal(field.value,'未完成');
    assert.equal(a.page.isClosed(),false);
    assert.equal(b.page.isClosed(),true);
});

for(const flag of ['dirty','saving']){
    test('扩展控件 回收前保留管理员设置 '+flag,async()=>{
        const a=cleanupFixture(),t=scope();
        await helper.governancePages(t,{count:1,origin:()=>base},()=>[a.page]);
        a.move(base+'/admin');
        a.app.adminPreferences={[flag]:true};
        await assert.rejects(t.finish(),/清理失败/);
        assert.deepEqual(a.log,[]);
        assert.equal(a.page.isClosed(),false);
    });
}

for (const action of ['停用', '启用', '删除']) {
    for (const phase of ['等待', '失败', '完成']) {
        test('G06B1 单项' + action + phase, async () => {
            const a = cleanupFixture(), b = isolated(), t = scope();
            const { script } = suite('sync-governance', () => [a.page,b.page]);
            await script.setup(t, 2);
            a.move(base + '/admin');
            const path = '/api/admin/sync-spaces/example/' + (action === '删除' ? 'delete' : 'disable');
            const request = { url: () => base + path, method: () => 'POST',
                postDataJSON: () => ({ disabled: action === '停用' }) };
            const gate = Promise.withResolvers();
            const delivered = gate.promise.then(() => a.events.emit(
                phase === '失败' ? 'requestfailed' : 'requestfinished', request));
            a.events.emit('request', request);
            a.events.emit('requestfinished', {...request});
            if (phase !== '等待') { gate.resolve(); await delivered; }
            if (phase === '完成') {
                await t.finish();
                assert.deepEqual(a.log,['dialog','edit','discard']);
                assert.ok(a.page.isClosed());
            } else {
                await assert.rejects(t.finish(), /清理失败/);
                assert.deepEqual(a.log,[]);
                assert.equal(a.page.isClosed(),false);
            }
            gate.resolve();
            await delivered;
            assert.ok(b.page.isClosed());
        });
    }
}

const counters = fs.readFileSync(require.resolve('./browser/sync-governance.cjs'),'utf8')
    .split('\n').filter(line => line.includes(".on('request',"));
test('G06B2 三处正式计数均进入归属测试', () => assert.equal(counters.length,3));
for (const [index, line] of counters.entries()) {
    for (const phase of ['来源','上下文','新增页','结束','清理失败','范围']) {
        test('G06B2 请求计数 ' + index + phase, async () => {
            const a = cleanupFixture(), t = scope();
            const {script} = suite('sync-governance', () => [a.page]);
            const {browser:[page]} = await script.setup(t,1);
            a.move(base + '/');
            const other = () => {};
            a.events.on('request',other);
            const sandbox = {owner:page,visitor:page,creates:0,posts:0,URL};
            vm.runInNewContext(line,sandbox);
            const captured = a.events.listeners('request');
            const path = index === 2 ? '/api/sync/config' : '/api/sync/space/create';
            let reads = 0;
            const send = (url, method='POST') => {
                for (const fn of captured) fn({url(){reads++;return url;},method(){reads++;return method;}});
            };
            send(base + path);
            const count = () => sandbox.posts + sandbox.creates;
            assert.equal(count(),1);
            if (phase === '范围') {
                send('https://other.invalid' + path);
                send(base + path + '/extra');
                send(base + path,'GET');
                assert.equal(count(),1);
            }
            if (phase === '来源') a.move('https://other.invalid/');
            if (phase === '上下文') a.page.context = () => isolated().context;
            if (phase === '新增页') a.context.pages = () => [a.page,{}];
            if (phase === '清理失败') a.app.syncBulkBusy = true;
            const ended = ['结束','范围','清理失败'].includes(phase);
            if (ended) {
                if (phase === '清理失败') await assert.rejects(t.finish(),/清理失败/);
                else await t.finish();
            }
            reads = 0;
            send(base + path);
            assert.equal(reads,0);
            assert.equal(count(),1);
            if (!ended) await assert.rejects(t.finish(),/清理失败/);
            assert.deepEqual(a.events.listeners('request'),[other]);
            assert.equal(a.events.listenerCount('requestfinished'),0);
        });
    }
}

for (const branch of ['#syncCreate','#syncCompare']) {
    test('G06B3 真实脚本首次点击等待身份及本机归属 ' + branch, async () => {
        const f = runtimePage(), t = scope(), clicks = [];
        const {script} = suite('sync-governance', () => [f.page]);
        const {browser,app} = await script.setup(t,1);
        const state = {identityPending:true, syncRestoring:true};
        const dialog = {querySelector:s => s === '#syncNow' ? {} : s === '#syncClose' ? {
            click(){clicks.push('#syncClose');state.syncDialogEl=null;}
        } : null};
        const document = {querySelector:s=>s==='#syncDialog'?state.syncDialogEl:null};
        f.page.evaluate = async (fn,arg) => vm.runInNewContext('('+fn+')(arg)',{
            window:{app:state,document},document,location:{origin:base},arg:arg?.handleValue ?? arg
        });
        const identity = Promise.withResolvers(), restored = Promise.withResolvers();
        f.page.waitForFunction = async (fn,arg,options) => {
            assert.ok(options.timeout > 20000);
            const ready = () => vm.runInNewContext('('+fn.toString()+')()', {window:{app:state}});
            assert.ok(!ready());
            await identity.promise;
            assert.ok(!ready());
            await restored.promise;
            assert.ok(ready());
            for (const key of ['identityPending','storagePaused','localUnavailable','syncBusy']) {
                state[key] = true;
                assert.ok(!ready(),key);
                state[key] = false;
            }
        };
        f.page.locator = selector => ({
            first(){return this;},
            async waitFor(){
                if (selector.includes('#syncCreate')) assert.ok(selector.split(', ').includes(branch));
            },
            async count(){return Number(selector === branch);},
            async click(){
                if (selector==='#syncBtn') state.syncDialogEl=dialog;
                if (selector===branch) state.syncConnection={spaceId:'synthetic'};
                clicks.push(selector);
            },
            async fill(){}
        });
        const run = script.page(browser,app).then(p => script.connect(p,'synthetic'));
        const outcome = run.catch(error => error);
        await new Promise(setImmediate);
        assert.deepEqual(clicks,[]);
        state.identityPending = false;
        identity.resolve();
        await new Promise(setImmediate);
        assert.deepEqual(clicks,[]);
        state.syncRestoring = false;
        restored.resolve();
        await outcome;
        await run;
        assert.deepEqual(clicks,['#syncBtn','#syncCheck',branch,'#syncClose']);
        await t.finish();
    });
}

test('G06B1 两笔同路径写入独立占用，先完成一笔仍保留现场', async () => {
    const a = cleanupFixture(), t = scope();
    await suite('sync-governance', () => [a.page]).script.setup(t,1);
    a.move(base + '/admin');
    const first = {url:() => base + '/api/admin/sync-spaces/x/disable', method:() => 'POST'};
    a.events.emit('request', first);
    a.events.emit('request', {...first});
    a.events.emit('requestfinished', first);
    await assert.rejects(t.finish(), /清理失败/);
    assert.deepEqual(a.log,[]);
    assert.equal(a.page.isClosed(),false);
});

test('G06B2 缺少精确解除能力时在启动服务前失败', async () => {
    const f = isolated(), t = scope();
    delete f.page.off;
    const {script,events} = suite('sync-governance', () => [f.page]);
    await assert.rejects(script.setup(t,1), /请求监听/);
    assert.deepEqual(events,[]);
    await t.finish();
    assert.ok(f.page.isClosed());
});

test('G06B2 主动解除一处计数保留其余监听和写入保护', async () => {
    const a = cleanupFixture(), t = scope();
    const {browser:[page]} = await suite('sync-governance', () => [a.page]).script.setup(t,1);
    a.move(base + '/admin');
    const calls = [], first = () => calls.push(1);
    page.on('request',first);
    page.on('request',() => calls.push(2));
    page.off('request',first);
    const write = {url:() => base + '/api/admin/sync-spaces/x/delete', method:() => 'POST'};
    a.events.emit('request',write);
    assert.deepEqual(calls,[2]);
    await assert.rejects(t.finish(),/清理失败/);
    assert.deepEqual(a.log,[]);
    assert.equal(a.page.isClosed(),false);
});

for (const phase of ['正常','中断','重输','其他输入','接管','忙碌','同源换层','重查口令','原口令重查','交付前换源','交付前失去独占','交付前换上下文']) {
    test('G06B57 暂停新建正式用例收尾 ' + phase, async () => {
        const f = runtimePage(), t = scope(), trace = [];
        let invite = {id:'syncInvite',value:''};
        const replacement = {querySelector: () => invite, remove(){trace.push('误关');}};
        const dialog = { querySelector: selector => selector === '#syncInvite' ? invite : null,
            remove(){ trace.push('关闭'); } };
        const app = {identityPending:false,syncRestoring:false,config:{categories:[]}};
        const inputs = () => app.syncDialogEl ? [invite, ...(phase === '其他输入' ? [{}] : [])] : [];
        const document = {
            querySelector: selector => selector === '#syncBtn' ? {textContent:'同步'} :
                selector === '#syncDialog' ? app.syncDialogEl : inputs()[0] || null,
            querySelectorAll: inputs
        };
        const env = {document,window:{app,document},location:{origin:base}};
        const src = fs.readFileSync(require.resolve('../public/app.js'),'utf8');
        const method = src.slice(src.indexOf('async closeSyncDialog('),src.indexOf('/** 手动同步：'));
        app.closeSyncDialog = vm.runInNewContext('({' + method + '}).closeSyncDialog',env);
        f.page.evaluate = async (fn,arg) => vm.runInNewContext('('+fn+')(arg)', {...env,arg:arg?.handleValue ?? arg});
        f.page.waitForFunction = async fn => assert.ok(await f.page.evaluate(fn));
        f.page.locator = selector => ({
            async waitFor(options) {
                if (selector === '#syncDialog') {
                    assert.equal(options.state,'detached');
                    assert.equal(app.syncDialogEl,null);
                    trace.push('已移除');
                }
            },
            async fill(value){ if (selector === '#syncInvite') invite.value = value; },
            async innerText(){return '管理员已暂停新建';},
            async click(){
                if (selector !== '#syncCreate') return;
                assert.equal(invite.value,'synthetic');
                f.events.emit('request',{method:()=> 'POST',url:()=>base+'/api/sync/space/create'});
                Object.assign(app,{syncDialogEl:dialog,syncProof:'synthetic',syncState:'not_found',syncBusy:phase==='忙碌'});
                invite.value = phase === '重输' ? 'new input' : '';
            }
        });
        const request = async path => {
            if (path === '/api/sync/space/check') {
                trace.push('核对');
                await Promise.resolve();
                if (phase === '同源换层') app.syncDialogEl = replacement;
                if (phase === '重查口令') app.syncProof = 'other';
                if (phase === '原口令重查') invite = {id:'syncInvite',value:''};
                if (phase === '中断') throw Error('核对中断');
                if (phase === '接管') f.move('https://other.invalid/');
            }
            return {status:200,headers:{get:()=> 'fixture=1'},json:async()=>({invite:{code:'synthetic'},exists:false})};
        };
        const beforeDelivery = phase.startsWith('交付前');
        const create = f.page.evaluateHandle;
        if (beforeDelivery) f.page.evaluateHandle = async fn => {
            const handle = await create(fn);
            assert.equal(handle.handleValue.dialog,dialog);
            if (phase === '交付前换源') f.move('https://other.invalid/');
            if (phase === '交付前失去独占') f.context.pages = () => [f.page,{}];
            if (phase === '交付前换上下文') f.page.context = () => ({...f.context});
            return handle;
        };
        const {cases} = suite('sync-governance',()=>[f.page],null,request);
        const run = cases.find(c => c.title.includes('暂停新建时访客创建被拒')).run(t);
        if (phase === '正常') {
            await run;
            await t.finish();
            assert.deepEqual(trace,['核对','关闭','已移除']);
            assert.equal(app.syncProof,null);
            assert.ok(f.page.isClosed());
        } else {
            if (beforeDelivery) await assert.rejects(run, {
                交付前换源:/授权来源/, 交付前失去独占:/独占上下文/, 交付前换上下文:/上下文归属变化/
            }[phase]);
            else if (phase === '中断') await assert.rejects(run,/核对中断/);
            else await assert.rejects(run,/保留现场|授权来源/);
            await assert.rejects(t.finish(),/清理失败/);
            assert.deepEqual(trace,beforeDelivery ? [] : ['核对']);
            assert.equal(app.syncDialogEl,phase === '同源换层' ? replacement : dialog);
            assert.equal(app.syncProof,phase === '重查口令' ? 'other' : 'synthetic');
            assert.equal(f.page.isClosed(),false);
        }
        assert.equal(f.calls.filter(call => call === 'dispose').length,1);
    });
}

for (const phase of ['正常','口令','确认口令','额外输入','接管','忙碌','其他错误','墓碑前口令','墓碑前空格','墓碑前确认','同态换层']) {
    test('G69-01 删除终态收尾 ' + phase, async () => {
        const visitor = runtimePage(), admin = runtimePage(), t = scope(), trace = [];
        const id = 'synthetic';
        let fields = [], unexpected;
        const body = {set innerHTML(html) {
            fields = [...html.matchAll(/<input id="([^"]+)"/g)].map(m => ({id:m[1],value:''}));
        }};
        const dialog = {
            querySelector: s => s === '#syncDialogBody' ? body : fields.find(n => '#'+n.id === s),
            remove(){trace.push('关闭'); fields=[];}
        };
        const toast = {hidden:true};
        const document = {readyState:'loading',addEventListener(){},
            querySelector: s => s === '#syncBtn' ? {textContent:'同步'} :
                s === '#toast' ? toast : s === '#syncDialog' ? app.syncDialogEl : fields[0] || null,
            querySelectorAll: () => fields
        };
        const env = {window:{document,addEventListener(){}},document,location:{origin:base}};
        const src = fs.readFileSync(require.resolve('../public/app.js'),'utf8');
        vm.runInNewContext(src.replace('    let app;', '    window.App = App; let app;'),env);
        const app = env.window.app = Object.assign(Object.create(env.window.App.prototype),{
            config:{categories:[{name:'合成导航'}]},syncConnection:{spaceId:id},syncDialogEl:null,
            markSyncEntry(){},stopSyncTimers(){},notifySyncPeers(){},async writeSyncWithEpochRetry(){},
            showToast(text){toast.hidden=false;toast.textContent=text;},
            async syncPullCheck(){await this.handleSyncTerminal({code:'space_deleted'});}
        });
        visitor.page.evaluate = async (fn,arg) => vm.runInNewContext('('+fn+')(arg)',{...env,arg:arg?.handleValue ?? arg});
        visitor.page.waitForFunction = async fn => {
            assert.ok(await visitor.page.evaluate(fn));
            if (!fn.toString().includes('#toast')) return;
            trace.push('提示已核对');
            assert.equal(app.syncState,'error');
            assert.deepEqual(fields.map(n=>n.id),['syncPassphrase','syncPassphraseConfirm']);
            if (phase==='口令') fields[0].value='synthetic';
            if (phase==='确认口令') fields[1].value=' ';
            if (phase==='额外输入') fields.push({value:''});
            if (phase==='接管') visitor.move('https://other.invalid/');
            if (phase==='忙碌') app.syncBusy=true;
            if (phase==='同态换层') app.syncDialogEl=unexpected={...dialog};
            if (phase==='其他错误') app.syncError='其他错误';
        };
        visitor.page.locator = s => ({
            async click(){
                if(s==='#syncBtn')app.syncDialogEl=dialog;
                if(s==='#syncNow')await app.runManualSync();
            },
            async waitFor(options){
                assert.equal(s,'#syncDialog');
                assert.equal(options.state,'detached');
                assert.equal(app.syncDialogEl,null);
                trace.push('移除');
            }
        });
        admin.page.evaluate = async () => true;
        admin.page.locator = s => ({locator:admin.page.locator,filter(){return this;},async waitFor(){},
            async click(){
                if(!s.includes('submit'))return;
                const req={method:()=> 'POST',url:()=>base+'/api/admin/sync-spaces/'+id+'/delete'};
                admin.events.emit('request',req);
                admin.events.emit('requestfinished',req);
            }});
        const request = async url => ({status:200,headers:{get:()=> 'synthetic=1'},
            json:async()=>{
                if (url.includes('/sync-spaces') && phase.startsWith('墓碑前')) {
                    app.syncDialogEl=unexpected={...dialog};
                    app.syncState=phase==='墓碑前确认'?'confirm_stop':'local';
                    if (phase!=='墓碑前确认') fields=[{value:phase==='墓碑前空格'?' ':'synthetic'}];
                }
                return {invite:{code:'synthetic'},spaces:[{id,deleted:true}],exists:false};
            }});
        const {script,cases}=suite('sync-governance',()=>[visitor.page,admin.page],null,request);
        script.page=async browser=>{const p=browser.shift();await p.goto(base);return p;};
        script.connect=async()=>id;
        script.adminPanel=async p=>{await p.goto('/admin');return p.locator('#modalBody');};
        const work=cases.find(c=>c.title.includes('管理员删除空间')).run(t);
        if(phase==='正常'){
            await work;
            await t.finish();
            assert.deepEqual(trace,['提示已核对','关闭','移除']);
            assert.ok(visitor.page.isClosed());
        }else{
            await assert.rejects(work,/保留现场|授权来源/);
            await assert.rejects(t.finish(),/清理失败/);
            assert.deepEqual(trace,phase.startsWith('墓碑前')?[]:['提示已核对']);
            assert.equal(visitor.page.isClosed(),false);
            assert.equal(app.syncDialogEl,unexpected || dialog);
            if (phase==='墓碑前口令') assert.equal(fields[0].value,'synthetic');
            if (phase==='墓碑前空格') assert.equal(fields[0].value,' ');
        }
        assert.ok(admin.page.isClosed());
    });
}

for (const action of ['停用','启用','删除']) {
    for (const phase of ['收尾开始','首次检查','错空间','错动作','完成']) {
        test('G69-02 确认后中断 ' + action + phase, async () => {
            const a = cleanupFixture(), b = runtimePage(), t = scope(), id = 'example';
            let disabled = false, delivered = 0, inspected = 0;
            const write = (op, space = id) => ({
                url: () => base + '/api/admin/sync-spaces/' + space + '/' + (op === '删除' ? 'delete' : 'disable'),
                method: () => 'POST', postDataJSON: () => ({disabled:op === '停用'})
            });
            const complete = req => {
                a.events.emit('request',req);
                a.events.emit('requestfinished',req);
            };
            const deliver = () => { delivered++; a.events.emit('request',write(action)); };
            const evaluate = a.page.evaluate;
            a.page.evaluate = async (fn,arg) => {
                if (fn.name !== 'settlePage') return true;
                inspected++;
                await Promise.resolve();
                return evaluate(fn,arg);
            };
            b.page.evaluate = async fn => {
                if (fn.name !== 'settlePage') return {categories:[],halted:'disabled',connected:true};
                if (phase === '首次检查') { await Promise.resolve(); deliver(); }
                return true;
            };
            a.page.locator = selector => ({
                locator:a.page.locator, filter(){return this;}, async waitFor(){},
                async click(){
                    if (!selector.includes('submit')) return;
                    if (action === '启用' && !disabled) {
                        disabled = true;
                        complete(write('停用'));
                        return;
                    }
                    if (phase === '完成') complete(write(action));
                    if (phase === '错空间') complete(write(action,'other'));
                    if (phase === '错动作') complete(write(action === '停用' ? '启用' : '停用'));
                    throw Error('模拟确认后中断');
                }
            });
            const request = async () => ({status:200,headers:{get:()=> 'synthetic=1'},
                json:async()=>({invite:{code:'synthetic'},spaces:[{id,disabled}]})});
            const {script,cases} = suite('sync-governance',()=>[b.page,a.page],null,request);
            script.page = async browser => {
                const p = browser.shift();
                if (browser.length) b.move(base); else a.move(base+'/admin');
                return p;
            };
            script.connect = async () => id;
            script.adminPanel = async p => p.locator('#modalBody');
            const title = action === '删除' ? '管理员删除空间' : '管理员停用某个空间';
            await assert.rejects(cases.find(c => c.title.includes(title)).run(t),/模拟确认后中断/);
            const ending = t.finish();
            if (phase === '收尾开始') deliver();
            if (phase === '完成') {
                await ending;
                assert.deepEqual(a.log,['dialog','edit','discard']);
                assert.ok(a.page.isClosed());
            } else {
                await assert.rejects(ending,e=>e.errors.some(err=>/单项治理写入/.test(err.message)));
                assert.equal(inspected,0);
                assert.deepEqual(a.log,[]);
                assert.equal(a.page.isClosed(),false);
                assert.equal(delivered,['收尾开始','首次检查'].includes(phase) ? 1 : 0);
            }
            assert.ok(b.page.isClosed());
        });
    }
}

for (const change of ['来源','独占','上下文']) {
    test('G69-02-A 请求完成时临时失去' + change, async () => {
        const admin = cleanupFixture(), other = isolated(), t = scope();
        const [page] = await helper.governancePages(t, {count:2, origin:()=>base, trackWrites:true},
            () => [admin.page, other.page]);
        admin.move(base+'/admin');
        const request = {method:()=> 'POST', url:()=>base+'/api/admin/sync-spaces/example/delete'};
        admin.page.locator = () => ({async click(){admin.events.emit('request',request);}});
        await helper.confirmSpaceWrite(page,'example','delete');

        const {pages} = admin.context;
        const {context} = admin.page;
        if (change==='来源') admin.move('https://other.invalid/admin');
        if (change==='独占') admin.context.pages=()=>[admin.page,{}];
        if (change==='上下文') admin.page.context=()=>({...admin.context});
        admin.events.emit('requestfinished',request);
        admin.move(base+'/admin');
        admin.context.pages=pages;
        admin.page.context=context;
        admin.events.emit('requestfinished',request);

        const reason = {来源:/授权来源/,独占:/独占上下文/,上下文:/上下文归属变化/}[change];
        await assert.rejects(t.finish(),error => /清理失败/.test(error.message) &&
            error.errors.some(item => reason.test(item.message)));
        assert.deepEqual(admin.log,[]);
        assert.equal(admin.page.isClosed(),false);
        assert.ok(other.page.isClosed());
    });
}

test('G70-02-A 交付前失去归属且释放失败时保留两个异常，其他设备独立回收',async()=>{
    const a=runtimePage(), b=isolated(), t=scope();
    const [page]=await helper.governancePages(t,{count:2,origin:()=>base},()=>[a.page,b.page]);
    await page.goto(base);
    const failure=Error('模拟句柄释放失败');
    let releases=0;
    a.page.evaluateHandle=async()=>{
        const handle={async dispose(){releases++;throw failure;}};
        a.move('https://other.invalid/');
        return handle;
    };
    const error=await page.evaluateHandle(()=>null).catch(e=>e);
    await assert.rejects(t.finish(),/清理失败/);
    assert.equal(a.page.isClosed(),false);
    assert.ok(b.page.isClosed());
    assert.equal(releases,1);
    assert.match(error.errors[0].message,/授权来源/);
    assert.equal(error.errors[1],failure);
});

for (const field of ['configDirty', 'syncPolicyDraft', 'originalSiteDraft', 'pendingNavigation',
    'policyUnconfirmed', 'siteConflict', 'transferActive', 'configSaving']) {
    test('回收前保护管理草稿及在途任务 ' + field, async () => {
        const a = cleanupFixture(), b = isolated(), t = scope();
        Object.assign(a.app, { configDirty: false, [field]: true });
        await helper.governancePages(t, { count: 2, origin: () => base }, () => [a.page, b.page]);
        a.move(base + '/admin');
        await assert.rejects(t.finish(), /清理失败/);
        assert.deepEqual(a.log, []);
        assert.equal(a.app[field], true);
        assert.equal(a.page.isClosed(), false);
        assert.equal(b.page.isClosed(), true);
    });
}

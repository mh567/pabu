'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');
const pin = require('../../scripts/storage-shell.cjs');

for (const width of [1440,390]) for (const classic of [false,true]) {
    test('CACHE-001 已打开页面 '+(classic?'classic':'v3')+' '+width, async t=>{
        const site = await installation(t);
        const dir = site.dir+'/public';
        const version = Number(fs.readFileSync(dir+'/sw.js','utf8').match(/const CACHE = 'pabu-v(\d+)'/)[1]);
        pin.rollback(site.dir+'/safe');
        pin.restore(site.dir+'/restore',String(version+1));
        await site.start();
        const browser = await chromium.launch();
        t.after(()=>browser.close());
        const touch = width===390;
        const ctx = await browser.newContext({viewport:{width,height:touch?844:900},hasTouch:touch,isMobile:touch});
        const page = await ctx.newPage();
        const act = el=>touch?el.tap():el.click();
        const click = selector=>act(page.locator(selector));
        const home = page.locator('#v3Home');
        const read = ()=>page.evaluate(async()=>JSON.stringify(await app.localStore.read()));
        async function change(name) {
            await ctx.checkIdle();
            fs.renameSync(dir,dir+'-before-'+name);
            fs.renameSync(site.dir+'/'+name,dir);
            await page.evaluate(async()=>{
                const reg=await navigator.serviceWorker.ready;
                const changed=new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',()=>resolve(),{once:true}));
                await reg.update();
                await changed;
            });
            await page.waitForFunction(()=>navigator.serviceWorker.controller.state==='activated');
        }
        await page.goto(site.base+(classic?'/classic/':'/'));
        await page.waitForFunction(()=>navigator.serviceWorker.controller&&window.app?.localSaved&&!app.localPending);
        const before=await read();
        await page.evaluate(()=>{
            app.localQueue=app.localQueue.then(()=>new Promise(resolve=>window.releaseQueued=resolve));
        });
        if (classic) {
            await click('#layoutBtn');
            await click('.category-add');
            await page.fill('.ui-dialog input','测试保留草稿');
            await click('.ui-dialog button[type=submit]');
        } else {
            await click('#v3Home [aria-label="编辑导航"]');
            await act(home.getByRole('button',{name:'新增分类',exact:true}));
            await home.locator('dialog input[name=name]').fill('测试保留草稿');
            await act(home.getByRole('button',{name:'应用到草稿',exact:true}));
            await act(home.locator('.editActions').getByText('保存',{exact:true}));
        }
        await page.waitForFunction(classic=>Boolean(window.releaseQueued&&(classic?app.localPending:app.localSettingsSaving)),classic);
        let queued, direct, sync, retained;
        try {
            await change('safe');
            await ctx.setOffline(true);
            const fresh=await ctx.newPage();
            const response=await fresh.goto(site.base+'/classic/');
            assert.ok(response.fromServiceWorker());
            await fresh.locator('.storage-notice').filter({hasText:'只读恢复模式'}).waitFor();
            await page.evaluate(()=>window.releaseQueued());
            await page.waitForFunction(()=>!app.localPending&&!app.localSettingsSaving);
            queued=await read()===before;
            retained=await page.evaluate(()=>Boolean(app.localError?.includes('只读')&&app.editLayout&&
                [app.config,app.localSettingsDraft].some(c=>c?.categories.some(g=>g.name==='测试保留草稿'))));
            if (queued) [direct,sync]=await page.evaluate(async()=>{
                const db=app.localStore;
                const denied=async action=>{
                    try { await action(); return false; } catch(e) { return e.code==='readonly'; }
                };
                return [await denied(()=>db.write(app.config,app.localRevision)),
                    await denied(()=>db.writeSync({},0,0))];
            });
            console.log({queued,retained,direct,sync});
        } finally {
            await ctx.setOffline(false);
            await page.evaluate(()=>window.releaseQueued());
            await change('restore');
        }
        if (queued && retained) {
            await ctx.setOffline(true);
            try {
                if (classic) await click('#localDoneBtn');
                else await act(home.getByText('重试保存',{exact:true}));
                await page.waitForFunction(()=>!app.editLayout&&!app.localPending&&!app.localError);
                assert.equal(JSON.parse(await read()).config.categories.filter(g=>g.name==='测试保留草稿').length,1);
                console.log('offline retry persisted once');
            } finally { await ctx.setOffline(false); }
        }
        await ctx.checkIdle();
        assert.ok(queued&&direct&&sync&&retained);
    });
}

for (const width of [1440,390]) test('CACHE-001 双标签草稿与兼容恢复冲突 '+width, async t=>{
    const site=await installation(t);
    const dir=site.dir+'/public';
    const version=Number(fs.readFileSync(dir+'/sw.js','utf8').match(/const CACHE = 'pabu-v(\d+)'/)[1]);
    pin.rollback(site.dir+'/safe');
    pin.compat(site.dir+'/compat');
    pin.restore(site.dir+'/normal',String(version+1));
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const touch=width===390;
    const ctx=await browser.newContext({viewport:{width,height:touch?844:900},hasTouch:touch,isMobile:touch});
    const act=el=>touch?el.tap():el.click();
    const modern=await ctx.newPage(), classic=await ctx.newPage();
    const pages=[modern,classic];
    const home=modern.locator('#v3Home');
    const pick=name=>act(home.getByText(name,{exact:true}));
    const click=selector=>act(classic.locator(selector));
    const output=process.env.PABU_EVIDENCE;
    const read=()=>modern.evaluate(()=>app.localStore.read());
    const names=['新版独立草稿','经典独立草稿'];
    const own=(config,i)=>names.map(n=>config.categories.some(c=>c.name===n)).every((v,j)=>v===(i===j));
    async function change(name){
        await ctx.checkIdle();
        const epochs=await Promise.all(pages.map(p=>p.evaluate(()=>app.localStore.modeEpoch)));
        fs.renameSync(dir,dir+'-before-'+name);
        fs.renameSync(site.dir+'/'+name,dir);
        await modern.evaluate(async()=>{const reg=await navigator.serviceWorker.ready;await reg.update();});
        for(const [i,p] of pages.entries()){
            await p.waitForFunction(([epoch,blocked])=>navigator.serviceWorker.controller?.state==='activated'&&
                app.localStore.modeEpoch>epoch&&!app.localStore.modeRequest&&app.localStore.writeBlocked===blocked,
                [epochs[i],name==='safe']);
        }
        console.log(width,name,'both controllers verified');
    }
    async function exportDraft(i,stage){
        const p=pages[i];
        const downloading=p.waitForEvent('download');
        if(i)await click('#localExportBtn');
        else await pick('导出当前草稿');
        const file=await downloading;
        assert.equal(file.suggestedFilename(),'pabu-navigation.json');
        const bytes=fs.readFileSync(await file.path());
        assert.ok(own(JSON.parse(bytes).config,i));
        if(output)fs.writeFileSync(output+'/draft-'+width+'-'+i+'-'+stage+'.json',bytes);
        return bytes;
    }
    for(const [i,p] of pages.entries()){
        p.setDefaultTimeout(10000);
        await p.goto(site.base+(i?'/classic/':'/'));
        await p.waitForFunction(()=>navigator.serviceWorker.controller&&window.app?.localSaved&&!app.localPending);
    }
    const before=await read();
    await act(home.locator('[aria-label="编辑导航"]'));
    await act(home.getByRole('button',{name:'新增分类',exact:true}));
    await home.locator('dialog input[name=name]').fill(names[0]);
    await pick('应用到草稿');
    await click('#layoutBtn');
    await change('safe');
    await ctx.setOffline(true);
    try {
        await act(home.locator('.editActions').getByText('保存',{exact:true}));
        await click('.category-add');
        await classic.fill('.ui-dialog input',names[1]);
        await click('.ui-dialog button[type=submit]');
        for(const p of pages)await p.waitForFunction(()=>!app.localPending&&!app.localSettingsSaving&&app.localError?.includes('只读'));
        if(!await classic.locator('#localDataDetails').evaluate(e=>e.open))await click('#localDataDetails > summary');
        assert.deepEqual(await read(),before);
        await exportDraft(1,'safe');
        await exportDraft(0,'safe');
        const fresh=await ctx.newPage();
        for(const route of ['/','/classic/']){
            const response=await fresh.goto(site.base+route);
            assert.ok(response.fromServiceWorker());
            await fresh.locator('.storage-notice').filter({hasText:'旧标签可能仍能写入'}).waitFor();
            if(output)await fresh.screenshot({path:output+'/notice-'+width+(route==='/'?'-v3':'-classic')+'.png'});
        }
    } finally {await ctx.setOffline(false);}
    for(const p of pages){
        await p.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await p.waitForFunction(()=>!app.localStore.modeRequest&&app.localStore.writeBlocked);
    }
    await change('compat');
    assert.deepEqual(await read(),before);
    await click('#localDoneBtn');
    await classic.waitForFunction(()=>!app.editLayout&&!app.localError&&!app.localPending);
    const saved=await read();
    assert.equal(saved.revision,before.revision+1);
    assert.ok(own(saved.config,1));
    const draft=await exportDraft(0,'compat');
    await change('normal');
    await pick('重试保存');
    await modern.waitForFunction(()=>!app.localPending&&!app.localSettingsSaving&&app.localError?.includes('其他标签页'));
    assert.deepEqual(await read(),saved);
    assert.deepEqual(await exportDraft(0,'conflict'),draft);
    console.log(width,'separate exports, one commit, stale save rejected');
    // 仅在核对两个合成导出文件后，确认采用同库已保存版本。
    await pick('采用其他标签页版本');
    await act(modern.locator('.ui-dialog button[type=submit]'));
    await modern.waitForFunction(()=>!app.editLayout&&!app.localError);
    assert.ok(own(await modern.evaluate(()=>app.config),1));
    await ctx.checkIdle();
});

for(const upgrade of [true,false]) test('C07 已开标签首次加载 RTC '+(upgrade?'628 到候选':'候选到 628'),async t=>{
    const {execFileSync}=require('node:child_process');
    const root=process.env.PABU_GIT_ROOT || process.cwd();
    const base='e1b48411bf457b1c67b6235b98793f4d255e9eb8';
    const site=await installation(t);
    const previous=site.dir+'/previous';
    fs.mkdirSync(previous);
    const archive=execFileSync('git',['archive',base,'public','lib/precompressed'],{cwd:root,maxBuffer:64*1024*1024});
    execFileSync('tar',['-xf','-','-C',previous],{input:archive});
    const files=['public','lib/precompressed'];
    function swap(){
        for(const name of files){
            fs.renameSync(site.dir+'/'+name,site.dir+'/swap');
            fs.renameSync(previous+'/'+name,site.dir+'/'+name);
            fs.renameSync(site.dir+'/swap',previous+'/'+name);
        }
    }
    assert.match(fs.readFileSync(previous+'/public/sw.js','utf8'),/const CACHE = 'pabu-v628'/);
    if(upgrade)swap();
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const ctx=await browser.newContext();
    const page=await ctx.newPage();
    await page.goto(site.base+'/classic/');
    await page.waitForFunction(()=>!!window.app?.ensureRtcTransfer && app.localSaved && !app.localPending && !!navigator.serviceWorker.controller);
    const shell=()=>page.evaluate(()=>[...document.scripts]
        .map(s=>s.textContent.match(/const coreVersion = '([0-9]+)'/)?.[1]).find(Boolean));
    const version=await shell();
    assert.equal(version,upgrade?'628':'814');
    assert.equal(await page.evaluate(()=>!!window.RtcTransfer),false);
    await ctx.checkIdle();
    swap();
    await page.evaluate(async()=>{
        const reg=await navigator.serviceWorker.ready;
        const changed=new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',()=>resolve(),{once:true}));
        await reg.update();
        await changed;
    });
    await page.waitForFunction(()=>navigator.serviceWorker.controller.state==='activated');
    const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/rtc-transfer.js');
    const loaded=await page.evaluate(async()=>{
        const rtc=await app.ensureRtcTransfer();
        return [typeof rtc.installPair==='function',typeof rtc.receive,typeof rtc.share];
    });
    assert.equal(await shell(),version);
    assert.deepEqual(loaded,[upgrade,'function','function']);
    assert.deepEqual(await (await response).body(),fs.readFileSync(site.dir+'/public/rtc-transfer.js'));
    for(const encoding of ['gzip','br']){
        const r=await site.request('/classic/',{headers:{'Accept-Encoding':encoding}});
        assert.equal(r.headers.get('content-encoding'),encoding);
        assert.deepEqual(Buffer.from(await r.arrayBuffer()),fs.readFileSync(site.dir+'/public/index.html'));
    }
    await ctx.checkIdle();
});

test('手动更新超过前台时限后接管，核验成功才允许用户刷新',async t=>{
    const site=await installation(t);
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const ctx=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await ctx.newPage();
    await page.goto(site.base+'/');
    await page.waitForFunction(()=>!!window.app?.localSaved && !!navigator.serviceWorker.controller);
    const home=page.locator('#v3Home');
    await home.locator('[aria-label="偏好设置"]').click();
    const status=home.locator('.updateSettings span'), button=home.locator('.updateSettings button');
    await button.waitFor();
    await ctx.checkIdle();
    const current=await page.evaluate(()=>document.querySelector('meta[name=pabu-version]').content);
    const next=current.replace(/\d+$/,n=>String(Number(n)+1));
    // 在合成安装内生成下一版，延迟实际安装事件，不替换页面的更新函数。
    await site.stop();
    const version=site.dir+'/version.json', shell=site.dir+'/public/sw.js';
    const cache=Number(fs.readFileSync(shell,'utf8').match(/const CACHE = 'pabu-v(\d+)'/)[1]);
    fs.writeFileSync(version,JSON.stringify({...JSON.parse(fs.readFileSync(version)),version:next}));
    fs.mkdirSync(site.dir+'/scripts');
    fs.copyFileSync(require.resolve('../../scripts/storage-shell.cjs'),site.dir+'/scripts/storage-shell.cjs');
    require(site.dir+'/scripts/storage-shell.cjs')(site.dir+'/public',String(cache+1));
    fs.appendFileSync(shell,"\nself.addEventListener('install',e=>e.waitUntil(new Promise(r=>setTimeout(r,33000))));\n");
    await site.start();
    await button.click();
    await status.filter({hasText:'正在下载'}).waitFor();
    await status.filter({hasText:'接管后会自动核验'}).waitFor({timeout:40000});
    assert.equal(await button.innerText(),'检查更新');
    assert.ok(await button.isEnabled());
    await button.filter({hasText:'立即更新'}).waitFor({timeout:20000});
    assert.ok((await status.innerText()).includes(next));
    assert.equal(await page.evaluate(()=>document.querySelector('meta[name=pabu-version]').content),current);
    for(const [width,height] of [[320,568],[390,844],[768,1024],[1440,900]]){
        await page.setViewportSize({width,height});
        await button.scrollIntoViewIfNeeded();
        assert.ok(await button.evaluate(el=>{
            const r=el.getBoundingClientRect();
            return r.left>=0 && r.right<=innerWidth+1 && r.height>0 && r.bottom<=innerHeight+1;
        }),String(width));
    }
    await page.setViewportSize({width:390,height:844});
    await button.click();
    await page.waitForFunction(v=>document.querySelector('meta[name=pabu-version]')?.content===v && window.app?.localSaved,next);
});

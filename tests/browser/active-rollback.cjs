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

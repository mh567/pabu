'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

for (const [width, height, touch] of [[390,844,true],[1440,900,false],[1440,900,true]]) {
    test('086 内嵌取件返回命中区 ' + width + (touch ? ' 触控' : ' 鼠标'), async t => {
        assert.equal(process.env.PABU_BROWSER_ISOLATED, '1');
        const site = await installation(t);
        await site.start();
        const browser = await chromium.launch();
        t.after(() => browser.close());
        const context = await browser.newContext({
            viewport: { width, height }, hasTouch: touch, isMobile: width < 600,
            serviceWorkers: 'block', reducedMotion: 'reduce', deviceScaleFactor: 1
        });
        await context.route('**/*', route => new URL(route.request().url()).origin === site.base
            ? route.continue() : route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await page.goto(site.base + '/');
        await page.locator('#v3Home .screen').waitFor();
        for (const style of ['classic','liquid']) {
            for (const kind of ['word','link']) {
                await page.evaluate(({ style, kind }) => {
                    sessionStorage.setItem('pabu-appearance', JSON.stringify({ style, mode: 'light' }));
                    const id = 'a'.repeat(26);
                    return app.openShareWorkspace('receive', kind === 'word'
                        ? { kind, code: 'demo-000' }
                        : { kind, id, href: location.origin + '/p/' + id });
                }, { style, kind });
                const button = page.frameLocator('iframe[data-receipt]').locator('[data-receipt-home]');
                await button.scrollIntoViewIfNeeded();
                const box = await button.evaluate(el => {
                    const r = el.getBoundingClientRect();
                    return {
                        style: document.documentElement.dataset.themeStyle, width: r.width, height: r.height,
                        narrow: innerWidth <= 600, coarse: matchMedia('(pointer: coarse)').matches,
                        hit: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
                    };
                });
                assert.equal(box.style, style);
                assert.equal(box.coarse, touch);
                const min = box.narrow || box.coarse ? 44 : 24;
                assert.ok(box.hit && box.width >= min && box.height >= min, JSON.stringify({ kind, box }));
                if (touch) await button.tap();
                else await button.click();
                await page.locator('iframe[data-receipt]').waitFor({ state: 'detached' });
                assert.equal(page.url(), site.base + '/');
            }
        }
    });
}

for (const [width,height,touch] of [[1440,900,false],[390,844,true]]) {
    for (const route of ['/','/classic/']) test('070 取件识别、忽略与回车 '+route+' '+width,async t=>{
        const site=await installation(t);
        await site.start();
        const browser=await chromium.launch();
        t.after(()=>browser.close());
        const context=await browser.newContext({viewport:{width,height},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
        await context.route('**/*',r=>new URL(r.request().url()).origin===site.base?r.continue():r.abort());
        await context.addInitScript(()=>{
            window.intents=[];
            window.open=url=>{ window.intents.push(url); return null; };
        });
        const page=await context.newPage();
        page.setDefaultTimeout(5000);
        await page.goto(site.base+route);
        const modern=route==='/';
        const input=page.locator(modern?'#v3Home .find input':'#searchInput');
        const hint=page.getByText(modern?'识别为取件信息 · 打开取件':'取件',{exact:true})
            .and(page.locator(modern?'#v3Home .shortcuts button':'.search-btn'));
        const frame=page.locator('iframe[data-receipt]');
        const action=el=>touch?el.tap():el.click();
        try {
            for(const [value,mode] of [['https://example.test/f/test-123','search'],['abc','search'],
                ['382615','ignore'],['test-123','ignore'],[site.base+'/f/test-123','receive'],['382615','receive']]){
                await action(input);
                await input.fill(value);
                await page.waitForTimeout(450);
                assert.equal(await hint.isVisible(),mode!=='search',value);
                if(mode==='ignore'){
                    if(modern&&value==='382615')await action(page.getByText('忽略 · Esc',{exact:true}));
                    else await input.press('Escape');
                    await hint.waitFor({state:'hidden'});
                    assert.equal(await input.inputValue(),value);
                }
                await input.press('Enter');
                if(mode==='receive'){
                    const back=page.frameLocator('iframe[data-receipt]').locator('[data-receipt-home]');
                    await back.waitFor();
                    const src=new URL(await frame.getAttribute('src'),site.base);
                    assert.equal(src.origin,site.base);
                    assert.ok(value==='382615'?src.pathname.startsWith('/p/'):src.pathname==='/f/test-123');
                    await action(back);
                    await frame.waitFor({state:'detached'});
                } else {
                    await page.waitForFunction(()=>window.intents.length>0);
                    assert.equal(await page.evaluate(v=>window.intents.shift()===app.selectedEngine().url+encodeURIComponent(v),value),true);
                    assert.equal(await frame.count(),0);
                }
                assert.equal(await page.evaluate(()=>window.intents.length),0);
                console.log(route,width,mode,value.includes('://')?'link':'input');
                await input.fill('');
            }
        } finally {
            if(await input.isVisible())await input.fill('');
            await context.checkIdle();
        }
    });
}

'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {installation}=require('../helpers/installation');
const {chromium}=require('../helpers/browser-host.cjs');

for(const [width,height] of [[320,568],[320,680],[390,844],[768,1024],[1440,900]]){
    test('展开态与焦点 '+width+'×'+height,async t=>{
        const browser=await chromium.launch();
        t.after(()=>browser.close());
        const site=await installation(t);
        const pass=require('node:crypto').randomUUID()+'Aa9!';
        fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(pass,4)}));
        await site.start();
        const touch=width<=768;
        const ctx=await browser.newContext({viewport:{width,height},hasTouch:touch,isMobile:touch,
            serviceWorkers:'block',deviceScaleFactor:2,reducedMotion:'reduce'});
        const page=await ctx.newPage();
        page.setDefaultTimeout(6000);
        const home=page.locator('#v3Home');
        const shot=async name=>{
            await page.evaluate(()=>document.fonts.ready);
            await page.waitForTimeout(240);
            if(process.env.PABU_EVIDENCE)await page.screenshot({
                path:path.join(process.env.PABU_EVIDENCE,name+'-'+width+'x'+height+'.png')
            });
        };
        await page.goto(site.base+'/');
        const engine=home.locator('.query .engine');
        const dialog=home.locator('dialog');
        const open=()=>touch?engine.tap():engine.click();
        await open();
        await dialog.waitFor();
        await shot('engine');
        const rect=await dialog.boundingBox(),anchor=await engine.boundingBox();
        console.log('engine',width,height,rect,anchor);
        assert.ok(rect.x>=12&&rect.x+rect.width<=width-12&&rect.y>=12&&rect.y+rect.height<=height-12);
        assert.ok(Math.abs(rect.x-anchor.x)<1&&Math.abs(rect.width-196)<1);
        assert.ok(await dialog.locator('.engineList button').evaluateAll(all=>all.every(el=>el.offsetHeight>=44)));
        await page.keyboard.press('ArrowUp');
        assert.ok(await dialog.locator('.engineList button:last-child').evaluate(el=>el.getRootNode().activeElement===el));
        await page.keyboard.press('Home');
        await page.keyboard.press('Enter');
        await dialog.waitFor({state:'hidden'});
        await page.waitForFunction(()=>!app.localPending);
        await open();
        await page.mouse.click(anchor.x+8,anchor.y+8);
        await dialog.waitFor({state:'hidden'});
        await home.locator('[aria-label="偏好设置"]').click();
        await shot('settings');
        await page.keyboard.press('Escape');
        await home.locator('.shareAction').click();
        const shell=page.locator('.share-shell');
        for(const kind of ['embedded','standalone']){
            if(kind==='standalone')await page.goto(site.base+'/share');
            const ttl=shell.locator('[data-ttl]');
            await ttl.focus();
            await page.keyboard.press('Space');
            await page.locator('select[data-ttl]:open').waitFor();
            await shot(kind);
            await page.keyboard.press('Escape');
            await page.locator('select[data-ttl]:open').waitFor({state:'hidden'});
            assert.ok(await ttl.evaluate(el=>document.activeElement===el));
            if(kind==='embedded'){
                await page.keyboard.press('Escape');
                await shell.waitFor({state:'hidden'});
            }
        }
        await page.goto(site.base+'/classic/');
        await page.locator('#engineBtn').click();
        const selected=page.locator('.engine-option.active');
        assert.deepEqual(await selected.evaluate(el=>{
            const mark=getComputedStyle(el,'::after');
            return [getComputedStyle(el).textAlign,mark.content.includes('✓'),mark.display!=='none'];
        }),['left',true,true]);
        const lines=await selected.evaluate(el=>{
            const text=document.createRange();
            text.selectNodeContents(el);
            return text.getClientRects().length;
        });
        assert.equal(lines,1,'默认选中项单行显示');
        await shot('classic');
        await page.keyboard.press('Escape');
        await page.goto(site.base+'/admin/');
        await page.locator('.ui-dialog input[type=password]').waitFor();
        await shot('login');
        await page.locator('.ui-dialog input[type=password]').fill(pass);
        await page.locator('.ui-dialog button[type=submit]').click();
        await page.locator('#adminTabSync').click();
        const sort=page.locator('#syncSpaceSortButton');
        await sort.click();
        const menu=page.locator('#syncSpaceSortMenu');
        await menu.waitFor();
        await shot('admin');
        const m=await menu.boundingBox(),b=await sort.boundingBox();
        console.log('sort',m,b);
        assert.ok(m.width>=120&&m.x>=11&&m.x+m.width<=width-11);
        assert.equal(await menu.locator('[aria-selected=true]').count(),1);
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        await menu.waitFor({state:'hidden'});
        assert.equal(await page.locator('#syncSpaceSort').inputValue(),'devices');
        await ctx.checkIdle();
    });
}

test('菜单翻转、放大、极矮窗口、降级与搜索建议',async t=>{
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    await site.start();
    const ctx=await browser.newContext({viewport:{width:720,height:450},hasTouch:true});
    const page=await ctx.newPage();
    page.setDefaultTimeout(6000);
    const config=await (await site.request('/api/config')).json();
    config.searchEngines=Array.from({length:50},(_,i)=>({
        id:'engine_'+i,name:'超长搜索引擎名称测试用例'+i,url:site.base+'/engine/'+i+'?q='
    }));
    config.searchEngine='engine_49';
    await ctx.route(site.base+'/api/config*',r=>r.fulfill({json:config}));
    await page.goto(site.base+'/');
    const home=page.locator('#v3Home'),dialog=home.locator('dialog.picker');
    const trigger=home.locator('.query .engine');
    const session=await ctx.newCDPSession(page);
    await trigger.tap();
    await dialog.waitFor();
    for(const [width,height,scale] of [[720,450,1],[1440,900,2],[390,844,1],[320,120,1],[844,390,1]]){
        await page.setViewportSize({width,height});
        await session.send('Emulation.setPageScaleFactor',{pageScaleFactor:scale});
        await page.waitForTimeout(300);
        const m=await dialog.evaluate(el=>{
            const rect=el.getBoundingClientRect(),v=visualViewport;
            const active=el.querySelector('[aria-pressed=true]').getBoundingClientRect();
            const list=el.querySelector('.engineList').getBoundingClientRect();
            return {x:rect.x-v.offsetLeft,y:rect.y-v.offsetTop,w:rect.width,h:rect.height,vw:v.width,vh:v.height,
                up:el.hasAttribute('data-up'),short:el.hasAttribute('data-short'),
                count:el.querySelectorAll('.engineList button').length,
                visible:active.top>=Math.max(rect.top,list.top)-1&&active.bottom<=Math.min(rect.bottom,list.bottom)+1};
        });
        console.log('viewport',width,height,scale,m);
        assert.equal(m.count,50);
        assert.ok(m.x>=11&&m.y>=11&&m.x+m.w<=m.vw-11&&m.y+m.h<=m.vh-11);
        assert.ok(m.visible);
        if(height===120)assert.ok(m.short);
        if(height===450)assert.ok(m.up);
        if(process.env.PABU_EVIDENCE)await page.screenshot({path:path.join(process.env.PABU_EVIDENCE,'edge-'+width+'.png')});
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    for(const feature of ['prefers-reduced-transparency','forced-colors']){
        await session.send('Emulation.setEmulatedMedia',{features:[{name:feature,value:feature==='forced-colors'?'active':'reduce'}]});
        await trigger.tap();
        await dialog.waitFor();
        await page.waitForTimeout(240);
        const style=await dialog.evaluate(el=>[getComputedStyle(el).backdropFilter,getComputedStyle(el).backgroundImage]);
        console.log(feature,style);
        assert.equal(style[0],'none');
        assert.ok(style[1].split(', ').every(layer=>layer==='none'));
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
    }
    await session.send('Emulation.setEmulatedMedia',{features:[]});
    await page.setViewportSize({width:1440,height:900});
    const search=home.locator('.find input');
    try{
        await search.fill('GitHub');
        await home.locator('[role=listbox]').waitFor();
        await page.waitForTimeout(300);
        if(process.env.PABU_EVIDENCE)await page.screenshot({path:path.join(process.env.PABU_EVIDENCE,'search.png')});
    }finally{
        if(await search.inputValue()==='GitHub')await search.fill('');
        await page.keyboard.press('Escape');
    }
});

test('两版触屏编辑、登录、策略及下拉命中区',async t=>{
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    const password=require('node:crypto').randomUUID()+'Az0!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await site.start();
    const failures=[];
    for(const route of ['/classic/admin','/admin/']){
        const ctx=await browser.newContext({viewport:{width:768,height:1024},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
        const page=await ctx.newPage();
        page.setDefaultTimeout(5500);
        async function check(selector){
            const items=await page.locator(selector).all();
            assert.ok(items.length,selector);
            for(const item of items){
                await item.scrollIntoViewIfNeeded();
                const metric=await item.evaluate(el=>{
                    const b=el.getBoundingClientRect(),x=b.x+b.width/2;
                    let hit=0;
                    for(let y=-22;y<22;y++)if(el.contains(document.elementFromPoint(x,b.y+b.height/2+y+.5)))hit++;
                    return [innerWidth,Math.round(b.width),Math.round(b.height),hit];
                });
                console.log(route,selector,metric);
                if(metric.slice(1).some(n=>n<44))failures.push([route,selector,metric]);
            }
        }
        if(route.includes('classic')){
            await page.goto(site.base+'/classic/');
            await page.setViewportSize({width:320,height:568});
            await page.tap('#engineBtn');
            await check('.engine-option');
            await page.keyboard.press('Escape');
            await page.tap('#layoutBtn');
            try{
                if(await page.locator('#localSettingsToggle').getAttribute('aria-expanded')==='false')await page.tap('#localSettingsToggle');
                await check('#localEnginesDetails summary');
                await page.tap('#localSettingsToggle');
                await check('#grid .category-add');
            }finally{
                await page.click('#localCancelBtn');
                await page.locator('#localNavigationTools').waitFor({state:'hidden'});
            }
        }
        await page.setViewportSize({width:768,height:1024});
        await page.goto(site.base+route);
        await page.locator('.ui-dialog input[type=password]').waitFor();
        await check('.ui-dialog-actions button');
        await page.locator('.ui-dialog input[type=password]').fill(password);
        await page.click('.ui-dialog button[type=submit]');
        await page.locator('#modal').waitFor();
        for(const tab of ['Invites','Settings']){
            if(route.includes('classic'))await page.click('.classic-more summary');
            await page.click('#adminTab'+tab);
            for(const width of [320,390,560,561,599,600,601,768,1024,1440]){
                await page.setViewportSize({width,height:width<400?568:900});
                if(tab==='Invites'){
                    await page.locator('.sync-policy-item').first().waitFor();
                    assert.equal(await page.locator('.sync-policy-item').count(),3);
                    await check('.sync-policy-item');
                }else{
                    await check('#themeStyleSelectButton');
                    await page.tap('#themeStyleSelectButton');
                    await page.locator('#themeStyleSelectMenu').waitFor();
                    await check('#themeStyleSelectMenu [role=option]');
                    await page.keyboard.press('Escape');
                }
            }
        }
        await ctx.close();
    }
    assert.deepEqual(failures,[]);
});

for(const width of [1440,390])test('后台概览、快照恢复与默认引擎禁用状态 '+width,async t=>{
    const s=await installation(t),pass=require('node:crypto').randomUUID()+'Z0!';
    fs.writeFileSync(s.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(pass,4)}));
    await s.start();
    const b=await chromium.launch();t.after(()=>b.close());
    const c=await b.newContext({viewport:{width,height:width===390?844:900},hasTouch:width===390,isMobile:width===390,serviceWorkers:'block',deviceScaleFactor:2});
    const p=await c.newPage();p.setDefaultTimeout(8000);
    const el=x=>p.locator(x),click=x=>width===390?el(x).tap():el(x).click(), submit=()=>click('.ui-dialog button[type=submit]');
    const shot=name=>process.env.PABU_EVIDENCE && p.screenshot({path:path.join(process.env.PABU_EVIDENCE,name+'-'+width+'.png')});
    await p.goto(s.base+'/admin/');
    try{
        await el('.ui-dialog input[type=password]').fill(pass);
        await submit();
        await click('#adminTabOverview');
        await c.checkIdle();
        const response=p.waitForResponse(r=>r.url().endsWith('/api/health'));
        await click('#refreshOverview');
        assert.equal((await response).status(),200);
        await c.checkIdle();
        assert.ok((await el('#adminOverview').innerText()).length>12);
        console.log(width,'088 089 090');
        await click('#adminTabSite');
        await click('[data-site-view=list]');
        const filter=el('#adminPanelSite input[aria-label="搜索名称、网址或分类"]');
        await filter.fill('zzz-unmatched');
        assert.equal(await el('.site-rows .pa-link:not([hidden])').count(),0);
        await shot('site-empty');
        await filter.fill('');
        await click('[data-site-view=canvas]');
        await el('#siteGrid').waitFor();
        console.log(width,'092 093');
        await click('#adminTabData');
        const file=p.waitForEvent('download');
        await click('#siteSnapshotExport');
        const snap=JSON.parse(fs.readFileSync(await (await file).path(),'utf8'));
        assert.equal(snap.kind,'pabu-site');
        const original=snap.config.categories[0].name;
        snap.config.categories[0].name='临时分类';
        await el('#siteSnapshotFile').setInputFiles({name:'snapshot.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(snap))});
        await el('.ui-dialog').waitFor();
        await shot('snapshot');
        await submit();
        await p.waitForFunction(()=>app.siteConfig.categories[0].name==='临时分类');
        await click('#siteReinstate');
        await submit();
        await p.waitForFunction(name=>app.siteConfig.categories[0].name===name&&!app.originalSiteDraft,original);
        console.log(width,'116 117 118');
        await click('#adminTabSettings');
        if(!await el('#addEngine').isVisible())await click('[aria-controls=enginesSection]');
        await click('#addEngine');
        const fields=el('.ui-dialog input');
        await fields.nth(0).fill('测试一');
        await fields.nth(1).fill('https://example.test/?q=');
        await shot('engine-add');
        await submit();
        const row='#enginesEditor .devrow:last-child';
        await el(row+' span').filter({hasText:'测试一'}).waitFor();
        await click(row+' button:first-of-type');
        await fields.first().fill('测试二');
        await submit();
        await el(row+' span').filter({hasText:'测试二'}).waitFor();
        console.log(width,'121 122');
        await click('#defaultEngineSelectButton');
        await click('#defaultEngineSelectMenu [role=option]:last-child');
        await p.waitForFunction(()=>app.siteConfig.searchEngine===app.siteConfig.searchEngines.at(-1).id);
        assert.ok(await el(row+' button:last-child').isDisabled());
        assert.ok(await el('#enginesEditor .devrow:first-child button:last-child').isEnabled());
        await click('#defaultEngineSelectButton');
        await click('#defaultEngineSelectMenu [role=option]:first-child');
        await click(row+' button:last-child');
        await submit();
        await p.waitForFunction(()=>!app.siteConfig.searchEngines.some(e=>e.name==='测试二'));
        console.log(width,'123 124');
    }finally{
        if(await el('.ui-dialog').isVisible())await p.keyboard.press('Escape');
        if(await el('#cancelBtn').isVisible()){
            await click('#cancelBtn');
            await p.waitForTimeout(250);
            if(await el('.ui-dialog').isVisible())await submit();
        }
        await c.checkIdle();
    }
});

test('后台排序与站点分类选中面独立于悬停',async t=>{
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    const pass=require('node:crypto').randomUUID()+'Aa9!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(pass,4)}));
    await site.start();
    const ctx=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});
    const page=await ctx.newPage();
    page.setDefaultTimeout(6000);
    const session=await ctx.newCDPSession(page);
    await page.goto(site.base+'/admin/');
    await page.locator('.ui-dialog input[type=password]').fill(pass);
    await page.locator('.ui-dialog button[type=submit]').click();
    const results=[];
    for(const mode of ['reduce','unsupported','forced']){
        // Exercise the existing no-filter CSS branch even in Chrome with filter support.
        if(mode==='unsupported'){
            await page.route('**/styles.css*',async route=>{
                const response=await route.fetch();
                const css=(await response.text()).replaceAll('@supports not (backdrop-filter:blur(1px))','@media all');
                await route.fulfill({response,body:css});
            });
        }else if(mode==='forced')await page.unroute('**/styles.css*');
        await session.send('Emulation.setEmulatedMedia',{features:mode==='unsupported'?[]:
            [mode==='forced'?{name:'forced-colors',value:'active'}:{name:'prefers-reduced-transparency',value:'reduce'}]});
        if(mode!=='reduce')await page.reload();
        for(const native of [false,true]){
            await page.locator(native?'#adminTabSite':'#adminTabSync').click();
            if(native)await page.locator('[data-site-view=list]').click();
            const trigger=page.locator(native?'.pa-link select':'#syncSpaceSortButton').first();
            await trigger.click();
            const picked=page.locator(native?'.pa-link select:open option:checked':'#syncSpaceSortMenu [aria-selected=true]').first();
            await picked.waitFor({state:'attached'});
            await page.waitForTimeout(300);
            const style=await picked.evaluate(el=>{
                const s=getComputedStyle(el);
                return [s.backgroundColor,s.color,s.getPropertyValue('--pabu-pop-picked'),s.getPropertyValue('--pabu-pop-blur')];
            });
            console.log(mode,native,style);
            const expected=await page.evaluate(()=>{
                const probe=document.createElement('span');
                probe.style.cssText='background:Highlight;color:HighlightText';
                document.body.append(probe);
                const css=getComputedStyle(probe);
                const pair=[css.backgroundColor,css.color];
                probe.remove();
                return pair;
            });
            if(process.env.PABU_EVIDENCE)await page.screenshot({path:path.join(process.env.PABU_EVIDENCE,mode+(native?'-native':'-sort')+'.png')});
            if(mode!=='forced'){
                const other=page.locator(native?'.pa-link select:open option:not(:checked)':
                    '#syncSpaceSortMenu [aria-selected=false]').first();
                await other.hover();
                await page.waitForTimeout(200);
                const hovered=await other.evaluate(el=>getComputedStyle(el).backgroundColor);
                console.log('hover',hovered);
                assert.notEqual(hovered,style[0]);
                assert.equal(await picked.evaluate(el=>getComputedStyle(el).backgroundColor),style[0]);
            }
            await page.keyboard.press('Escape');
            results.push(style[3].trim()==='none'&&(mode==='forced'?
                style[0]===expected[0]&&style[1]===expected[1]:style[0]==='rgb(228, 228, 227)'));
        }
    }
    await ctx.checkIdle();
    assert.deepEqual(results,Array(6).fill(true));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

const viewports = [[320,568],[390,844],[768,1024],[1440,900]];
for (const [width,height] of viewports) test('V3 明确选择搜索结果优先于快捷提示 '+width, async t => {
    const site = await installation(t);
    await site.start();
    const config = await (await site.request('/api/config')).json();
    const bookmark = config.categories[0].bookmarks[0];
    bookmark.title = '铁路 12306';
    bookmark.url = site.base+'/rail';
    const prefix = site.base+'/search?q=';
    config.searchEngines.forEach(engine => engine.url = prefix);
    const browser = await chromium.launch();
    t.after(()=>browser.close());
    const touch = width <= 768;
    const ctx = await browser.newContext({viewport:{width,height},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
    const requests = [];
    await ctx.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== site.base) return route.abort();
        if (url.pathname === '/api/config') return route.fulfill({json:config});
        if (/^\/api\/(p|file|rtc)\//.test(url.pathname)) requests.push(url.pathname);
        return route.continue();
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(6000);
    await page.addInitScript(()=>{
        window.destinations = [];
        window.open = url => window.destinations.push(url);
    });
    await page.goto(site.base+'/');
    const input = page.locator('#v3Home .find input');
    const options = page.getByRole('option');
    const press = el => touch ? el.tap() : el.click();
    async function choose(value, target, keyboard=false) {
        await input.fill(value);
        await page.locator('#v3Home .shortcuts').waitFor();
        const row = options.filter({hasText:target === bookmark.url ? '铁路' : '搜索网页'});
        await row.waitFor();
        if (keyboard) {
            await input.press('ArrowDown');
            assert.equal(await row.getAttribute('aria-selected'), 'true');
            await input.press('Enter');
        } else await press(row);
        await page.waitForFunction(()=>window.destinations.length || document.querySelector('.share-desk'));
        assert.deepEqual(await page.evaluate(()=>window.destinations.splice(0)), [target]);
        assert.equal(await page.locator('.share-desk').count(), 0);
        await page.waitForFunction(el=>el.value === '', await input.elementHandle());
    }
    await choose('12306', bookmark.url);
    for (const value of ['12306','123456','trip-321','>hello','》'])
        await choose(value, prefix+encodeURIComponent(value));
    await choose('12306', prefix+'12306', true);
    assert.deepEqual(requests, []);
    await input.fill(site.base+'/p/abcdefghijklmnopqrstuvwxyz#123456');
    await page.locator('#v3Home .shortcuts').waitFor();
    await page.locator('#v3Home .find').getByText('没有匹配项').waitFor();
    assert.equal(await options.count(), 0);
    await input.fill('12306');
    await input.press('Escape');
    assert.equal(await input.inputValue(), '12306');
    await input.fill('》');
    await input.press('Enter');
    await page.locator('[data-tab=file][aria-pressed=true]').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.destinations), []);
});

for (const [width,height] of viewports) test('V3 长列表、搜索和表单保护 ' + width + '×' + height, async t => {
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const site = await installation(t);
    await site.start();
    const config = await (await site.request('/api/config')).json();
    config.showBookmarkIcons = true;
    config.searchEngines = Array.from({length:50},(_,i)=>({
        id:'engine_'+i, name:'搜索引擎'+i, url:site.base+'/search/'+('long/'.repeat(12))+i+'?q='
    }));
    config.searchEngine = config.searchEngines[0].id;
    config.categories = Array.from({length:12},(_,i)=>({
        id:'cat_'+i, name:'类别'+(i+1),
        bookmarks:Array.from({length:i<2?120:12},(_,j)=>({
            id:'bm_'+i+'_'+j, title:j?'书签'+i+'-'+j:'很长的书签标题'.repeat(6),
            url:site.base+'/bookmark/'+i+'/'+j, iconUrl:site.base+'/pabu.svg'
        }))
    }));
    const browser = await chromium.launch();
    t.after(()=>browser.close());
    const ctx = await browser.newContext({viewport:{width,height},deviceScaleFactor:1,isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
    await ctx.route('**/*',route=>{
        const url = new URL(route.request().url());
        if(url.origin!==site.base||url.pathname==='/api/icon')return route.abort();
        if(url.pathname==='/api/config')return route.fulfill({json:config});
        return route.continue();
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(site.base+'/');
    const home = page.locator('#v3Home');
    const first = home.locator('.site').first();
    await first.waitFor();
    assert.equal(await home.locator('.site').count(),360);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await home.locator('.engine').click();
    await home.locator('.picker .engineList').waitFor();
    const picker=await home.locator('.picker').boundingBox();
    const engine=await home.locator('.engine').boundingBox();
    assert.ok(Math.abs(picker.width-Math.max(engine.width,196))<1&&Math.abs(picker.x-engine.x)<1);
    assert.equal(await home.locator('.picker').getByText('管理搜索引擎').count(),0);
    await page.keyboard.press('End');
    assert.ok(await home.locator('.engineList button:last-child').evaluate(el=>el.getRootNode().activeElement===el));
    await page.keyboard.press('Escape');
    assert.equal(await home.locator('.allCats,.manage,.layoutRow').count(),0);
    const preferences=home.locator('[aria-label="偏好设置"]');
    await preferences.click();
    const dialog=home.locator('dialog');
    assert.equal(await dialog.getByText(/多端同步|使用说明/).count(),0);
    await dialog.getByRole('button',{name:/^搜索引擎/}).press('Enter');
    await dialog.locator('.engineListEditor').waitFor();
    assert.ok(await dialog.locator('.engineRow button').first().evaluate(el=>{
        const box=el.getBoundingClientRect(), bounds=el.closest('dialog').getBoundingClientRect();
        return el.getRootNode().activeElement===el && box.top>=bounds.top && box.bottom<=bounds.bottom;
    }));
    const engineLabels=dialog.locator('.engineRow .label');
    const engineOrder=await engineLabels.allTextContents();
    await dialog.locator('.engineRow button').first().press('Alt+ArrowDown');
    assert.equal(await engineLabels.nth(1).textContent(),engineOrder[0]);
    await dialog.locator('.engineRow').nth(1).locator('button').first().press('Alt+ArrowUp');
    assert.deepEqual(await engineLabels.allTextContents(),engineOrder);
    assert.equal(await home.locator('.editing').count(),0);
    await page.keyboard.press('Escape');
    const appearance=()=>dialog.getByText('外观与布局',{exact:true}).click();
    const styles=dialog.locator('[aria-label="书签样式"] button');
    const icons=styles.last();
    for(const fail of [false,true]){
        // 只延迟下一次真实写入，失败时由应用自行回滚引擎。
        await page.evaluate(fail=>{
            const store=app.localStore, write=store.write;
            const gate=new Promise(resolve=>window.releaseWrite=resolve);
            store.write=async function(...args){
                store.write=write;
                await gate;
                if(fail)throw Error('模拟引擎保存失败');
                return write.apply(this,args);
            };
        },fail);
        try{
            await home.locator('.engine').click();
            await home.locator('.engineList button').nth(fail?2:1).click();
            await preferences.click();
            assert.equal(await page.evaluate(()=>app.localPending),1);
            assert.ok(await dialog.getByText('正在保存导航，请稍候').isVisible());
            assert.equal(await dialog.locator('.quickSettings').count(),0);
            await appearance();
            assert.ok(await icons.isDisabled());
        }finally{
            await page.evaluate(()=>{window.releaseWrite();delete window.releaseWrite});
        }
        await page.waitForFunction(()=>!app.localPending);
        await dialog.getByText('正在保存导航，请稍候').waitFor({state:'hidden'});
        // 提示属于上一级面板，等待当前面板收到写入结束后的渲染。
        await icons.and(home.locator('button:enabled')).waitFor();
        assert.ok(await icons.isEnabled());
        assert.deepEqual(await page.evaluate(()=>[app.config.searchEngine,!!app.localError,app.editLayout]),['engine_1',fail,false]);
        await styles.nth(Number(fail)).click();
        await page.waitForFunction(()=>!app.localPending);
        assert.equal(await home.locator('.editing').count(),0);
        await page.keyboard.press('Escape');
        await page.reload();
        await first.waitFor();
        assert.deepEqual(await page.evaluate(()=>[app.config.searchEngine,app.config.showBookmarkIcons]),['engine_1',fail]);
        console.log(width,fail?'回滚':'保存','后图标重载',fail);
    }
    await preferences.click();
    await appearance();
    await styles.first().click();
    assert.equal(await home.locator('.editing,.site .logo').count(),0);
    await page.waitForFunction(()=>!app.localPending);
    await page.keyboard.press('Escape');
    await page.reload();
    await first.waitFor();
    assert.equal(await home.locator('.site .logo').count(),0);
    await preferences.click();
    await appearance();
    await icons.click();
    await page.waitForFunction(()=>!app.localPending);
    await home.locator('.logo').first().waitFor();
    const directory=dialog.locator('[aria-label="导航视图"] button');
    await directory.last().click();
    await page.keyboard.press('Escape');
    assert.equal(await home.locator('.rail,.manage,.layoutRow').count(),0);
    await home.locator('.catHead').first().click();
    assert.equal(await home.locator('.site').count(),240);
    await home.locator('.catHead').first().click();
    await preferences.click();
    await appearance();
    await directory.first().click();
    await page.keyboard.press('Escape');
    await home.locator('[aria-label="偏好设置"]').click();
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    const scene=home.locator('.screen');
    assert.equal(await dialog.locator('select').count(),0);
    assert.equal(await dialog.locator('input[type=file]').count(),1);
    await dialog.getByText('晨山',{exact:true}).waitFor();
    const views=dialog.locator('[aria-label="导航视图"] button');
    await views.nth(1).click();
    await dialog.locator('.sampleList').waitFor();
    await home.locator('main .directory').first().waitFor();
    await views.first().click();
    assert.equal(await dialog.locator('.sampleList').count(),0);
    await dialog.getByRole('switch').uncheck();
    assert.equal(await home.locator('.homeIntro .clock').count(),0);
    await dialog.getByRole('switch').check();
    const focused=locator=>locator.evaluate(el=>el.getRootNode().activeElement===el);
    const locked=()=>page.evaluate(()=>getComputedStyle(document.documentElement).overflowY==='hidden');
    assert.ok(await locked());
    await home.getByText('返回设置',{exact:true}).click();
    assert.equal(await scene.getAttribute('data-wall'),'sky');
    assert.ok(await focused(home.locator('dialog .rows button').first()));
    await page.keyboard.press('Escape');
    assert.ok(await focused(home.locator('[aria-label="偏好设置"]')));
    assert.equal(await locked(),false);
    const share=home.getByRole('button',{name:'分享与取件'});
    await share.click();
    const desk=page.locator('.v3-share .share-desk');
    const navTop=(await desk.locator('nav').boundingBox()).y;
    for(const tab of ['file','receive','text']){
        await desk.locator('[data-tab='+tab+']').click();
        await desk.locator('[data-panel='+tab+']').waitFor();
        assert.ok(Math.abs((await desk.locator('nav').boundingBox()).y-navTop)<2);
        assert.ok(await desk.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    }
    await desk.locator('[data-send]').click();
    await desk.locator('#shareTextError').waitFor();
    await desk.locator('textarea').fill('测试');
    assert.ok(await desk.locator('#shareTextError').isHidden());
    await desk.locator('textarea').fill('');
    await desk.locator('[data-tab=text]').press('End');
    const pickupField=desk.locator('[data-panel=receive] form input');
    await pickupField.fill('格式错误');
    await pickupField.press('Enter');
    await desk.locator('#pickupError').waitFor();
    await pickupField.fill('');
    assert.ok(await desk.locator('#pickupError').isHidden());
    await desk.locator('[data-close]').click();
    assert.ok(await focused(share));
    const input = home.locator('.find input');
    assert.equal(await input.evaluate(el=>getComputedStyle(el,'::placeholder').color),'rgba(0, 0, 0, 0)');
    await home.locator('.find input + span[aria-hidden]').waitFor();
    await input.click();
    assert.equal(await home.locator('.find [data-glass-drop]').count(),0);
    assert.equal(await home.locator('.query').evaluate(el=>getComputedStyle(el).animationName),'none');
    const railBefore=(await home.locator('.rail').boundingBox()).y;
    await input.fill('没有匹配项XYZ');
    assert.equal(await home.locator('.homeEmpty').count(),0);
    assert.equal(await home.locator('.site').count(),360);
    await home.locator('[data-search-results] [role=option]').first().waitFor();
    const results=home.locator('[data-search-results]');
    assert.equal(await results.evaluate(el=>getComputedStyle(el,'::before').backgroundColor),'rgb(245, 245, 244)');
    // 选项可见时面板仍在缩放，等最终几何稳定后再比较内缩和圆角。
    await page.waitForFunction(()=>{
        const panel=document.querySelector('#v3Home')?.shadowRoot?.querySelector('[data-search-results]');
        return panel && panel.getAnimations({subtree:true}).every(a=>
            a.effect.getTiming().iterations===Infinity || a.playState==='finished');
    });
    const result=await results.boundingBox();
    const geometry=await results.evaluate(el=>{
        const query=el.closest('.query'),ring=getComputedStyle(query);
        const panel=getComputedStyle(el,'::before'),row=el.querySelector('[role=option]');
        const bounds=el.getBoundingClientRect();
        return {
            gap:bounds.top+parseFloat(panel.top)-query.getBoundingClientRect().bottom
                -parseFloat(ring.outlineWidth)-parseFloat(ring.outlineOffset),
            inset:row.getBoundingClientRect().left-bounds.left,
            radiusDelta:parseFloat(panel.borderTopLeftRadius)-parseFloat(getComputedStyle(row).borderTopLeftRadius)
        };
    });
    assert.ok(Math.abs(geometry.gap-8)<1);
    assert.ok(Math.abs(geometry.inset-geometry.radiusDelta)<1);
    const field=await home.locator('.find').boundingBox();
    const engineBox=await home.locator('.query .engine').boundingBox();
    assert.ok(result.x>=engineBox.x+engineBox.width-1);
    assert.ok(Math.abs(result.x-field.x)<1 && Math.abs(result.width-field.width)<1);
    assert.ok(Math.abs((await home.locator('.rail').boundingBox()).y-railBefore)<1);
    assert.equal(await home.locator('.find [data-glass-host]').evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
    await input.fill('');
    await page.keyboard.press('Escape');
    await first.waitFor();
    const track=home.locator('.rail');
    const compact=track.locator('.compactSearch');
    const scroll=async y=>page.evaluate(top=>new Promise(resolve=>{
        scrollTo(0,top);
        requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    }),y);
    const progress=()=>track.evaluate(el=>Number(getComputedStyle(el).getPropertyValue('--compact')));
    await scroll(0);
    const start=(await track.boundingBox()).y;
    assert.equal(await progress(),0);
    const bounds=await track.locator('.category').boundingBox();
    await page.mouse.move(bounds.x+12,bounds.y+16);
    await page.mouse.wheel(0,120);
    await page.waitForFunction(()=>scrollY>0);
    assert.equal(await track.locator('.category').evaluate(el=>el.scrollTop),0);
    await scroll(0);
    const midpoint=start-56;
    await scroll(midpoint);
    assert.ok(Math.abs(await progress()-.5)<.04);
    assert.equal(await track.evaluate(el=>getComputedStyle(el,'::before').content),'none');
    await scroll(1600);
    const rail = home.locator('.rail.pinned');
    await rail.waitFor();
    const edge=await rail.evaluate(el=>{
        const wall=getComputedStyle(el.closest('.screen'));
        const cover=getComputedStyle(el,'::before'),shade=getComputedStyle(el,'::after');
        return [cover.backgroundImage===wall.backgroundImage,cover.backgroundPosition===wall.backgroundPosition,
            cover.maskImage.includes('linear-gradient'),cover.backdropFilter,shade.backgroundImage.includes('radial-gradient'),
            Math.abs(parseFloat(cover.width)-el.clientWidth)<1,Math.abs(parseFloat(shade.width)-el.clientWidth)<1];
    });
    assert.deepEqual(edge,[true,true,true,'none',true,true,true]);
    assert.equal(await compact.evaluate(el=>getComputedStyle(el).color),'rgb(25, 25, 28)');
    assert.equal(await progress(),1);
    await scroll(midpoint);
    assert.ok(Math.abs(await progress()-.5)<.04);
    await scroll(1600);
    await compact.click();
    await page.waitForFunction(()=>window.scrollY===0);
    assert.ok(await input.evaluate(el=>el.getRootNode().activeElement===el));
    await input.blur();
    await page.emulateMedia({reducedMotion:'reduce'});
    await input.focus();
    assert.equal(await home.locator('.query').evaluate(el=>getComputedStyle(el).animationName),'none');
    await input.blur();
    await scroll(midpoint);
    assert.equal(await progress(),0);
    await scroll(1600);
    assert.equal(await progress(),1);
    await page.emulateMedia({reducedMotion:'no-preference'});
    const tabs=track.locator('[role=radio]');
    const choose=async i=>width<600?tabs.nth(i).tap():tabs.nth(i).click();
    await scroll(midpoint);
    await choose(1);
    assert.ok(Math.abs(await progress()-.5)<.04);
    await scroll(900);
    const position=()=>track.evaluate(el=>[scrollY,el.querySelector('.category').scrollLeft]);
    // 两个目标都已可见时，记录手动横移后的偏移。
    await tabs.nth(1).evaluate(el=>{
        const box=el.closest('.category');
        box.scrollLeft+=el.getBoundingClientRect().left-box.getBoundingClientRect().left-2;
    });
    const saved=await position();
    await choose(2);
    await choose(2);
    assert.deepEqual(await position(),saved);
    await tabs.nth(2).press('ArrowLeft');
    assert.ok(await focused(tabs.nth(1)));
    assert.deepEqual(await position(),saved);
    await track.evaluate(el=>{
        const items=el.querySelectorAll('[role=radio]');
        for(const i of [2,1,2])items[i].click();
    });
    await tabs.nth(2).and(home.locator('[aria-checked=true]')).waitFor();
    assert.deepEqual(await position(),saved);
    assert.ok(await track.locator('.category').evaluate(box=>{
        const tops=Array.from(box.querySelectorAll('[role=radio]'),el=>el.offsetTop);
        return new Set(tops).size===1&&getComputedStyle(box).overflowY==='hidden';
    }));
    for(let i=2;i<12;i++)await tabs.nth(i).press('ArrowRight');
    await home.locator('section.subset').waitFor();
    assert.equal(await home.locator('.site').count(),12);
    assert.ok(await focused(tabs.last()));
    assert.ok(await track.evaluate(el=>el.classList.contains('pinned')&&el.getBoundingClientRect().top===0));
    assert.ok(await compact.isVisible());
    assert.equal(await compact.evaluate(el=>el.closest('.compactSlot').inert),false);
    assert.equal(await progress(),1);
    assert.ok(await tabs.last().evaluate(el=>{
        const box=el.closest('.category').getBoundingClientRect(),r=el.getBoundingClientRect();
        return r.left>=box.left-1&&r.right<=box.right+1;
    }));
    const tab = await home.locator('.rail').boundingBox();
    const item = await first.boundingBox();
    assert.ok(item.y>=tab.y+tab.height&&item.y<height);
    await input.fill('书签0-1');
    await home.locator('[data-search-results] [role=option]').filter({hasText:'书签0-1'}).first().waitFor();
    assert.equal(await home.locator('.site').count(),12);
    assert.equal(await tabs.last().getAttribute('aria-checked'),'true');
    await input.fill('');
    await page.keyboard.press('Escape');
    await home.locator('section.subset').waitFor();
    assert.equal(await home.locator('.site').count(),12);
    await home.locator('[aria-label="编辑导航"]').click();
    await home.locator('.editActions').waitFor();
    assert.equal(await page.locator('#localNavigationStatus').isVisible(),false);
    assert.equal(await home.locator('.manage,.edit').count(),0);
    assert.equal(await home.locator('header .editActions button').count(),3);
    const strip=home.locator('.categoryStrip');
    if(await strip.locator(':scope > button').count()){
        const [left,center,right]=await strip.evaluate(el=>Array.from(el.children,b=>b.getBoundingClientRect().toJSON()));
        assert.ok(left.right<=center.left&&center.right<=right.left);
        await page.waitForFunction(()=>!document.querySelector('#v3Home').shadowRoot.querySelector('[aria-label=向左滚动分类]').disabled);
        await strip.getByLabel('向左滚动分类').click();
        await page.waitForFunction(()=>!document.querySelector('#v3Home').shadowRoot.querySelector('[aria-label=向右滚动分类]').disabled);
    }
    await home.getByText('切换目录').click();
    assert.equal(await home.locator('.rail').count(),0);
    assert.equal(await home.locator('.addBookmark').count(),12);
    await home.getByText('切换网格').click();
    await home.getByRole('button',{name:'新增分类',exact:true}).click();
    await home.getByLabel('分类名').fill('回归分类');
    await home.getByText('应用到草稿').click();
    const lastRow=home.locator('.category [role=radio]').last();
    await lastRow.dblclick();
    assert.equal(await home.getByLabel('分类名').inputValue(),'回归分类');
    await page.keyboard.press('Escape');
    await home.locator('.category [role=radio]').first().click();
    await home.locator('.site').first().click();
    await home.getByText('从草稿移除',{exact:true}).click();
    assert.ok(await focused(home.locator('dialog').getByText('取消',{exact:true})));
    await page.keyboard.press('Escape');
    assert.ok(await focused(home.getByText('从草稿移除',{exact:true})));
    await page.keyboard.press('Escape');
    await home.getByText('＋ 添加书签').click();
    const title = home.locator('input[name=name]');
    await title.fill('临时草稿');
    const categoryCount=await page.evaluate(()=>app.localSettingsDraft.categories.length);
    await home.locator('.categoryChoice').click();
    const searchCategory=home.getByLabel('搜索或新建分类');
    await searchCategory.fill('临时未应用分类');
    await searchCategory.press('Enter');
    assert.equal(await home.locator('input[name=newCategory]').inputValue(),'临时未应用分类');
    await title.focus();
    await page.keyboard.press('Escape');
    assert.ok(await focused(home.getByText('继续编辑')));
    await home.getByText('继续编辑').click();
    assert.equal(await title.inputValue(),'临时草稿');
    assert.ok(await focused(title));
    await page.keyboard.press('Escape');
    assert.ok(await home.locator('dialog[open] .discardPrompt').isVisible());
    assert.ok(await focused(home.getByText('继续编辑')));
    assert.equal(await title.inputValue(),'临时草稿');
    await home.getByText('放弃输入').click();
    assert.equal(await page.evaluate(()=>app.localSettingsDraft.categories.length),categoryCount);
    await home.locator('.editActions').getByText('保存',{exact:true}).click();
    await preferences.waitFor();
    await page.reload();
    await home.getByRole('radio',{name:'回归分类'}).waitFor();
    await home.getByText('使用说明',{exact:true}).click();
    await page.locator('.help-close').waitFor();
    assert.equal(await page.locator('.help-content .grid').count(),0);
    assert.equal(await page.locator('.help-topics summary').count(),4);
    await page.getByText('编辑与排序',{exact:true}).click();
    assert.ok(await page.locator('.help-topics kbd').getByText('F2').isVisible());
    await page.locator('.help-topics summary').last().press('Tab');
    assert.ok(await focused(page.locator('.help-close')));
    await page.keyboard.press('Escape');
    await page.locator('.help-close').waitFor({state:'hidden'});
    await preferences.waitFor();
    assert.equal(await home.locator('.editActions').count(),0);
    await home.locator('[aria-label="编辑导航"]').click();
    await home.locator('.editActions').waitFor();
    await home.locator('.editActions').getByText('取消',{exact:true}).click();
    await home.locator('.editActions').waitFor({state:'detached'});
    await home.locator('[aria-label="编辑导航"]').waitFor();
    await scroll(0);
    await track.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    async function transition(entering,reduce,reverseTarget){
        const reverse=reverseTarget!==undefined;
        const sampling=await track.evaluateHandle((el,reverse)=>{
            const frames=[], animations=[];
            let id,turned=false,visibleBeforeReverse=false;
            function sample(time){
                const top=el.getBoundingClientRect().top;
                const [animation]=el.getAnimations();
                if(animation&&!animations.includes(animation))animations.push(animation);
                const timing=animation?.effect.getComputedTiming();
                const tab=el.querySelector('[role=radio]'), box=tab.getBoundingClientRect();
                const hit=tab.contains(el.getRootNode().elementFromPoint(box.x+box.width/2,box.y+box.height/2));
                frames.push({time,top,y:scrollY,hit,leg:animations.indexOf(animation),
                    progress:timing?.progress,elapsed:timing?.localTime,startTime:animation?.startTime});
                if(reverse&&!turned&&timing?.localTime>=40){
                    turned=true;
                    const cancel=Array.from(el.getRootNode().querySelectorAll('.editActions button')).find(b=>b.textContent==='取消');
                    visibleBeforeReverse=!!cancel?.getClientRects().length;
                    if(visibleBeforeReverse)setTimeout(()=>cancel.click(),0);
                }
                id=requestAnimationFrame(sample);
            }
            sample(document.timeline.currentTime);
            return ()=>{
                cancelAnimationFrame(id);
                return {frames,visibleBeforeReverse,states:animations.map(a=>a.playState)};
            };
        },reverse);
        if(entering)await home.locator('[aria-label="编辑导航"]').click();
        else await home.locator('.editActions').getByText('取消',{exact:true}).click();
        // 快速反向时，驱动端轮询可能错过仅持续 40ms 的编辑栏。在点击取消的同一帧核对可见性。
        await home.locator('.editActions').waitFor({state:entering&&!reverse?'visible':'detached'});
        await track.evaluate(async el=>{
            await Promise.all(el.getAnimations().map(a=>a.finished));
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        });
        const {frames,states,visibleBeforeReverse}=await sampling.evaluate(stop=>stop());
        if(reverse)assert.ok(visibleBeforeReverse);
        await sampling.dispose();
        const start=frames[0].top,end=frames.at(-1).top;
        if(reverse)assert.ok(Math.abs(end-start)<1);
        else assert.ok(entering?end-start < -100:end-start > 100);
        assert.ok(frames.every(f=>f.y===0));
        assert.equal(frames.at(-1).leg,-1);
        assert.deepEqual(states,reduce?[]:reverse?['idle','finished']:['finished']);
        if(!reduce){
            const first=frames.findIndex(f=>f.leg===0), last=frames.findLastIndex(f=>f.leg>=0);
            assert.ok(frames.slice(0,first).every(f=>Math.abs(f.top-start)<2),'启动前位置跳变');
            assert.ok(frames.slice(first,last+1).every(f=>f.leg>=0),'动画中断');
            assert.ok(frames.slice(last+1).every(f=>Math.abs(f.top-end)<2),'结束后位置跳变');
            const turn=frames.findLast(f=>f.leg===0);
            if(reverse)assert.ok(turn.top<start-10&&turn.progress<1);
            for(let leg=0;leg<states.length;leg++){
                const samples=frames.filter(f=>f.leg===leg);
                const from=leg===0?start:turn.top, to=reverse&&leg===0?reverseTarget:end;
                assert.ok(samples.some(f=>f.progress>0&&f.progress<1),'未采到动画中间帧');
                // 等待浏览器确定起点的帧可以重复停在零进度。
                const origin=samples.find(f=>f.startTime!=null).startTime;
                for(const f of samples){
                    const elapsed=f.startTime==null?0:f.time-origin;
                    assert.ok(Math.abs(f.elapsed-elapsed)<2,'动画时钟中断 '+JSON.stringify(f));
                    assert.ok(Math.abs(f.top-(from+(to-from)*f.progress))<2,'位置跳变 '+JSON.stringify(f));
                    assert.ok(f.hit,'分类未命中 '+JSON.stringify(f));
                }
            }
        }
        console.log(width,{entering,reduce,reverse,start,end,frames:frames.length});
        await track.locator('[role=radio]').first().click({trial:true});
        return end;
    }
    for(const reducedMotion of ['no-preference','reduce']){
        await page.emulateMedia({reducedMotion});
        const reduce=reducedMotion==='reduce';
        const editTop=await transition(true,reduce);
        await transition(false,reduce);
        if(!reduce)await transition(true,false,editTop);
    }
});

for(const touch of [false,true])test('V3 独立排序、删除回滚和保存重试 '+(touch?'触控':'鼠标'),async t=>{
    const site=await installation(t);
    await site.start();
    const config=await (await site.request('/api/config')).json();
    config.showBookmarkIcons=false;
    config.categories=[2,2,0].map((count,i)=>({id:'c'+i,name:'分类'+i,
        bookmarks:Array.from({length:count},(_,j)=>({id:'b'+i+j,title:'标题'+i+j,url:site.base+'/'+i+'/'+j}))}));
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const context=await browser.newContext({viewport:{width:touch?390:1000,height:740},hasTouch:touch,
        isMobile:touch,serviceWorkers:'block',reducedMotion:'reduce'});
    await context.route(site.base+'/api/config*',route=>route.fulfill({json:config}));
    const page=await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(site.base+'/');
    const home=page.locator('#v3Home'),dialog=home.locator('dialog');
    const edit=home.getByRole('button',{name:'编辑导航'}),bar=home.locator('.editActions');
    const labels=()=>home.locator('.site .label').allTextContents();
    const drag=async(from,to)=>{
        const center=async el=>{
            const {x,y,width,height}=await el.boundingBox();
            return {x:x+width/2,y:y+height/2};
        };
        await page.waitForTimeout(300);
        const a=await center(touch?from.locator('.dragHandle'):from),b=await center(to);
        const start=await from.boundingBox();
        const before=await page.evaluate(()=>JSON.stringify(app.localSettingsDraft));
        const during=async()=>{
            await home.locator('.dragPreview').waitFor();
            const [x,y]=await home.locator('.dragPreview').evaluate(async el=>{
                await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                return el.style.translate.split(' ').map(parseFloat);
            });
            assert.ok(Math.abs(x-start.x-(b.x-a.x))<3);
            assert.ok(Math.abs(y-start.y-(b.y-a.y))<3);
            assert.equal(await page.evaluate(()=>JSON.stringify(app.localSettingsDraft)),before);
            assert.equal(await home.locator('.moving').count(),1);
            assert.equal(await from.evaluate(el=>getComputedStyle(el).cursor),'pointer');
            if(await to.getAttribute('aria-expanded')==='false'){
                await to.locator('..').locator('.foldControl[aria-expanded=true]').waitFor();
                assert.equal(await page.evaluate(()=>JSON.stringify(app.localSettingsDraft)),before);
            }
        };
        if(touch){
            const cdp=await context.newCDPSession(page);
            try{
                await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[a]});
                await page.waitForTimeout(260);
                await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[b]});
                await during();
                await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            }finally{await cdp.detach();}
        }else{
            await page.mouse.move(a.x,a.y);
            await page.mouse.down();
            await page.mouse.move(b.x,b.y,{steps:8});
            await during();
            await page.mouse.up();
        }
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        assert.equal(await home.locator('dialog[open],.moving,.dragPreview,.dropTarget,.receiving,.dragDestination').count(),0);
    };
    await edit.click();
    const sites=home.locator('.site'),tabs=home.locator('.editTab [role=radio]');
    assert.equal(await home.locator('.pencil').count(),4);
    await drag(sites.nth(2),sites.nth(1));
    const expected=['标题00','标题10','标题01','标题11'];
    assert.deepEqual(await labels(),expected);
    assert.deepEqual(await page.evaluate(()=>app.localSettingsDraft.categories.map(c=>c.bookmarks.map(b=>b.id))),[['b00','b01'],['b10','b11'],[]]);
    // 全部视图中，拖到分类与拖到书签的语义不同。移回后保留已排好的全部顺序。
    const membership=()=>page.evaluate(()=>app.localSettingsDraft.categories.map(c=>c.bookmarks.map(b=>b.id)));
    await drag(sites.nth(2),tabs.nth(1));
    assert.deepEqual(await membership(),[['b00'],['b10','b11','b01'],[]]);
    assert.deepEqual(await labels(),expected);
    await tabs.nth(1).click();
    await drag(sites.last(),tabs.first());
    assert.deepEqual(await membership(),[['b00','b01'],['b10','b11'],[]]);
    await home.locator('.editTabs>button').click();
    await drag(tabs.first(),tabs.nth(1));
    assert.deepEqual(await tabs.allTextContents(),['分类1','分类0','分类2']);
    assert.deepEqual(await labels(),expected);
    await bar.getByText('切换目录').click();
    const heads=home.locator('.catHead');
    await drag(heads.nth(1),heads.first());
    assert.match(await heads.first().textContent(),/^分类0/);
    await sites.first().press('Alt+ArrowRight');
    await sites.first().filter({hasText:'标题01'}).waitFor();
    assert.deepEqual(await labels(),['标题01','标题00','标题10','标题11']);
    await home.locator('.foldControl').last().click();
    assert.equal(await heads.last().getAttribute('aria-expanded'),'false');
    await drag(sites.last(),heads.last());
    assert.equal(await heads.last().getAttribute('aria-expanded'),'true');
    assert.deepEqual(await membership(),[['b01','b00'],['b10'],['b11']]);
    await drag(sites.last(),heads.nth(1));
    await drag(sites.last(),home.locator('.addBookmark').last());
    assert.deepEqual(await page.evaluate(()=>app.localSettingsDraft.categories.map(c=>c.bookmarks.length)),[2,1,1]);
    await heads.first().dblclick();
    assert.equal(await dialog.getByLabel('分类名').inputValue(),'分类0');
    await page.keyboard.press('Escape');
    await bar.getByText('切换网格').click();
    assert.deepEqual(await labels(),expected);
    await tabs.nth(1).click();
    await home.getByLabel('删除分类 分类1').click();
    assert.match(await dialog.innerText(),/1 个书签/);
    await dialog.getByText('确认删除').click();
    assert.deepEqual(await labels(),['标题00','标题01','标题11']);
    await bar.getByText('切换目录').click();
    await bar.getByText('取消').click();
    await page.locator('.ui-dialog button[type=submit]').click();
    await edit.waitFor();
    assert.equal(await home.locator('.directory').count(),0);
    assert.deepEqual(await labels(),['标题00','标题01','标题10','标题11']);
    await edit.click();
    await sites.nth(2).press('Alt+ArrowLeft');
    await page.evaluate(()=>{
        const store=app.localStore,write=store.write;
        window.attempts=0;
        store.write=async function(...args){
            if(++window.attempts===1)throw Error('模拟失败');
            return write.apply(this,args);
        };
    });
    await bar.getByText('保存').evaluate(button=>{button.click();button.click();});
    await dialog.getByText('重试保存').waitFor();
    assert.deepEqual(await labels(),expected);
    await dialog.getByText('重试保存').click();
    await edit.waitFor();
    assert.equal(await page.evaluate(()=>window.attempts),2);
    await page.reload();
    await edit.waitFor();
    assert.deepEqual(await labels(),expected);
});

test('分类触控快速纵滑、横滑与长按排序分离',async t=>{
    const site=await installation(t);
    await site.start();
    const config=await (await site.request('/api/config')).json();
    config.showBookmarkIcons=false;
    config.categories=Array.from({length:12},(_,i)=>({
        id:'c'+i,name:'分类'+i,bookmarks:Array.from({length:8},(_,j)=>({
            id:i+'_'+j,title:'标题'+j,url:site.base+'/'+i+'/'+j
        }))
    }));
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const context=await browser.newContext({viewport:{width:390,height:700},hasTouch:true,isMobile:true,
        serviceWorkers:'block',reducedMotion:'reduce'});
    await context.route(site.base+'/api/config*',route=>route.fulfill({json:config}));
    const page=await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(site.base+'/');
    const home=page.locator('#v3Home'),rail=home.locator('.category'),tabs=rail.locator('.editTab [role=radio]');
    await home.getByLabel('编辑导航').click();
    await tabs.first().waitFor();
    const cdp=await context.newCDPSession(page);
    const swipe=async(dx,dy,hold=false)=>{
        const part=tabs.nth(1).locator(hold?'.dragHandle':'span:first-child');
        const {x,y,width,height}=await part.boundingBox();
        const a={x:x+width/2,y:y+height/2};
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[a]});
        try{
            if(hold)await page.waitForTimeout(270);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:a.x+dx,y:a.y+dy}]});
            // 快速移动后在终点停稳再抬手，避免惯性滚动干扰下一次手势。
            if(!hold)await page.waitForTimeout(150);
        }finally{await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    };
    try{
        const before=await tabs.allTextContents();
        await swipe(3,-60);
        assert.ok(await page.evaluate(()=>scrollY>40),'纵滑应滚动页面');
        assert.equal(await rail.evaluate(el=>el.scrollLeft),0);
        await page.evaluate(()=>scrollTo(0,0));
        await swipe(-78,3);
        assert.ok(await rail.evaluate(el=>el.scrollLeft>50));
        assert.equal(await page.evaluate(()=>scrollY),0);
        assert.deepEqual(await tabs.allTextContents(),before);
        assert.equal(await rail.locator('[aria-checked=true]').innerText(),'全部');
        await rail.evaluate(el=>el.scrollLeft=0);
        const first=await tabs.first().boundingBox(),handle=await tabs.nth(1).locator('.dragHandle').boundingBox();
        await swipe(first.x+first.width/2-handle.x-handle.width/2,0,true);
        assert.deepEqual(await tabs.allTextContents(),[before[1],before[0],...before.slice(2)]);
        assert.equal(await home.locator('dialog[open]').count(),0);
        await tabs.first().locator('span:first-child').tap();
        assert.equal(await tabs.first().getAttribute('aria-checked'),'true');
        const tile=home.locator('button.site').first();
        const handleBox=await tile.locator('.dragHandle').boundingBox();
        const point={x:handleBox.x+handleBox.width/2,y:handleBox.y+handleBox.height/2};
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
        try{
            await page.waitForTimeout(270);
            for(const dx of [-24,0])await cdp.send('Input.dispatchTouchEvent',{
                type:'touchMove',touchPoints:[{x:point.x+dx,y:point.y}]
            });
        }finally{await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
        assert.equal(await home.locator('dialog[open]').count(),0);
        assert.equal(await tile.getAttribute('data-dragged'),'true');
        for(let i=0;i<2;i++){
            await tile.locator('.label').tap();
            await home.locator('dialog[open][aria-label="修改书签"]').waitFor();
            await page.keyboard.press('Escape');
            await home.locator('dialog[open]').waitFor({state:'hidden'});
        }
    }finally{
        await cdp.detach();
        const changed=await page.evaluate(()=>app.localSettingsChanged());
        await home.locator('.editActions').getByText('取消').click();
        if(changed)await page.locator('.ui-dialog button[type=submit]').click();
        await home.getByLabel('编辑导航').waitFor();
    }
});

test('粗指针分享按钮的实际命中区与半透明彩色图标', async t => {
    // 先登记浏览器回收，失败时保留回环站点供原宿主核对。
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const site = await installation(t);
    await site.start();
    const config = await (await site.request('/api/config')).json();
    config.themeStyle = 'liquid';
    config.showBookmarkIcons = true;
    config.categories = [{ id: 'a', name: '样本', bookmarks: ['mixed', 'dark'].map(id => ({
        id, title: id, url: site.base + '/' + id, iconUrl: site.base + '/' + id + '.svg'
    })) }];
    for (const width of [390, 768]) {
        const ctx = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
        await ctx.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin !== site.base) return route.abort();
            if (url.pathname === '/api/config') return route.fulfill({ json: config });
            if (['/mixed.svg', '/dark.svg'].includes(url.pathname)) {
                const fill = url.pathname === '/mixed.svg' ? '#044958' : '#111';
                return route.fulfill({ contentType: 'image/svg+xml', body:
                    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">' +
                    '<rect x="4" y="4" width="24" height="16" fill="#111"/>' +
                    '<rect x="4" y="20" width="24" height="8" fill="' + fill + '" opacity=".45"/></svg>' });
            }
            return route.continue();
        });
        const page = await ctx.newPage();
        await page.goto(site.base + '/');
        const home = page.locator('#v3Home');
        await home.locator('.site img[data-icon-state=loaded]').nth(1).waitFor();
        assert.deepEqual(await home.locator('.site img').evaluateAll(images =>
            images.map(img => [getComputedStyle(img).filter.includes('invert'),
                getComputedStyle(img).backgroundColor!=='rgba(0, 0, 0, 0)'])), [[false,false],[false,true]]);
        const hit = await home.locator('.shareAction').evaluate(button => {
            const { x, y, width, height } = button.getBoundingClientRect();
            const root = button.getRootNode();
            return Array.from({ length: 44 }, (_, i) => i - 22).every(offset =>
                button.contains(root.elementFromPoint(x + width / 2, y + height / 2 + offset)) &&
                button.contains(root.elementFromPoint(x + width / 2 + offset, y + height / 2)));
        });
        assert.ok(hit, '分享命中区不足 44px，视口宽度 ' + width);
        await ctx.close();
    }
});

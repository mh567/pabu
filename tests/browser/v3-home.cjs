'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

for (const width of [1440,390,320]) test('V3 长列表、搜索和表单保护 ' + width, async t => {
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const site = await installation(t);
    await site.start();
    const config = await (await site.request('/api/config')).json();
    config.showBookmarkIcons = true;
    config.categories = Array.from({length:12},(_,i)=>({
        id:'cat_'+i, name:'类别'+(i+1),
        bookmarks:Array.from({length:12},(_,j)=>({
            id:'bm_'+i+'_'+j, title:j?'书签'+i+'-'+j:'很长的书签标题'.repeat(6),
            url:site.base+'/bookmark/'+i+'/'+j, iconUrl:site.base+'/icon.svg'
        }))
    }));
    const browser = await chromium.launch();
    t.after(()=>browser.close());
    const ctx = await browser.newContext({viewport:{width,height:800},isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
    await ctx.route('**/*',route=>{
        const url = new URL(route.request().url());
        if(url.origin!==site.base||url.pathname==='/api/icon')return route.abort();
        if(url.pathname==='/api/config')return route.fulfill({json:config});
        return route.continue();
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(site.base+'/v3/');
    const home = page.locator('#v3Home');
    const first = home.locator('.site').first();
    await first.waitFor();
    assert.equal(await home.locator('.site').count(),144);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await home.locator('.engine').click();
    await home.locator('.picker .engineList').waitFor();
    await page.keyboard.press('End');
    assert.ok(await home.locator('.engineList button:last-child').evaluate(el=>el.getRootNode().activeElement===el));
    await page.keyboard.press('Escape');
    await home.locator('.layoutRow').getByText('分类目录').click();
    await home.getByText('折叠全部').click();
    assert.equal(await home.locator('.site').count(),0);
    await home.getByText('展开全部').click();
    await home.getByText('切换网格').click();
    await home.locator('[aria-label="偏好设置"]').click();
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    await home.locator('dialog .walls').waitFor();
    await page.keyboard.press('Escape');
    await home.getByText('分享与取件',{exact:true}).first().click();
    const desk=page.locator('.v3-share .share-desk');
    for(const tab of ['file','receive','text']){
        await desk.locator('[data-tab='+tab+']').click();
        await desk.locator('[data-panel='+tab+']').waitFor();
    }
    await desk.locator('[data-close]').click();
    const input = home.locator('.find input');
    assert.equal(await input.evaluate(el=>getComputedStyle(el,'::placeholder').color),'rgba(0, 0, 0, 0)');
    await home.locator('.find input + span[aria-hidden]').waitFor();
    await input.fill('没有匹配项XYZ');
    await home.locator('.empty').waitFor();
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
    const midpoint=start-56;
    await scroll(midpoint);
    assert.ok(Math.abs(await progress()-.5)<.04);
    await scroll(1600);
    const rail = home.locator('.rail.pinned');
    await rail.waitFor();
    assert.equal(await rail.evaluate(el=>getComputedStyle(el,'::before').backgroundColor),'rgb(18, 33, 58)');
    assert.match(await rail.evaluate(el=>getComputedStyle(el,'::after').backgroundImage),/linear-gradient/);
    assert.equal(await progress(),1);
    await scroll(midpoint);
    assert.ok(Math.abs(await progress()-.5)<.04);
    await scroll(1600);
    await compact.click();
    await page.waitForFunction(()=>window.scrollY===0);
    assert.ok(await input.evaluate(el=>el.getRootNode().activeElement===el));
    await input.blur();
    await page.emulateMedia({reducedMotion:'reduce'});
    await scroll(midpoint);
    assert.equal(await progress(),0);
    await scroll(1600);
    assert.equal(await progress(),1);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await home.locator('.allCats').click();
    const search = home.locator('dialog input[aria-label="查找分类"]');
    await search.fill('不存在');
    await home.getByText('没有匹配的分类').waitFor();
    await search.fill('类别12');
    await home.getByRole('button',{name:'类别12',exact:true}).click();
    await home.locator('section.subset').waitFor();
    assert.equal(await home.locator('.site').count(),12);
    const tab = await home.locator('.rail').boundingBox();
    const item = await first.boundingBox();
    assert.ok(item.y>=tab.y+tab.height&&item.y<800);
    await input.fill('书签0-1');
    await home.locator('.site').filter({hasText:'书签0-1'}).first().waitFor();
    await input.fill('');
    await page.keyboard.press('Escape');
    await home.locator('section.subset').waitFor();
    assert.equal(await home.locator('.site').count(),12);
    await home.locator('[aria-label="编辑导航"]').click();
    await home.locator('.edit').waitFor();
    assert.equal(await page.locator('#localNavigationStatus').isVisible(),false);
    await home.getByText('＋ 添加书签').click();
    const title = home.locator('input[name=name]');
    await title.fill('临时草稿');
    await page.keyboard.press('Escape');
    await home.getByText('继续编辑').click();
    assert.equal(await title.inputValue(),'临时草稿');
    await page.keyboard.press('Escape');
    await home.getByText('放弃输入').click();
    await home.locator('.edit').getByText('取消').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
});

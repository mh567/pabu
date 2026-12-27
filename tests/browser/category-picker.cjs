'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

test('分类目录能直接选到第 100 项，缩放与吸顶后保持可达', async t => {
    const site = await installation(t);
    await site.start();
    const config = await (await site.request('/api/config')).json();
    const last = '旅行与摄影资料归档及超长名称显示检查';
    config.categories = Array.from({length:100},(_,i)=>({
        id:'group_'+i, name:i===99?last:'类别'+(i+1),
        bookmarks:[{id:'link_'+i,title:'链接'+i,url:site.base+'/link/'+i}]
    }));
    const browser = await chromium.launch();
    t.after(()=>browser.close());
    for (const touch of [true,false]) {
        const ctx=await browser.newContext({isMobile:touch,hasTouch:touch,serviceWorkers:'block'});
        await ctx.route('**/*',route=>{
            const url=new URL(route.request().url());
            if(url.origin!==site.base||url.pathname==='/api/icon')return route.abort();
            if(url.pathname==='/api/config')return route.fulfill({json:config});
            return route.continue();
        });
        const page=await ctx.newPage();
        page.setDefaultTimeout(4000);
        await page.goto(site.base+'/');
        const home=page.locator('#v3Home');
        const trigger=home.locator('.categoryTrigger');
        const dialog=home.locator('.categoryPanel');
        const input=dialog.getByLabel('查找分类');
        const click=el=>touch?el.tap():el.click();
        await trigger.waitFor();
        for(const [width,height] of touch?[[320,568],[390,844],[599,700],[600,700],[601,700],[680,320]]:
            [[389,640],[390,640],[391,640],[479,640],[480,640],[481,640],[768,1024],[1440,900]]){
            await page.setViewportSize({width,height});
            await page.evaluate(()=>scrollTo(0,1000));
            await page.waitForTimeout(250);
            await click(trigger);
            await input.fill('无此分类');
            await dialog.getByText('没有匹配的分类').waitFor();
            await input.fill('旅行');
            const match=dialog.getByText(last,{exact:true});
            await match.waitFor();
            await dialog.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
            const bounds=await dialog.boundingBox();
            assert.ok(bounds.x>=-1&&bounds.x+bounds.width<=width+1&&bounds.y>=-1&&bounds.y+bounds.height<=height+1,JSON.stringify(bounds));
            if(process.env.OUT)await page.screenshot({path:process.env.OUT+'/picker-'+width+'.png'});
            if(touch)await click(match);
            else await input.press('Enter');
            await home.locator('section.subset').waitFor();
            const active=home.locator('.category [aria-checked=true]');
            assert.equal(await active.innerText(),last);
            await page.waitForTimeout(150);
            const metrics=await active.evaluate(el=>{
                const box=el.closest('.category').getBoundingClientRect(),r=el.getBoundingClientRect();
                const more=el.closest('.rail').querySelector('.categoryTrigger').getBoundingClientRect();
                return {left:r.left,right:r.right,start:box.left,end:box.right,more:more.left,overflow:document.documentElement.scrollWidth-innerWidth};
            });
            console.log(width,height,metrics);
            assert.ok(metrics.left>=metrics.start-1&&metrics.right<=metrics.end+1&&metrics.end<=metrics.more+1&&metrics.overflow<=0);
            if(process.env.OUT)await page.screenshot({path:process.env.OUT+'/selected-'+width+'.png'});
            await click(trigger);
            assert.equal(await dialog.locator('[aria-pressed=true]').innerText(),last);
            await page.keyboard.press('Escape');
            assert.ok(await trigger.evaluate(el=>el.getRootNode().activeElement===el));
            await click(trigger);
            await input.fill('全部');
            await input.press('Enter');
            await home.locator('section.subset').waitFor({state:'detached'});
        }
        if(touch){
            for(const width of [318,319]){
                await page.setViewportSize({width,height:568});
                await click(trigger);
                await input.fill('旅行');
                await click(dialog.getByText(last,{exact:true}));
                assert.equal(await trigger.innerText(),last);
                assert.ok((await trigger.boundingBox()).width<=width);
            }
        }
        if(!touch){
            const box=home.locator('.category');
            await click(home.getByLabel('向右滚动分类'));
            assert.ok(await box.evaluate(el=>el.scrollLeft>0));
            await click(home.getByLabel('向左滚动分类'));
            // 首项有胶囊内边距，核对可见范围和翻页边界。
            assert.ok(await box.evaluate(el=>el.scrollLeft<=1&&el.querySelector('button').getBoundingClientRect().left>=el.getBoundingClientRect().left-1));
            await home.locator('[aria-label="向左滚动分类"]:disabled').waitFor();
        }
        await page.setViewportSize({width:touch?320:768,height:touch?568:900});
        await page.evaluate(()=>scrollTo(0,0));
        const edit=home.getByLabel('编辑导航');
        await click(edit);
        await home.locator('.editing .editRailTools').waitFor();
        try{
            await click(trigger);
            await input.fill('类别1');
            await click(dialog.getByText('类别1',{exact:true}));
            await click(home.locator('button.site').first());
            await click(home.locator('.categoryChoice'));
            await home.getByLabel('搜索或新建分类').fill('旅行');
            await click(home.locator('.categoryOptions').getByText(last,{exact:true}));
            await click(home.getByText('应用到草稿',{exact:true}));
            await home.locator('dialog[open]').waitFor({state:'hidden'});
            assert.deepEqual(await page.evaluate(()=>app.localSettingsDraft.categories.at(-1).bookmarks.map(b=>b.id)),['link_99','link_0']);
            assert.equal(await home.locator('.editTab [aria-checked=true]').innerText(),last);
        }finally{
            if(await home.locator('dialog[open]').count())await page.keyboard.press('Escape');
            await home.locator('.editActions').getByText('取消',{exact:true}).click();
            if(await page.locator('.ui-dialog').count())await page.locator('.ui-dialog button[type=submit]').click();
            await edit.waitFor();
        }
        assert.deepEqual(await page.evaluate(()=>app.config.categories[0].bookmarks.map(b=>b.id)),['link_0']);
        await ctx.close();
    }
});

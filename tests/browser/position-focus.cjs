'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

async function open(t,width,path) {
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const site=await installation(t);
    const password='StrongPass123!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await bcrypt.hash(password,4)}));
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const context=await browser.newContext({viewport:{width,height:700},serviceWorkers:'block'});
    const page=await context.newPage();
    page.setDefaultTimeout(8000);
    if(path==='/v3/'){
        const config=await (await site.request('/api/config')).json();
        config.showBookmarkIcons=false;
        config.categories=[180,1].map((length,i)=>({id:'cat'+i,name:'分类'+i,
            bookmarks:Array.from({length},(_,j)=>({id:'b'+i+'_'+j,title:'书签'+j,url:site.base+'/'+j}))}));
        config.searchEngines.push(...['A','B'].map(id=>({id:'test'+id,name:'测试'+id,url:site.base+'/'+id+'?q='})));
        await context.route(site.base+'/api/config*',route=>route.fulfill({json:config}));
    }
    if(path==='/')await context.addInitScript(()=>{
        window.restorePut=IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put=()=>{throw new DOMException('initial quota','QuotaExceededError');};
    });
    await page.goto(site.base+path);
    if(path==='/v3/admin/'){
        await page.locator('.ui-dialog input[type=password]').fill(password);
        await page.locator('.ui-dialog button[type=submit]').click();
        await page.locator('#adminTabSync').waitFor();
    }
    return page;
}

const focused=locator=>locator.evaluate(el=>el.getRootNode().activeElement===el);
const settle=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(scrollY)))));

test('长短分类连续点击与键盘切换，编辑态、主动滚动及低高度',async t=>{
    const page=await open(t,390,'/v3/');
    const home=page.locator('#v3Home'),rail=home.locator('.rail'),tabs=rail.locator('[role=radio]');
    const a=tabs.nth(1),b=tabs.nth(2);
    await a.click();
    for(const edit of [false,true]){
        if(edit)await home.locator('[aria-label="编辑导航"]').click();
        await page.evaluate(()=>scrollTo(0,1600));
        assert.equal(await settle(page),1600);
        for(const keyboard of [false,true]){
            if(keyboard)await a.press('ArrowRight');
            else await b.click();
            const clipped=await settle(page);
            assert.ok(clipped<1600);
            const bar=await rail.boundingBox(),item=await home.locator('.site').first().boundingBox();
            assert.ok(Math.abs(bar.y)<=1&&item.y>=bar.y+bar.height-1&&item.y<700);
            if(keyboard){
                assert.ok(await focused(b));
                await page.keyboard.press('ArrowLeft');
                assert.ok(await focused(a));
            }else await a.click();
            assert.equal(await settle(page),1600);
        }
        await rail.evaluate(el=>{
            const tabs=el.querySelectorAll('[role=radio]');
            for(const i of [2,1,2,1])tabs[i].click();
        });
        assert.equal(await settle(page),1600);
        await b.click();
        await page.mouse.move(160,320);
        await page.mouse.wheel(0,-800);
        await page.waitForFunction(()=>scrollY===0);
        await a.click();
        assert.equal(await settle(page),0);
    }
    await page.evaluate(()=>scrollTo(0,1600));
    await b.click();
    await page.setViewportSize({width:390,height:360});
    await settle(page);
    await a.click();
    assert.ok(await settle(page)<1600);
    assert.equal(await rail.evaluate(el=>getComputedStyle(el).position),'relative');
    assert.equal(await home.locator('.screen').evaluate(el=>el.style.minHeight),'');
    await home.locator('.edit').getByText('取消').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
});

test('引擎取消删除还原按钮，确认后编辑下一项从首字段开始',async t=>{
    const page=await open(t,390,'/v3/');
    const home=page.locator('#v3Home'),dialog=home.locator('dialog');
    await home.locator('[aria-label="编辑导航"]').click();
    await home.getByText('保存选项',{exact:true}).click();
    await dialog.getByText('更多编辑选项').click();
    await dialog.getByText('管理搜索引擎').click();
    await page.setViewportSize({width:390,height:320});
    await dialog.locator('[data-return-key="engine:testA"]').click();
    const remove=dialog.locator('[data-return-key="delete-engine"]');
    await remove.focus();
    const top=()=>dialog.evaluate(el=>el.scrollTop);
    const saved=await top();
    assert.ok(saved>0);
    await page.keyboard.press('Enter');
    await dialog.getByText('取消',{exact:true}).click();
    assert.ok(await focused(remove));
    assert.equal(await top(),saved);
    await remove.click();
    await dialog.getByText('确认删除',{exact:true}).click();
    await dialog.locator('[data-return-key="engine:testB"]').click();
    assert.ok(await focused(dialog.locator('input[name=name]')));
    assert.equal(await top(),0);
    await page.keyboard.press('Escape');
    await dialog.getByText('返回编辑').click();
    await home.locator('.edit').getByText('取消').click();
    await page.locator('.ui-dialog button[type=submit]').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
});

test('首次保存成功隐藏同步恢复区前交还焦点',async t=>{
    const page=await open(t,390,'/');
    await page.waitForFunction(()=>window.app?.localError&&!app.syncRestoring&&!app.identityPending);
    await page.evaluate(async()=>{
        if(app.localRevision||app.syncConnection||app.syncPending)throw Error('需要全新访客库');
        IDBObjectStore.prototype.put=window.restorePut;
        app.orphanDiscarded=true;
        await app.openSyncDialog();
    });
    const retry=page.locator('#syncSaveNavigation');
    await retry.focus();
    await page.keyboard.press('Enter');
    await page.locator('#syncNavigationRecovery').waitFor({state:'hidden'});
    assert.ok(await focused(page.locator('#syncClose')));
    await page.keyboard.press('Escape');
    await page.locator('#syncDialog').waitFor({state:'detached'});
});

for(const width of [320,390,1440])test('后台快捷入口和方向键恢复深滚内容 '+width,async t=>{
    const page=await open(t,width,'/v3/admin/');
    const main=page.locator('.pa-main'),settings=page.locator('#adminTabSettings'),invites=page.locator('#adminTabInvites');
    const scroll=()=>main.evaluate(el=>el.scrollTop);
    await invites.click();
    await main.evaluate(el=>{el.scrollTop=120;});
    const saved=await scroll();
    if(width<900)assert.ok(saved>0);
    await page.locator('#adminTabSync').click();
    await main.getByText('管理邀请码',{exact:true}).click();
    assert.ok(await focused(invites));
    assert.equal(await scroll(),saved);
    await settings.click();
    await page.locator('#enginesSection').waitFor();
    const target=page.locator('#enginesSection .devrow').last();
    await target.waitFor();
    await target.evaluate(el=>el.scrollIntoView({block:innerWidth<900?'start':'center'}));
    await settle(page);
    const deep=await scroll(),before=await target.boundingBox();
    assert.ok(deep>100);
    await settings.evaluate(el=>el.focus({preventScroll:true}));
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await settle(page);
    assert.ok(await focused(settings));
    assert.equal(await scroll(),deep);
    const tab=await settings.boundingBox(),box=await main.boundingBox(),row=await target.boundingBox();
    assert.ok(tab.y>=0&&tab.y+tab.height<=700&&tab.x>=0&&tab.x+tab.width<=width+1);
    assert.ok(row.y>=box.y-1&&row.y+row.height<=box.y+box.height+1);
    if(width<900){
        const rail=await page.locator('.pa-rail').boundingBox();
        assert.ok(rail.y+rail.height<=row.y+1);
    }
    assert.ok(await target.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+2));
    }));
    assert.ok(Math.abs(row.y-before.y)<=1);
    await settings.blur();
    await settle(page);
    assert.equal(await scroll(),deep);
    assert.ok(Math.abs((await target.boundingBox()).y-row.y)<=1);
});

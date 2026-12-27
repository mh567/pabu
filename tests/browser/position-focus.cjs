'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

async function open(t,width,path,classicScrollbars=false) {
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const site=await installation(t);
    const password='StrongPass123!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await bcrypt.hash(password,4)}));
    await site.start();
    const browser=await chromium.launch({classicScrollbars});
    t.after(()=>browser.close());
    const context=await browser.newContext({viewport:{width,height:700},serviceWorkers:'block'});
    const page=await context.newPage();
    page.setDefaultTimeout(8000);
    if(path==='/'){
        const config=await (await site.request('/api/config')).json();
        config.showBookmarkIcons=false;
        config.categories=[180,1].map((length,i)=>({id:'cat'+i,name:'分类'+i,
            bookmarks:Array.from({length},(_,j)=>({id:'b'+i+'_'+j,title:'书签'+j,url:site.base+'/'+i+'/'+j}))}));
        config.searchEngines.push(...['A','B'].map(id=>({id:'test'+id,name:'测试'+id,url:site.base+'/'+id+'?q='})));
        await context.route(site.base+'/api/config*',route=>route.fulfill({json:config}));
    }
    if(path==='/classic/')await context.addInitScript(()=>{
        window.restorePut=IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put=()=>{throw new DOMException('initial quota','QuotaExceededError');};
    });
    await page.goto(site.base+path);
    if(path==='/admin/'){
        await page.locator('.ui-dialog input[type=password]').fill(password);
        await page.locator('.ui-dialog button[type=submit]').click();
        await page.locator('#adminTabSync').waitFor();
    }
    return page;
}

const focused=locator=>locator.evaluate(el=>el.getRootNode().activeElement===el);
async function settle(page) {
    // 布局提交后，网格和后台面板的入场位移仍可持续多帧。
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    await page.waitForFunction(()=>{
        const grid=document.querySelector('#v3Home')?.shadowRoot?.querySelector('main>section');
        const panels=document.querySelectorAll('.admin-panel:not([hidden])');
        return [grid,...panels].every(el=>!el || el.getAnimations().every(a=>
            a.effect.getTiming().iterations===Infinity || a.playState==='finished'));
    });
    return page.evaluate(()=>scrollY);
}

// 短页无滑块。对照同一视口的覆盖模式，直接比较书签右侧到轨道末端的实际像素。
async function checkWallpaperEdge(page,home) {
    const sample=async()=>{
        await settle(page);
        const png=await page.screenshot();
        return page.evaluate(async data=>{
            const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
            const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
            const canvas=document.createElement('canvas');
            canvas.width=18;
            canvas.height=200;
            const ctx=canvas.getContext('2d');
            ctx.drawImage(image,image.width-18,300,18,200,0,0,18,200);
            image.close();
            return Array.from(ctx.getImageData(0,0,18,200).data);
        },png.toString('base64'));
    };
    for(const [id,label] of [['sky','晨山'],['custom','自定义']]){
        if(await home.locator('.screen').getAttribute('data-wall')!==id){
            await home.locator('[aria-label="偏好设置"]').click();
            const dialog=home.locator('dialog');
            await dialog.getByText('外观与布局',{exact:true}).click();
            if(id==='sky')await dialog.getByText('删除并恢复晨山').click();
            else await dialog.locator('input[type=file]').setInputFiles('public/v3/sky.webp');
            await home.locator('[data-wall='+id+']').waitFor();
            await page.keyboard.press('Escape');
            await dialog.waitFor({state:'hidden'});
        }
        assert.equal(await home.locator('.screen').getAttribute('data-wall'),id);
        assert.equal(await page.evaluate(()=>innerWidth-document.documentElement.clientWidth),17);
        const track=await sample();
        const overlay=await page.addStyleTag({content:'html{overflow-y:hidden!important;scrollbar-gutter:auto!important}'});
        try {
            await settle(page);
            assert.equal(await page.evaluate(()=>innerWidth-document.documentElement.clientWidth),0);
            const reference=await sample();
            const errors=track.map((v,i)=>Math.abs(v-reference[i]));
            const mean=errors.reduce((a,b)=>a+b,0)/errors.length;
            console.log('右缘',page.viewportSize().width,id,mean,Math.max(...errors));
            assert.ok(mean<1&&Math.max(...errors)<=4,label+'右缘像素不连续');
        } finally {
            await overlay.evaluate(el=>el.remove());
            await settle(page);
        }
    }
}

async function checkGutter(t,classic) {
    const page=await open(t,390,'/',classic);
    const home=page.locator('#v3Home'),tabs=home.locator('.rail [role=radio]');
    await tabs.first().waitFor();
    if(classic)await page.addStyleTag({content:'html::-webkit-scrollbar{width:17px;background:#222}html::-webkit-scrollbar-thumb{background:#888}'});
    const bounds=()=>home.locator('main').evaluate(el=>{
        const {left,width}=el.getBoundingClientRect();
        return [left,width];
    });
    await settle(page);
    const full=await bounds();
    const measure=async(phase,locked)=>{
        await settle(page);
        const {gap,hidden}=await page.evaluate(()=>({
            gap:innerWidth-document.documentElement.clientWidth,
            hidden:getComputedStyle(document.documentElement).overflowY==='hidden'
        }));
        const actual=await bounds();
        console.log('滚动条',classic?'经典':'覆盖',phase,gap,actual);
        assert.ok(await home.locator('.screen').evaluate(el=>{
            const root=getComputedStyle(document.documentElement);
            return root.backgroundImage!=='none'&&root.backgroundImage===getComputedStyle(el).backgroundImage&&
                getComputedStyle(document.body).backgroundImage==='none';
        }));
        assert.equal(hidden,locked);
        if(!locked)assert.ok(classic?gap>0:gap===0);
        assert.deepEqual(actual,full);
    };
    for(const [tab,name] of [[tabs.first(),'长页'],[tabs.last(),'短页']]){
        await tab.click();
        await measure(name,false);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollHeight>innerHeight),name==='长页');
        await home.locator('[aria-label="偏好设置"]').click();
        await measure(name+'锁滚',true);
        await page.keyboard.press('Escape');
        await measure(name+'恢复',false);
        if(classic&&name==='短页'){
            await checkWallpaperEdge(page,home);
            const viewport=page.viewportSize();
            await page.setViewportSize({width:1440,height:800});
            try {await checkWallpaperEdge(page,home);}
            finally {await page.setViewportSize(viewport);}
            await measure('恢复窄屏',false);
        }
    }
    await tabs.first().click();
    await measure('返回全部',false);
    return {page,bounds,full};
}

test('长短分类连续点击与键盘切换，编辑态、主动滚动及低高度',async t=>{
    await checkGutter(t,false);
    const {page,bounds,full}=await checkGutter(t,true);
    const home=page.locator('#v3Home'),rail=home.locator('.rail'),tabs=rail.locator('[role=radio]');
    const a=tabs.nth(1),b=tabs.nth(2);
    await page.evaluate(()=>scrollTo(0,900));
    await settle(page);
    assert.ok(await rail.evaluate(el=>{
        const rect=selector=>el.querySelector(selector).getBoundingClientRect();
        const left=rect('.compactSearch'),tabs=rect('[role=radiogroup]'),right=rect('.categoryTrigger');
        const bar=el.getBoundingClientRect();
        return tabs.left-left.right<=12&&tabs.left>=left.right&&right.left-tabs.right<=12&&right.left>=tabs.right&&
            right.width>=44&&right.height>=44&&Math.abs(left.left+right.right-bar.left-bar.right)<2;
    }));
    await a.click();
    for(const edit of [false,true]){
        if(edit){
            await home.locator('[aria-label="编辑导航"]').click();
            await home.locator('.editing .category').waitFor();
            await page.locator('#localNavigationTools').evaluate(el=>
                Promise.all(el.getAnimations().map(animation=>animation.finished)));
        }
        await page.evaluate(()=>scrollTo(0,1600));
        const saved=await settle(page);
        assert.equal(saved,1600);
        const sites=home.locator('.site');
        const index=await sites.evaluateAll(items=>items.findIndex(item=>{
            const box=item.getBoundingClientRect();
            return box.top>=innerHeight/2&&box.bottom<=innerHeight;
        }));
        assert.ok(index>=0);
        const reading=sites.nth(index);
        const offset=(await reading.boundingBox()).y;
        for(const keyboard of [false,true]){
            if(keyboard)await a.press('ArrowRight');
            else await b.click();
            const clipped=await settle(page);
            assert.ok(clipped<1600);
            assert.deepEqual(await bounds(),full);
            const bar=await rail.boundingBox(),item=await home.locator('.site').first().boundingBox();
            assert.ok(Math.abs(bar.y)<=1&&item.y>=bar.y+bar.height-1&&item.y<700);
            if(keyboard){
                assert.ok(await focused(b));
                await page.keyboard.press('ArrowLeft');
                assert.ok(await focused(a));
            }else await a.click();
            assert.equal(await settle(page),saved);
            assert.equal((await reading.boundingBox()).y,offset);
        }
        const switches=await rail.evaluate(el=>{
            const tabs=el.querySelectorAll('[role=radio]');
            const screen=el.closest('.screen');
            return [2,1,2,1].map(i=>{
                tabs[i].click();
                const selected=el.querySelectorAll('[role=radio][aria-checked=true]');
                return [Array.from(selected,tab=>tab.textContent.trim()),screen.querySelectorAll('.site').length];
            });
        });
        const short=[['分类1'],1],long=[['分类0'],180];
        assert.deepEqual(switches,[short,long,short,long]);
        assert.equal(await settle(page),saved);
        assert.equal((await reading.boundingBox()).y,offset);
        assert.equal(await a.getAttribute('aria-checked'),'true');
        assert.equal(await home.locator('.site').count(),180);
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
    await home.locator('.editActions').getByText('取消').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
});

test('引擎取消删除还原按钮，确认后编辑下一项从首字段开始',async t=>{
    const page=await open(t,390,'/');
    const home=page.locator('#v3Home'),dialog=home.locator('dialog');
    await home.locator('[aria-label="偏好设置"]').click();
    await dialog.getByText('搜索引擎',{exact:true}).click();
    assert.equal(await home.locator('.editActions').count(),0);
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
    await dialog.getByText('取消',{exact:true}).click();
    await dialog.getByText('放弃修改').click();
    await dialog.getByText('搜索引擎',{exact:true}).click();
    await dialog.locator('[data-return-key="engine:testA"]').waitFor();
    assert.equal(await home.locator('.editActions').count(),0);
    await page.keyboard.press('Escape');
    await home.locator('[aria-label="编辑导航"]').waitFor();
});

test('首次保存成功隐藏同步恢复区前交还焦点',async t=>{
    const page=await open(t,390,'/classic/');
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

async function checkNarrowLayout(main,atBottom=false){
    const issues=await main.evaluate((el,atBottom)=>{
        const problems=[];
        const outer=el.closest('.modal-content'),rail=outer.querySelector('.pa-rail');
        const box=el.getBoundingClientRect();
        if(scrollX||scrollY||outer.scrollLeft||outer.scrollTop)problems.push('外层发生滚动');
        for(const node of [document.documentElement,outer,rail,rail.querySelector('.pa-nav'),el]){
            if(node.scrollWidth>node.clientWidth)problems.push((node.className||node.tagName)+' 横向溢出');
        }
        const header=outer.querySelector('.modal-header').getBoundingClientRect();
        if(box.top<Math.max(header.bottom,rail.getBoundingClientRect().bottom)-1||
            box.bottom>innerHeight+1||box.left<0||box.right>innerWidth+1)problems.push('内容区超出可用范围');
        const buttons=[el.querySelector('#saveBehavior'),el.querySelector('#discardBehavior')];
        const actions=buttons.map(button=>button.getBoundingClientRect());
        const span=Math.max(...actions.map(r=>r.bottom))-Math.min(...actions.map(r=>r.top));
        if(el.clientHeight<span)problems.push('内容区无法容纳完整操作区');
        if(atBottom){
            if(Math.abs(el.scrollHeight-el.clientHeight-el.scrollTop)>1)problems.push('未滚到底部');
            for(const button of buttons){
                const r=button.getBoundingClientRect();
                if(!r.width||!r.height||r.top<box.top||r.bottom>box.bottom||
                    r.left<box.left||r.right>box.right)problems.push(button.id+' 未完整显示');
                for(const y of [r.top+1,r.top+r.height/2,r.bottom-1]){
                    if(!button.contains(document.elementFromPoint(r.left+r.width/2,y)))problems.push(button.id+' 被遮挡');
                }
            }
        }
        return problems;
    },atBottom);
    assert.deepEqual(issues,[]);
}

for(const width of [320,390,1440])test('后台快捷入口和方向键恢复深滚内容 '+width,async t=>{
    const page=await open(t,width,'/admin/');
    const main=page.locator('.pa-main'),settings=page.locator('#adminTabSettings'),invites=page.locator('#adminTabInvites');
    const scroll=()=>main.evaluate(el=>el.scrollTop);
    const checkPanel=async (active,inactive)=>{
        await page.locator('#adminPanel'+active).waitFor({state:'visible'});
        await page.locator('#adminPanel'+inactive).waitFor({state:'hidden'});
        const tab=page.locator('#adminTab'+active);
        assert.ok(await focused(tab));
        assert.equal(await tab.getAttribute('aria-selected'),'true');
        const rect=await tab.boundingBox();
        assert.ok(rect.y>=0&&rect.y+rect.height<=700&&rect.x>=0&&rect.x+rect.width<=width+1);
    };
    await invites.click();
    await main.evaluate(el=>{el.scrollTop=120;});
    const saved=await scroll();
    if(width<900)assert.ok(saved>0);
    await page.locator('#adminTabSync').click();
    await main.getByText('管理邀请码',{exact:true}).click();
    await checkPanel('Invites','Settings');
    assert.equal(await scroll(),saved);
    await settings.click();
    await main.locator('#saveBehavior').waitFor();
    await page.locator('#enginesSection').waitFor();
    const target=page.locator('#enginesSection .devrow').last();
    await target.waitFor();
    await target.evaluate(el=>el.scrollIntoView({block:innerWidth<900?'start':'center'}));
    await settle(page);
    const deep=await scroll(),before=await target.boundingBox();
    assert.ok(deep>before.height);
    if(width<900)await checkNarrowLayout(main);
    await settings.evaluate(el=>el.focus({preventScroll:true}));
    await page.keyboard.press('ArrowRight');
    await checkPanel('Invites','Settings');
    assert.equal(await scroll(),saved);
    if(width<900)assert.deepEqual(await page.locator('#modal .modal-content').evaluate(el=>
        [scrollX,scrollY,el.scrollLeft,el.scrollTop]),[0,0,0,0]);
    await page.keyboard.press('ArrowLeft');
    await settle(page);
    await checkPanel('Settings','Invites');
    assert.equal(await scroll(),deep);
    const box=await main.boundingBox(),row=await target.boundingBox();
    assert.ok(row.y>=box.y-1&&row.y+row.height<=box.y+box.height+1);
    if(width<900)await checkNarrowLayout(main);
    assert.ok(await target.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+2));
    }));
    assert.ok(Math.abs(row.y-before.y)<=1);
    await settings.blur();
    await settle(page);
    assert.equal(await scroll(),deep);
    assert.ok(Math.abs((await target.boundingBox()).y-row.y)<=1);
    if(width<900){
        // 仅缩短布局视口，不模拟真实软键盘。
        for(const height of [700,390]){
            await page.setViewportSize({width,height});
            await settle(page);
            await main.evaluate(el=>{el.scrollTop=el.scrollHeight;});
            await settle(page);
            await checkNarrowLayout(main,true);
        }
    }
});

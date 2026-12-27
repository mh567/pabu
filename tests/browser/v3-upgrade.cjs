'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {installation}=require('../helpers/installation');
const {chromium}=require('../helpers/browser-host.cjs');

const baseline='17fc1fac7faeab681c2221edcf13df62849fb860';
const hash=b=>createHash('sha256').update(b).digest('hex');
const settle=page=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
function asset(old,name){
    return old?execFileSync('git',['show',baseline+':public/'+name],{cwd:process.env.PABU_GIT_ROOT||process.cwd()}):
        fs.readFileSync('public/'+name);
}
async function open(t,oldCore,oldHome,mode,wall){
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const site=await installation(t);
    await site.start();
    const config=await (await site.request('/api/config')).json();
    config.showBookmarkIcons=false;
    config.categories=[{id:'test',name:'本地分类',bookmarks:Array.from({length:wall&&mode!=='short'?180:2},(_,i)=>({
        id:'s'+i,title:'书签'+i,url:site.base+'/site/'+i
    }))}];
    const html=asset(oldCore,'index.html'),bundle=asset(oldHome,'v3/home.js');
    const entry=oldCore?'/v3/':'/';
    const version=html.toString().match(/const coreVersion = '(\d+)'/)[1];
    if(oldCore)assert.equal(version,'218');
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const ctx=await browser.newContext({viewport:{width:390,height:740},serviceWorkers:'block'});
    await ctx.route('**/*',route=>{
        const url=new URL(route.request().url());
        if(url.origin!==site.base)return route.abort();
        if(url.pathname==='/api/config')return route.fulfill({json:config});
        if(url.pathname===entry)return route.fulfill({body:html,contentType:'text/html; charset=utf-8'});
        if(url.pathname==='/v3/home.js')return route.fulfill({body:bundle,contentType:'text/javascript; charset=utf-8'});
        if(oldCore&&/^\/core\/(navigation-schema|share-code|local-navigation|app)\.js$/.test(url.pathname))return route.fulfill({body:asset(true,url.pathname.slice(1)),contentType:'text/javascript'});
        return route.continue();
    });
    const page=await ctx.newPage();
    page.setDefaultTimeout(8000);
    const loaded=[];
    page.on('response',r=>{
        const name=new URL(r.url()).pathname;
        if([entry,'/v3/home.js'].includes(name))loaded.push(r.body().then(hash));
    });
    await page.addInitScript(({mode})=>{
        if(mode==='short')localStorage.setItem('pabu.v3.dir','true');
        const controllers=new WeakMap();
        if(mode==='abort'){
            const Native=window.AbortController;
            window.AbortController=class extends Native{
                constructor(){super();controllers.set(this.signal,this);}
            };
        }
        window.gridWrites=0;
        const replace=Element.prototype.replaceChildren;
        Element.prototype.replaceChildren=function(...args){
            if(this.id==='grid')window.gridWrites++;
            return replace.apply(this,args);
        };
        const load=window.fetch;
        window.injected=0;
        window.failFrame=mode==='error'||mode==='changed-error';
        window.waiting=false;
        window.delivered=false;
        window.fetch=async function(...args){
            const result=await load.apply(this,args);
            if(args[0]==='/v3/ui.css'){
                if(mode==='abort')window.homeController=controllers.get(args[1].signal);
                const select=app.selectedEngine;
                app.selectedEngine=function(...params){
                    if(window.failFrame&&document.getElementById('v3Home')){
                        window.injected++;
                        throw Error('synthetic first render');
                    }
                    return select.apply(this,params);
                };
                if(mode.startsWith('changed')||mode==='timeout'){
                    // 先取到完整回环响应，再延迟交给组件。超时后仍交付，核对迟到保护。
                    const copy=new Response(await result.arrayBuffer());
                    await new Promise(resolve=>{window.resumeStyle=resolve;window.waiting=true;});
                    window.delivered=true;
                    return copy;
                }
            }
            return result;
        };
    },{mode});
    await page.goto(site.base+entry,{waitUntil:'domcontentloaded'});
    if(mode.startsWith('changed')||mode==='timeout'){
        await page.waitForFunction(()=>window.waiting);
        await page.evaluate(()=>{
            const next=structuredClone(app.config);
            next.categories[0].bookmarks[0].title='等待期间更新';
            app.config=next;
            app.render();
            if(!app.deferHomeGrid)throw Error('等待期间提前结束');
        });
        if(mode==='timeout')await page.waitForFunction(()=>!document.getElementById('app').hidden,undefined,{timeout:16000});
        await page.evaluate(()=>window.resumeStyle());
        await page.waitForFunction(()=>window.delivered);
    }
    await page.waitForFunction(()=>!document.getElementById('app').hidden);
    await settle(page);
    assert.deepEqual((await Promise.all(loaded)).sort(),[hash(html),hash(bundle)].sort());
    const executed=await page.locator('script[data-source="core/app.js?v='+version+'"]').textContent();
    assert.equal(hash(executed),hash(asset(oldCore,'core/app.js')));
    console.log('入口、执行核心及组件',version,hash(html),hash(executed),hash(bundle));
    if(wall){
        const data=await page.evaluate(color=>{
            const canvas=document.createElement('canvas');
            canvas.width=canvas.height=640;
            const ctx=canvas.getContext('2d');
            ctx.fillStyle=color;
            ctx.fillRect(0,0,640,640);
            return canvas.toDataURL().split(',')[1];
        },wall);
        const home=page.locator('#v3Home');
        await home.locator('[aria-label="偏好设置"]').click();
        await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
        await home.locator('dialog input[type=file]').setInputFiles({
            name:wall+'.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')
        });
        await home.locator('[data-wall=custom][data-bright-top][data-bright-bottom]').waitFor();
        await page.keyboard.press('Escape');
        await home.locator('dialog').waitFor({state:'hidden'});
        await settle(page);
    }
    return page;
}

for(const [oldCore,oldHome,mode] of [
    [true,false,'ok'],[true,false,'error'],[false,true,'ok'],[false,true,'error'],
    [false,true,'changed-error'],[false,false,'ok'],[false,false,'error'],
    [false,true,'mounted-error'],[false,true,'updated-mounted-error'],[false,false,'mounted-error'],
    [false,false,'changed-ok'],[false,false,'changed-error'],[false,false,'timeout']
])test('V3 核心 '+(oldCore?'218':'当前')+' 组件 '+(oldHome?'218':'当前')+' '+mode,async t=>{
    const page=await open(t,oldCore,oldHome,mode);
    if(mode.endsWith('mounted-error')){
        await page.evaluate(updated=>{
            if(!document.querySelector('#v3Home').shadowRoot.querySelector('.screen'))throw Error('缺少已挂载首页');
            if(updated){
                const next=structuredClone(app.config);
                next.categories[0].bookmarks[0].title='挂载后更新';
                app.config=next;
            }
            window.failFrame=true;
            document.querySelector('#grid').classList.add('refresh-test');
        },mode==='updated-mounted-error');
        await page.waitForFunction(()=>!document.getElementById('v3Home'));
        await settle(page);
    }
    const success=mode.endsWith('ok');
    const observed=await page.evaluate(()=>{
        const host=document.getElementById('v3Home'),grid=document.getElementById('grid');
        const titles=links=>[...links].filter(a=>a.getClientRects().length).map(a=>a.textContent.trim());
        return {host:!!host,links:titles(host?host.shadowRoot.querySelectorAll('a.site'):grid.querySelectorAll('a.bookmark')),
            grid:grid.querySelectorAll('a.bookmark').length,writes:gridWrites,injected,waiting:!!app.deferHomeGrid};
    });
    console.log('实际首页',observed);
    assert.equal(observed.injected>0,mode.endsWith('error'));
    assert.equal(observed.host,success);
    assert.equal(observed.waiting,false);
    const first=mode==='updated-mounted-error'?'挂载后更新':
        mode.startsWith('changed')||mode==='timeout'?'等待期间更新':'书签0';
    assert.deepEqual(observed.links,[first,'书签1']);
    assert.equal(observed.grid,success&&!oldCore?0:2);
    assert.equal(observed.writes,success&&!oldCore?0:1);
});

for(const action of ['replace','remove','abort','edit'])test('218 已挂载首页正常切换及清理 '+action,async t=>{
    const page=await open(t,false,true,action);
    const home=page.locator('#v3Home');
    assert.equal(await page.evaluate(()=>gridWrites),0);
    if(action==='edit'){
        await home.locator('[aria-label="编辑导航"]').click();
        await home.locator('.editActions').getByText('取消').click();
        await home.locator('[aria-label="编辑导航"]').waitFor();
        await settle(page);
        // 进入与取消编辑各渲染一次，不能触发额外恢复。
        assert.deepEqual(await page.evaluate(()=>[gridWrites,app.homeGridRestored]),[2,false]);
        assert.equal(await home.locator('.site').count(),2);
        return;
    }
    await page.evaluate(()=>{document.getElementById('v3Home').hidden=true;});
    await settle(page);
    assert.equal(await page.evaluate(()=>gridWrites),0);
    await page.evaluate(()=>{
        const host=document.getElementById('v3Home');
        host.hidden=false;
        host.parentNode.prepend(host);
    });
    await settle(page);
    assert.equal(await home.locator('.site').count(),2);
    const before=await page.evaluate(()=>gridWrites);
    await page.evaluate(action=>{
        const host=document.getElementById('v3Home');
        if(action==='abort')window.homeController.abort();
        else if(action==='replace'){
            const next=document.createElement('div');
            next.id='v3Home';
            host.replaceWith(next);
            host.shadowRoot.replaceChildren();
        }else host.remove();
    },action);
    await settle(page);
    assert.equal(before,0);
    assert.equal(await page.evaluate(()=>gridWrites),0);
    assert.equal(await home.count(),action==='replace'?1:0);
});

// 读取按钮上沿内侧的实际合成像素，包含半透明背景、壁纸和吸顶栏。
async function contrast(page,button,name){
    await settle(page);
    const png=await page.screenshot();
    const sample=await button.evaluate(async(el,data)=>{
        const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
        const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
        const g=document.createElement('canvas').getContext('2d');
        const r=el.getBoundingClientRect();
        const x=Math.floor(r.x+r.width/2),y=Math.floor(r.y+6);
        if(x<0||x>=innerWidth||y<0||y>=innerHeight)throw Error('采样点不可见');
        g.drawImage(bitmap,x,y,1,1,0,0,1,1);
        bitmap.close();
        const bg=[...g.getImageData(0,0,1,1).data].slice(0,3);
        const fg=getComputedStyle(el).color.match(/[\d.]+/g).map(Number);
        const lum=rgb=>rgb.reduce((sum,n,i)=>{
            const c=n/255;
            return sum+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
        },0);
        const a=lum(fg.slice(0,3)),b=lum(bg);
        return {bg,fg,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
    },png.toString('base64'));
    console.log('对比',name,JSON.stringify(sample));
    if(process.env.PABU_EVIDENCE)fs.writeFileSync(path.join(process.env.PABU_EVIDENCE,name+'.png'),png);
    return sample.ratio;
}

for(const wall of ['white','ivory'])test('浅色按钮 '+wall,async t=>{
    const page=await open(t,false,false,'ok',wall);
    const home=page.locator('#v3Home'),add=home.locator('.allCats'),footer=home.locator('footer button');
    const ratios=[];
    const check=async(button,name)=>ratios.push(await contrast(page,button,wall+'-'+name));
    await footer.first().hover();
    assert.ok(await footer.first().evaluate(b=>b.matches(':hover')));
    await check(footer.first(),'hover');
    await page.mouse.move(2,2);
    assert.deepEqual(await footer.allTextContents(),['使用说明']);
    await footer.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    assert.ok(await footer.first().evaluate(b=>b.matches(':focus-visible')));
    await check(footer.first(),'focus');
    await page.evaluate(()=>scrollTo(0,0));
    await home.locator('[aria-label="编辑导航"]').click();
    await add.waitFor();
    await home.locator('.rail').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    assert.equal(await home.locator('.rail.pinned').count(),0);
    await check(add,'grid');
    await page.evaluate(()=>scrollTo(0,900));
    await home.locator('.rail.pinned').waitFor();
    await check(add,'pinned');
    await home.getByText('切换目录',{exact:true}).click();
    await home.locator('.directory .allCats').waitFor();
    assert.equal(await home.locator('.rail').count(),0);
    await add.scrollIntoViewIfNeeded();
    await check(add,'directory');
    await home.locator('.editActions').getByText('取消').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
    assert.ok(ratios.every(ratio=>ratio>=4.5),JSON.stringify(ratios));
});

for(const wall of ['white','ivory'])test('浅色短目录 '+wall,async t=>{
    const page=await open(t,false,false,'short',wall);
    const home=page.locator('#v3Home');
    await home.locator('[aria-label="编辑导航"]').click();
    const add=home.locator('.directory .allCats');
    await add.waitFor();
    assert.equal(await home.locator('.rail').count(),0);
    await page.evaluate(()=>scrollTo(0,0));
    const ratio=await contrast(page,add,wall+'-directory-top');
    await home.locator('.editActions').getByText('取消').click();
    await home.locator('[aria-label="编辑导航"]').waitFor();
    assert.ok(ratio>=4.5);
});

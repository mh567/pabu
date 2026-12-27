'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {installation}=require('../helpers/installation');
const {chromium}=require('../helpers/browser-host.cjs');

// Compare rendered glyphs to the same pixels with glyph fill suppressed.
// Keep the shadows, gradients, glass and geometry intact.
async function pixels(page,locator,name){
    await locator.waitFor();
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(220);
    const box=await locator.boundingBox();
    assert.ok(box && box.y>=0 && box.y+box.height<=page.viewportSize().height+1,name);
    const shot=await page.screenshot();
    if(process.env.PABU_EVIDENCE)fs.writeFileSync(path.join(process.env.PABU_EVIDENCE,name+'.png'),shot);
    const original=await locator.evaluate(el=>{
        const style=el.getAttribute('style');
        if(el.matches('.catHead span:has(svg)'))el.style.opacity='0';
        else el.style.setProperty('-webkit-text-fill-color','transparent','important');
        return style;
    });
    let background;
    try{
        await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
        background=await page.screenshot();
        if(process.env.PABU_EVIDENCE)fs.writeFileSync(path.join(process.env.PABU_EVIDENCE,name+'-bg.png'),background);
    }
    finally{await locator.evaluate((el,style)=>style===null?el.removeAttribute('style'):el.setAttribute('style',style),original);}
    const ink=await locator.evaluate(el=>getComputedStyle(el).color.match(/[\d.]+/g).map(Number));
    const ratio=await page.evaluate(async({images,box,ink})=>{
        const [fg,bg]=await Promise.all(images.map(async image=>{
            const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(image),c=>c.charCodeAt(0))]));
            const canvas=document.createElement('canvas');
            canvas.width=Math.ceil(box.width);canvas.height=Math.ceil(box.height);
            const ctx=canvas.getContext('2d');
            ctx.drawImage(bitmap,-Math.floor(box.x),-Math.floor(box.y));
            bitmap.close();
            return ctx.getImageData(0,0,canvas.width,canvas.height).data;
        }));
        const linear=x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4;
        const Y=(a,i)=>.2126*linear(a[i]/255)+.7152*linear(a[i+1]/255)+.0722*linear(a[i+2]/255);
        const ratios=[];
        // Check the declared ink against every background pixel under the glyphs.
        // Keep the original rendered core check to catch opacity and blending.
        const solid=Y(ink,0);
        let minimum=Infinity;
        for(let i=0;i<fg.length;i+=4){
            const a=Y(fg,i),b=Y(bg,i);
            if(a!==b)minimum=Math.min(minimum,(Math.max(solid,b)+.05)/(Math.min(solid,b)+.05));
            if(a!==b)ratios.push((Math.max(a,b)+.05)/(Math.min(a,b)+.05));
        }
        // Exclude antialiased fringes and isolated outliers.
        ratios.sort((a,b)=>b-a);
        return Math.min(minimum,ratios[Math.floor(ratios.length*.01)]||1);
    },{images:[shot,background].map(b=>b.toString('base64')),box,ink});
    console.log(name,ratio);
    return ratio;
}

async function setup(t,width,height){
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    const password=require('node:crypto').randomUUID()+'Ap0!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await site.start();
    const ctx=await browser.newContext({viewport:{width,height},deviceScaleFactor:1,hasTouch:width<600,
        isMobile:width<600,reducedMotion:'reduce',serviceWorkers:'block'});
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===site.base?r.continue():r.abort());
    const page=await ctx.newPage();
    page.setDefaultTimeout(7000);
    const home=page.locator('#v3Home');
    async function upload(upper,lower=upper){
        const data=await page.evaluate(([upper,lower])=>{
            const c=document.createElement('canvas');c.width=c.height=640;
            const g=c.getContext('2d');
            g.fillStyle=upper;g.fillRect(0,0,640,320);
            g.fillStyle=lower;g.fillRect(0,320,640,320);
            if(upper==='silver'){
                // Same flat pixels across the middle, different extrema away from it.
                g.fillStyle='black';g.fillRect(0,400,640,48);
            }
            return c.toDataURL().split(',')[1];
        },[upper,lower]);
        await home.locator('[aria-label="偏好设置"]').click();
        const dialog=home.locator('dialog');
        await dialog.getByText('外观与布局',{exact:true}).click();
        await dialog.locator('input[type=file]').setInputFiles({name:'test.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')});
        await dialog.locator('.wallSetting[aria-busy=false]').waitFor();
        assert.equal(await dialog.locator('[role=alert]').count(),0);
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
        await home.locator('[data-wall=custom]').waitFor();
        await page.waitForTimeout(250);
    }
    return {site,ctx,page,home,password,upload};
}

for(const [width,height] of [[390,844],[1440,900]])test('固定壁纸跨分区与饱和色 '+width,async t=>{
    const {site,ctx,page,home,upload}=await setup(t,width,height);
    const config=await (await site.request('/api/config')).json();
    config.showBookmarkIcons=true;
    config.categories=[{id:'sample',name:'示例',bookmarks:Array.from({length:120},(_,i)=>({
        id:'site'+i,title:'网页'+i,url:site.base+'/test/'+i,iconUrl:site.base+'/icon.svg'
    }))}];
    await ctx.route(site.base+'/api/config*',r=>r.fulfill({json:config}));
    await page.goto(site.base+'/');
    await home.locator('.site .logo').first().waitFor();
    const results=[];
    for(const color of ['ff00ff','ff0000','0000ff','00ff00']){
        await upload('#'+color);
        results.push(await pixels(page,home.locator('.clock p'),width+'-date-'+color));
    }
    await upload('silver');
    const seam=await page.screenshot();
    if(process.env.PABU_EVIDENCE)fs.writeFileSync(path.join(process.env.PABU_EVIDENCE,width+'-scrim.png'),seam);
    const jump=await page.evaluate(async data=>{
        const image=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));
        const ctx=document.createElement('canvas').getContext('2d');
        ctx.drawImage(image,3,image.height/2-16,1,32,0,0,1,32);
        image.close();
        const strip=ctx.getImageData(0,0,1,32).data;
        let max=0;
        for(let i=4;i<strip.length;i+=4)max=Math.max(max,Math.abs(strip[i]-strip[i-4]));
        return max;
    },seam.toString('base64'));
    console.log(width,'scrim jump',jump);
    assert.ok(jump<=2);
    for(const [top,bottom] of [['black','white'],['white','black']]){
        await page.evaluate(()=>scrollTo(0,0));
        await upload(top,bottom);
        for(const [mode,h] of [['grid',height],['short',420],['directory',height]]){
            await page.setViewportSize({width,height:h});
            await page.evaluate(mode=>{
                localStorage.setItem('pabu.v3.dir',String(mode==='directory'));
                localStorage.setItem('pabu.v3.clock',String(mode==='grid'));
            },mode);
            await page.reload();
            await home.locator('[data-wall=custom]').waitFor();
            const target=home.locator('a.site .label').nth(48);
            await target.waitFor({state:'attached'});
            for(const fraction of [.73,.27,.5,.73]){
                await target.evaluate((el,f)=>scrollBy(0,el.getBoundingClientRect().top+(f===.5?el.offsetHeight/2:0)-innerHeight*f),fraction);
                await page.waitForTimeout(300);
                results.push(await pixels(page,target,[width,top,mode,fraction].join('-')));
            }
            if(mode==='grid')assert.equal(await home.locator('a.site .logo').first().evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
        }
    }
    assert.ok(results.every(x=>x>=4.5),JSON.stringify(results));
});

for(const fallback of [false,true])test('白色壁纸真实 PIN 取件和已连接设备'+(fallback?'，主题样式缺失':''),async t=>{
    const {page,site,password,upload}=await setup(t,390,844);
    await page.goto(site.base+'/');
    await upload('white');
    const ratios=[];
    const login=await site.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const invite=(await (await site.request('/api/admin/sync-invites',{cookie,body:{}})).json()).invite.code;
    const phrase=require('node:crypto').randomUUID()+'Ap0!';
    await page.goto(site.base+'/classic/');
    await page.waitForFunction(()=>window.app&&!app.syncRestoring&&!app.syncBusy);
    await page.locator('#syncBtn').click();
    try{
        await page.locator('#syncPassphrase').fill(phrase);
        await page.locator('#syncPassphraseConfirm').fill(phrase);
        await page.locator('#syncCheck').click();
        await page.locator('#syncInvite').fill(invite);
        await page.locator('#syncCreate').click();
        await page.locator('#syncNow').waitFor();
    }finally{
        await page.waitForFunction(()=>!app.syncBusy);
        await page.locator('#syncClose').click();
        await page.locator('#syncDialog').waitFor({state:'detached'});
    }
    await page.goto(site.base+'/');
    await page.waitForFunction(()=>window.app?.syncConnection && !app.syncBusy);
    await page.locator('#v3Home [aria-label^="多端同步"]').click();
    try{
        await page.locator('.sync-devices summary').click();
        await page.waitForFunction(()=>!app.syncBusy);
        await page.locator('.sync-devices .sync-danger-zone').evaluate(el=>{
            const note=document.createElement('span');
            note.append(el.lastChild);
            el.append(note);
        });
        for(const [name,selector] of [['warning','.sync-danger-zone span'],['device','.sync-devices .sync-note:not(.sync-danger-zone)'],['revoke','#syncResetDevices'],['current','#syncRevokeCurrent']]){
            const target=page.locator(selector);
            await target.scrollIntoViewIfNeeded();
            ratios.push(await pixels(page,target,name));
        }
    }finally{
        await page.locator('#syncClose').click();
        await page.locator('#syncDialog').waitFor({state:'detached'});
    }
    // A higher-specificity rule in themes.css can hide broken receipt defaults.
    if(fallback)await page.route(site.base+'/themes.css',r=>r.abort());
    const prefix=fallback?'fallback-':'';
    const text='回环领取验证样本';
    const url=await page.evaluate(async text=>{
        let link;
        const result=app.showPasteResult;
        app.showPasteResult=(_code,_pin,_expiry,meta)=>{link=meta.link;};
        try{await app.createPaste(text,'4631');}finally{app.showPasteResult=result;}
        return link;
    },text);
    assert.equal(new URL(url).origin,site.base);
    await page.evaluate(href=>{
        sessionStorage.setItem('pabu-appearance',JSON.stringify({style:'liquid',mode:'light'}));
        return app.openShareWorkspace('receive',{kind:'link',href,id:new URL(href).pathname.split('/').pop()});
    },url);
    const frame=page.frameLocator('iframe[data-receipt]');
    const prompt=frame.locator('html[data-wall-light][data-theme-style=liquid] .container .title');
    await prompt.scrollIntoViewIfNeeded();
    ratios.push(await pixels(page,prompt,prefix+'embedded-pin'));
    await page.locator('.share-shell [data-close]').click();
    await page.locator('iframe[data-receipt]').waitFor({state:'detached'});
    await page.goto(url);
    await page.locator('html[data-wall-light][data-theme-style=liquid] #pinInput').waitFor();
    ratios.push(await pixels(page,page.locator('.container .title'),prefix+'pin'));
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
    await page.fill('#pinInput','4631');
    await page.locator('#pinForm button').click();
    try{
        await page.locator('#completion').waitFor();
        assert.equal(await page.locator('#content').innerText(),text);
        for(const [name,selector] of [['title','.container .title'],['content','#content'],['notice','#leaveNotice'],['complete','#completion']]){
            ratios.push(await pixels(page,page.locator(selector),prefix+name));
        }
    }finally{
        await page.locator('#copyBtn').click();
        await page.waitForFunction(text=>window.copied===text,text);
    }
    assert.ok(ratios.every(x=>x>=4.5),JSON.stringify(ratios));
});

test('白色壁纸下引擎选项与目录标题',async t=>{
    const {site,page,home,upload}=await setup(t,1440,900);
    await page.goto(site.base+'/');
    await upload('white');
    await home.locator('[data-bright-bottom]').waitFor();
    const ratios=[];
    const check=async(locator,name)=>ratios.push(await pixels(page,locator,name));
    await home.locator('.screen .engine').click();
    const selected=home.locator('.engineList button[aria-pressed=true]');
    const other=home.locator('.engineList button[aria-pressed=false]').first();
    await check(selected,'selected');
    assert.equal(await selected.locator('svg').count(),1);
    await check(other,'unselected');
    await other.hover();
    assert.ok(await other.evaluate(b=>b.matches(':hover')));
    await check(other,'hover');
    await page.mouse.move(0,0);
    await selected.focus();
    await page.keyboard.press('ArrowDown');
    await check(home.locator('.engineList button:focus-visible'),'focused');
    await page.keyboard.press('Escape');
    await home.locator('[aria-label="偏好设置"]').click();
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    await home.getByRole('button',{name:'目录视图',exact:true}).click();
    await page.keyboard.press('Escape');
    const title=home.locator('.catHead').first();
    await title.scrollIntoViewIfNeeded();
    await check(title,'heading');
    await check(title.locator('small'),'count');
    await check(title.locator('span'),'collapse');
    await title.click();
    await check(title.locator('span'),'expand');
    assert.ok(ratios.every(r=>r>=4.5),JSON.stringify(ratios));
});

test('缺少 randomUUID 的 HTTP 页面新增引擎后重载',async t=>{
    const {site,page,home}=await setup(t,390,844);
    await page.addInitScript(()=>{
        Object.defineProperty(crypto,'randomUUID',{value:undefined});
        Object.defineProperty(crypto,'subtle',{value:undefined});
    });
    await page.goto(site.base+'/');
    const dialog=home.locator('dialog');
    const click=name=>dialog.getByRole('button',{name}).click();
    await home.locator('[aria-label="偏好设置"]').click();
    await click(/^搜索引擎/);
    assert.equal(await home.locator('.editActions').count(),0);
    await click('添加引擎');
    await dialog.locator('[name=name]').fill('局域搜索');
    await dialog.locator('[name=url]').fill(site.base+'/search?q={q}');
    await click('应用到草稿');
    await dialog.getByText('局域搜索',{exact:true}).waitFor();
    await dialog.locator('.actions .primary').click();
    await dialog.getByText('偏好设置',{exact:true}).waitFor();
    await home.locator('[aria-label="编辑导航"]').waitFor();
    await page.reload();
    await home.locator('.screen .engine').click();
    await home.locator('.engineList').getByText('局域搜索',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
});

test('Shadow DOM 引擎菜单跟随真实壁纸并保持文字可读',async t=>{
    const {site,page,home,upload}=await setup(t,1440,900);
    await page.goto(site.base+'/');
    const trigger=home.locator('.query .engine');
    const picker=home.locator('dialog.picker');
    for(const [name,top,bottom] of [['sky'],['dark','black'],['light','white'],['mixed','white','black']]){
        if(top)await upload(top,bottom);
        await trigger.click();
        await picker.waitFor();
        const state=await picker.evaluate(d=>{
            const selected=d.querySelector('[aria-pressed=true]');
            const list=d.querySelector('.engineList');
            return [d.closest('.screen').dataset.wall,d.offsetWidth,getComputedStyle(d).borderRadius,
                getComputedStyle(list).backgroundColor,d.getRootNode().activeElement===selected,
                getComputedStyle(selected).color];
        });
        assert.deepEqual(state.slice(0,5),[top?'custom':'sky',196,'22px','rgba(0, 0, 0, 0)',true]);
        if(!bottom)assert.equal(state[5],top==='black'?'rgb(255, 255, 255)':'rgb(25, 25, 28)');
        for(const [i,target] of ['.engineList button:first-child span','.engineList button:nth-child(2) span','.engineOptions button'].entries()){
            assert.ok(await pixels(page,picker.locator(target),'picker-'+name+'-'+i)>=4.5);
        }
        await page.keyboard.press('Tab');
        const toggle=picker.getByRole('switch');
        assert.ok(await toggle.evaluate(el=>el.getRootNode().activeElement===el));
        const remembered=await toggle.getAttribute('aria-checked');
        await page.keyboard.press('Space');
        await page.waitForFunction(old=>document.querySelector('#v3Home').shadowRoot.querySelector('.engineOptions button')?.getAttribute('aria-checked')!==old,remembered);
        await page.keyboard.press('Space');
        await page.keyboard.press('Escape');
        await picker.waitFor({state:'hidden'});
        assert.ok(await trigger.evaluate(el=>el.getRootNode().activeElement===el));
    }
});

'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {PNG}=require(path.join(path.dirname(require.resolve('playwright-core/package.json')),'lib/utilsBundle.js'));
const {withSite,ownedFill,clearReceipt}=require('../helpers/transfer-host.cjs');
const out=process.env.OUT;
const settle=p=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));

// Measure the actual background under the rendered glyphs, including gradients.
async function contrast(p,el,name,pseudo=null){
    await el.scrollIntoViewIfNeeded();
    await p.waitForTimeout(240);
    const box=await el.boundingBox();
    const ink=await el.evaluate((e,pseudo)=>getComputedStyle(e,pseudo).color.match(/[\d.]+/g).map(Number),pseudo);
    const before=PNG.sync.read(await p.screenshot());
    const old=await el.getAttribute('style');
    let bg;
    try{
        await el.evaluate(e=>{
            if (!matchMedia('(forced-colors: active)').matches)
                return e.style.setProperty('-webkit-text-fill-color','transparent','important');
            const mask=document.createElement('span');
            mask.dataset.measureInk='';
            mask.style.visibility='hidden';
            mask.append(...e.childNodes);
            e.append(mask);
        });
        await settle(p);
        bg=PNG.sync.read(await p.screenshot());
    }finally{
        await el.evaluate((e,old)=>{
            const mask=e.querySelector(':scope > [data-measure-ink]');
            if(mask)mask.replaceWith(...mask.childNodes);
            if(old===null)e.removeAttribute('style');
            else e.setAttribute('style',old);
        },old);
        await settle(p);
    }
    const y=a=>[.2126,.7152,.0722].reduce((s,w,i)=>{
        const c=a[i]/255;
        return s+w*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
    },0);
    let min=Infinity,count=0;
    for(let j=Math.max(0,Math.floor(box.y));j<Math.min(bg.height,box.y+box.height);j++)
        for(let x=Math.max(0,Math.floor(box.x));x<Math.min(bg.width,box.x+box.width);x++){
            const i=(j*bg.width+x)*4;
            if(before.data.subarray(i,i+3).equals(bg.data.subarray(i,i+3)))continue;
            const pixel=bg.data.subarray(i,i+3),alpha=ink[3]??1;
            const a=y(ink.map((v,k)=>v*alpha+pixel[k]*(1-alpha))),b=y(pixel);
            min=Math.min(min,(Math.max(a,b)+.05)/(Math.min(a,b)+.05));
            count++;
        }
    console.log(name,count,min);
    return count>5&&min>=4.5;
}
async function stableResult(p){
    await p.locator('.paste-result').evaluate(async card=>{
        const parents=[];
        for(let el=card;el;el=el.parentElement)parents.push(el);
        const finite=()=>parents.flatMap(el=>el.getAnimations())
            .filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime));
        await Promise.allSettled(finite().map(a=>a.finished));
        await document.fonts.ready;
        const qr=card.querySelector('.paste-qr img');
        if(qr?.src)await qr.decode();
        let previous;
        for(let i=0;i<120;i++){
            await new Promise(requestAnimationFrame);
            const layout=JSON.stringify([card,...card.children].map(el=>el.getBoundingClientRect()));
            if(layout===previous&&parents.every(el=>getComputedStyle(el).opacity==='1')&&
                finite().every(a=>a.playState==='finished'))return;
            previous=layout;
        }
        throw Error('分享结果动画或布局未稳定');
    });
}
async function shot(p,name){
    await p.screenshot({path:path.join(out,name+'.png'),mask:[p.locator('textarea,input,.paste-code,.paste-qr,.paste-url,.rtc-code,.rtc-verify,.rtc-status')]});
}
test('窄屏 PIN 结果、取件提示及经典入口',()=>withSite('resultFocus',async(site,launch)=>{
    const browser=await launch();
    const c=await browser.newContext({viewport:{width:320,height:568},hasTouch:true,isMobile:true});
    const p=await c.newPage();
    p.setDefaultTimeout(8000);
    await p.goto(site.base+'/share');
    await p.click('[data-tab=receive]');
    await ownedFill(p,'form input','abc');
    await p.press('form input','Enter');
    await p.click('[data-tab=text]');
    await p.waitForTimeout(200);
    const notice=await p.getByText('请输入有效取件码或完整本站链接').isVisible();
    await ownedFill(p,'textarea','本机窄屏测试');
    await p.check('[data-protect]');
    await ownedFill(p,'[data-pin]','4815');
    await p.click('[data-send]');
    await p.waitForSelector('.paste-code');
    await p.waitForFunction(()=>!app.pasteRequest);
    await p.waitForFunction(()=>!document.querySelector('.paste-qr img')||document.querySelector('.paste-qr img').naturalWidth>0);
    await stableResult(p);
    const state=await p.locator('.paste-code').evaluate(el=>[el===document.activeElement,el.getBoundingClientRect().top,el.getBoundingClientRect().bottom]);
    console.log('notice, code focus and bounds',notice,state);
    assert.equal(await p.locator('.paste-result').evaluate(el=>getComputedStyle(el).opacity),'1');
    await shot(p,'pin-result');
    const classic=await (await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true})).newPage();
    await classic.goto(site.base+'/classic/');
    const checks=[];
    for(const selector of ['.paste-pin-info','.paste-link','.paste-receive','.paste-secret-note']){
        checks.push(await contrast(p,p.locator(selector),selector));
    }
    for(const selector of ['#captionShareText','#captionShareFile','#captionPickup']){
        const el=classic.locator(selector);
        await el.waitFor({timeout:5000});
        checks.push(await contrast(classic,el,selector));
    }
    await classic.click('#captionPickup');
    checks.push(await contrast(classic,classic.locator('.share-desk form input'),'placeholder','::placeholder'));
    assert.ok(!notice&&state[0]&&state[1]>=0&&state[2]<=568&&checks.every(Boolean));
}));
for(const edition of ['classic','liquid'])test('文件中转及再次保存 '+edition,()=>withSite('receipt-'+edition,async(site,launch)=>{
    const b=await launch();
    const create=async route=>{
        const c=await b.newContext({viewport:{width:320,height:568},hasTouch:true,isMobile:true});
        const p=await c.newPage();
        p.setDefaultTimeout(10000);
        await p.goto(site.base+route);
        return p;
    };
    const s=await create('/share'),r=await create(edition==='classic'?'/classic/share':'/share');
    await r.evaluate(style=>sessionStorage.setItem('pabu-appearance',JSON.stringify({style,mode:'light'})),edition);
    const bytes=Buffer.from('local receipt');
    const checks=[];
    await s.click('[data-tab=file]');
    await s.setInputFiles('[data-panel=file] input',{name:'回环测试文件.txt',mimeType:'text/plain',buffer:bytes});
    await s.waitForSelector('.rtc-code');
    await shot(s,'waiting-'+edition);
    for(const sel of ['.rtc-file strong','.rtc-file span'])checks.push(await contrast(s,s.locator(sel),sel));
    await s.click('[data-action=fallback]');
    await s.waitForSelector('.ui-dialog input[name=opt_ttl]',{state:'attached'});
    await shot(s,'relay-'+edition);
    for(const el of await s.locator('.ui-dialog-hint,.ui-dialog-group-label,.ui-dialog-choice').all())checks.push(await contrast(s,el,'relay choice'));
    await s.click('.ui-dialog button[type=submit]');
    await s.waitForSelector('.paste-url',{timeout:35000});
    await r.click('[data-tab=receive]');
    await ownedFill(r,'form input',await s.innerText('.paste-url'));
    await r.press('form input','Enter');
    const f=await (await r.waitForSelector('iframe[data-receipt]')).contentFrame();
    const btn=f.locator('#downloadBtn');
    const [download]=await Promise.all([r.waitForEvent('download'),btn.tap()]);
    const same=fs.readFileSync(await download.path()).equals(bytes);
    await f.waitForSelector('#completion');
    try{
        assert.equal(await f.locator('html').getAttribute('data-theme-style'),edition);
        checks.push(await contrast(r,btn,edition+' touch'));
        await btn.hover();
        assert.ok(await btn.evaluate(e=>e.matches(':hover')));
        checks.push(await contrast(r,btn,edition+' hover'));
        await shot(r,'saved-'+edition);
    }finally{await clearReceipt(r,f);}
    assert.ok(same&&checks.every(Boolean));
}));

for (const width of [320, 390, 768, 1440]) test('失效取件对比度 ' + width, async t => {
    const {installation} = require('../helpers/installation');
    const {chromium} = require('../helpers/browser-host.cjs');
    const site = await installation(t);
    await site.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const checks = [];
    for (const mode of ['initial','light','dark','reduce','forced']) {
        const touch = width < 1440;
        const context = await browser.newContext({
            viewport:{width,height:({320:568,390:844,768:1024,1440:900})[width]},hasTouch:touch,isMobile:touch,serviceWorkers:'block',
            colorScheme:mode==='dark'?'dark':'light',forcedColors:mode==='forced'?'active':'none'
        });
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        if (mode==='reduce') {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
            assert.ok(await page.evaluate(()=>matchMedia('(prefers-reduced-transparency: reduce)').matches));
        }
        for (const kind of ['file','text']) {
            const route = kind==='file'?'/f/demo-000':'/p/'+'a'.repeat(26);
            await page.goto(site.base+route);
            const back = page.locator('[data-receipt-home]');
            await back.waitFor();
            if (mode==='dark'||mode==='light') {
                await page.evaluate(light=>{
                    document.documentElement.toggleAttribute('data-tinted',true);
                    document.documentElement.toggleAttribute('data-wall-light',light);
                },mode==='light');
            }
            await page.evaluate(async()=>{
                await document.fonts.ready;
                await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished));
            });
            assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            await settle(page);
            console.log('entry focus',kind,await page.evaluate(()=>document.activeElement.outerHTML.slice(0,85)));
            assert.ok(await back.evaluate(e=>e===document.activeElement||
                document.activeElement.matches('[data-tab=receive][aria-pressed=true]')));
            const name = [width,mode,kind].join('-');
            await settle(page);
            await page.screenshot({path:path.join(out,name+'.png')});
            checks.push(await contrast(page,page.locator('.error p').last(),name+' detail'));
            checks.push(await contrast(page,back,name+' back'));
            if (touch) await back.tap(); else await back.click();
            await page.waitForURL(site.base+'/');
            await page.locator('#v3Home .screen').waitFor();
            await context.checkIdle();
        }
    }
    assert.ok(checks.every(Boolean),'取件失败说明或返回按钮不足 4.5');
});

for (const width of [1440,390]) test('076 中转独立上限 '+width,()=>withSite('limit'+width,async(site,launch)=>{
    const touch=width===390;
    const browser=await launch();
    const context=await browser.newContext({viewport:{width,height:touch?844:900},hasTouch:touch,isMobile:touch});
    const page=await context.newPage();
    page.setDefaultTimeout(8000);
    const act=selector=>touch?page.tap(selector):page.click(selector);
    let checked=0, writes=0;
    const failures=[];
    await context.route(site.base+'/api/file/limits',route=>{
        checked++;
        return route.fulfill({json:{maxFileBytes:4}});
    });
    page.on('request',r=>{
        if(r.url().startsWith(site.base+'/api/file/')&&r.method()!=='GET')writes++;
    });
    page.on('requestfailed',r=>{
        if(r.method()!=='GET')failures.push(r.url()===site.base+'/api/rtc/poll'?'poll':'other');
    });
    await page.goto(site.base+'/');
    await act('#v3Home .shareAction');
    await act('[data-tab=file]');
    const picker=page.locator('[data-panel=file] input');
    const sample={name:'five.txt',mimeType:'text/plain',buffer:Buffer.from('abcde')};
    // Independent relay without an RTC room, then real RTC to relay fallback.
    await context.route(site.base+'/api/rtc/config?v=2',r=>r.fulfill({status:503,json:{error:'offline'}}),{times:1});
    await picker.setInputFiles(sample);
    const error=page.locator('#toast').filter({hasText:/文件过大，单文件上限/});
    await error.waitFor();
    assert.equal(checked,1);
    await error.waitFor({state:'hidden'});
    await picker.setInputFiles(sample);
    await page.locator('.rtc-code').waitFor();
    await page.waitForFunction(()=>window.RtcTransfer?.active&&!RtcTransfer.opening);
    const closed=page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().startsWith(site.base+'/api/rtc/room/'));
    await act('[data-action=fallback]');
    await error.waitFor();
    assert.ok((await closed).ok());
    await page.waitForFunction(()=>!window.RtcTransfer.active&&!app.transferActive);
    await page.evaluate(()=>window.RtcTransfer.termination);
    await error.waitFor();
    assert.match(await error.innerText(),/4 B.*直连会话已结束/);
    assert.equal(checked,2);
    assert.equal(writes,0);
    assert.equal(await page.locator('.paste-result').count(),0);
    await act('.share-shell [data-close]');
    console.log('076 relay', {checked,writes,failures});
    assert.ok(failures.every(kind=>kind==='poll'));
}));

// 同一面板同时命中壁纸和浮层规则时，双向别名会让整组颜色失效。
for (const width of [1440,390]) test('壁纸收发与帮助浮层 '+width,async t=>{
    const {installation}=require('../helpers/installation');
    const {chromium}=require('../helpers/browser-host.cjs');
    const site=await installation(t);
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const touch=width===390;
    const context=await browser.newContext({viewport:{width,height:touch?844:900},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
    const page=await context.newPage();
    page.setDefaultTimeout(7000);
    const home=page.locator('#v3Home');
    const act=el=>touch?el.tap():el.click();
    const checks=[];
    async function palette(panel,label){
        await panel.waitFor();
        const missing=await panel.evaluate(async el=>{
            await document.fonts.ready;
            await Promise.allSettled(el.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished));
            const style=getComputedStyle(el);
            return ['--text','--text-secondary','--border','--pabu-glass-ink','--pabu-glass-sub','--pabu-glass-rim']
                .filter(key=>!style.getPropertyValue(key).trim());
        });
        console.log(label,'未解析变量',missing);
        checks.push(!missing.length);
    }
    await page.goto(site.base+'/');
    for(const [name,color] of [['dark','#161220'],['light','#fffbd0']]){
        await act(home.locator('[aria-label="偏好设置"]'));
        const dialog=home.locator('dialog[open]');
        await act(dialog.getByText('外观与布局',{exact:true}));
        const png=await page.evaluate(fill=>{
            const c=document.createElement('canvas');
            c.width=640;c.height=480;
            const g=c.getContext('2d');
            g.fillStyle=fill;g.fillRect(0,0,c.width,c.height);
            return c.toDataURL().split(',')[1];
        },color);
        await dialog.locator('input[type=file]').setInputFiles({name:name+'.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
        await dialog.locator('.wallSetting[aria-busy=false]').waitFor();
        await home.locator('[data-wall=custom]').waitFor();
        assert.equal(await page.locator('html[data-wall-light]').count(),Number(name==='light'));
        await act(dialog.getByText('完成',{exact:true}));
        await dialog.waitFor({state:'hidden'});
        await act(home.locator('.shareAction'));
        const desk=page.locator('.share-shell .share-desk');
        await palette(desk,name);
        for(const [tab,selector] of [['text','[data-send]'],['file','[data-file]'],['receive','form button']]){
            const button=desk.locator('[data-tab='+tab+']');
            await act(button);
            assert.equal(await button.getAttribute('aria-pressed'),'true');
            const action=desk.locator('[data-panel='+tab+'] '+selector);
            await page.mouse.move(0,0);
            // 分段控件的选中底色由 nav::before 滑动。两张差分截图必须使用同一背景。
            await page.waitForFunction(() => {
                const nav = document.querySelector('.share-shell .share-desk > nav');
                return nav && nav.getAnimations({subtree:true}).every(animation =>
                    animation.effect.getTiming().iterations === Infinity || animation.playState === 'finished');
            });
            checks.push(await contrast(page,button,name+' '+tab+' tab'),await contrast(page,action,name+' '+tab+' action'));
        }
        await page.screenshot({path:path.join(out,'share-'+name+'-'+width+'.png')});
        await act(desk.locator('[data-close]'));
        await desk.waitFor({state:'hidden'});
        await act(home.getByText('使用说明',{exact:true}));
        await palette(page.locator('.help-content'),name+' help');
        checks.push(await contrast(page,page.locator('#helpTitle'),name+' help'));
        await page.keyboard.press('Escape');
        await page.locator('.help-content').waitFor({state:'hidden'});
        await context.checkIdle();
    }
    assert.ok(checks.every(Boolean),'壁纸下需解析全部颜色，文字最低对比度 4.5');
});

for(const route of ['/','/share','/classic/','/classic/share'])test('键盘重试 '+route,async t=>{
    const {installation}=require('../helpers/installation');
    const {chromium}=require('../helpers/browser-host.cjs');
    const site=await installation(t);
    await site.start();
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const ctx=await browser.newContext({serviceWorkers:'block'});
    const page=await ctx.newPage();
    page.setDefaultTimeout(7000);
    const desk=page.locator('.share-desk'),send=desk.locator('[data-send]'),editor=desk.locator('textarea');
    let posts=0;
    await page.route(site.base+'/api/p',r=>{
        posts++;
        return r.fulfill({status:503,json:{error:'模拟服务不可用'}});
    });
    await page.goto(site.base+route);
    if(route==='/')await page.locator('#v3Home .shareAction').click();
    if(route==='/classic/')await page.locator('#captionPickup').click();
    await desk.locator('[data-tab=text]').click();
    const text='重试草稿';
    await editor.fill(text);
    try{
        await send.focus();
        for(let attempt=1;attempt<=2;attempt++){
            await page.keyboard.press('Enter');
            if(route.includes('classic'))await page.locator('.ui-dialog:visible button[type=submit]').press('Enter');
            await page.locator('#toast[data-state=error]').waitFor();
            await desk.locator('[data-send]:enabled').waitFor();
            assert.equal(posts,attempt);
            assert.equal(await editor.inputValue(),text);
            assert.ok(await send.evaluate(e=>e===document.activeElement),'键盘提交失败后应可直接重试');
            if(attempt===1)await page.locator('#toast').waitFor({state:'hidden'});
        }
    }finally{
        if(await editor.inputValue()===text)await editor.fill('');
        await ctx.checkIdle();
    }
});

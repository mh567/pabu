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
        await el.evaluate(e=>e.style.setProperty('-webkit-text-fill-color','transparent','important'));
        await settle(p);
        bg=PNG.sync.read(await p.screenshot());
    }finally{
        await el.evaluate((e,old)=>old===null?e.removeAttribute('style'):e.setAttribute('style',old),old);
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

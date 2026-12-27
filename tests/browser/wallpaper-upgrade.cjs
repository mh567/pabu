'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {installation}=require('../helpers/installation');
const {chromium}=require('../helpers/browser-host.cjs');

for(const [cache,base] of [
    [328,'a615473f71812eb05cef700014b19c90571542a4'],
    [334,'e302a48576dda50317c77471938db1f036daec6a'],
    [272,'8e87a179f9ee6adb3591a8a670e968d605e31415'],
    [284,'d7c664695fc8763572c65d172a74e2204e111775'],
    [302,'88a3507c6180ea974ade93f13a87b8429ebc8c5b']
])test('从真实 '+cache+' 壳升级后，首次离线打开旧版首页沿用本机颜色',async t=>{
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    const source=path.join(site.dir,'public'),candidate=source+'-candidate';
    fs.renameSync(source,candidate);
    const archive=execFileSync('git',['archive',base,'public'],{
        cwd:process.env.PABU_GIT_ROOT||process.cwd(),maxBuffer:16*1024*1024
    });
    execFileSync('tar',['-xf','-','-C',site.dir],{input:archive});
    const version=fs.readFileSync(candidate+'/sw.js','utf8').match(/pabu-v\d+/)[0];
    const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const old=digest(source+'/index.html'),next=digest(candidate+'/index.html');
    await site.start();
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    const page=await ctx.newPage();
    page.setDefaultTimeout(12000);
    const home=page.locator('#v3Home');
    async function verify(route,hash){
        const response=await page.goto(site.base+route);
        assert.equal(createHash('sha256').update(await response.body()).digest('hex'),hash);
        console.log(route,hash,response.fromServiceWorker());
        return response.fromServiceWorker();
    }
    await verify('/',old);
    await home.locator('.screen').waitFor();
    // 旧工作线程首次 claim 可能与预热并行，先确认它已激活并稳定控制当前页。
    await page.waitForFunction(async key=>{
        const reg=await navigator.serviceWorker.getRegistration();
        return reg?.active?.state==='activated' && navigator.serviceWorker.controller===reg.active &&
            !reg.installing && !reg.waiting && !!await caches.match('/v3/home.js',{cacheName:key});
    },'pabu-v'+cache);
    await ctx.checkIdle();
    fs.renameSync(source,source+'-baseline');
    fs.renameSync(candidate,source);
    await page.evaluate(async()=>{
        const registration=await navigator.serviceWorker.ready;
        await new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error('工作线程未接管')),15000);
            navigator.serviceWorker.addEventListener('controllerchange',()=>{
                clearTimeout(timer);
                resolve();
            },{once:true});
            registration.update().catch(reject);
        });
    });
    await page.waitForFunction(async key=>{
        const reg=await navigator.serviceWorker.getRegistration();
        if(reg?.active?.state!=='activated'||navigator.serviceWorker.controller!==reg.active)return false;
        const manifest=await caches.match('/.pabu-shell-integrity',{cacheName:key});
        return manifest && (await manifest.json()).cache===key;
    },version);
    // The old document stays mounted while the new worker takes over.
    assert.equal(await page.locator('meta[name=pabu-version]').getAttribute('content'),cache>=328?'0.10.10':cache===302?'0.10.9':'0.10.8');
    await home.locator('[aria-label="偏好设置"]').click();
    await home.locator('dialog').waitFor();
    await page.keyboard.press('Escape');
    const lazy=await page.evaluate(async()=>{
        await import('/bookmark-backup.js');
        return !!window.BookmarkBackup;
    });
    assert.ok(lazy);
    await ctx.checkIdle();
    assert.ok(await verify('/',next));
    await home.locator('[aria-label="偏好设置"]').click();
    assert.equal(await page.locator('meta[name=pabu-version]').getAttribute('content'),
        JSON.parse(fs.readFileSync('version.json','utf8')).version);
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    await home.locator('dialog input[type=file]').setInputFiles('public/v3/sky.webp');
    await home.locator('[data-wall=custom]').waitFor();
    await page.keyboard.press('Escape');
    const hue=await page.evaluate(()=>document.documentElement.style.getPropertyValue('--wall-hue'));
    const cached=await page.evaluate(async name=>{
        const cache=await caches.open(name);
        const module=await cache.match('/wallpaper.js');
        return [await module?.text(),(await cache.keys()).map(r=>new URL(r.url).pathname)];
    },version);
    assert.equal(cached[0],fs.readFileSync('public/wallpaper.js','utf8'));
    assert.ok(!cached[1].some(p=>/night|lake/.test(p)));
    assert.ok(!cached[1].includes('/classic/'));
    await ctx.setOffline(true);
    try{
        assert.ok(await verify('/classic/',next));
        await page.locator('html[data-tinted] #grid a.bookmark').first().waitFor();
        assert.equal(await page.evaluate(()=>document.documentElement.style.getPropertyValue('--wall-hue')),hue);
        if(process.env.PABU_EVIDENCE)await page.screenshot({path:path.join(process.env.PABU_EVIDENCE,cache+'-offline-classic.png')});
    }finally{await ctx.setOffline(false);}
});

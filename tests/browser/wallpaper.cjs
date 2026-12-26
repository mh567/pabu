'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {installation}=require('../helpers/installation');
const {chromium}=require('../helpers/browser-host.cjs');

async function picture(page,style,type='png'){
    const data=await page.evaluate(({style,type})=>{
        const c=document.createElement('canvas');
        c.width=640;c.height=480;
        const g=c.getContext('2d');
        if(style==='mixed'){
            const ramp=g.createLinearGradient(0,0,640,480);
            for(const [n,color] of ['#fff6b8','#f18c6c','#561e49','#180f31'].entries())ramp.addColorStop(n/3,color);
            g.fillStyle=ramp;
        }else g.fillStyle=style;
        g.fillRect(0,0,640,480);
        if(style==='mixed')for(let i=0;i<100;i++){
            g.fillStyle=i%2?'#fff9':'#0007';
            g.fillRect(i*13%640,i*29%480,7,48);
        }
        return c.toDataURL('image/'+type).split(',')[1];
    },{style,type});
    return {name:'local.'+type,mimeType:'image/'+type,buffer:Buffer.from(data,'base64')};
}

// Fill valid JPEG comment segments up to the inclusive file size limit.
function boundary(file){
    const parts=[file.buffer.subarray(0,2)];
    let remaining=5*1024*1024-file.buffer.length;
    while(remaining){
        const size=remaining>65536?64000:remaining;
        const bytes=Buffer.alloc(size);
        bytes.writeUInt16BE(0xfffe);bytes.writeUInt16BE(size-2,2);
        parts.push(bytes);remaining-=size;
    }
    return {...file,buffer:Buffer.concat([...parts,file.buffer.subarray(2)])};
}

async function capture(page,name){
    const png=await page.screenshot({path:process.env.PABU_EVIDENCE && path.join(process.env.PABU_EVIDENCE,name+'.png')});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    return png;
}

async function checkDialog(page,name){
    const dialog=page.locator('.ui-dialog:visible');
    await dialog.waitFor();
    const png=await capture(page,name);
    const ratios=await dialog.evaluate(async(el,data)=>{
        const img=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));
        const ctx=document.createElement('canvas').getContext('2d');
        const lum=values=>values.reduce((s,v,i)=>{
            const n=v/255;
            return s+[.2126,.7152,.0722][i]*(n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
        },0);
        const left=el.getBoundingClientRect().left;
        const result=[];
        for(const node of el.querySelectorAll('h3,.ui-dialog-message,.ui-dialog-field')){
            const r=node.getBoundingClientRect();
            if(!r.height)continue;
            ctx.drawImage(img,Math.floor(left+12),Math.floor(r.top+9),1,1,0,0,1,1);
            const a=lum([...ctx.getImageData(0,0,1,1).data].slice(0,3));
            const b=lum(getComputedStyle(node).color.match(/\d+/g).slice(0,3).map(Number));
            result.push((Math.max(a,b)+.05)/(Math.min(a,b)+.05));
        }
        img.close();
        return result;
    },png.toString('base64'));
    console.log(name,ratios);
    assert.ok(ratios.length>=2 && ratios.every(r=>r>=4.5));
}

async function contrast(page,png){
    return page.evaluate(async data=>{
        const img=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));
        const ctx=document.createElement('canvas').getContext('2d');
        const lum=rgb=>rgb.reduce((s,v,i)=>{
            const n=v/255;
            return s+[.2126,.7152,.0722][i]*(n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
        },0);
        const root=document.querySelector('#v3Home').shadowRoot;
        const results={};
        for(const selector of ['.clock time','.brand','.query .engine','.category [role=radio]']){
            const el=root.querySelector(selector);
            if(!el)continue;
            const r=el.getBoundingClientRect();
            // Sample just above the mark. The small-screen wordmark is only a glyph.
            const x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+(selector==='.brand'?-3:6));
            if(y>=innerHeight)continue;
            ctx.drawImage(img,x,y,1,1,0,0,1,1);
            const bg=lum([...ctx.getImageData(0,0,1,1).data].slice(0,3));
            const fg=lum(getComputedStyle(el).color.match(/\d+/g).slice(0,3).map(Number));
            results[selector]=(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05);
        }
        img.close();
        return results;
    },png.toString('base64'));
}

for(const [width,height] of [[320,568],[390,844],[768,1024],[1440,900]])test('032 本机壁纸 '+width,async t=>{
    const browser=await chromium.launch();
    t.after(()=>browser.close());
    const site=await installation(t);
    const pass=require('node:crypto').randomUUID()+'Ap0!';
    require('node:fs').writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(pass,4)}));
    await site.start();
    const ctx=await browser.newContext({viewport:{width,height},isMobile:width<600,hasTouch:width<600,
        reducedMotion:'reduce',deviceScaleFactor:1,serviceWorkers:width===1440?'allow':'block'});
    const writes=[];
    ctx.on('request',r=>{if(r.method()==='POST'||r.method()==='PUT')writes.push(new URL(r.url()).pathname);});
    await ctx.route('**/*',r=>new URL(r.request().url()).origin===site.base?r.continue():r.abort());
    await ctx.addInitScript(()=>{
        if(location.hostname!=='127.0.0.1')return;
        localStorage.setItem('pabu.v3.followTheme','true');
        localStorage.setItem('pabu.v3.wall','"paper"');
        const revoke=URL.revokeObjectURL;
        window.released=[];
        URL.revokeObjectURL=url=>{window.released.push(url);revoke(url);};
    });
    if(width===390)await ctx.addInitScript(()=>{
        Object.defineProperty(crypto,'randomUUID',{value:undefined});
        Object.defineProperty(crypto,'subtle',{value:undefined});
    });
    const page=await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(site.base+'/');
    const home=page.locator('#v3Home');
    const dialog=home.locator('dialog');
    const open=async()=>{
        await home.locator('[aria-label="偏好设置"]').click();
        await dialog.getByText('外观与布局',{exact:true}).click();
    };
    const upload=async file=>{
        await dialog.locator('input[type=file]').setInputFiles(file);
        await dialog.locator('.wallSetting[aria-busy=false]').waitFor();
    };
    const unchanged=async expected=>{
        // Compare the actual single persisted Blob, including any JPEG comments.
        const same=await page.evaluate(async data=>{
            const db=await new Promise((resolve,reject)=>{
                const request=indexedDB.open('pabu-wallpaper');
                request.onsuccess=()=>resolve(request.result);
                request.onerror=()=>reject(request.error);
            });
            try{
                const rows=await new Promise((resolve,reject)=>{
                    const request=db.transaction('wall').objectStore('wall').getAll();
                    request.onsuccess=()=>resolve(request.result);
                    request.onerror=()=>reject(request.error);
                });
                if(rows.length!==1)return false;
                const actual=new Uint8Array(await rows[0].blob.arrayBuffer()),expected=atob(data);
                return actual.length===expected.length && actual.every((v,i)=>v===expected.charCodeAt(i));
            }finally{db.close();}
        },expected.buffer.toString('base64'));
        assert.ok(same);
    };
    const hue=p=>p.evaluate(()=>document.documentElement.style.getPropertyValue('--wall-hue'));
    await home.locator('[data-wall=sky][data-look=liquid]').waitFor();
    await capture(page,width+'-sky');
    const second=await ctx.newPage();
    await second.goto(site.base+'/');
    await second.locator('#v3Home [data-wall=sky]').waitFor();
    const light=boundary(await picture(page,'#fffbd0','jpeg'));
    const dark=await picture(page,'#002e47','webp');
    const mixed=await picture(page,'mixed');
    const hues=new Set();
    const photos=process.env.PABU_PHOTOS?['lake','night'].map(name=>[name,path.join(process.env.PABU_PHOTOS,name+'.jpg')]):[];
    const neutral=[['white',await picture(page,'#fff')],['black',await picture(page,'#000')]];
    for(const [name,file] of [...neutral,...photos,['light',light],['dark',dark],['mixed',mixed]]){
        await open();
        await upload(file);
        assert.equal(await dialog.locator('[role=alert]').count(),0);
        await home.locator('[data-wall=custom]').waitFor();
        const value=await hue(page);
        if(['light','dark','mixed'].includes(name))hues.add(value);
        const colors=await home.locator('.screen').evaluate(el=>{
            const style=selector=>getComputedStyle(el.querySelector(selector));
            return [style('.clock').color,style('dialog').color,style('.tick input').backgroundColor,style('dialog').backgroundImage];
        });
        console.log(name,colors);
        if(['light','white','dark','black'].includes(name)){
            const light=['light','white'].includes(name);
            assert.equal(colors[0]==='rgb(255, 255, 255)',!light);
            assert.equal(await page.locator('html[data-wall-light]').count(),Number(light));
            assert.notEqual(colors[2],'rgb(70, 143, 234)');
            await capture(page,width+'-'+name+'-panel');
        }
        await second.waitForFunction(h=>document.documentElement.style.getPropertyValue('--wall-hue')===h,value);
        if(name==='light'){
            const wrong=Buffer.from(mixed.buffer);
            wrong.writeUInt32BE(9000,16);
            const animated=Buffer.from(mixed.buffer);
            animated.write('acTL',37);
            for(const bad of [animated,Buffer.alloc(0),Buffer.alloc(5242881),Buffer.from('<svg/>'),wrong,mixed.buffer.subarray(0,45)]){
                await upload({...mixed,buffer:bad});
                assert.ok(await dialog.locator('[role=alert]').isVisible());
                assert.equal(await hue(page),value);
                await unchanged(light);
            }
        }
        if(name==='dark'){
            await page.evaluate(()=>{
                const put=IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put=function(...args){
                    if(this.transaction.db.name==='pabu-wallpaper'){
                        IDBObjectStore.prototype.put=put;
                        this.transaction.abort();
                        return;
                    }
                    return put.apply(this,args);
                };
            });
            await upload(mixed);
            await unchanged(dark);
            assert.ok(await dialog.locator('[role=alert]').isVisible());
            assert.equal(await hue(page),value);
        }
        if(name==='mixed')await capture(page,width+'-settings');
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
        await page.waitForTimeout(250);
        const ratios=await contrast(page,await capture(page,width+'-'+name));
        console.log(width,name,value,ratios);
        if(name==='light'){
            await home.locator('[aria-label^="多端同步"]').click();
            await dialog.waitFor();
            await capture(page,width+'-light-sync');
            await page.keyboard.press('Escape');
            await second.goto(site.base+'/share');
            await second.locator('html[data-wall-light] .share-desk').waitFor();
            await capture(second,width+'-light-share');
            await second.goto(site.base+'/');
            await second.locator('#v3Home [data-wall=custom]').waitFor();
        }
        assert.ok(Object.keys(ratios).length>=3 && Object.values(ratios).every(x=>x>=4.5));
    }
    assert.equal(hues.size,3);
    await unchanged(mixed);
    if(width===390)assert.ok(await page.evaluate(()=>!crypto.randomUUID&&!crypto.subtle&&app.syncTabId?.startsWith('tab-')));
    if(width===1440){
        const guest=await browser.newContext({serviceWorkers:'block'});
        const clean=await guest.newPage();
        await clean.goto(site.base+'/');
        await clean.locator('#v3Home [data-wall=sky]').waitFor();
        assert.equal(await hue(clean),'');
        await guest.close();
    }
    assert.ok(await page.evaluate(()=>window.released.length>=2));
    assert.deepEqual(writes,[]);
    await page.reload();
    await home.locator('[data-wall=custom]').waitFor();
    await home.locator('[aria-label^="多端同步"]').click();
    await dialog.waitFor();
    await capture(page,width+'-sync');
    await page.keyboard.press('Escape');
    await home.locator('[aria-label="编辑导航"]').click();
    await home.locator('.editActions').waitFor();
    await capture(page,width+'-edit');
    await home.locator('.editActions').getByText('取消').click();
    await home.locator('.shareAction').click();
    await page.locator('.share-desk').waitFor();
    await capture(page,width+'-embedded');
    await page.keyboard.press('Escape');
    const value=await hue(page);
    for(const [name,route] of [['share','/share'],['classic','/classic/'],['legacy-share','/classic/share'],['file','/f/demo-000'],['text','/p/'+'a'.repeat(26)]]){
        await second.goto(site.base+route);
        await second.waitForFunction(()=>window.app && document.documentElement.hasAttribute('data-tinted'),null,{timeout:5000});
        assert.equal(await hue(second),value);
        assert.equal(await second.evaluate(()=>document.documentElement.style.getPropertyValue('--v3-scene')),'');
        if(name==='classic')await second.locator('#grid a.bookmark').first().waitFor();
        await capture(second,width+'-'+name);
    }
    await second.goto(site.base+'/admin/');
    const login=second.locator('.ui-dialog input[type=password]');
    await login.waitFor();
    await second.locator('html[data-tinted]').waitFor();
    await checkDialog(second,width+'-login');
    await login.fill(pass);
    await second.locator('.ui-dialog button[type=submit]').click();
    await second.locator('#adminTabSite').click();
    await second.locator('#adminPanelSite').waitFor();
    await capture(second,width+'-admin');
    for(const [name,button] of [['add',second.getByText('＋ 添加导航',{exact:true})],
        ['modify',second.locator('.site-rows button').getByText('编辑',{exact:true}).first()]]){
        await button.click();
        try { await checkDialog(second,width+'-'+name); }
        finally {
            await second.locator('.ui-dialog:visible').getByText('取消',{exact:true}).click();
        }
    }
    const preview=second.locator('.site-preview summary');
    await preview.click();
    const frame=second.frameLocator('.site-preview iframe');
    await frame.locator('body').waitFor();
    assert.equal(await frame.locator('html[data-tinted]').count(),0);
    await preview.click();
    assert.equal(await hue(second),value);
    if(width===1440){
        await page.waitForFunction(async()=>navigator.serviceWorker.controller && !!await caches.match('/v3/home.js'));
        await ctx.setOffline(true);
        try{
            await page.reload();
            await home.locator('[data-wall=custom]').waitFor();
            await capture(page,'offline');
        }finally{await ctx.setOffline(false);}
    }
    await open();
    // Hold a real decode while a second tab changes the same slot.
    await second.goto(site.base+'/');
    await second.locator('#v3Home [data-wall=custom]').waitFor();
    await second.locator('#v3Home [aria-label="偏好设置"]').click();
    await second.locator('#v3Home dialog').getByText('外观与布局',{exact:true}).click();
    await page.evaluate(()=>{
        const decode=window.createImageBitmap;
        window.createImageBitmap=async(...args)=>{
            window.createImageBitmap=decode;
            const image=await decode(...args);
            await new Promise(resolve=>window.resumeWall=resolve);
            return image;
        };
    });
    await dialog.locator('input[type=file]').setInputFiles(dark);
    try{
        await page.waitForFunction(()=>!!window.resumeWall);
        await second.locator('#v3Home dialog input[type=file]').setInputFiles(light);
        await page.waitForFunction(old=>document.documentElement.style.getPropertyValue('--wall-hue')!==old,value);
    }finally{await page.evaluate(()=>window.resumeWall?.());}
    await dialog.getByText(/其他标签页已更新/).waitFor();
    assert.equal(await hue(page),await hue(second));
    await dialog.getByText('删除并恢复晨山').click();
    await home.locator('[data-wall=sky]').waitFor();
    await second.waitForFunction(()=>!document.documentElement.hasAttribute('data-tinted'));
    assert.equal(await hue(page),'');
});

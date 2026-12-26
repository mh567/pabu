'use strict';
// Run only in an explicitly authorized isolated host. No auto-connect or desktop profiles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {installation} = require('../helpers/installation');
const {isolatedOptions,protect,release} = require('../helpers/browser-host.cjs');
const {chromium} = require('playwright');
const {PNG} = require(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'lib/utilsBundle.js'));

function luminance(rgb) {
    return rgb.slice(0,3).reduce((sum,c,i)=>{
        const v=c/255;
        return sum+[.2126,.7152,.0722][i]*(v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    },0);
}

// Estimate local contrast at the two sides of each label, excluding glyphs and the rim.
function samples(buffer, labels) {
    const {width,height,data}=PNG.sync.read(buffer);
    return labels.map(({x,y,w,color})=>{
        const ink=luminance(color.match(/[\d.]+/g).map(Number));
        const ratios=[];
        for(const at of [x-3,x+w+3]){
            const i=(Math.floor(y)*width+Math.floor(at))*4;
            assert.ok(at>=0&&at<width&&y>=0&&y<height);
            const bg=luminance([...data.subarray(i,i+3)]);
            ratios.push((Math.max(ink,bg)+.05)/(Math.min(ink,bg)+.05));
        }
        return Math.min(...ratios);
    });
}

async function trace(page, dir, mobile, sequence, capture) {
    const group=page.locator('.category [role=radiogroup]');
    const radios=group.locator('[role=radio]');
    const rect=await group.boundingBox();
    const clip={x:Math.floor(rect.x),y:Math.floor(rect.y),width:Math.ceil(rect.width),height:Math.ceil(rect.height)};
    await group.evaluate((root,clip)=>{
        const rows=[],events=[];
        const record=e=>events.push({type:e.type,at:performance.now()});
        for(const type of ['pointerdown','click','keydown'])root.addEventListener(type,record,true);
        function frame(at){
            const buttons=[...root.querySelectorAll('[role=radio]')];
            rows.push({at,moving:root.hasAttribute('data-glass-moving'),
                traveling:root.hasAttribute('data-glass-traveling'),
                selected:buttons.findIndex(b=>b.ariaChecked==='true'),
                focus:buttons.indexOf(root.getRootNode().activeElement),
                labels:buttons.map(b=>{
                    const el=b.lastElementChild;
                    const r=el.getBoundingClientRect();
                    return {x:r.x-clip.x,w:r.width,y:r.y+r.height/2-clip.y,color:getComputedStyle(el).color};
                })});
            window.categoryFrame=requestAnimationFrame(frame);
        }
        window.categoryTrace={rows,events};
        window.endTrace=()=>{
            cancelAnimationFrame(window.categoryFrame);
            for(const type of ['pointerdown','click','keydown'])root.removeEventListener(type,record,true);
            return window.categoryTrace;
        };
        window.categoryFrame=requestAnimationFrame(frame);
    },clip);
    const shots=[];
    let done=false;
    const film=async()=>{
        while(!done){
            const before=await page.evaluate(()=>performance.now());
            const png=await page.screenshot({clip,scale:'css'});
            const after=await page.evaluate(()=>performance.now());
            const name=String(shots.length).padStart(3,'0')+'.png';
            fs.writeFileSync(path.join(dir,name),png);
            shots.push({name,before,after});
        }
    };
    fs.mkdirSync(dir);
    const filming=capture?film():null;
    try {
        for(const index of sequence){
            if(typeof index==='string')await page.keyboard.press(index);
            else if(mobile)await radios.nth(index).tap();
            else await radios.nth(index).click();
        }
        await page.waitForTimeout(1100);
    } finally {done=true;await filming;}
    const {rows,events}=await page.evaluate(()=>window.endTrace());
    const intervals=rows.slice(1).map((r,i)=>r.at-rows[i].at);
    const start=rows.findIndex(r=>r.moving);
    const end=rows.findLastIndex(r=>r.moving);
    for(const shot of shots){
        const row=rows.find(r=>r.at>=shot.before)||rows.at(-1);
        shot.contrast=samples(fs.readFileSync(path.join(dir,shot.name)),row.labels);
    }
    const result={events,rows,shots,intervals,
        movingMs:start<0?0:rows[end+1]?rows[end+1].at-rows[start].at:null,
        maxGapMs:Math.max(...intervals),p95Ms:intervals.slice().sort((a,b)=>a-b)[Math.floor(intervals.length*.95)]};
    fs.writeFileSync(path.join(dir,'frames.json'),JSON.stringify(result));
    return result;
}

test('分类原型、基线与候选双端采样',async t=>{
    assert.equal(process.env.PABU_BROWSER_ISOLATED,'1');
    const out=path.resolve(process.env.OUT);
    fs.mkdirSync(out);
    const prototype=path.resolve(process.env.PABU_PROTOTYPE,'out');
    const site=await installation(t);
    await site.start();
    const config=JSON.parse(fs.readFileSync(path.join(site.dir,'config.json')));
    const data={theme:'liquid',mode:'auto',clock:true,icons:false,engine:'Google',
        cats:config.categories.map(c=>c.name),
        links:config.categories.flatMap(c=>c.bookmarks.map(b=>[c.name,b.title,b.url]))};
    const browser=await chromium.launch(isolatedOptions());
    t.after(()=>release(browser.contexts(),()=>browser.close()));
    for(const mobile of [false,true])for(const wall of ['night','lake'])for(const build of ['prototype','before','after']){
        const name=[mobile?'touch':'desktop',wall,build].join('-');
        await t.test(name,async sub=>{
            const ctx=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:900},
                hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
            // The read-only prototype has no Pabu window.app or storage tasks.
            if(build!=='prototype')protect(ctx);
            sub.after(()=>ctx.close());
            await ctx.route('**/*',route=>{
                const url=new URL(route.request().url());
                if(url.origin!==site.base||url.pathname.includes('/api/icon'))return route.abort();
                if(build==='prototype'){
                    const file=path.basename(url.pathname);
                    if(!['home.html','ui.js','ui.css','surfaces.css','navigation-schema.js','night.jpg','lake.jpg'].includes(file))
                        return route.abort();
                    return route.fulfill({path:path.join(prototype,file==='night.jpg'?wall+'.jpg':file)});
                }
                // 旧组件在首帧前返回，必须配套使用当时的启动代码。
                if(build==='before'&&url.pathname==='/v3/')
                    return route.fulfill({body:execFileSync('git',['show','626c278:public/index.html']),
                        contentType:'text/html; charset=utf-8'});
                if(build==='before'&&['/v3/home.js','/v3/surfaces.css'].includes(url.pathname))
                    return route.fulfill({body:execFileSync('git',['show','626c278:public'+url.pathname]),
                        contentType:url.pathname.endsWith('js')?'application/javascript':'text/css'});
                return route.continue();
            });
            await ctx.addInitScript(value=>location.protocol==='http:'&&localStorage.setItem('pabu.v3.night',JSON.stringify(value)),wall==='night');
            const page=await ctx.newPage();
            page.setDefaultTimeout(5000);
            await page.goto(site.base+(build==='prototype'?'/home.html#site='+encodeURIComponent(JSON.stringify(data)):build==='before'?'/v3/':'/'));
            const radios=page.locator('.category [role=radio]');
            await radios.first().waitFor();
            assert.deepEqual(await radios.allTextContents(),['全部',...data.cats]);
            await page.evaluate(()=>document.fonts.ready.then(()=>true));
            await page.waitForTimeout(500);
            const faults=[];
            for(const [id,seq,last] of [['near',[1],1],['far',[3],3],['back',[0],0],['rapid',[3,1,2,0],0],
                ['key',['ArrowRight'],1],['reduce',[3],3]]){
                if(id==='key')await radios.first().focus();
                if(id==='reduce')await page.emulateMedia({reducedMotion:'reduce'});
                const initial=await radios.evaluateAll(list=>list.findIndex(b=>b.ariaChecked==='true'));
                const run=capture=>trace(page,path.join(out,name+'-'+id+(capture?'-film':'')),mobile,seq,capture);
                const r=await run(false);
                const row=r.rows.at(-1);
                if(row.selected!==last||row.moving||id==='key'&&row.focus!==last)faults.push(id+' selection/focus');
                if(id==='reduce'?r.movingMs!==0:!r.movingMs)faults.push(id+' motion');
                if(mobile)await radios.nth(initial).tap();else await radios.nth(initial).click();
                await page.waitForTimeout(1100);
                if(id==='key')await radios.nth(initial).focus();
                const f=await run(true);
                if(f.shots.length<2||f.shots.some(s=>Math.min(...s.contrast)<4.5))faults.push(id+' sample');
                const moving=f.rows.filter(row=>row.moving);
                if(id!=='reduce'&&(!moving.length||f.shots.filter(s=>
                    s.before>=moving[0].at&&s.after<=moving.at(-1).at).length<2))faults.push(id+' insufficient motion frames');
            }
            fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(faults));
            if(build==='after')assert.deepEqual(faults,[]);
        });
    }
});

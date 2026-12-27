'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {withSite,log,finishDirect} = require('../helpers/transfer-host.cjs');
const {OUT,PABU_RTC_V2,RTC_PAGE='/',RTC_SIZE='4194441',RTC_DELAY='0'} = process.env;
const size=Number(RTC_SIZE);
assert.equal(PABU_RTC_V2,'fixed');
assert.ok(['/','/share','/classic/','/classic/share'].includes(RTC_PAGE));
assert.ok(Number.isSafeInteger(size) && size>0 && size<=268435456);

test('C fixed credit with isolated origin private storage',()=>withSite('fixed',async(site,launch)=>{
    const b=await launch();
    async function page(touch){
        const context=await b.newContext({hasTouch:touch,viewport:{width:touch?390:1440,height:touch?844:900}});
        const p=await context.newPage();
        p.setDefaultTimeout(30000);
        await p.goto(site.base+RTC_PAGE);
        await p.waitForFunction(()=>window.app?.ensureRtcTransfer);
        await p.evaluate(async()=>{await window.app.ensureRtcTransfer();});
        return p;
    }
    const s=await page(false),r=await page(true);
    await r.evaluate(async delay=>{
        const root=await navigator.storage.getDirectory();
        window.testHandle=await root.getFileHandle('fixture.bin',{create:true});
        window.showSaveFilePicker=async()=>({
            async createWritable(){
                const stream=await window.testHandle.createWritable();
                return {
                    async write(chunk){
                        if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
                        await stream.write(chunk);
                    },
                    close:()=>stream.close(),abort:()=>stream.abort()
                };
            }
        });
    },Number(RTC_DELAY));
    const code=await s.evaluate(async size=>{
        const chunk=new Uint8Array(16384);
        for(let i=0;i<chunk.length;i++)chunk[i]=i%251;
        const parts=Array(Math.floor(size/chunk.length)).fill(chunk);
        parts.push(chunk.slice(0,size%chunk.length));
        const file=new File(parts,['合成'.repeat(25)+'.bin'].join(''));
        const transfer=window.RtcTransfer;
        window.testReads=0;
        const slice=file.slice.bind(file);
        file.slice=(...args)=>{window.testReads++;return slice(...args);};
        if(!(await transfer.share(file)).ok) throw Error('room');
        return transfer.code;
    },size);
    assert.ok(await r.evaluate(code=>window.RtcTransfer.receive(code),code));
    await r.locator('[data-action=download]').waitFor();
    assert.equal(await s.evaluate(()=>window.testReads),0);
    for(const p of [s,r])assert.ok((await p.evaluate(()=>window.onlyLocalPair())).loop);
    assert.ok(await s.innerText('.rtc-verify strong')===await r.innerText('.rtc-verify strong'));
    async function measure(p,label){
        for(const [width,height] of [[320,568],[390,844],[768,1024],[1440,900],[559,844],[560,844],[561,844],[599,844],[600,844],[601,844],[767,1024],[769,1024]]){
            await p.setViewportSize({width,height});
            const detail=await p.evaluate(async()=>{
                await document.fonts.ready;
                await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                const box=document.querySelector('.rtc-dialog');
                const buttons=[...box.querySelectorAll('button')];
                return {width:innerWidth,height:innerHeight,coarse:matchMedia('(pointer:coarse)').matches,
                    overflow:box.scrollWidth-box.clientWidth,focus:box.contains(document.activeElement),
                    min:Math.min(...buttons.map(x=>x.getBoundingClientRect().height))};
            });
            log('view',{label,...detail});
            assert.ok(detail.overflow<=1);
            assert.ok(detail.focus);
            if([320,390,768,1440].includes(width))await p.screenshot({path:OUT+'/'+label+width+'.png',
                mask:[p.locator('.rtc-code,.rtc-verify,.rtc-file,input,textarea')]});
        }
    }
    if(process.env.RTC_LAYOUT==='1'){
        await measure(s,'send');
        await measure(r,'receive');
    }
    await r.locator('[data-action=save-target]').click();
    await s.locator('[data-action=send]').waitFor();
    assert.equal(await s.evaluate(()=>window.testReads),0);
    await s.locator('[data-action=send]').click();
    await r.waitForFunction(()=>window.RtcTransfer.finished,null,{timeout:180000});
    await s.waitForFunction(()=>window.RtcTransfer.finished);
    const data=await r.evaluate(async()=>{
        const file=await window.testHandle.getFile();
        let i=0;
        for await(const block of file.stream()){
            for(const x of block)if(x!==(i++%16384)%251)throw Error('byte mismatch');
        }
        return {i,metrics:window.RtcTransfer.diagnostics(),outcome:window.RtcTransfer.expectedOutcome()};
    });
    log('disk',data);
    assert.equal(data.i,size);
    assert.equal(data.metrics.written,size);
    assert.ok(data.metrics.peak<=4194304);
    assert.equal(data.outcome,'disk_closed');
    await finishDirect(r,code);
}));

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {withSite, finishDirect, log} = require('../helpers/transfer-host.cjs');
const path = require('node:path');
const block = 1024 * 1024;
assert.equal(process.env.PABU_RTC_V2, 'fixed');

// 允许应用完成连接准备、ICE 和数据通道打开，也要立即报告业务失败。
async function waitManifest(s,r,retry=false) {
    const code=await s.evaluate(()=>RtcTransfer.code);
    try {
        await s.locator('[data-action=manifest],[data-action=queue-retry]').waitFor({timeout:70000});
        assert.ok(await s.locator('[data-action=manifest]').isVisible());
    } catch(error) {
        for(const page of [s,r]) {
            const state=await page.evaluate(()=>{
                const t=RtcTransfer;
                return {mode:t.mode,phase:t.flow?.phase,connect:t.connectPhase,
                    ice:t.pc?.iceConnectionState,channel:t.dc?.readyState,parked:!!t.pendingQueue};
            });
            log('manifest failed',{retry,...state});
            // 仅结束本用例未发送正文的原始配对，页面归属与输入仍由宿主检查。
            await page.evaluate(async code=>{
                const t=RtcTransfer;
                if(t.code!==code || t.transferring || t.savePickerPending || t.writable || t.finishing) return;
                t.cancel();
                await t.termination;
            },code);
        }
        throw error;
    }
}

async function captureDialog(page, name) {
    const dialog = page.locator('.rtc-dialog');
    const metrics = await dialog.evaluate(async el=>{
        await document.fonts.ready;
        const button = el.querySelector('button');
        const style = getComputedStyle(button), box = getComputedStyle(el);
        const coarse = matchMedia('(pointer:coarse)').matches;
        return {width:innerWidth,height:innerHeight,coarse,dpr:devicePixelRatio,
            font:style.font,radius:box.borderRadius,color:style.color,background:box.backgroundColor,
            gap:getComputedStyle(el.querySelector('.rtc-actions')).gap,
            minHeight:Math.min(...[...el.querySelectorAll('button')].map(b=>b.getBoundingClientRect().height)),
            overflow:el.scrollWidth-el.clientWidth};
    });
    log('dialog',{name,...metrics});
    assert.ok(metrics.minHeight >= (metrics.coarse ? 44 : 38) && metrics.overflow<=1);
    await dialog.screenshot({path:path.join(process.env.OUT,name+'.png'),animations:'disabled',
        mask:[page.locator('.rtc-code,.rtc-verify strong')]});
}

async function setup(site, launch) {
    async function page() {
        const context = await (await launch()).newContext();
        const p = await context.newPage();
        p.setDefaultTimeout(10000);
        await p.goto(site.base + '/classic/');
        await p.waitForFunction(() => window.app?.ensureRtcTransfer);
        await p.evaluate(() => app.ensureRtcTransfer().then(() => true));
        return p;
    }
    const s = await page(), r = await page();
    await r.evaluate(async () => {
        const dir = await navigator.storage.getDirectory();
        const handle = window.fixture = await dir.getFileHandle('test.bin',{create:true});
        const initial = await handle.createWritable();
        await initial.write('original');
        await initial.close();
        window.showSaveFilePicker = async () => handle;
    });
    async function pair() {
        await s.locator('.rtc-code').waitFor();
        const code = await s.evaluate(() => RtcTransfer.code);
        assert.ok(await r.evaluate(code => RtcTransfer.receive(code),code));
        await r.locator('[data-action=save-target],[data-action=resume-file]').waitFor();
        for (const p of [s,r]) assert.ok((await p.evaluate(()=>window.onlyLocalPair())).loop);
        assert.equal(await s.innerText('.rtc-verify strong'),await r.innerText('.rtc-verify strong'));
        return code;
    }
    return {s,r,pair};
}

for (const scenario of ['resume','disconnect','wrongPrefix','corrupt']) {
    test('固定协议校验与续传 ' + scenario, () => withSite(scenario,async(site,launch)=>{
        const {s,r,pair} = await setup(site,launch);
        const dualDrop = scenario === 'disconnect' && process.env.PABU_RTC_DUAL === '1';
        const bytes = Buffer.alloc((dualDrop ? 32 : 6)*block+3,71);
        const choose = () => s.setInputFiles('#transferFileInput',{name:'test.bin',mimeType:'application/octet-stream',buffer:bytes});
        await choose();
        await pair();
        await r.click('[data-action=save-target]');
        await s.locator('[data-action=send]').waitFor();
        assert.ok(await s.evaluate(()=>!!RtcTransfer.flow.digest));
        if (scenario === 'corrupt') {
            await s.evaluate(()=>{
                const channel = RtcTransfer.dc, send = channel.send.bind(channel);
                channel.send = data => {
                    if (typeof data !== 'string') {
                        // 仅复制当前消息的有效区间，直接修改实际发送的副本。
                        const copy = ArrayBuffer.isView(data)
                            ? new Uint8Array(data.buffer,data.byteOffset,data.byteLength).slice()
                            : new Uint8Array(data.slice(0));
                        copy[0] ^= 1;
                        channel.send = send;
                        return send(copy);
                    }
                    send(data);
                };
            });
            await s.click('[data-action=send]');
        } else {
            await r.evaluate(disconnect=>{
                const rtc = RtcTransfer, credit = rtc.credit.bind(rtc);
                if (disconnect === 'secondary') rtc.flow.requestLane = true;
                rtc.credit = function(f) {
                    if (!f.saved || (disconnect === 'secondary' && !f.lane?.bytes[1])) return credit(f);
                    rtc.credit = credit;
                    if (disconnect === 'secondary') {
                        if (!f.lane?.active || !f.lane.bytes.every(n=>n>0)) throw Error('未建立双连接');
                        window.droppedSecondary = true;
                        f.lane.dc.close();
                    } else if (disconnect) rtc.dc.close();
                    else rtc.overlay.querySelector('[data-action=pause-file]').click();
                };
            },dualDrop ? 'secondary' : scenario === 'disconnect');
            await s.click('[data-action=send]');
            await r.waitForFunction(()=>!!RtcTransfer.checkpoint);
            if (dualDrop) assert.ok(await r.evaluate(()=>window.droppedSecondary && !RtcTransfer.finished));
            if (scenario === 'disconnect') await r.evaluate(()=>RtcTransfer.cancel());
            await r.waitForFunction(()=>!RtcTransfer.active);
            await r.evaluate(()=>RtcTransfer.termination);
            await s.waitForFunction(()=>!RtcTransfer.active || RtcTransfer.link?.stopped);
            await s.evaluate(()=>RtcTransfer.cancel());
            if (scenario === 'wrongPrefix') bytes[1] ^= 1;
            await choose();
            const code = await pair();
            await r.click('[data-action=resume-file]');
            await s.locator('[data-action=send]').waitFor();
            const offset = await s.evaluate(()=>RtcTransfer.flow.resume);
            assert.ok(offset >= block && offset % block === 0);
            await s.evaluate(()=>{
                const channel = RtcTransfer.dc, send = channel.send.bind(channel);
                window.sent = 0;
                channel.send = data => {
                    if (typeof data !== 'string') window.sent += data.byteLength;
                    send(data);
                };
            });
            await s.click('[data-action=send]');
            if (scenario === 'resume' || scenario === 'disconnect') {
                await finishDirect(r,code);
                await s.waitForFunction(()=>RtcTransfer.finished);
                assert.equal(await s.evaluate(()=>window.sent),bytes.length-offset);
                assert.ok(await r.evaluate(async size=>{
                    const file = await fixture.getFile();
                    return file.size === size && new Uint8Array(await file.arrayBuffer()).every(x=>x===71);
                },bytes.length));
                return;
            }
        }
        await r.waitForFunction(()=>RtcTransfer.link?.stopped);
        assert.match(await r.innerText('.rtc-status'),scenario === 'corrupt' ? /校验失败/ : /不匹配/);
        assert.equal(await r.evaluate(async()=> (await fixture.getFile()).text()),'original');
        if (scenario === 'wrongPrefix') {
            assert.equal(await r.evaluate(()=>RtcTransfer.checkpoint.offset),block);
            await r.evaluate(()=>RtcTransfer.discardCheckpoint());
        }
        await r.evaluate(()=>RtcTransfer.cancel());
        await s.evaluate(()=>RtcTransfer.cancel());
    }));
}

test('十二份文件共享一次配对，逐份核验回执和保存内容',()=>withSite('queue',async(site,launch)=>{
    const {s,r} = await setup(site,launch);
    const items = Array.from({length:12},(_,i)=>({name:'test-'+i+'.txt',mimeType:'text/plain',buffer:Buffer.from('item-'+i)}));
    let rooms=0;
    s.on('request',req=>{if (req.url().endsWith('/api/rtc/room')) rooms++;});
    await s.setInputFiles('#transferFileInput',items);
    await s.locator('.rtc-code').waitFor();
    const code=await s.evaluate(()=>RtcTransfer.code);
    assert.ok(await r.evaluate(code=>RtcTransfer.receive(code),code));
    await waitManifest(s,r);
    await r.locator('.rtc-verify strong').waitFor();
    assert.equal(await s.innerText('.rtc-verify strong'),await r.innerText('.rtc-verify strong'));
    assert.equal(await r.locator('.rtc-list li').count(),0);
    for (const page of [s,r]) {
        assert.ok((await page.evaluate(()=>window.onlyLocalPair())).loop);
        await page.evaluate(()=>{window.firstChannel=RtcTransfer.dc;});
    }
    await s.click('[data-action=manifest]');
    await r.locator('[data-action=approve]').waitFor();
    assert.equal(await r.locator('.rtc-list li').count(),items.length);
    assert.equal(await s.evaluate(()=>RtcTransfer.sentBytes),0);
    for(const page of [s,r]) for(const [width,height] of [[320,568],[390,844],[479,800],[480,800],[481,800],[768,1024],[1440,900]]) {
        await page.setViewportSize({width,height});
        assert.ok(await page.evaluate(()=>{
            const dialog=document.querySelector('.rtc-dialog');
            return dialog.scrollWidth<=dialog.clientWidth+1 &&
                [...dialog.querySelectorAll('button')].every(el=>el.getBoundingClientRect().right<=innerWidth+1);
        }),String(width));
        await captureDialog(page,(page===s?'sender':'receiver')+'-'+width);
    }
    await r.click('[data-action=approve]');
    for (let i=0;i<items.length;i++) {
        await r.locator('[data-action=save-target]').waitFor();
        for (const page of [s,r]) assert.ok(await page.evaluate(()=>window.firstChannel===RtcTransfer.dc));
        assert.equal(await r.evaluate(()=>RtcTransfer.incoming.name),items[i].name);
        await r.click('[data-action=save-target]');
        if (!i) await s.click('[data-action=send]');
        await r.waitForFunction(i=>RtcTransfer.finished || RtcTransfer.link.batch.index>i,i);
        assert.equal(await r.evaluate(async()=> (await fixture.getFile()).text()),'item-'+i);
    }
    await finishDirect(r,code);
    await s.waitForFunction(()=>RtcTransfer.finished);
    assert.equal(rooms,1);
}));

test('四个入口多选队列布局与取消',()=>withSite('layout',async(site,launch)=>{
    const browser = await launch();
    for (const route of ['/','/share','/classic/','/classic/share']) {
        const context = await browser.newContext({hasTouch:true,deviceScaleFactor:2,reducedMotion:'reduce'});
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(site.base+route);
        await page.waitForFunction(()=>window.app?.openShareWorkspace);
        await page.evaluate(()=>app.openShareWorkspace('file'));
        const trigger = page.locator('[data-panel=file] [data-file]');
        await trigger.focus();
        const input = page.locator('[data-panel=file] input[type=file]');
        assert.ok(await input.evaluate(el=>el.multiple));
        await input.setInputFiles(['长中文文档名'.repeat(12)+'.pdf','第二份.txt'].map(name=>({name,mimeType:'application/octet-stream',buffer:Buffer.from(name)})));
        await page.locator('.rtc-code').waitFor();
        assert.match(await page.innerText('.rtc-body'),/队列 1\/2/);
        for (const [width,height] of [[360,320],[320,568],[390,844],[479,800],[480,800],[481,800],[768,1024],[1440,900]]) {
            await page.setViewportSize({width,height});
            await page.locator('[data-action=cancel]').focus();
            assert.ok(await page.evaluate(async()=>{
                await document.fonts.ready;
                const dialog = document.querySelector('.rtc-dialog');
                const actions = [...dialog.querySelectorAll('button')];
                return actions.includes(document.activeElement) && dialog.scrollWidth<=dialog.clientWidth+1 &&
                    actions.every(el=>{
                        const rect = el.getBoundingClientRect();
                        return rect.left>=0 && rect.right<=innerWidth && rect.width>0 && getComputedStyle(el).visibility==='visible';
                    });
            }),route+' '+width);
            await captureDialog(page,'queue'+route.replaceAll('/','_')+'-'+width);
        }
        await page.setViewportSize({width:720,height:640});
        // 让视口变更和两倍缩放先完成布局，避免 Tab 按旧位置滚动。
        await page.evaluate(async()=>{
            document.documentElement.style.zoom='2';
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        });
        await page.keyboard.press('Tab');
        const wrapped = await page.evaluate(()=>document.activeElement.dataset.action==='copy');
        await page.keyboard.press('Shift+Tab');
        const reverse = await page.evaluate(()=>document.activeElement.dataset.action==='cancel');
        const reachable = await page.locator('[data-action=cancel]').evaluate(async el=>{
            for (let frame=0; frame<2; frame++) {
                await new Promise(requestAnimationFrame);
                const b=el.getBoundingClientRect();
                if (!el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))) return false;
            }
            return true;
        });
        await captureDialog(page,'zoom'+route.replaceAll('/','_'));
        await page.locator('[data-action=cancel]').focus();
        await page.keyboard.press('Escape');
        await page.evaluate(()=>RtcTransfer.termination);
        assert.ok(reachable && wrapped && reverse && await trigger.evaluate(el=>document.activeElement===el),route);
        assert.ok(await page.evaluate(()=>!RtcTransfer.active && !RtcTransfer.options.queue));
    }
}));

for(const late of [false,true]) test('批量暂停后重新核码，复用原文件摘要，断线后可跳过 '+(late?'等待回执':'发送中'),
    ()=>withSite(late?'latePause':'retry',async(site,launch)=>{
    const {s,r}=await setup(site,launch);
    const items=['first.bin','second.bin','third.bin'].map(name=>({name,mimeType:'application/octet-stream',buffer:Buffer.alloc((late?2:6)*block+3,71)}));
    await s.setInputFiles('#transferFileInput',items);
    for(const retry of [false,true]){
        await s.locator('.rtc-code').waitFor();
        assert.ok(await r.evaluate(code=>RtcTransfer.receive(code),await s.evaluate(()=>RtcTransfer.code)));
        await waitManifest(s,r,retry);
        await r.locator('.rtc-verify strong').waitFor();
        assert.equal(await s.innerText('.rtc-verify strong'),await r.innerText('.rtc-verify strong'));
        for(const page of [s,r]) assert.ok((await page.evaluate(()=>window.onlyLocalPair())).loop);
        await s.click('[data-action=manifest]');
        await r.click('[data-action=approve]');
        if(!retry){
            await r.click('[data-action=save-target]');
            if(late) await r.evaluate(()=>{
                // 模拟尚在途的尾部，接收端只交付前 1 MiB，暂停后旧通道的余量不再交付。
                const rtc=RtcTransfer, receive=rtc.onChannelMessage.bind(rtc);
                rtc.onChannelMessage=data=>{
                    if(rtc.receivedBytes<1024**2) receive(data);
                };
                window.restoreDelivery=()=>{rtc.onChannelMessage=receive;};
            });
            else await r.evaluate(()=>{
                const rtc=RtcTransfer, credit=rtc.credit.bind(rtc);
                rtc.credit=function(f){
                    if(!f.saved) return credit(f);
                    rtc.credit=credit;
                    rtc.overlay.querySelector('[data-action=pause-file]').click();
                };
            });
            await s.click('[data-action=send]');
            if(late){
                await s.waitForFunction(()=>RtcTransfer.flow?.phase==='receipt');
                await r.waitForFunction(()=>!!RtcTransfer.flow?.saved);
                await r.click('[data-action=pause-file]');
                await r.evaluate(()=>window.restoreDelivery());
            }
            await r.waitForFunction(()=>!!RtcTransfer.checkpoint && !RtcTransfer.active);
            await r.evaluate(()=>RtcTransfer.termination);
            if(late){
                await s.locator('[data-action=queue-retry]').waitFor();
                assert.match(await s.innerText('.rtc-status'),/接收方已暂停/);
                for(const [width,height] of [[320,568],[390,844],[768,1024],[1440,900]]){
                    await s.setViewportSize({width,height});
                    await captureDialog(s,'paused-'+width);
                }
            }
            const oldCode = await s.evaluate(()=>RtcTransfer.code);
            await s.click('[data-action=queue-retry]');
            await s.waitForFunction(old=>RtcTransfer.code && RtcTransfer.code!==old,oldCode);
            assert.equal(await s.locator('[data-action=send]').count(),0);
        } else {
            await r.click('[data-action=resume-file]');
            await s.locator('[data-action=send]').waitFor();
            assert.ok(await s.evaluate(()=>{
                const f=RtcTransfer.flow;
                return f.resume>0 && f.digest.blocks.has(f.resume);
            }));
            await s.click('[data-action=send]');
            await r.locator('[data-action=save-target]').waitFor();
            await s.waitForFunction(()=>RtcTransfer.link.batch.index===1);
            assert.equal(await r.evaluate(async()=>(await fixture.getFile()).size),items[0].buffer.length);
            await s.evaluate(()=>RtcTransfer.dc.close());
            await s.click('[data-action=queue-skip]');
            await s.locator('.rtc-code').waitFor();
            assert.equal(await s.evaluate(()=>RtcTransfer.file.name),'third.bin');
            for(const page of [s,r]) await page.evaluate(()=>{RtcTransfer.cancel();return RtcTransfer.termination;});
        }
    }
}));

test('对方未声明批量能力时逐份收取、手动换码',()=>withSite('mixed',async(site,launch)=>{
    const {s,r,pair}=await setup(site,launch);
    await r.evaluate(()=>{
        const original=window.fetch;
        window.fetch=(path,options)=>{
            if(path==='/api/rtc/join'){
                const body=JSON.parse(options.body);
                delete body.batchReady;
                options={...options,body:JSON.stringify(body)};
            }
            return original(path,options);
        };
    });
    const items=['one','two'].map(name=>({name,mimeType:'text/plain',buffer:Buffer.from(name)}));
    await s.setInputFiles('#transferFileInput',items);
    let previous;
    for(const item of items){
        const code=await pair();
        assert.notEqual(code,previous);
        previous=code;
        assert.equal(await s.evaluate(()=>!!RtcTransfer.link.batch),false);
        await r.click('[data-action=save-target]');
        await s.click('[data-action=send]');
        await finishDirect(r,code);
        await s.waitForFunction(()=>RtcTransfer.finished);
        assert.equal(await r.evaluate(async()=>(await fixture.getFile()).text()),item.name);
        if(item===items[0]) await s.click('[data-action=next-file]');
    }
}));

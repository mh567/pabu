'use strict';
const {withSite,log,finishDirect}=require('../helpers/transfer-host.cjs');
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const scenario=process.env.RTC_FAULT;
assert.equal(process.env.PABU_RTC_V2,'fixed');
assert.ok(['first','disconnect','receipt'].includes(scenario));

test('080 fixed '+scenario,()=>withSite('recovery',async(site,launch)=>{
    const browser=await launch();
    let uploads=0, closed=0;
    async function page(){
        const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true});
        const p=await context.newPage();
        p.setDefaultTimeout(18000);
        p.on('request',q=>{
            if(q.url().startsWith(site.base+'/api/file/') && q.method()!=='GET') uploads++;
        });
        p.on('response',q=>{
            if(q.request().method()==='DELETE'&&q.url().startsWith(site.base+'/api/rtc/room/')&&q.ok())closed++;
        });
        await p.goto(site.base+'/');
        await p.waitForFunction(()=>window.app?.v3 && !!window.app.ensureRtcTransfer);
        await p.evaluate(async scenario=>{
            await window.app.ensureRtcTransfer();
            const rtc=window.RtcTransfer;
            rtc.directOnly=true;
            window.hits={reads:0,ranges:[],messages:[],start:0,received:0,result:0};
            if(scenario!=='receipt') return;
            const original=window.fetch;
            window.fetch=async function(url,options){
                const response=await original.call(this,url,options);
                if(url==='/api/rtc/result') window.hits.result++;
                if(url==='/api/rtc/send' && response.ok){
                    const {message}=JSON.parse(options.body);
                    if(message.event==='start' && ++window.hits.start===1){
                        await response.text();
                        if(window.hits.reads) throw Error('early read');
                        throw Error('lost start reply');
                    }
                    if(message.event==='received'){
                        window.hits.received++;
                        await response.text();
                        throw Error('lost receipt reply');
                    }
                }
                if(url==='/api/rtc/poll' && response.ok){
                    const data=await response.clone().json();
                    if(data.messages.some(m=>m.event==='start'))await new Promise(resolve=>setTimeout(resolve,350));
                }
                return response;
            };
        },scenario);
        return p;
    }
    const s=await page(),r=await page();
    const code=await s.evaluate(async()=>{
        const file=new File([new Uint8Array(65537).fill(42)],'fixture.bin');
        const slice=file.slice.bind(file);
        file.slice=(...args)=>{
            window.hits.reads++;
            window.hits.ranges.push(args);
            return slice(...args);
        };
        await window.app.shareFile(file);
        return window.RtcTransfer.code;
    });
    const pair=async code=>{
        assert.ok(await r.evaluate(code=>window.RtcTransfer.receive(code),code));
        await r.locator('[data-action=download]').waitFor();
        assert.equal(await s.evaluate(()=>window.RtcTransfer.sentBytes),0);
        assert.equal(await s.locator('[data-action=send]').count(),0);
        assert.ok(await s.innerText('.rtc-verify strong')===await r.innerText('.rtc-verify strong'));
        for(const p of [s,r]){
            assert.ok(await p.evaluate(()=>window.RtcTransfer.link.strict));
            assert.ok((await p.evaluate(()=>window.onlyLocalPair())).loop);
        }
        await r.tap('[data-action=download]');
        await s.locator('[data-action=send]').waitFor();
    };
    await pair(code);
    if(scenario!=='receipt'){
        if(scenario==='first'){
            await s.evaluate(()=>{
                const dc=window.RtcTransfer.dc;
                const send=dc.send.bind(dc);
                dc.send=value=>{
                    if(typeof value!=='string')throw Error('synthetic first chunk');
                    send(value);
                };
            });
            await s.tap('[data-action=send]');
        }else await s.evaluate(()=>window.RtcTransfer.dc.close());
        await s.tap('[data-action=retry-direct]');
        await s.locator('.rtc-code').waitFor();
        await r.waitForFunction(()=>!window.RtcTransfer.active);
        assert.equal(closed,1);
        const next=await s.evaluate(()=>window.RtcTransfer.code);
        assert.ok(next && next!==code);
        await pair(next);
    }
    const current=await r.evaluate(()=>window.RtcTransfer.code);
    if(scenario==='receipt')await s.evaluate(()=>{
        const dc=window.RtcTransfer.dc,send=dc.send.bind(dc);
        dc.send=data=>{
            send(data);
            if(typeof data!=='string')window.hits.messages.push(data.byteLength);
        };
    });
    const [download]=await Promise.all([r.waitForEvent('download'),s.tap('[data-action=send]')]);
    const file=process.env.OUT+'/saved.bin';
    await download.saveAs(file);
    assert.ok(fs.readFileSync(file).equals(Buffer.alloc(65537,42)));
    await s.waitForFunction(()=>window.RtcTransfer.finished);
    await finishDirect(r,current);
    if(scenario==='receipt'){
        const left=await s.evaluate(()=>window.hits), right=await r.evaluate(()=>window.hits);
        assert.equal(left.start,2);
        // 首片单读，随后两片可以合读。重试登记不得重复读取或重复发送。
        assert.equal(left.reads,left.ranges.length);
        assert.ok(left.reads===4 || left.reads===5);
        let end=0;
        for(const [start,stop] of left.ranges){
            assert.equal(start,end);
            assert.ok(stop>start && stop-start<=32768);
            end=stop;
        }
        assert.equal(end,65537);
        assert.deepEqual(left.messages,[16384,16384,16384,16384,1]);
        assert.equal(right.received,2);
        assert.equal(right.result,1);
        log('replayed',{left,right});
    }
    assert.equal(uploads,0);
    log('verified',{scenario,closed,uploads,bytes:65537});
}));

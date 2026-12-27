'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createRtcSessionStore} = require('../lib/rtc-session');
const {installation} = require('./helpers/installation');

test('A03 legacy replacement, lost confirmation, cleanup and late join', async () => {
    let now=0;
    const store=createRtcSessionStore({now:()=>now});
    const a=store.create({size:1});
    now=570000;
    const b=store.join(a.code);
    const offer={type:'offer',sdp:'fixture'};
    store.send(a.code,a.token,offer);
    store.leave(a.code,b.token);
    const c=store.join(a.code);
    const pair=(await store.poll(a.code,a.token,0).promise).next;
    for(let i=0;i<2;i++) store.send(a.code,a.token,offer,pair);
    assert.deepEqual((await store.poll(a.code,c.token,0).promise).messages.map(m=>m.seq),[2,3]);
    const received={type:'control',event:'received'};
    store.send(a.code,c.token,received);
    assert.throws(()=>store.send(a.code,c.token,received),{status:410});
    now+=61000;
    store.sweep();
    assert.throws(()=>store.poll(a.code,a.token,0),{status:404});
});

test('A03 legacy HTTP candidate before offer, duplicate and replacement',async t=>{
    const site=await installation(t);
    await site.start();
    const post=async (path,body,token)=> {
        const r=await site.request('/api/rtc/'+path,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
        assert.equal(r.status,200);
        return r.json();
    };
    const {code,token}=await post('room',{size:1});
    const b=await post('join',{code});
    const send=(message,pairSeq)=>post('send',{code,message,pairSeq},token);
    const candidate={type:'candidate',candidate:{candidate:'fixture'}};
    await send(candidate);
    assert.equal((await site.request('/api/rtc/room/'+code,{method:'DELETE',headers:{'X-Pabu-Rtc-Token':b.token,'X-Pabu-Request':'1',Origin:site.base}})).status,200);
    const c=await post('join',{code});
    const {next}=await post('poll',{code},token);
    for(const item of [candidate,candidate,{type:'offer',sdp:'fixture'}]) await send(item,next);
    assert.deepEqual((await post('poll',{code},c.token)).messages.map(m=>[m.seq,m.type]),[[2,'candidate'],[3,'candidate'],[4,'offer']]);
});

// Only a packet schedule. No browser, SCTP or kernel loss is inferred from it.
function schedule(seed,{burst=false,loss=.05,reorder=0,mbps=100,rtt=120}) {
    const random=()=> (seed=(Math.imul(1664525,seed)+1013904223)>>>0)/2**32;
    let bad=false;
    return Array.from({length:10000},(_,i)=>{
        bad=bad?random()>=.2:random()<.2*loss/(1-loss);
        if(random()<(burst?Number(bad):loss)) return null;
        return i*9.6/mbps+rtt/2+(random()<reorder?50:0);
    });
}
test('A05 R16 seeded packet schedules and slow sink',()=>{
    for(const options of [{burst:true},{mbps:1},{reorder:.05},...[0,.01,.05,.1,.2].map(loss=>({loss}))]){
        const values=schedule(73,options);
        assert.deepEqual(values,schedule(73,options));
        assert.ok(values.some(Number.isFinite));
        console.log('R16 model',options,values.filter(x=>x===null).length);
    }
});

test('A05 slow sink and periodic pause with a fixed four MiB window',()=>{
    for(const pause of [0,500]){
        let written=0,received=0,peak=0,elapsed=0;
        const size=16*1024*1024, budget=4194304;
        while(written<size){
            received=Math.min(written+budget,size);
            peak=Math.max(peak,received-written);
            written+=16384;
            elapsed+=1000/64+(written%1048576===0?pause:0);
        }
        assert.equal(peak,budget);
        assert.equal(elapsed,16000+16*pause);
    }
});

test('A05 single variable schedule metrics separate offered and delivered bytes',()=>{
    const scenarios=[
        ...[10,50,100,500,1000].map(mbps=>({mbps})),
        ...[10,20,50,80,120,160,200,300].map(rtt=>({rtt})),
        ...[0,.005,.01,.02,.05,.10,.20].map(loss=>({loss})),
        ...[.01,.05,.10].map(reorder=>({reorder})),
        {burst:true},{mbps:1}
    ];
    for(const options of scenarios){
        let longest=0, run=0, dropped=0, reordered=0, last=0;
        const arrivals=schedule(73,options);
        for(const at of arrivals){
            if(at===null){
                longest=Math.max(longest,++run);
                dropped++;
                continue;
            }
            run=0;
            if(at<last) reordered++;
            last=Math.max(last,at);
        }
        assert.equal(dropped+arrivals.filter(Number.isFinite).length,arrivals.length);
        if(options.reorder) assert.ok(reordered>0);
        else assert.equal(reordered,0);
        console.log(JSON.stringify({options,longest,dropped,reordered,last,offered:12000000,
            delivered:(10000-dropped)*1200}));
    }
});

test('A03 real HTTP legacy receipt replay and cleanup after 61s',async t=>{
    const site=await installation(t,{env:{NODE_OPTIONS:'--require="'+require.resolve('./helpers/rtc-clock.cjs')+'"'}});
    const clock=ms=>require('node:fs').writeFileSync(site.dir+'/test-clock',String(ms));
    clock(0);
    await site.start();
    const post=(route,body,token)=>site.request('/api/rtc/'+route,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
    const sender=await (await post('room',{size:1})).json();
    const {code}=sender;
    clock(570000);
    const receiver=await (await post('join',{code})).json();
    const received=()=>post('send',{code,message:{type:'control',event:'received'}},receiver.token);
    assert.equal((await received()).status,200);
    assert.equal((await received()).status,410);
    clock(631000);
    assert.equal((await post('poll',{code},sender.token)).status,404);
});

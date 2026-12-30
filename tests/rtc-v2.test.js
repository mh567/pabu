'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {createRtcSessionStore}=require('../lib/rtc-session');
const {installation}=require('./helpers/installation');
const caps=['signal2','credit1','receipt1'];
const transferId='0123456789abcdef0123456789abcdef';
const offer={type:'offer',sdp:'v=0'};
const candidate={type:'candidate',candidate:{candidate:'candidate:fixture'}};
const start={type:'control',event:'start',transferId,mode:'disk'};
const received={type:'control',event:'received',transferId,outcome:'disk_closed'};
function pair(options={}){
    const s=createRtcSessionStore({caps,...options});
    const a=s.create({size:1,caps});
    const b=s.join(a.code,{caps});
    const ref={code:a.code,pairSeq:1,generation:0,transferId};
    const send=(message,tx,who=a)=>s.send(a.code,who.token,message,1,{...ref,tx});
    return {s,a,b,ref,send};
}
test('R01 R02 pair binding, order, replay, replacement',async()=>{
    const {s,a,b,send}=pair();
    assert.deepEqual(b.caps,caps);
    assert.equal(b.receiverBaseSeq,0);
    assert.throws(()=>send(candidate,2),{expectedTx:1});
    assert.equal(send(offer,1).acceptedThrough,1);
    for(let i=0;i<2;i++)assert.equal(send(candidate,2).acceptedThrough,2);
    assert.throws(()=>send({...candidate,candidate:{candidate:''}},2),{status:409});
    assert.equal((await s.poll(a.code,b.token,0).promise).messages.length,2);
    s.leave(a.code,b.token);
    const next=s.join(a.code,{caps});
    assert.equal(next.receiverBaseSeq,2);
    assert.throws(()=>send(candidate,3),{status:409});
    assert.throws(()=>s.poll(a.code,b.token,0),{status:403});
});
test('R09 strict and mixed versions',()=>{
    const s=createRtcSessionStore({caps});
    const a=s.create({size:1,caps,policy:'direct-only'});
    assert.throws(()=>s.join(a.code),{status:409});
    const b=s.join(a.code,{caps:['signal2','receipt1']});
    assert.deepEqual(b.caps,['signal2']);
    assert.equal(b.policy,'direct-only');
    const relay='candidate:1 1 udp 1 127.0.0.1 9 typ relay';
    const post=(m,tx)=>s.send(a.code,a.token,m,1,{generation:0,tx});
    assert.throws(()=>post({type:'offer',sdp:'a='+relay},1),{status:409});
    post(offer,1);
    assert.throws(()=>post({type:'candidate',candidate:{candidate:relay}},2),{status:409});
    assert.throws(()=>s.create({size:1,policy:'direct-only'}),{status:409});
    assert.equal(s.join(s.create({size:1,caps}).code).caps,undefined);
});
test('R03 R07 R08 result retained across sweep, reuse and conflict',()=>{
    let now=0;
    const {s,a,b,ref,send}=pair({now:()=>now,newCode:()=>'12345'});
    assert.throws(()=>send(received,undefined,b),{status:409});
    send(start);send(start);
    assert.equal(s.result(ref,a.token).state,'pending');
    assert.throws(()=>send(received),{status:400});
    send(received,undefined,b);
    for(const seconds of [61,119,121,179]){
        now=seconds*1000;s.sweep();
        if(seconds===61)s.create({size:1});
        assert.equal(s.result(ref,a.token).outcome,'disk_closed');
        assert.equal(send(received,undefined,b).closed,true);
        assert.throws(()=>send({...received,outcome:'download_requested'},undefined,b),{status:409});
    }
    now=180000;
    assert.equal(s.result(ref,a.token).state,'unknown');
    now=181000;
    assert.equal(s.result(ref,b.token).state,'unknown');
    assert.equal(createRtcSessionStore({caps}).result(ref,a.token).state,'unknown');
});
test('R02 limits, cancellation wins',()=>{
    const {s,a,b,send,ref}=pair();
    assert.throws(()=>send({...offer,sdp:'x'.repeat(65537)},1),{status:413});
    send({...offer,sdp:'x'.repeat(65536)},1);
    assert.throws(()=>send({type:'candidate',candidate:{candidate:'x'.repeat(4096)}},2),{status:413});
    send(start);
    send({type:'control',event:'cancel'});
    assert.throws(()=>send(received,undefined,b));
    assert.equal(s.result(ref,a.token).reason,'cancelled');
    assert.equal(s.result(ref,a.token).outcome,undefined);
});
test('B07 isolated HTTP v2 config, gap, start, terminal, cleanup', async t=>{
    const app=await installation(t,{env:{PABU_RTC_V2:'fixed',NODE_OPTIONS:'--require="'+require.resolve('./helpers/rtc-clock.cjs')+'"',
        PABU_RTC_ICE_SERVERS:'["stun:127.0.0.1:9","turn:127.0.0.1:9"]',PABU_RTC_TURN_SECRET:'fixture'}});
    const clock=ms=>fs.writeFileSync(app.dir+'/test-clock',String(ms));
    clock(0);await app.start();
    const call=async(route,body,token,status=200)=>{
        const r=await app.request('/api/rtc/'+route,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
        assert.equal(r.status,status,route);
        if(status===200)assert.equal(r.headers.get('cache-control'),'no-store');
        return r.json();
    };
    const config=await call('config?v=2');
    assert.deepEqual(config.caps,caps);
    assert.equal(config.iceServers.length,1);
    const a=await call('room',{size:1,caps});
    const {code}=a;
    clock(570000);
    const b=await call('join',{code,caps});
    const ref={code,pairSeq:b.pairSeq,generation:0,transferId};
    assert.equal((await call('ice',ref,a.token)).turnTtlMs,600000);
    await call('ice',{...ref,generation:1},b.token,409);
    const post=(message,tx,token=a.token,status)=>call('send',{...ref,message,tx},token,status);
    assert.equal((await post(candidate,2,a.token,409)).expectedTx,1);
    await post(offer,1);await post(offer,1);
    await post(start);await post(start);
    assert.equal((await call('poll',{code,after:0},b.token)).messages.length,2);
    await post(received,undefined,b.token);
    for(const seconds of [61,119,121,179,180,181]){
        clock(570000+seconds*1000);
        const result=await call('result',ref,a.token);
        assert.equal(result.state,seconds<180?'finished':'unknown');
        if(seconds<180) await post(received,undefined,b.token);
    }
});

test('R02 queue count and byte ceilings reject overflowing tx before acknowledgement',async()=>{
    for(const bytes of [false,true]){
        const {s,a,b,send}=pair();
        send(offer,1);
        let count=1;
        const ice=bytes?{type:'candidate',candidate:{candidate:'x'.repeat(3900)}}:candidate;
        while(count<=400){
            try{ send(ice,count+1);count++; }
            catch(e){assert.equal(e.code,'overflow');break;}
        }
        assert.ok(bytes?count<70:count===400);
        const data=await s.poll(a.code,b.token,0).promise;
        assert.equal(data.state,'closed');
        assert.equal(data.messages.at(-1).event,'overflow');
        assert.equal(data.messages.length,count+1);
        assert.ok(data.messages.slice(0,-1).reduce((n,m)=>n+m.size,0)<=262144);
    }
});

test('B07 both mixed directions use legacy, signal2 alone accepts legacy receipt',async t=>{
    const app=await installation(t,{env:{PABU_RTC_V2:'fixed'}});
    await app.start();
    const post=async(path,body,token)=>{
        const r=await app.request('/api/rtc/'+path,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
        assert.equal(r.status,200);
        return r.json();
    };
    for(const [left,right] of [[caps,[]],[[],caps],[caps,['signal2']]]){
        const a=await post('room',{size:1,caps:left});
        const {code}=a;
        const b=await post('join',{code,caps:right});
        const {messages:[event]}=await post('poll',{code},a.token);
        assert.deepEqual(event.caps,b.caps);
        const v2=left.length && right.length;
        assert.deepEqual(event.caps,v2?['signal2']:undefined);
        const ref=v2?{code,pairSeq:b.pairSeq,generation:0}:{code};
        await post('send',{...ref,tx:1,message:offer},a.token);
        assert.equal((await post('poll',{code},b.token)).messages[0].sdp,offer.sdp);
        assert.equal((await post('send',{...ref,message:{type:'control',event:'received'}},b.token)).closed,true);
    }
});

test('R07 R08 concurrent HTTP cancellation, completion and replay bind one terminal',async t=>{
    const site=await installation(t,{env:{PABU_RTC_V2:'fixed',PABU_RTC_POLL_TIMEOUT:'50'}});
    await site.start();
    const post=(route,body,token)=>site.request('/api/rtc/'+route,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
    for(const size of [0,268435457]){
        assert.equal((await post('room',{size,caps})).status,size?413:400);
    }
    for(const reverse of [false,true]){
        const a=await (await post('room',{size:268435456,caps})).json();
        const {code}=a;
        const b=await (await post('join',{code,caps})).json();
        const ref={code,pairSeq:b.pairSeq,transferId,generation:0};
        assert.equal((await post('send',{...ref,message:start},a.token)).status,200);
        const finish=()=>post('send',{...ref,message:received},b.token);
        const cancel=()=>post('send',{...ref,message:{type:'control',event:'cancel'}},a.token);
        const replies=await Promise.all(reverse?[finish(),cancel()]:[cancel(),finish()]);
        assert.equal(replies.filter(r=>r.ok).length,1);
        const check=async(token,fields=ref)=>(await post('result',fields,token)).json();
        const result=await check(a.token);
        assert.equal(result.state,'finished');
        assert.deepEqual(await check(b.token),result);
        assert.equal((await check(b.token,{...ref,pairSeq:b.pairSeq+1})).state,'unknown');
        assert.equal((await check('fixture')).state,'unknown');
        assert.equal((await finish()).ok,result.reason==='received');
        assert.equal(result.outcome,result.reason==='received'?'disk_closed':undefined);
        const poll=await (await post('poll',{code,after:1},a.token)).json();
        assert.equal(poll.messages.length,1);
        assert.equal(poll.messages[0].event,result.reason);
    }
});

test('B01 R11 observer neither acknowledges departure nor replaces the main consumer',async()=>{
    const {s,a,b}=pair({limits:{pollTimeoutMs:500}});
    const main=s.poll(a.code,a.token,1);
    const watch=s.poll(a.code,a.token,1,true);
    assert.throws(()=>s.poll(a.code,a.token,1,true),{status:409});
    s.leave(a.code,b.token);
    const replacement=s.join(a.code,{caps});
    for(const read of [main,watch]) assert.equal((await read.promise).messages[0]?.event,'peer-left');
    const peek=await s.poll(a.code,a.token,2,true).promise;
    assert.deepEqual(peek.messages.map(m=>m.event),['peer-joined']);
    const replay=await s.poll(a.code,a.token,1).promise;
    assert.deepEqual(replay.messages.map(m=>m.event),['peer-left','peer-joined']);
    assert.equal(replay.next,replacement.pairSeq);
});

test('R11 observer HTTP preserves peer-left for the next consuming poll',async t=>{
    const app=await installation(t,{env:{PABU_RTC_V2:'fixed'}});
    await app.start();
    const post=async(path,body,token)=>{
        const r=await app.request('/api/rtc/'+path,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
        assert.equal(r.status,200);
        return r.json();
    };
    for(const enabled of [[],caps]){
        const a=await post('room',{size:1,caps:enabled});
        const {code}=a;
        const b=await post('join',{code,caps:enabled});
        const left=await app.request('/api/rtc/room/'+code,{method:'DELETE',
            headers:{'X-Pabu-Rtc-Token':b.token,Origin:app.base,'X-Pabu-Request':'1'}});
        assert.equal(left.status,200);
        await post('join',{code,caps:enabled});
        const peek=await post('poll',{code,after:2,observe:true},a.token);
        assert.deepEqual(peek.messages.map(m=>m.event),['peer-joined']);
        const main=await post('poll',{code,after:1},a.token);
        assert.deepEqual(main.messages.map(m=>m.event),['peer-left','peer-joined']);
    }
});

test('C07 capability drain preserves live rooms and results until restart',async t=>{
    const env={PABU_RTC_V2:'fixed'};
    const app=await installation(t,{env});
    await app.start();
    const call=async(route,body,token,status=200)=>{
        const reply=await app.request('/api/rtc/'+route,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
        assert.equal(reply.status,status,route);
        return reply.json();
    };
    const live=await call('room',{size:1,caps});
    const a=await call('room',{size:1,caps});
    const b=await call('join',{code:a.code,caps});
    const ref={code:a.code,pairSeq:b.pairSeq,generation:0,transferId};
    await call('send',{...ref,message:start},a.token);
    await call('send',{...ref,message:received},b.token);
    const waiting=await call('room',{size:1,caps});
    const peer=await call('join',{code:live.code,caps});
    const active={code:live.code,pairSeq:peer.pairSeq,generation:0,transferId};
    await call('send',{...active,message:start},live.token);
    fs.writeFileSync(app.dir+'/.rtc-v2-disabled','');
    assert.equal((await call('config?v=2')).caps,undefined);
    await call('join',{code:waiting.code,caps,policy:'direct-only'},null,409);
    assert.equal((await call('join',{code:waiting.code,caps})).caps,undefined);
    const next=await call('room',{size:1,caps});
    assert.equal((await call('join',{code:next.code,caps})).caps,undefined);
    assert.equal((await call('result',ref,a.token)).outcome,'disk_closed');
    await call('send',{...active,message:received},peer.token);
    assert.equal((await call('result',active,live.token)).outcome,'disk_closed');
    fs.unlinkSync(app.dir+'/.rtc-v2-disabled');
    env.PABU_RTC_V2='signal2';
    assert.deepEqual((await call('config?v=2')).caps,caps);
    assert.equal((await call('result',ref,a.token)).outcome,'disk_closed');
    await app.stop();
    await app.start();
    assert.deepEqual((await call('config?v=2')).caps,['signal2']);
    await call('poll',{code:live.code,after:0},live.token,404);
    assert.equal((await call('result',ref,a.token)).state,'unknown');
    await app.stop();
    env.PABU_RTC_V2='';
    await app.start();
    assert.equal((await call('config?v=2')).caps,undefined);
});

test('F01 固定协议已登记直连不可再准备或送码',async()=>{
    const {s,a,b,send,ref}=pair();
    send(start);send(start);
    for(const event of ['relay-pending','relay']){
        assert.throws(()=>send({type:'control',event,code:'lake-317'}),{status:409});
    }
    assert.deepEqual((await s.poll(a.code,b.token,0).promise).messages.map(m=>m.event),['start']);
    send(received,undefined,b);
    assert.equal(s.result(ref,a.token).outcome,'disk_closed');
});
test('F01 固定协议中转只送一次且迟到 start 被拒',async()=>{
    const {s,a,b,send}=pair();
    const pending={type:'control',event:'relay-pending'};
    const relay={type:'control',event:'relay',code:'lake-317'};
    send(pending);
    assert.throws(()=>send(start),{status:409});
    send(pending);send(relay);
    for(const m of [relay,{...relay,code:'lake-318'},pending,start])assert.throws(()=>send(m),{status:409});
    assert.deepEqual((await s.poll(a.code,b.token,0).promise).messages.map(m=>m.event),['relay-pending','relay']);
    s.leave(a.code,b.token);
    const next=s.join(a.code,{caps});
    assert.equal(s.send(a.code,a.token,start,next.pairSeq,{generation:0}).closed,false);
});

test('F01 HTTP 暂不交还首个响应，第二条路径冲突且不入队',async t=>{
    const site=await installation(t,{env:{PABU_RTC_V2:'fixed'}});
    await site.start();
    const request=(route,body,token)=>site.request('/api/rtc/'+route,{body,headers:token?{'X-Pabu-Rtc-Token':token}:{}});
    for(const direct of [true,false]){
        const a=await (await request('room',{size:1,caps})).json();
        const b=await (await request('join',{code:a.code,caps})).json();
        const ref={code:a.code,generation:0,pairSeq:b.pairSeq};
        const send=message=>request('send',{...ref,message},a.token);
        const relay={type:'control',event:'relay-pending'};
        const first=await send(direct?start:relay);
        const conflict=await send(direct?relay:start);
        assert.equal(conflict.status,409);
        assert.equal((await conflict.json()).code,'transfer_changed');
        assert.equal(first.status,200);
        assert.equal((await first.json()).closed,false);
        const poll=await request('poll',{code:a.code,after:0},b.token);
        assert.deepEqual((await poll.json()).messages.map(m=>m.event),[direct?'start':'relay-pending']);
        assert.equal((await send({type:'control',event:'cancel'})).status,200);
        assert.equal((await send(direct?relay:start)).status,410);
    }
});

for(const configured of [43000,20000,400]){
    test('P2-01 观察等待封顶且主轮询保持配置 '+configured,async t=>{
        t.mock.timers.enable({apis:['setTimeout']});
        const {s,a,b,send}=pair({limits:{pollTimeoutMs:configured}});
        send({type:'control',event:'relay-pending'});
        send({type:'control',event:'relay',code:'tiger-123'});
        const delivery=await s.poll(a.code,b.token,0).promise;
        assert.deepEqual(delivery.messages.map(m=>m.event),['relay-pending','relay']);
        const main=s.poll(a.code,a.token,1);
        let mainDone=false;
        main.promise.then(()=>{mainDone=true;});
        const budget=Math.min(configured,20000);
        for(const stage of ['送码','清房']){
            let observed;
            const watch=s.poll(a.code,a.token,1,true);
            watch.promise.then(v=>{observed=v;});
            t.mock.timers.tick(budget-1);
            await Promise.resolve();
            assert.equal(observed,undefined);
            t.mock.timers.tick(1);
            await Promise.resolve();
            assert.equal(observed?.state,'paired',stage);
            assert.equal(observed.next,1);
            assert.deepEqual(observed.messages,[]);
            assert.equal(mainDone,configured<=budget);
        }
        if(configured>budget){
            t.mock.timers.tick(configured-2*budget-1);
            await Promise.resolve();
            assert.equal(mainDone,false);
            t.mock.timers.tick(1);
            await Promise.resolve();
            assert.equal(mainDone,true);
        }
    });
}

test('大文件仅允许双方明确协商落盘，拒绝后仍可重新加入', async t => {
    const app = await installation(t, {env:{PABU_RTC_V2:'fixed', PABU_RTC_MAX_FILE:'268435456',
        PABU_RTC_MAX_DISK_FILE:String(10 * 1024 ** 3)}});
    await app.start();
    const config = await (await app.request('/api/rtc/config?v=2')).json();
    assert.equal(config.maxDiskBytes, 10 * 1024 ** 3);
    assert.equal(config.relayMaxBytes, 64 * 1024 ** 2);
    const room = body => app.request('/api/rtc/room', {body});
    const size = config.maxDiskBytes;
    assert.equal((await room({caps,size})).status, 413);
    assert.equal((await room({size,diskOnly:true})).status, 413);
    assert.equal((await room({caps,size:size+1,diskOnly:true})).status, 413);
    const {code} = await (await room({caps,size,diskOnly:true})).json();
    assert.ok(code);
    const join = body => app.request('/api/rtc/join', {body:{code,...body}});
    for (const old of [{caps},{diskReady:true}]) {
        const rejection = await join(old);
        assert.equal(rejection.status,409);
        assert.equal((await rejection.json()).code,'disk_required');
    }
    const paired = await join({caps,diskReady:true});
    assert.equal(paired.status,200);
    assert.equal((await paired.json()).room.size,size);
});

test('批量协商按双方能力降级，逐项约束磁盘、序号和回执',async()=>{
    const s=createRtcSessionStore({caps,limits:{maxFileBytes:2,maxDiskBytes:4}});
    for(const batchSizes of [[1],[2,1],[1,0],[1,5],Array(101).fill(1)])
        assert.throws(()=>s.create({size:1,caps,batchSizes}),{status:400});
    const create=()=>s.create({size:1,caps,batchSizes:[1,3]});
    const legacy=create();
    assert.equal(s.join(legacy.code,{caps}).batchSizes,undefined);
    const a=create();
    for (const diskReady of [undefined,false,'false'])
        assert.throws(()=>s.join(a.code,{caps,batchReady:true,diskReady}),{status:409});
    const b=s.join(a.code,{caps,batchReady:true,diskReady:true});
    assert.deepEqual(b.batchSizes,[1,3]);
    const send=(msg,who=a)=>s.send(a.code,who.token,msg,1,{generation:0});
    assert.throws(()=>send({...start,index:1}),{status:409});
    send({...start,index:0});
    for(let i=0;i<2;i++) assert.equal(send(received,b).closed,false);
    const events=(await s.poll(a.code,a.token,0).promise).messages;
    assert.deepEqual(events.filter(m=>m.event==='file-received').map(m=>m.index),[0]);
    assert.throws(()=>send({...start,index:1}),{status:409});
    const last={...start,index:1,transferId:'a'.repeat(32)};
    assert.throws(()=>send({...last,mode:'download'}),{status:409});
    send(last);
    assert.equal(send(received,b).closed,false);
    assert.equal(send({...received,transferId:last.transferId},b).closed,true);
    const room=create();
    const peer=s.join(room.code,{caps,batchReady:true,diskReady:true});
    s.leave(room.code,peer.token);
    assert.throws(()=>s.join(room.code,{caps}),{status:410});
});

test('暂停仅接受当前接收方的匹配磁盘传输，普通取消不标记暂停',()=>{
    const pause={type:'control',event:'cancel',pausedTransferId:transferId};
    for(const mode of ['disk','download']){
        const {s,a,b,ref,send}=pair();
        send({...start,mode});
        assert.throws(()=>send(pause),{status:409});
        assert.throws(()=>send({...pause,pausedTransferId:'x'.repeat(32)},undefined,b),{status:409});
        if(mode==='download') assert.throws(()=>send(pause,undefined,b),{status:409});
        assert.equal(s.result(ref,a.token).state,'pending');
        send({type:'control',event:'cancel'},undefined,b);
        assert.deepEqual(s.result(ref,a.token),{state:'finished',reason:'cancelled'});
    }
});

test('双连接显式开关只在 fixed 的新版配置中生效',async t=>{
    for(const [mode,value,enabled] of [['fixed','1',true],['fixed','0',false],['signal2','1',false]]) {
        const app=await installation(t,{env:{PABU_RTC_V2:mode,PABU_RTC_DUAL:value}});
        await app.start();
        const config=await (await app.request('/api/rtc/config?v=2')).json();
        assert.equal(config.dual===true,enabled);
        assert.equal((await (await app.request('/api/rtc/config')).json()).dual,undefined);
    }
});

test('未配置时默认 fixed 和自适应双连接，兼容旧端和显式回退',async t=>{
    for(const [protocol,dual,expected,enabled] of [
        [undefined,undefined,caps,true],['fixed',undefined,caps,true],
        [undefined,'0',caps,false],[undefined,'',caps,false],['fixed','invalid',caps,false],
        ['signal2',undefined,['signal2'],false],['0','1',undefined,false],
        ['',undefined,undefined,false],['invalid','1',undefined,false]
    ]) {
        const app=await installation(t,{env:{PABU_RTC_V2:protocol,PABU_RTC_DUAL:dual}});
        await app.start();
        const config=async suffix=>(await (await app.request('/api/rtc/config'+suffix)).json());
        const current=await config('?v=2');
        assert.deepEqual(current.caps,expected);
        assert.equal(current.dual,enabled?true:undefined);
        assert.equal(current.maxDiskBytes!==undefined,expected===caps);
        const legacy=await config('');
        assert.equal(legacy.caps,undefined);
        assert.equal(legacy.dual,undefined);
        if(enabled) {
            fs.writeFileSync(app.dir+'/.rtc-v2-disabled','');
            const stopped=await config('?v=2');
            assert.equal(stopped.caps,undefined);
            assert.equal(stopped.dual,undefined);
        }
        await app.stop();
    }
});

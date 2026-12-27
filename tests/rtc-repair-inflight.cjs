'use strict';
// 由 rtc-http.test.js 纳入常规回归，也可独立诊断。运行 node --test tests/rtc-repair-inflight.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const vm = require('node:vm');
const { installation } = require('./helpers/installation');
const source = fs.readFileSync(require.resolve('../public/rtc-transfer.js'), 'utf8');

function endpoint(mode, peer, code, base) {
    const window = { addEventListener() {} };
    const offers = [], candidates = [], states = [];
    class Peer {
        async setRemoteDescription({sdp}) { offers.push(sdp); }
        async addIceCandidate(ice) { candidates.push(ice.candidate); }
        async createAnswer() { return { type:'answer', sdp:'synthetic-answer' }; }
        async setLocalDescription(answer) { this.localDescription = answer; }
        close() {}
    }
    vm.runInNewContext(source, {
        window, document:{addEventListener(){}}, RTCPeerConnection:Peer, AbortController, performance,
        clearTimeout,setTimeout,console,fetch:(path,opts)=>fetch(base+path,{...opts,headers:{...opts.headers,Origin:base}})
    });
    const c = Object.assign(window.RtcTransfer,{
        mode, token:peer.token, code, active:true, config:{}, startIceTimer(){},
        paint(view){states.push(view.status);}
    });
    return {c,offers,candidates,states};
}

const cases = {
    offer: {type:'offer',sdp:'offer-A'},
    candidate: {type:'candidate',candidate:{candidate:'candidate-A'}},
    start: {type:'control',event:'start'},
    'relay-pending': {type:'control',event:'relay-pending'}
};
for (const bound of [false,true]) for (const [name,message] of Object.entries(cases)) {
    test((bound?'绑定代次 ':'')+'隔离 HTTP 换人后拒绝在途旧信令 '+name, {timeout:10000}, async t=>{
        const app=await installation(t,{env:{PABU_RTC_POLL_TIMEOUT:'40'}});
        await app.start();
        const sender=await (await app.request('/api/rtc/room',{body:{size:1,name:'synthetic'}})).json();
        const {code}=sender;
        const join=async()=> (await app.request('/api/rtc/join',{body:{code}})).json();
        const headers=peer=>({'X-Pabu-Rtc-Token':peer.token});
        const poll=async(peer,after=0)=>(await app.request('/api/rtc/poll',{headers:headers(peer),body:{code,after}})).json();
        const first=await join();
        assert.equal(first.role,'receiver');
        const initial=await poll(sender);
        assert.equal(initial.messages[0].event,'peer-joined');

        // 回环转发器收齐客户端完整请求再暂停。由它独立送往真实服务端，原客户端取消也无法撤回。
        const arrived=Promise.withResolvers(),release=Promise.withResolvers(),delivered=Promise.withResolvers();
        const proxy=http.createServer(async(req,res)=>{
            try {
                let body='';
                for await (const chunk of req) body+=chunk;
                arrived.resolve(JSON.parse(body));
                await release.promise;
                const result=await app.request('/api/rtc/send',{body:JSON.parse(body),
                    headers:{'X-Pabu-Rtc-Token':req.headers['x-pabu-rtc-token']}});
                const text=await result.text();
                delivered.resolve(result.status);
                res.writeHead(result.status,{'Content-Type':'application/json'}).end(text);
            } catch(error) {
                delivered.reject(error);
                res.destroy();
            }
        });
        await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
        t.after(()=>{release.resolve();proxy.close();proxy.closeAllConnections();});
        const left=endpoint('send',sender,code,'http://127.0.0.1:'+proxy.address().port);
        if(bound){
            left.c.startOffer=async()=>{};
            await left.c.handleSignal(initial.messages[0]);
        }
        const old=left.c.sendSignal(message);
        assert.deepEqual(await arrived.promise,bound?{code,message,pairSeq:initial.messages[0].seq}:{code,message});
        const leave=await app.request('/api/rtc/room/'+code,{method:'DELETE',
            headers:{...headers(first),Origin:app.base,'X-Pabu-Request':'1'}});
        assert.equal(leave.status,200);
        const second=await join();
        assert.equal(second.role,'receiver');
        const changed=await poll(sender,initial.next);
        assert.deepEqual(changed.messages.map(m=>m.event),['peer-left','peer-joined']);
        assert.deepEqual((await poll(sender,changed.next)).messages,[]);
        release.resolve();
        const status=await delivered.promise;
        await old;
        const fresh=await app.request('/api/rtc/send',{headers:headers(sender),body:{code,pairSeq:changed.messages[1].seq,message:{type:'offer',sdp:'offer-B'}}});
        assert.equal(fresh.status,200);
        const right=endpoint('receive',second,code,app.base);
        t.after(()=>clearTimeout(right.c.relayTimer));
        const inbox=await poll(second);
        for (const signal of inbox.messages) await right.c.handleSignal(signal);
        const result={status,queue:inbox.messages.map(m=>m.sdp||m.event||m.type),
            offers:right.offers,candidates:right.candidates,states:right.states,relay:!!right.c.fallbackPending};
        t.diagnostic(JSON.stringify(result));
        assert.equal(status,409);
        assert.deepEqual({...result,status:status>=400 && status<500},{status:true,queue:['offer-B'],
            offers:['offer-B'],candidates:[],states:[],relay:false});
    });
}

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRtcSessionStore } = require('../lib/rtc-session');
const source = fs.readFileSync(require.resolve('../public/rtc-transfer.js'),'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function gate() {
    let resolve, reject;
    const promise = new Promise((yes,no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function channel() {
    return { readyState:'open', sent:[], send(data) { this.sent.push(data); }, close() { this.readyState = 'closed'; } };
}
function client(mode = 'send', respond = call => Response.json({ok:true,closed:call.method==='DELETE'}), clock = performance) {
    const calls = [], views = [], timers = new Map(), notices = [], redirects = [];
    const events = new Map();
    const win = { addEventListener(name,fn) { events.set(name,fn); }, crypto, ShareCode:{isRtcCode:()=>true},
        location:{assign:url=>redirects.push(url)}, RTCPeerConnection:class { close() {} } };
    const document = {visibilityState:'visible',addEventListener(name,fn){events.set(name,fn);},createElement:()=>({click(){},remove(){}}),body:{appendChild(){},append(){}}};
    const fetch = async (path,opts) => {
        const call = {path,token:opts.headers['X-Pabu-Rtc-Token'],method:opts.method,...JSON.parse(opts.body || '{}')};
        calls.push(call);
        return respond(call,opts);
    };
    const navigator={};
    vm.runInNewContext(source,{ window:win, document, fetch, crypto, navigator, performance:clock, AbortController, TextEncoder,
        RTCPeerConnection:win.RTCPeerConnection, DOMException, Blob, URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},
        setTimeout(fn,ms){timers.set(fn,ms);return fn;},clearTimeout:fn=>timers.delete(fn),setInterval,clearInterval,console });
    const c = win.RtcTransfer;
    Object.assign(c,{mode,code:'12345',token:'first',active:true,peerJoined:true,config:{maxFileBytes:100},
        file:{name:'a',size:1,slice:()=>({arrayBuffer:async()=>new ArrayBuffer(1)})},
        incoming:{name:'fixture'},receivedChunks:[new Uint8Array([1])],receivedBytes:1,expected:1,
        paint:view=>views.push(view),toast:msg=>notices.push(msg),startStats(){},updateProgress(){},createOverlay(){}});
    const advance = async ms => {
        for (const [fn,delay] of [...timers]) if (delay <= ms && timers.delete(fn)) fn();
        await tick();
    };
    return {c,win,calls,views,notices,timers,advance,redirects,navigator,events};
}

for (const stage of ['成功','取消','已发出']) {
    test('R02 旧中转回调隔离新房间 '+stage, async () => {
        const store = createRtcSessionStore({limits:{pollTimeoutMs:1}});
        const a = store.create({size:1}), b = store.create({size:1});
        const old = store.join(a.code), next = store.join(b.code);
        const wait = gate();
        const {c,calls} = client('send',async call => {
            const res = store.send(call.code,call.token,call.message);
            if (call.message.event === 'relay') await wait.promise;
            return Response.json(res);
        });
        let callback;
        Object.assign(c,{code:a.code,token:a.token,options:{onFallback(file,notify){callback=notify;}}});
        await c.fallback();
        const pending = stage === '已发出' && callback('tiger-123');
        store.send(a.code,old.token,{type:'control',event:'cancel'});
        c.onRoomGone();
        c.resetSession();
        Object.assign(c,{code:b.code,token:b.token,active:true,peerJoined:true});
        wait.resolve();
        await (pending || callback(stage === '取消' ? null : 'tiger-123'));
        assert.deepEqual(calls.map(x=>[x.code,x.token,x.message.event]),[
            [a.code,a.token,'relay-pending'],...(pending ? [[a.code,a.token,'relay']] : [])
        ]);
        assert.deepEqual((await store.poll(b.code,next.token,0).promise).messages,[]);
        assert.equal(c.active,true);
        assert.equal(c.closed,false);
    });
}

for (const stage of ['读取','背压','offer']) {
    test('R03 普通离开重配后隔离旧'+stage, async () => {
        const {c,calls} = client();
        const wait = gate();
        const next = channel();
        let descriptions = 0;
        c.sas = 'ABCD';
        if (stage === 'offer') {
            c.createPeer = () => { c.pc = {createDataChannel:channel,createOffer:()=>wait.promise,close(){}}; };
        } else {
            c.bindChannel(channel());
            if (stage === '背压') c.dc.bufferedAmount = 1024 * 1024;
            c.waitForBuffer = () => stage === '背压' ? wait.promise : Promise.resolve();
            if (stage === '读取') c.file.slice = () => ({arrayBuffer:()=>wait.promise});
        }
        const task = stage === 'offer' ? c.startOffer() : c.startSending();
        await tick();
        c.onPeerLeft();
        c.peerJoined = true;
        c.pc = {setLocalDescription(){descriptions++;},localDescription:{sdp:'new'},close(){}};
        c.bindChannel(next);
        wait.resolve(new ArrayBuffer(1));
        await task;
        assert.equal(descriptions,0);
        assert.deepEqual(next.sent,[]);
        assert.equal(c.dc,next);
        assert.equal(c.sentBytes,0);
        assert.equal(c.finished,false);
        assert.equal(calls.some(x=>x.message.type==='offer'),false);
    });
}

function congestedSender() {
    const peer=client(), listeners=new Map(), dc=channel();
    dc.bufferedAmount=1024*1024;
    dc.addEventListener=(key,fn)=>listeners.set(key,fn);
    dc.removeEventListener=key=>listeners.delete(key);
    peer.c.bindChannel(dc);
    peer.c.sas='1234';
    return {...peer,dc,listeners};
}

test('兼容发送慢排空不能靠超时或过期低水位事件越过背压',async()=>{
    const {c,advance,dc,listeners}=congestedSender();
    const task=c.startSending();
    await tick();
    try {
        for(const delay of [30000,90000,90000]) {
            dc.bufferedAmount-=16384;
            await advance(delay);
            assert.equal(c.sentBytes,0);
            assert.equal(dc.sent.length,1);
        }
        listeners.get('bufferedamountlow')();
        await tick();
        assert.equal(c.sentBytes,0);
    } finally {
        dc.bufferedAmount=0;
        listeners.get('bufferedamountlow')?.();
        await task;
    }
    assert.equal(c.sentBytes,1);
    assert.equal(listeners.size,0);
});

test('兼容发送持续无排空时退出等待，不发正文、结束帧或自动中转',async()=>{
    const {c,advance,dc,listeners,views}=congestedSender();
    let uploads=0;
    c.options.onFallback=()=>uploads++;
    const task=c.startSending();
    await tick();
    const stopped=assert.doesNotReject(task);
    await advance(90000);
    await stopped;
    assert.equal(c.sentBytes,0);
    assert.equal(dc.sent.length,1);
    assert.equal(listeners.size,0);
    assert.equal(uploads,0);
    assert.match(views.at(-1).status,/停滞/);
});

test('兼容发送按两片预读，逐片遵守协商长度和背压，尾片不多发',async()=>{
    for (const limit of [65536, 4093]) {
        const {c}=client();
        const n=Math.min(limit,16384);
        const source=Uint8Array.from({length:4*n+7},(_,i)=>i%251);
        const reads=[], pause=gate(), dc=channel();
        c.pc={sctp:{maxMessageSize:limit}};
        c.sas='1234';
        c.file={name:'fixture',size:source.length,slice(start,end){
            reads.push([start,end]);
            return {arrayBuffer:async()=>source.slice(start,end).buffer};
        }};
        dc.bufferedAmount=0;
        dc.send=function(data) {
            this.sent.push(data);
            if(this.sent.length===2) this.bufferedAmount=1024*1024;
        };
        c.bindChannel(dc);
        c.waitForBuffer=()=>pause.promise;
        const sending=c.startSending();
        await tick();
        assert.equal(c.sentBytes,n);
        assert.deepEqual(reads,[[0,2*n],[2*n,4*n]]);
        dc.bufferedAmount=0;
        pause.resolve();
        await sending;
        const pieces=dc.sent.slice(1,-1);
        assert.deepEqual(pieces.map(p=>p.byteLength),[n,n,n,n,7]);
        assert.deepEqual(Buffer.concat(pieces),Buffer.from(source));
        assert.deepEqual(reads.at(-1),[4*n,source.length]);
        assert.equal(JSON.parse(dc.sent.at(-1)).type,'done');
    }
});

test('兼容发送队列积压时预读一片，恢复后连续读取两片且不跳字节',async()=>{
    const {c}=client();
    const dc=channel(), n=16384, reads=[];
    const source=Uint8Array.from({length:n*7+3},(_,i)=>i%251);
    c.sas='1234';
    c.file={name:'fixture',size:source.length,slice(start,end){
        reads.push([start,end]);
        return {arrayBuffer:async()=>source.slice(start,end).buffer};
    }};
    dc.bufferedAmount=0;
    dc.send=function(data){
        this.sent.push(data);
        if(typeof data!=='string') this.bufferedAmount=this.sent.length<=3 ? 64*1024 : 0;
    };
    c.bindChannel(dc);
    await c.startSending();
    assert.deepEqual(reads,[[0,2*n],[2*n,4*n],[4*n,5*n],[5*n,7*n],[7*n,7*n+3]]);
    assert.deepEqual(Buffer.concat(dc.sent.slice(1,-1)),Buffer.from(source));
    assert.equal(c.sentBytes,source.length);
    assert.equal(JSON.parse(dc.sent.at(-1)).type,'done');
});

test('兼容发送在两片之间取消，预读失败不发送后续数据或完成帧',async()=>{
    const {c}=client();
    const dc=channel(), pause=gate(), read=gate();
    c.sas='1234';
    c.file.size=32769;
    c.file.slice=start=>({arrayBuffer:()=>start ? read.promise : Promise.resolve(new ArrayBuffer(32768))});
    dc.send=function(data){
        this.sent.push(data);
        if(this.sent.length===2) this.bufferedAmount=1024*1024;
    };
    c.bindChannel(dc);
    c.waitForBuffer=()=>pause.promise;
    const sending=c.startSending();
    await tick();
    assert.equal(c.sentBytes,16384);
    c.cancel();
    read.reject(Error('文件已关闭'));
    pause.resolve();
    await sending;
    assert.equal(dc.sent.length,2);
});

test('兼容发送拒绝短读，不发送不完整的批次',async()=>{
    const {c,views}=client();
    const dc=channel();
    c.sas='1234';
    c.file.size=2;
    c.bindChannel(dc);
    await c.startSending();
    assert.equal(dc.sent.length,1);
    assert.match(views.at(-1).status,/读取不完整/);
});

test('R06 旧选择器返回时中止旧目标，保留新会话的完成等待',async()=>{
    const {c,win} = client('receive');
    const wait = gate();
    let writes=0, aborts=0, finishes=0;
    win.showSaveFilePicker = async()=>({createWritable:()=>wait.promise});
    const task = c.chooseSaveTarget();
    await tick();
    c.cancel();
    c.resetSession();
    const ready = !c.savePickerPending;
    Object.assign(c,{token:'second',receivedChunks:[new Uint8Array([2])],pendingDone:true,
        savePickerPending:true,finishReceive(){finishes++;}});
    wait.resolve({async write(){writes++;},async abort(){aborts++;}});
    await task;
    await c.writeChain;
    assert.deepEqual([aborts,writes,finishes,ready,c.savePickerPending,c.pendingDone],[1,0,0,true,true,true]);
    assert.equal(c.receivedChunks.length,1);
    assert.equal(c.writable,null);
});

for (const status of [503,429,0,'挂起']) {
    for (const action of ['确认','取消','删除']) {
        test('R01 '+action+'终止失败反馈 '+status,async()=>{
            const store = createRtcSessionStore();
            const room = store.create({size:1});
            const sender = action==='删除';
            const peer = sender ? room : store.join(room.code);
            const {c,calls,views,notices,advance} = client(sender?'send':'receive',()=>{
                if (status==='挂起') return new Promise(()=>{});
                if (!status) throw Error('offline');
                return Response.json({},{status});
            });
            Object.assign(c,{code:room.code,token:peer.token,peerJoined:!sender});
            if (action==='确认') await c.finishReceive();
            else c.cancel();
            assert.doesNotMatch(JSON.stringify(views),/会话已结束/);
            await advance(10000);
            await advance(10000);
            assert.match(JSON.stringify([views.at(-1),notices]),/未确认/);
            assert.deepEqual(calls.map(x=>x.token),[peer.token,peer.token]);
            assert.equal(store.meta(room.code).state,sender?'waiting':'paired');
            if (!sender) assert.deepEqual((await store.poll(room.code,room.token,0).promise).messages.map(m=>m.event),['peer-joined']);
        });
    }
}
test('R01 仅收到关闭确认才显示旧码失效',async()=>{
    const wait=gate();
    const {c,views}=client('receive',()=>wait.promise);
    await c.finishReceive();
    assert.match(views.at(-1).hint,/正在确认/);
    wait.resolve(Response.json({ok:true,closed:true}));
    await tick();
    assert.match(views.at(-1).hint,/取件码不可重复使用/);
});

for (const reason of ['写盘关闭失败','取消','超时','确认']) {
    test('R04 done 后退出等待并区分'+reason,async()=>{
        const {c,views,advance}=client();
        let uploads=0;
        c.options.onFallback=()=>uploads++;
        c.sas='ABCD';
        const dc=channel();
        c.bindChannel(dc);
        c.waitForBuffer=async()=>{};
        await c.startSending();
        assert.equal(JSON.parse(dc.sent.at(-1)).type,'done');
        assert.match(views.at(-1).status,/等待/);
        if (reason==='写盘关闭失败') {
            const {c:receiver,calls}=client('receive');
            receiver.bindChannel({...channel(),close:()=>dc.onclose()});
            receiver.streaming=true;
            receiver.writable={async close(){throw Error('disk full');},async abort(){}};
            await receiver.finishReceive();
            assert.equal(calls.length,0);
        } else if (reason==='超时') await advance(120000);
        else if (reason==='取消') {
            c.overlay={};
            c.handleControl({event:'cancelled'});
        } else {
            c.handleControl({event:'received'});
            await advance(120000);
        }
        assert.doesNotMatch(views.at(-1).status,/等待/);
        assert.equal(c.finished,reason==='确认');
        if (reason==='取消') assert.match(views.at(-1).status,/取消/);
        if (reason==='超时'||reason==='写盘关闭失败') {
            assert.ok(views.at(-1).buttons.some(x=>x.action==='fallback'));
            assert.ok(views.at(-1).buttons.some(x=>x.action==='cancel'));
        }
        assert.equal(uploads,0);
    });
}

function homepage() {
    const events=new Map();
    const win={addEventListener(name,fn){events.set(name,fn);}}, requests=[], results=[], messages=[];
    const src=fs.readFileSync(require.resolve('../public/app.js'),'utf8')
        .replace('    let app;', '    window.App=App;window.API=API;let app;');
    vm.runInNewContext(src,{window:win,document:{readyState:'loading',addEventListener(){},querySelector:id=>id.startsWith('#')?{addEventListener(){}}:null},
        crypto,TextEncoder,AbortController,AbortSignal,DOMException,console,fetch:async path=>requests.push(path)});
    const app=Object.create(win.App.prototype);
    Object.assign(app,{showToast:m=>messages.push(m),showPasteResult:code=>results.push(code),
        showTransferProgress:()=>({update(){},close(){}})});
    Object.assign(win.API,{
        async get(path){requests.push(path);return {maxFileBytes:1024,chunkSize:1,chunkBytes:29};},
        async post(path){requests.push(path);return {success:true,code:'tiger-123',
            ...(path==='/api/file/init'?{uploadToken:'u'.repeat(43)}:{})};},
        async request(path){requests.push(path);return {res:{ok:true}};}
    });
    return {app,requests,results,messages,api:win.API,events};
}
for (const status of [503,409,429,0]) {
    test('R05 中转通知失败保留手动分享 '+status,async()=>{
        const {app,requests,results}=homepage();
        const {c,calls,notices}=client('send',x=>{
            if (x.method==='DELETE') return Response.json({ok:true,closed:true});
            if (x.message.event==='relay-pending' && status!==409) return Response.json({ok:true,closed:false});
            if (!status) throw Error('响应丢失');
            return Response.json({},{status});
        });
        let delivered=0;
        c.finishRelaySession=()=>delivered++;
        c.options.onFallback=app.shareFileRelay.bind(app);
        app.showUiDialog=async()=>({choices:{ttl:'15'}});
        await c.fallback();
        await tick();
        assert.deepEqual(results,['tiger-123']);
        assert.equal(delivered,0);
        assert.match(notices.join(' '),/手动分享/);
        assert.equal(calls.filter(x=>x.message?.event==='relay').length,status===409?0:1);
        assert.equal(requests.at(-1),'/api/file/tiger-123/finish');
    });
}
test('R05 接收等待截止，重复信令只打开一次',async()=>{
    const {c,advance,views,redirects}=client('receive');
    c.handleControl({event:'relay-pending'});
    await advance(900000);
    assert.match(views.at(-1).status,/超时/);
    const relay={event:'relay',code:'tiger-123'};
    c.handleControl(relay);
    c.handleControl(relay);
    assert.deepEqual(redirects,['/f/tiger-123']);
});
test('R05 队列溢出必须反映房间已关闭',()=>{
    const store=createRtcSessionStore({limits:{maxQueue:1}});
    const room=store.create({size:1});
    store.join(room.code);
    store.send(room.code,room.token,{type:'control',event:'relay-pending'});
    assert.equal(store.send(room.code,room.token,{type:'control',event:'relay',code:'tiger-123'}).closed,true);
});

for (const stage of ['同意','完成']) {
    test('R02 首页旧中转'+stage+'回调与新传输隔离',async()=>{
        const {app,requests,results}=homepage();
        const {c}=client();
        const pause=gate();
        app.showUiDialog=async()=>{
            if (stage==='同意') await pause.promise;
            return {choices:{ttl:'15'}};
        };
        app.showTransferProgress=()=>({update(done){
            if (done) switchRoom();
        },close(){}});
        function switchRoom(){
            c.onRoomGone();
            c.resetSession();
            Object.assign(c,{active:true,token:'second'});
            app.transferActive=true;
        }
        c.options.onFallback=app.shareFileRelay.bind(app);
        const task=c.fallback();
        await tick();
        if (stage==='同意') switchRoom();
        pause.resolve();
        await task;
        assert.deepEqual(results,[]);
        assert.equal(requests.includes('/api/file/tiger-123/finish'),false);
        if (stage==='同意') assert.deepEqual(requests,['/api/file/limits']);
        assert.equal(app.transferActive,true);
    });
}
test('R05 旧中转码在普通重配后迟到，服务端拒绝入队',async()=>{
    const store=createRtcSessionStore({limits:{pollTimeoutMs:1}});
    const room=store.create({size:1});
    const old=store.join(room.code);
    store.send(room.code,room.token,{type:'control',event:'relay-pending'});
    store.leave(room.code,old.token);
    const next=store.join(room.code);
    assert.throws(()=>store.send(room.code,room.token,{type:'control',event:'relay',code:'tiger-123'}),{status:409});
    assert.deepEqual((await store.poll(room.code,next.token,0).promise).messages,[]);
});

test('R07 接收方发送专属控制事件全部拒绝且队列保持原样',async()=>{
    const store=createRtcSessionStore();
    const room=store.create({size:1}), peer=store.join(room.code);
    for (const event of ['start','relay-pending','relay']) {
        assert.throws(()=>store.send(room.code,peer.token,{type:'control',event,code:'tiger-123'}),{status:400});
    }
    assert.deepEqual((await store.poll(room.code,room.token,0).promise).messages.map(m=>m.event),['peer-joined']);
    assert.equal(store.send(room.code,peer.token,{type:'control',event:'received'}).closed,true);
});

for (const action of ['send','poll','leave']) {
    test('R08 清理前过期房间禁止续期 '+action,()=>{
        let time=0;
        const store=createRtcSessionStore({now:()=>time,limits:{activeTtlMs:100,pollTimeoutMs:1}});
        const room=store.create({size:1}),peer=store.join(room.code);
        time=101;
        const call={send:()=>store.send(room.code,room.token,{type:'control',event:'start'}),
            poll:()=>store.poll(room.code,peer.token,0),leave:()=>store.leave(room.code,peer.token)};
        assert.throws(call[action],{status:410});
        assert.equal(store.meta(room.code).state,'closed');
        assert.throws(()=>store.join(room.code),{status:410});
    });
}

test('R09 旧 ICE、状态、通道和确认码均不能接管新连接',async()=>{
    const {c,win,calls,views}=client();
    const wait=gate();
    win.crypto={subtle:{digest:()=>wait.promise}};
    c.createPeer(true);
    const old=c.pc;
    old.localDescription=old.remoteDescription={sdp:'a=fingerprint:sha-256 FF:FF'};
    c.bindChannel(channel());
    const task=c.onChannelOpen();
    c.onPeerLeft();
    c.createPeer(false);
    const current=c.pc, next=channel();
    c.bindChannel(next);
    c.sas='2222';
    old.onicecandidate({candidate:null});
    old.ondatachannel({channel:channel()});
    old.connectionState=old.iceConnectionState='failed';
    old.onconnectionstatechange();
    old.oniceconnectionstatechange();
    wait.resolve(new Uint8Array(32));
    await task;
    assert.deepEqual([calls.length,c.sas,c.pc===current,c.dc===next,views.length],[0,'2222',true,true,0]);
});
test('R09 无法派生四位确认码时禁止发送',async()=>{
    const {c,calls,views}=client();
    c.createPeer(false);
    const dc=channel();
    c.bindChannel(dc);
    c.waitForBuffer=async()=>{};
    await c.onChannelOpen();
    await c.startSending();
    assert.equal(views.some(v=>v.buttons.some(b=>b.action==='send')),false);
    assert.deepEqual(dc.sent,[]);
    assert.equal(calls.length,0);
});

test('R10 下载只说明已发起，发送端只报告接收确认',async()=>{
    const {c,views}=client('receive',()=>Response.json({ok:true,closed:true}));
    await c.finishReceive();
    await tick();
    assert.match(views.at(-1).status,/下载已发起/);
    assert.doesNotMatch(views.at(-1).status,/已保存/);
    const sender=client();
    sender.c.handleControl({event:'received'});
    assert.match(sender.views.at(-1).status,/确认/);
    assert.doesNotMatch(sender.views.at(-1).status,/已保存/);
});

for (const mode of ['share','receive']) {
    test('R11 '+mode+' 快速重复和反向操作仅允许一次请求',async()=>{
        const wait=gate();
        const {c,calls}=client('send',async call=>{
            if (call===calls[0]) await wait.promise;
            return Response.json({code:'12345',token:'key'+calls.indexOf(call),room:{name:'a',size:1}});
        });
        c.active=false;
        c.pollLoop=()=>{};
        c.getConfig=async()=>c.config;
        const run=kind=>kind==='share'?c.share(c.file):c.receive('12345');
        const pending=run(mode);
        await tick();
        const other=run(mode);
        const mixed=run(mode==='share'?'receive':'share');
        await tick();
        wait.resolve();
        await Promise.all([pending,other,mixed]);
        assert.equal(calls.length,1);
        assert.equal(c.token,'key0');
        assert.equal(c.mode,mode==='share'?'send':'receive');
    });
}
test('R11 请求失败后允许重新尝试',async()=>{
    const {c,calls}=client('send',()=>calls.length===1?Response.json({},{status:503}):Response.json({token:'next',room:{}}));
    c.active=false;
    c.pollLoop=()=>{};
    c.getConfig=async()=>c.config;
    assert.equal(await c.receive('12345'),false);
    assert.equal(await c.receive('12345'),true);
});

for (const entry of ['不支持','配置失败','主动中转']) {
    test('PAB-36 首页'+entry+'取消后仅查询容量并完整说明规则',async()=>{
        const {app,requests}=homepage();
        const {c,views}=client();
        let dialog;
        app.showUiDialog=async options=>{dialog=options;return null;};
        app.ensureRtcTransfer=async()=>({
            isSupported:()=>entry!=='不支持',
            async share(file,options){
                if (entry==='配置失败') return {ok:false,reason:'config'};
                c.options=options;
                c.onConnectionFailed('直连失败');
                await c.fallback();
                return {ok:true};
            }
        });
        await app.shareFile(c.file);
        await tick();
        assert.deepEqual(requests,['/api/file/limits']);
        assert.match(dialog.message,/服务器中转/);
        assert.match(dialog.message,/客户端加密/);
        assert.match(dialog.message,/1.0 KB/);
        assert.match(dialog.message,/一次/);
        if (entry==='主动中转') assert.match(views.at(-1).warning,/客户端加密/);
    });
}

async function httpPair(t,size=1,intercept,paired=true,env={}) {
    const app = await require('./helpers/installation').installation(t, {env:{PABU_RTC_POLL_TIMEOUT:'40',...env}});
    await app.start();
    const sender = await (await app.request('/api/rtc/room',{body:{size,name:'fixture'}})).json();
    const code = sender.code;
    const join = () => app.request('/api/rtc/join',{body:{code}});
    const receiver = paired ? await (await join()).json() : null;
    const poll = async (peer,after=0) => (await app.request('/api/rtc/poll',{
        headers:{'X-Pabu-Rtc-Token':peer.token},body:{code,after}
    })).json();
    const send = (call,opts) => fetch(app.base+call.path,{...opts,headers:{...opts.headers,Origin:app.base}});
    const left = client('send',intercept ? (call,opts)=>intercept(call,()=>send(call,opts)) : send);
    const right = client('receive',send);
    Object.assign(left.c,{code,token:sender.token,sas:'ABCD',peerJoined:paired});
    if(receiver)Object.assign(right.c,{code,token:receiver.token,room:receiver.room,expected:null,receivedBytes:0,receivedChunks:[]});
    return {app,code,sender,receiver,join,poll,left,right};
}

test('隔离 HTTP 双端直连模拟通道，写入完成后挂起的发送方仍可读取回执',async t=>{
    const {sender,join,poll,left,right}=await httpPair(t);
    const data=[];
    right.c.streaming=true;
    right.c.writable={async write(chunk){data.push(...chunk);},async close(){data.push('close');}};
    right.c.bindChannel(channel());
    left.c.bindChannel({...channel(),bufferedAmount:0,send(value){right.c.dc.onmessage({data:value});}});
    left.c.file.slice=()=>({arrayBuffer:async()=>new Uint8Array([42]).buffer});
    await left.c.startSending();
    await tick();
    await right.c.termination;
    assert.deepEqual(data,[42,'close']);
    assert.equal((await join()).status,410);
    const reply=await poll(sender);
    assert.equal(reply.state,'closed');
    const ack=reply.messages.find(x=>x.event==='received');
    assert.ok(ack);
    left.c.handleControl(ack);
    assert.match(left.views.at(-1).status,/确认接收/);
    assert.match(right.views.at(-1).hint,/取件码不可重复使用/);
});

test('隔离 HTTP 终止请求遭 429 和 503 时原房保持占用且对端没有收到成功回执',async t=>{
    const {code,sender,receiver,poll,join,right}=await httpPair(t);
    const failures=[429,503];
    const {c,views}=client('receive',()=>Response.json({},{status:failures.shift()}));
    Object.assign(c,{code,token:receiver.token});
    await c.finishReceive();
    await c.termination;
    assert.deepEqual(failures,[]);
    assert.match(views.at(-1).hint,/未确认/);
    assert.equal((await join()).status,409);
    const reply=await poll(sender);
    assert.equal(reply.state,'paired');
    assert.deepEqual(reply.messages.map(x=>x.event),['peer-joined']);
    right.c.cancel();
    await right.c.termination;
    assert.equal((await join()).status,410);
    assert.deepEqual((await poll(sender,reply.next)).messages.map(x=>x.event),['cancelled']);
});

test('隔离 HTTP 双端主动中转，接收方拿到一次取件码且重启清理密文',async t=>{
    const {app,receiver,poll,left,right}=await httpPair(t);
    const home=homepage();
    liveRelay(app,home);
    const {api}=home;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    await left.c.fallback();
    assert.equal(home.results.length,1);
    const code=home.results[0];
    const reply=await poll(receiver);
    assert.deepEqual(reply.messages.map(m=>m.event),['relay-pending','relay']);
    for (const m of reply.messages) right.c.handleControl(m);
    assert.deepEqual(right.redirects,['/f/'+code]);
    const meta=()=>api.get('/api/file/'+code+'/meta');
    assert.equal((await meta()).exists,true);
    await app.stop();
    await app.start();
    assert.equal((await meta()).exists,false);
    assert.deepEqual(fs.readdirSync(app.dir+'/transfers'),[]);
});

test('R05 已切中转再普通离开，恢复等待界面并隔离旧回调',async()=>{
    const {c,calls}=client();
    let notify;
    c.createOverlay=()=>{c.overlay={remove(){}};};
    c.options.onFallback=(_,fn)=>{notify=fn;};
    await c.fallback();
    c.onPeerLeft();
    await notify('tiger-123');
    assert.ok(c.overlay);
    assert.equal(c.active,true);
    assert.deepEqual(calls.map(x=>x.message.event),['relay-pending']);
});

test('R05 重配事件尚未被发送方确认时旧准备信令不能给新接收方授权',async()=>{
    const store=createRtcSessionStore({limits:{pollTimeoutMs:1}});
    const room=store.create({size:1});
    const old=store.join(room.code);
    store.leave(room.code,old.token);
    const next=store.join(room.code);
    const signal=(event,pairSeq)=>store.send(room.code,room.token,{type:'control',event,code:'tiger-123'},pairSeq);
    assert.throws(()=>signal('relay-pending'),{status:409});
    assert.throws(()=>signal('relay'),{status:409});
    assert.deepEqual((await store.poll(room.code,next.token,0).promise).messages,[]);
    const events=await store.poll(room.code,room.token,0).promise;
    await store.poll(room.code,room.token,events.next).promise;
    const seq=events.messages.find(m=>m.event==='peer-joined').seq;
    signal('relay-pending',seq);
    signal('relay',seq);
    assert.deepEqual((await store.poll(room.code,next.token,0).promise).messages.map(x=>x.event),['relay-pending','relay']);
});

test('R05 未配对时转为独立分享，迟到接收方不会被告知正在送达',async()=>{
    const {c,calls,notices}=client('send',x=>x.method==='DELETE'?Response.json({ok:true,closed:true}):Response.json({},{status:409}));
    c.peerJoined=false;
    c.options.onFallback=async(_,notify)=>{
        c.onPeerJoined();
        await notify('tiger-123');
    };
    await c.fallback();
    assert.equal(calls.filter(x=>x.message).length,0);
    assert.match(notices.join(' '),/手动分享/);
});

test('R05 等待配对时立即取消，不启动独立中转上传',async()=>{
    const {c,calls}=client();
    c.peerJoined=false;
    let uploads=0;
    c.options.onFallback=()=>uploads++;
    const task=c.fallback();
    c.cancel();
    await task;
    assert.equal(uploads,0);
    assert.deepEqual(calls.map(x=>x.method),['DELETE']);
});

test('R05 已配对 relay 返回 409 且房间清理挂起时仍立即提供手动取件码',async()=>{
    const {c,notices}=client('send',call=>{
        if (call.method==='DELETE') return new Promise(()=>{});
        if (call.message.event==='relay') return Response.json({},{status:409});
        return Response.json({ok:true,closed:false});
    });
    let result;
    c.options.onFallback=async(_,notify)=>{
        await notify('tiger-123');
        result='tiger-123';
    };
    c.fallback();
    await tick();
    assert.equal(result,'tiger-123');
    assert.match(notices.join(' '),/手动分享/);
});
test('R05 中转入队后的延时清理有界补发且不污染新房间',async()=>{
    const {c,calls,advance,notices}=client('send',call=>{
        if(call.path==='/api/rtc/poll')return Response.json(pairedSnapshot(call.after));
        return call.message?.event==='cancel'?Response.json({},{status:503}):Response.json({ok:true,closed:false});
    });
    c.pairSeq=7;
    c.options.onFallback=(_,notify)=>notify('tiger-123');
    await c.fallback();
    c.resetSession();
    Object.assign(c,{code:'54321',token:'second',active:true,pairSeq:9});
    await advance(60000);
    assert.equal(calls.filter(x=>x.method==='DELETE').length,0);
    assert.deepEqual(calls.filter(x=>x.message?.event==='cancel').map(x=>[x.path,x.code,x.token,x.pairSeq]),
        Array(2).fill(['/api/rtc/send','12345','first',7]));
    assert.equal(c.active,true);
    assert.deepEqual(notices,[]);
});

test('R06 选择保存位置期间直连失败，应中止迟到目标并停止完成流程',async()=>{
    const {c,win,calls}=client('receive');
    const wait=gate();
    win.showSaveFilePicker=async()=>({createWritable:()=>wait.promise});
    const task=c.chooseSaveTarget();
    await tick();
    await c.finishReceive();
    c.onConnectionFailed('连接断开');
    const events=[];
    wait.resolve({async write(){events.push('write');},async close(){events.push('close');},async abort(){events.push('abort');}});
    await task;
    assert.deepEqual(events,['abort']);
    assert.deepEqual(calls,[]);
    assert.equal(c.finished,false);
});
test('R04 收到终止回执后停止未完成的读取',async()=>{
    const {c,views}=client();
    const wait=gate();
    const dc=channel();
    dc.bufferedAmount=0;
    c.bindChannel(dc);
    c.sas='ABCD';
    c.file.slice=()=>({arrayBuffer:()=>wait.promise});
    const task=c.startSending();
    await tick();
    c.handleControl({event:'received'});
    wait.resolve(new ArrayBuffer(1));
    await task;
    assert.equal(dc.sent.length,1);
    assert.match(views.at(-1).status,/确认接收/);
});

test('R01 轮询先返回关闭时，迟到的终止确认仍更新当前可见的接收结果',async()=>{
    const wait=gate();
    const {c,views}=client('receive',()=>wait.promise);
    c.overlay={remove(){}};
    await c.finishReceive();
    c.onRoomGone(Object.assign(Error('会话已结束'),{status:410}));
    wait.resolve(Response.json({ok:true,closed:true}));
    await c.termination;
    assert.match(views.at(-1).hint,/取件码不可重复使用/);
});

test('S02 隔离 HTTP 中转准备绑定当轮，重配后迟到的凭证不能入队，直连仍可用',async t=>{
    const {app,code,sender,receiver,join,poll}=await httpPair(t);
    const signal=(message,pairSeq)=>app.request('/api/rtc/send',{
        headers:{'X-Pabu-Rtc-Token':sender.token},body:{code,message,pairSeq}
    });
    const prepare=seq=>signal({type:'control',event:'relay-pending'},seq);
    assert.equal((await prepare()).status,200);
    const wait=gate();
    const old=wait.promise.then(()=>signal({type:'control',event:'relay',code:'tiger-123'}));
    const left=await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}});
    assert.equal(left.status,200);
    const next=await (await join()).json();
    assert.equal(next.role,'receiver');
    const events=await poll(sender);
    await poll(sender,events.next);
    const seq=events.messages.find(m=>m.event==='peer-joined').seq;
    const prepared=await prepare(seq);
    wait.resolve();
    const late=await old;
    assert.equal((await signal({type:'offer',sdp:'fresh'},seq)).status,200);
    const messages=(await poll(next)).messages;
    assert.deepEqual(messages.map(x=>x.event||x.type),['offer']);
    assert.equal(late.status,409);
    assert.equal(prepared.status,409);
});

function liveRelay(server,home) {
    const api=home.api;
    api.get=async path=>(await server.request(path)).json();
    api.post=async(path,body,opts)=>{
        const res=await server.request(path,{body,headers:opts?.headers});
        assert.equal(res.status,200);
        return res.json();
    };
    api.request=async(path,opts)=>({res:await fetch(server.base+path,{
        ...opts,headers:{...opts.headers,Origin:server.base,'X-Pabu-Request':'1'}
    })});
    home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
}
for (const mode of ['取消','换人','清理失败']) {
    test('S03 隔离 HTTP 完成已提交且响应迟到 '+mode,async t=>{
        const {app,left}=await httpPair(t);
        const home=homepage();
        liveRelay(app,home);
        const submitted=gate(), release=gate();
        let cancel, signal;
        home.app.showTransferProgress=(_,stop)=>{
            cancel=stop;
            return {update(){},close(){}};
        };
        const {post,request}=home.api;
        home.api.post=async(path,body,opts)=>{
            const data=await post(path,body,opts);
            if(path.endsWith('/finish')){
                signal=opts?.signal;
                submitted.resolve(data.code);
                await release.promise;
            }
            return data;
        };
        home.api.request=(path,opts)=>mode==='清理失败' && opts.method==='DELETE'
            ? {res:Response.json({},{status:503})} : request(path,opts);
        left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
        const task=left.c.fallback();
        const code=await submitted.promise;
        const exists=async()=>(await home.api.get('/api/file/'+code+'/meta')).exists;
        assert.equal(await exists(),true);
        if(mode==='换人') left.c.onPeerLeft();
        else cancel();
        release.resolve();
        await task;
        assert.deepEqual(home.results,[]);
        assert.equal(left.calls.some(x=>x.message?.event==='relay'),false);
        assert.equal(await exists(),mode==='清理失败');
        if(mode!=='换人') assert.equal(signal?.aborted,true);
        if(mode==='清理失败') assert.match(home.messages.join(' '),/撤销未确认/);
    });
}

test('S03 完成响应缺少成功确认时禁止通知和展示',async()=>{
    const home=homepage();
    const {c,calls}=client();
    const post=home.api.post;
    home.api.post=(path,body)=>path.endsWith('/finish')?{}:post(path,body);
    home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
    c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    await c.fallback();
    assert.deepEqual(home.results,[]);
    assert.equal(calls.some(x=>x.message?.event==='relay'),false);
    assert.match(home.messages.join(' '),/完成未确认/);
});

for(const mode of ['等待','已配对','接收取消','接收完成']){
    test('S01 隔离 HTTP 连续断网后保留原终止动作并安全重试 '+mode,async t=>{
        const {app,code,join,poll,sender,receiver}=await httpPair(t);
        const sending=mode==='等待'||mode==='已配对';
        if(mode==='等待'){
            const leave=await app.request('/api/rtc/room/'+code,{method:'DELETE',headers:{
                Origin:app.base,'X-Pabu-Request':'1','X-Pabu-Rtc-Token':receiver.token}});
            assert.equal(leave.status,200);
        }
        let online=false;
        const {c,calls,views}=client(sending?'send':'receive',async(call,opts)=>{
            if(!online) throw Error('offline');
            return fetch(app.base+call.path,{...opts,headers:{...opts.headers,Origin:app.base}});
        });
        const token=sending?sender.token:receiver.token;
        c.createOverlay=()=>{c.overlay={remove(){}};};
        Object.assign(c,{code,token,peerJoined:mode!=='等待'});
        if(mode==='接收完成') await c.finishReceive();
        else c.cancel();
        await c.termination;
        assert.equal((await join()).status,mode==='等待'?200:409);
        assert.equal(calls.length,2);
        assert.match(views.at(-1)?.hint||'',mode==='等待'?/仍可加入/:/占用/);
        assert.ok(views.at(-1).buttons.some(b=>b.action==='retry-end'));
        online=true;
        c.onAction('retry-end');
        c.onAction('retry-end');
        await c.termination;
        assert.equal(calls.length,3);
        assert.deepEqual(calls[2],calls[0]);
        assert.equal((await join()).status,410);
        assert.match(views.at(-1).hint,/已结束/);
        if(!sending) assert.equal((await poll(sender)).messages.at(-1).event,mode==='接收完成'?'received':'cancelled');
    });
}
test('S01 重试入口随原会话失效',async()=>{
    const {c,calls,views}=client('send',()=>Response.json({},{status:503}));
    c.cancel();
    await c.termination;
    assert.ok(views.at(-1)?.buttons.some(b=>b.action==='retry-end'));
    c.resetSession();
    Object.assign(c,{code:'54321',token:'new',active:true});
    c.onAction('retry-end');
    assert.equal(calls.length,2);
    assert.equal(c.active,true);
});

for (const [size,roomSize] of [[0,1],[-1,1],[1.5,1],['1',1],[2,1],[101,101],[null,1]]) {
    test('S04 拒绝非法或超限 meta '+JSON.stringify(size)+' 房间 '+roomSize,async()=>{
        const {c,calls}=client('receive');
        let aborts=0;
        Object.assign(c,{room:{size:roomSize},expected:null,receivedBytes:0,receivedChunks:[],
            streaming:true,writable:{async abort(){aborts++;},async write(){},async close(){}}});
        c.bindChannel(channel());
        c.onChannelMessage(JSON.stringify({type:'meta',size}));
        assert.equal(aborts,1);
        assert.equal(c.dc,null);
        assert.equal(c.writable,null);
        assert.equal(c.finished,false);
        assert.deepEqual(calls,[]);
    });
}
test('S04 重复 meta 禁止重置已写计数和确认成功',async()=>{
    const {c,calls}=client('receive');
    const events=[];
    Object.assign(c,{room:{size:2},expected:null,receivedBytes:0,receivedChunks:[],
        streaming:true,writable:{async abort(){events.push('abort');},async write(){events.push('write');},async close(){events.push('close');}}});
    c.bindChannel(channel());
    const meta=JSON.stringify({type:'meta',size:2});
    c.onChannelMessage(meta);
    c.onChannelMessage(new Uint8Array([1]));
    await c.writeChain;
    c.onChannelMessage(meta);
    assert.equal(c.receivedBytes,1);
    assert.deepEqual(events,['write','abort']);
    assert.equal(c.dc,null);
    assert.deepEqual(calls,[]);
});
test('S04 服务端拒绝空文件与超限文件，允许正整数上限',()=>{
    const store=createRtcSessionStore({limits:{maxFileBytes:10}});
    for (const size of [0,-1,0.5,'1']) assert.throws(()=>store.create({size}),{status:400});
    assert.throws(()=>store.create({size:11}),{status:413});
    assert.equal(store.create({size:10}).room.size,10);
});

test('S04 首次写盘失败后跳过已排队分片，不确认接收',async()=>{
    const {c,calls}=client('receive');
    const events=[];
    c.streaming=true;
    c.writable={async write(){events.push('write');throw Error('磁盘满');},async abort(){events.push('abort');}};
    for(let i=0;i<3;i++) c.writeChunk(new Uint8Array([i]));
    await c.writeChain;
    await c.finishReceive();
    assert.deepEqual(events,['write','abort']);
    assert.deepEqual(calls,[]);
});

test('R09 旧统计返回不能覆盖重配后的诊断',async()=>{
    const {c}=client();
    const wait=gate();
    c.pc={getStats:()=>wait.promise,close(){}};
    const sample=c.sampleStats();
    c.onPeerLeft();
    c.pc={};
    c.statsText='新诊断';
    wait.resolve(new Map([['p',{type:'candidate-pair',state:'succeeded',bytesSent:9,currentRoundTripTime:1}]]));
    await sample;
    assert.equal(c.statsText,'新诊断');
    assert.equal(c.statsSample,null);
});
function screenLock(){
    return {released:0,addEventListener(_,fn){this.onRelease=fn;},async release(){this.released++;}};
}
test('R09 取消后迟到的唤醒锁立即释放',async()=>{
    const {c,navigator}=client();
    const wait=gate(),lock=screenLock();
    navigator.wakeLock={request:()=>wait.promise};
    c.transferring=true;
    const pending=c.requestWakeLock();
    c.cancel();
    wait.resolve(lock);
    await pending;
    assert.equal(lock.released,1);
    assert.equal(c.wakeLock,null);
});
test('R09 普通离开释放旧锁，旧释放事件保留新锁',async()=>{
    const {c,navigator}=client();
    const a=screenLock(),b=screenLock(),locks=[a,b];
    navigator.wakeLock={request:async()=>locks.shift()};
    c.transferring=true;
    await c.requestWakeLock();
    c.onPeerLeft();
    assert.equal(a.released,1);
    c.transferring=true;
    await c.requestWakeLock();
    a.onRelease();
    assert.equal(c.wakeLock,b);
});

for(const next of [false,true]){
    test('防误关 对端离开后旧中转分片仍在途，完成后保留新传输 '+next,async()=>{
        const home=homepage();
        const {c,win}=client();
        win.app=home.app;
        const wait=gate(),entered=gate();
        home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
        home.api.request=async(path,opts)=>{
            if(opts.method==='PUT'){
                entered.resolve();
                await wait.promise;
            }
            return {res:Response.json({success:true})};
        };
        c.options.onFallback=home.app.shareFileRelay.bind(home.app);
        const task=c.fallback();
        await entered.promise;
        c.onPeerLeft();
        const guarded=home.app.transferActive;
        if(next) c.transferActive(true);
        wait.resolve();
        await task;
        assert.equal(guarded,true);
        assert.equal(home.app.transferActive,next);
        assert.deepEqual(home.results,[]);
    });
}

test('S01 同轮中转后的房间清理失败可使用原凭据手动重试',async()=>{
    let ready=false;
    const {c,calls,views,advance}=client('send',call=>{
        if(call.path==='/api/rtc/poll')return Response.json(pairedSnapshot(call.after));
        if(call.message?.event!=='cancel') return Response.json({ok:true,closed:false});
        return ready?Response.json({ok:true,closed:true}):Response.json({},{status:503});
    });
    c.pairSeq=5;
    c.createOverlay=()=>{c.overlay={remove(){}};};
    c.options.onFallback=(_,notify)=>notify('tiger-123');
    await c.fallback();
    await advance(60000);
    assert.ok(views.at(-1)?.buttons.some(x=>x.action==='retry-end'));
    ready=true;
    await c.onAction('retry-end');
    assert.equal(calls.filter(x=>x.method==='DELETE').length,0);
    assert.equal(calls.filter(x=>x.message?.event==='cancel').length,3);
    assert.match(views.at(-1).hint,/已结束/);
});

test('隔离 HTTP 中转双端送码、PIN、取件页解密和重复领取拒绝',async t=>{
    const {app,receiver,poll,left,right}=await httpPair(t);
    const home=homepage();
    liveRelay(app,home);
    const pin='2468';
    home.app.showUiDialog=async()=>({choices:{ttl:'15',pin:true},values:[pin]});
    left.c.file.slice=()=>({arrayBuffer:async()=>new Uint8Array([42]).buffer});
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    await left.c.fallback();
    const signals=await poll(receiver);
    for(const message of signals.messages) right.c.handleControl(message);
    const [code]=home.results;
    assert.deepEqual(right.redirects,['/f/'+code]);
    const base='/api/file/'+code;
    const access=pin=>app.request(base+'/access',{body:{pin}});
    assert.equal((await access('0000')).status,403);
    const accessInfo=await (await access(pin)).json();
    assert.ok(accessInfo.token);
    const download=()=>app.request(base+'/download',{headers:{'X-Pabu-Grant':accessInfo.token}});
    const res=await download();
    assert.equal(res.status,200);
    const encrypted=new Uint8Array(await res.arrayBuffer());
    const page=await (await app.request('/f/'+code)).text();
    const functions=page.slice(page.indexOf('async function deriveKey()'),page.indexOf('async function download()'));
    const plain=await vm.runInNewContext(functions+'\ndecryptChunks(encrypted)',{code,accessInfo,crypto,TextEncoder,encrypted});
    assert.deepEqual([...plain],[42]);
    assert.equal((await download()).status,403);
    assert.equal((await home.api.get(base+'/meta')).exists,false);
});

test('S04 双端模拟合法上限内存下载只确认一次',async()=>{
    const {c,calls,views}=client('receive',()=>Response.json({ok:true,closed:true}));
    Object.assign(c,{room:{size:100},expected:null,receivedBytes:0,receivedChunks:[]});
    c.bindChannel(channel());
    c.onChannelMessage(JSON.stringify({type:'meta',size:100,name:'test'}));
    c.onChannelMessage(new Uint8Array(100));
    c.onChannelMessage('{"type":"done"}');
    c.onChannelMessage('{"type":"done"}');
    await c.termination;
    assert.deepEqual(calls.map(x=>x.message.event),['received']);
    assert.match(views.at(-1).status,/下载已发起/);
});

test('S03 直连码关闭成功也要保留中转撤销未确认提示',async()=>{
    const home=homepage();
    const {c}=client();
    c.toast=message=>home.messages.push(message);
    home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
    let cancel;
    home.app.showTransferProgress=(_,stop)=>{
        cancel=stop;
        return {update(){},close(){}};
    };
    const deletes=[];
    const revokeToken='r'.repeat(43);
    let bound=false;
    home.api.request=async(path,opts)=>{
        if(opts.method==='DELETE'){
            bound=opts.headers?.['X-Pabu-Revoke']===revokeToken;
            deletes.push(path);
            return {res:Response.json({},{status:503})};
        }
        return {res:Response.json({success:true})};
    };
    const {post,get}=home.api;
    const expiresAt=Date.now()+900000;
    home.api.get=async path=>path.endsWith('/meta')
        ?{exists:true,expired:false,uploading:false,hasPin:false,expiresAt}:get(path);
    home.api.post=async(path,body,opts)=>{
        if(path.endsWith('/finish')) cancel();
        if(path==='/api/file/init')return {...await post(path,body,opts),expiresAt,size:1,chunkBytes:29,chunkCount:1,revokeToken};
        return {...await post(path,body,opts),expiresAt,size:1,chunkBytes:29,chunkCount:1};
    };
    c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    await c.fallback();
    await c.termination;
    assert.deepEqual(deletes,['/api/file/tiger-123']);
    assert.ok(bound);
    assert.match(home.messages.at(-1),/中转.*撤销未确认/);
    assert.match(home.messages.at(-1),/直连.*已结束/);
    assert.deepEqual(home.results,[]);
});

function unloadBlocked(peer) {
    const event={preventDefault(){this.prevented=true;}};
    peer.events.get('beforeunload')(event);
    return event.prevented===true && event.returnValue==='';
}

async function sendTail(peer) {
    const lock=screenLock();
    peer.navigator.wakeLock={request:async()=>lock};
    peer.win.app ||= {};
    const dc={...channel(),bufferedAmount:0,send(value){
        this.sent.push(value);
        this.bufferedAmount+=typeof value==='string'?value.length:value.byteLength;
    }};
    peer.c.sas='1234';
    peer.c.bindChannel(dc);
    await peer.c.startSending();
    assert.equal(JSON.parse(dc.sent.at(-1)).type,'done');
    assert.ok(dc.bufferedAmount>0);
    return {dc,lock};
}

test('三审 隔离 HTTP 末帧仍在缓冲，排空和慢写盘期间维持保护直到收到回执',async t=>{
    const {left,right,sender,join,poll}=await httpPair(t);
    const closing=gate(),release=gate();
    right.c.streaming=true;
    right.c.writable={async write(){},async close(){closing.resolve();await release.promise;}};
    right.c.bindChannel(channel());
    const {dc,lock}=await sendTail(left);
    const snapshot=()=>[left.win.app.transferActive,unloadBlocked(left),lock.released];
    const buffered=snapshot();
    for(const data of dc.sent) right.c.dc.onmessage({data});
    dc.bufferedAmount=0;
    await closing.promise;
    const saving=snapshot();
    release.resolve();
    await tick();
    await right.c.termination;
    const ack=(await poll(sender)).messages.find(m=>m.event==='received');
    assert.ok(ack);
    const waiting=snapshot();
    left.c.handleControl(ack);
    assert.equal((await join()).status,410);
    assert.deepEqual({buffered,saving,waiting,after:snapshot()},{
        buffered:[true,true,0],saving:[true,true,0],waiting:[true,true,0],after:[false,false,1]
    });
});

for(const reason of ['本机取消','远端取消','断线','超时','普通离开']){
    test('三审 尾段保护与唤醒锁在终止时释放 '+reason,async()=>{
        const peer=client();
        const {c,win}=peer;
        const {dc,lock}=await sendTail(peer);
        assert.equal(win.app.rtcTransferActive,true);
        assert.equal(unloadBlocked(peer),true);
        assert.equal(lock.released,0);
        if(reason==='本机取消') c.cancel();
        if(reason==='远端取消') c.handleControl({event:'cancelled'});
        if(reason==='断线') dc.onclose();
        if(reason==='超时') await peer.advance(120000);
        if(reason==='普通离开') c.onPeerLeft();
        assert.equal(win.app.transferActive,false);
        assert.equal(unloadBlocked(peer),false);
        assert.equal(lock.released,1);
        assert.equal(c.saveTimer,null);
    });
}

test('三审 旧轮排空、关闭与超时回调不解除新轮保护，确认保留并发中转',async()=>{
    const peer=client();
    const {c,win}=peer;
    const home=homepage();
    win.app=home.app;
    const old=await sendTail(peer);
    const timeout=c.saveTimer;
    const events=new Map();
    old.dc.addEventListener=(name,fn)=>events.set(name,fn);
    old.dc.removeEventListener=name=>events.delete(name);
    old.dc.bufferedAmount=1024*1024;
    const drain=c.waitForBuffer();
    c.onPeerLeft();
    const next=await sendTail(peer);
    old.dc.bufferedAmount=0;
    events.get('bufferedamountlow')();
    await drain;
    assert.equal(events.size,0);
    old.dc.onclose();
    timeout();
    assert.equal(c.dc,next.dc);
    assert.equal(unloadBlocked(peer),true);
    assert.equal(next.lock.released,0);
    const entered=gate(),release=gate();
    home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
    home.api.request=async(path,opts)=>{
        if(opts.method==='PUT'){entered.resolve();await release.promise;}
        return {res:Response.json({success:true})};
    };
    const relay=home.app.shareFileRelay(c.file);
    await entered.promise;
    assert.equal(win.app.relayUploads,1);
    c.handleControl({event:'received'});
    assert.equal(win.app.rtcTransferActive,false);
    assert.equal(win.app.transferActive,true);
    assert.equal(next.lock.released,1);
    release.resolve();
    await relay;
    assert.equal(win.app.relayUploads,0);
    assert.equal(win.app.transferActive,false);
});

test('三审 隔离 HTTP 普通换人清空旧队列，确认游标后新配对可收发当前信令',async t=>{
    const {app,code,sender,receiver,join,poll}=await httpPair(t);
    const signal=(peer,message,pairSeq)=>app.request('/api/rtc/send',{
        headers:{'X-Pabu-Rtc-Token':peer.token},body:{code,message,pairSeq}
    });
    const initial=await poll(sender);
    assert.equal((await signal(sender,{type:'offer',sdp:'prior'})).status,200);
    const left=await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}});
    assert.equal(left.status,200);
    const response=await join();
    assert.equal(response.status,200);
    const next=await response.json();
    assert.notEqual(next.token,receiver.token);
    const changed=await poll(sender,initial.next);
    assert.deepEqual(changed.messages.map(m=>m.event),['peer-left','peer-joined']);
    assert.deepEqual((await poll(sender,changed.next)).messages,[]);
    assert.equal((await signal(receiver,{type:'answer',sdp:'prior'})).status,403);
    for(const message of [{type:'offer',sdp:'current'},{type:'candidate',candidate:{candidate:'candidate-B'}},
        {type:'control',event:'start'},{type:'control',event:'relay-pending'}]){
        assert.equal((await signal(sender,message,changed.messages[1].seq)).status,200);
    }
    const inbox=await poll(next);
    assert.deepEqual(inbox.messages.map(m=>m.sdp||m.candidate?.candidate||m.event),
        ['current','candidate-B','start','relay-pending']);
    assert.equal((await signal(next,{type:'answer',sdp:'answer-B'})).status,200);
    assert.deepEqual((await poll(sender,changed.next)).messages.map(m=>m.sdp),['answer-B']);
});

test('三审 等待接收确认时恢复可见可重获唤醒锁，确认后停止申请',async()=>{
    const peer=client();
    const {lock}=await sendTail(peer);
    lock.onRelease();
    const next=screenLock();
    let requests=0;
    peer.navigator.wakeLock.request=async()=>{requests++;return next;};
    peer.events.get('visibilitychange')();
    await tick();
    assert.equal(peer.c.wakeLock,next);
    assert.equal(peer.timers.get(peer.c.saveTimer),120000);
    assert.equal(unloadBlocked(peer),true);
    peer.c.handleControl({event:'received'});
    peer.events.get('visibilitychange')();
    await tick();
    assert.equal(requests,1);
    assert.equal(next.released,1);
    assert.equal(unloadBlocked(peer),false);
});

function guardedHome(peer){
    const home=homepage();
    peer.win.app=home.app;
    home.app.setLocalStatus=()=>{};
    home.app.localSettingsChanged=()=>false;
    home.app.bindLocalNavigation();
    return home;
}

for(const phase of ['部分写入','末片等待写入','部分内存']){
    test('异常清理 隔离 HTTP 先收到中转准备再仅关闭通道 '+phase,async t=>{
        const {left,right,poll,receiver}=await httpPair(t,2);
        const home=guardedHome(right);
        const {c,views,navigator,advance,calls}=right;
        const dc=channel(),lock=screenLock(),write=gate();
        navigator.wakeLock={request:async()=>lock};
        let aborted=0,closed=0;
        c.pollController=new AbortController();
        if(phase!=='部分内存'){
            c.streaming=true;
            c.writable={write:()=>write.promise,async abort(){aborted++;},async close(){closed++;}};
        }
        c.bindChannel(dc);
        dc.onmessage({data:JSON.stringify({type:'meta',size:2,name:'fixture'})});
        dc.onmessage({data:new Uint8Array([1])});
        if(phase==='末片等待写入'){
            dc.onmessage({data:new Uint8Array([2])});
            dc.onmessage({data:JSON.stringify({type:'done'})});
        }
        await tick();
        assert.equal(c.wakeLock,lock);
        assert.ok(unloadBlocked(right)&&unloadBlocked(home));
        assert.equal((await left.c.sendControl('relay-pending')).ok,true);
        const page=await poll(receiver);
        for(const msg of page.messages)await c.handleSignal(msg);
        assert.ok(c.fallbackPending);
        dc.close();dc.onclose();
        assert.equal(c.transferring,false);
        assert.equal(unloadBlocked(right),false);
        assert.equal(unloadBlocked(home),false);
        assert.equal(lock.released,1);
        assert.equal(aborted,phase==='部分内存'?0:1);
        assert.equal(c.receivedChunks.length,0);
        assert.equal(c.writable,null);
        assert.equal(c.pollController.signal.aborted,false);
        assert.match(views.at(-1).status,/正在改用/);
        write.resolve();await tick();
        assert.equal(closed,0);
        assert.equal(calls.length,0);
        await advance(900000);
        assert.match(views.at(-1).status,/等待中转码超时/);
        assert.equal(lock.released,1);
        assert.equal((await left.c.sendControl('relay',{code:'tiger-123'})).ok,true);
        for(const msg of (await poll(receiver,page.next)).messages)await c.handleSignal(msg);
        assert.deepEqual(right.redirects,['/f/tiger-123']);
    });
}

test('异常清理 当前轮文件读取自身 AbortError 释放保护，手动拒绝中转零上传',async()=>{
    const peer=client();
    const home=guardedHome(peer);
    const {c,navigator,views,calls}=peer;
    const dc=channel(),lock=screenLock(),reading=gate();
    navigator.wakeLock={request:async()=>lock};
    c.sas='1234';
    c.file.slice=()=>({arrayBuffer:()=>reading.promise});
    dc.bufferedAmount=0;
    c.bindChannel(dc);
    c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    home.app.showUiDialog=async()=>false;
    const task=c.startSending();
    await tick();
    assert.ok(unloadBlocked(peer)&&unloadBlocked(home));
    reading.reject(new DOMException('源文件读取中止','AbortError'));
    await task;
    assert.equal(c.transferring,false);
    assert.equal(unloadBlocked(peer),false);
    assert.equal(unloadBlocked(home),false);
    assert.equal(lock.released,1);
    assert.equal(dc.readyState,'closed');
    assert.match(views.at(-1).status,/读取中止|发送失败/);
    assert.ok(views.at(-1).buttons.some(b=>b.action==='fallback'));
    assert.deepEqual(calls.map(r=>r.message?.event),['start']);
    assert.deepEqual(home.requests,[]);
    await c.fallback();
    assert.deepEqual(home.requests,['/api/file/limits']);
    assert.deepEqual(home.results,[]);
});

for(const stage of ['等待','确认中','上传中','已取消']){
    test('异常清理 隔离 HTTP 超时后的迟到回执 '+stage,async t=>{
        const {app,left,right,poll,sender,join}=await httpPair(t);
        const {c,views,notices,advance}=left;
        const home=guardedHome(left);
        liveRelay(app,home);
        const entered=gate(),resume=gate(),writes=[];
        const {post,request}=home.api;
        home.api.post=async(path,...args)=>{writes.push(path);return post(path,...args);};
        home.api.request=async(path,opts)=>{
            const response=await request(path,opts);
            writes.push(opts.method);
            if(opts.method==='PUT'){entered.resolve();await resume.promise;}
            return response;
        };
        if(stage==='确认中')home.app.showUiDialog=async()=>{
            entered.resolve();await resume.promise;return {choices:{ttl:'15'}};
        };
        c.options.onFallback=home.app.shareFileRelay.bind(home.app);
        c.overlay={remove(){}};
        const {lock}=await sendTail(left);
        await advance(120000);
        assert.match(views.at(-1).status,/超时/);
        assert.equal(lock.released,1);
        assert.deepEqual(writes,[]);
        let task;
        if(stage==='确认中'||stage==='上传中'){
            task=c.fallback();
            await entered.promise;
            assert.equal(c.overlay,null);
        }
        assert.equal((await right.c.sendControl('received')).closed,true);
        const receipt=(await poll(sender)).messages.find(m=>m.event==='received');
        assert.ok(receipt);
        if(stage==='已取消'){c.cancel();await c.termination;}
        const before=views.length;
        await c.handleSignal(receipt);
        const protectedNow=unloadBlocked(home);
        resume.resolve();await task;
        assert.equal((await join()).status,410);
        assert.equal(protectedNow,stage==='上传中');
        assert.equal(unloadBlocked(home),false);
        assert.equal(left.calls.some(r=>r.message?.event==='relay'),false);
        assert.deepEqual(home.results,[]);
        if(stage==='上传中'){
            assert.ok(writes.includes('DELETE'));
            assert.ok(!writes.some(p=>p.endsWith('/finish')));
        }else assert.deepEqual(writes,[]);
        if(stage==='已取消'){
            assert.equal(views.length,before);
            assert.ok(!c.finished);
        }else{
            assert.equal(c.finished,true);
            if(stage==='等待')assert.match(views.at(-1).status,/确认接收/);
            else assert.ok(notices.some(m=>m.includes('确认接收')));
        }
        assert.equal(lock.released,1);
    });
}

test('异常清理 迟到确认的延时关闭不得关闭相同发送凭据的下一轮',async()=>{
    const peer=client();
    await sendTail(peer);
    await peer.advance(120000);
    peer.c.handleControl({event:'received'});
    peer.c.onPeerLeft();
    const next=await sendTail(peer);
    await peer.advance(1500);
    assert.equal(peer.c.dc,next.dc);
    assert.equal(peer.c.closed,false);
    assert.ok(unloadBlocked(peer));
    assert.equal(next.lock.released,0);
});

test('异常清理 隔离 HTTP 迟到确认撤销已提交中转，独立上传保留真实首页卸载保护',async t=>{
    const {app,left,right,poll,sender}=await httpPair(t);
    const home=guardedHome(left);
    liveRelay(app,home);
    const {post,request}=home.api;
    const hold=gate(),started=gate(),published=gate(),deliver=gate();
    let independent;
    home.api.request=async(path,opts)=>{
        const result=await request(path,opts);
        if(opts.method==='PUT'&&!independent){
            independent=path.split('/')[3];
            started.resolve();
            await hold.promise;
        }
        return result;
    };
    home.api.post=async(path,body,opts)=>{
        const result=await post(path,body,opts);
        if(path.endsWith('/finish')&&result.code!==independent){
            published.resolve(result.code);
            await deliver.promise;
        }
        return result;
    };
    const upload=home.app.shareFileRelay({...left.c.file,name:'independent'});
    await started.promise;
    await sendTail(left);
    await left.advance(120000);
    assert.ok(unloadBlocked(home));
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const fallback=left.c.fallback();
    const code=await published.promise;
    assert.notEqual(code,independent);
    assert.equal(home.app.relayUploads,2);
    const exists=async id=>(await home.api.get('/api/file/'+id+'/meta')).exists;
    assert.equal(await exists(code),true);
    await right.c.sendControl('received');
    const receipt=(await poll(sender)).messages.find(m=>m.event==='received');
    assert.ok(receipt);
    await left.c.handleSignal(receipt);
    await left.advance(1500);
    assert.ok(unloadBlocked(home));
    deliver.resolve();await fallback;
    assert.equal(await exists(code),false);
    assert.equal(left.calls.some(r=>r.message?.event==='relay'),false);
    assert.deepEqual(home.results,[]);
    assert.equal(home.app.relayUploads,1);
    assert.ok(unloadBlocked(home));
    hold.resolve();await upload;
    assert.deepEqual(home.results,[independent]);
    assert.equal(await exists(independent),true);
    assert.equal(home.app.relayUploads,0);
    assert.equal(unloadBlocked(home),false);
});

test('异常清理 接收转中转后取消，独立上传保护持续到最后一次写入',async()=>{
    const peer=client('receive',()=>Response.json({ok:true,closed:true}));
    const home=guardedHome(peer);
    const entered=gate(),resume=gate();
    home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
    home.api.request=async(path,opts)=>{
        if(opts.method==='PUT'){entered.resolve();await resume.promise;}
        return {res:Response.json({success:true})};
    };
    const upload=home.app.shareFileRelay(peer.c.file);
    await entered.promise;
    const dc=channel(),c=peer.c;
    c.room={size:2};
    c.bindChannel(dc);
    dc.onmessage({data:JSON.stringify({type:'meta',name:'direct',size:2})});
    dc.onmessage({data:new Uint8Array([1])});
    c.handleControl({event:'relay-pending'});
    dc.onclose();
    assert.equal(unloadBlocked(peer),false);
    assert.ok(unloadBlocked(home));
    c.cancel();await c.termination;
    c.handleControl({event:'relay',code:'stale'});
    await peer.advance(900000);
    assert.deepEqual(peer.redirects,[]);
    assert.ok(unloadBlocked(home));
    assert.deepEqual(peer.calls.map(x=>x.message?.event),['cancel']);
    resume.resolve();await upload;
    assert.equal(unloadBlocked(home),false);
    assert.deepEqual(home.results,['tiger-123']);
});

for(const phase of ['通道','连接','取消','房间失效','迟到写入','迟到关闭']){
    test('C01 隔离 HTTP 部分接收先结束直连 '+phase,async t=>{
        const {left,right,poll,receiver}=await httpPair(t,2);
        const {c,navigator,views,calls,advance}=right;
        const home=guardedHome(right),lock=screenLock(),dc=channel(),hold=gate();
        navigator.wakeLock={request:async()=>lock};
        const disk=phase.startsWith('迟到');
        let aborts=0,closes=0;
        c.pollController=new AbortController();
        c.createPeer(true);
        if(disk){
            c.streaming=true;
            c.writable={write:()=>phase==='迟到写入'?hold.promise:Promise.resolve(),
                async abort(){aborts++;},close(){closes++;return hold.promise;}};
        }
        c.bindChannel(dc);
        dc.onmessage({data:JSON.stringify({type:'meta',size:2,name:'fixture'})});
        dc.onmessage({data:new Uint8Array([1])});
        if(disk){
            dc.onmessage({data:new Uint8Array([2])});
            dc.onmessage({data:JSON.stringify({type:'done'})});
        }else assert.equal(c.receivedChunks.length,1);
        await tick();
        assert.ok(unloadBlocked(home));
        if(phase==='取消'){c.cancel();await c.termination;}
        else if(phase==='房间失效')c.onRoomGone(Error('测试结束'));
        else {
            assert.equal((await left.c.sendControl('relay-pending')).ok,true);
            const page=await poll(receiver);
            if(phase==='连接'){
                c.pc.connectionState='failed';c.pc.onconnectionstatechange();
            }else {dc.close();dc.onclose();}
            assert.equal(c.receivedChunks.length,0);
            for(const msg of page.messages)await c.handleSignal(msg);
            assert.ok(c.fallbackPending);
            assert.equal(c.pollController.signal.aborted,false);
            assert.match(views.at(-1).status,/正在改用/);
            hold.resolve();await tick();
            assert.equal(calls.length,0);
            await advance(900000);
            assert.match(views.at(-1).status,/等待中转码超时/);
            c.cancel();await c.termination;
        }
        assert.equal(c.receivedChunks.length,0);
        assert.equal(c.writable,null);
        assert.equal(aborts,disk?1:0);
        assert.equal(closes,phase==='迟到关闭'?1:0);
        assert.equal(lock.released,1);
        assert.equal(unloadBlocked(home),false);
        assert.equal(calls.some(call=>call.message?.event==='received'),false);
    });
}

for (const mode of ['410','已入队','503','超时','撤销失败','归属变化','不同文件','新配对']) {
    test('C02 隔离 HTTP 送码途中收到直连回执 '+mode,async t=>{
        const entered=gate(),release=gate(),deletes=[];
        const queued=['已入队','超时'].includes(mode);
        let status;
        const {app,left,right,poll,sender,receiver}=await httpPair(t,1,async(call,send)=>{
            if(call.message?.event!=='relay') return send();
            const accepted=queued ? await send() : null;
            entered.resolve(call.message.code);
            await release.promise;
            const result=accepted || (mode==='503'?Response.json({},{status:503}):await send());
            status=result.status;
            return result;
        });
        const home=guardedHome(left);
        liveRelay(app,home);
        const {request,get}=home.api;
        home.api.request=async(path,opts)=>{
            if(opts.method==='DELETE'){
                deletes.push(path);
                if(mode==='撤销失败') return {res:Response.json({},{status:503})};
            }
            return request(path,opts);
        };
        await sendTail(left);
        await left.advance(120000);
        left.c.options.onFallback=(file,notify)=>home.app.shareFileRelay(mode==='不同文件'?{...file}:file,notify);
        const task=left.c.fallback();
        const code=await entered.promise;
        const path='/api/file/'+code;
        const meta=await get(path+'/meta');
        assert.equal(meta.exists,true);
        assert.equal(meta.uploading,false);
        assert.deepEqual((await poll(receiver)).messages.filter(m=>m.event==='relay').map(m=>m.code),queued?[code]:[]);
        if(mode==='归属变化') home.api.get=async url=>url===path+'/meta'?{...meta,expiresAt:meta.expiresAt+1}:get(url);
        await right.c.sendControl('received');
        const receipt=(await poll(sender)).messages.find(m=>m.event==='received');
        assert.ok(receipt);
        await left.c.handleSignal(receipt);
        if(mode==='超时') await left.advance(5000);
        let other;
        if(mode==='新配对'){
            await left.advance(1500);
            left.c.resetSession();
            Object.assign(left.c,{mode:'send',code:'54321',token:'next',active:true});
            left.c.transferActive(true);
            await home.app.shareFileRelay({name:'independent',size:1,slice:()=>({arrayBuffer:async()=>new ArrayBuffer(1)})});
            [other]=home.results;
            assert.ok(other && other!==code);
        }
        release.resolve();
        await task;
        await tick();
        assert.equal(status,queued?200:mode==='503'?503:410);
        assert.deepEqual(home.results,other?[other]:[]);
        if(other){
            assert.equal((await get('/api/file/'+other+'/meta')).exists,true);
            assert.equal(left.c.token,'next');
            assert.ok(unloadBlocked(home));
        }
        const ambiguous=['归属变化','不同文件'].includes(mode);
        assert.deepEqual(deletes,ambiguous?[]:[path]);
        const retained=ambiguous||mode==='撤销失败';
        assert.equal((await get(path+'/meta')).exists,retained);
        assert.equal(/撤销未确认/.test(home.messages.join(' ')),retained);
    });
}

for(const stage of ['初始化被拒','完成回执迟到且文件已变化']){
    test('C02owner 归属未确认禁止撤销 '+stage,async t=>{
        const {app,left,right,poll,sender}=await httpPair(t);
        const home=guardedHome(left);
        liveRelay(app,home);
        const {post,get,request}=home.api;
        const deletes=[];
        home.api.request=(path,opts)=>{
            if(opts.method==='DELETE') deletes.push(path);
            return request(path,opts);
        };
        home.api.post=async(path,body,opts)=>{
            if(stage==='初始化被拒' && path==='/api/file/init') throw new Error('取件码已被占用');
            const result=await post(path,body,opts);
            if(path.endsWith('/finish')){
                await right.c.sendControl('received');
                await left.c.handleSignal((await poll(sender)).messages.find(m=>m.event==='received'));
                home.api.get=async url=>({...await get(url),uploading:true});
            }
            return result;
        };
        left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
        await left.c.fallback();
        await left.c.termination;
        assert.deepEqual(deletes,[]);
        assert.deepEqual(home.results,[]);
        assert.match(home.messages.join(' '),/撤销未确认/);
    });
}

test('C02lost 完成请求已提交且响应丢失时重新核对文件归属',async t=>{
    const {app,left,right,poll,sender}=await httpPair(t);
    const home=guardedHome(left);
    liveRelay(app,home);
    const {post,get,request}=home.api;
    const deletes=[];
    home.api.request=(path,opts)=>{
        if(opts.method==='DELETE') deletes.push(path);
        return request(path,opts);
    };
    home.api.post=async(path,body,opts)=>{
        const result=await post(path,body,opts);
        if(path.endsWith('/finish')){
            await right.c.sendControl('received');
            await left.c.handleSignal((await poll(sender)).messages.find(m=>m.event==='received'));
            home.api.get=async url=>({...await get(url),expiresAt:result.expiresAt+1000});
            throw new Error('响应丢失');
        }
        return result;
    };
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    await left.c.fallback();
    assert.deepEqual(deletes,[]);
    assert.deepEqual(home.results,[]);
    assert.match(home.messages.join(' '),/撤销未确认/);
});

for(const mode of ['回执','取消','过期','无确认','超时'])test('C02final 隔离 HTTP 410 先于轮询交付 '+mode,async t=>{
    const sending=gate(),resume=gate(),held=gate(),deliver=gate(),gone=gate(),checking=gate();
    let polls=0;
    const {app,left,right,poll,sender}=await httpPair(t,1,async(call,send)=>{
        if(call.message?.event==='relay'){
            sending.resolve(call.message.code);await resume.promise;
            const response=await send();gone.resolve(response.status);return response;
        }
        if(call.path==='/api/rtc/poll'){
            if(++polls===1){
                const response=await send();held.resolve(await response.clone().json());
                await deliver.promise;return response;
            }
            checking.resolve();
            if(mode==='超时')return new Promise(()=>{});
            if(mode==='无确认')return Response.json({},{status:410});
            if(mode==='过期')return Response.json({role:'sender',state:'closed',messages:[{type:'control',event:'expired'}]});
        }
        return send();
    });
    const home=guardedHome(left);
    liveRelay(app,home);
    left.c.after=(await poll(sender)).next;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),code=await sending.promise;
    const success=mode==='回执';
    await right.c.sendControl(success?'received':'cancel');
    const loop=left.c.pollLoop();
    assert.ok((await held.promise).messages.some(m=>m.event===(success?'received':'cancelled')));
    resume.resolve();
    assert.equal(await gone.promise,410);
    await Promise.race([checking.promise,task]);
    if(mode==='超时')await left.advance(5000);
    await task;
    deliver.resolve();await loop;
    assert.equal(left.calls.filter(x=>x.message?.event==='relay').length,1);
    assert.equal((await home.api.get('/api/file/'+code+'/meta')).exists,!success);
    assert.deepEqual(home.results,success?[]:[code]);
    assert.equal(left.views.filter(v=>v.status==='接收方已确认接收').length,success?1:0);
    if(!success)assert.match(left.notices.join(' '),/未确认/);
    assert.equal(polls,2);
});

for(const mode of ['未入队','已入队','丢回执','撤销失败','文件不符','拒绝先到','成功先到','丢回执先到','网络异常先到','503先到','超时先到'])test('C02leave 隔离 HTTP 送码期间普通换人 '+mode,async t=>{
    const entered=gate(),release=gate(),deletes=[];
    const queued=['已入队','丢回执','成功先到','丢回执先到'].includes(mode);
    const {app,code,left,sender,receiver,join,poll}=await httpPair(t,1,async(call,send)=>{
        if(call.message?.event!=='relay')return send();
        const accepted=queued?await send():null;
        entered.resolve(call.message.code);await release.promise;
        if(mode.startsWith('丢回执'))throw Error('模拟入队响应丢失');
        if(mode==='网络异常先到')throw Error('模拟离线');
        if(mode==='503先到')return Response.json({},{status:503});
        if(mode==='超时先到')return new Promise(()=>{});
        return accepted||send();
    });
    const home=guardedHome(left);
    liveRelay(app,home);
    const {request,get}=home.api;
    home.api.request=(path,opts)=>{
        if(opts.method==='DELETE'){
            deletes.push(path);
            if(mode==='撤销失败')return {res:Response.json({},{status:503})};
        }
        return request(path,opts);
    };
    left.c.options.onFallback=(file,notify)=>home.app.shareFileRelay(mode==='文件不符'?{...file}:file,notify);
    const initial=await poll(sender);
    left.c.after=initial.next;
    const task=left.c.fallback();
    const old=await entered.promise,path='/api/file/'+old;
    assert.equal((await get(path+'/meta')).exists,true);
    assert.deepEqual((await poll(receiver)).messages.filter(m=>m.event==='relay').map(m=>m.code),queued?[old]:[]);
    const leave=await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}});
    assert.equal(leave.status,200);
    const next=await (await join()).json();
    const changed=await poll(sender,initial.next);
    assert.deepEqual(changed.messages.map(m=>m.event),['peer-left','peer-joined']);
    if(mode.endsWith('先到')){
        release.resolve();
        if(mode==='超时先到')await left.advance(5000);
        await task;
        await left.advance(60000);
        t.diagnostic(JSON.stringify({shown:home.results.includes(old),exists:(await get(path+'/meta')).exists,
            roomDeletes:left.calls.filter(x=>x.method==='DELETE').length,closed:left.c.closed}));
        assert.deepEqual(home.results,[]);
        assert.equal(left.calls.filter(x=>x.method==='DELETE').length,0);
        assert.equal((await get(path+'/meta')).exists,false);
    }
    left.c.startOffer=async()=>{};
    for(const message of changed.messages)await left.c.handleSignal(message);
    left.c.transferActive(true);
    await home.app.shareFileRelay({name:'independent',size:1,slice:()=>({arrayBuffer:async()=>new ArrayBuffer(1)})});
    const independent=home.results.at(-1);
    assert.ok(independent&&independent!==old);
    release.resolve();await task;
    assert.deepEqual(home.results,[independent]);
    assert.deepEqual(deletes,mode==='文件不符'?[]:[path]);
    const retained=['文件不符','撤销失败'].includes(mode);
    assert.equal((await get(path+'/meta')).exists,retained);
    assert.equal(/撤销未确认/.test(home.messages.join(' ')),retained);
    if(mode==='丢回执'||mode.endsWith('先到'))assert.match(home.messages.join(' '),/送达未确认/);
    assert.equal((await get('/api/file/'+independent+'/meta')).exists,true);
    assert.ok(unloadBlocked(home));
    assert.equal(left.c.closed,false);
    assert.equal(left.c.peerJoined,true);
    assert.equal(left.calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal(left.calls.filter(c=>c.message?.event==='relay').length,1);
    assert.deepEqual((await poll(next)).messages,[]);
    if(mode.endsWith('先到')){
        assert.ok((await left.c.sendControl('start')).ok);
        assert.deepEqual((await poll(next)).messages.map(m=>m.event),['start']);
    }
});

test('C02cross 隔离 HTTP 410 终局队列同时含离开和新接收方确认',async t=>{
    const entered=gate(),release=gate();
    const {app,code,left,sender,receiver,join,poll}=await httpPair(t,1,async(call,send)=>{
        if(call.message?.event==='relay'){entered.resolve(call.message.code);await release.promise;}
        return send();
    });
    const home=guardedHome(left);
    liveRelay(app,home);
    left.c.after=(await poll(sender)).next;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),old=await entered.promise;
    assert.equal((await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}})).status,200);
    const next=await (await join()).json();
    assert.equal((await app.request('/api/rtc/send',{headers:{'X-Pabu-Rtc-Token':next.token},
        body:{code,message:{type:'control',event:'received'}}})).status,200);
    assert.deepEqual((await poll(sender,left.c.after)).messages.map(m=>m.event),['peer-left','peer-joined','received']);
    release.resolve();await task;
    assert.equal(left.views.some(v=>v.status==='接收方已确认接收'),false);
    assert.equal((await home.api.get('/api/file/'+old+'/meta')).exists,false);
    assert.deepEqual(home.results,[]);
    assert.match(home.messages.join(' '),/原接收方已离开/);
    assert.equal(left.calls.filter(c=>c.method==='DELETE').length,0);
});

for(const accepted of [false,true])test('C02blind 隔离 HTTP 换人核对失败时保留文件并提示，禁止整房删除，送码入队 '+accepted,async t=>{
    const relay=gate(),release=gate();
    const {app,code,left,receiver,sender,join,poll}=await httpPair(t,1,async(call,send)=>{
        if(call.message?.event==='relay'){
            const response=accepted?await send():null;
            relay.resolve(call.message.code);
            await release.promise;
            if(response)return response;
            throw Error('送码网络中断');
        }
        if(call.path==='/api/rtc/poll')return Response.json({},{status:503});
        return send();
    });
    const home=guardedHome(left);
    liveRelay(app,home);
    left.c.after=(await poll(sender)).next;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),old=await relay.promise;
    assert.equal((await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}})).status,200);
    const next=await (await join()).json();
    release.resolve();await task;
    await left.advance(60000);
    assert.equal(left.calls.filter(x=>x.method==='DELETE').length,0);
    assert.equal(left.calls.filter(x=>x.message?.event==='relay').length,1);
    assert.equal((await poll(next)).state,'paired');
    assert.equal((await home.api.get('/api/file/'+old+'/meta')).exists,true);
    assert.deepEqual(home.results,[old]);
    assert.match(left.notices.join(' '),/送达未确认/);
});

for(const stage of ['送码','410核对','元数据','DELETE'])test('C02guard 单一中转模拟离页保护 '+stage,async t=>{
    const sending=gate(),resume=gate(),checking=gate(),release=gate();
    const {app,left,right,poll,sender}=await httpPair(t,1,async(call,send)=>{
        if(call.message?.event==='relay'){
            sending.resolve(call.message.code);
            await resume.promise;
            const response=await send();
            assert.equal(response.status,410);
            return response;
        }
        if(stage==='410核对'&&call.path==='/api/rtc/poll'){checking.resolve();await release.promise;}
        return send();
    });
    const home=guardedHome(left);
    liveRelay(app,home);
    const {get,request}=home.api;
    home.api.get=async(path,...args)=>{
        if(stage==='元数据'&&path.endsWith('/meta')){checking.resolve();await release.promise;}
        return get(path,...args);
    };
    home.api.request=async(path,opts)=>{
        if(stage==='DELETE'&&opts.method==='DELETE'){checking.resolve();await release.promise;}
        return request(path,opts);
    };
    left.c.after=(await poll(sender)).next;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),code=await sending.promise;
    assert.equal((await right.c.sendControl('received')).closed,true);
    if(stage!=='送码'){
        resume.resolve();
        await Promise.race([checking.promise,task.then(()=>assert.fail('未到达'+stage))]);
    }
    const blocked=unloadBlocked(home),uploads=home.app.relayUploads;
    resume.resolve();release.resolve();await task;
    assert.equal(blocked,true,stage+'等待期间丢失防误关');
    assert.equal(uploads,1);
    assert.equal(home.app.relayUploads,0);
    assert.equal(unloadBlocked(home),false);
    assert.equal((await get('/api/file/'+code+'/meta')).exists,false);
    assert.deepEqual(home.results,[]);
});

for(const event of ['空队列','换人','超时'])test('C02slow 已入队后核对超过界面等待上限 '+event,async()=>{
    const started=gate(),result=gate();
    let checks=0;
    const {c,advance,calls}=client('send',call=>{
        if(call.path==='/api/rtc/poll'){
            if(++checks>1)return Response.json(pairedSnapshot(call.after));
            started.resolve();return result.promise;
        }
        return Response.json({ok:true,closed:call.message?.event==='cancel'});
    });
    c.pairSeq=1;
    let returned=false;
    c.options.onFallback=async(_,notify)=>{await notify('tiger-123');returned=true;};
    const task=c.fallback();
    await started.promise;
    await advance(5000);
    assert.ok(returned);
    await task;
    if(event!=='超时'){
        result.resolve(Response.json(event==='空队列'?pairedSnapshot():{...pairedSnapshot(),next:2,messages:
            [{seq:1,type:'control',event:'peer-left'},{seq:2,type:'control',event:'peer-joined'}]}));
        await tick();
    }
    assert.equal(calls.filter(x=>x.method==='DELETE').length,0);
    assert.equal(calls.filter(x=>x.message?.event==='cancel').length,0);
    await advance(60000);
    assert.equal(calls.filter(x=>x.method==='DELETE').length,0);
    assert.equal(calls.filter(x=>x.message?.event==='cancel').length,event==='空队列'?1:0);
    assert.equal(checks,event==='空队列'?2:1);
});

for(const scenario of ['send','receive','切换','逆序','归零','缺计数','缺候选','低速']){
    test('PAB34 A06 诊断数值 '+scenario,async()=>{
        let now=0;
        const mode=scenario==='receive'?'receive':'send';
        const {c}=client(mode,undefined,{now:()=>now});
        const unit=1024**2;
        c.progressStats={textContent:''};
        const report=(id,bytes)=>new Map([
            ['t',{type:'transport',selectedCandidatePairId:id}],
            ['host',{candidateType:'host'}],['remote',{candidateType:'host'}],
            [id,{type:'candidate-pair',id,localCandidateId:'host',remoteCandidateId:'remote',currentRoundTripTime:0.025,
                bytesSent:mode==='send'?bytes:42,bytesReceived:mode==='receive'?bytes:13}]
        ]);
        let response;
        c.pc={getStats:()=>response};
        const sample=async(at,value)=>{
            now=at;response=value;
            await c.sampleStats();
            assert.equal(c.progressStats.textContent,c.statsText);
            return c.statsText;
        };
        const base='设备直连 · RTT 25 ms';
        assert.equal(await sample(0,report('A',unit)),base);
        if(scenario==='逆序'){
            const wait=gate();
            now=500;response=wait.promise;
            const old=c.sampleStats();
            assert.equal(await sample(1000,report('A',2*unit)),base+' · 1.0 MB/s');
            wait.resolve(report('A',unit+5));await old;
            assert.equal(c.statsText,base+' · 1.0 MB/s');
            assert.equal(await sample(2000,report('A',3*unit)),base+' · 1.0 MB/s');
        }else if(scenario==='切换'){
            assert.equal(await sample(1000,report('B',10*unit)),base);
            assert.equal(await sample(2000,report('B',11*unit)),base+' · 1.0 MB/s');
        }else if(scenario==='归零'){
            assert.equal(await sample(1000,report('A',0)),base);
            assert.equal(await sample(2000,report('A',unit)),base+' · 1.0 MB/s');
        }else if(scenario.startsWith('缺')){
            assert.equal(await sample(1000,report('A',2*unit)),base+' · 1.0 MB/s');
            const missing=scenario==='缺候选';
            assert.equal(await sample(2000,missing?new Map():report('A',undefined)),missing?'':base);
            assert.equal(await sample(3000,report('A',4*unit)),base);
        }else if(scenario==='低速'){
            assert.equal(await sample(2000,report('A',unit+1)),base+' · 0.5 B/s');
        }else assert.equal(await sample(1000,report('A',2*unit)),base+' · 1.0 MB/s');
    });
}

async function elapse(peer,ms){
    const due=[];
    for(const [fn,delay] of peer.timers){
        if(delay<=ms)due.push(fn);
        else peer.timers.set(fn,delay-ms);
    }
    for(const fn of due)if(peer.timers.delete(fn))fn();
    await tick();
}

async function replaceReceiver({app,receiver,code,join}){
    const left=await app.request('/api/rtc/room/'+code,{method:'DELETE',
        headers:{'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}});
    assert.equal(left.status,200);
    const next=await join();
    assert.equal(next.status,200);
    return next.json();
}

async function checkNewPair({app,sender,code,poll,left},next){
    const seq=(!left.c.closed&&left.c.pairSeq)||(await poll(sender)).messages.find(m=>m.event==='peer-joined').seq;
    const send=(peer,message)=>app.request('/api/rtc/send',{
        headers:{'X-Pabu-Rtc-Token':peer.token},body:{code,message,pairSeq:peer===sender?seq:undefined}});
    assert.equal((await send(sender,{type:'control',event:'start'})).status,200);
    assert.deepEqual((await poll(next)).messages.map(m=>m.event),['start']);
    // pollLoop 推进游标后服务端会清除已确认的消息。只记录新配对本次应答，
    // 两个读者读到同一序号时，内容必须一致。
    const seen=[];
    const handle=left.c.handleSignal;
    left.c.handleSignal=function(message){
        seen.push(message);
        return handle.call(this,message);
    };
    try{
        assert.equal((await send(next,{type:'answer',sdp:'fixture-answer'})).status,200);
        const reply=await poll(sender);
        assert.equal(reply.role,'sender');
        const current=[...seen,...reply.messages].filter(m=>m.seq>seq);
        assert.ok(current.length>0,'新配对的应答必须实际到达发送方');
        for(const message of current){
            assert.equal(message.seq,seq+1);
            assert.equal(message.type,'answer');
            assert.equal(message.sdp,'fixture-answer');
        }
    }finally{
        left.c.handleSignal=handle;
    }
}

for(const outcome of ['换人','收到','超时'])test('63慢轮询 隔离 HTTP 延迟两条队列 '+outcome,async t=>{
    const relay=gate(),ready=gate(),held=gate(),deliver=gate();
    let count=0;
    const pair=await httpPair(t,1,async(call,send)=>{
        const response=await send();
        if(call.message?.event==='relay'){
            relay.resolve(call.message.code);await ready.promise;
        }
        if(call.path==='/api/rtc/poll'&&++count<=2){
            if(count===2)held.resolve();
            await deliver.promise;
        }
        return response;
    });
    const {app,left,right,poll,sender}=pair;
    const home=guardedHome(left);
    liveRelay(app,home);
    left.c.after=(await poll(sender)).next;
    left.c.startOffer=async()=>{};
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),old=await relay.promise;
    const meta=()=>home.api.get('/api/file/'+old+'/meta');
    assert.equal((await meta()).exists,true);
    const next=outcome==='换人'?await replaceReceiver(pair):null;
    if(outcome==='收到')assert.equal((await right.c.sendControl('received')).closed,true);
    const loop=left.c.pollLoop();
    ready.resolve();await held.promise;
    await elapse(left,5000);
    const protectedAtFive=unloadBlocked(home);
    await elapse(left,outcome==='超时'?20000:1000);
    deliver.resolve();await task;await tick();
    try{
        const exists=(await meta()).exists;
        t.diagnostic(JSON.stringify({protectedAtFive,exists,closed:left.c.closed,shown:home.results.length}));
        assert.equal(exists,outcome==='超时');
        assert.equal(protectedAtFive,true);
        assert.equal(left.calls.filter(x=>x.message?.event==='relay').length,1);
        assert.equal(left.calls.filter(x=>x.method==='DELETE').length,0);
        assert.deepEqual(home.results,outcome==='超时'?[old]:[]);
        assert.equal(home.app.relayUploads,0);
        if(next){
            assert.equal(left.c.closed,false);
            assert.equal(left.c.peerJoined,true);
            assert.match(home.messages.join(' '),/原接收方已离开/);
            await checkNewPair(pair,next);
        }else if(outcome==='收到')assert.equal(left.views.filter(v=>v.status==='接收方已确认接收').length,1);
        else assert.match(left.notices.join(' '),/未确认/);
    }finally{left.c.close({keepRoom:true});await loop;}
});

for(const timing of ['快速','慢速','原配对'])test('63清房 隔离 HTTP 快照后再次换人 '+timing,async t=>{
    const snapshot=gate(),release=gate();
    let polls=0;
    const pair=await httpPair(t,1,async(call,send)=>{
        const response=await send();
        if(call.path==='/api/rtc/poll'&&++polls===1){
            snapshot.resolve(await response.clone().json());await release.promise;
        }
        return response;
    });
    const {app,left,poll,sender,receiver}=pair;
    const home=guardedHome(left);
    liveRelay(app,home);
    const initial=await poll(sender);
    left.c.after=initial.next;
    left.c.pairSeq=initial.messages[0].seq;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback();
    const first=await snapshot.promise;
    assert.equal(first.state,'paired');
    assert.deepEqual(first.messages,[]);
    const slow=timing==='慢速';
    if(slow){await elapse(left,5000);await elapse(left,15000);}
    release.resolve();await task;
    const [code]=home.results;
    assert.ok(code);
    assert.deepEqual((await poll(receiver)).messages.filter(m=>m.event==='relay').map(m=>m.code),[code]);
    await elapse(left,slow?10000:30000);
    const next=timing==='原配对'?null:await replaceReceiver(pair);
    await elapse(left,slow?50000:30000);
    await left.c.termination;
    assert.equal(left.calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal(left.calls.filter(c=>c.message?.event==='cancel').length,next?0:1);
    assert.equal(polls,2);
    assert.equal(left.calls.filter(c=>c.message?.event==='relay').length,1);
    assert.equal((await home.api.get('/api/file/'+code+'/meta')).exists,true);
    if(next){
        assert.match(left.notices.join(' '),/未清理|保留房间/);
        await checkNewPair(pair,next);
    }else assert.equal((await poll(receiver)).state,'closed');
});

function pairedSnapshot(after=0){
    return {role:'sender',state:'paired',peerPresent:true,messages:[],next:after};
}
for(const phase of ['送码','延时'])for(const kind of ['空正文','损坏','空对象','角色','队列','状态','缺席','事件','超时']){
    test('63结构 '+phase+'核对 '+kind,async()=>{
        let polls=0;
        const started=gate();
        const peer=client('send',call=>{
            if(call.path!=='/api/rtc/poll')return Response.json({ok:true,closed:call.method==='DELETE'});
            if(++polls!==(phase==='送码'?1:2))return Response.json(pairedSnapshot());
            started.resolve();
            if(kind==='超时')return new Promise(()=>{});
            if(kind==='空正文')return new Response('');
            if(kind==='损坏')return new Response('{');
            if(kind==='空对象')return Response.json({});
            const record=pairedSnapshot();
            if(kind==='角色')record.role='receiver';
            if(kind==='队列')delete record.messages;
            if(kind==='状态')record.state='unknown';
            if(kind==='缺席')record.peerPresent=false;
            if(kind==='事件')record.messages=[null];
            return Response.json(record);
        });
        peer.c.pairSeq=1;
        const home=guardedHome(peer);
        home.app.showUiDialog=async()=>({choices:{ttl:'15'}});
        peer.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
        const task=peer.c.fallback();
        await tick();
        if(phase==='送码'&&kind==='超时'){await started.promise;await elapse(peer,5000);await elapse(peer,20000);}
        await task;
        await elapse(peer,60000);
        if(phase==='延时'&&kind==='超时')await elapse(peer,25000);
        await peer.c.termination;
        assert.equal(peer.calls.filter(x=>x.method==='DELETE').length,0);
        assert.equal(peer.calls.filter(x=>x.message?.event==='cancel').length,0);
        assert.equal(peer.calls.filter(x=>x.message?.event==='relay').length,1);
        assert.equal(polls,phase==='送码'?1:2);
        assert.deepEqual(home.results,['tiger-123']);
        assert.match(peer.notices.join(' '),/未确认|未清理|保留房间/);
        assert.equal(unloadBlocked(home),false);
    });
}

for (const event of ['received','peer-left']) test('63原轮询 中转期间拒绝错误角色 '+event,async()=>{
    const peer=client('send',()=>Response.json({...pairedSnapshot(),role:'receiver',state:'closed',
        next:1,messages:[{type:'control',event,seq:1}]}));
    let decisions=0;
    const mark=()=>{decisions++;peer.c.closed=true;};
    Object.assign(peer.c,{fallbackActive:true,confirmRelayReceipt:mark,markRelayDeparture:mark});
    const loop=peer.c.pollLoop();
    await tick();
    peer.c.close({keepRoom:true});
    await peer.advance(1000);
    await loop;
    assert.equal(decisions,0);
    assert.equal(peer.c.after||0,0);
    assert.equal(peer.calls.length,1);
});

for(const manual of [false,true])test('63重试 清房失败后换人 '+(manual?'手动':'自动'),async()=>{
    let polls=0;
    const peer=client('send',call=>{
        if(call.message?.event==='cancel')return Response.json({},{status:503});
        if(call.path!=='/api/rtc/poll')return Response.json({ok:true,closed:false});
        const data=pairedSnapshot(call.after);
        if(++polls===(manual?4:3)){
            data.messages=['peer-left','peer-joined'].map(event=>({type:'control',event,seq:++data.next}));
        }
        return Response.json(data);
    });
    peer.c.pairSeq=5;
    peer.c.after=8;
    peer.c.options.onFallback=async(file,notify)=>notify('tiger-123');
    await peer.c.fallback();
    await elapse(peer,60000);
    await peer.c.termination;
    if(manual)await peer.c.retryTermination();
    assert.equal(peer.calls.filter(call=>call.method==='DELETE').length,0);
    assert.equal(peer.calls.filter(call=>call.message?.event==='cancel').length,manual?2:1);
    assert.equal(peer.calls.filter(call=>call.message?.event==='relay').length,1);
    assert.equal(polls,manual?4:3);
    assert.ok(peer.calls.filter(call=>call.path==='/api/rtc/poll').every(call=>call.after===8));
    assert.match(peer.notices.join(' '),/保留房间/);
});

function statsFixture(mode='send'){
    let now=0, response;
    const {c}=client(mode,undefined,{now:()=>now});
    c.progressStats={textContent:''};
    const connection=()=>({getStats:()=>response,close(){}});
    c.pc=connection();
    const pair=(id,mb,type='host')=>({type:'candidate-pair',id,state:'succeeded',
        localCandidateId:type,remoteCandidateId:'remote',bytesSent:mb*1024**2,currentRoundTripTime:0.025});
    const report=(mb,selected='A')=>new Map([
        ['transport',{type:'transport',selectedCandidatePairId:selected}],
        ['host',{candidateType:'host'}],['remote',{candidateType:'host'}],['relay',{candidateType:'relay'}],
        ['A',pair('A',mb)]
    ]);
    const sample=value=>{
        now+=1000;
        response=value;
        return c.sampleStats();
    };
    const display=c.progressStats;
    const shown=text=>{
        assert.equal(display.textContent,text);
        assert.equal(c.statsText,text);
    };
    return {c,connection,pair,report,sample,shown};
}

for(const scenario of ['当前失败','连续失败','旧成功晚于失败','恢复基线','旧失败晚于成功','换连接','停止采样','关闭']){
    test('PAB34 A06-R01 '+scenario,async()=>{
        const {c,connection,report,sample,shown}=statsFixture();
        const base='设备直连 · RTT 25 ms';
        await sample(report(1));
        await sample(report(2));
        shown(base+' · 1.0 MB/s');
        const fail=()=>sample(Promise.reject(Error('模拟统计失败')));
        if(scenario==='恢复基线'){
            await fail();
            await sample(report(10));
            shown(base);
            await sample(report(11));
            shown(base+' · 1.0 MB/s');
            return;
        }
        if(scenario==='当前失败'||scenario==='连续失败'){
            await fail();
            if(scenario==='连续失败')await fail();
        }else{
            const pending=gate();
            const old=sample(pending.promise);
            if(scenario==='旧成功晚于失败'){
                await fail();
                pending.resolve(report(8));
            }else{
                if(scenario==='换连接'){c.stopStats();c.pc=connection();}
                if(scenario==='停止采样')c.stopStats();
                if(scenario==='关闭')c.close({keepRoom:true});
                else {
                    await sample(report(4));
                    await sample(report(5));
                }
                pending.reject(Error('迟到失败'));
                await old;
                if(scenario!=='关闭'){
                    shown(base+' · 1.0 MB/s');
                    await sample(report(6));
                    shown(base+' · 1.0 MB/s');
                    return;
                }
            }
            await old;
        }
        shown('');
        assert.equal(c.statsSample,null);
    });
}

for(const scenario of ['选中缺失','多个成功','残留提名','选中恢复','显式优先','兼容提名','兼容成功']){
    test('PAB34 A06-R02 '+scenario,async()=>{
        const {c,pair,report,sample,shown}=statsFixture();
        const host='设备直连 · RTT 25 ms';
        const turn='TURN 中继 · RTT 25 ms';
        await sample(report(1));
        await sample(report(2));
        shown(host+' · 1.0 MB/s');
        const partial=report(3,'B');
        if(scenario==='兼容成功'){
            partial.delete('transport');
            await sample(partial);
            shown(host+' · 1.0 MB/s');
            return;
        }
        if(scenario==='兼容提名'){
            delete partial.get('transport').selectedCandidatePairId;
            partial.set('B',{...pair('B',8,'relay'),nominated:true});
            await sample(partial);
            shown(turn);
            assert.equal(c.statsSample.pairId,'B');
            return;
        }
        if(scenario==='多个成功')partial.set('C',pair('C',4,'relay'));
        if(scenario==='残留提名'||scenario==='显式优先')partial.get('A').nominated=true;
        if(scenario==='显式优先')partial.set('B',pair('B',8,'relay'));
        await sample(partial);
        if(scenario==='显式优先'){
            shown(turn);
            assert.equal(c.statsSample.pairId,'B');
            return;
        }
        shown('');
        assert.equal(c.statsSample,null);
        if(scenario==='选中恢复'){
            partial.set('B',pair('B',10,'relay'));
            await sample(partial);
            shown(turn);
            partial.set('B',pair('B',11,'relay'));
            await sample(partial);
            shown(turn+' · 1.0 MB/s');
        }
    });
}

for(const lane of ['原轮询','额外核对'])for(const [kind,state,events,skip] of [
    ['仍配对','paired',['received']],
    ['等待','waiting',['received']],
    ['确认后取消','closed',['received','cancelled']],
    ['确认后离开','closed',['received','peer-left']],
    ['取消后确认','closed',['cancelled','received']],
    ['重复确认','closed',['received','received']],
    ['缺少接收方','closed',['received']],
    ['离开后缺少加入','closed',['peer-left','received']],
    ['换人逆序','closed',['peer-joined','peer-left','received']],
    ['重复离开','closed',['peer-left','peer-left','peer-joined','received']],
    ['缺少终态','closed',['peer-left','peer-joined']],
    ['换人确认','closed',['peer-left','peer-joined','received']],
    ['真实确认','closed',['received']],
    ['缺队首','closed',['received'],0],
    ['缺中间项','closed',['candidate','received'],1],
    ['离开后缺项','closed',['peer-left','peer-joined','received'],1],
    ['已配对再次加入','closed',['peer-joined','received'],null],
    ['清队列跳号','closed',['peer-left','peer-joined','received'],null]
])test((skip===undefined?'76C02':'88C02')+' 隔离 HTTP '+lane+' '+kind,async t=>{
    const relay=gate(),release=gate();
    let snapshot;
    const pair=await httpPair(t,1,async(call,send)=>{
        if(call.path==='/api/rtc/poll'){
            if(call.after>=snapshot.next)return Response.json({code:'closed'},{status:410});
            return Response.json(snapshot);
        }
        const res=await send();
        if(call.message?.event==='relay'){relay.resolve(call.message.code);await release.promise;}
        return res;
    });
    const {app,left,right,sender,poll}=pair;
    const home=guardedHome(left);
    liveRelay(app,home);
    const request=home.api.request,deletes=[];
    home.api.request=(path,opts)=>{
        if(opts.method==='DELETE')deletes.push(path);
        return request(path,opts);
    };
    const after=left.c.after=(await poll(sender)).next;
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const task=left.c.fallback(),code=await relay.promise;
    const meta=()=>home.api.get('/api/file/'+code+'/meta');
    assert.equal((await meta()).exists,true);
    const valid=kind==='真实确认',cleared=kind==='清队列跳号',changed=kind==='换人确认'||cleared;
    if(valid||changed){
        if(changed){
            if(cleared){
                const stale=await app.request('/api/rtc/send',{headers:{'X-Pabu-Rtc-Token':pair.receiver.token},
                    body:{code:pair.code,message:{type:'candidate',candidate:null}}});
                assert.equal(stale.status,200);
            }
            const next=await replaceReceiver(pair);
            const sent=await app.request('/api/rtc/send',{headers:{'X-Pabu-Rtc-Token':next.token},
                body:{code:pair.code,message:{type:'control',event:'received'}}});
            assert.equal(sent.status,200);
            left.c.startOffer=async()=>{};
        }else assert.equal((await right.c.sendControl('received')).closed,true);
        snapshot=await poll(sender,after);
        assert.deepEqual(snapshot.messages.map(m=>m.event),events);
    }else snapshot={role:'sender',state,peerPresent:state!=='waiting'&&kind!=='缺少接收方',
        messages:events.map((event,i)=>({type:'control',event,seq:after+i+1})),next:after+events.length};
    if(cleared)assert.equal(snapshot.messages[0].seq,after+2);
    if(Number.isInteger(skip)){
        if(kind==='缺中间项')snapshot.messages[0]={type:'candidate',candidate:null,seq:after+1};
        for(const entry of snapshot.messages.slice(skip))entry.seq++;
        snapshot.next++;
    }
    const loop=lane==='原轮询'?left.c.pollLoop():null;
    await tick();
    const guarded=unloadBlocked(home),cursor=left.c.after;
    release.resolve();await task;
    left.c.close({keepRoom:true});await left.advance(1000);await loop;
    const successes=left.views.filter(v=>v.status==='接收方已确认接收').length;
    const exists=(await meta()).exists;
    t.diagnostic(JSON.stringify({successes,exists,deletes:deletes.length,guarded,cursor,after}));
    assert.equal(guarded,true);
    assert.equal(successes,valid?1:0);
    assert.equal(exists,!(valid||changed));
    assert.deepEqual(deletes,valid||changed?['/api/file/'+code]:[]);
    assert.deepEqual(home.results,valid||changed?[]:[code]);
    assert.equal(left.calls.filter(c=>c.message?.event==='relay').length,1);
    assert.equal(left.calls.filter(c=>c.method==='DELETE').length,0);
    assert.equal(unloadBlocked(home),false);
    if(changed)assert.match(home.messages.join(' '),/原接收方已离开/);
    if(!valid&&!changed){
        assert.equal(cursor,after);
        assert.match(left.notices.join(' '),/未确认/);
    }
});

test('76C02 原轮询矛盾回执保留游标并重试真实终态',async()=>{
    let reads=0;
    const peer=client('send',call=>{
        assert.equal(call.after,0);
        return Response.json({...pairedSnapshot(),state:++reads===1?'paired':'closed',
            next:1,messages:[{type:'control',event:'received',seq:1}]});
    });
    let receipts=0;
    Object.assign(peer.c,{fallbackActive:true,confirmRelayReceipt(){receipts++;}});
    const loop=peer.c.pollLoop();
    await tick();
    assert.equal(receipts,0);
    assert.match(peer.notices.join(' '),/未确认/);
    await peer.advance(1000);await loop;
    assert.equal(receipts,1);
    assert.equal(reads,2);
    assert.equal(peer.c.after,1);
});

for(const mode of ['跨批','同批','溢出'])test('88C02 服务端真实队列消费与游标 '+mode,async()=>{
    const store=createRtcSessionStore({limits:{maxQueue:mode==='溢出'?2:10,pollTimeoutMs:5}});
    const room=store.create({size:1,name:'合成'});
    const poll=after=>store.poll(room.code,room.token,after).promise;
    const snapshot=vm.runInNewContext(source.replace('const transfer = new RtcTransfer();', 'return senderSnapshot;'),{window:{}});
    const first=store.join(room.code);
    const initial=await poll(0);
    assert.deepEqual(initial.messages.map(m=>[m.seq,m.event]),[[1,'peer-joined']]);
    assert.ok(snapshot(initial,0,false));
    assert.deepEqual(await poll(0),initial);
    const empty=await poll(initial.next);
    assert.deepEqual(empty.messages,[]);
    assert.equal(empty.next,1);
    assert.ok(snapshot(empty,1,true).steady);
    const candidate=()=>store.send(room.code,first.token,{type:'candidate',candidate:null});
    candidate();candidate();
    if(mode==='溢出'){
        candidate();
        const closed=await poll(1);
        assert.deepEqual(closed.messages.map(m=>m.seq),[2,3,4]);
        assert.equal(closed.messages.at(-1).event,'overflow');
        const parsed=snapshot(closed,1,true);
        assert.ok(parsed);
        assert.equal(parsed.receipt,null);
        assert.throws(()=>store.poll(room.code,room.token,4),{status:410});
        return;
    }
    store.leave(room.code,first.token);
    if(mode==='跨批'){
        const leave=await poll(1);
        assert.deepEqual(leave.messages.map(m=>[m.seq,m.event]),[[4,'peer-left']]);
        assert.ok(snapshot(leave,1,true).departed);
    }
    const next=store.join(room.code);
    store.send(room.code,next.token,{type:'control',event:'received'});
    const split=mode==='跨批',after=split?4:1;
    const final=await poll(after);
    assert.deepEqual(final.messages.map(m=>m.seq),split?[5,6]:[4,5,6]);
    const parsed=snapshot(final,after,!split);
    assert.ok(parsed);
    assert.equal(parsed.departed,!split);
    assert.equal(parsed.receipt?.event,split?'received':undefined);
});

for(const split of [false,true])for(const phase of ['分片','完成','主动取消'])
test('R99 隔离 HTTP 未配对独立中转 '+(split?'跨批':'同批')+phase,{timeout:10000},async t=>{
    const joined=gate(),leave=gate(),processed=gate(),stop=gate(),batches=[];
    const {app,left,code,join}=await httpPair(t,1,async(call,send)=>{
        if(call.path!=='/api/rtc/poll')return send();
        if(call.after===1){joined.resolve();await leave.promise;}
        if(call.after===2){
            processed.resolve();
            await stop.promise;
            throw new DOMException('结束轮询','AbortError');
        }
        const res=await send();
        const data=await res.clone().json();
        batches.push(data.messages.map(m=>[m.seq,m.event]));
        return res;
    },false);
    const transfer=await independentUpload(app,left,phase);
    const receiver=await (await join()).json();
    assert.equal(receiver.role,'receiver');
    let loop;
    if(split){loop=left.c.pollLoop();await joined.promise;}
    const res=await app.request('/api/rtc/room/'+code,{method:'DELETE',headers:{
        'X-Pabu-Rtc-Token':receiver.token,Origin:app.base,'X-Pabu-Request':'1'}});
    assert.equal(res.status,200);
    if(split)leave.resolve();
    else loop=left.c.pollLoop();
    await processed.promise;
    await transfer.finish();
    stop.resolve();
    await loop;
    // 普通离开清空尚未交付的加入事件，离开标记继续使用第二个序号。
    assert.deepEqual(batches,split?[[[1,'peer-joined']],[[2,'peer-left']]]:[[[2,'peer-left']]]);
});

for(const terminal of ['cancelled','expired','410','received','overflow'])for(const phase of ['分片','完成','主动取消'])
test('R108 隔离 HTTP 独立中转房间终态 '+terminal+' '+phase,{timeout:10000},async t=>{
    const expires=terminal==='expired'||terminal==='410';
    let observed;
    const {app,left,right,code,join}=await httpPair(t,1,async(call,send)=>{
        const response=await send();
        if(call.path==='/api/rtc/poll'){
            const data=await response.clone().json();
            observed=response.status===410?'410':data.messages.at(-1)?.event;
        }
        return response;
    },false,expires?{PABU_RTC_WAITING_TTL:'1'}:{});
    const transfer=await independentUpload(app,left,phase);
    if(expires){
        await new Promise(resolve=>setTimeout(resolve,10));
        // 加入先触发过期会留下 expired。发送方轮询先触发时直接收到 410。
        if(terminal==='expired')assert.equal((await join()).status,410);
    }else{
        const receiver=await (await join()).json();
        assert.equal(receiver.role,'receiver');
        Object.assign(right.c,{code,token:receiver.token,room:receiver.room});
        if(terminal==='cancelled'){
            right.c.onAction('cancel');
            await right.c.termination;
            assert.deepEqual(right.calls.map(x=>x.message?.event),['cancel']);
        }else if(terminal==='received'){
            // 合成对端主动提交控制事件，未发生真实直连保存。
            assert.equal((await right.c.sendControl('received')).closed,true);
        }else{
            // 合成应答触发服务端队列字节上限。
            for(let i=0;i<4;i++){
                const reply=await right.c.sendSignal({type:'answer',sdp:'a'.repeat(65536)});
                assert.equal(reply.closed,i===3);
            }
        }
    }
    await left.c.pollLoop();
    assert.equal(observed,terminal);
    assert.equal((await join()).status,410);
    const ended=left.c.closed&&!left.c.active&&!left.c.pollController;
    await transfer.finish();
    assert.equal(ended,true);
    assert.equal(left.calls.filter(x=>x.method==='DELETE').length,0);
});

async function independentUpload(app,left,phase){
    const home=guardedHome(left);
    liveRelay(app,home);
    const {request,post,get}=home.api,entered=gate(),release=gate(),deletes=[];
    let cancel,fileCode;
    home.app.showTransferProgress=(_,stopUpload)=>{
        cancel=stopUpload;
        return {update(){},close(){}};
    };
    home.api.post=async(path,body,opts)=>{
        const data=await post(path,body,opts);
        if(path==='/api/file/init')fileCode=body.code;
        if(phase==='完成'&&path.endsWith('/finish')){entered.resolve();await release.promise;}
        return data;
    };
    home.api.request=async(path,opts)=>{
        if(opts.method==='DELETE')deletes.push(path);
        const response=await request(path,opts);
        if(phase!=='完成'&&opts.method==='PUT'){entered.resolve();await release.promise;}
        return response;
    };
    left.c.file.slice=()=>({arrayBuffer:async()=>new Uint8Array([42]).buffer});
    left.c.options.onFallback=home.app.shareFileRelay.bind(home.app);
    const round=left.c.round,upload=left.c.fallback();
    await entered.promise;
    assert.ok(fileCode&&unloadBlocked(home));
    return {finish:async()=>{
        const protectedDuring=unloadBlocked(home);
        if(phase==='主动取消')cancel();
        release.resolve();
        await upload;
        assert.equal(protectedDuring,true);
        assert.equal(unloadBlocked(home),false);
        assert.equal(home.app.relayUploads,0);
        assert.equal(left.calls.filter(x=>x.message).length,0);
        assert.equal(left.views.some(v=>v.status==='接收方已确认接收'),false);
        assert.doesNotMatch([...left.notices,...home.messages].join(' '),/已确认接收/);
        const base='/api/file/'+fileCode;
        const exists=(await get(base+'/meta')).exists;
        if(phase==='主动取消'){
            assert.deepEqual(home.results,[]);
            assert.deepEqual(deletes,[base]);
            assert.equal(exists,false);
            return;
        }
        assert.deepEqual({exists,deleted:deletes.length,shown:home.results.length,originalRound:left.c.round===round},
            {exists:true,deleted:0,shown:1,originalRound:true});
        assert.deepEqual(home.results,[fileCode]);
        assert.match(left.notices.join(' '),/手动分享/);
        const accessInfo=await (await app.request(base+'/access',{body:{}})).json();
        assert.ok(accessInfo.token);
        const download=()=>app.request(base+'/download',{headers:{'X-Pabu-Grant':accessInfo.token}});
        const response=await download();
        assert.equal(response.status,200);
        const encrypted=new Uint8Array(await response.arrayBuffer());
        const html=await (await app.request('/f/'+fileCode)).text();
        const functions=html.slice(html.indexOf('async function deriveKey()'),html.indexOf('async function download()'));
        const plain=await vm.runInNewContext(functions+'\ndecryptChunks(encrypted)',{code:fileCode,accessInfo,crypto,TextEncoder,encrypted});
        assert.deepEqual([...plain],[42]);
        assert.equal((await download()).status,403);
        assert.equal((await get(base+'/meta')).exists,false);
    }};
}

test('R108 隔离 HTTP 跨批逐条分发迟到确认只结束原房间',async t=>{
    const {app,left,right,code,join,poll,sender}=await httpPair(t,1,null,false);
    const transfer=await independentUpload(app,left,'完成');
    const receiver=await (await join()).json();
    Object.assign(right.c,{code,token:receiver.token});
    const first=await poll(sender);
    assert.equal(first.messages[0].event,'peer-joined');
    await left.c.handleSignal(first.messages[0]);
    assert.equal((await right.c.sendControl('received')).closed,true);
    const last=await poll(sender,first.next);
    assert.equal(last.state,'closed');
    assert.equal(last.messages[0].event,'received');
    await left.c.handleSignal(last.messages[0]);
    await transfer.finish();
    assert.equal(left.c.closed,true);
    assert.equal(left.c.active,false);
});

test('PAB34 I01 接收端恢复采样，进度只跟随实际接收分片',async()=>{
    const {c,report,sample,shown}=statsFixture('receive');
    delete c.updateProgress;
    c.progressBar={style:{}};
    c.progressStatus={textContent:''};
    c.room={size:8};
    c.onChannelMessage(JSON.stringify({type:'meta',size:8}));
    c.onChannelMessage(new Uint8Array(2));
    const receive=mb=>{
        const stats=report(12);
        Object.assign(stats.get('A'),{bytesReceived:mb*1024**2,currentRoundTripTime:0.032});
        stats.get('remote').candidateType='relay';
        return sample(stats);
    };
    const link='TURN 中继 · RTT 32 ms';
    await receive(1);
    await receive(2);
    shown(link+' · 1.0 MB/s');
    await sample(Promise.reject(Error('合成接收采样中断')));
    shown('');
    assert.equal(c.progressBar.style.width,'25%');
    assert.equal(c.progressStatus.textContent,'正在接收 25%（2 B / 8 B）');
    await receive(9);
    shown(link);
    await receive(11);
    shown(link+' · 2.0 MB/s');
    assert.equal(c.progressBar.style.width,'25%');
    c.onChannelMessage(new Uint8Array(6));
    assert.equal(c.progressBar.style.width,'100%');
    assert.equal(c.progressStatus.textContent,'正在接收 100%（8 B / 8 B）');
});

for(const missing of ['host','remote'])test('PAB34 I01 单侧 host 缺少 '+missing,async()=>{
    const {report,sample,shown}=statsFixture();
    await sample(report(1));
    const partial=report(2);
    partial.delete(missing);
    await sample(partial);
    shown('RTT 25 ms · 1.0 MB/s');
    await sample(report(3));
    shown('设备直连 · RTT 25 ms · 1.0 MB/s');
});

for(const selected of [true,false])test('PAB34 I01 失败候选对 显式选中='+selected,async()=>{
    const {c,report,sample,shown,pair}=statsFixture();
    await sample(report(1));
    await sample(report(2));
    const failed=report(8);
    Object.assign(failed.get('A'),{state:'failed',nominated:true});
    if(selected)failed.set('B',pair('B',10,'relay'));
    else failed.delete('transport');
    await sample(failed);
    shown('');
    assert.equal(c.statsSample,null);
    await sample(report(11));
    shown('设备直连 · RTT 25 ms');
    await sample(report(12));
    shown('设备直连 · RTT 25 ms · 1.0 MB/s');
});

test('PAB34 I01 时间戳回退不能污染下一次吞吐',async()=>{
    const {report,sample,shown}=statsFixture();
    const at=(timestamp,mb)=>{
        const stats=report(mb);
        stats.get('A').timestamp=timestamp;
        return sample(stats);
    };
    const link='设备直连 · RTT 25 ms';
    await at(1000,1);
    await at(2000,2);
    shown(link+' · 1.0 MB/s');
    await at(1500,0.5);
    shown(link);
    await at(3000,3);
    shown(link+' · 1.0 MB/s');
});

test('PAB34 I01 回退报告的旧 RTT 不覆盖较新链路信息',async()=>{
    const {report,sample,shown}=statsFixture();
    const latest=report(2),older=report(1);
    latest.get('A').timestamp=2000;
    Object.assign(older.get('A'),{timestamp:1000,currentRoundTripTime:0.095});
    await sample(latest);
    await sample(older);
    shown('设备直连 · RTT 25 ms');
});

test('PAB34 I01 报告时间戳缺失时按本机时钟重新采样',async()=>{
    const {report,sample,shown}=statsFixture();
    const stamped=report(1);
    stamped.get('A').timestamp=100000;
    await sample(stamped);
    await sample(report(2));
    shown('设备直连 · RTT 25 ms');
    await sample(report(3));
    shown('设备直连 · RTT 25 ms · 1.0 MB/s');
    stamped.get('A').timestamp=103000;
    stamped.get('A').bytesSent=4*1024**2;
    await sample(stamped);
    shown('设备直连 · RTT 25 ms');
});

for(const mode of ['send','receive']){
    test('PAB34 I01-A 缺计数后拒绝旧链路与速率基线 '+mode,async()=>{
        const {c,report,sample}=statsFixture(mode);
        const field=mode==='send'?'bytesSent':'bytesReceived';
        const readings=[];
        for(const [timestamp,mb,rtt] of [[2000,null,25],[1000,1,95],[3000,5,30],[4000,6,30]]){
            const stats=report(17);
            const selected=stats.get('A');
            Object.assign(selected,{timestamp,currentRoundTripTime:rtt/1000});
            if(mb===null)delete selected[field];
            else selected[field]=mb*1024**2;
            if(timestamp===1000)selected.localCandidateId='relay';
            await sample(stats);
            assert.equal(c.progressStats.textContent,c.statsText);
            readings.push(c.statsText);
        }
        assert.deepEqual(readings,[
            '设备直连 · RTT 25 ms','设备直连 · RTT 25 ms',
            '设备直连 · RTT 30 ms','设备直连 · RTT 30 ms · 1.0 MB/s'
        ]);
    });
}

for(const change of ['候选','时钟','失败','停止','换连接']){
    test('PAB34 I01-A 缺计数后的时间边界清理 '+change,async()=>{
        const {c,report,pair,sample,shown,connection}=statsFixture();
        const first=report(1);
        first.get('A').timestamp=9000;
        delete first.get('A').bytesSent;
        await sample(first);
        shown('设备直连 · RTT 25 ms');
        if(change==='失败'){
            const failed=report(1);
            failed.get('A').state='failed';
            await sample(failed);
            shown('');
        }
        if(change==='停止'||change==='换连接'){
            c.stopStats();
            shown('');
            if(change==='换连接')c.pc=connection();
        }
        const id=change==='候选'?'B':'A';
        for(const mb of [1,2]){
            const stats=report(10,id);
            const next=pair(id,mb,'relay');
            if(change!=='时钟')next.timestamp=mb*1000;
            stats.set(id,next);
            await sample(stats);
            shown('TURN 中继 · RTT 25 ms'+(mb===2?' · 1.0 MB/s':''));
        }
    });
}

function joinSignal(seq){ return {type:'control',event:'peer-joined',seq}; }

test('配对代次 正式建连与候选绑定加入序号，旧建连迟到失效',async()=>{
    const {c,win,calls}=client();
    const wait=gate();
    let n=0;
    Object.assign(win.RTCPeerConnection.prototype,{
        createDataChannel:()=>channel(),
        createOffer:()=>++n===1?wait.promise:{sdp:'new'},
        async setLocalDescription(offer){this.localDescription=offer;}
    });
    c.peerJoined=false;
    await c.handleSignal(joinSignal(1));
    const ice=c.pc.onicecandidate;
    ice({candidate:null});
    c.onPeerLeft();
    await c.handleSignal(joinSignal(7));
    await tick();
    ice({candidate:null});
    wait.resolve({sdp:'old'});
    await tick();
    c.pc.onicecandidate({candidate:null});
    await c.sendControl('start');
    assert.deepEqual(calls.map(x=>[x.message.sdp||x.message.event||x.message.type,x.pairSeq]),
        [['candidate',1],['new',7],['candidate',7],['start',7]]);
});

for(const status of [200,409])test('配对代次 旧回执失效 '+status,async()=>{
    const held=gate();
    const {c,calls}=client('send',()=>held.promise);
    c.peerJoined=false;
    c.startOffer=async()=>{};
    await c.handleSignal(joinSignal(1));
    const reply=c.sendControl('start');
    c.onPeerLeft();
    await c.handleSignal(joinSignal(5));
    held.resolve(Response.json(status===200?{ok:true}:{code:'pair_changed'},{status}));
    assert.equal(await reply,undefined);
    assert.equal(calls.length,1);
    assert.equal(c.peerJoined,true);
    assert.equal(c.closed,false);
});

for(const phase of ['准备拒绝','送码拒绝','同意前换人'])test('配对代次 中转'+phase,async()=>{
    const {c,calls}=client('send',call=>call.message?.event===(phase==='准备拒绝'?'relay-pending':'relay')
        ?Response.json({code:'pair_changed'},{status:409}):Response.json({ok:true,closed:false}));
    c.peerJoined=false;
    c.startOffer=async()=>{};
    await c.handleSignal(joinSignal(5));
    let uploads=0,departed=false;
    c.options.onFallback=async(file,notify)=>{
        uploads++;
        if(phase==='同意前换人'){
            c.onPeerLeft();
            await c.handleSignal(joinSignal(9));
        }
        await notify('tiger-123');
        departed=notify.departedFile()===file;
    };
    await c.fallback();
    assert.equal(uploads,phase==='准备拒绝'?0:1);
    assert.equal(departed,phase!=='准备拒绝');
    assert.equal(c.closed,false);
    assert.deepEqual(calls.map(x=>[x.message?.event,x.pairSeq]),phase==='送码拒绝'?
        [['relay-pending',5],['relay',5]]:[['relay-pending',5]]);
});

test('配对代次 隔离 HTTP 旧准备被拒，重配后同意中转仅送当前接收方',async t=>{
    const pair=await httpPair(t);
    const {sender,poll,left:{c,calls}}=pair;
    c.peerJoined=false;
    c.startOffer=async()=>{};
    const first=await poll(sender);
    await c.handleSignal(first.messages[0]);
    const next=await replaceReceiver(pair);
    let consent=0;
    c.options.onFallback=async(file,notify)=>{
        consent++;
        await notify('tiger-123');
    };
    await c.fallback();
    assert.equal(consent,0);
    assert.equal(c.closed,false);
    assert.deepEqual((await poll(next)).messages,[]);
    const changed=await poll(sender,first.next);
    for(const message of changed.messages)await c.handleSignal(message);
    c.after=changed.next;
    await poll(sender,c.after);
    await c.fallback();
    assert.equal(consent,1);
    assert.deepEqual(calls.filter(x=>x.message).map(x=>[x.message.event,x.pairSeq]),[
        ['relay-pending',first.messages[0].seq],['relay-pending',changed.messages[1].seq],['relay',changed.messages[1].seq]]);
    assert.deepEqual((await poll(next)).messages.map(x=>x.event),['relay-pending','relay']);
    assert.equal(calls.some(x=>x.method==='DELETE'),false);
});

for(const [phase,attempt] of [['首次',1],['网络补发',2],['手动重试',3]]){
    for(const result of ['换人','空窗','原配对'])test('整房R1 隔离 HTTP 最终核对后'+phase+result,{timeout:10000},async t=>{
        let attempts=0,next,delivered;
        const snapshots=[];
        const pair=await httpPair(t,1,async(call,send)=>{
            if(call.path==='/api/rtc/poll'){
                const response=await send();
                snapshots.push(await response.clone().json());
                return response;
            }
            if(call.method!=='DELETE'&&call.message?.event!=='cancel')return send();
            if(++attempts<attempt)throw Error('模拟清理请求未送达');
            // 请求已序列化，最后一轮核对已经返回，此处只延迟实际交付。
            if(result==='换人')next=await replaceReceiver(pair);
            if(result==='空窗'){
                const leave=await pair.app.request('/api/rtc/room/'+pair.code,{method:'DELETE',
                    headers:{'X-Pabu-Rtc-Token':pair.receiver.token,Origin:pair.app.base,'X-Pabu-Request':'1'}});
                assert.equal(leave.status,200);
            }
            const reply=await send();
            delivered=reply.status;
            return reply;
        });
        const {left,sender,receiver,poll,join}=pair;
        const {c,calls}=left;
        c.peerJoined=false;
        c.startOffer=async()=>{};
        const initial=await poll(sender);
        await c.handleSignal(initial.messages[0]);
        c.after=initial.next;
        c.options.onFallback=(_,notify)=>notify('tiger-123');
        await c.fallback();
        assert.deepEqual((await poll(receiver)).messages.map(x=>x.event),['relay-pending','relay']);
        await elapse(left,60000);
        await c.termination;
        if(attempt===3){
            assert.equal(typeof c.retryTermination,'function');
            const retry=c.onAction('retry-end');
            c.onAction('retry-end');
            await retry;
        }
        assert.equal(attempts,attempt);
        assert.equal(snapshots.length,attempt+1);
        assert.ok(snapshots.every(s=>s.state==='paired'&&s.messages.length===0&&s.next===initial.next));
        const state=(await poll(next||sender, next?0:initial.next)).state;
        t.diagnostic(JSON.stringify({attempts,delivered,state}));
        assert.equal(state,result==='换人'?'paired':result==='空窗'?'waiting':'closed');
        if(result==='原配对'){
            assert.equal(delivered,200);
            assert.equal((await join()).status,410);
        }else{
            assert.equal(delivered,409);
            assert.match(left.notices.join(' '),/保留房间/);
            if(!next)next=await (await join()).json();
            await checkNewPair(pair,next);
        }
        assert.equal(c.retryTermination,null);
        assert.equal(c.active,false);
        assert.equal(c.transferring,false);
        assert.equal(calls.filter(x=>x.method==='DELETE').length,0);
        assert.equal(calls.filter(x=>x.message?.event==='relay').length,1);
        assert.deepEqual(calls.filter(x=>x.message?.event==='cancel').map(x=>x.pairSeq),
            Array(attempt).fill(initial.messages[0].seq));
    });
}

test('整房R1 缺少加入序号保留房间',async()=>{
    const peer=client('send',call=>call.path==='/api/rtc/poll'?Response.json(pairedSnapshot()):
        Response.json({ok:true,closed:call.method==='DELETE'}));
    peer.c.options.onFallback=(_,notify)=>notify('tiger-123');
    await peer.c.fallback();
    await elapse(peer,60000);
    await peer.c.termination;
    assert.equal(peer.calls.some(x=>x.method==='DELETE'||x.message?.event==='cancel'),false);
    assert.match(peer.notices.join(' '),/保留房间/);
});

test('整房R1 隔离 HTTP 重配后保留加入序号和独立轮询游标',async t=>{
    const pair=await httpPair(t);
    const {app,code,sender,left,poll,join}=pair;
    const next=await replaceReceiver(pair);
    const answer=await app.request('/api/rtc/send',{headers:{'X-Pabu-Rtc-Token':next.token},
        body:{code,message:{type:'answer',sdp:'current'}}});
    assert.equal(answer.status,200);
    const batch=await poll(sender);
    assert.deepEqual(batch.messages.map(x=>x.event||x.type),['peer-left','peer-joined','answer']);
    const seq=batch.messages[1].seq;
    assert.ok(seq>1&&batch.next>seq);
    left.c.startOffer=async()=>{};
    for(const message of batch.messages)await left.c.handleSignal(message);
    left.c.after=batch.next;
    await poll(sender,batch.next);
    left.c.options.onFallback=(_,notify)=>notify('tiger-123');
    await left.c.fallback();
    await elapse(left,60000);
    await left.c.termination;
    assert.deepEqual(left.calls.filter(x=>x.path==='/api/rtc/poll').map(x=>x.after),[batch.next,batch.next]);
    assert.deepEqual(left.calls.filter(x=>x.message?.event==='cancel').map(x=>x.pairSeq),[seq]);
    assert.equal(left.calls.some(x=>x.method==='DELETE'),false);
    assert.equal((await poll(next)).state,'closed');
    assert.equal((await join()).status,410);
});

test('080 仅新版发送失败允许重配，旧房间确认关闭后只新建一次', async () => {
    const end = gate();
    const {c,win,calls,views}=client('send',call=>call.method==='DELETE'?end.promise:
        Response.json({code:'54321',token:'second',room:{}}));
    c.pollLoop=()=>{};
    c.onConnectionFailed('直连失败');
    const actions=()=>Array.from(views.at(-1).buttons,b=>b.action);
    assert.deepEqual(actions(),['fallback','cancel']);
    win.app={v3:true};
    c.onConnectionFailed('直连失败');
    assert.deepEqual(actions(),['retry-direct','fallback','cancel']);
    const run=c.onAction('retry-direct');
    c.onAction('retry-direct');
    await tick();
    assert.equal(calls.length,1);
    assert.equal(calls[0].token,'first');
    end.resolve(Response.json({ok:true,closed:true,role:'sender'}));
    await run;
    assert.equal(calls.length,2);
    assert.equal(c.code,'54321');
    assert.equal(c.started,false);
    assert.equal(c.sas,'');
    assert.equal(c.peerJoined,false);
    assert.equal(c.active,true);
});
test('080 未确认关闭、取消和迟到建房回执不能引发发送',async()=>{
    const late=gate();
    let confirmed=false;
    const {c,win,calls}=client('send',call=>call.method==='DELETE'?
        Response.json({ok:true,closed:confirmed,role:'sender'}):late.promise);
    win.app={v3:true};
    c.onConnectionFailed('发送失败');
    await c.onAction('retry-direct');
    assert.equal(calls.length,1);
    confirmed=true;
    const run=c.onAction('retry-direct');
    await tick();
    assert.equal(calls.length,3);
    c.cancel();
    late.resolve(Response.json({code:'54321',token:'second'}));
    await run;
    assert.equal(c.active,false);
    assert.equal(calls.at(-1).method,'DELETE');
    assert.equal(calls.at(-1).token,'second');
});

test('A04 reported time is monotone, exclusive and contains no private fields',()=>{
    let now=0;
    const {c}=client('send',undefined,{now:()=>now});
    c.beginTrace();
    c.waitReason({credit:true,buffer:true});
    now=20;
    c.waitReason({read:true});
    now=10;
    c.waitReason({read:true});
    now=30;
    c.waitReason({});
    const d=c.diagnostics();
    assert.equal(d.wait.credit,20);
    assert.equal(d.wait.read,10);
    assert.equal(d.overlap,20);
    assert.ok(!JSON.stringify(d).includes(c.token));
});

test('兼容直连空闲立即写，繁忙时只合并排队分片，尾批关闭后回执',async()=>{
    const {c,calls}=client('receive');
    const gateWrite=gate(), closing=gate(), writes=[];
    const n=16384;
    c.beginTrace();
    Object.assign(c,{streaming:true,receivedBytes:0,expected:17*n+7,receivedChunks:[],
        writable:{
            async write(bytes) {
                writes.push(bytes);
                if(writes.length===1) await gateWrite.promise;
            },
            async close() {await closing.promise;}
        }});
    const first=new Uint8Array(n);
    c.onChannelMessage(first);
    await tick();
    assert.equal(writes.length,1);
    for(let i=1;i<=16;i++) c.onChannelMessage(new Uint8Array(n).fill(i));
    c.onChannelMessage(new Uint8Array(7).fill(17));
    const done=c.finishReceive();
    await tick();
    assert.equal(writes.length,1);
    assert.equal(c.diagnostics().written,0);
    gateWrite.resolve();
    await tick();
    assert.deepEqual(writes.map(b=>b.byteLength),[n,16*n,7]);
    for(let i=0;i<16;i++) assert.ok(writes[1].subarray(i*n,(i+1)*n).every(b=>b===i+1));
    assert.ok(writes[2].every(b=>b===17));
    assert.equal(c.diagnostics().written,c.expected);
    assert.equal(calls.length,0);
    closing.resolve();
    await done;
    await c.termination;
    assert.deepEqual(calls.map(x=>x.message.event),['received']);
});

test('兼容直连中途选盘，补写和后续分片各计一次',async()=>{
    const {c,win}=client('receive');
    const n=16384, writes=[], pending=gate();
    c.beginTrace();
    Object.assign(c,{receivedBytes:0,expected:4*n,receivedChunks:[]});
    win.showSaveFilePicker=async()=>({createWritable:async()=>({
        async write(data){writes.push(data);await pending.promise;}
    })});
    for(let i=0;i<3;i++) c.onChannelMessage(new Uint8Array(n).fill(i));
    await c.chooseSaveTarget();
    assert.equal(c.diagnostics().peak,3*n);
    c.onChannelMessage(new Uint8Array(n).fill(3));
    assert.equal(c.diagnostics().written,0);
    pending.resolve();
    await c.writeChain;
    assert.equal(c.diagnostics().written,4*n);
    assert.equal(c.receivedBytes,4*n);
    assert.equal(c.receivedChunks.length,0);
    assert.equal(c.pendingWrite,null);
    const bytes=Buffer.concat(writes);
    for(let i=0;i<4;i++) assert.ok(bytes.subarray(i*n,(i+1)*n).every(b=>b===i));
});

test('兼容直连合并写入失败，后续排队批次全部停止且不计成功量',async()=>{
    const {c,calls}=client('receive');
    c.beginTrace();
    const events=[];
    c.streaming=true;
    c.writable={async write(data){events.push(data.length);throw Error('disk full');},
        async abort(){events.push('abort');}};
    for(let i=0;i<34;i++) c.writeChunk(new Uint8Array([i]));
    await c.writeChain;
    assert.deepEqual(events,[16,'abort']);
    assert.equal(c.pendingWrite,null);
    assert.equal(c.diagnostics().written,0);
    assert.equal(calls.length,0);
});

test('A03 legacy suspended write does not throttle incoming bytes',async()=>{
    const {c}=client('receive');
    const pending=gate();
    Object.assign(c,{streaming:true,writable:{write:()=>pending.promise},receivedBytes:0,expected:5*1024*1024});
    for(let i=0;i<320;i++) c.onChannelMessage(new Uint8Array(16384));
    assert.equal(c.receivedBytes,5242880);
    pending.resolve();
    await c.writeChain;
});

test('A02 R15 only selected pair establishes a path and missing samples stay unknown',async()=>{
    const {c}=client();
    const report=new Map();
    c.pc={getStats:async()=>report};
    c.beginTrace();
    report.set('pair',{id:'pair',type:'candidate-pair',state:'succeeded',localCandidateId:'a',remoteCandidateId:'b'});
    report.set('a',{candidateType:'host'});
    report.set('b',{candidateType:'host'});
    await c.sampleStats();
    assert.equal(c.diagnostics().first,'unknown');
    report.set('transport',{type:'transport',selectedCandidatePairId:'pair'});
    await c.sampleStats();
    assert.equal(c.diagnostics().last,'direct');
    report.set('b',{candidateType:'relay'});
    await c.sampleStats();
    report.clear();
    await c.sampleStats();
    assert.deepEqual([...c.diagnostics().paths],['unknown','direct','relay']);
    assert.equal(c.diagnostics().last,'unknown');
});

test('B04 single flight retains early ICE and reuses original tx on lost acknowledgement',async()=>{
    const ack=gate();
    const {c,calls}=client('send',call=>call.path.endsWith('/ice')
        ? Response.json({policy:'direct-or-turn',generation:0,iceServers:[]}) : call.tx===1?ack.promise:Response.json({ok:true,acceptedThrough:call.tx}));
    c.pairSeq=7;
    c.installPair({caps:['signal2'],generation:0,pairSeq:7,policy:'direct-or-turn'});
    const candidate={type:'candidate',candidate:{candidate:'candidate:early',sdpMid:'0'}};
    c.sendSignal(candidate);
    c.sendSignal({type:'offer',sdp:'a=mid:0'});
    c.sendSignal(candidate);
    c.sendSignal({type:'candidate',candidate:{candidate:'',sdpMid:'0'}});
    await tick();
    assert.deepEqual(calls.filter(x=>x.message).map(x=>x.tx),[1]);
    ack.resolve(Response.json({ok:true,acceptedThrough:1}));
    await tick();
    assert.deepEqual(calls.filter(x=>x.message).map(x=>x.tx),[1,2,3]);
    assert.ok(calls.every(x=>x.pairSeq===7 && x.generation===0));
});

test('B03 no peer object needed to time out an unresponsive configuration',async()=>{
    const {c,advance,views}=client('send',()=>new Promise(()=>{}));
    c.pairSeq=1;
    c.installPair({caps:['signal2'],pairSeq:1,policy:'direct-or-turn',generation:0});
    await advance(25000);
    assert.equal(c.pc,null);
    assert.match(views.at(-1).status,/超时/);
});

test('B04 lost reply retries the same envelope and stops after acknowledgement',async()=>{
    let attempts=0;
    const {c,calls,advance}=client('send',call=>{
        if(!call.message)return Response.json({policy:'direct-or-turn',generation:0,iceServers:[]});
        if(++attempts===1)throw Error('synthetic response loss');
        return Response.json({ok:true,acceptedThrough:1});
    });
    c.pairSeq=1;
    c.installPair({caps:['signal2'],pairSeq:1,policy:'direct-or-turn',generation:0});
    const pending=c.sendSignal({type:'offer',sdp:'fixture'});
    await tick();
    await advance(250);
    await pending;
    assert.equal(attempts,2);
    assert.deepEqual(calls[1],calls[2]);
});

test('B05 duplicate snapshots, wrong generation and embedded candidates are isolated',async()=>{
    const {c}=client('receive',()=>Response.json({policy:'direct-or-turn',iceServers:[],generation:0}));
    c.pairSeq=4;
    c.installPair({caps:['signal2'],generation:0,pairSeq:4,policy:'direct-or-turn'});
    const seen=[];
    c.handleOffer=async()=>seen.push('offer');
    c.handleCandidate=async m=>seen.push(m.candidate.candidate);
    const apply=(tx,message,generation=0)=>c.handleSignal({pairSeq:4,generation,tx,...message});
    const ice=candidate=>({type:'candidate',candidate:{candidate,sdpMid:'0'}});
    const offer={type:'offer',sdp:'a=mid:0\r\na=candidate:included\r\n'};
    await apply(1,offer);await apply(1,offer);
    await apply(2,ice('candidate:included'));
    await apply(3,ice('candidate:late'),1);
    await apply(3,ice('candidate:current'));
    await apply(4,ice(''));
    assert.deepEqual(seen,['offer','candidate:current','']);
    c.after=1;
    const data={role:'receiver',state:'paired',peerPresent:true,next:2,messages:[{seq:2,type:'offer'}]};
    assert.ok(c.validSnapshot(data));
    assert.equal(c.validSnapshot({...data,next:3,messages:[{seq:3,type:'offer'}]}),false);
});

test('B03 short TTL cannot start and an expired binding ignores successful ICE',async()=>{
    for(const late of [true,false]){
        const gateIce=gate();
        const {c,views}=client('send',()=>gateIce.promise);
        c.pairSeq=1;
        c.installPair({caps:['signal2'],generation:0,pairSeq:1,policy:'direct-or-turn'});
        const pending=c.link.config;
        if(late)c.onPeerLeft();
        gateIce.resolve(Response.json({generation:0,policy:'direct-or-turn',turnTtlMs:late?600000:30000,
            iceServers:[{urls:'turn:127.0.0.1:9'}]}));
        assert.equal(await pending,false);
        assert.equal(c.config.iceServers,undefined);
        if(!late)assert.match(views.at(-1).status,/有效期/);
    }
});

const fixedId='0123456789abcdef0123456789abcdef';
function fixedClient(mode,respond,size=1,clock){
    const ctx=client(mode,respond,clock);
    const {c}=ctx;
    Object.assign(c,{dc:channel(),pc:{sctp:{maxMessageSize:16384},close(){}},sas:'ABCD',
        pairSeq:1,room:{size},config:{maxFileBytes:268435456},incoming:{size},receivedBytes:0,expected:null,
        receivedChunks:[],link:{enabled:true,fixed:true,policy:'direct-or-turn'}});
    c.dc.bufferedAmount=0;
    c.file.size=size;
    c.file.slice=(start,end)=>({arrayBuffer:async()=>new ArrayBuffer(end-start)});
    c.beginTrace();
    c.openFixed(fixedId);
    ctx.frame=(type,fields={})=>c.onChannelMessage(JSON.stringify({type,transferId:fixedId,...fields}));
    if(mode==='receive')ctx.frame('prepare',{size});
    return ctx;
}

test('C01 R03 zero reads until user action and confirmed start',async()=>{
    const ack=gate();
    const {c,frame,calls}=fixedClient('send',()=>ack.promise);
    let reads=0;
    c.file.slice=()=>({arrayBuffer:async()=>{reads++;return new ArrayBuffer(1);}});
    await c.startSending();
    assert.equal(calls.length,0);
    frame('ready',{mode:'download',limit:1});
    assert.equal(reads,0);
    const run=c.startSending();
    await tick();
    assert.equal(reads,0);
    ack.resolve(Response.json({ok:true,closed:false}));
    await run;
    assert.equal(reads,1);
    assert.deepEqual(c.dc.sent.map(x=>typeof x==='string'?JSON.parse(x).type:'chunk'),['prepare','meta','chunk','done']);
    assert.equal(c.finished,false);
    c.close({keepRoom:true});
});

test('C02 R03 late start and duplicate done cannot repeat download or receipt',async()=>{
    const {c,calls,frame}=fixedClient('receive',()=>Response.json({ok:true,closed:true}));
    c.readyFixed('download');
    frame('meta',{size:1});
    c.handleControl({event:'start',transferId:fixedId});
    c.onChannelMessage(new Uint8Array([42]));
    frame('done');frame('done');
    await c.termination;
    assert.equal(calls.length,1);
    assert.equal(calls[0].message.outcome,'download_requested');
    assert.equal(calls[0].message.transferId,fixedId);
});

test('C02 R06 disk result only after close, failures never download',async()=>{
    for(const failure of ['write','close','none']){
        const {c,calls,frame}=fixedClient('receive',()=>Response.json({ok:true,closed:true}));
        const closing=gate();
        c.writable={async write(){if(failure==='write')throw Error('full');},async close(){await closing.promise;if(failure==='close')throw Error('denied');},async abort(){}};
        c.streaming=true;
        c.readyFixed('disk');
        frame('meta',{size:1});
        c.onChannelMessage(new Uint8Array([42]));
        frame('done');
        await tick();
        assert.equal(calls.length,0);
        closing.resolve();
        await tick();
        assert.equal(calls.length,failure==='none'?1:0);
        if(calls.length)assert.equal(calls[0].message.outcome,'disk_closed');
    }
});

test('C04 R05 R14 stalled writer, full window, short tail and ordered drain',async()=>{
    const budget=4194304;
    const {c,calls,frame}=fixedClient('receive',()=>Response.json({ok:true,closed:true}),budget+1);
    const write=gate();
    let written=0;
    c.writable={async write(data){await write.promise;written+=data.length;},async close(){},async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');
    frame('meta',{size:budget+1});
    for(let i=0;i<256;i++)c.onChannelMessage(new Uint8Array(16384));
    assert.equal(c.diagnostics().peak,budget);
    assert.equal(c.dc.sent.length,1);
    write.resolve();await tick();
    assert.equal(written,budget);
    c.onChannelMessage(new Uint8Array([1]));
    frame('done');await tick();
    assert.equal(written,budget+1);
    assert.equal(calls.length,1);
});

test('C04 invalid window, early binary and excess data stop',()=>{
    for(const bad of ['ready','binary','zero','over']){
        const {c,frame}=fixedClient(bad==='ready'?'send':'receive');
        if(bad==='ready')frame('ready',{mode:'disk',limit:2});
        else {
            if(bad!=='binary'){c.readyFixed('download');frame('meta',{size:1});}
            c.onChannelMessage(new Uint8Array(bad==='zero'?0:2));
        }
        assert.equal(c.dc,null);
    }
});

test('C03 R07 result timeout never infers success and permits explicit query',async()=>{
    let recovered=false;
    const {c,frame,calls,advance,views}=fixedClient('send',call=>call.path.endsWith('/result') ?
        Response.json(recovered?{state:'finished',reason:'received',outcome:'download_requested'}:{state:'unknown'}) :
        Response.json({ok:true,closed:false}));
    frame('ready',{mode:'download',limit:1});
    await c.startSending();
    await advance(120000);
    assert.equal(c.finished,false);
    assert.match(views.at(-1).status,/未知/);
    recovered=true;
    await c.verifyResult(c.flow);
    assert.equal(c.finished,true);
    assert.match(views.at(-1).status,/已发起浏览器下载/);
    assert.equal(calls.filter(x=>x.message?.event==='start').length,1);
});

test('C03 R08 lost receipt response verifies local result with authenticated lookup',async()=>{
    const {c,frame,views,calls}=fixedClient('receive',call=>{
        if(call.path.endsWith('/result'))return Response.json({state:'finished',reason:'received',outcome:'download_requested'});
        throw Error('lost');
    });
    c.overlay={};
    c.readyFixed('download');
    frame('meta',{size:1});
    c.onChannelMessage(new Uint8Array([1]));
    frame('done');
    await c.termination;
    assert.equal(calls.at(-1).path,'/api/rtc/result');
    assert.match(views.at(-1).hint,/已核实/);
});

test('C05 R04 late picker stream is aborted on cancellation',async()=>{
    const {c,win}=fixedClient('receive');
    let aborted=0;
    const stream=gate();
    win.showSaveFilePicker=async()=>({createWritable:()=>stream.promise});
    const picker=c.chooseSaveTarget();
    await tick();
    const dc=c.dc;
    c.close({keepRoom:true});
    stream.resolve({async abort(){aborted++;}});
    await picker;
    assert.equal(aborted,1);
    assert.equal(dc.sent.length,0);
});

test('C05 no progress at 30 and 90 seconds',async()=>{
    const {c,frame,advance,views}=fixedClient('receive');
    c.readyFixed('download');frame('meta',{size:1});
    c.progressStatus={};
    c.flow.progress-=30001;
    await advance(1000);
    assert.match(c.progressStatus.textContent,/等待/);
    c.flow.progress-=60001;
    await advance(1000);
    assert.equal(c.dc,null);
    assert.match(views.at(-1).status,/停滞/);
});

test('C05 fingerprint change during start registration stops before body',async()=>{
    const ack=gate();
    const {c,frame}=fixedClient('send',()=>ack.promise);
    const dc=c.dc;
    frame('ready',{mode:'download',limit:1});
    const sending=c.startSending();
    c.pc.remoteDescription={sdp:'a=fingerprint:sha-256 00:AA'};
    ack.resolve(Response.json({ok:true,closed:false}));
    await sending;
    assert.equal(c.dc,null);
    assert.equal(dc.sent.length,1);
});

test('C04 one-byte remainder, smaller SCTP and wrong credit cannot increase budget',async()=>{
    const {c,frame}=fixedClient('send',()=>Response.json({ok:true,closed:false}),1025);
    c.pc.sctp.maxMessageSize=512;
    frame('ready',{mode:'disk',limit:1025});
    const dc=c.dc;
    await c.startSending();
    assert.deepEqual(dc.sent.filter(x=>typeof x!=='string').map(x=>x.byteLength),[512,512,1]);
    c.close({keepRoom:true});
    const ctx=fixedClient('send',undefined,5000000);
    ctx.frame('ready',{mode:'disk',limit:4194304});
    ctx.c.flow.phase='body';
    ctx.frame('credit',{written:1,limit:4194305});
    assert.equal(ctx.c.dc,null);
});

test('B03 refresh near expiry once even with simultaneous readiness checks',async()=>{
    let now=0;
    const {c,calls}=client('send',()=>Response.json({policy:'direct-or-turn',generation:0,
        iceServers:[{urls:'turn:127.0.0.1:9'}],turnTtlMs:65000}),{now:()=>now});
    c.pairSeq=1;
    c.installPair({caps:['signal2'],generation:0,pairSeq:1,policy:'direct-or-turn'});
    await c.link.config;
    now=6000;
    assert.deepEqual(await Promise.all([c.connectionReady(c.link),c.connectionReady(c.link)]),[true,true]);
    assert.equal(calls.length,2);
});

test('C03 peer departure after done keeps outcome unknown and prevents a new transfer',async()=>{
    const {c,frame,views}=fixedClient('send',call=>Response.json(call.message?{ok:true,closed:false}:{state:'unknown'}));
    frame('ready',{mode:'download',limit:1});
    await c.startSending();
    c.handleControl({event:'peer-left'});
    await tick();
    assert.equal(c.sentBytes,1);
    assert.match(views.at(-1).status,/未知/);
    assert.equal(c.retryBinding??null,null);
    assert.ok(c.started);
    c.close({keepRoom:true});
});

test('R14 feedback congestion retains one update and advances only after send',async()=>{
    const {c,frame,advance}=fixedClient('receive',undefined,4194305);
    c.writable={async write(){},async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');frame('meta',{size:4194305});
    c.dc.bufferedAmount=1048576;
    for(let i=0;i<256;i++)c.onChannelMessage(new Uint8Array(16384));
    await tick();
    assert.equal(c.flow.limit,4194304);
    assert.equal(c.dc.sent.length,1);
    c.dc.bufferedAmount=0;
    await advance(40);
    assert.equal(c.dc.sent.length,2);
    assert.equal(c.flow.limit,4194305);
    assert.equal(JSON.parse(c.dc.sent[1]).written,4194304);
    c.close({keepRoom:true});
});

test('C05 suspended file preparation revalidates pair and does not read',async()=>{
    const {c,frame,events}=fixedClient('send',call=>Response.json({policy:'direct-or-turn',generation:0,iceServers:[]}));
    frame('ready',{mode:'download',limit:1});
    events.get('freeze')();
    await c.startSending();
    assert.equal(c.started,false);
    await c.resumeFixed();
    assert.equal(c.flow.phase,'ready');
    assert.equal(c.sentBytes,0);
    c.close({keepRoom:true});
});

test('C03 channel loss with pending save keeps independent receipt protection',async()=>{
    const {c,frame}=fixedClient('send',call=>Response.json(call.message?{ok:true,closed:false}:{state:'pending'}));
    frame('ready',{mode:'download',limit:1});
    await c.startSending();
    await c.onConnectionFailed('channel closed');
    assert.equal(c.transferring,true);
    assert.equal(c.finished,false);
    c.close({keepRoom:true});
});

test('B01 R11 legacy fallback commits only dispatched messages and both relay checks observe',async()=>{
    const left=gate();
    const {c,calls}=client('send',()=>Response.json({role:'sender',state:'paired',peerPresent:true,
        messages:[{seq:2,type:'control',event:'peer-left'},{seq:3,type:'control',event:'peer-joined'}],next:3}));
    Object.assign(c,{after:1,fallbackActive:true,pairSeq:1});
    const cursors=[];
    c.handleSignal=async m=>{
        cursors.push(c.after);
        if(m.seq===2) await left.promise;
        else c.closed=true;
    };
    const reading=c.pollLoop();
    await tick();
    assert.equal(c.after,1);
    left.resolve();
    await reading;
    assert.deepEqual(cursors,[1,2]);
    assert.equal(calls[0].observe,undefined);
    const second=client('send',()=>Response.json({role:'sender',state:'paired',peerPresent:true,messages:[],next:1}));
    const sender=second.c;
    Object.assign(sender,{after:1,pairSeq:1,fallbackActive:true});
    sender.sendControl=async()=>({ok:true,closed:false});
    let verify;
    sender.trackTermination=(action,reason,notice,options)=>{verify=options.mayEnd;};
    await sender.sendRelayCode('fixture',()=>true,true);
    assert.equal(await verify(),true);
    assert.deepEqual(second.calls.map(r=>[r.after,r.observe]),[[1,true],[1,true]]);
});

test('修订B P1-01 通道打开使排队和迟到的 ICE 退出建连预算',async()=>{
    const ack=gate();
    const {c}=client('send',call=>call.tx?ack.promise:Response.json({policy:'direct-or-turn',generation:0,iceServers:[]}));
    c.pairSeq=1;
    c.installPair({caps:['signal2'],generation:0,pairSeq:1,policy:'direct-or-turn'});
    const link=c.link;
    await link.config;
    c.queueSignal({type:'offer',sdp:'v=0'});
    c.queueSignal({type:'candidate',candidate:{candidate:'candidate:queued'}});
    await tick();
    c.pc={get localDescription(){return null;}};
    c.dc=channel();
    const open=c.onChannelOpen();
    c.pc=null; // 隔离异步核码，本例只观察打开事件同步建立的边界
    await open;
    c.deadline=-1;
    ack.resolve(Response.json({},{status:503}));
    c.queueSignal({type:'candidate',candidate:{candidate:'candidate:late'}});
    await link.tail;
    assert.equal(link.stopped,undefined);
    assert.equal(c.dc.readyState,'open');
});
test('修订B P2-02 描述前候选溢出显式失败',()=>{
    const {c,views}=client();
    c.link={early:[],tx:0};
    for(let i=0;i<=400;i++)c.queueSignal({type:'candidate',candidate:{candidate:'candidate:'+i}});
    assert.match(views.at(-1)?.status||'',/候选/);
});
test('修订B P2-01 仅直连拒绝与占用分开',async()=>{
    const {c,notices}=client('send',()=>Response.json({code:'policy',error:'仅直连需要新版双方支持'},{status:409}));
    c.active=false;
    c.getConfig=async()=>c.config;
    assert.equal(await c.receive('12345'),false);
    assert.match(notices.at(-1),/仅直连/);
});
test('修订B P1-04 描述失败后同批和下一批控制事件仍由唯一读者消费',async()=>{
    const events=[];
    const {c}=client('receive',({after})=>Response.json({role:'receiver',state:'paired',peerPresent:true,
        next:after?3:2,messages:after?[{type:'control',event:'relay',seq:3}]:
        [{type:'offer',tx:1,generation:0,pairSeq:1,seq:1},{type:'control',event:'relay-pending',seq:2}]}));
    Object.assign(c,{after:0,pairSeq:1,link:{enabled:true,rx:0},handleOffer:async()=>{throw Error('fixture');},
        handleControl:m=>{events.push(m.event);if(m.seq===3)c.finished=true;}});
    await c.pollLoop();
    assert.deepEqual(events,['relay-pending','relay']);
    assert.equal(c.after,3);
});

test('修订C P1-02 选择器先返回，核实后只发一次 READY',async()=>{
    const check=gate(),stream=gate();
    const {c,events,win}=fixedClient('receive',()=>check.promise);
    win.showSaveFilePicker=async()=>({createWritable:()=>stream.promise});
    const picker=c.chooseSaveTarget();
    await tick();
    events.get('freeze')();
    const resume=c.resumeFixed();
    stream.resolve({async abort(){}});
    await picker;
    assert.equal(c.dc.sent.length,0);
    check.resolve(Response.json({policy:'direct-or-turn',generation:0}));
    await resume;
    assert.equal(c.flow.phase,'ready');
    assert.equal(c.dc.sent.length,1);
    c.close({keepRoom:true});
});
test('修订C P1-03 恢复先验证再处理积压，过期绝不下载',async()=>{
    for(const valid of [false,true]){
        const check=gate();
        const {c,events,frame,calls}=fixedClient('receive',call=>call.path.endsWith('/ice')?check.promise:
            Response.json(call.message?{ok:true,closed:true}:{state:valid?'pending':'unknown'}));
        c.readyFixed('download');
        events.get('freeze')();
        const resume=c.resumeFixed();
        frame('meta',{size:1});c.onChannelMessage(new Uint8Array([1]));frame('done');
        assert.equal(c.receivedBytes,0);
        assert.equal(c.finished,false);
        check.resolve(Response.json({policy:'direct-or-turn',generation:0}));
        await resume;await tick();
        assert.equal(c.finished,valid);
        assert.equal(calls.filter(x=>x.message).length,Number(valid));
    }
});
test('修订C R08 冻结期间关闭成功仍需核实，远端取消提示检查文件',async()=>{
    const close=gate();
    const {c,events,frame,calls,views}=fixedClient('receive');
    c.writable={async write(){},close:()=>close.promise,async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');frame('meta',{size:1});
    c.onChannelMessage(new Uint8Array([1]));frame('done');await tick();
    events.get('freeze')();close.resolve();await tick();
    assert.equal(calls.length,0);
    c.overlay={};
    c.onRoomGone(Error('会话已取消'));
    assert.match(views.at(-1).status,/核实/);
});
test('修订C P2-03 P2-04 尾部按实际反馈间隔合并并记录写耗时',async()=>{
    const {c,frame,timers}=fixedClient('receive',undefined,65536);
    c.writable={async write(){},async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');frame('meta',{size:65536});
    c.flow.lastFeedbackAt=performance.now()-30;
    c.onChannelMessage(new Uint8Array(16384));await tick();
    assert.ok([...timers.values()].some(x=>x<=11)||c.dc.sent.length===2);
    for(let i=0;i<3;i++)c.onChannelMessage(new Uint8Array(16384));
    await tick();
    const m=c.diagnostics();
    // 首片、再次空闲时的一片、积压的两片，实际写入共三次。
    assert.equal(m.writeMs.count,3);
    assert.equal(m.written,65536);
    assert.ok(m.feedbackBytes>0 && m.feedbackMs.count<=2);
    c.onConnectionFailed('fixture');
    assert.equal(c.diagnostics().failureStage,'body');
});
test('修订C P2-05 一片预读且尾块精确',async()=>{
    const {c,frame}=fixedClient('send',()=>Response.json({ok:true,closed:false}),32769);
    const starts=[];
    c.file.slice=(a,b)=>{starts.push([a,b,c.sentBytes]);return {arrayBuffer:async()=>new ArrayBuffer(b-a)};};
    frame('ready',{mode:'download',limit:32769});
    await c.startSending();
    assert.deepEqual(starts,[[0,16384,0],[16384,32768,0],[32768,32769,16384]]);
    c.close({keepRoom:true});
});

test('修订C P2-07 发送页挂起与会话保留期限独立计时',async()=>{
    for(const seconds of [61,119,120,121,179,180,181]){
        let now=0;
        const caps=['signal2','credit1','receipt1'];
        const store=createRtcSessionStore({caps,now:()=>now});
        const sender=store.create({size:1,caps}),peer=store.join(sender.code,{caps});
        const ref={code:sender.code,pairSeq:peer.pairSeq,generation:0,transferId:fixedId};
        const {c,frame,events,calls,advance}=fixedClient('send',call=>Response.json(call.message?
            store.send(call.code,call.token,call.message,call.pairSeq,ref):store.result(call,call.token)));
        Object.assign(c,{code:sender.code,token:sender.token});
        frame('ready',{mode:'download',limit:1});
        await c.startSending();
        assert.equal(c.flow.phase,'receipt');
        events.get('freeze')();
        store.send(ref.code,peer.token,{type:'control',event:'received',transferId:fixedId,
            outcome:'download_requested'},ref.pairSeq,ref);
        now=seconds*1000;
        store.sweep();
        await advance(now);
        await c.resumeFixed();
        assert.equal(c.finished,seconds<180,String(seconds));
        assert.equal(calls.filter(x=>x.message?.event==='start').length,1);
        c.close({keepRoom:true});
    }
});

for(const first of ['start','relay-pending'])for(const cancel of [false,true]){
    test('F01 首个选择独占路径 '+first+' cancel='+cancel,async()=>{
        const held=gate(),accepted=[];
        let reads=0,uploads=0;
        const {c,frame}=fixedClient('send',call=>{
            const event=call.message?.event;
            if(event)accepted.push(event);
            return event===first?held.promise:Response.json({ok:true,closed:!event});
        });
        c.options={onFallback:async()=>{uploads++;}};
        c.file.slice=()=>{reads++;return {arrayBuffer:async()=>new ArrayBuffer(1)};};
        frame('ready',{mode:'download',limit:1});
        const dc=c.dc;
        const choose=event=>event==='start'?c.startSending():c.fallback();
        const running=choose(first);
        await tick();
        const second=choose(first==='start'?'relay-pending':'start');
        await tick();
        if(cancel)c.cancel();
        held.resolve(Response.json({ok:true,closed:false}));
        await Promise.all([running,second]);
        if(!cancel)await choose(first==='start'?'relay-pending':'start');
        assert.deepEqual(accepted.filter(x=>x!=='cancel'),[first]);
        assert.equal(reads,Number(!cancel && first==='start'));
        assert.equal(uploads,Number(!cancel && first==='relay-pending'));
        assert.equal(dc.sent.filter(v=>typeof v!=='string').length,reads);
        c.close({keepRoom:true});
    });
}
test('F01 固定协议路径冲突不能降级为独立上传',async()=>{
    let uploads=0;
    const {c,frame}=fixedClient('send',()=>Response.json({code:'transfer_changed'},{status:409}));
    c.options={onFallback:()=>{uploads++;}};
    frame('ready',{mode:'download',limit:1});
    await c.fallback();
    assert.equal(uploads,0);
    c.close({keepRoom:true});
});

for(const scenario of ['relay','replace','cancel','active']){
    test('F02 缺口超时保留原游标和同一控制读者 '+scenario,async()=>{
        let now=0;
        const sender=scenario==='replace';
        const role=sender?'sender':'receiver';
        const data=messages=>Response.json({messages,role,state:'paired',next:messages.at(-1).seq,peerPresent:true});
        const event=(seq,event)=>({seq,type:'control',event});
        const seen=[];
        const {c,advance,calls,notices}=client(sender?'send':'receive',()=>{
            if(calls.length<=3)return data([event(3,sender?'peer-joined':'relay')]);
            return data(sender?[event(5,'peer-left'),event(6,'peer-joined')]:
                [event(2,'relay-pending'),event(3,'relay')]);
        },{now:()=>now});
        Object.assign(c,{after:1,link:{enabled:true,opened:scenario==='active'},pairSeq:1});
        c.handleControl=m=>{seen.push(m.event);if(m.seq===(sender?6:3))c.finished=true;};
        const running=c.pollLoop();
        await tick();
        now=26000;
        await advance(200);
        assert.deepEqual(seen,[]);
        assert.equal(c.after,1);
        if(scenario==='active')assert.ok(!c.link.stopped);
        if(scenario==='cancel')c.close({keepRoom:true});
        await advance(1000);await advance(1000);
        await running;
        assert.ok(notices.some(x=>/未确认/.test(x)));
        assert.ok(calls.every(x=>x.after===1));
        assert.deepEqual(seen,scenario==='cancel'?[]:sender?['peer-left','peer-joined']:['relay-pending','relay']);
        assert.equal(c.after,scenario==='cancel'?1:sender?6:3);
    });
}

test('F03 当前读取期间断联不预读下一片，恢复后仅发送一次',async()=>{
    const first=gate(),reads=[];
    const {c,frame,advance}=fixedClient('send',()=>Response.json({ok:true,closed:false}),16385);
    c.file.slice=(a,b)=>{
        reads.push(a);
        return {arrayBuffer:()=>a?Promise.resolve(new ArrayBuffer(b-a)):first.promise};
    };
    frame('ready',{mode:'disk',limit:16385});
    const sending=c.startSending();
    await tick();
    c.pc.connectionState='disconnected';
    first.resolve(new ArrayBuffer(16384));
    await tick();
    assert.deepEqual(reads,[0]);
    assert.equal(c.sentBytes,0);
    c.pc.connectionState='connected';
    await advance(100);await sending;
    assert.deepEqual(reads,[0,16384]);
    assert.equal(c.sentBytes,16385);
    c.close({keepRoom:true});
});

test('F04 写入跨挂起剔出写盘分位，恢复等待不计入写盘',async()=>{
    let now=0;
    const write=gate(),check=gate();
    const {c,frame,events}=fixedClient('receive',()=>check.promise,2,{now:()=>now});
    c.writable={write:()=>write.promise,async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');
    frame('meta',{size:2});c.onChannelMessage(new Uint8Array([1]));
    now=5;events.get('freeze')();
    now=30005;write.resolve();await tick();
    assert.equal(c.flow.written,0);
    const resume=c.resumeFixed();
    now=32005;check.resolve(Response.json({state:'pending'}));await resume;await tick();
    const m=c.diagnostics();
    assert.equal(m.writeMs.count,0);
    assert.equal(m.interruptedWriteMs.max,30005);
    assert.equal(m.suspendedMs,30000);
    assert.equal(m.resumeCheckMs,2000);
    assert.equal(c.flow.written,1);
    c.close({keepRoom:true});
});

test('F04 首次反馈从 META 计，稳态不含核码等待',async()=>{
    let now=0;
    const {c,frame}=fixedClient('receive',undefined,2,{now:()=>now});
    c.writable={async write(){now+=5;},async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');
    now=90000;frame('meta',{size:2});
    c.onChannelMessage(new Uint8Array([1]));await tick();
    const m=c.diagnostics();
    assert.equal(m.firstFeedbackMs,5);
    assert.equal(m.feedbackMs.count,0);
    now+=12;c.onChannelMessage(new Uint8Array([2]));await tick();
    assert.equal(c.diagnostics().feedbackMs.p95,17);
    assert.equal(c.diagnostics().writeMs.p95,5);
    c.close({keepRoom:true});
});

for(const kind of ['request','body','replace','terminal','close']){
    test('G01 主轮询有界且旧响应不推进游标 '+kind,async()=>{
        const held=gate(),seen=[],sender=kind==='replace';
        const role=sender?'sender':'receiver';
        const messages=(...events)=>events.map((event,i)=>({type:'control',event,seq:i+4}));
        const snapshot=(...events)=>({messages:messages(...events),role,state:'paired',next:3+events.length,peerPresent:true});
        let signal;
        const expected=sender?['peer-left','peer-joined']:kind==='terminal'?['cancelled']:['relay-pending','relay'];
        const {c,calls,advance,timers}=client(sender?'send':'receive',(call,opts)=>{
            if(calls.length===1){
                signal=opts.signal;
                return kind==='request'?held.promise:{ok:true,json:()=>held.promise};
            }
            return Response.json(snapshot(...expected));
        });
        Object.assign(c,{after:3,link:{enabled:true,opened:true}});
        if(kind==='body')c.config.pollTimeoutMs=43000;
        c.handleControl=m=>{seen.push(m.event);if(seen.length===expected.length)c.finished=true;};
        const job=c.pollLoop();
        await tick();
        const budget=kind==='body'?48000:25000;
        await advance(budget-1);
        assert.equal(signal.aborted,false);
        if(kind==='close')c.close({keepRoom:true});
        else await advance(budget);
        assert.ok(signal.aborted);
        assert.equal(c.after,3);
        await advance(1000);
        assert.deepEqual(calls.map(x=>x.after),kind==='close'?[3]:[3,3]);
        assert.deepEqual(seen,kind==='close'?[]:expected);
        assert.ok(![...timers.values()].includes(budget));
        await job;
        const stale=snapshot('expired');
        held.resolve(kind==='request'?Response.json(stale):stale);
        await tick();
        assert.deepEqual(seen,kind==='close'?[]:expected);
        assert.equal(c.after,kind==='close'?3:3+expected.length);
    });
}

test('G02 本地 META 超限未提交登记，允许显式配对中转',async()=>{
    let reads=0,uploads=0;
    const {c,frame,calls,views}=fixedClient('send',()=>Response.json({ok:true,closed:false}));
    c.pc.sctp.maxMessageSize=160;
    c.file.name='名'.repeat(80);
    c.file.slice=()=>{reads++;throw Error('unexpected read');};
    c.options={onFallback:async()=>{uploads++;}};
    frame('ready',{mode:'disk',limit:1});
    await c.startSending();
    assert.equal(reads+uploads,0);
    assert.equal(calls.length,0);
    assert.match(views.at(-1).status,/控制消息/);
    assert.ok(views.at(-1).buttons.some(b=>b.action==='fallback'));
    await c.fallback();
    assert.deepEqual(calls.map(x=>x.message.event),['relay-pending']);
    assert.equal(uploads,1);
    c.close({keepRoom:true});
});

test('G03 跨挂起反馈保留墙钟值，不进入稳态间隔',async()=>{
    let now=0;
    const {c,events,frame}=fixedClient('receive',()=>Response.json({state:'pending'}),3,{now:()=>now});
    c.writable={async write(){now+=5;},async abort(){}};
    c.streaming=true;
    c.readyFixed('disk');
    frame('meta',{size:3});
    const write=async()=>{c.onChannelMessage(new Uint8Array([1]));await tick();c.credit(c.flow,true);};
    await write();
    events.get('freeze')();
    now+=30000;
    await c.resumeFixed();
    await write();
    now+=12;
    await write();
    const m=c.diagnostics();
    assert.equal(m.feedbackMs.count,1);
    assert.equal(m.feedbackMs.p95,17);
    assert.equal(m.interruptedFeedbackMs.count,1);
    assert.equal(m.interruptedFeedbackMs.max,30005);
    assert.equal(m.firstFeedbackMs,5);
    c.close({keepRoom:true});
});

test('G01 同时超时后主动关闭立即解除主读者退避',async()=>{
    const {c,advance,timers,calls}=client('receive',()=>new Promise(()=>{}));
    let done=false;
    const job=c.pollLoop().then(()=>{done=true;});
    await advance(25000);
    c.close({keepRoom:true});
    await tick();
    assert.equal(done,true);
    assert.equal(timers.size,0);
    assert.equal(calls.length,1);
    await job;
});

test('P2-01 真实重启主读者后旧正文迟到不覆盖新控制器',async()=>{
    const first=gate(),second=gate(),seen=[];
    const {c,calls,timers}=client('receive',()=>({ok:true,json:()=>calls.length===1?first.promise:second.promise}));
    const snapshot=event=>({state:'paired',role:'receiver',peerPresent:true,next:5,
        messages:[{seq:5,type:'control',event}]});
    Object.assign(c,{after:4,link:{enabled:true,opened:true}});
    c.handleControl=m=>{seen.push(m.event);c.finished=true;};
    const old=c.pollLoop();
    await tick();
    const prior=c.pollController;
    const current=c.pollLoop();
    await tick();
    const owner=c.pollController;
    assert.notEqual(owner,prior);
    assert.ok(prior.signal.aborted);
    first.resolve(snapshot('expired'));
    await old;
    await tick();
    assert.equal(c.pollController,owner);
    assert.equal(owner.signal.aborted,false);
    assert.equal(c.after,4);
    assert.deepEqual(seen,[]);
    second.resolve(snapshot('relay-pending'));
    await current;
    assert.deepEqual(calls.map(v=>v.after),[4,4]);
    assert.deepEqual(seen,['relay-pending']);
    assert.equal(c.after,5);
    assert.equal(c.pollController,null);
    assert.equal(timers.size,0);
});

for(const stage of ['请求','正文']){
    test('P2-01 当前主轮询非主动 AbortError 保留读者 '+stage,async()=>{
        const seen=[];
        let signal;
        const {c,calls,advance,timers}=client('receive',(call,opts)=>{
            if(calls.length===1){
                signal=opts.signal;
                const error=new DOMException('网络请求中止','AbortError');
                if(stage==='请求')throw error;
                return {ok:true,json:async()=>{throw error;}};
            }
            return Response.json({state:'paired',role:'receiver',peerPresent:true,next:5,
                messages:[{seq:5,type:'control',event:'relay-pending'}]});
        });
        Object.assign(c,{after:4,link:{enabled:true,opened:true}});
        c.handleControl=m=>{seen.push(m.event);c.finished=true;};
        const loop=c.pollLoop();
        const reader=c.reader;
        await tick();
        assert.equal(signal.aborted,false);
        assert.equal(c.after,4);
        await advance(999);
        assert.equal(calls.length,1);
        await advance(1000);
        assert.deepEqual(calls.map(v=>v.after),[4,4]);
        assert.deepEqual(seen,['relay-pending']);
        await loop;
        assert.equal(c.reader,reader);
        assert.equal(c.after,5);
        assert.equal(timers.size,0);
    });
}

test('跨网 配对复用 STUN，准备和 ICE 各自计时，已连通只等待通道',async()=>{
    let now=0;
    const {c,calls,timers,views,advance}=client('receive',()=>Response.json({iceServers:[{urls:'stun:fixture'}]}),{now:()=>now});
    c.config=null;
    await c.getConfig();
    c.beginTrace();
    c.installPair({});
    assert.equal(await c.link.config,true);
    assert.deepEqual(calls.map(call=>call.path),['/api/rtc/config?v=2']);
    now=12000;
    c.createPeer(true);
    c.startIceTimer();
    assert.equal(c.deadline,37000);
    const old=c.iceTimer;
    now=36000;
    c.pc.iceConnectionState='connected';
    c.pc.oniceconnectionstatechange();
    old();
    assert.equal(c.deadline,51000);
    assert.equal(timers.size,1);
    now=37000;
    c.pc.connectionState='connected';
    c.pc.onconnectionstatechange();
    assert.equal(c.deadline,51000);
    assert.equal(views.length,0);
    await advance(15000);
    assert.match(views.at(-1).status,/数据通道打开超时/);
});

test('跨网 刷新失败仅复用 STUN，不沿用过期中继或忽略拒绝',async()=>{
    for (const status of [503,403]) {
        const {c,views}=client('send',()=>Response.json({},{status}));
        c.publicConfig={iceServers:[{urls:'turn:fixture'},{urls:'stun:fixture'}]};
        c.installPair({});
        assert.equal(await c.link.config,status===503);
        if (status===503) assert.deepEqual(c.config.iceServers,[{urls:'stun:fixture'}]);
        else assert.match(views.at(-1).status,/配置/);
    }
});

test('跨网 可靠信令先发描述，待发公网映射提前，序号连续',async()=>{
    const {c,calls}=client('send',call=>call.tx ? Response.json({ok:true,acceptedThrough:call.tx})
        :Response.json({generation:0,policy:'direct-or-turn',iceServers:[]}));
    c.pairSeq=1;
    c.installPair({caps:['signal2'],generation:0,pairSeq:1,policy:'direct-or-turn',iceRestart:true});
    assert.equal(c.link.restartable,false);
    await c.link.config;
    c.queueSignal({type:'offer',sdp:'a=mid:0'});
    for (const candidate of ['candidate:a typ host','candidate:b typ srflx',''])
        c.queueSignal({type:'candidate',candidate:{candidate}});
    await c.link.tail;
    assert.deepEqual(calls.filter(x=>x.tx).map(x=>[x.tx,x.message.candidate?.candidate]),
        [[1,undefined],[2,'candidate:b typ srflx'],[3,'candidate:a typ host'],[4,'']]);
});

test('跨网 双方仅重启一次，候选可先到，旧回答和旧候选隔离',async()=>{
    const a=client('send'), b=client('receive');
    const added=[];
    for (const {c} of [a,b]) {
        c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
        c.installPair({iceRestart:true});
        await c.link.config;
        c.createPeer(c===b.c);
        Object.assign(c.pc,{signalingState:'stable',
            async createOffer(opts){assert.equal(opts.iceRestart,true);return {type:'offer',sdp:'new'};},
            async createAnswer(){return {type:'answer',sdp:'reply'};},
            async setLocalDescription(value){this.localDescription=value;},
            async setRemoteDescription(value){this.remoteDescription=value;},
            async addIceCandidate(value){added.push(value.candidate);}});
        c.remoteDescriptionSet=true;
        c.startIceTimer();
    }
    b.c.iceFailed('failed');
    await a.advance(25000);
    a.c.iceFailed('duplicate');
    assert.equal(a.calls.length,1);
    assert.equal(a.calls[0].message.iceRestart,true);
    await b.c.handleSignal({type:'candidate',iceRestart:true,candidate:{candidate:'new'}});
    await b.c.handleSignal(a.calls[0].message);
    await b.c.handleSignal({type:'candidate',candidate:{candidate:'old'}});
    assert.deepEqual(added,['new']);
    await a.c.handleSignal({type:'answer',sdp:'late'});
    assert.equal(a.c.remoteDescriptionSet,false);
    await a.c.handleSignal(b.calls[0].message);
    assert.equal(a.c.pc.remoteDescription.sdp,'reply');
    a.c.iceFailed('second failure');
    assert.equal(a.views.at(-1).status,'second failure');
    assert.equal(a.calls.length,1);
});

test('跨网 重启期间取消不发布迟到描述，原轮本地候选不冒充新轮',async()=>{
    const {c,calls,timers}=client();
    const offer=gate();
    c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
    c.installPair({iceRestart:true});
    await c.link.config;
    c.createPeer(false);
    Object.assign(c.pc,{signalingState:'stable',localDescription:{sdp:'a=ice-ufrag:old'},createOffer:()=>offer.promise});
    c.remoteDescriptionSet=true;
    c.startIceTimer();
    c.iceFailed('failed');
    c.pc.onicecandidate({candidate:{usernameFragment:'old',toJSON:()=>({candidate:'old'})}});
    c.close({keepRoom:true});
    offer.resolve({type:'offer',sdp:'late'});
    await tick();
    assert.equal(calls.filter(x=>x.message).length,0);
    assert.equal(timers.size,0);
});

test('双栈 可靠信令交替发送全局 IPv6 与映射候选，局域网与结束标记保序',async()=>{
    for(const first of [4,6]){
        const {c,calls}=client('send',call=>call.tx ? Response.json({ok:true,acceptedThrough:call.tx})
            :Response.json({generation:0,policy:'direct-or-turn',iceServers:[]}));
        c.pairSeq=1;
        c.installPair({caps:['signal2'],generation:0,pairSeq:1,policy:'direct-or-turn'});
        await c.link.config;
        const lines=[
            'candidate:1 1 udp 1 fe80::1 5000 typ host',
            'candidate:2 1 udp 1 fd00::1 5000 typ host',
            'candidate:3 1 udp 1 hidden.local 5000 typ host'
        ];
        const four=[1,2].map(n=>'candidate:4 1 udp 1 192.0.2.'+n+' 5000 typ srflx');
        const six=[1,2].map(n=>'candidate:6 1 udp 1 2001:db8::'+n+' 5000 typ host');
        const [a,b]=first===4?[four,six]:[six,four];
        for(const candidate of [...lines,...a,...b,''])
            c.sendSignal({type:'candidate',candidate:{candidate}});
        c.sendSignal({type:'offer',sdp:'a=mid:0'});
        await c.link.tail;
        const sent=calls.filter(x=>x.tx);
        assert.deepEqual(sent.map(x=>x.tx),[1,2,3,4,5,6,7,8,9]);
        assert.equal(sent[0].message.type,'offer');
        assert.deepEqual(sent.slice(1).map(x=>x.message.candidate.candidate),[a[0],b[0],a[1],b[1],...lines,'']);
    }
});

test('双栈 兼容信令每族瞬时失败只补一次，限流与换人不补发',async()=>{
    const {c,calls,advance}=client('send',call=>Response.json({},{status:call.message.candidate.candidate.includes('429')?429:503}));
    c.beginTrace();
    c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
    c.installPair({});
    await c.link.config;
    const send=candidate=>c.sendSignal({type:'candidate',candidate:{candidate}});
    const v4='candidate:4 1 udp 1 192.0.2.1 5000 typ srflx';
    const v6='candidate:6 1 udp 1 2001:db8::1 5000 typ host';
    const jobs=[send(v4),send(v6),send(v6),send(v4.replace('5000','4290'))];
    await tick();
    await advance(150);
    await Promise.all(jobs);
    assert.equal(calls.length,6);
    assert.equal(c.diagnostics().ice.retries,2);
    c.link.retried=null;
    const late=send(v6);
    await tick();
    c.round++;
    await advance(150);
    await late;
    assert.equal(calls.length,7);
});

test('双栈 脱敏诊断覆盖描述、增量、服务报错和候选添加异常',async()=>{
    const {c}=client('receive');
    c.beginTrace();
    c.config={iceServers:[{urls:'stun:example.test'}]};
    c.createPeer(true);
    c.pc.onicecandidateerror({url:'stun:example.test',address:'192.0.2.5',errorCode:701,errorText:'private'});
    c.noteCandidates('local',{type:'answer',sdp:'v=0\r\na=candidate:1 1 udp 1 2001:db8::5 5000 typ host\r\n'});
    c.remoteDescriptionSet=true;
    c.pc.addIceCandidate=async()=>{throw Error('private')};
    for(const addr of ['192.0.2.5','hidden.local','fd00::1'])
        await c.handleSignal({type:'candidate',candidate:{candidate:'candidate:2 1 udp 1 '+addr+' 5000 typ host'}});
    const d=c.diagnostics();
    assert.equal(d.ice.local.global6,1);
    assert.equal(d.ice.remote.global6,0);
    assert.equal(d.ice.remote.unknown,1);
    assert.equal(d.ice.remote.IPv4,1);
    assert.equal(d.ice.remote.IPv6,1);
    assert.equal(d.ice.addErrors,3);
    assert.equal(d.ice.serverErrors[0].code,701);
    assert.doesNotMatch(JSON.stringify(d),/192\.0|2001:|hidden|private|example\.test|fd00/);
});

test('双栈 仅按确认的候选对显示地址族与协议，隐藏、混合和中继不误报',async()=>{
    const {c}=client();
    c.beginTrace();
    const local={candidateType:'host',address:'2001:db8::1',protocol:'udp'};
    const remote={...local,address:'2001:db8::2'};
    const report=new Map([['t',{type:'transport',selectedCandidatePairId:'p'}],
        ['p',{type:'candidate-pair',id:'p',state:'succeeded',localCandidateId:'a',remoteCandidateId:'b'}],
        ['a',local],['b',remote]]);
    c.pc={getStats:async()=>report};
    await c.sampleStats();
    assert.equal(c.statsText,'IPv6 · 设备直连 · UDP');
    local.address='';
    local.candidateType='prflx';
    await c.sampleStats();
    assert.equal(c.statsText,'对端 IPv6 · 设备直连 · UDP');
    local.address='2001:db8::1';
    remote.address='masked.local';
    await c.sampleStats();
    assert.equal(c.statsText,'本端 IPv6 · 设备直连 · UDP');
    assert.equal(c.diagnostics().ice.selected.family,'unknown');
    remote.address='192.0.2.2';
    await c.sampleStats();
    assert.doesNotMatch(c.statsText,/IPv/);
    local.address='192.0.2.1';
    local.candidateType='srflx';
    remote.protocol=local.protocol='tcp';
    await c.sampleStats();
    assert.equal(c.statsText,'IPv4 · NAT 打洞 · TCP');
    remote.candidateType='relay';
    await c.sampleStats();
    assert.equal(c.statsText,'TURN 中继 · TCP');
    report.delete('t');
    await c.sampleStats();
    assert.equal(c.diagnostics().ice.selected,null);
    assert.doesNotMatch(c.statsText,/IPv|TCP/);
});

test('5G 兼容描述瞬时失败可恢复，换人、重启、限流与超时不跨界补发',async()=>{
    for(const type of ['offer','answer']) for(const state of ['正常','重启轮','换人','切轮','429','到期','持续失败']){
        const {c,calls,advance}=client(type==='offer'?'send':'receive',call=>
            calls.length===1 || state==='持续失败' ? Response.json({},{status:state==='429'?429:503}) : Response.json({ok:true}));
        c.beginTrace();
        c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
        c.installPair({iceRestart:true});
        await c.link.config;
        if(state==='重启轮') c.link.restarted=true;
        const job=c.sendSignal({type,sdp:'fixture'});
        await tick();
        if(state==='换人') c.round++;
        if(state==='切轮') c.link.restarted=true;
        if(state==='到期') c.deadline=0;
        await advance(150);
        await job;
        const retry=['正常','重启轮','持续失败'].includes(state);
        assert.equal(calls.length,retry?2:1,state);
        if(retry) assert.deepEqual(calls[1],calls[0]);
        if(state==='持续失败') assert.equal(c.diagnostics().ice.signalErrors,1);
    }
});

test('5G 兼容结束标记等待 IPv6 映射候选补发，早到候选添加失败可见',async()=>{
    const {c,calls,advance}=client('receive',()=>calls.length===1?Response.json({},{status:503}):Response.json({ok:true}));
    c.beginTrace();
    c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
    c.installPair({iceRestart:true});
    await c.link.config;
    c.createPeer(true);
    const line='candidate:1 1 udp 1 2001:db8::1 5000 typ srflx';
    for(const candidate of [line,'']) c.pc.onicecandidate({candidate:{candidate,toJSON:()=>({candidate})}});
    await tick();
    assert.equal(calls.length,1);
    await advance(150);
    assert.deepEqual(calls.map(x=>x.message.candidate.candidate),[line,line,'']);
    await c.handleSignal({type:'candidate',candidate:{candidate:line}});
    c.pc.addIceCandidate=async()=>{throw Error('fixture')};
    await c.flushCandidates();
    const ice=c.diagnostics().ice;
    assert.equal(ice.local.mapped6,1);
    assert.equal(ice.remote.mapped6,1);
    assert.equal(ice.addErrors,1);
});

test('5G 等待中的旧结束标记不能进入新轮或已取消的配对',async()=>{
    for(const state of ['重启','取消','换人','中转']){
        const pending=gate();
        const {c,calls}=client('send',()=>pending.promise);
        c.publicConfig={iceServers:[{urls:'stun:fixture'}]};
        c.installPair({iceRestart:true});
        await c.link.config;
        c.createPeer(false);
        const jobs=['candidate:1 1 udp 1 2001:db8::1 5000 typ host',''].map(candidate=>
            c.pc.onicecandidate({candidate:{candidate,toJSON:()=>({candidate})}}));
        if(state==='重启') c.link.restarted=true;
        if(state==='取消') c.closed=true;
        if(state==='换人') c.round++;
        if(state==='中转') c.fallbackPending=true;
        pending.resolve(Response.json({ok:true}));
        await Promise.all(jobs);
        assert.equal(calls.length,1,state);
    }
});

test('分块摘要与参考实现一致，跨越多个边界及短尾不依赖分片方式', async()=>{
    const {createHash} = require('node:crypto');
    const w = {crypto};
    vm.runInNewContext(source.replace('    class RtcTransfer {','    window.Digest = FileDigest; return; class RtcTransfer {'),{window:w});
    const block = 1024*1024;
    const bytes = Buffer.alloc(2*block+17, 5);
    bytes[block] = 31;
    let previous = Buffer.alloc(32);
    for (let i=0;i<bytes.length;i+=block) {
        previous = createHash('sha256').update(previous).update(bytes.subarray(i,i+block)).digest();
    }
    for (const stride of [13721,block,bytes.length]) {
        const digest = new w.Digest();
        for (let i=0;i<bytes.length;i+=stride) await digest.append(bytes.subarray(i,i+stride));
        assert.equal(await digest.finish(),previous.toString('hex'));
        assert.equal(digest.offset,bytes.length);
    }
});

test('单页续传点只保留十分钟，过期中止写入并解除离页保护',async()=>{
    const {c,events,advance} = client('receive');
    let aborts = 0, warned = 0;
    c.writable = {truncate(){},seek(){},async abort(){aborts++;}};
    c.flow = {round:c.round,dc:c.dc,pc:c.pc,file:c.file,sas:c.sas,phase:'body',mode:'disk',
        size:2*1024*1024,saved:{hash:new Uint8Array(32),offset:1024*1024}};
    assert.ok(c.keepCheckpoint());
    c.releaseReceiveResources();
    const leave = ()=>events.get('beforeunload')({preventDefault(){warned++;}});
    leave();
    await advance(599999);
    assert.equal(aborts,0);
    await advance(600000);
    leave();
    assert.equal(warned,1);
    assert.equal(aborts,1);
    assert.equal(c.checkpoint,null);
});

for (const first of ['signal','channel']) test('续传保留不受结束事件顺序影响 '+first,()=>{
    const {c} = fixedClient('receive',undefined,8*1024**2);
    const f = c.flow;
    let aborted = 0;
    Object.assign(f,{mode:'disk',phase:'body',saved:{offset:1024**2,hash:new Uint8Array(32)}});
    c.writable = {seek(){},truncate(){},async abort(){aborted++;}};
    if (first==='channel') c.onConnectionFailed('断线',true);
    c.onRoomGone();
    assert.equal(c.checkpoint.offset,1024**2);
    assert.equal(aborted,0);
    c.discardCheckpoint();
    assert.equal(aborted,1);
});

test('队列限流后保留当前序号和后续文件，按 Retry-After 约束重试', async()=>{
    const {c, calls} = client('send',()=>Response.json({error:'限流'},{status:429,headers:{'Retry-After':'12'}}));
    const files = [c.file,{size:2},{size:3}];
    Object.assign(c,{finished:true,options:{queue:{files,index:0}}});
    await c.onAction('next-file');
    assert.equal(c.pendingQueue.options.queue.index,1);
    const count = calls.length;
    await c.onAction('queue-retry');
    assert.equal(calls.length,count);
    c.pendingQueue.until = 0;
    await c.onAction('queue-skip');
    assert.equal(c.pendingQueue.options.queue.index,2);
    c.cancel();
    assert.equal(c.pendingQueue,null);
    assert.equal(c.active,false);
});

test('暂停通知关闭旧房间后可重新配对当前项，保留其余队列',async()=>{
    const {c}=client('send');
    const files=[c.file,{size:2}];
    c.options={queue:{files,index:0}};
    c.handleControl({event:'cancelled'});
    assert.ok(c.pendingQueue);
    let job;
    c.share=async(file,options)=>{job={file,options};return {ok:true};};
    await c.onAction('queue-retry');
    assert.equal(job.file,files[0]);
    assert.equal(job.options.queue.files,files);
});

test('续传前缀核对冻结恢复只查配对，不查未登记结果',async()=>{
    const block=1024**2;
    const {c,calls,events,frame}=fixedClient('send',()=>Response.json({generation:0,policy:'direct-or-turn'}),8*block);
    const pending=gate();
    c.file.slice=()=>({arrayBuffer:()=>pending.promise});
    frame('ready',{mode:'disk',offset:block,limit:5*block,hash:'sha256-chain-1m-v1'});
    const job=c.startSending();
    events.get('freeze')();
    await c.resumeFixed();
    assert.deepEqual(calls.map(x=>x.path),['/api/rtc/ice']);
    assert.equal(c.flow.phase,'prefix');
    c.cancel();
    pending.resolve(new ArrayBuffer(block));
    await job;
});

test('接收端延迟落盘，发送端等待回执时暂停仍能换码重试',async()=>{
    const caps=['signal2','credit1','receipt1'], size=2*1024**2;
    const store=createRtcSessionStore({caps});
    const a=store.create({size,caps,batchSizes:[size,1]});
    const b=store.join(a.code,{caps,batchReady:true});
    const sender=fixedClient('send',q=>Response.json(q.message
        ? store.send(a.code,a.token,q.message,1,q) : store.result(q,a.token)),size);
    const {c,views}=sender;
    c.code=a.code;
    const queue={index:0,files:[c.file,{size:1}]};
    c.options={queue};
    c.link.batch={index:0,sizes:[size,1]};
    sender.frame('ready',{mode:'disk',hash:'sha256-chain-1m-v1',limit:size});
    await c.startSending();
    assert.equal(c.flow.phase,'receipt');
    const r=fixedClient('receive',q=>Response.json(store.send(a.code,b.token,q.message,1,q)),size).c;
    r.code=a.code;
    r.flow.hashOffered=true;
    const slow=gate(),written=gate();
    r.writable={async write(){await slow.promise;},truncate(){},seek(){},async abort(){}};
    r.streaming=true;
    r.readyFixed('disk');
    r.credit=f=>{if(f.saved) written.resolve();};
    for(const data of c.dc.sent.slice(1,66)) r.onChannelMessage(data);
    slow.resolve();
    await written.promise;
    await r.onAction('pause-file');
    await r.termination;
    assert.equal(r.checkpoint.offset,1024**2);
    await c.onRoomGone();
    assert.equal(c.pendingQueue?.options.queue,queue);
    assert.equal(queue.index,0);
    assert.ok(views.at(-1).buttons.some(b=>b.action==='queue-retry'));
    r.discardCheckpoint();
});

test('冻结后恢复可处理原版长清单，发送清单按 UTF-8 字节拆批',async()=>{
    const names=Array.from({length:70},(_,i)=>String(i).padStart(70,'x'));
    const {c,events}=fixedClient('receive',()=>Response.json({generation:0,policy:'direct-or-turn'}));
    c.link.batch={index:0,sizes:names.map(()=>1)};
    c.flow.phase='prepare';
    events.get('freeze')();
    c.fixedMessage(JSON.stringify({type:'prepare',transferId:fixedId,hash:'sha256-chain-1m-v1',size:1,names}));
    await c.resumeFixed();
    assert.equal(c.flow.phase,'approve');
    assert.equal(c.link.batch.items.length,70);
    const queue={index:0,files:names.map(name=>({name:'中文'.repeat(12)+name,size:1}))};
    const sender=client('send',q=>Response.json({code:'12345',token:'abc',room:{size:1}}));
    sender.c.active=false;
    sender.c.config.caps=['signal2','credit1','receipt1'];
    sender.c.pollLoop=()=>{};
    await sender.c.share(queue.files[0],{queue});
    const sizes=sender.calls[0].batchSizes;
    assert.ok(sizes.length>1 && sizes.length<70);
    const frame={type:'prepare',transferId:'x'.repeat(64),hash:'sha256-chain-1m-v1',size:1,
        names:queue.files.slice(0,sizes.length).map(f=>f.name)};
    assert.ok(Buffer.byteLength(JSON.stringify(frame))<=4096);
});

test('通道先关闭且旧查询未完成，房间结束后补查暂停结果',async()=>{
    const old=gate();
    let queries=0;
    const {c}=fixedClient('send',()=>++queries===1 ? old.promise :
        Response.json({state:'finished',reason:'paused'}));
    c.options={queue:{index:0,files:[c.file,{size:1}]}};
    Object.assign(c.flow,{phase:'receipt',mode:'disk'});
    const checking=c.verifyResult(c.flow);
    c.onRoomGone();
    old.resolve(Response.json({state:'pending'}));
    await checking;
    assert.equal(queries,2);
    assert.ok(c.pendingQueue);
});

test('窄通道重试按协商上限缩小批次，不跳过文件',async()=>{
    const files=Array.from({length:20},(_,i)=>({name:String(i).padStart(100,'a'),size:1}));
    const {c,calls}=fixedClient('send',()=>Response.json({code:'12345',token:'new',room:{size:1}}));
    c.config.caps=['signal2','credit1','receipt1'];
    c.pollLoop=()=>{};
    c.options={queue:{index:0,files}};
    c.file=files[0];
    c.pc.sctp.maxMessageSize=1024;
    c.link.batch={index:0,items:files,sizes:files.map(()=>1)};
    c.openFixed(fixedId);
    assert.equal(c.pendingQueue.options.queue.manifestBytes,1024);
    await c.onAction('queue-retry');
    const room=calls.find(q=>q.path==='/api/rtc/room');
    assert.equal(room.name,files[0].name);
    assert.ok(room.batchSizes.length>1 && room.batchSizes.length<10);
});

test('P0 Fixed 空闲立即写，积压按 128 KiB 合并且保留摘要边界与尾片',async()=>{
    const M=1024**2, size=M+16384+7;
    const {c,frame}=fixedClient('receive',undefined,size);
    const first=gate(),all=gate(),writes=[];
    c.writable={async write(b){writes.push(Buffer.from(b));if(writes.length===1)await first.promise;},async abort(){}};
    c.streaming=true;
    c.flow.hashOffered=true;
    c.readyFixed('disk');
    frame('meta',{size});
    const data=Buffer.alloc(size);
    for(let i=0;i<size;i++)data[i]=(i*7+(i>>>14))&255;
    c.credit=f=>{if(f.written===size)all.resolve();};
    for(let i=0;i<size;i+=16384)c.onChannelMessage(new Uint8Array(data.subarray(i,i+16384)));
    assert.deepEqual(writes.map(x=>x.length),[16384]);
    assert.equal(c.flow.written,0);
    first.resolve();
    await all.promise;
    assert.deepEqual(writes.map(x=>x.length),[16384,...Array(7).fill(131072),114688,16391]);
    assert.deepEqual(Buffer.concat(writes),data);
    assert.equal(c.flow.saved.offset,M);
    assert.deepEqual(Buffer.from(c.flow.saved.hash),require('node:crypto').createHash('sha256')
        .update(Buffer.alloc(32)).update(data.subarray(0,M)).digest());
    c.close({keepRoom:true});
});

test('P0 Fixed 合并批写入失败不追加额度、成功量或回执',async()=>{
    const n=16384,size=10*n;
    const {c,frame,calls}=fixedClient('receive',undefined,size);
    const writes=[],dc=c.dc;
    c.writable={async write(b){writes.push(b.length);if(writes.length===2)throw Error('写入失败');},async abort(){}};
    c.streaming=true;c.readyFixed('disk');frame('meta',{size});
    for(let i=0;i<10;i++)c.onChannelMessage(new Uint8Array(n));
    await tick();
    assert.deepEqual(writes,[n,8*n]);
    assert.equal(c.diagnostics().written,n);
    assert.ok(!calls.some(q=>q.message?.event==='received'));
    assert.ok(!dc.sent.some(x=>JSON.parse(x).written>n));
});

test('P1 显式诊断区分实际写入、摘要与接收间隔，不跨轮累加',async()=>{
    let now=0;
    const {c,frame}=fixedClient('receive',undefined,3,{now:()=>now});
    assert.equal(c.diagnostics().performanceV1,undefined);
    c.measurePerformance=true;c.beginTrace();
    c.writable={async write(){now+=3;},async abort(){}};
    c.streaming=true;c.readyFixed('disk');frame('meta',{size:3});
    c.flow.digest={async append(){now+=5;}};
    c.onChannelMessage(new Uint8Array([1]));await tick();
    now=20;c.onChannelMessage(new Uint8Array([2]));await tick();
    const d=c.diagnostics();
    assert.equal(d.performanceV1.diskWriteMs,6);
    assert.equal(d.performanceV1.digestMs,10);
    assert.equal(d.performanceV1.maxGapMs,20);
    assert.equal(d.performanceV1.writes,2);
    assert.equal(d.writeMs.p95,8);
    c.beginTrace();
    assert.equal(c.diagnostics().performanceV1.writes,0);
    c.close({keepRoom:true});
});

test('P1 预读等待仅计阻塞部分，区分等待开始时的空队列与有积压',()=>{
    let now=0;
    const {c}=client('send',undefined,{now:()=>now});
    c.measurePerformance=true;c.beginTrace();c.dc=channel();c.dc.bufferedAmount=0;
    c.waitReason({read:true});now=3;c.waitReason({});
    c.dc.bufferedAmount=64;
    c.waitReason({read:true});now=10;c.waitReason({buffer:true,credit:true});now=15;c.waitReason();
    const d=c.diagnostics();
    assert.equal(d.wait.read,10);
    assert.equal(d.performanceV1.readEmptyMs,3);
    assert.equal(d.wait.credit,5);
    assert.equal(d.overlap,5);
});

test('Fixed 合并读取随排队量收缩，逐片遵守协商上限和尾部长度',async()=>{
    const n=4096,size=7*n+3,reads=[];
    const {c,frame}=fixedClient('send',()=>Response.json({ok:true,closed:false}),size);
    const data=Uint8Array.from({length:size},(_,i)=>i%251);
    c.pc.sctp.maxMessageSize=n;
    c.file.slice=(a,b)=>{
        reads.push([a,b]);
        return {arrayBuffer:async()=>data.slice(a,b).buffer};
    };
    const chunks=[];
    c.dc.send=chunk=>{
        if(typeof chunk==='string')return;
        chunks.push(Buffer.from(chunk));
        c.dc.bufferedAmount=chunks.length===1 ? 2*n : 0;
    };
    frame('ready',{mode:'download',limit:size});
    await c.startSending();
    assert.deepEqual(reads,[[0,n],[n,3*n],[3*n,4*n],[4*n,6*n],[6*n,7*n],[7*n,size]]);
    assert.deepEqual(chunks.map(b=>b.length),[n,n,n,n,n,n,n,3]);
    assert.deepEqual(Buffer.concat(chunks),Buffer.from(data));
    c.close({keepRoom:true});
});

test('Fixed 合并预读不越过磁盘额度，非对齐反馈只读取已授权字节',async()=>{
    const limit=4*1024**2,size=limit+32769,reads=[];
    const {c,frame}=fixedClient('send',()=>Response.json({ok:true,closed:false}),size);
    c.file.slice=(a,b)=>{
        reads.push([a,b]);
        return {arrayBuffer:async()=>new ArrayBuffer(b-a)};
    };
    frame('ready',{mode:'disk',limit});
    const sending=c.startSending();
    await tick();
    assert.equal(c.sentBytes,limit);
    assert.equal(reads.at(-1)[1],limit);
    assert.ok(reads.every(([a,b])=>b<=limit && b-a<=32768));
    assert.ok(reads.some(([a,b])=>b-a===32768));
    frame('credit',{written:1,limit:limit+1});
    await tick();
    assert.deepEqual(reads.at(-1),[limit,limit+1]);
    assert.equal(c.sentBytes,limit+1);
    frame('credit',{written:32769,limit:size});
    await sending;
    assert.equal(c.sentBytes,size);
    assert.equal(c.flow.phase,'receipt');
    c.close({keepRoom:true});
});

test('Fixed 合并读取后第二片仍受背压控制，取消不能发送余片或结束帧',async()=>{
    const n=16384,size=5*n;
    const {c,frame}=fixedClient('send',()=>Response.json({ok:true,closed:false}),size);
    const dc=c.dc,late=gate(),reads=[];
    c.file.slice=(a,b)=>{
        reads.push([a,b]);
        return {arrayBuffer:()=>a>=3*n ? late.promise : Promise.resolve(new ArrayBuffer(b-a))};
    };
    const send=dc.send.bind(dc);
    dc.send=data=>{
        send(data);
        if(typeof data!=='string' && c.sentBytes===n)dc.bufferedAmount=1048576;
    };
    frame('ready',{mode:'disk',limit:size});
    const sending=c.startSending();
    await tick();
    assert.equal(c.sentBytes,2*n);
    assert.deepEqual(reads,[[0,n],[n,3*n],[3*n,5*n]]);
    c.close({keepRoom:true});
    late.reject(Error('合成文件关闭'));
    await sending;
    assert.equal(dc.sent.filter(x=>typeof x!=='string').length,2);
    assert.ok(!dc.sent.some(x=>typeof x==='string' && JSON.parse(x).type==='done'));
});

test('Fixed 磁盘快速反馈限制超前量，反馈延迟则恢复原额度，不能越过硬上限',async()=>{
    const block=256*1024,size=32*block,budget=16*block;
    let now=0;
    const {c,frame,advance}=fixedClient('send',undefined,size,{now:()=>now});
    frame('ready',{mode:'disk',limit:budget});
    const f=c.flow;
    f.phase='body';
    c.sentBytes=4*block;
    frame('credit',{written:block,limit:budget+block});
    let ready=false;
    const attempt=()=>c.permit(f,16384).then(()=>{ready=true;});
    const pending=attempt();
    await tick();
    assert.equal(ready,false);
    assert.equal(c.trace.reason,'pace');
    now=2;
    frame('credit',{written:2*block,limit:budget+2*block});
    await tick();
    assert.equal(ready,true);
    await pending;
    c.sentBytes=5*block;
    ready=false;
    const delayed=attempt();
    now=9;
    await advance(7);
    assert.equal(ready,false);
    now=10;
    await advance(8);
    assert.equal(ready,true);
    await delayed;
    c.sentBytes=f.limit;
    ready=false;
    const hard=attempt();
    now=200;
    await advance(100);
    assert.equal(ready,false);
    assert.equal(c.trace.reason,'credit');
    frame('credit',{written:3*block,limit:budget+3*block});
    await tick();
    assert.equal(ready,true);
    await hard;
    c.close({keepRoom:true});
});

test('双连接只允许固定协议中带摘要的首次单文件落盘',()=>{
    const {c}=fixedClient('send',undefined,32*1024**2);
    const f=c.flow;
    f.mode='disk';f.digest={};
    assert.equal(c.canStripe(f),false);
    c.config.dual=true;
    assert.equal(c.canStripe(f),true);
    for(const change of [{digest:null},{mode:'download'},{resume:1048576},{saved:{}},{size:f.size-1}])
        assert.equal(c.canStripe({...f,...change}),false);
    c.pc.sctp.maxMessageSize=4096;
    assert.equal(c.canStripe(f),false);
    c.pc.sctp.maxMessageSize=16384;c.link.batch={};
    assert.equal(c.canStripe(f),false);
    c.close({keepRoom:true});
});

test('双连接乱序跨环尾只提交连续前缀，拒绝越权、短片和提前结束',async()=>{
    const n=16384,size=6*n+7;
    const {c,frame}=fixedClient('receive',undefined,size);
    const writes=[];
    c.streaming=true;
    c.writable={async write(bytes){writes.push(...bytes);},async abort(){}};
    c.readyFixed('disk');frame('meta',{size});
    const f=c.flow;
    f.ring=new Uint8Array(4*n);
    f.limit=4*n;
    f.lane={accepted:true,active:true,next:[0,n],bytes:[0,0],resolve(){}};
    const put=(index,len=n)=>c.fixedMessage(new Uint8Array(len).fill(index),index%2);
    put(1);put(3);
    assert.equal(c.receivedBytes,0);
    assert.equal(writes.length,0);
    assert.throws(()=>put(5));
    assert.throws(()=>put(0,n-1));
    assert.throws(()=>c.fixedMessage(JSON.stringify({type:'done',transferId:f.id})));
    put(0);await tick();
    assert.equal(f.written,2*n);
    f.limit=size;
    put(5);put(2);await tick();
    assert.equal(f.written,4*n);
    put(4);put(6,7);await tick();
    assert.equal(f.written,size);
    assert.equal(writes.length,size);
    assert.ok(writes.every((v,i)=>v===Math.floor(i/n)));
    assert.throws(()=>put(6,7));
    c.close({keepRoom:true});
});

test('双连接奇数片选择副通道，取消时关闭并撤销归属',()=>{
    const {c}=fixedClient('send');
    const f=c.flow;
    const dc=channel();
    let closed=0;
    const lane={active:true,dc,pc:{close(){closed++;}},resolve(){}};
    f.phase='body';f.lane=lane;
    c.sentBytes=16384;
    assert.equal(c.stripeChannel(f),dc);
    c.stopFlow();
    assert.equal(closed,1);
    assert.equal(c.owns(f),false);
    c.close({keepRoom:true});
});

test('双连接分别检查通道背压，结束前须收到覆盖全文件的写入进度',async()=>{
    const n=16384,size=32*1024**2;
    const {c,frame,advance}=fixedClient('send',undefined,size);
    frame('ready',{mode:'disk',limit:4*1024**2});
    const f=c.flow;
    f.phase='body';
    const other=channel();
    f.lane={active:true,dc:other,pc:{close(){}},resolve(){}};
    c.sentBytes=n;
    other.bufferedAmount=1024*1024;
    let allowed=false;
    const sending=c.permit(f,n).then(()=>{allowed=true;});
    await advance(100);
    assert.equal(allowed,false);
    assert.equal(c.trace.reason,'buffer');
    other.bufferedAmount=0;
    await advance(100);
    assert.equal(allowed,true);
    await sending;
    c.sentBytes=size;
    f.written=size-n;
    f.limit=size;
    let drained=false;
    const drain=c.permit(f,0,true).then(()=>{drained=true;});
    await advance(100);
    assert.equal(drained,false);
    frame('credit',{written:size,limit:size});
    await tick();
    assert.equal(drained,true);
    await drain;
    c.close({keepRoom:true});
});

test('双连接交错到达时副通道可以先到，不能用其字节覆盖单连接回退',()=>{
    const size=32*1024**2,n=16384;
    const {c,frame}=fixedClient('receive',undefined,size);
    c.streaming=true;
    c.writable={async write(){},async abort(){}};
    c.readyFixed('disk');
    const f=c.flow;
    f.stripes=true;
    frame('meta',{size,stripes:1});
    f.lane={accepted:true,next:[0,n],bytes:[0,0],resolve(){}};
    c.fixedMessage(new Uint8Array(n),1);
    assert.equal(c.receivedBytes,0);
    assert.throws(()=>c.fixedMessage(JSON.stringify({type:'stripe-single',transferId:f.id})));
    frame('stripe-start');
    assert.equal(f.lane.active,true);
    c.fixedMessage(new Uint8Array(n));
    assert.equal(c.receivedBytes,2*n);
    c.close({keepRoom:true});
});

test('双连接预建只分配本地资源，等待发送确认不占协商超时，过期和取消都释放',async()=>{
    const {c,win,frame,advance}=fixedClient('send',undefined,32*1024**2);
    c.config.dual=true;
    let closed=0;
    win.RTCPeerConnection.prototype.close=()=>{closed++;};
    c.file.slice=()=>assert.fail('未确认不能读取正文');
    frame('ready',{mode:'disk',limit:4194304,hash:'sha256-chain-1m-v1',stripes:1,trickle:1});
    assert.ok(c.flow.pool);
    assert.equal(c.dc.sent.length,1);
    await advance(4000);
    assert.ok(c.flow.pool);
    await advance(30000);
    assert.equal(closed,1);
    assert.ok(!c.flow.pool);
    c.prewarmLane(c.flow);
    c.stopFlow();
    assert.equal(closed,2);
    assert.equal(c.dc.sent.length,1);
    c.close({keepRoom:true});
});

test('双连接增量候选等待远端描述，拒绝中继，旧连接回调失效',async()=>{
    const {c}=fixedClient('send');
    const f=c.flow,remote=gate(),added=[];
    f.phase='body';f.stripes=f.trickle=true;
    const lane=f.lane={pc:{addIceCandidate:async x=>added.push(x),close(){}},remote:remote.promise,resolve(){}};
    const ice=candidate=>c.fixedMessage(JSON.stringify({type:'stripe-ice',transferId:f.id,candidate}));
    const host='candidate:1 1 UDP 1 ::1 1234 typ host';
    ice(host);
    assert.equal(added.length,0);
    assert.throws(()=>ice(host.replace('host','relay')));
    remote.resolve();
    await tick();
    assert.equal(added.length,1);
    assert.equal(added[0].candidate,host);
    ice(host);
    c.closeLane(f);
    await tick();
    assert.equal(added.length,1);
    c.close({keepRoom:true});
});

test('双连接发送登记并行准备 offer，回执前不发描述和候选，取消后迟到的登记回执无效',async()=>{
    const ack=gate(),size=32*1024**2;
    const {c,win,frame}=fixedClient('send',undefined,size);
    c.config.dual=true;
    const pc=win.RTCPeerConnection.prototype;
    pc.createDataChannel=()=>channel();
    pc.createOffer=async()=>({type:'offer',sdp:'v=0'});
    pc.setLocalDescription=async function(local){this.localDescription=local;};
    c.sendControl=()=>ack.promise;
    c.file.slice=()=>assert.fail('登记前不可读文件');
    frame('ready',{mode:'disk',limit:4194304,hash:'sha256-chain-1m-v1',stripes:1,trickle:1});
    const pool=c.flow.pool,dc=c.dc;
    const sending=c.startSending();
    await tick();
    assert.equal(c.flow.lane.pc,pool);
    assert.equal(pool.localDescription.type,'offer');
    assert.ok(!c.flow.lane.timer);
    const candidate={candidate:'candidate:1 1 UDP 1 ::1 1234 typ host',type:'host'};
    pool.onicecandidate({candidate});
    assert.equal(dc.sent.length,1);
    c.stopFlow();
    ack.resolve({ok:true,closed:false});
    await sending;
    pool.onicecandidate({candidate});
    assert.equal(dc.sent.length,1);
    c.close({keepRoom:true});
});

test('双连接动态切入保留已写主路前缀，提前到达的副片等主路边界',async()=>{
    const n=16384,size=32*1024**2;
    const {c,frame}=fixedClient('receive',undefined,size);
    const writes=[];
    c.streaming=true;
    c.writable={async write(bytes){writes.push(...bytes);},async abort(){}};
    c.readyFixed('disk');
    const f=c.flow;
    f.stripes=f.trickle=f.adaptive=true;
    frame('meta',{size,stripes:1,trickle:1,adaptive:1});
    const put=i=>c.fixedMessage(new Uint8Array(n).fill(i),i===3?1:0);
    put(0);
    f.lane={accepted:true,next:[0,n],bytes:[0,0],resolve(){}};
    put(3);
    assert.equal(c.receivedBytes,n);
    put(1);
    assert.throws(()=>c.fixedMessage(JSON.stringify({type:'stripe-start',transferId:f.id,offset:0})));
    assert.throws(()=>c.fixedMessage(JSON.stringify({type:'stripe-single',transferId:f.id})));
    frame('stripe-start',{offset:2*n});
    put(2);await tick();
    assert.equal(f.written,4*n);
    assert.deepEqual(Array.from(f.lane.bytes),[3*n,n]);
    for(let i=0;i<4;i++) assert.ok(writes.slice(i*n,(i+1)*n).every(v=>v===i));
    c.close({keepRoom:true});
});

test('双连接仅在持续低速且反复停顿时建议分流，冻结不计入采样',()=>{
    const {c}=fixedClient('receive');
    const sample=intervals=>{
        const f={freezeCount:0};
        let now=0;
        for(const gap of intervals) c.observeDelivery(f,now+=gap);
        return f;
    };
    assert.ok(!sample(Array(200).fill(7)).requestLane);
    assert.ok(!sample(Array(100).fill(40)).requestLane);
    assert.ok(!sample([0,10,300,...Array(400).fill(1)]).requestLane);
    const weak=sample(Array.from({length:250},(_,i)=>i%6===0?35:5));
    assert.equal(weak.requestLane,true);
    const frozen=sample([0,1010,200,10]);
    frozen.freezeCount++;
    c.observeDelivery(frozen,5000);
    assert.ok(!frozen.requestLane);
    c.close({keepRoom:true});
});

test('大文件发送节奏跟随写入速率，快速链路解除限速，冻结后重采样',()=>{
    const {c}=fixedClient('send');
    const f={written:0,freezeCount:0};
    c.samplePace(f,0);
    assert.equal(f.pacing.window,192*1024);
    f.written=16384;c.samplePace(f,20);
    f.written+=400000;c.samplePace(f,220);
    assert.equal(f.pacing.rate,4096);
    assert.equal(f.pacing.window,4096*60);
    f.written+=4000000;c.samplePace(f,420);
    assert.equal(f.pacing.rate,0);
    assert.equal(f.pacing.window,4194304);
    f.freezeCount++;c.samplePace(f,9000);
    assert.equal(f.pacing.window,192*1024);
    c.close({keepRoom:true});
});

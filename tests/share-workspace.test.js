'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {installation} = require('./helpers/installation');
const read = name => fs.readFileSync(require.resolve('../public/'+name),'utf8');
const ShareCode = vm.runInNewContext(read('share-code.js')+';window.ShareCode',{window:{},crypto,TextEncoder});
const origin = 'https://example.test';
function home() {
    const window = {};
    const input = {value:''};
    const document = {readyState:'loading',addEventListener(){},querySelector:s=>s==='#searchInput'?input:null};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),
        {window,document,ShareCode,URL,location:{origin},crypto,TextEncoder});
    return {app:Object.create(window.App.prototype),input};
}
test('PAB29 首页 Enter 进入嵌入取件，已忽略的相同码仍可搜索',async()=>{
    const {app,input}=home(), opened=[];
    app.openShareWorkspace=(tab,pickup)=>opened.push([tab,pickup.kind]);
    app.search=()=>opened.push(input.value);
    for(const value of ['382615','lake-317',origin+'/f/lake-317',origin+'/p/'+'a'.repeat(26)+'#382615']){
        input.value=value;
        await app.handleSearch();
    }
    app.pickupDismissedCode=app.parsePickup('382615').key;
    input.value='382615';
    await app.handleSearch();
    assert.deepEqual(opened,[['receive','short'],['receive','word'],['receive','word-link'],['receive','link'],'382615']);
});
test('070 仅同源链接可以触发取件，外站和无效输入仍走搜索',async()=>{
    const {app,input}=home();
    const searches=[];
    app.search=()=>searches.push(input.value);
    app.openShareWorkspace=()=>assert.fail('不应打开取件');
    const text='/p/'+'a'.repeat(26)+'#382615';
    for(const path of ['/f/test-123','/p/test-123',text]){
        assert.ok(app.parsePickup(' HTTPS://EXAMPLE.TEST:443'+path+' '));
        for(const host of ['https://outside.test','http://example.test','https://example.test:444','https://example.test@outside.test','https://[bad']){
            input.value=host+path;
            assert.equal(app.parsePickup(input.value),null);
            await app.handleSearch();
            assert.equal(searches.at(-1),input.value);
        }
    }
    assert.equal(app.parsePickup('abc'),null);
});
test('PAB31 独立收发和两类取件路由加载同一收发入口',async t=>{
    const site=await installation(t); await site.start();
    for(const path of ['/share','/classic/share','/p/'+'a'.repeat(26),'/f/lake-317']){
        const res=await site.request(path);
        assert.equal(res.status,200);
        assert.match(await res.text(),/data-share src="\/app.js"/);
    }
});
function desk(app){
    const tabs=['receive','file','text'].map(tab=>({dataset:{tab},setAttribute(){},focus(){}}));
    const panels=tabs.map(t=>({dataset:{panel:t.dataset.tab}}));
    const form={querySelector:()=>({focus(){}}),reset(){this.resetDone=true;}};
    const output={firstChild:{contentWindow:{receiptState:{retained:true}}},replaceChildren(){this.firstChild=null;}};
    const nodes={'[data-results]':{},'[data-pickup-status]':{},'[data-pickup-error]':{},
        'form input':{removeAttribute(){}},'[data-output]':output,form,'[data-next]':{},textarea:{value:'draft',focus(){}},
        '[data-tab="receive"]':tabs[0],'[data-file]':{focus(){}}};
    app.workspace={querySelectorAll:s=>s==='[data-tab]'?tabs:panels,querySelector:s=>nodes[s]};
    return {output,panels,form};
}
test('B07 跨页签结果保留，继续取件和关闭均确认，保留返回取件',async()=>{
    const {app}=home(),{output,panels,form}=desk(app);
    const original=output.firstChild;
    for(const tab of ['text','file','receive']) {
        await app.openShareWorkspace(tab);
        assert.equal(output.firstChild,original);
        assert.equal(form.hidden,true);
    }
    let asked=0;
    app.confirmAction=async message=>{asked++;assert.match(message,/不可再领/);return false;};
    await app.openShareWorkspace('file');
    await app.clearShareReceipt(true);
    assert.equal(panels[1].hidden,false);
    assert.equal(panels[0].hidden,true);
    await app.openShareWorkspace('receive');
    assert.equal(panels[0].hidden,false);
    await app.clearShareReceipt(false);
    assert.equal(asked,2);
    assert.equal(output.firstChild,original);
    app.confirmAction=async()=>true;
    await app.clearShareReceipt(false);
    assert.equal(output.firstChild,null);
    assert.equal(form.hidden,false);
    assert.ok(form.resetDone);
});
test('PAB30 独立文本提交成功展示分享结果，保留领取区',async()=>{
    const window={}, document={readyState:'loading',addEventListener(){},querySelector:()=>null};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),
      {window,document,ShareCode,URL,location:{origin},crypto,TextEncoder,btoa,fetch:async()=>Response.json({success:true})});
    const app=Object.create(window.App.prototype), {output}=desk(app);
    app.shareOnly=true;
    const results=[];
    app.showPasteResult=(...args)=>results.push(args);
    await app.createPaste('example');
    assert.equal(results.length,1);
    assert.match(results[0][3].link,/\/p\/[a-z2-7]{26}#\d{6}$/);
    assert.ok(output.firstChild);
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function gate(){
    let resolve;
    const promise=new Promise(done=>resolve=done);
    return {promise,resolve};
}
function page(markup,fetch,path='/f/lake-317',click=()=>{},shareCode=ShareCode){
    const nodes={},events={},window={addEventListener:(k,v)=>events[k]=v};
    const get=k=>nodes[k]??={hidden:true,style:{},dataset:{},value:'2468',focus(){window.focused=this;},
        replaceChildren(child){this.textContent=child.textContent;},addEventListener(k,v){this['on'+k]=v;}};
    const document={querySelector:get,getElementById:k=>
        (k==='pinForm'||k==='errorMsg')&&!markup.includes('id="'+k+'"')?null:get('#'+k),createElement:()=>({click,remove(){}}),
        body:{appendChild(){}}};
    const scripts=[...markup.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    vm.runInNewContext(scripts.at(-1)[1],{window,document,ShareCode:shareCode,location:{hash:'#382615',pathname:path},
        crypto,TextEncoder,TextDecoder,Blob,URL,fetch,AbortController,atob,setTimeout:fn=>fn(),navigator:{clipboard:{writeText:async()=>{}}}});
    return {window,get,events,submit:()=>get('#pinForm').onsubmit({preventDefault(){}})};
}
async function siteWithText(t,content='invalid'){
    const site=await installation(t); await site.start();
    const code=await ShareCode.deriveId('382615'),proof=await ShareCode.deriveProof('382615');
    assert.equal((await site.request('/api/p',{body:{code,proof,pin:'2468',content}})).status,200);
    const markup=await (await site.request('/p/'+code)).text();
    return {site,markup,code,proof};
}
for(const kind of ['text','file']){
    test('B07 PIN 互斥，放弃后迟到响应无法回填 '+kind,async t=>{
        const markup=kind==='text'?(await siteWithText(t)).markup:read('file.html');
        const hold=gate(),entered=gate();
        let calls=0;
        const p=page(markup,async path=>{
            if(path.endsWith('/meta'))return Response.json({exists:true,hasPin:true});
            calls++;entered.resolve();await hold.promise;
            return Response.json({content:'stale',token:'stale',size:2});
        });
        await tick();
        const one=p.submit(),two=p.submit();
        await entered.promise; await new Promise(r=>setTimeout(r,10));
        assert.equal(calls,1);
        assert.ok(p.window.receiptState.busy);
        p.window.receiptState.discard();
        hold.resolve();await Promise.all([one,two]);
        assert.equal(p.get('#downloadPanel').hidden,true);
        assert.equal(p.get('.container').innerHTML,undefined);
        assert.equal(p.get('#pinInput').value,'');
    });
}
test('B07 隔离 HTTP 文本解密失败已消耗，禁止再次提交和虚假下载',async t=>{
    const {site,markup,code,proof}=await siteWithText(t);
    let calls=0;
    const p=page(markup,(path,opt)=>{calls++;return site.request(path,{body:JSON.parse(opt.body)});});
    await p.submit(); await p.submit();
    assert.equal(calls,1);
    assert.match(p.get('#content').textContent,/解密失败.*重新分享/);
    assert.equal(p.get('#downloadBtn').disabled,true);
    assert.equal(p.window.receiptState.retained,false);
    assert.equal((await site.request('/api/p/'+code,{body:{pin:'2468',proof}})).status,404);
});
test('B07 隔离 HTTP 文本复制下载、同码失效与明确清除',async t=>{
    const window={};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.encrypt=Crypto.encryptWithShortCode.bind(Crypto); let app;'),
      {window,document:{readyState:'loading',addEventListener(){}},crypto,TextEncoder,btoa});
    const {site,markup,code}=await siteWithText(t,await window.encrypt('合成文本','382615','2468'));
    let saves=0;
    const p=page(markup,(path,opt)=>site.request(path,{body:JSON.parse(opt.body)}),'',()=>{if(!saves++)throw Error('blocked');});
    p.get('#pinInput').value='1111';
    await p.submit();
    assert.match(p.get('#errorMsg').textContent,/PIN 错误/);
    p.get('#pinInput').value='2468';
    await p.submit();
    assert.equal(p.get('#content').textContent,'合成文本');
    assert.equal(p.get('#textActions').hidden,false);
    await p.get('#copyBtn').onclick();
    assert.equal(p.get('#copyBtn').textContent,'已复制');
    p.get('#downloadBtn').onclick();
    assert.match(p.get('#leaveNotice').textContent,/失败.*再次/);
    p.get('#downloadBtn').onclick();
    assert.equal(saves,2);
    const again=await (await site.request('/p/'+code)).text();
    assert.match(again,/已领取.*过期/);
    p.window.receiptState.discard();
    assert.equal(p.window.receiptState.retained,false);
    p.get('#downloadBtn').onclick();
    assert.equal(saves,2);
});
const {relay,grants}=require('./helpers/relay-download.cjs');
for(const corrupt of [false,true]){
    test('B07 HTTP 文件一次领取 '+(corrupt?'解密失败停止重领':'保存失败后使用同一副本再次保存'),async t=>{
        const {site,code}=await relay(t);
        const requests=[],ready=gate();
        let saves=0;
        const p=page(read('file.html'),async(path,options={})=>{
            requests.push(path.split('/').pop());
            const res=await site.request(path,{headers:options.headers,body:options.body&&JSON.parse(options.body)});
            if(path.endsWith('/meta')){const meta=await res.json();ready.resolve();return Response.json(meta);}
            if(corrupt&&path.endsWith('/download')){
                const bytes=new Uint8Array(await res.arrayBuffer());bytes[15]^=1;return new Response(bytes);
            }
            return res;
        },'/f/'+code,()=>{if(++saves===1)throw Error('blocked');});
        await ready.promise;await tick();await p.submit();
        const button=p.get('#downloadBtn');
        await button.onclick();
        if(corrupt){
            assert.match(p.get('#status').textContent,/解密失败.*重新分享/);
            assert.ok(button.disabled);
            assert.equal(saves,0);
            assert.equal(p.window.receiptState.retained,false);
        }else{
            assert.equal(button.textContent,'再次保存');
            assert.match(p.get('#status').textContent,/失败.*再次/);
            assert.ok(p.window.receiptState.retained);
            assert.ok(p.get('#completion').hidden);
            await button.onclick();
            assert.equal(saves,2);
            assert.match(p.get('#completionText').textContent,/发起下载/);
            p.window.receiptState.discard();
            await button.onclick();
            assert.equal(saves,2);
        }
        assert.deepEqual(requests,['meta','access','download']);
        assert.equal((await site.request('/api/file/'+code+'/access',{body:{pin:'2468'}})).status,404);
    });
}
test('B07 文件不存在与过期分别给出稳定反馈，限流保持原提示',async()=>{
    for(const [data,status,pattern] of [
        [{exists:false},200,/已领取.*过期.*重新分享/],
        [{exists:true,expired:true},200,/过期.*重新分享/],
        [{error:'尝试过多，请稍后再试'},429,/稍后再试/]
    ]){
        const p=page(read('file.html'),()=>Response.json(data,{status}));
        await tick();
        assert.match(p.get('#errorText').textContent,pattern);
        assert.equal(p.window.focused,p.get('[data-receipt-home]'));
    }
});
test('PAB36 新分享链接直接指向文件页，过期后仍能查看失效提示',async()=>{
    const {app}=home();
    const url=app.shareResultUrl('lake-317',{kind:'file'});
    assert.equal(app.parsePickup(url).kind,'word-link');
    assert.equal(url,origin+'/f/lake-317');
});
test('B07 HTTP 两张有效凭据竞领仅一次读取成功',async t=>{
    const {site,code}=await relay(t);
    const path='/api/file/'+code;
    const tokens=await Promise.all([1,2].map(async()=> (await (await site.request(path+'/access',{body:{pin:'2468'}})).json()).token));
    assert.notEqual(tokens[0],tokens[1]);
    const responses=await Promise.all(tokens.map(token=>site.request(path+'/download',{headers:{'X-Pabu-Grant':token}})));
    assert.equal(responses.filter(r=>r.ok).length,1);
    assert.equal((await responses.find(r=>r.ok).arrayBuffer()).byteLength,66);
    assert.ok([403,404,409].includes(responses.find(r=>!r.ok).status));
});
test('B07 确认放弃期间取件完成，保留新结果并重新确认',async()=>{
    const {app}=home(),{output,panels}=desk(app);
    const original=output.firstChild;
    const state=original.contentWindow.receiptState;
    state.retained=false;
    state.busy=true;
    app.confirmAction=async()=>{state.retained=true;state.busy=false;return true;};
    await app.clearShareReceipt(false);
    assert.equal(output.firstChild,original);
    assert.equal(panels[0].hidden,false);
});
test('B07 非 PIN 文本自动领取一次，放弃后迟到解密和失败响应均不回填',async t=>{
    const site=await installation(t);await site.start();
    const code=await ShareCode.deriveId('382615'),proof=await ShareCode.deriveProof('382615');
    await site.request('/api/p',{body:{code,proof,content:'invalid'}});
    const markup=await (await site.request('/p/'+code)).text();
    const entered=gate(),hold=gate();
    const p=page(markup,async(path,opt)=>{
        const res=await site.request(path,{body:JSON.parse(opt.body)});
        entered.resolve(res.status);
        await hold.promise;
        return res;
    });
    assert.equal(await entered.promise,200);
    p.window.receiptState.discard();
    hold.resolve();await tick();await tick();
    assert.equal(p.get('#content').textContent,undefined);
    assert.equal((await site.request('/api/p/'+code,{body:{proof}})).status,404);
});
test('B07 不足半分钟的有效分享保留剩余时间',()=>{
    const {app}=home();
    assert.match(app.pasteExpiryText(Date.now()+15000),/不足 1 分钟/);
    assert.equal(app.pasteExpiryText(Date.now()-1000),'已过期');
});
function standaloneShare(extra={}){
    const events={};
    const window={addEventListener(name,listener){events[name]=listener;}};
    const nodes=new Map();
    const node=key=>{
        if(!nodes.has(key))nodes.set(key,{
            classList:{add(){}},setAttribute(){},focus(){},querySelector:node,insertAdjacentHTML(){},prepend(){},
            querySelectorAll:s=>s==='[data-tab]'?tabs:panels,append(child){this.firstChild=child;}
        });
        return nodes.get(key);
    };
    const tabs=['text','file','receive'].map(tab=>Object.assign(node('[data-tab="'+tab+'"]'),{dataset:{tab}}));
    const panels=tabs.map(tab=>({dataset:{panel:tab.dataset.tab}}));
    const document={referrer:extra.referrer,head:node('head'),currentScript:{hasAttribute:k=>k==='data-share'},body:node('body'),
        querySelector:s=>s==='.container'?null:node(s),documentElement:node('html'),
        createElement:tag=>tag==='header'?node('header'):({set innerHTML(value){document.template=value;},content:{firstChild:{...node('template'),style:{}}}})};
    const ctx={window,document,ShareCode,location:{origin},URL,...extra};
    vm.runInNewContext(read('app.js'),ctx,{filename:require.resolve('../public/app.js')});
    return {ctx,window,app:window.app,document,node,tabs,events};
}

test('独立收发按路径启动对应版本', () => {
    for (const pathname of ['/share', '/share/', '/classic/share', '/classic/share/']) {
        const {app} = standaloneShare({location:{origin, pathname}});
        assert.equal(app.v3, !pathname.startsWith('/classic/'));
        assert.equal(app.shareOnly, true);
    }
});

test('独立收发实际启动，切换页签复用同一嵌入页，嵌入模式跟随正文高度',async()=>{
    const {ctx,window,app,document,node,tabs,events}=standaloneShare();
    assert.ok(app.shareOnly);
    assert.match(document.template,/data-panel="text".*文本在本机加密后上传/);
    assert.match(document.template,/data-panel="file".*点对点直传.*双方需保持在线/);
    await app.openShareWorkspace('receive',app.parsePickup('382615'));
    const frame=node('[data-output]').firstChild;
    assert.equal(frame.src,'/p/'+await ShareCode.deriveId('382615')+'#382615');
    for(const tab of tabs)await tab.onclick();
    assert.equal(node('[data-output]').firstChild,frame);
    frame.hasAttribute=k=>k==='data-receipt';
    let resize;
    let closed=0;
    frame.isConnected=true;
    frame.closest=selector=>selector==='.share-desk'?{parentElement:{querySelector:key=>key==='[data-close]'?{click(){closed++;}}:null}}:null;
    const child={frameElement:frame,addEventListener(k,fn){this[k]=fn;}};
    frame.contentWindow=child;
    frame.parentElement=node('[data-output]');
    frame.parentElement.matches=s=>s==='[data-output]';
    vm.runInNewContext(read('app.js'),{...ctx,window:child,ResizeObserver:class{
        constructor(fn){resize=fn;} observe(){} disconnect(){}
    }},{filename:require.resolve('../public/app.js')});
    assert.equal(child.app,undefined);
    node('[data-receipt-home]').onclick();
    assert.equal(closed,1);
    let prevented=0;
    const escape={key:'Escape',preventDefault(){prevented++;}};
    child.keydown({...escape,isComposing:true});
    child.keydown({...escape,defaultPrevented:true});
    child.keydown({...escape,key:'Tab'});
    assert.equal(closed,1);
    child.keydown(escape);
    assert.equal(closed,2);
    frame.isConnected=false;
    child.keydown(escape);
    assert.equal(prevented,1);
    assert.equal(closed,2);
    assert.equal(typeof resize,'function');
    resize([{contentRect:{height:205}}]);
    assert.ok(parseInt(frame.style.height)>=205);
    const protectedOnLeave=()=>{
        let blocked=false;
        events.beforeunload({preventDefault(){blocked=true;}});
        return blocked;
    };
    node('textarea').value='未发送';
    assert.equal(protectedOnLeave(),true);
    node('textarea').value='';
    assert.equal(protectedOnLeave(),false);
    app.transferActive=true;
    assert.equal(protectedOnLeave(),true);
});
test('PAB31 草稿有变更时关闭需要确认，取消后原文与当前页签保留',async()=>{
    const {app}=home(),{output,panels}=desk(app);
    output.firstChild=null;
    await app.openShareWorkspace('text');
    let count=0;
    app.confirmAction=async message=>{count++;assert.match(message,/未发送/);return false;};
    await app.clearShareReceipt(true);
    assert.equal(count,1);
    assert.equal(app.workspace.querySelector('textarea').value,'draft');
    for (const panel of panels) assert.equal(panel.hidden,panel.dataset.panel!=='text');
});
for (const kind of ['text','file']) {
    test('B07 放弃时中止在途领取，卸载保护释放 '+kind,async t=>{
        const markup=kind==='text'?(await siteWithText(t)).markup:read('file.html');
        const hold=gate(),started=gate();
        const p=page(markup,async(path,opts)=>{
            if(path.endsWith('/meta')) return Response.json({exists:true,hasPin:true});
            started.resolve(opts.signal);
            await hold.promise;
            return Response.json({token:'expired',content:'stale'});
        });
        await tick();
        const done=p.submit(),signal=await started.promise;
        const blocked=()=>{
            let count=0;
            p.events.beforeunload({preventDefault(){count++;}});
            return count>0;
        };
        assert.ok(blocked());
        p.window.receiptState.discard();
        assert.ok(signal?.aborted);
        assert.equal(blocked(),false);
        hold.resolve();await done;
        assert.equal(p.window.receiptState.retained,false);
    });
}
test('PAB30 中转结果使用文件链接生成二维码，接收入口预填码并等用户提交',async()=>{
    const window={},nodes={},copies=[];
    let qr,receive;
    const find=k=>nodes[k]??={focus(){},closest(){},value:''};
    const actions={append:node=>receive=node};
    const result={querySelector:find,append:node=>assert.equal(node,actions)};
    const document={readyState:'loading',addEventListener(){},querySelector:()=>null,
        createElement:k=>k==='template'?{content:{firstChild:result}}:k==='div'?actions:{}};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),
        {window,document,ShareCode,URL,location:{origin},navigator:{clipboard:{writeText:v=>copies.push(v)}},
            qrcode:()=>({addData:v=>qr=v,make(){},createDataURL:()=>'data:image/gif;base64,AA=='})});
    const app=Object.create(window.App.prototype),{output,form}=desk(app);
    output.firstChild=null;
    const query=app.workspace.querySelector;
    app.workspace.querySelector=s=>s==='[data-results]'?{append:r=>assert.equal(r,result)}:query(s)??find(s);
    form.querySelector=()=>find('form input');
    app.loadScript=async()=>{};
    app.showPasteResult('lake-317',true,Date.now()+60000,{kind:'file'});
    await find('.paste-code').onclick();
    assert.deepEqual(copies,['lake-317']);
    assert.equal(qr,origin+'/f/lake-317');
    assert.match(find('.paste-qr img').src,/^data:image/);
    assert.equal(actions.className,'paste-actions');
    assert.equal(receive.className,'paste-receive');
    await receive.onclick();
    assert.equal(find('form input').value,'lake-317');
    find('form input').value='已有输入';
    await receive.onclick();
    assert.equal(find('form input').value,'已有输入');
    assert.equal(output.firstChild,null);
});

test('U01 长 Unicode 文件名截断后可完整下载',async t=>{
    const {first,download}=await grants(t,'a'.repeat(199)+'😀.txt');
    const res=await download(first);
    assert.equal(res.status,200);
    const name=decodeURIComponent(res.headers.get('content-disposition').split("UTF-8''")[1]);
    assert.ok(name.startsWith('a'.repeat(199)) && name.length<=200 && name.isWellFormed());
    assert.equal((await res.arrayBuffer()).byteLength,66);
});
for(const fault of ['header','open','read','hold','after-header']){
    test('U01 隔离 HTTP 失败后释放占用 '+fault,async t=>{
        const {first,second,download,key}=await grants(t,'demo.txt',fault);
        const res=await download(first);
        if(fault==='hold'){
            assert.equal(res.status,200);
            assert.equal((await download(second)).status,409);
            await res.body.cancel();
            await res.body.cancel();
        }else if(fault==='after-header'){
            assert.equal(res.status,200);
            await assert.rejects(res.arrayBuffer());
        }else{
            assert.equal(res.status,500);
            await res.text();
        }
        assert.equal((await download(first)).status,403,'失败释放后已使用凭据仍须失效');
        let retried;
        const deadline=Date.now()+2000;
        do {
            retried=await download(second);
            if(retried.status!==409)break;
            await retried.text();
            await new Promise(resolve=>setTimeout(resolve,10));
        }while(Date.now()<deadline);
        assert.equal(retried.status,200);
        const data=Buffer.from(await retried.arrayBuffer());
        assert.equal(data.byteLength,66);
        for(const [part,original] of [[data.subarray(0,36),'abcdefgh'],[data.subarray(36),'ij']]){
            const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:part.subarray(0,12)},key,part.subarray(12));
            assert.equal(Buffer.from(plain).toString(),original);
        }
        assert.ok([403,404].includes((await download(second)).status));
    });
}

test('U05 HEAD 拒绝后同一凭据仍可完成一次 GET',async t=>{
    const {first,second,download}=await grants(t,'head.bin');
    const head=await download(first,'HEAD');
    const res=await download(first);
    assert.equal(res.status,200);
    assert.equal((await res.arrayBuffer()).byteLength,66);
    assert.equal(head.status,405);
    assert.equal(head.headers.get('allow'),'GET');
    assert.ok([403,404].includes((await download(second)).status));
});

for(const mode of ['关闭','同文重开','逆序','继续编辑','同文重写']){
    test('U02 文本发送归属 '+mode,async()=>{
        const window={},entered=gate(),release=gate(),results=[];
        const document={readyState:'loading',addEventListener(){},querySelector:()=>({})};
        let requests=0;
        vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),
            {window,document,ShareCode,URL,location:{origin},crypto,TextEncoder,btoa,fetch:async()=>{
                const id=++requests;
                if(id===1){entered.resolve();await release.promise;}
                return Response.json({success:true,expiresAt:id});
            }});
        const app=Object.create(window.App.prototype);
        desk(app);
        app.workspace.remove=()=>{};
        app.confirmAction=async()=>true;
        app.showPasteResult=(_,pin,id)=>results.push(id);
        const editor=app.workspace.querySelector('textarea');
        let changed;
        editor.addEventListener=(type,fn)=>{if(type==='input')changed=fn;};
        editor.removeEventListener=()=>{};
        const old=app.createPaste('draft');
        await entered.promise;
        if(mode==='关闭'||mode==='同文重开'){
            await app.clearShareReceipt(true);
            if(mode==='同文重开') desk(app);
        }else{
            editor.value='new';
            changed?.();
            if(mode==='逆序') await app.createPaste('new');
            if(mode==='同文重写') editor.value='draft';
        }
        release.resolve();
        await old;
        if(mode==='同文重开') assert.equal(app.workspace.querySelector('textarea').value,'draft');
        if(mode==='继续编辑') assert.equal(editor.value,'new');
        if(mode==='同文重写') assert.equal(editor.value,'draft');
        assert.deepEqual(results,mode==='逆序'?[2]:mode.includes('编辑')||mode==='同文重写'?[1]:[]);
    });
}

for(const shareOnly of [false,true]) for(const mode of ['草稿','发送结果','空白','已有领取','解析中']){
    test('U03 中转到达保留原工作区 '+mode+(shareOnly?' 独立':' 内嵌'),async()=>{
        const redirects=[],messages=[];
        const window={addEventListener(){},ShareCode,location:{assign:url=>redirects.push(url)}};
        const document={readyState:'loading',addEventListener(){},querySelector(){},
            createElement:()=>({content:{firstChild:{}}})};
        const ctx={window,document,ShareCode,URL,location:{origin},crypto,TextEncoder,clearTimeout,clearInterval};
        vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),ctx);
        ctx.performance=performance;
        vm.runInNewContext(read('rtc-transfer.js'),ctx);
        const app=window.app=Object.create(window.App.prototype);
        app.shareOnly=shareOnly;
        app.showToast=m=>messages.push(m);
        const {output}=desk(app);
        const root=app.workspace, editor=root.querySelector('textarea');
        const draft=editor.value=mode==='草稿'?'未发文本':'';
        const result=mode==='发送结果'?{code:'old'}:null;
        const select=root.querySelector;
        root.querySelector=s=>s==='[data-results]'?result:select(s);
        app.hidePasteResult=()=>assert.fail('不应清除原分享结果');
        const retained=mode==='已有领取'?output.firstChild:null;
        output.firstChild=retained;
        output.append=frame=>{output.firstChild=frame;};
        const rtc=window.RtcTransfer;
        window.crypto=crypto;
        window.RTCPeerConnection=class {};
        ctx.fetch=async()=>Response.json({token:'receiver',room:{name:'fixture',size:1}});
        Object.assign(rtc,{getConfig:async()=>({}),createOverlay(){},paint(){},pollLoop(){},toast:m=>messages.push(m)});
        await app.openPickup(app.parsePickup('12345'));
        assert.equal(rtc.active,true);
        const pendingId=gate();
        let resolving;
        if(mode==='解析中'){
            ctx.ShareCode={...ShareCode,deriveId:()=>pendingId.promise};
            resolving=app.openShareWorkspace('receive',app.parsePickup('382615'));
            assert.equal(app.resolvingPickup,true);
        }
        await rtc.handleControl({event:'relay',code:'lake-317'});
        assert.deepEqual(redirects,[]);
        assert.equal(app.workspace,root);
        assert.equal(editor.value,draft);
        assert.equal(root.querySelector('[data-results]'),result);
        assert.equal(rtc.active,false);
        if(mode==='解析中'){
            assert.equal(output.firstChild,null);
            assert.match(messages.join(' '),/lake-317/);
            const id=await ShareCode.deriveId('382615');
            pendingId.resolve(id);
            await resolving;
            assert.equal(output.firstChild.src,'/p/'+id+'#382615');
            assert.equal(app.resolvingPickup,false);
        }else if(retained){
            assert.equal(output.firstChild,retained);
            assert.match(messages.join(' '),/lake-317/);
        }else assert.equal(output.firstChild.src,'/f/lake-317');
    });
}

test('U04 确认清除期间子页完成初始化，废弃最新控制器一次',async()=>{
    const {app}=home(),{output}=desk(app);
    const child=output.firstChild.contentWindow;
    delete child.receiptState;
    let discarded=0;
    const confirmation=gate();
    app.confirmAction=()=>confirmation.promise;
    const clearing=app.clearShareReceipt(false);
    child.receiptState={busy:true,retained:false,discard(){discarded++;}};
    confirmation.resolve(true);
    await clearing;
    assert.equal(discarded,1);
    assert.equal(output.firstChild,null);
});

test('privacy 取件证明派生期间废弃后保持空值，零领取请求',async t=>{
    const {markup,code}=await siteWithText(t);
    const entered=gate(),release=gate();
    let calls=0;
    const instrumented=markup.replace('let shareProof = null;', 'let shareProof = null; window.readProof=()=>shareProof;');
    const p=page(instrumented,async()=>{calls++;},'/p/'+code,undefined,{
        ...ShareCode,deriveProof:async()=>{entered.resolve();await release.promise;return 'synthetic';}
    });
    const task=p.submit();
    await entered.promise;
    p.window.receiptState.discard();
    release.resolve();
    await task;
    await tick();
    assert.equal(calls,0);
    assert.equal(p.window.readProof(),null);
});

test('touch 收发结果关闭热区至少 44 像素',()=>{
    const rule=read('styles.css').match(/\.share-desk \.paste-close\s*\{([^}]+)\}/)[1];
    for(const dimension of ['width','min-height']){
        const px=Number(rule.match(new RegExp('(?:^|;)\\s*'+dimension+':\\s*(\\d+)px'))?.[1]);
        assert.ok(px>=44,dimension+' '+px);
    }
});

function quickShare(code=ShareCode){
    const nodes=new Map(),listeners={},results=[],submitted=gate(),release=gate();
    const node=key=>{
        if(!nodes.has(key))nodes.set(key,Object.assign(new EventTarget(),{
            value:'',hidden:true,style:{},dataset:{},classList:{toggle(){}},setAttribute(){},focus(){},closest(){return null;}
        }));
        return nodes.get(key);
    };
    const window={addEventListener(name,fn){listeners[name]=fn;}};
    const document={readyState:'loading',addEventListener(){},querySelector:s=>s.includes('.ui-dialog-overlay')?null:node(s)};
    let count=0,task;
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.App=App; let app;'),{
        window,document,ShareCode:code,URL,location:{origin},crypto,TextEncoder,btoa,Event,setInterval(){},
        getComputedStyle:()=>({maxHeight:'300px'}),fetch:async path=>{
            assert.equal(path,'/api/p');
            const id=++count;
            if(id===1){submitted.resolve();await release.promise;}
            return Response.json({success:true,expiresAt:id});
        }
    });
    const app=Object.assign(Object.create(window.App.prototype),{
        pasteMode:false,localSettingsChanged:()=>false,showUiDialog:async()=>({choices:{ttl:'5'}}),
        showPasteResult:(_,pin,id)=>results.push(id),showToast:m=>assert.fail(m)
    });
    for(const name of ['setLocalStatus','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries'])app[name]=()=>{};
    const search=app.handleSearch.bind(app);
    app.handleSearch=()=>task=search();
    app.bind();
    const input=node('#searchInput');
    input.addEventListener('input',input.oninput);
    const type=value=>{input.value=value;input.dispatchEvent(new Event('input'));};
    const key=(key,options={})=>{
        const event=Object.assign(new Event('keydown',{cancelable:true}),{key,...options});
        input.dispatchEvent(event);
        document.onkeydown(event);
        return task;
    };
    const blocked=()=>{
        let prevented=false;
        const event={preventDefault(){prevented=true;}};
        listeners.beforeunload(event);
        assert.equal(event.returnValue==='',prevented);
        return prevented;
    };
    input.setSelectionRange=()=>{};
    let serial=0;
    document.body={append(){}};
    document.createElement=()=>{
        const id=++serial;
        const find=s=>node(id+s);
        find('form').querySelector=find;
        find('form').reset=()=>{};
        find('[data-output]').append=function(frame){this.firstChild=frame;};
        return {content:{firstChild:{querySelector:find,querySelectorAll:()=>[],remove(){}}}};
    };
    return {app,node,input,type,key,blocked,results,submitted,release,count:()=>count,exit:()=>node('#modeBtn').onclick()};
}

test('U02draft 首页正式绑定仅有效快捷正文保护离页，成功后释放',async()=>{
    const {app,input,type,key,blocked,results,submitted,release}=quickShare();
    for(const value of ['','搜索词','a>b','>','>  \n ']){
        type(value);
        assert.equal(blocked(),false,value);
    }
    type('> 第一行\n第二行');
    assert.equal(app.workspace,undefined);
    assert.ok(blocked(),'快捷正文必须受保护');
    assert.equal(key('Enter',{shiftKey:true}),undefined);
    const sending=key('Enter');
    await submitted.promise;
    assert.ok(blocked());
    release.resolve();await sending;
    assert.deepEqual(results,[1]);
    assert.equal(input.value,'');
    assert.equal(blocked(),false);
    for(const flag of ['transferActive','localPending','localError']){
        app[flag]=true;assert.ok(blocked());app[flag]=false;
    }
    desk(app);assert.ok(blocked());
});

for(const mode of ['退出','Esc','新搜索','移除触发符','同文重开','继续编辑','同文重输','逆序']){
    test('U02quick 快捷发送后 '+mode,async()=>{
        const {input,type,key,exit,blocked,results,submitted,release}=quickShare();
        type('> 同文');
        const first=key('Enter');
        await submitted.promise;
        if(mode==='退出')exit();
        else if(mode==='移除触发符')type('新搜索');
        else if(mode==='继续编辑'||mode==='同文重输'){
            type('> 后续输入');
            if(mode==='同文重输')type('> 同文');
        }else{
            key('Escape');
            if(mode==='新搜索')type('新搜索');
            if(mode==='同文重开')type('> 同文');
            if(mode==='逆序'){type('> 第二次');await key('Enter');}
        }
        const draft=input.value;
        assert.equal(draft,({'新搜索':'新搜索','移除触发符':'新搜索','同文重开':'> 同文','同文重输':'> 同文','继续编辑':'> 后续输入'})[mode]||'');
        assert.equal(blocked(),draft.startsWith('>'));
        release.resolve();await first;
        assert.equal(input.value,draft);
        assert.equal(blocked(),draft.startsWith('>'));
        assert.deepEqual(results,mode==='逆序'?[2]:['继续编辑','同文重输'].includes(mode)?[1]:[]);
    });
}

test('U02quick 快捷确认迟到，退出后同文重开也禁止提交旧确认',async()=>{
    const {app,type,key,exit,blocked,input,results,release,count}=quickShare();
    const choice=gate();
    app.showUiDialog=()=>choice.promise;
    type('> 同文');
    const first=key('Enter');
    exit();type('> 同文');
    release.resolve();choice.resolve({choices:{ttl:'5'}});
    await first;
    assert.equal(count(),0);
    assert.equal(input.value,'> 同文');
    assert.ok(blocked());
    assert.deepEqual(results,[]);
});

for(const mode of ['文件取消','文本成功','继续编辑','同文重输']){
    test('U02A 快捷正文转交工作区 '+mode,async()=>{
        const {app,node,input,type,blocked,submitted,release,results}=quickShare();
        let picks=0,asked=0;
        node('#transferFileInput').click=()=>picks++;
        type('> 第一行\n第二行');
        node(mode==='文件取消'?'#captionShareFile':'#captionShareText').onclick();
        const root=app.workspace,editor=root.querySelector('textarea');
        assert.equal(editor.value,'第一行\n第二行');
        assert.equal(input.value,'');
        assert.equal(blocked(),true);
        app.confirmAction=async()=>{asked++;return false;};
        if(mode==='文件取消'){
            assert.equal(picks,1);
        }else{
            const button=root.querySelector('[data-send]');
            const job=button.onclick({currentTarget:button});
            await submitted.promise;
            if(mode!=='文本成功'){
                editor.value='继续输入';
                editor.dispatchEvent(new Event('input'));
                if(mode==='同文重输')editor.value='第一行\n第二行';
            }
            release.resolve();await job;
            assert.deepEqual(results,[1]);
            assert.equal(blocked(),mode!=='文本成功');
        }
        await root.querySelector('[data-close]').onclick();
        if(mode!=='文本成功'){
            assert.equal(asked,1);
            assert.equal(app.workspace,root);
            assert.equal(editor.value,mode==='继续编辑'?'继续输入':'第一行\n第二行');
            app.confirmAction=async()=>true;
            await root.querySelector('[data-close]').onclick();
        }else assert.equal(asked,0);
        assert.equal(app.workspace,null);
        assert.equal(blocked(),false);
    });
}

for(const mode of ['中转','逆序','旧失败','旧挂起']){
    test('U03A 关闭后新取件独立解析 '+mode,async()=>{
        const old=Promise.withResolvers(),next=gate(),calls=[];
        const {app}=quickShare({...ShareCode,deriveId:code=>{
            calls.push(code);
            return code==='123456'?old.promise:next.promise;
        }});
        const messages=[];
        app.showToast=m=>messages.push(m);
        const first=app.openShareWorkspace('receive',app.parsePickup('123456'));
        const root=app.workspace;
        await root.querySelector('[data-close]').onclick();
        assert.equal(app.workspace,null);
        const fresh=mode==='中转'?app.openRelayPickup('lake-317'):
            app.openShareWorkspace('receive',app.parsePickup('234567'));
        const output=app.workspace.querySelector('[data-output]');
        if(mode==='中转'){
            await fresh;
            assert.equal(output.firstChild?.src,'/f/lake-317');
        }else assert.deepEqual(calls,['123456','234567']);
        if(mode!=='旧挂起'){
            if(mode==='旧失败')old.reject(Error('旧操作'));
            else old.resolve('a'.repeat(26));
            await first;
        }
        if(mode!=='中转'){
            assert.equal(app.resolvingPickup,true);
            next.resolve('b'.repeat(26));
            await fresh;
            assert.equal(output.firstChild.src,'/p/'+'b'.repeat(26)+'#234567');
        }else assert.equal(output.firstChild.src,'/f/lake-317');
        assert.equal(app.resolvingPickup,false);
        assert.deepEqual(messages,[]);
    });
}

test('PAB32 隔离 HTTP 合成分享全生命周期标准输出和错误输出隐私',async t=>{
    const env={};
    const site=await installation(t,{env});
    const clock=site.dir+'/log-clock.cjs';
    fs.writeFileSync(clock,`
        const now=Date.now;
        Date.now=()=>now()+(require('node:fs').existsSync('advance-clock')?301000:0);
        console.error('synthetic-stderr-marker');
    `);
    env.NODE_OPTIONS='--require="'+clock+'"';
    await site.start();
    const window={};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.codec=Crypto; let app;'),
        {window,document:{readyState:'loading',addEventListener(){}},crypto,TextEncoder,btoa});
    const plain='synthetic-private-message-413';
    const [pin,wrong]=['0981','0678','0567'].filter(value=>!site.base.includes(value));
    const secrets=[plain,pin,wrong,'invalid-private-pin'];
    const make=async short=>{
        const id=await ShareCode.deriveId(short);
        const proof=await ShareCode.deriveProof(short);
        const content=await window.codec.encryptWithShortCode(plain,short,pin);
        secrets.push(short,proof,content);
        const body={code:id,content,proof,pin,ttl:5};
        if(short==='845123')assert.equal((await site.request('/api/p',{body:{...body,pin:'invalid-private-pin',content:plain}})).status,400);
        assert.equal((await site.request('/api/p',{body})).status,200);
        const take=(value=pin,ip='192.0.2.1')=>site.request('/api/p/'+id,{
            headers:{'X-Forwarded-For':ip},body:{proof,pin:value}});
        return {id,take,content};
    };
    const once=await make('845123');
    assert.equal((await once.take(wrong)).status,403);
    assert.equal((await (await once.take()).json()).content,once.content);
    assert.equal((await once.take()).status,404);
    const destroyed=await make('845124');
    for(let i=1;i<=20;i++){
        const response=await destroyed.take(wrong,'192.0.2.'+(i+1));
        assert.equal(response.status,403);
        if(i===20)assert.match((await response.json()).error,/销毁/);
    }
    assert.equal((await destroyed.take()).status,404);
    const expired=await make('845125');
    fs.writeFileSync(site.dir+'/advance-clock','1');
    assert.equal((await expired.take()).status,404);
    const logs=await site.capturedLogs();
    for(const value of secrets)assert.equal(logs.includes(value),false,'敏感值出现在日志中');
    assert.ok(logs.includes('synthetic-stderr-marker'));
    for(const item of [once,destroyed,expired])assert.ok(logs.includes('Created: '+item.id));
    assert.ok(logs.includes('Retrieved and deleted: '+once.id));
    assert.ok(logs.includes('Destroyed due to distributed PIN failures: '+destroyed.id));
});

test('PAB31 隔离 HTTP 完整发送后迟到 close 仅扣一次',async t=>{
    const {site,path,first,second,download}=await grants(t,'late.bin','late-close',2);
    const response=await download(first);
    assert.equal(response.status,200);
    assert.equal((await response.arrayBuffer()).byteLength,66);
    assert.equal((await download(first)).status,403);
    const access=await site.request(path+'/access',{body:{pin:'2468'}});
    assert.equal(access.status,200);
    const spare=await access.json();
    assert.equal(spare.remainingDownloads,1);
    const last=await download(second);
    assert.equal(last.status,200);
    assert.equal((await last.arrayBuffer()).byteLength,66);
    assert.equal((await download(spare.token)).status,403);
    assert.ok((await site.capturedLogs()).includes('synthetic-late-close'));
});

for(const stage of ['初始化取消','完成回执丢失','缺失','异常'])test('PAB36 独立收发上传撤销 '+stage,async t=>{
    const site=await installation(t);
    await site.start();
    let cancel,code,token,revoked=false;
    const notices=[],results=[],deletes=[];
    const transport=async(path,options)=>{
        const response=await fetch(site.base+path,{...options,headers:{...options.headers,Origin:site.base}});
        if(path==='/api/file/init'){
            const init=await response.json();
            code=init.code;
            token=init.revokeToken;
            if(stage==='缺失')delete init.revokeToken;
            if(stage==='异常')init.revokeToken='bad';
            if(stage!=='完成回执丢失')cancel();
            return Response.json(init);
        }
        if(path.endsWith('/finish'))throw Error('模拟回执丢失');
        if(options.method==='DELETE'){
            deletes.push(path);
            revoked=!!token&&options.headers['X-Pabu-Revoke']===token&&response.ok;
        }
        return response;
    };
    const {app,node,events}=standaloneShare({fetch:transport,AbortController,AbortSignal,DOMException,crypto,TextEncoder});
    Object.assign(app,{ensureRtcTransfer:async()=>null,showUiDialog:async()=>({choices:{ttl:'5'}}),
        showTransferProgress:(_,stop)=>{cancel=stop;return {update(){},close(){}};},
        showToast:text=>notices.push(text),showPasteResult:(...args)=>results.push(args)});
    const select=node('input[type=file]');
    select.files=[{name:'fixture',size:1,slice:()=>new Blob(['a'])}];
    const send=app.shareFile.bind(app);
    let done;
    app.shareFile=file=>done=send(file);
    select.onchange();
    await done;
    const valid=stage==='初始化取消'||stage==='完成回执丢失';
    assert.ok(code);
    assert.deepEqual(deletes,valid?['/api/file/'+code]:[]);
    assert.equal(revoked,valid);
    assert.equal((await (await site.request('/api/file/'+code+'/meta')).json()).exists,!valid);
    assert.equal(notices.join('').includes('撤销未确认'),!valid);
    assert.equal(results.length,0);
    assert.equal(app.transferActive,false);
    assert.equal(app.relayUploads,0);
    events.beforeunload({preventDefault(){assert.fail('残留忙碌');}});
});

for (const stage of ['缺失','混用','正常']) test('上传实例 独立页 '+stage, async t => {
    const site = await installation(t);
    await site.start();
    const messages=[], results=[], writes=[], paths=[];
    let token, revoked=0;
    const transport=async(path,options)=>{
        paths.push(path);
        if (/\/(chunk\/\d+|finish)$/.test(path)) writes.push(Boolean(token && options.headers['X-Pabu-Upload']===token));
        const res=await fetch(site.base+path,{...options,headers:{...options.headers,Origin:site.base}});
        if(path==='/api/file/init'){
            const data=await res.json();
            token=data.uploadToken;
            if(stage==='缺失')delete data.uploadToken;
            if(stage==='混用')data.uploadToken=data.revokeToken;
            return Response.json(data);
        }
        if(options.method==='DELETE' && res.ok)revoked++;
        return res;
    };
    const {app,node}=standaloneShare({fetch:transport,AbortController,AbortSignal,DOMException,crypto,TextEncoder});
    Object.assign(app,{ensureRtcTransfer:async()=>null,showUiDialog:async()=>({choices:{ttl:'5'}}),
        showTransferProgress:()=>({update(){},close(){}}),showToast:m=>messages.push(m),showPasteResult:(...args)=>results.push(args)});
    const select=node('input[type=file]');
    select.files=[{name:'fixture',size:1,slice:()=>new Blob(['a'])}];
    const send=app.shareFile.bind(app);
    let done;
    app.shareFile=file=>done=send(file);
    select.onchange();
    await done;
    const valid=stage==='正常';
    assert.deepEqual(writes,valid?[true,true]:[]);
    assert.equal(results.length,valid?1:0);
    assert.equal(revoked,valid?0:1);
    if(!valid)assert.match(messages.join(''),/刷新.*重传/);
    assert.ok(token&&!JSON.stringify([messages,results,paths]).includes(token));
    assert.equal(app.transferActive,false);
});

test('旧首页分享文本原位展开并保留离页保护',()=>{
    const {app,node,input,type,blocked}=quickShare();
    app.classic=true;
    type('原位正文');
    node('#captionShareText').onclick();
    assert.equal(input.value,'> 原位正文');
    assert.equal(app.pasteMode,true);
    assert.ok(!app.workspace);
    assert.ok(blocked());
});

test('新版收发卡片在提交前校验有效期与 PIN，离开工作区不发送',async()=>{
    const {app}=home(),calls=[];
    const fields={
        '[data-pin]':{value:'123',focus(){}},'[data-protect]':{checked:true},
        '[data-ttl]':{value:'15'},'[data-pin-error]':{hidden:true}
    };
    const root=app.workspace={querySelector:s=>fields[s]};
    app.createPaste=(text,pin,options)=>calls.push([text,pin,options.ttlMinutes]);
    const send=()=>app.sendProtectedText(root,'内容');
    await send();
    assert.equal(fields['[data-pin-error]'].hidden,false);
    fields['[data-pin]'].value='0123';
    fields['[data-ttl]'].value='999';
    await send();
    assert.equal(calls.length,0);
    fields['[data-ttl]'].value='60';
    await send();
    assert.equal(fields['[data-pin]'].value,'');
    fields['[data-protect]'].checked=false;
    await send();
    app.workspace=null;
    await send();
    assert.deepEqual(calls,[['内容','0123',60],['内容',null,60]]);
});

test('独立收发继续取件时清除取件地址并保留版本', async () => {
    for (const pathname of ['/share', '/classic/share']) {
        const urls = [];
        const {app} = standaloneShare({location:{origin,pathname}, history:{
            replaceState(_state, _title, url){urls.push(url);}
        }});
        desk(app);
        app.confirmAction = async () => true;
        await app.clearShareReceipt(false);
        assert.deepEqual(urls, [pathname]);
    }
});

test('文本和文件直达默认返回新版，同源旧版保留旧版', async()=>{
    for(const pathname of ['/p/example','/f/example']){
        for(const [referrer,v3] of [[origin+'/share/',true],['',true],
            [origin+'/',true],[origin+'/classic/',false],[origin+'/classic/share',false],[origin+'/classic/share/',false],
            ['https://outside.test/classic/share',true],
            [origin+'/admin/',true],['https://outside.test/classic/',true]]){
            const {app,node}=standaloneShare({referrer,location:{origin,pathname}});
            assert.equal(app.v3,v3);
            let close;
            app.clearShareReceipt=value=>{close=value;};
            node('[data-receipt-home]').onclick();
            assert.equal(close,true);
        }
    }
});

test('文件 PIN 错误解除 inert 后交还焦点，再次验证可进入下载',async()=>{
    let tries=0;
    const p=page(read('file.html'),path=>{
        if(path.endsWith('/meta'))return Response.json({exists:true,hasPin:true});
        if(++tries===1)return Response.json({code:'pin_required',error:'请重试'},{status:403});
        return Response.json({name:'sample',size:2});
    });
    await tick();
    const input=p.get('#pinInput');
    let selected=0;
    input.select=()=>selected++;
    input.focus=()=>{if(!p.get('#pinForm').inert)p.window.focused=input;};
    p.window.focused=null;
    await p.submit();
    assert.equal(p.get('#pinError').hidden,false);
    assert.equal(p.window.focused,input);
    assert.equal(selected,1);
    await p.submit();
    assert.equal(p.get('#pinError').hidden,true);
    assert.equal(p.window.focused,p.get('#downloadBtn'));
    assert.equal(tries,2);
});

test('取件忙碌时重复关闭只确认一次，取消后原副本与焦点保留',async()=>{
    const {app,document,node}=standaloneShare();
    const answer=gate();
    let asks=0,restored=0;
    const target={isConnected:true,getClientRects:()=>[{}],focus(){restored++;}};
    const state={busy:true};
    const frame={contentWindow:{document:{activeElement:target},receiptState:state}};
    document.activeElement=node('[data-output]').firstChild=frame;
    node('textarea').value='';
    app.confirmAction=()=>{asks++;return answer.promise;};
    const first=app.clearShareReceipt(true);
    await app.clearShareReceipt(true);
    assert.equal(asks,1);
    answer.resolve(false);
    await first;
    assert.equal(restored,1);
    assert.equal(node('[data-output]').firstChild,frame);
    state.retained=true;
    state.busy=false;
    await app.clearShareReceipt(false);
    assert.equal(asks,2);
    assert.equal(restored,2);
    assert.equal(node('[data-output]').firstChild,frame);
});

test('收发原生选择器先收起选项，重复和输入法 Escape 不退出',()=>{
    for (const supported of [true,false]) {
        const {app}=standaloneShare({CSS:{supports:()=>supported}});
        let open=true,closed=0;
        app.clearShareReceipt=()=>closed++;
        const select={matches:()=>open};
        const key={key:'Escape',target:{closest:()=>select},preventDefault(){},stopPropagation(){}};
        app.workspace.onkeydown(key);
        open=false;
        app.workspace.onkeydown({...key,repeat:true});
        app.workspace.onkeydown({...key,isComposing:true});
        assert.equal(closed,0);
        app.workspace.onkeydown(key);
        assert.equal(closed,Number(supported));
        app.workspace.onkeydown({...key,target:{}});
        assert.equal(closed,Number(supported)+1);
    }
});

test('收件页签隐藏发送结果，返回分享保留节点', async () => {
    const {app,node} = standaloneShare({location:{origin,pathname:'/share'}});
    const results = node('[data-results]');
    const sent = {};
    results.append(sent);
    await app.openShareWorkspace('receive');
    assert.equal(results.hidden,true);
    await app.openShareWorkspace('file');
    assert.equal(results.hidden,false);
    assert.equal(results.firstChild,sent);
});

test('文本领取的两个入口共用隐藏操作区，解密失败不显示操作',async t=>{
    const {markup} = await siteWithText(t);
    const p = page(markup, async()=>Response.json({content:'invalid'}));
    await p.submit();
    assert.match(p.get('.container').innerHTML,/id="textActions" hidden/);
    assert.equal(p.get('#textActions').hidden,true);
    assert.equal(p.window.receiptState.retained,false);
});

test('文件元数据故障可手动重试，重试只读元数据直到 PIN 确认',async()=>{
    let calls=0;
    const p=page(read('file.html'), async path=>{
        assert.match(path,/\/meta$/);
        if (++calls===1) throw Error('offline');
        return Response.json({exists:true,hasPin:true});
    });
    await tick();
    assert.equal(p.get('#retryFile').hidden,false);
    await p.get('#retryFile').onclick();
    assert.equal(calls,2);
    assert.equal(p.get('#errorBox').hidden,true);
    assert.equal(p.get('#pinPanel').hidden,false);
});

test('无 PIN 文本临时失败允许主动重试，消耗后不能重试',async t=>{
    const site=await installation(t);
    await site.start();
    const code=await ShareCode.deriveId('382615'),proof=await ShareCode.deriveProof('382615');
    assert.equal((await site.request('/api/p',{body:{code,proof,content:'invalid'}})).status,200);
    const markup=await (await site.request('/p/'+code)).text();
    assert.match(markup,/id="textActions" hidden/);
    let calls=0;
    const instrumented=markup.replace(/claim\(\);\s*<\/script>/,'window.initial=claim();</script>');
    const p=page(instrumented,async(path,opt)=>{
        if (++calls===1) return new Response('{}',{status:503});
        return site.request(path,{body:JSON.parse(opt.body)});
    },'/p/'+code);
    const retry=p.get('#retryText');
    await p.window.initial;
    assert.equal(retry.hidden,false);
    assert.equal(p.get('#textActions').hidden,true);
    retry.onclick();
    for(let i=0;i<100 && p.window.receiptState.busy;i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(p.window.receiptState.consumed);
    assert.equal(p.get('#textActions').hidden,true);
    assert.equal(retry.hidden,true);
    retry.onclick();
    assert.equal(calls,2);
});

test('C06 direct-only configuration failure cannot enter relay flow',async()=>{
    const {app}=home();
    const notices=[];
    app.showToast=message=>notices.push(message);
    app.ensureRtcTransfer=async()=>({directOnly:true,isSupported:()=>true,share:async()=>({reason:'config'})});
    app.shareFileRelay=()=>assert.fail('unexpected relay');
    await app.shareFile({size:1});
    assert.match(notices[0],/配置/);
});

test('文本按 UTF-8 字节切换 TXT，保留草稿且不带入 PIN 与有效期', async () => {
    const {app,node} = standaloneShare({location:{origin,pathname:'/share'},TextEncoder,File,AbortController});
    const editor = node('textarea'), button = node('[data-send]');
    editor.removeAttribute = () => {};
    const counter = node('#shareCapacity');
    for (const [bytes, hidden] of [[235929,true],[235930,false],[0,true]]) {
        editor.value = 'x'.repeat(bytes);
        editor.oninput();
        assert.equal(counter.hidden, hidden);
        assert.equal(counter.textContent === '', hidden);
    }
    const exact = '文'.repeat(87380) + '📄';
    editor.value = exact;
    editor.oninput();
    assert.match(node('#shareCapacity').textContent,/剩余 0 /);
    const original = button.textContent;
    const content = '  ' + exact + 'a\n';
    editor.value = content;
    editor.oninput();
    assert.match(button.textContent,/TXT/);
    assert.equal(node('[data-protect]').disabled,true);
    let file;
    app.shareFile = selected => { file = selected; };
    await button.onclick({currentTarget:button});
    assert.equal(file.name,'Pabu.txt');
    assert.equal(await file.text(),content);
    assert.equal(editor.value,content);
    editor.value = '短文本';
    editor.oninput();
    assert.equal(button.textContent,original);
    assert.equal(node('[data-protect]').disabled,false);
});

test('中转确认说明加密和单次领取，拒绝时不上传并通知对端',async()=>{
    const {app}=home(),calls=[];
    const window={},document={readyState:'loading',addEventListener(){}};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.API=API; window.App=App; let app;'),
        {window,document,ShareCode,URL,location:{origin},crypto,TextEncoder});
    window.API.get=async path=>{assert.equal(path,'/api/file/limits');return {maxFileBytes:4096};};
    app.uploadFile=()=>assert.fail('未经确认上传');
    app.showUiDialog=async spec=>{
        assert.match(spec.message,/客户端加密后上传.*仅可领取一次.*请确认后上传/);
        assert.equal(spec.closeOnBackdrop,false);
        calls.push('confirm');
        return null;
    };
    await window.App.prototype.shareFileRelay.call(app,{name:'sample',size:32},value=>calls.push(value));
    assert.deepEqual(calls,['confirm',null]);
});

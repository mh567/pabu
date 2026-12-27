'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('./helpers/installation');

test('HTTP: /admin serves the dedicated admin shell without a front-page entry', async (t) => {
    const app = await installation(t);
    await app.start();
    for (const route of ['/admin', '/admin/']) {
        const res = await app.request(route);
        assert.equal(res.status, 200, `${route} 应返回管理页`);
        assert.match(res.headers.get('content-type') || '', /text\/html/);
        const html = await res.text();
        assert.match(html, /classList\.add\('admin-page'\)/, '管理页应先打上整页标记');
        assert.equal(html.includes('id="adminBtn"'), false, '首页管理按钮已移除');
    }
});

test('HTTP: weak password can only be changed, strong session protects navigation and survives restart', async (t) => {
    const app = await installation(t);
    await app.start();
    const login = async (password) => app.request('/api/verify-password', { password, body: {} });
    const unauthenticated = await app.request('/api/admin/navigation');
    assert.equal(unauthenticated.status, 401);
    const weakLogin = await login('admin123');
    assert.equal((await weakLogin.json()).passwordChangeRequired, true);
    const weakCookie = weakLogin.headers.get('set-cookie').split(';')[0];
    assert.match(weakCookie, /^pabu_session=/);
    assert.equal((await app.request('/api/admin/navigation', { cookie: weakCookie })).status, 401);

    const changed = await app.request('/api/change-password', {
        cookie: weakCookie,
        body: { currentPassword: 'admin123', newPassword: 'StrongPass123!' }
    });
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).reauth,true);
    assert.equal(changed.headers.getSetCookie().length,1);
    assert.ok(changed.headers.get('set-cookie').startsWith('pabu_session=;'));
    assert.equal((await app.request('/api/admin/navigation',{cookie:weakCookie})).status,401);
    assert.equal((await (await login('admin123')).json()).valid,false);
    const adminCookie = (await login('StrongPass123!')).headers.get('set-cookie').split(';')[0];
    assert.match(adminCookie, /^pabu_session=/);
    assert.equal((await app.request('/api/admin/navigation', { cookie: adminCookie })).status, 200);
    await app.stop();
    await app.start();
    assert.equal((await app.request('/api/admin/navigation', { cookie: adminCookie })).status, 200);
    await app.request('/api/logout', { cookie: adminCookie, body: {} });
    assert.equal((await app.request('/api/admin/navigation', { cookie: adminCookie })).status, 401);
});

for (const changing of [true,false]) test('隔离 HTTP 客户端断开后释放'+(changing?'改密锁且等待实际写完':'普通管理写计数'),async t=>{
    const {app,current,next,cookie,login,wait,resume}=await require('./helpers/admin-write-gate.cjs')(t);
    const path=changing?'/api/change-password':'/api/trust-device';
    const controller=new AbortController();
    const change={currentPassword:current,newPassword:next};
    const req=fetch(app.base+path,{method:'POST',signal:controller.signal,headers:{
        Cookie:cookie,Origin:app.base,'User-Agent':'pabu-auth-test','Content-Type':'application/json',
        'X-Pabu-Request':'1','X-Test-Gate':'1'
    },body:JSON.stringify(changing?change:{trusted:true})});
    await wait('busy');controller.abort();await assert.rejects(req,{name:'AbortError'});await wait('closed');
    if(changing){
        assert.equal((await app.request('/api/trust-device',{cookie,body:{trusted:true}})).status,503);
        assert.equal((await login(current)).status,503);
        resume();
        await wait('completed');
    }else assert.equal((await (await app.request('/api/session',{cookie})).json()).trusted,true);
    const fresh=await login(changing?next:current);
    assert.equal(fresh.status,200,'处理完成后登录');
    const token=fresh.headers.get('set-cookie').split(';')[0];
    assert.equal((await app.request('/api/trust-device',{cookie:token,body:{trusted:false}})).status,200);
    const result=await app.request('/api/change-password',{cookie:token,body:{
        currentPassword:changing?next:current,newPassword:crypto.randomUUID()+'Tx9!'
    }});
    assert.equal(result.status,200,'处理完成后改密');
    assert.equal((await result.json()).reauth,true);
});

require('./admin-logout-race.cjs');

test('PAB28 改密清除全部普通及可信会话，跨重启只接受新登录',async t=>{
    const {app,current,next,cookie,login}=await require('./helpers/admin-write-gate.cjs')(t);
    const cookies=[cookie];
    for(const trusted of [true,false]){
        const other=(await login(current)).headers.get('set-cookie').split(';')[0];
        const trust=await app.request('/api/trust-device',{cookie:other,body:{trusted}});
        assert.equal((await trust.json()).trusted,trusted);
        cookies.push(other);
    }
    const change=currentPassword=>app.request('/api/change-password',{cookie,body:{currentPassword,newPassword:next}});
    assert.equal((await change(next)).status,401);
    const access=async token=>(await app.request('/api/admin/navigation',{cookie:token})).status;
    for(const token of cookies)assert.equal(await access(token),200);
    const response=await change(current);
    assert.equal(response.status,200);
    const headers=response.headers.getSetCookie();
    assert.equal(headers.length,1);
    assert.ok(headers[0].startsWith('pabu_session=;')&&headers[0].includes('Max-Age=0'));
    const data=await response.json();
    assert.ok(data.success===true&&data.reauth===true);
    for(const token of cookies)assert.equal(await access(token),401);
    await app.stop();
    await app.start();
    for(const token of cookies)assert.equal(await access(token),401);
    assert.equal((await (await login(current)).json()).valid,false);
    const fresh=await login(next);
    assert.equal((await fresh.json()).valid,true);
    assert.equal(await access(fresh.headers.get('set-cookie').split(';')[0]),200);
});

test('PAB28 旧登录校验已通过，改密后禁止迟到签发',async t=>{
    const fs=require('node:fs');
    const site=await installation(t,{env:{NODE_OPTIONS:'--require=./compare-gate.cjs'}});
    fs.writeFileSync(site.dir+'/compare-gate.cjs',`
        const fs=require('node:fs'),bcrypt=require('bcrypt'),compare=bcrypt.compare;
        bcrypt.compare=async(...args)=>{
            const ok=await compare(...args);
            if(ok&&fs.existsSync('hold')){
                fs.renameSync('hold','checked');
                while(!fs.existsSync('release'))await new Promise(r=>setTimeout(r,10));
            }
            return ok;
        };
    `);
    await site.start();
    const login=()=>site.request('/api/verify-password',{password:'admin123',body:{}});
    const cookie=(await login()).headers.get('set-cookie').split(';')[0];
    fs.writeFileSync(site.dir+'/hold','');
    const late=login();
    try {
        for(let n=0;n<300&&!fs.existsSync(site.dir+'/checked');n++)await new Promise(r=>setTimeout(r,10));
        assert.ok(fs.existsSync(site.dir+'/checked'));
        const changed=await site.request('/api/change-password',{cookie,body:{
            currentPassword:'admin123',newPassword:crypto.randomUUID()+'aB1!'
        }});
        assert.equal(changed.status,200);
    }finally{fs.writeFileSync(site.dir+'/release','');}
    const response=await late;
    assert.equal(response.status,503);
    assert.equal(response.headers.has('set-cookie'),false);
});

test('PAB28 回执清理事务中止时原密码和会话仍可用',async t=>{
    const {app,current,next,cookie,login}=await require('./helpers/admin-write-gate.cjs')(t);
    const db=new (require('better-sqlite3'))(app.dir+'/pabu.db');
    db.exec("ALTER TABLE sync_receipts RENAME TO held_receipts");
    try {
        const changed=await app.request('/api/change-password',{cookie,body:{currentPassword:current,newPassword:next}});
        assert.equal(changed.status,500);
    } finally {
        db.exec("ALTER TABLE held_receipts RENAME TO sync_receipts");
        db.close();
    }
    assert.equal((await app.request('/api/admin/navigation',{cookie})).status,200);
    assert.equal((await (await login(current)).json()).valid,true);
    assert.equal((await (await login(next)).json()).valid,false);
});

test('PAB28 旧账户含内部空格只获改密会话，登录仅使用请求头',async t=>{
    const fs=require('node:fs');
    const site=await installation(t);
    const password=crypto.randomUUID()+' A9!';
    const newPassword=crypto.randomUUID()+'A9!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await site.start();
    const jsonLogin=await site.request('/api/verify-password',{body:{password}});
    assert.equal((await jsonLogin.json()).valid,false);
    assert.equal(jsonLogin.headers.has('set-cookie'),false);
    const login=await site.request('/api/verify-password',{password,body:{}});
    const data=await login.json();
    assert.ok(data.valid&&data.passwordChangeRequired);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await site.request('/api/admin/navigation',{cookie})).status,401);
    const changed=await site.request('/api/change-password',{cookie,body:{currentPassword:password,newPassword}});
    assert.equal((await changed.json()).reauth,true);
    assert.equal((await (await site.request('/api/session',{cookie})).json()).authenticated,false);
    assert.equal((await (await site.request('/api/verify-password',{password:newPassword,body:{}})).json()).valid,true);
});

test('PAB28 凭据原子替换失败保留原文件，重登重试可恢复',async t=>{
    const fs=require('node:fs');
    const site=await installation(t,{env:{NODE_OPTIONS:'--require=./rename-gate.cjs'}});
    fs.writeFileSync(site.dir+'/rename-gate.cjs',`
        const fs=require('node:fs'),rename=fs.renameSync;
        fs.renameSync=function(src,dest){
            if(dest.endsWith('.admin-password.json')&&fs.existsSync('fail-rename'))throw Error('fixture');
            return rename.call(this,src,dest);
        };
    `);
    await site.start();
    const file=site.dir+'/.admin-password.json';
    const before=fs.readFileSync(file);
    const currentPassword='admin123',newPassword=crypto.randomUUID()+'Aa9!';
    const login=async()=> (await site.request('/api/verify-password',{password:currentPassword,body:{}})).headers.get('set-cookie').split(';')[0];
    const change=cookie=>site.request('/api/change-password',{cookie,body:{currentPassword,newPassword}});
    const cookie=await login();
    fs.writeFileSync(site.dir+'/fail-rename','');
    assert.equal((await change(cookie)).status,500);
    assert.ok(before.equals(fs.readFileSync(file))&&!fs.existsSync(file+'.tmp'));
    assert.equal((await change(cookie)).status,401);
    fs.unlinkSync(site.dir+'/fail-rename');
    assert.equal((await change(await login())).status,200);
    const logs=await site.capturedLogs();
    assert.ok(![currentPassword,newPassword,cookie,JSON.parse(before).passwordHash].some(s=>logs.includes(s)));
});

test('双版本首屏按路径加载，管理入口跳过个人偏好与访客预取', async t => {
    const site = await installation(t);
    await site.start();
    for (const pathname of ['/', '/index.html', '/classic', '/classic/', '/admin', '/admin/', '/classic/admin', '/classic/admin/']) {
        const res = await site.request(pathname);
        assert.equal(res.status, 200, pathname);
        const html = await res.text();
        const sheets = [], hints = [], requests = [], keys = [], classes = [];
        const documentElement = {dataset:{},classList:{add: name=>classes.push(name)}};
        require('node:vm').runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
            location:{pathname}, window:{},
            document:{documentElement,createElement:()=>({}),head:{append:link=>{
                if(link.rel==='stylesheet')sheets.push(link.href);
                else hints.push([link.href,link.rel,link.as,link.crossOrigin]);
            }}},
            localStorage:{getItem:key=>{keys.push(key)}},
            fetch:async url=>{requests.push(url);return {ok:true,json:()=>({})}}
        });
        const admin = pathname.includes('admin'), v3 = ['/', '/index.html', '/admin', '/admin/'].includes(pathname);
        assert.equal(documentElement.dataset.edition,v3?'v3':'classic');
        assert.deepEqual(classes,admin?['admin-page']:[]);
        assert.deepEqual(requests,admin?[]:['/api/config']);
        assert.deepEqual(keys,admin?[]:['pabu-theme']);
        assert.deepEqual(hints,v3&&!admin?[
            ['/v3/home.js','modulepreload',undefined,'anonymous'],
            ['/v3/ui.css','preload','fetch','anonymous'],
            ['/v3/surfaces.css','preload','fetch','anonymous'],
            ['/v3/share.css','preload','style',undefined]
        ]:[]);
        assert.deepEqual(sheets,v3?[admin?'/v3/admin.css':'/v3/home.css']:[]);
    }
    for (const path of ['/v3', '/v3/', '/v3/admin', '/v3/admin/', '/v3/share', '/v3/share/', '/share.html']) {
        const res = await fetch(site.base + path, { redirect: 'manual' });
        assert.equal(res.status, 404, path);
    }
    for(const path of ['/share','/share/','/classic/share','/classic/share/']){
        const res = await site.request(path);
        assert.equal(res.status,200);
        const html = await res.text();
        assert.match(html,/data-share src="\/app.js"/);
        const sheets = [];
        require('node:vm').runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
            location: {pathname: path},
            document: {createElement:()=>({}), head:{append:link=>sheets.push(link.href)}}
        });
        assert.deepEqual(sheets, path.startsWith('/classic/') ? [] : ['/v3/share.css']);
    }
    for(const file of ['admin.css','home.css','share.css','ui.css','surfaces.css','home.js','optics.js','sky.webp']){
        const res = await site.request('/v3/'+file);
        assert.equal(res.status,200,file);
        assert.ok((await res.arrayBuffer()).byteLength>0);
    }
    assert.equal((await site.request('/api/admin/navigation')).status,401);
});

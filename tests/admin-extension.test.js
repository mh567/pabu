'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {installation}=require('./helpers/installation');
const prefs='/api/admin/preferences', revoke='/api/admin/sessions/revoke-all';
const defaults={revision:1,displayName:'管理员',showClock:true,guestEditing:true,canLogoutAll:true};

async function adminSite(t,upgrade=false){
    const site=await installation(t);
    if(upgrade){
        const db=new (require('better-sqlite3'))(site.dir+'/pabu.db');
        const {MIGRATIONS}=require('../lib/db');
        for(const step of MIGRATIONS.slice(0,17))step(db);
        db.pragma('user_version = 17');
        db.prepare('UPDATE sync_settings SET creating_paused=1').run();
        db.close();
    }
    const password='Synthetic-test-3721!';
    fs.writeFileSync(site.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await site.start();
    const login=async()=>{
        const response=await site.request('/api/verify-password',{password,body:{}});
        assert.equal(response.status,200);
        return response.headers.get('set-cookie').split(';')[0];
    };
    return {...site,login,cookie:await login()};
}

test('管理配置仅完整会话可读写，默认值及严格校验',async t=>{
    const {request,cookie}=await adminSite(t);
    assert.equal((await request(prefs)).status,401);
    assert.equal((await request(prefs,{body:{}})).status,401);
    const snapshot=async()=> (await request(prefs,{cookie})).json();
    assert.deepEqual(await snapshot(),defaults);
    const post=changes=>request(prefs,{cookie,body:{revision:1,changes}});
    for(const changes of [{},{displayName:'  '},{displayName:'x\ny'},{displayName:'名'.repeat(41)},
        {displayName:1},{showClock:0},{guestEditing:'false'},{password:'x'},{categories:[]},{canLogoutAll:true}]){
        assert.equal((await post(changes)).status,400);
    }
    assert.deepEqual(await snapshot(),defaults);
    const name='🌿'.repeat(40);
    assert.deepEqual(await (await post({displayName:' '+name+' '})).json(),{...defaults,displayName:name,revision:2});
    assert.equal((await post({showClock:false})).status,409);
    assert.equal((await snapshot()).showClock,true);
});

test('管理配置 v17 升级及重启保留策略、登录和导航六字段',async t=>{
    const site=await adminSite(t,true);
    const {request,cookie}=site;
    const read=async route=>(await request(route,{cookie})).json();
    const before=await read('/api/admin/navigation');
    assert.equal(Object.keys(before.config).length,6);
    assert.equal((await request(prefs,{cookie})).status,200);
    const changes={displayName:'合成名称',guestEditing:false,showClock:false};
    const response=await request(prefs,{cookie,body:{revision:1,changes}});
    assert.equal(response.status,200);
    await site.stop();await site.start();
    assert.deepEqual(await read(prefs),{...defaults,...changes,revision:2});
    assert.deepEqual(await read('/api/admin/navigation'),before);
    assert.deepEqual(await read('/api/config'),before.config);
    assert.equal((await read('/api/admin/sync-settings')).settings.creatingPaused,true);
    assert.ok(await site.login());
    const css=await request('/site-defaults.css');
    assert.match(css.headers.get('content-type'),/text\/css/);
    assert.match(css.headers.get('cache-control'),/no-store/);
    assert.equal(await css.text(),':root{--pabu-show-clock:0;--pabu-guest-editing:0}');
});

test('全部退出要求完整会话与明确确认，清本机 Cookie 并撤销可信和普通会话',async t=>{
    const {request,login,cookie,stop,start}=await adminSite(t);
    const trusted=await login(),other=await login();
    assert.equal((await request('/api/trust-device',{cookie:trusted,body:{trusted:true}})).status,200);
    const body={confirm:true};
    assert.equal((await request(revoke,{body})).status,401);
    for(const route of [revoke,prefs]){
        assert.equal((await request(route,{cookie,body,headers:{Origin:'https://unrelated.test'}})).status,403);
    }
    for(const invalid of [{},{confirm:'true'},{confirm:true,token:'x'}]){
        assert.equal((await request(revoke,{cookie,body:invalid})).status,400);
    }
    for(const token of [cookie,trusted,other])assert.equal((await request(prefs,{cookie:token})).status,200);
    const response=await request(revoke,{cookie,body});
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{success:true,revoked:3});
    const cookies=response.headers.getSetCookie();
    assert.equal(cookies.length,1);
    assert.match(cookies[0],/^pabu_session=;.*Max-Age=0/i);
    await stop();await start();
    for(const token of [cookie,trusted,other]){
        assert.equal((await (await request('/api/session',{cookie:token})).json()).authenticated,false);
        assert.equal((await request(prefs,{cookie:token})).status,401);
    }
    assert.equal((await request(prefs,{cookie:await login()})).status,200);
});

test('弱密码临时会话无法读取配置、保存或全部退出',async t=>{
    const site=await installation(t);await site.start();
    const login=await site.request('/api/verify-password',{password:'admin123',body:{}});
    assert.equal((await login.json()).passwordChangeRequired,true);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    assert.equal((await site.request(prefs,{cookie})).status,401);
    for(const route of [prefs,revoke])assert.equal((await site.request(route,{cookie,body:{confirm:true}})).status,401);
});

test('改密实际处理期间拒绝全部退出，成功后重新登录',async t=>{
    const {app,current,next,cookie,wait,resume}=await require('./helpers/admin-write-gate.cjs')(t);
    const changing=app.request('/api/change-password',{cookie,headers:{'X-Test-Gate':'1'},body:{currentPassword:current,newPassword:next}});
    await wait('busy');
    const blocked=await app.request(revoke,{cookie,body:{confirm:true}});
    resume();
    const changed=await changing;
    assert.equal(blocked.status,503);
    assert.equal((await changed.json()).reauth,true);
    assert.equal((await app.request(prefs,{cookie})).status,401);
    const fresh=(await app.request('/api/verify-password',{password:next,body:{}})).headers.get('set-cookie').split(';')[0];
    assert.equal((await app.request(prefs,{cookie:fresh})).status,200);
});

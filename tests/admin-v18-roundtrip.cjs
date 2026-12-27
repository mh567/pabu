'use strict';
// 独立演练需要本地历史对象，运行 node --test tests/admin-v18-roundtrip.cjs。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {installation} = require('./helpers/installation');

test('AE v17 写入、v18 升级、旧服务回退写入、再次升级', async t => {
    const site = await installation(t);
    const root = site.dir;
    const files = ['server.js','lib','server-config','public','version.json','CHANGELOG.json'];
    const old = path.join(root,'historical'), modern = path.join(root,'modern');
    fs.mkdirSync(old);
    fs.mkdirSync(modern);
    const archive = execFileSync('git',['archive','7064d2a',...files],{
        cwd:path.resolve(__dirname,'..'),maxBuffer:64*1024*1024
    });
    execFileSync('tar',['-xf','-','-C',old],{input:archive});
    const swap = async (from,to) => {
        for(const file of files){
            fs.renameSync(path.join(root,file),path.join(to,file));
            fs.renameSync(path.join(from,file),path.join(root,file));
        }
        await site.start();
    };
    const password = crypto.randomUUID()+'Q3!';
    fs.writeFileSync(path.join(root,'.admin-password.json'),JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await swap(old,modern);
    const login = async () => {
        const response = await site.request('/api/verify-password',{password,body:{}});
        assert.equal(response.status,200);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const a = await login(), b = await login();
    assert.notEqual(a,b);
    const json = async (route,opts={}) => {
        const r = await site.request(route,opts);
        assert.equal(r.status,200,route+' '+r.status);
        return r.json();
    };
    const nav = '/api/admin/navigation', prefs = '/api/admin/preferences';
    const publish = async (cookie,previous,theme) => {
        const config = {...previous.config,theme};
        const result = await json(nav,{cookie,body:{operationId:crypto.randomUUID(),revision:previous.revision,config}});
        assert.equal(result.revision,previous.revision+1);
        return {config,revision:result.revision};
    };
    const first = await publish(a,await json(nav,{cookie:a}),'dark');
    const {invite} = await json('/api/admin/sync-invites',{cookie:b,body:{}});
    const proof = require('node:crypto').randomBytes(32).toString('hex');
    const modules = {enabled:[],widgets:[],settings:{}};
    const device = await json('/api/sync/space/create',{body:{proof,inviteCode:invite.code,operationId:crypto.randomUUID(),config:first.config,modules}});
    const headers = {Authorization:'Bearer '+device.deviceToken};
    const cloud = () => json('/api/sync/config',{headers});
    const initial = await cloud();
    assert.deepEqual(initial.config,first.config);
    const check = async (phase,version,navigation,sync) => {
        const db = new (require('better-sqlite3'))(path.join(root,'pabu.db'),{readonly:true,fileMustExist:true});
        try { assert.equal(db.pragma('user_version',{simple:true}),version); }
        finally { db.close(); }
        for(const cookie of [a,b]){
            assert.equal((await json('/api/session',{cookie})).authenticated,true);
            assert.deepEqual(await json(nav,{cookie}),navigation);
        }
        assert.equal(Object.keys(navigation.config).length,6);
        assert.deepEqual(await cloud(),sync);
        t.diagnostic(JSON.stringify({phase,version,sessions:2,navigation:navigation.revision,sync:sync.revision}));
    };
    await check('旧版初写',17,first,initial);
    await site.stop();
    await swap(modern,old);
    // 仅新版站点入口映射已淘汰的主题。旧服务和同步副本仍需逐字段保留原值。
    const currentSite = record => {
        assert.equal(record.config.themeStyle,'prism');
        return {...record,config:{...record.config,themeStyle:'classic'}};
    };
    await check('升级',18,currentSite(first),initial);
    const changes = {displayName:'合成账户',guestEditing:false,showClock:false};
    const saved = await json(prefs,{cookie:a,body:{revision:1,changes}});
    assert.deepEqual(saved,{revision:2,...changes,canLogoutAll:true});
    await site.stop();
    await swap(old,modern);
    await check('回退',18,first,initial);
    assert.equal((await site.request(prefs,{cookie:a})).status,404);
    assert.equal((await site.request('/site-defaults.css')).status,404);
    const second = await publish(b,first,'light');
    await json('/api/sync/config',{headers,body:{operationId:crypto.randomUUID(),generation:initial.generation,
        revision:initial.revision,config:second.config,modules}});
    const updated = await cloud();
    assert.equal(updated.revision,initial.revision+1);
    assert.deepEqual(updated.config,second.config);
    await check('旧版再写',18,second,updated);
    await site.stop();
    await swap(modern,old);
    await check('再次升级',18,currentSite(second),updated);
    assert.deepEqual(await json(prefs,{cookie:b}),saved);
    assert.equal(await (await site.request('/site-defaults.css')).text(),':root{--pabu-show-clock:0;--pabu-guest-editing:0}');
});

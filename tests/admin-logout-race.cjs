'use strict';
// PAB28 已纳入常规回归，也可单独执行 node --test tests/admin-logout-race.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('./helpers/admin-write-gate.cjs');

for (const order of ['退出先完成','改密先完成','改密先完成且退出携带旧凭据']) {
    test('S01 隔离 HTTP 退出确认后管理权限失效 '+order, async t => {
        const {app,current,next,cookie,wait,resume} = await gate(t);
        const change = app.request('/api/change-password', {
            cookie, headers:{'X-Test-Gate':'1'}, body:{currentPassword:current,newPassword:next}
        });
        await wait('busy');
        const logout = async token => {
            const response = await app.request('/api/logout',{cookie:token,body:{}});
            assert.equal((await response.json()).success,true);
            assert.match(response.headers.get('set-cookie'),/^pabu_session=;/);
        };
        const access = async token => (await app.request('/api/admin/navigation',{cookie:token})).status;
        const first = order==='退出先完成';
        try {
            if(first) await logout(cookie);
        } finally { resume(); }
        const response = await change;
        assert.equal(response.status,200);
        const issued = response.headers.get('set-cookie').split(';')[0];
        assert.ok(issued!==cookie);
        assert.equal((await response.json()).reauth,true);
        assert.equal(response.headers.getSetCookie().length,1);
        assert.ok(issued==='pabu_session=');
        if(!first) {
            assert.equal(await access(issued),401);
            await logout(order==='改密先完成'?issued:cookie);
        }
        const state = {old:await access(cookie),issued:await access(issued),final:await access(first?issued:'')};
        t.diagnostic(JSON.stringify(state));
        assert.deepEqual(state,{old:401,issued:401,final:401});
    });
}

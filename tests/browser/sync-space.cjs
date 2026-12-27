'use strict';
// 通过隔离浏览器宿主执行，见 docs/development-workflow.md。
//
// 口令空间：#9 的停止同步（跨标签页取消调度、本机导航保留），用**真实的浏览器
// + 真实的 HTTP 服务 + 真实的 IndexedDB**。
//
// ⚠️ 两个「设备」的定义：同一 browser context 的两个 page = **同一台设备**（共享
// IndexedDB，也就是那份带设备令牌的同步记录）；不同 context = 两台设备。停止同步
// 只影响本设备，必须用对上下文类型才测得准。删除云端空间只保留在管理端。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

const PASSPHRASE = 'Browser-Pass-1234';
// ⚠️ 不能用 helpers/installation.js 写进去的 `admin123`：它不够强，登录后会话是
// 「必须改密」用途（purpose: password-change），而 requireAdmin 会拒掉那种会话，
// 结果是一路 401「未登录或登录已过期」。这里换成强口令。
const ADMIN_PASSWORD = 'StrongPass123!';

async function setup(t) {
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 4) }));
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    // 管理员会话：邀请码只能管理员签发。走真实登录拿 cookie（口令空间的创建要用它）。
    const login = await app.request('/api/verify-password', { password: ADMIN_PASSWORD, body: {} });
    assert.equal(login.status, 200, '管理员登录');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    return { app, browser, cookie };
}

/** 同一台设备：一个 context 里开若干个标签页（共享 IndexedDB）。 */
async function device(browser, app, tabs = 1) {
    const context = await browser.newContext();
    const pages = [];
    for (let i = 0; i < tabs; i++) {
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(app.base + '/classic/');
        await page.locator('#app').waitFor({ state: 'visible' });
        pages.push(page);
    }
    return { context, page: pages[0], pages };
}

const invite = async (app, cookie) => (await (await app.request('/api/admin/sync-invites', { cookie, body: {} })).json()).invite.code;

/** 走真实界面连上（或创建）一个口令空间。 */
async function connect(page, { passphrase, inviteCode }) {
    assert.equal(await page.locator('#syncDialog').count(), 0);
    await page.waitForFunction(() => !app.syncRestoring && !app.syncBusy);
    await page.locator('#syncBtn').click();
    await page.locator('#syncPassphrase').fill(passphrase);
    await page.locator('#syncPassphraseConfirm').fill(passphrase);
    await page.locator('#syncCheck').click();
    await page.locator('#syncCreate, #syncCompare').first().waitFor();
    assert.equal(await page.locator('#syncCreate').count(), 1, '新安装必须创建本例空间');
    assert.ok(inviteCode, '该口令还没有空间，本轮需要一张邀请码');
    await page.locator('#syncInvite').fill(inviteCode);
    await page.locator('#syncCreate').click();
    await page.locator('#syncNow').waitFor();
    const spaceId = await page.evaluate(() => window.app.syncConnection && window.app.syncConnection.spaceId);
    // 连好之后把对话框关掉：真用户也是关掉它继续用页面。不关的话遮罩会拦住
    // 后续对页脚按钮的点击（Playwright 会明确报「intercepts pointer events」）。
    await page.locator('#syncClose').click();
    await page.locator('#syncDialog').waitFor({ state: 'detached' });
    return spaceId;
}

const state = page => page.evaluate(async () => ({
    error: window.app.syncError,
    recordEpoch: (await window.app.localStore.readSync())?.connEpoch ?? null,
    connected: !!window.app.syncConnection,
    spaceId: window.app.syncConnection ? window.app.syncConnection.spaceId : null,
    generation: window.app.syncConnection ? window.app.syncConnection.generation : null,
    epoch: window.app.syncConnEpoch,
    polling: !!window.app.syncPollTimer,
    status: window.app.syncStatus,
    label: document.querySelector('#syncBtn').textContent,
    categories: window.app.config.categories.map(category => category.name)
}));

// 新设备首次连接和裁决都走真实 HTTP。响应体已到达本机后再断网，确保旧请求能迟到。
async function checkInterruptedReads(browser, site) {
    const context = await browser.newContext({serviceWorkers:'block'});
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(site.base+'/');
    await page.waitForFunction(()=>window.app?.localStore && !app.syncRestoring && !app.localPending && !app.identityPending);
    const join = async () => page.evaluate(async pass=>{
        app.syncProof=await app.deriveSyncProof(pass);
        window.action=app.connectSyncSpace('compare');
    },PASSPHRASE);
    const adopt = async () => {
        await page.evaluate(()=>{window.action=app.resolveSyncConflict('cloud');});
        await page.locator('.ui-dialog button[type=submit]').click();
    };
    const interrupt = async start => {
        await page.evaluate(()=>{
            const original=window.fetch, gate=Promise.withResolvers();
            window.waiting=false;
            window.release=()=>{window.fetch=original;gate.resolve();};
            window.fetch=async(...args)=>{
                const response=await original(...args);
                if(response.ok && new URL(response.url).pathname==='/api/sync/config'){
                    await response.clone().arrayBuffer();
                    window.waiting=true;
                    await gate.promise;
                }
                return response;
            };
        });
        try {
            await start();
            await page.waitForFunction(()=>window.waiting);
            const epoch=await page.evaluate(()=>app.syncNetworkEpoch||0);
            await context.setOffline(true);
            await page.waitForFunction(old=>app.syncNetworkEpoch>old,epoch);
        } finally {
            await context.setOffline(false);
            await page.waitForFunction(()=>navigator.onLine);
            await page.evaluate(async()=>{window.release();await window.action;});
        }
        assert.equal(await page.evaluate(()=>!!app.syncVerified||app.syncBusy),false);
    };
    await interrupt(join);
    assert.equal(await page.evaluate(async()=>!!app.syncConnection||!!(await app.localStore.readSync())?.connection),false);
    const before=await page.evaluate(async()=>{
        const config=structuredClone(app.config);
        config.categories[0].name='合成本机分类';
        if(!await app.saveLocalNavigation(config))throw Error('本机准备失败');
        app.config=config;
        return app.localRevision;
    });
    await join();
    await page.evaluate(()=>window.action);
    await page.waitForFunction(()=>!!app.syncConflict);
    await interrupt(adopt);
    assert.ok(await page.evaluate(async revision=>app.syncConflict && app.localRevision===revision &&
        (await app.localStore.read()).config.categories[0].name==='合成本机分类',before));
    await adopt();
    await page.evaluate(()=>window.action);
    await page.waitForFunction(()=>!app.syncConflict && !!app.syncVerified);
    assert.ok(await page.evaluate(async revision=>(await app.localStore.read()).revision===revision+1,before));
}

test('browser: 停止同步只在同一事务里断开本设备，另一标签页不刷新即取消调度且本机导航保留', async t => {
    const { app, browser, cookie } = await setup(t);
    const { context, page: first } = await device(browser, app);
    const created = await connect(first, { passphrase: PASSPHRASE, inviteCode: await invite(app, cookie) });
    assert.ok(created, '空间建好了');
    await checkInterruptedReads(browser, app);

    // 第二个标签页**在连接建好之后**才打开（同一台设备的第二个标签页）：
    // 它一加载读到的就是同一条记录，也就是同一份设备凭据。
    const second = await context.newPage();
    second.setDefaultTimeout(8000);
    await second.goto(app.base + '/classic/');
    await second.locator('#app').waitFor({ state: 'visible' });
    await second.locator('#syncBtn').waitFor();
    await second.waitForFunction(() => !!window.app.syncConnection && !!window.app.syncPollTimer, null, { timeout: 8000 });
    const beforeSecond = await state(second);
    assert.equal(beforeSecond.connected, true, '另一个标签页共享同一份连接凭据');
    const pages = [first, second];
    assert.equal(beforeSecond.epoch, (await state(first)).epoch, '两个标签页的代次一致');
    assert.ok(beforeSecond.polling, '另一个标签页也在轮询');
    const categoriesBefore = (await state(first)).categories;

    // 让新版从同一份磁盘记录恢复，主动延迟首次核对。
    const third = await context.newPage();
    third.setDefaultTimeout(8000);
    const gate = Promise.withResolvers();
    await third.route(app.base+'/api/sync/config*', async route=>{
        await gate.promise;
        await route.continue();
    },{times:1});
    const badge = third.locator('#v3Home .tool[data-state]');
    try {
        await third.goto(app.base+'/',{waitUntil:'domcontentloaded'});
        await third.waitForFunction(()=>!!window.app?.syncChecking,null,{timeout:8000});
        await badge.waitFor();
        assert.notEqual(await badge.getAttribute('data-state'),'synced');
    } finally { gate.resolve(); }
    await third.locator('#v3Home .tool[data-state=synced] .ok').waitFor();
    // 两次 GET 均走回环 HTTP。在浏览器拿到响应后延迟交给应用，断网不取消旧响应。
    await third.evaluate(()=>{
        const original=window.fetch;
        const gates=[Promise.withResolvers(),Promise.withResolvers()];
        window.reads=0;
        window.releaseRead=i=>gates[i].resolve();
        window.restoreRead=()=>{window.fetch=original;gates.forEach(g=>g.resolve());};
        window.fetch=async(...args)=>{
            const response=await original(...args);
            if(new URL(response.url).pathname==='/api/sync/config'&&response.ok){
                const gate=gates[window.reads++];
                if(gate)await gate.promise;
            }
            return response;
        };
        window.oldPull=app.syncPullCheck();
    });
    try {
        await third.waitForFunction(()=>window.reads===1);
        await context.setOffline(true);
        await third.locator('#v3Home .tool[data-state=offline]').waitFor();
        assert.equal(await badge.locator('.ok').count(),0);
        await context.setOffline(false);
        await third.waitForFunction(()=>window.reads===2,null,{timeout:4000});
        await third.evaluate(async()=>{window.releaseRead(0);await window.oldPull;});
        assert.equal(await third.evaluate(()=>!!app.syncVerified),false);
        assert.equal(await badge.locator('.ok').count(),0);
        await third.evaluate(()=>window.releaseRead(1));
        await third.locator('#v3Home .tool[data-state=synced] .ok').waitFor();
    } finally {
        await context.setOffline(false);
        await third.evaluate(()=>window.restoreRead());
    }

    await first.locator('#syncBtn').click();
    const dialog = await first.locator('#syncDialog').elementHandle();
    await first.locator('#syncStop').click();
    await first.locator('#syncStopConfirm').click();
    await first.locator('#syncNow, #syncCheck').first().waitFor();

    // 断开界面在冻结旧请求时已经出现，须等写入及撤销结果，失败也要立即报告。
    await first.waitForFunction(() => window.app.syncStopResult || window.app.syncDisconnectFailed);
    assert.equal(await first.evaluate(() => window.app.syncDisconnectFailed), false);
    const afterFirst = await state(first);
    assert.equal(afterFirst.recordEpoch, afterFirst.epoch, '本机连接代次与持久化记录一致');
    assert.equal(afterFirst.connected, false, '停止后本设备未连接');
    assert.equal(afterFirst.label, '同步', '页脚回到「同步」');
    assert.ok(afterFirst.epoch > beforeSecond.epoch, `连接代次递增了（第二个标签页读到的 ${beforeSecond.epoch} → 停止后 ${afterFirst.epoch}）`);
    assert.equal(afterFirst.polling, false, '定时器停掉');
    assert.deepEqual(afterFirst.categories, categoriesBefore, '本地导航原样保留');

    // 另一个标签页**不刷新**：靠 stopped 通知重新读记录，取消调度。
    await second.waitForFunction(() => window.app.syncConnection === null, null, { timeout: 5000 });
    const afterSecond = await state(second);
    assert.equal(afterSecond.polling, false, '另一个标签页的轮询也停了');
    assert.equal(afterSecond.label, '同步');
    assert.equal(afterSecond.epoch, afterFirst.epoch, '两个标签页的代次都推进到同一个值');

    assert.ok(await first.locator('#syncCheck').isVisible());
    assert.equal(await first.locator('#syncPassphrase').inputValue(), '');
    assert.equal(await first.locator('#syncPassphraseConfirm').inputValue(), '');
    await first.evaluate(original => {
        const fields = [...document.querySelectorAll('.ui-dialog-overlay input, .ui-dialog-overlay textarea')];
        if (app.syncDialogEl !== original || app.syncConnection || app.syncBusy ||
            fields.length !== 2 || fields.some(el => el.value || !original.contains(el))) throw Error('停止流程变化');
        original.querySelector('#syncClose').click();
    }, dialog);
    await dialog.dispose();
    await first.locator('#syncDialog').waitFor({ state: 'detached' });

    await third.locator('#v3Home .tool[data-state=local]').waitFor();
    assert.equal(await badge.locator('i').count(),0);
    // 刷新两个标签页：都仍是未连接（断开已经落到记录里）。
    for (const page of pages) {
        await page.reload();
        await page.locator('#app').waitFor({ state: 'visible' });
        const refreshed = await state(page);
        assert.equal(refreshed.connected, false, '刷新后仍是未连接');
        assert.deepEqual(refreshed.categories, categoriesBefore, '刷新后导航仍在');
    }
});

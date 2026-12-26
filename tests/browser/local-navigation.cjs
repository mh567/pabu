'use strict';
// 通过隔离浏览器宿主执行，见 docs/development-workflow.md。
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');
const fs = require('node:fs');
const path = require('node:path');
const evidence = process.env.PABU_EVIDENCE;
const record = page => page.evaluate(() => window.app.localStore.read());

async function exportFile(page, group) {
    await settings(page, { data: true });
    // 旁路读取原始 Blob，锚点仍执行浏览器原生下载。
    await page.evaluate(() => {
        const create = URL.createObjectURL;
        URL.createObjectURL = function (blob) {
            if (blob.type.startsWith('application/json')) {
                window.exportCopy = blob.text();
                URL.createObjectURL = create;
            }
            return create.call(this, blob);
        };
    });
    const downloading = page.waitForEvent('download');
    await page.locator('#localExportBtn').click();
    const file = await downloading;
    assert.equal(file.suggestedFilename(), 'pabu-navigation.json');
    const dir = path.join(evidence, group);
    fs.mkdirSync(dir);
    const target = path.join(dir, file.suggestedFilename());
    await file.saveAs(target);
    assert.equal(await file.failure(), null);
    const bytes = fs.readFileSync(target);
    assert.deepEqual(bytes, fs.readFileSync(await file.path()));
    const blob = await page.evaluate(() => window.exportCopy);
    assert.equal(bytes.toString('utf8'), blob);
    console.log('download', group, file.suggestedFilename(), bytes.length);
    return JSON.parse(bytes);
}

const localSelect = require('../helpers/local-select.cjs');

test('browser: visitor navigation changes persist through reload', async t => {
    const app = await installation(t);
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#layoutBtn').waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('#layoutBtn').click();
    await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill('Browser personal');
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#localNavigationStatus').textContent === '仅保存在本机');
    await page.reload();
    await page.getByRole('heading', { name: 'Browser personal', exact: true }).waitFor();
});

async function setup(t, options = {}) {
    const app = await installation(t);
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext(options);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#homeThemeSwitcherTrigger').click();
    await page.locator('[data-home-theme="classic"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.themeStyle === 'classic' && !window.app.themeStyleSaving);
    return { app, browser, context, page };
}
const saved = page => page.waitForFunction(() => document.querySelector('#localNavigationStatus').textContent === '仅保存在本机');
const submit = page => page.locator('.ui-dialog button[type="submit"]').click();
async function settings(page, { engines = false, data = false } = {}) {
    // 编辑态的「编辑」入口会收起，换成「取消 / 保存配置」，所以按可见性判断而不是按文案。
    if (await page.locator('#layoutBtn').isVisible()) await page.locator('#layoutBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'visible' });
    await page.locator('#localNavigationTools').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
    await page.waitForTimeout(120);
    if (await page.locator('#localEnginesDetails').getAttribute('open') !== null) await page.locator('#localEnginesDetails > summary').click();
    if (engines && await page.locator('#localEnginesDetails').getAttribute('open') === null) await page.locator('#localEnginesDetails > summary').click();
    if (data && await page.locator('#localDataDetails').getAttribute('open') === null) await page.locator('#localDataDetails > summary').click();
}
async function changeTheme(page) {
    await settings(page);
    const current = await page.locator('#localThemeSelect').inputValue();
    await localSelect(page, 'localThemeSelect', current === 'dark' ? 'light' : 'dark');
    await page.locator('#localDoneBtn').click();
}

async function engines(page, entries, current) {
    // 引擎列表本轮改成一行一项（.local-engine-item），操作按钮是图标，
    // 可访问名带序号（「引擎 2 删除」），所以按后缀匹配。
    while (await page.locator('.local-engine-item').count() > 1) await page.locator('.local-engine-item').last().getByRole('button', { name: /删除$/ }).click();
    for (let i = 0; i < entries.length; i++) {
        if (i) await page.getByRole('button', { name: '添加搜索引擎', exact: true }).click();
        const row = page.locator('.local-engine-item').nth(i);
        for (const [field, value] of Object.entries(entries[i])) if (field !== 'id') await row.locator(`[data-field="${field}"]`).fill(value);
    }
    if (current) await localSelect(page, 'localCurrentEngine', entries.findIndex(entry => entry.id === current));
}


test('browser: engine drafts validate, reorder and replace default before deletion; undo and reload retain definitions', async t => {
    const { page } = await setup(t);
    await settings(page, { engines: true });
    await engines(page, [{ id: 'first', name: 'First', url: 'https://first.example/?q=' }, { id: 'second', name: 'Second', url: 'https://second.example/?q=' }], 'second');
    await page.locator('.local-engine-item').last().getByRole('button', { name: /上移$/ }).click();
    await page.locator('#localDoneBtn').click(); await saved(page);
    assert.equal(await page.locator('#engineName').textContent(), 'Second');
    const original = (await record(page)).config;
    const [second, first] = original.searchEngines;
    assert.deepEqual(original.searchEngines.map(({name, url}) => [name, url]), [
        ['Second', 'https://second.example/?q='], ['First', 'https://first.example/?q=']
    ]);
    assert.equal(original.searchEngine, second.id);
    assert.notEqual(first.id, second.id);
    await settings(page, { engines: true });
    await page.locator('.local-engine-item').first().locator('[data-field="url"]').fill('javascript:alert(1)');
    await page.locator('#localDoneBtn').click();
    assert.match(await page.locator('#localSettingsError').textContent(), /HTTP\/HTTPS/);
    assert.deepEqual((await record(page)).config, original);
    await page.locator('#localCancelBtn').click();
    await submit(page);
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });
    // Unconfirmed input never reaches IndexedDB.
    assert.equal(await page.locator('#engineName').textContent(), 'Second');
    await settings(page, { engines: true });
    assert.deepEqual((await record(page)).config, original);
    const remove = page.locator('.local-engine-item').first().getByRole('button', { name: /删除$/ });
    assert.equal(await remove.isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => app.localSettingsDraft.searchEngines), original.searchEngines);
    await localSelect(page, 'localCurrentEngine', first.id);
    assert.equal(await remove.isEnabled(), true);
    await remove.click();
    assert.equal(await page.locator('.local-engine-item').first().getByRole('button', { name: /删除$/ }).isDisabled(), true);
    await page.locator('#localDoneBtn').click(); await saved(page);
    assert.equal(await page.locator('#engineName').textContent(), 'First');
    assert.deepEqual((await record(page)).config, { ...original, searchEngines: [first], searchEngine: first.id });
    await settings(page, { data: true }); await page.locator('#localUndoBtn').click(); await submit(page); await saved(page);
    assert.equal(await page.locator('#engineName').textContent(), 'Second');
    assert.deepEqual((await record(page)).config, original);
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });
    assert.deepEqual(await page.evaluate(() => app.config), original);
});

test('browser: competing tabs retain unfinished input and reject a stale write', async t => {
    const { page, context, app } = await setup(t);
    const other = await context.newPage();
    other.setDefaultTimeout(6000);
    await other.goto(app.base + '/classic/');
    await other.locator('#app').waitFor({ state: 'visible' });
    await settings(page, { engines: true });
    await engines(page, [{ id: 'mine', name: 'My unsaved engine', url: 'https://mine.example/?q=' }], 'mine');
    await changeTheme(other); await saved(other);
    await page.locator('#localAdoptBtn').waitFor({ state: 'visible' });
    assert.match(await page.getByLabel('引擎 1 名称', { exact: true }).inputValue(), /My unsaved engine/);
    await page.locator('#localDoneBtn').click();
    await page.waitForFunction(() => document.querySelector('#localNavigationStatus').textContent.includes('其他标签页已修改'));
    await other.reload();
    assert.notEqual(await other.locator('#engineName').textContent(), 'My unsaved engine');
    await page.locator('#localAdoptBtn').click(); await submit(page); await saved(page);
    assert.equal(await page.locator('#engineName').textContent(), await other.locator('#engineName').textContent());
});

test('browser: import rejects unsafe/empty configurations, falls back engine, exports and resets atomically', async t => {
    const { page, context } = await setup(t);
    const original = await page.evaluate(async () => (await fetch('/api/config')).json());
    const upload = async config => page.locator('#localImportFile').setInputFiles({ name: 'navigation.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, config })) });
    for (const mutate of [c => { c.searchEngines = []; }, c => { c.searchEngines.push(c.searchEngines[0]); }, c => { c.searchEngines[0].url = 'javascript:alert(1)'; }, c => { c.categories[0].bookmarks[0].url = 'file:///etc/passwd'; }]) {
        const bad = structuredClone(original); mutate(bad);
        await upload(bad);
        await page.waitForFunction(() => document.querySelector('#toast').textContent.startsWith('导入失败'));
        assert.equal(await page.locator('.ui-dialog').count(), 0);
    }
    const config = structuredClone(original); config.categories[0].name = 'Imported navigation'; config.searchEngine = 'missing';
    const links=config.categories.flatMap(group=>group.bookmarks);
    assert.ok(links.length>1);
    links.forEach((link,index)=>{link.allRank=links.length-index-1;});
    await upload(config); await submit(page); await saved(page);
    await page.getByRole('heading', { name: 'Imported navigation', exact: true }).waitFor();
    const data = await exportFile(page, 'imported');
    assert.deepEqual(data.config, (await record(page)).config);
    assert.equal(data.schemaVersion, 1); assert.equal(data.config.categories[0].name, 'Imported navigation');
    assert.equal(data.config.searchEngine, original.searchEngines[0].id);
    assert.equal(data.config.privacyMode, undefined);
    assert.deepEqual(data.config.categories,config.categories);
    await context.setOffline(true);
    await settings(page, { data: true }); await page.locator('#localResetBtn').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.startsWith('重置失败'));
    assert.equal(await page.getByRole('heading', { name: 'Imported navigation', exact: true }).count(), 1);
    await context.setOffline(false);
    await settings(page, { data: true }); await page.locator('#localResetBtn').click(); await submit(page); await saved(page);
    assert.equal(await page.getByRole('heading', { name: 'Imported navigation', exact: true }).count(), 0);
    await settings(page, { data: true }); assert.equal(await page.locator('#localUndoBtn').isDisabled(), true);
    await page.locator('#localCheckpointRestore').click();
    await page.getByRole('button', { name: '导出旧恢复点' }).waitFor();
    await submit(page); await saved(page);
    assert.equal(await page.getByRole('heading', { name: 'Imported navigation', exact: true }).count(), 1);
    assert.deepEqual((await record(page)).config.categories,config.categories);
});

test('browser: browser restart, offline revisit and service worker upgrade retain personal navigation', async t => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const app = await installation(t); await app.start();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-browser-'));
    let context;
    t.after(async () => { await context?.close(); fs.rmSync(profile, { recursive: true, force: true }); });
    const launch = () => chromium.launchPersistentContext(profile, { headless: true, channel: 'chrome' });
    context = await launch();
    let page = await context.newPage(); page.setDefaultTimeout(8000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#layoutBtn').click();
    await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill('Restart survives'); await submit(page); await saved(page);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await context.close(); context = await launch();
    page = await context.newPage(); page.setDefaultTimeout(8000);
    await context.setOffline(true);
    await page.goto(app.base + '/classic/');
    await page.getByRole('heading', { name: 'Restart survives', exact: true }).waitFor();
    await context.setOffline(false);
    const sw = path.join(app.dir, 'public/sw.js');
    // ⚠️ 当前缓存名从**文件里**取，不写死：写死的话下一次升 CACHE 时 replace
    // 匹配不到、这个场景就变成空转，而断言仍然是绿的（本轮 v116 → v117 就踩到了）。
    const current = /const CACHE = '([^']+)'/.exec(fs.readFileSync(sw, 'utf8'))[1];
    const upgraded = `${current}-browser-upgrade`;
    fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(`const CACHE = '${current}'`, `const CACHE = '${upgraded}'`));
    assert.notEqual(fs.readFileSync(sw, 'utf8').includes(`'${current}'`), true, '替换必须真的改掉了缓存名');
    await page.evaluate(async () => { const registration = await navigator.serviceWorker.ready; await registration.update(); });
    // ⚠️ 不能用 `waitForFunction(async () => …)`：Playwright 收到一个 Promise 对象
    // 就当它真值、立即通过，断言永远不红（实测：async 谓词返回 false 也是 11ms 通过）。
    // 所以在 Node 侧轮询——拿到的才是真正求过值的结果。
    let swapped = false;
    for (let i = 0; i < 40 && !swapped; i++) {
        swapped = await page.evaluate(name => caches.keys().then(keys => keys.includes(name)), upgraded);
        if (!swapped) await page.waitForTimeout(150);
    }
    assert.equal(swapped, true, `新版 Service Worker 应建起缓存 ${upgraded}`);
    await page.reload();
    await page.getByRole('heading', { name: 'Restart survives', exact: true }).waitFor();
});

test('browser: storage failure reports unsaved state and keeps the previous committed data', async t => {
    const { page } = await setup(t);
    const theme = await page.locator('html').getAttribute('data-theme');
    const previous = await record(page);
    await page.evaluate(() => { window.restorePut = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function () { throw new DOMException('test quota exhausted', 'QuotaExceededError'); }; });
    await changeTheme(page);
    await page.waitForFunction(() => document.querySelector('#localNavigationStatus').textContent.includes('未能保存到本机'));
    assert.match(await page.locator('#toast').textContent(), /未能保存到本机/);
    assert.equal(await page.locator('#localNavigationTools').isVisible(), true);
    assert.equal(await page.locator('#engineBtn').isDisabled(), true);
    const candidate = await page.evaluate(() => app.localNavigationCandidate());
    assert.notEqual(candidate.theme, previous.config.theme);
    assert.deepEqual(await record(page), previous);
    const peer = await page.context().newPage();
    await peer.goto(page.url());
    await peer.reload();
    await peer.locator('#app').waitFor({ state: 'visible' });
    assert.equal(await peer.locator('html').getAttribute('data-theme'), theme);
    assert.deepEqual(await record(peer), previous);
    assert.equal(await page.evaluate(() => app.localSettingsChanged()), true);
    assert.deepEqual(await page.evaluate(() => app.localNavigationCandidate()), candidate);
    await page.evaluate(() => { IDBObjectStore.prototype.put = window.restorePut; });
    await page.locator('#localDoneBtn').click();
    await saved(page);
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });
    assert.deepEqual((await record(page)).config, candidate);
    assert.equal(await page.locator('html').getAttribute('data-theme'), candidate.theme);
});

test('browser: delayed administrator confirmation never replaces local navigation', async t => {
    const fs = require('node:fs'), path = require('node:path'), bcrypt = require('bcrypt');
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
    await app.start();
    const browser = await chromium.launch(); t.after(() => browser.close());
    const context = await browser.newContext(); const page = await context.newPage(); page.setDefaultTimeout(8000);
    await page.goto(app.base + '/classic/'); await page.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#layoutBtn').click();
    await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill('Ordinary kept'); await submit(page); await saved(page);
    await page.locator('#localDoneBtn').click();

    const completed = ['/api/verify-password', '/api/admin/navigation'].map(pathname =>
        page.waitForEvent('requestfinished', r => r.method() === 'POST' && new URL(r.url()).pathname === pathname));
    // Establish the real cookie from the browser so its device fingerprint matches.
    await page.evaluate(async () => {
        const response = await fetch('/api/verify-password', { method: 'POST', headers: { 'X-Admin-Password': 'StrongPass123!', 'X-Pabu-Request': '1', 'Content-Type': 'application/json' }, body: '{}' });
        await response.text();
        if (!response.ok) throw new Error('login failed');
        const data = await (await fetch('/api/admin/navigation')).json();
        data.config.categories[0].name = 'SITE NAVIGATION';
        const result = await fetch('/api/admin/navigation', { method: 'POST', headers: { 'X-Pabu-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ config: data.config, revision: data.revision, operationId: 'browser-admin-setup' }) });
        await result.text();
        if (!result.ok) throw new Error('admin setup failed');
    });
    await Promise.all(completed);

    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    await page.route('**/api/session', async route => { const response = await route.fetch(); await delayed; await route.fulfill({ response }); });
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });

    // 管理员会话确认前后，首页始终是本机导航。
    assert.equal(await page.getByRole('heading', { name: 'SITE NAVIGATION', exact: true }).count(), 0);
    await page.getByRole('heading', { name: 'Ordinary kept', exact: true }).waitFor();

    await page.locator('#layoutBtn').click();
    await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill('Local while admin'); await submit(page); await saved(page);

    const sessionResponse = page.waitForResponse(response => response.url().endsWith('/api/session'));
    release();
    await sessionResponse;
    await page.locator('#localDoneBtn').click();
    await page.getByRole('heading', { name: 'Local while admin', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'SITE NAVIGATION', exact: true }).count(), 0);

    const loggedOut = page.waitForEvent('requestfinished', request =>
        request.method() === 'POST' && new URL(request.url()).pathname === '/api/logout');
    assert.equal(await page.evaluate(async () => {
        const response = await fetch('/api/logout', {
            method: 'POST', headers: { 'X-Pabu-Request': '1', 'Content-Type': 'application/json' }, body: '{}'
        });
        await response.text();
        return response.status;
    }), 200);
    await loggedOut;
    await page.unroute('**/api/session');
    await page.reload();
    await page.getByRole('heading', { name: 'Ordinary kept', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Local while admin', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'SITE NAVIGATION', exact: true }).count(), 0);
});

test('browser and HTTP: saving new site navigation leaves existing local data unchanged; reset fetches the new site navigation', async t => {
    const fs = require('node:fs'), path = require('node:path'), bcrypt = require('bcrypt');
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
    await app.start();
    const browser = await chromium.launch(); t.after(() => browser.close());
    const context = await browser.newContext(); const page = await context.newPage(); page.setDefaultTimeout(8000);
    const requests = []; page.on('request', request => requests.push(new URL(request.url()).pathname));
    await page.goto(app.base + '/classic/'); await page.locator('#app').waitFor({ state: 'visible' });
    const originalHeading = await page.locator('#grid h2').first().textContent();
    const following = await browser.newContext();
    const untouched = await following.newPage();
    await untouched.goto(app.base + '/classic/');
    await untouched.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#homeThemeSwitcherTrigger').click();
    await page.locator('[data-home-theme="classic"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.themeStyle === 'classic' && !app.themeStyleSaving);
    await changeTheme(page);
    await saved(page);
    const login = await app.request('/api/verify-password', { password: 'StrongPass123!', body: {} });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const site = await (await app.request('/api/admin/navigation', { cookie })).json();
    site.config.categories[0].name = 'New site navigation';
    const response = await app.request('/api/admin/navigation', { cookie, body: { config: site.config, revision: site.revision, operationId: 'browser-site-update' } });
    assert.equal(response.status, 200);
    await page.reload(); await page.locator('#app').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#grid h2').first().textContent(), originalHeading);
    await untouched.reload();
    await untouched.getByRole('heading', { name: 'New site navigation', exact: true }).waitFor();
    await following.close();
    const freshContext = await browser.newContext(); const fresh = await freshContext.newPage();
    await fresh.goto(app.base + '/classic/');
    await fresh.getByRole('heading', { name: 'New site navigation', exact: true }).waitFor();
    await freshContext.close();
    await settings(page, { data: true }); await page.locator('#localResetBtn').click();
    await page.locator('.ui-dialog [data-action="cancel"]').click();
    assert.equal(await page.locator('#grid h2').first().textContent(), originalHeading);
    await settings(page, { data: true }); await page.locator('#localResetBtn').click(); await submit(page); await saved(page);
    assert.equal(await page.locator('#grid h2').first().textContent(), 'New site navigation');
    await settings(page, { engines: true });
    const fields = await page.locator('.local-engine-item input, #localCurrentEngineButton, #localAddEngineBtn').evaluateAll(nodes =>
        nodes.map(el => [el.id || el.dataset.field, el.getBoundingClientRect().height]));
    console.log('经典引擎管理', fields);
    assert.ok(fields.length >= 4);
    if (await page.evaluate(() => matchMedia('(pointer:coarse), (max-width:600px)').matches)) {
        assert.ok(fields.every(([,height]) => height >= 44));
    }
    await page.screenshot({ path: path.join(evidence, 'settings.png'), fullPage: true });
});

test('browser: inline settings remain keyboard-accessible and fit narrow and landscape viewports', async t => {
    const { page } = await setup(t, { viewport: { width: 390, height: 844 } });
    for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(viewport);
        await settings(page);
        assert.equal(await page.locator('.ui-dialog').count(), 0);
        await page.locator('#localCurrentEngineButton').focus(); await page.keyboard.press('Tab');
        assert.equal(await page.locator('#localEnginesDetails > summary').evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.locator('#localThemeStyleSelectButton').evaluate(el => el === document.activeElement), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.locator('#localThemeSelectButton').evaluate(el => el === document.activeElement), true);
        await page.locator('#localEnginesDetails > summary').click();
        await page.locator('#localDoneBtn').scrollIntoViewIfNeeded();
        const rect = await page.locator('#localDoneBtn').boundingBox();
        assert.ok(rect.y >= 0 && rect.y + rect.height <= viewport.height);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.locator('#localDoneBtn').click();
        await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    }
});

test('browser: stale writes are rejected even without BroadcastChannel', async t => {
    const { page, context, app } = await setup(t);
    await context.addInitScript(() => { delete window.BroadcastChannel; });
    await page.reload(); await page.locator('#app').waitFor({ state: 'visible' });
    const other = await context.newPage(); other.setDefaultTimeout(8000);
    await other.goto(app.base + '/classic/'); await other.locator('#app').waitFor({ state: 'visible' });
    await settings(page, { engines: true });
    await changeTheme(other); await saved(other);
    await page.getByLabel('引擎 1 名称', { exact: true }).fill('Stale candidate');
    await page.locator('#localDoneBtn').click();
    await page.locator('#localAdoptBtn').waitFor({ state: 'visible' });
    assert.match(await page.locator('#localNavigationStatus').textContent(), /其他标签页已修改/);
    await page.locator('#localAdoptBtn').click(); await submit(page); await saved(page);
    assert.notEqual(await page.locator('#engineName').textContent(), 'Stale candidate');
});

test('browser: failure to create the first local copy is explicit and does not claim saved', async t => {
    const app = await installation(t); await app.start();
    const browser = await chromium.launch(); t.after(() => browser.close());
    const context = await browser.newContext();
    await context.addInitScript(() => { window.restorePut = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function () { throw new DOMException('initial quota exhausted', 'QuotaExceededError'); }; });
    const page = await context.newPage(); page.setDefaultTimeout(6000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    assert.match(await page.locator('#localNavigationStatus').textContent(), /未能保存到本机/);
    assert.notEqual(await page.locator('#localNavigationStatus').textContent(), '仅保存在本机');
    const exported = await exportFile(page, 'initial');
    assert.deepEqual(exported.config, await (await app.request('/api/config')).json());
    await page.evaluate(() => { IDBObjectStore.prototype.put = window.restorePut; });
    await page.locator('#localDoneBtn').click();
    await saved(page);
    assert.deepEqual((await record(page)).config, exported.config);
});


test('browser: ordinary settings appear below navigation only while editing; save persists engine, appearance and icons then hides them', async t => {
    const { page } = await setup(t);
    assert.equal(await page.locator('#localNavigationTools').isVisible(), false);
    assert.equal(await page.locator('#localNavigationStatus').isVisible(), false);
    assert.equal(await page.locator('#appearanceBtn').count(), 0);
    for (const id of ['localUndoBtn', 'localExportBtn', 'localImportBtn', 'localResetBtn']) assert.equal(await page.locator('#' + id).isVisible(), false);
    await settings(page);
    assert.equal(await page.locator('#localEnginesDetails').getAttribute('open'), null);
    assert.notEqual(await page.locator('#localDataDetails').getAttribute('open'), null, '数据管理默认展开');
    assert.equal(await page.locator('#localNavigationTools').evaluate(el => el.previousElementSibling.id), 'grid');
    assert.equal(await page.locator('#engineBtn').isDisabled(), true);
    const engine = await page.locator('#localCurrentEngine option').nth(1).getAttribute('value');
    await localSelect(page, 'localCurrentEngine', engine);
    await localSelect(page, 'localThemeSelect', 'light');
    await page.locator('#localIconsToggle').uncheck();
    await page.locator('#localDoneBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#layoutBtn').evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator('#engineBtn').isDisabled(), false);
    await page.reload(); await page.locator('#app').waitFor({ state: 'visible' });
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    assert.equal(await page.locator('#localNavigationTools').isVisible(), false);
    await settings(page);
    assert.equal(await page.locator('#localCurrentEngine').inputValue(), engine);
    assert.equal(await page.locator('#localIconsToggle').isChecked(), false);
    await localSelect(page, 'localThemeSelect', 'dark');
    await page.locator('#localCancelBtn').click(); await submit(page);
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await settings(page);
    assert.equal(await page.locator('#localThemeSelect').inputValue(), 'light');
});


test('browser: settings drawer keeps drafts, themed selects support keyboard and light dismissal', async t => {
    const { page } = await setup(t);
    await settings(page);
    const select = page.locator('#localCurrentEngine');
    const original = await select.inputValue();
    const button = page.locator('#localCurrentEngineButton');
    await button.click();
    await page.locator('#localCurrentEngineMenu').waitFor({ state: 'visible' });
    await page.locator('#localCurrentEngineMenu').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
    assert.equal(await page.locator('#localCurrentEngineMenu').evaluate(el => getComputedStyle(el).borderRadius), '12px');
    const selectBox = await button.boundingBox();
    const menuBox = await page.locator('#localCurrentEngineMenu').boundingBox();
    assert.ok(Math.abs(menuBox.width - Math.max(selectBox.width, 120)) <= 1,
        `设置下拉宽度应取触发宽度与 120px 的较大者，实际 ${menuBox.width}`);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    const chosen = await select.inputValue();
    assert.notEqual(chosen, original);
    await page.locator('#localSettingsToggle').click();
    await page.waitForFunction(() => document.querySelector('#localSettingsBody').getBoundingClientRect().height < 1);
    assert.equal(await page.locator('#localSettingsForm').evaluate(el => el.inert), true);
    await page.locator('#localSettingsToggle').click();
    assert.equal(await select.inputValue(), chosen);
    await button.click();
    await page.waitForFunction(() => document.querySelector('#localCurrentEngineMenu').matches(':popover-open'));
    await button.click();
    await page.waitForFunction(() => !document.querySelector('#localCurrentEngineMenu').matches(':popover-open'));
    await button.click();
    const menu = page.locator('#localCurrentEngineMenu');
    await menu.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#localCurrentEngineButton').getAttribute('aria-expanded') === 'true');
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    // 原生 popover 收起后异步派发 toggle，等无障碍状态同步后再核对焦点。
    await menu.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#localCurrentEngineButton').getAttribute('aria-expanded') === 'false');
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
    assert.ok(await button.evaluate(el => document.activeElement === el));
    assert.equal(await page.locator('.ui-dialog').count(), 0);
    assert.equal(await page.locator('#localNavigationTools').isVisible(), true);
    await button.click();
    await page.locator('#localSearchTitle').click();
    await page.waitForFunction(() => !document.querySelector('.local-select-menu:popover-open'));
    await page.locator('#localDoneBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator('#app').waitFor({ state: 'visible' });
    await settings(page);
    assert.equal(await select.inputValue(), chosen);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

async function sitePanel(page) {
    await page.locator('#adminPanelSync').waitFor({ state: 'visible' });
    await page.locator('#adminTabSite').click();
    await page.locator('[data-site-view="canvas"]').click();
    await page.locator('#siteGrid').waitFor({ state: 'visible' });
}

async function setup(t) {
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(app.base + '/classic/');
    await page.locator('#layoutBtn').click();
    await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill('个人导航样本');
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.locator('#localDoneBtn').click();
    await page.waitForFunction(() => !app.localPending && !app.editLayout);
    const personal = await page.evaluate(async () => (await app.localStore.read()).config);
    assert.ok(personal.categories.some(c => c.name === '个人导航样本'));
    await page.goto(app.base + '/admin/');
    await page.locator('.ui-dialog input[type="password"]').fill('StrongPass123!');
    await page.locator('.ui-dialog button[type="submit"]').click();
    await sitePanel(page);
    return { app, browser, context, page, personal };
}

async function addSiteCategory(page, name) {
    await page.locator('#siteGrid .category-add').click();
    await page.locator('.ui-dialog input').fill(name);
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.locator('#siteGrid').getByRole('heading', { name, exact: true }).waitFor();
}

test('browser: remote site update preserves another administrator draft', async t => {
    const { context, page } = await setup(t);
    const other = await context.newPage();
    other.setDefaultTimeout(12000);
    await other.goto(new URL('/admin/', page.url()).href);
    await sitePanel(other);

    await addSiteCategory(page, '远端分类');
    await page.locator('.pa-title button').click();
    await page.getByRole('button', { name: '确认发布', exact: true }).click();
    await page.getByText('站点导航已保存并发布', { exact: true }).waitFor();

    await addSiteCategory(other, '本地草稿');
    await other.evaluate(() => window.app.checkAdministratorSync());
    await other.getByText('站点导航已被其他管理员更新，当前草稿已保留', { exact: true }).waitFor();

    await other.locator('#siteGrid').getByRole('heading', { name: '本地草稿', exact: true }).waitFor();
    assert.equal(await other.locator('#siteGrid').getByRole('heading', { name: '远端分类', exact: true }).count(), 0,
        '草稿未被远端更新覆盖');
    await other.locator('#cancelBtn').click();
    await other.getByRole('button', { name: '确认离开', exact: true }).click();
    await other.locator('#app').waitFor({ state: 'visible' });
});

test('browser: /admin session expiry asks for login without touching local navigation', async t => {
    const { page, personal } = await setup(t);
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
    await page.evaluate(() => { window.app.checkAdministratorSync(); });
    await page.getByText('登录已失效', { exact: true }).waitFor();
    await page.locator('.ui-dialog button[type="button"]').filter({ hasText: '关闭' }).click();
    await page.waitForURL(url => url.pathname === '/');
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.locator('#v3Home .category').getByRole('radio', { name: '个人导航样本', exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => app.config), personal);
    assert.deepEqual(await page.evaluate(async () => (await app.localStore.read()).config), personal);
    assert.equal(await page.locator('#adminBtn').count(), 0, '首页不展示管理入口');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');
const localSelect = require('../helpers/local-select.cjs');
const shots = path.join(__dirname, '../../.impeccable/review');

async function fixture(t) {
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    return { app, browser, context, page };
}
async function appearance(page, style, mode) {
    await page.waitForFunction(({ style, mode }) => document.documentElement.dataset.themeStyle === style && (document.documentElement.dataset.theme || 'auto') === mode, { style, mode });
}
async function login(page) {
    await page.goto(new URL('/classic/admin', page.url()).href);
    await page.locator('.ui-dialog input[type="password"]').fill('StrongPass123!');
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.locator('#modal').waitFor({ state: 'visible' });
}
async function saveAdmin(page) {
    const response = page.waitForResponse(r => r.url().endsWith('/api/admin/navigation') && r.request().method() === 'POST');
    await page.locator('#saveBtn').click();
    await page.getByRole('button', { name: '确认发布', exact: true }).click();
    assert.equal((await response).status(), 200);
    await page.getByText('站点导航设置已保存', { exact: true }).waitFor();
    await page.goto(new URL('/classic/', page.url()).href);
    await page.locator('#app').waitFor({ state: 'visible' });
}

test('browser: 访客主题真实保存、取消、重载、离线回访与经典明暗偏好恢复', async t => {
    const { page, context } = await fixture(t);
    await page.locator('#layoutBtn').click();
    await localSelect(page, 'localThemeStyleSelect', 'classic');
    await localSelect(page, 'localThemeSelect', 'light');
    await localSelect(page, 'localThemeStyleSelect', 'liquid');
    assert.equal(await page.locator('#localThemeSelect').isDisabled(), true);
    await page.locator('#localDoneBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await appearance(page, 'classic', 'light');
    await page.reload();
    await appearance(page, 'classic', 'light');
    await context.setOffline(true);
    await page.reload();
    await appearance(page, 'classic', 'light');
    await context.setOffline(false);
    await page.locator('#layoutBtn').click();
    await localSelect(page, 'localThemeStyleSelect', 'classic');
    await page.locator('#localCancelBtn').click();
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await appearance(page, 'classic', 'light');
    await page.locator('#layoutBtn').click();
    await localSelect(page, 'localThemeStyleSelect', 'classic');
    assert.equal(await page.locator('#localThemeSelect').isDisabled(), false);
    assert.equal(await page.locator('#localThemeSelect').inputValue(), 'light');
    await page.locator('#localDoneBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    await appearance(page, 'classic', 'light');
    await page.reload();
    await appearance(page, 'classic', 'light');
});

test('browser: classic entry uses classic and the top dropdown persists explicit choices', async t => {
    const { page, browser } = await fixture(t);
    await appearance(page, 'classic', 'auto');
    const trigger = page.locator('#homeThemeSwitcherTrigger');
    const menu = page.locator('#homeThemeSwitcherMenu');
    assert.equal((await trigger.textContent()).trim(), '经典');
    const box = await trigger.boundingBox();
    const search = await page.locator('#searchForm').boundingBox();
    assert.ok(box.y + box.height <= search.y);
    await trigger.click();
    await menu.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('#homeThemeSwitcherTrigger')?.getAttribute('aria-expanded') === 'true');
    const menuBox = await menu.boundingBox();
    const triggerBox = await trigger.boundingBox();
    assert.ok(Math.abs(menuBox.width - triggerBox.width) <= 1,
        `主题菜单应与触发按钮等宽，实际 ${menuBox.width} / ${triggerBox.width}`);
    assert.equal(await page.locator('[data-home-theme="classic"]').getAttribute('aria-selected'), 'true');
    await page.locator('[data-home-theme="classic"]').click();
    await menu.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !window.app.themeStyleSaving);
    await appearance(page, 'classic', 'auto');
    await page.reload();
    await appearance(page, 'classic', 'auto');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'visible' });
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !window.app.themeStyleSaving);
    await appearance(page, 'classic', 'auto');
    await page.locator('#layoutBtn').click();
    assert.equal(await trigger.isDisabled(), true);
    await page.locator('#localCancelBtn').click();
    await page.locator('#localNavigationTools').waitFor({ state: 'hidden' });
    assert.equal(await trigger.isEnabled(), true);
    const context = await browser.newContext({
        viewport: { width: 1440, height: 900 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce'
    });
    const tablet = await context.newPage();
    await tablet.goto(page.url());
    await appearance(tablet, 'classic', 'auto');
    const button = tablet.locator('#homeThemeSwitcherTrigger');
    for (const width of [1023,1024,1025,1440]) {
        await tablet.setViewportSize({ width, height: 900 });
        await button.waitFor();
        // 等断点重排和背板过渡结束，在同一帧取两个边界。
        await tablet.waitForFunction(w => innerWidth === w, width);
        const metrics = await button.evaluate(async el => {
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            await Promise.all(el.closest('.backboard').getAnimations().map(a => a.finished));
            const rect = el.getBoundingClientRect();
            return { height: rect.height, bottom: rect.bottom, search: document.querySelector('#searchForm').getBoundingClientRect().top };
        });
        console.log('触控主题入口', width, metrics);
        assert.ok(metrics.height >= 44 && metrics.bottom <= metrics.search, '触控主题入口与搜索框 ' + width);
    }
    await button.tap();
    await tablet.locator('#homeThemeSwitcherMenu').waitFor();
    await tablet.keyboard.press('Escape');
    await tablet.locator('#homeThemeSwitcherMenu').waitFor({state:'hidden'});
});

test('browser: 液态玻璃目录折叠、筛选、编辑和切回原主题', async t => {
    const { page } = await fixture(t);
    const trigger = page.locator('#homeThemeSwitcherTrigger');
    await trigger.click();
    await page.locator('[data-home-theme="liquid"]').click();
    await appearance(page, 'liquid', 'light');
    const home = page.locator('#v3Home');
    await home.waitFor();
    await home.getByRole('button',{name:'偏好设置'}).click();
    await home.getByRole('switch',{name:'分类目录'}).check();
    await page.keyboard.press('Escape');
    const toggle = home.locator('.catHead').first();
    const filter = home.getByRole('combobox');
    const links = home.locator('a.site');
    const total = await links.count();
    const name = await links.first().locator('.label').innerText();
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(await links.count() < total);
    await page.keyboard.press('/');
    await filter.fill(name);
    await links.first().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await filter.fill('');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await filter.fill('no-such-link-3d35c77');
    await home.locator('.empty').waitFor();
    assert.equal(await links.count(), 0);
    await home.getByRole('button',{name:'编辑导航'}).click();
    await home.locator('.editActions').waitFor();
    assert.equal(await home.locator('.addBookmark').count(),await home.locator('.catHead').count());
    assert.equal(await home.locator('button.site').count(),total);
    assert.ok(await toggle.getAttribute('data-sort-id'));
    await home.getByRole('button',{name:'取消'}).click();
    await home.getByRole('button',{name:'外观与布局'}).click();
    await home.getByText('壁纸设置',{exact:true}).waitFor();
    assert.equal(await home.getByRole('button',{name:'打开旧版首页'}).count(),0);
    await page.keyboard.press('Escape');
    await page.goto(new URL('/classic/',page.url()).href);
    await page.waitForURL(url=>url.pathname==='/classic/');
    await appearance(page,'classic','auto');
    assert.equal(await home.count(),0);
    assert.equal(await page.locator('.backboard > .site-footer').count(),1);
    assert.equal(await page.locator('#grid a.bookmark').count(),total);
});

for (const viewport of [{width:390,height:844},{width:1440,height:900}]) {
    test('browser: 新版导航备份可见并保留焦点 '+viewport.width,async t=>{
        const {app,page}=await fixture(t);
        await page.setViewportSize(viewport);
        await page.goto(app.base+'/');
        const host=page.locator('#v3Home');
        await host.getByRole('button',{name:'偏好设置'}).click();
        await host.getByRole('button',{name:/导入、导出与恢复/}).click();
        const dialog=host.getByRole('dialog',{name:'导航备份'});
        await dialog.waitFor();
        await page.waitForFunction(()=>document.querySelector('#v3Home').shadowRoot.activeElement?.matches('.choose'));
        const rect=await dialog.boundingBox();
        assert.ok(rect.y>=0 && rect.y+rect.height<=viewport.height);
        assert.equal(await page.evaluate(()=>window.app.editLayout),false);
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
    });
}

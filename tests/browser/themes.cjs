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
    assert.equal(await page.locator('#localThemeSelect').isEnabled(), true);
    assert.equal(await page.locator('#localThemeSelect').inputValue(), 'light');
    await localSelect(page, 'localThemeSelect', 'dark');
    assert.equal(await page.locator('#localThemeSelect').inputValue(), 'dark');
    await localSelect(page, 'localThemeSelect', 'light');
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
    const failures = [];
    for (const reducedMotion of ['reduce', 'no-preference']) {
        const context = await browser.newContext({
            viewport: { width: 1440, height: 900 }, hasTouch: true, isMobile: true, reducedMotion
        });
        const tablet = await context.newPage();
        await tablet.goto(page.url());
        await appearance(tablet, 'classic', 'auto');
        const button = tablet.locator('#homeThemeSwitcherTrigger');
        await button.waitFor();
        assert.ok(await tablet.evaluate(motion =>
            matchMedia('(pointer: coarse)').matches &&
            matchMedia('(prefers-reduced-motion: ' + motion + ')').matches, reducedMotion));
        // 先监听重排及每一帧。仅等待动画结束会遗漏旧内边距。
        await tablet.evaluate(async () => {
            await document.fonts.ready;
            const button = document.querySelector('#homeThemeSwitcherTrigger');
            const search = document.querySelector('#searchForm');
            const samples = window.themeFrames = [];
            function read(event) {
                const { height, bottom } = button.getBoundingClientRect();
                const { top } = search.getBoundingClientRect();
                samples.push({ event, width: innerWidth, height, bottom, top, gap: top - bottom });
            }
            addEventListener('resize', () => read('resize'));
            requestAnimationFrame(function frame() {
                read('frame');
                requestAnimationFrame(frame);
            });
        });
        for (const rapid of [false, true]) {
            const widths = [1023, 1024, 1023, 1024, 1025, 1440, 1023, 1440];
            for (const width of widths) {
                await tablet.setViewportSize({ width, height: 900 });
                await tablet.waitForFunction(([w, count]) => {
                    const frames = window.themeFrames.filter(s => s.width === w && s.event === 'frame');
                    return innerWidth === w && frames.length >= count;
                }, [width, rapid ? 1 : 4]);
                const samples = await tablet.evaluate(() => window.themeFrames.splice(0));
                console.log('themeFrames', JSON.stringify({ reducedMotion, rapid, width, samples }));
                for (const sample of samples) {
                    if (sample.height < 44 || sample.gap < 8) {
                        const reason = sample.gap < 0 ? '重叠' : sample.gap === 0 ? '贴边' : '尺寸或间距不足';
                        failures.push({ reducedMotion, rapid, reason, ...sample });
                    }
                }
            }
        }
        await button.tap();
        await tablet.locator('#homeThemeSwitcherMenu').waitFor();
        await tablet.keyboard.press('Escape');
        await tablet.locator('#homeThemeSwitcherMenu').waitFor({state:'hidden'});
        await context.close();
    }
    assert.deepEqual(failures, [], '逐帧检查触控主题入口与搜索框间距');
});

test('browser: 液态玻璃目录折叠、筛选、编辑和切回原主题', async t => {
    const { page } = await fixture(t);
    const trigger = page.locator('#homeThemeSwitcherTrigger');
    await trigger.click();
    await page.locator('[data-home-theme="liquid"]').click();
    await appearance(page, 'liquid', 'auto');
    for (const colorScheme of ['light', 'dark', 'light']) {
        await page.emulateMedia({ colorScheme });
        const colors = await page.locator('meta[name="theme-color"]').evaluateAll(tags =>
            tags.filter(tag => matchMedia(tag.media).matches).map(tag => tag.content));
        assert.deepEqual(colors, [colorScheme === 'dark' ? '#101b2c' : '#d9edfb']);
        await appearance(page, 'liquid', 'auto');
    }
    const home = page.locator('#v3Home');
    await home.waitFor();
    await home.getByRole('button',{name:'偏好设置'}).click();
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    await home.getByRole('button',{name:'目录视图',exact:true}).click();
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
    const collapsed=await links.count();
    await filter.fill(name);
    await home.locator('[data-search-results] [role=option]').first().waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await links.count(),collapsed);
    await filter.fill('');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await filter.fill('no-such-link-3d35c77');
    await home.locator('[data-search-results]').getByText(/搜索网页/).first().waitFor();
    assert.equal(await links.count(),collapsed);
    await filter.fill('');
    await page.keyboard.press('Escape');
    await home.getByRole('button',{name:'编辑导航'}).click();
    await home.locator('.editActions').waitFor();
    // 编辑模式保留筛选前的折叠状态。只有展开的分类显示添加入口。
    const fold = home.locator('.foldControl').first();
    assert.equal(await fold.getAttribute('aria-expanded'), 'false');
    assert.equal(await home.locator('.foldControl[aria-expanded=false]').count(), 1);
    assert.equal(await home.locator('.addBookmark').count(), await home.locator('.catHead').count() - 1);
    await fold.click();
    assert.equal(await fold.getAttribute('aria-expanded'), 'true');
    assert.equal(await home.locator('.addBookmark').count(),await home.locator('.catHead').count());
    assert.equal(await home.locator('button.site').count(),total);
    assert.ok(await toggle.getAttribute('data-sort-id'));
    await home.getByRole('button',{name:'取消'}).click();
    await home.getByRole('button',{name:'偏好设置'}).click();
    await home.locator('dialog').getByText('外观与布局',{exact:true}).click();
    await home.getByRole('group',{name:'壁纸设置'}).waitFor();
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
        for(const tab of ['导出','恢复','导入']){
            const action=dialog.getByRole('button',{name:tab,exact:true});
            await action.click();
            assert.equal(await action.getAttribute('aria-pressed'),'true');
            assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
        }
        assert.ok(await dialog.getByText('选择文件',{exact:true}).isVisible());
        await dialog.locator('input[type=file]').dispatchEvent('cancel',{bubbles:true});
        assert.ok(await dialog.isVisible());
        await dialog.getByRole('button',{name:'导出',exact:true}).click();
        for(const format of ['JSON','HTML']){
            const download=page.waitForEvent('download');
            await dialog.getByText('导出 '+format,{exact:true}).click();
            await (await download).cancel();
            assert.ok(await dialog.isVisible());
            assert.equal(await dialog.getByRole('button',{name:'导出',exact:true}).getAttribute('aria-pressed'),'true');
        }
        const rect=await dialog.boundingBox();
        assert.ok(rect.y>=0 && rect.y+rect.height<=viewport.height);
        assert.equal(await page.evaluate(()=>window.app.editLayout),false);
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'hidden'});
    });
}

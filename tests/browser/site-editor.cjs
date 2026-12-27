'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { governancePages, checkBlank } = require('../helpers/governance-pages.cjs');
const { installation } = require('../helpers/installation');

async function setup(t, count) {
    let app;
    const browser = await governancePages(t, { origin: () => app?.base, count, viewport: { width: 1440, height: 900 } });
    app = await installation(t);
    fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
    await app.start();
    const page = browser.shift();
    assert.equal(page.url(), 'about:blank');
    const context = checkBlank(page);
    page.setDefaultTimeout(10000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    return { app, browser, context, page };
}

async function loginAdmin(page) {
    await page.goto('/admin/');
    await page.locator('.ui-dialog input[type="password"]').fill('StrongPass123!');
    await page.locator('.ui-dialog button[type="submit"]').click();
    await page.locator('#modal').waitFor({ state: 'visible' });
    await page.locator('#adminPanelSync').waitFor({state:'visible'});
    await page.locator('#adminTabSite').click();
    await page.locator('#adminPanelSite .pa-list').waitFor({ state: 'visible' });
}

async function addCategory(page, host, name) {
    if (host === '#siteGrid') await page.locator('#siteGrid .category-add').click();
    else await page.getByRole('button', { name: '＋ 添加分类', exact: true }).click();
    await page.locator('.ui-dialog input').fill(name);
    await page.locator('.ui-dialog button[type="submit"]').click();
}

test('browser: /admin canvas edits the site navigation while the local homepage stays independent', async t => {
    const { app, browser, page } = await setup(t, 2);

    // 先建立本机导航，再登录管理员。
    await page.locator('#layoutBtn').click();
    await addCategory(page, '#grid', '本地保留分类');
    await page.locator('#localDoneBtn').click();
    await page.getByRole('heading', { name: '本地保留分类', exact: true }).waitFor();

    await loginAdmin(page);
    await page.locator('[data-site-view="canvas"]').click();
    await page.locator('#siteGrid').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#siteGrid').getByRole('heading', { name: '本地保留分类', exact: true }).count(), 0,
        '站点画布不读取管理员本人的本地导航');

    await addCategory(page, '#siteGrid', '站点新分类');
    await page.locator('#siteGrid').getByRole('heading', { name: '站点新分类', exact: true }).waitFor();
    await page.locator('.pa-title button').click();
    await page.getByRole('button', { name: '确认发布', exact: true }).click();
    await page.getByText('站点导航已保存并发布', { exact: true }).waitFor();

    const fresh = browser.shift();
    assert.equal(fresh.url(), 'about:blank');
    assert.notEqual(fresh.context(),page.context());
    checkBlank(fresh);
    await fresh.goto(app.base + '/classic/');
    await fresh.getByRole('heading', { name: '站点新分类', exact: true }).waitFor();

    // 管理员回到首页，看到的仍是自己的本地导航。
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: '本地保留分类', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: '站点新分类', exact: true }).count(), 0,
        '管理员登录不切换首页导航');
});

test('browser: Site tab embeds a one-to-one canvas and no longer links to the homepage editor', async t => {
    const { page } = await setup(t, 1);
    await loginAdmin(page);

    await page.locator('#adminTabSite').click();
    assert.equal(await page.locator('#siteGrid').count(), 1, '后台内嵌一比一导航画布');
    assert.equal(await page.locator('#siteCanvas .backboard').count(), 1, '使用首页同一套背板结构');
    assert.equal(await page.locator('#siteCanvas .search-caption').count(), 1, '画布包含搜索说明');
    assert.equal(await page.locator('#siteCanvas .site-footer').count(), 1, '画布包含页脚');
    assert.equal(await page.locator('#siteThemeSwitcher .home-theme-trigger').count(), 1, '画布包含主题快捷入口');
    assert.deepEqual(await page.locator('#siteThemeSwitcher [role="option"]').evaluateAll(
        options => options.map(option => option.dataset.siteTheme)
    ), ['classic', 'liquid'], '菜单仅列出经典与液态玻璃');

    assert.equal(await page.locator('#siteCanvas').getAttribute('data-view'),'list');
    assert.equal(await page.locator('.pa-title h1').innerText(),'站点导航');
    const filter=page.locator('#adminPanelSite .site-tools input');
    const entries=page.locator('.site-rows .pa-link');
    const address=await entries.first().locator('small').textContent();
    await filter.fill(address);
    assert.ok(await entries.first().isVisible());
    await filter.fill('no-such-item.invalid/empty-result');
    assert.equal(await page.locator('.site-rows .pa-link:not([hidden])').count(),0);
    await page.locator('.site-results button').click();
    assert.equal(await filter.inputValue(),'');
    assert.ok(await filter.evaluate(el=>el===document.activeElement));
    assert.equal(await page.locator('.site-rows .pa-link:not([hidden])').count(),await entries.count());
    await page.locator('[data-site-view="canvas"]').click();
    assert.equal(await page.locator('#siteCanvas').getAttribute('data-view'),'canvas');
    for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const cards = await page.locator('#siteGrid a.bookmark[data-bm]').evaluateAll(items => items.map(item => {
            const card = item.getBoundingClientRect();
            const title = item.querySelector('.bookmark-title').getBoundingClientRect();
            const remove = item.querySelector('.bookmark-del').getBoundingClientRect();
            return title.width > 0 && title.right <= remove.left + 1 && remove.right <= card.right + 1 &&
                remove.top >= card.top - 1 && remove.bottom <= card.bottom + 1 && remove.width >= 44 && remove.height >= 44;
        }));
        assert.ok(cards.length && cards.every(Boolean), width + 'px 画布的删除按钮应完整显示且不覆盖书签名');
    }
    await page.locator('#siteThemeSwitcherTrigger').click();
    await page.locator('#siteThemeSwitcher [data-site-theme="classic"]').click();
    try {
        assert.equal(await page.locator('html').getAttribute('data-theme-style'),'liquid','站点草稿不改变新版后台的主题');
        assert.equal(await page.locator('#themeStyleSelect').evaluate(el => el.value), 'classic', '画布主题与设置同步');

        assert.equal(await page.locator('#adminTabSettings').getAttribute('aria-selected'), 'true');
        assert.equal(await page.locator('#saveBtn').innerText(), '保存设置');
        await page.locator('#themeStyleSelectButton').click();
        await page.waitForSelector('#themeStyleSelectMenu', { state: 'visible' });
        await page.locator('#themeStyleSelectMenu').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
        const themeButtonBox = await page.locator('#themeStyleSelectButton').boundingBox();
        const themeMenuBox = await page.locator('#themeStyleSelectMenu').boundingBox();
        assert.ok(Math.abs(themeMenuBox.width - Math.max(themeButtonBox.width, 120)) <= 1,
            `后台主题下拉宽度应取按钮宽度与 120px 的较大者，实际 ${themeMenuBox.width}`);
        const { radius, expected } = await page.locator('#themeStyleSelectMenu').evaluate(el => ({
            radius: getComputedStyle(el).borderRadius,
            expected: getComputedStyle(document.documentElement).getPropertyValue('--pabu-pop-radius').trim()
        }));
        assert.ok(expected, '缺少全局浮层圆角变量');
        assert.equal(radius, expected, '后台下拉使用统一下拉材质');
        await page.keyboard.press('Escape');

        await page.locator('#adminTabSite').click();
        assert.equal(await page.locator('#editHomepageBtn').count(), 0, '不再跳到首页编辑');
        assert.equal(await page.locator('#adminTabSite').innerText(), '站点导航');
        assert.equal(await page.locator('#adminTabSync').innerText(), '同步用户');
        assert.equal(await page.locator('.pa-title button').innerText(), '预览发布 ↗');
        assert.equal(await page.evaluate(() => window.app.configDirty), true);
    } finally {
        // 仅放弃本例创建的临时主题草稿，失败时也走正式确认流程。
        if (await page.locator('#themeStyleSelectMenu').isVisible()) await page.keyboard.press('Escape');
        await page.locator('#cancelBtn').click();
        await page.getByRole('button', { name: '确认离开', exact: true }).click();
        await page.waitForURL(url => url.pathname === '/');
        await page.locator('#v3Home .rail').waitFor();
        assert.ok(await page.evaluate(() => !app.configDirty && !app.originalSiteDraft));
    }
});

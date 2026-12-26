const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

test('液态预览最终快照使用导航草稿和已保存的站点行为，忽略个人偏好', async t => {
    // 先登记浏览器回收，失败时保留回环站点供原宿主核对。
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const site = await installation(t);
    const pass = require('node:crypto').randomUUID() + 'Ap0!';
    fs.writeFileSync(site.dir + '/.admin-password.json', JSON.stringify({ passwordHash: await require('bcrypt').hash(pass, 4) }));
    const url = site.base + '/sample';
    fs.writeFileSync(site.dir + '/config.json', JSON.stringify({
        theme: 'light', themeStyle: 'liquid', showBookmarkIcons: true,
        searchEngine: 'g', searchEngines: [{ id: 'g', name: '搜索', url: site.base + '/search?q=' }],
        categories: [{ id: 'a', name: '站点', bookmarks: [{ id: 'b', title: '样本', url, iconUrl: site.base + '/mark.svg' }] }]
    }));
    await site.start();
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    let reads = 0;
    await ctx.exposeFunction('previewWallpaperRead', () => { reads++; });
    await ctx.addInitScript(() => {
        if (window === window.top) return;
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function(name, ...args) {
            if (name === 'pabu-wallpaper') window.previewWallpaperRead();
            return open.call(this, name, ...args);
        };
        window.observedOpen = IDBFactory.prototype.open;
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(site.base + '/admin/');
    await page.locator('.ui-dialog input[type=password]').fill(pass);
    await page.locator('.ui-dialog button[type=submit]').click();
    await page.locator('#adminTabSite').click();
    await page.locator('.catTools summary').click();
    await page.locator('.catTools').getByText('重命名', { exact: true }).click();
    await page.locator('.ui-dialog input').fill('仅草稿');
    await page.locator('.ui-dialog button[type=submit]').click();
    const toggle = page.locator('.site-preview summary');
    try {
        for (const showClock of [false, true]) for (const guestEditing of [false, true]) {
            const status = await page.evaluate(async changes => {
                localStorage.setItem('pabu.v3.clock', JSON.stringify(!changes.showClock));
                localStorage.setItem('pabu.v3.wall', '"paper"');
                const path = '/api/admin/preferences';
                const { revision } = await (await fetch(path)).json();
                const response = await fetch(path, { method: 'POST', headers: {
                    'Content-Type': 'application/json', 'X-Pabu-Request': '1'
                }, body: JSON.stringify({ revision, changes }) });
                await response.json();
                return response.status;
            }, { showClock, guestEditing });
            assert.equal(status, 200);
            await toggle.click();
            const frame = page.frameLocator('.site-preview iframe');
            const screen = frame.locator('.staticPreview .screen[data-wall=sky]');
            await screen.waitFor();
            assert.ok(await screen.evaluate(() => window.observedOpen === IDBFactory.prototype.open));
            assert.equal(await screen.evaluate(el => el.getRootNode() === document.querySelector('.staticPreview').shadowRoot), true);
            assert.equal(await frame.locator('#grid').count(), 0);
            assert.equal(await screen.locator('[role=radio]').last().textContent(), '仅草稿');
            assert.equal(await screen.locator('.site').getAttribute('href'), url);
            assert.equal(await screen.locator('.bookmark-icon-fallback').textContent(), '样');
            assert.equal(await screen.locator('img').count(), 0);
            assert.equal(await screen.locator('.clock').count(), Number(showClock));
            assert.equal(await screen.locator('nav .tool').count(), guestEditing ? 3 : 2);
            assert.equal(await screen.locator('nav [data-tool=edit]').count(), Number(guestEditing));
            await toggle.click();
            await page.locator('.site-preview iframe').waitFor({ state: 'detached' });
        }
    } finally {
        if (await page.locator('.site-preview[open]').count()) await toggle.click();
        await page.locator('#siteDiscard').click();
        await page.locator('.ui-dialog button[type=submit]').click();
        await page.locator('#siteDiscard:disabled').waitFor({ state: 'attached' });
    }
    await ctx.close();
    assert.equal(reads, 0);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

test('browser: engine dropdown animates open, selects, and toggles closed', async t => {
    const app = await installation(t);
    await app.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference' });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(app.base + '/classic/');
    await page.locator('#app').waitFor({ state: 'visible' });

    const button = page.locator('#engineBtn');
    const dropdown = page.locator('#engineDropdown');
    await button.click();
    await dropdown.waitFor({ state: 'visible' });
    await dropdown.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
    assert.equal(await button.getAttribute('aria-expanded'), 'true');
    assert.equal(await dropdown.evaluate(el => getComputedStyle(el).animationName), 'dropdown-in');
    assert.equal(await dropdown.evaluate(el => getComputedStyle(el).borderRadius), '12px');
    const buttonBox = await button.boundingBox();
    const menuBox = await dropdown.boundingBox();
    assert.ok(Math.abs(menuBox.x - buttonBox.x) <= 1,
        `下拉左缘应与搜索引擎按钮对齐，实际按钮 ${buttonBox.x}，菜单 ${menuBox.x}`);
    assert.ok(menuBox.y >= buttonBox.y + buttonBox.height,
        '下拉应展开在搜索引擎按钮下方');
    assert.ok(Math.abs(menuBox.width - buttonBox.width) <= 1,
        `旧版菜单应与触发按钮等宽，实际 ${menuBox.width}`);

    assert.equal(await dropdown.locator('[role=switch]').count(),0);
    await button.click();
    await page.setViewportSize({ width: 360, height: 740 });
    await button.click();
    await dropdown.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {}))));
    assert.ok(Math.abs((await dropdown.boundingBox()).width-(await button.boundingBox()).width)<=1);
    assert.equal(await dropdown.evaluate(el => el.scrollWidth > el.clientWidth), false);
    const options = dropdown.locator('.engine-option');
    assert.ok(await options.count() >= 2, '默认至少有两个搜索引擎');
    const before = await page.locator('#engineName').innerText();
    await options.nth(1).click();
    await dropdown.waitFor({ state: 'hidden' });
    assert.notEqual(await page.locator('#engineName').innerText(), before, '选择后切换搜索引擎');

    await button.click();
    await dropdown.waitFor({ state: 'visible' });
    await button.click();
    await dropdown.waitFor({ state: 'hidden' });
    assert.equal(await button.getAttribute('aria-expanded'), 'false');
});

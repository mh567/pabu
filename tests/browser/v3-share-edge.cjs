'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PNG } = require(path.join(path.dirname(require.resolve('playwright-core/package.json')), 'lib/utilsBundle.js'));
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

function edgeContrast(image, box, focused) {
    const [left, top, width] = [box.x, box.y, box.width].map(Math.round);
    function luminance(x, y) {
        assert.ok(x >= 0 && x < image.width && y >= 0 && y < image.height);
        return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
            const c = image.data[4 * (image.width * y + x) + i] / 255;
            return sum + weight * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
        }, .05);
    }
    const values = [];
    // 避开圆角，保留原图合成背景和边缘的亚像素覆盖。
    for (let x = left + 20; x < left + width - 20; x++) {
        const outside = luminance(x, top - 7);
        values.push(Math.max(...(focused ? [-5,-4,-3,-2] : [-1,0]).map(offset => {
            const ink = luminance(x, top + offset);
            return Math.max(ink / outside, outside / ink);
        })));
    }
    return values.sort((a,b) => a - b)[values.length >> 1];
}

test('UI-SHARED-001 V3 独立与内嵌收发文本框边缘及焦点', async t => {
    const site = await installation(t);
    await site.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const failures = [];
    for (const route of ['/share','/']) {
        const context = await browser.newContext({ serviceWorkers:'block' });
        const page = await context.newPage();
        assert.equal(page.url(), 'about:blank');
        assert.equal(context.pages().length, 1);
        await page.goto(site.base + route);
        if (route === '/') await page.locator('#v3Home .shareAction').click();
        const field = page.locator('.share-desk textarea:visible');
        for (const colorScheme of ['light','dark']) {
            await page.emulateMedia({ colorScheme });
            for (const [width,height] of [[320,568],[390,844],[768,1024],[1440,900]]) {
                await page.setViewportSize({ width,height });
                for (const state of ['empty','long','focus']) {
                    const focused = state === 'focus';
                    await field.fill(state === 'empty' ? '' : '合成文本'.repeat(120) + 'x'.repeat(240));
                    await page.keyboard.press('Tab');
                    if (focused) await page.keyboard.press('Shift+Tab');
                    await page.evaluate(() => document.fonts.ready);
                    await page.waitForTimeout(400);
                    const id = [route === '/' ? 'embed' : 'stand',colorScheme,state,width].join('-');
                    const box = await field.boundingBox();
                    const image = PNG.sync.read(await page.screenshot({path:path.join(process.env.PABU_EVIDENCE,id+'.png')}));
                    const ratio = edgeContrast(image,box,focused);
                    const info = await field.evaluate(e => [getComputedStyle(e).colorScheme.split(' ')[0],
                        e === document.activeElement, document.documentElement.scrollWidth <= innerWidth]);
                    await field.fill('');
                    assert.deepEqual(info,[colorScheme,focused,true],id);
                    console.log(id,ratio);
                    if (!(ratio >= 3)) failures.push(id);
                }
            }
        }
        assert.equal(context.pages().length,1);
        assert.equal(page.frames().length,1);
        await context.close();
    }
    assert.deepEqual(failures,[]);
});

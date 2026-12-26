'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('../helpers/installation');
const { chromium } = require('../helpers/browser-host.cjs');

for (const [width, height, touch] of [[390,844,true],[1440,900,false],[1440,900,true]]) {
    test('086 内嵌取件返回命中区 ' + width + (touch ? ' 触控' : ' 鼠标'), async t => {
        assert.equal(process.env.PABU_BROWSER_ISOLATED, '1');
        const site = await installation(t);
        await site.start();
        const browser = await chromium.launch();
        t.after(() => browser.close());
        const context = await browser.newContext({
            viewport: { width, height }, hasTouch: touch, isMobile: width < 600,
            serviceWorkers: 'block', reducedMotion: 'reduce', deviceScaleFactor: 1
        });
        await context.route('**/*', route => new URL(route.request().url()).origin === site.base
            ? route.continue() : route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        await page.goto(site.base + '/v3/');
        await page.locator('#v3Home .screen').waitFor();
        for (const style of ['classic','prism','liquid']) {
            for (const kind of ['word','link']) {
                await page.evaluate(({ style, kind }) => {
                    sessionStorage.setItem('pabu-appearance', JSON.stringify({ style, mode: 'light' }));
                    const id = 'a'.repeat(26);
                    return app.openShareWorkspace('receive', kind === 'word'
                        ? { kind, code: 'demo-000' }
                        : { kind, id, href: location.origin + '/p/' + id });
                }, { style, kind });
                const button = page.frameLocator('iframe[data-receipt]').locator('[data-receipt-home]');
                await button.scrollIntoViewIfNeeded();
                const box = await button.evaluate(el => {
                    const r = el.getBoundingClientRect();
                    return {
                        style: document.documentElement.dataset.themeStyle, width: r.width, height: r.height,
                        narrow: innerWidth <= 600, coarse: matchMedia('(pointer: coarse)').matches,
                        hit: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
                    };
                });
                assert.equal(box.style, style);
                assert.equal(box.coarse, touch);
                const min = box.narrow || box.coarse ? 44 : 24;
                assert.ok(box.hit && box.width >= min && box.height >= min, JSON.stringify({ kind, box }));
                if (touch) await button.tap();
                else await button.click();
                await page.locator('iframe[data-receipt]').waitFor({ state: 'detached' });
                assert.equal(page.url(), site.base + '/v3/');
            }
        }
    });
}

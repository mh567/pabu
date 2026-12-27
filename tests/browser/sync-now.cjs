'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

async function checkHover(page, button, box, edge) {
    await page.mouse.move(5, 5);
    await page.waitForTimeout(400);
    const palette = () => button.evaluate(el => {
        const { backgroundColor, color, boxShadow } = getComputedStyle(el);
        return { backgroundColor, color, boxShadow };
    });
    const normal = await palette();
    const x = box.x + box.width / 2;
    const y = box.y + (edge ? box.height - 0.5 : box.height / 2);
    await page.mouse.move(x, y);
    await page.waitForTimeout(400);
    const frames = await button.evaluate(async el => {
        const samples = [];
        for (let i = 0; i < 40; i++) {
            await new Promise(requestAnimationFrame);
            const { x, y, width, height } = el.getBoundingClientRect();
            samples.push({ x, y, width, height, hover: el.matches(':hover') });
        }
        return samples;
    });
    const changes = frames.slice(1).filter((f, i) => f.hover !== frames[i].hover).length;
    console.log({ edge, changes, positions: [...new Set(frames.map(f => f.y))] });
    for (const frame of frames) assert.deepEqual(frame, { ...box, hover: true });
    const hover = await palette();
    assert.equal(hover.color, normal.color);
    assert.equal(hover.backgroundColor, normal.backgroundColor);
    assert.notEqual(hover.boxShadow, normal.boxShadow);
    await page.mouse.down();
    try {
        await page.waitForTimeout(220);
        assert.deepEqual(await button.boundingBox(), box);
        assert.notEqual((await palette()).boxShadow, hover.boxShadow);
    } finally {
        await page.mouse.up();
    }
}

// 仅拦住本次手动同步的读取，使忙态可观测。放行后仍由回环服务响应。
async function manual(page, button, action) {
    const methods = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const url = '**/api/sync/config';
    const hold = async route => {
        methods.push(route.request().method());
        await gate;
        await route.continue();
    };
    await page.route(url, hold);
    try {
        await Promise.all([
            page.waitForRequest(url),
            action()
        ]);
        await page.locator('#syncNow:disabled[aria-busy=true] .sync-spinner').waitFor();
        assert.match(await button.innerText(), /同步中/);
        const busy = await button.boundingBox();
        const x = busy.x + busy.width / 2, y = busy.y + busy.height / 2;
        if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
            await page.touchscreen.tap(x, y);
        } else {
            await page.mouse.click(x, y);
        }
        await page.waitForFunction(() => app.syncBusy);
    } finally {
        release();
        await page.waitForFunction(() => !app.syncBusy && !app.syncChecking && !app.syncUploadInFlight);
        await page.unroute(url, hold);
    }
    assert.deepEqual(methods, ['GET']);
    await page.locator('#syncNow:enabled[aria-busy=false]').waitFor();
    assert.ok(await page.evaluate(() => !app.syncError && app.syncStatus === 'synced'));
    assert.equal(await page.locator('#syncDialog .sync-error:visible').count(), 0);
}

for (const [width, height, touch, reducedMotion] of [
    [1440, 900, false, 'no-preference'], [768, 1024, false, 'reduce'],
    [390, 844, true, 'no-preference'], [320, 568, true, 'reduce']
]) test('052 新版立即同步 ' + width, async t => {
    const site = await installation(t);
    const password = crypto.randomUUID() + 'Ta7!';
    fs.writeFileSync(site.dir + '/.admin-password.json', JSON.stringify({ passwordHash: await bcrypt.hash(password, 4) }));
    await site.start();
    const login = await site.request('/api/verify-password', { password, body: {} });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const invite = await site.request('/api/admin/sync-invites', { cookie, body: {} });
    const { code } = (await invite.json()).invite;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion,
        hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const hit = selector => touch ? page.tap(selector) : page.click(selector);
    const idle = async () => {
        await page.waitForFunction(() => !app.syncRestoring && !app.syncBusy && !app.syncChecking &&
            !app.syncUploadInFlight && !app.localPending);
        await page.waitForLoadState('networkidle');
        await context.checkIdle();
    };
    await page.goto(site.base + '/');
    await page.locator('#v3Home .screen').waitFor();
    await idle();
    try {
        await hit('#v3Home [aria-label^="多端同步"]');
        await hit('#v3Home [data-return-key="new-sync"]');
        await hit('#v3Home dialog[open] button.primary');
        const phrase = crypto.randomUUID() + 'X1!';
        for (const input of ['#syncPassphrase', '#syncPassphraseConfirm']) await page.fill(input, phrase);
        await hit('#syncCheck');
        await page.fill('#syncInvite', code);
        await hit('#syncCreate');
        const button = page.locator('#syncNow');
        await page.locator('#syncNow:enabled').waitFor();
        await idle();
        if (!touch) await page.mouse.move(5, 5);
        await button.scrollIntoViewIfNeeded();
        const box = await button.boundingBox();
        console.log({ width, height, touch, reducedMotion, box });
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height);
        assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), touch);
        assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), reducedMotion === 'reduce');
        if (touch) {
            await manual(page, button, () => button.tap());
        } else {
            for (const edge of [true, false]) {
                await manual(page, button, () => checkHover(page, button, box, edge));
            }
            await page.mouse.move(5, 5);
            await button.focus();
            await page.keyboard.press('Shift+Tab');
            await page.keyboard.press('Tab');
            assert.ok(await button.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
            await manual(page, button, () => page.keyboard.press('Enter'));
        }
    } finally {
        await idle();
        for (const input of ['#syncPassphrase', '#syncPassphraseConfirm', '#syncInvite']) {
            if (await page.locator(input).isVisible()) await page.fill(input, '');
        }
        if (await page.locator('#syncClose').isVisible()) await hit('#syncClose');
        if (await page.locator('#v3Home dialog[open]').isVisible()) await page.keyboard.press('Escape');
        await page.locator('#syncDialog').waitFor({ state: 'detached' });
        await idle();
    }
});

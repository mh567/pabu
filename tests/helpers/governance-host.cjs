'use strict';
// 在测试文件注册前预加载。只有适配器能归还租出的上下文。
if (process.env.NODE_TEST_CONTEXT) {
    const { after } = require('node:test');
    const assert = require('node:assert/strict');
    const { chromium } = require('./browser-host.cjs');
    const outstanding = new Set();
    let browser, issued = 0, returned = 0;
    globalThis.pabuGovernancePages = async (_, { count }) => {
        browser ??= await chromium.launch();
        const pages = [];
        for (let i = 0; i < count; i++) {
            const context = await browser.newContext();
            outstanding.add(context);
            issued++;
            context.once('close', () => {
                outstanding.delete(context);
                returned++;
            });
            pages.push(await context.newPage());
        }
        return pages;
    };
    after(async () => {
        console.log('治理上下文', { issued, returned });
        assert.equal(outstanding.size, 0, '保留未归还的治理上下文');
        await browser?.close();
    });
}

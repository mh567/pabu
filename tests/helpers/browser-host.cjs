'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const args = [
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-default-apps', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-breakpad', '--disable-domain-reliability', '--disable-features=MediaRouter,OptimizationHints',
    '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
];

function options() {
    assert.equal(process.env.PABU_BROWSER_ISOLATED, '1', '需要授权的临时回环浏览器环境');
    return { channel: 'chrome', headless: true, args };
}

// 只观察。业务草稿由产生它的用例显式处理。
function occupied() {
    const a = window.app;
    return !a || !!(a.configDirty || a.pendingNavigation || a.originalSiteDraft || a.siteConflict ||
        a.syncPolicyDraft || a.policyUnconfirmed || a.adminPreferences?.dirty || a.adminPreferences?.saving ||
        a.hasPasteDraft?.() || a.localSettingsChanged?.() || a.localError || a.transferActive ||
        a.localPending || a.localSettingsSaving || a.syncBusy || a.syncUploadInFlight || a.syncBulkBusy ||
        a.configSaving || a.navigationSaving || a.policySaving || a.themeStyleSaving || a.resettingSpaces?.size ||
        a.workspace?.querySelector('textarea')?.value || a.syncDialogEl ||
        document.querySelector('#searchInput')?.value || document.querySelector('.ui-dialog-overlay input,.ui-dialog-overlay textarea'));
}

function protect(context) {
    const pending = new Set();
    const errors = new Set();
    context.on('request', request => {
        const url = new URL(request.url());
        if (/^https?:$/.test(url.protocol) && url.hostname !== '127.0.0.1') errors.add('外部请求');
        if (url.pathname.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method())) pending.add(request);
    });
    context.on('requestfinished', request => pending.delete(request));
    context.on('requestfailed', request => {
        if (!['GET', 'HEAD'].includes(request.method())) errors.add('写入结果未知');
        pending.delete(request);
    });
    async function checkIdle() {
        // 等待已完成的响应交付事件。超时保持保护。
        for (let i = 0; pending.size && i < 40; i++) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (pending.size || errors.size) throw Error('请求或异常待核对，保留现场 ' + [...errors].join(' '));
    }
    context.checkIdle = checkIdle;
    async function check(page) {
        await checkIdle();
        if (page.url() === 'about:blank') return;
        assert.match(page.url(), /^http:\/\/127\.0\.0\.1:\d+\//);
        if (await page.evaluate(occupied)) throw Error('输入、草稿或任务未结，保留现场');
        await checkIdle();
    }
    function attach(page) {
        page.on('pageerror', () => errors.add('页面异常'));
        page.on('dialog', async dialog => {
            errors.add('原生对话框');
            await dialog.dismiss();
        });
        for (const key of ['goto','reload']) {
            const navigate = page[key].bind(page);
            page[key] = async (...params) => {
                if (key === 'goto') assert.match(params[0], /^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/);
                await check(page);
                return navigate(...params);
            };
        }
    }
    context.on('page', attach);
    context.pages().forEach(attach);
    const close = context.close.bind(context);
    context.close = async () => {
        const pages = [...context.pages()];
        for (const page of pages) await check(page);
        await checkIdle();
        const now = context.pages();
        if (now.length !== pages.length || pages.some((p,i) => now[i] !== p)) throw Error('页面集合变化，保留现场');
        await close();
    };
    return context;
}

async function release(contexts, close) {
    const results = await Promise.allSettled(contexts.map(c => c.close()));
    const failures = results.filter(r => r.status === 'rejected');
    if (failures.length) {
        const causes = failures.map(r => r.reason);
        throw new AggregateError(causes, '未安全回收，保留现场 ' + causes.map(e => e.message).join(' '));
    }
    await close();
}

const chromium = {
    async launch({ classicScrollbars = false } = {}) {
        const launchOptions = options();
        if (classicScrollbars) {
            launchOptions.ignoreDefaultArgs = ['--hide-scrollbars'];
            launchOptions.args = [...launchOptions.args, '--disable-overlay-scrollbar'];
        }
        const browser = await require('playwright').chromium.launch(launchOptions);
        return {
            async newContext(opts) { return protect(await browser.newContext(opts)); },
            close: () => release(browser.contexts(), async () => {
                assert.equal(browser.contexts().length, 0);
                await browser.close();
            })
        };
    },
    async launchPersistentContext(dir) {
        assert.equal(path.dirname(dir), process.env.TMPDIR);
        return protect(await require('playwright').chromium.launchPersistentContext(dir, options()));
    }
};
module.exports = { chromium, protect, release, isolatedOptions: options };

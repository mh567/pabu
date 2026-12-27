'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../helpers/browser-host.cjs');
const { installation } = require('../helpers/installation');

function navigation(themeStyle) {
    return {
        theme: 'light', themeStyle, showBookmarkIcons: false, searchEngine: 'g',
        searchEngines: [{ id: 'g', name: 'Local', url: 'https://example.test/?q=' }],
        categories: Array.from({ length: 10 }, (_, i) => ({
            id: 'c' + i, name: '分组 ' + i,
            bookmarks: Array.from({ length: 200 }, (_, j) => {
                const x = i * 200 + j;
                return { id: 'b' + x, title: '书签 ' + (x % 3 ? 'blue' : 'red') + ' ' + x, url: 'https://example.test/item/' + x };
            })
        }))
    };
}

for (const theme of ['classic', 'prism']) {
    test('browser: 分组末项焦点与完整布局 ' + theme, async t => {
        const site = await installation(t);
        fs.writeFileSync(path.join(site.dir, 'config.json'), JSON.stringify(navigation(theme)));
        await site.start();
        const browser = await chromium.launch();
        t.after(() => browser.close());
        const context = await browser.newContext({
            viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'zh-CN'
        });
        const page = await context.newPage();
        for (const phase of ['cold', 'warm']) {
            await t.test(phase, async () => {
                if (phase === 'cold') await page.goto(site.base + '/classic/');
                else await page.reload();
                await page.waitForFunction(style => document.documentElement.dataset.themeStyle === style &&
                    document.querySelectorAll('a.bookmark').length === 2000, 'classic');
                await page.evaluate(() => document.fonts.ready.then(() => true));
                await page.waitForTimeout(500);
                const result = await page.evaluate(async () => {
                    const groups = [...document.querySelectorAll('.bookmarks')];
                    const last = groups.at(-1).lastElementChild;
                    const before = groups.map(g => g.offsetHeight);
                    last.focus();
                    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                    const rect = last.getBoundingClientRect();
                    return {
                        policy: getComputedStyle(groups.at(-1)).contentVisibility, before,
                        after: groups.map(g => g.offsetHeight), n: document.querySelectorAll('a.bookmark').length,
                        focused: document.activeElement === last, visible: rect.top >= 0 && rect.bottom <= innerHeight
                    };
                });
                console.log('layout', JSON.stringify({ theme, phase, ...result }));
                const heights = Array(10).fill(1242);
                assert.deepEqual(result, { policy: 'auto', before: heights, after: heights, n: 2000, focused: true, visible: true });
                await page.evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
                if (phase === 'cold') {
                    await page.evaluate(() => {
                        navigator.serviceWorker.ready.then(reg => { window.layoutWorkerReady = !!reg.active; });
                    });
                    await page.waitForFunction(() => window.layoutWorkerReady, null, { timeout: 10000 });
                } else {
                    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), true);
                }
            });
        }
    });
}

const widths = [320, 335, 355, 356, 360, 560, 561, 768, 769, 980, 1280, 1440];

async function resizeHome(page, width) {
    await page.setViewportSize({ width, height: 900 });
    // 等待滚动条占位和输入框内边距过渡都结束，再比较两个引擎的静态宽度。
    await page.waitForFunction(expected => {
        const host = document.querySelector('#v3Home');
        const query = host?.shadowRoot?.querySelector('.query');
        if (innerWidth !== expected || !query) return false;
        const gutter = innerWidth - document.documentElement.clientWidth;
        if (host.style.maxWidth !== (innerWidth - gutter) + 'px') return false;
        return !query.getAnimations({ subtree: true }).some(animation =>
            animation.effect?.getComputedTiming().endTime < Infinity &&
            (animation.pending || animation.playState === 'running'));
    }, width, { timeout: 3000 });
}

async function liquidPage(t) {
    const site = await installation(t);
    const config = navigation('liquid');
    config.categories.forEach(c => { c.bookmarks = c.bookmarks.slice(0, 20); });
    config.searchEngines.push(
        { id: 'duck', name: 'DuckDuckGo', url: site.base + '/duck?q=' },
        { id: 'long', name: 'VeryLongSearchEngineName', url: site.base + '/long?q=' }
    );
    fs.writeFileSync(path.join(site.dir, 'config.json'), JSON.stringify(config));
    await site.start();
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ locale: 'zh-CN' });
    const page = await context.newPage();
    await page.goto(site.base+'/');
    await page.waitForSelector('#v3Home .rail');
    await page.evaluate(() => document.fonts.ready.then(() => true));
    return page;
}

test('browser: PAB10 分类与结果间距', async t => {
    const page = await liquidPage(t);
    await page.fill('#v3Home .find input', 'red');
    // 新版只在下拉层展示搜索结果，网格仍显示当前分类的全部书签。
    await page.locator('#v3Home [data-search-results] [role=option]').filter({hasText:'书签 red'}).first().waitFor();
    const samples = [];
    for (const width of widths) {
        await resizeHome(page, width);
        samples.push(await page.evaluate(() => {
            const root=document.querySelector('#v3Home').shadowRoot;
            const box = s => root.querySelector(s).getBoundingClientRect();
            const status = box('.rail');
            const links = [...root.querySelectorAll('a.site')].filter(a => a.offsetWidth);
            return {
                width: innerWidth, group: root.querySelector('.rail [aria-checked=true]').textContent.trim(),
                count: links.length, matches: links.filter(a=>a.textContent.includes('书签 red')).length,
                railHeight: status.height,
                tools: box('.rail').top - box('.query').bottom,
                items: Math.min(...links.map(a => a.getBoundingClientRect().top)) - status.bottom
            };
        }));
    }
    await page.press('#v3Home .find input', 'Escape');
    console.log('directory', JSON.stringify(samples));
    for (const row of samples) {
        assert.equal(row.group, '全部');
        assert.equal(row.count, 200);
        assert.equal(row.matches, 67);
        assert.ok(row.railHeight >= 44);
        for (const key of ['tools', 'items']) assert.ok(row[key] >= 8, row.width + ' ' + key);
    }
});

test('browser: PAB11 临时引擎名称与输入空间', async t => {
    const page = await liquidPage(t);
    await page.click('#v3Home .engine');
    await page.click('#v3Home .engineOptions [role=switch]');
    const samples = [];
    for (const id of ['duck', 'long']) {
        if (!await page.isVisible('#v3Home .picker')) await page.click('#v3Home .engine');
        await page.locator('#v3Home .engineList button').nth(id==='duck'?1:2).click();
        for (const width of widths) {
            await resizeHome(page, width);
            samples.push(await page.evaluate(() => {
                const root=document.querySelector('#v3Home').shadowRoot;
                const name = root.querySelector('.engine span');
                const button = root.querySelector('.engine');
                const b = button.getBoundingClientRect(), r = name.getBoundingClientRect();
                const input = root.querySelector('.find input').getBoundingClientRect();
                return {
                    width: innerWidth, name: name.firstChild.textContent, title: button.title, aria: button.ariaLabel,
                    badge: name.querySelector('small')?.textContent, overflow: getComputedStyle(name).textOverflow,
                    clip: name.scrollWidth - name.clientWidth, input: input.width,
                    fits: b.left >= 0 && input.right <= innerWidth && r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom &&
                        name.scrollHeight <= name.clientHeight && b.right <= input.left && document.documentElement.scrollWidth <= innerWidth
                };
            }));
        }
    }
    console.log('engine', JSON.stringify(samples));
    for (const [i, row] of samples.entries()) {
        const duck = i < widths.length;
        assert.equal(row.width, widths[i % widths.length]);
        assert.equal(row.name, duck ? 'DuckDuckGo' : 'VeryLongSearchEngineName');
        assert.ok(row.fits && row.input >= 120, String(row.width));
        assert.ok(row.title.includes(row.name) && row.aria.includes(row.name));
        assert.match(row.badge, /仅下次/);
        if (duck) assert.equal(row.clip, 0, String(row.width));
        else {
            assert.equal(row.overflow, 'ellipsis');
            assert.ok(row.clip > 0);
            assert.equal(row.input, samples[i - widths.length].input);
        }
    }
});

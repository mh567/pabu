'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const schema = require('../public/navigation-schema');
const config = { theme: 'auto', showBookmarkIcons: true, searchEngine: 'one', searchEngines: [{ id: 'one', name: 'Search', url: 'https://example.com/?q=' }], categories: [] };

test('themes: retired styles are absent from both editions', () => {
    assert.deepEqual(Object.keys(schema.THEMES), ['classic', 'liquid']);
    for (const name of ['themes.css', 'styles.css', 'v3/ui.css', 'v3/home.css', 'v3/surfaces.css', 'v3/home.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../public', name), 'utf8'), /prism|棱镜/i);
    }
});

test('themes: legacy configuration stays valid; registered styles survive public projection', () => {
    assert.deepEqual(schema.validate(structuredClone(config)), config);
    for (const themeStyle of Object.keys(schema.THEMES)) {
        const value = { ...config, themeStyle };
        assert.deepEqual(schema.validate(schema.publicConfig(value)), value);
    }
    assert.throws(() => schema.validate({ ...config, themeStyle: 'prism' }), /主题/);
    assert.throws(() => schema.validate({ ...config, themeStyle: 'unknown' }), /主题/);
    assert.throws(() => schema.validate({ ...config, themeStyle: { id: 'prism' } }), /主题/);
});

test('themes: liquid follows system by default and preserves explicit preferences', () => {
    for (const theme of [undefined, 'invalid', 'auto', 'light', 'dark']) {
        const mode = ['light', 'dark'].includes(theme) ? theme : 'auto';
        assert.deepEqual(schema.appearance({ themeStyle: 'liquid', theme }), { style: 'liquid', mode });
    }
});

test('themes: legacy fallback preserves the saved classic mode', () => {
    assert.deepEqual(schema.appearance({ ...config, themeStyle: 'prism' }), { style: 'classic', mode: 'auto' });
    assert.deepEqual(schema.appearance(config), { style: 'classic', mode: 'auto' });
    assert.deepEqual(schema.appearance({ ...config, themeStyle: 'classic', theme: 'light' }), { style: 'classic', mode: 'light' });
});

for (const [style, mode] of [['classic', 'dark'], ['liquid', 'dark']]) {
    test(`themes: ${style} persists through real HTTP writes and restart`, async t => {
        const fs = require('node:fs');
        const path = require('node:path');
        const bcrypt = require('bcrypt');
        const { installation } = require('./helpers/installation');
        const app = await installation(t);
        fs.writeFileSync(path.join(app.dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('StrongPass123!', 4) }));
        await app.start();
        const login = await app.request('/api/verify-password', { password: 'StrongPass123!', body: {} });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const site = await (await app.request('/api/admin/navigation', { cookie })).json();
        assert.equal(site.config.themeStyle, 'liquid');
        const savedMode = 'dark';
        const themed = { ...site.config, themeStyle: style, theme: savedMode };
        assert.equal((await app.request('/api/admin/navigation', { cookie, body: { config: themed, revision: site.revision, operationId: 'theme-site' } })).status, 200);
        assert.equal((await (await app.request('/api/config')).json()).themeStyle, style);
        assert.equal((await (await app.request('/api/config')).json()).theme, savedMode);
        await app.stop();
        await app.start();
        assert.equal((await (await app.request('/api/config')).json()).themeStyle, style);
        const persisted = await (await app.request('/api/admin/navigation', { cookie })).json();
        assert.equal(persisted.config.themeStyle, style);
        assert.equal(persisted.config.theme, savedMode);
        // 文本分享只接受 26 位散列 ID 页面；这里不创建内容，只校验页面主题落盘。
        const share = await (await app.request('/p/abcdefghijklmnopqrstuvwxyz')).text();
        assert.ok(share.includes(`data-theme-style="${style}" data-theme="${mode}"`));
        assert.match(share, /href="\/themes.css"/);
    });
}


for (const themeStyle of ['classic', 'prism', 'graphite']) test(`themes: ${themeStyle} installation loads classic across restarts`, async t => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { installation } = require('./helpers/installation');
    const app = await installation(t);
    fs.writeFileSync(path.join(app.dir, 'config.json'), JSON.stringify({ ...config, themeStyle, theme: 'light' }));
    await app.start();
    const first = await (await app.request('/api/config')).json();
    assert.equal(first.themeStyle, 'classic');
    assert.deepEqual(schema.appearance(first), { style: 'classic', mode: 'light' });
    await app.stop();
    await app.start();
    assert.equal((await (await app.request('/api/config')).json()).themeStyle, 'classic');
});


test('themes: file share restores registered styles with their saved mode', () => {
    const vm = require('node:vm');
    const html = fs.readFileSync(path.join(__dirname, '../public/file.html'), 'utf8');
    assert.ok(html.indexOf('src="/navigation-schema.js"') < html.indexOf('<script>'));
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    for (const [style, expected] of [['prism', undefined], ['liquid', 'light'], ['classic', 'light'], ['unknown', undefined]]) {
        const dataset = {};
        vm.runInNewContext(script, {
            NavigationSchema: schema,
            sessionStorage: { getItem: () => JSON.stringify({ style, mode: 'light' }) },
            document: { documentElement: { dataset } }
        });
        assert.equal(dataset.theme, expected);
        assert.equal(dataset.themeStyle, expected ? style : undefined);
    }
});

test('themes: liquid bundle is cached only on demand and survives offline requests', async () => {
    const vm = require('node:vm');
    const source = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
    const bundle = fs.readFileSync(path.join(__dirname, '../public/liquid-glass.js'));
    const listeners = {};
    const request = new Request('https://pabu.test/liquid-glass.js');
    let cached, online = true;
    const cache = {
        async addAll(paths) {
            for (const path of ['/liquid-glass.js',
                '/admin.js', '/bookmark-icons.js', '/rtc-transfer.js', '/lib/qrcode.js']) {
                assert.ok(!paths.includes(path), path);
            }
        },
        async match() { return new Response(fs.readFileSync(path.join(__dirname, '../public/index.html'))); },
        async put(key, response) {
            if (key.url === 'https://pabu.test/index.html') {
                assert.equal(await response.text(), fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8'));
                return;
            }
            if (key.url === 'https://pabu.test/.pabu-shell-integrity') {
                const manifest = await response.json();
                assert.equal(manifest.cache,'pabu-v844');
                assert.match(manifest.shell['/wallpaper.js'],/^sha384-/);
                assert.equal(Object.hasOwn(manifest.shell,'/liquid-glass.js'),false);
                return;
            }
            assert.equal(key, request);
            cached = response;
        }
    };
    vm.runInNewContext(source, {
        URL, Request, Response,
        self: { location: new URL(request.url), addEventListener: (name, fn) => { listeners[name] = fn; }, skipWaiting() {} },
        caches: { open: async () => cache, match: async () => cached?.clone() },
        fetch: async () => {
            if (!online) throw new Error('offline');
            return new Response(bundle);
        }
    });
    const tasks = [];
    const event = { request, waitUntil: task => tasks.push(task), respondWith: task => { event.response = task; } };
    listeners.install(event);
    await Promise.all(tasks);
    assert.equal(cached,undefined);
    for (online of [true, false]) {
        event.response = undefined;
        listeners.fetch(event);
        assert.deepEqual(Buffer.from(await (await event.response).arrayBuffer()), bundle);
        await Promise.all(tasks);
    }
});

for (const themeStyle of ['prism', 'graphite']) test(`themes: migrate ${themeStyle} to classic`, () => {
    const legacy = { ...config, themeStyle };
    assert.equal(schema.normalizeLegacy(legacy).themeStyle, 'classic');
    assert.doesNotThrow(() => schema.validate(legacy));
    assert.equal(schema.normalizeLegacy({ ...config, themeStyle: 'classic' }).themeStyle, 'classic');
});

test('import: sync recovery envelope is accepted by importLocalNavigation', () => {
    const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
    const localNav = fs.readFileSync(path.join(__dirname, '../public/local-navigation.js'), 'utf8');
    assert.match(appSource, /\['schemaVersion', 'config', 'direction', 'savedAt', 'modules'\]/);
    assert.match(localNav, /normalizeLegacy/);
});

test('V3 网格图标去底板，保留图片和首字回退，目录不受影响', () => {
    const css = fs.readFileSync(path.join(__dirname, '../public/v3/surfaces.css'), 'utf8');
    const grid = '.screen main > section > .site > .logo';
    const rule = suffix => css.split(grid + suffix + ' {')[1]?.split('}')[0] || '';
    assert.match(rule(''), /background: transparent/);
    assert.match(rule(''), /box-shadow: none/);
    assert.match(rule(' > img'), /width: 76%/);
    assert.match(rule(' > .bookmark-icon-fallback'), /border-radius: 50%/);
});

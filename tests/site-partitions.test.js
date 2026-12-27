'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const schema = require('../public/navigation-schema');
const read = name => fs.readFileSync('public/' + name, 'utf8');
const base = () => ({
    theme: 'auto', themeStyle: 'classic', showBookmarkIcons: false, searchEngine: 'g',
    searchEngines: [{ id: 'g', name: 'Test', url: 'https://search.test/?q=' }],
    categories: [{ id: 'c', name: '基础', bookmarks: [{ id: 'b', title: '初始', url: 'https://item.test/' }] }]
});

function fixture(fetch, tabs = []) {
    const nodes = new Map();
    const $ = id => nodes.get(id) || null;
    const document = { readyState: 'loading', addEventListener() {}, querySelector: $, querySelectorAll: () => [] };
    const storage = new Map();
    const sessionStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) };
    const window = { NavigationSchema: schema, addEventListener() {} };
    const ctx = vm.createContext({ fetch, URL, location:{}, window, document, requestAnimationFrame: fn => fn(), sessionStorage, crypto, structuredClone, TextEncoder, AbortController, AbortSignal, clearTimeout, console });
    vm.runInContext(read('app.js').replace('    let app;', '    window.test = { App, API }; let app;'), ctx);
    vm.runInContext(read('admin.js'), ctx);
    const { App, API } = window.test;
    Object.defineProperties(App.prototype, Object.getOwnPropertyDescriptors(window.createAdminMethods({ $, $$: selector => selector === '.admin-tab' ? tabs : [], API, uid: () => 'new-link' })));
    const posts = [];
    if (!fetch) API.post = async (route, body) => { posts.push(structuredClone(body)); return { success: true, revision: body.revision + 1 }; };
    const app = Object.assign(Object.create(App.prototype), {
        authenticated: true, adminPage: true, siteLoaded: true, navigationRevision: 1, privateEpoch: 1,
        configSnapshot: JSON.stringify(base()), siteConfig: base(), adminTab: 'site', config: { personal: true },
        showToast() {}, applyTheme() {}
    });
    window.app = app;
    return { app, nodes, posts, API, storage, ctx };
}

test('分区独立提交，服务端确认后保留另一区，未改动不发版', async () => {
    for (const first of ['site', 'settings']) {
        const { app, posts } = fixture();
        app.adminTab = first;
        app.siteConfig.categories[0].name = '新的';
        app.siteConfig.searchEngines[0].name = '引擎';
        app.markConfigDirty();
        await app.saveSiteNavigation();
        const expected = base();
        if (first === 'site') expected.categories[0].name = '新的';
        else expected.searchEngines[0].name = '引擎';
        assert.deepEqual(posts[0].config, expected);
        assert.equal(app.configDirty, true);
        await app.saveSiteNavigation();
        assert.equal(posts.length, 1);
        app.adminTab = first === 'site' ? 'settings' : 'site';
        await app.saveSiteNavigation();
        assert.equal(posts[1].revision, 2);
        assert.equal(posts[1].config.categories[0].name, '新的');
        assert.equal(posts[1].config.searchEngines[0].name, '引擎');
        assert.equal(app.configDirty, false);
        assert.deepEqual(app.config, { personal: true });
    }
});

test('409 重读基线并阻止覆盖，明确处理各区草稿后再发布', async () => {
    const { app, API, posts } = fixture();
    app.siteConfig.categories[0].name = '本地';
    app.siteConfig.theme = 'dark';
    const remote = base();
    remote.categories[0].name = '远端';
    remote.searchEngines[0].name = '远端引擎';
    let reads = 0;
    const post = API.post;
    API.get = async () => { reads++; return { revision: 4, config: remote }; };
    API.post = async () => { throw Object.assign(new Error('冲突'), { status: 409 }); };
    await app.saveSiteNavigation().catch(() => {});
    assert.equal(reads, 1);
    assert.equal(app.pendingNavigation, null);
    assert.equal(app.siteConfig.categories[0].name, '本地');
    API.post = post;
    assert.equal((await app.saveSiteNavigation()).success, false);
    assert.equal(posts.length, 0);
    app.resolveSiteConflict('site', 'keep');
    assert.equal(app.navigationRevision, 1);
    app.resolveSiteConflict('settings', 'remote');
    assert.equal(app.navigationRevision, 4);
    assert.equal(app.siteConfig.theme, 'auto');
    assert.equal(posts.length, 0);
    await app.saveSiteNavigation();
    assert.equal(posts[0].revision, 4);
    assert.equal(posts[0].config.categories[0].name, '本地');
    assert.equal(posts[0].config.searchEngines[0].name, '远端引擎');
});

test('网络结果未知时复用同一请求，其他草稿不能挤掉待确认请求', async () => {
    const { app, API, posts } = fixture();
    app.siteConfig.theme = 'dark';
    app.siteConfig.categories[0].name = '修改';
    const post = API.post;
    API.post = async () => { throw new Error('断网'); };
    await assert.rejects(app.saveSiteNavigation(), /断网/);
    const id = app.pendingNavigation.body.operationId;
    API.post = post;
    app.adminTab = 'settings';
    assert.equal((await app.saveSiteNavigation()).success, false);
    app.adminTab = 'site';
    await app.saveSiteNavigation();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].operationId, id);
});

test('分类改名只记一次，移动与字段修改合并，空分类和共有项顺序独立计数', () => {
    const { app } = fixture();
    const before = base(), after = base();
    after.categories[0].name = '改名';
    assert.equal(app.sitePublishSummary(before, after).changed, 0);
    assert.deepEqual(Array.from(app.siteDifferences(before, after), row => row.id), ['c']);
    after.categories.push({ id: 'empty', name: '空', bookmarks: [] });
    const moved = after.categories[0].bookmarks.pop();
    moved.url = 'https://other.test/';
    after.categories[1].bookmarks.push(moved);
    const rows = app.siteDifferences(before, after);
    assert.equal(rows.length, 3);
    assert.match(rows.find(row => row.id === 'b').label, /地址.*分类|分类.*地址/);
    assert.equal(app.siteDifferences(after, structuredClone(after)).length, 0);
    after.categories.reverse();
    assert.equal(app.siteDifferences(before, after).length, 3);
    const changed = structuredClone(after);
    changed.searchEngines[0].url = 'https://changed.test/';
    changed.themeStyle = 'liquid';
    assert.equal(app.siteDifferences(after, changed).length, 2);
});

test('发布确认只预览当前分区，草稿或基线改变须重新确认', async () => {
    const { app, posts, nodes } = fixture();
    nodes.set('#saveBtn', {});
    nodes.set('#modalBody', {});
    app.siteConfig.categories[0].name = '确认前';
    app.siteConfig.theme = 'dark';
    app.markConfigDirty();
    let shown;
    app.showUiDialog = async options => {
        shown = options;
        app.siteConfig.categories[0].name = '确认后';
        return true;
    };
    await app.save();
    assert.equal(posts.length, 0);
    assert.equal(shown.preview.theme, 'auto');
    assert.equal(shown.preview.categories[0].name, '确认前');
    assert.match(shown.message, /基础.*确认前/);
});

test('系统设置独立保存、放弃和脏状态，编辑区挂载分区、默认引擎与冲突操作', () => {
    const { app, nodes } = fixture();
    nodes.set('#saveBtn', {});
    nodes.set('#configSaveStatus', { dataset: {} });
    app.siteConfig.categories[0].name = '草稿';
    app.markConfigDirty();
    app.selectAdminTab('settings');
    assert.equal(nodes.get('#saveBtn').disabled, true);
    app.siteConfig.theme = 'dark';
    app.markConfigDirty();
    assert.equal(nodes.get('#saveBtn').disabled, false);
    app.discardSiteSection('settings');
    assert.equal(app.siteConfig.theme, 'auto');
    assert.equal(app.siteConfig.categories[0].name, '草稿');
    assert.equal(app.configDirty, true);
    const markup = app.renderAdminPanel.toString();
    for (const id of ['adminTabSettings','adminPanelSettings','siteDiscard','settingsDiscard','siteConflict','siteIconsToggle']) {
        assert.ok(markup.includes('id="' + id + '"'), id);
    }
    app.selectAdminTab('account');
    assert.equal(nodes.get('#saveBtn').hidden, true);
});

test('系统设置的非法引擎不能阻断导航区正常确认和发布', async () => {
    const { app, nodes, posts } = fixture();
    nodes.set('#saveBtn', {}); nodes.set('#modalBody', {});
    app.siteConfig.categories[0].name = '新导航';
    app.siteConfig.searchEngines[0].url = 'https://';
    app.adminTab = 'settings';
    app.markConfigDirty();
    let prompts = 0;
    app.showUiDialog = async () => { prompts++; return true; };
    await app.save();
    assert.equal(prompts, 0);
    app.selectAdminTab('site');
    await app.save();
    assert.equal(posts[0].config.searchEngines[0].url, base().searchEngines[0].url);
    assert.equal(app.sectionDirty('settings'), true);
    assert.equal(nodes.get('#saveBtn').disabled, true);
});

test('列表与画布共用原生编辑宿主，预览使用独立只读表面及当前分区的引擎和外观', () => {
    const { app, nodes } = fixture();
    const canvas = { dataset: {} };
    nodes.set('#siteCanvas', canvas);
    const original = app.siteConfig;
    app.setSiteView('list');
    assert.equal(canvas.dataset.view, 'list');
    app.setSiteView('canvas');
    assert.equal(canvas.dataset.view, 'canvas');
    assert.equal(app.siteConfig, original);
    app.siteConfig.searchEngines[0].name = '未发布引擎';
    app.siteConfig.categories.push({ id: 'empty', name: '空分类', bookmarks: [] });
    let surface;
    app.renderGrid = s => { surface = s; };
    app.renderSiteHeader = (header, config) => { header.name = config.searchEngines[0].name; };
    const parts = { '.grid': { querySelectorAll: () => [] }, '.header': {} };
    const host = { dataset: {}, querySelector: key => parts[key] };
    app.renderSitePreview(host, app.siteCandidate('site'));
    assert.equal(parts['.header'].name, 'Test');
    assert.equal(surface.isEditing(), false);
    assert.equal(surface.getConfig().categories[1].name, '空分类');
    assert.equal(surface.getConfig().categories[0].bookmarks[0].url, 'https://item.test/');
    assert.equal(host.dataset.themeStyle, 'classic');
    assert.deepEqual(app.config, {personal:true});
});

test('发布弹层的差异和预览共用滚动区域，确认操作独立，窄屏分区可换行', () => {
    const css = read('admin.css');
    assert.match(read('app.js'), /site-preview-scroll/);
    assert.match(css, /\.site-preview-scroll\s*\{[^}]*overflow:\s*auto/);
    assert.match(css, /\.admin-tabs\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(read('admin.js'), /data-site-view="list"/);
});

test('站点快照只导出已发布基线，恢复保留两区原稿，取消和无效文件均零写入', async () => {
    const { app, posts } = fixture();
    app.siteConfig.categories[0].name = '原稿';
    app.siteConfig.searchEngine = '未完成的设置';
    const saved = app.siteSnapshot();
    assert.equal(saved.revision, 1);
    assert.ok(Number.isSafeInteger(saved.savedAt));
    assert.deepEqual(structuredClone(saved.config), base());
    assert.equal(JSON.stringify(saved).includes('personal'), false);
    const original = structuredClone(app.siteConfig);
    const file = data => ({ size: 400, text: async () => JSON.stringify(data) });
    const imported = structuredClone(saved);
    imported.config.categories[0].name = '恢复稿';
    imported.config.theme = 'dark';
    app.showUiDialog = async () => false;
    await app.restoreSiteSnapshot(file(imported));
    assert.deepEqual(app.siteConfig, original);
    app.showUiDialog = async () => true;
    for (const bad of [{...saved,kind:'personal'}, {...saved,revision:0}, {...saved, deviceToken:'x'},
        {...saved, config:{ ...saved.config, privacyMode:true }}]) {
        await assert.rejects(app.restoreSiteSnapshot(file(bad)));
    }
    assert.deepEqual(app.siteConfig, original);
    await app.restoreSiteSnapshot(file(imported));
    assert.equal(app.siteConfig.categories[0].name, '恢复稿');
    assert.equal(app.siteConfig.theme, 'dark');
    assert.equal(app.navigationRevision, 1);
    assert.equal(app.configSnapshot, JSON.stringify(base()));
    assert.equal(posts.length, 0);
    await assert.rejects(app.restoreSiteSnapshot(file(saved)), /原稿/);
    await app.reinstateSiteDraft();
    assert.deepEqual(structuredClone(app.siteConfig), original);
    assert.equal(posts.length, 0);
});

test('读取快照期间版本或登录状态发生变化时不覆盖新草稿', async () => {
    const { app } = fixture();
    const data = app.siteSnapshot();
    data.config.theme = 'dark';
    app.showUiDialog = async () => true;
    await assert.rejects(app.restoreSiteSnapshot({size:30, text: async () => {
        app.navigationRevision++;
        return JSON.stringify(data);
    }}), /变化/);
    assert.deepEqual(app.siteConfig, base());
});

test('退出或会话失效清空草稿、恢复缓存、待发请求、筛选和批量邀请码', async () => {
    for (const action of ['clearPrivateState','expirePrivateState']) {
        const { app, nodes, storage } = fixture();
        nodes.set('#modal', { hidden: false });
        nodes.set('#modalBody', { inert: true, replaceChildren() { this.empty = true; } });
        storage.set('pabu-pending-site', '旧请求');
        Object.assign(app, { syncInviteBatch: ['secret'], syncInvites: [{}], syncSpaces: [{}], syncUsage: {},
            syncInviteSelected: new Set(['a']), syncSpacesSelected: new Set(['b']), syncSpacesFilter: { q: 'query' },
            originalSiteDraft: base(), pendingNavigation: {}, siteConflict: {}, configSaving: true,
            navigationSaving: true, showUiDialog: async () => true, openAdmin: async () => {} });
        await app[action]();
        for (const key of ['siteConfig','originalSiteDraft','pendingNavigation','siteConflict','syncInvites','syncInviteBatch','syncSpaces','syncUsage']) {
            assert.equal(app[key], null, key);
        }
        assert.equal(app.syncSpacesFilter.q, '');
        assert.equal(app.syncSpacesSelected.size + app.syncInviteSelected.size, 0);
        assert.equal(storage.has('pabu-pending-site'), false);
        assert.equal(nodes.get('#modalBody').empty, true);
        assert.equal(nodes.get('#modalBody').inert, false);
        assert.equal(nodes.get('#modal').hidden, true);
        assert.equal(app.configSaving || app.navigationSaving, false);
        assert.deepEqual(app.config, { personal: true });
    }
});

test('新会话只读取已发布内容，禁止重放旧草稿或未确认请求', async () => {
    const { app, storage, posts, API } = fixture();
    storage.set('pabu-pending-site', JSON.stringify({body:{ config:base(), revision:1 }}));
    API.get = async () => ({ revision: 5, config: base() });
    await app.loadSiteEditor();
    assert.equal(posts.length, 0);
    assert.equal(app.navigationRevision, 5);
    assert.equal(storage.size, 0);
});

test('迟到的发布成功不能重建已清理的状态', async () => {
    const { app, API } = fixture();
    app.siteConfig.themeStyle = 'liquid';
    app.adminTab = 'settings';
    API.post = async () => {
        app.authenticated = false;
        app.privateEpoch++;
        app.resetSiteEditorState();
        return {success:true, revision:2};
    };
    await app.saveSiteNavigation().catch(() => {});
    assert.equal(app.configSnapshot, null);
    assert.equal(app.pendingNavigation, null);
});

test('后台启动不读写访客导航或启动个人同步', async () => {
    const { app } = fixture();
    const calls = [];
    Object.assign(app, {
        loadLocalNavigation: async () => calls.push('personal'), migrateConfig() {}, render() {}, bind() {},
        loadSession: async () => ({authenticated:true}), loadSyncState: () => calls.push('sync'),
        openAdminPage: () => calls.push('admin')
    });
    await app.init();
    assert.deepEqual(calls, ['admin']);
});

test('干净后台接收远端后重绑系统设置，旧会话响应不能替换新草稿', async () => {
    const { app, API } = fixture();
    app.loadSession = async () => ({ authenticated:true });
    app.siteSurface = {};
    app.renderSiteEditor = () => {};
    let bound;
    app.renderSiteControls = () => { bound = app.siteConfig; };
    API.get = async () => ({ config:base(), revision:2 });
    await app.checkAdministratorSync();
    assert.equal(bound, app.siteConfig);
    API.get = async () => { app.privateEpoch++; return {config:base(), revision:3}; };
    await app.checkAdministratorSync();
    assert.equal(app.navigationRevision, 2);
});

for (const path of ['/admin', '/admin/', '/classic/admin', '/classic/admin/']) {
    test('取消后台登录返回对应首页 '+path, async () => {
        const {ctx} = fixture();
        ctx.location.pathname = path;
        ctx.document.documentElement = {dataset:{}, classList:{add(){}}};
        ctx.document.createElement = () => ({});
        ctx.document.head = {append(){}};
        vm.runInContext(read('index.html').match(/<script>([\s\S]+?)<\/script>/)[1],ctx);
        class Startup extends ctx.window.test.App { init() {} }
        const app = new Startup();
        app.showUiDialog = async () => null;
        await app.openAdmin();
        assert.equal(ctx.location.href, path.startsWith('/classic/') ? '/classic/' : '/');
    });
}

test('管理页首屏和构造器跳过个人外观及临时引擎偏好', () => {
    const keys = [];
    const context = { window:{}, location:{pathname:'/admin'}, localStorage:{getItem:key => keys.push(key)},
        document:{readyState:'loading', addEventListener(){}, querySelector(){}, createElement:()=>({}), head:{append(){}}, documentElement:{dataset:{},classList:{add(){}}}},
        fetch:async()=>({ok:true,json:()=>({})}), console, AbortController, crypto };
    vm.runInNewContext(read('index.html').match(/<script>([\s\S]+?)<\/script>/)[1],context);
    vm.runInNewContext(read('app.js').replace('    let app;', '    App.prototype.init = () => {}; new App(); let app;'),context);
    assert.deepEqual(keys, []);
});

test('改密窗口说明当前草稿和暂存原稿的清除范围', async () => {
    const { app } = fixture();
    app.originalSiteDraft = base();
    let prompt;
    app.showUiDialog = async opts => { prompt = opts; };
    await app.changePassword();
    assert.match(prompt.message || '', /草稿.*原稿/);
});

test('静态首页预览可读取同源样式，隔离脚本并保留首页网格选择器', () => {
    const markup = read('admin.js');
    const sandbox = markup.match(/setAttribute\('sandbox', '([^']+)'/)[1].split(' ');
    assert.ok(sandbox.includes('allow-same-origin'));
    assert.ok(!sandbox.includes('allow-scripts'));
    assert.match(markup, /<main id="grid" class="grid site-preview-grid">/);
});

test('画布保持已发布外观与搜索，分类编辑仍直接写入同稿', () => {
    const { app } = fixture();
    app.siteConfig.themeStyle = 'liquid';
    app.siteConfig.searchEngine = 'pending';
    const canvas = app.siteCanvasConfig();
    assert.equal(canvas.themeStyle, 'classic');
    assert.equal(canvas.searchEngine, 'g');
    assert.equal(canvas.categories, app.siteConfig.categories);
});

test('退出需提示影响，失败保留两区及原稿，成功才清理', async () => {
    const { app, API } = fixture();
    app.originalSiteDraft = base();
    app.configDirty = true;
    let message;
    app.showUiDialog = async opts => { message = opts.message; return true; };
    API.post = async () => ({success:false});
    await app.logoutAdmin();
    assert.match(message, /草稿.*原稿/);
    assert.ok(app.originalSiteDraft && app.configDirty);
    app.adminPage = false;
    app.notifyIdentityChanged = () => {};
    API.post = async () => ({success:true});
    await app.logoutAdmin();
    assert.equal(app.authenticated, false);
    assert.equal(app.originalSiteDraft, null);
});

test('隔离 HTTP 发布两区，409 引导处理后保留远端引擎并重新确认', async t => {
    const server = await require('./helpers/installation').installation(t);
    const password = crypto.randomUUID() + 'Ab9!';
    fs.writeFileSync(server.dir + '/.admin-password.json', JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    fs.writeFileSync(server.dir + '/config.json', JSON.stringify(base()));
    await server.start();
    const route = '/api/admin/navigation';
    const login = await server.request('/api/verify-password', { password, body:{} });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { app, API, nodes } = fixture();
    API.get = async path => (await server.request(path, {cookie})).json();
    API.post = async (path, body) => {
        const response = await server.request(path, {cookie, body});
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error), {status:response.status});
        return data;
    };
    await app.loadSiteEditor();
    app.siteConfig.categories[0].name = '新导航';
    app.siteConfig.themeStyle = 'liquid';
    app.markConfigDirty();
    const current = await API.get(route);
    current.config.searchEngines[0].name = '远端';
    await API.post(route,{...current, operationId:crypto.randomUUID()});
    nodes.set('#saveBtn', {});
    nodes.set('#modalBody', {});
    app.renderSiteEditor = () => {};
    app.confirmSitePublish = async () => true;
    let notice;
    app.showToast = text => { notice = text; };
    await app.save();
    assert.equal(app.siteConflict.remote.revision,2);
    assert.match(notice, /核对/);
    assert.doesNotMatch(notice, /刷新/);
    app.resolveSiteConflict('site','keep');
    app.resolveSiteConflict('settings','remote');
    await app.save();
    const published = await API.get(route);
    assert.equal(published.config.categories[0].name,'新导航');
    assert.equal(published.config.searchEngines[0].name,'远端');
    assert.equal(published.config.themeStyle,'classic');
    app.adminTab = 'settings';
    app.siteConfig.themeStyle = 'liquid';
    app.markConfigDirty();
    await app.save();
    assert.equal((await API.get(route)).revision,4);
    const guest = await (await server.request('/api/config')).json();
    assert.deepEqual(guest,{...published.config, themeStyle:'liquid'});
});

test('夜景预览分类名可读，空分类带有明确提示', () => {
    assert.match(read('themes.css'), /#grid\.site-preview-grid \.category-title\s*\{[^}]*color:\s*#fff/);
    assert.match(read('admin.js'), /class="grid site-preview-grid"/);
    assert.match(read('themes.css'), /\.site-preview-grid \.bookmarks:empty::before/);
});

test('液态预览复用首页目录，独立文档跳过个人视图偏好、定时器和观察器', () => {
    const directory = fs.readFileSync('src/directory.ts','utf8');
    assert.match(read('admin.js'), /mountPreviewDirectory/);
    assert.match(read('liquid-glass.js'), /mountPreviewDirectory/);
    assert.match(directory, /const document = grid.ownerDocument/);
    assert.match(directory, /if \(preview\) return value \?\? false/);
    assert.match(directory, /preview \? 0 : window.setInterval/);
    assert.ok(directory.indexOf('if (preview) { refresh();') > 0 &&
        directory.indexOf('if (preview) { refresh();') < directory.indexOf('new MutationObserver'));
});

test('离开时提示待确认结果与另一区草稿，取消保留，确认清理并避免重复拦截', async () => {
    const { app, nodes } = fixture();
    nodes.set('#modal', {hidden:false});
    app.configSaving = app.configDirty = true;
    app.pendingNavigation = {panel:'site'};
    app.originalSiteDraft = base();
    app.siteConfig.theme = 'dark';
    let warning;
    app.showUiDialog = async opts => { warning = opts.message; return null; };
    assert.equal(await app.closeAdmin(),false);
    assert.match(warning,/待确认/);
    assert.ok(app.originalSiteDraft && app.pendingNavigation);
    const epoch = app.privateEpoch;
    app.showUiDialog = async () => true;
    assert.equal(await app.closeAdmin(),true);
    assert.equal(app.originalSiteDraft,null);
    assert.equal(app.pendingNavigation,null);
    assert.equal(app.siteConfig,null);
    assert.equal(app.configDirty,false);
    assert.ok(app.privateEpoch > epoch);
    assert.equal(app.authenticated,true);
});

function adminFixture(...args) {
    const f = fixture(...args);
    f.nodes.set('#modal', {hidden:false});
    f.nodes.set('#modalBody', {replaceChildren(){this.empty=true;}});
    f.nodes.set('#adminTitle', {});
    f.nodes.set('#cancelBtn', {focus(){}});
    f.app.renderAdminPanel = () => {};
    return f;
}

test('身份通知优先于旧探测，已重新登录且版本相同仍清空管理状态并重读', async () => {
    const {app,API} = adminFixture();
    Object.assign(app,{administratorChecking:true, originalSiteDraft:base(),pendingNavigation:{},siteConflict:{},
        syncInviteBatch:['secret'],syncInviteSelected:new Set([1]),syncSpacesSelected:new Set([2])});
    app.siteConfig.theme='dark';
    const calls=[];
    API.get=async url=>{calls.push(url);return url==='/api/session'?{authenticated:true}:{revision:1,config:base()};};
    await app.checkAdministratorSync(true);
    assert.deepEqual(calls,['/api/session','/api/admin/navigation']);
    assert.deepEqual(app.siteConfig,base());
    for(const k of ['originalSiteDraft','pendingNavigation','siteConflict','syncInviteBatch']) assert.equal(app[k],null);
    assert.equal(app.syncInviteSelected.size+app.syncSpacesSelected.size,0);
    assert.deepEqual(app.config,{personal:true});
});

test('正式请求封装丢弃旧登录、改密、信任及退出响应', async () => {
    for (const endpoint of ['verify-password','trust-device','logout','change-password']) {
        const {app, API}=adminFixture(async()=>new Response('{}'));
        const request=API.post('/api/'+endpoint,{});
        app.privateEpoch++;
        await assert.rejects(request,/登录状态已变化/);
    }
});

test('跨代次批量处理停止后续请求并保留新选择',async()=>{
    const {app,API}=adminFixture();
    app.syncSpacesSelected=new Set(['a','b']);
    app.confirmAction=async()=>true;
    let count=0;
    API.post=async()=>{count++;app.privateEpoch++;app.syncSpacesSelected=new Set(['new']);};
    app.renderSyncSpaces=async()=>{};
    await app.disableSelectedSyncSpaces();
    assert.equal(count,1);
    assert.ok(app.syncSpacesSelected.has('new'));
});

test('旧信任与改密响应不能改变新会话',async()=>{
    for(const change of [false,true]){
        const {app,API}=adminFixture();
        app.sessionTrusted=false;
        app.showUiDialog=async()=>({values:['a','b','b']});
        API.post=async()=>{app.privateEpoch++;return {success:true,trusted:true};};
        await (change?app.changePassword():app.setDeviceTrust(true));
        assert.equal(app.sessionTrusted,false);
        assert.equal(app.authenticated,true);
    }
});

test('账户改密入口校验三项，主动取消和服务端拒绝保留草稿',async()=>{
    const {app,API,nodes}=adminFixture();
    assert.match(read('admin.js'), /id="changePasswordBtn"/);
    for(const id of ['#changePasswordBtn','#logoutBtn','#trustDeviceToggle']) nodes.set(id,{});
    app.bindAccountControls();
    const draft=app.siteConfig;
    let message;
    app.showToast=m=>message=m;
    const strong='SyntheticTest9!';
    app.showUiDialog=async({validate,message})=>{
        assert.match(message,/全部.*重新登录/);
        assert.match(message,/12.*72.*ASCII.*中文.*表情/);
        assert.ok(validate(['',strong,strong]));
        assert.ok(validate(['old','weak','weak']));
        assert.ok(validate(['old',strong,'other']));
        assert.equal(validate(['old',strong,strong]),'');
    };
    await nodes.get('#changePasswordBtn').onclick();
    assert.equal(app.siteConfig,draft);
    app.showUiDialog=async()=>({values:['old',strong,strong]});
    API.post=async()=>{throw new Error('密码错误');};
    await nodes.get('#changePasswordBtn').onclick();
    assert.match(message,/密码错误/);
    assert.equal(app.authenticated,true);
    assert.equal(app.siteConfig,draft);
});

test('退出触发限流后复核登录状态，保留草稿并提示稍后重试',async()=>{
    const {app,API}=adminFixture();
    const draft=app.siteConfig;
    let message;
    app.showUiDialog=async()=>true;
    app.showToast=text=>{message=text;};
    API.post=async()=>{throw Object.assign(new Error(),{status:429});};
    API.get=async()=>({authenticated:true});
    await app.logoutAdmin();
    assert.match(message,/过于频繁.*登录.*稍后重试/);
    assert.equal(app.siteConfig,draft);
    assert.equal(app.authenticated,true);
    assert.equal(app.loggingOut,false);
});

test('退出全部遇到限流且本机仍登录时，保留其他设备的撤销范围',async()=>{
    const {app,API}=adminFixture();
    app.adminPreferences={saved:{canLogoutAll:true}};
    const messages=[];
    app.showUiDialog=async()=>true;
    app.showToast=text=>messages.push(text);
    API.post=async path=>{
        assert.equal(path,'/api/admin/sessions/revoke-all');
        throw Object.assign(new Error(),{status:429});
    };
    API.get=async()=>({authenticated:true});
    await app.logoutAdmin(true);
    assert.match(messages.at(-1),/过于频繁.*本机仍.*登录.*其他设备.*撤销.*未确认.*稍后重试/);
    assert.equal(messages.length,1);
    assert.equal(app.logoutAllPending,false);
    assert.equal(app.authenticated,true);
    assert.equal(app.loggingOut,false);
});

test('退出互斥，回执丢失核对会话后清空后台 DOM',async()=>{
    const {app,API,nodes,ctx}=adminFixture();
    app.showUiDialog=async()=>true;
    let count=0;
    API.post=async()=>{count++;throw new Error('断线');};
    API.get=async()=>({authenticated:false});
    await Promise.all([app.logoutAdmin(),app.logoutAdmin()]);
    assert.equal(count,1);
    assert.equal(nodes.get('#modalBody').empty,true);
    assert.equal(ctx.location.href,'/classic/');
});

test('退出结果未知时保留草稿并锁定，重试确认有效或切换代次后保护新会话',async()=>{
    const {app,API,nodes}=adminFixture();
    const draft=app.siteConfig;
    app.showUiDialog=async()=>true;
    API.post=API.get=async()=>{throw new Error('断线');};
    await app.logoutAdmin();
    assert.equal(nodes.get('#modalBody').inert,true);
    assert.equal(app.siteConfig,draft);
    API.get=async()=>({authenticated:true});
    await app.checkAdministratorSync();
    assert.equal(nodes.get('#modalBody').inert,false);
    API.post=async()=>{app.privateEpoch++;return {success:true};};
    await app.logoutAdmin();
    assert.equal(app.siteConfig,draft);
    assert.equal(app.authenticated,true);
});

test('同登录代次旧轮询晚于发布，画布与可导出快照保持最新版本',async()=>{
    const {app,API}=fixture();
    const gate=Promise.withResolvers();
    app.loadSession=async()=>({authenticated:true});
    API.get=()=>gate.promise;
    const poll=app.checkAdministratorSync();
    await Promise.resolve();
    app.siteConfig.categories[0].name='已发布';
    await app.saveSiteNavigation();
    gate.resolve({config:base(),revision:1});
    await poll;
    assert.equal(app.navigationRevision,2);
    assert.equal(app.siteConfig.categories[0].name,'已发布');
    assert.equal(JSON.parse(app.configSnapshot).categories[0].name,'已发布');
});

test('隔离 HTTP 正式封装丢回执后原文重试只提交一次，重放后核对最新已发布版本',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    fs.writeFileSync(server.dir+'/config.json',JSON.stringify(base()));
    await server.start();
    const login=await server.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const bodies=[];
    const {app,API}=adminFixture(async(url,options)=>{
        const res=await fetch(server.base+url,{...options,headers:{...options.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if(options.body && bodies.push(options.body)===1){
            assert.equal(res.status,200);
            await res.text();
            throw new Error('丢回执');
        }
        return res;
    });
    const url='/api/admin/navigation';
    await app.loadSiteEditor();
    app.siteConfig.categories[0].name='发布';
    await assert.rejects(app.saveSiteNavigation(),/丢回执/);
    const second=await API.get(url);
    assert.equal(second.revision,2);
    second.config.theme='dark';
    assert.equal((await server.request(url,{cookie,body:{...second,operationId:crypto.randomUUID()}})).status,200);
    await app.saveSiteNavigation();
    assert.deepEqual(bodies,[bodies[0],bodies[0]]);
    assert.equal((await API.get(url)).revision,3);
    assert.equal(app.navigationRevision,3);
    assert.equal(app.siteConfig.theme,'dark');
});

test('409 读取设截止时间，超时解锁保稿，重读后再冲突仍可裁决',async()=>{
    const {app,API,nodes}=adminFixture();
    nodes.set('#saveBtn',{});
    app.confirmSitePublish=async()=>true;
    app.siteConfig.theme='dark';
    app.adminTab='settings';
    app.markConfigDirty();
    API.post=async()=>{throw Object.assign(new Error('冲突'),{status:409});};
    let signal;
    API.get=async(url,opts)=>{signal=opts?.signal;throw new Error('超时');};
    await app.save();
    assert.ok(signal instanceof AbortSignal);
    assert.equal(nodes.get('#modalBody').inert,false);
    assert.equal(app.siteConfig.theme,'dark');
    assert.equal(app.siteConflict.remote,null);
    API.get=async()=>({config:base(),revision:2});
    await app.readSiteConflict();
    app.resolveSiteConflict('settings','keep');
    API.get=async()=>({config:base(),revision:3});
    await app.save();
    assert.equal(app.siteConflict.remote.revision,3);
    assert.equal(app.siteConfig.theme,'dark');
});

test('取回原稿最终核对版本、会话、草稿和提交状态',async()=>{
    for(const change of [a=>a.navigationRevision++,a=>a.privateEpoch++,a=>a.siteConfig.theme='dark',
        a=>a.pendingNavigation={},a=>a.siteConflict={},a=>a.navigationSaving=true,a=>a.configSaving=true]){
        const {app}=fixture();
        const original=app.originalSiteDraft=base(), current=app.siteConfig;
        app.showUiDialog=async()=>{change(app);return true;};
        await app.reinstateSiteDraft();
        assert.equal(app.originalSiteDraft,original);
        assert.equal(app.siteConfig,current);
    }
});

test('导出 JSON 文件往返，恢复后仅发布导航，取回原稿仍有两区差异',async()=>{
    const {app,posts}=fixture();
    let file;
    app.downloadNavigation=(data,type,name)=>{
        const parsed=JSON.parse(data);
        assert.equal(name,'pabu-site-v1-'+parsed.savedAt+'.json');
        assert.equal(type,'application/json');
        assert.deepEqual(Object.keys(parsed).sort(),['config','kind','revision','savedAt','schemaVersion']);
        file=new Blob([data]);
    };
    app.exportSiteSnapshot();
    app.siteConfig.categories[0].name='原稿';
    app.siteConfig.theme='dark';
    app.showUiDialog=async()=>true;
    await app.restoreSiteSnapshot(file);
    app.siteConfig.categories[0].name='新发布';
    await app.saveSiteNavigation();
    await app.reinstateSiteDraft();
    assert.equal(posts.length,1);
    assert.equal(app.siteSnapshot().config.categories[0].name,'新发布');
    assert.ok(app.sectionDirty('settings') && app.sectionDirty('site'));
});

test('双主题窄屏预览的每个空分类有独立名称，混合及全空均保留',()=>{
    for(const themeStyle of ['classic','liquid']) for(const mixed of [true,false]){
        const {app}=fixture();
        const config={...base(),themeStyle};
        if(!mixed) config.categories=[];
        for(const name of ['工作资料','个人学习']) config.categories.push({id:name,name,bookmarks:[]});
        const sections=config.categories.map(({name,bookmarks})=>{
            const links={textContent:bookmarks.length?'链接':''};
            return {links,querySelector:key=>key==='.bookmarks'?links:{textContent:name}};
        });
        const grid={clientWidth:320,querySelectorAll:q=>q==='.category'?sections:[]};
        app.renderGrid=app.renderSiteHeader=()=>{};
        app.renderSitePreview({dataset:{},querySelector:()=>grid},config);
        assert.deepEqual(sections.slice(-2).map(s=>s.links.textContent),['工作资料 · 空分类','个人学习 · 空分类']);
        if(mixed) assert.equal(sections[0].links.textContent,'链接');
    }
});

test('液态预览与首页共用品牌和页脚布局，挂载全程限定在预览文档',()=>{
    const source=fs.readFileSync('src/glass.tsx','utf8');
    const functions=source.slice(source.indexOf('export function mountPreviewDirectory'),source.indexOf('const actionIcons'));
    const script=require('esbuild').transformSync(functions,{loader:'tsx',format:'cjs'}).code;
    const footer={before(){}},toolbar={prepend(...parts){this.parts=parts;}};
    const grid={ownerDocument:{createComment:()=>({}),createElement:()=>({}),
        querySelector:q=>q==='.home-theme-toolbar'?toolbar:footer}};
    const ctx={module:{},mountDirectory:(host,layer,preview)=>{
        assert.equal(host,grid);
        assert.equal(preview,true);
    }};
    vm.runInNewContext(script,ctx);
    ctx.module.exports.mountPreviewDirectory(grid);
    assert.equal(toolbar.parts?.[0].textContent,'Pabu');
    assert.equal(toolbar.parts[1],footer);
    assert.match(read('admin.js'),/preview\.body\.innerHTML[^\n]*home-theme-toolbar/);
});

test('隔离 HTTP 两种后台入口均从根加载脚本样式且跳过首页预取',async t=>{
    const server=await require('./helpers/installation').installation(t);
    await server.start();
    for(const route of ['/admin/','/admin','/classic/admin','/classic/admin/']){
        const markup=await (await server.request(route)).text();
        const origin=new URL(route,server.base);
        const baseUrl=new URL(markup.match(/<base href="([^"]+)"/)?.[1]||'',origin);
        const assets=[...markup.matchAll(/(?:src|href)="([^"]+\.(?:js|css)(?:\?v=\d+)?)"/g)].map(m=>m[1]);
        const batch=JSON.parse(markup.match(/const coreBatch = (.*);$/m)[1]);
        assets.push(...batch.map(item=>item.src));
        assert.ok(assets.includes('core/app.js?v=652'));
        for(const asset of [...assets,'admin.js']){
            const url=new URL(asset,baseUrl);
            assert.equal(url.pathname+url.search,'/'+asset);
            assert.equal((await server.request(url.pathname+url.search)).status,200);
        }
        const calls=[];
        vm.runInNewContext(markup.match(/<script>([\s\S]+?)<\/script>/)[1],{
            window:{},location:origin,document:{createElement:()=>({}),head:{append(){}},documentElement:{dataset:{},classList:{add(){}}}},
            fetch:async path=>{calls.push(path);return {ok:true,json:()=>({})};}
        });
        assert.deepEqual(calls,[]);
    }
});

test('2000 书签下引擎输入状态刷新每区最多核对一次',t=>{
    const {app}=fixture();
    app.adminTab='settings';
    app.siteConfig.categories[0].bookmarks=Array.from({length:2000},(_,i)=>({id:String(i),title:'测试'+i,url:'https://test.invalid/'+i}));
    app.configSnapshot=JSON.stringify(app.siteConfig);
    const dirty=app.sectionDirty.bind(app),calls={site:0,settings:0};
    app.sectionDirty=panel=>{calls[panel]++;return dirty(panel);};
    const start=performance.now();
    for(let i=0;i<8;i++){
        app.siteConfig.searchEngines[0].name='输入'+i;
        app.markConfigDirty();
        assert.ok(app.configDirty);
    }
    t.diagnostic('平均状态计算 ms '+((performance.now()-start)/8).toFixed(2));
    assert.deepEqual(calls,{site:8,settings:8});
});

test('挂起页遗漏广播后凭本机身份标记识别重新登录，先拦截旧发布再刷新',async()=>{
    let sent=0;
    const {app,API,ctx}=adminFixture(async(url,opts)=>{
        if(opts.method==='POST') sent++;
        return Response.json(url==='/api/session'?{authenticated:true}:{revision:1,config:base()});
    });
    ctx.localStorage={getItem:()=> 'session-b'};
    app.identityMarker='session-a';
    app.siteConfig.categories[0].name='旧草稿';
    await assert.rejects(app.saveSiteNavigation(),/登录状态已变化/);
    assert.equal(sent,0);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(app.siteConfig.categories[0].name,'基础');
    assert.equal(app.pendingNavigation,null);
});

test('仅收到退出通知且会话已失效，后台仍有重新登录入口',async()=>{
    const {app,API}=adminFixture();
    API.get=async()=>({authenticated:false});
    let opened=0;
    app.openAdmin=async()=>opened++;
    await app.checkAdministratorSync(true);
    assert.equal(opened,1);
    assert.equal(app.siteConfig,null);
});

test('旧后台入口加载失败迟到时保留新登录页和草稿',async()=>{
    const {app,ctx}=adminFixture();
    let notices=0;
    app.ensureAdminMethods=async()=>{};
    app.restoreSession=async()=>true;
    app.notice=async()=>notices++;
    app.openAdmin=async()=>{app.privateEpoch++;throw new Error('登录状态已变化');};
    await app.openAdminPage();
    assert.equal(notices,0);
    assert.equal(ctx.location.href,undefined);
});

test('隔离 HTTP 退出响应丢失，正式封装重新探测并清空对应管理状态',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const login=await server.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const calls=[];
    const {app,nodes}=adminFixture(async(url,options)=>{
        calls.push(url);
        const res=await fetch(server.base+url,{...options,headers:{...options.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if(url==='/api/logout'){await res.text();throw new Error('丢回执');}
        return res;
    });
    app.showUiDialog=async()=>true;
    await app.logoutAdmin();
    assert.equal((await server.request('/api/admin/navigation',{cookie})).status,401);
    assert.deepEqual(calls,['/api/logout','/api/session']);
    assert.equal(nodes.get('#modalBody').empty,true);
    assert.equal(app.authenticated,false);
});

test('退出在途时页头保存和关闭均受保护，失败后原页可继续保存',async()=>{
    const {app,nodes,API}=adminFixture();
    nodes.set('#saveBtn',{disabled:false});
    app.siteConfig.theme='dark';
    app.adminTab='settings';
    app.markConfigDirty();
    app.showUiDialog=app.confirmSitePublish=async()=>true;
    const gate=Promise.withResolvers();
    let writes=0;
    API.post=async path=>{if(path==='/api/logout')return gate.promise;writes++;return {success:true,revision:2};};
    const logout=app.logoutAdmin();
    await Promise.resolve();
    await app.save();
    assert.equal(writes,0);
    assert.equal(await app.closeAdmin(),false);
    gate.resolve({success:false});
    await logout;
    await app.save();
    assert.equal(writes,1);
});

test('上一会话邀请码响应和迟到管理确认均与新登录隔离',async()=>{
    const {app,nodes,API}=adminFixture();
    nodes.set('#syncInviteNote',{value:''});
    app.showSyncInviteError=app.paintSyncInviteBatch=()=>{};
    app.syncInvitesFilter={offset:0};
    app.renderSyncInvites=app.renderSyncSpaces=async()=>{};
    let posts=0;
    API.post=async()=>{posts++;app.privateEpoch++;return {invites:['synthetic']};};
    app.confirmAction=async()=>{app.privateEpoch++;return true;};
    await app.createSyncInvites(true);
    await app.deleteSyncSpace('test');
    await app.resetSyncSpaceDevices('test');
    assert.equal(posts,1);
    assert.ok(!app.syncInviteBatch);
});

test('未提交的个人设置遇到其他页刷新默认配置时保留输入和原版本',async()=>{
    const {app,nodes}=fixture();
    nodes.set('#localAdoptBtn',{hidden:true});
    app.localRevision=1;
    app.config=base();
    app.localSettingsDraft={...base(),theme:'dark'};
    app.localStore={read:async()=>({revision:2,config:{...base(),themeStyle:'liquid'},siteDefault:true})};
    app.updateLocalBackup=app.render=app.setLocalStatus=()=>{};
    await app.refreshLocalNavigation();
    assert.equal(app.localRevision,1);
    assert.equal(app.localSettingsDraft.theme,'dark');
    assert.equal(nodes.get('#localAdoptBtn').hidden,false);
});

test('登录探测跨会话后迟到的网络失败也不能跳转新页面',async()=>{
    const {app,ctx}=adminFixture();
    app.ensureAdminMethods=async()=>{};
    app.restoreSession=async()=>true;
    app.notice=async()=>{};
    app.openAdmin=async()=>{app.privateEpoch++;throw new Error('网络超时');};
    await app.openAdminPage();
    assert.equal(ctx.location.href,undefined);
});

function governance(fetch) {
    const f = adminFixture(fetch);
    f.ctx.window.crypto = crypto;
    Object.assign(f.app, {adminTab:'sync', syncSpacesSelected:new Set(), syncInviteSelected:new Set(),
        syncSpacesFilter:{q:'',state:'all',sort:'updated',offset:0,limit:20},
        syncInvitesFilter:{state:'all',offset:0,limit:20}, confirmAction:async()=>true});
    for (const id of ['syncSpacesList','syncOverview','syncSpacesPager','syncSpacesSelectAll','syncBulkResults',
        'adminOverview','syncInviteBatch','syncInviteList','syncInviteNote','syncInviteRequired','syncCreatingPaused',
        'syncTotalPaused','syncPolicyStatus','saveSyncPolicy','discardSyncPolicy']) {
        f.nodes.set('#'+id,{value:'',innerHTML:'',classList:{toggle(){}}});
    }
    return f;
}
const pair = ['abcdefgh1','abcdefgh2'].map(id=>({id,deleted:false,disabled:false,note:'同名',activeDevices:2,contentBytes:2048,revision:3,generation:1}));

test('治理列表同名前缀相同仍可见完整标识，筛选排序翻页的旧响应失效',async()=>{
    const {app,nodes,API}=governance();
    let release;
    API.get=()=>new Promise(resolve=>{release=resolve;});
    const old=app.renderSyncSpaces();
    Object.assign(app.syncSpacesFilter,{q:'同名',state:'active',sort:'devices',offset:20});
    let url;
    API.get=async path=>{url=decodeURIComponent(path);return {spaces:pair,page:{offset:20,total:22,limit:20},usage:{devices:4}};};
    await app.renderSyncSpaces();
    release({spaces:[]}); await old;
    assert.match(url,/q=同名&state=active&sort=devices&offset=20/);
    assert.equal(app.syncSpaces.length,2);
    for(const row of pair) assert.ok(nodes.get('#syncSpacesList').innerHTML.includes('<code>'+row.id+'</code>'));
    assert.match(nodes.get('#syncOverview').innerHTML,/未撤销/);
    assert.match(nodes.get('#syncSpacesPager').innerHTML,/2 \/ 2/);
});

async function isolatedGovernance(t) {
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const login=await server.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const f=governance((url,opts)=>fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}}));
    const users=[];
    for(const title of ['syntheticOne','syntheticTwo']){
        const {invite}=await f.API.post('/api/admin/sync-invites',{});
        const proof=await f.app.deriveSyncProof(crypto.randomUUID()+'X9!');
        const config=base();config.categories[0].bookmarks[0].title=title;
        const first=await (await server.request('/api/sync/space/create',{body:{proof,inviteCode:invite.code,
            operationId:crypto.randomUUID(),config,modules:f.app.localModulePayload()}})).json();
        const second=await (await server.request('/api/sync/space/connect',{body:{proof,operationId:crypto.randomUUID()}})).json();
        assert.ok(first.spaceId && first.spaceId===second.spaceId && first.deviceToken!==second.deviceToken);
        await f.API.post('/api/admin/sync-spaces/'+first.spaceId+'/note',{note:'同名'});
        users.push([first,second]);
    }
    const get=d=>server.request('/api/sync/config',{headers:{Authorization:'Bearer '+d.deviceToken}});
    return {...f,users,get,server};
}

test('隔离 HTTP 概览按全站统计，两个同名用户各两设备，停用及恢复仅影响目标',async t=>{
    const {app,nodes,users:[a,b],get}=await isolatedGovernance(t);
    Object.assign(app.syncSpacesFilter,{q:'同名',limit:1,sort:'bytes'});
    await app.renderSyncSpaces();
    assert.equal(app.syncSpacesPage.total,2);
    const first=app.syncSpaces[0].id;
    app.syncSpacesFilter.offset=1;
    await app.renderSyncSpaces();
    assert.notEqual(app.syncSpaces[0].id,first);
    assert.equal(app.syncSpaces[0].activeDevices,2);
    assert.doesNotMatch(JSON.stringify(app.syncSpaces),/synthetic|deviceToken|config|proof/);
    await app.toggleSyncSpace(a[0].spaceId,true);
    for(const d of a) assert.equal((await get(d)).status,403);
    for(const d of b) assert.equal((await get(d)).status,200);
    await app.renderAdminOverview();
    const html=nodes.get('#adminOverview').innerHTML;
    assert.match(html,/已停用 1/);
    assert.match(html,/>4<\/b>.*未撤销/);
    for(const d of [a[0],b[0]]) assert.ok(html.includes(d.spaceId));
    assert.equal(app.syncSpacesFilter.offset,1);
    await app.toggleSyncSpace(a[0].spaceId,false);
    for(const d of [...a,...b]) assert.equal((await get(d)).status,200);
});

test('批量停用仅选正常空间，逐条报告并保留失败项，阻止重复提交',async()=>{
    const {app,nodes,API}=governance();
    const spaces=[...pair,{id:'off',disabled:true,deleted:false},{id:'gone',deleted:true,disabled:false}];
    API.get=async()=>({spaces});
    await app.renderSyncSpaces();
    app.toggleAllSyncSpaces(true);
    const calls=[];
    API.post=async url=>{
        calls.push(url);
        if(url.includes(pair[0].id)) throw Error('模拟拒绝');
        return {success:true,id:pair[1].id,disabled:true};
    };
    await Promise.all([app.disableSelectedSyncSpaces(),app.disableSelectedSyncSpaces()]);
    assert.deepEqual(calls,pair.map(row=>'/api/admin/sync-spaces/'+row.id+'/disable'));
    assert.deepEqual([...app.syncSpacesSelected],[pair[0].id]);
    const result=nodes.get('#syncBulkResults').innerHTML;
    assert.match(result,/abcdefgh1.*模拟拒绝/);
    assert.match(result,/abcdefgh2.*已停用/);
});

test('隔离 HTTP 删除显示完整范围，取消保留四设备，确认仅清目标并保留只读记录',async t=>{
    const {app,users:[a,b],get,nodes}=await isolatedGovernance(t);
    await app.renderSyncSpaces();
    const id=a[0].spaceId;
    const row=app.syncSpaces.find(s=>s.id===id);
    let prompt;
    app.confirmAction=async msg=>{prompt=msg;return false;};
    await app.deleteSyncSpace(id);
    for(const part of [id,'同名',app.syncBytes(row.contentBytes),'2 台','不可恢复','其他用户','本地副本']) assert.ok(prompt.includes(part),part);
    for(const d of [...a,...b]) assert.equal((await get(d)).status,200);
    app.confirmAction=async()=>true;
    await app.deleteSyncSpace(id);
    const gone=app.syncSpaces.find(s=>s.id===id);
    assert.ok(gone.deleted);
    assert.equal(gone.activeDevices,0);
    assert.equal(gone.contentBytes,0);
    assert.ok(!nodes.get('#syncSpacesList').innerHTML.includes('data-id="'+id+'"'));
    for(const d of a) assert.ok([401,403,410].includes((await get(d)).status));
    for(const d of b) assert.equal((await (await get(d)).json()).config.categories[0].bookmarks[0].title,'syntheticTwo');
});

test('全站策略独立草稿支持放弃、取消、失败重试，刷新空间不覆盖草稿或回退成功回执',async()=>{
    const {app,nodes,API,posts}=governance();
    const settings={inviteRequired:true,creatingPaused:false,syncPaused:false};
    API.get=async()=>({settings,spaces:[]});
    await app.renderSyncSpaces();
    const box=nodes.get('#syncTotalPaused');
    box.checked=true;app.editSyncPolicy();
    await app.renderSyncSpaces();
    assert.equal(box.checked,true);
    assert.match(nodes.get('#syncPolicyStatus').textContent,/待保存/);
    assert.equal(app.syncPolicy.syncPaused,false);
    assert.equal(posts.length,0);
    app.discardSyncPolicy();
    assert.equal(box.checked,false);
    box.checked=true;app.editSyncPolicy();
    app.confirmAction=async()=>false;
    await app.saveSyncPolicy();
    assert.equal(posts.length,0);
    app.confirmAction=async()=>true;
    API.post=async()=>{throw Error('模拟断网');};
    await app.saveSyncPolicy();
    assert.ok(app.syncPolicyDraft.syncPaused);
    let release;
    API.get=()=>new Promise(resolve=>{release=resolve;});
    const old=app.renderSyncSpaces();
    API.post=async(url,patch)=>{assert.equal(url,'/api/admin/sync-settings');posts.push(structuredClone(patch));return {success:true,settings:{...settings,...patch}};};
    await Promise.all([app.saveSyncPolicy(),app.saveSyncPolicy()]);
    release({spaces:[],settings});await old;
    assert.deepEqual(posts,[{syncPaused:true}]);
    assert.equal(app.syncPolicy.syncPaused,true);
    assert.equal(app.syncPolicyDraft,null);
    assert.equal(app.configSnapshot,JSON.stringify(base()));
    assert.match(read('admin.js'),/id="adminTabInvites"/);
    assert.match(read('admin.js'),/onchange = \(\) => this.editSyncPolicy\(\)/);
});

test('隔离 HTTP 一次展示 20 张，离开清除，策略确认保留已有邀请，按状态批撤',async t=>{
    const {app,nodes,API}=await isolatedGovernance(t);
    app.adminTab='invites';
    nodes.set('#syncInviteCount',{value:'20'});
    await app.renderSyncSpaces();
    await app.createSyncInvites();
    assert.equal(app.syncInviteBatch.length,20);
    const code=app.syncInviteBatch[0].code;
    assert.ok(app.syncInviteBatchText().includes(code));
    assert.ok(nodes.get('#syncInviteBatch').innerHTML.includes(code));
    assert.ok(!nodes.get('#syncInviteList').innerHTML.includes(code));
    app.selectAdminTab('account');
    assert.equal(app.syncInviteBatch,null);
    assert.equal(nodes.get('#syncInviteBatch').innerHTML,'');
    app.selectAdminTab('invites');
    nodes.get('#syncInviteRequired').checked=false;
    app.editSyncPolicy();
    assert.equal((await API.get('/api/admin/sync-settings')).settings.inviteRequired,true);
    await app.saveSyncPolicy();
    assert.equal((await API.get('/api/admin/sync-settings')).settings.inviteRequired,false);
    app.syncInvitesFilter.state='unused';
    await app.renderSyncInvites();
    assert.equal(app.syncInviteCounts.unused,20);
    assert.ok(app.syncInvites.every(i=>i.expiresAt-i.createdAt===48*3600000 && !i.code));
    for(const i of app.syncInvites) app.toggleSyncInviteSelection(i.id,true);
    await app.revokeSelectedInvites();
    assert.equal(app.syncInviteCounts.revoked,20);
    assert.equal(app.syncInviteCounts.used,2);
    assert.equal(app.syncInvites.length,0);
});
test('离开再进入后迟到签发不能显示明文，旧筛选与跨会话撤销确认失效',async()=>{
    const {app,API,nodes,posts}=governance();
    app.adminTab='invites';
    app.syncPolicy={inviteRequired:true};
    app.syncInvitesRendered=true;
    let release;
    API.post=()=>new Promise(resolve=>{release=resolve;});
    API.get=async()=>({invites:[]});
    const pending=app.createSyncInvites(true);
    app.selectAdminTab('account');app.selectAdminTab('invites');
    release({invites:[{code:'synthetic-secret'}]});await pending;
    assert.ok(!nodes.get('#syncInviteBatch').innerHTML.includes('synthetic-secret'));
    API.get=()=>new Promise(resolve=>{release=resolve;});
    const old=app.renderSyncInvites();
    app.syncInviteSelected.add('gone');
    API.get=async()=>({invites:[{id:'new',state:'unused'}]});
    await app.renderSyncInvites();release({invites:[]});await old;
    assert.equal(app.syncInvites[0].id,'new');
    assert.equal(app.syncInviteSelected.size,0);
    app.syncInviteSelected.add('new');
    app.confirmAction=async()=>{app.privateEpoch++;return true;};
    API.post=async url=>posts.push(url);
    await app.revokeSelectedInvites();
    assert.equal(posts.length,0);
});

test('治理读取失败时清除不可见选择并提供策略重试，概览保留空间与字节口径', async()=>{
    const {app,API,nodes}=governance();
    app.syncSpacesSelected.add('hidden');
    app.syncInviteSelected.add('hidden');
    API.get=async()=>{throw Error('模拟网络中断');};
    await app.renderSyncSpaces();await app.renderSyncInvites();
    assert.equal(app.syncSpacesSelected.size,0);
    assert.equal(app.syncInviteSelected.size,0);
    assert.match(nodes.get('#syncPolicyStatus').textContent,/失败/);
    assert.ok(read('admin.js').includes('id="retrySyncPolicy"'));
    app.paintSyncOverview();
    assert.match(nodes.get('#syncOverview').innerHTML,/空间总数/);
    assert.match(nodes.get('#syncOverview').innerHTML,/全实例有效配置字节/);
});
test('同名空间停用和启用确认指明完整目标，取消零提交',async()=>{
    const {app,posts}=governance();
    const prompts=[];
    app.confirmAction=async msg=>{prompts.push(msg);return false;};
    await app.toggleSyncSpace(pair[0].id,true);
    await app.toggleSyncSpace(pair[1].id,false);
    assert.equal(posts.length,0);
    assert.ok(prompts.every((p,i)=>p.includes(pair[i].id)) && prompts.length===2);
});

test('治理确认按钮准确标识停用、策略、撤销、重置和删除，重置确认展示目标 ID',async()=>{
    const {app,nodes,posts}=governance();
    delete app.confirmAction;
    const dialogs=[];
    app.showUiDialog=async options=>{dialogs.push(options);return false;};
    app.syncSpaces=pair;
    app.syncPolicy={inviteRequired:true,creatingPaused:false,syncPaused:false};
    app.paintSyncPolicy();
    nodes.get('#syncTotalPaused').checked=true;app.editSyncPolicy();
    await app.toggleSyncSpace(pair[0].id,true);
    await app.saveSyncPolicy();
    app.syncInviteSelected.add('invite');
    await app.revokeSelectedInvites();
    await app.resetSyncSpaceDevices(pair[1].id);
    await app.deleteSyncSpace(pair[0].id);
    assert.deepEqual(dialogs.map(d=>d.confirmText),['确认停用','保存策略','确认撤销','确认重置','确认删除']);
    assert.ok(dialogs[3].message.includes(pair[1].id));
    assert.ok(dialogs.every(d=>d.danger));
    assert.equal(posts.length,0);
});

test('概览提供各分区入口，独立标识 HTTP 健康与同步暂停状态',async()=>{
    const {app,nodes,API}=governance();
    API.get=async path=>path==='/api/health'?{status:'ok'}:{spaces:[],usage:{},page:{total:0},settings:{syncPaused:true,creatingPaused:false,inviteRequired:true}};
    await app.renderAdminOverview();
    const html=nodes.get('#adminOverview').innerHTML;
    assert.match(html,/服务可达/);
    assert.match(html,/已暂停/);
    for(const key of ['site','settings','sync','invites','account']) assert.ok(read('admin.js').includes('data-overview-panel="'+key+'"'));
    API.get=async path=>{if(path==='/api/health')throw Error('断开');return {spaces:[],usage:{},page:{total:0},settings:{}};};
    await app.renderAdminOverview();
    assert.match(nodes.get('#adminOverview').innerHTML,/服务状态未确认/);
});

test('签发跨分区返回时刷新可撤销的掩码记录，提示丢失明文，保持当前登录隔离',async()=>{
    const {app,API,nodes}=governance();
    app.adminTab='invites';app.syncPolicy={inviteRequired:true};app.syncInvitesRendered=true;
    let release,issued=false;
    const messages=[];
    app.showToast=m=>messages.push(m);
    API.post=()=>new Promise(r=>{release=r;});
    API.get=async()=>({invites:issued?[{id:'issued',hint:'abcd',state:'unused'}]:[]});
    const pending=app.createSyncInvites(true);
    app.selectAdminTab('account');app.selectAdminTab('invites');
    issued=true;
    release({invites:[{code:'synthetic-secret'}]});await pending;
    assert.ok(nodes.get('#syncInviteList').innerHTML.includes('abcd'));
    assert.doesNotMatch(nodes.get('#syncInviteBatch').innerHTML,/synthetic-secret/);
    assert.ok(messages.some(m=>m.includes('明文')));
});

test('模拟剪贴板与下载交付一致，清除明文后两条通道均停止',async()=>{
    const {app,ctx}=governance();
    const copies=[],files=[];
    ctx.navigator={clipboard:{writeText:async text=>copies.push(text)}};
    ctx.Blob=Blob;ctx.URL={createObjectURL:file=>{files.push(file);return 'blob:test';},revokeObjectURL(){}};
    ctx.document.createElement=()=>({click(){},remove(){}});
    ctx.document.body={appendChild(){}};
    ctx.setTimeout=fn=>fn();
    app.syncInviteBatch=[{code:'synthetic-code',expiresAt:Date.now()+1000}];
    await app.copySyncInviteBatch();app.downloadSyncInviteBatch();
    app.clearInviteDisplay();
    await app.copySyncInviteBatch();app.downloadSyncInviteBatch();
    assert.equal(copies.length,1);assert.equal(files.length,1);
    assert.match(copies[0],/synthetic-code/);
    assert.equal(await files[0].text(),copies[0]);
});

test('R08 退出前的有效探测迟到仍锁定，仅新探测可解锁或清理',async()=>{
    for(const authenticated of [true,false]){
        const {app,nodes,API}=governance();
        nodes.set('#saveBtn',{});
        app.adminTab='settings';app.siteConfig.theme='dark';app.markConfigDirty();
        app.syncInviteBatch=[{code:'private'}];
        const old=Promise.withResolvers(),verify=Promise.withResolvers();
        app.loadSession=()=>old.promise;
        app.showUiDialog=async()=>true;
        API.post=async()=>{throw Error('回执丢失');};
        API.get=()=>verify.promise;
        const probe=app.checkAdministratorSync();
        const logout=app.logoutAdmin();
        await new Promise(r=>setImmediate(r));
        verify.reject(Error('断网'));await logout;
        assert.equal(app.logoutUnknown,true);
        old.resolve({authenticated:true});await probe;
        assert.equal(app.logoutUnknown,true);
        assert.equal(nodes.get('#modalBody').hidden,true);
        assert.equal(nodes.get('#modalBody').inert,true);
        assert.equal(nodes.get('#saveBtn').disabled,true);
        app.loadSession=async()=>({authenticated});
        app.showUiDialog=async()=>false;
        await app.checkAdministratorSync();
        assert.equal(app.authenticated,authenticated);
        assert.equal(app.logoutUnknown,false);
        if(authenticated) assert.equal(nodes.get('#modalBody').inert,false);
        else {assert.equal(app.syncInviteBatch,null);assert.equal(app.siteConfig,null);}
    }
});

for (const phase of ['headers','json','network']) test('R01 缺少广播时签发返回复核身份 '+phase,async()=>{
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    let parsed=false,marker='A';
    const {app,ctx,nodes}=governance(async url=>{
        if(url==='/api/session')return Response.json({authenticated:true});
        if(url==='/api/admin/navigation')return Response.json({revision:1,config:base()});
        if(!url.endsWith('/batch'))return Response.json({invites:[]});
        if(phase!=='json'){started.resolve();await gate.promise;}
        if(phase==='network')throw Error('旧请求失败');
        return {ok:true,status:200,headers:new Headers(),json:async()=>{
            parsed=true;started.resolve();await gate.promise;return {invites:[{code:'stale'}]};
        }};
    });
    app.identityMarker=marker;ctx.localStorage={getItem:()=>marker};
    app.siteConfig.categories[0].name='旧输入';app.syncInviteSelected.add('old');
    const shown=[];
    app.paintSyncInviteBatch=()=>{if(app.syncInviteBatch)shown.push(...app.syncInviteBatch);};
    const task=app.createSyncInvites(true);
    await started.promise;marker='B';gate.resolve();await task;
    await new Promise(r=>setImmediate(r));
    assert.equal(app.identityMarker,'B');
    assert.equal(app.syncInviteSelected.size,0);
    assert.equal(app.siteConfig.categories[0].name,'基础');
    assert.equal(parsed,phase==='json');
    assert.deepEqual(shown,[]);
    assert.equal(nodes.get('#syncInviteBatch').innerHTML,'');
});

test('R09 批撤确认、提交、失败、列表刷新切换会话，保留新选择和按钮',async()=>{
    for(const phase of ['confirm','post','failure','refresh']){
        const {app,API,nodes}=governance();
        const calls=[],feedback=[];
        const switchUser=()=>{
            app.privateEpoch++;
            app.syncInviteSelected=new Set(['new']);
            app.syncInvites=[{id:'new'}];
            nodes.set('#revokeSelectedInvites',{disabled:true,textContent:'新操作'});
        };
        app.syncInviteSelected.add('old');
        app.showToast=m=>feedback.push(m);
        app.confirmAction=async()=>{if(phase==='confirm')switchUser();return true;};
        API.post=async url=>{
            calls.push(url);
            if(phase!=='refresh')switchUser();
            if(phase==='failure')throw Error('迟到失败');
            return {revoked:1};
        };
        API.get=async()=>{assert.equal(phase,'refresh');switchUser();return {invites:[]};};
        await app.revokeSelectedInvites();
        assert.equal(calls.length,phase==='confirm'?0:1);
        assert.deepEqual([...app.syncInviteSelected],['new']);
        assert.deepEqual(app.syncInvites,[{id:'new'}]);
        assert.deepEqual(feedback,[]);
        assert.deepEqual(nodes.get('#revokeSelectedInvites'),{disabled:true,textContent:'新操作'});
    }
});
test('R09 旧放弃确认不得清除新登录、同页新输入或新版本草稿',async()=>{
    for(const change of ['identity','input','revision','pending','normal']){
        const {app,nodes}=fixture();
        nodes.set('#modalBody',{});
        for(const id of ['siteDiscard','settingsDiscard'])nodes.set('#'+id,{});
        const bound=Error('绑定完成');
        app.setSiteView=()=>{throw bound;};
        assert.throws(()=>app.renderAdminPanel(),e=>e===bound);
        app.siteConfig.categories[0].name='原输入';
        app.showUiDialog=async()=>{
            if(change==='identity')app.privateEpoch++;
            if(change==='input')app.siteConfig.categories[0].name='新输入';
            if(change==='revision')app.navigationRevision++;
            if(change==='pending')app.pendingNavigation={};
            return true;
        };
        await nodes.get('#siteDiscard').onclick();
        assert.equal(app.siteConfig.categories[0].name,change==='normal'?'基础':change==='input'?'新输入':'原输入',change);
    }
});

function trustControls(fetch) {
    const f=adminFixture(fetch);
    for(const id of ['changePasswordBtn','logoutBtn','trustDeviceToggle','trustDeviceHint']) f.nodes.set('#'+id,{});
    f.app.sessionTrusted=true;
    f.app.bindAccountControls();
    f.app.showUiDialog=async()=>false;
    f.toggle=f.nodes.get('#trustDeviceToggle');
    f.set=async checked=>{f.toggle.checked=checked;await f.toggle.onchange({target:f.toggle});};
    return f;
}
for(const status of [0,503,401]) test('PAB27 可信降级失败 '+status,async()=>{
    const {app,toggle,nodes,set}=trustControls(async()=>{
        if(!status)throw Error('离线');
        return Response.json({error:'拒绝'},{status});
    });
    const messages=[];app.showToast=m=>messages.push(m);
    await set(false);
    if(status===401){
        assert.equal(app.authenticated,false);
        assert.equal(nodes.get('#modalBody').empty,true);
    }else{
        assert.equal(toggle.checked,true);
        assert.equal(toggle.disabled,false);
        assert.equal(app.sessionTrusted,true);
        assert.match(nodes.get('#trustDeviceHint').textContent,/30 天/);
        assert.ok(messages.some(m=>/未确认/.test(m)));
    }
});
test('隔离 HTTP 信任提升30天再降回24小时，保留当前会话',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const {app,set,toggle}=trustControls((url,opts)=>fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}}));
    app.sessionTrusted=toggle.checked=false;
    for(const trusted of [true,false]){
        await set(trusted);
        const state=await (await server.request('/api/session',{cookie})).json();
        assert.equal(state.authenticated,true);
        assert.equal(state.trusted,trusted);
        assert.equal(app.sessionTrusted,trusted);
        assert.equal(toggle.checked,trusted);
        assert.ok(Math.abs(state.expiresAt-Date.now()-(trusted?30:1)*86400000)<5000);
    }
});

test('隔离 HTTP 签发响应正文迟到，另一页退出并登录后只读新基线',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const login=async()=> (await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    let cookie=await login(),marker='A';
    const parsed=Promise.withResolvers(),release=Promise.withResolvers(),shown=[];
    const {app,ctx}=governance(async(url,opts)=>{
        const response=await fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if(url.endsWith('/batch')){
            const data=await response.json();
            parsed.resolve(data.invites?.length);
            response.json=async()=>{await release.promise;return data;};
        }
        return response;
    });
    app.identityMarker=marker;ctx.localStorage={getItem:()=>marker};
    app.siteConfig.categories[0].name='旧页草稿';
    app.paintSyncInviteBatch=()=>{if(app.syncInviteBatch)shown.push(app.syncInviteBatch.length);};
    let recovery;
    const check=app.checkAdministratorSync.bind(app);
    app.checkAdministratorSync=reset=>recovery=check(reset);
    const issue=app.createSyncInvites(true);
    assert.equal(await parsed.promise,1);
    assert.equal((await server.request('/api/logout',{cookie,body:{}})).status,200);
    assert.equal((await server.request('/api/admin/navigation',{cookie})).status,401);
    cookie=await login();marker='B';
    release.resolve();await issue;await recovery;
    assert.deepEqual(shown,[]);
    assert.equal(app.syncInviteBatch,null);
    assert.equal(app.authenticated,true);
    const published=await (await server.request('/api/admin/navigation',{cookie})).json();
    assert.deepEqual(structuredClone(app.siteConfig),published.config);
    const list=await (await server.request('/api/admin/sync-invites',{cookie})).json();
    assert.equal(list.invites.length,1);
    assert.ok(!Object.hasOwn(list.invites[0],'code'));
});

test('同会话邀请与空间查询逆序完成保留较新页码、统计和筛选',async()=>{
    const {app,API}=governance();
    const spaces=Promise.withResolvers(),invites=Promise.withResolvers();
    API.get=path=>path.includes('invites')?invites.promise:spaces.promise;
    const old=[app.renderSyncSpaces(),app.renderSyncInvites()];
    Object.assign(app.syncSpacesFilter,{state:'active',offset:20});
    Object.assign(app.syncInvitesFilter,{state:'used',offset:20});
    const page={offset:20,total:21,limit:20};
    API.get=async path=>path.includes('invites')?{page,counts:{used:21},invites:[{id:'new',used:true,state:'used'}]}:
        {page,usage:{devices:42},spaces:[pair[1]]};
    await app.renderSyncSpaces();await app.renderSyncInvites();
    spaces.resolve({usage:{devices:0},spaces:[]});
    invites.resolve({counts:{used:0},invites:[]});
    await Promise.all(old);
    assert.equal(app.syncSpacesFilter.state,'active');
    assert.equal(app.syncInvitesFilter.state,'used');
    assert.equal(app.syncSpacesPage.offset,20);assert.equal(app.syncInvitePage.offset,20);
    assert.equal(app.syncUsage.devices,42);assert.equal(app.syncInviteCounts.used,21);
    assert.equal(app.syncSpaces[0].id,pair[1].id);assert.equal(app.syncInvites[0].id,'new');
});

test('PAB27 降级成功返回已确认的 false，未确认返回 null，连续降级失败保留原信任',async()=>{
    const {app,API}=adminFixture();
    app.sessionTrusted=true;
    API.post=async()=>({});
    assert.equal(await app.setDeviceTrust(false),null);
    assert.equal(app.sessionTrusted,true);
    API.post=async()=>({requiresLogin:true,trusted:false});
    assert.equal(await app.setDeviceTrust(false),null);
    assert.equal(app.sessionTrusted,true);
    API.post=async()=>({trusted:false});
    assert.equal(await app.setDeviceTrust(false),false);
    assert.equal(app.sessionTrusted,false);
});
for(const mode of ['single','bulk','return']) test('G03 旧撤销回执保护新批次 '+mode,async()=>{
    const {app,nodes,API}=governance();
    const gate=Promise.withResolvers(),started=Promise.withResolvers();
    app.adminTab='invites';app.syncPolicy={};app.syncInvitesRendered=true;
    app.syncInvites=[{id:'old',state:'unused'}];app.syncInviteSelected.add('old');
    app.syncInviteBatch=[{code:'old-code'}];
    API.get=async()=>({invites:[]});
    API.post=async url=>{
        if(url.endsWith('/batch'))return {invites:[{code:'synthetic-new'}]};
        started.resolve();await gate.promise;return {revoked:1};
    };
    const old=mode==='single'?app.revokeSyncInvite('old'):app.revokeSelectedInvites();
    await started.promise;
    if(mode==='return'){app.selectAdminTab('account');app.selectAdminTab('invites');}
    await app.createSyncInvites(true);
    const batch=app.syncInviteBatch;
    gate.resolve();await old;
    assert.equal(app.syncInviteBatch,batch);
    assert.match(app.syncInviteBatchText(),/synthetic-new/);
    assert.match(nodes.get('#syncInviteBatch').innerHTML,/download-invite-batch/);
});
test('G01 刷新失败清空勾选，重查后只重试本页仍正常的失败对象',async()=>{
    const {app,API,nodes}=governance();
    const rows=['ok','failed','unknown','gone','hidden'].map(id=>({id,deleted:false,disabled:false}));
    API.get=async()=>({spaces:rows});
    await app.renderSyncSpaces();app.toggleAllSyncSpaces(true);
    const sent=[],prompts=[];
    API.post=async url=>{
        const id=url.split('/').at(-2);sent.push(id);
        if(sent.length<=5&&id!=='ok')throw Error(id==='unknown'?'网络中断':'拒绝');
        return {success:true,id,disabled:true};
    };
    API.get=async()=>{throw Error('429');};
    await app.disableSelectedSyncSpaces();
    assert.equal(app.syncSpacesSelected.size,0);
    assert.deepEqual([...app.syncFailedSpaces],['failed','unknown','gone','hidden']);
    await app.retryFailedSpaces();
    assert.equal(sent.length,5);
    API.get=async()=>({spaces:[rows[0],rows[1],{...rows[2],disabled:true},{...rows[3],deleted:true}]});
    app.confirmAction=async m=>{prompts.push(m);return prompts.length===2;};
    await app.retryFailedSpaces();
    assert.equal(sent.length,5);
    await app.retryFailedSpaces();
    assert.deepEqual(sent,['ok','failed','unknown','gone','hidden','failed']);
    assert.ok(prompts.every(m=>m.includes('failed')&&!/unknown|hidden|gone|ok/.test(m)));
    assert.deepEqual([...app.syncFailedSpaces],['hidden']);
    assert.match(nodes.get('#syncBulkResults').innerHTML,/failed.*已停用/);
    app.resetSiteEditorState();
    assert.equal(app.syncFailedSpaces.size,0);
});
for(const filter of [{state:'deleted'},{sort:'devices'},{offset:20}]) test('G02 查询在途禁止旧列表操作 '+JSON.stringify(filter),async()=>{
    const {app,API,nodes}=governance(),calls=[];
    const gate=Promise.withResolvers(),id=pair[0].id;
    API.get=async path=>path.includes('invites')?{invites:[{id:'i',state:'unused'}]}:{spaces:pair};
    await app.renderSyncSpaces();await app.renderSyncInvites();
    app.toggleAllSyncSpaces(true);app.toggleSyncInviteSelection('i',true);
    Object.assign(app.syncSpacesFilter,filter);app.syncInvitesFilter.state='used';
    let reads=0;
    API.get=async()=>{if(++reads>2) throw Error('旧操作触发了刷新');return gate.promise;};
    const wait=[app.renderSyncSpaces(),app.renderSyncInvites()];
    API.post=async path=>{calls.push(path);throw Error('旧操作');};
    app.promptValue=async()=> 'new';
    app.toggleAllSyncSpaces(true);app.toggleSyncInviteSelection('i',true);
    await app.disableSelectedSyncSpaces();await app.toggleSyncSpace(id,true);
    await app.deleteSyncSpace(id);await app.editSyncSpaceNote(id);await app.resetSyncSpaceDevices(id);
    await app.revokeSelectedInvites();await app.revokeSyncInvite('i');
    assert.deepEqual(calls,[]);
    assert.doesNotMatch(nodes.get('#syncSpacesList').innerHTML,/data-select-space/);
    gate.resolve({spaces:[pair[1]],invites:[]});await Promise.all(wait);
    await app.toggleSyncSpace(id,true);
    assert.deepEqual(calls,[]);
    await app.toggleSyncSpace(pair[1].id,true);
    assert.equal(calls.length,1);
});
test('G02 旧确认失效，已开始批次仍逐条完成',async()=>{
    const {app,API}=governance(),calls=[];
    API.get=async()=>({spaces:pair});
    await app.renderSyncSpaces();app.toggleAllSyncSpaces(true);
    API.post=async path=>{
        calls.push(path);
        if(calls.length===1){API.get=async()=>({spaces:[]});await app.renderSyncSpaces();}
        return {success:true,disabled:true,id:path.split('/').at(-2)};
    };
    app.confirmAction=async()=>{await app.renderSyncSpaces();return true;};
    await app.disableSelectedSyncSpaces();
    assert.equal(calls.length,0);
    app.confirmAction=async()=>true;
    await app.disableSelectedSyncSpaces();
    assert.equal(calls.length,2);
});
test('G04 隔离 HTTP 全站策略已提交但响应未到时阻止普通离开，丢回执后明确核对',async t=>{
    const {app,API}=await isolatedGovernance(t);
    await app.renderSyncSpaces();
    const post=API.post.bind(API),committed=Promise.withResolvers(),release=Promise.withResolvers();
    const epoch=app.privateEpoch, messages=[];
    app.showUiDialog=async opts=>{messages.push(opts.message);return false;};
    app.syncPolicyDraft={creatingPaused:true};
    API.post=async(...args)=>{await post(...args);committed.resolve();await release.promise;throw Error('响应丢失');};
    const saving=app.saveSyncPolicy();
    await committed.promise;
    assert.equal((await API.get('/api/admin/sync-settings')).settings.creatingPaused,true);
    assert.equal(await app.closeAdmin(),false);
    assert.equal(messages.length,0);
    assert.equal(app.privateEpoch,epoch);
    release.resolve();await saving;
    assert.ok(app.syncPolicyDraft.creatingPaused);
    assert.equal(await app.closeAdmin(),false);
    assert.match(messages[0],/策略.*未确认.*核对/);
    await app.renderSyncSpaces();
    assert.equal(app.syncPolicy.creatingPaused,true);
});
for(const action of ['disable','enable','delete','reset','note','bulk']) test('G05 写入后概览拒绝迟到的旧统计 '+action,async()=>{
    const {app,API,nodes}=governance();
    const id=pair[0].id,old=Promise.withResolvers();
    app.syncSpaces=pair;app.adminTab='overview';
    let reads=0;
    API.get=async url=>{
        if(url.includes('updated&limit=5')){
            if(!reads++)return old.promise;
            return {spaces:[{...pair[1],note:'最新'}],settings:{},usage:{devices:2}};
        }
        return {page:{offset:0,limit:20,total:1},spaces:pair};
    };
    API.post=async()=>({success:true,id,disabled:true,revoked:2});
    app.promptValue=async()=> 'new';
    const previous=app.renderAdminOverview();
    if(action==='bulk'){app.syncSpacesSelected.add(id);await app.disableSelectedSyncSpaces();}
    else if(action==='delete')await app.deleteSyncSpace(id);
    else if(action==='reset')await app.resetSyncSpaceDevices(id);
    else if(action==='note')await app.editSyncSpaceNote(id);
    else await app.toggleSyncSpace(id,action==='disable');
    old.resolve({spaces:[{...pair[0],note:'过时'}],usage:{devices:4},settings:{}});
    await previous;await new Promise(r=>setImmediate(r));
    assert.equal(reads,2);
    assert.match(nodes.get('#adminOverview').innerHTML,/最新/);
    assert.doesNotMatch(nodes.get('#adminOverview').innerHTML,/过时/);
});
test('G05 同一目标设备重置确认及提交互斥',async()=>{
    const {app,API}=governance();
    let posts=0;
    API.post=async()=>{posts++;return {revoked:1};};
    API.get=async()=>({spaces:pair});
    await Promise.all([app.resetSyncSpaceDevices(pair[0].id),app.resetSyncSpaceDevices(pair[0].id)]);
    assert.equal(posts,1);
});
test('G06 脚本只接受授权隔离页，等待后台认证及策略就绪，保留持久化断言',()=>{
    const src=fs.readFileSync(require.resolve('./browser/sync-governance.cjs'),'utf8');
    assert.doesNotMatch(src.match(/.*(?:\.launch\(|\.newContext\(|\.newPage\(|browser\.close\().*/g)?.join('')||'',/./);
    const login=src.slice(src.indexOf('async function adminPanel'),src.indexOf("test('browser:"));
    assert.match(login,/waitForFunction[\s\S]*password[\s\S]*#modal/);
    assert.match(login,/syncSpacesRendered[\s\S]*syncPolicy/);
    const reload=src.slice(src.indexOf('await admin.reload()'),src.indexOf('暂停不影响已有空间'));
    assert.doesNotMatch(reload,/#app/);
    assert.match(reload,/syncCreatingPaused.*isChecked/);
    assert.match(reload,/syncTotalPaused.*isChecked/);
    assert.match(src,/saved\.creatingPaused.*saved\.syncPaused/);
    assert.doesNotMatch(src.match(/.*closeAdmin\(true\).*/g)?.join('')||'',/./);
});
test('定稿 默认同步用户，七分区及独立数据管理保留站点快照和原稿',()=>{
    const {app}=governance();
    app.resetSiteEditorState();
    assert.equal(app.adminTab,'sync');
    const html=fixture().app.renderAdminPanel.toString();
    app.classic=true;
    app.resetSiteEditorState();
    assert.equal(app.adminTab,'site');
    const labels=[...html.matchAll(/role="tab"[^>]*data-panel="(\w+)">([^<]+)/g)];
    assert.deepEqual(labels.map(m=>m[2]),['概览','站点导航','同步用户','数据管理','系统设置','邀请码与策略','账户安全']);
    for (const [,key] of labels) assert.ok(html.includes('data-overview-panel="'+key+'"')||key==='overview');
    const data=html.split('id="adminPanelData"')[1].split('</section>')[0];
    for(const id of ['siteSnapshotExport','siteSnapshotChoose','siteSnapshotFile','siteReinstate','siteForget']) {
        assert.ok(data.includes('id="'+id+'"'));
        assert.equal(html.split('id="'+id+'"').length,2);
    }
});
test('定稿 详情展示版本代次创建和影响，普通操作与危险操作分区，已删只读',async()=>{
    const {app,API,nodes}=governance();
    API.get=async()=>({spaces:[{...pair[0],createdAt:1700000000000,updatedAt:1700000000100},{...pair[1],deleted:true}]});
    await app.renderSyncSpaces();
    const [active,gone]=nodes.get('#syncSpacesList').innerHTML.split('<tbody>')[1].split('</tr>');
    assert.match(active,/<details[^>]*>[\s\S]*版本[^0-9]*3[\s\S]*代次[^0-9]*1[\s\S]*创建/);
    assert.match(active,/edit-note[\s\S]*toggle-space[\s\S]*危险操作[\s\S]*撤销[\s\S]*reset-devices[\s\S]*delete-space/);
    assert.match(gone,/详情/);
    assert.doesNotMatch(gone,/data-action=/);
});
test('定稿 窄屏七入口四加三、筛选吸顶、操作换行与横屏高度保护',()=>{
    const css=read('admin.css');
    assert.match(css,/grid-template-columns:\s*repeat\(12,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(css,/\.admin-tab:nth-child\(n\+5\)[^{]*\{[^}]*span 4/);
    assert.match(css,/#syncSpacesSection[^{}]*\.sync-toolbar[^{}]*\{[^}]*position:\s*sticky/);
    assert.match(css,/\.space-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css,/@media [^{]*max-height:[^{]*\{[^}]*#syncSpacesSection/);
    assert.doesNotMatch(css,/\.sync-space-host\s*\{[^}]*overflow-x:\s*auto/);
});
test('G06 授权浏览器回归涵盖七分区、详情、焦点和各视口',()=>{
    const src=fs.readFileSync(require.resolve('./browser/sync-governance.cjs'),'utf8');
    for(const marker of ['#adminTabData','.space-detail summary','document.activeElement','scrollWidth','320','360','768','1440','ArrowRight','dangerFocus']) {
        assert.ok(src.includes(marker),marker);
    }
    assert.ok(src.includes('app.syncPolicyDraft'));
    assert.ok(src.includes('app.policySaving'));
    assert.ok(src.includes('app.transferActive'));
});
test('G02 列表就绪后拒绝旧行迟到的勾选和不可操作行',async()=>{
    const {app,API}=governance();
    API.get=async()=>({spaces:[pair[0],{...pair[1],disabled:true}],invites:[{id:'used',state:'used'},{id:'current',state:'unused'}]});
    await app.renderSyncSpaces();await app.renderSyncInvites();
    for(const key of ['gone',pair[1].id,pair[0].id])app.toggleSyncSpaceSelection(key,true);
    for(const key of ['gone','used','current'])app.toggleSyncInviteSelection(key,true);
    assert.deepEqual([...app.syncSpacesSelected],[pair[0].id]);
    assert.deepEqual([...app.syncInviteSelected],['current']);
});
test('G03 隔离 HTTP 单张撤销确认期间被领取，界面报告已使用',async t=>{
    const {app,API,server}=await isolatedGovernance(t);
    const {invite}=await API.post('/api/admin/sync-invites',{});
    await app.renderSyncInvites();
    const messages=[];
    app.showToast=m=>messages.push(m);
    app.confirmAction=async()=>{
        const proof=await app.deriveSyncProof(crypto.randomUUID()+'X9!');
        const res=await server.request('/api/sync/space/create',{body:{proof,inviteCode:invite.code,operationId:crypto.randomUUID(),config:base(),modules:app.localModulePayload()}});
        assert.equal(res.status,200);
        return true;
    };
    const target=app.syncInvites.find(i=>i.state==='unused');
    await app.revokeSyncInvite(String(target.id));
    assert.equal(app.syncInvites.find(i=>i.id===target.id).state,'used');
    assert.match(messages.at(-1),/已使用/);
});
test('G03 再次生成时旧明文立即清除，丢回执提示核对交付',async()=>{
    const {app,API,nodes}=governance();
    nodes.set('#syncInviteError',{});
    app.syncInviteBatch=[{code:'synthetic-previous'}];app.paintSyncInviteBatch();
    const gate=Promise.withResolvers();
    API.post=()=>gate.promise;
    const issuing=app.createSyncInvites(true);
    assert.equal(app.syncInviteBatch,null);
    assert.equal(nodes.get('#syncInviteBatch').innerHTML,'');
    assert.equal(app.syncInviteBatchText(),'');
    gate.reject(Error('模拟断网'));await issuing;
    assert.match(nodes.get('#syncInviteError').textContent,/未确认.*核对.*未交付/);
});

test('S01 改密请求与退出双向互斥，失败后复位',async()=>{
    for(const first of ['changePassword','logout']){
        const {app,API,nodes}=trustControls();
        const gate=Promise.withResolvers(),requests=[];
        app.showUiDialog=async()=>({values:['old','new','new']});
        API.post=url=>{requests.push(url);return gate.promise;};
        const change=nodes.get('#changePasswordBtn'),logout=nodes.get('#logoutBtn');
        const task=nodes.get('#'+first+'Btn').onclick();
        await new Promise(r=>setImmediate(r));
        const disabled=[change.disabled,logout.disabled];
        change.onclick();logout.onclick();
        await new Promise(r=>setImmediate(r));
        gate.resolve({success:false});await task;
        assert.deepEqual(requests,[first==='logout'?'/api/logout':'/api/change-password']);
        assert.deepEqual(disabled,[true,true]);
        assert.deepEqual([change.disabled,logout.disabled],[false,false]);
    }
});

for(const authenticated of [true,false]) test('S02 退出未知探测超时保持锁定并继续核对 '+authenticated,async()=>{
    const {app,nodes,API,ctx}=governance();
    nodes.set('#saveBtn',{});
    app.adminTab='settings';app.siteConfig.theme='dark';app.markConfigDirty();
    app.showUiDialog=async()=>true;
    API.post=API.get=async()=>{throw Error('离线');};
    await app.logoutAdmin();
    assert.equal(app.logoutUnknown,true);
    const stale=Promise.withResolvers(),fresh=Promise.withResolvers(),deadline=new AbortController();
    let ms,signal;
    ctx.AbortSignal={timeout(value){ms=value;return deadline.signal;}};
    API.get=(url,options)=>{signal=options?.signal;return stale.promise;};
    const checking=app.checkAdministratorSync();
    await new Promise(r=>setImmediate(r));
    assert.equal(ms,20000);
    assert.equal(signal,deadline.signal);
    deadline.abort();
    await new Promise(r=>setImmediate(r));
    assert.equal(app.administratorChecking,false);
    await checking;
    assert.equal(app.logoutUnknown,true);
    assert.equal(nodes.get('#modalBody').hidden,true);
    assert.equal(nodes.get('#modalBody').inert,true);
    assert.equal(nodes.get('#saveBtn').disabled,true);
    ctx.AbortSignal=AbortSignal;
    app.showUiDialog=async()=>false;
    API.get=()=>fresh.promise;
    const next=app.checkAdministratorSync(),owner=app.administratorChecking;
    stale.resolve({authenticated:!authenticated});
    await new Promise(r=>setImmediate(r));
    assert.equal(app.administratorChecking,owner);
    assert.equal(app.logoutUnknown,true);
    fresh.resolve({authenticated});await next;
    assert.equal(app.logoutUnknown,false);
    assert.equal(app.authenticated,authenticated);
    if(authenticated)assert.equal(nodes.get('#modalBody').hidden,false);
    else assert.equal(app.siteConfig,null);
});

test('S02late 超时后旧会话请求迟到401不能清理已复核页面',async()=>{
    const response=Promise.withResolvers(),deadline=new AbortController();
    const {app,ctx}=adminFixture(()=>response.promise);
    ctx.AbortSignal={timeout:()=>deadline.signal};
    app.logoutUnknown=true;
    let expired=0;
    app.expirePrivateState=()=>expired++;
    const task=app.checkAdministratorSync();
    deadline.abort();
    await new Promise(r=>setImmediate(r));
    response.resolve(Response.json({},{status:401}));
    await task;
    await new Promise(r=>setImmediate(r));
    assert.equal(expired,0);
});

test('S03 隔离 HTTP 可信升降级写入成功丢回执，自动复核开关和期限',async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const cookie=(await server.request('/api/verify-password',{password,body:{}})).headers.get('set-cookie').split(';')[0];
    const {app,nodes,set,toggle}=trustControls(async(url,opts)=>{
        const res=await fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if(url==='/api/trust-device'){await res.json();throw Error('回执丢失');}
        return res;
    });
    app.sessionTrusted=toggle.checked=false;
    for(const trusted of [true,false]){
        await set(trusted);
        assert.equal(toggle.checked,!trusted);
        const session=await (await server.request('/api/session',{cookie})).json();
        assert.equal(session.trusted,trusted);
        assert.ok(Math.abs(session.expiresAt-Date.now()-(trusted?30:1)*86400000)<5000);
        await app.checkAdministratorSync();
        assert.equal(app.authenticated,true);
        assert.equal(app.sessionTrusted,trusted);
        assert.equal(toggle.checked,trusted);
        assert.match(nodes.get('#trustDeviceHint').textContent,trusted?/30 天/:/当前设备未被信任，24 小时/);
    }
});

for(const phase of ['before','during','pending']) test('S03 可信写入优先于旧探测 '+phase,async()=>{
    const {app,API,set,toggle}=trustControls();
    const read=Promise.withResolvers(),write=Promise.withResolvers();
    app.siteLoaded=false;
    app.loadSession=()=>read.promise;
    API.post=()=>write.promise;
    const old=phase==='before'?app.checkAdministratorSync():null;
    const saving=set(false);
    const probe=old||app.checkAdministratorSync();
    if(phase==='pending'){
        read.resolve({authenticated:true,trusted:true});await probe;
        assert.equal(toggle.disabled,true);
        assert.equal(toggle.checked,false);
    }
    write.resolve({trusted:false});await saving;
    read.resolve({authenticated:true,trusted:true});await probe;
    assert.equal(toggle.disabled,false);
    assert.equal(toggle.checked,false);
    assert.equal(app.sessionTrusted,false);
    app.loadSession=async()=>({authenticated:true,trusted:true});
    await app.checkAdministratorSync();
    assert.equal(toggle.checked,true);
});

for(const mode of ['single','bulk']) test('G03A 隔离 HTTP 签发已提交，撤销后迟到的明文不得重新交付 '+mode,async t=>{
    const {app,API,nodes,ctx,users,get}=await isolatedGovernance(t);
    const post=API.post.bind(API), committed=Promise.withResolvers(), release=Promise.withResolvers();
    const messages=[];
    app.adminTab='invites';
    app.showToast=m=>messages.push(m);
    API.post=async(url,body)=>{
        const result=await post(url,body);
        if(url.endsWith('/batch')){
            committed.resolve(result.invites.length);
            await release.promise;
        }
        return result;
    };
    const issue=app.createSyncInvites(true);
    assert.equal(await committed.promise,1);
    await app.renderSyncInvites();
    const target=app.syncInvites.find(row=>row.state==='unused');
    assert.ok(target);
    const id=String(target.id);
    app.syncInviteSelected.add(id);
    if(mode==='single')await app.revokeSyncInvite(id);
    else await app.revokeSelectedInvites();
    assert.equal(app.syncInvites.find(row=>String(row.id)===id).state,'revoked');
    release.resolve();
    await issue;
    assert.equal(!!app.syncInviteBatch,false);
    assert.equal(app.syncInviteBatchText(),'');
    assert.equal(nodes.get('#syncInviteBatch').innerHTML,'');
    assert.equal(nodes.get('#syncInviteBatch').hidden,true);
    let deliveries=0;
    ctx.navigator={clipboard:{writeText:async()=>deliveries++}};
    ctx.document.createElement=()=>{deliveries++;};
    await app.copySyncInviteBatch();
    app.downloadSyncInviteBatch();
    assert.equal(deliveries,0);
    assert.match(messages.join(' '),/核对.*未交付/);
    for(const device of users.flat())assert.equal((await get(device)).status,200);
});

for(const mode of ['single','bulk'])test('G03Await 撤销已发出仍在等待响应时隔离迟到明文 '+mode,async()=>{
    const {app,API,nodes}=governance();
    const issue=Promise.withResolvers(), revoke=Promise.withResolvers(), sent=Promise.withResolvers();
    app.syncInvites=[{id:'pending',state:'unused'}];
    app.syncInviteSelected.add('pending');
    API.get=async()=>({invites:[]});
    API.post=async url=>{
        if(url.endsWith('/batch'))return issue.promise;
        sent.resolve();
        return revoke.promise;
    };
    const creating=app.createSyncInvites(true);
    const revoking=mode==='single'?app.revokeSyncInvite('pending'):app.revokeSelectedInvites();
    await sent.promise;
    issue.resolve({invites:[{code:'fixture'}]});
    await creating;
    const visible=nodes.get('#syncInviteBatch').innerHTML;
    revoke.reject(Error('撤销回执丢失'));
    await revoking;
    assert.equal(visible,'');
    assert.equal(app.syncInviteBatchText(),'');
});

test('G03Alost 撤销成功后签发回执丢失仍提示核对未交付记录',async()=>{
    const {app,API,nodes}=governance();
    nodes.set('#syncInviteError',{});
    const issue=Promise.withResolvers();
    app.syncInvites=[{id:'one',state:'unused'}];
    API.get=async()=>({invites:[]});
    API.post=async url=>url.endsWith('/batch')?issue.promise:{success:true};
    const creating=app.createSyncInvites(true);
    await app.revokeSyncInvite('one');
    issue.reject(Error('断网'));
    await creating;
    assert.match(nodes.get('#syncInviteError').textContent,/未确认.*核对.*未交付/);
    assert.equal(app.syncInviteBatchText(),'');
});

for(const partial of [false,true])test('G04A 隔离 HTTP 重读丢回执策略，逐字段保留差异 '+partial,async t=>{
    const {app,API,nodes}=await isolatedGovernance(t);
    await app.renderSyncSpaces();
    const post=API.post.bind(API),read=API.get.bind(API),writes=[];
    API.post=async(url,patch)=>{
        writes.push(structuredClone(patch));
        const result=await post(url,patch);
        if(writes.length===1)throw Error('已提交，响应丢失');
        return result;
    };
    nodes.get('#syncCreatingPaused').checked=true;
    nodes.get('#syncTotalPaused').checked=true;
    app.editSyncPolicy();
    await app.saveSyncPolicy();
    assert.equal(app.policyUnconfirmed,true);
    const draft=app.syncPolicyDraft;
    assert.deepEqual(writes,[{creatingPaused:true,syncPaused:true}]);
    API.get=async()=>{throw Error('重读失败');};
    await app.renderSyncSpaces();
    assert.equal(app.policyUnconfirmed,true);
    assert.equal(app.syncPolicyDraft,draft);
    const late=Promise.withResolvers(),entered=Promise.withResolvers();
    API.get=async url=>{const data=await read(url);entered.resolve();await late.promise;return data;};
    const prior=app.renderSyncSpaces();
    await entered.promise;
    if(partial)await post('/api/admin/sync-settings',{syncPaused:false});
    API.get=read;
    await app.renderSyncSpaces();
    late.resolve();await prior;
    assert.equal(app.policyUnconfirmed,false);
    assert.equal(app.syncPolicy.creatingPaused,true);
    assert.equal(app.syncPolicy.syncPaused,!partial);
    assert.deepEqual(structuredClone(app.syncPolicyDraft),partial?{syncPaused:true}:null);
    assert.equal(nodes.get('#syncPolicyStatus').textContent,partial?'待保存':'已保存');
    assert.equal(nodes.get('#saveSyncPolicy').disabled,!partial);
    assert.equal(nodes.get('#discardSyncPolicy').disabled,!partial);
    assert.equal(nodes.get('#syncTotalPaused').checked,true);
    await app.saveSyncPolicy();
    assert.deepEqual(writes.slice(1),partial?[{syncPaused:true}]:[]);
    assert.equal(app.syncPolicyDraft,null);
});

test('G04B 放弃策略草稿后未知结果继续防误关，核对后自然解除',async()=>{
    const {app,API,nodes,ctx}=governance();
    const listeners=new Map();
    ctx.window.addEventListener=(type,fn)=>listeners.set(type,fn);
    ctx.setInterval=()=>0;
    app.bindKeyboardViewport=()=>{};
    nodes.set('#modalBackdrop',{});
    nodes.set('#saveBtn',{});
    nodes.set('#modal .modal-content',{addEventListener(){}});
    nodes.set('#retrySyncPolicy',{});
    app.bind();
    const blocked=()=>{
        let stopped=false;
        const event={preventDefault(){stopped=true;}};
        listeners.get('beforeunload')(event);
        if(stopped)assert.equal(event.returnValue,'');
        return stopped;
    };
    const settings={inviteRequired:true,creatingPaused:false,syncPaused:false};
    API.get=async()=>({spaces:[],settings});
    await app.renderSyncSpaces();
    assert.equal(blocked(),false);
    nodes.get('#syncCreatingPaused').checked=true;
    app.editSyncPolicy();
    assert.equal(blocked(),true);
    API.post=async()=>{throw Error('回执未知');};
    await app.saveSyncPolicy();
    app.discardSyncPolicy();
    assert.equal(app.syncPolicyDraft,null);
    assert.equal(nodes.get('#syncCreatingPaused').checked,false);
    assert.equal(app.policyUnconfirmed,true);
    assert.equal(nodes.get('#saveSyncPolicy').disabled,true);
    assert.equal(nodes.get('#retrySyncPolicy').hidden,false);
    assert.equal(blocked(),true);
    API.get=async()=>{throw Error('重读失败');};
    await app.renderSyncSpaces();
    assert.equal(blocked(),true);
    API.get=async()=>({settings:{...settings,creatingPaused:true},spaces:[]});
    await app.renderSyncSpaces();
    assert.equal(blocked(),false);
    assert.equal(nodes.get('#syncCreatingPaused').checked,true);
    assert.equal(nodes.get('#retrySyncPolicy').hidden,true);
    assert.equal(app.syncPolicyDraft,null);
    for(const key of ['configDirty','originalSiteDraft','pendingNavigation','policySaving']){
        app[key]=true;assert.equal(blocked(),true,key);app[key]=false;
    }
});

test('G04verify 未确认期间重读缺失策略字段，保留原基线、草稿与重读提示',async()=>{
    const {app,nodes,API}=governance();
    const original={inviteRequired:true,syncPaused:false,creatingPaused:false};
    app.syncPolicy=original;
    app.syncPolicyDraft={syncPaused:true,creatingPaused:true};
    app.policyUnconfirmed=true;
    API.get=async()=>({spaces:[],settings:{creatingPaused:true}});
    await app.renderSyncSpaces();
    assert.equal(app.policyUnconfirmed,true);
    assert.equal(app.syncPolicy,original);
    assert.deepEqual(app.syncPolicyDraft,{syncPaused:true,creatingPaused:true});
    assert.match(nodes.get('#syncPolicyStatus').textContent,/未确认/);
});
test('G04verify 治理刷新就绪条件等待未知策略完成核对',()=>{
    const script=fs.readFileSync(require.resolve('./browser/sync-governance.cjs'),'utf8');
    const index=script.indexOf('await admin.reload()');
    const guard=script.slice(script.lastIndexOf('await admin.waitForFunction(',index),index);
    assert.match(guard,/!window\.app\.policyUnconfirmed/);
});

for (const body of ['{}','{"authenticated":null}','{"authenticated":"false","trusted":true}',
    '{"authenticated":"true"}','{"authenticated":0}','{"authenticated":1}','','{']) {
    test('T01 退出未知遇到异常身份正文仍锁定且可重新核对 '+JSON.stringify(body),async()=>{
        for (const next of [true,false,401]) {
            const responses=[()=>Response.json({},{status:503}),()=>new Response(body),
                ()=>next===401?Response.json({},{status:401}):Response.json({authenticated:next})];
            const requests=[];
            const {app,nodes}=governance(async url=>{
                requests.push(url);
                if(url==='/api/logout')throw Error('回执丢失');
                return responses.shift()();
            });
            nodes.set('#saveBtn',{});
            app.adminTab='settings';
            app.siteConfig.theme='dark';
            app.markConfigDirty();
            app.sessionTrusted=false;
            app.syncInviteBatch=[{code:'fixture'}];
            app.showUiDialog=async()=>true;
            await app.logoutAdmin();
            assert.equal(app.logoutUnknown,true);
            app.showUiDialog=async()=>false;
            const epoch=app.privateEpoch;
            await app.checkAdministratorSync();
            assert.equal(app.logoutUnknown,true);
            assert.equal(app.privateEpoch,epoch);
            assert.equal(app.sessionTrusted,false);
            assert.equal(app.siteConfig.theme,'dark');
            assert.equal(app.syncInviteBatch.length,1);
            assert.equal(nodes.get('#modalBody').hidden,true);
            assert.equal(nodes.get('#modalBody').inert,true);
            assert.equal(nodes.get('#saveBtn').disabled,true);
            assert.equal(app.administratorChecking,false);
            await app.checkAdministratorSync();
            assert.equal(app.logoutUnknown,false);
            assert.equal(app.authenticated,next===true);
            if(next===true){
                assert.equal(nodes.get('#modalBody').inert,false);
                assert.equal(app.siteConfig.theme,'dark');
            }else{
                assert.equal(app.syncInviteBatch,null);
                assert.equal(app.siteConfig,null);
            }
            assert.deepEqual(requests,['/api/logout','/api/session','/api/session','/api/session']);
        }
    });
}

test('T01 管理页重开与初始恢复均拒绝非布尔认证值',async()=>{
    for(const entry of ['reopen','restore','active']){
        const {app}=adminFixture(async()=>Response.json(entry==='active'?{}:{authenticated:'false'}));
        let opened=0;
        app.openAdmin=async()=>{opened++;};
        app.showUiDialog=async()=>false;
        app.authenticated=entry==='active';
        app.reopenAdmin=entry==='reopen';
        const original=app.siteConfig;
        if(entry==='restore')await app.restoreSession();
        else await app.checkAdministratorSync();
        assert.equal(app.authenticated,entry==='active',entry);
        assert.equal(app.siteConfig,original);
        assert.equal(opened,0);
        if(entry==='reopen')assert.equal(app.reopenAdmin,true);
    }
});

function adminProbeClock(ctx) {
    let now=0;
    const deadlines=new Map();
    ctx.AbortSignal={timeout(ms){
        const controller=new AbortController();
        deadlines.set(controller,now+ms);
        return controller.signal;
    }};
    return async ms=>{
        now+=ms;
        for(const [controller,due] of deadlines){
            if(due<=now){deadlines.delete(controller);controller.abort();}
        }
        await new Promise(resolve=>setImmediate(resolve));
    };
}

for(const path of ['/api/session','/api/admin/navigation']){
    for(const wanted of [true,false])test('T02 隔离 HTTP 挂起普通探测后校正可信状态 '+path+' '+wanted,async t=>{
        const server=await require('./helpers/installation').installation(t);
        const password=crypto.randomUUID()+'Ab9!';
        fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
        await server.start();
        const login=await server.request('/api/verify-password',{password,body:{}});
        const cookie=login.headers.get('set-cookie').split(';')[0];
        if(!wanted)assert.equal((await server.request('/api/trust-device',{cookie,body:{trusted:true}})).status,200);
        const started=Promise.withResolvers(),old=Promise.withResolvers(),fresh=Promise.withResolvers();
        let stalled=false,reads=0;
        const {app,toggle,set,ctx,nodes}=trustControls(async(url,opts)=>{
            if(url==='/api/session')reads++;
            if(url===path&&!stalled){
                stalled=true;
                started.resolve(opts.signal);
                return old.promise; // 模拟已在途且忽略中止的响应
            }
            if(url==='/api/session'&&reads===2)await fresh.promise;
            const response=await fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
            if(url==='/api/trust-device'){await response.json();throw Error('提交后丢回执');}
            return response;
        });
        const advance=adminProbeClock(ctx);
        app.sessionTrusted=toggle.checked=!wanted;
        const task=app.checkAdministratorSync(), original=app.administratorChecking;
        const signal=await started.promise;
        await set(wanted);
        assert.equal(toggle.checked,!wanted);
        assert.equal((await (await server.request('/api/session',{cookie})).json()).trusted,wanted);
        await advance(19999);
        await app.checkAdministratorSync();
        assert.equal(reads,1);
        assert.equal(app.administratorChecking,original);
        await advance(1);
        assert.equal(app.administratorChecking,false);
        assert.equal(signal.aborted,true);
        await task;
        const next=app.checkAdministratorSync(), current=app.administratorChecking;
        assert.equal(reads,2);
        assert.ok(current&&current!==original);
        old.resolve(wanted?Response.json({},{status:401}):Response.json(path==='/api/session'
            ?{authenticated:false,trusted:true}:{revision:999,config:base()}));
        await advance(0);
        assert.equal(app.administratorChecking,current);
        assert.equal(app.authenticated,true);
        assert.equal(app.navigationRevision,1);
        fresh.resolve();
        await next;
        assert.equal(app.administratorChecking,false);
        assert.equal(app.authenticated,true);
        assert.equal(app.sessionTrusted,wanted);
        assert.equal(toggle.checked,wanted);
        assert.match(nodes.get('#trustDeviceHint').textContent,wanted?/30 天/:/24 小时/);
    });
}

for (const path of ['/api/session','/api/admin/navigation']) {
    test('T02owner 退出作废的普通探测在截止前迟到401，保留未知锁和后继探测 '+path,async()=>{
        const old=Promise.withResolvers(),started=Promise.withResolvers(),fresh=Promise.withResolvers();
        let stage='old';
        const {app,nodes}=governance(async url=>{
            if(stage==='old'){
                if(url===path){started.resolve();return old.promise;}
                return Response.json({authenticated:true});
            }
            if(stage==='logout')throw Error('退出和复核均断网');
            return fresh.promise;
        });
        app.syncInviteBatch=[{code:'fixture'}];
        app.showUiDialog=async()=>true;
        const checking=app.checkAdministratorSync();
        await started.promise;
        stage='logout';
        await app.logoutAdmin();
        assert.equal(app.logoutUnknown,true);
        stage='new';
        app.showUiDialog=async()=>false;
        const next=app.checkAdministratorSync(),owner=app.administratorChecking;
        old.resolve(Response.json({},{status:401}));
        await checking;
        assert.equal(app.administratorChecking,owner);
        assert.equal(app.logoutUnknown,true);
        assert.equal(nodes.get('#modalBody').hidden,true);
        assert.equal(app.syncInviteBatch.length,1);
        fresh.resolve(Response.json({authenticated:true}));
        await next;
        assert.equal(app.logoutUnknown,false);
        assert.equal(app.authenticated,true);
    });
}
test('T02owner 当前导航探测的401仍清除管理数据',async()=>{
    const {app}=adminFixture(async url=>url==='/api/session'
        ?Response.json({authenticated:true}):Response.json({},{status:401}));
    app.showUiDialog=async()=>false;
    await app.checkAdministratorSync();
    assert.equal(app.authenticated,false);
    assert.equal(app.siteConfig,null);
});

for(const reset of [true,false])test('T02open 普通探测恢复管理页时首次导航挂起，后续探测可重试 '+reset,async()=>{
    const pending=Promise.withResolvers(),entered=Promise.withResolvers();
    let reads=0;
    const {app,ctx}=adminFixture(async url=>{
        if(url==='/api/session')return Response.json({authenticated:true,trusted:false});
        if(++reads===1){entered.resolve();return pending.promise;}
        return Response.json({revision:5,config:base()});
    });
    const advance=adminProbeClock(ctx);
    app.authenticated=reset;
    app.siteLoaded=false;
    const task=app.checkAdministratorSync(reset);
    await entered.promise;
    await advance(20000);
    assert.equal(app.administratorChecking,false);
    await task;
    assert.equal(app.siteLoaded,false);
    await app.checkAdministratorSync();
    assert.equal(reads,2);
    assert.equal(app.siteLoaded,true);
    assert.equal(app.navigationRevision,5);
    pending.resolve(Response.json({},{status:401}));
    await advance(0);
    assert.equal(app.authenticated,true);
    assert.equal(app.navigationRevision,5);
});

function captureInviteDelivery(ctx) {
    ctx.setTimeout = fn => fn();
    const copies = [], files = [];
    ctx.navigator = {clipboard:{writeText:async text=>copies.push(text)}};
    ctx.Blob = Blob;
    ctx.URL = {createObjectURL:file=>{files.push(file);return 'blob:mock';},revokeObjectURL(){}};
    ctx.document.createElement = () => ({click(){},remove(){}});
    ctx.document.body = {appendChild(){}};
    return {copies,files};
}

for (const mode of ['single','bulk']) for (const outcome of ['success','lost','refused']) {
    test('G03C 隔离 HTTP 已展示批次撤销时停止交付 '+mode+' '+outcome, async t => {
        const {app,API,ctx,nodes} = await isolatedGovernance(t);
        const {copies,files} = captureInviteDelivery(ctx);
        const messages = [], post = API.post.bind(API);
        app.showToast = text => messages.push(text);
        nodes.set('#syncInviteCount',{value:'2'});
        await app.createSyncInvites();
        assert.equal(app.syncInviteBatch.length,2);
        const batch = app.syncInviteBatchText();
        const ids = app.syncInvites.filter(row=>row.state==='unused').map(row=>String(row.id));
        assert.equal(ids.length,2);
        app.syncInviteSelected = new Set(ids);
        const revoke = () => mode==='single' ? app.revokeSyncInvite(ids[0]) : app.revokeSelectedInvites();
        app.confirmAction = async()=>false;
        await revoke();
        assert.equal(app.syncInviteBatchText(),batch);
        app.confirmAction = async()=>true;
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        API.post = async (url,body) => {
            if (!url.endsWith('/revoke')) return post(url,body);
            const response = outcome==='refused' ? null : await post(url,body);
            entered.resolve();
            await release.promise;
            if (outcome!=='success') throw Error('模拟异常');
            return response;
        };
        const task = revoke();
        await entered.promise;
        const live = await API.get('/api/admin/sync-invites');
        assert.equal(live.invites.filter(row=>row.state==='revoked').length,outcome==='refused'?0:mode==='bulk'?2:1);
        await app.copySyncInviteBatch();
        app.downloadSyncInviteBatch();
        const pending = [copies.length,files.length,app.syncInviteBatchText().length,nodes.get('#syncInviteBatch').hidden];
        if (outcome==='success') await app.createSyncInvites(true);
        const next = app.syncInviteBatchText();
        release.resolve();
        await task;
        assert.deepEqual(pending,[0,0,0,true]);
        await app.copySyncInviteBatch();
        app.downloadSyncInviteBatch();
        if (outcome==='success') {
            assert.ok(next && next!==batch);
            assert.deepEqual(copies,[next]);
            assert.equal(files.length,1);
            assert.equal(await files[0].text(),next);
        } else {
            assert.equal(copies.length+files.length,0);
            assert.match(messages.at(-1),/核对/);
            assert.equal(nodes.get('#syncInviteBatch').innerHTML,'');
        }
    });
}

for (const fails of [false,true]) test('G03C 撤销后迟到剪贴板回执保留核对提示 '+fails, async () => {
    const {app,API,ctx} = governance();
    const delayed = Promise.withResolvers(), messages = [];
    app.showToast = text => messages.push(text);
    app.syncInviteBatch = [{code:'synthetic',expiresAt:Date.now()}];
    app.syncInvites = [{id:'one',state:'unused'}];
    ctx.navigator = {clipboard:{writeText:()=>delayed.promise}};
    const copying = app.copySyncInviteBatch();
    API.post = async()=>{throw Error('断网');};
    await app.revokeSyncInvite('one');
    assert.match(messages.at(-1),/核对/);
    const before = messages.slice();
    if (fails) delayed.reject(Error('延迟拒绝'));
    else delayed.resolve();
    await copying;
    assert.deepEqual(messages,before);
});

test('G04C 隔离 HTTP 确认期间另一写入消除部分差异，旧确认零提交', async t => {
    const {app,API,nodes} = await isolatedGovernance(t);
    await app.renderSyncSpaces();
    app.syncPolicyDraft = {creatingPaused:true,syncPaused:true};
    const confirm = Promise.withResolvers(), writes = [], post = API.post.bind(API);
    app.confirmAction = () => confirm.promise;
    API.post = async (url,patch) => {writes.push(structuredClone(patch));return post(url,patch);};
    const saving = app.saveSyncPolicy();
    await post('/api/admin/sync-settings',{creatingPaused:true});
    await app.renderSyncSpaces();
    confirm.resolve(true);
    await saving;
    assert.deepEqual(writes,[]);
    assert.deepEqual(structuredClone(app.syncPolicyDraft),{syncPaused:true});
    assert.equal(nodes.get('#syncPolicyStatus').textContent,'待保存');
    assert.equal(nodes.get('#saveSyncPolicy').disabled,false);
    app.confirmAction = async()=>true;
    await app.saveSyncPolicy();
    assert.deepEqual(writes,[{syncPaused:true}]);
});

for (const mode of ['missing','type','mismatch','success']) test('G04C 隔离 HTTP 策略提交后异常回执保稿 '+mode, async t => {
    const {app,API,nodes} = await isolatedGovernance(t);
    await app.renderSyncSpaces();
    const original = app.syncPolicy, post = API.post.bind(API);
    const draft = app.syncPolicyDraft = {creatingPaused:true,syncPaused:true};
    let writes = 0;
    API.post = async (url,patch) => {
        writes++;
        const result = await post(url,patch);
        if (mode==='missing') delete result.settings.inviteRequired;
        if (mode==='type') result.settings.inviteRequired = 'true';
        if (mode==='mismatch') result.settings.syncPaused = false;
        if (mode==='success') result.success = 'false';
        return result;
    };
    await app.saveSyncPolicy();
    assert.equal(app.policyUnconfirmed,true);
    assert.equal(app.syncPolicy,original);
    assert.equal(app.syncPolicyDraft,draft);
    assert.match(nodes.get('#syncPolicyStatus').textContent,/未确认/);
    await app.renderSyncSpaces();
    assert.equal(app.policyUnconfirmed,false);
    assert.equal(app.syncPolicyDraft,null);
    assert.equal(app.syncPolicy.syncPaused,true);
    await app.saveSyncPolicy();
    assert.equal(writes,1);
});

async function startAdminAt(path, fetch) {
    const f = governance(fetch);
    const {nodes,ctx} = f;
    const events = {renders:0, logins:0, errors:[]};
    ctx.location.pathname = path;
    // 构造期间先挂起自动启动，安装模拟 DOM 后运行原型上的完整 init。
    class Startup extends ctx.window.test.App { init() {} }
    const app = f.app = ctx.window.app = new Startup();
    assert.equal(app.adminPage,true);
    ctx.setInterval = (fn,ms) => { if (ms===30000) events.poll = fn; };
    ctx.document.addEventListener = (name,fn) => {events[name]=fn;};
    const element = () => ({addEventListener(type,fn){this[type]=fn;},focus(){},classList:{toggle(){}}});
    for (const id of ['#modalBackdrop','#saveBtn','#modal .modal-content']) nodes.set(id,element());
    nodes.get('#modal').hidden = true;
    Object.defineProperty(nodes.get('#modalBody'),'innerHTML',{set(markup){
        events.renders++;
        for (const [,id] of markup.matchAll(/id="([^"]+)"/g)) nodes.set('#'+id,element());
    }});
    Object.assign(app,{
        loadScript:async()=>{},applyTheme(){},bindKeyboardViewport(){},mountSiteEditor(){},renderSiteControls(){},
        setSiteView(){},bindAdminTabs(){},selectAdminTab(tab){this.adminTab=tab;},
        paintSyncPolicy(){},paintSyncSpacesBulk(){},syncAdminSelects(){},updateTrustDeviceHint(){},
        notice:async m=>events.errors.push(m),setLocalStatus(){},
        showUiDialog:async({title})=>{
            events.logins++;
            if(title!=='进入管理'||events.logins>1)return false;
            return {values:['synthetic'],choices:{}};
        }
    });
    const advance=adminProbeClock(ctx);
    await ctx.window.test.App.prototype.init.call(app);
    await advance(0);
    assert.equal(typeof events.poll,'function');
    return {...f,events,advance};
}

for (const path of ['/admin','/admin/']) for (const login of [false,true]) {
    test('正式启动 首次导航超时后定时器接管 '+path+' login='+login, async()=>{
        const delayed=Promise.withResolvers();
        let reads=0, verified=!login, signal;
        const {app,events,advance,ctx}=await startAdminAt(path,async(url,opts)=>{
            if(url==='/api/session') return Response.json({authenticated:verified,trusted:false});
            if(url==='/api/verify-password'){verified=true;return Response.json({valid:true,passwordChangeRequired:false});}
            assert.equal(url,'/api/admin/navigation');
            if(++reads===1){
                signal=opts.signal;
                return login ? {ok:true,status:200,json:()=>delayed.promise} : delayed.promise;
            }
            return Response.json({revision:5,config:base()});
        });
        assert.equal(reads,1);
        assert.equal(events.logins,Number(login));
        await advance(19999);
        assert.equal(events.renders,0);
        assert.ok(!signal?.aborted);
        await advance(1);
        events.poll();await advance(0);
        assert.equal(reads,2);
        assert.equal(signal.aborted,true);
        assert.equal(events.renders,1);
        assert.equal(app.navigationRevision,5);
        delayed.resolve(login ? {revision:99,config:base()} : Response.json({},{status:401}));
        await advance(0);
        assert.equal(app.authenticated,true);
        assert.equal(app.navigationRevision,5);
        assert.equal(events.renders,1);
        assert.deepEqual(events.errors,[]);
        assert.equal(ctx.location.href,undefined);
    });
}

for(const late of ['true','false','401','broken']) for(const path of ['/admin','/admin/']){
    test('正式启动 身份旧回执隔离 '+path+' '+late,async()=>{
        const old=Promise.withResolvers(), next=Promise.withResolvers();
        let checks=0;
        const {app,events,advance,ctx,nodes}=await startAdminAt(path,async url=>{
            if(url!=='/api/session')return Response.json({revision:7,config:base()});
            if(++checks===1)return late==='401'?old.promise:{status:200,ok:true,json:()=>old.promise};
            if(checks===2)return Response.json({authenticated:true,trusted:true});
            return next.promise;
        });
        events.visibilitychange();
        await advance(0);
        assert.equal(events.renders,1);
        const batch=[{code:'synthetic'}], draft=base();
        Object.assign(app,{adminTab:'invites',syncInviteBatch:batch,originalSiteDraft:draft,configDirty:true});
        app.siteConfig.theme='dark';
        const field=nodes.get('#syncInviteNote');
        field.value='draft';
        events.poll();await advance(0);
        const probe=app.administratorChecking;
        assert.ok(probe);
        if(late==='broken')old.reject(Error('损坏 JSON'));
        else old.resolve(late==='401'?Response.json({},{status:401}):{authenticated:late==='true',trusted:false});
        await advance(0);
        assert.equal(events.renders,1);
        assert.equal(app.administratorChecking,probe);
        assert.equal(app.authenticated,true);
        assert.equal(app.sessionTrusted,true);
        assert.equal(app.originalSiteDraft,draft);
        assert.equal(app.siteConfig.theme,'dark');
        assert.equal(app.configDirty,true);
        assert.equal(app.syncInviteBatch,batch);
        assert.equal(app.adminTab,'invites');
        assert.equal(nodes.get('#syncInviteNote').value,'draft');
        assert.equal(ctx.location.href,undefined);
        assert.equal(events.logins,0);
        next.resolve(Response.json({authenticated:true,trusted:true}));
        await advance(0);
        assert.equal(app.administratorChecking,false);
    });
}

for (const mode of ['offline','timeout','broken','two-phases']) test('正式启动 身份异常与独立时限 '+mode,async()=>{
    const first=Promise.withResolvers(), nav=Promise.withResolvers();
    let identities=0, signal;
    const {events,advance,app}=await startAdminAt('/admin/',async (url,opts)=>{
        if(url==='/api/session'){
            if(++identities>1)return Response.json({authenticated:true,trusted:false});
            signal=opts.signal;
            return first.promise;
        }
        return nav.promise;
    });
    await advance(19999);
    assert.equal(events.logins,0);
    if(mode==='two-phases'){
        first.resolve(Response.json({authenticated:true,trusted:false}));
        await advance(0);
        await advance(19999);
        assert.equal(events.renders,0);
        assert.equal(identities,1);
    }else{
        if(mode==='offline')first.reject(Error('网络中断'));
        if(mode==='broken')first.resolve(new Response('{'));
        await advance(1);
        assert.equal(events.logins,0);
        assert.equal(events.renders,0);
        if(mode==='timeout')assert.equal(signal.aborted,true);
        events.poll();await advance(0);
        assert.equal(identities,2);
    }
    nav.resolve(Response.json({revision:8,config:base()}));
    await advance(0);
    assert.equal(events.renders,1);
    assert.equal(app.navigationRevision,8);
    assert.deepEqual(events.errors,[]);
});


for (const path of ['/admin','/admin/']) test('正式启动 隔离 HTTP 首次导航正文超时恢复和当前 401 '+path, async t=>{
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    assert.equal((await server.request(path)).status,200);
    const login=await server.request('/api/verify-password',{password,body:{}});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const first=Promise.withResolvers(), release=Promise.withResolvers(), done=Promise.withResolvers();
    const reads=[];
    const {app,events,advance}=await startAdminAt(path,async(url,opts)=>{
        const response=await fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if(url==='/api/session')return response;
        reads.push(response.status);
        const json=response.json.bind(response);
        response.json=async()=>{
            const result=await json();
            if(reads.length===1){first.resolve(result.revision);await release.promise;}
            else done.resolve();
            return result;
        };
        return response;
    });
    const revision=await first.promise;
    await advance(20000);
    events.poll();
    await done.promise;
    await advance(0);
    assert.equal(events.renders,1);
    assert.equal(app.navigationRevision,revision);
    app.configDirty=true;
    release.resolve();
    await advance(0);
    assert.equal(app.configDirty,true);
    assert.equal(events.renders,1);
    assert.deepEqual(reads,[200,200]);
    // 在确认会话后、导航读取前使授权失效，正式请求封装应处理当前 401。
    const original=app.probeAdminNavigation.bind(app);
    app.probeAdminNavigation=async probe=>{
        assert.equal((await server.request('/api/logout',{cookie,body:{}})).status,200);
        return original(probe);
    };
    await app.checkAdministratorSync();
    assert.deepEqual(reads,[200,200,401]);
    assert.equal(app.authenticated,false);
    assert.equal(app.siteConfig,null);
    assert.equal(app.configDirty,false);
    assert.equal(events.renders,1);
});

test('正式启动 当前首次导航 401 执行失效清理，禁止自动重开',async()=>{
    const {app,events,ctx}=await startAdminAt('/admin',async url=>url==='/api/session'
        ? Response.json({authenticated:true,trusted:true}) : Response.json({},{status:401}));
    assert.equal(events.renders,0);
    assert.equal(events.logins,1);
    assert.equal(app.authenticated,false);
    assert.equal(app.sessionTrusted,false);
    assert.equal(app.siteLoaded,false);
    assert.equal(app.administratorChecking,false);
    assert.equal(ctx.location.href,'/classic/');
});

test('正式启动 超时身份在下一轮打开后迟到 401 保留管理输入',async()=>{
    const delayed=Promise.withResolvers();
    let checks=0;
    const {app,events,advance}=await startAdminAt('/admin/',async url=>{
        if(url!=='/api/session')return Response.json({revision:9,config:base()});
        if(++checks===1)return delayed.promise;
        return Response.json({authenticated:true,trusted:true});
    });
    await advance(20000);
    assert.equal(app.administratorChecking,false);
    events.poll();
    await advance(0);
    assert.equal(events.renders,1);
    app.configDirty=true;
    delayed.resolve(Response.json({},{status:401}));
    await advance(0);
    assert.equal(app.authenticated,true);
    assert.equal(app.configDirty,true);
    assert.equal(app.sessionTrusted,true);
    assert.equal(events.logins,0);
    assert.equal(events.renders,1);
});

function extensionPanel(){
    const f=adminFixture();
    for(const id of ['accountPreferences','behaviorPreferences','adminDisplayName','guestEditing','showClock',
        'saveName','saveBehavior','discardName','discardBehavior','logoutAllBtn']){
        f.nodes.set('#'+id,{hidden:true});
    }
    f.app.updateConfigStatus=()=>{};
    const settings={revision:1,displayName:'管理员',guestEditing:true,showClock:true,canLogoutAll:true};
    f.API.get=async()=>structuredClone(settings);
    f.API.post=async(route,body)=>{
        f.posts.push([route,structuredClone(body)]);
        return {...settings,...body.changes,revision:body.revision+1};
    };
    return {...f,settings,node:id=>f.nodes.get('#'+id)};
}
test('扩展控件 缺能力与过期身份保持隐藏',async()=>{
    for(const mode of ['missing','malformed','stale']){
        const {app,API,node,settings}=extensionPanel();
        API.get=async()=>{
            if(mode==='missing')throw Object.assign(Error(),{status:404});
            if(mode==='stale')app.privateEpoch++;
            return {...settings,showClock:mode==='malformed'?'false':true};
        };
        await app.loadAdminPreferences();
        for(const id of ['accountPreferences','behaviorPreferences','logoutAllBtn'])assert.equal(node(id).hidden,true);
    }
});
test('扩展控件 两区分别提交且保留另一草稿，失败后可核对放弃',async()=>{
    const {app,API,node,posts,settings}=extensionPanel();
    await app.loadAdminPreferences();
    for(const id of ['accountPreferences','behaviorPreferences','logoutAllBtn'])assert.equal(node(id).hidden,false);
    const initial=structuredClone(app.siteConfig);
    node('adminDisplayName').value='  合成管理员  ';node('adminDisplayName').oninput();
    node('showClock').checked=false;node('showClock').onchange();
    assert.ok(app.hasAdministratorDraft());
    await node('saveName').onclick();
    assert.deepEqual(posts,[['/api/admin/preferences',{revision:1,changes:{displayName:'合成管理员'}}]]);
    assert.equal(node('showClock').checked,false);
    assert.equal(node('saveName').disabled,true);
    assert.ok(app.hasAdministratorDraft());
    API.post=async()=>{throw Object.assign(Error('冲突'),{status:409});};
    API.get=async()=>({...settings,revision:3,displayName:'更新名称'});
    await node('saveBehavior').onclick();
    assert.equal(node('adminDisplayName').value,'更新名称');
    assert.equal(node('showClock').checked,false);
    assert.ok(app.hasAdministratorDraft());
    node('discardBehavior').onclick();
    assert.equal(node('showClock').checked,true);
    assert.ok(!app.hasAdministratorDraft());
    assert.deepEqual(app.siteConfig,initial);
});
test('扩展控件 全部退出确认、取消及成功清除私有状态',async()=>{
    const {app,API,node,posts}=extensionPanel();
    await app.loadAdminPreferences();
    let confirmed=false;
    app.showUiDialog=async opts=>{assert.match(opts.message,/本机/);assert.equal(opts.danger,true);return confirmed;};
    app.notifyIdentityChanged=()=>{};
    app.syncInviteBatch=['private'];
    API.post=async(route,body)=>{posts.push([route,structuredClone(body)]);return {success:true,revoked:2};};
    await node('logoutAllBtn').onclick();
    assert.equal(posts.length,0);
    confirmed=true;
    await node('logoutAllBtn').onclick();
    assert.deepEqual(posts,[['/api/admin/sessions/revoke-all',{confirm:true}]]);
    assert.equal(app.authenticated,false);
    assert.equal(app.adminPreferences,null);
    assert.equal(app.syncInviteBatch,null);
});

test('扩展控件 模拟正式离页监听，保存期间互斥，失效回执不能污染后继会话',async()=>{
    const {app,API,node,nodes,ctx}=extensionPanel();
    const events={};
    ctx.window.addEventListener=(key,fn)=>{events[key]=fn;};
    ctx.setInterval=()=>0;
    app.bindKeyboardViewport=()=>{};
    nodes.set('#modalBackdrop',{});nodes.set('#saveBtn',{});
    nodes.set('#modal .modal-content',{addEventListener(){}});
    app.bind();
    const blocked=()=>{
        const event={preventDefault(){this.stopped=true;}};
        events.beforeunload(event);
        return event.stopped===true && event.returnValue==='';
    };
    await app.loadAdminPreferences();
    assert.equal(blocked(),false);
    node('guestEditing').checked=false;node('guestEditing').onchange();
    assert.equal(blocked(),true);
    const wait=Promise.withResolvers();
    API.post=()=>wait.promise;
    const saving=node('saveBehavior').onclick();
    assert.equal(blocked(),true);
    assert.equal(node('guestEditing').disabled,true);
    assert.equal(await app.closeAdmin(),false);
    app.showUiDialog=()=>assert.fail('保存中不应打开其他确认');
    await app.logoutAdmin(true);await app.changePassword();
    app.clearPrivateState();
    app.authenticated=true;
    await app.loadAdminPreferences();
    wait.resolve({revision:2,displayName:'旧会话',guestEditing:false,showClock:true});
    await saving;
    assert.equal(node('adminDisplayName').value,'管理员');
    assert.equal(node('guestEditing').checked,true);
    assert.equal(blocked(),false);
});

test('扩展控件 隔离 HTTP 正式客户端全部退出保留两个空间各两设备',async t=>{
    const {app,nodes,server,users,get}=await isolatedGovernance(t);
    for(const id of ['accountPreferences','behaviorPreferences','adminDisplayName','guestEditing','showClock',
        'saveName','saveBehavior','discardName','discardBehavior','logoutAllBtn'])nodes.set('#'+id,{hidden:true});
    const before=await Promise.all(users.flat().map(async d=>(await get(d)).json()));
    await app.loadAdminPreferences();
    const name=nodes.get('#adminDisplayName');
    name.value='本机显示名称';name.oninput();
    await nodes.get('#saveName').onclick();
    assert.equal(app.adminPreferences.saved.displayName,name.value);
    const guest=nodes.get('#guestEditing');
    guest.checked=false;guest.onchange();
    await nodes.get('#saveBehavior').onclick();
    assert.equal(await (await server.request('/site-defaults.css')).text(),':root{--pabu-show-clock:1;--pabu-guest-editing:0}');
    app.showUiDialog=async()=>true;
    app.notifyIdentityChanged=()=>{};
    await nodes.get('#logoutAllBtn').onclick();
    assert.equal(app.authenticated,false);
    for(const [i,device] of users.flat().entries()){
        const response=await get(device);
        assert.equal(response.status,200);
        assert.deepEqual(await response.json(),before[i]);
    }
});

test('扩展控件 真实模板按分区隐藏新增能力，保留原安全入口与布尔滑动开关',()=>{
    const {app,nodes}=adminFixture();
    delete app.renderAdminPanel;
    const host=nodes.get('#modalBody'),stop=Error('模板已完成');
    let markup;
    Object.defineProperty(host,'innerHTML',{set(value){markup=value;throw stop;}});
    assert.throws(()=>app.renderAdminPanel(),stop);
    const account=markup.slice(markup.indexOf('id="adminPanelAccount"'));
    const settings=markup.slice(markup.indexOf('id="adminPanelSettings"'),markup.indexOf('id="adminPanelSync"'));
    for(const id of ['accountPreferences','logoutAllBtn'])assert.match(account,new RegExp('id="'+id+'" hidden'));
    for(const id of ['logoutBtn','changePasswordBtn','trustDeviceToggle'])assert.ok(account.includes('id="'+id+'"'));
    assert.match(settings,/id="behaviorPreferences" hidden/);
    for(const [panel,group] of [[account,'Name'],[settings,'Behavior']]){
        assert.ok(panel.includes('role="status" id="status'+group+'"'));
        assert.ok(panel.includes('id="retry'+group+'" hidden'));
    }
    for(const id of ['guestEditing','showClock']){
        assert.ok(settings.includes('class="toggle-switch"><input type="checkbox" id="'+id+'"><span class="toggle-slider"'));
    }
});

test('扩展控件 只读已保存名称独立于输入，旧版缺少撤销能力时隐藏全部退出',async()=>{
    const {app,node,nodes,API,settings}=extensionPanel();
    nodes.set('#savedDisplayName',{});
    API.get=async()=>({...settings,canLogoutAll:false});
    await app.loadAdminPreferences();
    assert.equal(node('savedDisplayName').textContent,'管理员');
    const field=node('adminDisplayName');
    field.value='<示例名称>';field.oninput();
    assert.equal(node('savedDisplayName').textContent,'管理员');
    API.post=async()=>({...settings,revision:2,displayName:'<示例名称>',canLogoutAll:false});
    await node('saveName').onclick();
    assert.equal(node('savedDisplayName').textContent,'<示例名称>');
    assert.equal(node('logoutAllBtn').hidden,true);
    app.showUiDialog=()=>assert.fail('无能力时不得执行');
    await node('logoutAllBtn').onclick();
});

test('扩展控件 全部退出与复核回执均丢失时锁定原私有界面',async()=>{
    const {app,API,node}=extensionPanel();
    await app.loadAdminPreferences();
    app.showUiDialog=async()=>true;
    API.post=API.get=async()=>{throw Error('模拟离线');};
    await node('logoutAllBtn').onclick();
    assert.equal(app.logoutUnknown,true);
    assert.equal(node('modalBody').hidden,true);
    assert.equal(node('modalBody').inert,true);
});

for (const phase of ['首读','刷新','确认']) for (const fault of ['缺字段','类型错误']) {
    test('G04D 隔离 HTTP ' + phase + fault + '保持邀请码策略', async t => {
        const {app,API,nodes} = await isolatedGovernance(t);
        const read = API.get.bind(API), post = API.post.bind(API), writes = [];
        const retry = {hidden:true};
        nodes.set('#retrySyncPolicy',retry);
        const actual = async () => (await read('/api/admin/sync-settings')).settings;
        assert.equal((await actual()).inviteRequired,true);
        API.post = async (url,patch) => {
            writes.push(structuredClone(patch));
            return post(url,patch);
        };
        if (phase !== '首读') {
            await app.renderSyncSpaces();
            nodes.get('#syncCreatingPaused').checked = true;
            app.editSyncPolicy();
        }
        const original = app.syncPolicy, draft = app.syncPolicyDraft;
        const confirm = Promise.withResolvers();
        if (phase === '确认') app.confirmAction = () => confirm.promise;
        const saving = phase === '确认' && app.saveSyncPolicy();
        API.get = async url => {
            const data = await read(url);
            if (fault === '缺字段') delete data.settings.inviteRequired;
            else data.settings.inviteRequired = 'false';
            if (phase !== '首读') data.settings.creatingPaused = true;
            return data;
        };
        await app.renderSyncSpaces();
        API.get = read;
        if (phase === '首读') {
            nodes.get('#syncCreatingPaused').checked = true;
            app.editSyncPolicy();
            await app.saveSyncPolicy();
            const remote = await actual();
            assert.deepEqual({writes,invite:remote.inviteRequired},{writes:[],invite:true});
            assert.ok(!app.syncPolicy);
            assert.equal(nodes.get('#syncCreatingPaused').disabled,true);
            assert.match(nodes.get('#syncPolicyStatus').textContent,/失败/);
        } else {
            assert.equal(app.syncPolicy,original);
            assert.equal(app.syncPolicyDraft,draft);
            assert.equal(nodes.get('#syncInviteRequired').checked,true);
            assert.equal(nodes.get('#syncCreatingPaused').checked,true);
        }
        assert.equal(retry.hidden,false);
        confirm.resolve(true);
        await saving;
        await app.renderSyncSpaces();
        assert.equal(retry.hidden,true);
        if (phase === '首读') {
            nodes.get('#syncCreatingPaused').checked = true;
            app.editSyncPolicy();
        }
        await app.saveSyncPolicy();
        assert.deepEqual(writes,[{creatingPaused:true}]);
        const remote = await actual();
        assert.equal(remote.inviteRequired,true);
        assert.equal(remote.creatingPaused,true);
        assert.equal(remote.syncPaused,false);
    });
}

// 正式启动、人工时钟及真实隔离服务。仅在测试进程中传递合成会话。
async function recoveryServer(t, path) {
    const server = await require('./helpers/installation').installation(t);
    const password = crypto.randomUUID() + 'Ab9!';
    fs.writeFileSync(server.dir + '/.admin-password.json', JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    assert.equal((await server.request(path)).status,200);
    let cookie = '';
    const request = async (url,opts={}) => {
        const response = await fetch(server.base + url,{...opts,headers:{...opts.headers,
            Origin:server.base,Cookie:cookie,'User-Agent':'pabu-auth-test'}});
        if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        return response;
    };
    return {password,request};
}

for (const path of ['/admin','/admin/']) for (const retry of [true,false]) {
    test('正式启动 R58A 隔离 HTTP 恢复导航 401 后失效交互独占 '+path+' retry='+retry, {timeout:10000}, async t => {
        const {request,password} = await recoveryServer(t,path);
        const login = await request('/api/verify-password',{method:'POST',headers:{
            'X-Pabu-Request':'1','X-Admin-Password':password,'Content-Type':'application/json'},body:'{}'});
        assert.equal(login.status,200);
        const started = Promise.withResolvers(), delayed = Promise.withResolvers();
        const choice = Promise.withResolvers(), navigation = [];
        const {app,advance,events,ctx} = await startAdminAt(path,async(url,opts)=>{
            if (url !== '/api/admin/navigation') return request(url,opts);
            if (navigation.length === 1) {
                const logout = await request('/api/logout',{method:'POST',headers:{
                    'X-Pabu-Request':'1','Content-Type':'application/json'},body:'{}'});
                assert.equal(logout.status,200);
            }
            const response = await request(url,opts);
            navigation.push(response.status);
            if (navigation.length === 1) {
                await response.json();
                started.resolve();
                return delayed.promise;
            }
            return response;
        });
        const dialogs = [];
        let expiry;
        const expire = app.expirePrivateState.bind(app);
        app.expirePrivateState = () => (expiry = expire());
        app.showUiDialog = async ({title}) => {
            dialogs.push(title);
            if (title === '登录已失效') return choice.promise;
            return {values:[password],choices:{}};
        };
        await started.promise;
        await advance(20000);
        assert.equal(app.reopenAdmin,true);
        app.configDirty = true;
        app.syncInviteBatch = ['synthetic'];
        await app.checkAdministratorSync();
        assert.deepEqual(navigation,[200,401]);
        assert.equal(app.authenticated,false);
        assert.equal(app.configDirty,false);
        assert.equal(app.syncInviteBatch,null);
        await app.checkAdministratorSync();
        await app.checkAdministratorSync();
        assert.deepEqual(dialogs,['登录已失效']);
        assert.equal(app.reopenAdmin,false);
        assert.equal(ctx.location.href,undefined);
        assert.equal(events.renders,0);
        choice.resolve(retry);
        await expiry;
        await advance(0);
        delayed.resolve(Response.json({revision:999,config:base()}));
        await advance(0);
        assert.deepEqual(dialogs,retry ? ['登录已失效','进入管理'] : ['登录已失效']);
        assert.equal(events.renders,Number(retry));
        assert.equal(ctx.location.href,retry ? undefined : '/classic/');
        assert.equal(app.authenticated,retry);
        assert.notEqual(app.navigationRevision,999);
    });
}

for (const path of ['/admin','/admin/']) for (const mode of ['接管断网','接管中止','接管取消','首次断网']) {
    test('正式启动 R58B 隔离 HTTP 匿名密码请求恢复 '+path+' '+mode, {timeout:10000}, async t => {
        const {request,password} = await recoveryServer(t,path);
        const initial = Promise.withResolvers(), again = Promise.withResolvers();
        const failed = Promise.withResolvers();
        const takeover = mode.startsWith('接管');
        let sessions = 0, attempts = 0, prompts = 0, navigations = 0;
        const {app,events,ctx,advance} = await startAdminAt(path,async(url,opts)=>{
            if (url === '/api/session' && ++sessions === 1) return initial.promise;
            if (url === '/api/verify-password' && ++attempts === 1) {
                try {
                    if (mode === '接管中止') return await request(url,{...opts,signal:AbortSignal.abort()});
                    throw new TypeError('synthetic network failure');
                } finally { failed.resolve(); }
            }
            if (url === '/api/admin/navigation') navigations++;
            return request(url,opts);
        });
        const entry = {values:[password],choices:{}};
        app.showUiDialog = async ({title}) => {
            assert.equal(title,'进入管理');
            if (++prompts === 1) return entry;
            if (mode === '接管取消') return null;
            return again.promise;
        };
        let opening;
        if (takeover) {
            await advance(20000);
            assert.equal(app.reopenAdmin,true);
            opening = app.checkAdministratorSync();
        } else {
            const open = app.openAdmin.bind(app);
            app.openAdmin = () => (opening = open());
            initial.resolve(await request('/api/session'));
        }
        // 等首个验证请求失败后再交付第二次输入。
        await failed.promise;
        await advance(0);
        assert.equal(attempts,1);
        assert.match(events.errors.join(' '),/登录.*(网络|重新|重试)/);
        assert.equal(prompts,2);
        assert.equal(events.renders,0);
        assert.equal(app.authenticated,false);
        if (takeover) initial.resolve(Response.json({authenticated:true,trusted:true}));
        await advance(0);
        assert.equal(ctx.location.href,mode === '接管取消' ? '/classic/' : undefined);
        assert.equal(attempts,1);
        again.resolve(entry);
        await opening;
        await advance(0);
        const success = mode !== '接管取消';
        assert.equal(attempts,success ? 2 : 1);
        assert.equal(navigations,Number(success));
        assert.equal(events.renders,Number(success));
        assert.equal(app.authenticated,success);
        assert.equal(app.sessionTrusted,false);
        assert.equal(app.administratorChecking,false);
        assert.equal((await (await request('/api/session')).json()).authenticated,success);
        if (success) {
            await app.checkAdministratorSync();
            assert.equal(events.renders,1);
            assert.equal(prompts,2);
        }
    });
}

for (const path of ['/admin','/admin/']) for (const action of [true,false]) {
    test('正式启动 R58A 有效探测接管后失效框迟到选择 '+path+' '+action, async () => {
        const choice = Promise.withResolvers();
        let reads = 0;
        const {app,events,advance,ctx} = await startAdminAt(path,async url=>{
            if (url === '/api/session') return Response.json({authenticated:true,trusted:true});
            if (++reads === 1) return new Promise(()=>{});
            if (reads === 2) return Response.json({},{status:401});
            return Response.json({revision:7,config:base()});
        });
        await advance(20000);
        app.showUiDialog = ({title}) => {
            assert.equal(title,'登录已失效');
            return choice.promise;
        };
        await app.checkAdministratorSync();
        assert.equal(app.authenticated,false);
        await app.checkAdministratorSync();
        assert.equal(events.renders,1);
        app.configDirty = true;
        choice.resolve(action);
        await advance(0);
        assert.equal(events.renders,1);
        assert.equal(ctx.location.href,undefined);
        assert.equal(app.authenticated,true);
        assert.equal(app.configDirty,true);
    });
}

for (const path of ['/admin','/admin/']) for (const stage of ['提示','重输','验证']) {
    test('正式启动 R58B 有效探测接管后旧登录流程退出 '+path+' '+stage, async () => {
        const pending = Promise.withResolvers();
        const initial = Promise.withResolvers();
        let attempts = 0, prompts = 0, sessions = 0, task;
        const {app,advance,events,ctx} = await startAdminAt(path,async url=>{
            if (url === '/api/session') return ++sessions === 1 ? initial.promise : Response.json({authenticated:true,trusted:true});
            if (url === '/api/verify-password') {
                if (++attempts === 1) throw Error('network');
                return pending.promise;
            }
            return Response.json({revision:7,config:base()});
        });
        if (stage === '提示') app.notice = () => pending.promise;
        app.showUiDialog = async () => {
            prompts++;
            if (stage === '重输' && prompts === 2) return pending.promise;
            return {values:['synthetic'],choices:{}};
        };
        const open = app.openAdmin.bind(app);
        app.openAdmin = () => {
            const opening = open();
            task ??= opening;
            return opening;
        };
        initial.resolve(Response.json({authenticated:false}));
        await advance(0);
        assert.equal(attempts,stage === '验证' ? 2 : 1);
        assert.equal(ctx.location.href,undefined);
        await app.checkAdministratorSync();
        assert.equal(events.renders,1);
        app.configDirty = true;
        pending.resolve(stage === '验证' ? Response.json({valid:true}) : null);
        await task;
        assert.equal(ctx.location.href,undefined);
        assert.equal(events.renders,1);
        assert.equal(app.configDirty,true);
        assert.equal(app.sessionTrusted,true);
        assert.equal(prompts,stage === '提示' ? 1 : 2);
    });
}

async function extensionBeforeLoad(t){
    const server=await require('./helpers/installation').installation(t);
    const password=crypto.randomUUID()+'Ab9!';
    fs.writeFileSync(server.dir+'/.admin-password.json',JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    await server.start();
    const login=async()=>{
        const r=await server.request('/api/verify-password',{password,body:{}});
        assert.equal(r.status,200);
        return r.headers.get('set-cookie').split(';')[0];
    };
    const a=await login(), b=await login();
    assert.notEqual(a,b);
    const network={};
    const f=adminFixture((url,opts)=>{
        const send=()=>fetch(server.base+url,{...opts,headers:{...opts.headers,Origin:server.base,Cookie:a,'User-Agent':'pabu-auth-test'}});
        return network.handle?network.handle(url,opts,send):send();
    });
    const node=id=>f.nodes.get('#'+id);
    for(const id of ['accountPreferences','behaviorPreferences','adminDisplayName','savedDisplayName','guestEditing','showClock',
        'saveName','saveBehavior','discardName','discardBehavior','logoutAllBtn','retryName','retryBehavior','statusName','statusBehavior'])
        f.nodes.set('#'+id,{hidden:true});
    const notices=[];
    Object.assign(f.app,{showToast:text=>notices.push(text),notifyIdentityChanged(){},
        showUiDialog:async opts=>{notices.push(opts.message);return opts.danger===true;}});
    const permission=async cookie=>(await server.request('/api/admin/preferences',{cookie})).status;
    return {...f,a,b,server,network,node,notices,permission};
}

async function extensionSessions(t){
    const f=await extensionBeforeLoad(t);
    await f.app.loadAdminPreferences();
    assert.equal(f.node('logoutAllBtn').hidden,false);
    return f;
}

for(const mode of ['未送达','401','提交后丢失','断网恢复匿名','断网恢复登录','损坏计数','成功']){
    test('AE01 双会话隔离 HTTP '+mode,async t=>{
        const {app,a,b,server,network,node,notices,permission}=await extensionSessions(t);
        app.syncInviteBatch=['synthetic'];
        const localLogout=async()=>assert.equal((await server.request('/api/logout',{cookie:a,body:{}})).status,200);
        let offline=false;
        network.handle=async(url,opts,send)=>{
            if(offline)throw Error('离线');
            if(!url.endsWith('/revoke-all'))return send();
            if(mode==='未送达'){await localLogout();throw Error('未到达');}
            if(mode==='401'){await localLogout();return send();}
            if(mode==='损坏计数')return Response.json({success:true,revoked:-1});
            if(mode==='成功')return send();
            if(mode!=='断网恢复登录')assert.equal((await send()).status,200);
            offline=mode.startsWith('断网');
            throw Error('未收到回执');
        };
        await node('logoutAllBtn').onclick();
        if(offline){
            assert.equal(app.logoutUnknown,true);
            assert.equal(node('modalBody').inert,true);
            await app.checkAdministratorSync();
            assert.equal(node('modalBody').hidden,true);
            offline=false;
            notices.length=0;
            await app.checkAdministratorSync();
        }
        const active=['断网恢复登录','损坏计数'].includes(mode);
        const revoked=['提交后丢失','断网恢复匿名','成功'].includes(mode);
        assert.equal(await permission(a),active?200:401);
        assert.equal(await permission(b),revoked?401:200);
        assert.equal(app.authenticated,active);
        assert.equal(!!app.logoutUnknown,false);
        if(active)assert.deepEqual(app.syncInviteBatch,['synthetic']);
        else {
            assert.equal(app.syncInviteBatch,null);
            assert.equal(app.adminPreferences,null);
            assert.ok(node('modalBody').empty);
        }
        if(mode==='成功')assert.doesNotMatch(notices.join(' '),/全部.*未确认/);
        else assert.match(notices.join(' '),/全部.{0,16}未确认/);
    });
}

for(const late of [false,true])test('AE01 回执检查 '+(late?'跨身份成功':'非成功状态带成功正文'),async t=>{
    const {app,server,a,b,node,network,permission,notices}=await extensionSessions(t);
    const start=Promise.withResolvers(),release=Promise.withResolvers();
    network.handle=async(url,opts,send)=>{
        if(!url.endsWith('/revoke-all'))return send();
        if(!late)return Response.json({success:true,revoked:2},{status:503});
        const result=await send();
        start.resolve();await release.promise;
        return result;
    };
    const task=node('logoutAllBtn').onclick();
    if(late){
        await start.promise;
        app.clearPrivateState();
        app.authenticated=true;
        app.syncInviteBatch=['new'];
        release.resolve();
    }
    await task;
    assert.equal(await permission(a),late?401:200);
    assert.equal(await permission(b),late?401:200);
    assert.equal(app.authenticated,true);
    if(late)assert.deepEqual(app.syncInviteBatch,['new']);
    else assert.match(notices.join(' '),/全部.{0,16}未确认/);
});

for(const mode of ['丢回执','损坏','超时','持续断网','跨身份','401','失败状态伪成功','名称']){
    test('AE02 双会话设置核对 '+mode,async t=>{
        const {app,a,b,node,server,network,permission}=await extensionSessions(t);
        const name=mode==='名称';
        const group=name?'Name':'Behavior';
        const read=async()=> (await server.request('/api/admin/preferences',{cookie:b})).json();
        const original=app.siteConfig;
        app.siteConfig.categories[0].name='导航草稿';
        app.configDirty=true;
        app.syncPolicyDraft={creatingPaused:true};
        node('adminDisplayName').value='名称草稿';node('adminDisplayName').oninput();
        node('guestEditing').checked=false;node('guestEditing').onchange();
        let gets=0,posts=0,offline=mode==='持续断网';
        const entered=Promise.withResolvers(),release=Promise.withResolvers();
        network.handle=async(url,opts,send)=>{
            if(url!=='/api/admin/preferences')return send();
            if(opts.method==='POST'){
                posts++;
                if(mode==='失败状态伪成功')return Response.json({...await read(),guestEditing:false,revision:2},{status:503});
                const result=await send();
                assert.equal(result.status,200);
                if(mode==='损坏')return new Response('{');
                if(mode==='401')await server.request('/api/logout',{cookie:a,body:{}});
                throw mode==='超时'?new DOMException('超时','TimeoutError'):Error('回执丢失');
            }
            gets++;
            if(offline)throw Error('断网');
            const r=await send();
            if(mode==='跨身份'){entered.resolve();await release.promise;}
            return r;
        };
        const saving=node('save'+group).onclick();
        if(mode==='跨身份'){
            await Promise.race([entered.promise,saving]);
            assert.equal(gets,1);
            app.clearPrivateState();
            app.authenticated=true;
            app.adminPreferences={saved:{displayName:'新身份'}};
            node('adminDisplayName').value='新草稿';
            release.resolve();await saving;
            assert.equal(node('adminDisplayName').value,'新草稿');
            assert.equal(app.adminPreferences.saved.displayName,'新身份');
            return;
        }
        await saving;
        assert.equal(await permission(b),200);
        assert.equal(posts,1);
        assert.equal(gets,1);
        if(mode==='401'){
            assert.equal(app.authenticated,false);
            assert.equal(app.adminPreferences,null);
            return;
        }
        if(offline){
            assert.match(node('statusBehavior').textContent,/未确认/);
            assert.equal(node('retryBehavior').hidden,false);
            assert.ok(node('discardBehavior').disabled&&node('saveBehavior').disabled);
            node('discardBehavior').onclick();
            await node('saveBehavior').onclick();
            assert.equal(posts,1);
            assert.equal(node('guestEditing').checked,false);
            await node('retryBehavior').onclick();
            assert.equal(gets,2);
            offline=false;
            const load=app.loadAdminPreferences.bind(app);
            let checking;
            app.loadAdminPreferences=()=>checking=load();
            app.selectAdminTab('site');
            app.selectAdminTab('settings');
            await checking;
            assert.equal(gets,3);
        }
        assert.deepEqual(structuredClone(app.adminPreferences.saved),await read());
        assert.equal(node('adminDisplayName').value,'名称草稿');
        assert.equal(node('guestEditing').checked,false);
        assert.equal(node('save'+group).disabled,mode!=='失败状态伪成功');
        assert.equal(node('save'+(name?'Behavior':'Name')).disabled,false);
        assert.equal(app.siteConfig,original);
        assert.equal(app.siteConfig.categories[0].name,'导航草稿');
        assert.deepEqual(app.syncPolicyDraft,{creatingPaused:true});
        assert.equal(node('retry'+group).hidden,true);
    });
}

test('AE02 分区状态分别标明导航与站点行为',async t=>{
    const {app,node,nodes}=await extensionSessions(t);
    nodes.set('#configSaveStatus',{dataset:{}});
    app.selectAdminTab('settings');
    node('showClock').checked=false;
    node('showClock').onchange();
    assert.match(node('statusBehavior').textContent,/待保存/);
    assert.match(node('configSaveStatus').textContent,/导航.*版本/);
    node('discardBehavior').onclick();
    assert.match(node('statusBehavior').textContent,/已保存/);
    app.siteConfig.theme='dark';
    app.markConfigDirty();
    assert.match(node('configSaveStatus').textContent,/导航.*未保存/);
    assert.match(node('statusBehavior').textContent,/已保存/);
});

test('AE02 改密取消时说明清稿范围并保留名称草稿',async()=>{
    const {app,node}=extensionPanel();
    await app.loadAdminPreferences();
    node('adminDisplayName').value='模拟草稿';node('adminDisplayName').oninput();
    let message;
    app.showUiDialog=async opts=>{message=opts.message;return null;};
    await app.changePassword();
    for(const field of ['站点导航','系统设置','同步策略','显示名称','站点行为','暂存原稿'])assert.ok(message.includes(field),field);
    assert.equal(app.adminPreferences.changes.displayName,'模拟草稿');
});

for (const independent of [false,true]) for (const refresh of [false,true]) {
    test('G70-01 ' + (independent ? '独立概览' : '同步用户') + (refresh ? '刷新' : '首读'), async () => {
        const {app,API,nodes} = governance();
        const complete = {syncPaused:true, creatingPaused:false, inviteRequired:true};
        let settings = complete;
        API.get = async url => url === '/api/health' ? {status:'ok'} :
            {settings,usage:{devices:4},page:{total:2},spaces:[]};
        const render = async () => {
            if (independent) await app.renderAdminOverview();
            else await app.renderSyncSpaces();
            return nodes.get(independent ? '#adminOverview' : '#syncOverview').innerHTML;
        };
        if (refresh) await app.renderSyncSpaces();
        const draft = app.syncPolicyDraft = {creatingPaused:true};
        const baseline = app.syncPolicy;
        for (settings of [{syncPaused:true,creatingPaused:false},{...complete,syncPaused:'false'},undefined]) {
            const html = await render();
            assert.match(html,/策略未确认/);
            assert.doesNotMatch(html,/>正常<|已暂停|暂停新建|无需邀请码|需要邀请码/);
            assert.match(html,/>4<\/b>/);
            if (independent) assert.match(html,/HTTP 服务可达.*已停用 2/);
            assert.equal(app.syncPolicy,baseline);
            assert.equal(app.syncPolicyDraft,draft);
        }
        settings = complete;
        const html = await render();
        assert.match(html,/已暂停/);
        if (independent) assert.match(html,/需要邀请码/);
        assert.equal(app.syncPolicyDraft,draft);
    });
}

test('G70-01 隔离 HTTP 总暂停时残缺读取及网络中断', async t => {
    const {app,API,nodes} = await isolatedGovernance(t);
    await API.post('/api/admin/sync-settings',{syncPaused:true});
    const get = API.get.bind(API);
    let fault = 'missing';
    API.get = async url => {
        if (fault === 'offline') throw Error('模拟断网');
        const data = await get(url);
        if (data.settings && fault === 'missing') delete data.settings.inviteRequired;
        return data;
    };
    for (fault of ['missing',null,'offline',null]) {
        await app.renderSyncSpaces();
        assert.match(nodes.get('#syncOverview').innerHTML,fault ? /策略未确认/ : /已暂停/);
    }
});

for (const failed of ['updated','disabled']) test('G70-01 独立概览请求失败仍区分健康与策略 ' + failed, async () => {
    const {app,API,nodes} = governance();
    const draft = app.syncPolicyDraft = {creatingPaused:true};
    API.get = async path => {
        if (path === '/api/health') return {status:'ok'};
        if (path.includes(failed)) throw Error('模拟限流');
        return {usage:{},spaces:[],page:{total:3},settings:{syncPaused:true,creatingPaused:false,inviteRequired:true}};
    };
    await app.renderAdminOverview();
    const host = nodes.get('#adminOverview');
    const text = host.innerHTML || host.textContent;
    assert.match(text,/HTTP 服务可达/);
    assert.match(text,failed === 'updated' ? /策略未确认/ : /已暂停/);
    assert.match(text,failed === 'updated' ? /已停用 3/ : /停用数量未确认/);
    assert.equal(app.syncPolicyDraft,draft);
});

for (const path of ['/admin','/admin/']) for (const stage of ['提示','重输','验证','请求超时','正文超时']) {
    test('G71-01 隔离 HTTP 匿名接管签发后 '+path+' '+stage, {timeout:10000}, async t => {
        const {request,password} = await recoveryServer(t,path);
        const delayed = Promise.withResolvers(), issued = Promise.withResolvers();
        let sessions = 0, verifies = 0, nav = 0, prompts = 0, signal;
        const {app,events,advance,ctx} = await startAdminAt(path,async (url,opts)=>{
            if (url === '/api/session' && ++sessions === 1) return new Promise(()=>{});
            if (url === '/api/admin/navigation') nav++;
            if (url !== '/api/verify-password') return request(url,opts);
            verifies++;
            signal = opts.signal;
            const res = await request(url,opts);
            issued.resolve((await res.json()).valid);
            if (stage === '验证' || stage === '请求超时') return delayed.promise;
            if (stage === '正文超时') return {status:200,json:()=>delayed.promise};
            throw Error('签发后丢回执');
        });
        await advance(20000);
        app.showUiDialog = async () => ++prompts === 1 ? {values:[password],choices:{}} : delayed.promise;
        let notices = 0;
        app.notice = async () => { notices++; if (stage !== '重输') await delayed.promise; };
        const opening = app.checkAdministratorSync();
        assert.equal(await issued.promise,true);
        await advance(0);
        if (stage.endsWith('超时')) {
            await advance(19999);
            assert.equal(signal.aborted,false);
            assert.equal(notices,0);
            await advance(1);
            assert.equal(notices,1);
            assert.ok(signal.aborted);
        }
        assert.equal(prompts,stage === '重输' ? 2 : 1);
        assert.equal(notices,stage === '验证' ? 0 : 1);
        let probe;
        const check = app.checkAdministratorSync.bind(app);
        app.checkAdministratorSync = () => (probe = check());
        if (stage === '提示' || stage === '验证') events.poll();
        else events.visibilitychange();
        await probe;
        assert.equal(sessions,3);
        assert.equal(events.renders,1);
        assert.ok(app.authenticated);
        app.adminTab = 'account';
        app.configDirty = app.sessionTrusted = true;
        app.syncInviteBatch = ['synthetic'];
        delayed.resolve(stage === '验证' || stage === '请求超时' ? Response.json({valid:true}) : stage === '正文超时' ? {valid:true} : null);
        await opening;
        await advance(0);
        assert.equal(ctx.location.href,undefined);
        assert.equal(prompts,stage === '重输' ? 2 : 1);
        assert.deepEqual([verifies,nav,events.renders],[1,1,1]);
        assert.equal(app.adminTab,'account');
        assert.ok(app.configDirty && app.sessionTrusted);
        assert.deepEqual(app.syncInviteBatch,['synthetic']);
    });
}

// 用正式模板、提交与取消监听器，只替换浏览器节点和焦点。
function mountLoginDialogs({app,ctx,nodes,events}) {
    delete app.showUiDialog;
    delete app.notice;
    const stack = [], doc = ctx.document, mounted = Promise.withResolvers();
    const node = () => ({
        focus(){ doc.activeElement = this; },
        getClientRects(){return [{}];},
        addEventListener(type,fn){ this[type] = fn; }
    });
    const panel = nodes.get('#modal .modal-content');
    const buttons = [nodes.get('#cancelBtn'),nodes.get('#saveBtn')];
    for (const button of buttons) Object.assign(button,{focus:node().focus,getClientRects:()=>[{}]});
    panel.querySelectorAll = () => buttons;
    doc.body = {appendChild(el){stack.push(el);mounted.resolve();}};
    doc.querySelectorAll = selector => selector === '.ui-dialog-overlay' ? stack.slice() : [];
    doc.createElement = tag => {
        assert.equal(tag,'template');
        return {set innerHTML(markup){
            const title = markup.match(/<h3>(.*?)<\/h3>/)[1];
            const form = node(), dialog = node(), submit = node();
            const cancel = markup.includes('data-action="cancel"') ? node() : null;
            const fields = markup.includes('name="field0"') ? [{...node(),type:title==='进入管理'?'password':'text',value:''}] : [];
            const choices = markup.includes('opt_trustDevice') ? [{...node(),type:'checkbox',checked:false,
                closest:()=>({dataset:{name:'trustDevice'}})}] : [];
            const controls = [...fields,...choices,...(cancel?[cancel]:[]),submit];
            this.content = {firstChild:{
                ...node(),title,fields,choices,submit,dialog,
                contains(target){return controls.includes(target);},
                querySelector:s=>s === '.ui-dialog' ? dialog : s === 'form' ? form : s === '[data-action="cancel"]' ? cancel : null,
                querySelectorAll:s=>s.startsWith('input[name') ? fields : s.startsWith('.ui-dialog-option') ? choices : controls,
                remove(){if(this.contains(doc.activeElement)) doc.activeElement=null;const i=stack.indexOf(this);if(i>=0) stack.splice(i,1);},
                confirm(){form.submit({preventDefault(){}});},
                escape(){dialog.keydown({key:'Escape',preventDefault(){},stopPropagation(){}});}
            }};
        }};
    };
    const back = nodes.get('#cancelBtn');
    back.click = () => { events.backgroundClicks=(events.backgroundClicks||0)+1; return back.onclick(); };
    const press = (key,shiftKey=false) => {
        const target=doc.activeElement;
        const layer=stack.find(el=>el.contains(target));
        const event={key,shiftKey,target,preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;}};
        layer?.dialog.keydown(event);
        if (!layer && buttons.includes(target)) panel.keydown(event);
        if (!event.stopped) events.keydown(event);
        if (key==='Enter' && !event.defaultPrevented) {
            if (target===back) back.click();
            else if (layer && (target===layer.submit || layer.fields.includes(target))) layer.confirm();
        }
        return event;
    };
    return {stack, ready:mounted.promise, press};
}

for (const path of ['/admin','/admin/']) for (const stage of ['密码','提示','失效','放弃确认']) {
    for (const edit of [false,true]) test('G71-02 正式弹层 隔离 HTTP '+path+' '+stage+' 编辑层='+edit, {timeout:10000}, async t => {
        const {request,password} = await recoveryServer(t,path);
        const login = async () => {
            const response = await request('/api/verify-password',{method:'POST',headers:{
                'X-Pabu-Request':'1','X-Admin-Password':password,'Content-Type':'application/json'},body:'{}'});
            assert.equal((await response.json()).valid,true);
        };
        let sessions=0, verifies=0, nav=0;
        const signed = Promise.withResolvers();
        const f = await startAdminAt(path,async (url,opts)=>{
            if (url === '/api/session' && ++sessions === 1) return new Promise(()=>{});
            if (url === '/api/verify-password') {
                verifies++;
                const res = await request(url,opts);
                signed.resolve((await res.json()).valid);
                throw Error('模拟回执丢失');
            }
            if (url === '/api/admin/navigation' && ++nav === 1 && stage === '失效') {
                await request('/api/logout',{method:'POST',headers:{'X-Pabu-Request':'1','Content-Type':'application/json'},body:'{}'});
            }
            return request(url,opts);
        });
        const {app,events,advance,ctx,nodes} = f;
        const {stack,ready,press} = mountLoginDialogs(f);
        await advance(20000);
        if (stage === '失效') await login();
        const opening = app.checkAdministratorSync();
        if (stage === '失效') await opening;
        await ready;
        const first = stack[0];
        await app.checkAdministratorSync();
        assert.deepEqual(stack,[first]);
        assert.equal(first?.title,stage === '失效' ? '登录已失效' : '进入管理');
        if (stage === '提示') {
            first.fields[0].value=password;
            first.confirm();
            assert.equal(await signed.promise,true);
            await advance(0);
            assert.equal(stack[0]?.title,'登录未完成');
        } else {
            if (stage === '放弃确认') {
                first.choices[0].checked=true;
                first.escape();
                assert.equal(stack[1]?.title,'放弃未保存的输入？');
            }
            await login();
        }
        const stale = stack.slice();
        const trigger=ctx.document.activeElement;
        if (edit) Object.defineProperty(trigger,'isConnected',{get:()=>stack.some(el=>el.contains(trigger))});
        const editing = edit && app.showUiDialog({title:'独立编辑稿', fields:[{label:'备注'}]});
        const sibling = edit && stack.at(-1);
        if (edit) {
            sibling.fields[0].value = '合成备注';
            if (stage==='失效') first.submit.focus();
        }
        await app.checkAdministratorSync();
        await advance(0);
        assert.equal(events.renders,1);
        assert.deepEqual(stack.map(el=>el.title || el.value),edit?['独立编辑稿']:[]);
        if (edit) assert.equal(ctx.document.activeElement,sibling.fields[0]);
        else assert.equal(ctx.document.activeElement,nodes.get('#cancelBtn'));
        app.configDirty = true;
        app.syncInviteBatch = ['new'];
        for (const layer of stale) layer.escape();
        await opening;
        await advance(0);
        assert.equal(ctx.location.href,undefined);
        if (edit) assert.equal(ctx.document.activeElement,sibling.fields[0]);
        else assert.equal(ctx.document.activeElement,nodes.get('#cancelBtn'));
        assert.equal(events.renders,1);
        assert.equal(verifies,Number(stage === '提示'));
        assert.ok(app.authenticated && app.configDirty);
        assert.deepEqual(app.syncInviteBatch,['new']);
        if (!edit) return assert.deepEqual(stack,[]);
        assert.deepEqual(stack,[sibling]);
        assert.equal(sibling.fields[0].value,'合成备注');
        assert.ok(press('Tab',true).defaultPrevented);
        assert.equal(ctx.document.activeElement,sibling.submit);
        assert.ok(press('Tab').defaultPrevented);
        assert.equal(ctx.document.activeElement,sibling.fields[0]);
        assert.ok(press('Escape').stopped);
        assert.equal(stack.at(-1).title,'放弃未保存的输入？');
        assert.ok(press('Escape').stopped);
        await advance(0);
        assert.deepEqual(stack,[sibling]);
        assert.equal(ctx.document.activeElement,sibling.fields[0]);
        press('Enter');
        assert.equal((await editing).values[0],'合成备注');
        assert.equal(trigger.isConnected,false);
        assert.equal(ctx.document.activeElement,nodes.get('#cancelBtn'));
        assert.ok(press('Tab',true).defaultPrevented);
        assert.equal(ctx.document.activeElement,nodes.get('#saveBtn'));
        assert.ok(press('Tab').defaultPrevented);
        assert.equal(ctx.document.activeElement,nodes.get('#cancelBtn'));
        assert.equal(events.backgroundClicks||0,0);
        assert.equal(ctx.location.href,undefined);
        assert.equal(events.renders,1);
        assert.deepEqual(stack,[]);
    });
}

const invalidPrefs80={
    '名称过长':{displayName:'🌱'.repeat(41)},
    '控制字符':{displayName:'模拟\u0085名称'},
    '孤立代理':{displayName:'名称\ud800'},
    '空名称':{displayName:'  '},
    '时钟类型':{showClock:1},
    '编辑类型':{guestEditing:'false'},
    '能力类型':{canLogoutAll:'true'},
    '缺少能力':{canLogoutAll:undefined},
    '非法修订':{revision:0}
};

for(const [kind,patch] of Object.entries(invalidPrefs80))test('80AE02 初读 '+kind,async()=>{
    const {app,node,API,settings}=extensionPanel();
    API.get=async()=>({...settings,...patch});
    await app.loadAdminPreferences();
    assert.equal(app.adminPreferences,null);
    for(const id of ['accountPreferences','behaviorPreferences','logoutAllBtn'])assert.equal(node(id).hidden,true);
    API.get=async()=>({...settings,displayName:'🌱'.repeat(40),canLogoutAll:false});
    await app.loadAdminPreferences();
    assert.equal(node('accountPreferences').hidden,false);
    assert.equal(node('logoutAllBtn').hidden,true);
    assert.equal(node('adminDisplayName').value,'🌱'.repeat(40));
});

function drafts80({app,node}){
    app.siteConfig.categories[0].name='导航输入';
    app.configDirty=true;
    app.syncPolicyDraft={creatingPaused:true};
    node('adminDisplayName').value='独立名称';node('adminDisplayName').oninput();
    node('guestEditing').checked=false;node('guestEditing').onchange();
    const state=app.adminPreferences,baseline=structuredClone(state.saved);
    return ()=>{
        assert.equal(state.unconfirmed,true);
        assert.deepEqual(structuredClone(state.saved),baseline);
        assert.deepEqual(structuredClone(state.changes),{displayName:'独立名称',guestEditing:false});
        assert.equal(node('guestEditing').checked,false);
        assert.equal(node('adminDisplayName').value,'独立名称');
        assert.ok(node('saveName').disabled&&node('discardBehavior').disabled);
        assert.equal(node('retryBehavior').hidden,false);
        assert.equal(app.siteConfig.categories[0].name,'导航输入');
        assert.deepEqual(app.syncPolicyDraft,{creatingPaused:true});
        assert.ok(app.configDirty&&app.hasAdministratorDraft());
    };
}

for(const [kind,patch] of Object.entries({...invalidPrefs80,'同版改编辑':{guestEditing:false},
    '同版改名称':{displayName:'独立名称'},'同版改时钟':{showClock:false},'同版同文':{}}))
test('80AE02 双会话未送达重读 '+kind,async t=>{
    const f=await extensionSessions(t);
    const {app,node,b,network,server}=f;
    const url='/api/admin/preferences';
    const read=async()=> (await server.request(url,{cookie:b})).json();
    const before=await read(),check=drafts80(f);
    let writes=0;
    network.handle=async(path,opts,send)=>{
        if(opts.method==='POST'){writes++;throw Error('请求未送达');}
        const real=await (await send()).json();
        return Response.json({...real,...patch});
    };
    await node('saveBehavior').onclick();
    assert.deepEqual(await read(),before);
    if(kind==='同版同文'){
        assert.equal(app.adminPreferences.unconfirmed,false);
        assert.equal(node('saveBehavior').disabled,false);
        assert.equal(node('saveName').disabled,false);
    }else{
        check();
        await node('saveBehavior').onclick();
        assert.equal((await server.request(url,{cookie:b,body:{revision:before.revision,changes:{guestEditing:false}}})).status,200);
        network.handle=null;
        await node('retryBehavior').onclick();
        assert.deepEqual(structuredClone(app.adminPreferences.saved),await read());
        assert.equal(app.adminPreferences.unconfirmed,false);
        assert.deepEqual(structuredClone(app.adminPreferences.changes),{displayName:'独立名称'});
        assert.equal(node('saveBehavior').disabled,true);
        assert.equal(node('saveName').disabled,false);
    }
    assert.equal(writes,1);
});

for(const [kind,patch] of Object.entries({...invalidPrefs80,'未提交字段被改':{displayName:'另一个名称'}}))
test('80AE02 双会话保存回执 '+kind,async t=>{
    const f=await extensionSessions(t);
    const {app,node,b,network,server}=f;
    const check=drafts80(f);
    let writes=0;
    network.handle=async(path,opts,send)=>{
        if(opts.method!=='POST')throw Error('重读离线');
        writes++;
        return Response.json({...await (await send()).json(),...patch});
    };
    await node('saveBehavior').onclick();
    const real=await (await server.request('/api/admin/preferences',{cookie:b})).json();
    assert.equal(real.guestEditing,false);
    assert.equal(real.revision,2);
    check();
    network.handle=null;
    await node('retryBehavior').onclick();
    assert.deepEqual(structuredClone(app.adminPreferences.saved),real);
    assert.deepEqual(structuredClone(app.adminPreferences.changes),{displayName:'独立名称'});
    assert.equal(writes,1);
});

for(const mode of ['旧修订','同修订能力升高','同修订缺能力'])
test('80AE02 旧服务核对 '+mode,async()=>{
    const {app,API,node,settings}=extensionPanel();
    const baseline={...settings,revision:2,canLogoutAll:false};
    API.get=async()=>({...baseline});
    await app.loadAdminPreferences();
    node('showClock').checked=false;node('showClock').onchange();
    API.post=async()=>{throw Error('未送达');};
    API.get=async()=>mode==='旧修订'?{...settings,showClock:false}:
        {...baseline,canLogoutAll:mode==='同修订能力升高'?true:undefined};
    await node('saveBehavior').onclick();
    assert.equal(node('logoutAllBtn').hidden,true);
    assert.equal(app.adminPreferences.unconfirmed,true);
    assert.deepEqual(structuredClone(app.adminPreferences.saved),baseline);
    assert.equal(node('showClock').checked,false);
    app.showUiDialog=()=>assert.fail('缺少能力时应保持隐藏');
    await node('logoutAllBtn').onclick();
});

for(const phase of ['初读','保存','重读'])for(const stage of ['迟到401','正文挂起'])
test('80AE02 双会话截止 '+phase+' '+stage,{timeout:5000},async t=>{
    const f=phase==='初读'?await extensionBeforeLoad(t):await extensionSessions(t);
    const {app,node,ctx,network,b,server}=f;
    const advance=adminProbeClock(ctx);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    const check=phase==='初读'?null:drafts80(f);
    let settled=false,posts=0;
    network.handle=async(url,opts,send)=>{
        const post=opts.method==='POST';
        if(post)posts++;
        if(phase==='重读'&&post)throw Error('未送达');
        if(phase==='保存'&&!post)throw Error('核对断网');
        const response=await send();
        if(stage==='迟到401'){
            started.resolve(opts.signal);
            await release.promise;
            return Response.json({error:'迟到失效'},{status:401});
        }
        const json=response.json.bind(response);
        response.json=async()=>{
            started.resolve(opts.signal);
            await release.promise;
            return json();
        };
        return response;
    };
    const task=(phase==='初读'?app.loadAdminPreferences():node('saveBehavior').onclick()).finally(()=>{settled=true;});
    const signal=await started.promise;
    try{
        await advance(19999);
        assert.equal(signal.aborted,false);
        assert.equal(settled,false);
        await advance(1);
        assert.equal(signal.aborted,true);
        assert.equal(settled,true);
        await task;
        if(check)check();
        else{
            assert.equal(app.adminPreferences,null);
            assert.equal(node('logoutAllBtn').hidden,true);
        }
        const url='/api/admin/preferences';
        const real=await (await server.request(url,{cookie:b})).json();
        assert.equal(real.guestEditing,phase!=='保存');
        const changed=await server.request(url,{cookie:b,body:{revision:real.revision,changes:{showClock:false}}});
        assert.equal(changed.status,200);
        network.handle=null;
        await app.loadAdminPreferences();
        assert.deepEqual(structuredClone(app.adminPreferences.saved),await changed.json());
        assert.equal(posts,check?1:0);
    }finally{
        release.resolve();
        await task;
        await new Promise(setImmediate);
    }
    assert.equal(app.authenticated,true);
    assert.equal(app.adminPreferences.saved.showClock,false);
    if(check){
        assert.equal(node('adminDisplayName').value,'独立名称');
        assert.equal(node('guestEditing').checked,false);
        assert.equal(app.siteConfig.categories[0].name,'导航输入');
        assert.deepEqual(app.syncPolicyDraft,{creatingPaused:true});
    }
});

for (const fault of ['缺列表','列表类型','空行','缺用量','类型','零值','断网']) {
    test('G70-01-A 独立概览 ' + fault, async () => {
        const {app,API,nodes} = governance();
        const baseline = app.syncPolicy = {syncPaused:false,creatingPaused:false,inviteRequired:true};
        const draft = app.syncPolicyDraft = {creatingPaused:true};
        const row = {...pair[0],disabled:false,deleted:false,updatedAt:Date.now()};
        const latest = {spaces:[row],usage:{spaces:2,bytes:0,devices:4},settings:{...baseline,syncPaused:true}};
        if (fault==='缺列表') delete latest.spaces;
        if (fault==='列表类型') latest.spaces = {};
        if (fault==='空行') latest.spaces.push(null);
        if (fault==='缺用量') delete latest.usage;
        if (fault==='类型') {
            latest.usage = {spaces:'2',bytes:-1,devices:4};
            latest.spaces.push({id:'second',note:{},deleted:'false',updatedAt:'bad'});
        }
        if (fault==='零值') Object.assign(latest,{usage:{spaces:0,bytes:0,devices:0},spaces:[]});
        API.get = async url => {
            if (fault==='断网') throw Error('离线');
            if (url==='/api/health') return {status:fault==='类型'?true:'ok'};
            if (url.includes('disabled')) return {page:{total:fault==='类型'?-1:0}};
            return latest;
        };
        await app.renderAdminOverview();
        const host = nodes.get('#adminOverview');
        const html = host.innerHTML || host.textContent;
        assert.equal(app.syncPolicy,baseline);
        assert.equal(app.syncPolicyDraft,draft);
        assert.match(html,['类型','断网'].includes(fault)?/服务状态未确认.*停用数量未确认/:/HTTP 服务可达.*已停用 0/);
        assert.match(html,fault==='断网'?/策略未确认/:/已暂停/);
        assert.doesNotMatch(html,/NaN|undefined|\[object Object\]/);
        if (['缺列表','列表类型','空行','断网'].includes(fault)) assert.match(html,/空间列表未确认/);
        if (['空行','缺用量','类型'].includes(fault)) assert.match(html,/abcdefgh1/);
        if (fault==='类型') assert.match(html,/<code>second<\/code>/);
        if (fault==='类型') assert.match(html,/状态未确认.*时间未确认/);
        const stats = [...html.matchAll(/<b>(.*?)<\/b>/g)].slice(0,3).map(m=>m[1]);
        assert.deepEqual(stats, ['缺用量','断网'].includes(fault)?Array(3).fill('未确认'):
            fault==='类型'?['未确认','未确认','4']:fault==='零值'?['0','0 B','0']:['2','0 B','4']);
        if (fault==='零值') assert.match(html,/暂无记录/);
    });
}

test('G70-01-A 同步用户首读断网及用量异常保留真实零值', async () => {
    const {app,API,nodes} = governance();
    const host = nodes.get('#syncOverview');
    API.get = async () => { throw Error('离线'); };
    await app.renderSyncSpaces();
    assert.equal((host.innerHTML.match(/<b>未确认<\/b>/g)||[]).length,3);
    API.get = async () => ({spaces:[],usage:{spaces:0,devices:false,bytes:0}});
    await app.renderSyncSpaces();
    assert.match(host.innerHTML,/<b>0<\/b>/);
    assert.match(host.innerHTML,/<b>0 B<\/b>/);
    assert.match(host.innerHTML,/<b>未确认<\/b><span>活跃设备/);
});

test('G70-01-A 隔离 HTTP 最近空间含空行时保留其余统计',async t=>{
    const {app,API,nodes,users:[a,b]}=await isolatedGovernance(t);
    await app.toggleSyncSpace(a[0].spaceId,true);
    const get=API.get.bind(API);
    API.get=async url=>{
        const data=await get(url);
        if(url.includes('sort=updated')) data.spaces.unshift(null);
        return data;
    };
    await app.renderAdminOverview();
    const html=nodes.get('#adminOverview').innerHTML;
    assert.match(html,/HTTP 服务可达.*已停用 1/);
    assert.match(html,/>4<\/b>.*未撤销/);
    assert.ok(html.includes(b[0].spaceId));
    assert.match(html,/空间列表未确认/);
});

test('G70-01-A 同步用户空行保留独立的策略、用量和未提交差异',async()=>{
    const {app,API,nodes}=governance();
    const settings={syncPaused:true,creatingPaused:false,inviteRequired:true};
    const draft=app.syncPolicyDraft={creatingPaused:true};
    API.get=async()=>({spaces:[null],usage:{devices:4},settings});
    await app.renderSyncSpaces();
    const html=nodes.get('#syncOverview').innerHTML;
    assert.match(html,/已暂停/);
    assert.match(html,/>4<\/b>/);
    assert.equal(app.syncPolicyDraft,draft);
    assert.match(nodes.get('#syncSpacesList').innerHTML,/重试/);
    assert.equal(app.spacesRequest.blocked,true);
});

test('G70-01-A 同步用户刷新断网保留上次用量并标记时效',async()=>{
    const {app,API,nodes}=governance();
    API.get=async()=>({spaces:[],usage:{spaces:2,bytes:0,devices:4}});
    await app.renderSyncSpaces();
    API.get=async()=>{ throw Error('离线'); };
    await app.renderSyncSpaces();
    const html=nodes.get('#syncOverview').innerHTML;
    assert.match(html,/上次读取/);
    assert.match(html,/>4<\/b>/);
    assert.match(html,/>0 B<\/b>/);
});

for (const path of ['/admin','/admin/']) for (const mode of [
    '提前拒绝','损坏','空对象','缺改密标记','改密类型','字符串','正整数','空值','状态异常','明确拒绝','锁定','成功'
]) {
    test('G71-01-A 隔离 HTTP 密码回执 '+path+' '+mode,{timeout:10000},async t=>{
        const {request,password}=await recoveryServer(t,path);
        let sessions=0, attempts=0, nav=0, original;
        const result=Promise.withResolvers(), dismiss=Promise.withResolvers();
        const rejected=mode==='明确拒绝', locked=mode==='锁定';
        const {app,advance,events,ctx}=await startAdminAt(path,async(url,opts)=>{
            if (url==='/api/session' && ++sessions===1) return new Promise(()=>{});
            if (url==='/api/admin/navigation') nav++;
            if (url!=='/api/verify-password') return request(url,opts);
            attempts++;
            if (locked) return Response.json({code:'locked',retryAfter:60,error:'暂时锁定'},{status:429});
            const response=await request(url,opts);
            const data=await response.json();
            original=structuredClone(data);
            if (mode==='提前拒绝') return {status:200,ok:true,json:async()=>{throw Error('合成正文中断');}};
            if (mode==='损坏') return new Response('{');
            if (mode==='空对象') return Response.json({});
            if (mode==='缺改密标记') return Response.json({valid:true});
            if (mode==='改密类型') data.passwordChangeRequired=0;
            if (mode==='字符串') data.valid='false';
            if (mode==='正整数') data.valid=1;
            if (mode==='空值') data.valid=null;
            return Response.json(data,{status:mode==='状态异常'?503:200});
        });
        await advance(20000);
        app.showUiDialog=async()=>({values:[rejected?'SyntheticInvalid1!':password],choices:{}});
        app.notice=async message=>{result.resolve(message);await dismiss.promise;};
        const opening=app.checkAdministratorSync();
        const msg=await Promise.race([result.promise,opening.then(()=>'已结束')]);
        if (!locked) assert.deepEqual(original,{valid:!rejected,passwordChangeRequired:false});
        if (mode==='成功') assert.equal(msg,'已结束');
        else {
            assert.match(msg,rejected?/密码错误/:locked?/暂时锁定/:/登录结果未确认/);
            assert.equal(app.authenticated,false);
            assert.equal(events.renders,0);
            assert.equal(nav,0);
            if (rejected || locked) {
                app.showUiDialog=async()=>null;
            } else {
                await app.checkAdministratorSync();
                assert.equal(sessions,3);
            }
            dismiss.resolve();
        }
        await opening;
        assert.equal(attempts,1);
        assert.equal(nav,rejected||locked?0:1);
        assert.equal(events.renders,nav);
        assert.equal(ctx.location.href,rejected||locked?'/classic/':undefined);
    });
}

async function preferences91({server,b}){
    const response=await server.request('/api/admin/preferences',{cookie:b});
    assert.equal(response.status,200);
    return response.json();
}

test('91AE02 初读完整快照附带错误时隐藏扩展控件',async t=>{
    const {app,node,server,b,network}=await extensionBeforeLoad(t);
    const baseline=await preferences91({server,b});
    assert.equal(Object.hasOwn(baseline,'success'),false);
    network.handle=async(path,opts,send)=>Response.json({...await (await send()).json(),error:'读取未完成'});
    await app.loadAdminPreferences();
    assert.equal(app.adminPreferences,null);
    for(const id of ['accountPreferences','behaviorPreferences','logoutAllBtn'])assert.equal(node(id).hidden,true);
    network.handle=null;
    await app.loadAdminPreferences();
    assert.deepEqual(structuredClone(app.adminPreferences.saved),baseline);
    for(const id of ['accountPreferences','behaviorPreferences','logoutAllBtn'])assert.equal(node(id).hidden,false);
});

for(const group of ['Name','Behavior'])test('91AE02 保存未送达且完整下一版附带错误 '+group,async t=>{
    const f=await extensionSessions(t);
    const {app,node,server,b,network,notices}=f;
    const read=()=>preferences91({server,b});
    const baseline=await read();
    drafts80(f);
    let writes=0,reads=0;
    network.handle=async(path,opts,send)=>{
        if(opts.method!=='POST'){reads++;return send();}
        writes++;
        const {changes}=JSON.parse(opts.body);
        return Response.json({...baseline,...changes,revision:baseline.revision+1,error:'写入未完成'});
    };
    await node('save'+group).onclick();
    assert.deepEqual(await read(),baseline);
    assert.equal(writes,1);
    assert.doesNotMatch(notices.join(' '),/已保存/);
    assert.equal(reads,1);
    assert.match(notices.join(' '),/重新读取/);
    const state=app.adminPreferences;
    assert.deepEqual(structuredClone(state.saved),baseline);
    assert.equal(state.unconfirmed,false);
    assert.deepEqual(structuredClone(state.changes),{displayName:'独立名称',guestEditing:false});
    assert.equal(node('saveName').disabled,false);
    assert.equal(node('saveBehavior').disabled,false);
    assert.equal(app.siteConfig.categories[0].name,'导航输入');
    assert.deepEqual(app.syncPolicyDraft,{creatingPaused:true});
    assert.ok(app.configDirty&&app.hasAdministratorDraft());
    network.handle=null;
    await node('save'+group).onclick();
    const saved=await read();
    assert.equal(Object.hasOwn(saved,'success'),false);
    assert.equal(saved.revision,baseline.revision+1);
    assert.deepEqual(structuredClone(state.saved),saved);
    assert.deepEqual(structuredClone(state.changes),group==='Name'?{guestEditing:false}:{displayName:'独立名称'});
});

for(const committed of [false,true])test('91AE02 未确认重读完整快照附带错误 '+(committed?'已提交':'未送达'),async t=>{
    const f=await extensionSessions(t);
    const {app,node,server,b,network,notices}=f;
    const locked=drafts80(f);
    let writes=0,reads=0;
    network.handle=async(path,opts,send)=>{
        if(opts.method==='POST'){
            writes++;
            if(committed)await send();
            throw Error('保存结果未知');
        }
        reads++;
        return Response.json({...await (await send()).json(),error:'暂时无法确认'});
    };
    await node('saveBehavior').onclick();
    const real=await preferences91({server,b});
    assert.equal(real.guestEditing,!committed);
    locked();
    assert.match(notices.join(' '),/未确认/);
    await node('retryName').onclick();
    await node('saveBehavior').onclick();
    node('discardName').onclick();
    locked();
    assert.equal(writes,1);
    assert.equal(reads,2);
    network.handle=null;
    await node('retryBehavior').onclick();
    assert.equal(app.adminPreferences.unconfirmed,false);
    assert.deepEqual(structuredClone(app.adminPreferences.saved),real);
    assert.deepEqual(structuredClone(app.adminPreferences.changes),committed?
        {displayName:'独立名称'}:{displayName:'独立名称',guestEditing:false});
});

for(const fault of ['缺状态','缺停用','缺删除','空值','字符串','重复ID'])
test('93G70 隔离 HTTP 未确认空间禁止操作 '+fault,async t=>{
    const {app,API,nodes,users:[a]}=await isolatedGovernance(t);
    const id=a[0].spaceId,read=API.get.bind(API),calls=[];
    const draft=app.syncPolicyDraft={creatingPaused:true};
    const source=await read('/api/admin/sync-spaces');
    const row=source.spaces.find(space=>space.id===id);
    assert.equal(row.deleted,false);
    assert.equal(row.disabled,false);
    if(fault==='缺状态'||fault==='缺停用')delete row.disabled;
    if(fault==='缺状态'||fault==='缺删除')delete row.deleted;
    if(fault==='空值')row.deleted=null;
    if(fault==='字符串')row.disabled='false';
    if(fault==='重复ID')source.spaces.push({...row});
    API.get=async()=>source;
    API.post=async path=>{calls.push(path);throw Error('模拟拒绝');};
    app.promptValue=async()=> '合成备注';
    await app.renderSyncSpaces();
    app.toggleSyncSpaceSelection(id,true);
    const selected=app.syncSpacesSelected.size;
    app.toggleAllSyncSpaces(true);
    const all=app.syncSpacesSelected.size;
    await app.disableSelectedSyncSpaces();
    await app.toggleSyncSpace(id,true);
    await app.toggleSyncSpace(id,false);
    await app.editSyncSpaceNote(id);
    await app.resetSyncSpaceDevices(id);
    await app.deleteSyncSpace(id);
    assert.deepEqual(calls,[]);
    assert.equal(selected,0);
    assert.equal(all,0);
    assert.equal(app.spacesRequest.blocked,true);
    assert.equal(nodes.get('#syncSpacesSelectAll').disabled,true);
    assert.match(nodes.get('#syncSpacesList').innerHTML,/未确认.*[\s\S]*重试/);
    assert.doesNotMatch(nodes.get('#syncSpacesList').innerHTML,/data-select-space|正常/);
    assert.match(nodes.get('#syncOverview').innerHTML,/>4<\/b>/);
    assert.equal(app.syncPolicyDraft,draft);
    API.get=read;
    assert.equal(await app.renderSyncSpaces(),true);
    app.toggleAllSyncSpaces(true);
    assert.equal(app.syncSpacesSelected.size,2);
});

test('93G70 隔离 HTTP 重试先核对失败项状态',async t=>{
    const {app,API,users:[a,b],get}=await isolatedGovernance(t);
    const id=a[0].spaceId,read=API.get.bind(API),post=API.post.bind(API),sent=[];
    await app.renderSyncSpaces();
    app.toggleSyncSpaceSelection(id,true);
    API.post=async(path,body)=>{
        sent.push(path);
        if(sent.length===1)throw Error('模拟首次失败');
        return post(path,body);
    };
    await app.disableSelectedSyncSpaces();
    assert.deepEqual([...app.syncFailedSpaces],[id]);
    API.get=async path=>{
        const data=await read(path);
        delete data.spaces.find(row=>row.id===id).disabled;
        return data;
    };
    await app.retryFailedSpaces();
    assert.equal(sent.length,1);
    assert.deepEqual([...app.syncFailedSpaces],[id]);
    assert.equal((await get(a[0])).status,200);
    API.get=read;
    await app.retryFailedSpaces();
    assert.deepEqual(sent,Array(2).fill('/api/admin/sync-spaces/'+id+'/disable'));
    assert.equal(app.syncFailedSpaces.size,0);
    assert.equal((await get(a[1])).status,403);
    assert.equal((await get(b[1])).status,200);
});

for(const target of ['updated','disabled','health'])for(const stage of ['请求','正文'])
test('93G70 概览独立截止 '+target+stage,async()=>{
    const gate=Promise.withResolvers(),entered=Promise.withResolvers();
    const limit=target==='health'?5000:20000;
    let held=true,expired=0,done=false;
    const {app,nodes,ctx}=governance(async(path,opts)=>{
        const data=path.includes('health')?{status:'ok'}:path.includes('disabled')?{page:{total:7}}:
            {spaces:pair,usage:{devices:4},settings:{creatingPaused:false,syncPaused:false,inviteRequired:true}};
        if(!held||!path.includes(target))return Response.json(data);
        const stall=async()=>{entered.resolve(opts.signal);await gate.promise;};
        if(stage==='请求'){
            await stall();
            return Response.json({error:'过期'},{status:401});
        }
        const response=Response.json(data);
        response.json=async()=>{await stall();return {spaces:[],page:{total:99},usage:{devices:99}};};
        return response;
    });
    app.expirePrivateState=()=>{expired++;};
    const advance=adminProbeClock(ctx),host=nodes.get('#adminOverview');
    const pending=app.renderAdminOverview().then(()=>{done=true;});
    const signal=await entered.promise;
    await advance(0);
    const early=host.innerHTML;
    await advance(limit-1);
    assert.equal(done,false);
    await advance(1);
    const timedOut=done,partial=host.innerHTML;
    held=false;
    await app.renderAdminOverview();
    const refreshed=host.innerHTML;
    gate.resolve();await pending;await advance(0);
    assert.equal(timedOut,true);
    assert.equal(signal.aborted,true);
    for(const html of [early,partial]){
        if(target!=='health')assert.match(html,/HTTP 服务可达/);
        if(target!=='disabled')assert.match(html,/已停用 7/);
        if(target!=='updated')assert.match(html,/>4<\/b>/);
    }
    assert.match(partial,target==='updated'?/策略未确认/:target==='disabled'?/停用数量未确认/:/服务状态未确认/);
    assert.match(refreshed,/HTTP 服务可达.*已停用 7/);
    assert.equal(host.innerHTML,refreshed);
    assert.equal(expired,0);
});

for(const fault of ['断网','状态残缺'])test('93G70 筛选失败清除旧计数分页并可重试 '+fault,async()=>{
    const {app,API,nodes}=governance();
    const pager=nodes.get('#syncSpacesPager'),summary={};
    nodes.set('#syncSpacesSummary',summary);
    const data={spaces:pair,page:{total:42,limit:20,offset:20}};
    API.get=async()=>data;
    app.syncSpacesFilter.offset=20;
    await app.renderSyncSpaces();
    assert.match(summary.textContent,/共 42 条/);
    assert.equal(pager.hidden,false);
    assert.match(pager.innerHTML,/2 \/ 3/);
    app.toggleAllSyncSpaces(true);
    Object.assign(app.syncSpacesFilter,{offset:0,q:'新筛选'});
    API.get=async()=>{
        if(fault==='断网')throw Error('模拟断网');
        return {spaces:[{id:pair[0].id}],page:{total:1,limit:20,offset:0}};
    };
    await app.renderSyncSpaces();
    assert.match(summary.textContent,/未确认/);
    assert.doesNotMatch(summary.textContent,/42/);
    assert.equal(pager.hidden,true);
    assert.equal(pager.innerHTML,'');
    assert.equal(app.syncSpacesPage,null);
    assert.equal(app.syncSpacesSelected.size,0);
    assert.equal(app.spacesRequest.blocked,true);
    assert.match(nodes.get('#syncSpacesList').innerHTML,/retry-spaces/);
    API.get=async()=>({spaces:pair,page:{total:21,limit:20,offset:0}});
    await app.renderSyncSpaces();
    assert.equal(app.spacesRequest.blocked,false);
    assert.match(summary.textContent,/共 21 条/);
    assert.equal(pager.hidden,false);
    assert.match(pager.innerHTML,/1 \/ 2/);
});

// G94 正式登录头兼容性。仅记录类别和请求阶段。
for (const kind of ['ASCII','中文','表情']) {
    test('G94兼容 PAB28 正式登录 '+kind,{timeout:10000},async t=>{
        const {request,password}=await recoveryServer(t,'/admin');
        const next=crypto.randomUUID()+'A9!'+(kind==='ASCII'?'':String.fromCodePoint(kind==='中文'?0x7532:0x1f331));
        const post=(url,body,headers={})=>request(url,{method:'POST',body:JSON.stringify(body),
            headers:{'Content-Type':'application/json','X-Pabu-Request':'1',...headers}});
        assert.ok((await (await post('/api/verify-password',{}, {'X-Admin-Password':password})).json()).valid===true);
        assert.equal((await post('/api/change-password',{currentPassword:password,newPassword:next})).status,kind==='ASCII'?200:400);
        assert.equal((await post('/api/logout',{})).status,200);
        assert.ok((await (await request('/api/session')).json()).authenticated===false);
        let attempts=0, encoded=0, responses=0;
        const {app,events,advance}=await startAdminAt('/admin',async (url,opts)=>{
            if (url==='/api/session') return new Promise(()=>{});
            if (url==='/api/verify-password') {
                attempts++;
                try { new Headers(opts.headers); encoded++; } catch { /* 仍走正式 fetch，记录阶段即可 */ }
                const res=await request(url,opts);
                responses++;
                return res;
            }
            return request(url,opts);
        });
        await advance(20000);
        let prompts=0;
        app.showUiDialog=async()=>++prompts===1?{values:[kind==='ASCII'?next:password],choices:{}}:null;
        await app.openAdmin();
        assert.deepEqual({attempts,encoded,responses,renders:events.renders},{attempts:1,encoded:1,responses:1,renders:1});
    });
}

for (const path of ['/admin','/admin/']) for (const global of [false,true]) {
    test('G94限流 '+path+' global='+global,async()=>{
        const body=global ? {code:'global_limited',retryAfter:42,error:'登录请求过于频繁，请稍后再试'}
            : {error:'请求过于频繁，请稍后再试'};
        let attempts=0,nav=0,prompts=0;
        const {app,events,advance,ctx}=await startAdminAt(path,async url=>{
            if (url==='/api/session') return new Promise(()=>{});
            if (url==='/api/verify-password') {
                attempts++;
                return Response.json(body,{status:429});
            }
            nav++;
            throw Error('意外导航');
        });
        await advance(20000);
        const shown=Promise.withResolvers(), dismiss=Promise.withResolvers();
        app.showUiDialog=async()=>++prompts===1?{values:[crypto.randomUUID()],choices:{}}:null;
        app.notice=async message=>{shown.resolve(message);await dismiss.promise;};
        const opening=app.openAdmin();
        const message=await shown.promise;
        await advance(60000);
        assert.deepEqual([attempts,nav,events.renders,prompts,ctx.location.href],[1,0,0,1,undefined]);
        assert.match(message,global?/全站.*42 秒/:/请求过于频繁.*稍后再试/);
        dismiss.resolve();
        await opening;
        assert.deepEqual([attempts,nav,prompts],[1,0,2]);
    });
}

for(const [kind,variant,allowed] of [
    ['中文','甲'],['表情','🌱'],['空格',' '],['制表符','\t'],['控制符','\x01'],['DEL','\x7f'],
    ['换行','\n'],['11位',11],['12位',12,true],['72位',72,true],['73位',73],
    ['两类',0],['三类',-1,true],['符号边界',-2,true]
]){
    const value=typeof variant==='string'?'Ab9!'+crypto.randomUUID()+variant:
        variant>0?'Ab9!'+ 'z'.repeat(variant-4):variant===0?'Aa'.repeat(7):
        variant===-1?'Ab9'.repeat(5):'!~9z'.repeat(4);
    test('PAB28规则 UI '+kind,async()=>{
        const {app}=adminFixture();
        let tested=false;
        app.showUiDialog=async({validate})=>{
            tested=true;
            assert.equal(!validate([' 原值 ',value,value]),!!allowed);
        };
        await app.changePassword();
        assert.ok(tested);
    });
    test('PAB28规则 HTTP '+kind,async t=>{
        const {request,password}=await recoveryServer(t,'/admin');
        const post=(path,body,headers={})=>request(path,{method:'POST',headers:{
            'Content-Type':'application/json','X-Pabu-Request':'1',...headers},body:JSON.stringify(body)});
        assert.ok((await (await post('/api/verify-password',{}, {'X-Admin-Password':password})).json()).valid);
        const changed=await post('/api/change-password',{currentPassword:password,newPassword:value});
        assert.equal(changed.status,allowed?200:400);
        if(!allowed)assert.equal((await request('/api/admin/navigation')).status,200);
    });
}

test('PAB28规则 新密码必须更换 UI',async()=>{
    const {app}=adminFixture();
    const value=crypto.randomUUID()+'Z9!';
    let checked=false;
    app.showUiDialog=async({validate})=>{checked=true;assert.ok(validate([value,value,value]));};
    await app.changePassword();
    assert.ok(checked);
});
test('PAB28规则 新密码必须更换 HTTP',async t=>{
    const {request,password}=await recoveryServer(t,'/admin');
    const send=(path,body,headers={})=>request(path,{method:'POST',headers:{
        'Content-Type':'application/json','X-Pabu-Request':'1',...headers},body:JSON.stringify(body)});
    assert.ok((await (await send('/api/verify-password',{}, {'X-Admin-Password':password})).json()).valid);
    assert.equal((await send('/api/change-password',{currentPassword:password,newPassword:password})).status,400);
});

test('PAB28 改密成功清理敏感状态并以新密码仅读取已发布基线',async t=>{
    const {password,request}=await recoveryServer(t,'/admin');
    const next=crypto.randomUUID()+'Ab9!';
    const login=await request('/api/verify-password',{method:'POST',headers:{
        'X-Pabu-Request':'1','X-Admin-Password':password,'Content-Type':'application/json'},body:'{}'});
    assert.ok((await login.json()).valid);
    const baseline=await (await request('/api/admin/navigation')).json();
    const {app,ctx,storage,nodes}=adminFixture(request);
    const reloads=[];
    ctx.location.reload=()=>reloads.push(app.authenticated);
    Object.assign(app,{syncInviteBatch:[crypto.randomUUID()],syncInvites:[{}],syncPolicyDraft:{creatingPaused:true},
        originalSiteDraft:base(),adminPreferences:{dirty:true},configDirty:true,pendingNavigation:{},
        syncInviteSelected:new Set([1]),syncSpacesSelected:new Set([2])});
    storage.set('pabu-pending-site','synthetic');
    app.showUiDialog=async()=>({values:[password,next,next]});
    await app.changePassword();
    assert.deepEqual(reloads,[false]);
    for(const key of ['siteConfig','originalSiteDraft','adminPreferences','syncInviteBatch','syncInvites','syncPolicyDraft','pendingNavigation'])
        assert.ok(app[key]===null,key);
    assert.equal(app.syncInviteSelected.size+app.syncSpacesSelected.size,0);
    assert.ok(!storage.has('pabu-pending-site')&&nodes.get('#modal').hidden);
    assert.deepEqual(app.config,{personal:true});
    assert.equal((await (await request('/api/session')).json()).authenticated,false);
    const routes=[];
    const page=await startAdminAt('/admin',async(url,opts)=>{
        if(url==='/api/session')return new Promise(()=>{});
        routes.push([url,opts.method||'GET']);
        return request(url,opts);
    });
    await page.advance(20000);
    page.app.showUiDialog=async()=>({values:[next],choices:{}});
    await page.app.openAdmin();
    assert.equal(page.events.renders,1);
    assert.equal(page.app.navigationRevision,baseline.revision);
    assert.deepEqual(page.app.siteConfig,baseline.config);
    assert.deepEqual(routes.filter(([url])=>url.includes('navigation')),[['/api/admin/navigation','GET']]);
});

test('新版列表按提交的分类加入草稿，换分类保留图标，预览和发布隔离设置及个人导航', async () => {
    const { app, posts } = fixture();
    app.v3 = true;
    app.siteConfig.categories.push({id:'other', name:'其他', bookmarks:[]});
    app.siteConfig.theme='dark';
    app.siteSurface = { getConfig:()=>app.siteConfig, changed:()=>app.markConfigDirty() };
    app.renderGrid = surface => assert.equal(surface,app.siteSurface);
    const values = ['新站点','https://site.test/','other','https://site.test/icon.png'];
    app.showUiDialog = async dialog => {
        assert.equal(dialog.fields[2].value,'c');
        assert.equal(dialog.fields[2].items[1].value,'other');
        assert.ok(dialog.validate(['站点','bad','other','']));
        assert.ok(dialog.validate(['站点',values[1],'other','bad']));
        assert.equal(dialog.validate(values),'');
        return {values};
    };
    assert.equal(await app.addSiteListLink('c'),true);
    assert.equal(posts.length,0);
    assert.equal(app.siteConfig.categories[1].bookmarks[0].iconUrl,values[3]);
    app.moveBookmark(1,0,0,1,app.siteSurface);
    const candidate=app.siteCandidate('site');
    assert.equal(candidate.categories[0].bookmarks[1].title,values[0]);
    assert.equal(candidate.categories[0].bookmarks[1].iconUrl,values[3]);
    assert.equal(candidate.theme,'auto');
    app.showUiDialog = async options => {
        assert.equal(options.sitePreview,true);
        assert.deepEqual(options.preview,candidate);
        return null;
    };
    assert.equal(await app.confirmSitePublish(candidate),false);
    assert.equal(posts.length,0);
    await app.saveSiteNavigation();
    assert.deepEqual(posts[0].config,structuredClone(candidate));
    assert.equal(app.siteConfig.theme,'dark');
    assert.deepEqual(app.config,{personal:true});
});

test('新版列表取消、会话变化或站点草稿替换后不写入旧弹窗数据',async()=>{
    for(const action of ['cancel','logout','replace']){
        const {app}=fixture();
        app.siteSurface={};
        const initial=app.siteConfig;
        app.showUiDialog=async()=>{
            if(action==='cancel')return null;
            if(action==='logout')app.privateEpoch++;
            if(action==='replace')app.siteConfig=base();
            return {values:['新站点','https://site.test/','c','']};
        };
        assert.equal(await app.addSiteListLink('c'),false);
        assert.deepEqual(app.siteConfig,base());
        assert.deepEqual(initial,base());
    }
});

test('新版列表隔离 HTTP 新增到非首分类，确认发布后重新读取站点和访客默认导航', async t => {
    const site = await require('./helpers/installation').installation(t);
    const password = crypto.randomUUID() + 'Ab9!';
    fs.writeFileSync(site.dir + '/.admin-password.json', JSON.stringify({passwordHash:await require('bcrypt').hash(password,4)}));
    const original = base();
    original.categories.push({id:'second', name:'第二组', bookmarks:[]});
    fs.writeFileSync(site.dir + '/config.json', JSON.stringify(original));
    await site.start();
    const login = await site.request('/api/verify-password', { password, body:{} });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { app, API, nodes } = fixture();
    API.get = async path => (await site.request(path, {cookie})).json();
    API.post = async (path, body) => {
        const response = await site.request(path, {cookie, body});
        assert.equal(response.status,200);
        return response.json();
    };
    app.siteLoaded = false;
    await app.loadSiteEditor();
    app.v3 = true;
    app.siteSurface = { getConfig:()=>app.siteConfig, changed:()=>app.markConfigDirty() };
    app.renderGrid = app.renderSiteEditor = () => {};
    nodes.set('#saveBtn',{});
    nodes.set('#modalBody',{});
    app.showUiDialog = async () => ({values:['第二项','https://second.test/','second','']});
    assert.equal(await app.addSiteListLink('c'),true);
    const route = '/api/admin/navigation';
    assert.equal((await API.get(route)).config.categories[1].bookmarks.length,0);
    app.showUiDialog = async options => {
        assert.equal(options.confirmText,'确认发布');
        assert.equal(options.preview.categories[1].bookmarks[0].title,'第二项');
        return {};
    };
    await app.save();
    const saved = await API.get(route);
    assert.equal(saved.revision,2);
    assert.equal(saved.config.categories[1].bookmarks[0].title,'第二项');
    assert.deepEqual(saved.config.categories[0],original.categories[0]);
    const guest = await (await site.request('/api/config')).json();
    assert.deepEqual(guest.categories,saved.config.categories);
    assert.deepEqual(app.config,{personal:true});
});

test('站点列表的触屏前后移动只操作当前草稿，不越界、不发布',()=>{
    const {app,posts}=fixture();
    const category=app.siteConfig.categories[0];
    const first=category.bookmarks[0];
    category.bookmarks.push({...first,id:'second'});
    const surface=app.siteSurface={getConfig:()=>app.siteConfig,changed:()=>app.markConfigDirty()};
    app.renderGrid=()=>{};
    app.stepSiteLink(surface,0,0,first,-1);
    assert.equal(category.bookmarks[0],first);
    app.stepSiteLink(surface,0,0,first,1);
    assert.equal(category.bookmarks[1],first);
    app.stepSiteLink(surface,0,0,first,1);
    assert.equal(category.bookmarks[1],first);
    app.stepSiteLink(surface,0,1,first,-1);
    assert.equal(category.bookmarks[0],first);
    assert.equal(posts.length,0);
});

test('V3 后台重复选择保留位置，分区返回恢复内外滚动，身份变化清空',()=>{
    const tabs=['site','settings'].map(panel=>({
        dataset:{panel},classList:{toggle(){}},lastChild:{textContent:panel},setAttribute(){}
    }));
    const {app,nodes}=fixture(undefined,tabs);
    nodes.set('#adminTitle',{});
    nodes.set('.pa-title',{querySelector:()=>({})});
    const body={scrollTop:200},panels={scrollTop:70};
    nodes.set('#modal .modal-content',body);
    nodes.set('.admin-panels',panels);
    app.v3=true;
    app.selectAdminTab('site');
    assert.equal(body.scrollTop,200);
    app.selectAdminTab('settings');
    assert.deepEqual([body.scrollTop,panels.scrollTop],[0,0]);
    body.scrollTop=35;
    app.selectAdminTab('site');
    assert.deepEqual([body.scrollTop,panels.scrollTop],[200,70]);
    app.privateEpoch++;
    app.selectAdminTab('settings');
    assert.equal(body.scrollTop,0);
    app.selectAdminTab('site');
    assert.equal(panels.scrollTop,0);
});

test('新版方向键及概览链接聚焦标签时保持分区滚动位置',()=>{
    let scroll=0,keydown,focused;
    const tabs=['site','settings'].map((panel,i)=>({
        dataset:{panel},addEventListener(){},getAttribute:()=>String(i===0),
        focus(opts){focused=panel;if(!opts?.preventScroll)scroll=0;}
    }));
    const {app,nodes,ctx}=fixture(undefined,tabs);
    ctx.window.matchMedia=query=>({matches:query==='(max-width: 899px)'});
    nodes.set('.admin-tabs',{addEventListener:(_,fn)=>keydown=fn});
    nodes.set('.admin-tab[aria-selected="true"]',tabs[1]);
    app.v3=true;
    app.selectAdminTab=()=>{scroll=320;};
    app.bindAdminTabs();
    keydown({key:'ArrowRight',preventDefault(){}});
    assert.equal(focused,'settings');
    assert.equal(scroll,320);
    const css=read('v3/admin.css').split('@media(max-width:899px)').slice(1).join('');
    assert.doesNotMatch(css,/\.pa-rail:focus-within/);
    assert.match(css,/\.pa-main \{[^}]*min-height:0;[^}]*overflow:auto/);
    const shortcut=read('admin.js').match(/action.onclick = (\(\) => \{[\s\S]*?\n +\});/)[1];
    focused=null;
    app.selectAdminTab=panel=>{
        assert.equal(panel,'invites');
        scroll=178;
        nodes.set('.admin-tab[aria-selected="true"]',{focus(opts){focused=panel;if(!opts.preventScroll)scroll=0;}});
    };
    vm.runInNewContext('('+shortcut+')()',Object.assign(app,{panel:'sync',$:s=>nodes.get(s)}));
    assert.equal(focused,'invites');
    assert.equal(scroll,178);
    nodes.set('.admin-tab[aria-selected="true"]',tabs[1]);
    app.selectAdminTab=()=>{scroll=320;};
    const handler=read('admin.js').match(/#overviewLinks'\).onclick = (event => \{[\s\S]*?\n +\});/)[1];
    vm.runInNewContext('('+handler+')({target:{dataset:{overviewPanel:"settings"}}})',Object.assign(app,{$:s=>nodes.get(s)}));
    assert.equal(scroll,320);
    scroll=0;
    vm.runInNewContext('('+handler+')({target:{dataset:{},closest:()=>({dataset:{overviewPanel:"settings"}})}})',app);
    assert.equal(scroll,320,'点击快捷入口内的图标也应保留分区滚动位置');
    ctx.window.matchMedia=()=>({matches:false});
    keydown({key:'ArrowRight',preventDefault(){}});
    assert.equal(scroll,0,'桌面标签栏仍可跟随焦点独立滚动');
});

test('混合排序后台列表新增追加到全部末尾',async()=>{
    const {app}=fixture();
    app.v3=true;
    app.siteConfig.categories[0].bookmarks[0].allRank=4;
    app.siteConfig.categories.push({id:'other',name:'其他',bookmarks:[{id:'u',title:'原有',url:'https://old.test/'}]});
    app.siteSurface={getConfig:()=>app.siteConfig,changed(){}};
    app.renderGrid=()=>{};
    app.showUiDialog=async()=>({values:['追加项','https://new.test/','c','']});
    assert.equal(await app.addSiteListLink('c'),true);
    const saved=schema.validate(app.siteCandidate('site'));
    assert.deepEqual(Array.from(schema.allBookmarks(saved),b=>b.title),['初始','原有','追加项']);
});

for (const tab of ['settings', 'site']) for (const mode of ['dark', 'auto', 'light']) {
    test('旧版预览沿用经典明暗 ' + tab + ' ' + mode, () => {
        const { app, ctx } = fixture();
        const root = ctx.document.documentElement = {
            dataset: {}, setAttribute(k,v) { this[k]=v; }, removeAttribute(k) { delete this[k]; }
        };
        Object.assign(app, { classic:true, adminTab:tab, siteConfig:{...base(), themeStyle:'liquid', theme:mode} });
        app.configSnapshot = JSON.stringify(app.siteConfig);
        app.applySitePreviewTheme();
        assert.equal(root.dataset.themeStyle, 'classic');
        assert.equal(root['data-theme'] ?? 'auto', mode);
        assert.equal(app.siteConfig.themeStyle, 'liquid');
        const grid = { querySelectorAll: () => [] };
        const preview = { dataset:{}, querySelector:() => grid };
        app.renderGrid = app.renderSiteHeader = () => {};
        app.renderSitePreview(preview, app.siteConfig);
        assert.equal(preview.dataset.themeStyle, 'classic');
        assert.equal(preview.dataset.theme ?? 'auto', mode);
    });
}

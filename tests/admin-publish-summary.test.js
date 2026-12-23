'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const context = { window: {} };
vm.runInNewContext(fs.readFileSync('public/admin.js', 'utf8'), context);
const methods = context.window.createAdminMethods({
    $: () => null, $$: () => [], html: value => value, uid: () => 'test-id',
    API: {}, SYNC_PAGE_SIZE: 20
});
const summary = methods.sitePublishSummary;

const config = (categories) => ({ categories });

test('发布摘要按稳定标识区分新增、删除、字段修改和排序', () => {
    const previous = config([
        { id: 'work', name: '工作', bookmarks: [
            { id: 'a', title: 'Alpha', url: 'https://a.example' },
            { id: 'b', title: 'Beta', url: 'https://b.example' }
        ] },
        { id: 'learn', name: '学习', bookmarks: [{ id: 'c', title: 'Gamma', url: 'https://c.example' }] }
    ]);
    const next = config([
        { id: 'learn', name: '学习', bookmarks: [{ id: 'c', title: 'Gamma 2', url: 'https://c.example' }] },
        { id: 'work', name: '工作', bookmarks: [
            { id: 'b', title: 'Beta', url: 'https://b.example' },
            { id: 'd', title: 'Delta', url: 'https://d.example' }
        ] }
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(summary(previous, next))), {
        added: 1, removed: 1, changed: 1, reordered: true, total: 3
    });
});

test('无内容变化时摘要不产生虚假变更', () => {
    const previous = config([{ id: 'work', name: '工作', bookmarks: [
        { id: 'a', title: 'Alpha', url: 'https://a.example' }
    ] }]);
    assert.deepEqual(JSON.parse(JSON.stringify(summary(previous, structuredClone(previous)))), {
        added: 0, removed: 0, changed: 0, reordered: false, total: 1
    });
});

test('跨分类移动只计一处修改，增加分类不算调整顺序', () => {
    const bookmark = { id: 'a', title: '甲', url: 'https://a.test' };
    const before = config([{ id: 'work', bookmarks: [bookmark] }]);
    const after = config([{ id: 'work', bookmarks: [] }, { id: 'new', bookmarks: [bookmark] }]);
    assert.equal(summary(before, after).changed, 1);
    assert.equal(summary(before, after).reordered, false);
});

test('发布空导航需要独立风险确认，取消后不发布', async () => {
    const prompts = [];
    const app = {
        configDirty: true, siteConfig: config([]),
        sitePublishSummary: () => ({ total: 0 }),
        showUiDialog: async prompt => { prompts.push(prompt); return prompts.length === 1; }
    };
    assert.equal(await methods.confirmSitePublish.call(app), false);
    assert.equal(prompts[0].preview, app.siteConfig);
    assert.equal(prompts[1].danger, true);
});

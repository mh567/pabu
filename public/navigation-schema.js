((root) => {
    'use strict';
const FIELDS = ['theme', 'themeStyle', 'showBookmarkIcons', 'searchEngine', 'searchEngines', 'categories'];
// 新主题在此注册；样式集中在 themes.css，明暗偏好独立保留。
const THEMES = Object.freeze({
    classic: Object.freeze({ name: '经典', mode: null }),
    liquid: Object.freeze({ name: '液态玻璃', mode: null })
});
const LEGACY_THEMES = Object.freeze({ graphite: 'classic', prism: 'classic' });
function normalizeLegacy(config) {
    if (config && typeof config === 'object' && typeof config.themeStyle === 'string' && Object.hasOwn(LEGACY_THEMES, config.themeStyle)) {
        config.themeStyle = LEGACY_THEMES[config.themeStyle];
    }
    return config;
}
function appearance(config, classicEdition = false) {
    const requested = classicEdition && config.themeStyle === 'liquid' ? 'classic' : config.themeStyle;
    const style = Object.hasOwn(THEMES, requested) ? requested : 'classic';
    return { style, mode: THEMES[style].mode || (['light', 'dark'].includes(config.theme) ? config.theme : 'auto') };
}
function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function text(value, max = 200) { return typeof value === 'string' && value.trim().length > 0 && value.length <= max; }
function url(value) {
    if (!text(value, 4096)) return false;
    try { const parsed = new URL(value); return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password; } catch { return false; }
}
function keys(value, allowed) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) fail('配置包含不允许的字段');
}
function unique(items, max) {
    if (!Array.isArray(items) || items.length > max || items.some(i => !i || !text(i.id, 100)) || new Set(items.map(i => i.id)).size !== items.length) fail('配置数量或标识无效');
}
function validate(value) {
    keys(value, FIELDS);
    if (new TextEncoder().encode(JSON.stringify(value)).length > 1024 * 1024) fail('配置超过 1 MiB');
    if (!['auto', 'light', 'dark'].includes(value.theme) || typeof value.showBookmarkIcons !== 'boolean') fail('显示偏好无效');
    if (value.themeStyle !== undefined && (typeof value.themeStyle !== 'string' || !Object.hasOwn(THEMES, value.themeStyle))) fail('主题无效');
    unique(value.searchEngines, 50);
    if (!value.searchEngines.length || !value.searchEngines.some(e => e.id === value.searchEngine)) fail('请选择有效搜索引擎');
    for (const e of value.searchEngines) {
        keys(e, ['id', 'name', 'url']);
        if (!text(e.name) || !url(e.url) || /[{}]/.test(e.url)) fail('搜索引擎须使用 HTTP/HTTPS 关键词前缀地址');
    }
    unique(value.categories, 100); let count = 0; const ids = new Set(), ranks = new Set();
    for (const c of value.categories) {
        keys(c, ['id', 'name', 'bookmarks']);
        if (!text(c.name)) fail('分类名称无效');
        unique(c.bookmarks, 2000); count += c.bookmarks.length;
        for (const b of c.bookmarks) {
            keys(b, ['id', 'title', 'url', 'iconUrl', 'allRank']);
            if (b.allRank !== undefined) {
                if (!Number.isSafeInteger(b.allRank) || b.allRank < 0 || ranks.has(b.allRank)) fail('书签排序无效');
                ranks.add(b.allRank);
            }
            if (!text(b.title) || !url(b.url) || ids.has(b.id)) fail('导航链接无效');
            if (b.iconUrl !== undefined && (!url(b.iconUrl) || b.iconUrl.length > 2048 || b.iconUrl.includes('#'))) fail('导航图标地址无效');
            ids.add(b.id);
        }
    }
    if (count > 2000) fail('导航链接超过 2000 条');
    return value;
}
function publicConfig(value) {
    // 旧公开过滤只移除 privacyMode；再用封闭白名单隔离所有私人字段。
    const { privacyMode, ...legacy } = value;
    return Object.fromEntries(FIELDS.filter(k => k !== 'themeStyle' || legacy[k] !== undefined).map(k => [k, legacy[k]]));
}
// 未自定义时沿用分类展开顺序。删除自然留下间隙，下次拖排时重新编号。
function allBookmarks(config) {
    return config.categories.flatMap(c => c.bookmarks)
        .sort((a, b) => (a.allRank ?? Infinity) - (b.allRank ?? Infinity));
}
function moveAll(config, from, to) {
    const items = allBookmarks(config);
    const start = items.findIndex(item => item.id === from);
    const end = items.findIndex(item => item.id === to);
    if (start < 0 || end < 0 || start === end) return;
    items.splice(end, 0, items.splice(start, 1)[0]);
    items.forEach((item, index) => { item.allRank = index; });
}
// 混合数据中，原有未编号项排在新增项之前。批量新增保留输入顺序。
function appendRanks(config, additions = []) {
    const added = new Set(additions);
    const previous = allBookmarks(config).filter(item => !added.has(item));
    if (previous[0]?.allRank !== undefined) {
        previous.concat(additions).forEach((item, index) => { item.allRank = index; });
    }
}
const schema = { allBookmarks, moveAll, appendRanks, validate, publicConfig, FIELDS, THEMES, appearance, normalizeLegacy };
if (typeof module !== 'undefined' && module.exports) module.exports = schema;
else root.NavigationSchema = schema;
})(globalThis);

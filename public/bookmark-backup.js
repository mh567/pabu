((root, schema) => {
    'use strict';

    const MAX_BYTES = 1024 * 1024;
    let sequence = 0;

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, char => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[char]);
    }

    function decodeEntities(value, attribute = false) {
        const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
        return value.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]+);?/gi, (match, entity) => {
            // 网址中没有分号的名称可能是查询参数，保留其字面值。
            if (attribute && entity[0] !== '#' && !match.endsWith(';')) return match;
            if (entity[0] === '#') {
                const hex = entity[1]?.toLowerCase() === 'x';
                const point = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
                return Number.isFinite(point) && point > 0 && point <= 0x10ffff
                    ? String.fromCodePoint(point) : '\ufffd';
            }
            return named[entity.toLowerCase()] ?? match;
        });
    }

    function attributes(source) {
        const result = Object.create(null);
        const expression = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        let match;
        while ((match = expression.exec(source))) {
            const key = match[1].toLowerCase();
            if (!(key in result)) result[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '', true);
        }
        return result;
    }

    function parseHtml(text) {
        if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > MAX_BYTES) {
            throw new Error('书签文件超过 1 MiB 或内容无效');
        }
        // 单向扫描，不创建 DOM。丢弃注释和活动元素，未闭合的块不解析为链接。
        const tokens = text.matchAll(/<!--[\s\S]*?(?:-->|$)|<[^<>]*>|[^<]+/g);
        let ignored = null;
        const rows = [];
        const stack = [];
        let pendingCategory = null;
        let heading = null;
        let anchor = null;
        for (const [token] of tokens) {
            if (ignored) {
                if (token.startsWith('</') && token.slice(2, -1).trim().toLowerCase() === ignored) ignored = null;
                continue;
            }
            if (token[0] !== '<') {
                const textValue = decodeEntities(token).trim();
                if (heading) heading.value += textValue ? (heading.value ? ' ' : '') + textValue : '';
                if (anchor) anchor.value += textValue ? (anchor.value ? ' ' : '') + textValue : '';
                continue;
            }
            const tag = /^<\s*(\/?)\s*([a-z\d:-]+)\b([^>]*)>/i.exec(token);
            if (!tag) continue;
            const closing = !!tag[1];
            const name = tag[2].toLowerCase();
            if (!closing && ['script', 'style', 'iframe', 'object', 'svg', 'math'].includes(name)) {
                if (!token.endsWith('/>')) ignored = name;
                continue;
            }
            if (!closing && name === 'h3') heading = { value: '' };
            else if (closing && name === 'h3' && heading) {
                pendingCategory = heading.value.trim();
                heading = null;
            } else if (!closing && name === 'dl') {
                stack.push(pendingCategory || stack.at(-1) || '');
                pendingCategory = null;
            } else if (closing && name === 'dl') stack.pop();
            else if (!closing && name === 'a') anchor = { href: attributes(tag[3]).href || '', value: '' };
            else if (closing && name === 'a' && anchor) {
                rows.push({ category: stack.at(-1) || '', href: anchor.href, title: anchor.value.trim() });
                anchor = null;
            }
        }
        if (anchor) rows.push({ category: stack.at(-1) || '', href: anchor.href, title: anchor.value.trim() });
        return rows;
    }

    function nextId(used) {
        let id;
        do {
            id = typeof root.crypto?.randomUUID === 'function'
                ? root.crypto.randomUUID()
                : `bookmark-${Date.now().toString(36)}-${(++sequence).toString(36)}`;
        } while (used.has(id));
        used.add(id);
        return id;
    }

    function mergeHtml(text, config) {
        const base = schema.validate(JSON.parse(JSON.stringify(config)));
        const result = JSON.parse(JSON.stringify(base));
        const rows = parseHtml(text);
        const usedIds = new Set(result.categories.flatMap(category => [category.id, ...category.bookmarks.map(bookmark => bookmark.id)]));
        const knownUrls = new Set();
        for (const category of result.categories) {
            for (const bookmark of category.bookmarks) {
                try { knownUrls.add(new URL(bookmark.url).href); } catch {}
            }
        }
        // 194 只能在新增前给旧项编号，188 则没有排序字段或接口。
        const ranked = result.categories.some(c => c.bookmarks.some(b => b.allRank !== undefined));
        let added = 0;
        let invalid = 0, duplicates = 0;
        const initialCount = result.categories.reduce((sum, group) => sum + group.bookmarks.length, 0);
        const categoryMap = new Map(result.categories.map(category => [category.name.trim().toLocaleLowerCase(), category]));
        let looseCategory = null;
        for (const row of rows) {
            let parsed;
            try { parsed = new URL(row.href); } catch { invalid++; continue; }
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || !row.title.trim()) {
                invalid++;
                continue;
            }
            const url = parsed.href;
            if (knownUrls.has(url)) { duplicates++; continue; }
            if (url.length > 4096 || initialCount + added >= 2000) { invalid++; continue; }
            let category;
            if (row.category) {
                const key = row.category.trim().toLocaleLowerCase();
                category = categoryMap.get(key);
                if (!category) {
                    if (result.categories.length >= 100) { invalid++; continue; }
                    category = { id: nextId(usedIds), name: row.category.trim().slice(0, 200), bookmarks: [] };
                    if (!category.name) { invalid++; continue; }
                    result.categories.push(category);
                    categoryMap.set(category.name.toLocaleLowerCase(), category);
                }
            } else {
                if (!looseCategory) {
                    const key = '导入的书签';
                    looseCategory = categoryMap.get(key);
                    if (!looseCategory) {
                        if (result.categories.length >= 100) { invalid++; continue; }
                        looseCategory = { id: nextId(usedIds), name: key, bookmarks: [] };
                        result.categories.push(looseCategory);
                        categoryMap.set(key, looseCategory);
                    }
                }
                category = looseCategory;
            }
            const item = { id: nextId(usedIds), title: row.title.slice(0, 200), url };
            if (ranked) {
                if (!added) schema.appendRanks(result);
                item.allRank = initialCount + added;
            }
            category.bookmarks.push(item);
            added++;
            knownUrls.add(url);
        }
        schema.validate(result);
        return { config: result, added, invalid, duplicates };
    }

    function toHtml(config) {
        const valid = schema.validate(JSON.parse(JSON.stringify(config)));
        const lines = ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">', '<TITLE>Bookmarks</TITLE>', '<H1>Bookmarks</H1>', '<DL><p>'];
        for (const category of valid.categories) {
            lines.push(`    <DT><H3>${escapeHtml(category.name)}</H3>`, '    <DL><p>');
            for (const bookmark of category.bookmarks) {
                lines.push(`        <DT><A HREF="${escapeHtml(bookmark.url)}">${escapeHtml(bookmark.title)}</A>`);
            }
            lines.push('    </DL><p>');
        }
        lines.push('</DL><p>');
        return lines.join('\n');
    }

    const api = Object.freeze({ mergeHtml, toHtml, MAX_BYTES });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.BookmarkBackup = api;
})(typeof globalThis !== 'undefined' ? globalThis : this,
    typeof module !== 'undefined' && module.exports ? require('./navigation-schema') : globalThis.NavigationSchema);

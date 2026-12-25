'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const backup = require('../public/bookmark-backup');
const schema = require('../public/navigation-schema');

const base = () => ({
    theme: 'auto', showBookmarkIcons: false, searchEngine: 'google',
    searchEngines: [{ id: 'google', name: 'Google', url: 'https://google.com/search?q=' }],
    categories: [{ id: 'work', name: '工作', bookmarks: [
        { id: 'existing', title: '已有', url: 'https://example.com/' }
    ] }]
});

test('Netscape HTML 书签按分类合并，现有项目和分类保持不变', () => {
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>
        <DT><H3>工作</H3><DL><p>
        <DT><A HREF="https://example.com">重复</A>
        <DT><A HREF="https://new.example/path?a=1&amp;b=2">新项目 &amp; 文档</A>
        </DL><p>
        <DT><H3>学习 &amp; 阅读</H3><DL><p><DT><A HREF="https://read.example">文章</A></DL>
    </DL>`;
    const original = base();
    const result = backup.mergeHtml(html, original);
    assert.deepEqual({ added: result.added, invalid: result.invalid, duplicates: result.duplicates },
        { added: 2, invalid: 0, duplicates: 1 });
    assert.equal(result.config.categories[0].bookmarks[0].title, '已有');
    assert.equal(result.config.categories[0].bookmarks[1].title, '新项目 & 文档');
    assert.equal(result.config.categories[0].bookmarks[1].url, 'https://new.example/path?a=1&b=2');
    assert.equal(result.config.categories[1].name, '学习 & 阅读');
    assert.equal(original.categories.length, 1, '导入不会修改调用方配置');
    assert.equal(schema.validate(result.config), result.config);
});

test('无效地址、缺标题和危险协议计数为无效，不导入', () => {
    const html = `<DL><p><DT><A HREF="javascript:alert(1)">脚本</A>
        <DT><A HREF="data:text/html,hi">数据</A>
        <DT><A HREF="https://example.com/no-title"></A>
        <DT><A>无地址</A></DL>`;
    const result = backup.mergeHtml(html, base());
    assert.equal(result.added, 0);
    assert.equal(result.invalid, 4);
    assert.equal(result.duplicates, 0);
    assert.equal(result.config.categories.length, 1);
});

test('恶意标签按惰性文本处理，脚本内容和事件属性不会成为书签', () => {
    const html = `<script>fetch('https://attacker.invalid/');</script>
        <IMG SRC="https://attacker.invalid/pixel">
        <DT><A HREF="https://safe.example" ONCLICK="alert(1)">Safe</A>
        <svg><a href="https://bad.example">ignored</a></svg>`;
    const result = backup.mergeHtml(html, base());
    assert.equal(result.added, 1);
    assert.equal(result.config.categories[1].bookmarks[0].title, 'Safe');
    assert.equal(JSON.stringify(result.config).includes('attacker.invalid'), false);
    assert.equal(JSON.stringify(result.config).includes('ONCLICK'), false);
});

test('导出使用 Netscape 格式并往返保持分类、名称及地址', () => {
    const config = base();
    config.categories.push({ id: 'reading', name: `It's <useful> & “safe”`, bookmarks: [
        { id: 'quote', title: 'A & B <guide>', url: 'https://example.org/?a=1&b="two"' }
    ] });
    const html = backup.toHtml(config);
    assert.match(html, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
    assert.match(html, /A &amp; B &lt;guide&gt;/);
    assert.match(html, /a=1&amp;b=&quot;two&quot;/);
    const imported = backup.mergeHtml(html, base());
    assert.equal(imported.added, 1);
    assert.equal(imported.config.categories[1].name, `It's <useful> & “safe”`);
    assert.deepEqual(imported.config.categories[1].bookmarks.map(({ title, url }) => ({ title, url })),
        [{ title: 'A & B <guide>', url: 'https://example.org/?a=1&b=%22two%22' }]);
});

test('文件体积上限和配置结构校验在读写两端生效', () => {
    assert.throws(() => backup.mergeHtml(' '.repeat(backup.MAX_BYTES + 1), base()), /1 MiB/);
    assert.throws(() => backup.toHtml({ categories: [] }), /无效|显示偏好|搜索引擎/);
    const invalidConfig = { ...base(), theme: 'unexpected' };
    assert.throws(() => backup.mergeHtml('<DL></DL>', invalidConfig), /无效/);
});

test('CommonJS 导出包含导入和导出 API', () => {
    assert.equal(typeof backup.mergeHtml, 'function');
    assert.equal(typeof backup.toHtml, 'function');
    assert.equal(backup.MAX_BYTES, 1024 * 1024);
});

for (const query of ['a=1&amp=2', 'a=1&AMP=2&gt=3', 'a=1&amp;b=2', 'a=1&#38;b=2', 'a=1&#x26;b=2']) {
    test('BK04 HTML 属性实体和查询参数 '+query, () => {
        const {config,added} = backup.mergeHtml('<a href="https://example.test/?'+query+'">链接</a>',base());
        assert.equal(added,1);
        const expected = query.includes(';') ? 'a=1&b=2' : query;
        assert.equal(config.categories.at(-1).bookmarks[0].url,'https://example.test/?'+expected);
    });
}

test('BK04 HTML 往返保留标题和分类内部连续空白及实体字面量', () => {
    const input=base();
    input.categories[0].name='分   类';
    input.categories[0].bookmarks[0].title='甲   乙 &amp; 丙';
    input.categories[0].bookmarks[0].url='https://example.test/?a=1&amp=2';
    const {config}=backup.mergeHtml(backup.toHtml(input),{...base(),categories:[]});
    assert.equal(config.categories[0].bookmarks[0].title,'甲   乙 &amp; 丙');
    assert.equal(config.categories[0].name,'分   类');
    assert.equal(config.categories[0].bookmarks[0].url,input.categories[0].bookmarks[0].url);
});

test('BK04 HTML 导出含空分类和同名分类，导入仅合并有效网址并去重', () => {
    const input=base();
    input.categories.push({id:'empty',name:'空分类',bookmarks:[]},
        {id:'same',name:'工作',bookmarks:[{id:'two',title:'第二条',url:'https://example.test/2'}]});
    const html=backup.toHtml(input);
    assert.match(html,/<H3>空分类<\/H3>/);
    assert.equal(html.match(/<H3>工作<\/H3>/g).length,2);
    const {config,added,duplicates,invalid}=backup.mergeHtml(html,base());
    assert.deepEqual([added,duplicates,invalid],[1,1,0]);
    assert.deepEqual(config.categories.map(c=>c.name),['工作']);
    assert.deepEqual(config.categories[0].bookmarks.map(b=>b.title),['已有','第二条']);
});

test('缓存 188 原校验器首次加载新版备份模块仍可合并 HTML',()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const ctx=vm.createContext({TextEncoder,URL});
    // ba34c932 的实际 core 脚本，保持旧标签页的内存接口。
    vm.runInContext(fs.readFileSync('tests/fixtures/navigation-schema-188.js','utf8'),ctx);
    assert.equal(ctx.NavigationSchema.appendRanks,undefined);
    vm.runInContext(fs.readFileSync('public/bookmark-backup.js','utf8'),ctx);
    const result=ctx.BookmarkBackup.mergeHtml('<DL><DT><A HREF="https://fresh.test/">新增</A></DL>',base());
    assert.equal(result.added,1);
    assert.equal(ctx.NavigationSchema.validate(result.config).categories.at(-1).bookmarks[0].title,'新增');
});

test('混合排序 HTML 新增按文件顺序追加，不穿插已有未编号项',()=>{
    const config=base();
    config.categories[0].bookmarks[0].allRank=12;
    config.categories.push({id:'b',name:'学习',bookmarks:[{id:'u',title:'原有',url:'https://old.test/'}]});
    const result=backup.mergeHtml('<DL><DT><H3>学习</H3><DL><DT><A HREF="https://first.test/">甲</A></DL>'+
        '<DT><H3>工作</H3><DL><DT><A HREF="https://next.test/">乙</A></DL></DL>',config);
    assert.deepEqual(schema.allBookmarks(result.config).map(b=>b.title),['已有','原有','甲','乙']);
    assert.equal(config.categories[1].bookmarks[0].allRank,undefined);
});

test('跨代回归 缓存 194 校验器混合排序追加保留文件顺序',()=>{
    const vm=require('node:vm'),fs=require('node:fs');
    const ctx=vm.createContext({TextEncoder,URL});
    vm.runInContext(fs.readFileSync('tests/fixtures/navigation-schema-194.js','utf8'),ctx);
    vm.runInContext(fs.readFileSync('public/bookmark-backup.js','utf8'),ctx);
    const config=base();
    config.categories[0].bookmarks[0].allRank=12;
    config.categories.push({id:'b',name:'学习',bookmarks:[{id:'u',title:'原有',url:'https://old.test/'}]});
    const result=ctx.BookmarkBackup.mergeHtml('<DL><DT><H3>学习</H3><DL><DT><A HREF="https://first.test/">甲</A></DL>'+
        '<DT><H3>工作</H3><DL><DT><A HREF="https://next.test/">乙</A></DL></DL>',config);
    ctx.NavigationSchema.validate(result.config);
    assert.deepEqual(Array.from(ctx.NavigationSchema.allBookmarks(result.config),b=>b.title),['已有','原有','甲','乙']);
});

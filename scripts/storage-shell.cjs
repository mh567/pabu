'use strict';
// 在修改首页或核心脚本后执行，生成 HTML 完整性标记和同一批 SW 条目。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { transformSync } = require('esbuild');
const development = '532';
// 单载荷入口固定使用 core/，历史根路径只用于识别旧缓存。
function validateVersion(version) {
    const number = /^([1-9]\d*)(?:-safe|-compat)?$/.exec(version)?.[1];
    if (!Number.isSafeInteger(Number(number)) || Number(number) < 66) throw Error('无效或不兼容的缓存代号');
}
function pin(root, version) {
    validateVersion(version);
    const file = name => path.join(root, name);
    const hash = bytes => 'sha384-' + createHash('sha384').update(bytes).digest('base64');
    let html = fs.readFileSync(file('index.html'), 'utf8');
    const { version: release } = require('../version.json');
    if (!/^\d+\.\d+\.\d+$/.test(release)) throw Error('发布版本号无效');
    html = html.replace(/<meta name="pabu-version" content="[^"]*">/, `<meta name="pabu-version" content="${release}">`);
    const worker = fs.readFileSync(file('sw.js'), 'utf8');
    const shell = {}, sources = [], batch = [];
    fs.mkdirSync(file('core'), { recursive: true });
    for (const name of ['navigation-schema.js','share-code.js','local-navigation.js','app.js']) {
        const original = fs.readFileSync(file(name), 'utf8');
        const code = transformSync(original, {
            minifySyntax: true, minifyWhitespace: true, charset: 'utf8', target: 'es2022'
        }).code;
        const asset = 'core/' + name;
        fs.writeFileSync(file(asset), code);
        const src = asset + '?v=' + version;
        const integrity = shell['/' + src] = hash(code);
        batch.push({ src, integrity });
        sources.push(code);
    }
    if (!html.includes('const coreBatch = ') || !html.includes('const packed = ')) throw Error('缺少首页脚本载荷');
    html = html.replace(/const coreVersion = '[^']*';/, "const coreVersion = '" + version + "';");
    html = html.replace(/const coreBatch = .*;$/m, () => 'const coreBatch = ' + JSON.stringify(batch) + ';');
    // 同一份源样式供独立后台、取件页和首页组件使用。
    const shared = [...fs.readFileSync(file('admin.css'), 'utf8')
        .matchAll(/\/\* home(?: (\([^)]+\)))? \*\/([\s\S]*?)\/\* \/home \*\//g)];
    if (!shared.length) throw Error('缺少首页组件样式');
    let css = shared.map(([,media,body]) => media ? '@media ' + media + ' {' + body + '}' : body)
        .join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\.modal, /g, '').replace(/\.modal \.btn(:hover)?,\s*/g, '');
    // 兼容入口和 v52 离线过渡都可能只有旧版基础样式。
    {
        const theme = fs.readFileSync(path.join(__dirname, '../public/themes.css'), 'utf8');
        const controls = theme.split('/* home controls */')[1];
        if (!controls) throw Error('缺少兼容入口控件');
        const touch = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8').split('/* home touch */')[1];
        if (!touch) throw Error('缺少触屏操作样式');
        css += controls + touch;
    }
    const controlsCSS = transformSync(css, { loader: 'css', minifyWhitespace: true, charset: 'utf8' }).code;
    fs.writeFileSync(file('home-controls.css'), controlsCSS);
    // v52 控制器只缓存新 HTML 时，按需恢复同版首页控件样式。
    const fallback = JSON.stringify(fs.readFileSync(file('home-controls.css'), 'utf8')).replaceAll('<', '\\u003c');
    html = html.replace(/const homeFallback = .*;$/m, () => 'const homeFallback = ' + fallback + ';');
    for (const asset of ['styles.css', 'themes.css', 'home-controls.css', 'wallpaper.js']) {
        shell['/' + asset] = hash(fs.readFileSync(file(asset)));
    }
    const packed = require('node:zlib').gzipSync(JSON.stringify(sources), { level: 9 }).toString('base64');
    html = html.replace(/const packed = '[^']*';/, "const packed = '" + packed + "';");
    const v3 = {};
    for (const name of ['manifest.json','home.js','optics.js','home.css','share.css','ui.css','surfaces.css','sky.webp']) {
        v3['/v3/' + name] = hash(fs.readFileSync(file('v3/' + name)));
    }
    shell['/'] = shell['/index.html'] = hash(html);
    if (!/const SHELL = \{[^;]*\};/.test(worker)) throw Error('缺少缓存清单');
    fs.writeFileSync(file('index.html'), html);
    fs.writeFileSync(file('sw.js'), worker.replace(/const CACHE = '[^']+';/, "const CACHE = 'pabu-v" + version + "';")
        .replace(/const V3 = \{[^;]*\};/, 'const V3 = ' + JSON.stringify(v3,null,4) + ';')
        .replace(/const ADMIN_STYLE = '[^']*';/, "const ADMIN_STYLE = '" + hash(fs.readFileSync(file('admin.css'))) + "';")
        .replace(/const SHELL = \{[^;]*\};/, 'const SHELL = ' + JSON.stringify(shell,null,4) + ';'));
}
module.exports = pin;
function copyPublic(destination, version) {
    validateVersion(version);
    // 只写全新目录。复制静态资源，保持后台与独立取件入口原样。
    const root = path.resolve(destination);
    const current = path.resolve('public');
    if (root === current || root.startsWith(current + path.sep)) throw Error('回退副本应与原目录隔离');
    // 同一批发布目录共用登记表。即使构建中断也保留代号，避免复用。
    const marker = path.join(path.dirname(root), '.pabu-v' + version);
    if (fs.existsSync(marker)) throw Error('缓存代号已登记，请使用新版本');
    fs.mkdirSync(root);
    fs.writeFileSync(marker, path.basename(root), { flag: 'wx' });
    fs.cpSync(current, root, { recursive: true, force: false, errorOnExist: true });
    return root;
}
pin.restore = (destination, version) => {
    if (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version)) || Number(version) <= Number(development)) {
        throw Error('请指定大于开发版本的新正常版本号');
    }
    pin(copyPublic(destination, version), version);
};
pin.compat = (destination, number = development) => {
    const version = number + '-compat';
    // 只取历史展示资源。脚本、后台和数据操作沿用预先验证过的版本 2 兼容包。
    const archived = name => require('node:child_process').execFileSync('git',
        ['show', '7064d2a196fdcc766943cba0e2aa5bbef636d71a:public/' + name], { encoding: 'utf8' });
    const previous = archived('index.html'), themes = archived('themes.css');
    const root = copyPublic(destination, version);
    const file = path.join(root, 'index.html');
    const current = fs.readFileSync(file, 'utf8');
    const controls = current.match(/<div id="localCheckpoint" hidden>[\s\S]*?(?=\s*<\/details>)/)?.[0];
    const htmlButton = current.match(/<button [^>]*id="localHtmlBtn"[^>]*>.*?<\/button>/)?.[0];
    const notice = current.match(/<p id="legacyHomeNotice"[^>]*>[^<]+<\/p>/)?.[0];
    if (!controls || !htmlButton || !notice) throw Error('请核对兼容入口控件');
    // 提示独立于旧首页布局，基础模式启动时由同版恢复脚本显示。
    const body = previous.slice(previous.indexOf('<body>'))
        .replace('<body>', () => '<body>\n    ' + notice)
        .replace('导出导航</button>', '导出导航</button>' + htmlButton)
        .replace('accept="application/json,.json"', 'accept="application/json,.json,text/html,.html,.htm"')
        .replace(/(id="localDataDetails"[\s\S]*?)(<\/details>)/, '$1' + controls + '$2');
    fs.writeFileSync(file, current.slice(0, current.indexOf('<body>')) + body);
    fs.writeFileSync(path.join(root, 'themes.css'), themes);
    pin(root, version);
};
pin.rollback = (destination, number = development) => {
    const version = number + '-safe';
    const root = copyPublic(destination, version);
    const file = path.join(root, 'index.html');
    const index = fs.readFileSync(file, 'utf8');
    if (!index.includes('<html lang="zh-CN">')) throw Error('首页入口变化，请核对回退模式');
    fs.writeFileSync(file, index.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-storage-readonly>'));
    pin(root, version);
};
if (require.main === module) {
    if (process.argv[2] === '--rollback') pin.rollback(process.argv[3], process.argv[4]);
    else if (process.argv[2] === '--compat') pin.compat(process.argv[3], process.argv[4]);
    else if (process.argv[2] === '--restore') pin.restore(process.argv[3], process.argv[4]);
    else if (process.argv.length === 2) {
        pin('public', development);
        require('./precompress.cjs')();
    }
    else throw Error('未知构建参数');
}

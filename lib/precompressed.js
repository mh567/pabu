'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { brotliDecompress, gunzip } = require('node:zlib');

// 限定为公开静态文件。不得按请求参数构造磁盘路径。
const assets = [
    'index.html', 'styles.css', 'themes.css', 'home-controls.css',
    'v3/home.js', 'v3/optics.js', 'v3/home.css', 'v3/ui.css', 'v3/surfaces.css', 'v3/share.css'
];
const routes = new Map(assets.map(name => ['/' + name, name]));
for (const url of ['/', '/classic', '/classic/', '/admin', '/admin/', '/classic/admin', '/classic/admin/']) {
    routes.set(url, 'index.html');
}
const decode = { br: promisify(brotliDecompress), gzip: promisify(gunzip) };

function precompressed(root) {
    const cache = new Map();
    async function read(name, encoding) {
        const original = path.join(root, 'public', name);
        const compressed = path.join(root, 'lib/precompressed', name + (encoding === 'br' ? '.br' : '.gz'));
        const stats = await Promise.all([fs.stat(original), fs.stat(compressed)]);
        const stamp = stats.map(s => [s.dev, s.ino, s.ctimeMs, s.mtimeMs, s.size].join(':')).join('/');
        const hit = cache.get(compressed);
        if (hit?.stamp === stamp) return hit.pending;

        // 兼容仅替换 public 的离线回退。原件或压缩件变化后，先逐字节校验再复用。
        const pending = Promise.all([fs.readFile(original), fs.readFile(compressed)])
            .then(async ([source, body]) => {
                const unpacked = await decode[encoding](body, { maxOutputLength: source.length });
                return source.equals(unpacked) ? body : null;
            }).catch(() => null);
        cache.set(compressed, { stamp, pending });
        return pending;
    }

    return async (req, res, next) => {
        const name = routes.get(req.path);
        if (!name || !['GET', 'HEAD'].includes(req.method) || req.headers.range ||
            req.headers['if-match'] || req.headers['if-unmodified-since']) return next();
        res.vary('Accept-Encoding');
        const accept = req.get('Accept-Encoding');
        if (!accept) return next();
        // 浏览器通常先列 gzip。没有显式权重时与 compression 一样优先 Brotli。
        const encoding = !accept.includes(';') && req.acceptsEncodings('br') === 'br'
            ? 'br' : req.acceptsEncodings('br', 'gzip', 'deflate', 'identity');
        if (encoding !== 'br' && encoding !== 'gzip') return next();
        const body = await read(name, encoding).catch(() => null);
        if (!body) return next();
        res.set('Cache-Control', 'public, max-age=0');
        res.set('Content-Encoding', encoding);
        res.type(path.extname(name)).send(body);
    };
}

module.exports = { assets, precompressed };

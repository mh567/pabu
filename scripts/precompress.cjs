'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { assets } = require('../lib/precompressed');

function build() {
    for (const name of assets) {
        const input = fs.readFileSync(path.join(__dirname, '../public', name));
        const target = path.join(__dirname, '../lib/precompressed', name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const br = zlib.brotliCompressSync(input, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
        const gz = zlib.gzipSync(input, { level: 9 });
        fs.writeFileSync(target + '.br', br);
        fs.writeFileSync(target + '.gz', gz);
    }
}
if (require.main === module) build();
module.exports = build;

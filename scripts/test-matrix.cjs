'use strict';

// Build a fresh checklist without copying any historical verdicts.
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../docs/v3.3-operation-matrix.md'), 'utf8');
const rows = source.split(/\r?\n/).filter(line => /^\|\d+\|/.test(line))
    .map(line => line.split('|').slice(1, 3));
const id = n => String(n).padStart(3, '0');
if (rows.length !== 144 || rows.some(([key, name], i) => key !== id(i + 1) || !name.trim())) {
    throw new Error('操作表应连续覆盖 001 至 144，请核对编号、名称和表格格式');
}
const selected = new Set();
const args = process.argv.slice(2);
const includeSpecial = args.includes('--special');
for (const arg of args) {
    if (arg === '--special') continue;
    const match = /^(\d{3})(?:-(\d{3}))?$/.exec(arg);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? first);
    if (!match || first < 1 || last > rows.length || first > last) {
        console.error('编号应为 001 至 144 的单项或升序范围，例如 035-038 088');
        process.exit(1);
    }
    for (let n = first; n <= last; n++) selected.add(id(n));
}
if (!selected.size || includeSpecial) {
    const guide = fs.readFileSync(path.join(__dirname, '../docs/test-matrix.md'), 'utf8');
    const checks = guide.split(/\r?\n/).filter(line => /^\| [A-Z-]+-\d{3} \|/.test(line))
        .map(line => line.split('|').slice(1, 3).map(value => value.trim()));
    if (checks.length !== 10 || new Set(checks.map(([key]) => key)).size !== 10 ||
        checks.some(([, name]) => !name)) throw new Error('专项表应包含 10 个不同编号及操作');
    rows.push(...checks);
}
console.log('|编号|操作|入口与环境|状态场景与步骤|预期与实测|结论|证据与复测|');
console.log('|---|---|---|---|---|---|---|');
for (const [key, name] of rows) {
    if (!selected.size || selected.has(key) || (includeSpecial && !/^\d/.test(key))) console.log('|' + key + '|' + name + '||||未执行||');
}

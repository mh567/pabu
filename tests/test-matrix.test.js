'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const script = require.resolve('../scripts/test-matrix.cjs');
const source = fs.readFileSync(script, 'utf8');
function run(args, change = text => text) {
    const lines = [];
    vm.runInNewContext(source, {
        __dirname: path.dirname(script),
        require: name => name === 'node:fs' ? {readFileSync: file => change(fs.readFileSync(file, 'utf8'))} : require(name),
        process: {argv: ['node', script, ...args], exit: code => {throw Error('exit ' + code);}},
        console: {log: line => lines.push(line), error() {}}
    });
    return lines.slice(2);
}
test('完整矩阵包含连续编号及十项专项，所有状态独立留空', () => {
    const rows = run([]);
    assert.equal(rows.length, 154);
    for (const row of rows) assert.deepEqual(row.split('|').slice(3), ['', '', '', '未执行', '', '']);
    assert.deepEqual(rows.slice(144).map(row => row.split('|')[1]),
        ['UI-ADMIN-001','ADMIN-002','NAV-001','DATA-001','SYNC-001','SHARE-001','RTC-001','CACHE-001','PERF-001','UI-SHARED-001']);
    assert.equal(run(['144','--special','--special']).length, 11);
    assert.deepEqual(run(['144','001-002','002','001']).map(row => row.split('|')[1]), ['001','002','144']);
});
test('拒绝越界、逆序、空参数、缺号和重复的矩阵', () => {
    for (const arg of ['000','145','144-001','001-145','1','abc','',' 001','--other'])
        assert.throws(() => run([arg]), /exit 1/);
    for (const replacement of ['', '|001|'])
        assert.throws(() => run([], s => s.replace('|002|', replacement)), /连续覆盖/);
    for (const replacement of ['', 'NAV-001'])
        assert.throws(() => run([], s => s.replace('| ADMIN-002 |', '| ' + replacement + ' |')), /专项表/);
});

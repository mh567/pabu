'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const root = process.argv[2];
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').trim();
const entries = (name) => fs.readdirSync(path.join(root, name));
const events = [];
const cases = [
    'navigation',
    'homeText',
    'shareText',
    'missingInit',
    'oldChunk',
    'oldFinish',
    'cancelUpload',
    'independent',
    'replace',
    'slow',
    'refuse',
    'manual',
    'consent',
    'expiry',
    'afterSuccess',
    'senderCancel',
    'direct',
    'fallback'
];

for (const [group, total] of [
    ['flows', 16],
    ['direct', 1],
    ['fallback', 1]
]) {
    assert.equal(read(group + '.exit'), '0', group);
    const lines = read(group + '.log').split('\n');
    for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
        const expected = ['tests', 'pass'].includes(key) ? total : 0;
        assert.ok(lines.includes('# ' + key + ' ' + expected), group + ' ' + key);
    }
    for (const line of read(group + '/events.jsonl').split('\n')) events.push(JSON.parse(line));
}
const of = (event) => events.filter((e) => e.event === event);
const counts = {};
for (const { event } of events) counts[event] = (counts[event] || 0) + 1;
console.log(counts);
for (const key of ['fail', 'fatal', 'external blocked', 'dialog', 'pageerror', 'cleanup failed']) {
    assert.equal(of(key).length, 0, key);
}
assert.deepEqual(
    of('result')
        .map((e) => e.name)
        .sort(),
    cases.sort()
);
assert.deepEqual(
    of('unconfirmed write').map((e) => [e.name, e.method]),
    [['cancelUpload', 'PUT']]
);
assert.deepEqual(
    of('verified cancellation').map((e) => e.name),
    ['cancelUpload']
);
assert.deepEqual(
    of('join response').map((e) => e.status),
    [200, 409, 200, 410]
);
assert.equal(of('peer timeline').length, 3);
assert.ok(of('result').every((e) => e.ok));
for (const name of cases) {
    for (const key of ['start', 'closed'])
        assert.equal(of(key).filter((e) => e.name === name).length, name === 'direct' ? 2 : 1);
}
for (const [event, n] of Object.entries({
    'page clean': 34,
    download: 13,
    disk: 11,
    pair: 4,
    connected: 16,
    'download guard': 3,
    'metadata and grant checked': 3,
    removed: 4,
    'first chunk': 3,
    copy: 6,
    measured: 2,
    compatibility: 3,
    cancelled: 1,
    refused: 1,
    'encrypted upload': 3,
    'encrypted text': 2
})) {
    assert.equal(of(event).length, n, event);
}
for (const pair of [...of('pair'), ...of('connected')]) assert.ok(pair.loop && pair.selected);
assert.deepEqual(
    of('join refused')
        .map((e) => e.status)
        .sort(),
    [409, 410, 410, 410, 410]
);
for (const key of ['measured', 'join refused', 'refused', 'compatibility', 'removed', 'cancelled', 'copy'])
    console.log(key, of(key));
for (const dir of ['runtime', 'home']) assert.equal(entries(dir).length, 0, dir);

const files = ['flows', 'direct', 'fallback'].flatMap((group) =>
    entries(group)
        .filter((f) => /\.(bin|txt|json)$/.test(f))
        .map((f) => group + '/' + f)
);
assert.equal(files.length, 13);
const disk = new Map(of('disk').map((e) => ['flows/' + e.name + '-' + e.id, e]));
const large = Buffer.alloc(16777216);
const data = Buffer.alloc(4194441);
for (let i = 0; i < large.length; i++) large[i] = (i * 31 + (i >>> 13)) & 255;
for (let i = 0; i < data.length; i++) data[i] = (i * 29 + (i >>> 9)) & 255;
for (const file of files) {
    const bytes = fs.readFileSync(path.join(root, file));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (file.startsWith('flows/')) {
        assert.equal(disk.get(file)?.sha256, hash);
        assert.equal(disk.get(file).bytes, bytes.length);
    }
    if (file === 'flows/navigation-export.json') {
        const nav = JSON.parse(bytes);
        assert.deepEqual(Object.keys(nav).sort(), ['config', 'schemaVersion']);
        assert.equal(nav.schemaVersion, 1);
        assert.equal(Object.keys(nav.config).length, 6);
    } else if (file === 'direct/benchmark.bin') assert.ok(bytes.equals(large));
    else if (file === 'fallback/fallback.txt')
        assert.ok(bytes.equals(Buffer.from('relay fallback content\n第二行\n')));
    else if (file.endsWith('.txt')) assert.ok(bytes.equals(Buffer.from('Pabu synthetic 中文 🧭\nsecond line')));
    else assert.ok(bytes.equals(data));
    console.log(file, bytes.length, hash);
}
console.log('18 cases, 13 downloads verified');

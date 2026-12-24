'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { protect, release } = require('./helpers/browser-host.cjs');

for (const mode of ['input', 'draft', 'transfer', 'request', 'failed write', 'reading', 'search', 'new tab', 'safe']) {
    test('隔离宿主回收 ' + mode, async () => {
        const closed = [];
        const contexts = ['first', 'second'].map(name => {
            const context = new EventEmitter();
            const page = Object.assign(new EventEmitter(), {
                url: () => 'http://127.0.0.1:12345/', context: () => context,
                goto() {}, reload() {},
                evaluate: async fn => {
                    if (name === 'first' && mode === 'new tab') pages.push({});
                    const app = { transferActive: mode === 'transfer', configDirty: mode === 'draft',
                        clearPrivateState() { throw Error('越权清稿'); } };
                    const document = {querySelector: selector => {
                        if (mode === 'search' && selector === '#searchInput') return {value: ' '};
                        return mode === 'input' ? {} : null;
                    }};
                    return require('node:vm').runInNewContext('(' + fn + ')()', {
                        window: {app: name === 'first' ? app : {}}, document: name === 'first' ? document : {querySelector: () => null}
                    });
                }
            });
            const pages = [page];
            context.pages = () => pages;
            context.close = async () => closed.push(name);
            return protect(context);
        });
        if (mode === 'request') contexts[0].emit('request', {method: () => 'POST', url: () => 'http://127.0.0.1:12345/api/config'});
        if (mode === 'failed write' || mode === 'reading') {
            const req = {method: () => mode === 'reading' ? 'GET' : 'POST', url: () => 'http://127.0.0.1:12345/api/config'};
            contexts[0].emit('request', req);
            if (mode === 'failed write') contexts[0].emit('requestfailed', req);
        }
        const finish = () => release(contexts, () => closed.push('browser'));
        if (mode === 'safe') {
            await finish();
            assert.deepEqual(closed.sort(), ['browser','first','second']);
        } else {
            await assert.rejects(finish(), /保留/);
            assert.deepEqual(closed, ['second']);
        }
    });
}

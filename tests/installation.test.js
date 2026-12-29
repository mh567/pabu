'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const processes = require('node:child_process');
const bcrypt = require('bcrypt');
const { installation } = require('./helpers/installation');

function sandbox(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-owner-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(os, 'tmpdir', () => root);
    fs.mkdirSync(path.join(root, 'pabu-auth-neighbor'));
    return () => assert.deepEqual(fs.readdirSync(root), ['pabu-auth-neighbor']);
}

test('监听受限时原样报告 EPERM，不创建安装目录', async t => {
    const empty = sandbox(t);
    const error = Object.assign(new Error('listen EPERM'), { code: 'EPERM' });
    const mkdir = t.mock.method(fs, 'mkdtempSync');
    t.mock.method(net.Server.prototype, 'listen', function () {
        process.nextTick(() => this.emit('error', error));
    });
    await assert.rejects(installation(t), e => e === error);
    assert.equal(mkdir.mock.callCount(), 0);
    empty();
});

for (const [target, name] of [[{}, 'after'], [fs, 'cpSync'], [fs, 'symlinkSync'], [bcrypt, 'hash'], [fs, 'writeFileSync']]) {
    test('初始化失败立即回收 ' + name, async t => {
        const empty = sandbox(t);
        const error = new Error(name);
        const fail = () => { throw error; };
        let hook;
        if (name !== 'after') t.mock.method(target, name, fail);
        await assert.rejects(installation({ after: name === 'after' ? fail : fn => { hook = fn; } }), e => e === error);
        empty();
        await hook?.();
        empty();
    });
}

test('启用 GEO 时保留独立副本，禁用时省去数据库，正常停止可重启', async t => {
    const empty = sandbox(t);
    const hooks = [];
    const owner = { after: fn => hooks.push(fn) };
    const geo = await installation(owner, { env: { GEO_ENABLED: 'true' } });
    const env = {};
    const plain = await installation(owner, { env });
    const db = 'lib/geo/ip2region_v4.xdb';
    assert.equal(fs.existsSync(path.join(plain.dir, db)), false);
    const source = fs.statSync(path.resolve(__dirname, '..', db));
    const copy = fs.statSync(path.join(geo.dir, db));
    assert.equal(copy.size, source.size);
    assert.notDeepEqual([copy.dev, copy.ino], [source.dev, source.ino]);
    try {
        await plain.start();
        await Promise.all([plain.stop(), plain.stop()]);
        env.GEO_ENABLED = 'true';
        await plain.start();
        assert.equal(fs.statSync(path.join(plain.dir, db)).size, source.size);
        await Promise.all([hooks[1](), hooks[1]()]);
        assert.ok(fs.existsSync(geo.dir));
    } finally {
        for (const hook of hooks) await hook();
    }
    empty();
});

test('服务启动异步失败与停止异常均可追溯，目录仍回收', async t => {
    const empty = sandbox(t);
    const startError = new Error('spawn');
    const stopError = new Error('stop');
    const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, signalCode: null,
        kill(signal) {
            if (signal !== 'SIGKILL') throw stopError;
            this.emit('close');
            return true;
        }
    });
    t.mock.method(processes, 'spawn', () => {
        process.nextTick(() => child.emit('error', startError));
        return child;
    });
    let hook;
    const app = await installation({ after: fn => { hook = fn; } });
    await assert.rejects(app.start(), e => e.cause === startError && e.errors[1] === stopError);
    await assert.rejects(hook(), e => e === stopError);
    empty();
});

test('工作进程跳过 after 退出，专属服务随 IPC 断开退出', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-interrupted-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const worker = processes.spawnSync(process.execPath, ['-e', `
        const { installation } = require('./tests/helpers/installation');
        (async () => {
            const app = await installation({ after() {} });
            await app.start();
            require('node:fs').writeSync(1, app.base);
            process.exit(17);
        })();
    `], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000 });
    assert.equal(worker.status, 17, worker.stderr);
    const port = Number(new URL(worker.stdout).port);
    for (let i = 0; i < 50; i++) {
        const probe = net.createServer();
        const result = await new Promise(resolve => {
            probe.once('error', err => resolve(err.code));
            probe.listen(port, '127.0.0.1', () => probe.close(() => resolve('closed')));
        });
        if (result === 'closed') return;
        assert.equal(result, 'EADDRINUSE');
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('工作进程退出后服务仍在监听');
});

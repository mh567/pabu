'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const processes = require('node:child_process');
const bcrypt = require('bcrypt');
const ROOT = path.join(__dirname, '../..');

const GEO_DB = path.join(ROOT, 'lib/geo/ip2region_v4.xdb');

async function freePort() {
    const probe = net.createServer();
    try {
        probe.listen(0, '127.0.0.1');
        await once(probe, 'listening');
        return probe.address().port;
    } finally {
        if (probe.listening) {
            await new Promise((resolve, reject) => probe.close(err => err ? reject(err) : resolve()));
        }
    }
}

async function installation(t, options = {}) {
    const port = String(await freePort());
    const base = `http://127.0.0.1:${port}`;
    let geoPending = (options.env?.GEO_ENABLED ?? 'false') === 'false';
    let child, drained, stopping, cleanup, logs = '';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-auth-'));

    async function removeInstallation() {
        let stopError;
        try {
            await stop();
        } catch (error) {
            stopError = error;
        }
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
            if (stopError) throw new AggregateError([stopError, error], stopError.message, { cause: stopError });
            throw error;
        }
        if (stopError) throw stopError;
    }

    function dispose() {
        return cleanup ??= removeInstallation();
    }

    async function rollback(error) {
        try {
            await dispose();
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], error.message, { cause: error });
        }
        throw error;
    }

    try {
        t.after(dispose);
        for (const name of ['server.js', 'lib', 'server-config', 'public', 'version.json', 'CHANGELOG.json']) {
            fs.cpSync(path.join(ROOT, name), path.join(dir, name), {
                recursive: true, mode: fs.constants.COPYFILE_FICLONE,
                filter: source => !geoPending || source !== GEO_DB
            });
        }
        fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
        fs.writeFileSync(path.join(dir, '.admin-password.json'), JSON.stringify({ passwordHash: await bcrypt.hash('admin123', 4) }));
    } catch (error) {
        return rollback(error);
    }

    async function start() {
        if (cleanup || child) throw new Error('安装已清理或服务仍在运行');
        try {
            let failure;
            const offset = logs.length;
            // 用例可以在安装后或两次启动之间修改配置。
            const env = {
                ...process.env, GEO_ENABLED: 'false', COOKIE_SECURE: 'false', ...options.env,
                PORT: port, SERVER_PORT: port, HOST: '127.0.0.1', SERVER_HOST: '127.0.0.1'
            };
            if (geoPending && env.GEO_ENABLED !== 'false') {
                const file = path.join(dir, path.relative(ROOT, GEO_DB));
                if (!fs.existsSync(file)) fs.copyFileSync(GEO_DB, file, fs.constants.COPYFILE_FICLONE);
                geoPending = false;
            }
            child = processes.spawn(process.execPath, ['--require', path.join(__dirname, 'server-owner.cjs'), 'server.js'], {
                cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
            });
            child.on('error', error => { failure = error; });
            drained = new Promise(resolve => child.once('close', resolve));
            child.stdout.on('data', d => { logs += d; });
            child.stderr.on('data', d => { logs += d; });
            for (let i = 0; i < 100; i++) {
                if (failure) throw failure;
                if (child.exitCode !== null || child.signalCode !== null) break;
                // 仅在本次子进程确认监听后才请求，避免探测端口被抢占时误连其他服务。
                if (logs.includes(base, offset)) {
                    try {
                        const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1000) });
                        await response.body?.cancel();
                        if (response.ok) return;
                    } catch {}
                }
                await delay(50);
            }
            throw new Error('测试服务启动失败 ' + logs.slice(offset));
        } catch (error) {
            return rollback(error);
        }
    }

    async function waitForClose(ms) {
        let timer;
        try {
            await Promise.race([drained, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('等待测试服务退出超时')), ms);
            })]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function terminate(current) {
        const running = () => current.pid && current.exitCode === null && current.signalCode === null;
        try {
            if (running() && !current.kill() && running()) throw new Error('无法停止测试服务');
            await waitForClose(12000);
        } catch (error) {
            try {
                if (running()) {
                    current.kill('SIGKILL');
                    await waitForClose(2000);
                }
            } catch (forcedError) {
                throw new AggregateError([error, forcedError], error.message, { cause: error });
            }
            throw error;
        }
    }

    function stop() {
        if (!child) return Promise.resolve();
        return stopping ??= terminate(child).finally(() => {
            child = stopping = undefined;
        });
    }

    async function request(route, { cookie, password, body, method, headers = {} } = {}) {
        return fetch(base + route, { method: method || (body ? 'POST' : 'GET'), headers: { 'User-Agent': 'pabu-auth-test', ...(cookie ? { Cookie: cookie } : {}), ...(password ? { 'X-Admin-Password': password } : {}), ...(body ? { 'Content-Type': 'application/json', 'X-Pabu-Request': '1', Origin: base } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    }
    return { dir, base, start, stop, request, async capturedLogs() {
        await stop();
        await drained;
        return logs;
    } };
}

module.exports = { installation };

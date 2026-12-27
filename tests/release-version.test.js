'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { installation } = require('./helpers/installation');
const ROOT = path.resolve(__dirname, '..');
const json = file => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

test('release: package, lockfile, runtime version and latest changelog agree', () => {
    const version = json('package.json').version;
    assert.equal(json('package-lock.json').version, version);
    assert.equal(json('package-lock.json').packages[''].version, version);
    assert.equal(json('version.json').version, version);
    const home = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    assert.ok(home.includes(`<meta name="pabu-version" content="${version}">`));
    const { versions } = json('CHANGELOG.json');
    assert.equal(versions[0].version, version);
    assert.equal(versions.filter(entry => entry.version === version).length, 1);
    assert.equal(json('CHANGELOG.json').versions[0].releaseDate, json('version.json').releaseDate);
});

function runUpdate(t, installed, entry, depsStatus = 0, compact = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-update-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = path.join(dir, 'installed');
    const source = path.join(dir, 'source');
    fs.mkdirSync(app); fs.mkdirSync(source);
    fs.writeFileSync(path.join(app, 'version.json'), JSON.stringify(installed));
    fs.writeFileSync(path.join(app, 'pabu.sh'), '#!/bin/bash\n');
    fs.writeFileSync(path.join(app, 'config.json'), '{"preserved":true}');
    for (const file of ['version.json', 'CHANGELOG.json', 'package.json']) fs.copyFileSync(path.join(ROOT, file), path.join(source, file));
    const preserved = ['config.json', '.env', '.admin-password.json', 'server-config.json',
        'pabu.db', 'pabu.db-wal', 'pabu.db-shm', '.impeccable/user.json'];
    fs.mkdirSync(path.join(app, '.impeccable'));
    for (const file of preserved.slice(1)) {
        fs.writeFileSync(path.join(app, file), JSON.stringify({ fixture: file }));
    }
    const snapshot = () => preserved.map(file => fs.readFileSync(path.join(app, file), 'utf8'));
    const before = snapshot();
    if (entry) {
        const versions = [entry, { highlights: ['OLD_ENTRY'] }];
        fs.writeFileSync(path.join(source, 'CHANGELOG.json'), JSON.stringify({ versions }, null, compact ? 0 : 2));
    }
    const script = fs.readFileSync(path.join(ROOT, 'pabu.sh'), 'utf8');
    const update = script.slice(script.indexOf('do_update() {'), script.indexOf('\ndo_uninstall() {'))
        .replaceAll('/tmp/pabu-', '$TEST_TMP/pabu-');
    const env = {
        PATH: process.env.PATH, NODE_BIN: process.execPath, TEST_TMP: dir,
        DEPS_STATUS: String(depsStatus), TEST_APP_DIR: app, TEST_SOURCE: source,
        TEST_VERSION: json('package.json').version
    };
    const result = spawnSync('bash', ['-c', `set -e
APP_DIR="$TEST_APP_DIR"
APP_NAME=pabu
ensure_local_install() { :; }
print_banner() { :; }
check_node_version() { :; }
log_info() { printf '%s\\n' "$1"; }
log_step() { :; }
log_error() { printf '%s\\n' "$1"; }
get_latest_source() { LATEST_VERSION="$TEST_VERSION"; SOURCE_URL=fixture; }
do_stop() { echo STOP_SERVICE; }
do_start() { echo START_SERVICE; }
wait_update_ready() { :; }
has_app_systemd_service() { return 1; }
is_running() { return 0; }
install_dependencies() { return "$DEPS_STATUS"; }
ensure_manager_script() { :; }
extract_source() { echo COPY_SOURCE; mkdir -p "$2"; cp -R "$TEST_SOURCE"/. "$2"/; }
${update}
do_update
(do_update)
`], { encoding: 'utf8', env });
    assert.deepEqual(snapshot(), before);
    return { app, result };
}

test('release: a second update recognizes the installed version and does not stop the service again', t => {
    const { app, result } = runUpdate(t, { version: '0.8.7' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout.match(/STOP_SERVICE/g) || []).length, 1, result.stdout);
    assert.match(result.stdout, /已是最新版本，无需更新/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'config.json'))).preserved, true);
});

test('release: v0.8.15 upgrades once and the repeat skips', t => {
    // v0.8.15:version.json，源码包也能离线执行。
    const installed = { version: '0.8.15', releaseDate: '2026-11-27' };
    const { app, result } = runUpdate(t, installed);
    assert.equal(result.status, 0, result.stderr);
    for (const event of ['STOP_SERVICE', 'COPY_SOURCE', 'START_SERVICE', '已是最新版本，无需更新']) {
        assert.equal(result.stdout.split('\n').filter(line => line === event).length, 1, result.stdout);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'version.json'))), json('version.json'));
});

test('release: v0.9.0 upgrades once and the repeat skips', t => {
    // v0.9.0:version.json，源码包也能离线执行。
    const installed = { version: '0.9.0', releaseDate: '2026-12-24' };
    const { app, result } = runUpdate(t, installed);
    assert.equal(result.status, 0, result.stderr);
    for (const event of ['STOP_SERVICE', 'COPY_SOURCE', 'START_SERVICE', '已是最新版本，无需更新']) {
        assert.equal(result.stdout.split('\n').filter(line => line === event).length, 1, result.stdout);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'version.json'))), json('version.json'));
});

test('release: v0.10.0 upgrades once and the repeat skips', t => {
    // v0.10.0:version.json，源码包也能离线执行。
    const installed = { version: '0.10.0', releaseDate: '2026-12-25' };
    const { app, result } = runUpdate(t, installed);
    assert.equal(result.status, 0, result.stderr);
    for (const event of ['STOP_SERVICE', 'COPY_SOURCE', 'START_SERVICE', '已是最新版本，无需更新']) {
        assert.equal(result.stdout.split('\n').filter(line => line === event).length, 1, result.stdout);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'version.json'))), json('version.json'));
});

for (const version of ['0.10.1', '0.10.4', '0.10.5', '0.10.6', '0.10.7', '0.10.8', '0.10.9', '0.10.10', '0.10.11']) test(`release: v${version} upgrades once and the repeat skips`, t => {
    const installed = { version, releaseDate: version === '0.10.11' ? '2026-12-27' : ['0.10.5', '0.10.6', '0.10.7', '0.10.8', '0.10.9', '0.10.10'].includes(version) ? '2026-12-26' : '2026-12-25' };
    const { app, result } = runUpdate(t, installed);
    assert.equal(result.status, 0, result.stderr);
    for (const event of ['STOP_SERVICE', 'COPY_SOURCE', 'START_SERVICE', '已是最新版本，无需更新']) {
        assert.equal(result.stdout.split('\n').filter(line => line === event).length, 1, result.stdout);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'version.json'))), json('version.json'));
});

for (const [label, entry, compact] of [
    ['empty', { highlights: [] }],
    ['missing', {}],
    ['missing compact', {}, true],
    ['multiline', { highlights: ['one, two', 'three "quoted"'] }]
]) {
    test('release: highlights ' + label, t => {
        const { result } = runUpdate(t, { version: '0.8.7' }, entry, 0, compact);
        assert.equal(result.status, 0, result.stderr);
        const bullets = result.stdout.split('\n').filter(line => line.includes('•'));
        assert.deepEqual(bullets, (entry.highlights || []).map(item => '  • ' + item));
        assert.doesNotMatch(result.stdout, /OLD_ENTRY/);
        assert.match(result.stdout, /已是最新版本，无需更新/);
    });
}

test('release: dependency installation failure stops the update', t => {
    const { result } = runUpdate(t, { version: '0.8.7' }, { highlights: [] }, 37);
    assert.equal(result.status, 37);
    assert.doesNotMatch(result.stdout, /START_SERVICE|更新完成/);
});

test('HTTP: displayed version and changelog match the release package', async t => {
    const app = await installation(t);
    await app.start();
    const version = await (await app.request('/api/version')).json();
    const changelog = await (await app.request('/api/changelog')).json();
    assert.equal(version.version, json('package.json').version);
    assert.equal(changelog.versions[0].version, version.version);

    // 使用实际安装目录及 HOST、PORT 别名核对服务返回结构。
    const script = fs.readFileSync(path.join(ROOT, 'pabu.sh'), 'utf8');
    const probe = script.slice(script.indexOf('wait_update_ready() {'), script.indexOf('\ndo_update() {'));
    const endpoint = new URL(app.base);
    const result = spawnSync('bash', ['-c', probe + '\nwait_update_ready'], {
        cwd: app.dir, encoding: 'utf8', timeout: 12000,
        env: { PATH: process.env.PATH, NODE_BIN: process.execPath, HOST: endpoint.hostname, PORT: endpoint.port }
    });
    assert.equal(result.status, 0, result.stderr);
});

const upgrade = require('./helpers/upgrade-retry.cjs');
for (const failure of ['deps', 'start']) {
    test('release retry: update after ' + failure, t => {
        const run = upgrade(t);
        const failed = run('update', failure);
        assert.equal(failed.status, 1);
        assert.deepEqual(failed.actions, ['STOP', 'COPY', 'npm ci --omit=dev',
            ...(failure === 'start' ? ['SERVICE start'] : [])]);
        const retry = run('update');
        assert.equal(retry.status, 0);
        assert.deepEqual(retry.actions, ['STOP', 'npm ci --omit=dev', 'SERVICE start']);
        const repeat = run('update');
        assert.equal(repeat.status, 0);
        assert.deepEqual(repeat.actions, []);
    });
}

test('release retry: same version with service intentionally stopped', t => {
    const run = upgrade(t, null, json('version.json').version);
    const normal = run('update');
    assert.equal(normal.status, 0);
    assert.deepEqual(normal.actions, []);
    const repair = run('retry-update');
    assert.equal(repair.status, 0);
    assert.deepEqual(repair.actions, ['STOP', 'npm ci --omit=dev', 'SERVICE start']);
});

test('release retry: a second failure keeps recovery pending', t => {
    const run = upgrade(t);
    assert.equal(run('update', 'deps').status, 1);
    const failed = run('update', 'start');
    assert.equal(failed.status, 1);
    assert.deepEqual(failed.actions, ['STOP', 'npm ci --omit=dev', 'SERVICE start']);
    const recovered = run('update');
    assert.equal(recovered.status, 0);
    assert.deepEqual(recovered.actions, failed.actions);
    const repeat = run('update');
    assert.equal(repeat.status, 0);
    assert.deepEqual(repeat.actions, []);
});

for (const [scenario, mode] of [
    ['ready', 'manual'], ['delayed', 'systemd'], ['exited', 'manual'],
    ['unhealthy', 'systemd'], ['timeout', 'manual'], ['other', 'systemd'],
    ['lost process', 'systemd'], ['lost pid', 'manual']
]) {
    test('release readiness: ' + scenario, async t => {
        let app, state = scenario, probes = 0, versions = 0;
        const server = require('node:http').createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/api/health') {
                probes++;
                if (state.startsWith('lost ')) {
                    fs.rmSync(path.join(app, mode === 'manual' ? '.pabu.pid' : 'started'), { force: true });
                }
                if (state === 'timeout') return res.write('{');
                if (state === 'unhealthy' || (state === 'delayed' && probes === 1)) res.statusCode = 503;
                if (state === 'exited' && probes > 1) return res.destroy();
                return res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
            }
            assert.equal(req.url, '/api/version');
            versions++;
            res.end(JSON.stringify(state === 'other' ? { version: 'unrelated' } : json('version.json')));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => { server.closeAllConnections(); server.close(); });
        const port = server.address().port;
        const run = upgrade(t, null, scenario === 'lost pid' ? json('version.json').version : null, {
            mode, installed(dir) { app = dir; }, config: { host: '0.0.0.0', port: mode === 'manual' ? 0 : port },
            env: mode === 'manual' ? { SERVER_HOST: '127.0.0.1', SERVER_PORT: String(port) } : {}
        });
        const failed = !['ready', 'delayed'].includes(state);
        const first = await run(scenario === 'lost pid' ? 'retry-update' : 'update');
        assert.equal(first.status, failed ? 1 : 0, first.output);
        assert.equal(first.pending, failed);
        t.diagnostic(JSON.stringify({ scenario, mode, probes, versions }));
        assert.ok(probes >= 2 && probes <= 5);
        if (scenario === 'delayed') assert.equal(probes, 3);
        if (scenario === 'ready') assert.equal(probes, 2);
        if (failed) {
            assert.doesNotMatch(first.output, /更新完成|恢复完成/);
            state = 'ready';
            probes = versions = 0;
            const retry = await run('update');
            assert.equal(retry.status, 0, retry.output);
            assert.equal(retry.pending, false);
            assert.ok(!retry.actions.includes('COPY'));
        }
        assert.ok(versions >= 2);
        const count = probes;
        const repeat = await run('update');
        assert.equal(repeat.status, 0);
        assert.deepEqual(repeat.actions, []);
        assert.equal(probes, count);
    });
}

function readEndpoint(app) {
    const script = fs.readFileSync(path.join(app, 'pabu.sh'), 'utf8');
    const config = script.slice(script.indexOf('load_env() {'), script.indexOf('\nfetch_text() {'));
    const result = spawnSync('bash', ['-ec', config + `
get_config
get_config
"$NODE_BIN" -e '
    const {server} = require("./server-config/index.js");
    console.log(JSON.stringify([server.host, server.port, process.env.HOST, process.env.PORT]));
'`], { cwd: app, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_BIN: process.execPath, APP_DIR: app } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim());
}

test('release alias: defaults stay local after repeated loading', t => {
    upgrade(t, null, null, {
        installed(app) {
            assert.deepEqual(readEndpoint(app), ['127.0.0.1', 4001, null, null]);
        }
    });
});

function isolateProbe(app, expected) {
    // 模拟独立服务读取原始配置。错误探测在建立连接前退出。
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(app, 'node_modules'));
    const isolated = spawnSync(process.execPath, ['-e',
        'const {server}=require("./server-config/index.js"); console.log(JSON.stringify([server.host,server.port]))'
    ], { cwd: app, env: {}, encoding: 'utf8' });
    assert.equal(isolated.status, 0, isolated.stderr);
    assert.deepEqual(JSON.parse(isolated.stdout.trim()), expected);
    fs.writeFileSync(path.join(app, 'loopback.cjs'), `
        const http = require('node:http'), get = http.get;
        http.get = (options, ...args) => {
            if (options.port !== ${expected[1]} || options.host !== '127.0.0.1') {
                console.error('blocked endpoint', options.host, options.port);
                process.exit(86);
            }
            return get(options, ...args);
        };
    `);
}

for (const mode of ['manual', 'systemd']) {
    for (const variant of ['aliases', 'preferred', 'file']) {
        for (const command of ['update', 'retry-update']) {
            test(`release alias: ${mode} ${variant} ${command}`, async t => {
                let app, checks = 0;
                const server = require('node:http').createServer((req, res) => {
                    if (req.url === '/api/health') {
                        checks++;
                        return res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
                    }
                    assert.equal(req.url, '/api/version');
                    res.end(JSON.stringify(json('version.json')));
                });
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
                t.after(() => server.close());
                const port = server.address().port;
                const preferred = variant === 'preferred';
                const file = variant === 'file';
                const expected = [variant === 'aliases' ? '0.0.0.0' : '127.0.0.1', port];
                const aliases = file ? [null, null] : ['0.0.0.0', String(preferred ? 1 : port)];
                const dotenv = file ? '' : `HOST=${aliases[0]}\nPORT=${aliases[1]}\n` +
                    (preferred ? `SERVER_HOST=127.0.0.1\nSERVER_PORT=${port}\n` : '');
                const run = upgrade(t, null, command === 'update' ? null : json('version.json').version, {
                    mode, dotenv, config: { host: '127.0.0.1', port: file ? port : 2 },
                    env: { NODE_OPTIONS: '--require=./loopback.cjs' },
                    installed(dir) { app = dir; }
                });
                isolateProbe(app, expected);
                const result = await run(command);
                assert.equal(result.status, 0, result.output);
                assert.equal(result.pending, false);
                assert.equal(checks, 2);
                if (mode === 'manual') assert.equal(fs.readFileSync(path.join(app, 'checked-port'), 'utf8').trim(), String(port));
                assert.deepEqual(readEndpoint(app), [...expected, ...aliases]);
            });
        }
    }
}

test('候选冻结 0.9.0 更新说明包含上传及刷新提示', () => {
    const entry = json('CHANGELOG.json').versions.find(item=>item.version==='0.9.0');
    assert.ok(entry.highlights.some(line=>/分片.*完成.*上传凭据.*刷新.*重传/.test(line)));
});

test('交付清单只依赖随包文件并包含完整的 V3.3 文档与测试', () => {
    const files = fs.readFileSync(path.join(ROOT, 'tests/browser/sources.txt'), 'utf8').trimEnd().split(/\r?\n/);
    const entries = new Set(files);
    assert.equal(entries.size, files.length);
    for (const file of files) {
        assert.doesNotMatch(file, /^(?:docs\/v3\.[12]-|\.agents\/|\.impeccable\/|skills-lock\.json$|tmp\/|node_modules\/)/);
        assert.ok(fs.lstatSync(path.join(ROOT, file)).isFile(), file);
    }
    for (const name of ['components', 'design', 'refactor', 'requirements']) {
        assert.ok(entries.has(`docs/v3.3-${name}.md`), name);
    }
    for (const file of fs.readdirSync(path.join(ROOT, 'tests'), { recursive: true })) {
        if (/\.(?:[cm]?js|sh|txt)$/.test(file)) {
            assert.ok(entries.has('tests/' + file.split(path.sep).join('/')), file);
        }
    }
});

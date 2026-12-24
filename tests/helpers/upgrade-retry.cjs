'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFile } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const stubs = `
get_latest_source() { LATEST_VERSION="$TARGET"; SOURCE_URL=fixture; }
extract_source() { echo COPY >> "$EVENTS"; mkdir -p "$2"; cp -R "$SOURCE"/. "$2"/; }
fetch_file() { exit 91; }
fetch_text() { exit 92; }
npm() {
    echo "npm $*" >> "$EVENTS"
    if [ "$FAIL" = deps ]; then return 37; fi
}
do_stop() { echo STOP >> "$EVENTS"; }
has_app_systemd_service() { return 0; }
is_running() { return 1; }
show_service_logs() { :; }
systemctl() { test -f "$APP_DIR/started"; }
control_systemd_service() {
    echo "SERVICE $1" >> "$EVENTS"
    if [ "$FAIL" = start ]; then return 1; fi
    touch "$APP_DIR/started"
}
`;

// 每次从安装目录读取脚本，包含首次替换后的新管理入口。
module.exports = function upgrade(t, initialScript, installedVersion, probe) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pabu-retry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = path.join(dir, 'installed');
    const source = path.join(dir, 'source');
    const events = path.join(dir, 'events');
    const manager = path.join(app, 'pabu.sh');
    const target = JSON.parse(fs.readFileSync(path.join(root, 'version.json'))).version;
    fs.mkdirSync(app);
    fs.mkdirSync(source);
    for (const file of ['pabu.sh', 'package.json', 'package-lock.json', 'version.json', 'CHANGELOG.json']) {
        fs.copyFileSync(path.join(root, file), path.join(source, file));
    }
    for (const folder of [app, source]) fs.writeFileSync(path.join(folder, 'server.js'), '// fixture');
    for (const file of ['package.json', 'package-lock.json']) {
        fs.copyFileSync(path.join(source, file), path.join(app, file));
    }
    fs.copyFileSync(initialScript || path.join(source, 'pabu.sh'), manager);
    fs.writeFileSync(path.join(app, 'version.json'), JSON.stringify({ version: installedVersion || '0.8.15' }));
    const files = ['config.json', '.admin-password.json', '.env', 'server-config.json',
        'pabu.db', 'pabu.db-wal', 'pabu.db-shm', '.impeccable/local'];
    fs.mkdirSync(path.join(app, '.impeccable'));
    for (const file of files) fs.writeFileSync(path.join(app, file), file);
    const overrides = probe ? `
has_app_systemd_service() { test "$MODE_TEST" = systemd; }
do_stop() { echo STOP >> "$EVENTS"; rm -f "$APP_DIR/started" "$PID_FILE"; }
check_port() { echo "$1" > "$APP_DIR/checked-port"; return 1; }
nohup() { :; }
sleep() { :; }
is_running() { test "$MODE_TEST" = manual && test -f "$PID_FILE"; }
` : 'wait_update_ready() { :; }\n';
    if (probe) {
        if (installedVersion === target) fs.copyFileSync(path.join(source, 'version.json'), path.join(app, 'version.json'));
    }
    for (const folder of [app, source]) {
        fs.cpSync(path.join(root, 'server-config'), path.join(folder, 'server-config'), { recursive: true });
    }
    fs.writeFileSync(path.join(app, '.env'), probe?.dotenv || '# fixture\n');
    fs.writeFileSync(path.join(app, 'server-config.json'), JSON.stringify({ server: probe?.config }));
    probe?.installed?.(app);
    const snapshot = () => files.map(file => fs.readFileSync(path.join(app, file), 'utf8'));
    const original = snapshot();
    return (command, failure = '') => {
        fs.writeFileSync(events, '');
        const script = fs.readFileSync(manager, 'utf8').trimEnd();
        assert.ok(script.endsWith('main "$@"'));
        const code = script.slice(0, -'main "$@"'.length).replaceAll('/tmp/pabu-', '$TMPDIR/pabu-');
        const args = ['-c', code + stubs + overrides + 'main "$@"', manager, command];
        const options = {
            cwd: app, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_BIN: process.execPath,
                HOME: dir, TMPDIR: dir, SOURCE: source, TARGET: target, EVENTS: events, FAIL: failure,
                MODE_TEST: probe?.mode, ...probe?.env }
        };
        function check(result) {
            assert.deepEqual(snapshot(), original);
            assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'version.json'))).version, target);
            const actions = fs.readFileSync(events, 'utf8').split('\n').filter(Boolean);
            const pending = fs.existsSync(path.join(app, '.pabu-update-pending'));
            t.diagnostic(JSON.stringify({ command, failure, status: result.status, actions, pending }));
            return { status: result.status, actions, pending, output: result.stdout + result.stderr };
        }
        if (!probe) return check(spawnSync('bash', args, options));
        return new Promise((resolve, reject) => {
            execFile('bash', args, { ...options, timeout: 15000 }, (err, stdout, stderr) => {
                if (err && !Number.isInteger(err.code)) return reject(err);
                resolve({ status: err?.code ?? 0, stdout, stderr });
            });
        }).then(check);
    };
};

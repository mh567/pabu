'use strict';

// 仅由停服维护命令调用。使用现有文件和表，禁止初始化安装或升级数据库。
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const Database = require('better-sqlite3');
const { strongPassword, rotatePassword, lockPasswordFile } = require('./admin-password');

function needsOfflineMigration(value) {
    // 保留历史非 ASCII 入口。ASCII 首尾空白会被登录头移除，内部水平制表符和空格可原样传递。
    const edgeWhitespace = /^[ \t]|[ \t]$/.test(value);
    const incompatible = /[^\t\x20-\x7e]/.test(value);
    return edgeWhitespace || incompatible;
}

async function readPasswords(jsonCurrent) {
    const terminal = !!process.stdin.isTTY;
    const output = new (require('node:stream').Writable)({
        write(chunk, encoding, done) { done(); }
    });
    const input = require('node:readline').createInterface({ input: process.stdin, output, terminal, historySize: 0 });
    input.on('SIGINT', () => input.close());
    try {
        const lines = input[Symbol.asyncIterator]();
        const values = [];
        const first = jsonCurrent ? '原管理密码的 JSON 字符串（含双引号）' : '原管理密码';
        for (const prompt of [first, '新管理密码', '确认新管理密码']) {
            if (terminal) process.stderr.write(prompt + '（输入隐藏）\n');
            const { value, done } = await lines.next();
            if (done || !value) throw new Error();
            values.push(value);
        }
        return values;
    } finally {
        input.close();
    }
}

async function migrate() {
    const jsonCurrent = process.argv.length === 3 && process.argv[2] === '--json-current';
    if (!jsonCurrent && process.argv.length !== 2) throw new Error();
    // 服务启动允许配置解析失败后回退默认路径。维护命令须在读入密码前明确拒绝。
    const settings = require('node:path').join(__dirname, '..', 'server-config.json');
    if (fs.existsSync(settings)) {
        const parsed = JSON.parse(fs.readFileSync(settings, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    }
    const config = require('../server-config/index.js');
    const file = config.security.adminPasswordFile;
    const lock = lockPasswordFile(file);
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) ||
            (process.getuid && stat.uid !== process.getuid())) throw new Error();
        const original = fs.readFileSync(file, 'utf8');
        const { passwordHash } = JSON.parse(original);
        const [raw, next, confirm] = await readPasswords(jsonCurrent);
        const current = jsonCurrent ? JSON.parse(raw) : raw;
        if (typeof current !== 'string' || /\p{Cs}/u.test(current) ||
            !needsOfflineMigration(current) || Buffer.byteLength(current) > 72 ||
            !strongPassword(next) || next !== confirm || !await bcrypt.compare(current, passwordHash)) throw new Error();
        const replacement = await bcrypt.hash(next, 10);
        const db = new Database(config.paths.database, { fileMustExist: true });
        try {
            rotatePassword(file, replacement, db, () => {
                if (fs.readFileSync(file, 'utf8') !== original) throw new Error();
                db.exec('DELETE FROM sessions; DELETE FROM sync_receipts');
            });
        } finally {
            db.close();
        }
    } finally {
        lock.close();
    }
}

if (require.main === module) {
    migrate().then(() => console.log('迁移完成，请启动服务并重新登录。')).catch(() => {
        console.error('迁移未完成，请核对停服状态、文件权限、原密码及新密码规则。');
        process.exitCode = 1;
    });
}

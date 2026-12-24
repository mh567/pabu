'use strict';

function strongPassword(value) {
    return typeof value === 'string' && /^[!-~]{12,72}$/.test(value) &&
        [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(value)).length >= 3;
}

// 先写好仅所有者可读的临时文件，再提交会话与签发回执清理。
// 提交与原子替换之间没有异步让出。替换失败时原凭据仍在，须重新登录。
function rotatePassword(file, passwordHash, db, revoke) {
    const fs = require('node:fs');
    const temporary = file + '.tmp';
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify({ passwordHash }));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        const result = db.transaction(revoke).immediate();
        fs.renameSync(temporary, file);
        return result;
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}

// 单独的空 SQLite 文件只提供进程锁。异常退出由操作系统释放，不占用业务库事务。
function lockPasswordFile(file) {
    const lock = new (require('better-sqlite3'))(file + '.lock', { timeout: 0 });
    try {
        lock.exec('BEGIN EXCLUSIVE');
        return lock;
    } catch (error) {
        lock.close();
        throw error;
    }
}

module.exports = { strongPassword, rotatePassword, lockPasswordFile };

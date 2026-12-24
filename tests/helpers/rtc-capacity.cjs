'use strict';

// 仅预加载到 installation 的子进程。容量路径使用原存储及其计数、释放逻辑。
const path = require('node:path');
const root = process.cwd();
if (!path.basename(root).startsWith('pabu-auth-') || process.argv[1] !== path.join(root, 'server.js')) {
    throw new Error('需要隔离 RTC 测试安装');
}
const rtc = require(path.join(root, 'lib/rtc-session'));
const makeStore = rtc.createRtcSessionStore;
rtc.createRtcSessionStore = options => {
    const store = makeStore({ ...options, limits: { ...options.limits, maxRooms: 1 } });
    if (process.env.RTC_TEST_FAULT) {
        const [method, status, code] = process.env.RTC_TEST_FAULT.split(':');
        store[method] = () => {
            throw Object.assign(new Error('仅供测试的内部诊断'), { status: Number(status), code });
        };
    }
    return store;
};

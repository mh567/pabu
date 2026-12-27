'use strict';
// Test-only clock input inside the disposable installation. No HTTP test hooks.
const fs = require('node:fs');
const path = require('node:path');
const root = process.cwd();
if (!path.basename(root).startsWith('pabu-auth-') || process.argv[1] !== path.join(root,'server.js')) {
    throw Error('isolated RTC installation required');
}
const rtc = require(path.join(root,'lib/rtc-session'));
const create = rtc.createRtcSessionStore;
rtc.createRtcSessionStore = options => {
    const clock = path.join(root,'test-clock');
    const now = () => Number(fs.readFileSync(clock,'utf8'));
    const store = create({...options,now});
    for (const method of ['authenticate','poll','join','send','result','create']) {
        const run = store[method];
        if (run) store[method] = (...args) => {
            store.sweep();
            return run(...args);
        };
    }
    return store;
};

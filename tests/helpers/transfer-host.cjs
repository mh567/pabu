'use strict';
const fs = require('node:fs'),
    path = require('node:path'),
    assert = require('node:assert/strict');
const { installation } = require('./installation');
const { inspectPage, release, confirmedChunks, verifyRemoval } = require('./transfer-checks.cjs');
const out = process.env.OUT;
const loop = ['::1'];
const args = [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-breakpad',
    '--disable-domain-reliability',
    '--disable-features=MediaRouter,OptimizationHints,WebRtcHideLocalIpsWithMdns,AutofillServerCommunication',
    '--allow-loopback-in-peer-connection',
    '--proxy-server=http://127.0.0.1:1',
    '--proxy-bypass-list=127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
];
const log = (event, fields = {}) =>
    fs.appendFileSync(path.join(out, 'events.jsonl'), JSON.stringify({ event, ...fields }) + '\n');
const owners = new WeakMap();
async function ownedFill(p, selector, value) {
    const field = await p.waitForSelector(selector);
    const prior = owners.get(p) || [];
    assert.ok(
        await field.evaluate(
            (el, old) => !el.value || old.some((o) => o.field === el && o.value === el.value),
            prior
        )
    );
    await field.fill(value);
    assert.ok((await field.inputValue()) === value);
    owners.set(p, [...prior.filter((o) => o.selector !== selector), { field, value, selector }]);
}
async function clearReceipt(p, frame, pin = '') {
    const state = await frame.evaluateHandle(() => window.receiptState);
    async function check() {
        assert.ok((await (await p.locator('iframe[data-receipt]').elementHandle()).contentFrame()) === frame);
        assert.ok(
            await frame.evaluate(
                ({ state, pin }) =>
                    state &&
                    window.receiptState === state &&
                    state.retained &&
                    !state.busy &&
                    [...document.querySelectorAll('input,textarea')].every(
                        (el) => !el.value || (el.id === 'pinInput' && el.value === pin)
                    ),
                { state, pin }
            )
        );
        assert.ok(
            await p.evaluate(
                (owners) =>
                    [...document.querySelectorAll('[data-panel=receive] form input')].every(
                        (el) => !el.value || owners.some((o) => o.field === el && o.value === el.value)
                    ),
                owners.get(p) || []
            )
        );
    }
    await check();
    await p.click('[data-next]');
    await p.locator('.ui-dialog').filter({ hasText: '清除本次取件' }).waitFor();
    await check();
    await p.click('.ui-dialog button[type=submit]');
    await p.waitForSelector('iframe[data-receipt]', { state: 'detached' });
    await state.dispose();
}
async function finishDirect(p, code) {
    await p.waitForFunction(() => window.RtcTransfer?.finished);
    await p.evaluate(async (code) => {
        const r = window.RtcTransfer;
        await r.termination;
        if (
            r !== window.RtcTransfer ||
            r.mode !== 'receive' ||
            r.code !== code ||
            !r.finished ||
            r.transferring ||
            r.retryTermination
        )
            throw Error('接收归属变化');
        if (r.active) r.overlay.querySelector('[data-action=close]').click();
    }, code);
}
async function contextFor(browser, opts, site, name, record = log) {
    const c = await browser.newContext({ ...opts, acceptDownloads: true, serviceWorkers: 'allow' });
    await c.addInitScript((loop) => {
        if (navigator.clipboard)
            navigator.clipboard.writeText = async (s) => {
                window.copyForTest = s;
            };
        // 只旁读本例分片的 JSON 回执，原响应和原请求直接交付给客户端。
        const fetch = window.fetch;
        window.chunkReplies = [];
        window.fetch = (...args) => {
            const original = fetch(...args);
            if (args[1]?.method !== 'PUT') return original;
            original.then(
                (response) => {
                    if (response.status === 200 && /\/api\/file\/[^/]+\/chunk\/\d+$/.test(response.url)) {
                        const url = response.url;
                        response
                            .clone()
                            .json()
                            .then(
                                ({ success, received }) => window.chunkReplies.push({ url, success, received }),
                                () => window.chunkReplies.push({ url, success: false })
                            );
                    }
                },
                () => {}
            );
            return original;
        };
        const rtc = window.RTCPeerConnection;
        if (!rtc) return;
        const original = rtc.prototype.addIceCandidate;
        rtc.prototype.addIceCandidate = function (x, ...a) {
            if (x?.candidate && !loop.includes(x.candidate.split(' ')[4])) return Promise.resolve();
            return original.call(this, x, ...a);
        };
        const remote = rtc.prototype.setRemoteDescription;
        rtc.prototype.setRemoteDescription = function (x) {
            const sdp = x.sdp
                .split('\r\n')
                .filter((l) => !l.startsWith('a=candidate:') || loop.includes(l.split(' ')[4]))
                .join('\r\n');
            return remote.call(this, { type: x.type, sdp });
        };
        window.onlyLocalPair = async (secondary = false) => {
            // 核码框出现时，Chrome 可能还没将选中候选对标为 succeeded。
            const current = () => secondary ? window.RtcTransfer.flow?.lane?.pc : window.RtcTransfer.pc;
            const pc = current();
            const deadline = performance.now() + 3000;
            let report, pair;
            for (;;) {
                report = await pc.getStats();
                if (pc !== current()) throw Error('直连会话已变化');
                const transport = [...report.values()].find((x) => x.type === 'transport' && x.selectedCandidatePairId);
                pair = report.get(transport?.selectedCandidatePairId);
                if (pair?.state === 'succeeded' || pair?.state === 'failed' || performance.now() >= deadline) break;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            const labels = [pair?.localCandidateId, pair?.remoteCandidateId].map((id) => {
                const c = report.get(id);
                return [
                    c?.candidateType,
                    c?.protocol,
                    c?.address ? (loop.includes(c.address) ? 'loop' : 'other') : 'masked'
                ];
            });
            return {
                labels,
                selected: !!pair,
                loop:
                    !!pair &&
                    labels.some((x) => x[2] === 'loop') &&
                    labels.every((x) => x[1] === 'udp') &&
                    pair.state === 'succeeded',
                rttAvailable: Number.isFinite(pair?.currentRoundTripTime)
            };
        };
        window.RTCPeerConnection = new Proxy(rtc, {
            construct(t, a) {
                if (a[0]?.iceServers?.some((s) => s.urls !== 'stun:127.0.0.1:9')) throw Error('ICE scope');
                return Reflect.construct(t, a);
            }
        });
    }, loop);
    let original,
        lost = false;
    const pending = new Set(),
        observed = new Set();
    c.on('response', (res) => {
        if (res.request().method() === 'PUT' && res.status() === 200) observed.add(res.request());
    });
    c.on('request', (q) => {
        const u = new URL(q.url());
        if (/^https?:$/.test(u.protocol) && u.origin !== site.base) {
            lost = true;
            record('external blocked', { name });
        }
        if (u.pathname.startsWith('/api/') || !['GET', 'HEAD', 'OPTIONS'].includes(q.method())) pending.add(q);
    });
    // 传输结束和业务结果是两件事。失败写入只允许按原请求单独核销。
    const unknown = new Set();
    c.on('requestfinished', (q) => pending.delete(q));
    c.on('requestfailed', (q) => {
        if (!pending.delete(q)) return;
        if (['GET', 'HEAD', 'OPTIONS'].includes(q.method())) return;
        if (q.method() === 'POST' && q.url() === site.base + '/api/rtc/poll') return;
        unknown.add(q);
        record('unconfirmed write', { name, method: q.method() });
    });
    c.confirmCancelledChunk = (q, code, result) => {
        assert.ok(
            name === 'cancelUpload' &&
                unknown.has(q) &&
                q.method() === 'PUT' &&
                q.url() === site.base + '/api/file/' + code + '/chunk/1'
        );
        verifyRemoval(result);
        unknown.delete(q);
        record('verified cancellation', { name });
    };
    c.on('page', (p) => {
        if (original) lost = true;
        original = p;
        p.on('framenavigated', (f) => {
            if (f.url() !== 'about:blank' && new URL(f.url()).origin !== site.base) lost = true;
        });
        p.on('dialog', async (d) => {
            record('dialog', { name, type: d.type() });
            await d.dismiss();
        });
        p.on('pageerror', (e) => record('pageerror', { name, kind: e.name }));
        p.on('download', () => record('download', { name }));
    });
    c.check = async (p) => {
        function held() {
            assert.ok(
                !lost &&
                    p === original &&
                    p.context() === c &&
                    c.pages().length === 1 &&
                    new URL(p.url()).origin === site.base
            );
        }
        held();
        await p.waitForFunction(
            () => !window.RtcTransfer?.active && !window.app?.transferActive && !window.app?.localPending,
            null,
            { timeout: 9000 }
        );
        async function settled() {
            const replies = await p.evaluate(() => window.chunkReplies);
            assert.ok(!unknown.size, '写入结果未确认，保留现场');
            return (
                confirmedChunks([...pending], observed, replies) &&
                confirmedChunks([...observed], observed, replies)
            );
        }
        for (let i = 0; i < 520 && !(await settled()); i++) await new Promise((r) => setTimeout(r, 50));
        assert.ok(await settled());
        const owner = owners.get(p);
        async function inspect(fields) {
            held();
            const frames = p.frames();
            for (const f of frames) {
                assert.ok(new URL(f.url()).origin === site.base);
                assert.ok(await f.evaluate(inspectPage, f === p.mainFrame() ? fields : []));
            }
            held();
            assert.ok(
                (await settled()) && p.frames().length === frames.length && frames.every((f) => !f.isDetached())
            );
        }
        await inspect(owner || []);
        if (owner) {
            await p.evaluate((fields) => {
                for (const { field, value } of fields) {
                    if (field.isConnected && field.value === value) {
                        field.value = '';
                        field.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                }
            }, owner);
            await inspect([]);
        }
        record('page clean', { name });
    };
    return c;
}
function failure(error) {
    return { kind: error.name, line: error.stack?.match(/(?:transfer-[\w-]+|rtc-[\w-]+)\.cjs:\d+/)?.[0] };
}
async function withSite(name, run) {
    assert.ok(
        process.env.PABU_BROWSER_ISOLATED === '1' &&
            out &&
            process.env.PABU_RTC_ICE_SERVERS === '["stun:127.0.0.1:9"]' &&
            process.env.TMPDIR === path.resolve(out, '../runtime')
    );
    const cleanup = [],
        browsers = [];
    const app = await installation(
        { after: (f) => cleanup.push(f) },
        name === 'expiry' ? { env: { PABU_RTC_WAITING_TTL: '1200', PABU_RTC_POLL_TIMEOUT: '450' } } : {}
    );
    async function launch() {
        const browser = await require('playwright').chromium.launch({
            headless: true,
            channel: 'chrome',
            args,
            downloadsPath: process.env.TMPDIR
        });
        browsers.push(browser);
        log('start', { name, version: browser.version() });
        return { newContext: (opts) => contextFor(browser, opts, app, name) };
    }
    let failed;
    try {
        await app.start();
        await run(app, launch);
    } catch (e) {
        failed = e;
        log('fail', { name, ...failure(e) });
    }
    const releases = await Promise.allSettled(
        browsers.map((browser) =>
            release(browser.contexts(), async () => {
                assert.equal(browser.contexts().length, 0);
                await browser.close();
                log('closed', { name });
            })
        )
    );
    for (const r of releases)
        if (r.status === 'rejected') {
            log('cleanup failed', { name, errors: (r.reason.errors || [r.reason]).map(failure) });
            throw r.reason;
        }
    for (const f of cleanup.reverse()) await f();
    log('result', { name, ok: !failed });
    if (failed) throw failed;
}
module.exports = { contextFor, withSite, ownedFill, clearReceipt, finishDirect, log };

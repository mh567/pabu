'use strict';
const fs = require('fs'),
    crypto = require('crypto'),
    assert = require('assert/strict');
const { log, withSite, ownedFill, finishDirect, clearReceipt } = require('../helpers/transfer-host.cjs');
const { verifyJoin, verifyRemoval, firstChunk, verifyCopy } = require('../helpers/transfer-checks.cjs');
const out = process.env.OUT,
    hash = (b) => crypto.createHash('sha256').update(b).digest('hex'),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pin = String(crypto.randomInt(1000, 9999)),
    text = 'Pabu synthetic 中文 🧭\nsecond line';
const data = Buffer.alloc(4 * 1024 * 1024 + 137);
for (let i = 0; i < data.length; i++) data[i] = (i * 29 + (i >>> 9)) & 255;
const file = { name: 'roundtrip.bin', mimeType: 'application/octet-stream', buffer: data };
function suite(app, b, name) {
    const posts = [];
    let problems = 0,
        downloads = 0;
    function stage(s) {
        const step = s;
        log('stage', { name, step });
    }
    async function page(stand = false) {
        const c = await b.newContext({ viewport: { width: 1280, height: 900 } });
        const p = await c.newPage();
        p.setDefaultTimeout(9000);
        p.on('request', (q) => {
            const u = new URL(q.url());
            if (u.origin !== app.base && /^https?:/.test(u.protocol)) problems++;
            if (u.pathname === '/api/p' && q.method() === 'POST') {
                const raw = q.postDataJSON();
                if (raw.content.includes(text) || raw.proof === undefined) problems++;
                log('encrypted text', { ciphertext: !!raw.content && !raw.content.includes(text) });
            }
            if (u.pathname.endsWith('/download')) downloads++;
            if (u.pathname.startsWith('/api/file/') && q.method() !== 'GET') posts.push(q);
        });
        await p.goto(app.base + (stand ? '/classic/share' : '/classic/'));
        await p.locator(stand ? '[data-tab=text]' : '#app').waitFor();
        return p;
    }
    async function shot(p, id) {
        await p.screenshot({
            path: out + '/' + name + '-' + id + '.png',
            maskColor: '#747885',
            mask: [
                p.locator(
                    'input,textarea,.paste-code,.paste-qr,.paste-url,.rtc-code,.rtc-verify,#toast,iframe,.paste-link,.rtc-status,.rtc-hint,.paste-secret-note,.ui-dialog-reveal'
                )
            ]
        });
    }
    const unload = (p) =>
        p.evaluate(() => {
            const e = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(e);
            return e.defaultPrevented;
        });
    async function download(p, button, id, source) {
        const [d] = await Promise.all([p.waitForEvent('download'), button.click()]);
        const target = out + '/' + name + '-' + id;
        await d.saveAs(target);
        const bytes = fs.readFileSync(target);
        if (source) assert.ok(bytes.equals(source));
        log('disk', { name, id, bytes: bytes.length, sha256: hash(bytes), matches: source ? true : undefined });
        return bytes;
    }
    async function protect(p) {
        await p.locator('.ui-dialog [data-name=pin] label').first().click();
        await p.fill('[name=revealField]', pin);
    }
    const submit = (p) => p.click('.ui-dialog button[type=submit]');
    async function result(p, isFile) {
        await p.waitForSelector('.paste-code', { timeout: 35000 });
        const code = (await p.innerText('.paste-code')).replace(/\s/g, '');
        const link = await p.innerText('.paste-url'),
            u = new URL(link);
        assert.ok(
            u.origin === app.base &&
                (isFile
                    ? /^[a-z]{2,6}-\d{3}$/.test(code) && u.pathname === '/f/' + code
                    : /^\d{6}$/.test(code) && u.hash === '#' + code && !u.pathname.includes(code))
        );
        await p.waitForFunction(() => document.querySelector('.paste-qr img')?.naturalWidth > 0);
        await p.click('.paste-link');
        await p.waitForFunction(() => document.querySelector('.paste-link').textContent === '已复制');
        assert.ok(await p.evaluate((l) => window.copyForTest === l, link));
        await p.click('.paste-code');
        assert.ok(await p.evaluate((c) => window.copyForTest === c, code));
        await shot(p, 'result');
        const controls = await p.locator('.paste-result').evaluate(panel => {
            const measure = selector => {
                const el = panel.querySelector(selector), rect = el.getBoundingClientRect(), style = getComputedStyle(el);
                return [rect.width, rect.height, style.fontSize, style.borderRadius, style.scrollMarginBlockStart, style.scrollMarginBlockEnd];
            };
            return {
                receive: measure('.paste-receive'), revoke: measure('.paste-revoke'), close: measure('.paste-close'),
                gap: getComputedStyle(panel.querySelector('.paste-actions')).gap
            };
        });
        log('result controls', { name, ...controls });
        for (const action of [controls.receive, controls.revoke]) {
            assert.ok(action[0] >= 44 && action[1] === 44);
            assert.deepEqual(action.slice(2), ['14px', '12px', '8px', '8px']);
        }
        assert.equal(controls.gap, '8px');
        assert.ok(controls.close[0] >= 44 && controls.close[1] >= 44);
        return { code, link };
    }
    async function pickup(p, value, stand) {
        if (stand) {
            await p.click('[data-tab=receive]');
            await ownedFill(p, '[data-panel=receive] form input', value);
            await p.press('[data-panel=receive] form input', 'Enter');
        } else {
            await ownedFill(p, '#searchInput', value);
            await p.press('#searchInput', 'Enter');
        }
    }
    async function receipt(p) {
        const f = await p.waitForSelector('iframe[data-receipt]');
        return await f.contentFrame();
    }
    async function roundText(stand) {
        const s = await page(stand),
            r = await page(!stand);
        stage('draft');
        if (stand) {
            await s.click('[data-tab=text]');
            await s.fill('[data-panel=text] textarea', text);
        } else {
            await ownedFill(s, '#searchInput', '>' + text.split('\n')[0]);
            assert.ok(await unload(s));
            // 经典首页直接在搜索框编写，独立分享页才使用工作区。
            await s.click('#captionShareText');
            assert.ok(await s.locator('#searchForm.paste-mode #searchInput').isVisible());
            await ownedFill(s, '#searchInput', '>' + text);
        }
        assert.ok(await unload(s));
        stage('submit text');
        await s.click(stand ? '[data-send]' : '#searchForm button[type=submit]');
        if (stand) await protect(s);
        await submit(s);
        stage('result');
        const { code, link } = await result(s, false);
        assert.equal(await unload(s), false);
        stage('collect text');
        if (stand) {
            await ownedFill(r, '#searchInput', code);
            await r.press('#searchInput', 'Escape');
            assert.ok((await r.inputValue('#searchInput')) === code);
            await ownedFill(r, '#searchInput', '');
        }
        await pickup(r, stand ? link : code, !stand);
        const f = await receipt(r);
        if (stand) {
            stage('wrong then correct PIN');
            await f.fill('#pinInput', pin === '3210' ? '3211' : '3210');
            await f.press('#pinInput', 'Enter');
            await f
                .locator('#errorMsg')
                .filter({ hasText: /错误|不正确/ })
                .waitFor();
            assert.equal(await f.locator('#content').count(), 0);
            await f.fill('#pinInput', pin);
            await f.press('#pinInput', 'Enter');
        }
        stage('receipt and retained copy');
        await f.waitForSelector('#completion');
        assert.ok((await f.textContent('#content')) === text);
        assert.ok(await unload(f));
        await r.click('[data-tab=file]');
        await r.click('[data-tab=text]');
        await r.click('[data-tab=receive]');
        await f.click('#copyBtn');
        assert.ok(await f.evaluate((t) => window.copyForTest === t, text));
        await download(r, f.locator('#downloadBtn'), 'received.txt', Buffer.from(text));
        await shot(r, 'retained');
        stage('clear and reject repeat');
        await clearReceipt(r, f, stand ? pin : '');
        await pickup(r, code, true);
        const again = await receipt(r);
        await again.locator('.error').waitFor();
        assert.equal(await again.locator('#downloadBtn').count(), 0);
    }
    async function nav() {
        const p = await page();
        stage('navigation disk');
        await p.click('#layoutBtn');
        const config = await p.evaluate(() => window.app.localSaved);
        const bytes = await download(p, p.locator('#localExportBtn'), 'export.json');
        const x = JSON.parse(bytes);
        assert.ok(x.schemaVersion === 1 && require('util').isDeepStrictEqual(x.config, config));
        await p.click('#localCancelBtn');
        await p.waitForSelector('#localNavigationTools', { state: 'hidden' });
        assert.equal(await unload(p), false);
    }
    async function fileStart(s, stand = false, payload = file) {
        if (stand) await s.click('[data-tab=file]');
        await s.setInputFiles(stand ? '[data-panel=file] input' : '#transferFileInput', payload);
        const code = (await s.innerText('.rtc-code')).trim();
        assert.ok(/^[1-9]\d{4}$/.test(code));
        return code;
    }
    const fallback = (s) => s.click('[data-action=fallback]');
    const count = (part) => posts.filter((q) => new URL(q.url()).pathname.includes(part)).length;
    async function removed(cancelled) {
        const init = posts.find((q) => q.url().endsWith('/init'));
        const { code, revokeToken, uploadToken } = await (await init.response()).json();
        const deletes = posts.filter((q) => q.method() === 'DELETE');
        assert.equal(deletes.length, 1);
        const [q] = deletes;
        assert.ok(
            q.url() === app.base + '/api/file/' + code &&
                revokeToken &&
                q.headers()['x-pabu-revoke'] === revokeToken &&
                revokeToken !== uploadToken &&
                !q.headers()['x-pabu-upload']
        );
        const response = await q.response();
        const meta = await app.request('/api/file/' + code + '/meta');
        assert.equal(meta.status, 200);
        const result = {
            count: posts.filter((x) => x.method() === 'DELETE').length,
            status: response.status(),
            success: (await response.json()).success,
            exists: (await meta.json()).exists,
            remaining: fs
                .readdirSync(require('node:path').join(app.dir, 'transfers'))
                .filter((f) => f.endsWith('.bin')).length
        };
        verifyRemoval(result);
        if (cancelled) {
            assert.ok(
                posts.includes(cancelled.request) &&
                    uploadToken &&
                    cancelled.request.headers()['x-pabu-upload'] === uploadToken
            );
            cancelled.context.confirmCancelledChunk(cancelled.request, code, result);
        }
        log('removed', { name, ...result });
    }
    async function legacy(mode) {
        const s = await page(true);
        stage('legacy ' + mode);
        await fileStart(s, true);
        await fallback(s);
        let hits = 0,
            refused = 0;
        if (mode === 'receipt') {
            await s.route('**/api/file/init', async (route) => {
                const res = await route.fetch(),
                    j = await res.json();
                delete j.uploadToken;
                hits++;
                await route.fulfill({ response: res, json: j });
            });
        } else {
            await s.route(mode === 'finish' ? '**/api/file/*/finish' : '**/api/file/*/chunk/*', async (route) => {
                const h = route.request().headers();
                delete h['x-pabu-upload'];
                hits++;
                const res = await route.fetch({ headers: h });
                if (res.status() === 403 && (await res.json()).error.includes('刷新页面后重传')) refused++;
                await route.fulfill({ response: res });
            });
        }
        await submit(s);
        await s.locator('#toast').filter({ hasText: '刷新页面后重传' }).waitFor();
        await shot(s, 'refresh');
        if (await s.locator('#toast').evaluate((e) => !/[0-9]/.test(e.textContent) && e.textContent.length < 100))
            await s.locator('#toast').screenshot({ path: out + '/' + name + '-message.png' });
        assert.equal(hits, 1);
        assert.equal(refused, mode === 'receipt' ? 0 : 1);
        assert.equal(count('/finish'), mode === 'finish' ? 1 : 0);
        assert.equal(count('/chunk/'), mode === 'finish' ? 2 : mode === 'receipt' ? 0 : 1);
        assert.equal(posts.filter((q) => q.method() === 'DELETE').length, 1);
        assert.equal(await s.locator('.paste-result').count(), 0);
        assert.equal(await unload(s), false);
        await removed();
        log('compatibility', { name, hits, refused, cleanup: 1 });
    }
    const scenarios = {
        navigation: nav,
        homeText: () => roundText(false),
        shareText: () => roundText(true),
        missingInit: () => legacy('receipt'),
        oldChunk: () => legacy('chunk'),
        oldFinish: () => legacy('finish')
    };
    // 业务超时会先释放连接。只保留状态变化，不记录信令正文、地址或核码。
    function watchPairing() {
        const start = performance.now();
        const changes = [];
        let previous;
        function sample() {
            const transfer = window.RtcTransfer;
            const pc = transfer?.pc;
            const state = [
                pc?.signalingState, pc?.iceGatheringState, pc?.iceConnectionState,
                pc?.connectionState, transfer?.dc?.readyState, transfer?.pendingCandidates?.length,
                !!document.querySelector('.rtc-verify strong'), !!document.querySelector('[data-action=send]')
            ];
            const key = JSON.stringify(state);
            if (key === previous || changes.length >= 64) return;
            previous = key;
            changes.push({ ms: Math.round(performance.now() - start), state });
        }
        sample();
        const timer = setInterval(sample, 100);
        return () => {
            clearInterval(timer);
            sample();
            return changes;
        };
    }
    async function paired(s, r, code, stand = false) {
        const observers = await Promise.all([s, r].map(p => p.evaluateHandle(watchPairing)));
        try {
            await pickup(r, code, stand);
            await r.locator('.rtc-file').waitFor();
            if (process.env.PABU_RTC_V2 === 'fixed') {
                await r.locator('[data-action=download]').waitFor();
                assert.equal(await s.locator('[data-action=send]').count(),0);
                await r.click('[data-action=download]');
            }
            await s.waitForSelector('[data-action=send]', { timeout: 30000 });
            await r.waitForSelector('.rtc-verify strong', { timeout: 20000 });
        } finally {
            await Promise.all(observers.map(async (observer, index) => {
                const changes = await observer.evaluate(stop => stop()).catch(() => null);
                log('pairing states', { name, side: index ? 'receiver' : 'sender', changes });
                await observer.dispose().catch(() => {});
            }));
        }
        const sas = await s.innerText('.rtc-verify strong');
        assert.ok(
            /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(sas) &&
                sas === (await r.innerText('.rtc-verify strong'))
        );
        for (const p of [s, r]) {
            const pair = await p.evaluate(() => window.onlyLocalPair());
            log('connected', { name, ...pair });
            assert.ok(pair.loop);
        }
    }
    async function rejectJoin(p, code, status) {
        const response = p.waitForResponse((r) => r.url().endsWith('/api/rtc/join'));
        await pickup(p, code, false);
        const res = await response;
        log('join refused', { name, status: res.status() });
        verifyJoin(res.status(), status);
        assert.equal(await p.locator('.rtc-file').count(), 0);
    }
    async function replace() {
        const s = await page(),
            a = await page(),
            d = await page(),
            code = await fileStart(s);
        const peers = [s, a, d];
        const start = Date.now();
        const watchers = await Promise.all(
            peers.map(async (p, peer) => {
                p.on('response', (response) => {
                    if (response.url() === app.base + '/api/rtc/join') {
                        log('join response', { name, peer, status: response.status(), ms: Date.now() - start });
                    }
                });
                return p.evaluateHandle((start) => {
                    const samples = [];
                    let last;
                    // 仅保留数量，不记录地址、描述正文、取件码或确认码。
                    function loopCount(description) {
                        return description?.sdp.split('\r\n').filter(line =>
                            line.startsWith('a=candidate:') && line.split(' ')[4] === '::1'
                        ).length ?? null;
                    }
                    function capture() {
                        const rtc = window.RtcTransfer;
                        const pc = rtc?.pc;
                        const send = document.querySelector('[data-action=send]');
                        const state = {
                            pairSeq: rtc?.pairSeq ?? null,
                            signaling: pc?.signalingState ?? null,
                            localLoop: loopCount(pc?.localDescription),
                            remoteLoop: loopCount(pc?.remoteDescription),
                            pending: rtc?.pendingCandidates?.length ?? null,
                            ice: pc?.iceConnectionState ?? null,
                            gathering: pc?.iceGatheringState ?? null,
                            connection: pc?.connectionState ?? null,
                            dc: rtc?.dc?.readyState ?? null,
                            sas: /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(
                                document.querySelector('.rtc-verify strong')?.textContent?.trim() || ''
                            ),
                            send: !!send?.checkVisibility() && !send.disabled
                        };
                        const key = JSON.stringify(state);
                        if (key !== last) {
                            samples.push({ ms: Date.now() - start, ...state });
                            last = key;
                        }
                    }
                    capture();
                    const observer = new MutationObserver(capture);
                    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
                    const timer = setInterval(capture, 10);
                    return () => {
                        clearInterval(timer);
                        observer.disconnect();
                        capture();
                        return samples;
                    };
                }, start);
            })
        );
        try {
            stage('first join');
            await paired(s, a, code);
            const seq = await s.evaluate(() => RtcTransfer.pairSeq);
            stage('single peer');
            await rejectJoin(d, code, 409);
            stage('ordinary leave');
            const left = a.waitForResponse(
                (r) => r.request().method() === 'DELETE' && r.url().includes('/api/rtc/room/')
            );
            await a.evaluate(() => RtcTransfer.close({}));
            assert.ok((await left).ok());
            await s.waitForFunction(() => !RtcTransfer.peerJoined);

            stage('new peer');
            await paired(s, d, code);
            assert.ok(await s.evaluate((v) => RtcTransfer.pairSeq > v, seq));
            await shot(s, 'new-peer');
            stage('receiver cancel');
            await d.click('.rtc-body [data-action=cancel]');
            await s.waitForFunction(() => RtcTransfer.closed && !RtcTransfer.active);

            await rejectJoin(a, code, 410);
            assert.equal(posts.length, 0);
        } catch (error) {
            // 首次核码前超时，两个页面仍在等待用户决定。仅取消本例未发送的房间。
            const canCancel = await s.evaluate(expected => {
                const rtc = window.RtcTransfer;
                return rtc?.mode === 'send' && rtc.active && rtc.code === expected &&
                    !rtc.started && !rtc.sentBytes && !rtc.pc && !rtc.fallbackActive &&
                    document.querySelector('.rtc-body')?.textContent.includes('直连超时');
            }, code).catch(() => false);
            if (canCancel && !posts.length) {
                await s.locator('.rtc-body [data-action=cancel]').click().catch(() =>
                    log('cancel failed', { name })
                );
            }
            throw error;
        } finally {
            // 失败时同样保存双方状态，采集不改变原等待时限和回收条件。
            await Promise.all(
                watchers.map(async (watcher, peer) => {
                    const samples = await watcher.evaluate((stop) => stop());
                    log('peer timeline', { name, peer, samples });
                    await watcher.dispose();
                })
            );
        }
    }
    async function slow() {
        const s = await page(true),
            r = await page();
        stage('share to home direct');
        const code = await fileStart(s, true);
        await paired(s, r, code);
        await s.evaluate(() => {
            const read = Blob.prototype.arrayBuffer;
            Blob.prototype.arrayBuffer = async function () {
                await new Promise((r) => setTimeout(r, 16));
                return read.call(this);
            };
        });
        const disk = download(r, { click: () => s.click('[data-action=send]') }, 'direct.bin', data);
        disk.catch(() => {});
        stage('inflight guards and stats');
        for (const p of [s, r]) {
            await p.waitForFunction(() => window.RtcTransfer.transferring);
            assert.ok(await unload(p));
        }
        for (const p of [s, r]) {
            await p.waitForFunction(() => document.querySelector('.rtc-stats')?.textContent.includes('/s'), null, {
                timeout: 6500
            });
            assert.ok((await p.innerText('.rtc-speed')).includes('/s'));
            assert.equal(await p.locator('.rtc-details').evaluate(el => el.open), false);
            await p.locator('.rtc-details summary').click();
            assert.equal(await p.locator('.rtc-details').evaluate(el => el.open), true);
            const v = await p.innerText('.rtc-stats');
            assert.ok(v.includes(await p.innerText('.rtc-speed')));
            await p.locator('.rtc-details summary').click();
            assert.equal(await p.locator('.rtc-stats').isVisible(), false);
            assert.ok(await p.locator('.rtc-speed').isVisible());
            const percent = await p.locator('.rtc-progress span').evaluate((x) => parseFloat(x.style.width));
            assert.ok(/设备直连|NAT 打洞/.test(v) && /RTT/.test(v) && percent > 0 && percent < 100);
            log('measured', { role: p === s ? 'send' : 'receive', percent, stats: v });
            await shot(p, p === s ? 'sending' : 'receiving');
        }
        await disk;
        await s.waitForFunction(() => RtcTransfer.finished);
        assert.equal(posts.length, 0);
        for (const p of [s, r]) assert.equal(await unload(p), false);
        await finishDirect(r, code);
    }
    async function relay(mode) {
        const independent = mode === 'independent';
        const s = await page(independent),
            r = await page(independent);
        const code = await fileStart(s, independent);
        if (!independent) {
            stage('pair');
            await paired(s, r, code);
            if (mode !== 'manual') {
                stage('channel failure');
                await r.evaluate(() => RtcTransfer.dc.close());
                await s
                    .locator('.rtc-status')
                    .filter({ hasText: /断开|失败/ })
                    .waitFor();
                await shot(s, 'failure');
            }
        }
        stage('before consent');
        await fallback(s);
        await s.waitForSelector('.ui-dialog button[type=submit]');
        if (!independent) {
            await r.getByText('发送方正在改用服务器中转', { exact: false }).waitFor();
            assert.equal(await r.getByText('连接已断开，请让发送方重新分享', { exact: false }).count(), 0);
        }
        assert.equal(posts.length, 0);
        assert.match(await s.innerText('.ui-dialog-message'), /客户端加密后上传.*仅可领取一次.*请确认后上传/);
        await shot(s, 'consent');
        if (mode === 'refuse') {
            await s.click('.ui-dialog [data-action=cancel]');
            await s.waitForFunction(() => RtcTransfer.closed && !app.transferActive);
            await r.waitForFunction(() => !RtcTransfer.active);
            await sleep(500);
            assert.equal(posts.length, 0);
            assert.equal(await s.locator('.paste-result').count(), 0);
            log('refused', { writes: posts.length });
            return;
        }
        if (independent) await protect(s);
        const initialized = s.waitForResponse((res) => res.url().endsWith('/api/file/init'));
        initialized.catch(() => {});
        let release;
        const hold = new Promise((f) => (release = f));
        let reached;
        const got = new Promise((f) => (reached = f));
        await s.route('**/api/file/*/chunk/0', async (route) => {
            reached();
            await hold;
            await route.continue().catch(() => {});
        });
        stage('upload');
        try {
            await submit(s);
            await firstChunk(got);
            log('first chunk', { name });
            assert.ok(await unload(s));
            await shot(s, 'upload');
        } finally {
            release();
        }
        const { uploadToken: u, revokeToken: v } = await (await initialized).json();
        assert.ok(u && v && u !== v);
        stage('verified result');
        const resultData = await result(s, true);
        assert.ok(resultData.code !== code);
        const chunks = posts.filter((q) => q.url().includes('/chunk/'));
        assert.equal(chunks.length, 2);
        assert.equal(count('/finish'), 1);
        assert.equal(count('/init'), 1);
        assert.ok(
            posts
                .filter((q) => q.url().includes('/chunk/') || q.url().endsWith('/finish'))
                .every((q) => q.headers()['x-pabu-upload'] === u)
        );
        assert.ok(
            chunks.every(
                (q, i) =>
                    q.postDataBuffer().length === (i === 0 ? 4194304 : 137) + 28 &&
                    !q.postDataBuffer().includes(data.subarray(0, 60))
            )
        );
        assert.ok(![u, v].some((t) => posts.some((q) => q.url().includes(t)) || resultData.link.includes(t)));
        assert.equal(await unload(s), false);
        log('encrypted upload', { chunks: chunks.length, finish: 1, independentCredentials: true });
        stage('receipt frame');
        if (independent) await pickup(r, resultData.link, true);
        const f = await receipt(r);
        assert.ok(new URL(f.url()).pathname === '/f/' + resultData.code);
        if (independent) {
            await f.fill('#pinInput', pin);
            await f.press('#pinInput', 'Enter');
        }
        await f.waitForSelector('#downloadBtn');
        const access = posts.find((q) => q.url().endsWith('/access')),
            grant = (await (await access.response()).json()).token;
        assert.ok(grant && grant !== u && grant !== v);
        const metaResponse = await app.request('/api/file/' + resultData.code + '/meta');
        assert.equal(metaResponse.status, 200);
        const meta = await metaResponse.text();
        assert.ok(![u, v, grant].some((t) => meta.includes(t)));
        const panel = await s.locator('.paste-result').innerHTML();
        assert.ok(![u, v].some((t) => panel.includes(t)));
        assert.ok(!posts.some((q) => q.url().includes(grant)));
        log('metadata and grant checked', { name });
        stage('save decrypted');
        const req = r.waitForRequest((q) => q.url().endsWith('/download'));
        req.catch(() => {});
        let releaseGet;
        const gate = new Promise((resolve) => (releaseGet = resolve));
        await r.route('**/api/file/*/download', async (route) => {
            await gate;
            await route.continue().catch(() => {});
        });
        const saving = download(r, f.locator('#downloadBtn'), 'received.bin', data);
        saving.catch(() => {});
        try {
            await req;
            assert.ok(await unload(f));
            log('download guard', { name, blocked: true });
        } finally {
            releaseGet();
        }
        await saving;
        assert.ok((await req).headers()['x-pabu-grant'] === grant);
        await f.waitForSelector('#completion');
        assert.ok(await unload(f));
        await r.click('[data-tab=text]');
        await r.click('[data-tab=receive]');
        await download(r, f.locator('#downloadBtn'), 'saved-again.bin', data);
        verifyCopy(count('/access'), downloads);
        log('copy', { name, access: count('/access'), downloads });
        await shot(r, 'complete');
        stage('clear and retry');
        await clearReceipt(r, f, independent ? pin : '');
        assert.equal(await unload(r), false);
        await pickup(r, resultData.code, true);
        const again = await receipt(r);
        await again.waitForSelector('#errorBox');
        assert.equal(await again.isVisible('#downloadBtn'), false);
        verifyCopy(count('/access'), downloads);
        log('copy', { name, access: count('/access'), downloads });
    }
    Object.assign(scenarios, {
        replace,
        slow,
        independent: () => relay('independent'),
        manual: () => relay('manual'),
        refuse: () => relay('refuse'),
        consent: () => relay('consent')
    });

    async function cancelUpload() {
        const s = await page();
        stage('home file chooser');
        const [chooser] = await Promise.all([s.waitForEvent('filechooser'), s.click('#captionShareFile')]);
        assert.ok((await s.inputValue('#searchInput')) === '》');
        await chooser.setFiles(file);
        await s.locator('.rtc-code').waitFor();
        await fallback(s);
        assert.equal(posts.length, 0);
        stage('cancel second chunk');
        const init = s.waitForResponse((r) => r.url().endsWith('/api/file/init'));
        const deleted = s.waitForResponse(
            (r) => r.request().method() === 'DELETE' && r.url().includes('/api/file/')
        );
        init.catch(() => {});
        deleted.catch(() => {});
        let release;
        const hold = new Promise((resolve) => (release = resolve));
        let intercepted, reached;
        const failed = s.waitForEvent('requestfailed', (q) => q === intercepted);
        failed.catch(() => {});
        const arrived = new Promise((resolve) => (reached = resolve));
        await s.route('**/api/file/*/chunk/1', async (route) => {
            intercepted = route.request();
            reached();
            await hold;
            await route.abort().catch(() => {});
        });
        try {
            const chunk = s.waitForRequest((q) => q.url().endsWith('/chunk/1'));
            await submit(s);
            await firstChunk(arrived);
            assert.ok((await chunk) === intercepted);
            assert.ok(await unload(s));
            await s.click('.transfer-progress-overlay [data-action=cancel]');
            const resp = await deleted;
            assert.ok(resp.ok());
            const { uploadToken, revokeToken } = await (await init).json();
            const req = resp.request();
            assert.ok(
                revokeToken &&
                    revokeToken !== uploadToken &&
                    req.headers()['x-pabu-revoke'] === revokeToken &&
                    !req.headers()['x-pabu-upload']
            );
        } finally {
            release();
        }
        await s.waitForFunction(() => !app.transferActive && !RtcTransfer.active);
        assert.equal(count('/finish'), 0);
        assert.equal(await s.locator('.paste-result').count(), 0);
        assert.equal(await unload(s), false);
        assert.ok((await failed) === intercepted);
        await assert.rejects(s.context().check(s), /写入结果未确认/);
        await removed({ context: s.context(), request: intercepted });
        log('cancelled', { name, revoked: true, finish: 0 });
    }
    scenarios.cancelUpload = cancelUpload;

    scenarios.expiry = async () => {
        const s = await page(),
            r = await page();
        stage('typed file chooser');
        await ownedFill(s, '#searchInput', '》');
        const [chooser] = await Promise.all([s.waitForEvent('filechooser'), s.press('#searchInput', 'Enter')]);
        await chooser.setFiles(file);
        const code = (await s.innerText('.rtc-code')).trim();
        assert.ok(/^[1-9][0-9]{4}$/.test(code));
        stage('waiting expiry');
        await sleep(1700);
        await rejectJoin(r, code, 410);
        await s.waitForFunction(() => !RtcTransfer.active);
        assert.equal(posts.length, 0);
    };
    scenarios.afterSuccess = async () => {
        const s = await page(),
            r = await page(true);
        stage('home to standalone');
        const code = await fileStart(s);
        await paired(s, r, code, true);
        const target = await r.locator('[data-action=save-target]').isVisible();
        const supports = await r.evaluate(() => typeof showSaveFilePicker === 'function' && isSecureContext);
        log('save picker offered', { supports, target });
        assert.equal(target, process.env.PABU_RTC_V2 === 'fixed' ? false : supports);
        await download(r, { click: () => s.click('[data-action=send]') }, 'success.bin', data);
        await s.waitForFunction(() => RtcTransfer.finished);
        await finishDirect(r, code);
        stage('code invalid after success');
        const next = await page();
        await rejectJoin(next, code, 410);
        assert.equal(posts.length, 0);
    };
    scenarios.senderCancel = async () => {
        const s = await page(),
            r = await page(),
            code = await fileStart(s);
        await paired(s, r, code);
        stage('sender cancel');
        await s.click('.rtc-body [data-action=cancel]');
        await r.waitForFunction(() => !RtcTransfer.active);
        const next = await page();
        await rejectJoin(next, code, 410);
        assert.equal(posts.length, 0);
    };

    return async () => {
        stage('setup');
        await scenarios[name]();
        assert.equal(problems, 0);
    };
}
for (const id of 'navigation homeText shareText missingInit oldChunk oldFinish replace slow independent manual refuse consent cancelUpload expiry afterSuccess senderCancel'.split(
    ' '
)) {
    require('node:test')('transfer ' + id, () =>
        withSite(id, async (site, launch) => suite(site, await launch(), id)())
    );
}

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {withSite, log, finishDirect} = require('../helpers/transfer-host.cjs');

const sizeMiB = Number(process.env.RTC_STREAM_MIB || 8);
assert.ok([8, 32, 257].includes(sizeMiB));
const size = sizeMiB * 1024 * 1024 + 7;
const delay = Number(process.env.RTC_DELAY || 0);
assert.ok([0, 2].includes(delay));
const diskOnly = process.env.PABU_RTC_V2 === 'fixed';
assert.ok(!process.env.PABU_RTC_V2 || diskOnly);
assert.ok(sizeMiB !== 257 || diskOnly);
if (diskOnly) {
    process.env.PABU_RTC_MAX_FILE = sizeMiB === 257 ? '268435456' : '1048576';
    process.env.PABU_RTC_MAX_DISK_FILE = String(size);
    process.env.PABU_TRANSFER_MAX_FILE = '524288';
}

// 两端只记录各自最长间隔和正文偏移，不比较跨设备时钟。
function observeStream() {
    const rtc = window.RtcTransfer, dc = rtc.dc;
    const stats = window.streamStats = {gap:0, offset:0, bytes:0, peak:0, read:0, buffer:0, waits:0};
    let last, tick, timer;
    stats.lag = 0;
    const probe = () => {
        const now = performance.now();
        stats.lag = Math.max(stats.lag, now - tick - 10);
        tick = now;
    };
    function sample(data) {
        if (typeof data === 'string') return;
        const now = performance.now();
        if (last === undefined) {
            tick = now;
            timer = setInterval(probe, 10);
        }
        if (last !== undefined && now - last > stats.gap) {
            stats.gap = now - last;
            stats.offset = stats.bytes;
        }
        last = now;
        stats.bytes += data.byteLength;
        if (stats.bytes === (rtc.mode === 'receive' ? rtc.expected : rtc.file.size)) {
            clearInterval(timer);
            probe();
        }
    }
    if (rtc.mode === 'receive') {
        dc.addEventListener('message', e => sample(e.data));
        return;
    }
    const send = dc.send.bind(dc);
    dc.send = data => {
        send(data);
        sample(data);
        stats.peak = Math.max(stats.peak, dc.bufferedAmount);
    };
    const reason = rtc.waitReason.bind(rtc);
    let phase, since;
    rtc.waitReason = flags => {
        const now = performance.now();
        if (phase) stats[phase] = Math.max(stats[phase], now - since);
        phase = flags?.read ? 'read' : flags?.buffer ? 'buffer' : null;
        if (phase === 'buffer') stats.waits++;
        since = now;
        reason(flags);
    };
}

test((diskOnly ? '强制落盘' : '兼容直连') + '写入浏览器私有文件，关闭后核对每个字节', () => withSite('stream', async (site, launch) => {
    async function page() {
        const browser = await launch();
        const context = await browser.newContext();
        const p = await context.newPage();
        await p.goto(site.base + '/classic/');
        await p.waitForFunction(() => window.app?.ensureRtcTransfer);
        await p.evaluate(() => window.app.ensureRtcTransfer().then(() => true));
        return p;
    }
    const sender = await page(), receiver = await page();
    await receiver.evaluate(async delay => {
        const root = await navigator.storage.getDirectory();
        const handle = window.fixture = await root.getFileHandle('stream.bin', {create:true});
        window.writes = 0;
        window.showSaveFilePicker = async () => ({
            async createWritable() {
                const stream = await handle.createWritable();
                return {
                    async write(bytes) {
                        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
                        await stream.write(bytes);
                        window.writes++;
                    },
                    close: () => stream.close(),
                    abort: () => stream.abort()
                };
            }
        });
    }, delay);
    const code = await sender.evaluate(async size => {
        const payload = new Uint8Array(size);
        for (let i = 0; i < size; i++) payload[i] = (i * 31 + (i >>> 13)) & 255;
        const rtc = window.RtcTransfer;
        if (!(await rtc.share(new File([payload], 'stream.bin'))).ok) throw Error('无法创建房间');
        return rtc.code;
    }, size);
    assert.ok(await receiver.evaluate(code => window.RtcTransfer.receive(code), code));
    if (diskOnly) {
        await receiver.locator('[data-action=save-target]').waitFor();
        assert.equal(await receiver.locator('[data-action=download]').count(), 0);
        assert.equal(await sender.locator('[data-action=fallback]').count(), 0);
        await receiver.evaluate(() => window.RtcTransfer.readyFixed('download'));
        assert.equal(await receiver.evaluate(() => window.RtcTransfer.flow.phase), 'choice');
        assert.equal(await sender.locator('[data-action=send]').count(), 0);
    } else await sender.locator('[data-action=send]').waitFor();
    await receiver.locator('.rtc-verify strong').waitFor();
    const sas = await sender.innerText('.rtc-verify strong');
    assert.equal(sas.length, 4);
    assert.ok(sas === await receiver.innerText('.rtc-verify strong'));
    for (const p of [sender, receiver]) {
        const pair = await p.evaluate(() => window.onlyLocalPair());
        assert.ok(pair.loop);
        log('pair',pair);
        await p.evaluate(observeStream);
    }
    await receiver.locator('[data-action=save-target]').click();
    await receiver.waitForFunction(() => window.RtcTransfer.streaming && !window.RtcTransfer.savePickerPending);
    await sender.locator('[data-action=send]').click();
    for (const p of [receiver, sender]) await p.waitForFunction(() => window.RtcTransfer.finished);
    const result = await receiver.evaluate(async () => {
        const file = await window.fixture.getFile();
        let i = 0;
        for await (const block of file.stream()) {
            for (const x of block) {
                if (x !== ((i * 31 + (i >>> 13)) & 255)) throw Error('保存内容不符');
                i++;
            }
        }
        const {stages, written, peak} = window.RtcTransfer.diagnostics();
        return {bytes:i, written, peak, writes:window.writes, ms:stages.close - stages.first,
            tailMs:stages.close - stages.full};
    });
    result.tx = await sender.evaluate(() => window.streamStats);
    result.rx = await receiver.evaluate(() => window.streamStats);
    await finishDirect(receiver, code);
    assert.equal(result.tx.bytes, size);
    assert.equal(result.rx.bytes, size);
    log('stream', {...result, delay});
    assert.equal(result.bytes, size);
    assert.equal(result.written, size);
    assert.ok(result.ms > 0 && result.tailMs >= 0);
    console.log('[stream]', JSON.stringify({...result, delay}));
}));

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {withSite, log, finishDirect} = require('../helpers/transfer-host.cjs');

const diskOnly = (process.env.PABU_RTC_V2 ?? 'fixed') === 'fixed';
const dual = diskOnly && (process.env.PABU_RTC_DUAL ?? '1') === '1';
const failLane = process.env.RTC_FAIL_LANE === '1';
const sizeMiB = Number(process.env.RTC_STREAM_MIB || 8);
assert.ok([8, 32, 257].includes(sizeMiB));
const size = sizeMiB * 1024 * 1024 + 7;
const delay = Number(process.env.RTC_DELAY || 0);
assert.ok([0, 2].includes(delay));
assert.ok(!process.env.PABU_RTC_V2 || diskOnly);
assert.ok(sizeMiB !== 257 || diskOnly);
if (diskOnly) {
    process.env.PABU_RTC_MAX_FILE = sizeMiB === 257 ? '268435456' : '1048576';
    process.env.PABU_RTC_MAX_DISK_FILE = String(size);
    process.env.PABU_TRANSFER_MAX_FILE = '524288';
}

// 两端只记录各自最长间隔和正文偏移，不比较跨设备时钟。
function observeStream(failLane) {
    const rtc = window.RtcTransfer, dc = rtc.dc;
    const stats = window.streamStats = {gap:0, offset:0, bytes:0, peak:0, read:0, buffer:0, waits:0};
    const times = stats.setup = {};
    const mark = key => { times[key] ??= performance.now(); };
    const sendMain = dc.send.bind(dc);
    dc.send = data => {
        if (typeof data === 'string' && data.startsWith('{')) {
            const {type} = JSON.parse(data);
            if (type?.startsWith('stripe-')) mark(type);
        }
        return sendMain(data);
    };
    const sendControl = rtc.sendControl.bind(rtc);
    rtc.sendControl = (event,...args) => {
        if (event === 'start') mark('register');
        return sendControl(event,...args);
    };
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
            mark('first');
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
    const create = RTCPeerConnection.prototype.createDataChannel;
    RTCPeerConnection.prototype.createDataChannel = function(label,options) {
        if (label !== 'pabu-stripe-1') return create.call(this,label,options);
        mark('create');
        this.addEventListener('icecandidate',e=>{ if (e.candidate) mark('candidate'); });
        this.addEventListener('icegatheringstatechange',()=>{
            if (this.iceGatheringState === 'complete') mark('gathered');
        });
        if (failLane && rtc.mode === 'receive') {
            stats.injected = true;
            throw Error('模拟副连接创建失败');
        }
        if (this === rtc.pc) throw Error('需要独立连接');
        const channel = create.call(this,label,options);
        channel.addEventListener('open',()=>{
            mark('open');
            window.secondaryPair = window.onlyLocalPair(true);
            window.secondaryPair.catch(()=>{});
        });
        if (rtc.mode === 'receive') channel.addEventListener('message',e=>sample(e.data));
        else {
            const send = channel.send.bind(channel);
            channel.send = data => {
                send(data);
                sample(data);
                stats.peak = Math.max(stats.peak,channel.bufferedAmount);
            };
        }
        return channel;
    };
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
    stats.credit = 0;
    stats.bufferEpisodes = 0;
    rtc.waitReason = flags => {
        reason(flags);
        const next = rtc.trace.reason;
        if (next === 'buffer') stats.waits++;
        // 轮询和额度反馈都会唤醒 permit，同一主因连续等待只算一段。
        if (next === phase) return;
        const now = performance.now();
        if (phase === 'buffer' || phase === 'read' || phase === 'credit')
            stats[phase] = Math.max(stats[phase], now - since);
        if (next === 'buffer') stats.bufferEpisodes++;
        phase = next;
        since = now;
    };
}

test((diskOnly ? '强制落盘' : '兼容直连') + '写入浏览器私有文件，关闭后核对每个字节', () => withSite('stream', async (site, launch) => {
    async function page() {
        const browser = await launch();
        const context = await browser.newContext();
        const p = await context.newPage();
        await p.goto(site.base + '/classic/');
        await p.waitForFunction(() => window.app?.ensureRtcTransfer);
        await p.evaluate(async () => {
            await window.app.ensureRtcTransfer();
            window.RtcTransfer.measurePerformance = true;
        });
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
        await p.evaluate(observeStream,failLane);
    }
    await receiver.locator('[data-action=save-target]').click();
    await receiver.waitForFunction(() => window.RtcTransfer.streaming && !window.RtcTransfer.savePickerPending);
    if (dual) {
        await sender.locator('[data-action=send]').waitFor();
        for (const page of [sender,receiver]) {
            const clean = await page.evaluate(()=> {
                const {setup,bytes}=window.streamStats;
                return !bytes && !setup.open && !Object.keys(setup).some(k=>k.startsWith('stripe-'));
            });
            assert.ok(clean,'确认前不得发送副连接信令或文件正文');
        }
    }
    // 专项故障及强制分流测试显式注入需求，普通弱网测试使用真实判定。
    if (dual && (failLane || process.env.RTC_FORCE_JOIN === '1'))
        await receiver.evaluate(()=>{ window.RtcTransfer.flow.requestLane = true; });
    const start = performance.now();
    await sender.locator('[data-action=send]').click();
    for (const p of [receiver, sender]) await p.waitForFunction(() => window.RtcTransfer.finished);
    const elapsed = performance.now()-start;
    const result = await receiver.evaluate(async () => {
        const file = await window.fixture.getFile();
        let i = 0;
        for await (const block of file.stream()) {
            for (const x of block) {
                if (x !== ((i * 31 + (i >>> 13)) & 255)) throw Error('保存内容不符');
                i++;
            }
        }
        const {stages, written, peak, performanceV1} = window.RtcTransfer.diagnostics();
        return {bytes:i, written, peak, performanceV1, writes:window.writes, ms:stages.close - stages.first,
            tailMs:stages.close - stages.full};
    });
    result.tx = await sender.evaluate(() => {
        const {wait,performanceV1} = window.RtcTransfer.diagnostics();
        return {...window.streamStats, wait, performanceV1};
    });
    result.rx = await receiver.evaluate(() => window.streamStats);
    result.elapsed = elapsed;
    const secondary = [];
    if (dual) {
        for (const page of [sender,receiver]) secondary.push(await page.evaluate(async()=>({
            offset:window.RtcTransfer.diagnostics().stripeOffset, pair:await window.secondaryPair, lanes:window.RtcTransfer.diagnostics().stripeBytes,
            enabled:window.RtcTransfer.config?.dual
        })));
        log('lane-check',{secondary,elapsed});
    }
    await finishDirect(receiver, code);
    if (dual && sizeMiB >= 32 && !failLane) {
        assert.ok(secondary.every(x=>x.enabled));
        if (!secondary[0].lanes) {
            assert.notEqual(process.env.RTC_FORCE_JOIN,'1');
            assert.ok(secondary.every(x=>!x.lanes && x.offset === undefined));
        }
        for (const {pair,lanes,offset} of secondary.filter(x=>x.lanes)) {
            assert.deepEqual(lanes,secondary[0].lanes);
            assert.equal(offset,secondary[1].offset);
            assert.ok(offset>0 && offset%32768===0 && offset<size-16384);
            assert.ok(result.tx.setup.first < result.tx.setup['stripe-offer']);
            assert.ok(pair?.loop);
            log('secondary',pair);
            assert.deepEqual(lanes,[(size-7+offset)/2+7,(size-7-offset)/2]);
            result.lanes = lanes;
        }
    } else if (failLane) {
        assert.ok(result.rx.injected);
        assert.ok(secondary.every(x=>!x.lanes));
    }
    assert.equal(result.tx.bytes, size);
    assert.equal(result.rx.bytes, size);
    log('stream', {...result, delay});
    const metrics = result.performanceV1;
    assert.equal(metrics.writes,result.writes);
    assert.ok(metrics.diskWriteMs >= 0 && metrics.closeMs !== null && metrics.closeMs >= 0);
    assert.ok(metrics.firstChunkBytes > 0 && metrics.maxGapMs >= 0);
    assert.ok(result.tx.performanceV1.readEmptyMs <= result.tx.wait.read);
    if (diskOnly) {
        assert.ok(result.peak <= 4 * 1024 * 1024);
        assert.ok(metrics.digestMs >= 0 && result.tx.performanceV1.digestMs >= 0);
    }
    assert.equal(result.bytes, size);
    assert.equal(result.written, size);
    assert.ok(result.ms > 0 && result.tailMs >= 0);
    console.log('[stream]', JSON.stringify({...result, delay}));
}));

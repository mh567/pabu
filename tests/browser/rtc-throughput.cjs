'use strict';
// bash tests/browser/run-transfer.sh OUTPUT
// 需要 Playwright 可用，并使用系统 Chrome（channel: 'chrome'）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const {log,withSite,ownedFill,finishDirect}=require('../helpers/transfer-host.cjs')

const SIZE = 16 * 1024 * 1024;
const MB = 1024 * 1024;

function makePayload() {
    const buffer = Buffer.allocUnsafe(SIZE);
    for (let index = 0; index < SIZE; index++) buffer[index] = (index * 31 + (index >>> 13)) & 0xff;
    return buffer;
}

test('browser: 同机直连完成并保持内容一致', ()=>withSite('direct',async(app,launch)=>{
    const senderBrowser = await launch();
    const receiverBrowser = await launch();

    const senderContext = await senderBrowser.newContext({ acceptDownloads: true });
    const receiverContext = await receiverBrowser.newContext({ acceptDownloads: true });
    const sender = await senderContext.newPage();
    const receiver = await receiverContext.newPage();
    sender.setDefaultTimeout(20000);
    receiver.setDefaultTimeout(20000);
    const oldSide=process.env.RTC_OLD_SIDE;
    if(oldSide){
        assert.ok(['sender','receiver'].includes(oldSide));
        const body=require('node:child_process').execFileSync('git',
            ['show','e1b48411bf457b1c67b6235b98793f4d255e9eb8:public/rtc-transfer.js'],
            {cwd:process.env.PABU_GIT_ROOT});
        const old=oldSide==='sender'?sender:receiver;
        await old.addInitScript({content:body.toString()});
        log('mixed',{oldSide});
    }
    await Promise.all([sender.goto(app.base + '/classic/'), receiver.goto(app.base + '/classic/')]);
    await Promise.all([
        sender.locator('#searchInput').waitFor({ state: 'visible' }),
        receiver.locator('#searchInput').waitFor({ state: 'visible' })
    ]);

    await Promise.all([sender,receiver].map(p=>p.evaluate(()=>window.app.ensureRtcTransfer().then(()=>true))));
    await sender.evaluate(() => {
        const transfer = window.RtcTransfer;
        window.__bench = {};
        const start = transfer.startSending.bind(transfer);
        transfer.startSending = async function () {
            window.__bench.start = performance.now();
            try { return await start(); }
            finally { window.__bench.end = performance.now(); }
        };
    });
    await receiver.evaluate(() => {
        const transfer = window.RtcTransfer;
        window.__bench = {};
        const onMessage = transfer.onChannelMessage.bind(transfer);
        transfer.onChannelMessage = function (data) {
            if (!window.__bench.start) window.__bench.start = performance.now();
            return onMessage(data);
        };
        const finish = transfer.finishReceive.bind(transfer);
        transfer.finishReceive = async function () {
            window.__bench.done = performance.now();
            return finish();
        };
    });

    const payload = makePayload();
    await sender.setInputFiles('#transferFileInput', {
        name: 'benchmark.bin',
        mimeType: 'application/octet-stream',
        buffer: payload
    });
    await sender.locator('.rtc-code').waitFor({ state: 'visible' });
    const code = (await sender.locator('.rtc-code').innerText()).trim();
    assert.match(code, /^[1-9]\d{4}$/);

    await ownedFill(receiver,'#searchInput',code);
    await receiver.locator('#searchInput').press('Enter');
    await receiver.locator('.rtc-file').waitFor({ state: 'visible' });
    if (!oldSide && process.env.PABU_RTC_V2 === 'fixed') {
        await receiver.locator('[data-action=download]').waitFor();
        assert.equal(await sender.evaluate(()=>window.RtcTransfer.sentBytes),0);
        assert.equal(await sender.locator('[data-action=send]').count(),0);
        await receiver.locator('[data-action=download]').click();
    }
    await sender.locator('button[data-action="send"]').waitFor({ state: 'visible', timeout: 30000 });
    await receiver.locator('.rtc-verify strong').waitFor({ state: 'visible', timeout: 60000 });

    assert.ok((await sender.locator('.rtc-verify strong').innerText()) === (await receiver.locator('.rtc-verify strong').innerText()));
    for(const p of [sender,receiver]) {
       const pair=await p.evaluate(()=>window.onlyLocalPair());
       log('pair',pair);assert.ok(pair.loop);
    }
    if(oldSide) {
        const flags=await Promise.all([sender,receiver].map(p=>p.evaluate(()=>({
            old:typeof window.RtcTransfer.installPair!=='function',fixed:!!window.RtcTransfer.link?.fixed
        }))));
        assert.deepEqual(flags.map(x=>x.old),[oldSide==='sender',oldSide==='receiver']);
        assert.ok(flags.every(x=>!x.fixed));
    }
    const startedAt = Date.now();
    const downloadPromise = receiver.waitForEvent('download', { timeout: 60000 });
    await sender.locator('button[data-action="send"]').click();
    const download = await downloadPromise;
    const downloadMs = Date.now() - startedAt;
    console.log(`[bench] download event ${(SIZE / MB / (downloadMs / 1000)).toFixed(1)} MiB/s over ${downloadMs} ms`);
    const savePath = path.join(app.dir, 'benchmark-download.bin');
    await download.saveAs(savePath);
    const elapsedMs = Date.now() - startedAt;
    console.log(`[bench] end-to-end ${(SIZE / MB / (elapsedMs / 1000)).toFixed(1)} MiB/s over ${elapsedMs} ms`);

    const senderBench = await sender.evaluate(() => window.__bench);
    const receiverBench = await receiver.evaluate(() => window.__bench);
    if (senderBench.start && senderBench.end) {
        const ms = senderBench.end - senderBench.start;
        console.log(`[bench] sender loop ${(SIZE / MB / (ms / 1000)).toFixed(1)} MiB/s over ${ms.toFixed(0)} ms`);
    }
    if (receiverBench.start && receiverBench.done) {
        const ms = receiverBench.done - receiverBench.start;
        console.log(`[bench] receiver loop ${(SIZE / MB / (ms / 1000)).toFixed(1)} MiB/s over ${ms.toFixed(0)} ms`);
    }

    const saved = fs.readFileSync(savePath);
    fs.copyFileSync(savePath,path.join(process.env.OUT,'benchmark.bin'));
    log('direct',{bytes:saved.length,sha256:crypto.createHash('sha256').update(saved).digest('hex')});
    assert.equal(saved.length, SIZE);
    assert.ok(saved.equals(payload));
    if(!oldSide && process.env.PABU_RTC_V2==='fixed'){
        await sender.waitForFunction(()=>window.RtcTransfer.finished);
        assert.equal(await sender.evaluate(()=>window.RtcTransfer.diagnostics().bytes),SIZE);
        assert.equal(await receiver.evaluate(()=>window.RtcTransfer.expectedOutcome()),'download_requested');
    }
    assert.equal(
        crypto.createHash('sha256').update(saved).digest('hex'),
        crypto.createHash('sha256').update(payload).digest('hex')
    );

    const mibPerSecond = SIZE / MB / (elapsedMs / 1000);
    console.log(`[rtc-bench] ${mibPerSecond.toFixed(1)} MiB/s, ${elapsedMs} ms, ${SIZE / MB} MiB`);
    await finishDirect(receiver,code)
}));

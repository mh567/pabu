'use strict';
const assert = require('node:assert/strict');

// 只读预检，同时用于顶层和取件框架。授权清除的值必须仍在原节点上。
function inspectPage(owned) {
    const a = window.app,
        rtc = window.RtcTransfer,
        receipt = window.receiptState;
    if (
        a?.transferActive ||
        a?.relayUploads ||
        a?.localPending ||
        a?.localError ||
        a?.localSettingsChanged?.() ||
        a?.hasPasteDraft?.() ||
        a?.pasteRequest ||
        a?.resolvingPickup ||
        a?.syncBusy ||
        a?.syncUploadInFlight ||
        a?.editLayout ||
        receipt?.busy ||
        receipt?.retained ||
        rtc?.opening ||
        rtc?.transferring ||
        rtc?.active ||
        rtc?.retryTermination ||
        document.querySelector('.ui-dialog-overlay input,.ui-dialog-overlay textarea')
    )
        return false;
    for (const node of document.querySelectorAll(
        '#searchInput,textarea,[data-panel=receive] form input,#pinInput,input[type=file]'
    )) {
        if (node.value && !owned.some(({ field, value }) => field === node && value === node.value)) return false;
    }
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return !event.defaultPrevented;
}

async function release(contexts, close) {
    const results = await Promise.allSettled(
        contexts.map(async (context) => {
            const [page, ...extra] = context.pages();
            assert.ok(page && !extra.length);
            await context.check(page);
            const current = context.pages();
            assert.ok(current.length === 1 && current[0] === page);
            await context.close();
        })
    );
    const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errors.length) throw new AggregateError(errors, '收发现场未通过核对，保留相关上下文');
    await close();
}

function verifyJoin(actual, expected) {
    assert.equal(actual, expected);
}
function verifyCopy(access, downloads) {
    assert.equal(access, 1);
    assert.equal(downloads, 1);
}
function verifyRemoval({ count, status, success, exists, remaining }) {
    assert.deepEqual(
        { count, status, success, exists, remaining },
        { count: 1, status: 200, success: true, exists: false, remaining: 0 }
    );
}
async function firstChunk(arrival, timeout = 6000) {
    let timer;
    try {
        await Promise.race([
            arrival,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(Error('首片未到达')), timeout);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}
// Chromium 对未消费的小回执可能一直不派发 requestfinished。
// 仅接受原 PUT 的 200 和已完整读取的同序号分片回执。
function confirmedChunks(pending, observed, receipts) {
    const urls = new Set();
    return pending.every((q) => {
        const url = q.url(),
            index = /\/api\/file\/[^/]+\/chunk\/(\d+)$/.exec(url);
        if (!index || q.method() !== 'PUT' || !observed.has(q) || urls.has(url)) return false;
        urls.add(url);
        const matches = receipts.filter((item) => item.url === url);
        return matches.length === 1 && matches[0].success === true && matches[0].received === Number(index[1]) + 1;
    });
}
module.exports = { confirmedChunks, inspectPage, release, verifyJoin, verifyCopy, verifyRemoval, firstChunk };

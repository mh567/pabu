'use strict';
// Run against a dedicated evidence directory containing order and sample-*/run.log.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(process.argv[2],file),'utf8');
const samples = {base:[],diag:[]};
const order=read('pairs/order').trim().split('\n');
assert.equal(order.length,60);
let reference, browser;
for(const [i,key] of order.entries()){
    const [kind, index]=key.split('-');
    assert.equal(Number(index),1+Math.floor(i/2));
    assert.equal(samples[kind].length,Number(index)-1);
    const folder='sample-'+key;
    const events=read(folder+'/direct/events.jsonl').trim().split('\n').map(JSON.parse);
    const launches=events.filter(e=>e.event==='start');
    assert.equal(launches.length,2);
    browser ??= launches[0].version;
    assert.ok(browser && launches.every(e=>e.version===browser));
    assert.equal(events.filter(e=>e.event==='closed').length,2);
    assert.equal(events.filter(e=>e.event==='page clean').length,2);
    assert.equal(events.filter(e=>e.event==='pair' && e.loop).length,2);
    assert.ok(events.at(-1).ok);
    const bytes=fs.readFileSync(path.join(process.argv[2],folder,'direct/benchmark.bin'));
    reference ??= Buffer.from(bytes);
    assert.equal(bytes.length,16777216);
    assert.ok(bytes.equals(reference));
    const log=read(folder+'/run.log');
    assert.match(log,/# pass 1/);
    samples[kind].push(Number(log.match(/rtc-bench\].*?, (\d+) ms/)[1]));
}
const median=a=>{const b=[...a].sort((x,y)=>x-y);return (b[14]+b[15])/2;};
const delta=samples.diag.map((x,i)=>x-samples.base[i]).sort((x,y)=>x-y);
const throughput=values=>median(values.map(ms=>16000/ms));
const sha256=require('node:crypto').createHash('sha256').update(reference).digest('hex');
assert.equal(sha256,'6c6922acd56b62d08162ae7ce60b2c7a751e294a0373b58cf4fcbf9d64e5cb99');
// Two-sided sign interval for the median of 30 independent paired differences.
console.log(JSON.stringify({samples,browser,sha256,baseMs:median(samples.base),diagMs:median(samples.diag),
    baseMiBs:throughput(samples.base),diagMiBs:throughput(samples.diag),pairedDeltaMs:median(delta),
    medianIntervalMs:[delta[9],delta[20]],orderFirstBase:order.filter((k,i)=>!(i%2)&&k.startsWith('base-')).length}));

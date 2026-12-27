'use strict';
// Run against a dedicated evidence directory containing order and sample-*/run.log.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(process.argv[2],file),'utf8');
const samples = {base:[],diag:[]};
const order=read('pairs/order').trim().split('\n');
assert.equal(order.length,60);
let reference;
for(const [i,key] of order.entries()){
    const [kind, index]=key.split('-');
    assert.equal(Number(index),1+Math.floor(i/2));
    assert.equal(samples[kind].length,Number(index)-1);
    const folder='sample-'+key;
    const events=read(folder+'/direct/events.jsonl').trim().split('\n').map(JSON.parse);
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
console.log(JSON.stringify({samples,baseMs:median(samples.base),diagMs:median(samples.diag),
    pairedDeltaMs:median(samples.diag.map((x,i)=>x-samples.base[i]))}));

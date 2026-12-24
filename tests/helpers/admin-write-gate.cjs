'use strict';
const assert = require('node:assert/strict');
const { installation } = require('./installation');

module.exports = async function adminWriteGate(t) {
    const fs=require('node:fs');
    const app=await installation(t,{env:{NODE_OPTIONS:'--require=./write-gate.cjs'}});
    const current=crypto.randomUUID()+'Ab9!',next=crypto.randomUUID()+'Xy8!';
    const mark=name=>app.dir+'/'+name;
    fs.writeFileSync(mark('.admin-password.json'),JSON.stringify({passwordHash:await require('bcrypt').hash(current,4)}));
    // 仅在隔离进程里暂停真实哈希调用或已完成写入的响应，保留 HTTP 套接字关闭行为。
    fs.writeFileSync(mark('write-gate.cjs'),`
        const fs=require('node:fs'),bcrypt=require('bcrypt'),http=require('node:http');
        const hash=bcrypt.hash,end=http.ServerResponse.prototype.end;
        const flag=name=>fs.writeFileSync(name,'1');
        const emit=http.Server.prototype.emit;
        http.Server.prototype.emit=function(event,...args){
            if(event==='request' && args[0].headers['x-test-gate']){
                args[1].once('close',()=>flag('closed'));
                if(args[0].url==='/api/change-password')flag('hash-gate');
            }
            return emit.call(this,event,...args);
        };
        bcrypt.hash=async function(...args){
            if(fs.existsSync('hash-gate')){
                fs.unlinkSync('hash-gate');flag('busy');
                while(!fs.existsSync('resume'))await new Promise(r=>setTimeout(r,10));
            }
            return hash.apply(this,args);
        };
        http.ServerResponse.prototype.end=function(...args){
            if(this.req?.headers['x-test-gate']){
                if(this.req.url==='/api/trust-device'){flag('busy');return this;}
                flag('completed');
            }
            return end.apply(this,args);
        };
    `);
    const wait=async name=>{
        for(let i=0;i<300;i++){
            if(fs.existsSync(mark(name)))return;
            await new Promise(r=>setTimeout(r,10));
        }
        assert.fail('未到达阶段 '+name);
    };
    await app.start();
    const login=password=>app.request('/api/verify-password',{password,body:{}});
    const cookie=(await login(current)).headers.get('set-cookie').split(';')[0];
    return {app,current,next,cookie,login,wait,resume:()=>fs.writeFileSync(mark('resume'),'1')};
};

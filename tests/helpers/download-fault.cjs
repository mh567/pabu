'use strict';
// 仅注入临时安装的服务进程，对第一条下载响应生效。
const {ServerResponse}=require('node:http');
const {PassThrough}=require('node:stream');
const fs=require('node:fs');
const set=ServerResponse.prototype.setHeader;
ServerResponse.prototype.setHeader=function(name,value){
    if(name==='Content-Disposition' && this.req.url.endsWith('/download')){
        ServerResponse.prototype.setHeader=set;
        const fault=process.env.DOWNLOAD_FAULT;
        if(fault==='late-close'){
            const emit=this.emit;
            this.emit=function(event,...args){
                if(event!=='close')return emit.call(this,event,...args);
                setImmediate(()=>{
                    if(!this.writableFinished)throw Error('expected finish before close');
                    emit.call(this,event,...args);
                    console.log('synthetic-late-close');
                });
                return true;
            };
            return set.call(this,name,value);
        }
        if(fault==='header') throw new Error('synthetic header error');
        const open=fs.createReadStream;
        fs.createReadStream=function(file){
            fs.createReadStream=open;
            if(fault==='open') throw new Error('synthetic open error');
            if(fault==='slow-reader'){
                const source=open(file);
                let timer;
                source.on('pause',()=>{
                    clearTimeout(timer);
                    timer=setTimeout(()=>{
                        if(source.isPaused())fs.writeFileSync('paused-bytes',String(source.bytesRead));
                    },150);
                });
                source.on('resume',()=>clearTimeout(timer));
                source.on('close',()=>clearTimeout(timer));
                return source;
            }
            const stream=new PassThrough();
            if(fault.startsWith('prefix-')){
                // 只读取本例两块合成密文，由客户端决定何时结束读取流。
                open(file,{highWaterMark:fault==='prefix-split'?36:66}).pipe(stream,{end:false});
                stream.on('close',()=>fs.writeFileSync('source-closed',''));
                const gate=setInterval(()=>{
                    if(!fs.existsSync('release-prefix'))return;
                    clearInterval(gate);
                    if(fault==='prefix-error')stream.destroy(Error('synthetic after prefix'));
                    else if(fault==='prefix-close')stream.destroy();
                    else if(fault==='prefix-cancel')stream.end();
                    else stream.end(Buffer.of(1));
                    fs.writeFileSync('prefix-released','');
                },5);
            }
            if(fault==='read') setImmediate(()=>stream.destroy(new Error('synthetic read error')));
            if(fault==='hold'||fault==='after-header') stream.write(Buffer.alloc(1));
            if(fault==='after-header') stream.once('data',()=>setImmediate(()=>stream.destroy(new Error('synthetic late error'))));
            if(fault==='short') stream.end(Buffer.alloc(1));
            if(fault==='empty') stream.end();
            if(fault==='long') stream.end(Buffer.alloc(67));
            if(['near','exact','silent-close'].includes(fault)){
                stream.write(Buffer.alloc(36,1));
                stream.once('data',()=>setImmediate(()=>{
                    if(fault==='silent-close')return stream.destroy();
                    stream.end(Buffer.alloc(fault==='near'?29:30,2));
                }));
            }
            return stream;
        };
    }
    return set.call(this,name,value);
};

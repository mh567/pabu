'use strict';
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {installation}=require('./installation');
const read=name=>require('node:fs').readFileSync(require.resolve('../../public/'+name),'utf8');

async function relay(t,name='demo.txt',fault,downloads=1){
    const env={PABU_TRANSFER_CHUNK_SIZE:'8'};
    if(fault) Object.assign(env,{DOWNLOAD_FAULT:fault,NODE_OPTIONS:'--require="'+require.resolve('./download-fault.cjs')+'"'});
    const site=await installation(t,{env});await site.start();
    const {code}=await (await site.request('/api/file/code',{body:{}})).json();
    const window={};
    vm.runInNewContext(read('app.js').replace('    let app;', '    window.key=Crypto.deriveKey.bind(Crypto); let app;'),
      {window,document:{readyState:'loading',addEventListener(){}},crypto,TextEncoder});
    const key=await window.key(code);
    const created=await site.request('/api/file/init',{body:{code,size:10,storedSize:66,chunkSize:8,chunkBytes:36,name,type:'text/plain',pin:'2468',ttl:5,downloads}});
    assert.equal(created.status,200);
    const uploadHeaders = {'X-Pabu-Upload': (await created.json()).uploadToken};
    for(const [i,text] of ['abcdefgh','ij'].entries()){
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(text));
        const chunk=await fetch(site.base+'/api/file/'+code+'/chunk/'+i,{method:'PUT',headers:{...uploadHeaders,Origin:site.base,'X-Pabu-Request':'1','Content-Type':'application/octet-stream'},body:Buffer.concat([iv,Buffer.from(data)])});
        assert.ok(chunk.ok);
    }
    assert.equal((await site.request('/api/file/'+code+'/finish',{body:{},headers:uploadHeaders})).status,200);
    return {code,site,key};
}
async function grants(t,name,fault,downloads=1){
    const {site,code,key}=await relay(t,name,fault,downloads);
    const path='/api/file/'+code;
    const grant=async()=> (await (await site.request(path+'/access',{body:{pin:'2468'}})).json()).token;
    const first=await grant(),second=await grant();
    assert.ok(first&&second&&first!==second);
    const download=(token,method='GET')=>site.request(path+'/download',{method,headers:{'X-Pabu-Grant':token}});
    return {first,second,download,site,path,key};
}
module.exports={relay,grants};

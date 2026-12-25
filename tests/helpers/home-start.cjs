'use strict';
const fs=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');

// 保留 App.init、render、renderGrid 与 createBookmark；只替换外部依赖与组件导入。
module.exports=async function startHome(mount,source=fs.readFileSync('public/app.js','utf8')){
    const writes=[],messages=[];
    let host=null,expire;
    const appNode={hidden:true,isConnected:true};
    const watchers=new Set();
    class MutationObserver{
        constructor(callback){this.callback=callback;}
        observe(node,options){
            assert.equal(node,appNode);
            assert.deepEqual(Object.keys(options),['childList']);
            assert.equal(options.childList,true);
            watchers.add(this);
        }
        disconnect(){watchers.delete(this);}
    }
    const grid={querySelectorAll:()=>[],replaceChildren(fragment){
        writes.push(fragment.children.flatMap(group=>group.links));
    }};
    const document={
        readyState:'loading',addEventListener(){},
        querySelector(selector){
            if(selector==='#app')return appNode;
            if(selector==='#grid')return grid;
            if(selector==='#loader')return {remove(){}};
            if(selector==='#app > #v3Home'||selector==='#v3Home')return host;
            return null;
        },
        createDocumentFragment(){return {children:[],appendChild(group){this.children.push(group);}};},
        createElement(){
            return {content:{},set innerHTML(value){
                const links=[];
                this.content.firstChild={dataset:{},links,html:value,querySelector:()=>({
                    classList:{add(){}},style:{setProperty(){}},appendChild(item){links.push(item.html);}
                })};
            }};
        }
    };
    const window={addEventListener(){},v3HomeStyle:Promise.resolve(true)};
    const ctx={window,document,MutationObserver,AbortController,requestAnimationFrame(){},moduleUnderTest:{mount:(app,signal)=>mount(app,signal,{
        attach(connected=true,screen=true){
            host={parentNode:appNode,isConnected:connected,remove(){host=null;},shadowRoot:{querySelector:s=>s==='.screen'&&screen?{}:null}};
        },
        detach(){host=null;},expire(){expire();},writes
    })},setTimeout(fn,ms){assert.equal(ms,12000);expire=fn;return 1;},clearTimeout(){},console};
    vm.runInNewContext(source.replace('let app;','globalThis.TestApp=App;let app;')
        .replace(/import\(['"]\/v3\/home\.js['"]\)/,'moduleUnderTest'),ctx);
    const app=Object.assign(Object.create(ctx.TestApp.prototype),{
        v3:true,async boundedSessionProbe(){},async loadLocalNavigation(){},async loadSyncState(){},
        migrateConfig(){},applyTheme(){},bind(){},renderEngines(){},showToast(text){messages.push(text);},
        config:{categories:[{id:'g',name:'分类',bookmarks:[{title:'原书签',url:'https://example.test/'}]}]}
    });
    app.homeSurface={host:grid,isEditing:()=>false,getConfig:()=>app.config};
    await app.init();
    assert.equal(appNode.hidden,false);
    assert.equal(app.deferHomeGrid,false);
    return {app,writes,messages,attached:!!host?.isConnected,watchers,
        loseHome(){
            const removed=host;
            host=null;
            removed.isConnected=false;
            removed.parentNode=null;
            removed.shadowRoot.querySelector=()=>null;
            for(const w of watchers)w.callback([{removedNodes:[removed]}]);
        }
    };
};

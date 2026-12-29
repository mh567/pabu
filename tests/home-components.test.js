'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const read=name=>fs.readFileSync('public/'+name,'utf8');
const index=read('index.html');
test('PAB37 首页与后台样式分流，保留通用对话框',()=>{
    const styles=admin=>{
        const paths=[...index.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m=>m[1]);
        const script=index.match(/<script id="page-controls">([\s\S]*?)<\/script>/);
        if(script)vm.runInNewContext(script[1],{isAdminPage:admin,document:{createElement:()=>({setAttribute(){}}),head:{append:link=>paths.push(link.href)}}});
        return paths;
    };
    assert.ok(!styles(false).includes('admin.css'));
    assert.ok(styles(true).includes('admin.css'));
    assert.ok(styles(false).includes('home-controls.css'));
    const css=read('home-controls.css');
    assert.equal(css.search(/[ \t]+$/m),-1,'生成样式含行尾空白');
    for(const selector of ['.ui-dialog-overlay','.sync-dialog-close','.fav-dialog','.help-content','.toast[data-state=error]','#localCheckpoint','--kb-inset'])assert.ok(css.includes(selector),selector);
    assert.doesNotMatch(css,/\.admin-tabs|\.sync-table|\.sync-invite-row/);
});
test('PAB37 工作线程安装无后台及非首屏模块',async()=>{
    const handlers={},paths=[];
    vm.runInNewContext(read('sw.js'),{URL,Request,Response,self:{location:new URL('https://pabu.test/sw.js'),
        addEventListener:(k,v)=>handlers[k]=v,skipWaiting(){}},
        caches:{match:async()=>undefined,open:async()=>({match:async()=>new Response(read('index.html')),put:async (req,res)=>{
            if(new URL(req.url).pathname==='/index.html'){
                assert.equal(await res.text(),read('index.html'));
                return;
            }
            assert.equal(new URL(req.url).pathname,'/.pabu-shell-integrity');
            assert.equal((await res.json()).cache,'pabu-v820');
        },addAll:async items=>paths.push(...items.map(i=>i.url?new URL(i.url).pathname:i))})}});
    await new Promise(resolve=>handlers.install({waitUntil:resolve}));
    for(const path of ['admin.css','admin.js','liquid-glass.js','bookmark-icons.js','rtc-transfer.js']){
        assert.ok(!paths.includes('/'+path),path);
    }
    assert.ok(paths.includes('/home-controls.css'));
    assert.ok(paths.includes('/wallpaper.js'));
});

function home(){
    const nodes={},document={readyState:'loading',addEventListener(){},querySelector:s=>nodes[s]??=( {dataset:{},setAttribute(){},focus(){}} )};
    const window={NavigationSchema:require('../public/navigation-schema'),addEventListener(){},imports:[]};
    vm.runInNewContext(read('share-code.js'),{window});
    vm.runInNewContext(read('app.js').replace("import('/liquid-glass.js')","(window.imports.push('glass'), Promise.resolve({updateGlass(){}}))").replace('    let app;','    window.App=App; let app;'),
        {window,location:new URL('https://home.test/'),ShareCode:window.ShareCode,document,structuredClone,URL,TextEncoder,crypto,Event,setInterval(){}});
    const app=Object.assign(Object.create(window.App.prototype),{renderGrid(){},renderThemeStyleSelect(){},syncLocalSelects(){}});
    app.config={theme:'auto',showBookmarkIcons:false,searchEngine:'a',searchEngines:['a','b'].map(id=>({id,name:id,url:'https://example.test/?q='})),
        categories:['one','two'].map(id=>({name:id,id,bookmarks:['a','b','c'].map(s=>({id:id+s,title:s,url:'https://example.test/'+s}))}))};
    return {app,document,nodes,window};
}
for(const [group,move,expected] of [['two','stay',['twoa','twob','twoc','oneb']],['one','next',['onea','onec','oneb']],['one','previous',['oneb','onea','onec']]]){
    test('PAB06 书签编辑可选择分类和顺序 '+group+move,async()=>{
        const {app}=home();
        let changes=0,dialog;
        app.showUiDialog=async spec=>{
            dialog=spec;
            return {values:['新标题','https://example.test/b','',group,move],choices:{}};
        };
        await app.editHomeBookmark(0,1,{getConfig:()=>app.config,changed:()=>changes++});
        assert.deepEqual(app.config.categories.find(c=>c.id===group).bookmarks.map(b=>b.id),expected);
        assert.equal(changes,1);
        assert.equal(dialog.fields[3].value,'one');
        assert.deepEqual(Array.from(dialog.fields[3].items,i=>i.value),['one','two']);
        if(group==='two')assert.deepEqual(app.config.categories[0].bookmarks.map(b=>b.id),['onea','onec']);
    });
}
test('PAB06 分类前后移动可用按钮且触屏可操作',()=>{
    assert.ok(read('app.js').includes('data-move-cat='));
    assert.ok(read('styles.css').includes('.grid.is-editing .category-action { min-width: 44px'));
});

function directory(size,showClock=true,preference=null){
    const code=require('esbuild').transformSync(fs.readFileSync('src/directory.ts','utf8'),{loader:'ts',format:'cjs'}).code;
    const module={exports:{}},events={};
    function node(){
        const parts=new Map(),attrs={};
        return {dataset:{},children:[],value:'',hidden:false,
            classList:{contains:()=>false,toggle(){},remove(){}},style:{setProperty(){},removeProperty(){}},
            getAttribute:k=>attrs[k],setAttribute:(k,v)=>attrs[k]=v,removeAttribute(){},
            querySelector(k){if(!parts.has(k))parts.set(k,node());return parts.get(k);},
            querySelectorAll(){return this.children;},append(n){this.children.push(n);},
            replaceChildren(...items){this.children=items;},before(){},closest(){return null;},
            addEventListener(k,fn){events[k]=fn;},dispatchEvent(e){events[e.type]?.(e);},
            focus(){this.focused=true;},click(){this.onclick();},select(){}};
    }
    const document=node(),grid=node(),search=document.querySelector('#searchInput');
    grid.ownerDocument=document;
    document.documentElement=node();document.createElement=node;
    document.documentElement.dataset.showClock=String(showClock);
    const writes=[];
    const localStorage={getItem:key=>key==='pabu.view.hideClock'?preference:null,setItem:(k,v)=>writes.push([k,v])};
    let tools;
    grid.before=v=>tools=v;
    for(let i=0;i<size;i++){
        const section=node(),link=node();
        section.dataset.cat=String(i);
        section.querySelector('h2').textContent='分类'+i;
        Object.assign(link,{title:'item'+i,href:'https://site'+i+'.test'});
        section.querySelector('.bookmarks').append(link);
        grid.append(section);
    }
    vm.runInNewContext(code,{module,AbortController,Event,localStorage,window:{setInterval(){}},MutationObserver:class{observe(){}}});
    module.exports.mountDirectory(grid,()=>()=>{});
    return {grid,tools,search,events,writes,rail:tools.querySelector('nav'),input:q=>{search.value=q;events.input();}};
}
test('PAB10 长分类查找与键盘进入，退出全局搜索后恢复范围和折叠',()=>{
    const {grid,tools,rail,input,search}=directory(12);
    tools.querySelector('.liquid-layout').click();
    const links=i=>grid.children[i].querySelector('.bookmarks');
    grid.children[9].querySelector('h2').children[0].click();
    rail.children[10].click();
    for(const q of ['item2','site2.test','分类2']){
        input(q);
        assert.equal(grid.children[2].hidden,false);
        assert.equal(rail.children[0].getAttribute('aria-pressed'),'true');
        input('');
        assert.equal(grid.children[2].hidden,true);
        assert.equal(links(9).hidden,true);
    }
    input('item0');
    const finder=tools.querySelector('.liquid-find');
    assert.equal(typeof finder.oninput,'function');
    finder.value='分类8';finder.oninput();
    assert.equal(rail.children[1].hidden,true);
    assert.equal(rail.children[9].hidden,false);
    finder.onkeydown({key:'Enter',preventDefault(){}});
    assert.equal(search.value,'');
    assert.equal(rail.children[9].getAttribute('aria-pressed'),'true');
    assert.equal(rail.children[9].focused,true);
    assert.equal(finder.value,'');
    assert.equal(directory(3).tools.querySelector('.liquid-find').hidden,true);
});
test('PAB10 个别分类折叠后仍可执行全部折叠再展开',()=>{
    const {grid,tools}=directory(4);
    tools.querySelector('.liquid-layout').click();
    grid.children[0].querySelector('h2').children[0].click();
    const fold=tools.querySelector('.liquid-fold');
    assert.equal(fold.textContent,'折叠全部');
    fold.click();
    assert.ok(grid.children.every(g=>g.querySelector('.bookmarks').hidden));
    fold.click();
    assert.ok(grid.children.every(g=>!g.querySelector('.bookmarks').hidden));
});

test('PAB11 仅下次选择与默认相同仍有标记，空输入保留，网页搜索消耗一次',()=>{
    const {app,document,window}=home(),opened=[];
    const button=document.querySelector('#engineBtn'),field=document.querySelector('#searchInput');
    button.removeAttribute=()=>{};
    field.dispatchEvent=()=>{};
    window.open=(...args)=>opened.push(args);
    app.temporaryEngineMode=true;
    app.nextSearchEngine='a';
    app.renderEngines();
    assert.equal(button.dataset.temporary,'true');
    field.value=' ';
    app.search();
    assert.equal(app.nextSearchEngine,'a');
    app.nextSearchEngine='b';
    app.config.searchEngines[1].url='https://b.test/?q=';
    field.value='x y';app.search();
    assert.deepEqual(opened,[['https://b.test/?q=x%20y','_blank','noopener']]);
    assert.equal(app.nextSearchEngine,null);
    assert.equal(button.dataset.temporary,'false');
    assert.equal(app.config.searchEngine,'a');
});
test('PAB11 窄屏为 DuckDuckGo 和仅下次保留两行宽度',()=>{
    const css=read('themes.css');
    assert.ok(css.includes('#engineBtn .engine-name { max-width: none;'));
    assert.ok(css.includes('#engineBtn { flex: 0 0 108px;'));
});

test('PAB12 默认引擎须先替换，按钮及委托均保护',()=>{
    const {app,nodes}=home();
    app.setLocalDrawerOpen=()=>{};
    app.renderLocalSettings();
    const editor=nodes['#localEngineEditor'],select=nodes['#localCurrentEngine'];
    const draft=app.localSettingsDraft;
    const remove=i=>editor.onclick({target:{dataset:{action:'delete'},closest:()=>({dataset:{index:String(i)}})}});
    const first=editor.innerHTML.split('data-action="delete"')[1].split('>')[0];
    assert.match(first,/disabled/);
    remove(0);
    assert.equal(draft.searchEngines.length,2);
    const buttons=[{},{}];
    editor.children=buttons.map(b=>({querySelector:s=>s.includes('delete')?b:{}}));
    select.value='b';select.onchange();
    assert.deepEqual(buttons.map(b=>b.disabled),[false,true]);
    remove(0);remove(0);
    assert.deepEqual(draft.searchEngines.map(e=>e.id),['b']);
    assert.equal(app.config.searchEngine,'a');
});
test('PAB12 仅末尾单个 {q} 在保存候选中还原前缀，保留编辑输入',()=>{
    const {app,window}=home();
    app.localSettingsDraft=structuredClone(app.config);
    const engine=app.localSettingsDraft.searchEngines[0],prefix=engine.url;
    engine.url=prefix+'{q}';
    const candidate=app.localNavigationCandidate();
    assert.equal(candidate.searchEngines[0].url,prefix);
    assert.equal(engine.url,prefix+'{q}');
    window.NavigationSchema.validate(candidate);
    for(const url of [prefix+'{q}&more=1',prefix+'{q}{q}',prefix+'{x}']){
        engine.url=url;
        assert.throws(()=>window.NavigationSchema.validate(app.localNavigationCandidate()),/前缀/);
    }
});

test('导入损坏的 JSON 不在提示中回显文件片段，原导航不变',async()=>{
    const {app}=home();
    const saved=structuredClone(app.config);
    const notices=[];
    app.showToast=(message,state)=>notices.push([message,state]);
    await app.importLocalNavigation({name:'broken.json',size:18,text:async()=>'private-sample'});
    assert.equal(notices.length,1);
    assert.equal(notices[0][1],'error');
    assert.match(notices[0][0],/导入失败.*JSON/);
    assert.doesNotMatch(notices[0][0],/private-sample/);
    assert.deepEqual(app.config,saved);
});

for(const shadow of [false,true])test('PAB13 帮助按需加载 200 项，普通点击只提示，关闭归还焦点 shadow='+shadow,()=>{
    const {app,document}=home();
    const before=structuredClone(app.config),parts={};
    let markup,sample,returned=false,prevented=false;
    const overlay={querySelector:s=>parts[s]??={focus(){}},remove(){this.removed=true;}};
    document.body={append(){}};
    document.createElement=()=>({set innerHTML(v){markup=v;},content:{firstChild:overlay}});
    const triggerButton={isConnected:true,focus(options){returned=options?.preventScroll;}};
    document.activeElement=shadow?{isConnected:true,shadowRoot:{activeElement:triggerButton},focus(){}}:triggerButton;
    app.renderGrid=surface=>sample=surface;
    app.showHelp();
    assert.match(markup,/加载 200 项/);
    assert.match(markup,/仅下次/);
    assert.equal(sample,undefined);
    assert.match(markup,/无需注册[\s\S]*书签和分类会自动同步/);
    assert.match(markup,/分类和书签自动保存到本机.*保存配置/);
    const trigger=overlay.querySelector('[data-sample]');
    trigger.querySelector=overlay.querySelector;
    trigger.open=true;trigger.ontoggle();
    assert.equal(sample.preview,true);
    assert.equal(sample.getConfig().showBookmarkIcons,false);
    const links=sample.getConfig().categories.flatMap(c=>c.bookmarks);
    assert.equal(links.length,200);
    assert.equal(new Set(links.map(l=>l.url)).size,200);
    const click=mods=>sample.host.onclick({button:0,target:{closest:()=>({href:links[0].url})},preventDefault(){prevented=true;},...mods});
    click({ctrlKey:true});
    assert.equal(prevented,false);
    click({});
    assert.equal(prevented,true);
    assert.ok(overlay.querySelector('[role="status"]').textContent.includes(links[0].url));
    overlay.onkeydown({key:'Escape',preventDefault(){},stopPropagation(){}});
    assert.ok(returned && overlay.removed);
    assert.deepEqual(app.config,before);
});
test('PAB13 正式书签保留原生目标与修饰键行为',()=>{
    const {app,document}=home();
    document.createElement=()=>({set innerHTML(value){this.content={firstChild:value};}});
    const link=app.createBookmark(app.config.categories[0].bookmarks[0],0,0,{isEditing:()=>false,getConfig:()=>app.config});
    assert.match(link,/<a .*href="https:\/\/example.test\/a" target="_blank" rel="noopener"/);
    assert.doesNotMatch(link,/onclick|data-bm=/);
});

test('PAB13scroll 长样本限定在帮助内滚动，关闭按钮保持可达',()=>{
    const css=read('styles.css');
    assert.match(css.match(/\.help-content\s*\{[^}]*\}/)?.[0]||'',/overflow-y:\s*auto/);
    assert.ok(css.includes('.help-close { position: sticky;'));
});

test('PAB07 自定义图标预览只用本机首字母，正式链接按开关加载',async()=>{
    const {app,document}=home();
    document.createElement=()=>({set innerHTML(value){this.content={firstChild:value};}});
    const bm={...app.config.categories[0].bookmarks[0],iconUrl:'https://assets.test/favicon.svg'};
    let requests=0;
    app.ensureBookmarkIcons=async()=>requests++;
    const card=(preview,showIcons)=>app.createBookmark(bm,0,0,{isEditing:()=>false,preview,showIcons});
    const sample=card(true,true);
    assert.equal(requests,0);
    assert.doesNotMatch(sample,/assets.test|<img/);
    assert.match(sample,/>A<\/span>/);
    assert.doesNotMatch(card(false,false),/<img/);
    assert.equal(requests,0);
    assert.match(card(false,true),/data-icon-mode="custom"/);
    assert.equal(requests,1);
});
test('PAB07 导出保留图标，清空后恢复自动发现',async()=>{
    const {app}=home();
    const edit=icon=>app.editHomeBookmark(0,0,{getConfig:()=>app.config,changed(){}});
    for(const icon of ['https://assets.test/a.svg','']){
        app.showUiDialog=async()=>({values:['a','https://example.test/a',icon,'one','stay'],choices:{}});
        await edit(icon);
        const saved=app.localNavigationCandidate().categories[0].bookmarks[0];
        assert.equal(saved.iconUrl,icon||undefined);
    }
    assert.ok(app.bookmarkFieldError(['a','https://example.test','javascript:1']));
});

test('PAB08 关闭图标后编辑书签，旧刷新选择不得触发图标请求',async()=>{
    const {app}=home();
    let loads=0,options;
    app.showUiDialog=async spec=>{
        options=spec.options;
        return {values:['a','https://example.test/a','','one','stay'],choices:{refreshIcon:true}};
    };
    app.ensureBookmarkIcons=async()=>loads++;
    app.refreshBookmarkIcon=async()=>{loads++;};
    app.showToast=()=>{};
    const surface={getConfig:()=>app.config,changed(){}};
    await app.editHomeBookmark(0,0,surface);
    assert.equal(loads,0);
    assert.equal(options.length,0);
    app.config.showBookmarkIcons=true;
    await app.editHomeBookmark(0,0,surface);
    assert.equal(options[0].name,'refreshIcon');
    assert.equal(loads,2);
});

test('PAB09 经典明暗、旧石墨和棱镜零玻璃导入，液态只导入一次',()=>{
    const {app,document,window}=home();
    const root=document.documentElement={dataset:{},removeAttribute(){this.theme='auto';},setAttribute(k,v){this.theme=v;}};
    document.querySelectorAll=()=>[];
    app.renderHomeThemeSwitcher=()=>{};
    for(const mode of ['auto','light','dark']){
        app.config.themeStyle='classic';
        app.config.theme=mode;
        app.applyTheme();
        assert.equal(root.theme,mode);
    }
    app.config.themeStyle='graphite';
    window.NavigationSchema.normalizeLegacy(app.config);
    app.applyTheme();
    assert.equal(root.dataset.themeStyle,'classic');
    assert.equal(root.theme,'dark');
    assert.equal(window.imports.length,0);
    app.config.themeStyle='liquid';
    app.applyTheme();app.applyTheme();
    assert.equal(root.theme,'dark');
    app.config.theme='auto';
    app.applyTheme();
    assert.equal(root.theme,'auto');
    assert.equal(window.imports.length,1);
});
test('PAB09 全主题首页斜杠聚焦，保留输入框及弹层键盘操作',()=>{
    const {app,document}=home();
    const input=document.querySelector('#searchInput');
    let focused=0,blocked=false;
    Object.assign(input,{addEventListener(){},focus(){focused++;},select(){}});
    for(const method of ['bindLocalNavigation','bindSyncDialog','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries'])app[method]=()=>{};
    app.bind();
    document.querySelector=()=>blocked?{}:null;
    const press=editing=>document.onkeydown({key:'/',preventDefault(){},target:{closest:()=>editing}});
    press(false);
    assert.equal(focused,1);
    press(true);blocked=true;press(false);
    assert.equal(focused,1);
});

test('H02 关闭显示后迟到刷新零提示',async()=>{
    const {app}=home(),gate=Promise.withResolvers(),messages=[];
    app.config.showBookmarkIcons=true;
    app.showUiDialog=async()=>({values:['a','https://example.test/a','','one','stay'],choices:{refreshIcon:true}});
    app.ensureBookmarkIcons=async()=>{};
    app.refreshBookmarkIcon=()=>gate.promise;
    app.showToast=m=>messages.push(m);
    const job=app.editHomeBookmark(0,0,{getConfig:()=>app.config,changed(){}});
    await new Promise(setImmediate);
    app.config.showBookmarkIcons=false;
    gate.resolve('');
    await job;
    assert.deepEqual(messages,[]);
});

for(const change of ['sort','move','delete','render'])test('H03 迟到失败保持当前卡片 '+change,async()=>{
    const {app}=home(),gate=Promise.withResolvers(),messages=[];
    app.config.showBookmarkIcons=true;
    const card={dataset:{cat:'1',bm:'3'},href:'other',title:'other',querySelector:()=>({setAttribute(){}})};
    const surface={getConfig:()=>app.config,changed(){},host:{querySelectorAll:()=>[card]}};
    app.showUiDialog=async()=>({values:['a','https://example.test/a','','two','stay'],choices:{refreshIcon:true}});
    app.ensureBookmarkIcons=async()=>{};
    app.refreshBookmarkIcon=()=>gate.promise;
    app.showToast=m=>messages.push(m);
    const job=app.editHomeBookmark(0,0,surface);
    await new Promise(setImmediate);
    const [first,last]=app.config.categories;
    const bm=last.bookmarks.pop();
    assert.equal(bm.id,'onea');
    if(change==='sort')last.bookmarks.unshift(bm);
    if(change==='move')first.bookmarks.push(bm);
    if(change==='render')app.config=structuredClone(app.config);
    gate.resolve('失败');
    await job;
    assert.equal(card.href,'other');
    assert.equal(card.title,'other');
    assert.deepEqual(messages,[]);
});

function bindHomeSearch(app,document,nodes,search){
    nodes['#searchInput']=search;
    for(const name of ['bindLocalNavigation','bindSyncDialog','syncEditEntries','bindPointerEffects','bindKeyboardViewport','bindBookmarkPress','bindGridEdit','syncFooterEntries','togglePasteMode','autoGrowPasteInput'])app[name]=()=>{};
    app.bind();
    document.querySelector('#engineDropdown').hidden=document.querySelector('#modal').hidden=true;
}

for(const code of ['123456','123 456','12345','cat-123','https://home.test/f/cat-123','https://home.test/p/'+'a'.repeat(26)+'#123456']){
    test('H04 输入粘贴和 Esc 共享取件状态 '+code,()=>{
        const {app,document,nodes,window}=home(),{rail,tools,search,events,grid}=directory(10);
        bindHomeSearch(app,document,nodes,search);
        app.nextSearchEngine='b';
        tools.querySelector('.liquid-layout').click();
        grid.children[2].querySelector('h2').children[0].click();
        rail.children[3].click();
        const selected=()=>rail.children[3].getAttribute('aria-pressed');
        const type=value=>{search.value=value;search.oninput({target:search});events.input();};
        type(code);
        assert.equal(nodes['.search-btn'].textContent,'取件');
        assert.equal(selected(),'true');
        const esc={key:'Escape',target:search,preventDefault(){this.defaultPrevented=true;}};
        document.onkeydown(esc);
        events.keydown(esc);
        assert.equal(search.value,code);
        assert.equal(nodes['.search-btn'].textContent,'搜索');
        assert.equal(selected(),'false');
        type('item1');
        events.paste({clipboardData:{getData:()=>code},preventDefault(){}});
        assert.equal(selected(),'true');
        assert.equal(grid.children[2].querySelector('.bookmarks').hidden,true);
        type('item1');
        search.value='> item1';app.handleSearchInput(search);
        app.exitPasteMode();
        assert.equal(selected(),'true');
        assert.equal(app.nextSearchEngine,'b');

        const searches=[],pickups=[];
        window.open=target=>searches.push(target);
        app.renderEngines=()=>{};
        app.openPickup=pickup=>pickups.push(pickup);
        app.openShareWorkspace=(tab,pickup)=>pickups.push(pickup);
        const enter=()=>events.keydown({key:'Enter',target:search,preventDefault(){}});
        type(code);
        document.onkeydown({key:'Escape',target:search,preventDefault(){}});
        enter();
        assert.equal(searches.length,1);
        assert.equal(search.value,'');
        assert.equal(app.nextSearchEngine,null);
        app.nextSearchEngine='b';
        for(let i=1;i<=code.length;i++)type(code.slice(0,i));
        assert.equal(nodes['.search-btn'].textContent,'取件');
        assert.equal(selected(),'true');
        assert.equal(grid.children[2].querySelector('.bookmarks').hidden,true);
        enter();
        assert.equal(searches.length,1);
        assert.equal(pickups.length,1);
        assert.equal(pickups[0].key,app.parsePickup(code).key);
        assert.equal(app.nextSearchEngine,'b');
    });
}

test('H05 连续移动后焦点跟随原分类，末位回到编辑按钮',()=>{
    const {app}=home(),listeners={},focused=[];
    app.config.categories.push({id:'three',bookmarks:[]});
    const host={
        addEventListener(name,fn){(listeners[name]??=[]).push(fn);},
        querySelector(selector){
            const index=Number(selector.match(/"(\d+)"/)[1]);
            return {querySelector:key=>key.includes(':enabled')&&index===2?null:{
                focus:()=>focused.push([app.config.categories[index].id,key])}};
        }
    };
    app.bindTouchGridDrag=()=>{};
    app.bindGridEdit({host,getConfig:()=>app.config,isEditing:()=>true,changed(){}});
    for(const index of [0,1]){
        const button={dataset:{moveCat:'1'},closest:q=>q==='.category'?{dataset:{cat:String(index)}}:q==='[data-move-cat]'?button:null};
        for(const fn of listeners.click)fn({target:button});
    }
    assert.deepEqual(app.config.categories.map(c=>c.id),['two','three','one']);
    assert.deepEqual(focused,[['one','[data-move-cat="1"]:enabled'],['one','.category-edit']]);
});

test('H02 正式网格重绘只中止所属页面的手动刷新',()=>{
    const {app,document}=home(),first=new AbortController(),second=new AbortController();
    const host={querySelectorAll:()=>[],replaceChildren(){}};
    const surface={host,isEditing:()=>false,getConfig:()=>app.config};
    document.createDocumentFragment=()=>({});
    app.config.categories=[];
    delete app.renderGrid;
    app.cancelManualBookmarkIcons=require('../public/bookmark-icons').cancelManualBookmarkIcons;
    app.manualBookmarkIcons=new Map([[first,surface],[second,{}]]);
    app.config.showBookmarkIcons=true;
    app.renderGrid(surface);
    assert.equal(first.signal.aborted,false);
    app.config.showBookmarkIcons=false;
    app.renderGrid(surface);
    assert.equal(first.signal.aborted,true);
    assert.equal(second.signal.aborted,false);
});

for(const [show,local,visible] of [[false,null,false],[false,'0',true],[true,'1',false],[true,null,true]]){
    test('站点行为 时钟优先设备选择 '+show+' '+local,()=>{
        const {tools,writes}=directory(1,show,local);
        const toggle=tools.querySelector('.liquid-time-toggle');
        assert.equal(toggle.textContent,visible?'隐藏时钟':'显示时钟');
        assert.deepEqual(writes,[]);
        toggle.onclick();
        assert.deepEqual(writes,[['pabu.view.hideClock',visible?'1':'0']]);
    });
}
test('站点行为 访客关闭编辑入口保留已有内容、同步用户及正在编辑的草稿',async()=>{
    const {app,nodes}=home();
    app.guestEditing=false;
    app.renderHomeThemeSwitcher=app.renderLocalSettings=app.syncEditLayoutUI=()=>{};
    const before=structuredClone(app.config);
    app.syncEditEntries();
    assert.equal(nodes['#layoutBtn'].hidden,true);
    await app.toggleEditLayout();
    assert.ok(!app.editLayout);
    assert.deepEqual(app.config,before);
    app.syncConnection={spaceId:'synthetic'};
    app.syncEditEntries();
    assert.equal(nodes['#layoutBtn'].hidden,false);
    await app.toggleEditLayout();
    assert.equal(app.editLayout,true);
    app.syncConnection=null;
    app.syncEditEntries();
    assert.equal(nodes['#localDoneBtn'].hidden,false);
    assert.equal(nodes['#localCancelBtn'].hidden,false);
    assert.deepEqual(app.config,before);
});
test('站点行为 首页样式读取开关，旧版缺件和超时回退，后台跳过',async()=>{
    const script=read('index.html').match(/<script id="site-defaults">([\s\S]*?)<\/script>/);
    assert.ok(script);
    for(const mode of ['load','missing','late','admin']){
        let timeout,link;
        const window={},document={documentElement:{dataset:{}},head:{append:n=>link=n},createElement:()=>({})};
        vm.runInNewContext(script[1],{window,document,isAdminPage:mode==='admin',
            getComputedStyle:()=>({getPropertyValue:()=> '0'}),setTimeout:fn=>{timeout=fn;},clearTimeout(){}});
        if(mode==='admin'){assert.equal(link,undefined);continue;}
        assert.equal(link.href,'/site-defaults.css');
        if(mode==='load')link.onload();
        if(mode==='missing')link.onerror();
        if(mode==='late'){timeout();link.onload();}
        assert.deepEqual(structuredClone(await window.__pabuSiteDefaults),{guestEditing:mode!=='load',showClock:mode!=='load'});
    }
});

for(const action of ['reorder','removed','replace','unchanged']){
    test('H60 删除确认期间保持原书签归属 '+action,async()=>{
        const {app}=home();
        let confirm,writes=0;
        app.confirmAction=()=>new Promise(resolve=>confirm=resolve);
        const surface={host:{},getConfig:()=>app.config,changed(){writes++;}};
        const request=app.deleteHomeBookmark(0,0,surface);
        const list=app.config.categories[0].bookmarks;
        if(action==='reorder')list.reverse();
        if(action==='removed')list.shift();
        if(action==='replace')app.config=structuredClone(app.config);
        const expected=structuredClone(app.config);
        if(action==='unchanged')expected.categories[0].bookmarks.shift();
        confirm(true);
        await request;
        assert.deepEqual(app.config,expected);
        assert.equal(writes,Number(action==='unchanged'));
    });
}

test('H60 常规入口按主题和开关加载同批模块',async()=>{
    const requests=[],window={NavigationSchema:require('../public/navigation-schema'),LocalNavigation:{version:2},ShareCode:{},addEventListener(){}};
    const document={currentScript:{hasAttribute:()=>false,src:'https://pabu.test/app.js?v=54-compat'},readyState:'loading',
        documentElement:{dataset:{},setAttribute(){}},querySelectorAll:()=>[],querySelector:()=>null,
        addEventListener(){},createElement:()=>({}),head:{appendChild:n=>{requests.push(n.src);n.onload();}}};
    vm.runInNewContext(read('app.js').replaceAll('import(','mockImport(').replace('    let app;','    window.App=App; let app;'),
        {window,document,URL,TextEncoder,crypto,Event,setInterval(){},mockImport:async path=>{requests.push(path);return {updateGlass(){}};}});
    const app=Object.assign(Object.create(window.App.prototype),{config:{themeStyle:'classic'},resolveTheme:()=> 'dark',renderHomeThemeSwitcher(){}});
    app.applyTheme();
    app.config.themeStyle='prism';
    app.applyTheme();
    assert.deepEqual(requests,[]);
    await app.ensureBookmarkIcons();
    assert.deepEqual(requests,['bookmark-icons.js?v=54-compat']);
    app.config.themeStyle='liquid';
    app.applyTheme();
    assert.deepEqual(requests,['bookmark-icons.js?v=54-compat','/liquid-glass.js?v=54-compat']);
});

for (const mode of ['无修改','放弃设置','继续编辑']) for (const code of ['123456','https://home.test/f/cat-123']) {
    test('H73-01 编辑 Esc 只处理一层 '+mode+' '+code,async()=>{
        const {app,document,nodes,window}=home(), {search,events}=directory(2);
        const keys=[], searches=[], pickups=[];
        const query=document.querySelector;
        document.querySelector=s=>s==='.ui-dialog-overlay'?null:query(s);
        document.addEventListener=(type,fn)=>{if(type==='keydown')keys.push(fn);};
        nodes['#grid']={querySelectorAll:()=>[]};
        for(const name of ['syncEditLayoutUI','setLocalStatus','refreshLocalNavigation','renderEngines']) app[name]=()=>{};
        window.open=url=>searches.push(url);
        app.openPickup=p=>pickups.push(p);
        app.openShareWorkspace=(tab,p)=>pickups.push(p);
        bindHomeSearch(app,document,nodes,search);
        app.nextSearchEngine='b';
        search.value=code;
        search.oninput({target:search});
        app.editLayout=true;
        app.localSettingsDraft=mode==='无修改'?null:{name:'合成草稿'};
        app.localSettingsChanged=()=>!!app.localSettingsDraft;
        let confirms=0;
        app.confirmAction=async()=>{confirms++;return mode==='放弃设置';};
        const esc={key:'Escape',target:search,preventDefault(){this.defaultPrevented=true;}};
        let cancelling;
        const cancel=app.cancelEditSession.bind(app);
        app.cancelEditSession=()=>cancelling=cancel();
        for(const fn of [...keys,document.onkeydown])fn(esc);
        await cancelling;
        assert.equal(esc.defaultPrevented,true);
        assert.equal(confirms,Number(mode!=='无修改'));
        assert.equal(app.editLayout,mode==='继续编辑');
        assert.equal(!!app.localSettingsDraft,mode==='继续编辑');
        events.keydown({key:'Enter',target:search,preventDefault(){}});
        assert.deepEqual(searches,[]);
        assert.equal(pickups.length,1);
        assert.equal(pickups[0].key,app.parsePickup(code).key);
        assert.equal(app.nextSearchEngine,'b');
    });
}

for(const action of ['换位','替换','已删除','只剩目标','原位']){
    test('H73 分类删除确认归属 '+action,async()=>{
        const {app}=home(), gate=Promise.withResolvers();
        let saves=0;
        app.confirmAction=()=>gate.promise;
        const surface={getConfig:()=>app.config,changed:()=>saves++};
        const job=app.deleteHomeCategory(0,surface);
        if(action==='换位')app.config.categories.reverse();
        if(action==='替换')app.config=structuredClone(app.config);
        if(action==='已删除')app.config.categories.shift();
        if(action==='只剩目标')app.config.categories.pop();
        const expected=structuredClone(app.config);
        if(action==='原位')expected.categories.shift();
        gate.resolve(true);
        await job;
        assert.deepEqual(app.config,expected);
        assert.equal(saves,Number(action==='原位'));
    });
}

for(const basic of [true,false])test('H73 基础模式图标清缓存入口 basic='+basic,async()=>{
    const {app,nodes,window}=home();
    window.__pabuBasicHome=basic;
    app.setLocalDrawerOpen=()=>{};
    let loads=0,clears=0;
    app.ensureBookmarkIcons=async()=>{loads++;};
    app.clearBookmarkIconCache=()=>{clears++;};
    app.config.showBookmarkIcons=true;
    app.renderLocalSettings();
    const control=nodes['#localClearIconCacheBtn'];
    assert.equal(!!control.hidden,basic);
    await control.onclick?.();
    assert.deepEqual([loads,clears],basic?[0,0]:[1,1]);
    assert.equal(app.localSettingsDraft.showBookmarkIcons,true);
    assert.equal(app.config.showBookmarkIcons,true);
});

test('PAB05 目录和折叠只写布局偏好，独立于普通配置',()=>{
    const {tools,writes}=directory(3);
    for(const selector of ['.liquid-layout','.liquid-fold','.liquid-fold','.liquid-layout'])
        tools.querySelector(selector).click();
    assert.deepEqual(writes,[['pabu.view.directory','1'],['pabu.view.directory','0']]);
});

test('PAB37P3 静态玻璃保留目录和原表单，构建不挂载动态折射',()=>{
    const bundle=read('liquid-glass.js');
    assert.ok(bundle.includes('liquid-directory-tools'));
    assert.ok(bundle.includes('captionShareFile'));
    assert.equal(/webgl2|WebGL2RenderingContext|liquid-submit/.test(bundle),false);
    assert.match(index,/<button[^>]*type="submit"[^>]*class="search-btn"/);
    assert.match(read('themes.css'),/backdrop-filter: blur/);
});

test('双版本引擎菜单只在新版提供临时选择和管理入口',()=>{
    for(const classic of [true,false]){
        const {app,document}=home();
        app.classic=classic;
        document.querySelector('#engineBtn').removeAttribute=()=>{};
        app.renderEngines();
        const markup=document.querySelector('#engineDropdown').innerHTML;
        assert.equal(markup.includes('role="option"'),classic);
        assert.equal(markup.includes('role="switch"'),!classic);
        assert.equal(markup.includes('data-manage-engines'),!classic);
    }
});

test('新版分类调整进入保存候选和离页保护，旧版仍以已落盘分类为准',()=>{
    for (const v3 of [false,true]) {
        const {app}=home();
        app.v3=v3;
        app.editLayout=true;
        app.localSettingsDraft=structuredClone(app.config);
        const key=app.localDraftKey();
        assert.equal(app.localSettingsChanged(),false);
        app.localSettingsDraft.categories[0].bookmarks.reverse();
        assert.equal(app.localSettingsChanged(),v3);
        assert.equal(app.localDraftKey()!==key,v3);
        const candidate=app.localNavigationCandidate();
        assert.equal(candidate.categories[0].bookmarks[0].id,v3?'onec':'onea');
        assert.equal(app.config.categories[0].bookmarks[0].id,'onea');
        app.localSettingsDraft=null;
        assert.equal(app.localNavigationCandidate().categories[0].bookmarks[0].id,'onea');
    }
});

test('新版修改书签使用已有字段校验并仅改动本机草稿',async()=>{
    const {app}=home();
    app.v3=app.editLayout=true;
    const draft=app.localSettingsDraft=structuredClone(app.config);
    const surface=app.homeSurface={getConfig:()=>draft,changed(){}};
    await app.editHomeBookmark(0,0,surface,['无效','file:///local','','two']);
    assert.equal(app.localSettingsChanged(),false);
    await app.editHomeBookmark(0,0,surface,['新标题','https://example.test/new','','two']);
    assert.equal(draft.categories[1].bookmarks.at(-1).title,'新标题');
    assert.equal(app.config.categories[0].bookmarks[0].title,'a');
    assert.equal(app.localSettingsChanged(),true);
});

function editingHome(){
    const {app}=home();
    app.v3=app.editLayout=true;
    app.localSettingsDraft=structuredClone(app.config);
    app.homeSurface={getConfig:()=>app.localSettingsDraft,changed(){}};
    return app;
}

test('新版分类校验、保留已有书签、仅删除空分类且不写已保存配置',()=>{
    const app=editingHome(), draft=app.localSettingsDraft;
    for(const name of [' ',' 全部 ',' one '])assert.throws(()=>app.changeDraftCategory(draft,null,name),/分类/);
    assert.throws(()=>app.changeDraftCategory(draft,'one',null),/书签/);
    app.changeDraftCategory(draft,'one',' 新名称 ');
    assert.equal(draft.categories[0].name,'新名称');
    assert.equal(draft.categories[0].bookmarks.length,3);
    app.changeDraftCategory(draft,null,'空');
    app.changeDraftCategory(draft,draft.categories[2].id,null);
    assert.equal(draft.categories.length,2);
    assert.equal(app.config.categories[0].name,'one');
    assert.throws(()=>app.changeDraftCategory(structuredClone(draft),null,'过期'),/草稿/);
});

test('新版添加书签在指定分类落位，错误不污染草稿',()=>{
    const app=editingHome(), draft=app.localSettingsDraft;
    for(const url of ['bad','https://user@example.test/'])assert.throws(()=>app.addDraftBookmark(draft,['标题',url,'','two']));
    assert.throws(()=>app.addDraftBookmark(draft,['标题','https://example.test/','','gone']),/分类/);
    const id=app.addDraftBookmark(draft,['标题','https://example.test/','https://example.test/i','two']);
    assert.equal(draft.categories[1].bookmarks.length,4);
    assert.equal(draft.categories[1].bookmarks[3].id,id);
    assert.equal(app.config.categories[1].bookmarks.length,3);
});

test('新版修改书签支持移动后刷新图标',async()=>{
    const app=editingHome();
    app.localSettingsDraft.showBookmarkIcons=true;
    let refreshed;
    app.ensureBookmarkIcons=async()=>{};
    app.refreshBookmarkIcon=async bm=>{refreshed=bm.id;return null};
    await app.editHomeBookmark(0,0,app.homeSurface,['标题','https://example.test/','','two'],true);
    assert.equal(refreshed,'onea');
    assert.equal(app.localSettingsDraft.categories[1].bookmarks.at(-1).id,refreshed);
});

test('新版外观仅更新编辑草稿，沿用主题契约并拒绝无效选项',()=>{
    const app=editingHome();
    const draft=app.localSettingsDraft;
    app.changeDraftAppearance(draft,'classic','dark');
    assert.equal(app.localNavigationCandidate().theme,'dark');
    assert.equal(app.localNavigationCandidate().themeStyle,'classic');
    assert.equal(app.config.theme,'auto');
    assert.throws(()=>app.changeDraftAppearance(draft,'invalid','light'));
    assert.equal(draft.theme,'dark');
    app.localSettingsSaving=true;
    assert.throws(()=>app.changeDraftAppearance(draft,'prism','auto'));
    assert.equal(draft.themeStyle,'classic');
});

test('新版设备管理区分本机撤销和全设备重连，旧版保持原入口',()=>{
    const {app}=home(),body={};
    app.syncDialogEl={querySelector:id=>id==='#syncDialogBody'?body:null};
    app.syncConnection={spaceId:'synthetic'};
    app.syncState='connected';
    app.pendingNeedsReview=()=>false;
    app.esc=s=>s;
    for(const v3 of [false,true]){
        app.v3=v3;
        app.renderSyncDialog();
        assert.equal(body.innerHTML.includes('设备管理'),v3);
        assert.equal(body.innerHTML.includes('id="syncRevokeCurrent"'),v3);
        assert.match(body.innerHTML,/id="syncStop"/);
        assert.match(body.innerHTML,/id="syncResetDevices"/);
    }
    app.syncStatus='synced';
    app.syncBusy=true;
    app.renderSyncDialog();
    assert.match(body.innerHTML,/data-mark="busy">同步中/);
    app.syncBusy=false;
    app.renderSyncDialog();
    assert.match(body.innerHTML,/data-mark="done">上次同步成功/);
    app.syncStatus='conflict';
    app.syncConflict={local:{config:app.config},cloud:{config:app.config}};
    app.renderSyncDialog();
    assert.match(body.innerHTML,/class="sync-compare"/);
    assert.equal((body.innerHTML.match(/data-sync-side=/g)||[]).length,4);
    app.syncState='confirm_stop';
    app.revokeCurrent=true;
    app.renderSyncDialog();
    assert.match(body.innerHTML,/确认撤销本设备/);
    assert.doesNotMatch(body.innerHTML,/syncResetConfirm/);
});

test('V3 图标观察可见容器并在卸载时解绑，图片初始隐藏也能进入队列',async()=>{
    const source=fs.readFileSync('src/v3/home.tsx','utf8');
    const {transformSync}=require('esbuild');
    const logo=source.slice(source.indexOf('function measureMark('),source.indexOf('function Brand('));
    const img=Object.assign(new EventTarget(),{isConnected:true,dataset:{iconMode:'auto',bookmarkUrl:'https://example.invalid'}});
    const observed=[],released=[];
    let dispose;
    const ctx={React:{createElement:(tag,props)=>props},URL,
        useRef:()=>({current:{replaceChildren(){}}}),useEffect:f=>{dispose=f()}};
    vm.runInNewContext(transformSync(logo,{loader:'tsx'}).code,ctx);
    const props=ctx.Logo({app:{
        createBookmark:()=>({querySelector:()=>img}),ensureBookmarkIcons:async()=>{},
        bookmarkIconIsPrivate:()=>false,
        bookmarkIconObserver:{observe:el=>observed.push(el),unobserve:el=>released.push(el)}
    },site:{}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(observed,[props.ref.current]);
    assert.match(props.className,/\bbookmark\b/);
    dispose();
    assert.deepEqual(released,observed);
});

test('V3 分类只补足遮挡距离，长列表保持原位，短列表限制在吸顶所需空间',async()=>{
    const {railPosition}=await import('../src/v3/rail.mjs');
    const before={top:0,y:1600,left:120};
    const area={width:200,origin:320,maxY:2500};
    const current={start:125,end:190};
    assert.deepEqual(railPosition(before,area,current),{left:120,y:1600,reserve:320});
    assert.equal(railPosition(before,area,{start:100,end:148}).left,100);
    assert.equal(railPosition(before,area,{start:300,end:334}).left,134);
    assert.equal(railPosition(before,area,{start:20,end:440}).left,120);
    assert.equal(railPosition(before,{...area,maxY:600},current).y,600);
    assert.equal(railPosition(before,{...area,maxY:0},current).y,320);
    assert.deepEqual(railPosition(before,{...area,origin:375.0625,maxY:0},current),{left:120,y:376,reserve:376});
    assert.equal(railPosition({...before,top:56,y:264},{...area,origin:300,maxY:0},current).y,244);
});

const homeSource=fs.readFileSync('src/v3/home.tsx','utf8');
function homeFunction(start,end,context){
    const source=homeSource.slice(homeSource.indexOf('function '+start+'('),homeSource.indexOf(end,homeSource.indexOf('function '+start+'(')));
    return vm.runInNewContext('('+source.trim()+')',context);
}

test('同批连续按分类时受控组件按已提交值去重，末次选择和坐标都生效',()=>{
    const pendingRail={},positions=[];
    let committed='A',queued='A';
    function commit(){
        committed=queued;
        if(pendingRail.current)positions.push(pendingRail.current.y);
        pendingRail.current=null;
    }
    const change=homeFunction('switchGroup','function pickEngine',{
        active:committed,searchText:{current:''},panel:'',pendingRail,keyPosition:{current:null},
        railSnapshot:()=>({y:320}),filter:value=>queued=value,show(){},
        flushSync:fn=>{fn();commit();}
    });
    for(const id of ['B','A','B','C','A']){
        if(id!==committed)change(id);
    }
    commit();
    assert.equal(committed,'A');
    assert.deepEqual(positions,[320,320,320,320,320]);
});

test('编辑态短分类保留吸顶高度，回顶或低高度撤销',()=>{
    const run=homeSource.slice(homeSource.indexOf('let sticky=false, distance='),homeSource.indexOf('function syncHorizontal()'));
    for(const [scrollY,position,removed,minHeight='1000px'] of [[88,'sticky',false],[0,'sticky',true],[88,'relative',true],[0,'sticky',false,'']]){
        let cleared=false;
        let reads=0;
        const screen={style:{minHeight,removeProperty(name){assert.equal(name,'min-height');cleared=true;}}};
        const rail={getBoundingClientRect(){reads++;return {top:0};},
            classList:{toggle(){},contains:()=>position==='sticky'},style:{setProperty(){}}};
        const state={window:{scrollY},clippedRail:{current:null},railMotion:{current:null},railTop:{},
            rail,screen,hero:rail,clock:null,slot:null,frame:0,last:-1,reduced:{matches:true},getComputedStyle:()=>({position})};
        vm.runInNewContext(run+'\nupdate()',state);
        assert.equal(cleared,removed);
        if(position==='sticky'&&scrollY){
            state.window.scrollY+=40;
            state.update();
            assert.equal(reads,1,'吸顶后向下滚动跳过测量');
            state.window.scrollY=0;
            state.update();
            assert.equal(reads,2);
            assert.equal(cleared,true);
        }
    }
    assert.match(read('v3/surfaces.css'),/@media\(max-height:400px\)\{\s*\.screen \.rail,\.screen \.edit\{position:relative/);
});

test('搜索回车分享并确认清除后聚焦重挂载的输入框',async()=>{
    const {app}=home();
    let focused=false;
    const editor={value:''},old={value:'>文本',isConnected:false,focus(){}};
    const input={current:{querySelector:()=>old}};
    app.openShareWorkspace=()=>{
        app.shareFocus=old;
        app.workspace={remove(){},querySelector:s=>s==='textarea'?editor:{reset(){}}};
    };
    app.confirmAction=async()=>true;
    const open=homeFunction('openShare','function action',{input,app,hint:'text',clear(){
        input.current={querySelector:()=>({isConnected:true,focus:opts=>focused=opts.preventScroll})};
    }});
    open('text');
    assert.equal(editor.value,'文本');
    await app.clearShareReceipt(true);
    assert.equal(focused,true);
});

test('删除引擎取消时可定位原按钮，放弃修改后仍用提示前的位置',()=>{
    const button=homeSource.match(/<button [^\n]*?删除引擎<\/button>/)[0];
    assert.ok(button.includes('data-return-key="delete-engine"'));
    const returns={current:new Map()},element={dataset:{returnKey:'delete-engine'}};
    const show=homeFunction('show','const [group',{editRequest:{current:{sequence:0}},panel:'编辑引擎',root:{activeElement:{dataset:{}}},
        returns,modal:{current:{scrollTop:0}},setPanel(){}});
    show('删除引擎',{element,top:89});
    assert.equal(returns.current.get('编辑引擎').top,89);
    assert.equal(returns.current.get('编辑引擎').trigger,'delete-engine');
});

test('真实分类切换按短页落点连续往返，主动滚动更新阅读位置',async()=>{
    const {railPosition}=await import('../src/v3/rail.mjs');
    const source=homeSource.slice(homeSource.indexOf('const pendingRail='),homeSource.indexOf('function pickEngine'));
    const layout=homeSource.slice(homeSource.indexOf('const before=pendingRail.current'),homeSource.indexOf('    })\n    function focusSearch'));
    for(const [origin,pinnedY] of [[320,320],[100,100],[320.25,321],[375.0625,376]]){
        let maxY=2400,sticky=true;
        const window={scrollY:1600,scrollTo({top}){this.scrollY=Math.round(top);}};
        const screen={style:{}};
        const box={clientWidth:180,scrollLeft:0,getBoundingClientRect:()=>({left:0}),
            querySelector:()=>({closest:()=>({getBoundingClientRect:()=>({left:10,width:30})})})};
        const rail={offsetHeight:48,closest:()=>screen,querySelector:()=>box,
            getBoundingClientRect:()=>({top:Math.max(0,origin-window.scrollY)}),
            nextElementSibling:{getBoundingClientRect:()=>({top:origin+48-window.scrollY})}};
        const state=vm.runInNewContext(source+'\nfunction commit(){'+layout+'}\n({switchGroup,keyPosition,railSnapshot,commit})',{
            window,railPosition,root:{querySelector:()=>rail},useRef:current=>({current}),
            panel:'',searchText:{current:''},innerHeight:800,document:{documentElement:{get scrollHeight(){return maxY+800;}}},
            getComputedStyle:()=>({position:sticky?'sticky':'relative',marginTop:'0'}),
            filter(id){maxY=id==='A'?2400:id==='C'?700:0;window.scrollY=Math.min(window.scrollY,Math.max(origin,maxY));},
            show(){},flushSync(fn){fn();state.commit();}
        });
        function select(id,key=false){
            if(key)state.keyPosition.current=state.railSnapshot();
            state.switchGroup(id);
            state.keyPosition.current=null;
            return window.scrollY;
        }
        for(const key of [false,true,false]){
            assert.equal(select('B',key),pinnedY);
            assert.equal(rail.getBoundingClientRect().top,0);
            assert.equal(select('A',key),1600);
        }
        assert.equal(select('C'),700);
        window.scrollY=540;
        assert.equal(select('B'),pinnedY);
        assert.equal(select('A'),540);
        select('B');
        sticky=false;
        assert.equal(select('A'),pinnedY);
        sticky=true;
        assert.equal(select('C'),pinnedY);
    }
});

test('跳过编辑页确认删除后，新引擎不继承旧编辑页返回记录',()=>{
    const returns={current:new Map()};
    const context={editRequest:{current:{sequence:0}},returns,panel:'编辑引擎',root:{activeElement:{dataset:{returnKey:'delete-engine'}}},
        modal:{current:{scrollTop:89}},setPanel(next){context.panel=next;}};
    const show=homeFunction('show','const [group',context);
    show('删除引擎');
    assert.equal(returns.current.get('编辑引擎').top,89);
    context.root.activeElement.dataset={};
    show('管理引擎');
    show('编辑引擎');
    assert.equal(returns.current.has('编辑引擎'),false);
});

test('新版分类栏单行横滚，新增分类直接进入草稿，查找分类仅在目录中展开',()=>{
    assert.match(homeSource,/aria-label="查看所有分类"/);
    assert.match(homeSource,/panel==='选择分类'&&<CategoryPicker/);
    assert.match(homeSource,/type="search" aria-label="查找分类"/);
    assert.match(homeSource,/aria-label="新增分类"/);
    assert.match(read('v3/surfaces.css'),/\.category\s*\{[^}]*overflow-y:hidden/);
    assert.match(read('v3/surfaces.css'),/radiogroup\]\s*\{[^}]*width:max-content/);
});

test('新版偏好入口和引擎下拉各自保留所属操作',()=>{
    const prefs=homeSource.slice(homeSource.indexOf("{panel==='偏好设置'"),homeSource.indexOf("{panel==='外观与布局'"));
    assert.doesNotMatch(prefs,/显示网站图标|分类目录|quickSettings/);
    assert.match(homeSource,/导航视图.*目录视图.*value=\{directory\}/);
    assert.match(homeSource,/书签样式.*显示图标.*config.showBookmarkIcons/);
    assert.doesNotMatch(homeSource,/返回旧版首页|设置网站图标/);
    assert.doesNotMatch(homeSource.split('className="engineOptions"')[1].split('</>')[0],/管理搜索引擎/);
    assert.match(homeSource,/d\.style\.width=Math\.min\(Math\.max\(196,r\.width\),right-left\)/);
    assert.match(homeSource,/showDroplets=\{false\}/);
});

test('偏好独立暂存引擎，写入失败可重试，失权或并发变更时保留原配置',async()=>{
    const functions=homeSource.slice(homeSource.indexOf('function engineKey('),homeSource.indexOf('const [,redraw]',homeSource.indexOf('function engineKey(')));
    for(const scenario of ['retry','conflict','permission','connection','pending']){
        let session,issue,panel,writes=0,canEdit=true;
        const app={
            config:{searchEngine:'a',searchEngines:[{id:'a',name:'A'}],categories:[]},
            canEditHome:()=>canEdit,renderEngines(){},
            saveLocalNavigation(candidate){
                assert.equal(candidate.categories,this.config.categories);
                assert.equal(candidate.searchEngines[0].name,'B');
                return this.localQueue=Promise.resolve(++writes>1);
            }
        };
        const context={app,structuredClone,iconBusy:false,engineBusy:false,engineSession:null,
            window:{NavigationSchema:{validate(){}}},setEngineBusy(){},setIssue(value){issue=value;},
            setEngineSession(value){session=value;},show(value){panel=value;}};
        const render=()=>vm.runInNewContext('(()=>{'+functions+';return {openEngines,saveEngines}})()',{
            ...context,engineSession:session,engineDraft:session?.draft
        });
        render().openEngines();
        assert.equal(panel,'管理引擎');
        session.draft.searchEngines[0].name='B';
        assert.equal(app.config.searchEngines[0].name,'A');
        app.config.categories.push({id:'latest'});
        if(scenario==='conflict')app.config.searchEngine='other';
        if(scenario==='permission')canEdit=false;
        if(scenario==='connection')app.syncConnEpoch=1;
        if(scenario==='pending')app.localPending=1;
        await render().saveEngines();
        assert.ok(issue);
        assert.equal(session.draft.searchEngines[0].name,'B');
        assert.equal(app.config.searchEngines[0].name,'A');
        assert.equal(app.editLayout,undefined);
        if(scenario==='retry'){
            await render().saveEngines();
            assert.equal(app.config.searchEngines[0].name,'B');
            assert.equal(panel,'偏好设置');
            assert.equal(session,null);
            assert.equal(writes,2);
        }else assert.equal(writes,0);
    }
});

function iconToggle(app){
    return vm.runInNewContext('('+homeSource.slice(homeSource.indexOf('async function toggleIcons('),homeSource.indexOf('async function edit('))+')',{app,redraw(){},setIconBusy(){},setIssue(){}});
}

test('网站图标沿用个人导航保存，失败还原，禁止覆盖并发更新',async()=>{
    for(const result of [true,false,'changed']){
        const previous={showBookmarkIcons:false,categories:[{id:'a'}]};
        const app={config:previous,canEditHome:()=>true,render(){},async saveLocalNavigation(candidate){
            assert.equal(candidate.showBookmarkIcons,true);
            assert.equal(candidate.categories,previous.categories);
            assert.equal(this.config,candidate);
            if(result==='changed')this.config={other:true};
            return result===true;
        }};
        const toggle=iconToggle(app);
        await toggle(true);
        if(result==='changed')assert.ok(app.config.other);
        else assert.equal(app.config.showBookmarkIcons,result);
        assert.equal(app.editLayout,undefined);
    }
});

test('目录不挂载分类轨道，编辑在每组和末尾提供占位',()=>{
    assert.match(homeSource,/!directory&&<div className="rail"/);
    assert.doesNotMatch(homeSource,/className="(?:manage|layoutRow|edit)"|管理分类/);
    assert.match(homeSource,/links.map\(tile\).*addBookmark\(c.id\)/);
    assert.match(read('v3/home.css'),/scrollbar-gutter:stable/);
});

for(const [icons,results,expected] of [
    [false,[],'a'], [false,[true],'b'], [true,[false],'a'], [false,[false],'a'],
    [false,[true,false],'b'], [true,[false,true],'a'], [false,[true,true,true],'b']
])test('网站图标与记住引擎交错保存 '+[icons,...results],async()=>{
    const {app,document,nodes}=home();
    bindHomeSearch(app,document,nodes,directory(2).search);
    const gate=Promise.withResolvers(),writes=[];
    let stored=structuredClone(app.config),revision=1;
    Object.assign(app,{v3:true,localQueue:Promise.resolve(),localPending:0,localSaved:structuredClone(stored),
        localRevision:revision,canEditHome:()=>true,syncContextSnapshot:()=>({}),setLocalStatus(){},
        render(){},renderEngines(){},showToast(){},updateLocalBackup(){},markSyncDirty(){},
        localStore:{async write(config,base){
            writes.push([config.showBookmarkIcons,config.searchEngine,base]);
            if(writes.length===1)await gate.promise;
            if(![icons,...results,true][writes.length-1])throw Error('写入失败');
            stored=structuredClone(config);
            return {config:stored,revision:++revision};
        }}});
    const saving=iconToggle(app)(true);
    await new Promise(setImmediate);
    const candidate=app.config;
    app.setLocalDrawerOpen=app.syncEditLayoutUI=app.applyTheme=()=>{};
    document.querySelector('#grid').querySelectorAll=()=>[];
    const entering=results.length>1 ? app.toggleEditLayout() : null;
    const ids=results.map((_,i)=>i%2?'a':'b');
    const clicks=ids.map(id=>nodes['#engineDropdown'].onclick({target:{
        closest:selector=>selector==='.engine-option'?{dataset:{id}}:null
    }}));
    assert.equal(app.config,candidate);
    assert.equal(candidate.searchEngine,ids.at(-1)??'a');
    assert.equal(app.localPending,1+ids.length);
    const repeated=app.toggleEditLayout();
    gate.resolve();
    await Promise.all([saving,...clicks,app.localQueue,entering,repeated]);
    assert.equal(app.localPending,0);
    assert.deepEqual(writes,[[true,'a',1],...ids.map((id,i)=>[icons,id,1+Number(icons)+results.slice(0,i).filter(Boolean).length])]);
    assert.equal(stored.searchEngine,expected);
    assert.equal(stored.showBookmarkIcons,icons);
    assert.deepEqual(app.localSaved,stored);
    assert.equal(app.config.searchEngine,expected);
    assert.equal(app.config.showBookmarkIcons,icons);
    const draft=app.localSettingsDraft;
    assert.equal(draft.showBookmarkIcons,icons);
    assert.equal(draft.searchEngine,expected);
    app.changeDraftAppearance(draft,'classic','dark');
    await app.saveEditSession();
    assert.equal(stored.theme,'dark');
    assert.equal(stored.showBookmarkIcons,icons);
    assert.equal(stored.searchEngine,expected);
    assert.equal(writes.length,ids.length+2);
});

function editHandlers(ctx){
    const handler=(start,end)=>vm.runInNewContext('('+homeSource.slice(homeSource.indexOf(start),homeSource.indexOf(end,homeSource.indexOf(start)))+')',ctx);
    ctx.withEditDraft=handler('async function withEditDraft(','const active=!directory');
    return {
        edit:handler('async function edit(','async function save(')
    };
}

for(const success of [true,false])for(const action of ['返回设置','Esc','切换面板','重新编辑','继续编辑','新建草稿']){
    test('进入编辑'+'等待引擎保存期间'+action+(success?'成功':'失败'),async()=>{
        const {app,document,nodes}=home();
        bindHomeSearch(app,document,nodes,directory(2).search);
        const gate=Promise.withResolvers(),panels=[];
        let opened=0,writes=0,stored;
        app.config.themeStyle='liquid';
        document.querySelector('#grid').querySelectorAll=()=>[];
        Object.assign(app,{v3:true,localQueue:Promise.resolve(),localPending:0,localSaved:structuredClone(app.config),
            render(){},applyTheme(){},syncContextSnapshot:()=>({}),setLocalStatus(){},renderEngines(){},showToast(){},syncEditLayoutUI(){opened++;},
            setLocalDrawerOpen(){},updateLocalBackup(){},markSyncDirty(){},
            localStore:{async write(config){
                await gate.promise;
                if(++writes===1&&!success)throw Error('写入失败');
                stored=structuredClone(config);
                return {config,revision:2};
            }}});
        const ctx={app,editRequest:{current:{sequence:0}},panel:'管理引擎',
            previewTheme(){},redraw(){},setIssue:m=>assert.equal(m,''),returns:{current:new Map()},root:{},
            modal:{current:{querySelector:()=>null}},originalFields:{current:''},leaveTarget:null,removing:false,
            clear(){},select(){},setPanel(next){panels.push(next);ctx.panel=next;}};
        ctx.show=homeFunction('show','const [group',ctx);
        const {edit}=editHandlers(ctx);
        const saving=nodes['#engineDropdown'].onclick({target:{closest:s=>s==='.engine-option'?{dataset:{id:'b'}}:null}});
        const pending=[saving,edit('localEnginesDetails')];
        assert.ok(!app.editLayout&&!app.localSettingsDraft);
        const otherPanel='外观与布局';
        if(action==='Esc'){
            vm.runInNewContext(homeSource.slice(homeSource.indexOf('function fields()'),homeSource.indexOf('useLayoutEffect(',homeSource.indexOf('function fields()')))+'cancelPanel({preventDefault(){}})',ctx);
        }else if(action!=='继续编辑'){
            ctx.show(action==='切换面板'?otherPanel:'偏好设置');
        }
        let active;
        if(action==='新建草稿'){
            active=app.openEditDraft();
            active.theme='light';
            active.showBookmarkIcons=true;
        }
        const expected=action==='继续编辑'?[]:[action==='Esc'?'':action==='切换面板'?otherPanel:'偏好设置'];
        if(action==='重新编辑'){
            ctx.show('管理引擎');
            pending.push(edit('localEnginesDetails'));
            expected.push('管理引擎');
        }
        const editing=['重新编辑','继续编辑'].includes(action);
        if(editing)expected.push('管理引擎');
        gate.resolve();
        await Promise.all(pending);
        assert.deepEqual(panels,expected);
        assert.equal(app.config.searchEngine,success?'b':'a');
        assert.equal(opened,editing||active?1:0);
        if(active){
            assert.equal(app.localSettingsDraft,active);
            assert.equal(active.theme,'light');
            assert.equal(active.showBookmarkIcons,true);
        }else if(editing)assert.equal(app.localSettingsDraft.searchEngine,app.config.searchEngine);
        else assert.ok(!app.editLayout&&!app.localSettingsDraft);
        if(app.editLayout){
            const draft=app.localSettingsDraft;
            assert.equal(draft.themeStyle,'liquid');
            if(action==='重新编辑'){
                draft.searchEngines[0].name='新名称';
                await app.saveEditSession();
                assert.equal(stored.searchEngines[0].name,'新名称');
                assert.equal(stored.searchEngine,success?'b':'a');
                assert.equal(stored.themeStyle,'liquid');
            }
        }
    });
}

test('等待引擎回滚期间连续打开编辑面板，共用草稿并保留主动修改',async()=>{
    const {app,document,nodes}=home();
    bindHomeSearch(app,document,nodes,directory(2).search);
    const gate=Promise.withResolvers(),panels=[];
    let writes=0;
    Object.assign(app,{v3:true,localQueue:Promise.resolve(),localPending:0,localSaved:structuredClone(app.config),
        syncContextSnapshot:()=>({}),setLocalStatus(){},renderEngines(){},showToast(){},syncEditLayoutUI(){},
        setLocalDrawerOpen(){},localStore:{async write(){writes++;await gate.promise;throw Error('写入失败');}}});
    const editRequest={current:{sequence:0}};
    const ctx={app,editRequest,clear(){},select(){},show:name=>panels.push(name),redraw(){},setIssue:m=>assert.equal(m,'')};
    const {edit}=editHandlers(ctx);
    const choose=id=>nodes['#engineDropdown'].onclick({target:{closest:s=>s==='.engine-option'?{dataset:{id}}:null}});
    const pending=[choose('b'),edit(),choose('a'),choose('b'),edit('localEnginesDetails')];
    assert.ok(!app.editLayout&&!app.localSettingsDraft);
    assert.deepEqual(panels,[]);
    gate.resolve();
    await Promise.all(pending);
    const draft=app.localSettingsDraft;
    assert.equal(draft.searchEngine,'a');
    assert.deepEqual(panels,['管理引擎']);
    draft.searchEngine='b';
    draft.showBookmarkIcons=true;
    await edit();
    assert.equal(app.localSettingsDraft,draft);
    assert.equal(draft.searchEngine,'b');
    assert.equal(draft.showBookmarkIcons,true);
    assert.equal(writes,3);
});

test('长引擎列表从偏好或编辑入口均聚焦首行',()=>{
    const effect=homeSource.slice(homeSource.indexOf('const d=modal.current\n        root.host.toggleAttribute'),homeSource.indexOf('},[panel,editing])'));
    for(const editing of [false,true]){
        let focused;
        const dialog={open:true,querySelector:selector=>({focus(){focused=selector;}})};
        vm.runInNewContext(effect,{editing,panel:'管理引擎',modal:{current:dialog},root:{host:{toggleAttribute(){}}},
            originalFields:{},fields(){},setIssue(){},confirmRemoval(){},returns:{current:new Map()}});
        assert.equal(dialog.scrollTop,0);
        assert.equal(focused,'.rows button');
    }
});

test('V3 同步提示只认可当前连接最新核对过的内容',async()=>{
    const {syncBadge}=await import('../src/v3/editor.mjs');
    const connection={revision:3,spaceId:'private',deviceToken:'private'};
    const app={syncConnection:connection,syncStatus:'synced',syncUploadedPayloadKey:'same',
        syncPayloadKey:()=> 'same',localSettingsChanged:()=>false,
        syncVerified:{connection,key:'same',revision:3,at:1000}};
    assert.equal(syncBadge(app,true,1100).state,'synced');
    for(const patch of [{syncConnection:null},{syncConnection:{...connection}},{syncStatus:'unknown'},
        {syncVerified:null},{syncPending:{}},{syncError:'private'},{localPending:1},{storagePaused:true},
        {syncUploadedPayloadKey:'old'},{syncHalted:true},{syncConflict:{}},{syncRestoring:true},
        {syncUploadInFlight:true},{localSettingsChanged:()=>true},{syncStatus:'failed'}]){
        const badge=syncBadge({...app,...patch},true,1100);
        assert.notEqual(badge.state,'synced');
        assert.doesNotMatch(JSON.stringify(badge),/private/);
    }
    assert.notEqual(syncBadge(app,false,1100).state,'synced');
    assert.notEqual(syncBadge(app,true,91000).state,'synced');
    assert.notEqual(syncBadge(app,true,900).state,'synced');
});

for(const mode of ['草稿','旧版','画布'])test('混合排序新增保留旧顺序 '+mode,async()=>{
    const app=editingHome(),schema=require('../public/navigation-schema');
    const config=mode==='草稿'?app.localSettingsDraft:app.config;
    config.categories[0].bookmarks[1].allRank=17;
    const before=schema.allBookmarks(config).map(b=>b.title);
    const fields=['追加项','https://new.test/','','one'];
    if(mode==='草稿')app.addDraftBookmark(config,fields);
    else{
        app.v3=mode==='画布';
        const surface={getConfig:()=>config,changed(){}};
        if(app.v3)app.siteSurface=surface;
        else app.homeSurface=surface;
        app.showUiDialog=async()=>({values:fields});
        app.showToast=()=>{};
        await app.addHomeBookmark(0,surface);
    }
    assert.deepEqual(Array.from(schema.allBookmarks(config),b=>b.title),[...before,'追加项']);
    schema.validate(config);
});

for(const action of ['同组新增','异组新增','过期','删除','改址'])test('跨代回归 图标刷新期间'+action,async()=>{
    const app=editingHome(),draft=app.localSettingsDraft,gate=Promise.withResolvers(),started=Promise.withResolvers();
    draft.showBookmarkIcons=true;
    const group=draft.categories[0],item=group.bookmarks[0],messages=[];
    item.allRank=7;
    app.showToast=text=>messages.push(text);
    app.ensureBookmarkIcons=async()=>{};
    app.refreshBookmarkIcon=()=>{started.resolve();return gate.promise};
    const job=app.editHomeBookmark(0,0,app.homeSurface,['图标','https://example.test/','','one'],true);
    await started.promise;
    if(action.endsWith('新增'))app.addDraftBookmark(draft,['新增','https://new.test/','',action==='同组新增'?'one':'two']);
    if(action==='过期')app.localSettingsDraft=structuredClone(draft);
    if(action==='删除')group.bookmarks.shift();
    if(action==='改址')item.url='https://changed.test/';
    gate.resolve('');
    await job;
    const valid=action.endsWith('新增');
    assert.equal(messages.includes('图标已刷新'),valid);
    assert.equal(app.iconUpdates?.get(item),valid?1:undefined);
    if(valid)assert.equal(draft.categories[0].bookmarks[0],item);
});

test('编辑分类焦点优先展示完整组，组过宽时保住焦点按钮',()=>{
    const reveal=vm.runInNewContext('('+homeSource.slice(homeSource.indexOf('function revealEditControl('),homeSource.indexOf('function CategoryStrip('))+')');
    const box={clientWidth:208,scrollLeft:80,getBoundingClientRect:()=>({left:16,right:224})};
    const target={getBoundingClientRect:()=>({left:229,right:273}),closest:()=>({getBoundingClientRect:()=>({left:89,right:273,width:184})})};
    reveal(box,target);
    assert.equal(box.scrollLeft,133);
    target.closest=()=>({getBoundingClientRect:()=>({left:-14,right:301,width:315})});
    target.getBoundingClientRect=()=>({left:2,right:46});
    reveal(box,target);
    assert.equal(box.scrollLeft,115);
});

test('拖拽让位按原始槽位计算，跨行及不同尺寸的分类可正反移动',async()=>{
    const {offsets}=await import('../src/v3/drag-preview.mjs');
    const slot=(node,left,top,width=80,height=40)=>({node,rect:{left,top,width,height,right:left+width,bottom:top+height}});
    const tiles=[slot('a',0,0),slot('b',90,0),slot('c',0,50)];
    assert.deepEqual(Object.fromEntries(offsets(tiles,0,2)),{a:[0,50],b:[-90,0],c:[90,-50]});
    assert.deepEqual(Object.fromEntries(offsets(tiles,2,0)),{a:[90,0],b:[-90,50],c:[0,-50]});
    assert.equal(offsets(tiles,1,1).size,0);
    const tabs=[slot('a',0,0),slot('b',84,0,132)];
    assert.deepEqual(Object.fromEntries(offsets(tabs,0,1,'x')),{a:[136,0],b:[-84,0]});
    const groups=[slot('a',0,0,200,120),slot('b',0,136,200,200)];
    assert.deepEqual(Object.fromEntries(offsets(groups,1,0,'y')),{a:[0,216],b:[0,-136]});
});

test('目录跨组拖动在书签边缘、间隙和留白保持落点稳定，避开标题操作按钮',async()=>{
    const {directoryHit}=await import('../src/v3/drag-preview.mjs');
    const rect=(left,top,right,bottom)=>({left,top,right,bottom});
    const first={rect:rect(10,60,100,110)},second={rect:rect(106,60,196,110)};
    const end={category:true};
    const group={rect:rect(0,0,300,150),title:rect(8,4,292,48),heading:rect(8,4,210,48),
        items:[first,second],destination:end};
    const hit=(x,y,prev)=>directoryHit([group],x,y,prev);
    let previous=end;
    for(const y of [59.5,60.5,59,60,58,61]){
        previous=hit(50,y,previous);
        assert.equal(previous,first);
    }
    assert.equal(hit(104,80,first),first);
    assert.equal(hit(106,80,first),second);
    assert.equal(hit(102,80,second),second);
    assert.equal(hit(209,80,second),second);
    assert.equal(hit(220,80,second),end);
    assert.equal(hit(206,80,end),end);
    assert.equal(hit(50,20,first),end);
    assert.equal(hit(255,20,first),null);
    assert.equal(hit(50,155,first),null);
    group.destination=null;
    assert.equal(hit(50,20),null);
    assert.equal(hit(240,80),null);
});

test('触摸仅手柄捕获指针，鼠标和键盘排序独立',async()=>{
    const {sortProps}=await import('../src/v3/editor.mjs');
    const drag={current:null},props=sortProps({},drag,'category','c1',()=>{});
    const event={pointerType:'touch',isPrimary:true,button:0,pointerId:1,timeStamp:0,
        currentTarget:{dataset:{dragged:'true'},removeAttribute(name){
            if(name==='data-dragged')delete this.dataset.dragged;
        },setPointerCapture(){}},target:{closest:()=>null}};
    let blocked=false;
    const click={...event,detail:1,preventDefault(){blocked=true;},stopPropagation(){}};
    props.onClickCapture(click);
    assert.equal(blocked,true);
    blocked=false;
    props.onPointerDown(event);
    props.onClickCapture(click);
    assert.equal(blocked,false);
    assert.equal(drag.current,null);
    event.target.closest=sel=>sel==='.dragHandle';
    props.onPointerDown(event);
    assert.equal(drag.current.pointer,1);
    drag.current=null;
    props.onPointerDown({...event,pointerType:'mouse',target:{}});
    assert.equal(drag.current.pointer,1);
});


test('首帧等待期间仅构建预览，旧组件移除宿主后按最新配置恢复基础网格一次',async()=>{
    const {writes}=await require('./helpers/home-start.cjs')(async(app,signal,env)=>{
        env.attach();
        app.config={categories:Array.from({length:100},(_,i)=>({
            id:String(i),name:'分类'+i,bookmarks:Array.from({length:20},(_,j)=>({title:'更新'+i+'-'+j,url:'https://example.test/'}))
        }))};
        app.render();
        assert.equal(env.writes.length,0);
        app.renderGrid({...app.homeSurface,preview:true});
        assert.equal(env.writes[0].length,2000);
        env.detach();
    });
    assert.equal(writes.length,2);
    assert.equal(writes[1].length,2000);
    assert.ok(writes[1][1999].includes('更新99-19'));
});

test('组件报错并触发核心回退时，不重复构建基础网格',async()=>{
    const {writes}=await require('./helpers/home-start.cjs')((app,signal,env)=>{
        env.attach();
        env.detach();
        app.restoreHomeGrid();
        throw Error('组件清理后报错');
    });
    assert.equal(writes.length,1);
    assert.ok(writes[0][0].includes('原书签'));
});

test('V3 慢偏好先保留时钟布局，访客编辑只跟随本轮结果',async()=>{
    for(const guestEditing of [true,false]){
        const defaults=Promise.withResolvers();
        const window={__pabuSiteDefaults:defaults.promise};
        const document={readyState:'loading',addEventListener(){},documentElement:{dataset:{}}};
        vm.runInNewContext(read('app.js').replace('    let app;', '    window.App = App; let app;'),
            {window,document,TextEncoder,setTimeout,clearTimeout,localStorage:{getItem:()=> '0'}});
        let refreshed=0;
        const app=Object.assign(Object.create(window.App.prototype),{
            v3:true,localRevision:1,syncGuestEditEntry(){refreshed++}
        });
        await app.applySiteDefaults(Date.now()-100);
        assert.equal(document.documentElement.dataset.showClock,'false');
        assert.equal(app.canEditHome(),false);
        defaults.resolve({showClock:true,guestEditing});
        await defaults.promise;
        assert.equal(app.canEditHome(),guestEditing);
        assert.equal(refreshed,1);
        assert.equal(document.documentElement.dataset.showClock,'false');
    }
});

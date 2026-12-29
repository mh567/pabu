const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const read = file => fs.readFileSync('public/'+file,'utf8');

test('浏览器、安装清单和离线资源共用新版首页 P 标志',()=>{
    const brand=fs.readFileSync('src/v3/home.tsx','utf8').match(/function Brand\(\)[\s\S]*?<path d="([^"]+)"/)[1];
    assert.ok(read('pabu.svg').includes('d="'+brand+'"'));
    assert.match(read('pabu.svg'),/<rect [^>]*fill="#0b1628"/);
    const tab=read('pabu-tab.svg');
    assert.ok(tab.includes('d="'+brand+'"'));
    assert.doesNotMatch(tab,/<rect|background/);
    assert.match(tab,/stroke="#19191c"[^>]*fill="none"/);
    assert.match(tab,/@media \(prefers-color-scheme: dark\)\s*\{\s*path\s*\{\s*stroke: #fff;/);
    for(const file of ['index.html','share.html','file.html']){
        assert.match(read(file),/<link rel="icon" type="image\/svg\+xml" href="\/pabu-tab\.svg">/);
    }
    assert.match(fs.readFileSync('server.js','utf8'),/rel="icon" type="image\/svg\+xml" href="\/pabu-tab\.svg"/);
    assert.match(read('index.html'),/rel="apple-touch-icon" href="\/pabu\.svg"/);
    for(const file of ['manifest.json','v3/manifest.json']){
        assert.deepEqual(JSON.parse(read(file)).icons.map(icon=>icon.src),['/pabu.svg']);
    }
    assert.match(read('sw.js'),/const ASSETS = \[[^\]]*'\/pabu\.svg'/);
    assert.match(read('sw.js'),/const ASSETS = \[[^\]]*'\/pabu-tab\.svg'/);
    assert.doesNotMatch(read('sw.js'),/'\/(?:favicon|icon)\.svg'/);
});

test('吸顶按钮与分类按内容居中，仅分类容器可收缩横滚',()=>{
    const css=read('v3/surfaces.css');
    assert.ok(/\.rail \.category\s*\{[^}]*flex:0 1 auto[^}]*width:max-content/.test(css));
    assert.ok(/\.compactSlot\s*\{[^}]*flex:none/.test(css));
    assert.ok(/\.rail \.category\s*\{[^}]*overflow-x:auto/.test(css));
});

test('滚动条占位继承当前画布，锁滚不会重复扣减视口',()=>{
    const css=read('v3/home.css');
    assert.ok(css.includes('background:var(--v3-scene)'));
    assert.ok(css.includes('scrollbar-gutter:stable'));
    assert.ok(!css.includes('100vw - var(--v3-scrollbar'));
});

test('新版首页先发现模块和两份阴影树样式',()=>{
    const head=read('index.html').split('window.v3HomeStyle')[0];
    assert.ok(head.includes('modulepreload')&&head.includes('/v3/home.js'));
    assert.ok(head.includes('/v3/ui.css')&&head.includes('/v3/surfaces.css'));
});

test('仅晨山内置，旧偏好无法覆盖新版',async()=>{
    const {walls}=await import('../src/v3/presentation.mjs');
    assert.deepEqual(Object.keys(walls),['sky']);
    assert.match(walls.sky.background,/sky\.webp/);
    assert.doesNotMatch(fs.readFileSync('src/v3/home.tsx','utf8'),/followTheme|主题预览|打开旧版首页|resolveWall/);
});

test('目录按单次扫描分组，保留同组顺序和搜索结果',async()=>{
    const {groupSites}=await import('../src/v3/presentation.mjs');
    let reads=0;
    const sites=Array.from({length:2000},(_,i)=>({get category(){reads++;return String(i%100)},i}));
    const groups=groupSites(sites);
    assert.equal(reads,2000);
    assert.equal(groups.size,100);
    assert.deepEqual(groups.get('15'),sites.filter(s=>s.i%100===15));
    assert.equal(groupSites([]).size,0);
});

for(const [state,connected,screen] of [['正常',true,true],['脱离文档',false,true],['空宿主',true,false]]){
    test('核心检查首页挂载结果 '+state,async()=>{
        const {writes,attached}=await require('./helpers/home-start.cjs')((_app,_signal,env)=>env.attach(connected,screen));
        assert.equal(attached,connected&&screen);
        if(connected&&screen)assert.deepEqual(writes,[]);
        else {
            assert.equal(writes.length,1);
            assert.ok(writes[0][0].includes('原书签'));
        }
    });
}

test('静态图限制与分区明暗',async()=>{
    const {validate,palette}=await import('../public/wallpaper.js');
    for(const blob of [new Blob([]),new Blob(['<svg/>'],{type:'image/png'}),new Blob([new Uint8Array(5242881)])]){
        await assert.rejects(validate(blob));
    }
    const pixels=Uint8Array.from([255,240,200,255,10,0,0,255]);
    const warm=palette(pixels);
    assert.ok(warm.top>warm.bottom);
    assert.equal(warm.upper.light,true);
    assert.equal(warm.lower.light,false);
    const split=palette(Uint8Array.from([255,0,255,255,0,0,255,255]));
    assert.ok(Math.abs(split.top-.2848)<1e-6);
    assert.equal(split.upper.light,true);
    assert.equal(split.lower.light,false);
    assert.equal(warm.upper.opacity,0);
    assert.equal(warm.lower.opacity,0);
    assert.equal(palette(new Uint8Array(8).fill(255)).saturation,0);
    assert.notEqual(warm.hue,palette(Uint8Array.from([0,0,255,255,0,0,255,255])).hue);
});

test('紧凑按钮与可见分类组对齐，编辑态保留删除按钮边距',()=>{
    assert.ok(/main:not\(\.editing\) \.rail \.category\s*\{\s*padding-inline:0/.test(read('v3/surfaces.css')));
});

test('经典滚动条轨道取同一画布右端，禁止另起一张缩放壁纸',()=>{
    const css=read('v3/home.css');
    assert.ok(/\[data-v3-look=liquid\]::-webkit-scrollbar-track\s*\{[^}]*background:var\(--v3-scene\)/.test(css));
    assert.ok(css.includes('background-size:var(--v3-layer-size)'));
    assert.ok(read('v3/surfaces.css').includes('background-size:var(--v3-layer-size)'));
});

test('已挂载首页丢失时只观察直接子节点，按新配置恢复一次并释放观察',async()=>{
    const {app,writes,watchers,loseHome}=await require('./helpers/home-start.cjs')((_app,_signal,env)=>env.attach());
    assert.equal(watchers.size,1);
    assert.equal(writes.length,0);
    app.config.categories[0].bookmarks[0].title='挂载完成后更新';
    loseHome();
    assert.equal(watchers.size,0);
    assert.equal(writes.length,1);
    assert.ok(writes[0][0].includes('挂载完成后更新'));
});

test('深色剪影只标记透明单色 Blob，换图或像素不可读时恢复原色',()=>{
    const source=fs.readFileSync('src/v3/home.tsx','utf8');
    const data=new Uint8ClampedArray(16*16*4);
    const image={src:'blob:sample',dataset:{}};
    const ctx={drawImage(){},getImageData:()=>({data})};
    const document={createElement:()=>({getContext:()=>ctx})};
    const measure=require('node:vm').runInNewContext(
        '('+source.slice(source.indexOf('function measureMark('),source.indexOf('function Logo('))+')',{document});
    function marked(){
        measure({currentTarget:image});
        return Object.hasOwn(image.dataset,'darkMark');
    }
    assert.equal(marked(),false);
    data.set([22,22,20,255]);
    assert.equal(marked(),true);
    for(const alpha of [1,31,32,80,128,159,160,255]){
        data.set([10,73,83,alpha],4);
        assert.equal(marked(),false,'彩色区域 alpha='+alpha);
    }
    data.set([10,73,83,0],4);
    assert.equal(marked(),true);
    data.set([22,22,20,128],4);
    assert.equal(marked(),true);
    data.set([22,22,20,159]);
    assert.equal(marked(),false);
    data.set([10,73,83,255]);
    assert.equal(marked(),false);
    data.fill(255);
    for(let i=0;i<data.length;i+=4)data.set([20,20,20],i);
    assert.equal(marked(),false);
    data.fill(0,4);
    assert.equal(marked(),true);
    ctx.drawImage=()=>{throw Error('unreadable')};
    assert.equal(marked(),false);
    image.src='https://example.invalid/icon';
    assert.equal(marked(),false);
});

function wallpaperObservers(upper=true) {
    const code=fs.readFileSync('src/v3/home.tsx','utf8');
    const start=code.indexOf('const screen=',code.indexOf('if(!custom || custom.upper===custom.lower)return'));
    const end=code.indexOf('},[root,custom,editing,directory',start);
    assert.ok(start>=0&&end>start);
    const listeners={},view={addEventListener(name,fn){listeners[name]=fn;},removeEventListener(name){delete listeners[name];}};
    const observers=[],doc={},tile={dataset:{},toggleAttribute(name,value){this[name]=value;},removeAttribute(name){if(name==='data-ink')delete this.dataset.ink;else delete this[name];}};
    const screen={ownerDocument:doc,querySelectorAll:()=>[tile]};
    class Observer {
        constructor(callback,options){Object.assign(this,{callback,options});observers.push(this);}
        observe(){}
        disconnect(){}
    }
    const dispose=Function('root','custom','IntersectionObserver','innerHeight','document','window',code.slice(start,end))(
        {querySelector:()=>screen},{upper,lower:!upper},Observer,900,doc,view);
    return {observers,doc,tile,listeners,dispose};
}

test('032 文字分区和过渡带都以当前文档为根，不随外层视口变高',()=>{
    const {observers,doc}=wallpaperObservers();
    assert.equal(observers.length,2);
    for(const {options} of observers)assert.equal(options.root,doc);
});

for(const upper of [true,false])test('032 跳过整个观察区后直接落在下半屏 '+upper,()=>{
    const {observers:[ink],tile}=wallpaperObservers(upper);
    const enter=(top,isIntersecting)=>ink.callback([{target:tile,isIntersecting,
        boundingClientRect:{top,height:20}}]);
    const top=upper?'dark':'light',bottom=upper?'light':'dark';
    enter(200,true);
    assert.equal(tile.dataset.ink,top);
    enter(-3000,false);
    // 从上方直接跳到 y=720，前后均在观察区外，不会再收到回调。
    assert.equal(tile.dataset.ink,bottom);
    enter(445,true);
    assert.equal(tile.dataset.ink,bottom);
    enter(410,true);
    assert.equal(tile.dataset.ink,top);
});

test('029 清空后设置重绘不重建图标，手动刷新和换址仍触发',()=>{
    const source=fs.readFileSync('src/v3/home.tsx','utf8');
    const logo=source.slice(source.indexOf('function Logo('),source.indexOf('    return <span ref={host} className="logo bookmark"'));
    assert.ok(logo.startsWith('function Logo('));
    const dependencies=Function('useRef','useEffect',logo+'}\nreturn Logo;')(
        ()=>({}),(_,deps)=>{dependencies.current=deps;});
    const site={url:'https://demo.test',iconUrl:'',title:'example',refresh:0};
    function render(epoch){
        dependencies({site,app:{bookmarkIconCacheEpoch:epoch}});
        return dependencies.current;
    }
    const before=render(0);
    assert.deepEqual(render(1),before);
    site.refresh++;
    const refreshed=render(1);
    assert.notDeepEqual(refreshed,before);
    site.iconUrl='https://demo.test/new.png';
    assert.notDeepEqual(render(1),refreshed);
});

// 只在跨过阈值或相交状态改变时派发，不能假定每次滚动都有通知。
for(const upper of [true,false])for(const tops of [[-15,445],[460,440,435],[430,440,445]]) {
    test('032 交叉比例未跨阈值 '+tops+' '+upper,()=>{
        const {observers,tile,listeners}=wallpaperObservers(upper);
        const last=new Map();
        for(const top of tops) {
            const box={top,bottom:top+20,height:20};
            tile.getBoundingClientRect=()=>box;
            listeners.scroll?.();
            for(const observer of observers) {
                const {rootMargin,threshold=[0]}=observer.options;
                const [start,,end=start]=rootMargin.split(' ').map(parseFloat);
                const height=Math.min(900+end,box.bottom)-Math.max(-start,top);
                const intersectionRatio=Math.max(0,height)/20,isIntersecting=height>=0;
                const state=[isIntersecting,threshold.filter(t=>t<=intersectionRatio).length].join('/');
                if(last.get(observer)===state)continue;
                last.set(observer,state);
                observer.callback([{target:tile,isIntersecting,intersectionRatio,boundingClientRect:box}]);
            }
            assert.equal(tile.dataset.ink,(top+10<450)===upper?'dark':'light','top='+top);
        }
    });
}

test('032 滚动只读边缘元素，离开边缘后停止测量',()=>{
    const {observers:[ink],listeners,tile}=wallpaperObservers();
    let reads=0;
    const inside=Array.from({length:2000},()=>({
        target:{dataset:{},getBoundingClientRect:()=>assert.fail('不应逐项读取')},
        boundingClientRect:{top:100,height:20},isIntersecting:true,intersectionRatio:1
    }));
    const edge={target:tile,boundingClientRect:{top:-15,height:20},isIntersecting:true,intersectionRatio:.25};
    tile.getBoundingClientRect=()=>{reads++;return {top:445,height:20,bottom:465};};
    ink.callback([...inside,edge]);
    assert.equal(reads,1);
    reads=0;
    listeners.scroll();
    assert.equal(reads,1);
    assert.equal(tile.dataset.ink,'light');
    ink.callback([{...inside[0],target:tile}]);
    listeners.scroll();
    assert.equal(reads,1);
});

function boundaryFixture(){
    const page=wallpaperObservers();
    const {tile,observers:[ink,band]}=page;
    let top=-15;
    tile.getBoundingClientRect=()=>({top,bottom:top+20,height:20});
    function sample(time,ratio=.25){
        return {target:tile,time,isIntersecting:ratio>0,intersectionRatio:ratio,boundingClientRect:tile.getBoundingClientRect()};
    }
    return {...page,ink,band,sample,move:y=>{top=y;}};
}

test('032 同高宽度重排不滚动，边缘重新定位且观察器复用',()=>{
    const {ink,observers,sample,tile,listeners,move}=boundaryFixture();
    ink.callback([sample(1)]);
    assert.equal(tile.dataset.ink,'dark');
    move(445);
    listeners.resize();
    assert.equal(observers.length,2);
    assert.equal(tile.dataset.ink,'light');
});

test('032 等比例跳滚后旧的部分相交记录才送达',()=>{
    const {ink,sample,tile,listeners,move}=boundaryFixture();
    const delayed=sample(1);
    move(445);
    listeners.scroll();
    ink.callback([delayed]);
    assert.equal(tile.dataset.ink,'light');
});

test('032 同一观察器乱序回调不得覆盖更新的字色和过渡带',()=>{
    const {ink,band,sample,tile,move}=boundaryFixture();
    move(130);
    const stale=sample(1,1);
    move(445);
    ink.callback([sample(2)]);
    band.callback([sample(2,1)]);
    ink.callback([stale]);
    band.callback([{...stale,isIntersecting:false}]);
    assert.deepEqual([tile.dataset.ink,tile['data-seam']],['light',true]);
});

test('032 组件卸载后送达的两种记录均不得重新写入',()=>{
    const {ink,band,sample,tile,dispose,listeners}=boundaryFixture();
    const entry=sample(1);
    dispose();
    ink.callback([entry]);
    band.callback([entry]);
    assert.deepEqual([tile.dataset.ink,tile['data-seam'],Object.keys(listeners)],[undefined,undefined,[]]);
});

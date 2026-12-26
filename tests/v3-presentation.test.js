const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const read = file => fs.readFileSync('public/'+file,'utf8');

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

test('背景只接受内置值，保留旧夜景布尔偏好',async()=>{
    const {resolveWall,walls}=await import('../src/v3/presentation.mjs');
    assert.equal(resolveWall(null,null),'sky');
    assert.equal(resolveWall('night',null),'night');
    assert.equal(resolveWall('lake',true),'lake');
    assert.equal(resolveWall('sky',false),'sky');
    assert.match(walls.sky.background,/sky\.webp/);
    assert.equal(resolveWall(null,false),'lake');
    assert.equal(resolveWall(undefined,true),'night');
    assert.equal(resolveWall('url(invalid)',false),'lake');
    for(const id of ['milk','paper','ink']){
        assert.equal(resolveWall(id,false),id);
        assert.ok(!walls[id].background.includes('url('));
    }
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

test('本机背景写入成功才结束预览，失败保留已保存的偏好',()=>{
    const src=fs.readFileSync('src/v3/home.tsx','utf8');
    for(const blocked of [true,false]){
        let prefs={wall:'lake',dir:true},preview='milk',issue='';
        const storage=new Map();
        require('node:vm').runInNewContext(src.slice(src.indexOf('function saveWall()'),src.indexOf('    const modal=useRef'))+'saveWall()',{
            wallId:preview,update:fn=>prefs=fn(prefs),setPreviewWall:v=>preview=v,setIssue:v=>issue=v,
            localStorage:{setItem(k,v){if(blocked)throw Error();storage.set(k,v);}}
        });
        assert.equal(prefs.dir,true);
        assert.equal(prefs.wall,blocked?'lake':'milk');
        assert.equal(preview,blocked?'milk':null);
        assert.equal(Boolean(issue),blocked);
        assert.equal(storage.get('pabu.v3.wall'),blocked?undefined:'"milk"');
    }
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

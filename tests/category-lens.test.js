'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

// Exercise the component's real measurement and spring path, without a browser or GPU.
function mount(reduce = false) {
    const load = (file, mocks = {}) => {
        const code = transformSync(fs.readFileSync('src/components/liquid-glass/' + file, 'utf8'),
            {loader:'tsx', format:'cjs', jsx:'automatic'}).code;
        const module = {exports:{}};
        vm.runInNewContext(code, {module, require:key => mocks[key], ...globals});
        return module.exports;
    };
    let left = 0, view;
    const style = {removeProperty(key){delete this[key];}};
    const root = {style:{}, dataset:{}, offsetWidth:300, offsetHeight:40,
        addEventListener(){}, getBoundingClientRect:()=>({left:0,top:0}),
        querySelector:()=>({style,backgroundColor:'pill',parentElement:{
            color:'white', getBoundingClientRect:()=>({left,top:4,width:60,height:32})
        }}), backgroundColor:'track'};
    const canvas = {parentElement:root, getContext:()=>({})};
    const effects = [];
    const hooks = {useRef:()=>({current:canvas}), useEffect:f=>effects.push(f), useLayoutEffect:f=>effects.push(f)};
    class Observer {observe(){}}
    const globals = {window:{matchMedia:()=>({matches:reduce})}, getComputedStyle:el=>({...el,borderTopLeftRadius:'999px'}),
        MutationObserver:Observer, ResizeObserver:Observer, IntersectionObserver:Observer, setTimeout(){}};
    const engine = load('engine.ts');
    const colors = {pill:[1,1,1,.23],track:[.08,.14,.25,1],white:[1,1,1,1]};
    const {GlassLens} = load('glass-lens.tsx', {react:hooks,'react/jsx-runtime':{jsx(){},jsxs(){}},
        './glass-layer':{}, './engine':{...engine,surfaceColorOf:()=>'white',getGlassEngine:()=>({
            resolveColor:c=>colors[c],add:v=>{view=v;v.visible=true;},wake(){},light(){},lit:()=>false
        })}});
    GlassLens({foregroundLabels:true,value:0,orientation:'horizontal'});
    effects[0]();
    return {style,draw:()=>view.drawn(),select(x){left=x;effects[1]();}, frame(){view.step(1/60,false);return view.lens();}};
}

test('半透明白色镜片按轨道合成，快速反向保留当前位置',()=>{
    const lens=mount();
    lens.select(180);
    assert.match(lens.style.transform,/translate\(-180px/);
    const frame=lens.frame();
    lens.draw();
    assert.equal(lens.style.transform,undefined);
    assert.ok(frame.cx>46 && frame.cx<226);
    const rgb=Array.from(frame.color,x=>Math.round(x*255));
    assert.deepEqual(rgb,[74,86,108]);
    lens.select(0);
    assert.ok(Math.abs(lens.frame().cx-frame.cx)<40);
    for(let i=0;i<120;i++) lens.frame();
    assert.equal(lens.frame(),null);
});
test('减少动态效果时直接切换',()=>{
    const lens=mount(true);
    lens.select(180);
    assert.equal(lens.frame(),null);
});

test('跨多分类到达时只收拢一次，弹簧回摆不重新打开镜片',()=>{
    const lens=mount();
    lens.select(240);
    const frames=[];
    for(let i=0;i<120;i++){
        const frame=lens.frame();
        if(!frame)break;
        frames.push(frame.strength);
        lens.draw();
    }
    assert.ok(frames.length<=48,`模拟 60 Hz 时仍绘制 ${frames.length} 帧`);
    const peak=frames.indexOf(Math.max(...frames));
    assert.ok(peak>0);
    const secondRise=frames.findIndex((v,i)=>i>peak&&v>frames[i-1]+.02);
    assert.equal(secondRise,-1,JSON.stringify(frames.map(v=>+v.toFixed(2))));
});

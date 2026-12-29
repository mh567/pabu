import {useState,useRef,useEffect,useLayoutEffect,useMemo} from 'react'
import {syncBadge,sortProps,SYNC_FRESH_MS} from './editor.mjs'
import {walls,groupSites} from './presentation.mjs'
import {monitorUpdates,refreshBlock} from './updates.mjs'
import {railPosition} from './rail.mjs'
import {flushSync} from 'react-dom'
import {createRoot} from 'react-dom/client'
const glyph={
categories:'M3 3h3v3H3zM10.5 3h3v3h-3zM18 3h3v3h-3zM3 10.5h3v3H3zM10.5 10.5h3v3h-3zM18 10.5h3v3h-3zM3 18h3v3H3zM10.5 18h3v3h-3zM18 18h3v3h-3z',
importFile:'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
history:'M3 5v6h6M3 11a9 9 0 1 1 2 7M12 7v5l3 2',
grid:'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
list:'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
type:'M4 7V4h16v3M12 4v16m-4 0h8',
search:'M17 17l5 5M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0',
settings:'M3 7h6m4 0h8M3 17h10m4 0h4M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
share:'M12 15V3m-4 4 4-4 4 4M7 10H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-2',
edit:'M4 16 16 4a2.9 2.9 0 0 1 4 4L8 20l-5 1zM14 6l4 4',
sync:'M7 18a5 5 0 1 1-.7-10A6.4 6.4 0 0 1 18.8 10 4 4 0 0 1 18 18H7Z',
image:'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM3 17l5-5 4 4 4-5 5 6M9 8a1 1 0 1 0-2 0 1 1 0 0 0 2 0',
info:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.5',
close:'M6 6l12 12M6 18 18 6',book:'M6 3h12v18l-6-4-6 4Z',web:'M3 12h18M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 3Q4 12 12 21Q20 12 12 3',left:'M15 5l-7 7 7 7',right:'M9 5l7 7-7 7',plus:'M12 4v16M4 12h16',check:'m4 13 5 5L20 6'
}
function Icon({id}){return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyph[id]}/></svg>}
function Clock({compact=false,preview=false}){
    const [now,time]=useState(new Date())
    useEffect(()=>{
        if(preview)return
        const id=setInterval(()=>time(new Date()),15000)
        return()=>clearInterval(id)
    },[preview])
    const digits=<time>{now.toTimeString().slice(0,5)}</time>
    if(compact)return digits
    return <div className="clock">{digits}
        <p>{now.getMonth()+1}月{now.getDate()}日 · 星期{'日一二三四五六'[now.getDay()]}</p>
    </div>
}
import {watchWallpaper,surfaceTone} from '../../public/wallpaper.js'
import {ForegroundTabs, type GlassTabsProps} from '../components/liquid-glass/glass-tabs'
import {DetachedGlassSearch as GlassSearch} from '../components/liquid-glass/glass-search'

const opticsUrl = '/v3/optics.js'
type Optics = typeof import('./optics')

function GlassTabs<T extends string>(props: GlassTabsProps<T>) {
  const [optics, setOptics] = useState<Optics>()
  useEffect(() => {
    let live = true
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        import(opticsUrl).then(module => {
          if (live) setOptics(module)
        }).catch(() => { /* The static pill remains available offline. */ })
      })
    })
    return () => { live = false; cancelAnimationFrame(frame) }
  }, [])
  return <ForegroundTabs {...props} renderer={optics?.getGlassEngine} />
}

const byId = id => document.getElementById(id)
function setting(key, fallback) {
    try { return JSON.parse(localStorage.getItem('pabu.v3.' + key)) ?? fallback }
    catch { return fallback }
}

// 图标请求、私网判定、失败回退和缓存仍由现有加载器负责。
const release=document.querySelector('meta[name="pabu-version"]')?.content

// 只取已加载的本地 Blob。透明深色单色标识在深背景上使用中性衬底。
function measureMark({currentTarget:image}) {
    delete image.dataset.darkMark
    if (!image.src.startsWith('blob:')) return
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=16
    const ctx=canvas.getContext('2d')
    if (!ctx) return
    try {
        ctx.drawImage(image,0,0,16,16)
        const pixels=ctx.getImageData(0,0,16,16).data
        let solid=0, clear=0
        for(let i=0;i<pixels.length;i+=4){
            const r=pixels[i],g=pixels[i+1],b=pixels[i+2],a=pixels[i+3]
            if(a<32)clear++
            if(!a)continue
            const high=Math.max(r,g,b)
            if(high>92||high-Math.min(r,g,b)>24)return
            if(a>=160)solid++
        }
        if(solid && clear>=8)image.dataset.darkMark=''
    } catch { /* 无法读取像素时保持原图 */ }
}

function Logo({app, site}) {
    const host = useRef(null)
    useEffect(() => {
        const element = host.current
        const bookmark = app.createBookmark(site, 0, 0)
        const image = bookmark.querySelector('img')
        if (!image) return
        image.addEventListener('load',measureMark)
        element.replaceChildren(image, image.nextElementSibling)
        app.ensureBookmarkIcons().then(() => {
            if (!image.isConnected) return
            // The image starts hidden. Observe its visible bookmark container instead.
            if (image.dataset.iconMode==='auto' && app.bookmarkIconIsPrivate(new URL(image.dataset.bookmarkUrl))) {
                image.dataset.iconMode='local'
            }
            if (app.bookmarkIconObserver) app.bookmarkIconObserver.observe(element)
            else app.queueBookmarkIcon(image, 0)
        }).catch(() => {})
        return () => {
            app.bookmarkIconObserver?.unobserve(element)
            app.cancelBookmarkIcon?.(image)
            const url = app.bookmarkIconObjectUrls?.get(image)
            if (url) URL.revokeObjectURL(url)
            image.removeEventListener('load',measureMark)
            image.onload = image.onerror = null
            element.replaceChildren()
        }
    }, [site.url, site.iconUrl, site.title, site.refresh])
    return <span ref={host} className="logo bookmark"/>
}

function revealEditControl(box,button){
    const viewport=box.getBoundingClientRect()
    const group=button.closest('.editTab')?.getBoundingClientRect()
    const rect=group && group.width<=box.clientWidth-8 ? group : button.getBoundingClientRect()
    if(rect.left<viewport.left+4)box.scrollLeft+=rect.left-viewport.left-4
    else if(rect.right>viewport.right-4)box.scrollLeft+=rect.right-viewport.right+4
}

function CategoryStrip({children,editing,active}){
    const bar=useRef(null)
    const [edges,setEdges]=useState(0)
    const [arrows,setArrows]=useState(false)
    useLayoutEffect(()=>{
        const mouse=matchMedia('(pointer:fine) and (min-width:390px)')
        const updatePointer=()=>setArrows(mouse.matches)
        updatePointer()
        mouse.addEventListener('change',updatePointer)
        const strip=bar.current
        const box=strip.querySelector('.category')
        const track=box.firstElementChild
        // 用移除箭头后的宽度判断溢出，窗口变宽时不会被箭头自身占位卡住。
        let limit=0, previous=-1
        const check=()=>{
            const left=box.scrollLeft
            const next=limit>0?((left>1?1:0)|(limit-left>1?2:0)):0
            if(next!==previous){previous=next;setEdges(next)}
        }
        const measure=()=>{
            limit=track.getBoundingClientRect().width>strip.clientWidth+1 ? box.scrollWidth-box.clientWidth : 0
            check()
        }
        const observer=new ResizeObserver(()=>{
            // 吸顶、箭头和目录都会占用空间，按剩余宽度限制长标题。
            const room=Math.max(24,box.clientWidth-36)+'px'
            if(box.style.getPropertyValue('--label-room')!==room)box.style.setProperty('--label-room',room)
            const selected=box.querySelector('[aria-checked=true]')
            if(selected)revealEditControl(box,selected)
            measure()
        })
        for(const node of [strip,box,track])observer.observe(node)
        box.addEventListener('scroll',check,{passive:true})
        measure()
        return ()=>{observer.disconnect();box.removeEventListener('scroll',check);mouse.removeEventListener('change',updatePointer)}
    },[editing])
    useLayoutEffect(()=>{
        const box=bar.current.querySelector('.category')
        const selected=box.querySelector('[aria-checked=true]')
        if(selected && editing)revealEditControl(box,selected)
    },[active,editing])
    const overflow=arrows&&edges!==0
    function scroll(dir){
        const box=bar.current.querySelector('.category')
        const view=box.getBoundingClientRect()
        const items=Array.from(box.querySelectorAll('button'))
        const next=dir>0 ? items.find(b=>b.getBoundingClientRect().right>view.right+1)
            : items.reverse().find(b=>b.getBoundingClientRect().left<view.left-1)
        if(next)revealEditControl(box,next)
        else box.scrollLeft=dir>0?box.scrollWidth:0
    }
    return <div className="categoryStrip" ref={bar} data-edges={edges}>
        {overflow&&<button aria-label="向左滚动分类" disabled={!(edges&1)} onClick={()=>scroll(-1)}><Icon id="left"/></button>}
        {children}
        {overflow&&<button aria-label="向右滚动分类" disabled={!(edges&2)} onClick={()=>scroll(1)}><Icon id="right"/></button>}
    </div>
}

function Brand() {
    return <div className="brand"><svg viewBox="0 0 24 26" fill="none" aria-hidden="true">
        <path d="M2 23V10C2 -1 21 -1 21 10C21 20 7 21 7 13C7 9 10 8 13 8" stroke="currentColor" strokeWidth="3.85" strokeLinecap="round"/>
    </svg>Pabu</div>
}

function LayoutChoices({label,options,value,onChange,disabled=false}){
    return <div className="layoutChoices" role="group" aria-label={label}>
        {options.map(([icon,name],i)=><button key={icon} type="button" aria-pressed={value===!!i}
            disabled={disabled} onClick={()=>{if(value!==!!i)onChange(!!i)}}>
            <Icon id={icon}/>{name}{value===!!i&&<Icon id="check"/>}
        </button>)}
    </div>
}

function LayoutSample({wall,custom,clock,directory,icons}){
    return <div className="wallSample" style={{background:wall.background}}>
        <span>{custom?'自定义壁纸':'晨山'}</span>
        <div className="sampleScene" aria-hidden="true">
            {clock&&<Clock compact preview/>}
            <div className="sampleQuery"><Icon id="search"/></div>
            <div key={String(directory)+icons} className={directory?'sampleList':'sampleGrid'}>
                {['book','web','image','edit','sync','share'].map(icon=><i key={icon}>
                    {icons&&<Icon id={icon}/>}<b/>
                </i>)}
            </div>
        </div>
    </div>
}

// 切换面板时先按新内容排版，再从上一个面板的高度展开，保留原有焦点和滚动恢复。
function usePanelMotion(modal,panel){
    const last=useRef(null)
    useLayoutEffect(()=>{
        const depth={'多端同步':1,'新建同步空间':2,'偏好设置':1,'外观与布局':2,'管理引擎':2,'导航备份':2,'添加引擎':3,'编辑引擎':3,'删除引擎':4}
        const d=modal.current,previous=last.current
        if(!depth[panel]||matchMedia('(prefers-reduced-motion:reduce)').matches){
            last.current=null
            return
        }
        const height=d.offsetHeight
        last.current={depth:depth[panel],height}
        if(!previous)return
        const offset=previous.depth>depth[panel]?-18:18
        const slide=d.querySelector('article').animate([{opacity:.4,translate:offset+'px 0'},{opacity:1,translate:'0 0'}],
            {duration:210,easing:'cubic-bezier(.2,.8,.25,1)'})
        const size=d.animate([{height:previous.height+'px'},{height:height+'px'}],
            {duration:235,easing:'cubic-bezier(.2,.85,.25,1)'})
        return ()=>{
            // 快速返回时，从屏幕上实际显示的高度反向过渡。
            if(size.playState==='running')last.current.height=d.offsetHeight
            size.cancel()
            slide.cancel()
        }
    },[panel])
}

function CategoryPicker({categories,active,choose}){
    const [query,setQuery]=useState('')
    const list=useRef(null)
    const term=query.trim().toLowerCase()
    const matches=[{id:null,name:'全部'},...categories].filter(c=>c.name.toLowerCase().includes(term))
    useLayoutEffect(()=>{
        const box=list.current
        const row=box.querySelector('[aria-pressed=true]')
        box.scrollTop=term||!row?0:row.offsetTop-(box.clientHeight-row.offsetHeight)/2
    },[term,active])
    return <div className="stack categoryFinder" onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return
        const rows=[...list.current.children].filter(el=>el.tagName==='BUTTON')
        if(e.key==='Enter'&&e.target.type==='search'){
            e.preventDefault()
            rows[0]?.click()
        }else if(rows.length&&['ArrowDown','ArrowUp'].includes(e.key)){
            e.preventDefault()
            const i=rows.indexOf(e.target)
            const next=e.key==='ArrowDown'?i+1:i<0?-1:i-1
            rows[(next+rows.length)%rows.length].focus()
        }
    }}>
        <input type="search" aria-label="查找分类" placeholder="查找分类" value={query} onChange={e=>setQuery(e.target.value)}/>
        <div className="categoryOptions" ref={list}>
            {matches.map(c=><button key={c.id===null?'all':'c:'+c.id} aria-pressed={active===c.id} onClick={()=>choose(c.id)}>
                {c.name}{active===c.id&&<Icon id="check"/>}
            </button>)}
            {!matches.length&&<small role="status">没有匹配的分类</small>}
        </div>
    </div>
}

function CategoryField({categories,initial}){
    const [selected,setSelected]=useState(initial)
    const [created,setCreated]=useState('')
    const [open,setOpen]=useState(false)
    const [search,setSearch]=useState('')
    const trigger=useRef(null)
    const query=search.trim()
    const choices=categories.filter(c=>c.name.toLowerCase().includes(query.toLowerCase()))
    const canCreate=query && query!=='全部' && categories.length<100 && !categories.some(c=>c.name.trim()===query)
    function close(){
        setOpen(false)
        setSearch('')
        trigger.current.focus({preventScroll:true})
    }
    function choose(id,name=''){
        setSelected(id)
        setCreated(name)
        close()
    }
    return <div className="categoryField" onBlur={e=>{
        if(!e.currentTarget.contains(e.relatedTarget)){setOpen(false);setSearch('')}
    }} onKeyDown={e=>{
        if(!open||e.nativeEvent.isComposing)return
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
        const controls=[...e.currentTarget.querySelectorAll('.categoryMenu button')]
        const index=controls.indexOf(e.target)
        if(e.key==='Enter'&&e.target.type==='search'){
            e.preventDefault()
            controls[0]?.click()
        }else if(controls.length&&['ArrowDown','ArrowUp'].includes(e.key)){
            e.preventDefault()
            const next=e.key==='ArrowDown'?index+1:index<0?controls.length-1:index-1
            controls[(next+controls.length)%controls.length].focus()
        }
    }}>
        <input type="hidden" name="category" value={selected}/>
        {created&&<input type="hidden" name="newCategory" value={created}/>}
        分类
        <button type="button" className="categoryChoice" aria-label={'分类，'+(created||categories.find(c=>c.id===selected)?.name||'请选择')} ref={trigger} aria-expanded={open}
            onClick={()=>open?close():setOpen(true)}>
            <Icon id="list"/><span>{created?'新建 · '+created:categories.find(c=>c.id===selected)?.name}</span><Icon id="right"/>
        </button>
        {open&&<div className="categoryMenu">
            <input autoFocus type="search" maxLength={200} value={search} aria-label="搜索或新建分类"
                placeholder="搜索或新建分类" onChange={e=>setSearch(e.target.value)}/>
            <div className="categoryOptions" onMouseDown={e=>{if(e.target.closest('button'))e.preventDefault()}}>
                {choices.map(c=><button key={c.id} type="button" aria-pressed={selected===c.id}
                    onClick={()=>choose(c.id)}>{c.name}{selected===c.id&&<Icon id="check"/>}</button>)}
                {canCreate&&<button type="button" className="newCategory" onClick={()=>choose('',query)}><Icon id="plus"/>新建「{query}」</button>}
                {!choices.length&&!canCreate&&<small>没有匹配的分类，请更换名称</small>}
            </div>
        </div>}
    </div>
}

function BookmarkFields({app,current,config,categoryId}){
    const [name,setName]=useState(current?.name??'')
    const [url,setUrl]=useState(current?.url??'')
    const [icon,setIcon]=useState(current?.iconUrl??'')
    const [preview,setPreview]=useState(null)
    const [iconsReady,setIconsReady]=useState(()=>!!app.canRediscoverIcon)
    useEffect(()=>{
        if(!iconsReady&&current&&config.showBookmarkIcons){
            let live=true
            app.ensureBookmarkIcons().then(()=>{if(live)setIconsReady(!!app.canRediscoverIcon)}).catch(()=>{})
            return ()=>{live=false}
        }
    },[app,iconsReady,!!current,config.showBookmarkIcons])
    const address=url.trim(),iconUrl=icon.trim()
    const valid=address&&!app.bookmarkFieldError(['预览',address,iconUrl])
    const host=valid?new URL(address).hostname:''
    useEffect(()=>{
        if(!valid||!config.showBookmarkIcons){setPreview(null);return}
        // 自动发现只需站点源，输入框中的路径、查询和片段不参与预览。
        const timer=setTimeout(()=>setPreview({address,url:new URL(address).origin,iconUrl,title:host}),420)
        return ()=>clearTimeout(timer)
    },[address,iconUrl,config.showBookmarkIcons,valid])
    return <>
        <div className="bookmarkSummary" aria-hidden="true">
            {config.showBookmarkIcons&&preview?.address===address&&preview.iconUrl===iconUrl
                ?<Logo app={app} site={preview}/>:<Icon id="book"/>}
            <div><b>{name.trim()||host||'新书签'}</b><small>{host||'输入网址后预览'}</small></div>
        </div>
        <label>名称<input name="name" required maxLength={200} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>网址<input name="url" required maxLength={4096} inputMode="url" placeholder="https://example.com" value={url} onChange={e=>setUrl(e.target.value)}/></label>
        <CategoryField categories={config.categories} initial={current?.category??categoryId??config.categories[0]?.id??''}/>
        <details className="iconDetails">
            <summary><Icon id="image"/>图标设置<small>{iconUrl?'自定义':'自动发现'}</small><Icon id="right"/></summary>
            <label>图标地址（可选）<input name="icon" placeholder="留空自动发现" maxLength={2048} value={icon} onChange={e=>setIcon(e.target.value)}/></label>
            {current&&config.showBookmarkIcons&&<label className="tick">应用并刷新图标<input type="checkbox" name="refresh" role="switch"/></label>}
            {current&&config.showBookmarkIcons&&valid&&iconsReady&&app.canRediscoverIcon(address,iconUrl)&&
                <label className="tick">本次由服务端重新发现公网图标<input type="checkbox" name="rediscover" role="switch"/></label>}
        </details>
    </>
}

function BackupPanel({app,config,editing,dismiss,back,fromSync}){
    const [tab,setTab]=useState(0)
    const file=useRef(null)
    const point=app.localCheckpoint
    const actions=[
        [['恢复 JSON','预览配置或同步恢复包，再确认替换','.json'],
         ['合并 HTML','追加浏览器书签，跳过重复和无效链接','.html,.htm']],
        [['导出 JSON','包含分类、链接和导航设置','localExportBtn'],
         ['导出 HTML','仅包含分类和链接','localHtmlBtn']],
        [...(point?[['恢复此版本','查看恢复后的书签','localCheckpointRestore'],
                    ['导出恢复点','保存为独立的 JSON 文件','localCheckpointExport']]:[]),
         ...(app.localPrevious?[['撤销上一操作','预览最近一次保存前的导航','localUndoBtn']]:[]),
         ['恢复站点默认导航','预览站点配置后再替换本机导航','localResetBtn']]
    ]
    function choose(accept){
        if(!app.canEditHome())return
        file.current.accept=accept
        file.current.click()
    }
    return <div className="stack backupPanel">
        <div className="backupTabs" role="group" aria-label="备份操作" style={{'--tab':tab}}>
            {['导入','导出','恢复'].map((name,i)=><button key={name} aria-pressed={tab===i}
                onClick={()=>setTab(i)}>{name}</button>)}
        </div>
        <input type="file" hidden ref={file} onChange={e=>{
            const source=e.target.files?.[0]
            e.target.value=''
            if(source&&app.canEditHome()){dismiss();app.importLocalNavigation(source)}
        }}/>
        <div className="backupBody" key={tab}>
            {tab===0?<button className="choose" onClick={()=>choose('.json,.html,.htm')}>
                <Icon id="importFile"/><b>选择文件</b><small>JSON、恢复包或 HTML · 上限 1 MiB</small>
            </button>:<div className="backupSummary">
                <Icon id={tab===1?'share':'history'}/>
                <div>{tab===1?<><b>{editing?'当前草稿':'本机导航'}</b><small>{app.navigationCounts(config)}</small></>
                    :point?<><b>本机恢复点</b><small>{new Date(point.savedAt).toLocaleString('zh-CN')}</small>
                        <small>{app.navigationCounts(point.config)}</small></>
                    :<><b>暂无本机恢复点</b><small>确认导入或恢复默认导航时，会保留此前的版本。</small></>}</div>
            </div>}
            <div className="rows settingsRows">{actions[tab].map(([label,sub,id])=>
                <button key={id} onClick={()=>{
                    if(!app.canEditHome())return
                    if(id.startsWith('.'))return choose(id)
                    // 下载没有可靠的取消回调，保留当前页签。只有进入替换预览才退出。
                    if(!['localExportBtn','localHtmlBtn','localCheckpointExport'].includes(id))dismiss()
                    byId(id).click()
                }}><span><b>{label}</b><small>{sub}</small></span><Icon id="right"/></button>)}</div>
        </div>
        <button className="plain" onClick={back}>{editing?'返回编辑':fromSync?'返回同步':'返回设置'}</button>
    </div>
}

function Home({app,root,revision,onReady}) {
    const updater=useRef(null)
    const [upgrade,setUpgrade]=useState({})
    useEffect(()=>{
        if(!release)return
        const monitor=monitorUpdates(release,setUpgrade)
        updater.current=monitor
        monitor.start()
        return ()=>monitor.stop()
    },[])
    function applyUpdate(){
        updater.current.apply(()=>{
            if(editing||engineDirty||engineBusy||pendingSave||iconBusy||wallBusy||
                (panel&&panel!=='偏好设置')||input.current?.querySelector('input')?.value)
                return '请先完成当前操作并清空输入，再更新'
            return refreshBlock(app)
        })
    }
    const [panel,setPanel] = useState('')
    const backupFromSync=useRef(false)
    const returns=useRef(new Map())
    const editRequest=useRef({sequence:0})
    function show(next,source){
        if(next==='导航备份')backupFromSync.current=panel==='多端同步'
        editRequest.current={sequence:0}
        if(panel&&next&&panel!==next){
            const trigger=(source?.element||root.activeElement)?.dataset.returnKey
            if(trigger)returns.current.set(panel,{trigger,top:source?.top??modal.current.scrollTop})
        }
        if(panel==='删除引擎'&&next!=='编辑引擎')returns.current.delete('编辑引擎')
        if(!next)returns.current.clear()
        setPanel(next)
    }
    const [group,filter] = useState(null)
    const [fold,collapse] = useState([])
    const searchText=useRef('')
    const navigatedResults=useRef(false)
    const [hint,suggest] = useState('')
    const [searchKey,resetSearch] = useState(0)
    const [prefs,update] = useState(() => ({
        dir:setting('dir',false),
        clock:setting('clock',document.documentElement.dataset.showClock !== 'false')
    }))
    function change(key,value) {
        update(prev=>({...prev,[key]:value}))
        try {localStorage.setItem('pabu.v3.'+key,JSON.stringify(value))} catch {}
    }
    const [custom,setCustom]=useState(null)
    const [wallBusy,setWallBusy]=useState(false)
    const [wallError,setWallError]=useState('')
    const wallpaper=useRef(null)
    useEffect(()=>{
        const service=watchWallpaper((record,url)=>{
            if(!record)return setCustom(null)
            const tint=zone=>'rgb('+(zone.light?'255 255 255':'0 0 0')+' / '+zone.opacity+')'
            const {upper,lower}=record
            // For matching ink keep at least the required opacity on each side.
            // Opposite inks crossfade, with local halos inside the transition.
            const middle=upper.light===lower.light ? tint(upper.opacity>lower.opacity?upper:lower)+' 50%,' : ''
            const shade='linear-gradient('+tint(upper)+' 38%,'+middle+tint(lower)+' 62%)'
            setCustom({pixels:record.pixels,ratio:record.ratio,background:shade+',url('+url+') center/cover #172332',
                upper:record.upper.light,lower:record.lower.light})
        },setWallError)
        wallpaper.current=service
        return ()=>service.close()
    },[])
    async function changeWall(file){
        setWallError('')
        setWallBusy(true)
        try {await wallpaper.current.change(file)}
        finally {setWallBusy(false)}
    }
    const wallId=custom?'custom':'sky'
    const wall=custom||walls.sky
    const modal=useRef(null), input=useRef(null)
    const editing=app.editLayout && !!app.localSettingsDraft
    const [pick,select]=useState(null)
    const [removing,confirmRemoval]=useState(false)
    const drag=useRef(null)
    const config=editing?app.localSettingsDraft:app.config, engine=app.selectedEngine(), quick=app.nextSearchEngine
    const verifiedAt=app.syncVerified?.at
    const sync=syncBadge(app,navigator.onLine,Date.now())
    const [draftDir,setDraftDir]=useState(null)
    const directory=editing ? draftDir??prefs.dir : prefs.dir
    const beforeEdit=useRef(null)
    useLayoutEffect(()=>{
        if(editing)beforeEdit.current={group,fold,config:app.config}
        else {
            setDraftDir(null)
            if(beforeEdit.current?.config===app.config){
                filter(beforeEdit.current.group)
                collapse(beforeEdit.current.fold)
            }
            beforeEdit.current=null
            fail('')
        }
    },[editing])
    useLayoutEffect(()=>()=>drag.current?.cancel(),[editing,directory,config,group,panel])
    useEffect(()=>{
        const refresh=()=>redraw(n=>n+1)
        const timer=sync.state==='synced'?setTimeout(refresh,Math.max(1,verifiedAt+SYNC_FRESH_MS-Date.now())):null
        window.addEventListener('online',refresh)
        window.addEventListener('offline',refresh)
        document.addEventListener('visibilitychange',refresh)
        return ()=>{
            clearTimeout(timer)
            window.removeEventListener('online',refresh)
            window.removeEventListener('offline',refresh)
            document.removeEventListener('visibilitychange',refresh)
        }
    },[sync.state,verifiedAt])
    const data=useMemo(()=>({
        engines:config.searchEngines,
        sites:config.categories.flatMap(c=>c.bookmarks.map(b=>({...b,name:b.title,group:c.name,category:c.id,refresh:app.iconUpdates?.get(b)})))
    }),[config,revision])
    useLayoutEffect(()=>{
        const html=document.documentElement
        html.dataset.v3Look='liquid'
        html.dataset.v3Wall=wallId
        html.style.setProperty('--v3-scene',wall.background)
        if(wall.ratio)html.style.setProperty('--v3-ratio',String(wall.ratio))
        return ()=>{
            delete html.dataset.v3Look
            delete html.dataset.v3Wall
            html.style.removeProperty('--v3-scene')
            html.style.removeProperty('--v3-ratio')
        }
    },[wall,wallId])
    // The scene stays fixed while individual captions and marks scroll.
    // Observe boundary crossings without measuring every tile on scroll.
    useLayoutEffect(()=>{
        if(!custom || custom.upper===custom.lower)return
        const screen=root.querySelector('.screen')
        const elements=screen.querySelectorAll([
            '.clock time,.clock p,footer small,footer button,.empty',
            '.directory .site :is(.label,.logo)',
            '.screen:not(.textOnly) main:not(.editing)>section>.site :is(.label,.logo)'
        ].join(','))
        let observer,band,height
        const edges=new Set()
        function paint(target,box,intersects){
            const light=intersects && box.top+box.height/2<height/2 ? custom.upper : custom.lower
            const ink=light?'dark':'light'
            if(target.dataset.ink!==ink)target.dataset.ink=ink
        }
        // 顶边和中线可能有相同的交叉比例。恰好位于中线时，继续滚动也未必跨阈值。
        // 只复核上次被观察区边缘裁切的元素，先读完几何再更新颜色。
        function checkEdges(targets=edges){
            if(!targets.size)return
            const boxes=Array.from(targets,target=>[target,target.getBoundingClientRect()])
            for(const [target,box] of boxes)paint(target,box,box.bottom>=0 && box.top<=height/2)
        }
        function onScroll(){checkEdges()}
        // 断开后仍可能送达上一轮的记录。只接受当前观察器中每个元素最新的采样。
        function watch(callback,options){
            const times=new WeakMap()
            const current=new IntersectionObserver(entries=>{
                if(current!==observer && current!==band)return
                callback(entries.filter(({target,time})=>{
                    if(time<times.get(target))return false
                    times.set(target,time)
                    return true
                }))
            },options)
            return current
        }
        function track(){
            if(height===innerHeight)return checkEdges()
            height=innerHeight
            observer?.disconnect()
            band?.disconnect()
            edges.clear()
            // 壁纸固定在当前文档视口。嵌入时默认观察根却是最外层视口。
            const viewport=screen.ownerDocument
            const middle=innerHeight/2
            observer=watch(entries=>{
                // 边缘记录可能早于最近一次滚动。按批次读取当前位置，避免用旧矩形覆盖字色。
                const partial=new Set()
                for(const {target,isIntersecting,intersectionRatio} of entries){
                    if(isIntersecting && intersectionRatio<1){
                        edges.add(target)
                        partial.add(target)
                    }else{
                        edges.delete(target)
                        partial.delete(target)
                    }
                }
                checkEdges(partial)
                for(const {target,isIntersecting,boundingClientRect:box} of entries){
                    if(!partial.has(target))paint(target,box,isIntersecting)
                }
            },{root:viewport,rootMargin:'0px 0px -'+middle+'px 0px',threshold:[0,.5,1]})
            band=watch(entries=>{
                for(const {target,isIntersecting} of entries)target.toggleAttribute('data-seam',isIntersecting)
            },{root:viewport,rootMargin:'-'+innerHeight*.38+'px 0px'})
            elements.forEach(el=>{
                observer.observe(el)
                band.observe(el)
            })
        }
        track()
        window.addEventListener('scroll',onScroll,{passive:true})
        window.addEventListener('resize',track)
        return ()=>{
            observer.disconnect()
            band.disconnect()
            observer=band=null
            edges.clear()
            window.removeEventListener('scroll',onScroll)
            window.removeEventListener('resize',track)
            elements.forEach(el=>{
                el.removeAttribute('data-ink')
                el.removeAttribute('data-seam')
            })
        }
    },[root,custom,editing,directory,data,group,fold,prefs.clock])
    const [compactHint,setCompactHint]=useState(()=>innerWidth<=400)
    useEffect(()=>{
        const update=()=>setCompactHint(innerWidth<=400)
        window.addEventListener('resize',update)
        return ()=>window.removeEventListener('resize',update)
    },[])
    async function withEditDraft(apply){
        const panelRequest=editRequest.current
        const sequence=++panelRequest.sequence
        const isCurrent=()=>editRequest.current===panelRequest&&sequence===panelRequest.sequence
        const opening=app.editLayout?app.localSettingsDraft:app.enterEditLayout(isCurrent)
        const draft=app.editLayout?app.localSettingsDraft:await opening
        if(isCurrent()&&app.editLayout&&draft&&draft===app.localSettingsDraft&&!app.localSettingsSaving)apply(draft)
    }
    const active=!directory&&config.categories.some(c=>c.id===group)?group:null
    const categories=config.categories.filter(c=>active===null||active===c.id)
    const list=useMemo(()=>{
        const items=data.sites.filter(s=>active===null||s.category===active)
        if(!directory&&active===null)items.sort((a,b)=>(a.allRank??Infinity)-(b.allRank??Infinity))
        return items
    },[data,active,directory])
    const grouped=useMemo(()=>directory?groupSites(list):null,[directory,list])
    const layers=useMemo(()=>[
        {label:'本地书签',value:'local',icon:<Icon id="book"/>,items:data.sites.map(s=>({
            value:s.id,label:s.name,description:s.group,keywords:[s.group,s.url]}))},
        {label:engine.name,value:'web',icon:<Icon id="web"/>,search:async q=>{
            // 本站领取链接包含凭据，不能把它作为网页搜索目标。
            if(/^https?:\/\//i.test(q.trim())&&app.parsePickup(q))return []
            return [{label:'搜索网页「'+q+'」',value:q}]
        }}
    ],[data,engine,app])
    function query(value) {
        navigatedResults.current=false
        searchText.current=value.trim()
        suggest(value.startsWith('>')?'text':value.startsWith('》')?'file':app.resolvePickup(value).active?'pickup':'')
    }
    function clear() { query(''); resetSearch(n=>n+1) }
    function openShare(path) {
        const raw=input.current.querySelector('input').value
        const pickup=path==='pickup'?app.resolvePickup(raw).pickup:null
        app.openShareWorkspace(pickup?'receive':path,pickup)
        if(path==='text' && raw.startsWith('>')) {
            const editor=app.workspace.querySelector('textarea')
            if (editor.value) return
            editor.value=raw.slice(1)
        }
        if(path===hint){
            // 清空会重建搜索框，关闭时再从当前容器取节点。
            app.shareFocus=()=>input.current?.querySelector('input')
            clear()
        }
    }
    function action(item,layer) {
        if(layer.value==='web'){
            byId('searchInput').value=item.value
            app.search()
        } else {
            const site=data.sites.find(s=>s.id===item.value)
            if(site) window.open(site.url,'_blank','noopener,noreferrer')
        }
        query('')
    }
    const pendingRail=useRef(null)
    const keyPosition=useRef(null)
    const refreshRail=useRef(null)
    // 短列表只限制当前落点。连续切换时保留阅读位置，离开落点后以实际滚动为准。
    const clippedRail=useRef(null)
    function railSnapshot(){
        const rail=root.querySelector('.rail')
        const saved=clippedRail.current
        const left=rail.querySelector('.category').scrollLeft
        // 滚动落点可能被取整，吸顶栏仍有不足一像素的偏差。
        if(saved?.landed===window.scrollY)return {top:0,y:saved.requested,left}
        return {top:rail.getBoundingClientRect().top,y:window.scrollY,left}
    }
    function switchGroup(id) {
        pendingRail.current={...(keyPosition.current||railSnapshot())}
        // 受控标签会忽略与已提交值相同的请求，下一次按键前同步选中值和位置。
        flushSync(()=>{
            if(searchText.current) clear()
            filter(id)
            show('')
        })
        // 重复选择可能没有产生布局提交，不让旧坐标影响下一次渲染。
        pendingRail.current=null
    }
    function pickEngine(id) {
        const option=[...byId('engineDropdown').querySelectorAll('.engine-option')].find(x=>x.dataset.id===id)
        option?.click()
        dismiss()
        input.current.querySelector('input')?.focus({preventScroll:true})
    }
    const [issue,setIssue]=useState('')
    const [leaveTarget,setLeaveTarget]=useState(null)
    const previousFocus=useRef(null)
    const originalFields=useRef('')
    const closingPicker=useRef(null)
    function fields(){
        const form=modal.current.querySelector('form')
        return form ? JSON.stringify([...new FormData(form)]) : ''
    }
    function closePicker(){
        const d=modal.current
        if(closingPicker.current)return
        if(matchMedia('(prefers-reduced-motion:reduce)').matches)return leaveForm()
        const dy=d.hasAttribute('data-up')?3:-3
        const exit=d.animate([{opacity:1},{opacity:0,translate:'0 '+dy+'px'}],{duration:100,easing:'ease-in'})
        closingPicker.current=exit
        exit.onfinish=()=>{
            closingPicker.current=null
            if(d.open&&d.classList.contains('picker'))leaveForm()
        }
    }
    function cancelPanel(event){
        event.preventDefault()
        if(panel==='切换引擎')return closePicker()
        if(leaveTarget!==null)return setLeaveTarget(null)
        if(removing)return confirmRemoval(false)
        if(panel==='切换引擎')return closePicker()
        const parent={
            '添加引擎':'管理引擎','编辑引擎':'管理引擎','删除引擎':'编辑引擎',
            '新建同步空间':'多端同步'
        }
        leaveForm(parent[panel]||'')
    }
    function leaveForm(next=''){
        if(leaveTarget!==null)return setLeaveTarget(null)
        if(fields()===originalFields.current)return show(next)
        previousFocus.current={element:root.activeElement,top:modal.current.scrollTop}
        setLeaveTarget(next)
    }
    useLayoutEffect(()=>{
        if(leaveTarget!==null){
            modal.current.scrollTop=0
            modal.current.querySelector('[data-continue]')?.focus({preventScroll:true})
        }else if(previousFocus.current){
            modal.current.scrollTop=previousFocus.current.top
            previousFocus.current.element?.focus({preventScroll:true})
            previousFocus.current=null
        }
    },[leaveTarget])
    useLayoutEffect(()=>{
        if(panel!=='修改书签')return
        const button=modal.current.querySelector('[data-removal]')
        button?.focus({preventScroll:true})
        button?.scrollIntoView({block:'nearest'})
    },[removing])
    function dismiss(){modal.current.close();show('')}
    function connect(){dismiss();app.openSyncDialog()}
    const [categoryId,chooseCategory]=useState(null)
    const categoryIndex=config.categories.findIndex(c=>c.id===categoryId)
    const category=config.categories[categoryIndex]
    function changeCategory(name){
        try{
            app.changeDraftCategory(config,categoryId,name,category)
            if(name===null&&active===categoryId)filter(null)
            show('')
        }catch(error){setIssue(error.message)}
    }
    const [engineId,setEngineId]=useState(null)
    // 偏好设置只暂存引擎，整页编辑继续使用原导航草稿。
    const [engineSession,setEngineSession]=useState(null)
    const [engineBusy,setEngineBusy]=useState(false)
    const engineDraft=engineSession?.draft??(editing?config:null)
    const selected=engineDraft?.searchEngines.find(item=>item.id===engineId)
    function engineKey(value){
        return JSON.stringify([value.searchEngine,value.searchEngines])
    }
    const engineDirty=!!engineSession&&engineKey(engineDraft)!==engineSession.base
    function openEngines(){
        if(!app.canEditHome()||app.localPending||app.localSettingsSaving||iconBusy)return
        if(!app.editLayout){
            const {searchEngine,searchEngines}=app.config
            setEngineSession({
                base:engineKey(app.config),connection:app.syncConnEpoch,reset:app.syncResetEpoch,
                draft:{searchEngine,searchEngines:structuredClone(searchEngines)}
            })
        }
        show('管理引擎')
    }
    function engineWritable(){
        if(!engineDraft||engineBusy||app.localSettingsSaving||!app.canEditHome())return false
        return engineSession?!app.editLayout:app.editLayout&&engineDraft===app.localSettingsDraft
    }
    function closeEngineList(next='偏好设置'){
        if(engineBusy)return
        if(!engineDirty)return finishEngines(next)
        previousFocus.current={element:root.activeElement,top:modal.current.scrollTop}
        setLeaveTarget(next)
    }
    function finishEngines(next='偏好设置'){
        setEngineSession(null)
        show(next)
    }
    function requestClose(event){
        if(engineSession&&panel==='管理引擎'&&leaveTarget===null){
            event?.preventDefault()
            return closeEngineList('')
        }
        if(event)return cancelPanel(event)
        leaveForm(engineSession?'管理引擎':'')
    }
    async function saveEngines(){
        if(!engineWritable()||app.localPending||app.storagePaused){
            setIssue('当前无法保存，请检查编辑权限和本机存储后重试')
            return
        }
        if(!engineDirty)return finishEngines()
        if(app.syncConnEpoch!==engineSession.connection||app.syncResetEpoch!==engineSession.reset){
            setIssue('同步连接已变化，请取消后重新打开')
            return
        }
        if(engineKey(app.config)!==engineSession.base){
            setIssue('搜索引擎已在其他位置更改，请取消后重新打开')
            return
        }
        const candidate={...app.config,...engineDraft}
        setEngineBusy(true)
        setIssue('')
        try{
            window.NavigationSchema.validate(candidate)
            const saving=app.saveLocalNavigation(candidate)
            if(!await saving)throw Error(app.localError||'搜索引擎未能保存')
            if(app.localQueue!==saving||engineKey(app.config)!==engineSession.base){
                setIssue('保存期间导航已变化，请重新打开核对引擎')
                return
            }
            app.config={...app.config,...engineDraft}
            if(!engineDraft.searchEngines.some(e=>e.id===app.nextSearchEngine))app.nextSearchEngine=null
            app.renderEngines()
            finishEngines()
        }catch(error){
            setIssue(error.message)
        }finally{
            setEngineBusy(false)
        }
    }
    const [,redraw]=useState(0)
    const [failure,fail]=useState('')
    const [iconBusy,setIconBusy]=useState(false)
    const pendingSave=(panel==='偏好设置'||panel==='外观与布局')&&app.localPending ? app.localQueue : null
    useEffect(()=>{
        // 普通写入结束时 localPending 递减，但成功路径不一定重新渲染首页。
        if(!pendingSave)return
        let active=true
        pendingSave.then(()=>{if(active)redraw(n=>n+1)})
        return ()=>{active=false}
    },[pendingSave])
    async function toggleIcons(value){
        if(!app.canEditHome()||app.editLayout||app.localPending||app.localSettingsSaving)return
        const previous=app.config
        const candidate={...previous,showBookmarkIcons:value}
        setIconBusy(true)
        setIssue('')
        app.config=candidate
        try{
            app.render()
            const saving=app.saveLocalNavigation(candidate)
            app.pendingIconConfig=candidate
            if(!await saving)throw Error(app.localError||'图标设置未能保存')
        }catch(error){
            if(app.config===candidate){
                candidate.showBookmarkIcons=previous.showBookmarkIcons
                app.render()
            }
            setIssue(error.message)
        }finally{
            if(app.pendingIconConfig===candidate)app.pendingIconConfig=null
            setIconBusy(false)
        }
    }
    async function edit(section='') {
        if(!app.canEditHome()||app.localSettingsSaving)return
        if(section==='localDataDetails'){if(!iconBusy)show('导航备份');return}
        if(!app.editLayout){
            clear()
            select(null)
        }
        return withEditDraft(()=>show(section==='localEnginesDetails'?'管理引擎':''))
    }
    async function save(){
        if(!app.editLayout||app.localSettingsSaving)return
        dismiss()
        await app.saveEditSession()
        if(app.editLayout){
            fail(app.localError||byId('localSettingsError').textContent||'保存未完成')
            show('保存与恢复')
        }else{
            if(directory!==prefs.dir)change('dir',directory)
            fail('')
        }
    }
    function changeEngine(event){
        event.preventDefault()
        if(!engineWritable())return
        const form=new FormData(event.currentTarget)
        const name=String(form.get('name')).trim()
        const url=String(form.get('url')).trim().replace(/\{q\}$/,'')
        if(!name||engineDraft.searchEngines.some(e=>e!==selected&&e.name.toLowerCase()===name.toLowerCase())){
            setIssue('引擎名称为空或重复');return
        }
        // Local engine IDs must also work with older cores on plain LAN HTTP.
        const id=selected?.id ?? crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
        const item={name,url,id}
        const list=selected?engineDraft.searchEngines.map(e=>e===selected?item:e):[...engineDraft.searchEngines,item]
        const next={...app.localNavigationCandidate(),searchEngines:list,searchEngine:form.has('defaultOn')?id:engineDraft.searchEngine}
        try{window.NavigationSchema.validate(next)}catch(error){setIssue(error.message);return}
        engineDraft.searchEngines=list
        engineDraft.searchEngine=next.searchEngine
        show('管理引擎')
    }
    function moveEngine(index,delta){
        if(!engineWritable())return
        const items=engineDraft.searchEngines
        if(!items[index+delta])return
        const [item]=items.splice(index,1)
        items.splice(index+delta,0,item)
        redraw(n=>n+1)
    }
    useLayoutEffect(()=>{
        const d=modal.current
        root.host.toggleAttribute('data-modal',!!panel)
        originalFields.current=fields()
        if(panel) {
            if(!d.open)d.showModal()
            setIssue('')
            confirmRemoval(false)
            const saved=returns.current.get(panel)
            returns.current.delete(panel)
            const trigger=saved&&[...d.querySelectorAll('[data-return-key]')].find(
                el=>!el.disabled&&el.dataset.returnKey===saved.trigger)
            const target=trigger||d.querySelector(panel==='导航备份'?'.choose':['新增分类','编辑分类','添加书签','修改书签','编辑引擎','添加引擎'].includes(panel)?'input':
                panel==='管理引擎'?'.rows button':'.title button')
            d.scrollTop=trigger?saved.top:0
            target?.focus({preventScroll:true})
            if(trigger)trigger.scrollIntoView({block:'nearest',inline:'nearest'})
        }
        else d.close()
    },[panel,editing])
    usePanelMotion(modal,panel)
    const lastMode=useRef(editing)
    const railTop=useRef(0)
    const railMotion=useRef(null)
    useLayoutEffect(()=>{
        const rail=root.querySelector('.rail')
        const changed=lastMode.current!==editing
        lastMode.current=editing
        if(!changed||!rail?.animate||matchMedia('(prefers-reduced-motion: reduce)').matches)return
        const delta=railTop.current-rail.getBoundingClientRect().top
        const options={duration:260,easing:'cubic-bezier(.2,.75,.2,1)'}
        const animations=[]
        for(const node of rail.parentElement.children){
            if(node.hidden)continue
            const frames=node.classList.contains('homeIntro') ? [{opacity:0},{opacity:1}] :
                [{translate:'0 '+delta+'px'},{translate:'0 0'}]
            const animation=node.animate(frames,options)
            animations.push(animation)
            if(node===rail)railMotion.current=animation
        }
        return ()=>{
            railMotion.current=null
            animations.forEach(animation=>animation.cancel())
        }
    },[editing,root,directory])
    useLayoutEffect(()=>{
        clippedRail.current=null
        // 编辑模式会隐藏搜索区，不能沿用另一种布局的吸顶距离。
        root.querySelector('.screen').style.removeProperty('min-height')
    },[root,editing,directory])
    useLayoutEffect(()=>{
        const before=pendingRail.current
        if(!before)return
        pendingRail.current=null
        const rail=root.querySelector('.rail')
        const screen=rail.closest('.screen')
        const box=rail.querySelector('.category')
        const selected=box.querySelector('[data-glass-highlight]')?.closest('[role=radio]')||box.querySelector('[aria-checked=true]')
        if(!selected)return
        // 从紧接分类条的普通流元素测量自然位置，避免切换 sticky 或滚动祖先。
        const next=rail.nextElementSibling
        const origin=next.getBoundingClientRect().top+window.scrollY-
            parseFloat(getComputedStyle(next).marginTop)-rail.offsetHeight
        const rect=selected.getBoundingClientRect()
        const start=rect.left-box.getBoundingClientRect().left+box.scrollLeft
        const position=railPosition(before,{
            width:box.clientWidth,origin,maxY:document.documentElement.scrollHeight-innerHeight
        },{start,end:start+rect.width})
        clippedRail.current=null
        if(getComputedStyle(rail).position==='sticky'){
            const height='calc(100dvh + '+position.reserve+'px)'
            if(screen.style.minHeight!==height)screen.style.minHeight=height
            if(window.scrollY!==position.y||before.y!==position.y)window.scrollTo({top:position.y,behavior:'instant'})
            if(before.top<=0&&window.scrollY<before.y){
                clippedRail.current={requested:before.y,landed:window.scrollY}
            }
            refreshRail.current?.()
        }
        if(box.scrollLeft!==position.left)box.scrollLeft=position.left
    })
    function focusSearch(){
        const field=input.current?.querySelector('input')
        if(!field)return
        field.focus({preventScroll:true})
        window.scrollTo({top:0,behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'})
    }
    // 吸顶位置计算完成后再移动内容。只动画一个容器，避免逐个书签排队入场。
    const gridGroup=useRef(active)
    useLayoutEffect(()=>{
        const previous=gridGroup.current
        gridGroup.current=active
        if(previous===active||directory||editing||matchMedia('(prefers-reduced-motion: reduce)').matches)return
        const grid=root.querySelector('main>section')
        if(!grid?.childElementCount)return
        const arrival=grid.animate([
            {opacity:.62,translate:'0 6px'},
            {opacity:1,translate:'0 -0.6px',offset:.72},
            {opacity:1,translate:'0 0'}
        ],{duration:230,easing:'cubic-bezier(.22,.78,.3,1)'})
        return ()=>arrival.cancel()
    },[active,directory,editing,root])
    useEffect(()=>{
        const rail=root.querySelector('.rail')
        const hero=root.querySelector('.homeIntro')
        if(!rail){hero.style.removeProperty('--compact');hero.querySelector('.clock')?.style.removeProperty('--shrink');return}
        const clock=hero.querySelector('.clock')
        const reduced=window.matchMedia('(prefers-reduced-motion: reduce)')
        const ease=x=>{
            const t=Math.max(0,Math.min(1,x))
            return t*t*(3-2*t)
        }
        // 根据实际位置计算进度，不改变首屏高度，滚动途中反向也不需要重启动画。
        let frame=0, last=-1, previousClock=-1
        const slot=rail.querySelector('.compactSlot')
        const box=rail.querySelector('.category')
        const track=box?.querySelector('[role=radiogroup]')
        const screen=rail.closest('.screen')
        let sticky=false, distance=1, dirty=true, pinnedAt=Infinity
        function invalidate(){
            dirty=true
            schedule()
        }
        function update(){
            if(frame)cancelAnimationFrame(frame)
            frame=0
            const scroll=window.scrollY
            const moving=railMotion.current?.playState==='running'
            if(!sticky||clippedRail.current?.landed!==scroll)clippedRail.current=null
            // 已吸顶且仍在下方时，滚动不再需要测量。布局变化和分类切换强制刷新。
            if(!dirty&&!moving&&scroll>0&&scroll>=pinnedAt)return
            if(dirty){
                dirty=false
                sticky=getComputedStyle(rail).position==='sticky'
                if(clock)distance=Math.max(1,hero.getBoundingClientRect().top+scroll+80)
                if(slot&&track){
                    const spare=rail.clientWidth-track.getBoundingClientRect().width-50
                    // 恰好放得下的分类可能在过渡中途开始溢出，需要真实滚动范围。
                    rail.classList.toggle('near-fit',spare<(prefs.clock?82:44)+6)
                    const room=Math.max(0,spare/2)+'px'
                    if(rail.style.getPropertyValue('--side-room')!==room)rail.style.setProperty('--side-room',room)
                }
            }
            if((scroll===0||!sticky)&&screen.style.minHeight)screen.style.removeProperty('min-height')
            const y=rail.getBoundingClientRect().top
            railTop.current=y
            // translate 不触发 ResizeObserver，逐帧记录到终点，反向切换也从当前位置开始。
            if(moving)schedule()
            const pinned=sticky && y<=0
            pinnedAt=pinned&&!moving&&(!clock||scroll>=distance)?scroll:Infinity
            const progress=!sticky ? 0 : reduced.matches ? Number(pinned) : ease(1-y/112)
            if(clock){
                const shrink=sticky&&!reduced.matches ? ease(scroll/distance) : 0
                if(shrink!==previousClock)clock.style.setProperty('--shrink',String(shrink))
                previousClock=shrink
            }
            if(last===progress && rail.classList.contains('pinned')===pinned)return
            last=progress
            rail.classList.toggle('pinned',pinned)
            rail.classList.toggle('merging',progress>0)
            if(slot&&slot.inert!==(progress<.85))slot.inert=progress<.85
            rail.style.setProperty('--compact',String(progress))
            hero.style.setProperty('--compact',String(progress))
        }
        function schedule(){
            if(!frame)frame=requestAnimationFrame(update)
        }
        // 横滑后的真实可滚动宽度必须保留，避免末项被裁掉。
        function syncHorizontal(){
            const shifted=!!box?.scrollLeft
            if(shifted===rail.classList.contains('shifted'))return
            const atEnd=shifted&&box.scrollLeft+box.clientWidth>=box.scrollWidth-1
            rail.classList.toggle('shifted',shifted)
            if(atEnd)box.scrollLeft=box.scrollWidth
        }
        syncHorizontal()
        box?.addEventListener('scroll',syncHorizontal,{passive:true})
        refreshRail.current=()=>{dirty=true;update()}
        update()
        window.addEventListener('scroll',schedule,{passive:true})
        window.addEventListener('resize',invalidate)
        reduced.addEventListener('change',invalidate)
        const observer=new ResizeObserver(invalidate)
        if(track)observer.observe(track)
        observer.observe(rail)
        observer.observe(rail.parentElement)
        observer.observe(hero)
        return ()=>{
            refreshRail.current=null
            observer.disconnect()
            cancelAnimationFrame(frame)
            box?.removeEventListener('scroll',syncHorizontal)
            reduced.removeEventListener('change',invalidate)
            window.removeEventListener('scroll',schedule)
            window.removeEventListener('resize',invalidate)
        }
    },[root,editing,prefs.clock,directory])
    useEffect(()=>{
        function shortcut(e){
            if(panel||app.editLayout||e.defaultPrevented||e.key!=='/'||e.isComposing||e.ctrlKey||e.altKey||e.metaKey||
                document.querySelector('.ui-dialog-overlay,.help-overlay,.share-shell,.fav-dialog-overlay')||
                /INPUT|TEXTAREA|SELECT/.test(e.composedPath()[0].tagName)) return
            e.preventDefault()
            focusSearch()
        }
        function protect(e){
            if(engineDirty||engineBusy||(modal.current?.open && fields()!==originalFields.current) ||
                (input.current?.querySelector('input')?.value.startsWith('>') && searchText.current.length>1)){
                e.preventDefault()
                e.returnValue=''
            }
        }
        window.addEventListener('keydown',shortcut,true)
        window.addEventListener('beforeunload',protect)
        return ()=>{window.removeEventListener('keydown',shortcut,true);window.removeEventListener('beforeunload',protect)}
    },[panel,engineDirty,engineBusy])
    useLayoutEffect(()=>{
        if(!panel)return
        const d=modal.current, picker=panel==='切换引擎'
        const trigger=root.querySelector('.query .engine')
        const viewport=window.visualViewport
        const selected=d.querySelector('.engineList [aria-pressed=true]')
        function place(){
            if(panel==='选择分类'){
                const rect=root.querySelector('.categoryTrigger')?.getBoundingClientRect()
                const mobile=matchMedia('(max-width:600px)').matches
                const height=viewport?.height||innerHeight
                const y=viewport?.offsetTop||0
                const x=viewport?.offsetLeft||0
                const width=viewport?.width||innerWidth
                d.style.width=(mobile?width:Math.min(344,width-24))+'px'
                d.style.left=(mobile?x:Math.max(x+12,Math.min(rect?.right||width,x+width-12)-d.offsetWidth))+'px'
                const limit=Math.min(height-16,mobile?height*.82:440)
                d.style.maxHeight=limit+'px'
                d.style.setProperty('--category-height',limit+'px')
                d.style.top=(mobile?y+height-d.offsetHeight:Math.max(y+8,Math.min((rect?.bottom||0)+8,y+height-d.offsetHeight-8)))+'px'
            }
            if(picker){
                const r=trigger.getBoundingClientRect()
                const safe=getComputedStyle(d)
                const inset=edge=>12+(parseFloat(safe.getPropertyValue('--safe-'+edge))||0)
                const left=(viewport?.offsetLeft||0)+inset('left')
                const right=(viewport?.offsetLeft||0)+(viewport?.width||innerWidth)-inset('right')
                const top=(viewport?.offsetTop||0)+inset('top')
                const bottom=(viewport?.offsetTop||0)+(viewport?.height||innerHeight)-inset('bottom')
                d.style.width=Math.min(Math.max(196,r.width),right-left)+'px'
                d.style.left=Math.max(left,Math.min(r.left,right-d.offsetWidth))+'px'
                const above=r.top-8-top, below=bottom-r.bottom-8
                const list=d.querySelector('.engineList')
                const desired=Math.min(346,14+list.scrollHeight+d.querySelector('.engineOptions').offsetHeight+5)
                const up=below<desired&&above>below
                const available=Math.min(346,bottom-top,Math.max(44,up?above:below))
                d.toggleAttribute('data-short',available<114)
                d.toggleAttribute('data-up',up)
                d.style.maxHeight=available+'px'
                d.style.setProperty('--picker-height',available+'px')
                const y=up?r.top-8-d.offsetHeight:r.bottom+8
                d.style.top=Math.max(top,Math.min(y,bottom-d.offsetHeight))+'px'
                const active=root.activeElement
                const target=d.contains(active)&&active!==d?active:selected
                target?.scrollIntoView({block:'nearest',inline:'nearest'})
            }
            d.style.removeProperty('--surface-opacity')
            if(custom)d.dataset.tone=surfaceTone(d,custom.pixels,d.dataset.tone)
            else delete d.dataset.tone
            if(custom&&!custom.pixels)d.style.setProperty('--surface-opacity','.96')
        }
        if(panel==='选择分类'&&matchMedia('(pointer:fine)').matches)d.querySelector('.categoryFinder input')?.focus({preventScroll:true})
        if(picker)selected?.focus({preventScroll:true})
        place()
        window.addEventListener('resize',place)
        if(picker)window.addEventListener('scroll',place)
        viewport?.addEventListener('resize',place)
        viewport?.addEventListener('scroll',place)
        return ()=>{
            window.removeEventListener('resize',place)
            window.removeEventListener('scroll',place)
            viewport?.removeEventListener('resize',place)
            viewport?.removeEventListener('scroll',place)
            closingPicker.current?.cancel()
            closingPicker.current=null
            delete d.dataset.tone
            for(const attr of ['data-short','data-up'])d.removeAttribute(attr)
            for(const k of ['top','left','max-height','width','--picker-height','--category-height','--surface-opacity'])d.style.removeProperty(k)
        }
    },[panel,custom])
    const current=list.find(s=>s.id===pick)
    const cat=config.categories.findIndex(c=>c.id===current?.category)
    const pos=config.categories[cat]?.bookmarks.findIndex(b=>b.id===pick) ?? -1
    function editable(){
        return editing&&app.editLayout&&!app.localSettingsSaving&&config===app.localSettingsDraft&&!modal.current.open
    }
    function reorder(kind,id,target,appendGroup=null){
        if(!editable()||(appendGroup===null&&id===target))return
        const groups=config.categories
        if(kind==='category'){
            const from=groups.findIndex(c=>c.id===id),to=groups.findIndex(c=>c.id===target)
            if(from>=0&&to>=0)app.moveCategory(from,to)
        }else if(appendGroup===null&&!directory&&active===null){
            window.NavigationSchema.moveAll(config,id,target)
            app.renderGrid(app.homeSurface)
            app.homeSurface.changed()
        }else{
            const from=groups.findIndex(c=>c.bookmarks.some(b=>b.id===id))
            const to=groups.findIndex(c=>appendGroup!==null?c.id===appendGroup:c.bookmarks.some(b=>b.id===target))
            if(from<0||to<0)return
            const i=groups[from].bookmarks.findIndex(b=>b.id===id)
            if(appendGroup!==null){
                app.moveBookmark(from,i,to,groups[to].bookmarks.length)
                if(from!==to)app.showToast('已移至「'+groups[to].name+'」','success',1600)
                return
            }
            const j=groups[to].bookmarks.findIndex(b=>b.id===target)
            app.moveBookmark(from,i,to,j+Number(from===to&&i<j))
        }
    }
    function sortable(kind,id){
        return sortProps(root,drag,kind,id,(target,group)=>reorder(kind,id,target,group))
    }
    function orderKey(event,items,id,kind){
        const delta={ArrowLeft:-1,ArrowUp:-1,ArrowRight:1,ArrowDown:1}[event.key]
        if(!delta||!event.altKey)return false
        event.preventDefault()
        const target=items[items.findIndex(item=>item.id===id)+delta]
        if(target)reorder(kind,id,target.id)
        return true
    }
    function toggleGroup(button,id){
        const group=button.closest('.directory > div')
        const from=group.getBoundingClientRect().height
        group.getAnimations().filter(a=>a.id==='fold').forEach(a=>a.cancel())
        flushSync(()=>collapse(ids=>ids.includes(id)?ids.filter(v=>v!==id):[...ids,id]))
        if(drag.current||matchMedia('(prefers-reduced-motion:reduce)').matches)return
        const to=group.getBoundingClientRect().height
        group.animate([{height:from+'px',overflow:'clip'},{height:to+'px',overflow:'clip'}],
            {id:'fold',duration:240,easing:'cubic-bezier(.22,.75,.25,1)'})
    }
    function categoryActions(c){
        const open=panel=>{if(editable()){chooseCategory(c.id);show(panel)}}
        const props={
            ...sortable('category',c.id),
            'data-drop-category':c.id,
            'data-category-name':c.name,
            title:c.name+' · 拖入书签可移至此分类，双击或按 F2 改名，Alt 加方向键排序',
            onDoubleClick:e=>{if(!e.currentTarget.dataset.dragged)open('编辑分类')},
            onKeyDown:e=>{
                if(orderKey(e,config.categories,c.id,'category'))return
                if(e.key==='F2')open('编辑分类')
                else if(e.key==='Delete')open('删除分类')
            }
        }
        const remove=<>
            <button className="renameCat" aria-label={'重命名分类 '+c.name} onClick={()=>open('编辑分类')}><Icon id="edit"/></button>
            <button className="removeCat" aria-label={'删除分类 '+c.name} onClick={()=>open('删除分类')}>×</button></>
        return {props,remove,rename:()=>open('编辑分类')}
    }
    function addBookmark(id){
        return <button className="addBookmark" data-sort-kind={directory?'bookmark':undefined} data-append-group={id}
            onClick={()=>{chooseCategory(id);show('添加书签')}}>＋ 添加书签</button>
    }
    const categoryTrigger=<button className="categoryTrigger" aria-label="查看所有分类" title="查看所有分类"
        aria-haspopup="dialog" aria-expanded={panel==='选择分类'} onClick={()=>show('选择分类')}>
        {!editing&&<span>{active===null?'全部':categories[0]?.name}</span>}<Icon id="categories"/>
    </button>
    const addCategory=<button className="allCats" aria-haspopup="dialog" aria-label="新增分类" title="新增分类"
        disabled={config.categories.length>=100} onClick={()=>{chooseCategory(null);show('新增分类')}}>
        <Icon id="plus"/>{directory&&'添加分类'}</button>
    function tile(s) {
        if(editing)return <button key={s.id} data-owner={s.category} title={s.name+' · 点击编辑，长按拖动或按 Alt 加方向键排序'} className="site"
            {...sortable('bookmark',s.id)} onKeyDown={e=>orderKey(e,directory?grouped.get(s.category):list,s.id,'bookmark')}
            onClick={()=>{if(editable()){select(s.id);show('修改书签')}}}>
            {config.showBookmarkIcons&&<Logo app={app} site={s}/>}<span className="label">{s.name}</span><small>{s.group}</small>
            <span className="pencil"><Icon id="edit"/></span><span className="dragHandle" aria-hidden="true"/>
        </button>
        return <a key={s.id} className="site" href={s.url} target="_blank" rel="noopener noreferrer" title={s.name+' · '+s.url}>
            {config.showBookmarkIcons&&<Logo app={app} site={s}/>}<span className="label">{s.name}</span>
        </a>
    }
    function view(name) {
        if(name==='多端同步'&&(app.syncConnection||app.syncRestoring||app.syncError||app.hasOrphanPending()||app.orphanDiscarded)) connect()
        else if(name==='搜索引擎') openEngines()
        else if(name==='导入、导出与恢复') edit('localDataDetails')
        else if(name==='使用说明') { modal.current.close(); show(''); byId('helpBtn').click() }
        else show(name)
    }
    const defaultEngine=config.searchEngines.find(item=>item.id===config.searchEngine)??config.searchEngines[0]
    const rows=[
        ['外观与布局','','image'],
        ...(app.canEditHome() ? [['搜索引擎',defaultEngine.name,'search'],['导入、导出与恢复','','book']] : []),
    ]
    return <div ref={onReady} className={'screen'+(config.showBookmarkIcons?'':' textOnly')} data-look="liquid" data-wall={wallId}
        data-bright-top={custom?.upper||undefined} data-bright-bottom={custom?.lower||undefined}>
 <header><Brand/>
        {editing?<nav className="editActions" aria-label="编辑选项">
            <span className="editingLabel"><Icon id="edit"/>编辑导航</span>
            <button className="editOption" onClick={()=>setDraftDir(!directory)}>{directory?'切换网格':'切换目录'}</button>
            <button className="editOption" onClick={()=>app.cancelEditSession()}>取消</button>
            <button className="editOption save" onClick={save}>保存</button>
        </nav>:<nav>
            <button className="tool" title={'多端同步 · '+sync.label} aria-label={'多端同步 · '+sync.label} data-state={sync.state} onClick={()=>view('多端同步')}>
                <Icon id="sync"/>{sync.state!=='local'&&<i className={sync.state==='synced'?'ok':'warn'}/>}
            </button>
            {app.canEditHome()&&<button className="tool" title="编辑导航" aria-label="编辑导航" onClick={()=>edit()}><Icon id="edit"/></button>}
            <button className="tool" title="偏好设置" aria-label="偏好设置" onClick={()=>show('偏好设置')}><Icon id="settings"/></button>
            <button className="shareAction" onClick={()=>openShare('text')}>分享与取件<Icon id="share"/></button>
        </nav>}
    </header>
    <main className={editing?'editing':''}>
        <div className="homeIntro" hidden={editing}>
        {prefs.clock&&<Clock/>}
        {hint&&<div className="shortcuts">
            <button onMouseDown={e=>e.preventDefault()} onClick={()=>openShare(hint)}>{hint==='pickup'?'识别为取件信息 · 打开取件':hint==='file'?'选择文件分享':'编写加密文本'}</button>
            <button onClick={()=>{suggest('');input.current.querySelector('input').focus()}}>忽略 · Esc</button>
        </div>}
        <div className="query">
            <button className="engine" title={engine.name} aria-label={'切换搜索引擎，当前为'+engine.name} aria-haspopup="dialog" aria-expanded={panel==='切换引擎'} onClick={()=>show('切换引擎')}>
                <span>{engine.name}{quick&&<small>仅下次</small>}</span><Icon id="right"/>
            </button>
            <div className="find" ref={input} onBlur={()=>{navigatedResults.current=false}} onKeyDownCapture={e=>{
                if(!hint||e.nativeEvent.isComposing)return
                // 初始高亮不代表用户选择。方向键选过结果后交给列表处理回车。
                if(e.key==='ArrowDown'||e.key==='ArrowUp'){
                    navigatedResults.current=!!e.currentTarget.querySelector('[role=option]')
                    return
                }
                if(e.key==='Enter'&&navigatedResults.current&&e.currentTarget.querySelector('[role=option]'))return
                if(e.key!=='Escape'&&e.key!=='Enter')return
                e.preventDefault();e.stopPropagation()
                if(e.key==='Escape')suggest('')
                else openShare(hint)
            }}>
                <GlassSearch detachedResults showDroplets={false} key={searchKey} onQueryChange={query} label="搜索书签或网页" placeholder={compactHint?'搜索':'搜索书签或网页'} backdrop=".screen" tint={0.55} blur={8} empty="没有匹配项" layers={layers} limit={5} className="w-full!" onAction={action}/>
            </div>
        </div>
        </div>
        {!directory&&<div className="rail">
        {!editing&&<div className="compactSlot">
            <button className="compactSearch" aria-label="回到顶部搜索" title="回到顶部搜索" onClick={focusSearch}>
                <Icon id="search"/>{prefs.clock&&<Clock compact/>}
            </button>
        </div>}
        <CategoryStrip editing={editing} active={active}>
        <div className="category" onFocusCapture={e=>{
                if(editing && e.target.matches('button:focus-visible'))revealEditControl(e.currentTarget,e.target)
            }} onKeyDownCapture={()=>{keyPosition.current=railSnapshot()}}
            onKeyDown={()=>{keyPosition.current=null}} onBlurCapture={e=>{
                if(!e.currentTarget.contains(e.relatedTarget))keyPosition.current=null
            }}>
            {editing?<div className="editTabs" role="radiogroup" aria-label="书签分类" onKeyDown={e=>{
                if(e.altKey||!['ArrowLeft','ArrowRight'].includes(e.key))return
                const tabs=[...e.currentTarget.querySelectorAll('[role=radio]')]
                const index=tabs.indexOf(e.target)
                if(index<0)return
                e.preventDefault()
                const next=tabs[(index+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length]
                next.focus({preventScroll:true})
                next.click()
                revealEditControl(e.currentTarget.parentElement,next)
            }}>
                <button role="radio" aria-checked={active===null} onClick={()=>switchGroup(null)}>全部</button>
                {config.categories.map(c=>{
                    const {props}=categoryActions(c)
                    return <div className="editTab" key={c.id}>
                        <button role="radio" data-count={c.bookmarks.length} aria-checked={active===c.id} {...props} onClick={()=>switchGroup(c.id)}><span>{c.name}</span><span className="dragHandle" aria-hidden="true"/></button>
                    </div>
                })}
            </div>:<GlassTabs aria-label="书签分类" size="md" options={[{value:'all',label:'全部'},...config.categories.map(c=>({value:'c:'+c.id,label:<span title={c.name}>{c.name}</span>}))]}
                value={active===null?'all':'c:'+active} onValueChange={v=>switchGroup(v==='all'?null:v.slice(2))} foregroundLabels highlightClassName="categoryPill"/>}
        </div>
        </CategoryStrip>
        {!editing&&categoryTrigger}
        {editing&&<div className="editRailTools">{categoryTrigger}
            <small>拖到分类可移动书签</small>
            {active!==null&&categoryActions(categories[0]).remove}
            {addCategory}
        </div>}</div>}
        {directory?<div className="directory" data-text={!config.showBookmarkIcons||undefined}>{categories.map(c=>{
            const links=grouped.get(c.id)??[]
            const open=!fold.includes(c.id)
            const actions=editing?categoryActions(c):null
            return <div key={c.id}>
                <div className="groupTitle">
                    {editing&&<button className="foldControl" aria-label={(open?'收起':'展开')+c.name} aria-expanded={open}
                        onClick={e=>toggleGroup(e.currentTarget,c.id)}><Icon id="right"/></button>}
                    <button {...actions?.props} className="catHead" aria-expanded={open}
                        onClick={e=>{
                            if(!editing)toggleGroup(e.currentTarget,c.id)
                            else if(!e.detail)actions.rename()
                        }}>
                        {editing&&<span className="dragHandle" aria-hidden="true"/>}{!editing&&<span aria-hidden="true"><Icon id="right"/></span>}<b className="label">{c.name}</b><small>{links.length}</small>
                    </button>{actions?.remove}
                </div>
                {open&&<section>{links.map(tile)}{editing&&addBookmark(c.id)}</section>}
            </div>
        })}{editing&&addCategory}</div>:<section className={active?'subset':''} aria-label="我的书签">
            {list.map(tile)}{editing&&config.categories.length>0&&addBookmark(active??config.categories[0].id)}
        </section>}
        {!list.length&&!editing&&<div className="empty homeEmpty">
            <Icon id="book"/>
            <p role="status">{active?'这个分类还没有书签':'暂无书签'}</p>
            {app.canEditHome()&&<button onClick={()=>edit()}>编辑并添加书签</button>}
        </div>}
    </main>
    {!editing&&<footer style={{flexWrap:"wrap"}}><button onClick={()=>view('使用说明')}><Icon id="info"/>使用说明</button></footer>}
    {!editing&&!panel&&upgrade.version&&!upgrade.dismissed&&<aside className="updateNotice" aria-label="版本更新">
        <span role="status">{upgrade.message||'发现新版本 v'+upgrade.version}</span>
        <button type="button" className="updateNow" disabled={upgrade.busy} onClick={applyUpdate}>立即更新</button>
        <button type="button" aria-label="关闭更新提示" onClick={()=>updater.current.dismiss()}>×</button>
    </aside>}
    <dialog ref={modal} className={panel==='切换引擎'?'picker':panel==='选择分类'?'categoryPanel':''} aria-label={panel} onCancel={e=>{if(e.target===e.currentTarget)requestClose(e)}} onKeyDown={e=>{
            // 连续 Esc 产生的原生 cancel 可能无法取消，先拦截键盘默认关闭。
            if(e.key!=='Escape'||e.defaultPrevented||e.nativeEvent.isComposing)return
            e.stopPropagation()
            if(e.target.closest('select') && (!CSS.supports('selector(select:open)') || e.target.closest('select').matches(':open')))return
            if(e.repeat)e.preventDefault()
            else requestClose(e)
        }} onClickCapture={e=>{
            const trigger=e.target.closest('[data-return-key]')
            if(trigger)trigger.focus({preventScroll:true})
        }} onClick={e=>{if(e.target===modal.current)panel==='切换引擎'?closePicker():requestClose()}}>
        {leaveTarget!==null&&<div className="stack discardPrompt" role="alert">
            <div className="title"><h2>{panel==='管理引擎'?'放弃搜索引擎修改？':'放弃本次表单输入？'}</h2></div>
            {panel==='管理引擎'?<p>未保存的引擎修改将丢失。</p>:<p>已应用到草稿的修改会保留。</p>}
            <button data-continue className="primary" onClick={()=>setLeaveTarget(null)}>继续编辑</button>
            <button className="danger" onClick={()=>{
                if(panel==='管理引擎')finishEngines(leaveTarget)
                else show(leaveTarget,previousFocus.current)
                previousFocus.current=null
                setLeaveTarget(null)
            }}>{panel==='管理引擎'?'放弃修改':'放弃输入'}</button>
        </div>}
        <article hidden={leaveTarget!==null}><div className="title"><h2>{panel}</h2><button disabled={engineBusy} onClick={()=>requestClose()} aria-label="关闭"><Icon id="close"/></button></div>
        {panel==='选择分类'&&<CategoryPicker categories={config.categories} active={active} choose={switchGroup}/>}
        {editing&&(panel==='添加书签'||(panel==='修改书签'&&pos>=0))&&<form key={panel} className="stack" onSubmit={e=>{
            e.preventDefault()
            const form=new FormData(e.currentTarget)
            if(removing)return
            const fields=['name','url','icon','category'].map(key=>String(form.get(key)).trim())
            const issue=app.bookmarkFieldError(fields)
            if(issue){
                if(fields[2]&&!app.bookmarkFieldError(fields.slice(0,2))){
                    e.currentTarget.querySelector('.iconDetails').open=true
                    e.currentTarget.elements.namedItem('icon').focus()
                }
                setIssue(issue)
                return
            }
            if(!app.editLayout||app.localSettingsSaving||app.localSettingsDraft!==config)return
            const adding=panel==='添加书签'
            if(!adding&&config.categories[cat]?.bookmarks[pos]?.id!==pick)return
            const before=config.categories
            let id=pick
            try{
                if(form.has('newCategory')){
                    app.changeDraftCategory(config,null,String(form.get('newCategory')))
                    fields[3]=config.categories.at(-1).id
                }
                if(adding){
                    id=app.addDraftBookmark(config,fields)
                    select(id)
                }else app.editHomeBookmark(cat,pos,app.homeSurface,fields,form.has('refresh'),form.has('rediscover'))
            }catch(error){
                if(config.categories!==before){
                    config.categories=before
                    app.renderGrid(app.homeSurface)
                }
                setIssue(error.message)
                return
            }
            if(active!==null)filter(fields[3])
            collapse(ids=>ids.filter(id=>id!==fields[3]))
            show('')
            requestAnimationFrame(()=>{
                const item=Array.from(root.querySelectorAll('.site[data-sort-id]')).find(el=>el.dataset.sortId===id)
                if(!item||modal.current.open)return
                item.focus({preventScroll:true})
                item.scrollIntoView({block:'nearest'})
                if(!matchMedia('(prefers-reduced-motion:reduce)').matches){
                    item.animate([{scale:.94,opacity:.65},{scale:1.025,offset:.65},{scale:1,opacity:1}],{duration:280,easing:'ease-out'})
                }
            })
        }}>
            <BookmarkFields app={app} current={panel==='修改书签'?current:null} config={config} categoryId={categoryId}/>
            {issue&&<p role="alert">{issue}</p>}
            {!removing&&<button className="primary" type="submit">应用到草稿</button>}
            {panel==='修改书签'&&(removing?<div className="stack">
                <p>从草稿中移除「{current.name}」？</p>
                <button type="button" className="danger" onClick={()=>{
                    if(app.localSettingsSaving||config!==app.localSettingsDraft||config.categories[cat]?.bookmarks[pos]?.id!==pick)return
                    config.categories[cat].bookmarks.splice(pos,1)
                    app.renderGrid(app.homeSurface)
                    select(null)
                    show('')
                }}>确认移除</button>
                <button type="button" className="plain" data-removal onClick={()=>confirmRemoval(false)}>取消</button>
            </div>:<button className="danger quietRemoval" type="button" data-removal onClick={()=>confirmRemoval(true)}>从草稿移除</button>)}
        </form>}
        {panel==='多端同步'&&<div className="stack">
            <div className="syncIntro"><Icon id="sync"/><small>本机导航 · 未连接</small></div>
            <p>同步服务可读取导航数据。持有口令的人可读写此空间。</p>
            <button className="primary" onClick={connect}>使用口令连接</button>
            <div className="syncLinks"><button data-return-key="new-sync" className="softLink" onClick={()=>show('新建同步空间')}>新建同步空间</button>
                {app.canEditHome()&&<button data-return-key="sync-backup" className="softLink" onClick={()=>show('导航备份')}>查看本机备份</button>}</div>
        </div>}
        {panel==='新建同步空间'&&<div className="stack">
            <p>设置口令后，确认上传本机导航。</p>
            <small>口令遗失无法找回。</small>
            <button className="primary" onClick={connect}>设置并检查口令</button>
            <button className="plain" onClick={()=>show('多端同步')}>返回</button>
        </div>}
        {panel==='保存与恢复'&&editing&&<div className="stack">
            <small>JSON 包含导航设置，HTML 仅包含分类和链接。</small>
            <button className="plain" onClick={()=>app.exportLocalNavigation()}>导出当前草稿</button>
            <button className="plain" onClick={()=>byId('localHtmlBtn').click()}>导出 HTML</button>
            {failure&&<p role="alert">{failure}。当前草稿已保留，请先导出副本。</p>}
            {!byId('localAdoptBtn').hidden&&<button className="danger" onClick={()=>{dismiss();byId('localAdoptBtn').click()}}>采用其他标签页版本</button>}
            <button className="plain" onClick={()=>show('导航备份')}>导航备份与恢复</button>
            <button className="primary" onClick={save}>重试保存</button>
            <button className="plain" onClick={dismiss}>返回编辑</button>
        </div>}
        {panel==='管理引擎'&&engineDraft&&<div className="stack">
            <div className="rows engineListEditor" inert={engineBusy}>{engineDraft.searchEngines.map((e,i)=><div className="engineRow" key={e.id}>
                <button data-return-key={'engine:'+e.id}
                    {...sortProps(root,drag,'engine',e.id,target=>{
                        const to=engineDraft.searchEngines.findIndex(item=>item.id===target)
                        if(to>=0)moveEngine(i,to-i)
                    })}
                    onKeyDown={event=>{
                        if(event.altKey&&['ArrowUp','ArrowDown'].includes(event.key)){
                            event.preventDefault()
                            moveEngine(i,event.key==='ArrowUp'?-1:1)
                            requestAnimationFrame(()=>root.activeElement?.scrollIntoView({block:'nearest'}))
                        }
                    }}
                    onClick={()=>{setEngineId(e.id);show('编辑引擎')}}>
                    <span className="dragHandle" aria-hidden="true"><i>{Array.from(e.name)[0]?.toUpperCase()}</i></span>
                    <span className="engineName"><b className="label">{e.name}</b><small>{e.url}</small></span>
                    {e.id===engineDraft.searchEngine&&<em className="tag">默认</em>}
                </button>
                <button disabled={!i} aria-label={'上移 '+e.name} onClick={()=>moveEngine(i,-1)}><Icon id="left"/></button>
                <button disabled={i===engineDraft.searchEngines.length-1} aria-label={'下移 '+e.name} onClick={()=>moveEngine(i,1)}><Icon id="right"/></button>
            </div>)}</div>
            <small>拖动手柄排序，或按 Alt + ↑ / ↓。点击名称编辑。</small>
            <button className="plain" data-return-key="add-engine" disabled={engineBusy||engineDraft.searchEngines.length>=50} onClick={()=>{setEngineId(null);show('添加引擎')}}>添加引擎</button>
            {issue&&<p role="alert">{issue}</p>}
            {engineSession?<div className="actions">
                <button className="plain" disabled={engineBusy} onClick={()=>closeEngineList()}>{engineDirty?'取消':'返回设置'}</button>
                <button className="primary" disabled={engineBusy||!engineDirty} onClick={saveEngines}>{engineBusy?'保存中…':'保存'}</button>
            </div>:<div className="actions"><button className="plain" onClick={dismiss}>返回编辑</button><button className="primary" onClick={save}>保存</button></div>}
        </div>}
        {engineDraft&&['添加引擎','编辑引擎'].includes(panel)&&<form className="stack" onSubmit={changeEngine}>
            <label>引擎名称<input name="name" required maxLength={200} defaultValue={selected?.name||''}/></label>
            <label>搜索地址<input name="url" required defaultValue={selected?selected.url+'{q}':''} placeholder="https://duckduckgo.com/?q={q}"/></label>
            <small>使用 HTTP 或 HTTPS 地址，末尾可用 {'{q}'} 标记关键词。</small>
            {engineId===engineDraft.searchEngine&&<small>请先将其他引擎设为默认，再删除此引擎。</small>}
            <label className="tick">设为默认引擎<input name="defaultOn" type="checkbox" role="switch" defaultChecked={engineId===engineDraft.searchEngine} disabled={engineId===engineDraft.searchEngine}/></label>
            {issue&&<p role="alert">{issue}</p>}
            <button type="submit" className="primary">应用到草稿</button>
            <div className="actions"><button type="button" className="plain" onClick={()=>leaveForm('管理引擎')}>返回</button>
                {selected&&<button type="button" className="danger" data-return-key="delete-engine" disabled={engineId===engineDraft.searchEngine} onClick={()=>leaveForm('删除引擎')}>删除引擎</button>}</div>
        </form>}
        {panel==='删除引擎'&&engineDraft&&selected&&<div className="stack">
            <p>从草稿中移除「{selected.name}」？</p>
            <button className="danger" onClick={()=>{
                if(engineWritable()&&engineId!==engineDraft.searchEngine)engineDraft.searchEngines=engineDraft.searchEngines.filter(e=>e!==selected)
                show('管理引擎')
            }}>确认删除</button><button className="plain" onClick={()=>show('编辑引擎')}>取消</button>
        </div>}
        {panel==='导航备份'&&<BackupPanel app={app} config={config} editing={editing} dismiss={dismiss}
            fromSync={backupFromSync.current} back={()=>show(editing?'':backupFromSync.current?'多端同步':'偏好设置')}/>}
        {panel==='删除分类'&&editing&&category&&<div className="stack">
            <p>删除「{category.name}」及其中的 {category.bookmarks.length} 个书签？保存后将从所有视图移除，已连接的设备也会同步此修改。</p>
            {config.categories.length<2?<p role="alert">至少保留一个分类</p>:
                <button className="danger" onClick={()=>changeCategory(null)}>确认删除</button>}
            {issue&&<p role="alert">{issue}</p>}
            <button onClick={dismiss}>取消</button>
        </div>}
        {editing&&(panel==='新增分类'||(panel==='编辑分类'&&category))&&<div className="stack">
            <form className="stack" onSubmit={e=>{
                e.preventDefault()
                changeCategory(String(new FormData(e.currentTarget).get('name')))
            }}>
                <label>分类名<input name="name" required maxLength={200} defaultValue={category?.name||''}/></label>
                {issue&&<p role="alert">{issue}</p>}
                <button type="submit" className="primary">应用到草稿</button>
            </form>
            <button className="plain" onClick={()=>leaveForm()}>取消</button>
        </div>}
        {panel==='切换引擎'&&<>
 <div className="engineList" onKeyDown={e=>{
 if(e.key==='Tab'&&!e.shiftKey){
    e.preventDefault()
    modal.current.querySelector('.engineOptions button').focus()
    return
 }
 if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return
 e.preventDefault()
 const items=Array.from(e.currentTarget.querySelectorAll('button'))
 const i=items.indexOf(e.target)
 items[e.key==='Home'?0:e.key==='End'?items.length-1:(i+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus()
 }}>
 {data.engines.map(x=><button key={x.id} title={x.name} tabIndex={x.id===engine.id?0:-1} aria-pressed={x.id===engine.id} onClick={()=>pickEngine(x.id)}><span>{x.name}</span>{x.id===engine.id&&<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10l4 4 8-9"/></svg>}</button>)}
 </div>
 <div className="engineOptions">
            <button role="switch" aria-checked={!app.temporaryEngineMode} onClick={()=>byId('engineDropdown').querySelector('[role=switch]').click()}>记住选择<i/></button>
        </div></>}
        {panel==='偏好设置'&&<div className="stack preferences">
            <div className="rows settingsRows">{rows.map(([label,sub,icon])=><button key={label} disabled={iconBusy||(label==='搜索引擎'&&(!!pendingSave||app.localSettingsSaving))} data-return-key={label} onClick={()=>view(label)}><Icon id={icon}/><span><b>{label}</b>{sub&&<small title={sub} aria-label={'默认引擎 '+sub}>{sub}</small>}</span><Icon id="right"/></button>)}</div>
            {release&&<div className="updateSettings">
                <span role="status">{upgrade.message||(upgrade.version?'发现新版本 v'+upgrade.version:'当前版本 v'+release)}</span>
                <button type="button" className="plain" disabled={upgrade.busy}
                    onClick={upgrade.version?applyUpdate:()=>updater.current.check(true)}>
                    {upgrade.version?'立即更新':'检查更新'}
                </button>
            </div>}
            {app.canEditHome()&&config.showBookmarkIcons&&<button className="plain clearIcons" disabled={iconBusy||!!pendingSave} onClick={async()=>{
                try{
                    await app.ensureBookmarkIcons()
                    await app.clearBookmarkIconCache()
                }catch{setIssue('图标缓存清理失败，请重试')}
            }}>清除本机图标缓存</button>}
            {pendingSave&&!iconBusy&&<small role="status">正在保存导航，请稍候</small>}
            {issue&&<p role="alert">{issue}</p>}
        </div>}
        {panel==='外观与布局'&&<div className="stack">
            <div className="wallSetting" role="group" aria-label="壁纸设置" aria-busy={wallBusy}>
                <LayoutSample wall={wall} custom={custom} clock={prefs.clock} directory={directory} icons={config.showBookmarkIcons}/>
                <small>仅保存在本机，最大 5 MiB。</small>
                <div className="actions">
                    <label className="importFile">{wallBusy?'处理中…':custom?'替换壁纸':'上传壁纸'}
                        <input type="file" disabled={wallBusy} accept="image/jpeg,image/png,image/webp" onChange={event=>{
                            const file=event.currentTarget.files?.[0]
                            event.currentTarget.value=''
                            if(file)changeWall(file)
                        }}/>
                    </label>
                    {custom&&<button className="plain" disabled={wallBusy} onClick={()=>changeWall(null)}>删除并恢复晨山</button>}
                </div>
                {wallError&&<p role="alert">{wallError}</p>}
            </div>
            <LayoutChoices label="导航视图" options={[['grid','网格视图'],['list','目录视图']]} value={directory}
                onChange={value=>editing?setDraftDir(value):change('dir',value)}/>
            {app.canEditHome()&&<LayoutChoices label="书签样式" options={[['type','仅文字'],['image','显示图标']]} value={config.showBookmarkIcons===true}
                disabled={iconBusy||!!pendingSave||app.localSettingsSaving}
                onChange={value=>{if(editing){config.showBookmarkIcons=value;redraw(n=>n+1)}else toggleIcons(value)}}/>}
            {issue&&<p role="alert">{issue}</p>}
            <label className="tick">显示时钟与日期<input type="checkbox" role="switch" checked={prefs.clock} onChange={()=>change('clock',!prefs.clock)}/></label>
            {editing?<div className="actions"><button className="plain" onClick={dismiss}>返回编辑</button><button className="primary" onClick={save}>保存</button></div>:
                <div className="actions"><button className="plain" onClick={()=>show('偏好设置')}>返回设置</button><button className="primary" onClick={dismiss}>完成</button></div>}
        </div>}
        </article>
    </dialog>
    </div>
}

async function attachStyles(root,signal){
    const styles=await Promise.all(['ui','surfaces'].map(async name=>{
        const response=await fetch('/v3/'+name+'.css',{signal})
        if(!response.ok)throw Error('样式读取失败')
        return (await response.text()).replaceAll(':root',':host')
    }))
    const style=document.createElement('style')
    style.textContent=styles.join('\n')+'\n:host{display:block;background:#0b1628;color:white;font:var(--pabu-text-label)/1.45 var(--pabu-font-ui);-webkit-font-smoothing:antialiased}.logo{background:var(--pabu-pop-hover)}.logo img{width:70%;height:70%;object-fit:contain}'
        +'.engineRow{display:grid;grid-template-columns:minmax(0,1fr) 40px 40px;align-items:center}.engineRow button{min-width:0;min-height:44px}.engineRow span{min-width:0}.engineRow small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}'
    root.append(style)
}

// 后台只取一次静态快照。沙箱不运行脚本，也不读取个人偏好或加载草稿网址。
export async function mountSitePreview(grid,config){
    const doc=grid.ownerDocument
    const host=doc.createElement('div')
    host.className='staticPreview'
    const root=host.attachShadow({mode:'open'})
    await attachStyles(root,undefined)
    if(!grid.isConnected||!doc.defaultView?.frameElement?.isConnected)return
    const defaults=doc.defaultView.getComputedStyle(doc.documentElement)
    const enabled=name=>defaults.getPropertyValue(name).trim()!=='0'
    const tools=enabled('--pabu-guest-editing')?['sync','edit','settings']:['sync','settings']
    const engine=config.searchEngines.find(item=>item.id===config.searchEngine)??config.searchEngines[0]
    const links=window.NavigationSchema.allBookmarks(config)
    const staging=document.createElement('div')
    const renderer=createRoot(staging)
    try{
        flushSync(()=>renderer.render(
            <div className={'screen'+(config.showBookmarkIcons?'':' textOnly')} data-look="liquid" data-wall="sky">
                <header inert><Brand/><nav>
                    {tools.map(id=><span key={id} className="tool" data-tool={id}><Icon id={id}/></span>)}
                    <span className="shareAction">分享与取件<Icon id="share"/></span>
                </nav></header>
                <main>
                    <div className="homeIntro">
                        {enabled('--pabu-show-clock')&&<Clock preview/>}
                        <div className="query" inert>
                            <button className="engine"><span>{engine?.name}</span><Icon id="right"/></button>
                            <div className="previewHint"><Icon id="search"/>搜索书签或网页</div>
                        </div>
                    </div>
                    <div className="rail"><div className="category">
                        <div role="radiogroup" aria-label="书签分类">
                            {['全部',...config.categories.map(c=>c.name)].map((name,i)=>
                                <button key={i} role="radio" disabled aria-checked={!i}>
                                    {!i&&<span className="categoryPill"/>}<span title={name}>{name}</span>
                                </button>)}
                        </div>
                    </div></div>
                    <section aria-label="我的书签">{links.map(b=>
                        <a key={b.id} className="site" href={b.url} title={b.title+' · '+b.url} target="_blank" rel="noopener noreferrer">
                            {config.showBookmarkIcons&&<span className="logo"><span className="bookmark-icon-fallback">{Array.from(b.title.trim())[0]?.toUpperCase()}</span></span>}
                            <span className="label">{b.title}</span>
                        </a>)}</section>
                    {config.categories.filter(c=>!c.bookmarks.length).map(c=><p key={c.id} className="empty">{c.name} · 空分类</p>)}
                    {!config.categories.length&&<p className="empty">暂无书签</p>}
                </main>
            </div>
        ))
        root.append(doc.importNode(staging.firstElementChild,true))
    }finally{renderer.unmount()}
    const html=doc.documentElement
    html.style.setProperty('--v3-scene',walls.sky.background)
    html.style.setProperty('--v3-ratio',String(walls.sky.ratio))
    Object.assign(html.dataset,{edition:'v3',v3Look:'liquid',v3Wall:'sky'})
    doc.body.replaceChildren(host)
}

export async function mount(app, signal) {
    const host=document.createElement('div')
    host.id='v3Home'
    host.className='dark'
    const root=host.attachShadow({mode:'open'})
    await attachStyles(root,signal)
    const node=document.createElement('div')
    root.append(node)
    signal.throwIfAborted()
    // 自定义滚动条可能忽略 stable。锁滚期间沿用最近一次可滚动时的占位宽度。
    const viewport=document.documentElement
    let gap=0
    const measure=()=>{
        if(getComputedStyle(viewport).overflowY!=='hidden')gap=Math.max(0,innerWidth-viewport.clientWidth)
        host.style.maxWidth=(innerWidth-gap)+'px'
    }
    measure()
    const gutter=new ResizeObserver(measure)
    gutter.observe(viewport)
    byId('app').prepend(host)
    let revision=0
    const observer=new MutationObserver(refresh)
    let ready,fail,rendered=false
    const firstRender=new Promise((resolve,reject)=>{ready=resolve;fail=reject})
    const onReady=element=>{
        if(!element||signal.aborted)return
        rendered=true
        ready()
    }
    const ui=createRoot(node,{onUncaughtError(error){
        if(signal.aborted)return
        observer.disconnect()
        gutter.disconnect()
        host.remove()
        // 首帧由核心的加载失败路径统一处理，已完成挂载后的异常由组件接管。
        if(!rendered){fail(error);return}
        app.restoreHomeGrid?.()
        app.showToast('新版组件加载失败，已保留基础入口','error')
    }})
    signal.addEventListener('abort',()=>{
        observer.disconnect()
        gutter.disconnect()
        host.remove()
        ui.unmount()
    },{once:true})
    function refresh(){
        host.inert=byId('grid').inert
        ui.render(<Home app={app} root={root} revision={++revision} onReady={onReady}/>)
    }
    observer.observe(byId('grid'),{childList:true,attributes:true,attributeFilter:['class','inert']})
    observer.observe(byId('localNavigationStatus'),{childList:true})
    observer.observe(byId('localSettingsError'),{attributes:true,attributeFilter:['hidden']})
    observer.observe(byId('syncBtn'),{attributes:true,attributeFilter:['data-state']})
    observer.observe(byId('layoutBtn'),{attributes:true,attributeFilter:['hidden']})
    observer.observe(byId('engineDropdown'),{childList:true,subtree:true,attributes:true,attributeFilter:['aria-checked']})
    refresh()
    return firstRender
}

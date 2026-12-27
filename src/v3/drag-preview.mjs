// 只测量一次原始位置。让位动画会改变 elementFromPoint 的命中对象，不能用它决定顺序。
function slotsFor(main, kind) {
    return Array.from(main.querySelectorAll('[data-sort-kind="'+kind+'"]'), button => {
        const node = button.closest('.editTab,.engineRow') || (button.matches('.catHead')
            ? button.closest('.directory > div') : button)
        return {button, node, parent:node.parentElement, rect:node.getBoundingClientRect()}
    })
}

function distanceTo(rect,x,y) {
    return Math.hypot(Math.max(rect.left-x,x-rect.right,0),Math.max(rect.top-y,y-rect.bottom,0))
}

// 目录中的按钮会在让位时穿过指针。标题、留白和书签都使用起拖时的布局。
function directoryGroups(main,slots,destinations) {
    const bySection=new Map()
    for (const slot of slots) {
        if (!bySection.has(slot.parent)) bySection.set(slot.parent,[])
        bySection.get(slot.parent).push(slot)
    }
    return Array.from(main.querySelectorAll('.directory > div'),group=>{
        const heading=group.querySelector('.catHead')
        return {
            rect:group.getBoundingClientRect(),
            title:heading.closest('.groupTitle').getBoundingClientRect(),
            heading:heading.getBoundingClientRect(),
            destination:destinations.get(heading) ?? null,
            items:bySection.get(group.querySelector('section')) ?? []
        }
    })
}

export function directoryHit(groups,x,y,previous) {
    const group=groups.find(g=>distanceTo(g.rect,x,y)===0)
    if (!group) return null
    // 标题旁的重命名和删除按钮始终不是落点。
    if (distanceTo(group.title,x,y)===0) {
        return distanceTo(group.heading,x,y)===0 ? group.destination : null
    }
    let nearest=group.destination, distance=11
    for (const slot of group.items) {
        const d=distanceTo(slot.rect,x,y)
        if (d<distance) {nearest=slot;distance=d}
    }
    // 新落点明确更近后才切换，避免在两格中线或末尾留白处来回抖动。
    if (previous && previous!==nearest && group.items.includes(previous)
        && distanceTo(previous.rect,x,y)<=distance+3) return previous
    if (group.destination && previous===group.destination && distance>8) return previous
    return nearest
}

// 投影到原始槽位。分类宽度和目录分组高度不固定，移动时保留各自尺寸。
export function offsets(slots, from, to, axis) {
    const shifts = new Map()
    if (from === to) return shifts
    const step = Math.sign(to-from)
    const start = slots[from].rect
    const end = slots[to].rect
    for (let i=from+step; i!==to+step; i+=step) {
        const {rect, node} = slots[i]
        const prev = slots[i-step].rect
        if (axis === 'x') {
            const gap = step>0 ? rect.left-prev.right : prev.left-rect.right
            shifts.set(node, [-step*(start.width+gap),0])
        } else if (axis === 'y') {
            const gap = step>0 ? rect.top-prev.bottom : prev.top-rect.bottom
            shifts.set(node, [0,-step*(start.height+gap)])
        } else shifts.set(node, [prev.left-rect.left,prev.top-rect.top])
    }
    const edge = step>0 && axis==='x' ? 'right' : 'left'
    const side = step>0 && axis==='y' ? 'bottom' : 'top'
    shifts.set(slots[from].node, [end[edge]-start[edge],end[side]-start[side]])
    return shifts
}

function lift(root, source, box) {
    // 镜像只展示已加载的图标与标题，不复制交互属性或重新请求网站图标。
    const card = document.createElement('div')
    card.className = 'dragPreview'
    card.inert = true
    card.setAttribute('aria-hidden','true')
    const style = getComputedStyle(source)
    card.style.cssText = 'width:'+box.width+'px;height:'+box.height+'px;color-scheme:'+style.colorScheme
    card.style.font = style.font
    card.style.flexDirection = style.flexDirection
    const image = source.querySelector('.logo img')
    if (image?.naturalWidth && image.getBoundingClientRect().width) {
        const icon = document.createElement('canvas')
        const size = Math.min(44, image.getBoundingClientRect().width)
        icon.width = icon.height = Math.ceil(size*devicePixelRatio)
        const scale = icon.width/Math.max(image.naturalWidth,image.naturalHeight)
        const w=image.naturalWidth*scale, h=image.naturalHeight*scale
        icon.getContext('2d')?.drawImage(image,(icon.width-w)/2,(icon.height-h)/2,w,h)
        icon.style.width = size+'px'
        card.append(icon)
    }
    const label = document.createElement('span')
    label.textContent = source.querySelector('.label')?.textContent ??
        source.querySelector('span:not(.dragHandle)')?.textContent ??
        Array.from(source.childNodes).filter(n=>n.nodeType===3).map(n=>n.textContent).join('')
    card.append(label)
    const sub = source.querySelector('small')
    if (sub && sub.offsetHeight) card.append(sub.cloneNode(true))
    root.append(card)
    return card
}

export function startPreview(root, state, kind) {
    const {source} = state
    const engines=source.closest('.engineListEditor')
    const main = engines || source.closest('main')
    const rail = source.closest('.category')
    // 连续拖拽时先结束上次回弹，避免把瞬时偏移算入槽位。
    for (const animation of main.getAnimations({subtree:true})) {
        if (animation.id==='pabu-drag-land'||animation.id==='fold') animation.cancel()
    }
    let slots = slotsFor(main,kind)
    // 分类接收书签与分类自身排序独立。吸顶栏可滚动，按指针实际覆盖的元素识别。
    const destinations = new Map()
    const strip = kind==='bookmark' && main.querySelector('.category')
    if (kind==='bookmark') {
        for (const button of main.querySelectorAll('[data-drop-category]')) {
            if (button.dataset.dropCategory!==source.dataset.owner) destinations.set(button,{button,category:true})
        }
    }
    let directory=kind==='bookmark' && main.querySelector('.directory')
        ? directoryGroups(main,slots,destinations) : null
    let origin = slots.find(s=>s.button===source)
    const axis = engines?'y':kind==='category' ? (rail?'x':'y') : null
    const box = source.getBoundingClientRect()
    const card = lift(engines?source.closest('dialog'):root,source,box)
    const hint=document.createElement('div')
    hint.className='dragDestination'
    hint.setAttribute('role','status')
    const reduced = matchMedia('(prefers-reduced-motion:reduce)').matches
    const scrollY=()=>engines?engines.scrollTop:window.scrollY
    let startY = scrollY(), expandTimer
    const startX = rail?.scrollLeft || 0
    const bounds = (engines||rail)?.getBoundingClientRect()
    let x=state.x, y=state.y, frame=0, target=null, placeholder=null, shifts=new Map()
    const left = box.left-x, top = box.top-y
    card.style.transformOrigin = -left+'px '+(-top)+'px'
    if (!reduced) card.classList.add('lifted')
    origin.node.classList.add('moving')
    main.classList.add('sorting')

    function hit() {
        if (x<0 || x>=innerWidth || y<0 || y>=innerHeight) return null
        if (bounds && (x<bounds.left || x>bounds.right || y<bounds.top || y>bounds.bottom)) return null
        const px = x+(rail?.scrollLeft||0)-startX
        const py = y+(rail?0:scrollY()-startY)
        if (!rail) {
            const under=root.elementFromPoint(x,y)
            if (under?.closest('header')) return null
            if (directory) return directoryHit(directory,px,py,target)
            if (kind==='bookmark') {
                const heading=under?.closest('[data-drop-category]')
                if (heading) return destinations.get(heading) || null
            }
            if (under?.closest('.rail')) return null
        }
        // 穿过卡片间距时吸附到较近的一侧，避免整排反复回弹。
        let nearest=null, distance=11
        for (const slot of slots) {
            const d=distanceTo(slot.rect,px,py)
            if (!d) return slot
            if (d<distance) {nearest=slot;distance=d}
        }
        return nearest
    }
    function preview(next) {
        if (next===target) return
        clearTimeout(expandTimer)
        placeholder?.classList.remove('dropTarget')
        placeholder=null
        if (target?.category) target.button.classList.remove('receiving')
        target=next
        let pending=new Map()
        if (target?.category) {
            target.button.classList.add('receiving')
            const fold=directory && target.button.parentElement.querySelector('.foldControl[aria-expanded=false]')
            if(fold)expandTimer=setTimeout(()=>{
                if(!fold.isConnected||hit()!==next||fold.getAttribute('aria-expanded')!=='false')return
                // 折叠区展开会改变后续所有分组的位置。等让位结束后只重测一次。
                fold.click()
                slots=slotsFor(main,kind)
                origin=slots.find(s=>s.button===source)
                directory=directoryGroups(main,slots,destinations)
                startY=scrollY()
                preview(hit())
            },480)
            card.dataset.destination=target.button.dataset.dropCategory
            hint.textContent='移至「'+target.button.dataset.categoryName+'」'
            root.append(hint)
        } else {
            delete card.dataset.destination
            hint.remove()
        }
        if (target && !target.category && target!==origin) {
            const group=slots.filter(s=>s.parent===target.parent)
            const end=group.indexOf(target)
            if (target.parent===origin.parent) {
                const to=target.button.dataset.appendGroup!=null ? end-1 : end
                pending=offsets(group,group.indexOf(origin),to,axis)
            } else {
                // 跨组借用末尾的添加位，为目标书签腾出插入空隙。
                const last=group.length-1
                pending=offsets(group,last,end,null)
                placeholder=group[last].node
                placeholder.classList.add('dropTarget')
            }
        }
        for (const node of shifts.keys()) if (!pending.has(node)) node.style.removeProperty('translate')
        for (const [node,[dx,dy]] of pending) node.style.translate=dx+'px '+dy+'px'
        shifts=pending
    }
    function draw() {
        frame=0
        card.style.translate=(x+left)+'px '+(y+top)+'px'
        const scroller=rail || (strip && root.elementFromPoint(x,y)?.closest('.category') && strip)
        const before=scroller?scroller.scrollLeft:scrollY()
        if (scroller) {
            const edge=scroller.getBoundingClientRect()
            if (x<edge.left+24) scroller.scrollLeft-=10
            else if (x>edge.right-24) scroller.scrollLeft+=10
        } else if (engines) {
            if(y<bounds.top+24) engines.scrollTop-=10
            else if(y>bounds.bottom-24) engines.scrollTop+=10
        } else if (y<56 || y>innerHeight-56) window.scrollBy(0,y<56?-14:14)
        preview(hit())
        if (target?.category) {
            hint.style.left=Math.max(8,Math.min(x-hint.offsetWidth/2,innerWidth-hint.offsetWidth-8))+'px'
            hint.style.top=(y>innerHeight-86?y-74:y+34)+'px'
        }
        if (before!==(scroller?scroller.scrollLeft:scrollY())) frame=requestAnimationFrame(draw)
    }
    return {
        update(event) {
            x=event.clientX
            y=event.clientY
            if (!frame) frame=requestAnimationFrame(draw)
        },
        finish(event, commit) {
            clearTimeout(expandTimer)
            cancelAnimationFrame(frame)
            if (commit) {
                x=event.clientX
                y=event.clientY
            }
            const drop=commit?hit():null
            for (const node of shifts.keys()) node.style.removeProperty('translate')
            placeholder?.classList.remove('dropTarget')
            if (target?.category) target.button.classList.remove('receiving')
            origin.node.classList.remove('moving')
            main.classList.remove('sorting')
            if (drop?.category && !reduced) {
                drop.button.animate([{scale:1.03},{scale:.96,offset:.35},{scale:1}],
                    {duration:285,easing:'cubic-bezier(.2,.8,.3,1.3)'})
            }
            const landing = !reduced && commit && drop && !drop.category
            const {scale, rotate, transformOrigin} = landing ? getComputedStyle(card) : {}
            hint.remove()
            card.remove()
            if (landing) {
                // React 提交后再读落位，兼容跨分类时按钮被重新创建。
                requestAnimationFrame(()=>{
                    const node=Array.from(main.querySelectorAll('[data-sort-kind="'+kind+'"]'))
                        .find(el=>el.dataset.sortId===source.dataset.sortId)
                    if (!node || main.classList.contains('sorting')) return
                    const rect=node.getBoundingClientRect()
                    const dx=x+left-rect.left, dy=y+top-rect.top
                    // 让落位距离决定回弹量，长距离跨组移动也最多越过目标 5px。
                    const bounce=Math.min(.065,5/Math.max(1,Math.hypot(dx,dy)))
                    const position=t=>(dx*t)+'px '+(dy*t)+'px'
                    node.animate([
                        {translate:position(1),scale,rotate,transformOrigin,easing:'cubic-bezier(.18,.64,.32,1)'},
                        {offset:.5,translate:position(-bounce),scale:.982,rotate:'.25deg',easing:'ease-in-out'},
                        {offset:.79,translate:position(bounce*.22),scale:1.006,rotate:'0deg',easing:'ease-out'},
                        {translate:'0 0',scale:1,rotate:'0deg',transformOrigin}
                    ],{id:'pabu-drag-land',duration:310})
                })
            }
            if (drop && drop!==origin) return drop.button
        }
    }
}

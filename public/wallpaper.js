// Private to this browser profile. Never pass image bytes through navigation settings.
const invalid = '请选择可正常打开的静态 JPG、PNG 或 WebP 图片'
function dimensions(width, height) {
    if (!width || !height || width > 8192 || height > 8192 || width * height > 24000000)
        throw Error('图片尺寸过大或无效，最长边限 8192 像素，总计不超过 2400 万像素')
}

// Bound decoder allocation from the container header before decoding pixels.
function inspect(view) {
    const u8 = i => view.getUint8(i)
    const tag = i => String.fromCharCode(...new Uint8Array(view.buffer, i, 4))
    const length = view.byteLength
    if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && tag(12) === 'IHDR') {
        dimensions(view.getUint32(16), view.getUint32(20))
        for (let i=8; i+12<=length; ) {
            const name=tag(i+4)
            if (name==='acTL' || name==='fcTL') break
            i+=12+view.getUint32(i)
            if (name==='IEND' && i===length) return 'image/png'
        }
    } else if (tag(0)==='RIFF' && tag(8)==='WEBP' && view.getUint32(4,true)+8===length) {
        let image=false
        for (let i=12; i<length;) {
            const name=tag(i), size=view.getUint32(i+4,true), p=i+8
            i=p+size+(size%2)
            if (i>length || name==='ANIM' || name==='ANMF') throw Error(invalid)
            if (name==='VP8X') {
                if (u8(p)&2) throw Error(invalid)
                dimensions(1+(view.getUint32(p+4,true)&0xffffff),1+(view.getUint32(p+6,true)>>>8))
            }
            if (name==='VP8 ' || name==='VP8L') {
                if (image) throw Error(invalid)
                image=true
                if (name==='VP8 ') dimensions(view.getUint16(p+6,true)&16383,view.getUint16(p+8,true)&16383)
                else {
                    const bits=view.getUint32(p+1,true)
                    dimensions(1+(bits&16383),1+((bits>>>14)&16383))
                }
            }
        }
        if (image) return 'image/webp'
    } else if (view.getUint16(0)===0xffd8 && view.getUint16(length-2)===0xffd9) {
        for (let i=2; i<length && u8(i)===255;) {
            while (u8(i)===255) i++
            const marker=u8(i++), size=view.getUint16(i)
            if (size<2 || marker===0xda) break
            if ([0xc0,0xc1,0xc2].includes(marker)) {
                dimensions(view.getUint16(i+5),view.getUint16(i+3))
                return 'image/jpeg'
            }
            i+=size
        }
    }
    throw Error(invalid)
}

// Use the dimmest or brightest sampled background to limit the scrim to
// what this part of the photograph needs. Flat white and black stay intact.
function linear(channel) {
    return channel<=.04045 ? channel/12.92 : ((channel+.055)/1.055)**2.4
}
function luminance([r,g,b],scale=1,offset=0) {
    return .2126*linear(r*scale+offset)+.7152*linear(g*scale+offset)+.0722*linear(b*scale+offset)
}
function zone(samples) {
    const average=samples.reduce((sum,rgb)=>sum+luminance(rgb),0)/samples.length
    const light=average>=.2
    // CSS composites in sRGB. Check the resulting linear luminance against
    // white or the darkest ink token (12% lightness, saturation <=32%).
    let opacity=0
    for (const rgb of samples) {
        const readable=a=>light ? luminance(rgb,1-a,a)>=.29 : luminance(rgb,1-a)<=.15
        if (readable(opacity)) continue
        let high=1
        while (high-opacity>.002) {
            const mid=(opacity+high)/2
            if (readable(mid)) high=mid
            else opacity=mid
        }
        opacity=high
    }
    return {light,average,opacity}
}

export function palette(data) {
    let r=0,g=0,b=0
    const values=[]
    for (let i=0;i<data.length;i+=4) {
        r+=data[i]; g+=data[i+1]; b+=data[i+2]
        values.push([data[i]/255,data[i+1]/255,data[i+2]/255])
    }
    const count=values.length
    const upper=zone(values.slice(0,count/2)), lower=zone(values.slice(count/2))
    const spread=(Math.max(r,g,b)-Math.min(r,g,b))/count
    const hue=Math.round(360+Math.atan2(Math.sqrt(3)*(g-b),2*r-g-b)*180/Math.PI)%360
    return {hue,saturation:spread<6?0:Math.min(32,Math.round(12+spread/3)),
        linear:true,top:upper.average,bottom:lower.average,upper,lower}
}

function sample(image,aspect=image.width/image.height,visible=false) {
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=48
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#172332'
    ctx.fillRect(0,0,48,48)
    const w=Math.min(image.width,image.height*aspect)
    const h=Math.min(image.height,image.width/aspect)
    ctx.drawImage(image,(image.width-w)/2,(image.height-h)/2,w,h,0,0,48,48)
    const pixels=ctx.getImageData(0,0,48,48).data
    const result=palette(pixels)
    // Keep the visible crop in memory only. The stored record has no pixel grid.
    if (visible) result.pixels=pixels
    return result
}

export async function validate(file) {
    if (!file.size || file.size>5*1024*1024) throw Error('请选择非空且不超过 5 MiB 的图片')
    const bytes=await file.arrayBuffer()
    let type
    try { type=inspect(new DataView(bytes)) }
    catch (error) { throw error instanceof RangeError ? Error(invalid) : error }
    if (file.type && file.type!==type) throw Error(invalid)
    const blob=new Blob([bytes],{type})
    const image=await createImageBitmap(blob).catch(()=>{throw Error(invalid)})
    try {
        dimensions(image.width,image.height)
        return {blob,ratio:image.width/image.height,...sample(image)}
    } finally { image.close() }
}

const key='personal'
const storageError='壁纸存储不可用，请检查浏览器权限或剩余空间'
function slot(value,expected) {
    return new Promise((resolve,reject)=>{
        let blocked=false
        const open=indexedDB.open('pabu-wallpaper',1)
        open.onupgradeneeded=()=>open.result.createObjectStore('wall')
        open.onerror=open.onblocked=()=>{blocked=true;reject(Error(storageError))}
        open.onsuccess=()=>{
            const db=open.result
            if (blocked) return db.close()
            try {
                const write=value!==undefined
                const tx=db.transaction('wall',write?'readwrite':'readonly')
                const store=tx.objectStore('wall')
                const read=store.get(key)
                tx.onabort=()=>reject(Error(storageError))
                tx.oncomplete=()=>resolve(read.result)
                if (write) read.onsuccess=()=>{
                    if (read.result?.id!==expected) {
                        reject(Error('其他标签页已更新壁纸，请重新选择'))
                        tx.abort()
                    } else {
                        try {
                            if (value) store.put(value,key)
                            else store.delete(key)
                        } catch { tx.abort() }
                    }
                }
            } catch { reject(Error(storageError)) }
            finally { db.close() }
        }
    })
}

// Only the personal home owns a URL. Other surfaces receive bounded colours.
export function watchWallpaper(render,report=()=>{}) {
    const root=document.documentElement
    let channel,sequence=0,current,url,disposed=false,busy=false
    try { channel=new BroadcastChannel('pabu-wallpaper') } catch {}
    // Resample only on the private home, after a change of the visible crop.
    let timer
    async function crop() {
        const source=current
        if (!render || !source || disposed) return
        try {
            const image=await createImageBitmap(source.blob)
            try {
                if (!disposed && current===source) render({...source,...sample(image,innerWidth/innerHeight,true)},url)
            } finally { image.close() }
        } catch { if (!disposed && current===source) report(invalid) }
    }
    function resize() {
        clearTimeout(timer)
        timer=setTimeout(crop,150)
    }
    if (render) window.addEventListener('resize',resize)
    function paint(record) {
        if (record?.id===current?.id) return
        const old=url
        url=render && record ? URL.createObjectURL(record.blob) : null
        current=render ? record : record && {id:record.id}
        root.toggleAttribute('data-tinted',!!record)
        root.toggleAttribute('data-wall-light',!!record && record.top+record.bottom>=(record.linear ? .4 :1.08))
        root.style.setProperty('--wall-hue',record ? String(record.hue) : '')
        root.style.setProperty('--wall-sat',record ? record.saturation+'%' : '')
        render?.(record,url)
        if (record) crop()
        if (old) URL.revokeObjectURL(old)
    }
    async function refresh() {
        const token=++sequence
        try {
            const value=await slot()
            if (!disposed && token===sequence) paint(value)
        } catch { if (!disposed && token===sequence) report(storageError) }
    }
    if (channel) channel.onmessage=refresh
    const events=['pageshow','focus']
    const onStorage=event=>{if(event.key==='pabu.wall.changed')refresh()}
    window.addEventListener('storage',onStorage)
    events.forEach(name=>window.addEventListener(name,refresh))
    refresh()
    return {
        async change(file) {
            if (busy || disposed) return
            busy=true
            const expected=current?.id
            try {
                const next=file ? {...await validate(file),id:Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')} : null
                if (disposed) return
                await slot(next,expected)
                try { channel?.postMessage('updated') } catch {}
                if (!channel || disposed) try { localStorage.setItem('pabu.wall.changed',String(Date.now())) } catch {}
                if (!disposed) await refresh()
            } catch (error) {
                if (!disposed) { report(error.message || storageError); await refresh() }
            } finally { busy=false }
        },
        close() {
            disposed=true
            clearTimeout(timer)
            window.removeEventListener('resize',resize)
            window.removeEventListener('storage',onStorage)
            channel?.close()
            events.forEach(name=>window.removeEventListener(name,refresh))
            if (url) URL.revokeObjectURL(url)
            root.removeAttribute('data-tinted')
            root.removeAttribute('data-wall-light')
            root.style.removeProperty('--wall-sat')
            root.style.removeProperty('--wall-hue')
        }
    }
}

// Use the same centre/cover crop as the private home. A flat tint or a
// preview without a photograph never needs access to the original file.
export function surfaceTone(el,pixels,previous) {
    if (!pixels) return document.documentElement.hasAttribute('data-wall-light') ? 'light' : 'dark'
    const box=el.getBoundingClientRect()
    const samples=[]
    const cell=(n,size)=>Math.min(47,Math.max(0,Math.floor(n*48/size)))
    for (const y of [.1,.5,.9]) for (const x of [.1,.5,.9]) {
        const i=4*(cell(box.top+box.height*y,innerHeight)*48+cell(box.left+box.width*x,innerWidth))
        samples.push([pixels[i]/255,pixels[i+1]/255,pixels[i+2]/255])
    }
    const median=samples.map(rgb=>luminance(rgb)).sort((a,b)=>a-b)[4]
    const tone=median>=.22?'light':median<=.16?'dark':previous||surfaceTone(el,null)
    const light=tone==='light'
    // Include a pressed row, the specular highlight and secondary text.
    const menu=el.matches('.picker')
    let alpha=menu ? (light ? .56 : .74) : (light ? .72 : .82)
    const ink=light ? (menu ? .011 : .058) : (menu ? 1 : .68)
    function safe(rgb) {
        const bg=light?luminance(rgb,(1-alpha)*.89,alpha*.89):
            luminance(rgb,(1-alpha)*.8*.86,(alpha*.067*.8+.2)*.86+.14)
        return light?(bg+.05)/(ink+.05)>=4.5:(ink+.05)/(bg+.05)>=4.5
    }
    while(alpha<1 && !samples.every(safe)) alpha=Math.min(1,alpha+.08)
    el.style.setProperty('--surface-opacity',String(alpha))
    return tone
}

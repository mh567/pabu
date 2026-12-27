import {startPreview} from './drag-preview.mjs'

export const SYNC_FRESH_MS = 60000

// 只向界面返回固定文案。恢复的连接及磁盘指纹本身不证明云端仍然一致。
export function syncBadge(app, online, now) {
    const connection = app.syncConnection
    const checked = app.syncVerified
    if (app.syncState === 'error' || app.syncError || app.localError || app.storagePaused || app.syncHalted || app.syncStopRetry ||
        app.syncStatus === 'failed') return {state:'error', label:'需要检查同步'}
    if (app.syncRestoring || app.identityPending) return {state:'checking', label:'正在核对'}
    if (!connection) return app.syncPending ? {state:'pending',label:'待处理'} : {state:'local',label:'未连接'}
    if (!online) return {state:'offline',label:'离线'}
    if (connection.personalPaused || app.syncStatus === 'paused') return {state:'paused',label:'已暂停'}
    if (connection.comparison || app.syncConflict || app.syncStatus === 'conflict') return {state:'conflict',label:'等待比较'}
    if (app.syncResetAttempt || app.syncPending || app.localPending || app.syncUploadInFlight || app.localSettingsChanged() ||
        app.syncStatus === 'pending' || app.syncStatus === 'syncing') return {state:'pending',label:'待同步'}
    if (app.syncStatus === 'synced' && checked?.connection === connection &&
        connection.spaceId && connection.deviceToken && Number.isSafeInteger(connection.revision) && connection.revision>0 &&
        Number.isFinite(checked.at) &&
        checked.revision === connection.revision && now >= checked.at && now - checked.at < SYNC_FRESH_MS &&
        checked.key && checked.key === app.syncUploadedPayloadKey && checked.key === app.syncPayloadKey())
        return {state:'synced',label:'已同步'}
    return {state:'unknown',label:'尚未确认同步'}
}

// 只有松手会触发排序。取消、切换布局和失去捕获共用清理路径。
export function sortProps(root, drag, kind, id, move) {
    function finish(event, commit) {
        const state = drag.current
        if (!state || state.pointer !== event.pointerId || state.source!==event.currentTarget) return
        drag.current = null
        state.listeners?.abort()
        const target = state.preview?.finish(event,commit)
        if (!commit && state.source.hasPointerCapture?.(state.pointer)) state.source.releasePointerCapture(state.pointer)
        if (!target) return
        if (kind==='bookmark' && target.dataset.dropCategory!=null) move(undefined,target.dataset.dropCategory)
        else move(target.dataset.sortId,target.dataset.appendGroup)
    }
    return {
        'data-sort-kind':kind, 'data-sort-id':id,
        onPointerDown(event) {
            if (!event.isPrimary || event.button !== 0 || drag.current) return
            const source = event.currentTarget
            source.removeAttribute('data-dragged')
            if (event.pointerType === 'touch' && event.target && !event.target.closest?.('.dragHandle')) return
            const pointerId=event.pointerId
            source.setPointerCapture(pointerId)
            const cancel=()=>finish({pointerId,currentTarget:source},false)
            drag.current = {source,cancel,pointer:pointerId,x:event.clientX,y:event.clientY,
                holdUntil:event.pointerType==='touch'?event.timeStamp+220:0}
        },
        onPointerMove(event) {
            const state = drag.current
            if (!state || state.pointer !== event.pointerId) return
            if (!state.moved && Math.hypot(event.clientX-state.x,event.clientY-state.y)<8) return
            const box = state.source.closest('.category')
            if (!state.moved && event.timeStamp < state.holdUntil) {
                state.scrolling = box && Math.abs(event.clientX-state.x)>Math.abs(event.clientY-state.y) ? 'x' : 'y'
            }
            state.moved = true
            state.source.dataset.dragged = 'true'
            if (state.scrolling) {
                if (state.scrolling === 'x') box.scrollLeft += state.x-event.clientX
                else (state.source.closest('.engineListEditor')||window).scrollBy(0,state.y-event.clientY)
                state.x = event.clientX
                state.y = event.clientY
                return
            }
            if (!state.preview) {
                state.preview=startPreview(root,state,kind)
                state.listeners=new AbortController()
                const options={capture:true,signal:state.listeners.signal}
                window.addEventListener('keydown',e=>{
                    if (e.key!=='Escape') return
                    e.preventDefault()
                    e.stopPropagation()
                    state.cancel()
                },options)
                window.addEventListener('blur',state.cancel,{signal:options.signal})
                window.addEventListener('resize',state.cancel,options)
                document.addEventListener('visibilitychange',state.cancel,options)
            }
            state.preview.update(event)
        },
        onDragStart:event=>event.preventDefault(),
        onPointerUp:event=>finish(event,true),
        onPointerCancel:event=>finish(event,false),
        onLostPointerCapture:event=>finish(event,false),
        onClickCapture(event) {
            if (event.detail && event.currentTarget.dataset.dragged) {
                event.preventDefault()
                event.stopPropagation()
            }
        }
    }
}

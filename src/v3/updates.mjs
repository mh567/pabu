// One timestamp per origin. A version is only a hint until the active worker confirms it.
const KEY = 'pabu.home.update'
const INTERVAL = 6 * 60 * 60 * 1000
const valid = value => typeof value === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value)

export function newer(candidate, current) {
    if (!valid(candidate) || !valid(current)) return false
    const a = candidate.split('.').map(Number), b = current.split('.').map(Number)
    return (a[0]-b[0] || a[1]-b[1] || a[2]-b[2]) > 0
}

export function refreshBlock(app) {
    if (app.transferActive || app.workspace || document.querySelector('.rtc-overlay,.share-shell:not([hidden])'))
        return '请先完成分享或传输，再更新'
    if (app.syncRestoring || app.syncBusy || app.syncChecking || app.syncAdopting ||
        app.syncUploadInFlight || app.syncPending || app.syncConflict || app.syncResetAttempt ||
        ['syncing','pending','conflict'].includes(app.syncStatus))
        return '请先完成同步或处理同步冲突，再更新'
    if (app.storagePaused || app.localError || app.localPending || app.localSettingsSaving ||
        app.hasLocalDraft() || app.hasPasteDraft() || app.syncDialogEl)
        return '请先保存修改并关闭其他操作窗口，再更新'
    return ''
}

function askWorker(worker, version, signal) {
    return new Promise((resolve, reject) => {
        const {port1, port2} = new MessageChannel()
        const timer = setTimeout(() => finish(false), 20000)
        function finish(ok) {
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
            port1.close()
            if (ok) resolve()
            else reject(Error('更新资源尚未就绪，请稍后重试'))
        }
        const cancel = () => finish(false)
        if (signal.aborted) return cancel()
        signal.addEventListener('abort', cancel)
        port1.onmessage = event => finish(event.data?.ready === version)
        try { worker.postMessage({type:'pabu-prepare-update', version}, [port2]) }
        catch { finish(false) }
    })
}

async function prepare(version, signal, stage) {
    const service = navigator.serviceWorker
    const registration = await service?.getRegistration()
    if (signal.aborted) throw Error()
    if (!registration) {
        // HTTP deployments without service workers must verify the actual entry too.
        if (service?.controller) throw Error('页面正在切换版本，请稍后重试')
        const response = await fetch('/', {cache:'reload', signal})
        const html = await response.text()
        if (!response.ok || !html.includes('<meta name="pabu-version" content="'+version+'">'))
            throw Error('新版首页尚未就绪，请稍后重试')
        return null
    }
    stage('install')
    if (!registration.installing && !registration.waiting) await registration.update()
    if (signal.aborted) throw Error()
    const next = registration.installing || registration.waiting
    if (next || registration.active !== service.controller || registration.active?.state === 'activating') {
        await new Promise((resolve, reject) => {
            const active = next || registration.active
            const done = () => {
                if (!signal.aborted && active && active.state !== 'redundant' &&
                    (active.state !== 'activated' || active !== service.controller)) return
                active?.removeEventListener('statechange', done)
                service.removeEventListener('controllerchange', done)
                signal.removeEventListener('abort', done)
                if (signal.aborted || !active || active.state !== 'activated') reject(Error('更新尚未就绪'))
                else resolve()
            }
            service.addEventListener('controllerchange', done)
            active?.addEventListener('statechange', done)
            signal.addEventListener('abort', done)
            done()
        })
    }
    const worker = service.controller
    if (!worker || worker !== registration.active) throw Error('新版尚未接管页面')
    stage('verify')
    await askWorker(worker, version, signal)
    if (worker !== service.controller) throw Error('版本已变化，请重新检查')
    return worker
}

export function monitorUpdates(current, publish, prepareVersion = prepare) {
    let memory, job, ready, pending, dismissed, stopped = false, abort
    const service = navigator.serviceWorker
    function read() {
        try { return JSON.parse(localStorage.getItem(KEY)) || memory }
        catch { return memory }
    }
    function remember(value) {
        memory = value
        try { localStorage.setItem(KEY, JSON.stringify(value)) } catch {}
    }
    function emit(message, busy = false) {
        if (!stopped) publish({message, busy, version:ready?.version, dismissed:ready?.version === dismissed})
    }
    async function run(manual) {
        if (stopped || (!manual && document.hidden)) return
        if (!navigator.onLine) { if (manual) emit('当前离线，请联网后重试'); return }
        const prior = read(), now = Date.now()
        const recent = prior && now >= prior.at && now-prior.at < INTERVAL
        // 超时不会取消浏览器已经开始的安装。仅原页面在接管后补验一次。
        const late = !manual && recent && pending && pending.at === prior.at && pending.worker !== service?.controller ? pending : null
        let version = late?.version ?? prior?.version
        if (!manual && recent && (!newer(version,current) || ready?.version === version)) return
        abort = new AbortController()
        const {signal} = abort
        let phase, previous
        let timeout = setTimeout(() => abort.abort(), 30000)
        function stage(name) {
            if (signal.aborted || stopped) return
            phase = name
            clearTimeout(timeout)
            if (name === 'install') {
                previous = service.controller
                timeout = setTimeout(() => abort.abort(), 30000)
                if (manual) emit('正在下载 v'+version+' 的更新资源…', true)
            } else {
                // 资源核验使用 askWorker 自身的限时，不与安装共用剩余时间。
                if (manual) emit('正在核验 v'+version+' 的缓存…', true)
            }
        }
        try {
            if (!manual && recent) {
                const worker = service?.controller
                if (!worker) return
                if (late) {
                    pending = null
                    if (late.manual) emit('正在核验 v'+version+' 的缓存…', true)
                }
                await askWorker(worker, version, signal)
                if (signal.aborted || worker !== service.controller) throw Error()
                if (late) remember({at:prior.at,version})
                if (late?.manual) dismissed = null
                ready = {version,worker}
                emit('')
                return
            }
            pending = null
            remember({at:now})
            if (manual) emit('正在检查更新…', true)
            const response = await fetch('/api/version', {cache:'no-store',signal})
            if (!response.ok) throw Error()
            const data = await response.json()
            version = data.version
            if (!valid(version) || data.releaseDate === null || signal.aborted) throw Error()
            if (!newer(version,current)) {
                if (!manual && !ready) return
                ready = null
                emit(version === current ? '已是最新版本' : '服务器版本较早，已保留当前页面')
                return
            }
            if (manual) emit('正在准备 v'+version+'…', true)
            const worker = await Promise.race([
                prepareVersion(version, signal, stage),
                new Promise((_, reject) => signal.addEventListener('abort', reject, {once:true}))
            ])
            if (signal.aborted || stopped) throw Error()
            remember({at:now,version})
            ready = {version,worker}
            if (manual) dismissed = null
            emit('')
        } catch {
            if (stopped) return
            if (phase === 'install' && signal.aborted) pending = {at:now,version,worker:previous,manual}
            if (!manual && !late?.manual) return
            ready = null
            if (pending) emit('新版尚未接管，接管后会自动核验，也可以重试')
            else if (late || phase === 'verify') emit('新版缓存尚未就绪，请稍后重试')
            else emit('更新检查或下载未完成，请稍后重试')
        } finally { clearTimeout(timeout) }
    }
    function check(manual = false) {
        if (job || stopped || !valid(current)) return job
        const task = () => run(manual)
        job = (navigator.locks ? navigator.locks.request(KEY, task).catch(() => emit('检查失败，请重试')) : task())
            .finally(() => { job = null })
        return job
    }
    const automatic = () => { if (!document.hidden && document.readyState === 'complete') check() }
    const shared = event => { if (event.key === KEY) automatic() }
    function changed() {
        if (ready && ready.worker !== service.controller) {
            ready = null
            emit('版本已变化，请重新检查')
        }
        automatic()
    }
    return {
        start() {
            window.addEventListener('load', automatic)
            window.addEventListener('online', automatic)
            window.addEventListener('storage', shared)
            document.addEventListener('visibilitychange', automatic)
            service?.addEventListener('controllerchange', changed)
            automatic()
        },
        stop() {
            stopped = true
            abort?.abort()
            window.removeEventListener('load', automatic)
            window.removeEventListener('online', automatic)
            window.removeEventListener('storage', shared)
            document.removeEventListener('visibilitychange', automatic)
            service?.removeEventListener('controllerchange', changed)
        },
        check,
        dismiss() { dismissed = ready?.version; emit('') },
        apply(blocked) {
            if (!ready || job || stopped) return
            if ((service?.controller || null) !== ready.worker) {
                ready = null
                emit('版本已变化，请重新检查')
                return
            }
            const reason = blocked()
            if (reason) { emit(reason); return }
            window.location.reload()
        }
    }
}

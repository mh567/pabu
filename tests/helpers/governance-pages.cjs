'use strict';

const path = require('node:path');
const used = new WeakSet();
const standard = { width: 1280, height: 720 };
let registered;

function registerAuthorizedPages(pages) {
    if (registered) throw Error('本进程已注册授权隔离页');
    registered = authorizedPool(pages);
}

function resolveProvider() {
    if (registered) return registered;
    const file = process.env.PABU_GOVERNANCE_PAGES;
    if (!file) return globalThis.pabuGovernancePages;
    if (!path.isAbsolute(file)) throw Error('PABU_GOVERNANCE_PAGES 需要本地授权模块的绝对路径');
    let source;
    try { source = require(file); }
    catch (cause) { throw Error('授权隔离页模块加载失败，请检查路径和依赖', { cause }); }
    if (Array.isArray(source)) registerAuthorizedPages(source);
    else if (typeof source === 'function') registered = source;
    else throw Error('授权模块须导出独占页面数组或提供器函数');
    return registered;
}

function authorizedPool(pages) {
    const available = [...pages];
    return (_t, { count }) => {
        if (available.length < count) throw Error('授权隔离页不足，请为每台测试设备提供独占空白页');
        return available.splice(0, count);
    };
}

function exclusive(page) {
    const context = page.context();
    if (typeof context?.pages !== 'function' || typeof context.close !== 'function') {
        throw Error('授权页面缺少独占上下文接口');
    }
    const tabs = context.pages();
    if (tabs.length !== 1 || tabs[0] !== page) throw Error('测试页必须独占上下文');
    return context;
}

const leases = new WeakMap();

function verify(lease, cleanup = false) {
    if (lease.ending && !cleanup) throw Error('授权测试已结束');
    const { page, context } = lease;
    if (lease.lost) throw lease.lost;
    if (lease.destroyed || page.isClosed()) throw Error('授权测试页已关闭');
    try {
        if (page.context() !== context) throw Error('授权上下文归属变化');
        exclusive(page);
        const url = page.url();
        if (url === 'about:blank' && !lease.started) return;
        const base = lease.origin();
        if (!base || new URL(url).origin !== base) throw Error('页面已离开本例授权来源，保留现场');
        lease.started = true;
    } catch (error) {
        lease.lost = error;
        throw error;
    }
}

// 交付成功后由用例释放。交付前失去归属时仅释放新句柄，保留页面现场。
async function rejectUndeliveredHandle(handle, error) {
    try { await handle.dispose(); }
    catch (release) { throw new AggregateError([error, release], '归属变化且句柄释放失败'); }
    throw error;
}

// Locator 可长期持有，实际调用时仍须核对原页面。仅包装脚本使用的同步定位器工厂。
const locators = new Set(['locator','getByRole','getByText','first','last','filter','nth']);
function guarded(lease, target = lease.page) {
    return new Proxy(target, {
        get(object, key, receiver) {
            const value = Reflect.get(object, key, object);
            if (key === 'keyboard') return guarded(lease, value);
            if (typeof value !== 'function') return value;
            return (...args) => {
                verify(lease);
                if (object === lease.page && args[0] === 'request' && (key === 'on' || key === 'off')) {
                    if (!lease.listeners) throw Error('需要启用治理请求监听');
                    if (key === 'on') lease.listeners.add(args[1]);
                    else lease.listeners.delete(args[1]);
                    return receiver;
                }
                if (key === 'goto') {
                    const base = lease.origin();
                    if (!base || new URL(args[0], base).origin !== base) throw Error('导航超出本例授权来源');
                    if (args[0] !== base) args[0] = new URL(args[0], base).href;
                    lease.started = true;
                }
                const result = value.apply(object, args);
                if (locators.has(key)) return guarded(lease, result);
                if (result?.then) return result.then(output => {
                    try { verify(lease); }
                    catch (error) {
                        if (key === 'evaluateHandle') return rejectUndeliveredHandle(output, error);
                        throw error;
                    }
                    return output;
                });
                return result;
            };
        }
    });
}

// 访客流程自行核实和收起本例弹层。回收器保留任何额外流程，包括没有输入框的确认层。
async function expectClosedDialog(page) {
    const lease = leases.get(page);
    verify(lease);
    lease.explicitDialogs = true;
    await page.evaluate(() => {
        if (window.app.syncDialogEl || document.querySelector('.ui-dialog-overlay')) {
            throw Error('出现未确认弹层，保留现场');
        }
    });
}

function checkBlank(page) {
    const lease = leases.get(page);
    if (lease) page = lease.page;
    if (page.isClosed()) throw Error('授权测试页已关闭');
    if (page.url() !== 'about:blank') throw Error('需要已授权的空白测试页');
    if (lease) verify(lease);
    return exclusive(page);
}

const routes = new WeakMap();

async function trackSyncRoute(page, handler) {
    const lease = leases.get(page);
    const raw = lease?.page || page;
    const pattern = page === raw ? '**/api/sync/config' : lease.origin() + '/api/sync/config';
    const callback = page === raw ? handler : route => {
        verify(lease);
        return handler(route);
    };
    const remove = async (cleanup = false) => {
        if (routes.get(raw) !== remove) return;
        if (lease) verify(lease, cleanup);
        await raw.unroute(pattern, callback);
        routes.delete(raw);
    };
    routes.set(raw, remove);
    await page.route(pattern, callback);
    return () => remove();
}

// 由页面执行，每次调用只推进一个清理步骤。
async function settlePage({ base, explicitDialogs }) {
    if (location.origin !== base) return false;
    if (explicitDialogs && (window.app?.syncDialogEl || window.document.querySelector('.ui-dialog-overlay'))) return false;
    const hasInput = () => !window.document?.querySelector ||
        window.document.querySelector('.ui-dialog-overlay input, .ui-dialog-overlay textarea');
    if (hasInput() || window.document.querySelector('#searchInput')?.value) return false;
    const app = window.app;
    if (app?.configDirty || app?.originalSiteDraft || app?.siteConflict || app?.pendingNavigation ||
        app?.syncPolicyDraft || app?.policyUnconfirmed || app?.workspace?.querySelector('textarea')?.value) return false;
    if (app?.adminPreferences?.dirty || app?.adminPreferences?.saving ||
        app?.transferActive || app?.policySaving || app?.navigationSaving || app?.configSaving ||
        app?.syncBulkBusy || app?.syncUploadInFlight || app?.syncBusy || app?.resettingSpaces?.size ||
        app?.localSettingsSaving || app?.themeStyleSaving || app?.hasPasteDraft?.() ||
        app?.localPending || app?.localError || app?.localSettingsChanged?.()) return false;
    if (app?.syncDialogEl) { await app.closeSyncDialog(); return 'dialog'; }
    if (app?.editLayout) { await app.cancelEditSession(); return 'editor'; }
    if (app?.policyUnconfirmed || app?.pendingNavigation || app?.transferActive ||
        app?.syncDialogEl || app?.editLayout || app?.localPending || app?.localError ||
        app?.workspace?.querySelector('textarea')?.value?.trim()) return false;
    if (app?.adminPage) app.clearPrivateState();
    if (hasInput()) return false;
    return !app?.configDirty && !app?.syncPolicyDraft && !app?.pendingNavigation && !app?.originalSiteDraft;
}

// 确认点击可能先于请求事件和用例超时。先保护现场，匹配后由原请求接管。
async function confirmSpaceWrite(page, id, action) {
    const lease = leases.get(page);
    verify(lease);
    if (!lease.started || !lease.pending || lease.intent || !id ||
        !['disable','enable','delete'].includes(action)) throw Error('无法确认单项治理写入，保留现场');
    const endpoint = action === 'delete' ? 'delete' : 'disable';
    lease.intent = { path: '/api/admin/sync-spaces/' + encodeURIComponent(id) + '/' + endpoint, action };
    await page.locator('.ui-dialog button[type="submit"]').click();
}

function matchesIntent(intent, path, request) {
    if (intent?.path !== path) return false;
    if (intent.action === 'delete') return true;
    try {
        return request.postDataJSON()?.disabled === (intent.action === 'disable');
    } catch {
        return false;
    }
}

function observeRequests(lease) {
    const { page } = lease;
    if (typeof page.on !== 'function' || typeof page.off !== 'function') {
        throw Error('治理页需要请求监听与精确解除能力');
    }
    const listeners = lease.listeners = new Set();
    const pending = lease.pending = new Set();
    const start = request => {
        // 首次导航的主文档请求可能早于临时站点接管空白页。
        if (lease.ending || lease.lost || lease.destroyed || page.isClosed() || page.url() === 'about:blank') return;
        try { verify(lease); } catch { return; }
        const url = new URL(request.url());
        if (url.origin !== lease.origin()) return;
        if (request.method() === 'POST' &&
            /^\/api\/admin\/sync-spaces\/[^/]+\/(disable|delete)$/.test(url.pathname)) {
            pending.add(request);
            if (matchesIntent(lease.intent, url.pathname, request)) lease.intent = null;
        }
        for (const listener of listeners) listener(request);
    };
    // 传输失败时服务端结果未知，保留原现场。仅同一请求完整结束才解除保护。
    const finish = request => {
        if (lease.ending || lease.lost || !pending.has(request)) return;
        try { verify(lease); } catch (error) { lease.lost = error; return; }
        pending.delete(request);
    };
    page.on('request', start);
    page.on('requestfinished', finish);
    lease.detach = () => {
        listeners.clear();
        page.off('request', start);
        page.off('requestfinished', finish);
    };
}

async function dispose(lease) {
    if (lease.lost) throw lease.lost;
    if (lease.intent || lease.pending?.size) throw Error('单项治理写入尚未确认，保留现场');
    const { page, context, origin } = lease;
    if (lease.destroyed || context.isClosed?.()) return;
    if (page.isClosed()) {
        if (page.context() !== context || context.pages().length !== 0) {
            throw Error('原页关闭后上下文归属变化，保留现场');
        }
        await context.close();
        return;
    }
    verify(lease, true);
    if (page.url() !== 'about:blank') {
        const base = origin();
        if (routes.has(page)) {
            await routes.get(page)(true);
            verify(lease, true);
        }
        // 每次只执行一步。跨过异步操作后，先在宿主侧核对原页，再决定下一步。
        const steps = new Set();
        for (;;) {
            await context.checkIdle?.();
            verify(lease, true);
            const safe = await page.evaluate(settlePage, {base, explicitDialogs: lease.explicitDialogs});
            verify(lease, true);
            if (safe === true) break;
            if (!['dialog','editor'].includes(safe) || steps.has(safe)) {
                throw Error('测试页仍忙或归属变化，保留现场');
            }
            steps.add(safe);
        }
    }
    await context.close();
}

async function governancePages(t, options, provider) {
    if (provider === undefined) provider = resolveProvider();
    if (typeof provider !== 'function') {
        throw new Error('需要已授权的隔离页提供器，请设置 PABU_GOVERNANCE_PAGES，详见 docs/development-workflow.md');
    }
    const { count, viewport, origin } = options;
    const supplied = await provider(t, { count });
    if (!Array.isArray(supplied) || supplied.length < count) throw Error('授权空白页不足');
    const pages = supplied.slice(0, count);
    const contexts = new Set();
    const group = [];
    let base;
    const fixedOrigin = () => base ??= origin?.();
    for (const page of pages) {
        if (!['isClosed', 'url', 'context', 'setViewportSize', 'evaluate', 'goto'].every(key => typeof page?.[key] === 'function')) {
            throw Error('需要授权的 Playwright 页面对象');
        }
        const context = checkBlank(page);
        if (used.has(context) || contexts.has(context)) throw Error('测试上下文重复使用');
        contexts.add(context);
        group.push({ page, context, origin: fixedOrigin });
    }
    for (const context of contexts) used.add(context);
    const handles = group.map(lease => {
        lease.context.once?.('close', () => { lease.destroyed = true; });
        const handle = origin ? guarded(lease) : lease.page;
        leases.set(lease.page, lease);
        leases.set(handle, lease);
        return handle;
    });
    // 脚本会逐台 shift，清理钩子保留完整的原始列表。
    t.after(async () => {
        for (const lease of group) lease.ending = true;
        const results = await Promise.allSettled(group.map(async lease => {
            lease.detach?.();
            await dispose(lease);
        }));
        const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
        if (failures.length) throw new AggregateError(failures, '部分隔离页清理失败');
    });
    for (const [i, page] of handles.entries()) {
        checkBlank(page);
        if (options.trackWrites) observeRequests(group[i]);
        await page.setViewportSize(i === 0 && viewport ? viewport : standard);
    }
    return handles;
}

module.exports = { expectClosedDialog, governancePages, authorizedPool, registerAuthorizedPages, checkBlank, trackSyncRoute, confirmSpaceWrite };

((root) => {
    'use strict';

    const passwordRule = '新密码须为 12 至 72 位可见 ASCII 字符，包含大写、小写、数字、符号中至少三类，禁止空格、中文和表情';
    const preferenceFields = ['displayName', 'guestEditing', 'showClock', 'canLogoutAll'];

    // 与服务端共用同一组边界测试，仅约束新管理密码。
    function strongPassword(value) {
        return typeof value === 'string' && /^[!-~]{12,72}$/.test(value) &&
            [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(value)).length >= 3;
    }

    function validPreferences(data, saved, changes) {
        // 正常回执直接返回快照。即使字段齐全，带错误的快照也不能作为确认依据。
        if (!data || data.error || !Number.isSafeInteger(data.revision) || data.revision < 1 ||
            typeof data.displayName !== 'string' || !data.displayName.trim() ||
            [...data.displayName.trim()].length > 40 || /[\p{Cc}\p{Cs}]/u.test(data.displayName) ||
            typeof data.guestEditing !== 'boolean' || typeof data.showClock !== 'boolean' ||
            typeof data.canLogoutAll !== 'boolean') return false;
        if (!saved) return true;
        // 保存只能确认本次提交的下一版。重读可以接受其他会话推进的完整版本。
        if (changes) {
            if (data.revision !== saved.revision + 1) return false;
        } else if (data.revision !== saved.revision) {
            return data.revision > saved.revision;
        }
        return preferenceFields.every(key => data[key] === (changes?.[key] ?? saved[key]));
    }

    function differences(before, after, panel) {
        const rows = [];
        if (!before || !after) return rows;
        const describe = item => item.title || item.name || item.id;
        function compare(kind, left, right, fields, order = true) {
            const old = new Map(left.map(x => [x.id, x]));
            const next = new Map(right.map(x => [x.id, x]));
            for (const [id, item] of old) {
                if (!next.has(id)) rows.push({ kind, id, action: '移除', label: '移除' + kind + '「' + describe(item) + '」' });
            }
            for (const [id, item] of next) {
                const prev = old.get(id);
                if (!prev) {
                    rows.push({ kind, id, action: '新增', label: '新增' + kind + '「' + describe(item) + '」' });
                    continue;
                }
                const edits = Object.entries(fields).filter(([key]) => prev[key] !== item[key]).map(([key, name]) => {
                    const value = (source, row) => key === 'category'
                        ? source.categories.find(c => c.id === row[key])?.name : row[key] ?? '未设置';
                    return name + ' ' + value(before, prev) + ' → ' + value(after, item);
                });
                if (edits.length) rows.push({ kind, id, action: '修改', label: kind + '「' + describe(prev) + '」' + edits.join('，') });
            }
            if (order) compareOrder(kind, left, right);
        }
        function compareOrder(kind, left, right) {
            const a = new Set(left.map(x => x.id)), b = new Set(right.map(x => x.id));
            const shared = [...a].filter(id => b.has(id));
            if ([...b].filter(id => a.has(id)).some((id,i) => shared[i] !== id)) {
                rows.push({ kind, action: '排序', label: kind + '顺序调整' });
            }
        }
        if (panel !== 'settings') {
            const links = cfg => cfg.categories.flatMap(c => c.bookmarks.map(link => ({ ...link, category: c.id })));
            compare('分类', before.categories, after.categories, { name: '名称' });
            compare('书签', links(before), links(after), { title: '标题', url: '地址', iconUrl: '图标', category: '分类' }, false);
            for (const group of before.categories) {
                const next = after.categories.find(c => c.id === group.id);
                if (next) compareOrder('「' + group.name + '」内书签', group.bookmarks, next.bookmarks);
            }
        }
        if (panel === 'site') return rows;
        compare('引擎', before.searchEngines || [], after.searchEngines || [], { name: '名称', url: '地址' });
        for (const [key, label] of Object.entries({ theme: '明暗', themeStyle: '主题', showBookmarkIcons: '图标', searchEngine: '默认引擎' })) {
            if (before[key] === after[key]) continue;
            const value = cfg => key === 'searchEngine' ? cfg.searchEngines.find(e => e.id === cfg[key])?.name :
                key === 'showBookmarkIcons' ? (cfg[key] ? '显示' : '隐藏') : cfg[key] ?? '默认';
            rows.push({ kind: '设置', id: key, action: '修改', label: label + ' ' + value(before) + ' → ' + value(after) });
        }
        return rows;
    }

    root.createAdminMethods = ({ $, $$, html, uid, API, SYNC_PAGE_SIZE }) => {
        class AdminPanel {
            async openAdmin() {
                let epoch = this.privateEpoch;
                if (this.themeStyleSaving) return;
                this.adminReturnFocus = document.activeElement;
                if (!this.authenticated) {
                    // 等待输入或回执期间，普通探测可能已经恢复了有效会话。
                    const loginSignal = this.beginLoginInteraction();
                    const loginCurrent = () => !loginSignal.aborted && epoch === this.privateEpoch && !this.authenticated;
                    const retryLogin = async (message, title) => {
                        await this.notice(message, title, loginSignal);
                        if (this.adminPage && loginCurrent()) return this.openAdmin();
                    };
                    const values = await this.showUiDialog({ loginSignal, confirmText: this.v3 ? '登录' : '确定', cancelText: this.v3 && this.adminPage ? '返回首页' : '取消', title: this.v3 ? '管理后台登录' : '进入管理', fields: [{ label: '管理密码', type: 'password' }], options: [{ name: 'trustDevice', kind: 'checkbox', value: '1', label: '信任此设备（30 天内免重复登录）', hint: '不勾选则本次登录 24 小时后自动退出' }] });
                    if (!loginCurrent()) return;
                    if (!values?.values[0]) { if (this.adminPage) location.href = this.v3 ? '/' : '/classic/'; return; }
                    const unconfirmed = () => retryLogin('登录结果未确认，请检查网络后重新输入密码。', '登录未完成');
                    let response;
                    try {
                        response = await this.boundedAdminRequest(signal => API.request('/api/verify-password', {
                            signal, method: 'POST', body: '{}',
                            headers: { 'Content-Type': 'application/json', 'X-Admin-Password': values.values[0] }
                        }));
                    } catch (error) {
                        if (!loginCurrent()) return;
                        if (!this.adminPage) throw error;
                        return unconfirmed();
                    }
                    if (!loginCurrent()) return;
                    const { res: { status }, data } = response;
                    const { valid, passwordChangeRequired, code, error } = data || {};
                    if (status === 429) {
                        if (code === 'locked') return retryLogin('登录已暂时锁定', error || '无法进入管理');
                        if (code === 'global_limited' && Number.isSafeInteger(data.retryAfter) && data.retryAfter > 0) {
                            return retryLogin(`全站登录请求过于频繁，请在 ${data.retryAfter} 秒后再试。`, '登录受限');
                        }
                        if (!code && error === '请求过于频繁，请稍后再试') return retryLogin(error, '登录受限');
                        return unconfirmed();
                    }
                    if (status === 200 && valid === false) return retryLogin('密码错误', '无法进入管理');
                    if (status !== 200 || valid !== true || typeof passwordChangeRequired !== 'boolean' || code || error) {
                        return unconfirmed();
                    }
                    this.endLoginInteraction();
                    if (passwordChangeRequired) {
                        this.passwordChangeRequired = true;
                        await this.changePassword();
                        if (epoch === this.privateEpoch && this.adminPage && !this.authenticated) location.href = this.v3 ? '/' : '/classic/';
                        return;
                    }
                    this.privateEpoch = (this.privateEpoch || 0) + 1;
                    if (this.adminOpening && this.adminOpening.epoch === epoch) this.adminOpening.epoch = this.privateEpoch;
                    epoch = this.privateEpoch;
                    this.administratorChecking = false;
                    this.authenticated = true;
                    this.sessionTrusted = false;
                    this.notifyIdentityChanged();
                    API.envChangeNotified = false;
                    if (values.choices.trustDevice) await this.trustDevice();
                    if (epoch !== this.privateEpoch) return;
                }
                if (!this.siteLoaded) {
                    const probe = this.administratorChecking = {};
                    try {
                        await this.loadSiteEditor(probe);
                        if (this.administratorChecking !== probe) return;
                    } catch (error) {
                        if (epoch === this.privateEpoch && this.administratorChecking === probe) {
                            this.reopenAdmin = true;
                            if (this.adminPage && !$('#adminLoadRetry') && document.body?.append) {
                                const retry = document.createElement('button');
                                retry.id = 'adminLoadRetry';
                                retry.className = 'btn';
                                retry.textContent = '站点导航读取失败，重新核对登录并加载';
                                retry.onclick = () => this.openAdminPage();
                                document.body.append(retry);
                            }
                            this.showToast('站点导航读取失败，稍后重新核对登录并加载', 'error');
                        }
                        return;
                    } finally {
                        if (this.administratorChecking === probe) this.administratorChecking = false;
                    }
                }
                if (epoch !== this.privateEpoch) return;
                if (this.adminPage) $('#adminLoadRetry')?.remove();
                this.renderAdminPanel();
                if (this.adminPage) {
                    if (!this.v3) $('#adminTitle').textContent = 'Pabu 管理后台';
                    $('#cancelBtn').textContent = '返回首页';
                }
                $('#modal').hidden = false;
                // 接管认证只结束登录流程。仍有独立编辑层时，键盘操作留在最上层。
                const layer = [...document.querySelectorAll('.ui-dialog-overlay')].at(-1);
                if (!layer) {
                    $('#cancelBtn').focus();
                } else if (!layer.contains(document.activeElement)) {
                    const controls = layer.querySelectorAll('input, select, textarea, button, a[href], summary');
                    [...controls].find(el => !el.disabled && el.getClientRects().length)?.focus();
                }
            }

            siteCandidate(panel = this.adminTab) {
                const baseline = JSON.parse(this.configSnapshot);
                if (panel === 'site') baseline.categories = structuredClone(this.siteConfig.categories);
                if (panel === 'settings') {
                    for (const key of window.NavigationSchema.FIELDS) {
                        if (key === 'categories') continue;
                        if (Object.hasOwn(this.siteConfig, key)) baseline[key] = structuredClone(this.siteConfig[key]);
                        else delete baseline[key];
                    }
                }
                return baseline;
            }

            async readSiteConflict() {
                const epoch = this.privateEpoch;
                const state = this.siteConflict = { remote: null, decisions: {} };
                const remote = await API.get('/api/admin/navigation', { signal: AbortSignal.timeout(20000) });
                if (!this.authenticated || this.privateEpoch !== epoch || this.siteConflict !== state) return;
                window.NavigationSchema.validate(remote.config);
                state.remote = remote;
                state.panels = ['site', 'settings'].filter(panel => this.sectionDirty(panel));
            }

            sectionDirty(panel, baseline) {
                return !!this.configSnapshot && differences(baseline || JSON.parse(this.configSnapshot), this.siteConfig, panel).length > 0;
            }

            resolveSiteConflict(panel, choice) {
                const conflict = this.siteConflict;
                if (!conflict?.panels?.includes(panel) || !['keep', 'remote'].includes(choice)) return;
                conflict.decisions[panel] = choice;
                if (conflict.panels.some(key => !conflict.decisions[key])) return;
                const { config, revision } = conflict.remote;
                const draft = structuredClone(conflict.decisions.settings === 'keep' ? this.siteConfig : config);
                draft.categories = structuredClone(conflict.decisions.site === 'keep' ? this.siteConfig.categories : config.categories);
                this.siteConfig = draft;
                this.configSnapshot = JSON.stringify(config);
                this.navigationRevision = revision;
                this.siteConflict = null;
                this.markConfigDirty();
            }

            sectionChanges() {
                const baseline = this.configSnapshot && JSON.parse(this.configSnapshot);
                return { site: this.sectionDirty('site', baseline), settings: this.sectionDirty('settings', baseline) };
            }

            markConfigDirty() {
                const changes = this.sectionChanges();
                this.configDirty = changes.site || changes.settings;
                this.updateConfigStatus(null, '', changes);
            }

            updateConfigStatus(message = null, state = '', changes = this.sectionChanges()) {
                const active = ['site', 'settings'].includes(this.adminTab);
                const dirty = active && changes[this.adminTab];
                const button = $('#saveBtn');
                if (button) {
                    button.hidden = !active;
                    button.disabled = !!this.loggingOut || !!this.logoutUnknown || !dirty || !!this.siteConflict || !!this.configSaving ||
                        (!!this.pendingNavigation && this.pendingNavigation.panel !== this.adminTab);
                    button.textContent = this.configSaving ? '保存中…' : this.adminTab === 'settings' ? '保存设置' : '保存并发布';
                }
                for (const [panel, name] of [['site','Site'], ['settings','Settings']]) {
                    const tab = $('#adminTab' + name);
                    const discard = $('#' + panel + 'Discard');
                    const changed = changes[panel];
                    if (tab) tab.dataset.dirty = String(changed);
                    if (discard) discard.disabled = !changed || !!this.pendingNavigation;
                }
                const version = $('#siteRevision');
                if (version) version.textContent = 'v' + this.navigationRevision + ' · ' + (changes.site ? '未发布草稿' : '已发布');
                const original = $('#siteOriginal');
                if (original) original.hidden = !this.originalSiteDraft;
                const status = $('#configSaveStatus');
                if (!status) return;
                status.hidden = !active;
                status.textContent = message || (dirty ? '导航配置有未保存修改' : '导航配置已保存 · 版本 ' + this.navigationRevision);
                status.dataset.state = state || (dirty ? 'pending' : '');
            }

            discardSiteSection(panel) {
                this.siteConfig = this.siteCandidate(panel === 'site' ? 'settings' : 'site');
                this.markConfigDirty();
                if (this.siteSurface) { this.renderSiteEditor(); this.renderSiteControls(); }
            }

            paintSiteConflict() {
                const host = $('#siteConflict');
                if (!host) return;
                const state = this.siteConflict;
                host.hidden = !state || !['site','settings'].includes(this.adminTab);
                for (const id of ['#adminPanelSite','#adminPanelSettings']) $(id).inert = !!state || !!this.pendingNavigation;
                if (!state) { host.replaceChildren(); return; }
                if (!state.remote) {
                    host.innerHTML = '<p>站点版本已变化，当前草稿保留。</p><button class="btn" type="button">重新读取版本</button>';
                    host.querySelector('button').onclick = async () => {
                        try { await this.readSiteConflict(); } catch { this.showToast('读取失败，请重试', 'error'); }
                        this.paintSiteConflict();
                    };
                    return;
                }
                const changes = differences(JSON.parse(this.configSnapshot), state.remote.config);
                const panel = state.panels.find(key => !state.decisions[key]);
                const label = panel === 'site' ? '站点导航' : '系统设置';
                host.innerHTML = `<strong>远端已更新至版本 ${state.remote.revision}</strong>
                    <p>请核对${label}。保留将用该区草稿替换远端同区内容，仍需重新确认发布。</p>
                    <details open><summary>远端变更 · ${changes.length} 项</summary>
                    ${changes.map(row => '<p>' + this.esc(row.label) + '</p>').join('')}</details>
                    <button class="btn" data-choice="keep">保留本区草稿</button>
                    <button class="btn" data-choice="remote">放弃本区草稿，采用远端</button>`;
                host.onclick = async event => {
                    const choice = event.target.dataset.choice;
                    if (!choice) return;
                    if (choice === 'remote' && !await this.showUiDialog({ title: '放弃' + label + '草稿？', danger: true, confirmText: '采用远端' })) return;
                    if (this.siteConflict !== state) return;
                    this.resolveSiteConflict(panel, choice);
                    this.paintSiteConflict();
                    if (!this.siteConflict) { this.renderSiteEditor(); this.renderSiteControls(); }
                };
            }

            async closeAdmin(force = false) {
                if (!force && (this.policySaving || this.adminPreferences?.saving)) {
                    this.showToast('管理设置或全站策略正在保存，请等待结果后离开', 'error');
                    return false;
                }
                if (this.loggingOut) return false;
                const epoch = this.privateEpoch;
                const pending = this.configSaving || this.pendingNavigation;
                if (!force && (this.adminPreferences?.dirty || pending || this.policyUnconfirmed || this.syncPolicyDraft || this.configDirty || this.originalSiteDraft || this.siteConflict)) {
                    const message = (this.policyUnconfirmed ? '全站策略结果未确认，请重新读取核对。' : '') + (pending ? '发布结果待确认，离开后请重新进入后台核对。' : '') +
                        '离开后清除未保存的站点导航、系统设置、同步策略、显示名称、站点行为和暂存原稿。';
                    if (!await this.showUiDialog({ title: '离开后台？', message, danger: true, confirmText: '确认离开' })) return false;
                }
                if (epoch !== this.privateEpoch) return false;
                if (!force && (this.policySaving || this.adminPreferences?.saving)) return false;
                const focus = this.adminReturnFocus;
                this.privateEpoch = (epoch || 0) + 1;
                this.resetSiteEditorState();
                this.applyTheme();
                $('#modal').hidden = true;
                if (focus?.isConnected) focus.focus();
                return true;
            }

            arrangeAdminTabs() {
                const list = $('.admin-tabs');
                if (this.classic) {
                    $('#adminTabSync').textContent = '用户与数据';
                    $('#adminTabAccount').textContent = '账户';
                    // 附加功能仍使用原分区及独立保存流程，避免混合两份草稿。
                    const extras = document.createElement('nav');
                    extras.className = 'admin-extras';
                    extras.setAttribute('aria-label', '更多管理操作');
                    for (const id of ['Settings', 'Data', 'Invites', 'Overview']) {
                        const button = $('#adminTab' + id);
                        button.className = 'btn btn-sm';
                        button.removeAttribute('role');
                        button.onclick = () => this.selectAdminTab(button.dataset.panel);
                        extras.append(button);
                    }
                    const more = document.createElement('details');
                    more.className = 'classic-more';
                    more.innerHTML = '<summary>更多管理操作</summary>';
                    more.append(extras);
                    $('.admin-panels').append(more);
                    extras.onclick = () => {
                        more.open = false;
                        $('.admin-tab[aria-selected="true"]')?.focus();
                        $('#modalBody').scrollTop = 0;
                    };
                    const tools = document.createElement('details');
                    tools.innerHTML = '<summary>视图与草稿</summary>';
                    const discard = $('#siteDiscard');
                    const hint = discard.nextElementSibling;
                    const views = $('#adminPanelSite .site-tools');
                    $('#siteCanvas').after(tools);
                    const inline = document.createElement('label');
                    inline.innerHTML = '<input type="checkbox"> 显示行内删除和排序';
                    inline.firstChild.onchange = () => $('#siteCanvas').classList.toggle('show-actions', inline.firstChild.checked);
                    tools.append(discard, hint, views, inline);
                    const intro = document.createElement('p');
                    intro.className = 'fav-hint';
                    intro.textContent = '一比一复刻访客默认首页。直接拖拽分类与链接，点 ＋ 增删，编辑后点右上角「保存并发布」生效。';
                    $('#siteCanvas').before(intro);
                } else if (this.v3) {
                    const rail = document.createElement('aside');
                    rail.className = 'pa-rail';
                    rail.innerHTML = `<button type="button" class="pa-wordmark"><b><svg width="27" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M6 27V11C6 1 26 1 26 12S12 24 12 17c0-3 3-6 6-6" stroke="currentColor" stroke-width="4.6" stroke-linecap="round"/></svg></b><span>Pabu<small>管理控制台</small></span></button><div class="pa-caption">工作区</div>`;
                    rail.querySelector('button').onclick = () => this.selectAdminTab('overview');
                    list.before(rail);
                    rail.append(list);
                    list.classList.add('pa-nav');
                    const main = $('.admin-panels');
                    main.classList.add('pa-main');
                    this.mountSiteListTools();
                    const icons = $('#siteIconsToggle').closest('.setting-row');
                    const engines = $('#enginesSection');
                    const holder = engines.parentElement;
                    engines.classList.remove('collapsed');
                    icons.before(engines);
                    const engineTitle = document.createElement('h3');
                    engineTitle.textContent = '搜索引擎';
                    engines.prepend(engineTitle);
                    holder.remove();
                    icons.parentElement.append(icons);
                    const heading = document.createElement('header');
                    heading.className = 'pa-title';
                    heading.innerHTML = '<div><h1></h1><p></p></div><button class="primary" type="button">管理邀请码</button>';
                    main.prepend(heading);
                    $('#modalBody').classList.add('pa-admin');
                    const symbols = {
                        overview: 'M4 4h6v7H4zM14 4h6v4h-6zM4 15h6v5H4zM14 12h6v8h-6z',
                        site: 'M5 4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17l-7-5-7 5z',
                        sync: 'M4 9a8 8 0 0 1 14-3l2 3m0-5v5h-5M20 15a8 8 0 0 1-14 3l-2-3m0 5v-5h5',
                        data: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
                        settings: 'M3 7h6m4 0h8M3 17h10m4 0h4M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
                        invites: 'M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4zM14 6v2m0 3v2m0 3v2',
                        account: 'M12 3l8 3v6q0 6-8 9-8-3-8-9V6zM9 12l2 2 4-4'
                    };
                    for (const tab of $$('.admin-tab')) {
                        const icon = document.createElement('i');
                        icon.setAttribute('aria-hidden', 'true');
                        icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${symbols[tab.dataset.panel]}"/></svg>`;
                        tab.prepend(icon);
                    }
                    $('#syncOverview').classList.add('pa-stats');
                    this.arrangeConsoleSections();
                }
            }

            // 复用原控件，保留分区各自的事件、禁用状态与权限判断。
            arrangeConsoleSections() {
                const links = $('#overviewLinks');
                for (const button of links.querySelectorAll('[data-overview-panel]')) {
                    const icon = $('.pa-nav [data-panel="' + button.dataset.overviewPanel + '"] i');
                    button.prepend(icon.cloneNode(true));
                }
                const overview = $('#adminOverview');
                const bar = html('<div class="console-bar"><h2>运行概况</h2></div>');
                bar.append($('#refreshOverview'));
                links.before(bar, overview, html('<h3 class="console-shortcuts">快捷操作</h3>'));

                const snapshots = $('.site-snapshots');
                snapshots.querySelector('h2').className = 'section-title';
                const cards = html('<div class="snapshot-actions"></div>');
                for (const [id, title, hint, path] of [
                    ['siteSnapshotExport', '备份到本机', '下载已发布的导航和设置，不包含未保存的修改。', 'M12 3v12m-5-5 5 5 5-5'],
                    ['siteSnapshotChoose', '从备份恢复', '选择 JSON 文件，确认后载入草稿。发布前访客看到的内容不变。', 'M12 15V3M7 8l5-5 5 5']
                ]) {
                    const card = html(`<div><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}M4 15v5h16v-5"/></svg><h3>${title}</h3><p>${hint}</p></div>`);
                    card.append($('#' + id));
                    cards.append(card);
                }
                snapshots.querySelector('p').textContent = '快照含书签网址，请妥善保管。';
                snapshots.append(cards);

                const password = $('#changePasswordBtn');
                const security = $('#trustDeviceToggle').closest('.section');
                const passwordRow = password.parentElement;
                passwordRow.className = 'console-bar password-row';
                passwordRow.prepend(html('<strong>管理密码</strong>'));
                security.append(passwordRow);
                const sessions = $('#logoutBtn').parentElement;
                sessions.classList.add('session-actions');
                sessions.prepend(html('<h2 class="section-title">登录会话</h2>'));
                sessions.append($('#logoutAllBtn'));

                for (const [id, hint] of [
                    ['syncInviteRequired', '新建空间时需要邀请码'],
                    ['syncCreatingPaused', '阻止新建，已有空间可继续使用'],
                    ['syncTotalPaused', '停止所有空间的连接与读写']
                ]) {
                    const label = $('#' + id).closest('label');
                    const note = document.createElement('small');
                    note.id = id + 'Hint';
                    note.textContent = hint;
                    label.after(note);
                    const row = html('<div class="policy-option"></div>');
                    label.before(row);
                    row.append(label, note);
                    $('#' + id).setAttribute('aria-describedby', note.id);
                }
                $('.sync-policy-row').previousElementSibling.textContent = '调整策略会保留已有邀请码。单个空间可在「同步用户」中停用。';
            }

            focusAdminTab(tab) {
                // 窄屏标签固定在内容区上方，桌面侧栏需要跟随焦点独立滚动。
                const preventScroll = this.v3 && root.matchMedia('(max-width: 899px)').matches;
                tab?.focus({ preventScroll });
            }

            moveAdminHighlight(from, to) {
                const nav = to.parentElement;
                const moving = nav.querySelector('.pa-highlight');
                // 连续按方向键时沿用当前画面的位置。按钮和焦点始终留在原位。
                const start = (moving || from).getBoundingClientRect();
                moving?.remove();
                if (!start.width || !root.matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)').matches) return;
                const end = to.getBoundingClientRect();
                if (!end.width) return;
                const pill = html('<i class="pa-highlight" aria-hidden="true"></i>');
                const bounds = nav.getBoundingClientRect();
                const dx = start.left - end.left, dy = start.top - end.top;
                Object.assign(pill.style, {
                    left: end.left - bounds.left + nav.scrollLeft + 'px',
                    top: end.top - bounds.top + nav.scrollTop + 'px',
                    width: end.width + 'px', height: end.height + 'px'
                });
                nav.prepend(pill);
                const motion = pill.animate([
                    { transform: `translate(${dx}px,${dy}px) scale(${start.width/end.width},${start.height/end.height})` },
                    { transform: 'none' }
                ], { duration: Math.min(300, 205 + Math.hypot(dx, dy) * .35), easing: 'cubic-bezier(.2,.82,.28,1.08)', fill: 'both' });
                motion.onfinish = motion.oncancel = () => pill.remove();
            }

            bindAdminTabs() {
                const tabs = $$('.admin-tab');
                if (!tabs.length) return;

                const select = tab => this.selectAdminTab(tab.dataset.panel);
                for (const tab of tabs) tab.addEventListener('click', () => select(tab));

                const list = $('.admin-tabs');
                list.addEventListener('keydown', event => {
                    const current = tabs.findIndex(t => t.getAttribute('aria-selected') === 'true');
                    if (current < 0) return;
                    let next = null;
                    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % tabs.length;
                    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + tabs.length) % tabs.length;
                    else if (event.key === 'Home') next = 0;
                    else if (event.key === 'End') next = tabs.length - 1;
                    if (next === null) return;
                    event.preventDefault();
                    select(tabs[next]);
                    this.focusAdminTab(tabs[next]);
                });
            }

            /**
             * 切换管理分区并同步键盘焦点状态。
             */
            selectAdminTab(panel) {
                const previous = this.v3 && $('.pa-nav .admin-tab[aria-selected="true"]');
                const body = this.v3 && $('#modal .modal-content');
                const panels = this.v3 && $('.admin-panels');
                if (body && panels) {
                    // 保留内容区和外层的滚动位置，身份变化时丢弃旧界面的位置。
                    const changed = this.adminScroll && this.adminScroll.epoch !== this.privateEpoch;
                    if (!this.adminScroll || changed) {
                        this.adminScroll = { epoch: this.privateEpoch, positions: new Map() };
                    }
                    if (!changed) this.adminScroll.positions.set(this.adminTab, [body.scrollTop, panels.scrollTop]);
                }
                if (this.adminTab === 'invites' && panel !== 'invites') this.clearInviteDisplay();
                this.adminTab = panel;
                if (panel === 'overview') this.renderAdminOverview();
                if ((panel === 'settings' || panel === 'account') && $('#accountPreferences')) this.loadAdminPreferences();
                if (this.siteSurface && panel === 'site') this.renderSiteEditor();
                this.updateConfigStatus();
                this.paintSiteConflict();
                const parent = this.classic && ({ settings: 'site', data: 'site', invites: 'sync', overview: 'sync' })[panel];
                if (this.classic) for (const extra of $$('.admin-extras button')) {
                    extra.setAttribute('aria-pressed', String(extra.dataset.panel === panel));
                }
                for (const tab of $$('.admin-tab')) {
                    const active = tab.dataset.panel === (parent || panel);
                    if (this.v3) {
                        tab.classList.toggle('selected', active);
                        if (active) {
                            const title = tab.lastChild.textContent;
                            $('#adminTitle').textContent = '管理控制台 / ' + title;
                            const heading = $('.pa-title');
                            heading.querySelector('h1').textContent = title;
                            heading.querySelector('p').textContent = ({
                                overview: '站点状态与最近活动', site: '维护新访客看到的站点默认导航',
                                sync: '查看同步空间用量与设备授权',
                                data: '导出已发布的快照，或从文件恢复站点草稿',
                                settings: '管理访客默认外观、搜索引擎与站点行为',
                                invites: '管理邀请码与同步空间创建规则',
                                account: '管理显示名称、密码和登录设备'
                            })[panel] || '管理站点配置与管理员访问';
                            const action = heading.querySelector('button');
                            action.hidden = !['sync', 'site'].includes(panel);
                            action.textContent = panel === 'site' ? '预览发布 ↗' : '管理邀请码';
                            action.onclick = () => {
                                if (panel === 'sync') {
                                    this.selectAdminTab('invites');
                                    this.focusAdminTab($('.admin-tab[aria-selected="true"]'));
                                    return;
                                }
                                if (this.sectionDirty('site')) return this.save();
                                return this.showUiDialog({ title: '预览站点导航', message: '当前站点导航已发布，暂无更改。',
                                    preview: this.siteCandidate('site'), sitePreview: true, notice: true, confirmText: '关闭' });
                            };
                        }
                    }
                    tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
                    tab.classList.toggle('is-active', active);
                }
                for (const el of $$('.admin-panel')) el.hidden = el.id !== `adminPanel${panel[0].toUpperCase()}${panel.slice(1)}`;
                if (panel === 'invites') {
                    this.paintSyncPolicy();
                    if (!this.syncPolicy) this.renderSyncSpaces();
                    if (!this.syncInvitesRendered) this.renderSyncInvites();
                }
                if (panel === 'sync') {
                    if (!this.syncSpacesRendered) this.renderSyncSpaces();
                }
                if (body && panels) {
                    const [outer, inner] = this.adminScroll.positions.get(panel) || [0, 0];
                    body.scrollTop = outer;
                    panels.scrollTop = inner;
                    const selected = $('.pa-nav .admin-tab[aria-selected="true"]');
                    if (previous && selected && previous !== selected) this.moveAdminHighlight(previous, selected);
                }
            }

            exportSiteSnapshot() {
                try {
                    const data = this.siteSnapshot();
                    this.downloadNavigation(JSON.stringify(data), 'application/json', 'pabu-site-v' + data.revision + '-' + data.savedAt + '.json');
                } catch (error) { this.showToast(error.message, 'error'); }
            }

            siteSnapshot() {
                if (!this.authenticated || !this.siteLoaded || this.siteConflict || this.pendingNavigation) {
                    throw new Error('请先确认站点版本');
                }
                const config = window.NavigationSchema.validate(JSON.parse(this.configSnapshot));
                return { kind: 'pabu-site', schemaVersion: 1, revision: this.navigationRevision, savedAt: Date.now(), config };
            }

            async restoreSiteSnapshot(file) {
                if (!file) return;
                const baseline = this.siteSnapshot();
                const epoch = this.privateEpoch;
                const original = JSON.stringify(this.siteConfig);
                const check = () => {
                    if (epoch !== this.privateEpoch || !this.authenticated || this.navigationRevision !== baseline.revision ||
                        this.navigationSaving || this.configSaving || this.pendingNavigation || this.siteConflict || JSON.stringify(this.siteConfig) !== original) {
                        throw new Error('草稿、站点版本或登录状态已变化，请重新选择文件');
                    }
                    if (this.originalSiteDraft) throw new Error('请先取回或放弃上次恢复前的原稿');
                };
                check();
                if (file.size > 1024 * 1024 + 1024) throw new Error('站点快照超过大小限制');
                const text = await file.text();
                check();
                const data = JSON.parse(text);
                if (data?.kind !== 'pabu-site' || data.schemaVersion !== 1 ||
                    !Number.isSafeInteger(data.revision) || data.revision < 1 ||
                    !Number.isSafeInteger(data.savedAt) || data.savedAt < 1 || data.savedAt > 8640000000000000 ||
                    Object.keys(data).some(key => !Object.hasOwn(baseline, key))) throw new Error('站点快照格式无效');
                const config = window.NavigationSchema.validate(window.NavigationSchema.normalizeLegacy(data.config));
                if (!await this.showUiDialog({
                    title: '将站点快照恢复为草稿？', confirmText: '恢复为草稿',
                    message: '版本 ' + data.revision + ' · ' + new Date(data.savedAt).toLocaleString('zh-CN') +
                        ' · ' + this.navigationCounts(config) + '。两区现有原稿保留至离开后台，恢复后请分区核对并保存。',
                    preview: config, sitePreview: true
                })) return;
                check();
                this.originalSiteDraft = JSON.parse(original);
                this.replaceSiteDraft(config);
            }

            replaceSiteDraft(config) {
                this.siteConfig = config;
                this.markConfigDirty();
                if (this.siteSurface) {
                    this.renderSiteEditor();
                    this.renderSiteControls();
                }
            }

            async reinstateSiteDraft(discard = false) {
                const draft = this.originalSiteDraft;
                const epoch = this.privateEpoch, revision = this.navigationRevision;
                const current = JSON.stringify(this.siteConfig);
                if (!draft || !await this.showUiDialog({
                    title: discard ? '放弃恢复前的原稿？' : '用原稿替换当前两区草稿？',
                    message: '已发布版本保持不变。', confirmText: discard ? '放弃原稿' : '取回原稿', danger: true
                })) return;
                if (draft !== this.originalSiteDraft || !this.authenticated || this.privateEpoch !== epoch) return;
                if (revision !== this.navigationRevision || this.navigationSaving || this.configSaving ||
                    this.pendingNavigation || this.siteConflict || current !== JSON.stringify(this.siteConfig)) {
                    this.showToast('当前草稿或发布状态已变化，请重新核对原稿', 'error');
                    return;
                }
                this.originalSiteDraft = null;
                this.replaceSiteDraft(discard ? this.siteConfig : draft);
            }

            syncPanelSelects() {
                // 列表行保留原生分类选择，避免刷新设置时给每行重复挂载菜单。
                if (this.v3) this.syncThemedSelects('#modalBody .admin-panel:not(#adminPanelSite)', 'admin-select');
                else this.syncAdminSelects();
            }

            async addSiteListLink(initialId) {
                const config = this.siteConfig;
                const surface = this.siteSurface;
                const epoch = this.privateEpoch;
                if (!surface || !config?.categories.length) return false;
                const result = await this.showUiDialog({
                    title: '添加导航',
                    fields: [
                        { label: '显示名称' }, { label: '网址', placeholder: 'https://' },
                        { label: '分类', value: initialId, items: config.categories.map(c => ({ value: c.id, label: c.name })) },
                        { label: '自定义图标地址（可选）', placeholder: 'https://' }
                    ],
                    confirmText: '应用到草稿',
                    validate: ([name, url, id, icon]) => this.bookmarkFieldError([name, url, icon]) ||
                        (!config.categories.some(c => c.id === id) ? '请选择有效分类' : '')
                });
                if (!result || epoch !== this.privateEpoch || surface !== this.siteSurface || config !== this.siteConfig) return false;
                const [name, url, id, icon] = result.values.map(s => s.trim());
                const destination = config.categories.find(c => c.id === id);
                if (!destination) return false;
                const item = { id: uid(), title: name, url, ...(icon ? { iconUrl: icon } : {}) };
                const candidate = this.siteCandidate('site');
                candidate.categories.find(c => c.id === id).bookmarks.push(item);
                window.NavigationSchema.appendRanks?.(candidate, [item]);
                try { window.NavigationSchema.validate(candidate); }
                catch (error) { this.showToast(error.message, 'error'); return false; }
                destination.bookmarks.push(item);
                window.NavigationSchema.appendRanks?.(config, [item]);
                this.renderGrid(surface);
                surface.changed();
                return true;
            }

            stepSiteLink(surface, i, j, item, direction) {
                if (!surface || surface !== this.siteSurface) return;
                const links = this.siteConfig?.categories[i]?.bookmarks;
                if (links?.[j] !== item || !links[j + direction]) return;
                this.moveBookmark(i, j, i, j + (direction > 0 ? 2 : -1), surface);
            }

            mountSiteListTools() {
                const tools = $('#adminPanelSite .site-tools');
                const grid = $('#siteGrid');
                const canvas = $('#siteCanvas');
                const discard = $('#siteDiscard');
                const hint = discard.nextElementSibling;
                const header = html('<header class="site-list-title"><div><h2>首页默认导航</h2></div><small id="siteRevision"></small></header>');
                discard.previousElementSibling.replaceWith(header);
                header.firstChild.append(hint);
                const preview = html('<details class="site-preview"><summary>展开访客首页预览</summary></details>');
                const previewBody = document.createElement('div');
                preview.append(previewBody);
                discard.before(preview);
                preview.ontoggle = () => {
                    preview.firstChild.textContent = preview.open ? '收起访客预览' : '展开访客首页预览';
                    // 关闭时立即卸载预览，仅保留折叠动画需要的空白高度。
                    previewBody.replaceChildren();
                    if (preview.open) this.mountSitePreview(previewBody, this.siteCandidate('site'));
                };
                const groups = html('<details class="catTools"><summary>管理站点分类</summary><div></div></details>');
                tools.before(groups);
                const search = html('<input type="search" placeholder="搜索名称、网址或分类" aria-label="搜索名称、网址或分类">');
                const add = html('<button class="btn" type="button">＋ 添加导航</button>');
                tools.append(search, add);
                const list = html('<div class="pa-list"><div class="pa-list-head"><span>名称与网址</span><span>分类</span><span>操作</span></div><div class="site-rows"></div></div>');
                canvas.before(list);
                const rows = list.lastChild;
                const results = html('<div class="site-results" hidden><span role="status"></span><button type="button" class="btn">清空搜索</button></div>');
                list.prepend(results);
                results.lastChild.onclick = () => {
                    search.value = '';
                    filter();
                    search.focus();
                };
                const action = (text, handler, disabled = false) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.textContent = text;
                    button.disabled = disabled;
                    button.onclick = handler;
                    return button;
                };
                const filter = () => {
                    const query = search.value.trim().toLowerCase();
                    let matches = 0;
                    for (const row of rows.children) {
                        row.hidden = !row.dataset.search.includes(query);
                        if (!row.hidden) matches++;
                    }
                    results.hidden = !query && !!matches;
                    results.lastChild.hidden = !query;
                    results.firstChild.textContent = !query ? (add.disabled ? '请先在「管理站点分类」中新增分类。' : '暂无导航，可先选择「添加导航」。')
                        : matches ? `匹配 ${matches} / ${rows.childElementCount} 个链接` : '没有匹配的链接';
                    rows.previousElementSibling.hidden = !matches;
                };
                search.oninput = filter;
                add.onclick = async () => {
                    const first = rows.querySelector('.pa-link:not([hidden]) select');
                    if (await this.addSiteListLink(first?.value || this.siteConfig.categories[0]?.id)) {
                        search.value = '';
                        filter();
                    }
                };
                const sync = () => {
                    if (!grid.isConnected || !this.siteConfig) return;
                    preview.open = false;
                    const categories = this.siteConfig.categories;
                    const surface = this.siteSurface;
                    add.disabled = !categories.length;
                    const controls = groups.lastChild;
                    controls.replaceChildren();
                    const fragment = document.createDocumentFragment();
                    const selector = document.createElement('select');
                    for (const category of categories) selector.add(new Option(category.name, category.id));
                    let drag = null;
                    categories.forEach((category, i) => {
                        const group = html('<div class="devrow"><b></b></div>');
                        group.firstChild.textContent = category.name;
                        group.append(action('上移', () => this.moveCategory(i, i - 1, surface), !i),
                            action('下移', () => this.moveCategory(i, i + 1, surface), i === categories.length - 1),
                            action('重命名', () => this.renameHomeCategory(i, surface)),
                            action('删除空分类', () => this.deleteHomeCategory(i, surface), !!category.bookmarks.length || categories.length <= 1));
                        controls.append(group);
                        category.bookmarks.forEach((item, j) => {
                            const row = html('<div class="pa-link" draggable="true"><span><i aria-label="拖动调整顺序"></i><b></b></span><span></span></div>');
                            row.dataset.search = (item.title + ' ' + item.url + ' ' + category.name).toLowerCase();
                            row.firstChild.firstChild.textContent = '⠿ ' + Array.from(item.title)[0];
                            const name = row.querySelector('b');
                            const title = document.createElement('span');
                            title.className = 'site-link-name';
                            title.textContent = item.title;
                            title.title = item.title;
                            name.append(title);
                            const address = document.createElement('small');
                            address.textContent = item.url;
                            address.title = item.url;
                            name.append(address);
                            const select = selector.cloneNode(true);
                            select.value = category.id;
                            select.setAttribute('aria-label', item.title + '分类');
                            row.lastChild.before(select);
                            const current = () => this.siteConfig?.categories[i]?.bookmarks[j] === item && this.siteSurface === surface;
                            select.onchange = () => {
                                const to = categories.findIndex(c => c.id === select.value);
                                if (current() && to >= 0 && to !== i) this.moveBookmark(i, j, to, categories[to].bookmarks.length, surface);
                            };
                            row.ondragstart = event => {
                                if (event.target.closest('select,button')) { event.preventDefault(); return; }
                                drag = { i, j, current };
                                event.dataTransfer.setData('text/plain', '');
                            };
                            row.ondragend = () => { drag = null; };
                            row.ondragover = event => { if (drag) event.preventDefault(); };
                            row.ondrop = event => {
                                event.preventDefault();
                                if (drag?.current() && current()) this.moveBookmark(drag.i, drag.j, i, j + Number(i === drag.i && drag.j < j), surface);
                                drag = null;
                            };
                            for (const delta of [-1, 1]) {
                                const button = action(delta < 0 ? '↑' : '↓',
                                    () => this.stepSiteLink(surface, i, j, item, delta), !category.bookmarks[j + delta]);
                                button.setAttribute('aria-label', (delta < 0 ? '上移 ' : '下移 ') + item.title);
                                row.lastChild.append(button);
                            }
                            row.lastChild.append(action('编辑', () => current() && this.editHomeBookmark(i, j, surface)),
                                action('删除', () => current() && this.deleteHomeBookmark(i, j, surface)));
                            fragment.append(row);
                        });
                    });
                    controls.append(action('＋ 新增分类', () => this.addHomeCategory(surface)));
                    rows.replaceChildren(fragment);
                    hint.textContent = rows.childElementCount + ' 个链接　·　访客个人导航不受影响';
                    filter();
                };
                // 画布、列表和恢复共用 siteSurface。每次重绘后从同一份草稿更新列表。
                new MutationObserver(sync).observe(grid, { childList: true });
                sync();
            }

            setSiteView(view) {
                const search = $('#adminPanelSite .site-tools input');
                if (search && view === 'canvas') {
                    search.value = '';
                    search.oninput();
                }
                $('#siteCanvas').dataset.view = view;
                for (const button of $$('[data-site-view]')) {
                    button.setAttribute('aria-pressed', String(button.dataset.siteView === view));
                }
            }

            renderSitePreview(host, candidate) {
                const appearance = window.NavigationSchema.appearance(candidate, this.classic);
                host.dataset.themeStyle = appearance.style;
                if (appearance.mode !== 'auto') host.dataset.theme = appearance.mode;
                if (appearance.style === 'liquid') host.dataset.pabuScene = 'sky';
                const grid = host.querySelector('.grid');
                const surface = this.gridSurface({ host: grid, isEditing: () => false, getConfig: () => candidate });
                surface.preview = true;
                this.renderSiteHeader(host.querySelector('.header'), candidate);
                this.renderGrid(surface);
                for (const section of grid.querySelectorAll('.category')) {
                    const links = section.querySelector('.bookmarks');
                    if (!links.textContent) {
                        links.textContent = section.querySelector('h2').textContent + ' · 空分类';
                        links.className = 'bookmarks preview-empty';
                    }
                }
                for (const link of grid.querySelectorAll('a.bookmark')) link.title += ' · ' + link.href;
            }

            mountSitePreview(details, candidate) {
                const frame = document.createElement('iframe');
                frame.title = '访客首页预览';
                frame.setAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
                frame.referrerPolicy = 'no-referrer';
                const preview = document.implementation.createHTMLDocument('访客首页预览');
                preview.head.insertAdjacentHTML('beforeend', '<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/themes.css">');
                preview.body.innerHTML = '<div class="app"><div class="backboard"><div class="home-theme-toolbar"><div class="home-theme-switcher"><span class="home-theme-trigger"><span class="home-theme-trigger-label"></span></span></div></div><header class="header"></header><main id="grid" class="grid site-preview-grid"></main></div></div>';
                const style = window.NavigationSchema.appearance(candidate, this.classic).style;
                preview.querySelector('.home-theme-trigger-label').textContent = window.NavigationSchema.THEMES[style].name;
                const board = preview.querySelector('.backboard');
                const canvas = $('#siteCanvas');
                for (const selector of ['.search-caption', '.site-footer']) {
                    const copy = canvas.querySelector(selector).cloneNode(true);
                    for (const node of copy.querySelectorAll('canvas,svg,[data-glass-layer]')) node.remove();
                    if (selector === '.search-caption') board.querySelector('.header').after(copy);
                    else board.append(copy);
                }
                this.renderSitePreview(preview.documentElement, candidate);
                if (preview.documentElement.dataset.themeStyle === 'liquid') {
                    for (const href of ['/v3/home.css', '/site-defaults.css']) {
                        const sheet = preview.createElement('link');
                        sheet.rel = 'stylesheet';
                        sheet.href = href;
                        preview.head.append(sheet);
                    }
                    const status = html('<p class="previewStatus" role="status">正在加载访客预览</p>');
                    details.append(status);
                    const fallback = () => {
                        if (!frame.isConnected) return;
                        status.textContent = '新版预览加载失败，当前为简化预览。';
                        const retry = document.createElement('button');
                        retry.type = 'button';
                        retry.className = 'btn';
                        retry.textContent = '重新加载';
                        retry.onclick = () => {
                            frame.remove();
                            status.remove();
                            this.mountSitePreview(details, candidate);
                        };
                        status.append(retry);
                    };
                    preview.querySelector('.search-input').id = 'searchInput';
                    frame.addEventListener('load', async () => {
                        const grid = frame.contentDocument?.querySelector('#grid');
                        if (!grid) return fallback();
                        try {
                            const home = await import('/v3/home.js');
                            if (!grid.isConnected || !frame.isConnected) return;
                            if (home.mountSitePreview) {
                                await home.mountSitePreview(grid, candidate);
                                status.textContent = '访客预览，仅展示当前候选，预览不会发布。';
                                return;
                            }
                            // 已打开的旧版本仍可能返回没有静态预览入口的首页包。
                            const glass = await import('/liquid-glass.js');
                            if (grid.isConnected && frame.isConnected) glass.mountPreviewDirectory(grid);
                            fallback();
                        } catch { fallback(); }
                    }, { once: true });
                }
                frame.srcdoc = '<!doctype html>' + preview.documentElement.outerHTML;
                details.append(frame);
            }

            renderAdminPanel() {
                $('#modalBody').innerHTML = `<div class="admin-tabs" role="tablist" aria-label="管理分区">
                    <button type="button" class="admin-tab" role="tab" id="adminTabOverview" aria-controls="adminPanelOverview" data-panel="overview">概览</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabSite" aria-controls="adminPanelSite" data-panel="site">站点导航</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabSync" aria-controls="adminPanelSync" data-panel="sync">同步用户</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabData" aria-controls="adminPanelData" data-panel="data">数据管理</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabSettings" aria-controls="adminPanelSettings" data-panel="settings">系统设置</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabInvites" aria-controls="adminPanelInvites" data-panel="invites">邀请码与策略</button>
                    <button type="button" class="admin-tab" role="tab" id="adminTabAccount" aria-controls="adminPanelAccount" data-panel="account">账户安全</button></div><div class="admin-panels">
                    <div id="siteConflict" class="section" role="alert" hidden></div>
                    <section class="admin-panel" role="tabpanel" id="adminPanelOverview" aria-labelledby="adminTabOverview" hidden>
                        <div class="section"><h2>概览</h2>
                            <nav class="sync-toolbar" id="overviewLinks" aria-label="管理快捷入口">
                                <button class="btn btn-sm" type="button" data-overview-panel="site">站点导航</button>
                                <button class="btn btn-sm" type="button" data-overview-panel="settings">系统设置</button>
                                <button class="btn btn-sm" type="button" data-overview-panel="sync">同步用户</button>
                                <button class="btn btn-sm" type="button" data-overview-panel="data">数据管理</button>
                                <button class="btn btn-sm" type="button" data-overview-panel="invites">邀请码与策略</button>
                                <button class="btn btn-sm" type="button" data-overview-panel="account">账户安全</button>
                            </nav>
                            <div id="adminOverview" aria-live="polite"></div><button type="button" class="btn btn-sm" id="refreshOverview">刷新概览</button></div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelSite" aria-labelledby="adminTabSite">
                        <div class="section"><div class="section-title">站点默认导航</div><button type="button" class="btn" id="siteDiscard">放弃导航修改</button><p class="fav-hint">列表中核对地址，画布中拖动排序。两种视图共用一份草稿。</p>
                            <div class="site-tools"><div class="site-views" role="group" aria-label="编辑视图">
                                <button class="btn" type="button" data-site-view="list">列表</button>
                                <button class="btn" type="button" data-site-view="canvas">画布</button>
                            </div>
                            </div>
                            <div class="site-canvas" id="siteCanvas"><div class="backboard">
                                <div class="home-theme-toolbar"><div class="home-theme-switcher" id="siteThemeSwitcher" role="group" aria-label="视觉主题"></div></div>
                                <header class="header" id="siteHeader"></header>
                                <div class="search-caption" aria-hidden="true"><span class="caption-action"><kbd>输入&gt;</kbd>分享文本</span><span class="caption-action"><kbd>输入》</kbd>分享文件</span><span class="caption-action"><kbd>输入取件码</kbd> 取回文本文件</span></div>
                                <main class="grid" id="siteGrid"></main>
                                <footer class="site-footer" aria-label="页面操作" aria-hidden="true"><nav class="site-footer-links"><span class="site-footer-link">说明</span><span class="site-footer-sep">·</span><span class="site-footer-link">同步</span><span class="site-footer-sep">·</span><span class="site-footer-link">编辑</span></nav></footer>
                            </div></div>
                        </div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelData" aria-labelledby="adminTabData" hidden>
                            <div class="section site-snapshots"><h2>站点快照</h2>
                                <p class="fav-hint">只导出已发布的站点默认值，含书签网址。请妥善保管文件。</p>
                                <button type="button" class="btn" id="siteSnapshotExport">导出已发布快照</button>
                                <button type="button" class="btn" id="siteSnapshotChoose">从文件恢复为草稿</button>
                                <input type="file" accept=".json,application/json" id="siteSnapshotFile" hidden>
                            </div>
                            <div id="siteOriginal" hidden><p>已保留恢复前的两区原稿。</p>
                                <button type="button" class="btn" id="siteReinstate">取回原稿</button>
                                <button type="button" class="btn" id="siteForget">放弃原稿</button></div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelSettings" aria-labelledby="adminTabSettings" hidden>
                        <div class="section" id="behaviorPreferences" hidden>
                            <h2 class="section-title">站点行为</h2>
                            <div class="setting-row"><label><span>允许访客本地编辑</span><span class="toggle-switch"><input type="checkbox" id="guestEditing"><span class="toggle-slider"></span></span></label></div>
                            <div class="setting-row"><label><span>默认显示时钟</span><span class="toggle-switch"><input type="checkbox" id="showClock"><span class="toggle-slider"></span></span></label></div>
                            <p class="fav-hint">访客编辑开关仅控制首页编辑入口，已有数据保留。液态主题的时钟优先使用设备偏好。以下操作只保存站点行为。</p>
                            <p class="fav-hint" role="status" id="statusBehavior"></p>
                            <button class="btn" id="retryBehavior" hidden>重新核对</button>
                            <button class="btn" id="saveBehavior">保存站点行为</button>
                            <button class="btn" id="discardBehavior">放弃行为修改</button>
                        </div>
                        <button type="button" class="btn" id="settingsDiscard">放弃设置修改</button>
                        <div class="section"><div class="section-title">站点外观与搜索</div><p class="fav-hint">未自定义的访客刷新后跟随站点默认。已有个人配置及来源不明的旧记录保留。保存设置不会发布导航草稿。</p>
                            <div class="setting-row"><label><span>默认显示书签图标</span><input type="checkbox" id="siteIconsToggle"></label></div>
                            <div class="setting-row"><label><span>视觉主题</span><select id="themeStyleSelect"></select></label></div>
                            <div class="setting-row"><label><span>明暗模式</span><select id="themeModeSelect"><option value="auto">跟随系统</option><option value="light">浅色模式</option><option value="dark">深色模式</option></select></label></div>
                            <div class="setting-row"><label><span>默认搜索引擎</span><select id="defaultEngineSelect"></select></label></div>
                        </div>
                        <div class="section section-collapsible"><button type="button" class="section-header" aria-expanded="false" aria-controls="enginesSection" onclick="app.toggleSection('engines')"><span class="section-title">搜索引擎</span><span class="section-toggle-label">展开</span></button><div class="section-body collapsed" id="enginesSection"><div id="enginesEditor"></div><button class="add-btn" id="addEngine">添加搜索引擎</button></div></div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelSync" aria-labelledby="adminTabSync" hidden>
                        <div class="section"><div class="section-title">用户与数据概览</div><div class="sync-overview" id="syncOverview"><div class="sync-stat"><b>—</b><span>用户数</span></div><div class="sync-stat"><b>—</b><span>存储占用</span></div><div class="sync-stat"><b>—</b><span>活跃设备</span></div><div class="sync-stat"><b>—</b><span>服务状态</span></div></div>
                        </div>
                        <div class="section" id="syncSpacesSection"><div class="section-title">同步空间（用户）</div><p class="fav-hint">用户以同步空间表示。管理端只展示元数据，可以编辑备注、停用、删除和重置设备，不读取空间正文或设备凭据。</p><div class="sync-toolbar"><input type="search" id="syncSpaceSearch" placeholder="搜索备注或 ID 前缀" aria-label="搜索备注或 ID 前缀"><select id="syncSpaceState" aria-label="空间状态"><option value="all">全部状态</option><option value="active">正常</option><option value="disabled">已停用</option><option value="deleted">已删除</option></select><select id="syncSpaceSort" aria-label="排序方式"><option value="updated">最近更新</option><option value="bytes">体积</option><option value="devices">设备数</option></select></div><div class="sync-toolbar"><button type="button" class="btn btn-sm" id="disableSelectedSpaces" disabled>批量停用</button><span id="syncSpacesSelection" class="sync-toolbar-note"></span><span id="syncSpacesSummary" class="sync-toolbar-note"></span></div><button type="button" class="btn btn-sm" id="retryFailedSpaces" hidden>重新核对失败项</button><div role="status" id="syncBulkResults"></div><div class="sync-space-host" id="syncSpacesList"></div><div class="sync-pager" id="syncSpacesPager" hidden></div></div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelInvites" aria-labelledby="adminTabInvites" hidden>
                        <div class="section"><h2 class="section-title">全站同步策略</h2>
                        <p class="fav-hint">暂停新建仅限制创建空间，总暂停限制全部空间的连接和读写。已有邀请码保留，单用户停用单独管理。</p>
                        <div class="sync-policy-row"><label class="sync-policy-item"><span>需要邀请码</span><div class="toggle-switch"><input type="checkbox" id="syncInviteRequired"><span class="toggle-slider"></span></div></label><label class="sync-policy-item"><span>暂停新建</span><div class="toggle-switch"><input type="checkbox" id="syncCreatingPaused"><span class="toggle-slider"></span></div></label><label class="sync-policy-item"><span>总暂停</span><div class="toggle-switch"><input type="checkbox" id="syncTotalPaused"><span class="toggle-slider"></span></div></label></div><p id="syncPolicyHint" class="fav-hint"></p>
                        <div class="sync-toolbar"><span role="status" id="syncPolicyStatus"></span><button class="btn btn-sm" type="button" id="retrySyncPolicy" hidden>重新读取策略</button>
                        <button type="button" id="discardSyncPolicy" class="btn btn-sm" disabled>放弃修改</button>
                        <button type="button" id="saveSyncPolicy" class="btn btn-sm btn-primary" disabled>保存策略</button></div></div>
                        <div class="section" id="syncInvitesSection"><div class="section-title">邀请码</div><p class="fav-hint" id="syncInviteHint">邀请码一次性使用，有效期 48 小时。</p><div class="sync-toolbar"><input id="syncInviteNote" maxlength="100" placeholder="备注" aria-label="邀请码备注"><button type="button" class="btn btn-sm" id="createSingleInviteBtn">单个生成</button><select id="syncInviteCount" aria-label="生成数量"><option value="1">1 张</option><option value="5">5 张</option><option value="10" selected>10 张</option><option value="custom">自定义</option></select><input type="number" id="syncInviteCustomCount" min="1" max="20" step="1" value="20" hidden aria-label="自定义张数"><button type="button" class="btn btn-sm btn-primary" id="createInviteBtn">批量生成</button></div><p class="sync-error" id="syncInviteError" hidden></p><div id="syncInviteBatch" hidden></div><div class="sync-toolbar"><select id="syncInviteState" aria-label="邀请码状态"><option value="all">全部</option><option value="unused">未使用</option><option value="used">已使用</option><option value="expired">已过期</option><option value="revoked">已撤销</option></select><button type="button" class="btn btn-sm" id="revokeSelectedInvites" disabled>撤销选中</button><span id="syncInviteCounts" class="sync-toolbar-note"></span></div><div class="sync-invite-list" id="syncInviteList"></div><div class="sync-pager" id="syncInvitePager" hidden></div></div>
                    </section>
                    <section class="admin-panel" role="tabpanel" id="adminPanelAccount" aria-labelledby="adminTabAccount" hidden>
                        <div class="section" id="accountPreferences" hidden>
                            <h2 class="section-title">管理员账户</h2>
                            <p class="fav-hint">当前名称 <bdi id="savedDisplayName"></bdi></p>
                            <label>管理员显示名称<input class="input" id="adminDisplayName" autocomplete="off"></label>
                            <p class="fav-hint">限 1 至 40 个字符，仅用于后台显示。登录仍使用原管理密码。</p>
                            <p class="fav-hint" role="status" id="statusName"></p>
                            <button class="btn" id="retryName" hidden>重新核对</button>
                            <button class="btn" id="saveName">保存名称</button>
                            <button class="btn" id="discardName">放弃名称修改</button>
                        </div>
                        <div class="section"><div class="section-title">登录安全</div><div class="setting-row"><label><span>信任此设备</span><div class="toggle-switch"><input type="checkbox" id="trustDeviceToggle"><span class="toggle-slider"></span></div></label></div><p class="fav-hint" id="trustDeviceHint"></p></div><div class="section"><button class="btn" id="changePasswordBtn">修改管理密码</button></div><div class="section"><button class="btn btn-danger" id="logoutBtn" style="width:100%">退出登录</button></div>
                        <button type="button" class="btn btn-danger" id="logoutAllBtn" hidden>退出全部后台会话</button>
                    </section></div>`;
                for (const panel of ['site','settings']) {
                    $('#' + panel + 'Discard').onclick = async () => {
                        const epoch = this.privateEpoch, revision = this.navigationRevision;
                        const draft = JSON.stringify(this.siteConfig);
                        if (!await this.showUiDialog({ title: '放弃当前分区的修改？', message: '其他分区草稿保留。', danger: true, confirmText: '放弃修改' })) return;
                        if (!this.authenticated || this.privateEpoch !== epoch || this.navigationRevision !== revision ||
                            this.loggingOut || this.logoutUnknown || this.navigationSaving || this.configSaving ||
                            this.pendingNavigation || this.siteConflict || JSON.stringify(this.siteConfig) !== draft) return;
                        this.discardSiteSection(panel);
                    };
                }
                for (const button of $$('[data-site-view]')) button.onclick = () => this.setSiteView(button.dataset.siteView);
                this.setSiteView(this.v3 ? 'list' : 'canvas');
                $('#siteSnapshotExport').onclick = () => this.exportSiteSnapshot();
                $('#siteSnapshotChoose').onclick = () => $('#siteSnapshotFile').click();
                $('#siteSnapshotFile').onchange = async event => {
                    const file = event.target.files[0];
                    event.target.value = '';
                    try { await this.restoreSiteSnapshot(file); }
                    catch (error) { if (this.authenticated) this.showToast(error instanceof SyntaxError ? '无法解析站点快照' : error.message, 'error'); }
                };
                $('#siteReinstate').onclick = () => this.reinstateSiteDraft();
                $('#siteForget').onclick = () => this.reinstateSiteDraft(true);
                if (this.classic || this.v3) this.arrangeAdminTabs();
                this.bindAdminTabs();
                $('#saveBtn').textContent = '保存并发布';
                $('#overviewLinks').onclick = event => {
                    const panel = event.target.dataset.overviewPanel ||
                        event.target.closest('button[data-overview-panel]')?.dataset.overviewPanel;
                    if (!panel) return;
                    this.selectAdminTab(panel);
                    this.focusAdminTab($('.admin-tab[aria-selected="true"]'));
                };
                $('#refreshOverview').onclick = () => this.renderAdminOverview();
                this.syncInvitesRendered = false;
                this.syncBulkBusy = false;
                this.syncSpacesRendered = false;
                this.clearInviteDisplay();
                this.selectAdminTab(this.adminTab || (this.classic ? 'site' : 'sync'));
                if (this.siteLoaded) this.mountSiteEditor();
                this.renderSiteControls();
                $('#createSingleInviteBtn').onclick = () => this.createSyncInvites(true);
                $('#createInviteBtn').onclick = () => this.createSyncInvites();
                $('#syncInviteList').addEventListener('click', event => { if (event.target.dataset.action === 'revoke-invite') this.revokeSyncInvite(event.target.dataset.id); if (event.target.dataset.action === 'retry-invites') { this.syncInvites = null; this.syncInvitesRendered = false; this.renderSyncInvites(); } });
                $('#syncInviteList').addEventListener('change', event => { const id = event.target.dataset.selectInvite; if (id) this.toggleSyncInviteSelection(id, event.target.checked); });
                $('#syncInviteBatch').addEventListener('click', event => { if (event.target.dataset.action === 'clear-invite-batch') this.clearInviteDisplay(); if (event.target.dataset.action === 'copy-invite-batch') this.copySyncInviteBatch(); if (event.target.dataset.action === 'download-invite-batch') this.downloadSyncInviteBatch(); });
                $('#syncInvitePager').addEventListener('click', event => { const step = this.syncInvitesFilter.limit || SYNC_PAGE_SIZE; if (event.target.dataset.action === 'invites-prev') { this.syncInvitesFilter.offset = Math.max(0, this.syncInvitesFilter.offset - step); this.renderSyncInvites(); } if (event.target.dataset.action === 'invites-next') { this.syncInvitesFilter.offset += step; this.renderSyncInvites(); } });
                $('#syncInviteCount').onchange = event => { $('#syncInviteCustomCount').hidden = event.target.value !== 'custom'; this.showSyncInviteError(''); };
                $('#syncInviteState').onchange = event => { this.syncInvitesFilter.state = event.target.value; this.syncInvitesFilter.offset = 0; this.syncInviteSelected.clear(); this.renderSyncInvites(); };
                $('#revokeSelectedInvites').onclick = () => this.revokeSelectedInvites();
                $('#syncSpacesList').addEventListener('click', event => {
                    const action = event.target.dataset.action;
                    if (action === 'toggle-space') this.toggleSyncSpace(event.target.dataset.id, event.target.dataset.disabled === '1');
                    if (action === 'delete-space') this.deleteSyncSpace(event.target.dataset.id);
                    if (action === 'edit-note') this.editSyncSpaceNote(event.target.dataset.id);
                    if (action === 'reset-devices') this.resetSyncSpaceDevices(event.target.dataset.id);
                    if (action === 'retry-spaces') { this.syncSpacesRendered = false; this.renderSyncSpaces(); }
                });
                $('#syncInviteRequired').onchange = $('#syncCreatingPaused').onchange = $('#syncTotalPaused').onchange = () => this.editSyncPolicy();
                $('#retrySyncPolicy').onclick = () => this.renderSyncSpaces();
                $('#discardSyncPolicy').onclick = () => this.discardSyncPolicy();
                $('#saveSyncPolicy').onclick = () => this.saveSyncPolicy();
                $('#syncSpacesList').addEventListener('change', event => { if (event.target.id === 'syncSpacesSelectAll') this.toggleAllSyncSpaces(event.target.checked); else if (event.target.dataset.selectSpace) this.toggleSyncSpaceSelection(event.target.dataset.selectSpace, event.target.checked); });
                $('#syncSpacesPager').addEventListener('click', event => { const step = this.syncSpacesFilter.limit || SYNC_PAGE_SIZE; if (event.target.dataset.action === 'spaces-prev') { this.syncSpacesFilter.offset = Math.max(0, this.syncSpacesFilter.offset - step); this.renderSyncSpaces(); } if (event.target.dataset.action === 'spaces-next') { this.syncSpacesFilter.offset += step; this.renderSyncSpaces(); } });
                $('#syncInviteState').value = this.syncInvitesFilter.state; $('#syncSpaceState').value = this.syncSpacesFilter.state; $('#syncSpaceSort').value = this.syncSpacesFilter.sort; $('#syncSpaceSearch').value = this.syncSpacesFilter.q;
                $('#retryFailedSpaces').onclick = () => this.retryFailedSpaces();
                $('#disableSelectedSpaces').onclick = () => this.disableSelectedSyncSpaces();
                $('#syncSpaceSearch').oninput = event => { clearTimeout(this.syncSpacesSearchTimer); this.syncSpacesFilter.q = event.target.value.trim(); this.syncSpacesFilter.offset = 0; this.syncSpacesSelected.clear(); this.beginSpaceQuery(); this.syncSpacesSearchTimer = setTimeout(() => { this.renderSyncSpaces(); }, 300); };
                $('#syncSpaceState').onchange = event => { this.syncSpacesFilter.state = event.target.value; this.syncSpacesFilter.offset = 0; this.syncSpacesSelected.clear(); this.renderSyncSpaces(); };
                $('#syncSpaceSort').onchange = event => { this.syncSpacesFilter.sort = event.target.value; this.syncSpacesFilter.offset = 0; this.renderSyncSpaces(); };
                this.paintSyncPolicy(); this.paintSyncSpacesBulk(); this.paintSyncInviteBatch();
                this.syncPanelSelects();
                this.bindAccountControls();
            }

            async loadAdminPreferences() {
                if (!this.authenticated || this.loggingOut || this.logoutUnknown) return;
                if (this.adminPreferences) return this.adminPreferences.retry?.();
                const state = this.adminPreferences = { changes: {} };
                const epoch = this.privateEpoch;
                const current = () => this.privateEpoch === epoch && this.adminPreferences === state && this.authenticated;
                const read = () => this.boundedAdminRequest(signal => API.get('/api/admin/preferences', { signal }));
                try {
                    const data = await read();
                    if (!current() || !validPreferences(data)) return;
                    state.saved = data;
                } catch {
                    // 旧服务或暂时无法读取时保留原控件。
                    return;
                } finally {
                    if (current() && !state.saved) this.adminPreferences = null;
                }
                const fields = { displayName: $('#adminDisplayName'), showClock: $('#showClock'), guestEditing: $('#guestEditing') };
                const groups = { Name: ['displayName'], Behavior: ['showClock', 'guestEditing'] };
                const paint = (reset = false) => {
                    state.dirty = Object.keys(state.changes).length > 0;
                    const display = $('#savedDisplayName');
                    if (display) display.textContent = state.unconfirmed ? '待核对' : state.saved.displayName;
                    $('#logoutAllBtn').hidden = state.saved.canLogoutAll !== true;
                    for (const [key, input] of Object.entries(fields)) {
                        input.disabled = !!state.saving || !!state.unconfirmed;
                        if (reset) input[key === 'displayName' ? 'value' : 'checked'] = state.changes[key] ?? state.saved[key];
                    }
                    for (const [group, keys] of Object.entries(groups)) {
                        const changed = keys.some(key => Object.hasOwn(state.changes, key));
                        const disabled = !!state.saving || !!state.unconfirmed || !changed;
                        const status = $('#status' + group);
                        if (status) status.textContent = state.unconfirmed ? '保存结果未确认，请重新核对' : changed ? '待保存' : '已保存';
                        const retry = $('#retry' + group);
                        if (retry) {
                            retry.hidden = !state.unconfirmed;
                            retry.disabled = !!state.saving;
                            retry.onclick = state.retry;
                        }
                        $('#save' + group).disabled = $('#discard' + group).disabled = disabled;
                    }
                };
                const reconcile = async () => {
                    const latest = await read().catch(() => null);
                    if (!current() || !validPreferences(latest, state.saved)) return;
                    state.saved = latest;
                    for (const key of Object.keys(state.changes)) {
                        if (state.changes[key] === latest[key]) delete state.changes[key];
                    }
                    state.unconfirmed = false;
                };
                state.retry = async () => {
                    if (!current() || !state.unconfirmed || state.saving || this.loggingOut || this.logoutUnknown) return;
                    state.saving = true;
                    paint();
                    try { await reconcile(); }
                    finally {
                        if (current()) { state.saving = false; paint(true); }
                    }
                };
                for (const [key, input] of Object.entries(fields)) {
                    const name = key === 'displayName';
                    input[name ? 'oninput' : 'onchange'] = () => {
                        if (!current() || state.saving || state.unconfirmed) return;
                        const value = name ? input.value.trim() : input.checked;
                        if (value === state.saved[key]) delete state.changes[key];
                        else state.changes[key] = value;
                        paint();
                    };
                }
                for (const [group, keys] of Object.entries(groups)) {
                    $('#discard' + group).onclick = () => {
                        if (!current() || state.saving || state.unconfirmed) return;
                        for (const key of keys) delete state.changes[key];
                        paint(true);
                    };
                    $('#save' + group).onclick = () => this.saveAdminPreferences(state, keys, paint, reconcile);
                }
                paint(true);
                $('#accountPreferences').hidden = $('#behaviorPreferences').hidden = false;
                $('#logoutAllBtn').onclick = () => current() && this.logoutAdmin(true);
            }

            async saveAdminPreferences(state, keys, paint, reconcile) {
                const epoch = this.privateEpoch;
                const current = () => this.privateEpoch === epoch && this.adminPreferences === state && this.authenticated;
                if (!current() || state.saving || state.unconfirmed || this.loggingOut || this.logoutUnknown || this.changingPassword) return;
                const changes = Object.fromEntries(Object.entries(state.changes).filter(([key]) => keys.includes(key)));
                if (!Object.keys(changes).length) return;
                const revision = state.saved.revision;
                state.saving = true;
                paint();
                try {
                    const result = await this.boundedAdminRequest(signal => API.post('/api/admin/preferences', { revision, changes }, { signal }));
                    if (!current()) return;
                    if (!validPreferences(result, state.saved, changes)) throw new Error('保存结果未确认');
                    state.saved = result;
                    for (const key of keys) delete state.changes[key];
                    this.showToast(keys.includes('displayName') ? '显示名称已保存' : '站点行为已保存，首页下次加载生效');
                } catch (error) {
                    if (!current()) return;
                    if (error.status === 400) return this.showToast(error.message, 'error');
                    state.unconfirmed = true;
                    paint();
                    await reconcile();
                    if (!current()) return;
                    if (state.unconfirmed) this.showToast('保存结果未确认，联网后请重新核对', 'error');
                    else this.showToast('已重新读取站点设置，请核对剩余修改。');
                } finally {
                    if (current()) { state.saving = false; paint(true); }
                }
            }

            bindAccountControls() {
                $('#changePasswordBtn').onclick = () => this.changePassword();
                $('#trustDeviceToggle').checked = this.sessionTrusted;
                $('#trustDeviceToggle').onchange = async event => {
                    const epoch = this.privateEpoch, toggle = event.target, wanted = toggle.checked;
                    if (toggle.disabled || wanted === this.sessionTrusted) return;
                    toggle.disabled = true;
                    const ok = await this.setDeviceTrust(wanted);
                    if (epoch !== this.privateEpoch) return;
                    if (ok !== wanted) {
                        toggle.checked = !wanted;
                    }
                    toggle.disabled = false;
                    this.updateTrustDeviceHint();
                };
                this.updateTrustDeviceHint();
                $('#logoutBtn').onclick = () => this.logoutAdmin();
            }

            setLogoutUnknown(unknown, rateLimited = false) {
                this.logoutUnknown = unknown;
                if (!unknown && this.logoutAllPending) {
                    this.logoutAllPending = false;
                    this.showToast(rateLimited
                        ? '请求过于频繁，本机仍已登录，其他设备的会话撤销结果未确认，请稍后重试。'
                        : '全部会话撤销结果未确认，本机仍处于登录状态，请重试。', 'error');
                }
                this.updateConfigStatus();
                const body = $('#modalBody');
                if (body) body.hidden = body.inert = unknown;
            }

            async logoutAdmin(all = false) {
                if (all && this.adminPreferences?.saved?.canLogoutAll !== true) return;
                if (this.loggingOut || this.logoutUnknown || this.changingPassword) return;
                if (this.adminPreferences?.saving || this.policySaving || this.navigationSaving || this.configSaving) { this.showToast('正在保存，请等待结果后退出', 'error'); return; }
                const epoch = this.privateEpoch;
                this.loggingOut = true;
                this.lockAccountActions(true);
                try {
                    const message = (this.pendingNavigation ? '上次保存结果待确认，退出后请重新登录核对。' : '') +
                        '退出后清除未保存的管理草稿、暂存原稿和筛选选择，已保存内容保留。';
                    const action = all ? '退出全部后台会话' : '退出登录';
                    const scope = all ? '本机及其他设备的全部管理员会话将失效，可信设备也需重新登录。' : '';
                    if (!await this.showUiDialog({ title: action + '？', message: scope + message, confirmText: action, danger: true })) return;
                    if (this.privateEpoch !== epoch || !this.authenticated) return;
                    const body = $('#modalBody');
                    this.logoutAllPending = all;
                    this.administratorChecking = false; // 退出确认前的探测不能裁决此次退出。
                    if (body) body.inert = true;
                    this.updateConfigStatus();
                    try {
                        const result = all
                            ? await API.post('/api/admin/sessions/revoke-all', { confirm: true }, {signal: AbortSignal.timeout(20000)})
                            : await API.post('/api/logout', {}, {signal: AbortSignal.timeout(20000)});
                        if (all && (result.success !== true || !Number.isSafeInteger(result.revoked) || result.revoked < 1)) throw new Error();
                        if (epoch !== this.privateEpoch) return;
                        if (result.success === false) {
                            if (body) body.inert = false;
                            this.showToast('退出请求失败，请重试', 'error');
                            return;
                        }
                        if (!result.success) throw new Error();
                    } catch (error) {
                        if (epoch !== this.privateEpoch) return;
                        const session = await API.get('/api/session', {signal: AbortSignal.timeout(20000)}).catch(() => null);
                        if (epoch !== this.privateEpoch) return;
                        if (session?.authenticated !== false) {
                            this.setLogoutUnknown(session?.authenticated !== true, error?.status === 429);
                            if (this.logoutUnknown) this.showToast(all ? '全部会话撤销结果未确认，联网后核对本机登录状态' : '退出结果待确认，联网后自动核对', 'error');
                            else if (!all && error?.status === 429) this.showToast('请求过于频繁，当前仍已登录，请稍后重试退出', 'error');
                            else if (!all) this.showToast('仍处于登录状态，请重试退出', 'error');
                            return;
                        }
                        if (all) return this.expirePrivateState();
                    }
                    this.clearPrivateState();
                    this.notifyIdentityChanged();
                    if (this.adminPage) location.href = this.v3 ? '/' : '/classic/';
                } finally {
                    if (epoch === this.privateEpoch) {
                        this.loggingOut = false;
                        this.lockAccountActions(false);
                        this.updateConfigStatus();
                    }
                }
            }

            toggleSection(sectionId) {
                const section = $(`#${sectionId}Section`), header = section?.previousElementSibling;
                if (!section || !header) return;
                section.classList.toggle('collapsed'); header.classList.toggle('expanded');
                const expanded = !section.classList.contains('collapsed');
                header.setAttribute('aria-expanded', String(expanded));
                header.querySelector('.section-toggle-label').textContent = expanded ? '收起' : '展开';
            }

            renderSiteControls() {
                const config = this.siteConfig;
                if (!config) return;
                this.renderEnginesEditor();

                const icons = $('#siteIconsToggle');
                icons.checked = config.showBookmarkIcons;
                icons.onchange = () => { config.showBookmarkIcons = icons.checked; this.markConfigDirty(); };
                const styleSelect = $('#themeStyleSelect');
                if (styleSelect) {
                    this.renderThemeStyleSelect(styleSelect, config);
                    styleSelect.onchange = event => {
                        config.themeStyle = event.target.value;
                        this.renderSiteControls();
                        this.applySitePreviewTheme();
                        this.renderSiteThemeSwitcher();
                        this.renderSiteHeader();
                        this.markConfigDirty();
                    };
                }

                const modeSelect = $('#themeModeSelect');
                if (modeSelect) {
                    const appearance = window.NavigationSchema.appearance(config);
                    modeSelect.disabled = !!window.NavigationSchema.THEMES[appearance.style].mode;
                    modeSelect.value = appearance.mode;
                    modeSelect.onchange = event => {
                        config.theme = event.target.value;
                        this.applySitePreviewTheme();
                        this.markConfigDirty();
                    };
                }

                const engineSelect = $('#defaultEngineSelect');
                if (engineSelect) {
                    engineSelect.innerHTML = config.searchEngines.map(engine =>
                        `<option value="${this.esc(engine.id)}" ${engine.id === config.searchEngine ? 'selected' : ''}>${this.esc(engine.name)}</option>`).join('');
                    engineSelect.onchange = event => {
                        config.searchEngine = event.target.value;
                        if (this.v3) this.renderEnginesEditor();
                        this.renderSiteHeader();
                        this.markConfigDirty();
                    };
                }

                const addEngine = $('#addEngine');
                if (addEngine) addEngine.onclick = () => {
                    if (this.v3) return this.editSiteEngine();
                    config.searchEngines.push({ id: uid(), name: '新引擎', url: 'https://' });
                    this.renderSiteControls();
                    this.renderSiteHeader();
                    this.markConfigDirty();
                };
                this.syncPanelSelects();
            }

            async editSiteEngine(engine) {
                const config = this.siteConfig;
                const epoch = this.privateEpoch;
                const id = engine?.id || uid();
                const candidate = ([name, url]) => {
                    const draft = this.siteCandidate('settings');
                    const item = { id, name: name.trim(), url: url.trim() };
                    if (engine) draft.searchEngines = draft.searchEngines.map(e => e.id === id ? item : e);
                    else draft.searchEngines.push(item);
                    return draft;
                };
                const result = await this.showUiDialog({
                    title: engine ? '修改搜索引擎' : '添加搜索引擎',
                    fields: [{label:'名称', value:engine?.name}, {label:'搜索地址', value:engine?.url, placeholder:'https://example.com/?q='}],
                    confirmText: '应用到草稿',
                    validate: values => {
                        try { window.NavigationSchema.validate(candidate(values)); }
                        catch (error) { return error.message; }
                        return '';
                    }
                });
                if (!result || epoch !== this.privateEpoch || config !== this.siteConfig) return;
                config.searchEngines = candidate(result.values).searchEngines;
                this.renderSiteControls();
                this.renderSiteHeader();
                this.markConfigDirty();
            }

            renderEnginesEditor() {
                const container = $('#enginesEditor');
                const config = this.siteConfig;
                if (!container || !config) return;
                if (this.v3) {
                    container.replaceChildren();
                    for (const engine of config.searchEngines) {
                        const row = html('<div class="devrow"><span></span><button type="button">修改</button><button type="button">删除</button></div>');
                        row.firstChild.textContent = engine.name;
                        row.querySelector('button').onclick = () => this.editSiteEngine(engine);
                        row.lastChild.disabled = engine.id === config.searchEngine;
                        row.lastChild.onclick = async () => {
                            if (!await this.confirmAction('删除搜索引擎「' + engine.name + '」？', '删除搜索引擎', true)) return;
                            if (config !== this.siteConfig || config.searchEngine === engine.id) return;
                            config.searchEngines = config.searchEngines.filter(e => e !== engine);
                            this.renderSiteControls();
                            this.renderSiteHeader();
                            this.markConfigDirty();
                        };
                        container.append(row);
                    }
                    return;
                }
                container.innerHTML = config.searchEngines.map((e, i) => `
                    <div class="item" data-idx="${i}">
                        <div class="item-row">
                            <input type="text" value="${this.esc(e.name)}" data-field="name" placeholder="名称">
                            <input type="text" value="${this.esc(e.url)}" data-field="url" placeholder="URL">
                            <button class="btn btn-danger btn-sm del-engine">删除</button>
                        </div>
                    </div>
                `).join('');

                container.oninput = (e) => {
                    const item = e.target.closest('.item');
                    if (!item) return;
                    const idx = +item.dataset.idx;
                    const field = e.target.dataset.field;
                    if (field) {
                        config.searchEngines[idx][field] = e.target.value;
                        if (field === 'name') {
                            $('#defaultEngineSelect').options[idx].text = e.target.value;
                            this.syncPanelSelects();
                            this.renderSiteHeader();
                        }
                        this.markConfigDirty();
                    }
                };

                container.onclick = (e) => {
                    if (e.target.classList.contains('del-engine')) {
                        const idx = +e.target.closest('.item').dataset.idx;
                        if (config.searchEngines.length <= 1) { this.showToast('至少保留一个搜索引擎', 'error'); return; }
                        const deleted = config.searchEngines.splice(idx, 1)[0];
                        if (config.searchEngine === deleted.id) {
                            config.searchEngine = config.searchEngines[0].id;
                        }
                        this.renderSiteControls();
                        this.renderSiteHeader();
                        this.markConfigDirty();
                    }
                };
            }

            siteDifferences(previous, next) {
                return differences(previous, next);
            }

            sitePublishSummary(previous = this.configSnapshot ? JSON.parse(this.configSnapshot) : null, next = this.siteConfig) {
                const rows = differences(previous, next);
                const count = action => rows.filter(row => row.kind === '书签' && row.action === action).length;
                return { added: count('新增'), removed: count('移除'), changed: count('修改'),
                    reordered: rows.some(row => row.action === '排序'),
                    total: next?.categories.reduce((n, c) => n + c.bookmarks.length, 0) || 0 };
            }

            async confirmSitePublish(candidate = this.siteConfig) {
                if (!this.configDirty) return false;
                const previous = this.configSnapshot ? JSON.parse(this.configSnapshot) : null;
                const summary = this.sitePublishSummary(previous, candidate);
                const rows = differences(previous, candidate);
                const settings = this.adminTab === 'settings';
                const lines = [
                    summary.total + ' 个站点默认书签 · ' + rows.length + ' 项变更',
                    ...rows.map(row => row.label),
                    '仅更新站点默认值，已有个人导航保持不变。'
                ];
                if (!await this.showUiDialog({
                    title: settings ? '保存系统设置' : '发布站点导航',
                    message: lines.join('\n'), preview: candidate, sitePreview: true,
                    confirmText: settings ? '确认保存' : '确认发布'
                })) return false;
                if (!this.siteConfig || !this.configDirty) return false;
                if (summary.total || settings) return true;
                return !!(await this.showUiDialog({
                    title: '确认发布空导航？',
                    message: '尚未自定义导航的访客将看不到任何默认书签。',
                    danger: true, confirmText: '发布空导航'
                }));
            }

            async save() {
                const button = $('#saveBtn');
                if (this.loggingOut || this.logoutUnknown || button.disabled || !this.sectionDirty(this.adminTab) || this.siteConflict) return;
                const panel = this.adminTab, revision = this.navigationRevision, epoch = this.privateEpoch;
                const candidate = this.siteCandidate(panel);
                try { window.NavigationSchema.validate(candidate); }
                catch (error) { this.showToast(error.message, 'error'); return; }
                if (!await this.confirmSitePublish(candidate)) return;
                if (this.loggingOut || this.logoutUnknown || !this.authenticated || this.privateEpoch !== epoch || !this.siteLoaded || this.adminTab !== panel ||
                    revision !== this.navigationRevision || JSON.stringify(candidate) !== JSON.stringify(this.siteCandidate(panel))) {
                    this.showToast('草稿或站点版本已变化，请重新预览', 'error');
                    return;
                }
                this.configSaving = true;
                button.disabled = true;
                $('#modalBody').inert = true;
                button.textContent = '发布中...';
                this.updateConfigStatus('正在发布站点导航', 'pending');
                const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
                    ? AbortSignal.timeout(20000) : undefined;
                const reportFailure = message => {
                    this.updateConfigStatus(message, 'error');
                    this.showToast(message, 'error');
                };
                try {
                    const res = await this.saveSiteNavigation({ signal });
                    if (epoch !== this.privateEpoch) return;
                    if (res.success) {
                        this.renderSiteEditor();
                        this.updateConfigStatus('已发布', 'success');
                        this.showToast(panel === 'settings' ? '系统设置已保存' : '站点导航已保存并发布');
                    } else {
                        reportFailure(this.siteConflict ? '站点版本已变化，请核对远端变更，当前草稿已保留' : res.error || '保存失败，请重试');
                    }
                } catch (e) {
                    if (epoch !== this.privateEpoch) return;
                    const aborted = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
                    const locked = e && (e.code === 'busy' || e.code === 'restore_halted');
                    reportFailure(aborted ? '保存超时，请检查连接后重试'
                        : locked ? '正在执行另一项管理操作，请稍后重试'
                            : '保存失败，请检查连接后重试');
                } finally {
                    if (epoch !== this.privateEpoch) return;
                    this.configSaving = false;
                    $('#modalBody').inert = false;
                    this.paintSiteConflict();
                    const status = $('#configSaveStatus');
                    this.updateConfigStatus(status?.textContent, status?.dataset.state);
                }
            }

            lockAccountActions(locked) {
                for (const id of ['#changePasswordBtn', '#logoutBtn', '#logoutAllBtn']) {
                    const button = $(id);
                    if (button) button.disabled = locked;
                }
            }

            async changePassword() {
                if (this.adminPreferences?.saving || this.loggingOut || this.logoutUnknown || this.changingPassword) return;
                const epoch = this.privateEpoch;
                this.changingPassword = true;
                this.lockAccountActions(true);
                try {
                    await this.runPasswordChange();
                } finally {
                    if (epoch === this.privateEpoch) {
                        this.changingPassword = false;
                        this.lockAccountActions(false);
                    }
                }
            }

            async runPasswordChange() {
                const epoch = this.privateEpoch;
                if (!this.authenticated && !this.passwordChangeRequired) { await this.notice('请先进入管理模式'); return; }
                // 必须填当前密码：服务端只凭会话不放行改密码，
                // 这是为了防止拿到会话的人直接改掉密码完成接管。
                const values = await this.showUiDialog({
                    message: passwordRule + '。改密后全部设备（含本机和可信设备）须重新登录。页面将刷新并清除站点导航、系统设置、同步策略、显示名称和站点行为的未保存草稿，以及暂存原稿和邀请码明文。',
                    title: this.passwordChangeRequired ? '密码强度不足，请修改密码；取消将退出' : '修改管理密码',
                    fields: [
                        { label: '当前密码', type: 'password' },
                        { label: '新密码', type: 'password' },
                        { label: '再次输入新密码', type: 'password' }
                    ],
                    validate: ([cur, newPwd, repeated]) => {
                        if (!cur) return '请输入当前密码';
                        if (!strongPassword(newPwd)) return passwordRule;
                        if (cur === newPwd) return '请更换为不同的新密码';
                        return newPwd !== repeated ? '两次输入不一致' : '';
                    }
                });
                if (epoch !== this.privateEpoch) return;
                if (!values) {
                    if (this.passwordChangeRequired) {
                        await API.post('/api/logout', {});
                        if (epoch !== this.privateEpoch) return;
                        this.passwordChangeRequired = false;
                    }
                    return;
                }
                const currentPwd = values.values[0];
                const newPwd = values.values[1];

                let res;
                try {
                    res = await API.post('/api/change-password', {
                        currentPassword: currentPwd,
                        newPassword: newPwd
                    });
                } catch (error) {
                    if (epoch === this.privateEpoch) this.showToast(error.message || '修改失败', 'error');
                    return;
                }
                if (epoch !== this.privateEpoch) return;
                if (res.success) {
                    this.passwordChangeRequired = false;
                    this.clearPrivateState();
                    this.notifyIdentityChanged();
                    location.reload();
                } else {
                    this.showToast(res.error || '修改失败', 'error');
                }
            }
        }

        return AdminPanel.prototype;
    };
})(window);

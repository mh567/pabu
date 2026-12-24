// 只维护显示状态。分类与链接节点继续归原编辑器和图标加载器管理。
export function mountDirectory(grid: HTMLElement, attachLayer: (button: HTMLElement) => () => void, preview = false) {
    const document = grid.ownerDocument;
    const tools = document.createElement('div');
    tools.className = 'liquid-directory-tools';
    tools.innerHTML = `
        <input class="liquid-find" type="search" placeholder="查找分类" aria-label="查找分类" hidden>
        <nav class="liquid-rail" aria-label="书签分类"></nav>
        <div class="liquid-options">
            <button type="button" class="liquid-layout"></button>
            <button type="button" class="liquid-fold">折叠全部</button>
            <button type="button" class="liquid-scene"></button>
            <button type="button" class="liquid-time-toggle"></button>
        </div><span role="status"></span>`;
    grid.before(tools);
    const search = document.querySelector<HTMLTextAreaElement>('#searchInput')!;
    const rail = tools.querySelector('nav')!;
    const finder = tools.querySelector<HTMLInputElement>('.liquid-find')!;
    function findGroups() {
        const term = finder.value.trim().toLowerCase();
        for (const button of rail.querySelectorAll('button')) {
            button.hidden = !!term && !button.textContent?.toLowerCase().includes(term);
        }
    }
    finder.oninput = findGroups;
    finder.onkeydown = event => {
        if (event.isComposing) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            finder.value = '';
            findGroups();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            const first = [...rail.querySelectorAll('button')].find(button => !button.hidden);
            first?.click();
            first?.focus();
        }
    };
    const layout = tools.querySelector<HTMLButtonElement>('.liquid-layout')!;
    const fold = tools.querySelector<HTMLButtonElement>('.liquid-fold')!;
    const scene = tools.querySelector<HTMLButtonElement>('.liquid-scene')!;
    const clockToggle = tools.querySelector<HTMLButtonElement>('.liquid-time-toggle')!;
    const status = tools.querySelector('span')!;
    const events = new AbortController();
    const clock = document.createElement('div');
    clock.className = 'liquid-clock';
    clock.innerHTML = '<time></time><span></span>';
    document.querySelector('.backboard .header')!.before(clock);
    function tick() {
        const now = new Date();
        clock.querySelector('time')!.textContent = now.toTimeString().slice(0, 5);
        clock.querySelector('span')!.textContent = now.toLocaleDateString('zh-CN', {month:'long', day:'numeric', weekday:'long'});
    }
    tick();
    const timer = preview ? 0 : window.setInterval(tick, 10000);
    function setting(key: string, value?: boolean) {
        if (preview) return value ?? false;
        const fallback = key === 'hideClock' && document.documentElement.dataset.showClock === 'false';
        try {
            if (value === undefined) {
                const stored = localStorage.getItem('pabu.view.' + key);
                return stored === '1' || (stored !== '0' && fallback);
            }
            localStorage.setItem('pabu.view.' + key, value ? '1' : '0');
        } catch { /* 禁用存储时仅本次页面有效 */ }
        return value ?? fallback;
    }
    let directory = setting('directory'), lake = setting('lake'), hideClock = setting('hideClock');
    let selected = '', collapsed = new Set<string>();
    let groups: ReturnType<typeof category>[] = [];
    let disposeLayer: (() => void) | undefined;
    function appearance() {
        document.documentElement.dataset.pabuScene = lake ? 'lake' : 'night';
        scene.textContent = lake ? '切换山夜' : '切换湖光';
        clockToggle.textContent = hideClock ? '显示时钟' : '隐藏时钟';
        clock.hidden = tools.hidden || hideClock;
    }
    scene.onclick = () => { lake = setting('lake', !lake); appearance(); };
    clockToggle.onclick = () => { hideClock = setting('hideClock', !hideClock); appearance(); };
    layout.onclick = () => { directory = setting('directory', !directory); filter(); };
    fold.onclick = () => {
        collapsed = groups.every(group => collapsed.has(group.id)) ? new Set() : new Set(groups.map(group => group.id));
        filter();
    };
    function tab(name: string, id: string) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = name;
        button.dataset.group = id;
        button.onclick = () => {
            selected = id;
            finder.value = '';
            findGroups();
            if (query()) {
                search.value = '';
                search.dispatchEvent(new Event('input', {bubbles:true}));
            }
            filter();
        };
        rail.append(button);
        return button;
    }
    function category(section: HTMLElement) {
        const heading = section.querySelector('h2')!;
        const links = section.querySelector<HTMLElement>('.bookmarks')!;
        const items = [...links.querySelectorAll<HTMLAnchorElement>('a.bookmark')].map(link =>
            ({link, text: (link.title + ' ' + link.href).toLowerCase()}));
        for (const {link} of items) {
            if (link.classList.contains('bookmark-text-only')) {
                const initial = document.createElement('span');
                initial.className = 'liquid-initial';
                initial.setAttribute('aria-hidden', 'true');
                initial.textContent = Array.from(link.title.trim())[0]?.toUpperCase() || '?';
                link.prepend(initial);
            }
        }
        const name = heading.textContent || '';
        const id = section.dataset.groupId || section.dataset.cat!;
        tab(name, id);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'liquid-category';
        button.textContent = name;
        links.id = 'liquid-links-' + section.dataset.cat;
        button.setAttribute('aria-controls', links.id);
        heading.replaceChildren(button);
        button.onclick = () => {
            if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
            filter();
        };
        return {
            id,
            apply(q: string) {
                const groupMatch = name.toLowerCase().includes(q);
                let count = 0;
                for (const {link, text} of items) {
                    const match = groupMatch || text.includes(q);
                    if (link.hidden === match) link.hidden = !match;
                    if (match) count++;
                }
                section.hidden = q ? !count : !!selected && selected !== id;
                links.hidden = directory && !q && collapsed.has(id);
                button.disabled = !!q || !items.length;
                button.setAttribute('aria-expanded', String(!links.hidden));
                button.title = name + ' · ' + count + ' 个链接';
                button.dataset.count = String(count);
                button.setAttribute('aria-label', button.title);
                return section.hidden ? 0 : count;
            },
            dispose() {
                heading.textContent = name;
                links.removeAttribute('id');
                section.hidden = links.hidden = false;
                for (const {link} of items) { link.hidden = false; link.querySelector('.liquid-initial')?.remove(); }
            }
        };
    }
    function query() {
        const text = search.value.trim();
        return search.dataset.searchMode === 'share' ? '' : text.toLowerCase();
    }
    function filter() {
        if (tools.hidden) return;
        const q = query();
        const count = groups.reduce((sum, group) => sum + group.apply(q), 0);
        grid.classList.toggle('liquid-tiles', !directory);
        grid.style.setProperty('--visible-links', String(Math.max(1, count)));
        layout.textContent = directory ? '切换网格' : '分类目录';
        fold.hidden = !directory || !!q;
        fold.disabled = !groups.length;
        fold.textContent = groups.length && groups.every(group => collapsed.has(group.id)) ? '展开全部' : '折叠全部';
        status.textContent = !count ? (q ? '没有匹配的书签，回车搜索网页' : '暂无书签，编辑时可以添加') : q ? '全部分类 · ' + count + ' 个匹配' : '';
        for (const button of rail.querySelectorAll('button')) {
            const active = button.dataset.group === (q ? '' : selected);
            if (button.getAttribute('aria-pressed') === String(active)) continue;
            button.setAttribute('aria-pressed', String(active));
            if (active) rail.scrollLeft = button.offsetLeft - (rail.clientWidth - button.offsetWidth) / 2;
        }
    }
    function clear() {
        disposeLayer?.();
        groups.forEach(group => group.dispose());
        groups = [];
        rail.replaceChildren();
        grid.classList.remove('liquid-tiles');
        grid.style.removeProperty('--visible-links');
    }
    function refresh() {
        clear();
        tools.hidden = grid.classList.contains('is-editing');
        appearance();
        if (tools.hidden) return;
        tab('全部', '');
        groups = [...grid.querySelectorAll<HTMLElement>('.category')].map(category);
        finder.hidden = preview || groups.length <= 8;
        if (finder.hidden) finder.value = '';
        findGroups();
        if (!groups.some(group => group.id === selected)) selected = '';
        filter();
        disposeLayer = attachLayer(rail);
    }
    if (preview) { refresh(); return () => {}; }
    search.addEventListener('input', filter, {signal: events.signal});
    search.addEventListener('pabu-search-change', filter, {signal: events.signal});
    document.addEventListener('keydown', event => {
        if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || tools.hidden ||
            document.querySelector(':popover-open, #modal:not([hidden]), .ui-dialog-overlay, .help-overlay, .fav-overlay')) return;
        if (event.key === 'Escape' && event.target === search && query() && !document.querySelector('#engineDropdown:not([hidden])')) {
            search.value = '';
            search.dispatchEvent(new Event('input', {bubbles:true}));
        }
    }, {signal: events.signal});
    const changes = new MutationObserver(refresh);
    changes.observe(grid, {childList:true});
    refresh();
    return () => {
        changes.disconnect();
        events.abort();
        window.clearInterval(timer);
        clear();
        clock.remove();
        tools.remove();
        delete document.documentElement.dataset.pabuScene;
    };
}

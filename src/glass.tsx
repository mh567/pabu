import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { GlassButton } from '@/components/liquid-glass';
import { GlassLayer } from './components/liquid-glass/glass-layer';
import styles from '../dist/glass.css';
import { mountDirectory } from './directory';

function attachHome(grid: HTMLElement) {
    const toolbar = document.querySelector('.home-theme-toolbar')!;
    const footer = document.querySelector('.site-footer')!;
    const marker = document.createComment('site-footer');
    footer.before(marker);
    const brand = document.createElement('strong');
    brand.className = 'liquid-brand';
    brand.textContent = 'Pabu';
    toolbar.prepend(brand, footer);
    const dispose = mountDirectory(grid, attachLayer);
    return () => {
        dispose();
        brand.remove();
        marker.replaceWith(footer);
    };
}

const actionIcons: Record<string, string> = {
    captionShareText: 'M4 5h16M4 10h16M4 15h11M4 20h7',
    captionShareFile: 'M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
    captionPickup: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'
};

// 原生菜单保留自己的焦点、弹层和事件。只让 React 管理玻璃和操作图标。
function attachLayer(host: HTMLElement) {
    const content = Array.from(host.childNodes);
    const root = createRoot(host);
    host.dataset.glassHost = '';
    const icon = actionIcons[host.id];
    flushSync(() => root.render(<>
        <GlassLayer material="clear" />
        {icon && <svg aria-hidden="true" viewBox="0 0 24 24"><path d={icon} /></svg>}
    </>));
    host.append(...content);
    return () => {
        root.unmount();
        delete host.dataset.glassHost;
    };
}

function attachSubmit(button: HTMLElement) {
    const slot = document.createElement('span');
    slot.className = 'liquid-submit';
    button.before(slot);
    const root = createRoot(slot);
    const preview = button.tagName !== 'BUTTON';
    const render = () => root.render(
        <GlassButton size="lg" material="tinted" className="border-none bg-blue-600 text-white px-4!"
            type="submit" title={button.title} disabled={preview} aria-hidden={preview || undefined}>
            {button.textContent}
        </GlassButton>
    );
    // 搜索、取件、选文件及发送共用原按钮的文案，提交仍走原表单。
    flushSync(render);
    let label = button.textContent;
    let title = button.title;
    const observer = new MutationObserver(() => {
        if (label === button.textContent && title === button.title) return;
        label = button.textContent;
        title = button.title;
        render();
    });
    if (!preview) observer.observe(button, { childList: true, attributeFilter: ['title'] });
    return () => {
        observer.disconnect();
        root.unmount();
        slot.remove();
    };
}

const mounted = new Map<HTMLElement, () => void>();
const sheet = document.createElement('style');
sheet.textContent = styles;

export function updateGlass() {
    const enabled = document.documentElement.dataset.themeStyle === 'liquid';
    const targets = new Set(enabled ? document.querySelectorAll<HTMLElement>(
        ':is(#app, #modal):not([hidden]) :is(#grid, .home-theme-trigger, .search-engine, .search-btn, .caption-action)'
    ) : []);
    for (const [host, dispose] of mounted) {
        if (targets.has(host)) continue;
        dispose();
        mounted.delete(host);
    }
    if (!enabled) {
        sheet.remove();
        return;
    }
    if (!sheet.isConnected) document.head.append(sheet);
    for (const host of targets) {
        if (mounted.has(host)) continue;
        const attach = host.id === 'grid' ? attachHome : host.matches('.search-btn') ? attachSubmit : attachLayer;
        mounted.set(host, attach(host));
    }
}

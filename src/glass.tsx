import { mountDirectory } from './directory';

export function mountPreviewDirectory(grid: HTMLElement) {
    return attachHome(grid, true);
}

function attachHome(grid: HTMLElement, preview = false) {
    const document = grid.ownerDocument;
    const toolbar = document.querySelector('.home-theme-toolbar')!;
    const footer = document.querySelector('.site-footer')!;
    const marker = document.createComment('site-footer');
    footer.before(marker);
    const brand = document.createElement('strong');
    brand.className = 'liquid-brand';
    brand.textContent = 'Pabu';
    toolbar.prepend(brand, footer);
    const dispose = mountDirectory(grid, preview ? () => () => {} : attachLayer, preview);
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

// 性能保护使用主题原有的静态边缘和磨砂底。提交、焦点和键盘操作都留在原生控件。
function attachLayer(host: HTMLElement) {
    const icon = actionIcons[host.id];
    if (!icon) return () => {};
    const ns = 'http://www.w3.org/2000/svg';
    const svg = host.ownerDocument.createElementNS(ns, 'svg');
    const path = host.ownerDocument.createElementNS(ns, 'path');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 24 24');
    path.setAttribute('d', icon);
    svg.append(path);
    host.prepend(svg);
    return () => svg.remove();
}

const mounted = new Map<HTMLElement, () => void>();

export function updateGlass() {
    const enabled = document.documentElement.dataset.themeStyle === 'liquid';
    const targets = new Set(enabled ? document.querySelectorAll<HTMLElement>(
        ':is(#app, #modal):not([hidden]) :is(#grid, .caption-action)'
    ) : []);
    for (const [host, dispose] of mounted) {
        if (targets.has(host)) continue;
        dispose();
        mounted.delete(host);
    }
    for (const host of targets) {
        if (mounted.has(host)) continue;
        const attach = host.id === 'grid' ? attachHome : attachLayer;
        mounted.set(host, attach(host));
    }
}

import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const license = await readFile('src/components/liquid-glass/LICENSE', 'utf8');
await build({
    entryPoints: ['src/glass.tsx'],
    outfile: 'public/liquid-glass.js',
    alias: {
        '@/components/liquid-glass': resolve('src/components/liquid-glass/glass-button.tsx'),
        '@': resolve('src')
    },
    banner: { js: '/*! Liquid Glass UI\n' + license + '*/' },
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    minify: true,
    loader: { '.css': 'text' },
    legalComments: 'eof',
    target: 'es2022'
});

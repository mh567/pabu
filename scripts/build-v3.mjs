import { build } from 'esbuild';

await build({
    entryPoints: ['src/v3/home.tsx', 'src/v3/optics.ts'],
    outdir: 'public/v3',
    charset: 'utf8',
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    minify: true,
    legalComments: 'eof',
    target: 'es2022',
    banner: { js: '/*! Liquid Glass UI · see LICENSE.txt */' }
});

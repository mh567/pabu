import { build } from 'esbuild';

await build({
    entryPoints: ['src/v3/home.tsx'],
    outfile: 'public/v3/home.js',
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    minify: true,
    legalComments: 'eof',
    target: 'es2022',
    banner: { js: '/*! Liquid Glass UI · see LICENSE.txt */' }
});

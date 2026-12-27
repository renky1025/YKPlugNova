import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

async function main() {
  // 1. Build sidepanel (React app) and background (MV3 ES module service worker)
  await build({
    root: rootDir,
    configFile: false,
    plugins: [react()],
    base: './',
    publicDir: resolve(rootDir, 'public'),
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: {
          sidepanel: resolve(rootDir, 'sidepanel.html'),
          background: resolve(rootDir, 'src/background/coordinator.ts'),
        },
        output: {
          entryFileNames: (chunkInfo) => {
            if (chunkInfo.name === 'background') return 'background.js';
            return 'assets/[name]-[hash].js';
          },
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  });

  // 2. Build content script as a single self-contained IIFE (Chrome MV3 content_scripts are classic scripts)
  await build({
    root: rootDir,
    configFile: false,
    publicDir: false,
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      lib: {
        entry: resolve(rootDir, 'src/content/index.ts'),
        name: 'QuarkShareExplorerContent',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';

// Build stamp so the app can show exactly which build is running — the version
// alone never changes between rebuilds, so the short git hash is what tells a
// promoted stable build apart from an older one.
const pkgVersion = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')).version;
let gitHash = 'nogit';
let localEdits = false;
try {
  gitHash = execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim();
  localEdits = !!execSync('git status --porcelain', { cwd: __dirname }).toString().trim();
} catch {
  // not a git checkout — leave the placeholder
}
const buildTime = new Date().toISOString();

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
    __BUILD_HASH__: JSON.stringify(gitHash),
    __BUILD_LOCAL_EDITS__: JSON.stringify(localEdits),
    __BUILD_TIME__: JSON.stringify(buildTime),
  },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // Native linker/manifest temporary files can be exclusively locked on Windows.
    watch: { ignored: ['**/src-tauri/target/**', '**/src-tauri/**/*.rs', '**/.tmp/**'] },
    hmr: {
      port: 1421,
    },
  },
  build: {
    target: 'esnext',
    minify: 'esbuild',
    rollupOptions: {
      input: { main: path.resolve(__dirname, 'index.html'), detached: path.resolve(__dirname, 'detached.html'), ask: path.resolve(__dirname, 'ask.html') },
      output: {
        manualChunks: {
          pixi: ['pixi.js'],
          recharts: ['recharts'],
          highlight: ['react-syntax-highlighter'],
          xterm: [
            '@xterm/xterm',
            '@xterm/addon-fit',
            '@xterm/addon-search',
            '@xterm/addon-serialize',
            '@xterm/addon-web-links',
            '@xterm/addon-webgl',
          ],
        },
      },
    },
  },
});

import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  plugins: [svelte()],
  clearScreen: false,
  build: {
    rolldownOptions: { input: ['index.html', 'setup.html'] },
    // WebView2's CSP allows local fonts but not data: URLs, even for small unicode subsets.
    assetsInlineLimit: (path) => (/\.woff2?$/.test(path) ? false : undefined),
    license: { fileName: 'frontend-licenses.md' },
  },
  server: { host: '127.0.0.1', port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
});

import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

/** Emits `mobile.html` as `index.html` inside `dist-mobile/` for Android Tauri WebView. */
function renameMobileHtml(): Plugin {
  return {
    name: 'capsio-rename-mobile-html',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const entry = bundle['mobile.html'];
      if (entry && entry.type === 'asset') {
        entry.fileName = 'index.html';
        bundle['index.html'] = entry;
        delete bundle['mobile.html'];
      }
    },
  };
}

function mobileManualChunks(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const normalized = id.replace(/\\/g, '/');
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
    return 'vendor-react';
  }
  if (normalized.includes('/pdfjs-dist/')) {
    return 'vendor-pdfjs';
  }
  if (normalized.includes('/katex/')) {
    return 'vendor-katex';
  }
  if (normalized.includes('/lucide-react/')) {
    return 'vendor-icons';
  }
  if (
    normalized.includes('/react-markdown/') ||
    normalized.includes('/remark-') ||
    normalized.includes('/rehype-') ||
    normalized.includes('/unified/') ||
    normalized.includes('/mdast-') ||
    normalized.includes('/micromark')
  ) {
    return 'vendor-markdown';
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss(), renameMobileHtml()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1422,
    strictPort: true,
    open: false,
  },
  build: {
    target: 'es2022',
    outDir: 'dist-mobile',
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(__dirname, 'mobile.html'),
      output: { manualChunks: mobileManualChunks },
    },
  },
});

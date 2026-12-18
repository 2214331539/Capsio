import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function manualChunks(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const normalized = id.replace(/\\/g, '/');
  // Split React core explicitly so heavy lazy chunks (e.g. Tiptap) never swallow react/react-dom
  // and drag them into the initial entry bundle.
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
    return 'vendor-react';
  }
  if (normalized.includes('/lucide-react/')) {
    return 'vendor-icons';
  }
  if (normalized.includes('/@tiptap/') || normalized.includes('/prosemirror-')) {
    return 'vendor-tiptap';
  }
  if (normalized.includes('/lowlight/') || normalized.includes('/highlight.js/')) {
    return 'vendor-highlight';
  }
  if (normalized.includes('/@codemirror/') || normalized.includes('/@lezer/')) {
    return 'vendor-codemirror';
  }
  if (normalized.includes('/@xterm/')) {
    return 'vendor-xterm';
  }
  if (normalized.includes('/katex/')) {
    return 'vendor-katex';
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
  if (normalized.includes('/pdfjs-dist/')) {
    return 'vendor-pdfjs';
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      ignored: [
        '**/src-tauri/**',
        '**/crates/**',
        '**/.tauri-data/**',
        '**/target/**',
        '**/CapsioData/**',
        '**/.scientify-move-*/**',
        '**/.test-artifacts/**',
        '**/.test-tools/**',
        '**/public/pdfjs/**',
        '**/scripts/**',
        '**/server/**',
      ],
    },
  },
  preview: { host: '127.0.0.1', port: 1421, strictPort: true },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: { manualChunks },
    },
  },
});

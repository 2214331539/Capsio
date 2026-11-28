import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**', '**/crates/**', '**/.tauri-data/**', '**/target/**', '**/CapsioData/**', '**/.scientify-move-*/**', '**/.test-artifacts/**', '**/.test-tools/**', '**/public/pdfjs/**', '**/scripts/**', '**/server/**'] } },
  preview: { host: '127.0.0.1', port: 1421, strictPort: true },
  build: { target: 'es2022' },
});

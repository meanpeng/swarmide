import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src/renderer'),
      '@shared-desktop': path.resolve(__dirname, 'src/shared'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: process.env.VITE_SOURCEMAP === '1',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/react/') || id.includes('/react-dom/')) return 'vendor-react';
          if (id.includes('/@radix-ui/') || id.includes('/@phosphor-icons/')) return 'vendor-ui';
          if (id.includes('/@tiptap/') || id.includes('/prosemirror')) return 'vendor-editor';
          if (id.includes('/highlight.js/')) return 'vendor-hljs';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});

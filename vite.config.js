import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const staging = process.env.VITE_MOIL_PLATFORM === '1';

export default defineConfig({
  root: 'web',
  publicDir: staging ? false : 'public',
  plugins: [react(), {
    name: 'moil-staging-html',
    transformIndexHtml: staging ? (html) => ({
      html: html.replace(/^\s*<link rel="(?:manifest|apple-touch-icon)"[^>]*>\s*$/gm, ''),
      tags: [{ tag: 'meta', attrs: { name: 'moil-build', content: 'platform-staging' }, injectTo: 'head-prepend' }],
    }) : undefined,
  }],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  server: { port: 5173, proxy: { '/api': staging ? 'http://127.0.0.1:8081' : 'http://localhost:8080' } },
});

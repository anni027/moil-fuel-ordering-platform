import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const staging = process.env.VITE_MOIL_PLATFORM === '1';

// Local development against a deployed API: set MOIL_PROXY_TARGET (and MOIL_PROXY_ORIGIN
// when the API checks the CSRF origin) to route /api somewhere real instead of a local server.
const proxyTarget = process.env.MOIL_PROXY_TARGET;
const proxy = proxyTarget
  ? { target: proxyTarget, changeOrigin: true, headers: { Origin: process.env.MOIL_PROXY_ORIGIN || proxyTarget } }
  : (staging ? 'http://127.0.0.1:8081' : 'http://localhost:8080');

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
  server: { port: 5173, proxy: { '/api': proxy } },
});
